/**
 * 剪贴板：复制定位串、复制排查提示都走这一处。
 *
 * ── 为什么单独抽出来 ──────────────────────────────────────────────────────
 *
 * 复制动作现在有两处要用：证据面板复制「文件:行号」、错态复制排查提示。
 * 以前复制函数住在 `EvidencePanel.tsx`（一个屏幕组件）里，
 * 错态组件要复制排查提示就得反过来 import 屏幕组件 —— 依赖方向是反的。
 * 抽到本文件后，组件层与屏幕层都只依赖它。
 *
 * ── 两条路径，失败就说失败 ────────────────────────────────────────────────
 *
 * 1. 标准 `navigator.clipboard.writeText`（Electron 渲染层与浏览器台架都可用）；
 * 2. 老式 `textarea + execCommand('copy')`（标准 API 不可用时的兜底）。
 *
 * 两条都不行就返回 `false` —— **界面必须如实说没复制上**，不能假装成功。
 */

/**
 * 复制文本到剪贴板。
 *
 * @param text 要复制的文本
 * @returns 是否复制成功
 */
export function copyToClipboard(text: string): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    if (nav?.clipboard?.writeText) {
      void nav.clipboard.writeText(text).catch(() => {
        /* 异步失败时再走一次老路径 */
        legacyCopy(text);
      });
      return true;
    }
  } catch {
    /* 落到老路径 */
  }
  return legacyCopy(text);
}

/**
 * 老式复制：临时 textarea + `execCommand('copy')`。
 *
 * @param text 要复制的文本
 */
function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'true');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/** 复制成功的提示停留时长（毫秒）。 */
export const COPY_FEEDBACK_MS = 2000;
