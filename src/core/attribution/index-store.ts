import type {
  AttributionRow,
  BusinessKeyRow,
  DisambiguationReviewRow,
  EventStateRow,
  TicketRow,
} from '../../ledger/repo.ts';
import { normalizeErrorCode } from '../fingerprint/normalize.ts';
import type { EvidenceRef, FailureEvent, RouteVerdict } from '../types.ts';
import {
  decideManualSelection,
  parseReviewCandidates,
  toReviewCandidates,
  type DisambiguationResult,
  type ManualSelectionRejection,
} from './disambiguate.ts';
import { businessKeyKind } from './key-extract.ts';

/**
 * 归属索引引擎③ —— 四类对象与双向边（事件 ↔ 证据行 ↔ 业务单号 ↔ 工单）。
 *
 * 一次接口故障在索引里被拆成四类对象：
 *
 * | 对象 | 键 | 说明 |
 * |---|---|---|
 * | 事件 | `event_fp` | 一次失败调用 = 一个事件（幂等键） |
 * | 证据行 | `文件名:行号` | 原始日志行，可点回 |
 * | 业务单号 | `business_key` | 受影响的业务单据 |
 * | 工单 | `ticket_id` | 已派单的院内工单 |
 *
 * 三条边把它们连起来：**事件 ↔ 证据行**（证据行是事件的持久历史）、
 * **事件 ↔ 业务单号**（归属边）、**事件 ↔ 工单**（派单边）。
 *
 * ── 两条硬规则 ────────────────────────────────────────────────────────
 *
 * 1. **孤儿事件只计数不建归属边**。判为 `orphan` / `ambiguous` / `reject` 的事件
 *    仍落事件行与证据行（人得能点回原始日志行才有得判读），
 *    但**不写归属边、不建业务单号对象**：挂错单的代价高于多一条待人工。
 * 2. **边链写入原子**。一次归属要么整条边链写成功，要么整条不写，
 *    不得留下半截归属边。
 *
 * ── 与参考实现的语义对应（任务 8 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 *
 * 1. `Routes` L67-74：
 *    「Which session each in-flight request and live ACP session belongs to.
 *    Separate from the connection so the rules can be exercised directly.」
 *    —— 源产品把**归属规则**与**连接/收发**分开，规则因此能脱离 socket 直接单测。
 *    融合后：四类对象与三条边独立成 `IndexStore`，取数层（投递目录 / 只读视图 / 工单历史）
 *    只负责把对象喂进来，归属规则不用碰 socket 就能测。
 *
 * 2. 文件头 L18-19：
 *    「Every inbound frame is logged to a session's transcript, which is that
 *    session's durable history, so a misrouted frame is not a delivery bug
 *    but a corrupted record.」
 *    —— 源产品把「写错归属」定性为**记录损坏**而不是投递故障。
 *    融合后：半截归属边同样是损坏的记录（界面上会显示「这张单受影响了」，
 *    而底下证据只写了一半），因此整条边链包在一个事务里，写到一半出错就整体回滚。
 *
 * 3. `Routes::route()` L98-121：
 *    路由按帧上带的那一个标识（`response_id` / `sessionId`）决定它归谁。
 *    融合后：**反查路径②**按证据行定位串决定这条证据属于哪个事件，
 *    **反查路径①**按业务单号决定哪些事件命中了它，**反查路径③**按 `event_fp` 取整条链。
 *
 * 4. `acp_session_of()` L125-138：
 *    「Read out of the raw params rather than by deserializing each request type」
 *    —— 只读那一个字段，不做全量反序列化。
 *    融合后：反查按 `locator` 精确匹配即可，不必把整段日志重新解析一遍。
 *
 * 5. 文件头 L5-7：「holds the handshake result for sessions that bind long after
 *    it completed」—— 会话可以在握手完成很久之后才绑定。
 *    融合后：**工单可以晚于事件绑定**（事件先入库，派单成功后回填工单号）。
 */

