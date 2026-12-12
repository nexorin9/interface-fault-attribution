/**
 * 证据面板交互实拍脚本：真点、真折叠、真复制，再截图。
 *
 * ── 为什么不用 `--screenshot` 一把梭 ─────────────────────────────────────
 *
 * 静态截图只能拍到「打开就那样」的样子。证据面板的价值恰恰在**交互**上：
 * 点结论行 → 右侧出证据 → 展开堆栈续行 → 折叠面板。
 * 这些动作不点就拍不出来，拍不出来就等于没验。
 *
 * 所以这里用 Chrome DevTools Protocol（Node 内置 WebSocket，不引 SDK）：
 * 起浏览器 → 连 CDP → `Runtime.evaluate` 里点真实 DOM → `Page.captureScreenshot`
 * 抓真实渲染帧。**点的是产物里的真按钮**，不是摆拍。
 *
 * ── 拍的是什么数据 ───────────────────────────────────────────────────────
 *
 * 与 `shoot-ui.ts` 同源：拍前先从本机台账（`data/attribution.sqlite`）
 * 生成界面数据包落进 `out/renderer/impact-view.json`，渲染层在浏览器里没有
 * IPC，就走这条快照通道读它。**台账是空的就把空态拍出来，不摆拍假数据。**
 *
 * 用法：npm run build && npm run gallery:evidence
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { buildImpactDataset } from '../src/ledger/impact-dataset.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import { probeSources } from '../src/ledger/source-health.ts';
import { findChrome, startStaticServer } from './lib/static-server.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const rendererDir = join(root, 'out', 'renderer');
const shotDir = join(root, 'docs', 'screenshots');
const ledgerFile = join(root, 'data', 'attribution.sqlite');

/**
 * 从真台账生成界面数据包，放进渲染层构建目录。
 *
 * 台账打不开就写一份空包 —— 界面据此显示空态与错态。
 *
 * @returns 一句话说明（台账路径 / 条数 / 失败原因）
 */
async function writeSnapshot(): Promise<string> {
  const target = join(rendererDir, 'impact-view.json');
  try {
    const { driver, driverName } = await openLedger(ledgerFile);
    const ledger = new Ledger(driver, driverName);
    const dataset = buildImpactDataset(ledger, {
      now: new Date().toISOString(),
      ledgerPath: ledgerFile,
      sources: probeSources(),
    });
    driver.close();
    writeFileSync(target, `${JSON.stringify(dataset, null, 2)}\n`, 'utf8');
    return `台账 ${ledgerFile}（驱动 ${driverName}）· 事件 ${dataset.ledger_events} · 清单行 ${dataset.rows.length}`;
  } catch (error) {
    const dataset = {
      generated_at: new Date().toISOString(),
      source: 'ledger',
      ledger_path: ledgerFile,
      ledger_events: 0,
      rows: [],
      details: [],
      warnings: [`读不到归因台账：${error instanceof Error ? error.message : String(error)}`],
      sources: probeSources(),
    };
    writeFileSync(target, `${JSON.stringify(dataset, null, 2)}\n`, 'utf8');
    return `台账读不到（${error instanceof Error ? error.message : String(error)}）· 已写空包`;
  }
}

/** CDP 连接：一条 WebSocket，按 id 配对请求与应答。 */
class Cdp {
  private readonly socket: WebSocket;
  private nextId = 1;
  private readonly waiting = new Map<number, (value: unknown) => void>();

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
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

  /**
   * 连到某个页面的调试目标。
   *
   * @param wsUrl 调试目标地址
   */
  static async connect(wsUrl: string): Promise<Cdp> {
    const socket = new WebSocket(wsUrl);
    await new Promise<void>((resolvePromise, rejectPromise) => {
      socket.addEventListener('open', () => resolvePromise());
      socket.addEventListener('error', () => rejectPromise(new Error(`CDP 连接失败：${wsUrl}`)));
    });
    return new Cdp(socket);
  }

  /**
   * 发一条 CDP 命令并等它的应答。
   *
   * @param method 方法名
   * @param params 参数
   */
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

  /** 断开连接。 */
  close(): void {
    try {
      this.socket.close();
    } catch {
      /* 已断开就算了 */
    }
  }
}

/**
 * 起一个带调试端口的无头浏览器。
 *
 * @param chrome 浏览器可执行文件
 * @param url 初始页面
 * @param width 视口宽
 * @param height 视口高
 */
async function launchChrome(
  chrome: string,
  url: string,
  width: number,
  height: number,
): Promise<{ cdp: Cdp; proc: ChildProcess; profileDir: string }> {
  const profileDir = mkdtempSync(join(tmpdir(), 'ifa-cdp-'));
  const proc = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      `--window-size=${width},${height}`,
      url,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  // Chrome 把实际端口写进 <profile>/DevToolsActivePort（第一行是端口）
  const portFile = join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + 20000;
  let port = '';
  while (Date.now() < deadline) {
    if (existsSync(portFile)) {
      const content = readFileSync(portFile, 'utf8').split('\n');
      const candidate = content[0]?.trim() ?? '';
      if (/^\d+$/.test(candidate)) {
        port = candidate;
        break;
      }
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  if (port === '') {
    proc.kill();
    throw new Error('Chrome 调试端口未就绪（20 秒超时）');
  }

  // 找到页面类型的调试目标
  let wsUrl = '';
  const listDeadline = Date.now() + 10000;
  while (Date.now() < listDeadline) {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = (await response.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const page = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    if (page?.webSocketDebuggerUrl) {
      wsUrl = page.webSocketDebuggerUrl;
      break;
    }
    await new Promise((done) => setTimeout(done, 150));
  }
  if (wsUrl === '') {
    proc.kill();
    throw new Error('没找到页面调试目标');
  }

  const cdp = await Cdp.connect(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return { cdp, proc, profileDir };
}

/**
 * 在页面里执行一段 JS 并取回结果。
 *
 * @param cdp CDP 连接
 * @param expression 表达式
 */
async function evaluate(cdp: Cdp, expression: string): Promise<unknown> {
  const result = (await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })) as { result?: { value?: unknown } };
  return result?.result?.value;
}

/**
 * 等页面满足条件（轮询）。
 *
 * @param cdp CDP 连接
 * @param expression 条件表达式（返回布尔）
 * @param label 超时提示
 */
async function waitFor(cdp: Cdp, expression: string, label: string): Promise<void> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const ok = await evaluate(cdp, expression);
    if (ok === true) return;
    await new Promise((done) => setTimeout(done, 120));
  }
  throw new Error(`等待超时：${label}`);
}

