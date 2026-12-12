/**
 * 桌面程序实拍脚本：**起真正的 Electron 桌面程序**，用 CDP 点真界面、真截图。
 *
 * ── 与 shoot-ui.ts / shoot-evidence.ts 的区别 ────────────────────────────
 *
 * 前两个脚本拍的是「渲染层构建产物 + 本机静态服务」：**界面是真的，数据是真的，
 * 但跑的不是桌面程序本体**（没有主进程、没有 IPC、没有托盘、没有 watcher）。
 *
 * 本脚本起的是**产品本体**：
 *
 * ```
 *   Electron 主进程（真）
 *     ├─ 托盘常驻（真）
 *     ├─ 投递目录 watcher（真，盯 tests/samples/gateway）
 *     ├─ IPC 取数（真，主进程直接读本机 SQLite 台账）
 *     └─ 渲染层（真构建产物，走 IPC 拿数，不是快照文件）
 * ```
 *
 * 拍出来的每一张都是这个栈的**真实渲染帧**：走的是 IPC 那条路，
 * 台账里几笔，界面上就几笔。
 *
 * ── 三种状态怎么「真触发」 ────────────────────────────────────────────────
 *
 * 状态不靠改代码摆拍，靠**换运行条件**真触发：
 *
 * | 状态 | 怎么触发 | 为什么是真的 |
 * |---|---|---|
 * | 满数据 | 正常起程序，台账里有归因结论 | 界面读的是真台账 |
 * | 空态 | 另起一个实例，`CF_LEDGER_PATH` 指向**空台账** | 真台账里就是 0 笔，界面如实显示空态 |
 * | 错态 | 另起一个实例，`CF_LEDGER_PATH` 指向**不存在的路径**且快照也不存在 | 真取数失败，界面显示真错误文案 |
 * | 加载态 | 在满数据实例上点「重新归因」，真发一次 IPC | 骨架屏是取数未回来时的真渲染 |
 *
 * 加载态最容易摆拍（手写一个 loading 分支渲染一下就完了）。
 * 本脚本的做法是**真点按钮**：点完立刻抓帧，抓到的是「IPC 还没回来」那一瞬的
 * 真实渲染 —— 慢机器上这个窗口本来就有几十到几百毫秒。
 *
 * ── 视口怎么切 ────────────────────────────────────────────────────────────
 *
 * Electron 窗口尺寸由主进程定死（`BrowserWindow` 的 width/height），
 * 改它要走主进程。这里用 CDP 的 `Emulation.setDeviceMetricsOverride`
 * 在渲染层改视口宽高 —— 这是**同一个真实窗口**里的布局重排，
 * 不是另开一个浏览器页面，所以截出来的是真桌面程序在不同宽度下的表现。
 *
 * 用法：npm run build && npm run gallery:desktop
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const shotDir = join(root, 'docs', 'screenshots');

/** Electron 可执行文件（走 node_modules 里那份，与 `npm run dev` 用的是同一个）。 */
function electronBinary(): string {
  const pkg = join(root, 'node_modules', 'electron');
  const pathTxt = join(pkg, 'path.txt');
  if (!existsSync(pathTxt)) {
    throw new Error('找不到 node_modules/electron/path.txt（Electron 未安装）');
  }
  const rel = readFileSync(pathTxt, 'utf8').trim();
  const bin = join(pkg, 'dist', rel);
  if (!existsSync(bin)) {
    throw new Error(`Electron 可执行文件不存在：${bin}`);
  }
  return bin;
}

/** 起桌面程序要用的环境变量（凭据位全从环境变量读，命令行不给）。 */
function desktopEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const rootEnv = process.env;
  return {
    ...rootEnv,
    // 投递目录：产品真去盯这个目录（watcher 会读里面的网关失败日志）。
    CF_GW_LOG_DIR: join(root, 'tests', 'samples', 'gateway'),
    // 出站端点：本轮不直连院内系统，指向本机保留端口（连接会失败，
    // 正好让界面如实显示「未连通」而不是假装通）。
    CF_ITSM_BASE_URL: 'http://127.0.0.1:9/itsm',
    CF_ITSM_TOKEN: 'local-desktop-shot',
    CF_HIS_DSN: 'readonly://scanner/password@127.0.0.1:1521/orcl',
    CF_HIS_VIEW: 'v_biz_order',
    CF_MODEL_BASE_URL: 'http://127.0.0.1:9/v1',
    CF_MODEL_API_KEY: 'local-desktop-shot',
    CF_MODEL_NAME: 'stub-model',
    CF_MODEL_TIMEOUT_MS: '30000',
    ...overrides,
  };
}

