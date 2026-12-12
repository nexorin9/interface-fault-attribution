import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  FileDropAdapter,
  GATEWAY_LOG_DIR_ENV,
  readLogFile,
} from '../src/adapters/file-drop/index.ts';
import { TailTracker } from '../src/adapters/file-drop/tail.ts';
import { GatewayLogWatcher, type GatewayLogBatch } from '../src/adapters/file-drop/watcher.ts';
import {
  ADAPTER_ERROR_CODES,
  SourceAdapterError,
  type AdapterWarning,
  type RawRecord,
} from '../src/adapters/types.ts';
import { normalizeRecord } from '../src/adapters/file-drop/normalize.ts';
import { routeRecords } from '../src/core/attribution/router.ts';
import { ORPHAN_REASONS } from '../src/core/types.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DROP_DIR = join(PROJECT_ROOT, 'tests/samples/drop');
const DIRTY_FILE = join(DROP_DIR, 'gateway-dirty-mix.log');
const UNDECODABLE_FILE = join(DROP_DIR, 'undecodable.log');

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 一行合法的网关失败日志。 */
function errorLine(time: string, serial: string, biz: string): string {
  return `${time} [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=${serial} code=ORA-12541 biz=${biz} msg="结算清单上传失败" retry=0`;
}

describe('文件投递适配器 · 探活', () => {
  it('目录可用时报可用并给出文件数', async () => {
    const adapter = new FileDropAdapter({ dir: DROP_DIR });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(true);
    expect(probe.adapter_id).toBe('gateway-log');
    expect(probe.details?.files).toBeGreaterThan(0);
  });

  it('目录不存在时探活失败并指名错误码，不静默当空结果', async () => {
    const adapter = new FileDropAdapter({ dir: join(tmpdir(), 'ifa-no-such-drop-dir') });
    const probe = await adapter.probe();
    expect(probe.ok).toBe(false);
    expect(probe.error_code).toBe(ADAPTER_ERROR_CODES.LOG_DIR_MISSING);
    expect(probe.message).toContain('不存在');
  });

  it('投递目录未配置时明确报错（凭据位缺失即失败）', async () => {
    const previous = process.env[GATEWAY_LOG_DIR_ENV];
    delete process.env[GATEWAY_LOG_DIR_ENV];
    try {
      const adapter = new FileDropAdapter();
      const probe = await adapter.probe();
      expect(probe.ok).toBe(false);
      expect(probe.error_code).toBe(ADAPTER_ERROR_CODES.CONFIG_MISSING);
      expect(probe.message).toContain(GATEWAY_LOG_DIR_ENV);
    } finally {
      if (previous !== undefined) process.env[GATEWAY_LOG_DIR_ENV] = previous;
    }
  });

  it('加载时目录不存在要抛错，而不是返回空数组', async () => {
    const adapter = new FileDropAdapter({ dir: join(tmpdir(), 'ifa-no-such-drop-dir') });
    await expect(async () => {
      for await (const _record of adapter.load()) {
        void _record;
      }
    }).rejects.toBeInstanceOf(SourceAdapterError);
  });
});