/** 归属索引依赖的持久化窄接口（由 `src/ledger/repo.ts` 的 `Ledger` 实现）。 */
export interface AttributionRepository {
  transaction<T>(fn: () => T): T;
  writeEvent(event: FailureEvent, nowIso: string): void;
  writeEvidenceRefs(event_fp: string, refs: readonly EvidenceRef[], nowIso?: string): void;
  writeEventState(
    event_fp: string,
    verdict: RouteVerdict,
    reason: string,
    reason_code: string | undefined,
    nowIso: string,
  ): void;
  writeBusinessKey(business_key: string, key_kind: string, nowIso: string): void;
  writeAttribution(event_fp: string, business_key: string, verdict: RouteVerdict, nowIso: string): void;
  linkTicket(
    ticket: { ticket_id: string; interface_code: string; error_code: string; external_ref?: string | undefined },
    event_fp: string,
    nowIso: string,
  ): void;
  getEvent(event_fp: string): FailureEvent | undefined;
  getEventState(event_fp: string): EventStateRow | undefined;
  listBusinessKeysByEventFp(event_fp: string): string[];
  listAttributionsByBusinessKey(business_key: string): AttributionRow[];
  listEventFpsByEvidenceLocator(locator: string): string[];
  getTicketByEventFp(event_fp: string): TicketRow | undefined;
  listTicketIdsByBusinessKey(business_key: string): string[];
  getBusinessKeyObject(business_key: string): BusinessKeyRow | undefined;
  countEvents(): number;
  countEvidenceRefs(): number;
  countAttributions(): number;
  countBusinessKeys(): number;
  countTickets(): number;
  countOrphanEvents(): number;
  countByVerdict(): Record<string, number>;
  writeDisambiguationReview(row: {
    event_fp: string;
    interface_code: string;
    occurred_at: string;
    verdict: string;
    report: string;
    candidates: string;
    created_at: string;
    updated_at: string;
  }): void;
  resolveDisambiguationReview(
    event_fp: string,
    resolution: { business_key: string; resolved_by: string; resolved_at: string; mode: string },
  ): void;
  getDisambiguationReview(event_fp: string): DisambiguationReviewRow | undefined;
}

/** 一条归因链：四类对象在索引里的汇合视图。 */
export interface AttributionChain {
  event_fp: string;
  interface_code: string;
  request_serial?: string | undefined;
  occurred_at: string;
  verdict: RouteVerdict;
  reason: string;
  reason_code?: string | undefined;
  /** 命中的业务单号（歧义 / 孤儿 / 拒判恒为空）。 */
  business_keys: string[];
  /** 证据行定位串（`文件名:行号`）。 */
  evidence_locators: string[];
  /** 已挂的工单号。 */
  ticket_id?: string | undefined;
}

/** 业务单号对象视图：单号本身 + 它牵出的事件与工单。 */
export interface BusinessKeyView extends BusinessKeyRow {
  /** 命中它的全部事件。 */
  event_fps: string[];
  /** 牵出的工单。 */
  ticket_ids: string[];
}

/** 索引计数。 */
export interface IndexCounts {
  events: number;
  evidence_refs: number;
  /** 归属边条数（事件 ↔ 业务单号）。 */
  attributions: number;
  business_keys: number;
  tickets: number;
  /** 孤儿事件数：判为 orphan 且没有归属边。 */
  orphans: number;
  by_verdict: Record<string, number>;
}

/** 写一条事件时的输入。 */
export interface RecordInput {
  event: FailureEvent;
  verdict: RouteVerdict;
  reason: string;
  reason_code?: string | undefined;
  /**
   * 确认归属的业务单号。
   *
   * 只有 `verdict === 'settled'` 才会真的建归属边；其余判定一律忽略本字段。
   */
  business_keys?: readonly string[] | undefined;
  /** 单号种类（结算单 / 检验申请单 / 打印任务号…），用于业务单号对象台账。 */
  key_kinds?: Readonly<Record<string, string>> | undefined;
  /** 已派单的工单；缺省表示尚未派单（可事后用 `attachTicket` 补挂）。 */
  ticket?:
    | { ticket_id: string; external_ref?: string | undefined; interface_code?: string | undefined; error_code?: string | undefined }
    | undefined;
}

