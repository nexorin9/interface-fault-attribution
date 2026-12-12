#!/usr/bin/env node
/**
 * 结论单写回院内 ITSM（写回与闭环① · 任务 30 · 闸门来自任务 31）。
 *
 * 这是**运维排障通道**的一条子命令，也是本产品**唯一的写点**：
 *
 * ```
 *   归因台账 data/attribution.sqlite（影响面判定 + 归属边）
 *        │
 *        ├─ npm run classify（先有影响面判定，才谈得上派单）
 *        │
 *   npm run dispatch -- --event <event_fp> --by <人工确认人> --select <业务单号,...>
 *        │
 *        ├─ **人工确认闸门**（src/core/workflow/submit.ts）：
 *        │    逐条表态（--select 确认 / --exclude 排除误报）· 填确认人
 *        │    缺任一条 ⇒ 拒绝，**不出站**
 *        ├─ **许可现算**：按当前勾选重算允许写入的条目，不吃上一秒的缓存
 *        ├─ **状态指纹比对**：期间已被处理 ⇒ 要求重新复核，不覆盖他人结论
 *        ├─ 幂等检查：同一 event_fp 已派过 ⇒ 拿回同一个工单号，**不再出站**
 *        └─ POST {CF_ITSM_BASE_URL}/api/v1/tickets
 *             ├─ 成功 ⇒ 回执号回填本机归因台账
 *             ├─ 超时 / 连不上 ⇒ **结果未知** ⇒ 进待重投队列（不丢）
 *             └─ 401 / 403 / 回执错误 ⇒ 明确拒绝（改凭据 / 改单，不重投）
 *
 *   npm run dispatch -- --retry-pending [--event <event_fp>]
 *        └─ 把待重投队列里的结论单原样再送一次（**幂等键不变** ⇒ 同一张工单）
 * ```
 *
 * 用法：
 *   node src/cli/dispatch.ts --event <event_fp> --by <确认人> --select <单号1,单号2>
 *                            [--exclude <误报单号,...>] [--db <file>] [--out <file>]
 *                            [--conclusion <文本>] [--action <文本>]
 *   node src/cli/dispatch.ts --retry-pending [--event <event_fp>] [--db <file>]
 *
 * **凭据只从环境变量读**（`CF_ITSM_BASE_URL` / `CF_ITSM_TOKEN`），命令行不接受令牌 ——
 * 令牌进命令行就会进 shell 历史、进进程列表。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger, openLedger } from '../ledger/repo.ts';
import {
  ITSM_TICKET_WRITE_PATH,
  ItsmTicketClient,
  type DispatchOutcome,
} from '../outbound/itsm-client.ts';
import { toOutboundStore } from '../outbound/store.ts';
import {
  ENTRY_DECISIONS,
  buildConclusionSheet,
  submitConclusionSheet,
  type SelectionState,
} from '../core/workflow/submit.ts';
import {
  advanceThroughDispatch,
} from '../core/workflow/state-machine.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface DispatchOptions {
  eventFp: string | undefined;
  confirmedBy: string | undefined;
  retryPending: boolean;
  dbFile: string;
  outFile: string;
  conclusion: string | undefined;
  action: string | undefined;
  /** 人工确认（写回）的业务单号。 */
  select: string[];
  /** 人工排除（误报）的业务单号。 */
  exclude: string[];
}

