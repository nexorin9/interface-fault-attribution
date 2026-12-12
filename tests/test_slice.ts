import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { decodeLineBytes, parseGatewayLog, parseGatewayTimestamp } from '../src/adapters/file-drop/parse.ts';
import { extractBusinessKeys, mergeExtractions } from '../src/core/attribution/key-extract.ts';
import { routeRecords } from '../src/core/attribution/router.ts';
import { computeEventFp, normalizeErrorCode } from '../src/core/fingerprint.ts';
import { ORPHAN_REASONS } from '../src/core/types.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SAMPLE_DIR = join(PROJECT_ROOT, 'tests/samples/gateway');
const SAMPLE_FILE = join(SAMPLE_DIR, 'gateway-2026-12-09.log');
const ENCODING_DIR = join(PROJECT_ROOT, 'tests/samples/encoding');

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('事件指纹', () => {
  const base = {
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261209001173',
    error_code: 'ORA-12541',
    occurred_at: '2026-12-09T22:14:07.331+08:00',
  };

  it('同参两次计算必须相等', () => {
    expect(computeEventFp(base)).toBe(computeEventFp({ ...base }));
  });

  it('不同时间窗桶必须不等', () => {
    const later = { ...base, occurred_at: '2026-12-09T22:16:07.331+08:00' };
    expect(computeEventFp(base)).not.toBe(computeEventFp(later));
  });

  it('仅错误码大小写不同必须相等', () => {
    expect(computeEventFp(base)).toBe(computeEventFp({ ...base, error_code: 'ora-12541' }));
  });

  it('厂商前缀与尾部说明被归一化', () => {
    expect(normalizeErrorCode('HIS:ORA-12541')).toBe('DB-UNREACHABLE');
    expect(normalizeErrorCode('ORA-12541 at line 42')).toBe('DB-UNREACHABLE');
    expect(normalizeErrorCode('ORA-12541: TNS:no listener')).toBe('DB-UNREACHABLE');
  });

  it('HTTP 状态折叠成族', () => {
    expect(normalizeErrorCode('HTTP-502')).toBe('HTTP-SERVER-ERROR');
    expect(normalizeErrorCode('404')).toBe('HTTP-CLIENT-ERROR');
    // 4 位业务错误码不折叠
    expect(normalizeErrorCode('1001')).toBe('1001');
  });
});

describe('业务单号单键抽取', () => {
  it('抽到唯一单号时给出该单号', () => {
    const result = extractBusinessKeys('biz=JS20261209000042 msg="上传失败"');
    expect(result.keys).toEqual(['JS20261209000042']);
    expect(result.orphan_reason).toBeUndefined();
  });

  it('抽不到单号判孤儿', () => {
    const result = extractBusinessKeys('iface=IF_HIS_SYNTAX code=TIMEOUT');
    expect(result.keys).toHaveLength(0);
    expect(result.orphan_reason).toBe(ORPHAN_REASONS.NO_BUSINESS_KEY);
  });

  it('抽到两个互不相容的单号判歧义', () => {
    const result = extractBusinessKeys('biz=JS20261209000077 ref=JY20261209000391');
    expect(result.keys).toHaveLength(2);
    expect(result.orphan_reason).toBe(ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY);
  });

  it('同一个单号重复出现不算歧义', () => {
    const merged = mergeExtractions([
      extractBusinessKeys('biz=JS20261209000042'),
      extractBusinessKeys('biz=JS20261209000042'),
    ]);
    expect(merged.keys).toEqual(['JS20261209000042']);
    expect(merged.orphan_reason).toBeUndefined();
  });

  it('请求流水号不被当成业务单号', () => {
    const result = extractBusinessKeys('serial=REQ20261209001173', {
      excludeValues: ['REQ20261209001173'],
    });
    expect(result.keys).toHaveLength(0);
  });
});

describe('网关日志解析', () => {
  it('时间戳按院内本地时区解读', () => {
    expect(parseGatewayTimestamp('2026-12-09 22:14:07.331')).toBe('2026-12-09T22:14:07.331+08:00');
    expect(parseGatewayTimestamp('不是时间')).toBeNull();
  });

  it('按行探测编码：UTF-8 与 GBK 各归各的', () => {
    const utf8 = decodeLineBytes(Buffer.from('结算清单上传失败', 'utf8'));
    expect(utf8?.encoding).toBe('utf-8');
    const gbkBytes = Buffer.from([0xba, 0xcf, 0xd6, 0xc4, 0xbb, 0xaf]); // 「打印失败」的 GBK 字节
    const gbk = decodeLineBytes(gbkBytes);
    expect(gbk?.encoding).toBe('gbk');
  });

  it('混编文件：UTF-8 行与 GBK 行分别解出，续行并入主记录', () => {
    const parsed = parseGatewayLog(readFileSync(SAMPLE_FILE));
    expect(parsed.stats.utf8_lines).toBeGreaterThan(0);
    expect(parsed.stats.gbk_lines).toBe(1);
    expect(parsed.stats.merged_continuation).toBeGreaterThan(0);
    expect(parsed.stats.skipped_empty).toBeGreaterThan(0);
    expect(parsed.stats.skipped_truncated).toBe(1);
    expect(parsed.stats.skipped_missing_field).toBe(1);
    expect(parsed.stats.skipped_non_error).toBe(1);

    const settle = parsed.records.find((r) => r.line_no === 2);
    expect(settle?.encoding).toBe('utf-8');
    expect(settle?.continuation_lines).toBe(4);
    expect(settle?.snippet).toContain('Caused by: java.sql.SQLException');

    const print = parsed.records.find((r) => r.line_no === 19);
    expect(print?.encoding).toBe('gbk');
    expect(print?.error_code).toBe('PRINT_DEVICE_OFFLINE');
  });

  it('半行截断的末行被跳过，不产出记录', () => {
    const parsed = parseGatewayLog(readFileSync(SAMPLE_FILE));
    expect(parsed.records.some((r) => r.line_no === 24)).toBe(false);
  });

  it('同一份内容换编码后解析结果一致', () => {
    const gbk = parseGatewayLog(readFileSync(join(ENCODING_DIR, 'gateway-gbk.log')));
    const utf8 = parseGatewayLog(readFileSync(join(ENCODING_DIR, 'gateway-utf8.log')));
    expect(gbk.records).toHaveLength(1);
    expect(utf8.records).toHaveLength(1);
    expect(gbk.records[0]?.interface_code).toBe(utf8.records[0]?.interface_code);
    expect(gbk.records[0]?.request_serial).toBe(utf8.records[0]?.request_serial);
    expect(gbk.records[0]?.occurred_at).toBe(utf8.records[0]?.occurred_at);
  });
});

