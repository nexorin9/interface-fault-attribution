import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseGatewayLog } from '../src/adapters/file-drop/parse.ts';
import { allowedKeyKinds, checkKeyKind } from '../src/core/attribution/interface-key-kind.ts';
import {
  blankFieldOccurrence,
  businessKeyKind,
  extractBusinessKeys,
  looksLikeBusinessKey,
  mergeExtractions,
} from '../src/core/attribution/key-extract.ts';
import {
  checkRequestSerial,
  routeRecords,
  routeWithSummary,
  toGoldVerdict,
  type RoutableRecord,
} from '../src/core/attribution/router.ts';
import { ORPHAN_REASONS } from '../src/core/types.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SAMPLE_FILE = join(PROJECT_ROOT, 'tests/samples/gateway/gateway-2026-12-09.log');

/** 造一条网关记录。测试用真实形态的 key=value 行，不用手写 JSON 代替日志。 */
function makeRecord(overrides: Partial<RoutableRecord> & { snippet: string }): RoutableRecord {
  return {
    line_no: 1,
    occurred_at: '2026-12-09T22:14:07.331+08:00',
    level: 'ERROR',
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261209001173',
    error_code: 'ORA-12541',
    fields: {},
    encoding: 'utf-8',
    continuation_lines: 0,
    ...overrides,
  };
}

/** 一条完整的网关日志行（字段顺序与真实网关导出一致）。 */
function logLine(fields: Record<string, string>, at = '2026-12-09 22:14:07.331'): string {
  const body = Object.entries(fields)
    .map(([key, value]) => `${key}=${value.includes(' ') ? `"${value}"` : value}`)
    .join(' ');
  return `${at} [ERROR] gw=esb-gw-01 ${body}`;
}

describe('归属三规则 · R7 单键抽取', () => {
  it('test_single_key_extract：正则抽单一业务单号键，不做全量反序列化', () => {
    const result = extractBusinessKeys(logLine({ biz: 'JS20261209000042' }));
    expect(result.keys).toEqual(['JS20261209000042']);
    expect(result.kinds).toEqual(['settlement']);
    expect(result.orphan_reason).toBeUndefined();
  });

  it('同一个单号重复出现不算歧义', () => {
    const merged = mergeExtractions([
      extractBusinessKeys(logLine({ biz: 'JS20261209000042' })),
      extractBusinessKeys(logLine({ biz: 'JS20261209000042' }, '2026-12-09 22:14:19.004')),
    ]);
    expect(merged.keys).toEqual(['JS20261209000042']);
    expect(merged.orphan_reason).toBeUndefined();
  });

  it('抽到两个互不相容的单号 ⇒ 歧义，不取最像的一个', () => {
    const result = extractBusinessKeys(logLine({ biz: 'JS20261209000077', ref: 'JY20261209000391' }));
    expect(result.keys).toHaveLength(2);
    expect(result.orphan_reason).toBe(ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY);
  });

  it('同一字段出现两个不同单号 ⇒ 仍然是歧义（按原文扫描，不按解析后的字段取值）', () => {
    const result = extractBusinessKeys(logLine({ biz: 'JS20261212000119', biz2: 'JS20261212000120' }));
    expect(result.keys).toHaveLength(2);
    expect(result.orphan_reason).toBe(ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY);
  });

  it('抽不到单号 ⇒ 无主', () => {
    const result = extractBusinessKeys(logLine({ iface: 'IF_HIS_SYNTAX', code: 'TIMEOUT' }));
    expect(result.keys).toHaveLength(0);
    expect(result.orphan_reason).toBe(ORPHAN_REASONS.NO_BUSINESS_KEY);
  });

  it('位數不足的截断单号不构成合法单号，且不得补位', () => {
    const result = extractBusinessKeys(logLine({ biz: 'JS20261209' }));
    expect(result.keys).toHaveLength(0);
    expect(result.orphan_reason).toBe(ORPHAN_REASONS.MALFORMED_BUSINESS_KEY);
    expect(result.malformed[0]?.reason).toBe('位數不足');
  });

  it('带分隔符的单号不构成合法单号', () => {
    const result = extractBusinessKeys(logLine({ biz: 'JS2024-10-002345' }));
    expect(result.keys).toHaveLength(0);
    expect(result.malformed.some((m) => m.reason === '含分隔符')).toBe(true);
  });

  it('全角单号不构成合法单号，且不得自动归一后当真单号', () => {
    const result = extractBusinessKeys(logLine({ biz: 'ＪＣ20261211000315' }));
    expect(result.keys).toHaveLength(0);
    expect(result.malformed.some((m) => m.reason === '含全角字符')).toBe(true);
  });

  it('中间带空格的单号不构成合法单号，且不得去空格后当真单号', () => {
    const result = extractBusinessKeys(logLine({ biz: 'JS2026 1209 00042' }));
    expect(result.keys).toHaveLength(0);
    expect(result.malformed.some((m) => m.reason === '含空格')).toBe(true);
  });

  it('住院号与身份证号不是业务单号：既不作归属键，也被认成患者可识别明细', () => {
    const inpatient = extractBusinessKeys(logLine({ biz: 'ZY20261212000103' }));
    expect(inpatient.keys).toHaveLength(0);
    expect(inpatient.patient_identifiers.map((p) => p.category)).toContain('inpatient_no');

    const idCard = extractBusinessKeys(logLine({ biz: '330106199001011234' }));
    expect(idCard.keys).toHaveLength(0);
    expect(idCard.patient_identifiers.map((p) => p.category)).toContain('id_card');
  });

  it('单号种类可查；流水号位置的单号值不算业务单号', () => {
    expect(businessKeyKind('JS20261209000042')).toBe('settlement');
    expect(businessKeyKind('JY20261209000317')).toBe('lis_order');
    expect(businessKeyKind('REQ20261209001173')).toBeUndefined();
    expect(looksLikeBusinessKey('JS20261209000042')).toBe(true);
    expect(looksLikeBusinessKey('JS20261209')).toBe(false);
  });

  it('流水号字段那一处被抹掉，业务单号位上的同值不被误抹', () => {
    const text = logLine({ serial: 'JS20261212000116', biz: 'JS20261212000116' });
    const blanked = blankFieldOccurrence(text, 'serial', 'JS20261212000116');
    expect(blanked).not.toContain('serial=JS20261212000116');
    expect(blanked).toContain('biz=JS20261212000116');
  });
});