/** 人工判读回写的产出。 */
export interface ManualSelectionOutcome {
  /** 是否成功。 */
  ok: boolean;
  /** 被拒原因码（`ok === false` 时有值）。 */
  code?: ManualSelectionRejection | undefined;
  /** 中文说明，界面直接显示。 */
  message?: string | undefined;
  /** 幂等命中：同一单号已选定过，本次不重复写。 */
  idempotent?: boolean | undefined;
  /** 判读后的归属链。 */
  chain?: AttributionChain | undefined;
  /** 判读时间。 */
  resolved_at?: string | undefined;
}

/** 归属索引。 */
export class IndexStore {
  private readonly repo: AttributionRepository;
  private readonly now: () => string;

  /**
   * @param repo 持久化窄接口（通常是 `Ledger`）
   * @param options 落库时间源（测试可注入固定值）
   */
  constructor(repo: AttributionRepository, options: { now?: () => string } = {}) {
    this.repo = repo;
    this.now = options.now ?? ((): string => new Date().toISOString());
  }

  /**
   * 记一条事件及其边链。
   *
   * 整条边链（事件行 → 证据行 → 判定 → 业务单号 → 归属边 → 工单边）
   * 在**一个事务**里写完：任何一步失败 ⇒ 整体回滚 ⇒ 不留半截归属边。
   *
   * 幂等：同一 `event_fp` 重复记（日志被重复投递、进程重跑）不会产生重复的边。
   *
   * @param input 事件与判定
   */
  record(input: RecordInput): AttributionChain {
    const now = this.now();
    const event = input.event;
    // 只有 settled 才建归属边；孤儿 / 歧义 / 拒判只计数。
    const keys =
      input.verdict === 'settled' ? [...new Set(input.business_keys ?? [])] : [];

    this.repo.transaction(() => {
      this.repo.writeEvent(event, now);
      this.repo.writeEvidenceRefs(event.event_fp, event.evidence_refs, now);
      this.repo.writeEventState(
        event.event_fp,
        input.verdict,
        input.reason,
        input.reason_code,
        now,
      );

      for (const key of keys) {
        const kind = input.key_kinds?.[key] ?? 'unknown';
        this.repo.writeBusinessKey(key, kind, now);
        this.repo.writeAttribution(event.event_fp, key, input.verdict, now);
      }

      if (input.ticket) {
        this.linkTicketInTransaction(event.event_fp, input.ticket, now);
      }
    });

    const chain = this.lookupByEventFp(event.event_fp);
    if (!chain) {
      throw new Error(`事件 ${event.event_fp} 落库后反查不到，索引写入异常`);
    }
    return chain;
  }

  /**
   * 记一条孤儿事件：落事件行、证据行与判定，**不建归属边**。
   *
   * @param event 失败事件
   * @param reason 人类可读理由
   * @param reason_code 拒判 / 孤儿原因码
   */
  recordOrphan(event: FailureEvent, reason: string, reason_code?: string | undefined): AttributionChain {
    return this.record({ event, verdict: 'orphan', reason, reason_code });
  }

  /**
   * 给已入库的事件补挂工单（派单成功后才拿到工单号）。
   *
   * 规则：一事件一工单；同一张工单重复挂同一事件是幂等的；
   * 一张工单只覆盖同一接口编码 + 同一归一化错误码的事件。
   *
   * @param event_fp 事件指纹
   * @param ticket 工单对象
   */
  attachTicket(
    event_fp: string,
    ticket: {
      ticket_id: string;
      external_ref?: string | undefined;
      interface_code?: string | undefined;
      error_code?: string | undefined;
    },
  ): AttributionChain {
    const now = this.now();
    this.repo.transaction(() => {
      this.linkTicketInTransaction(event_fp, ticket, now);
    });
    const chain = this.lookupByEventFp(event_fp);
    if (!chain) throw new Error(`事件 ${event_fp} 不存在，无法挂工单`);
    return chain;
  }

