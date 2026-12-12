import { extractKeysFromSnippets } from '../../core/attribution/key-extract.ts';
import { computeEventFp, DEFAULT_TIME_BUCKET_SECONDS } from '../../core/fingerprint.ts';
import { ORPHAN_REASONS, type EvidenceRef, type FailureEvent } from '../../core/types.ts';
import type { RawRecord } from '../types.ts';
import { type DirtyRowKind } from './dirty.ts';

/**
 * 字段归一与记录归一（spec.md §2.2）。
 *
 * 三种取数形态（文件投递 / 只读 SQL 视图 / 正式 HTTP 接口）读出来的原始数据
 * 各不相同，但**归一之后必须逐字段相等** —— 这是「三 adapter 一致性测试」能成立的前提，
 * 也是判定内核只认一种输入结构的理由。
 *
 * 归一做五件事：
 *
 * 1. **算事件指纹**（幂等键）：`hash(接口编码, 流水号, 归一化错误码, 时间窗桶)`；
 * 2. **抽业务单号**：0 个 ⇒ 孤儿，≥2 个互不相容 ⇒ 歧义，**两者都拒判**；
 * 3. **挂证据行**：定位串固定 `文件名:行号`，行号可复现定位；
 * 4. **标来源**：网关日志 ⇒ `gateway-log`，证据行带原始编码；
 * 5. **脏行护栏**（任务 26）：缺关键字段、单号位是空值的行**不得被抽成业务单号**。
 *
 * 归一**不判定**「这笔单归给谁」—— 那是归属路由的活。这里只保证三种源
 * 交出来的数据结构一模一样。
 *
 * ── 字段归一为什么放在这一层（任务 26）─────────────────────────────────
 *
 * 真实网关日志里，同一个字段的写法能差出七八种：时间戳有五六种格式，
 * 单号位可能写成空、写成 `null`、写成全角，字段名可能用全角，
 * 字段顺序可能颠倒，分隔符可能用冒号而不是等号。
 * 这些差异**都不该影响归属判定**，但**必须被计数**（值班工程师要知道哪类脏数据在涨）。
 * 所以归一做两件事：**把能救的救回来**（时间格式、全角字段名、字段顺序），
 * **把救不回来的挡在门外**（缺关键字段、单号位空值）。
 */

/** 归一选项。 */
export interface NormalizeOptions {
  /** 时间窗桶宽（秒）。默认 60。 */
  bucket_seconds?: number | undefined;
}

/** 一条记录的归一结果。 */
export interface NormalizedRecord {
  /** 归一后的事件。 */
  event: FailureEvent;
  /** 证据行（与 event.evidence_refs 同一份，便于调用方直接用）。 */
  evidence: EvidenceRef;
  /** 抽键结果（孤儿 / 歧义的原因码在这里）。 */
  keys: string[];
  /** 拒判 / 孤儿原因码。 */
  orphan_reason?: string | undefined;
  /** 本行命中的脏形态（取数层打的标记，这里原样带出）。 */
  dirty_kinds: readonly DirtyRowKind[];
  /** 脏行护栏的判定说明（守门时写明「为什么不抽键」）。 */
  guard_note?: string | undefined;
}

/** ────────────────────────────────────────────────────────────────────────
 *  一、字段级归一
 *  ──────────────────────────────────────────────────────────────────────── */

