import { Menu, Tray, nativeImage } from 'electron';
import { existsSync } from 'node:fs';
import {
  buildTrayMenu,
  formatBadge,
  trayTooltip,
  type TrayActionId,
  type TrayState,
} from './tray-core.ts';

/**
 * 托盘（electron 外壳）：把 `tray-core.ts` 的纯逻辑落到系统托盘上。
 *
 * ── 这一层只做四件事 ────────────────────────────────────────────────────
 *
 * 1. 建托盘图标（32×32 模板图，`assets/tray-icon.png`）；
 * 2. 把纯函数给的菜单项铺成系统菜单；
 * 3. 把角标数写到菜单栏标题上（macOS / Windows 支持；Linux 不支持，
 *    那就只靠 tooltip 承载 —— 不假装每个平台都有角标）；
 * 4. 把点击按语义 ID 分派回主进程。
 *
 * 逻辑本身（菜单怎么排、角标怎么累、什么状态能点）在 `tray-core.ts`，
 * 那里不 import electron，所以能被单测直接盯住。
 */

/** 托盘图标缺失时抛出：托盘不可见 ⇒ 程序会变成「关不掉的僵尸进程」。 */
export class TrayIconError extends Error {
  constructor(public readonly iconPath: string) {
    super(
      `托盘图标不存在：${iconPath}。` +
        '请先跑 `npm run icons:tray` 生成图标；没有托盘时程序会退回到「关窗口即退出」模式。',
    );
    this.name = 'TrayIconError';
  }
}

/** 建托盘时的参数。 */
export interface TrayOptions {
  /** 托盘图标 PNG 绝对路径。 */
  iconPath: string;
  /** 读当前状态（角标数、待人工数、监听状态）。 */
  getState: () => TrayState;
  /** 菜单点击分派（按语义 ID，不按文案）。 */
  onAction: (id: TrayActionId) => void;
}

/** 托盘句柄。 */
export interface TrayHandle {
  /** 刷新角标、tooltip 与菜单。 */
  refresh(): void;
  /** 销毁托盘（退出前调用）。 */
  destroy(): void;
}

/**
 * 建托盘。
 *
 * @throws {TrayIconError} 图标文件不存在
 */
export function createTray(options: TrayOptions): TrayHandle {
  if (!existsSync(options.iconPath)) {
    throw new TrayIconError(options.iconPath);
  }

  const image = nativeImage.createFromPath(options.iconPath);
  if (image.isEmpty()) {
    throw new TrayIconError(options.iconPath);
  }
  // 模板图：只取 alpha，颜色交给系统菜单栏（浅色/深色菜单栏都看得清）。
  image.setTemplateImage(true);

  const tray = new Tray(image);

  const refresh = (): void => {
    const state = options.getState();
    tray.setToolTip(trayTooltip(state));
    const badge = formatBadge(state.unseen_events);
    // setTitle 在 macOS 上显示为菜单栏文字（角标），Windows 上是覆盖图标，
    // Linux 不支持 —— 不支持就不显示，不假装。
    if (process.platform === 'darwin' || process.platform === 'win32') {
      tray.setTitle(badge);
    }
    const menu = Menu.buildFromTemplate(
      buildTrayMenu(state).map((entry) => ({
        label: entry.detail ? `${entry.label}  ${entry.detail}` : entry.label,
        enabled: entry.enabled,
        click: () => options.onAction(entry.id),
      })),
    );
    tray.setContextMenu(menu);
  };

  refresh();

  // 左键点托盘 = 打开主窗（右键才出菜单，这是桌面软件的通行做法）。
  tray.on('click', () => options.onAction('open'));

  return {
    refresh,
    destroy: () => {
      tray.destroy();
    },
  };
}
