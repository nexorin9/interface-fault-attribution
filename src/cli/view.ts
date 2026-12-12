#!/usr/bin/env node
/**
 * 影响面数据包快照：把本机台账里的结论拼成**界面一次取数**要用的数据包，写成 JSON。
 *
 * ── 两条用途 ────────────────────────────────────────────────────────────
 *
 * 1. **桌面程序的退路**：Electron 里 SQLite 驱动不可用时，
 *    `src/main/ipc.ts` 自动退到这份快照（并在界面上标出「归因快照 + 生成时刻」）。
 * 2. **界面截图台架的数据来源**：`scripts/shoot-ui.ts` 把同一份数据放进
 *    `out/renderer/impact-view.json`，截图拍到的是**真台账**，不是手写样例。
 *
 * ── 口径纪律 ────────────────────────────────────────────────────────────
 *
 * 快照里的行与导出的影响面清单 CSV **逐字段同值**（同一个 `collectImpact`），
 * 所以「界面显示几笔」与「导出清单几笔」永远一致。
 *
 * 用法：
 *   node src/cli/view.ts [--db <台账文件>] [--out <JSON 文件>]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildImpactDataset } from '../ledger/impact-dataset.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';
import { probeSources } from '../ledger/source-health.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface ViewOptions {
  dbFile: string;
  outFile: string;
}

function parseArgs(argv: readonly string[]): ViewOptions {
  const options: ViewOptions = {
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    outFile: join(PROJECT_ROOT, 'out/impact-view.json'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`参数 ${arg} 缺少取值`);
      }
      i += 1;
      return value;
    };
    if (arg === '--db') options.dbFile = resolve(next());
    else if (arg === '--out') options.outFile = resolve(next());
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const { driver, driverName } = await openLedger(options.dbFile);
  const ledger = new Ledger(driver, driverName);
  const dataset = buildImpactDataset(ledger, {
    now: new Date().toISOString(),
    ledgerPath: options.dbFile,
    sources: probeSources(),
  });
  driver.close();

  const target = isAbsolute(options.outFile) ? options.outFile : resolve(options.outFile);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(dataset, null, 2)}\n`, 'utf8');

  const byVerdict: Record<string, number> = {};
  for (const row of dataset.rows) byVerdict[row.verdict] = (byVerdict[row.verdict] ?? 0) + 1;
  const verdictText = Object.entries(byVerdict)
    .map(([verdict, count]) => `${verdict} ${count}`)
    .join(' · ');

  process.stdout.write(`[快照] ${target}\n`);
  process.stdout.write(`[台账] ${options.dbFile}（驱动 ${driverName}）\n`);
  process.stdout.write(`[数据] 事件 ${dataset.ledger_events} · 清单行 ${dataset.rows.length} · ${verdictText}\n`);
  for (const source of dataset.sources) {
    process.stdout.write(`[源] ${source.label} · ${source.state}${source.reason ? ` · ${source.reason}` : ''}\n`);
  }
  for (const warning of dataset.warnings) {
    process.stdout.write(`[告警] ${warning}\n`);
  }
}

await main();
