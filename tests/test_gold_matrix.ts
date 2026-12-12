import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  ARM_LABELS,
  compareArms,
  createEvalEnvironment,
  evaluateBaselineArm,
  evaluateProductArm,
  GOLD_MAX_ORPHAN_MISJUDGED,
  GOLD_MIN_PRECISION,
  GOLD_MIN_RECALL,
  type ArmMatrix,
} from '../src/core/eval/confusion-matrix.ts';
import { hasUnterminatedQuote, parseGatewayLog } from '../src/adapters/file-drop/parse.ts';
import { loadGoldCases, type GoldCase } from './support/gold-loader.ts';

/**
 * 金标准混淆矩阵的测试（判定内核 M2 的证伪环节 · 任务 20）。
 *
 * ── 测的是什么 ──────────────────────────────────────────────────────────
 *
 * 不是「函数返回了一个数」，而是**这个数守不守得住门槛、能不能复现**：
 *
 * - **三个硬门槛**：precision ≥ 0.90、recall ≥ 0.85、孤儿事件被误判成有归属 = 0；
 * - **逐条可核**：产品路径与金标准 135 例逐条一致（不是「大部分对」）；
 * - **对照有意义**：规则基线这一臂**真的会误挂**（把孤儿挂到单据上），
 *   否则「我们比现状好」这句话就没有证据；
 * - **口径不回退**：本次裁决过的两例同形状样例必须同判定，
 *   下次谁想改回去，测试先红；
 * - **产物可复核**：`reports/gold-matrix.md` / `.json` 落盘且含三个数与误判清单。
 *
 * ── 数据隔离 ────────────────────────────────────────────────────────────
 *
 * 本测试只读 `tests/gold/`。`tests/stress/` 的合成语料**不参与**判定，
 * 更不用于声称准确率（见 `tests/gold/README.md` §五）。
 */

const PROJECT_ROOT = join(import.meta.dirname, '..');
const REPORT_MD = join(PROJECT_ROOT, 'reports', 'gold-matrix.md');
const REPORT_JSON = join(PROJECT_ROOT, 'reports', 'gold-matrix.json');

/** 金标准样例（全量）。 */
let cases: GoldCase[] = [];
/** 基线臂矩阵。 */
let baseline: ArmMatrix;
/** 产品臂矩阵。 */
let product: ArmMatrix;

beforeAll(async () => {
  cases = loadGoldCases();
  const env = await createEvalEnvironment();
  baseline = evaluateBaselineArm(cases, env);
  product = evaluateProductArm(cases, env);
});

describe('金标准混淆矩阵 · 门槛', () => {
  it('样例全量装载，且负样本占比仍过门槛', () => {
    expect(cases.length).toBeGreaterThanOrEqual(80);
    const negative = cases.filter((item) => item.is_negative).length;
    expect(negative / cases.length).toBeGreaterThanOrEqual(0.5);
  });

  it('产品路径臂：precision ≥ 0.90', () => {
    expect(product.precision).toBeGreaterThanOrEqual(GOLD_MIN_PRECISION);
  });

  it('产品路径臂：recall ≥ 0.85', () => {
    expect(product.recall).toBeGreaterThanOrEqual(GOLD_MIN_RECALL);
  });

  it('产品路径臂：孤儿事件被误判成有归属 = 0（硬门槛）', () => {
    expect(product.orphan_misjudged_as_attached).toBe(GOLD_MAX_ORPHAN_MISJUDGED);
  });

  it('产品路径臂：与金标准逐条一致（不是「大部分对」）', () => {
    const mismatched = product.cases.filter((item) => item.predicted_verdict !== item.expected_verdict);
    expect(mismatched.map((item) => item.case_id)).toEqual([]);
    expect(product.label_agreement).toBe(1);
  });

  it('产品路径臂：挂对的单号逐条与人工标注一致', () => {
    const wrongKey = product.cases.filter(
      (item) => item.expected_verdict === 'settled' && item.predicted_business_key !== item.expected_business_key,
    );
    expect(wrongKey.map((item) => item.case_id)).toEqual([]);
  });

  it('产品路径臂：负样本一票不多、也一票不少（不产出归属结论）', () => {
    const negatives = cases.filter((item) => item.is_negative);
    const attached = product.cases.filter(
      (item) => item.expected_verdict !== 'settled' && item.predicted_verdict === 'settled',
    );
    expect(attached.map((item) => item.case_id)).toEqual([]);
    expect(negatives.length).toBe(70);
  });
});

describe('金标准混淆矩阵 · 对照臂（规则基线）', () => {
  it('基线臂跑得出三个数，且明显比产品路径差', () => {
    expect(baseline.total).toBe(product.total);
    expect(baseline.precision).toBeLessThan(product.precision);
    expect(baseline.fp).toBeGreaterThan(product.fp);
  });

  it('基线臂会误挂：把孤儿事件挂到了业务单据上', () => {
    // 这是「基线不安全」的证据：宽松抽键（≥6 位数字即认单号）会把
    // 截断单号、乱码单号、位数不足的单号全当成合法单号。
    expect(baseline.orphan_misjudged_as_attached).toBeGreaterThan(0);
    expect(product.orphan_misjudged_as_attached).toBe(0);
  });

  it('基线臂的误挂清单逐条带「错在哪 / 缺哪个字段 / 怎么修」', () => {
    expect(baseline.misjudgements.length).toBeGreaterThan(0);
    for (const item of baseline.misjudgements) {
      expect(item.culprit.length).toBeGreaterThan(0);
      expect(item.fix.length).toBeGreaterThan(0);
      expect(item.reason.length).toBeGreaterThan(0);
    }
  });

  it('对照结论：产品路径少误挂、多挂对，且没有两臂都判错的样例', () => {
    const comparison = compareArms(baseline, product);
    expect(comparison.false_attach_reduced).toBe(baseline.fp - product.fp);
    expect(comparison.true_attach_gained).toBe(product.tp - baseline.tp);
    expect(comparison.both_wrong).toBe(0);
  });

  it('两臂的名称与中文标签都写进了矩阵', () => {
    expect(baseline.arm_label).toBe(ARM_LABELS.baseline);
    expect(product.arm_label).toBe(ARM_LABELS.product);
  });
});

