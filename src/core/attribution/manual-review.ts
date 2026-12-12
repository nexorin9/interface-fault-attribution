import type { GoldVerdict, RouteVerdict } from '../types.ts';

/**
 * 「待人工」清单与告警通道（归属索引引擎② · 孤儿与拒判的去处）。
 *
 * ── 与参考实现的语义对应（任务 7 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 * 的 `Routed::Orphan` L56-67：
 *
 * ```rust
 * /// Nothing owns it. Kept as its own answer rather than folded into
 * /// `Connection` so it can be counted and logged as the anomaly it is.
 * Orphan,
 * ```
 *
 * 源产品把「无主」单列为一个答案，**不**折进「连接级消息」里，
 * 理由是要**能计数、能当异常记录下来**。
 *
 * 融合后的医院语义：抽不到业务单号（孤儿）与拒判的事件，
 * 一律**不产出影响面结论**（不挂单据、不进清单），
 * 但要**单独计数 + 进「待人工」清单 + 走告警通道**。
 * 少了这一段，孤儿事件就会悄悄消失——而「一次接口失败查不到单据」
 * 恰恰是信息科最需要被提醒的那类事。
 */

/** 待人工处理项的类别。 */
export const REVIEW_KINDS = {
  /** 路由类：孤儿 / 歧义 / 拒判 / 认领冲突 —— 归属这一步就没定下来。 */
  ROUTE: 'route',
  /** 降级类：归属定了，但模型不可达、语义归因没做完（降级规则对账路径）。 */
  DEGRADE: 'degrade',
  /** 零样本类：错误码字典里没有这个码，相似样本不足或模型判不出来（任务 22）。 */
  ZERO_SHOT: 'zero_shot',
} as const;

/** 待人工处理项的类别。 */
export type ReviewKind = (typeof REVIEW_KINDS)[keyof typeof REVIEW_KINDS];

/** 一条待人工处理项。 */
export interface ManualReviewItem {
  /** 事件指纹（幂等键）。 */
  event_fp: string;
  /** 事件发生时间。 */
  occurred_at: string;
  /** 接口编码。 */
  interface_code: string;
  /** 请求流水号（缺时为空）。 */
  request_serial?: string | undefined;
  /** 内部判定。 */
  verdict: RouteVerdict;
  /** 与金标准对齐的判定口径。 */
  gold_verdict: GoldVerdict;
  /** 拒判 / 孤儿 / 降级原因码。 */
  reason_code?: string | undefined;
  /** 人类可读原因，进「待人工」清单与告警文案。 */
  reason: string;
  /** 候选业务单号：歧义时 >1，孤儿时 0。 */
  candidate_keys: readonly string[];
  /** 证据定位串（`文件名:行号`），值班工程师点进去就能看到原始行。 */
  evidence_locators: readonly string[];
  /** 已被别的事件认领时，记下先到者的指纹。 */
  claimed_by?: string | undefined;
  /**
   * 处理项类别（默认 `route`）。
   *
   * `route` = 归属这一步就没定下来（孤儿 / 歧义 / 拒判）；
   * `degrade` = 归属定了，但**模型不可达**、语义归因没做完 ——
   * 这类事件的路由判定通常仍是 `settled`，靠这一个字段与路由类区分开；
   * `zero_shot` = **错误码字典里没有这个码**，相似样本不足或模型判不出来，
   * 要人来定它属于哪一类（任务 22）。
   */
  review_kind?: ReviewKind | undefined;
  /** 降级类的真差异条数（仅 `degrade`）。 */
  diff_count?: number | undefined;
}

/** 运行计数。值班工程师靠它看「这批失败里有多少条要人管」。 */
export interface RoutingCounters {
  /** 事件总数。 */
  total: number;
  /** 已定位（可进影响面清单）。 */
  settled: number;
  /** 多主歧义。 */
  ambiguous: number;
  /** 无主（孤儿）。 */
  orphan: number;
  /** 其余拒判。 */
  reject: number;
  /** 按原因码分桶。 */
  by_reason: Record<string, number>;
}

/** 一条告警。 */
export interface RoutingAlert {
  /** 级别：`warn` = 需要人看；`info` = 记账。 */
  level: 'warn' | 'info';
  /** 告警码。 */
  code: string;
  /** 中文文案。 */
  message: string;
  /** 事件指纹。 */
  event_fp: string;
  /** 事件发生时间。 */
  occurred_at: string;
}

