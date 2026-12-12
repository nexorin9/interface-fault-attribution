#!/usr/bin/env node
/**
 * 人工复核回写（归属索引引擎⑪）：值班工程师对机器判定不认同时改判。
 *
 * 复核可以**覆盖机器判定**，但机器原判永远留着 ——
 * `verdicts.machine_verdict` 不动，`manual_reviews` 增一行留痕
 * （谁、何时、改成什么、为什么）。
 *
 * ```
 *   归因台账 data/attribution.sqlite
 *        │
 *   npm run review -- --event <event_fp> --verdict needs_resend --by 值班工程师张三 --comment "HIS 已确认未落地"
 *        │
 *        ├─ 机器原判 → 复核判定（写进 verdicts.verdict，来源标 manual）
 *        ├─ 机器原判原样保留（verdicts.machine_verdict + manual_reviews 一行）
 *        └─ 复核人缺失直接拒绝：没人签名的复核等于没复核
 * ```
 *
 * 用法：
 *   node src/cli/review.ts --event <event_fp> --verdict <判定> --by <复核人> [--comment <意见>] [--db <file>]
 *   node src/cli/review.ts --list [--db <file>] [--limit <n>]
 */
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger, openLedger } from '../ledger/repo.ts';
import { reconcileOverturnedVerdict } from '../core/workflow/state-machine.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** 允许人工改成的判定（五档）。 */
const REVIEWABLE_VERDICTS = ['settled', 'queued', 'needs_resend', 'orphan', 'reject'] as const;

interface ReviewCliOptions {
  dbFile: string;
  event?: string | undefined;
  verdict?: string | undefined;
  by?: string | undefined;
  comment: string;
  list: boolean;
  limit: number;
}

function parseArgs(argv: readonly string[]): ReviewCliOptions {
  const options: ReviewCliOptions = {
    dbFile: `${PROJECT_ROOT}data/attribution.sqlite`,
    event: undefined,
    verdict: undefined,
    by: undefined,
    comment: '',
    list: false,
    limit: 20,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--db') options.dbFile = next();
    else if (arg === '--event') options.event = next();
    else if (arg === '--verdict') options.verdict = next();
    else if (arg === '--by') options.by = next();
    else if (arg === '--comment') options.comment = next();
    else if (arg === '--list') options.list = true;
    else if (arg === '--limit') options.limit = Number.parseInt(next(), 10);
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/review.ts --event <event_fp> --verdict <判定> --by <复核人> ' +
          '[--comment <意见>] [--db <file>]\n' +
          '       node src/cli/review.ts --list [--db <file>] [--limit <n>]\n',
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

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);

  if (options.list) {
    const rows = ledger.listVerdicts().slice(0, options.limit);
    const pending = rows.filter((row) => row.verdict_source !== 'manual');
    process.stdout.write(`[待复核] 影响面结论 ${rows.length} 条 · 未复核 ${pending.length} 条\n`);
    for (const row of pending) {
      process.stdout.write(
        `  · ${row.event_fp} · ${row.verdict} · ${row.business_key ?? '(无单号)'} · ${row.reason}\n`,
      );
    }
    const reviews = ledger.listManualReviews();
    process.stdout.write(`[复核留痕] 累计 ${reviews.length} 条\n`);
    for (const review of reviews.slice(-options.limit)) {
      process.stdout.write(
        `  · ${review.event_fp} · ${review.machine_verdict} → ${review.reviewed_verdict} · ` +
          `${review.reviewed_by} ${review.reviewed_at}\n`,
      );
    }
    ledger.close();
    return;
  }

  if (options.event === undefined) throw new Error('必须指定 --event <event_fp>');
  if (options.verdict === undefined) throw new Error('必须指定 --verdict <判定>');
  if (!REVIEWABLE_VERDICTS.includes(options.verdict as (typeof REVIEWABLE_VERDICTS)[number])) {
    throw new Error(`--verdict 非法：${options.verdict}（可选 ${REVIEWABLE_VERDICTS.join(' / ')}）`);
  }
  if (options.by === undefined || options.by.trim() === '') {
    throw new Error('必须指定 --by <复核人>：没人签名的复核等于没复核');
  }

  const event = ledger.getEvent(options.event);
  if (!event) throw new Error(`事件 ${options.event} 不存在，先跑一次归因`);

  const verdict = ledger.getVerdict(options.event);
  const machineVerdict = verdict?.verdict ?? 'pending_review';

  const now = new Date().toISOString();
  ledger.recordManualReview({
    event_fp: options.event,
    business_key: verdict?.business_key ?? undefined,
    machine_verdict: machineVerdict,
    reviewed_verdict: options.verdict,
    review_comment: options.comment,
    reviewed_by: options.by,
    reviewed_at: now,
    now,
  });

  const updated = ledger.getVerdict(options.event);
  process.stdout.write(
    `[复核] 事件 ${options.event} · 机器原判 ${machineVerdict} → 复核判定 ${options.verdict} · ` +
      `复核人 ${options.by.trim()} · ${now}\n`,
  );
  process.stdout.write(`[留痕] 机器原判保留在 verdicts.machine_verdict 与 manual_reviews 表\n`);
  process.stdout.write(
    `[当前] 生效判定 ${updated?.verdict ?? '（本事件尚无影响面结论）'} · 来源 ${updated?.verdict_source ?? 'machine'}\n`,
  );

  // ── 状态机一致性检查：复核推翻了结论，状态要不要跟着退 ────────────────
  // 还没派单 ⇒ 退回「待复核」；已派单 ⇒ 不改工单，只留跟单痕。
  const reconcile = reconcileOverturnedVerdict({
    ledger,
    event_fp: options.event,
    actor: options.by.trim(),
    now,
  });
  process.stdout.write(`[状态机] ${reconcile.message}\n`);

  process.stdout.write(`[台账] ${relative(PROJECT_ROOT, options.dbFile)}\n`);

  ledger.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`复核失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
