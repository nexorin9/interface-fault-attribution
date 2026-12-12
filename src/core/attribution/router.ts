import type { GatewayRecord } from '../../adapters/file-drop/parse.ts';
import { computeEventFp, DEFAULT_TIME_BUCKET_SECONDS } from '../fingerprint.ts';
import {
  ORPHAN_REASONS,
  type EvidenceRef,
  type EvidenceSource,
  type FailureEvent,
  type GoldVerdict,
  type RouteVerdict,
} from '../types.ts';
import { checkKeyKind } from './interface-key-kind.ts';
import {
  businessKeyKind,
  extractKeysFromSnippets,
  looksLikeBusinessKey,
  type KeyExtraction,
} from './key-extract.ts';
import {
  ALERT_CODES,
  buildAlert,
  buildManualReviewItem,
  countByReason,
  type ManualReviewItem,
  type RoutingAlert,
  type RoutingCounters,
} from './manual-review.ts';

/**
 * 归属路由（归属索引引擎②）。
 *
 * 一次失败调用要能落到「哪笔业务单据」上，靠的是四件事同时成立：
 *
 *   1. 接口编码在；
 *   2. 请求流水号在、且**可信**；
 *   3. 发生时间在（时间窗靠它算）；
 *   4. 业务单号**唯一、且种类与接口语义相符**。
 *
 * 四者不齐就不产出归属结论，只标 orphan / ambiguous / reject 并写清原因，等人来判。
 *
 * ── 归属三规则（spec.md §5.2 R5 / R6 / R7）──────────────────────────────
 *
 * - **R5 同一请求不得被两个事件同时认领**（期望值一次性消费）；
 * - **R6 无主不得强行归因**（抽不到单号只计数，不产出影响面结论）；
 * - **R7 报文只取一键完成归属**（正则抽键，不做全量反序列化；抽到多个即多主拒判）。
 *
 * ── 与参考实现的语义对应（任务 7 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 *
 * 1. `Routes::route()` L98-121：
 *    ```rust
 *    if let Some(id) = frame.response_id() {
 *        return match self.requests.remove(id) {
 *            Some(session) => Routed::Session(session),
 *            None => Routed::Orphan,
 *        };
 *    }
 *    ```
 *    `self.requests.remove(id)` 是**期望值一次性消费**：一次请求只登记一个等待者，
 *    第一个应答把它取走，第二个应答就「无主」了。
 *    融合后：一次失败调用（接口编码 + 请求流水号 + 归一化错误码 + 时间窗桶 = `event_fp`）
 *    只被认领一次；先到者认领，后来者一律拒判并记下先到者的指纹，
 *    **不覆盖**先到的归属（`expect_response` 的登记发生在发送之前，
 *    因为「应答可能瞬间就到，没人认领的应答就是孤儿」）。
 *
 * 2. `Routed::Orphan` L56-67：「Nothing owns it. Kept as its own answer rather than
 *    folded into `Connection` so it can be counted and logged as the anomaly it is.」
 *    融合后：无主（orphan）与拒判（reject）**不产出影响面结论**，
 *    但要单独计数 + 进「待人工」清单 + 走告警通道（见 `manual-review.ts`）。
 *
 * 3. `acp_session_of()` L125-138：「the router only needs that one field」。
 *    融合后：抽键只做正则抽取，不对整条报文做全量反序列化。
 */

/**
 * 本院网关流水号格式：`REQ` + 8 位日期（YYYYMMDD）+ 可选 6 位序号。
 *
 * 序号位被截断（只剩日期）时，请求身份仍可定位（当天该接口的请求序列），
 * 归属照常成立，只是幂等键可靠性下降 —— 这一点在金标准里是人工确认过的口径。
 * 但**连日期位都不是 8 位**（如 `REQ61211000149`）说明请求标识本身不可信，
 * 按 R1「三元组不可信 ⇒ 拒判」处理。
 */
export const REQUEST_SERIAL_PATTERN = /^REQ(\d{8})(\d{6})?$/;

/** 流水号可信度校验结果。 */
export interface RequestSerialCheck {
  ok: boolean;
  /** 序号位缺失（只截到日期）。 */
  truncated: boolean;
  /** 不可信时的中文说明。 */
  message?: string;
}

/**
 * 校验请求流水号是否可信。
 *
 * @param serial 网关流水号
 */
