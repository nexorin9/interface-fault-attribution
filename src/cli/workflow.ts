#!/usr/bin/env node
/**
 * 业务状态机运维通道（写回与闭环③ · 任务 32）。
 *
 * 这是**运维排障通道**的一条子命令，回答信息科关心的三个问题：
 *
 * 1. 「这件事现在走到哪一步了？」—— 列状态；
 * 2. 「谁在什么时候把它推到这一步的？依据是什么？」—— 迁移流水；
 * 3. 「厂商那边回了吗？关单了吗？」—— **这两态只能由 ITSM 侧事件推进**，
 *    产品侧推过去会被状态机拒（拒了会告诉你该去工单系统操作）。
 *
 * ```
 *   归因台账 data/attribution.sqlite
 *        │
 *   npm run workflow -- --list
 *        └─ 列全部事件的工作流状态（五态分布）
 *
 *   npm run workflow -- --event <event_fp> --history
 *        └─ 打印这个事件的迁移流水：谁 / 何时 / 从哪态到哪态 / 依据
 *
 *   npm run workflow -- --event <event_fp> --to <状态> --by <人> --basis <依据>
 *        │        （--driver itsm  ⇒ 由 ITSM 侧事件推进「厂商反馈 / 已关闭」）
 *        └─ 推进一次迁移；非法迁移一律拒绝并给原因，不改状态
 *
 *   npm run workflow -- --event <event_fp> --check
 *        └─ 状态与归属结论的一致性检查：结论被推翻 ⇒ 退回待复核 / 留跟单痕
 * ```
 *
 * 用法：
 *   node src/cli/workflow.ts --list [--db <file>]
 *   node src/cli/workflow.ts --event <event_fp> --history [--db <file>]
 *   node src/cli/workflow.ts --event <event_fp> --check [--db <file>]
 *   node src/cli/workflow.ts --event <event_fp> --to <状态> --by <人> --basis <依据>
 *                                [--driver product|itsm] [--db <file>]
 */
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger, openLedger } from '../ledger/repo.ts';
import {
  WORKFLOW_DRIVERS,
  WORKFLOW_STATE_LABELS,
  WORKFLOW_STATES,
  checkStateConsistency,
  isWorkflowState,
  reconcileOverturnedVerdict,
  transitionWorkflowState,
  type WorkflowDriver,
  type WorkflowState,
} from '../core/workflow/state-machine.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** 五个状态的中文标签顺序（列状态时按流程顺序排，不按字母）。 */
const STATE_ORDER: readonly WorkflowState[] = [
  WORKFLOW_STATES.PENDING_REVIEW,
  WORKFLOW_STATES.CONFIRMED,
  WORKFLOW_STATES.DISPATCHED,
  WORKFLOW_STATES.VENDOR_FEEDBACK,
  WORKFLOW_STATES.CLOSED,
];

interface WorkflowCliOptions {
  dbFile: string;
  list: boolean;
  event: string | undefined;
  history: boolean;
  check: boolean;
  to: WorkflowState | undefined;
  driver: WorkflowDriver;
  by: string | undefined;
  basis: string | undefined;
}

