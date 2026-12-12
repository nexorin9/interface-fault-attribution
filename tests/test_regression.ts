import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  ARM_LABELS,
  createEvalEnvironment,
  evaluateBaselineArm,
  evaluateProductArm,
  type ArmCaseResult,
  type ArmMatrix,
} from '../src/core/eval/confusion-matrix.ts';
import {
  appendIteration,
  buildFixList,
  checkThresholds,
  classifyMisjudgement,
  compareVersions,
  previousIteration,
  renderFixListMarkdown,
  renderIterationMarkdown,
  snapshotArm,
  breachMark,
  regressionMark,
  type IterationLedger,
  type MarkerOptions,
  type MetricSnapshot,
  type VersionSnapshot,
} from '../src/core/attribution/regression.ts';
import { loadGoldCases, type GoldCase } from './support/gold-loader.ts';

/**
 * 判定内核回归闭环的测试（任务 24 · 判定内核 M2 收口）。
 *
 * ── 测的是什么 ──────────────────────────────────────────────────────────
 *
 * 任务 20 产出了「两个数 + 一张误判清单」。这张清单只说「这条错了」，
 * 没说「**归哪条规则管、缺哪个字段、改哪里、影响哪个指标**」——
 * 看的人不知道该改哪张表，闭环就断在这儿。
 *
 * 本测试盯住四件事：
 *
 * 1. **归因正确**：误判被归到**真的**那条规则上（用金标准实跑出来的
 *    规则基线臂逐条核对，不是拿手写假数据自证）；
 * 2. **修复清单字段齐全**：每条都带「所属规则 / 缺哪个字段 / 建议动作 / 预计影响的指标项」；
 * 3. **版本对比有输出**：本轮与上一轮并排比，差多少说清楚；
 * 4. **回退要标红**：任一指标掉到 spec.md §6 门槛以下，报告里必须标红，
 *    且**不能**因为「上一版更低」就放过。
 *
 * ── 数据隔离 ────────────────────────────────────────────────────────────
 *
 * 本测试只读 `tests/gold/`。`tests/stress/` 的合成语料**不参与**判定，
 * 更不用于声称准确率（见 `tests/gold/README.md` §五）。
 */

const PROJECT_ROOT = join(import.meta.dirname, '..');
const REPORT_MD = join(PROJECT_ROOT, 'reports', 'gold-matrix.md');
const REPORT_JSON = join(PROJECT_ROOT, 'reports', 'gold-matrix.json');
const REPORT_HISTORY = join(PROJECT_ROOT, 'reports', 'gold-matrix.history.json');

/**
 * 标红选项：颜色从设计令牌取（`src/` 下不得出现裸十六进制色值）。
 */
const MARKER_OPTIONS: MarkerOptions = (() => {
  const doc = JSON.parse(
    readFileSync(join(PROJECT_ROOT, 'design-system', 'tokens.json'), 'utf-8'),
  ) as { tokens: { color: { danger: { value: string } } } };
  return { dangerColor: doc.tokens.color.danger.value };
})();

/** 金标准样例（全量）。 */
let cases: GoldCase[] = [];
/** 规则基线臂矩阵。 */
let baseline: ArmMatrix;
/** 产品路径臂矩阵。 */
let product: ArmMatrix;

beforeAll(async () => {
  cases = loadGoldCases();
  const env = await createEvalEnvironment();
  baseline = evaluateBaselineArm(cases, env);
  product = evaluateProductArm(cases, env);
});

/**
 * 造一条逐条结果（供合成矩阵用）。
 *
 * @param params 覆盖字段
 * @returns 逐条结果
 */
function makeCase(params: Partial<ArmCaseResult> & { case_id: string }): ArmCaseResult {
  return {
    expected_verdict: 'orphan',
    expected_business_key: null,
    predicted_verdict: 'reject',
    predicted_business_key: null,
    attachment_correct: true,
    false_attach: false,
    false_miss: false,
    label_mismatch: false,
    downgraded: false,
    label_note: '',
    rules: [],
    missing_fields: [],
    reason: '合成用例',
    culprit: '无',
    fix: '无需修',
    negative_category: [],
    locators: [],
    ...params,
  };
}

