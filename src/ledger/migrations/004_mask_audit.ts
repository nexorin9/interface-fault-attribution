/**
 * 迁移版本 4 · 掩码审计（任务 34）。
 *
 * ── 这张表记什么 ────────────────────────────────────────────────────────
 *
 * 患者可识别明细在**落库前**就被掩掉了（见 `src/masking.ts`）。
 * 掩完以后台账里只剩下 `*`，事后没人能说清「这台机器上到底掩过多少患者明细」。
 *
 * 这张表补上那一段账：
 *
 * | 列 | 含义 |
 * |---|---|
 * | `event_fp` | 掩码发生在哪个事件上（空串 = 不挂具体事件，如导出物整体掩码） |
 * | `source` | 掩在哪个字段上（`evidence_refs.snippet` / `verdicts.reason` / …） |
 * | `category` | 类别码（`id_card` / `phone` / …） |
 * | `label` | 类别中文名（`身份证号` / `手机号` / …） |
 * | `count` | 掩掉了几条 |
 * | `masked_at` | 掩码时刻（ISO8601） |
 *
 * ── 硬纪律：只记类别与条数，绝不记原值 ──────────────────────────────────
 *
 * 掩码审计自己变成泄露点是最讽刺的事：审计表里写着「身份证号 2 条」是合规的，
 * 写着某个 18 位号码原值就是把刚掩掉的东西又抄了一遍。
 * 所以这张表**没有**任何一列能装下原值 —— 结构上就不可能泄露。
 *
 * （本注释刻意不写具体号码：连举例都不留原值，扫仓库的脚本才不会把注释
 * 当成泄露点报上来。）
 *
 * 与既有迁移一致：可重复执行（`IF NOT EXISTS`）、顺序执行、留版本台账。
 */
export const MASK_AUDIT_SCHEMA = `
-- 掩码审计：落库前掩掉了多少条患者可识别明细（只记类别与条数，不记原值）。
CREATE TABLE IF NOT EXISTS mask_audits (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  event_fp  TEXT NOT NULL DEFAULT '',
  source    TEXT NOT NULL,
  category  TEXT NOT NULL,
  label     TEXT NOT NULL,
  count     INTEGER NOT NULL DEFAULT 0,
  masked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mask_audits_category ON mask_audits (category);
CREATE INDEX IF NOT EXISTS idx_mask_audits_event ON mask_audits (event_fp);
CREATE INDEX IF NOT EXISTS idx_mask_audits_source ON mask_audits (source);
`;
