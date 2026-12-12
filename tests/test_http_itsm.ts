import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  ITSM_ADAPTER_ID,
  ITSM_BASE_URL_ENV,
  ITSM_DEFAULT_MAX_RECORDS,
  ITSM_FILE_LABEL,
  ITSM_LOCATOR_PREFIX,
  ITSM_TICKETS_PATH,
  ITSM_TOKEN_ENV,
  ItsmAdapter,
  isSuccessReceipt,
  normalizeCreatedAt,
  normalizeTicket,
  readReceiptCode,
  type ItsmTicketRecord,
} from '../src/adapters/http-itsm/index.ts';
import {
  ITSM_ERROR_CODES,
  ItsmHttpError,
  classifyHttpStatus,
  parseRetryAfter,
  worthRetrying,
} from '../src/adapters/http-itsm/errors.ts';
import type { AdapterWarning, RawRecord } from '../src/adapters/types.ts';
import type { ItsmTicketRecord as VerdictItsmTicketRecord } from '../src/core/attribution/verdict.ts';

/**
 * 院内 ITSM 工单历史适配层（取数形态③）的边界用例。
 *
 * **测试替身只出现在本文件（测试数据层）**：产品代码里的 `ItsmAdapter`
 * 是真的出站客户端（真 URL、真 `Authorization: Bearer`、真 `Retry-After`、
 * 真 `AbortController` 超时），本文件用协议替身把失败路径逐一打出来，
 * 另有一组用**本地真实 HTTP 服务**跑通完整出站链路。
 *
 * 五类必测失败路径（spec.md §2.1）：
 * 回执错误码 / 超时 / 部分成功 / 401 / 429。
 */

/** 记录一次出站请求。 */
interface CallRecord {
  url: string;
  authorization: string | undefined;
  accept: string | undefined;
  method: string | undefined;
}

/** 造一个 JSON 响应。 */
function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

/** 造一个文本响应。 */
function textResponse(text: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(text, { status, headers });
}

/**
 * 协议替身：按脚本逐次回放响应。
 *
 * @param script 每一次调用要回的东西（函数或现成响应）。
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
    const call: CallRecord = {
      url,
      authorization: headers.Authorization,
      accept: headers.Accept,
      method: init?.method,
    };
    calls.push(call);
    const step = script[Math.min(index, script.length - 1)];
    index += 1;
    if (step === undefined) throw new Error('协议替身：脚本已用尽');
    return step(call);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/** 收集告警。 */
function collectWarnings(): { warnings: AdapterWarning[]; on_warn: (w: AdapterWarning) => void } {
  const warnings: AdapterWarning[] = [];
  return { warnings, on_warn: (w) => warnings.push(w) };
}

/** 取第一个元素（不存在就当场报错，测试里不接受 undefined 静默通过）。 */
function first<T>(items: readonly T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error('期望至少有一个元素，实际为空');
  return item;
}

/** 一页工单。 */
function pageOf(tickets: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { code: '0', message: 'ok', data: tickets, ...extra };
}

/** 一条工单。 */
function ticket(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ticket_id: 'TK-2026-1209-0001',
    interface_code: 'IF_SETTLE_UPLOAD',
    created_at: '2026-12-09T08:12:33+08:00',
    description: '结算清单晚上传不上去，收费那边说结算清单没收到。',
    status: 'closed',
    ...overrides,
  };
}

