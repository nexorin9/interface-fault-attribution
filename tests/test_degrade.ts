import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  assertSubmittable,
  checkDegradeGate,
  countRealDiffs,
  DEGRADE_GATE_CODES,
  DEGRADE_REASONS,
  DEGRADE_STATES,
  degradeEvent,
  degradeEvents,
  DegradeBlockedError,
  DEGRADE_REASON_LABELS,
  DIFF_KINDS,
  extractGatewayFields,
  MANUAL_REVIEW_LABEL,
  mapGatewayDeliveryState,
  reconcileFields,
  resolveReconciliationSpec,
  toRuntimeMetricRows,
  type DegradeInput,
  type GatewaySideFields,
  type HisSideFields,
} from '../src/core/rules/degrade.ts';
import { REVIEW_KINDS } from '../src/core/attribution/manual-review.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import type { FailureEvent } from '../src/core/types.ts';

/**
 * 降级规则对账（归属索引引擎⑨ · 任务 14）的边界用例。
 *
 * 覆盖四条纪律：
 * ① 字段一致 ⇒ 无差异；字段不一致 ⇒ 产出差异清单；
 * ② 降级结论一律「待人工判读」，**不产出可执行动作**；
 * ③ 降级态事件**禁止**进入提交路径（服务端二次拦截）；
 * ④ 降级事件进「待人工」清单并计数，降级比例写进运行指标。
 */

const NOW = '2026-12-10T09:00:00.000Z';
const KEY = 'JS20261209000042';
const LOCATOR = 'tests/samples/gateway/gateway-2026-12-09.log:2';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 开一个临时台账。 */
async function openTempLedger(): Promise<Ledger> {
  const dir = mkdtempSync(join(tmpdir(), 'ifa-degrade-'));
  tempDirs.push(dir);
  const { driver, driverName } = await openLedger(join(dir, 'attribution.sqlite'));
  return new Ledger(driver, driverName);
}

/** 一条真实形态的网关失败事件。 */
function makeEvent(overrides: Partial<FailureEvent> = {}): FailureEvent {
  return {
    event_fp: '0b8d322e0fa8fe17',
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261209001173',
    error_code: 'ORA-12541',
    occurred_at: '2026-12-09T22:14:07.331+08:00',
    business_keys: [KEY],
    evidence_refs: [
      {
        source: 'gateway-log',
        locator: LOCATOR,
        snippet:
          '2026-12-09 22:14:07.331 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD ' +
          'serial=REQ20261209001173 code=ORA-12541 biz=JS20261209000042 ' +
          'msg="结算清单上传失败：目标库连接被拒绝" retry=0',
        encoding: 'utf-8',
      },
    ],
    ...overrides,
  };
}

/** 两侧字段：单号、接口编码、状态档全部一致。 */
const SIDES_MATCH: { gateway: GatewaySideFields; his: HisSideFields } = {
  gateway: {
    business_key: KEY,
    interface_code: 'IF_SETTLE_UPLOAD',
    status: '结算清单上传失败：目标库连接被拒绝',
  },
  his: {
    business_key: KEY,
    interface_code: 'IF_SETTLE_UPLOAD',
    status: '待提交',
    dept: '医保结算科',
    amount: 183642.55,
  },
};

/** 两侧字段：状态档对不上（网关说失败，HIS 还在处理中）。 */
const SIDES_MISMATCH: { gateway: GatewaySideFields; his: HisSideFields } = {
  gateway: {
    business_key: 'JY20261209000317',
    interface_code: 'IF_LIS_RESULT_CALLBACK',
    status: '检验结果回传失败：上游服务返回网关错误',
  },
  his: {
    business_key: 'JY20261209000317',
    interface_code: 'IF_LIS_RESULT_CALLBACK',
    status: '处理中',
  },
};

/** 一条降级输入。 */
function makeInput(overrides: Partial<DegradeInput> = {}): DegradeInput {
  return {
    event: makeEvent(),
    business_key: KEY,
    route_verdict: 'settled',
    gateway: SIDES_MATCH.gateway,
    his: SIDES_MATCH.his,
    degrade_reason: DEGRADE_REASONS.MODEL_TIMEOUT,
    degrade_detail: '模型调用超时',
    owner_role: '值班岗',
    due_at: '2026-12-10T09:15:00.000Z',
    now: NOW,
    ...overrides,
  };
}

