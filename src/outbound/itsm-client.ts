import { createHash } from 'node:crypto';
import { isSuccessReceipt, readReceiptCode } from '../adapters/http-itsm/index.ts';
import { parseRetryAfter } from '../adapters/http-itsm/errors.ts';
import type { ClusterDispatcher } from '../core/attribution/batch.ts';
import type { VerdictKind } from '../core/types.ts';
import { maskOutboundRequest, type MaskHit } from '../masking.ts';
import {
  OUTBOUND_ERROR_CODES,
  OutboundHttpError,
  classifyOutboundError,
  describeOutboundFailure,
  shouldQueueForRetry,
  worthAutoRetrying,
  type OutboundErrorCode,
} from './errors.ts';
import { InMemoryOutboundStore, type OutboundStore } from './store.ts';

/**
 * 院内 ITSM **出站写回客户端**（本产品唯一的写点）。
 *
 * ```
 *   结论单（人工已逐条勾选、已填确认人）
 *        │
 *        ├─ 本地校验：缺幂等键 / 接口编码 / 确认人 ⇒ 拒绝（REQUEST_INVALID），不出站
 *        │
 *        ├─ 幂等检查：event_fp 已在本地派过单 ⇒ 直接拿回同一个 ticket_id，**不再出站**
 *        │
 *        └─ POST {CF_ITSM_BASE_URL}/api/v1/tickets
 *             Authorization: Bearer ${CF_ITSM_TOKEN}
 *             Content-Type: application/json
 *             {
 *               event_fp, interface_code, affected_business_keys[],
 *               verdicts[], conclusion, suggested_action, resend_token?, confirmed_by
 *             }
 *                  │
 *                  ├─ 回执成功且给了工单号 ⇒ 记幂等映射（event_fp → ticket_id）
 *                  ├─ 回执失败 ⇒ RECEIPT_ERROR（业务侧拒绝，**不重投**）
 *                  ├─ 超时 / 连不上 ⇒ **结果未知** ⇒ 进待重投队列，人工重投沿用同一 event_fp
 *                  └─ 429 / 5xx ⇒ 退避自动重试；用尽 ⇒ 进待重投队列
 * ```
 *
 * ── 三条不许破的纪律 ─────────────────────────────────────────────────────
 *
 * 1. **同一 `event_fp` 只产生一张工单。**
 *    本机幂等表保证「本机不重复出站」；跨机器靠服务端按 `event_fp` 去重
 *    （字段规范 `spec.md` §2.3）。第二张工单 = 厂商被同一件事叫来两次
 *    = 一次重复施工。
 *
 * 2. **送不出去的单子不许静默丢弃。**
 *    拿不到工单号的提交一律进**待重投队列**，等人重投；重投沿用同一
 *    `event_fp`，所以服务端去重后拿回的仍是**同一个** `ticket_id`。
 *
 * 3. **令牌不进日志、不进错误信息。**
 *    只从环境变量读，只出现在 `Authorization` 头里。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 1. **期望值一次性消费 ⇒ 幂等键**
 *    （`github_ref/macro/crates/agent_session/src/domain/connection.rs` L93-117：
 *    `self.requests.remove(id)` —— 「a second answer to one request has no owner」）：
 *    融合后 `event_fp` 就是那个「只允许被消费一次」的凭证；
 *    本机记在 `outbound_dispatches`，**先到者赢**。
 *
 * 2. **只重试「临时性拒绝」**
 *    （`github_ref/macro/crates/coding_agent_worker/src/runtime.rs` L117-130
 *    `worth_redialing()`）：401 / 403 / 其它 4xx / 回执错误 / 响应结构不对
 *    **一次都不自动重试** —— 重试不会把错凭据变对，只会让值班工程师多等。
 *
 * 3. **指数退避带上限**
 *    （同文件 L132-136 `ExponentialBackoff::from_millis(2).factor(500).max_delay(MAX_RECONNECT_DELAY)`，
 *    上限 30s）：429 / 5xx 的退避同样受上限约束，**不无限打**。
 *
 * 4. **坏消息不中断整批**
 *    （`github_ref/macro/services/agent_harness_service/src/runtime_commands.rs` L57-69）：
 *    一张结论单送不出去，**其余结论单照常送达**。
 */