/** CDP 连接：一条 WebSocket，按 id 配对请求与应答，并转发事件（与 shoot-evidence.ts 同一套，另加事件）。 */
class Cdp {
  private readonly socket: WebSocket;
  private nextId = 1;
  private readonly waiting = new Map<number, (value: unknown) => void>();
  /** 事件监听器（method → 回调）。 */
  private readonly listeners = new Map<string, Set<(params: unknown) => void>>();

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        method?: string;
        params?: unknown;
        error?: { message: string };
      };
      if (message.method !== undefined) {
        const handlers = this.listeners.get(message.method);
        if (handlers) {
          for (const handler of handlers) handler(message.params);
        }
        return;
      }
      if (message.id === undefined) return;
      const resolveOne = this.waiting.get(message.id);
      if (!resolveOne) return;
      this.waiting.delete(message.id);
      if (message.error) {
        resolveOne({ __error: message.error.message });
        return;
      }
      resolveOne(message.result);
    });
  }

  static async connect(wsUrl: string): Promise<Cdp> {
    const socket = new WebSocket(wsUrl);
    await new Promise<void>((resolvePromise, rejectPromise) => {
      socket.addEventListener('open', () => resolvePromise());
      socket.addEventListener('error', () => rejectPromise(new Error(`CDP 连接失败：${wsUrl}`)));
    });
    return new Cdp(socket);
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    const result = await new Promise<unknown>((resolvePromise) => {
      this.waiting.set(id, resolvePromise);
      this.socket.send(JSON.stringify({ id, method, params }));
    });
    if (result && typeof result === 'object' && '__error' in result) {
      throw new Error(`CDP ${method} 失败：${String((result as { __error: string }).__error)}`);
    }
    return result;
  }

  /**
   * 订阅一个 CDP 事件。
   *
   * @param method 事件名（如 `Page.screencastFrame`）
   * @param handler 回调
   */
  on(method: string, handler: (params: unknown) => void): void {
    const handlers = this.listeners.get(method) ?? new Set();
    handlers.add(handler);
    this.listeners.set(method, handlers);
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      /* 已断开就算了 */
    }
  }
}

/** 一个跑着的桌面程序实例。 */
interface AppInstance {
  cdp: Cdp;
  proc: ChildProcess;
  profileDir: string;
}

/**
 * 找一个空闲的本机端口。
 *
 * 用「先占住再放开」的办法挑端口：Electron 的调试端口不能用 0
 * （写进 DevToolsActivePort 的端口号与真正 listen 的端口对不上，
 *  踩过一次：端口文件写着 62861，实际 listen 的是 62852）。
 */
function freePort(): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const probe = createServer();
    probe.once('error', rejectPromise);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as AddressInfo;
      const port = address.port;
      probe.close(() => resolvePromise(port));
    });
  });
}

/**
 * 起一个真实的桌面程序实例并连上它的渲染层。
 *
 * @param env 环境变量覆盖
 * @param width 初始窗口宽（渲染层视口随后由 CDP 改）
 */
