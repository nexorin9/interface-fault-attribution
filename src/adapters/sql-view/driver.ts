import { SQL_VIEW_ERROR_CODES, SqlViewError, classifyDriverError, describeFailure } from './errors.ts';
import { DEFAULT_SQL_MAX_LIMIT, assertReadOnlySql } from './guard.ts';

/**
 * HIS 只读视图的**驱动端口**与 **Oracle 驱动实现**。
 *
 * ── 分层理由 ──────────────────────────────────────────────────────────────
 *
 * 取数适配层② 的职责是「按 `CF_HIS_DSN` 连 HIS 只读视图」，
 * 但**连库这件事本身**要单独一层，理由有二：
 *
 * 1. **院内机上跑的是真 Oracle**（本轮环境没有院内库，也没有 `oracledb` 驱动），
 *    所以「连得上」这件事在本轮**无法实连**；
 *    但「连不上 / 无权限 / 池超时 / 字段改名 / 编码对不上」这五类失败
 *    **必须能被测出来**，否则值班工程师遇到时只能干瞪眼。
 *    ⇒ 驱动抽象成端口，产品侧只依赖端口；测试侧用协议替身把五种失败逐一打出来。
 * 2. **替身只出现在测试数据层**（`tests/test_sql_view.ts`）——
 *    产品代码里的 `OracleSqlDriver` 是**真的**出站客户端：
 *    真 DSN、真账号口令、真 Oracle 错误码、真 `oracledb` 调用。
 *
 * ── 与参考实现的语义对应（任务 27 要求留痕）───────────────────────────────
 *
 * `github_ref/macro/services/lexical-service/src/server.ts` L30-40：
 * 凭据位缺失 ⇒ **指名 + 立即失败**，不用默认值接着跑。
 * 融合后：`CF_HIS_DSN` 缺 ⇒ `CONFIG_MISSING` 并指名变量名；
 * `oracledb` 没装 ⇒ `DRIVER_UNAVAILABLE` 并指名安装动作。
 * 两者都**不**降级成本地假数据 —— 源不可用就标源不可用（spec.md §5.2 R17）。
 */

/** 驱动端口：视图适配层只依赖这个接口，不依赖任何具体数据库。 */
export interface SqlDriver {
  /** 库字符集（探测得到时）；未探测到则 `undefined`。 */
  readonly charset: string | undefined;
  /** 执行查询，返回以列名为键的行对象数组。 */
  all<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  /** 取视图的列名（物理列名，大小写按库原样）。 */
  columns(view: string): Promise<string[]>;
  /** 探测库字符集（`NLS_CHARACTERSET` 的原始取值）。 */
  probeCharset?(): Promise<string | undefined>;
  /** 关闭连接池。 */
  close(): Promise<void>;
}

/** DSN 解析结果。**`password` 只用于建连，任何日志与错误说明里都不出现。 */
export interface HisDsn {
  /** 只读账号。 */
  user: string;
  /** 口令。 */
  password: string;
  /** Oracle 连接串（`host:port/service`）。 */
  connectString: string;
  /** 主机名（可观测输出用，不含凭据）。 */
  host: string;
  /** 端口。 */
  port: string;
  /** 服务名。 */
  service: string;
}

/**
 * 解析 `CF_HIS_DSN`。
 *
 * 支持两种写法：
 *
 * - `<scheme>://用户:口令@主机:1521/服务名`（推荐，冒号与 @ 分隔清楚，scheme 随意，如 `oracle` / `readonly`）；
 * - `用户/口令@主机:1521/服务名`（Oracle 传统写法）。
 *
 * 口令里含 `@` / `:` / `/` 时，用 URL 写法并对口令做百分号解码。
 *
 * @param dsn DSN 串
 * @throws {SqlViewError} `CONFIG_MISSING`（空串）/ `QUERY_FAILED`（格式不对）
 */
