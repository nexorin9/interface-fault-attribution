/**
 * 桌面端「确认并派单」的**写回通道**（主进程侧）。
 *
 * ── 为什么写通道在主进程，不在渲染层 ─────────────────────────────────────
 *
 * 渲染层只做三件事：摆结论、收集表态、把载荷递上来。
 * **放行与出站全在主进程**：
 *
 * ```
 *   渲染层（ConfirmPanel）
 *        │  提交载荷：事件指纹 + 逐条表态 + 确认人
 *        ▼
 *   主进程（本文件）
 *        ├─ ① 人工确认闸门（src/core/workflow/submit.ts）
 *        │     逐条表态齐不齐 · 确认人填没填 · 状态指纹漂没漂
 *        │     · 降级态拦不拦 · 判定可不可写
 *        ├─ ② 出站（src/outbound/itsm-client.ts）
 *        │     POST {CF_ITSM_BASE_URL}/api/v1/tickets
 *        │     幂等键 = event_fp；同一事件只出一张单
 *        ├─ ③ 状态机（src/core/workflow/state-machine.ts）
 *        │     待复核 → 已确认 → 已派单（终态由 ITSM 侧推进）
 *        └─ ④ 回填台账：工单号 + 派单时刻 + 迁移留痕
 * ```
 *
 * 界面放行 ≠ 出站放行：渲染层那套判断只是**给人看的**，
 * 主进程会**再判一次**，而且判得更严（多了状态指纹比对与降级二次拦截）。
 *
 * ── 凭据位 ───────────────────────────────────────────────────────────────
 *
 * `CF_ITSM_BASE_URL` / `CF_ITSM_TOKEN` 只从环境变量读，
 * 渲染层与本文件都拿不到令牌（令牌不出现在 IPC 报文里）。
 */
import { Ledger, openLedger } from '../ledger/repo.ts';
import { ItsmTicketClient, type DispatchOutcome } from '../outbound/itsm-client.ts';
import { toOutboundStore } from '../outbound/store.ts';
import {
  ENTRY_DECISIONS,
  buildConclusionSheet,
  submitConclusionSheet,
  type SelectionState,
} from '../core/workflow/submit.ts';
import { advanceThroughDispatch } from '../core/workflow/state-machine.ts';

/** 渲染层递上来的提交载荷。 */
export interface DesktopSubmitRequest {
  /** 事件指纹（幂等键）。 */
  event_fp: string;
  /** 逐条表态：业务单号 + 确认 / 排除误报。 */
  selection: { business_key: string; decision: string }[];
  /** 人工确认人姓名。 */
  confirmed_by: string;
  /** 结论正文覆盖（人工改了正文才给）。 */
  conclusion?: string | undefined;
  /** 建议动作覆盖。 */
  suggested_action?: string | undefined;
}

/** 一次桌面端提交的结局（纯数据，可直接过 IPC）。 */
export interface DesktopSubmitResult {
  /** 是否派单成功。 */
  ok: boolean;
  /** 闸门拒判码（被闸门拦下时）。 */
  code?: string | undefined;
  /** 中文说明（界面直接显示）。 */
  message: string;
  /** 出站结局分类。 */
  status?: 'dispatched' | 'idempotent_hit' | 'queued_for_retry' | 'rejected' | undefined;
  /** 院内工单号（拿到时）。 */
  ticket_id?: string | undefined;
  /** 派单时刻（`YYYY-MM-DD HH:mm:ss`；拿到工单号时）。 */
  submitted_at?: string | undefined;
  /** 事件当前的工作流状态。 */
  state?: string | undefined;
  /** 本次写回的业务单号。 */
  allowed?: string[] | undefined;
  /** 被排除（误报）的业务单号。 */
  excluded?: string[] | undefined;
  /** 是否要求重新复核（状态漂移时为 true）。 */
  requires_re_review?: boolean | undefined;
  /** 实际出站次数。 */
  outbound_calls?: number | undefined;
  /** 错误码（出站失败时）。 */
  error_code?: string | undefined;
}

/** 提交通道的可注入依赖（测试用替身；生产走默认实现）。 */
export interface DesktopSubmitOptions {
  /** 台账路径。 */
  ledgerPath: string;
  /** ITSM 根地址（缺省读环境变量）。 */
  baseUrl?: string | undefined;
  /** ITSM 令牌（缺省读环境变量）。 */
  token?: string | undefined;
  /** 注入的 fetch（测试替身）。 */
  fetchImpl?: typeof fetch | undefined;
  /** 时钟（测试可注入固定时间）。 */
  now?: (() => string) | undefined;
}

/**
 * 把 ISO8601 时刻转成院内看表习惯的 `YYYY-MM-DD HH:mm:ss`。
 *
 * @param value ISO8601 时刻
 */
export function formatSubmittedAt(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(value.trim());
  if (match) return `${match[1]} ${match[2]}`;
  return value.trim();
}

/**
 * 把渲染层的表态载荷转成闸门认得的 `SelectionState[]`。
 *
 * 不认识的表态一律当**没表态**（跳过）—— 让闸门去判 `SELECTION_INCOMPLETE`，
 * 而不是由这一层替人做主。
 *
 * @param selection 渲染层载荷
 */
