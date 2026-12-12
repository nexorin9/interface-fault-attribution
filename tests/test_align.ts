import { describe, expect, it } from 'vitest';
import {
  ALIGN_ALERT_CODES,
  ALIGN_RULES,
  DEFAULT_ALIGN_MAX_CANDIDATES,
  DEFAULT_ALIGN_WINDOW_MINUTES,
  DEFAULT_DRIFT_TOLERANCE_SECONDS,
  alignEvent,
  alignEvents,
  buildTimeWindow,
  formatHospitalLocalIso,
  resolveAlignConfig,
  type HisBusinessRecord,
  type HisBusinessSource,
  type HisCandidateQuery,
} from '../src/core/attribution/align.ts';
import {
  SqlViewCandidateSource,
  buildCandidateSql,
  mapRow,
  normalizeTimestamp,
  toHospitalLocalTimestamp,
  type HisViewRow,
} from '../src/adapters/sql-view/candidate-source.ts';
import type { FailureEvent } from '../src/core/types.ts';

/**
 * 跨源时间窗对齐的边界用例。
 *
 * 测试替身只出现在本文件（测试数据层）：产品代码里的 `HisBusinessSource`
 * 端口不依赖任何替身，HIS 只读视图的真实适配器在 `src/adapters/sql-view/`。
 */

const GATEWAY_ISO = '2026-12-09T22:14:07.331+08:00';
const GATEWAY_MS = Date.parse(GATEWAY_ISO);
const WINDOW_SECONDS = DEFAULT_ALIGN_WINDOW_MINUTES * 60;
const DRIFT_SECONDS = DEFAULT_DRIFT_TOLERANCE_SECONDS;

/** 测试替身：按时间窗返回候选行。 */
class FakeHisSource implements HisBusinessSource {
  readonly id = 'his-view';
  readonly queries: HisCandidateQuery[] = [];

  constructor(
    private readonly rows: readonly HisBusinessRecord[] = [],
    private readonly fail = false,
    private readonly filterByInterface = false,
  ) {}

  async queryCandidates(query: HisCandidateQuery): Promise<HisBusinessRecord[]> {
    this.queries.push(query);
    if (this.fail) throw new Error('ORA-12541: TNS:no listener');
    const start = Date.parse(query.window_start);
    const end = Date.parse(query.window_end);
    return this.rows
      .filter((row) => {
        if (this.filterByInterface && row.interface_code && row.interface_code !== query.interface_code) {
          return false;
        }
        const ms = Date.parse(row.updated_at);
        return ms >= start && ms <= end;
      })
      .slice(0, query.limit);
  }
}

/** 造一条网关失败事件。 */
function makeEvent(overrides: Partial<FailureEvent> = {}): FailureEvent {
  return {
    event_fp: '0b8d322e0fa8fe17',
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261209001173',
    error_code: 'ORA-12541',
    occurred_at: GATEWAY_ISO,
    business_keys: [],
    evidence_refs: [],
    ...overrides,
  };
}

/** 造一行 HIS 业务单据：相对网关失败时间偏移 offsetMs 毫秒。 */
function hisRow(offsetMs: number, overrides: Partial<HisBusinessRecord> = {}): HisBusinessRecord {
  return {
    business_key: 'JS20261209000042',
    status: 'PENDING',
    dept: '收费处',
    amount: 1280.5,
    updated_at: new Date(GATEWAY_MS + offsetMs).toISOString(),
    ...overrides,
  };
}

