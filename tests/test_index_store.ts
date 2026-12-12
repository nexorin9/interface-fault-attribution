import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parseGatewayLog } from '../src/adapters/file-drop/parse.ts';
import { IndexStore } from '../src/core/attribution/index-store.ts';
import { routeWithSummary, type RoutableRecord, type RoutedEvent } from '../src/core/attribution/router.ts';
import { computeEventFp } from '../src/core/fingerprint.ts';
import type { FailureEvent } from '../src/core/types.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SAMPLE_FILE = join(PROJECT_ROOT, 'tests/samples/gateway/gateway-2026-12-09.log');

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 路由真实形态样例日志，拿到归属索引引擎要吃的主路径产出。 */
function routeSample(): RoutedEvent[] {
  const absolute = SAMPLE_FILE;
  const parsed = parseGatewayLog(readFileSync(absolute));
  const label = relative(PROJECT_ROOT, absolute);
  const records: RoutableRecord[] = parsed.records.map((record) => ({
    ...record,
    source: 'gateway-log',
    file_label: label,
  }));
  return routeWithSummary(records, { source: 'gateway-log' }).events;
}

/** 开一个临时台账，返回 { ledger, store, path }。 */
async function openTempStore(): Promise<{
  ledger: Ledger;
  store: IndexStore;
  path: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'ifa-index-'));
  tempDirs.push(dir);
  const path = join(dir, 'ledger.sqlite');
  const { driver, driverName } = await openLedger(path);
  const ledger = new Ledger(driver, driverName);
  const store = new IndexStore(ledger, { now: () => '2026-12-10T09:00:00.000Z' });
  return { ledger, store, path };
}

/** 把一条路由结果写进索引（settled 才带归属键）。 */
function recordRouted(store: IndexStore, routed: RoutedEvent): void {
  store.record({
    event: routed.event,
    verdict: routed.verdict,
    reason: routed.reason,
    reason_code: routed.orphan_reason,
    business_keys: routed.business_key ? [routed.business_key] : [],
  });
}

