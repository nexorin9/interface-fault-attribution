import { app, BrowserWindow, shell } from 'electron';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { registerIpcHandlers } from './ipc';
import { installCloseToTray } from './residency';
import { assertStartupConfig } from './config';
import { DesktopRuntime } from './desktop-runtime';
import { createLogger, fileSink, stderrSink } from './logging';
import { CONFIG_ENV_VARS } from './config';
import { RuntimeStatusProvider } from './runtime-status';
import { TrayIconError, createTray } from './tray';
import type { TrayHandle } from './tray';
import type { TrayActionId } from './tray-core';

/**
 * Electron 主进程：开窗、装渲染层、**托盘常驻**。
 *
 * ── 形态说明 ────────────────────────────────────────────────────────────
 *
 * 本产品的形态是「桌面常驻小工具」：**窗口不是唯一形态**。
 * 值班工程师把窗口一关，程序并不退出 —— 它退到托盘继续盯投递目录，
 * 夜间批量失败就是在这个状态下被接住的。
 *
 * 主进程这条链路上有五件事：
 *
 * ```
 *   ① 单实例 + 开窗 + 外链走系统浏览器
 *   ② 托盘常驻：角标（新事件数）+ 快捷菜单（打开 / 待人工 / 立即归因 / 退出）
 *   ③ 关窗口 ⇒ 退到托盘（不退出）；托盘「退出」才真退出
 *   ④ 投递目录 watcher：事件驱动排归因队列（与 CLI 同一条主路径）
 *   ⑤ 运行态快照：托盘角标与底部状态条取**同一份**数据
 * ```
 *
 * ④⑤ 的实现分别在 `src/main/desktop-runtime.ts` 与 `src/main/runtime-status.ts`；
 * 托盘的**逻辑**（菜单怎么排、角标怎么累、关窗口退不退）在 `src/main/tray-core.ts`，
 * 那里不 import electron，所以能被单测直接盯住。
 */

const isDev = !app.isPackaged;

/**
 * 启动即校验凭据位（**严格档**）。
 *
 * 缺任一必填位 ⇒ 写明变量名并以退出码 2 退出：常驻程序带着缺失的凭据位启动，
 * 等于「看着在干活、其实没在干活」——宁可当场停，也不让人误以为系统在看着。
 *
 * 校验通过后，运行期参数（投递目录 / 台账路径 / 超时 …）只从这一份取，
 * 各模块不再各读各的环境变量，避免同一个值在两处口径不一致。
 */
const startupConfig = assertStartupConfig();

/** 主窗口（关掉后仍然持有引用 —— 托盘「打开主窗」要把它唤回来）。 */
let mainWindow: BrowserWindow | null = null;

/** 是否正在退出（托盘「退出」触发后为 true，此后关窗口就真退）。 */
let quitting = false;

/** 运行态提供器：托盘角标与底部状态条共用这一份。 */
const provider = new RuntimeStatusProvider();

/**
 * 结构化运行日志（任务 42）。
 *
 * - `CF_LOG_FILE` 配了就同时落一份 JSON Lines 到文件（给日志采集器收）；
 * - 无论落不落文件，stderr 上都有一份（值班工程师现场看得见）。
 *
 * 写日志这一层**只写不读**：日志坏了不该把程序带崩，所以文件出口异常不抛。
 */
const logFile = (process.env[CONFIG_ENV_VARS.LOG_FILE] ?? '').trim();
const logger = createLogger({
  sink:
    logFile === ''
      ? stderrSink()
      : (line) => {
          stderrSink()(line);
          try {
            fileSink(logFile)(line);
          } catch {
            // 落盘失败不拖垮程序：stderr 上那份还在。
          }
        },
  level: 'info',
  module: 'app',
});
logger.log({
  level: 'info',
  module: 'app',
  event: 'startup.config_validated',
  fields: {
    log_file: logFile === '' ? null : logFile,
    platform: process.platform,
    node: process.versions.node,
  },
});

/** 托盘句柄；托盘建不起来时为 null（此时关窗口即退出）。 */
let tray: TrayHandle | null = null;

/** 后台常驻运行时（投递目录 watcher）。 */
let runtime: DesktopRuntime | null = null;

/** 应用根目录（托盘图标与台账路径都从这里推）。 */
function appRoot(): string {
  try {
    return app.getAppPath();
  } catch {
    return process.cwd();
  }
}

/** 托盘图标路径。 */
function trayIconPath(): string {
  return resolve(appRoot(), 'assets/tray-icon.png');
}

/** 台账路径（与 IPC 侧同一口径；取启动时校验过的配置）。 */
function ledgerPath(): string {
  return resolve(appRoot(), startupConfig.ledger_path);
}

/** 把主窗唤到前面（托盘「打开主窗」）。 */
function showMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  // 窗口被看到 ⇒ 未读角标清零。
  provider.markSeen();
  tray?.refresh();
}

