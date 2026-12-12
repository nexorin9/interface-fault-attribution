import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parseGatewayLog } from '../src/adapters/file-drop/parse.ts';
import { IndexStore } from '../src/core/attribution/index-store.ts';
import { routeWithSummary, type RoutableRecord, type RoutedEvent } from '../src/core/attribution/router.ts';
import { maskText, MASK_RULES } from '../src/masking.ts';
import {
  buildFileStem,
  buildImpactRows,
  csvEscape,
  exportImpactList,
  EXPORT_HEADERS,
  IMPACT_STATUS,
  reconcileExport,
  resolveImpactStatus,
  toCsv,
  toJson,
  type ImpactExportRow,
} from '../src/ledger/export.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import type { FailureEvent } from '../src/core/types.ts';

/**
 * 影响面清单导出 + 人工复核回写（归属索引引擎⑪）的边界用例。
 *
 * 测试替身只出现在本文件（测试数据层）：产品代码里的导出与复核
 * 不依赖任何替身，三种取数形态的真实适配器在 `src/adapters/`。
 */

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SAMPLE_FILE = join(PROJECT_ROOT, 'tests/samples/gateway/gateway-2026-12-09.log');

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 路由真实形态样例日志，拿到归属索引引擎要吃的主路径产出。 */
function routeSample(): RoutedEvent[] {
  const parsed = parseGatewayLog(readFileSync(SAMPLE_FILE));
  const label = 'tests/samples/gateway/gateway-2026-12-09.log';
  const records: RoutableRecord[] = parsed.records.map((record) => ({
    ...record,
    source: 'gateway-log',
    file_label: label,
  }));
  return routeWithSummary(records, { source: 'gateway-log' }).events;
}

/** 开一个临时台账，返回 { ledger, store, dir }。 */
async function openTempStore(): Promise<{
  ledger: Ledger;
  store: IndexStore;
  dir: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'ifa-export-'));
  tempDirs.push(dir);
  const { driver, driverName } = await openLedger(join(dir, 'ledger.sqlite'));
  const ledger = new Ledger(driver, driverName);
  const store = new IndexStore(ledger, { now: () => '2026-12-10T09:00:00.000Z' });
  return { ledger, store, dir };
}

/** 把一条路由结果写进索引（settled 才带归属键）。 */
function recordRouted(store: IndexStore, routed: RoutedEvent): void {
  store.record({
    event: routed.event,
    verdict: routed.verdict,
    reason: routed.reason,
    reason_code: routed.orphan_reason,
    business_keys: routed.business_key ? [routed.business_key] : [],
  });
}

/** 造一条带患者可识别明细的事件（脱敏用例）。 */
function patientEvent(overrides: Partial<FailureEvent> = {}): FailureEvent {
  return {
    event_fp: 'ff11ee22dd33cc44',
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261209000001',
    error_code: 'ORA-00942',
    occurred_at: '2026-12-09T22:18:12.330+08:00',
    business_keys: ['JS20261209000042'],
    evidence_refs: [
      {
        source: 'gateway-log',
        locator: 'tests/samples/gateway/gateway-2026-12-09.log:2',
        snippet:
          '2026-12-09 22:18:12.330 [ERROR] iface=IF_SETTLE_UPLOAD serial=REQ20261209000001 ' +
          'patient_name=张三 id_card=110101199003078888 phone=13812345678 inpatient_no=ZY00001234 ' +
          'msg="上传结算清单失败：目标表缺失"',
        encoding: 'utf-8',
      },
    ],
    ...overrides,
  };
}

/** 极简 CSV 解析（RFC 4180），用于断言导出列数与内容。 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }
    if (ch === '\r') continue;
    field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** 造一条影响面结论。 */
function writeVerdict(
  ledger: Ledger,
  event_fp: string,
  verdict: string,
  options: { confidence?: number; business_key?: string; rules?: string[] } = {},
): void {
  ledger.writeVerdict({
    event_fp,
    business_key: options.business_key,
    verdict,
    confidence: options.confidence ?? 0.9,
    delivery_state: 'not_landed',
    basis: options.rules ?? ['R1', 'R2'],
    evidence: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
    reason: `机器判定 ${verdict}`,
    failed_step: '连接',
    suggested_action: '转人工核对',
    owner_role: '信息科接口集成岗',
    due_at: '2026-12-10T10:00:00.000Z',
    resend_allowed: false,
    now: '2026-12-10T09:00:00.000Z',
  });
}

