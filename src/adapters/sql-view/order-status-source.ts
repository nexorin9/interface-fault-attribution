import type { HisOrderState, HisOrderStateSource } from '../../core/attribution/recompute.ts';
import { DEFAULT_HIS_VIEW, mapRow, type SqlQueryRunner } from './candidate-source.ts';

/**
 * HIS 只读视图的**单据状态来源**（归属索引引擎⑦ 的取数侧）。
 *
 * 增量重算要回答一个问题：**这张业务单现在怎么样了？**
 * 答案的权威在 HIS 只读视图 —— 网关日志只记录了失败那一刻，
 * 单据后来补写、改单、退费还是结算了，只有 HIS 知道。
 *
 * 与候选来源（`candidate-source.ts`）的分工：
 *
 * | | 候选来源 | 单据状态来源 |
 * |---|---|---|
 * | 查什么 | 某时间窗内、某接口编码的**一批**候选 | **一张**单号的当前状态 |
 * | 用途 | 跨源时间窗对齐（任务 10） | 增量重算与失效标记（任务 12） |
 * | 查不到时 | 空数组（窗内无候选） | `undefined`（查无此单） |
 *
 * 两者共用同一个只读账号与同一个视图，口径必须一致 ——
 * 否则「对齐时看到的状态」和「重算时看到的状态」会打架。
 *
 * ## SQL 方言

 * 院内 HIS 是 Oracle，与候选来源保持同一方言：
 * - 单号用绑定参数 `?`，不拼字符串；
 * - 条数上限用 `ROWNUM <= 1`（排序在内层、外层再截断）。
 */

/** HIS 视图的一行（状态来源用到的字段）。 */
export interface HisOrderRow {
  business_key: string | null;
  status: string | null;
  amount: number | null;
  dept: string | null;
  updated_at: string | Date | null;
  interface_code: string | null;
  /** 本单取代的业务单号（补写 / 改单生成的新单指向原单）。 */
  supersedes: string | null;
}

/**
 * 拼单号查询 SQL。
 *
 * @param view 视图名
 */
export function buildOrderSql(view: string): string {
  return (
    `SELECT business_key, status, amount, dept, updated_at, interface_code, supersedes\n` +
    `  FROM (\n` +
    `    SELECT business_key, status, amount, dept, updated_at, interface_code, supersedes\n` +
    `      FROM ${view}\n` +
    `     WHERE business_key = ?\n` +
    `     ORDER BY updated_at DESC\n` +
    `  )\n` +
    ` WHERE ROWNUM <= 1`
  );
}

/**
 * HIS 只读视图单据状态来源。
 *
 * 用法：`new SqlViewOrderStateSource(runner)`，其中 `runner` 由
 * `src/adapters/sql-view/index.ts` 按 `CF_HIS_DSN` 建出来。
 */
export class SqlViewOrderStateSource implements HisOrderStateSource {
  readonly id = 'his-view';

  private readonly runner: SqlQueryRunner;
  private readonly view: string;

  /**
   * @param runner 查询执行器
   * @param options 视图名（默认 `v_biz_order`）
   */
  constructor(runner: SqlQueryRunner, options: { view?: string | undefined } = {}) {
    this.runner = runner;
    this.view = options.view ?? DEFAULT_HIS_VIEW;
  }

  /**
   * 按业务单号取当前状态。
   *
   * 查无此单返回 `undefined`（**不是**抛错）；
   * 查询本身失败（连不上、字段改名、无权限）**抛错** ——
   * 「查不到这张单」和「查不成」必须分得开，否则重算会把源故障
   * 当成归属失效。
   *
   * @param business_key 业务单号
   */
  async fetchOrder(business_key: string): Promise<HisOrderState | undefined> {
    const sql = buildOrderSql(this.view);
    let rows: HisOrderRow[];
    try {
      rows = await this.runner.all<HisOrderRow>(sql, [business_key]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`HIS 只读视图 ${this.view} 查询业务单号 ${business_key} 失败：${message}`);
    }

    const row = rows[0];
    if (!row) return undefined;

    const record = mapRow(row);
    if (!record) return undefined;

    const state: HisOrderState = {
      business_key: record.business_key,
      status: record.status,
      updated_at: record.updated_at,
      dept: record.dept,
      amount: record.amount,
      interface_code: record.interface_code,
    };
    const supersedes = (row.supersedes ?? '').trim();
    if (supersedes !== '') state.supersedes = supersedes;
    return state;
  }
}