describe('文件投递适配器 · 脏行与编码', () => {
  it('堆栈续行并入主记录，空行 / 非失败行 / 缺列 / 半行截断各自计数', async () => {
    const warnings: AdapterWarning[] = [];
    const adapter = new FileDropAdapter({ dir: DROP_DIR });
    const records: RawRecord[] = [];
    for await (const record of adapter.load({ on_warn: (w) => warnings.push(w) })) {
      records.push(record);
    }

    // 4 条失败记录：正常结算 / 无主检验 / GBK 打印 / 正常结算（改单）
    expect(records).toHaveLength(4);

    const settle = records.find((r) => r.line_no === 1);
    expect(settle?.interface_code).toBe('IF_SETTLE_UPLOAD');
    expect(settle?.snippet).toContain('com.his.esb.core.Gateway.dispatch');

    // GBK 行按自己的编码解码
    const print = records.find((r) => r.line_no === 11);
    expect(print?.encoding).toBe('gbk');
    expect(print?.error_code).toBe('PRINT_DEVICE_OFFLINE');

    // 末行半行截断不产出记录
    expect(records.some((r) => r.line_no === 15)).toBe(false);

    const dirty = warnings.find((w) => w.code === 'DIRTY_LINES');
    expect(dirty).toBeDefined();
    expect(dirty?.message).toContain('半行截断');
    expect(dirty?.message).toContain('缺关键字段');
  });

  it('整份文件解不开时按编码探测失败告警，其余文件照常产出（warn-and-continue）', async () => {
    const dir = makeTempDir('ifa-drop-');
    writeFileSync(join(dir, 'bad.log'), new Uint8Array([0x81, 0x20, 0x0a]));
    writeFileSync(join(dir, 'good.log'), `${errorLine('2026-12-09 23:10:00.000', 'REQ20261209301001', 'JS20261209000042')}\n`);

    const warnings: AdapterWarning[] = [];
    const adapter = new FileDropAdapter({ dir });
    const records: RawRecord[] = [];
    for await (const record of adapter.load({ on_warn: (w) => warnings.push(w) })) {
      records.push(record);
    }

    const probeFailure = warnings.find((w) => w.code === ADAPTER_ERROR_CODES.ENCODING_PROBE_FAILED);
    expect(probeFailure).toBeDefined();
    expect(probeFailure?.file).toBe('bad.log');
    // 好文件照样产出记录：一条坏的不拖垮整批
    expect(records).toHaveLength(1);
    expect(records[0]?.file_label).toBe('good.log');
  });
});

describe('文件投递适配器 · 增量读取', () => {
  it('同名文件多次追加只处理新增段，行号与原文件连续', () => {
    const dir = makeTempDir('ifa-tail-');
    const path = join(dir, 'gw.log');
    writeFileSync(
      path,
      `${errorLine('2026-12-09 23:20:00.000', 'REQ20261209302001', 'JS20261209000042')}\n` +
        `${errorLine('2026-12-09 23:20:05.000', 'REQ20261209302002', 'JS20261209000043')}\n`,
    );

    const tail = new TailTracker();
    const first = readLogFile(path, { tail });
    expect(first.records).toHaveLength(2);
    expect(first.records.map((r) => r.line_no)).toEqual([1, 2]);
    expect(first.reset).toBe(true);

    // 追加两行 ⇒ 只处理新增的两行
    appendFileSync(
      path,
      `${errorLine('2026-12-09 23:20:10.000', 'REQ20261209302003', 'JS20261209000044')}\n` +
        `${errorLine('2026-12-09 23:20:15.000', 'REQ20261209302004', 'JS20261209000045')}\n`,
    );
    const second = readLogFile(path, { tail });
    expect(second.records).toHaveLength(2);
    expect(second.records.map((r) => r.line_no)).toEqual([3, 4]);
    expect(second.new_lines).toBe(2);

    // 再读一次 ⇒ 没有新增，不产出记录
    const third = readLogFile(path, { tail });
    expect(third.records).toHaveLength(0);
    expect(third.new_lines).toBe(0);
  });

  it('写到一半的半行挂在原地，等写完才处理，绝不据此产出归属', () => {
    const dir = makeTempDir('ifa-tail-half-');
    const path = join(dir, 'gw.log');
    writeFileSync(path, `${errorLine('2026-12-09 23:25:00.000', 'REQ20261209302501', 'JS20261209000042')}\n`);

    const tail = new TailTracker();
    const first = readLogFile(path, { tail });
    expect(first.records).toHaveLength(1);

    // 写了一半（没有行尾换行）
    appendFileSync(path, '2026-12-09 23:25:05.000 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_U');
    const half = readLogFile(path, { tail });
    expect(half.records).toHaveLength(0);
    expect(half.new_lines).toBe(0);
    expect(half.pending_bytes).toBeGreaterThan(0);

    // 写完了 ⇒ 这一行才被处理，行号接得上
    appendFileSync(
      path,
      `PLOAD serial=REQ20261209302502 code=ORA-12541 biz=JS20261209000046 msg="上传失败" retry=0\n`,
    );
    const done = readLogFile(path, { tail });
    expect(done.records).toHaveLength(1);
    expect(done.records[0]?.line_no).toBe(2);
    expect(done.records[0]?.request_serial).toBe('REQ20261209302502');
    expect(done.pending_bytes).toBe(0);
  });

  it('文件被截断（轮转）时从头重读，不把两个文件的内容串成一条', () => {
    const dir = makeTempDir('ifa-tail-rot-');
    const path = join(dir, 'gw.log');
    writeFileSync(path, `${errorLine('2026-12-09 23:30:00.000', 'REQ20261209303001', 'JS20261209000042')}\n`);

    const tail = new TailTracker();
    expect(readLogFile(path, { tail }).records).toHaveLength(1);

    // 轮转：文件被截短重写
    writeFileSync(path, `${errorLine('2026-12-09 23:31:00.000', 'REQ20261209303002', 'JS20261209000043')}\n`);
    const rotated = readLogFile(path, { tail });
    expect(rotated.reset).toBe(true);
    expect(rotated.records).toHaveLength(1);
    expect(rotated.records[0]?.request_serial).toBe('REQ20261209303002');
    expect(rotated.records[0]?.line_no).toBe(1);
  });
});

