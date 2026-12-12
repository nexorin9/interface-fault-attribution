#!/usr/bin/env node
/**
 * 掩码审计体检（写回与闭环⑤ · 任务 34）。
 *
 * 这条命令回答两个问题：
 *
 * ```
 *   npm run mask:audit
 *        「这台机器上掩过多少患者明细、按什么类别掩的、在哪些字段上掩的」
 *
 *   npm run mask:audit -- --scan out
 *        「发出去的导出物里还有没有没掩干净的原始值」
 * ```
 *
 * ── 为什么要有这条命令 ──────────────────────────────────────────────────
 *
 * 掩码是**看不见**的安全措施：做对了没人夸，做错了没人知道。
 * 所以必须留两个可复核的口子：
 *
 * 1. **掩了多少**（台账 `mask_audits` 表）：只记类别与条数，不记原值；
 * 2. **还剩多少没掩**（`--scan` 独立复检）：用规则重新扫一遍产物，
 *    还能匹配上的就是漏网的。
 *
 * 复检**不依赖写入方自证**：扫描用的是掩码规则本身，
 * 而掩码会把值的形状打断（`110101********8888` 不再是 18 位连续数字），
 * 所以「还能被规则匹配上」= 「这里没掩干净」。
 *
 * 用法：
 *   node src/cli/mask-audit.ts [--db <file>] [--scan <目录>] [--limit <n>]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanResidualIdentifiers, scanResidualJson } from '../masking.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface MaskAuditCliOptions {
  dbFile: string;
  scanDir?: string | undefined;
  limit: number;
}

function parseArgs(argv: readonly string[]): MaskAuditCliOptions {
  const options: MaskAuditCliOptions = {
    dbFile: `${PROJECT_ROOT}data/attribution.sqlite`,
    limit: 20,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--db':
        options.dbFile = next();
        break;
      case '--scan':
        options.scanDir = next();
        break;
      case '--limit':
        options.limit = Number(next());
        break;
      default:
        throw new Error(`未知参数 ${arg}`);
    }
  }
  return options;
}

/** 递归列出目录下的文本文件（导出物一般是 .csv / .json / .md）。 */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...listFiles(path));
    else if (/\.(csv|json|md|txt|log)$/i.test(name)) out.push(path);
  }
  return out;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const { driver, driverName } = await openLedger(options.dbFile);
  const ledger = new Ledger(driver, driverName);

  try {
    const totals = ledger.maskAuditTotals();
    const rows = ledger.listMaskAudits();
    const total = Object.values(totals).reduce((sum, item) => sum + item.count, 0);
    const categories = Object.entries(totals)
      .map(([, item]) => `${item.label} ${item.count}`)
      .join(' · ');

    console.log(
      `[掩码审计] 台账 ${options.dbFile} · 驱动 ${driverName} · ` +
        `已掩 ${total} 条 / ${Object.keys(totals).length} 类`,
    );
    console.log(`  ${categories === '' ? '（本机还没有掩过任何患者明细）' : categories}`);

    if (rows.length > 0) {
      console.log(`[明细] 最近 ${Math.min(options.limit, rows.length)} 条（只记类别与条数，不记原值）`);
      for (const row of rows.slice(-options.limit)) {
        const scope = row.event_fp === '' ? '（整份产物）' : row.event_fp;
        console.log(`  ${row.masked_at} · ${row.source} · ${row.label} ${row.count} 条 · ${scope}`);
      }
    }

    if (options.scanDir !== undefined) {
      const files = listFiles(options.scanDir);
      const residuals: Array<{ file: string; label: string; count: number }> = [];
      for (const file of files) {
        const text = readFileSync(file, 'utf8');
        // JSON 产物按结构复检（字段名也算依据），其余按纯文本扫。
        const hits = file.endsWith('.json') ? scanResidualJson(text) : scanResidualIdentifiers(text);
        for (const hit of hits) residuals.push({ file, label: hit.label, count: hit.count });
      }
      const totalResidual = residuals.reduce((sum, item) => sum + item.count, 0);
      console.log(
        `[复检] 扫描 ${options.scanDir} · 文件 ${files.length} 个 · ` +
          `残留未掩患者明细 ${totalResidual} 处`,
      );
      for (const item of residuals.slice(0, 20)) {
        console.log(`  ${item.file} · ${item.label} ${item.count} 处`);
      }
      if (totalResidual > 0) {
        console.log('[告警] 产物里还有没掩干净的原始值，先查清来源再发出去');
        process.exitCode = 1;
      }
    }
  } finally {
    ledger.close();
  }
}

main().catch((error: unknown) => {
  console.error(`[失败] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
