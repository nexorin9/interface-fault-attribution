import { createHash } from 'node:crypto';
import { computeEventVersion } from '../attribution/classify.ts';
import {
  DEGRADE_REASON_LABELS,
  DEGRADE_STATES,
  checkDegradeGate,
  type DegradeReason,
  type DegradeState,
} from '../rules/degrade.ts';
import type { FailureEvent, VerdictKind } from '../types.ts';
import type { OutboundTicketRequest } from '../../outbound/itsm-client.ts';

/**
 * 人工确认闸门 + 许可现算 + 状态指纹比对（写回与闭环② · 任务 31）。
 *
 * ── 这一层管什么 ─────────────────────────────────────────────────────────
 *
 * 任务 30 的出站客户端管的是「**送得出去吗**」（幂等 / 超时 / 待重投）。
 * 这一层管的是「**该不该送**」——三道闸，任何一道不过就不出站：
 *
 * 1. **人工确认闸门**：结论单必须由人**逐条表态**（确认这一条 / 排除这条误报），
 *    并填上确认人姓名，才谈得上提交。**缺任一条 ⇒ 拒绝**。
 * 2. **许可现算**：每次提交请求都按**当前勾选状态**重新计算允许写入的条目，
 *    **不缓存过期许可** —— 上一秒算出来的许可，这一秒勾选变了就作废。
 * 3. **状态指纹比对**：提交前比对事件状态指纹；期间已被处理（别人复核过、
 *    判定被改过、已经派过单）⇒ 要求重新复核，**不覆盖他人结论**。
 *
 * ── 三条不许破的纪律 ─────────────────────────────────────────────────────
 *
 * 1. **机器的结论不能自己写回去。** 模型与规则只起草，人点头才算数；
 *    没点过头 ⇒ 一律不发。
 * 2. **许可不缓存。** 界面放开按钮时算一次、真正提交时再算一次；
 *    两次对不上 ⇒ 拒（`PERMIT_STALE`），让人重新看一眼。
 * 3. **状态漂移不覆盖。** 别人已经处理过 ⇒ 让人重新复核，
 *    而不是拿自己的旧稿盖掉别人的结论。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 1. **许可随用随算，不缓存** ——
 *    `github_ref/macro/crates/agent_session/src/domain/connection.rs` L159-162 / L236-240：
 *    ```rust
 *    /// How this attachment's session answers permission requests. Per
 *    /// attachment for the same reason as `mcp_servers`: it follows what the
 *    /// agent's owner has configured *now*.
 *    pub(crate) permission_policy: PermissionPolicy,
 *    ```
 *    —— 源产品的「许可」是**每次询问时按当前配置现算**的，
 *    不是发一张通行证存着。融合后：提交许可按**当前勾选状态**现算，
 *    不缓存过期许可。
 *
 * 2. **写回前的人工许可** —— 同上：`PermissionPolicy` 决定的是
 *    「这次动作**允许不允许**发生」，许可判定发生在**动作之前**，
 *    而不是动作之后补记。融合后：闸门在出站**之前**判，
 *    判不过就不出站（`MISSING_CONFIRMED_BY` / `NOTHING_SELECTED` /
 *    `SELECTION_INCOMPLETE`）。
 *
 * 3. **状态变了就不续跑，要求重新复核** ——
 *    `github_ref/macro/apps/web/src/features/block-agent/primitives/create-connector-continuation.ts` L24 / L37：
 *    ```ts
 *    const revision = deps.revision();
 *    ...
 *    if (deps.disabled() || revision !== deps.revision()) {
 *      deps.notify(`${app.name} connected. Send a message when you are ready to continue.`);
 *      return;                       // ← 版本变了：不续跑，让人重新来
 *    }
 *    await deps.resume(app.name);
 *    ```
 *    —— 源产品在**异步动作回来之后**先比版本，变了就**不写后续**。
 *    融合后：提交前比对事件状态指纹，漂移 ⇒ 要求重新复核，不覆盖他人结论。
 */

// ── 拒判码 ───────────────────────────────────────────────────────────────

/**
 * 提交闸门的拒判码。
 *
 * **每种拒判一个码**：界面据此给不同的提示与不同的下一步动作 ——
 * 缺确认人要补名字；没表态要逐条勾；状态漂移要重新复核。
 */