describe('ITSM 取数：错误码分类与重试纪律', () => {
  it('HTTP 状态码映射到明确错误码', () => {
    expect(classifyHttpStatus(401)).toBe(ITSM_ERROR_CODES.AUTH_INVALID);
    expect(classifyHttpStatus(403)).toBe(ITSM_ERROR_CODES.FORBIDDEN);
    expect(classifyHttpStatus(429)).toBe(ITSM_ERROR_CODES.RATE_LIMITED);
    expect(classifyHttpStatus(500)).toBe(ITSM_ERROR_CODES.SERVER_ERROR);
    expect(classifyHttpStatus(404)).toBe(ITSM_ERROR_CODES.REQUEST_REJECTED);
  });

  it('只重试「值得再试」的错误：429 / 5xx / 网络 / 超时', () => {
    expect(worthRetrying(ITSM_ERROR_CODES.RATE_LIMITED)).toBe(true);
    expect(worthRetrying(ITSM_ERROR_CODES.SERVER_ERROR)).toBe(true);
    expect(worthRetrying(ITSM_ERROR_CODES.NETWORK_ERROR)).toBe(true);
    expect(worthRetrying(ITSM_ERROR_CODES.TIMEOUT)).toBe(true);
    // 凭据类错误重试没有意义：错令牌不会因为再试一次变对。
    expect(worthRetrying(ITSM_ERROR_CODES.AUTH_INVALID)).toBe(false);
    expect(worthRetrying(ITSM_ERROR_CODES.FORBIDDEN)).toBe(false);
    expect(worthRetrying(ITSM_ERROR_CODES.REQUEST_REJECTED)).toBe(false);
    expect(worthRetrying(ITSM_ERROR_CODES.RECEIPT_ERROR)).toBe(false);
  });

  it('Retry-After 两种写法都认：秒数与 HTTP 日期', () => {
    expect(parseRetryAfter('30', Date.now())).toBe(30_000);
    const now = Date.parse('2026-12-09T08:00:00Z');
    expect(parseRetryAfter('Wed, 09 Dec 2026 08:00:20 GMT', now)).toBe(20_000);
    // 认不出来 ⇒ undefined，由调用方改用指数退避。
    expect(parseRetryAfter('稍后', Date.now())).toBeUndefined();
    expect(parseRetryAfter(undefined, Date.now())).toBeUndefined();
  });

  it('回执码：认全成功写法，认不出的一律当失败', () => {
    expect(isSuccessReceipt('0')).toBe(true);
    expect(isSuccessReceipt('200')).toBe(true);
    expect(isSuccessReceipt('OK')).toBe(true);
    expect(isSuccessReceipt('success')).toBe(true);
    expect(isSuccessReceipt('E_DENY')).toBe(false);
    expect(isSuccessReceipt('')).toBe(false);
  });

  it('回执码读取兼容多种字段名', () => {
    expect(readReceiptCode({ code: '0' })).toBe('0');
    expect(readReceiptCode({ receipt_code: 'E_DENY' })).toBe('E_DENY');
    expect(readReceiptCode({ receiptCode: 'E_X' })).toBe('E_X');
    expect(readReceiptCode({ error_code: 'E_Y' })).toBe('E_Y');
    expect(readReceiptCode({ status: 'E_Z' })).toBe('E_Z');
    expect(readReceiptCode({})).toBe('');
  });
});

describe('ITSM 取数：凭据位', () => {
  it('缺根地址 ⇒ CONFIG_MISSING 并指名环境变量', async () => {
    const adapter = new ItsmAdapter({ base_url: '', token: 'tok' });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.error_code).toBe(ITSM_ERROR_CODES.CONFIG_MISSING);
    expect(probe.message).toContain(ITSM_BASE_URL_ENV);
  });

  it('缺令牌 ⇒ CONFIG_MISSING 并指名环境变量', async () => {
    const adapter = new ItsmAdapter({ base_url: 'http://itsm.intranet', token: '' });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.error_code).toBe(ITSM_ERROR_CODES.CONFIG_MISSING);
    expect(probe.message).toContain(ITSM_TOKEN_ENV);
  });

  it('根地址不是合法绝对地址 ⇒ 明确报错而不是静默换默认', async () => {
    const adapter = new ItsmAdapter({ base_url: 'itsm.intranet/api', token: 'tok' });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.error_code).toBe(ITSM_ERROR_CODES.REQUEST_REJECTED);
    expect(probe.message).toContain(ITSM_BASE_URL_ENV);
  });

  it('令牌不出现在任何错误信息里', async () => {
    const secret = 'super-secret-token-9281';
    const { fetchImpl } = stubFetch([() => textResponse('nope', 401)]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: secret,
      fetch_impl: fetchImpl,
      max_retries: 0,
    });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(JSON.stringify(probe)).not.toContain(secret);
    expect(probe.message).toContain(ITSM_TOKEN_ENV);
  });
});

