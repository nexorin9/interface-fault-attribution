/**
 * 把台账里的事件逐条判成影响面结论 —— 归因与「写回」之间的那一段。
 *
 * ── 为什么单独一个文件 ──────────────────────────────────────────────────
 *
 * 同一件事现在有三处要做：**CLI 命令**、**桌面窗口**、**测试夹具**。
 * 各写一份的话，判定口径就会漂 —— 界面上写「需补发」、工单里写「待处理」，
 * 值班工程师按哪个办都不知道。所以这一段抽在 core 里，三处调**同一个函数**，
 * 跟 `src/core/attribution/replay.ts` 是同一个道理：
 * **入口只负责「打印什么」与「落到哪里」，不负责「怎么算」。**
 *
 * ── 与 `classify.ts` 的分工 ────────────────────────────────────────────
 *
 * | 文件 | 职责 |
 * |---|---|
 * | `src/core/attribution/classify.ts` | **单条事件**的判定内核（五分类 + 补发三闸 + 责任岗位绑定），纯函数，不碰台账 |
 * | 本文件 | 把内核套到台账的**一批事件**上：取路由判定、取业务单号、配 HIS 侧状态、写回结论 |
 *
 * ── 一条纪律 ────────────────────────────────────────────────────────────
 *
 * 写回结论**不覆盖人工判定**（`verdict_source = 'manual'` 时台账拒写），
 * 所以机器重跑一遍不会把值班工程师刚复核过的结论抹掉。
 */
import { InterfaceRegistry } from '../fingerprint/interface-registry.ts';
import type { RouteVerdict } from '../types.ts';
import type { Ledger } from '../../ledger/repo.ts';
import {
  classifyEvent,
  computeEventVersion,
  DELIVERY_STATE_LABELS,
  type OrderStateInput,
} from './classify.ts';

/** HIS 侧单据状态快照的一行。 */
export interface OrderSnapshotRow {
  /** 单据状态（现场写法原样保留，判定时再映射到落地状态档）。 */
  status?: string;
  /** 单据最后变更时刻。 */
  updated_at?: string;
  /** 科室。 */
  dept?: string;
  /** 金额。 */
  amount?: number;
}

/** 判定一批事件的参数。 */
export interface ClassifyLedgerOptions {
  /** 台账（已打开）。 */
  ledger: Ledger;
  /** HIS 侧单据状态快照：单号 → 状态。不给则全部按「状态未知」处理。 */
  orders?: Map<string, OrderSnapshotRow> | undefined;
  /** 接口目录（给结论单绑责任岗位与时限用）。 */
  registry: InterfaceRegistry;
  /** 本批最多判多少条（默认 200）。 */
  limit?: number | undefined;
  /** 起草时的事件版本（用来演练「版本漂移 ⇒ 三闸不过」）。 */
  draftVersions?: Map<string, string> | undefined;
  /** 结论写入台账的时刻（ISO8601）。不给则取当前时刻。 */
  now?: string | undefined;
}

/** 判定一批事件的结果。 */
export interface ClassifyLedgerResult {
  /** 逐条结论（可直接落成 JSON 产物）。 */
  items: Record<string, unknown>[];
  /** 五分类计数。 */
  counters: Record<string, number>;
  /** 硬规则未过的次数（规则码 → 次数）。 */
  gate_failures: Record<string, number>;
  /** 被补发三闸拦下的条目（「接口编码 / 业务单号」）。 */
  resend_blocked: string[];
}

/**
 * 把台账里的事件逐条判一遍，结论写回台账。
 *
 * @param options 参数
 * @returns 逐条结论与计数
 */