export function checkRequestSerial(serial: string): RequestSerialCheck {
  const value = (serial ?? '').trim();
  if (value === '') return { ok: false, truncated: false, message: '缺请求流水号' };
  if (looksLikeBusinessKey(value)) {
    return {
      ok: false,
      truncated: false,
      message: `流水号位填的是业务单号 ${value}：请求标识与归属键不可区分`,
    };
  }
  const match = REQUEST_SERIAL_PATTERN.exec(value.toUpperCase());
  if (!match) {
    return {
      ok: false,
      truncated: false,
      message: `流水号 ${value} 不符合本院格式（REQ + 8 位日期 + 可选 6 位序号）：请求标识不可信`,
    };
  }
  return { ok: true, truncated: match[2] === undefined };
}

/** 可参与归属路由的记录。 */
export interface RoutableRecord extends GatewayRecord {
  /** 证据来源标签；缺省取 `RouteOptions.source`。 */
  source?: EvidenceSource | undefined;
  /** 证据定位串的文件名部分；缺省取 `RouteOptions.file_label`。 */
  file_label?: string | undefined;
}

/** 路由结果。 */
export interface RoutedEvent {
  event: FailureEvent;
  /** 内部判定：settled / ambiguous / orphan / reject。 */
  verdict: RouteVerdict;
  /** 与金标准对齐的判定口径（ambiguous 在金标准里属于 reject）。 */
  gold_verdict: GoldVerdict;
  /** 归属到的业务单号（仅 settled 有值）。 */
  business_key?: string | undefined;
  /** 候选业务单号（歧义时 >1，孤儿时 0）。 */
  candidate_keys: string[];
  /** 人类可读理由，进结论单正文。 */
  reason: string;
  /** 拒判 / 孤儿原因码。 */
  orphan_reason?: string | undefined;
  /** 命中的归属规则编号（R1 / R5 / R6 / R7）。 */
  rules: string[];
  /** 已被别的事件先认领时，记下先到者的指纹。 */
  claimed_by?: string | undefined;
}

/** 路由输入。 */
export interface RouteOptions {
  /** 证据来源标签，默认按网关日志。 */
  source?: EvidenceSource | undefined;
  /** 证据定位串的文件名部分。 */
  file_label?: string | undefined;
  /** 时间窗桶宽（秒）。 */
  bucket_seconds?: number | undefined;
}

/** 一次路由的完整产出。 */
export interface RoutingResult {
  /** 路由后的全部事件。 */
  events: RoutedEvent[];
  /** 运行计数。 */
  counters: RoutingCounters;
  /** 「待人工」清单：孤儿与拒判事件。 */
  manual_review: ManualReviewItem[];
  /** 告警通道。 */
  alerts: RoutingAlert[];
}

/** 把内部判定映射到金标准口径。 */
export function toGoldVerdict(verdict: RouteVerdict): GoldVerdict {
  if (verdict === 'settled') return 'settled';
  if (verdict === 'orphan') return 'orphan';
  return 'reject';
}

function evidenceFor(
  record: RoutableRecord,
  defaultSource: EvidenceSource,
  defaultLabel: string,
): EvidenceRef {
  return {
    source: record.source ?? defaultSource,
    locator: `${record.file_label ?? defaultLabel}:${record.line_no}`,
    snippet: record.snippet,
    encoding: record.encoding,
  };
}

/**
 * 从记录里抽业务单号。
 *
 * 抽键规则只有一处实现（`key-extract.ts` 的 `extractKeysFromSnippets`），
 * 取数层（文件投递 adapter 的 `normalize.ts`）与归属层都调它 —— 两边口径不许漂。
 */
function extractFromRecords(records: readonly RoutableRecord[]): KeyExtraction {
  return extractKeysFromSnippets(
    records.map((record) => ({ snippet: record.snippet, request_serial: record.request_serial })),
  );
}

/**
 * 把一批网关失败记录路由成事件（只取事件列表，兼容既有调用方）。
 *
 * @param records 解析出的失败记录
 * @param options 路由选项
 */
export function routeRecords(
  records: readonly RoutableRecord[],
  options: RouteOptions = {},
): RoutedEvent[] {
  return routeWithSummary(records, options).events;
}

/**
 * 把一批网关失败记录路由成事件，并给出计数、待人工清单与告警。
 *
 * 这是归属索引引擎的主入口：桌面工作台与 CLI 运维通道都走它。
 *
 * @param records 解析出的失败记录
 * @param options 路由选项
 */