describe('降级规则对账 · 对账口径与差异清单', () => {
  it('错误码字典：语义码命中对应口径，字典外走兜底口径', () => {
    const unreachable = resolveReconciliationSpec('ORA-12541');
    expect(unreachable.semantic_code).toBe('DB-UNREACHABLE');
    expect(unreachable.spec.fields.map((field) => field.name)).toEqual([
      'business_key',
      'interface_code',
      'status',
    ]);

    const invalidNumber = resolveReconciliationSpec('ORA-01722');
    expect(invalidNumber.semantic_code).toBe('DB-INVALID-NUMBER');
    expect(invalidNumber.spec.fields.map((field) => field.name)).toContain('amount');

    const unknown = resolveReconciliationSpec('WAT-99999');
    expect(unknown.spec.code).toBe('DEFAULT');
    expect(unknown.spec.fields.length).toBe(5);
  });

  it('字段一致 ⇒ 无差异', () => {
    const { spec } = resolveReconciliationSpec('ORA-12541');
    const diffs = reconcileFields(SIDES_MATCH.gateway, SIDES_MATCH.his, spec);
    expect(diffs).toHaveLength(3);
    expect(diffs.every((diff) => diff.kind === DIFF_KINDS.EQUAL)).toBe(true);
    expect(countRealDiffs(diffs)).toBe(0);
  });

  it('字段不一致 ⇒ 产出差异清单并指名是哪个字段', () => {
    const { spec } = resolveReconciliationSpec('HTTP-502');
    const diffs = reconcileFields(SIDES_MISMATCH.gateway, SIDES_MISMATCH.his, spec);
    const mismatch = diffs.filter((diff) => diff.kind === DIFF_KINDS.MISMATCH);
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]?.field).toBe('status');
    expect(mismatch[0]?.message).toContain('不一致');
    expect(countRealDiffs(diffs)).toBe(1);
  });

  it('网关侧缺字段 ⇒ 记 missing_gateway，不当成「两侧一致」', () => {
    const { spec } = resolveReconciliationSpec('ORA-01722');
    const diffs = reconcileFields(
      { business_key: KEY, interface_code: 'IF_SETTLE_UPLOAD', status: '上传失败' },
      SIDES_MATCH.his,
      spec,
    );
    const missing = diffs.filter((diff) => diff.kind === DIFF_KINDS.MISSING_GATEWAY);
    expect(missing).toHaveLength(1);
    expect(missing[0]?.field).toBe('amount');
    expect(countRealDiffs(diffs)).toBe(1);
  });

  it('HIS 侧缺字段 ⇒ 记 missing_his（查不成不等于查不到）', () => {
    const { spec } = resolveReconciliationSpec('ORA-12541');
    const diffs = reconcileFields(SIDES_MATCH.gateway, {}, spec);
    expect(diffs.filter((diff) => diff.kind === DIFF_KINDS.MISSING_HIS)).toHaveLength(3);
    expect(countRealDiffs(diffs)).toBe(3);
  });

  it('两侧都缺字段 ⇒ 记 missing_both 且不算真差异', () => {
    const { spec } = resolveReconciliationSpec('ORA-12541');
    const diffs = reconcileFields({}, {}, spec);
    expect(diffs.every((diff) => diff.kind === DIFF_KINDS.MISSING_BOTH)).toBe(true);
    expect(countRealDiffs(diffs)).toBe(0);
  });

  it('金额按数值比（容差内算一致，超容差算不一致）', () => {
    const { spec } = resolveReconciliationSpec('ORA-01722');
    const near = reconcileFields(
      { business_key: KEY, amount: '183642.55', status: '上传失败' },
      { business_key: KEY, amount: 183642.55, status: '待提交' },
      spec,
    );
    expect(near.filter((diff) => diff.kind === DIFF_KINDS.MISMATCH)).toHaveLength(0);

    const far = reconcileFields(
      { business_key: KEY, amount: '183642.55', status: '上传失败' },
      { business_key: KEY, amount: 183699.99, status: '待提交' },
      spec,
    );
    const mismatch = far.filter((diff) => diff.kind === DIFF_KINDS.MISMATCH);
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]?.field).toBe('amount');
  });

  it('状态比较走投递状态档：网关「失败」与 HIS「待提交」同属尚未落地', () => {
    expect(mapGatewayDeliveryState('结算清单上传失败')).toBe('not_landed');
    expect(mapGatewayDeliveryState('投递成功')).toBe('landed');
    expect(mapGatewayDeliveryState('重试中')).toBe('in_flight');
    expect(mapGatewayDeliveryState('已退费')).toBe('terminal');
    expect(mapGatewayDeliveryState('')).toBe('unknown');
  });

  it('网关日志字段抽取：只取确定事实，自由文本兜底成状态', () => {
    const fields = extractGatewayFields(
      '2026-12-09 22:18:12.330 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD ' +
        'serial=REQ20261209001255 code=ORA-00942 biz=JS20261209000077 ' +
        'msg="上传结算清单失败：目标表缺失" retry=0',
    );
    expect(fields.business_key).toBe('JS20261209000077');
    expect(fields.interface_code).toBe('IF_SETTLE_UPLOAD');
    expect(fields.status).toBe('上传结算清单失败：目标表缺失');
  });
});

