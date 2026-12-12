/**
 * 院内 ITSM **出站写回**（`POST /api/v1/tickets`）的错误码与分类。
 *
 * ── 为什么出站的错误表要和取数那一路分开 ─────────────────────────────────
 *
 * 取数那一路（`src/adapters/http-itsm/errors.ts`）的失败意思是
 * 「**这一路没取到**」—— 值班工程师去修连接 / 换令牌；
 * 出站这一路的失败意思是「**这张结论单没送出去**」——
 * 处置动作完全不同：**不许丢**，得让人知道还有单子悬着。
 *
 * 所以出站的错误码必须回答两个问题：
 *
 * 1. **这个错值不值得再送一次**（可重试 / 不可重试 / 参数错误）；
 * 2. **送不出去的单子去哪了**（进待重投队列，**不静默丢弃**）。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 参考实现 1：`github_ref/macro/crates/coding_agent_worker/src/runtime.rs` L117-130
 *
 * ```rust
 * /// Retry transport failures, server errors, and temporary HTTP refusals.
 * /// Other 4xx responses require an operator to fix configuration or credentials.
 * fn worth_redialing(error: &tungstenite::Error) -> bool {
 *     ...
 *     !status.is_client_error()
 *         || status == tungstenite::http::StatusCode::REQUEST_TIMEOUT
 *         || status == tungstenite::http::StatusCode::TOO_MANY_REQUESTS
 * }
 * ```
 *
 * —— 源产品只重试「临时性拒绝」（429 / 408）与服务端错误，
 * 其它 4xx 要人去改配置或凭据。融合后：`worthAutoRetrying()` 逐字照搬 ——
 * **401 / 403 / 其它 4xx / 回执错误 / 响应结构不对一律一次都不自动重试**。
 *
 * 参考实现 2：`github_ref/macro/crates/agent_session/src/domain/connection.rs` L93-117
 *
 * ```rust
 * pub(crate) fn route(&mut self, message: &ToServerMessage) -> Routed {
 *     ...
 *     if let Some(id) = frame.response_id() {
 *         return match self.requests.remove(id) {
 *             Some(session) => Routed::Session(session),
 *             None => Routed::Orphan,
 *         };
 *     }
 * ```
 *
 * —— 源产品里「一次请求只被消费一次」：**第二份应答没有主人**
 * （`Routed::Orphan`）。融合后这就是幂等键 `event_fp` 的语义：
 * 同一 `event_fp` 只允许产生**一张**工单；重复提交拿回**同一个** `ticket_id`，
 * 不出第二张（第二张 = 厂商被同一件事叫来两次 = 一次重复施工）。
 *
 * 参考实现 3：`github_ref/macro/services/agent_harness_service/src/runtime_commands.rs` L57-69
 * （坏消息 `tracing::warn!` 一下 `continue`，**不中断整批**）
 *
 * 融合后：一张结论单送不出去，**不许连带把其它结论单一起丢掉**；
 * 送不出去的那张单独进「待重投队列」，其余照常送达。
 */