export function toSelectionStates(selection: readonly DesktopSubmitRequest['selection'][number][]): SelectionState[] {
  const states: SelectionState[] = [];
  for (const item of selection) {
    const key = (item.business_key ?? '').trim();
    if (key === '') continue;
    if (item.decision === ENTRY_DECISIONS.CHECKED) {
      states.push({ business_key: key, decision: ENTRY_DECISIONS.CHECKED });
    } else if (item.decision === ENTRY_DECISIONS.EXCLUDED) {
      states.push({ business_key: key, decision: ENTRY_DECISIONS.EXCLUDED });
    }
  }
  return states;
}

/**
 * 执行一次桌面端提交。
 *
 * 顺序是硬约束：**先过闸，再出站，最后推进状态**。
 * 闸门没过 ⇒ 一次出站都不许发生；出站失败 ⇒ 状态只到「已确认」，
 * 停在「待重投」等人重投（单还没建出来，不能说已派单）。
 *
 * @param request 提交载荷
 * @param options 依赖
 */
export async function submitConclusionFromDesktop(
  request: DesktopSubmitRequest,
  options: DesktopSubmitOptions,
): Promise<DesktopSubmitResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const { driver, driverName } = await openLedger(options.ledgerPath);
  const ledger = new Ledger(driver, driverName);
  try {
    // ── ① 人工确认闸门 ────────────────────────────────────────────────────
    const sheet = buildConclusionSheet(ledger, request.event_fp, now());
    if (sheet === undefined) {
      return {
        ok: false,
        code: 'EVENT_NOT_FOUND',
        message: `台账里没有事件 ${request.event_fp}（先跑 npm run slice 归因）`,
      };
    }

    const gate = submitConclusionSheet({
      ledger,
      sheet,
      selection: toSelectionStates(request.selection),
      confirmed_by: (request.confirmed_by ?? '').trim(),
      conclusion: request.conclusion,
      suggested_action: request.suggested_action,
      now: now(),
    });

    if (!gate.ok || gate.request === undefined) {
      return {
        ok: false,
        code: gate.code,
        message: gate.message,
        requires_re_review: gate.requires_re_review,
        allowed: gate.permit.allowed.map((entry) => entry.business_key),
        excluded: gate.permit.excluded.map((entry) => entry.business_key),
        state: ledger.getWorkflowState(request.event_fp)?.state ?? '',
      };
    }

    // ── ② 出站（幂等键 = event_fp）────────────────────────────────────────
    const client = new ItsmTicketClient({
      store: toOutboundStore(ledger),
      base_url: options.baseUrl,
      token: options.token,
      fetch_impl: options.fetchImpl,
      now,
    });
    const outcome: DispatchOutcome = await client.submit(gate.request);

    // ── ③ 状态机：待复核 → 已确认 → 已派单 ────────────────────────────────
    const advance = advanceThroughDispatch({
      ledger,
      event_fp: gate.request.event_fp,
      actor: gate.request.confirmed_by,
      confirmed_business_keys: gate.permit.allowed.map((entry) => entry.business_key),
      ticket_id: outcome.ok ? outcome.ticket_id : undefined,
      receipt_code: outcome.receipt_code,
      now: now(),
    });

    // ── ④ 回填：工单号与派单时刻取自台账的幂等映射 ────────────────────────
    const dispatch = ledger.getOutboundDispatch(gate.request.event_fp);

    // 工单挂到事件上（台账视图的「工单号」列读的就是这张关联表）。
    // 挂不上**不影响派单结果** —— 单已经建在院内工单系统里了，
    // 这里只是本机台账少一条关联；记个警告，别把已成功的派单说成失败。
    let bindingWarning = '';
    if (outcome.ok && outcome.ticket_id !== undefined) {
      const event = ledger.getEvent(gate.request.event_fp);
      try {
        ledger.linkTicket(
          {
            ticket_id: outcome.ticket_id,
            interface_code: event?.interface_code ?? gate.request.interface_code,
            error_code: event?.error_code ?? '',
            external_ref: outcome.receipt_code,
          },
          gate.request.event_fp,
          now(),
        );
      } catch (error) {
        bindingWarning = `（工单已建，但没挂到事件上：${error instanceof Error ? error.message : String(error)}）`;
      }
    }

    return {
      ok: outcome.ok,
      status: outcome.status,
      message: outcome.ok
        ? `${outcome.message}${bindingWarning}`
        : `${outcome.message}；${advance.message}`,
      ticket_id: outcome.ticket_id ?? dispatch?.ticket_id,
      submitted_at: dispatch?.dispatched_at
        ? formatSubmittedAt(dispatch.dispatched_at)
        : outcome.ok
          ? formatSubmittedAt(now())
          : undefined,
      state: advance.state,
      allowed: gate.permit.allowed.map((entry) => entry.business_key),
      excluded: gate.permit.excluded.map((entry) => entry.business_key),
      outbound_calls: outcome.outbound_calls,
      error_code: outcome.error_code,
    };
  } finally {
    driver.close();
  }
}
