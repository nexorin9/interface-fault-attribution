import type { EvidenceRef, EvidenceSource, FailureEvent, RouteVerdict } from '../types.ts';
import type { AlignedCandidate } from './align.ts';
import { businessKeyKind } from './key-extract.ts';
import { checkKeyKind } from './interface-key-kind.ts';

/**
 * 归属歧义消解（归属索引引擎⑥）。
 *
 * 一次接口失败要落到「哪笔业务单据」上，理想情况是日志里只写了一个单号。
 * 现实里有两种多主：
 *
 *   1. **网关日志一行里写了两笔单号**（例：`biz=JS2026… ref=JY2026…`）；
 *   2. **跨源时间窗里命中了多张 HIS 单据**（同一接口、同一时间窗、同一错误码）。
 *
 * 这两种都不能「取最像的一个」——挂错单的代价是一次错误通知加一次错误补发，
 * 比多问值班工程师一句要大得多（源产品把「写错归属」定性为**记录损坏**）。
 *
 * 所以本模块的做法是：
 *
 * ```
 *   候选集合
 *      │
 *      ├─ ① 硬排除：接口语义不符的候选（接口编码对不上 / 单号种类与接口语义不符）
 *      │      └─ 全被排除 ⇒ 仍转人工（不是「无主」，是「全都不可能」）
 *      │
 *      ├─ ② 确定性打分：接口语义 / 时间窗 / 金额科室一致性 三个维度
 *      │
 *      └─ ③ 收敛闸门：最高分 ≥ 阈值 **且** 与次高分相差 ≥ 差距门
 *             ├─ 两条都过 ⇒ 收敛为最高分候选（记录得分与逐条理由）
 *             └─ 任一条不过 ⇒ 保持歧义，进「待人工」清单
 *                    （**不得**回退为「取首条候选」）
 * ```
 *
 * ── 与参考实现的语义对应（任务 11 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 *
 * 1. `Routed::Orphan` L56-67：
 *    ```rust
 *    /// Nothing owns it. Kept as its own answer rather than folded into
 *    /// `Connection` so it can be counted and logged as the anomaly it is.
 *    Orphan,
 *    ```
 *    —— 源产品把「无主」单列为一个答案，**不**折进正常路径，
 *    理由是要**能计数、能当异常记录下来**。
 *    融合后：R6「无主不得强行归因」在多主场景下**扩展**为「多主即拒判」：
 *    窗内多于一个主人时，源产品的做法是 `Routed::Orphan`（没有主人），
 *    本院的做法是**同样的拒判，但把候选集合与各自证据行留给人**——
 *    源产品丢掉的正是本院要留下的东西：候选是谁、证据在哪一行。
 *
 * 2. `Routes::route()` L98-121 的 `self.requests.remove(id)`：
 *    期望值**一次性消费**，一个应答只能被认领一次，第二个应答就是无主。
 *    融合后：收敛只认**一个**主人；判不出唯一主人时不产生归属边，
 *    等人点名（人工判读回写），而不是让第二个候选悄悄顶上来。
 *
 * 3. 文件头 L18-19：「a misrouted frame is not a delivery bug but a corrupted record.」
 *    —— 源产品把写错归属定性为记录损坏。
 *    融合后：收敛闸门（阈值 + 差距门）就是这条定性在本院的落地形式：
 *    **证据不足就不落归属边**，宁可让事件停在「待人工」，
 *    也不在影响面清单里挂一张可能错的单。
 *
 * 本模块不引入模型：三个维度都是确定性算子，
 * 模型的活儿在跨源语义拼接（任务 19）与失败步定位（任务 21）。
 */

/** 默认收敛阈值：最高分须达到这个值才允许收敛。 */
export const DEFAULT_DISAMBIGUATION_THRESHOLD = 0.75;

/** 默认差距门：最高分与次高分至少要差这么多，否则仍判歧义。 */
export const DEFAULT_DISAMBIGUATION_MARGIN = 0.15;

/** 默认时间窗半宽（毫秒）。与对齐模块的 ±5 分钟同口径。 */
export const DEFAULT_DISAMBIGUATION_WINDOW_MS = 5 * 60 * 1000;

/** 默认时钟漂移容忍（毫秒）。与对齐模块的 120 秒同口径。 */
export const DEFAULT_DISAMBIGUATION_DRIFT_MS = 120 * 1000;

/** 三个维度的默认权重（接口语义 0.5 / 时间窗 0.25 / 金额科室 0.25）。 */
export const DEFAULT_DISAMBIGUATION_WEIGHTS: Readonly<Record<DimensionName, number>> = {
  interface_semantics: 0.5,
  time_window: 0.25,
  amount_dept: 0.25,
};