  /**
   * 记一条歧义消解复核（归属索引引擎⑥）。
   *
   * 落库内容：候选集合、逐条得分与各自证据行、闸门说明。
   * **判读结果（选定谁、谁判的、何时判的）不被重跑覆盖** ——
   * 日志重复投递、进程重跑都会重写候选集合，但人工判读只能写一次。
   *
   * 收敛成功（`verdict === 'converged'`）时**顺带落归属边**：
   * 确定性打分已经定下了唯一主人，这条边链与人工判读写回是同一种形状。
   *
   * R5 提醒：收敛写回前，调用方须确认该请求未被别的事件认领
   * （一次性认领在 ingest 阶段处理，见 `claim.ts`）。
   *
   * @param result 消解结果
   */
  recordDisambiguation(result: DisambiguationResult): void {
    const now = this.now();
    this.repo.transaction(() => {
      this.repo.writeDisambiguationReview({
        event_fp: result.event_fp,
        interface_code: result.interface_code,
        occurred_at: result.occurred_at,
        verdict: result.verdict,
        report: result.report,
        candidates: JSON.stringify(toReviewCandidates(result)),
        created_at: now,
        updated_at: now,
      });

      if (result.verdict !== 'converged' || !result.business_key) return;

      const kind = businessKeyKind(result.business_key) ?? 'unknown';
      this.repo.writeBusinessKey(result.business_key, kind, now);
      this.repo.writeAttribution(result.event_fp, result.business_key, 'settled', now);
      this.repo.writeEventState(
        result.event_fp,
        'settled',
        result.gate,
        undefined,
        now,
      );
      this.repo.resolveDisambiguationReview(result.event_fp, {
        business_key: result.business_key,
        resolved_by: '确定性收敛',
        resolved_at: now,
        mode: 'converged',
      });
    });
  }

  /**
   * 人工判读回写（归属索引引擎⑥ · R19）。
   *
   * 值班工程师在候选集合里点名「就是这张单」，本方法把这次判读
   * 落成归属边，并记录**谁在什么时候判的**（进审计台账）。
   *
   * 放行条件见 `decideManualSelection`：复核人必填、选的单号必须在候选集合里、
   * 事件当前判定确实歧义（已被别人判掉的不许覆盖）。
   *
   * @param input 判读输入
   */
  applyManualSelection(input: {
    event_fp: string;
    business_key: string;
    selected_by: string;
    reason?: string | undefined;
  }): ManualSelectionOutcome {
    const review = this.repo.getDisambiguationReview(input.event_fp);
    const chain = this.lookupByEventFp(input.event_fp);

    const decision = decideManualSelection({
      review_exists: review !== undefined,
      review_candidates: review ? parseReviewCandidates(review.candidates) : [],
      current_verdict: chain?.verdict,
      current_business_key: chain?.business_keys[0],
      business_key: input.business_key,
      selected_by: input.selected_by,
    });

    if (!decision.ok) {
      return { ok: false, code: decision.code, message: decision.message };
    }
    if (decision.idempotent) {
      return {
        ok: true,
        idempotent: true,
        message: decision.message,
        chain,
        resolved_at: review?.resolved_at ?? undefined,
      };
    }

    const now = this.now();
    const businessKey = input.business_key.trim();
    const selectedBy = input.selected_by.trim();
    const reason =
      input.reason?.trim() ||
      `人工判读选定业务单号 ${businessKey}（复核人 ${selectedBy}）`;

    this.repo.transaction(() => {
      const event = this.repo.getEvent(input.event_fp);
      if (!event) throw new Error(`事件 ${input.event_fp} 不存在，不能回写人工判读`);
      // 判读之后不再是歧义：清掉拒判原因码，候选集合收成选定的那一张。
      this.repo.writeEvent(
        { ...event, business_keys: [businessKey], orphan_reason: undefined },
        now,
      );
      this.repo.writeBusinessKey(businessKey, businessKeyKind(businessKey) ?? 'unknown', now);
      this.repo.writeAttribution(input.event_fp, businessKey, 'settled', now);
      this.repo.writeEventState(input.event_fp, 'settled', reason, undefined, now);
      this.repo.resolveDisambiguationReview(input.event_fp, {
        business_key: businessKey,
        resolved_by: selectedBy,
        resolved_at: now,
        mode: 'manual',
      });
    });

    const updated = this.lookupByEventFp(input.event_fp);
    return {
      ok: true,
      chain: updated,
      resolved_at: now,
      message: `已把事件 ${input.event_fp} 归属到 ${businessKey}（复核人 ${selectedBy}）`,
    };
  }