export const SUBMIT_REJECT_CODES = {
  /** 没填确认人姓名。 */
  MISSING_CONFIRMED_BY: 'MISSING_CONFIRMED_BY',
  /** 一条都没勾（确认人填了，但没有任何一条被勾上）。 */
  NOTHING_SELECTED: 'NOTHING_SELECTED',
  /** 逐条表态没表态完：有条目既没勾确认、也没排除误报。 */
  SELECTION_INCOMPLETE: 'SELECTION_INCOMPLETE',
  /** 勾的业务单号不在本结论单的受影响列表里。 */
  SELECTED_OUT_OF_SCOPE: 'SELECTED_OUT_OF_SCOPE',
  /** 事件状态指纹已漂移：期间已被处理，须重新复核。 */
  STATE_DRIFTED: 'STATE_DRIFTED',
  /** 许可过期：确认之后勾选又变了。 */
  PERMIT_STALE: 'PERMIT_STALE',
  /** 事件处于降级态：禁止进入提交路径（服务端二次拦截）。 */
  DEGRADED_BLOCKED: 'DEGRADED_BLOCKED',
  /** 台账里没有这个事件。 */
  EVENT_NOT_FOUND: 'EVENT_NOT_FOUND',
  /** 还没有影响面判定（先分类再派单）。 */
  NO_VERDICT: 'NO_VERDICT',
  /** 判定是无主 / 拒判：不产出影响面结论，不许写回。 */
  VERDICT_NOT_WRITABLE: 'VERDICT_NOT_WRITABLE',
} as const;

/** 提交闸门的拒判码。 */
export type SubmitRejectCode = (typeof SUBMIT_REJECT_CODES)[keyof typeof SUBMIT_REJECT_CODES];

/**
 * 拒判码 → 界面提示语。
 *
 * 每条都点出**下一步动作**，不只说「不行」。
 */
export const SUBMIT_REJECT_LABELS: Readonly<Record<SubmitRejectCode, string>> = {
  [SUBMIT_REJECT_CODES.MISSING_CONFIRMED_BY]: '没填确认人姓名：结论单不得提交',
  [SUBMIT_REJECT_CODES.NOTHING_SELECTED]: '一条都没勾选：结论单不得提交',
  [SUBMIT_REJECT_CODES.SELECTION_INCOMPLETE]: '还有条目没表态：每条都要「确认」或「排除误报」',
  [SUBMIT_REJECT_CODES.SELECTED_OUT_OF_SCOPE]: '勾选的条目不在本结论单的受影响列表里：结论单不得提交',
  [SUBMIT_REJECT_CODES.STATE_DRIFTED]: '事件状态已变（期间已被处理）：请重新复核后再提交',
  [SUBMIT_REJECT_CODES.PERMIT_STALE]: '确认之后勾选又变了：许可已作废，请重新确认后再提交',
  [SUBMIT_REJECT_CODES.DEGRADED_BLOCKED]: '事件处于降级态（模型不可达）：须人工判读结案后才能提交',
  [SUBMIT_REJECT_CODES.EVENT_NOT_FOUND]: '台账里没有这个事件：先跑 npm run slice',
  [SUBMIT_REJECT_CODES.NO_VERDICT]: '这个事件还没有影响面判定：先跑 npm run classify',
  [SUBMIT_REJECT_CODES.VERDICT_NOT_WRITABLE]: '判定是无主 / 拒判：不产出影响面结论，不许写回',
};

// ── 结论单与勾选 ─────────────────────────────────────────────────────────

/** 人工对某一条的表态。 */
export const ENTRY_DECISIONS = {
  /** 确认这一条：写进工单。 */
  CHECKED: 'checked',
  /** 排除这一条（误报）：不写进工单。 */
  EXCLUDED: 'excluded',
} as const;

/** 人工对某一条的表态。 */
export type EntryDecision = (typeof ENTRY_DECISIONS)[keyof typeof ENTRY_DECISIONS];

/** 结论单里的一条待确认条目（一条 = 一笔受影响业务单据）。 */
export interface ConclusionEntry {
  /** 业务单号。 */
  business_key: string;
  /** 该笔的判定分类。 */
  verdict: VerdictKind;
  /** 依据行。 */
  basis: string[];
  /** 证据定位串。 */
  evidence_ref: string[];
}

/** 人工勾选状态（界面上每个复选框的当前状态）。 */
export interface SelectionState {
  /** 业务单号。 */
  business_key: string;
  /** 表态。 */
  decision: EntryDecision;
}

