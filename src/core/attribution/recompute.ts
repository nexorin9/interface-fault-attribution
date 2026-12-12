import type {
  AttributionRow,
  EventStateRow,
  RecomputeAuditRow,
  StaleMarkRow,
  TicketRow,
} from '../../ledger/repo.ts';
import {
  BackpressureCoordinator,
  type BackpressureMetrics,
  type MetricsSink,
  type PendingIngestSink,
} from './backpressure.ts';
import { businessKeyKind } from './key-extract.ts';
import type { FailureEvent, RouteVerdict } from '../types.ts';

/**
 * 增量重算与失效标记（归属索引引擎⑦ · 任务 12）。
 *
 * 接口故障常常**不是**在失败那一刻被报障的：结算清单上传失败，科室可能
 * 第二天才来说；而在这中间，那张业务单据可能已经**补写**、**改单**、**退费**
 * 或**结算**过。早先那句「这张单受影响」于是可能已经不成立。
 *
 * ```
 *   HIS 只读视图出现状态变化
 *        │
 *        ├─ 找出命中该业务单号的所有归属边 ──▶ 标记为「待重算」
 *        │                                        （幂等：同一变更重复到达不重复标记）
 *        └─ 逐条重算（受有界队列保护）
 *                 ├─ 结论不变 ──▶ 只把标记结掉，**不写变更审计**
 *                 ├─ 结论变化 ──▶ 写变更审计（前后结论 / 依据行 / 重算时间 / 触发原因）
 *                 ├─ 未派单   ──▶ 自动应用新结论（改归属边 / 改事件判定）
 *                 └─ 已派单   ──▶ **不自动改写**，只留痕 + 标记「需人工跟单」
 * ```
 *
 * ── 三条硬规则 ────────────────────────────────────────────────────────
 *
 * 1. **查不到 ≠ 失效**。HIS 侧查询失败时归属结论**保持不变**，只写告警。
 *    源不可用就把结论判成失效，等于用一次连不上库把已经查清的影响面
 *    从清单里抹掉 —— 这比晚点重算糟得多。
 * 2. **已派单的工单不被自动改写**。工单已经发到科室与厂商手里，产品侧
 *    单方面改写只会造成两边说法不一致；因此只留痕，由人决定要不要跟单。
 * 3. **结论不变不写审计**。审计流水是给「结论变过」这件事留证据的；
 *    每次重算都塞一条，值班工程师就再也看不出哪条真的变了。
 *
 * ── 与参考实现的语义对应（任务 12 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 * 的 `bind()` L373-382：
 *
 * ```rust
 * /// Rebinding replaces: the newest view receives this session's frames, and
 * /// whatever the displaced one was still waiting for is forgotten. That is
 * /// what makes a session whose actor died recoverable - it binds again and
 * /// the stale queue goes with it - ...
 * ```
 *
 * 源产品的语义是**重绑定即替换**：新视图接手，旧的等待被作废，
 * 陈旧的队列随之丢弃 —— 源侧**不保留**失效状态。
 *
 * 融合后的医院语义：**作废**的部分照搬（陈旧的归属结论必须被替换，
 * 不能继续拿旧结论去派单），**保留**的部分是本院新建：源产品丢掉陈旧状态，
 * 本院必须把它**留痕**（`attribution_recomputes` 变更审计）——
 * 院内责任链要求「这条结论为什么变过」有据可查，而且已派单的工单
 * 不能因为一次重算就被产品侧单方面改写。
 */

/** 触发重算的状态变更类别。 */
export const RECOMPUTE_TRIGGERS = {
  /** 补写：单据被补充材料 / 补录。 */
  SUPPLEMENT: 'supplement',
  /** 改单：单据被修改，可能生成新单号。 */
  AMEND: 'amend',
  /** 退费 / 作废 / 撤销 / 取消：单据不再有后续处理空间。 */
  REFUND: 'refund',
  /** 结算：单据已结算完成。 */
  SETTLE: 'settle',
  /** 其余状态变化。 */
  OTHER: 'other',
} as const;

export type RecomputeTrigger = (typeof RECOMPUTE_TRIGGERS)[keyof typeof RECOMPUTE_TRIGGERS];

/** 触发类别的中文标签，进审计与告警文案。 */
export const TRIGGER_LABELS: Record<RecomputeTrigger, string> = {
  supplement: '补写',
  amend: '改单',
  refund: '退费',
  settle: '结算',
  other: '状态变更',
};

/**
 * 终结态：这些状态的单据**不再有后续处理空间**。
 *
 * 用**精确匹配**而不是包含匹配 —— 「退费申请中」还不是退费，
 * 按包含匹配会把它当成已退费，从而误撤掉一条还该跟进的影响面。
 */
export const TERMINAL_STATUSES: readonly string[] = [
  '已退费',
  '退费',
  '已退款',
  '退款',
  '已作废',
  '作废',
  '已撤销',
  '撤销',
  '已取消',
  '取消',
];

