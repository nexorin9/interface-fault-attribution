import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ITSM_ONLY_STATES,
  WORKFLOW_AUDIT_KINDS,
  WORKFLOW_DRIVERS,
  WORKFLOW_REJECT_CODES,
  WORKFLOW_STATE_LABELS,
  WORKFLOW_STATES,
  WORKFLOW_TRANSITIONS,
  allowedTargets,
  advanceThroughDispatch,
  checkStateConsistency,
  checkTransition,
  isWorkflowState,
  readVerdictAtConfirm,
  readWorkflowState,
  reconcileOverturnedVerdict,
  transitionWorkflowState,
  type WorkflowLedgerLike,
} from '../src/core/workflow/state-machine.ts';
import { ItsmTicketClient } from '../src/outbound/itsm-client.ts';
import { toOutboundStore } from '../src/outbound/store.ts';
import {
  ENTRY_DECISIONS,
  buildConclusionSheet,
  submitConclusionSheet,
} from '../src/core/workflow/submit.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import type { FailureEvent } from '../src/core/types.ts';

/**
 * 业务状态机（写回与闭环③ · 任务 32）。
 *
 * 本文件锁住的四条纪律：
 *
 * 1. **五个合法迁移**一个不多一个不少，跳步 / 逆行 / 自环一律拒；
 * 2. **终态不由产品侧推进** —— 「厂商反馈 / 已关闭」只能由 ITSM 侧事件驱动；
 * 3. **每次迁移都留痕** —— 谁、何时、从哪态到哪态、依据、判定快照全落台账；
 * 4. **结论被推翻时能退回去** —— 未派单退回待复核；已派单只留跟单痕，不改工单。
 *
 * 另有一组用**真实 SQLite 台账**跑通端到端，证明状态机与台账里的实际字段对得上。
 */

const NOW = '2026-12-11T02:00:00.000Z';
const EVENT_FP = '0b8d322e0fa8fe17';
const OTHER_FP = 'd3e045da07c87f0c';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 造一个最小事件（只带状态机用得到的字段）。 */
function makeEvent(event_fp = EVENT_FP): FailureEvent {
  return {
    event_fp,
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ2026120900042',
    error_code: 'ORA-12541',
    occurred_at: '2026-12-09T22:14:07.331+08:00',
    business_keys: ['JS20261209000042'],
    evidence_refs: [
      {
        source: 'gateway-log',
        locator: 'tests/samples/gateway/gateway-2026-12-09.log:2',
        snippet: 'ORA-12541 target db unreachable',
        encoding: 'utf-8',
      },
    ],
  };
}

/** 开一个临时台账，返回 { ledger, path }。 */
async function openTempLedger(): Promise<{ ledger: Ledger; path: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'ifa-workflow-'));
  tempDirs.push(dir);
  const path = join(dir, 'ledger.sqlite');
  const { driver, driverName } = await openLedger(path);
  const ledger = new Ledger(driver, driverName);
  return { ledger, path };
}

/** 台账替身：只实现状态机用到的窄接口。 */
class FakeLedger implements WorkflowLedgerLike {
  events = new Map<string, FailureEvent>();
  states = new Map<string, { event_fp: string; state: string; actor: string; updated_at: string }>();
  transitions: {
    id: number;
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
  }[] = [];
  verdicts = new Map<string, { verdict: string; machine_verdict: string | null; verdict_source: string }>();
  private nextId = 1;

  getEvent(event_fp: string): FailureEvent | undefined {
    return this.events.get(event_fp);
  }

  getWorkflowState(event_fp: string) {
    return this.states.get(event_fp);
  }

  writeWorkflowState(row: { event_fp: string; state: string; actor: string; updated_at: string }): void {
    this.states.set(row.event_fp, { ...row });
  }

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
    const id = this.nextId;
    this.nextId += 1;
    this.transitions.push({ id, ...row });
    return id;
  }

  listWorkflowTransitions(event_fp?: string) {
    return event_fp === undefined
      ? [...this.transitions]
      : this.transitions.filter((row) => row.event_fp === event_fp);
  }

  getVerdict(event_fp: string) {
    return this.verdicts.get(event_fp);
  }

  transaction<T>(fn: () => T): T {
    return fn();
  }
}

/** 造一个台账替身，里面有一个事件 + 一条机器判定。 */
function fakeLedgerWithEvent(verdict = 'needs_resend'): FakeLedger {
  const ledger = new FakeLedger();
  ledger.events.set(EVENT_FP, makeEvent(EVENT_FP));
  ledger.verdicts.set(EVENT_FP, {
    verdict,
    machine_verdict: verdict,
    verdict_source: 'machine',
  });
  return ledger;
}

