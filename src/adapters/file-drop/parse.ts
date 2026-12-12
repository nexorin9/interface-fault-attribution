import type { LineEncoding } from '../../core/types.ts';
import {
  ALL_DIRTY_KINDS,
  countDirty,
  emptyDirtyStats,
  type DirtyRowKind,
  type DirtyStats,
} from './dirty.ts';
import {
  isFieldOrderShuffled,
  normalizeFieldName,
  normalizeFieldValue,
  normalizeTimestamp,
} from './normalize.ts';

/**
 * 网关错误日志投递目录解析。
 *
 * 真实院内 ESB / 接口网关的错误日志长这样（半结构化 key=value）：
 *
 *   2026-12-09 22:14:07.331 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ2026... code=ORA-12541 biz=JS2026... msg="结算清单上传失败"
 *
 * 这一层要扛住的现实问题（任务 25 落地三种，任务 26 把脏形态列成一张表）：
 *
 * 1. **编码混编**：同一目录里既有 UTF-8 文件也有 GBK / GB18030 文件，
 *    甚至同一个文件里 UTF-8 与 GBK 行混在一起。按**行**探测编码，而不是按文件，
 *    否则一个 GBK 行就会让整个文件解码失败。
 * 2. **多行堆栈续行**：异常堆栈是若干行，续行不属于新事件，必须并进上一条记录的证据片段。
 * 3. **半行截断**：日志正在写时进程被杀，最后一行只写了一半。这类行必须跳过并计数，
 *    绝不能拿半截内容去猜一个业务单号。
 * 4. **空行与缺列**：空行直接跳过；缺关键字段的行计数并告警，不参与归因。
 * 5. **时间格式变体**（任务 26）：同一个网关，采集模板换过之后时间戳有五六种写法。
 * 6. **全角半角混排**（任务 26）：输入法切了中文标点模式，字段名与冒号变成全角。
 * 7. **字段顺序颠倒 / 分隔符异常**（任务 26）：采集模板改动，字段顺序与分隔符都变了。
 * 8. **单号位写成空值**（任务 26）：`biz=` / `biz=null` —— 消息正文里还留着上一笔单号，
 *    照直扫全文会把这次失败挂到**另一笔**单上（假归属）。
 *
 * 每一类脏形态都进 {@link ParseStats.dirty_counts}，值班工程师看得到「哪类脏数据在污染」。
 */

/** 解析出来的一条网关失败记录。 */
export interface GatewayRecord {
  /** 原始文件内的行号（1 起）。证据定位串用它。 */
  line_no: number;
  /** 事件发生时间，ISO8601 带 +08:00 院内本地时区偏移。 */
  occurred_at: string;
  level: string;
  interface_code: string;
  request_serial: string;
  error_code: string;
  /** 解析出的全部 key=value 字段（字段名已归一）。 */
  fields: Record<string, string>;
  /** 本行 + 续行的完整片段，作为证据行内容。 */
  snippet: string;
  /** 本行自身的编码；续行已解码后并入片段。 */
  encoding: LineEncoding;
  /** 并入本条的续行条数。 */
  continuation_lines: number;
  /**
   * 本行命中的脏形态（任务 26）。
   *
   * 只有**行本身仍然可用**的脏形态会记在这里（时间格式变体、字段顺序颠倒、
   * 单号位空值等）；行被跳过的形态进 `ParseStats.dirty_counts`。
   */
  dirty_kinds?: DirtyRowKind[] | undefined;
}

/** 解析统计。值班工程师靠它看「这批日志脏在哪」。 */
export interface ParseStats {
  total_bytes: number;
  total_lines: number;
  /** 解码成功的行数。 */
  decoded_lines: number;
  /** 抽出的失败记录条数（只含 ERROR/FATAL）。 */
  error_records: number;
  skipped_empty: number;
  skipped_non_error: number;
  /** 并入上一条记录的续行条数。 */
  merged_continuation: number;
  /** 缺关键字段被跳过的行数。 */
  skipped_missing_field: number;
  /** 半行 / 截断行数。 */
  skipped_truncated: number;
  /** 两种编码都解不开的行数。 */
  undecodable_lines: number;
  utf8_lines: number;
  gbk_lines: number;
  gb18030_lines: number;
  /**
   * 按脏形态分类的计数（任务 26）。
   *
   * 与上面的粗粒度计数并存：粗粒度计数回答「丢了几行」，
   * 这里的分类计数回答「丢的是哪几类、哪类在涨」。
   */
  dirty_counts: DirtyStats;
}