/**
 * 造一臂矩阵（供合成对照用）。
 *
 * @param params 覆盖字段
 * @returns 矩阵
 */
function makeMatrix(params: Partial<ArmMatrix> & { cases: ArmCaseResult[] }): ArmMatrix {
  const cases_ = params.cases;
  return {
    arm: 'product',
    arm_label: ARM_LABELS.product,
    total: cases_.length,
    tp: 0,
    fp: 0,
    fn: 0,
    tn: cases_.length,
    precision: 1,
    recall: 1,
    f1: 1,
    abstain_rate: 0,
    label_agreement: 1,
    orphan_misjudged_as_attached: 0,
    misjudgements: cases_.filter((item) => !item.attachment_correct),
    label_mismatches: cases_.filter((item) => item.label_mismatch),
    by_category: {},
    ...params,
  };
}

/**
 * 造一份指标快照。
 *
 * @param params 覆盖字段
 * @returns 指标快照
 */
function makeSnapshot(params: Partial<MetricSnapshot> = {}): MetricSnapshot {
  return {
    total: 135,
    tp: 65,
    fp: 0,
    fn: 0,
    tn: 70,
    precision: 1,
    recall: 1,
    f1: 1,
    abstain_rate: 0.5185,
    label_agreement: 1,
    orphan_misjudged_as_attached: 0,
    ...params,
  };
}

/**
 * 造一份版本快照。
 *
 * @param params 覆盖字段
 * @returns 版本快照
 */
function makeVersion(params: Partial<VersionSnapshot> = {}): VersionSnapshot {
  return {
    version: 'iteration-01',
    label: '第 1 版',
    change_note: '合成用例',
    generated_at: '2026-12-10T00:00:00.000Z',
    product: makeSnapshot(),
    baseline: makeSnapshot(),
    ...params,
  };
}

describe('判定内核回归 · 误判归因', () => {
  it('规则基线臂的误挂逐条归到「单号形状/抽键」那条规则上', () => {
    const falseAttach = baseline.misjudgements.filter((item) => item.false_attach);
    expect(falseAttach.length).toBeGreaterThan(0);
    for (const item of falseAttach) {
      const classified = classifyMisjudgement(item);
      expect(classified).not.toBeNull();
      // 基线把「像单号的东西」当成单号 ⇒ 主责规则是 R14（畸形单号不得当归属键）
      expect(classified?.kind).toBe('false_attach');
      expect(classified?.primary_rule).toBe('R14');
      expect(classified?.rule_ids).toContain('R14');
      expect(classified?.rule_source).not.toBe('形态兜底');
    }
  });

  it('归因只读判定内核的结论，不重新判定（主责规则来自内核给的修复建议）', () => {
    const item = baseline.misjudgements.find((entry) => entry.false_attach);
    expect(item).toBeDefined();
    const classified = classifyMisjudgement(item as ArmCaseResult);
    // 规则编号取自内核写下的「怎么修」——同一件事只写一次，不另起一套口径
    expect(classified?.rule_source).toBe('修复建议');
    expect(item?.fix).toContain('R14');
    expect(classified?.suggested_action).toBe(item?.fix);
  });

  it('漏挂归到 recall，误挂归到 precision 与孤儿误挂数', () => {
    const miss = baseline.misjudgements.find((item) => item.false_miss && !item.false_attach);
    expect(miss).toBeDefined();
    const missClassified = classifyMisjudgement(miss as ArmCaseResult);
    expect(missClassified?.affected_metrics).toContain('recall');

    const attach = baseline.misjudgements.find((item) => item.false_attach);
    const attachClassified = classifyMisjudgement(attach as ArmCaseResult);
    expect(attachClassified?.affected_metrics).toContain('precision');
    expect(attachClassified?.affected_metrics).toContain('orphan_misjudged_as_attached');
  });

  it('标签级差异单独归类为「改口径」，不混进误挂/漏挂', () => {
    const labelOnly = baseline.label_mismatches.filter(
      (item) => !item.false_attach && !item.false_miss,
    );
    expect(labelOnly.length).toBeGreaterThan(0);
    for (const item of labelOnly) {
      const classified = classifyMisjudgement(item);
      expect(classified?.kind).toBe('label_mismatch');
      expect(classified?.action_kind).toBe('改口径');
      expect(classified?.affected_metrics).toEqual(['label_agreement']);
    }
  });

  it('不是误判的样例不产出归因结论', () => {
    const ok = product.cases.find((item) => item.attachment_correct && !item.label_mismatch);
    expect(ok).toBeDefined();
    expect(classifyMisjudgement(ok as ArmCaseResult)).toBeNull();
  });

  it('产品路径臂在金标准上逐条一致 ⇒ 没有可归因的误判', () => {
    expect(product.misjudgements.length).toBe(0);
    expect(buildFixList(product).length).toBe(0);
  });
});