/** 一张待提交的结论单。 */
export interface ConclusionSheet {
  /** 事件指纹（幂等键）。 */
  event_fp: string;
  /** 接口编码。 */
  interface_code: string;
  /** 逐条待确认条目。 */
  entries: ConclusionEntry[];
  /** 结论正文。 */
  conclusion: string;
  /** 建议动作。 */
  suggested_action: string;
  /** 补发幂等键（**没有就不许填**）。 */
  resend_token?: string | undefined;
  /** 起草时看到的状态指纹（提交时与台账当前值比对）。 */
  draft_fingerprint: string;
  /** 起草时刻（ISO8601）。 */
  drafted_at: string;
}

/**
 * 提交许可（**按当前勾选现算**，不缓存）。
 *
 * 三段划分：
 *
 * - `allowed` —— 勾了的，**允许写回**；
 * - `excluded` —— 明确排除的（误报），**不写回**但留在留痕里；
 * - `undecided` —— 还没表态的，**只要有一条就不许提交**。
 */
export interface SubmitPermit {
  /** 允许写回的条目。 */
  allowed: ConclusionEntry[];
  /** 被排除的条目。 */
  excluded: ConclusionEntry[];
  /** 还没表态的条目。 */
  undecided: ConclusionEntry[];
  /** 确认人。 */
  confirmed_by: string;
  /** 许可指纹（只覆盖**勾选侧**材料：确认人 + 勾中的条目 + 排除的条目）。 */
  permit_fingerprint: string;
  /** 计算时刻（ISO8601）。 */
  computed_at: string;
}

// ── 指纹 ─────────────────────────────────────────────────────────────────

/**
 * 算许可指纹。
 *
 * **只覆盖勾选侧材料**（确认人 + 勾中的条目 + 排除的条目），
 * **不掺事件状态** —— 这样「勾选变了」与「事件状态漂移」是**两件不同的事**，
 * 各自有各自的拒判码（`PERMIT_STALE` / `STATE_DRIFTED`），
 * 界面才能给出不同的提示。
 *
 * @param confirmed_by 确认人
 * @param allowed 勾中的条目
 * @param excluded 排除的条目
 */
export function computePermitFingerprint(
  confirmed_by: string,
  allowed: readonly ConclusionEntry[],
  excluded: readonly ConclusionEntry[],
): string {
  const material = [
    confirmed_by.trim(),
    allowed.map((entry) => `${entry.business_key}:${entry.verdict}`).sort().join(','),
    excluded.map((entry) => entry.business_key).sort().join(','),
  ].join('|');
  return createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 事件状态快照（**提交时与起草时的快照比对**）。
 *
 * 覆盖六项：事件内容版本、当前判定、判定来源、最近复核人、最近复核时刻、
 * 是否已派单。任一项变了 ⇒ 状态漂移。
 */
export interface SubmitStateSnapshot {
  /** 事件内容版本（`computeEventVersion` 的结果）。 */
  event_version: string;
  /** 当前影响面判定（无则空串）。 */
  verdict: string;
  /** 判定来源：`machine` / `manual` / `none`。 */
  verdict_source: string;
  /** 最近一次人工复核人（无则空串）。 */
  reviewed_by: string;
  /** 最近一次人工复核时刻（无则空串）。 */
  reviewed_at: string;
  /** 是否已派单。 */
  dispatched: boolean;
}

/**
 * 算状态指纹。
 *
 * @param snapshot 状态快照
 */
export function computeStateFingerprint(snapshot: SubmitStateSnapshot): string {
  const material = [
    snapshot.event_version,
    snapshot.verdict,
    snapshot.verdict_source,
    snapshot.reviewed_by,
    snapshot.reviewed_at,
    snapshot.dispatched ? '1' : '0',
  ].join('|');
  return createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 16);
}

// ── 台账窄接口 ───────────────────────────────────────────────────────────

/** 台账里的影响面判定（只取提交闸门用得到的字段）。 */
export interface SubmitVerdictRow {
  verdict: string;
  verdict_source: string;
  basis: string;
  evidence: string;
  reason: string;
  failed_step: string;
  suggested_action: string;
  resend_allowed: number;
  resend_token: string | null;
  business_key: string | null;
}

/** 台账里的人工复核留痕（只取提交闸门用得到的字段）。 */
export interface SubmitReviewRow {
  reviewed_by: string;
  reviewed_at: string;
}

