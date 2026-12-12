import { Show, createEffect, onCleanup, type JSX } from 'solid-js';
import { Icon } from './Icon';
import type { IconName } from './icons';
import {
  FEEDBACK_ICON,
  feedbackLive,
  scheduleDismiss,
  type FeedbackKind,
} from '../state-feedback';

/**
 * Toast：写操作完成后的即时反馈。
 *
 * ── 四类反馈，一种形态 ────────────────────────────────────────────────────
 *
 * 成功 / 失败 / 降级 / 待重投 —— 四类反馈共用一个组件、一套版式，
 * 只有图标、强调色、朗读紧急度与停留时长不同。四类的定义、时长与
 * 紧急度集中在 `state-feedback.ts`，这里只负责画。
 *
 * 硬约束（uis/UI_BASELINE.md §五）：同一时刻最多一个 toast，按时长自动消失。
 * 四类反馈各配图标与文字 —— 状态不靠颜色单独承载（WCAG 1.4.1）。
 */
export type ToastKind = FeedbackKind;

export interface ToastProps {
  kind: ToastKind;
  /** 一句话结果 */
  message: string;
  /** 补充说明（错误码、排查提示） */
  detail?: string;
  /** 撤销 / 查看入口 */
  action?: JSX.Element;
  /** 覆盖自动消失时长（毫秒）；0 表示不自动消失 */
  duration?: number;
  onDismiss?: () => void;
  class?: string;
}

/** 各反馈的图标：形状本身就能区分四类，不靠颜色单打独斗（WCAG 1.4.1）。 */
const KIND_ICON: Record<FeedbackKind, IconName> = FEEDBACK_ICON;

export function Toast(props: ToastProps) {
  const kind = () => props.kind;

  /**
   * 自动消失。
   *
   * 时长取自 `state-feedback.ts` 的统一约定（成功 4 秒 / 失败与降级 8 秒 /
   * 待重投 6 秒），不在各调用点各写一个数字。失败与降级停得久一点：
   * 值班工程师要把错误码抄走。
   *
   * 计时逻辑本身在 `scheduleDismiss` 里（纯函数，可在 Node 里用假时钟断言）；
   * 这里只负责在反馈类型变化时重新计时、在组件卸载时取消。
   *
   * 依赖 `kind()` 与 `props.duration`：换一类反馈，时长跟着换。
   */
  createEffect(() => {
    const cancel = scheduleDismiss(kind(), () => props.onDismiss?.(), props.duration);
    onCleanup(cancel);
  });

  return (
    <div
      class={`toast toast--${kind()}${props.class ? ` ${props.class}` : ''}`}
      role={feedbackLive(kind()) === 'assertive' ? 'alert' : 'status'}
      aria-live={feedbackLive(kind())}
    >
      <Icon name={KIND_ICON[kind()]} size="md" class="toast__icon" />
      <div class="toast__body">
        <p class="toast__message">{props.message}</p>
        <Show when={props.detail}>
          <p class="toast__detail tabular">{props.detail}</p>
        </Show>
      </div>
      <Show when={props.action}>
        <div class="toast__action">{props.action}</div>
      </Show>
      <Show when={props.onDismiss}>
        <button type="button" class="toast__close" title="关闭提示" onClick={() => props.onDismiss?.()}>
          <Icon name="x" size="sm" />
        </button>
      </Show>
    </div>
  );
}
