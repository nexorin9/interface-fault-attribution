import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  RECOMPUTE_REASONS,
  RECOMPUTE_TRIGGERS,
  RecomputeEngine,
  STALE_MARK_STATES,
  classifyTrigger,
  decideRecompute,
  detectStatusChanges,
  resolveRecomputeConfig,
  type HisOrderState,
  type HisOrderStateSource,
  type OrderStatusChange,
} from '../src/core/attribution/recompute.ts';
import { IndexStore } from '../src/core/attribution/index-store.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import { ORPHAN_REASONS, type FailureEvent } from '../src/core/types.ts';

/**
 * 增量重算与失效标记（归属索引引擎⑦）的边界用例。
 *
 * 测试替身只出现在本文件（测试数据层）：产品代码里的重算与留痕
 * 不依赖任何替身，HIS 只读视图的真实适配器在
 * `src/adapters/sql-view/order-status-source.ts`。
 */

const EVENT_FP = 'aa11bb22cc33dd44';
const OTHER_FP = 'bb22cc33dd44ee55';
const LOCATOR = 'tests/samples/gateway/gateway-2026-12-09.log:17';
const KEY = 'JS20261209000042';
const NEW_KEY = 'JS20261209000099';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 一条已定位的失败事件（真实形态）。 */
function makeEvent(overrides: Partial<FailureEvent> = {}): FailureEvent {
  return {
    event_fp: EVENT_FP,
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261209001255',
    error_code: 'ORA-12541',
    occurred_at: '2026-12-09T22:18:12.330+08:00',
    business_keys: [KEY],
    evidence_refs: [
      {
        source: 'gateway-log',
        locator: LOCATOR,
        snippet:
          '2026-12-09 22:18:12.330 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001255 ' +
          'code=ORA-12541 biz=JS20261209000042 msg="目标库连接超时" retry=0',
        encoding: 'utf-8',
      },
    ],
    ...overrides,
  };
}

/** HIS 侧单据状态。 */
function hisOrder(overrides: Partial<HisOrderState> = {}): HisOrderState {
  return {
    business_key: KEY,
    status: '已提交',
    updated_at: '2026-12-09T22:20:00.000+08:00',
    dept: '心内科',
    amount: 1280.5,
    interface_code: 'IF_SETTLE_UPLOAD',
    ...overrides,
  };
}

/** 内存版 HIS 单据状态来源（测试替身）。 */
class FakeOrderSource implements HisOrderStateSource {
  readonly id = 'his-view';

  readonly orders = new Map<string, HisOrderState>();
  unavailable = false;

  constructor(orders: readonly HisOrderState[] = []) {
    for (const order of orders) this.orders.set(order.business_key, order);
  }

  async fetchOrder(business_key: string): Promise<HisOrderState | undefined> {
    if (this.unavailable) throw new Error('ORA-12541: TNS:listener does not currently know of service');
    return this.orders.get(business_key);
  }
}

/** 开一个临时台账，返回 { ledger, store }。 */
async function openTempStore(): Promise<{ ledger: Ledger; store: IndexStore }> {
  const dir = mkdtempSync(join(tmpdir(), 'ifa-recompute-'));
  tempDirs.push(dir);
  const path = join(dir, 'ledger.sqlite');
  const { driver, driverName } = await openLedger(path);
  const ledger = new Ledger(driver, driverName);
  const store = new IndexStore(ledger, { now: () => '2026-12-10T09:00:00.000Z' });
  return { ledger, store };
}

/** 造一个已定位并落库的事件。 */
async function seedSettledEvent(
  ledger: Ledger,
  store: IndexStore,
  options: { key?: string; event_fp?: string; ticket_id?: string } = {},
): Promise<FailureEvent> {
  const key = options.key ?? KEY;
  const event = makeEvent({
    event_fp: options.event_fp ?? EVENT_FP,
    business_keys: [key],
  });
  store.record({
    event,
    verdict: 'settled',
    reason: `按单键归属到 ${key}`,
    business_keys: [key],
    key_kinds: { [key]: 'settlement' },
    ticket: options.ticket_id
      ? { ticket_id: options.ticket_id, interface_code: 'IF_SETTLE_UPLOAD', error_code: 'ORA-12541' }
      : undefined,
  });
  void ledger;
  return event;
}

