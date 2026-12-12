import type { BrowserWindow } from 'electron';
import { resolveCloseAction } from './tray-core.ts';

/**
 * 窗口关闭语义：**关窗口不等于退出**。
 *
 * ── 为什么 ──────────────────────────────────────────────────────────────
 *
 * 本产品的形态是「桌面常驻小工具」：程序挂在后台盯投递目录，
 * 夜间批量失败就是在窗口关着的时候被接住的。
 * 所以「点右上角 ×」只该把窗口收起来，监听照跑；
 * 真正退出只有一条路 —— 托盘菜单里的「退出」。
 *
 * 若没有托盘（图标缺失，退回模式），关窗口就直接退出 ——
 * 否则会变成「窗口关了、进程还在、用户找不到它」的僵尸进程。
 * 这个分支由 `resolveCloseAction` 统一裁决，不散落在事件处理里。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕 · 任务 39）────────────────
 *
 * 参考实现：`github_ref/macro/crates/coding_agent_worker/src/runtime.rs`
 * 文件头 L1-5 —— 源产品的 daemon 是**常驻**的：它与后端服务保持一条持久连接，
 * 「One connection carries every session」；窗口/会话结束不影响它继续跑。
 *
 * 融合后：桌面程序是同一个角色 —— 窗口收起来，常驻的那一段（投递目录 watcher）
 * 照跑不误；真正结束只走托盘菜单的「退出」这一条路。
 */

/** 装窗口关闭语义时的参数。 */
export interface ResidencyOptions {
  /** 是否正在退出（托盘「退出」触发时置 true）。 */
  isQuitting: () => boolean;
  /** 窗口被收起来之后的回调（清角标、刷新状态条）。 */
  onHidden?: (() => void) | undefined;
}

/**
 * 给窗口装上「关窗口 ⇒ 退到托盘」的语义。
 *
 * @param window 主窗口
 * @param options 参数
 */
export function installCloseToTray(window: BrowserWindow, options: ResidencyOptions): void {
  window.on('close', (event) => {
    const action = resolveCloseAction(process.platform, options.isQuitting());
    if (action !== 'hide-to-tray') return;
    event.preventDefault();
    window.hide();
    options.onHidden?.();
  });
}
