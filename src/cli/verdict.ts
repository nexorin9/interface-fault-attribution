#!/usr/bin/env node
/**
 * 归因判定内核 v1（核心差异化模块 M2）：跨源拼接 ⇒ 守门 ⇒ 带证据行锚点的结论。
 *
 * 这是**运维排障通道**的一条子命令：把台账里已归属的事件送进判定内核，
 * 拿到「模型看到的证据」与「过了守门的结论」。界面类产品走同一条路径。
 *
 * ```
 *   归因台账 data/attribution.sqlite
 *        │
 *        ├─ 事件 + 归属边 + 事件判定（归属索引引擎①–⑦ 的产出）
 *        ├─ HIS 只读视图快照 --orders（生产路径是 SQL 直连；本命令读文件用于离线重放与演练）
 *        ├─ 院内工单历史快照 --tickets
 *        │
 *   npm run verdict -- --orders tests/samples/his-view/orders-snapshot.json
 *        │
 *        ├─ 跨源拼接（源A 网关日志 / 源B HIS 视图 / 源C 工单历史）
 *        ├─ 守门（R1–R4 硬规则 + 补发三闸）
 *        └─ 结论（每条挂 ≥1 条可回查证据锚点）
 * ```
 *
 * 用法：
 *   node src/cli/verdict.ts [--orders <file.json>] [--tickets <file.json>] [--db <file>]
 *                           [--out <file>] [--event <event_fp>] [--limit <n>] [--dry-run]
 *
 * `--dry-run` **不调模型**：只打印「这次要发给模型的三段证据」，
 * 便于在配凭据之前先核对取证是否齐备。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeEventVersion,
} from '../core/attribution/classify.ts';
import {
  buildVerdictPromptInput,
  VerdictEngine,
  type HisOrderRecord,
  type ItsmTicketRecord,
  type VerdictEngineInput,
} from '../core/attribution/verdict.ts';
import { InterfaceRegistry } from '../core/fingerprint/interface-registry.ts';
import { toAuditRow } from '../core/model/audit.ts';
import { ModelGateway, resolveModelConfig } from '../core/model/gateway.ts';
import { buildVerdictPrompt } from '../core/model/prompts.ts';
import type { RouteVerdict } from '../core/types.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface VerdictOptions {
  ordersFile?: string | undefined;
  ticketsFile?: string | undefined;
  dbFile: string;
  outFile: string;
  eventFp?: string | undefined;
  limit: number;
  dryRun: boolean;
}

function parseArgs(argv: readonly string[]): VerdictOptions {
  const options: VerdictOptions = {
    ordersFile: undefined,
    ticketsFile: undefined,
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    outFile: join(PROJECT_ROOT, 'out/verdicts.json'),
    eventFp: undefined,
    limit: 50,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--orders') options.ordersFile = resolve(next());
    else if (arg === '--tickets') options.ticketsFile = resolve(next());
    else if (arg === '--db') options.dbFile = resolve(next());
    else if (arg === '--out') options.outFile = resolve(next());
    else if (arg === '--event') options.eventFp = next();
    else if (arg === '--limit') options.limit = Number.parseInt(next(), 10);
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/verdict.ts [--orders <file.json>] [--tickets <file.json>] [--db <file>] ' +
          '[--out <file>] [--event <event_fp>] [--limit <n>] [--dry-run]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!Number.isInteger(options.limit) || options.limit < 1) {
    throw new Error(`--limit 非法：${options.limit}（须为 ≥1 的整数）`);
  }
  return options;
}

/** HIS 侧单据状态快照的一行。 */
interface OrderSnapshotRow {
  status?: string;
  updated_at?: string;
  dept?: string;
  amount?: number;
}

/** 读 HIS 只读视图快照。 */
function readOrders(file: string | undefined): Map<string, OrderSnapshotRow> {
  const map = new Map<string, OrderSnapshotRow>();
  if (!file) return map;
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (!raw || typeof raw !== 'object') throw new Error('单据状态快照格式不对：应为「单号 → 状态」对象');
  for (const [business_key, value] of Object.entries(raw as Record<string, unknown>)) {
    map.set(business_key, (value ?? {}) as OrderSnapshotRow);
  }
  return map;
}