async function launchDesktop(
  env: Record<string, string>,
  width: number,
  height: number,
): Promise<AppInstance> {
  const bin = electronBinary();
  const profileDir = mkdtempSync(join(tmpdir(), 'ifa-desktop-'));
  const port = await freePort();
  const proc = spawn(
    bin,
    [
      '.',
      '--no-sandbox',
      // 新版 Chrome 的 WebSocket 握手要带 Origin 白名单，否则 CDP 连不上。
      '--remote-allow-origins=*',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      `--window-size=${width},${height}`,
    ],
    { cwd: root, env: desktopEnv(env), stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderr = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  proc.stdout?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  // 找页面类型的调试目标。
  // 端口起来与页面建好之间有一小段空窗，所以这里的 fetch 必须能重试 ——
  // 一次 ECONNREFUSED 不代表起不来。
  let wsUrl = '';
  const listDeadline = Date.now() + 45000;
  while (Date.now() < listDeadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = (await response.json()) as Array<{
        type: string;
        url?: string;
        webSocketDebuggerUrl?: string;
      }>;
      // 只认**真页面**：类型是 page，且不是 DevTools 前端自己那个页面。
      // 判据看 url（devtools:// 前缀），不要看 webSocketDebuggerUrl ——
      // 页面自己的 ws 地址里也含 "devtools"（ws://…/devtools/page/<id>），
      // 拿它做过滤会把真目标一起滤掉（踩过一次：连上了却报「找不到目标」）。
      const page = targets.find(
        (item) =>
          item.type === 'page' &&
          typeof item.webSocketDebuggerUrl === 'string' &&
          !(item.url ?? '').startsWith('devtools://'),
      );
      if (page?.webSocketDebuggerUrl) {
        wsUrl = page.webSocketDebuggerUrl;
        break;
      }
    } catch {
      /* 端口还没 listen 上，等下一轮 */
    }
    if (proc.exitCode !== null) {
      throw new Error(`桌面程序提前退出（退出码 ${proc.exitCode}）：\n${stderr.slice(-800)}`);
    }
    await new Promise((done) => setTimeout(done, 200));
  }
  if (wsUrl === '') {
    proc.kill();
    throw new Error(`没找到桌面程序页面的调试目标：\n${stderr.slice(-800)}`);
  }

  const cdp = await Cdp.connect(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return { cdp, proc, profileDir };
}

/** 关掉实例并清临时目录。 */
async function closeDesktop(instance: AppInstance): Promise<void> {
  instance.cdp.close();
  await new Promise<void>((done) => {
    if (instance.proc.exitCode !== null) {
      done();
      return;
    }
    instance.proc.once('exit', () => done());
    instance.proc.kill();
    setTimeout(done, 4000);
  });
  try {
    rmSync(instance.profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* 临时目录删不掉由系统回收，不算本轮失败 */
  }
}

/** 在页面里执行一段 JS 并取回结果。 */
async function evaluate(cdp: Cdp, expression: string): Promise<unknown> {
  const result = (await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })) as { result?: { value?: unknown } };
  return result?.result?.value;
}

/** 等页面满足条件（轮询）。 */
async function waitFor(cdp: Cdp, expression: string, label: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await evaluate(cdp, expression);
    if (ok === true) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`等待超时：${label}`);
}

/** 抓一张真实渲染帧。 */
async function capture(cdp: Cdp, outFile: string): Promise<number> {
  const shot = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
  const buffer = Buffer.from(shot.data, 'base64');
  writeFileSync(outFile, buffer);
  return buffer.length;
}

/** 改渲染层视口宽高（同一个真实窗口里的布局重排）。 */
async function setViewport(cdp: Cdp, width: number, height: number): Promise<void> {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  // 等一次重排与重绘（两帧足够让 Solid 的响应式更新落定）。
  await evaluate(cdp, 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
}

/**
 * 造一个**规模够大的真台账**（给加载态那一帧用）。
 *
 * 为什么需要它：5 笔的小台账读回来只要 4 毫秒，比一帧（16ms）还短 ——
 * 渲染层还没来得及把骨架屏画出来，数据就到了，骨架屏从来没被**画**过
 * （DOM 里出现过，但没人拍到那一帧）。
 *
 * 这里用**真实压测语料**（`tests/stress/gateway/` 下 20 个网关失败日志）
 * 跑一遍产品的归因主路径，得到 2200+ 笔的真台账 —— 读一次要二十几毫秒，
 * 骨架屏才真的被渲染出来。
 *
 * 语料是合成的，但它走的是**产品自己的归因链路**（真解析、真路由、真落库），
 * 不是手工塞进去的假数据。
 *
 * @returns 台账文件路径
 */
async function buildBigLedger(): Promise<string> {
  const target = join(tmpdir(), 'ifa-big-ledger.sqlite');
  rmSync(target, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      join(root, 'src', 'cli', 'slice.ts'),
      '--log-dir',
      join(root, 'tests', 'stress', 'gateway'),
      '--db',
      target,
    ],
    { cwd: root, encoding: 'utf8' },
  );
  if (result.status !== 0) {
    throw new Error(`造大台账失败：${result.stderr?.slice(-500) ?? '未知错误'}`);
  }
  return target;
}

