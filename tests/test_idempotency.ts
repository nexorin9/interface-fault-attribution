import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  ITSM_BASE_URL_ENV,
  ITSM_TICKET_WRITE_PATH,
  ITSM_TOKEN_ENV,
  ItsmTicketClient,
  digestRequest,
  extractTicketId,
  validateOutboundRequest,
  type OutboundTicketRequest,
} from '../src/outbound/itsm-client.ts';
import {
  OUTBOUND_ERROR_CODES,
  OutboundHttpError,
  classifyOutboundError,
  describeOutboundFailure,
  shouldQueueForRetry,
  worthAutoRetrying,
  type OutboundErrorCode,
} from '../src/outbound/errors.ts';
import { InMemoryOutboundStore, toOutboundStore } from '../src/outbound/store.ts';

/**
 * 出站写回（ITSM `POST /api/v1/tickets`）的幂等与待重投队列。
 *
 * **测试替身只出现在本文件（测试数据层）**：产品代码里的 `ItsmTicketClient`
 * 是真的出站客户端（真 URL、真 `Authorization: Bearer`、真超时掐断、真退避），
 * 本文件用协议替身把失败路径逐一打出来，另有一组用**本地真实 HTTP 服务**
 * 跑通完整出站链路。
 *
 * 本文件锁住的三条纪律：
 *
 * 1. **同一 `event_fp` 只产生一张工单**（重复提交不再出站）；
 * 2. **送不出去的单子不许静默丢弃**（一律进待重投队列）；
 * 3. **重投沿用同一幂等键**（服务端去重后拿回同一个 `ticket_id`）。
 */

/** 记录一次出站请求。 */
interface CallRecord {
  url: string;
  method: string | undefined;
  authorization: string | undefined;
  contentType: string | undefined;
  body: unknown;
}

/** 造一个 JSON 响应。 */
function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/**
 * 协议替身：按脚本逐次回放响应。
 *
 * @param script 每一次调用要回的东西（函数或现成响应）
 */
function stubFetch(script: Array<(call: CallRecord) => Response | Promise<Response>>): {
  fetchImpl: typeof fetch;
  calls: CallRecord[];
} {
  const calls: CallRecord[] = [];
  let index = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: CallRecord = {
      url,
      method: init?.method,
      authorization: headers.Authorization,
      contentType: headers['Content-Type'],
      body,
    };
    calls.push(call);
    const step = script[Math.min(index, script.length - 1)];
    index += 1;
    if (step === undefined) throw new Error('协议替身：脚本已用尽');
    return step(call);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/** 永远挂着不出站的替身（等 AbortController 掐断）。 */
function hangingFetch(): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('The operation was aborted');
        error.name = 'AbortError';
        reject(error);
      });
    })) as unknown as typeof fetch;
}

/** 连不上的替身。 */
function failingFetch(message = 'fetch failed'): typeof fetch {
  return (async () => {
    throw new TypeError(message);
  }) as unknown as typeof fetch;
}

/** 一张合规的结论单。 */
function sheet(overrides: Partial<OutboundTicketRequest> = {}): OutboundTicketRequest {
  return {
    event_fp: '0b8d322e0fa8fe17',
    interface_code: 'IF_SETTLE_UPLOAD',
    affected_business_keys: ['JS20261209000042'],
    verdicts: [
      {
        business_key: 'JS20261209000042',
        verdict: 'needs_resend',
        basis: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
        evidence_ref: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
      },
    ],
    conclusion: '结算清单上传失败，连接被拒',
    suggested_action: '派单修复 + 补发结算清单',
    confirmed_by: '值班工程师张三',
    ...overrides,
  };
}

/** 建客户端（默认不真睡，凭据位显式给）。 */
function makeClient(
  fetchImpl: typeof fetch,
  store = new InMemoryOutboundStore(),
  extra: { timeout_ms?: number; max_retries?: number } = {},
): { client: ItsmTicketClient; store: InMemoryOutboundStore; sleeps: number[] } {
  const sleeps: number[] = [];
  const client = new ItsmTicketClient({
    base_url: 'http://itsm.example.local',
    token: 'real-token-123',
    fetch_impl: fetchImpl,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    store,
    ...extra,
  });
  return { client, store, sleeps };
}

