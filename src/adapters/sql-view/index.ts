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
  COLUMN_CANDIDATES,
  REQUIRED_VIEW_FIELDS,
  describeExpectedFields,
  expectedColumnsHint,
  probeColumns,
  type ColumnMapping,
  type HisViewField,
} from './columns.ts';
import {
  decodeCell,
  normalizeDbCharset,
  type RawCellValue,
} from './encoding.ts';
import type { LineEncoding } from '../../core/types.ts';
import { OracleSqlDriver, parseHisDsn, type SqlDriver } from './driver.ts';
import { DEFAULT_SQL_MAX_LIMIT, SqlGuardError, assertReadOnlySql } from './guard.ts';
import {
  SQL_VIEW_ERROR_CODES,
  SqlViewError,
  classifyDriverError,
  describeFailure,
} from './errors.ts';
import { DEFAULT_HIS_VIEW, normalizeTimestamp, toHospitalLocalTimestamp } from './candidate-source.ts';

/**
 * 取数形态②：**HIS 只读视图**（Oracle，只读账号）。
 *
 * 业务单号的**权威**在这里 —— 网关侧只有 `request_serial`，
 * 两套编号、两套时钟（spec.md §4.2）。这一层负责把「HIS 那边的样子」读成
 * 与文件投递形态**同一个内部结构**（`RawRecord`），好让判定内核不必分叉。
 *
 * ── 五类失败路径（spec.md §2.1 写死的，本轮逐条落地）────────────────────
 *
 * | 场景 | 错误码 | 值班工程师看到什么 |
 * |---|---|---|
 * | 连不上（ORA-12541） | `CONNECT_FAILED` | 监听没起 / 地址或服务名不对 ⇒ 找 DBA |
 * | 视图字段改名 | `VIEW_SCHEMA_CHANGED` | 期望列探测不到 ⇒ 附期望列清单 ⇒ 找视图负责人 |
 * | 编码非 UTF-8（ZHS16GBK） | `ENCODING_MISMATCH`（兜底解码也失败时） | 库字符集与客户端不一致 ⇒ 核对 NLS |
 * | 只读账号无权限 | `PERMISSION_DENIED` | 该账号没有该视图的 SELECT 权限 ⇒ 找 DBA |
 * | 连接池超时 | `POOL_TIMEOUT` | 池满 / 上一条查询未归还 ⇒ 稍后重试 |
 *
 * **「查不成」绝不退化成「查不到」**：探活失败 ⇒ 标「该源不可用」，
 * `load()` **抛错**而不是返回空数组（spec.md §5.2 R17 / R21）。
 *
 * ── 与参考实现的语义对应（任务 27 要求留痕）───────────────────────────────
 *
 * 1. **凭据位缺失即明确失败**（`github_ref/macro/services/lexical-service/src/server.ts`
 *    L30-40 的 `requiredVars` + `process.exit(1)`）：`CF_HIS_DSN` 缺 ⇒
 *    `CONFIG_MISSING` 并指名变量名，**不静默用默认库**。
 * 2. **坏数据不致命**（`github_ref/macro/services/agent_harness_service/src/runtime_commands.rs`
 *    L57-69 的 warn-and-continue）：行级解码失败 ⇒ **跳过该行并计数**，
 *    其余行照常产出；只有「整源不可用」才抛错。
 */

/** HIS 只读视图的环境变量名（**凭据位**）。 */
export const HIS_DSN_ENV = 'CF_HIS_DSN';

/** 视图名的环境变量名（可选，默认 `v_biz_order`）。 */
export const HIS_VIEW_ENV = 'CF_HIS_VIEW';

/** 视图查询条件（与统一端口 `ViewQuery` 同一份定义）。 */
export type { ViewQuery };

/**
 * 取一行里的某个格子（驱动回传的值可能是字符串，也可能是未解码的字节）。
 *
 * @param row 视图行
 * @param column 物理列名
 */
function cell(row: Record<string, unknown>, column: string): RawCellValue {
  return row[column] as RawCellValue;
}

/** 视图适配器的一次读取统计。 */
export interface SqlViewStats {
  /** 视图名。 */
  view: string;
  /** 源返回行数。 */
  rows: number;
  /** 成功映射成统一记录的行数。 */
  mapped: number;
  /** 被跳过的行数（缺业务单号 / 时间解析不出来 / 解码失败）。 */
  skipped: number;
  /** 其中「按库编码兜底解码仍失败」的行数。 */
  decode_failed: number;
  /** 库字符集（探测得到时）。 */
  charset: LineEncoding;
}

