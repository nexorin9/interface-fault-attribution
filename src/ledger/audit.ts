/**
 * 归因审计流水（写回与闭环④ · 任务 33）。
 *
 * ── 这层管什么 ──────────────────────────────────────────────────────────
 *
 * 台账里存的是**事实**（事件、证据行、归属边、判定、确认人、回执号）。
 * 审计流水存的是**过程**：谁、什么时候、把哪个东西从哪个值改成了哪个值。
 *
 * 两者分开，是因为用途不同：
 *
 * | | 台账事实 | 审计流水 |
 * |---|---|---|
 * | 回答 | 现在是什么状态 | 当时是怎么变成这样的 |
 * | 典型问题 | 这张单派出去了吗 | 谁在什么时候点头的？机器原判是什么？ |
 * | 面向 | 值班工程师日常看 | 飞检 / 内审 / 事后复盘 |
 *
 * ── 为什么必须记「前后值」 ──────────────────────────────────────────────
 *
 * 只记动作名（「复核过」「提交过」）答不上飞检最常问的那句：
 * 「**这个事件的判定是谁在什么时候从哪个值改成哪个值的**」。
 * 记下 before / after 才答得上。
 *
 * ── 七类关键动作 ────────────────────────────────────────────────────────
 *
 * | 动作码 | 中文 | 什么时候记 |
 * |---|---|---|
 * | `attribution` | 归因 | 归属边建立（事件 ↔ 业务单号） |
 * | `review` | 复核 | 人工复核改判（机器原判一并留痕） |
 * | `confirm` | 确认 | 人工逐条勾选确认（确认人 + 勾中/排除的单号） |
 * | `submit` | 提交 | 出站提交动作（送出去 / 进待重投 / 失败） |
 * | `receipt` | 回执 | 拿到院内工单号与回执码 |
 * | `recompute` | 重算 | 状态变更触发的重算（结论变了才记） |
 * | `degrade` | 降级 | 模型不可达转入规则对账 |
 *
 * 另有三辅助动作：`routing`（路由判定写入）、`state_change`（工作流状态迁移）、
 * `dispatch`（派单幂等映射写入）。
 *
 * ── 审计写失败怎么办 ────────────────────────────────────────────────────
 *
 * **抛错，让它把这次业务写回一起回滚。**
 *
 * 源产品的做法是坏消息 warn-and-continue（`runtime_commands.rs` L60 / L67）；
 * 但那说的是「一条坏消息不该中断整批」，不是「**记不上账的事可以当没发生过**」。
 * 这里选严的一边：审计流水写不进去 ⇒ 这次动作**不算发生过** ⇒ 业务写回一起回滚，
 * 让人重试 —— 而不是留一笔没有账的动作。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * `github_ref/macro/crates/agent_session/src/domain/connection.rs` 文件头 L18-19：
 *
 * > Every inbound frame is logged to a session's transcript, which is that
 * > session's durable history, so a misrouted frame is not a delivery bug but
 * > a corrupted record.
 *
 * —— 源产品把每一帧收进会话的**持久历史**，因为「归错了」等于「记录损坏」。
 * 融合后：归因台账是这次故障的持久历史，`audit_log` 是它的**流水**；
 * 一次归属、一次复核、一次提交都要留下「谁改的、从什么改成什么」，
 * 否则事后无法区分「记录损坏」与「本来就那样」。
 */

/** 审计动作码。 */
export const AUDIT_ACTIONS = {
  /** 归因：建立事件 ↔ 业务单号归属边。 */
  ATTRIBUTION: 'attribution',
  /** 路由判定写入（归属判定本身的结果）。 */
  ROUTING: 'routing',
  /** 复核：人工改判。 */
  REVIEW: 'review',
  /** 确认：人工逐条勾选确认。 */
  CONFIRM: 'confirm',
  /** 提交：出站提交动作。 */
  SUBMIT: 'submit',
  /** 回执：拿到院内工单号 / 回执码。 */
  RECEIPT: 'receipt',
  /** 重算：状态变更触发重算。 */
  RECOMPUTE: 'recompute',
  /** 降级：模型不可达，转规则对账。 */
  DEGRADE: 'degrade',
  /** 工作流状态迁移。 */
  STATE_CHANGE: 'state_change',
  /** 派单幂等映射写入。 */
  DISPATCH: 'dispatch',
  /** 崩溃恢复。 */
  RECOVERY: 'recovery',
  /** 模型调用（计量与版本元数据）。 */
  MODEL_CALL: 'model_call',
} as const;

/** 审计动作码。 */
export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

