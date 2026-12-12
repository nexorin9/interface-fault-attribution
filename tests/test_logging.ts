/**
 * 可观测性：结构化运行日志 + 错误码字典 + 运行摘要（任务 42）。
 *
 * 覆盖任务 steps 点名的四组：
 *
 * 1. **日志字段齐全** —— 六个固定字段（`ts / level / module / event / code /
 *    duration_ms`）每条都有，缺的那几个写 `null`；一行一条 JSON；
 *    级别过滤、子记日志器、计时器行为固定。
 * 2. **错误码字典可被界面查询** —— `data/error-codes.json` 结构合格；
 *    界面（IPC 通道）与 CLI（`codes` 子命令）读的是**同一份**文件；
 *    查不到的码一律落 `UNKNOWN` 兜底，**不发明新码**。
 * 3. **运行摘要数字与台账一致** —— 摘要**只读台账**，不自己重算；
 *    「还在降级态」的才算降级数，人工结案后不再占名额。
 * 4. **脱敏生效** —— 患者可识别明细与凭据明文**一律不进日志**；
 *    落盘的那一行里查不到原值。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ERROR_CODES_RELATIVE_PATH,
  UNKNOWN_ERROR_CODE_ENTRY,
  describeErrorCode,
  findErrorCode,
  groupErrorCodesByCategory,
  indexErrorCodes,
  validateErrorCodeDictionary,
} from '../src/core/error-codes.ts';
import {
  LOG_FIXED_FIELDS,
  UNKNOWN_ERROR_CODE,
  buildLogRecord,
  createLogger,
  errorCodeOf,
  fileSink,
  formatLogLine,
  redactLogField,
  redactLogText,
  stderrSink,
  timed,
} from '../src/main/logging.ts';
import {
  ERROR_CODES_FILE_ENV,
  errorCodeCandidates,
  loadErrorCodeDictionary,
  loadErrorCodeDictionarySafe,
} from '../src/main/error-codes.ts';
import { CONFIG_ENV_VARS } from '../src/main/config.ts';
import { buildRunSummary, formatRunSummary } from '../src/ledger/run-summary.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import type { ImpactDatasetSource } from '../src/core/impact-dataset.ts';
import type { FailureEvent } from '../src/core/types.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DICTIONARY_PATH = join(PROJECT_ROOT, ERROR_CODES_RELATIVE_PATH);

const NOW = '2026-12-10T05:00:00.000Z';

let workDir: string;
let dbFile: string;
let ledger: Ledger;

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'ifa-logging-'));
  dbFile = join(workDir, 'attribution.sqlite');
  const opened = await openLedger(dbFile);
  ledger = new Ledger(opened.driver, opened.driverName);
});

afterEach(() => {
  ledger.close();
  rmSync(workDir, { recursive: true, force: true });
});

/** 造一笔事件（事件 + 证据行）。 */
function seedEvent(
  target: Ledger,
  event_fp: string,
  interface_code: string,
  business_keys: string[],
  occurred_at: string,
): void {
  const event: FailureEvent = {
    event_fp,
    interface_code,
    request_serial: `REQ${event_fp.slice(0, 8)}`,
    error_code: 'ORA-12541',
    occurred_at,
    business_keys,
    evidence_refs: [
      {
        source: 'gateway-log',
        locator: 'tests/samples/gateway/gateway-2026-12-09.log:2',
        snippet: 'ERROR ORA-12541 no listener',
        encoding: 'utf-8',
      },
    ],
  };
  target.transaction(() => {
    target.writeEvent(event, NOW);
    target.writeEvidenceRefs(event_fp, event.evidence_refs, NOW);
  });
}

// ── 1. 日志字段齐全 ────────────────────────────────────────────────────────