/** 一次解析的结果。 */
export interface ParsedLog {
  records: GatewayRecord[];
  stats: ParseStats;
}

/**
 * 日志头：`时间戳 [级别] 剩下的 key=value`。
 *
 * 时间戳部分允许任务 26 认得的全部写法（斜杠日期、`T` 分隔、逗号毫秒、
 * 全角冒号、显式时区偏移），级别部分仍是 3–8 个字母。
 */
const TIMESTAMP_PATTERN =
  '(\\d{4}[-/.]\\d{2}[-/.]\\d{2}[ T]\\d{2}[:：]\\d{2}[:：]\\d{2}(?:[.,]\\d{1,6})?(?:Z|[+-]\\d{2}:?\\d{2})?)';
const HEADER = new RegExp(`^${TIMESTAMP_PATTERN}\\s+\\[([A-Za-z]{3,8})\\s*\\]\\s*(.*)$`);

/**
 * 宽松日志头：`<任意时间戳写法> [级别] 字段串`。
 *
 * 严格日志头认不出时用它兜底 —— 这样「时间戳存在但格式认不出」这一类脏数据
 * 能被**指名**（而不是笼统地算成「无日志头」），值班工程师才知道该找谁：
 * 认不出时间戳 = 采集模板换了；连日志头都没有 = 打日志的进程换了。
 */
const LOOSE_HEADER = /^(\S.*?)\s+\[([A-Za-z]{3,8})\s*\]\s*(.*)$/;

/**
 * key=value。值可以是双引号串、单引号串或无空格裸串（也可以为空）。
 *
 * 字段名允许全角字母与全角下划线，分隔符允许全角等号（任务 26：采集器切成
 * 中文标点模式时，字段名与分隔符会一起变成全角；结构层折半角是安全的）。
 */
const KV_EQ = /([A-Za-z_！-～][A-Za-z0-9_！-～]*)[=＝]("([^"]*)"|'([^']*)'|[^"\s]*)/g;
const KV_COLON = /([A-Za-z_！-～][A-Za-z0-9_！-～]*)[:：]\s*("([^"]*)"|'([^']*)'|[^"\s]*)/g;

/** 续行：以缩进 / `at ` / `Caused by:` / `Suppressed:` / `... N more` 开头。 */
const CONTINUATION = /^(?:\s+at\s|^Caused by:|^\s*Suppressed:|^\s*\.\.\.\s*\d+\s+more|^\s*\.\.\.\s*$|^\s{2,}\S)/;

/** 失败级别。只有这两种级别算失败事件。 */
const FAILURE_LEVELS = new Set(['ERROR', 'FATAL']);

/**
 * 按行探测编码。
 *
 * - UTF-8 严格解码通过 ⇒ `utf-8`；
 * - 否则 GB18030 严格解码（GBK 是 GB18030 的子集，必然能解），
 *   解出来的文本里若出现 4 字节区码位（> U+FFFF）判 `gb18030`，否则判 `gbk`；
 * - 两者都失败 ⇒ 该行不可解码，计数跳过。
 */
export function decodeLineBytes(buf: Uint8Array): { text: string; encoding: LineEncoding } | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text, encoding: 'utf-8' };
  } catch {
    /* 不是合法 UTF-8，继续试 GB18030 */
  }
  try {
    const text = new TextDecoder('gb18030', { fatal: true }).decode(buf);
    const hasFourByte = /[\u{10000}-\u{10FFFF}]/u.test(text);
    return { text, encoding: hasFourByte ? 'gb18030' : 'gbk' };
  } catch {
    return null;
  }
}

/**
 * 把网关日志时间戳转成 ISO8601。
 *
 * 支持的写法见 {@link normalizeTimestamp}。日志里的时间默认是**院内本地时间且不带时区**，
 * 统一按 +08:00 解读 —— 这样无论哪台机器跑，算出来的事件指纹都一样。
 *
 * @param raw 原始时间戳
 * @returns ISO8601 串；认不出时返回 null
 */
export function parseGatewayTimestamp(raw: string): string | null {
  return normalizeTimestamp(raw).iso;
}