/** 重算原因码。 */
export const RECOMPUTE_REASONS = {
  /** 原归属结论失效。 */
  INVALIDATED: 'RECOMPUTE_INVALIDATED',
  /** 归属转移到新单号。 */
  TRANSFERRED: 'RECOMPUTE_TRANSFERRED',
  /** HIS 侧不可用：结论保持不变。 */
  SOURCE_UNAVAILABLE: 'RECOMPUTE_SOURCE_UNAVAILABLE',
} as const;

/** 失效标记的状态。 */
export const STALE_MARK_STATES = {
  /** 待重算。 */
  PENDING: 'pending',
  /** 已重算，结论未变或已应用。 */
  RESOLVED: 'resolved',
  /** 已重算，但事件已派单：不自动改写，等人跟单。 */
  PENDING_FOLLOWUP: 'pending_followup',
} as const;

/** HIS 只读视图里的一行单据。 */
export interface HisOrderState {
  /** 业务单号（权威标识）。 */
  business_key: string;
  /** 单据状态。 */
  status: string;
  /** HIS 侧时间字段（院内本地时间 ISO8601）。 */
  updated_at: string;
  /** 科室（视图带才有）。 */
  dept?: string | undefined;
  /** 金额（视图带才有）。 */
  amount?: number | undefined;
  /** 该单据对应的接口编码（视图带才有；带了就要核对）。 */
  interface_code?: string | undefined;
  /** 本单取代的业务单号（补写 / 改单生成的新单指向原单）。 */
  supersedes?: string | undefined;
}

/**
 * 单据状态来源的**窄端口**。
 *
 * 引擎只认这一个接口：具体连库、只读护栏、编码兜底由取数适配层
 * （`src/adapters/sql-view/order-status-source.ts`）负责，
 * 引擎不碰 DSN、不碰凭据。
 */
export interface HisOrderStateSource {
  /** 来源标识，进台账与运行指标。 */
  readonly id: string;
  /** 按业务单号取当前状态；查无此单返回 `undefined`。 */
  fetchOrder(business_key: string): Promise<HisOrderState | undefined>;
}

/** 一次业务单据的状态变更。 */
export interface OrderStatusChange {
  /** 发生变更的业务单号。 */
  business_key: string;
  /** 变更类别。 */
  trigger: RecomputeTrigger;
  /** 变更前的状态。 */
  previous_status?: string | undefined;
  /** 变更后的状态。 */
  current_status?: string | undefined;
  /** HIS 侧变更时刻。 */
  changed_at: string;
  /** 补写 / 改单后的新单号（单号转移场景）。 */
  new_business_key?: string | undefined;
}

/** 重算配置。 */
export interface RecomputeConfig {
  /** 重算队列容量（有界）。 */
  queue_capacity?: number | undefined;
  /** 队列满时的最长等待（毫秒）；超时后落盘为待处理项。 */
  wait_timeout_ms?: number | undefined;
  /** 终结态集合。 */
  terminal_statuses?: readonly string[] | undefined;
  /** HIS 视图名，写进依据行。 */
  view_name?: string | undefined;
}

/** 解析后的重算配置。 */
export interface ResolvedRecomputeConfig {
  queue_capacity: number;
  wait_timeout_ms: number;
  terminal_statuses: readonly string[];
  view_name: string;
}

/** 默认配置。 */
export const DEFAULT_RECOMPUTE_CONFIG: ResolvedRecomputeConfig = {
  queue_capacity: 1028,
  wait_timeout_ms: 2000,
  terminal_statuses: TERMINAL_STATUSES,
  view_name: 'v_biz_order',
};

/**
 * 解析并校验配置。配置非法**直接抛错**，不静默回退默认值。
 *
 * @param config 重算配置
 */
export function resolveRecomputeConfig(config: RecomputeConfig = {}): ResolvedRecomputeConfig {
  const queueCapacity = config.queue_capacity ?? DEFAULT_RECOMPUTE_CONFIG.queue_capacity;
  const waitTimeout = config.wait_timeout_ms ?? DEFAULT_RECOMPUTE_CONFIG.wait_timeout_ms;
  const terminal = config.terminal_statuses ?? DEFAULT_RECOMPUTE_CONFIG.terminal_statuses;

  if (!Number.isInteger(queueCapacity) || queueCapacity < 1) {
    throw new Error(`重算队列容量非法：${queueCapacity}（须为 ≥1 的整数）`);
  }
  if (!Number.isFinite(waitTimeout) || waitTimeout < 0) {
    throw new Error(`重算队列等待上限非法：${waitTimeout}（须为 ≥0 的毫秒数）`);
  }
  if (terminal.length === 0) {
    throw new Error('终结态集合为空：所有状态都会被当成已终结，归属边会被误撤');
  }
  return {
    queue_capacity: queueCapacity,
    wait_timeout_ms: waitTimeout,
    terminal_statuses: [...terminal],
    view_name: config.view_name ?? DEFAULT_RECOMPUTE_CONFIG.view_name,
  };
}

