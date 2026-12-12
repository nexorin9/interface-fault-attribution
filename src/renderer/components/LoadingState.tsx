import { For } from 'solid-js';
import type { IconName } from './icons';

/**
 * 加载态：骨架屏 + 一句在做什么。
 *
 * ── 三态里的第一态 ────────────────────────────────────────────────────────
 *
 * 加载态的判据是「**数据还没到**」，不是「数据是空的」。这两件事的界面
 * 完全不同：加载中给骨架（让人知道马上就有），空态给说明与下一步动作
 * （让人知道现在没有、怎么才能有）。搞混就成了骗人的界面。
 *
 * ── 为什么骨架是静态的 ────────────────────────────────────────────────────
 *
 * 骨架屏常见做法是加一段循环的高光动画。本项目**不做**：
 * 循环动画是最典型的「动效超过三处」来源，且在 prefers-reduced-motion 下
 * 要额外降级。静态骨架（浅灰条 + 进度文案）已经足够传达「在读」，
 * 真正在动的是按钮里的转圈（--dur-4）与 Toast 进场（--dur-3）。
 */
export interface LoadingStateProps {
  /** 一句在做什么（写清读的是什么，不要写「加载中」） */
  label: string;
  /** 骨架条数；默认 3 根，按内容区常见行数给 */
  bars?: number;
  /** 紧凑排版：嵌在侧栏、面板条等窄容器里用 */
  compact?: boolean;
  /** 无障碍朗读文案；不给则用 label */
  announcement?: string;
  class?: string;
}

/** 骨架条的宽度档位：交替长短，看起来像有内容的行，不像一堵墙。 */
const BAR_PATTERN = ['skeleton__bar--mid', 'skeleton__bar--short', 'skeleton__bar--mid'] as const;

export function LoadingState(props: LoadingStateProps) {
  const bars = () => Math.max(1, props.bars ?? 3);
  return (
    <div
      class={`state state--loading${props.compact ? ' state--compact' : ''}${
        props.class ? ` ${props.class}` : ''
      }`}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div class="state__skeleton" aria-hidden="true">
        <For each={Array.from({ length: bars() })}>
          {(_, index) => (
            <div class={`skeleton__bar ${BAR_PATTERN[index() % BAR_PATTERN.length] ?? 'skeleton__bar--mid'}`} />
          )}
        </For>
      </div>
      <p class="state__hint">{props.label}</p>
      <span class="sr-only">{props.announcement ?? props.label}</span>
    </div>
  );
}

/** 加载态里可选的图标（供调用方在窄容器里省一行文案）。 */
export const LOADING_ICON: IconName = 'loader-circle';
