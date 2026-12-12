import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeLineBytes } from '../../src/adapters/file-drop/parse.ts';

/**
 * 金标准夹具装载器。
 *
 * **这里只负责「读进来 + 校验结构」，不做任何判定。**
 *
 * 关键纪律（见 tests/gold/README.md）：
 *
 * 1. 夹具是**人工标注**的：每条样例带 `source_file` + `source_lines`，
 *    `input.snippet` 必须是 `tests/gold/sources/` 里那一行的**原文**。
 *    `tests/test_gold_fixture.ts` 会逐条回源核对 —— 写错一个字就红。
 * 2. 夹具**不由解析器或规则生成器产出**。判定内核（任务 19–20）在
 *    `tests/gold/` 上跑，与夹具生产路径完全分开，避免自证循环。
 * 3. `tests/stress/` 的合成语料**不参与**通过判定；两者物理隔离。
 */

/** 判定口径：与 src/core/types.ts 的 AttributionVerdict.verdict 对齐。 */
export type GoldVerdict = 'settled' | 'orphan' | 'reject';

/**
 * 负样本类别（人工标注时给每条负样本标一个或多个主因）。
 *
 * 一条负样本往往同时踩中多个坑（例如「陌生错误码」且「抽不到业务单号」），
 * 所以这里用数组而非单值，便于统计时按维度交叉核对。
 */
export type GoldNegativeCategory =
  | 'unknown_error_code'
  | 'missing_field'
  | 'missing_log_line'
  | 'encoding_corrupt'
  | 'no_business_key'
  | 'duplicate_serial_multi_key'
  | 'ambiguous_multi_key'
  | 'malformed_key'
  | 'malformed_request_serial'
  | 'patient_identifier'
  | 'key_kind_mismatch'
  | 'non_failure_level'
  | 'truncated_line'
  | 'undecodable_bytes'
  | 'key_in_serial_field';

/** 一条样例的输入。 */
export interface GoldCaseInput {
  /** 源日志文件名（在 tests/gold/sources/ 下）。 */
  source_file: string;
  /** 源日志里的行号（1 起）。多行样例（带堆栈续行）给全部行号。 */
  source_lines: number[];
  /** 定位串：文件:首行-末行。 */
  marker: string;
  /** 该行的编码标注（与 src/adapters/file-drop/parse.ts 的探测结果一致）。 */
  encoding: 'utf-8' | 'gbk' | 'gb18030' | 'undecodable';
  /**
   * 原始日志片段（与源文件逐字相同）。
   * `encoding=undecodable` 时记原始字节的十六进制串（两种编码都解不开的字节行）。
   */
  snippet: string;
}

/** 一条人工标注样例。 */
export interface GoldCase {
  case_id: string;
  input: GoldCaseInput;
  /** settled=归属唯一确定；orphan=无主（抽不到业务单号）；reject=拒判（歧义/冲突/残缺）。 */
  expected_verdict: GoldVerdict;
  /** settled 时给出期望归属到的业务单号；orphan/reject 为 null。 */
  expected_business_key: string | null;
  /** 依据：源行号 + 规则编号 + 人工判读理由。 */
  expected_basis: string[];
  /** 负样本为 true（期望不得产出归属结论）。 */
  is_negative: boolean;
  /** 负样本主因（可多个）；正样本为 null。 */
  negative_category: GoldNegativeCategory[] | null;
  /** 标注人角色。 */
  annotator: string;
  /** 自由备注。 */
  note?: string;
}

/** 项目根目录。 */
export const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** 金标准样例目录。 */
export const GOLD_CASES_DIR = join(PROJECT_ROOT, 'tests/gold/cases');
/** 金标准源日志目录（人工挑段的原始摘录）。 */
export const GOLD_SOURCES_DIR = join(PROJECT_ROOT, 'tests/gold/sources');
/** 合成压力语料目录（不参与通过判定）。 */
export const STRESS_DIR = join(PROJECT_ROOT, 'tests/stress');

/** 门槛：样例条数与负样本占比。 */
export const GOLD_MIN_CASES = 80;
export const GOLD_MIN_NEGATIVE_RATIO = 0.5;

/** 必填字段。缺一个即视为夹具结构不合法。 */
const REQUIRED_FIELDS = [
  'case_id',
  'input',
  'expected_verdict',
  'expected_business_key',
  'expected_basis',
  'is_negative',
] as const;

/**
 * 校验一条样例的结构。
 *
 * @param raw 解析出来的对象
 * @param where 出错时的定位串（文件名#行号）
 */
