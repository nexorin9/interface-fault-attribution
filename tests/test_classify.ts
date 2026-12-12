import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  classifyEvent,
  DELIVERY_STATES,
  evaluateResendGates,
  FAILURE_STAGES,
  guessFailureStage,
  mapOrderStatus,
  RESEND_GATE_NAMES,
  resolveClassifyConfig,
  resolveDeliveryState,
  resolveOwnerRole,
  type ClassifyInput,
  type OrderStateInput,
} from '../src/core/attribution/classify.ts';
import {
  checkHardGates,
  checkRule,
  formatBasis,
  HARD_RULE_BASIS,
  HARD_RULE_IDS,
  isResponsibleRole,
  parseLocator,
  RESPONSIBLE_ROLES,
  type ConclusionDraft,
} from '../src/core/rules/gates.ts';
import type { FailureEvent } from '../src/core/types.ts';

/**
 * 影响面分类三闸 + 硬规则守门 R1–R4（归属索引引擎⑧ · 任务 13）的边界用例。
 *
 * 测试替身只出现在本文件（测试数据层）：产品代码里的分类与守门
 * 不依赖任何替身，HIS 只读视图的真实适配器在 `src/adapters/sql-view/`。
 */

const NOW = '2026-12-10T09:00:00.000Z';
const DUE = '2026-12-10T09:30:00.000Z';
const KEY = 'JS20261209000042';
const LOCATOR = 'tests/samples/gateway/gateway-2026-12-09.log:2';

/** 一条真实形态的网关失败事件。 */
function makeEvent(overrides: Partial<FailureEvent> = {}): FailureEvent {
  return {
    event_fp: '0b8d322e0fa8fe17',
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261209000042',
    error_code: 'ORA-12541',
    occurred_at: '2026-12-09T22:18:12.330+08:00',
    business_keys: [KEY],
    evidence_refs: [
      {
        source: 'gateway-log',
        locator: LOCATOR,
        snippet:
          '2026-12-09 22:18:12.330 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD ' +
          'serial=REQ20261209000042 code=ORA-12541 biz=JS20261209000042 msg="目标库连接失败"',
        encoding: 'utf-8',
      },
    ],
    ...overrides,
  };
}

/** 一份齐备的结论单草稿。 */
function makeConclusion(overrides: Partial<ConclusionDraft> = {}): ConclusionDraft {
  return {
    failed_step: FAILURE_STAGES.CONNECT,
    affected_business_keys: [KEY],
    suggested_action: '派单修复',
    owner_role: RESPONSIBLE_ROLES.INTEGRATION,
    due_at: DUE,
    ...overrides,
  };
}

/** 一个基准分类输入：归属成立、单据待提交、三闸全过。 */
function makeInput(overrides: Partial<ClassifyInput> = {}): ClassifyInput {
  return {
    event: makeEvent(),
    route_verdict: 'settled',
    business_key: KEY,
    order_state: { kind: 'found', status: '待提交' },
    resend_token: 'RS20261210000001',
    draft_version: 'v1',
    current_version: 'v1',
    conclusion: makeConclusion(),
    interface_owner: '信息科接口集成岗',
    now: NOW,
    ...overrides,
  };
}