export function parseHisDsn(dsn: string): HisDsn {
  const raw = dsn.trim();
  if (raw === '') {
    throw new SqlViewError(
      SQL_VIEW_ERROR_CODES.CONFIG_MISSING,
      describeFailure(SQL_VIEW_ERROR_CODES.CONFIG_MISSING),
      { env: 'CF_HIS_DSN' },
    );
  }

  let user = '';
  let password = '';
  let rest = '';

  if (raw.includes('://')) {
    const withoutScheme = raw.slice(raw.indexOf('://') + 3);
    const at = withoutScheme.lastIndexOf('@');
    if (at < 0) {
      throw new SqlViewError(
        SQL_VIEW_ERROR_CODES.QUERY_FAILED,
        `CF_HIS_DSN 格式不对：缺少 @ 分隔的连接信息（期望 <scheme>://用户:口令@主机:1521/服务名）`,
        { env: 'CF_HIS_DSN' },
      );
    }
    const credentials = withoutScheme.slice(0, at);
    rest = withoutScheme.slice(at + 1);
    const colon = credentials.indexOf(':');
    user = decodeURIComponent(colon < 0 ? credentials : credentials.slice(0, colon));
    password = decodeURIComponent(colon < 0 ? '' : credentials.slice(colon + 1));
  } else {
    const at = raw.lastIndexOf('@');
    const slash = raw.indexOf('/');
    if (at < 0 || slash < 0 || slash > at) {
      throw new SqlViewError(
        SQL_VIEW_ERROR_CODES.QUERY_FAILED,
        `CF_HIS_DSN 格式不对：期望 <scheme>://用户:口令@主机:1521/服务名 或 用户/口令@主机:1521/服务名`,
        { env: 'CF_HIS_DSN' },
      );
    }
    user = raw.slice(0, slash);
    password = raw.slice(slash + 1, at);
    rest = raw.slice(at + 1);
  }

  if (user === '') {
    throw new SqlViewError(
      SQL_VIEW_ERROR_CODES.CONFIG_MISSING,
      `CF_HIS_DSN 里没有只读账号：${describeFailure(SQL_VIEW_ERROR_CODES.CONFIG_MISSING)}`,
      { env: 'CF_HIS_DSN' },
    );
  }

  const [hostPart = '', servicePart = ''] = rest.split('/');
  const [host = '', port = '1521'] = hostPart.split(':');
  if (host === '') {
    throw new SqlViewError(
      SQL_VIEW_ERROR_CODES.QUERY_FAILED,
      `CF_HIS_DSN 里没有主机名：${describeFailure(SQL_VIEW_ERROR_CODES.QUERY_FAILED)}`,
      { env: 'CF_HIS_DSN' },
    );
  }

  return {
    user,
    password,
    connectString: `${host}:${port}/${servicePart}`,
    host,
    port,
    service: servicePart,
  };
}

/**
 * 把 `?` 占位符改写成 Oracle 的**按序号绑定**（`:1`、`:2`…）。
 *
 * `src/adapters/sql-view/candidate-source.ts` 生成的 SQL 用的是通用 `?` 占位符
 * （便于测试断言），而 Oracle 只认 `:1` / `:name`。转换放在驱动边界上，
 * 上层 SQL 构造器不必知道方言细节。
 *
 * 单引号字符串字面量与双引号标识符里的 `?` 不替换。
 *
 * @param sql 通用 SQL
 */
