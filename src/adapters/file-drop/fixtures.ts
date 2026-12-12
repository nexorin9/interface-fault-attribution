import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_DIRTY_KINDS, type DirtyStats } from './dirty.ts';
import { parseGatewayLog, type GatewayRecord } from './parse.ts';
import { normalizeRecord } from './normalize.ts';
import type { RawRecord } from '../types.ts';

/**
 * 脏行矩阵（任务 26）。
 *
 * 「真实网关日志的脏数据不是三种，而是十几种」——
 * 这一层把十几种脏形态各做成一个夹具文件，配一份**期望解析结果清单**，
 * 每次改动解析层都跑一遍：哪一类脏行的处置变了，矩阵立刻报出来。
 *
 * ── 矩阵锁的是「解析行为」，不是「归属对错」 ───────────────────────────
 *
 * | 锁什么 | 由谁负责 |
 * |---|---|
 * | 这一行被跳过还是被归一、记到哪个脏形态计数上、行号定位串对不对 | **本矩阵** |
 * | 这笔失败该归到哪张单据上 | `tests/gold/` 人工标注金标准 |
 *
 * 两者物理分开：矩阵的期望是「人写的解析规则」，金标准的期望是「人标的业务事实」，
 * 不允许用矩阵的产物去生成金标准（那是自证循环）。
 *
 * ── 与参考实现的语义对应（任务 26 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_runtime_protocol/src/testing.rs`
 * 的方向标注报文契约测试（每一步都有 `expected`，对不上就指名「第几步、期望什么、实际什么」）。
 *
 * 源产品把「协议对不上」做成可指名的事实；本院把同一纪律搬到日志脏形态上：
 * 矩阵里每一条都写明**期望的记录数、期望命中的脏形态计数、期望落在记录上的形态标记**，
 * 对不上就逐条列差异，不给「差不多」留余地。
 */

/** 期望解析结果清单（`EXPECTED.json` 的形状）。 */
export interface DirtyMatrixManifest {
  /** 清单版本。 */
  version: string;
  /** 清单说明。 */
  说明?: string;
  cases: DirtyMatrixCase[];
}

/** 矩阵里的一例。 */
export interface DirtyMatrixCase {
  /** 用例编号。 */
  id: string;
  /** 夹具文件名（相对矩阵目录）。 */
  file: string;
  /** 该例覆盖的脏形态（`encoding` 一例是编码而非脏形态）。 */
  kind: string;
  /** 脏形态中文名。 */
  label: string;
  /** 这一例在讲什么。 */
  description: string;
  /** 期望解析结果。 */
  expect: {
    /** 期望产出的记录条数。 */
    records: number;
    /** 期望命中的脏形态计数（只列期望命中的；其余形态必须是 0）。 */
    dirty: Record<string, number>;
    /** 期望落在记录上的脏形态标记（按记录顺序）。 */
    notes: string[][];
  };
}

/** 矩阵里一行的实测结果。 */
export interface DirtyMatrixRow {
  /** 原始行号。 */
  line_no: number;
  /** 定位串（文件名:行号）。 */
  locator: string;
  /** 行编码。 */
  encoding: string;
  /** 接口编码。 */
  interface_code: string;
  /** 请求流水号。 */
  request_serial: string;
  /** 错误码。 */
  error_code: string;
  /** 归一后抽到的业务单号（**假归属检查看的就是这一列**）。 */
  business_keys: string[];
  /** 归一后的孤儿 / 拒判原因码。 */
  orphan_reason?: string | undefined;
  /** 落在这一行上的脏形态标记。 */
  dirty_kinds: string[];
}

/** 矩阵里一例的实测结果。 */
export interface DirtyMatrixCaseResult {
  id: string;
  file: string;
  kind: string;
  label: string;
  description: string;
  /** 这一例是否全部符合期望。 */
  ok: boolean;
  expected_records: number;
  actual_records: number;
  /** 夹具文件的总行数（算脏行比例用）。 */
  total_lines: number;
  expected_dirty: Record<string, number>;
  actual_dirty: Record<string, number>;
  /** 逐条差异（中文，直接可读）。 */
  diffs: string[];
  /** 实测出来的每一行。 */
  rows: DirtyMatrixRow[];
}

/** 矩阵的评测结果。 */
export interface DirtyMatrixReport {
  version: string;
  cases: DirtyMatrixCaseResult[];
  /** 通过的例数。 */
  passed: number;
  /** 失败的例数。 */
  failed: number;
  /** 总例数。 */
  total: number;
  /** 全部用例命中的脏形态合计。 */
  dirty_total: number;
}

/**
 * 读期望解析结果清单。
 *
 * @param dir 矩阵目录（默认 `tests/samples/dirty`）
 */
export function loadDirtyManifest(dir: string): DirtyMatrixManifest {
  const raw = readFileSync(join(dir, 'EXPECTED.json'), 'utf8');
  const parsed = JSON.parse(raw) as DirtyMatrixManifest;
  if (!parsed || !Array.isArray(parsed.cases)) {
    throw new Error(`期望解析结果清单结构不对（cases 不是数组）: ${dir}/EXPECTED.json`);
  }
  return parsed;
}

/** 把网关记录转成统一原始记录（与文件投递 adapter 的产出同构）。 */
function toRawRecord(record: GatewayRecord, file: string): RawRecord {
  return {
    line_no: record.line_no,
    occurred_at: record.occurred_at,
    level: record.level,
    interface_code: record.interface_code,
    request_serial: record.request_serial,
    error_code: record.error_code,
    fields: record.fields,
    snippet: record.snippet,
    encoding: record.encoding,
    continuation_lines: record.continuation_lines,
    source: 'gateway-log',
    file_label: file,
    dirty_kinds: record.dirty_kinds ?? [],
  };
}

