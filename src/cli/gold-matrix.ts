#!/usr/bin/env node
/**
 * 金标准混淆矩阵（判定内核 M2 的证伪环节 · 任务 20）。
 *
 * ```
 *   tests/gold/ 人工标注夹具（135 例 · 负样本 51.85%）
 *        │
 *        ├─ 规则基线臂：查错误码字典 → 查接口目录 → 全文 grep 单号（= 信息科现在的做法）
 *        └─ 产品路径臂：解析 → 归属索引（R1/R6/R7/R12/R13/R14）→ R1–R4 守门链
 *        │
 *        ▼
 *   reports/gold-matrix.md   （人看的报告：两个数 + 误判清单 + 怎么修）
 *   reports/gold-matrix.json （机器可读：逐条结果 + 混淆矩阵）
 * ```
 *
 * 用法：
 *   node src/cli/gold-matrix.ts [--registry <path>] [--out-dir <dir>]
 *
 * 退出码：0 = 门槛全过；1 = 有门槛未达标（precision / recall / 孤儿误判数）。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GOLD_MAX_ORPHAN_MISJUDGED,
  GOLD_MIN_PRECISION,
  GOLD_MIN_RECALL,
  runGoldEvaluation,
  type ArmCaseResult,
  type ArmMatrix,
} from '../core/eval/confusion-matrix.ts';
import {
  appendIteration,
  buildFixList,
  compareVersions,
  previousIteration,
  renderFixListMarkdown,
  renderIterationMarkdown,
  snapshotArm,
  type ArmFixList,
  type IterationLedger,
  type MetricSnapshot,
  type VersionSnapshot,
} from '../core/attribution/regression.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** 命令行选项。 */
interface CliOptions {
  registryPath?: string | undefined;
  outDir: string;
  /** 本版版本号（缺省自动递增）。 */
  version?: string | undefined;
  /** 本版改了什么（缺省按指标差自动生成）。 */
  changeNote?: string | undefined;
  /** 迭代台账路径（缺省 `<out-dir>/gold-matrix.history.json`）。 */
  historyPath?: string | undefined;
}

/**
 * 解析命令行参数。
 *
 * @param argv 参数数组
 * @returns 选项
 */
function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { registryPath: undefined, outDir: `${PROJECT_ROOT}reports` };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--registry') options.registryPath = next();
    else if (arg === '--out-dir') options.outDir = next();
    else if (arg === '--version') options.version = next();
    else if (arg === '--change-note') options.changeNote = next();
    else if (arg === '--history') options.historyPath = next();
    else throw new Error(`未知参数 ${arg}`);
  }
  return options;
}

/**
 * 百分比格式化。
 *
 * @param value 0–1 的比例
 * @returns 百分比字符串
 */
