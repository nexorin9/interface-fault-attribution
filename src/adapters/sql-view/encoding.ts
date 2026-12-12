import type { LineEncoding } from '../../core/types.ts';

/**
 * HIS 只读视图的**字符集兜底解码**。
 *
 * ── 现场问题 ──────────────────────────────────────────────────────────────
 *
 * 院内 HIS 库常年是 `ZHS16GBK`（GBK）或 `ZHS16GBKC`（GB18030），
 * 客户端若按 UTF-8 去解，出来的就是乱码；反过来客户端是 GBK 而库里是
 * `AL32UTF8`，同样一片乱码。两种情况在日志里长得一模一样 ——
 * 「看不清的字符」，但根因与处置完全不同。
 *
 * 处置口径（spec.md §2.1「编码非 UTF-8（ZHS16GBK）」失败路径）：
 *
 * 1. **先探测库字符集**（`NLS_CHARACTERSET`），不靠猜；
 * 2. 库字符集是 UTF-8 家族 ⇒ 直接按 UTF-8 解；
 * 3. 库字符集是 GBK / GB18030 ⇒ **按库编码兜底解码**（这是常态，不是故障）；
 * 4. 兜底解码**仍解不开**的那一行 ⇒ **跳过该行并计数**，不整批失败，
 *    也不把乱码当成业务单号挂上去（挂错一张单比少一条更糟）。
 *
 * ── 与参考实现的语义对应 ──────────────────────────────────────────────────
 *
 * `src/adapters/file-drop/parse.ts` 的文件投递形态走的是同一套纪律：
 * 逐行探测编码（UTF-8 → GB18030），**解不开的行跳过并计数**，整份文件一行都解不开
 * 才报「编码探测失败」。HIS 视图这一侧沿用同一口径，只是粒度从「行」变成「行」、
 * 编码来源从「探测」变成「读库字符集」。
 */

/** 视图行里可能出现的原始值类型（驱动可能回字符串，也可能回字节）。 */
export type RawCellValue = string | number | boolean | Uint8Array | null | undefined;

/** 解码结果。`ok=false` 时 `reason` 说明为什么这一格解不开。 */
export interface DecodeResult {
  /** 是否解开了。 */
  ok: boolean;
  /** 解出来的文本（`ok=true` 时有值）。 */
  text?: string | undefined;
  /** 解不开的原因（`ok=false` 时有值）。 */
  reason?: string | undefined;
}

/** 库字符集名 → 解码器标签。 */
const CHARSET_ALIASES: Readonly<Record<string, LineEncoding>> = {
  'AL32UTF8': 'utf-8',
  'UTF8': 'utf-8',
  'UTF-8': 'utf-8',
  'ZHS16GBK': 'gbk',
  'ZHS16CGB': 'gbk',
  'GBK': 'gbk',
  'ZHS16GBKC': 'gb18030',
  'GB18030': 'gb18030',
};

/**
 * 把库字符集名归一到解码器标签。
 *
 * 认不出的字符集名按 **GB18030** 兜底 —— GB18030 是 GBK / GB2312 的超集，
 * 用它解**不会解错**（只会解出更多兼容字符），比「解不开就整批失败」好。
 *
 * @param charset 库字符集名（`NLS_CHARACTERSET` 的取值）
 */
export function normalizeDbCharset(charset: string | undefined | null): LineEncoding {
  if (!charset) return 'utf-8';
  const key = charset.trim().toUpperCase();
  const alias = CHARSET_ALIASES[key];
  if (alias) return alias;
  if (key.includes('UTF8') || key.includes('UTF-8')) return 'utf-8';
  if (key.includes('GB18030')) return 'gb18030';
  if (key.includes('GBK') || key.includes('GB2312')) return 'gbk';
  return 'gb18030';
}

/**
 * 判断该字符集是否属于 UTF-8 家族。
 *
 * @param charset 归一后的标签
 */
export function isUtf8Family(charset: LineEncoding): boolean {
  return charset === 'utf-8';
}

/**
 * 按库字符集解码一个原始值。
 *
 * - 字符串 ⇒ 原样返回（驱动已经解过，**不重复解**，避免二次解码出乱码）；
 * - 字节 ⇒ 按库字符集**兜底解码**；解不开 ⇒ `ok=false` 并说明原因；
 * - 数字 / 布尔 ⇒ 转成字符串；
 * - 空值 ⇒ `ok=true`、文本为空串。
 *
 * @param value 驱动回传的原始值
 * @param charset 库字符集标签
 */
export function decodeCell(value: RawCellValue, charset: LineEncoding): DecodeResult {
  if (value === null || value === undefined) return { ok: true, text: '' };
  if (typeof value === 'string') return { ok: true, text: value };
  if (typeof value === 'number' || typeof value === 'boolean') return { ok: true, text: String(value) };
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBufferLike);
  try {
    const decoder = new TextDecoder(charset, { fatal: true });
    return { ok: true, text: decoder.decode(bytes) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `按 ${charset} 解不开：${reason}` };
  }
}

/**
 * 库字符集 → `LineEncoding` 标签（视图行的 `encoding` 字段用）。
 *
 * @param charset 归一后的标签
 */
export function toLineEncoding(charset: LineEncoding): LineEncoding {
  return charset;
}
