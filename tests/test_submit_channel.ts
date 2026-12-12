import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { submitConclusionFromDesktop } from '../src/main/submit.ts';
import { buildImpactDataset } from '../src/ledger/impact-dataset.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import { replayLogDirectory } from '../src/core/attribution/replay.ts';
import {
  classifyLedgerEvents,
  type OrderSnapshotRow,
} from '../src/core/attribution/classify-ledger.ts';
import { InterfaceRegistry } from '../src/core/fingerprint/interface-registry.ts';

/**
 * 桌面端「确认并派单」写回通道（任务 37）。
 *
 * 本文件跑的是**真链路**：
 *
 * ```
 *   渲染层载荷 → 主进程 submitConclusionFromDesktop
 *        ├─ 人工确认闸门（逐条表态 + 确认人 + 状态指纹 + 降级拦截）
 *        ├─ 出站客户端（幂等键 = event_fp，Bearer 头，真实 HTTP 往返）
 *        ├─ 状态机（待复核 → 已确认 → 已派单）
 *        └─ 回填台账（幂等映射 + 迁移留痕）
 * ```
 *
 * 对端是**本机协议替身**（node:http 起的一次性服务）——
 * 院内 ITSM 本轮未实连（没有凭据，也不许直连生产服务），
 * 因此这里验证的是**协议实现与闸门链**，不是院内端点的实际行为。
 *
 * ── 台账从哪儿来（发布前清理时改过）────────────────────────────────────
 *
 * 原来这份夹具是「复制项目里的 `data/attribution.sqlite`」——
 * 那是**本机运行时产物**，发布前清理会删掉它，
 * 于是干净 clone 下来 `npm test` 直接挂 6 条。
 *
 * 现在改成：**自己造一份**。
 *
 * ```
 *   tests/samples/gateway/*.log        （仓库里的真实形态日志夹具）
 *        │  replayLogDirectory —— 与 npm run slice 同一条主路径
 *        ▼
 *   临时台账（事件 + 证据行 + 归属边）
 *        │  classifyLedgerEvents —— 与 npm run classify 同一个判定函数
 *        ▼
 *   临时台账（+ 影响面判定 / 依据 / 责任岗位）
 *        │  每个用例复制一份当试验田
 *        ▼
 *   派单写库（幂等映射 + 状态机留痕）
 * ```
 *
 * 这样测试**不依赖任何本机状态**：干净 clone ⇒ `npm ci` ⇒ `npm test` 全绿。
 * 判定口径也没另写一份 —— 走的就是产品主路径那两个函数。
 */

const EVENT_FP = '0b8d322e0fa8fe17';
const BUSINESS_KEY = 'JS20261209000042';
const PROJECT_ROOT = process.cwd();
/** 造台账用的真实形态日志夹具（仓库内，跟 npm run slice 用的是同一份）。 */
const SAMPLE_LOG_DIR = join(PROJECT_ROOT, 'tests/samples/gateway');
/** HIS 侧单据状态快照夹具（跟 npm run classify 用的是同一份）。 */
const ORDERS_SNAPSHOT = join(PROJECT_ROOT, 'tests/samples/his-view/orders-snapshot.json');

/** 造好的基础台账（各用例从这里复制）。 */
let baseLedger = '';

/** 替身收到的出站请求（一次一条）。 */
interface CapturedRequest {
  path: string;
  method: string;
  authorization: string;
  body: Record<string, unknown>;
}

const captured: CapturedRequest[] = [];
let server: Server;
let baseUrl = '';
let ticketCounter = 0;
const tempDirs: string[] = [];