/** 读院内工单历史快照。 */
function readTickets(file: string | undefined): ItsmTicketRecord[] {
  if (!file) return [];
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (!Array.isArray(raw)) throw new Error('工单历史快照格式不对：应为数组');
  return raw as ItsmTicketRecord[];
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const orders = readOrders(options.ordersFile);
  const tickets = readTickets(options.ticketsFile);
  const registry = await InterfaceRegistry.load();
  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);

  const eventRows = options.eventFp
    ? [{ event_fp: options.eventFp }]
    : opened.driver.all<{ event_fp: string }>(
        'SELECT event_fp FROM events ORDER BY occurred_at LIMIT ?',
        [options.limit],
      );

  const engine = options.dryRun ? undefined : new VerdictEngine(new ModelGateway(resolveModelConfig()));

  const items: Record<string, unknown>[] = [];
  let adopted = 0;
  let downgraded = 0;
  let rejected = 0;
  let degradedPath = 0;
  let evidenceTotal = 0;

  for (const row of eventRows) {
    const event = ledger.getEvent(row.event_fp);
    if (!event) continue;
    const state = ledger.getEventState(row.event_fp);
    const routeVerdict = (state?.verdict ?? 'orphan') as RouteVerdict;
    const keys = ledger.listBusinessKeysByEventFp(row.event_fp);
    const businessKey = routeVerdict === 'settled' ? keys[0] : undefined;
    const lookup = registry.lookup(event.interface_code);
    const viewName = 'v_biz_order';

    const hisRecords: HisOrderRecord[] = [];
    for (const key of keys) {
      const snapshot = orders.get(key);
      if (!snapshot) continue;
      hisRecords.push({
        business_key: key,
        status: snapshot.status ?? '',
        updated_at: snapshot.updated_at,
        dept: snapshot.dept,
        amount: snapshot.amount,
        locator: `${viewName}:${key}`,
      });
    }

    const currentVersion = computeEventVersion(event);
    const dictionary: { name: string; items: string[] }[] = [];
    if (lookup.known) {
      dictionary.push({ name: '接口目录', items: [`${event.interface_code} → ${lookup.entry.name}`] });
    }
    const input: VerdictEngineInput = {
      event,
      route_verdict: routeVerdict,
      business_key: businessKey,
      candidate_business_keys: keys,
      his_records: hisRecords,
      his_unavailable_reason:
        hisRecords.length === 0
          ? options.ordersFile
            ? '只读视图快照里没有本次涉及的业务单据'
            : '未提供 HIS 只读视图快照（--orders）'
          : undefined,
      tickets,
      tickets_unavailable_reason:
        tickets.length === 0 ? '未提供院内工单历史快照（--tickets）' : undefined,
      dictionary,
      resend_token: businessKey ? `RS${event.event_fp.slice(0, 12)}` : undefined,
      draft_version: currentVersion,
      current_version: currentVersion,
      interface_owner: lookup.known ? lookup.entry.owner : undefined,
      view_name: viewName,
    };

    if (engine === undefined) {
      // 干跑：只拼提示，把「这次要发给模型的三段证据」打出来。
      // 与真实路径**逐字同源**（同一个 buildVerdictPromptInput）。
      const built = buildVerdictPrompt(buildVerdictPromptInput(input));
      evidenceTotal += built.evidence.length;
      process.stdout.write(`\n=== ${event.event_fp} · ${event.interface_code} ===\n`);
      process.stdout.write(`${built.user}\n`);
      continue;
    }

    const result = await engine.attribute(input);
    evidenceTotal += result.evidence.length;

    // 模型调用元数据落本机台账（任务 33）：事后查得到「这条结论是哪一版模板出的、
    // 用了多少 token、有没有降级、有没有条目被拒答」。
    ledger.writeModelCall({
      event_fp: event.event_fp,
      ...toAuditRow(result.audit),
    });

    if (result.status === 'degraded') {
      degradedPath += 1;
      items.push({
        event_fp: event.event_fp,
        interface_code: event.interface_code,
        business_key: businessKey ?? null,
        status: 'degraded',
        degrade_reason: result.degrade_reason ?? null,
        degrade_detail: result.degrade_detail ?? null,
        fatal: result.fatal,
        verdicts: [],
        rejections: [],
      });
      continue;
    }

    adopted += result.guard.outcomes.filter((o) => o.adoption === 'adopted').length;
    downgraded += result.guard.outcomes.filter((o) => o.adoption === 'downgraded').length;
    rejected += result.guard.outcomes.filter((o) => o.adoption === 'rejected').length;

    items.push({
      event_fp: event.event_fp,
      interface_code: event.interface_code,
      business_key: businessKey ?? null,
      status: 'ok',
      verdicts: result.verdicts,
      rejections: result.rejections,
      guard: {
        summary: result.guard.summary,
        failed_rules: result.guard.gates.failed_rules,
        resend_gates: result.guard.resend_gates.map((gate) => ({
          name: gate.name,
          passed: gate.passed,
          message: gate.message,
        })),
        outcomes: result.guard.outcomes,
      },
      audit: {
        model: result.audit.model,
        prompt_version: result.audit.prompt_version,
        degraded: result.audit.degraded,
        total_tokens: result.audit.usage.total_tokens,
      },
    });
  }

  if (options.dryRun) {
    process.stdout.write(`\n[干跑] 事件 ${eventRows.length} 条 · 发出证据 ${evidenceTotal} 条（未调模型）\n`);
    ledger.close();
    return;
  }

  const payload = {
    generated_at: new Date().toISOString(),
    orders_source: options.ordersFile ?? '(未提供：HIS 侧按无记录处理)',
    tickets_source: options.ticketsFile ?? '(未提供：工单历史按无记录处理)',
    counters: {
      adopted,
      downgraded,
      rejected,
      degraded: degradedPath,
    },
    items,
  };
  mkdirSync(dirname(options.outFile), { recursive: true });
  writeFileSync(options.outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  process.stdout.write(
    `[判定] 事件 ${items.length} 条 · 采纳 ${adopted} · 降级 ${downgraded} · 拒判 ${rejected} · 降级路径 ${degradedPath}\n`,
  );
  process.stdout.write(`[证据] 本次发出 ${evidenceTotal} 条证据（编号跨源连续，模型只能引用编号）\n`);
  for (const item of items.slice(0, 5)) {
    const verdicts = (item['verdicts'] ?? []) as { business_key: string; verdict: string; basis: string[] }[];
    for (const verdict of verdicts) {
      process.stdout.write(
        `  · ${verdict.business_key} → ${verdict.verdict} · 依据 ${verdict.basis.join(' / ')}\n`,
      );
    }
  }
  process.stdout.write(`[台账] ${relative(PROJECT_ROOT, options.dbFile)}（驱动 ${opened.driverName}）\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.outFile)}\n`);

  ledger.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`判定失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