/** 托盘菜单动作分派。 */
async function onTrayAction(id: TrayActionId): Promise<void> {
  switch (id) {
    case 'open': {
      showMainWindow();
      break;
    }
    case 'pending': {
      showMainWindow();
      // 让渲染层切到「待人工」总集：托盘点完，界面上要看得出来自己在哪。
      mainWindow?.webContents.send('attribution:focus-pending');
      break;
    }
    case 'attribute': {
      // 立刻归因一遍投递目录，跑完通知渲染层重新取数。
      const count = await runtime?.scanNow();
      tray?.refresh();
      mainWindow?.webContents.send('attribution:refresh');
      if (count !== undefined && count > 0) {
        process.stdout.write(`[归因] 立即归因完成，新增失败记录 ${count} 条\n`);
      }
      break;
    }
    case 'quit': {
      quitting = true;
      app.quit();
      break;
    }
  }
}

/**
 * 定位预加载脚本的真实文件名。
 *
 * ── 为什么不能写死 `index.js` ────────────────────────────────────────────
 *
 * 构建工具输出的预加载文件名**跟着包类型走**：
 *
 * - `package.json` 里 `"type": "module"` ⇒ 输出 `index.mjs`；
 * - 没有 `"type": "module"` ⇒ 输出 `index.js`。
 *
 * 写死一个扩展名，另一种包类型下就会**静默地 preload 加载失败**：
 * Electron 不报错，渲染层只是拿不到 `window.attributionBridge`，
 * 于是退回快照通道 —— 界面上看是「读不到归因台账」，根因却在 preload 路径。
 * 这种错最难查，所以这里按实际存在的文件挑。
 *
 * @param dir 预加载目录
 * @returns 预加载脚本的绝对路径
 */
function resolvePreload(dir: string): string {
  for (const name of ['index.mjs', 'index.js', 'index.cjs']) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`找不到预加载脚本：${dir}（试过 index.mjs / index.js / index.cjs）`);
}

/** 建主窗口。 */
function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 720,
    show: false,
    // 窗口底色不在这里写死：主进程读不到 CSS 令牌，裸色值会破坏「令牌先行」。
    // 渲染层挂载后由 .app 的背景铺满整个视口。
    title: '接口故障归因系统',
    autoHideMenuBar: true,
    webPreferences: {
      preload: resolvePreload(join(__dirname, '../preload')),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  window.once('ready-to-show', () => window.show());

  // 外链一律交给系统浏览器，渲染层不做导航。
  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  const devServerUrl = process.env.ELECTRON_RENDERER_URL;
  if (isDev && devServerUrl) {
    void window.loadURL(devServerUrl);
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'));
  }

  // 关窗口 ⇒ 退到托盘，不退出（托盘不可用时除外，见 residency.ts）。
  installCloseToTray(window, {
    isQuitting: () => quitting,
    onHidden: () => {
      tray?.refresh();
    },
  });

  // 窗口被聚焦 ⇒ 未读角标清零（人已经看见了）。
  window.on('focus', () => {
    provider.markSeen();
    tray?.refresh();
  });

  window.on('closed', () => {
    mainWindow = null;
  });

  return window;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  void app.whenReady().then(() => {
    registerIpcHandlers({ provider });
    mainWindow = createWindow();

    // 托盘：图标缺失就退回到「关窗口即退出」模式，
    // 绝不留下一个「窗口关了、进程还在、用户找不到」的僵尸进程。
    try {
      tray = createTray({
        iconPath: trayIconPath(),
        getState: () => ({
          unseen_events: provider.getUnseenEvents(),
          pending_manual: provider.getPendingManual(),
          watcher_state: provider.getStatus().watcher.state,
        }),
        onAction: (id) => {
          void onTrayAction(id);
        },
      });
      provider.setResident(true);
    } catch (error) {
      const message =
        error instanceof TrayIconError
          ? error.message
          : `托盘不可用：${error instanceof Error ? error.message : String(error)}`;
      process.stderr.write(`[托盘] ${message}\n`);
      tray = null;
      provider.setResident(false);
    }

    // 后台常驻：盯投递目录（与 CLI `npm run watch:logs` 同一条主路径）。
    runtime = new DesktopRuntime({
      ledgerPath: ledgerPath(),
      dir: startupConfig.gateway_log_dir,
      provider,
      logger,
      onEvents: () => {
        tray?.refresh();
      },
      onWarn: (message) => {
        process.stderr.write(`[告警] ${message}\n`);
        tray?.refresh();
      },
    });
    void runtime.start().then(() => {
      tray?.refresh();
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow();
      }
    });
  });

  // 托盘常驻 ⇒ 窗口全关也不退出程序；真正退出走托盘「退出」。
  app.on('window-all-closed', () => {
    if (tray === null) {
      app.quit();
    }
  });

  app.on('before-quit', () => {
    quitting = true;
    tray?.destroy();
    void runtime?.stop();
  });
}
