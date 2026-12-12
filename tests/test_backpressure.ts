import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BackpressureCoordinator,
  InMemoryPendingSink,
  METRIC_KEYS,
  PENDING_REASONS,
  SOURCE_LABELS,
  type InboundPayload,
} from '../src/core/attribution/backpressure.ts';
import {
  CLAIM_FAILURES,
  ClaimRegistry,
  buildClaimKey,
  claimConflictToManualReview,
} from '../src/core/attribution/claim.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 开一个临时台账。 */
async function openTempLedger(): Promise<Ledger> {
  const dir = mkdtempSync(join(tmpdir(), 'ifa-backpressure-'));
  tempDirs.push(dir);
  const { driver, driverName } = await openLedger(join(dir, 'ledger.sqlite'));
  return new Ledger(driver, driverName);
}

/** 可控时钟：每次 sleep 都把时钟往前拨，测试不依赖真实时间。 */
function fakeClock(): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let clock = 1_000_000;
  return {
    now: () => clock,
    sleep: async (ms: number): Promise<void> => {
      clock += ms;
    },
  };
}

/** 一条最小载荷。 */
function payload(n: number): InboundPayload {
  return { line_no: n, snippet: `第 ${n} 行` };
}

describe('归属索引引擎④ · 有界背压', () => {
  it('背压不丢证据：溢出项全部落盘，丢弃恒为 0', async () => {
    const pending = new InMemoryPendingSink();
    const clock = fakeClock();
    const coordinator = new BackpressureCoordinator({
      config: { capacity: 4, wait_timeout_ms: 20, poll_interval_ms: 5 },
      pending,
      now: clock.now,
      sleep: clock.sleep,
    });

    const outcomes = [];
    for (let i = 1; i <= 10; i += 1) {
      outcomes.push(await coordinator.offer(SOURCE_LABELS.GATEWAY_LOG, payload(i)));
    }

    const accepted = outcomes.filter((o) => o.status === 'accepted');
    const spilled = outcomes.filter((o) => o.status === 'spilled');
    expect(accepted).toHaveLength(4);
    expect(spilled).toHaveLength(6);

    const metrics = coordinator.metricsSnapshot();
    const source = metrics.by_source[SOURCE_LABELS.GATEWAY_LOG];
    expect(source).toBeDefined();

    // 丢弃恒为 0 —— 这是算式，不是计数器。
    expect(source?.dropped).toBe(0);
    expect(metrics.dropped).toBe(0);

    // 每一条都有去处：进缓冲的 + 落盘的 = 投进来的。
    expect(source?.enqueued).toBe(10);
    expect((source?.dequeued ?? 0) + (source?.depth ?? 0) + (source?.spilled ?? 0)).toBe(10);

    // 落盘的东西确实在待处理项里，条数对得上。
    expect(pending.list()).toHaveLength(6);
    for (const item of pending.list()) {
      expect(item.source).toBe(SOURCE_LABELS.GATEWAY_LOG);
      expect(item.reason_code).toBe(PENDING_REASONS.BACKPRESSURE_TIMEOUT);
      expect(JSON.parse(item.payload).line_no).toBeGreaterThan(0);
    }
  });

  it('队列满时写盘不丢：溢出项落进台账待处理表，捞得回来', async () => {
    const ledger = await openTempLedger();
    const clock = fakeClock();
    const coordinator = new BackpressureCoordinator({
      config: { capacity: 2, wait_timeout_ms: 15, poll_interval_ms: 5 },
      pending: ledger,
      now: clock.now,
      sleep: clock.sleep,
    });

    await coordinator.offer(SOURCE_LABELS.GATEWAY_LOG, payload(1));
    await coordinator.offer(SOURCE_LABELS.GATEWAY_LOG, payload(2));
    const overflow = await coordinator.offer(SOURCE_LABELS.GATEWAY_LOG, payload(3));

    expect(overflow.status).toBe('spilled');
    expect(ledger.countPendingIngest()).toBe(1);
    const pendingRows = ledger.listPendingIngest(SOURCE_LABELS.GATEWAY_LOG);
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]?.reason_code).toBe(PENDING_REASONS.BACKPRESSURE_TIMEOUT);
    expect(JSON.parse(pendingRows[0]?.payload ?? '{}')).toMatchObject({ line_no: 3 });

    // 捞得回来：待处理项可以按 id 取走。
    ledger.deletePendingIngest(pendingRows[0]?.id ?? 0);
    expect(ledger.countPendingIngest()).toBe(0);
    ledger.close();
  });

  it('慢源不拖垮快源：慢源积压时快源照样入队出队', async () => {
    const clock = fakeClock();
    const coordinator = new BackpressureCoordinator({
      config: { capacity: 2, wait_timeout_ms: 50, poll_interval_ms: 5 },
      now: clock.now,
      sleep: clock.sleep,
    });

    // 慢源（HIS 只读视图）塞满。
    await coordinator.offer(SOURCE_LABELS.HIS_VIEW, payload(1));
    await coordinator.offer(SOURCE_LABELS.HIS_VIEW, payload(2));
    expect(coordinator.depth(SOURCE_LABELS.HIS_VIEW)).toBe(2);

    // 快源（网关日志）不受影响：入队不等待，出队立刻拿到。
    const started = clock.now();
    const outcome = await coordinator.offer(SOURCE_LABELS.GATEWAY_LOG, payload(3));
    expect(outcome.status).toBe('accepted');
    expect(clock.now() - started).toBe(0);

    const taken = coordinator.take(SOURCE_LABELS.GATEWAY_LOG);
    expect(taken?.payload.line_no).toBe(3);
    expect(coordinator.depth(SOURCE_LABELS.HIS_VIEW)).toBe(2);

    // 慢源自己才是被背压的那个。
    const slowStarted = clock.now();
    const slow = await coordinator.offer(SOURCE_LABELS.HIS_VIEW, payload(4));
    expect(slow.status).toBe('spilled');
    expect(clock.now() - slowStarted).toBeGreaterThanOrEqual(50);
  });

  it('慢源计量：排队时延与峰值水位写入运行指标', async () => {
    const ledger = await openTempLedger();
    const clock = fakeClock();
    const coordinator = new BackpressureCoordinator({
      config: { capacity: 4, wait_timeout_ms: 20, poll_interval_ms: 5 },
      metrics: ledger,
      now: clock.now,
      sleep: clock.sleep,
    });

    await coordinator.offer(SOURCE_LABELS.HIS_VIEW, payload(1));
    await coordinator.offer(SOURCE_LABELS.HIS_VIEW, payload(2));
    // 缓冲里待 30 毫秒再取 —— 排队时延应当被记下来。
    await clock.sleep(30);
    coordinator.take(SOURCE_LABELS.HIS_VIEW);

    const snapshot = coordinator.snapshot();
    const source = snapshot.by_source[SOURCE_LABELS.HIS_VIEW];
    expect(source?.peak_depth).toBe(2);
    expect(source?.wait_max_ms).toBeGreaterThanOrEqual(30);
    expect(source?.wait_avg_ms).toBeGreaterThanOrEqual(30);
    expect(source?.wait_total_ms).toBeGreaterThanOrEqual(30);

    // 指标落进台账。
    const rows = ledger.listRuntimeMetrics();
    const byKey = new Map(rows.map((row) => [row.metric_key, row]));
    expect(byKey.get(METRIC_KEYS.PEAK_DEPTH)?.source).toBe(SOURCE_LABELS.HIS_VIEW);
    expect(byKey.get(METRIC_KEYS.PEAK_DEPTH)?.metric_value).toBe(2);
    expect(byKey.get(METRIC_KEYS.WAIT_MAX_MS)?.metric_value).toBeGreaterThanOrEqual(30);
    expect(byKey.get(METRIC_KEYS.DROPPED)?.metric_value).toBe(0);
    ledger.close();
  });

  it('跨源取用按入队序号，不因慢源饿死快源', async () => {
    const clock = fakeClock();
    const coordinator = new BackpressureCoordinator({
      config: { capacity: 8, wait_timeout_ms: 20, poll_interval_ms: 5 },
      now: clock.now,
      sleep: clock.sleep,
    });

    await coordinator.offer(SOURCE_LABELS.HIS_VIEW, payload(1));
    await coordinator.offer(SOURCE_LABELS.GATEWAY_LOG, payload(2));
    await coordinator.offer(SOURCE_LABELS.ITSM_TICKET, payload(3));

    const order: number[] = [];
    for (;;) {
      const item = coordinator.takeAny();
      if (!item) break;
      order.push(item.payload.line_no as number);
    }
    expect(order).toEqual([1, 2, 3]);
  });
});

