import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parseGatewayLog } from '../src/adapters/file-drop/parse.ts';
import {
  buildCluster,
  buildClusters,
  buildSingleSheet,
  CLUSTER_REJECT_CODES,
  computeClusterFp,
  dispatchCluster,
  evaluateClusterPermission,
  groupByCluster,
  renderClusterSheetMarkdown,
  toBatchMember,
  toClusterDispatchStore,
  type BatchCluster,
  type BatchMember,
  type ClusterDispatchRecord,
  type ClusterDispatchStore,
} from '../src/core/attribution/batch.ts';
import { routeWithSummary, type RoutableRecord } from '../src/core/attribution/router.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const STRESS_FILE = join(PROJECT_ROOT, 'tests/stress/gateway/gw-stress-2026-12-01.log');
const FIXED_NOW = '2026-12-10T09:00:00.000Z';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 造一条簇成员。默认给一条证据行，便于断言「逐笔保留证据」。 */
function member(overrides: Partial<BatchMember> & { event_fp: string }): BatchMember {
  const base: BatchMember = {
    event_fp: overrides.event_fp,
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261210000123',
    error_code: 'ORA-12541',
    normalized_error_code: 'DB-UNREACHABLE',
    occurred_at: '2026-12-10T02:00:10.000Z',
    business_key: 'JS20261210000001',
    verdict: 'settled',
    evidence_refs: [
      {
        source: 'gateway-log',
        locator: 'gw-night.log:1',
        snippet: 'iface=IF_SETTLE_UPLOAD code=ORA-12541',
        encoding: 'utf-8',
      },
    ],
  };
  return { ...base, ...overrides };
}

/** 一个内存派单台账（替身只在测试数据层）。 */
function fakeStore(): { store: ClusterDispatchStore; calls: number; records: Map<string, ClusterDispatchRecord> } {
  const records = new Map<string, ClusterDispatchRecord>();
  const holder = {
    store: undefined as unknown as ClusterDispatchStore,
    calls: 0,
    records,
  };
  holder.store = {
    getClusterDispatch(cluster_fp: string) {
      return records.get(cluster_fp);
    },
    putClusterDispatch(record: ClusterDispatchRecord) {
      records.set(record.cluster_fp, record);
    },
  };
  return holder;
}

/** 真实形态夜间批量日志 → 路由 → 簇成员。 */
function membersFromRealLog(): BatchMember[] {
  const absolute = STRESS_FILE;
  const parsed = parseGatewayLog(readFileSync(absolute));
  const label = relative(PROJECT_ROOT, absolute);
  const records: RoutableRecord[] = parsed.records.map((record) => ({
    ...record,
    source: 'gateway-log',
    file_label: label,
  }));
  const routed = routeWithSummary(records, { source: 'gateway-log' }).events;
  return routed.map((item) =>
    toBatchMember(item.event, {
      verdict: item.verdict,
      business_key: item.business_key,
    }),
  );
}

/** 取第一个簇；一个都没有就是测试数据有问题，当场报错而不是让断言空跑。 */
function mustCluster(clusters: BatchCluster[]): BatchCluster {
  const cluster = clusters[0];
  if (!cluster) throw new Error('聚簇结果为空：测试数据构造有问题');
  return cluster;
}

