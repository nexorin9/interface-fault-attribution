import type { RawRecord } from './types.ts';

/**
 * 三种取数形态的**一致性契约**。
 *
 * ── 这份契约在说什么 ──────────────────────────────────────────────────────
 *
 * spec.md §2.2 要求「三种 adapter 必须产出**逐字段相等**的同一结构」。
 * 「结构」在这里指两件事，缺一不可：
 *
 * 1. **形状一致** —— 三条路产出的统一记录（`RawRecord`）**字段集完全相同**：
 *    字段名一样、类型一样、缺的地方一律**空串**而不是 `undefined` / `null`。
 *    形状变了，判定内核里那些「按字段名取证据」的代码就会静默取空 ——
 *    这正是源产品的线级契约测试要拦的那类改动。
 * 2. **共有事实逐字段相等** —— 同一件事（一次接口失败）经三条路读进来，
 *    **三条路都能表达的那几个事实必须逐字段相等**：
 *    接口编码、发生时间。其余事实（业务单号 / 请求流水号 / 错误码 / 单据状态 /
 *    金额 / 科室 / 工单号）**有的路有、有的路没有** ——
 *    没有的那条路**一律留空串**，**不臆造**。
 *
 * ── 为什么不是「三条路产出完全相同的对象」 ──────────────────────────────────
 *
 * 因为那在业务上是假的：网关日志里**没有**单据状态，工单历史里**没有**请求流水号，
 * HIS 视图里**没有**错误码。硬要三条路产出同一个对象，就得靠某一路去**编**，
 * 那等于把「这条证据不存在」说成「这条证据是空的」——
 * 后者会被下游当成「查到了但没值」，前者才是「这条证据不存在」。
 * 所以这里的做法是：**能比的逐字段比，不能比的明确留空**。
 *
 * ── 与参考实现的语义对应（任务 29 要求留痕）───────────────────────────────
 *
 * 1. **方向标注的报文契约测试**
 *    （`github_ref/macro/crates/agent_runtime_protocol/src/testing.rs`
 *    L37-52 `Direction::ToRuntime` / `ToServer` + L144 `WireTest`）：
 *    源产品把每条消息按**方向**标注，同一份 transcript 在对端**反着解释一遍**，
 *    断言的是「同一个结构，两边长得一样」。
 *    融合后：三条取数路就是三个方向 —— 同一份样例分别灌进去，
 *    产出的统一记录必须**逐字段相等**。
 * 2. **对不上就指名差异，不猜哪儿错了**
 *    （同文件 L186-215 `WireTest::run` 的 `Mismatch { step, direction, expected, actual }`）：
 *    源产品的契约测试**不整包对比**，而是把「期望什么、实际什么」指出来。
 *    融合后：{@link diffCanonical} 逐字段列差异，{@link formatCanonicalDiff} 把它写成
 *    人能读的一行行 —— **只把差异指名，不猜**。
 */

/** 取数方向（三种取数形态）。 */
export type AdapterDirection = 'file-drop' | 'sql-view' | 'http-itsm';

/** 全部取数方向（顺序固定，便于逐行打印对照表）。 */
export const ADAPTER_DIRECTIONS: readonly AdapterDirection[] = ['file-drop', 'sql-view', 'http-itsm'];

/** 取数方向的中文名（界面与报告里用）。 */
export const DIRECTION_LABELS: Record<AdapterDirection, string> = {
  'file-drop': '网关错误日志投递目录',
  'sql-view': 'HIS 只读视图',
  'http-itsm': '院内 ITSM 工单历史',
};

/**
 * 统一记录里**逐字段比对**的字段清单（顺序固定）。
 *
 * 字段名的含义按「业务事实」定，不按「哪条路来的」定 ——
 * 所以 `order_status`（业务单据状态）与 `ticket_status`（工单状态）是两个字段，
 * 不会因为都叫 `status` 就被混成一样。
 */
export const CANONICAL_FIELDS = [
  'interface_code',
  'occurred_at',
  'business_key',
  'request_serial',
  'error_code',
  'order_status',
  'amount',
  'dept',
  'ticket_id',
  'ticket_status',
] as const;

export type CanonicalField = (typeof CANONICAL_FIELDS)[number];

