import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_INTERFACES,
  ERROR_CODE_SEMANTIC_MAP,
  InterfaceRegistry,
  NORMALIZE_RULES,
  UNKNOWN_INTERFACE_REASON,
  computeEventFp,
  describeErrorCodeNormalization,
  explainEventFp,
  fingerprintEvent,
  isSemanticCode,
  normalizeErrorCode,
  normalizeInterfaceCode,
  timeBucketOf,
} from '../src/core/fingerprint.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const REGISTRY_FILE = fileURLToPath(new URL('../config/interface-registry.json', import.meta.url));

const base = {
  interface_code: 'IF_SETTLE_UPLOAD',
  request_serial: 'REQ20261209000002',
  error_code: 'ORA-12541',
  occurred_at: '2026-12-09T08:02:13.442+08:00',
};

describe('事件指纹 event_fp（归属索引引擎①）', () => {
  it('同参两次计算必须相等', () => {
    expect(computeEventFp(base)).toBe(computeEventFp({ ...base }));
    expect(computeEventFp(base)).toHaveLength(16);
  });

  it('任一材料不同 ⇒ 指纹不同', () => {
    const fp = computeEventFp(base);
    expect(computeEventFp({ ...base, interface_code: 'IF_INSURANCE_UPLOAD' })).not.toBe(fp);
    expect(computeEventFp({ ...base, request_serial: 'REQ20261209000003' })).not.toBe(fp);
    expect(computeEventFp({ ...base, error_code: 'ORA-00942' })).not.toBe(fp);
  });

  it('同一请求跨两个时间窗桶 ⇒ 两个不同 event_fp', () => {
    const inBucket = computeEventFp(base);
    const acrossBucket = computeEventFp({ ...base, occurred_at: '2026-12-09T08:03:13.442+08:00' });
    expect(acrossBucket).not.toBe(inBucket);
    expect(timeBucketOf(base.occurred_at)).not.toBe(timeBucketOf('2026-12-09T08:03:13.442+08:00'));
  });

  it('仅错误码大小写不同 ⇒ 同一 event_fp', () => {
    expect(computeEventFp({ ...base, error_code: 'ora-12541' })).toBe(computeEventFp(base));
  });

  it('错误码带厂商前缀或尾部说明 ⇒ 同一 event_fp', () => {
    expect(computeEventFp({ ...base, error_code: 'HIS:ORA-12541' })).toBe(computeEventFp(base));
    expect(computeEventFp({ ...base, error_code: 'ORA-12541 at line 42' })).toBe(computeEventFp(base));
    expect(computeEventFp({ ...base, error_code: 'ORA-12541: TNS:no listener' })).toBe(computeEventFp(base));
  });

  it('时间戳解析失败时抛错，不悄悄落到某个桶', () => {
    expect(() => computeEventFp({ ...base, occurred_at: 'not-a-timestamp' })).toThrow(/时间戳/);
  });

  it('解释信息可逐段展开：原材料、归一化错误码、时间窗桶', () => {
    const explanation = explainEventFp(base);
    expect(explanation.material).toBe('IF_SETTLE_UPLOAD|REQ20261209000002|DB-UNREACHABLE|' + String(explanation.time_bucket));
    expect(explanation.normalized_error_code).toBe('DB-UNREACHABLE');
    expect(explanation.raw_error_code).toBe('ORA-12541');
    expect(explanation.bucket_seconds).toBe(60);
    expect(explanation.event_fp).toBe(computeEventFp(base));
  });
});

describe('错误码归一化', () => {
  it('规则表编号齐全且可被单测引用', () => {
    const ids = NORMALIZE_RULES.map((rule) => rule.id);
    expect(ids).toEqual(['N1', 'N2', 'N3', 'N4', 'N5', 'N6']);
    for (const rule of NORMALIZE_RULES) {
      expect(rule.describe.length).toBeGreaterThan(0);
    }
  });

  it('厂商前缀 / 尾部说明 / 分段都归到同一语义码', () => {
    expect(normalizeErrorCode('HIS:ORA-12541')).toBe('DB-UNREACHABLE');
    expect(normalizeErrorCode('ORA-12541 at line 42')).toBe('DB-UNREACHABLE');
    expect(normalizeErrorCode('ORA-12541: TNS:no listener')).toBe('DB-UNREACHABLE');
    expect(normalizeErrorCode('  ora-12541  ')).toBe('DB-UNREACHABLE');
  });

  it('数据库族语义不同，不折叠成一类', () => {
    expect(normalizeErrorCode('ORA-12541')).toBe('DB-UNREACHABLE');
    expect(normalizeErrorCode('ORA-00942')).toBe('DB-OBJECT-MISSING');
    expect(normalizeErrorCode('ORA-12541')).not.toBe(normalizeErrorCode('ORA-00942'));
  });

  it('HTTP 状态折叠成族；4 位以上业务码不折叠', () => {
    expect(normalizeErrorCode('HTTP-502')).toBe('HTTP-SERVER-ERROR');
    expect(normalizeErrorCode('HTTP_502')).toBe('HTTP-SERVER-ERROR');
    expect(normalizeErrorCode('502')).toBe('HTTP-SERVER-ERROR');
    expect(normalizeErrorCode('404')).toBe('HTTP-CLIENT-ERROR');
    expect(normalizeErrorCode('1001')).toBe('1001');
  });

  it('归一是幂等的：归一后再归一，结果不变', () => {
    for (const raw of ['HIS:ORA-12541', 'http-502', '404', '1001', 'TIMEOUT', 'E-9A17', '']) {
      const once = normalizeErrorCode(raw);
      expect(normalizeErrorCode(once)).toBe(once);
    }
  });

  it('命中规则可被记录下来，供界面解释归一过程', () => {
    const described = describeErrorCodeNormalization('HIS:ora-12541 at line 42');
    expect(described.normalized).toBe('DB-UNREACHABLE');
    expect(described.applied_rules).toContain('N2');
    expect(described.applied_rules).toContain('N3');
    expect(described.applied_rules).toContain('N4');
    expect(described.applied_rules).toContain('N6');
  });

  it('空错误码归一为空串，不抛错', () => {
    expect(normalizeErrorCode(undefined)).toBe('');
    expect(normalizeErrorCode(null)).toBe('');
    expect(normalizeErrorCode('   ')).toBe('');
  });

  it('语义码可被识别，供界面打「已归一」徽标', () => {
    expect(isSemanticCode('DB-UNREACHABLE')).toBe(true);
    expect(isSemanticCode('ORA-12541')).toBe(false);
    expect(Object.values(ERROR_CODE_SEMANTIC_MAP)).toContain('DEVICE-NOT-READY');
  });
});