/** 重算依赖的持久化窄接口（由 `src/ledger/repo.ts` 的 `Ledger` 实现）。 */
export interface RecomputeRepository {
  transaction<T>(fn: () => T): T;
  getEvent(event_fp: string): FailureEvent | undefined;
  getEventState(event_fp: string): EventStateRow | undefined;
  writeEvent(event: FailureEvent, nowIso: string): void;
  writeEventState(
    event_fp: string,
    verdict: RouteVerdict,
    reason: string,
    reason_code: string | undefined,
    nowIso: string,
  ): void;
  writeBusinessKey(business_key: string, key_kind: string, nowIso: string): void;
  writeAttribution(event_fp: string, business_key: string, verdict: RouteVerdict, nowIso: string): void;
  deleteAttribution(event_fp: string, business_key: string): void;
  listAttributionsByBusinessKey(business_key: string): AttributionRow[];
  listBusinessKeysByEventFp(event_fp: string): string[];
  getTicketByEventFp(event_fp: string): TicketRow | undefined;
  markAttributionStale(row: StaleMarkRow): void;
  getStaleMark(event_fp: string, business_key: string): StaleMarkRow | undefined;
  listStaleMarks(state?: string): StaleMarkRow[];
  resolveStaleMark(
    event_fp: string,
    business_key: string,
    state: string,
    resolved_at: string | undefined,
    note: string,
  ): void;
  countStaleMarks(state?: string): number;
  writeRecomputeAudit(row: RecomputeAuditRow): void;
  listRecomputeAudits(event_fp?: string): RecomputeAuditRow[];
  countRecomputeAudits(): number;
}

/** 一条失效标记。 */
export interface StaleMark {
  event_fp: string;
  business_key: string;
  trigger: RecomputeTrigger;
  previous_status?: string | undefined;
  current_status?: string | undefined;
  changed_at: string;
  new_business_key?: string | undefined;
  marked_at: string;
  state: string;
  resolved_at?: string | undefined;
  note: string;
}

/**
 * 把台账行读成引擎内的失效标记。
 *
 * 台账用下划线列名，引擎用驼峰字段名 —— 这一层转换放在这里，
 * 免得每个调用点各写一遍字段映射（映射写错了就是静默的字段错位）。
 *
 * @param row 台账行
 */
export function toStaleMark(row: StaleMarkRow): StaleMark {
  return {
    event_fp: row.event_fp,
    business_key: row.business_key,
    trigger: row.trigger_kind as RecomputeTrigger,
    previous_status: row.previous_status ?? undefined,
    current_status: row.current_status ?? undefined,
    changed_at: row.changed_at,
    new_business_key: row.new_business_key ?? undefined,
    marked_at: row.marked_at,
    state: row.state,
    resolved_at: row.resolved_at ?? undefined,
    note: row.note,
  };
}

/** 一次重算的结论。 */
export interface RecomputeOutcome {
  event_fp: string;
  business_key: string;
  trigger: RecomputeTrigger;
  /** 归属结论是否发生变化。 */
  changed: boolean;
  /** 重算后的归属判定（事件级；未应用时为「若应用则会是」的判定）。 */
  new_verdict: RouteVerdict;
  /** 重算后的归属单号（单号转移场景）。 */
  new_business_key?: string | undefined;
  /** HIS 侧当前状态。 */
  current_status?: string | undefined;
  /** 新结论是否已自动应用（已派单的事件恒为 false）。 */
  applied: boolean;
  /** 是否需要人工跟单（已派单工单不被自动改写）。 */
  follow_up_required: boolean;
  /** 已挂的工单号。 */
  ticket_id?: string | undefined;
  /** 依据行（`文件名:行号` / `视图名:业务单号`）。 */
  basis: string[];
  /** 中文说明。 */
  reason: string;
  /** 原因码。 */
  reason_code?: string | undefined;
  /** 本次是否写了变更审计。 */
  audit_written: boolean;
  /** 幂等重放：本次没有重复写审计。 */
  idempotent?: boolean | undefined;
  /** 重算时间。 */
  recomputed_at: string;
}

/** 一次批量重算的结果。 */
export interface RecomputeBatchResult {
  /** 本次标记出的失效标记。 */
  marks: StaleMark[];
  /** 逐条重算结论。 */
  outcomes: RecomputeOutcome[];
  /** 计数。 */
  counters: RecomputeCounters;
  /** 有界队列计量。 */
  backpressure: BackpressureMetrics;
  /** 告警。 */
  alerts: RecomputeAlert[];
}