describe('硬规则守门 R1–R4 · 依据可溯源', () => {
  it('四条硬规则的依据五要素齐全（文件 / 文号 / 条款 / 原文 / 算子）', () => {
    for (const rule of HARD_RULE_IDS) {
      const basis = HARD_RULE_BASIS[rule];
      expect(basis.rule).toBe(rule);
      expect(basis.source_file).toMatch(/^domain\/corpus\/.+\.(html|txt|pdf|doc)$/);
      expect(basis.doc_number.length).toBeGreaterThan(3);
      expect(basis.clause.length).toBeGreaterThan(1);
      expect(basis.quote.length).toBeGreaterThanOrEqual(20);
      expect(basis.operator.length).toBeGreaterThan(10);
      expect(formatBasis(basis)).toContain(basis.doc_number);
    }
  });

  it('每条硬规则的文号都带正式文号格式（令第 N 号 / 发〔YYYY〕N 号）', () => {
    for (const rule of HARD_RULE_IDS) {
      const number = HARD_RULE_BASIS[rule].doc_number;
      expect(number).toMatch(/令第\s*\d+\s*号|发〔\d{4}〕\d+\s*号/);
    }
  });

  it('代码里的依据与 spec.md §5.1 逐条对得上（文件 / 文号 / 条款）', () => {
    const specPath = fileURLToPath(new URL('../../spec.md', import.meta.url));
    if (!existsSync(specPath)) return; // 发布包里没有 spec.md，跳过这条溯源断言
    const spec = readFileSync(specPath, 'utf8').replace(/\*/g, '');
    for (const rule of HARD_RULE_IDS) {
      const basis = HARD_RULE_BASIS[rule];
      expect(spec).toContain(basis.source_file);
      expect(spec).toContain(basis.doc_number);
      expect(spec).toContain(basis.clause);
    }
  });

  it('依据原文能在官方全文里检索到（语料库在场时）', () => {
    for (const rule of HARD_RULE_IDS) {
      const basis = HARD_RULE_BASIS[rule];
      const corpusPath = fileURLToPath(new URL(`../../${basis.source_file}`, import.meta.url));
      if (!existsSync(corpusPath)) continue;
      const text = readFileSync(corpusPath, 'utf8').replace(/\s+/g, '');
      // 摘录里最长的一段连续汉字（≥12 字）必须在原文中出现
      const chinese = basis.quote.replace(/[^一-龥]/g, '');
      let found = false;
      for (let i = 0; i + 12 <= chinese.length; i += 1) {
        if (text.includes(chinese.slice(i, i + 12))) {
          found = true;
          break;
        }
      }
      expect(found).toBe(true);
    }
  });

  it('定位串解析：文件名:行号可解析，视图名:主键解析不出行号', () => {
    expect(parseLocator(LOCATOR)).toEqual({ file: 'tests/samples/gateway/gateway-2026-12-09.log', line: 2 });
    expect(parseLocator('v_biz_order:JS20261209000042')).toBeUndefined();
    expect(parseLocator('gateway.log:0')).toBeUndefined();
    expect(parseLocator('gateway.log')).toBeUndefined();
    expect(parseLocator('')).toBeUndefined();
  });

  it('责任岗位只有三个，别的取值不认', () => {
    expect(isResponsibleRole('集成岗')).toBe(true);
    expect(isResponsibleRole('值班岗')).toBe(true);
    expect(isResponsibleRole('厂商对接人')).toBe(true);
    expect(isResponsibleRole('信息科接口集成岗')).toBe(false);
    expect(isResponsibleRole('')).toBe(false);
    expect(isResponsibleRole(undefined)).toBe(false);
  });
});