function parseArgs(argv: readonly string[]): DispatchOptions {
  const options: DispatchOptions = {
    eventFp: undefined,
    confirmedBy: undefined,
    retryPending: false,
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    outFile: join(PROJECT_ROOT, 'out/dispatch-receipt.json'),
    conclusion: undefined,
    action: undefined,
    select: [],
    exclude: [],
  };
  /** 逗号分隔的单号列表。 */
  const splitKeys = (raw: string): string[] =>
    raw
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--event') options.eventFp = next();
    else if (arg === '--by') options.confirmedBy = next();
    else if (arg === '--select') options.select.push(...splitKeys(next()));
    else if (arg === '--exclude') options.exclude.push(...splitKeys(next()));
    else if (arg === '--retry-pending') options.retryPending = true;
    else if (arg === '--db') options.dbFile = resolve(next());
    else if (arg === '--out') options.outFile = resolve(next());
    else if (arg === '--conclusion') options.conclusion = next();
    else if (arg === '--action') options.action = next();
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法：npm run dispatch -- --event <event_fp> --by <人工确认人> --select <单号1,单号2>\n' +
          '                        [--exclude <误报单号,...>]\n' +
          '      npm run dispatch -- --retry-pending [--event <event_fp>]\n' +
          '凭据位：环境变量 CF_ITSM_BASE_URL（院内 ITSM 根地址）与 CF_ITSM_TOKEN（访问令牌）\n',
      );
      process.exit(0);
    }
  }
  return options;
}

/**
 * 把命令行上的 `--select` / `--exclude` 拼成勾选状态。
 *
 * **每一条都要有表态** —— 勾了没表态的，闸门会拒。
 *
 * @param options 命令行选项
 */