export function routeWithSummary(
  records: readonly RoutableRecord[],
  options: RouteOptions = {},
): RoutingResult {
  const source = options.source ?? 'gateway-log';
  const bucketSeconds = options.bucket_seconds ?? DEFAULT_TIME_BUCKET_SECONDS;
  const fileLabel = options.file_label ?? 'gateway.log';

  // ── 第一步：按事件指纹归并。同一次失败的重试日志落在同一指纹上。 ──
  const groups = new Map<string, RoutableRecord[]>();
  for (const record of records) {
    const fp = computeEventFp(
      {
        interface_code: record.interface_code,
        request_serial: record.request_serial,
        error_code: record.error_code,
        occurred_at: record.occurred_at,
      },
      bucketSeconds,
    );
    const bucket = groups.get(fp);
    if (bucket) bucket.push(record);
    else groups.set(fp, [record]);
  }

  // 「先到者先认领」按发生时间排序，而不是按文件里的出现顺序。
  const ordered = [...groups.entries()].sort((a, b) => {
    const at = earliestTime(a[1]);
    const bt = earliestTime(b[1]);
    if (at !== bt) return at < bt ? -1 : 1;
    return a[0].localeCompare(b[0]);
  });

  const routed: RoutedEvent[] = [];

  for (const [event_fp, group] of ordered) {
    const sorted = [...group].sort((a, b) => a.line_no - b.line_no);
    const head = sorted[0] as RoutableRecord;
    const occurred_at = sorted.map((r) => r.occurred_at).sort()[0] as string;

    const evidence_refs = sorted.map((record) => evidenceFor(record, source, fileLabel));
    const extraction = extractFromRecords(sorted);
    const rules: string[] = [];

    const event: FailureEvent = {
      event_fp,
      interface_code: head.interface_code,
      request_serial: head.request_serial,
      error_code: head.error_code,
      occurred_at,
      business_keys: extraction.keys,
      evidence_refs,
    };

    let verdict: RouteVerdict;
    let reason: string;
    let orphanReason: string | undefined;
    let businessKey: string | undefined;

    // ── R1 三元组齐备 ──
    const serialCheck = checkRequestSerial(head.request_serial ?? '');

    if (!head.interface_code) {
      verdict = 'reject';
      orphanReason = ORPHAN_REASONS.NO_INTERFACE_CODE;
      reason = '缺接口编码，无法定位到具体调用';
      rules.push('R1');
    } else if (!head.request_serial) {
      verdict = 'reject';
      orphanReason = ORPHAN_REASONS.NO_REQUEST_SERIAL;
      reason = '缺请求流水号，无法与业务单据建立唯一联系';
      rules.push('R1');
    } else if (!serialCheck.ok && looksLikeBusinessKey(head.request_serial)) {
      verdict = 'reject';
      orphanReason = ORPHAN_REASONS.REQUEST_ID_NOT_DISTINGUISHABLE;
      reason = serialCheck.message ?? '流水号位填了业务单号';
      rules.push('R1');
    } else if (!serialCheck.ok) {
      verdict = 'reject';
      orphanReason = ORPHAN_REASONS.MALFORMED_REQUEST_SERIAL;
      reason = serialCheck.message ?? '流水号不可信';
      rules.push('R1');
    } else if (!head.occurred_at) {
      verdict = 'reject';
      orphanReason = ORPHAN_REASONS.NO_TIMESTAMP;
      reason = '缺发生时间，无法计算时间窗';
      rules.push('R1');
    } else if (extraction.keys.length === 0) {
      // ── R6 无主不得强行归因 ──
      verdict = 'orphan';
      orphanReason = extraction.orphan_reason ?? ORPHAN_REASONS.NO_BUSINESS_KEY;
      reason = extraction.malformed.length > 0
        ? `日志里的业务单号形状不合法（${extraction.malformed.map((m) => m.reason).join('、')}），无主事件只计数，不产出影响面结论`
        : '日志里抽不到业务单号，无主事件只计数，不产出影响面结论';
      rules.push('R6');
    } else if (extraction.keys.length > 1) {
      // ── R7 多主即拒判 ──
      verdict = 'ambiguous';
      orphanReason = ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY;
      reason = `抽到 ${extraction.keys.length} 个互不相容的业务单号（${extraction.keys.join('、')}），需人工判读`;
      rules.push('R6', 'R7');
    } else {
      const key = extraction.keys[0] as string;
      const kind = extraction.kinds[0] ?? businessKeyKind(key) ?? 'unknown';
      const kindCheck = checkKeyKind(head.interface_code, kind);
      if (!kindCheck.ok) {
        verdict = 'reject';
        orphanReason = ORPHAN_REASONS.KEY_KIND_MISMATCH;
        reason = kindCheck.message ?? '单号种类与接口语义不符';
        rules.push('R6', 'R7');
      } else {
        verdict = 'settled';
        businessKey = key;
        reason = serialCheck.truncated
          ? `已定位到业务单号 ${key}（流水号序号位被截断，幂等键可靠性下降，归属不受影响）`
          : `已定位到业务单号 ${key}`;
        rules.push('R1', 'R7');
      }
    }

    if (orphanReason) event.orphan_reason = orphanReason;

    routed.push({
      event,
      verdict,
      gold_verdict: toGoldVerdict(verdict),
      business_key: businessKey,
      candidate_keys: extraction.keys,
      reason,
      orphan_reason: orphanReason,
      rules,
    });
  }

  // ── R5 同一请求不得被两个事件同时认领（期望值一次性消费）─────────────
  const claimed = new Map<string, { event_fp: string; business_key: string; occurred_at: string }>();
  for (const item of routed) {
    if (item.verdict !== 'settled') continue;
    const claimKey = `${item.event.interface_code}|${item.event.request_serial ?? ''}`;
    const existing = claimed.get(claimKey);
    if (!existing) {
      claimed.set(claimKey, {
        event_fp: item.event.event_fp,
        business_key: item.business_key as string,
        occurred_at: item.event.occurred_at,
      });
      continue;
    }
    if (existing.business_key === item.business_key) {
      // 同一请求的另一次失败，落到同一张单据上：不算冲突，但要说明它已被认领
      item.reason = `${item.reason}；同一请求已被事件 ${existing.event_fp} 认领`;
      item.claimed_by = existing.event_fp;
      item.rules.push('R5');
      continue;
    }
    item.verdict = 'reject';
    item.gold_verdict = toGoldVerdict(item.verdict);
    item.business_key = undefined;
    item.orphan_reason = ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT;
    item.event.orphan_reason = ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT;
    item.claimed_by = existing.event_fp;
    item.reason = `同一请求（${item.event.interface_code} / ${item.event.request_serial ?? ''}）已被事件 ${existing.event_fp} 认领到业务单号 ${existing.business_key}，本次不重复认领`;
    item.rules.push('R5');
  }

  // ── 计数 + 待人工清单 + 告警通道 ──
  const manualReview: ManualReviewItem[] = [];
  const alerts: RoutingAlert[] = [];

  for (const item of routed) {
    if (item.verdict === 'settled') continue;
    const locators = item.event.evidence_refs.map((ref) => ref.locator);
    manualReview.push(
      buildManualReviewItem({
        event_fp: item.event.event_fp,
        occurred_at: item.event.occurred_at,
        interface_code: item.event.interface_code,
        request_serial: item.event.request_serial,
        verdict: item.verdict,
        gold_verdict: item.gold_verdict,
        reason_code: item.orphan_reason,
        reason: item.reason,
        candidate_keys: item.candidate_keys,
        evidence_locators: locators,
        claimed_by: item.claimed_by,
      }),
    );
    if (item.verdict === 'orphan') {
      alerts.push(
        buildAlert({
          level: 'warn',
          code: ALERT_CODES.ORPHAN_EVENT,
          message: `孤儿事件：${item.reason}`,
          event_fp: item.event.event_fp,
          occurred_at: item.event.occurred_at,
        }),
      );
    } else if (item.orphan_reason === ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT) {
      alerts.push(
        buildAlert({
          level: 'warn',
          code: ALERT_CODES.REQUEST_ALREADY_CLAIMED,
          message: item.reason,
          event_fp: item.event.event_fp,
          occurred_at: item.event.occurred_at,
        }),
      );
    } else {
      alerts.push(
        buildAlert({
          level: 'warn',
          code: ALERT_CODES.REJECTED_EVENT,
          message: `拒判事件：${item.reason}`,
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

  return { events: routed, counters, manual_review: manualReview, alerts };
}

/** 一组记录里最早的发生时间。 */
function earliestTime(records: readonly RoutableRecord[]): string {
  const times = records.map((record) => record.occurred_at).sort();
  return times[0] ?? '';
}