function pct(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

/**
 * 渲染误判清单的一行。
 *
 * @param item 一条误判
 * @returns Markdown 行
 */
function renderMisjudgement(item: ArmCaseResult): string {
  const kind = item.false_attach ? '误挂' : '漏挂';
  return (
    `| ${item.case_id} | ${kind} | ${item.expected_verdict} → ${item.predicted_verdict} | ` +
    `${item.expected_business_key ?? '—'} → ${item.predicted_business_key ?? '—'} | ` +
    `${item.culprit} | ${item.missing_fields.join(' / ') || '—'} | ${item.fix} |`
  );
}

/**
 * 渲染一臂的表格行。
 *
 * @param matrix 一臂的矩阵
 * @returns Markdown 行
 */
function renderArmRow(matrix: ArmMatrix): string {
  return (
    `| ${matrix.arm_label} | ${matrix.tp} | ${matrix.fp} | ${matrix.fn} | ${matrix.tn} | ` +
    `${matrix.precision.toFixed(4)} | ${matrix.recall.toFixed(4)} | ${pct(matrix.abstain_rate)} | ` +
    `${matrix.orphan_misjudged_as_attached} |`
  );
}

/**
 * 渲染 Markdown 报告。
 *
 * @param baseline 基线臂
 * @param product 产品臂
 * @param cases 样例总数
 * @param iterationSection 迭代记录小节（回归闭环 · 任务 24）
 * @param fixListSection 修复清单小节（回归闭环 · 任务 24）
 * @returns Markdown 文本
 */
function renderMarkdown(
  baseline: ArmMatrix,
  product: ArmMatrix,
  cases: number,
  iterationSection: string,
  fixListSection: string,
): string {
  const lines: string[] = [];

  lines.push('# 金标准混淆矩阵（规则基线 vs 规则 + 模型）');
  lines.push('');
  lines.push(
    '> 考卷是 `tests/gold/` 里**人工标注**的 ' +
      `${cases} 例样例；两条臂跑的是同一批样例，逐条比对。` +
      '数字只从 `tests/gold/` 出 —— `tests/stress/` 的合成语料不参与判定，也不用于声称准确率。',
  );
  lines.push('');
  lines.push('## 一、两个数（判定内核必须报的三个数）');
  lines.push('');
  lines.push('| 判定臂 | TP | FP | FN | TN | precision | recall | 拒判率 | 孤儿误判成有归属 |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  lines.push(renderArmRow(baseline));
  lines.push(renderArmRow(product));
  lines.push('');
  lines.push(
    `门槛：precision ≥ ${GOLD_MIN_PRECISION} · recall ≥ ${GOLD_MIN_RECALL} · ` +
      `孤儿事件被误判成有归属 = ${GOLD_MAX_ORPHAN_MISJUDGED}（spec.md §6）。`,
  );
  lines.push('');
  lines.push('口径说明：');
  lines.push('');
  lines.push(
    '- **正类 = 归属成立**（`settled`，挂到了唯一一张业务单据）；负类 = 不产出归属结论（`orphan` / `reject`）。',
  );
  lines.push(
    '- 「挂上了但挂错单号」同时计入 FP 与 FN：它既是误挂（精度），也是漏挂（召回）。',
  );
  lines.push(
    '- **拒判率是刻意做高的**：宁可转人工，不可乱挂（R6 无主不得强行归因 / R7 多主不替人选）。',
  );
  lines.push('');
  lines.push('## 二、两臂差在哪');
  lines.push('');
  lines.push('| 差项 | 数值 | 说明 |');
  lines.push('|---|---|---|');
  lines.push(
    `| 误挂减少 | ${baseline.fp - product.fp} 条 | 基线 ${baseline.fp} 条 → 产品路径 ${product.fp} 条` +
      '（误挂 = 把不该挂的失败挂到了单据上，厂商会去查错的日志）',
  );
  lines.push(
    `| 挂对增加 | ${product.tp - baseline.tp} 条 | 基线 ${baseline.tp} 条 → 产品路径 ${product.tp} 条` +
      '（挂对 = 这次失败真的落在了这张单上）',
  );
  lines.push(`| 精度增量 | ${(product.precision - baseline.precision).toFixed(4)} | — |`);
  lines.push(`| 召回增量 | ${(product.recall - baseline.recall).toFixed(4)} | — |`);
  lines.push(`| 两臂都判错 | ${countBothWrong(baseline, product)} 条 | 这部分靠规则解决不了，需人工判读 |`);
  lines.push('');
  lines.push('**根因**：基线把「字典查不到」当成「判不了」，且抽单号时只认「像单号」不认「是单号」；');
  lines.push('产品路径把归属判定的依据从字典换成了**三元组 + 唯一单号 + 单号形状 + 流水号可信度**（R1 / R6 / R7 / R12 / R13 / R14）。');
  lines.push('');
  lines.push('## 三、误判清单（逐条：属于哪条规则 · 缺哪个字段 · 怎么修）');
  lines.push('');
  lines.push('### 3.1 规则基线臂');
  lines.push('');
  if (baseline.misjudgements.length === 0) {
    lines.push('（无）');
  } else {
    lines.push('| 样例 | 类型 | 期望 → 实得 | 单号 期望 → 实得 | 错在哪 | 缺哪个字段 | 怎么修 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const item of baseline.misjudgements) lines.push(renderMisjudgement(item));
  }
  lines.push('');
  lines.push('### 3.2 规则 + 模型臂（产品真实路径）');
  lines.push('');
  if (product.misjudgements.length === 0) {
    lines.push('（无）');
  } else {
    lines.push('| 样例 | 类型 | 期望 → 实得 | 单号 期望 → 实得 | 错在哪 | 缺哪个字段 | 怎么修 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const item of product.misjudgements) lines.push(renderMisjudgement(item));
  }
  lines.push('');
  lines.push('### 3.3 标签级差异（二分类判对、三档标签不同）');
  lines.push('');
  if (product.label_mismatches.length === 0) {
    lines.push('（无）');
  } else {
    lines.push('| 样例 | 期望 | 实得 | 说明 |');
    lines.push('|---|---|---|---|');
    for (const item of product.label_mismatches) {
      lines.push(`| ${item.case_id} | ${item.expected_verdict} | ${item.predicted_verdict} | ${item.label_note} |`);
    }
  }
  lines.push('');
  lines.push('## 四、负样本类别覆盖（产品路径臂）');
  lines.push('');
  lines.push('| 负样本类别 | 条数 | 判错 |');
  lines.push('|---|---|---|');
  for (const [category, bucket] of Object.entries(product.by_category).sort(
    (a, b) => b[1].total - a[1].total,
  )) {
    lines.push(`| ${category} | ${bucket.total} | ${bucket.wrong} |`);
  }
  lines.push('');
  lines.push('## 五、模型在这一臂里的位置（边界声明）');
  lines.push('');
  lines.push(
    '- 归属标签由**确定性内核**给出，模型**无权**改写：R6 / R7 明令「模型不得替人选归属」，' +
      'R25 明令「模型说的还得再过一次 R1–R4 与补发三闸」。因此**归属这一项的数字与模型是否可达无关**。',
  );
  lines.push(
    '- 模型的增益在**语义分类**（错在哪一步、要不要补发）上；金标准只标归属、不标语义，' +
      '**故模型对语义分类的增益在本夹具上不可测** —— 要测它需要一份人工标注了「错在哪一步」的语料。',
  );
  lines.push(
    '- 本轮**未实连院内模型端点**（无凭据，且不得直连生产服务）。已验证的是 OpenAI-compatible 协议的' +
      '出站报文与错误语义（`tests/test_model_gateway.ts` 用本地协议替身覆盖成功 / 超时 / 401 / 5xx / 结构化不合法）。',
  );
  lines.push(
    '- 夹具本身**不是院内生产日志摘录**，而是按真实格式手工编排的样例（见 `tests/gold/README.md` §一）：' +
      '它能证明口径是否正确，**不能**代表生产环境上的真实准确率。',
  );
  lines.push('');
  lines.push(iterationSection);
  lines.push(fixListSection);
  lines.push('---');
  lines.push('');
  lines.push(
    `由 \`npm run gold:matrix\` 生成（判定内核 M2 · 任务 20 建混淆矩阵，任务 24 加回归闭环与迭代记录）。` +
      '逐条结果见同目录的 `gold-matrix.json`，版本台账见 `gold-matrix.history.json`。',
  );
  lines.push('');
  return lines.join('\n');
}

/**
 * 统计两臂都判错的条数。
 *
 * @param baseline 基线臂
 * @param product 产品臂
 * @returns 条数
 */
function countBothWrong(baseline: ArmMatrix, product: ArmMatrix): number {
  const map = new Map(baseline.cases.map((item) => [item.case_id, item]));
  let count = 0;
  for (const item of product.cases) {
    const other = map.get(item.case_id);
    if (other !== undefined && !other.attachment_correct && !item.attachment_correct) count += 1;
  }
  return count;
}

/**
 * 从一份 `gold-matrix.json` 产物里抽出指标快照（用于给台账播种）。
 *
 * @param raw 解析出来的 JSON
 * @returns 指标快照；结构不对返回 `null`
 */
function snapshotFromReport(raw: unknown): MetricSnapshot | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  for (const key of ['total', 'tp', 'fp', 'fn', 'tn', 'precision', 'recall']) {
    if (typeof record[key] !== 'number') return null;
  }
  const pick = (key: string): number =>
    typeof record[key] === 'number' ? (record[key] as number) : 0;
  return {
    total: pick('total'),
    tp: pick('tp'),
    fp: pick('fp'),
    fn: pick('fn'),
    tn: pick('tn'),
    precision: pick('precision'),
    recall: pick('recall'),
    f1: pick('f1'),
    abstain_rate: pick('abstain_rate'),
    label_agreement: pick('label_agreement'),
    orphan_misjudged_as_attached: pick('orphan_misjudged_as_attached'),
  };
}

/**
 * 读迭代台账。
 *
 * 台账不在 ⇒ 空台账；台账结构不对 ⇒ 当作空台账并**明确提示**（不静默吞掉）。
 *
 * @param path 台账路径
 * @returns 台账与是否读到了非法结构
 */
function loadLedger(path: string): { ledger: IterationLedger; malformed: boolean } {
  if (!existsSync(path)) return { ledger: { iterations: [] }, malformed: false };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as IterationLedger;
    if (!Array.isArray(raw.iterations)) return { ledger: { iterations: [] }, malformed: true };
    return { ledger: raw, malformed: false };
  } catch {
    return { ledger: { iterations: [] }, malformed: true };
  }
}

/**
 * 取上一版快照。
 *
 * 优先取台账里的最后一版；台账为空时，用**上一版产物** `gold-matrix.json` 播种
 * —— 那份文件正是上一次跑本命令落下来的，是真实的上一版，不是编的。
 *
 * 播种出来的版本号固定为 `seed-00`（不占 `iteration-N` 的号），
 * 这样后面第一次正式迭代仍然是 `iteration-01`，编号不会跳号。
 *
 * @param ledger 台账
 * @param reportPath 上一版产物路径
 * @returns 上一版快照；没有则 `null`
 */
function resolvePrevious(ledger: IterationLedger, reportPath: string): VersionSnapshot | null {
  const fromLedger = previousIteration(ledger);
  if (fromLedger !== null) return fromLedger;
  if (!existsSync(reportPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(reportPath, 'utf-8')) as {
      baseline?: unknown;
      product?: unknown;
    };
    const product = snapshotFromReport(raw.product);
    const baseline = snapshotFromReport(raw.baseline);
    if (product === null || baseline === null) return null;
    let writtenAt = '';
    try {
      writtenAt = statSync(reportPath).mtime.toISOString();
    } catch {
      writtenAt = '';
    }
    return {
      version: 'seed-00',
      label: '上一版产物（首次跑本命令前的落盘结果）',
      change_note: '（台账尚未建立，以上一版落盘产物播种）',
      generated_at: writtenAt,
      product,
      baseline,
    };
  } catch {
    return null;
  }
}

/**
 * 取标红用的颜色（来自设计令牌 `color-danger`）。
 *
 * 令牌是颜色的唯一出处：`src/` 下不得出现裸十六进制色值
 * （`tests/test_tokens.ts` 会扫），所以这里从 `design-system/tokens.json` 读。
 *
 * @returns 颜色值；令牌文件读不到时返回空串（报告退回纯文字标记，不编颜色）
 */
function loadDangerColor(): string {
  try {
    const raw = JSON.parse(
      readFileSync(join(PROJECT_ROOT, 'design-system', 'tokens.json'), 'utf-8'),
    ) as { tokens?: { color?: { danger?: { value?: string } } } };
    return raw.tokens?.color?.danger?.value ?? '';
  } catch {
    return '';
  }
}

/**
 * 生成本版的「改了什么」说明（缺省按指标差自动写，不留空）。
 *
 * @param previous 上一版快照
 * @param current 本版快照
 * @param fixCount 修复清单条数
 * @returns 说明文字
 */
function autoChangeNote(
  previous: VersionSnapshot | null,
  current: VersionSnapshot,
  fixCount: number,
): string {
  if (previous === null) return `首版入账；修复清单 ${fixCount} 条`;
  const delta = current.product.precision - previous.product.precision;
  const recallDelta = current.product.recall - previous.product.recall;
  const orphanDelta =
    current.product.orphan_misjudged_as_attached - previous.product.orphan_misjudged_as_attached;
  return (
    `precision ${delta >= 0 ? '+' : ''}${delta.toFixed(4)}、` +
    `recall ${recallDelta >= 0 ? '+' : ''}${recallDelta.toFixed(4)}、` +
    `孤儿误挂 ${orphanDelta >= 0 ? '+' : ''}${orphanDelta} 条；` +
    `修复清单 ${fixCount} 条` +
    '（未填 --change-note 时按指标差自动生成）'
  );
}

/** 命令行入口。 */
async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const { comparison, cases } = await runGoldEvaluation(
    options.registryPath === undefined ? {} : { registry_path: options.registryPath },
  );
  const { baseline, product } = comparison;

  mkdirSync(options.outDir, { recursive: true });
  const mdPath = join(options.outDir, 'gold-matrix.md');
  const jsonPath = join(options.outDir, 'gold-matrix.json');
  const historyPath =
    options.historyPath === undefined
      ? join(options.outDir, 'gold-matrix.history.json')
      : options.historyPath;

  // ── 回归闭环：取上一版 → 建本版 → 比 → 写台账 ─────────────────────────
  const { ledger, malformed } = loadLedger(historyPath);
  if (malformed) {
    process.stderr.write(`[提示] 迭代台账 ${historyPath} 结构不对，按空台账重跑\n`);
  }
  const previous = resolvePrevious(ledger, jsonPath);

  // 播种出来的上一版也要进台账（版本号 seed-00，不占 iteration-N 的号），
  // 否则「上一版是谁」在报告里就成了查不到来源的一句话。
  const baseLedger =
    previous !== null && previous.version === 'seed-00'
      ? appendIteration(ledger, previous)
      : ledger;
  const iterationCount = baseLedger.iterations.filter((item) =>
    item.version.startsWith('iteration-'),
  ).length;

  const fixLists: ArmFixList[] = [
    { arm: baseline.arm, arm_label: baseline.arm_label, items: buildFixList(baseline) },
    { arm: product.arm, arm_label: product.arm_label, items: buildFixList(product) },
  ];
  const totalFixItems = fixLists.reduce((sum, list) => sum + list.items.length, 0);

  const version =
    options.version ?? `iteration-${String(iterationCount + 1).padStart(2, '0')}`;
  const current: VersionSnapshot = {
    version,
    label: options.version === undefined ? `第 ${iterationCount + 1} 版` : version,
    change_note: '',
    generated_at: new Date().toISOString(),
    product: snapshotArm(product),
    baseline: snapshotArm(baseline),
  };
  current.change_note = options.changeNote ?? autoChangeNote(previous, current, totalFixItems);

  const versionComparison = compareVersions(previous, current);
  const nextLedger = appendIteration(baseLedger, current);

  const iterationSection = renderIterationMarkdown(versionComparison, nextLedger, {
    dangerColor: loadDangerColor(),
  });
  const fixListSection = renderFixListMarkdown(fixLists);

  writeFileSync(
    mdPath,
    renderMarkdown(baseline, product, cases.length, iterationSection, fixListSection),
    'utf-8',
  );
  writeFileSync(
    jsonPath,
    `${JSON.stringify(
      {
        generated_by: 'npm run gold:matrix',
        fixture: {
          dir: 'tests/gold/',
          cases: cases.length,
          negative: cases.filter((item) => item.is_negative).length,
          source: '人工标注（按真实网关日志格式手工编排，非院内生产日志摘录）',
        },
        thresholds: {
          min_precision: GOLD_MIN_PRECISION,
          min_recall: GOLD_MIN_RECALL,
          max_orphan_misjudged_as_attached: GOLD_MAX_ORPHAN_MISJUDGED,
        },
        comparison: {
          precision_delta: comparison.precision_delta,
          recall_delta: comparison.recall_delta,
          false_attach_reduced: comparison.false_attach_reduced,
          true_attach_gained: comparison.true_attach_gained,
          both_wrong: comparison.both_wrong,
        },
        regression: {
          current,
          previous,
          threshold_checks: versionComparison.threshold_checks,
          breached: versionComparison.breached,
          product_deltas: versionComparison.product_deltas,
          baseline_deltas: versionComparison.baseline_deltas,
          fix_lists: fixLists,
        },
        baseline,
        product,
      },
      null,
      2,
    )}\n`,
    'utf-8',
  );
  writeFileSync(historyPath, `${JSON.stringify(nextLedger, null, 2)}\n`, 'utf-8');

  process.stdout.write(
    `[金标准] 样例 ${cases.length} 例 · 负样本 ${cases.filter((item) => item.is_negative).length} 例\n`,
  );
  for (const matrix of [baseline, product]) {
    process.stdout.write(
      `[${matrix.arm}] ${matrix.arm_label}\n` +
        `  挂对 ${matrix.tp} · 误挂 ${matrix.fp} · 漏挂 ${matrix.fn} · 正确不挂 ${matrix.tn}\n` +
        `  precision ${matrix.precision.toFixed(4)}（门槛 ≥ ${GOLD_MIN_PRECISION}）· ` +
        `recall ${matrix.recall.toFixed(4)}（门槛 ≥ ${GOLD_MIN_RECALL}）· ` +
        `拒判率 ${pct(matrix.abstain_rate)}\n` +
        `  孤儿事件被误判成有归属 ${matrix.orphan_misjudged_as_attached} 条（门槛 = ${GOLD_MAX_ORPHAN_MISJUDGED}）\n` +
        `  标签级差异 ${matrix.label_mismatches.length} 条\n`,
    );
  }
  process.stdout.write(
    `[对照] 误挂减少 ${comparison.false_attach_reduced} 条 · 挂对增加 ${comparison.true_attach_gained} 条 · ` +
      `两臂都判错 ${comparison.both_wrong} 条\n`,
  );
  process.stdout.write(
    `[修复清单] 规则基线臂 ${fixLists[0]?.items.length ?? 0} 条 · ` +
      `产品路径臂 ${fixLists[1]?.items.length ?? 0} 条\n`,
  );
  for (const list of fixLists) {
    for (const item of list.items) {
      process.stdout.write(
        `  ${item.id} [P${item.priority}] ${item.rule_ids.join('/')} · ${item.action_kind} · ` +
          `缺 ${item.missing_fields.join('/') || '—'} · 影响 ${item.affected_metrics.join('/')} · ` +
          `${item.affected_case_count} 条\n`,
      );
    }
  }
  process.stdout.write(
    `[迭代] ${current.version} · 上一版 ${previous === null ? '（无）' : previous.version} · ` +
      `回退 ${versionComparison.regressions.length} 项 · ` +
      `未达标 ${versionComparison.breached.length} 项\n`,
  );
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, mdPath)}\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, jsonPath)}\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, historyPath)}\n`);

  const failed: string[] = [];
  if (product.precision < GOLD_MIN_PRECISION) failed.push(`precision ${product.precision.toFixed(4)} < ${GOLD_MIN_PRECISION}`);
  if (product.recall < GOLD_MIN_RECALL) failed.push(`recall ${product.recall.toFixed(4)} < ${GOLD_MIN_RECALL}`);
  if (product.orphan_misjudged_as_attached > GOLD_MAX_ORPHAN_MISJUDGED) {
    failed.push(
      `孤儿事件被误判成有归属 ${product.orphan_misjudged_as_attached} 条 > ${GOLD_MAX_ORPHAN_MISJUDGED}`,
    );
  }
  if (failed.length > 0) {
    process.stderr.write(`[未达标] ${failed.join('；')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write('[门槛] precision / recall / 孤儿误判数 三项全部达标\n');
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `金标准评测失败: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