describe('业务状态机 · 五态与合法迁移表', () => {
  it('五个状态、五个合法迁移，迁移表与状态定义自洽', () => {
    expect(Object.keys(WORKFLOW_STATE_LABELS)).toHaveLength(5);
    expect(WORKFLOW_TRANSITIONS).toHaveLength(5);
    // 每条迁移的起止态都必须认识
    for (const rule of WORKFLOW_TRANSITIONS) {
      expect(isWorkflowState(rule.from)).toBe(true);
      expect(isWorkflowState(rule.to)).toBe(true);
    }
    // 「厂商反馈 / 已关闭」这两态只能由 ITSM 侧事件驱动
    const itsmRules = WORKFLOW_TRANSITIONS.filter(
      (rule) => rule.to === WORKFLOW_STATES.VENDOR_FEEDBACK || rule.to === WORKFLOW_STATES.CLOSED,
    );
    expect(itsmRules).toHaveLength(2);
    for (const rule of itsmRules) {
      expect(rule.driver).toBe(WORKFLOW_DRIVERS.ITSM);
    }
    expect(ITSM_ONLY_STATES).toEqual([WORKFLOW_STATES.VENDOR_FEEDBACK, WORKFLOW_STATES.CLOSED]);
    // 「已关闭」没有出边 —— 终态
    expect(allowedTargets(WORKFLOW_STATES.CLOSED)).toEqual([]);
  });

  it('未知状态名认不出来', () => {
    expect(isWorkflowState('pending_review')).toBe(true);
    expect(isWorkflowState('in_progress')).toBe(false);
  });
});

describe('业务状态机 · 五个合法迁移', () => {
  it('合法迁移 1：待复核 → 已确认（产品侧，人工逐条确认）', () => {
    const ledger = fakeLedgerWithEvent();
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '结论单 1 笔逐条确认：JS20261209000042',
      now: NOW,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.from).toBe(WORKFLOW_STATES.PENDING_REVIEW);
    expect(outcome.to).toBe(WORKFLOW_STATES.CONFIRMED);
    expect(readWorkflowState(ledger, EVENT_FP)).toBe(WORKFLOW_STATES.CONFIRMED);
  });

  it('合法迁移 2：已确认 → 已派单（产品侧，出站拿到回执号）', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.CONFIRMED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.DISPATCHED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '工单 TK-2026-1209-0001 回执号 0',
      now: NOW,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.from).toBe(WORKFLOW_STATES.CONFIRMED);
    expect(outcome.to).toBe(WORKFLOW_STATES.DISPATCHED);
  });

  it('合法迁移 3：已确认 → 待复核（结论被复核推翻，回退）', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.CONFIRMED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.PENDING_REVIEW,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师李四',
      basis: '复核改判：机器原判 needs_resend → 复核判定 settled',
      now: NOW,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.to).toBe(WORKFLOW_STATES.PENDING_REVIEW);
  });

  it('合法迁移 4：已派单 → 厂商反馈（ITSM 侧事件驱动）', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.DISPATCHED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.VENDOR_FEEDBACK,
      driver: WORKFLOW_DRIVERS.ITSM,
      actor: '院内 ITSM 事件',
      basis: '工单 TK-2026-1209-0001 状态变为 vendor_responded',
      now: NOW,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.to).toBe(WORKFLOW_STATES.VENDOR_FEEDBACK);
  });

  it('合法迁移 5：厂商反馈 → 已关闭（ITSM 侧事件驱动，终态）', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.VENDOR_FEEDBACK,
      actor: '院内 ITSM 事件',
      updated_at: NOW,
    });
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.CLOSED,
      driver: WORKFLOW_DRIVERS.ITSM,
      actor: '院内 ITSM 事件',
      basis: '工单 TK-2026-1209-0001 已关单',
      now: NOW,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.to).toBe(WORKFLOW_STATES.CLOSED);
  });
});