/** 院内 ITSM 根地址的环境变量名（**凭据位**）。 */
export const ITSM_BASE_URL_ENV = 'CF_ITSM_BASE_URL';

/** 院内 ITSM 访问令牌的环境变量名（**凭据位**）。 */
export const ITSM_TOKEN_ENV = 'CF_ITSM_TOKEN';

/** 出站写回端点（与只读取数端点同路径、不同方法）。 */
export const ITSM_TICKET_WRITE_PATH = '/api/v1/tickets';

/** 单次 HTTP 往返时限（毫秒，默认）。 */
export const OUTBOUND_DEFAULT_TIMEOUT_MS = 8000;

/** 可自动重试错误的最大重试次数（默认；0 = 不重试）。 */
export const OUTBOUND_DEFAULT_MAX_RETRIES = 2;

/** 指数退避基数（毫秒）。 */
export const OUTBOUND_DEFAULT_BACKOFF_BASE_MS = 500;

/** 指数退避上限（毫秒）—— 对齐源产品 `MAX_RECONNECT_DELAY = 30s`。 */
export const OUTBOUND_DEFAULT_BACKOFF_MAX_MS = 30_000;

/**
 * 一张要写回院内工单系统的**结论单**。
 *
 * 字段与 `spec.md` §2.3 的出站字段规范**逐字对齐**，
 * 与 `src/core/attribution/batch.ts` 的 `ClusterDispatchRequest`
 * **结构兼容**（簇级派单把簇指纹放进 `event_fp`，线格式不变）。
 */
export interface OutboundTicketRequest {
  /** 幂等键：事件指纹；簇级派单时放簇指纹。 */
  event_fp: string;
  /** 接口编码。 */
  interface_code: string;
  /** 受影响业务单号（脱敏后）。 */
  affected_business_keys: string[];
  /** 每条：业务单号 / 分类 / 依据 / 证据行锚点。 */
  verdicts: {
    business_key: string;
    verdict: VerdictKind;
    basis: string[];
    evidence_ref: string[];
  }[];
  /** 结论正文。 */
  conclusion: string;
  /** 建议动作。 */
  suggested_action: string;
  /** 补发幂等键（**没有幂等键就不许填**）。 */
  resend_token?: string | undefined;
  /** 人工确认人姓名（**缺了就拒绝提交**）。 */
  confirmed_by: string;
}

/** 一次提交的结局。 */
export type DispatchStatus =
  /** 派单成功（新工单）。 */
  | 'dispatched'
  /** 幂等命中：同一 `event_fp` 已派过单，**没再出站**。 */
  | 'idempotent_hit'
  /** 送不出去且结果未知 ⇒ 已进待重投队列，**等人工重投**。 */
  | 'queued_for_retry'
  /** 明确被拒（参数错误 / 凭据无效 / 端点拒绝 / 回执拒绝）⇒ 不重投。 */
  | 'rejected';

/** 一次提交的完整结果。 */
export interface DispatchOutcome {
  /** 是否已拿到工单号。 */
  ok: boolean;
  /** 结局分类。 */
  status: DispatchStatus;
  /** 院内工单号（拿到时）。 */
  ticket_id?: string | undefined;
  /** 错误码（失败时）。 */
  error_code?: OutboundErrorCode | undefined;
  /** 三档分类（失败时）：可重试 / 不可重试 / 参数错误。 */
  error_class?: 'retryable' | 'non_retryable' | 'invalid_request' | undefined;
  /** 中文说明。 */
  message: string;
  /** 实际出站次数（首次 = 1；幂等命中 = 0）。 */
  outbound_calls: number;
  /** 院内回执码（拿到时）。 */
  receipt_code?: string | undefined;
  /** 待重投队列条目号（进了队列时）。 */
  pending_id?: number | undefined;
}

