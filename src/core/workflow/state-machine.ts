import type { FailureEvent } from '../types.ts';

/**
 * 业务状态机（写回与闭环③ · 任务 32）。
 *
 * ── 这一层管什么 ─────────────────────────────────────────────────────────
 *
 * 前面两层管的是「**能不能送**」（任务 30 出站客户端）与「**该不该送**」
 * （任务 31 人工确认闸门）。这一层管的是「**送出去之后这件事走到哪一步了**」：
 *
 * ```
 *   待复核 ──人工逐条确认──▶ 已确认 ──出站成功拿到回执号──▶ 已派单
 *      ▲                        │                              │
 *      │                        │                          ITSM 侧事件
 *      │◀──结论被复核推翻────────┘                              ▼
 *      │                                                  厂商反馈
 *      └──（只回退到待复核）                             ITSM 侧事件
 *                                                          ▼
 *                                                        已关闭
 * ```
 *
 * ── 三条不许破的纪律 ─────────────────────────────────────────────────────
 *
 * 1. **产品侧只推进到「已派单」。**
 *    「厂商反馈 / 已关闭」由**院内 ITSM 侧事件**驱动 —— 产品不替厂商下结论，
 *    也不自己关单。桌面端想直接跳到这两态，一律拒绝并说明该找谁。
 * 2. **非法迁移一律拒绝并给出原因。**
 *    跳步（待复核 → 已派单）、自环（已确认 → 已确认）、从终态迁出，
 *    都有各自的拒判码，界面上给不同的下一步动作。
 * 3. **每次迁移都留痕。**
 *    谁（actor）在何时（transitioned_at）把哪个事件（event_fp）从哪态迁到哪态、
 *    依据是什么（basis）、迁移时的生效判定快照（verdict）—— 全落台账。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 1. **终态不由本地路由决定，由传输层结束决定** ——
 *    `github_ref/macro/crates/agent_session/src/domain/connection.rs` L442-481：
 *    ```rust
 *    /// Pump the shared transport, handing each frame to its session.
 *    ///
 *    /// Ends when the transport does, closing every session's queue - which
 *    /// each session's actor reads as its connection ending.
 *    async fn route_inbound(self: Arc<Self>, mut inbound: impl TransportReceiver<ToServerMessage>) {
 *        ...
 *        self.bound.clear();
 *        self.closed.cancel();
 *    }
 *    ```
 *    —— 源产品的路由循环**自己不说「结束」**，结束是传输层给的信号；
 *    路由只负责把最后一帧发完。融合后：产品侧只推进到「已派单」，
 *    「厂商反馈 / 已关闭」只能由 ITSM 侧事件驱动（driver='itsm'）。
 *
 * 2. **只观察状态迁移，不替外部决定迁移** ——
 *    `github_ref/macro/crates/agent_runtime_protocol/src/domain/connection.rs` L30-42：
 *    ```rust
 *    /// Handles a system event delivered to an Agent Service.
 *    pub trait SystemEventHandler: Send + Sync + 'static {
 *        /// Observe a runtime or agent state transition.
 *        fn handle(&self, event: SystemEvent) -> impl Future<Output = ()> + Send;
 *    }
 *    ```
 *    —— 源产品的 handler 签名里只有 `handle`，**没有**「推进到某态」的方法：
 *    它**观察**迁移，不制造迁移。融合后：产品侧对
 *    `vendor_feedback` / `closed` 两态只有「读」没有「写」。
 *
 * 3. **结束即遗忘，不替结束方下判断** ——
 *    同文件 L87-91：
 *    ```rust
 *    /// Forget everything about a session that is over.
 *    pub(crate) fn forget(&mut self, session: AgentSessionId) {
 *        self.requests.retain(|_, owner| *owner != session);
 *        self.acp_sessions.retain(|_, owner| *owner != session);
 *    }
 *    ```
 *    —— 谁宣布结束不重要，重要的是结束后**不再插手**。融合后：
 *    已关闭是终态，任何从它迁出的请求一律拒绝。
 */

/** 工作流状态（五态）。 */
export const WORKFLOW_STATES = {
  /** 待复核：机器给了结论，等人逐条表态。 */
  PENDING_REVIEW: 'pending_review',
  /** 已确认：人工逐条确认过结论单。 */
  CONFIRMED: 'confirmed',
  /** 已派单：结论单已写回院内工单系统并拿到回执号。 */
  DISPATCHED: 'dispatched',
  /** 厂商反馈：厂商在院内工单系统里接单并反馈（ITSM 侧事件驱动）。 */
  VENDOR_FEEDBACK: 'vendor_feedback',
  /** 已关闭：院内工单系统关单（ITSM 侧事件驱动，终态）。 */
  CLOSED: 'closed',
} as const;