describe('降级规则对账 · 降级结论的纪律', () => {
  it('降级结论一律「待人工判读」，且不产出任何可执行动作', () => {
    const conclusion = degradeEvent(makeInput());
    expect(conclusion.requires_manual_review).toBe(true);
    expect(conclusion.manual_review_label).toBe(MANUAL_REVIEW_LABEL);
    expect(conclusion.verdict).toBe('queued');
    expect(conclusion.verdict).not.toBe('needs_resend');
    expect(conclusion.resend_allowed).toBe(false);
  });

  it('字段一致也不下结论：仍标待人工判读（模型不可达就是不可达）', () => {
    const conclusion = degradeEvent(makeInput());
    expect(conclusion.has_diff).toBe(false);
    expect(conclusion.diff_count).toBe(0);
    expect(conclusion.reason).toContain(MANUAL_REVIEW_LABEL);
    expect(conclusion.reason).toContain('字段均一致');
  });

  it('字段不一致 ⇒ 差异清单进结论，且建议动作指向人工核对', () => {
    const conclusion = degradeEvent(
      makeInput({
        event: makeEvent({
          interface_code: 'IF_LIS_RESULT_CALLBACK',
          error_code: 'HTTP-502',
          business_keys: ['JY20261209000317'],
        }),
        business_key: 'JY20261209000317',
        gateway: SIDES_MISMATCH.gateway,
        his: SIDES_MISMATCH.his,
      }),
    );
    expect(conclusion.has_diff).toBe(true);
    expect(conclusion.diff_count).toBe(1);
    expect(conclusion.diffs.some((diff) => diff.field === 'status')).toBe(true);
    expect(conclusion.suggested_action).toContain('转人工判读');
  });

  it('依据行挂得上原始日志行与视图行', () => {
    const conclusion = degradeEvent(makeInput());
    expect(conclusion.basis).toContain(LOCATOR);
    expect(conclusion.basis.some((item) => item.startsWith('v_biz_order:'))).toBe(true);
  });

  it('责任岗位与时限随结论走（R4 落责任链）', () => {
    const conclusion = degradeEvent(makeInput());
    expect(conclusion.owner_role).toBe('值班岗');
    expect(conclusion.due_at).toBe('2026-12-10T09:15:00.000Z');
  });

  it('降级原因标签齐全（模型不可达的几种说法都有）', () => {
    for (const reason of Object.values(DEGRADE_REASONS)) {
      expect(DEGRADE_REASON_LABELS[reason]).toBeTruthy();
    }
  });
});