describe('业务状态机 · 非法迁移一律拒绝并给出原因', () => {
  it('非法迁移 1：跳步（待复核 → 已派单）被拒', () => {
    const ledger = fakeLedgerWithEvent();
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.DISPATCHED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '直接派单',
      now: NOW,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(WORKFLOW_REJECT_CODES.ILLEGAL_TRANSITION);
    expect(outcome.message).toContain('待复核');
    // 被拒 ⇒ 不落状态、不落留痕
    expect(readWorkflowState(ledger, EVENT_FP)).toBe('');
    expect(ledger.transitions).toHaveLength(0);
  });

  it('非法迁移 2：自环（已确认 → 已确认）被拒', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.CONFIRMED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '再确认一次',
      now: NOW,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(WORKFLOW_REJECT_CODES.SAME_STATE);
  });

  it('非法迁移 3：终态不再迁出（已关闭 → 待复核）被拒', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.CLOSED,
      actor: '院内 ITSM 事件',
      updated_at: NOW,
    });
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.PENDING_REVIEW,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '想反悔',
      now: NOW,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(WORKFLOW_REJECT_CODES.ALREADY_TERMINAL);
  });

  it('非法迁移 4：逆行（已派单 → 待复核）被拒 —— 已派单不自动改单', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.DISPATCHED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.PENDING_REVIEW,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师李四',
      basis: '想退回去重判',
      now: NOW,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(WORKFLOW_REJECT_CODES.ILLEGAL_TRANSITION);
  });

  it('非法迁移 5：驱动方不对（产品侧推「厂商反馈」）被拒', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.DISPATCHED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.VENDOR_FEEDBACK,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '产品侧自称厂商已反馈',
      now: NOW,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(WORKFLOW_REJECT_CODES.ITSM_ONLY_STATE);
  });

  it('缺署名 / 缺依据 / 事件不存在 / 状态名不认识，都被拒', () => {
    const ledger = fakeLedgerWithEvent();

    const noActor = checkTransition({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '   ',
      basis: '有依据',
    });
    expect(noActor.code).toBe(WORKFLOW_REJECT_CODES.MISSING_ACTOR);

    const noBasis = checkTransition({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '',
    });
    expect(noBasis.code).toBe(WORKFLOW_REJECT_CODES.MISSING_BASIS);

    const noEvent = checkTransition({
      ledger,
      event_fp: OTHER_FP,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '有依据',
    });
    expect(noEvent.code).toBe(WORKFLOW_REJECT_CODES.EVENT_NOT_FOUND);

    const badState = checkTransition({
      ledger,
      event_fp: EVENT_FP,
      to: 'in_progress' as never,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '有依据',
    });
    expect(badState.code).toBe(WORKFLOW_REJECT_CODES.UNKNOWN_STATE);
  });
});

describe('业务状态机 · 终态不由产品侧推进', () => {
  it('产品侧推进到「厂商反馈 / 已关闭」一律拒绝，并指向 ITSM 侧', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.DISPATCHED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    for (const target of ITSM_ONLY_STATES) {
      const outcome = transitionWorkflowState({
        ledger,
        event_fp: EVENT_FP,
        to: target,
        driver: WORKFLOW_DRIVERS.PRODUCT,
        actor: '值班工程师张三',
        basis: '产品侧自己推进',
        now: NOW,
      });
      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe(WORKFLOW_REJECT_CODES.ITSM_ONLY_STATE);
      expect(outcome.message).toContain('工单系统');
    }
    // 一次都不许落状态、落留痕
    expect(readWorkflowState(ledger, EVENT_FP)).toBe(WORKFLOW_STATES.DISPATCHED);
    expect(ledger.transitions).toHaveLength(0);
  });

  it('ITSM 侧事件驱动的两态：同一目标态换驱动方才放行', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.DISPATCHED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    const outcome = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.VENDOR_FEEDBACK,
      driver: WORKFLOW_DRIVERS.ITSM,
      actor: '院内 ITSM 事件',
      basis: '工单状态事件',
      now: NOW,
    });
    expect(outcome.ok).toBe(true);
  });
});