/** 工作流状态。 */
export type WorkflowState = (typeof WORKFLOW_STATES)[keyof typeof WORKFLOW_STATES];

/** 状态中文标签。 */
export const WORKFLOW_STATE_LABELS: Readonly<Record<WorkflowState, string>> = {
  [WORKFLOW_STATES.PENDING_REVIEW]: '待复核',
  [WORKFLOW_STATES.CONFIRMED]: '已确认',
  [WORKFLOW_STATES.DISPATCHED]: '已派单',
  [WORKFLOW_STATES.VENDOR_FEEDBACK]: '厂商反馈',
  [WORKFLOW_STATES.CLOSED]: '已关闭',
};

/** 谁驱动这次迁移。 */
export const WORKFLOW_DRIVERS = {
  /** 产品侧（信息科集成岗 / 值班工程师在桌面端做的事）。 */
  PRODUCT: 'product',
  /** 院内 ITSM 侧事件驱动（厂商接单、关单）。 */
  ITSM: 'itsm',
} as const;

/** 谁驱动这次迁移。 */
export type WorkflowDriver = (typeof WORKFLOW_DRIVERS)[keyof typeof WORKFLOW_DRIVERS];

/** 只由 ITSM 侧事件驱动的两态 —— 产品侧对它们只有「读」，没有「写」。 */
export const ITSM_ONLY_STATES: readonly WorkflowState[] = [
  WORKFLOW_STATES.VENDOR_FEEDBACK,
  WORKFLOW_STATES.CLOSED,
];

/** 一条合法迁移。 */
export interface WorkflowTransitionRule {
  /** 迁出态。 */
  from: WorkflowState;
  /** 迁入态。 */
  to: WorkflowState;
  /** 这条迁移只能由谁驱动。 */
  driver: WorkflowDriver;
  /** 这条迁移在院内流程里对应哪一步（中文一句话）。 */
  label: string;
}

/**
 * 合法迁移表（**五条**）。
 *
 * 前两条是产品侧推进；第三条是结论被复核推翻时的回退；
 * 后两条是 ITSM 侧事件驱动 —— 产品侧**推不到**。
 */
export const WORKFLOW_TRANSITIONS: readonly WorkflowTransitionRule[] = [
  {
    from: WORKFLOW_STATES.PENDING_REVIEW,
    to: WORKFLOW_STATES.CONFIRMED,
    driver: WORKFLOW_DRIVERS.PRODUCT,
    label: '人工逐条复核并确认结论单',
  },
  {
    from: WORKFLOW_STATES.CONFIRMED,
    to: WORKFLOW_STATES.DISPATCHED,
    driver: WORKFLOW_DRIVERS.PRODUCT,
    label: '写回院内工单系统成功并拿到回执号',
  },
  {
    from: WORKFLOW_STATES.CONFIRMED,
    to: WORKFLOW_STATES.PENDING_REVIEW,
    driver: WORKFLOW_DRIVERS.PRODUCT,
    label: '结论被复核推翻，退回待复核',
  },
  {
    from: WORKFLOW_STATES.DISPATCHED,
    to: WORKFLOW_STATES.VENDOR_FEEDBACK,
    driver: WORKFLOW_DRIVERS.ITSM,
    label: '厂商在院内工单系统里接单并反馈',
  },
  {
    from: WORKFLOW_STATES.VENDOR_FEEDBACK,
    to: WORKFLOW_STATES.CLOSED,
    driver: WORKFLOW_DRIVERS.ITSM,
    label: '院内工单系统关单',
  },
];

// ── 拒判码 ───────────────────────────────────────────────────────────────

/**
 * 状态迁移的拒判码。
 *
 * 每种拒判一个码：界面据此给不同的提示与不同的下一步动作 ——
 * 跳步要退回上一步补确认；终态由 ITSM 侧推进要提示「去工单系统操作」。
 */