/** 视图适配器的构造参数。 */
export interface SqlViewAdapterOptions {
  /** DSN；不传则读环境变量 `CF_HIS_DSN`。 */
  dsn?: string | undefined;
  /** 视图名；不传则读 `CF_HIS_VIEW`，再不传用 `v_biz_order`。 */
  view?: string | undefined;
  /** 注入的驱动（测试替身 / 复用连接）；不传则现场建 Oracle 连接池。 */
  driver?: SqlDriver | undefined;
  /** 连接池上限。 */
  pool_max?: number | undefined;
  /** 取连接等待上限（毫秒）—— 超过即 `POOL_TIMEOUT`。 */
  pool_acquire_timeout_ms?: number | undefined;
  /** 建连超时（毫秒）。 */
  connect_timeout_ms?: number | undefined;
  /**
   * 只读护栏的单次查询行数上限（默认 5000）。
   *
   * 超过上限的查询**被护栏拒绝**并提示分页 —— 不是截断后悄悄返回。
   */
  max_limit?: number | undefined;
}

/**
 * 视图适配器的**统一记录**构造。
 *
 * 三个来源字段各有各的来历，缺的地方**留空不臆造**：
 *
 * | 字段 | 视图行怎么来 |
 * |---|---|
 * | `business_key` | 业务单号（权威标识） |
 * | `status` / `amount` / `dept` | 业务属性 |
 * | `updated_at` → `occurred_at` | HIS 侧时间，归一到院内本地时区 ISO |
 * | `interface_code` | 视图带才有；没有就留空（**不猜**） |
 * | `request_serial` | **视图侧没有请求流水号** ⇒ 留空（流水号只有网关侧有） |
 * | `error_code` | **视图侧没有错误码** ⇒ 留空 |
 * | `level` | 固定 `INFO`（视图行不是失败日志，**不冒充 ERROR**） |
 */
export interface SqlViewRecordFields {
  business_key: string;
  status: string;
  amount: string;
  dept: string;
  updated_at: string;
  interface_code: string;
}

/**
 * HIS 只读视图适配器。
 *
 * 用法：
 * ```ts
 * const adapter = new SqlViewAdapter();
 * const probe = await adapter.probe();
 * if (!probe.ok) throw new Error(probe.message);   // 源不可用 ⇒ 明确失败
 * for await (const record of adapter.load()) { … }
 * ```
 */
export class SqlViewAdapter implements SourceAdapter {
  readonly id = 'his-view';
  readonly label = 'HIS 只读视图';

  private readonly options: SqlViewAdapterOptions;
  private driverInstance: SqlDriver | undefined;
  private mappingCache: ColumnMapping | undefined;
  private lastStats: SqlViewStats | undefined;

  constructor(options: SqlViewAdapterOptions = {}) {
    this.options = options;
  }

  /** 上一次读取的统计。 */
  stats(): SqlViewStats | undefined {
    return this.lastStats;
  }

  /**
   * 取 DSN。**凭据位缺失即明确失败**（源产品 `lexical-service/src/server.ts`
   * L30-40 的 `requiredVars` 纪律）。
   *
   * @throws {SqlViewError} `CONFIG_MISSING`
   */
  resolveDsn(): string {
    const raw = this.options.dsn ?? process.env[HIS_DSN_ENV];
    if (!raw || raw.trim() === '') {
      throw new SqlViewError(
        SQL_VIEW_ERROR_CODES.CONFIG_MISSING,
        describeFailure(SQL_VIEW_ERROR_CODES.CONFIG_MISSING),
        { env: HIS_DSN_ENV },
      );
    }
    return raw.trim();
  }

  /** 取视图名。 */
  resolveView(): string {
    const raw = this.options.view ?? process.env[HIS_VIEW_ENV] ?? DEFAULT_HIS_VIEW;
    return raw.trim() === '' ? DEFAULT_HIS_VIEW : raw.trim();
  }

  /** 拿到驱动（注入的优先；否则现场建 Oracle 连接池）。 */
  private async ensureDriver(): Promise<SqlDriver> {
    if (this.options.driver) return this.options.driver;
    if (!this.driverInstance) {
      this.driverInstance = await OracleSqlDriver.create({
        dsn: this.resolveDsn(),
        pool_max: this.options.pool_max,
        pool_acquire_timeout_ms: this.options.pool_acquire_timeout_ms,
        connect_timeout_ms: this.options.connect_timeout_ms,
        max_limit: this.options.max_limit ?? DEFAULT_SQL_MAX_LIMIT,
      });
    }
    return this.driverInstance;
  }