describe('降级规则对账 · 降级闸门（提交拦截）', () => {
  it('降级态事件被闸门拦住，并给出可显示的原因', () => {
    const outcome = checkDegradeGate({
      event_fp: '0b8d322e0fa8fe17',
      degrade_state: DEGRADE_STATES.DEGRADED,
      degrade_reason: DEGRADE_REASONS.MODEL_TIMEOUT,
    });
    expect(outcome.blocked).toBe(true);
    expect(outcome.code).toBe(DEGRADE_GATE_CODES.DEGRADED_EVENT);
    expect(outcome.message).toContain('人工判读');
  });

  it('服务端二次拦截：降级态直接抛错，不写回', () => {
    expect(() =>
      assertSubmittable({
        event_fp: '0b8d322e0fa8fe17',
        degrade_state: DEGRADE_STATES.DEGRADED,
        degrade_reason: DEGRADE_REASONS.MODEL_SERVER_ERROR,
      }),
    ).toThrow(DegradeBlockedError);
  });

  it('非降级态放行；人工结案后放行', () => {
    expect(
      checkDegradeGate({ event_fp: 'x', degrade_state: DEGRADE_STATES.NONE }).blocked,
    ).toBe(false);
    expect(
      checkDegradeGate({ event_fp: 'x', degrade_state: DEGRADE_STATES.RESOLVED }).blocked,
    ).toBe(false);
    expect(() =>
      assertSubmittable({ event_fp: 'x', degrade_state: DEGRADE_STATES.RESOLVED }),
    ).not.toThrow();
  });
});

describe('降级规则对账 · 待人工清单、计数与运行指标', () => {
  it('降级事件进「待人工」清单，且标为降级类', () => {
    const batch = degradeEvents([makeInput()]);
    expect(batch.manual_review).toHaveLength(1);
    const item = batch.manual_review[0];
    expect(item?.review_kind).toBe(REVIEW_KINDS.DEGRADE);
    expect(item?.reason_code).toBe(DEGRADE_REASONS.MODEL_TIMEOUT);
    expect(item?.diff_count).toBe(0);
    expect(item?.candidate_keys).toEqual([KEY]);
  });

  it('计数区分有差异与无差异', () => {
    const batch = degradeEvents([
      makeInput(),
      makeInput({
        event: makeEvent({
          interface_code: 'IF_LIS_RESULT_CALLBACK',
          error_code: 'HTTP-502',
          business_keys: ['JY20261209000317'],
        }),
        business_key: 'JY20261209000317',
        gateway: SIDES_MISMATCH.gateway,
        his: SIDES_MISMATCH.his,
      }),
    ]);
    expect(batch.counters.total).toBe(2);
    expect(batch.counters.degraded).toBe(2);
    expect(batch.counters.with_diff).toBe(1);
    expect(batch.counters.without_diff).toBe(1);
    expect(batch.counters.by_reason[DEGRADE_REASONS.MODEL_TIMEOUT]).toBe(2);
  });

  it('降级比例写进运行指标', () => {
    const batch = degradeEvents([
      makeInput(),
      makeInput({ degrade_reason: DEGRADE_REASONS.MODEL_UNREACHABLE }),
    ]);
    const rows = toRuntimeMetricRows(batch.metrics, NOW);
    const ratio = rows.find((row) => row.metric_key === 'degrade_ratio');
    expect(ratio?.metric_value).toBe(1);
    expect(ratio?.source).toBe('model-gateway');

    const counts = rows.filter((row) => row.metric_key === 'degrade_count');
    expect(counts).toHaveLength(2);
    expect(counts.map((row) => row.source).sort()).toEqual([
      'MODEL_TIMEOUT',
      'MODEL_UNREACHABLE',
    ]);
  });

  it('一条事件降级不影响其余事件（warn-and-continue）', () => {
    const batch = degradeEvents([
      makeInput({ degrade_reason: DEGRADE_REASONS.MODEL_AUTH_INVALID }),
      makeInput({
        event: makeEvent({ event_fp: 'd3e045da07c87f0c', interface_code: 'IF_LIS_RESULT_CALLBACK' }),
        degrade_reason: DEGRADE_REASONS.MODEL_TIMEOUT,
      }),
    ]);
    expect(batch.conclusions).toHaveLength(2);
    expect(batch.conclusions[0]?.degrade_reason).toBe(DEGRADE_REASONS.MODEL_AUTH_INVALID);
    expect(batch.conclusions[1]?.degrade_reason).toBe(DEGRADE_REASONS.MODEL_TIMEOUT);
  });

  it('空批次不炸（比例记 0）', () => {
    const batch = degradeEvents([]);
    expect(batch.counters.total).toBe(0);
    expect(batch.metrics.degrade_ratio).toBe(0);
  });
});