export const WORKFLOW_REJECT_CODES = {
  /** 该迁移不在合法迁移表里（跳步、逆行、自环）。 */
  ILLEGAL_TRANSITION: 'ILLEGAL_TRANSITION',
  /** 产品侧不许推进到「厂商反馈 / 已关闭」—— 这两态只能由 ITSM 侧事件驱动。 */
  ITSM_ONLY_STATE: 'ITSM_ONLY_STATE',
  /** 已经是终态（已关闭），不再迁出。 */
  ALREADY_TERMINAL: 'ALREADY_TERMINAL',
  /** 已经在目标态（重复迁移）。 */
  SAME_STATE: 'SAME_STATE',
  /** 没写是谁做的这次迁移。 */
  MISSING_ACTOR: 'MISSING_ACTOR',
  /** 没写这次迁移的依据。 */
  MISSING_BASIS: 'MISSING_BASIS',
  /** 台账里没有这个事件。 */
  EVENT_NOT_FOUND: 'EVENT_NOT_FOUND',
  /** 状态名不认识。 */
  UNKNOWN_STATE: 'UNKNOWN_STATE',
} as const;

/** 状态迁移的拒判码。 */
export type WorkflowRejectCode = (typeof WORKFLOW_REJECT_CODES)[keyof typeof WORKFLOW_REJECT_CODES];

/** 拒判码 → 界面提示语（每条都点出下一步动作）。 */
export const WORKFLOW_REJECT_LABELS: Readonly<Record<WorkflowRejectCode, string>> = {
  [WORKFLOW_REJECT_CODES.ILLEGAL_TRANSITION]: '这一步不在流程允许的迁移里：状态不许跳着走',
  [WORKFLOW_REJECT_CODES.ITSM_ONLY_STATE]: '这两态由院内工单系统驱动：请到工单系统里操作，产品侧不代劳',
  [WORKFLOW_REJECT_CODES.ALREADY_TERMINAL]: '这件事已经关单了：不再变更',
  [WORKFLOW_REJECT_CODES.SAME_STATE]: '已经在这个状态了：不用再迁一次',
  [WORKFLOW_REJECT_CODES.MISSING_ACTOR]: '没写是谁做的这次变更：谁改的要留名',
  [WORKFLOW_REJECT_CODES.MISSING_BASIS]: '没写这次变更的依据：无据可查的变更不许发生',
  [WORKFLOW_REJECT_CODES.EVENT_NOT_FOUND]: '台账里没有这个事件：先跑一次归因',
  [WORKFLOW_REJECT_CODES.UNKNOWN_STATE]: '状态名不认识：只能在这五个状态之间迁',
};

/** 迁移留痕的种类。 */
export const WORKFLOW_AUDIT_KINDS = {
  /** 一次真实的状态迁移。 */
  TRANSITION: 'transition',
  /** 没有改状态、但需要留痕的一次人工跟单提醒。 */
  FOLLOWUP: 'followup',
} as const;

/** 迁移留痕的种类。 */
export type WorkflowAuditKind = (typeof WORKFLOW_AUDIT_KINDS)[keyof typeof WORKFLOW_AUDIT_KINDS];

// ── 台账窄接口 ───────────────────────────────────────────────────────────

/** 台账里的工作流状态行。 */
export interface WorkflowStateRow {
  event_fp: string;
  state: string;
  actor: string;
  updated_at: string;
}

/** 台账里的一条迁移留痕。 */
export interface WorkflowTransitionRow {
  id: number;
  event_fp: string;
  kind: string;
  from_state: string;
  to_state: string;
  driver: string;
  actor: string;
  basis: string;
  note: string;
  /** 迁移时该事件的生效判定快照（用于事后核对「结论变了没有」）。 */
  verdict: string;
  transitioned_at: string;
}

/** 台账里的影响面判定（状态机只取用得到的两列）。 */
export interface WorkflowVerdictRow {
  verdict: string;
  machine_verdict: string | null;
  verdict_source: string;
}

/** 状态机用到的台账窄接口（业务层不直接碰 SQLite）。 */
export interface WorkflowLedgerLike {
  /** 取事件。 */
  getEvent(event_fp: string): FailureEvent | undefined;
  /** 取事件当前的工作流状态。 */
  getWorkflowState(event_fp: string): WorkflowStateRow | undefined;
  /** 写事件当前的工作流状态（UPSERT）。 */
  writeWorkflowState(row: {
    event_fp: string;
    state: string;
    actor: string;
    updated_at: string;
  }): void;
  /** 写一条迁移留痕（返回留痕号）。 */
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
  }): number;
  /** 列某事件的迁移留痕（按发生顺序）。 */
  listWorkflowTransitions(event_fp?: string): WorkflowTransitionRow[];
  /** 取影响面判定。 */
  getVerdict(event_fp: string): WorkflowVerdictRow | undefined;
  /** 事务边界：状态与留痕要么都写成功，要么都不写。 */
  transaction<T>(fn: () => T): T;
}

