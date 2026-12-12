import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ALL_DIRTY_KINDS,
  DIRTY_KINDS,
  countDirty,
  dirtyMetricRows,
  dirtyTotal,
  emptyDirtyStats,
  mergeDirtyStats,
  summarizeDirty,
} from '../src/adapters/file-drop/dirty.ts';
import {
  evaluateDirtyMatrix,
  loadDirtyManifest,
  renderDirtyMatrixMarkdown,
} from '../src/adapters/file-drop/fixtures.ts';
import { parseGatewayLog, parseKeyValueList } from '../src/adapters/file-drop/parse.ts';
import {
  BUSINESS_KEY_FIELDS,
  guardAttribution,
  isFieldOrderShuffled,
  isPlaceholderValue,
  normalizeFieldName,
  normalizeFieldValue,
  normalizeRecord,
  normalizeTimestamp,
  toHalfWidth,
} from '../src/adapters/file-drop/normalize.ts';
import type { RawRecord } from '../src/adapters/types.ts';
import { ORPHAN_REASONS } from '../src/core/types.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIRTY_DIR = join(PROJECT_ROOT, 'tests/samples/dirty');

/** 把一行网关日志变成一条统一原始记录（与文件投递 adapter 的产出同构）。 */
function rawRecord(line: {
  snippet: string;
  line_no?: number;
  interface_code?: string;
  request_serial?: string;
  error_code?: string;
  fields?: Record<string, string>;
  file_label?: string;
}): RawRecord {
  return {
    line_no: line.line_no ?? 1,
    occurred_at: '2026-12-09T23:02:11.004+08:00',
    level: 'ERROR',
    interface_code: line.interface_code ?? 'IF_SETTLE_UPLOAD',
    request_serial: line.request_serial ?? 'REQ20261209230011',
    error_code: line.error_code ?? 'ORA-12541',
    fields: line.fields ?? {},
    snippet: line.snippet,
    encoding: 'utf-8',
    continuation_lines: 0,
    source: 'gateway-log',
    file_label: line.file_label ?? 'gateway.log',
  };
}