export function toOracleBindSql(sql: string): string {
  let out = '';
  let index = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (ch === '?' && !inSingle && !inDouble) {
      index += 1;
      out += `:${index}`;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Oracle 驱动的最小接口面（`oracledb` 包的实际 API 子集）。 */
interface OraclePoolLike {
  getConnection(): Promise<OracleConnectionLike>;
  close(): Promise<void>;
}

interface OracleConnectionLike {
  execute(sql: string, binds?: unknown): Promise<{ rows?: unknown[]; metaData?: { colNames?: string[] } }>;
  close(): Promise<void>;
}

interface OracleModuleLike {
  createPool(config: Record<string, unknown>): Promise<OraclePoolLike>;
  OUT_FORMAT_OBJECT: number;
  fetchAsString?: (column: number) => number;
  CURSOR?: number;
}

/** Oracle 驱动配置。 */
export interface OracleDriverOptions {
  /** DSN 串（凭据位）。 */
  dsn: string;
  /** 视图名（默认 `v_biz_order`）。 */
  view?: string | undefined;
  /** 连接池上限。 */
  pool_max?: number | undefined;
  /** 连接池取连接的等待上限（毫秒）—— 超过即 `POOL_TIMEOUT`。 */
  pool_acquire_timeout_ms?: number | undefined;
  /** 建连超时（毫秒）。 */
  connect_timeout_ms?: number | undefined;
  /** 只读护栏的单次查询行数上限（默认 5000）。 */
  max_limit?: number | undefined;
}

/**
 * Oracle 驱动（真实出站客户端）。
 *
 * 用法：`const driver = await OracleSqlDriver.create({ dsn })`。
 *
 * **院内机上要装 `oracledb`**：`npm i oracledb`（院内网内网源或离线包）。
 * 没装 ⇒ `DRIVER_UNAVAILABLE`，该源判为不可用 —— **不会**退化成假数据。
 */
export class OracleSqlDriver implements SqlDriver {
  charset: string | undefined;
  private readonly pool: OraclePoolLike;
  private readonly oracle: OracleModuleLike;
  private readonly acquireTimeoutMs: number;
  private readonly maxLimit: number;
  private charsetProbed = false;

  private constructor(pool: OraclePoolLike, oracle: OracleModuleLike, acquireTimeoutMs: number, maxLimit: number) {
    this.pool = pool;
    this.oracle = oracle;
    this.acquireTimeoutMs = acquireTimeoutMs;
    this.maxLimit = maxLimit;
  }

  /**
   * 建连。**动态加载 `oracledb`**：驱动没装时明确报 `DRIVER_UNAVAILABLE`。
   *
   * @param options 驱动配置
   */
  static async create(options: OracleDriverOptions): Promise<OracleSqlDriver> {
    const dsn = parseHisDsn(options.dsn);
    const acquireTimeoutMs = options.pool_acquire_timeout_ms ?? 10_000;
    const connectTimeoutMs = options.connect_timeout_ms ?? 8_000;
    const maxLimit = options.max_limit ?? DEFAULT_SQL_MAX_LIMIT;

    let oracle: OracleModuleLike;
    try {
      // 用变量拼模块名：打包器不静态解析，院内机装没装 `oracledb` 都能跑起来。
      const specifier = 'oracledb';
      const loaded = (await import(/* @vite-ignore */ specifier)) as unknown as OracleModuleLike;
      oracle = loaded;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new SqlViewError(
        SQL_VIEW_ERROR_CODES.DRIVER_UNAVAILABLE,
        describeFailure(SQL_VIEW_ERROR_CODES.DRIVER_UNAVAILABLE, detail),
        { driver: 'oracledb', host: dsn.host },
      );
    }

    let pool: OraclePoolLike;
    try {
      pool = await oracle.createPool({
        user: dsn.user,
        password: dsn.password,
        connectString: dsn.connectString,
        poolMin: 0,
        poolMax: options.pool_max ?? 4,
        poolIncrement: 1,
        connectTimeout: Math.ceil(connectTimeoutMs / 1000),
      });
    } catch (error) {
      const code = classifyDriverError(error);
      throw new SqlViewError(code, describeFailure(code, error), { host: dsn.host });
    }

    return new OracleSqlDriver(pool, oracle, acquireTimeoutMs, maxLimit);
  }

  /**
   * 取一个连接。**池超时独立成一条失败路径**（`POOL_TIMEOUT`）——
   * 池满与连不上是两回事，处置动作也不同（前者等一下，后者找 DBA）。
   */
  private async acquire(): Promise<OracleConnectionLike> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new SqlViewError(
              SQL_VIEW_ERROR_CODES.POOL_TIMEOUT,
              describeFailure(SQL_VIEW_ERROR_CODES.POOL_TIMEOUT),
              { acquire_timeout_ms: this.acquireTimeoutMs },
            ),
          );
        }, this.acquireTimeoutMs);
      });
      return await Promise.race([this.pool.getConnection(), timeout]);
    } catch (error) {
      if (error instanceof SqlViewError) throw error;
      const code = classifyDriverError(error);
      throw new SqlViewError(code, describeFailure(code, error));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * 执行查询。
   *
   * **出库前先过只读护栏**（`assertReadOnlySql`）：只允许单条 SELECT、
   * 禁 DML / DDL / 多语句 / 加锁构造、必须带行数上限。
   * 护栏拒绝 ⇒ 直接抛错，**一条语句都不会发到库里**。
   * 护栏在**连接之前**执行 —— 护栏不过就不占连接。
   */
  async all<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    assertReadOnlySql(sql, { max_limit: this.maxLimit, params });
    const connection = await this.acquire();
    try {
      const result = await connection.execute(toOracleBindSql(sql), [...params]);
      const rows = (result.rows ?? []) as T[];
      return rows;
    } catch (error) {
      const code = classifyDriverError(error);
      throw new SqlViewError(code, describeFailure(code, error));
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  /**
   * 取视图列名。
   *
   * 用 `SELECT * … WHERE ROWNUM = 0` 读**结果集元数据**，
   * 而不是查 `user_tab_columns` —— 后者要求账号有数据字典权限，
   * 很多院内只读账号并没有。
   */
  async columns(view: string): Promise<string[]> {
    assertReadOnlySql(`SELECT * FROM ${view} WHERE ROWNUM = 0`, { max_limit: this.maxLimit, view });
    const connection = await this.acquire();
    try {
      const result = await connection.execute(`SELECT * FROM ${view} WHERE ROWNUM = 0`);
      const names = result.metaData?.colNames ?? [];
      return [...names];
    } catch (error) {
      const code = classifyDriverError(error);
      throw new SqlViewError(code, describeFailure(code, error), { view });
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  /** 探测库字符集（`NLS_CHARACTERSET` 的原始取值）。 */
  async probeCharset(): Promise<string | undefined> {
    if (this.charsetProbed && this.charset !== undefined) return this.charset;
    const rows = await this.all<{ value?: unknown }>(
      "SELECT value FROM nls_database_parameters WHERE parameter = 'NLS_CHARACTERSET' AND ROWNUM <= 1",
    );
    const raw = rows[0]?.value;
    const charset = typeof raw === 'string' ? raw : undefined;
    this.charset = charset;
    this.charsetProbed = true;
    return charset;
  }

  /** 关闭连接池。 */
  async close(): Promise<void> {
    await this.pool.close().catch(() => undefined);
  }
}
