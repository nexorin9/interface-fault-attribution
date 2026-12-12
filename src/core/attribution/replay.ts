/**
 * 重放一段投递目录：解析 → 归属路由 → 台账认领 → 四类对象的边 → 可核对产物。
 *
 * ── 这一层为什么存在 ────────────────────────────────────────────────────
 *
 * 「重放」这件事现在有**两个入口**：桌面窗口（托盘菜单「立即归因」）与
 * CLI 运维通道的 `replay` 子命令。它们必须**跑同一段代码**：
 *
 * - 值班工程师用 CLI 排障看到的结论，必须和桌面窗口里看到的一模一样 ——
 *   否则「命令行说能派单、窗口里说不能」，谁该信？
 * - 同一份日志重放两次，必须落到**同一个** `event_fp`、同一批归属边，
 *   不能因为入口不同而算出两套结论。
 *
 * 所以这里把「一个投递目录 ⇒ 一批归因结论 + 产物」抽成一个**纯函数式的
 * 编排模块**：桌面、CLI 竖切、CLI 重放都调它。三个入口的差别只剩
 * **打印什么**，不剩「怎么算」。
 *
 * ```
 *   投递目录
 *      │  ① 逐文件解析（编码探测 / 续行合并 / 脏行计数）
 *      ▼
 *   RoutableRecord[]
 *      │  ② 一次全局路由（有界背压 → 归属三规则 → 台账认领）
 *      ▼
 *   RoutedEvent[]
 *      │  ③ 歧义消解打分（不够证据就保持歧义，转人工）
 *      │  ④ 四类对象的边（事件 ↔ 证据行 ↔ 业务单号 ↔ 工单）
 *      ▼
 *   out/attribution.jsonl  +  out/disambiguation-report.md  +  本机台账
 * ```
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕 · 任务 41）─────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 *
 * - L336-341 `probe_models()` 的注释：「Answers are not correlated to requests
 *   because they cannot disagree: the request has no parameters and the runtime
 *   hosts one configured harness, so concurrent probes are the same question
 *   asked twice.」
 *   ⇒ **同一个问题问两次，答案不会打架**。本模块据此保证：重放是**幂等**的 ——
 *   同一份目录重放两次，`event_fp` 与归属边不变（靠 `event_fp` 幂等键与
 *   台账唯一约束兜底），不会产出第二份结论、也不会派第二张工单。
 * - L99-100 `route()` 里 `if matches!(message, ToServerMessage::ModelProbeResponse { .. })
 *   { return Routed::Probe; }` —— 探活应答**单独成一路**，不混进业务流量；
 *   同文件 test.rs L390-398 断言「probe responses must not be broadcast into a
 *   session transcript」。
 *   ⇒ 本模块把「归因结论」与「探活诊断」分成两个通道：`replay` 只产出归因结论，
 *   诊断走 `doctor`，两者互不写入对方的产物。
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyDirtyStats, mergeDirtyStats } from '../../adapters/file-drop/dirty.ts';
import { parseGatewayLog, type ParseStats } from '../../adapters/file-drop/parse.ts';
import { Ledger, openLedger } from '../../ledger/repo.ts';
import type { BackpressureMetrics } from './backpressure.ts';
import { ClaimRegistry } from './claim.ts';
import {
  buildDisambiguationReport,
  disambiguateEvent,
  gatewayCandidates,
  type DisambiguationResult,
} from './disambiguate.ts';
import { IndexStore, type IndexCounts } from './index-store.ts';
import { ingestRecords } from './ingest.ts';
import { businessKeyKind } from './key-extract.ts';
import type { RoutableRecord, RoutedEvent } from './router.ts';

/** 项目根（默认按本文件位置推导，调用方可覆盖）。 */
const DEFAULT_PROJECT_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** 重放失败：投递目录不可用（不存在 / 不是目录 / 一份日志都没有）。 */
export type ReplayErrorCode = 'LOG_DIR_MISSING' | 'LOG_DIR_NOT_DIRECTORY' | 'NO_LOG_FILES';

/** 重放失败。源不可用必须**显式报错**，不当成「查不到」的空结果。 */
export class ReplaySourceError extends Error {
  /** 错误码。 */
  readonly code: ReplayErrorCode;

  constructor(code: ReplayErrorCode, message: string) {
    super(message);
    this.name = 'ReplaySourceError';
    this.code = code;
  }
}

/** 重放参数。 */
export interface ReplayOptions {
  /** 投递目录（网关失败日志落地的位置）。 */
  logDir: string;
  /** 归因产物（JSONL）；不给则只算不落盘。 */
  outFile?: string | undefined;
  /** 歧义消解报告（Markdown）；不给则只算不落盘。 */
  reportFile?: string | undefined;
  /** 本机台账路径；不给则不落库。 */
  dbFile?: string | undefined;
  /** 项目根（用于把绝对路径显示成相对路径）。 */
  projectRoot?: string | undefined;
}