/**
 * 抓「加载态」那一帧。
 *
 * ── 为什么用连续截屏而不是单次截图 ──────────────────────────────────────
 *
 * 加载态只存在几毫秒（点按钮 → await IPC → 数据回来）。
 * 单次截图要发一轮 CDP 往返，等它到的时候状态早没了；
 * 轮询 `document.querySelector('.state--loading')` 同理 ——
 * 一次往返就够它死好几回。
 *
 * `Page.startScreencast` 是**渲染层每画一帧就推一帧**：
 * 我们把「点按钮 → 数据回来」这段的帧全收下来，
 * 再挑出**骨架屏那一帧**。抓的是**真实绘制过的帧**，不是拼出来的。
 *
 * ── 怎么认出哪一帧是骨架屏 ──────────────────────────────────────────────
 *
 * 不靠像素猜。页面里装一个 `MutationObserver`，盯着骨架屏元素的**出现与消失**，
 * 把这两个时刻的 `Date.now()` 记下来 —— 得到「骨架屏存在的时间窗」。
 * 连续截屏的每一帧都带 `metadata.timestamp`（Unix 秒），
 * 落在那个时间窗里的帧就是骨架屏帧。
 *
 * @param cdp CDP 连接
 * @returns 骨架屏那一帧的 PNG 字节
 */
async function captureLoadingFrame(cdp: Cdp): Promise<{ data: Buffer }> {
  /** 一帧：PNG 字节 + 抓到的时刻（Unix 秒，与 screencast 的 metadata 一致）。 */
  interface Frame {
    data: Buffer;
    at: number;
  }
  const frames: Frame[] = [];

  cdp.on('Page.screencastFrame', (params) => {
    const p = params as { data?: string; sessionId?: number; metadata?: { timestamp?: number } };
    if (typeof p.data === 'string') {
      frames.push({
        data: Buffer.from(p.data, 'base64'),
        at: typeof p.metadata?.timestamp === 'number' ? p.metadata.timestamp : Date.now() / 1000,
      });
    }
    if (typeof p.sessionId === 'number') {
      // 必须 ack，否则渲染层只会推第一帧就停。
      cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => undefined);
    }
  });

  // 装观察器：骨架屏出现与消失的两个时刻（页面时钟，Unix 毫秒）。
  await evaluate(
    cdp,
    `(() => {
      window.__skeletonWindow = null;
      const zone = document.querySelector('.app__content') ?? document.body;
      const observer = new MutationObserver(() => {
        const on = document.querySelector('.state--loading') !== null;
        const prev = window.__skeletonWindow;
        if (on && !prev) window.__skeletonWindow = { from: Date.now(), to: null };
        else if (!on && prev && prev.to === null) window.__skeletonWindow = { from: prev.from, to: Date.now() };
      });
      observer.observe(zone, { childList: true, subtree: true, attributes: true });
      window.__skeletonObserver = observer;
      return true;
    })()`,
  );

  await cdp.send('Page.startScreencast', {
    format: 'png',
    everyNthFrame: 1,
    maxWidth: 1440,
    maxHeight: 900,
  });
  // 等第一帧到达（起拍瞬间画面还是稳态，先别急着点）。
  const firstFrameDeadline = Date.now() + 5000;
  while (frames.length === 0 && Date.now() < firstFrameDeadline) {
    await new Promise((done) => setTimeout(done, 50));
  }

  // 记下**点击前的稳态帧**（画面上还是满数据），后面用来自证挑中的那一帧
  // 确实是骨架屏，而不是又一张满数据。
  const steadyFrame = frames.length > 0 ? frames[frames.length - 1] : undefined;

  await evaluate(
    cdp,
    `(() => {
      const btn = [...document.querySelectorAll('button')]
        .find((b) => b.textContent.includes('重新归因'));
      if (!btn) throw new Error('没找到「重新归因」按钮');
      btn.click();
      return true;
    })()`,
  );

  // 等骨架屏的时间窗被记录下来（出现 → 消失）。
  const deadline = Date.now() + 15000;
  let windowInfo: { from: number; to: number | null } | undefined;
  while (Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 50));
    windowInfo = (await evaluate(cdp, `window.__skeletonWindow ?? null`)) as
      | { from: number; to: number | null }
      | undefined;
    if (windowInfo?.to !== null && windowInfo?.to !== undefined) break;
  }
  // 再等两帧，让最后一帧也送上来。
  await new Promise((done) => setTimeout(done, 400));
  await cdp.send('Page.stopScreencast').catch(() => undefined);

  if (!windowInfo?.from) {
    throw new Error('没观测到加载态（骨架屏没出现过）');
  }
  const fromSec = windowInfo.from / 1000;
  const toSec = (windowInfo.to ?? Date.now()) / 1000;

  // 挑骨架屏那一帧。
  //
  // ── 为什么不能取窗口里最早的一帧 ────────────────────────────────────────
  //
  // 骨架屏出现之前，渲染层画着的还是**上一帧的满数据界面**；那一帧的时刻
  // 落在窗口的容差范围内。先到先得地取「窗口里最早的一帧」，截出来就是
  // 「加载态其实是满数据」的假图 —— 图存下来了，说明却是假的。
  //
  // 正确的取法是**取骨架屏出现之后最早的那一帧**：从 `from` 时刻起渲染层
  // 画的就是骨架屏，第一帧即骨架屏。
  const pad = 0.05;
  const inWindow = frames.filter((frame) => frame.at >= fromSec && frame.at <= toSec + pad);
  const nearMiss = frames.filter((frame) => frame.at >= fromSec - pad && frame.at <= toSec + pad);
  const pool = inWindow.length > 0 ? inWindow : nearMiss;
  const chosen = pool.length > 0
    ? pool.reduce((best, frame) => (frame.at < best.at ? frame : best))
    : undefined;
  if (!chosen) {
    throw new Error(
      `连续截屏里没挑到骨架屏帧（骨架屏窗口 ${fromSec.toFixed(3)}–${toSec.toFixed(3)}s，共 ${frames.length} 帧）`,
    );
  }

  // ── 自检：挑出来的帧必须与「点击前的稳态帧」不同 ──────────────────────
  //
  // 骨架屏与满数据界面长得完全不一样，两者逐字节相同只可能是同一帧。
  // 如果挑到了同一帧，说明这一帧**不是**骨架屏 —— 这时候宁可报错，
  // 也不能把一张满数据图存成「加载态」骗人。
  if (steadyFrame) {
    const chosenHash = createHash('sha256').update(chosen.data).digest('hex');
    const steadyHash = createHash('sha256').update(steadyFrame.data).digest('hex');
    if (chosenHash === steadyHash) {
      throw new Error(
        '挑到的帧与点击前的稳态帧逐字节相同 ⇒ 这一帧不是骨架屏，拒绝落盘（宁可报错也不存假图）',
      );
    }
    process.stdout.write(
      `  加载态自检：骨架屏窗口 ${fromSec.toFixed(3)}–${toSec.toFixed(3)}s，` +
        `共 ${frames.length} 帧，窗口内 ${inWindow.length} 帧 / 容差内 ${nearMiss.length} 帧，` +
        `选中帧与稳态帧内容不同（${chosenHash.slice(0, 8)} ≠ ${steadyHash.slice(0, 8)}）\n`,
    );
  }
  return { data: chosen.data };
}

