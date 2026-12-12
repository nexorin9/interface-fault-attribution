import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createAudit } from '../src/core/model/audit.ts';
import { ModelGateway, type ModelCallOutcome } from '../src/core/model/gateway.ts';
import { CROSS_SOURCE_PROMPT_VERSION } from '../src/core/model/prompts/cross-source.ts';
import type { VerdictDraft } from '../src/core/model/schema.ts';
import {
  checkVerdictAnchors,
  VerdictEngine,
  type VerdictEngineInput,
  type VerdictModelPort,
} from '../src/core/attribution/verdict.ts';
import { DEGRADE_REASONS } from '../src/core/rules/degrade.ts';
import type { AttributionVerdict, EvidenceRef, FailureEvent } from '../src/core/types.ts';

/**
 * 归因判定内核 v1 的测试（核心差异化模块 M2 · 任务 19）。
 *
 * ── 测的是什么 ──────────────────────────────────────────────────────────
 *
 * 不是「模型返回什么我就写什么」，而是**模型返回的东西能不能站住**：
 *
 * - 跨源命中：模型把三处证据拼成同一件事，结论挂得上原始日志行号；
 * - 无证据结论：**不放行**（拒判并写明缺哪个字段）；
 * - 守门未过：R1/R2 不过 ⇒ 拒判；R3/R4 不过 ⇒ 降级为待人工；
 * - 补发三闸：模型说「要补发」也得先过闸；
 * - 证据行号**可回查定位**：点得回原始报文才算数。
 *
 * ── 两层替身 ────────────────────────────────────────────────────────────
 *
 * 1. **假模型口**（`fakeModel`）：只回结构，不走网络 —— 用来构造
 *    「模型给出坏结论」的各种形态（空证据、杜撰单号、越权判定）。
 * 2. **本地协议替身**（真 HTTP 服务）：用来验证**真实 ModelGateway**
 *    的出站报文与本模块的守门能接上（端到端那一条）。
 *
 * 替身只在测试数据层，产品代码里没有指向替身的开关或地址。
 */

const BUSINESS_KEY = 'JS20261209000042';
const GATEWAY_LOCATOR = 'tests/samples/gateway/gateway-2026-12-09.log:2';
const HIS_LOCATOR = 'v_biz_order:JS20261209000042';
const TICKET_LOCATOR = 'itsm_ticket:T20261105001';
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

/** 三类源齐备的判定输入。 */
function makeInput(overrides: Partial<VerdictEngineInput> = {}): VerdictEngineInput {
  return {
    event: makeEvent(),
    route_verdict: 'settled',
    business_key: BUSINESS_KEY,
    his_records: [
      {
        business_key: BUSINESS_KEY,
        status: '待提交',
        dept: '收费处',
        amount: 128.5,
        updated_at: '2026-12-09T03:20:00.000Z',
      },
    ],
    tickets: [
      {
        ticket_id: 'T20261105001',
        interface_code: 'IF_SETTLE_UPLOAD',
        created_at: '2026-11-05T08:00:00.000Z',
        description: '结算清单上传偶发失败，疑似目标库连接抖动',
        status: '已关闭',
      },
    ],
    dictionary: [{ name: '错误码语义', items: ['ORA-12541 → DB-UNREACHABLE（目标库不可达）'] }],
    interface_owner: '信息科接口集成岗',
    now: NOW,
    ...overrides,
  };
}

/** 一条合规的模型结论草案。 */
function draft(overrides: Partial<VerdictDraft> = {}): VerdictDraft {
  return {
    business_key: BUSINESS_KEY,
    verdict: 'queued',
    basis: ['E1'],
    evidence_ref: 'E1',
    confidence: 0.78,
    reason: '网关侧目标库不可达，单据尚未落地',
    ...overrides,
  };
}

/** 假模型口：只回结构，不走网络。 */
function fakeModel(verdicts: readonly VerdictDraft[]): VerdictModelPort {
  return {
    async complete(): Promise<ModelCallOutcome> {
      return {
        status: 'ok',
        verdicts: [...verdicts],
        content: JSON.stringify({ verdicts }),
        fatal: false,
        audit: createAudit({
          model: 'stub-model',
          base_url_host: '127.0.0.1:0',
          base_url_path: '/v1/chat/completions',
          item_count: verdicts.length,
          duration_ms: 1,
          degraded: false,
          prompt_version: CROSS_SOURCE_PROMPT_VERSION,
          called_at: NOW,
        }),
      };
    },
  };
}

