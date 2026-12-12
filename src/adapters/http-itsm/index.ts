import { formatHospitalLocalIso } from '../../core/attribution/align.ts';
import type { LineEncoding } from '../../core/types.ts';
import {
  ADAPTER_ERROR_CODES,
  type AdapterProbe,
  type AdapterWarning,
  type LoadOptions,
  type RawRecord,
  type SourceAdapter,
  type ViewQuery,
} from '../types.ts';
import {
  ITSM_ERROR_CODES,
  ItsmHttpError,
  classifyHttpStatus,
  describeFailure,
  parseRetryAfter,
  worthRetrying,
} from './errors.ts';

/**
 * 取数形态③：**院内 ITSM 工单历史**（正式 HTTP 接口，只读）。
 *
 * 这一路读的是「同事当初怎么描述这个故障」—— **自由文本**。
 * 网关侧说的是 `ORA-12541 / TNS:no listener`，HIS 视图说的是单据状态，
 * 工单里写的是「结算平台晚上传不上去，收费那边说结算清单没收到」，
 * 三处措辞完全不同、又没有统一错误码表 —— 这正是模型相对规则
 * **不可替代**的地方（`spec.md` §7），也是跨源拼接里「源C」的存在理由。
 *
 * ── 这个适配器解决什么 ──────────────────────────────────────────────────
 *
 * 取数适配层三种形态里，只有这一路是**真 HTTP**：
 *
 * | 形态 | 协议 | 凭据位 | 失败特征 |
 * |---|---|---|---|
 * | 文件投递 | 本地目录 | `CF_GW_LOG_DIR`（无凭据） | 脏行（GBK / 半行 / 续行） |
 * | 只读 SQL 视图 | Oracle | `CF_HIS_DSN` | 连不上 / 字段改名 / 无权限 |
 * | **本形态** | **HTTP + Bearer** | **`CF_ITSM_BASE_URL` + `CF_ITSM_TOKEN`** | **回执错误码 / 超时 / 部分成功 / 401 / 429** |
 *
 * 失败路径的**处置纪律**（`src/adapters/http-itsm/errors.ts` 逐条写死）：
 *
 * - **401 / 403** ⇒ **一次都不重试**。重试不会把错凭据变对，
 *   只会让值班工程师多等（源产品 `worth_redialing()` 的同一纪律）。
 * - **429** ⇒ 按 `Retry-After` 或指数退避重试；退避用尽 ⇒ 标「该源不可用」。
 * - **超时** ⇒ 该源不可用，**但网关日志与 HIS 视图两路照常**
 *   —— 不能因为工单系统挂了就不归因了。
 * - **翻页途中某页失败** ⇒ **已取到的数据保留**，标「部分成功」，不整批丢弃
 *   （丢弃 = 把已取到的证据从窗口里抹掉）。
 * - **回执错误码**（HTTP 200 但业务回执表示失败）⇒ `RECEIPT_ERROR`，
 *   请求已到达但业务侧拒绝，看回执码定位。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 1. **只重试「临时性拒绝」**
 *    （`github_ref/macro/crates/coding_agent_worker/src/runtime.rs` L117-130
 *    `worth_redialing()`：`!status.is_client_error() || status == 408 || status == 429`）：
 *    源产品**只重试 429 / 408 与服务端错误**，其它 4xx 直接告诉运维
 *    「配置或凭据要人改」。融合后：`worthRetrying()` 逐字照搬这条纪律。
 *
 * 2. **指数退避 + 退避上限**
 *    （同文件 L132-136 `ExponentialBackoff::from_millis(2).factor(500).max_delay(MAX_RECONNECT_DELAY)`，
 *    上限 30s）：融合后：429 退避同样带上限（默认 30s），**退避用尽 ⇒ 标该源不可用，
 *    不无限打**。
 *
 * 3. **坏消息 warn-and-continue**
 *    （`github_ref/macro/services/agent_harness_service/src/runtime_commands.rs` L57-69）：
 *    融合后：翻页途中某一页失败 ⇒ 已取数据保留 + 标「部分成功」，
 *    **单条工单字段缺失** ⇒ 跳过该条并计数，其余工单照常产出。
 *
 * 4. **凭据位缺失即明确失败**
 *    （`github_ref/macro/services/lexical-service/src/server.ts` L30-40
 *    `requiredVars` + `process.exit(1)`）：`CF_ITSM_BASE_URL` / `CF_ITSM_TOKEN`
 *    缺 ⇒ `CONFIG_MISSING` 并指名变量名，**不静默用默认地址**。
 */

