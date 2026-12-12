import { watch, type FSWatcher } from 'chokidar';
import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AdapterWarning, RawRecord } from '../types.ts';
import { ADAPTER_ERROR_CODES, SourceAdapterError } from '../types.ts';
import { FileDropAdapter, GATEWAY_LOG_DIR_ENV, readLogFile } from './index.ts';
import { TailTracker } from './tail.ts';

/**
 * 投递目录 watcher：**事件驱动，不等人工开窗**。
 *
 * 桌面工具常驻后台，盯着网关日志投递目录：
 * 出现新文件或已有文件被追加 ⇒ 立刻排一条工作 ⇒ 归因队列 ⇒ 值班工程师的窗口里
 * 就有了新事件。夜间批量失败不需要等人来点「开始监听」。
 *
 * ── 与参考实现的语义对应（任务 25 要求留痕）─────────────────────────────
 *
 * 1. **触发 → 一条工作**（`github_ref/macro/services/coding-agent-worker/index.ts`
 *    L8 的 `TRIGGER` 正则 + L35 `macro.events.on('message.posted')`）：
 *    源产品一条能匹配触发词的消息 ⇒ 起**一条**工作（`startSession`），
 *    匹配不上的消息直接 `return` —— 不匹配就不算工作。
 *    融合后：**新文件 / 追加写入 ⇒ 排一条工作**（一次增量读取），
 *    不是一行日志排一条工作；没有新增内容 ⇒ **不排**（空转的工作不算工作）。
 *
 * 2. **坏消息 warn-and-continue**（`github_ref/macro/services/agent_harness_service/src/runtime_commands.rs`
 *    L57-69：`tracing::warn!(error = ?error, "dropping malformed runtime command broadcast")` 后 `continue`）：
 *    源产品遇到解不开的载荷只告警并跳过这一条，**不中断整批**。
 *    融合后：某个文件读失败 ⇒ 告警并继续监听其它文件；watcher **不退出**。
 */

/** 一次投递目录事件带出来的工作批次。 */
export interface GatewayLogBatch {
  /** 文件名（不含目录）。 */
  file: string;
  /** 文件绝对路径。 */
  file_path: string;
  /** 本次新增的失败记录。 */
  records: RawRecord[];
  /** 本次新增的行数。 */
  new_lines: number;
  /** 挂起的半行字节数（还没写完）。 */
  pending_bytes: number;
  /** 是否发生了文件轮转 / 替换（从头重读）。 */
  reset: boolean;
}

/** watcher 参数。 */
export interface GatewayLogWatcherOptions {
  /** 投递目录。不传则读环境变量 `CF_GW_LOG_DIR`。 */
  dir?: string | undefined;
  /** 排工作回调。每来一次文件事件排**一条**工作。 */
  on_batch: (batch: GatewayLogBatch) => void | Promise<void>;
  /** 告警回调（脏行、读失败等）。 */
  on_warn?: ((warning: AdapterWarning) => void) | undefined;
  /** 文件扩展名白名单，默认 `.log`。 */
  extensions?: readonly string[] | undefined;
}

/** watcher 运行统计。 */
export interface WatcherStats {
  /** 已排出去的工作条数。 */
  batches: number;
  /** 已处理的失败记录条数。 */
  records: number;
  /** 告警条数。 */
  warnings: number;
  /** 出错次数（读文件失败等）。 */
  errors: number;
}

/**
 * 网关日志投递目录 watcher。
 *
 * ```ts
 * const watcher = new GatewayLogWatcher({
 *   dir: process.env.CF_GW_LOG_DIR,
 *   on_batch: async (batch) => { await enqueue(batch.records); },
 * });
 * await watcher.start();
 * ```
 */
export class GatewayLogWatcher {
  /** 投递目录（构造时已校验过）。 */
  readonly dir: string;

  private readonly options: GatewayLogWatcherOptions;
  private readonly adapter: FileDropAdapter;
  private readonly tail = new TailTracker();
  private watcher: FSWatcher | undefined;
  private readonly stats: WatcherStats = { batches: 0, records: 0, warnings: 0, errors: 0 };
  /** 正在处理的文件，避免同一文件的事件并发重入。 */
  private readonly inFlight = new Set<string>();

  constructor(options: GatewayLogWatcherOptions) {
    this.options = options;
    this.adapter = new FileDropAdapter({ dir: options.dir, extensions: options.extensions });
    // 构造即校验：投递目录不存在 / 未配置 ⇒ 当场明确报错，
    // 不等到「跑完了才发现什么都没监听」（凭据位缺失即失败）。
    this.dir = this.adapter.resolveDir();
  }

