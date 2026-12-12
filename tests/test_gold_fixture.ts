/**
 * 金标准夹具自检（任务 4）。
 *
 * 这组测试守的是「夹具本身可不可信」：
 *   1. 每条样例的 snippet 必须与 tests/gold/sources/ 里的原文**逐字相同**；
 *   2. 编码标注必须与探测结果一致；
 *   3. 门槛：条数 ≥ 80、负样本占比 ≥ 50%、case_id 唯一；
 *   4. 标注口径自洽：settled 必带一个确实出现在原文里的单号，且原文里没有第二个
 *      互不相容的单号；非 settled 必不带单号；
 *   5. 与 tests/stress/（合成语料）、tests/samples/（单测边界样例）物理隔离。
 *
 * 为什么要逐字回源：夹具里手抄的片段一旦和源日志对不上，判定内核跑出来的
 * 「准确率」就是拿错的题打分。回源这道关不通过，后面所有指标都不作数。
 *
 * 重要：本文件里的单号正则**故意独立写一份**，不 import
 * src/core/attribution/key-extract.ts —— 金标准是用来judge判定内核的，
 * 拿被判定方的实现去校验判卷标准，等于自己给自己判卷。
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GOLD_MIN_CASES,
  GOLD_MIN_NEGATIVE_RATIO,
  GOLD_SOURCES_DIR,
  STRESS_DIR,
  goldStats,
  loadGoldCases,
  readSourceLines,
  sourceEncodingFor,
  sourceSnippetFor,
} from './support/gold-loader.ts';

const cases = loadGoldCases();

/**
 * 独立的业务单号正则（与产品实现分开写，见文件头说明）。
 * 只认单据号：结算单 JS / 检验申请单 JY / 检查申请单 JC / 发药单 FY /
 * 打印任务号 DY / 耗材领用单 HC，后接 12–16 位数字。
 */
const INDEPENDENT_KEY_RE = /(?<![A-Z0-9])(?:JS|JY|JC|FY|DY|HC)\d{12,16}/gi;

/**
 * 抽出一段文本里互不相容的业务单号（大写归一后去重）。
 *
 * @param text 待扫描文本
 */
function distinctKeys(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(INDEPENDENT_KEY_RE)) {
    found.add(match[0].toUpperCase());
  }
  return [...found];
}

