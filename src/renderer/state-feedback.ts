/**
 * 界面反馈契约：加载 / 空 / 错三态 + 四类 Toast 的**唯一真源**。
 *
 * ── 为什么要有这个文件 ────────────────────────────────────────────────────
 *
 * 反馈文案以前散在三处：Toast 组件（图标与配色）、App.tsx（提交结果怎么措辞）、
 * 各屏幕（空态与错态各写各的）。散着的后果是**同一个意思有几种说法**：
 * 「降级」在顶栏叫「待人工判读」、在 Toast 里叫「模型不可达，已降级为规则对账」、
 * 在结论单里叫「待人工判读结论」。值班工程师看到三种说法要自己猜是不是一回事。
 *
 * 这个文件把四类反馈的**语义、时长、朗读紧急度、文案口径**定死，
 * 组件与屏幕只从这里取，不再各写各的。
 *
 * ── 三态的划分依据 ────────────────────────────────────────────────────────
 *
 * | 态 | 判据 | 界面给什么 |
 * |---|---|---|
 * | 加载 | 数据还没到 | 骨架屏 + 一句在做什么 |
 * | 空 | 数据到了，确实没有 | 一句说明 + 一个下一步动作 |
 * | 错 | 取数/解析失败 | 错误码 + 可复制的排查提示 + 重试 |
 *
 * 三态互斥：**先判有没有数据，再判数据对不对**。顺序反了就会出现
 * 「正在读」时显示「暂无日志」这种骗人的界面。
 */
import type { IconName } from './components/icons';

/** 四类反馈：成功 / 失败 / 降级 / 待重投。 */
export type FeedbackKind = 'success' | 'failure' | 'degraded' | 'pending';

/** 四类反馈的固定枚举顺序（与 `FEEDBACK_DURATION_MS` 一一对应）。 */
export const FEEDBACK_KINDS: readonly FeedbackKind[] = [
  'success',
  'failure',
  'degraded',
  'pending',
] as const;

/**
 * 四类反馈的**展示顺序**：成功 → 失败 → 降级 → 待重投。
 *
 * 与枚举顺序不同：枚举按语义分组，展示按「值班工程师的注意力顺序」排 ——
 * 先看成了没有，没成再看是错还是被降级，最后才是还在排队。
 * 样例区与文档按这个顺序列，不按代码里的声明顺序。
 */
export const FEEDBACK_ORDER: readonly FeedbackKind[] = [
  'success',
  'failure',
  'degraded',
  'pending',
] as const;

/**
 * 各反馈的自动消失时长（毫秒）。
 *
 * 取值理由：
 * - `success` 最短（4 秒）：成功了就该让路，别挡住清单；
 * - `failure` 最长（8 秒）：错误码要看得清、抄得走，值班工程师得贴进工单；
 * - `degraded` 8 秒：同失败，它同样要求人介入；
 * - `pending` 6 秒：待重投是**中间态**，提醒但不阻塞后续动作。
 */
export const FEEDBACK_DURATION_MS: Record<FeedbackKind, number> = {
  success: 4000,
  failure: 8000,
  degraded: 8000,
  pending: 6000,
};

/**
 * 各反馈的屏幕朗读紧急度。
 *
 * `failure` 用 assertive：失败要立刻打断；其余用 polite，不打断当前朗读。
 */
export const FEEDBACK_LIVE: Record<FeedbackKind, 'polite' | 'assertive'> = {
  success: 'polite',
  failure: 'assertive',
  degraded: 'polite',
  pending: 'polite',
};

/** 各反馈的图标：形状本身就能区分四类，不靠颜色单打独斗（WCAG 1.4.1）。 */
export const FEEDBACK_ICON: Record<FeedbackKind, IconName> = {
  success: 'circle-check',
  failure: 'circle-x',
  degraded: 'circle-alert',
  pending: 'clock',
};

/** 各反馈的中文短名，用于文案里说清「这是哪一类反馈」。 */
export const FEEDBACK_LABEL: Record<FeedbackKind, string> = {
  success: '成功',
  failure: '失败',
  degraded: '降级',
  pending: '待重投',
};

/**
 * 取某类反馈的自动消失时长。
 *
 * @param kind 反馈类型
 * @returns 时长（毫秒）；0 表示不自动消失
 */
export function feedbackDuration(kind: FeedbackKind): number {
  return FEEDBACK_DURATION_MS[kind] ?? FEEDBACK_DURATION_MS.pending;
}

/**
 * 取某类反馈的朗读紧急度。
 *
 * @param kind 反馈类型
 */
export function feedbackLive(kind: FeedbackKind): 'polite' | 'assertive' {
  return FEEDBACK_LIVE[kind] ?? 'polite';
}

/** 提交结果视图（与主进程 `DesktopSubmitResult` 同形，渲染层只读这几项）。 */
export interface SubmitOutcomeView {
  ok?: boolean;
  code?: string;
  message?: string;
  status?: string;
  ticket_id?: string;
  submitted_at?: string;
  state?: string;
  allowed?: string[];
  excluded?: string[];
  requires_re_review?: boolean;
  outbound_calls?: number;
  error_code?: string;
}