/** 院内 ITSM 根地址的环境变量名（**凭据位**）。 */
export const ITSM_BASE_URL_ENV = 'CF_ITSM_BASE_URL';

/** 院内 ITSM 访问令牌的环境变量名（**凭据位**）。 */
export const ITSM_TOKEN_ENV = 'CF_ITSM_TOKEN';

/** 工单历史的只读端点（与出站写回端点 `POST /api/v1/tickets` 同源不同方法）。 */
export const ITSM_TICKETS_PATH = '/api/v1/tickets';

/** 适配器标识。 */
export const ITSM_ADAPTER_ID = 'itsm-ticket';

/** 定位串的文件名部分（工单历史不是文件，用资源名占位）。 */
export const ITSM_FILE_LABEL = 'tickets';

/** 定位串前缀（判定内核 `inferEvidenceSource` 按 `^(itsm|ticket)` 识别来源）。 */
export const ITSM_LOCATOR_PREFIX = 'itsm_ticket:';

/** 单次读取的条数上限（超过即标「已截断」）。 */
export const ITSM_DEFAULT_MAX_RECORDS = 500;

/** 每页条数（默认）。 */
export const ITSM_DEFAULT_PAGE_SIZE = 50;

/** 单次 HTTP 往返时限（毫秒，默认）。 */
export const ITSM_DEFAULT_TIMEOUT_MS = 8000;

/** 可重试错误的最大重试次数（默认；0 = 不重试）。 */
export const ITSM_DEFAULT_MAX_RETRIES = 2;

/** 指数退避基数（毫秒）。 */
export const ITSM_DEFAULT_BACKOFF_BASE_MS = 500;

/** 指数退避上限（毫秒）—— 对齐源产品 `MAX_RECONNECT_DELAY = 30s`。 */
export const ITSM_DEFAULT_BACKOFF_MAX_MS = 30_000;

/**
 * 回执码里**表示成功**的取值。
 *
 * 院内 ITSM 的回执码各家写法不一（数字串 / 字符串 / 大小写混写），
 * 这里认全；**认不出来的一律当失败**（`RECEIPT_ERROR`）——
 * 把未知回执当成功，等于把「拒绝」当成「办好了」。
 */
export const ITSM_SUCCESS_RECEIPT_CODES: readonly string[] = [
  '0',
  '0000',
  '200',
  'ok',
  'success',
  'true',
];

/** 工单历史的一条记录（本模块内部的原始形状，与判定内核的 `ItsmTicketRecord` 对齐）。 */
export interface ItsmTicketRecord {
  /** 工单号。 */
  ticket_id: string;
  /** 接口编码。 */
  interface_code?: string | undefined;
  /** 创建时间（ISO8601，院内本地时区）。 */
  created_at?: string | undefined;
  /** 自由文本描述（同事当初怎么写的）。 */
  description?: string | undefined;
  /** 工单状态。 */
  status?: string | undefined;
  /** 定位串（默认 `itsm_ticket:<工单号>`）。 */
  locator?: string | undefined;
}

/** 工单记录的统一字段（写进 `RawRecord.fields`）。 */
export interface ItsmTicketFields {
  /** 工单号。 */
  ticket_id: string;
  /** 接口编码（工单里没写就留空，**不猜**）。 */
  interface_code: string;
  /** 工单状态。 */
  status: string;
  /** 创建时间（原始值）。 */
  created_at: string;
  /** 自由文本描述。 */
  description: string;
}

