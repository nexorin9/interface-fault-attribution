import type { WatcherState } from '../core/runtime-status.ts';

/**
 * 托盘逻辑（**不 import electron**）：菜单项、角标、tooltip、关闭语义。
 *
 * ── 为什么把托盘拆成「纯逻辑 + electron 外壳」两层 ──────────────────────
 *
 * 托盘是本产品**形态的承重墙**：产品形态锁定为「桌面常驻小工具」，
 * 窗口不是唯一形态。若这层逻辑只能靠肉眼验，就等于形态没被守住。
 * 所以菜单项怎么排、角标怎么累、关了窗口要不要退出，全放纯函数里，
 * 在 node 里能直接测；`src/main/tray.ts` 只剩「把纯函数的结论落到 electron 上」。
 */

/** 托盘菜单项的语义 ID。 */
export type TrayActionId = 'open' | 'pending' | 'attribute' | 'quit';

/** 一个托盘菜单项。 */
export interface TrayMenuEntry {
  /** 语义 ID（点击时按 ID 分派，不按文案）。 */
  id: TrayActionId;
  /** 菜单文案。 */
  label: string;
  /** 右侧附注（角标数等）；不给则不显示。 */
  detail?: string;
  /** 是否可点。 */
  enabled: boolean;
}

/** 托盘当前状态。 */
export interface TrayState {
  /** 用户还没看过的新失败事件数（角标）。 */
  unseen_events: number;
  /** 待人工条数。 */
  pending_manual: number;
  /** 投递目录监听状态。 */
  watcher_state: WatcherState;
}

/** 角标上限：超过就显示 `99+`，免得菜单栏被数字撑开。 */
export const TRAY_BADGE_LIMIT = 99;

/**
 * 角标数字的显示形态。
 *
 * 例：`0` ⇒ 空串（不显示角标）；`3` ⇒ `'3'`；`120` ⇒ `'99+'`。
 */
export function formatBadge(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  if (count > TRAY_BADGE_LIMIT) return `${TRAY_BADGE_LIMIT}+`;
  return String(Math.floor(count));
}

/**
 * 角标累加。
 *
 * 只增不减：**用户没看过就不清零**（清零由 `markSeen()` 在窗口被打开时做）。
 */
export function nextUnseenCount(current: number, incoming: number): number {
  const base = Number.isFinite(current) && current > 0 ? Math.floor(current) : 0;
  const add = Number.isFinite(incoming) && incoming > 0 ? Math.floor(incoming) : 0;
  return base + add;
}

/**
 * 托盘 tooltip 文案。
 *
 * 一句话说清三件事：程序在干什么、积压多少、新事件多少。
 */
export function trayTooltip(state: TrayState): string {
  const parts = ['接口故障归因'];
  if (state.pending_manual > 0) parts.push(`待人工 ${state.pending_manual} 条`);
  if (state.unseen_events > 0) parts.push(`新事件 ${state.unseen_events} 条`);
  if (state.watcher_state === 'unconfigured') parts.push('未配置投递目录');
  else if (state.watcher_state === 'error') parts.push('监听异常');
  return parts.join(' · ');
}

/**
 * 托盘菜单项。
 *
 * 四项，顺序按「值班工程师在这个时刻会做什么」排：
 * 打开主窗 → 看待人工 → 立刻归因 → 退出。
 *
 * - 「查看待人工」永远可点：待人工 0 条时点进去看到的是空态，
 *   这比把它置灰、让人猜「是不是坏了」好。
 * - 「立即归因」只在投递目录已配置时可点：没目录就没得归因。
 */
export function buildTrayMenu(state: TrayState): TrayMenuEntry[] {
  return [
    {
      id: 'open',
      label: '打开主窗',
      enabled: true,
    },
    {
      id: 'pending',
      label: '查看待人工',
      detail: state.pending_manual > 0 ? `${state.pending_manual} 条` : '0 条',
      enabled: true,
    },
    {
      id: 'attribute',
      label: '立即归因',
      detail: state.watcher_state === 'unconfigured' ? '未配置投递目录' : undefined,
      enabled: state.watcher_state !== 'unconfigured',
    },
    {
      id: 'quit',
      label: '退出',
      enabled: true,
    },
  ];
}

/**
 * 关窗口时该怎么办。
 *
 * 产品形态是「桌面常驻小工具」：关窗口**不退出**，程序退到托盘继续盯投递目录
 * —— 夜间批量失败就是在这个状态下被接住的。
 * 真正退出只有一条路：托盘菜单里的「退出」。
 *
 * @param platform `process.platform`
 */
export function shouldHideToTray(platform: string): boolean {
  return platform === 'darwin' || platform === 'win32' || platform === 'linux';
}

/** 关窗口动作的取值。 */
export type CloseAction = 'hide-to-tray' | 'quit';

/**
 * 关窗口时的动作。
 *
 * @param platform `process.platform`
 * @param quitting 是否正在退出（托盘「退出」触发时为 true）
 */
export function resolveCloseAction(platform: string, quitting: boolean): CloseAction {
  if (quitting) return 'quit';
  return shouldHideToTray(platform) ? 'hide-to-tray' : 'quit';
}
