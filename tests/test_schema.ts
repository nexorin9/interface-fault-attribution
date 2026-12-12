import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createAudit } from '../src/core/model/audit.ts';
import { ModelGateway, type ModelCallOutcome } from '../src/core/model/gateway.ts';
import { VerdictEngine, type VerdictEngineInput } from '../src/core/attribution/verdict.ts';
import {
  buildSchemaFeedback,
  parseVerdictContent,
  SCHEMA_RULES,
  validateVerdictPayload,
  VERDICT_ITEM_JSON_SCHEMA,
  VERDICT_SCHEMA_VERSION,
} from '../src/core/model/schema.ts';
import { DEGRADE_REASONS } from '../src/core/rules/degrade.ts';
import type { FailureEvent } from '../src/core/types.ts';

/**
 * 结构化输出的强约束 + 一次重试 + 逐条拒答（归因判定内核 M2 · 任务 23）。
 *
 * ── 测的是什么 ──────────────────────────────────────────────────────────
 *
 * 不是「模型返回什么我就写什么」，而是**模型返回的东西能不能站住**：
 *
 * - 强约束：枚举越界 / 置信度越界 / 单号为空 / 证据编号缺失或杜撰 ⇒ 该条拒答；
 * - 一次重试：校验错误**回灌**给模型（模型得知道哪儿错了），重试次数进审计；
 * - 拒答策略：重试后仍不合法 ⇒ **该条**拒答并写明缺哪个字段，**其余合法条目照常采纳**；
 * - 部分成功：模型只给了一部分结论 ⇒ 缺失的部分按拒答处理，**不得臆造**。
 *
 * ── 替身放在测试数据层 ──────────────────────────────────────────────────
 *
 * 本文件起一个**本地 HTTP 服务**当协议替身：它真的收 POST、真的回 HTTP。
 * 测的是「发出去的请求体符不符合协议」与「回来的东西被不被拦得住」，
 * 不是「我 mock 出来的返回值」。替身只在测试里出现，产品代码里没有指向它的开关。
 */

const API_KEY = 'test-key-not-a-real-credential';
const KEY_A = 'JS20261209000042';
const KEY_B = 'JY20261209000317';
const LOCATOR = 'tests/samples/gateway/gateway-2026-12-09.log:2';

/** 替身收到的一次请求。 */
interface RecordedRequest {
  method: string;
  path: string;
  body: string;
}

/** 替身句柄。 */
interface Stub {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

/** 起一个本地协议替身。 */
async function startStub(
  respond: (req: RecordedRequest, res: ServerResponse, callIndex: number) => void,
): Promise<Stub> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const recorded: RecordedRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      res.on('error', () => {
        // 客户端超时断开后服务端仍会写 —— 忽略 EPIPE，测试不因此失败。
      });
      respond(recorded, res, requests.length - 1);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** 拼一份 OpenAI-compatible 响应体。 */
function chatResponse(content: string): string {
  return JSON.stringify({
    id: 'chatcmpl-stub',
    object: 'chat.completion',
    model: 'stub-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
  });
}

/** 一条合规的结论条目。 */
function goodItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    business_key: KEY_A,
    verdict: 'queued',
    basis: ['E1'],
    evidence_ref: 'E1',
    confidence: 0.78,
    reason: '目标库不可达，单据尚未落地',
    ...overrides,
  };
}

/** 一次调用的输入（两条证据 ⇒ 证据集为 E1 / E2）。 */
function makeInput() {
  return {
    interface_code: 'IF_SETTLE_UPLOAD',
    error_code: 'ORA-12541',
    request_serial: 'REQ20261209000123',
    occurred_at: '2026-12-09T03:14:22.000Z',
    candidate_business_keys: [KEY_A, KEY_B],
    evidence: [
      {
        source: '网关失败日志',
        locator: LOCATOR,
        text: '2026-12-09 03:14:22 ERROR iface=IF_SETTLE_UPLOAD biz=JS20261209000042 ORA-12541',
      },
      {
        source: 'HIS 只读视图',
        locator: 'v_biz_order:JS20261209000042',
        text: '业务单号 JS20261209000042 状态=待提交',
      },
    ],
  };
}

