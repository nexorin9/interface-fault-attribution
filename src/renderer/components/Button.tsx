import { Show, splitProps, type JSX } from 'solid-js';
import { Icon } from './Icon';
import type { IconName } from './icons';

/**
 * 按钮：七态齐备（默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载 / 空态不适用）。
 *
 * 硬约束（uis/UI_BASELINE.md §五）：
 *   1. 高度三档 32 / 36 / 44，圆角走 --radius-md；
 *   2. 主按钮每屏最多一个 —— 由调用方保证，这里只提供 primary 变体；
 *   3. 按下时位移 1px 并收紧阴影（--dur-1）；
 *   4. 焦点可见由全局 :focus-visible 规则负责，禁止 outline:none。
 */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 加载态：按钮不可点，但保留原有宽度，避免布局跳动 */
  loading?: boolean;
  disabled?: boolean;
  /** 图标名；iconPosition 决定在文字前还是后 */
  icon?: IconName;
  iconPosition?: 'leading' | 'trailing';
  /** 无障碍名称；图标按钮必须给 */
  title?: string;
  type?: 'button' | 'submit';
  class?: string;
  children?: JSX.Element;
  onClick?: (e: MouseEvent) => void;
}

export function Button(props: ButtonProps) {
  const [local, rest] = splitProps(props, [
    'variant',
    'size',
    'loading',
    'disabled',
    'icon',
    'iconPosition',
    'title',
    'type',
    'class',
    'children',
    'onClick',
  ]);
  const variant = () => local.variant ?? 'secondary';
  const size = () => local.size ?? 'md';
  const blocked = () => Boolean(local.disabled) || Boolean(local.loading);

  return (
    <button
      type={local.type ?? 'button'}
      class={`btn btn--${variant()} btn--${size()}${local.class ? ` ${local.class}` : ''}`}
      disabled={blocked()}
      aria-busy={local.loading ? 'true' : undefined}
      aria-label={local.title}
      title={local.title}
      onClick={(e) => {
        if (blocked()) return;
        local.onClick?.(e);
      }}
      {...rest}
    >
      <Show when={local.loading}>
        <span class="btn__spinner" aria-hidden="true" />
      </Show>
      <Show when={!local.loading && local.icon && local.iconPosition !== 'trailing'}>
        <Icon name={local.icon!} size={size() === 'lg' ? 'lg' : 'md'} />
      </Show>
      <Show when={local.children}>
        <span class="btn__label">{local.children}</span>
      </Show>
      <Show when={!local.loading && local.icon && local.iconPosition === 'trailing'}>
        <Icon name={local.icon!} size={size() === 'lg' ? 'lg' : 'md'} />
      </Show>
    </button>
  );
}
