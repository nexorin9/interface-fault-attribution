import type { ImpactDatasetSource } from '../core/impact-dataset.ts';
import {
  describeQueue,
  WATCHER_STATE_LABEL,
  type RuntimeStatus,
  type WatcherState,
} from '../core/runtime-status.ts';
import type { IconName } from './components/icons.ts';

/**
 * 底部状态条的视图模型（纯函数）。
 *
 * ── 这条状态条回答什么 ──────────────────────────────────────────────────
 *
 * 顶栏回答「手上这份数据是什么」，底部状态条回答「**后台还在干什么**」：
 *
 * | 段 | 回答的问题 |
 * |---|---|
 * | 常驻 | 程序是托盘常驻还是只是个窗口？ |
 * | 投递目录 | 还在盯哪个目录？听着没有？ |
 * | 队列 | 有没有东西排着没处理？ |
 * | 数据源 | 三个源现在通没通？ |
 * | 最近归因 | 上一次自动归因是什么时候？ |
 *
 * ── 口径纪律 ────────────────────────────────────────────────────────────
 *
 * 1. **只说看得见的事实**：没探活过的源写「已配置」，不写「已接入」。
 * 2. **状态不靠颜色单打独斗**：每段都带图标 + 文字，颜色只是辅助。
 * 3. **取不到就写取不到**：运行态不可用时明说「运行态不可用」，
 *    不拿旧值充数，也不让状态条整条消失（消失＝看不出后台死没死）。
 */

/** 状态段。 */
export interface StatusSegment {
  /** 段的语义 ID（用于测试与样式定位）。 */
  key: string;
  /** 段名（短）。 */
  label: string;
  /** 段值。 */
  value: string;
  /** 色调（只是辅助，图标与文字才是承载）。 */
  tone: 'neutral' | 'success' | 'warning' | 'danger' | 'info';
  /** 图标。 */
  icon: IconName;
  /** 悬浮说明（讲清原因）。 */
  title?: string;
}

/** 投递目录状态的色调。 */
export function watcherTone(state: WatcherState): StatusSegment['tone'] {
  if (state === 'listening') return 'success';
  if (state === 'error') return 'danger';
  if (state === 'unconfigured') return 'warning';
  return 'neutral';
}

/** 投递目录状态的图标。 */
export function watcherIcon(state: WatcherState): IconName {
  if (state === 'listening') return 'circle-check';
  if (state === 'error') return 'triangle-alert';
  if (state === 'unconfigured') return 'circle-slash';
  return 'circle-dot';
}

/**
 * 时刻格式化：`2026-12-10T07:36:58.305Z` ⇒ `2026-12-10 07:36:58`。
 *
 * 与顶栏同一口径（取 ISO 串前 19 位），两处不打架。
 */
export function formatMoment(iso: string | null | undefined): string {
  if (iso === null || iso === undefined || iso.trim() === '') return '尚无';
  return iso.slice(0, 19).replace('T', ' ');
}

/** 目录名（只给最后一段，完整路径放 title 里）。 */
export function directoryName(dir: string | null): string {
  if (dir === null || dir.trim() === '') return '未配置';
  const parts = dir.split(/[\\/]/).filter((item) => item !== '');
  return parts.length > 0 ? parts[parts.length - 1]! : dir;
}

/** 源状态 → 中文说法。 */
export function sourceStateText(source: ImpactDatasetSource): string {
  if (source.state === 'ready') return '已接入';
  if (source.state === 'configured') return '已配置';
  return source.reason ?? '未接入';
}

/**
 * 三个源的可用性摘要。
 *
 * @returns `3/3 就绪` 这样的摘要 + 每个源各自的说法（放 title 里）
 */
export function summarizeSources(sources: readonly ImpactDatasetSource[]): {
  summary: string;
  detail: string;
  tone: StatusSegment['tone'];
} {
  if (sources.length === 0) {
    return { summary: '未探测', detail: '没有取到源状态', tone: 'neutral' };
  }
  const ready = sources.filter((source) => source.state === 'ready').length;
  const unavailable = sources.filter((source) => source.state === 'unavailable').length;
  const detail = sources
    .map((source) => `${source.label} ${sourceStateText(source)}`)
    .join(' · ');
  const tone: StatusSegment['tone'] =
    unavailable > 0 ? 'warning' : ready === sources.length ? 'success' : 'info';
  return { summary: `${ready}/${sources.length} 就绪`, detail, tone };
}

/** 构造状态条的参数。 */
export interface StatusViewOptions {
  /** 运行态快照；取不到时给 undefined。 */
  status?: RuntimeStatus | undefined;
  /** 取数失败时的原因（写进第一段，别让人对着一根空条猜）。 */
  error?: string | undefined;
  /** 台账里的最近归因时刻（运行态没有时兜底）。 */
  lastAttributionAt?: string | undefined;
}

/**
 * 把运行态摊成一组状态段。
 *
 * @param options 参数
 */
export function toStatusSegments(options: StatusViewOptions = {}): StatusSegment[] {
  const status = options.status;

  // 运行态取不到：明说取不到，并给出可执行的下一步。
  if (!status) {
    return [
      {
        key: 'runtime',
        label: '运行态',
        value: '不可用',
        tone: options.error === undefined ? 'neutral' : 'warning',
        icon: options.error === undefined ? 'circle-dot' : 'triangle-alert',
        title:
          options.error ??
          '桌面程序未提供运行态通道（当前是快照查看模式，后台监听状态不可见）。',
      },
    ];
  }

  const segments: StatusSegment[] = [];

  segments.push({
    key: 'resident',
    label: '常驻',
    value: status.resident ? '托盘常驻中' : '窗口模式',
    tone: status.resident ? 'success' : 'neutral',
    icon: 'activity',
    title: status.resident
      ? '关闭窗口不退出：程序在托盘继续监听投递目录'
      : '未常驻：关闭窗口即退出（托盘不可用时的退回模式）',
  });

  segments.push({
    key: 'watcher',
    label: '投递目录',
    value: `${directoryName(status.watcher.dir)} · ${WATCHER_STATE_LABEL[status.watcher.state]}`,
    tone: watcherTone(status.watcher.state),
    icon: watcherIcon(status.watcher.state),
    title:
      status.watcher.dir ??
      status.watcher.last_error ??
      '未配置 CF_GW_LOG_DIR，程序没有在监听投递目录',
  });

  segments.push({
    key: 'queue',
    label: '队列',
    value: describeQueue(status.queue),
    tone: status.queue.dropped > 0 ? 'danger' : status.queue.pending > 0 ? 'info' : 'neutral',
    icon: 'inbox',
    title:
      status.queue.dropped > 0
        ? `队列丢弃 ${status.queue.dropped} 条（契约上应为 0）`
        : '待处理条数 = 正在归因的记录 + 溢出落盘待捞的记录',
  });

  const sources = summarizeSources(status.sources);
  segments.push({
    key: 'sources',
    label: '数据源',
    value: sources.summary,
    tone: sources.tone,
    icon: 'server',
    title: sources.detail,
  });

  segments.push({
    key: 'last-attribution',
    label: '最近归因',
    value: formatMoment(status.last_attribution_at ?? options.lastAttributionAt),
    tone: 'neutral',
    icon: 'clock',
    title: '最近一次自动归因完成的时刻',
  });

  return segments;
}
