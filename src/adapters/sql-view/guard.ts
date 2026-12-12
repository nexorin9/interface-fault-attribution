/**
 * HIS 只读视图的**只读护栏**。
 *
 * ── 为什么只读账号还要再上一道护栏 ────────────────────────────────────────
 *
 * 院内给信息科的确实是只读账号，但**只读账号挡不住的东西**还有一堆：
 *
 * | 挡不住的情形 | 后果 |
 * |---|---|
 * | 一条 `UPDATE`/`DELETE` 拼错进了查询串 | 业务数据被改 —— 只读账号会报错，但报错之前人已经慌了 |
 * | 一条 SQL 里塞了两条语句（`SELECT …; DROP TABLE …`） | 注入面 —— 一条只读查询夹带写操作 |
 * | 查询没带行数上限 | 把整张视图拉回本机，几百万行把桌面端拖死 |
 * | `SELECT … FOR UPDATE` | **加行锁** —— 只读账号一样能锁住业务表，HIS 的单子全卡住 |
 * | `SELECT … INTO`（PL/SQL 变量） | 写会话变量，跨语句污染 |
 *
 * 所以护栏管的不是「账号权限」，是**「这条语句出去之前，先自己看一眼」**。
 * 护栏拒绝时给的是**一句能行动的话**（哪个词不对、怎么改），
 * 不是一句「forbidden」。
 *
 * ── 护栏的六条硬规矩 ──────────────────────────────────────────────────────
 *
 * 1. **只允许单条 `SELECT`**（`WITH` 开头的 CTE 也算只读）；
 * 2. **禁多语句** —— 分号后面还有内容 ⇒ 拒绝；
 * 3. **禁 DML / DDL 关键字** —— 出现在任何位置都拒绝（不只是开头）；
 * 4. **禁加锁与写目标** —— `FOR UPDATE` / `FOR SHARE` / `INTO` / `DBMS_*` / `UTL_*` / `SYS.*`；
 * 5. **强制行数上限** —— 没有分页语法的查询一律拒绝并提示加什么；
 * 6. **上限可配** —— 超过护栏上限的查询拒绝，并提示分页参数。
 *
 * ── 与参考实现的语义对应（任务 29 要求留痕）───────────────────────────────
 *
 * 1. **协议边界上做断言，而不是在业务里做**（`github_ref/macro/crates/agent_runtime_protocol/src/testing.rs`
 *    L186-215 的 `WireTest::run`：每一步都有 `expected`，实际值对不上就报
 *    「第几步、哪个方向、期望什么、实际什么」—— **它不猜哪儿错了，只把差异指名**）：
 *    融合后：护栏在**语句出库前**断言，只说「哪个词不对、期望只读、实际是什么」，
 *    不做模糊的「看起来不太对」。
 * 2. **同一份样例在每个方向上都要成立**（同文件 L87-95 `to_runtime()` / `to_server()`
 *    + L144 `WireTest`：「同一份 transcript 在对端反着解释一遍」）：
 *    融合后：`tests/test_conformance.ts` 拿同一份样例走三条取数路，
 *    逐字段比对 —— 一致性是**测出来的**，不是**声明出来的**。
 * 3. **坏消息不中断整批**（`services/agent_harness_service/src/runtime_commands.rs` L57-69）：
 *    融合后：护栏拒绝的是**这一条语句**，不影响同一批次里的其它只读查询。
 */

/** 护栏的错误码。每一码对应一句值班工程师能立刻行动的话。 */
export const SQL_GUARD_ERROR_CODES = {
  /** 语句是空的（只有注释或空白）。 */
  EMPTY_STATEMENT: 'SQL_EMPTY_STATEMENT',
  /** 不是只读语句（DML / DDL / 其它）。 */
  NOT_READ_ONLY: 'SQL_NOT_READ_ONLY',
  /** 一条语句里塞了多条（分号后面还有内容）。 */
  MULTIPLE_STATEMENTS: 'SQL_MULTIPLE_STATEMENTS',
  /** 命中禁用的构造（`FOR UPDATE` / `INTO` / `DBMS_*` 等）。 */
  FORBIDDEN_CONSTRUCT: 'SQL_FORBIDDEN_CONSTRUCT',
  /** 没有行数上限 —— 必须分页。 */
  PAGINATION_REQUIRED: 'SQL_PAGINATION_REQUIRED',
  /** 行数上限超过护栏上限。 */
  LIMIT_EXCEEDED: 'SQL_LIMIT_EXCEEDED',
  /** 行数上限是绑定参数，但取不到值 / 取出来的值不是正整数 —— 无法确认是否超限。 */
  LIMIT_UNRESOLVED: 'SQL_LIMIT_UNRESOLVED',
} as const;

