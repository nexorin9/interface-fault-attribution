import type {
  HisBusinessRecord,
  HisBusinessSource,
  HisCandidateQuery,
} from '../../core/attribution/align.ts';
import { HOSPITAL_UTC_OFFSET_MINUTES, formatHospitalLocalIso } from '../../core/attribution/align.ts';

/**
 * HIS 只读视图的**候选来源**（归属索引引擎⑤ 的取数侧）。
 *
 * 这一层只做三件事：**拼查询、把行映射成候选、把错误说清楚**。
 * 连库（DSN / 只读护栏 / 编码兜底 / 连接池）由 `src/adapters/sql-view/index.ts`
 * 负责 —— 那是取数适配层② 的活。这里通过注入的 `SqlQueryRunner` 拿到行，
 * 因此本模块不碰凭据、也不自带连接管理，可以脱离 HIS 单测。
 *
 * ## 为什么要跨源对齐
 *
 * 网关侧只有 `request_serial`（请求流水号），**没有**业务单号；
 * 业务单号的权威在 HIS 只读视图。两套编号、两套时钟：
 *
 * - 网关时间：失败调用发生的那一刻（`occurred_at`）；
 * - HIS 时间：单据行自己的 `updated_at`（本院视图用院内本地时间）。
 *
 * 两者差几秒是常态（请求要过网关、要落库），差几分钟就要怀疑时钟漂移。
 *
 * ## SQL 方言
 *
 * 院内 HIS 是 Oracle（连接失败码 ORA-12541 见 spec.md §2.1），因此：
 *
 * - 时间窗用 `TO_TIMESTAMP(:s, 'YYYY-MM-DD HH24:MI:SS')` 显式转换，
 *   不依赖会话的 `NLS_DATE_FORMAT`；
 * - 条数上限用 `ROWNUM <= :n`（排序在内层、外层再截断，
 *   这样拿到的确实是**按时间最近**的 n 条，而不是随机 n 条）。
 */

/**
 * 查询执行器。与 `Ledger` 的 `SqliteDriver` 结构兼容。
 *
 * **允许返回 Promise**：现场的 Oracle 驱动是异步的
 * （`src/adapters/sql-view/driver.ts` 的 `OracleSqlDriver`），
 * 而本机的 SQLite 台账是同步的 —— 两种都在这个端口后面，
 * 上层用 `await` 一次就都兼容了。
 */
export interface SqlQueryRunner {
  all<T>(sql: string, params?: readonly unknown[]): T[] | Promise<T[]>;
}

/** HIS 视图的一行。列名与 spec.md §2.1「数据库只读视图」必需字段一致。 */
export interface HisViewRow {
  business_key: string | null;
  status: string | null;
  amount: number | null;
  dept: string | null;
  updated_at: string | Date | null;
  interface_code: string | null;
}

/** 默认视图名。 */
export const DEFAULT_HIS_VIEW = 'v_biz_order';

/**
 * 把 ISO 时间转成院内本地时间字符串（`YYYY-MM-DD HH24:MI:SS`）。
 *
 * 院内 HIS 存的是本地时间（+08:00），绑定参数用本地串，
 * 免得 Oracle 拿 ISO 串去撞会话的 `NLS_DATE_FORMAT`。
 *
 * @param iso ISO8601 时间戳
 */