/** 批量重算的计数。 */
export interface RecomputeCounters {
  /** 状态变更条数。 */
  changes: number;
  /** 标出的失效标记数。 */
  marked: number;
  /** 状态变更未命中任何归属边的条数。 */
  unaffected: number;
  /** 重算条数。 */
  recomputed: number;
  /** 结论变化条数。 */
  changed: number;
  /** 结论未变条数。 */
  unchanged: number;
  /** 需要人工跟单条数（已派单）。 */
  follow_up: number;
  /** HIS 侧不可用条数。 */
  source_unavailable: number;
  /** 写入变更审计条数。 */
  audits: number;
}

/** 一条告警。 */
export interface RecomputeAlert {
  level: 'warn' | 'info';
  code: string;
  message: string;
  event_fp: string;
  business_key: string;
}

/** 告警码。 */
export const RECOMPUTE_ALERT_CODES = {
  /** HIS 侧不可用，结论保持不变。 */
  SOURCE_UNAVAILABLE: 'RECOMPUTE_SOURCE_UNAVAILABLE',
  /** 已派单工单未被自动改写，需人工跟单。 */
  FOLLOWUP_REQUIRED: 'RECOMPUTE_FOLLOWUP_REQUIRED',
  /** 结论变了。 */
  CONCLUSION_CHANGED: 'RECOMPUTE_CONCLUSION_CHANGED',
} as const;

/** 重算引擎选项。 */
export interface RecomputeEngineOptions {
  /** 配置。 */
  config?: RecomputeConfig | undefined;
  /** 落库时间源（测试可注入固定值）。 */
  now?: (() => string) | undefined;
  /** 溢出落盘去处。 */
  pending?: PendingIngestSink | undefined;
  /** 运行指标去处。 */
  metrics?: MetricsSink | undefined;
}

/** 判定输入（纯函数用，便于单测）。 */
export interface RecomputeDecisionInput {
  /** 失败事件。 */
  event: FailureEvent;
  /** 重算前的判定。 */
  previous_verdict: RouteVerdict;
  /** 重算前的归属单号。 */
  previous_business_key: string;
  /** 触发类别。 */
  trigger: RecomputeTrigger;
  /** 变更前的单据状态。 */
  previous_status?: string | undefined;
  /** HIS 侧当前状态；`undefined` = 查无此单。 */
  current?: HisOrderState | undefined;
  /** 新单号当前状态（单号转移场景）。 */
  transferred?: HisOrderState | undefined;
  /** HIS 侧不可用。 */
  source_unavailable?: boolean | undefined;
  /** HIS 侧错误说明。 */
  source_error?: string | undefined;
}

/** 判定结论（纯函数用）。 */
export interface RecomputeDecision {
  /** 归属结论是否变化。 */
  changed: boolean;
  /** 重算后的归属单号（转移场景）。 */
  new_business_key?: string | undefined;
  /** 重算后的归属是否仍成立。 */
  attribution_valid: boolean;
  /** 中文说明。 */
  reason: string;
  /** 原因码。 */
  reason_code?: string | undefined;
  /** 当前状态。 */
  current_status?: string | undefined;
  /** 依据行。 */
  basis: string[];
}

/**
 * 判断某个状态是不是终结态（精确匹配）。
 *
 * @param status 单据状态
 * @param cfg 配置
 */
export function isTerminalStatus(status: string, cfg: ResolvedRecomputeConfig): boolean {
  return cfg.terminal_statuses.includes(status.trim());
}

/**
 * 按状态内容判断触发类别。
 *
 * 退费 / 作废一类用精确匹配（见 `TERMINAL_STATUSES` 的说明），
 * 其余用包含匹配（「已补写」「已结算」这类前缀式状态）。
 *
 * @param current_status 变更后的状态
 */
export function classifyTrigger(current_status: string | undefined): RecomputeTrigger {
  const status = (current_status ?? '').trim();
  if (status === '') return RECOMPUTE_TRIGGERS.OTHER;
  if (TERMINAL_STATUSES.includes(status)) return RECOMPUTE_TRIGGERS.REFUND;
  if (/补写|补充/.test(status)) return RECOMPUTE_TRIGGERS.SUPPLEMENT;
  if (/改单|修改/.test(status)) return RECOMPUTE_TRIGGERS.AMEND;
  if (/结算/.test(status)) return RECOMPUTE_TRIGGERS.SETTLE;
  return RECOMPUTE_TRIGGERS.OTHER;
}

/**
 * 比对两份 HIS 只读视图快照，得出状态变更清单。
 *
 * 两条来源：
 * 1. 同一业务单号的状态变了（补写 / 退费 / 结算…）；
 * 2. 新单据的 `supersedes` 指向旧单号（改单 / 补写生成的新单）⇒ 单号转移。
 *
 * @param before 变更前的快照
 * @param after 变更后的快照
 */
