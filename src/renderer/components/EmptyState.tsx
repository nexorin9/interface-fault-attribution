import { Show, type JSX } from 'solid-js';
import { Icon } from './Icon';
import type { IconName } from './icons';

/**
 * 空态：一句说明 + 一个下一步动作。
 *
 * ── 三态里的第二态 ────────────────────────────────────────────────────────
 *
 * 空态的判据是「数据到了，确实没有」。界面必须回答两件事：
 * **为什么没有** + **下一步做什么**。只给一张空白页或一句「暂无数据」，
 * 等于把判断的责任推回给用户。
 *
 * 硬约束（uis/UI_BASELINE.md §五）：空态给文案与下一步动作，不给一张空白页。
 */
export interface EmptyStateProps {
  icon?: IconName;
  /** 一句话说明当前为什么空 */
  title: string;
  /** 下一步动作提示 */
  description: string;
  /** 动作按钮 */
  action?: JSX.Element;
  /** 紧凑排版：嵌在侧栏、面板条等窄容器里用 */
  compact?: boolean;
  class?: string;
}

export function EmptyState(props: EmptyStateProps) {
  return (
    <div
      class={`state state--empty${props.compact ? ' state--compact' : ''}${
        props.class ? ` ${props.class}` : ''
      }`}
      role="status"
      aria-live="polite"
    >
      <div class="state__icon" aria-hidden="true">
        <Icon name={props.icon ?? 'inbox'} size="lg" />
      </div>
      <p class="state__title">{props.title}</p>
      <p class="state__desc">{props.description}</p>
      <Show when={props.action}>
        <div class="state__action">{props.action}</div>
      </Show>
    </div>
  );
}