describe('文件投递适配器 · 归一到统一结构', () => {
  it('原始记录归一后字段与 spec.md §2.2 一致，定位串指回原始行号', async () => {
    const adapter = new FileDropAdapter({ dir: DROP_DIR });
    const records: RawRecord[] = [];
    for await (const record of adapter.load()) {
      records.push(record);
    }

    const settle = records.find((r) => r.line_no === 1);
    expect(settle).toBeDefined();
    const normalized = normalizeRecord(settle!);

    expect(normalized.event.event_fp).toMatch(/^[0-9a-f]{16}$/);
    expect(normalized.event.interface_code).toBe('IF_SETTLE_UPLOAD');
    expect(normalized.event.request_serial).toBe('REQ20261209230011');
    expect(normalized.event.error_code).toBe('ORA-12541');
    expect(normalized.event.occurred_at).toBe('2026-12-09T23:02:11.004+08:00');
    expect(normalized.event.business_keys).toEqual(['JS20261209000042']);
    expect(normalized.event.evidence_refs[0]?.locator).toBe('gateway-dirty-mix.log:1');
    expect(normalized.event.evidence_refs[0]?.source).toBe('gateway-log');
    expect(normalized.event.orphan_reason).toBeUndefined();
  });

  it('抽不到业务单号 ⇒ 归一后标孤儿原因码', async () => {
    const adapter = new FileDropAdapter({ dir: DROP_DIR });
    const records: RawRecord[] = [];
    for await (const record of adapter.load()) {
      records.push(record);
    }
    const orphan = records.find((r) => r.line_no === 6);
    expect(orphan).toBeDefined();
    const normalized = normalizeRecord(orphan!);
    expect(normalized.event.business_keys).toHaveLength(0);
    expect(normalized.event.orphan_reason).toBe(ORPHAN_REASONS.NO_BUSINESS_KEY);
  });

  it('取数层与归属层口径一致：同一批记录归一出的单号与路由判出的单号相同', async () => {
    const adapter = new FileDropAdapter({ dir: DROP_DIR });
    const records: RawRecord[] = [];
    for await (const record of adapter.load()) {
      records.push(record);
    }

    const normalizedKeys = records.map((record) => normalizeRecord(record).event.business_keys);
    const routed = routeRecords(
      records.map((record) => ({
        line_no: record.line_no,
        occurred_at: record.occurred_at,
        level: record.level,
        interface_code: record.interface_code,
        request_serial: record.request_serial,
        error_code: record.error_code,
        fields: record.fields,
        snippet: record.snippet,
        encoding: record.encoding,
        continuation_lines: 0,
        source: record.source,
        file_label: record.file_label,
      })),
      { file_label: 'gateway-dirty-mix.log' },
    );

    const settled = routed.filter((item) => item.verdict === 'settled');
    expect(settled.length).toBeGreaterThan(0);
    for (const item of settled) {
      expect(normalizedKeys.some((keys) => keys.includes(item.business_key ?? ''))).toBe(true);
    }
    // 路由判出的孤儿，取数层同样抽不出单号
    const orphans = routed.filter((item) => item.verdict === 'orphan');
    for (const item of orphans) {
      const lineNo = Number(item.event.evidence_refs[0]?.locator.split(':')[1]);
      const source = records.find((record) => record.line_no === lineNo);
      expect(source).toBeDefined();
      expect(normalizeRecord(source!).event.business_keys).toHaveLength(0);
    }
  });
});

