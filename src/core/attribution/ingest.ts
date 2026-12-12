import { ORPHAN_REASONS, type EvidenceSource } from '../types.ts';
import {
  BackpressureCoordinator,
  SOURCE_LABELS,
  type BackpressureConfig,
  type BackpressureMetrics,
  type MetricsSink,
  type PendingIngestSink,
} from './backpressure.ts';
import {
  ClaimRegistry,
  claimConflictToManualReview,
} from './claim.ts';
import {
  ALERT_CODES,
  buildAlert,
  countByReason,
  type ManualReviewItem,
  type RoutingAlert,
  type RoutingCounters,
} from './manual-review.ts';
import { routeWithSummary, type RoutableRecord, type RoutedEvent } from './router.ts';

/**
 * 归因主路径：投递记录 → 有界缓冲 → 归属路由 → 一次性认领。
 *
 * 这一段把归属索引引擎的前三块拼成一条流水线：
 *
 * ```
 *   记录 ──▶ 有界缓冲（按源分队列 · 慢源不拖垮快源 · 溢出落盘不丢）
 *          ──▶ 归属路由（R1 / R5 / R6 / R7 · 内存内的一次性认领）
 *          ──▶ 台账认领（R5 落库版 · 事务 + 唯一约束 · 跨运行仍然生效）
 *          ──▶ 路由结果 + 待人工清单 + 告警 + 运行计量
 * ```
 *
 * 为什么要两遍认领：
 *
 * - **内存版**（`router.ts`）管的是**一次运行内**的同请求冲突；
 * - **台账版**（`claim.ts`）管的是**跨运行、跨进程**的同请求冲突 ——
 *   桌面常驻工具会同时有主进程、渲染进程和运维 CLI 通道，
 *   还会把同一批失败反复投递。内存 Map 管不到这些。
 *
 * 台账版的判定**更严**：抢不到的一方转「待人工」，不写归属边，
 * 也**不覆盖**先到者的归属。
 */

/** 入料参数。 */
export interface IngestInput {
  /** 待归因的记录。 */
  records: readonly RoutableRecord[];
  /** 证据来源标签，默认按网关日志。 */
  source?: EvidenceSource | undefined;
  /** 背压配置；不给就用默认容量。 */
  config?: Partial<BackpressureConfig> | undefined;
  /** 溢出落盘去处；不给就用内存版（同样不丢）。 */
  pending?: PendingIngestSink | undefined;
  /** 运行指标去处；不给就不写。 */
  metrics?: MetricsSink | undefined;
  /** 认领注册表；不给就只做内存版认领。 */
  registry?: ClaimRegistry | undefined;
  /** 时间窗桶宽（秒）。 */
  bucket_seconds?: number | undefined;
}

/** 入料产出。 */
export interface IngestOutput {
  /** 路由后的事件（认领冲突会改写判定）。 */
  routed: RoutedEvent[];
  /** 「待人工」清单：孤儿 + 歧义 + 拒判 + 认领冲突。 */
  manual_review: ManualReviewItem[];
  /** 告警通道。 */
  alerts: RoutingAlert[];
  /** 运行计数。 */
  counters: RoutingCounters;
  /** 背压计量。 */
  backpressure: BackpressureMetrics;
  /** 台账认领成功条数（含幂等重放）。 */
  claimed: number;
  /** 认领冲突条数（转待人工，不覆盖先到者）。 */
  conflicts: number;
}

/**
 * 跑一遍归因主路径。
 *
 * @param input 入料参数
 */