/** 出站写回（ITSM `POST /api/v1/tickets`）的错误码。 */
export const OUTBOUND_ERROR_CODES = {
  /** 凭据位缺失：`CF_ITSM_BASE_URL` 或 `CF_ITSM_TOKEN` 没配。 */
  CONFIG_MISSING: 'CONFIG_MISSING',
  /** **参数错误**：请求体本地校验不过（缺幂等键 / 接口编码 / 确认人）。 */
  REQUEST_INVALID: 'REQUEST_INVALID',
  /** 令牌无效（HTTP 401）：**不重试**，指名字段让运维去换凭据。 */
  AUTH_INVALID: 'AUTH_INVALID',
  /** 无权访问（HTTP 403）：**不重试**，让运维去申请权限。 */
  FORBIDDEN: 'FORBIDDEN',
  /** 端点拒绝请求（其它 4xx，如 400 / 404）：**不重试**。 */
  REQUEST_REJECTED: 'REQUEST_REJECTED',
  /** 被限流（HTTP 429）：按 `Retry-After` 或指数退避自动重试。 */
  RATE_LIMITED: 'RATE_LIMITED',
  /** 服务端错误（HTTP 5xx）：退避重试；用尽 ⇒ 进待重投队列。 */
  SERVER_ERROR: 'SERVER_ERROR',
  /** 请求超时：**结果未知**（服务端可能已经建单）⇒ 不自动重试，进待重投队列。 */
  TIMEOUT: 'TIMEOUT',
  /** 连不上：**结果未知** ⇒ 进待重投队列。 */
  NETWORK_ERROR: 'NETWORK_ERROR',
  /** **回执错误码**：HTTP 200，但响应体里的业务回执码表示失败。 */
  RECEIPT_ERROR: 'RECEIPT_ERROR',
  /** 响应体不是合法 JSON，或结构与约定不符（如回执说成功却没给工单号）。 */
  BAD_RESPONSE: 'BAD_RESPONSE',
} as const;

export type OutboundErrorCode = (typeof OUTBOUND_ERROR_CODES)[keyof typeof OUTBOUND_ERROR_CODES];

/**
 * 错误的三档分类（任务 30 的验收口径）。
 *
 * - `retryable` —— **值得再送一次**：限流、服务端抖动、超时、连不上；
 * - `non_retryable` —— **再送一次也是白送**：凭据无效、无权、端点拒绝、回执拒绝、响应结构不对；
 * - `invalid_request` —— **本地参数就不合法**：请求根本没资格发出去。
 */
export type OutboundErrorClass = 'retryable' | 'non_retryable' | 'invalid_request';

/**
 * 把错误码归到三档。
 *
 * @param code 出站错误码
 */
export function classifyOutboundError(code: OutboundErrorCode): OutboundErrorClass {
  switch (code) {
    case OUTBOUND_ERROR_CODES.RATE_LIMITED:
    case OUTBOUND_ERROR_CODES.SERVER_ERROR:
    case OUTBOUND_ERROR_CODES.TIMEOUT:
    case OUTBOUND_ERROR_CODES.NETWORK_ERROR:
      return 'retryable';
    case OUTBOUND_ERROR_CODES.REQUEST_INVALID:
      return 'invalid_request';
    default:
      return 'non_retryable';
  }
}

/**
 * 这个错误**允不允许在本次调用里自动再送一次**。
 *
 * 与 {@link classifyOutboundError} 的 `retryable` **不是一回事**，差在
 * 「服务端到底建单了没有」：
 *
 * - **429 / 5xx** ⇒ 服务端明确回了错误，**没有建单** ⇒ 自动退避重试安全；
 * - **超时 / 连不上** ⇒ **结果未知**（请求可能已经到达、对方已经建单）
 *   ⇒ **不自动重试**，改走待重投队列由人工重投；重投沿用同一 `event_fp`，
 *   服务端按该键去重 ⇒ 拿回**同一个** `ticket_id`，不会多出一张工单。
 *
 * @param code 出站错误码
 */
export function worthAutoRetrying(code: OutboundErrorCode): boolean {
  return code === OUTBOUND_ERROR_CODES.RATE_LIMITED || code === OUTBOUND_ERROR_CODES.SERVER_ERROR;
}

/**
 * 这个错误**要不要进待重投队列**。
 *
 * 进队列的判据只有一条：**结果未知或服务端暂时不收**——
 * 超时、连不上、429 / 5xx 退避用尽。
 *
 * **不进队列**的：参数错误（本地就不合法，重投还是错）、
 * 401 / 403 / 其它 4xx（要去改凭据或配置）、回执错误（业务侧拒绝，重投还是拒）、
 * 响应结构不对（对端契约变了，要人去谈）。
 *
 * @param code 出站错误码
 */