/** 台账里的派单记录（只取提交闸门用得到的字段）。 */
export interface SubmitDispatchRow {
  ticket_id: string;
}

/** 台账里的降级记录（只取提交闸门用得到的字段）。 */
export interface SubmitDegradationRow {
  state: string;
  degrade_reason: string;
}

/**
 * 提交闸门用到的台账窄接口。
 *
 * 业务层只认这个接口，不直接碰 SQLite —— 换存储时业务代码一行不改。
 */
export interface SubmitLedgerLike {
  /** 取事件。 */
  getEvent(event_fp: string): FailureEvent | undefined;
  /** 取影响面判定。 */
  getVerdict(event_fp: string): SubmitVerdictRow | undefined;
  /** 列事件归属到的业务单号。 */
  listBusinessKeysByEventFp(event_fp: string): string[];
  /** 取最近一次人工复核。 */
  getLatestManualReview(event_fp: string): SubmitReviewRow | undefined;
  /** 取派单记录。 */
  getOutboundDispatch(event_fp: string): SubmitDispatchRow | undefined;
  /** 取降级记录。 */
  getDegradation(event_fp: string): SubmitDegradationRow | undefined;
}

// ── 许可现算 ─────────────────────────────────────────────────────────────

/**
 * 按**当前勾选状态**现算提交许可（**不缓存过期许可**）。
 *
 * 每次提交请求都重新调一次 —— 界面放开按钮时算的那次**不作数**。
 *
 * @param sheet 结论单
 * @param selection 当前勾选状态
 * @param confirmed_by 确认人姓名
 * @param now 计算时刻（ISO8601）
 */
export function computePermit(
  sheet: ConclusionSheet,
  selection: readonly SelectionState[],
  confirmed_by: string,
  now: string = new Date().toISOString(),
): SubmitPermit {
  const decided = new Map<string, EntryDecision>();
  for (const item of selection) {
    const key = (item.business_key ?? '').trim();
    if (key === '') continue;
    decided.set(key, item.decision);
  }

  const allowed: ConclusionEntry[] = [];
  const excluded: ConclusionEntry[] = [];
  const undecided: ConclusionEntry[] = [];
  for (const entry of sheet.entries) {
    const decision = decided.get(entry.business_key);
    if (decision === ENTRY_DECISIONS.CHECKED) allowed.push(entry);
    else if (decision === ENTRY_DECISIONS.EXCLUDED) excluded.push(entry);
    else undecided.push(entry);
  }

  const who = (confirmed_by ?? '').trim();
  return {
    allowed,
    excluded,
    undecided,
    confirmed_by: who,
    permit_fingerprint: computePermitFingerprint(who, allowed, excluded),
    computed_at: now,
  };
}

// ── 结论单与状态快照 ─────────────────────────────────────────────────────

/** 解析台账里存的 JSON 数组字段；解不开当空数组，不让一条脏记录挡住整单。 */
function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    // 存的不是 JSON 数组 ⇒ 当空数组处理。
  }
  return [];
}

/**
 * 从台账读事件的状态快照。
 *
 * @param ledger 台账
 * @param event_fp 事件指纹
 * @returns 快照；台账里没这个事件时返回 `undefined`
 */
export function readStateSnapshot(
  ledger: SubmitLedgerLike,
  event_fp: string,
): SubmitStateSnapshot | undefined {
  const event = ledger.getEvent(event_fp);
  if (!event) return undefined;
  const verdict = ledger.getVerdict(event_fp);
  const review = ledger.getLatestManualReview(event_fp);
  const dispatch = ledger.getOutboundDispatch(event_fp);
  return {
    event_version: computeEventVersion(event),
    verdict: verdict?.verdict ?? '',
    verdict_source: verdict?.verdict_source ?? 'none',
    reviewed_by: review?.reviewed_by ?? '',
    reviewed_at: review?.reviewed_at ?? '',
    dispatched: dispatch !== undefined,
  };
}

/**
 * 从台账拼一张待确认的结论单。
 *
 * 条目来自**归属边**（事件 ↔ 业务单号），判定与依据来自**影响面判定**；
 * 状态指纹取**此刻**的快照 —— 提交时再比一次。
 *
 * @param ledger 台账
 * @param event_fp 事件指纹
 * @param now 起草时刻（ISO8601）
 */