describe('跨源时间窗对齐 · 窗内唯一命中', () => {
  it('test_unique_hit_aligned：窗内唯一候选即对齐，并记录偏移秒数与 HIS 证据锚点', async () => {
    const source = new FakeHisSource([hisRow(30_000)]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('aligned');
    expect(result.business_key).toBe('JS20261209000042');
    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0]!;
    expect(candidate.offset_seconds).toBe(30);
    expect(candidate.in_window).toBe(true);
    expect(candidate.drift_suspected).toBe(false);
    expect(candidate.evidence_ref.source).toBe('his-view');
    expect(candidate.evidence_ref.locator).toBe('v_biz_order:JS20261209000042');
    expect(result.rules).toContain(ALIGN_RULES.CROSS_SOURCE_WINDOW);
  });

  it('时间窗以 occurred_at 为中心取 ±5 分钟，查询条件带上接口编码与流水号', async () => {
    const source = new FakeHisSource([hisRow(0)]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.window_start).toBe('2026-12-09T22:09:07.331+08:00');
    expect(result.window_end).toBe('2026-12-09T22:19:07.331+08:00');
    expect(source.queries).toHaveLength(1);
    const query = source.queries[0]!;
    expect(query.interface_code).toBe('IF_SETTLE_UPLOAD');
    expect(query.request_serial).toBe('REQ20261209001173');
    expect(query.window_start).toBe(result.window_start);
    expect(query.window_end).toBe(result.window_end);
    expect(query.limit).toBe(DEFAULT_ALIGN_MAX_CANDIDATES + 1);
  });

  it('时间窗可配：window_minutes 改了，查询窗口随之改变', async () => {
    const source = new FakeHisSource([]);
    await alignEvent(makeEvent(), source, { window_minutes: 1 });
    const query = source.queries[0]!;
    expect(query.window_start).toBe('2026-12-09T22:13:07.331+08:00');
    expect(query.window_end).toBe('2026-12-09T22:15:07.331+08:00');
  });
});