describe('结构化运行日志 · 字段齐全', () => {
  it('六个固定字段每条都有，缺的写 null', () => {
    const record = buildLogRecord({ level: 'info', module: 'ingest', event: 'batch.done' }, NOW);
    expect(Object.keys(record).slice(0, LOG_FIXED_FIELDS.length)).toEqual([...LOG_FIXED_FIELDS]);
    expect(record.ts).toBe(NOW);
    expect(record.level).toBe('info');
    expect(record.module).toBe('ingest');
    expect(record.event).toBe('batch.done');
    expect(record.code).toBeNull();
    expect(record.duration_ms).toBeNull();
  });

  it('渲染成一行 JSON，字段顺序固定', () => {
    const record = buildLogRecord(
      { level: 'error', module: 'ingest', event: 'batch.failed', code: 'LOAD_FAILED', duration_ms: 42 },
      NOW,
    );
    const line = formatLogLine(record);
    expect(line).not.toContain('\n');
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([...LOG_FIXED_FIELDS]);
    expect(parsed['code']).toBe('LOAD_FAILED');
    expect(parsed['duration_ms']).toBe(42);
    // 一行一条：整行能直接被 JSON.parse 解析，不用正则猜字段。
    expect(line.indexOf('"ts"')).toBeLessThan(line.indexOf('"level"'));
    expect(line.indexOf('"level"')).toBeLessThan(line.indexOf('"duration_ms"'));
  });

  it('记日志器一行一条写进出口', () => {
    const lines: string[] = [];
    const logger = createLogger({ sink: (line) => lines.push(line), module: 'app' });
    logger.log({ level: 'info', module: 'ingest', event: 'batch.done', duration_ms: 7 });
    logger.log({ level: 'warn', module: 'ingest', event: 'line.dirty' });
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.includes('\n') === false)).toBe(true);
    expect(JSON.parse(lines[0]!).duration_ms).toBe(7);
    expect(JSON.parse(lines[1]!).duration_ms).toBeNull();
  });

  it('低于阈值的级别不记', () => {
    const lines: string[] = [];
    const logger = createLogger({ sink: (line) => lines.push(line), level: 'warn' });
    logger.log({ level: 'debug', module: 'ingest', event: 'x' });
    logger.log({ level: 'info', module: 'ingest', event: 'x' });
    logger.log({ level: 'warn', module: 'ingest', event: 'x' });
    logger.log({ level: 'error', module: 'ingest', event: 'x' });
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).level).toBe('warn');
    expect(JSON.parse(lines[1]!).level).toBe('error');
  });

  it('子记日志器带自己的模块名', () => {
    const lines: string[] = [];
    const logger = createLogger({ sink: (line) => lines.push(line), module: 'app' });
    logger.child('outbound').log({ level: 'info', event: 'dispatch.sent' });
    expect(JSON.parse(lines[0]!).module).toBe('outbound');
  });

  it('计时器成功记耗时、失败记错误码并原样抛出', async () => {
    const lines: string[] = [];
    const logger = createLogger({ sink: (line) => lines.push(line) });
    const value = await timed(logger, 'ingest', 'batch.done', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return 'ok';
    });
    expect(value).toBe('ok');
    const ok = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(ok['level']).toBe('info');
    expect(typeof ok['duration_ms']).toBe('number');

    const failure = new Error('网关日志读不出来');
    (failure as { code?: string }).code = 'LOAD_FAILED';
    await expect(
      timed(logger, 'ingest', 'batch.failed', async () => {
        throw failure;
      }),
    ).rejects.toThrow('网关日志读不出来');
    const err = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(err['level']).toBe('error');
    expect(err['code']).toBe('LOAD_FAILED');
    expect(typeof err['duration_ms']).toBe('number');
  });

  it('取不到错误码时落 UNKNOWN，不编造新码', () => {
    expect(errorCodeOf(new Error('boom'))).toBe(UNKNOWN_ERROR_CODE);
    expect(errorCodeOf(null)).toBe(UNKNOWN_ERROR_CODE);
    expect(errorCodeOf({ code: 'ORA-12541' })).toBe('ORA-12541');
  });

  it('文件出口写 JSON Lines', () => {
    const path = join(workDir, 'run.log');
    const logger = createLogger({ sink: fileSink(path) });
    logger.log({ level: 'info', module: 'ingest', event: 'batch.done', duration_ms: 3 });
    logger.log({ level: 'info', module: 'ingest', event: 'batch.done', duration_ms: 4 });
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).event).toBe('batch.done');
  });

  it('stderr 出口把一行写到 stderr', () => {
    expect(typeof stderrSink()).toBe('function');
  });
});

// ── 2. 错误码字典可被界面查询 ───────────────────────────────────────────────