describe('归属索引引擎⑪ · 影响面清单导出', () => {
  it('test_export_columns_fixed：CSV 表头与 JSON 列定义都是固定八列', async () => {
    const { ledger, store } = await openTempStore();
    for (const item of routeSample()) recordRouted(store, item);

    const rows = buildImpactRows(ledger);
    const csv = toCsv(rows);
    const parsed = parseCsv(csv);
    expect(parsed[0]).toEqual([
      '事件指纹',
      '接口编码',
      '业务单号',
      '判定',
      '置信度',
      '依据',
      '证据定位',
      '状态',
    ]);
    expect(EXPORT_HEADERS).toHaveLength(8);

    const json = JSON.parse(toJson(rows, [], {
      generated_at: '2026-12-10T09:00:00.000Z',
      filter: {},
      ledger_events: ledger.countEvents(),
      reconciled: true,
      warnings: [],
    })) as { columns: { key: string; header: string }[] };
    expect(json.columns.map((column) => column.header)).toEqual([...EXPORT_HEADERS]);
  });

  it('test_export_row_count_matches_ledger：导出行数与台账事件数对得上', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);

    const rows = buildImpactRows(ledger);
    expect(rows).toHaveLength(ledger.countEvents());
    const reconciliation = reconcileExport(ledger, rows);
    expect(reconciliation.matched).toBe(true);
    expect(reconciliation.exported_rows).toBe(routed.length);
  });

  it('test_export_csv_rows_have_eight_columns：每行都是八列', async () => {
    const { ledger, store } = await openTempStore();
    for (const item of routeSample()) recordRouted(store, item);

    const parsed = parseCsv(toCsv(buildImpactRows(ledger)));
    expect(parsed).toHaveLength(ledger.countEvents() + 1);
    for (const row of parsed.slice(1)) expect(row).toHaveLength(8);
  });

  it('test_export_filter_by_event：按事件指纹过滤只留那一行', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);

    const target = routed[0];
    expect(target).toBeDefined();
    const targetFp = target?.event.event_fp as string;
    const rows = buildImpactRows(ledger, { event_fp: targetFp });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.event_fp).toBe(targetFp);
  });

  it('test_export_filter_by_interface：按接口编码过滤', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);

    const rows = buildImpactRows(ledger, { interface_code: 'IF_SETTLE_UPLOAD' });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.interface_code).toBe('IF_SETTLE_UPLOAD');
  });

  it('test_export_filter_by_status：按处置状态过滤（中文标签也认）', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);
    writeVerdict(ledger, routed[0]?.event.event_fp as string, 'queued');

    const byCode = buildImpactRows(ledger, { status: IMPACT_STATUS.MANUAL_PENDING });
    expect(byCode.length).toBeGreaterThan(0);
    for (const row of byCode) expect(row.status).toBe(IMPACT_STATUS.MANUAL_PENDING);

    const byLabel = buildImpactRows(ledger, { status: '待人工' });
    expect(byLabel).toHaveLength(byCode.length);
  });

  it('test_export_filename_contains_filter：过滤条件写进文件名', async () => {
    const stem = buildFileStem(
      { interface_code: 'IF_SETTLE_UPLOAD', status: IMPACT_STATUS.MANUAL_PENDING },
      '2026-12-10T09:00:00.000Z',
    );
    expect(stem).toContain('iface-IF_SETTLE_UPLOAD');
    expect(stem).toContain('status-manual_pending');
    expect(stem).not.toContain(':');
  });

  it('test_export_writes_files：导出产物落盘且文件名带过滤条件', async () => {
    const { ledger, store, dir } = await openTempStore();
    for (const item of routeSample()) recordRouted(store, item);

    const result = exportImpactList(ledger, {
      filter: { interface_code: 'IF_SETTLE_UPLOAD' },
      out_dir: join(dir, 'out'),
      now: '2026-12-10T09:00:00.000Z',
    });
    expect(result.csv_path).toBeDefined();
    expect(result.json_path).toBeDefined();
    expect(result.file_stem).toContain('iface-IF_SETTLE_UPLOAD');
    expect(readFileSync(result.csv_path as string, 'utf8').split('\n')[0]).toBe(
      EXPORT_HEADERS.join(','),
    );
    expect(result.reconciliation.exported_rows).toBe(result.rows);
  });

  it('test_status_derivation：处置状态按派单/复核/判定推导', () => {
    expect(
      resolveImpactStatus({ verdict: 'queued', has_ticket: true, has_review: false }),
    ).toBe(IMPACT_STATUS.DISPATCHED);
    expect(
      resolveImpactStatus({ verdict: 'queued', has_ticket: false, has_review: true }),
    ).toBe(IMPACT_STATUS.REVIEWED);
    expect(
      resolveImpactStatus({ verdict: 'queued', has_ticket: false, has_review: false }),
    ).toBe(IMPACT_STATUS.MANUAL_PENDING);
    expect(
      resolveImpactStatus({ verdict: 'settled', has_ticket: false, has_review: false }),
    ).toBe(IMPACT_STATUS.NO_ACTION);
    expect(
      resolveImpactStatus({ verdict: undefined, has_ticket: false, has_review: false }),
    ).toBe(IMPACT_STATUS.PENDING_REVIEW);
  });

  it('test_export_business_key_ambiguous_and_orphan：歧义给候选、无主留空', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);

    const rows = buildImpactRows(ledger);
    const ambiguous = routed.find((item) => item.verdict === 'ambiguous');
    const orphan = routed.find((item) => item.verdict === 'orphan');
    expect(ambiguous).toBeDefined();
    expect(orphan).toBeDefined();

    const ambiguousRow = rows.find((row) => row.event_fp === ambiguous?.event.event_fp);
    const orphanRow = rows.find((row) => row.event_fp === orphan?.event.event_fp);
    expect(ambiguousRow?.business_key).toContain('|');
    expect(orphanRow?.business_key).toBe('');
    expect(orphanRow?.verdict).toBe('orphan');
  });

  it('test_export_keeps_cluster_fp_intact：簇指纹不被当成银行卡号掩掉', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);
    const eventFp = routed[0]?.event.event_fp as string;

    // 纯数字的簇指纹（十六进制串恰好全是数字）曾被「银行卡号 16–19 位」规则误掩，
    // 掩掉之后簇就追不回去了 —— 内部标识符不进掩码器。
    ledger.writeFailureCluster({
      cluster_fp: '1458776027200320',
      interface_code: 'IF_SETTLE_UPLOAD',
      normalized_error_code: 'DB-OBJECT-MISSING',
      time_bucket: 1,
      bucket_seconds: 60,
      size: 1,
      settled_count: 0,
      affected_keys: [],
      sheet: {
        affected_items: [{ event_fp: eventFp, business_key: 'JS20261209000042' }],
      },
      now: '2026-12-10T09:00:00.000Z',
    });

    const rows = buildImpactRows(ledger);
    const row = rows.find((item) => item.event_fp === eventFp);
    expect(row?.basis).toContain('同因簇 1458776027200320');
    expect(row?.basis).not.toContain('*');   // 纯数字簇指纹未被「银行卡号」规则误掩
  });

  it('test_export_evidence_locators_point_back：证据定位是「文件名:行号」', async () => {
    const { ledger, store } = await openTempStore();
    for (const item of routeSample()) recordRouted(store, item);

    const rows = buildImpactRows(ledger);
    const withEvidence = rows.find((row) => row.evidence_locators !== '');
    expect(withEvidence).toBeDefined();
    expect(withEvidence?.evidence_locators).toMatch(/^[\w./-]+:\d+(；[\w./-]+:\d+)*$/);
  });
});