describe('降级规则对账 · 台账落库与降级闸门读台账', () => {
  it('降级记录落库后可反查，状态为 degraded ⇒ 闸门拦截', async () => {
    const ledger = await openTempLedger();
    const conclusion = degradeEvent(makeInput());
    ledger.writeDegradation({
      event_fp: conclusion.event_fp,
      interface_code: conclusion.interface_code,
      business_key: conclusion.business_key,
      degrade_reason: conclusion.degrade_reason,
      matched_code: conclusion.matched_code,
      matched_fields: JSON.stringify(conclusion.matched_fields),
      diff_count: conclusion.diff_count,
      diffs: JSON.stringify(conclusion.diffs),
      conclusion: conclusion.reason,
      basis: JSON.stringify(conclusion.basis),
      created_at: NOW,
      updated_at: NOW,
    });

    expect(ledger.countDegradations()).toBe(1);
    expect(ledger.countDegradations('degraded')).toBe(1);
    expect(ledger.isDegraded(conclusion.event_fp)).toBe(true);

    const row = ledger.getDegradation(conclusion.event_fp);
    expect(row?.degrade_reason).toBe(DEGRADE_REASONS.MODEL_TIMEOUT);
    expect(row?.matched_code).toBe('DB-UNREACHABLE');
    expect(JSON.parse(row?.diffs ?? '[]')).toHaveLength(3);

    // 闸门读台账：降级态 ⇒ 拦在提交路径之外。
    const outcome = checkDegradeGate({
      event_fp: conclusion.event_fp,
      degrade_state: ledger.isDegraded(conclusion.event_fp) ? DEGRADE_STATES.DEGRADED : DEGRADE_STATES.NONE,
      degrade_reason: conclusion.degrade_reason,
    });
    expect(outcome.blocked).toBe(true);

    ledger.close();
  });

  it('人工判读结案后闸门放行，但降级痕迹仍在', async () => {
    const ledger = await openTempLedger();
    const conclusion = degradeEvent(makeInput());
    ledger.writeDegradation({
      event_fp: conclusion.event_fp,
      interface_code: conclusion.interface_code,
      business_key: conclusion.business_key,
      degrade_reason: conclusion.degrade_reason,
      matched_code: conclusion.matched_code,
      matched_fields: JSON.stringify(conclusion.matched_fields),
      diff_count: conclusion.diff_count,
      diffs: JSON.stringify(conclusion.diffs),
      conclusion: conclusion.reason,
      basis: JSON.stringify(conclusion.basis),
      created_at: NOW,
      updated_at: NOW,
    });

    ledger.resolveDegradation(conclusion.event_fp, '值班工程师张三', '2026-12-10T09:20:00.000Z');
    expect(ledger.isDegraded(conclusion.event_fp)).toBe(false);
    expect(ledger.countDegradations()).toBe(1);
    expect(ledger.getDegradation(conclusion.event_fp)?.resolved_by).toBe('值班工程师张三');

    ledger.close();
  });

  it('运行指标落台账后可按指标键读回降级比例', async () => {
    const ledger = await openTempLedger();
    const batch = degradeEvents([makeInput()]);
    for (const metric of toRuntimeMetricRows(batch.metrics, NOW)) {
      ledger.writeRuntimeMetric(metric);
    }
    const ratio = ledger.listRuntimeMetrics().find((row) => row.metric_key === 'degrade_ratio');
    expect(ratio?.metric_value).toBe(1);
    expect(ratio?.source).toBe('model-gateway');
    ledger.close();
  });
});