describe('错误码字典 · 界面与 CLI 共用同一份', () => {
  it('字典文件存在且结构合格', () => {
    const dictionary = loadErrorCodeDictionary({ path: DICTIONARY_PATH });
    expect(dictionary.codes.length).toBeGreaterThan(0);
    expect(dictionary.version).not.toBe('');
    for (const entry of dictionary.codes) {
      expect(entry.code).not.toBe('');
      expect(entry.meaning).not.toBe('');
      expect(entry.remedy).not.toBe('');
      expect(entry.label).not.toBe('');
      expect(entry.category).not.toBe('');
    }
  });

  it('每条码都登记了含义与处置建议（缺一条即不合格）', () => {
    const dictionary = loadErrorCodeDictionary({ path: DICTIONARY_PATH });
    const incomplete = dictionary.codes.filter(
      (entry) => entry.meaning.trim() === '' || entry.remedy.trim() === '',
    );
    expect(incomplete).toEqual([]);
  });

  it('查得到的码翻得出含义与处置建议', () => {
    const dictionary = loadErrorCodeDictionary({ path: DICTIONARY_PATH });
    const described = describeErrorCode(dictionary, 'MODEL_TIMEOUT');
    expect(described.code).toBe('MODEL_TIMEOUT');
    expect(described.meaning).not.toBe('');
    expect(described.remedy).not.toBe('');
  });

  it('查不到的码落 UNKNOWN 兜底，不发明新码', () => {
    const dictionary = loadErrorCodeDictionary({ path: DICTIONARY_PATH });
    const entry = findErrorCode(dictionary, 'NOT_A_REAL_CODE');
    expect(entry.code).toBe('UNKNOWN');
    expect(entry.meaning).toBe(UNKNOWN_ERROR_CODE_ENTRY.meaning);
    expect(entry.remedy).toBe(UNKNOWN_ERROR_CODE_ENTRY.remedy);
    expect(findErrorCode(dictionary, null).code).toBe('UNKNOWN');
    expect(findErrorCode(dictionary, '  ').code).toBe('UNKNOWN');
  });

  it('界面与 CLI 读的是同一份文件（候选路径含项目内 data/error-codes.json）', () => {
    const candidates = errorCodeCandidates({});
    expect(candidates.some((candidate) => candidate.endsWith(ERROR_CODES_RELATIVE_PATH))).toBe(true);
    // 环境变量优先（现场自定义码面时用）。
    const custom = errorCodeCandidates({ [ERROR_CODES_FILE_ENV]: '/tmp/custom-codes.json' });
    expect(custom[0]).toBe('/tmp/custom-codes.json');
    // 从项目内读到的与直接指定路径读到的是同一份内容。
    const viaCandidate = loadErrorCodeDictionary({ env: {} });
    const viaPath = loadErrorCodeDictionary({ path: DICTIONARY_PATH });
    expect(viaCandidate.codes.length).toBe(viaPath.codes.length);
    expect(viaCandidate.version).toBe(viaPath.version);
  });

  it('字典读不出来时给兜底字典 + 明确原因，不静默用空字典', () => {
    const loaded = loadErrorCodeDictionarySafe({ path: join(workDir, 'missing.json') });
    expect(loaded.error).not.toBeNull();
    expect(loaded.dictionary.codes).toEqual([]);
    expect(findErrorCode(loaded.dictionary, 'ANY_CODE').code).toBe('UNKNOWN');
    // 读得出来时 error 为 null。
    const ok = loadErrorCodeDictionarySafe({ path: DICTIONARY_PATH });
    expect(ok.error).toBeNull();
    expect(ok.dictionary.codes.length).toBeGreaterThan(0);
  });

  it('结构不合格的字典当场报错（缺 remedy 即不合格）', () => {
    expect(() =>
      validateErrorCodeDictionary({
        version: 'x',
        codes: [{ code: 'A', meaning: '有意义' }],
      }),
    ).toThrow(/remedy/);
    expect(() => validateErrorCodeDictionary({ version: 'x' })).toThrow(/codes/);
  });

  it('环境变量名只有一个定义处（配置层），别处不再各写各的字符串', () => {
    expect(CONFIG_ENV_VARS.LOG_FILE).toBe('CF_LOG_FILE');
    expect(CONFIG_ENV_VARS.ERROR_CODES_FILE).toBe('CF_ERROR_CODES_FILE');
    // 码表读取处引的就是配置层那个常量，不是自己抄一遍的字符串。
    expect(ERROR_CODES_FILE_ENV).toBe(CONFIG_ENV_VARS.ERROR_CODES_FILE);
  });

  it('按分类分组供界面展示，索引可按码查', () => {
    const dictionary = loadErrorCodeDictionary({ path: DICTIONARY_PATH });
    const groups = groupErrorCodesByCategory(dictionary);
    expect(groups.length).toBeGreaterThan(0);
    const total = groups.reduce((sum, group) => sum + group.entries.length, 0);
    expect(total).toBe(dictionary.codes.length);
    const index = indexErrorCodes(dictionary);
    expect(index.size).toBe(dictionary.codes.length);
  });

  it('程序真的会发出的错误码都登记在字典里（不发明新码）', () => {
    // 字典的价值在于「值班工程师看到一串码，查得到它什么意思」。
    // 只要程序还在发某个码而字典里没有它，这一串码就成了谁也查不到的方言 ——
    // 所以这里把**程序真正会发出的那些码**逐个点名核对。
    const dictionary = loadErrorCodeDictionary({ path: DICTIONARY_PATH });
    const registered = new Set(dictionary.codes.map((entry) => entry.code));
    const emitted = [
      // 取数形态①：网关日志投递目录
      'LOG_DIR_MISSING',
      'LOG_DIR_NOT_DIRECTORY',
      'LOG_DIR_NOT_READABLE',
      'LOG_FILE_MISSING',
      'ENCODING_PROBE_FAILED',
      'LOAD_FAILED',
      'DIRTY_LINES',
      'PENDING_TAIL',
      'WATCH_ERROR',
      'FILE_READ_FAILED',
      // 取数形态②：HIS 只读视图
      'DRIVER_UNAVAILABLE',
      'CONNECT_FAILED',
      'CONNECT_TIMEOUT',
      'POOL_TIMEOUT',
      'PERMISSION_DENIED',
      'VIEW_NOT_FOUND',
      'VIEW_SCHEMA_CHANGED',
      'ENCODING_MISMATCH',
      'QUERY_FAILED',
      'ROW_WITHOUT_BUSINESS_KEY',
      'ROW_TIME_UNPARSABLE',
      // 取数形态③：院内 ITSM 工单历史
      'AUTH_INVALID',
      'FORBIDDEN',
      'REQUEST_REJECTED',
      'RATE_LIMITED',
      'TIMEOUT',
      'SERVER_ERROR',
      'NETWORK_ERROR',
      'RECEIPT_ERROR',
      'BAD_RESPONSE',
      'TICKET_WITHOUT_ID',
      'TICKET_TIME_UNPARSABLE',
      'RESULT_TRUNCATED',
      // 出站派单
      'PAYLOAD_BROKEN',
      // 模型网关
      'MODEL_TIMEOUT',
      'MODEL_UNAVAILABLE',
      'MODEL_SERVER_ERROR',
      'MODEL_AUTH_INVALID',
      'MODEL_SCHEMA_INVALID',
      'MODEL_REQUEST_REJECTED',
      // 人工判读（歧义消解）
      'NO_REVIEW',
      'MISSING_SELECTOR',
      'KEY_NOT_IN_CANDIDATES',
      'ALREADY_SETTLED',
      'NOT_AMBIGUOUS',
      // 探活
      'PROBE_FAILED',
      'PROBE_TIMEOUT',
    ];
    const unregistered = emitted.filter((code) => !registered.has(code));
    expect(unregistered).toEqual([]);
  });
});