describe('出站写回 · 幂等键与重复提交', () => {
  it('同一 event_fp 两次提交 ⇒ 同一 ticket_id 且出站仅一次', async () => {
    const { fetchImpl, calls } = stubFetch([() => jsonResponse({ code: '0', data: { ticket_id: 'TK-9001' } })]);
    const { client } = makeClient(fetchImpl);

    const first = await client.submit(sheet());
    const second = await client.submit(sheet());

    expect(first.status).toBe('dispatched');
    expect(first.ticket_id).toBe('TK-9001');
    expect(first.outbound_calls).toBe(1);
    expect(second.status).toBe('idempotent_hit');
    expect(second.ticket_id).toBe('TK-9001');
    expect(second.outbound_calls).toBe(0);
    // 出站只发生了一次：第二张工单 = 厂商被同一件事叫来两次。
    expect(calls.length).toBe(1);
  });

  it('幂等映射跨客户端实例仍然生效（本机不重复出站）', async () => {
    const store = new InMemoryOutboundStore();
    const first = stubFetch([() => jsonResponse({ code: '0', data: { ticket_id: 'TK-9002' } })]);
    const clientA = makeClient(first.fetchImpl, store).client;
    await clientA.submit(sheet());

    // 换一个新客户端实例（相当于重启应用），共用同一份本机台账。
    const second = stubFetch([() => jsonResponse({ code: '0', data: { ticket_id: 'TK-9999' } })]);
    const clientB = makeClient(second.fetchImpl, store).client;
    const outcome = await clientB.submit(sheet());

    expect(outcome.status).toBe('idempotent_hit');
    expect(outcome.ticket_id).toBe('TK-9002');
    expect(second.calls.length).toBe(0);
  });

  it('出站报文核对：POST /api/v1/tickets + Bearer + JSON + 字段规范八项', async () => {
    const { fetchImpl, calls } = stubFetch([() => jsonResponse({ code: '0', data: { ticket_id: 'TK-9003' } })]);
    const { client } = makeClient(fetchImpl);
    await client.submit(sheet({ resend_token: 'RS0b8d322e0fa8' }));

    const call = calls[0];
    expect(call?.method).toBe('POST');
    expect(call?.url).toBe(`http://itsm.example.local${ITSM_TICKET_WRITE_PATH}`);
    expect(call?.authorization).toBe('Bearer real-token-123');
    expect(call?.contentType).toBe('application/json');

    const body = call?.body as Record<string, unknown>;
    expect(body.event_fp).toBe('0b8d322e0fa8fe17');
    expect(body.interface_code).toBe('IF_SETTLE_UPLOAD');
    expect(body.affected_business_keys).toEqual(['JS20261209000042']);
    expect(body.conclusion).toBe('结算清单上传失败，连接被拒');
    expect(body.suggested_action).toBe('派单修复 + 补发结算清单');
    expect(body.confirmed_by).toBe('值班工程师张三');
    expect(body.resend_token).toBe('RS0b8d322e0fa8');
    expect(Array.isArray(body.verdicts)).toBe(true);
    expect((body.verdicts as unknown[]).length).toBe(1);
  });

  it('没有补发幂等键时请求体里不出现 resend_token（空串比没有更危险）', async () => {
    const { fetchImpl, calls } = stubFetch([() => jsonResponse({ code: '0', data: { ticket_id: 'TK-9004' } })]);
    const { client } = makeClient(fetchImpl);
    await client.submit(sheet({ resend_token: undefined }));
    const body = calls[0]?.body as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(body, 'resend_token')).toBe(false);
  });

  it('缺确认人 / 缺幂等键 / 缺接口编码 ⇒ 拒绝提交且不出站', async () => {
    const { fetchImpl, calls } = stubFetch([() => jsonResponse({ code: '0', data: { ticket_id: 'TK-9005' } })]);
    const { client } = makeClient(fetchImpl);

    const noConfirm = await client.submit(sheet({ confirmed_by: '  ' }));
    expect(noConfirm.status).toBe('rejected');
    expect(noConfirm.error_code).toBe(OUTBOUND_ERROR_CODES.REQUEST_INVALID);
    expect(noConfirm.error_class).toBe('invalid_request');

    const noKey = await client.submit(sheet({ event_fp: '' }));
    expect(noKey.error_code).toBe(OUTBOUND_ERROR_CODES.REQUEST_INVALID);

    const noInterface = await client.submit(sheet({ interface_code: '' }));
    expect(noInterface.error_code).toBe(OUTBOUND_ERROR_CODES.REQUEST_INVALID);

    expect(calls.length).toBe(0);
    expect(() => validateOutboundRequest(sheet({ confirmed_by: '' }))).toThrowError(OutboundHttpError);
  });

  it('派单记录写进本机台账：工单号 / 确认人 / 回执码 / 摘要', async () => {
    const { fetchImpl } = stubFetch([() => jsonResponse({ code: '0', data: { ticket_id: 'TK-9006' } })]);
    const { client, store } = makeClient(fetchImpl);
    await client.submit(sheet());

    const record = store.getDispatch('0b8d322e0fa8fe17');
    expect(record?.ticket_id).toBe('TK-9006');
    expect(record?.confirmed_by).toBe('值班工程师张三');
    expect(record?.receipt_code).toBe('0');
    expect(record?.request_digest).toBe(digestRequest(sheet()));
    expect(store.countDispatches()).toBe(1);
  });
});

