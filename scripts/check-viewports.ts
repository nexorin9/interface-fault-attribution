#!/usr/bin/env node
/**
 * 四视口「不塌」机检：1440 / 1024 / 768 / 390。
 *
 * ── 为什么要有这个脚本 ──────────────────────────────────────────────────
 *
 * 「四视口不塌」如果只靠肉眼看截图，早晚会漏：
 * 某个 chip 多一个字、某个面板宽了 8px，窄屏就横向溢出了，
 * 而截图看着「还行」—— 溢出部分被裁在画面外，肉眼只当是「没显示全」。
 *
 * 所以这里用 Chrome DevTools 协议**量**：把真实构建产物在四个宽度下打开，
 * 量出
 *
 * - 页面有没有横向溢出（`scrollWidth - clientWidth`）；
 * - 事件树 / 清单 / 右侧栏 / 证据面板 / 结论单 / 确认面板 / 状态条
 *   各自的矩形有没有超出视口、有没有互相重叠；
 * - 状态条在不在（在 = 任务 39 的运行态条真的挂上了）。
 *
 * 量出来的数字写进控制台，**不合格就非零退出** ——
 * CI 里能挡，人在本地跑也能立刻知道哪儿塌了。
 *
 * 用法：npm run build && npm run check:viewports
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome, startStaticServer } from './lib/static-server.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '..');
const rendererDir = join(root, 'out', 'renderer');

/** 四档视口（与截图脚本一致）。 */
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
];

/** 页内量测脚本：返回可核对的几何数字。 */
const AUDIT_SCRIPT = `(() => {
  const doc = document.documentElement;
  const vw = doc.clientWidth;
  const vh = doc.clientHeight;
  const rectOf = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const regions = {
    tree: rectOf('.app__tree'),
    content: rectOf('.app__content'),
    rail: rectOf('.app__rail'),
    evidence: rectOf('.app__rail__evidence'),
    draft: rectOf('.app__rail__draft'),
    confirm: rectOf('.app__rail__confirm'),
    statusbar: rectOf('.runtimebar'),
  };
  // 交互元素（chip / 按钮 / 表格行）横向超出视口 ⇒ 该元素被裁了。
  const clipped = [];
  for (const el of document.querySelectorAll('.chip, .btn, .statusbar__item, .runtimebar__item, .table__th, .tree__item')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    if (r.right > vw + 1 || r.left < -1) {
      clipped.push({
        cls: el.className && typeof el.className === 'string' ? el.className : el.tagName,
        text: (el.textContent || '').trim().slice(0, 24),
        left: Math.round(r.left),
        right: Math.round(r.right),
      });
    }
  }
  return JSON.stringify({
    vw,
    vh,
    pageOverflow: doc.scrollWidth - vw,
    regions,
    clipped: clipped.slice(0, 12),
    clippedCount: clipped.length,
  });
})()`;

/** 两矩形是否相交（面积大于 1 平方像素才算真重叠）。 */
function overlaps(
  a: { left: number; right: number; top: number; bottom: number } | null,
  b: { left: number; right: number; top: number; bottom: number } | null,
): boolean {
  if (!a || !b) return false;
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 1 && h > 1;
}

/** 等 Chrome 写出 DevToolsActivePort。 */
async function readDevToolsPort(userDataDir: string, timeoutMs: number): Promise<number> {
  const portFile = join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(portFile)) {
      const first = readFileSync(portFile, 'utf-8').split('\n')[0]?.trim();
      if (first !== undefined && first !== '') return Number(first);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Chrome 没写出 DevToolsActivePort（启动超时）');
}

