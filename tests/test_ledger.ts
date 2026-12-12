/**
 * 归因台账与审计（写回与闭环④ · 任务 33）。
 *
 * 覆盖任务 steps 点名的五组：
 *
 * 1. **全链路落库** —— 事件 / 证据行 / 归属边 / 结论 / 确认人 / 提交时间 / 回执号 / 模型调用元数据
 *    全部落本机 SQLite；
 * 2. **四类查询** —— 按事件 / 接口 / 状态 / 时间区间；
 * 3. **导出列固定** —— 十二列不多不少，列名一字不改；
 * 4. **重启恢复** —— 进程被杀后重启，已落库的边与状态可恢复，在途项进待处理队列；
 * 5. **审计流水完整** —— 七类关键动作都留下操作者 / 时刻 / 前后值。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AUDIT_ACTIONS,
  REQUIRED_AUDIT_ACTIONS,
  parseAuditValue,
  serializeAuditValue,
} from '../src/ledger/audit.ts';
import { MIGRATIONS } from '../src/ledger/migrations/index.ts';
import { applyMigrations } from '../src/ledger/migrate.ts';
import {
  LEDGER_EXPORT_COLUMNS,
  LEDGER_EXPORT_HEADERS,
  exportLedgerCsv,
  normalizeTimeInput,
  queryLedger,
  toLedgerCsv,
} from '../src/ledger/query.ts';
import { describeRecovery, recoverLedger } from '../src/ledger/recovery.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));

let workDir: string;
let dbFile: string;
let ledger: Ledger;

const NOW = '2026-12-10T03:00:00.000Z';

async function open(path: string): Promise<Ledger> {
  const { driver, driverName } = await openLedger(path);
  return new Ledger(driver, driverName);
}

/** 造一笔完整事实：事件 + 证据行 + 归属边 + 路由判定。 */
function seedEvent(
  target: Ledger,
  event_fp: string,
  interface_code: string,
  business_key: string,
  occurred_at: string,
): void {
  target.transaction(() => {
    target.writeEvent(
      {
        event_fp,
        interface_code,
        request_serial: 'REQ20261210000001',
        error_code: 'ORA-12541',
        occurred_at,
        business_keys: [business_key],
        evidence_refs: [],
      },
      NOW,
    );
    target.writeEvidenceRefs(event_fp, [
      {
        source: 'gateway-log',
        locator: `gateway-2026-12-10.log:${business_key.slice(-1)}`,
        snippet: 'ORA-12541 TNS:no listener',
        encoding: 'utf-8',
      },
    ]);
    target.writeEventState(event_fp, 'settled', '归属唯一', undefined, NOW);
    target.writeAttribution(event_fp, business_key, 'settled', NOW);
  });
}

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'ifa-ledger-'));
  dbFile = join(workDir, 'attribution.sqlite');
  ledger = await open(dbFile);
});

afterEach(() => {
  try {
    ledger.close();
  } catch {
    // 台账可能已在用例里关掉。
  }
  rmSync(workDir, { recursive: true, force: true });
});

describe('迁移脚本', () => {
  it('迁移可重复执行：跑两遍不报错、版本台账只记一次', async () => {
    // 直接拿驱动（不经 `Ledger` 门面）⇒ 迁移还没跑过。
    const { driver, driverName } = await openLedger(join(workDir, 'migrate.sqlite'));
    const first = applyMigrations(driver, MIGRATIONS, NOW);
    expect(first.applied).toBe(MIGRATIONS.length);
    const second = applyMigrations(driver, MIGRATIONS, NOW);
    expect(second.applied).toBe(0);
    expect(second.skipped).toBe(MIGRATIONS.length);

    const fresh = new Ledger(driver, driverName);
    expect(fresh.migrationStatus().up_to_date).toBe(true);
    fresh.close();
  });

  it('迁移版本台账记下版本号与执行时刻', () => {
    const records = ledger.listMigrations();
    expect(records.length).toBeGreaterThanOrEqual(MIGRATIONS.length);
    const latest = records[records.length - 1]!;
    expect(latest.version).toBe(MIGRATIONS[MIGRATIONS.length - 1]!.version);
    expect(latest.applied_at).not.toBe('');
  });
});