describe('金标准夹具 · 规模与门槛', () => {
  it('样例条数达到门槛', () => {
    const stats = goldStats(cases);
    expect(stats.total).toBeGreaterThanOrEqual(GOLD_MIN_CASES);
  });

  it('负样本占比达到门槛', () => {
    const stats = goldStats(cases);
    expect(stats.negative_ratio).toBeGreaterThanOrEqual(GOLD_MIN_NEGATIVE_RATIO);
  });

  it('正例与负例都足够多（两类都得能算出指标）', () => {
    const stats = goldStats(cases);
    expect(stats.positive).toBeGreaterThanOrEqual(40);
    expect(stats.negative).toBeGreaterThanOrEqual(40);
  });

  it('case_id 唯一', () => {
    const ids = cases.map((item) => item.case_id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('金标准夹具 · 逐条回源核对', () => {
  it('每条样例的 snippet 都等于源日志原文', () => {
    const mismatches: string[] = [];
    for (const item of cases) {
      const { source_file, source_lines, snippet } = item.input;
      const actual = source_lines
        .map((line) => sourceSnippetFor(source_file, line))
        .join('\n');
      if (actual !== snippet) {
        mismatches.push(
          `${item.case_id}：${source_file}:${source_lines.join(',')} 原文 ${actual.length} 字 ≠ 夹具 ${snippet.length} 字`,
        );
      }
    }
    expect(mismatches, mismatches.join('\n')).toEqual([]);
  });

  it('每条样例的编码标注都与按行探测结果一致', () => {
    const mismatches: string[] = [];
    for (const item of cases) {
      const { source_file, source_lines, encoding } = item.input;
      const actual = sourceEncodingFor(source_file, source_lines[0] ?? 1);
      if (actual !== encoding) {
        mismatches.push(`${item.case_id}：标注 ${encoding} ≠ 实际 ${actual}`);
      }
    }
    expect(mismatches, mismatches.join('\n')).toEqual([]);
  });

  it('引用的源文件与行号都存在', () => {
    for (const item of cases) {
      const { source_file, source_lines } = item.input;
      expect(existsSync(join(GOLD_SOURCES_DIR, source_file)), source_file).toBe(true);
      const total = readSourceLines(source_file).length;
      for (const line of source_lines) {
        expect(line, `${item.case_id} 行号 ${line}`).toBeGreaterThan(0);
        expect(line, `${item.case_id} 行号 ${line}`).toBeLessThanOrEqual(total);
      }
    }
  });
});

describe('金标准夹具 · 标注口径自洽', () => {
  it('settled 样例给出的单号确实出现在原文里', () => {
    const problems: string[] = [];
    for (const item of cases) {
      if (item.expected_verdict !== 'settled') continue;
      const key = item.expected_business_key ?? '';
      if (!key) {
        problems.push(`${item.case_id}：settled 却没给单号`);
        continue;
      }
      if (!item.input.snippet.toUpperCase().includes(key.toUpperCase())) {
        problems.push(`${item.case_id}：单号 ${key} 不在原文里`);
      }
    }
    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('settled 样例的原文里没有第二个互不相容的单号', () => {
    const problems: string[] = [];
    for (const item of cases) {
      if (item.expected_verdict !== 'settled') continue;
      const keys = distinctKeys(item.input.snippet);
      if (keys.length > 1) {
        problems.push(`${item.case_id}：原文含多个单号 ${keys.join(' / ')}，不该判 settled`);
      }
    }
    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('非 settled 样例一律不给单号，且 is_negative 与判定一致', () => {
    for (const item of cases) {
      if (item.expected_verdict === 'settled') {
        expect(item.is_negative).toBe(false);
        expect(typeof item.expected_business_key).toBe('string');
      } else {
        expect(item.is_negative, item.case_id).toBe(true);
        expect(item.expected_business_key, item.case_id).toBeNull();
        expect(item.negative_category?.length ?? 0, item.case_id).toBeGreaterThan(0);
      }
    }
  });

  it('负样本覆盖任务要求的六类坑', () => {
    const stats = goldStats(cases);
    const required = [
      'unknown_error_code',
      'missing_field',
      'missing_log_line',
      'encoding_corrupt',
      'no_business_key',
      'duplicate_serial_multi_key',
    ];
    for (const category of required) {
      expect(stats.by_category[category] ?? 0, `负样本类别 ${category} 缺失`).toBeGreaterThan(0);
    }
  });
});

describe('金标准夹具 · 与生成语料的物理隔离', () => {
  it('tests/stress/ 不含任何金标准样例文件', () => {
    const goldFiles = new Set(readdirSync(join(GOLD_SOURCES_DIR, '..', 'cases')).map((n) => n));
    const stressFiles = readdirSync(STRESS_DIR);
    for (const name of stressFiles) {
      expect(goldFiles.has(name), `tests/stress/ 里出现了金标准文件 ${name}`).toBe(false);
    }
  });

  it('tests/stress/ 不含金标准源日志', () => {
    const sources = new Set(
      readdirSync(GOLD_SOURCES_DIR).filter((n) => n.endsWith('.log')),
    );
    for (const name of readdirSync(STRESS_DIR)) {
      expect(sources.has(name), `tests/stress/ 里出现了金标准源日志 ${name}`).toBe(false);
    }
  });

  it('金标准源日志里不含合成语料的随机种子标记', () => {
    for (const name of readdirSync(GOLD_SOURCES_DIR).filter((n) => n.endsWith('.log'))) {
      const text = readFileSync(join(GOLD_SOURCES_DIR, name), 'utf8');
      expect(text, `${name} 疑似合成语料`).not.toMatch(/SEED|seed=|random|rand\(/);
    }
  });
});
