#!/usr/bin/env node
/**
 * 归因台账与审计体检（写回与闭环④）：台账查询 + 审计流水 + 崩溃恢复 + 台账导出。
 *
 * 这是**运维排障通道**的一条子命令：回答三个问题 ——
 *
 * ```
 *   归因台账 data/attribution.sqlite
 *        │
 *        ├─ npm run ledger -- --status manual_pending
 *        │      「还有哪些单子挂着没人管」
 *        ├─ npm run ledger -- --event <event_fp>
 *        │      「这一个事件的完整过程：取证 → 判定 → 复核 → 确认 → 提交 → 回执」
 *        ├─ npm run ledger -- --audit
 *        │      「这段时间都发生过什么、谁做的」
 *        └─ npm run ledger -- --recover
 *               「进程被杀之后重启，东西还在不在」
 * ```
 *
 * 用法：
 *   node src/cli/ledger.ts [--db <file>] [--event <event_fp>] [--interface <code>]
 *                          [--status <code|中文>] [--from <时间>] [--to <时间>]
 *                          [--audit] [--audit-action <码>] [--recover]
 *                          [--export <csv 路径>] [--limit <n>]
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUDIT_ACTION_LABELS, describeAuditEntry, type AuditAction } from '../ledger/audit.ts';
import { exportLedgerCsv, queryLedger, type LedgerQueryRow } from '../ledger/query.ts';
import { describeRecovery, recoverLedger } from '../ledger/recovery.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface LedgerCliOptions {
  dbFile: string;
  event_fp?: string | undefined;
  interface_code?: string | undefined;
  status?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  showAudit: boolean;
  auditAction?: string | undefined;
  recover: boolean;
  exportPath?: string | undefined;
  limit?: number | undefined;
}

function parseArgs(argv: readonly string[]): LedgerCliOptions {
  const options: LedgerCliOptions = {
    dbFile: `${PROJECT_ROOT}data/attribution.sqlite`,
    showAudit: false,
    recover: false,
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
      case '--event':
        options.event_fp = next();
        break;
      case '--interface':
        options.interface_code = next();
        break;
      case '--status':
        options.status = next();
        break;
      case '--from':
        options.from = next();
        break;
      case '--to':
        options.to = next();
        break;
      case '--audit':
        options.showAudit = true;
        break;
      case '--audit-action':
        options.auditAction = next();
        options.showAudit = true;
        break;
      case '--recover':
        options.recover = true;
        break;
      case '--export':
        options.exportPath = next();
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

function printRow(row: LedgerQueryRow): void {
  const parts = [
    `事件 ${row.event_fp}`,
    `接口 ${row.interface_code}`,
    `单号 ${row.business_key === '' ? '（无主）' : row.business_key}`,
    `判定 ${row.verdict}`,
    `状态 ${row.status}`,
  ];
  if (row.confirmed_by !== '') parts.push(`确认人 ${row.confirmed_by}`);
  if (row.submitted_at !== '') parts.push(`提交 ${row.submitted_at}`);
  if (row.ticket_id !== '') parts.push(`工单 ${row.ticket_id}`);
  if (row.receipt_code !== '') parts.push(`回执 ${row.receipt_code}`);
  parts.push(`审计 ${row.audit_count} 条`);
  console.log(`  ${parts.join(' · ')}`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const { driver, driverName } = await openLedger(options.dbFile);
  const ledger = new Ledger(driver, driverName);

  try {
    const migrations = ledger.migrationStatus();
    console.log(
      `[迁移] 版本 ${migrations.version} / 清单最高 ${migrations.latest} · ` +
        `${migrations.up_to_date ? '已是最新' : '有未执行迁移'} · 驱动 ${driverName}`,
    );

    if (options.recover) {
      const report = recoverLedger(ledger);
      console.log(describeRecovery(report));
      if (report.requeue_inbox.length > 0) {
        console.log(`[待重入队] 入站 ${report.requeue_inbox.length} 条（重跑有幂等键，不会重复派单）`);
        for (const item of report.requeue_inbox.slice(0, 5)) {
          console.log(`  · ${item.source} · ${item.reason_code}`);
        }
      }
    }

    const rows = queryLedger(ledger, {
      event_fp: options.event_fp,
      interface_code: options.interface_code,
      status: options.status,
      from: options.from,
      to: options.to,
      limit: options.limit,
    });

    const filterText = [
      options.event_fp === undefined ? '' : `事件 ${options.event_fp}`,
      options.interface_code === undefined ? '' : `接口 ${options.interface_code}`,
      options.status === undefined ? '' : `状态 ${options.status}`,
      options.from === undefined ? '' : `起 ${options.from}`,
      options.to === undefined ? '' : `止 ${options.to}`,
    ]
      .filter((part) => part !== '')
      .join(' · ');
    console.log(`[查询] ${filterText === '' ? '全部' : filterText} · 命中 ${rows.length} 条`);
    for (const row of rows.slice(0, 20)) printRow(row);
    if (rows.length > 20) console.log(`  …… 另有 ${rows.length - 20} 条（用 --limit 调整）`);

    if (options.showAudit) {
      const action = options.auditAction as AuditAction | undefined;
      const entries = ledger.listAuditEntries({
        event_fp: options.event_fp,
        action,
        from: options.from,
        to: options.to,
        limit: options.limit ?? 50,
      });
      const byAction = ledger.audit().countByAction();
      const summary = Object.entries(byAction)
        .map(([key, count]) => `${AUDIT_ACTION_LABELS[key as AuditAction] ?? key} ${count}`)
        .join(' · ');
      console.log(`[审计] 共 ${ledger.countAuditEntries()} 条 · ${summary === '' ? '暂无' : summary}`);
      for (const entry of entries.slice(-20)) console.log(`  ${describeAuditEntry(entry)}`);
    }

    if (options.exportPath !== undefined) {
      mkdirSync(dirname(options.exportPath), { recursive: true });
      exportLedgerCsv(options.exportPath, rows);
      console.log(`[导出] 归因台账 ${rows.length} 行 → ${options.exportPath}`);
    }
  } finally {
    ledger.close();
  }
}

main().catch((error: unknown) => {
  console.error(`[失败] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