describe('全链路落库', () => {
  it('事件 / 证据行 / 归属边 / 结论 / 确认人 / 提交时间 / 回执号全部落库', () => {
    seedEvent(ledger, 'fp-fullchain-000001', 'IF_SETTLE_UPLOAD', 'JS20261210000042', NOW);

    ledger.writeVerdict({
      event_fp: 'fp-fullchain-000001',
      business_key: 'JS20261210000042',
      verdict: 'needs_resend',
      confidence: 0.92,
      delivery_state: 'not_landed',
      basis: ['R1', 'R10'],
      evidence: ['gateway-2026-12-10.log:2'],
      reason: '结算清单未落地，需补发',
      failed_step: '发送',
      suggested_action: '派单修复并补发',
      owner_role: '集成岗',
      resend_allowed: true,
      resend_token: 'RT-20261210-0001',
      now: NOW,
    });

    ledger.writeConfirmation({
      event_fp: 'fp-fullchain-000001',
      confirmed_by: '值班工程师张三',
      confirmed_at: '2026-12-10T03:05:00.000Z',
      permit_fingerprint: 'permit0000000001',
      selected_keys: ['JS20261210000042'],
      excluded_keys: [],
      scope_count: 1,
      decision: 'approved',
    });

    ledger.writeSubmission({
      event_fp: 'fp-fullchain-000001',
      attempt: 1,
      confirmed_by: '值班工程师张三',
      request_digest: 'digest-0001',
      endpoint: 'POST /api/v1/tickets',
      status: 'pending',
      submitted_at: '2026-12-10T03:06:00.000Z',
    });
    ledger.recordReceipt({
      event_fp: 'fp-fullchain-000001',
      ticket_id: 'TK-2026-0012',
      receipt_code: 'RCPT-OK',
      confirmed_by: '值班工程师张三',
      submitted_at: '2026-12-10T03:06:05.000Z',
    });

    // 事实层
    expect(ledger.countEvents()).toBe(1);
    expect(ledger.countEvidenceRefs()).toBe(1);
    expect(ledger.countAttributions()).toBe(1);
    expect(ledger.countVerdicts()).toBe(1);
    expect(ledger.countConfirmations()).toBe(1);
    expect(ledger.countSubmissions()).toBe(1);

    // 确认人 / 提交时间 / 回执号都能查回来
    const confirmation = ledger.getLatestConfirmation('fp-fullchain-000001');
    expect(confirmation?.confirmed_by).toBe('值班工程师张三');
    expect(confirmation?.selected_keys).toEqual(['JS20261210000042']);
    const submission = ledger.getLatestSubmission('fp-fullchain-000001');
    expect(submission?.submitted_at).toBe('2026-12-10T03:06:00.000Z');
    expect(submission?.status).toBe('ok');
    expect(submission?.ticket_id).toBe('TK-2026-0012');
    expect(submission?.receipt_code).toBe('RCPT-OK');
  });

  it('没有确认人的确认写不进去', () => {
    expect(() =>
      ledger.writeConfirmation({
        event_fp: 'fp-no-confirmer',
        confirmed_by: '   ',
        confirmed_at: NOW,
      }),
    ).toThrow(/确认人/);
  });

  it('模型调用元数据落库（模板版本 / token / 是否降级 / 被拒答条数）', () => {
    ledger.writeModelCall({
      event_fp: 'fp-model-000001',
      model: 'stub-model',
      base_url_host: '127.0.0.1',
      base_url_path: '/v1',
      item_count: 2,
      duration_ms: 120,
      prompt_tokens: 100,
      completion_tokens: 65,
      total_tokens: 165,
      degraded: 0,
      fatal: 0,
      prompt_version: 'attribution-verdict/2026-12-10.v1',
      retry_count: 0,
      rejected_count: 0,
      http_status: 200,
      called_at: NOW,
    });

    expect(ledger.countModelCalls()).toBe(1);
    const row = ledger.listModelCalls('fp-model-000001')[0]!;
    expect(row.model).toBe('stub-model');
    expect(row.total_tokens).toBe(165);
    expect(row.prompt_version).toBe('attribution-verdict/2026-12-10.v1');
    expect(row.degraded).toBe(0);
    expect(row.http_status).toBe(200);

    // 审计流水里也留一行模型调用（事后查得到「哪一版模板出的」）
    const entries = ledger.listAuditEntries({ action: AUDIT_ACTIONS.MODEL_CALL });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.summary).toContain('stub-model');
    expect(parseAuditValue(entries[0]!.after_value).prompt_version).toBe(
      'attribution-verdict/2026-12-10.v1',
    );
  });

  it('提交流水送不出去也留一行（分得清「送出去了」与「以为送出去了」）', () => {
    ledger.writeSubmission({
      event_fp: 'fp-failed-000001',
      status: 'failed',
      error_code: 'ITS-503',
      submitted_at: NOW,
    });
    const rows = ledger.listSubmissions('fp-failed-000001');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('failed');
    expect(rows[0]!.error_code).toBe('ITS-503');
    expect(rows[0]!.ticket_id).toBeNull();
  });
});