describe('出站写回 · 回执错误码分类', () => {
  it('三档分类：可重试 / 不可重试 / 参数错误', () => {
    const retryable: OutboundErrorCode[] = [
      OUTBOUND_ERROR_CODES.RATE_LIMITED,
      OUTBOUND_ERROR_CODES.SERVER_ERROR,
      OUTBOUND_ERROR_CODES.TIMEOUT,
      OUTBOUND_ERROR_CODES.NETWORK_ERROR,
    ];
    const nonRetryable: OutboundErrorCode[] = [
      OUTBOUND_ERROR_CODES.CONFIG_MISSING,
      OUTBOUND_ERROR_CODES.AUTH_INVALID,
      OUTBOUND_ERROR_CODES.FORBIDDEN,
      OUTBOUND_ERROR_CODES.REQUEST_REJECTED,
      OUTBOUND_ERROR_CODES.RECEIPT_ERROR,
      OUTBOUND_ERROR_CODES.BAD_RESPONSE,
    ];
    for (const code of retryable) expect(classifyOutboundError(code)).toBe('retryable');
    for (const code of nonRetryable) expect(classifyOutboundError(code)).toBe('non_retryable');
    expect(classifyOutboundError(OUTBOUND_ERROR_CODES.REQUEST_INVALID)).toBe('invalid_request');
  });

  it('只有 429 与 5xx 允许自动重试；超时与连不上结果未知，不自动重试', () => {
    expect(worthAutoRetrying(OUTBOUND_ERROR_CODES.RATE_LIMITED)).toBe(true);
    expect(worthAutoRetrying(OUTBOUND_ERROR_CODES.SERVER_ERROR)).toBe(true);
    expect(worthAutoRetrying(OUTBOUND_ERROR_CODES.TIMEOUT)).toBe(false);
    expect(worthAutoRetrying(OUTBOUND_ERROR_CODES.NETWORK_ERROR)).toBe(false);
    expect(worthAutoRetrying(OUTBOUND_ERROR_CODES.AUTH_INVALID)).toBe(false);
    expect(worthAutoRetrying(OUTBOUND_ERROR_CODES.RECEIPT_ERROR)).toBe(false);
  });

  it('待重投队列只收「结果未知或服务端暂时不收」的失败', () => {
    expect(shouldQueueForRetry(OUTBOUND_ERROR_CODES.TIMEOUT)).toBe(true);
    expect(shouldQueueForRetry(OUTBOUND_ERROR_CODES.NETWORK_ERROR)).toBe(true);
    expect(shouldQueueForRetry(OUTBOUND_ERROR_CODES.RATE_LIMITED)).toBe(true);
    expect(shouldQueueForRetry(OUTBOUND_ERROR_CODES.SERVER_ERROR)).toBe(true);
    expect(shouldQueueForRetry(OUTBOUND_ERROR_CODES.AUTH_INVALID)).toBe(false);
    expect(shouldQueueForRetry(OUTBOUND_ERROR_CODES.RECEIPT_ERROR)).toBe(false);
    expect(shouldQueueForRetry(OUTBOUND_ERROR_CODES.REQUEST_INVALID)).toBe(false);
  });

  it('401 / 403 / 其它 4xx ⇒ 一次都不重试', async () => {
    for (const [status, code] of [
      [401, OUTBOUND_ERROR_CODES.AUTH_INVALID],
      [403, OUTBOUND_ERROR_CODES.FORBIDDEN],
      [404, OUTBOUND_ERROR_CODES.REQUEST_REJECTED],
    ] as const) {
      const { fetchImpl, calls } = stubFetch([() => jsonResponse({ message: 'no' }, status)]);
      const { client, store } = makeClient(fetchImpl);
      const outcome = await client.submit(sheet());
      expect(outcome.status).toBe('rejected');
      expect(outcome.error_code).toBe(code);
      expect(calls.length).toBe(1);
      expect(store.countPending('pending')).toBe(0);
      expect(store.countDispatches()).toBe(0);
    }
  });

  it('回执错误码（HTTP 200 但业务拒收）⇒ RECEIPT_ERROR，不重试也不进重投队列', async () => {
    const { fetchImpl, calls } = stubFetch([
      () => jsonResponse({ code: '5001', message: '接口未登记' }),
    ]);
    const { client, store } = makeClient(fetchImpl);
    const outcome = await client.submit(sheet());
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.RECEIPT_ERROR);
    expect(outcome.error_class).toBe('non_retryable');
    expect(calls.length).toBe(1);
    expect(store.countPending('pending')).toBe(0);
  });

  it('响应体不是合法 JSON / 回执成功却没给工单号 ⇒ BAD_RESPONSE', async () => {
    const badJson = stubFetch([() => new Response('not json', { status: 200 })]);
    const first = await makeClient(badJson.fetchImpl).client.submit(sheet());
    expect(first.error_code).toBe(OUTBOUND_ERROR_CODES.BAD_RESPONSE);

    const noTicket = stubFetch([() => jsonResponse({ code: '0', data: { message: 'ok' } })]);
    const second = await makeClient(noTicket.fetchImpl).client.submit(sheet());
    expect(second.error_code).toBe(OUTBOUND_ERROR_CODES.BAD_RESPONSE);
  });

  it('工单号兼容多种字段写法', () => {
    expect(extractTicketId({ data: { ticket_id: 'TK-1' } })).toBe('TK-1');
    expect(extractTicketId({ ticket_id: 'TK-2' })).toBe('TK-2');
    expect(extractTicketId({ data: { id: 42 } })).toBe('42');
    expect(extractTicketId({ ticket_no: 'TK-3' })).toBe('TK-3');
    expect(extractTicketId({ data: {} })).toBe('');
    expect(extractTicketId(null)).toBe('');
  });

  it('失败说明指名环境变量与处置动作，不含令牌', async () => {
    const { fetchImpl } = stubFetch([() => jsonResponse({ message: 'no' }, 401)]);
    const { client } = makeClient(fetchImpl);
    const outcome = await client.submit(sheet());
    expect(outcome.message).toContain(ITSM_TOKEN_ENV);
    expect(outcome.message).not.toContain('real-token-123');
    expect(describeOutboundFailure(OUTBOUND_ERROR_CODES.CONFIG_MISSING)).toContain(ITSM_BASE_URL_ENV);
  });
});