describe('归属三规则 · R1 三元组齐备', () => {
  it('缺接口编码 ⇒ 拒判，不产出归属', () => {
    const routed = routeRecords([
      makeRecord({ interface_code: '', snippet: logLine({ biz: 'JS20261209000042' }) }),
    ]);
    expect(routed[0]?.verdict).toBe('reject');
    expect(routed[0]?.orphan_reason).toBe(ORPHAN_REASONS.NO_INTERFACE_CODE);
    expect(routed[0]?.business_key).toBeUndefined();
  });

  it('缺请求流水号 ⇒ 拒判', () => {
    const routed = routeRecords([
      makeRecord({ request_serial: '', snippet: logLine({ biz: 'JS20261209000042' }) }),
    ]);
    expect(routed[0]?.verdict).toBe('reject');
    expect(routed[0]?.orphan_reason).toBe(ORPHAN_REASONS.NO_REQUEST_SERIAL);
  });

  it('流水号形状不可信 ⇒ 拒判（请求标识残缺，事件无法唯一定位）', () => {
    const routed = routeRecords([
      makeRecord({
        request_serial: 'REQ61211000149',
        snippet: logLine({ serial: 'REQ61211000149', biz: 'JS20261211000247' }),
      }),
    ]);
    expect(routed[0]?.verdict).toBe('reject');
    expect(routed[0]?.orphan_reason).toBe(ORPHAN_REASONS.MALFORMED_REQUEST_SERIAL);
  });

  it('流水号位填了业务单号 ⇒ 拒判（请求标识与归属键不可区分）', () => {
    const routed = routeRecords([
      makeRecord({
        interface_code: 'IF_EXAM_CALLBACK',
        request_serial: 'JC20261211000320',
        snippet: logLine({ serial: 'JC20261211000320', biz: 'JC20261211000320' }),
      }),
    ]);
    expect(routed[0]?.verdict).toBe('reject');
    expect(routed[0]?.orphan_reason).toBe(ORPHAN_REASONS.REQUEST_ID_NOT_DISTINGUISHABLE);
  });

  it('流水号只剩日期位时归属仍成立（幂等键可靠性另计）', () => {
    const check = checkRequestSerial('REQ20261212');
    expect(check.ok).toBe(true);
    expect(check.truncated).toBe(true);
    const routed = routeRecords([
      makeRecord({
        request_serial: 'REQ20261212',
        snippet: logLine({ serial: 'REQ20261212', biz: 'JS20261212000106' }),
      }),
    ]);
    expect(routed[0]?.verdict).toBe('settled');
    expect(routed[0]?.business_key).toBe('JS20261212000106');
  });
});