/** 解析 key=value 串的完整结果。 */
export interface ParsedKeyValues {
  /** 归一后的字段表（字段名折半角并转小写；值去空白；占位符转空串）。 */
  fields: Record<string, string>;
  /** 归一后的字段出现顺序。 */
  order: string[];
  /** 重复出现的字段名（去重，按首次出现排序）。 */
  duplicates: string[];
  /** 本行用的分隔符。 */
  separator: '=' | ':';
  /** 字段名里出现过全角字符。 */
  fullwidth_names: boolean;
  /** 字段顺序与规范顺序不一致。 */
  order_shuffled: boolean;
}

/**
 * 解析一行里的 key=value 字段。
 *
 * 分隔符：整行有等号就按等号解析；没有等号但有冒号就按冒号解析（有的采集器
 * 用冒号分隔字段）。两套分开解析，不会互相抢字段。
 *
 * 同名字段重复出现时：**保留首次出现的值**，并把重复的字段名记进 `duplicates` ——
 * 同名字段出现两个不同的值本身就是「这一行不可信」的信号，
 * 归属层会在扫描全文时发现两个不同的单号并判歧义。
 *
 * @param rest 日志头之后的字段串
 */
export function parseKeyValueList(rest: string): ParsedKeyValues {
  const useColon = !rest.includes('=') && rest.includes(':');
  const regex = useColon ? KV_COLON : KV_EQ;
  const fields: Record<string, string> = {};
  const order: string[] = [];
  const duplicates: string[] = [];
  let fullwidthNames = false;

  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(rest)) !== null) {
    const rawName = match[1] ?? '';
    const dquoted = match[3];
    const squoted = match[4];
    const rawValue = dquoted !== undefined ? dquoted : (squoted !== undefined ? squoted : (match[2] ?? ''));
    const { name, fullwidth } = normalizeFieldName(rawName);
    if (name === '') continue;
    if (fullwidth) fullwidthNames = true;
    const { value } = normalizeFieldValue(rawValue);
    if (name in fields) {
      if (!duplicates.includes(name)) duplicates.push(name);
      continue;
    }
    fields[name] = value;
    order.push(name);
  }

  return {
    fields,
    order,
    duplicates,
    separator: useColon ? ':' : '=',
    fullwidth_names: fullwidthNames,
    order_shuffled: isFieldOrderShuffled(order),
  };
}

/**
 * 解析 key=value 串（只要字段表的简版）。
 *
 * @param rest 日志头之后的字段串
 */
export function parseKeyValues(rest: string): Record<string, string> {
  return parseKeyValueList(rest).fields;
}

/**
 * 判断一行里的**引号是否未闭合**。
 *
 * 网关日志的字段值多半带引号（`msg="结算清单上传失败：目标库连接被拒"`）。
 * 进程在写盘途中被杀时，最后一个字段值往往只写了一半 ——
 * **引号成对出现是「写完了」的信号，落到奇数个就是「写了一半」**。
 *
 * 这与「末行缺行尾换行」是同一类故障的两种形态：
 * 前者说明**写完但没换行**，后者说明**写到一半**。两者都不可信，都不能拿来猜单号。
 *
 * 已知误判面：字段值里本身带一个孤立引号（`msg=it's`）不算 —— 那种行引号仍是偶数；
 * 只有转义引号（`msg="他说\"不行\""`）会被算成奇数而误判为截断，院内网关日志不用这种写法。
 *
 * @param text 日志头之后的字段串
 * @returns 引号未闭合则返回 true
 */
export function hasUnterminatedQuote(text: string): boolean {
  let count = 0;
  for (const ch of text) {
    if (ch === '"') count += 1;
  }
  return count % 2 === 1;
}

/** 解析选项。 */
export interface ParseOptions {
  /**
   * 末行是否完整。
   *
   * - 不传（默认）：按内容判断 —— 末行没有换行 ⇒ 半行截断候选 ⇒ 跳过并计数；
   * - `true`：**增量解析**场景，调用方保证传进来的字节以换行结束
   *   （写到一半的半行已被 {@link TailTracker} 挂起，等写完再处理）。
   */
  tail_complete?: boolean | undefined;
  /**
   * 行号偏移。
   *
   * 增量解析时把已消费的行数传进来，解析出的行号与原文件**连续** ——
   * 证据定位串 `文件名:行号` 必须指回原文件的真实行号，不能是分段后的相对行号。
   */
  line_offset?: number | undefined;
}

