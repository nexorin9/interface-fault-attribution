/**
 * 崩溃恢复（写回与闭环④ · 任务 33）。
 *
 * ── 恢复什么 ────────────────────────────────────────────────────────────
 *
 * 桌面常驻小工具最怕的不是「算错」，是**「算着算着被杀了」**：
 * 夜班批量归因跑到一半，机器重启 / 进程被回收 / 断电。
 * 恢复要回答两个问题：
 *
 * 1. **已经落库的东西还在不在？** —— 在，而且边与状态都没写歪；
 * 2. **没落库的在途项去哪了？** —— 进待处理队列，不丢。
 *
 * ── 三条恢复纪律 ────────────────────────────────────────────────────────
 *
 * 1. **已提交的必须还在**：台账开 WAL + `synchronous = FULL`，
 *    进程被 `SIGKILL` 之后重启，已提交的事务照样读得出来。
 * 2. **没提交的绝不装作提交了**：在途项落 `pending_ingest` / `pending_outbound`，
 *    重启后重新入队，**由人决定要不要重跑**（重跑有幂等键，不会重复派单）。
 * 3. **恢复本身也留痕**：恢复动作写一条 `recovery` 审计流水 ——
 *    「昨天那次是崩了恢复过的」这件事本身要能查。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * `github_ref/macro/crates/agent_session/src/domain/connection.rs` 文件头 L18-19：
 *
 * > Every inbound frame is logged to a session's transcript, which is that
 * > session's durable history, so a misrouted frame is not a delivery bug but
 * > a corrupted record.
 *
 * —— 源产品把每一帧收进会话的**持久历史**：历史没了 ⇒ 记录损坏。
 * 融合后：归因台账就是这次故障的持久历史；崩溃恢复的第一职责是
 * **保证这份历史不丢一半**（已提交的在、没提交的不假装在）。
 *
 * `github_ref/macro/crates/agent_session/src/domain/connection.rs` L43-48
 * （`SESSION_INBOUND_BUFFER`：「Bounded rather than lossy on purpose」——
 * 有界而非丢弃）：融合后：待处理队列**有界**，宁可慢也不丢证据。
 */

import { AUDIT_ACTIONS, type AuditEntry } from './audit.ts';
import type { Ledger, PendingIngestRow } from './repo.ts';

/** 恢复结果。 */
export interface RecoveryReport {
  /** 台账完整性检查结果（`ok` 表示没坏）。 */
  integrity: string;
  /** 恢复回来的事件数。 */
  events: number;
  /** 恢复回来的归属边数。 */
  attributions: number;
  /** 恢复回来的证据行数。 */
  evidence_refs: number;
  /** 恢复回来的工作流状态数。 */
  workflow_states: number;
  /** 恢复回来的审计流水条数。 */
  audit_entries: number;
  /** 待处理（入站）项数 —— 重启后要重新入队的。 */
  pending_ingest: number;
  /** 待处理（出站）项数 —— 送不出去、结果未知的结论单。 */
  pending_outbound: number;
  /** 还在降级态、等人工判读的事件数。 */
  degraded_pending: number;
  /** 待重新入队的入站项（逐条）。 */
  requeue_inbox: PendingIngestRow[];
  /** 恢复动作本身的审计流水。 */
  audit: AuditEntry[];
}

/** 恢复选项。 */
export interface RecoveryOptions {
  /** 恢复时刻（ISO8601；缺省取当前时间）。 */
  now?: string | undefined;
  /** 是否把恢复动作写进审计流水（默认写）。 */
  audit?: boolean | undefined;
}

/**
 * 查台账完整性。
 *
 * @param ledger 台账
 */
export function checkIntegrity(ledger: Ledger): string {
  return ledger.integrityCheck();
}

/**
 * 执行崩溃恢复。
 *
 * @param ledger 台账
 * @param options 恢复选项
 */
export function recoverLedger(ledger: Ledger, options: RecoveryOptions = {}): RecoveryReport {
  const now = options.now ?? new Date().toISOString();
  const requeueInbox = ledger.listPendingIngest();

  const report: RecoveryReport = {
    integrity: checkIntegrity(ledger),
    events: ledger.countEvents(),
    attributions: ledger.countAttributions(),
    evidence_refs: ledger.countEvidenceRefs(),
    workflow_states: ledger.countWorkflowStates(),
    audit_entries: ledger.countAuditEntries(),
    pending_ingest: requeueInbox.length,
    pending_outbound: ledger.countPendingOutbound('pending'),
    degraded_pending: ledger.countDegradations('degraded'),
    requeue_inbox: requeueInbox,
    audit: [],
  };

  if (options.audit !== false) {
    const id = ledger.audit().record({
      event_fp: '*',
      action: AUDIT_ACTIONS.RECOVERY,
      actor: 'system',
      occurred_at: now,
      target: 'ledger',
      before_value: undefined,
      after_value: {
        integrity: report.integrity,
        events: report.events,
        attributions: report.attributions,
        pending_ingest: report.pending_ingest,
        pending_outbound: report.pending_outbound,
      },
      summary:
        `崩溃恢复检查：事件 ${report.events} · 归属边 ${report.attributions} · ` +
        `待处理 入站 ${report.pending_ingest} / 出站 ${report.pending_outbound}`,
    });
    report.audit = ledger.listAuditEntries({ action: AUDIT_ACTIONS.RECOVERY }).slice(-1);
    if (id === 0) report.audit = [];
  }

  return report;
}

/**
 * 恢复报告的中文摘要（CLI 一行式输出）。
 *
 * @param report 恢复报告
 */
export function describeRecovery(report: RecoveryReport): string {
  return (
    `[恢复] 完整性 ${report.integrity} · 事件 ${report.events} · 归属边 ${report.attributions} · ` +
    `证据行 ${report.evidence_refs} · 工作流状态 ${report.workflow_states} · 审计流水 ${report.audit_entries} · ` +
    `待处理 入站 ${report.pending_ingest} / 出站 ${report.pending_outbound} · 降级待判读 ${report.degraded_pending}`
  );
}