  /** 驱动调用兜底：把驱动抛出的错统一归成 `SqlViewError`（带明确错误码）。 */
  private async guard<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof SqlViewError) throw error;
      // 只读护栏的拒绝**原样透出** —— 它已经说清了「哪条规矩、命中了什么」，
      // 再包一层 `QUERY_FAILED` 会把这句话糊掉。
      if (error instanceof SqlGuardError) throw error;
      const code = classifyDriverError(error);
      throw new SqlViewError(code, describeFailure(code, error));
    }
  }

  /**
   * 探测库字符集。优先用驱动报上来的；驱动没报就问一句
   * `NLS_CHARACTERSET`（问不到就按 UTF-8 走）。
   */
  private async detectCharset(driver: SqlDriver): Promise<LineEncoding> {
    if (driver.charset) return normalizeDbCharset(driver.charset);
    if (typeof driver.probeCharset === 'function') {
      const raw = await this.guard(async () => driver.probeCharset?.());
      if (raw) return normalizeDbCharset(raw);
    }
    return 'utf-8';
  }

  /**
   * 探测视图列名并映射语义字段。
   *
   * 必需字段探测不到 ⇒ 抛 `VIEW_SCHEMA_CHANGED`，**错误里带期望列清单**，
   * 让人拿着去核对，而不是让产品拿着空数组继续跑。
   */
  private async resolveMapping(driver: SqlDriver, view: string): Promise<ColumnMapping> {
    const columns = await this.guard(async () => driver.columns(view));
    const probed = probeColumns(columns);
    if (probed.missing.length > 0) {
      throw new SqlViewError(
        SQL_VIEW_ERROR_CODES.VIEW_SCHEMA_CHANGED,
        `${describeFailure(SQL_VIEW_ERROR_CODES.VIEW_SCHEMA_CHANGED)}；期望列：${describeExpectedFields()}；` +
          `本次缺失：${expectedColumnsHint(probed.missing)}；视图实际列：${probed.actual_columns.join(', ')}`,
        {
          view,
          missing: probed.missing.join(','),
          actual_columns: probed.actual_columns.join(','),
        },
      );
    }
    this.mappingCache = probed.mapping;
    return probed.mapping;
  }

  /**
   * 探活：DSN 在不在、库连不连得上、视图在不在、列对不对、字符集是不是 UTF-8。
   *
   * **任一步失败 ⇒ `ok: false` 并带明确错误码**；
   * 「源不可用」绝不静默当空结果（spec.md §5.2 R17 / R21）。
   */
  async probe(): Promise<AdapterProbe> {
    try {
      const dsn = this.resolveDsn();
      const view = this.resolveView();
      // DSN 解析失败要在这里指名（口令**不出现**在说明里）。
      const parsed = parseHisDsn(dsn);

      const driver = await this.ensureDriver();
      const charset = await this.detectCharset(driver);
      const mapping = await this.resolveMapping(driver, view);

      const mappedFields = Object.entries(mapping)
        .filter(([, actual]) => actual !== undefined)
        .map(([field, actual]) => `${field}←${actual}`);

      return {
        ok: true,
        adapter_id: this.id,
        message:
          `HIS 只读视图可用：${parsed.host}:${parsed.port}/${parsed.service} · 视图 ${view} · ` +
          `字符集 ${charset}${charset === 'utf-8' ? '' : '（非 UTF-8，按库编码兜底解码）'}`,
        details: {
          view,
          host: parsed.host,
          port: parsed.port,
          service: parsed.service,
          charset,
          encoding_fallback: charset !== 'utf-8',
          mapped_fields: mappedFields.join('，'),
        },
      };
    } catch (error) {
      if (error instanceof SqlViewError) {
        return {
          ok: false,
          adapter_id: this.id,
          error_code: error.code,
          message: error.message,
          details: error.details,
        };
      }
      const code = classifyDriverError(error);
      return {
        ok: false,
        adapter_id: this.id,
        error_code: code,
        message: describeFailure(code, error),
      };
    }
  }

  /**
   * 拼视图查询 SQL。
   *
   * 只 SELECT **实际存在的列** —— 列被改名时由映射决定，不硬编码列名。
   *
   * @param mapping 语义字段 → 物理列
   * @param view 视图名
   * @param query 查询条件
   */
  buildSelectSql(mapping: ColumnMapping, view: string, query: ViewQuery = {}): string {
    const selected = (Object.keys(mapping) as HisViewField[])
      .filter((field) => mapping[field] !== undefined)
      .map((field) => mapping[field] as string);
    const columns = selected.length > 0 ? selected.join(', ') : '*';

    const where: string[] = [];
    const params: unknown[] = [];
    const interfaceColumn = mapping.interface_code;
    if (query.interface_code && interfaceColumn) {
      where.push(`${interfaceColumn} = ?`);
      params.push(query.interface_code);
    }
    const updatedColumn = mapping.updated_at;
    if (updatedColumn && query.window_start) {
      where.push(`${updatedColumn} >= TO_TIMESTAMP(?, 'YYYY-MM-DD HH24:MI:SS')`);
      params.push(toHospitalLocalTimestamp(query.window_start));
    }
    if (updatedColumn && query.window_end) {
      where.push(`${updatedColumn} <= TO_TIMESTAMP(?, 'YYYY-MM-DD HH24:MI:SS')`);
      params.push(toHospitalLocalTimestamp(query.window_end));
    }

    const whereSql = where.length > 0 ? `\n     WHERE ${where.join('\n       AND ')}` : '';
    const orderSql = updatedColumn ? `\n     ORDER BY ${updatedColumn} DESC` : '';
    const limit = query.limit ?? 200;

    return (
      `SELECT ${columns}\n` +
      `  FROM (\n` +
      `    SELECT ${columns}\n` +
      `      FROM ${view}${whereSql}${orderSql}\n` +
      `  )\n` +
      ` WHERE ROWNUM <= ?`
    );
  }

  /**
   * 读视图行，产出**统一原始记录**。
   *
   * - 源不可用（连不上 / 无权限 / 视图改名 / 池超时）⇒ **抛错**，不返回空数组；
   * - 行级问题（解码失败 / 缺业务单号 / 时间不可解析）⇒ **跳过该行并计数**，
   *   其余行照常产出（warn-and-continue）。
   */
  async *load(options: LoadOptions = {}): AsyncIterable<RawRecord> {
    yield* this.loadRecords(options);
  }

  /**
   * 读视图行（实现体）。
   *
   * `load()` 是端口实现（转调本方法），本方法留作可单测的普通生成器。
   *
   * @param options 读取选项
   */
  async *loadRecords(options: LoadOptions = {}): AsyncIterable<RawRecord> {
    const driver = await this.ensureDriver();
    const view = this.resolveView();
    const charset = await this.detectCharset(driver);
    const mapping = this.mappingCache ?? (await this.resolveMapping(driver, view));
    const keyColumn = mapping.business_key;
    const updatedColumn = mapping.updated_at;
    const statusColumn = mapping.status;
    const deptColumn = mapping.dept;
    if (!keyColumn || !updatedColumn || !statusColumn || !deptColumn) {
      // 理论上 `resolveMapping` 已经拦下；这里再兜一层，避免把 undefined 当列名用。
      throw new SqlViewError(
        SQL_VIEW_ERROR_CODES.VIEW_SCHEMA_CHANGED,
        `${describeFailure(SQL_VIEW_ERROR_CODES.VIEW_SCHEMA_CHANGED)}；期望列：${describeExpectedFields()}`,
        { view },
      );
    }
    const query = options.view_query ?? {};
    const sql = this.buildSelectSql(mapping, view, query);
    const params: unknown[] = [];
    if (query.interface_code && mapping.interface_code) params.push(query.interface_code);
    if (mapping.updated_at && query.window_start) params.push(toHospitalLocalTimestamp(query.window_start));
    if (mapping.updated_at && query.window_end) params.push(toHospitalLocalTimestamp(query.window_end));
    params.push(query.limit ?? 200);

    // **只读护栏**：这条语句出去之前先自己看一眼 ——
    // 只允许单条 SELECT、禁 DML / DDL / 多语句 / 加锁构造、必须带行数上限。
    // 护栏不过 ⇒ 直接抛错，**不占连接、不发语句**。
    assertReadOnlySql(sql, {
      max_limit: this.options.max_limit ?? DEFAULT_SQL_MAX_LIMIT,
      params,
      view,
    });

    const rows = await this.guard(async () => driver.all<Record<string, unknown>>(sql, params));

    let mapped = 0;
    let skipped = 0;
    let decodeFailed = 0;

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row) continue;
      const lineNo = index + 1;

      const businessKey = decodeCell(cell(row, keyColumn), charset);
      if (!businessKey.ok) {
        decodeFailed += 1;
        skipped += 1;
        options.on_warn?.({
          adapter_id: this.id,
          code: SQL_VIEW_ERROR_CODES.ENCODING_MISMATCH,
          file: view,
          line_no: lineNo,
          message: `${view} 第 ${lineNo} 行业务单号解码失败（${businessKey.reason}），该行跳过`,
        });
        continue;
      }
      const key = businessKey.text?.trim() ?? '';
      if (key === '') {
        skipped += 1;
        options.on_warn?.({
          adapter_id: this.id,
          code: 'ROW_WITHOUT_BUSINESS_KEY',
          file: view,
          line_no: lineNo,
          message: `${view} 第 ${lineNo} 行没有业务单号，该行跳过`,
        });
        continue;
      }

      const updatedRaw = decodeCell(cell(row, updatedColumn), charset);
      if (!updatedRaw.ok) {
        decodeFailed += 1;
        skipped += 1;
        options.on_warn?.({
          adapter_id: this.id,
          code: SQL_VIEW_ERROR_CODES.ENCODING_MISMATCH,
          file: view,
          line_no: lineNo,
          message: `${view} 第 ${lineNo} 行更新时间解码失败（${updatedRaw.reason}），该行跳过`,
        });
        continue;
      }
      const occurredAt = normalizeTimestamp(updatedRaw.text ?? null);
      if (!occurredAt) {
        skipped += 1;
        options.on_warn?.({
          adapter_id: this.id,
          code: 'ROW_TIME_UNPARSABLE',
          file: view,
          line_no: lineNo,
          message: `${view} 第 ${lineNo} 行更新时间解析不出来（${updatedRaw.text ?? ''}），该行跳过`,
        });
        continue;
      }

      const status = decodeCell(cell(row, statusColumn), charset).text?.trim() ?? '';
      const dept = decodeCell(cell(row, deptColumn), charset).text?.trim() ?? '';
      const interfaceCode = mapping.interface_code
        ? decodeCell(cell(row, mapping.interface_code), charset).text?.trim() ?? ''
        : '';
      const amountCell = mapping.amount ? decodeCell(cell(row, mapping.amount), charset) : undefined;
      const amount = amountCell?.ok ? amountCell.text?.trim() ?? '' : '';

      const fields: SqlViewRecordFields = {
        business_key: key,
        status,
        amount,
        dept,
        updated_at: updatedRaw.text?.trim() ?? '',
        interface_code: interfaceCode,
      };

      const snippet =
        `business_key=${fields.business_key} status=${fields.status} amount=${fields.amount} ` +
        `dept=${fields.dept} updated_at=${fields.updated_at}` +
        (fields.interface_code === '' ? '' : ` interface_code=${fields.interface_code}`);

      mapped += 1;
      yield {
        line_no: lineNo,
        occurred_at: occurredAt,
        level: 'INFO',
        interface_code: interfaceCode,
        request_serial: '',
        error_code: '',
        fields: { ...fields },
        snippet,
        encoding: charset,
        continuation_lines: 0,
        source: 'his-view',
        file_label: view,
        dirty_kinds: [],
      };
    }

    this.lastStats = {
      view,
      rows: rows.length,
      mapped,
      skipped,
      decode_failed: decodeFailed,
      charset,
    };
  }

  /** 关闭连接（桌面端退出时调用）。 */
  async close(): Promise<void> {
    await this.driverInstance?.close();
  }
}

