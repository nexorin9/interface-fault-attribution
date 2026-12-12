/**
 * 院内 ITSM 工单历史取数（取数适配层③）的**错误码**与**错误类型**。
 *
 * ── 为什么这张表要单独列 ────────────────────────────────────────────────
 *
 * ITSM 是**出站写回的唯一对端**（`POST /api/v1/tickets`，见 spec.md §2.3），
 * 同一个对端还提供**工单历史只读**（`GET /api/v1/tickets`）。
 * 只读这一路的失败与模型网关那一路**长得像但处置完全不同**：
 *
 * - 模型网关 401 ⇒ 停自动路径、降级规则对账；
 * - ITSM 401 ⇒ 凭据无效，**工单历史这条路整个不可用**，
 *   但**网关日志与 HIS 视图两路照常**（不能因为工单系统挂了就不归因了）。
 *
 * 所以每个错误码都必须回答一句话：**「值班工程师现在该做什么」**。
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
 * —— 源产品的重试纪律：**只有「临时性拒绝」（429 / 408）与服务端错误才重试**，
 * 其它 4xx（401 / 403 / 404 …）**不重试**，直接告诉运维「配置或凭据要人改」。
 * 融合后：`src/adapters/http-itsm/index.ts` 的 `worthRetrying()` 逐字照搬这条纪律 ——
 * 429 走退避重试，401/403 **一次都不重试**（重试也不会让错凭据变对，
 * 只会把值班工程师的等待时间拉长）。
 *
 * 参考实现 2：`github_ref/macro/crates/coding_agent_worker/src/runtime.rs` L132-136
 *
 * ```rust
 * fn reconnect_strategy() -> ExponentialBackoff {
 *     ExponentialBackoff::from_millis(2).factor(500).max_delay(MAX_RECONNECT_DELAY)
 * }
 * ```
 *
 * —— 源产品用**指数退避 + 退避上限**（`MAX_RECONNECT_DELAY = 30s`），
 * 而不是无限重试。融合后：429 退避同样带上限（默认 30s），
 * 退避次数用尽 ⇒ 标「该源不可用」，**不无限打**。
 *
 * 参考实现 3：`github_ref/macro/services/agent_harness_service/src/runtime_commands.rs` L57-69
 * （坏消息 `warn` 一下 `continue`，**不中断整批**）
 *
 * 融合后：翻页途中某一页失败 ⇒ **已取到的数据保留**，标「部分成功」，
 * 不整批丢弃（丢弃 = 把已取到的证据从窗口里抹掉）。
 */

/** ITSM 取数（工单历史只读）的错误码。 */
export const ITSM_ERROR_CODES = {
  /** 凭据位缺失：`CF_ITSM_BASE_URL` 或 `CF_ITSM_TOKEN` 没配。 */
  CONFIG_MISSING: 'CONFIG_MISSING',
  /** 令牌无效（HTTP 401）：**不重试**，指名字段让运维去换凭据。 */
  AUTH_INVALID: 'AUTH_INVALID',
  /** 无权访问（HTTP 403）：**不重试**，让运维去申请权限。 */
  FORBIDDEN: 'FORBIDDEN',
  /** 端点拒绝请求（其它 4xx，如 404 / 400）：**不重试**。 */
  REQUEST_REJECTED: 'REQUEST_REJECTED',
  /** 被限流（HTTP 429）：按 `Retry-After` 或指数退避重试；退避用尽 ⇒ 该源不可用。 */
  RATE_LIMITED: 'RATE_LIMITED',
  /** 请求超时：单次 HTTP 往返超过时限。 */
  TIMEOUT: 'TIMEOUT',
  /** 服务端错误（HTTP 5xx）。 */
  SERVER_ERROR: 'SERVER_ERROR',
  /** 连不上（连接被拒 / DNS 失败 / 连接被重置）。 */
  NETWORK_ERROR: 'NETWORK_ERROR',
  /** **回执错误码**：HTTP 200，但响应体里的业务回执码表示失败。 */
  RECEIPT_ERROR: 'RECEIPT_ERROR',
  /** 响应体不是合法 JSON，或结构与约定不符。 */
  BAD_RESPONSE: 'BAD_RESPONSE',
  /** 翻页途中某一页失败（⇒ **部分成功**，已取数据保留）。 */
  PAGE_FAILED: 'PAGE_FAILED',
} as const;

export type ItsmErrorCode = (typeof ITSM_ERROR_CODES)[keyof typeof ITSM_ERROR_CODES];

/**
 * ITSM 取数的错误。
 *
 * **只在「源不可用 / 源结构变了 / 某一页取不成」时抛出**；
 * 单条工单的字段缺失（缺 `ticket_id` / 缺 `created_at`）走跳过 + 计数，不抛异常
 * （warn-and-continue）。
 */
export class ItsmHttpError extends Error {
  /** 错误码。 */
  readonly code: ItsmErrorCode;
  /** HTTP 状态码（没拿到响应时为空）。 */
  readonly http_status?: number | undefined;
  /** 回执错误码（HTTP 200 但业务回执表示失败时）。 */
  readonly receipt_code?: string | undefined;
  /** 补充信息。 */
  readonly details: Record<string, string | number | boolean>;

