/**
 * 运行摘要（可观测性 · 任务 42）。
 *
 * ── 这一层回答什么 ──────────────────────────────────────────────────────
 *
 * 早班第一件事，值班工程师想知道的是一句话：
 * **「昨晚到现在，程序处理了多少事、认出了多少影响、有多少没人管、
 * 三个源通没通？」**
 *
 * 这个摘要必须**只有一个口径**。本产品里同一批事实散在三处：
 *
 * | 事实在哪 | 谁在写 |
 * |---|---|
 * | 事件 / 证据行 / 归属边 | 归因索引引擎写台账 |
 * | 判定（已了结 / 无主 / 歧义 / 需补发） | 影响面分类写 `verdicts` 与 `event_states` |
 * | 降级（模型不可达退回规则对账） | 降级路径写 `degradations` |
 * | 派单（出了几张工单） | 出站客户端写 `outbound_dispatches` |
 *
 * 如果摘要自己再数一遍，就会出现「摘要说派了 3 张，台账里躺着 4 张」——
 * 而这种不一致**会直接变成误判**：值班工程师以为某单已经派出去了。
 * 所以摘要**只读台账，不自己重算**。
 *
 * ── 数字口径 ────────────────────────────────────────────────────────────
 *
 * | 字段 | 口径 | 台账来源 |
 * |---|---|---|
 * | `events` | 处理事件数 | `countEvents()` |
 * | `attributions` | 归因数（事件 ↔ 业务单号 的边） | `countAttributions()` |
 * | `orphan` | 无主事件数 | `countByVerdict().orphan` |
 * | `ambiguous` | 歧义事件数 | `countByVerdict().ambiguous` |
 * | `degraded` | 仍处于降级态的事件数 | `countDegradations('degraded')` |
 * | `dispatched` | 已派出的工单数 | `countOutboundDispatches()` |
 * | `sources` | 三个取数源的可用性 | 探活（注入，便于测试） |
 * | `duration_ms` | 本次运行总耗时 | 调用方计时传入 |
 *
 * 「降级数」只算**还在降级态**的：人工判读结案后（`resolved`）就不该再占名额，
 * 否则摘要会一直说「还有 3 条降级」，而人早判完了。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 参考实现：`github_ref/macro/apps/web/src/lib/graphql-cache/worker/cache-engine-runtime.ts`
 * L505-519 —— 一次初始化无论成败都记同一条遥测，字段固定
 * （`name / operationCategory / outcome / errorCode / durationMs`）。
 *
 * 源产品的纪律：**成功与失败用同一套字段**，只有 `outcome` 与 `errorCode` 不同，
 * 于是「成功率和耗时」可以从同一份记录里直接算出来，不必各写一套统计。
 *
 * 融合后：运行摘要是**台账的另一种读法** —— 成功（已派单）与失败（无主 / 歧义 /
 * 降级 / 待重投）走同一组字段，不另设一套「成功指标」。
 */
import type { ImpactDatasetSource } from '../core/impact-dataset.ts';
import type { Ledger } from './repo.ts';

/** 运行摘要。 */
export interface RunSummary {
  /** 摘要生成时刻（ISO8601）。 */
  generated_at: string;
  /** 处理事件数。 */
  events: number;
  /** 归因数（事件 ↔ 业务单号 的边条数）。 */
  attributions: number;
  /** 无主事件数（认不出影响哪张单）。 */
  orphan: number;
  /** 歧义事件数（多主待人工判读）。 */
  ambiguous: number;
  /** 仍处于降级态的事件数（模型不可达退回规则对账）。 */
  degraded: number;
  /** 已派出的工单数。 */
  dispatched: number;
  /** 待重投的出站条目数（送出去没拿到回执的）。 */
  pending_outbound: number;
  /** 三个取数源的可用性（顺序固定）。 */
  sources: ImpactDatasetSource[];
  /** 本次运行总耗时（毫秒）。 */
  duration_ms: number;
}

/** 建摘要时的输入。 */
export interface RunSummaryOptions {
  /** 三个源的可用性（不传则按空数组）。 */
  sources?: ImpactDatasetSource[] | undefined;
  /** 本次运行总耗时（毫秒）。 */
  duration_ms?: number | undefined;
  /** 摘要生成时刻（缺省取当前时间）。 */
  generated_at?: string | undefined;
}

/**
 * 从台账生成一份运行摘要。
 *
 * **只读**：不写台账、不改任何业务状态。
 *
 * @param ledger 台账
 * @param options 输入
 */
export function buildRunSummary(
  ledger: Ledger,
  options: RunSummaryOptions = {},
): RunSummary {
  const byVerdict = ledger.countByVerdict();
  return {
    generated_at: options.generated_at ?? new Date().toISOString(),
    events: ledger.countEvents(),
    attributions: ledger.countAttributions(),
    orphan: byVerdict['orphan'] ?? 0,
    ambiguous: byVerdict['ambiguous'] ?? 0,
    degraded: ledger.countDegradations('degraded'),
    dispatched: ledger.countOutboundDispatches(),
    pending_outbound: ledger.countPendingOutbound('pending'),
    sources: options.sources ?? [],
    duration_ms: options.duration_ms ?? 0,
  };
}

/**
 * 把摘要渲染成几行人话（终端与日志用）。
 *
 * @param summary 摘要
 */
export function formatRunSummary(summary: RunSummary): string[] {
  const lines = [
    `[摘要] 事件 ${summary.events} · 归因 ${summary.attributions} · 孤儿 ${summary.orphan}` +
      ` · 歧义 ${summary.ambiguous} · 降级 ${summary.degraded} · 已派单 ${summary.dispatched}` +
      ` · 待重投 ${summary.pending_outbound}`,
    `[耗时] ${summary.duration_ms.toFixed(1)} ms · 生成于 ${summary.generated_at}`,
  ];
  if (summary.sources.length > 0) {
    lines.push(
      `[源] ${summary.sources
        .map((source) => `${source.label}=${source.state}${source.reason ? `（${source.reason}）` : ''}`)
        .join(' · ')}`,
    );
  }
  return lines;
}
