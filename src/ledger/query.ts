/**
 * 归因台账查询与导出（写回与闭环④ · 任务 33）。
 *
 * ── 与影响面清单的区别 ──────────────────────────────────────────────────
 *
 * | | 影响面清单（`src/ledger/export.ts`） | 归因台账（本文） |
 * |---|---|---|
 * | 给谁看 | 科室 / 厂商 / 科务会 | 信息科自己 / 飞检 / 内审 |
 * | 回答 | 这次故障影响了哪几笔单据 | 这件事是谁在什么时候怎么处理的 |
 * | 列 | 固定八列（判定 + 依据 + 证据定位） | 固定十二列（**多确认人 / 提交时间 / 回执号 / 审计条数**） |
 * | 过滤 | 事件 / 接口 / 处置状态 | 事件 / 接口 / 状态 / **时间区间** |
 *
 * 两份清单**行数口径一致**（都是台账事件数），但列不同：影响面清单是结论，
 * 归因台账是**过程与责任人**。
 *
 * ── 四类查询 ────────────────────────────────────────────────────────────
 *
 * | 过滤 | 回答 |
 * |---|---|
 * | 按事件 | 这一个事件的全过程（取证 → 判定 → 复核 → 确认 → 提交 → 回执） |
 * | 按接口 | 这条接口这段时间出过哪些事 |
 * | 按状态 | 还有哪些单子挂在「待人工 / 待复核」上没人管 |
 * | 按时间区间 | 夜班那 8 小时里到底处理了什么 |
 *
 * ── 导出纪律 ────────────────────────────────────────────────────────────
 *
 * 1. **列固定**：十二列不多不少，列名一字不改；
 * 2. **时间戳统一**：日期时间一律 `YYYY-MM-DD HH:mm`（院内看表习惯）；
 * 3. **定位串不动**：证据定位串 `文件名:行号` 原样带走，掩码只动内容不动锚点。
 */

import { writeFileSync } from 'node:fs';
import { resolveImpactStatus, type ImpactStatus } from './export.ts';
import type { Ledger } from './repo.ts';

/** 归因台账导出的固定列（十二列）。 */
export const LEDGER_EXPORT_COLUMNS = [
  { key: 'event_fp', header: '事件指纹' },
  { key: 'interface_code', header: '接口编码' },
  { key: 'business_key', header: '业务单号' },
  { key: 'verdict', header: '判定' },
  { key: 'status', header: '状态' },
  { key: 'confirmed_by', header: '确认人' },
  { key: 'confirmed_at', header: '确认时间' },
  { key: 'submitted_at', header: '提交时间' },
  { key: 'ticket_id', header: '工单号' },
  { key: 'receipt_code', header: '回执码' },
  { key: 'evidence_locators', header: '证据定位' },
  { key: 'audit_count', header: '审计条数' },
] as const;

/** 导出列的 key（类型安全用）。 */
export type LedgerExportColumnKey = (typeof LEDGER_EXPORT_COLUMNS)[number]['key'];

/** 导出的中文表头（按固定顺序）。 */
export const LEDGER_EXPORT_HEADERS: readonly string[] = LEDGER_EXPORT_COLUMNS.map(
  (column) => column.header,
);

/** 一行归因台账记录。字段与 `LEDGER_EXPORT_COLUMNS` 一一对应。 */
export interface LedgerQueryRow {
  event_fp: string;
  interface_code: string;
  business_key: string;
  verdict: string;
  status: ImpactStatus;
  confirmed_by: string;
  confirmed_at: string;
  submitted_at: string;
  ticket_id: string;
  receipt_code: string;
  evidence_locators: string;
  audit_count: number;
  /** 事件发生时刻（ISO8601；不导出，供界面与排序用）。 */
  occurred_at: string;
}

