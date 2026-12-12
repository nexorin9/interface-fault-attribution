import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SQL_MAX_LIMIT,
  FORBIDDEN_CONSTRUCTS,
  FORBIDDEN_KEYWORDS,
  SQL_GUARD_ERROR_CODES,
  SqlGuardError,
  assertReadOnlySql,
  countPlaceholdersBefore,
  detectRowLimits,
  stripSqlNoise,
} from '../src/adapters/sql-view/guard.ts';
import { SqlViewAdapter } from '../src/adapters/sql-view/index.ts';
import type { SqlDriver } from '../src/adapters/sql-view/driver.ts';
import type { RawRecord } from '../src/adapters/types.ts';

/**
 * HIS 只读视图**只读护栏**的边界用例（spec.md §2.1 取数形态② 的护栏层）。
 *
 * 护栏管的不是账号权限，是「这条语句出去之前先自己看一眼」：
 * 只允许单条 SELECT、禁 DML / DDL、禁多语句、禁加锁与写目标、必须带行数上限。
 *
 * **护栏拒绝时给的是一句能行动的话**（哪个词不对、怎么改），不是一句「forbidden」。
 */

/** 断言护栏拒绝，并返回拒绝的错误码与说明。 */
function reject(sql: string, options?: Parameters<typeof assertReadOnlySql>[1]): {
  code: string;
  message: string;
} {
  let caught: unknown;
  try {
    assertReadOnlySql(sql, options);
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof SqlGuardError)) {
    throw new Error(`期望护栏拒绝，实际放行：${sql}`);
  }
  return { code: caught.code, message: caught.message };
}

/** 视图替身驱动：记下真正发出去的 SQL。 */
class RecordingDriver implements SqlDriver {
  charset: string | undefined = 'AL32UTF8';
  readonly executedSql: string[] = [];

  async all<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
    this.executedSql.push(sql);
    return [] as T[];
  }

  async columns(): Promise<string[]> {
    return ['business_key', 'status', 'amount', 'dept', 'updated_at', 'interface_code'];
  }

  async close(): Promise<void> {
    /* 替身无连接可关 */
  }
}

describe('只读护栏 · 写语句一律拒绝', () => {
  it('拒绝 INSERT / UPDATE / DELETE / MERGE', () => {
    for (const keyword of ['INSERT', 'UPDATE', 'DELETE', 'MERGE']) {
      const result = reject(`SELECT 1 FROM v_biz_order WHERE 1=1; ${keyword} INTO t VALUES (1)`);
      expect(result.code).toBe(SQL_GUARD_ERROR_CODES.MULTIPLE_STATEMENTS);
    }
  });

  it('语句头是写操作 ⇒ 拒绝并点名是哪个词', () => {
    const result = reject('DELETE FROM v_biz_order WHERE business_key = ?');
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.NOT_READ_ONLY);
    expect(result.message).toContain('DELETE');
    expect(result.message).toContain('只允许 SELECT');
  });

  it('语句头是 DDL ⇒ 拒绝并点名', () => {
    for (const sql of [
      'CREATE TABLE t_bak AS SELECT * FROM v_biz_order',
      'ALTER TABLE v_biz_order ADD (x NUMBER)',
      'DROP TABLE v_biz_order',
      'TRUNCATE TABLE v_biz_order',
      'GRANT SELECT ON v_biz_order TO his_ro',
    ]) {
      const result = reject(sql);
      expect(result.code).toBe(SQL_GUARD_ERROR_CODES.NOT_READ_ONLY);
      expect(result.message).toContain('写操作关键字');
    }
  });

  it('写操作关键字出现在语句中间也拒绝（WITH 开头也不行）', () => {
    const result = reject('WITH x AS (SELECT 1 FROM dual) DELETE FROM t');
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.NOT_READ_ONLY);
    const update = reject('WITH x AS (SELECT 1 FROM dual) UPDATE t SET a = 1');
    expect(update.code).toBe(SQL_GUARD_ERROR_CODES.NOT_READ_ONLY);
  });

  it('禁用关键字表覆盖 DML 与 DDL 两类', () => {
    for (const keyword of ['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE', 'COMMIT', 'ROLLBACK']) {
      expect(FORBIDDEN_KEYWORDS).toContain(keyword);
    }
  });

  it('语句里的列名不会被误判（updated_at / created_at / callback 都不算写操作）', () => {
    const result = assertReadOnlySql(
      'SELECT business_key, updated_at, created_at, callback_flag FROM v_biz_order WHERE ROWNUM <= ?',
      { params: [10] },
    );
    expect(result.statement).toBe('SELECT');
    expect(result.row_limit).toBe(10);
  });

  it('字符串字面量里的写操作词不算数（SELECT 里的说明文字不算 DML）', () => {
    const result = assertReadOnlySql(
      "SELECT business_key FROM v_biz_order WHERE note = '请 DELETE 后重建' AND ROWNUM <= 10",
    );
    expect(result.row_limit).toBe(10);
  });

  it('注释里的写操作词不算数', () => {
    const result = assertReadOnlySql(
      '-- 这一行本来想写 DROP TABLE v_biz_order，已注释掉\nSELECT business_key FROM v_biz_order WHERE ROWNUM <= 5',
    );
    expect(result.row_limit).toBe(5);
  });
});

