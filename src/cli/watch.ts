#!/usr/bin/env node
/**
 * 投递目录 watcher（运维通道）：常驻监听网关日志目录，新文件 / 追加写入 ⇒ 排归因队列。
 *
 * 这是桌面窗口背后那条**事件驱动**的链路：窗口开着的时候由主进程起同一个 watcher；
 * 本命令是它的 CLI 形态 —— 值班工程师可以在自己的工位机上直接跑，
 * 让归因台账在夜间自己长出来。
 *
 * 用法：
 *   CF_GW_LOG_DIR=/var/log/esb node src/cli/watch.ts [--dir <目录>] [--db <文件>] [--seconds <秒>]
 *                     [--log-file <文件>]
 *
 * ── 结构化运行日志（任务 42）─────────────────────────────────────────────
 *
 * 这一条链路是**无人值守**跑的：跑一整夜，终端早就关了。
 * 所以这里除了给人看的那几行 `[工作]`，还往**结构化日志**里记一份
 * JSON Lines（`ts / level / module / event / code / duration_ms` 六个固定字段），
 * 交给日志采集器收；退出前再落一份**运行摘要**。
 *
 * 落盘路径二选一：
 *
 * 1. `--log-file <文件>`；
 * 2. 环境变量 `CF_LOG_FILE`。
 *
 * 两个都不配 ⇒ 只往 stderr 写（终端上看得见，但不落盘）。
 */
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatewayLogWatcher, type GatewayLogBatch } from '../adapters/file-drop/watcher.ts';
import { ClaimRegistry } from '../core/attribution/claim.ts';
import { IndexStore } from '../core/attribution/index-store.ts';
import { ingestRecords } from '../core/attribution/ingest.ts';
import { businessKeyKind } from '../core/attribution/key-extract.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';
import { buildRunSummary, formatRunSummary } from '../ledger/run-summary.ts';
import { CONFIG_ENV_VARS } from '../main/config.ts';
import { createLogger, fileSink, stderrSink } from '../main/logging.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface WatchOptions {
  dir: string | undefined;
  dbFile: string;
  seconds: number | undefined;
  logFile: string | undefined;
}

function parseArgs(argv: readonly string[]): WatchOptions {
  const options: WatchOptions = {
    dir: undefined,
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    seconds: undefined,
    logFile: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--dir') options.dir = resolve(next());
    else if (arg === '--db') options.dbFile = resolve(next());
    else if (arg === '--seconds') options.seconds = Number(next());
    else if (arg === '--log-file') options.logFile = resolve(next());
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/watch.ts [--dir <目录>] [--db <文件>] [--seconds <秒>] [--log-file <文件>]\n' +
          '  目录默认取环境变量 CF_GW_LOG_DIR；不配即明确报错，不静默用默认目录。\n' +
          '  日志文件默认取环境变量 CF_LOG_FILE；不配则只写 stderr。\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

/**
 * 台账路径的显示口径。
 *
 * 在项目里 ⇒ 显示相对路径（短）；在项目外 ⇒ 显示绝对路径。
 * 直接 `relative()` 会吐出 `../../../../../../tmp/...` 这种没人想看的串。
 *
 * @param dbFile 台账绝对路径
 */
function displayPath(dbFile: string): string {
  const rel = relative(PROJECT_ROOT, dbFile);
  return rel === '' || rel.startsWith('..') ? dbFile : rel;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();

  // 结构化日志出口：stderr 一份 + （配了路径）文件一份 JSON Lines。
  const logFile = options.logFile ?? (process.env[CONFIG_ENV_VARS.LOG_FILE] ?? '').trim();
  const logger = createLogger({
    sink:
      logFile === ''
        ? stderrSink()
        : (line) => {
            stderrSink()(line);
            try {
              fileSink(logFile)(line);
            } catch {
              // 落盘失败不拖垮监听：stderr 上那份还在。
            }
          },
    level: 'info',
    module: 'watch',
  });

  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);
  const store = new IndexStore(ledger);

  const watcher = new GatewayLogWatcher({
    dir: options.dir,
    on_warn: (warning) => {
      process.stdout.write(`[告警] ${warning.message}\n`);
      logger.log({
        level: 'warn',
        module: 'watch',
        event: 'watch.warn',
        code: warning.code,
        message: warning.message,
      });
    },
    on_batch: async (batch: GatewayLogBatch) => {
      const batchStartedAt = Date.now();
      // 一条工作 ⇒ 一次归因：进有界缓冲 → 归属路由 → 台账认领 → 落四类对象的边。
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
      const counts = store.counts();
      process.stdout.write(
        `[工作] ${batch.file} · 新增行 ${batch.new_lines} · 记录 ${batch.records.length}` +
          ` · 事件 ${result.routed.length} · 已定位 ${result.counters.settled}` +
          ` · 歧义 ${result.counters.ambiguous} · 孤儿 ${result.counters.orphan}` +
          ` · 拒判 ${result.counters.reject}` +
          ` · 台账事件 ${counts.events} / 证据行 ${counts.evidence_refs}\n`,
      );
      logger.log({
        level: 'info',
        module: 'watch',
        event: 'watch.batch_attributed',
        duration_ms: Date.now() - batchStartedAt,
        fields: {
          file: batch.file,
          new_lines: batch.new_lines,
          records: batch.records.length,
          events: result.routed.length,
          settled: result.counters.settled,
          ambiguous: result.counters.ambiguous,
          orphan: result.counters.orphan,
          reject: result.counters.reject,
        },
      });
    },
  });

  await watcher.start();
  const watchedDir = options.dir ?? process.env.CF_GW_LOG_DIR ?? '(未配置)';
  process.stdout.write(
    `[监听] 投递目录 ${watchedDir} · ` +
      `台账 ${displayPath(options.dbFile)}（驱动 ${opened.driverName}）\n`,
  );
  process.stdout.write('[监听] 新文件或追加写入 ⇒ 自动排入归因队列（Ctrl+C 退出）\n');
  logger.log({
    level: 'info',
    module: 'watch',
    event: 'watch.started',
    fields: {
      dir: watchedDir,
      ledger: displayPath(options.dbFile),
      log_file: logFile === '' ? null : logFile,
    },
  });

  const stop = async (): Promise<void> => {
    await watcher.stop();
    // 退出前落一份运行摘要：这一整夜处理了多少、认出了多少、还有多少没人管。
    const summary = buildRunSummary(ledger, { duration_ms: Date.now() - startedAt });
    for (const line of formatRunSummary(summary)) process.stdout.write(`${line}\n`);
    logger.log({
      level: 'info',
      module: 'watch',
      event: 'watch.stopped',
      duration_ms: summary.duration_ms,
      fields: {
        events: summary.events,
        attributions: summary.attributions,
        orphan: summary.orphan,
        ambiguous: summary.ambiguous,
        degraded: summary.degraded,
        dispatched: summary.dispatched,
        pending_outbound: summary.pending_outbound,
      },
    });
    ledger.close();
    process.exit(0);
  };
  process.on('SIGINT', () => {
    void stop();
  });
  process.on('SIGTERM', () => {
    void stop();
  });

  if (options.seconds !== undefined && Number.isFinite(options.seconds)) {
    setTimeout(() => {
      void stop();
    }, options.seconds * 1000);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`监听失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
