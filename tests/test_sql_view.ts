import { describe, expect, it } from 'vitest';
import {
  HIS_DSN_ENV,
  SqlViewAdapter,
  createSqlViewAdapter,
} from '../src/adapters/sql-view/index.ts';
import {
  COLUMN_CANDIDATES,
  REQUIRED_VIEW_FIELDS,
  probeColumns,
} from '../src/adapters/sql-view/columns.ts';
import { decodeCell, normalizeDbCharset } from '../src/adapters/sql-view/encoding.ts';
import {
  OracleSqlDriver,
  parseHisDsn,
  toOracleBindSql,
  type SqlDriver,
} from '../src/adapters/sql-view/driver.ts';
import {
  SQL_VIEW_ERROR_CODES,
  SqlViewError,
  classifyDriverError,
  extractOracleCode,
} from '../src/adapters/sql-view/errors.ts';
import type { AdapterWarning, RawRecord } from '../src/adapters/types.ts';

/**
 * HIS 只读视图适配层（取数形态②）的边界用例。
 *
 * **测试替身只出现在本文件（测试数据层）**：产品代码里的 `OracleSqlDriver`
 * 是真的出站客户端（真 DSN / 真 Oracle 错误码 / 真 `oracledb` 调用），
 * 本文件用协议替身把五类失败路径逐一打出来。
 *
 * 五类必测失败路径（spec.md §2.1）：
 * 连不上（ORA-12541）/ 视图字段改名 / 编码非 UTF-8（ZHS16GBK）/
 * 只读账号无权限 / 连接池超时。
 */

/** 测试替身：按脚本回放视图列名与行，可指定在哪一步失败。 */
class StubDriver implements SqlDriver {
  charset: string | undefined;

  readonly calls: string[] = [];

  constructor(
    private readonly options: {
      columns?: string[];
      rows?: Record<string, unknown>[];
      /** 在哪一步失败。 */
      fail_at?: 'columns' | 'query' | 'charset';
      /** 失败时抛出的错误。 */
      error?: Error;
      /** 库字符集（原始取值，如 `ZHS16GBK`）。 */
      charset?: string;
    } = {},
  ) {
    this.charset = options.charset;
  }

  async all<T extends Record<string, unknown>>(): Promise<T[]> {
    this.calls.push('all');
    if (this.options.fail_at === 'query') throw this.options.error ?? new Error('query failed');
    return (this.options.rows ?? []) as T[];
  }

  async columns(): Promise<string[]> {
    this.calls.push('columns');
    if (this.options.fail_at === 'columns') throw this.options.error ?? new Error('columns failed');
    return this.options.columns ?? ['business_key', 'status', 'amount', 'dept', 'updated_at'];
  }

  async probeCharset(): Promise<string | undefined> {
    this.calls.push('charset');
    if (this.options.fail_at === 'charset') throw this.options.error ?? new Error('charset failed');
    return this.options.charset;
  }

  async close(): Promise<void> {
    this.calls.push('close');
  }
}

/** 造一条 ORA 错误。 */
function oraError(code: string, message: string): Error {
  const error = new Error(`${code}: ${message}`);
  (error as Error & { code?: string }).code = code;
  return error;
}

const DSN = 'oracle://his_ro:secretpwd@10.20.30.40:1521/HISDB';