/** 客户端构造参数。 */
export interface ItsmClientOptions {
  /** 根地址；不传则读环境变量 `CF_ITSM_BASE_URL`。 */
  base_url?: string | undefined;
  /** 访问令牌；不传则读环境变量 `CF_ITSM_TOKEN`。 */
  token?: string | undefined;
  /** 单次 HTTP 往返时限（毫秒）。 */
  timeout_ms?: number | undefined;
  /** 可自动重试错误的最大重试次数。 */
  max_retries?: number | undefined;
  /** 指数退避基数（毫秒）。 */
  backoff_base_ms?: number | undefined;
  /** 指数退避上限（毫秒）。 */
  backoff_max_ms?: number | undefined;
  /** 注入的 fetch 实现（测试替身 / 复用连接）。 */
  fetch_impl?: typeof fetch | undefined;
  /** 注入的等待实现（测试替身：不真的睡）。 */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** 出站台账（幂等映射 + 待重投队列）。 */
  store?: OutboundStore | undefined;
  /** 时钟（测试可注入固定时间）。 */
  now?: (() => string) | undefined;
}

/**
 * 取请求体摘要（字段排序后取 SHA-256 前 16 位十六进制）。
 *
 * 用途：核对「本机记的这一张单」与「送出去的那一张单」是不是同一张 ——
 * 工单号对不上时，先看摘要对不对得上。
 *
 * @param request 结论单
 */
