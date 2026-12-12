import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { EvidenceRef, FailureEvent, RouteVerdict } from '../core/types.ts';
import { maskJsonStrings, maskText, type MaskHit } from '../masking.ts';
import type { OutboundDispatchRecord, PendingOutboundRecord } from '../outbound/store.ts';
import { AUDIT_ACTIONS, AuditTrail, type AuditAction, type AuditEntry } from './audit.ts';
import { applyMigrations, listAppliedMigrations, migrationStatus, type MigrationRecord } from './migrate.ts';
import { MIGRATIONS } from './migrations/index.ts';

/**
 * 本机归因台账（SQLite）。
 *
 * 台账只存**接口故障的取证与结论**，不存患者可识别明细：
 * 落库的是事件指纹、接口编码、请求流水号、错误码、发生时间、
 * 业务单号候选、证据行定位串与片段、拒判原因、确认人、回执号。
 *
 * 驱动策略：`better-sqlite3` 是声明的运行时依赖（Electron 侧 ABI 需重编译），
 * 但桌面壳未构建时也要能跑通竖切，因此提供 Node 内置 `node:sqlite` 兜底。
 * 两个驱动的 SQL 语义一致（都用位置参数 `?`），对外只暴露一个窄接口。
 *
 * ── 四类对象与双向边（归属索引引擎③ · 任务 8）────────────────────────────
 *
 * 一次接口故障在台账里被拆成四类对象，三条边把它们连起来：
 *
 * ```
 *   事件 event_fp ──(归属边 attributions)──▶ 业务单号 business_key
 *        │                                        │
 *        ├──(证据行 evidence_refs)──▶ 证据行 locator ─┘（反查：按证据行找事件）
 *        │
 *        └──(工单边 ticket_events)──▶ 工单 ticket_id
 * ```
 *
 * - `events` —— 事件对象（一次失败调用 = 一个事件，键是 `event_fp` 幂等键）；
 * - `evidence_refs` —— 证据行对象（原始日志行，键是 `文件名:行号` 定位串）；
 * - `business_keys` —— 业务单号对象（键是业务单号，带单号种类）；
 * - `tickets` + `ticket_events` —— 工单对象与其到事件的边；
 * - `attributions` —— 事件 ↔ 业务单号的**归属边**；
 * - `event_states` —— 事件判定（settled / ambiguous / orphan / reject）与理由。
 *
 * **孤儿事件只计数不建归属边**：判为 orphan / ambiguous / reject 的事件
 * 仍要落事件行与证据行（人得能点回原始日志行才有得判读），
 * 但**不写 `attributions`**、不建业务单号对象 —— 挂错单的代价高于多一条待人工。
 */

/** 两个驱动共用的窄接口。 */
export interface SqliteDriver {
  exec(sql: string): void;
  run(sql: string, params?: readonly unknown[]): void;
  get<T>(sql: string, params?: readonly unknown[]): T | undefined;
  all<T>(sql: string, params?: readonly unknown[]): T[];
  close(): void;
}

/** 落库参数里不允许 undefined / boolean，统一收敛。 */
function coerce(value: unknown): string | number | bigint | null | Uint8Array {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

function coerceAll(params: readonly unknown[] | undefined): (string | number | bigint | null | Uint8Array)[] {
  return (params ?? []).map(coerce);
}

/** better-sqlite3 驱动。 */
async function openBetterSqlite(path: string): Promise<SqliteDriver> {
  const specifier = 'better-sqlite3';
  const mod = (await import(/* @vite-ignore */ specifier)) as unknown as {
    default: new (file: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        run(...params: unknown[]): unknown;
        get(...params: unknown[]): unknown;
        all(...params: unknown[]): unknown[];
      };
      close(): void;
    };
  };
  const db = new mod.default(path);
  return {
    exec: (sql) => db.exec(sql),
    run: (sql, params) => void db.prepare(sql).run(...coerceAll(params)),
    get: <T,>(sql: string, params?: readonly unknown[]) =>
      db.prepare(sql).get(...coerceAll(params)) as T | undefined,
    all: <T,>(sql: string, params?: readonly unknown[]) =>
      db.prepare(sql).all(...coerceAll(params)) as T[],
    close: () => db.close(),
  };
}

/** Node 内置 node:sqlite 驱动。 */
async function openNodeSqlite(path: string): Promise<SqliteDriver> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  return {
    exec: (sql) => db.exec(sql),
    run: (sql, params) => void db.prepare(sql).run(...coerceAll(params)),
    get: <T,>(sql: string, params?: readonly unknown[]) =>
      db.prepare(sql).get(...coerceAll(params)) as T | undefined,
    all: <T,>(sql: string, params?: readonly unknown[]) =>
      db.prepare(sql).all(...coerceAll(params)) as T[],
    close: () => db.close(),
  };
}

/** 实际使用的驱动名，写进运行指标便于排查。 */
export type DriverName = 'better-sqlite3' | 'node:sqlite';

