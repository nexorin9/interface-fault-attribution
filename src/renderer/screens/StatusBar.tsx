import { For, Show } from 'solid-js';
import type { RuntimeStatus } from '../../core/runtime-status.ts';
import { Icon } from '../components/Icon';
import { toStatusSegments } from '../status-view.ts';

/**
 * 底部运行态状态条：**后台还在干什么**。
 *
 * ── 为什么顶栏之外还要一条 ──────────────────────────────────────────────
 *
 * 本产品是桌面常驻小工具：窗口不是唯一形态，程序挂在后台盯投递目录。
 * 顶栏讲的是「手上这份数据是什么」，这条讲的是「后台还在干什么」：
 * 投递目录还在不在听、队列里有没有排着的、三个源通没通、上一次自动归因是什么时候。
 *
 * 没有它，值班工程师看到「清单里没有新事件」时分不清两种情况：
 * **没出事**，还是 **程序已经不在监听了**。这两种都长得一模一样。
 *
 * ── 诚实边界 ────────────────────────────────────────────────────────────
 *
 * - 运行态取不到（浏览器快照台架）时，这一条**明说「不可用」**，
 *   并说明当前是快照查看模式 —— 不拿旧值充数，也不整条隐藏。
 * - 每段都带图标 + 文字，颜色只是辅助（WCAG 1.4.1）。
 */
export interface StatusBarProps {
  /** 运行态快照（桌面主进程给）。 */
  status?: RuntimeStatus | undefined;
  /** 运行态取数失败的原因。 */
  error?: string | undefined;
  /** 台账里的最近归因时刻（运行态没有时兜底）。 */
  lastAttributionAt?: string | undefined;
}

export function StatusBar(props: StatusBarProps) {
  const segments = () =>
    toStatusSegments({
      status: props.status,
      error: props.error,
      lastAttributionAt: props.lastAttributionAt,
    });

  return (
    <footer class="runtimebar" aria-label="运行状态">
      <For each={segments()}>
        {(segment) => (
          <span class={`runtimebar__item runtimebar__item--${segment.tone}`} title={segment.title}>
            <Icon name={segment.icon} size="sm" />
            <span class="runtimebar__label">{segment.label}</span>
            <span class="runtimebar__value">{segment.value}</span>
          </span>
        )}
      </For>
      <div class="runtimebar__spacer" />
      <Show when={props.error !== undefined && props.error !== ''}>
        {/* 失败原因直接摆出来（截断 + title 给全文）：
            「不可用」三个字不解决问题，「为什么不可用」才解决问题。 */}
        <span class="runtimebar__item runtimebar__item--warning runtimebar__item--note" title={props.error}>
          <Icon name="triangle-alert" size="sm" />
          <span class="runtimebar__note">{props.error}</span>
        </span>
      </Show>
    </footer>
  );
}