/**
 * 评测一份脏行矩阵。
 *
 * 每一例都做三件事：
 * 1. 解析夹具文件，与期望的**记录条数**比对；
 * 2. 与期望的**脏形态计数**逐形态比对（期望列出的形态必须相等，其余形态必须为 0）；
 * 3. 与期望的**记录形态标记**逐条比对。
 *
 * 顺带把每一行归一一次，把「抽到的业务单号」与「孤儿原因码」带出来 ——
 * 假归属检查（脏行不得产生假归属）就在这一列上看。
 *
 * @param dir 矩阵目录
 */
export function evaluateDirtyMatrix(dir: string): DirtyMatrixReport {
  const manifest = loadDirtyManifest(dir);
  const cases: DirtyMatrixCaseResult[] = [];

  for (const item of manifest.cases) {
    const bytes = new Uint8Array(readFileSync(join(dir, item.file)));
    const parsed = parseGatewayLog(bytes);
    const diffs: string[] = [];

    if (parsed.records.length !== item.expect.records) {
      diffs.push(
        `记录条数不符：期望 ${item.expect.records} 条，实际 ${parsed.records.length} 条`,
      );
    }

    const actualDirty: Record<string, number> = {};
    for (const kind of ALL_DIRTY_KINDS) {
      const value = parsed.stats.dirty_counts[kind] ?? 0;
      if (value > 0) actualDirty[kind] = value;
      const expected = item.expect.dirty[kind] ?? 0;
      if (value !== expected) {
        diffs.push(`脏形态「${kind}」计数不符：期望 ${expected}，实际 ${value}`);
      }
    }
    for (const [kind, expected] of Object.entries(item.expect.dirty)) {
      if (!(kind in actualDirty) && expected > 0) {
        diffs.push(`脏形态「${kind}」未命中：期望 ${expected}，实际 0`);
      }
    }

    const rows: DirtyMatrixRow[] = parsed.records.map((record) => {
      const raw = toRawRecord(record, item.file);
      const normalized = normalizeRecord(raw);
      return {
        line_no: record.line_no,
        locator: `${item.file}:${record.line_no}`,
        encoding: record.encoding,
        interface_code: record.interface_code,
        request_serial: record.request_serial,
        error_code: record.error_code,
        business_keys: normalized.keys,
        orphan_reason: normalized.orphan_reason,
        dirty_kinds: [...(record.dirty_kinds ?? [])],
      };
    });

    const expectedNotes = item.expect.notes ?? [];
    rows.forEach((row, index) => {
      const expected = expectedNotes[index] ?? [];
      const actual = row.dirty_kinds;
      const same =
        expected.length === actual.length && expected.every((kind) => actual.includes(kind));
      if (!same) {
        diffs.push(
          `第 ${index + 1} 条记录的脏形态标记不符：期望 [${expected.join(', ')}]，实际 [${actual.join(', ')}]`,
        );
      }
    });
    if (rows.length > expectedNotes.length && expectedNotes.length > 0) {
      diffs.push(`记录条数比期望的形态标记多：多出 ${rows.length - expectedNotes.length} 条`);
    }

    cases.push({
      id: item.id,
      file: item.file,
      kind: item.kind,
      label: item.label,
      description: item.description,
      ok: diffs.length === 0,
      expected_records: item.expect.records,
      actual_records: parsed.records.length,
      total_lines: parsed.stats.total_lines,
      expected_dirty: item.expect.dirty,
      actual_dirty: actualDirty,
      diffs,
      rows,
    });
  }

  const dirtyTotal = cases.reduce((sum, item) => {
    const caseTotal = Object.values(item.actual_dirty).reduce((a, b) => a + b, 0);
    return sum + caseTotal;
  }, 0);

  return {
    version: manifest.version,
    cases,
    passed: cases.filter((item) => item.ok).length,
    failed: cases.filter((item) => !item.ok).length,
    total: cases.length,
    dirty_total: dirtyTotal,
  };
}

/**
 * 把矩阵评测结果渲染成 Markdown（落盘报告与 README 输出样例用）。
 *
 * @param report 评测结果
 */
export function renderDirtyMatrixMarkdown(report: DirtyMatrixReport): string {
  const lines: string[] = [];
  lines.push('# 脏行矩阵评测报告');
  lines.push('');
  lines.push(`清单版本：${report.version}`);
  lines.push(`用例总数：${report.total} · 通过 ${report.passed} · 失败 ${report.failed} · 命中脏形态合计 ${report.dirty_total}`);
  lines.push('');
  lines.push('| 编号 | 夹具 | 脏形态 | 期望记录 | 实际记录 | 结论 |');
  lines.push('|------|------|--------|----------|----------|------|');
  for (const item of report.cases) {
    lines.push(
      `| ${item.id} | ${item.file} | ${item.label}（${item.kind}） | ${item.expected_records} | ${item.actual_records} | ${item.ok ? '通过' : '**不通过**'} |`,
    );
  }
  const failed = report.cases.filter((item) => !item.ok);
  if (failed.length > 0) {
    lines.push('');
    lines.push('## 差异明细');
    for (const item of failed) {
      lines.push('');
      lines.push(`### ${item.id} · ${item.label}（${item.file}）`);
      for (const diff of item.diffs) lines.push(`- ${diff}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * 把脏形态统计汇总成一句中文（CLI 输出用）。
 *
 * @param stats 统计
 */
export function describeDirtyStats(stats: DirtyStats): string {
  const hits = ALL_DIRTY_KINDS.map((kind) => ({ kind, count: stats[kind] ?? 0 })).filter(
    (item) => item.count > 0,
  );
  if (hits.length === 0) return '无脏行';
  return hits.map((item) => `${item.kind} ${item.count}`).join(' · ');
}
