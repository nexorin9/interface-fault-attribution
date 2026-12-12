#!/usr/bin/env node
/**
 * 端到端竖切：投递目录里的网关失败日志 → 事件指纹 → 归属路由 → 本机台账 → 可核对产物。
 *
 * 这条命令是本产品的**主路径**，桌面窗口与 CLI 运维通道最终都跑同一段代码。
 * 一条命令可复现，产物可核对：每条归因都带 `文件名:行号` 的证据锚点。
 *
 * ── 与 CLI 运维通道的关系（任务 41）─────────────────────────────────────
 *
 * 重放的核心算法抽在 `src/core/attribution/replay.ts`（`replayLogDirectory`），
 * 本命令与 `npm run cli -- replay`、桌面窗口调的是**同一个函数** ——
 * 三条入口只有「打印什么」不同，没有「怎么算」的第二份实现。
 *
 * 用法：
 *   node src/cli/slice.ts [--log-dir <目录>] [--out <文件>] [--report <文件>]
 *                          [--db <文件>] [--no-db]
 */
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replayLogDirectory } from '../core/attribution/replay.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface SliceOptions {
  logDir: string;
  outFile: string;
  reportFile: string;
  dbFile: string;
  useDb: boolean;
}

function parseArgs(argv: readonly string[]): SliceOptions {
  const options: SliceOptions = {
    logDir: join(PROJECT_ROOT, 'tests/samples/gateway'),
    outFile: join(PROJECT_ROOT, 'out/attribution.jsonl'),
    reportFile: join(PROJECT_ROOT, 'out/disambiguation-report.md'),
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    useDb: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`参数 ${arg} 缺少取值`);
      }
      i += 1;
      return value;
    };
    if (arg === '--log-dir') options.logDir = resolve(next());
    else if (arg === '--out') options.outFile = resolve(next());
    else if (arg === '--report') options.reportFile = resolve(next());
    else if (arg === '--db') options.dbFile = resolve(next());
    else if (arg === '--no-db') options.useDb = false;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/slice.ts [--log-dir <目录>] [--out <文件>] [--report <文件>] [--db <文件>] [--no-db]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  const result = await replayLogDirectory({
    logDir: options.logDir,
    outFile: options.outFile,
    reportFile: options.reportFile,
    dbFile: options.useDb ? options.dbFile : undefined,
    projectRoot: PROJECT_ROOT,
  });

  const first = result.first;
  if (first) {
    const locator = first.event.evidence_refs[0]?.locator ?? '(无证据行)';
    process.stdout.write(
      `首条归因 interface_code=${first.event.interface_code} error_code=${first.event.error_code ?? '(无)'} locator=${locator}\n`,
    );
  }

  process.stdout.write(
    `[解析] 文件 ${result.files.length} 个 · 总行 ${result.stats.total_lines} · 解码 ${result.stats.decoded_lines} ` +
      `· UTF-8 ${result.stats.utf8_lines} / GBK ${result.stats.gbk_lines} / GB18030 ${result.stats.gb18030_lines} · 失败记录 ${result.stats.error_records}\n`,
  );
  process.stdout.write(
    `[清洗] 合并续行 ${result.stats.merged_continuation} · 空行 ${result.stats.skipped_empty} · 非失败行 ${result.stats.skipped_non_error} ` +
      `· 缺列 ${result.stats.skipped_missing_field} · 半行截断 ${result.stats.skipped_truncated} · 不可解码 ${result.stats.undecodable_lines}\n`,
  );
  process.stdout.write(
    `[归因] 事件 ${result.routed.length} · 已定位 ${result.settled} · 歧义 ${result.ambiguous} · 拒判 ${result.rejected} · 孤儿 ${result.orphan}\n`,
  );
  process.stdout.write(
    `[待人工] ${result.manual_review} 条（孤儿 ${result.orphan} + 歧义 ${result.ambiguous} + 拒判 ${result.rejected}）· 告警 ${result.alerts} 条\n`,
  );

  // 归属索引引擎④ 的两项计量：背压（宁慢不丢）与一次性认领。
  const queue = result.backpressure.by_source['gateway-log'];
  process.stdout.write(
    `[背压] 容量 ${result.backpressure.capacity} · 入队 ${queue?.enqueued ?? 0} · 出队 ${queue?.dequeued ?? 0}` +
      ` · 溢出落盘 ${result.backpressure.spilled} · 丢弃 ${result.backpressure.dropped}（恒为 0）· 峰值水位 ${queue?.peak_depth ?? 0}\n`,
  );
  process.stdout.write(
    `[认领] 认领成功 ${result.claimed} · 冲突 ${result.conflicts}（转待人工，不覆盖先到者的归属）\n`,
  );

  if (result.counts) {
    process.stdout.write(
      `[台账] ${relative(PROJECT_ROOT, options.dbFile)}（驱动 ${result.driver_name}）· 事件 ${result.counts.events} · 证据行 ${result.counts.evidence_refs}` +
        ` · 归属边 ${result.counts.attributions} · 业务单号 ${result.counts.business_keys} · 孤儿 ${result.counts.orphans}` +
        ` · 认领凭证 ${result.claims} · 待处理项 ${result.pending_ingest}` +
        ` · 歧义复核 ${result.disambiguation_reviews}\n`,
    );
  }

  process.stdout.write(
    `[消解] 歧义事件 ${result.disambiguation.length} 条 · 已收敛 ${result.converged}` +
      ` · 仍歧义 ${result.still_ambiguous}（转人工，不取最像的一个）\n`,
  );

  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, result.out_file ?? options.outFile)}（${result.routed.length} 行）\n`);
  process.stdout.write(`[消解报告] ${relative(PROJECT_ROOT, result.report_file ?? options.reportFile)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`竖切失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