/** 统一记录的可比对投影。 */
export type CanonicalRecord = Record<CanonicalField, string>;

/**
 * 各方向下，各个事实落在统一记录的 `fields` 里的哪个键。
 *
 * **没登记的方向 ⇒ 该事实在这条路上不存在 ⇒ 留空串。**
 */
const FIELD_SOURCES: Record<AdapterDirection, Partial<Record<CanonicalField, readonly string[]>>> = {
  'file-drop': {
    business_key: ['biz', 'business_key', 'order_no'],
    request_serial: ['serial', 'request_serial'],
    error_code: ['code', 'error_code'],
  },
  'sql-view': {
    business_key: ['business_key'],
    order_status: ['status'],
    amount: ['amount'],
    dept: ['dept'],
  },
  'http-itsm': {
    ticket_id: ['ticket_id'],
    ticket_status: ['status'],
  },
};

/**
 * **跨方向必定相等**的字段（三条路都能表达的事实）。
 *
 * 只有这两个：接口编码与发生时间。
 * 业务单号在文件投递与只读视图里都有，但工单历史里没有（那是自由文本，交给模型抽取）；
 * 请求流水号与错误码只有网关侧有；单据状态与金额科室只有 HIS 侧有。
 */
export const CROSS_DIRECTION_FIELDS: readonly CanonicalField[] = ['interface_code', 'occurred_at'];

/** 统一记录的字段集（形状指纹，顺序固定）。 */
export const UNIFIED_RECORD_FIELDS: readonly string[] = [
  'continuation_lines',
  'dirty_kinds',
  'encoding',
  'error_code',
  'fields',
  'file_label',
  'interface_code',
  'level',
  'line_no',
  'occurred_at',
  'request_serial',
  'snippet',
  'source',
];

/**
 * 把一条统一记录投影成**可逐字段比对**的规范形状。
 *
 * @param direction 这条记录来自哪条取数路
 * @param record 统一记录
 */
export function canonicalize(direction: AdapterDirection, record: RawRecord): CanonicalRecord {
  const out = {} as CanonicalRecord;
  for (const field of CANONICAL_FIELDS) out[field] = '';

  out.interface_code = record.interface_code ?? '';
  out.occurred_at = record.occurred_at ?? '';

  const sources = FIELD_SOURCES[direction];
  for (const field of CANONICAL_FIELDS) {
    const keys = sources[field];
    if (!keys) continue;
    for (const key of keys) {
      const value = record.fields?.[key];
      if (value !== undefined && value !== null && value !== '') {
        out[field] = value;
        break;
      }
    }
  }
  return out;
}

/** 一处字段级差异。 */
export interface CanonicalFieldDiff {
  /** 字段名。 */
  field: CanonicalField;
  /** 期望值。 */
  expected: string;
  /** 实际值。 */
  actual: string;
}

/**
 * 逐字段比对两份规范形状。
 *
 * **只列不一样的字段** —— 一致的字段不占地方，
 * 免得差异被淹没在一堆「都一样」里（源产品 `WireTestFailure::Mismatch` 的同一纪律）。
 *
 * @param expected 期望
 * @param actual 实际
 */
export function diffCanonical(expected: CanonicalRecord, actual: CanonicalRecord): CanonicalFieldDiff[] {
  const diffs: CanonicalFieldDiff[] = [];
  for (const field of CANONICAL_FIELDS) {
    const e = expected[field] ?? '';
    const a = actual[field] ?? '';
    if (e !== a) diffs.push({ field, expected: e, actual: a });
  }
  return diffs;
}

/**
 * 把字段级差异写成**人能读**的一段话。
 *
 * @param diffs 字段级差异
 * @param context 上下文（哪条路、哪一步）
 */
export function formatCanonicalDiff(diffs: readonly CanonicalFieldDiff[], context?: string): string {
  const head = context ? `一致性断言失败：${context}` : '一致性断言失败';
  if (diffs.length === 0) return `${head}（无字段差异）`;
  const lines = diffs.map(
    (diff) => `  字段 ${diff.field}：期望「${diff.expected}」，实际「${diff.actual}」`,
  );
  return [head, ...lines].join('\n');
}