/** 查询过滤条件（四类查询共用）。 */
export interface LedgerQueryFilter {
  /** 按事件指纹过滤。 */
  event_fp?: string | undefined;
  /** 按接口编码过滤。 */
  interface_code?: string | undefined;
  /** 按处置状态过滤（状态码或中文标签都认）。 */
  status?: string | undefined;
  /** 起始时刻（含，ISO8601 或 `YYYY-MM-DD HH:mm`）。 */
  from?: string | undefined;
  /** 结束时刻（含，ISO8601 或 `YYYY-MM-DD HH:mm`）。 */
  to?: string | undefined;
  /** 最多返回条数。 */
  limit?: number | undefined;
}

/**
 * 归一化时间输入。
 *
 * 院内习惯写 `2026-12-10 08:30`，机器习惯写 `2026-12-10T08:30:00.000Z`；
 * 两种都收，统一成可比较的 ISO 串。
 *
 * @param value 时间输入
 */
export function normalizeTimeInput(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(trimmed)) return trimmed.replace(' ', 'T') + ':00.000Z';
  return trimmed;
}

/**
 * 时间显示：`YYYY-MM-DD HH:mm`。
 *
 * @param iso ISO8601 串
 */
export function formatLedgerTime(iso: string | undefined): string {
  if (iso === undefined || iso.trim() === '') return '';
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  if (match) return `${match[1]} ${match[2]}`;
  return iso;
}

/**
 * 按事件 / 接口 / 状态 / 时间区间查询归因台账。
 *
 * @param ledger 台账
 * @param filter 过滤条件
 */
export function queryLedger(ledger: Ledger, filter: LedgerQueryFilter = {}): LedgerQueryRow[] {
  const events = ledger.listEvents();
  const attributions = ledger.listAttributionRows();
  const verdicts = new Map(ledger.listVerdicts().map((row) => [row.event_fp, row]));
  const tickets = ledger.listEventTicketMap();
  const evidenceRows = ledger.listEvidenceRows();
  const confirmations = ledger.listConfirmations();
  const submissions = ledger.listSubmissions();
  const auditEntries = ledger.listAuditEntries();

  const latestConfirmation = new Map<string, (typeof confirmations)[number]>();
  for (const item of confirmations) {
    const previous = latestConfirmation.get(item.event_fp);
    if (!previous || previous.confirmed_at <= item.confirmed_at) latestConfirmation.set(item.event_fp, item);
  }
  const latestSubmission = new Map<string, (typeof submissions)[number]>();
  for (const item of submissions) {
    const previous = latestSubmission.get(item.event_fp);
    if (!previous || previous.submitted_at <= item.submitted_at) latestSubmission.set(item.event_fp, item);
  }
  const auditCount = new Map<string, number>();
  for (const entry of auditEntries) {
    auditCount.set(entry.event_fp, (auditCount.get(entry.event_fp) ?? 0) + 1);
  }
  const locatorsByEvent = new Map<string, string[]>();
  for (const row of evidenceRows) {
    const list = locatorsByEvent.get(row.event_fp) ?? [];
    if (!list.includes(row.locator)) list.push(row.locator);
    locatorsByEvent.set(row.event_fp, list);
  }
  const keysByEvent = new Map<string, string[]>();
  for (const row of attributions) {
    const list = keysByEvent.get(row.event_fp) ?? [];
    list.push(row.business_key);
    keysByEvent.set(row.event_fp, list);
  }

  const from = normalizeTimeInput(filter.from);
  const to = normalizeTimeInput(filter.to);
  const statusFilter = resolveStatusFilter(filter.status);
  const rows: LedgerQueryRow[] = [];

  for (const event of events) {
    if (filter.event_fp !== undefined && filter.event_fp !== '' && event.event_fp !== filter.event_fp) {
      continue;
    }
    if (
      filter.interface_code !== undefined &&
      filter.interface_code !== '' &&
      event.interface_code !== filter.interface_code
    ) {
      continue;
    }
    if (from !== undefined && event.occurred_at < from) continue;
    if (to !== undefined && event.occurred_at > to) continue;

    const verdict = verdicts.get(event.event_fp);
    const review = ledger.getLatestManualReview(event.event_fp);
    const ticketId = tickets[event.event_fp];
    const effectiveVerdict = verdict?.verdict ?? (event.orphan_reason ? 'orphan' : 'pending_review');
    const status = resolveImpactStatus({
      verdict: effectiveVerdict,
      has_ticket: ticketId !== undefined,
      has_review: review !== undefined,
    });
    if (statusFilter !== undefined && status !== statusFilter) continue;

    const confirmation = latestConfirmation.get(event.event_fp);
    const submission = latestSubmission.get(event.event_fp);
    const attributed = keysByEvent.get(event.event_fp) ?? [];

    rows.push({
      event_fp: event.event_fp,
      interface_code: event.interface_code,
      business_key: attributed.join(' | '),
      verdict: effectiveVerdict,
      status,
      confirmed_by: confirmation?.confirmed_by ?? review?.reviewed_by ?? '',
      confirmed_at: formatLedgerTime(confirmation?.confirmed_at),
      submitted_at: formatLedgerTime(submission?.submitted_at),
      ticket_id: ticketId ?? submission?.ticket_id ?? '',
      receipt_code: submission?.receipt_code ?? '',
      evidence_locators: (locatorsByEvent.get(event.event_fp) ?? []).join('；'),
      audit_count: auditCount.get(event.event_fp) ?? 0,
      occurred_at: event.occurred_at,
    });
  }

  rows.sort((a, b) => (a.occurred_at < b.occurred_at ? 1 : a.occurred_at > b.occurred_at ? -1 : 0));
  return filter.limit !== undefined && filter.limit > 0 ? rows.slice(0, Math.floor(filter.limit)) : rows;
}