export function detectStatusChanges(
  before: readonly HisOrderState[],
  after: readonly HisOrderState[],
): OrderStatusChange[] {
  const beforeMap = new Map(before.map((order) => [order.business_key, order]));
  const changes: OrderStatusChange[] = [];

  for (const order of after) {
    const previous = beforeMap.get(order.business_key);
    if (previous && previous.status !== order.status) {
      changes.push({
        business_key: order.business_key,
        trigger: classifyTrigger(order.status),
        previous_status: previous.status,
        current_status: order.status,
        changed_at: order.updated_at,
      });
    }
  }

  // 单号转移：新单取代旧单。
  for (const order of after) {
    if (!order.supersedes) continue;
    if (!beforeMap.has(order.supersedes)) continue;
    changes.push({
      business_key: order.supersedes,
      trigger: classifyTrigger(order.status),
      previous_status: beforeMap.get(order.supersedes)?.status,
      current_status: order.status,
      changed_at: order.updated_at,
      new_business_key: order.business_key,
    });
  }

  return changes;
}

/**
 * 纯判定函数：给定重算输入，算出新的归属结论。
 *
 * 拆成纯函数是为了让「结论变没变」这条判断可以脱离台账单测 ——
 * 这正是本任务最容易出错的地方。
 *
 * @param input 判定输入
 * @param cfg 配置
 */
export function decideRecompute(
  input: RecomputeDecisionInput,
  cfg: ResolvedRecomputeConfig,
): RecomputeDecision {
  const basis = input.event.evidence_refs.map((ref) => ref.locator);
  const triggerLabel = TRIGGER_LABELS[input.trigger];

  // ── 源不可用 ⇒ 结论保持不变（硬规则一）──────────────────────────────
  if (input.source_unavailable) {
    return {
      changed: false,
      attribution_valid: input.previous_verdict === 'settled',
      new_business_key: input.previous_business_key,
      reason:
        `HIS 只读视图不可用（${input.source_error ?? '未说明原因'}）；` +
        `本次不做重算，业务单号 ${input.previous_business_key} 的归属结论保持不变`,
      reason_code: RECOMPUTE_REASONS.SOURCE_UNAVAILABLE,
      basis,
    };
  }

  // ── 查无此单 ⇒ 原归属对象已不存在，结论失效 ─────────────────────────
  if (!input.current) {
    return {
      changed: true,
      attribution_valid: false,
      reason:
        `业务单号 ${input.previous_business_key} 在 HIS 只读视图已查无此单` +
        `（触发：${triggerLabel}）；原归属结论失效，该单不再作为受影响待处理对象`,
      reason_code: RECOMPUTE_REASONS.INVALIDATED,
      basis,
    };
  }

  const current = input.current;
  const hisLocator = `${cfg.view_name}:${current.business_key}`;

  // ── 接口语义不符 ⇒ 这张单已不归属本接口 ─────────────────────────────
  if (current.interface_code && current.interface_code !== input.event.interface_code) {
    return {
      changed: true,
      attribution_valid: false,
      reason:
        `业务单号 ${current.business_key} 当前归属接口 ${current.interface_code}，` +
        `与失败接口 ${input.event.interface_code} 不一致（触发：${triggerLabel}）；原归属结论失效`,
      reason_code: RECOMPUTE_REASONS.INVALIDATED,
      basis: [...basis, hisLocator],
      current_status: current.status,
    };
  }

  // ── 终结态（退费 / 作废 / 撤销 / 取消）⇒ 该单已无后续处理空间 ─────────
  if (isTerminalStatus(current.status, cfg)) {
    return {
      changed: true,
      attribution_valid: false,
      reason:
        `业务单号 ${current.business_key} 当前状态「${current.status}」已无后续处理空间` +
        `（触发：${triggerLabel}）；原归属结论失效，该单不再作为受影响待处理对象`,
      reason_code: RECOMPUTE_REASONS.INVALIDATED,
      basis: [...basis, hisLocator],
      current_status: current.status,
    };
  }

  // ── 单号转移（补写 / 改单生成新单）──────────────────────────────────
  if (input.transferred) {
    const moved = input.transferred;
    const movedLocator = `${cfg.view_name}:${moved.business_key}`;
    if (moved.interface_code && moved.interface_code !== input.event.interface_code) {
      return {
        changed: true,
        attribution_valid: false,
        reason:
          `业务单号 ${input.previous_business_key} 因${triggerLabel}应转移至新单据 ${moved.business_key}，` +
          `但新单据当前归属接口 ${moved.interface_code} 与失败接口 ${input.event.interface_code} 不一致；` +
          `归属无法转移，结论失效`,
        reason_code: RECOMPUTE_REASONS.INVALIDATED,
        basis: [...basis, hisLocator, movedLocator],
        current_status: current.status,
      };
    }
    return {
      changed: true,
      attribution_valid: true,
      new_business_key: moved.business_key,
      reason:
        `业务单号 ${input.previous_business_key} 因${triggerLabel}已由新单据 ${moved.business_key} 取代；` +
        `归属转移到 ${moved.business_key}`,
      reason_code: RECOMPUTE_REASONS.TRANSFERRED,
      basis: [...basis, hisLocator, movedLocator],
      current_status: current.status,
    };
  }

  // ── 其余：归属对象还在、接口语义没变 ⇒ 结论不变 ─────────────────────
  const from = input.previous_status ? `「${input.previous_status}」` : '（未知）';
  return {
    changed: false,
    attribution_valid: input.previous_verdict === 'settled',
    new_business_key: input.previous_business_key,
    reason:
      `业务单号 ${current.business_key} 状态由${from}变为「${current.status}」` +
      `（触发：${triggerLabel}），归属对象与接口语义均未变化；归属结论不变`,
    basis: [...basis, hisLocator],
    current_status: current.status,
  };
}

