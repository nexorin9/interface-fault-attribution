/**
 * 出站写回的**本地台账**：幂等映射 + 待重投队列。
 *
 * ── 这两张表管什么 ───────────────────────────────────────────────────────
 *
 * | 表 | 管什么 | 丢了会怎样 |
 * |---|---|---|
 * | `outbound_dispatches` | **幂等映射**：`event_fp` → 院内工单号 | 同一件事再派一次单 ⇒ 厂商被叫来两次 |
 * | `pending_outbound` | **待重投队列**：送不出去、结果未知的结论单 | 一张结论单凭空消失 ⇒ 科室报障没人管 |
 *
 * 两张表都是**本机**的账：跨机器的幂等靠服务端按 `event_fp` 去重
 * （字段规范 `spec.md` §2.3），本机这份保证的是「**本机不重复出站**」。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * `github_ref/macro/crates/agent_session/src/domain/connection.rs` L93-117
 * （`Routes::route()`：一次请求只登记一个等待者、应答**只被消费一次**）
 * —— 源产品把「应答被消费过一次」做成协议级事实。融合后：
 * `event_fp` 就是那个「被消费过就记一笔」的凭证，本机记在
 * `outbound_dispatches` 里，**先到者赢**，后来者拿回同一个工单号。
 *
 * `github_ref/macro/services/agent_harness_service/src/runtime_commands.rs` L57-69
 * （坏消息 warn-and-continue，**不中断整批**）—— 融合后：
 * 一张结论单送不出去，**不许连带把别的结论单一起丢掉**；
 * 送不出去的那张单独进待重投队列，其余照常送达。
 */

import type { MaskHit } from '../masking.ts';

/** 一条已派单的记录（幂等映射的一行）。 */
export interface OutboundDispatchRecord {
  /** 幂等键（事件指纹；簇级派单时是簇指纹）。 */
  event_fp: string;
  /** 院内工单号。 */
  ticket_id: string;
  /** 人工确认人。 */
  confirmed_by: string;
  /** 派单时刻（ISO8601）。 */
  dispatched_at: string;
  /** 院内回执码（原样留痕）。 */
  receipt_code: string;
  /** 请求体摘要（字段排序后取哈希，用于核对「同一张单」）。 */
  request_digest: string;
  /** 累计出站次数（首次派单 = 1；重投成功 = 2，依此类推）。 */
  attempt_count: number;
}

/** 待重投队列里的一条（送不出去、结果未知的结论单）。 */
export interface PendingOutboundRecord {
  /** 队列条目号（自增）。 */
  id: number;
  /** 幂等键。 */
  event_fp: string;
  /** 请求体原文（JSON，重投时原样送回，**幂等键不变**）。 */
  payload: string;
  /** 为什么要重投（中文一句话）。 */
  reason: string;
  /** 上次失败的错误码。 */
  error_code: string;
  /** 已经重投过几次。 */
  attempts: number;
  /** 队列状态：`pending` 待重投；`resolved` 已重投成功。 */
  state: 'pending' | 'resolved';
  /** 重投成功后回填的工单号。 */
  ticket_id?: string | undefined;
  /** 入队时刻（ISO8601）。 */
  created_at: string;
  /** 最后一次更新时刻（ISO8601）。 */
  updated_at: string;
}

/**
 * 出站台账的窄接口。
 *
 * 业务层只认这个接口，不直接碰 SQLite ——
 * 换存储（内存 / SQLite）时业务代码一行不改。
 */
export interface OutboundStore {
  /** 取某幂等键已派到的工单号（没有则 `undefined`）。 */
  getDispatch(event_fp: string): OutboundDispatchRecord | undefined;
  /** 写一条派单记录（同键覆盖 —— 先到者赢）。 */
  putDispatch(record: OutboundDispatchRecord): void;
  /** 派单记录条数。 */
  countDispatches(): number;
  /** 结论单入待重投队列；同一幂等键已在队列里 ⇒ 更新原条目，不新增。 */
  enqueuePending(record: {
    event_fp: string;
    payload: string;
    reason: string;
    error_code: string;
    now: string;
  }): number;
  /** 列待重投队列（默认只列 `pending`）。 */
  listPending(state?: 'pending' | 'resolved'): PendingOutboundRecord[];
  /** 更新一条队列条目。 */
  updatePending(
    id: number,
    patch: {
      attempts?: number | undefined;
      state?: 'pending' | 'resolved' | undefined;
      ticket_id?: string | undefined;
      error_code?: string | undefined;
      reason?: string | undefined;
      now: string;
    },
  ): void;
  /** 队列条数（默认只数 `pending`）。 */
  countPending(state?: 'pending' | 'resolved'): number;
  /**
   * 写一条掩码审计（**只记类别与条数，不记原值**）。
   *
   * 出站工单是本产品**唯一离开本机**的产物，所以出站前的掩码也必须有账：
   * 「这张工单出去之前掩掉了哪几类患者明细、几条」——查得到，才叫合规。
   *
   * @param event_fp 事件指纹（簇级派单时是簇指纹）
   * @param source 掩在哪个字段上（`outbound.conclusion` / `outbound.suggested_action`）
   * @param hits 命中列表（只有类别与条数）
   * @param now 掩码时刻（ISO8601）
   */
  writeMaskAudit(
    event_fp: string,
    source: string,
    hits: readonly MaskHit[],
    now: string,
  ): void;
}

