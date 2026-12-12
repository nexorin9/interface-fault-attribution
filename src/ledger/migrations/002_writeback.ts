/**
 * 迁移 002 · 写回与闭环：归因台账与审计（任务 33）。
 *
 * ── 这一版迁移加哪三张表 ────────────────────────────────────────────────
 *
 * | 表 | 管什么 | 丢了会怎样 |
 * |---|---|---|
 * | `confirmations` | **人工确认**：谁在什么时候逐条勾了哪些笔、排除哪些笔 | 事后说不出「这张单是谁点头发出去的」 |
 * | `submissions` | **提交流水**：每一次出站提交（成功 / 待重投 / 失败） | 分不清「送出去了」与「以为送出去了」 |
 * | `audit_log` | **审计流水**：所有关键动作的操作者 / 时刻 / 前后值 | 出事时无法还原「当时到底发生了什么」 |
 *
 * 前两张表管的是**业务事实**（谁点的、发了没、回执号多少），
 * 第三张表管的是**过程事实**（从哪个状态变成哪个状态、依据是什么）。
 *
 * ── 为什么审计要记「前后值」 ────────────────────────────────────────────
 *
 * 只记「做过什么」不够：飞检与内审问的是
 * 「**这台机器上这个事件的判定，是谁在什么时候从哪个值改成哪个值的**」。
 * 只记动作名答不上来；记下 before / after 才答得上。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * `github_ref/macro/crates/agent_session/src/domain/connection.rs` 文件头 L18-19：
 *
 * > Every inbound frame is logged to a session's transcript, which is that
 * > session's durable history, so a misrouted frame is not a delivery bug but
 * > a corrupted record.
 *
 * —— 源产品把每一帧都收进会话的**持久历史**。融合后：
 * 归因台账就是这次接口故障的持久历史，而 `audit_log` 是它的**流水**：
 * 每一帧（这里是一次失败事件）的每一次关键状态变化都留一行，
 * 谁改的、什么时候改的、从什么改成什么。
 *
 * `github_ref/macro/services/agent_harness_service/src/runtime_commands.rs` L60 / L67：
 *
 * > tracing::warn!(error = ?error, "dropping malformed runtime command broadcast");
 * > continue;
 *
 * —— 坏消息 warn-and-continue。融合后：写审计流水**失败不许把业务写回一起拖垮**，
 * 但也不许静默吞掉 —— 审计写不进去本身就是一条要报的错。
 */

/** 迁移 002 的 SQL。全部 `IF NOT EXISTS`，可重复执行。 */
export const WRITE_BACK_SCHEMA = `
-- 人工确认：谁在什么时候逐条勾了哪些笔、排除哪些笔
CREATE TABLE IF NOT EXISTS confirmations (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  event_fp           TEXT NOT NULL,
  confirmed_by       TEXT NOT NULL,
  confirmed_at       TEXT NOT NULL,
  permit_fingerprint TEXT NOT NULL DEFAULT '',
  selected_keys      TEXT NOT NULL DEFAULT '[]',
  excluded_keys      TEXT NOT NULL DEFAULT '[]',
  scope_count        INTEGER NOT NULL DEFAULT 0,
  decision           TEXT NOT NULL DEFAULT '',
  note               TEXT NOT NULL DEFAULT '',
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_confirmations_event ON confirmations (event_fp);
CREATE INDEX IF NOT EXISTS idx_confirmations_time ON confirmations (confirmed_at);

-- 提交流水：每一次出站提交一行（成功 / 待重投 / 失败各留一行）
CREATE TABLE IF NOT EXISTS submissions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_fp       TEXT NOT NULL,
  attempt        INTEGER NOT NULL DEFAULT 1,
  confirmed_by   TEXT NOT NULL DEFAULT '',
  ticket_id      TEXT,
  receipt_code   TEXT,
  request_digest TEXT NOT NULL DEFAULT '',
  endpoint       TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT '',
  error_code     TEXT NOT NULL DEFAULT '',
  submitted_at   TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_submissions_event ON submissions (event_fp);
CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions (status);
CREATE INDEX IF NOT EXISTS idx_submissions_time ON submissions (submitted_at);

-- 审计流水：所有关键动作的操作者 / 时刻 / 前后值
CREATE TABLE IF NOT EXISTS audit_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_fp     TEXT NOT NULL,
  action       TEXT NOT NULL,
  actor        TEXT NOT NULL DEFAULT '',
  occurred_at  TEXT NOT NULL,
  target       TEXT NOT NULL DEFAULT '',
  before_value TEXT,
  after_value  TEXT,
  summary      TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_event ON audit_log (event_fp);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log (action);
CREATE INDEX IF NOT EXISTS idx_audit_occurred ON audit_log (occurred_at);
`;