describe('审计流水', () => {
  it('七类关键动作都留下操作者 / 时刻 / 前后值', () => {
    seedEvent(ledger, 'fp-audit-000001', 'IF_SETTLE_UPLOAD', 'JS20261210000042', NOW);

    // 归因（writeAttribution 内建）
    ledger.writeAttribution('fp-audit-000001', 'JS20261210000042', 'settled', NOW);
    // 复核
    ledger.writeVerdict({
      event_fp: 'fp-audit-000001',
      business_key: 'JS20261210000042',
      verdict: 'queued',
      confidence: 0.8,
      basis: ['R1'],
      evidence: ['gateway-2026-12-10.log:2'],
      reason: '待处理',
      failed_step: '发送',
      suggested_action: '转人工',
      resend_allowed: false,
      now: NOW,
    });
    ledger.recordManualReview({
      event_fp: 'fp-audit-000001',
      machine_verdict: 'queued',
      reviewed_verdict: 'settled',
      review_comment: '已由对方确认落地',
      reviewed_by: '值班工程师李四',
      reviewed_at: '2026-12-10T03:10:00.000Z',
      now: '2026-12-10T03:10:00.000Z',
    });
    // 确认
    ledger.writeConfirmation({
      event_fp: 'fp-audit-000001',
      confirmed_by: '值班工程师李四',
      confirmed_at: '2026-12-10T03:11:00.000Z',
      permit_fingerprint: 'permit-0001',
      selected_keys: ['JS20261210000042'],
      excluded_keys: [],
    });
    // 提交
    ledger.writeSubmission({
      event_fp: 'fp-audit-000001',
      confirmed_by: '值班工程师李四',
      status: 'pending',
      submitted_at: '2026-12-10T03:12:00.000Z',
    });
    // 回执
    ledger.recordReceipt({
      event_fp: 'fp-audit-000001',
      ticket_id: 'TK-2026-0099',
      receipt_code: 'RCPT-OK',
      confirmed_by: '值班工程师李四',
      submitted_at: '2026-12-10T03:12:05.000Z',
    });
    // 重算
    ledger.writeRecomputeAudit({
      event_fp: 'fp-audit-000001',
      business_key: 'JS20261210000042',
      trigger_kind: 'status_change',
      previous_verdict: 'settled',
      new_verdict: 'reject',
      previous_business_key: 'JS20261210000042',
      new_business_key: null,
      previous_reason: '已落地',
      new_reason: '单据已退费',
      basis: 'gateway-2026-12-10.log:2',
      current_status: 'refunded',
      applied: 1,
      follow_up_required: 0,
      ticket_id: null,
      recomputed_at: '2026-12-10T03:13:00.000Z',
    });
    // 降级
    ledger.writeDegradation({
      event_fp: 'fp-audit-000001',
      interface_code: 'IF_SETTLE_UPLOAD',
      business_key: 'JS20261210000042',
      degrade_reason: 'MODEL_TIMEOUT',
      matched_code: 'ORA-12541',
      matched_fields: 'order_no,amount',
      diff_count: 1,
      diffs: 'amount 两侧不一致',
      conclusion: '待人工判读',
      basis: 'gateway-2026-12-10.log:2',
      created_at: NOW,
      updated_at: '2026-12-10T03:14:00.000Z',
    });

    for (const action of REQUIRED_AUDIT_ACTIONS) {
      const entries = ledger.listAuditEntries({ action });
      expect(entries.length, `动作 ${action} 应当有审计流水`).toBeGreaterThan(0);
      const entry = entries[entries.length - 1]!;
      expect(entry.actor).not.toBe('');
      expect(entry.occurred_at).not.toBe('');
      expect(entry.summary).not.toBe('');
    }
  });

  it('审计流水记前后值（复核前后两个判定都在）', () => {
    seedEvent(ledger, 'fp-audit-000002', 'IF_SETTLE_UPLOAD', 'JS20261210000043', NOW);
    ledger.writeVerdict({
      event_fp: 'fp-audit-000002',
      business_key: 'JS20261210000043',
      verdict: 'queued',
      confidence: 0.7,
      basis: ['R1'],
      evidence: ['gateway-2026-12-10.log:3'],
      reason: '待处理',
      failed_step: '连接',
      suggested_action: '转人工',
      resend_allowed: false,
      now: NOW,
    });
    ledger.recordManualReview({
      event_fp: 'fp-audit-000002',
      machine_verdict: 'queued',
      reviewed_verdict: 'settled',
      review_comment: '对方已补推',
      reviewed_by: '值班工程师王五',
      reviewed_at: '2026-12-10T03:20:00.000Z',
      now: '2026-12-10T03:20:00.000Z',
    });

    const entries = ledger.listAuditEntries({ action: AUDIT_ACTIONS.REVIEW });
    expect(entries).toHaveLength(1);
    const before = parseAuditValue(entries[0]!.before_value);
    const after = parseAuditValue(entries[0]!.after_value);
    expect(before.verdict).toBe('queued');
    expect(after.verdict).toBe('settled');
    expect(entries[0]!.actor).toBe('值班工程师王五');
  });

  it('审计流水按事件 / 动作 / 时间区间都能查', () => {
    seedEvent(ledger, 'fp-audit-000003', 'IF_SETTLE_UPLOAD', 'JS20261210000044', NOW);
    seedEvent(ledger, 'fp-audit-000004', 'IF_HIS_SYNTAX', 'JS20261210000045', NOW);

    const byEvent = ledger.listAuditEntries({ event_fp: 'fp-audit-000003' });
    expect(byEvent.length).toBeGreaterThan(0);
    expect(byEvent.every((entry) => entry.event_fp === 'fp-audit-000003')).toBe(true);

    const byAction = ledger.listAuditEntries({ action: AUDIT_ACTIONS.ATTRIBUTION });
    expect(byAction).toHaveLength(2);

    const byTime = ledger.listAuditEntries({ from: '2026-12-10T03:00:00.000Z' });
    expect(byTime.length).toBeGreaterThan(0);
  });

  it('审计值序列化与解析互为逆运算', () => {
    expect(serializeAuditValue(undefined)).toBe('');
    expect(serializeAuditValue({ a: 1 })).toBe('{"a":1}');
    expect(parseAuditValue('{"a":1}')).toEqual({ a: 1 });
    expect(parseAuditValue('')).toEqual({});
    expect(parseAuditValue('不是 JSON')).toEqual({ value: '不是 JSON' });
  });
});