describe('HIS 只读视图 · 凭据位与 DSN 解析', () => {
  it('凭据位缺失即明确失败，并指名环境变量', async () => {
    const previous = process.env[HIS_DSN_ENV];
    delete process.env[HIS_DSN_ENV];
    try {
      const adapter = new SqlViewAdapter();
      const probe = await adapter.probe();
      expect(probe.ok).toBe(false);
      expect(probe.error_code).toBe(SQL_VIEW_ERROR_CODES.CONFIG_MISSING);
      expect(probe.message).toContain(HIS_DSN_ENV);
    } finally {
      if (previous !== undefined) process.env[HIS_DSN_ENV] = previous;
    }
  });

  it('DSN 解析出账号 / 主机 / 端口 / 服务名，口令不进连接串', () => {
    const parsed = parseHisDsn(DSN);
    expect(parsed.user).toBe('his_ro');
    expect(parsed.password).toBe('secretpwd');
    expect(parsed.host).toBe('10.20.30.40');
    expect(parsed.port).toBe('1521');
    expect(parsed.service).toBe('HISDB');
    expect(parsed.connectString).toBe('10.20.30.40:1521/HISDB');
    expect(parsed.connectString).not.toContain('secretpwd');
  });

  it('支持 Oracle 传统写法 用户/口令@主机:1521/服务名', () => {
    const parsed = parseHisDsn('his_ro/secretpwd@10.20.30.40:1521/HISDB');
    expect(parsed.user).toBe('his_ro');
    expect(parsed.password).toBe('secretpwd');
    expect(parsed.connectString).toBe('10.20.30.40:1521/HISDB');
  });

  it('DSN 格式不对时指名 CF_HIS_DSN，且不泄露口令', async () => {
    const adapter = new SqlViewAdapter({ dsn: 'oracle://his_ro:secretpwd@' });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.message).toContain(HIS_DSN_ENV);
    expect(probe.message).not.toContain('secretpwd');
  });

  it('探活失败时错误说明里没有口令', async () => {
    const driver = new StubDriver({
      fail_at: 'columns',
      error: oraError('ORA-12541', 'TNS:no listener'),
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(`${probe.message ?? ''}${JSON.stringify(probe.details ?? {})}`).not.toContain('secretpwd');
  });
});

describe('HIS 只读视图 · 失败路径①：连不上（ORA-12541）', () => {
  it('探活标「该源不可用」并给明确错误码', async () => {
    const driver = new StubDriver({
      fail_at: 'columns',
      error: oraError('ORA-12541', 'TNS:no listener'),
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.error_code).toBe(SQL_VIEW_ERROR_CODES.CONNECT_FAILED);
    expect(probe.message).toContain('连不上');
    expect(probe.message).toContain('ORA-12541');
  });

  it('load 抛错而不是返回空数组（查不成 ≠ 查不到）', async () => {
    const driver = new StubDriver({
      fail_at: 'query',
      error: oraError('ORA-12541', 'TNS:no listener'),
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const collected: RawRecord[] = [];
    await expect(async () => {
      for await (const record of adapter.load()) collected.push(record);
    }).rejects.toBeInstanceOf(SqlViewError);
    expect(collected).toHaveLength(0);
  });
});

describe('HIS 只读视图 · 失败路径②：视图字段改名', () => {
  it('必需列探测不到 ⇒ 报「视图结构变更」并给出期望列清单', async () => {
    // 视图被重建过：状态列改成了一个没登记过的叫法，其余列还能对上。
    const driver = new StubDriver({
      columns: ['bill_no', 'order_state_v2', 'dept_name', 'update_time'],
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.error_code).toBe(SQL_VIEW_ERROR_CODES.VIEW_SCHEMA_CHANGED);
    expect(probe.message).toContain('视图结构变更');
    expect(probe.message).toContain('期望列');
    // 缺失的必需字段要指名到字段级，并带上候选列名。
    expect(probe.message).toContain('status');
    expect(probe.details?.missing).toContain('status');
    expect(probe.details?.actual_columns).toContain('bill_no');
  });

  it('候选列名命中时按语义字段映射（改名不影响读数）', () => {
    const probed = probeColumns(['BIZ_NO', 'ORDER_STATUS', 'DEPT_NAME', 'UPDATE_TIME', 'TOTAL_AMT']);
    expect(probed.missing).toHaveLength(0);
    expect(probed.mapping.business_key).toBe('BIZ_NO');
    expect(probed.mapping.status).toBe('ORDER_STATUS');
    expect(probed.mapping.dept).toBe('DEPT_NAME');
    expect(probed.mapping.updated_at).toBe('UPDATE_TIME');
    expect(probed.mapping.amount).toBe('TOTAL_AMT');
  });

  it('可选列缺失不算故障（缺了就是这条信息没有）', () => {
    const probed = probeColumns(['business_key', 'status', 'dept', 'updated_at']);
    expect(probed.missing).toHaveLength(0);
    expect(probed.mapping.amount).toBeUndefined();
    expect(probed.mapping.interface_code).toBeUndefined();
  });

  it('四个必需字段都在候选名清单里', () => {
    for (const field of REQUIRED_VIEW_FIELDS) {
      expect(COLUMN_CANDIDATES[field].length).toBeGreaterThan(0);
    }
  });
});

describe('HIS 只读视图 · 失败路径③：编码非 UTF-8（ZHS16GBK）', () => {
  it('库字符集非 UTF-8 ⇒ 按库编码兜底解码，行内容正确', async () => {
    const driver = new StubDriver({
      charset: 'ZHS16GBK',
      rows: [
        {
          business_key: 'JS20261209000042',
          status: '待提交',
          amount: 128.5,
          dept: Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), // 「中文」的 GBK 字节
          updated_at: '2026-12-09 22:14:07',
        },
      ],
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(true);
    expect(probe.details?.charset).toBe('gbk');
    expect(probe.details?.encoding_fallback).toBe(true);

    const records: RawRecord[] = [];
    for await (const record of adapter.load()) records.push(record);
    expect(records).toHaveLength(1);
    expect(records[0]?.fields.dept).toBe('中文');
    expect(records[0]?.encoding).toBe('gbk');
  });

  it('兜底解码仍失败 ⇒ 跳过该行并计数，其余行照常产出', async () => {
    const driver = new StubDriver({
      charset: 'ZHS16GBK',
      rows: [
        {
          business_key: Buffer.from([0x81, 0x30]), // 非法 GBK 字节序列
          status: '待提交',
          dept: '收费处',
          updated_at: '2026-12-09 22:14:07',
        },
        {
          business_key: 'JS20261209000043',
          status: '待提交',
          dept: '收费处',
          updated_at: '2026-12-09 22:14:08',
        },
      ],
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const warnings: AdapterWarning[] = [];
    const records: RawRecord[] = [];
    for await (const record of adapter.load({ on_warn: (w) => warnings.push(w) })) records.push(record);

    expect(records).toHaveLength(1);
    expect(records[0]?.fields.business_key).toBe('JS20261209000043');
    const stats = adapter.stats();
    expect(stats?.rows).toBe(2);
    expect(stats?.mapped).toBe(1);
    expect(stats?.skipped).toBe(1);
    expect(stats?.decode_failed).toBe(1);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]?.code).toBe(SQL_VIEW_ERROR_CODES.ENCODING_MISMATCH);
  });

  it('字符集归一：AL32UTF8→utf-8、ZHS16GBK→gbk、ZHS16GBKC→gb18030、未知→gb18030', () => {
    expect(normalizeDbCharset('AL32UTF8')).toBe('utf-8');
    expect(normalizeDbCharset('UTF8')).toBe('utf-8');
    expect(normalizeDbCharset('ZHS16GBK')).toBe('gbk');
    expect(normalizeDbCharset('ZHS16GBKC')).toBe('gb18030');
    expect(normalizeDbCharset('SOME_UNKNOWN_CHARSET')).toBe('gb18030');
    expect(normalizeDbCharset(undefined)).toBe('utf-8');
  });

  it('字符串原样返回不二次解码；字节解不开时给出原因', () => {
    expect(decodeCell('JS20261209000042', 'gbk')).toEqual({ ok: true, text: 'JS20261209000042' });
    expect(decodeCell(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), 'gbk').text).toBe('中文');
    const bad = decodeCell(Buffer.from([0x81, 0x30]), 'gbk');
    expect(bad.ok).toBe(false);
    expect(bad.reason).toContain('gbk');
  });
});

describe('HIS 只读视图 · 失败路径④：只读账号无权限', () => {
  it('ORA-01031 ⇒ PERMISSION_DENIED 并指名找 DBA 授权', async () => {
    const driver = new StubDriver({
      fail_at: 'columns',
      error: oraError('ORA-01031', 'insufficient privileges'),
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.error_code).toBe(SQL_VIEW_ERROR_CODES.PERMISSION_DENIED);
    expect(probe.message).toContain('权限');
  });

  it('ORA-00942（视图不存在或看不到）⇒ VIEW_NOT_FOUND', async () => {
    const driver = new StubDriver({
      fail_at: 'columns',
      error: oraError('ORA-00942', 'table or view does not exist'),
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.error_code).toBe(SQL_VIEW_ERROR_CODES.VIEW_NOT_FOUND);
  });
});

describe('HIS 只读视图 · 失败路径⑤：连接池超时', () => {
  it('池取不到连接 ⇒ POOL_TIMEOUT（与连不上分开）', async () => {
    // 池超时发生在**取连接**这一步 —— 任何一条查询（含取列名）都要先取连接。
    const driver = new StubDriver({
      fail_at: 'columns',
      error: oraError('NJS-040', 'Timeout exceeded while getting a connection from the pool'),
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.error_code).toBe(SQL_VIEW_ERROR_CODES.POOL_TIMEOUT);
    expect(probe.message).toContain('连接池');
  });

  it('ORA-18010 也归到连接池超时', () => {
    expect(classifyDriverError(oraError('ORA-18010', 'timeout occurred'))).toBe(
      SQL_VIEW_ERROR_CODES.POOL_TIMEOUT,
    );
  });
});

describe('HIS 只读视图 · 驱动错误归类', () => {
  it('能从 message / code / errorNum 三处认出 Oracle 码', () => {
    expect(extractOracleCode(new Error('ORA-01031: insufficient privileges'))).toBe('ORA-01031');
    expect(extractOracleCode(oraError('ORA-12541', 'TNS:no listener'))).toBe('ORA-12541');
    expect(extractOracleCode(Object.assign(new Error('x'), { errorNum: 942 }))).toBe('ORA-00942');
    expect(extractOracleCode(new Error('ECONNREFUSED'))).toBe('ECONNREFUSED');
    expect(extractOracleCode(new Error('随便什么错'))).toBeUndefined();
  });

  it('认不出的错归 QUERY_FAILED，不臆断成连不上', () => {
    expect(classifyDriverError(new Error('随便什么错'))).toBe(SQL_VIEW_ERROR_CODES.QUERY_FAILED);
  });
});

describe('HIS 只读视图 · 正常路径', () => {
  it('探活通过 ⇒ 给出视图、主机、字符集与字段映射', async () => {
    const driver = new StubDriver({ charset: 'AL32UTF8' });
    const adapter = new SqlViewAdapter({ dsn: DSN, view: 'v_biz_order', driver });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(true);
    expect(probe.error_code).toBeUndefined();
    expect(probe.details?.view).toBe('v_biz_order');
    expect(probe.details?.host).toBe('10.20.30.40');
    expect(probe.details?.charset).toBe('utf-8');
    expect(String(probe.details?.mapped_fields)).toContain('business_key');
  });

  it('读出的行转成统一记录：业务字段齐、时间归一、视图侧不臆造流水号与错误码', async () => {
    const driver = new StubDriver({
      rows: [
        {
          business_key: 'JS20261209000042',
          status: '待提交',
          amount: 128.5,
          dept: '收费处',
          updated_at: '2026-12-09 22:14:07',
          interface_code: 'IF_SETTLE_UPLOAD',
        },
      ],
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const records: RawRecord[] = [];
    for await (const record of adapter.load()) records.push(record);

    expect(records).toHaveLength(1);
    const record = records[0];
    expect(record?.line_no).toBe(1);
    expect(record?.source).toBe('his-view');
    expect(record?.file_label).toBe('v_biz_order');
    expect(record?.level).toBe('INFO');
    expect(record?.request_serial).toBe('');
    expect(record?.error_code).toBe('');
    expect(record?.fields.business_key).toBe('JS20261209000042');
    expect(record?.fields.status).toBe('待提交');
    expect(record?.fields.dept).toBe('收费处');
    expect(record?.fields.amount).toBe('128.5');
    expect(record?.occurred_at).toMatch(/^2026-12-09T22:14:07\.000\+08:00$/);
    expect(record?.snippet).toContain('business_key=JS20261209000042');
  });

  it('缺业务单号 / 时间解析不出来的行跳过并计数，其余行照常产出', async () => {
    const driver = new StubDriver({
      rows: [
        { business_key: '', status: '待提交', dept: '收费处', updated_at: '2026-12-09 22:14:07' },
        { business_key: 'JS20261209000044', status: '待提交', dept: '收费处', updated_at: '不是时间' },
        { business_key: 'JS20261209000045', status: '待提交', dept: '收费处', updated_at: '2026-12-09 22:14:09' },
      ],
    });
    const adapter = new SqlViewAdapter({ dsn: DSN, driver });
    const warnings: AdapterWarning[] = [];
    const records: RawRecord[] = [];
    for await (const record of adapter.load({ on_warn: (w) => warnings.push(w) })) records.push(record);

    expect(records).toHaveLength(1);
    expect(records[0]?.fields.business_key).toBe('JS20261209000045');
    const stats = adapter.stats();
    expect(stats?.rows).toBe(3);
    expect(stats?.mapped).toBe(1);
    expect(stats?.skipped).toBe(2);
    expect(stats?.decode_failed).toBe(0);
    expect(warnings).toHaveLength(2);
  });

  it('生成的 SQL 只读、只 SELECT 实际存在的列、带条数上限', () => {
    const adapter = new SqlViewAdapter({ dsn: DSN, driver: new StubDriver() });
    const mapping = probeColumns(['business_key', 'status', 'dept', 'updated_at']).mapping;
    const sql = adapter.buildSelectSql(mapping, 'v_biz_order', { interface_code: 'IF_SETTLE_UPLOAD', limit: 50 });
    expect(sql.trimStart().startsWith('SELECT')).toBe(true);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|MERGE)\b/i);
    expect(sql).toContain('ROWNUM <= ?');
    expect(sql).toContain('v_biz_order');
    // 视图没有的列不进 SELECT（列被改名时按实际列名取）。
    expect(sql).not.toContain('amount');
  });

  it('统一端口工厂产出满足 SourceAdapter 契约的适配器', () => {
    const adapter = createSqlViewAdapter({ dsn: DSN, driver: new StubDriver() });
    expect(adapter.id).toBe('his-view');
    expect(typeof adapter.probe).toBe('function');
    expect(typeof adapter.load).toBe('function');
  });
});

describe('HIS 只读视图 · 真实驱动路径（本轮未实连院内库）', () => {
  it('OracleSqlDriver.create 在院内机未装 oracledb 时明确报 DRIVER_UNAVAILABLE', async () => {
    let caught: unknown;
    try {
      await OracleSqlDriver.create({ dsn: DSN });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SqlViewError);
    const code = (caught as SqlViewError).code;
    // 装了驱动但连不上院内库（无凭据 / 无网络）时归连接类错误，同样是明确失败。
    expect([
      SQL_VIEW_ERROR_CODES.DRIVER_UNAVAILABLE,
      SQL_VIEW_ERROR_CODES.CONNECT_FAILED,
      SQL_VIEW_ERROR_CODES.CONNECT_TIMEOUT,
    ]).toContain(code);
    expect((caught as SqlViewError).message).not.toContain('secretpwd');
  });

  it('? 占位符改写成 Oracle 按序号绑定；字符串字面量里的 ? 不动', () => {
    expect(toOracleBindSql('SELECT * FROM v WHERE a = ? AND b = ?')).toBe(
      'SELECT * FROM v WHERE a = :1 AND b = :2',
    );
    expect(toOracleBindSql("SELECT * FROM v WHERE note = '是否?' AND a = ?")).toBe(
      "SELECT * FROM v WHERE note = '是否?' AND a = :1",
    );
  });
});