/** 内存实现（单测与演练用；进程退出即失效）。 */
export class InMemoryOutboundStore implements OutboundStore {
  private readonly dispatches = new Map<string, OutboundDispatchRecord>();
  private readonly pending = new Map<number, PendingOutboundRecord>();
  private nextId = 1;
  /** 掩码审计（内存版：进程退出即失效）。 */
  private readonly maskAudits: Array<{
    event_fp: string;
    source: string;
    category: string;
    label: string;
    count: number;
    masked_at: string;
  }> = [];

  /** 掩码审计（内存版）。 */
  listMaskAudits(): Array<{
    event_fp: string;
    source: string;
    category: string;
    label: string;
    count: number;
    masked_at: string;
  }> {
    return [...this.maskAudits];
  }

  getDispatch(event_fp: string): OutboundDispatchRecord | undefined {
    return this.dispatches.get(event_fp);
  }

  putDispatch(record: OutboundDispatchRecord): void {
    this.dispatches.set(record.event_fp, record);
  }

  countDispatches(): number {
    return this.dispatches.size;
  }

  enqueuePending(record: {
    event_fp: string;
    payload: string;
    reason: string;
    error_code: string;
    now: string;
  }): number {
    for (const [id, item] of this.pending) {
      if (item.event_fp === record.event_fp && item.state === 'pending') {
        item.payload = record.payload;
        item.reason = record.reason;
        item.error_code = record.error_code;
        item.updated_at = record.now;
        return id;
      }
    }
    const id = this.nextId;
    this.nextId += 1;
    this.pending.set(id, {
      id,
      event_fp: record.event_fp,
      payload: record.payload,
      reason: record.reason,
      error_code: record.error_code,
      attempts: 0,
      state: 'pending',
      created_at: record.now,
      updated_at: record.now,
    });
    return id;
  }

  listPending(state: 'pending' | 'resolved' = 'pending'): PendingOutboundRecord[] {
    return [...this.pending.values()]
      .filter((item) => item.state === state)
      .sort((a, b) => a.id - b.id);
  }

  updatePending(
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
    const item = this.pending.get(id);
    if (!item) return;
    if (patch.attempts !== undefined) item.attempts = patch.attempts;
    if (patch.state !== undefined) item.state = patch.state;
    if (patch.ticket_id !== undefined) item.ticket_id = patch.ticket_id;
    if (patch.error_code !== undefined) item.error_code = patch.error_code;
    if (patch.reason !== undefined) item.reason = patch.reason;
    item.updated_at = patch.now;
  }

  countPending(state: 'pending' | 'resolved' = 'pending'): number {
    return this.listPending(state).length;
  }

  writeMaskAudit(
    event_fp: string,
    source: string,
    hits: readonly MaskHit[],
    now: string,
  ): void {
    for (const hit of hits) {
      this.maskAudits.push({
        event_fp: event_fp,
        source: source,
        category: hit.category,
        label: hit.label,
        count: hit.count,
        masked_at: now,
      });
    }
  }
}

/**
 * 台账（SQLite）适配成出站台账窄接口。
 *
 * 台账侧的窄接口（`OutboundDispatchLedgerLike` / `PendingOutboundLedgerLike`）
 * 与 `src/ledger/repo.ts` 的 `Ledger` 方法一一对应。
 */
export interface OutboundDispatchLedgerLike {
  /** 取幂等映射。 */
  getOutboundDispatch(event_fp: string): OutboundDispatchRecord | undefined;
  /** 写幂等映射。 */
  putOutboundDispatch(record: OutboundDispatchRecord): void;
  /** 派单记录条数。 */
  countOutboundDispatches(): number;
  /** 结论单入队（返回条目号）。 */
  enqueuePendingOutbound(record: {
    event_fp: string;
    payload: string;
    reason: string;
    error_code: string;
    now: string;
  }): number;
  /** 列队列。 */
  listPendingOutbound(state?: 'pending' | 'resolved'): PendingOutboundRecord[];
  /** 更新队列条目。 */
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
  ): void;
  /** 队列条数。 */
  countPendingOutbound(state?: 'pending' | 'resolved'): number;
  /**
   * 写掩码审计（**只记类别与条数，不记原值**）。
   *
   * 与 `Ledger.writeMaskAuditHits` 同签名。
   */
  writeMaskAuditHits(
    event_fp: string,
    source: string,
    hits: readonly MaskHit[],
    masked_at: string,
  ): void;
}

/**
 * 把台账适配成出站台账窄接口。
 *
 * @param ledger 台账（`Ledger` 满足这个接口）
 */
export function toOutboundStore(ledger: OutboundDispatchLedgerLike): OutboundStore {
  return {
    getDispatch: (event_fp) => ledger.getOutboundDispatch(event_fp),
    putDispatch: (record) => ledger.putOutboundDispatch(record),
    countDispatches: () => ledger.countOutboundDispatches(),
    enqueuePending: (record) => ledger.enqueuePendingOutbound(record),
    listPending: (state) => ledger.listPendingOutbound(state),
    updatePending: (id, patch) => ledger.updatePendingOutbound(id, patch),
    countPending: (state) => ledger.countPendingOutbound(state),
    writeMaskAudit: (event_fp, source, hits, now) =>
      ledger.writeMaskAuditHits(event_fp, source, hits, now),
  };
}