/** 一条反馈（给 Toast 用）。 */
export interface FeedbackMessage {
  kind: FeedbackKind;
  /** 一句话结果 */
  message: string;
  /** 补充说明：工单号、错误码、状态 */
  detail?: string;
}

/**
 * 把一次提交结果翻成一条统一口径的反馈。
 *
 * ── 分支顺序有讲究 ────────────────────────────────────────────────────────
 *
 * 1. **成功**：`ok` 且拿到工单号 → 已派单，回报执号；
 * 2. **待重投**：`queued_for_retry` → 出站没成功，进了待重投队列；
 * 3. **降级**：`requires_re_review` → 台账状态漂移，结论须重新复核；
 * 4. **失败**：其余 → 失败，附错误码。
 *
 * 第 2 与第 3 条**必须排在失败之前**：这两条都不是「错了」，是「还没成」，
 * 混进失败会让值班工程师以为要手工重做一遍。
 *
 * @param result 提交结果
 * @param confirmedBy 确认人（写进成功反馈的明细里，便于核对是谁点的）
 */
export function describeSubmitOutcome(
  result: SubmitOutcomeView,
  confirmedBy = '',
): FeedbackMessage {
  if (result.ok === true && (result.ticket_id ?? '') !== '') {
    const written = result.allowed?.length ?? 0;
    const parts = [
      confirmedBy !== '' ? `确认人 ${confirmedBy}` : '',
      `写回 ${written} 笔`,
      result.state ? `状态 ${result.state}` : '',
    ].filter((item) => item !== '');
    return {
      kind: 'success',
      message: `已派单：工单 ${result.ticket_id}`,
      detail: parts.join(' · '),
    };
  }

  if (result.status === 'queued_for_retry') {
    return {
      kind: 'pending',
      message: '没送出去：已留在待重投队列',
      detail: result.message ?? '幂等键不变，重投不会重复建单',
    };
  }

  if (result.requires_re_review === true) {
    return {
      kind: 'degraded',
      message: '状态已变：请重新复核后再提交',
      detail: result.message ?? '台账里的结论版本与起草时不一致',
    };
  }

  const detail = result.code ?? result.error_code;
  return {
    kind: 'failure',
    message: result.message ?? '提交失败：未说明原因',
    // 没有错误码就**不带这个字段**，而不是塞一个 undefined ——
    // 界面按「有没有明细」决定要不要多渲染一行，塞 undefined 会让它显示空白。
    ...(detail === undefined || detail === '' ? {} : { detail }),
  };
}

/**
 * 提交通道直接抛异常时的反馈（主进程没回话）。
 *
 * 走失败而不是降级：连回话都没有，说明**没到闸门**，不能当成「待人工判读」。
 *
 * @param error 抛出的异常
 */
export function describeSubmitError(error: unknown): FeedbackMessage {
  return {
    kind: 'failure',
    message: '提交失败：主进程没有回话',
    detail: error instanceof Error ? error.message : String(error),
  };
}

/**
 * 安排一条反馈在指定时长后自动消失。
 *
 * ── 为什么单独抽出来 ──────────────────────────────────────────────────────
 *
 * 自动消失的逻辑以前住在 Toast 组件里（`createEffect` + `setTimeout`），
 * 而组件要在浏览器里才跑得起来，测不了。抽成纯函数后，
 * 「成功 4 秒 / 失败 8 秒 / 换类型会不会重计时 / 取消会不会误触发」
 * 这些都能在 Node 里用假时钟断言。
 *
 * @param kind 反馈类型
 * @param onDismiss 到点要执行的回调
 * @param durationOverride 覆盖时长（毫秒）；0 表示不自动消失
 * @returns 取消函数（组件卸载或反馈类型变化时调用）
 */
export function scheduleDismiss(
  kind: FeedbackKind,
  onDismiss: () => void,
  durationOverride?: number,
): () => void {
  const ms = durationOverride ?? feedbackDuration(kind);
  if (ms <= 0) return () => undefined;
  const timer = setTimeout(() => onDismiss(), ms);
  return () => clearTimeout(timer);
}

/* =============================================================================
 * 三态文案
 * ========================================================================== */

/** 加载态：一句在做什么（不写「加载中」这种没信息量的字）。 */
export const LOADING_LABEL = {
  ledger: '正在读取归因台账…',
  events: '正在读取失败事件…',
  evidence: '正在展开原始日志行…',
  draft: '正在生成结论单草稿…',
} as const;

/** 空态：一句话说明 + 一个下一步动作（动作按钮由各屏幕给，文案统一）。 */
export const EMPTY_LABEL = {
  noLogs: '投递目录暂无失败日志',
  noMatch: '没有符合条件的事件',
  noEvidence: '尚无证据行',
  noSelection: '尚未选中事件',
} as const;

/** 错态：错误码 + 一句错在哪。 */
export const ERROR_LABEL = {
  ledger: '读不到归因台账',
  snapshot: '读不到影响面快照',
  channel: '没有可用的取数通道',
} as const;
