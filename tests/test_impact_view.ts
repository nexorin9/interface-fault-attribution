import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ImpactDataset, ImpactDatasetRow } from '../src/core/impact-dataset.ts';
import { buildImpactDataset, readImpactDataset } from '../src/ledger/impact-dataset.ts';
import { buildImpactRows } from '../src/ledger/export.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import {
  countEventsByState,
  deriveEventState,
  filterEventNodes,
  formatConfidence,
  IMPACT_PAGE_SIZE,
  listInterfaces,
  normalizeOccurredAt,
  normalizeVerdict,
  occurredAtSortKey,
  paginateImpactRows,
  toEventNodes,
  toImpactRows,
  type ImpactRowView,
} from '../src/renderer/impact-view.ts';

/**
 * 桌面工作台核心界面①（事件树 + 影响面清单）的行为测试。
 *
 * 这一层测的是**界面怎么摆数据**，不是归因判得对不对 ——
 * 判得对不对由 `tests/test_gold_matrix.ts` 用金标准回答。
 *
 * 本文件里的数据包是**手写的界面夹具**（事件时间、状态、定位串都是写死的），
 * 不由任何生成器产出，也不参与准确率口径。
 */

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 造一行清单数据。 */
function row(overrides: Partial<ImpactDatasetRow> = {}): ImpactDatasetRow {
  return {
    event_fp: 'fp-1',
    interface_code: 'IF_SETTLE_UPLOAD',
    business_key: 'JS20261209000042',
    verdict: 'needs_resend',
    confidence: 0.93,
    basis: '命中规则 R1；ORA-12541',
    evidence_locators: 'gateway.log:2；v_biz_order:JS20261209000042',
    status: 'manual_pending',
    ...overrides,
  };
}

/** 造一个数据包（行与明细同序）。 */
function dataset(rows: ImpactDatasetRow[], details: Partial<ImpactDataset['details'][number]>[] = []): ImpactDataset {
  return {
    generated_at: '2026-12-10T09:00:00.000Z',
    source: 'ledger',
    ledger_path: 'data/attribution.sqlite',
    ledger_events: rows.length,
    rows,
    details: rows.map((item, index) => ({
      occurred_at: '2026-12-09 02:14:07',
      error_code: 'ORA-12541',
      delivery_state: 'not_landed',
      failed_step: '应答解析',
      suggested_action: '按幂等键补发',
      owner_role: '接口集成岗',
      machine_verdict: null,
      verdict_source: 'machine',
      ticket_id: null,
      cluster_fp: null,
      degraded: false,
      degrade_reason: null,
      evidence: [
        {
          source: 'gateway-log',
          locator: 'gateway.log:2',
          encoding: 'utf-8',
          snippet: 'ORA-12541 target database is unreachable',
        },
      ],
      review: null,
      ...(details[index] ?? {}),
    })),
    warnings: [],
    sources: [],
  };
}