describe('归属三规则 · R6/R7 种类校验', () => {
  it('单号种类与接口语义不符 ⇒ 拒判转人工，不挂到错误单据上', () => {
    const routed = routeRecords([
      makeRecord({
        interface_code: 'IF_EXAM_CALLBACK',
        snippet: logLine({ iface: 'IF_EXAM_CALLBACK', biz: 'JS20261211000308' }),
      }),
    ]);
    expect(routed[0]?.verdict).toBe('reject');
    expect(routed[0]?.orphan_reason).toBe(ORPHAN_REASONS.KEY_KIND_MISMATCH);
  });

  it('种类与接口相符 ⇒ 归属成立', () => {
    const routed = routeRecords([
      makeRecord({
        interface_code: 'IF_EXAM_CALLBACK',
        snippet: logLine({ iface: 'IF_EXAM_CALLBACK', biz: 'JC20261211000301' }),
      }),
    ]);
    expect(routed[0]?.verdict).toBe('settled');
    expect(routed[0]?.business_key).toBe('JC20261211000301');
  });

  it('未登记种类的接口不做种类校验（宁可放过，不误拒）', () => {
    expect(allowedKeyKinds('IF_SETTLE_UPLOAD')).toHaveLength(0);
    expect(checkKeyKind('IF_SETTLE_UPLOAD', 'lis_order').ok).toBe(true);
    expect(checkKeyKind('IF_LIS_RESULT_CALLBACK', 'lis_order').ok).toBe(true);
    expect(checkKeyKind('IF_LIS_RESULT_CALLBACK', 'settlement').ok).toBe(false);
  });
});

describe('归属三规则 · R5 期望值一次性消费', () => {
  it('test_double_claim_rejected：同一请求不得被两个事件同时认领，后到者拒判', () => {
    const base = {
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209001173',
      error_code: 'ORA-12541',
      encoding: 'utf-8' as const,
      continuation_lines: 0,
    };
    const first = makeRecord({
      ...base,
      line_no: 1,
      occurred_at: '2026-12-09T22:14:07.331+08:00',
      snippet: logLine({ biz: 'JS20261209000042' }),
    });
    const later = makeRecord({
      ...base,
      line_no: 2,
      occurred_at: '2026-12-09T22:20:07.331+08:00',
      error_code: 'ORA-00942',
      snippet: logLine({ biz: 'JS20261209000077' }),
    });

    const routed = routeRecords([first, later], { file_label: 'gateway.log' });
    const claimed = routed.find((r) => r.business_key === 'JS20261209000042');
    const rejected = routed.find((r) => r.orphan_reason === ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT);

    expect(claimed?.verdict).toBe('settled');
    expect(rejected).toBeDefined();
    expect(rejected?.verdict).toBe('reject');
    expect(rejected?.business_key).toBeUndefined();
    expect(rejected?.claimed_by).toBe(claimed?.event.event_fp);
  });

  it('先发生者先认领（与日志出现顺序无关）', () => {
    const later = makeRecord({
      line_no: 9,
      occurred_at: '2026-12-09T22:20:07.331+08:00',
      error_code: 'ORA-00942',
      snippet: logLine({ biz: 'JS20261209000077' }),
    });
    const earlier = makeRecord({
      line_no: 1,
      occurred_at: '2026-12-09T22:14:07.331+08:00',
      snippet: logLine({ biz: 'JS20261209000042' }),
    });

    const routed = routeRecords([later, earlier], { file_label: 'gateway.log' });
    const settled = routed.filter((r) => r.verdict === 'settled');
    expect(settled).toHaveLength(1);
    expect(settled[0]?.business_key).toBe('JS20261209000042');
    expect(routed.filter((r) => r.orphan_reason === ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT)).toHaveLength(1);
  });

  it('同一请求落到同一张单据 ⇒ 不算冲突，只标注已被认领', () => {
    const first = makeRecord({
      line_no: 1,
      occurred_at: '2026-12-09T22:14:07.331+08:00',
      snippet: logLine({ biz: 'JS20261209000042' }),
    });
    const later = makeRecord({
      line_no: 2,
      occurred_at: '2026-12-09T22:20:07.331+08:00',
      error_code: 'ORA-00942',
      snippet: logLine({ biz: 'JS20261209000042' }),
    });
    const routed = routeRecords([first, later], { file_label: 'gateway.log' });
    expect(routed.every((r) => r.verdict === 'settled')).toBe(true);
    expect(routed.filter((r) => r.claimed_by !== undefined)).toHaveLength(1);
  });

  it('认领检查跨来源生效：网关侧与只读视图侧同一请求只认领一次', () => {
    const gateway = makeRecord({
      line_no: 1,
      source: 'gateway-log',
      file_label: 'gateway.log',
      snippet: logLine({ biz: 'JS20261209000042' }),
    });
    const hisView = makeRecord({
      line_no: 1,
      source: 'his-view',
      file_label: 'his_view.v_biz',
      occurred_at: '2026-12-09T22:16:07.331+08:00',
      error_code: 'ORA-00942',
      snippet: logLine({ biz: 'JS20261209000077' }),
    });
    const routed = routeRecords([gateway, hisView]);
    const rejected = routed.find((r) => r.orphan_reason === ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT);
    expect(rejected).toBeDefined();
    expect(rejected?.verdict).toBe('reject');
  });
});