/**
 * 视图适配器的**统一入口**：返回一个满足 `SourceAdapter` 端口的适配器。
 *
 * @param options 适配器选项
 */
export function createSqlViewAdapter(options: SqlViewAdapterOptions = {}): SourceAdapter {
  return new SqlViewAdapter(options);
}

/**
 * 视图适配器的**只读护栏**常量（实现见 `src/adapters/sql-view/guard.ts`）。
 */
export const SQL_VIEW_GUARD = {
  /** 允许的语句前缀 —— 只读，禁 DML / DDL。 */
  ALLOWED_PREFIXES: ['SELECT', 'WITH'] as const,
  /** 单次查询行数上限。 */
  MAX_LIMIT: DEFAULT_SQL_MAX_LIMIT as number,
} as const;

/** 期望列清单（对外暴露，供 CLI / 文档引用）。 */
export function expectedColumns(): string {
  return REQUIRED_VIEW_FIELDS.map((field) => `${field}(${COLUMN_CANDIDATES[field].slice(0, 3).join('/')})`).join('，');
}

/** 供上层复用：错误码全集。 */
export { SQL_VIEW_ERROR_CODES, ADAPTER_ERROR_CODES };

/** 只读护栏（实现见 `guard.ts`），从本模块一并导出方便调用方引用。 */
export {
  DEFAULT_SQL_MAX_LIMIT,
  FORBIDDEN_CONSTRUCTS,
  FORBIDDEN_KEYWORDS,
  SQL_GUARD_ERROR_CODES,
  SqlGuardError,
  assertReadOnlySql,
  type SqlGuardOptions,
  type SqlGuardVerdict,
} from './guard.ts';
