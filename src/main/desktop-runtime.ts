import { GatewayLogWatcher, type GatewayLogBatch } from '../adapters/file-drop/watcher.ts';
import { DEFAULT_BACKPRESSURE_CONFIG } from '../core/attribution/backpressure.ts';
import { ClaimRegistry } from '../core/attribution/claim.ts';
import { IndexStore } from '../core/attribution/index-store.ts';
import { ingestRecords } from '../core/attribution/ingest.ts';
import { businessKeyKind } from '../core/attribution/key-extract.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';
import { errorCodeOf, type Logger } from './logging.ts';
import { RuntimeStatusProvider } from './runtime-status.ts';

/**
 * 桌面常驻运行时：窗口关着也在跑的那一段。
 *
 * ── 它做什么 ────────────────────────────────────────────────────────────
 *
 * ```
 *   投递目录 ──watcher──▶ 有界缓冲 ──▶ 归属路由 ──▶ 台账认领 ──▶ 四类对象的边
 *        │                                                          │
 *        └────────── 运行态（队列深度 / 最近归因 / 待人工）◀─────────┘
 * ```
 *
 * 与 CLI 的 `npm run watch:logs` 是**同一段主路径**（同个 watcher、
 * 同一个 `ingestRecords`、同一张台账），区别只在：
 *
 * - CLI 是前台跑的运维通道，Ctrl+C 退出；
 * - 桌面是后台常驻的，窗口关了它还活着，退出走托盘菜单。
 *
 * 两条路写同一张台账 ⇒ 值班工程师用 CLI 排障时看到的和桌面看到的是同一批事件。
 */

/** 建桌面运行时时的参数。 */
export interface DesktopRuntimeOptions {
  /** 台账路径。 */
  ledgerPath: string;
  /** 运行态提供器（主进程共用一份）。 */
  provider: RuntimeStatusProvider;
  /** 投递目录；不给则读环境变量 `CF_GW_LOG_DIR`。 */
  dir?: string | undefined;
  /** 归因出事件时的回调（用来刷托盘角标）。 */
  onEvents?: ((count: number) => void) | undefined;
  /** 告警回调。 */
  onWarn?: ((message: string) => void) | undefined;
  /** 结构化日志（任务 42）。不给则不记 —— 便于测试时安静。 */
  logger?: Logger | undefined;
}

/** 桌面常驻运行时。 */
export class DesktopRuntime {
  private readonly options: DesktopRuntimeOptions;
  private readonly provider: RuntimeStatusProvider;

  private ledger: Ledger | undefined;
  private store: IndexStore | undefined;
  private watcher: GatewayLogWatcher | undefined;

  /** 正在处理中（还没归因完）的记录条数。 */
  private inFlight = 0;
  /** 累计待人工条数（孤儿 + 歧义 + 拒判 + 认领冲突）。 */
  private pendingManual = 0;

  constructor(options: DesktopRuntimeOptions) {
    this.options = options;
    this.provider = options.provider;
  }

