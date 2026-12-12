#!/usr/bin/env node
/**
 * 人工判读回写：在歧义候选里点名「就是这张单」，落成归属边。
 *
 * 歧义消解（归属索引引擎⑥）在证据不足时**不替人挑**，
 * 值班工程师在这里选定：选定谁、谁判的、什么时候判的，全部进审计台账。
 *
 * 用法：
 *   node src/cli/select.ts --list [--db <文件>]
 *   node src/cli/select.ts --event <event_fp> --key <business_key> --by <复核人> [--db <文件>]
 *
 * 退出码：0 成功；1 参数错；2 判读被拒（候选不在集合内 / 未填复核人 / 已被别人判掉）。
 */
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IndexStore } from '../core/attribution/index-store.ts';
import { parseReviewCandidates } from '../core/attribution/disambiguate.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface SelectOptions {
  dbFile: string;
  eventFp: string | undefined;
  businessKey: string | undefined;
  selectedBy: string | undefined;
  list: boolean;
}

function parseArgs(argv: readonly string[]): SelectOptions {
  const options: SelectOptions = {
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    eventFp: undefined,
    businessKey: undefined,
    selectedBy: undefined,
    list: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`参数 ${arg} 缺少取值`);
      }
      i += 1;
      return value;
    };
    if (arg === '--db') options.dbFile = next();
    else if (arg === '--event') options.eventFp = next();
    else if (arg === '--key') options.businessKey = next();
    else if (arg === '--by') options.selectedBy = next();
    else if (arg === '--list') options.list = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/select.ts --list [--db <文件>]\n' +
          '      node src/cli/select.ts --event <event_fp> --key <business_key> --by <复核人> [--db <文件>]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (!options.list && (!options.eventFp || !options.businessKey || !options.selectedBy)) {
    throw new Error('参数不全：需要 --event <event_fp> --key <business_key> --by <复核人>（或用 --list 看待判清单）');
  }

  const { driver, driverName } = await openLedger(options.dbFile);
  const ledger = new Ledger(driver, driverName);
  const store = new IndexStore(ledger);

  if (options.list) {
    const reviews = ledger.listDisambiguationReviews();
    const pending = reviews.filter((review) => review.resolved_key === null);
    process.stdout.write(
      `[待判] ${pending.length} 条歧义待人工判读（共 ${reviews.length} 条复核记录，驱动 ${driverName}）\n`,
    );
    for (const review of pending) {
      const candidates = parseReviewCandidates(review.candidates);
      process.stdout.write(
        `  事件 ${review.event_fp} · ${review.interface_code} · ${review.occurred_at} · 候选 ` +
          `${candidates.map((item) => item.business_key).join('、')}\n`,
      );
      for (const candidate of candidates) {
        process.stdout.write(
          `    - ${candidate.business_key} 得分 ${candidate.score.toFixed(3)} · 证据 ${candidate.evidence_locator}\n`,
        );
      }
    }
    ledger.close();
    return;
  }

  const outcome = store.applyManualSelection({
    event_fp: options.eventFp as string,
    business_key: options.businessKey as string,
    selected_by: options.selectedBy as string,
  });

  if (!outcome.ok) {
    process.stderr.write(`判读被拒（${outcome.code ?? 'UNKNOWN'}）：${outcome.message ?? '原因未说明'}\n`);
    ledger.close();
    process.exitCode = 2;
    return;
  }

  const review = ledger.getDisambiguationReview(options.eventFp as string);
  process.stdout.write(
    `[判读] ${outcome.message ?? '已回写'}\n` +
      `[审计] 事件 ${options.eventFp} → ${options.businessKey} · 复核人 ${review?.resolved_by ?? '(未记)'}` +
      ` · 时间 ${review?.resolved_at ?? '(未记)'} · 方式 ${review?.resolution ?? '(未记)'}\n`,
  );
  process.stdout.write(`[台账] ${relative(PROJECT_ROOT, options.dbFile)}（驱动 ${driverName}）\n`);
  ledger.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`判读失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