/**
 * 解析一份网关错误日志。
 *
 * @param content 日志文件原始字节
 * @param options 解析选项（增量读取用）
 */
export function parseGatewayLog(content: Uint8Array, options: ParseOptions = {}): ParsedLog {
  const lineOffset = options.line_offset ?? 0;
  const stats: ParseStats = {
    total_bytes: content.length,
    total_lines: 0,
    decoded_lines: 0,
    error_records: 0,
    skipped_empty: 0,
    skipped_non_error: 0,
    merged_continuation: 0,
    skipped_missing_field: 0,
    skipped_truncated: 0,
    undecodable_lines: 0,
    utf8_lines: 0,
    gbk_lines: 0,
    gb18030_lines: 0,
    dirty_counts: emptyDirtyStats(),
  };

  // 按字节切行：GB18030 的后续字节区间是 0x40–0xFE，不含 0x0A，按 \n 切是安全的。
  const rawLines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === 0x0a) {
      rawLines.push(content.subarray(start, i));
      start = i + 1;
    }
  }
  const tail = content.subarray(start);
  const endsWithNewline =
    options.tail_complete === true ? true : content.length > 0 && content[content.length - 1] === 0x0a;
  if (!endsWithNewline && tail.length > 0) {
    rawLines.push(tail);
  }
  stats.total_lines = rawLines.length;

  const records: GatewayRecord[] = [];
  let pending: GatewayRecord | null = null;

  const flush = (): void => {
    if (pending) {
      records.push(pending);
      stats.error_records += 1;
      pending = null;
    }
  };

  /** 记一次「行被跳过」：粗粒度计数保持与任务 25 一致，分类计数另记。 */
  const skipRow = (kind: DirtyRowKind, truncatedCandidate: boolean): void => {
    countDirty(stats.dirty_counts, kind);
    if (truncatedCandidate) {
      stats.skipped_truncated += 1;
      countDirty(stats.dirty_counts, 'truncated_tail');
    } else {
      stats.skipped_missing_field += 1;
    }
  };

  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index] ?? new Uint8Array(0);
    const lineNo = lineOffset + index + 1;
    const isLastLine = index === rawLines.length - 1;
    const truncatedCandidate = isLastLine && !endsWithNewline;

    // 去掉行尾 \r
    const trimmed = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.subarray(0, raw.length - 1) : raw;

    const decoded = decodeLineBytes(trimmed);
    if (!decoded) {
      stats.undecodable_lines += 1;
      countDirty(stats.dirty_counts, 'undecodable_bytes');
      if (truncatedCandidate) {
        stats.skipped_truncated += 1;
        countDirty(stats.dirty_counts, 'truncated_tail');
      } else {
        stats.skipped_missing_field += 1;
      }
      continue;
    }
    stats.decoded_lines += 1;
    if (decoded.encoding === 'utf-8') stats.utf8_lines += 1;
    else if (decoded.encoding === 'gbk') stats.gbk_lines += 1;
    else stats.gb18030_lines += 1;

    const text = decoded.text;
    if (text.trim() === '') {
      stats.skipped_empty += 1;
      countDirty(stats.dirty_counts, text === '' ? 'empty_line' : 'whitespace_only');
      continue;
    }

    // 末行没有行尾换行 ⇒ 这一行可能只写了一半 ⇒ 整行不采信。
    // 增量读取路径由 TailTracker 先把没写完的半行挂起（那里拿不到「没有行尾换行」的整行），
    // 批处理路径只能在这里挡：宁可少一条，不可挂错一张单。
    if (truncatedCandidate) {
      countDirty(stats.dirty_counts, 'truncated_tail');
      stats.skipped_truncated += 1;
      continue;
    }

    // 续行：并入上一条记录
    if (CONTINUATION.test(text)) {
      if (pending) {
        pending.snippet = `${pending.snippet}\n${text}`;
        pending.continuation_lines += 1;
        stats.merged_continuation += 1;
      } else {
        // 续行出现在任何记录之前：没有主行可挂，丢弃并计数
        stats.skipped_missing_field += 1;
        countDirty(stats.dirty_counts, 'continuation_orphan');
      }
      continue;
    }

    const header = HEADER.exec(text);
    // 宽松兜底：日志头认不出，但看得出「有个时间戳 + 个级别」⇒ 时间戳认不出这一类。
    const matched = header ?? LOOSE_HEADER.exec(text);
    if (!matched) {
      skipRow('missing_header', truncatedCandidate);
      continue;
    }
    const tsRaw = matched[1] ?? '';
    const levelRaw = matched[2] ?? '';
    const rest = matched[3] ?? '';

    // 半行截断（写到一半）：字段值的引号没闭合 ⇒ 字段集可能不完整 ⇒ 跳过并计数。
    // 与「末行缺行尾换行」同口径：绝不拿半截内容去猜业务单号。
    if (hasUnterminatedQuote(rest ?? '')) {
      countDirty(stats.dirty_counts, 'truncated_quote');
      if (truncatedCandidate) {
        stats.skipped_truncated += 1;
        countDirty(stats.dirty_counts, 'truncated_tail');
      } else {
        stats.skipped_missing_field += 1;
      }
      continue;
    }

    const level = (levelRaw ?? '').toUpperCase();

    if (!FAILURE_LEVELS.has(level)) {
      stats.skipped_non_error += 1;
      countDirty(stats.dirty_counts, 'non_error_level');
      continue;
    }

    // 时间戳：认得的写法都归一；认不出 ⇒ 这一行不可信。
    const timestamp = normalizeTimestamp(tsRaw ?? '');
    if (!timestamp.iso) {
      skipRow('unparsable_timestamp', truncatedCandidate);
      continue;
    }

    const parsed = parseKeyValueList(rest ?? '');

    const interface_code = parsed.fields['iface'] ?? parsed.fields['interface'] ?? '';
    const request_serial = parsed.fields['serial'] ?? parsed.fields['request_serial'] ?? '';
    const error_code = parsed.fields['code'] ?? parsed.fields['error_code'] ?? '';

    if (!interface_code) {
      skipRow('missing_interface_code', truncatedCandidate);
      continue;
    }
    if (!request_serial) {
      skipRow('missing_request_serial', truncatedCandidate);
      continue;
    }
    if (!error_code) {
      // 错误码位是空值（null / N/A / 无）与「压根没这个字段」是两回事，分开计数。
      const hasCodeField = 'code' in parsed.fields || 'error_code' in parsed.fields;
      skipRow(hasCodeField ? 'empty_error_code' : 'missing_error_code', truncatedCandidate);
      continue;
    }

    // ── 行仍然可用：把「这行哪里脏」记在记录上 ──────────────────────────
    const dirtyKinds: DirtyRowKind[] = [];
    const note = (kind: DirtyRowKind): void => {
      if (!dirtyKinds.includes(kind)) dirtyKinds.push(kind);
      countDirty(stats.dirty_counts, kind);
    };

    if (timestamp.variant) note('timestamp_variant');
    if (parsed.separator === ':') note('separator_oddity');
    if (parsed.fullwidth_names) note('fullwidth_mixed');
    if (parsed.order_shuffled) note('field_order_shuffled');
    if (parsed.duplicates.length > 0) note('duplicate_field');
    if (Object.values(parsed.fields).some((value) => value === '')) note('empty_field_value');

    // 单号位：空值 / 全角 —— 两种都不得按半角猜回一个单号。
    const businessKeyValue =
      parsed.fields['biz'] ?? parsed.fields['order_no'] ?? parsed.fields['orderno'] ?? parsed.fields['order_id'] ?? '';
    if (businessKeyValue === '') {
      note('empty_business_key');
    } else if (
      businessKeyValue !== businessKeyValue.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    ) {
      note('fullwidth_business_key');
    }

    flush();
    pending = {
      line_no: lineNo,
      occurred_at: timestamp.iso,
      level,
      interface_code,
      request_serial,
      error_code,
      fields: parsed.fields,
      snippet: text,
      encoding: decoded.encoding,
      continuation_lines: 0,
      dirty_kinds: dirtyKinds,
    };
  }
  flush();

  // 分类计数里没有任何形态命中时，dirty_counts 仍是全 0 的完整表（形状稳定）。
  for (const kind of ALL_DIRTY_KINDS) {
    if (stats.dirty_counts[kind] === undefined) stats.dirty_counts[kind] = 0;
  }

  return { records, stats };
}
