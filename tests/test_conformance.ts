import { describe, expect, it } from 'vitest';
import {
  ADAPTER_DIRECTIONS,
  CANONICAL_FIELDS,
  CROSS_DIRECTION_FIELDS,
  DIRECTION_LABELS,
  assertCanonicalEqual,
  assertCrossDirectionEqual,
  assertSameShape,
  buildConformanceRows,
  canonicalize,
  diffCanonical,
  diffShape,
  formatCanonicalDiff,
  unifiedRecordShape,
  type AdapterDirection,
  type CanonicalRecord,
} from '../src/adapters/conformance.ts';
import type { RawRecord } from '../src/adapters/types.ts';
import {
  CONFORMANCE_SAMPLE_DIR,
  loadConformanceSample,
  readFileDropRecords,
  readItsmRecords,
  readSqlViewRecords,
} from './support/conformance-sample.ts';

/**
 * 三 adapter 一致性测试（spec.md §2.2）。
 *
 * **同一份样例**（`tests/samples/conformance/`）分别经三条取数路读进来：
 * 网关错误日志投递目录 / HIS 只读视图 / 院内 ITSM 工单历史。
 * 三条路必须产出**同一个内部结构**：
 *
 * - **形状一致** —— 字段集完全相同（字段名、类型、缺则空串的口径一致）；
 * - **共有事实逐字段相等** —— 接口编码与发生时间三条路必须一样；
 * - **不能比的明确留空** —— 该形态表达不了的事实在该路一律空串，不臆造。
 *
 * ── 与参考实现的语义对应（任务 29 要求留痕）───────────────────────────────
 *
 * `github_ref/macro/crates/agent_runtime_protocol/src/testing.rs`
 * L37-52 `Direction::ToRuntime` / `ToServer` + L144 `WireTest`：
 * 源产品把消息按**方向**标注，同一份 transcript 在对端**反着解释一遍**，
 * 断言的是「同一个结构，两边长得一样」；L186-215 的 `Mismatch { step, direction, expected, actual }`
 * 则规定：对不上时**只把差异指名**，不整包对比、不猜哪儿错了。
 *
 * 融合后：三条取数路就是三个方向；不一致时报「第几条路、哪个字段、期望什么、实际什么」。
 *
 * **替身只出现在 `tests/support/conformance-sample.ts`（测试数据层）**：
 * 产品代码里的三个 adapter 都是真的出站客户端。
 */

/** 取一条记录（测试里不接受 undefined 静默通过）。 */
function first<T>(items: readonly T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error('期望至少有一个元素，实际为空');
  return item;
}

/** 一份空的规范形状。 */
function blankCanonical(): CanonicalRecord {
  const out = {} as CanonicalRecord;
  for (const field of CANONICAL_FIELDS) out[field] = '';
  return out;
}