/**
 * 抓一张真实渲染帧。
 *
 * @param cdp CDP 连接
 * @param outFile 输出文件
 */
async function capture(cdp: Cdp, outFile: string): Promise<number> {
  const shot = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as {
    data: string;
  };
  const buffer = Buffer.from(shot.data, 'base64');
  writeFileSync(outFile, buffer);
  return buffer.length;
}

/** 拍一张图并报告大小。 */
interface Step {
  name: string;
  note: string;
  /** 拍之前的动作（点真按钮） */
  act?: (cdp: Cdp) => Promise<void>;
}

const STEPS: Step[] = [
  {
    name: 'evidence-panel-default',
    note: '打开即有证据：最新一条事件（GBK 源文件）· 编码标注与解码说明写在脸上',
  },
  {
    name: 'evidence-panel-expanded',
    note: '点结算上传那一行 → 展开堆栈续行：完整调用栈 + 命中片段高亮 + 原始行号',
    act: async (cdp) => {
      // 影响面清单的列是 业务单号 / 判定 / 置信度 / 失败步 / 证据锚点 / 状态，
      // 接口编码在左侧事件树里 —— 所以按业务单号定位那一行。
      await evaluate(
        cdp,
        `(() => {
          const row = [...document.querySelectorAll('tbody tr')]
            .find((tr) => tr.textContent.includes('JS20261209000042'));
          if (!row) throw new Error('没找到结算上传那一行');
          row.click();
          return true;
        })()`,
      );
      await waitFor(
        cdp,
        `document.querySelectorAll('.evidence__card').length > 0 &&
         document.querySelector('.evidence__card').textContent.includes('gateway-2026-12-09.log:2')`,
        '结算上传的证据卡出现',
      );
      await evaluate(
        cdp,
        `(() => {
          const btn = [...document.querySelectorAll('.evidence__fold button')]
            .find((b) => b.textContent.includes('展开堆栈续行'));
          if (!btn) throw new Error('没找到展开堆栈续行按钮');
          btn.click();
          return true;
        })()`,
      );
      await waitFor(
        cdp,
        `document.querySelectorAll('.evidence__line').length >= 5`,
        '堆栈续行展开到 5 行',
      );
    },
  },
  {
    name: 'evidence-panel-collapsed',
    note: '面板折叠：只留标题条，折叠状态写在本地存储里（切事件、重开程序都保持）',
    act: async (cdp) => {
      await evaluate(
        cdp,
        `(() => {
          const btn = [...document.querySelectorAll('.zone__head button')]
            .find((b) => b.textContent.trim() === '折叠');
          if (!btn) throw new Error('没找到折叠按钮');
          btn.click();
          return true;
        })()`,
      );
      await waitFor(
        cdp,
        `document.querySelector('.app__rail__evidence.is-collapsed') !== null`,
        '面板进入折叠态',
      );
    },
  },
];

async function main(): Promise<void> {
  if (!existsSync(join(rendererDir, 'index.html'))) {
    throw new Error('找不到渲染层构建产物，请先跑 npm run build');
  }
  const chrome = findChrome();
  mkdirSync(shotDir, { recursive: true });

  const snapshotNote = await writeSnapshot();
  process.stdout.write(`界面数据快照：${snapshotNote}\n`);

  const server = await startStaticServer(rendererDir);
  process.stdout.write(`本机静态服务：${server.url}\n`);

  const width = 1440;
  const height = 900;
  const { cdp, proc, profileDir } = await launchChrome(
    chrome,
    `${server.url}/index.html`,
    width,
    height,
  );

  try {
    await waitFor(
      cdp,
      `document.querySelector('.evidence__card') !== null`,
      '证据面板首张卡出现（说明台账快照已加载）',
    );
    for (const step of STEPS) {
      if (step.act) await step.act(cdp);
      const outFile = join(shotDir, `${step.name}.png`);
      const size = await capture(cdp, outFile);
      process.stdout.write(
        `  ${step.name}.png  ${width}x${height}  ${size} 字节  —— ${step.note}\n`,
      );
    }
  } finally {
    cdp.close();
    // Chrome 退出前还在往 profile 目录里写东西：先等它真的退出，再删目录，
    // 否则 rmSync 会撞上 ENOTEMPTY（目录非空）。
    await new Promise<void>((done) => {
      if (proc.exitCode !== null) {
        done();
        return;
      }
      proc.once('exit', () => done());
      proc.kill();
      setTimeout(done, 3000);
    });
    try {
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // 临时目录删不掉不是本轮的失败（它落在系统临时目录里，由系统回收）
    }
    await server.close();
  }

  // 收尾自检：截图文件真的落盘了
  for (const step of STEPS) {
    const file = join(shotDir, `${step.name}.png`);
    if (!existsSync(file) || statSync(file).size === 0) {
      throw new Error(`截图没落盘：${file}`);
    }
  }
}

await main();