  constructor(
    code: ItsmErrorCode,
    message: string,
    details: Record<string, string | number | boolean> = {},
    extra: { http_status?: number | undefined; receipt_code?: string | undefined } = {},
  ) {
    super(message);
    this.name = 'ItsmHttpError';
    this.code = code;
    this.details = details;
    this.http_status = extra.http_status;
    this.receipt_code = extra.receipt_code;
  }
}

/**
 * 把 HTTP 状态码映射成本适配器的错误码。
 *
 * 纪律照搬源产品 `worth_redialing()`：**只有 429 与 5xx 是「值得再试」的**，
 * 其它 4xx 都是「要人改配置/凭据」的一类。
 *
 * @param status HTTP 状态码
 */
export function classifyHttpStatus(status: number): ItsmErrorCode {
  if (status === 401) return ITSM_ERROR_CODES.AUTH_INVALID;
  if (status === 403) return ITSM_ERROR_CODES.FORBIDDEN;
  if (status === 429) return ITSM_ERROR_CODES.RATE_LIMITED;
  if (status >= 500) return ITSM_ERROR_CODES.SERVER_ERROR;
  if (status >= 400) return ITSM_ERROR_CODES.REQUEST_REJECTED;
  return ITSM_ERROR_CODES.BAD_RESPONSE;
}

/**
 * 这个错误**值不值得再试一次**。
 *
 * 值得：429（限流，稍后可能好）、5xx（服务端抖动）、408（超时）、
 * 连接层失败（网络抖动）。
 * 不值得：401 / 403 / 其它 4xx —— 重试不会把错凭据变对，只会让值班工程师多等。
 *
 * @param code 错误码
 */
export function worthRetrying(code: ItsmErrorCode): boolean {
  return (
    code === ITSM_ERROR_CODES.RATE_LIMITED ||
    code === ITSM_ERROR_CODES.SERVER_ERROR ||
    code === ITSM_ERROR_CODES.NETWORK_ERROR ||
    code === ITSM_ERROR_CODES.TIMEOUT
  );
}

/**
 * 解析 `Retry-After` 头。
 *
 * 两种写法都认（RFC 9110）：**秒数**（`Retry-After: 30`）与
 * **HTTP 日期**（`Retry-After: Wed, 21 Oct 2026 07:28:00 GMT`）。
 * 认不出来 ⇒ 返回 `undefined`，由调用方改用指数退避。
 *
 * @param header `Retry-After` 头的原始值
 * @param nowMs 当前时刻（毫秒），用于换算 HTTP 日期
 * @returns 建议等待的毫秒数
 */
export function parseRetryAfter(header: string | undefined | null, nowMs: number): number | undefined {
  const text = (header ?? '').trim();
  if (text === '') return undefined;

  if (/^\d+$/.test(text)) {
    return Number.parseInt(text, 10) * 1000;
  }

  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) return undefined;
  const delta = parsed - nowMs;
  return delta > 0 ? delta : 0;
}

/**
 * 生成一句值班工程师看得懂、且**指名**的失败说明。
 *
 * @param code 错误码
 * @param detail 补充细节（原始错误信息等）
 */
export function describeFailure(code: ItsmErrorCode, detail?: string): string {
  const suffix = detail === undefined || detail === '' ? '' : `：${detail}`;
  switch (code) {
    case ITSM_ERROR_CODES.CONFIG_MISSING:
      return '未配置院内 ITSM 凭据位：请设置环境变量 CF_ITSM_BASE_URL 与 CF_ITSM_TOKEN';
    case ITSM_ERROR_CODES.AUTH_INVALID:
      return `院内 ITSM 令牌无效（HTTP 401）：请更换 CF_ITSM_TOKEN（该源不可用，网关日志与 HIS 视图两路不受影响）${suffix}`;
    case ITSM_ERROR_CODES.FORBIDDEN:
      return `院内 ITSM 账号无权访问工单历史（HTTP 403）：请让 ITSM 管理员给该账号授权${suffix}`;
    case ITSM_ERROR_CODES.REQUEST_REJECTED:
      return `院内 ITSM 端点拒绝请求（HTTP 4xx）：请核对 CF_ITSM_BASE_URL 与请求参数${suffix}`;
    case ITSM_ERROR_CODES.RATE_LIMITED:
      return `院内 ITSM 限流（HTTP 429）：退避重试用尽，该源暂不可用（稍后再取，不要连续猛刷）${suffix}`;
    case ITSM_ERROR_CODES.TIMEOUT:
      return `院内 ITSM 请求超时：单次往返超过时限（该源不可用，稍后重试）${suffix}`;
    case ITSM_ERROR_CODES.SERVER_ERROR:
      return `院内 ITSM 服务端报错（HTTP 5xx）：该源暂不可用，稍后重试${suffix}`;
    case ITSM_ERROR_CODES.NETWORK_ERROR:
      return `院内 ITSM 连不上：网络不通或地址不对（找网管确认院内网策略）${suffix}`;
    case ITSM_ERROR_CODES.RECEIPT_ERROR:
      return `院内 ITSM 返回失败回执：请求已到达但业务侧拒绝（看回执码定位）${suffix}`;
    case ITSM_ERROR_CODES.BAD_RESPONSE:
      return `院内 ITSM 响应体不符合约定：不是合法 JSON 或字段结构对不上${suffix}`;
    case ITSM_ERROR_CODES.PAGE_FAILED:
      return `院内 ITSM 某一页取失败：已取到的数据保留，标「部分成功」${suffix}`;
    default:
      return `院内 ITSM 工单历史不可用${suffix}`;
  }
}