describe('三 adapter 一致性 · 同一份样例走三条路', () => {
  it('三条取数路各读出一条统一记录', async () => {
    const [drop, view, itsm] = await Promise.all([
      readFileDropRecords(),
      readSqlViewRecords(),
      readItsmRecords(),
    ]);
    expect(drop.records).toHaveLength(1);
    expect(view.records).toHaveLength(1);
    expect(itsm.records).toHaveLength(1);
  });

  it('三条路产出的统一记录形状完全相同（字段集一致）', async () => {
    const [drop, view, itsm] = await Promise.all([
      readFileDropRecords(),
      readSqlViewRecords(),
      readItsmRecords(),
    ]);
    const entries = [
      { direction: 'file-drop' as AdapterDirection, record: first(drop.records) },
      { direction: 'sql-view' as AdapterDirection, record: first(view.records) },
      { direction: 'http-itsm' as AdapterDirection, record: first(itsm.records) },
    ];
    // 不抛错即通过（assertSameShape 自己会报「缺哪个字段 / 多哪个字段」）。
    expect(() => assertSameShape(entries)).not.toThrow();

    const shapes = entries.map((entry) => unifiedRecordShape(entry.record).join(','));
    expect(new Set(shapes).size).toBe(1);
    expect(shapes[0]?.split(',')).toHaveLength(13);
  });

  it('形状不一致时能指名缺哪个字段、多哪个字段', () => {
    const only = diffShape(['a', 'b', 'c'], ['a', 'c', 'd']);
    expect(only).toContain('缺 b');
    expect(only).toContain('多 d');
  });

  it('每条路逐字段等于样例声明的期望（不一致时报字段级差异）', async () => {
    const sample = loadConformanceSample();
    const [drop, view, itsm] = await Promise.all([
      readFileDropRecords(),
      readSqlViewRecords(),
      readItsmRecords(),
    ]);
    const entries: { direction: AdapterDirection; record: RawRecord }[] = [
      { direction: 'file-drop', record: first(drop.records) },
      { direction: 'sql-view', record: first(view.records) },
      { direction: 'http-itsm', record: first(itsm.records) },
    ];
    for (const entry of entries) {
      const actual = canonicalize(entry.direction, entry.record);
      expect(() =>
        assertCanonicalEqual(entry.direction, sample.expected[entry.direction], actual),
      ).not.toThrow();
    }
  });

  it('跨方向的共有事实（接口编码 / 发生时间）三条路逐字段相等', async () => {
    const [drop, view, itsm] = await Promise.all([
      readFileDropRecords(),
      readSqlViewRecords(),
      readItsmRecords(),
    ]);
    const canonical = new Map<AdapterDirection, CanonicalRecord>([
      ['file-drop', canonicalize('file-drop', first(drop.records))],
      ['sql-view', canonicalize('sql-view', first(view.records))],
      ['http-itsm', canonicalize('http-itsm', first(itsm.records))],
    ]);
    for (const field of CROSS_DIRECTION_FIELDS) {
      const values = ADAPTER_DIRECTIONS.map((direction) => canonical.get(direction)?.[field] ?? '');
      expect(new Set(values).size, `字段 ${field} 三条路应当相等`).toBe(1);
      expect(values[0]).not.toBe('');
    }
    // 成对断言（抛错信息里带方向名）。
    expect(() =>
      assertCrossDirectionEqual(
        'file-drop',
        'sql-view',
        canonical.get('file-drop') as CanonicalRecord,
        canonical.get('sql-view') as CanonicalRecord,
      ),
    ).not.toThrow();
  });

  it('该形态表达不了的事实在该路一律空串（不臆造、不填 undefined）', async () => {
    const [drop, view, itsm] = await Promise.all([
      readFileDropRecords(),
      readSqlViewRecords(),
      readItsmRecords(),
    ]);
    const dropCanonical = canonicalize('file-drop', first(drop.records));
    const viewCanonical = canonicalize('sql-view', first(view.records));
    const itsmCanonical = canonicalize('http-itsm', first(itsm.records));

    // 网关侧没有单据状态 / 金额 / 科室，也没有工单号。
    expect(dropCanonical.order_status).toBe('');
    expect(dropCanonical.amount).toBe('');
    expect(dropCanonical.dept).toBe('');
    expect(dropCanonical.ticket_id).toBe('');
    // HIS 侧没有请求流水号与错误码，也没有工单号。
    expect(viewCanonical.request_serial).toBe('');
    expect(viewCanonical.error_code).toBe('');
    expect(viewCanonical.ticket_id).toBe('');
    // 工单历史没有业务单号 / 流水号 / 错误码 / 单据状态 / 金额 / 科室。
    expect(itsmCanonical.business_key).toBe('');
    expect(itsmCanonical.request_serial).toBe('');
    expect(itsmCanonical.error_code).toBe('');
    expect(itsmCanonical.order_status).toBe('');
    expect(itsmCanonical.amount).toBe('');
    expect(itsmCanonical.dept).toBe('');

    // 「空」是空串，不是 undefined / null / 'null'。
    for (const canonical of [dropCanonical, viewCanonical, itsmCanonical]) {
      for (const field of CANONICAL_FIELDS) {
        expect(typeof canonical[field]).toBe('string');
        expect(canonical[field]).not.toBe('undefined');
        expect(canonical[field]).not.toBe('null');
      }
    }
  });

  it('编码标签三条路一致（本样例都是 UTF-8）', async () => {
    const [drop, view, itsm] = await Promise.all([
      readFileDropRecords(),
      readSqlViewRecords(),
      readItsmRecords(),
    ]);
    const encodings = [
      first(drop.records).encoding,
      first(view.records).encoding,
      first(itsm.records).encoding,
    ];
    expect(new Set(encodings).size).toBe(1);
    expect(encodings[0]).toBe('utf-8');
  });

  it('一致性报告区分「这条路有什么 / 没有什么」', async () => {
    const [drop, view, itsm] = await Promise.all([
      readFileDropRecords(),
      readSqlViewRecords(),
      readItsmRecords(),
    ]);
    const rows = buildConformanceRows([
      { direction: 'file-drop', record: first(drop.records) },
      { direction: 'sql-view', record: first(view.records) },
      { direction: 'http-itsm', record: first(itsm.records) },
    ]);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.label).toBe(DIRECTION_LABELS['file-drop']);
    expect(rows[0]?.present).toContain('request_serial');
    expect(rows[0]?.absent).toContain('order_status');
    expect(rows[1]?.present).toContain('order_status');
    expect(rows[1]?.absent).toContain('request_serial');
    expect(rows[2]?.present).toContain('ticket_id');
    expect(rows[2]?.absent).toContain('business_key');
  });
});