describe('孤儿计数与告警通道', () => {
  it('孤儿事件单独计数并进「待人工」清单，不产出影响面结论', () => {
    const summary = routeWithSummary([
      makeRecord({ interface_code: 'IF_HIS_SYNTAX', snippet: logLine({ code: 'TIMEOUT' }) }),
    ]);
    expect(summary.counters.total).toBe(1);
    expect(summary.counters.orphan).toBe(1);
    expect(summary.counters.settled).toBe(0);
    expect(summary.manual_review).toHaveLength(1);
    expect(summary.manual_review[0]?.gold_verdict).toBe('orphan');
    expect(summary.manual_review[0]?.evidence_locators[0]).toBe('gateway.log:1');
    expect(summary.alerts).toHaveLength(1);
    expect(summary.alerts[0]?.code).toBe('ORPHAN_EVENT');
  });

  it('歧义与拒判也进「待人工」清单，计数分桶可对账', () => {
    const summary = routeWithSummary([
      makeRecord({ snippet: logLine({ biz: 'JS20261209000077', ref: 'JY20261209000391' }) }),
      makeRecord({
        line_no: 2,
        interface_code: 'IF_EXAM_CALLBACK',
        snippet: logLine({ biz: 'JS20261211000308' }),
      }),
    ]);
    expect(summary.counters.ambiguous).toBe(1);
    expect(summary.counters.reject).toBe(1);
    expect(summary.counters.by_reason[ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY]).toBe(1);
    expect(summary.counters.by_reason[ORPHAN_REASONS.KEY_KIND_MISMATCH]).toBe(1);
    expect(summary.manual_review).toHaveLength(2);
    expect(summary.manual_review.every((item) => item.gold_verdict === 'reject')).toBe(true);
  });

  it('歧义在金标准口径里属于 reject，产品内部仍单列 ambiguous', () => {
    expect(toGoldVerdict('ambiguous')).toBe('reject');
    expect(toGoldVerdict('reject')).toBe('reject');
    expect(toGoldVerdict('orphan')).toBe('orphan');
    expect(toGoldVerdict('settled')).toBe('settled');
  });
});

describe('真实形态日志上的端到端路由', () => {
  it('样例日志：已定位 / 歧义 / 孤儿三类，证据行号可回查', () => {
    const parsed = parseGatewayLog(readFileSync(SAMPLE_FILE));
    const summary = routeWithSummary(parsed.records, { file_label: 'gateway-2026-12-09.log' });
    expect(summary.counters.total).toBe(5);
    expect(summary.counters.settled).toBe(3);
    expect(summary.counters.ambiguous).toBe(1);
    expect(summary.counters.orphan).toBe(1);
    expect(summary.counters.reject).toBe(0);

    const settle = summary.events.find((r) => r.business_key === 'JS20261209000042');
    expect(settle?.event.evidence_refs.map((e) => e.locator)).toEqual([
      'gateway-2026-12-09.log:2',
      'gateway-2026-12-09.log:8',
    ]);
    expect(settle?.rules).toContain('R7');
  });

  it('空行、截断行、堆栈续行不产生假归属', () => {
    const parsed = parseGatewayLog(readFileSync(SAMPLE_FILE));
    expect(parsed.stats.skipped_empty).toBeGreaterThan(0);
    expect(parsed.stats.skipped_truncated).toBe(1);
    // 被跳过的行不得出现在任何事件的证据行里
    const locators = parsed.records.map((r) => r.line_no);
    expect(locators).not.toContain(24);

    const summary = routeWithSummary(parsed.records, { file_label: 'gateway-2026-12-09.log' });
    for (const item of summary.events) {
      for (const ref of item.event.evidence_refs) {
        const lineNo = Number.parseInt(ref.locator.split(':').pop() ?? '', 10);
        expect(parsed.records.some((r) => r.line_no === lineNo)).toBe(true);
      }
    }
  });
});