describe('脏行矩阵 · 逐项（每类脏行一个夹具 + 期望解析结果清单）', () => {
  const report = evaluateDirtyMatrix(DIRTY_DIR);

  it('清单本身完整：版本号、21 例、每例都有编号与期望', () => {
    const manifest = loadDirtyManifest(DIRTY_DIR);
    expect(manifest.version).toMatch(/^dirty-matrix\//);
    expect(manifest.cases.length).toBe(21);
    for (const item of manifest.cases) {
      expect(item.id).toMatch(/^D-\d{2}$/);
      expect(item.file).toMatch(/^\d{2}-.+\.log$/);
      expect(item.label.length).toBeGreaterThan(0);
      expect(item.description.length).toBeGreaterThan(0);
      expect(typeof item.expect.records).toBe('number');
    }
  });

  it('脏形态表覆盖 ≥12 类，每类都有编号、中文名与处置方式', () => {
    expect(DIRTY_KINDS.length).toBeGreaterThanOrEqual(12);
    const codes = new Set(DIRTY_KINDS.map((kind) => kind.code));
    expect(codes.size).toBe(DIRTY_KINDS.length);
    for (const kind of DIRTY_KINDS) {
      expect(kind.label.length).toBeGreaterThan(0);
      expect(kind.describe.length).toBeGreaterThan(0);
      expect(['skip', 'normalize', 'note']).toContain(kind.disposition);
    }
    // 既有「跳过」类（不可信、不得参与归属），也有「归一」类（脏但可救）。
    expect(DIRTY_KINDS.some((kind) => kind.disposition === 'skip')).toBe(true);
    expect(DIRTY_KINDS.some((kind) => kind.disposition === 'normalize')).toBe(true);
  });

  it.each(report.cases.map((item) => [item.id, item] as const))(
    '%s %s 解析结果与期望一致',
    (_id, item) => {
      expect(item.diffs).toEqual([]);
      expect(item.ok).toBe(true);
      expect(item.actual_records).toBe(item.expected_records);
    },
  );

  it('矩阵评测结果本身可复核：报告写清清单版本、用例数与逐例结论', () => {
    expect(report.total).toBe(21);
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(21);
    const markdown = renderDirtyMatrixMarkdown(report);
    expect(markdown).toContain(report.version);
    expect(markdown).toContain('| D-01 |');
    expect(markdown).toContain('通过');
  });

  it('矩阵锁的是解析行为，不是归属对错：与金标准夹具物理分开', () => {
    // 期望清单是「人写的解析规则」，金标准是「人标的业务事实」，两者不混用。
    const manifest = loadDirtyManifest(DIRTY_DIR);
    expect(manifest.说明 ?? '').toContain('tests/gold/');
    expect(DIRTY_DIR).not.toContain('gold');
  });
});

describe('字段归一 · 多时间格式 / 空值 / 缺列 / 全角 / 字段顺序', () => {
  it('时间戳五种现场写法全部归一到同一个 ISO8601（+08:00）', () => {
    expect(normalizeTimestamp('2026-12-09 22:14:07.331').iso).toBe('2026-12-09T22:14:07.331+08:00');
    expect(normalizeTimestamp('2026-12-09T22:14:07.331').iso).toBe('2026-12-09T22:14:07.331+08:00');
    expect(normalizeTimestamp('2026-12-09 22:14:07').iso).toBe('2026-12-09T22:14:07.000+08:00');
    expect(normalizeTimestamp('2026/12/09 22:14:07.331').iso).toBe('2026-12-09T22:14:07.331+08:00');
    expect(normalizeTimestamp('2026-12-09T22:14:07,331').iso).toBe('2026-12-09T22:14:07.331+08:00');
  });

  it('全角冒号的时间戳也认得（采集器切了中文标点模式）', () => {
    const result = normalizeTimestamp('2026-12-09 22：14：07.331');
    expect(result.iso).toBe('2026-12-09T22:14:07.331+08:00');
    expect(result.variant).toBe(true);
  });

  it('显式时区偏移按偏移解读，不再套 +08:00', () => {
    expect(normalizeTimestamp('2026-12-09 22:14:07+08:00').iso).toBe('2026-12-09T22:14:07.000+08:00');
    expect(normalizeTimestamp('2026-12-09 22:14:07Z').iso).toBe('2026-12-09T22:14:07.000+00:00');
  });

  it('认不出的时间戳返回 null，不猜一个时间出来', () => {
    expect(normalizeTimestamp('2026年12月09日 22时14分07秒').iso).toBeNull();
    expect(normalizeTimestamp('不是时间').iso).toBeNull();
  });

  it('规范写法不算变体，其他写法都算变体', () => {
    expect(normalizeTimestamp('2026-12-09 22:14:07.331').variant).toBe(false);
    expect(normalizeTimestamp('2026/12/09 22:14:07.331').variant).toBe(true);
    expect(normalizeTimestamp('2026-12-09T22:14:07.331').variant).toBe(true);
  });

  it('字段名折半角并转小写，全角字段名照常解析', () => {
    expect(normalizeFieldName('ｉface')).toEqual({ name: 'iface', fullwidth: true });
    expect(normalizeFieldName('IFACE')).toEqual({ name: 'iface', fullwidth: false });
    expect(toHalfWidth('ＪＳ')).toBe('JS');
  });

  it('占位符值一律归成空串（null / N/A / 无 / -）', () => {
    for (const value of ['null', 'NULL', 'n/a', '无', '-', '  ']) {
      expect(isPlaceholderValue(value)).toBe(true);
      expect(normalizeFieldValue(value).value).toBe('');
    }
    expect(normalizeFieldValue('ORA-12541').value).toBe('ORA-12541');
    expect(normalizeFieldValue('ORA-12541').placeholder).toBe(false);
  });

  it('字段顺序颠倒能被认出来，规范顺序不会误报', () => {
    expect(isFieldOrderShuffled(['gw', 'iface', 'serial', 'code', 'biz', 'msg'])).toBe(false);
    expect(isFieldOrderShuffled(['biz', 'code', 'serial', 'iface', 'gw'])).toBe(true);
    // 只看两边都有的字段：多打一个自定义字段不算顺序乱。
    expect(isFieldOrderShuffled(['gw', 'trace', 'iface', 'serial'])).toBe(false);
  });

  it('同名字段重复时保留首次的值并把重复记下来（不静默覆盖）', () => {
    const parsed = parseKeyValueList('iface=IF_X serial=REQ1 code=ORA-1 biz=JS20261209000042 biz=JS20261209000043');
    expect(parsed.duplicates).toEqual(['biz']);
    expect(parsed.fields.biz).toBe('JS20261209000042');
  });

  it('冒号分隔的字段也能解析出来（另一种采集模板）', () => {
    const parsed = parseKeyValueList('gw: esb-gw-01 iface: IF_X serial: REQ1 code: ORA-1 biz: JS20261209000042');
    expect(parsed.separator).toBe(':');
    expect(parsed.fields.iface).toBe('IF_X');
    expect(parsed.fields.biz).toBe('JS20261209000042');
  });
});

describe('脏行不得产生假归属', () => {
  it('单号位写成空值时，不许从消息正文里再捞一个单号出来', () => {
    const record = rawRecord({
      snippet:
        '2026-12-09 23:02:27.009 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230029 code=ORA-12541 biz= msg="结算清单上传失败：单号 JS20261209000042 已重试" retry=0',
      fields: { biz: '', iface: 'IF_SETTLE_UPLOAD', serial: 'REQ20261209230029', code: 'ORA-12541' },
    });
    const guard = guardAttribution(record);
    expect(guard.allow_key_extraction).toBe(false);
    expect(guard.guard_id).toBe('G1');

    const normalized = normalizeRecord(record);
    expect(normalized.keys).toEqual([]);
    expect(normalized.event.business_keys).toEqual([]);
    expect(normalized.event.orphan_reason).toBe(ORPHAN_REASONS.NO_BUSINESS_KEY);
    expect(normalized.guard_note).toContain('不得挂到任何单据上');
  });

  it('缺关键字段的行只能计数与告警，抽不出业务单号', () => {
    const cases = [
      { fields: { iface: '', serial: 'REQ1', code: 'ORA-1' }, reason: ORPHAN_REASONS.NO_INTERFACE_CODE },
      { fields: { iface: 'IF_X', serial: '', code: 'ORA-1' }, reason: ORPHAN_REASONS.NO_REQUEST_SERIAL },
      { fields: { iface: 'IF_X', serial: 'REQ1', code: '' }, reason: ORPHAN_REASONS.NO_ERROR_CODE },
    ];
    for (const item of cases) {
      const record = rawRecord({
        snippet: '2026-12-09 23:02:11.004 [ERROR] biz=JS20261209000042',
        fields: item.fields,
        interface_code: item.fields.iface ?? '',
        request_serial: item.fields.serial ?? '',
        error_code: item.fields.code ?? '',
      });
      const guard = guardAttribution(record);
      expect(guard.allow_key_extraction).toBe(false);
      expect(guard.guard_id).toBe('G2');
      const normalized = normalizeRecord(record);
      expect(normalized.keys).toEqual([]);
      expect(normalized.event.orphan_reason).toBe(item.reason);
    }
  });

  it('关键字段齐备时护栏放行，单照常抽出', () => {
    const record = rawRecord({
      snippet:
        '2026-12-09 23:02:11.004 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230011 code=ORA-12541 biz=JS20261209000042',
      fields: { iface: 'IF_SETTLE_UPLOAD', serial: 'REQ20261209230011', code: 'ORA-12541', biz: 'JS20261209000042' },
    });
    const guard = guardAttribution(record);
    expect(guard.allow_key_extraction).toBe(true);
    expect(guard.guard_id).toBe('G0');
    expect(normalizeRecord(record).keys).toEqual(['JS20261209000042']);
  });

  it('全角单号不作归属键（按畸形处理，进待人工）', () => {
    const record = rawRecord({
      snippet:
        '2026-12-09 23:02:28.010 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230030 code=ORA-12541 biz=ＪＳ20261209000042',
      fields: { iface: 'IF_SETTLE_UPLOAD', serial: 'REQ20261209230030', code: 'ORA-12541', biz: 'ＪＳ20261209000042' },
    });
    const normalized = normalizeRecord(record);
    expect(normalized.keys).toEqual([]);
    expect(normalized.event.orphan_reason).toBe(ORPHAN_REASONS.MALFORMED_BUSINESS_KEY);
  });

  it('同名字段写了两个不同的单号 ⇒ 判歧义，不替人挑一个', () => {
    const parsed = parseGatewayLog(
      new TextEncoder().encode(
        '2026-12-09 23:02:30.012 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230032 code=ORA-12541 biz=JS20261209000042 biz=JS20261209000043 msg="上传失败" retry=0\n',
      ),
    );
    expect(parsed.records).toHaveLength(1);
    const record = parsed.records[0]!;
    expect(record.dirty_kinds).toContain('duplicate_field');
    const normalized = normalizeRecord({
      ...record,
      source: 'gateway-log',
      file_label: '19-duplicate-field.log',
    });
    expect(normalized.keys).toHaveLength(2);
    expect(normalized.event.orphan_reason).toBe(ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY);
  });

  it('缺关键字段的行在解析层就被挡住，根本不产出记录', () => {
    const parsed = parseGatewayLog(
      new TextEncoder().encode(
        '2026-12-09 23:02:22.001 [ERROR] gw=esb-gw-01 serial=REQ20261209230021 code=ORA-12541 biz=JS20261209000042 msg="上传失败" retry=0\n',
      ),
    );
    expect(parsed.records).toHaveLength(0);
    expect(parsed.stats.dirty_counts.missing_interface_code).toBe(1);
  });
});

describe('脏行统计与运行指标', () => {
  it('按脏形态分类计数，且每种形态都有位置（没命中的记 0）', () => {
    const stats = emptyDirtyStats();
    expect(Object.keys(stats)).toHaveLength(ALL_DIRTY_KINDS.length);
    countDirty(stats, 'empty_line');
    countDirty(stats, 'empty_line');
    countDirty(stats, 'missing_request_serial');
    expect(stats.empty_line).toBe(2);
    expect(stats.missing_request_serial).toBe(1);
    expect(stats.truncated_tail).toBe(0);
    expect(dirtyTotal(stats)).toBe(3);
  });

  it('两份统计可合并，合并后各形态计数相加', () => {
    const left = emptyDirtyStats();
    const right = emptyDirtyStats();
    countDirty(left, 'empty_line');
    countDirty(right, 'empty_line');
    countDirty(right, 'duplicate_field');
    const merged = mergeDirtyStats(left, right);
    expect(merged.empty_line).toBe(2);
    expect(merged.duplicate_field).toBe(1);
  });

  it('脏形态统计写成运行指标：总数 + 每类 + 比例', () => {
    const stats = emptyDirtyStats();
    countDirty(stats, 'empty_line');
    countDirty(stats, 'missing_request_serial');
    const rows = dirtyMetricRows(stats, 'gateway-2026-12-09.log', 100, '2026-12-10T00:00:00.000Z');
    const byKey = new Map(rows.map((row) => [row.metric_key, row.metric_value]));
    expect(byKey.get('dirty_rows_total')).toBe(2);
    expect(byKey.get('dirty_rows.empty_line')).toBe(1);
    expect(byKey.get('dirty_rows.missing_request_serial')).toBe(1);
    expect(byKey.get('dirty_rows_ratio')).toBeCloseTo(0.02, 6);
    expect(rows.every((row) => row.source === 'gateway-2026-12-09.log')).toBe(true);
  });

  it('比例的分母为 0 时记 0，不出现除零', () => {
    const rows = dirtyMetricRows(emptyDirtyStats(), 'gateway.log', 0, '2026-12-10T00:00:00.000Z');
    const ratio = rows.find((row) => row.metric_key === 'dirty_rows_ratio');
    expect(ratio?.metric_value).toBe(0);
  });

  it('统计摘要按数量从大到小排，给值班工程师看「哪类最脏」', () => {
    const stats = emptyDirtyStats();
    countDirty(stats, 'empty_line');
    countDirty(stats, 'missing_request_serial');
    countDirty(stats, 'missing_request_serial');
    expect(summarizeDirty(stats)).toBe('缺请求流水号 2 · 空行 1');
  });

  it('解析层统计里，粗粒度计数与分类计数同时在（两者互不替代）', () => {
    const parsed = parseGatewayLog(
      new TextEncoder().encode(
        [
          '2026-12-09 23:02:11.004 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230011 code=ORA-12541 biz=JS20261209000042 msg="上传失败" retry=0',
          '',
          '   ',
          '2026-12-09 23:02:22.001 [ERROR] gw=esb-gw-01 serial=REQ20261209230021 code=ORA-12541 biz=JS20261209000042 msg="上传失败" retry=0',
        ].join('\n') + '\n',
      ),
    );
    expect(parsed.stats.skipped_empty).toBe(2);
    expect(parsed.stats.dirty_counts.empty_line).toBe(1);
    expect(parsed.stats.dirty_counts.whitespace_only).toBe(1);
    expect(parsed.stats.skipped_missing_field).toBe(1);
    expect(parsed.stats.dirty_counts.missing_interface_code).toBe(1);
  });
});

describe('单号位字段名', () => {
  it('网关日志里写单号的位有多个别名，护栏认得全', () => {
    expect(BUSINESS_KEY_FIELDS).toContain('biz');
    expect(BUSINESS_KEY_FIELDS).toContain('order_no');
    for (const field of BUSINESS_KEY_FIELDS) {
      const record = rawRecord({
        snippet: `2026-12-09 23:02:11.004 [ERROR] ${field}= msg="结算清单上传失败：单号 JS20261209000042 已重试"`,
        fields: { [field]: '' },
      });
      expect(guardAttribution(record).allow_key_extraction).toBe(false);
    }
  });
});