/** 一次读取的统计。 */
export interface ItsmStats {
  /** 已翻页数。 */
  pages: number;
  /** 源返回条数。 */
  fetched: number;
  /** 产出统一记录的条数。 */
  mapped: number;
  /** 跳过的条数（缺工单号 / 缺创建时间）。 */
  skipped: number;
  /** **是否被上限截断**（取到上限但还有下一页）。 */
  truncated: boolean;
  /** **是否部分成功**（某页取失败但已取到部分数据）。 */
  partial: boolean;
  /** 部分成功的原因（中文说明）。 */
  partial_reason?: string | undefined;
  /** 部分成功时的错误码。 */
  error_code?: string | undefined;
  /** 实际重试次数。 */
  retries: number;
  /** 本次条数上限。 */
  max_records: number;
}

/** 一次读取的完整结果（CLI 与测试用）。 */
export interface ItsmLoadResult {
  /** 工单记录。 */
  tickets: ItsmTicketRecord[];
  /** 统一原始记录。 */
  records: RawRecord[];
  /** 统计。 */
  stats: ItsmStats;
}

/** 适配器构造参数。 */
export interface ItsmAdapterOptions {
  /** 根地址；不传则读环境变量 `CF_ITSM_BASE_URL`。 */
  base_url?: string | undefined;
  /** 访问令牌；不传则读环境变量 `CF_ITSM_TOKEN`。 */
  token?: string | undefined;
  /** 单次 HTTP 往返时限（毫秒）。 */
  timeout_ms?: number | undefined;
  /** 可重试错误的最大重试次数。 */
  max_retries?: number | undefined;
  /** 条数上限（超过即标「已截断」）。 */
  max_records?: number | undefined;
  /** 每页条数。 */
  page_size?: number | undefined;
  /** 指数退避基数（毫秒）。 */
  backoff_base_ms?: number | undefined;
  /** 指数退避上限（毫秒）。 */
  backoff_max_ms?: number | undefined;
  /** 注入的 fetch 实现（测试替身 / 复用连接）。 */
  fetch_impl?: typeof fetch | undefined;
  /** 注入的等待实现（测试替身：不真的睡）。 */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** 一页的解析结果。 */
interface PageResult {
  /** 工单记录。 */
  tickets: ItsmTicketRecord[];
  /** 是否还有下一页。 */
  has_more: boolean;
  /** 总条数（源给了才有）。 */
  total?: number | undefined;
  /** 本页条数上限。 */
  page_size: number;
}

/** 从对象里取第一个存在的键（兼容 snake / camel 两种写法）。 */
function pick(source: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      const value = source[key];
      if (value !== undefined && value !== null) return value;
    }
  }
  return undefined;
}

/** 取字符串（数字也转字符串；其它类型一律空串）。 */
function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return '';
}

/** 判断一个值是不是「成功回执」。 */
export function isSuccessReceipt(code: string): boolean {
  return ITSM_SUCCESS_RECEIPT_CODES.includes(code.trim().toLowerCase());
}

/**
 * 从响应体里读回执码。
 *
 * 兼容 `code` / `receipt_code` / `receiptCode` / `error_code` / `errorCode` /
 * `status` / `result_code` / `resultCode` 几种写法。
 *
 * @param body 解析后的响应体
 * @returns 回执码（没有则空串）
 */
export function readReceiptCode(body: Record<string, unknown>): string {
  const value = pick(body, [
    'code',
    'receipt_code',
    'receiptCode',
    'error_code',
    'errorCode',
    'result_code',
    'resultCode',
    'status',
  ]);
  return asText(value);
}

/**
 * 把一条原始工单 JSON 归一成 {@link ItsmTicketRecord}。
 *
 * 字段名兼容多种写法（院内不同厂商的 ITSM 字段名不统一）：
 * `ticket_id` / `ticketId` / `id` / `ticket_no`；
 * `created_at` / `createdAt` / `create_time` / `created`；
 * `description` / `desc` / `content` / `summary` / `detail`。
 *
 * @param raw 原始工单对象
 * @returns 归一后的工单记录（**缺工单号时返回空对象**，由调用方跳过）
 */