/** 重放结果（一次重放的完整可核对结论）。 */
export interface ReplayResult {
  /** 投递目录（绝对路径）。 */
  logDir: string;
  /** 参与重放的日志文件名（已排序）。 */
  files: string[];
  /** 解析统计。 */
  stats: ParseStats;
  /** 路由结果（按 判定 → 时刻 排序）。 */
  routed: RoutedEvent[];
  /** 已定位条数。 */
  settled: number;
  /** 歧义条数。 */
  ambiguous: number;
  /** 拒判条数。 */
  rejected: number;
  /** 孤儿条数。 */
  orphan: number;
  /** 待人工条数（孤儿 + 歧义 + 拒判 + 认领冲突）。 */
  manual_review: number;
  /** 告警条数。 */
  alerts: number;
  /** 背压计量（丢弃数恒为 0）。 */
  backpressure: BackpressureMetrics;
  /** 认领成功条数。 */
  claimed: number;
  /** 认领冲突条数（转待人工，不覆盖先到者的归属）。 */
  conflicts: number;
  /** 歧义消解结果。 */
  disambiguation: DisambiguationResult[];
  /** 已收敛条数。 */
  converged: number;
  /** 仍歧义条数（转人工，不取「最像的一个」）。 */
  still_ambiguous: number;
  /** 台账计数（未落库时为 null）。 */
  counts: IndexCounts | null;
  /** 台账里的认领凭证条数（一次性认领的账）。 */
  claims: number;
  /** 台账里的待处理项条数（背压溢出落盘、还没捞回来的）。 */
  pending_ingest: number;
  /** 台账里的歧义复核条数。 */
  disambiguation_reviews: number;
  /** 台账驱动名。 */
  driver_name: string;
  /** 归因产物路径（未落盘时为 null）。 */
  out_file: string | null;
  /** 歧义消解报告路径（未落盘时为 null）。 */
  report_file: string | null;
  /** 第一条已定位的归因（便于「首条归因」速报）。 */
  first: RoutedEvent | undefined;
}

/** 判定在结果里的排序权重：先看能派单的，再看要人判的。 */
const VERDICT_ORDER: Record<RoutedEvent['verdict'], number> = {
  settled: 0,
  ambiguous: 1,
  reject: 2,
  orphan: 3,
};

/** 空解析统计。 */
function emptyStats(): ParseStats {
  return {
    total_bytes: 0,
    total_lines: 0,
    decoded_lines: 0,
    error_records: 0,
    skipped_empty: 0,
    skipped_non_error: 0,
    merged_continuation: 0,
    skipped_missing_field: 0,
    skipped_truncated: 0,
    undecodable_lines: 0,
    utf8_lines: 0,
    gbk_lines: 0,
    gb18030_lines: 0,
    dirty_counts: emptyDirtyStats(),
  };
}

/** 合并两批解析统计。 */
function mergeStats(target: ParseStats, add: ParseStats): void {
  target.total_bytes += add.total_bytes;
  target.total_lines += add.total_lines;
  target.decoded_lines += add.decoded_lines;
  target.error_records += add.error_records;
  target.skipped_empty += add.skipped_empty;
  target.skipped_non_error += add.skipped_non_error;
  target.merged_continuation += add.merged_continuation;
  target.skipped_missing_field += add.skipped_missing_field;
  target.skipped_truncated += add.skipped_truncated;
  target.undecodable_lines += add.undecodable_lines;
  target.utf8_lines += add.utf8_lines;
  target.gbk_lines += add.gbk_lines;
  target.gb18030_lines += add.gb18030_lines;
  target.dirty_counts = mergeDirtyStats(target.dirty_counts, add.dirty_counts);
}

/**
 * 重放一个投递目录。
 *
 * **桌面窗口、CLI 竖切、CLI 重放调的是这一个函数** ——
 * 入口不同，算法与结论完全一样。
 *
 * @param options 重放参数
 * @returns 重放结果
 * @throws {ReplaySourceError} 投递目录不可用
 */