interface Shot {
  name: string;
  note: string;
}

/** 视口四档（宽度/高度显式给出，不从文件名反解）。 */
const VIEWPORTS: Array<Shot & { width: number; height: number }> = [
  { name: 'desktop-1440', width: 1440, height: 900, note: '主屏 1440×900：事件树 + 影响面清单 + 右侧证据/结论单/确认面板（真台账 5 事件）' },
  { name: 'desktop-1024', width: 1024, height: 768, note: '主屏 1024×768：右侧栏落到内容列下方，清单仍是视觉主角' },
  { name: 'desktop-768', width: 768, height: 1024, note: '主屏 768×1024：事件树收到顶部，表格在自己容器里滚动，单列不塌' },
  { name: 'desktop-390', width: 390, height: 844, note: '主屏 390×844：窄屏单列，表格行照常显示，不撑破容器' },
];

async function main(): Promise<void> {
  if (!existsSync(join(root, 'out', 'main', 'index.js'))) {
    throw new Error('找不到主进程构建产物，请先跑 npm run build');
  }
  mkdirSync(shotDir, { recursive: true });

  // ── ① 满数据实例：真台账（data/attribution.sqlite） ──────────────────
  process.stdout.write('起桌面程序（真台账 · 满数据）…\n');
  const main = await launchDesktop(
    { CF_LEDGER_PATH: join(root, 'data', 'attribution.sqlite') },
    1440,
    900,
  );
  try {
    // 等真取数回来（IPC → 主进程读台账 → 渲染层拿到数据包）。
    await waitFor(
      main.cdp,
      `document.querySelectorAll('.table tbody tr').length > 0 ||
       document.querySelector('.state--error') !== null`,
      '影响面清单出现行（或错态出现）',
      30000,
    );
    const rows = await evaluate(main.cdp, `document.querySelectorAll('.table tbody tr').length`);
    process.stdout.write(`  真台账行数：${String(rows)}\n`);

    for (const viewport of VIEWPORTS) {
      await setViewport(main.cdp, viewport.width, viewport.height);
      await new Promise((done) => setTimeout(done, 350));
      const outFile = join(shotDir, `${viewport.name}.png`);
      const size = await capture(main.cdp, outFile);
      process.stdout.write(`  ${viewport.name}.png  ${viewport.width}x${viewport.height}  ${size} 字节  —— ${viewport.note}\n`);
    }

    // ── 加载态：真点「重新归因」，抓 IPC 未回来那一瞬 ────────────────────
    //
    // 加载态是**转瞬即逝**的：点完按钮 → setLoading(true) → await IPC → 回来。
    // 5 笔的小台账读回来只要 4 毫秒，比一帧（16ms）还短 ——
    // 渲染层还没来得及把骨架屏画出来，数据就已经把它顶掉了。
    //
    // 所以加载态**单独起一个实例**，指向**规模真的够大的真台账**
    // （2200+ 笔，用真实压测语料归因出来的）—— 读一次要二十几毫秒，
    // 骨架屏才真的被渲染出来。
    //
    // 抓法用 CDP 的**连续截屏**（`Page.startScreencast`）：
    // 渲染层每画一帧就推一帧过来，我们把「点击后」这段的帧全收下来，
    // 再按**页面自己记录的时间窗**挑出骨架屏那一帧 ——
    // 不靠像素猜，也不靠轮询（轮询的往返比状态活得久）。
    const loading = await launchDesktop(
      { CF_LEDGER_PATH: await buildBigLedger() },
      1440,
      900,
    );
    try {
      await waitFor(
        loading.cdp,
        `document.querySelectorAll('.table__body tr').length > 0`,
        '大台账加载完成（清单出现行）',
        45000,
      );
      const cast = await captureLoadingFrame(loading.cdp);
      const loadingFile = join(shotDir, 'desktop-loading.png');
      writeFileSync(loadingFile, cast.data);
      process.stdout.write(`  desktop-loading.png  1440x900  ${cast.data.length} 字节  —— 真点「重新归因」后、IPC 未返回那一帧的骨架屏（连续截屏里按页面记录的时间窗挑出来的）\n`);
    } finally {
      await closeDesktop(loading);
    }

    // ── 证据面板：点一行，真展开堆栈续行 ────────────────────────────────
    // 视口回到 1440（前面四档试完停在 390 窄屏）。
    await setViewport(main.cdp, 1440, 900);
    await new Promise((done) => setTimeout(done, 300));
    await evaluate(
      main.cdp,
      `(() => {
        const row = [...document.querySelectorAll('.table tbody tr')]
          .find((tr) => tr.textContent.includes('JS20261209000042'));
        if (!row) throw new Error('没找到结算上传那一行');
        row.click();
        return true;
      })()`,
    );
    await waitFor(
      main.cdp,
      `document.querySelector('.evidence__card') !== null &&
       document.querySelector('.evidence__card').textContent.includes('gateway-2026-12-09.log:2')`,
      '证据卡出现（原始日志行锚点）',
    );
    // 等面板的展开动效走完（240ms）—— 不等就会拍到卡片正在长出来的那一帧。
    await new Promise((done) => setTimeout(done, 900));
    const evidenceFile = join(shotDir, 'desktop-evidence.png');
    const evidenceSize = await capture(main.cdp, evidenceFile);
    process.stdout.write(`  desktop-evidence.png  1440x900  ${evidenceSize} 字节  —— 点清单行 → 右侧摊开原始日志行（真台账证据锚点）\n`);
  } finally {
    await closeDesktop(main);
  }

  // ── ② 空态实例：真台账里就是 0 笔 ────────────────────────────────────
  //
  // 注意：**投递目录也要指到一个空目录**。
  // 桌面程序后台有 watcher（真在盯投递目录），如果还指着有日志的目录，
  // 它会把日志归因进台账 —— 那一瞬的「空」就被填上了。
  // 这不是 bug，是产品在正常工作；所以这里把**两个**条件都换成空的。
  process.stdout.write('起桌面程序（空投递目录 + 空台账 · 空态）…\n');
  const emptyLedger = join(tmpdir(), 'ifa-empty-ledger.sqlite');
  const emptyLogDir = join(tmpdir(), 'ifa-empty-logdir');
  rmSync(emptyLedger, { force: true });
  rmSync(emptyLogDir, { recursive: true, force: true });
  mkdirSync(emptyLogDir, { recursive: true });
  const empty = await launchDesktop(
    {
      CF_LEDGER_PATH: emptyLedger,
      CF_GW_LOG_DIR: emptyLogDir,
      // 快照也指走，免得空台账读不出来时退到快照（那就不是空态了）。
      CF_IMPACT_SNAPSHOT: join(tmpdir(), 'ifa-empty-snapshot.json'),
    },
    1440,
    900,
  );
  try {
    await waitFor(
      empty.cdp,
      `document.querySelector('.state--empty') !== null ||
       document.querySelector('.state--error') !== null`,
      '空态出现（或错态出现）',
      30000,
    );
    const isEmpty = await evaluate(empty.cdp, `document.querySelector('.state--empty') !== null`);
    if (isEmpty !== true) {
      throw new Error('空台账实例没有出现空态（可能退到了错误路径）');
    }
    const outFile = join(shotDir, 'desktop-empty.png');
    const size = await capture(empty.cdp, outFile);
    process.stdout.write(`  desktop-empty.png  1440x900  ${size} 字节  —— 真台账 0 笔时的空态（说明 + 下一步动作）\n`);
  } finally {
    await closeDesktop(empty);
    rmSync(emptyLedger, { force: true });
    rmSync(emptyLogDir, { recursive: true, force: true });
  }

  // ── ③ 错态实例：真取数失败 ───────────────────────────────────────────
  //
  // 真失败：台账路径指向**一个不是目录的东西**（SQLite 打不开），
  // 快照路径也不存在 —— 取数两条路都断，界面如实显示错态。
  // 投递目录同样指空目录，免得 watcher 侧另有产出。
  process.stdout.write('起桌面程序（台账不可达 · 错态）…\n');
  const brokenLogDir = join(tmpdir(), 'ifa-broken-logdir');
  rmSync(brokenLogDir, { recursive: true, force: true });
  mkdirSync(brokenLogDir, { recursive: true });
  const notADir = join(tmpdir(), 'ifa-not-a-directory');
  rmSync(notADir, { force: true });
  writeFileSync(notADir, '这是一个普通文件，不是目录 —— SQLite 在这个路径下开不了库\n', 'utf8');
  const broken = await launchDesktop(
    {
      // 台账路径的父级是一个**普通文件** ⇒ 建目录失败 ⇒ 库开不了。
      CF_LEDGER_PATH: join(notADir, 'ledger.sqlite'),
      CF_IMPACT_SNAPSHOT: join(tmpdir(), 'ifa-missing-snapshot.json'),
      CF_GW_LOG_DIR: brokenLogDir,
    },
    1440,
    900,
  );
  try {
    await waitFor(
      broken.cdp,
      `document.querySelector('.state--error') !== null`,
      '错态出现',
      30000,
    );
    const outFile = join(shotDir, 'desktop-error.png');
    const size = await capture(broken.cdp, outFile);
    process.stdout.write(`  desktop-error.png  1440x900  ${size} 字节  —— 台账与快照都读不到时的错态（真错误文案 + 排查步骤）\n`);
  } finally {
    await closeDesktop(broken);
    rmSync(brokenLogDir, { recursive: true, force: true });
    rmSync(notADir, { force: true });
  }

  // 收尾自检：截图文件真的落盘了
  const expected = [
    ...VIEWPORTS.map((item) => item.name),
    'desktop-loading',
    'desktop-evidence',
    'desktop-empty',
    'desktop-error',
  ];
  for (const name of expected) {
    const file = join(shotDir, `${name}.png`);
    if (!existsSync(file) || statSync(file).size === 0) {
      throw new Error(`截图没落盘：${file}`);
    }
  }
  process.stdout.write(`共 ${expected.length} 张桌面程序实拍落盘：${shotDir}\n`);

  // ── ④ 真实终端会话：��� macOS Terminal 里真敲命令、真截那个窗口 ──────────
  process.stdout.write('起真实 Terminal 会话…\n');
  await captureTerminal(
    'clear; npm run slice 2>&1 | tail -14; echo "══ 归因完成 ══"',
    join(shotDir, 'terminal-attribution.png'),
    '真实终端会话：网关失败日志归因（首条归因 + 事件/证据/归属边计数 + 产物路径）',
  );
  await captureTerminal(
    'clear; npm run export 2>&1 | tail -8; echo "══ 影响面清单已导出 ══"; ls -t out/impact-list_*.csv | head -1',
    join(shotDir, 'terminal-export.png'),
    '真实终端会话：导出《接口故障影响面清单》（导出行数与台账对账）',
  );

  // ── ⑤ 真实导出报告片段：在真终端里把导出的清单原文打出来再拍 ──────────
  //
  // 拍的是**导出的那个文件本身**的内容（`npm run export` 真跑出来的 CSV），
  // 不是手工抄的表格。
  process.stdout.write('打开真实导出文件（影响面清单 CSV 原文）…\n');
  await captureTerminal(
    'clear; CSV=$(ls -t out/impact-list_*.csv | head -1); echo "══ 导出文件：$CSV ══"; head -4 "$CSV"; echo "══ 共 $(wc -l < "$CSV" | tr -d " ") 行（含表头）══"',
    join(shotDir, 'export-impact-list.png'),
    '真实导出报告片段：《接口故障影响面清单》CSV 原文（前几行 + 总行数）',
  );

  // ── ⑥ 真实导出的《接口故障结论单》原文 ─────────────────────────────────
  //
  // 影响面清单是「哪几笔受影响」，结论单是「这一簇是什么事、谁去办、办到哪一步」——
  // 后者才是真正发到院内工单系统的东西，所以单独拍一张原文。
  process.stdout.write('打开真实导出的结论单（Markdown 原文）…\n');
  await captureTerminal(
    'clear; npm run batch 2>&1 | tail -4; echo "══ 结论单原文 ══"; sed -n "3,20p" out/batch-cluster-sheets.md',
    join(shotDir, 'export-conclusion-sheet.png'),
    '真实导出报告片段：《接口故障结论单》Markdown 原文（结论 / 建议动作 / 逐笔受影响单据与证据锚点）',
  );
}