describe('四类查询', () => {
  function seedThree(): void {
    seedEvent(ledger, 'fp-q-000001', 'IF_SETTLE_UPLOAD', 'JS20261210000001', '2026-12-10T01:00:00.000Z');
    seedEvent(ledger, 'fp-q-000002', 'IF_HIS_SYNTAX', 'JS20261210000002', '2026-12-10T02:00:00.000Z');
    seedEvent(ledger, 'fp-q-000003', 'IF_SETTLE_UPLOAD', 'JS20261210000003', '2026-12-10T05:00:00.000Z');
  }

  it('按事件查询', () => {
    seedThree();
    const rows = queryLedger(ledger, { event_fp: 'fp-q-000002' });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.interface_code).toBe('IF_HIS_SYNTAX');
  });

  it('按接口查询', () => {
    seedThree();
    const rows = queryLedger(ledger, { interface_code: 'IF_SETTLE_UPLOAD' });
    expect(rows).toHaveLength(2);
  });

  it('按状态查询', () => {
    seedThree();
    const rows = queryLedger(ledger, { status: 'manual_pending' });
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.status === 'manual_pending')).toBe(true);
    expect(queryLedger(ledger, { status: 'dispatched' })).toHaveLength(0);
  });

  it('按时间区间查询', () => {
    seedThree();
    const rows = queryLedger(ledger, {
      from: '2026-12-10T01:30:00.000Z',
      to: '2026-12-10T03:00:00.000Z',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.event_fp).toBe('fp-q-000002');
  });

  it('时间输入两种写法都能收', () => {
    expect(normalizeTimeInput('2026-12-10 08:30')).toBe('2026-12-10T08:30:00.000Z');
    expect(normalizeTimeInput('2026-12-10T08:30:00.000Z')).toBe('2026-12-10T08:30:00.000Z');
    expect(normalizeTimeInput('')).toBeUndefined();
  });

  it('查询结果带确认人 / 提交时间 / 回执号 / 审计条数', () => {
    seedEvent(ledger, 'fp-q-000005', 'IF_SETTLE_UPLOAD', 'JS20261210000005', NOW);
    ledger.writeConfirmation({
      event_fp: 'fp-q-000005',
      confirmed_by: '值班工程师赵六',
      confirmed_at: '2026-12-10T03:30:00.000Z',
      selected_keys: ['JS20261210000005'],
    });
    ledger.writeSubmission({
      event_fp: 'fp-q-000005',
      confirmed_by: '值班工程师赵六',
      status: 'pending',
      submitted_at: '2026-12-10T03:31:00.000Z',
    });
    ledger.recordReceipt({
      event_fp: 'fp-q-000005',
      ticket_id: 'TK-2026-0100',
      receipt_code: 'RCPT-OK',
      submitted_at: '2026-12-10T03:31:05.000Z',
    });

    const rows = queryLedger(ledger, { event_fp: 'fp-q-000005' });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.confirmed_by).toBe('值班工程师赵六');
    expect(rows[0]!.confirmed_at).toBe('2026-12-10 03:30');
    expect(rows[0]!.submitted_at).toBe('2026-12-10 03:31');
    expect(rows[0]!.ticket_id).toBe('TK-2026-0100');
    expect(rows[0]!.receipt_code).toBe('RCPT-OK');
    expect(rows[0]!.audit_count).toBeGreaterThan(0);
  });
});