export function toHospitalLocalTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    throw new Error(`时间戳无法解析，不能作为时间窗边界：${iso}`);
  }
  const shifted = new Date(ms + HOSPITAL_UTC_OFFSET_MINUTES * 60_000);
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ` +
    `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`
  );
}

/**
 * 拼候选查询 SQL。
 *
 * @param view 视图名
 * @param statuses 状态过滤；为空表示不过滤
 */
export function buildCandidateSql(view: string, statuses: readonly string[]): string {
  const statusPredicate =
    statuses.length > 0
      ? `\n       AND status IN (${statuses.map(() => '?').join(', ')})`
      : '';
  return (
    `SELECT business_key, status, amount, dept, updated_at, interface_code\n` +
    `  FROM (\n` +
    `    SELECT business_key, status, amount, dept, updated_at, interface_code\n` +
    `      FROM ${view}\n` +
    `     WHERE interface_code = ?\n` +
    `       AND updated_at >= TO_TIMESTAMP(?, 'YYYY-MM-DD HH24:MI:SS')\n` +
    `       AND updated_at <= TO_TIMESTAMP(?, 'YYYY-MM-DD HH24:MI:SS')` +
    `${statusPredicate}\n` +
    `     ORDER BY updated_at ASC\n` +
    `  )\n` +
    ` WHERE ROWNUM <= ?`
  );
}

/** 一次查询的统计。值班工程师靠它看「HIS 侧到底捞了多少行」。 */
export interface CandidateQueryStats {
  /** 视图名。 */
  view: string;
  /** 窗口起（本地时间串）。 */
  window_start: string;
  /** 窗口止（本地时间串）。 */
  window_end: string;
  /** 源返回行数。 */
  rows: number;
  /** 成功映射成候选的行数。 */
  mapped: number;
  /** 被丢弃的行数（缺单号 / 时间无法解析）。 */
  skipped: number;
}

/**
 * HIS 只读视图候选来源。
 *
 * 用法：`new SqlViewCandidateSource(runner)`，其中 `runner` 由
 * `src/adapters/sql-view/index.ts` 按 `CF_HIS_DSN` 建出来。
 */
export class SqlViewCandidateSource implements HisBusinessSource {
  readonly id = 'his-view';

  private readonly runner: SqlQueryRunner;
  private readonly view: string;
  private lastStats: CandidateQueryStats | undefined;

  /**
   * @param runner 查询执行器
   * @param options 视图名（默认 `v_biz_order`）
   */
  constructor(runner: SqlQueryRunner, options: { view?: string | undefined } = {}) {
    this.runner = runner;
    this.view = options.view ?? DEFAULT_HIS_VIEW;
  }

  /** 上一次查询的统计。 */
  stats(): CandidateQueryStats | undefined {
    return this.lastStats;
  }

  /**
   * 按时间窗捞候选业务单据。
   *
   * @param query 查询条件
   */
  async queryCandidates(query: HisCandidateQuery): Promise<HisBusinessRecord[]> {
    const statuses = query.statuses ?? [];
    const sql = buildCandidateSql(this.view, statuses);
    const windowStart = toHospitalLocalTimestamp(query.window_start);
    const windowEnd = toHospitalLocalTimestamp(query.window_end);
    const params: unknown[] = [query.interface_code, windowStart, windowEnd, ...statuses, query.limit];

    let rows: HisViewRow[];
    try {
      rows = await this.runner.all<HisViewRow>(sql, params);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `HIS 只读视图 ${this.view} 查询失败（接口 ${query.interface_code}，窗口 ${windowStart} ~ ${windowEnd}）：${message}`,
      );
    }

    const mapped: HisBusinessRecord[] = [];
    let skipped = 0;
    for (const row of rows) {
      const record = mapRow(row);
      if (!record) {
        skipped += 1;
        continue;
      }
      mapped.push(record);
    }

    this.lastStats = {
      view: this.view,
      window_start: windowStart,
      window_end: windowEnd,
      rows: rows.length,
      mapped: mapped.length,
      skipped,
    };
    return mapped;
  }
}

/**
 * 把一行视图记录映射成候选；缺单号或时间不可解析的行直接丢弃。
 *
 * @param row 视图行
 */
export function mapRow(row: HisViewRow): HisBusinessRecord | undefined {
  const businessKey = (row.business_key ?? '').trim();
  if (businessKey === '') return undefined;

  const updatedAt = normalizeTimestamp(row.updated_at);
  if (!updatedAt) return undefined;

  const record: HisBusinessRecord = {
    business_key: businessKey,
    status: (row.status ?? '').trim(),
    updated_at: updatedAt,
  };
  if (typeof row.amount === 'number' && Number.isFinite(row.amount)) record.amount = row.amount;
  const dept = (row.dept ?? '').trim();
  if (dept !== '') record.dept = dept;
  const interfaceCode = (row.interface_code ?? '').trim();
  if (interfaceCode !== '') record.interface_code = interfaceCode;
  return record;
}

/**
 * 归一化时间字段：驱动可能回 Date，也可能回字符串。
 *
 * @param value 原始时间字段
 */
export function normalizeTimestamp(value: string | Date | null): string | undefined {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return undefined;
    return formatHospitalLocalIso(value.getTime());
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return undefined;
  return formatHospitalLocalIso(ms);
}