describe('ITSM 取数：正常翻页', () => {
  it('按接口约定翻页取完，产出统一记录', async () => {
    const { fetchImpl, calls } = stubFetch([
      () =>
        jsonResponse(
          pageOf([ticket({ ticket_id: 'TK-1' }), ticket({ ticket_id: 'TK-2' })], {
            page: 1,
            page_size: 2,
            total: 3,
            has_more: true,
          }),
        ),
      () =>
        jsonResponse(
          pageOf([ticket({ ticket_id: 'TK-3' })], {
            page: 2,
            page_size: 2,
            total: 3,
            has_more: false,
          }),
        ),
    ]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      page_size: 2,
    });

    const result = await adapter.loadTickets();
    expect(result.tickets.map((t) => t.ticket_id)).toEqual(['TK-1', 'TK-2', 'TK-3']);
    expect(result.records).toHaveLength(3);
    expect(result.stats.pages).toBe(2);
    expect(result.stats.fetched).toBe(3);
    expect(result.stats.mapped).toBe(3);
    expect(result.stats.truncated).toBe(false);
    expect(result.stats.partial).toBe(false);

    // 出站请求核对：路径、分页参数、凭据头。
    expect(calls).toHaveLength(2);
    expect(first(calls).url).toContain(`${ITSM_TICKETS_PATH}?`);
    expect(first(calls).url).toContain('page=1');
    expect(first(calls).url).toContain('page_size=2');
    expect(first(calls).authorization).toBe('Bearer tok');
    expect(first(calls).method).toBe('GET');
    expect(calls[1]?.url).toContain('page=2');
  });

  it('查询条件按接口约定下推（interface_code / 时间窗）', async () => {
    const { fetchImpl, calls } = stubFetch([() => jsonResponse(pageOf([]))]);
    const adapter = new ItsmAdapter({ base_url: 'http://itsm.intranet', token: 'tok', fetch_impl: fetchImpl });
    await adapter.loadTickets({
      view_query: {
        interface_code: 'IF_SETTLE_UPLOAD',
        window_start: '2026-12-09T00:00:00+08:00',
        window_end: '2026-12-10T00:00:00+08:00',
      },
    });
    expect(first(calls).url).toContain('interface_code=IF_SETTLE_UPLOAD');
    expect(first(calls).url).toContain('created_after=');
    expect(first(calls).url).toContain('created_before=');
  });

  it('load() 按端口契约产出 RawRecord', async () => {
    const { fetchImpl } = stubFetch([() => jsonResponse(pageOf([ticket()], { total: 1, has_more: false }))]);
    const adapter = new ItsmAdapter({ base_url: 'http://itsm.intranet', token: 'tok', fetch_impl: fetchImpl });
    const collected: RawRecord[] = [];
    for await (const record of adapter.load()) collected.push(record);
    expect(collected).toHaveLength(1);
    expect(first(collected).source).toBe(ITSM_ADAPTER_ID);
    expect(first(collected).file_label).toBe(ITSM_FILE_LABEL);
    expect(first(collected).fields.ticket_id).toBe('TK-2026-1209-0001');
    expect(first(collected).fields.description).toContain('结算清单');
    expect(first(collected).request_serial).toBe('');
    expect(first(collected).error_code).toBe('');
    expect(first(collected).encoding).toBe('utf-8');
    expect(first(collected).line_no).toBe(1);
  });

  it('产出形状与判定内核的工单记录逐字段对齐（跨源拼接可直接用）', async () => {
    const { fetchImpl } = stubFetch([() => jsonResponse(pageOf([ticket()], { total: 1, has_more: false }))]);
    const adapter = new ItsmAdapter({ base_url: 'http://itsm.intranet', token: 'tok', fetch_impl: fetchImpl });
    const result = await adapter.loadTickets();
    // 编译期断言：适配器产出的记录可原样喂给判定内核的工单记录类型。
    const asVerdictRecord: VerdictItsmTicketRecord = first(result.tickets);
    expect(asVerdictRecord.ticket_id).toBe('TK-2026-1209-0001');
    expect(asVerdictRecord.locator?.startsWith(ITSM_LOCATOR_PREFIX)).toBe(true);
  });
});

describe('ITSM 取数：401 / 403（不重试）', () => {
  it('401 ⇒ AUTH_INVALID，一次都不重试', async () => {
    const { fetchImpl, calls } = stubFetch([() => textResponse('unauthorized', 401)]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'bad-token',
      fetch_impl: fetchImpl,
      max_retries: 3,
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({
      code: ITSM_ERROR_CODES.AUTH_INVALID,
      http_status: 401,
    });
    expect(calls).toHaveLength(1);
  });

  it('403 ⇒ FORBIDDEN，一次都不重试', async () => {
    const { fetchImpl, calls } = stubFetch([() => textResponse('forbidden', 403)]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 3,
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({ code: ITSM_ERROR_CODES.FORBIDDEN });
    expect(calls).toHaveLength(1);
  });

  it('401 时说明里写明「换令牌」与「另两路不受影响」', async () => {
    const { fetchImpl } = stubFetch([() => textResponse('unauthorized', 401)]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'bad',
      fetch_impl: fetchImpl,
      max_retries: 0,
    });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.message).toContain(ITSM_TOKEN_ENV);
    expect(probe.message).toContain('网关日志');
  });
});