/** 打开台账。优先 better-sqlite3，失败则回退 Node 内置 sqlite。 */
export async function openLedger(path: string): Promise<{ driver: SqliteDriver; driverName: DriverName }> {
  mkdirSync(dirname(path), { recursive: true });
  try {
    return { driver: await openBetterSqlite(path), driverName: 'better-sqlite3' };
  } catch {
    return { driver: await openNodeSqlite(path), driverName: 'node:sqlite' };
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  event_fp      TEXT PRIMARY KEY,
  interface_code TEXT NOT NULL,
  request_serial TEXT,
  error_code     TEXT,
  occurred_at    TEXT NOT NULL,
  business_keys  TEXT NOT NULL DEFAULT '[]',
  orphan_reason  TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS evidence_refs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_fp   TEXT NOT NULL,
  source     TEXT NOT NULL,
  locator    TEXT NOT NULL,
  snippet    TEXT NOT NULL,
  encoding   TEXT NOT NULL,
  UNIQUE (event_fp, locator)
);
CREATE INDEX IF NOT EXISTS idx_evidence_event ON evidence_refs (event_fp);
CREATE INDEX IF NOT EXISTS idx_evidence_locator ON evidence_refs (locator);
CREATE INDEX IF NOT EXISTS idx_events_occurred ON events (occurred_at);

-- ── 四类对象与双向边（归属索引引擎③）────────────────────────────────────
-- 事件判定：孤儿 / 歧义 / 拒判的事件在这里单独计数，且不建归属边。
CREATE TABLE IF NOT EXISTS event_states (
  event_fp    TEXT PRIMARY KEY,
  verdict     TEXT NOT NULL,
  reason_code TEXT,
  reason      TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_states_verdict ON event_states (verdict);

-- 业务单号对象：只有确认归属的单号才进这张表。
CREATE TABLE IF NOT EXISTS business_keys (
  business_key  TEXT PRIMARY KEY,
  key_kind      TEXT NOT NULL DEFAULT 'unknown',
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL
);

-- 归属边：事件 ↔ 业务单号。一张单可被多个事件命中（同一张单在两个接口上各失败一次）。
CREATE TABLE IF NOT EXISTS attributions (
  event_fp      TEXT NOT NULL,
  business_key  TEXT NOT NULL,
  verdict       TEXT NOT NULL,
  attributed_at TEXT NOT NULL,
  PRIMARY KEY (event_fp, business_key)
);
CREATE INDEX IF NOT EXISTS idx_attributions_business ON attributions (business_key);
CREATE INDEX IF NOT EXISTS idx_attributions_event ON attributions (event_fp);

-- 工单对象：一张工单可覆盖多个同因事件（同因聚簇），但一个事件只能挂一张工单。
CREATE TABLE IF NOT EXISTS tickets (
  ticket_id      TEXT PRIMARY KEY,
  interface_code TEXT NOT NULL,
  error_code     TEXT NOT NULL,
  external_ref   TEXT,
  created_at     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ticket_events (
  ticket_id TEXT NOT NULL,
  event_fp  TEXT NOT NULL,
  linked_at TEXT NOT NULL,
  PRIMARY KEY (ticket_id, event_fp)
);
CREATE INDEX IF NOT EXISTS idx_ticket_events_event ON ticket_events (event_fp);

-- ── 一次性认领与有界背压（归属索引引擎④ · 任务 9）────────────────────────
-- 事件认领凭证：一个事件只允许一条认领记录（PRIMARY KEY 即唯一约束）。
-- 写入冲突时**不覆盖**先到者的归属，先到者赢，后来者转「待人工」。
CREATE TABLE IF NOT EXISTS claim_registry (
  event_fp     TEXT PRIMARY KEY,
  claim_key    TEXT NOT NULL,
  business_key TEXT NOT NULL,
  claimed_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_claim_key ON claim_registry (claim_key);

-- 请求归属的唯一所有者：一个 request_serial 只允许一个业务单号认领。
-- 同一请求的另一次失败落到同一张单据上不算冲突（可重复认领同一所有者）。
CREATE TABLE IF NOT EXISTS request_owner (
  claim_key      TEXT PRIMARY KEY,
  business_key   TEXT NOT NULL,
  first_event_fp TEXT NOT NULL,
  claimed_at     TEXT NOT NULL
);

-- 背压溢出后的待处理项：有界队列满了 ⇒ 落盘，绝不静默丢弃。
CREATE TABLE IF NOT EXISTS pending_ingest (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT NOT NULL,
  payload     TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  enqueued_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_source ON pending_ingest (source);

-- ── 歧义消解与人工判读（归属索引引擎⑥）──────────────────────────────────
-- 一个歧义事件的候选集合、打分与证据行；人工判读结果（选定谁、谁判的、何时判）也落这里。
-- 这张表就是 R19「人工判读回写」的审计台账：谁在什么时候把哪条歧义判给了哪张单。
CREATE TABLE IF NOT EXISTS disambiguation_reviews (
  event_fp       TEXT PRIMARY KEY,
  interface_code TEXT NOT NULL,
  occurred_at    TEXT NOT NULL,
  verdict        TEXT NOT NULL,
  report         TEXT NOT NULL DEFAULT '',
  candidates     TEXT NOT NULL DEFAULT '[]',
  resolved_key   TEXT,
  resolved_by    TEXT,
  resolved_at    TEXT,
  resolution     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reviews_verdict ON disambiguation_reviews (verdict);

-- 运行指标：慢源排队时延、峰值水位、背压阻塞次数等。
CREATE TABLE IF NOT EXISTS runtime_metrics (
  metric_key   TEXT NOT NULL,
  source       TEXT NOT NULL,
  metric_value REAL NOT NULL,
  recorded_at  TEXT NOT NULL,
  PRIMARY KEY (metric_key, source)
);

-- ── 增量重算与失效标记（归属索引引擎⑦ · 任务 12）────────────────────────
-- 业务单据状态变更（补写 / 改单 / 退费 / 结算）⇒ 命中该单号的归属边待重算。
-- 这张表是「失效标记」：标记本身不是结论，只是「这条归属边该重算了」的提示。
CREATE TABLE IF NOT EXISTS attribution_stale_marks (
  event_fp         TEXT NOT NULL,
  business_key     TEXT NOT NULL,
  trigger_kind     TEXT NOT NULL,
  previous_status  TEXT,
  current_status   TEXT,
  changed_at       TEXT NOT NULL,
  new_business_key TEXT,
  marked_at        TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'pending',
  resolved_at      TEXT,
  note             TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (event_fp, business_key)
);
CREATE INDEX IF NOT EXISTS idx_stale_state ON attribution_stale_marks (state);

-- 变更审计：**重算后结论与原结论不同**才落一行（前后结论 / 依据行 / 重算时间 / 触发原因）。
-- 结论不变时不写 —— 审计流水是给「结论变过」留证据的，每次重算都塞一条就看不出哪条真变了。
CREATE TABLE IF NOT EXISTS attribution_recomputes (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  event_fp              TEXT NOT NULL,
  business_key          TEXT NOT NULL,
  trigger_kind          TEXT NOT NULL,
  previous_verdict      TEXT NOT NULL,
  new_verdict           TEXT NOT NULL,
  previous_business_key TEXT,
  new_business_key      TEXT,
  previous_reason       TEXT NOT NULL DEFAULT '',
  new_reason            TEXT NOT NULL DEFAULT '',
  basis                 TEXT NOT NULL DEFAULT '[]',
  current_status        TEXT,
  applied               INTEGER NOT NULL DEFAULT 0,
  follow_up_required    INTEGER NOT NULL DEFAULT 0,
  ticket_id             TEXT,
  recomputed_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recompute_event ON attribution_recomputes (event_fp);

-- ── 降级规则对账（归属索引引擎⑨ · 任务 14）──────────────────────────────
-- 模型不可达时，事件退回「规则对账」：按错误码字典把网关侧与 HIS 侧的同一张
-- 业务单据逐字段比一遍，产出差异清单，结论标「待人工判读」。
--
-- state = 'degraded' 的事件**禁止进入提交路径**（降级闸门）；
-- state = 'resolved' 表示人工已判读结案。差异清单存 JSON，可逐条点回字段。
CREATE TABLE IF NOT EXISTS degradations (
  event_fp       TEXT PRIMARY KEY,
  interface_code TEXT NOT NULL,
  business_key   TEXT,
  degrade_reason TEXT NOT NULL,
  matched_code   TEXT NOT NULL DEFAULT '',
  matched_fields TEXT NOT NULL DEFAULT '[]',
  diff_count     INTEGER NOT NULL DEFAULT 0,
  diffs          TEXT NOT NULL DEFAULT '[]',
  conclusion     TEXT NOT NULL DEFAULT '',
  basis          TEXT NOT NULL DEFAULT '[]',
  state          TEXT NOT NULL DEFAULT 'degraded',
  resolved_by    TEXT,
  resolved_at    TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_degradations_state ON degradations (state);
CREATE INDEX IF NOT EXISTS idx_degradations_reason ON degradations (degrade_reason);

-- ── 同因聚簇与簇级派单（归属索引引擎⑩ · 任务 15）─────────────────────────
-- 一个同因簇 = 一次夜间批量失败里的「同一件事」。
-- cluster_fp 是**簇级幂等键**：同一件事在同一段失败期里只有一张工单，
-- 批次变大时簇内容更新，但不产生第二张工单。
CREATE TABLE IF NOT EXISTS failure_clusters (
  cluster_fp            TEXT PRIMARY KEY,
  interface_code        TEXT NOT NULL,
  normalized_error_code TEXT NOT NULL,
  time_bucket           INTEGER NOT NULL,
  bucket_seconds        INTEGER NOT NULL,
  size                  INTEGER NOT NULL DEFAULT 0,
  settled_count         INTEGER NOT NULL DEFAULT 0,
  affected_keys         TEXT NOT NULL DEFAULT '[]',
  sheet                 TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clusters_interface ON failure_clusters (interface_code, time_bucket);

-- 簇级派单台账：幂等键 → 院内工单号。
-- PRIMARY KEY 即幂等约束：同一 cluster_fp 只可能有一条派单记录。
CREATE TABLE IF NOT EXISTS cluster_dispatches (
  cluster_fp   TEXT PRIMARY KEY,
  ticket_id    TEXT NOT NULL,
  confirmed_by TEXT NOT NULL,
  event_fps    TEXT NOT NULL DEFAULT '[]',
  dispatched_at TEXT NOT NULL
);

-- ── 出站写回台账（任务 30）────────────────────────────────────────────────
-- outbound_dispatches = **幂等映射**：幂等键（事件指纹 / 簇指纹）→ 院内工单号。
-- PRIMARY KEY 即幂等约束：同一个键只可能有一张工单，**先到者赢**。
-- 本表保证「本机不重复出站」；跨机器的幂等靠服务端按 event_fp 去重。
CREATE TABLE IF NOT EXISTS outbound_dispatches (
  event_fp      TEXT PRIMARY KEY,
  ticket_id     TEXT NOT NULL,
  confirmed_by  TEXT NOT NULL,
  dispatched_at TEXT NOT NULL,
  receipt_code  TEXT NOT NULL DEFAULT '',
  request_digest TEXT NOT NULL DEFAULT '',
  attempt_count INTEGER NOT NULL DEFAULT 1
);

-- pending_outbound = **待重投队列**：送不出去、结果未知的结论单。
-- 状态未知（超时 / 连不上）时对方可能已经建单，所以这里**绝不自动重试**，
-- 也不许丢：等人重投，重投沿用同一幂等键 ⇒ 服务端去重后拿回同一张工单。
CREATE TABLE IF NOT EXISTS pending_outbound (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_fp   TEXT NOT NULL,
  payload    TEXT NOT NULL,
  reason     TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  attempts   INTEGER NOT NULL DEFAULT 0,
  state      TEXT NOT NULL DEFAULT 'pending',
  ticket_id  TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_outbound_event ON pending_outbound (event_fp);
CREATE INDEX IF NOT EXISTS idx_pending_outbound_state ON pending_outbound (state);

-- ── 影响面结论（归属索引引擎⑧ 的产出 · 任务 16 导出读这张表）────────────
-- 一个事件一条影响面结论（五档判定）。这张表是《接口故障影响面清单》的数据源：
-- 导出行数必须与 events 表对得上（可对账）。
--
-- machine_verdict 存**机器原判**：人工复核可以覆盖 verdict，
-- 但机器原判永远留在这一列，不被覆盖 —— 这是「复核结论可覆盖机器判定
-- 但保留原判定留痕」的落点。
CREATE TABLE IF NOT EXISTS verdicts (
  event_fp        TEXT PRIMARY KEY,
  business_key    TEXT,
  verdict         TEXT NOT NULL,
  machine_verdict TEXT,
  verdict_source  TEXT NOT NULL DEFAULT 'machine',
  confidence      REAL NOT NULL DEFAULT 0,
  delivery_state  TEXT,
  basis           TEXT NOT NULL DEFAULT '[]',
  evidence        TEXT NOT NULL DEFAULT '[]',
  reason          TEXT NOT NULL DEFAULT '',
  failed_step     TEXT NOT NULL DEFAULT '',
  suggested_action TEXT NOT NULL DEFAULT '',
  owner_role      TEXT,
  due_at          TEXT,
  resend_allowed  INTEGER NOT NULL DEFAULT 0,
  resend_token    TEXT,
  classified_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verdicts_verdict ON verdicts (verdict);

-- ── 人工复核回写（任务 16）───────────────────────────────────────────────
-- 值班工程师对机器判定不认同时，在这里写下「谁、何时、改成什么、为什么」。
-- 这张表只增不改（每次复核一行），机器原判定与复核判定都留着。
CREATE TABLE IF NOT EXISTS manual_reviews (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  event_fp         TEXT NOT NULL,
  business_key     TEXT,
  machine_verdict  TEXT NOT NULL,
  reviewed_verdict TEXT NOT NULL,
  review_comment   TEXT NOT NULL DEFAULT '',
  reviewed_by      TEXT NOT NULL,
  reviewed_at      TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_manual_reviews_event ON manual_reviews (event_fp);

-- ── 未知错误码归类候选（任务 22）────────────────────────────────────────
-- 字典外的错误码，模型给出的是**建议**，不是事实。未经人工确认的候选
-- 只以 status='suggested' 留在本表里，**不参与任何判定**。
--
-- 人工确认后 status 变成 'confirmed'，并记下确认人与确认时间。
--
-- **这张表不改写 ERROR_CODE_SEMANTIC_MAP**：那张表参与事件指纹材料计算
-- （N6 语义折叠），往里加码会让历史事件的指纹对不上。
-- 沉淀只影响「后续的归类建议」，不影响归因判定。
CREATE TABLE IF NOT EXISTS error_code_candidates (
  code            TEXT PRIMARY KEY,
  raw_code        TEXT NOT NULL DEFAULT '',
  interface_code  TEXT NOT NULL DEFAULT '',
  scope           TEXT NOT NULL DEFAULT '',
  category        TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'suggested',
  confidence      REAL NOT NULL DEFAULT 0,
  reason          TEXT NOT NULL DEFAULT '',
  similar_samples TEXT NOT NULL DEFAULT '[]',
  evidence_refs   TEXT NOT NULL DEFAULT '[]',
  source          TEXT NOT NULL DEFAULT 'zero_shot',
  confirmed_by    TEXT,
  confirmed_at    TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_error_candidates_status ON error_code_candidates (status);

-- ── 业务状态机与迁移留痕（写回与闭环③ · 任务 32）──────────────────────
-- workflow_states = 事件**当前**处在流程的哪一步（五态：待复核 / 已确认 /
-- 已派单 / 厂商反馈 / 已关闭）。一个事件一行，UPSERT。
--
-- workflow_transitions = **迁移流水**，只增不改：谁（actor）在何时
-- （transitioned_at）把哪个事件（event_fp）从哪态迁到哪态、依据（basis）是什么、
-- 迁移时的生效判定快照（verdict）是什么。
--
-- verdict 这一列是「结论被推翻时能退回去」的根据：快照与当前判定不一致时，
-- 状态机才知道已确认的那份结论已经作废了。
CREATE TABLE IF NOT EXISTS workflow_states (
  event_fp   TEXT PRIMARY KEY,
  state      TEXT NOT NULL,
  actor      TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_states_state ON workflow_states (state);

CREATE TABLE IF NOT EXISTS workflow_transitions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  event_fp        TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'transition',
  from_state      TEXT NOT NULL,
  to_state        TEXT NOT NULL,
  driver          TEXT NOT NULL,
  actor           TEXT NOT NULL,
  basis           TEXT NOT NULL DEFAULT '',
  note            TEXT NOT NULL DEFAULT '',
  verdict         TEXT NOT NULL DEFAULT '',
  transitioned_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_transitions_event ON workflow_transitions (event_fp);
`;

/** 事件判定行。 */
export interface EventStateRow {
  event_fp: string;
  verdict: RouteVerdict;
  reason_code: string | null;
  reason: string;
  updated_at: string;
}

/** 归属边行。 */
export interface AttributionRow {
  event_fp: string;
  business_key: string;
  verdict: RouteVerdict;
  attributed_at: string;
}

/** 工单对象行。 */
export interface TicketRow {
  ticket_id: string;
  interface_code: string;
  error_code: string;
  external_ref: string | null;
  created_at: string;
}

/** 工单 ↔ 事件边行。 */
export interface TicketLinkRow {
  ticket_id: string;
  event_fp: string;
  linked_at: string;
}

/** 业务单号对象行。 */
export interface BusinessKeyRow {
  business_key: string;
  key_kind: string;
  first_seen_at: string;
  last_seen_at: string;
}

/** 事件认领凭证行。 */
export interface ClaimRow {
  event_fp: string;
  claim_key: string;
  business_key: string;
  claimed_at: string;
}

/** 请求归属所有者行：一个 request_serial 的唯一业务单号。 */
export interface RequestOwnerRow {
  claim_key: string;
  business_key: string;
  first_event_fp: string;
  claimed_at: string;
}

/** 待处理项行（背压溢出落盘）。 */
export interface PendingIngestRow {
  id: number;
  source: string;
  payload: string;
  reason_code: string;
  enqueued_at: string;
}

/** 运行指标行。 */
export interface RuntimeMetricRow {
  metric_key: string;
  source: string;
  metric_value: number;
  recorded_at: string;
}

/**
 * 歧义消解复核行（归属索引引擎⑥）。
 *
 * `candidates` 存候选集合的 JSON（业务单号 / 得分 / 证据定位串 / 逐条理由），
 * `resolved_*` 存人工判读结果 —— **选定谁、谁判的、什么时候判的**。
 */
export interface DisambiguationReviewRow {
  event_fp: string;
  interface_code: string;
  occurred_at: string;
  verdict: string;
  report: string;
  /** 候选集合 JSON。 */
  candidates: string;
  /** 人工选定（或确定性收敛）的业务单号。 */
  resolved_key: string | null;
  /** 判读人（人工）或判读方式（收敛）。 */
  resolved_by: string | null;
  /** 判读时间。 */
  resolved_at: string | null;
  /** 判读方式：`manual` = 人工选定；`converged` = 确定性收敛。 */
  resolution: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 失效标记行（归属索引引擎⑦）。
 *
 * 一条归属边（事件 ↔ 业务单号）在业务单据状态变更后进入这张表，
 * 等着重算。`state` 走 `pending → resolved`（结论已重算）或
 * `pending → pending_followup`（已派单工单不被自动改写，留痕待人工跟单）。
 */
export interface StaleMarkRow {
  event_fp: string;
  business_key: string;
  /** 触发类别：`supplement` / `amend` / `refund` / `settle` / `other`。 */
  trigger_kind: string;
  previous_status: string | null;
  current_status: string | null;
  /** HIS 侧状态变更时刻。 */
  changed_at: string;
  /** 补写 / 改单后的新单号（单号转移场景）。 */
  new_business_key: string | null;
  marked_at: string;
  state: string;
  resolved_at: string | null;
  /** 中文说明：为什么被标脏、重算后结论是什么。 */
  note: string;
}

/**
 * 变更审计行（归属索引引擎⑦）。
 *
 * **只在重算后结论与原结论不同**时落一行：前后判定、前后归属单号、
 * 依据行（证据定位串 JSON 数组）、重算时间、触发原因。
 */
export interface RecomputeAuditRow {
  event_fp: string;
  business_key: string;
  trigger_kind: string;
  previous_verdict: string;
  new_verdict: string;
  previous_business_key: string | null;
  new_business_key: string | null;
  previous_reason: string;
  new_reason: string;
  /** 依据行 JSON 数组（`文件名:行号` / `视图名:业务单号`）。 */
  basis: string;
  current_status: string | null;
  /** 新结论是否已自动应用（已派单的事件恒为 0）。 */
  applied: number;
  /** 是否需要人工跟单。 */
  follow_up_required: number;
  ticket_id: string | null;
  recomputed_at: string;
}

/**
 * 降级行（归属索引引擎⑨）。
 *
 * 模型不可达时事件退回「规则对账」，这张表记下：
 * **为什么降级**（`degrade_reason`）、**按哪个错误码口径比**（`matched_code`
 * 与 `matched_fields`）、**比出了什么差异**（`diffs` JSON，逐条可点回字段）、
 * 以及**降级态**（`state`）。`state = 'degraded'` 的事件禁止进入提交路径。
 */
export interface DegradationRow {
  event_fp: string;
  interface_code: string;
  business_key: string | null;
  degrade_reason: string;
  matched_code: string;
  /** 参与对账的字段名 JSON 数组。 */
  matched_fields: string;
  /** 真差异条数。 */
  diff_count: number;
  /** 差异清单 JSON 数组。 */
  diffs: string;
  /** 降级结论正文。 */
  conclusion: string;
  /** 依据行 JSON 数组。 */
  basis: string;
  /** `degraded` / `resolved`。 */
  state: string;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 同因簇行（归属索引引擎⑩）。
 *
 * 一个簇 = 一次夜间批量失败里的「同一件事」：接口编码 + 归一化错误码 + 时间窗分桶。
 * `cluster_fp` 是**簇级幂等键**，与成员数量无关 —— 同一件事只有一张工单。
 * `sheet` 存簇级结论单 JSON（逐笔业务单号与逐条证据锚点）。
 */
export interface FailureClusterRow {
  cluster_fp: string;
  interface_code: string;
  normalized_error_code: string;
  time_bucket: number;
  bucket_seconds: number;
  size: number;
  settled_count: number;
  /** 受影响业务单号 JSON 数组。 */
  affected_keys: string;
  /** 簇级结论单 JSON。 */
  sheet: string;
  created_at: string;
  updated_at: string;
}

/** 簇级派单行：幂等键 → 院内工单号。 */
export interface ClusterDispatchRow {
  cluster_fp: string;
  ticket_id: string;
  confirmed_by: string;
  /** 本次派单覆盖的事件指纹 JSON 数组。 */
  event_fps: string;
  dispatched_at: string;
}

/**
 * 影响面结论行（任务 16）。
 *
 * `verdict` 是**当前生效**的判定；`machine_verdict` 是机器原判。
 * 人工复核覆盖判定后，`verdict` 变而 `machine_verdict` 不变 ——
 * 「复核结论可覆盖机器判定，但保留原判定留痕」就落在这两列上。
 */
export interface VerdictRow {
  event_fp: string;
  business_key: string | null;
  /** 当前生效判定（五档：settled / queued / needs_resend / orphan / reject）。 */
  verdict: string;
  /** 机器原判（人工复核后仍留着）。 */
  machine_verdict: string | null;
  /** 判定来源：`machine` = 机器判定；`manual` = 已被人工复核覆盖。 */
  verdict_source: string;
  confidence: number;
  delivery_state: string | null;
  /** 依据 JSON 数组。 */
  basis: string;
  /** 证据行 JSON 数组。 */
  evidence: string;
  reason: string;
  failed_step: string;
  suggested_action: string;
  owner_role: string | null;
  due_at: string | null;
  resend_allowed: number;
  resend_token: string | null;
  classified_at: string;
}

/**
 * 人工复核回写行（任务 16）。
 *
 * 只增不改：每次复核一行，机器原判与复核判定都留着，便于事后追责与复盘。
 */
export interface ManualReviewRow {
  id: number;
  event_fp: string;
  business_key: string | null;
  /** 复核前的机器判定。 */
  machine_verdict: string;
  /** 复核后的判定。 */
  reviewed_verdict: string;
  /** 复核意见（为什么改）。 */
  review_comment: string;
  /** 复核人。 */
  reviewed_by: string;
  /** 复核时间（ISO8601）。 */
  reviewed_at: string;
  created_at: string;
}

/** 事件列表行（批量导出用，避免逐条反查）。 */
export interface EventListRow {
  event_fp: string;
  interface_code: string;
  request_serial: string | null;
  error_code: string | null;
  occurred_at: string;
  business_keys: string;
  orphan_reason: string | null;
}

/**
 * 未知错误码归类候选行（任务 22）。
 *
 * `status = 'suggested'` 是**建议**（模型给的，未经确认）；
 * `status = 'confirmed'` 是**人工确认过的归类**（带确认人与确认时间）。
 */
export interface ErrorCodeCandidateRow {
  /** 统一口径后的错误码（主键）。 */
  code: string;
  /** 原始错误码（确认时人填的可能是原始码）。 */
  raw_code: string;
  /** 接口编码。 */
  interface_code: string;
  /** 语义范围。 */
  scope: string;
  /** 归到的类别码。 */
  category: string;
  /** `suggested` / `confirmed`。 */
  status: string;
  /** 置信度（0–1）。 */
  confidence: number;
  /** 中文说明。 */
  reason: string;
  /** 相似样本清单（JSON）。 */
  similar_samples: string;
  /** 模型引用的样本编号（JSON）。 */
  evidence_refs: string;
  /** 来源（`zero_shot` / 人工补录）。 */
  source: string;
  /** 确认人。 */
  confirmed_by: string | null;
  /** 确认时间。 */
  confirmed_at: string | null;
  created_at: string;
  updated_at: string;
}

/** 证据行列表行（批量导出用）。 */
export interface EvidenceListRow {
  event_fp: string;
  source: string;
  locator: string;
  snippet: string;
  encoding: string;
}

/**
 * 掩码审计行（任务 34）。
 *
 * **只有类别与条数，没有原值。** `count` 是这一批里被掩掉的条数，
 * `label` 是类别的中文名，`source` 说明掩在哪个字段上。
 */
export interface MaskAuditRow {
  id: number;
  /** 事件指纹（空串 = 不挂具体事件）。 */
  event_fp: string;
  /** 字段来源（如 `evidence_refs.snippet`）。 */
  source: string;
  /** 类别码（`id_card` / `phone` / …）。 */
  category: string;
  /** 类别中文名。 */
  label: string;
  /** 被掩掉的条数。 */
  count: number;
  /** 掩码时刻（ISO8601）。 */
  masked_at: string;
}

/**
 * 工作流状态行（任务 32）。
 *
 * 记的是事件**当前**处在流程的哪一步；历史在 `workflow_transitions` 里。
 */
export interface WorkflowStateRow {
  event_fp: string;
  state: string;
  /** 最近一次改状态的人。 */
  actor: string;
  updated_at: string;
}

/**
 * 迁移留痕行（任务 32）。
 *
 * 只增不改：谁、何时、从哪态到哪态、依据、迁移时的生效判定快照。
 */
export interface WorkflowTransitionRow {
  id: number;
  event_fp: string;
  /** `transition` 真实迁移 / `followup` 只留痕不改状态。 */
  kind: string;
  from_state: string;
  to_state: string;
  /** `product` 产品侧 / `itsm` ITSM 侧事件驱动。 */
  driver: string;
  actor: string;
  basis: string;
  note: string;
  /** 迁移时的生效判定快照。 */
  verdict: string;
  transitioned_at: string;
}

/** 人工确认记录（谁在什么时候逐条勾了哪些笔、排除哪些笔）。 */
export interface ConfirmationRow {
  id: number;
  event_fp: string;
  confirmed_by: string;
  confirmed_at: string;
  permit_fingerprint: string;
  /** 勾中的业务单号。 */
  selected_keys: string[];
  /** 被排除（误报）的业务单号。 */
  excluded_keys: string[];
  scope_count: number;
  decision: string;
  note: string;
  created_at: string;
}

/** 提交流水记录（每一次出站提交一行）。 */
export interface SubmissionRow {
  id: number;
  event_fp: string;
  attempt: number;
  confirmed_by: string;
  ticket_id: string | null;
  receipt_code: string | null;
  request_digest: string;
  endpoint: string;
  /** `ok` 送达 / `pending` 结果未知待重投 / `failed` 明确失败。 */
  status: string;
  error_code: string;
  submitted_at: string;
  created_at: string;
}

/** 解析确认记录里的 JSON 数组字段。 */
function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === 'string');
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    // 存的不是 JSON 数组 ⇒ 当空数组处理。
  }
  return [];
}

/**
 * 解析可能存着 JSON 的列；**解不开时返回 `undefined`**，由调用方决定怎么办
 * （当自由文本处理，而不是把明文原样放回去）。
 *
 * @param raw 原始文本
 */
function safeParseJson(raw: string): unknown {
  if (raw.trim() === '') return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** 数据库行 ⇒ 人工确认记录。 */
function toConfirmationRow(row: Record<string, unknown>): ConfirmationRow {
  return {
    id: Number(row.id),
    event_fp: String(row.event_fp),
    confirmed_by: String(row.confirmed_by ?? ''),
    confirmed_at: String(row.confirmed_at),
    permit_fingerprint: String(row.permit_fingerprint ?? ''),
    selected_keys: parseStringArray(row.selected_keys),
    excluded_keys: parseStringArray(row.excluded_keys),
    scope_count: Number(row.scope_count ?? 0),
    decision: String(row.decision ?? ''),
    note: String(row.note ?? ''),
    created_at: String(row.created_at),
  };
}

/** 数据库行 ⇒ 提交流水记录。 */
function toSubmissionRow(row: Record<string, unknown>): SubmissionRow {
  return {
    id: Number(row.id),
    event_fp: String(row.event_fp),
    attempt: Number(row.attempt ?? 1),
    confirmed_by: String(row.confirmed_by ?? ''),
    ticket_id: row.ticket_id === null || row.ticket_id === undefined ? null : String(row.ticket_id),
    receipt_code:
      row.receipt_code === null || row.receipt_code === undefined ? null : String(row.receipt_code),
    request_digest: String(row.request_digest ?? ''),
    endpoint: String(row.endpoint ?? ''),
    status: String(row.status ?? ''),
    error_code: String(row.error_code ?? ''),
    submitted_at: String(row.submitted_at),
    created_at: String(row.created_at),
  };
}

/** 模型调用元数据行（计量与版本，不含患者可识别内容）。 */
export interface ModelCallRow {
  id: number;
  event_fp: string;
  model: string;
  base_url_host: string;
  base_url_path: string;
  item_count: number;
  duration_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  degraded: number;
  degrade_reason: string | null;
  fatal: number;
  prompt_version: string;
  retry_count: number;
  rejected_count: number;
  http_status: number | null;
  called_at: string;
  created_at: string;
}

/**
 * 判断一个异常是不是**唯一约束冲突**。
 *
 * 两个驱动的报错形状不同：
 * - `better-sqlite3`：`SqliteError`，`code = 'SQLITE_CONSTRAINT_UNIQUE' | 'SQLITE_CONSTRAINT_PRIMARYKEY'`；
 * - `node:sqlite`：`code = 'ERR_SQLITE_ERROR'`，`message` 里带 `UNIQUE constraint failed`。
 *
 * 只认「唯一约束 / 主键冲突」这一类；`NOT NULL constraint failed` 属于别的错，
 * 必须照常抛出去，不能被当成「冲突」吞掉。
 */
function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

/** 台账门面。 */
export class Ledger {
  readonly driverName: DriverName;
  private readonly driver: SqliteDriver;

  constructor(driver: SqliteDriver, driverName: DriverName) {
    this.driver = driver;
    this.driverName = driverName;
    // 基线表结构（版本 1）先建，随后按版本号补齐后续迁移（任务 33）。
    this.driver.exec(SCHEMA);
    applyMigrations(this.driver, MIGRATIONS);
    // WAL：提交过的事务在进程被杀后仍然可恢复（崩溃恢复靠它，见 `src/ledger/recovery.ts`）。
    try {
      this.driver.exec('PRAGMA journal_mode = WAL');
      this.driver.exec('PRAGMA synchronous = FULL');
      this.driver.exec('PRAGMA foreign_keys = ON');
    } catch {
      // 某些文件系统不支持 WAL：退回默认日志模式不影响正确性，只是不带崩溃恢复保证。
    }
  }

  /** 审计流水门面（业务层只认这个，不直接拼 SQL）。 */
  audit(): AuditTrail {
    return new AuditTrail(this.driver);
  }

  /** 列审计流水。 */
  listAuditEntries(filter: {
    event_fp?: string | undefined;
    action?: AuditAction | undefined;
    from?: string | undefined;
    to?: string | undefined;
    limit?: number | undefined;
  } = {}): AuditEntry[] {
    return this.audit().list(filter);
  }

  /** 数审计流水条数。 */
  countAuditEntries(action?: AuditAction): number {
    return this.audit().count(action);
  }

  /** 迁移版本台账（这个库现在到哪一版了）。 */
  listMigrations(): MigrationRecord[] {
    return listAppliedMigrations(this.driver);
  }

  /** 迁移状态（当前版本 vs 清单最高版本）。 */
  migrationStatus(): { version: number; latest: number; up_to_date: boolean; records: MigrationRecord[] } {
    const latest = MIGRATIONS.reduce((max, migration) => Math.max(max, migration.version), 0);
    return migrationStatus(this.driver, latest);
  }

  /** 台账完整性检查（`PRAGMA integrity_check`；`ok` 表示没坏）。 */
  integrityCheck(): string {
    try {
      const rows = this.driver.all<{ integrity_check: string }>('PRAGMA integrity_check');
      return rows[0]?.integrity_check ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /**
   * 事务边界：一次归属的整条边链要么**全写成功**，要么**全不写**。
   *
   * 半截归属边比没有归属边更糟 —— 界面上会显示「这张单受影响了」，
   * 而底下的证据其实只写了一半。因此边链写入全程包在一个事务里：
   * 任何一步抛错 ⇒ 整条回滚 ⇒ 台账回到写入前的状态。
   */
  transaction<T>(fn: () => T): T {
    this.driver.exec('BEGIN IMMEDIATE');
    let result: T;
    try {
      result = fn();
    } catch (error) {
      try {
        this.driver.exec('ROLLBACK');
      } catch {
        // 回滚本身失败时保留原始错误：原始错误才是根因，回滚失败只说明台账可能已脏。
      }
      throw error;
    }
    this.driver.exec('COMMIT');
    return result;
  }

  /**
   * 写入事件（UPSERT）。同一 `event_fp` 重复写入是幂等的。
   */
  writeEvent(event: FailureEvent, nowIso: string): void {
    this.driver.run(
      `INSERT INTO events
         (event_fp, interface_code, request_serial, error_code, occurred_at, business_keys, orphan_reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(event_fp) DO UPDATE SET
         interface_code = excluded.interface_code,
         request_serial = excluded.request_serial,
         error_code     = excluded.error_code,
         occurred_at    = excluded.occurred_at,
         business_keys  = excluded.business_keys,
         orphan_reason  = excluded.orphan_reason,
         updated_at     = excluded.updated_at`,
      [
        event.event_fp,
        event.interface_code,
        event.request_serial ?? null,
        event.error_code ?? null,
        event.occurred_at,
        JSON.stringify(event.business_keys),
        event.orphan_reason ?? null,
        nowIso,
        nowIso,
      ],
    );
  }

  /**
   * 写入证据行（`INSERT OR IGNORE`：同一事件同一行只留一份）。
   *
   * ── 落库前掩码（任务 34）──────────────────────────────────────────────
   *
   * `snippet` 是原始日志行，里面可能带着患者姓名 / 住院号 / 证件号 / 手机号。
   * 台账是要**直接给人看**的（值班工程师打开 SQLite 就能读证据行），
   * 所以掩码必须发生在**写进 SQLite 之前**，而不是等到导出时才做 ——
   * 否则本机库里长期躺着明文。
   *
   * `locator`（`文件名:行号`）**一个字都不动**：它是回查锚点，
   * 掩码后仍要能点回原始日志的同一行。
   *
   * @param event_fp 事件指纹
   * @param refs 证据行
   * @param nowIso 掩码审计的落库时刻（缺省取当前时间）
   */
  writeEvidenceRefs(event_fp: string, refs: readonly EvidenceRef[], nowIso?: string): void {
    const maskedAt = nowIso ?? new Date().toISOString();
    for (const ref of refs) {
      const masked = maskText(ref.snippet);
      if (masked.hits.length > 0) {
        this.writeMaskAuditHits(event_fp, 'evidence_refs.snippet', masked.hits, maskedAt);
      }
      this.driver.run(
        `INSERT OR IGNORE INTO evidence_refs (event_fp, source, locator, snippet, encoding)
         VALUES (?, ?, ?, ?, ?)`,
        [event_fp, ref.source, ref.locator, masked.text, ref.encoding],
      );
    }
  }

  // ── 掩码审计（任务 34）──────────────────────────────────────────────────

  /**
   * 写一条掩码审计（**只记类别与条数，不记原值**）。
   *
   * 这张表没有原值可写：结构上就不可能把患者明细抄进审计 ——
   * 审计表自己变成泄露点是最讽刺的事。
   *
   * @param row 审计行
   */
  writeMaskAudit(row: {
    event_fp: string;
    source: string;
    category: string;
    label: string;
    count: number;
    masked_at: string;
  }): void {
    this.driver.run(
      `INSERT INTO mask_audits (event_fp, source, category, label, count, masked_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        row.event_fp,
        row.source,
        row.category,
        row.label,
        row.count,
        row.masked_at,
      ],
    );
  }

  /**
   * 把一批掩码命中写成审计行（**每个类别一行**）。
   *
   * @param event_fp 事件指纹（空串表示不挂具体事件，如导出物整体掩码）
   * @param source 掩在哪个字段上
   * @param hits 命中列表
   * @param maskedAt 掩码时刻（ISO8601）
   */
  writeMaskAuditHits(
    event_fp: string,
    source: string,
    hits: readonly MaskHit[],
    maskedAt: string,
  ): void {
    for (const hit of hits) {
      this.writeMaskAudit({
        event_fp: event_fp,
        source,
        category: hit.category,
        label: hit.label,
        count: hit.count,
        masked_at: maskedAt,
      });
    }
  }

  /**
   * 掩码一段自由文本后写库（**落库前生效的统一入口**）。
   *
   * 掩完就把审计写掉 —— 记不上账的掩码等于没发生过。
   *
   * @param event_fp 事件指纹
   * @param source 字段来源（如 `verdicts.reason`）
   * @param text 原文
   * @param nowIso 落库时刻（ISO8601）
   * @returns 掩码后的文本
   */
  maskTextField(event_fp: string, source: string, text: string, nowIso: string): string {
    const masked = maskText(text);
    if (masked.hits.length > 0) {
      this.writeMaskAuditHits(event_fp, source, masked.hits, nowIso);
    }
    return masked.text;
  }

  /** 掩码审计列表（可按事件 / 字段来源 / 类别过滤）。 */
  listMaskAudits(
    filter: { event_fp?: string | undefined; source?: string | undefined; category?: string | undefined } = {},
  ): MaskAuditRow[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.event_fp !== undefined && filter.event_fp !== '') {
      clauses.push('event_fp = ?');
      params.push(filter.event_fp);
    }
    if (filter.source !== undefined && filter.source !== '') {
      clauses.push('source = ?');
      params.push(filter.source);
    }
    if (filter.category !== undefined && filter.category !== '') {
      clauses.push('category = ?');
      params.push(filter.category);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.driver.all<Record<string, unknown>>(
      `SELECT * FROM mask_audits ${where} ORDER BY masked_at, id`,
      params,
    );
    return rows.map((row) => row as unknown as MaskAuditRow);
  }

  /** 掩码审计条数。 */
  countMaskAudits(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM mask_audits')?.n ?? 0;
  }

  /**
   * 掩码审计按类别汇总（类别 → 条数与标签）。
   *
   * 这是「这台机器上掩过多少患者明细」的机检口径：
   * 数字只增不减（审计只增不改），复盘时能看出趋势。
   */
  maskAuditTotals(): Record<string, { label: string; count: number }> {
    const rows = this.driver.all<{ category: string; label: string; n: number }>(
      'SELECT category, label, SUM(count) AS n FROM mask_audits GROUP BY category, label ORDER BY category',
    );
    const totals: Record<string, { label: string; count: number }> = {};
    for (const row of rows) {
      totals[String(row.category)] = { label: String(row.label), count: Number(row.n) };
    }
    return totals;
  }

  /**
   * 写入事件判定（settled / ambiguous / orphan / reject + 理由）。
   */
  writeEventState(
    event_fp: string,
    verdict: RouteVerdict,
    reason: string,
    reason_code: string | undefined,
    nowIso: string,
  ): void {
    // 审计流水只记**变化**：判定没变就不记（重复跑一遍不该把流水冲垮）。
    const previous = this.driver.get<{ verdict: string; reason: string }>(
      'SELECT verdict, reason FROM event_states WHERE event_fp = ?',
      [event_fp],
    );
    this.driver.run(
      `INSERT INTO event_states (event_fp, verdict, reason_code, reason, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(event_fp) DO UPDATE SET
         verdict     = excluded.verdict,
         reason_code = excluded.reason_code,
         reason      = excluded.reason,
         updated_at  = excluded.updated_at`,
      [event_fp, verdict, reason_code ?? null, reason, nowIso],
    );
    if (previous === undefined || previous.verdict !== verdict || previous.reason !== reason) {
      this.audit().record({
        event_fp,
        action: AUDIT_ACTIONS.ROUTING,
        actor: 'machine',
        occurred_at: nowIso,
        target: verdict,
        before_value: previous === undefined ? undefined : { verdict: previous.verdict, reason: previous.reason },
        after_value: { verdict, reason, reason_code: reason_code ?? null },
        summary:
          previous === undefined
            ? `路由判定写入：${verdict}${reason_code ? `（${reason_code}）` : ''}`
            : `路由判定变更：${previous.verdict} → ${verdict}`,
      });
    }
  }

  /**
   * 写入业务单号对象（UPSERT）。
   */
  writeBusinessKey(business_key: string, key_kind: string, nowIso: string): void {
    this.driver.run(
      `INSERT INTO business_keys (business_key, key_kind, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(business_key) DO UPDATE SET
         key_kind     = excluded.key_kind,
         last_seen_at = excluded.last_seen_at`,
      [business_key, key_kind, nowIso, nowIso],
    );
  }

  /**
   * 写入归属边（事件 ↔ 业务单号）。
   *
   * 顺带写一条**归因**审计流水（谁在什么时候把哪个事件挂到了哪张单上）。
   * 边链写入整体在一个事务里（`transaction()`），审计流水与边同生共死 ——
   * 不会出现「边写了一半、账没记」或「账记了、边没写」。
   */
  writeAttribution(
    event_fp: string,
    business_key: string,
    verdict: RouteVerdict,
    nowIso: string,
  ): void {
    const previous = this.driver.get<{ verdict: string }>(
      'SELECT verdict FROM attributions WHERE event_fp = ? AND business_key = ?',
      [event_fp, business_key],
    );
    this.driver.run(
      `INSERT INTO attributions (event_fp, business_key, verdict, attributed_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(event_fp, business_key) DO UPDATE SET
         verdict       = excluded.verdict,
         attributed_at = excluded.attributed_at`,
      [event_fp, business_key, verdict, nowIso],
    );
    this.audit().recordAttribution({
      event_fp,
      actor: 'machine',
      business_key,
      before: previous === undefined ? undefined : { verdict: previous.verdict },
      after: { business_key, verdict },
      occurred_at: nowIso,
    });
  }

  /**
   * 把工单挂到事件上。
   *
   * 规则三条：
   *
   * 1. **幂等**：同一张工单重复挂到同一事件 ⇒ 无副作用；
   * 2. **一事件一工单**：事件已挂别的工单 ⇒ 抛错，不改绑；
   * 3. **同因聚簇**：一张工单只覆盖同一接口编码 + 同一归一化错误码的事件，
   *    跨接口挂 ⇒ 抛错（一张工单混进另一类故障会把值班工程师带偏）。
   *
   * @param ticket 工单对象
   * @param event_fp 事件指纹
   * @param nowIso 落库时间
   */
  linkTicket(
    ticket: { ticket_id: string; interface_code: string; error_code: string; external_ref?: string | undefined },
    event_fp: string,
    nowIso: string,
  ): void {
    const bound = this.driver.get<{ ticket_id: string }>(
      'SELECT ticket_id FROM ticket_events WHERE event_fp = ?',
      [event_fp],
    );
    if (bound) {
      if (bound.ticket_id === ticket.ticket_id) return;
      throw new Error(`事件 ${event_fp} 已绑定工单 ${bound.ticket_id}，不能再改绑到 ${ticket.ticket_id}`);
    }

    const existing = this.driver.get<{ interface_code: string; error_code: string }>(
      'SELECT interface_code, error_code FROM tickets WHERE ticket_id = ?',
      [ticket.ticket_id],
    );
    if (existing) {
      if (existing.interface_code !== ticket.interface_code || existing.error_code !== ticket.error_code) {
        throw new Error(
          `工单 ${ticket.ticket_id} 只覆盖 ${existing.interface_code} / ${existing.error_code} 同因事件，` +
            `不能挂到 ${ticket.interface_code} / ${ticket.error_code} 的事件上`,
        );
      }
    } else {
      this.driver.run(
        `INSERT INTO tickets (ticket_id, interface_code, error_code, external_ref, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [ticket.ticket_id, ticket.interface_code, ticket.error_code, ticket.external_ref ?? null, nowIso],
      );
    }

    this.driver.run(
      `INSERT INTO ticket_events (ticket_id, event_fp, linked_at) VALUES (?, ?, ?)`,
      [ticket.ticket_id, event_fp, nowIso],
    );
  }

  /**
   * 写入事件与其证据行。同一 `event_fp` 重复写入是幂等的（UPSERT + INSERT OR IGNORE）。
   */
  saveEvents(events: readonly FailureEvent[], nowIso: string): void {
    for (const event of events) {
      this.writeEvent(event, nowIso);
      this.writeEvidenceRefs(event.event_fp, event.evidence_refs, nowIso);
    }
  }

  /** 事件条数。 */
  countEvents(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM events')?.n ?? 0;
  }

  /** 证据行条数。 */
  countEvidenceRefs(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM evidence_refs')?.n ?? 0;
  }

  /** 归属边条数。 */
  countAttributions(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM attributions')?.n ?? 0;
  }

  /** 业务单号对象条数。 */
  countBusinessKeys(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM business_keys')?.n ?? 0;
  }

  /** 工单对象条数。 */
  countTickets(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM tickets')?.n ?? 0;
  }

  /**
   * 孤儿事件条数：**判为 orphan 且没有归属边**的事件。
   *
   * 这条 SQL 就是「孤儿事件只计数不建归属边」这条规则的机检口径 ——
   * 一旦有人给孤儿事件写了归属边，这个数就会掉下来。
   */
  countOrphanEvents(): number {
    return (
      this.driver.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM event_states s
          WHERE s.verdict = 'orphan'
            AND NOT EXISTS (SELECT 1 FROM attributions a WHERE a.event_fp = s.event_fp)`,
      )?.n ?? 0
    );
  }

  /** 按判定分桶计数。 */
  countByVerdict(): Record<string, number> {
    const rows = this.driver.all<{ verdict: string; n: number }>(
      'SELECT verdict, COUNT(*) AS n FROM event_states GROUP BY verdict',
    );
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.verdict] = row.n;
    return counts;
  }

  /** 按事件指纹反查一条事件。 */
  getEvent(event_fp: string): FailureEvent | undefined {
    const row = this.driver.get<{
      event_fp: string;
      interface_code: string;
      request_serial: string | null;
      error_code: string | null;
      occurred_at: string;
      business_keys: string;
      orphan_reason: string | null;
    }>('SELECT * FROM events WHERE event_fp = ?', [event_fp]);
    if (!row) return undefined;
    const refs = this.driver.all<{
      source: string;
      locator: string;
      snippet: string;
      encoding: string;
    }>('SELECT source, locator, snippet, encoding FROM evidence_refs WHERE event_fp = ? ORDER BY id', [event_fp]);
    return {
      event_fp: row.event_fp,
      interface_code: row.interface_code,
      request_serial: row.request_serial ?? undefined,
      error_code: row.error_code ?? undefined,
      occurred_at: row.occurred_at,
      business_keys: JSON.parse(row.business_keys) as string[],
      orphan_reason: row.orphan_reason ?? undefined,
      evidence_refs: refs.map((r) => ({
        source: r.source as FailureEvent['evidence_refs'][number]['source'],
        locator: r.locator,
        snippet: r.snippet,
        encoding: r.encoding as FailureEvent['evidence_refs'][number]['encoding'],
      })),
    };
  }

  /** 按事件指纹反查判定。 */
  getEventState(event_fp: string): EventStateRow | undefined {
    const row = this.driver.get<{
      event_fp: string;
      verdict: string;
      reason_code: string | null;
      reason: string;
      updated_at: string;
    }>('SELECT * FROM event_states WHERE event_fp = ?', [event_fp]);
    if (!row) return undefined;
    return {
      event_fp: row.event_fp,
      verdict: row.verdict as RouteVerdict,
      reason_code: row.reason_code,
      reason: row.reason,
      updated_at: row.updated_at,
    };
  }

  /** 反查路径①：按业务单号取它的归属边。 */
  listAttributionsByBusinessKey(business_key: string): AttributionRow[] {
    return this.driver
      .all<{
        event_fp: string;
        business_key: string;
        verdict: string;
        attributed_at: string;
      }>(
        'SELECT event_fp, business_key, verdict, attributed_at FROM attributions WHERE business_key = ? ORDER BY attributed_at',
        [business_key],
      )
      .map((row) => ({
        event_fp: row.event_fp,
        business_key: row.business_key,
        verdict: row.verdict as RouteVerdict,
        attributed_at: row.attributed_at,
      }));
  }

  /** 反查路径②：按证据行定位串取它所属的事件。 */
  listEventFpsByEvidenceLocator(locator: string): string[] {
    return this.driver
      .all<{ event_fp: string }>(
        'SELECT DISTINCT event_fp FROM evidence_refs WHERE locator = ? ORDER BY event_fp',
        [locator],
      )
      .map((row) => row.event_fp);
  }

  /** 反查路径③（内部）：按事件取它命中的业务单号。 */
  listBusinessKeysByEventFp(event_fp: string): string[] {
    return this.driver
      .all<{ business_key: string }>(
        'SELECT business_key FROM attributions WHERE event_fp = ? ORDER BY business_key',
        [event_fp],
      )
      .map((row) => row.business_key);
  }

  /** 按事件取它挂的工单。 */
  getTicketByEventFp(event_fp: string): TicketRow | undefined {
    const row = this.driver.get<{
      ticket_id: string;
      interface_code: string;
      error_code: string;
      external_ref: string | null;
      created_at: string;
    }>(
      `SELECT t.ticket_id, t.interface_code, t.error_code, t.external_ref, t.created_at
         FROM tickets t JOIN ticket_events e ON e.ticket_id = t.ticket_id
        WHERE e.event_fp = ?`,
      [event_fp],
    );
    if (!row) return undefined;
    return {
      ticket_id: row.ticket_id,
      interface_code: row.interface_code,
      error_code: row.error_code,
      external_ref: row.external_ref,
      created_at: row.created_at,
    };
  }

  /** 按业务单号取它的工单（业务单号 → 工单的第四类边）。 */
  listTicketIdsByBusinessKey(business_key: string): string[] {
    return this.driver
      .all<{ ticket_id: string }>(
        `SELECT DISTINCT e.ticket_id FROM ticket_events e
           JOIN attributions a ON a.event_fp = e.event_fp
          WHERE a.business_key = ? ORDER BY e.ticket_id`,
        [business_key],
      )
      .map((row) => row.ticket_id);
  }

  /** 业务单号对象本身（种类与首见末见时间）。 */
  getBusinessKeyObject(business_key: string): BusinessKeyRow | undefined {
    const row = this.driver.get<{
      business_key: string;
      key_kind: string;
      first_seen_at: string;
      last_seen_at: string;
    }>('SELECT * FROM business_keys WHERE business_key = ?', [business_key]);
    if (!row) return undefined;
    return {
      business_key: row.business_key,
      key_kind: row.key_kind,
      first_seen_at: row.first_seen_at,
      last_seen_at: row.last_seen_at,
    };
  }

  /** 工单 ↔ 事件边列表。 */
  listTicketLinks(ticket_id: string): TicketLinkRow[] {
    return this.driver
      .all<{ ticket_id: string; event_fp: string; linked_at: string }>(
        'SELECT ticket_id, event_fp, linked_at FROM ticket_events WHERE ticket_id = ? ORDER BY linked_at',
        [ticket_id],
      )
      .map((row) => ({
        ticket_id: row.ticket_id,
        event_fp: row.event_fp,
        linked_at: row.linked_at,
      }));
  }

  // ── 认领与背压（归属索引引擎④）──────────────────────────────────────

  /**
   * 尝试写入事件认领凭证。
   *
   * 唯一约束（`event_fp` 主键）是**原子兜底**：并发认领时第二个写入方
   * 一定撞唯一约束，绝不会覆盖先到者的归属。
   *
   * @param row 认领凭证
   * @returns 写入成功返回 true；撞唯一约束返回 false
   */
  tryInsertClaim(row: ClaimRow): boolean {
    try {
      this.driver.run(
        'INSERT INTO claim_registry (event_fp, claim_key, business_key, claimed_at) VALUES (?, ?, ?, ?)',
        [row.event_fp, row.claim_key, row.business_key, row.claimed_at],
      );
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  /** 按事件指纹取认领凭证。 */
  getClaimByEventFp(event_fp: string): ClaimRow | undefined {
    const row = this.driver.get<{
      event_fp: string;
      claim_key: string;
      business_key: string;
      claimed_at: string;
    }>('SELECT * FROM claim_registry WHERE event_fp = ?', [event_fp]);
    if (!row) return undefined;
    return { ...row };
  }

  /** 认领凭证总数。 */
  countClaims(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM claim_registry')?.n ?? 0;
  }

  /**
   * 尝试写入请求归属的所有者。
   *
   * 一个 `claim_key`（接口编码 + 请求流水号）只允许**一个**业务单号当所有者。
   * 撞唯一约束返回 false —— 调用方据此判「这个请求已经有主人了」。
   *
   * @param row 所有者行
   */
  tryInsertRequestOwner(row: RequestOwnerRow): boolean {
    try {
      this.driver.run(
        'INSERT INTO request_owner (claim_key, business_key, first_event_fp, claimed_at) VALUES (?, ?, ?, ?)',
        [row.claim_key, row.business_key, row.first_event_fp, row.claimed_at],
      );
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  /** 按 claim_key 取请求归属所有者。 */
  getRequestOwner(claim_key: string): RequestOwnerRow | undefined {
    const row = this.driver.get<{
      claim_key: string;
      business_key: string;
      first_event_fp: string;
      claimed_at: string;
    }>('SELECT * FROM request_owner WHERE claim_key = ?', [claim_key]);
    if (!row) return undefined;
    return { ...row };
  }

  /** 请求归属所有者总数。 */
  countRequestOwners(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM request_owner')?.n ?? 0;
  }

  /**
   * 背压溢出：把一项落盘为待处理项。
   *
   * 有界队列满了以后**不是丢掉**，而是落到这里等人来捞。
   *
   * @param row 待处理项
   * @returns 待处理项 id
   */
  enqueuePendingIngest(row: {
    source: string;
    payload: string;
    reason_code: string;
    enqueued_at: string;
  }): number {
    this.driver.run(
      'INSERT INTO pending_ingest (source, payload, reason_code, enqueued_at) VALUES (?, ?, ?, ?)',
      [row.source, row.payload, row.reason_code, row.enqueued_at],
    );
    return (
      this.driver.get<{ n: number }>('SELECT last_insert_rowid() AS n')?.n ?? 0
    );
  }

  /** 待处理项列表（可按来源过滤）。 */
  listPendingIngest(source?: string): PendingIngestRow[] {
    const rows = source
      ? this.driver.all<{
          id: number;
          source: string;
          payload: string;
          reason_code: string;
          enqueued_at: string;
        }>('SELECT * FROM pending_ingest WHERE source = ? ORDER BY id', [source])
      : this.driver.all<{
          id: number;
          source: string;
          payload: string;
          reason_code: string;
          enqueued_at: string;
        }>('SELECT * FROM pending_ingest ORDER BY id');
    return rows.map((row) => ({ ...row }));
  }

  /** 待处理项条数。 */
  countPendingIngest(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM pending_ingest')?.n ?? 0;
  }

  /** 捞走一条待处理项（重放成功后删除）。 */
  deletePendingIngest(id: number): void {
    this.driver.run('DELETE FROM pending_ingest WHERE id = ?', [id]);
  }

  /**
   * 写一条运行指标（UPSERT）。
   *
   * 慢源的排队时延、峰值水位、背压阻塞次数都落在这里，
   * 值班工程师看「哪个源在拖后腿」时读的就是这张表。
   *
   * @param record 指标
   */
  writeRuntimeMetric(record: {
    metric_key: string;
    source: string;
    metric_value: number;
    recorded_at: string;
  }): void {
    this.driver.run(
      `INSERT INTO runtime_metrics (metric_key, source, metric_value, recorded_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(metric_key, source) DO UPDATE SET
         metric_value = excluded.metric_value,
         recorded_at = excluded.recorded_at`,
      [record.metric_key, record.source, record.metric_value, record.recorded_at],
    );
  }

  /** 运行指标列表。 */
  listRuntimeMetrics(): RuntimeMetricRow[] {
    return this.driver
      .all<{
        metric_key: string;
        source: string;
        metric_value: number;
        recorded_at: string;
      }>('SELECT * FROM runtime_metrics ORDER BY metric_key, source')
      .map((row) => ({ ...row }));
  }

  // ── 歧义消解与人工判读（归属索引引擎⑥）──────────────────────────────

  /**
   * 写一条歧义消解复核记录（UPSERT）。
   *
   * **不覆盖已写入的判读结果**（`resolved_*` / `resolution`）：
   * 日志被重复投递、进程重跑都会重写候选集合，
   * 但「谁在什么时候判给了哪张单」只能写一次，不能被后一次的重跑抹掉。
   *
   * @param row 复核记录
   */
  writeDisambiguationReview(row: {
    event_fp: string;
    interface_code: string;
    occurred_at: string;
    verdict: string;
    report: string;
    candidates: string;
    created_at: string;
    updated_at: string;
  }): void {
    // 消解报告是给人看的 Markdown：里面可能摘了日志原文 ⇒ 落库前掩码。
    const maskedReport = this.maskTextField(
      row.event_fp,
      'disambiguation_reviews.report',
      row.report,
      row.updated_at,
    );
    this.driver.run(
      `INSERT INTO disambiguation_reviews
         (event_fp, interface_code, occurred_at, verdict, report, candidates, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(event_fp) DO UPDATE SET
         interface_code = excluded.interface_code,
         occurred_at    = excluded.occurred_at,
         verdict        = excluded.verdict,
         report         = excluded.report,
         candidates     = excluded.candidates,
         updated_at     = excluded.updated_at`,
      [
        row.event_fp,
        row.interface_code,
        row.occurred_at,
        row.verdict,
        maskedReport,
        row.candidates,
        row.created_at,
        row.updated_at,
      ],
    );
  }

  /**
   * 写人工判读结果（选定谁、谁判的、什么时候判的）。
   *
   * 幂等：同一事件重复判读**不覆盖**先到者的判读，
   * 先到者赢 —— 与 R5 一次性认领同一口径。
   *
   * @param event_fp 事件指纹
   * @param resolution 判读结果
   */
  resolveDisambiguationReview(
    event_fp: string,
    resolution: { business_key: string; resolved_by: string; resolved_at: string; mode: string },
  ): void {
    this.driver.run(
      `UPDATE disambiguation_reviews
          SET resolved_key = ?, resolved_by = ?, resolved_at = ?, resolution = ?, updated_at = ?
        WHERE event_fp = ? AND resolved_key IS NULL`,
      [
        resolution.business_key,
        resolution.resolved_by,
        resolution.resolved_at,
        resolution.mode,
        resolution.resolved_at,
        event_fp,
      ],
    );
  }

  /** 按事件指纹取复核记录。 */
  getDisambiguationReview(event_fp: string): DisambiguationReviewRow | undefined {
    const row = this.driver.get<{
      event_fp: string;
      interface_code: string;
      occurred_at: string;
      verdict: string;
      report: string;
      candidates: string;
      resolved_key: string | null;
      resolved_by: string | null;
      resolved_at: string | null;
      resolution: string | null;
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM disambiguation_reviews WHERE event_fp = ?', [event_fp]);
    if (!row) return undefined;
    return { ...row };
  }

  /** 复核记录列表（按发生时间排序）。 */
  listDisambiguationReviews(): DisambiguationReviewRow[] {
    return this.driver
      .all<{
        event_fp: string;
        interface_code: string;
        occurred_at: string;
        verdict: string;
        report: string;
        candidates: string;
        resolved_key: string | null;
        resolved_by: string | null;
        resolved_at: string | null;
        resolution: string | null;
        created_at: string;
        updated_at: string;
      }>('SELECT * FROM disambiguation_reviews ORDER BY occurred_at, event_fp')
      .map((row) => ({ ...row }));
  }

  /** 复核记录条数。 */
  countDisambiguationReviews(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM disambiguation_reviews')?.n ?? 0;
  }

  // ── 增量重算与失效标记（归属索引引擎⑦）────────────────────────────────

  /**
   * 写失效标记（UPSERT）。
   *
   * 幂等：同一 `(事件, 业务单号)` 的同一次变更重复到达**不会**产生第二条标记，
   * 也不会把已结掉的标记重新打开（比较用**严格大于**：`changed_at` 相同即视为重放）；
   * 但**更新的**变更（`changed_at` 更晚）会把已结掉的标记重新打开为 `pending` ——
   * 单据又变了，就该再算一遍。
   *
   * @param row 失效标记行
   */
  markAttributionStale(row: StaleMarkRow): void {
    this.driver.run(
      `INSERT INTO attribution_stale_marks
         (event_fp, business_key, trigger_kind, previous_status, current_status,
          changed_at, new_business_key, marked_at, state, resolved_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(event_fp, business_key) DO UPDATE SET
         trigger_kind     = excluded.trigger_kind,
         previous_status  = excluded.previous_status,
         current_status   = excluded.current_status,
         changed_at       = excluded.changed_at,
         new_business_key = excluded.new_business_key,
         marked_at        = excluded.marked_at,
         state            = excluded.state,
         resolved_at      = excluded.resolved_at,
         note             = excluded.note
       WHERE excluded.changed_at > attribution_stale_marks.changed_at`,
      [
        row.event_fp,
        row.business_key,
        row.trigger_kind,
        row.previous_status,
        row.current_status,
        row.changed_at,
        row.new_business_key,
        row.marked_at,
        row.state,
        row.resolved_at,
        row.note,
      ],
    );
  }

  /** 按事件 + 业务单号取失效标记。 */
  getStaleMark(event_fp: string, business_key: string): StaleMarkRow | undefined {
    const row = this.driver.get<{
      event_fp: string;
      business_key: string;
      trigger_kind: string;
      previous_status: string | null;
      current_status: string | null;
      changed_at: string;
      new_business_key: string | null;
      marked_at: string;
      state: string;
      resolved_at: string | null;
      note: string;
    }>(
      'SELECT * FROM attribution_stale_marks WHERE event_fp = ? AND business_key = ?',
      [event_fp, business_key],
    );
    if (!row) return undefined;
    return { ...row };
  }

  /** 失效标记列表（可按状态过滤，默认按标记时间排序）。 */
  listStaleMarks(state?: string): StaleMarkRow[] {
    const rows = state
      ? this.driver.all<Record<string, unknown>>(
          'SELECT * FROM attribution_stale_marks WHERE state = ? ORDER BY marked_at, event_fp',
          [state],
        )
      : this.driver.all<Record<string, unknown>>(
          'SELECT * FROM attribution_stale_marks ORDER BY marked_at, event_fp',
        );
    return rows.map((row) => row as unknown as StaleMarkRow);
  }

  /** 把失效标记结掉（`resolved` / `pending_followup`）。 */
  resolveStaleMark(
    event_fp: string,
    business_key: string,
    state: string,
    resolved_at: string | undefined,
    note: string,
  ): void {
    this.driver.run(
      `UPDATE attribution_stale_marks
          SET state = ?, resolved_at = ?, note = ?
        WHERE event_fp = ? AND business_key = ?`,
      [state, resolved_at ?? null, note, event_fp, business_key],
    );
  }

  /** 失效标记条数（可按状态过滤）。 */
  countStaleMarks(state?: string): number {
    if (state) {
      return (
        this.driver.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM attribution_stale_marks WHERE state = ?',
          [state],
        )?.n ?? 0
      );
    }
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM attribution_stale_marks')?.n ?? 0;
  }

  /** 写一条变更审计（每次结论变化一行）。 */
  writeRecomputeAudit(row: RecomputeAuditRow): void {
    this.driver.run(
      `INSERT INTO attribution_recomputes
         (event_fp, business_key, trigger_kind, previous_verdict, new_verdict,
          previous_business_key, new_business_key, previous_reason, new_reason,
          basis, current_status, applied, follow_up_required, ticket_id, recomputed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.event_fp,
        row.business_key,
        row.trigger_kind,
        row.previous_verdict,
        row.new_verdict,
        row.previous_business_key,
        row.new_business_key,
        row.previous_reason,
        row.new_reason,
        row.basis,
        row.current_status,
        row.applied,
        row.follow_up_required,
        row.ticket_id,
        row.recomputed_at,
      ],
    );

    this.audit().recordRecompute({
      event_fp: row.event_fp,
      actor: 'machine',
      before: { verdict: row.previous_verdict, business_key: row.previous_business_key },
      after: { verdict: row.new_verdict, business_key: row.new_business_key, applied: row.applied },
      summary: `重算变更审计：${row.previous_verdict} → ${row.new_verdict}（触发 ${row.trigger_kind}）`,
      occurred_at: row.recomputed_at,
    });
  }

  /** 变更审计列表（可按事件过滤）。 */
  listRecomputeAudits(event_fp?: string): RecomputeAuditRow[] {
    const rows = event_fp
      ? this.driver.all<Record<string, unknown>>(
          'SELECT * FROM attribution_recomputes WHERE event_fp = ? ORDER BY id',
          [event_fp],
        )
      : this.driver.all<Record<string, unknown>>('SELECT * FROM attribution_recomputes ORDER BY id');
    return rows.map((row) => row as unknown as RecomputeAuditRow);
  }

  /** 变更审计条数。 */
  countRecomputeAudits(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM attribution_recomputes')?.n ?? 0;
  }

  /**
   * 删掉一条归属边。
   *
   * 只在**重算判定归属失效**时调用（业务单据已退费 / 已作废 / 已查无此单）：
   * 该单不再是被影响对象，归属边必须撤掉，否则影响面清单会一直挂着它。
   *
   * @param event_fp 事件指纹
   * @param business_key 业务单号
   */
  deleteAttribution(event_fp: string, business_key: string): void {
    this.driver.run('DELETE FROM attributions WHERE event_fp = ? AND business_key = ?', [
      event_fp,
      business_key,
    ]);
  }

  // ── 降级规则对账（归属索引引擎⑨）────────────────────────────────────

  /**
   * 写一条降级记录（UPSERT）。
   *
   * **不覆盖已写入的人工判读结果**（`resolved_by` / `resolved_at` / `state`）：
   * 日志重复投递、进程重跑都会重写降级结论，
   * 但「谁在什么时候判读结案的」只能写一次，不能被后一次重跑抹掉。
   *
   * @param row 降级记录
   */
  writeDegradation(row: {
    event_fp: string;
    interface_code: string;
    business_key?: string | undefined;
    degrade_reason: string;
    matched_code: string;
    matched_fields: string;
    diff_count: number;
    diffs: string;
    conclusion: string;
    basis: string;
    created_at: string;
    updated_at: string;
  }): void {
    // 差异清单里装的是两侧字段的**原值**（金额、状态、单号…），
    // 结论正文也可能是从日志里摘的 ⇒ 两处都在落库前掩码。
    const parsedDiffs = safeParseJson(row.diffs);
    let diffsToStore = row.diffs;
    if (parsedDiffs !== undefined) {
      const maskedDiffs = maskJsonStrings(parsedDiffs);
      if (maskedDiffs.hits.length > 0) {
        this.writeMaskAuditHits(row.event_fp, 'degradations.diffs', maskedDiffs.hits, row.updated_at);
      }
      diffsToStore = JSON.stringify(maskedDiffs.value);
    } else {
      // 不是 JSON ⇒ 当自由文本掩一次，别让明文漏出去。
      diffsToStore = this.maskTextField(
        row.event_fp,
        'degradations.diffs',
        row.diffs,
        row.updated_at,
      );
    }
    const maskedConclusion = this.maskTextField(
      row.event_fp,
      'degradations.conclusion',
      row.conclusion,
      row.updated_at,
    );

    this.driver.run(
      `INSERT INTO degradations
         (event_fp, interface_code, business_key, degrade_reason, matched_code, matched_fields,
          diff_count, diffs, conclusion, basis, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'degraded', ?, ?)
       ON CONFLICT(event_fp) DO UPDATE SET
         interface_code = excluded.interface_code,
         business_key   = excluded.business_key,
         degrade_reason = excluded.degrade_reason,
         matched_code   = excluded.matched_code,
         matched_fields = excluded.matched_fields,
         diff_count     = excluded.diff_count,
         diffs          = excluded.diffs,
         conclusion     = excluded.conclusion,
         basis          = excluded.basis,
         updated_at     = excluded.updated_at`,
      [
        row.event_fp,
        row.interface_code,
        row.business_key ?? null,
        row.degrade_reason,
        row.matched_code,
        row.matched_fields,
        row.diff_count,
        diffsToStore,
        maskedConclusion,
        row.basis,
        row.created_at,
        row.updated_at,
      ],
    );

    this.audit().recordDegrade({
      event_fp: row.event_fp,
      actor: 'machine',
      reason: row.degrade_reason,
      diff_count: row.diff_count,
      after: { degraded: true, reason: row.degrade_reason, diff_count: row.diff_count },
      occurred_at: row.updated_at,
    });
  }

  /** 按事件指纹取降级记录。 */
  getDegradation(event_fp: string): DegradationRow | undefined {
    const row = this.driver.get<Record<string, unknown>>(
      'SELECT * FROM degradations WHERE event_fp = ?',
      [event_fp],
    );
    return row ? (row as unknown as DegradationRow) : undefined;
  }

  /** 降级记录列表（可按状态过滤）。 */
  listDegradations(state?: string): DegradationRow[] {
    const rows = state
      ? this.driver.all<Record<string, unknown>>(
          'SELECT * FROM degradations WHERE state = ? ORDER BY created_at, event_fp',
          [state],
        )
      : this.driver.all<Record<string, unknown>>(
          'SELECT * FROM degradations ORDER BY created_at, event_fp',
        );
    return rows.map((row) => row as unknown as DegradationRow);
  }

  /** 降级记录条数（可按状态过滤）。 */
  countDegradations(state?: string): number {
    const row = state
      ? this.driver.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM degradations WHERE state = ?',
          [state],
        )
      : this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM degradations');
    return row?.n ?? 0;
  }

  /**
   * 这个事件是否处于**降级态**（⇒ 禁止进入提交路径）。
   *
   * 提交路径上的**服务端二次拦截**就是查这一条：
   * 界面把提交按钮禁用了，但 CLI 通道、脚本、界面状态过期都可能绕过界面，
   * 闸门必须落在业务逻辑里。
   *
   * @param event_fp 事件指纹
   */
  isDegraded(event_fp: string): boolean {
    const row = this.driver.get<{ state: string }>(
      'SELECT state FROM degradations WHERE event_fp = ?',
      [event_fp],
    );
    return row?.state === 'degraded';
  }

  /**
   * 人工判读结案：降级态解除。
   *
   * 结案**不删除**降级记录 —— 「这次降级过」这件事本身要留痕
   * （复盘时要看模型当天挂了几次）。
   *
   * @param event_fp 事件指纹
   * @param resolved_by 判读人
   * @param resolved_at 判读时间（ISO8601）
   */
  resolveDegradation(event_fp: string, resolved_by: string, resolved_at: string): void {
    this.driver.run(
      `UPDATE degradations
          SET state = 'resolved', resolved_by = ?, resolved_at = ?, updated_at = ?
        WHERE event_fp = ? AND state = 'degraded'`,
      [resolved_by, resolved_at, resolved_at, event_fp],
    );
  }

  /**
   * 写一个同因簇（任务 15）。
   *
   * 同键覆盖：同一 `cluster_fp` 再写一次只更新内容与 `updated_at`，
   * `created_at` 保留首次落库时间 —— 批次变大时结论单更新，但不产生第二条簇记录。
   *
   * @param cluster 簇记录
   */
  writeFailureCluster(cluster: {
    cluster_fp: string;
    interface_code: string;
    normalized_error_code: string;
    time_bucket: number;
    bucket_seconds: number;
    size: number;
    settled_count: number;
    affected_keys: readonly string[];
    sheet: unknown;
    now: string;
  }): void {
    this.driver.run(
      `INSERT INTO failure_clusters (
         cluster_fp, interface_code, normalized_error_code, time_bucket, bucket_seconds,
         size, settled_count, affected_keys, sheet, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cluster_fp) DO UPDATE SET
         size = excluded.size,
         settled_count = excluded.settled_count,
         affected_keys = excluded.affected_keys,
         sheet = excluded.sheet,
         updated_at = excluded.updated_at`,
      [
        cluster.cluster_fp,
        cluster.interface_code,
        cluster.normalized_error_code,
        cluster.time_bucket,
        cluster.bucket_seconds,
        cluster.size,
        cluster.settled_count,
        JSON.stringify(cluster.affected_keys),
        JSON.stringify(cluster.sheet),
        cluster.now,
        cluster.now,
      ],
    );
  }

  /** 取一个同因簇。 */
  getFailureCluster(cluster_fp: string): FailureClusterRow | undefined {
    const row = this.driver.get<Record<string, unknown>>(
      'SELECT * FROM failure_clusters WHERE cluster_fp = ?',
      [cluster_fp],
    );
    return row ? (row as unknown as FailureClusterRow) : undefined;
  }

  /** 同因簇列表（按窗口先后）。 */
  listFailureClusters(): FailureClusterRow[] {
    const rows = this.driver.all<Record<string, unknown>>(
      'SELECT * FROM failure_clusters ORDER BY time_bucket, cluster_fp',
    );
    return rows.map((row) => row as unknown as FailureClusterRow);
  }

  /** 同因簇条数。 */
  countFailureClusters(): number {
    const row = this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM failure_clusters');
    return row?.n ?? 0;
  }

  /**
   * 写一条簇级派单记录（幂等台账）。
   *
   * 同键覆盖：同一 `cluster_fp` 再次写入只更新工单号与时间，
   * 不会产生第二条派单记录 —— 这就是「同一簇不产生第二张工单」的落点。
   *
   * @param record 派单记录
   */
  putClusterDispatch(record: {
    cluster_fp: string;
    ticket_id: string;
    confirmed_by: string;
    event_fps: readonly string[];
    dispatched_at: string;
  }): void {
    this.driver.run(
      `INSERT INTO cluster_dispatches (cluster_fp, ticket_id, confirmed_by, event_fps, dispatched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(cluster_fp) DO UPDATE SET
         ticket_id = excluded.ticket_id,
         confirmed_by = excluded.confirmed_by,
         event_fps = excluded.event_fps,
         dispatched_at = excluded.dispatched_at`,
      [
        record.cluster_fp,
        record.ticket_id,
        record.confirmed_by,
        JSON.stringify(record.event_fps),
        record.dispatched_at,
      ],
    );
  }

  /** 取某簇的派单记录（幂等命中判定）。 */
  getClusterDispatch(cluster_fp: string): ClusterDispatchRow | undefined {
    const row = this.driver.get<Record<string, unknown>>(
      'SELECT * FROM cluster_dispatches WHERE cluster_fp = ?',
      [cluster_fp],
    );
    return row ? (row as unknown as ClusterDispatchRow) : undefined;
  }

  /** 簇级派单条数。 */
  countClusterDispatches(): number {
    const row = this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM cluster_dispatches');
    return row?.n ?? 0;
  }

  // ── 影响面结论与人工复核（任务 16）────────────────────────────────────

  /**
   * 写一条影响面结论（UPSERT）。
   *
   * **人工复核过的判定不会被机器重跑覆盖**：`verdict_source = 'manual'` 时，
   * 机器再跑一遍分类也不改 `verdict` —— 值班工程师判过的东西不能被下一轮
   * 自动分类悄悄改回去。`machine_verdict` 只在第一次写入时落，
   * 之后一直保留最初那次机器判定。
   *
   * @param row 影响面结论
   */
  writeVerdict(row: {
    event_fp: string;
    business_key?: string | undefined;
    verdict: string;
    confidence: number;
    delivery_state?: string | undefined;
    basis: readonly string[];
    evidence: readonly string[];
    reason: string;
    failed_step: string;
    suggested_action: string;
    owner_role?: string | undefined;
    due_at?: string | undefined;
    resend_allowed: boolean;
    resend_token?: string | undefined;
    now: string;
  }): void {
    this.driver.run(
      `INSERT INTO verdicts (
         event_fp, business_key, verdict, machine_verdict, verdict_source, confidence,
         delivery_state, basis, evidence, reason, failed_step, suggested_action,
         owner_role, due_at, resend_allowed, resend_token, classified_at
       )
       VALUES (?, ?, ?, ?, 'machine', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(event_fp) DO UPDATE SET
         business_key     = excluded.business_key,
         verdict          = excluded.verdict,
         machine_verdict  = COALESCE(verdicts.machine_verdict, excluded.verdict),
         confidence       = excluded.confidence,
         delivery_state   = excluded.delivery_state,
         basis            = excluded.basis,
         evidence         = excluded.evidence,
         reason           = excluded.reason,
         failed_step      = excluded.failed_step,
         suggested_action = excluded.suggested_action,
         owner_role       = excluded.owner_role,
         due_at           = excluded.due_at,
         resend_allowed   = excluded.resend_allowed,
         resend_token     = excluded.resend_token,
         classified_at    = excluded.classified_at
       WHERE verdicts.verdict_source <> 'manual'`,
      [
        row.event_fp,
        row.business_key ?? null,
        row.verdict,
        row.verdict,
        row.confidence,
        row.delivery_state ?? null,
        JSON.stringify(row.basis),
        JSON.stringify(row.evidence),
        // 机器理由是自由文本：可能带出日志里的患者明细 ⇒ 落库前掩码（任务 34）。
        this.maskTextField(row.event_fp, 'verdicts.reason', row.reason, row.now),
        row.failed_step,
        row.suggested_action,
        row.owner_role ?? null,
        row.due_at ?? null,
        row.resend_allowed ? 1 : 0,
        row.resend_token ?? null,
        row.now,
      ],
    );
  }

  /** 按事件指纹取影响面结论。 */
  getVerdict(event_fp: string): VerdictRow | undefined {
    const row = this.driver.get<Record<string, unknown>>(
      'SELECT * FROM verdicts WHERE event_fp = ?',
      [event_fp],
    );
    return row ? (row as unknown as VerdictRow) : undefined;
  }

  /** 影响面结论列表（按分类时间排序）。 */
  listVerdicts(): VerdictRow[] {
    const rows = this.driver.all<Record<string, unknown>>('SELECT * FROM verdicts ORDER BY classified_at');
    return rows.map((row) => row as unknown as VerdictRow);
  }

  /** 影响面结论条数。 */
  countVerdicts(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM verdicts')?.n ?? 0;
  }

  /**
   * 写一条人工复核回写。
   *
   * 三件事同时发生：
   *
   * 1. `manual_reviews` 增一行（**只增不改**）：机器原判、复核判定、复核人、
   *    复核时间、复核意见全留着；
   * 2. `verdicts.verdict` 改成复核判定，`verdict_source` 变成 `manual`；
   * 3. `verdicts.machine_verdict` **不动** —— 机器原判永远留着。
   *
   * 复核人缺失直接抛错：没人签名的复核等于没复核。
   *
   * @param row 复核回写
   */
  recordManualReview(row: {
    event_fp: string;
    business_key?: string | undefined;
    machine_verdict: string;
    reviewed_verdict: string;
    review_comment: string;
    reviewed_by: string;
    reviewed_at: string;
    now: string;
  }): void {
    const reviewer = row.reviewed_by.trim();
    if (reviewer === '') throw new Error('人工复核必须填写复核人：没人签名的复核等于没复核');

    // 复核意见是人写的自由文本：可能顺手写进患者姓名 / 住院号 ⇒ 落库前掩码。
    // 掩一次、两个落点共用（复核台账 + 审计流水的前后值），避免审计里留明文。
    const maskedComment = this.maskTextField(
      row.event_fp,
      'manual_reviews.review_comment',
      row.review_comment,
      row.now,
    );

    this.driver.run(
      `INSERT INTO manual_reviews (
         event_fp, business_key, machine_verdict, reviewed_verdict,
         review_comment, reviewed_by, reviewed_at, created_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.event_fp,
        row.business_key ?? null,
        row.machine_verdict,
        row.reviewed_verdict,
        maskedComment,
        reviewer,
        row.reviewed_at,
        row.now,
      ],
    );

    this.driver.run(
      `UPDATE verdicts
          SET verdict = ?, verdict_source = 'manual', business_key = COALESCE(?, business_key)
        WHERE event_fp = ?`,
      [row.reviewed_verdict, row.business_key ?? null, row.event_fp],
    );

    this.audit().recordReview({
      event_fp: row.event_fp,
      actor: reviewer,
      before: { verdict: row.machine_verdict, verdict_source: 'machine' },
      after: { verdict: row.reviewed_verdict, verdict_source: 'manual', comment: maskedComment },
      summary: `人工复核改判：${row.machine_verdict} → ${row.reviewed_verdict}`,
      occurred_at: row.reviewed_at,
    });
  }

  /** 人工复核列表（可按事件过滤，按复核时间排序）。 */
  listManualReviews(event_fp?: string): ManualReviewRow[] {
    const rows = event_fp
      ? this.driver.all<Record<string, unknown>>(
          'SELECT * FROM manual_reviews WHERE event_fp = ? ORDER BY reviewed_at, id',
          [event_fp],
        )
      : this.driver.all<Record<string, unknown>>(
          'SELECT * FROM manual_reviews ORDER BY reviewed_at, id',
        );
    return rows.map((row) => row as unknown as ManualReviewRow);
  }

  /** 取某事件的**最近一次**人工复核。 */
  getLatestManualReview(event_fp: string): ManualReviewRow | undefined {
    const row = this.driver.get<Record<string, unknown>>(
      'SELECT * FROM manual_reviews WHERE event_fp = ? ORDER BY reviewed_at DESC, id DESC LIMIT 1',
      [event_fp],
    );
    return row ? (row as unknown as ManualReviewRow) : undefined;
  }

  /** 人工复核条数。 */
  countManualReviews(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM manual_reviews')?.n ?? 0;
  }

  /**
   * 事件列表（批量导出用：一次查完，不必逐条反查）。
   */
  listEvents(): EventListRow[] {
    return this.driver
      .all<{
        event_fp: string;
        interface_code: string;
        request_serial: string | null;
        error_code: string | null;
        occurred_at: string;
        business_keys: string;
        orphan_reason: string | null;
      }>('SELECT * FROM events ORDER BY occurred_at, event_fp')
      .map((row) => ({ ...row }));
  }

  /**
   * 事件指纹列表（按发生时刻排序，最多 limit 条）。
   *
   * 批量判定用：一次查完指纹，不必把整行都拉出来 ——
   * 台账里的原始 SQL 不外泄到业务层，`src/core/attribution/classify-ledger.ts`
   * 也就不用自己拼查询。
   */
  listEventFingerprints(limit: number): string[] {
    return this.driver
      .all<{ event_fp: string }>('SELECT event_fp FROM events ORDER BY occurred_at LIMIT ?', [limit])
      .map((row) => row.event_fp);
  }

  /**
   * 证据行列表（批量导出用）。
   */
  listEvidenceRows(): EvidenceListRow[] {
    return this.driver
      .all<{
        event_fp: string;
        source: string;
        locator: string;
        snippet: string;
        encoding: string;
      }>('SELECT event_fp, source, locator, snippet, encoding FROM evidence_refs ORDER BY event_fp, id')
      .map((row) => ({ ...row }));
  }

  /**
   * 全部归属边（批量导出用：一次查完，不必逐条反查）。
   */
  listAttributionRows(): AttributionRow[] {
    return this.driver
      .all<{
        event_fp: string;
        business_key: string;
        verdict: string;
        attributed_at: string;
      }>('SELECT event_fp, business_key, verdict, attributed_at FROM attributions ORDER BY event_fp, business_key')
      .map((row) => ({
        event_fp: row.event_fp,
        business_key: row.business_key,
        verdict: row.verdict as RouteVerdict,
        attributed_at: row.attributed_at,
      }));
  }

  /**
   * 事件 → 工单号（批量导出用；一个事件只挂一张工单）。
   */
  listEventTicketMap(): Record<string, string> {
    const rows = this.driver.all<{ event_fp: string; ticket_id: string }>(
      'SELECT event_fp, ticket_id FROM ticket_events ORDER BY event_fp',
    );
    const map: Record<string, string> = {};
    for (const row of rows) map[row.event_fp] = row.ticket_id;
    return map;
  }

  // ── 未知错误码归类候选（任务 22）──────────────────────────────────────

  /**
   * 写一条错误码归类候选（UPSERT）。
   *
   * **已确认的记录不被建议覆盖**：人工确认过的归类是事实，
   * 机器再跑一遍给出的新建议只能刷新在 `suggested_*` 之外的字段上，
   * 不能把 `category` / `confirmed_by` 改回去。
   *
   * @param row 候选记录
   */
  writeErrorCodeCandidate(row: {
    code: string;
    raw_code: string;
    interface_code: string;
    scope: string;
    category: string;
    status: string;
    confidence: number;
    reason: string;
    similar_samples: string;
    evidence_refs: string;
    source: string;
    confirmed_by?: string | undefined;
    confirmed_at?: string | undefined;
    created_at: string;
    updated_at: string;
  }): void {
    this.driver.run(
      `INSERT INTO error_code_candidates
         (code, raw_code, interface_code, scope, category, status, confidence, reason,
          similar_samples, evidence_refs, source, confirmed_by, confirmed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(code) DO UPDATE SET
         raw_code        = excluded.raw_code,
         interface_code  = excluded.interface_code,
         scope           = excluded.scope,
         reason          = excluded.reason,
         similar_samples = excluded.similar_samples,
         evidence_refs   = excluded.evidence_refs,
         confidence      = excluded.confidence,
         updated_at      = excluded.updated_at
       WHERE error_code_candidates.status <> 'confirmed'`,
      [
        row.code,
        row.raw_code,
        row.interface_code,
        row.scope,
        row.category,
        row.status,
        row.confidence,
        row.reason,
        row.similar_samples,
        row.evidence_refs,
        row.source,
        row.confirmed_by ?? null,
        row.confirmed_at ?? null,
        row.created_at,
        row.updated_at,
      ],
    );
  }

  /** 按错误码取候选记录。 */
  getErrorCodeCandidate(code: string): ErrorCodeCandidateRow | undefined {
    const row = this.driver.get<Record<string, unknown>>(
      'SELECT * FROM error_code_candidates WHERE code = ?',
      [code],
    );
    return row ? (row as unknown as ErrorCodeCandidateRow) : undefined;
  }

  /** 候选记录列表（可按状态过滤）。 */
  listErrorCodeCandidates(status?: string): ErrorCodeCandidateRow[] {
    const rows = status
      ? this.driver.all<Record<string, unknown>>(
          'SELECT * FROM error_code_candidates WHERE status = ? ORDER BY code',
          [status],
        )
      : this.driver.all<Record<string, unknown>>(
          'SELECT * FROM error_code_candidates ORDER BY code',
        );
    return rows.map((row) => ({ ...(row as unknown as ErrorCodeCandidateRow) }));
  }

  /** 候选记录条数（可按状态过滤）。 */
  countErrorCodeCandidates(status?: string): number {
    const row = status
      ? this.driver.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM error_code_candidates WHERE status = ?',
          [status],
        )
      : this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM error_code_candidates');
    return row?.n ?? 0;
  }

  /**
   * 人工确认一条错误码归类 —— **写回错误码字典候选**（带来源与确认人）。
   *
   * 三条纪律：
   * - 没确认人 ⇒ **拒绝**（匿名确认等于没确认）；
   * - 确认只写候选字典，**不改写 `ERROR_CODE_SEMANTIC_MAP`** ——
   *   那张表参与事件指纹材料计算，改了历史事件的指纹就对不上；
   * - 确认后该码的归类是**事实**（后续归类直接采用），建议不再覆盖它。
   *
   * @param code 统一口径后的错误码
   * @param category 确认归到的类别码
   * @param confirmedBy 确认人
   * @param confirmedAt 确认时间
   * @param reason 确认说明
   */
  confirmErrorCodeCandidate(
    code: string,
    category: string,
    confirmedBy: string,
    confirmedAt: string,
    reason = '',
  ): void {
    if (confirmedBy.trim() === '') {
      throw new Error('错误码归类确认被拒：没填确认人（归类要留痕，不能匿名写回）');
    }
    if (category.trim() === '') {
      throw new Error('错误码归类确认被拒：没填类别');
    }
    const now = confirmedAt;
    this.driver.run(
      `INSERT INTO error_code_candidates
         (code, raw_code, interface_code, scope, category, status, confidence, reason,
          similar_samples, evidence_refs, source, confirmed_by, confirmed_at, created_at, updated_at)
       VALUES (?, ?, '', '', ?, 'confirmed', 1, ?, '[]', '[]', 'manual_confirm', ?, ?, ?, ?)
       ON CONFLICT(code) DO UPDATE SET
         category       = excluded.category,
         status         = 'confirmed',
         confidence     = 1,
         reason         = excluded.reason,
         source         = excluded.source,
         confirmed_by   = excluded.confirmed_by,
         confirmed_at   = excluded.confirmed_at,
         updated_at     = excluded.updated_at`,
      [code, code, category, reason, confirmedBy, confirmedAt, confirmedAt, now],
    );
  }

  /**
   * 已确认的错误码候选叠加层（码 → 类别）。
   *
   * 供未知错误码归类器使用：**只影响后续的归类建议**，不影响归一与指纹。
   */
  confirmedCategoryMap(): Map<string, string> {
    const rows = this.driver.all<{ code: string; category: string }>(
      "SELECT code, category FROM error_code_candidates WHERE status = 'confirmed' ORDER BY code",
    );
    const map = new Map<string, string>();
    for (const row of rows) map.set(row.code, row.category);
    return map;
  }

  // ── 出站写回台账（任务 30）──────────────────────────────────────────────

  /**
   * 写一条派单记录（幂等映射，同键覆盖 —— 先到者赢）。
   *
   * @param record 派单记录
   */
  putOutboundDispatch(record: {
    event_fp: string;
    ticket_id: string;
    confirmed_by: string;
    dispatched_at: string;
    receipt_code: string;
    request_digest: string;
    attempt_count: number;
  }): void {
    this.driver.run(
      `INSERT INTO outbound_dispatches
         (event_fp, ticket_id, confirmed_by, dispatched_at, receipt_code, request_digest, attempt_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(event_fp) DO NOTHING`,
      [
        record.event_fp,
        record.ticket_id,
        record.confirmed_by,
        record.dispatched_at,
        record.receipt_code,
        record.request_digest,
        record.attempt_count,
      ],
    );

    // 派单幂等映射写入 ⇒ 记一条**派单**流水（同一 `event_fp` 只写第一次，
    // 幂等命中时 `ON CONFLICT DO NOTHING` 不改行，流水也不重复记）。
    const mapped = this.driver.get<{ ticket_id: string }>(
      'SELECT ticket_id FROM outbound_dispatches WHERE event_fp = ?',
      [record.event_fp],
    );
    if (mapped?.ticket_id === record.ticket_id) {
      const attempts = this.driver.get<{ attempt_count: number }>(
        'SELECT attempt_count FROM outbound_dispatches WHERE event_fp = ?',
        [record.event_fp],
      );
      this.audit().recordDispatch({
        event_fp: record.event_fp,
        actor: record.confirmed_by,
        ticket_id: record.ticket_id,
        after: { ticket_id: record.ticket_id, attempt_count: attempts?.attempt_count ?? record.attempt_count },
        occurred_at: record.dispatched_at,
      });
    }
  }

  /** 按幂等键取派单记录。 */
  getOutboundDispatch(event_fp: string): OutboundDispatchRecord | undefined {
    const row = this.driver.get<{
      event_fp: string;
      ticket_id: string;
      confirmed_by: string;
      dispatched_at: string;
      receipt_code: string;
      request_digest: string;
      attempt_count: number;
    }>('SELECT * FROM outbound_dispatches WHERE event_fp = ?', [event_fp]);
    if (!row) return undefined;
    return { ...row };
  }

  /** 派单记录条数。 */
  countOutboundDispatches(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM outbound_dispatches')?.n ?? 0;
  }

  /**
   * 结论单入待重投队列。
   *
   * 同一幂等键已在队列里（pending）⇒ **更新原条目**，不新增 ——
   * 同一张单在队列里出现两次，值班工程师会重投两次。
   *
   * @param record 入队记录
   * @returns 队列条目号
   */
  enqueuePendingOutbound(record: {
    event_fp: string;
    payload: string;
    reason: string;
    error_code: string;
    now: string;
  }): number {
    const existing = this.driver.get<{ id: number }>(
      "SELECT id FROM pending_outbound WHERE event_fp = ? AND state = 'pending'",
      [record.event_fp],
    );
    if (existing) {
      this.driver.run(
        `UPDATE pending_outbound
            SET payload = ?, reason = ?, error_code = ?, updated_at = ?
          WHERE id = ?`,
        [record.payload, record.reason, record.error_code, record.now, existing.id],
      );
      return existing.id;
    }
    this.driver.run(
      `INSERT INTO pending_outbound (event_fp, payload, reason, error_code, attempts, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 'pending', ?, ?)`,
      [record.event_fp, record.payload, record.reason, record.error_code, record.now, record.now],
    );
    const row = this.driver.get<{ id: number }>(
      'SELECT last_insert_rowid() AS id',
    );
    return row?.id ?? 0;
  }

  /** 列待重投队列（默认只列 `pending`）。 */
  listPendingOutbound(state: 'pending' | 'resolved' = 'pending'): PendingOutboundRecord[] {
    const rows = this.driver.all<{
      id: number;
      event_fp: string;
      payload: string;
      reason: string;
      error_code: string;
      attempts: number;
      state: string;
      ticket_id: string | null;
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM pending_outbound WHERE state = ? ORDER BY id', [state]);
    return rows.map((row) => ({
      id: row.id,
      event_fp: row.event_fp,
      payload: row.payload,
      reason: row.reason,
      error_code: row.error_code,
      attempts: row.attempts,
      state: row.state === 'resolved' ? 'resolved' : 'pending',
      ticket_id: row.ticket_id ?? undefined,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  }

  /** 更新一条队列条目。 */
  updatePendingOutbound(
    id: number,
    patch: {
      attempts?: number | undefined;
      state?: 'pending' | 'resolved' | undefined;
      ticket_id?: string | undefined;
      error_code?: string | undefined;
      reason?: string | undefined;
      now: string;
    },
  ): void {
    if (patch.attempts !== undefined) {
      this.driver.run('UPDATE pending_outbound SET attempts = ? WHERE id = ?', [patch.attempts, id]);
    }
    if (patch.state !== undefined) {
      this.driver.run('UPDATE pending_outbound SET state = ? WHERE id = ?', [patch.state, id]);
    }
    if (patch.ticket_id !== undefined) {
      this.driver.run('UPDATE pending_outbound SET ticket_id = ? WHERE id = ?', [patch.ticket_id, id]);
    }
    if (patch.error_code !== undefined) {
      this.driver.run('UPDATE pending_outbound SET error_code = ? WHERE id = ?', [patch.error_code, id]);
    }
    if (patch.reason !== undefined) {
      this.driver.run('UPDATE pending_outbound SET reason = ? WHERE id = ?', [patch.reason, id]);
    }
    this.driver.run('UPDATE pending_outbound SET updated_at = ? WHERE id = ?', [patch.now, id]);
  }

  /** 队列条数（默认只数 `pending`）。 */
  countPendingOutbound(state: 'pending' | 'resolved' = 'pending'): number {
    return (
      this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM pending_outbound WHERE state = ?', [
        state,
      ])?.n ?? 0
    );
  }

  // ── 业务状态机与迁移留痕（写回与闭环③ · 任务 32）──────────────────────

  /**
   * 写事件当前的工作流状态（UPSERT）。
   *
   * 同一 `event_fp` 重复写入覆盖当前态 —— 状态表记的是**现在**，
   * 历史全在 `workflow_transitions` 里。
   *
   * @param row 状态行
   */
  writeWorkflowState(row: {
    event_fp: string;
    state: string;
    actor: string;
    updated_at: string;
  }): void {
    this.driver.run(
      `INSERT INTO workflow_states (event_fp, state, actor, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(event_fp) DO UPDATE SET
         state      = excluded.state,
         actor      = excluded.actor,
         updated_at = excluded.updated_at`,
      [row.event_fp, row.state, row.actor, row.updated_at],
    );
  }

  /** 取事件当前的工作流状态。 */
  getWorkflowState(event_fp: string): WorkflowStateRow | undefined {
    const row = this.driver.get<Record<string, unknown>>(
      'SELECT * FROM workflow_states WHERE event_fp = ?',
      [event_fp],
    );
    return row ? (row as unknown as WorkflowStateRow) : undefined;
  }

  /** 工作流状态列表（按更新时间排序）。 */
  listWorkflowStates(): WorkflowStateRow[] {
    const rows = this.driver.all<Record<string, unknown>>(
      'SELECT * FROM workflow_states ORDER BY updated_at, event_fp',
    );
    return rows.map((row) => row as unknown as WorkflowStateRow);
  }

  /** 工作流状态条数。 */
  countWorkflowStates(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM workflow_states')?.n ?? 0;
  }

  /**
   * 写一条迁移留痕（**只增不改**）。
   *
   * 每次状态迁移都落一行：谁、何时、从哪态到哪态、依据、迁移时的判定快照。
   *
   * @param row 留痕行
   * @returns 留痕号
   */
  recordWorkflowTransition(row: {
    event_fp: string;
    kind: string;
    from_state: string;
    to_state: string;
    driver: string;
    actor: string;
    basis: string;
    note: string;
    verdict: string;
    transitioned_at: string;
  }): number {
    this.driver.run(
      `INSERT INTO workflow_transitions (
         event_fp, kind, from_state, to_state, driver,
         actor, basis, note, verdict, transitioned_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.event_fp,
        row.kind,
        row.from_state,
        row.to_state,
        row.driver,
        row.actor,
        row.basis,
        row.note,
        row.verdict,
        row.transitioned_at,
      ],
    );
    const id = this.driver.get<{ id: number }>(
      'SELECT last_insert_rowid() AS id',
    )?.id;

    this.audit().recordStateChange({
      event_fp: row.event_fp,
      actor: row.actor,
      from_state: row.from_state,
      to_state: row.to_state,
      summary: `${row.from_state} → ${row.to_state}（${row.kind}）`,
      occurred_at: row.transitioned_at,
    });

    return id ?? 0;
  }

  /** 列迁移留痕（可按事件过滤，按发生顺序）。 */
  listWorkflowTransitions(event_fp?: string): WorkflowTransitionRow[] {
    const rows = event_fp
      ? this.driver.all<Record<string, unknown>>(
          'SELECT * FROM workflow_transitions WHERE event_fp = ? ORDER BY transitioned_at, id',
          [event_fp],
        )
      : this.driver.all<Record<string, unknown>>(
          'SELECT * FROM workflow_transitions ORDER BY transitioned_at, id',
        );
    return rows.map((row) => row as unknown as WorkflowTransitionRow);
  }

  /** 迁移留痕条数。 */
  countWorkflowTransitions(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM workflow_transitions')?.n ?? 0;
  }

  // ── 归因台账与审计（写回与闭环④ · 任务 33）────────────────────────────

  /**
   * 写一条**人工确认**（谁在什么时候逐条勾了哪些笔、排除哪些笔）。
   *
   * 缺确认人直接抛错 —— 没有署名的确认等于没有确认，
   * 这条与提交闸门（`MISSING_CONFIRMED_BY`）是同一条纪律的两头：
   * 闸门拦住「不发」，这里拦住「记」。
   *
   * @param row 确认记录
   * @returns 确认记录号
   */
  writeConfirmation(row: {
    event_fp: string;
    confirmed_by: string;
    confirmed_at: string;
    permit_fingerprint?: string | undefined;
    selected_keys?: readonly string[] | undefined;
    excluded_keys?: readonly string[] | undefined;
    scope_count?: number | undefined;
    decision?: string | undefined;
    note?: string | undefined;
  }): number {
    const who = row.confirmed_by.trim();
    if (who === '') throw new Error('人工确认必须填写确认人：没人署名的确认等于没确认');
    const selected = [...(row.selected_keys ?? [])];
    const excluded = [...(row.excluded_keys ?? [])];

    this.driver.run(
      `INSERT INTO confirmations
         (event_fp, confirmed_by, confirmed_at, permit_fingerprint, selected_keys,
          excluded_keys, scope_count, decision, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.event_fp,
        who,
        row.confirmed_at,
        row.permit_fingerprint ?? '',
        JSON.stringify(selected),
        JSON.stringify(excluded),
        row.scope_count ?? selected.length + excluded.length,
        row.decision ?? 'approved',
        row.note ?? '',
        row.confirmed_at,
      ],
    );
    const id = this.driver.get<{ id: number }>('SELECT last_insert_rowid() AS id')?.id ?? 0;

    this.audit().recordConfirm({
      event_fp: row.event_fp,
      actor: who,
      selected,
      excluded,
      permit_fingerprint: row.permit_fingerprint ?? '',
      occurred_at: row.confirmed_at,
    });

    return id;
  }

  /** 人工确认列表（可按事件过滤，按确认时间排序）。 */
  listConfirmations(event_fp?: string): ConfirmationRow[] {
    const rows = event_fp
      ? this.driver.all<Record<string, unknown>>(
          'SELECT * FROM confirmations WHERE event_fp = ? ORDER BY confirmed_at, id',
          [event_fp],
        )
      : this.driver.all<Record<string, unknown>>('SELECT * FROM confirmations ORDER BY confirmed_at, id');
    return rows.map((row) => toConfirmationRow(row));
  }

  /** 取某事件最近一次人工确认。 */
  getLatestConfirmation(event_fp: string): ConfirmationRow | undefined {
    const row = this.driver.get<Record<string, unknown>>(
      'SELECT * FROM confirmations WHERE event_fp = ? ORDER BY confirmed_at DESC, id DESC LIMIT 1',
      [event_fp],
    );
    return row ? toConfirmationRow(row) : undefined;
  }

  /** 人工确认条数。 */
  countConfirmations(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM confirmations')?.n ?? 0;
  }

  /**
   * 写一条**提交流水**（每一次出站提交一行）。
   *
   * 状态三档：`ok`（送到了）/ `pending`（结果未知，进待重投队列）/ `failed`（明确失败）。
   * 送不出去**也要留一行** —— 分不清「送出去了」与「以为送出去了」，
   * 事后就没法判断该不该重投。
   *
   * @param row 提交记录
   * @returns 提交记录号
   */
  writeSubmission(row: {
    event_fp: string;
    attempt?: number | undefined;
    confirmed_by?: string | undefined;
    ticket_id?: string | undefined;
    receipt_code?: string | undefined;
    request_digest?: string | undefined;
    endpoint?: string | undefined;
    status: string;
    error_code?: string | undefined;
    submitted_at: string;
  }): number {
    this.driver.run(
      `INSERT INTO submissions
         (event_fp, attempt, confirmed_by, ticket_id, receipt_code, request_digest,
          endpoint, status, error_code, submitted_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.event_fp,
        row.attempt ?? 1,
        row.confirmed_by ?? '',
        row.ticket_id ?? null,
        row.receipt_code ?? null,
        row.request_digest ?? '',
        row.endpoint ?? '',
        row.status,
        row.error_code ?? '',
        row.submitted_at,
        row.submitted_at,
      ],
    );
    const id = this.driver.get<{ id: number }>('SELECT last_insert_rowid() AS id')?.id ?? 0;

    this.audit().recordSubmit({
      event_fp: row.event_fp,
      actor: row.confirmed_by ?? 'system',
      status: row.status,
      ticket_id: row.ticket_id,
      error_code: row.error_code,
      after: {
        status: row.status,
        attempt: row.attempt ?? 1,
        ticket_id: row.ticket_id ?? null,
        error_code: row.error_code ?? null,
      },
      occurred_at: row.submitted_at,
    });

    return id;
  }

  /**
   * 记**回执**（拿到院内工单号与回执码）。
   *
   * 回执是「单子真的建出来了」的证据：只有回执码回来，
   * 这张结论单才算派出去；回执没回来 ⇒ 状态停在「结果未知」，进待重投队列。
   *
   * @param row 回执记录
   * @returns 提交记录号
   */
  recordReceipt(row: {
    event_fp: string;
    ticket_id: string;
    receipt_code: string;
    confirmed_by?: string | undefined;
    submitted_at: string;
  }): number {
    const pending = this.driver.get<{ id: number }>(
      `SELECT id FROM submissions
        WHERE event_fp = ? AND status = 'pending'
        ORDER BY submitted_at DESC, id DESC LIMIT 1`,
      [row.event_fp],
    );
    let id = 0;
    if (pending) {
      this.driver.run(
        `UPDATE submissions
            SET status = 'ok', ticket_id = ?, receipt_code = ?
          WHERE id = ?`,
        [row.ticket_id, row.receipt_code, pending.id],
      );
      id = pending.id;
    } else {
      id = this.writeSubmission({
        event_fp: row.event_fp,
        confirmed_by: row.confirmed_by,
        ticket_id: row.ticket_id,
        receipt_code: row.receipt_code,
        status: 'ok',
        submitted_at: row.submitted_at,
      });
    }

    this.audit().recordReceipt({
      event_fp: row.event_fp,
      actor: row.confirmed_by ?? 'system',
      ticket_id: row.ticket_id,
      receipt_code: row.receipt_code,
      occurred_at: row.submitted_at,
    });

    return id;
  }

  /** 提交流水列表（可按事件过滤，按提交时间排序）。 */
  listSubmissions(event_fp?: string): SubmissionRow[] {
    const rows = event_fp
      ? this.driver.all<Record<string, unknown>>(
          'SELECT * FROM submissions WHERE event_fp = ? ORDER BY submitted_at, id',
          [event_fp],
        )
      : this.driver.all<Record<string, unknown>>('SELECT * FROM submissions ORDER BY submitted_at, id');
    return rows.map((row) => toSubmissionRow(row));
  }

  /** 取某事件最近一条提交流水。 */
  getLatestSubmission(event_fp: string): SubmissionRow | undefined {
    const row = this.driver.get<Record<string, unknown>>(
      'SELECT * FROM submissions WHERE event_fp = ? ORDER BY submitted_at DESC, id DESC LIMIT 1',
      [event_fp],
    );
    return row ? toSubmissionRow(row) : undefined;
  }

  /** 提交流水条数（可按状态过滤）。 */
  countSubmissions(status?: string): number {
    const row = status
      ? this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM submissions WHERE status = ?', [status])
      : this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM submissions');
    return row?.n ?? 0;
  }

  /**
   * 写一条**模型调用元数据**（计量与版本）。
   *
   * 顺带写一条 `model_call` 审计流水：事后能答出
   * 「这条结论是哪一版提示模板出的、用了多少 token、有没有降级」。
   *
   * @param row 调用元数据
   * @returns 调用记录号
   */
  writeModelCall(row: {
    event_fp?: string | undefined;
    model: string;
    base_url_host: string;
    base_url_path: string;
    item_count: number;
    duration_ms: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    degraded: number;
    degrade_reason?: string | null | undefined;
    fatal: number;
    prompt_version: string;
    retry_count: number;
    rejected_count: number;
    http_status?: number | null | undefined;
    called_at: string;
  }): number {
    this.driver.run(
      `INSERT INTO model_calls
         (event_fp, model, base_url_host, base_url_path, item_count, duration_ms,
          prompt_tokens, completion_tokens, total_tokens, degraded, degrade_reason,
          fatal, prompt_version, retry_count, rejected_count, http_status, called_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.event_fp ?? '',
        row.model,
        row.base_url_host,
        row.base_url_path,
        row.item_count,
        row.duration_ms,
        row.prompt_tokens,
        row.completion_tokens,
        row.total_tokens,
        row.degraded,
        row.degrade_reason ?? null,
        row.fatal,
        row.prompt_version,
        row.retry_count,
        row.rejected_count,
        row.http_status ?? null,
        row.called_at,
        row.called_at,
      ],
    );
    const id = this.driver.get<{ id: number }>('SELECT last_insert_rowid() AS id')?.id ?? 0;

    this.audit().record({
      event_fp: row.event_fp ?? '*',
      action: AUDIT_ACTIONS.MODEL_CALL,
      actor: 'model',
      occurred_at: row.called_at,
      target: row.model,
      before_value: undefined,
      after_value: {
        model: row.model,
        prompt_version: row.prompt_version,
        degraded: row.degraded === 1,
        degrade_reason: row.degrade_reason ?? null,
        total_tokens: row.total_tokens,
        duration_ms: row.duration_ms,
        item_count: row.item_count,
        rejected_count: row.rejected_count,
      },
      summary:
        `模型调用：${row.model} · 模板 ${row.prompt_version} · ${row.total_tokens} token` +
        (row.degraded === 1 ? ' · 已降级' : ''),
    });

    return id;
  }

  /** 模型调用元数据列表（可按事件过滤，按调用时刻排序）。 */
  listModelCalls(event_fp?: string): ModelCallRow[] {
    const rows = event_fp
      ? this.driver.all<Record<string, unknown>>(
          'SELECT * FROM model_calls WHERE event_fp = ? ORDER BY called_at, id',
          [event_fp],
        )
      : this.driver.all<Record<string, unknown>>('SELECT * FROM model_calls ORDER BY called_at, id');
    return rows.map((row) => toModelCallRow(row));
  }

  /** 模型调用元数据条数。 */
  countModelCalls(): number {
    return this.driver.get<{ n: number }>('SELECT COUNT(*) AS n FROM model_calls')?.n ?? 0;
  }

  close(): void {
    this.driver.close();
  }
}

/** 数据库行 ⇒ 模型调用元数据。 */
function toModelCallRow(row: Record<string, unknown>): ModelCallRow {
  return {
    id: Number(row.id),
    event_fp: String(row.event_fp ?? ''),
    model: String(row.model ?? ''),
    base_url_host: String(row.base_url_host ?? ''),
    base_url_path: String(row.base_url_path ?? ''),
    item_count: Number(row.item_count ?? 0),
    duration_ms: Number(row.duration_ms ?? 0),
    prompt_tokens: Number(row.prompt_tokens ?? 0),
    completion_tokens: Number(row.completion_tokens ?? 0),
    total_tokens: Number(row.total_tokens ?? 0),
    degraded: Number(row.degraded ?? 0),
    degrade_reason:
      row.degrade_reason === null || row.degrade_reason === undefined
        ? null
        : String(row.degrade_reason),
    fatal: Number(row.fatal ?? 0),
    prompt_version: String(row.prompt_version ?? ''),
    retry_count: Number(row.retry_count ?? 0),
    rejected_count: Number(row.rejected_count ?? 0),
    http_status:
      row.http_status === null || row.http_status === undefined ? null : Number(row.http_status),
    called_at: String(row.called_at),
    created_at: String(row.created_at),
  };
}