export function shouldQueueForRetry(code: OutboundErrorCode): boolean {
  return (
    code === OUTBOUND_ERROR_CODES.TIMEOUT ||
    code === OUTBOUND_ERROR_CODES.NETWORK_ERROR ||
    code === OUTBOUND_ERROR_CODES.RATE_LIMITED ||
    code === OUTBOUND_ERROR_CODES.SERVER_ERROR
  );
}

/** 出站写回的错误。 */
export class OutboundHttpError extends Error {
  /** 错误码。 */
  readonly code: OutboundErrorCode;
  /** HTTP 状态码（没拿到响应时为空）。 */
  readonly http_status?: number | undefined;
  /** 回执错误码（HTTP 200 但业务回执表示失败时）。 */
  readonly receipt_code?: string | undefined;
  /** 补充信息。 */
  readonly details: Record<string, string | number | boolean>;

  constructor(
    code: OutboundErrorCode,
    message: string,
    details: Record<string, string | number | boolean> = {},
    extra: { http_status?: number | undefined; receipt_code?: string | undefined } = {},
  ) {
    super(message);
    this.name = 'OutboundHttpError';
    this.code = code;
    this.details = details;
    this.http_status = extra.http_status;
    this.receipt_code = extra.receipt_code;
  }
}

/**
 * 生成一句值班工程师看得懂、且**指名**的失败说明。
 *
 * @param code 错误码
 * @param detail 补充细节（HTTP 状态 / 回执码等）
 */
export function describeOutboundFailure(code: OutboundErrorCode, detail?: string): string {
  const suffix = detail === undefined || detail === '' ? '' : `：${detail}`;
  switch (code) {
    case OUTBOUND_ERROR_CODES.CONFIG_MISSING:
      return '未配置院内 ITSM 凭据位：请设置环境变量 CF_ITSM_BASE_URL 与 CF_ITSM_TOKEN';
    case OUTBOUND_ERROR_CODES.REQUEST_INVALID:
      return `结论单字段不合规（缺幂等键 / 接口编码 / 人工确认人），请求没发出去${suffix}`;
    case OUTBOUND_ERROR_CODES.AUTH_INVALID:
      return `院内 ITSM 令牌无效（HTTP 401）：请更换 CF_ITSM_TOKEN（结论单已留在待重投队列，不会丢）${suffix}`;
    case OUTBOUND_ERROR_CODES.FORBIDDEN:
      return `院内 ITSM 账号无权创建工单（HTTP 403）：请让 ITSM 管理员给该账号派单权限${suffix}`;
    case OUTBOUND_ERROR_CODES.REQUEST_REJECTED:
      return `院内 ITSM 端点拒绝请求（HTTP 4xx）：请核对 CF_ITSM_BASE_URL 与请求体字段${suffix}`;
    case OUTBOUND_ERROR_CODES.RATE_LIMITED:
      return `院内 ITSM 限流（HTTP 429）：退避重试用尽，结论单已留在待重投队列${suffix}`;
    case OUTBOUND_ERROR_CODES.TIMEOUT:
      return `院内 ITSM 提交超时：对方可能已经建单（不自动重试，结论单留在待重投队列，人工重投沿用同一幂等键）${suffix}`;
    case OUTBOUND_ERROR_CODES.NETWORK_ERROR:
      return `院内 ITSM 连不上：网络不通或地址不对（结论单已留在待重投队列，未丢）${suffix}`;
    case OUTBOUND_ERROR_CODES.SERVER_ERROR:
      return `院内 ITSM 服务端报错（HTTP 5xx）：退避重试用尽，结论单已留在待重投队列${suffix}`;
    case OUTBOUND_ERROR_CODES.RECEIPT_ERROR:
      return `院内 ITSM 返回失败回执：请求已到达但业务侧拒绝（看回执码定位）${suffix}`;
    case OUTBOUND_ERROR_CODES.BAD_RESPONSE:
      return `院内 ITSM 响应体不符合约定：不是合法 JSON，或回执说成功却没给工单号${suffix}`;
    default:
      return `院内 ITSM 工单写回失败${suffix}`;
  }
}