export type SqlGuardErrorCode = (typeof SQL_GUARD_ERROR_CODES)[keyof typeof SQL_GUARD_ERROR_CODES];

/** 护栏的错误。 */
export class SqlGuardError extends Error {
  readonly code: SqlGuardErrorCode;
  readonly details: Record<string, string | number | boolean>;

  constructor(
    code: SqlGuardErrorCode,
    message: string,
    details: Record<string, string | number | boolean> = {},
  ) {
    super(message);
    this.name = 'SqlGuardError';
    this.code = code;
    this.details = details;
  }
}

/**
 * 禁用的关键字（全大写，比较时忽略大小写）。
 *
 * **只放真正会改数据或加锁的词**：`SELECT` / `WITH` 之外的写操作词都在这里。
 * 刻意**不含** `END` —— `CASE … END` 是合法 SQL，把合法表达式判成非法
 * 比漏判一条 DML 更让人不信任护栏。
 */
export const FORBIDDEN_KEYWORDS: readonly string[] = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'TRUNCATE',
  'CREATE',
  'ALTER',
  'DROP',
  'RENAME',
  'GRANT',
  'REVOKE',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'LOCK',
  'CALL',
  'EXEC',
  'EXECUTE',
  'DECLARE',
  'BEGIN',
  'ANALYZE',
  'EXPLAIN',
  'PURGE',
  'FLASHBACK',
];

/** 禁用的构造（正则，作用在**去掉注释与字符串字面量**之后的语句上）。 */
export const FORBIDDEN_CONSTRUCTS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /\bFOR\s+(UPDATE|SHARE)\b/i, label: 'FOR UPDATE / FOR SHARE（加行锁）' },
  { pattern: /\bINTO\b/i, label: 'INTO（写变量 / 写表）' },
  { pattern: /\bDBMS_\w+/i, label: 'DBMS_* （存储过程包调用）' },
  { pattern: /\bUTL_\w+/i, label: 'UTL_* （存储过程包调用）' },
  { pattern: /\bSYS\s*\./i, label: 'SYS.* （系统表直读）' },
];

/** 行数上限的语法（作用在去噪后的语句上）。 */
const LIMIT_PATTERNS: readonly RegExp[] = [
  /\bROWNUM\s*(?:<=|=|<)\s*(\d+|\?)/gi,
  /\bFETCH\s+(?:FIRST|NEXT)\s+(\d+|\?)\s+ROWS\s+ONLY/gi,
  /\bLIMIT\s+(\d+|\?)/gi,
  /\bTOP\s+(\d+|\?)/gi,
];

/** 护栏参数。 */
export interface SqlGuardOptions {
  /** 单次查询允许的最大返回行数（默认 `SQL_VIEW_GUARD.MAX_LIMIT`）。 */
  max_limit?: number | undefined;
  /** 是否强制要求显式行数上限（默认 `true`）。 */
  require_pagination?: boolean | undefined;
  /** 绑定参数（用于把 `?` 形式的行数上限解析成具体数值）。 */
  params?: readonly unknown[] | undefined;
  /** 视图名（错误说明里点名，便于找视图负责人）。 */
  view?: string | undefined;
}

/** 护栏放行时给出的结论。 */
export interface SqlGuardVerdict {
  /** 一律是 `SELECT`（`WITH` 也归到这里）。 */
  statement: 'SELECT';
  /** 认出来的行数上限；认不出来（未强制分页时）时为 `undefined`。 */
  row_limit: number | undefined;
  /** 去噪后的语句（注释与字面量内容已抹掉），便于留痕与比对。 */
  normalized: string;
}

/** 去掉注释与字符串字面量后的语句（**等长**替换，位置不变）。 */
interface StrippedSql {
  /** 等长替换后的语句。 */
  text: string;
  /** 语句头关键字（大写）。 */
  head: string;
  /** 分号后面还有内容 ⇒ 多语句。 */
  has_trailing_statement: boolean;
}

/**
 * 扫描 SQL：抹掉注释与字面量内容，认出语句头与多语句。
 *
 * **等长替换**（用空格顶替）是为了保留字符位置 ——
 * 这样行数上限里的 `?` 在原串与去噪串里是同一个位置，
 * 绑定参数的序号才对得上。
 *
 * @param sql 原始语句
 */