describe('归属索引引擎⑪ · 人工复核台账回写', () => {
  it('test_review_overrides_but_keeps_machine_verdict：复核覆盖判定，原判留痕', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);
    const target = routed.find((item) => item.verdict === 'settled');
    expect(target).toBeDefined();
    const eventFp = target?.event.event_fp as string;

    writeVerdict(ledger, eventFp, 'queued', { confidence: 0.7 });
    ledger.recordManualReview({
      event_fp: eventFp,
      machine_verdict: 'queued',
      reviewed_verdict: 'needs_resend',
      review_comment: 'HIS 侧确认单据尚未落地，可以补发',
      reviewed_by: '值班工程师张三',
      reviewed_at: '2026-12-10T09:30:00.000Z',
      now: '2026-12-10T09:30:00.000Z',
    });

    const verdict = ledger.getVerdict(eventFp);
    expect(verdict?.verdict).toBe('needs_resend');
    expect(verdict?.machine_verdict).toBe('queued');
    expect(verdict?.verdict_source).toBe('manual');

    const reviews = ledger.listManualReviews(eventFp);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.reviewed_by).toBe('值班工程师张三');
    expect(reviews[0]?.reviewed_at).toBe('2026-12-10T09:30:00.000Z');
    expect(reviews[0]?.review_comment).toContain('可以补发');
    expect(reviews[0]?.machine_verdict).toBe('queued');
  });

  it('test_review_requires_reviewer：没复核人直接拒绝', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);
    const eventFp = routed[0]?.event.event_fp as string;

    expect(() =>
      ledger.recordManualReview({
        event_fp: eventFp,
        machine_verdict: 'queued',
        reviewed_verdict: 'settled',
        review_comment: '',
        reviewed_by: '   ',
        reviewed_at: '2026-12-10T09:30:00.000Z',
        now: '2026-12-10T09:30:00.000Z',
      }),
    ).toThrow(/复核人/);
  });

  it('test_review_not_overwritten_by_machine_rerun：机器重跑不改人工判定', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);
    const eventFp = routed[0]?.event.event_fp as string;

    writeVerdict(ledger, eventFp, 'queued');
    ledger.recordManualReview({
      event_fp: eventFp,
      machine_verdict: 'queued',
      reviewed_verdict: 'settled',
      review_comment: '复核后确认已落地',
      reviewed_by: '值班工程师李四',
      reviewed_at: '2026-12-10T09:30:00.000Z',
      now: '2026-12-10T09:30:00.000Z',
    });

    // 机器重跑一遍分类：台账拒写人工判定。
    writeVerdict(ledger, eventFp, 'needs_resend', { confidence: 0.85 });

    const verdict = ledger.getVerdict(eventFp);
    expect(verdict?.verdict).toBe('settled');
    expect(verdict?.verdict_source).toBe('manual');
    expect(verdict?.machine_verdict).toBe('queued');
  });

  it('test_export_shows_review_trace：清单里能看到人工复核与机器原判', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);
    const eventFp = routed[0]?.event.event_fp as string;

    writeVerdict(ledger, eventFp, 'queued');
    ledger.recordManualReview({
      event_fp: eventFp,
      machine_verdict: 'queued',
      reviewed_verdict: 'needs_resend',
      review_comment: 'HIS 侧确认未落地',
      reviewed_by: '值班工程师张三',
      reviewed_at: '2026-12-10T09:30:00.000Z',
      now: '2026-12-10T09:30:00.000Z',
    });

    const rows = buildImpactRows(ledger);
    const row = rows.find((item) => item.event_fp === eventFp);
    expect(row?.verdict).toBe('needs_resend');
    expect(row?.basis).toContain('人工复核');
    expect(row?.basis).toContain('值班工程师张三');
    expect(row?.basis).toContain('机器原判 queued');
    expect(row?.status).toBe(IMPACT_STATUS.REVIEWED);
  });
});