  /** 反查路径③：按事件指纹取整条链。 */
  lookupByEventFp(event_fp: string): AttributionChain | undefined {
    const event = this.repo.getEvent(event_fp);
    if (!event) return undefined;
    const state = this.repo.getEventState(event_fp);
    const ticket = this.repo.getTicketByEventFp(event_fp);
    return {
      event_fp,
      interface_code: event.interface_code,
      request_serial: event.request_serial,
      occurred_at: event.occurred_at,
      verdict: state?.verdict ?? 'orphan',
      reason: state?.reason ?? '',
      reason_code: state?.reason_code ?? undefined,
      business_keys: this.repo.listBusinessKeysByEventFp(event_fp),
      evidence_locators: event.evidence_refs.map((ref) => ref.locator),
      ticket_id: ticket?.ticket_id,
    };
  }

  /** 反查路径①：按业务单号取命中它的全部事件。 */
  lookupByBusinessKey(business_key: string): AttributionChain[] {
    return this.repo
      .listAttributionsByBusinessKey(business_key)
      .map((row) => this.lookupByEventFp(row.event_fp))
      .filter((chain): chain is AttributionChain => chain !== undefined);
  }

  /** 反查路径②：按证据行定位串取它所属的全部事件。 */
  lookupByEvidenceLocator(locator: string): AttributionChain[] {
    return this.repo
      .listEventFpsByEvidenceLocator(locator)
      .map((event_fp) => this.lookupByEventFp(event_fp))
      .filter((chain): chain is AttributionChain => chain !== undefined);
  }

  /** 业务单号对象视图：单号本身 + 它牵出的事件与工单。 */
  lookupBusinessKeyObject(business_key: string): BusinessKeyView | undefined {
    const object = this.repo.getBusinessKeyObject(business_key);
    if (!object) return undefined;
    return {
      ...object,
      event_fps: this.lookupByBusinessKey(business_key).map((chain) => chain.event_fp),
      ticket_ids: this.repo.listTicketIdsByBusinessKey(business_key),
    };
  }

  /** 索引计数。 */
  counts(): IndexCounts {
    return {
      events: this.repo.countEvents(),
      evidence_refs: this.repo.countEvidenceRefs(),
      attributions: this.repo.countAttributions(),
      business_keys: this.repo.countBusinessKeys(),
      tickets: this.repo.countTickets(),
      orphans: this.repo.countOrphanEvents(),
      by_verdict: this.repo.countByVerdict(),
    };
  }

  /**
   * 在当前事务里挂工单。
   *
   * 工单的「范围」取自事件：接口编码 + **归一化**错误码 —— 与任务 15 的
   * 同因聚簇键（接口编码 + 归一化错误码 + 时间窗分桶）保持一致，
   * 一张工单因此只覆盖同一类故障。
   */
  private linkTicketInTransaction(
    event_fp: string,
    ticket: {
      ticket_id: string;
      external_ref?: string | undefined;
      interface_code?: string | undefined;
      error_code?: string | undefined;
    },
    now: string,
  ): void {
    const event = this.repo.getEvent(event_fp);
    if (!event) throw new Error(`事件 ${event_fp} 不存在，不能挂工单`);
    this.repo.linkTicket(
      {
        ticket_id: ticket.ticket_id,
        interface_code: ticket.interface_code ?? event.interface_code,
        error_code: ticket.error_code ?? normalizeErrorCode(event.error_code),
        external_ref: ticket.external_ref,
      },
      event_fp,
      now,
    );
  }
}