export function digestRequest(request: OutboundTicketRequest): string {
  const canonical = JSON.stringify({
    event_fp: request.event_fp,
    interface_code: request.interface_code,
    affected_business_keys: [...request.affected_business_keys].sort(),
    verdicts: request.verdicts.map((v) => ({
      business_key: v.business_key,
      verdict: v.verdict,
      basis: [...v.basis].sort(),
      evidence_ref: [...v.evidence_ref].sort(),
    })),
    conclusion: request.conclusion,
    suggested_action: request.suggested_action,
    resend_token: request.resend_token ?? '',
    confirmed_by: request.confirmed_by,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/**
 * 本地字段校验（**请求有没有资格发出去**）。
 *
 * 三条硬要求，缺一条即拒绝：
 *
 * 1. `event_fp` 非空 —— 没有幂等键就没有幂等语义（第二张工单 = 厂商来两次）；
 * 2. `interface_code` 非空 —— 工单不指明接口，厂商不知道修哪条；
 * 3. `confirmed_by` 非空 —— **人工确认是写回的前提**（`spec.md` §2.3：
 *    「缺失即拒绝提交」）。
 *
 * @param request 结论单
 * @throws {OutboundHttpError} `REQUEST_INVALID`
 */
export function validateOutboundRequest(request: OutboundTicketRequest): void {
  const missing: string[] = [];
  if (request.event_fp.trim() === '') missing.push('event_fp（幂等键）');
  if (request.interface_code.trim() === '') missing.push('interface_code（接口编码）');
  if (request.confirmed_by.trim() === '') missing.push('confirmed_by（人工确认人）');
  if (missing.length > 0) {
    throw new OutboundHttpError(
      OUTBOUND_ERROR_CODES.REQUEST_INVALID,
      describeOutboundFailure(OUTBOUND_ERROR_CODES.REQUEST_INVALID, `缺 ${missing.join(' / ')}`),
      { missing: missing.join(',') },
    );
  }
}

/**
 * 从响应体里取工单号。
 *
 * 兼容院内不同厂商的写法：`data.ticket_id` / `ticket_id` / `data.ticketId` /
 * `ticket_no` / `data.id` / `id`。
 *
 * @param body 解析后的响应体
 * @returns 工单号（取不到返回空串）
 */
export function extractTicketId(body: unknown): string {
  if (typeof body !== 'object' || body === null) return '';
  const row = body as Record<string, unknown>;
  const data =
    typeof row.data === 'object' && row.data !== null ? (row.data as Record<string, unknown>) : undefined;
  const candidates = [
    row.ticket_id,
    row.ticketId,
    row.ticket_no,
    row.ticketNo,
    row.id,
    data?.ticket_id,
    data?.ticketId,
    data?.ticket_no,
    data?.ticketNo,
    data?.id,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

/**
 * 出站客户端。
 *
 * 同时满足 `ClusterDispatcher` 窄接口（`src/core/attribution/batch.ts`）：
 * 簇级派单把它当 `dispatcher` 注入即可。
 */
export class ItsmTicketClient implements ClusterDispatcher {
  private readonly options: ItsmClientOptions;
  private readonly store: OutboundStore;
  /** 本次调用累计出站次数。 */
  private outboundCalls = 0;

  constructor(options: ItsmClientOptions = {}) {
    this.options = options;
    this.store = options.store ?? new InMemoryOutboundStore();
  }

  /** 出站台账（幂等映射 + 待重投队列）。 */
  get outboundStore(): OutboundStore {
    return this.store;
  }

  /** 本次调用累计出站次数。 */
  get outboundCallCount(): number {
    return this.outboundCalls;
  }

  /**
   * 取根地址与令牌。
   *
   * **凭据位缺失即明确失败**（源产品 `services/lexical-service/src/server.ts`
   * L30-40 的 `requiredVars` + `process.exit(1)` 纪律）：缺 ⇒ `CONFIG_MISSING`
   * 并指名变量名，**不静默用默认地址**。
   *
   * @throws {OutboundHttpError} `CONFIG_MISSING` / `REQUEST_REJECTED`
   */
  resolveConfig(): { baseUrl: string; token: string } {
    const rawBase = this.options.base_url ?? process.env[ITSM_BASE_URL_ENV];
    if (rawBase === undefined || rawBase.trim() === '') {
      throw new OutboundHttpError(
        OUTBOUND_ERROR_CODES.CONFIG_MISSING,
        describeOutboundFailure(OUTBOUND_ERROR_CODES.CONFIG_MISSING),
        { env: ITSM_BASE_URL_ENV },
      );
    }
    const rawToken = this.options.token ?? process.env[ITSM_TOKEN_ENV];
    if (rawToken === undefined || rawToken.trim() === '') {
      throw new OutboundHttpError(
        OUTBOUND_ERROR_CODES.CONFIG_MISSING,
        describeOutboundFailure(OUTBOUND_ERROR_CODES.CONFIG_MISSING),
        { env: ITSM_TOKEN_ENV },
      );
    }
    const baseUrl = rawBase.trim().replace(/\/+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new OutboundHttpError(
        OUTBOUND_ERROR_CODES.REQUEST_REJECTED,
        `${describeOutboundFailure(OUTBOUND_ERROR_CODES.REQUEST_REJECTED)}：${ITSM_BASE_URL_ENV} 不是合法绝对地址`,
        { env: ITSM_BASE_URL_ENV },
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new OutboundHttpError(
        OUTBOUND_ERROR_CODES.REQUEST_REJECTED,
        `${describeOutboundFailure(OUTBOUND_ERROR_CODES.REQUEST_REJECTED)}：${ITSM_BASE_URL_ENV} 只支持 http/https`,
        { env: ITSM_BASE_URL_ENV },
      );
    }
    return { baseUrl, token: rawToken.trim() };
  }

  /** 取 fetch 实现（注入的优先，否则用 Node 内置 fetch）。 */
  private get fetchImpl(): typeof fetch {
    return this.options.fetch_impl ?? fetch;
  }

  /** 取等待实现（注入的优先，否则真的睡）。 */
  private async wait(ms: number): Promise<void> {
    if (this.options.sleep) {
      await this.options.sleep(ms);
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  /** 当前时刻（ISO8601）。 */
  private nowIso(): string {
    return this.options.now ? this.options.now() : new Date().toISOString();
  }

  /**
   * 拼出站请求的 URL。
   *
   * @throws {OutboundHttpError} `CONFIG_MISSING` / `REQUEST_REJECTED`
   */
  buildUrl(): string {
    const { baseUrl } = this.resolveConfig();
    return new URL(`${baseUrl}${ITSM_TICKET_WRITE_PATH}`).toString();
  }

  /**
   * 拼请求体（**字段与 `spec.md` §2.3 逐字对齐**）。
   *
   * `resend_token` **没有就不出现**（不是空串）——
   * 空的幂等键比没有幂等键更危险：下游可能以为「有键，按键去重」。
   *
   * @param request 结论单
   */
  buildBody(request: OutboundTicketRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      event_fp: request.event_fp,
      interface_code: request.interface_code,
      affected_business_keys: [...request.affected_business_keys],
      verdicts: request.verdicts.map((item) => ({
        business_key: item.business_key,
        verdict: item.verdict,
        basis: [...item.basis],
        evidence_ref: [...item.evidence_ref],
      })),
      conclusion: request.conclusion,
      suggested_action: request.suggested_action,
      confirmed_by: request.confirmed_by,
    };
    if (request.resend_token !== undefined && request.resend_token.trim() !== '') {
      body.resend_token = request.resend_token.trim();
    }
    return body;
  }

  /**
   * 发一次出站请求（带超时）。
   *
   * 超时 ⇒ `TIMEOUT`；连不上 ⇒ `NETWORK_ERROR`。
   * **令牌不出现在任何错误信息里。**
   *
   * @param url 出站 URL
   * @param body 请求体
   */
  private async requestOnce(url: string, body: Record<string, unknown>): Promise<Response> {
    const { token } = this.resolveConfig();
    const timeoutMs = this.options.timeout_ms ?? OUTBOUND_DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    this.outboundCalls += 1;
    try {
      return await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      const raw = error instanceof Error ? error.message : String(error);
      if (name === 'AbortError' || name === 'TimeoutError') {
        throw new OutboundHttpError(
          OUTBOUND_ERROR_CODES.TIMEOUT,
          describeOutboundFailure(OUTBOUND_ERROR_CODES.TIMEOUT, `单次往返超过 ${timeoutMs}ms`),
          { timeout_ms: timeoutMs },
        );
      }
      throw new OutboundHttpError(
        OUTBOUND_ERROR_CODES.NETWORK_ERROR,
        describeOutboundFailure(OUTBOUND_ERROR_CODES.NETWORK_ERROR, raw),
        {},
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 退避等待（`Retry-After` 优先，受上限约束）。
   *
   * @param attempt 当前已重试次数（0 起）
   * @param retryAfterHeader `Retry-After` 头的原始值
   */
  private async backoff(attempt: number, retryAfterHeader?: string | null): Promise<void> {
    const base = this.options.backoff_base_ms ?? OUTBOUND_DEFAULT_BACKOFF_BASE_MS;
    const max = this.options.backoff_max_ms ?? OUTBOUND_DEFAULT_BACKOFF_MAX_MS;
    const suggested = parseRetryAfter(retryAfterHeader ?? undefined, Date.now());
    const exponential = Math.min(base * 2 ** attempt, max);
    await this.wait(Math.min(suggested ?? exponential, max));
  }

  /**
   * 解析出站回执。
   *
   * - **回执错误码**（HTTP 200 但业务回执表示失败）⇒ `RECEIPT_ERROR`；
   * - 响应体不是合法 JSON ⇒ `BAD_RESPONSE`；
   * - 回执成功但**没给工单号** ⇒ `BAD_RESPONSE`
   *   （「办好了」却不告诉你是哪张单 = 没办好，不许放行）。
   *
   * @param res HTTP 响应
   */
  private async parseReceipt(res: Response): Promise<{ ticket_id: string; receipt_code: string }> {
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new OutboundHttpError(
        OUTBOUND_ERROR_CODES.BAD_RESPONSE,
        describeOutboundFailure(OUTBOUND_ERROR_CODES.BAD_RESPONSE, '响应体不是合法 JSON'),
        { http_status: res.status },
        { http_status: res.status },
      );
    }

    const row =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : undefined;
    const receipt = row ? readReceiptCode(row) : '';
    if (row && receipt !== '' && !isSuccessReceipt(receipt)) {
      throw new OutboundHttpError(
        OUTBOUND_ERROR_CODES.RECEIPT_ERROR,
        describeOutboundFailure(OUTBOUND_ERROR_CODES.RECEIPT_ERROR, `回执码 ${receipt}`),
        { receipt_code: receipt },
        { receipt_code: receipt },
      );
    }
    if (row && row.success === false) {
      throw new OutboundHttpError(
        OUTBOUND_ERROR_CODES.RECEIPT_ERROR,
        describeOutboundFailure(OUTBOUND_ERROR_CODES.RECEIPT_ERROR, '响应体 success=false'),
        { receipt_code: receipt === '' ? 'success=false' : receipt },
        { receipt_code: receipt === '' ? 'success=false' : receipt },
      );
    }

    const ticketId = extractTicketId(body);
    if (ticketId === '') {
      throw new OutboundHttpError(
        OUTBOUND_ERROR_CODES.BAD_RESPONSE,
        describeOutboundFailure(OUTBOUND_ERROR_CODES.BAD_RESPONSE, '回执说成功但没给工单号'),
        { http_status: res.status },
        { http_status: res.status },
      );
    }
    return { ticket_id: ticketId, receipt_code: receipt };
  }

  /**
   * 把 HTTP 状态码映射成出站错误码。
   *
   * @param status HTTP 状态码
   */
  private classifyStatus(status: number): OutboundErrorCode {
    if (status === 401) return OUTBOUND_ERROR_CODES.AUTH_INVALID;
    if (status === 403) return OUTBOUND_ERROR_CODES.FORBIDDEN;
    if (status === 429) return OUTBOUND_ERROR_CODES.RATE_LIMITED;
    if (status >= 500) return OUTBOUND_ERROR_CODES.SERVER_ERROR;
    if (status >= 400) return OUTBOUND_ERROR_CODES.REQUEST_REJECTED;
    return OUTBOUND_ERROR_CODES.BAD_RESPONSE;
  }

  /**
   * 提交一张结论单（**完整结局**，不抛错）。
   *
   * 幂等：`event_fp` 已派过单 ⇒ 直接拿回同一个 `ticket_id`，**不再出站**。
   *
   * @param request 结论单
   */
  async submit(request: OutboundTicketRequest): Promise<DispatchOutcome> {
    const before = this.outboundCalls;
    try {
      validateOutboundRequest(request);
    } catch (error) {
      const code = error instanceof OutboundHttpError ? error.code : OUTBOUND_ERROR_CODES.REQUEST_INVALID;
      return {
        ok: false,
        status: 'rejected',
        error_code: code,
        error_class: classifyOutboundError(code),
        message: error instanceof Error ? error.message : String(error),
        outbound_calls: this.outboundCalls - before,
      };
    }

    // ── 出站前掩码（本产品唯一离开本机的产物）──────────────────────────
    //
    // 结论正文与建议动作是**自由文本**（模型起草 + 人工改写），
    // 里面可能带出日志里的患者姓名 / 住院号 / 证件号。
    // 这一层比「落库前」更严：**凡是自由文本一律掩**。
    //
    // 掩在**出站前**做，而不是只在落库时做，有两个原因：
    //
    // 1. 人工改写的那段文字（`--conclusion` / `--action`）**从来没进过台账**，
    //    落库前那一层压根没机会掩它；
    // 2. 待重投队列里存的是**请求体原文**（`pending_outbound.payload`），
    //    不掩就等于把明文又抄了一份到本机磁盘上。
    //
    // 掩码**只动自由文本**：幂等键、业务单号、证据定位串、确认人一律不动 ——
    // 掩了它们就把链路弄坏了（追不回原单据 / 点不回原始日志行 / 查不到谁点的）。
    const masked = maskOutboundRequest(request);

    // 幂等命中：本机已派过 ⇒ 拿回同一个工单号，**不出站**。
    const existing = this.store.getDispatch(masked.request.event_fp);
    if (existing) {
      return {
        ok: true,
        status: 'idempotent_hit',
        ticket_id: existing.ticket_id,
        receipt_code: existing.receipt_code,
        message: `幂等键 ${masked.request.event_fp} 已派过单（工单 ${existing.ticket_id}），幂等命中，不再出站`,
        outbound_calls: 0,
      };
    }

    let url: string;
    try {
      url = this.buildUrl();
    } catch (error) {
      const code = error instanceof OutboundHttpError ? error.code : OUTBOUND_ERROR_CODES.CONFIG_MISSING;
      return {
        ok: false,
        status: 'rejected',
        error_code: code,
        error_class: classifyOutboundError(code),
        message: error instanceof Error ? error.message : String(error),
        outbound_calls: this.outboundCalls - before,
      };
    }

    // 掩码留痕：**只记类别与条数，不记原值**（这张表结构上就装不下原值）。
    for (const [field, hits] of Object.entries(masked.byField)) {
      this.store.writeMaskAudit(masked.request.event_fp, `outbound.${field}`, hits, this.nowIso());
    }

    const body = this.buildBody(masked.request);
    const maxRetries = this.options.max_retries ?? OUTBOUND_DEFAULT_MAX_RETRIES;
    let attempt = 0;
    let lastError: OutboundHttpError | undefined;

    while (attempt <= maxRetries) {
      try {
        const res = await this.requestOnce(url, body);
        if (res.status !== 200 && res.status !== 201) {
          const code = this.classifyStatus(res.status);
          const error = new OutboundHttpError(
            code,
            describeOutboundFailure(code, `HTTP ${res.status}`),
            { http_status: res.status },
            { http_status: res.status },
          );
          if (!worthAutoRetrying(code) || attempt >= maxRetries) throw error;
          lastError = error;
          await this.backoff(attempt, res.headers.get('retry-after'));
          attempt += 1;
          continue;
        }
        const receipt = await this.parseReceipt(res);
        // 摘要取**掩码后**的请求：摘要的用途是核对「本机记的这一张单」
        // 与「送出去的那一张单」是不是同一张 —— 送上的是掩码后的，
        // 摘要就得是掩码后的（对不上就说明中途被人动过）。
        this.recordDispatch(masked.request, receipt.ticket_id, receipt.receipt_code, attempt + 1);
        return {
          ok: true,
          status: 'dispatched',
          ticket_id: receipt.ticket_id,
          receipt_code: receipt.receipt_code,
          message: `已派单：工单 ${receipt.ticket_id}（幂等键 ${masked.request.event_fp}）`,
          outbound_calls: this.outboundCalls - before,
        };
      } catch (error) {
        if (!(error instanceof OutboundHttpError)) throw error;
        if (!worthAutoRetrying(error.code) || attempt >= maxRetries) {
          lastError = error;
          break;
        }
        lastError = error;
        await this.backoff(attempt, undefined);
        attempt += 1;
      }
    }

    const failure = lastError ?? new OutboundHttpError(
      OUTBOUND_ERROR_CODES.SERVER_ERROR,
      describeOutboundFailure(OUTBOUND_ERROR_CODES.SERVER_ERROR),
    );
    const errorClass = classifyOutboundError(failure.code);

    // 结果未知或服务端暂时不收 ⇒ 进待重投队列，**不静默丢弃**。
    if (shouldQueueForRetry(failure.code)) {
      const pendingId = this.store.enqueuePending({
        event_fp: masked.request.event_fp,
        // 队列里存的是**掩码后**的请求体：待重投队列落本机磁盘，
        // 存明文等于把患者明细又抄了一份到本地。
        payload: JSON.stringify(body),
        reason: failure.message,
        error_code: failure.code,
        now: this.nowIso(),
      });
      return {
        ok: false,
        status: 'queued_for_retry',
        error_code: failure.code,
        error_class: errorClass,
        message: `${failure.message}（已进待重投队列 #${pendingId}，人工重投沿用同一幂等键 ${masked.request.event_fp}）`,
        outbound_calls: this.outboundCalls - before,
        pending_id: pendingId,
      };
    }

    return {
      ok: false,
      status: 'rejected',
      error_code: failure.code,
      error_class: errorClass,
      message: failure.message,
      outbound_calls: this.outboundCalls - before,
    };
  }

  /**
   * 派单（`ClusterDispatcher` 窄接口）。
   *
   * **失败即抛错**：调用方（`dispatchCluster`）据此判「没写台账、没推进状态」。
   *
   * @param request 结论单
   */
  async dispatch(request: OutboundTicketRequest): Promise<{ ticket_id: string }> {
    const outcome = await this.submit(request);
    if (!outcome.ok || outcome.ticket_id === undefined) {
      throw new OutboundHttpError(
        outcome.error_code ?? OUTBOUND_ERROR_CODES.BAD_RESPONSE,
        outcome.message,
        {},
        outcome.receipt_code === undefined ? {} : { receipt_code: outcome.receipt_code },
      );
    }
    return { ticket_id: outcome.ticket_id };
  }

  /**
   * 记一条派单记录（幂等映射）。
   *
   * **先到者赢**：同一 `event_fp` 已存在则不覆盖（不把先到的工单号改掉）。
   *
   * @param request 结论单
   * @param ticketId 院内工单号
   * @param receiptCode 院内回执码
   * @param attemptCount 累计出站次数
   */
  private recordDispatch(
    request: OutboundTicketRequest,
    ticketId: string,
    receiptCode: string,
    attemptCount: number,
  ): void {
    const existing = this.store.getDispatch(request.event_fp);
    if (existing) return;
    this.store.putDispatch({
      event_fp: request.event_fp,
      ticket_id: ticketId,
      confirmed_by: request.confirmed_by,
      dispatched_at: this.nowIso(),
      receipt_code: receiptCode,
      request_digest: digestRequest(request),
      attempt_count: attemptCount,
    });
  }

  /**
   * 人工重投：把待重投队列里的结论单**原样再送一次**（幂等键不变）。
   *
   * 服务端按 `event_fp` 去重 ⇒ 拿回**同一个** `ticket_id**，
   * 不会出现第二张工单。
   *
   * @param event_fp 只重投某个幂等键（不传则重投队列里全部待处理项）
   */
  async retryPending(event_fp?: string): Promise<DispatchOutcome[]> {
    const pending = this.store
      .listPending('pending')
      .filter((item) => event_fp === undefined || item.event_fp === event_fp);
    const outcomes: DispatchOutcome[] = [];

    for (const item of pending) {
      let request: OutboundTicketRequest;
      try {
        request = JSON.parse(item.payload) as OutboundTicketRequest;
      } catch {
        this.store.updatePending(item.id, {
          state: 'pending',
          error_code: 'PAYLOAD_BROKEN',
          reason: '待重投队列里的请求体解不开，人工核对后再重投',
          now: this.nowIso(),
        });
        outcomes.push({
          ok: false,
          status: 'rejected',
          error_code: OUTBOUND_ERROR_CODES.BAD_RESPONSE,
          error_class: 'non_retryable',
          message: `待重投队列 #${item.id} 的请求体解不开，未出站`,
          outbound_calls: 0,
          pending_id: item.id,
        });
        continue;
      }

      // 重投**沿用同一幂等键**：服务端按 event_fp 去重 ⇒ 同一张工单。
      request.event_fp = item.event_fp;
      const before = this.outboundCalls;
      const outcome = await this.submit(request);
      outcomes.push(outcome);

      if (outcome.ok && outcome.ticket_id !== undefined) {
        this.store.updatePending(item.id, {
          state: 'resolved',
          ticket_id: outcome.ticket_id,
          attempts: item.attempts + 1,
          reason: `重投成功，工单 ${outcome.ticket_id}`,
          error_code: '',
          now: this.nowIso(),
        });
      } else {
        this.store.updatePending(item.id, {
          state: 'pending',
          attempts: item.attempts + 1,
          error_code: outcome.error_code ?? '',
          reason: outcome.message,
          now: this.nowIso(),
        });
      }
      void before;
    }
    return outcomes;
  }
}