describe('事件树：排序与状态派生', () => {
  it('按发生时间倒序排列（最新的在最上面）', () => {
    const data = dataset(
      [row({ event_fp: 'fp-old' }), row({ event_fp: 'fp-new' })],
      [{ occurred_at: '2026-12-09 01:00:00' }, { occurred_at: '2026-12-09 23:59:59' }],
    );
    const nodes = toEventNodes(data);
    expect(nodes.map((node) => node.id)).toEqual(['fp-new', 'fp-old']);
  });

  it('同一时刻按事件指纹排序，顺序稳定不跳行', () => {
    const data = dataset([row({ event_fp: 'fp-b' }), row({ event_fp: 'fp-a' })]);
    const first = toEventNodes(data).map((node) => node.id);
    const second = toEventNodes(data).map((node) => node.id);
    expect(first).toEqual(second);
    expect(first).toEqual(['fp-b', 'fp-a']);
  });

  it('派生四种事件态：已定位 / 孤儿 / 歧义 / 待人工判读', () => {
    const located = deriveEventState(row(), undefined);
    expect(located).toBe('located');

    const orphan = deriveEventState(row({ verdict: 'orphan', business_key: '' }), undefined);
    expect(orphan).toBe('orphan');

    const ambiguous = deriveEventState(row({ verdict: 'ambiguous' }), undefined);
    expect(ambiguous).toBe('ambiguous');

    const degraded = deriveEventState(row(), {
      occurred_at: '',
      error_code: null,
      delivery_state: null,
      failed_step: '',
      suggested_action: '',
      owner_role: null,
      machine_verdict: null,
      verdict_source: 'machine',
      ticket_id: null,
      cluster_fp: null,
      degraded: true,
      degrade_reason: 'MODEL_TIMEOUT',
      evidence: [],
      review: null,
    });
    expect(degraded).toBe('degraded');
  });

  it('降级优先于已定位：模型不可达的结论不能看着像已定位', () => {
    const data = dataset([row()]);
    data.details[0] = { ...data.details[0]!, degraded: true };
    expect(toEventNodes(data)[0]?.state).toBe('degraded');
  });

  it('挂不上业务单号的算孤儿，多候选的算歧义', () => {
    const noKey = deriveEventState(row({ business_key: '' }), undefined);
    expect(noKey).toBe('orphan');
    const twoKeys = deriveEventState(row({ business_key: 'JS001 | JS002' }), undefined);
    expect(twoKeys).toBe('ambiguous');
  });

  it('各状态条数与事件总数对得上', () => {
    const data = dataset([
      row({ event_fp: 'fp-1' }),
      row({ event_fp: 'fp-2', verdict: 'orphan', business_key: '' }),
      row({ event_fp: 'fp-3', verdict: 'ambiguous' }),
    ]);
    const counts = countEventsByState(toEventNodes(data));
    expect(counts.located).toBe(1);
    expect(counts.orphan).toBe(1);
    expect(counts.ambiguous).toBe(1);
    expect(counts.degraded).toBe(0);
  });
});

describe('事件树：过滤', () => {
  const nodes = toEventNodes(
    dataset([
      row({ event_fp: 'fp-1', interface_code: 'IF_SETTLE_UPLOAD' }),
      row({ event_fp: 'fp-2', interface_code: 'IF_LIS_RESULT_CB', verdict: 'orphan', business_key: '' }),
      row({ event_fp: 'fp-3', interface_code: 'IF_SETTLE_UPLOAD', verdict: 'ambiguous' }),
    ]),
  );

  it('按状态过滤', () => {
    expect(filterEventNodes(nodes, { state: 'orphan' }).map((n) => n.id)).toEqual(['fp-2']);
    expect(filterEventNodes(nodes, { state: 'all' })).toHaveLength(3);
  });

  it('按接口过滤', () => {
    // 三条事件同一时刻 ⇒ 按事件指纹倒序（顺序稳定，不随刷新跳行）
    expect(
      filterEventNodes(nodes, { interfaceCode: 'IF_SETTLE_UPLOAD' }).map((n) => n.id),
    ).toEqual(['fp-3', 'fp-1']);
  });

  it('两个维度同时生效', () => {
    expect(
      filterEventNodes(nodes, { state: 'located', interfaceCode: 'IF_LIS_RESULT_CB' }),
    ).toHaveLength(0);
  });

  it('接口清单按条数倒序', () => {
    const list = listInterfaces(nodes);
    expect(list[0]?.code).toBe('IF_SETTLE_UPLOAD');
    expect(list[0]?.count).toBe(2);
    expect(list[1]?.code).toBe('IF_LIS_RESULT_CB');
    expect(list[1]?.count).toBe(1);
  });
});