describe('ITSM 取数：429 退避', () => {
  it('429 带 Retry-After ⇒ 按 Retry-After 退避后重试成功', async () => {
    const { fetchImpl, calls } = stubFetch([
      () => textResponse('too many', 429, { 'retry-after': '2' }),
      () => jsonResponse(pageOf([ticket()], { total: 1, has_more: false })),
    ]);
    const delays: number[] = [];
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 3,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const result = await adapter.loadTickets();
    expect(result.tickets).toHaveLength(1);
    expect(calls).toHaveLength(2);
    // Retry-After: 2 ⇒ 退避 2000ms（受退避上限约束）。
    expect(delays).toEqual([2000]);
    expect(result.stats.retries).toBe(1);
  });

  it('429 无 Retry-After ⇒ 指数退避（500ms → 1000ms → 2000ms）', async () => {
    const { fetchImpl, calls } = stubFetch([
      () => textResponse('too many', 429),
      () => textResponse('too many', 429),
      () => jsonResponse(pageOf([ticket()], { total: 1, has_more: false })),
    ]);
    const delays: number[] = [];
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 3,
      backoff_base_ms: 500,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    await adapter.loadTickets();
    expect(calls).toHaveLength(3);
    expect(delays).toEqual([500, 1000]);
  });

  it('退避用尽 ⇒ 标该源不可用（RATE_LIMITED），不无限打', async () => {
    const { fetchImpl, calls } = stubFetch([() => textResponse('too many', 429)]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 2,
      sleep: async () => {},
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({ code: ITSM_ERROR_CODES.RATE_LIMITED });
    // 首次 + 2 次重试 = 3 次，不多打。
    expect(calls).toHaveLength(3);
  });

  it('退避时长受上限约束（不会因为 Retry-After 很大而一直等）', async () => {
    const delays: number[] = [];
    const { fetchImpl } = stubFetch([() => textResponse('too many', 429, { 'retry-after': '86400' })]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 1,
      backoff_max_ms: 30_000,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({ code: ITSM_ERROR_CODES.RATE_LIMITED });
    expect(delays).toEqual([30_000]);
  });
});

describe('ITSM 取数：超时与网络故障', () => {
  it('单次往返超时 ⇒ TIMEOUT（AbortController 真的把请求掐掉）', async () => {
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('The operation was aborted');
          error.name = 'AbortError';
          reject(error);
        });
      })) as unknown as typeof fetch;
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      timeout_ms: 30,
      max_retries: 0,
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({ code: ITSM_ERROR_CODES.TIMEOUT });
  });

  it('连不上 ⇒ NETWORK_ERROR（不是「查不到」）', async () => {
    const fetchImpl = (async () => {
      throw new Error('ECONNREFUSED 10.0.0.9:443');
    }) as unknown as typeof fetch;
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 0,
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({ code: ITSM_ERROR_CODES.NETWORK_ERROR });
  });
});