export function validateGoldCase(raw: unknown, where: string): GoldCase {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`${where}: 样例必须是对象`);
  }
  const record = raw as Record<string, unknown>;

  for (const field of REQUIRED_FIELDS) {
    if (!(field in record)) {
      throw new Error(`${where}: 缺必填字段 ${field}`);
    }
  }
  const input = record['input'] as Record<string, unknown>;
  for (const field of ['source_file', 'source_lines', 'marker', 'encoding', 'snippet']) {
    if (!(field in input)) {
      throw new Error(`${where}: input 缺字段 ${field}`);
    }
  }
  if (!Array.isArray(input['source_lines']) || (input['source_lines'] as unknown[]).length === 0) {
    throw new Error(`${where}: input.source_lines 必须是非空数组`);
  }
  if (!Array.isArray(record['expected_basis']) || (record['expected_basis'] as unknown[]).length === 0) {
    throw new Error(`${where}: expected_basis 必须是非空数组`);
  }
  if (typeof record['is_negative'] !== 'boolean') {
    throw new Error(`${where}: is_negative 必须是布尔`);
  }
  const verdict = record['expected_verdict'];
  if (verdict !== 'settled' && verdict !== 'orphan' && verdict !== 'reject') {
    throw new Error(`${where}: expected_verdict 非法 ${String(verdict)}`);
  }
  if (verdict === 'settled' && typeof record['expected_business_key'] !== 'string') {
    throw new Error(`${where}: settled 样例必须给出 expected_business_key`);
  }
  if (verdict !== 'settled' && record['expected_business_key'] !== null) {
    throw new Error(`${where}: 非 settled 样例的 expected_business_key 必须是 null`);
  }
  if (record['is_negative'] === (verdict === 'settled')) {
    throw new Error(`${where}: is_negative 与 expected_verdict 口径不一致`);
  }
  if (record['is_negative'] === true) {
    const categories = record['negative_category'];
    if (!Array.isArray(categories) || categories.length === 0) {
      throw new Error(`${where}: 负样本必须给出非空 negative_category 数组`);
    }
  }
  if (record['is_negative'] === false && record['negative_category'] !== null) {
    throw new Error(`${where}: 正样本的 negative_category 必须是 null`);
  }
  return record as unknown as GoldCase;
}

/**
 * 装载全部金标准样例。
 *
 * @param dir 样例目录，默认 tests/gold/cases/
 */
export function loadGoldCases(dir: string = GOLD_CASES_DIR): GoldCase[] {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
  const cases: GoldCase[] = [];
  for (const file of files) {
    const lines = readFileSync(join(dir, file), 'utf-8').split('\n');
    lines.forEach((line, index) => {
      const text = line.trim();
      if (text === '') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new Error(`${file}:${index + 1}: JSON 解析失败 ${String(error)}`);
      }
      cases.push(validateGoldCase(parsed, `${file}:${index + 1}`));
    });
  }
  return cases;
}

/**
 * 读源日志的原始行（按字节切行，不解码）。
 *
 * @param sourceFile 源日志文件名
 */
export function readSourceLines(sourceFile: string): Uint8Array[] {
  const bytes = readFileSync(join(GOLD_SOURCES_DIR, sourceFile));
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0x0a) {
      lines.push(bytes.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < bytes.length) lines.push(bytes.subarray(start));
  return lines;
}

/**
 * 把源日志的一行还原成文本片段（编码按 parse.ts 的探测结果自动判定）。
 *
 * 两种编码都解不开的行返回原始字节的十六进制串。
 *
 * @param sourceFile 源日志文件名
 * @param lineNo 行号（1 起）
 */
export function sourceSnippetFor(sourceFile: string, lineNo: number): string {
  const raw = readSourceLines(sourceFile)[lineNo - 1];
  if (raw === undefined) throw new Error(`${sourceFile}: 第 ${lineNo} 行不存在`);
  const decoded = decodeLineBytes(raw);
  if (decoded === null) {
    return Buffer.from(raw).toString('hex');
  }
  return decoded.text;
}

/**
 * 探测源日志某行的编码，与 parse.ts 用同一套逻辑。
 *
 * @param sourceFile 源日志文件名
 * @param lineNo 行号（1 起）
 */
export function sourceEncodingFor(
  sourceFile: string,
  lineNo: number,
): GoldCaseInput['encoding'] {
  const raw = readSourceLines(sourceFile)[lineNo - 1];
  if (raw === undefined) throw new Error(`${sourceFile}: 第 ${lineNo} 行不存在`);
  const decoded = decodeLineBytes(raw);
  return decoded === null ? 'undecodable' : decoded.encoding;
}

/** 夹具统计。 */
export interface GoldStats {
  total: number;
  positive: number;
  negative: number;
  negative_ratio: number;
  by_category: Record<string, number>;
  by_source: Record<string, number>;
  case_ids_unique: boolean;
}

/**
 * 统计金标准夹具。
 *
 * @param cases 样例数组
 */
export function goldStats(cases: readonly GoldCase[]): GoldStats {
  const byCategory: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  const seen = new Set<string>();
  let positive = 0;
  let negative = 0;

  for (const item of cases) {
    seen.add(item.case_id);
    if (item.is_negative) {
      negative += 1;
      for (const category of item.negative_category ?? ['uncategorized']) {
        byCategory[category] = (byCategory[category] ?? 0) + 1;
      }
    } else {
      positive += 1;
    }
    const source = item.input.source_file;
    bySource[source] = (bySource[source] ?? 0) + 1;
  }

  const total = cases.length;
  return {
    total,
    positive,
    negative,
    negative_ratio: total === 0 ? 0 : negative / total,
    by_category: byCategory,
    by_source: bySource,
    case_ids_unique: seen.size === total,
  };
}