/** 任务 33 点名必须有的七类关键动作。 */
export const REQUIRED_AUDIT_ACTIONS: readonly AuditAction[] = [
  AUDIT_ACTIONS.ATTRIBUTION,
  AUDIT_ACTIONS.REVIEW,
  AUDIT_ACTIONS.CONFIRM,
  AUDIT_ACTIONS.SUBMIT,
  AUDIT_ACTIONS.RECEIPT,
  AUDIT_ACTIONS.RECOMPUTE,
  AUDIT_ACTIONS.DEGRADE,
];

/** 动作码 → 中文标签（CLI 与导出用）。 */
export const AUDIT_ACTION_LABELS: Readonly<Record<AuditAction, string>> = {
  [AUDIT_ACTIONS.ATTRIBUTION]: '归因',
  [AUDIT_ACTIONS.ROUTING]: '路由判定',
  [AUDIT_ACTIONS.REVIEW]: '复核',
  [AUDIT_ACTIONS.CONFIRM]: '确认',
  [AUDIT_ACTIONS.SUBMIT]: '提交',
  [AUDIT_ACTIONS.RECEIPT]: '回执',
  [AUDIT_ACTIONS.RECOMPUTE]: '重算',
  [AUDIT_ACTIONS.DEGRADE]: '降级',
  [AUDIT_ACTIONS.STATE_CHANGE]: '状态迁移',
  [AUDIT_ACTIONS.DISPATCH]: '派单',
  [AUDIT_ACTIONS.RECOVERY]: '恢复',
  [AUDIT_ACTIONS.MODEL_CALL]: '模型调用',
};

/** 一条审计流水。 */
export interface AuditEntry {
  /** 自增号。 */
  id: number;
  /** 事件指纹（审计流水挂在事件上）。 */
  event_fp: string;
  /** 动作码。 */
  action: AuditAction;
  /** 操作者（人名 / `machine` / `system`）。 */
  actor: string;
  /** 动作发生时刻（ISO8601）。 */
  occurred_at: string;
  /** 关联对象（业务单号 / 工单号 / 规则编号……）。 */
  target: string;
  /** 变更前值（JSON 文本；无变更前时为空串）。 */
  before_value: string;
  /** 变更后值（JSON 文本）。 */
  after_value: string;
  /** 一句话摘要（人读）。 */
  summary: string;
  /** 落库时刻（ISO8601）。 */
  created_at: string;
}

/** 写审计用的窄接口（两个 SQLite 驱动都满足）。 */
export interface AuditSink {
  run(sql: string, params?: readonly unknown[]): void;
  get<T>(sql: string, params?: readonly unknown[]): T | undefined;
  all<T>(sql: string, params?: readonly unknown[]): T[];
}

/** 一条待写入的审计流水。 */
export interface AuditRowInput {
  event_fp: string;
  action: AuditAction;
  actor: string;
  occurred_at: string;
  target?: string | undefined;
  before_value?: unknown;
  after_value?: unknown;
  summary: string;
}

/**
 * 把任意值序列化成审计用的 JSON 文本。
 *
 * `undefined` ⇒ 空串（**没有前后值**）；其余一律 JSON。
 *
 * @param value 待序列化值
 */
export function serializeAuditValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * 解析审计里的 JSON 文本（解不开就当空对象，不让一条脏记录挡住整条流水）。
 *
 * @param raw 原始文本
 */
export function parseAuditValue(raw: string | null | undefined): Record<string, unknown> {
  if (raw === null || raw === undefined || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { value: raw };
  }
}

/**
 * 写一条审计流水，返回自增号。
 *
 * **写不进去就抛错**（见文件头「审计写失败怎么办」）。
 *
 * @param sink 台账
 * @param row 待写入行
 */