describe('出站写回 · 待重投队列', () => {
  it('超时 ⇒ 进待重投队列，不写幂等表（不知道工单号）', async () => {
    const { client, store } = makeClient(hangingFetch(), new InMemoryOutboundStore(), { timeout_ms: 40 });
    const outcome = await client.submit(sheet());
    expect(outcome.status).toBe('queued_for_retry');
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.TIMEOUT);
    expect(outcome.pending_id).toBeGreaterThan(0);
    expect(store.countPending('pending')).toBe(1);
    expect(store.countDispatches()).toBe(0);

    const pending = store.listPending('pending')[0];
    expect(pending?.event_fp).toBe('0b8d322e0fa8fe17');
    expect((JSON.parse(pending?.payload ?? '{}') as Record<string, unknown>).event_fp).toBe(
      '0b8d322e0fa8fe17',
    );
  });

  it('连不上 ⇒ 进待重投队列', async () => {
    const { client, store } = makeClient(failingFetch());
    const outcome = await client.submit(sheet());
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.NETWORK_ERROR);
    expect(outcome.status).toBe('queued_for_retry');
    expect(store.countPending('pending')).toBe(1);
  });

  it('5xx 退避重试用尽 ⇒ 进待重投队列（不静默丢弃）', async () => {
    const { fetchImpl, calls } = stubFetch([() => jsonResponse({ message: 'boom' }, 500)]);
    const { client, store, sleeps } = makeClient(fetchImpl);
    const outcome = await client.submit(sheet());
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.SERVER_ERROR);
    expect(outcome.status).toBe('queued_for_retry');
    expect(calls.length).toBe(3); // 首次 + 2 次退避重试
    expect(sleeps.length).toBe(2);
    expect(store.countPending('pending')).toBe(1);
  });

  it('429 退避后成功 ⇒ 派单成功且不进重投队列', async () => {
    const { fetchImpl, calls } = stubFetch([
      () => jsonResponse({ message: 'slow down' }, 429, { 'retry-after': '1' }),
      () => jsonResponse({ code: '0', data: { ticket_id: 'TK-9010' } }),
    ]);
    const { client, store, sleeps } = makeClient(fetchImpl);
    const outcome = await client.submit(sheet());
    expect(outcome.status).toBe('dispatched');
    expect(outcome.ticket_id).toBe('TK-9010');
    expect(calls.length).toBe(2);
    expect(sleeps[0]).toBe(1000); // Retry-After: 1 ⇒ 等 1000ms
    expect(store.countPending('pending')).toBe(0);
  });

  it('重投沿用同一幂等键 ⇒ 拿回同一个 ticket_id，不会多出一张工单', async () => {
    const store = new InMemoryOutboundStore();
    // 第一次提交超时（服务端其实已经建了单），重投时服务端按 event_fp 去重 ⇒ 同一个工单号。
    const first = stubFetch([() => new Response('slow', { status: 200 })]);
    const timeoutClient = makeClient(hangingFetch(), store, { timeout_ms: 40 }).client;
    const timedOut = await timeoutClient.submit(sheet());
    expect(timedOut.status).toBe('queued_for_retry');

    const retry = stubFetch([() => jsonResponse({ code: '0', data: { ticket_id: 'TK-9011' } })]);
    const retryClient = makeClient(retry.fetchImpl, store).client;
    const outcomes = await retryClient.retryPending('0b8d322e0fa8fe17');

    expect(outcomes.length).toBe(1);
    expect(outcomes[0]?.status).toBe('dispatched');
    expect(outcomes[0]?.ticket_id).toBe('TK-9011');
    expect(retry.calls.length).toBe(1);
    // 重投请求体里的幂等键与第一次完全一致。
    const body = retry.calls[0]?.body as Record<string, unknown>;
    expect(body.event_fp).toBe('0b8d322e0fa8fe17');
    // 队列条目标记为已重投成功。
    const resolved = store.listPending('resolved')[0];
    expect(resolved?.ticket_id).toBe('TK-9011');
    expect(resolved?.attempts).toBe(1);
  });

  it('重投成功后再次提交 ⇒ 幂等命中，不再出站', async () => {
    const store = new InMemoryOutboundStore();
    await makeClient(hangingFetch(), store, { timeout_ms: 40 }).client.submit(sheet());
    const retry = stubFetch([() => jsonResponse({ code: '0', data: { ticket_id: 'TK-9012' } })]);
    await makeClient(retry.fetchImpl, store).client.retryPending();

    const again = stubFetch([() => jsonResponse({ code: '0', data: { ticket_id: 'TK-9013' } })]);
    const outcome = await makeClient(again.fetchImpl, store).client.submit(sheet());
    expect(outcome.status).toBe('idempotent_hit');
    expect(outcome.ticket_id).toBe('TK-9012');
    expect(again.calls.length).toBe(0);
  });

  it('重投仍失败 ⇒ 留在队列里，attempts 累加，不丢', async () => {
    const store = new InMemoryOutboundStore();
    await makeClient(hangingFetch(), store, { timeout_ms: 40 }).client.submit(sheet());
    const retry = stubFetch([() => jsonResponse({ message: 'boom' }, 500)]);
    const outcomes = await makeClient(retry.fetchImpl, store).client.retryPending();
    expect(outcomes[0]?.ok).toBe(false);
    expect(store.countPending('pending')).toBe(1);
    expect(store.listPending('pending')[0]?.attempts).toBe(1);
  });

  it('任何没拿到工单号的提交都在队列里，一张都不许丢', async () => {
    const store = new InMemoryOutboundStore();
    const cases: Array<{ fetchImpl: typeof fetch; expected: OutboundErrorCode }> = [
      { fetchImpl: hangingFetch(), expected: OUTBOUND_ERROR_CODES.TIMEOUT },
      { fetchImpl: failingFetch(), expected: OUTBOUND_ERROR_CODES.NETWORK_ERROR },
    ];
    for (const item of cases) {
      const client = makeClient(item.fetchImpl, store, { timeout_ms: 40 }).client;
      const outcome = await client.submit(sheet({ event_fp: `fp-${item.expected}` }));
      expect(outcome.error_code).toBe(item.expected);
    }
    expect(store.countPending('pending')).toBe(2);
    expect(store.countDispatches()).toBe(0);
  });
});