describe('投递目录 watcher · 事件驱动', () => {
  it('新文件与追加写入各排一条工作，没有新增内容不排', async () => {
    const dir = makeTempDir('ifa-watch-');
    const batches: GatewayLogBatch[] = [];
    const watcher = new GatewayLogWatcher({
      dir,
      on_batch: (batch) => {
        batches.push(batch);
      },
    });

    writeFileSync(
      join(dir, 'gw.log'),
      `${errorLine('2026-12-09 23:40:00.000', 'REQ20261209304001', 'JS20261209000042')}\n`,
    );
    const first = await watcher.scanOnce();
    expect(first).toHaveLength(1);
    expect(first[0]?.records).toHaveLength(1);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.file).toBe('gw.log');

    // 追加 ⇒ 再排一条工作
    appendFileSync(
      join(dir, 'gw.log'),
      `${errorLine('2026-12-09 23:40:05.000', 'REQ20261209304002', 'JS20261209000043')}\n`,
    );
    const second = await watcher.scanOnce();
    expect(second).toHaveLength(1);
    expect(second[0]?.records).toHaveLength(1);
    expect(second[0]?.records[0]?.line_no).toBe(2);
    expect(batches).toHaveLength(2);

    // 没有新增 ⇒ 不排工作（空转的工作不算工作）
    const third = await watcher.scanOnce();
    expect(third).toHaveLength(0);
    expect(batches).toHaveLength(2);
    expect(watcher.getStats().batches).toBe(2);
  });

  it('监听目录不存在时明确报错，不静默空转', () => {
    expect(() => new GatewayLogWatcher({ dir: join(tmpdir(), 'ifa-no-such-watch-dir'), on_batch: () => {} })).toThrow(
      /不存在|ENOENT/,
    );
  });

  it('投递目录未配置时明确报错并指名环境变量', () => {
    const previous = process.env[GATEWAY_LOG_DIR_ENV];
    delete process.env[GATEWAY_LOG_DIR_ENV];
    try {
      expect(() => new GatewayLogWatcher({ on_batch: () => {} })).toThrow(new RegExp(GATEWAY_LOG_DIR_ENV));
    } finally {
      if (previous !== undefined) process.env[GATEWAY_LOG_DIR_ENV] = previous;
    }
  });
});

describe('投递目录 watcher · 真实文件事件', () => {
  it('目录里出现新文件时自动排一条工作（不等人工开窗）', async () => {
    const dir = makeTempDir('ifa-watch-live-');
    const batches: GatewayLogBatch[] = [];
    const watcher = new GatewayLogWatcher({
      dir,
      on_batch: (batch) => {
        batches.push(batch);
      },
    });

    await watcher.start();
    try {
      writeFileSync(
        join(dir, 'gw.log'),
        `${errorLine('2026-12-09 23:45:00.000', 'REQ20261209304501', 'JS20261209000042')}\n`,
      );

      const deadline = Date.now() + 8000;
      while (batches.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(batches.length).toBeGreaterThan(0);
      expect(batches[0]?.file).toBe('gw.log');
      expect(batches[0]?.records.length).toBeGreaterThan(0);
    } finally {
      await watcher.stop();
    }
  });
});

afterEach(() => {
  // 每个用例都从「没配投递目录」的状态开始，避免相互影响。
  delete process.env[GATEWAY_LOG_DIR_ENV];
});