describe('归属索引引擎④ · 并发原子认领', () => {
  it('并发双认领只有一方成功，后到者不覆盖先到者的归属', async () => {
    const ledger = await openTempLedger();
    const workerA = new ClaimRegistry(ledger, { now: () => '2026-12-10T10:00:00.000Z' });
    const workerB = new ClaimRegistry(ledger, { now: () => '2026-12-10T10:00:01.000Z' });

    const input = {
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209000042',
    };

    const [a, b] = await Promise.all([
      workerA.claim({ ...input, event_fp: 'fp-aaa', business_key: 'JS20261209000042' }),
      workerB.claim({ ...input, event_fp: 'fp-bbb', business_key: 'JS20261209000099' }),
    ]);

    const winners = [a, b].filter((outcome) => outcome.ok);
    const losers = [a, b].filter((outcome) => !outcome.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);

    const winner = winners[0];
    const loser = losers[0];
    if (!winner || !loser || loser.ok) throw new Error('断言失败：应有且仅有一个胜者与一个败者');
    expect(loser.reason).toBe(CLAIM_FAILURES.REQUEST_ALREADY_CLAIMED);
    expect(loser.claimed_by).toBe(winner.claim.event_fp);

    // 先到者的归属没被改写：台账里的所有者仍是赢家那张单。
    const owner = ledger.getRequestOwner(buildClaimKey(input.interface_code, input.request_serial));
    expect(owner?.business_key).toBe(winner.claim.business_key);
    expect(owner?.first_event_fp).toBe(winner.claim.event_fp);
    ledger.close();
  });

  it('同一事件被不同单号认领 ⇒ 拒判，先到者的归属不动', async () => {
    const ledger = await openTempLedger();
    const registry = new ClaimRegistry(ledger, { now: () => '2026-12-10T10:00:00.000Z' });

    const first = registry.claim({
      event_fp: 'fp-same',
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209000042',
      business_key: 'JS20261209000042',
    });
    expect(first.ok).toBe(true);

    const second = registry.claim({
      event_fp: 'fp-same',
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209000042',
      business_key: 'JS20261209000099',
    });
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error('断言失败：同事件不同单号应拒判');
    expect(second.reason).toBe(CLAIM_FAILURES.EVENT_ALREADY_CLAIMED);

    // 归属边仍指向先到的那张单。
    expect(ledger.getClaimByEventFp('fp-same')?.business_key).toBe('JS20261209000042');
    ledger.close();
  });

  it('同参重投是幂等重放，不算冲突', async () => {
    const ledger = await openTempLedger();
    const registry = new ClaimRegistry(ledger, { now: () => '2026-12-10T10:00:00.000Z' });
    const input = {
      event_fp: 'fp-replay',
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209000042',
      business_key: 'JS20261209000042',
    };

    const first = registry.claim(input);
    const second = registry.claim(input);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error('断言失败：同参重投应两次成功');
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.claim.business_key).toBe('JS20261209000042');
    expect(ledger.countClaims()).toBe(1);
    ledger.close();
  });

  it('同一请求的另一次失败落到同一张单据上不算冲突', async () => {
    const ledger = await openTempLedger();
    const registry = new ClaimRegistry(ledger, { now: () => '2026-12-10T10:00:00.000Z' });
    const shared = {
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209000042',
      business_key: 'JS20261209000042',
    };

    const first = registry.claim({ ...shared, event_fp: 'fp-one' });
    const second = registry.claim({ ...shared, event_fp: 'fp-two' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('断言失败：同一请求同一单据应允许重复认领');
    expect(second.replayed).toBe(false);
    // 所有者仍是第一次认领的那个事件。
    expect(ledger.getRequestOwner(buildClaimKey(shared.interface_code, shared.request_serial))?.first_event_fp).toBe(
      'fp-one',
    );
    ledger.close();
  });

  it('唯一约束是原子兜底：直接重复写认领凭证一定被拒', async () => {
    const ledger = await openTempLedger();
    const row = {
      event_fp: 'fp-dup',
      claim_key: 'IF_SETTLE_UPLOAD|REQ20261209000042',
      business_key: 'JS20261209000042',
      claimed_at: '2026-12-10T10:00:00.000Z',
    };
    expect(ledger.tryInsertClaim(row)).toBe(true);
    expect(ledger.tryInsertClaim(row)).toBe(false);
    // 先到者的归属没被覆盖。
    expect(ledger.getClaimByEventFp('fp-dup')?.business_key).toBe('JS20261209000042');

    const owner = {
      claim_key: row.claim_key,
      business_key: row.business_key,
      first_event_fp: 'fp-dup',
      claimed_at: row.claimed_at,
    };
    expect(ledger.tryInsertRequestOwner(owner)).toBe(true);
    expect(ledger.tryInsertRequestOwner(owner)).toBe(false);
    ledger.close();
  });

  it('抢占失败方转「待人工」，并记下先到者的指纹', async () => {
    const ledger = await openTempLedger();
    const registry = new ClaimRegistry(ledger, { now: () => '2026-12-10T10:00:00.000Z' });
    const first = registry.claim({
      event_fp: 'fp-winner',
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209000042',
      business_key: 'JS20261209000042',
    });
    const second = registry.claim({
      event_fp: 'fp-loser',
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209000042',
      business_key: 'JS20261209000099',
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error('断言失败：抢占失败方应拒判');

    const review = claimConflictToManualReview({
      event_fp: 'fp-loser',
      occurred_at: '2026-12-09T22:14:07.331+08:00',
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209000042',
      business_key: 'JS20261209000099',
      outcome: second,
    });
    expect(review.verdict).toBe('reject');
    expect(review.claimed_by).toBe('fp-winner');
    expect(review.reason_code).toBe('REQUEST_SERIAL_CONFLICT');
    expect(review.reason).toContain('fp-winner');
    ledger.close();
  });
});