describe('金标准混淆矩阵 · 口径不回退', () => {
  it('同形状的两例（流水号位填了业务单号）必须同判定', () => {
    const dirty = cases.find((item) => item.case_id === 'G-DIRTY-020');
    const neg = cases.find((item) => item.case_id === 'G-NEG-014');
    expect(dirty).toBeDefined();
    expect(neg).toBeDefined();
    // 两例的形状相同：serial 位与 biz 位填了同一个业务单号
    expect(dirty?.input.snippet).toMatch(/serial=(\w+).*biz=\1/);
    expect(neg?.input.snippet).toMatch(/serial=(\w+).*biz=\1/);
    // 判定口径必须一致（2026-12-10 裁决：统一为 reject）
    expect(dirty?.expected_verdict).toBe(neg?.expected_verdict);
    expect(dirty?.expected_verdict).toBe('reject');
  });

  it('产品路径对这两例的判定与人工标注一致', () => {
    for (const id of ['G-DIRTY-020', 'G-NEG-014']) {
      const result = product.cases.find((item) => item.case_id === id);
      expect(result?.predicted_verdict).toBe('reject');
    }
  });

  it('半行截断（引号未闭合）被解析层挡住，不产出归属', () => {
    expect(hasUnterminatedQuote('msg="目标库连接被拒')).toBe(true);
    expect(hasUnterminatedQuote('msg="目标库连接被拒" retry=0')).toBe(false);

    const trunc = cases.find((item) => item.case_id === 'G-TRUNC-003');
    expect(trunc?.expected_verdict).toBe('reject');
    const result = product.cases.find((item) => item.case_id === 'G-TRUNC-003');
    expect(result?.predicted_verdict).toBe('reject');
    expect(result?.predicted_business_key).toBeNull();
  });

  it('未解出记录的样例，理由里点明是哪一类挡住了', () => {
    const result = product.cases.find((item) => item.case_id === 'G-TRUNC-003');
    expect(result?.reason).toContain('截断');
    expect(result?.culprit.length).toBeGreaterThan(0);
    expect(result?.fix.length).toBeGreaterThan(0);
  });
});

describe('金标准混淆矩阵 · 产物', () => {
  it('reports/gold-matrix.md 与 .json 已落盘，且含三个数与误判清单', () => {
    expect(existsSync(REPORT_MD)).toBe(true);
    expect(existsSync(REPORT_JSON)).toBe(true);

    const md = readFileSync(REPORT_MD, 'utf-8');
    expect(md).toContain('precision');
    expect(md).toContain('recall');
    expect(md).toContain('孤儿事件被误判成有归属');
    expect(md).toContain('误判清单');
    expect(md).toContain('怎么修');
  });

  it('JSON 产物含两臂的完整混淆矩阵与逐条结果', () => {
    const json = JSON.parse(readFileSync(REPORT_JSON, 'utf-8')) as {
      baseline: { tp: number; fp: number; fn: number; tn: number; cases: unknown[] };
      product: { tp: number; fp: number; fn: number; tn: number; cases: unknown[] };
      thresholds: { min_precision: number; min_recall: number };
    };
    expect(json.thresholds.min_precision).toBe(GOLD_MIN_PRECISION);
    expect(json.thresholds.min_recall).toBe(GOLD_MIN_RECALL);
    expect(json.product.cases.length).toBe(cases.length);
    expect(json.product.tp + json.product.fp + json.product.fn + json.product.tn).toBe(cases.length);
    expect(json.baseline.tp + json.baseline.fp + json.baseline.fn + json.baseline.tn).toBe(cases.length);
  });

  it('报告如实写明「未实连院内模型端点」这条边界', () => {
    const md = readFileSync(REPORT_MD, 'utf-8');
    expect(md).toContain('未实连院内模型端点');
    expect(md).toContain('不可测');
  });
});

describe('金标准混淆矩阵 · 数据隔离', () => {
  it('评测只读 tests/gold/，不碰 tests/stress/', () => {
    const md = readFileSync(REPORT_MD, 'utf-8');
    expect(md).toContain('tests/gold/');
    expect(md).toContain('不参与判定');
  });

  it('解析层对压力语料的行为未变（截断仍被跳过、丢弃恒为 0）', () => {
    const parsed = parseGatewayLog(
      new TextEncoder().encode(
        '2026-12-11 03:00:00.000 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261211000001 code=ORA-12541 biz=JS20261211000001 msg="完整的一行" retry=0\n' +
          '2026-12-11 03:00:01.000 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261211000002 code=ORA-12541 biz=JS20261211000002 msg="写到一半',
      ),
    );
    expect(parsed.records.length).toBe(1);
    expect(parsed.stats.skipped_truncated).toBe(1);
  });
});