// ── 迁移判定 ─────────────────────────────────────────────────────────────

/** 目标状态名是否认识。 */
export function isWorkflowState(value: string): value is WorkflowState {
  return Object.prototype.hasOwnProperty.call(WORKFLOW_STATE_LABELS, value);
}

/** 从某态可以迁到哪些态（按迁移表）。 */
export function allowedTargets(from: WorkflowState): readonly WorkflowState[] {
  return WORKFLOW_TRANSITIONS.filter((rule) => rule.from === from).map((rule) => rule.to);
}

/** 一次迁移请求。 */
export interface TransitionRequest {
  /** 台账。 */
  ledger: WorkflowLedgerLike;
  /** 事件指纹。 */
  event_fp: string;
  /** 迁入态。 */
  to: WorkflowState;
  /** 谁驱动（产品侧 / ITSM 侧事件）。 */
  driver: WorkflowDriver;
  /** 谁做的（人名或岗位；ITSM 侧事件填事件来源角色）。 */
  actor: string;
  /** 依据（证据行 / 结论单 / 回执号 / 复核意见）。 */
  basis: string;
  /** 备注（可选）。 */
  note?: string | undefined;
  /** 迁移时该事件的生效判定快照（可选；不给则现取台账里的）。 */
  verdict?: string | undefined;
  /** 迁移时刻（ISO8601）。 */
  now?: string | undefined;
}

/** 一次迁移的结局。 */
export interface TransitionOutcome {
  /** 是否放行。 */
  ok: boolean;
  /** 拒判码（不通过时）。 */
  code?: WorkflowRejectCode | undefined;
  /** 中文说明（界面直接显示）。 */
  message: string;
  /** 迁出态（事件此前所处的状态；没进过流程则为空串）。 */
  from: string;
  /** 迁入态。 */
  to: string;
  /** 写入的留痕（放行时）。 */
  audit?: WorkflowTransitionRow | undefined;
}

/**
 * 判一次迁移放不放行（**纯函数**，不落库）。
 *
 * 判过去的顺序（先便宜后贵）：
 *
 * 1. 目标状态不认识 ⇒ `UNKNOWN_STATE`；
 * 2. 事件不在台账里 ⇒ `EVENT_NOT_FOUND`；
 * 3. 没人署名 ⇒ `MISSING_ACTOR`；没写依据 ⇒ `MISSING_BASIS`；
 * 4. 已在终态 ⇒ `ALREADY_TERMINAL`；
 * 5. 产品侧要推进到 ITSM 侧两态 ⇒ `ITSM_ONLY_STATE`；
 * 6. 已在目标态 ⇒ `SAME_STATE`；
 * 7. 不在合法迁移表里 ⇒ `ILLEGAL_TRANSITION`。
 *
 * @param request 迁移请求
 */