/** 某维度无可比对证据时的中性分（不是 0，避免把「没证据」当成「证据为负」）。 */
export const NEUTRAL_DIMENSION_SCORE = 0.5;

/** 金额比对的容差（元）。分位不同不算不一致。 */
export const AMOUNT_EPSILON = 0.01;

/** 打分维度。 */
export type DimensionName = 'interface_semantics' | 'time_window' | 'amount_dept';

/** 维度中文名，进报告与结论单正文。 */
export const DIMENSION_LABELS: Readonly<Record<DimensionName, string>> = {
  interface_semantics: '接口语义',
  time_window: '时间窗',
  amount_dept: '金额科室',
};

/** 命中的规则编号。 */
export const DISAMBIGUATION_RULES = {
  /** R18 多主确定性收敛（阈值 + 差距门）。 */
  CONVERGENCE_GATE: 'R18',
  /** R19 人工判读回写（选定人 + 时间入审计台账）。 */
  MANUAL_RESOLUTION: 'R19',
} as const;

/** 一个候选业务单据。 */
export interface DisambiguationCandidate {
  /** 业务单号。 */
  business_key: string;
  /** 该候选的证据行（界面点开即可看到原始行 / 视图行）。 */
  evidence_ref: EvidenceRef;
  /** 候选来源：网关日志行 or HIS 只读视图。 */
  source: EvidenceSource;
  /** HIS 侧时间 − 网关侧时间（毫秒）。网关侧直接抽到的单号没有这个值。 */
  offset_ms?: number | undefined;
  /** 是否落在时间窗内。 */
  in_window?: boolean | undefined;
  /** 科室（视图带才有）。 */
  dept?: string | undefined;
  /** 金额（视图带才有）。 */
  amount?: number | undefined;
  /** 单据状态。 */
  status?: string | undefined;
  /** 单号种类；不给则从单号形状推。 */
  key_kind?: string | undefined;
  /** 该候选对应的接口编码（视图带才有）。 */
  interface_code?: string | undefined;
}

/** 维度打分结果。 */
export interface DimensionResult {
  /** 维度名。 */
  name: DimensionName;
  /** 得分（0–1）。 */
  value: number;
  /** 是否因硬规则被排除。 */
  excluded: boolean;
  /** 理由（中文，进报告与结论单正文）。 */
  reason: string;
}

/** 打分后的候选。 */
export interface ScoredCandidate {
  /** 业务单号。 */
  business_key: string;
  /** 总分（0–1）。 */
  score: number;
  /** 三个维度的逐项得分。 */
  dimensions: Record<DimensionName, DimensionResult>;
  /** 逐条理由（与维度一一对应，便于回验）。 */
  reasons: string[];
  /** 是否被硬规则排除。 */
  excluded: boolean;
  /** 排除理由。 */
  exclude_reason?: string | undefined;
  /** 证据行。 */
  evidence_ref: EvidenceRef;
}

/** 消解判定。 */
export type DisambiguationVerdict =
  /** 收敛成功：唯一主人已定。 */
  | 'converged'
  /** 仍歧义：证据不足，转人工。 */
  | 'ambiguous'
  /** 候选集合为空。 */
  | 'no_candidate'
  /** 候选全被硬规则排除（没有可能的主人）。 */
  | 'all_excluded';

/** 一次消解的结果。 */
export interface DisambiguationResult {
  /** 事件指纹。 */
  event_fp: string;
  /** 接口编码。 */
  interface_code: string;
  /** 请求流水号。 */
  request_serial?: string | undefined;
  /** 发生时间。 */
  occurred_at: string;
  /** 判定。 */
  verdict: DisambiguationVerdict;
  /** 收敛到的业务单号（仅 `converged`）。 */
  business_key?: string | undefined;
  /** 最高分。 */
  score?: number | undefined;
  /** 次高分。 */
  runner_up_score?: number | undefined;
  /** 差距门说明：没过的是哪一道闸、差多少。 */
  gate: string;
  /** 全部候选（含被排除的），按得分降序。 */
  candidates: ScoredCandidate[];
  /** 人类可读报告。 */
  report: string;
  /** 命中的规则编号。 */
  rules: string[];
}

