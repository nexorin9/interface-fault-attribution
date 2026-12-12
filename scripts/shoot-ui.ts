/**
 * 界面实拍脚本：把渲染层真实构建产物起在本机 HTTP 上，用无头浏览器逐档截图。
 *
 * 为什么走 HTTP 而不是 file://：Chrome 不允许从 file:// 加载 ES module
 * （CORS 限制），直接开文件会得到白屏，必须用 http://127.0.0.1 供给。
 *
 * 拍的是真东西：out/renderer 里是 electron-vite 的真实构建产物，
 * 截图即该产物的真实渲染，不是设计稿、不是事后效果图。
 *
 * **界面里的数据也是真的**：拍图前先从本机台账
 * （`data/attribution.sqlite`）生成影响面数据包，放进
 * `out/renderer/impact-view.json`；渲染层在浏览器里没有 IPC，
 * 就走这条快照通道读它。台账是空的就把空态拍出来 ——
 * **不摆拍一张有数据的假界面**。
 *
 * 用法：npm run build && npm run gallery
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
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
 * 台账打不开就写一份空包 —— 界面据此显示空态与错态，
 * 而不是让人对着一张摆拍的图以为程序有数据。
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
      warnings: [
        `读不到归因台账：${error instanceof Error ? error.message : String(error)}`,
      ],
      sources: probeSources(),
    };
    writeFileSync(target, `${JSON.stringify(dataset, null, 2)}\n`, 'utf8');
    return `台账读不到（${error instanceof Error ? error.message : String(error)}）· 已写空包，界面将显示空态`;
  }
}

interface Shot {
  /** 文件名（不含扩展名） */
  name: string;
  width: number;
  height: number;
  /** 页面路径 */
  path: string;
  /** 截图说明，写进控制台输出 */
  note: string;
}

const SHOTS: Shot[] = [
  { name: 'workbench-1440', width: 1440, height: 900, path: '/index.html', note: '主屏 1440 宽：事件树 + 影响面清单 + 右侧证据面板（真台账数据）' },
  { name: 'workbench-1024', width: 1024, height: 768, path: '/index.html', note: '主屏 1024 宽：右栏落到内容列下方，证据面板仍完整' },
  { name: 'workbench-768', width: 768, height: 1024, path: '/index.html', note: '主屏 768 宽：事件树收到顶部，清单仍是主角' },
  { name: 'workbench-390', width: 390, height: 844, path: '/index.html', note: '主屏 390 宽：单列窄屏不塌' },
  { name: 'states-gallery', width: 1440, height: 1320, path: '/index.html?gallery=1', note: '七态样例区：默认/悬停/按下/焦点/禁用/加载/空与错 + 表格与四类反馈（高度取到能拍全第三行，否则四类 Toast 会被裁在折线以下）' },
];

function shoot(chrome: string, url: string, outFile: string, width: number, height: number): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      chrome,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--force-device-scale-factor=1',
        '--virtual-time-budget=5000',
        `--window-size=${width},${height}`,
        `--screenshot=${outFile}`,
        url,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code === 0 && existsSync(outFile)) {
        resolvePromise();
      } else {
        rejectPromise(new Error(`截图失败（退出码 ${code}）：${stderr.slice(-400)}`));
      }
    });
  });
}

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
  try {
    for (const shot of SHOTS) {
      const outFile = join(shotDir, `${shot.name}.png`);
      await shoot(chrome, `${server.url}${shot.path}`, outFile, shot.width, shot.height);
      const size = statSync(outFile).size;
      process.stdout.write(`  ${shot.name}.png  ${shot.width}x${shot.height}  ${size} 字节  —— ${shot.note}\n`);
    }
  } finally {
    await server.close();
  }
}

await main();