function buildSelection(options: DispatchOptions): SelectionState[] {
  const selection: SelectionState[] = [];
  for (const key of options.select) {
    selection.push({ business_key: key, decision: ENTRY_DECISIONS.CHECKED });
  }
  for (const key of options.exclude) {
    selection.push({ business_key: key, decision: ENTRY_DECISIONS.EXCLUDED });
  }
  return selection;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));

  const { driver, driverName } = await openLedger(options.dbFile);
  const ledger = new Ledger(driver, driverName);
  const client = new ItsmTicketClient({ store: toOutboundStore(ledger) });

  if (options.retryPending) {
    const pending = client.outboundStore.listPending('pending');
    if (pending.length === 0) {
      process.stdout.write('[待重投队列] 空 —— 没有悬着的结论单\n');
      return 0;
    }
    process.stdout.write(
      `[待重投队列] 待重投 ${pending.length} 条（幂等键不变，服务端去重后拿回同一张工单）\n`,
    );
    const outcomes = await client.retryPending(options.eventFp);
    for (const outcome of outcomes) {
      process.stdout.write(`[重投] ${outcome.message}\n`);
    }
    // 重投成功 ⇒ 补推进状态：上一次停在「已确认」（单还没建出来），
    // 现在单真的建出来了 ⇒ 已确认 → 已派单。
    // 确认人与受影响单号从队列里那份请求体**原样取回**（不另问一次人）。
    for (const item of client.outboundStore.listPending('resolved')) {
      let payload: { confirmed_by?: string; affected_business_keys?: string[] } = {};
      try {
        payload = JSON.parse(item.payload) as typeof payload;
      } catch {
        continue;
      }
      if (item.ticket_id === undefined) continue;
      const advance = advanceThroughDispatch({
        ledger,
        event_fp: item.event_fp,
        actor: payload.confirmed_by ?? '',
        confirmed_business_keys: payload.affected_business_keys ?? [],
        ticket_id: item.ticket_id,
      });
      if (advance.dispatched) {
        process.stdout.write(`[状态机] ${advance.message}\n`);
      }
    }
    const stillPending = client.outboundStore.countPending('pending');
    process.stdout.write(
      `[待重投队列] 重投 ${outcomes.length} 条 · 仍待重投 ${stillPending} 条 · ` +
        `已派单记录 ${client.outboundStore.countDispatches()} 条\n`,
    );
    writeReceipt(options.outFile, {
      mode: 'retry_pending',
      outcomes,
      still_pending: stillPending,
    });
    return stillPending === 0 ? 0 : 1;
  }

  if (options.eventFp === undefined) {
    process.stdout.write(
      '用法：npm run dispatch -- --event <event_fp> --by <人工确认人> --select <单号1,单号2>\n',
    );
    return 1;
  }
  if (options.confirmedBy === undefined || options.confirmedBy.trim() === '') {
    process.stdout.write('[写回] 缺人工确认人（--by）：没有确认人就不许写回院内工单\n');
    return 1;
  }

  // ── 人工确认闸门（先过闸，再出站）────────────────────────────────────────
  const sheet = buildConclusionSheet(ledger, options.eventFp);
  if (!sheet) {
    process.stdout.write(`[写回] 台账里没有事件 ${options.eventFp}（先跑 npm run slice）\n`);
    return 1;
  }
  const gate = submitConclusionSheet({
    ledger,
    sheet,
    selection: buildSelection(options),
    confirmed_by: options.confirmedBy.trim(),
    conclusion: options.conclusion,
    suggested_action: options.action,
  });
  if (!gate.ok || gate.request === undefined) {
    process.stdout.write(`[闸门] ${gate.code ?? 'REJECTED'} · ${gate.message}\n`);
    if (gate.requires_re_review) {
      process.stdout.write('[闸门] 请重新复核后再提交（不覆盖他人结论）\n');
    }
    process.stdout.write(
      `[闸门] 本单待表态条目：${sheet.entries
        .map((entry) => entry.business_key)
        .join('、')}（用 --select 确认、--exclude 排除误报）\n`,
    );
    writeReceipt(options.outFile, {
      mode: 'dispatch',
      stage: 'gate_rejected',
      event_fp: options.eventFp,
      gate: {
        code: gate.code,
        message: gate.message,
        requires_re_review: gate.requires_re_review,
        permit_fingerprint: gate.permit.permit_fingerprint,
      },
    });
    return 1;
  }
  process.stdout.write(`[闸门] ${gate.message}\n`);

  const request = gate.request;
  const outcome = await client.submit(request);
  printOutcome(outcome);

  // ── 状态机：待复核 → 已确认 → 已派单 ────────────────────────────────────
  // 闸门放行 ⇒ 已确认；**拿到工单号** ⇒ 已派单。
  // 送不出去（进待重投队列）时停在「已确认」—— 单还没建，不能说已派单。
  // 「厂商反馈 / 已关闭」由 ITSM 侧事件驱动，产品侧推不到（推了会被状态机拒）。
  const advance = advanceThroughDispatch({
    ledger,
    event_fp: request.event_fp,
    actor: request.confirmed_by,
    confirmed_business_keys: gate.permit.allowed.map((entry) => entry.business_key),
    ticket_id: outcome.ok ? outcome.ticket_id : undefined,
    receipt_code: outcome.receipt_code,
  });
  process.stdout.write(`[状态机] ${advance.message}\n`);

  writeReceipt(options.outFile, {
    mode: 'dispatch',
    endpoint: `POST ${ITSM_TICKET_WRITE_PATH}`,
    event_fp: request.event_fp,
    confirmed_by: request.confirmed_by,
    gate: {
      permit_fingerprint: gate.permit.permit_fingerprint,
      permitted: gate.permit.allowed.map((entry) => entry.business_key),
      excluded: gate.permit.excluded.map((entry) => entry.business_key),
    },
    outcome,
  });

  if (outcome.ok) return 0;
  if (outcome.status === 'queued_for_retry') {
    process.stdout.write('[待重投] 这张结论单没送出去，已留在待重投队列（没丢）：npm run dispatch -- --retry-pending\n');
  }
  return 1;
}

/** 打印一次提交的结局。 */
function printOutcome(outcome: DispatchOutcome): void {
  const label =
    outcome.status === 'dispatched'
      ? '已派单'
      : outcome.status === 'idempotent_hit'
        ? '幂等命中'
        : outcome.status === 'queued_for_retry'
          ? '待重投'
          : '已拒绝';
  process.stdout.write(`[写回] ${label} · ${outcome.message}\n`);
  if (outcome.error_code !== undefined) {
    process.stdout.write(
      `[写回] 错误码=${outcome.error_code} · 三档分类=${outcome.error_class ?? '-'} · 出站次数=${outcome.outbound_calls}\n`,
    );
  } else {
    process.stdout.write(`[写回] 出站次数=${outcome.outbound_calls}\n`);
  }
}

/** 落一份派单回执（可核对）。 */
function writeReceipt(path: string, payload: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  process.stdout.write(`[回执] ${path}\n`);
}

const exitCode = await main();
process.exit(exitCode);
