import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileDropAdapter } from '../../src/adapters/file-drop/index.ts';
import { SqlViewAdapter } from '../../src/adapters/sql-view/index.ts';
import type { SqlDriver } from '../../src/adapters/sql-view/driver.ts';
import { ItsmAdapter } from '../../src/adapters/http-itsm/index.ts';
import type { RawRecord } from '../../src/adapters/types.ts';
import type { AdapterDirection, CanonicalRecord } from '../../src/adapters/conformance.ts';

/**
 * 三 adapter 一致性测试的**取数替身与样例装载**（测试数据层）。
 *
 * ── 替身只出现在本文件 ────────────────────────────────────────────────────
 *
 * 产品代码里的三个 adapter 都是**真的出站客户端**：
 * 文件投递读真目录、只读视图走真 Oracle 驱动、ITSM 走真 HTTP + Bearer。
 * 本文件提供的是**协议替身**：视图行用 stub driver 回放、工单页用 stub fetch 回放，
 * 让「同一份样例」能被三条路各读一次 —— 替身只负责把**同一件事**送进去，
 * 不参与任何判定。
 *
 * 凭据位口径与生产一致（`CF_GW_LOG_DIR` / `CF_HIS_DSN` /
 * `CF_ITSM_BASE_URL` + `CF_ITSM_TOKEN`），但本文件走的是**构造参数注入**，
 * 因为替身没有真的库、真的工单系统可连。
 */

/** 样例目录。 */
export const CONFORMANCE_SAMPLE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'samples',
  'conformance',
);

/** 同一件事的规范事实。 */
export interface ConformanceFact {
  interface_code: string;
  business_key: string;
  request_serial: string;
  error_code: string;
  occurred_at: string;
  order_status: string;
  amount: string;
  dept: string;
  ticket_id: string;
  ticket_status: string;
}

/** 一致性样例（事实 + 三条路各自的期望规范形状）。 */
export interface ConformanceSample {
  fact: ConformanceFact;
  expected: Record<AdapterDirection, CanonicalRecord>;
}

/**
 * 装载一致性样例。
 */
export function loadConformanceSample(): ConformanceSample {
  const raw = readFileSync(join(CONFORMANCE_SAMPLE_DIR, 'failure-fact.json'), 'utf-8');
  const parsed = JSON.parse(raw) as {
    fact: ConformanceFact;
    expected: Record<AdapterDirection, CanonicalRecord>;
  };
  return parsed;
}

/** 读一份 JSON 样例。 */
function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(join(CONFORMANCE_SAMPLE_DIR, name), 'utf-8')) as T;
}

/**
 * 取数形态①：**网关错误日志投递目录**。
 *
 * 走真实的 `FileDropAdapter`（真解析器：编码探测、堆栈续行合并、半行跳过）。
 *
 * @param files 要读的文件（文件名，不含目录）
 */
export async function readFileDropRecords(
  files: readonly string[] = ['gateway-conformance.log'],
): Promise<{ records: RawRecord[] }> {
  const adapter = new FileDropAdapter({ dir: CONFORMANCE_SAMPLE_DIR });
  const records: RawRecord[] = [];
  for await (const record of adapter.load({ files: [...files] })) records.push(record);
  return { records };
}

/** 视图替身驱动：按脚本回放列名与行。 */
export class StubViewDriver implements SqlDriver {
  charset: string | undefined = 'AL32UTF8';

  /** 真正发出去的 SQL（供测试断言护栏在出库前拦住了不该发的语句）。 */
  readonly executedSql: string[] = [];

  constructor(private readonly rows: Record<string, unknown>[]) {}

  async all<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
    this.executedSql.push(sql);
    return this.rows as T[];
  }

  async columns(): Promise<string[]> {
    return ['business_key', 'status', 'amount', 'dept', 'updated_at', 'interface_code'];
  }

  async close(): Promise<void> {
    /* 替身无连接可关 */
  }
}

/**
 * 取数形态②：**HIS 只读视图**。
 */
export async function readSqlViewRecords(): Promise<{
  records: RawRecord[];
  driver: StubViewDriver;
}> {
  const payload = readJson<{ view: string; row: Record<string, unknown> }>('his-view-row.json');
  const driver = new StubViewDriver([payload.row]);
  const adapter = new SqlViewAdapter({
    dsn: 'oracle://his_ro:conformance_pwd@127.0.0.1:1521/HISDB',
    view: payload.view,
    driver,
  });
  const records: RawRecord[] = [];
  for await (const record of adapter.load()) records.push(record);
  return { records, driver };
}

/**
 * 取数形态③：**院内 ITSM 工单历史**。
 */
export async function readItsmRecords(): Promise<{ records: RawRecord[] }> {
  const payload = readJson<{ page: unknown }>('itsm-ticket.json');
  const fetchImpl = (async () =>
    new Response(JSON.stringify(payload.page), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
  const adapter = new ItsmAdapter({
    base_url: 'http://itsm.conformance.invalid',
    token: 'conformance-token',
    fetch_impl: fetchImpl,
    sleep: async () => undefined,
  });
  const records: RawRecord[] = [];
  for await (const record of adapter.load()) records.push(record);
  return { records };
}