describe('影响面清单：行映射', () => {
  it('证据锚点取第一条定位串，状态与判定出中文', () => {
    const data = dataset([row()]);
    const view = toImpactRows(data)[0];
    expect(view?.evidenceRef).toBe('gateway.log:2');
    expect(view?.verdictLabel).toBe('需补发');
    expect(view?.statusLabel).toBe('待人工');
    expect(view?.confidence).toBe(0.93);
    expect(view?.failedStep).toBe('应答解析');
  });

  it('没有证据行时锚点留空，不编一个出来', () => {
    const data = dataset([row({ evidence_locators: '' })]);
    expect(toImpactRows(data)[0]?.evidenceRef).toBe('');
    expect(toImpactRows(data)[0]?.evidenceRefLabel).toBe('');
  });

  it('锚点的短显示只留文件名与行号，完整定位串一字不改', () => {
    const data = dataset([
      row({ evidence_locators: 'tests/samples/gateway/gateway-2026-12-09.log:2；v_biz_order:JS1' }),
    ]);
    const view = toImpactRows(data)[0];
    // 完整定位串留着（可复制进工单），短显示只留文件名 + 行号
    expect(view?.evidenceRef).toBe('tests/samples/gateway/gateway-2026-12-09.log:2');
    expect(view?.evidenceRefLabel).toBe('gateway-2026-12-09.log:2');
  });

  it('置信度按百分比显示（值班工程师按百分比判断可信度）', () => {
    expect(formatConfidence(0.93)).toBe('93%');
    expect(formatConfidence(0)).toBe('0%');
    expect(formatConfidence(1)).toBe('100%');
    expect(formatConfidence(Number.NaN)).toBe('—');
  });

  it('未知判定码退回待复核，不硬套标签', () => {
    expect(normalizeVerdict('whatever')).toBe('pending_review');
    expect(normalizeVerdict('orphan')).toBe('orphan');
  });

  it('时间统一显示到秒', () => {
    expect(normalizeOccurredAt('2026-12-09T02:14:07.330+08:00')).toBe('2026-12-09 02:14:07');
    expect(normalizeOccurredAt('2026-12-09 02:14:07')).toBe('2026-12-09 02:14:07');
    expect(normalizeOccurredAt('')).toBe('');
  });

  it('时间解析不了就退成 0（排在最后），不猜时间', () => {
    expect(occurredAtSortKey('not-a-time')).toBe(0);
    expect(occurredAtSortKey(undefined)).toBe(0);
    expect(occurredAtSortKey('2026-12-09T02:14:07Z')).toBeGreaterThan(0);
  });
});

describe('影响面清单：分页', () => {
  /** 造 n 行清单数据。 */
  function manyRows(count: number): ImpactRowView[] {
    return toImpactRows(
      dataset(
        Array.from({ length: count }, (_, index) =>
          row({ event_fp: `fp-${index}`, business_key: `JS${index}` }),
        ),
      ),
    );
  }

  it('不足一页时只有一页，不显示翻页控件', () => {
    const page = paginateImpactRows(manyRows(5), 1);
    expect(page.pageCount).toBe(1);
    expect(page.total).toBe(5);
    expect(page.rows).toHaveLength(5);
  });

  it('超过 200 行动分页，总条数照实显示', () => {
    const page = paginateImpactRows(manyRows(250), 1);
    expect(page.pageCount).toBe(2);
    expect(page.total).toBe(250);
    expect(page.rows).toHaveLength(IMPACT_PAGE_SIZE);
  });

  it('第二页拿到剩下的行', () => {
    const page = paginateImpactRows(manyRows(250), 2);
    expect(page.rows).toHaveLength(50);
    expect(page.rows[0]?.eventFp).toBe('fp-200');
  });

  it('页码越界回到最后一页，不给一张空页（空页会被误读成没数据）', () => {
    const page = paginateImpactRows(manyRows(250), 99);
    expect(page.page).toBe(2);
    expect(page.rows).toHaveLength(50);
  });

  it('每页行数可配', () => {
    const page = paginateImpactRows(manyRows(10), 1, 5);
    expect(page.pageCount).toBe(2);
    expect(page.rows).toHaveLength(5);
  });
});

