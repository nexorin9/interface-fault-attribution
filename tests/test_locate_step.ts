import { describe, expect, it } from 'vitest';
import {
  applyConfidenceTier,
  checkConclusionTriple,
  CONFIDENCE_TIER_LABELS,
  DEFAULT_CONFIDENCE_THRESHOLDS,
  FAILURE_STAGE_LABELS,
  FAILURE_STAGES,
  guessFailureStage,
  locateFailureStep,
  locateRuleStage,
  mapModelStage,
  resolveConfidenceThresholds,
  resolveConfidenceTier,
  SEMANTIC_STAGE_MAP,
  STAGE_RULE_IDS,
  STAGE_SIGNATURE_IDS,
  STAGE_SIGNATURES,
  tierAdjustedVerdict,
  verifyEvidenceIds,
  type ConfidenceTier,
  type FailureStage,
  type LocateStepInput,
} from '../src/core/attribution/locate-step.ts';
import { CONFIDENCE_TIERS } from '../src/core/types.ts';
import type { FailureEvent } from '../src/core/types.ts';

/**
 * 判定内核 v2 的测试（核心差异化模块 M2 · 任务 21）。
 *
 * ── 测的是什么 ──────────────────────────────────────────────────────────
 *
 * v1 回答「**影响了哪几笔**」，v2 回答「**错在哪一步**」。测的是三件事：
 *
 * 1. **失败步分类器**：确定性规则（错误码 / 语义码 / 日志正文）× 模型判定，
 *    两侧互印才敢写进结论单；对不上 ⇒ 判「未定位」，**不取「最像的一个」**；
 * 2. **置信度分层**：高 / 中 / 低 / 待人工。低与待人工**自动降为待人工**，
 *    **不得产出 `needs_resend`** —— 定位不准就不许动手补发；
 * 3. **证据回验**：模型引用的每个证据编号都必须能在**本次已加载的证据集**里
 *    回查到；回查不到 ⇒ **拒判**（模型编了个编号，或结论被人手改过）。
 *
 * 这三条与任务 7（歧义拒判）、任务 11（收敛门槛）是同一条纪律：
 * **拿不准就转人工，不猜。**
 *
 * ── 测的是什么（反面）───────────────────────────────────────────────────
 *
 * 不是「模型说什么我就写什么」。所以下面几组用例专门喂**坏输入**：
 * 两侧矛盾、置信度偏低、引用不存在的证据编号、结论三件套缺件 ——
 * 每一种都必须被拦住，不许漏进结论单。
 */

const BUSINESS_KEY = 'JS20261209000042';
const GATEWAY_LOCATOR = 'tests/samples/gateway/gateway-2026-12-09.log:2';
const HIS_LOCATOR = 'v_biz_order:JS20261209000042';
const NOW = '2026-12-10T04:00:00.000Z';

/** 一个典型的失败事件（网关侧一条证据行）。 */
function makeEvent(overrides: Partial<FailureEvent> = {}): FailureEvent {
  return {
    event_fp: '0b8d322e0fa8fe17',
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261209000123',
    error_code: 'ORA-12541',
    occurred_at: '2026-12-09T03:14:22.000Z',
    business_keys: [BUSINESS_KEY],
    evidence_refs: [
      {
        source: 'gateway-log',
        locator: GATEWAY_LOCATOR,
        snippet:
          '2026-12-09 03:14:22 ERROR iface=IF_SETTLE_UPLOAD biz=JS20261209000042 err=ORA-12541 msg="目标库不可达"',
        encoding: 'utf-8',
      },
    ],
    ...overrides,
  };
}

/** 证据集：编号 → 证据（结构上只要有 locator）。 */
function makeEvidenceIndex(): Map<string, { readonly locator: string }> {
  return new Map([
    ['E1', { locator: GATEWAY_LOCATOR }],
    ['E2', { locator: HIS_LOCATOR }],
  ]);
}