/**
 * 把状态过滤条件（状态码或中文标签）解析成状态码。
 *
 * **不认识的过滤值一律不过滤**（返回 `undefined`）——
 * 与其悄悄导出一份「按某状态筛的」但其实没筛过的清单，
 * 不如原样导全部、让调用方自己看见过滤条件没生效。
 *
 * @param value 状态码或中文标签
 */
export function resolveStatusFilter(value: string | undefined): ImpactStatus | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const raw = value.trim();
  const known: ImpactStatus[] = ['dispatched', 'reviewed', 'manual_pending', 'no_action', 'pending_review'];
  const labels: Record<string, ImpactStatus> = {
    已派单: 'dispatched',
    已复核: 'reviewed',
    待人工: 'manual_pending',
    无需动作: 'no_action',
    待复核: 'pending_review',
  };
  if (labels[raw] !== undefined) return labels[raw];
  if ((known as string[]).includes(raw)) return raw as ImpactStatus;
  return undefined;
}

/**
 * CSV 字段转义（RFC 4180）。
 *
 * @param value 字段值
 */
export function ledgerCsvEscape(value: string): string {
  if (!/[",\n\r]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * 渲染归因台账 CSV（固定十二列）。
 *
 * @param rows 台账行
 * @param bom 是否带 UTF-8 BOM
 */
export function toLedgerCsv(rows: readonly LedgerQueryRow[], bom = false): string {
  const lines: string[] = [LEDGER_EXPORT_HEADERS.join(',')];
  for (const row of rows) {
    lines.push(
      [
        row.event_fp,
        row.interface_code,
        row.business_key,
        row.verdict,
        row.status,
        row.confirmed_by,
        row.confirmed_at,
        row.submitted_at,
        row.ticket_id,
        row.receipt_code,
        row.evidence_locators,
        String(row.audit_count),
      ]
        .map((value) => ledgerCsvEscape(String(value)))
        .join(','),
    );
  }
  const text = `${lines.join('\n')}\n`;
  return bom ? `﻿${text}` : text;
}

/**
 * 导出归因台账 CSV 到文件。
 *
 * @param path 目标路径
 * @param rows 台账行
 * @param bom 是否带 UTF-8 BOM
 */
export function exportLedgerCsv(path: string, rows: readonly LedgerQueryRow[], bom = true): string {
  writeFileSync(path, toLedgerCsv(rows, bom), 'utf8');
  return path;
}