/**
 * 增量重算引擎。
 *
 * 三个动作：**标脏**（状态变更 ⇒ 归属边待重算）、**重算**（逐条重新判定）、
 * **留痕**（结论变了才写变更审计；已派单的只留痕不改写）。
 */
export class RecomputeEngine {
  private readonly repo: RecomputeRepository;
  private readonly source: HisOrderStateSource;
  private readonly config: ResolvedRecomputeConfig;
  private readonly queue: BackpressureCoordinator<StaleMark>;
  private readonly now: () => string;

  /**
   * @param repo 持久化窄接口
   * @param source HIS 单据状态来源
   * @param options 选项
   */
  constructor(
    repo: RecomputeRepository,
    source: HisOrderStateSource,
    options: RecomputeEngineOptions = {},
  ) {
    this.repo = repo;
    this.source = source;
    this.config = resolveRecomputeConfig(options.config ?? {});
    this.now = options.now ?? ((): string => new Date().toISOString());
    this.queue = new BackpressureCoordinator<StaleMark>({
      config: {
        capacity: this.config.queue_capacity,
        wait_timeout_ms: this.config.wait_timeout_ms,
      },
      pending: options.pending,
      metrics: options.metrics,
    });
  }

  /**
   * 把一次状态变更标到受影响的归属边上。
   *
   * 幂等：同一变更重复到达不会产生第二条标记（台账按
   * `(事件, 业务单号)` 唯一，且只有更新的变更才重新打开标记）。
   *
   * @param change 状态变更
   * @returns 本次标出的失效标记
   */
  markStale(change: OrderStatusChange): StaleMark[] {
    const edges = this.repo.listAttributionsByBusinessKey(change.business_key);
    const markedAt = this.now();
    const marks: StaleMark[] = [];

    this.repo.transaction(() => {
      for (const edge of edges) {
        const mark: StaleMarkRow = {
          event_fp: edge.event_fp,
          business_key: change.business_key,
          trigger_kind: change.trigger,
          previous_status: change.previous_status ?? null,
          current_status: change.current_status ?? null,
          changed_at: change.changed_at,
          new_business_key: change.new_business_key ?? null,
          marked_at: markedAt,
          state: STALE_MARK_STATES.PENDING,
          resolved_at: null,
          note:
            `业务单号 ${change.business_key} 状态变更（${TRIGGER_LABELS[change.trigger]}）触发归属边待重算`,
        };
        this.repo.markAttributionStale(mark);
        marks.push({
          event_fp: mark.event_fp,
          business_key: mark.business_key,
          trigger: change.trigger,
          previous_status: change.previous_status,
          current_status: change.current_status,
          changed_at: change.changed_at,
          new_business_key: change.new_business_key,
          marked_at: markedAt,
          state: mark.state,
          note: mark.note,
        });
      }
    });

    return marks;
  }