export function insertAuditRow(sink: AuditSink, row: AuditRowInput): number {
  sink.run(
    `INSERT INTO audit_log
       (event_fp, action, actor, occurred_at, target, before_value, after_value, summary, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.event_fp,
      row.action,
      row.actor,
      row.occurred_at,
      row.target ?? '',
      serializeAuditValue(row.before_value),
      serializeAuditValue(row.after_value),
      row.summary,
      row.occurred_at,
    ],
  );
  return sink.get<{ id: number }>('SELECT last_insert_rowid() AS id')?.id ?? 0;
}

/** 审计查询过滤条件。 */
export interface AuditQueryFilter {
  /** 按事件指纹过滤。 */
  event_fp?: string | undefined;
  /** 按动作码过滤。 */
  action?: AuditAction | undefined;
  /** 起始时刻（含）。 */
  from?: string | undefined;
  /** 结束时刻（含）。 */
  to?: string | undefined;
  /** 最多返回条数。 */
  limit?: number | undefined;
}

/**
 * 列审计流水（按发生顺序）。
 *
 * @param sink 台账
 * @param filter 过滤条件
 */
export function listAuditEntries(sink: AuditSink, filter: AuditQueryFilter = {}): AuditEntry[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.event_fp !== undefined && filter.event_fp !== '') {
    clauses.push('event_fp = ?');
    params.push(filter.event_fp);
  }
  if (filter.action !== undefined) {
    clauses.push('action = ?');
    params.push(filter.action);
  }
  if (filter.from !== undefined && filter.from !== '') {
    clauses.push('occurred_at >= ?');
    params.push(filter.from);
  }
  if (filter.to !== undefined && filter.to !== '') {
    clauses.push('occurred_at <= ?');
    params.push(filter.to);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = filter.limit !== undefined && filter.limit > 0 ? `LIMIT ${Math.floor(filter.limit)}` : '';
  const rows = sink.all<Record<string, unknown>>(
    `SELECT * FROM audit_log ${where} ORDER BY occurred_at, id ${limit}`.trim(),
    params,
  );
  return rows.map((row) => toAuditEntry(row));
}

/** 把数据库行转成审计流水对象。 */
function toAuditEntry(row: Record<string, unknown>): AuditEntry {
  return {
    id: Number(row.id),
    event_fp: String(row.event_fp),
    action: String(row.action) as AuditAction,
    actor: String(row.actor ?? ''),
    occurred_at: String(row.occurred_at),
    target: String(row.target ?? ''),
    before_value: String(row.before_value ?? ''),
    after_value: String(row.after_value ?? ''),
    summary: String(row.summary ?? ''),
    created_at: String(row.created_at),
  };
}

/**
 * 数审计流水条数（可按动作码过滤）。
 *
 * @param sink 台账
 * @param action 动作码
 */
export function countAuditEntries(sink: AuditSink, action?: AuditAction): number {
  if (action !== undefined) {
    return sink.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?', [action])?.n ?? 0;
  }
  return sink.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log')?.n ?? 0;
}

/**
 * 按动作码统计审计流水条数（CLI 的「这段时间都发生了什么」）。
 *
 * @param sink 台账
 */
export function countAuditByAction(sink: AuditSink): Record<string, number> {
  const rows = sink.all<{ action: string; n: number }>(
    'SELECT action, COUNT(*) AS n FROM audit_log GROUP BY action ORDER BY action',
  );
  const result: Record<string, number> = {};
  for (const row of rows) result[String(row.action)] = Number(row.n);
  return result;
}

/**
 * 审计流水门面。
 *
 * 业务层只认这个类，不直接拼 SQL。
 */
export class AuditTrail {
  private readonly sink: AuditSink;

  constructor(sink: AuditSink) {
    this.sink = sink;
  }

  /** 写一条审计流水。 */
  record(row: AuditRowInput): number {
    return insertAuditRow(this.sink, row);
  }

  /** 归因：建立归属边。 */
  recordAttribution(row: {
    event_fp: string;
    actor: string;
    business_key: string;
    before?: unknown;
    after?: unknown;
    occurred_at: string;
  }): number {
    return this.record({
      event_fp: row.event_fp,
      action: AUDIT_ACTIONS.ATTRIBUTION,
      actor: row.actor,
      occurred_at: row.occurred_at,
      target: row.business_key,
      before_value: row.before,
      after_value: row.after ?? { business_key: row.business_key },
      summary: `归属到业务单号 ${row.business_key}`,
    });
  }

  /** 复核：人工改判（机器原判进 before）。 */
  recordReview(row: {
    event_fp: string;
    actor: string;
    before?: unknown;
    after?: unknown;
    summary: string;
    occurred_at: string;
  }): number {
    return this.record({
      event_fp: row.event_fp,
      action: AUDIT_ACTIONS.REVIEW,
      actor: row.actor,
      occurred_at: row.occurred_at,
      target: row.event_fp,
      before_value: row.before,
      after_value: row.after,
      summary: row.summary,
    });
  }

  /** 确认：人工逐条勾选。 */
  recordConfirm(row: {
    event_fp: string;
    actor: string;
    selected: readonly string[];
    excluded: readonly string[];
    permit_fingerprint: string;
    occurred_at: string;
  }): number {
    return this.record({
      event_fp: row.event_fp,
      action: AUDIT_ACTIONS.CONFIRM,
      actor: row.actor,
      occurred_at: row.occurred_at,
      target: row.permit_fingerprint,
      before_value: { confirmed_by: '' },
      after_value: {
        confirmed_by: row.actor,
        selected: [...row.selected],
        excluded: [...row.excluded],
        permit_fingerprint: row.permit_fingerprint,
      },
      summary: `确认 ${row.selected.length} 笔、排除 ${row.excluded.length} 笔（许可 ${row.permit_fingerprint}）`,
    });
  }

  /** 提交：出站提交动作。 */
  recordSubmit(row: {
    event_fp: string;
    actor: string;
    status: string;
    ticket_id?: string | undefined;
    error_code?: string | undefined;
    before?: unknown;
    after?: unknown;
    occurred_at: string;
  }): number {
    return this.record({
      event_fp: row.event_fp,
      action: AUDIT_ACTIONS.SUBMIT,
      actor: row.actor,
      occurred_at: row.occurred_at,
      target: row.ticket_id ?? row.event_fp,
      before_value: row.before,
      after_value: row.after ?? { status: row.status, ticket_id: row.ticket_id ?? null },
      summary:
        row.status === 'ok'
          ? `提交成功（工单 ${row.ticket_id ?? '未知'}）`
          : `提交未完成（${row.status}${row.error_code ? ` · ${row.error_code}` : ''}）`,
    });
  }

  /** 回执：拿到院内工单号与回执码。 */
  recordReceipt(row: {
    event_fp: string;
    actor: string;
    ticket_id: string;
    receipt_code: string;
    before?: unknown;
    after?: unknown;
    occurred_at: string;
  }): number {
    return this.record({
      event_fp: row.event_fp,
      action: AUDIT_ACTIONS.RECEIPT,
      actor: row.actor,
      occurred_at: row.occurred_at,
      target: row.ticket_id,
      before_value: row.before ?? { ticket_id: null, receipt_code: '' },
      after_value: row.after ?? { ticket_id: row.ticket_id, receipt_code: row.receipt_code },
      summary: `收到回执：工单 ${row.ticket_id}（回执码 ${row.receipt_code}）`,
    });
  }

  /** 重算：状态变更触发的重算。 */
  recordRecompute(row: {
    event_fp: string;
    actor: string;
    before?: unknown;
    after?: unknown;
    summary: string;
    occurred_at: string;
  }): number {
    return this.record({
      event_fp: row.event_fp,
      action: AUDIT_ACTIONS.RECOMPUTE,
      actor: row.actor,
      occurred_at: row.occurred_at,
      target: row.event_fp,
      before_value: row.before,
      after_value: row.after,
      summary: row.summary,
    });
  }

  /** 降级：模型不可达转规则对账。 */
  recordDegrade(row: {
    event_fp: string;
    actor: string;
    reason: string;
    diff_count?: number | undefined;
    after?: unknown;
    occurred_at: string;
  }): number {
    return this.record({
      event_fp: row.event_fp,
      action: AUDIT_ACTIONS.DEGRADE,
      actor: row.actor,
      occurred_at: row.occurred_at,
      target: row.reason,
      before_value: { degraded: false },
      after_value: row.after ?? { degraded: true, reason: row.reason, diff_count: row.diff_count ?? 0 },
      summary: `转入降级对账（原因 ${row.reason}${row.diff_count === undefined ? '' : ` · 差异 ${row.diff_count} 处`}）`,
    });
  }

  /** 状态迁移。 */
  recordStateChange(row: {
    event_fp: string;
    actor: string;
    from_state: string;
    to_state: string;
    summary: string;
    occurred_at: string;
  }): number {
    return this.record({
      event_fp: row.event_fp,
      action: AUDIT_ACTIONS.STATE_CHANGE,
      actor: row.actor,
      occurred_at: row.occurred_at,
      target: row.to_state,
      before_value: { state: row.from_state },
      after_value: { state: row.to_state },
      summary: row.summary,
    });
  }

  /** 派单幂等映射写入。 */
  recordDispatch(row: {
    event_fp: string;
    actor: string;
    ticket_id: string;
    before?: unknown;
    after?: unknown;
    occurred_at: string;
  }): number {
    return this.record({
      event_fp: row.event_fp,
      action: AUDIT_ACTIONS.DISPATCH,
      actor: row.actor,
      occurred_at: row.occurred_at,
      target: row.ticket_id,
      before_value: row.before,
      after_value: row.after ?? { ticket_id: row.ticket_id },
      summary: `派单幂等映射写入：${row.ticket_id}`,
    });
  }

  /** 列审计流水。 */
  list(filter: AuditQueryFilter = {}): AuditEntry[] {
    return listAuditEntries(this.sink, filter);
  }

  /** 数审计流水条数。 */
  count(action?: AuditAction): number {
    return countAuditEntries(this.sink, action);
  }

  /** 按动作码统计。 */
  countByAction(): Record<string, number> {
    return countAuditByAction(this.sink);
  }
}

/**
 * 审计流水的中文描述（CLI 一行式输出）。
 *
 * @param entry 审计流水
 */
export function describeAuditEntry(entry: AuditEntry): string {
  const label = AUDIT_ACTION_LABELS[entry.action] ?? entry.action;
  const actor = entry.actor.trim() === '' ? '未署名' : entry.actor;
  const target = entry.target.trim() === '' ? '' : ` · ${entry.target}`;
  return `${entry.occurred_at} · ${label} · ${actor}${target} · ${entry.summary}`;
}
