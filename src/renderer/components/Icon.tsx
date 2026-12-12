import { ICONS, type IconName } from './icons';

/**
 * 图标：Lucide 线稿，尺寸跟字号走，颜色走 CSS 令牌（currentColor）。
 *
 * 约定：
 *   1. 绝不用 emoji 当图标（emoji 是「像 demo」的最强信号）；
 *   2. 尺寸用 em 表达，跟随所在行的字号，不出现裸 px；
 *   3. 状态语义不得只靠颜色承载 —— 图标旁边永远配文字。
 */
export interface IconProps {
  /** 图标名，取自 assets/icons/ 与自动生成的 icons.ts */
  name: IconName;
  /** 尺寸档：sm 随 --text-xs、md 随 --text-base、lg 随 --text-lg */
  size?: 'sm' | 'md' | 'lg';
  /** 无障碍名称；不给则视为装饰性图标（aria-hidden） */
  title?: string;
  class?: string;
}

export function Icon(props: IconProps) {
  const size = () => props.size ?? 'md';
  return (
    <svg
      class={`icon icon--${size()}${props.class ? ` ${props.class}` : ''}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      role={props.title ? 'img' : undefined}
      aria-hidden={props.title ? undefined : 'true'}
      innerHTML={ICONS[props.name] ?? ''}
    />
  );
}
