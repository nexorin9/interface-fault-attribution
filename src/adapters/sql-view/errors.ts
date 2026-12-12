/**
 * HIS 只读视图适配器的**错误码**与**错误类型**。
 *
 * ── 为什么错误码要单列一张表 ──────────────────────────────────────────────
 *
 * 「查不成」和「查不到」是两回事（spec.md §5.2 R17 / R21）：
 *
 * - **查不到** —— 视图里确实没有这张单（`ORDER_STATUS` 查无此单）；
 * - **查不成** —— 连不上 / 没权限 / 视图改名了 / 池超时 / 编码对不上。
 *
 * 后者**必须显式报错**，不能退化成「空结果」—— 否则重算会把
 * 「HIS 挂了」当成「这张单没了」，把结论改错。
 *
 * 每个错误码都对应值班工程师能立刻行动的一句话：
 * 「ORA-12541 连不上」⇒ 找 DBA 看监听；「ORA-01031 无权限」⇒ 找 DBA 加只读授权；
 * 「视图结构变更」⇒ 找视图负责人核对列名。
 *
 * ── 与参考实现的语义对应（任务 27 要求留痕）───────────────────────────────
 *
 * `github_ref/macro/services/lexical-service/src/server.ts` L30-40：
 *
 * ```ts
 * const requiredVars = ['INTERNAL_AUTH_KEY', 'SYNC_SERVICE_AUTH_KEY', 'SYNC_SERVICE_URL'] as const;
 * for (const varName of requiredVars) {
 *   if (!env[varName]) { console.error(`Missing required environment variable: ${varName}`); process.exit(1); }
 * }
 * ```
 *
 * 源产品对**凭据位缺失**的处理是「指名 + 立即失败」，不是「用默认值接着跑」。
 * 融合后：`CF_HIS_DSN` 缺 ⇒ `CONFIG_MISSING` 并指名变量名；
 * 连不上 / 没权限 / 池超时 ⇒ 各自独立错误码，**不合并成一句「数据库有问题」**。
 */

/** HIS 只读视图适配器的错误码。 */
export const SQL_VIEW_ERROR_CODES = {
  /** 凭据位缺失：`CF_HIS_DSN` 没配。 */
  CONFIG_MISSING: 'CONFIG_MISSING',
  /** Oracle 驱动不可用（院内机未安装 `oracledb`）。 */
  DRIVER_UNAVAILABLE: 'DRIVER_UNAVAILABLE',
  /** 连不上：ORA-12541 / ORA-12154 / 连接被拒。 */
  CONNECT_FAILED: 'CONNECT_FAILED',
  /** 连接超时（TCP 层）。 */
  CONNECT_TIMEOUT: 'CONNECT_TIMEOUT',
  /** **连接池超时**：拿不到连接（池满 / 连接未归还）。 */
  POOL_TIMEOUT: 'POOL_TIMEOUT',
  /** 只读账号无权限：ORA-01031 / ORA-00942。 */
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  /** 视图不存在或只读账号看不到它：ORA-00942。 */
  VIEW_NOT_FOUND: 'VIEW_NOT_FOUND',
  /** **视图结构变更**：期望列探测不到（字段改名 / 视图被重建）。 */
  VIEW_SCHEMA_CHANGED: 'VIEW_SCHEMA_CHANGED',
  /** **编码对不上**：库字符集非 UTF-8 且兜底解码失败。 */
  ENCODING_MISMATCH: 'ENCODING_MISMATCH',
  /** 查询本身失败（其它错误）。 */
  QUERY_FAILED: 'QUERY_FAILED',
} as const;

export type SqlViewErrorCode = (typeof SQL_VIEW_ERROR_CODES)[keyof typeof SQL_VIEW_ERROR_CODES];

/**
 * HIS 只读视图适配器的错误。
 *
 * **只在「源不可用 / 源结构变了」时抛出**；
 * 行级脏数据（解码失败、缺列值）走跳过 + 计数，不抛异常（warn-and-continue）。
 */
