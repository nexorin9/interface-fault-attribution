/**
 * 确认并派单面板的视图模型（纯函数，无副作用、无 Node 依赖）。
 *
 * ── 这一层管什么 ─────────────────────────────────────────────────────────
 *
 * 面板要回答三个问题，答案必须**现算**，不能缓存：
 *
 * 1. **现在能不能提交？** —— 缺确认人 / 有条目没表态 / 结论处于降级态 /
 *    这件事已经派过单，任一条成立都提交不了。按钮**禁用**，并写清为什么。
 * 2. **提交出去会写回什么？** —— 按当前勾选现算「可写回 N 笔 / 排除 M 笔 /
 *    未表态 K 笔」，让人在点之前就知道这张单会带走哪些业务单号。
 * 3. **提交的载荷长什么样？** —— 转成主进程闸门认得的
 *    `SelectionState[]`（业务单号 + 表态）。
 *
 * ── 这里的判断是「给人看的」，不是「说了算的」 ──────────────────────────
 *
 * 真正放行的闸门在主进程（`src/core/workflow/submit.ts`：
 * 逐条表态 + 许可现算 + 状态指纹比对 + 降级二次拦截）。
 * 这里的规则与它**同口径**，但只用来决定按钮亮不亮、提示写什么 ——
 * 界面放行 ≠ 出站放行，主进程还会再判一次。
 *
 * 同 `impact-view.ts` 的分层纪律：**组件里不写业务判断**，
 * 判断都在这里，方便在 node 环境里直接跑单测。
 */

/** 人工对某一条的表态。 */
export const CONFIRM_DECISIONS = {
  /** 确认这一条：写进工单。 */
  CHECKED: 'checked',
  /** 排除这一条（误报）：不写进工单，但留在留痕里。 */
  EXCLUDED: 'excluded',
} as const;

/** 人工对某一条的表态。 */
export type ConfirmDecision = (typeof CONFIRM_DECISIONS)[keyof typeof CONFIRM_DECISIONS];

/** 结论单里的一条待确认条目（一条 = 一笔受影响业务单据）。 */
export interface ConfirmEntryView {
  /** 业务单号。 */
  businessKey: string;
  /** 判定码（settled / queued / needs_resend …）。 */
  verdict: string;
  /** 判定中文。 */
  verdictLabel: string;
  /** 依据（规则编号 + 机器理由 + 人工复核意见）。 */
  basis: string;
  /** 证据定位串（`文件名:行号`；多条用 `；` 分隔）。 */
  evidenceRef: string;
  /** 当前表态（未表态时为空串）。 */
  decision: ConfirmDecision | '';
}

/** 当前勾选状态：业务单号 → 表态。 */
export type DecisionMap = Readonly<Record<string, ConfirmDecision>>;

/** 提交许可（**按当前勾选现算**，不缓存）。 */
export interface ConfirmAvailability {
  /** 是否可提交。 */
  canSubmit: boolean;
  /** 不可提交时的原因（中文，点之前就说清为什么不行）。 */
  reason: string;
  /** 可写回的笔数。 */
  allowedCount: number;
  /** 被排除（误报）的笔数。 */
  excludedCount: number;
  /** 还没表态的笔数。 */
  undecidedCount: number;
}

/** 提交载荷里的一条表态（与主进程闸门的 `SelectionState` 同形）。 */
export interface SelectionPayload {
  business_key: string;
  decision: ConfirmDecision;
}

/** 判可提交所需的输入。 */
export interface ConfirmAvailabilityInput {
  /** 待表态条目。 */
  entries: readonly ConfirmEntryView[];
  /** 当前勾选状态。 */
  decisions: DecisionMap;
  /** 人工确认人姓名。 */
  confirmedBy: string;
  /** 结论是否处于降级态（模型不可达时的规则对账结论）。 */
  degraded?: boolean;
  /** 降级原因（中文）；降级态必给，否则提示说不清是哪一类降级。 */
  degradeReason?: string;
  /** 这件事是否已经派过单（已派单 ⇒ 幂等命中，不再出站）。 */
  dispatched?: boolean;
  /** 已派单的工单号。 */
  ticketId?: string;
}

/**
 * 拆业务单号位。
 *
 * 一个事件可能挂多笔业务单号，台账里用 ` | ` 分隔（歧义事件的候选也走这个位）。
 * 拆开后逐条表态 —— 值班工程师要能只确认其中几笔。
 *
 * @param raw 台账里的业务单号位
 */