export function normalizeTicket(raw: unknown): ItsmTicketRecord {
  if (typeof raw !== 'object' || raw === null) return { ticket_id: '' };
  const row = raw as Record<string, unknown>;
  const ticketId = asText(pick(row, ['ticket_id', 'ticketId', 'ticket_no', 'ticketNo', 'id']));
  if (ticketId === '') return { ticket_id: '' };

  const createdRaw = asText(pick(row, ['created_at', 'createdAt', 'create_time', 'createTime', 'created']));
  const created = createdRaw === '' ? undefined : normalizeCreatedAt(createdRaw);

  return {
    ticket_id: ticketId,
    interface_code: asText(pick(row, ['interface_code', 'interfaceCode', 'interface'])) || undefined,
    created_at: created,
    description: asText(pick(row, ['description', 'desc', 'content', 'summary', 'detail'])) || undefined,
    status: asText(pick(row, ['status', 'state', 'ticket_status', 'ticketStatus'])) || undefined,
    locator: `${ITSM_LOCATOR_PREFIX}${ticketId}`,
  };
}

/**
 * 把工单创建时间归一成院内本地时区 ISO8601。
 *
 * 认三种写法：完整 ISO8601、`YYYY-MM-DD HH:mm:ss`（院内最常见）、
 * `YYYY-MM-DDTHH:mm:ss`（无时区，按院内本地时区理解）。
 *
 * @param value 原始时间字符串
 * @returns 归一后的 ISO8601；认不出来返回 `undefined`
 */
export function normalizeCreatedAt(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const withSpace = trimmed.replace(' ', 'T');
  const ms = Date.parse(withSpace);
  if (Number.isNaN(ms)) return undefined;
  return formatHospitalLocalIso(ms);
}

/**
 * 取工单历史（只读）。
 *
 * 用法：
 * ```ts
 * const adapter = new ItsmAdapter();
 * const probe = await adapter.probe();
 * if (!probe.ok) throw new Error(probe.message);   // 源不可用 ⇒ 明确失败
 * const result = await adapter.loadTickets();
 * ```
 */
export class ItsmAdapter implements SourceAdapter {
  readonly id = ITSM_ADAPTER_ID;
  readonly label = '院内 ITSM 工单历史';

  private readonly options: ItsmAdapterOptions;
  private lastStats: ItsmStats | undefined;
  /** 本次读取期间的实际重试次数（写进统计）。 */
  private retryCount = 0;

  constructor(options: ItsmAdapterOptions = {}) {
    this.options = options;
  }

  /** 上一次读取的统计。 */
  stats(): ItsmStats | undefined {
    return this.lastStats;
  }