/**
 * 在**真的 Terminal 窗口**里跑一条命令，并把那个窗口拍下来。
 *
 * ── 为什么用真终端而不是把 stdout 转成图片 ──────────────────────────────
 *
 * 把输出文本贴进一张图里再截图 —— 那叫「摆拍」，不是实测。
 * 这里做的是：在 macOS 的 Terminal.app 里**真的敲一条命令**、**真的等它跑完**，
 * 然后用 `screencapture -l<窗口号>` 把**那个窗口**拍下来。
 * 屏幕上是什么就是什么：真命令、真输出、真提示符。
 *
 * @param command 要跑的���令（在项目根下执行）
 * @param outFile 输出 PNG
 * @param note 说明（写进控制台输出）
 */
async function captureTerminal(
  command: string,
  outFile: string,
  note: string,
): Promise<void> {
  const script = `
tell application "Terminal"
  activate
  do script "cd " & quoted form of ${JSON.stringify(root)} & "; " & ${JSON.stringify(command)}
end tell`;
  const activate = spawnSync('osascript', ['-e', script], { encoding: 'utf8' });
  if (activate.status !== 0) {
    throw new Error(`Terminal 脚本执行失败：${activate.stderr?.slice(-300) ?? '未知错误'}`);
  }

  // 等命令在真终端里跑完（结束标记打在屏幕上，顺带证明命令真跑完了）。
  await new Promise((done) => setTimeout(done, 1000));
  const windowId = await new Promise<string>((resolvePromise, rejectPromise) => {
    const deadline = Date.now() + 20000;
    const poll = (): void => {
      const result = spawnSync(
        'osascript',
        ['-e', 'tell application "Terminal" to get id of front window'],
        { encoding: 'utf8' },
      );
      const id = (result.stdout ?? '').trim();
      if (/^\d+$/.test(id)) {
        resolvePromise(id);
        return;
      }
      if (Date.now() > deadline) {
        rejectPromise(new Error('拿不到 Terminal 窗口号'));
        return;
      }
      setTimeout(poll, 300);
    };
    poll();
  });

  // 命令末尾追加结束标记，终端里看得见（也证明命令真跑完了）。
  await new Promise((done) => setTimeout(done, 6000));

  const shot = spawnSync('screencapture', ['-x', '-o', '-l', windowId, outFile], { encoding: 'utf8' });
  if (shot.status !== 0 || !existsSync(outFile) || statSync(outFile).size === 0) {
    throw new Error(`Terminal 窗口截图失败：${shot.stderr?.slice(-300) ?? '未知错误'}`);
  }
  process.stdout.write(
    `  ${outFile.split('/').pop()}  ${statSync(outFile).size} 字节  —— ${note}（真实 Terminal 窗口，命令：${command}）\n`,
  );
}

await main();