/** 全角字符折半角（只折 ASCII 可见区，汉字与中文标点不动）。 */
export function toHalfWidth(text: string): string {
  // 绝大多数字段名本来就是半角 —— 先测再折，省掉一次字符串重建（解析热路径）。
  if (!/[！-～]/.test(text)) return text;
  return text.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/** 空值占位符。日志里写这些值时，业务上等于「没写」。 */
export const PLACEHOLDER_VALUES: ReadonlySet<string> = new Set([
  '',
  'null',
  'nil',
  'none',
  'undefined',
  'n/a',
  'na',
  '-',
  '--',
  '无',
  '空',
]);

/**
 * 判断一个字段值是不是「写了等于没写」。
 *
 * @param value 字段原值
 */
export function isPlaceholderValue(value: string): boolean {
  return PLACEHOLDER_VALUES.has(value.trim().toLowerCase());
}

/**
 * 字段名归一：折半角 + 转小写 + 去空白。
 *
 * 网关日志的字段名一般是 ASCII，但也有采集器写成全角（`ｉface=`）。
 * 字段名折半角是**结构层**的归一，不涉及业务值，因此是安全的。
 *
 * @param raw 字段名原值
 * @returns 归一后的字段名 + 是否命中全角
 */
export function normalizeFieldName(raw: string): { name: string; fullwidth: boolean } {
  const trimmed = raw.trim();
  const half = toHalfWidth(trimmed);
  return { name: half.toLowerCase(), fullwidth: half !== trimmed };
}

/**
 * 字段值归一：去首尾空白；占位符转成空串。
 *
 * **不做全角折半角**：单号位上的全角字符是一种「脏」，
 * 要让归属层看得见（判畸形、进人工），而不是悄悄折成半角当合法单号。
 *
 * @param raw 字段值原值
 * @returns 归一后的值 + 是否是占位符
 */
export function normalizeFieldValue(raw: string): { value: string; placeholder: boolean } {
  const trimmed = raw.trim();
  const placeholder = isPlaceholderValue(trimmed);
  return { value: placeholder ? '' : trimmed, placeholder };
}

/**
 * 时间戳归一：多种现场写法 ⇒ 同一个 ISO8601 串。
 *
 * 支持的写法（都是院内网关日志里真实出现过的）：
 *
 * | 写法 | 例子 |
 * |---|---|
 * | 规范写法 | `2026-12-09 22:14:07.331` |
 * | `T` 分隔 | `2026-12-09T22:14:07.331` |
 * | 无毫秒 | `2026-12-09 22:14:07` |
 * | 斜杠日期 | `2026/12/09 22:14:07.331` |
 * | 逗号毫秒 | `2026-12-09T22:14:07,331` |
 * | 带时区 | `2026-12-09 22:14:07+08:00` / `...Z` |
 * | 全角冒号 | `2026-12-09 22：14：07` |
 *
 * 没有时区偏移的按**院内本地时间 +08:00** 解读 —— 这样无论哪台机器跑，
 * 算出来的事件指纹都一样。
 *
 * @param raw 时间戳原值
 * @returns 归一结果；认不出时 `iso` 为 null
 */
export function normalizeTimestamp(raw: string): {
  iso: string | null;
  /** 是否不是规范写法（⇒ 记一条「时间格式变体」）。 */
  variant: boolean;
  /** 写法说明（认不出时为空串）。 */
  format: string;
} {
  const text = raw.trim();
  const match =
    /^(\d{4})([-/.])(\d{2})\2(\d{2})([ T])(\d{2})[:：](\d{2})[:：](\d{2})(?:([.,])(\d{1,6}))?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      text,
    );
  if (!match) return { iso: null, variant: false, format: '' };

  const [, y, dateSep, mo, d, timeSep, h, mi, s, fracSep, fracRaw, offsetRaw] = match;
  const frac = (fracRaw ?? '').padEnd(3, '0').slice(0, 3);
  const hasFullWidthColon = /[:：]/.test(`${h}:${mi}:${s}`) && text.includes('：');

  let offset = '+08:00';
  if (offsetRaw) {
    if (offsetRaw === 'Z') offset = '+00:00';
    else offset = offsetRaw.includes(':') ? offsetRaw : `${offsetRaw.slice(0, 3)}:${offsetRaw.slice(3)}`;
  }

  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}.${frac}${offset}`;
  if (Number.isNaN(Date.parse(iso))) return { iso: null, variant: false, format: '' };

  const canonical =
    dateSep === '-' &&
    timeSep === ' ' &&
    fracSep === '.' &&
    (fracRaw ?? '').length === 3 &&
    !offsetRaw &&
    !hasFullWidthColon;

  return {
    iso,
    variant: !canonical,
    format: canonical ? 'yyyy-MM-dd HH:mm:ss.SSS' : `${text}（非规范写法，已归一）`,
  };
}

/**
 * 网关日志的字段规范顺序。
 *
 * 现场日志大多按这个顺序写；顺序颠倒说明采集模板改过 —— 本身不影响解析，
 * 但值得计数（模板改过往往意味着还有别的字段也变了）。
 */
export const CANONICAL_FIELD_ORDER: readonly string[] = [
  'gw',
  'iface',
  'serial',
  'code',
  'biz',
  'msg',
  'retry',
];

/**
 * 判断字段顺序是否与规范顺序一致。
 *
 * 只看**两边都有的字段**的相对顺序：采集器多打一个字段不算顺序乱。
 *
 * @param order 字段出现顺序（归一后的字段名）
 * @returns 是否顺序颠倒
 */
export function isFieldOrderShuffled(order: readonly string[]): boolean {
  const canonicalIndex = (name: string): number => CANONICAL_FIELD_ORDER.indexOf(name);
  let last = -1;
  for (const name of order) {
    const index = canonicalIndex(name);
    if (index < 0) continue;
    if (index < last) return true;
    last = index;
  }
  return false;
}

/** ────────────────────────────────────────────────────────────────────────
 *  二、脏行护栏（任务 26 的核心纪律）
 *  ──────────────────────────────────────────────────────────────────────── */

/** 业务单号字段名（网关日志里写单号的位）。 */
export const BUSINESS_KEY_FIELDS: readonly string[] = ['biz', 'order_no', 'orderno', 'order_id'];

/** 护栏判定结果。 */
export interface AttributionGuard {
  /** 是否允许按片段抽业务单号。 */
  allow_key_extraction: boolean;
  /** 不允许时的拒判原因码。 */
  orphan_reason?: string | undefined;
  /** 命中的护栏编号。 */
  guard_id: string;
  /** 中文说明（值班工程师直接看这句）。 */
  note: string;
}

/**
 * 脏行护栏：**缺关键字段的行只能计数与告警，不得被抽成业务单号。**
 *
 * 现场两种真实翻车方式：
 *
 * 1. **单号位写空了**（`biz=` / `biz=null`），但消息正文里还留着上一笔单号 ——
 *    照直扫全文会把这次失败挂到**另一笔**单上。这是最危险的一种假归属。
 * 2. **关键字段缺失**（缺接口编码 / 缺流水号 / 缺错误码）——
 *    这一行压根不构成一次可归因的调用，扫出来的单号也不能算数。
 *
 * 护栏在**归一前**拦：拦下来就不抽键，事件标孤儿 / 拒判，只进「待人工」清单。
 *
 * @param record 原始记录
 */
export function guardAttribution(record: RawRecord): AttributionGuard {
  const fields = record.fields ?? {};

  // G1：单号位存在但值为空 / 占位符 —— 不许从正文里再捞一个单号出来。
  const businessKeyField = BUSINESS_KEY_FIELDS.find((name) => name in fields);
  if (businessKeyField) {
    const raw = fields[businessKeyField] ?? '';
    const { value, placeholder } = normalizeFieldValue(raw);
    if (value === '' || placeholder) {
      return {
        allow_key_extraction: false,
        orphan_reason: ORPHAN_REASONS.NO_BUSINESS_KEY,
        guard_id: 'G1',
        note: `单号位 ${businessKeyField}= 是空值，这一行不构成可归因的失败，不得挂到任何单据上`,
      };
    }
  }

  // G2：关键字段缺失 —— 行本身就不成立，扫出来的单号也不能算数。
  if (!record.interface_code) {
    return {
      allow_key_extraction: false,
      orphan_reason: ORPHAN_REASONS.NO_INTERFACE_CODE,
      guard_id: 'G2',
      note: '缺接口编码，这一行不构成可归因的失败',
    };
  }
  if (!record.request_serial) {
    return {
      allow_key_extraction: false,
      orphan_reason: ORPHAN_REASONS.NO_REQUEST_SERIAL,
      guard_id: 'G2',
      note: '缺请求流水号，这一行不构成可归因的失败',
    };
  }
  if (!record.error_code) {
    return {
      allow_key_extraction: false,
      orphan_reason: ORPHAN_REASONS.NO_ERROR_CODE,
      guard_id: 'G2',
      note: '缺错误码，这一行不构成可归因的失败',
    };
  }

  return {
    allow_key_extraction: true,
    guard_id: 'G0',
    note: '关键字段齐备，允许按片段抽业务单号',
  };
}

/** ────────────────────────────────────────────────────────────────────────
 *  三、记录归一
 *  ──────────────────────────────────────────────────────────────────────── */

/**
 * 把一条证据行挂到事件上。
 *
 * 定位串固定为 `文件名:行号` —— 界面上「点回原始日志行」与出站工单里的引用锚点
 * 都只用这一个字段。
 *
 * @param record 原始记录
 */
export function evidenceForRecord(record: RawRecord): EvidenceRef {
  return {
    source: record.source,
    locator: `${record.file_label}:${record.line_no}`,
    snippet: record.snippet,
    encoding: record.encoding,
  };
}

/**
 * 把一条原始记录归一成失败事件。
 *
 * @param record 原始记录
 * @param options 归一选项
 */
export function normalizeRecord(record: RawRecord, options: NormalizeOptions = {}): NormalizedRecord {
  const bucketSeconds = options.bucket_seconds ?? DEFAULT_TIME_BUCKET_SECONDS;
  const guard = guardAttribution(record);

  const extraction = guard.allow_key_extraction
    ? extractKeysFromSnippets([{ snippet: record.snippet, request_serial: record.request_serial }])
    : { keys: [], kinds: [], orphan_reason: guard.orphan_reason, malformed: [], patient_identifiers: [] };

  const event_fp = computeEventFp(
    {
      interface_code: record.interface_code,
      request_serial: record.request_serial,
      error_code: record.error_code,
      occurred_at: record.occurred_at,
    },
    bucketSeconds,
  );

  const evidence = evidenceForRecord(record);

  const event: FailureEvent = {
    event_fp,
    interface_code: record.interface_code,
    request_serial: record.request_serial,
    error_code: record.error_code,
    occurred_at: record.occurred_at,
    business_keys: extraction.keys,
    evidence_refs: [evidence],
  };

  // 0 个单号 ⇒ 孤儿；≥2 个互不相容 ⇒ 歧义。两者都拒判，不取「最像的一个」。
  if (extraction.keys.length === 0) {
    event.orphan_reason = extraction.orphan_reason ?? ORPHAN_REASONS.NO_BUSINESS_KEY;
  } else if (extraction.keys.length > 1) {
    event.orphan_reason = ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY;
  }

  return {
    event,
    evidence,
    keys: extraction.keys,
    orphan_reason: event.orphan_reason,
    dirty_kinds: record.dirty_kinds ?? [],
    guard_note: guard.allow_key_extraction ? undefined : guard.note,
  };
}

/**
 * 批量归一。
 *
 * @param records 原始记录
 * @param options 归一选项
 */
export function normalizeRecords(
  records: readonly RawRecord[],
  options: NormalizeOptions = {},
): NormalizedRecord[] {
  return records.map((record) => normalizeRecord(record, options));
}
