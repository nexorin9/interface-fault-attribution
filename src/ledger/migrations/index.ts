/**
 * 台账迁移清单（任务 33）。
 *
 * ── 迁移是什么、为什么要有 ──────────────────────────────────────────────
 *
 * 台账是**长期留在本机**的东西：字段加了不能靠「删库重来」解决 ——
 * 里面存着已经派出去的工单号与已经留好的审计流水，删了就等于把历史抹了。
 * 所以表结构的演进走**迁移脚本**：每一步一个版本号、一次执行、留一条记录。
 *
 * ```
 *   schema_migrations
 *   ├─ version 1 · base            —— 事件 / 证据行 / 归属边 / 判定 / 出站幂等 …
 *   └─ version 2 · writeback       —— 人工确认 / 提交流水 / 审计流水
 * ```
 *
 * 迁移脚本三条纪律：
 *
 * 1. **可重复执行**：同一版本再跑一次不会报错（`IF NOT EXISTS` + 版本号去重）；
 * 2. **顺序执行**：按版本号从小到大，不跳号；
 * 3. **留痕**：每个版本记录执行时刻与名字，事后能说清「这个库现在到哪一版了」。
 */

/** 一条迁移。 */
export interface Migration {
  /** 版本号（整数，从 1 开始，递增）。 */
  version: number;
  /** 版本名（英文短标识，进台账可查）。 */
  name: string;
  /** 该版本的 SQL（可含多条语句）。 */
  sql: string;
}

export { WRITE_BACK_SCHEMA } from './002_writeback.ts';
export { MODEL_CALLS_SCHEMA } from './003_model_calls.ts';
export { MASK_AUDIT_SCHEMA } from './004_mask_audit.ts';

import { WRITE_BACK_SCHEMA } from './002_writeback.ts';
import { MODEL_CALLS_SCHEMA } from './003_model_calls.ts';
import { MASK_AUDIT_SCHEMA } from './004_mask_audit.ts';

/**
 * 迁移清单（**按版本号升序**）。
 *
 * 版本 1（基础表结构）在 `src/ledger/repo.ts` 的 `SCHEMA` 里 ——
 * 它是台账的第一版，随仓库一起来，不拆成单独文件；
 * 版本 2 起走本清单。
 *
 * **已执行过的迁移不回头改**：要加表就加新版本（版本 3），
 * 改老版本只会让已经升过级的库永远补不上那张表。
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 2,
    name: 'writeback',
    sql: WRITE_BACK_SCHEMA,
  },
  {
    version: 3,
    name: 'model_calls',
    sql: MODEL_CALLS_SCHEMA,
  },
  {
    version: 4,
    name: 'mask_audit',
    sql: MASK_AUDIT_SCHEMA,
  },
];