describe('导出列固定', () => {
  it('列名与顺序固定（十二列）', () => {
    expect(LEDGER_EXPORT_COLUMNS).toHaveLength(12);
    expect(LEDGER_EXPORT_HEADERS).toEqual([
      '事件指纹',
      '接口编码',
      '业务单号',
      '判定',
      '状态',
      '确认人',
      '确认时间',
      '提交时间',
      '工单号',
      '回执码',
      '证据定位',
      '审计条数',
    ]);
  });

  it('CSV 表头就是固定十二列，每行也是十二列', () => {
    seedEvent(ledger, 'fp-export-000001', 'IF_SETTLE_UPLOAD', 'JS20261210000061', NOW);
    const rows = queryLedger(ledger, {});
    const csv = toLedgerCsv(rows);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe(LEDGER_EXPORT_HEADERS.join(','));
    expect(lines).toHaveLength(rows.length + 1);
    for (const line of lines.slice(1)) {
      // 逗号计数（字段内无逗号时逐列可数）
      expect(line.split(',')).toHaveLength(12);
    }
  });

  it('导出行数与查询结果一致，产物落盘可读', () => {
    seedEvent(ledger, 'fp-export-000002', 'IF_SETTLE_UPLOAD', 'JS20261210000062', NOW);
    seedEvent(ledger, 'fp-export-000003', 'IF_HIS_SYNTAX', 'JS20261210000063', NOW);
    const rows = queryLedger(ledger, {});
    const path = join(workDir, 'ledger.csv');
    exportLedgerCsv(path, rows);
    const text = readFileSync(path, 'utf8');
    expect(text.startsWith('﻿')).toBe(true);
    expect(text.trim().split('\n')).toHaveLength(rows.length + 1);
  });
});

