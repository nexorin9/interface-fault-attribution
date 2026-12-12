#!/usr/bin/env node
/**
 * 脏行矩阵评测（取数适配层①深化 · 任务 26）。
 *
 * 这是**运维排障通道**的一条子命令。它回答值班工程师每天问的两句话：
 *
 * 1. 「这批网关日志脏在哪？」—— 按脏形态分类计数；
 * 2. 「脏行有没有造出假归属？」—— 每一行归一后抽到的业务单号都在这一屏上。
 *
 * ```
 *   网关日志投递目录 / 脏行矩阵夹具
 *        │
 *        ├─ 解析层：按行探测编码 → 多行堆栈续行合并 → 半行截断跳过
 *        │      └─ 逐行分类：跳过（skip）/ 归一（normalize）
 *        │
 *        ├─ 脏行护栏：缺关键字段、单号位空值的行不得被抽成业务单号
 *        │
 *        ├─ 脏形态统计 ⇒ 运行指标（dirty_rows_total / dirty_rows.<形态> / dirty_rows_ratio）
 *        │
 *        └─ 报告：out/dirty-matrix-report.md
 * ```
 *
 * 用法：
 *   node src/cli/dirty.ts [--dir <矩阵目录>] [--db <file>] [--out <file.md>] [--no-db]
 *
 * 默认矩阵目录是 `tests/samples/dirty/`（每类脏行一个夹具 + 一份期望解析结果清单）。
 * 指向真实投递目录时，矩阵评测会跳过（那里没有 EXPECTED.json），只出脏行统计。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describeDirtyStats,
  evaluateDirtyMatrix,
  renderDirtyMatrixMarkdown,
} from '../adapters/file-drop/fixtures.ts';
import { dirtyMetricRows, emptyDirtyStats, summarizeDirty } from '../adapters/file-drop/dirty.ts';
import { parseGatewayLog } from '../adapters/file-drop/parse.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface DirtyOptions {
  dir: string;
  dbFile: string;
  outFile: string;
  useDb: boolean;
}

function parseArgs(argv: readonly string[]): DirtyOptions {
  const options: DirtyOptions = {
    dir: join(PROJECT_ROOT, 'tests/samples/dirty'),
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    outFile: join(PROJECT_ROOT, 'out/dirty-matrix-report.md'),
    useDb: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--dir') options.dir = resolve(next());
    else if (arg === '--db') options.dbFile = resolve(next());
    else if (arg === '--out') options.outFile = resolve(next());
    else if (arg === '--no-db') options.useDb = false;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/dirty.ts [--dir <矩阵目录>] [--db <file>] [--out <file.md>] [--no-db]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(options.dir)) {
    throw new Error(`目录不存在: ${options.dir}`);
  }

  const recordedAt = new Date().toISOString();
  const lines: string[] = [];

  // ── 一、脏行矩阵评测（有 EXPECTED.json 时） ────────────────────────────
  const hasManifest = existsSync(join(options.dir, 'EXPECTED.json'));
  if (hasManifest) {
    const report = evaluateDirtyMatrix(options.dir);
    lines.push(`[矩阵] 清单 ${report.version} · 用例 ${report.total} · 通过 ${report.passed} · 失败 ${report.failed}`);
    for (const item of report.cases) {
      const flag = item.ok ? '通过' : '不通过';
      lines.push(
        `  ${item.id} ${item.file} · ${item.label} · 记录 ${item.actual_records}/${item.expected_records} · ${flag}`,
      );
      for (const diff of item.diffs) lines.push(`      ↳ ${diff}`);
    }

    const markdown = renderDirtyMatrixMarkdown(report);
    mkdirSync(dirname(options.outFile), { recursive: true });
    writeFileSync(options.outFile, markdown);
    lines.push(`[报告] ${options.outFile}`);

    // 矩阵命中的脏形态写进运行指标（按文件分别记）。
    if (options.useDb) {
      const opened = await openLedger(options.dbFile);
      const ledger = new Ledger(opened.driver, opened.driverName);
      for (const item of report.cases) {
        const stats = emptyDirtyStats();
        for (const [kind, count] of Object.entries(item.actual_dirty)) {
          stats[kind as keyof typeof stats] = count;
        }
        const rows = dirtyMetricRows(stats, item.file, item.total_lines, recordedAt);
        for (const row of rows) ledger.writeRuntimeMetric(row);
      }
      lines.push(`[指标] 脏行统计已写入 ${options.dbFile}`);
    }

    if (report.failed > 0) {
      process.stderr.write(`脏行矩阵有 ${report.failed} 例不通过\n`);
      process.exitCode = 1;
    }
  } else {
    lines.push(`[矩阵] ${options.dir} 里没有 EXPECTED.json —— 按真实投递目录统计脏行`);
  }

  // ── 二、真实投递目录的脏行统计 ─────────────────────────────────────────
  const logFiles = readdirSync(options.dir)
    .filter((name) => name.endsWith('.log'))
    .sort();
  if (logFiles.length > 0) {
    const totals = emptyDirtyStats();
    let totalLines = 0;
    for (const name of logFiles) {
      const bytes = new Uint8Array(readFileSync(join(options.dir, name)));
      const parsed = parseGatewayLog(bytes);
      totalLines += parsed.stats.total_lines;
      for (const kind of Object.keys(totals) as (keyof typeof totals)[]) {
        totals[kind] = (totals[kind] ?? 0) + (parsed.stats.dirty_counts[kind] ?? 0);
      }
    }
    lines.push(`[脏行] 文件 ${logFiles.length} 个 · 总行 ${totalLines} · ${describeDirtyStats(totals)}`);
    lines.push(`[脏行] 分类合计 ${summarizeDirty(totals) || '无'}`);
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[脏行] 执行失败：${message}\n`);
  process.exit(1);
});