  /** 运行统计。 */
  getStats(): WatcherStats {
    return { ...this.stats };
  }

  /**
   * 启动监听。
   *
   * 目录不存在 ⇒ **明确报错**，不静默空转。
   *
   * @throws {SourceAdapterError} 目录不存在 / 未配置
   */
  async start(): Promise<void> {
    const dir = this.dir;
    const watcher = watch(dir, {
      // 启动时目录里已有的文件也要处理一遍（夜间批量失败的日志往往早就躺在那儿了）。
      ignoreInitial: false,
      depth: 0,
      // 半行由 TailTracker 负责挂起，不需要等写完再通知。
      awaitWriteFinish: false,
    });

    watcher.on('add', (path: string) => {
      void this.handle(path, 'add');
    });
    watcher.on('change', (path: string) => {
      void this.handle(path, 'change');
    });
    watcher.on('unlink', (path: string) => {
      this.tail.forget(path);
    });
    watcher.on('error', (error: unknown) => {
      this.stats.errors += 1;
      this.warn({
        adapter_id: 'gateway-log',
        code: 'WATCH_ERROR',
        message: `监听投递目录出错：${error instanceof Error ? error.message : String(error)}`,
      });
    });

    this.watcher = watcher;
  }

  /** 停止监听。 */
  async stop(): Promise<void> {
    await this.watcher?.close();
    this.watcher = undefined;
  }

  /**
   * 手动推进一次：把目录里所有文件的**新增段**读一遍。
   *
   * 运维通道（CLI）与测试都走这里；常驻监听时由 chokidar 事件驱动。
   */
  async scanOnce(): Promise<GatewayLogBatch[]> {
    const dir = this.dir;
    const batches: GatewayLogBatch[] = [];
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const batch = await this.processFile(join(dir, name));
      if (batch) batches.push(batch);
    }
    return batches;
  }

  /** 处理一个文件事件。 */
  private async handle(path: string, event: 'add' | 'change'): Promise<void> {
    if (this.inFlight.has(path)) return;
    this.inFlight.add(path);
    try {
      await this.processFile(path);
    } catch (error) {
      // 坏文件不致命：告警后继续监听（warn-and-continue）。
      this.stats.errors += 1;
      this.warn({
        adapter_id: 'gateway-log',
        code: 'FILE_READ_FAILED',
        file: basename(path),
        message: `读取日志文件失败（${event}）：${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      this.inFlight.delete(path);
    }
  }

  /**
   * 读一个文件的新增段并排一条工作。
   *
   * 没有新增内容 ⇒ **不排工作**（空转的工作不算工作）。
   */
  private async processFile(path: string): Promise<GatewayLogBatch | undefined> {
    const result = readLogFile(path, {
      tail: this.tail,
      on_warn: (warning) => this.warn(warning),
    });

    if (result.records.length === 0 && result.new_lines === 0) {
      // 没有新增的失败记录 —— 不排工作。
      return undefined;
    }

    const batch: GatewayLogBatch = {
      file: result.file,
      file_path: path,
      records: result.records,
      new_lines: result.new_lines,
      pending_bytes: result.pending_bytes,
      reset: result.reset,
    };

    this.stats.batches += 1;
    this.stats.records += result.records.length;
    await this.options.on_batch(batch);
    return batch;
  }

  /** 告警出口。 */
  private warn(warning: AdapterWarning): void {
    this.stats.warnings += 1;
    this.options.on_warn?.(warning);
  }
}

/**
 * 读取投递目录（环境变量或显式路径），并返回一个 watcher。
 *
 * 凭据位缺失 ⇒ 明确报错，不静默用默认目录。
 */
export function createGatewayLogWatcher(options: GatewayLogWatcherOptions): GatewayLogWatcher {
  const dir = options.dir ?? process.env[GATEWAY_LOG_DIR_ENV];
  if (!dir || dir.trim() === '') {
    throw new SourceAdapterError(
      ADAPTER_ERROR_CODES.CONFIG_MISSING,
      `未配置网关日志投递目录：请设置环境变量 ${GATEWAY_LOG_DIR_ENV}`,
      { env: GATEWAY_LOG_DIR_ENV },
    );
  }
  return new GatewayLogWatcher({ ...options, dir });
}
