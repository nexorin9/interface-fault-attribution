#!/usr/bin/env node
/**
 * 影响面清单导出（归属索引引擎⑪）：归因台账 ⇒《接口故障影响面清单》CSV / JSON。
 *
 * 这是**运维排障通道**的一条子命令：把台账里的归因结论导出成能直接
 * 带走的东西 —— 贴进院内 ITSM 工单、发给厂商对接人、放进科务会复盘材料。
 *
 * ```
 *   归因台账 data/attribution.sqlite
 *        │  事件 + 归属边 + 事件判定 + 影响面结论 + 人工复核
 *        ▼
 *   npm run export -- [--interface IF_SETTLE_UPLOAD] [--status manual_pending]
 *        │
 *        ├─ 固定八列：事件指纹 / 接口编码 / 业务单号 / 判定 / 置信度 / 依据 / 证据定位 / 状态
 *        ├─ 行数与台账对账（对不上当场报出来）
 *        ├─ 过滤条件写进文件名（发出去也知道是哪个范围）
 *        └─ 患者可识别明细在离开本机前掩码
 * ```
 *
 * 用法：
 *   node src/cli/export.ts [--db <file>] [--out-dir <dir>] [--format csv|json|both]
 *                           [--event <event_fp>] [--interface <code>] [--status <code|中文>]
 *                           [--stamp <iso>]
 */
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describeExportMask,
  exportImpactList,
  IMPACT_STATUS,
  IMPACT_STATUS_LABELS,
  normalizeStatus,
  type ExportFilter,
} from '../ledger/export.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface ExportCliOptions {
  dbFile: string;
  outDir: string;
  formats: ('csv' | 'json')[];
  filter: ExportFilter;
  stamp?: string | undefined;
}

function parseArgs(argv: readonly string[]): ExportCliOptions {
  const options: ExportCliOptions = {
    dbFile: `${PROJECT_ROOT}data/attribution.sqlite`,
    outDir: `${PROJECT_ROOT}out`,
    formats: ['csv', 'json'],
    filter: {},
    stamp: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--db') options.dbFile = next();
    else if (arg === '--out-dir') options.outDir = next();
    else if (arg === '--event') options.filter.event_fp = next();
    else if (arg === '--interface') options.filter.interface_code = next();
    else if (arg === '--status') {
      const raw = next();
      const status = normalizeStatus(raw);
      if (status === undefined) {
        const known = Object.entries(IMPACT_STATUS_LABELS)
          .map(([code, label]) => `${code}（${label}）`)
          .join(' / ');
        throw new Error(`--status 非法：${raw}（可选 ${known}）`);
      }
      options.filter.status = status;
    } else if (arg === '--format') {
      const raw = next();
      if (raw === 'csv') options.formats = ['csv'];
      else if (raw === 'json') options.formats = ['json'];
      else if (raw === 'both') options.formats = ['csv', 'json'];
      else throw new Error(`--format 非法：${raw}（可选 csv / json / both）`);
    } else if (arg === '--stamp') options.stamp = next();
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/export.ts [--db <file>] [--out-dir <dir>] [--format csv|json|both]\n' +
          '                          [--event <event_fp>] [--interface <code>] [--status <code|中文>]\n' +
          '                          [--stamp <iso>]\n',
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
  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);

  const result = exportImpactList(ledger, {
    filter: options.filter,
    out_dir: options.outDir,
    formats: options.formats,
    now: options.stamp,
    bom: true,
  });

  const filterText =
    Object.entries(result.reconciliation).length === 0
      ? '无过滤'
      : [
          options.filter.event_fp ? `事件 ${options.filter.event_fp}` : '',
          options.filter.interface_code ? `接口 ${options.filter.interface_code}` : '',
          options.filter.status
            ? `状态 ${options.filter.status}（${IMPACT_STATUS_LABELS[options.filter.status as keyof typeof IMPACT_STATUS_LABELS]}）`
            : '',
        ]
          .filter((part) => part !== '')
          .join(' · ') || '无过滤';

  const filtered =
    options.filter.event_fp !== undefined ||
    options.filter.interface_code !== undefined ||
    options.filter.status !== undefined;

  process.stdout.write(
    `[导出] 影响面清单 ${result.rows} 行 · 过滤 ${filterText}\n`,
  );
  process.stdout.write(
    `[对账] 台账事件 ${result.reconciliation.ledger_events} · 导出行 ${result.reconciliation.exported_rows} · ` +
      (filtered
        ? '已按过滤条件筛选（不与全量对账）'
        : result.reconciliation.matched
          ? '一致'
          : '不一致（导出物不可信）') +
      '\n',
  );
  process.stdout.write(`[掩码] ${describeExportMask(result.mask_audit)}\n`);
  if (result.warnings.length > 0) {
    process.stdout.write(`[告警] ${result.warnings.length} 条（单行失败不中断整批）\n`);
    for (const warning of result.warnings.slice(0, 5)) process.stdout.write(`  · ${warning}\n`);
  }
  if (result.csv_path) process.stdout.write(`[产物] ${relative(PROJECT_ROOT, result.csv_path)}\n`);
  if (result.json_path) process.stdout.write(`[产物] ${relative(PROJECT_ROOT, result.json_path)}\n`);

  ledger.close();
  if (!result.reconciliation.matched && options.filter.event_fp === undefined && options.filter.interface_code === undefined && options.filter.status === undefined) {
    process.stderr.write('导出行数与台账事件数对不上，请检查导出链路\n');
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`导出失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