/** 假模型口：模拟降级（模型不可达）。 */
function degradedModel(reason: string, fatal = false): VerdictModelPort {
  return {
    async complete(): Promise<ModelCallOutcome> {
      return {
        status: 'degraded',
        verdicts: [],
        content: '',
        degrade_reason: reason as never,
        degrade_detail: '模型端点不可达：已退回规则对账',
        fatal,
        audit: createAudit({
          model: 'stub-model',
          base_url_host: '127.0.0.1:0',
          base_url_path: '/v1/chat/completions',
          item_count: 0,
          duration_ms: 1,
          degraded: true,
          degrade_reason: reason as never,
          fatal,
          prompt_version: CROSS_SOURCE_PROMPT_VERSION,
          called_at: NOW,
        }),
      };
    },
  };
}

describe('归因判定内核 v1 · 跨源归因 + 守门 + 证据锚点', () => {
  it('跨源命中：结论挂上网关日志行与 HIS 视图行，字段名逐字对齐 spec.md §2.2', async () => {
    const engine = new VerdictEngine(
      fakeModel([draft({ basis: ['E1', 'E2'], evidence_ref: 'E1', confidence: 0.82 })]),
    );

    const result = await engine.attribute(makeInput());

    expect(result.status).toBe('ok');
    expect(result.verdicts).toHaveLength(1);
    const verdict = result.verdicts[0] as AttributionVerdict;

    // 字段名与 spec.md §2.2 的 AttributionVerdict 逐字一致。
    expect(Object.keys(verdict).sort()).toEqual([
      'basis',
      'business_key',
      'confidence',
      'evidence_refs',
      'reason',
      'verdict',
    ]);

    expect(verdict.business_key).toBe(BUSINESS_KEY);
    expect(verdict.verdict).toBe('queued');
    expect(verdict.confidence).toBeCloseTo(0.82);

    // 依据行换成**可回查定位串**（模型写的是证据编号）。
    expect(verdict.basis).toContain(GATEWAY_LOCATOR);
    expect(verdict.basis).toContain(HIS_LOCATOR);

    // 证据锚点：网关日志行 + HIS 视图行，各带来源、定位串、编码。
    const sources = verdict.evidence_refs.map((ref) => ref.source);
    expect(sources).toContain('gateway-log');
    expect(sources).toContain('his-view');
    for (const ref of verdict.evidence_refs) {
      expect(ref.locator.trim()).not.toBe('');
      expect(ref.snippet.trim()).not.toBe('');
    }

    // 守门报告：采纳、规则齐全。
    expect(result.guard.outcomes[0]?.adoption).toBe('adopted');
    expect(result.guard.outcomes[0]?.resend_allowed).toBe(false);
    expect(result.guard.gates.passed).toBe(true);
    expect(result.rejections).toHaveLength(0);
  });

  it('无证据结论：证据编号为空 / 指向不存在的编号 / 依据行为空 ⇒ 一律拒判并写明缺哪个字段', async () => {
    const cases: { model: VerdictDraft; missing: string }[] = [
      { model: draft({ evidence_ref: '' }), missing: '证据编号' },
      { model: draft({ evidence_ref: 'E99' }), missing: '证据编号 E99' },
      { model: draft({ basis: [] }), missing: '依据行' },
      { model: draft({ business_key: '' }), missing: '业务单号' },
    ];

    for (const item of cases) {
      const engine = new VerdictEngine(fakeModel([item.model]));
      const result = await engine.attribute(makeInput());

      expect(result.verdicts).toHaveLength(0);
      expect(result.rejections).toHaveLength(1);
      const rejection = result.rejections[0];
      expect(rejection?.verdict).toBe('reject');
      expect(rejection?.missing_fields.join(' ')).toContain(item.missing);
      expect(rejection?.reason).toContain('不放行');
      expect(result.guard.outcomes[0]?.adoption).toBe('rejected');
    }
  });

  it('守门未过（硬规则 R1 / R2）：事件定位不到具体哪一次调用 ⇒ 结论一律拒判', async () => {
    // R1：缺请求流水号 ⇒ 定位不到具体哪一次调用。
    const engine = new VerdictEngine(fakeModel([draft()]));
    const result = await engine.attribute(
      makeInput({ event: makeEvent({ request_serial: undefined }) }),
    );

    expect(result.verdicts).toHaveLength(0);
    expect(result.rejections).toHaveLength(1);
    expect(result.rejections[0]?.rules).toContain('R1');
    expect(result.rejections[0]?.reason).toContain('硬规则未过');
    expect(result.guard.gates.passed).toBe(false);
    expect(result.guard.gates.failed_rules).toContain('R1');
  });

  it('守门未过（硬规则 R3 / R4）：结论单缺责任岗位 ⇒ 语义结论降级为待人工，不放行为可执行动作', async () => {
    const engine = new VerdictEngine(fakeModel([draft()]));
    const result = await engine.attribute(
      makeInput({
        conclusion: {
          failed_step: '连接',
          affected_business_keys: [BUSINESS_KEY],
          suggested_action: '补发失败调用',
          // 故意不给 owner_role / due_at ⇒ R4 不过。
        },
      }),
    );

    expect(result.verdicts).toHaveLength(1);
    const verdict = result.verdicts[0] as AttributionVerdict;
    expect(verdict.verdict).toBe('queued');
    expect(result.guard.outcomes[0]?.adoption).toBe('downgraded');
    expect(result.guard.outcomes[0]?.rules).toContain('R4');
    expect(result.guard.outcomes[0]?.resend_allowed).toBe(false);
    expect(verdict.reason).toContain('降级为待人工');
    expect(result.rejections).toHaveLength(0);
  });

  it('补发三闸：模型说「要补发」也得先过闸 —— 无幂等键降级，闸全过才保留 needs_resend', async () => {
    // ① 无幂等键 ⇒ 幂等键闸不过 ⇒ 降级。
    const blocked = await new VerdictEngine(fakeModel([draft({ verdict: 'needs_resend' })])).attribute(
      makeInput(),
    );
    expect(blocked.verdicts[0]?.verdict).toBe('queued');
    expect(blocked.guard.outcomes[0]?.adoption).toBe('downgraded');
    expect(blocked.guard.outcomes[0]?.resend_allowed).toBe(false);
    expect(blocked.guard.resend_gates.find((gate) => gate.name === 'idempotency_key')?.passed).toBe(false);

    // ② 幂等键 + 版本一致 + 无已投递证据 ⇒ 三闸全过 ⇒ 保留 needs_resend。
    const allowed = await new VerdictEngine(fakeModel([draft({ verdict: 'needs_resend' })])).attribute(
      makeInput({
        resend_token: 'RS0b8d322e0fa8fe17',
        draft_version: 'v1-current',
        current_version: 'v1-current',
      }),
    );
    expect(allowed.verdicts[0]?.verdict).toBe('needs_resend');
    expect(allowed.guard.outcomes[0]?.adoption).toBe('adopted');
    expect(allowed.guard.outcomes[0]?.resend_allowed).toBe(true);
    expect(allowed.guard.resend_gates.every((gate) => gate.passed)).toBe(true);
  });

  it('证据行号可回查定位：结论挂的定位串必须能在本次证据集里回查到，且至少一条带行号', async () => {
    const engine = new VerdictEngine(fakeModel([draft({ basis: ['E1', 'E2'] })]));
    const result = await engine.attribute(makeInput());
    const verdict = result.verdicts[0] as AttributionVerdict;

    const known = new Map<string, EvidenceRef>(
      verdict.evidence_refs.map((ref) => [ref.locator, ref] as const),
    );
    const check = checkVerdictAnchors(verdict, known);
    expect(check.locatable).toBe(true);
    expect(check.unresolved).toHaveLength(0);
    expect(check.has_log_anchor).toBe(true);
    expect(check.resolvable.length).toBeGreaterThanOrEqual(2);

    // 回查不到的定位串必须被点出来。
    const firstRef = verdict.evidence_refs[0] as EvidenceRef;
    const broken: AttributionVerdict = {
      ...verdict,
      evidence_refs: [{ ...firstRef, locator: '不存在的文件.log:99' }],
    };
    const brokenCheck = checkVerdictAnchors(broken, known);
    expect(brokenCheck.locatable).toBe(false);
    expect(brokenCheck.unresolved).toContain('不存在的文件.log:99');
  });

  it('模型给出的单号不在候选集合内 ⇒ 视为杜撰，拒判', async () => {
    const engine = new VerdictEngine(fakeModel([draft({ business_key: 'JS20261209999999' })]));
    const result = await engine.attribute(makeInput());

    expect(result.verdicts).toHaveLength(0);
    expect(result.rejections[0]?.reason).toContain('不在候选集合');
    expect(result.rejections[0]?.rules).toContain('R6');
  });

  it('歧义事件：模型不能替人选归属（不取「最像的一个」）', async () => {
    const engine = new VerdictEngine(fakeModel([draft()]));
    const result = await engine.attribute(
      makeInput({
        route_verdict: 'ambiguous',
        business_key: undefined,
        candidate_business_keys: [BUSINESS_KEY, 'JY20261209000317'],
      }),
    );

    expect(result.verdicts).toHaveLength(0);
    expect(result.rejections[0]?.reason).toContain('多主事件');
    expect(result.rejections[0]?.reason).toContain('最像的一个');
  });

  it('模型不可达：降级、不产出任何结论、不推进业务状态', async () => {
    const engine = new VerdictEngine(degradedModel(DEGRADE_REASONS.MODEL_TIMEOUT));
    const result = await engine.attribute(makeInput());

    expect(result.status).toBe('degraded');
    expect(result.verdicts).toHaveLength(0);
    expect(result.rejections).toHaveLength(0);
    expect(result.degrade_reason).toBe(DEGRADE_REASONS.MODEL_TIMEOUT);
    expect(result.fatal).toBe(false);
    expect(result.audit.degraded).toBe(true);
    expect(result.guard.summary).toContain('模型不可达');
  });

  it('模型凭据无效（401 / 403）：停止自动路径，标 fatal', async () => {
    const engine = new VerdictEngine(degradedModel(DEGRADE_REASONS.MODEL_AUTH_INVALID, true));
    const result = await engine.attribute(makeInput());

    expect(result.status).toBe('degraded');
    expect(result.fatal).toBe(true);
    expect(result.degrade_reason).toBe(DEGRADE_REASONS.MODEL_AUTH_INVALID);
  });

  it('源不可用也要占位：提示里写明该源没有证据，模型不会把「没证据」当成「没事」', async () => {
    let captured = '';
    const engine = new VerdictEngine({
      async complete(input): Promise<ModelCallOutcome> {
        captured = input.sources?.map((group) => group.name).join(' / ') ?? '';
        expect(input.sources?.every((group) => group.slot !== undefined)).toBe(true);
        expect(input.sources?.find((group) => group.slot === 'B')?.unavailable).toBe(true);
        expect(input.sources?.find((group) => group.slot === 'C')?.unavailable).toBe(true);
        return fakeModel([]).complete(input);
      },
    });

    const result = await engine.attribute(
      makeInput({ his_records: [], tickets: [], his_unavailable_reason: '只读视图连不上' }),
    );

    expect(captured).toContain('HIS 只读视图');
    expect(result.status).toBe('ok');
    expect(result.verdicts).toHaveLength(0);
  });

  it('端到端：真 ModelGateway + 本地协议替身 ⇒ 出站报文带三段证据，结论过守门被采纳', async () => {
    const requests: string[] = [];
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    verdicts: [
                      {
                        business_key: BUSINESS_KEY,
                        verdict: 'queued',
                        basis: ['E1', 'E2'],
                        evidence_ref: 'E1',
                        confidence: 0.74,
                        reason: '目标库不可达，单据尚未落地',
                      },
                    ],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const gateway = new ModelGateway({
        base_url: `http://127.0.0.1:${port}/v1`,
        api_key: 'test-key-not-a-real-credential',
        model: 'stub-model',
        timeout_ms: 5_000,
        max_tokens: 2048,
      });
      const engine = new VerdictEngine(gateway);
      const result = await engine.attribute(makeInput());

      expect(requests).toHaveLength(1);
      const body = requests[0] ?? '';
      expect(body).toContain('【源A · 网关失败日志】');
      expect(body).toContain('【源B · HIS 只读视图】');
      expect(body).toContain('【源C · 院内工单历史】');
      expect(body).toContain(GATEWAY_LOCATOR);
      expect(body).toContain(HIS_LOCATOR);
      expect(body).toContain(TICKET_LOCATOR);

      expect(result.status).toBe('ok');
      expect(result.verdicts).toHaveLength(1);
      expect(result.verdicts[0]?.business_key).toBe(BUSINESS_KEY);
      expect(result.verdicts[0]?.basis).toContain(GATEWAY_LOCATOR);
      expect(result.audit.degraded).toBe(false);
      expect(result.audit.prompt_version).toBe(CROSS_SOURCE_PROMPT_VERSION);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