describe('只读护栏 · 多语句拒绝', () => {
  it('分号后面还有内容 ⇒ 拒绝', () => {
    const result = reject('SELECT business_key FROM v_biz_order WHERE ROWNUM <= 10; SELECT 1 FROM dual');
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.MULTIPLE_STATEMENTS);
    expect(result.message).toContain('多条');
  });

  it('末尾一个分号不算多语句', () => {
    const result = assertReadOnlySql('SELECT business_key FROM v_biz_order WHERE ROWNUM <= 10;');
    expect(result.row_limit).toBe(10);
  });

  it('字面量里的分号不算多语句', () => {
    const result = assertReadOnlySql("SELECT business_key FROM v_biz_order WHERE note = 'a;b' AND ROWNUM <= 10");
    expect(result.row_limit).toBe(10);
  });
});

describe('只读护栏 · 加锁与写目标拒绝', () => {
  it('SELECT … FOR UPDATE 拒绝', () => {
    const result = reject('SELECT business_key FROM v_biz_order WHERE ROWNUM <= 10 FOR UPDATE');
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.FORBIDDEN_CONSTRUCT);
    expect(result.message).toContain('FOR UPDATE');
  });

  it('SELECT … FOR SHARE 拒绝', () => {
    const result = reject('SELECT business_key FROM v_biz_order WHERE ROWNUM <= 10 FOR SHARE');
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.FORBIDDEN_CONSTRUCT);
  });

  it('SELECT … INTO 拒绝', () => {
    const result = reject('SELECT business_key INTO v_out FROM v_biz_order WHERE ROWNUM <= 10');
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.FORBIDDEN_CONSTRUCT);
    expect(result.message).toContain('INTO');
  });

  it('DBMS_ / UTL_ / SYS. 直读拒绝', () => {
    for (const sql of [
      'SELECT DBMS_LOB.GETLENGTH(x) FROM v_biz_order WHERE ROWNUM <= 1',
      'SELECT UTL_RAW.CAST_TO_RAW(x) FROM v_biz_order WHERE ROWNUM <= 1',
      'SELECT * FROM SYS.DUAL WHERE ROWNUM <= 1',
    ]) {
      const result = reject(sql);
      expect(result.code).toBe(SQL_GUARD_ERROR_CODES.FORBIDDEN_CONSTRUCT);
    }
  });

  it('禁用构造表覆盖加锁、写变量、包调用、系统表四类', () => {
    const labels = FORBIDDEN_CONSTRUCTS.map((item) => item.label);
    expect(labels.some((label) => label.includes('FOR UPDATE'))).toBe(true);
    expect(labels.some((label) => label.includes('INTO'))).toBe(true);
    expect(labels.some((label) => label.includes('DBMS_'))).toBe(true);
    expect(labels.some((label) => label.includes('SYS.'))).toBe(true);
  });
});