describe('归属索引引擎⑪ · 导出物脱敏', () => {
  it('test_mask_rules_cover_patient_identifiers：掩码规则覆盖五类明细', () => {
    const categories = MASK_RULES.map((rule) => rule.category);
    expect(categories).toContain('id_card');
    expect(categories).toContain('phone');
    expect(categories).toContain('inpatient_no');
    expect(categories).toContain('bank_card');
    expect(categories).toContain('patient_name');
  });

  it('test_export_masks_patient_identifiers：导出物里的患者明细被掩码', async () => {
    const { ledger, store, dir } = await openTempStore();
    const event = patientEvent();
    store.record({
      event,
      verdict: 'settled',
      reason: '归属唯一',
      business_keys: event.business_keys,
    });
    writeVerdict(ledger, event.event_fp, 'needs_resend');

    const result = exportImpactList(ledger, {
      out_dir: join(dir, 'out'),
      now: '2026-12-10T09:00:00.000Z',
    });

    const csv = readFileSync(result.csv_path as string, 'utf8');
    const json = readFileSync(result.json_path as string, 'utf8');
    expect(csv).not.toContain('110101199003078888');
    expect(csv).not.toContain('13812345678');
    expect(csv).not.toContain('ZY00001234');
    expect(json).not.toContain('110101199003078888');
    expect(json).not.toContain('13812345678');
    expect(json).not.toContain('ZY00001234');
    // 保留可核对的前后缀
    expect(json).toContain('110101********8888');
    expect(json).toContain('138****5678');
    expect(json).toContain('ZY******34');
    // 定位串不动：掩码后仍能点回同一行
    expect(json).toContain('gateway-2026-12-09.log:2');
    expect(result.mask_audit.counts.id_card?.count).toBe(1);
    expect(result.mask_audit.counts.phone?.count).toBe(1);
  });

  it('test_mask_keeps_locator_and_masks_snippet：掩码只动内容不动锚点', () => {
    const masked = maskText('患者姓名：张三 id_card=110101199003078888');
    expect(masked.text).not.toContain('张三');
    expect(masked.text).not.toContain('110101199003078888');
    expect(masked.text).toContain('患者姓名：张*');
    expect(masked.text).toContain('110101********8888');
    expect(masked.hits.length).toBeGreaterThanOrEqual(2);
  });

  it('test_csv_escapes_special_chars：逗号引号换行按 RFC 4180 转义', () => {
    expect(csvEscape('普通')).toBe('普通');
    expect(csvEscape('含,逗号')).toBe('"含,逗号"');
    expect(csvEscape('含"引号')).toBe('"含""引号"');
    expect(csvEscape('含\n换行')).toBe('"含\n换行"');

    const row: ImpactExportRow = {
      event_fp: 'abc',
      interface_code: 'IF_X',
      business_key: '',
      verdict: 'queued',
      confidence: 0.7,
      basis: '机器判定, 含逗号与"引号"',
      evidence_locators: 'a.log:1',
      status: IMPACT_STATUS.MANUAL_PENDING,
    };
    const parsed = parseCsv(toCsv([row]));
    expect(parsed).toHaveLength(2);
    expect(parsed[1]?.[5]).toBe('机器判定, 含逗号与"引号"');
  });
});