export function stripSqlNoise(sql: string): StrippedSql {
  const out = new Array<string>(sql.length);
  let i = 0;
  let inSingle = false;
  let inDouble = false;

  while (i < sql.length) {
    const ch = sql[i] as string;
    const next = sql[i + 1];

    if (!inSingle && !inDouble && ch === '-' && next === '-') {
      // 行注释：整行抹掉。
      while (i < sql.length && sql[i] !== '\n') {
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      // 块注释：整段抹掉。
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < sql.length) {
        if (sql[i] === '*' && sql[i + 1] === '/') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          break;
        }
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (!inDouble && ch === "'") {
      // 单引号字面量：`''` 是转义。
      inSingle = !inSingle;
      out[i] = ' ';
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          out[i] = ' ';
          i += 1;
          if (sql[i] === "'") {
            out[i] = ' ';
            i += 1;
            continue;
          }
          break;
        }
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (!inSingle && ch === '"') {
      // 双引号标识符。
      inDouble = !inDouble;
      out[i] = ' ';
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"') {
          out[i] = ' ';
          i += 1;
          break;
        }
        out[i] = ' ';
        i += 1;
      }
      continue;
    }

    out[i] = ch;
    i += 1;
  }

  const text = out.join('');
  const headMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(text);
  const head = (headMatch?.[1] ?? '').toUpperCase();

  // 多语句：分号后面还有非空白内容。
  const semi = text.indexOf(';');
  const hasTrailingStatement = semi >= 0 && text.slice(semi + 1).trim() !== '';

  return { text, head, has_trailing_statement: hasTrailingStatement };
}

/**
 * 数一个位置之前有多少个绑定占位符（`?`）。
 *
 * 口径与 `driver.ts` 的 `toOracleBindSql` **完全一致**（只跳过引号里的 `?`，
 * 注释里的 `?` 也算）—— 两边口径必须一样，否则护栏解析出来的行数上限
 * 会绑到错的参数上。
 *
 * @param sql 原始语句
 * @param position 位置（在该位置之前的 `?` 才计入）
 */
export function countPlaceholdersBefore(sql: string, position: number): number {
  let count = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < position && i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '?' && !inSingle && !inDouble) count += 1;
  }
  return count;
}

/** 认出行数上限的候选。 */
interface LimitCandidate {
  /** 上限值（`?` 时为 `undefined`）。 */
  value: number | undefined;
  /** 上限语法（写进错误说明，告诉人该怎么改）。 */
  syntax: string;
  /** `?` 在去噪语句里的位置（用于解析绑定参数）。 */
  position: number;
}

/**
 * 认出行数上限。
 *
 * 多个上限语法同时出现时取**最紧的那个**（有效上限 = 最小值）。
 *
 * @param stripped 去噪后的语句
 */
export function detectRowLimits(stripped: string): LimitCandidate[] {
  const found: LimitCandidate[] = [];
  for (const pattern of LIMIT_PATTERNS) {
    const regex = new RegExp(pattern.source, pattern.flags);
    let match = regex.exec(stripped);
    while (match !== null) {
      const raw = match[1] ?? '';
      const value = raw === '?' ? undefined : Number.parseInt(raw, 10);
      found.push({
        value: value === undefined || Number.isNaN(value) ? undefined : value,
        syntax: match[0].trim(),
        position: match.index + match[0].lastIndexOf(raw),
      });
      match = regex.exec(stripped);
    }
  }
  return found;
}

/** 护栏结论里用的默认上限。 */
export const DEFAULT_SQL_MAX_LIMIT = 5000;

/**
 * 断言一条 SQL 可以安全地送去只读视图。
 *
 * 通过 ⇒ 返回护栏结论（语句类型、行数上限、去噪后的语句）；
 * 不通过 ⇒ **抛 `SqlGuardError`**，并指名是哪条规矩、命中了什么。
 *
 * @param sql 待执行语句
 * @param options 护栏参数
 * @throws {SqlGuardError}
 */