export async function classifyLedgerEvents(
  options: ClassifyLedgerOptions,
): Promise<ClassifyLedgerResult> {
  const { ledger, registry } = options;
  const orders = options.orders ?? new Map<string, OrderSnapshotRow>();
  const limit = options.limit ?? 200;
  const draftVersions = options.draftVersions ?? new Map<string, string>();
  const now = options.now ?? new Date().toISOString();

  const eventRows = ledger.listEventFingerprints(limit);

  const items: Record<string, unknown>[] = [];
  const counters: Record<string, number> = {
    settled: 0,
    queued: 0,
    needs_resend: 0,
    orphan: 0,
    reject: 0,
  };
  const gateFailures: Record<string, number> = {};
  const resendBlocked: string[] = [];

  for (const event_fp of eventRows) {
    const event = ledger.getEvent(event_fp);
    if (!event) continue;
    const state = ledger.getEventState(event_fp);
    const routeVerdict = (state?.verdict ?? 'orphan') as RouteVerdict;
    const keys = ledger.listBusinessKeysByEventFp(event_fp);
    const businessKey = routeVerdict === 'settled' ? keys[0] : undefined;

    const lookup = registry.lookup(event.interface_code);
    const orderRow = businessKey ? orders.get(businessKey) : undefined;
    let orderState: OrderStateInput;
    if (!businessKey) orderState = { kind: 'unknown' };
    else if (orders.size === 0) orderState = { kind: 'unknown' };
    else if (orderRow === undefined) orderState = { kind: 'not_found' };
    else
      orderState = {
        kind: 'found',
        status: orderRow.status ?? '',
        dept: orderRow.dept,
        amount: orderRow.amount,
      };

    const currentVersion = computeEventVersion(event);
    const result = classifyEvent({
      event,
      route_verdict: routeVerdict,
      business_key: businessKey,
      candidate_keys: keys,
      order_state: orderState,
      resend_token: businessKey ? `RS${event.event_fp.slice(0, 12)}` : undefined,
      draft_version: draftVersions.get(event.event_fp) ?? currentVersion,
      current_version: currentVersion,
      interface_owner: lookup.known ? lookup.entry.owner : undefined,
    });

    counters[result.verdict] = (counters[result.verdict] ?? 0) + 1;
    for (const failed of result.gates.failed_rules) {
      gateFailures[failed] = (gateFailures[failed] ?? 0) + 1;
    }
    if (result.verdict === 'queued' && result.resend_gates.length > 0) {
      resendBlocked.push(`${event.interface_code} / ${businessKey ?? '(无单号)'}`);
    }

    // 结论落台账：《影响面清单》导出的判定 / 置信度 / 依据来自这里。
    // 人工复核过的判定不会被这次重跑覆盖（verdict_source = 'manual' 时台账拒写）。
    ledger.writeVerdict({
      event_fp: result.event_fp,
      business_key: result.business_key,
      verdict: result.verdict,
      confidence: result.confidence,
      delivery_state: result.delivery_state,
      basis: result.rules,
      evidence: result.basis,
      reason: result.reason,
      failed_step: result.failed_step,
      suggested_action: result.suggested_action,
      owner_role: result.owner_role,
      due_at: result.due_at,
      resend_allowed: result.resend_allowed,
      resend_token: result.resend_token,
      now,
    });

    items.push({
      event_fp: event.event_fp,
      interface_code: event.interface_code,
      interface_name: lookup.known ? lookup.entry.name : '未登记接口',
      business_key: businessKey ?? null,
      occurred_at: event.occurred_at,
      verdict: result.verdict,
      delivery_state: result.delivery_state,
      delivery_label: DELIVERY_STATE_LABELS[result.delivery_state],
      confidence: result.confidence,
      reason: result.reason,
      basis: result.basis,
      failed_step: result.failed_step,
      suggested_action: result.suggested_action,
      owner_role: result.owner_role ?? null,
      owner_hint: result.owner_hint ?? null,
      due_at: result.due_at ?? null,
      resend_allowed: result.resend_allowed,
      resend_token: result.resend_token ?? null,
      resend_gates: result.resend_gates.map((gate) => ({
        name: gate.name,
        label: gate.label,
        passed: gate.passed,
        message: gate.message,
      })),
      failed_rules: result.gates.failed_rules,
      rules: result.rules,
    });
  }

  return { items, counters, gate_failures: gateFailures, resend_blocked: resendBlocked };
}