describe('跨源时间窗对齐 · 窗内多命中歧义', () => {
  it('test_multi_hit_ambiguous：窗内两条候选判歧义，绝不取「最像的一个」', async () => {
    const source = new FakeHisSource([
      hisRow(20_000, { business_key: 'JS20261209000042' }),
      hisRow(-45_000, { business_key: 'JS20261209000077' }),
    ]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('ambiguous');
    expect(result.business_key).toBeUndefined();
    expect(result.candidates).toHaveLength(2);
    expect(result.rules).toContain(ALIGN_RULES.MULTI_OWNER);
    // 按 |偏移| 升序：先给人工看最接近的那条
    expect(result.candidates[0]!.business_key).toBe('JS20261209000042');
    expect(result.candidates[0]!.offset_seconds).toBe(20);
    expect(result.candidates[1]!.offset_seconds).toBe(-45);
  });

  it('候选超过上限（6 条 > 5）仍判歧义，并标记已按上限截断', async () => {
    const rows = Array.from({ length: 6 }, (_, index) =>
      hisRow(index * 1000, { business_key: `JS2026120900004${index}` }),
    );
    const source = new FakeHisSource(rows);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('ambiguous');
    expect(result.truncated).toBe(true);
    expect(result.candidates).toHaveLength(DEFAULT_ALIGN_MAX_CANDIDATES);
    expect(result.reason).toContain('超过上限');
  });

  it('max_candidates 可配：配成 1 时两条候选即判歧义', async () => {
    const source = new FakeHisSource([
      hisRow(20_000, { business_key: 'JS20261209000042' }),
      hisRow(-45_000, { business_key: 'JS20261209000077' }),
    ]);
    const result = await alignEvent(makeEvent(), source, { max_candidates: 1 });

    expect(result.verdict).toBe('ambiguous');
    expect(result.candidates).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });
});

describe('跨源时间窗对齐 · 窗外无命中', () => {
  it('test_out_of_window_orphan：窄窗与宽窗都查不到 ⇒ 孤儿，只计数不产出结论', async () => {
    const source = new FakeHisSource([]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('orphan');
    expect(result.business_key).toBeUndefined();
    expect(result.candidates).toHaveLength(0);
    // 窄窗一次 + 宽窗一次：孤儿必须走过宽窗探测才下结论
    expect(source.queries).toHaveLength(2);
    expect(source.queries[1]!.window_start).toBe('2026-12-09T22:07:07.331+08:00');
    expect(source.queries[1]!.window_end).toBe('2026-12-09T22:21:07.331+08:00');
  });

  it('宽窗探测只在窄窗为空时发生：窗内命中就只查一次', async () => {
    const source = new FakeHisSource([hisRow(30_000)]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('aligned');
    expect(source.queries).toHaveLength(1);
  });
});

describe('跨源时间窗对齐 · 时钟漂移容忍', () => {
  it('test_clock_drift_warning：窄窗无候选但宽窗有近邻 ⇒ 判时钟漂移，不直接判孤儿', async () => {
    const nearMiss = hisRow((WINDOW_SECONDS + 30) * 1000, { business_key: 'JS20261209000099' });
    const source = new FakeHisSource([nearMiss]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('clock_drift');
    expect(result.verdict).not.toBe('orphan');
    expect(result.drift_ms).toBe((WINDOW_SECONDS + 30) * 1000);
    expect(result.rules).toContain(ALIGN_RULES.CLOCK_DRIFT_TOLERANCE);
    expect(result.candidates[0]!.business_key).toBe('JS20261209000099');
    expect(result.candidates[0]!.in_window).toBe(false);
  });

  it('唯一候选偏移超过容忍阈值 ⇒ 仍然对齐，但标出时钟漂移待人工核对', async () => {
    const source = new FakeHisSource([hisRow((DRIFT_SECONDS + 1) * 1000)]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('aligned');
    expect(result.candidates[0]!.drift_suspected).toBe(true);
    expect(result.drift_ms).toBe((DRIFT_SECONDS + 1) * 1000);
    expect(result.reason).toContain('时钟');
  });

  it('偏移恰好等于容忍阈值不算漂移（边界含）', async () => {
    const source = new FakeHisSource([hisRow(DRIFT_SECONDS * 1000)]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('aligned');
    expect(result.candidates[0]!.drift_suspected).toBe(false);
    expect(result.drift_ms).toBeUndefined();
  });
});

describe('跨源时间窗对齐 · 边界偏移秒数', () => {
  it('偏移恰好等于窗宽（+300 秒）算窗内命中', async () => {
    const source = new FakeHisSource([hisRow(WINDOW_SECONDS * 1000)]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('aligned');
    expect(result.candidates[0]!.in_window).toBe(true);
    expect(result.candidates[0]!.offset_seconds).toBe(WINDOW_SECONDS);
  });

  it('偏移比窗宽多 1 秒 ⇒ 落到宽窗带，判时钟漂移而不是孤儿', async () => {
    const source = new FakeHisSource([hisRow((WINDOW_SECONDS + 1) * 1000)]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('clock_drift');
  });

  it('偏移比宽窗带还大 ⇒ 真孤儿', async () => {
    const source = new FakeHisSource([hisRow((WINDOW_SECONDS + DRIFT_SECONDS + 1) * 1000)]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('orphan');
  });

  it('负偏移同样计入：HIS 行早于网关失败 120 秒', async () => {
    const source = new FakeHisSource([hisRow(-120_000)]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('aligned');
    expect(result.candidates[0]!.offset_seconds).toBe(-120);
    expect(result.candidates[0]!.offset_ms).toBe(-120_000);
  });
});

describe('跨源时间窗对齐 · 源不可用与拒判', () => {
  it('test_source_unavailable：HIS 侧连不上时判「源不可用」，不按「查无此单」处理', async () => {
    const source = new FakeHisSource([], true);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('source_unavailable');
    expect(result.verdict).not.toBe('orphan');
    expect(result.reason).toContain('HIS 只读视图不可用');
  });

  it('缺接口编码 ⇒ 拒判', async () => {
    const result = await alignEvent(makeEvent({ interface_code: '' }), new FakeHisSource([]));

    expect(result.verdict).toBe('reject');
    expect(result.rules).toContain('R1');
  });

  it('发生时间无法解析 ⇒ 拒判', async () => {
    const result = await alignEvent(makeEvent({ occurred_at: 'not-a-timestamp' }), new FakeHisSource([]));

    expect(result.verdict).toBe('reject');
    expect(result.reason).toContain('无法解析');
  });
});

describe('跨源时间窗对齐 · 候选过滤', () => {
  it('状态不符的候选不参与判定', async () => {
    const source = new FakeHisSource([hisRow(30_000, { status: 'CANCELLED' })]);
    const result = await alignEvent(makeEvent(), source, { allowed_statuses: ['PENDING'] });

    expect(result.verdict).toBe('orphan');
    expect(result.candidates).toHaveLength(0);
  });

  it('接口编码对不上的行被丢弃（那张单不是这个接口的）', async () => {
    const source = new FakeHisSource([hisRow(30_000, { interface_code: 'IF_LIS_CALLBACK' })]);
    const result = await alignEvent(makeEvent(), source);

    expect(result.verdict).toBe('orphan');
  });

  it('网关侧已抽到的单号与对齐结果一致 ⇒ 互相印证', async () => {
    const source = new FakeHisSource([hisRow(30_000)]);
    const result = await alignEvent(makeEvent({ business_keys: ['JS20261209000042'] }), source);

    expect(result.gateway_business_key).toBe('JS20261209000042');
    expect(result.gateway_confirmed).toBe(true);
  });

  it('网关侧已抽到的单号与对齐结果不一致 ⇒ 标出不一致', async () => {
    const source = new FakeHisSource([hisRow(30_000, { business_key: 'JS20261209000077' })]);
    const result = await alignEvent(makeEvent({ business_keys: ['JS20261209000042'] }), source);

    expect(result.gateway_confirmed).toBe(false);
  });
});

describe('跨源时间窗对齐 · 批量产出', () => {
  it('批量对齐给出计数、待人工清单与告警', async () => {
    // 同一个源同时喂两个接口：结算接口窗内唯一（对齐），
    // 打印接口窗内两条（多主歧义）。
    const source = new FakeHisSource(
      [
        hisRow(30_000, { business_key: 'JS20261209000042', interface_code: 'IF_SETTLE_UPLOAD' }),
        hisRow(20_000, { business_key: 'DY20261209000031', interface_code: 'IF_PRINT_JOB' }),
        hisRow(-45_000, { business_key: 'DY20261209000088', interface_code: 'IF_PRINT_JOB' }),
      ],
      false,
      true,
    );
    const events = [
      makeEvent({ event_fp: 'aaaa111122223333' }),
      makeEvent({ event_fp: 'bbbb111122223333', interface_code: 'IF_PRINT_JOB' }),
    ];

    const batch = await alignEvents(events, source);

    expect(batch.counters.total).toBe(2);
    expect(batch.counters.aligned).toBe(1);
    expect(batch.counters.ambiguous).toBe(1);
    expect(batch.counters.candidates).toBe(3);
    expect(batch.manual_review).toHaveLength(1);
    expect(batch.manual_review[0]!.verdict).toBe('ambiguous');
    expect(batch.manual_review[0]!.candidate_keys).toEqual(['DY20261209000031', 'DY20261209000088']);
    expect(batch.alerts[0]!.code).toBe(ALIGN_ALERT_CODES.MULTI_OWNER);
  });

  it('孤儿与源不可用都进待人工清单，告警码各不相同', async () => {
    const orphan = await alignEvents([makeEvent()], new FakeHisSource([]));
    expect(orphan.manual_review[0]!.verdict).toBe('orphan');
    expect(orphan.alerts[0]!.code).toBe(ALIGN_ALERT_CODES.NO_CANDIDATE);

    const down = await alignEvents([makeEvent()], new FakeHisSource([], true));
    expect(down.manual_review[0]!.verdict).toBe('source_unavailable');
    expect(down.alerts[0]!.code).toBe(ALIGN_ALERT_CODES.SOURCE_UNAVAILABLE);
  });
});

describe('HIS 只读视图候选来源 · 真实查询与行映射', () => {
  /** 记录收到的 SQL 与参数的执行器。 */
  class RecordingRunner {
    readonly calls: { sql: string; params: readonly unknown[] }[] = [];

    constructor(private readonly rows: HisViewRow[]) {}

    all<T>(sql: string, params?: readonly unknown[]): T[] {
      this.calls.push({ sql, params: params ?? [] });
      return this.rows as T[];
    }
  }

  it('查询按接口编码 + 状态 + 时间范围下发，条数上限走 ROWNUM', async () => {
    const runner = new RecordingRunner([]);
    const source = new SqlViewCandidateSource(runner);

    await source.queryCandidates({
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209001173',
      window_start: '2026-12-09T22:09:07.331+08:00',
      window_end: '2026-12-09T22:19:07.331+08:00',
      limit: 6,
      statuses: ['PENDING', 'UPLOADED'],
    });

    const call = runner.calls[0]!;
    expect(call.sql).toContain('FROM v_biz_order');
    expect(call.sql).toContain('interface_code = ?');
    expect(call.sql).toContain("TO_TIMESTAMP(?, 'YYYY-MM-DD HH24:MI:SS')");
    expect(call.sql).toContain('status IN (?, ?)');
    expect(call.sql).toContain('ROWNUM <= ?');
    expect(call.params).toEqual([
      'IF_SETTLE_UPLOAD',
      '2026-12-09 22:09:07',
      '2026-12-09 22:19:07',
      'PENDING',
      'UPLOADED',
      6,
    ]);
  });

  it('不带状态过滤时不拼 status 条件', () => {
    const sql = buildCandidateSql('v_biz_order', []);
    expect(sql).not.toContain('status IN');
    expect(sql).toContain('ROWNUM <= ?');
  });

  it('行映射成候选；缺单号或时间不可解析的行被丢弃并计数', async () => {
    const runner = new RecordingRunner([
      {
        business_key: 'JS20261209000042',
        status: 'PENDING',
        amount: 1280.5,
        dept: '收费处',
        updated_at: '2026-12-09 22:14:37.331',
        interface_code: 'IF_SETTLE_UPLOAD',
      },
      { business_key: null, status: 'PENDING', amount: null, dept: null, updated_at: '2026-12-09 22:14:37', interface_code: null },
      { business_key: 'JS20261209000077', status: 'PENDING', amount: null, dept: null, updated_at: '坏时间', interface_code: null },
    ]);
    const source = new SqlViewCandidateSource(runner);

    const records = await source.queryCandidates({
      interface_code: 'IF_SETTLE_UPLOAD',
      window_start: '2026-12-09T22:09:07.331+08:00',
      window_end: '2026-12-09T22:19:07.331+08:00',
      limit: 6,
    });

    expect(records).toHaveLength(1);
    expect(records[0]!.business_key).toBe('JS20261209000042');
    expect(records[0]!.updated_at).toBe('2026-12-09T22:14:37.331+08:00');
    expect(records[0]!.amount).toBe(1280.5);
    expect(records[0]!.dept).toBe('收费处');
    const stats = source.stats()!;
    expect(stats.rows).toBe(3);
    expect(stats.mapped).toBe(1);
    expect(stats.skipped).toBe(2);
  });

  it('查询失败时抛出带视图名与窗口的错误，便于值班工程师定位', async () => {
    const runner = {
      all(): never[] {
        throw new Error('ORA-01017: invalid username');
      },
    };
    const source = new SqlViewCandidateSource(runner);

    await expect(
      source.queryCandidates({
        interface_code: 'IF_SETTLE_UPLOAD',
        window_start: '2026-12-09T22:09:07.331+08:00',
        window_end: '2026-12-09T22:19:07.331+08:00',
        limit: 6,
      }),
    ).rejects.toThrow(/HIS 只读视图 v_biz_order 查询失败/);
  });

  it('时间归一：Date 字段与本地时间串都归一到 +08:00 的 ISO8601', () => {
    expect(normalizeTimestamp(new Date(GATEWAY_MS))).toBe('2026-12-09T22:14:07.331+08:00');
    expect(normalizeTimestamp('2026-12-09 22:14:07')).toBe('2026-12-09T22:14:07.000+08:00');
    expect(normalizeTimestamp('坏时间')).toBeUndefined();
    expect(normalizeTimestamp(null)).toBeUndefined();
    expect(toHospitalLocalTimestamp(GATEWAY_ISO)).toBe('2026-12-09 22:14:07');
  });

  it('缺单号的行映射不出候选', () => {
    const row: HisViewRow = {
      business_key: '  ',
      status: 'PENDING',
      amount: null,
      dept: null,
      updated_at: '2026-12-09 22:14:07',
      interface_code: null,
    };
    expect(mapRow(row)).toBeUndefined();
  });
});

describe('对齐配置', () => {
  it('默认配置：窗 5 分钟、上限 5、漂移容忍 120 秒', () => {
    const cfg = resolveAlignConfig();
    expect(cfg.window_minutes).toBe(DEFAULT_ALIGN_WINDOW_MINUTES);
    expect(cfg.window_seconds).toBe(300);
    expect(cfg.max_candidates).toBe(DEFAULT_ALIGN_MAX_CANDIDATES);
    expect(cfg.drift_tolerance_seconds).toBe(DEFAULT_DRIFT_TOLERANCE_SECONDS);
    expect(cfg.view_name).toBe('v_biz_order');
  });

  it('非法配置当场抛错，不悄悄回退默认值', () => {
    expect(() => resolveAlignConfig({ window_minutes: 0 })).toThrow(/时间窗半宽非法/);
    expect(() => resolveAlignConfig({ max_candidates: 0 })).toThrow(/候选上限非法/);
    expect(() => resolveAlignConfig({ drift_tolerance_seconds: -1 })).toThrow(/时钟漂移容忍非法/);
  });

  it('时间窗与本地时间格式化工具', () => {
    const window = buildTimeWindow(GATEWAY_ISO, 5);
    expect(window.start_ms).toBe(GATEWAY_MS - 300_000);
    expect(window.end_ms).toBe(GATEWAY_MS + 300_000);
    expect(formatHospitalLocalIso(GATEWAY_MS)).toBe(GATEWAY_ISO);
  });
});