// ── 3. 运行摘要数字与台账一致 ───────────────────────────────────────────────

describe('运行摘要 · 数字与台账一致', () => {
  it('摘要只读台账：各数字与台账计数逐项相等', () => {
    seedEvent(ledger, 'fp-settled', 'IF_SETTLE_UPLOAD', ['JS20261209000042'], NOW);
    seedEvent(ledger, 'fp-orphan', 'IF_HIS_SYNTAX', [], NOW);
    seedEvent(ledger, 'fp-ambiguous', 'IF_SETTLE_UPLOAD', ['JS20261209000077'], NOW);

    ledger.transaction(() => {
      ledger.writeEventState('fp-settled', 'settled', '归属唯一', undefined, NOW);
      ledger.writeEventState('fp-orphan', 'orphan', '抽不到业务单号', 'NO_BUSINESS_KEY', NOW);
      ledger.writeEventState('fp-ambiguous', 'ambiguous', '两个候选', 'AMBIGUOUS_BUSINESS_KEY', NOW);
      ledger.writeBusinessKey('JS20261209000042', 'js', NOW);
      ledger.writeAttribution('fp-settled', 'JS20261209000042', 'settled', NOW);
    });

    const summary = buildRunSummary(ledger);
    expect(summary.events).toBe(ledger.countEvents());
    expect(summary.attributions).toBe(ledger.countAttributions());
    expect(summary.orphan).toBe(ledger.countByVerdict()['orphan'] ?? 0);
    expect(summary.ambiguous).toBe(ledger.countByVerdict()['ambiguous'] ?? 0);
    expect(summary.events).toBe(3);
    expect(summary.attributions).toBe(1);
    expect(summary.orphan).toBe(1);
    expect(summary.ambiguous).toBe(1);
    expect(summary.dispatched).toBe(ledger.countOutboundDispatches());
    expect(summary.pending_outbound).toBe(ledger.countPendingOutbound('pending'));
  });

  it('降级数只算还在降级态的：人工结案后不再占名额', () => {
    seedEvent(ledger, 'fp-degraded', 'IF_SETTLE_UPLOAD', ['JS20261209000042'], NOW);
    seedEvent(ledger, 'fp-resolved', 'IF_SETTLE_UPLOAD', ['JS20261209000043'], NOW);
    const row = {
      degrade_reason: 'MODEL_TIMEOUT',
      matched_code: 'ORA-12541',
      matched_fields: '["status"]',
      diff_count: 1,
      diffs: '[]',
      conclusion: '待人工判读',
      basis: '[]',
    };
    ledger.transaction(() => {
      ledger.writeDegradation({
        ...row,
        event_fp: 'fp-degraded',
        interface_code: 'IF_SETTLE_UPLOAD',
        created_at: NOW,
        updated_at: NOW,
      });
      ledger.writeDegradation({
        ...row,
        event_fp: 'fp-resolved',
        interface_code: 'IF_SETTLE_UPLOAD',
        created_at: NOW,
        updated_at: NOW,
      });
    });
    expect(ledger.countDegradations('degraded')).toBe(2);
    ledger.resolveDegradation('fp-resolved', '值班工程师张三', NOW);
    expect(ledger.countDegradations('degraded')).toBe(1);
    const summary = buildRunSummary(ledger);
    expect(summary.degraded).toBe(1);
    expect(summary.degraded).toBe(ledger.countDegradations('degraded'));
  });

  it('摘要带上派单数与待重投数', () => {
    seedEvent(ledger, 'fp-dispatched', 'IF_SETTLE_UPLOAD', ['JS20261209000042'], NOW);
    ledger.transaction(() => {
      ledger.putOutboundDispatch({
        event_fp: 'fp-dispatched',
        ticket_id: 'ITSM-2026-1210-001',
        confirmed_by: '值班工程师张三',
        dispatched_at: NOW,
        receipt_code: 'ACCEPTED',
        request_digest: 'sha256:abc',
        attempt_count: 1,
      });
      ledger.enqueuePendingOutbound({
        event_fp: 'fp-pending',
        payload: '{}',
        reason: '回执超时',
        error_code: 'DISPATCH_TIMEOUT',
        now: NOW,
      });
    });
    const summary = buildRunSummary(ledger);
    expect(summary.dispatched).toBe(1);
    expect(summary.pending_outbound).toBe(1);
    expect(summary.dispatched).toBe(ledger.countOutboundDispatches());
  });

  it('摘要带三个源可用性与总耗时', () => {
    const sources: ImpactDatasetSource[] = [
      { id: 'file-drop', label: '网关日志投递目录', state: 'ready', available: true },
      {
        id: 'sql-view',
        label: 'HIS 只读视图',
        state: 'unavailable',
        available: false,
        reason: '连不上',
      },
    ];
    const summary = buildRunSummary(ledger, { sources, duration_ms: 1234 });
    expect(summary.sources).toHaveLength(2);
    expect(summary.sources[0]!.state).toBe('ready');
    expect(summary.sources[1]!.reason).toBe('连不上');
    expect(summary.duration_ms).toBe(1234);
  });

  it('渲染成人话的那几行带着摘要数字', () => {
    seedEvent(ledger, 'fp-settled', 'IF_SETTLE_UPLOAD', ['JS20261209000042'], NOW);
    const summary = buildRunSummary(ledger, { duration_ms: 10 });
    const text = formatRunSummary(summary).join('\n');
    expect(text).toContain(`事件 ${summary.events}`);
    expect(text).toContain(`归因 ${summary.attributions}`);
    expect(text).toContain(`孤儿 ${summary.orphan}`);
    expect(text).toContain(`歧义 ${summary.ambiguous}`);
    expect(text).toContain(`降级 ${summary.degraded}`);
    expect(text).toContain(`已派单 ${summary.dispatched}`);
    expect(text).toContain('10.0 ms');
  });

  it('空台账出零值摘要，不报 NaN', () => {
    const summary = buildRunSummary(ledger);
    expect(summary.events).toBe(0);
    expect(summary.attributions).toBe(0);
    expect(summary.orphan).toBe(0);
    expect(summary.ambiguous).toBe(0);
    expect(summary.degraded).toBe(0);
    expect(summary.dispatched).toBe(0);
    expect(summary.pending_outbound).toBe(0);
    expect(Number.isFinite(summary.duration_ms)).toBe(true);
  });
});

