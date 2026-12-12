import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEGRADE_REASONS,
} from '../src/core/rules/degrade.ts';
import {
  ModelConfigError,
  ModelGateway,
  resolveModelConfig,
  MODEL_ENV_VARS,
} from '../src/core/model/gateway.ts';
import {
  assertNoSensitiveContent,
  formatAuditLine,
  toAuditRow,
  type ModelCallAudit,
} from '../src/core/model/audit.ts';
import { PROMPT_VERSION, buildVerdictPrompt } from '../src/core/model/prompts.ts';
import {
  parseVerdictContent,
  validateVerdictPayload,
  VERDICT_SCHEMA_VERSION,
} from '../src/core/model/schema.ts';

/**
 * ModelGateway 的协议兼容性测试（归因判定内核 M2 · 任务 17）。
 *
 * ── 替身放在测试数据层 ──────────────────────────────────────────────────
 *
 * 这里起一个**本地 HTTP 服务**当协议替身：它真的收 POST、真的读请求体、
 * 真的按 HTTP 状态码回话。测的不是「我 mock 出来的返回值」，
 * 而是「我发出去的请求体、请求头、状态码处理**符不符合 OpenAI-compatible 协议**」。
 *
 * 替身只在测试里出现：产品代码里没有任何指向替身的开关或地址。
 *
 * ── 覆盖的五种情形（任务书要求）────────────────────────────────────────
 *
 * 成功 / 超时 / 401 / 5xx / 结构化不合法；另加：重试后通过、429、
 * `response_format` 不被支持时的兼容回退、4xx 端点拒绝、配置缺失指名报错、
 * 审计不落患者内容、单一模型出口。
 */

const API_KEY = 'test-key-not-a-real-credential';
const BUSINESS_KEY = 'JS20261209000042';
const LOCATOR = 'tests/samples/gateway/gateway-2026-12-09.log:2';

/** 替身收到的一次请求。 */
interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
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
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      res.on('error', () => {
        // 客户端超时断开后服务端仍会写 —— 忽略 EPIPE，测试不因此失败。
      });
      respond(recorded, res, requests.length - 1);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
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
function chatResponse(
  content: string,
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } = {
    prompt_tokens: 120,
    completion_tokens: 45,
    total_tokens: 165,
  },
): string {
  return JSON.stringify({
    id: 'chatcmpl-stub',
    object: 'chat.completion',
    model: 'stub-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage,
  });
}

/** 一份合规的结论 payload。 */
function validPayload(): string {
  return JSON.stringify({
    verdicts: [
      {
        business_key: BUSINESS_KEY,
        verdict: 'needs_resend',
        basis: ['E1'],
        evidence_ref: 'E1',
        confidence: 0.82,
        reason: '结算清单上传时目标库不可达，单据尚未落地',
      },
      {
        business_key: 'JY20261209000317',
        verdict: 'queued',
        basis: ['E2'],
        evidence_ref: 'E2',
        confidence: 0.55,
        reason: '接口在途中，落地状态未知',
      },
    ],
  });
}

/** 一次调用的输入。 */
function makeInput() {
  return {
    interface_code: 'IF_SETTLE_UPLOAD',
    error_code: 'ORA-12541',
    request_serial: 'REQ20261209000123',
    occurred_at: '2026-12-09T03:14:22.000Z',
    candidate_business_keys: [BUSINESS_KEY, 'JY20261209000317'],
    evidence: [
      {
        source: '网关失败日志',
        locator: LOCATOR,
        text: '2026-12-09 03:14:22 ERROR iface=IF_SETTLE_UPLOAD biz=JS20261209000042 ORA-12541',
      },
      {
        source: 'HIS 只读视图',
        locator: 'v_biz_order:JS20261209000042',
        text: '业务单号 JS20261209000042 状态=待提交 科室=收费处',
      },
    ],
    dictionary: [
      { name: '错误码语义', items: ['ORA-12541 → DB-UNREACHABLE（目标库不可达）'] },
    ],
  };
}