describe('重启恢复', () => {
  it('关掉再打开：事件 / 归属边 / 状态 / 审计流水都还在', async () => {
    seedEvent(ledger, 'fp-restart-000001', 'IF_SETTLE_UPLOAD', 'JS20261210000071', NOW);
    const auditBefore = ledger.countAuditEntries();
    const edgesBefore = ledger.countAttributions();
    ledger.close();

    const reopened = await open(dbFile);
    expect(reopened.countEvents()).toBe(1);
    expect(reopened.countAttributions()).toBe(edgesBefore);
    expect(reopened.countAuditEntries()).toBe(auditBefore);
    expect(reopened.getEventState('fp-restart-000001')?.verdict).toBe('settled');
    expect(reopened.listBusinessKeysByEventFp('fp-restart-000001')).toEqual(['JS20261210000071']);
    reopened.close();

    ledger = await open(dbFile);
  });

  it('进程被 SIGKILL：已落库的事实还在，在途项在待处理队列里', async () => {
    ledger.close();
    const crashFile = join(workDir, 'crash.sqlite');
    const markerFile = join(workDir, 'crash.ready');
    const result = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        join(PROJECT_ROOT, 'tests/support/crash-writer.ts'),
        crashFile,
        markerFile,
      ],
      { encoding: 'utf8' },
    );
    // 子进程是被 SIGKILL 干掉的 ⇒ 非零退出码、信号为 SIGKILL。
    expect(result.signal).toBe('SIGKILL');
    expect(readFileSync(markerFile, 'utf8')).toContain('CRASH_WRITER_READY');

    const recovered = await open(crashFile);
    // 已提交的事实恢复
    expect(recovered.countEvents()).toBe(1);
    expect(recovered.countAttributions()).toBe(1);
    expect(recovered.countEvidenceRefs()).toBe(1);
    expect(recovered.getEventState('crashcommitted000001')?.verdict).toBe('settled');
    expect(recovered.listBusinessKeysByEventFp('crashcommitted000001')).toEqual(['JS20261210000001']);
    // 在途项没丢
    const pending = recovered.listPendingIngest();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.reason_code).toBe('BACKPRESSURE_OVERFLOW');
    // 完整性
    expect(recovered.integrityCheck()).toBe('ok');
    // 恢复动作本身留痕
    const report = recoverLedger(recovered, { now: NOW });
    expect(report.integrity).toBe('ok');
    expect(report.events).toBe(1);
    expect(report.attributions).toBe(1);
    expect(report.pending_ingest).toBe(1);
    expect(recovered.listAuditEntries({ action: AUDIT_ACTIONS.RECOVERY }).length).toBeGreaterThan(0);
    expect(describeRecovery(report)).toContain('完整性 ok');
    recovered.close();

    ledger = await open(dbFile);
  });

  it('恢复报告把四个数说清楚（事件 / 归属边 / 待处理 / 完整性）', () => {
    seedEvent(ledger, 'fp-recover-000001', 'IF_SETTLE_UPLOAD', 'JS20261210000081', NOW);
    const report = recoverLedger(ledger, { now: NOW });
    expect(report.events).toBe(1);
    expect(report.attributions).toBe(1);
    expect(report.evidence_refs).toBe(1);
    expect(report.workflow_states).toBe(0);
    expect(report.pending_ingest).toBe(0);
    expect(report.pending_outbound).toBe(0);
    expect(report.integrity).toBe('ok');
  });
});