describe('归属索引引擎③ · 四类对象双向边', () => {
  it('test_settled_chain_builds_four_object_edges：已定位事件建齐事件/证据行/业务单号/归属边', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    const settled = routed.filter((item) => item.verdict === 'settled');
    expect(settled.length).toBeGreaterThan(0);

    for (const item of routed) recordRouted(store, item);

    const counts = store.counts();
    expect(counts.events).toBe(routed.length);
    expect(counts.evidence_refs).toBeGreaterThanOrEqual(routed.length);
    // 归属边只由 settled 事件产生
    expect(counts.attributions).toBe(settled.length);
    expect(counts.business_keys).toBe(settled.length);
    expect(counts.tickets).toBe(0);

    // 事件 → 业务单号 → 工单 → 事件，四类对象都拿到了
    const first = settled[0] as RoutedEvent;
    const chain = store.lookupByEventFp(first.event.event_fp);
    expect(chain).toBeDefined();
    expect(chain?.business_keys).toEqual([first.business_key]);
    expect(chain?.evidence_locators.length).toBeGreaterThan(0);

    ledger.close();
  });

  it('test_orphan_builds_no_edge：孤儿事件只计数，不建归属边也不建业务单号对象', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    const orphan = routed.find((item) => item.verdict === 'orphan');
    expect(orphan).toBeDefined();
    expect(orphan?.candidate_keys).toHaveLength(0);

    for (const item of routed) recordRouted(store, item);

    const counts = store.counts();
    // 孤儿事件落事件行与证据行（人得能点回原始日志行）
    expect(counts.by_verdict.orphan).toBeGreaterThanOrEqual(1);
    expect(counts.orphans).toBe(counts.by_verdict.orphan ?? 0);
    // 但不建归属边
    const orphanChain = store.lookupByEventFp((orphan as RoutedEvent).event.event_fp);
    expect(orphanChain?.business_keys).toEqual([]);
    expect(orphanChain?.verdict).toBe('orphan');
    for (const key of orphanChain?.business_keys ?? []) {
      expect(store.lookupByBusinessKey(key)).toEqual([]);
    }
    // 业务单号对象只由 settled 事件产生，孤儿事件一个都没带出来
    expect(counts.business_keys).toBe(routed.filter((item) => item.verdict === 'settled').length);
    expect(counts.attributions).toBe(routed.filter((item) => item.verdict === 'settled').length);

    ledger.close();
  });

  it('test_ambiguous_builds_no_edge：歧义事件同样不建归属边', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    const ambiguous = routed.find((item) => item.verdict === 'ambiguous');
    expect(ambiguous).toBeDefined();
    expect(ambiguous?.candidate_keys.length).toBeGreaterThanOrEqual(2);

    for (const item of routed) recordRouted(store, item);

    const chain = store.lookupByEventFp((ambiguous as RoutedEvent).event.event_fp);
    expect(chain?.business_keys).toEqual([]);
    expect(chain?.verdict).toBe('ambiguous');
    // 歧义候选一个都不许进业务单号对象表
    for (const key of ambiguous?.candidate_keys ?? []) {
      expect(store.lookupBusinessKeyObject(key)).toBeUndefined();
      expect(store.lookupByBusinessKey(key)).toEqual([]);
    }

    ledger.close();
  });

  it('test_three_reverse_paths_agree：按单号 / 按证据行 / 按指纹三条反查路径结果一致', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    const settled = routed.find((item) => item.verdict === 'settled') as RoutedEvent;
    for (const item of routed) recordRouted(store, item);

    const key = settled.business_key as string;
    const locator = settled.event.evidence_refs[0]?.locator as string;

    const byFp = store.lookupByEventFp(settled.event.event_fp);
    const byKey = store.lookupByBusinessKey(key);
    const byLocator = store.lookupByEvidenceLocator(locator);

    expect(byFp).toBeDefined();
    expect(byKey.map((c) => c.event_fp)).toContain(settled.event.event_fp);
    expect(byLocator.map((c) => c.event_fp)).toContain(settled.event.event_fp);

    // 三条路径取到的链内容逐字相等
    const fromKey = byKey.find((c) => c.event_fp === settled.event.event_fp) as typeof byFp;
    const fromLocator = byLocator.find((c) => c.event_fp === settled.event.event_fp) as typeof byFp;
    expect(fromKey).toEqual(byFp);
    expect(fromLocator).toEqual(byFp);

    ledger.close();
  });

  it('test_rollback_leaves_no_partial_edges：边链写到一半失败 ⇒ 整条回滚，不留半截归属边', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    const settle = routed.find(
      (item) => item.verdict === 'settled' && item.event.interface_code === 'IF_SETTLE_UPLOAD',
    ) as RoutedEvent;
    const print = routed.find(
      (item) => item.verdict === 'settled' && item.event.interface_code === 'IF_MIS_PRINT',
    ) as RoutedEvent;

    // 第一条：结算上传事件挂工单 T-1（同因聚簇的起点）
    store.record({
      event: settle.event,
      verdict: 'settled',
      reason: settle.reason,
      business_keys: [settle.business_key as string],
      ticket: { ticket_id: 'T-1' },
    });

    const before = store.counts();

    // 第二条：打印接口的事件硬塞进同一张工单 ⇒ 工单范围不符 ⇒ 边链写到工单这步炸掉
    expect(() =>
      store.record({
        event: print.event,
        verdict: 'settled',
        reason: print.reason,
        business_keys: [print.business_key as string],
        ticket: { ticket_id: 'T-1' },
      }),
    ).toThrow(/工单 T-1 只覆盖/);

    // 回滚后：第二条事件一行都没留下
    const after = store.counts();
    expect(after.events).toBe(before.events);
    expect(after.evidence_refs).toBe(before.evidence_refs);
    expect(after.attributions).toBe(before.attributions);
    expect(after.business_keys).toBe(before.business_keys);
    expect(after.tickets).toBe(before.tickets);
    expect(store.lookupByEventFp(print.event.event_fp)).toBeUndefined();
    expect(store.lookupByBusinessKey(print.business_key as string)).toEqual([]);
    expect(store.lookupBusinessKeyObject(print.business_key as string)).toBeUndefined();

    // 第一条完好
    const kept = store.lookupByEventFp(settle.event.event_fp);
    expect(kept?.ticket_id).toBe('T-1');
    expect(kept?.business_keys).toEqual([settle.business_key]);

    ledger.close();
  });

  it('test_restart_recovers_edges：关掉再打开台账，边关系一条不变', async () => {
    const { ledger, store, path } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);
    const settled = routed.find((item) => item.verdict === 'settled') as RoutedEvent;
    store.attachTicket(settled.event.event_fp, { ticket_id: 'T-9', external_ref: 'ITSM-9' });

    const before = store.counts();
    const chainBefore = store.lookupByEventFp(settled.event.event_fp);
    const keyBefore = store.lookupBusinessKeyObject(settled.business_key as string);

    ledger.close();

    // 重启：同一个台账文件重新打开
    const { driver, driverName } = await openLedger(path);
    const reopened = new Ledger(driver, driverName);
    const store2 = new IndexStore(reopened);

    expect(store2.counts()).toEqual(before);
    expect(store2.lookupByEventFp(settled.event.event_fp)).toEqual(chainBefore);
    expect(store2.lookupBusinessKeyObject(settled.business_key as string)).toEqual(keyBefore);
    expect(store2.lookupByBusinessKey(settled.business_key as string).map((c) => c.event_fp)).toEqual(
      store2.lookupByEvidenceLocator(
        (chainBefore?.evidence_locators[0] as string),
      ).map((c) => c.event_fp),
    );

    reopened.close();
  });

  it('test_reindex_is_idempotent：同一事件重复入库不产生重复的边', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    for (const item of routed) recordRouted(store, item);
    const before = store.counts();

    // 日志被重复投递 / 进程重跑
    for (const item of routed) recordRouted(store, item);

    expect(store.counts()).toEqual(before);
    ledger.close();
  });

  it('test_attach_ticket_late_binding：工单晚于事件绑定，业务单号侧也能反查到工单', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    const settled = routed.find((item) => item.verdict === 'settled') as RoutedEvent;
    recordRouted(store, settled);

    expect(store.lookupByEventFp(settled.event.event_fp)?.ticket_id).toBeUndefined();

    store.attachTicket(settled.event.event_fp, { ticket_id: 'T-42', external_ref: 'ITSM-42' });

    expect(store.lookupByEventFp(settled.event.event_fp)?.ticket_id).toBe('T-42');
    expect(store.lookupBusinessKeyObject(settled.business_key as string)?.ticket_ids).toEqual(['T-42']);
  });

  it('test_ticket_rebind_rejected：事件已挂工单后不许改挂另一张', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    const settled = routed.find((item) => item.verdict === 'settled') as RoutedEvent;
    recordRouted(store, settled);

    store.attachTicket(settled.event.event_fp, { ticket_id: 'T-1' });
    expect(() => store.attachTicket(settled.event.event_fp, { ticket_id: 'T-2' })).toThrow(
      /已绑定工单 T-1/,
    );
    // 同一张工单重复挂是幂等的
    expect(() => store.attachTicket(settled.event.event_fp, { ticket_id: 'T-1' })).not.toThrow();
    expect(store.lookupByEventFp(settled.event.event_fp)?.ticket_id).toBe('T-1');

    ledger.close();
  });

  it('test_business_key_view_lists_events_and_tickets：业务单号对象牵出它的事件与工单', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    const settled = routed.find((item) => item.verdict === 'settled') as RoutedEvent;
    recordRouted(store, settled);
    store.attachTicket(settled.event.event_fp, { ticket_id: 'T-7' });

    const view = store.lookupBusinessKeyObject(settled.business_key as string);
    expect(view?.business_key).toBe(settled.business_key);
    expect(view?.event_fps).toEqual([settled.event.event_fp]);
    expect(view?.ticket_ids).toEqual(['T-7']);
    expect(view?.first_seen_at).toBe('2026-12-10T09:00:00.000Z');

    ledger.close();
  });

  it('test_event_fp_is_edge_key：同一 event_fp 重复入库不新增事件对象', async () => {
    const { ledger, store } = await openTempStore();
    const routed = routeSample();
    const settled = routed.find((item) => item.verdict === 'settled') as RoutedEvent;

    const event: FailureEvent = {
      ...settled.event,
      event_fp: computeEventFp({
        interface_code: settled.event.interface_code,
        request_serial: settled.event.request_serial,
        error_code: settled.event.error_code,
        occurred_at: settled.event.occurred_at,
      }),
    };
    store.record({ event, verdict: 'settled', reason: '手工构造', business_keys: ['JS20261209009999'] });
    const after = store.counts();

    store.record({ event, verdict: 'settled', reason: '手工构造', business_keys: ['JS20261209009999'] });
    expect(store.counts().events).toBe(after.events);
    expect(store.counts().attributions).toBe(after.attributions);
    expect(store.counts().business_keys).toBe(after.business_keys);

    ledger.close();
  });
});