describe('判定内核回归 · 修复清单', () => {
  it('每条修复项都带齐「所属规则 / 缺哪个字段 / 建议动作 / 预计影响的指标项」', () => {
    const items = buildFixList(baseline);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item.rule_ids.length).toBeGreaterThan(0);
      expect(item.primary_rule).not.toBe('');
      expect(item.missing_fields.length).toBeGreaterThan(0);
      expect(item.action.length).toBeGreaterThan(0);
      expect(item.action_kind.length).toBeGreaterThan(0);
      expect(item.affected_metrics.length).toBeGreaterThan(0);
      expect(item.affected_case_ids.length).toBe(item.affected_case_count);
      expect(item.id).toMatch(/^FIX-\d{3}$/);
      expect(item.priority).toBeGreaterThan(0);
    }
  });

  it('清单按「改一处、修一批」归并：条数少于误判条数', () => {
    const items = buildFixList(baseline);
    expect(items.length).toBeLessThan(baseline.misjudgements.length);
    expect(items.reduce((sum, item) => sum + item.affected_case_count, 0)).toBe(
      baseline.misjudgements.length + baseline.label_mismatches.length,
    );
  });

  it('误挂那条排在最前（孤儿误挂最贵：厂商会去查错的日志）', () => {
    const items = buildFixList(baseline);
    const first = items[0];
    expect(first?.priority).toBe(1);
    expect(first?.affected_metrics).toContain('orphan_misjudged_as_attached');
  });

  it('修复清单渲染成表：每条一行，带规则与影响指标', () => {
    const md = renderFixListMarkdown([
      { arm: baseline.arm, arm_label: baseline.arm_label, items: buildFixList(baseline) },
      { arm: product.arm, arm_label: product.arm_label, items: buildFixList(product) },
    ]);
    expect(md).toContain('修复清单');
    expect(md).toContain('R14');
    expect(md).toContain('影响哪个指标');
    expect(md).toContain('无待修项');
  });
});

describe('判定内核回归 · 版本对比', () => {
  it('本轮与上一轮并排比：给出逐指标差与方向', () => {
    const previous = makeVersion({ version: 'iteration-01' });
    const current = makeVersion({
      version: 'iteration-02',
      product: makeSnapshot({ precision: 0.96, recall: 0.9 }),
    });
    const comparison = compareVersions(previous, current);
    expect(comparison.product_deltas.length).toBeGreaterThan(0);
    const precision = comparison.product_deltas.find((item) => item.metric === 'precision');
    expect(precision?.previous).toBe(1);
    expect(precision?.current).toBe(0.96);
    expect(precision?.delta).toBeCloseTo(-0.04, 6);
    expect(precision?.direction).toBe('down');
    expect(precision?.is_regression).toBe(true);
    expect(comparison.regressions.map((item) => item.metric)).toContain('precision');
  });

  it('没有上一版时不做对比，也不假装有差值', () => {
    const comparison = compareVersions(null, makeVersion());
    expect(comparison.previous).toBeNull();
    expect(comparison.product_deltas).toEqual([]);
    expect(comparison.regressions).toEqual([]);
  });

  it('指标变好不算回退（拒判率等中性指标只报不动）', () => {
    const previous = makeVersion();
    const current = makeVersion({
      product: makeSnapshot({ precision: 1, recall: 1, abstain_rate: 0.6 }),
    });
    const comparison = compareVersions(previous, current);
    expect(comparison.regressions.length).toBe(0);
    const abstain = comparison.product_deltas.find((item) => item.metric === 'abstain_rate');
    expect(abstain?.is_regression).toBe(false);
  });

  it('迭代台账：追加、按版本号覆盖、取最后一版', () => {
    let ledger: IterationLedger = { iterations: [] };
    ledger = appendIteration(ledger, makeVersion({ version: 'iteration-01' }));
    ledger = appendIteration(ledger, makeVersion({ version: 'iteration-02' }));
    expect(ledger.iterations.length).toBe(2);
    expect(previousIteration(ledger)?.version).toBe('iteration-02');
    // 同版本号重跑只覆盖，不让台账长两条
    ledger = appendIteration(ledger, makeVersion({ version: 'iteration-02' }));
    expect(ledger.iterations.length).toBe(2);
    expect(previousIteration({ iterations: [] })).toBeNull();
  });

  it('迭代记录渲染成表：含版本对照、门槛核对与历史流水', () => {
    const previous = makeVersion({ version: 'iteration-01' });
    const current = makeVersion({ version: 'iteration-02' });
    const comparison = compareVersions(previous, current);
    const ledger = appendIteration({ iterations: [] }, current);
    const md = renderIterationMarkdown(comparison, ledger, MARKER_OPTIONS);
    expect(md).toContain('迭代记录');
    expect(md).toContain('iteration-01');
    expect(md).toContain('iteration-02');
    expect(md).toContain('本轮 vs 上一轮');
    expect(md).toContain('指标回退保护');
    expect(md).toContain('历史迭代');
  });
});