describe('硬规则守门 R1–R4 · 逐条判定', () => {
  it('R1–R4 全部满足时通过', () => {
    const report = checkHardGates({ event: makeEvent(), conclusion: makeConclusion(), now: NOW });
    expect(report.passed).toBe(true);
    expect(report.failed_rules).toEqual([]);
    expect(report.outcomes).toHaveLength(4);
    expect(report.outcomes.map((outcome) => outcome.rule)).toEqual(['R1', 'R2', 'R3', 'R4']);
    for (const outcome of report.outcomes) {
      expect(outcome.passed).toBe(true);
      expect(outcome.message.length).toBeGreaterThan(0);
    }
  });

  it('R1：缺接口编码 ⇒ 不过', () => {
    const outcome = checkRule('R1', {
      event: makeEvent({ interface_code: '' }),
      conclusion: makeConclusion(),
      now: NOW,
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('接口编码');
  });

  it('R1：缺请求流水号 ⇒ 不过', () => {
    const outcome = checkRule('R1', {
      event: makeEvent({ request_serial: '' }),
      conclusion: makeConclusion(),
      now: NOW,
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('请求流水号');
  });

  it('R1：缺发生时间 ⇒ 不过', () => {
    const outcome = checkRule('R1', {
      event: makeEvent({ occurred_at: '' }),
      conclusion: makeConclusion(),
      now: NOW,
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('发生时间');
  });

  it('R1：一条证据行都没有 ⇒ 不过', () => {
    const outcome = checkRule('R1', {
      event: makeEvent({ evidence_refs: [] }),
      conclusion: makeConclusion(),
      now: NOW,
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('证据行');
  });

  it('R2：证据行定位串没有行号 ⇒ 不过', () => {
    const outcome = checkRule('R2', {
      event: makeEvent({
        evidence_refs: [
          {
            source: 'gateway-log',
            locator: 'gateway-2026-12-09.log',
            snippet: 'ORA-12541',
            encoding: 'utf-8',
          },
        ],
      }),
      conclusion: makeConclusion(),
      now: NOW,
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('行号');
  });

  it('R2：只有视图证据、挂不住原始日志行 ⇒ 不过', () => {
    const outcome = checkRule('R2', {
      event: makeEvent({
        evidence_refs: [
          {
            source: 'his-view',
            locator: `v_biz_order:${KEY}`,
            snippet: '待提交',
            encoding: 'utf-8',
          },
        ],
      }),
      conclusion: makeConclusion(),
      now: NOW,
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('网关日志');
  });

  it('R2：证据正文为空 ⇒ 不过', () => {
    const outcome = checkRule('R2', {
      event: makeEvent({
        evidence_refs: [
          { source: 'gateway-log', locator: LOCATOR, snippet: '   ', encoding: 'utf-8' },
        ],
      }),
      conclusion: makeConclusion(),
      now: NOW,
    });
    expect(outcome.passed).toBe(false);
  });

  it('R3：没有结论单 ⇒ 不过', () => {
    const outcome = checkRule('R3', { event: makeEvent(), now: NOW });
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('结论单');
  });

  it('R3：结论单缺失败步 / 影响单据 / 建议动作 ⇒ 逐项不过', () => {
    expect(
      checkRule('R3', { event: makeEvent(), conclusion: makeConclusion({ failed_step: '' }), now: NOW })
        .passed,
    ).toBe(false);
    expect(
      checkRule('R3', {
        event: makeEvent(),
        conclusion: makeConclusion({ affected_business_keys: [] }),
        now: NOW,
      }).passed,
    ).toBe(false);
    expect(
      checkRule('R3', {
        event: makeEvent(),
        conclusion: makeConclusion({ suggested_action: '' }),
        now: NOW,
      }).passed,
    ).toBe(false);
  });

  it('R4：责任岗位缺失 ⇒ 不过', () => {
    const outcome = checkRule('R4', {
      event: makeEvent(),
      conclusion: makeConclusion({ owner_role: undefined }),
      now: NOW,
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('责任岗位');
  });

  it('R4：责任岗位不在允许清单内 ⇒ 不过', () => {
    const outcome = checkRule('R4', {
      event: makeEvent(),
      conclusion: makeConclusion({ owner_role: '信息科接口集成岗' }),
      now: NOW,
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('允许清单');
  });

  it('R4：时限缺失 / 不可解析 / 已过 ⇒ 分别不过', () => {
    expect(
      checkRule('R4', { event: makeEvent(), conclusion: makeConclusion({ due_at: '' }), now: NOW }).passed,
    ).toBe(false);
    expect(
      checkRule('R4', {
        event: makeEvent(),
        conclusion: makeConclusion({ due_at: '下周三' }),
        now: NOW,
      }).passed,
    ).toBe(false);
    const overdue = checkRule('R4', {
      event: makeEvent(),
      conclusion: makeConclusion({ due_at: '2026-12-10T08:00:00.000Z' }),
      now: NOW,
    });
    expect(overdue.passed).toBe(false);
    expect(overdue.message).toContain('已过');
  });

  it('R4：时限在未来 ⇒ 通过', () => {
    const outcome = checkRule('R4', { event: makeEvent(), conclusion: makeConclusion(), now: NOW });
    expect(outcome.passed).toBe(true);
    expect(outcome.message).toContain('集成岗');
  });

  it('任一条不过 ⇒ 整份结论不予采纳，且报告里点名是哪一条', () => {
    const report = checkHardGates({
      event: makeEvent(),
      conclusion: makeConclusion({ owner_role: undefined }),
      now: NOW,
    });
    expect(report.passed).toBe(false);
    expect(report.failed_rules).toEqual(['R4']);
    expect(report.summary).toContain('R4');
  });
});

describe('业务单据落地状态映射', () => {
  const cfg = resolveClassifyConfig();

  it('已结算 / 投递成功 ⇒ 已落地', () => {
    expect(mapOrderStatus('已结算', cfg)).toBe(DELIVERY_STATES.LANDED);
    expect(mapOrderStatus('投递成功', cfg)).toBe(DELIVERY_STATES.LANDED);
    expect(mapOrderStatus('已完成', cfg)).toBe(DELIVERY_STATES.LANDED);
  });

  it('处理中 / 排队中 ⇒ 在途', () => {
    expect(mapOrderStatus('处理中', cfg)).toBe(DELIVERY_STATES.IN_FLIGHT);
    expect(mapOrderStatus('排队中', cfg)).toBe(DELIVERY_STATES.IN_FLIGHT);
    expect(mapOrderStatus('已受理', cfg)).toBe(DELIVERY_STATES.IN_FLIGHT);
  });

  it('待提交 / 失败 ⇒ 尚未落地', () => {
    expect(mapOrderStatus('待提交', cfg)).toBe(DELIVERY_STATES.NOT_LANDED);
    expect(mapOrderStatus('上传失败', cfg)).toBe(DELIVERY_STATES.NOT_LANDED);
    expect(mapOrderStatus('未上传', cfg)).toBe(DELIVERY_STATES.NOT_LANDED);
  });

  it('退费 / 作废等终结态用精确匹配：已退费 ⇒ 已终结，退费申请中 ⇒ 在途', () => {
    expect(mapOrderStatus('已退费', cfg)).toBe(DELIVERY_STATES.TERMINAL);
    expect(mapOrderStatus('已作废', cfg)).toBe(DELIVERY_STATES.TERMINAL);
    expect(mapOrderStatus('退费申请中', cfg)).toBe(DELIVERY_STATES.IN_FLIGHT);
  });

  it('空状态 / 不认识的状态 ⇒ 未知（不猜）', () => {
    expect(mapOrderStatus('', cfg)).toBe(DELIVERY_STATES.UNKNOWN);
    expect(mapOrderStatus(undefined, cfg)).toBe(DELIVERY_STATES.UNKNOWN);
    expect(mapOrderStatus('某种没见过的状态', cfg)).toBe(DELIVERY_STATES.UNKNOWN);
  });

  it('查无此单 ⇒ 尚未落地；查不成 ⇒ 未知（查不成 ≠ 查不到）', () => {
    expect(resolveDeliveryState(makeInput({ order_state: { kind: 'not_found' } }), cfg)).toBe(
      DELIVERY_STATES.NOT_LANDED,
    );
    expect(
      resolveDeliveryState(makeInput({ order_state: { kind: 'unavailable', error: 'ORA-12541' } }), cfg),
    ).toBe(DELIVERY_STATES.UNKNOWN);
    expect(resolveDeliveryState(makeInput({ order_state: { kind: 'unknown' } }), cfg)).toBe(
      DELIVERY_STATES.UNKNOWN,
    );
    expect(resolveDeliveryState(makeInput({ order_state: undefined }), cfg)).toBe(
      DELIVERY_STATES.UNKNOWN,
    );
  });

  it('配置非法当场抛错，不静默回退默认值', () => {
    expect(() => resolveClassifyConfig({ landed_statuses: [] })).toThrow();
    expect(() => resolveClassifyConfig({ in_flight_statuses: [] })).toThrow();
    expect(() => resolveClassifyConfig({ not_landed_statuses: [] })).toThrow();
    expect(() => resolveClassifyConfig({ terminal_statuses: [] })).toThrow();
    expect(() =>
      resolveClassifyConfig({ role_due_minutes: { [RESPONSIBLE_ROLES.DUTY]: 0 } }),
    ).toThrow();
  });
});

describe('责任岗位绑定', () => {
  it('接口目录的 owner 能收敛成三个标准岗位', () => {
    expect(resolveOwnerRole('信息科接口集成岗')).toBe(RESPONSIBLE_ROLES.INTEGRATION);
    expect(resolveOwnerRole('信息科值班工程师')).toBe(RESPONSIBLE_ROLES.DUTY);
    expect(resolveOwnerRole('金蝶 HIS 厂商对接人')).toBe(RESPONSIBLE_ROLES.VENDOR);
    expect(resolveOwnerRole('没登记')).toBeUndefined();
    expect(resolveOwnerRole(undefined)).toBeUndefined();
  });
});

describe('补发三闸', () => {
  it('三闸全过', () => {
    const gates = evaluateResendGates(makeInput());
    expect(gates.map((gate) => gate.name)).toEqual([
      RESEND_GATE_NAMES.IDEMPOTENCY_KEY,
      RESEND_GATE_NAMES.NOT_ALREADY_DELIVERED,
      RESEND_GATE_NAMES.EVENT_VERSION_STABLE,
    ]);
    expect(gates.every((gate) => gate.passed)).toBe(true);
  });

  it('闸①：没有幂等键 ⇒ 不过', () => {
    const gates = evaluateResendGates(makeInput({ resend_token: undefined }));
    expect(gates[0]?.passed).toBe(false);
    expect(gates[0]?.message).toContain('幂等键');
  });

  it('闸①：幂等键形状不合法 ⇒ 不过', () => {
    const gates = evaluateResendGates(makeInput({ resend_token: '短' }));
    expect(gates[0]?.passed).toBe(false);
    expect(gates[0]?.message).toContain('形状不合法');
  });

  it('闸②：已有已成功投递证据 ⇒ 不过', () => {
    const gates = evaluateResendGates(makeInput({ delivered_evidence: true }));
    expect(gates[1]?.passed).toBe(false);
    expect(gates[1]?.message).toContain('重复');
  });

  it('闸③：事件版本漂移 ⇒ 不过', () => {
    const gates = evaluateResendGates(makeInput({ draft_version: 'v1', current_version: 'v2' }));
    expect(gates[2]?.passed).toBe(false);
    expect(gates[2]?.message).toContain('漂移');
  });

  it('闸③：版本取不到 ⇒ 按可能漂移处理，不过', () => {
    expect(evaluateResendGates(makeInput({ draft_version: undefined }))[2]?.passed).toBe(false);
    expect(evaluateResendGates(makeInput({ current_version: undefined }))[2]?.passed).toBe(false);
  });
});

describe('影响面五分类', () => {
  it('孤儿事件 ⇒ orphan，不产出影响面结论', () => {
    const result = classifyEvent(
      makeInput({
        route_verdict: 'orphan',
        business_key: undefined,
        candidate_keys: [],
        event: makeEvent({ business_keys: [], orphan_reason: 'NO_BUSINESS_KEY' }),
      }),
    );
    expect(result.verdict).toBe('orphan');
    expect(result.resend_allowed).toBe(false);
    expect(result.resend_gates).toEqual([]);
    expect(result.reason).toContain('无主');
  });

  it('多主事件 ⇒ reject，转人工', () => {
    const result = classifyEvent(
      makeInput({ route_verdict: 'ambiguous', candidate_keys: [KEY, 'JY20261209000317'] }),
    );
    expect(result.verdict).toBe('reject');
    expect(result.reason).toContain('多主');
    expect(result.rules).toContain('R6');
  });

  it('路由拒判 ⇒ reject', () => {
    const result = classifyEvent(makeInput({ route_verdict: 'reject' }));
    expect(result.verdict).toBe('reject');
    expect(result.resend_allowed).toBe(false);
  });

  it('硬规则未过 ⇒ reject，结论不予采纳', () => {
    const result = classifyEvent(makeInput({ conclusion: makeConclusion({ owner_role: undefined }) }));
    expect(result.verdict).toBe('reject');
    expect(result.gates.failed_rules).toEqual(['R4']);
    expect(result.reason).toContain('硬规则未过');
    expect(result.resend_allowed).toBe(false);
  });

  it('未登记接口且没写责任岗位 ⇒ 责任方不明 ⇒ 拒判', () => {
    const result = classifyEvent(
      makeInput({ interface_owner: undefined, conclusion: makeConclusion({ owner_role: undefined }) }),
    );
    expect(result.verdict).toBe('reject');
    expect(result.gates.failed_rules).toContain('R4');
  });

  it('已登记接口 ⇒ 自动绑定责任岗位与时限，四道闸全过', () => {
    const result = classifyEvent(makeInput({ conclusion: undefined }));
    expect(result.gates.passed).toBe(true);
    expect(result.owner_role).toBe(RESPONSIBLE_ROLES.INTEGRATION);
    expect(result.due_at).toBeTruthy();
  });

  it('单据已落地 ⇒ settled，不用管', () => {
    const result = classifyEvent(
      makeInput({ order_state: { kind: 'found', status: '已结算' } }),
    );
    expect(result.verdict).toBe('settled');
    expect(result.delivery_state).toBe(DELIVERY_STATES.LANDED);
    expect(result.resend_allowed).toBe(false);
    expect(result.suggested_action).toContain('无需动作');
  });

  it('单据已终结（已退费）⇒ settled，不补发', () => {
    const result = classifyEvent(makeInput({ order_state: { kind: 'found', status: '已退费' } }));
    expect(result.verdict).toBe('settled');
    expect(result.delivery_state).toBe(DELIVERY_STATES.TERMINAL);
    expect(result.resend_allowed).toBe(false);
    expect(result.suggested_action).toContain('已终结');
  });

  it('单据在途 ⇒ queued，等重试不补发', () => {
    const result = classifyEvent(makeInput({ order_state: { kind: 'found', status: '处理中' } }));
    expect(result.verdict).toBe('queued');
    expect(result.delivery_state).toBe(DELIVERY_STATES.IN_FLIGHT);
    expect(result.resend_allowed).toBe(false);
    expect(result.owner_hint).toContain('该找谁');
  });

  it('状态查不成 ⇒ queued（查不成 ≠ 查不到），不补发', () => {
    const result = classifyEvent(
      makeInput({ order_state: { kind: 'unavailable', error: 'ORA-12541' } }),
    );
    expect(result.verdict).toBe('queued');
    expect(result.delivery_state).toBe(DELIVERY_STATES.UNKNOWN);
    expect(result.resend_allowed).toBe(false);
    expect(result.reason).toContain('查不成不等于查不到');
  });

  it('尚未落地且三闸全过 ⇒ needs_resend，允许补发并带幂等键', () => {
    const result = classifyEvent(makeInput());
    expect(result.verdict).toBe('needs_resend');
    expect(result.resend_allowed).toBe(true);
    expect(result.resend_token).toBe('RS20261210000001');
    expect(result.resend_gates).toHaveLength(3);
    expect(result.resend_gates.every((gate) => gate.passed)).toBe(true);
    expect(result.rules).toContain('R10');
  });

  it('闸①不过 ⇒ 不生成补发动作，只产出「该找谁」', () => {
    const result = classifyEvent(makeInput({ resend_token: undefined }));
    expect(result.verdict).toBe('queued');
    expect(result.resend_allowed).toBe(false);
    expect(result.resend_token).toBeUndefined();
    expect(result.owner_hint).toContain('该找谁');
    expect(result.owner_hint).toContain('幂等键');
    expect(result.suggested_action).toContain('转人工');
  });

  it('闸②不过 ⇒ 不生成补发动作', () => {
    const result = classifyEvent(makeInput({ delivered_evidence: true }));
    expect(result.verdict).toBe('queued');
    expect(result.resend_allowed).toBe(false);
    expect(result.owner_hint).toContain('重复');
  });

  it('闸③不过（版本漂移）⇒ 不生成补发动作', () => {
    const result = classifyEvent(makeInput({ draft_version: 'v1', current_version: 'v2' }));
    expect(result.verdict).toBe('queued');
    expect(result.resend_allowed).toBe(false);
    expect(result.owner_hint).toContain('漂移');
  });

  it('查无此单 ⇒ 尚未落地，可补发（前提是三闸全过）', () => {
    const result = classifyEvent(makeInput({ order_state: { kind: 'not_found' } }));
    expect(result.delivery_state).toBe(DELIVERY_STATES.NOT_LANDED);
    expect(result.verdict).toBe('needs_resend');
  });

  it('每条结论都挂依据行（原始日志行 + HIS 视图行）', () => {
    const result = classifyEvent(makeInput());
    expect(result.basis).toContain(LOCATOR);
    expect(result.basis).toContain(`v_biz_order:${KEY}`);
  });

  it('置信度落在 0–1，判定与理由自洽', () => {
    const result = classifyEvent(makeInput());
    expect(result.confidence).toBeGreaterThan(0);
    expect(result.confidence).toBeLessThanOrEqual(1);
    expect(result.reason).toContain(KEY);
    expect(result.failed_step.length).toBeGreaterThan(0);
  });
});

describe('失败步粗判（任务 21 会细化）', () => {
  it('常见错误码能落到正确的环节', () => {
    expect(guessFailureStage('ORA-12541')).toBe(FAILURE_STAGES.CONNECT);
    expect(guessFailureStage('ORA-01017')).toBe(FAILURE_STAGES.AUTH);
    expect(guessFailureStage('ORA-00942')).toBe(FAILURE_STAGES.BUILD_PAYLOAD);
    expect(guessFailureStage('ORA-00001')).toBe(FAILURE_STAGES.PERSIST);
    expect(guessFailureStage('ORA-12170')).toBe(FAILURE_STAGES.SEND);
  });

  it('不认识的错误码 ⇒ 未定位（不猜）', () => {
    expect(guessFailureStage('X-99999')).toBe(FAILURE_STAGES.UNKNOWN);
    expect(guessFailureStage('')).toBe(FAILURE_STAGES.UNKNOWN);
    expect(guessFailureStage(undefined)).toBe(FAILURE_STAGES.UNKNOWN);
  });
});