  /** 启动：开台账 + 起 watcher。 */
  async start(): Promise<void> {
    const startedAt = Date.now();
    const opened = await openLedger(this.options.ledgerPath);
    this.ledger = new Ledger(opened.driver, opened.driverName);
    this.store = new IndexStore(this.ledger);
    this.provider.setQueue({ capacity: DEFAULT_BACKPRESSURE_CONFIG.capacity });

    const dir = this.options.dir ?? process.env.CF_GW_LOG_DIR;
    if (dir === undefined || dir.trim() === '') {
      // 凭据位缺失 ⇒ 明确说清「没有在监听」，不静默起一个空转的 watcher。
      this.provider.setWatcherState('unconfigured', null);
      this.options.onWarn?.('未配置 CF_GW_LOG_DIR：程序没有在监听投递目录');
      this.options.logger?.log({
        level: 'warn',
        module: 'desktop-runtime',
        event: 'watcher.unconfigured',
        code: 'CONFIG_MISSING',
        message: '未配置 CF_GW_LOG_DIR：程序没有在监听投递目录',
      });
      return;
    }

    try {
      this.watcher = new GatewayLogWatcher({
        dir,
        on_batch: async (batch) => this.handleBatch(batch),
        on_warn: (warning) => {
          this.provider.noteWarning(warning.message);
          this.options.onWarn?.(warning.message);
          this.options.logger?.log({
            level: 'warn',
            module: 'desktop-runtime',
            event: 'log.warn',
            code: warning.code,
            message: warning.message,
            fields: { file: warning.file ?? null, line_no: warning.line_no ?? null },
          });
        },
      });
      await this.watcher.start();
      this.provider.setWatcherState('listening', this.watcher.dir);
      this.options.logger?.log({
        level: 'info',
        module: 'desktop-runtime',
        event: 'watcher.listening',
        duration_ms: Date.now() - startedAt,
        fields: { dir: this.watcher.dir },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.provider.noteError(`投递目录监听未启动：${message}`);
      this.options.onWarn?.(`投递目录监听未启动：${message}`);
      this.options.logger?.log({
        level: 'error',
        module: 'desktop-runtime',
        event: 'watcher.start_failed',
        code: errorCodeOf(error),
        duration_ms: Date.now() - startedAt,
        message,
      });
    }
  }

  /**
   * 立刻归因一遍（托盘菜单「立即归因」）。
   *
   * @returns 本次归因出的失败事件条数
   */
  async scanNow(): Promise<number> {
    if (!this.watcher) return 0;
    const batches = await this.watcher.scanOnce();
    let counted = 0;
    for (const batch of batches) {
      counted += batch.records.length;
    }
    return counted;
  }

  /** 停止监听并关台账。 */
  async stop(): Promise<void> {
    await this.watcher?.stop();
    this.watcher = undefined;
    this.ledger?.close();
    this.ledger = undefined;
    this.store = undefined;
    this.provider.setWatcherState('stopped');
  }

  /** 处理一批投递记录（一次文件事件 = 一条工作）。 */
  private async handleBatch(batch: GatewayLogBatch): Promise<void> {
    const at = new Date().toISOString();
    const startedAt = Date.now();
    this.provider.noteBatch({ files: 1, records: batch.records.length, at });
    this.inFlight += batch.records.length;
    this.refreshQueue();

    try {
      const ledger = this.ledger;
      const store = this.store;
      if (!ledger || !store) return;

      const result = await ingestRecords({
        records: batch.records,
        source: 'gateway-log',
        pending: ledger,
        metrics: ledger,
        registry: new ClaimRegistry(ledger),
      });

      for (const item of result.routed) {
        store.record({
          event: item.event,
          verdict: item.verdict,
          reason: item.reason,
          reason_code: item.orphan_reason,
          business_keys: item.business_key ? [item.business_key] : [],
          key_kinds: item.business_key
            ? { [item.business_key]: businessKeyKind(item.business_key) ?? 'unknown' }
            : undefined,
        });
      }

      this.pendingManual += result.manual_review.length;
      this.provider.setPendingManual(this.pendingManual);
      this.provider.noteAttribution(result.routed.length, new Date().toISOString());
      this.options.onEvents?.(result.routed.length);
      this.options.logger?.log({
        level: 'info',
        module: 'desktop-runtime',
        event: 'batch.attributed',
        duration_ms: Date.now() - startedAt,
        fields: {
          records: batch.records.length,
          events: result.routed.length,
          manual_review: result.manual_review.length,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.provider.noteError(`归因失败：${message}`);
      this.options.onWarn?.(`归因失败：${message}`);
      this.options.logger?.log({
        level: 'error',
        module: 'desktop-runtime',
        event: 'batch.attribution_failed',
        code: errorCodeOf(error),
        duration_ms: Date.now() - startedAt,
        message,
        fields: { records: batch.records.length },
      });
    } finally {
      this.inFlight = Math.max(0, this.inFlight - batch.records.length);
      this.refreshQueue();
    }
  }

  /** 刷新队列水位（处理中 + 溢出落盘待捞）。 */
  private refreshQueue(): void {
    const spilled = this.ledger?.countPendingIngest() ?? 0;
    this.provider.setQueue({
      pending: this.inFlight + spilled,
      capacity: DEFAULT_BACKPRESSURE_CONFIG.capacity,
      dropped: 0,
    });
  }
}