describe('判定内核回归 · 指标回退保护', () => {
  it('三个门槛按 spec.md §6 核对，任何一项低于门槛都算未达标', () => {
    const checks = checkThresholds(makeSnapshot({ precision: 0.5, recall: 0.9 }));
    expect(checks.length).toBe(3);
    const precision = checks.find((item) => item.metric === 'precision');
    expect(precision?.breached).toBe(true);
    expect(precision?.passed).toBe(false);
    const recall = checks.find((item) => item.metric === 'recall');
    expect(recall?.breached).toBe(false);
  });

  it('孤儿误挂数是「越小越好」的门槛：大于 0 即未达标', () => {
    const checks = checkThresholds(makeSnapshot({ orphan_misjudged_as_attached: 1 }));
    const orphan = checks.find((item) => item.metric === 'orphan_misjudged_as_attached');
    expect(orphan?.comparison).toBe('<=');
    expect(orphan?.breached).toBe(true);
  });

  it('未达门槛时报告标红，并写明是哪一项', () => {
    const previous = makeVersion();
    const current = makeVersion({ product: makeSnapshot({ precision: 0.5 }) });
    const comparison = compareVersions(previous, current);
    expect(comparison.breached.length).toBe(1);
    expect(comparison.breached[0]?.metric).toBe('precision');

    const md = renderIterationMarkdown(comparison, { iterations: [current] }, MARKER_OPTIONS);
    expect(md).toContain(breachMark(MARKER_OPTIONS));
    expect(md).toContain('未达标');
    expect(md).toContain('precision');
  });

  it('指标回退时报告标红（即使仍在门槛之上）', () => {
    const previous = makeVersion({ product: makeSnapshot({ precision: 1 }) });
    const current = makeVersion({ product: makeSnapshot({ precision: 0.95 }) });
    const comparison = compareVersions(previous, current);
    expect(comparison.regressions.length).toBeGreaterThan(0);
    expect(comparison.breached.length).toBe(0);

    const md = renderIterationMarkdown(comparison, { iterations: [current] }, MARKER_OPTIONS);
    expect(md).toContain(regressionMark(MARKER_OPTIONS));
    expect(md).toContain('本轮有');
    expect(md).toContain('指标回退');
  });

  it('没有上一版时不标回退（没有可比对象，不硬凑）', () => {
    const comparison = compareVersions(null, makeVersion({ product: makeSnapshot({ precision: 0.5 }) }));
    expect(comparison.regressions.length).toBe(0);
    expect(comparison.breached.length).toBe(1);
  });
});