describe('接口编码白名单与接口目录', () => {
  it('内置集覆盖主干接口', () => {
    const builtin = InterfaceRegistry.builtin();
    expect(builtin.has('IF_SETTLE_UPLOAD')).toBe(true);
    expect(builtin.has('IF_LIS_RESULT_CALLBACK')).toBe(true);
    expect(builtin.has('IF_MIS_PRINT')).toBe(true);
    expect(builtin.size).toBeGreaterThanOrEqual(BUILTIN_INTERFACES.length);
  });

  it('已登记接口查得到业务名与责任岗位', () => {
    const lookup = InterfaceRegistry.builtin().lookup('IF_SETTLE_UPLOAD');
    expect(lookup.known).toBe(true);
    if (!lookup.known) throw new Error('unreachable');
    expect(lookup.entry.name).toBe('医保结算清单上传');
    expect(lookup.entry.system).toBe('医保结算平台');
    expect(lookup.entry.owner).toBe('信息科接口集成岗');
  });

  it('未知接口编码被明确标记 unknown_interface，不静默丢弃', () => {
    const lookup = InterfaceRegistry.builtin().lookup('IF_EXTERNAL_VENDOR_941');
    expect(lookup.known).toBe(false);
    if (lookup.known) throw new Error('unreachable');
    expect(lookup.unknown_reason).toBe(UNKNOWN_INTERFACE_REASON);
    expect(lookup.unknown_reason).toBe('unknown_interface');
    expect(lookup.hint).toContain('未登记');
    expect(lookup.hint).toContain('已保留');
  });

  it('空接口编码也标记为 unknown，而不是当成已登记', () => {
    const lookup = InterfaceRegistry.builtin().lookup('');
    expect(lookup.known).toBe(false);
    if (lookup.known) throw new Error('unreachable');
    expect(lookup.unknown_reason).toBe('unknown_interface');
  });

  it('接口编码查表前归一：大小写混写与空白不影响判定', () => {
    expect(normalizeInterfaceCode('if_settle_upload')).toBe('IF_SETTLE_UPLOAD');
    expect(normalizeInterfaceCode('  IF_SETTLE_Upload ')).toBe('IF_SETTLE_UPLOAD');
    const lookup = InterfaceRegistry.builtin().lookup('IF_SETTLE_Upload');
    expect(lookup.known).toBe(true);
  });

  it('未登记接口的事件照样拿到 event_fp（不丢事件 = 不漏报）', () => {
    const registry = InterfaceRegistry.builtin();
    const result = fingerprintEvent({ ...base, interface_code: 'IF_EXTERNAL_VENDOR_941' }, { registry });
    expect(result.event_fp).toHaveLength(16);
    expect(result.event_fp).toBe(
      computeEventFp({ ...base, interface_code: 'IF_EXTERNAL_VENDOR_941' }),
    );
    expect(result.interface_known).toBe(false);
    expect(result.interface_unknown_reason).toBe('unknown_interface');
  });

  it('已登记接口的事件不带未知标记', () => {
    const registry = InterfaceRegistry.builtin();
    const result = fingerprintEvent(base, { registry });
    expect(result.interface_known).toBe(true);
    expect(result.interface_unknown_reason).toBeUndefined();
    expect(result.event_fp).toBe(computeEventFp(base));
  });

  it('目录文件能加载，且与内置集合并后覆盖主干接口', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    expect(registry.loadInfo.source).toBe('builtin+file');
    expect(registry.loadInfo.path).toBe(REGISTRY_FILE);
    expect(registry.loadInfo.load_error).toBeUndefined();
    expect(registry.has('IF_SETTLE_UPLOAD')).toBe(true);
    expect(registry.has('IF_DISCHARGE_SUMMARY')).toBe(true);
    expect(registry.lookup('IF_EXTERNAL_VENDOR_941').known).toBe(false);
    expect(registry.size).toBeGreaterThanOrEqual(BUILTIN_INTERFACES.length);
  });

  it('目录文件读不到时回落内置集并记下原因，不让主路径瘫掉', async () => {
    const registry = await InterfaceRegistry.load({ path: `${PROJECT_ROOT}config/__not_exist__.json` });
    expect(registry.source).toBe('builtin');
    expect(registry.loadInfo.source).toBe('builtin');
    expect(registry.loadInfo.load_error).toBeTruthy();
    expect(registry.has('IF_SETTLE_UPLOAD')).toBe(true);
  });

  it('目录文件结构不对时也不崩，回落内置集', async () => {
    const registry = await InterfaceRegistry.load({ path: `${PROJECT_ROOT}package.json` });
    expect(registry.loadInfo.source).toBe('builtin');
    expect(registry.has('IF_SETTLE_UPLOAD')).toBe(true);
  });
});