/** 定位输入。 */
function makeInput(overrides: Partial<LocateStepInput> = {}): LocateStepInput {
  return {
    event: makeEvent(),
    business_key: BUSINESS_KEY,
    evidence_index: makeEvidenceIndex(),
    ...overrides,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// ① 失败步分类器：确定性规则侧
// ─────────────────────────────────────────────────────────────────────────

describe('判定内核 v2 · 失败步分类器（确定性规则侧）', () => {
  it('六个环节各一例：连接 / 鉴权 / 报文组装 / 发送 / 应答解析 / 落库', () => {
    // 每个错误码都对应一个明确的环节 —— 这就是「错在哪一步」的答案。
    const cases: { code: string; stage: FailureStage; note: string }[] = [
      { code: 'ORA-12541', stage: FAILURE_STAGES.CONNECT, note: '目标库连不上' },
      { code: 'ORA-01017', stage: FAILURE_STAGES.AUTH, note: '游标/凭据无效' },
      { code: 'ORA-00942', stage: FAILURE_STAGES.BUILD_PAYLOAD, note: '对象不存在' },
      { code: 'TIMEOUT', stage: FAILURE_STAGES.SEND, note: '等待应答超时' },
      { code: 'ORA-01000', stage: FAILURE_STAGES.PARSE_RESPONSE, note: '回包解不开' },
      { code: 'ORA-00001', stage: FAILURE_STAGES.PERSIST, note: '唯一键冲突' },
    ];

    for (const item of cases) {
      const hit = locateRuleStage(item.code, '');
      expect(hit, `${item.code}（${item.note}）应定位出环节`).toBeDefined();
      expect(hit?.stage, `${item.code} ⇒ ${item.stage}`).toBe(item.stage);
      expect(hit?.basis.trim(), '每条命中都要有中文依据').not.toBe('');
    }
  });

  it('规则命中必带规则编号与中文依据（进结论单可回查）', () => {
    const hit = locateRuleStage('ORA-12541', '');
    expect(hit?.rule_id).toBeDefined();
    expect(STAGE_RULE_IDS).toContain(hit?.rule_id);
    expect(hit?.basis).toContain('连接');
    expect(hit?.confidence).toBeGreaterThan(0);
  });

  it('语义码表优先于特征表：ORA-12541 走字典口径（S0），不是特征表', () => {
    const hit = locateRuleStage('ORA-12541', '');
    expect(hit?.rule_id).toBe('S0');
    expect(hit?.basis).toContain('错误码语义表');
  });

  it('语义码表覆盖六类语义码：每个语义码都能落到一个环节', () => {
    for (const [semantic, stage] of Object.entries(SEMANTIC_STAGE_MAP)) {
      expect(stage, `语义码 ${semantic} 缺环节`).not.toBeUndefined();
      expect(
        Object.values(FAILURE_STAGES).includes(stage),
        `语义码 ${semantic} 的环节 ${stage} 不在枚举内`,
      ).toBe(true);
    }
  });

  it('只看错误码也能判（粗粒度口径，供聚簇 / 降级 / 评测复用）', () => {
    expect(guessFailureStage('ORA-12541')).toBe(FAILURE_STAGES.CONNECT);
    expect(guessFailureStage('ORA-00001')).toBe(FAILURE_STAGES.PERSIST);
    // 字典外 + 无特征 ⇒ 未定位，不硬套。
    expect(guessFailureStage('HIS-APP-9001')).toBe(FAILURE_STAGES.UNKNOWN);
    expect(guessFailureStage(undefined)).toBe(FAILURE_STAGES.UNKNOWN);
  });

  it('错误码看不出来、日志正文点得出来：正文特征补上字典外的码', () => {
    // 错误码完全陌生（字典查不到、特征表也不认），只有正文能说清。
    const body = 'java.sql.SQLRecoverableException: connection was closed by the peer';
    const hit = locateRuleStage('HIS-APP-9001', body);
    expect(hit?.stage).toBe(FAILURE_STAGES.CONNECT);
    expect(hit?.basis).toContain('正文');
  });

  it('正文里的「读超时」判发送，不是判连接', () => {
    const body = 'java.net.SocketTimeoutException: Read timed out';
    const hit = locateRuleStage('HIS-APP-9002', body);
    expect(hit?.stage).toBe(FAILURE_STAGES.SEND);
  });

  it('正文取材只取网关日志：HIS 视图行与工单描述不参与技术特征匹配', () => {
    const event = makeEvent({
      error_code: 'HIS-APP-9003',
      evidence_refs: [
        {
          source: 'his-view',
          locator: HIS_LOCATOR,
          snippet: 'ORA-00001 unique constraint violated 唯一键冲突',
          encoding: 'utf-8',
        },
      ],
    });
    // 视图行里的「唯一键冲突」不该把环节判成落库 —— 技术特征只看网关日志。
    const location = locateFailureStep({ event, business_key: BUSINESS_KEY });
    expect(location.stage).toBe(FAILURE_STAGES.UNKNOWN);
  });

  it('特征表顺序敏感：更具体的排前面（先匹配到的先生效）', () => {
    // S6（连接）排在 S7（正文连接）之前；两者都指向连接，但编号不同。
    const ids = STAGE_SIGNATURES.map((item) => item.id);
    expect(ids.indexOf('S1')).toBeLessThan(ids.indexOf('S6'));
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// ② 模型给的失败步 → 枚举
// ─────────────────────────────────────────────────────────────────────────

describe('判定内核 v2 · 模型失败步映射回枚举', () => {
  it('逐字命中枚举', () => {
    const mapping = mapModelStage('落库');
    expect(mapping.stage).toBe(FAILURE_STAGES.PERSIST);
    expect(mapping.exact).toBe(true);
    expect(mapping.ambiguous).toBe(false);
  });

  it('去掉尾部修饰再命中（「落库失败」→「落库」）', () => {
    const mapping = mapModelStage('落库失败');
    expect(mapping.stage).toBe(FAILURE_STAGES.PERSIST);
    expect(mapping.exact).toBe(false);
    expect(mapping.note).toContain('尾部修饰');
  });

  it('关键词命中唯一环节', () => {
    const mapping = mapModelStage('目标库连不上');
    expect(mapping.stage).toBe(FAILURE_STAGES.CONNECT);
    expect(mapping.matched.length).toBeGreaterThan(0);
  });

  it('自相矛盾（同时指向两个环节）⇒ 不采信，不取「最像的一个」', () => {
    const mapping = mapModelStage('连接后落库失败');
    expect(mapping.stage).toBeUndefined();
    expect(mapping.ambiguous).toBe(true);
    expect(mapping.note).toContain('不采信');
  });

  it('映射不上 ⇒ 当作「模型未给出」，不硬套', () => {
    const mapping = mapModelStage('玄学故障');
    expect(mapping.stage).toBeUndefined();
    expect(mapping.ambiguous).toBe(false);
    expect(mapping.note).toContain('模型未给出');
  });

  it('空输入 ⇒ 当作「模型未给出」', () => {
    const mapping = mapModelStage(undefined);
    expect(mapping.stage).toBeUndefined();
    expect(mapping.note).toContain('模型未给出');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// ③ 置信度分层
// ─────────────────────────────────────────────────────────────────────────

describe('判定内核 v2 · 置信度分层', () => {
  it('门槛可配，非法门槛当场抛错（不静默回退默认值）', () => {
    expect(() => resolveConfidenceThresholds({ high: 1.2, medium: 0.6, low: 0.3 })).toThrow(/非法/);
    expect(() => resolveConfidenceThresholds({ high: 0.9, medium: 0.6, low: -0.1 })).toThrow(/非法/);
    expect(() => resolveConfidenceThresholds({ high: 0.5, medium: 0.6, low: 0.3 })).toThrow(/顺序非法/);
    expect(resolveConfidenceThresholds(DEFAULT_CONFIDENCE_THRESHOLDS)).toEqual(
      DEFAULT_CONFIDENCE_THRESHOLDS,
    );
  });

  it('两侧互印且置信度高 ⇒ 高档', () => {
    expect(resolveConfidenceTier(0.92, true)).toBe(CONFIDENCE_TIERS.HIGH);
  });

  it('单侧定位封顶为「中」：没互印过就不算高', () => {
    expect(resolveConfidenceTier(0.95, false)).toBe(CONFIDENCE_TIERS.MEDIUM);
  });

  it('低于中档门槛 ⇒ 低档；低于低档门槛 ⇒ 待人工', () => {
    expect(resolveConfidenceTier(0.5, false)).toBe(CONFIDENCE_TIERS.LOW);
    expect(resolveConfidenceTier(0.2, false)).toBe(CONFIDENCE_TIERS.MANUAL);
  });

  it('四档都有中文标签', () => {
    for (const tier of Object.values(CONFIDENCE_TIERS) as ConfidenceTier[]) {
      expect(CONFIDENCE_TIER_LABELS[tier].trim(), `分层 ${tier} 缺中文标签`).not.toBe('');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// ④ 证据回验
// ─────────────────────────────────────────────────────────────────────────

describe('判定内核 v2 · 证据回验', () => {
  it('编号全部回查得到 ⇒ ok', () => {
    const result = verifyEvidenceIds(['E1', 'E2'], makeEvidenceIndex());
    expect(result.ok).toBe(true);
    expect(result.unresolved).toEqual([]);
    expect(result.resolved.map((item) => item.id)).toEqual(['E1', 'E2']);
  });

  it('编号回查不到 ⇒ 不 ok，且指名缺哪个编号', () => {
    const result = verifyEvidenceIds(['E1', 'E99'], makeEvidenceIndex());
    expect(result.ok).toBe(false);
    expect(result.unresolved).toEqual(['E99']);
  });

  it('定位串回验：模型引用不存在的证据编号 ⇒ 定位结果标 R30', () => {
    const location = locateFailureStep(
      makeInput({ model_evidence_refs: ['E1', 'E99'], model_failed_step: '连接' }),
    );
    expect(location.evidence_check.ok).toBe(false);
    expect(location.evidence_check.unresolved).toEqual(['E99']);
    expect(location.rules).toContain('R30');
  });

  it('空引用列表不报错（没引用不等于回查失败）', () => {
    const result = verifyEvidenceIds([], makeEvidenceIndex());
    expect(result.ok).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// ⑤ 结论三件套
// ─────────────────────────────────────────────────────────────────────────

describe('判定内核 v2 · 结论三件套（失败步 + 受影响单号 + 依据行）', () => {
  it('三件齐备 ⇒ ok', () => {
    const check = checkConclusionTriple({
      failed_step: '连接',
      affected_business_keys: [BUSINESS_KEY],
      basis: [GATEWAY_LOCATOR],
    });
    expect(check.ok).toBe(true);
    expect(check.missing).toEqual([]);
  });

  it('缺失败步 / 缺受影响单号 / 缺依据行，逐项点名', () => {
    const check = checkConclusionTriple({});
    expect(check.ok).toBe(false);
    expect(check.missing).toEqual(['失败步', '受影响单号', '依据行']);
  });

  it('空串与空数组不算数（不能拿空值凑齐三件套）', () => {
    const check = checkConclusionTriple({
      failed_step: '   ',
      affected_business_keys: ['', '  '],
      basis: [''],
    });
    expect(check.ok).toBe(false);
    expect(check.missing).toHaveLength(3);
  });

  it('定位时缺受影响单号 ⇒ 三件套不齐，结论不输出', () => {
    const location = locateFailureStep(makeInput({ business_key: undefined }));
    expect(location.triple.ok).toBe(false);
    expect(location.triple.missing).toContain('受影响单号');
  });

  it('定位时既无规则也无正文也无证据 ⇒ 缺依据行', () => {
    const event = makeEvent({
      error_code: undefined,
      evidence_refs: [],
    });
    const location = locateFailureStep({
      event,
      business_key: BUSINESS_KEY,
      evidence_index: new Map(),
    });
    expect(location.triple.ok).toBe(false);
    expect(location.triple.missing).toContain('依据行');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// ⑥ 规则 × 模型合并
// ─────────────────────────────────────────────────────────────────────────

describe('判定内核 v2 · 规则 × 模型合并', () => {
  it('两侧一致 ⇒ 取该环节、置信度取均值、档为「高」', () => {
    const location = locateFailureStep(
      makeInput({ model_failed_step: '连接', model_confidence: 0.9 }),
    );
    expect(location.stage).toBe(FAILURE_STAGES.CONNECT);
    expect(location.conflict).toBe(false);
    expect(location.rule_stage).toBe(FAILURE_STAGES.CONNECT);
    expect(location.model_stage).toBe(FAILURE_STAGES.CONNECT);
    expect(location.confidence_tier).toBe(CONFIDENCE_TIERS.HIGH);
    expect(location.requires_manual_review).toBe(false);
    expect(location.blocks_resend).toBe(false);
  });

  it('两侧冲突 ⇒ 判「未定位」，不取「最像的一个」，转人工', () => {
    const location = locateFailureStep(
      makeInput({ model_failed_step: '落库', model_confidence: 0.9 }),
    );
    expect(location.conflict).toBe(true);
    expect(location.stage).toBe(FAILURE_STAGES.UNKNOWN);
    expect(location.rule_stage).toBe(FAILURE_STAGES.CONNECT);
    expect(location.model_stage).toBe(FAILURE_STAGES.PERSIST);
    expect(location.confidence_tier).toBe(CONFIDENCE_TIERS.LOW);
    expect(location.requires_manual_review).toBe(true);
    expect(location.blocks_resend).toBe(true);
    expect(location.summary).toContain('不取「最像的一个」');
  });

  it('只有规则 ⇒ 取该环节，但档封顶为「中」（未经模型印证）', () => {
    const location = locateFailureStep(makeInput());
    expect(location.stage).toBe(FAILURE_STAGES.CONNECT);
    expect(location.model_stage).toBeUndefined();
    expect(location.confidence_tier).toBe(CONFIDENCE_TIERS.MEDIUM);
    expect(location.requires_manual_review).toBe(false);
    expect(location.summary).toContain('未经模型印证');
  });

  it('只有模型 ⇒ 取该环节，置信度打八折，档为「中」', () => {
    const event = makeEvent({ error_code: 'HIS-APP-9004', evidence_refs: [] });
    const location = locateFailureStep({
      event,
      business_key: BUSINESS_KEY,
      model_failed_step: '报文组装',
      model_confidence: 0.9,
    });
    expect(location.stage).toBe(FAILURE_STAGES.BUILD_PAYLOAD);
    expect(location.rule_stage).toBeUndefined();
    expect(location.confidence_tier).toBe(CONFIDENCE_TIERS.MEDIUM);
    expect(location.summary).toContain('未经规则印证');
  });

  it('两侧都没定位出来 ⇒ 未定位、待人工', () => {
    const event = makeEvent({ error_code: 'HIS-APP-9005', evidence_refs: [] });
    const location = locateFailureStep({ event, business_key: BUSINESS_KEY });
    expect(location.stage).toBe(FAILURE_STAGES.UNKNOWN);
    expect(location.confidence_tier).toBe(CONFIDENCE_TIERS.MANUAL);
    expect(location.requires_manual_review).toBe(true);
    expect(location.blocks_resend).toBe(true);
  });

  it('模型自评置信度被夹到 0–1（超界不采信也不崩）', () => {
    const high = locateFailureStep(
      makeInput({ model_failed_step: '连接', model_confidence: 5 }),
    );
    expect(high.confidence).toBeLessThanOrEqual(1);
    const low = locateFailureStep(
      makeInput({ model_failed_step: '连接', model_confidence: -3 }),
    );
    expect(low.confidence).toBeGreaterThanOrEqual(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// ⑦ 置信度分层 ⇒ 判定动作
// ─────────────────────────────────────────────────────────────────────────

describe('判定内核 v2 · 置信度分层对判定的影响', () => {
  it('高档 / 中档 ⇒ 不转人工、不拦补发', () => {
    const location = locateFailureStep(
      makeInput({ model_failed_step: '连接', model_confidence: 0.9 }),
    );
    const effect = applyConfidenceTier(location);
    expect(effect.requires_manual).toBe(false);
    expect(effect.blocks_resend).toBe(false);
  });

  it('低档 / 待人工 ⇒ 转人工且拦下补发', () => {
    const conflict = locateFailureStep(
      makeInput({ model_failed_step: '落库', model_confidence: 0.9 }),
    );
    const effect = applyConfidenceTier(conflict);
    expect(effect.requires_manual).toBe(true);
    expect(effect.blocks_resend).toBe(true);
    expect(effect.note).toContain('转人工');
  });

  it('低置信度的 needs_resend ⇒ 一律降为 queued（不许产出补发动作）', () => {
    const effect = applyConfidenceTier({
      business_key: BUSINESS_KEY,
      stage: FAILURE_STAGES.UNKNOWN,
      basis: [],
      confidence: 0.2,
      confidence_tier: CONFIDENCE_TIERS.LOW,
      conflict: true,
      evidence_check: { ok: true, resolved: [], unresolved: [] },
      triple: { ok: true, missing: [] },
      requires_manual_review: true,
      blocks_resend: true,
      rules: [],
      summary: '',
    });
    expect(tierAdjustedVerdict('needs_resend', effect)).toBe('queued');
    expect(tierAdjustedVerdict('settled', effect)).toBe('queued');
  });

  it('无主 / 拒判的判定不被置信度分层改写', () => {
    const effect = applyConfidenceTier({
      business_key: BUSINESS_KEY,
      stage: FAILURE_STAGES.UNKNOWN,
      basis: [],
      confidence: 0.1,
      confidence_tier: CONFIDENCE_TIERS.MANUAL,
      conflict: false,
      evidence_check: { ok: true, resolved: [], unresolved: [] },
      triple: { ok: true, missing: [] },
      requires_manual_review: true,
      blocks_resend: true,
      rules: [],
      summary: '',
    });
    expect(tierAdjustedVerdict('orphan', effect)).toBe('orphan');
    expect(tierAdjustedVerdict('reject', effect)).toBe('reject');
  });

  it('高档分层不改写判定', () => {
    const location = locateFailureStep(
      makeInput({ model_failed_step: '连接', model_confidence: 0.9 }),
    );
    const effect = applyConfidenceTier(location);
    expect(tierAdjustedVerdict('needs_resend', effect)).toBe('needs_resend');
    expect(tierAdjustedVerdict('settled', effect)).toBe('settled');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// ⑧ 端到端：真实形态事件
// ─────────────────────────────────────────────────────────────────────────

describe('判定内核 v2 · 端到端（真实形态网关日志）', () => {
  it('结算清单上传失败：ORA-12541 + TNS:no listener ⇒ 定位到「连接」，双侧互印为高档', () => {
    const event = makeEvent({
      error_code: 'ORA-12541',
      evidence_refs: [
        {
          source: 'gateway-log',
          locator: GATEWAY_LOCATOR,
          snippet:
            '2026-12-09 22:14:07 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001173 ' +
            'code=ORA-12541 biz=JS20261209000042 msg="结算清单上传失败：目标库连接被拒绝"',
          encoding: 'utf-8',
        },
        {
          source: 'gateway-log',
          locator: 'tests/samples/gateway/gateway-2026-12-09.log:5',
          snippet: 'Caused by: java.sql.SQLException: ORA-12541: TNS:no listener currently available',
          encoding: 'utf-8',
        },
      ],
    });
    const location = locateFailureStep(
      makeInput({
        event,
        model_failed_step: '连接',
        model_confidence: 0.92,
        model_evidence_refs: ['E1'],
      }),
    );
    expect(location.stage).toBe(FAILURE_STAGES.CONNECT);
    expect(location.confidence_tier).toBe(CONFIDENCE_TIERS.HIGH);
    expect(location.triple.ok).toBe(true);
    expect(location.basis.join(' ')).toContain(GATEWAY_LOCATOR);
  });

  it('结论摘要说清「是什么、凭什么、要不要人工」', () => {
    const location = locateFailureStep(makeInput({ model_failed_step: '连接' }));
    expect(location.summary).toContain('失败步');
    expect(location.summary).toContain('置信度分层');
    expect(location.business_key).toBe(BUSINESS_KEY);
  });

  it('每个失败步都有中文说明（进结论单正文）', () => {
    for (const stage of Object.values(FAILURE_STAGES) as FailureStage[]) {
      expect(FAILURE_STAGE_LABELS[stage].trim(), `环节 ${stage} 缺中文说明`).not.toBe('');
    }
  });
});