  /**
   * 重算一条失效标记。
   *
   * 幂等：标记已经重算过（台账里状态不是 `pending`）时，本次是**重放**，
   * 不再重复写变更审计 —— 夜间批量任务重跑一遍不该多出一堆审计行。
   *
   * @param mark 失效标记
   */
  async recomputeMark(mark: StaleMark): Promise<RecomputeOutcome> {
    const recomputedAt = this.now();

    // ── 幂等重放：这条标记已经重算过 ────────────────────────────────────
    const stored = this.repo.getStaleMark(mark.event_fp, mark.business_key);
    if (stored && stored.state !== STALE_MARK_STATES.PENDING) {
      const previous = this.repo.getEventState(mark.event_fp);
      const ticket = this.repo.getTicketByEventFp(mark.event_fp);
      return {
        event_fp: mark.event_fp,
        business_key: mark.business_key,
        trigger: mark.trigger,
        changed: false,
        new_verdict: previous?.verdict ?? 'orphan',
        applied: false,
        follow_up_required: stored.state === STALE_MARK_STATES.PENDING_FOLLOWUP,
        ticket_id: ticket?.ticket_id,
        basis: [],
        reason: `该失效标记已于先前重算（${stored.resolved_at ?? stored.marked_at}），本次为幂等重放，不重复写审计`,
        audit_written: false,
        idempotent: true,
        recomputed_at: recomputedAt,
      };
    }

    const event = this.repo.getEvent(mark.event_fp);
    if (!event) {
      this.repo.resolveStaleMark(
        mark.event_fp,
        mark.business_key,
        STALE_MARK_STATES.RESOLVED,
        recomputedAt,
        '事件已不在台账，无需重算',
      );
      return {
        event_fp: mark.event_fp,
        business_key: mark.business_key,
        trigger: mark.trigger,
        changed: false,
        new_verdict: 'orphan',
        applied: false,
        follow_up_required: false,
        basis: [],
        reason: '事件已不在台账，无需重算',
        audit_written: false,
        recomputed_at: recomputedAt,
      };
    }

    const previousState = this.repo.getEventState(mark.event_fp);
    const previousVerdict: RouteVerdict = previousState?.verdict ?? 'orphan';
    const previousReason = previousState?.reason ?? '';
    const ticket = this.repo.getTicketByEventFp(mark.event_fp);

    // ── 取 HIS 侧当前状态：查不成 ≠ 查不到 ─────────────────────────────
    let current: HisOrderState | undefined;
    let transferred: HisOrderState | undefined;
    let sourceUnavailable = false;
    let sourceError: string | undefined;
    try {
      current = await this.source.fetchOrder(mark.business_key);
      if (mark.new_business_key) {
        transferred = await this.source.fetchOrder(mark.new_business_key);
      }
    } catch (error) {
      sourceUnavailable = true;
      sourceError = error instanceof Error ? error.message : String(error);
    }

    const decision = decideRecompute(
      {
        event,
        previous_verdict: previousVerdict,
        previous_business_key: mark.business_key,
        trigger: mark.trigger,
        previous_status: mark.previous_status,
        current,
        transferred,
        source_unavailable: sourceUnavailable,
        source_error: sourceError,
      },
      this.config,
    );

    // ── 结论没变：只把标记结掉，不写变更审计（硬规则三）───────────────
    if (!decision.changed) {
      // 源不可用时标记**保持待重算**：等 HIS 侧恢复后还要再算一遍。
      const state = sourceUnavailable ? STALE_MARK_STATES.PENDING : STALE_MARK_STATES.RESOLVED;
      this.repo.resolveStaleMark(
        mark.event_fp,
        mark.business_key,
        state,
        sourceUnavailable ? undefined : recomputedAt,
        decision.reason,
      );
      return {
        event_fp: mark.event_fp,
        business_key: mark.business_key,
        trigger: mark.trigger,
        changed: false,
        new_verdict: previousVerdict,
        new_business_key: decision.new_business_key,
        current_status: decision.current_status,
        applied: false,
        follow_up_required: false,
        ticket_id: ticket?.ticket_id,
        basis: decision.basis,
        reason: decision.reason,
        reason_code: decision.reason_code,
        audit_written: false,
        recomputed_at: recomputedAt,
      };
    }

    // ── 结论变了：算清事件级新判定，再决定能不能自动应用 ───────────────
    // 事件级判定：转移 ⇒ 仍算已定位；原边撤掉后事件还挂着别的归属单号 ⇒ 仍算已定位；
    // 都没有 ⇒ 归属失效（reject）。
    const remainingKeys = this.repo
      .listBusinessKeysByEventFp(mark.event_fp)
      .filter((key) => key !== mark.business_key);
    const transferredTo = decision.new_business_key;
    const newVerdict: RouteVerdict =
      transferredTo || remainingKeys.length > 0 ? 'settled' : 'reject';

    // 已派单的工单不被自动改写（硬规则二）：只留痕 + 提示人工跟单。
    const ticketed = ticket !== undefined;
    const applied = !ticketed;

    if (applied) {
      this.repo.transaction(() => {
        this.repo.deleteAttribution(mark.event_fp, mark.business_key);
        if (transferredTo) {
          this.repo.writeBusinessKey(
            transferredTo,
            businessKeyKind(transferredTo) ?? 'unknown',
            recomputedAt,
          );
          this.repo.writeAttribution(mark.event_fp, transferredTo, 'settled', recomputedAt);
        }
        const keys = transferredTo ? [transferredTo] : [];
        this.repo.writeEvent({ ...event, business_keys: keys, orphan_reason: undefined }, recomputedAt);
        this.repo.writeEventState(
          mark.event_fp,
          newVerdict,
          decision.reason,
          decision.reason_code,
          recomputedAt,
        );
      });
    }

    // 变更审计：前后结论、依据行、重算时间、触发原因。
    const audit: RecomputeAuditRow = {
      event_fp: mark.event_fp,
      business_key: mark.business_key,
      trigger_kind: mark.trigger,
      previous_verdict: previousVerdict,
      new_verdict: newVerdict,
      previous_business_key: mark.business_key,
      new_business_key: transferredTo ?? null,
      previous_reason: previousReason,
      new_reason: decision.reason,
      basis: JSON.stringify(decision.basis),
      current_status: decision.current_status ?? null,
      applied: applied ? 1 : 0,
      follow_up_required: ticketed ? 1 : 0,
      ticket_id: ticket?.ticket_id ?? null,
      recomputed_at: recomputedAt,
    };
    this.repo.writeRecomputeAudit(audit);

    this.repo.resolveStaleMark(
      mark.event_fp,
      mark.business_key,
      ticketed ? STALE_MARK_STATES.PENDING_FOLLOWUP : STALE_MARK_STATES.RESOLVED,
      recomputedAt,
      decision.reason,
    );

    return {
      event_fp: mark.event_fp,
      business_key: mark.business_key,
      trigger: mark.trigger,
      changed: true,
      new_verdict: newVerdict,
      new_business_key: transferredTo,
      current_status: decision.current_status,
      applied,
      follow_up_required: ticketed,
      ticket_id: ticket?.ticket_id,
      basis: decision.basis,
      reason: decision.reason,
      reason_code: decision.reason_code,
      audit_written: true,
      recomputed_at: recomputedAt,
    };
  }