/** 告警码。 */
export const ALERT_CODES = {
  /** 无主事件：查不到业务单号。 */
  ORPHAN_EVENT: 'ORPHAN_EVENT',
  /** 拒判事件：多主 / 种类不符 / 三元组不齐。 */
  REJECTED_EVENT: 'REJECTED_EVENT',
  /** 同一请求被别的事件先认领。 */
  REQUEST_ALREADY_CLAIMED: 'REQUEST_ALREADY_CLAIMED',
  /** 字典外错误码：判不出类别，转人工归类（任务 22）。 */
  UNKNOWN_ERROR_CODE: 'UNKNOWN_ERROR_CODE',
} as const;

/**
 * 构造一条待人工处理项。
 *
 * @param input 待人工项的字段
 */
export function buildManualReviewItem(input: {
  event_fp: string;
  occurred_at: string;
  interface_code: string;
  request_serial?: string | undefined;
  verdict: RouteVerdict;
  gold_verdict: GoldVerdict;
  reason_code?: string | undefined;
  reason: string;
  candidate_keys: readonly string[];
  evidence_locators: readonly string[];
  claimed_by?: string | undefined;
  review_kind?: ReviewKind | undefined;
  diff_count?: number | undefined;
}): ManualReviewItem {
  return {
    event_fp: input.event_fp,
    occurred_at: input.occurred_at,
    interface_code: input.interface_code,
    request_serial: input.request_serial,
    verdict: input.verdict,
    gold_verdict: input.gold_verdict,
    reason_code: input.reason_code,
    reason: input.reason,
    candidate_keys: [...input.candidate_keys],
    evidence_locators: [...input.evidence_locators],
    claimed_by: input.claimed_by,
    review_kind: input.review_kind ?? REVIEW_KINDS.ROUTE,
    diff_count: input.diff_count,
  };
}

/**
 * 路由判定 → 金标准口径。
 *
 * 金标准只有三档（`settled` / `orphan` / `reject`），
 * 歧义在金标准里属于 `reject`（多主即拒判转人工）。
 *
 * @param verdict 路由判定
 */
export function toGoldVerdict(verdict: RouteVerdict): GoldVerdict {
  switch (verdict) {
    case 'settled':
      return 'settled';
    case 'orphan':
      return 'orphan';
    case 'ambiguous':
    case 'reject':
      return 'reject';
    default: {
      const exhaustive: never = verdict;
      throw new Error(`未知路由判定：${String(exhaustive)}`);
    }
  }
}

/**
 * 构造一条**降级类**待人工处理项。
 *
 * 降级类事件的路由判定通常仍是 `settled`（归属没问题），
 * 出问题的是**结论出不来**。所以这里把它单列一类，
 * 值班工程师在清单里一眼能分出「归属没定」与「结论没出」。
 *
 * @param input 降级项的字段
 */
export function buildDegradeReviewItem(input: {
  event_fp: string;
  occurred_at: string;
  interface_code: string;
  request_serial?: string | undefined;
  /** 路由判定（归属这一步的结果，降级不改变它）。 */
  route_verdict: RouteVerdict;
  /** 降级原因码（如 `MODEL_TIMEOUT`）。 */
  degrade_reason: string;
  /** 降级说明。 */
  reason: string;
  /** 归属到的业务单号（降级路径下通常已定）。 */
  business_key?: string | undefined;
  /** 真差异条数。 */
  diff_count: number;
  /** 证据定位串。 */
  evidence_locators: readonly string[];
}): ManualReviewItem {
  return buildManualReviewItem({
    event_fp: input.event_fp,
    occurred_at: input.occurred_at,
    interface_code: input.interface_code,
    request_serial: input.request_serial,
    verdict: input.route_verdict,
    gold_verdict: toGoldVerdict(input.route_verdict),
    reason_code: input.degrade_reason,
    reason: input.reason,
    candidate_keys: input.business_key ? [input.business_key] : [],
    evidence_locators: input.evidence_locators,
    review_kind: REVIEW_KINDS.DEGRADE,
    diff_count: input.diff_count,
  });
}

/**
 * 构造一条告警。
 *
 * @param input 告警字段
 */
export function buildAlert(input: {
  level: 'warn' | 'info';
  code: string;
  message: string;
  event_fp: string;
  occurred_at: string;
}): RoutingAlert {
  return { ...input };
}

/**
 * 按原因码分桶计数。
 *
 * @param entries 形如 `{ orphan_reason?: string }` 的条目
 */
export function countByReason(
  entries: readonly { orphan_reason?: string | undefined }[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of entries) {
    const code = entry.orphan_reason ?? 'UNKNOWN';
    counts[code] = (counts[code] ?? 0) + 1;
  }
  return counts;
}
