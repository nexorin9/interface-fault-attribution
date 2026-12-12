#!/usr/bin/env node
/**
 * 未知错误码零样本归类（核心差异化模块 M2 · 任务 22）。
 *
 * 这是**运维排障通道**的一条子命令：把归因台账里**错误码字典里没有**的那些码
 * 捞出来，按「接口目录语义范围 → 历史相似错误 → 模型在候选集内归类」三步走一遍，
 * 产出**带相似样本引用的归类建议**。
 *
 * ```
 *   归因台账 data/attribution.sqlite
 *        │
 *        ├─ 字典内的码 ──────────────► 短路：直接给类别，不调模型
 *        │
 *        ├─ 字典外的码 ──► ① 接口目录检索（语义范围）
 *        │                ② 历史相似错误检索（候选集）
 *        │                ③ 模型在候选集内归类（建议，带样本引用）
 *        │
 *        └─ 相似样本不足 / 模型不可达 ──► 转人工，不硬归类
 * ```
 *
 * **产出是「建议」，不是事实**：未经人工确认，错误码字典不会被改写，
 * 归因结论也不受影响。人工确认用 `--confirm`：
 *
 * ```
 *   npm run zeroshot -- --confirm ORA-20001 --category DB-UNREACHABLE --by 值班工程师张三
 * ```
 *
 * 用法：
 *   node src/cli/zeroshot.ts [--db <file>] [--out <file.json>] [--report <file.md>]
 *                            [--event <event_fp>] [--limit <n>] [--dry-run]
 *                            [--confirm <错误码>] [--category <类别码>] [--by <确认人>]
 *                            [--min-samples <n>] [--min-score <x>]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildHistorySamples,
  categoriesForScope,
  ERROR_CATEGORIES,
  type HistoricalErrorSample,
  type ZeroShotOutcome,
  ZeroShotClassifier,
} from '../core/attribution/zero-shot.ts';
import { InterfaceRegistry } from '../core/fingerprint/interface-registry.ts';
import { isSemanticCode, normalizeErrorCode } from '../core/fingerprint/normalize.ts';
import { ModelGateway, resolveModelConfig } from '../core/model/gateway.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface ZeroShotOptions {
  dbFile: string;
  outFile: string;
  reportFile: string;
  eventFp?: string | undefined;
  limit: number;
  dryRun: boolean;
  confirmCode?: string | undefined;
  confirmCategory?: string | undefined;
  confirmBy?: string | undefined;
  minSamples?: number | undefined;
  minScore?: number | undefined;
}

function parseArgs(argv: readonly string[]): ZeroShotOptions {
  const options: ZeroShotOptions = {
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    outFile: join(PROJECT_ROOT, 'out/zero-shot-report.json'),
    reportFile: join(PROJECT_ROOT, 'out/zero-shot-report.md'),
    eventFp: undefined,
    limit: 100,
    dryRun: false,
    confirmCode: undefined,
    confirmCategory: undefined,
    confirmBy: undefined,
    minSamples: undefined,
    minScore: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--db') options.dbFile = resolve(next());
    else if (arg === '--out') options.outFile = resolve(next());
    else if (arg === '--report') options.reportFile = resolve(next());
    else if (arg === '--event') options.eventFp = next();
    else if (arg === '--limit') options.limit = Number.parseInt(next(), 10);
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--confirm') options.confirmCode = next();
    else if (arg === '--category') options.confirmCategory = next();
    else if (arg === '--by') options.confirmBy = next();
    else if (arg === '--min-samples') options.minSamples = Number.parseInt(next(), 10);
    else if (arg === '--min-score') options.minScore = Number.parseFloat(next());
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/zeroshot.ts [--db <file>] [--out <file.json>] [--report <file.md>] ' +
          '[--event <event_fp>] [--limit <n>] [--dry-run] ' +
          '[--confirm <错误码> --category <类别码> --by <确认人>]\n',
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

/** 确认模式：把一条建议写回错误码字典候选（带来源与确认人）。 */
function runConfirm(options: ZeroShotOptions, ledger: Ledger): void {
  const code = options.confirmCode ?? '';
  const category = options.confirmCategory ?? '';
  const by = options.confirmBy ?? '';
  if (code === '' || category === '' || by === '') {
    throw new Error('确认模式需要同时给 --confirm <错误码> --category <类别码> --by <确认人>');
  }
  const known = ERROR_CATEGORIES.some((item) => item.code === category);
  if (!known) {
    throw new Error(
      `未知类别「${category}」：可选类别为 ${ERROR_CATEGORIES.map((item) => item.code).join('、')}`,
    );
  }
  const normalized = normalizeErrorCode(code);
  const at = new Date().toISOString();
  ledger.confirmErrorCodeCandidate(normalized, category, by, at, '人工确认');
  const stored = ledger.getErrorCodeCandidate(normalized);
  process.stdout.write(
    `[确认] 错误码 ${normalized} → 类别 ${category}（确认人 ${by} · ${at}）\n`,
  );
  process.stdout.write(
    `[台账] 候选记录 ${ledger.countErrorCodeCandidates()} 条 · 已确认 ${ledger.countErrorCodeCandidates('confirmed')} 条\n`,
  );
  if (stored) {
    process.stdout.write(
      `[留痕] 来源 ${stored.source} · 状态 ${stored.status} · 置信度 ${stored.confidence}\n`,
    );
  }
  process.stdout.write(
    '[边界] 确认只写「错误码字典候选」，不改写错误码归一表 —— 事件指纹材料保持不变。\n',
  );
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const registry = await InterfaceRegistry.load();
  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);

  if (options.confirmCode !== undefined) {
    runConfirm(options, ledger);
    ledger.close();
    return;
  }

  const confirmed = ledger.confirmedCategoryMap();
  const events = ledger.listEvents();
  const refs = ledger.listEvidenceRows();

  // 历史样本：只收「字典内的码」或「人工已确认的候选码」——
  // 字典外的码本身还没有类别，拿它当历史样本等于拿没答案的题去考模型。
  const history: HistoricalErrorSample[] = buildHistorySamples(events, refs, confirmed);

  // 本次要归类的：字典外、且尚未被人工确认的码。
  const unknownEvents = events.filter((event) => {
    if (!event.error_code) return false;
    const normalized = normalizeErrorCode(event.error_code);
    if (isSemanticCode(normalized)) return false;
    if (confirmed.has(normalized)) return false;
    return true;
  });
  const targets = options.eventFp
    ? unknownEvents.filter((event) => event.event_fp === options.eventFp)
    : unknownEvents.slice(0, options.limit);

  // 模型端点没配就不调（凭据位缺失就明确说缺，不静默用规则硬猜）。
  let gateway: ModelGateway | undefined;
  let gatewayReason = '';
  try {
    gateway = new ModelGateway(resolveModelConfig());
  } catch (error) {
    gatewayReason = error instanceof Error ? error.message : String(error);
  }

  const classifier = new ZeroShotClassifier({
    registry,
    gateway,
    confirmed,
    config: {
      ...(options.minSamples !== undefined ? { min_similar_samples: options.minSamples } : {}),
      ...(options.minScore !== undefined ? { min_score: options.minScore } : {}),
    },
  });

  const results: ZeroShotOutcome[] = [];
  let shortCircuited = 0;
  let suggested = 0;
  let needsManual = 0;

  for (const event of targets) {
    const evidence = refs.filter((ref) => ref.event_fp === event.event_fp);
    const text = evidence.map((ref) => ref.snippet).join(' ').trim();
    const outcome = await classifier.classify(
      {
        code: event.error_code ?? '',
        interface_code: event.interface_code,
        text,
        event_fp: event.event_fp,
        evidence_locator: evidence[0]?.locator,
        occurred_at: event.occurred_at,
      },
      history,
    );
    results.push(outcome);

    if (outcome.status === 'suggested') suggested += 1;
    else if (outcome.status === 'needs_manual') needsManual += 1;
    else shortCircuited += 1;

    // 建议落台账（status='suggested'）——**未经确认不参与任何判定**。
    if (outcome.status === 'suggested' && outcome.category !== undefined) {
      ledger.writeErrorCodeCandidate({
        code: outcome.normalized_code,
        raw_code: outcome.raw_code,
        interface_code: outcome.interface_code,
        scope: outcome.scope ?? '',
        category: outcome.category,
        status: 'suggested',
        confidence: outcome.confidence ?? 0,
        reason: outcome.reason,
        similar_samples: JSON.stringify(
          outcome.similar_samples.map((sample) => ({
            id: sample.id,
            code: sample.code,
            category: sample.category,
            locator: sample.locator,
            score: sample.score,
          })),
        ),
        evidence_refs: JSON.stringify(outcome.evidence_refs),
        source: 'zero_shot',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    }
  }

  const payload = {
    generated_at: new Date().toISOString(),
    db: relative(PROJECT_ROOT, options.dbFile),
    model_configured: gateway !== undefined,
    model_config_error: gatewayReason || undefined,
    history_samples: history.length,
    counters: {
      targets: targets.length,
      known_short_circuit: shortCircuited,
      suggested,
      needs_manual: needsManual,
      confirmed_candidates: confirmed.size,
    },
    results,
  };

  mkdirSync(dirname(options.outFile), { recursive: true });
  writeFileSync(options.outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  // Markdown 报告：逐条给出建议类别、候选集合与相似样本定位串。
  const lines: string[] = [];
  lines.push('# 接口故障 · 未知错误码归类建议');
  lines.push('');
  lines.push(`生成时间：${payload.generated_at}`);
  lines.push(`台账：\`${payload.db}\`（驱动 ${opened.driverName}）`);
  lines.push(
    `模型端点：${gateway !== undefined ? '已配置' : `未配置（${gatewayReason}）—— 全部转人工，不硬归类`}`,
  );
  lines.push(
    `字典外错误码 ${targets.length} 个 · 给出建议 ${suggested} 个 · 转人工 ${needsManual} 个 · 历史相似样本 ${history.length} 条`,
  );
  lines.push('');
  lines.push('| 错误码 | 接口 | 语义范围 | 结论 | 建议类别 | 置信度 | 相似样本 | 转人工原因 |');
  lines.push('|--------|------|----------|------|----------|--------|----------|------------|');
  for (const item of results) {
    const samples = item.similar_samples
      .map((sample) => `${sample.id}:${sample.locator}`)
      .join(' / ');
    const category =
      item.status === 'suggested'
        ? `${item.category}（${item.category_label ?? ''}）`
        : item.status === 'known'
          ? `${item.category}（字典内）`
          : '—';
    lines.push(
      `| ${item.raw_code} | ${item.interface_code} | ${item.scope ?? '（未登记）'} | ${item.status} | ${category} | ` +
        `${item.confidence !== undefined ? item.confidence.toFixed(2) : '—'} | ${samples || '—'} | ${item.manual_reason ?? '—'} |`,
    );
  }
  lines.push('');
  lines.push('## 逐条依据');
  lines.push('');
  for (const item of results) {
    lines.push(`### ${item.raw_code} · ${item.interface_code}`);
    lines.push('');
    lines.push(`- 结论：**${item.status}**${item.category ? ` → ${item.category}` : ''}`);
    lines.push(`- 说明：${item.reason}`);
    if (item.candidate_categories.length > 0) {
      lines.push(
        `- 候选类别：${item.candidate_categories
          .map((c) => `${c.code}（${c.sample_count} 条相似 · 最高 ${c.best_score.toFixed(2)}）`)
          .join('、')}`,
      );
    }
    for (const sample of item.similar_samples) {
      lines.push(`- 相似样本 ${sample.id}：${sample.code} → ${sample.category} · ${sample.locator} · 相似度 ${sample.score.toFixed(2)}`);
    }
    lines.push('');
  }
  lines.push('## 边界');
  lines.push('');
  lines.push('- 产出是**建议**，不是事实：未经人工确认，错误码字典不改写，归因判定不受影响。');
  lines.push('- 相似样本不足或模型不可达 ⇒ 转人工，**不硬归类**。');
  lines.push('- 模型给的类别不在候选集合内 ⇒ 拒答转人工；引用了不存在的样本编号 ⇒ 拒答转人工。');
  lines.push(
    '- 同一个错误码在不同接口上可能给出**不同建议**：本报告逐条列出，' +
      '台账里一个码只留一条候选（后写的覆盖先写的）—— 差异留给人工在确认时裁决。',
  );
  lines.push('');
  mkdirSync(dirname(options.reportFile), { recursive: true });
  writeFileSync(options.reportFile, `${lines.join('\n')}\n`, 'utf8');

  process.stdout.write(
    `[零样本] 字典外错误码 ${targets.length} 个 · 给出建议 ${suggested} 个 · 转人工 ${needsManual} 个\n`,
  );
  process.stdout.write(`[历史样本] 可比对的历史相似样本 ${history.length} 条\n`);
  for (const item of results.slice(0, 5)) {
    process.stdout.write(
      `  · ${item.raw_code}（${item.interface_code}）→ ${item.status}` +
        `${item.category ? ` ${item.category}` : ''}${item.manual_reason ? ` · ${item.manual_reason}` : ''}\n`,
    );
  }
  process.stdout.write(`[台账] 候选记录 ${ledger.countErrorCodeCandidates()} 条 · 已确认 ${ledger.countErrorCodeCandidates('confirmed')} 条\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.outFile)}\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.reportFile)}\n`);
  process.stdout.write(
    '[边界] 建议需人工确认后才写回错误码字典候选：npm run zeroshot -- --confirm <错误码> --category <类别码> --by <确认人>\n',
  );

  ledger.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`未知错误码归类失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