beforeAll(async () => {
  // 先造基础台账（真实形态日志 → 归因 → 影响面判定）。
  baseLedger = await buildBaseLedger();

  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = { parse_error: true, raw };
      }
      captured.push({
        path: req.url ?? '',
        method: req.method ?? '',
        authorization: req.headers.authorization ?? '',
        body,
      });
      ticketCounter += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          receipt_code: 'OK',
          data: { ticket_id: `ITSM-2026-000${ticketCounter}` },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('替身端口没起来');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * 造一份基础台账：真实形态日志 → 归因 → 影响面判定。
 *
 * 走的是产品主路径那两个函数（`replayLogDirectory` / `classifyLedgerEvents`），
 * 不另写一份判定，也**不依赖本机任何运行时产物**。
 *
 * @returns 基础台账路径
 */
async function buildBaseLedger(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cf-submit-base-'));
  tempDirs.push(dir);
  const dbFile = join(dir, 'base.sqlite');

  await replayLogDirectory({
    logDir: SAMPLE_LOG_DIR,
    outFile: join(dir, 'attribution.jsonl'),
    reportFile: join(dir, 'disambiguation-report.md'),
    dbFile,
    projectRoot: PROJECT_ROOT,
  });

  const orders = new Map<string, OrderSnapshotRow>();
  const raw = JSON.parse(readFileSync(ORDERS_SNAPSHOT, 'utf8')) as Record<string, OrderSnapshotRow>;
  for (const [business_key, value] of Object.entries(raw)) orders.set(business_key, value ?? {});

  const registry = await InterfaceRegistry.load();
  const opened = await openLedger(dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);
  const classified = await classifyLedgerEvents({ ledger, orders, registry, limit: 200 });
  ledger.close();

  // 这条事件必须判成「可写回」的结论，否则后面的派单用例测不到闸门链。
  const target = classified.items.find((item) => item.event_fp === EVENT_FP);
  if (!target) throw new Error(`夹具台账里没有事件 ${EVENT_FP}`);
  if (target.verdict === 'orphan' || target.verdict === 'reject') {
    throw new Error(`事件 ${EVENT_FP} 判成了 ${String(target.verdict)}，派单用例跑不了`);
  }
  return dbFile;
}

/** 复制一份基础台账当试验田（派单会写库，各用例互不干扰）。 */
async function freshLedger(): Promise<string> {
  if (baseLedger === '') throw new Error('基础台账还没造好');
  const dir = mkdtempSync(join(tmpdir(), 'cf-submit-'));
  tempDirs.push(dir);
  const target = join(dir, 'attribution.sqlite');
  copyFileSync(baseLedger, target);

  // 基础台账里可能留着历史派单记录（幂等映射）——
  // 留着的话第一次提交就会命中幂等，测的就不是「首次派单」了。
  // 这里清掉**副本里**这条事件的派单与状态痕迹，让每次试验都从「待复核」起步。
  const { driver } = await openLedger(target);
  driver.run('DELETE FROM outbound_dispatches WHERE event_fp = ?', [EVENT_FP]);
  driver.run('DELETE FROM workflow_states WHERE event_fp = ?', [EVENT_FP]);
  driver.run('DELETE FROM workflow_transitions WHERE event_fp = ?', [EVENT_FP]);
  driver.run('DELETE FROM pending_outbound WHERE event_fp = ?', [EVENT_FP]);
  driver.close();
  return target;
}

describe('桌面端提交通道 · 派单闭环', () => {
  it('逐条表态 + 确认人齐了 ⇒ 出站一次并回填工单号与派单时刻', async () => {
    const ledgerPath = await freshLedger();
    const before = captured.length;

    const result = await submitConclusionFromDesktop(
      {
        event_fp: EVENT_FP,
        selection: [{ business_key: BUSINESS_KEY, decision: 'checked' }],
        confirmed_by: '值班工程师张三',
      },
      { ledgerPath, baseUrl, token: 'test-token' },
    );

    expect(result.ok).toBe(true);
    expect(result.status).toBe('dispatched');
    const ticketId = result.ticket_id ?? '';
    expect(ticketId).toMatch(/^ITSM-2026-\d{4}$/);
    expect(result.submitted_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(result.state).toBe('dispatched');
    expect(result.allowed).toEqual([BUSINESS_KEY]);

    // 出站报文：真实协议 + 真实字段规范 + 凭据只进 Authorization 头
    expect(captured.length).toBe(before + 1);
    const request = captured[captured.length - 1]!;
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/api/v1/tickets');
    expect(request.authorization).toBe('Bearer test-token');
    expect(request.body.event_fp).toBe(EVENT_FP);
    expect(request.body.interface_code).toBe('IF_SETTLE_UPLOAD');
    expect(request.body.confirmed_by).toBe('值班工程师张三');
    expect(request.body.affected_business_keys).toEqual([BUSINESS_KEY]);
    expect(Array.isArray(request.body.verdicts)).toBe(true);
    expect(JSON.stringify(request.body)).not.toContain('test-token');

    // 台账回填：幂等映射 + 状态机留痕
    const { driver, driverName } = await openLedger(ledgerPath);
    const ledger = new Ledger(driver, driverName);
    const dispatch = ledger.getOutboundDispatch(EVENT_FP);
    expect(dispatch?.ticket_id).toBe(ticketId);
    expect(dispatch?.confirmed_by).toBe('值班工程师张三');
    expect(ledger.getWorkflowState(EVENT_FP)?.state).toBe('dispatched');
    const transitions = ledger.listWorkflowTransitions(EVENT_FP);
    expect(transitions.map((row) => row.to_state)).toEqual(['confirmed', 'dispatched']);
    expect(transitions.every((row) => row.actor === '值班工程师张三')).toBe(true);

    // 台账视图：界面下一次取数就能看到工单号（回填不是只在内存里）
    const dataset = buildImpactDataset(ledger, { now: '2026-12-11T10:00:00.000Z' });
    const row = dataset.rows.find((item) => item.event_fp === EVENT_FP);
    const detail = dataset.details[dataset.rows.indexOf(row!)]!;
    expect(detail!.ticket_id).toBe(ticketId);
    expect(row!.status).toBe('dispatched');
    driver.close();
  });

  it('同一事件再提交一次 ⇒ 幂等命中，不再出站', async () => {
    const ledgerPath = await freshLedger();
    const options = { ledgerPath, baseUrl, token: 'test-token' };
    const request = {
      event_fp: EVENT_FP,
      selection: [{ business_key: BUSINESS_KEY, decision: 'checked' }],
      confirmed_by: '值班工程师张三',
    };

    const first = await submitConclusionFromDesktop(request, options);
    const before = captured.length;
    const second = await submitConclusionFromDesktop(request, options);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.status).toBe('idempotent_hit');
    expect(second.ticket_id).toBe(first.ticket_id);
    expect(second.outbound_calls).toBe(0);
    expect(captured.length).toBe(before);
  });

  it('缺确认人 ⇒ 闸门拒掉，一次出站都不许发生', async () => {
    const ledgerPath = await freshLedger();
    const before = captured.length;
    const result = await submitConclusionFromDesktop(
      {
        event_fp: EVENT_FP,
        selection: [{ business_key: BUSINESS_KEY, decision: 'checked' }],
        confirmed_by: '',
      },
      { ledgerPath, baseUrl, token: 'test-token' },
    );

    expect(result.ok).toBe(false);
    expect(result.code).toBe('MISSING_CONFIRMED_BY');
    expect(result.message).toContain('确认人');
    expect(captured.length).toBe(before);
  });

  it('有条目没表态 ⇒ 闸门拒掉，不出站', async () => {
    const ledgerPath = await freshLedger();
    const before = captured.length;
    const result = await submitConclusionFromDesktop(
      {
        event_fp: EVENT_FP,
        // 只表态一笔，台账里这条事件挂着另一笔 —— 少一条就拒。
        selection: [],
        confirmed_by: '值班工程师张三',
      },
      { ledgerPath, baseUrl, token: 'test-token' },
    );

    expect(result.ok).toBe(false);
    expect(['NOTHING_SELECTED', 'SELECTION_INCOMPLETE']).toContain(result.code);
    expect(captured.length).toBe(before);
  });

  it('台账里没有这个事件 ⇒ 明确拒，不出站', async () => {
    const ledgerPath = await freshLedger();
    const before = captured.length;
    const result = await submitConclusionFromDesktop(
      {
        event_fp: 'not-a-real-event',
        selection: [{ business_key: BUSINESS_KEY, decision: 'checked' }],
        confirmed_by: '值班工程师张三',
      },
      { ledgerPath, baseUrl, token: 'test-token' },
    );

    expect(result.ok).toBe(false);
    expect(result.code).toBe('EVENT_NOT_FOUND');
    expect(captured.length).toBe(before);
  });

  it('出站端点回 401 ⇒ 明确拒（不改凭据就不重投）', async () => {
    const ledgerPath = await freshLedger();
    const unauthorized = createServer((req, res) => {
      req.on('data', () => undefined);
      req.on('end', () => {
        captured.push({ path: req.url ?? '', method: req.method ?? '', authorization: '', body: {} });
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: 'token invalid' }));
      });
    });
    await new Promise<void>((resolve) => {
      unauthorized.listen(0, '127.0.0.1', resolve);
    });
    const address = unauthorized.address();
    if (address === null || typeof address === 'string') throw new Error('替身端口没起来');
    const url = `http://127.0.0.1:${address.port}`;

    try {
      const result = await submitConclusionFromDesktop(
        {
          event_fp: EVENT_FP,
          selection: [{ business_key: BUSINESS_KEY, decision: 'checked' }],
          confirmed_by: '值班工程师张三',
        },
        { ledgerPath, baseUrl: url, token: 'bad-token' },
      );
      expect(result.ok).toBe(false);
      expect(result.error_code).toBe('AUTH_INVALID');
      expect(result.status).toBe('rejected');
    } finally {
      await new Promise<void>((resolve) => {
        unauthorized.close(() => resolve());
      });
    }
  });
});