describe('只读护栏 · 查询上限与强制分页', () => {
  it('没有行数上限 ⇒ 拒绝并提示加什么', () => {
    const result = reject('SELECT business_key FROM v_biz_order');
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.PAGINATION_REQUIRED);
    expect(result.message).toContain('ROWNUM <= ?');
    expect(result.message).toContain('分页');
  });

  it('超过上限 ⇒ 拒绝并给出上限值与提示', () => {
    const result = reject('SELECT business_key FROM v_biz_order WHERE ROWNUM <= 99999', {
      max_limit: DEFAULT_SQL_MAX_LIMIT,
    });
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.LIMIT_EXCEEDED);
    expect(result.message).toContain('99999');
    expect(result.message).toContain(String(DEFAULT_SQL_MAX_LIMIT));
    expect(result.message).toContain('分页取数');
  });

  it('上限值可配置', () => {
    const result = reject('SELECT business_key FROM v_biz_order WHERE ROWNUM <= 300', { max_limit: 200 });
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.LIMIT_EXCEEDED);
    const ok = assertReadOnlySql('SELECT business_key FROM v_biz_order WHERE ROWNUM <= 300', {
      max_limit: 500,
    });
    expect(ok.row_limit).toBe(300);
  });

  it('绑定参数形式的行数上限能解析出来并与上限比对', () => {
    const ok = assertReadOnlySql('SELECT business_key FROM v_biz_order WHERE ROWNUM <= ?', { params: [200] });
    expect(ok.row_limit).toBe(200);
    const over = reject('SELECT business_key FROM v_biz_order WHERE ROWNUM <= ?', {
      params: [5000],
      max_limit: 1000,
    });
    expect(over.code).toBe(SQL_GUARD_ERROR_CODES.LIMIT_EXCEEDED);
  });

  it('绑定参数取不到值 ⇒ 拒绝（无法确认是否超限就不放行）', () => {
    const result = reject('SELECT business_key FROM v_biz_order WHERE ROWNUM <= ?', { params: [] });
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.LIMIT_UNRESOLVED);
    expect(result.message).toContain('占位符');
  });

  it('FETCH FIRST 与 LIMIT 两种分页写法都认', () => {
    const fetch = assertReadOnlySql('SELECT business_key FROM v_biz_order ORDER BY updated_at FETCH FIRST 50 ROWS ONLY');
    expect(fetch.row_limit).toBe(50);
    const limit = assertReadOnlySql('SELECT business_key FROM v_biz_order LIMIT 30');
    expect(limit.row_limit).toBe(30);
  });

  it('多个上限同时出现时取最紧的那个', () => {
    const result = assertReadOnlySql(
      'SELECT business_key FROM v_biz_order WHERE ROWNUM <= 100 FETCH FIRST 20 ROWS ONLY',
    );
    expect(result.row_limit).toBe(20);
  });

  it('可以显式关闭强制分页（此时行数上限为 undefined）', () => {
    const result = assertReadOnlySql('SELECT business_key FROM v_biz_order', {
      require_pagination: false,
    });
    expect(result.row_limit).toBeUndefined();
  });

  it('空语句（只有注释）拒绝', () => {
    const result = reject('-- 只有一行注释\n');
    expect(result.code).toBe(SQL_GUARD_ERROR_CODES.EMPTY_STATEMENT);
  });
});

describe('只读护栏 · 工具函数', () => {
  it('去噪后保留字符位置（字面量内容被顶掉，长度不变）', () => {
    const sql = "SELECT 'DROP TABLE x' AS a FROM v_biz_order";
    const stripped = stripSqlNoise(sql);
    expect(stripped.text).toHaveLength(sql.length);
    expect(stripped.head).toBe('SELECT');
    expect(stripped.text).not.toContain('DROP TABLE x');
  });

  it('去噪能认出多语句', () => {
    expect(stripSqlNoise('SELECT 1 FROM dual; SELECT 2 FROM dual').has_trailing_statement).toBe(true);
    expect(stripSqlNoise('SELECT 1 FROM dual;').has_trailing_statement).toBe(false);
  });

  it('占位符计数与驱动绑定口径一致（引号里的问号不算）', () => {
    const two = 'SELECT a FROM t WHERE b = ? AND c = ?';
    expect(countPlaceholdersBefore(two, two.length)).toBe(2);
    const withLiteral = "SELECT a FROM t WHERE b = '是否?' AND c = ?";
    expect(countPlaceholdersBefore(withLiteral, withLiteral.length)).toBe(1);
  });

  it('行数上限识别出 ROWNUM / FETCH / LIMIT 三种写法', () => {
    expect(detectRowLimits('SELECT 1 FROM t WHERE ROWNUM <= 7')).toHaveLength(1);
    expect(detectRowLimits('SELECT 1 FROM t FETCH FIRST 7 ROWS ONLY')).toHaveLength(1);
    expect(detectRowLimits('SELECT 1 FROM t LIMIT 7')).toHaveLength(1);
    expect(detectRowLimits('SELECT 1 FROM t')).toHaveLength(0);
  });
});

describe('只读护栏 · 接在真实取数路径上', () => {
  it('视图适配器的正常只读查询通过护栏并照常产出记录', async () => {
    const driver = new RecordingDriver();
    const adapter = new SqlViewAdapter({
      dsn: 'oracle://his_ro:pwd@127.0.0.1:1521/HISDB',
      driver,
    });
    const records: RawRecord[] = [];
    for await (const record of adapter.load()) records.push(record);
    expect(driver.executedSql).toHaveLength(1);
    expect(driver.executedSql[0]).toContain('ROWNUM <= ?');
    expect(records).toHaveLength(0);
  });

  it('视图适配器的行数上限超过护栏上限时拒绝，且一句话都不发出去', async () => {
    const driver = new RecordingDriver();
    const adapter = new SqlViewAdapter({
      dsn: 'oracle://his_ro:pwd@127.0.0.1:1521/HISDB',
      driver,
      max_limit: 100,
    });
    let caught: unknown;
    try {
      for await (const _record of adapter.load({ view_query: { limit: 5000 } })) {
        /* 只为触发拒绝 */
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SqlGuardError);
    expect((caught as SqlGuardError).code).toBe(SQL_GUARD_ERROR_CODES.LIMIT_EXCEEDED);
    expect(driver.executedSql).toHaveLength(0);
  });
});