function parseArgs(argv: readonly string[]): WorkflowCliOptions {
  const options: WorkflowCliOptions = {
    dbFile: `${PROJECT_ROOT}data/attribution.sqlite`,
    list: false,
    event: undefined,
    history: false,
    check: false,
    to: undefined,
    driver: WORKFLOW_DRIVERS.PRODUCT,
    by: undefined,
    basis: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--list') options.list = true;
    else if (arg === '--event') options.event = next();
    else if (arg === '--history') options.history = true;
    else if (arg === '--check') options.check = true;
    else if (arg === '--to') {
      const raw = next();
      if (!isWorkflowState(raw)) {
        throw new Error(
          `--to 非法：${raw}（可选 ${STATE_ORDER.map((s) => `${s}（${WORKFLOW_STATE_LABELS[s]}）`).join(' / ')}）`,
        );
      }
      options.to = raw;
    } else if (arg === '--driver') {
      const raw = next();
      if (raw !== WORKFLOW_DRIVERS.PRODUCT && raw !== WORKFLOW_DRIVERS.ITSM) {
        throw new Error(`--driver 非法：${raw}（可选 product / itsm）`);
      }
      options.driver = raw;
    } else if (arg === '--by') options.by = next();
    else if (arg === '--basis') options.basis = next();
    else if (arg === '--db') options.dbFile = next();
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法：npm run workflow -- --list [--db <file>]\n' +
          '       npm run workflow -- --event <event_fp> --history [--db <file>]\n' +
          '       npm run workflow -- --event <event_fp> --check [--db <file>]\n' +
          '       npm run workflow -- --event <event_fp> --to <状态> --by <人> --basis <依据>\n' +
          '                        [--driver product|itsm] [--db <file>]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);

  // ── 列状态 ─────────────────────────────────────────────────────────────
  if (options.list) {
    const rows = ledger.listWorkflowStates();
    const counts = new Map<WorkflowState, number>();
    for (const state of STATE_ORDER) counts.set(state, 0);
    for (const row of rows) {
      if (isWorkflowState(row.state)) counts.set(row.state, (counts.get(row.state) ?? 0) + 1);
    }
    process.stdout.write(`[状态分布] 事件 ${ledger.countEvents()} 条 · 进入流程 ${rows.length} 条\n`);
    for (const state of STATE_ORDER) {
      process.stdout.write(`  · ${WORKFLOW_STATE_LABELS[state]}（${state}）：${counts.get(state) ?? 0} 条\n`);
    }
    ledger.close();
    return 0;
  }

  if (options.event === undefined) {
    process.stdout.write(
      '用法：npm run workflow -- --list\n' +
        '       npm run workflow -- --event <event_fp> --history\n' +
        '       npm run workflow -- --event <event_fp> --check\n',
    );
    ledger.close();
    return 1;
  }

  // ── 迁移流水 ───────────────────────────────────────────────────────────
  if (options.history) {
    const rows = ledger.listWorkflowTransitions(options.event);
    const state = ledger.getWorkflowState(options.event)?.state ?? '（未进入流程）';
    process.stdout.write(`[当前状态] 事件 ${options.event} · ${state}\n`);
    process.stdout.write(`[迁移流水] ${rows.length} 条\n`);
    for (const row of rows) {
      process.stdout.write(
        `  · ${row.transitioned_at} · ${row.actor} · ${row.from_state} → ${row.to_state}` +
          `（${row.driver}${row.kind === 'followup' ? ' · 仅留痕' : ''}）\n`,
      );
      if (row.basis !== '') process.stdout.write(`      依据：${row.basis}\n`);
      if (row.note !== '') process.stdout.write(`      备注：${row.note}\n`);
    }
    ledger.close();
    return 0;
  }

  // ── 一致性检查 ─────────────────────────────────────────────────────────
  if (options.check) {
    const report = checkStateConsistency(ledger, options.event);
    process.stdout.write(
      `[一致性] 事件 ${options.event} · 当前态 ${report.state_label} · ` +
        `${report.consistent ? '一致' : '不一致'}\n`,
    );
    process.stdout.write(`[结论] ${report.reason}\n`);
    if (!report.consistent) {
      const outcome = reconcileOverturnedVerdict({
        ledger,
        event_fp: options.event,
        actor: options.by ?? '值班工程师',
      });
      process.stdout.write(`[处置] ${outcome.message}\n`);
    }
    ledger.close();
    return 0;
  }

  // ── 推进迁移 ───────────────────────────────────────────────────────────
  if (options.to === undefined) {
    process.stdout.write('用法：npm run workflow -- --event <event_fp> --to <状态> --by <人> --basis <依据>\n');
    ledger.close();
    return 1;
  }
  const outcome = transitionWorkflowState({
    ledger,
    event_fp: options.event,
    to: options.to,
    driver: options.driver,
    actor: options.by ?? '',
    basis: options.basis ?? '',
  });
  process.stdout.write(`[状态机] ${outcome.message}\n`);
  if (!outcome.ok) {
    process.stdout.write(`[拒判] 状态未变：${outcome.code ?? 'REJECTED'}\n`);
    ledger.close();
    return 1;
  }
  process.stdout.write(`[台账] ${relative(PROJECT_ROOT, options.dbFile)}\n`);
  ledger.close();
  return 0;
}

main().catch((error: unknown) => {
  process.stderr.write(`状态机操作失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