  /**
   * 取根地址与令牌。
   *
   * **凭据位缺失即明确失败**（源产品 `lexical-service/src/server.ts` L30-40 的
   * `requiredVars` 纪律）：缺 ⇒ `CONFIG_MISSING` 并指名变量名。
   *
   * @throws {ItsmHttpError} `CONFIG_MISSING` / `REQUEST_REJECTED`
   */
  resolveConfig(): { baseUrl: string; token: string } {
    const rawBase = this.options.base_url ?? process.env[ITSM_BASE_URL_ENV];
    if (rawBase === undefined || rawBase.trim() === '') {
      throw new ItsmHttpError(
        ITSM_ERROR_CODES.CONFIG_MISSING,
        describeFailure(ITSM_ERROR_CODES.CONFIG_MISSING),
        { env: ITSM_BASE_URL_ENV },
      );
    }
    const rawToken = this.options.token ?? process.env[ITSM_TOKEN_ENV];
    if (rawToken === undefined || rawToken.trim() === '') {
      throw new ItsmHttpError(
        ITSM_ERROR_CODES.CONFIG_MISSING,
        describeFailure(ITSM_ERROR_CODES.CONFIG_MISSING),
        { env: ITSM_TOKEN_ENV },
      );
    }
    const baseUrl = rawBase.trim().replace(/\/+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new ItsmHttpError(
        ITSM_ERROR_CODES.REQUEST_REJECTED,
        `${describeFailure(ITSM_ERROR_CODES.REQUEST_REJECTED)}：${ITSM_BASE_URL_ENV} 不是合法绝对地址`,
        { env: ITSM_BASE_URL_ENV },
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ItsmHttpError(
        ITSM_ERROR_CODES.REQUEST_REJECTED,
        `${describeFailure(ITSM_ERROR_CODES.REQUEST_REJECTED)}：${ITSM_BASE_URL_ENV} 只支持 http/https`,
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

  /**
   * 拼工单历史的取数 URL。
   *
   * 分页参数按接口约定：`page`（1 起）+ `page_size`；
   * 查询条件可选：`interface_code` / `created_after` / `created_before`。
   *
   * @param page 页码（1 起）
   * @param pageSize 每页条数
   * @param query 查询条件
   */
  buildUrl(page: number, pageSize: number, query: ViewQuery = {}): string {
    const { baseUrl } = this.resolveConfig();
    const url = new URL(`${baseUrl}${ITSM_TICKETS_PATH}`);
    url.searchParams.set('page', String(page));
    url.searchParams.set('page_size', String(pageSize));
    if (query.interface_code !== undefined && query.interface_code !== '') {
      url.searchParams.set('interface_code', query.interface_code);
    }
    if (query.window_start !== undefined && query.window_start !== '') {
      url.searchParams.set('created_after', query.window_start);
    }
    if (query.window_end !== undefined && query.window_end !== '') {
      url.searchParams.set('created_before', query.window_end);
    }
    return url.toString();
  }

  /**
   * 发一次请求（带超时）。
   *
   * 超时 ⇒ `TIMEOUT`；连不上（DNS 失败 / 连接被拒 / 连接被重置）⇒ `NETWORK_ERROR`。
   * **口令不出现在任何错误信息里。**
   *
   * @param url 取数 URL
   */
  private async requestOnce(url: string): Promise<Response> {
    const { token } = this.resolveConfig();
    const timeoutMs = this.options.timeout_ms ?? ITSM_DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      return await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      const raw = error instanceof Error ? error.message : String(error);
      if (name === 'AbortError' || name === 'TimeoutError') {
        throw new ItsmHttpError(
          ITSM_ERROR_CODES.TIMEOUT,
          describeFailure(ITSM_ERROR_CODES.TIMEOUT, `单次往返超过 ${timeoutMs}ms`),
          { timeout_ms: timeoutMs },
        );
      }
      throw new ItsmHttpError(
        ITSM_ERROR_CODES.NETWORK_ERROR,
        describeFailure(ITSM_ERROR_CODES.NETWORK_ERROR, raw),
        {},
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 退避等待。
   *
   * `Retry-After` 优先（秒数 / HTTP 日期两种写法都认），
   * 认不出来 ⇒ 指数退避；两种都受**退避上限**约束（默认 30s）。
   *
   * @param attempt 当前已重试次数（0 起）
   * @param retryAfterHeader `Retry-After` 头的原始值
   */
  private async backoff(attempt: number, retryAfterHeader?: string | null): Promise<void> {
    const base = this.options.backoff_base_ms ?? ITSM_DEFAULT_BACKOFF_BASE_MS;
    const max = this.options.backoff_max_ms ?? ITSM_DEFAULT_BACKOFF_MAX_MS;
    const suggested = parseRetryAfter(retryAfterHeader ?? undefined, Date.now());
    const exponential = Math.min(base * 2 ** attempt, max);
    const delay = Math.min(suggested ?? exponential, max);
    await this.wait(delay);
  }

  /**
   * 解析一页响应。
   *
   * - **回执错误码**（HTTP 200 但业务回执表示失败）⇒ `RECEIPT_ERROR`；
   * - 响应体不是合法 JSON / 结构对不上 ⇒ `BAD_RESPONSE`。
   *
   * @param res HTTP 响应
   * @param page 页码
   * @param pageSize 每页条数
   */
  private async parsePage(res: Response, page: number, pageSize: number): Promise<PageResult> {
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ItsmHttpError(
        ITSM_ERROR_CODES.BAD_RESPONSE,
        describeFailure(ITSM_ERROR_CODES.BAD_RESPONSE, '响应体不是合法 JSON'),
        { page },
      );
    }

    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      const row = body as Record<string, unknown>;
      const receipt = readReceiptCode(row);
      if (receipt !== '' && !isSuccessReceipt(receipt)) {
        throw new ItsmHttpError(
          ITSM_ERROR_CODES.RECEIPT_ERROR,
          describeFailure(ITSM_ERROR_CODES.RECEIPT_ERROR, `回执码 ${receipt}`),
          { page, receipt_code: receipt },
          { receipt_code: receipt },
        );
      }
      if (row.success === false) {
        throw new ItsmHttpError(
          ITSM_ERROR_CODES.RECEIPT_ERROR,
          describeFailure(ITSM_ERROR_CODES.RECEIPT_ERROR, '响应体 success=false'),
          { page },
          { receipt_code: receipt === '' ? 'success=false' : receipt },
        );
      }
    }

    const list = extractTicketList(body);
    if (list === undefined) {
      throw new ItsmHttpError(
        ITSM_ERROR_CODES.BAD_RESPONSE,
        describeFailure(ITSM_ERROR_CODES.BAD_RESPONSE, '响应体里找不到工单数组'),
        { page },
      );
    }

    const tickets = list.map((item) => normalizeTicket(item));
    const row = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const totalRaw = pick(row, ['total', 'total_count', 'totalCount']);
    const total = typeof totalRaw === 'number' && Number.isFinite(totalRaw) ? totalRaw : undefined;
    const hasMoreRaw = pick(row, ['has_more', 'hasMore', 'more']);
    const hasMore =
      typeof hasMoreRaw === 'boolean'
        ? hasMoreRaw
        : total !== undefined
          ? page * pageSize < total
          : list.length >= pageSize;

    return { tickets, has_more: hasMore, total, page_size: pageSize };
  }

  /**
   * 取一页（带重试与退避）。
   *
   * **只重试「值得再试」的错误**（429 / 5xx / 网络 / 超时），
   * 401 / 403 / 其它 4xx / 回执错误 / 响应结构不对 ⇒ 一次都不重试。
   *
   * @param page 页码（1 起）
   * @param pageSize 每页条数
   * @param query 查询条件
   */
  private async fetchPage(page: number, pageSize: number, query: ViewQuery = {}): Promise<PageResult> {
    const maxRetries = this.options.max_retries ?? ITSM_DEFAULT_MAX_RETRIES;
    const url = this.buildUrl(page, pageSize, query);
    let attempt = 0;
    let lastError: ItsmHttpError | undefined;
    this.retryCount = 0;

    while (attempt <= maxRetries) {
      try {
        const res = await this.requestOnce(url);
        if (res.status !== 200) {
          const code = classifyHttpStatus(res.status);
          const error = new ItsmHttpError(
            code,
            describeFailure(code, `HTTP ${res.status}`),
            { page, http_status: res.status },
            { http_status: res.status },
          );
          if (!worthRetrying(code) || attempt >= maxRetries) throw error;
          lastError = error;
          this.retryCount += 1;
          await this.backoff(attempt, res.headers.get('retry-after'));
          attempt += 1;
          continue;
        }
        return await this.parsePage(res, page, pageSize);
      } catch (error) {
        if (!(error instanceof ItsmHttpError)) throw error;
        if (!worthRetrying(error.code) || attempt >= maxRetries) throw error;
        lastError = error;
        this.retryCount += 1;
        await this.backoff(attempt, undefined);
        attempt += 1;
      }
    }

    throw (
      lastError ??
      new ItsmHttpError(ITSM_ERROR_CODES.SERVER_ERROR, describeFailure(ITSM_ERROR_CODES.SERVER_ERROR))
    );
  }

  /**
   * 探活：凭据位在不在、端点通不通、回执认不认。
   *
   * **任一步失败 ⇒ `ok: false` 并带明确错误码**；
   * 「源不可用」绝不静默当空结果（spec.md §5.2 R17 / R21）。
   */
  async probe(): Promise<AdapterProbe> {
    try {
      const { baseUrl } = this.resolveConfig();
      const page = await this.fetchPage(1, 1);
      const host = new URL(baseUrl).host;
      return {
        ok: true,
        adapter_id: this.id,
        message: `院内 ITSM 工单历史可用：${host}${ITSM_TICKETS_PATH} · 本次读到 ${page.tickets.length} 条`,
        details: {
          host,
          path: ITSM_TICKETS_PATH,
          tickets_read: page.tickets.length,
          total: page.total ?? -1,
        },
      };
    } catch (error) {
      if (error instanceof ItsmHttpError) {
        return {
          ok: false,
          adapter_id: this.id,
          error_code: error.code,
          message: error.message,
          details: error.details,
        };
      }
      const code = ITSM_ERROR_CODES.NETWORK_ERROR;
      return {
        ok: false,
        adapter_id: this.id,
        error_code: code,
        message: describeFailure(code, error instanceof Error ? error.message : String(error)),
      };
    }
  }

  /**
   * 读工单历史，产出**统一原始记录**。
   *
   * - 源不可用（凭据缺失 / 401 / 403 / 429 退避用尽 / 超时 / 连不上）⇒ **抛错**，
   *   不返回空数组；
   * - 某一页取失败但已取到数据 ⇒ **保留已取数据并标「部分成功」**，不整批丢弃；
   * - 单条工单字段缺失（缺工单号 / 缺创建时间）⇒ **跳过该条并计数**，
   *   其余工单照常产出（warn-and-continue）。
   *
   * @param options 读取选项
   */
  async *load(options: LoadOptions = {}): AsyncIterable<RawRecord> {
    const result = await this.loadTickets(options);
    for (const record of result.records) yield record;
  }

  /**
   * 读工单历史（实现体）：同时返回工单记录与统一原始记录。
   *
   * @param options 读取选项
   */
  async loadTickets(options: LoadOptions = {}): Promise<ItsmLoadResult> {
    this.resolveConfig();
    const pageSize = this.options.page_size ?? ITSM_DEFAULT_PAGE_SIZE;
    const maxRecords = this.options.max_records ?? ITSM_DEFAULT_MAX_RECORDS;
    const query = options.view_query ?? {};

    const tickets: ItsmTicketRecord[] = [];
    const records: RawRecord[] = [];
    let pages = 0;
    let fetched = 0;
    let skipped = 0;
    let truncated = false;
    let partial = false;
    let partialReason: string | undefined;
    let errorCode: string | undefined;

    let page = 1;
    // 翻页循环：取完 / 触达上限 / 某页失败 ⇒ 停。
    for (;;) {
      let result: PageResult;
      try {
        result = await this.fetchPage(page, pageSize, query);
      } catch (error) {
        if (error instanceof ItsmHttpError) {
          if (fetched > 0) {
            // **部分成功**：已取到的数据保留，标「部分成功」，不整批丢弃。
            partial = true;
            partialReason = error.message;
            errorCode = error.code;
            options.on_warn?.({
              adapter_id: this.id,
              code: ITSM_ERROR_CODES.PAGE_FAILED,
              message: `${error.message}（已取 ${fetched} 条保留，标「部分成功」）`,
            });
            break;
          }
          // 一条都没取到 ⇒ 该源不可用，明确报错。
          throw error;
        }
        throw error;
      }

      pages += 1;
      fetched += result.tickets.length;

      for (const ticket of result.tickets) {
        if (records.length >= maxRecords) {
          // 触达上限：**本页还有剩** ⇒ 标「已截断」。
          truncated = true;
          break;
        }
        if (ticket.ticket_id === '') {
          skipped += 1;
          options.on_warn?.({
            adapter_id: this.id,
            code: 'TICKET_WITHOUT_ID',
            message: `第 ${page} 页有一条工单没有工单号，该条跳过`,
          });
          continue;
        }
        if (ticket.created_at === undefined) {
          skipped += 1;
          options.on_warn?.({
            adapter_id: this.id,
            code: 'TICKET_TIME_UNPARSABLE',
            file: ticket.ticket_id,
            message: `工单 ${ticket.ticket_id} 的创建时间解析不出来，该条跳过`,
          });
          continue;
        }
        tickets.push(ticket);
        records.push(this.toRawRecord(ticket, records.length + 1));
      }

      if (truncated) {
        options.on_warn?.({
          adapter_id: this.id,
          code: 'RESULT_TRUNCATED',
          message: `已取到上限 ${maxRecords} 条，仍有后续页，结果标「已截断」`,
        });
        break;
      }
      if (!result.has_more) break;
      page += 1;
    }

    this.lastStats = {
      pages,
      fetched,
      mapped: records.length,
      skipped,
      truncated,
      partial,
      partial_reason: partialReason,
      error_code: errorCode,
      retries: this.retryCount,
      max_records: maxRecords,
    };

    return { tickets, records, stats: this.lastStats };
  }

  /**
   * 把工单记录转成**统一原始记录**。
   *
   * 缺的地方**留空不臆造**（与 HIS 视图适配器同一纪律）：
   * 工单里没有请求流水号、没有错误码 ⇒ 留空（那两样只有网关侧有）。
   *
   * @param ticket 工单记录
   * @param lineNo 本次读取结果集内的序号（1 起，跨页连续）
   */
  private toRawRecord(ticket: ItsmTicketRecord, lineNo: number): RawRecord {
    const fields: ItsmTicketFields = {
      ticket_id: ticket.ticket_id,
      interface_code: ticket.interface_code ?? '',
      status: ticket.status ?? '',
      created_at: ticket.created_at ?? '',
      description: ticket.description ?? '',
    };
    const snippet =
      fields.description !== ''
        ? fields.description
        : `工单 ${fields.ticket_id} 接口=${fields.interface_code} 状态=${fields.status} 创建时间=${fields.created_at}`;
    const encoding: LineEncoding = 'utf-8';
    return {
      line_no: lineNo,
      occurred_at: ticket.created_at ?? '',
      level: 'INFO',
      interface_code: fields.interface_code,
      request_serial: '',
      error_code: '',
      fields: { ...fields },
      snippet,
      encoding,
      continuation_lines: 0,
      source: ITSM_ADAPTER_ID,
      file_label: ITSM_FILE_LABEL,
      dirty_kinds: [],
    };
  }
}

/**
 * 从响应体里把工单数组抠出来。
 *
 * 兼容 `data` / `items` / `records` / `list` / `tickets` / `rows` / `result`
 * 几种常见包装，以及**直接返回一个裸数组**的极简写法。
 *
 * @param body 解析后的响应体
 * @returns 工单数组；找不到返回 `undefined`
 */
function extractTicketList(body: unknown): unknown[] | undefined {
  if (Array.isArray(body)) return body;
  if (typeof body !== 'object' || body === null) return undefined;
  const row = body as Record<string, unknown>;
  for (const key of ['data', 'items', 'records', 'list', 'tickets', 'rows', 'result']) {
    const value = row[key];
    if (Array.isArray(value)) return value;
  }
  return undefined;
}

/**
 * 适配器的**统一入口**：返回一个满足 `SourceAdapter` 端口的适配器。
 *
 * @param options 适配器选项
 */
export function createItsmAdapter(options: ItsmAdapterOptions = {}): SourceAdapter {
  return new ItsmAdapter(options);
}

/** 供上层复用：错误码全集与通用适配器错误码。 */
export { ITSM_ERROR_CODES, ADAPTER_ERROR_CODES };