/** 起一个替身 + 网关。 */
async function withStub(
  respond: (req: RecordedRequest, res: ServerResponse, callIndex: number) => void,
): Promise<{ stub: Stub; gateway: ModelGateway }> {
  const stub = await startStub(respond);
  const gateway = new ModelGateway(
    {
      base_url: stub.baseUrl,
      api_key: API_KEY,
      model: 'stub-model',
      timeout_ms: 5_000,
      max_tokens: 2048,
    },
    {},
  );
  return { stub, gateway };
}

const opened: Stub[] = [];
afterEach(async () => {
  while (opened.length > 0) {
    const stub = opened.pop();
    if (stub) await stub.close();
  }
});

describe('结论 schema · 强约束 + 一次重试 + 逐条拒答（任务 23）', () => {
  it('合法输出通过：字段齐备、枚举在内、置信度在区间内、证据编号在证据集内', () => {
    const result = parseVerdictContent(
      JSON.stringify({ verdicts: [goodItem(), goodItem({ business_key: KEY_B, evidence_ref: 'E2' })] }),
      { evidence_ids: ['E1', 'E2'], candidate_business_keys: [KEY_A, KEY_B] },
    );

    expect(result.ok).toBe(true);
    expect(result.structural_failure).toBe(false);
    expect(result.verdicts).toHaveLength(2);
    expect(result.rejections).toHaveLength(0);
    expect(result.parsed_count).toBe(2);
    expect(result.verdicts[0]?.business_key).toBe(KEY_A);
    expect(result.verdicts[0]?.confidence).toBeCloseTo(0.78);
  });

  it('枚举越界被拒：判定分类不在五个词内 ⇒ 该条拒答并写明越界值', () => {
    const result = parseVerdictContent(
      JSON.stringify({ verdicts: [goodItem({ verdict: 'looks_fine' })] }),
      { evidence_ids: ['E1', 'E2'] },
    );

    expect(result.ok).toBe(false);
    expect(result.verdicts).toHaveLength(0);
    expect(result.rejections).toHaveLength(1);
    const rejection = result.rejections[0];
    expect(rejection?.verdict).toBe('reject');
    expect(rejection?.rules).toContain(SCHEMA_RULES.VERDICT_ENUM);
    expect(rejection?.reason).toContain('looks_fine');
    expect(result.issues.map((issue) => issue.path)).toContain('verdicts[0].verdict');
  });

  it('置信度越界被拒：>1 与 <0 都拒，写明越界值', () => {
    for (const confidence of [1.7, -0.2]) {
      const result = parseVerdictContent(
        JSON.stringify({ verdicts: [goodItem({ confidence })] }),
        { evidence_ids: ['E1', 'E2'] },
      );
      expect(result.verdicts).toHaveLength(0);
      expect(result.rejections).toHaveLength(1);
      expect(result.rejections[0]?.rules).toContain(SCHEMA_RULES.CONFIDENCE_RANGE);
      expect(result.rejections[0]?.reason).toContain(String(confidence));
    }
  });

  it('业务单号为空 / 依据行为空 / 证据编号缺失 ⇒ 各自被拒并指名缺哪个字段', () => {
    const cases: { item: Record<string, unknown>; rule: string; field: string }[] = [
      { item: goodItem({ business_key: '' }), rule: SCHEMA_RULES.BUSINESS_KEY_EMPTY, field: 'business_key' },
      { item: goodItem({ basis: [] }), rule: SCHEMA_RULES.BASIS_EMPTY, field: 'basis' },
      { item: goodItem({ evidence_ref: '' }), rule: SCHEMA_RULES.EVIDENCE_REF_MISSING, field: 'evidence_ref' },
    ];

    for (const item of cases) {
      const result = parseVerdictContent(JSON.stringify({ verdicts: [item] }), {
        evidence_ids: ['E1', 'E2'],
      });
      expect(result.verdicts).toHaveLength(0);
      expect(result.rejections).toHaveLength(1);
      expect(result.rejections[0]?.rules).toContain(item.rule);
      expect(result.rejections[0]?.missing_fields.join(' ')).toContain(item.field);
    }
  });

  it('证据编号不在证据集内被拒：模型编的编号点不回原始报文', () => {
    const result = parseVerdictContent(
      JSON.stringify({ verdicts: [goodItem({ evidence_ref: 'E9', basis: ['E9'] })] }),
      { evidence_ids: ['E1', 'E2'] },
    );

    expect(result.verdicts).toHaveLength(0);
    expect(result.rejections).toHaveLength(1);
    expect(result.rejections[0]?.rules).toContain(SCHEMA_RULES.EVIDENCE_REF_UNKNOWN);
    expect(result.rejections[0]?.reason).toContain('E9');
    expect(result.rejections[0]?.evidence_refs).toEqual(['E9']);
  });

  it('强约束声明是机器可读的：枚举、必填字段、置信度区间与实现一致', () => {
    expect(VERDICT_SCHEMA_VERSION).toBe('verdict/2');
    expect(VERDICT_ITEM_JSON_SCHEMA.type).toBe('object');
    expect(VERDICT_ITEM_JSON_SCHEMA.required).toEqual(
      expect.arrayContaining(['business_key', 'verdict', 'basis', 'evidence_ref', 'confidence']),
    );
    expect(VERDICT_ITEM_JSON_SCHEMA.properties.verdict.enum).toEqual(
      expect.arrayContaining(['settled', 'queued', 'needs_resend', 'orphan', 'reject']),
    );
    expect(VERDICT_ITEM_JSON_SCHEMA.properties.confidence.minimum).toBe(0);
    expect(VERDICT_ITEM_JSON_SCHEMA.properties.confidence.maximum).toBe(1);
    expect(VERDICT_ITEM_JSON_SCHEMA.properties.evidence_ref.pattern).toBe('^E\\d+$');
  });

  it('候选单号集合开关：默认不在 schema 层判杜撰（S7 默认关），显式打开才拒', () => {
    // 三条结论：两条在候选集合内、一条不在（模型杜撰的单号）。
    const payload = JSON.stringify({
      verdicts: [
        goodItem(),
        goodItem({ business_key: KEY_B, evidence_ref: 'E2' }),
        goodItem({ business_key: 'ZZ00000000000000', evidence_ref: 'E2' }),
      ],
    });

    const off = validateVerdictPayload(JSON.parse(payload), {
      evidence_ids: ['E1', 'E2'],
      candidate_business_keys: [KEY_A, KEY_B],
    });
    expect(off.verdicts).toHaveLength(3);
    expect(off.rejections).toHaveLength(0);
    expect(off.missing_candidates).toEqual([]);

    const on = validateVerdictPayload(JSON.parse(payload), {
      evidence_ids: ['E1', 'E2'],
      candidate_business_keys: [KEY_A, KEY_B],
      enforce_candidate_set: true,
    });
    expect(on.verdicts).toHaveLength(2);
    expect(on.rejections).toHaveLength(1);
    expect(on.rejections[0]?.rules).toContain(SCHEMA_RULES.CANDIDATE_NOT_IN_SET);
    expect(on.rejections[0]?.business_key).toBe('ZZ00000000000000');
  });

  it('重试一次后通过：校验错误回灌进第二次请求，重试次数进审计', async () => {
    const { stub, gateway } = await withStub((_req, res, callIndex) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (callIndex === 0) {
        res.end(chatResponse(JSON.stringify({ verdicts: [goodItem({ confidence: 1.7 })] })));
        return;
      }
      res.end(chatResponse(JSON.stringify({ verdicts: [goodItem()] })));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    expect(outcome.status).toBe('ok');
    expect(outcome.verdicts).toHaveLength(1);
    expect(outcome.audit.retry_count).toBe(1);
    expect(outcome.audit.rejected_count).toBe(0);
    expect(stub.requests).toHaveLength(2);

    // 回灌：错误信息与「上一轮输出的校验反馈」段都进了第二次请求。
    const retryBody = JSON.parse(stub.requests[1]?.body ?? '{}') as Record<string, any>;
    const userText = String(retryBody['messages'][1].content);
    expect(userText).toContain('上一轮输出的校验反馈');
    expect(userText).toContain('verdicts[0].confidence');
    expect(userText).toContain('1.7');
  });

  it('两次不合法则该条拒答：其余合法条目照常采纳（部分成功，不放行半成品）', async () => {
    const payload = JSON.stringify({
      verdicts: [goodItem(), goodItem({ business_key: KEY_B, evidence_ref: 'E2', confidence: 4.2 })],
    });
    const { stub, gateway } = await withStub((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatResponse(payload));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    // 部分成功：一条合法条目被采纳，一条被拒答。
    expect(outcome.status).toBe('ok');
    expect(outcome.verdicts).toHaveLength(1);
    expect(outcome.verdicts[0]?.business_key).toBe(KEY_A);
    expect(outcome.rejections).toHaveLength(1);
    const rejection = outcome.rejections?.[0];
    expect(rejection?.business_key).toBe(KEY_B);
    expect(rejection?.verdict).toBe('reject');
    expect(rejection?.rules).toContain(SCHEMA_RULES.CONFIDENCE_RANGE);
    expect(rejection?.reason).toContain('4.2');
    expect(outcome.audit.retry_count).toBe(1);
    expect(outcome.audit.rejected_count).toBe(1);
    expect(outcome.audit.degraded).toBe(false);
    expect(stub.requests).toHaveLength(2);
  });

  it('全部条目不合法 ⇒ 降级 MODEL_SCHEMA_INVALID：宁可不放行，也不放半成品', async () => {
    const { stub, gateway } = await withStub((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatResponse(JSON.stringify({ verdicts: [goodItem({ verdict: 'looks_fine' })] })));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    expect(outcome.status).toBe('degraded');
    expect(outcome.degrade_reason).toBe(DEGRADE_REASONS.MODEL_SCHEMA_INVALID);
    expect(outcome.verdicts).toHaveLength(0);
    expect(outcome.fatal).toBe(false);
    expect(outcome.audit.degraded).toBe(true);
    // 逐条原因写进降级说明：事后能看出「模型这轮错在哪」。
    expect(outcome.degrade_detail).toContain('looks_fine');
    expect(stub.requests).toHaveLength(2);
  });

  it('结构性失败（正文不是 JSON）⇒ 降级 MODEL_SCHEMA_INVALID', async () => {
    const { stub, gateway } = await withStub((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatResponse('这不是 JSON，是我的一段解释。'));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    expect(outcome.status).toBe('degraded');
    expect(outcome.degrade_reason).toBe(DEGRADE_REASONS.MODEL_SCHEMA_INVALID);
    expect(outcome.verdicts).toHaveLength(0);
    expect(outcome.audit.retry_count).toBe(1);
    expect(stub.requests).toHaveLength(2);
  });

  it('部分成功（部分条目不合法）⇒ 合法条目照常采纳，不合法条目逐条拒答', async () => {
    const payload = JSON.stringify({
      verdicts: [goodItem(), goodItem({ business_key: KEY_B, evidence_ref: 'E2', verdict: 'nope' })],
    });
    const { stub, gateway } = await withStub((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatResponse(payload));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    expect(outcome.status).toBe('ok');
    expect(outcome.verdicts.map((item) => item.business_key)).toEqual([KEY_A]);
    expect(outcome.rejections?.map((item) => item.business_key)).toEqual([KEY_B]);
    expect(outcome.rejections?.[0]?.rules).toContain(SCHEMA_RULES.VERDICT_ENUM);
  });

  it('缺失的候选单号按拒答处理：模型没给结论的单号不臆造，转人工', () => {
    const result = parseVerdictContent(JSON.stringify({ verdicts: [goodItem()] }), {
      evidence_ids: ['E1', 'E2'],
      candidate_business_keys: [KEY_A, KEY_B],
    });

    expect(result.verdicts).toHaveLength(1);
    expect(result.missing_candidates).toEqual([KEY_B]);
    expect(result.rejections).toHaveLength(1);
    const rejection = result.rejections[0];
    expect(rejection?.business_key).toBe(KEY_B);
    expect(rejection?.rules).toContain(SCHEMA_RULES.MISSING_CANDIDATE);
    expect(rejection?.reason).toContain('不得臆造');
  });

  it('模型明确回答「都不受影响」（空数组）⇒ 不算缺失，不产生拒答', () => {
    const result = parseVerdictContent(JSON.stringify({ verdicts: [] }), {
      evidence_ids: ['E1', 'E2'],
      candidate_business_keys: [KEY_A, KEY_B],
    });

    expect(result.ok).toBe(true);
    expect(result.verdicts).toHaveLength(0);
    expect(result.rejections).toHaveLength(0);
    expect(result.missing_candidates).toEqual([]);
  });

  it('回灌内容带上逐条拒答的原因：模型得知道「这条已经被拒了」', () => {
    const result = parseVerdictContent(
      JSON.stringify({ verdicts: [goodItem({ confidence: 4.2 })] }),
      { evidence_ids: ['E1', 'E2'] },
    );
    const feedback = buildSchemaFeedback(result);

    expect(feedback.length).toBeGreaterThan(0);
    expect(feedback.join('\n')).toContain('verdicts[0].confidence');
    expect(feedback.join('\n')).toContain('该条拒答');
  });

  it('判定内核把 schema 拒答并进「待人工」清单：缺什么、缺哪一条，机器写清楚了', async () => {
    const event: FailureEvent = {
      event_fp: '0b8d322e0fa8fe17',
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209000123',
      error_code: 'ORA-12541',
      occurred_at: '2026-12-09T03:14:22.000Z',
      business_keys: [KEY_A],
      evidence_refs: [
        {
          source: 'gateway-log',
          locator: LOCATOR,
          snippet: '2026-12-09 03:14:22 ERROR iface=IF_SETTLE_UPLOAD biz=JS20261209000042 err=ORA-12541',
          encoding: 'utf-8',
        },
      ],
    };
    const input: VerdictEngineInput = {
      event,
      route_verdict: 'settled',
      business_key: KEY_A,
      his_records: [{ business_key: KEY_A, status: '待提交' }],
    };

    const engine = new VerdictEngine({
      async complete(): Promise<ModelCallOutcome> {
        return {
          status: 'ok',
          verdicts: [],
          rejections: [
            {
              path: 'verdicts[0]',
              business_key: KEY_A,
              verdict: 'reject',
              reason: '模型结论结构不合法（S2）：verdicts[0].confidence 置信度 4.2 越界 —— 该条拒答，不放行',
              missing_fields: ['confidence'],
              rules: [SCHEMA_RULES.CONFIDENCE_RANGE],
              evidence_refs: ['E1'],
            },
          ],
          content: '',
          fatal: false,
          audit: createAudit({
            model: 'stub-model',
            base_url_host: '127.0.0.1:0',
            base_url_path: '/v1/chat/completions',
            item_count: 0,
            duration_ms: 1,
            degraded: false,
            prompt_version: 'cross-source/2026-12-10.v2',
            rejected_count: 1,
            called_at: '2026-12-10T04:00:00.000Z',
          }),
        };
      },
    });

    const result = await engine.attribute(input);

    expect(result.status).toBe('ok');
    expect(result.verdicts).toHaveLength(0);
    expect(result.rejections).toHaveLength(1);
    expect(result.rejections[0]?.verdict).toBe('reject');
    expect(result.rejections[0]?.rules).toContain(SCHEMA_RULES.CONFIDENCE_RANGE);
    expect(result.rejections[0]?.missing_fields).toContain('confidence');
    expect(result.guard.outcomes[0]?.adoption).toBe('rejected');
    expect(result.guard.summary).toContain('schema 拒答 1');
  });
});