export function buildConclusionSheet(
  ledger: SubmitLedgerLike,
  event_fp: string,
  now: string = new Date().toISOString(),
): ConclusionSheet | undefined {
  const event = ledger.getEvent(event_fp);
  if (!event) return undefined;
  const snapshot = readStateSnapshot(ledger, event_fp);
  if (!snapshot) return undefined;

  const verdict = ledger.getVerdict(event_fp);
  const basis = parseJsonArray(verdict?.basis ?? '[]');
  const evidence = parseJsonArray(verdict?.evidence ?? '[]');

  const keys: string[] = [];
  for (const key of [...ledger.listBusinessKeysByEventFp(event_fp), verdict?.business_key ?? '']) {
    const trimmed = (key ?? '').trim();
    if (trimmed !== '' && !keys.includes(trimmed)) keys.push(trimmed);
  }

  const entries: ConclusionEntry[] = keys.map((business_key) => ({
    business_key,
    verdict: (verdict?.verdict ?? 'reject') as VerdictKind,
    basis,
    evidence_ref: evidence,
  }));

  const conclusion =
    `【接口故障归因】${event.interface_code} · 判定 ${verdict?.verdict ?? '未判定'}` +
    (verdict?.failed_step ? ` · 失败步 ${verdict.failed_step}` : '') +
    (verdict?.reason ? ` · ${verdict.reason}` : '');

  return {
    event_fp,
    interface_code: event.interface_code,
    entries,
    conclusion,
    suggested_action: verdict?.suggested_action ?? '',
    resend_token: verdict?.resend_allowed === 1 ? (verdict?.resend_token ?? undefined) : undefined,
    draft_fingerprint: computeStateFingerprint(snapshot),
    drafted_at: now,
  };
}

// ── 提交闸门 ─────────────────────────────────────────────────────────────

/** 提交请求。 */
export interface SubmitRequest {
  /** 台账。 */
  ledger: SubmitLedgerLike;
  /** 结论单（`buildConclusionSheet` 的产物）。 */
  sheet: ConclusionSheet;
  /** 当前勾选状态（**提交这一刻**的界面状态）。 */
  selection: readonly SelectionState[];
  /** 确认人姓名。 */
  confirmed_by: string;
  /** 界面放开按钮时算出的许可指纹（可空；给了就比对，不给就只信当前勾选）。 */
  permit_fingerprint?: string | undefined;
  /** 结论正文覆盖。 */
  conclusion?: string | undefined;
  /** 建议动作覆盖。 */
  suggested_action?: string | undefined;
  /** 判定时刻（ISO8601）。 */
  now?: string | undefined;
}

/** 状态漂移详情（界面上「为什么要我重新复核」的解释）。 */
export interface SubmitDrift {
  /** 起草时的状态指纹。 */
  draft_fingerprint: string;
  /** 台账当前的状态指纹。 */
  current_fingerprint: string;
  /** 最近一次复核人（无人复核则空串）。 */
  reviewed_by: string;
  /** 最近一次复核时刻（无人复核则空串）。 */
  reviewed_at: string;
  /** 是否已派单。 */
  dispatched: boolean;
  /** 已派单的工单号（未派单则空串）。 */
  ticket_id: string;
  /** 当前判定。 */
  current_verdict: string;
}

/** 一次提交闸门的结局。 */
export interface SubmitOutcome {
  /** 是否放行（放行 ⇒ `request` 可直接交给出站客户端）。 */
  ok: boolean;
  /** 拒判码（不通过时）。 */
  code?: SubmitRejectCode | undefined;
  /** 中文说明（界面直接显示）。 */
  message: string;
  /** 本次现算的许可。 */
  permit: SubmitPermit;
  /** 出站请求体（放行时）。 */
  request?: OutboundTicketRequest | undefined;
  /** 是否要求重新复核（状态漂移时为 true）。 */
  requires_re_review: boolean;
  /** 漂移详情（漂移时）。 */
  drift?: SubmitDrift | undefined;
}