describe('判定内核回归 · 落盘产物', () => {
  it('reports/gold-matrix.md 含「迭代记录」与「修复清单」两节', () => {
    expect(existsSync(REPORT_MD)).toBe(true);
    const md = readFileSync(REPORT_MD, 'utf-8');
    expect(md).toContain('迭代记录');
    expect(md).toContain('修复清单');
    expect(md).toContain('本轮 vs 上一轮');
    expect(md).toContain('指标回退保护');
  });

  it('reports/gold-matrix.json 含回归段（上一版 / 门槛检查 / 修复清单）', () => {
    expect(existsSync(REPORT_JSON)).toBe(true);
    const json = JSON.parse(readFileSync(REPORT_JSON, 'utf-8')) as {
      regression: {
        current: { version: string };
        threshold_checks: { metric: string; breached: boolean }[];
        breached: unknown[];
        fix_lists: { arm: string; items: unknown[] }[];
      };
    };
    expect(json.regression.current.version.length).toBeGreaterThan(0);
    expect(json.regression.threshold_checks.length).toBe(3);
    expect(json.regression.breached.length).toBe(0);
    expect(json.regression.fix_lists.length).toBe(2);
  });

  it('reports/gold-matrix.history.json 是可续的版本台账', () => {
    expect(existsSync(REPORT_HISTORY)).toBe(true);
    const ledger = JSON.parse(readFileSync(REPORT_HISTORY, 'utf-8')) as IterationLedger;
    expect(Array.isArray(ledger.iterations)).toBe(true);
    expect(ledger.iterations.length).toBeGreaterThan(0);
    for (const item of ledger.iterations) {
      expect(item.version.length).toBeGreaterThan(0);
      expect(typeof item.product.precision).toBe('number');
      expect(typeof item.product.recall).toBe('number');
    }
  });

  it('落盘的产品臂指标与现场重跑一致（产物没跑偏）', () => {
    const json = JSON.parse(readFileSync(REPORT_JSON, 'utf-8')) as {
      product: ArmMatrix;
    };
    expect(json.product.precision).toBeCloseTo(product.precision, 10);
    expect(json.product.recall).toBeCloseTo(product.recall, 10);
  });
});

describe('判定内核回归 · 纪律', () => {
  it('指标快照只取指标，不含逐条结果（台账要轻）', () => {
    const snapshot = snapshotArm(product);
    expect(Object.keys(snapshot).sort()).toEqual(
      [
        'abstain_rate',
        'f1',
        'fn',
        'fp',
        'label_agreement',
        'orphan_misjudged_as_attached',
        'precision',
        'recall',
        'tn',
        'tp',
        'total',
      ].sort(),
    );
  });

  it('回归闭环只拿金标准当考卷，压力语料明确排除（报告里写明了这条边界）', () => {
    const md = readFileSync(REPORT_MD, 'utf-8');
    expect(md).toContain('tests/gold/');
    expect(md).toContain('不参与判定');
    // 报告必须**点名**压力语料并声明它不参与判定，而不是压根不提
    expect(md).toContain('tests/stress/');
    // 考卷来源在 JSON 里也写死
    const json = JSON.parse(readFileSync(REPORT_JSON, 'utf-8')) as {
      fixture: { dir: string };
    };
    expect(json.fixture.dir).toBe('tests/gold/');
  });

  it('合成矩阵也能被正确归因（不依赖金标准才有意义）', () => {
    const matrix = makeMatrix({
      cases: [
        makeCase({
          case_id: 'X-001',
          expected_verdict: 'orphan',
          predicted_verdict: 'settled',
          predicted_business_key: 'JS20261209000001',
          attachment_correct: false,
          false_attach: true,
          rules: ['R1', 'R7'],
          missing_fields: ['唯一业务单号'],
          fix: '收紧单号形状校验（R14）',
          culprit: '抽键过宽',
        }),
        makeCase({
          case_id: 'X-002',
          expected_verdict: 'settled',
          expected_business_key: 'JS20261209000002',
          predicted_verdict: 'reject',
          attachment_correct: false,
          false_miss: true,
          rules: ['R1'],
          missing_fields: ['请求流水号'],
          fix: '日志必须带 serial=（R1）',
          culprit: '缺请求流水号',
        }),
      ],
    });
    const items = buildFixList(matrix);
    expect(items.length).toBe(2);
    expect(items[0]?.primary_rule).toBe('R1');
    expect(items[0]?.affected_metrics).toContain('precision');
    expect(items[1]?.affected_metrics).toContain('recall');
  });
});