export function assertReadOnlySql(sql: string, options: SqlGuardOptions = {}): SqlGuardVerdict {
  const maxLimit = options.max_limit ?? DEFAULT_SQL_MAX_LIMIT;
  const requirePagination = options.require_pagination ?? true;
  const raw = sql ?? '';
  const stripped = stripSqlNoise(raw);

  if (stripped.text.trim() === '') {
    throw new SqlGuardError(
      SQL_GUARD_ERROR_CODES.EMPTY_STATEMENT,
      `只读护栏拒绝：语句是空的（只有注释或空白），没有可执行内容${options.view ? `（视图 ${options.view}）` : ''}`,
      { view: options.view ?? '' },
    );
  }

  if (stripped.has_trailing_statement) {
    throw new SqlGuardError(
      SQL_GUARD_ERROR_CODES.MULTIPLE_STATEMENTS,
      `只读护栏拒绝：一条语句里塞了多条（分号后面还有内容），只读视图查询必须是一条 SELECT${options.view ? `（视图 ${options.view}）` : ''}`,
      { view: options.view ?? '' },
    );
  }

  if (stripped.head !== 'SELECT' && stripped.head !== 'WITH') {
    const keyword = stripped.head === '' ? '(认不出语句头)' : stripped.head;
    const reason = FORBIDDEN_KEYWORDS.includes(stripped.head)
      ? `语句头是写操作关键字 ${keyword}`
      : `语句头是 ${keyword}`;
    throw new SqlGuardError(
      SQL_GUARD_ERROR_CODES.NOT_READ_ONLY,
      `只读护栏拒绝：${reason}，只允许 SELECT（或 WITH 开头的只读 CTE）${options.view ? `（视图 ${options.view}）` : ''}`,
      { view: options.view ?? '', keyword },
    );
  }

  // 禁用构造先判 —— `FOR UPDATE` 里也有 UPDATE，
  // 但它不是写数据而是**加行锁**，两回事，要说清楚是哪回事。
  for (const construct of FORBIDDEN_CONSTRUCTS) {
    const match = construct.pattern.exec(stripped.text);
    if (match !== null) {
      throw new SqlGuardError(
        SQL_GUARD_ERROR_CODES.FORBIDDEN_CONSTRUCT,
        `只读护栏拒绝：命中禁用构造 ${construct.label}（${match[0].trim()}）${options.view ? `（视图 ${options.view}）` : ''}`,
        { view: options.view ?? '', construct: construct.label },
      );
    }
  }

  for (const keyword of FORBIDDEN_KEYWORDS) {
    const regex = new RegExp(`\\b${keyword}\\b`, 'i');
    if (regex.test(stripped.text)) {
      throw new SqlGuardError(
        SQL_GUARD_ERROR_CODES.NOT_READ_ONLY,
        `只读护栏拒绝：语句里出现写操作关键字 ${keyword}，只读视图查询不允许改数据${options.view ? `（视图 ${options.view}）` : ''}`,
        { view: options.view ?? '', keyword },
      );
    }
  }

  const limits = detectRowLimits(stripped.text);
  if (limits.length === 0) {
    if (requirePagination) {
      throw new SqlGuardError(
        SQL_GUARD_ERROR_CODES.PAGINATION_REQUIRED,
        `只读护栏拒绝：查询没有行数上限，必须分页（加 ROWNUM <= ? / FETCH FIRST ? ROWS ONLY / LIMIT ?）${options.view ? `（视图 ${options.view}）` : ''}`,
        { view: options.view ?? '', max_limit: maxLimit },
      );
    }
    return { statement: 'SELECT', row_limit: undefined, normalized: stripped.text };
  }

  // 解析绑定参数形式的上限（`?` ⇒ 第几个绑定参数）。
  const resolved: number[] = [];
  for (const candidate of limits) {
    if (candidate.value !== undefined) {
      resolved.push(candidate.value);
      continue;
    }
    const ordinal = countPlaceholdersBefore(raw, candidate.position);
    const bound = options.params?.[ordinal];
    if (typeof bound !== 'number' || !Number.isFinite(bound) || !Number.isInteger(bound) || bound < 0) {
      throw new SqlGuardError(
        SQL_GUARD_ERROR_CODES.LIMIT_UNRESOLVED,
        `只读护栏拒绝：行数上限 ${candidate.syntax} 里的占位符取不到值（绑定参数第 ${ordinal + 1} 位不是非负整数），无法确认是否超限${options.view ? `（视图 ${options.view}）` : ''}`,
        { view: options.view ?? '', ordinal: ordinal + 1, max_limit: maxLimit },
      );
    }
    resolved.push(bound);
  }

  const effective = Math.min(...resolved);
  if (effective > maxLimit) {
    throw new SqlGuardError(
      SQL_GUARD_ERROR_CODES.LIMIT_EXCEEDED,
      `只读护栏拒绝：查询行数上限 ${effective} 超过护栏上限 ${maxLimit}，请缩小时间窗或分页取数${options.view ? `（视图 ${options.view}）` : ''}`,
      { view: options.view ?? '', limit: effective, max_limit: maxLimit },
    );
  }

  return { statement: 'SELECT', row_limit: effective, normalized: stripped.text };
}