export async function replayLogDirectory(options: ReplayOptions): Promise<ReplayResult> {
  const projectRoot = options.projectRoot ?? DEFAULT_PROJECT_ROOT;

  let names: string[];
  try {
    names = readdirSync(options.logDir)
      .filter((name) => name.endsWith('.log'))
      .sort();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ReplaySourceError('LOG_DIR_MISSING', `投递目录读不了：${options.logDir}（${message}）`);
  }
  if (names.length === 0) {
    throw new ReplaySourceError('NO_LOG_FILES', `投递目录里没有 .log 文件：${options.logDir}`);
  }

  const stats = emptyStats();
  const allRecords: RoutableRecord[] = [];

  for (const name of names) {
    const absolute = join(options.logDir, name);
    const parsed = parseGatewayLog(readFileSync(absolute));
    mergeStats(stats, parsed.stats);
    const label = relative(projectRoot, absolute);
    for (const record of parsed.records) {
      allRecords.push({ ...record, source: 'gateway-log', file_label: label });
    }
  }

  // 台账先开：认领注册表、背压溢出落盘与运行指标都落在这里。
  let ledger: Ledger | undefined;
  let driverName = '(未启用台账)';
  if (options.dbFile !== undefined) {
    const opened = await openLedger(options.dbFile);
    driverName = opened.driverName;
    ledger = new Ledger(opened.driver, opened.driverName);
  }

  // 一次归因：R5「同一请求不得被两个事件同时认领」要在**全部投递文件**上生效，
  // 逐文件各路由一遍会让跨文件的同请求绕过认领检查。
  const result = await ingestRecords({
    records: allRecords,
    source: 'gateway-log',
    pending: ledger,
    metrics: ledger,
    registry: ledger ? new ClaimRegistry(ledger) : undefined,
  });
  const routed: RoutedEvent[] = result.routed;

  // 归属歧义消解：一行日志里写了两笔业务单号时，机器**不替人挑** ——
  // 打分只在证据足够决定时才收敛，否则保持歧义，转人工判读。
  const disambiguation: DisambiguationResult[] = routed
    .filter((item) => item.verdict === 'ambiguous')
    .map((item) => disambiguateEvent(item.event, gatewayCandidates(item.event)));

  // 产物排序：先给已定位的，再给歧义与孤儿，方便值班工程师先看能派单的。
  routed.sort((a, b) => {
    const order = VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict];
    if (order !== 0) return order;
    return a.event.occurred_at.localeCompare(b.event.occurred_at);
  });

  // 归因产物（JSONL）：每条带 `文件名:行号` 的证据锚点。
  let outFile: string | null = null;
  if (options.outFile !== undefined) {
    mkdirSync(dirname(options.outFile), { recursive: true });
    const lines = routed.map((item) =>
      JSON.stringify({
        event_fp: item.event.event_fp,
        interface_code: item.event.interface_code,
        request_serial: item.event.request_serial ?? null,
        error_code: item.event.error_code ?? null,
        occurred_at: item.event.occurred_at,
        business_keys: item.event.business_keys,
        orphan_reason: item.event.orphan_reason ?? null,
        verdict: item.verdict,
        gold_verdict: item.gold_verdict,
        business_key: item.business_key ?? null,
        candidate_keys: item.candidate_keys,
        reason: item.reason,
        rules: item.rules,
        evidence_refs: item.event.evidence_refs,
      }),
    );
    writeFileSync(options.outFile, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8');
    outFile = options.outFile;
  }

  // 四类对象的边：事件 ↔ 证据行 ↔ 业务单号 ↔ 工单。
  let counts: IndexCounts | null = null;
  let claims = 0;
  let pendingIngest = 0;
  let disambiguationReviews = 0;
  if (ledger) {
    const store = new IndexStore(ledger);
    for (const item of routed) {
      const key = item.business_key;
      store.record({
        event: item.event,
        verdict: item.verdict,
        reason: item.reason,
        reason_code: item.orphan_reason,
        business_keys: key ? [key] : [],
        key_kinds: key ? { [key]: businessKeyKind(key) ?? 'unknown' } : undefined,
      });
    }
    for (const disambiguationResult of disambiguation) {
      store.recordDisambiguation(disambiguationResult);
    }
    counts = store.counts();
    claims = ledger.countClaims();
    pendingIngest = ledger.countPendingIngest();
    disambiguationReviews = ledger.countDisambiguationReviews();
  }

  // 歧义消解报告：每条歧义事件列出候选集合与各自证据行，供值班工程师人工选择。
  let reportFile: string | null = null;
  if (options.reportFile !== undefined) {
    mkdirSync(dirname(options.reportFile), { recursive: true });
    writeFileSync(options.reportFile, buildDisambiguationReport(disambiguation), 'utf8');
    reportFile = options.reportFile;
  }

  const settled = routed.filter((item) => item.verdict === 'settled');
  const ambiguous = routed.filter((item) => item.verdict === 'ambiguous');
  const rejected = routed.filter((item) => item.verdict === 'reject');
  const orphan = routed.filter((item) => item.verdict === 'orphan');

  const replayResult: ReplayResult = {
    logDir: options.logDir,
    files: names,
    stats,
    routed,
    settled: settled.length,
    ambiguous: ambiguous.length,
    rejected: rejected.length,
    orphan: orphan.length,
    manual_review: result.manual_review.length,
    alerts: result.alerts.length,
    backpressure: result.backpressure,
    claimed: result.claimed,
    conflicts: result.conflicts,
    disambiguation,
    converged: disambiguation.filter((item) => item.verdict === 'converged').length,
    still_ambiguous: disambiguation.filter((item) => item.verdict === 'ambiguous').length,
    counts,
    claims,
    pending_ingest: pendingIngest,
    disambiguation_reviews: disambiguationReviews,
    driver_name: driverName,
    out_file: outFile,
    report_file: reportFile,
    first: settled[0],
  };

  ledger?.close();
  return replayResult;
}