describe('业务状态机 · 迁移审计落库', () => {
  it('每次迁移写一行留痕：谁 / 何时 / 从哪态到哪态 / 依据 / 判定快照', async () => {
    const { ledger } = await openTempLedger();
    ledger.writeEvent(makeEvent(EVENT_FP), NOW);
    ledger.writeVerdict({
      event_fp: EVENT_FP,
      verdict: 'needs_resend',
      confidence: 0.9,
      basis: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
      evidence: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
      reason: '业务单据尚未成功落地',
      failed_step: '连接',
      suggested_action: '厂商侧补发',
      resend_allowed: true,
      resend_token: 'RT-2026-1209-01',
      now: NOW,
    });

    const confirmed = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '结论单 1 笔逐条确认',
      now: NOW,
    });
    expect(confirmed.ok).toBe(true);

    const dispatched = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.DISPATCHED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '工单 TK-2026-1209-0001 回执号 0',
      now: NOW,
    });
    expect(dispatched.ok).toBe(true);

    // 台账里能查回来
    const rows = ledger.listWorkflowTransitions(EVENT_FP);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.from_state).toBe(WORKFLOW_STATES.PENDING_REVIEW);
    expect(rows[0]?.to_state).toBe(WORKFLOW_STATES.CONFIRMED);
    expect(rows[0]?.actor).toBe('值班工程师张三');
    expect(rows[0]?.basis).toBe('结论单 1 笔逐条确认');
    expect(rows[0]?.transitioned_at).toBe(NOW);
    expect(rows[0]?.kind).toBe(WORKFLOW_AUDIT_KINDS.TRANSITION);
    // 判定快照来自台账里的生效判定
    expect(rows[0]?.verdict).toBe('needs_resend');
    expect(rows[1]?.from_state).toBe(WORKFLOW_STATES.CONFIRMED);
    expect(rows[1]?.to_state).toBe(WORKFLOW_STATES.DISPATCHED);

    // 当前态只有一条
    expect(ledger.countWorkflowStates()).toBe(1);
    expect(ledger.getWorkflowState(EVENT_FP)?.state).toBe(WORKFLOW_STATES.DISPATCHED);
    expect(ledger.countWorkflowTransitions()).toBe(2);
    ledger.close();
  });

  it('留痕只增不改：同一事件迁多次，历史全在', async () => {
    const { ledger } = await openTempLedger();
    ledger.writeEvent(makeEvent(EVENT_FP), NOW);
    ledger.writeWorkflowState({
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.PENDING_REVIEW,
      actor: '',
      updated_at: NOW,
    });
    transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '确认',
      now: NOW,
    });
    transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.PENDING_REVIEW,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师李四',
      basis: '复核推翻',
      now: NOW,
    });
    transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '重新确认',
      now: NOW,
    });
    const rows = ledger.listWorkflowTransitions(EVENT_FP);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.to_state)).toEqual([
      WORKFLOW_STATES.CONFIRMED,
      WORKFLOW_STATES.PENDING_REVIEW,
      WORKFLOW_STATES.CONFIRMED,
    ]);
    // 当前态是最后一次迁移的结果
    expect(ledger.getWorkflowState(EVENT_FP)?.state).toBe(WORKFLOW_STATES.CONFIRMED);
    // 「确认时的判定快照」取最近一次迁入已确认的那条
    expect(readVerdictAtConfirm(ledger, EVENT_FP)).toBe('');
    ledger.close();
  });

  it('状态与留痕写在同一事务里：写留痕失败 ⇒ 状态也不落', async () => {
    const { ledger } = await openTempLedger();
    ledger.writeEvent(makeEvent(EVENT_FP), NOW);

    const broken = new Proxy(ledger, {
      get(target, prop, receiver) {
        if (prop === 'recordWorkflowTransition') {
          return () => {
            throw new Error('留痕写不进去');
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Ledger;

    expect(() =>
      transitionWorkflowState({
        ledger: broken,
        event_fp: EVENT_FP,
        to: WORKFLOW_STATES.CONFIRMED,
        driver: WORKFLOW_DRIVERS.PRODUCT,
        actor: '值班工程师张三',
        basis: '确认',
        now: NOW,
      }),
    ).toThrow('留痕写不进去');

    // 事务回滚 ⇒ 状态没落
    expect(ledger.getWorkflowState(EVENT_FP)).toBeUndefined();
    expect(ledger.countWorkflowTransitions()).toBe(0);
    ledger.close();
  });
});

describe('业务状态机 · 状态与归属结论的一致性检查', () => {
  it('结论未被推翻 ⇒ 一致，无需处置', () => {
    const ledger = fakeLedgerWithEvent('needs_resend');
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.CONFIRMED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    ledger.transitions.push({
      id: 1,
      event_fp: EVENT_FP,
      kind: WORKFLOW_AUDIT_KINDS.TRANSITION,
      from_state: WORKFLOW_STATES.PENDING_REVIEW,
      to_state: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '确认',
      note: '',
      verdict: 'needs_resend',
      transitioned_at: NOW,
    });
    const report = checkStateConsistency(ledger, EVENT_FP);
    expect(report.consistent).toBe(true);
    expect(report.should_roll_back).toBe(false);
    expect(report.follow_up_required).toBe(false);
  });

  it('结论被复核推翻且尚未派单 ⇒ 退回待复核并留痕', () => {
    const ledger = fakeLedgerWithEvent('needs_resend');
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.CONFIRMED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    ledger.transitions.push({
      id: 1,
      event_fp: EVENT_FP,
      kind: WORKFLOW_AUDIT_KINDS.TRANSITION,
      from_state: WORKFLOW_STATES.PENDING_REVIEW,
      to_state: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '确认',
      note: '',
      verdict: 'needs_resend',
      transitioned_at: NOW,
    });
    // 复核改判：机器原判 needs_resend，复核判定 settled
    ledger.verdicts.set(EVENT_FP, {
      verdict: 'settled',
      machine_verdict: 'needs_resend',
      verdict_source: 'manual',
    });

    const report = checkStateConsistency(ledger, EVENT_FP);
    expect(report.consistent).toBe(false);
    expect(report.verdict_overturned).toBe(true);
    expect(report.should_roll_back).toBe(true);

    const outcome = reconcileOverturnedVerdict({
      ledger,
      event_fp: EVENT_FP,
      actor: '值班工程师李四',
      now: NOW,
    });
    expect(outcome.changed).toBe(true);
    expect(readWorkflowState(ledger, EVENT_FP)).toBe(WORKFLOW_STATES.PENDING_REVIEW);
    // 回退也是一次真实迁移 ⇒ 有留痕
    const rows = ledger.listWorkflowTransitions(EVENT_FP);
    expect(rows).toHaveLength(2);
    expect(rows[1]?.from_state).toBe(WORKFLOW_STATES.CONFIRMED);
    expect(rows[1]?.to_state).toBe(WORKFLOW_STATES.PENDING_REVIEW);
    expect(rows[1]?.basis).toContain('结论被复核推翻');
  });

  it('重新分类改了判定也算推翻（确认时快照 ≠ 当前判定）', () => {
    const ledger = fakeLedgerWithEvent('needs_resend');
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.CONFIRMED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    ledger.transitions.push({
      id: 1,
      event_fp: EVENT_FP,
      kind: WORKFLOW_AUDIT_KINDS.TRANSITION,
      from_state: WORKFLOW_STATES.PENDING_REVIEW,
      to_state: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '确认',
      note: '',
      verdict: 'needs_resend',
      transitioned_at: NOW,
    });
    // 退费后重算：机器重跑把判定改成了 reject
    ledger.verdicts.set(EVENT_FP, {
      verdict: 'reject',
      machine_verdict: 'reject',
      verdict_source: 'machine',
    });
    const report = checkStateConsistency(ledger, EVENT_FP);
    expect(report.verdict_overturned).toBe(true);
    expect(report.should_roll_back).toBe(true);
    expect(report.reason).toContain('needs_resend');
  });

  it('已派单时结论被推翻 ⇒ 不回退，只留跟单痕', () => {
    const ledger = fakeLedgerWithEvent('needs_resend');
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.DISPATCHED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    ledger.transitions.push({
      id: 1,
      event_fp: EVENT_FP,
      kind: WORKFLOW_AUDIT_KINDS.TRANSITION,
      from_state: WORKFLOW_STATES.PENDING_REVIEW,
      to_state: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: '值班工程师张三',
      basis: '确认',
      note: '',
      verdict: 'needs_resend',
      transitioned_at: NOW,
    });
    ledger.verdicts.set(EVENT_FP, {
      verdict: 'settled',
      machine_verdict: 'needs_resend',
      verdict_source: 'manual',
    });

    const report = checkStateConsistency(ledger, EVENT_FP);
    expect(report.consistent).toBe(false);
    expect(report.should_roll_back).toBe(false);
    expect(report.follow_up_required).toBe(true);

    const outcome = reconcileOverturnedVerdict({
      ledger,
      event_fp: EVENT_FP,
      actor: '值班工程师李四',
      now: NOW,
    });
    expect(outcome.changed).toBe(false);
    // 状态没改
    expect(readWorkflowState(ledger, EVENT_FP)).toBe(WORKFLOW_STATES.DISPATCHED);
    // 但留了一条跟单痕
    const rows = ledger.listWorkflowTransitions(EVENT_FP);
    expect(rows).toHaveLength(2);
    expect(rows[1]?.kind).toBe(WORKFLOW_AUDIT_KINDS.FOLLOWUP);
    expect(rows[1]?.from_state).toBe(WORKFLOW_STATES.DISPATCHED);
    expect(rows[1]?.to_state).toBe(WORKFLOW_STATES.DISPATCHED);
  });

  it('还没进流程的事件不做一致性处置', () => {
    const ledger = fakeLedgerWithEvent();
    const report = checkStateConsistency(ledger, EVENT_FP);
    expect(report.consistent).toBe(true);
    expect(report.state).toBe('');
    const outcome = reconcileOverturnedVerdict({
      ledger,
      event_fp: EVENT_FP,
      actor: '值班工程师李四',
      now: NOW,
    });
    expect(outcome.changed).toBe(false);
    expect(ledger.transitions).toHaveLength(0);
  });
});

describe('业务状态机 · 写回闭环的编排（待复核 → 已确认 → 已派单）', () => {
  it('拿到工单号 ⇒ 两步都走完，状态到「已派单」', () => {
    const ledger = fakeLedgerWithEvent();
    const outcome = advanceThroughDispatch({
      ledger,
      event_fp: EVENT_FP,
      actor: '值班工程师张三',
      confirmed_business_keys: ['JS20261209000042'],
      ticket_id: 'TK-STUB-0001',
      receipt_code: '0',
      now: NOW,
    });
    expect(outcome.dispatched).toBe(true);
    expect(outcome.state).toBe(WORKFLOW_STATES.DISPATCHED);
    expect(ledger.transitions.map((row) => row.to_state)).toEqual([
      WORKFLOW_STATES.CONFIRMED,
      WORKFLOW_STATES.DISPATCHED,
    ]);
    expect(ledger.transitions[1]?.basis).toContain('TK-STUB-0001');
  });

  it('没拿到工单号（送不出去）⇒ 只到「已确认」，不推进到已派单', () => {
    const ledger = fakeLedgerWithEvent();
    const outcome = advanceThroughDispatch({
      ledger,
      event_fp: EVENT_FP,
      actor: '值班工程师张三',
      confirmed_business_keys: ['JS20261209000042'],
      now: NOW,
    });
    expect(outcome.dispatched).toBe(false);
    expect(outcome.state).toBe(WORKFLOW_STATES.CONFIRMED);
    expect(ledger.transitions).toHaveLength(1);
    expect(ledger.transitions[0]?.to_state).toBe(WORKFLOW_STATES.CONFIRMED);
  });

  it('幂等重跑（已派单）⇒ 两步都不再迁，不重复写留痕', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.DISPATCHED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    const outcome = advanceThroughDispatch({
      ledger,
      event_fp: EVENT_FP,
      actor: '值班工程师李四',
      confirmed_business_keys: ['JS20261209000042'],
      ticket_id: 'TK-STUB-0001',
      receipt_code: '0',
      now: NOW,
    });
    expect(outcome.dispatched).toBe(true);
    expect(outcome.message).toContain('幂等命中');
    // 一次留痕都不新增
    expect(ledger.transitions).toHaveLength(0);
    expect(readWorkflowState(ledger, EVENT_FP)).toBe(WORKFLOW_STATES.DISPATCHED);
  });

  it('已在「已确认」时重跑 ⇒ 不重复写确认留痕，直接推进到已派单', () => {
    const ledger = fakeLedgerWithEvent();
    ledger.states.set(EVENT_FP, {
      event_fp: EVENT_FP,
      state: WORKFLOW_STATES.CONFIRMED,
      actor: '值班工程师张三',
      updated_at: NOW,
    });
    const outcome = advanceThroughDispatch({
      ledger,
      event_fp: EVENT_FP,
      actor: '值班工程师张三',
      confirmed_business_keys: ['JS20261209000042'],
      ticket_id: 'TK-STUB-0001',
      receipt_code: '0',
      now: NOW,
    });
    expect(outcome.dispatched).toBe(true);
    expect(ledger.transitions).toHaveLength(1);
    expect(ledger.transitions[0]?.to_state).toBe(WORKFLOW_STATES.DISPATCHED);
  });

  it('重投成功 ⇒ 从「已确认」补推进到「已派单」（状态链完整）', async () => {
    const { ledger } = await openTempLedger();
    const event = makeEvent(EVENT_FP);
    ledger.writeEvent(event, NOW);
    ledger.writeVerdict({
      event_fp: EVENT_FP,
      business_key: 'JS20261209000042',
      verdict: 'needs_resend',
      confidence: 0.92,
      basis: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
      evidence: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
      reason: '业务单据尚未成功落地',
      failed_step: '连接',
      suggested_action: '厂商侧补发',
      resend_allowed: true,
      resend_token: 'RT-2026-1209-01',
      now: NOW,
    });
    const sheet = buildConclusionSheet(ledger, EVENT_FP);
    const gate = submitConclusionSheet({
      ledger,
      sheet: sheet!,
      selection: [{ business_key: 'JS20261209000042', decision: ENTRY_DECISIONS.CHECKED }],
      confirmed_by: '值班工程师张三',
    });
    expect(gate.ok).toBe(true);

    // ① 端点不可达 ⇒ 结果未知 ⇒ 进待重投队列；状态只到「已确认」
    const dead = new ItsmTicketClient({
      base_url: 'http://127.0.0.1:1',
      token: 'real-token-123',
      timeout_ms: 300,
      max_retries: 0,
      store: toOutboundStore(ledger),
    });
    const failed = await dead.submit(gate.request!);
    expect(failed.ok).toBe(false);
    expect(failed.status).toBe('queued_for_retry');

    const stopAtConfirmed = advanceThroughDispatch({
      ledger,
      event_fp: EVENT_FP,
      actor: gate.request!.confirmed_by,
      confirmed_business_keys: gate.permit.allowed.map((e) => e.business_key),
      now: NOW,
    });
    expect(stopAtConfirmed.dispatched).toBe(false);
    expect(ledger.getWorkflowState(EVENT_FP)?.state).toBe(WORKFLOW_STATES.CONFIRMED);

    // ② 端点恢复 ⇒ 人工重投 ⇒ 拿回同一张工单 ⇒ 补推进到「已派单」
    const received: string[] = [];
    const server: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        received.push(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: '0', data: { ticket_id: 'TK-STUB-0001' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const alive = new ItsmTicketClient({
        base_url: `http://127.0.0.1:${port}`,
        token: 'real-token-123',
        store: toOutboundStore(ledger),
      });
      const outcomes = await alive.retryPending();
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.ok).toBe(true);
      expect(outcomes[0]?.ticket_id).toBe('TK-STUB-0001');
      // 幂等键不变 ⇒ 服务端只收到一次
      expect(received).toHaveLength(1);

      const resolved = alive.outboundStore.listPending('resolved');
      expect(resolved).toHaveLength(1);
      const payload = JSON.parse(resolved[0]!.payload) as {
        confirmed_by: string;
        affected_business_keys: string[];
      };
      const advance = advanceThroughDispatch({
        ledger,
        event_fp: resolved[0]!.event_fp,
        actor: payload.confirmed_by,
        confirmed_business_keys: payload.affected_business_keys,
        ticket_id: resolved[0]!.ticket_id,
        now: NOW,
      });
      expect(advance.dispatched).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 状态链完整：待复核 → 已确认 → 已派单，各一行留痕
    expect(ledger.getWorkflowState(EVENT_FP)?.state).toBe(WORKFLOW_STATES.DISPATCHED);
    const rows = ledger.listWorkflowTransitions(EVENT_FP);
    expect(rows.map((row) => row.to_state)).toEqual([
      WORKFLOW_STATES.CONFIRMED,
      WORKFLOW_STATES.DISPATCHED,
    ]);
    ledger.close();
  });
});

describe('业务状态机 · 与写回闭环端到端（真实 SQLite 台账 + 本地 ITSM 端点）', () => {
  it('闸门放行 ⇒ 待复核→已确认；出站拿到工单号 ⇒ 已确认→已派单', async () => {
    const { ledger } = await openTempLedger();
    const event = makeEvent(EVENT_FP);
    ledger.writeEvent(event, NOW);
    ledger.writeEvidenceRefs(event.event_fp, event.evidence_refs);
    ledger.writeVerdict({
      event_fp: EVENT_FP,
      business_key: 'JS20261209000042',
      verdict: 'needs_resend',
      confidence: 0.92,
      basis: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
      evidence: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
      reason: '业务单据尚未成功落地',
      failed_step: '连接',
      suggested_action: '厂商侧补发',
      resend_allowed: true,
      resend_token: 'RT-2026-1209-01',
      now: NOW,
    });

    // ① 人工确认闸门（任务 31）：逐条表态 + 填确认人 ⇒ 放行
    const sheet = buildConclusionSheet(ledger, EVENT_FP);
    expect(sheet).toBeDefined();
    const gate = submitConclusionSheet({
      ledger,
      sheet: sheet!,
      selection: [{ business_key: 'JS20261209000042', decision: ENTRY_DECISIONS.CHECKED }],
      confirmed_by: '值班工程师张三',
    });
    expect(gate.ok).toBe(true);
    expect(gate.request).toBeDefined();

    // ② 闸门放行 ⇒ 状态推进到「已确认」
    const confirmed = transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: gate.permit.confirmed_by,
      basis: `人工逐条确认结论单：${gate.permit.allowed.map((e) => e.business_key).join('、')}`,
      now: NOW,
    });
    expect(confirmed.ok).toBe(true);

    // ③ 出站：本地起一个真 HTTP 端点当院内 ITSM（协议替身只在测试数据层）
    const received: string[] = [];
    const server: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        received.push(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: '0', data: { ticket_id: 'TK-REAL-0001' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const client = new ItsmTicketClient({
        base_url: `http://127.0.0.1:${port}`,
        token: 'real-token-123',
        store: toOutboundStore(ledger),
      });
      const outcome = await client.submit(gate.request!);
      expect(outcome.ok).toBe(true);
      expect(outcome.ticket_id).toBe('TK-REAL-0001');
      expect(received).toHaveLength(1);

      // ④ 拿到工单号 ⇒ 状态推进到「已派单」
      const dispatched = transitionWorkflowState({
        ledger,
        event_fp: EVENT_FP,
        to: WORKFLOW_STATES.DISPATCHED,
        driver: WORKFLOW_DRIVERS.PRODUCT,
        actor: gate.request!.confirmed_by,
        basis: `工单 ${outcome.ticket_id} 回执号 ${outcome.receipt_code ?? '-'}`,
        now: NOW,
      });
      expect(dispatched.ok).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // ⑤ 台账里查得到完整的状态链与留痕
    expect(ledger.getWorkflowState(EVENT_FP)?.state).toBe(WORKFLOW_STATES.DISPATCHED);
    const rows = ledger.listWorkflowTransitions(EVENT_FP);
    expect(rows.map((row) => row.to_state)).toEqual([
      WORKFLOW_STATES.CONFIRMED,
      WORKFLOW_STATES.DISPATCHED,
    ]);
    expect(rows[0]?.actor).toBe('值班工程师张三');
    expect(rows[1]?.basis).toContain('TK-REAL-0001');
    expect(rows[1]?.verdict).toBe('needs_resend');
    ledger.close();
  });

  it('送不出去（结果未知）⇒ 状态停在「已确认」，不推进到已派单', async () => {
    const { ledger } = await openTempLedger();
    const event = makeEvent(EVENT_FP);
    ledger.writeEvent(event, NOW);
    ledger.writeVerdict({
      event_fp: EVENT_FP,
      business_key: 'JS20261209000042',
      verdict: 'needs_resend',
      confidence: 0.92,
      basis: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
      evidence: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
      reason: '业务单据尚未成功落地',
      failed_step: '连接',
      suggested_action: '厂商侧补发',
      resend_allowed: true,
      resend_token: 'RT-2026-1209-01',
      now: NOW,
    });

    const sheet = buildConclusionSheet(ledger, EVENT_FP);
    const gate = submitConclusionSheet({
      ledger,
      sheet: sheet!,
      selection: [{ business_key: 'JS20261209000042', decision: ENTRY_DECISIONS.CHECKED }],
      confirmed_by: '值班工程师张三',
    });
    expect(gate.ok).toBe(true);
    transitionWorkflowState({
      ledger,
      event_fp: EVENT_FP,
      to: WORKFLOW_STATES.CONFIRMED,
      driver: WORKFLOW_DRIVERS.PRODUCT,
      actor: gate.permit.confirmed_by,
      basis: '人工逐条确认结论单',
      now: NOW,
    });

    // 连不上 ⇒ 结果未知 ⇒ 进待重投队列，**不**推进到已派单
    const client = new ItsmTicketClient({
      base_url: 'http://127.0.0.1:1',
      token: 'real-token-123',
      timeout_ms: 300,
      max_retries: 0,
      store: toOutboundStore(ledger),
    });
    const outcome = await client.submit(gate.request!);
    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe('queued_for_retry');

    expect(ledger.getWorkflowState(EVENT_FP)?.state).toBe(WORKFLOW_STATES.CONFIRMED);
    expect(ledger.listWorkflowTransitions(EVENT_FP)).toHaveLength(1);
    ledger.close();
  });
});