/** 配置。 */
export interface DisambiguationConfig {
  /** 收敛阈值（0–1]，默认 0.75。 */
  threshold?: number | undefined;
  /** 与次高分的最小差距（0–1]，默认 0.15。 */
  margin?: number | undefined;
  /** 时间窗半宽（毫秒），默认 5 分钟。 */
  window_ms?: number | undefined;
  /** 时钟漂移容忍（毫秒），默认 120 秒。 */
  drift_tolerance_ms?: number | undefined;
  /** 维度权重覆盖。 */
  weights?: Partial<Record<DimensionName, number>> | undefined;
  /** 事件侧期望科室；不给则从网关日志行里抽。 */
  expected_dept?: string | undefined;
  /** 事件侧期望金额；不给则从网关日志行里抽。 */
  expected_amount?: number | undefined;
}

/** 解析后的配置。 */
export interface ResolvedDisambiguationConfig {
  threshold: number;
  margin: number;
  window_ms: number;
  drift_tolerance_ms: number;
  weights: Record<DimensionName, number>;
  expected_dept: string | undefined;
  expected_amount: number | undefined;
}

/**
 * 解析并校验配置。
 *
 * 配置非法**直接抛错**：阈值与权重配错一次，就会把一次真故障挂到错的单上，
 * 这类问题必须当场炸掉，不能悄悄回退默认值。
 *
 * @param config 消解配置
 */
export function resolveDisambiguationConfig(
  config: DisambiguationConfig = {},
): ResolvedDisambiguationConfig {
  const threshold = config.threshold ?? DEFAULT_DISAMBIGUATION_THRESHOLD;
  const margin = config.margin ?? DEFAULT_DISAMBIGUATION_MARGIN;
  const windowMs = config.window_ms ?? DEFAULT_DISAMBIGUATION_WINDOW_MS;
  const driftMs = config.drift_tolerance_ms ?? DEFAULT_DISAMBIGUATION_DRIFT_MS;

  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new Error(`收敛阈值非法：${threshold}（须在 (0, 1] 之间）`);
  }
  if (!Number.isFinite(margin) || margin < 0 || margin > 1) {
    throw new Error(`差距门非法：${margin}（须在 [0, 1] 之间）`);
  }
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new Error(`时间窗半宽非法：${windowMs}（须为正的毫秒数）`);
  }
  if (!Number.isFinite(driftMs) || driftMs < 0) {
    throw new Error(`时钟漂移容忍非法：${driftMs}（须为 ≥0 的毫秒数）`);
  }
  if (config.expected_amount !== undefined && !Number.isFinite(config.expected_amount)) {
    throw new Error(`期望金额非法：${config.expected_amount}`);
  }

  const weights: Record<DimensionName, number> = {
    interface_semantics: config.weights?.interface_semantics ?? DEFAULT_DISAMBIGUATION_WEIGHTS.interface_semantics,
    time_window: config.weights?.time_window ?? DEFAULT_DISAMBIGUATION_WEIGHTS.time_window,
    amount_dept: config.weights?.amount_dept ?? DEFAULT_DISAMBIGUATION_WEIGHTS.amount_dept,
  };
  for (const [name, value] of Object.entries(weights)) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`维度权重非法：${name}=${value}（须为正的数）`);
    }
  }

  return {
    threshold,
    margin,
    window_ms: Math.round(windowMs),
    drift_tolerance_ms: Math.round(driftMs),
    weights,
    expected_dept: config.expected_dept?.trim() || undefined,
    expected_amount: config.expected_amount,
  };
}

/** 事件侧期望值（科室 / 金额）。 */
export interface EventHints {
  /** 期望科室。 */
  dept?: string | undefined;
  /** 期望金额。 */
  amount?: number | undefined;
  /** 期望值是从哪几行抽到的。 */
  sources: string[];
}