describe('归属路由', () => {
  const parsed = parseGatewayLog(readFileSync(SAMPLE_FILE));

  it('三元组齐备且单号唯一 ⇒ 已定位', () => {
    const routed = routeRecords(parsed.records, { file_label: 'gateway-2026-12-09.log' });
    const settled = routed.filter((r) => r.verdict === 'settled');
    expect(settled.length).toBeGreaterThanOrEqual(1);
    const first = settled[0];
    expect(first?.event.interface_code).toBe('IF_SETTLE_UPLOAD');
    expect(first?.business_key).toBe('JS20261209000042');
    expect(first?.event.evidence_refs[0]?.locator).toBe('gateway-2026-12-09.log:2');
    expect(first?.event.evidence_refs[0]?.snippet).toContain('ORA-12541');
  });

  it('同一请求的重试日志落到同一事件，两条证据行都在', () => {
    const routed = routeRecords(parsed.records, { file_label: 'gateway-2026-12-09.log' });
    const settle = routed.find((r) => r.business_key === 'JS20261209000042');
    expect(settle?.event.evidence_refs).toHaveLength(2);
    expect(settle?.event.evidence_refs.map((e) => e.locator)).toEqual([
      'gateway-2026-12-09.log:2',
      'gateway-2026-12-09.log:8',
    ]);
  });

  it('抽不到单号 ⇒ 孤儿事件，不产出影响面结论', () => {
    const routed = routeRecords(parsed.records, { file_label: 'gateway-2026-12-09.log' });
    const orphan = routed.find((r) => r.event.orphan_reason === ORPHAN_REASONS.NO_BUSINESS_KEY);
    expect(orphan).toBeDefined();
    expect(orphan?.business_key).toBeUndefined();
  });

  it('两个互不相容的单号 ⇒ 歧义，拒判', () => {
    const routed = routeRecords(parsed.records, { file_label: 'gateway-2026-12-09.log' });
    const ambiguous = routed.find((r) => r.verdict === 'ambiguous');
    expect(ambiguous?.event.business_keys).toHaveLength(2);
    expect(ambiguous?.event.orphan_reason).toBe(ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY);
  });

  it('同一请求被两个事件认领到不同单号时，后来者拒判', () => {
    const base = {
      line_no: 1,
      occurred_at: '2026-12-09T22:14:07.331+08:00',
      level: 'ERROR',
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261209001173',
      error_code: 'ORA-12541',
      fields: {},
      snippet: 'biz=JS20261209000042',
      encoding: 'utf-8' as const,
      continuation_lines: 0,
    };
    const later = {
      ...base,
      line_no: 2,
      occurred_at: '2026-12-09T22:20:07.331+08:00',
      error_code: 'ORA-00942',
      snippet: 'biz=JS20261209000077',
    };
    const routed = routeRecords([base, later], { file_label: 'gateway.log' });
    const rejected = routed.find((r) => r.event.orphan_reason === ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT);
    expect(rejected).toBeDefined();
    expect(rejected?.business_key).toBeUndefined();
  });
});

describe('本机台账', () => {
  it('事件与证据行落库后可按事件指纹反查', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ifa-ledger-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'ledger.sqlite');
    const { driver, driverName } = await openLedger(dbPath);
    const ledger = new Ledger(driver, driverName);

    const parsed = parseGatewayLog(readFileSync(SAMPLE_FILE));
    const routed = routeRecords(parsed.records, { file_label: 'gateway-2026-12-09.log' });
    ledger.saveEvents(
      routed.map((r) => r.event),
      '2026-12-09T22:30:00.000Z',
    );

    expect(ledger.countEvents()).toBe(routed.length);
    expect(ledger.countEvidenceRefs()).toBeGreaterThanOrEqual(routed.length);

    const first = routed[0];
    expect(first).toBeDefined();
    const stored = ledger.getEvent(first?.event.event_fp ?? '');
    expect(stored?.event_fp).toBe(first?.event.event_fp);
    expect(stored?.evidence_refs.length).toBe(first?.event.evidence_refs.length);

    // 重复落库必须幂等
    ledger.saveEvents(
      routed.map((r) => r.event),
      '2026-12-09T22:31:00.000Z',
    );
    expect(ledger.countEvents()).toBe(routed.length);
    ledger.close();
  });
});