export function checkTransition(request: TransitionRequest): TransitionOutcome {
  const to = request.to;
  if (!isWorkflowState(to)) {
    return reject(request, WORKFLOW_REJECT_CODES.UNKNOWN_STATE, WORKFLOW_REJECT_LABELS[WORKFLOW_REJECT_CODES.UNKNOWN_STATE]);
  }
  if (request.ledger.getEvent(request.event_fp) === undefined) {
    return reject(
      request,
      WORKFLOW_REJECT_CODES.EVENT_NOT_FOUND,
      `${WORKFLOW_REJECT_LABELS[WORKFLOW_REJECT_CODES.EVENT_NOT_FOUND]}（${request.event_fp}）`,
    );
  }
  if ((request.actor ?? '').trim() === '') {
    return reject(request, WORKFLOW_REJECT_CODES.MISSING_ACTOR, WORKFLOW_REJECT_LABELS[WORKFLOW_REJECT_CODES.MISSING_ACTOR]);
  }
  if ((request.basis ?? '').trim() === '') {
    return reject(request, WORKFLOW_REJECT_CODES.MISSING_BASIS, WORKFLOW_REJECT_LABELS[WORKFLOW_REJECT_CODES.MISSING_BASIS]);
  }

  const current = request.ledger.getWorkflowState(request.event_fp);
  const from = (current?.state ?? WORKFLOW_STATES.PENDING_REVIEW) as WorkflowState;

  if (from === WORKFLOW_STATES.CLOSED) {
    return reject(
      request,
      WORKFLOW_REJECT_CODES.ALREADY_TERMINAL,
      `${WORKFLOW_REJECT_LABELS[WORKFLOW_REJECT_CODES.ALREADY_TERMINAL]}（${request.event_fp}）`,
    );
  }
  if (request.driver === WORKFLOW_DRIVERS.PRODUCT && ITSM_ONLY_STATES.includes(to)) {
    return reject(
      request,
      WORKFLOW_REJECT_CODES.ITSM_ONLY_STATE,
      `${WORKFLOW_REJECT_LABELS[WORKFLOW_REJECT_CODES.ITSM_ONLY_STATE]}（目标态 ${WORKFLOW_STATE_LABELS[to]}）`,
    );
  }
  if (from === to) {
    return reject(
      request,
      WORKFLOW_REJECT_CODES.SAME_STATE,
      `${WORKFLOW_REJECT_LABELS[WORKFLOW_REJECT_CODES.SAME_STATE]}（${WORKFLOW_STATE_LABELS[to]}）`,
    );
  }

  const rule = WORKFLOW_TRANSITIONS.find(
    (item) => item.from === from && item.to === to && item.driver === request.driver,
  );
  if (rule === undefined) {
    // 迁移表里没有这条 —— 可能是「态对了但驱动方不对」（如产品侧推厂商反馈），
    // 也可能是压根不合法（跳步 / 逆行）。前者已在上面拦过，这里是后者。
    const wrongDriver = WORKFLOW_TRANSITIONS.find((item) => item.from === from && item.to === to);
    const hint =
      wrongDriver === undefined
        ? `当前态「${WORKFLOW_STATE_LABELS[from]}」只允许迁到：${allowedTargets(from)
            .map((target) => WORKFLOW_STATE_LABELS[target])
            .join('、')}`
        : `这条迁移由${wrongDriver.driver === WORKFLOW_DRIVERS.ITSM ? 'ITSM 侧事件' : '产品侧'}驱动`;
    return reject(
      request,
      WORKFLOW_REJECT_CODES.ILLEGAL_TRANSITION,
      `${WORKFLOW_REJECT_LABELS[WORKFLOW_REJECT_CODES.ILLEGAL_TRANSITION]}：${hint}`,
    );
  }

  return {
    ok: true,
    message: `允许迁移：${WORKFLOW_STATE_LABELS[from]} → ${WORKFLOW_STATE_LABELS[to]}（${rule.label}）`,
    from,
    to,
  };
}

/**
 * 执行一次状态迁移：**判过才写**，写状态与写留痕在同一事务里。
 *
 * @param request 迁移请求
 */
export function transitionWorkflowState(request: TransitionRequest): TransitionOutcome {
  const checked = checkTransition(request);
  if (!checked.ok) return checked;

  const now = request.now ?? new Date().toISOString();
  const verdict = request.verdict ?? request.ledger.getVerdict(request.event_fp)?.verdict ?? '';

  const auditId = request.ledger.transaction(() => {
    request.ledger.writeWorkflowState({
      event_fp: request.event_fp,
      state: request.to,
      actor: request.actor.trim(),
      updated_at: now,
    });
    return request.ledger.recordWorkflowTransition({
      event_fp: request.event_fp,
      kind: WORKFLOW_AUDIT_KINDS.TRANSITION,
      from_state: checked.from,
      to_state: request.to,
      driver: request.driver,
      actor: request.actor.trim(),
      basis: request.basis.trim(),
      note: (request.note ?? '').trim(),
      verdict,
      transitioned_at: now,
    });
  });

  const row = request.ledger.listWorkflowTransitions(request.event_fp).find((item) => item.id === auditId);
  return {
    ok: true,
    message: checked.message,
    from: checked.from,
    to: request.to,
    audit: row,
  };
}

// ── 写回闭环的编排（待复核 → 已确认 → 已派单）────────────────────────────

/** 一次写回闭环编排的结果。 */
export interface DispatchAdvanceOutcome {
  /** 是否推进到了「已派单」。 */
  dispatched: boolean;
  /** 中文说明（终端直接显示）。 */
  message: string;
  /** 「已确认」这一步的迁移留痕（走过才有）。 */
  confirmed_audit?: WorkflowTransitionRow | undefined;
  /** 「已派单」这一步的迁移留痕（走过才有）。 */
  dispatched_audit?: WorkflowTransitionRow | undefined;
  /** 事件当前的状态（编排结束后）。 */
  state: string;
}

