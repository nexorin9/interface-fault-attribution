/**
 * 迁移 003 · 模型调用元数据落库（任务 33）。
 *
 * ── 这一版迁移加哪张表 ──────────────────────────────────────────────────
 *
 * | 表 | 管什么 |
 *---|---|
 * | `model_calls` | **模型调用元数据**：模型名 / 端点主机 / 耗时 / token / 是否降级 / 提示模板版本 / 重试次数 / 被拒答条数 |
 *
 * ── 为什么模型调用元数据要进台账 ────────────────────────────────────────
 *
 * 事后有人问「这条结论是哪来的」，要能答出三件事：
 *
 * 1. **它是哪一版提示模板出的**（`prompt_version`）—— 模板改了，历史结论还能不能信；
 * 2. **它花了多少、跑了多久**（token / 耗时）—— 成本与性能能算清；
 * 3. **它有没有降级、有没有被拒答**（`degraded` / `rejected_count`）——
 *    降级出来的结论与模型给的结论不是一回事，混在一起看会误判。
 *
 * `src/core/model/audit.ts` 的 `ModelAuditRow` 早就按「供台账落库用」的形状写好了
 * （字段与本表一一对应），本迁移只是把它真正落到库里。
 *
 * ── 表里没有患者可识别内容 ──────────────────────────────────────────────
 *
 * 这一表只存**计量与版本**，不存提示原文、证据正文与业务单号：
 * 提示原文属于证据链，归在 `evidence_refs` 的定位串里指回原始日志行；
 * 这里存的是「哪一版模板、用了多少 token、有没有降级」这类不指向个人的信息。
 */

/** 迁移 003 的 SQL。 */
export const MODEL_CALLS_SCHEMA = `
CREATE TABLE IF NOT EXISTS model_calls (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  event_fp          TEXT NOT NULL DEFAULT '',
  model             TEXT NOT NULL DEFAULT '',
  base_url_host     TEXT NOT NULL DEFAULT '',
  base_url_path     TEXT NOT NULL DEFAULT '',
  item_count        INTEGER NOT NULL DEFAULT 0,
  duration_ms       INTEGER NOT NULL DEFAULT 0,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  degraded          INTEGER NOT NULL DEFAULT 0,
  degrade_reason    TEXT,
  fatal             INTEGER NOT NULL DEFAULT 0,
  prompt_version    TEXT NOT NULL DEFAULT '',
  retry_count       INTEGER NOT NULL DEFAULT 0,
  rejected_count    INTEGER NOT NULL DEFAULT 0,
  http_status       INTEGER,
  called_at         TEXT NOT NULL,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_calls_event ON model_calls (event_fp);
CREATE INDEX IF NOT EXISTS idx_model_calls_time ON model_calls (called_at);
`;