describe('归属索引引擎⑩ · 夜间批量失败成批归因与合并成单', () => {
  it('test_same_cause_clustered：同接口 + 同归一错误码 + 同时间窗 ⇒ 聚成一簇', () => {
    const members = [
      member({ event_fp: 'e1', business_key: 'JS20261210000001', occurred_at: '2026-12-10T02:00:10.000Z' }),
      member({ event_fp: 'e2', business_key: 'JS20261210000002', occurred_at: '2026-12-10T02:00:40.000Z' }),
      member({ event_fp: 'e3', business_key: 'JS20261210000003', occurred_at: '2026-12-10T02:00:55.000Z' }),
    ];
    const clusters = buildClusters(members, { now: FIXED_NOW });
    expect(clusters.length).toBe(1);
    expect(clusters[0]?.size).toBe(3);
    expect(clusters[0]?.settled_count).toBe(3);
    expect(clusters[0]?.conclusion.affected_business_keys).toEqual([
      'JS20261210000001',
      'JS20261210000002',
      'JS20261210000003',
    ]);
  });

  it('test_different_cause_not_clustered：接口不同 / 错误码不同 / 时间窗不同 ⇒ 都不聚', () => {
    const members = [
      member({ event_fp: 'e1', occurred_at: '2026-12-10T02:00:10.000Z' }),
      // 接口不同
      member({ event_fp: 'e2', interface_code: 'IF_LIS_RESULT_CALLBACK', occurred_at: '2026-12-10T02:00:20.000Z' }),
      // 错误码不同（归一后也不同）
      member({ event_fp: 'e3', error_code: 'HTTP-502', normalized_error_code: 'HTTP-SERVER-ERROR', occurred_at: '2026-12-10T02:00:30.000Z' }),
      // 时间窗不同（跨分钟桶）
      member({ event_fp: 'e4', occurred_at: '2026-12-10T02:05:10.000Z' }),
    ];
    const clusters = buildClusters(members, { now: FIXED_NOW });
    // 四笔各不相同：接口不同 / 错误码不同 / 时间窗不同 ⇒ 四个簇
    expect(clusters.length).toBe(4);

    const groups = groupByCluster(members, { now: FIXED_NOW });
    expect(groups.size).toBe(4);
  });

  it('test_same_raw_code_folds_into_one_cluster：原始码写法不同但归一后同因 ⇒ 仍聚一簇', () => {
    const members = [
      member({ event_fp: 'e1', error_code: 'ORA-12541', normalized_error_code: 'DB-UNREACHABLE' }),
      member({ event_fp: 'e2', error_code: 'HIS:ORA-12541: TNS:no listener', normalized_error_code: 'DB-UNREACHABLE' }),
    ];
    const clusters = buildClusters(members, { now: FIXED_NOW });
    expect(clusters.length).toBe(1);
    expect(clusters[0]?.size).toBe(2);
    // 原始码逐个保留，便于人工看清现场到底写了什么
    expect(clusters[0]?.conclusion.raw_error_codes).toEqual([
      'ORA-12541',
      'HIS:ORA-12541: TNS:no listener',
    ]);
  });

  it('test_member_evidence_kept：簇内每笔保留自己的证据行，结论单逐笔列出而不是只给总数', () => {
    const members = [
      member({
        event_fp: 'e1',
        business_key: 'JS20261210000001',
        evidence_refs: [
          { source: 'gateway-log', locator: 'gw-night.log:11', snippet: 'biz=JS20261210000001', encoding: 'utf-8' },
          { source: 'gateway-log', locator: 'gw-night.log:12', snippet: 'at com.his.esb.Gateway', encoding: 'utf-8' },
        ],
      }),
      member({
        event_fp: 'e2',
        business_key: 'JS20261210000002',
        evidence_refs: [
          { source: 'gateway-log', locator: 'gw-night.log:21', snippet: 'biz=JS20261210000002', encoding: 'utf-8' },
        ],
      }),
    ];
    const cluster = buildClusters(members, { now: FIXED_NOW })[0];
    expect(cluster).toBeDefined();
    // 每笔成员各自保留证据行
    expect(cluster?.members[0]?.evidence_refs.map((r) => r.locator)).toEqual([
      'gw-night.log:11',
      'gw-night.log:12',
    ]);
    expect(cluster?.members[1]?.evidence_refs.map((r) => r.locator)).toEqual(['gw-night.log:21']);

    // 结论单逐笔列出：单号 + 事件指纹 + 各自的证据锚点
    const items = cluster?.conclusion.affected_items ?? [];
    expect(items.length).toBe(2);
    expect(items[0]).toMatchObject({
      business_key: 'JS20261210000001',
      event_fp: 'e1',
      evidence_locators: ['gw-night.log:11', 'gw-night.log:12'],
    });
    expect(items[1]).toMatchObject({
      business_key: 'JS20261210000002',
      event_fp: 'e2',
      evidence_locators: ['gw-night.log:21'],
    });
    // 依据行是全部证据定位串，不是一个总数
    expect(cluster?.conclusion.basis).toEqual(['gw-night.log:11', 'gw-night.log:12', 'gw-night.log:21']);
  });

  it('test_cluster_fp_stable：簇指纹与成员数量无关，同键恒等、异键不等', () => {
    const one = buildClusters([member({ event_fp: 'e1' })], { now: FIXED_NOW })[0];
    const many = buildClusters(
      [
        member({ event_fp: 'e1' }),
        member({ event_fp: 'e2', business_key: 'JS20261210000002' }),
        member({ event_fp: 'e3', business_key: 'JS20261210000003' }),
      ],
      { now: FIXED_NOW },
    )[0];
    expect(one).toBeDefined();
    expect(many).toBeDefined();
    // 同一件事（同一簇）不论先看到几笔，都是同一张工单
    expect(many?.cluster_fp).toBe(one?.cluster_fp);

    // 键任一字段不同 ⇒ 指纹不同
    const other = buildClusters(
      [member({ event_fp: 'e1', interface_code: 'IF_LIS_RESULT_CALLBACK' })],
      { now: FIXED_NOW },
    )[0];
    expect(other?.cluster_fp).not.toBe(one?.cluster_fp);

    const key = {
      interface_code: 'IF_SETTLE_UPLOAD',
      normalized_error_code: 'DB-UNREACHABLE',
      time_bucket: 100,
    };
    expect(computeClusterFp(key, 60)).toBe(computeClusterFp(key, 60));
    expect(computeClusterFp(key, 60)).not.toBe(computeClusterFp(key, 120));
  });

  it('test_single_cluster_matches_single_sheet：规模为 1 的簇与单条结论单逐字段相等', () => {
    const one = member({ event_fp: 'e1' });
    const single = buildSingleSheet(one, { now: FIXED_NOW });
    const cluster = buildClusters([one], { now: FIXED_NOW })[0];
    expect(cluster).toBeDefined();
    // 一批与一条不能有分歧：同一条代码路径产出，逐字段相等
    expect(cluster?.conclusion).toEqual(single);
    expect(cluster?.conclusion.scope).toBe('single');

    // 多笔簇则是 cluster 档
    const multi = mustCluster(buildClusters(
      [one, member({ event_fp: 'e2', business_key: 'JS20261210000002' })],
      { now: FIXED_NOW },
    ));
    expect(multi?.conclusion.scope).toBe('cluster');
  });

  it('test_human_gate_blocks_without_confirmed_by：缺确认人 ⇒ 拒绝提交且不出站', async () => {
    const cluster = mustCluster(buildClusters([member({ event_fp: 'e1' })], { now: FIXED_NOW }));
    const holder = fakeStore();
    let dispatched = 0;
    const outcome = await dispatchCluster({
      cluster,
      selected_event_fps: ['e1'],
      confirmed_by: '   ',
      dispatcher: {
        async dispatch() {
          dispatched += 1;
          return { ticket_id: 'T-1' };
        },
      },
      store: holder.store,
      now: FIXED_NOW,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(CLUSTER_REJECT_CODES.MISSING_CONFIRMED_BY);
    expect(dispatched).toBe(0);
    expect(holder.records.size).toBe(0);
  });

  it('test_human_gate_blocks_when_nothing_selected：一条没勾选 ⇒ 拒绝提交且不出站', async () => {
    const cluster = mustCluster(buildClusters([member({ event_fp: 'e1' })], { now: FIXED_NOW }));
    const holder = fakeStore();
    let dispatched = 0;
    const outcome = await dispatchCluster({
      cluster,
      selected_event_fps: [],
      confirmed_by: '值班工程师张三',
      dispatcher: {
        async dispatch() {
          dispatched += 1;
          return { ticket_id: 'T-1' };
        },
      },
      store: holder.store,
      now: FIXED_NOW,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(CLUSTER_REJECT_CODES.NOTHING_SELECTED);
    expect(dispatched).toBe(0);
  });

  it('test_human_gate_blocks_out_of_scope_selection：勾了不在本簇的事件 ⇒ 拒绝提交', async () => {
    const cluster = mustCluster(buildClusters([member({ event_fp: 'e1' })], { now: FIXED_NOW }));
    const permission = evaluateClusterPermission(cluster, ['e999'], '值班工程师张三', FIXED_NOW);
    expect(permission.allowed).toBe(false);
    expect(permission.code).toBe(CLUSTER_REJECT_CODES.SELECTED_OUT_OF_SCOPE);
    expect(permission.permitted_items).toEqual([]);
  });

  it('test_permission_computed_live：许可按当前勾选现算，改勾选即改许可', () => {
    const cluster = mustCluster(buildClusters(
      [
        member({ event_fp: 'e1', business_key: 'JS20261210000001' }),
        member({ event_fp: 'e2', business_key: 'JS20261210000002' }),
      ],
      { now: FIXED_NOW },
    ));
    const all = evaluateClusterPermission(cluster, ['e1', 'e2'], '张三', FIXED_NOW);
    expect(all.allowed).toBe(true);
    expect(all.permitted_items.length).toBe(2);

    const partial = evaluateClusterPermission(cluster, ['e1'], '张三', FIXED_NOW);
    expect(partial.allowed).toBe(true);
    expect(partial.permitted_items.map((item) => item.business_key)).toEqual(['JS20261210000001']);
  });

  it('test_dispatch_idempotent：同一簇两次派单 ⇒ 同一 ticket_id，只出站一次', async () => {
    const cluster = mustCluster(buildClusters(
      [
        member({ event_fp: 'e1', business_key: 'JS20261210000001' }),
        member({ event_fp: 'e2', business_key: 'JS20261210000002' }),
      ],
      { now: FIXED_NOW },
    ));
    const holder = fakeStore();
    let dispatched = 0;
    const dispatcher = {
      async dispatch(request: { event_fp: string }) {
        dispatched += 1;
        return { ticket_id: `T-${request.event_fp}` };
      },
    };

    const first = await dispatchCluster({
      cluster,
      selected_event_fps: ['e1', 'e2'],
      confirmed_by: '值班工程师张三',
      dispatcher,
      store: holder.store,
      now: FIXED_NOW,
    });
    expect(first.ok).toBe(true);
    expect(first.idempotent).toBe(false);
    expect(first.ticket_id).toBe(`T-${cluster.cluster_fp}`);

    const second = await dispatchCluster({
      cluster,
      selected_event_fps: ['e1', 'e2'],
      confirmed_by: '值班工程师张三',
      dispatcher,
      store: holder.store,
      now: FIXED_NOW,
    });
    expect(second.ok).toBe(true);
    expect(second.idempotent).toBe(true);
    expect(second.ticket_id).toBe(first.ticket_id);
    // 幂等键 = 簇指纹：只出站一次
    expect(dispatched).toBe(1);
    expect(holder.records.size).toBe(1);
    expect(holder.records.get(cluster.cluster_fp)?.confirmed_by).toBe('值班工程师张三');
  });

  it('test_dispatch_failure_keeps_state：出站失败 ⇒ 不写台账、不返回工单号', async () => {
    const cluster = mustCluster(buildClusters([member({ event_fp: 'e1' })], { now: FIXED_NOW }));
    const holder = fakeStore();
    const outcome = await dispatchCluster({
      cluster,
      selected_event_fps: ['e1'],
      confirmed_by: '值班工程师张三',
      dispatcher: {
        async dispatch() {
          throw new Error('ITSM 超时');
        },
      },
      store: holder.store,
      now: FIXED_NOW,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(CLUSTER_REJECT_CODES.DISPATCH_FAILED);
    expect(outcome.ticket_id).toBeUndefined();
    expect(holder.records.size).toBe(0);
  });

  it('test_cluster_level_never_resends：簇级恒不生成补发动作，只点名哪几笔可补发', () => {
    const cluster = mustCluster(buildClusters(
      [
        member({
          event_fp: 'e1',
          business_key: 'JS20261210000001',
          classification: { verdict: 'needs_resend', resend_allowed: true, resend_token: 'RS-e1' },
        }),
        member({
          event_fp: 'e2',
          business_key: 'JS20261210000002',
          classification: { verdict: 'queued', resend_allowed: false },
        }),
      ],
      { now: FIXED_NOW },
    ));
    expect(cluster?.conclusion.resend_allowed).toBe(false);
    expect(cluster?.conclusion.resend_allowed_items).toEqual(['JS20261210000001']);
    expect(cluster?.conclusion.suggested_action).toContain('簇级不生成补发动作');
  });

  it('test_orphan_member_not_dropped：未定位成员不并入影响面，但被保留并计数', () => {
    const cluster = mustCluster(buildClusters(
      [
        member({ event_fp: 'e1', business_key: 'JS20261210000001' }),
        member({
          event_fp: 'e2',
          verdict: 'orphan',
          business_key: undefined,
          evidence_refs: [
            { source: 'gateway-log', locator: 'gw-night.log:31', snippet: 'iface=IF_SETTLE_UPLOAD', encoding: 'utf-8' },
          ],
        }),
      ],
      { now: FIXED_NOW },
    ));
    expect(cluster?.size).toBe(2);
    expect(cluster?.unattributed_members.map((m) => m.event_fp)).toEqual(['e2']);
    expect(cluster?.conclusion.affected_business_keys).toEqual(['JS20261210000001']);
    expect(cluster?.conclusion.verdict_counts.orphan).toBe(1);
    // 孤儿不丢证据：依据行里仍有它那一条
    expect(cluster?.conclusion.basis).toContain('gw-night.log:31');
  });

  it('test_markdown_lists_every_business_key：结论单 Markdown 逐笔列出业务单号与证据', () => {
    const cluster = mustCluster(buildClusters(
      [
        member({
          event_fp: 'e1',
          business_key: 'JS20261210000001',
          evidence_refs: [
            { source: 'gateway-log', locator: 'gw-night.log:11', snippet: 'biz=JS20261210000001', encoding: 'utf-8' },
          ],
        }),
        member({
          event_fp: 'e2',
          business_key: 'JS20261210000002',
          evidence_refs: [
            { source: 'gateway-log', locator: 'gw-night.log:21', snippet: 'biz=JS20261210000002', encoding: 'utf-8' },
          ],
        }),
      ],
      { now: FIXED_NOW },
    ));
    const md = renderClusterSheetMarkdown(cluster);
    expect(md).toContain('JS20261210000001');
    expect(md).toContain('JS20261210000002');
    expect(md).toContain('gw-night.log:11');
    expect(md).toContain('gw-night.log:21');
    expect(md).toContain(cluster?.cluster_fp ?? '');
    // 逐笔表格行数 = 受影响笔数（不是一行「共 2 笔」）
    const tableRows = md.split('\n').filter(
      (line) => line.startsWith('|') && line.includes('gw-night.log:'),
    );
    expect(tableRows).toHaveLength(2);
  });

  it('test_ledger_persists_cluster_and_dispatch：簇与派单记录落台账，重启后仍在', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ifa-batch-'));
    tempDirs.push(dir);
    const path = join(dir, 'ledger.sqlite');
    const opened = await openLedger(path);
    const ledger = new Ledger(opened.driver, opened.driverName);

    const cluster = mustCluster(buildClusters([member({ event_fp: 'e1' })], { now: FIXED_NOW }));
    ledger.writeFailureCluster({
      cluster_fp: cluster.cluster_fp,
      interface_code: cluster.conclusion.interface_code,
      normalized_error_code: cluster.conclusion.normalized_error_code,
      time_bucket: cluster.key.time_bucket,
      bucket_seconds: cluster.bucket_seconds,
      size: cluster.size,
      settled_count: cluster.settled_count,
      affected_keys: cluster.conclusion.affected_business_keys,
      sheet: cluster.conclusion,
      now: FIXED_NOW,
    });
    expect(ledger.countFailureClusters()).toBe(1);
    expect(ledger.getFailureCluster(cluster.cluster_fp)?.affected_keys).toBe(
      JSON.stringify(['JS20261210000001']),
    );

    // 再写一次同键 ⇒ 不新增记录（内容更新）
    ledger.writeFailureCluster({
      cluster_fp: cluster.cluster_fp,
      interface_code: cluster.conclusion.interface_code,
      normalized_error_code: cluster.conclusion.normalized_error_code,
      time_bucket: cluster.key.time_bucket,
      bucket_seconds: cluster.bucket_seconds,
      size: 2,
      settled_count: 2,
      affected_keys: ['JS20261210000001', 'JS20261210000002'],
      sheet: cluster.conclusion,
      now: FIXED_NOW,
    });
    expect(ledger.countFailureClusters()).toBe(1);

    // 派单记录走台账适配器
    const store = toClusterDispatchStore(ledger);
    const outcome = await dispatchCluster({
      cluster,
      selected_event_fps: ['e1'],
      confirmed_by: '值班工程师张三',
      dispatcher: {
        async dispatch() {
          return { ticket_id: 'ITSM-7788' };
        },
      },
      store,
      now: FIXED_NOW,
    });
    expect(outcome.ok).toBe(true);
    expect(ledger.countClusterDispatches()).toBe(1);
    expect(store.getClusterDispatch(cluster.cluster_fp)?.ticket_id).toBe('ITSM-7788');
    expect(store.getClusterDispatch(cluster.cluster_fp)?.event_fps).toEqual(['e1']);

    // 重启后台账内容仍在
    ledger.close();
    const reopened = await openLedger(path);
    const ledger2 = new Ledger(reopened.driver, reopened.driverName);
    expect(ledger2.countFailureClusters()).toBe(1);
    expect(ledger2.countClusterDispatches()).toBe(1);
    expect(toClusterDispatchStore(ledger2).getClusterDispatch(cluster.cluster_fp)?.ticket_id).toBe(
      'ITSM-7788',
    );
    ledger2.close();
  });

  it('test_real_night_batch_clusters：真实形态夜间批量日志 ⇒ 出现多笔簇且逐笔挂证据', () => {
    const members = membersFromRealLog();
    expect(members.length).toBeGreaterThan(50);

    const clusters = buildClusters(members, { now: FIXED_NOW });
    expect(clusters.length).toBeGreaterThan(0);

    const multi = clusters.filter((cluster) => cluster.size > 1);
    expect(multi.length).toBeGreaterThan(0);

    for (const cluster of multi.slice(0, 5)) {
      // 簇内每笔都保留自己的证据行
      for (const m of cluster.members) {
        expect(m.evidence_refs.length).toBeGreaterThan(0);
        for (const ref of m.evidence_refs) {
          expect(ref.locator).toMatch(/gw-stress-2026-12-01\.log:\d+/);
        }
      }
      // 结论单逐笔列出，数量与成员里的已定位笔数一致
      const located = cluster.members.filter((m) => m.verdict === 'settled' && m.business_key);
      expect(cluster.conclusion.affected_items.length).toBe(located.length);
      expect(cluster.conclusion.basis.length).toBeGreaterThanOrEqual(cluster.size);
      // 幂等键与成员数无关
      expect(cluster.cluster_fp).toHaveLength(16);
    }

    // 不同因不聚：同一接口的错误码不同时不得落进同一簇
    const keySet = new Set(clusters.map((c) => c.key.normalized_error_code));
    expect(keySet.size).toBeGreaterThan(1);
  });

  it('test_invalid_bucket_seconds_throws：桶宽非法当场抛错', () => {
    expect(() => buildClusters([member({ event_fp: 'e1' })], { bucket_seconds: 0 })).toThrow();
    expect(() => buildClusters([member({ event_fp: 'e1' })], { bucket_seconds: -1 })).toThrow();
  });

  it('test_build_cluster_single_member_matches：单笔建簇与批量建簇结果一致', () => {
    const one = member({ event_fp: 'e1' });
    const viaCluster = buildCluster(
      {
        interface_code: one.interface_code,
        normalized_error_code: one.normalized_error_code,
        time_bucket: Math.floor(Date.parse(one.occurred_at) / 1000 / 60),
      },
      [one],
      { now: FIXED_NOW },
    );
    const viaBatch = buildClusters([one], { now: FIXED_NOW })[0];
    expect(viaCluster.cluster_fp).toBe(viaBatch?.cluster_fp);
    expect(viaCluster.conclusion).toEqual(viaBatch?.conclusion);
  });
});