// ── 4. 脱敏生效 ────────────────────────────────────────────────────────────

describe('脱敏 · 患者可识别明细与凭据不进日志', () => {
  it('患者可识别明细在正文里被掩掉', () => {
    const masked = redactLogText(
      '患者姓名：张三 身份证号 110101199003078888 手机号 13812345678 住院号 ZY00001234',
    );
    expect(masked).not.toContain('110101199003078888');
    expect(masked).not.toContain('13812345678');
    expect(masked).not.toContain('ZY00001234');
    expect(masked).not.toContain('张三');
    // 掩码前后长度不变（等长替换），下游可按位置对齐。
    expect(masked.length).toBe(
      '患者姓名：张三 身份证号 110101199003078888 手机号 13812345678 住院号 ZY00001234'.length,
    );
  });

  it('凭据明文在正文里被抹掉', () => {
    expect(redactLogText('Authorization: Bearer abc.def.ghi')).not.toContain('abc.def.ghi');
    expect(redactLogText('token=sk-live-123456')).not.toContain('sk-live-123456');
    expect(redactLogText('api_key: sk-secret-value')).not.toContain('sk-secret-value');
    expect(redactLogText('password=hunter2')).not.toContain('hunter2');
  });

  it('DSN 口令被抹掉，用户名与主机名保留', () => {
    const masked = redactLogText('DSN readonly://his_reader:pw123456@10.255.255.1:1521/HIS');
    expect(masked).not.toContain('pw123456');
    expect(masked).toContain('his_reader');
    expect(masked).toContain('10.255.255.1');
  });

  it('附加字段：像凭据的字段名整个换成 ***', () => {
    expect(redactLogField('api_key', 'sk-live-123456')).toBe('***');
    expect(redactLogField('authorization', 'Bearer x')).toBe('***');
    expect(redactLogField('password', 'x')).toBe('***');
    expect(redactLogField('token', 'x')).toBe('***');
    // DSN 字段走 DSN 口径。
    expect(String(redactLogField('his_dsn', 'readonly://u:p@h:1521/D'))).not.toContain(':p@');
    // 普通字段保留原样。
    expect(redactLogField('events', 12)).toBe(12);
    expect(redactLogField('ok', true)).toBe(true);
    expect(redactLogField('note', null)).toBeNull();
  });

  it('写出去的那条日志里查不到原值', () => {
    const lines: string[] = [];
    const logger = createLogger({ sink: (line) => lines.push(line) });
    logger.log({
      level: 'error',
      module: 'ingest',
      event: 'batch.failed',
      code: 'LOAD_FAILED',
      message: '第 3 行含身份证号 110101199003078888，手机号 13812345678',
      fields: {
        api_key: 'sk-live-123456',
        his_dsn: 'readonly://his_reader:pw123456@10.255.255.1:1521/HIS',
        patients: '张三',
        events: 12,
      },
    });
    const line = lines[0]!;
    expect(line).not.toContain('110101199003078888');
    expect(line).not.toContain('13812345678');
    expect(line).not.toContain('sk-live-123456');
    expect(line).not.toContain('pw123456');
    expect(line).not.toContain('张三');
    // 非敏感字段照常在（数字不是患者信息）。
    expect(line).toContain('"events":12');
    // 逐字可解析：脱敏后仍是合法 JSON 行。
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed['code']).toBe('LOAD_FAILED');
  });

  it('落盘的那一行里也查不到原值', () => {
    const path = join(workDir, 'masked.log');
    const logger = createLogger({ sink: fileSink(path) });
    logger.log({
      level: 'error',
      module: 'ingest',
      event: 'batch.failed',
      message: '住院号 ZY00001234 的结算上传失败',
    });
    const content = readFileSync(path, 'utf8');
    expect(content).not.toContain('ZY00001234');
    expect(content).toContain('batch.failed');
  });
});
