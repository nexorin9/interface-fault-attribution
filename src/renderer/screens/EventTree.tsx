import { For, Show, createMemo } from 'solid-js';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { LoadingState } from '../components/LoadingState';
import {
  EVENT_STATE_LABELS,
  countEventsByState,
  countPendingEvents,
  filterEventNodes,
  listInterfaces,
  type EventNodeView,
  type EventState,
  type EventStateFilter,
} from '../impact-view';
import { EMPTY_LABEL, LOADING_LABEL } from '../state-feedback';

/**
 * 左侧事件树：失败事件按**时间倒序**。
 *
 * ── 为什么孤儿与歧义必须显式标出来 ──────────────────────────────────────
 *
 * 孤儿（找不到业务单号）与歧义（抽到互不相容的多个单号）**不进影响面结论**，
 * 只进「待人工」。但值班工程师必须一眼看出它们跟已定位的区别 ——
 * 界面上不能让它们看起来跟「已定位」一样，否则会误以为这事有人管了。
 *
 * ── 过滤 ────────────────────────────────────────────────────────────────
 *
 * 两个维度：**状态**（全部 / 已定位 / 孤儿 / 歧义 / 降级 / 待人工总集）与**接口**。
 * 角标带条数 —— 「孤儿 3」比「孤儿」有用得多：它告诉人今晚要处理几件。
 *
 * 排序与过滤逻辑都在 `impact-view.ts` 的纯函数里（可单测），
 * 本组件只负责摆。
 */
export interface EventTreeProps {
  /** 全部事件（已按时间倒序） */
  events: EventNodeView[];
  /** 当前选中的事件 */
  selectedId?: string;
  /** 点一条事件 */
  onSelect?: (event: EventNodeView) => void;
  /** 状态过滤 */
  stateFilter: EventStateFilter;
  /** 改状态过滤 */
  onStateFilterChange?: (next: EventStateFilter) => void;
  /** 接口过滤（空串 = 全部接口） */
  interfaceFilter: string;
  /** 改接口过滤 */
  onInterfaceFilterChange?: (next: string) => void;
  /** 清空全部过滤 */
  onResetFilters?: () => void;
  /** 正在取数：显示加载骨架，不显示「暂无日志」的空态 */
  loading?: boolean;
}

/** 状态 → 徽标色调。 */
const STATE_TONE: Record<EventState, 'primary' | 'warning' | 'info'> = {
  located: 'primary',
  orphan: 'warning',
  ambiguous: 'warning',
  degraded: 'info',
};

/** 侧栏只有 240px，时间只留时分秒，完整时间戳放 title 里。 */
function shortTime(full: string): string {
  return full.length >= 19 ? full.slice(11, 19) : full;
}

/** 过滤条上的状态选项（顺序固定：先看全部，再看异常，最后是「待人工」总集）。 */
const STATE_OPTIONS: Array<{ key: EventStateFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'located', label: '已定位' },
  { key: 'orphan', label: '孤儿' },
  { key: 'ambiguous', label: '歧义' },
  { key: 'degraded', label: '降级' },
  { key: 'pending', label: '待人工' },
];

export function EventTree(props: EventTreeProps) {
  const counts = createMemo(() => countEventsByState(props.events));
  const interfaces = createMemo(() => listInterfaces(props.events));
  const visible = createMemo(() =>
    filterEventNodes(props.events, {
      state: props.stateFilter,
      interfaceCode: props.interfaceFilter,
    }),
  );
  const filtered = createMemo(
    () => props.stateFilter !== 'all' || props.interfaceFilter.trim() !== '',
  );

  return (
    <section class="zone app__tree" aria-label="失败事件">
      <div class="zone__head">
        <Icon name="list-tree" size="md" />
        <h2 class="zone__title">失败事件</h2>
        <div class="zone__head-spacer" />
        <span class="zone__hint tabular">{props.events.length} 条</span>
      </div>

      <div class="tree__filters">
        <div class="tree__chips" role="group" aria-label="按状态筛选">
          <For each={STATE_OPTIONS}>
            {(option) => {
              const count = () => {
                if (option.key === 'all') return props.events.length;
                if (option.key === 'pending') return countPendingEvents(props.events);
                return counts()[option.key as EventState];
              };
              return (
                <button
                  type="button"
                  class={`chip${props.stateFilter === option.key ? ' is-active' : ''}`}
                  aria-pressed={props.stateFilter === option.key ? 'true' : 'false'}
                  onClick={() => props.onStateFilterChange?.(option.key)}
                >
                  <span>{option.label}</span>
                  <span class="tabular chip__count">{count()}</span>
                </button>
              );
            }}
          </For>
        </div>

        <label class="tree__select">
          <span class="tree__select-label">接口</span>
          <select
            class="select"
            value={props.interfaceFilter}
            onChange={(e) => props.onInterfaceFilterChange?.(e.currentTarget.value)}
          >
            <option value="">全部接口（{props.events.length}）</option>
            <For each={interfaces()}>
              {(item) => (
                <option value={item.code}>
                  {item.code}（{item.count}）
                </option>
              )}
            </For>
          </select>
        </label>
      </div>

      <div class="zone__body">
        <Show
          when={!props.loading}
          fallback={<LoadingState compact label={LOADING_LABEL.events} bars={4} />}
        >
          <Show
            when={visible().length > 0}
            fallback={
              <EmptyState
                compact
                icon="inbox"
                title={filtered() ? EMPTY_LABEL.noMatch : EMPTY_LABEL.noLogs}
                description={
                  filtered()
                    ? '当前过滤条件下没有事件，换个状态或接口再看看。'
                    : '网关失败日志还没进投递目录，确认 CF_GW_LOG_DIR 指向的目录里已有 .log 文件。'
                }
                action={
                  <Show
                    when={filtered()}
                    fallback={
                      <Button size="sm" variant="secondary" icon="folder-open" onClick={() => undefined}>
                        检查投递目录
                      </Button>
                    }
                  >
                    <Button size="sm" variant="secondary" icon="x" onClick={() => props.onResetFilters?.()}>
                      清除筛选
                    </Button>
                  </Show>
                }
              />
            }
          >
          <ul class="tree__list">
            <For each={visible()}>
              {(event) => (
                <li
                  class={`tree__item${event.id === props.selectedId ? ' is-selected' : ''}`}
                  onClick={() => props.onSelect?.(event)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      props.onSelect?.(event);
                    }
                  }}
                  tabindex={0}
                  aria-current={event.id === props.selectedId ? 'true' : undefined}
                >
                  <Badge
                    tone={STATE_TONE[event.state]}
                    label={EVENT_STATE_LABELS[event.state]}
                    title={event.state === 'located' ? '已定位到业务单号' : '不产出影响面结论，转人工'}
                  />
                  <span class="tree__item-main">
                    <span class="tree__item-title" title={`${event.interfaceCode} · ${event.errorCode || '未知错误码'}`}>
                      {event.interfaceCode} · {event.errorCode || '未知错误码'}
                    </span>
                    <span class="tree__item-sub" title={event.businessKey ?? '未归属业务单号'}>
                      {event.businessKey ?? '未归属业务单号'}
                    </span>
                  </span>
                  <span class="tree__item-time" title={event.occurredAt}>
                    {shortTime(event.occurredAt)}
                  </span>
                </li>
              )}
            </For>
          </ul>
          </Show>
        </Show>
      </div>
    </section>
  );
}