/** 科室字段在本院网关日志里的写法。 */
const DEPT_PATTERNS: readonly RegExp[] = [
  /\bdept=([^\s"',]+)/i,
  /\bdept_code=([^\s"',]+)/i,
  /科室[=:：]\s*([^\s"',，。]+)/,
];

/** 金额字段在本院网关日志里的写法。 */
const AMOUNT_PATTERNS: readonly RegExp[] = [
  /\bamount=([0-9]+(?:\.[0-9]+)?)/i,
  /\bfee=([0-9]+(?:\.[0-9]+)?)/i,
  /金额[=:：]\s*([0-9]+(?:\.[0-9]+)?)/,
];

/**
 * 从网关日志行里抽事件侧期望值（科室 / 金额）。
 *
 * 这两个值**只在本院日志里写了这两个字段时**才有：
 * 抽不到就按「无期望值」处理（该维度走中性分），
 * 绝不从别处猜一个出来凑比较。
 *
 * @param snippets 证据行片段
 */
export function extractHints(snippets: readonly string[]): EventHints {
  const hints: EventHints = { sources: [] };
  for (const snippet of snippets) {
    for (const pattern of DEPT_PATTERNS) {
      const match = pattern.exec(snippet);
      if (match?.[1] && hints.dept === undefined) {
        hints.dept = match[1];
        hints.sources.push(`dept=${match[1]}`);
      }
    }
    for (const pattern of AMOUNT_PATTERNS) {
      const match = pattern.exec(snippet);
      if (match?.[1] && hints.amount === undefined) {
        hints.amount = Number(match[1]);
        hints.sources.push(`amount=${match[1]}`);
      }
    }
  }
  return hints;
}

/** 打分用的上下文。 */
interface ScoreContext {
  event: FailureEvent;
  config: ResolvedDisambiguationConfig;
  hints: EventHints;
}

/**
 * 接口语义维度：硬排除 + 打分。
 *
 * 两条硬规则：
 *
 * 1. 候选的接口编码与事件对不上 ⇒ 排除（这张单压根不是这个接口的）；
 * 2. 候选的单号种类与接口语义不符 ⇒ 排除（R13 口径：
 *    检查报告回传接口上出现结算单号，说明网关把两件事写串了）。
 *
 * 接口**未登记**种类时不做第 2 条检查（宁可放过，不误拒），与
 * `interface-key-kind.ts` 的口径一致。
 */
function scoreInterfaceSemantics(
  candidate: DisambiguationCandidate,
  ctx: ScoreContext,
): DimensionResult {
  const eventCode = (ctx.event.interface_code ?? '').trim().toUpperCase();
  const candidateCode = candidate.interface_code?.trim().toUpperCase();
  if (candidateCode && candidateCode !== eventCode) {
    return {
      name: 'interface_semantics',
      value: 0,
      excluded: true,
      reason: `候选对应接口 ${candidateCode}，与本次失败接口 ${eventCode} 不符，不是可能的归属对象`,
    };
  }

  const kind = candidate.key_kind ?? businessKeyKind(candidate.business_key);
  if (kind === undefined) {
    return {
      name: 'interface_semantics',
      value: 1,
      excluded: false,
      reason: '单号种类无法判定，按不做种类校验处理（宁可放过，不误拒）',
    };
  }

  const check = checkKeyKind(eventCode, kind);
  if (!check.ok) {
    return {
      name: 'interface_semantics',
      value: 0,
      excluded: true,
      reason: check.message ?? `单号种类 ${kind} 与接口 ${eventCode} 语义不符`,
    };
  }

  return {
    name: 'interface_semantics',
    value: 1,
    excluded: false,
    reason:
      check.allowed.length === 0
        ? `接口 ${eventCode} 未登记单号种类，不做种类校验`
        : `单号种类 ${kind} 与接口 ${eventCode} 语义相符`,
  };
}

/** 时间窗维度：按偏移秒数打分。 */
function scoreTimeWindow(
  candidate: DisambiguationCandidate,
  ctx: ScoreContext,
): DimensionResult {
  if (candidate.offset_ms === undefined) {
    return {
      name: 'time_window',
      value: NEUTRAL_DIMENSION_SCORE,
      excluded: false,
      reason: '候选没有时间偏移证据（网关侧直接抽到的单号），按中性 0.5 计',
    };
  }

  const offset = candidate.offset_ms;
  const abs = Math.abs(offset);
  const seconds = Math.round(offset / 1000);

  if (candidate.in_window === true || abs <= ctx.config.window_ms) {
    return {
      name: 'time_window',
      value: 1,
      excluded: false,
      reason: `落在时间窗内（与网关失败相差 ${seconds} 秒）`,
    };
  }
  if (abs <= ctx.config.window_ms + ctx.config.drift_tolerance_ms) {
    return {
      name: 'time_window',
      value: 0.6,
      excluded: false,
      reason: `超出时间窗但在时钟漂移容忍内（相差 ${seconds} 秒），疑似两套时钟漂移`,
    };
  }
  return {
    name: 'time_window',
    value: 0.2,
    excluded: false,
    reason: `远超时间窗（相差 ${seconds} 秒）`,
  };
}

/** 金额 / 科室一致性维度。 */
function scoreAmountDept(
  candidate: DisambiguationCandidate,
  ctx: ScoreContext,
): DimensionResult {
  const expectedDept = ctx.config.expected_dept ?? ctx.hints.dept;
  const expectedAmount = ctx.config.expected_amount ?? ctx.hints.amount;

  if (expectedDept === undefined && expectedAmount === undefined) {
    return {
      name: 'amount_dept',
      value: NEUTRAL_DIMENSION_SCORE,
      excluded: false,
      reason: '事件侧没有科室 / 金额期望值，不做一致性比对，按中性 0.5 计',
    };
  }

  const parts: number[] = [];
  const notes: string[] = [];

  if (expectedDept !== undefined) {
    if (candidate.dept === undefined) {
      parts.push(NEUTRAL_DIMENSION_SCORE);
      notes.push('候选单据视图未带科室，无法比对，按中性 0.5 计');
    } else if (candidate.dept.trim() === expectedDept.trim()) {
      parts.push(1);
      notes.push(`科室与事件侧期望一致（${expectedDept}）`);
    } else {
      parts.push(0);
      notes.push(`科室与事件侧期望不符（期望 ${expectedDept}，实际 ${candidate.dept}）`);
    }
  }

  if (expectedAmount !== undefined) {
    if (candidate.amount === undefined) {
      parts.push(NEUTRAL_DIMENSION_SCORE);
      notes.push('候选单据视图未带金额，无法比对，按中性 0.5 计');
    } else if (Math.abs(candidate.amount - expectedAmount) <= AMOUNT_EPSILON) {
      parts.push(1);
      notes.push(`金额与事件侧期望一致（${expectedAmount}）`);
    } else {
      parts.push(0);
      notes.push(`金额与事件侧期望不符（期望 ${expectedAmount}，实际 ${candidate.amount}）`);
    }
  }

  const value = parts.reduce((sum, item) => sum + item, 0) / parts.length;
  return { name: 'amount_dept', value, excluded: false, reason: notes.join('；') };
}

/**
 * 给一个候选打分。
 *
 * @param candidate 候选
 * @param ctx 打分上下文
 */
export function scoreCandidate(
  candidate: DisambiguationCandidate,
  ctx: ScoreContext,
): ScoredCandidate {
  const semantics = scoreInterfaceSemantics(candidate, ctx);
  const dimensions: Record<DimensionName, DimensionResult> = {
    interface_semantics: semantics,
    time_window: scoreTimeWindow(candidate, ctx),
    amount_dept: scoreAmountDept(candidate, ctx),
  };

  if (semantics.excluded) {
    return {
      business_key: candidate.business_key,
      score: 0,
      dimensions,
      reasons: [semantics.reason],
      excluded: true,
      exclude_reason: semantics.reason,
      evidence_ref: candidate.evidence_ref,
    };
  }

  const weights = ctx.config.weights;
  const totalWeight =
    weights.interface_semantics + weights.time_window + weights.amount_dept;
  const weighted =
    dimensions.interface_semantics.value * weights.interface_semantics +
    dimensions.time_window.value * weights.time_window +
    dimensions.amount_dept.value * weights.amount_dept;
  const score = Math.round((weighted / totalWeight) * 1000) / 1000;

  return {
    business_key: candidate.business_key,
    score,
    dimensions,
    reasons: [
      `${DIMENSION_LABELS.interface_semantics} ${dimensions.interface_semantics.value.toFixed(2)}：${dimensions.interface_semantics.reason}`,
      `${DIMENSION_LABELS.time_window} ${dimensions.time_window.value.toFixed(2)}：${dimensions.time_window.reason}`,
      `${DIMENSION_LABELS.amount_dept} ${dimensions.amount_dept.value.toFixed(2)}：${dimensions.amount_dept.reason}`,
    ],
    excluded: false,
    evidence_ref: candidate.evidence_ref,
  };
}

/**
 * 消解一个事件的歧义。
 *
 * @param event 网关侧失败事件
 * @param candidates 候选业务单据（网关侧抽到的 + 跨源对齐捞到的）
 * @param config 消解配置
 */
export function disambiguateEvent(
  event: FailureEvent,
  candidates: readonly DisambiguationCandidate[],
  config: DisambiguationConfig = {},
): DisambiguationResult {
  const cfg = resolveDisambiguationConfig(config);
  const ctx: ScoreContext = {
    event,
    config: cfg,
    hints: extractHints(event.evidence_refs.map((ref) => ref.snippet)),
  };

  const scored = candidates.map((candidate) => scoreCandidate(candidate, ctx));
  // 排序：得分降序；同分按单号字典序，保证同样输入得到同样顺序（可复现）。
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.business_key.localeCompare(b.business_key);
  });

  const base = {
    event_fp: event.event_fp,
    interface_code: event.interface_code,
    request_serial: event.request_serial,
    occurred_at: event.occurred_at,
    candidates: scored,
  };

  const finish = (result: Omit<DisambiguationResult, 'report'>): DisambiguationResult => {
    const full = { ...result, report: '' } as DisambiguationResult;
    full.report = renderEventSection(full);
    return full;
  };

  if (scored.length === 0) {
    return finish({
      ...base,
      verdict: 'no_candidate',
      gate: '候选集合为空：没有任何业务单据可供判读，转人工',
      rules: [DISAMBIGUATION_RULES.CONVERGENCE_GATE],
    });
  }

  const viable = scored.filter((item) => !item.excluded);
  if (viable.length === 0) {
    const reasons = scored.map((item) => `${item.business_key}：${item.exclude_reason ?? '被排除'}`);
    return finish({
      ...base,
      verdict: 'all_excluded',
      gate: `全部 ${scored.length} 个候选都被接口语义硬规则排除（${reasons.join('；')}），无可收敛对象，转人工`,
      rules: [DISAMBIGUATION_RULES.CONVERGENCE_GATE],
    });
  }

  const top = viable[0] as ScoredCandidate;
  const second = viable[1];
  const gap = second ? Math.round((top.score - second.score) * 1000) / 1000 : undefined;

  if (top.score < cfg.threshold) {
    return finish({
      ...base,
      verdict: 'ambiguous',
      score: top.score,
      runner_up_score: second?.score,
      gate:
        `最高分 ${top.score.toFixed(3)}（${top.business_key}）未达收敛阈值 ${cfg.threshold}` +
        (second ? `，次高 ${second.score.toFixed(3)}（${second.business_key}）` : '') +
        '，保持歧义转人工',
      rules: [DISAMBIGUATION_RULES.CONVERGENCE_GATE],
    });
  }

  if (second && gap !== undefined && gap < cfg.margin) {
    return finish({
      ...base,
      verdict: 'ambiguous',
      score: top.score,
      runner_up_score: second.score,
      gate:
        `最高分 ${top.score.toFixed(3)}（${top.business_key}）已达阈值 ${cfg.threshold}，` +
        `但与次高 ${second.score.toFixed(3)}（${second.business_key}）仅相差 ${gap.toFixed(3)}，` +
        `未达差距门 ${cfg.margin}，保持歧义转人工`,
      rules: [DISAMBIGUATION_RULES.CONVERGENCE_GATE],
    });
  }

  const convergedReason =
    `确定性收敛到 ${top.business_key}（得分 ${top.score.toFixed(3)}` +
    (second ? `，次高 ${second.score.toFixed(3)}，相差 ${(gap ?? 0).toFixed(3)}` : '，排除后只剩一个候选') +
    `，阈值 ${cfg.threshold}，差距门 ${cfg.margin}）`;

  return finish({
    ...base,
    verdict: 'converged',
    business_key: top.business_key,
    score: top.score,
    runner_up_score: second?.score,
    gate: convergedReason,
    rules: [DISAMBIGUATION_RULES.CONVERGENCE_GATE],
  });
}

/** 批量消解的产出。 */
export interface DisambiguationBatch {
  /** 逐事件的消解结果。 */
  results: DisambiguationResult[];
  /** 计数。 */
  counters: {
    total: number;
    converged: number;
    ambiguous: number;
    no_candidate: number;
    all_excluded: number;
  };
}

/**
 * 批量消解。
 *
 * 逐条**串行**：判定顺序要稳定可复现，界面上的「待人工」清单顺序
 * 不能随机器负载跳动。
 *
 * @param items 待消解的事件与候选
 * @param config 消解配置
 */
export function disambiguateEvents(
  items: readonly { event: FailureEvent; candidates: readonly DisambiguationCandidate[] }[],
  config: DisambiguationConfig = {},
): DisambiguationBatch {
  const results = items.map((item) => disambiguateEvent(item.event, item.candidates, config));
  return {
    results,
    counters: {
      total: results.length,
      converged: results.filter((item) => item.verdict === 'converged').length,
      ambiguous: results.filter((item) => item.verdict === 'ambiguous').length,
      no_candidate: results.filter((item) => item.verdict === 'no_candidate').length,
      all_excluded: results.filter((item) => item.verdict === 'all_excluded').length,
    },
  };
}

/**
 * 从网关侧抽到的业务单号造候选。
 *
 * 日志一行里写了两笔单号时，两笔都是「日志明确写着的」，
 * 差别只在**证据行**上（谁出现在哪一行）。
 *
 * @param event 失败事件
 */
export function gatewayCandidates(event: FailureEvent): DisambiguationCandidate[] {
  if (event.evidence_refs.length === 0) return [];
  return event.business_keys.map((business_key) => {
    const hit = event.evidence_refs.find((ref) => ref.snippet.includes(business_key));
    const evidence = hit ?? (event.evidence_refs[0] as EvidenceRef);
    return {
      business_key,
      evidence_ref: evidence,
      source: 'gateway-log' as EvidenceSource,
      key_kind: businessKeyKind(business_key),
    };
  });
}

/**
 * 从跨源对齐结果造候选（归属索引引擎⑤ → ⑥ 的主路径接缝）。
 *
 * @param result 对齐结果
 */
export function fromAlignedCandidates(
  result: {
    event_fp: string;
    interface_code: string;
    request_serial?: string | undefined;
    occurred_at: string;
    candidates: readonly AlignedCandidate[];
  },
): DisambiguationCandidate[] {
  return result.candidates.map((candidate) => ({
    business_key: candidate.business_key,
    evidence_ref: candidate.evidence_ref,
    source: 'his-view' as EvidenceSource,
    offset_ms: candidate.offset_ms,
    in_window: candidate.in_window,
    dept: candidate.dept,
    amount: candidate.amount,
    status: candidate.status,
  }));
}

/** 报告里的一条候选（落库用的精简形状）。 */
export interface ReviewCandidate {
  /** 业务单号。 */
  business_key: string;
  /** 得分。 */
  score: number;
  /** 是否被硬规则排除。 */
  excluded: boolean;
  /** 排除理由。 */
  exclude_reason?: string | undefined;
  /** 证据定位串。 */
  evidence_locator: string;
  /** 证据片段。 */
  evidence_snippet: string;
  /** 逐条理由。 */
  reasons: string[];
}

/**
 * 把消解结果转成落库用的候选清单。
 *
 * @param result 消解结果
 */
export function toReviewCandidates(result: DisambiguationResult): ReviewCandidate[] {
  return result.candidates.map((candidate) => ({
    business_key: candidate.business_key,
    score: candidate.score,
    excluded: candidate.excluded,
    exclude_reason: candidate.exclude_reason,
    evidence_locator: candidate.evidence_ref.locator,
    evidence_snippet: candidate.evidence_ref.snippet,
    reasons: candidate.reasons,
  }));
}

/**
 * 解析落库的候选清单。
 *
 * 解析失败返回空数组：候选清单读不出来时，人工判读应当被**拦住**，
 * 而不是拿着空清单放行任何单号。
 *
 * @param json 落库的 JSON 串
 */
export function parseReviewCandidates(json: string): ReviewCandidate[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ReviewCandidate =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as ReviewCandidate).business_key === 'string',
    );
  } catch {
    return [];
  }
}

/**
 * 渲染单个事件的报告小节（Markdown）。
 *
 * 每条歧义事件列出候选集合与各自证据行，供值班工程师人工选择。
 *
 * @param result 消解结果
 */
export function renderEventSection(result: DisambiguationResult): string {
  const lines: string[] = [];
  lines.push(`## 事件 ${result.event_fp}`);
  lines.push('');
  lines.push(
    `- 接口编码：${result.interface_code} · 请求流水号：${result.request_serial ?? '(缺)'} · 发生时间：${result.occurred_at}`,
  );
  lines.push(`- 判定：${verdictLabel(result.verdict)}`);
  lines.push(`- 闸门说明：${result.gate}`);
  if (result.business_key) {
    lines.push(`- 收敛结果：${result.business_key}（得分 ${result.score?.toFixed(3)}）`);
  }
  lines.push('');
  lines.push('| 候选业务单号 | 得分 | 接口语义 | 时间窗 | 金额科室 | 证据行 |');
  lines.push('|---|---|---|---|---|---|');
  for (const candidate of result.candidates) {
    lines.push(
      `| ${candidate.business_key} | ${candidate.excluded ? '已排除' : candidate.score.toFixed(3)} | ` +
        `${candidate.dimensions.interface_semantics.value.toFixed(2)} | ` +
        `${candidate.dimensions.time_window.value.toFixed(2)} | ` +
        `${candidate.dimensions.amount_dept.value.toFixed(2)} | ` +
        `\`${candidate.evidence_ref.locator}\` |`,
    );
  }
  lines.push('');
  for (const candidate of result.candidates) {
    lines.push(`- **${candidate.business_key}**`);
    for (const reason of candidate.reasons) {
      lines.push(`  - ${reason}`);
    }
    lines.push(`  - 证据行：\`${candidate.evidence_ref.locator}\``);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * 生成歧义消解报告（Markdown）。
 *
 * @param results 消解结果
 * @param options 生成时间等
 */
export function buildDisambiguationReport(
  results: readonly DisambiguationResult[],
  options: { generated_at?: string | undefined } = {},
): string {
  const generatedAt = options.generated_at ?? new Date().toISOString();
  const converged = results.filter((item) => item.verdict === 'converged');
  const ambiguous = results.filter((item) => item.verdict === 'ambiguous');
  const excluded = results.filter((item) => item.verdict === 'all_excluded');
  const empty = results.filter((item) => item.verdict === 'no_candidate');

  const lines: string[] = [];
  lines.push('# 接口故障歧义消解报告');
  lines.push('');
  lines.push(`生成时间：${generatedAt}`);
  lines.push(
    `事件 ${results.length} 条：已收敛 ${converged.length} · 仍歧义 ${ambiguous.length} · 候选全被排除 ${excluded.length} · 无候选 ${empty.length}`,
  );
  lines.push('');
  lines.push(
    '仍歧义的事件不进影响面清单，等值班工程师逐条选定；每条候选都带原始证据行，可点回原处核对。',
  );
  lines.push('');

  for (const result of results) {
    lines.push(result.report);
  }

  return `${lines.join('\n')}\n`;
}

/** 判定的中文标签。 */
export function verdictLabel(verdict: DisambiguationVerdict): string {
  switch (verdict) {
    case 'converged':
      return '已收敛（确定性打分唯一主人）';
    case 'ambiguous':
      return '仍歧义，转人工判读';
    case 'all_excluded':
      return '候选全被接口语义排除，转人工判读';
    case 'no_candidate':
      return '无候选，转人工判读';
  }
}

/** 人工判读被拒的原因码。 */
export type ManualSelectionRejection =
  /** 事件不存在。 */
  | 'EVENT_NOT_FOUND'
  /** 该事件没有歧义消解记录。 */
  | 'NO_REVIEW'
  /** 选的单号不在候选集合里。 */
  | 'KEY_NOT_IN_CANDIDATES'
  /** 没填复核人。 */
  | 'MISSING_SELECTOR'
  /** 没选单号。 */
  | 'NO_BUSINESS_KEY'
  /** 事件当前判定不是歧义。 */
  | 'NOT_AMBIGUOUS'
  /** 事件已判定到别的单号。 */
  | 'ALREADY_SETTLED';

/** 人工判读的判定结果。 */
export interface ManualSelectionDecision {
  /** 是否放行。 */
  ok: boolean;
  /** 被拒原因码。 */
  code?: ManualSelectionRejection | undefined;
  /** 中文说明（界面直接显示）。 */
  message?: string | undefined;
  /** 幂等命中：同一单号已选定过，本次不重复写。 */
  idempotent?: boolean | undefined;
}

/**
 * 判定一次人工选择能不能放行。
 *
 * 放行条件（缺一不可）：
 *
 * 1. 事件存在，且有一条歧义消解记录；
 * 2. 选的单号**在候选集合里**（不能凭空选一张单）；
 * 3. 填了复核人（谁做的判读要留痕，R19）；
 * 4. 事件当前判定确实是歧义（已被别人判掉的不许覆盖）。
 *
 * @param input 判读输入
 */
export function decideManualSelection(input: {
  review_exists: boolean;
  review_candidates: readonly ReviewCandidate[];
  current_verdict: RouteVerdict | undefined;
  current_business_key: string | undefined;
  business_key: string;
  selected_by: string;
}): ManualSelectionDecision {
  const selectedBy = input.selected_by.trim();
  if (selectedBy === '') {
    return { ok: false, code: 'MISSING_SELECTOR', message: '未填复核人：人工判读要留痕，不能匿名改归属' };
  }
  if (input.business_key.trim() === '') {
    return { ok: false, code: 'NO_BUSINESS_KEY', message: '未选业务单号' };
  }
  if (!input.review_exists) {
    return { ok: false, code: 'NO_REVIEW', message: '该事件没有歧义消解记录，不能人工指定归属' };
  }
  if (!input.review_candidates.some((item) => item.business_key === input.business_key)) {
    return {
      ok: false,
      code: 'KEY_NOT_IN_CANDIDATES',
      message: `业务单号 ${input.business_key} 不在候选集合里，不能人工指定归属`,
    };
  }
  if (input.current_verdict === 'settled') {
    if (input.current_business_key === input.business_key) {
      return { ok: true, idempotent: true, message: `该事件已判定到 ${input.business_key}，本次不重复写` };
    }
    return {
      ok: false,
      code: 'ALREADY_SETTLED',
      message: `该事件已判定到 ${input.current_business_key ?? '(别的单号)'}，不能覆盖他人结论`,
    };
  }
  if (input.current_verdict !== 'ambiguous') {
    return {
      ok: false,
      code: 'NOT_AMBIGUOUS',
      message: `该事件当前判定为 ${input.current_verdict ?? '(无)'}，不是歧义，不能人工指定归属`,
    };
  }
  return { ok: true };
}