describe('出站写回 · 凭据位与真实出站', () => {
  it('凭据位缺失 ⇒ CONFIG_MISSING 并指名变量名，不出站', async () => {
    const { fetchImpl, calls } = stubFetch([() => jsonResponse({ code: '0' })]);
    const client = new ItsmTicketClient({ base_url: 'http://itsm.example.local', fetch_impl: fetchImpl });
    const previous = process.env[ITSM_TOKEN_ENV];
    delete process.env[ITSM_TOKEN_ENV];
    try {
      const outcome = await client.submit(sheet());
      expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.CONFIG_MISSING);
      expect(outcome.message).toContain(ITSM_TOKEN_ENV);
      expect(calls.length).toBe(0);
    } finally {
      if (previous !== undefined) process.env[ITSM_TOKEN_ENV] = previous;
    }
  });

  it('本地真实 HTTP 服务跑通完整出站链路', async () => {
    const received: Array<{ url: string; method: string; auth: string; body: Record<string, unknown> }> = [];
    const server: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        received.push({
          url: req.url ?? '',
          method: req.method ?? '',
          auth: req.headers.authorization ?? '',
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: '0', data: { ticket_id: 'TK-REAL-0001' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const client = new ItsmTicketClient({
        base_url: `http://127.0.0.1:${port}`,
        token: 'real-token-123',
      });
      const outcome = await client.submit(sheet());
      expect(outcome.status).toBe('dispatched');
      expect(outcome.ticket_id).toBe('TK-REAL-0001');
      expect(received.length).toBe(1);
      expect(received[0]?.url).toBe(ITSM_TICKET_WRITE_PATH);
      expect(received[0]?.method).toBe('POST');
      expect(received[0]?.auth).toBe('Bearer real-token-123');
      expect(received[0]?.body.event_fp).toBe('0b8d322e0fa8fe17');
      expect(received[0]?.body.confirmed_by).toBe('值班工程师张三');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('台账适配器可承载幂等映射与待重投队列', async () => {
    const store = toOutboundStore({
      getOutboundDispatch: () => undefined,
      putOutboundDispatch: () => undefined,
      countOutboundDispatches: () => 0,
      enqueuePendingOutbound: () => 7,
      listPendingOutbound: () => [],
      updatePendingOutbound: () => undefined,
      countPendingOutbound: () => 0,
      writeMaskAuditHits: () => undefined,
    });
    expect(store.enqueuePending({ event_fp: 'x', payload: '{}', reason: 'r', error_code: 'TIMEOUT', now: 't' })).toBe(7);
  });
});