/**
 * 断言两份规范形状**逐字段相等**；不等就抛出带字段级差异的错误。
 *
 * @param direction 取数方向
 * @param expected 期望
 * @param actual 实际
 */
export function assertCanonicalEqual(
  direction: AdapterDirection,
  expected: CanonicalRecord,
  actual: CanonicalRecord,
): void {
  const diffs = diffCanonical(expected, actual);
  if (diffs.length > 0) {
    throw new Error(
      formatCanonicalDiff(diffs, `取数形态「${DIRECTION_LABELS[direction]}」的统一记录与期望不一致`),
    );
  }
}

/**
 * 断言两个方向的**共有事实**逐字段相等。
 *
 * @param left 方向一
 * @param right 方向二
 * @param leftRecord 方向一的规范形状
 * @param rightRecord 方向二的规范形状
 */
export function assertCrossDirectionEqual(
  left: AdapterDirection,
  right: AdapterDirection,
  leftRecord: CanonicalRecord,
  rightRecord: CanonicalRecord,
): void {
  const diffs: CanonicalFieldDiff[] = [];
  for (const field of CROSS_DIRECTION_FIELDS) {
    const l = leftRecord[field] ?? '';
    const r = rightRecord[field] ?? '';
    if (l !== r) diffs.push({ field, expected: l, actual: r });
  }
  if (diffs.length > 0) {
    throw new Error(
      formatCanonicalDiff(
        diffs,
        `取数形态「${DIRECTION_LABELS[left]}」与「${DIRECTION_LABELS[right]}」的共有事实不一致`,
      ),
    );
  }
}

/** 取一条统一记录的**形状指纹**（字段名清单，已排序）。 */
export function unifiedRecordShape(record: RawRecord): string[] {
  return Object.keys(record).sort();
}

/**
 * 比对两个形状指纹，返回**只在一边出现的字段**。
 *
 * @param expected 期望形状
 * @param actual 实际形状
 */
export function diffShape(expected: readonly string[], actual: readonly string[]): string[] {
  const left = new Set(expected);
  const right = new Set(actual);
  const only: string[] = [];
  for (const field of expected) if (!right.has(field)) only.push(`缺 ${field}`);
  for (const field of actual) if (!left.has(field)) only.push(`多 ${field}`);
  return only;
}

/**
 * 断言多条统一记录的**形状完全一致**（字段集相同）。
 *
 * @param entries 带方向的统一记录
 */
export function assertSameShape(entries: readonly { direction: AdapterDirection; record: RawRecord }[]): void {
  const [first, ...rest] = entries;
  if (first === undefined) return;
  const expected = unifiedRecordShape(first.record);
  for (const entry of rest) {
    const actual = unifiedRecordShape(entry.record);
    const only = diffShape(expected, actual);
    if (only.length > 0) {
      throw new Error(
        `统一记录形状不一致：「${DIRECTION_LABELS[first.direction]}」与「${DIRECTION_LABELS[entry.direction]}」` +
          `字段集不同：${only.join('、')}`,
      );
    }
  }
}

/**
 * 一致性报告的一行（三条路各一行）。
 *
 * @param direction 取数方向
 * @param record 规范形状
 */
export interface ConformanceRow {
  /** 取数方向。 */
  direction: AdapterDirection;
  /** 方向中文名。 */
  label: string;
  /** 规范形状。 */
  canonical: CanonicalRecord;
  /** 该方向**能表达**的事实（其余留空）。 */
  present: CanonicalField[];
  /** 该方向**表达不了**的事实（留空串）。 */
  absent: CanonicalField[];
}

/**
 * 汇总三条路的一致性报告行。
 *
 * @param entries 带方向的统一记录
 */
export function buildConformanceRows(
  entries: readonly { direction: AdapterDirection; record: RawRecord }[],
): ConformanceRow[] {
  return entries.map((entry) => {
    const canonical = canonicalize(entry.direction, entry.record);
    const present: CanonicalField[] = [];
    const absent: CanonicalField[] = [];
    for (const field of CANONICAL_FIELDS) {
      if ((canonical[field] ?? '') === '') absent.push(field);
      else present.push(field);
    }
    return {
      direction: entry.direction,
      label: DIRECTION_LABELS[entry.direction],
      canonical,
      present,
      absent,
    };
  });
}