/** 起一个替身 + 网关。 */
async function withStub(
  respond: (req: RecordedRequest, res: ServerResponse, callIndex: number) => void,
  timeout_ms = 5_000,
): Promise<{ stub: Stub; gateway: ModelGateway }> {
  const stub = await startStub(respond);
  const gateway = new ModelGateway(
    {
      base_url: stub.baseUrl,
      api_key: API_KEY,
      model: 'stub-model',
      timeout_ms,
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

describe('ModelGateway · 协议兼容性与错误语义', () => {
  it('成功：拿到合规结论，审计元数据齐全，出站请求符合 OpenAI-compatible 协议', async () => {
    const { stub, gateway } = await withStub((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatResponse(validPayload()));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    expect(outcome.status).toBe('ok');
    expect(outcome.verdicts).toHaveLength(2);
    expect(outcome.verdicts[0]?.business_key).toBe(BUSINESS_KEY);
    expect(outcome.verdicts[0]?.verdict).toBe('needs_resend');
    expect(outcome.verdicts[0]?.evidence_ref).toBe('E1');
    expect(outcome.verdicts[0]?.confidence).toBeCloseTo(0.82);
    expect(outcome.fatal).toBe(false);

    // 出站请求：方法、路径、鉴权头、请求体字段。
    const sent = stub.requests[0];
    expect(stub.requests).toHaveLength(1);
    expect(sent?.method).toBe('POST');
    expect(sent?.path).toBe('/v1/chat/completions');
    expect(sent?.headers['authorization']).toBe(`Bearer ${API_KEY}`);
    expect(String(sent?.headers['content-type'])).toContain('application/json');

    const body = JSON.parse(sent?.body ?? '{}') as Record<string, any>;
    expect(body['model']).toBe('stub-model');
    expect(body['temperature']).toBe(0);
    expect(body['response_format']).toEqual({ type: 'json_object' });
    expect(body['messages']).toHaveLength(2);
    expect(body['messages'][0].role).toBe('system');
    expect(body['messages'][1].role).toBe('user');
    // 用户提示里必须带上证据编号与定位串，模型才有东西可引用。
    expect(body['messages'][1].content).toContain('E1');
    expect(body['messages'][1].content).toContain(LOCATOR);
    expect(body['messages'][1].content).toContain(BUSINESS_KEY);

    // 审计元数据：模型 / 主机名 / 条数 / 耗时 / token / 是否降级 / 模板版本。
    const audit = outcome.audit;
    expect(audit.model).toBe('stub-model');
    expect(audit.base_url_host).toContain('127.0.0.1');
    expect(audit.base_url_path).toBe('/v1/chat/completions');
    expect(audit.item_count).toBe(2);
    expect(audit.duration_ms).toBeGreaterThanOrEqual(0);
    expect(audit.usage.total_tokens).toBe(165);
    expect(audit.degraded).toBe(false);
    expect(audit.prompt_version).toBe(PROMPT_VERSION);
    expect(audit.retry_count).toBe(0);
    expect(audit.http_status).toBe(200);
  });

  it('超时：降级为 MODEL_TIMEOUT，且不做自动重试（只出站一次）', async () => {
    const { stub, gateway } = await withStub((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(chatResponse(validPayload()));
      }, 1_200);
    }, 200);
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    expect(outcome.status).toBe('degraded');
    expect(outcome.degrade_reason).toBe(DEGRADE_REASONS.MODEL_TIMEOUT);
    expect(outcome.fatal).toBe(false);
    expect(outcome.verdicts).toHaveLength(0);
    expect(outcome.audit.degraded).toBe(true);
    expect(outcome.audit.retry_count).toBe(0);
    expect(stub.requests).toHaveLength(1);
  });

  it('401 / 403：明确报「模型凭据无效」并停止自动路径', async () => {
    for (const status of [401, 403]) {
      const { stub, gateway } = await withStub((_req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      });
      opened.push(stub);

      const outcome = await gateway.complete(makeInput());

      expect(outcome.status).toBe('degraded');
      expect(outcome.degrade_reason).toBe(DEGRADE_REASONS.MODEL_AUTH_INVALID);
      expect(outcome.fatal).toBe(true);
      expect(outcome.degrade_detail).toContain('模型凭据无效');
      expect(outcome.degrade_detail).toContain(MODEL_ENV_VARS.API_KEY);
      expect(outcome.verdicts).toHaveLength(0);
      expect(outcome.audit.fatal).toBe(true);
      expect(outcome.audit.http_status).toBe(status);
    }
  });

  it('5xx / 429：降级为 MODEL_SERVER_ERROR，不停止自动路径', async () => {
    for (const status of [500, 503, 429]) {
      const { stub, gateway } = await withStub((_req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream busy' } }));
      });
      opened.push(stub);

      const outcome = await gateway.complete(makeInput());

      expect(outcome.status).toBe('degraded');
      expect(outcome.degrade_reason).toBe(DEGRADE_REASONS.MODEL_SERVER_ERROR);
      expect(outcome.fatal).toBe(false);
      expect(outcome.audit.http_status).toBe(status);
      expect(stub.requests).toHaveLength(1);
    }
  });

  it('结构化不合法：重试 1 次后降级为 MODEL_SCHEMA_INVALID，且不放行半成品', async () => {
    const { stub, gateway } = await withStub((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatResponse('这不是 JSON，是我的一段解释。'));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    expect(outcome.status).toBe('degraded');
    expect(outcome.degrade_reason).toBe(DEGRADE_REASONS.MODEL_SCHEMA_INVALID);
    expect(outcome.fatal).toBe(false);
    expect(outcome.verdicts).toHaveLength(0);
    expect(outcome.audit.retry_count).toBe(1);
    expect(stub.requests).toHaveLength(2);
    expect(outcome.degrade_detail).toContain('JSON');
  });

  it('重试一次后通过：第二次给出合规结论，重试时把校验错误回灌给模型', async () => {
    const { stub, gateway } = await withStub((_req, res, callIndex) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (callIndex === 0) {
        res.end(chatResponse(JSON.stringify({ verdicts: [{ business_key: '', verdict: 'settled' }] })));
        return;
      }
      res.end(chatResponse(validPayload()));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    expect(outcome.status).toBe('ok');
    expect(outcome.verdicts).toHaveLength(2);
    expect(outcome.audit.retry_count).toBe(1);
    expect(stub.requests).toHaveLength(2);

    const retryBody = JSON.parse(stub.requests[1]?.body ?? '{}') as Record<string, any>;
    expect(retryBody['messages'][1].content).toContain('上一轮输出的校验反馈');
  });

  it('端点不支持 response_format：自动去掉该字段重发一次（协议兼容，不是降级）', async () => {
    const { stub, gateway } = await withStub((req, res, callIndex) => {
      if (callIndex === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: "response_format is not supported" } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatResponse(validPayload()));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    expect(outcome.status).toBe('ok');
    expect(stub.requests).toHaveLength(2);
    const first = JSON.parse(stub.requests[0]?.body ?? '{}') as Record<string, any>;
    const second = JSON.parse(stub.requests[1]?.body ?? '{}') as Record<string, any>;
    expect(first['response_format']).toBeDefined();
    expect(second['response_format']).toBeUndefined();
  });

  it('端点拒绝请求（4xx 且非鉴权）：停自动路径，并指名配置变量', async () => {
    const { stub, gateway } = await withStub((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'no such model' } }));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());

    expect(outcome.status).toBe('degraded');
    expect(outcome.degrade_reason).toBe(DEGRADE_REASONS.MODEL_REQUEST_REJECTED);
    expect(outcome.fatal).toBe(true);
    expect(outcome.degrade_detail).toContain(MODEL_ENV_VARS.BASE_URL);
    expect(outcome.degrade_detail).toContain(MODEL_ENV_VARS.NAME);
  });

  it('配置缺失：抛 ModelConfigError 并指名变量名；非法超时回退默认值', () => {
    let caught: unknown;
    try {
      resolveModelConfig({});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ModelConfigError);
    const missing = (caught as ModelConfigError).missing;
    expect(missing).toContain(MODEL_ENV_VARS.BASE_URL);
    expect(missing).toContain(MODEL_ENV_VARS.API_KEY);
    expect(missing).toContain(MODEL_ENV_VARS.NAME);
    expect((caught as Error).message).toContain('CF_MODEL_BASE_URL');

    const config = resolveModelConfig({
      [MODEL_ENV_VARS.BASE_URL]: 'https://model.example/v1/',
      [MODEL_ENV_VARS.API_KEY]: 'k',
      [MODEL_ENV_VARS.NAME]: 'm',
      [MODEL_ENV_VARS.TIMEOUT_MS]: '不是数字',
    });
    expect(config.base_url).toBe('https://model.example/v1');
    expect(config.timeout_ms).toBe(30_000);
  });

  it('审计里不落模型正文、证据正文、业务单号与凭据', async () => {
    const { stub, gateway } = await withStub((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatResponse(validPayload()));
    });
    opened.push(stub);

    const outcome = await gateway.complete(makeInput());
    const audit = outcome.audit;
    const serialized = JSON.stringify(audit);

    expect(serialized).not.toContain('这不是');
    expect(serialized).not.toContain('收费处');
    expect(serialized).not.toContain(API_KEY);
    expect(serialized).not.toContain(BUSINESS_KEY);
    expect(() =>
      assertNoSensitiveContent(audit, [
        '2026-12-09 03:14:22 ERROR iface=IF_SETTLE_UPLOAD',
        '收费处',
        BUSINESS_KEY,
        API_KEY,
      ]),
    ).not.toThrow();

    // 反过来：审计里真的混进了禁止内容时，体检要拦下来。
    const polluted = { ...audit, leaked: '收费处' } as ModelCallAudit;
    expect(() => assertNoSensitiveContent(polluted, ['收费处'])).toThrow();

    // 审计行与日志行：字段固定、便于落库与 grep。
    const row = toAuditRow(audit);
    expect(row.degraded).toBe(0);
    expect(row.total_tokens).toBe(165);
    expect(row.prompt_version).toBe(PROMPT_VERSION);
    expect(row.degrade_reason).toBeNull();
    expect(JSON.parse(formatAuditLine(audit)).event).toBe('model.call');
  });

  it('单一模型出口：只有 gateway.ts 拼 chat/completions，且不引厂商 SDK', () => {
    const root = join(__dirname, '..', 'src');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (name.endsWith('.ts') || name.endsWith('.tsx')) files.push(full);
      }
    };
    walk(root);

    const withEndpoint = files.filter((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        // 注释里提到端点路径不算「拼端点」；只看真正的代码行。
        .filter((line) => {
          const trimmed = line.trim();
          return !trimmed.startsWith('*') && !trimmed.startsWith('//') && !trimmed.startsWith('/*');
        })
        .some((line) => line.includes('chat/completions')),
    );
    expect(withEndpoint.map((f) => f.replace(root, ''))).toEqual(['/core/model/gateway.ts']);

    const pkg = JSON.parse(readFileSync(join(root, '..', 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(deps.filter((d) => /openai|anthropic|langchain|llamaindex/i.test(d))).toEqual([]);
  });

  it('schema 校验：枚举越界 / 置信度越界 / 依据行为空 ⇒ 不合规', () => {
    // `verdict/2` = 任务 23 的强约束版本（证据编号须在证据集内 + 逐条拒答）。
    // schema 口径变了，版本号必须跟着变 —— 否则事后无法解释「这轮为什么判得不一样」。
    expect(VERDICT_SCHEMA_VERSION).toBe('verdict/2');

    const bad = parseVerdictContent(
      JSON.stringify({
        verdicts: [
          {
            business_key: BUSINESS_KEY,
            verdict: 'looks_fine',
            basis: [],
            evidence_ref: '',
            confidence: 1.7,
          },
        ],
      }),
    );
    expect(bad.ok).toBe(false);
    expect(bad.parsed_count).toBe(1);
    const paths = bad.issues.map((issue) => issue.path);
    expect(paths).toContain('verdicts[0].verdict');
    expect(paths).toContain('verdicts[0].basis');
    expect(paths).toContain('verdicts[0].evidence_ref');
    expect(paths).toContain('verdicts[0].confidence');

    // 顶层形状不对 ⇒ 不合规（这是「结构化输出不合规」的典型形态）。
    expect(validateVerdictPayload({ foo: 1 }).ok).toBe(false);
    expect(validateVerdictPayload(null).ok).toBe(false);
    expect(validateVerdictPayload('nope').ok).toBe(false);

    // 合规的载荷（含空数组：这次失败影响不到已知单据也是合法回答）。
    expect(validateVerdictPayload({ verdicts: [] }).ok).toBe(true);
    expect(parseVerdictContent(JSON.stringify({ verdicts: [] })).ok).toBe(true);
  });

  it('提示模板：版本号存在、证据编号连续、禁止临床措辞', () => {
    expect(PROMPT_VERSION).toMatch(/^attribution-verdict\/\d{4}-\d{2}-\d{2}\.v\d+$/);

    const built = buildVerdictPrompt(makeInput());
    expect(built.evidence.map((item) => item.id)).toEqual(['E1', 'E2']);
    expect(built.system).toContain('禁止给出诊断');
    expect(built.system).toContain('治疗');
    expect(built.system).toContain('用药');
    expect(built.system).toContain('处方');
    expect(built.system).not.toMatch(/请给出诊断|建议用药|处方建议|临床建议/);
    expect(built.user).toContain('候选业务单号集合');
    expect(built.prompt_version).toBe(PROMPT_VERSION);
  });
});