export function splitBusinessKeys(raw: string): string[] {
  return raw
    .split('|')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * 结论单草稿 → 待表态条目。
 *
 * @param businessKey 业务单号位（可能多笔）
 * @param verdict 判定码
 * @param verdictLabel 判定中文
 * @param basis 依据
 * @param evidenceLocators 证据定位串（`；` 分隔）
 */
export function buildConfirmEntries(
  businessKey: string,
  verdict: string,
  verdictLabel: string,
  basis: string,
  evidenceLocators: string,
): ConfirmEntryView[] {
  return splitBusinessKeys(businessKey).map((key) => ({
    businessKey: key,
    verdict,
    verdictLabel,
    basis,
    evidenceRef: evidenceLocators,
    decision: '' as ConfirmDecision | '',
  }));
}

/**
 * 按当前勾选状态现算提交许可（**不缓存过期许可**）。
 *
 * 判过去的顺序与主进程闸门同口径（先便宜后贵、先人后机）：
 *
 * 1. 降级态 ⇒ 不出可执行动作；
 * 2. 已派单 ⇒ 幂等命中，不再出站；
 * 3. 缺确认人 ⇒ 拒绝；
 * 4. 一条都没勾 ⇒ 拒绝；
 * 5. 还有条目没表态 ⇒ 拒绝。
 *
 * @param input 判定输入
 */
export function computeConfirmAvailability(
  input: ConfirmAvailabilityInput,
): ConfirmAvailability {
  const entries = input.entries;
  const decisions = input.decisions;

  let allowedCount = 0;
  let excludedCount = 0;
  let undecidedCount = 0;
  for (const entry of entries) {
    const decision = decisions[entry.businessKey];
    if (decision === CONFIRM_DECISIONS.CHECKED) allowedCount += 1;
    else if (decision === CONFIRM_DECISIONS.EXCLUDED) excludedCount += 1;
    else undecidedCount += 1;
  }

  const summary: ConfirmAvailability = {
    canSubmit: false,
    reason: '',
    allowedCount,
    excludedCount,
    undecidedCount,
  };

  if (input.degraded === true) {
    const reason = (input.degradeReason ?? '').trim();
    return {
      ...summary,
      reason:
        reason === ''
          ? '结论处于「待人工判读」（模型不可达时的规则对账结论）：须人工判读结案后才能提交'
          : `结论处于「待人工判读」（${reason}）：须人工判读结案后才能提交`,
    };
  }

  if (input.dispatched === true) {
    const ticketId = (input.ticketId ?? '').trim();
    return {
      ...summary,
      reason:
        ticketId === ''
          ? '这件事已经派过单：同一事件不再重复派单'
          : `这件事已经派过单（工单 ${ticketId}）：同一事件不再重复派单`,
    };
  }

  if ((input.confirmedBy ?? '').trim() === '') {
    return { ...summary, reason: '没填确认人姓名：结论单不得提交' };
  }

  if (allowedCount === 0) {
    return {
      ...summary,
      reason:
        undecidedCount > 0
          ? `一条都没勾选（还有 ${undecidedCount} 条未表态）：结论单不得提交`
          : '一条都没勾选：结论单不得提交',
    };
  }

  if (undecidedCount > 0) {
    return {
      ...summary,
      reason: `还有 ${undecidedCount} 条没表态：每条都要「确认」或「排除误报」`,
    };
  }

  return {
    ...summary,
    canSubmit: true,
    reason: `可提交：按当前勾选写回 ${allowedCount} 笔（排除误报 ${excludedCount} 笔）`,
  };
}

/**
 * 当前勾选 → 提交载荷。
 *
 * **只带已表态的条目** —— 没表态的条目不出现在载荷里，
 * 主进程闸门会因此判 `SELECTION_INCOMPLETE`（界面先拦一道，主进程再拦一道）。
 *
 * @param entries 待表态条目
 * @param decisions 当前勾选状态
 */
export function toSelectionPayload(
  entries: readonly ConfirmEntryView[],
  decisions: DecisionMap,
): SelectionPayload[] {
  const payload: SelectionPayload[] = [];
  for (const entry of entries) {
    const decision = decisions[entry.businessKey];
    if (decision === undefined) continue;
    payload.push({ business_key: entry.businessKey, decision });
  }
  return payload;
}

/**
 * 勾选状态变更（返回新对象，不改原对象）。
 *
 * 同一个单号再点一次 = 取消表态（回到「未表态」）——
 * 值班工程师点错了能改回来，但**不能**含糊地带过去。
 *
 * @param decisions 当前勾选状态
 * @param businessKey 业务单号
 * @param decision 新表态
 */
export function toggleDecision(
  decisions: DecisionMap,
  businessKey: string,
  decision: ConfirmDecision,
): DecisionMap {
  const current = decisions[businessKey];
  if (current === decision) {
    const next: Record<string, ConfirmDecision> = { ...decisions };
    delete next[businessKey];
    return next;
  }
  return { ...decisions, [businessKey]: decision };
}