export async function ingestRecords(input: IngestInput): Promise<IngestOutput> {
  const source = input.source ?? SOURCE_LABELS.GATEWAY_LOG;

  // ── ① 有界缓冲：按源分队列，慢源只压自己 ────────────────────────────
  const coordinator = new BackpressureCoordinator<RoutableRecord>({
    config: input.config,
    pending: input.pending,
    metrics: input.metrics,
  });

  // **消费者就在旁边，所以队列满了就取走一批**。
  //
  // 这一段原来是「先把几千条全投进队列，再统一取出来路由」，于是：
  // 队列（容量 1028）先满 → 之后每一条都要等满 `wait_timeout_ms`（2 秒）
  // 才按「宁慢不丢」落盘成待处理项 —— 2443 条能拖成**几十分钟**，
  // 夜间批量失败场景直接不可用（本轮基准任务实测撞出来的，见
  // `reports/bench-attribution.md` 第六节与 discoveries.md D-005）。
  //
  // 现在改成「投到上限就先取走一批」：
  // - 队列水位仍然**真实地涨到上限**（`peak_depth` 仍能看出上界在哪）；
  // - `dropped` 仍然恒为 0，溢出项仍然按同一套落盘逻辑处理；
  // - 但生产者不会被自己的缓冲拖住 —— 消费者与生产者在同一个函数里，
  //   队列满的那一刻就有人取。
  //
  // 路由语义**不变**：取出来的记录顺序与投进去的顺序一致，
  // 仍然是一次全局路由（跨投递文件的同请求冲突照样由 R5 认领链拦住）。
  const buffered: RoutableRecord[] = [];
  const drain = (): void => {
    for (;;) {
      const item = coordinator.take(source);
      if (!item) break;
      buffered.push(item.payload);
    }
  };

  for (const record of input.records) {
    if (coordinator.depth(source) >= coordinator.config.capacity) {
      drain();
    }
    await coordinator.offer(source, record);
  }
  drain();

  // ── ② 归属路由（内存版 R5）─────────────────────────────────────────
  const summary = routeWithSummary(buffered, {
    source: source as EvidenceSource,
    bucket_seconds: input.bucket_seconds,
  });
  const routed = summary.events;
  const manualReview: ManualReviewItem[] = [...summary.manual_review];
  const alerts: RoutingAlert[] = [...summary.alerts];

  // ── ③ 台账认领（R5 落库版）：抢不到的一方转待人工，不覆盖先到者 ──────
  let claimed = 0;
  let conflicts = 0;

  if (input.registry) {
    for (const item of routed) {
      if (item.verdict !== 'settled') continue;
      const business_key = item.business_key;
      if (!business_key) continue;

      const outcome = input.registry.claim({
        event_fp: item.event.event_fp,
        interface_code: item.event.interface_code,
        request_serial: item.event.request_serial,
        business_key,
      });

      if (outcome.ok) {
        claimed += 1;
        continue;
      }

      conflicts += 1;
      item.verdict = 'reject';
      item.gold_verdict = 'reject';
      item.business_key = undefined;
      item.orphan_reason = ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT;
      item.event.orphan_reason = ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT;
      item.claimed_by = outcome.claimed_by;
      item.reason = `认领冲突：${outcome.reason}，先到者 ${outcome.claimed_by}；本次不写归属边，转人工判读`;
      item.rules.push('R5');

      manualReview.push(
        claimConflictToManualReview({
          event_fp: item.event.event_fp,
          occurred_at: item.event.occurred_at,
          interface_code: item.event.interface_code,
          request_serial: item.event.request_serial,
          business_key,
          outcome,
        }),
      );
      alerts.push(
        buildAlert({
          level: 'warn',
          code: ALERT_CODES.REQUEST_ALREADY_CLAIMED,
          message: item.reason,
          event_fp: item.event.event_fp,
          occurred_at: item.event.occurred_at,
        }),
      );
    }
  }

  const counters: RoutingCounters = {
    total: routed.length,
    settled: routed.filter((item) => item.verdict === 'settled').length,
    ambiguous: routed.filter((item) => item.verdict === 'ambiguous').length,
    orphan: routed.filter((item) => item.verdict === 'orphan').length,
    reject: routed.filter((item) => item.verdict === 'reject').length,
    by_reason: countByReason(routed),
  };

  return {
    routed,
    manual_review: manualReview,
    alerts,
    counters,
    backpressure: coordinator.snapshot(),
    claimed,
    conflicts,
  };
}