/**
 * 提交闸门：**人工逐条勾选 + 许可现算 + 状态指纹比对**。
 *
 * 判过去的顺序（先便宜后贵，先人后机）：
 *
 * 1. 缺确认人 ⇒ `MISSING_CONFIRMED_BY`；
 * 2. 勾到本单范围外 ⇒ `SELECTED_OUT_OF_SCOPE`；
 * 3. 一条都没勾 ⇒ `NOTHING_SELECTED`；
 * 4. 还有条目没表态 ⇒ `SELECTION_INCOMPLETE`；
 * 5. 状态指纹漂移 ⇒ `STATE_DRIFTED`（要求重新复核，不覆盖他人结论）；
 * 6. 降级态 ⇒ `DEGRADED_BLOCKED`（服务端二次拦截）；
 * 7. 判定无主 / 拒判 ⇒ `VERDICT_NOT_WRITABLE`；
 * 8. 界面带来的许可指纹与现算的对不上 ⇒ `PERMIT_STALE`（勾选在确认后变了）。
 *
 * 放行时给出**可直接出站的请求体**：`affected_business_keys` 与 `verdicts`
 * 只含**当前勾中**的条目 —— 被排除的误报不写进工单。
 *
 * @param request 提交请求
 */
export function submitConclusionSheet(request: SubmitRequest): SubmitOutcome {
  const now = request.now ?? new Date().toISOString();
  // **许可现算**：每次请求都按当前勾选重算，不吃上一秒算出来的缓存。
  const permit = computePermit(request.sheet, request.selection, request.confirmed_by, now);

  const reject = (
    code: SubmitRejectCode,
    message: string,
    extra: { requires_re_review?: boolean; drift?: SubmitDrift } = {},
  ): SubmitOutcome => ({
    ok: false,
    code,
    message,
    permit,
    requires_re_review: extra.requires_re_review === true,
    drift: extra.drift,
  });

  // ① 缺确认人：没有人工确认人的结论单一律不发。
  if (permit.confirmed_by === '') {
    return reject(SUBMIT_REJECT_CODES.MISSING_CONFIRMED_BY, SUBMIT_REJECT_LABELS[SUBMIT_REJECT_CODES.MISSING_CONFIRMED_BY]);
  }

  // ② 勾到本单范围外：勾选集必须是本单条目的子集。
  const scope = new Set(request.sheet.entries.map((entry) => entry.business_key));
  const picked = [
    ...new Set(
      request.selection
        .map((item) => (item.business_key ?? '').trim())
        .filter((key) => key !== ''),
    ),
  ];
  const outOfScope = picked.filter((key) => !scope.has(key));
  if (outOfScope.length > 0) {
    return reject(
      SUBMIT_REJECT_CODES.SELECTED_OUT_OF_SCOPE,
      `${SUBMIT_REJECT_LABELS[SUBMIT_REJECT_CODES.SELECTED_OUT_OF_SCOPE]}（${outOfScope.slice(0, 3).join('、')}）`,
    );
  }

  // ③ 一条都没勾：全排除也不算数 —— 结论单必须有东西可写。
  if (permit.allowed.length === 0) {
    const pending = permit.undecided.length;
    return reject(
      SUBMIT_REJECT_CODES.NOTHING_SELECTED,
      pending > 0
        ? `一条都没勾选（还有 ${pending} 条未表态）：结论单不得提交`
        : SUBMIT_REJECT_LABELS[SUBMIT_REJECT_CODES.NOTHING_SELECTED],
    );
  }

  // ④ 逐条表态没表态完：每条都要「确认」或「排除误报」。
  if (permit.undecided.length > 0) {
    return reject(
      SUBMIT_REJECT_CODES.SELECTION_INCOMPLETE,
      `还有 ${permit.undecided.length} 条没表态（${permit.undecided
        .slice(0, 3)
        .map((entry) => entry.business_key)
        .join('、')}）：每条都要「确认」或「排除误报」`,
    );
  }

  // ⑤ 状态指纹比对：期间已被处理 ⇒ 要求重新复核，不覆盖他人结论。
  const snapshot = readStateSnapshot(request.ledger, request.sheet.event_fp);
  if (!snapshot) {
    return reject(
      SUBMIT_REJECT_CODES.EVENT_NOT_FOUND,
      `${SUBMIT_REJECT_LABELS[SUBMIT_REJECT_CODES.EVENT_NOT_FOUND]}（${request.sheet.event_fp}）`,
    );
  }
  const currentFingerprint = computeStateFingerprint(snapshot);
  if (currentFingerprint !== request.sheet.draft_fingerprint) {
    const dispatch = request.ledger.getOutboundDispatch(request.sheet.event_fp);
    const drift: SubmitDrift = {
      draft_fingerprint: request.sheet.draft_fingerprint,
      current_fingerprint: currentFingerprint,
      reviewed_by: snapshot.reviewed_by,
      reviewed_at: snapshot.reviewed_at,
      dispatched: snapshot.dispatched,
      ticket_id: dispatch?.ticket_id ?? '',
      current_verdict: snapshot.verdict,
    };
    const why = describeDrift(drift);
    return reject(
      SUBMIT_REJECT_CODES.STATE_DRIFTED,
      `事件 ${request.sheet.event_fp} 状态已变（${why}）：请重新复核后再提交，不覆盖他人结论`,
      { requires_re_review: true, drift },
    );
  }

  // ⑥ 降级闸门（服务端二次拦截）：降级态的事件不许进提交路径。
  const degradation = request.ledger.getDegradation(request.sheet.event_fp);
  const gate = checkDegradeGate({
    event_fp: request.sheet.event_fp,
    degrade_state: (degradation?.state ?? DEGRADE_STATES.NONE) as DegradeState,
    degrade_reason: isDegradeReason(degradation?.degrade_reason)
      ? (degradation?.degrade_reason as DegradeReason)
      : undefined,
  });
  if (gate.blocked) {
    return reject(SUBMIT_REJECT_CODES.DEGRADED_BLOCKED, gate.message);
  }

  // ⑦ 判定可不可写：无主 / 拒判不产出影响面结论。
  const verdictRow = request.ledger.getVerdict(request.sheet.event_fp);
  if (!verdictRow) {
    return reject(
      SUBMIT_REJECT_CODES.NO_VERDICT,
      `${SUBMIT_REJECT_LABELS[SUBMIT_REJECT_CODES.NO_VERDICT]}（${request.sheet.event_fp}）`,
    );
  }
  if (verdictRow.verdict === 'orphan' || verdictRow.verdict === 'reject') {
    return reject(
      SUBMIT_REJECT_CODES.VERDICT_NOT_WRITABLE,
      `事件 ${request.sheet.event_fp} 的判定是 ${verdictRow.verdict}（无主 / 拒判），不产出影响面结论，不写回`,
    );
  }

  // ⑧ 许可指纹比对：界面放开按钮时算的许可与此刻现算的对不上 ⇒ 许可作废。
  const presented = (request.permit_fingerprint ?? '').trim();
  if (presented !== '' && presented !== permit.permit_fingerprint) {
    return reject(
      SUBMIT_REJECT_CODES.PERMIT_STALE,
      `确认之后勾选又变了（许可 ${presented} → 现算 ${permit.permit_fingerprint}）：请重新确认后再提交`,
    );
  }

  // ⑨ 放行：请求体只含**当前勾中**的条目。
  const allowed = permit.allowed;
  const outbound: OutboundTicketRequest = {
    event_fp: request.sheet.event_fp,
    interface_code: request.sheet.interface_code,
    affected_business_keys: allowed.map((entry) => entry.business_key),
    verdicts: allowed.map((entry) => ({
      business_key: entry.business_key,
      verdict: entry.verdict,
      basis: [...entry.basis],
      evidence_ref: [...entry.evidence_ref],
    })),
    conclusion: request.conclusion ?? request.sheet.conclusion,
    suggested_action: request.suggested_action ?? request.sheet.suggested_action,
    resend_token: request.sheet.resend_token,
    confirmed_by: permit.confirmed_by,
  };

  return {
    ok: true,
    message:
      `已按当前勾选现算许可：${allowed.length} / ${request.sheet.entries.length} 笔可写回` +
      `（排除 ${permit.excluded.length} 笔 · 确认人 ${permit.confirmed_by}）`,
    permit,
    request: outbound,
    requires_re_review: false,
  };
}

/**
 * 判断一个降级原因码是不是本产品认得的。
 *
 * @param value 候选原因码
 */
export function isDegradeReason(value: string | undefined): boolean {
  if (value === undefined) return false;
  return Object.prototype.hasOwnProperty.call(DEGRADE_REASON_LABELS, value);
}

/**
 * 说清「状态为什么漂了」。
 *
 * @param drift 漂移详情
 */
export function describeDrift(drift: SubmitDrift): string {
  if (drift.reviewed_by !== '') {
    return `已由 ${drift.reviewed_by} 于 ${drift.reviewed_at} 复核`;
  }
  if (drift.dispatched) {
    return `已派单（工单 ${drift.ticket_id}）`;
  }
  if (drift.current_verdict !== '') {
    return `影响面判定已变为 ${drift.current_verdict}`;
  }
  return '台账里的事件内容已变';
}