/** 一次状态变更。 */
function change(overrides: Partial<OrderStatusChange> = {}): OrderStatusChange {
  return {
    business_key: KEY,
    trigger: RECOMPUTE_TRIGGERS.REFUND,
    previous_status: '已提交',
    current_status: '已退费',
    changed_at: '2026-12-10T02:00:00.000+08:00',
    ...overrides,
  };
}

describe('归属索引引擎⑦ · 增量重算与失效标记', () => {
  describe('状态变更触发重算', () => {
    it('状态变更把命中该单号的归属边标记为待重算', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const engine = new RecomputeEngine(ledger, new FakeOrderSource(), {
        now: () => '2026-12-10T09:00:00.000Z',
      });

      const marks = engine.markStale(change());
      expect(marks).toHaveLength(1);
      expect(marks[0]?.event_fp).toBe(EVENT_FP);
      expect(marks[0]?.business_key).toBe(KEY);
      expect(marks[0]?.trigger).toBe(RECOMPUTE_TRIGGERS.REFUND);
      expect(ledger.countStaleMarks(STALE_MARK_STATES.PENDING)).toBe(1);
    });

    it('结论变化时写入变更审计（前后结论 / 依据行 / 重算时间 / 触发原因）', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const source = new FakeOrderSource([hisOrder({ status: '已退费' })]);
      const engine = new RecomputeEngine(ledger, source, { now: () => '2026-12-10T09:00:00.000Z' });

      const marks = engine.markStale(change());
      const outcome = await engine.recomputeMark(marks[0] as never);

      expect(outcome.changed).toBe(true);
      expect(outcome.audit_written).toBe(true);
      expect(outcome.reason_code).toBe(RECOMPUTE_REASONS.INVALIDATED);
      expect(outcome.basis).toContain(LOCATOR);

      const audits = ledger.listRecomputeAudits(EVENT_FP);
      expect(audits).toHaveLength(1);
      expect(audits[0]?.previous_verdict).toBe('settled');
      expect(audits[0]?.new_verdict).toBe('reject');
      expect(audits[0]?.trigger_kind).toBe('refund');
      expect(audits[0]?.recomputed_at).toBe('2026-12-10T09:00:00.000Z');
      expect(audits[0]?.new_reason).toContain('已无后续处理空间');
      expect(JSON.parse(audits[0]?.basis ?? '[]')).toContain(LOCATOR);
    });

    it('退费后归属边被撤掉，事件判定改为 reject', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const source = new FakeOrderSource([hisOrder({ status: '已退费' })]);
      const engine = new RecomputeEngine(ledger, source, { now: () => '2026-12-10T09:00:00.000Z' });

      const marks = engine.markStale(change());
      const outcome = await engine.recomputeMark(marks[0] as never);

      expect(outcome.new_verdict).toBe('reject');
      expect(outcome.applied).toBe(true);
      expect(ledger.listAttributionsByBusinessKey(KEY)).toHaveLength(0);
      expect(ledger.getEventState(EVENT_FP)?.verdict).toBe('reject');
      expect(ledger.getEventState(EVENT_FP)?.reason_code).toBe(RECOMPUTE_REASONS.INVALIDATED);
    });

    it('查无此单时原归属结论失效', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const engine = new RecomputeEngine(ledger, new FakeOrderSource(), {
        now: () => '2026-12-10T09:00:00.000Z',
      });

      const marks = engine.markStale(change({ trigger: RECOMPUTE_TRIGGERS.OTHER }));
      const outcome = await engine.recomputeMark(marks[0] as never);

      expect(outcome.changed).toBe(true);
      expect(outcome.reason).toContain('查无此单');
      expect(ledger.listAttributionsByBusinessKey(KEY)).toHaveLength(0);
    });

    it('接口语义不符时原归属结论失效', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const source = new FakeOrderSource([
        hisOrder({ status: '已提交', interface_code: 'IF_LIS_ORDER' }),
      ]);
      const engine = new RecomputeEngine(ledger, source, { now: () => '2026-12-10T09:00:00.000Z' });

      const marks = engine.markStale(change({ trigger: RECOMPUTE_TRIGGERS.OTHER }));
      const outcome = await engine.recomputeMark(marks[0] as never);

      expect(outcome.changed).toBe(true);
      expect(outcome.reason).toContain('与失败接口');
      expect(ledger.listAttributionsByBusinessKey(KEY)).toHaveLength(0);
    });

    it('改单生成新单号时归属转移到新单据', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const source = new FakeOrderSource([
        hisOrder({ status: '已改单' }),
        hisOrder({ business_key: NEW_KEY, status: '已改单', supersedes: KEY }),
      ]);
      const engine = new RecomputeEngine(ledger, source, { now: () => '2026-12-10T09:00:00.000Z' });

      const marks = engine.markStale(
        change({ trigger: RECOMPUTE_TRIGGERS.AMEND, current_status: '已改单', new_business_key: NEW_KEY }),
      );
      const outcome = await engine.recomputeMark(marks[0] as never);

      expect(outcome.changed).toBe(true);
      expect(outcome.reason_code).toBe(RECOMPUTE_REASONS.TRANSFERRED);
      expect(outcome.new_business_key).toBe(NEW_KEY);
      expect(outcome.new_verdict).toBe('settled');
      expect(ledger.listAttributionsByBusinessKey(KEY)).toHaveLength(0);
      expect(ledger.listAttributionsByBusinessKey(NEW_KEY).map((row) => row.event_fp)).toEqual([
        EVENT_FP,
      ]);
    });
  });

  describe('结论不变不重复写审计', () => {
    it('状态变了但归属对象与接口语义都没变时不写变更审计', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const source = new FakeOrderSource([hisOrder({ status: '已结算' })]);
      const engine = new RecomputeEngine(ledger, source, { now: () => '2026-12-10T09:00:00.000Z' });

      const marks = engine.markStale(
        change({ trigger: RECOMPUTE_TRIGGERS.SETTLE, current_status: '已结算' }),
      );
      const outcome = await engine.recomputeMark(marks[0] as never);

      expect(outcome.changed).toBe(false);
      expect(outcome.audit_written).toBe(false);
      expect(ledger.countRecomputeAudits()).toBe(0);
      expect(ledger.listAttributionsByBusinessKey(KEY)).toHaveLength(1);
      expect(ledger.getEventState(EVENT_FP)?.verdict).toBe('settled');
      expect(ledger.countStaleMarks(STALE_MARK_STATES.RESOLVED)).toBe(1);
    });

    it('重复重算同一条标记不会重复写审计', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const source = new FakeOrderSource([hisOrder({ status: '已退费' })]);
      const engine = new RecomputeEngine(ledger, source, { now: () => '2026-12-10T09:00:00.000Z' });

      const marks = engine.markStale(change());
      await engine.recomputeMark(marks[0] as never);
      // 标记已结掉，重复重算是幂等重放，不应再写一行审计。
      const settled = engine.listMarks(STALE_MARK_STATES.RESOLVED);
      expect(settled).toHaveLength(1);
      const replay = await engine.recomputeMark(settled[0] as never);

      expect(replay.idempotent).toBe(true);
      expect(replay.audit_written).toBe(false);
      expect(ledger.countRecomputeAudits()).toBe(1);
    });
  });

  describe('已派单不被自动改写', () => {
    it('事件已挂工单时结论变化只留痕，不改归属边也不改工单', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store, { ticket_id: 'TKT-2026-0001' });
      const source = new FakeOrderSource([hisOrder({ status: '已退费' })]);
      const engine = new RecomputeEngine(ledger, source, { now: () => '2026-12-10T09:00:00.000Z' });

      const marks = engine.markStale(change());
      const outcome = await engine.recomputeMark(marks[0] as never);

      expect(outcome.changed).toBe(true);
      expect(outcome.applied).toBe(false);
      expect(outcome.follow_up_required).toBe(true);
      expect(outcome.ticket_id).toBe('TKT-2026-0001');

      // 归属边与事件判定原样保留。
      expect(ledger.listAttributionsByBusinessKey(KEY)).toHaveLength(1);
      expect(ledger.getEventState(EVENT_FP)?.verdict).toBe('settled');
      // 工单内容没有被改写。
      expect(ledger.getTicketByEventFp(EVENT_FP)?.ticket_id).toBe('TKT-2026-0001');
      // 但变更留痕了，并标了「需人工跟单」。
      const audits = ledger.listRecomputeAudits(EVENT_FP);
      expect(audits).toHaveLength(1);
      expect(audits[0]?.applied).toBe(0);
      expect(audits[0]?.follow_up_required).toBe(1);
      expect(audits[0]?.ticket_id).toBe('TKT-2026-0001');
      expect(ledger.countStaleMarks(STALE_MARK_STATES.PENDING_FOLLOWUP)).toBe(1);
    });

    it('重算不产生任何出站副作用：工单与工单边条数不变', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store, { ticket_id: 'TKT-2026-0002' });
      const source = new FakeOrderSource([hisOrder({ status: '已退费' })]);
      const engine = new RecomputeEngine(ledger, source, { now: () => '2026-12-10T09:00:00.000Z' });

      const before = ledger.countTickets();
      const marks = engine.markStale(change());
      await engine.recomputeMark(marks[0] as never);

      expect(ledger.countTickets()).toBe(before);
      expect(ledger.listTicketLinks('TKT-2026-0002').map((link) => link.event_fp)).toEqual([
        EVENT_FP,
      ]);
    });
  });

  describe('源不可用时结论保持不变', () => {
    it('HIS 侧不可用不改变归属结论，也不写变更审计', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const source = new FakeOrderSource();
      source.unavailable = true;
      const engine = new RecomputeEngine(ledger, source, { now: () => '2026-12-10T09:00:00.000Z' });

      const marks = engine.markStale(change());
      const outcome = await engine.recomputeMark(marks[0] as never);

      expect(outcome.changed).toBe(false);
      expect(outcome.audit_written).toBe(false);
      expect(outcome.reason_code).toBe(RECOMPUTE_REASONS.SOURCE_UNAVAILABLE);
      expect(outcome.reason).toContain('保持不变');
      // 归属边与判定原样。
      expect(ledger.listAttributionsByBusinessKey(KEY)).toHaveLength(1);
      expect(ledger.getEventState(EVENT_FP)?.verdict).toBe('settled');
      // 标记仍待重算，等 HIS 恢复后再算。
      expect(ledger.countStaleMarks(STALE_MARK_STATES.PENDING)).toBe(1);
      expect(ledger.countRecomputeAudits()).toBe(0);
    });
  });

  describe('批量重算', () => {
    it('多条状态变更逐条重算并产出可核对的结论', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store, { key: KEY });
      await seedSettledEvent(ledger, store, { key: 'JS20261209000051', event_fp: OTHER_FP });
      const source = new FakeOrderSource([
        hisOrder({ status: '已退费' }),
        hisOrder({ business_key: 'JS20261209000051', status: '已结算' }),
      ]);
      const engine = new RecomputeEngine(ledger, source, { now: () => '2026-12-10T09:00:00.000Z' });

      const result = await engine.recomputeBatch([
        change(),
        change({
          business_key: 'JS20261209000051',
          trigger: RECOMPUTE_TRIGGERS.SETTLE,
          current_status: '已结算',
        }),
      ]);

      expect(result.counters.changes).toBe(2);
      expect(result.counters.marked).toBe(2);
      expect(result.counters.recomputed).toBe(2);
      expect(result.counters.changed).toBe(1);
      expect(result.counters.unchanged).toBe(1);
      expect(result.counters.audits).toBe(1);
      expect(result.outcomes).toHaveLength(2);
      expect(ledger.countRecomputeAudits()).toBe(1);
    });

    it('未命中任何归属边的状态变更不产生标记', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const engine = new RecomputeEngine(ledger, new FakeOrderSource(), {
        now: () => '2026-12-10T09:00:00.000Z',
      });

      const result = await engine.recomputeBatch([
        change({ business_key: 'JS20261209999999' }),
      ]);

      expect(result.counters.marked).toBe(0);
      expect(result.counters.unaffected).toBe(1);
      expect(ledger.countStaleMarks()).toBe(0);
    });

    it('批量重算受有界队列保护：溢出落盘不丢，丢弃恒为 0', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const source = new FakeOrderSource([hisOrder({ status: '已退费' })]);
      const engine = new RecomputeEngine(
        ledger,
        source,
        {
          now: () => '2026-12-10T09:00:00.000Z',
          config: { queue_capacity: 1, wait_timeout_ms: 0 },
          pending: ledger,
          metrics: ledger,
        },
      );

      const result = await engine.recomputeBatch([change(), change()]);

      expect(result.backpressure.dropped).toBe(0);
      expect(result.backpressure.spilled).toBeGreaterThan(0);
      // 溢出项落盘为待处理项，一件都没丢。
      expect(ledger.countPendingIngest()).toBe(result.backpressure.spilled);
    });
  });

  describe('幂等与配置', () => {
    it('同一状态变更重复到达不产生第二条标记', async () => {
      const { ledger, store } = await openTempStore();
      await seedSettledEvent(ledger, store);
      const engine = new RecomputeEngine(ledger, new FakeOrderSource(), {
        now: () => '2026-12-10T09:00:00.000Z',
      });

      engine.markStale(change());
      engine.markStale(change());

      expect(ledger.countStaleMarks()).toBe(1);
    });

    it('配置非法当场抛错，不静默回退默认值', () => {
      expect(() => resolveRecomputeConfig({ queue_capacity: 0 })).toThrow(/队列容量非法/);
      expect(() => resolveRecomputeConfig({ wait_timeout_ms: -1 })).toThrow(/等待上限非法/);
      expect(() => resolveRecomputeConfig({ terminal_statuses: [] })).toThrow(/终结态集合为空/);
    });
  });

  describe('状态变更识别', () => {
    it('按状态内容判定触发类别', () => {
      expect(classifyTrigger('已退费')).toBe(RECOMPUTE_TRIGGERS.REFUND);
      expect(classifyTrigger('已作废')).toBe(RECOMPUTE_TRIGGERS.REFUND);
      expect(classifyTrigger('已补写')).toBe(RECOMPUTE_TRIGGERS.SUPPLEMENT);
      expect(classifyTrigger('已改单')).toBe(RECOMPUTE_TRIGGERS.AMEND);
      expect(classifyTrigger('已结算')).toBe(RECOMPUTE_TRIGGERS.SETTLE);
      expect(classifyTrigger('已审核')).toBe(RECOMPUTE_TRIGGERS.OTHER);
    });

    it('退费申请中不算终结态：不能误撤掉还该跟进的影响面', () => {
      const cfg = resolveRecomputeConfig();
      const decision = decideRecompute(
        {
          event: makeEvent(),
          previous_verdict: 'settled',
          previous_business_key: KEY,
          trigger: RECOMPUTE_TRIGGERS.OTHER,
          current: hisOrder({ status: '退费申请中' }),
        },
        cfg,
      );
      expect(decision.changed).toBe(false);
    });

    it('比对两份 HIS 快照得出状态变更清单', () => {
      const before = [hisOrder({ status: '已提交' })];
      const after = [hisOrder({ status: '已退费' })];
      const changes = detectStatusChanges(before, after);

      expect(changes).toHaveLength(1);
      expect(changes[0]?.business_key).toBe(KEY);
      expect(changes[0]?.previous_status).toBe('已提交');
      expect(changes[0]?.current_status).toBe('已退费');
      expect(changes[0]?.trigger).toBe(RECOMPUTE_TRIGGERS.REFUND);
    });

    it('新单取代旧单时产出单号转移的变更', () => {
      const before = [hisOrder({ status: '已提交' })];
      const after = [
        hisOrder({ status: '已提交' }),
        hisOrder({ business_key: NEW_KEY, status: '已改单', supersedes: KEY }),
      ];
      const changes = detectStatusChanges(before, after);
      const transfer = changes.find((item) => item.new_business_key === NEW_KEY);

      expect(transfer?.business_key).toBe(KEY);
      expect(transfer?.new_business_key).toBe(NEW_KEY);
      expect(transfer?.trigger).toBe(RECOMPUTE_TRIGGERS.AMEND);
    });
  });

  describe('孤儿与拒判事件不被重算牵连', () => {
    it('孤儿事件（无归属边）不会因为单据变更被标脏', async () => {
      const { ledger, store } = await openTempStore();
      store.record({
        event: makeEvent({ event_fp: OTHER_FP, business_keys: [] }),
        verdict: 'orphan',
        reason: '日志里抽不到业务单号',
        reason_code: ORPHAN_REASONS.NO_BUSINESS_KEY,
      });
      const engine = new RecomputeEngine(ledger, new FakeOrderSource(), {
        now: () => '2026-12-10T09:00:00.000Z',
      });

      const marks = engine.markStale(change());
      expect(marks).toHaveLength(0);
      expect(ledger.countStaleMarks()).toBe(0);
    });
  });
});