/**
 * 写回闭环的状态编排：**待复核 → 已确认 → 已派单**。
 *
 * 两步的顺序有讲究：
 *
 * 1. **闸门放行 ⇒ 已确认** —— 人工已逐条表态并填了确认人，结论单算数了；
 * 2. **拿到工单号 ⇒ 已派单** —— 单真的建在院内工单系统里了。
 *
 * 两步之间出站可能失败（送不进去、进了待重投队列）—— 那种情况下**只到「已确认」为止**：
 * 单还没建，状态就不能说「已派单」。
 *
 * 幂等重跑（同一 `event_fp` 已派过单）时：当前态已是「已派单」，
 * 两步都不再迁 —— 不重复写留痕，也不把已派好的单说成没派。
 *
 * @param request 编排请求
 */
export function advanceThroughDispatch(request: {
  ledger: WorkflowLedgerLike;
  event_fp: string;
  /** 人工确认人。 */
  actor: string;
  /** 确认了哪些业务单号（写进依据）。 */
  confirmed_business_keys: readonly string[];
  /** 院内工单号（出站成功后才有）。 */
  ticket_id?: string | undefined;
  /** 院内回执码。 */
  receipt_code?: string | undefined;
  /** 迁移时刻（ISO8601）。 */
  now?: string | undefined;
}): DispatchAdvanceOutcome {
  const now = request.now ?? new Date().toISOString();
  const keys = request.confirmed_business_keys.join('、');

  const current = readWorkflowState(request.ledger, request.event_fp);

  // 已经派过单 ⇒ 两步都不再迁（幂等重跑）。
  if (current === WORKFLOW_STATES.DISPATCHED) {
    return {
      dispatched: true,
      message: `事件 ${request.event_fp} 已在「已派单」态（幂等命中，不再重复迁移）`,
      state: current,
    };
  }

  // ① 待复核 → 已确认。
  let confirmedAudit: WorkflowTransitionRow | undefined;
  if (current !== WORKFLOW_STATES.CONFIRMED) {
    const confirmed = transitionWorkflowState({
      ledger: request.ledger,
      event_fp: request.event_fp,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: request.actor,
      basis: `人工逐条确认结论单：${keys}`,
      now,
    });
    if (!confirmed.ok) {
      return {
        dispatched: false,
        message: `未能推进到「已确认」：${confirmed.message}`,
        state: current,
      };
    }
    confirmedAudit = confirmed.audit;
  }

  // ② 已确认 → 已派单（**只在真的拿到工单号时**）。
  if (request.ticket_id === undefined || request.ticket_id.trim() === '') {
    return {
      dispatched: false,
      message: `已确认（人工逐条勾选 ${keys}），但工单还没建出来：状态停在「已确认」，待重投成功后补推进`,
      confirmed_audit: confirmedAudit,
      state: WORKFLOW_STATES.CONFIRMED,
    };
  }

  const dispatched = transitionWorkflowState({
    ledger: request.ledger,
    event_fp: request.event_fp,
    to: WORKFLOW_STATES.DISPATCHED,
    driver: WORKFLOW_DRIVERS.PRODUCT,
    actor: request.actor,
    basis: `工单 ${request.ticket_id} 回执号 ${request.receipt_code ?? '-'}`,
    now,
  });
  if (!dispatched.ok) {
    return {
      dispatched: false,
      message: `未能推进到「已派单」：${dispatched.message}`,
      confirmed_audit: confirmedAudit,
      state: WORKFLOW_STATES.CONFIRMED,
    };
  }
  return {
    dispatched: true,
    message: `待复核 → 已确认 → 已派单（工单 ${request.ticket_id}）`,
    confirmed_audit: confirmedAudit,
    dispatched_audit: dispatched.audit,
    state: WORKFLOW_STATES.DISPATCHED,
  };
}

// ── 结论与状态的一致性检查 ───────────────────────────────────────────────

/** 一次一致性检查的结果。 */
export interface ConsistencyReport {
  /** 事件指纹。 */
  event_fp: string;
  /** 当前状态（没进过流程则空串）。 */
  state: string;
  /** 当前状态的中文标签。 */
  state_label: string;
  /** 是否一致（结论没被推翻过）。 */
  consistent: boolean;
  /** 结论是否已被推翻（复核改判 / 重新分类后与确认时的快照不一致）。 */
  verdict_overturned: boolean;
  /** 该不该回退到待复核。 */
  should_roll_back: boolean;
  /** 已派单时不能自动回退 —— 需人工跟单。 */
  follow_up_required: boolean;
  /** 中文说明。 */
  reason: string;
  /** 确认时的判定快照（空串 = 从未确认过）。 */
  verdict_at_confirm: string;
  /** 当前生效判定。 */
  current_verdict: string;
}