describe('ITSM 取数：回执错误码与响应结构', () => {
  it('HTTP 200 但回执表示失败 ⇒ RECEIPT_ERROR，并带回执码', async () => {
    const { fetchImpl, calls } = stubFetch([
      () => jsonResponse({ code: 'E_AUTH_EXPIRED', message: '会话已过期', data: [] }),
    ]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 3,
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({
      code: ITSM_ERROR_CODES.RECEIPT_ERROR,
      receipt_code: 'E_AUTH_EXPIRED',
    });
    // 回执错误不是「临时性拒绝」⇒ 不重试。
    expect(calls).toHaveLength(1);
  });

  it('success=false ⇒ RECEIPT_ERROR', async () => {
    const { fetchImpl } = stubFetch([() => jsonResponse({ success: false, data: [] })]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 0,
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({ code: ITSM_ERROR_CODES.RECEIPT_ERROR });
  });

  it('响应体不是合法 JSON ⇒ BAD_RESPONSE', async () => {
    const { fetchImpl } = stubFetch([() => textResponse('<html>502</html>')]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 0,
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({ code: ITSM_ERROR_CODES.BAD_RESPONSE });
  });

  it('响应体里找不到工单数组 ⇒ BAD_RESPONSE（不静默当空结果）', async () => {
    const { fetchImpl } = stubFetch([() => jsonResponse({ code: '0', message: 'ok' })]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 0,
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({ code: ITSM_ERROR_CODES.BAD_RESPONSE });
  });
});

describe('ITSM 取数：部分成功与截断', () => {
  it('某一页失败但已取到数据 ⇒ 保留已取数据并标「部分成功」，不整批丢弃', async () => {
    const { fetchImpl, calls } = stubFetch([
      () => jsonResponse(pageOf([ticket({ ticket_id: 'TK-1' })], { total: 5, has_more: true })),
      () => textResponse('boom', 500),
    ]);
    const { warnings, on_warn } = collectWarnings();
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 0,
      page_size: 1,
    });
    const result = await adapter.loadTickets({ on_warn });
    expect(result.records).toHaveLength(1);
    expect(result.stats.partial).toBe(true);
    expect(result.stats.error_code).toBe(ITSM_ERROR_CODES.SERVER_ERROR);
    expect(result.stats.partial_reason).toContain('5xx');
    expect(warnings.some((w) => w.code === ITSM_ERROR_CODES.PAGE_FAILED)).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('第一页就失败 ⇒ 明确报错（源不可用不伪装成「没有工单」）', async () => {
    const { fetchImpl } = stubFetch([() => textResponse('boom', 500)]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_retries: 0,
    });
    await expect(adapter.loadTickets()).rejects.toMatchObject({ code: ITSM_ERROR_CODES.SERVER_ERROR });
  });

  it('取到上限且仍有后续页 ⇒ 标「已截断」', async () => {
    const { fetchImpl } = stubFetch([
      () => jsonResponse(pageOf([ticket({ ticket_id: 'TK-1' }), ticket({ ticket_id: 'TK-2' })], { total: 99, has_more: true })),
      () => jsonResponse(pageOf([ticket({ ticket_id: 'TK-3' })], { total: 99, has_more: true })),
    ]);
    const { warnings, on_warn } = collectWarnings();
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_records: 2,
      page_size: 2,
    });
    const result = await adapter.loadTickets({ on_warn });
    expect(result.records).toHaveLength(2);
    expect(result.stats.truncated).toBe(true);
    expect(result.stats.max_records).toBe(2);
    expect(warnings.some((w) => w.code === 'RESULT_TRUNCATED')).toBe(true);
  });

  it('取完且没有后续页 ⇒ 不标截断', async () => {
    const { fetchImpl } = stubFetch([
      () => jsonResponse(pageOf([ticket({ ticket_id: 'TK-1' })], { total: 1, has_more: false })),
    ]);
    const adapter = new ItsmAdapter({
      base_url: 'http://itsm.intranet',
      token: 'tok',
      fetch_impl: fetchImpl,
      max_records: 100,
    });
    const result = await adapter.loadTickets();
    expect(result.stats.truncated).toBe(false);
    expect(result.stats.max_records).toBe(100);
    expect(ITSM_DEFAULT_MAX_RECORDS).toBeGreaterThan(0);
  });
});

describe('ITSM 取数：字段归一与脏工单', () => {
  it('工单字段名兼容多种写法', () => {
    const record = normalizeTicket({
      id: 'TK-9',
      interfaceCode: 'IF_HIS_SYNC',
      create_time: '2026-12-09 08:12:33',
      desc: '检验结果没回传',
      state: 'open',
    });
    expect(record.ticket_id).toBe('TK-9');
    expect(record.interface_code).toBe('IF_HIS_SYNC');
    expect(record.status).toBe('open');
    expect(record.description).toBe('检验结果没回传');
    expect(record.created_at).toBe('2026-12-09T08:12:33.000+08:00');
  });

  it('创建时间认三种现场写法', () => {
    expect(normalizeCreatedAt('2026-12-09T08:12:33+08:00')).toBe('2026-12-09T08:12:33.000+08:00');
    expect(normalizeCreatedAt('2026-12-09 08:12:33')).toBe('2026-12-09T08:12:33.000+08:00');
    expect(normalizeCreatedAt('2026-12-09T08:12:33')).toBe('2026-12-09T08:12:33.000+08:00');
    expect(normalizeCreatedAt('不是时间')).toBeUndefined();
  });

  it('缺工单号 ⇒ 跳过该条并计数，其余照常产出（warn-and-continue）', async () => {
    const { fetchImpl } = stubFetch([
      () =>
        jsonResponse(
          pageOf([{ interface_code: 'IF_X', created_at: '2026-12-09T08:12:33+08:00' }, ticket({ ticket_id: 'TK-2' })], {
            total: 2,
            has_more: false,
          }),
        ),
    ]);
    const { warnings, on_warn } = collectWarnings();
    const adapter = new ItsmAdapter({ base_url: 'http://itsm.intranet', token: 'tok', fetch_impl: fetchImpl });
    const result = await adapter.loadTickets({ on_warn });
    expect(result.records).toHaveLength(1);
    expect(result.stats.skipped).toBe(1);
    expect(warnings.some((w) => w.code === 'TICKET_WITHOUT_ID')).toBe(true);
  });

  it('创建时间解析不出来 ⇒ 跳过该条并计数', async () => {
    const { fetchImpl } = stubFetch([
      () =>
        jsonResponse(
          pageOf([ticket({ ticket_id: 'TK-BAD', created_at: '前天' }), ticket({ ticket_id: 'TK-OK' })], {
            total: 2,
            has_more: false,
          }),
        ),
    ]);
    const { warnings, on_warn } = collectWarnings();
    const adapter = new ItsmAdapter({ base_url: 'http://itsm.intranet', token: 'tok', fetch_impl: fetchImpl });
    const result = await adapter.loadTickets({ on_warn });
    expect(result.records).toHaveLength(1);
    expect(result.stats.skipped).toBe(1);
    expect(warnings.some((w) => w.code === 'TICKET_TIME_UNPARSABLE')).toBe(true);
  });

  it('空数组响应是合法的「没有工单」，不是故障', async () => {
    const { fetchImpl } = stubFetch([() => jsonResponse(pageOf([], { total: 0, has_more: false }))]);
    const adapter = new ItsmAdapter({ base_url: 'http://itsm.intranet', token: 'tok', fetch_impl: fetchImpl });
    const result = await adapter.loadTickets();
    expect(result.records).toHaveLength(0);
    expect(result.stats.partial).toBe(false);
    expect(result.stats.truncated).toBe(false);
  });
});

describe('ITSM 取数：真实 HTTP 出站（本地协议服务端）', () => {
  it('真 fetch 打真 HTTP：路径、凭据头、分页都对得上', async () => {
    const received: Array<{ url: string; authorization: string | undefined }> = [];
    const server: Server = createServer((req, res) => {
      received.push({ url: req.url ?? '', authorization: req.headers.authorization });
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const page = Number.parseInt(url.searchParams.get('page') ?? '1', 10);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (page === 1) {
        res.end(
          JSON.stringify({
            code: '0',
            data: [ticket({ ticket_id: 'TK-REAL-1' })],
            total: 2,
            has_more: true,
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          code: '0',
          data: [ticket({ ticket_id: 'TK-REAL-2' })],
          total: 2,
          has_more: false,
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const adapter = new ItsmAdapter({
        base_url: `http://127.0.0.1:${port}`,
        token: 'real-token-123',
        page_size: 1,
      });
      const probe = await adapter.probe();
      expect(probe.ok).toBe(true);

      const result = await adapter.loadTickets();
      expect(result.tickets.map((t) => t.ticket_id)).toEqual(['TK-REAL-1', 'TK-REAL-2']);
      expect(received.length).toBeGreaterThanOrEqual(3);
      expect(first(received).url.startsWith(ITSM_TICKETS_PATH)).toBe(true);
      expect(first(received).authorization).toBe('Bearer real-token-123');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('ITSM 取数：错误对象形状', () => {
  it('ItsmHttpError 带错误码、HTTP 状态与细节', () => {
    const error = new ItsmHttpError(
      ITSM_ERROR_CODES.RECEIPT_ERROR,
      '回执失败',
      { page: 2 },
      { http_status: 200, receipt_code: 'E_X' },
    );
    expect(error.name).toBe('ItsmHttpError');
    expect(error.code).toBe(ITSM_ERROR_CODES.RECEIPT_ERROR);
    expect(error.http_status).toBe(200);
    expect(error.receipt_code).toBe('E_X');
    expect(error.details.page).toBe(2);
  });

  it('适配器产出的工单记录类型可与判定内核互转', () => {
    const record: ItsmTicketRecord = {
      ticket_id: 'TK-1',
      interface_code: 'IF_X',
      created_at: '2026-12-09T08:12:33.000+08:00',
      description: '结算清单传不上去',
      status: 'open',
      locator: `${ITSM_LOCATOR_PREFIX}TK-1`,
    };
    const asVerdict: VerdictItsmTicketRecord = record;
    expect(asVerdict.ticket_id).toBe('TK-1');
  });
});
