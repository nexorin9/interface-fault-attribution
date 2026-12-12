import { Show } from 'solid-js';
import { Icon } from './Icon';
import type { IconName } from './icons';

/**
 * 状态标记：判定分类、事件状态、源可用性都用它。
 *
 * 硬约束：状态不得只靠颜色承载（WCAG 1.4.1）——
 * 每个 badge 必须同时给出图标或文字，色块只是辅助。
 */
export type BadgeTone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info';

export interface BadgeProps {
  tone?: BadgeTone;
  /** 状态图标；不给则只有文字（文字本身也算非颜色承载） */
  icon?: IconName;
  /** 状态文字，必须给 */
  label: string;
  title?: string;
  class?: string;
}

export function Badge(props: BadgeProps) {
  const tone = () => props.tone ?? 'neutral';
  return (
    <span class={`badge badge--${tone()}${props.class ? ` ${props.class}` : ''}`} title={props.title}>
      <Show when={props.icon}>
        <Icon name={props.icon!} size="sm" />
      </Show>
      <span class="badge__text">{props.label}</span>
    </span>
  );
}