/**
 * 查事件当前的工作流状态（没进过流程则空串）。
 *
 * @param ledger 台账
 * @param event_fp 事件指纹
 */
export function readWorkflowState(ledger: WorkflowLedgerLike, event_fp: string): string {
  return ledger.getWorkflowState(event_fp)?.state ?? '';
}

/**
 * 查「确认时」留存的判定快照。
 *
 * 取**最近一次迁入「已确认」**的那条留痕里的判定快照 ——
 * 后续迁出「已确认」再迁回来，会刷新这个快照。
 *
 * @param ledger 台账
 * @param event_fp 事件指纹
 */
export function readVerdictAtConfirm(
  ledger: WorkflowLedgerLike,
  event_fp: string,
): string {
  const rows = ledger.listWorkflowTransitions(event_fp);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row !== undefined && row.to_state === WORKFLOW_STATES.CONFIRMED) return row.verdict;
  }
  return '';
}

/**
 * 状态与归属结论的一致性检查。
 *
 * 判「结论被推翻」的两种情形：
 *
 * 1. **人工复核改判** —— 复核后的判定与机器原判不同；
 * 2. **重新分类改了判定** —— 当前生效判定与确认时的快照不同
 *    （补写 / 改单 / 退费之后重算，结论可能变了）。
 *
 * 处置口径：
 *
 * - 停在「已确认」⇒ **回退到待复核**（还没派单，改判没有对外副作用）；
 * - 已到「已派单」⇒ **不回退**（工单已经在 ITSM 侧，改状态不能改工单），
 *   只留一条「须人工跟单」的痕；
 * - 其余状态 ⇒ 无需处置。
 *
 * @param ledger 台账
 * @param event_fp 事件指纹
 */
export function checkStateConsistency(
  ledger: WorkflowLedgerLike,
  event_fp: string,
): ConsistencyReport {
  const state = readWorkflowState(ledger, event_fp);
  const stateLabel = isWorkflowState(state) ? WORKFLOW_STATE_LABELS[state] : '（未进入流程）';
  const verdictRow = ledger.getVerdict(event_fp);
  const currentVerdict = verdictRow?.verdict ?? '';
  const verdictAtConfirm = readVerdictAtConfirm(ledger, event_fp);

  const overturnedByReview =
    verdictRow !== undefined &&
    verdictRow.verdict_source === 'manual' &&
    verdictRow.machine_verdict !== null &&
    verdictRow.machine_verdict !== verdictRow.verdict;
  const overturnedByReclassify =
    verdictAtConfirm !== '' && currentVerdict !== '' && verdictAtConfirm !== currentVerdict;
  const overturned = overturnedByReview || overturnedByReclassify;

  if (state === '') {
    return {
      event_fp,
      state,
      state_label: stateLabel,
      consistent: true,
      verdict_overturned: overturned,
      should_roll_back: false,
      follow_up_required: false,
      reason: '这件事还没进入写回流程：没有状态需要核对',
      verdict_at_confirm: verdictAtConfirm,
      current_verdict: currentVerdict,
    };
  }

  if (!overturned) {
    return {
      event_fp,
      state,
      state_label: stateLabel,
      consistent: true,
      verdict_overturned: false,
      should_roll_back: false,
      follow_up_required: false,
      reason: `结论未被推翻（当前判定 ${currentVerdict || '（无）'}），状态与结论一致`,
      verdict_at_confirm: verdictAtConfirm,
      current_verdict: currentVerdict,
    };
  }

  if (state === WORKFLOW_STATES.CONFIRMED) {
    return {
      event_fp,
      state,
      state_label: stateLabel,
      consistent: false,
      verdict_overturned: true,
      should_roll_back: true,
      follow_up_required: false,
      reason: `结论已被推翻（确认时 ${verdictAtConfirm || '（无）'} → 现在 ${currentVerdict || '（无）'}）：尚未派单，退回待复核`,
      verdict_at_confirm: verdictAtConfirm,
      current_verdict: currentVerdict,
    };
  }

  if (state === WORKFLOW_STATES.DISPATCHED) {
    return {
      event_fp,
      state,
      state_label: stateLabel,
      consistent: false,
      verdict_overturned: true,
      should_roll_back: false,
      follow_up_required: true,
      reason: `结论已被推翻（确认时 ${verdictAtConfirm || '（无）'} → 现在 ${currentVerdict || '（无）'}）：工单已派出，不自动改单，须人工跟单`,
      verdict_at_confirm: verdictAtConfirm,
      current_verdict: currentVerdict,
    };
  }

  return {
    event_fp,
    state,
    state_label: stateLabel,
    consistent: false,
    verdict_overturned: true,
    should_roll_back: false,
    follow_up_required: state !== WORKFLOW_STATES.CLOSED,
    reason: `结论已被推翻（确认时 ${verdictAtConfirm || '（无）'} → 现在 ${currentVerdict || '（无）'}）：当前态「${stateLabel}」不由产品侧改动`,
    verdict_at_confirm: verdictAtConfirm,
    current_verdict: currentVerdict,
  };
}