export class SqlViewError extends Error {
  readonly code: SqlViewErrorCode;
  readonly details: Record<string, string | number | boolean>;

  constructor(
    code: SqlViewErrorCode,
    message: string,
    details: Record<string, string | number | boolean> = {},
  ) {
    super(message);
    this.name = 'SqlViewError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Oracle 错误码 / 系统错误码 → 本适配器错误码的映射表。
 *
 * 依据 Oracle 官方错误码：
 *
 * | Oracle 码 | 含义 | 归到 |
 * |---|---|---|
 * | `ORA-12541` | TNS:no listener（监听没起 / 地址错） | `CONNECT_FAILED` |
 * | `ORA-12154` | TNS:could not resolve the connect identifier | `CONNECT_FAILED` |
 * | `ORA-01031` | insufficient privileges（只读账号无权） | `PERMISSION_DENIED` |
 * | `ORA-00942` | table or view does not exist | `VIEW_NOT_FOUND` |
 * | `ORA-00904` | invalid identifier（列被改名 / SQL 写错） | `VIEW_SCHEMA_CHANGED` |
 * | `ORA-01013` | user requested cancel of query | `QUERY_FAILED` |
 * | `ORA-01790` | expression must have same datatype as its counterpart（字符集不一致） | `ENCODING_MISMATCH` |
 * | `ORA-18010` | timeout occurred while waiting for a connection（连接池取不到连接） | `POOL_TIMEOUT` |
 * | `NJS-040` | node-oracledb：Timeout exceeded while getting a connection from the pool | `POOL_TIMEOUT` |
 *
 * 系统级错误码（Node 出站层）：`ECONNREFUSED` / `ENOTFOUND` / `EAI_AGAIN` ⇒ 连不上；
 * `ETIMEDOUT` ⇒ 连接超时；`ECONNRESET` ⇒ 连接被重置。
 */
const ORACLE_CODE_MAP: Readonly<Record<string, SqlViewErrorCode>> = {
  'ORA-12541': SQL_VIEW_ERROR_CODES.CONNECT_FAILED,
  'ORA-12154': SQL_VIEW_ERROR_CODES.CONNECT_FAILED,
  'ORA-01031': SQL_VIEW_ERROR_CODES.PERMISSION_DENIED,
  'ORA-00942': SQL_VIEW_ERROR_CODES.VIEW_NOT_FOUND,
  'ORA-00904': SQL_VIEW_ERROR_CODES.VIEW_SCHEMA_CHANGED,
  'ORA-01013': SQL_VIEW_ERROR_CODES.QUERY_FAILED,
  'ORA-01790': SQL_VIEW_ERROR_CODES.ENCODING_MISMATCH,
  'ORA-18010': SQL_VIEW_ERROR_CODES.POOL_TIMEOUT,
  'NJS-040': SQL_VIEW_ERROR_CODES.POOL_TIMEOUT,
  ECONNREFUSED: SQL_VIEW_ERROR_CODES.CONNECT_FAILED,
  ENOTFOUND: SQL_VIEW_ERROR_CODES.CONNECT_FAILED,
  EAI_AGAIN: SQL_VIEW_ERROR_CODES.CONNECT_FAILED,
  ECONNRESET: SQL_VIEW_ERROR_CODES.CONNECT_FAILED,
  ETIMEDOUT: SQL_VIEW_ERROR_CODES.CONNECT_TIMEOUT,
};

/**
 * 从驱动抛出的错误里认出 Oracle / 系统错误码。
 *
 * 驱动报的错形态不一：`error.code`（`ORA-12541` / `ECONNREFUSED`）、
 * `error.message`（`ORA-12541: TNS:no listener`）、`error.errorNum`（12541）。
 * 三处都认一遍，认不出就交回调用方按「查询失败」处理。
 *
 * @param error 驱动抛出的错误
 */
export function extractOracleCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as { code?: unknown; message?: unknown; errorNum?: unknown };
  if (typeof candidate.code === 'string' && candidate.code !== '') return candidate.code;
  if (typeof candidate.errorNum === 'number' && Number.isFinite(candidate.errorNum)) {
    // Oracle 错误号是五位（942 ⇒ ORA-00942），补零才是能对上的码。
    return `ORA-${String(candidate.errorNum).padStart(5, '0')}`;
  }
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  const matched = /\b(ORA-\d{5})\b/.exec(message);
  if (matched?.[1]) return matched[1];
  const system = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT)\b/.exec(message);
  if (system?.[1]) return system[1];
  return undefined;
}

