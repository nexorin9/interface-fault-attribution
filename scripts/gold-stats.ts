/**
 * 金标准夹具统计与自检。
 *
 * 为什么要有这个脚本：
 *   金标准夹具是「判得对」的唯一证据，但它自己也会骗人 —— 一份条数达标、
 *   负样本过半、却和源日志对不上的夹具，比没有夹具更坏。所以这个脚本不只数条数，
 *   还把每条样例的 snippet 与 tests/gold/sources/ 里的原文逐字回源核对：
 *
 *   1. 条数、负样本占比、负样本类别分布、来源文件分布；
 *   2. 逐条回源：snippet 必须等于 source_lines 对应行的原文（连同编码标注）；
 *   3. 门槛校验：条数 ≥ 80 且负样本占比 ≥ 50%，否则非零退出。
 *
 * 用法：
 *   npm run gold:stats
 *
 * 退出码：0 = 全部通过；1 = 有回源不一致或门槛未达标。
 */
import {
  GOLD_MIN_CASES,
  GOLD_MIN_NEGATIVE_RATIO,
  goldStats,
  loadGoldCases,
  sourceEncodingFor,
  sourceSnippetFor,
  type GoldCase,
} from '../tests/support/gold-loader.ts';

/** 回源核对结果。 */
interface RoundTripIssue {
  case_id: string;
  reason: string;
}

/**
 * 把一条样例与源日志逐字比对。
 *
 * @param item 一条金标准样例
 * @returns 问题列表；为空表示回源一致
 */
export function checkRoundTrip(item: GoldCase): RoundTripIssue[] {
  const issues: RoundTripIssue[] = [];
  const { source_file, source_lines, snippet, encoding } = item.input;

  const actual = source_lines.map((line) => sourceSnippetFor(source_file, line)).join('\n');
  if (actual !== snippet) {
    issues.push({
      case_id: item.case_id,
      reason: `snippet 与 ${source_file}:${source_lines.join(',')} 原文不一致（回源长度 ${actual.length} ≠ 夹具长度 ${snippet.length}）`,
    });
  }

  const actualEncoding = sourceEncodingFor(source_file, source_lines[0] ?? 1);
  if (actualEncoding !== encoding) {
    issues.push({
      case_id: item.case_id,
      reason: `编码标注不一致：夹具 ${encoding} ≠ 实际 ${actualEncoding}`,
    });
  }

  return issues;
}

/**
 * 跑一遍完整自检并打印报告。
 *
 * @param cases 待检样例
 * @returns 是否全部通过
 */
export function runGoldAudit(cases: readonly GoldCase[]): boolean {
  const stats = goldStats(cases);
  const issues: RoundTripIssue[] = [];
  for (const item of cases) issues.push(...checkRoundTrip(item));

  const ratio = stats.negative_ratio;
  const caseOk = stats.total >= GOLD_MIN_CASES;
  const ratioOk = ratio >= GOLD_MIN_NEGATIVE_RATIO;
  const idOk = stats.case_ids_unique;

  console.log('金标准夹具统计（tests/gold/）');
  console.log('='.repeat(56));
  console.log(`样例条数        : ${stats.total}（门槛 ≥ ${GOLD_MIN_CASES}）${caseOk ? '  ✔' : '  ✘ 未达标'}`);
  console.log(`正例 / 负例     : ${stats.positive} / ${stats.negative}`);
  console.log(`负样本占比      : ${(ratio * 100).toFixed(2)}%（门槛 ≥ ${(GOLD_MIN_NEGATIVE_RATIO * 100).toFixed(0)}%）${ratioOk ? '  ✔' : '  ✘ 未达标'}`);
  console.log(`case_id 唯一    : ${idOk ? '✔' : '✘ 存在重复'}`);
  console.log(`逐条回源核对    : ${cases.length - new Set(issues.map((i) => i.case_id)).size}/${cases.length} 一致${issues.length === 0 ? '  ✔' : '  ✘ 有不一致'}`);

  console.log('\n负样本类别分布（一条样例可命中多类）');
  console.log('-'.repeat(56));
  const cats = Object.entries(stats.by_category).sort((a, b) => b[1] - a[1]);
  if (cats.length === 0) console.log('（无）');
  for (const [name, count] of cats) {
    console.log(`  ${name.padEnd(26)} ${String(count).padStart(4)} 条`);
  }

  console.log('\n来源文件分布');
  console.log('-'.repeat(56));
  for (const [name, count] of Object.entries(stats.by_source).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${name.padEnd(34)} ${String(count).padStart(4)} 条`);
  }

  if (issues.length > 0) {
    console.log('\n回源不一致明细');
    console.log('-'.repeat(56));
    for (const issue of issues) console.log(`  ${issue.case_id}: ${issue.reason}`);
  }

  const ok = caseOk && ratioOk && idOk && issues.length === 0;
  console.log('\n' + '='.repeat(56));
  console.log(ok ? '金标准夹具自检通过' : '金标准夹具自检未通过');
  return ok;
}

/** 命令行入口。 */
function main(): void {
  const cases = loadGoldCases();
  const ok = runGoldAudit(cases);
  if (!ok) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