  /**
   * 批量重算（夜间批量失败场景）。
   *
   * 先把状态变更标到受影响的归属边上，再把标记投进**有界队列**逐条重算：
   * 队列满了 ⇒ 溢出项落盘为待处理项，**不丢**（丢弃数恒为 0）。
   *
   * @param changes 状态变更清单
   */
  async recomputeBatch(changes: readonly OrderStatusChange[]): Promise<RecomputeBatchResult> {
    const marks: StaleMark[] = [];
    let unaffected = 0;

    for (const change of changes) {
      const marked = this.markStale(change);
      if (marked.length === 0) {
        unaffected += 1;
        continue;
      }
      marks.push(...marked);
    }

    const outcomes: RecomputeOutcome[] = [];
    const alerts: RecomputeAlert[] = [];

    for (const mark of marks) {
      await this.queue.offer(RECOMPUTE_SOURCE, mark);
    }

    for (;;) {
      const item = this.queue.takeAny();
      if (!item) break;
      const outcome = await this.recomputeMark(item.payload);
      outcomes.push(outcome);

      if (outcome.reason_code === RECOMPUTE_REASONS.SOURCE_UNAVAILABLE) {
        alerts.push({
          level: 'warn',
          code: RECOMPUTE_ALERT_CODES.SOURCE_UNAVAILABLE,
          message: outcome.reason,
          event_fp: outcome.event_fp,
          business_key: outcome.business_key,
        });
      } else if (outcome.follow_up_required) {
        alerts.push({
          level: 'warn',
          code: RECOMPUTE_ALERT_CODES.FOLLOWUP_REQUIRED,
          message: `${outcome.reason}；工单 ${outcome.ticket_id ?? '(未知)'} 已派单，未自动改写，请人工跟单`,
          event_fp: outcome.event_fp,
          business_key: outcome.business_key,
        });
      } else if (outcome.changed) {
        alerts.push({
          level: 'info',
          code: RECOMPUTE_ALERT_CODES.CONCLUSION_CHANGED,
          message: outcome.reason,
          event_fp: outcome.event_fp,
          business_key: outcome.business_key,
        });
      }
    }

    const backpressure = this.queue.snapshot();
    const counters: RecomputeCounters = {
      changes: changes.length,
      marked: marks.length,
      unaffected,
      recomputed: outcomes.length,
      changed: outcomes.filter((item) => item.changed).length,
      unchanged: outcomes.filter((item) => !item.changed).length,
      follow_up: outcomes.filter((item) => item.follow_up_required).length,
      source_unavailable: outcomes.filter(
        (item) => item.reason_code === RECOMPUTE_REASONS.SOURCE_UNAVAILABLE,
      ).length,
      audits: outcomes.filter((item) => item.audit_written).length,
    };

    return { marks, outcomes, counters, backpressure, alerts };
  }

  /** 当前待重算的标记数。 */
  pendingCount(): number {
    return this.repo.countStaleMarks(STALE_MARK_STATES.PENDING);
  }

  /**
   * 读失效标记（可按状态过滤）。
   *
   * 状态取值：`pending`（待重算）/ `resolved`（已重算）/ `pending_followup`（已派单，待人工跟单）。
   *
   * @param state 状态过滤
   */
  listMarks(state?: string): StaleMark[] {
    return this.repo.listStaleMarks(state).map(toStaleMark);
  }
}

/** 重算队列的来源标签。 */
export const RECOMPUTE_SOURCE = 'recompute';