describe('三 adapter 一致性 · 三份形态文件讲的是同一件事', () => {
  it('网关日志行、HIS 视图行、工单三份形态文件与样例事实逐项对得上', async () => {
    const sample = loadConformanceSample();
    const fact = sample.fact;

    const [drop, view, itsm] = await Promise.all([
      readFileDropRecords(),
      readSqlViewRecords(),
      readItsmRecords(),
    ]);

    const dropRecord = first(drop.records);
    expect(dropRecord.interface_code).toBe(fact.interface_code);
    expect(dropRecord.request_serial).toBe(fact.request_serial);
    expect(dropRecord.error_code).toBe(fact.error_code);
    expect(dropRecord.fields.biz).toBe(fact.business_key);

    const viewRecord = first(view.records);
    expect(viewRecord.fields.business_key).toBe(fact.business_key);
    expect(viewRecord.fields.status).toBe(fact.order_status);
    expect(viewRecord.fields.amount).toBe(fact.amount);
    expect(viewRecord.fields.dept).toBe(fact.dept);

    const itsmRecord = first(itsm.records);
    expect(itsmRecord.fields.ticket_id).toBe(fact.ticket_id);
    expect(itsmRecord.fields.status).toBe(fact.ticket_status);
  });

  it('样例目录就是三条路共用的那一份样例', () => {
    expect(CONFORMANCE_SAMPLE_DIR.endsWith('conformance')).toBe(true);
  });
});

describe('一致性断言 · 字段级差异只指名，不整包对比', () => {
  it('只有不一样的字段进差异清单', () => {
    const expected = blankCanonical();
    expected.interface_code = 'IF_SETTLE_UPLOAD';
    expected.business_key = 'JS20261209000042';
    const actual = { ...expected };
    actual.business_key = 'JS20261209000077';
    const diffs = diffCanonical(expected, actual);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.field).toBe('business_key');
    expect(diffs[0]?.expected).toBe('JS20261209000042');
    expect(diffs[0]?.actual).toBe('JS20261209000077');
  });

  it('差异输出写清「哪个字段、期望什么、实际什么」', () => {
    const expected = blankCanonical();
    const actual = blankCanonical();
    actual.occurred_at = '2026-12-09T22:14:07.331+08:00';
    const text = formatCanonicalDiff(diffCanonical(expected, actual), '取数形态「HIS 只读视图」');
    expect(text).toContain('一致性断言失败');
    expect(text).toContain('取数形态「HIS 只读视图」');
    expect(text).toContain('字段 occurred_at');
    expect(text).toContain('期望「」');
    expect(text).toContain('实际「2026-12-09T22:14:07.331+08:00」');
    // 一致的字段不进差异清单（不整包对比）。
    expect(text).not.toContain('字段 interface_code');
  });

  it('断言不通过时抛出带字段级差异的错误', () => {
    const expected = blankCanonical();
    const actual = blankCanonical();
    actual.ticket_id = 'TK-2026-1209-0001';
    let caught: unknown;
    try {
      assertCanonicalEqual('http-itsm', expected, actual);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('字段 ticket_id');
    expect((caught as Error).message).toContain('TK-2026-1209-0001');
  });
});