describe('界面取数通道的失败路径', () => {
  /** 写一份快照文件（模拟上一次归因留下的数据包）。 */
  function writeSnapshot(dir: string, rows: ImpactDatasetRow[]): string {
    const file = join(dir, 'impact-view.json');
    writeFileSync(
      file,
      JSON.stringify({
        generated_at: '2026-12-10T09:00:00.000Z',
        source: 'ledger',
        ledger_path: 'data/attribution.sqlite',
        ledger_events: rows.length,
        rows,
        details: [],
        warnings: [],
        sources: [],
      }),
      'utf8',
    );
    return file;
  }

  it('台账打不开时退到最近一次归因快照，并标明出处与时刻', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ifa-view-fallback-'));
    tempDirs.push(dir);
    // 台账路径给一个目录 ⇒ SQLite 打不开（两个驱动都失败）
    const ledger = join(dir, 'ledger-as-directory');
    mkdirSync(ledger, { recursive: true });
    const snapshot = writeSnapshot(dir, [row({ event_fp: 'fp-snap-1' }), row({ event_fp: 'fp-snap-2' })]);

    const dataset = await readImpactDataset({
      ledgerPath: ledger,
      snapshotPath: snapshot,
      now: '2026-12-10T10:00:00.000Z',
    });

    expect(dataset.source).toBe('snapshot');
    expect(dataset.rows).toHaveLength(2);
    // 告警写明「台账为什么打不开」与「快照是什么时候的」，界面据此提示
    expect(dataset.warnings.join('\n')).toContain('归因台账打不开');
    expect(dataset.warnings.join('\n')).toContain('2026-12-10T09:00:00.000Z');
  });

  it('台账与快照都读不到时抛错，错误信息同时点明两条路径', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ifa-view-both-'));
    tempDirs.push(dir);
    const ledger = join(dir, 'ledger-as-directory');
    mkdirSync(ledger, { recursive: true });

    await expect(
      readImpactDataset({ ledgerPath: ledger, snapshotPath: join(dir, 'no-such.json') }),
    ).rejects.toThrow(/归因台账与快照都读不到/);
  });

  it('台账可读时不走快照（不拿旧数据糊弄人）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ifa-view-ledger-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'ledger.sqlite');
    const { driver, driverName } = await openLedger(dbFile);
    const ledger = new Ledger(driver, driverName);
    ledger.writeEvent(
      {
        event_fp: 'fp-ledger-1',
        interface_code: 'IF_SETTLE_UPLOAD',
        request_serial: 'REQ1',
        error_code: 'ORA-12541',
        occurred_at: '2026-12-09 02:14:07',
        business_keys: ['JS20261209000042'],
        evidence_refs: [],
        orphan_reason: undefined,
      },
      '2026-12-10T09:00:00.000Z',
    );
    driver.close();

    const dataset = await readImpactDataset({
      ledgerPath: dbFile,
      snapshotPath: join(dir, 'no-such.json'),
      now: '2026-12-10T10:00:00.000Z',
    });
    expect(dataset.source).toBe('ledger');
    expect(dataset.ledger_events).toBe(1);
    expect(dataset.warnings).toHaveLength(0);
  });
});

describe('界面与导出同源', () => {
  it('界面数据包的行与导出清单逐字段相等', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ifa-view-'));
    tempDirs.push(dir);
    const { driver, driverName } = await openLedger(join(dir, 'ledger.sqlite'));
    const ledger = new Ledger(driver, driverName);
    const now = '2026-12-10T09:00:00.000Z';
    ledger.writeEvent(
      {
        event_fp: 'fp-view-1',
        interface_code: 'IF_SETTLE_UPLOAD',
        request_serial: 'REQ1',
        error_code: 'ORA-12541',
        occurred_at: '2026-12-09 02:14:07',
        business_keys: ['JS20261209000042'],
        evidence_refs: [
          {
            source: 'gateway-log',
            locator: 'gateway.log:2',
            snippet: 'ORA-12541',
            encoding: 'utf-8',
          },
        ],
        orphan_reason: undefined,
      },
      now,
    );
    ledger.writeEvidenceRefs(
      'fp-view-1',
      [
        {
          source: 'gateway-log',
          locator: 'gateway.log:2',
          snippet: 'ORA-12541',
          encoding: 'utf-8',
        },
      ],
      now,
    );

    const exported = buildImpactRows(ledger);
    const data = buildImpactDataset(ledger, { now, ledgerPath: 'ledger.sqlite' });
    expect(data.rows).toHaveLength(exported.length);
    expect(data.rows[0]?.event_fp).toBe(exported[0]?.event_fp);
    expect(data.rows[0]?.business_key).toBe(exported[0]?.business_key);
    expect(data.rows[0]?.verdict).toBe(exported[0]?.verdict);
    expect(data.rows[0]?.evidence_locators).toBe(exported[0]?.evidence_locators);
    expect(data.rows[0]?.status).toBe(exported[0]?.status);
    expect(data.ledger_events).toBe(1);

    // 界面看到的行数 = 导出的行数 = 台账事件数（三处口径一致）
    const viewRows = toImpactRows(data);
    expect(viewRows).toHaveLength(exported.length);
    driver.close();
  });
});
