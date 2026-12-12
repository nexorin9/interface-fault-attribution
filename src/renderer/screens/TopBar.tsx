import { For, Show } from 'solid-js';
import { Badge } from '../components/Badge';
import { Icon } from '../components/Icon';
import type { SourceHealthView } from '../view-models';

/**
 * 顶部状态条：一行看清「日志目录在哪、三个源通没通、手上这份数据是什么时候的」。
 *
 * 值班工程师的第一反应是「是不是源挂了」——所以源可用性放在最显眼的位置，
 * 不可用时给原因，不是一个灰点。
 *
 * ── 三档状态，不含糊 ────────────────────────────────────────────────────
 *
 * | 源状态 | 显示 | 含义 |
 * |---|---|---|
 * | `ready` | 已接入 | 本机已就绪（投递目录在、连接通着） |
 * | `configured` | 已配置 | 凭据位配了，**本轮没探活** —— 不谎称已接入 |
 * | `unavailable` | 原因 | 没配或探活失败，原因写清是哪一项 |
 *
 * 手上这份数据的出处（台账 / 快照）与生成时刻也放进来：
 * 快照比台账旧是常事，不标出来就会有人拿旧数据派单。
 */
export interface TopBarProps {
  sources: SourceHealthView[];
  /** 最近一次归因时间 */
  lastAttributionAt?: string;
  /** 待人工条目数 */
  pendingCount: number;
  /** 界面这次的数据走的是哪条通道 */
  channel?: 'ipc' | 'snapshot' | undefined;
  /** 数据生成时刻 */
  generatedAt?: string | undefined;
}

/** 源状态 → 文案（色调由图标与文字共同承载，不只靠颜色）。 */
function sourceLabel(source: SourceHealthView): string {
  if (source.state === 'ready') return '已接入';
  if (source.state === 'configured') return '已配置';
  return source.reason ?? '未接入';
}

export function TopBar(props: TopBarProps) {
  return (
    <header class="app__topbar">
      <div class="app__brand">
        <span class="app__brand-name">接口故障归因</span>
        <span class="app__brand-sub">信息科 · 接口集成岗</span>
      </div>

      <div class="statusbar">
        <For each={props.sources}>
          {(source) => (
            <span class="statusbar__item">
              <Icon
                name={source.available ? 'circle-check' : 'circle-slash'}
                size="sm"
                class={source.available ? 'statusbar__icon--ok' : 'statusbar__icon--down'}
              />
              <span>{source.label}</span>
              <span class="statusbar__value" title={source.reason}>
                {sourceLabel(source)}
              </span>
            </span>
          )}
        </For>
      </div>

      <div class="app__topbar-spacer" />

      <div class="app__topbar-meta">
        <Show when={props.channel}>
          {(channel) => (
            <span class="statusbar__item" title="本次界面数据的出处">
              <Icon name="server" size="sm" />
              <span>数据来源</span>
              <span class="statusbar__value">
                {channel() === 'ipc' ? '本机台账' : '归因快照'}
                {props.generatedAt
                  ? ` · ${props.generatedAt.slice(0, 19).replace('T', ' ')}`
                  : ''}
              </span>
            </span>
          )}
        </Show>
        <Show when={props.pendingCount > 0}>
          <Badge tone="warning" icon="clock" label={`待人工 ${props.pendingCount}`} />
        </Show>
        <span class="statusbar__item">
          <Icon name="clock" size="sm" />
          <span>最近归因</span>
          <span class="statusbar__value">{props.lastAttributionAt ?? '尚无'}</span>
        </span>
      </div>
    </header>
  );
}