/**
 * 按一致性检查的结论处置：能回退就回退，不能回退就留一条跟单痕。
 *
 * 回退（已确认 → 待复核）是**一次真实迁移**，走同一套闸门与留痕；
 * 已派单时只写一条 `followup` 留痕（不改状态），提示人工跟单。
 *
 * @param request 处置请求
 */
export interface ReconcileRequest {
  ledger: WorkflowLedgerLike;
  event_fp: string;
  /** 谁做的这次复核处置（人名或岗位）。 */
  actor: string;
  /** 处置时刻（ISO8601）。 */
  now?: string | undefined;
}

/** 一次一致性处置的结局。 */
export interface ReconcileOutcome {
  /** 一致性检查结果。 */
  report: ConsistencyReport;
  /** 是否发生了状态变更。 */
  changed: boolean;
  /** 中文说明。 */
  message: string;
  /** 回退迁移的留痕（回退时）。 */
  audit?: WorkflowTransitionRow | undefined;
}

/**
 * 处置「结论被复核推翻」：能回退就退回待复核，不能回退就留跟单痕。
 *
 * @param request 处置请求
 */
export function reconcileOverturnedVerdict(request: ReconcileRequest): ReconcileOutcome {
  const report = checkStateConsistency(request.ledger, request.event_fp);
  if (report.consistent) {
    return { report, changed: false, message: `状态与结论一致：${report.reason}` };
  }

  const now = request.now ?? new Date().toISOString();

  if (report.should_roll_back) {
    const outcome = transitionWorkflowState({
      ledger: request.ledger,
      event_fp: request.event_fp,
      to: WORKFLOW_STATES.PENDING_REVIEW,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: request.actor,
      basis: `结论被复核推翻：确认时判定 ${report.verdict_at_confirm || '（无）'} → 现在 ${report.current_verdict || '（无）'}`,
      now,
    });
    return {
      report,
      changed: outcome.ok,
      message: outcome.ok
        ? `结论被复核推翻：已从「${WORKFLOW_STATE_LABELS[WORKFLOW_STATES.CONFIRMED]}」退回「${WORKFLOW_STATE_LABELS[WORKFLOW_STATES.PENDING_REVIEW]}」，留痕可查`
        : `结论被复核推翻，但回退未成功：${outcome.message}`,
      audit: outcome.audit,
    };
  }

  // 已派单 / 终态：不改状态，只留一条跟单痕。
  const actor = request.actor.trim();
  if (actor === '') {
    return {
      report,
      changed: false,
      message: `结论被复核推翻，需要人工跟单：${WORKFLOW_REJECT_LABELS[WORKFLOW_REJECT_CODES.MISSING_ACTOR]}`,
    };
  }
  request.ledger.transaction(() => {
    request.ledger.recordWorkflowTransition({
      event_fp: request.event_fp,
      kind: WORKFLOW_AUDIT_KINDS.FOLLOWUP,
      from_state: report.state,
      to_state: report.state,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor,
      basis: `结论被复核推翻：确认时判定 ${report.verdict_at_confirm || '（无）'} → 现在 ${report.current_verdict || '（无）'}`,
      note: '已派单：工单在院内工单系统侧，产品侧不改状态，请人工跟单',
      verdict: report.current_verdict,
      transitioned_at: now,
    });
  });
  return {
    report,
    changed: false,
    message: `结论被复核推翻：状态「${report.state_label}」不由产品侧改动，已留跟单痕，请人工跟单`,
  };
}

/** 造一个拒判结局（内部用）。 */
function reject(
  request: TransitionRequest,
  code: WorkflowRejectCode,
  message: string,
): TransitionOutcome {
  const current = request.ledger.getWorkflowState(request.event_fp);
  return {
    ok: false,
    code,
    message,
    from: current?.state ?? '',
    to: request.to,
  };
}