/** 最小 CDP 客户端：只用到本脚本需要的几条命令。 */
class Cdp {
  private readonly socket: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, (value: unknown) => void>();

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown };
      if (message.id === undefined) return;
      const resolveFn = this.pending.get(message.id);
      if (!resolveFn) return;
      this.pending.delete(message.id);
      resolveFn(message.result);
    });
  }

  static async connect(url: string): Promise<Cdp> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolvePromise, rejectPromise) => {
      socket.addEventListener('open', () => resolvePromise(), { once: true });
      socket.addEventListener('error', () => rejectPromise(new Error('CDP 连接失败')), { once: true });
    });
    return new Cdp(socket);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolvePromise) => {
      this.pending.set(id, resolvePromise);
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

/** 一档视口的量测结果。 */
interface Audit {
  vw: number;
  vh: number;
  pageOverflow: number;
  regions: Record<string, { left: number; right: number; top: number; bottom: number; width: number; height: number } | null>;
  clipped: Array<{ cls: string; text: string; left: number; right: number }>;
  clippedCount: number;
}

async function main(): Promise<void> {
  if (!existsSync(join(rendererDir, 'index.html'))) {
    throw new Error('找不到渲染层构建产物，请先跑 npm run build');
  }
  const chrome = findChrome();
  const userDataDir = mkdtempSync(join(tmpdir(), 'ifa-viewports-'));
  const server = await startStaticServer(rendererDir);
  const url = `${server.url}/index.html`;
  let child: ChildProcess | undefined;

  try {
    child = spawn(
      chrome,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--force-device-scale-factor=1',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        '--window-size=1440,900',
        url,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const port = await readDevToolsPort(userDataDir, 15000);
    const listResponse = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = (await listResponse.json()) as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
    const page = targets.find((target) => target.type === 'page');
    if (!page) throw new Error('没找到可用的页面目标');

    const cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    let failed = 0;
    process.stdout.write('四视口不塌机检（真实构建产物 · 真台账数据）\n');

    for (const viewport of VIEWPORTS) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.send('Page.navigate', { url });
      await new Promise((r) => setTimeout(r, 1200));

      const evaluated = (await cdp.send('Runtime.evaluate', {
        expression: AUDIT_SCRIPT,
        returnByValue: true,
      })) as { result?: { value?: string } };
      const audit = JSON.parse(evaluated.result?.value ?? '{}') as Audit;

      const problems: string[] = [];
      if (audit.pageOverflow > 1) {
        problems.push(`页面横向溢出 ${audit.pageOverflow}px`);
      }
      if (audit.clippedCount > 0) {
        const first = audit.clipped[0];
        problems.push(
          `${audit.clippedCount} 个元素超出视口（如 ${first?.cls}「${first?.text}」右边界 ${first?.right} > ${audit.vw}）`,
        );
      }
      for (const [name, rect] of Object.entries(audit.regions)) {
        if (!rect) {
          problems.push(`区域 ${name} 不在页面上`);
          continue;
        }
        if (rect.width <= 0 || rect.height <= 0) {
          problems.push(`区域 ${name} 尺寸为 0（塌了）`);
        }
        if (rect.right > audit.vw + 1) {
          problems.push(`区域 ${name} 右边界 ${Math.round(rect.right)} 超出视口 ${audit.vw}`);
        }
      }
      if (overlaps(audit.regions.tree ?? null, audit.regions.content ?? null)) {
        problems.push('事件树与影响面清单重叠');
      }
      if (overlaps(audit.regions.content ?? null, audit.regions.rail ?? null)) {
        problems.push('影响面清单与右侧栏重叠');
      }
      if (overlaps(audit.regions.evidence ?? null, audit.regions.draft ?? null)) {
        problems.push('证据面板与结论单草稿重叠');
      }
      if (overlaps(audit.regions.draft ?? null, audit.regions.confirm ?? null)) {
        problems.push('结论单草稿与确认面板重叠');
      }

      const status = problems.length === 0 ? '通过' : '不通过';
      process.stdout.write(
        `  ${viewport.width}×${viewport.height}  ${status}` +
          (problems.length === 0
            ? `（页面溢出 ${audit.pageOverflow}px · 超出视口元素 ${audit.clippedCount} 个）\n`
            : `\n      - ${problems.join('\n      - ')}\n`),
      );
      if (problems.length > 0) failed += 1;
    }

    cdp.close();
    process.stdout.write(
      failed === 0
        ? '四视口全部通过：事件树 / 清单 / 证据面板 / 结论单 / 确认面板 / 运行态状态条 都不塌、不重叠、不溢出。\n'
        : `四视口有 ${failed} 档不通过。\n`,
    );
    if (failed > 0) process.exitCode = 1;
  } finally {
    child?.kill('SIGKILL');
    // 等子进程真退出再删临时目录。
    //
    // SIGKILL 只是把信号发过去，进程还在收尾时目录里的文件仍可能被占用或
    // 续写，这时候直接 rmSync 会撞 ENOTEMPTY 并让整条命令以非零退出码结束
    // —— 四档机检其实全过了，却被一句清理异常盖掉，看起来像「检查失败」。
    if (child && child.exitCode === null) {
      const running = child;
      await new Promise((done) => {
        running.once('exit', () => done(undefined));
        setTimeout(() => done(undefined), 3000);
      });
    }
    await server.close();
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

await main();