/**
 * 把驱动错误映射成适配器错误码；认不出就归 `QUERY_FAILED`。
 *
 * @param error 驱动抛出的错误
 */
export function classifyDriverError(error: unknown): SqlViewErrorCode {
  const code = extractOracleCode(error);
  if (code && ORACLE_CODE_MAP[code]) return ORACLE_CODE_MAP[code];
  return SQL_VIEW_ERROR_CODES.QUERY_FAILED;
}

/**
 * 生成一句值班工程师看得懂、且**指名**的失败说明。
 *
 * @param code 适配器错误码
 * @param rawError 驱动原始错误（可选，用于带出 Oracle 原始码）
 */
export function describeFailure(code: SqlViewErrorCode, rawError?: unknown): string {
  const detail = rawError instanceof Error ? rawError.message : typeof rawError === 'string' ? rawError : '';
  const suffix = detail === '' ? '' : `：${detail}`;
  switch (code) {
    case SQL_VIEW_ERROR_CODES.CONFIG_MISSING:
      return `未配置 HIS 只读视图数据源：请设置环境变量 CF_HIS_DSN（格式 <scheme>://用户:口令@主机:1521/服务名）`;
    case SQL_VIEW_ERROR_CODES.DRIVER_UNAVAILABLE:
      return `Oracle 驱动不可用：院内机需先安装 oracledb（npm i oracledb），本轮未装时该源判为不可用${suffix}`;
    case SQL_VIEW_ERROR_CODES.CONNECT_FAILED:
      return `HIS 只读视图连不上：监听未启动或地址/服务名不对（找 DBA 看监听与 TNS 配置）${suffix}`;
    case SQL_VIEW_ERROR_CODES.CONNECT_TIMEOUT:
      return `HIS 只读视图连接超时：网络不通或防火墙拦截（找网管确认院内网策略）${suffix}`;
    case SQL_VIEW_ERROR_CODES.POOL_TIMEOUT:
      return `HIS 只读视图连接池取不到连接：池已满或上一条查询未归还（稍后重试，或调大 CF_HIS_POOL_MAX）${suffix}`;
    case SQL_VIEW_ERROR_CODES.PERMISSION_DENIED:
      return `HIS 只读账号权限不足：该账号没有该视图的 SELECT 权限（找 DBA 补只读授权）${suffix}`;
    case SQL_VIEW_ERROR_CODES.VIEW_NOT_FOUND:
      return `HIS 只读视图不存在或该账号看不到它（核对视图名，或找 DBA 授权）${suffix}`;
    case SQL_VIEW_ERROR_CODES.VIEW_SCHEMA_CHANGED:
      return `HIS 只读视图结构变更：期望列探测不到，视图可能被重建或字段被改名（找视图负责人核对列名）${suffix}`;
    case SQL_VIEW_ERROR_CODES.ENCODING_MISMATCH:
      return `HIS 只读视图字符集与客户端不一致：库字符集非 UTF-8 且兜底解码失败（核对 NLS_LANG / NLS_CHARACTERSET）${suffix}`;
    case SQL_VIEW_ERROR_CODES.QUERY_FAILED:
      return `HIS 只读视图查询失败${suffix}`;
    default:
      return `HIS 只读视图不可用${suffix}`;
  }
}
