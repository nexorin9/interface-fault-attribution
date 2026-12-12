#!/usr/bin/env node
/**
 * 失败步定位（判定内核 v2 · 任务 21）：「这笔单错在哪一环」。
 *
 * 这是**运维排障通道**的一条子命令：把归因台账里已归属的事件逐条定位到
 * 接口调用链的具体环节（连接 / 鉴权 / 报文组装 / 发送 / 应答解析 / 落库），
 * 产出一份带**规则编号与依据**的定位报告。
 *
 * ```
 *   归因台账 data/attribution.sqlite
 *        │
 *        ├─ 事件 + 证据行（归属索引引擎①–⑦ 的产出）
 *        │
 *   npm run locate
 *        │
 *        ├─ 确定性规则（错误码语义表 → 特征表 → 日志正文特征）
 *        ├─ 置信度分层（高 / 中 / 低 / 待人工）
 *        └─ 失败步定位报告 out/failure-step-report.md
 * ```
 *
 * **本命令只跑确定性侧**（不调模型、不需要凭据）：它是「查错误码字典 +
 * 全文 grep」的替代品 —— 现在信息科是人工翻字典、翻日志正文。
 * 规则 × 模型**互印**的那一档（置信度「高」）由 `npm run verdict` 跑
 * （判定内核 v1 的入口，内部已接上 v2 的失败步定位）。
 *
 * 用法：
 *   node src/cli/locate.ts [--db <file>] [--out <file.md>] [--event <event_fp>]
 *                          [--limit <n>] [--json]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyConfidenceTier,
  CONFIDENCE_TIER_LABELS,
  FAILURE_STAGE_LABELS,
  locateFailureStep,
  type StepLocation,
} from '../core/attribution/locate-step.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface LocateOptions {
  dbFile: string;
  outFile: string;
  eventFp?: string | undefined;
  limit: number;
  json: boolean;
}

function parseArgs(argv: readonly string[]): LocateOptions {
  const options: LocateOptions = {
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    outFile: join(PROJECT_ROOT, 'out/failure-step-report.md'),
    eventFp: undefined,
    limit: 200,
    json: false,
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
    else if (arg === '--event') options.eventFp = next();
    else if (arg === '--limit') options.limit = Number.parseInt(next(), 10);
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/locate.ts [--db <file>] [--out <file.md>] ' +
          '[--event <event_fp>] [--limit <n>] [--json]\n',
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

/** 一行定位结果。 */
interface LocateRow {
  event_fp: string;
  interface_code: string;
  /** 归属状态：已定位 / 歧义 / 无主 / 待复核。 */
  attribution: string;
  business_key: string;
  stage: string;
  stage_label: string;
  tier: string;
  tier_label: string;
  rule_id: string;
  confidence: number;
  basis: string[];
  requires_manual_review: boolean;
  blocks_resend: boolean;
  /** 结论三件套是否齐备。 */
  triple_ok: boolean;
  /** 三件套缺了哪几件。 */
  triple_missing: string[];
  summary: string;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);

  const eventRows = options.eventFp
    ? [{ event_fp: options.eventFp }]
    : opened.driver.all<{ event_fp: string }>(
        'SELECT event_fp FROM events ORDER BY occurred_at LIMIT ?',
        [options.limit],
      );

  const rows: LocateRow[] = [];
  const stageCount = new Map<string, number>();
  const tierCount = new Map<string, number>();

  for (const row of eventRows) {
    const event = ledger.getEvent(row.event_fp);
    if (!event) continue;
    const keys = ledger.listBusinessKeysByEventFp(row.event_fp);
    const state = ledger.getEventState(row.event_fp);
    const routeVerdict = state?.verdict ?? 'orphan';

    // 归属状态照实写：歧义就写歧义（带候选），无主就写无主 ——
    // 「有候选」不等于「已归属」，报告里不能把两者混成「无主」。
    let attribution: string;
    let businessKey: string;
    if (routeVerdict === 'settled' && keys[0] !== undefined) {
      attribution = '已定位';
      businessKey = keys[0];
    } else if (routeVerdict === 'ambiguous') {
      attribution = `歧义（候选 ${event.business_keys.length} 个）`;
      businessKey = event.business_keys.join(' / ');
    } else if (routeVerdict === 'orphan') {
      attribution = '无主';
      businessKey = '';
    } else {
      attribution = `待复核（${routeVerdict}）`;
      businessKey = keys[0] ?? '';
    }

    // 失败步是**接口调用**层面的事，与「这笔单归给谁」无关 ——
    // 所以歧义与无主的事件照样定位；但归属没定 ⇒ 结论三件套不齐 ⇒ 不能出结论单。
    const location: StepLocation = locateFailureStep({
      event,
      business_key: routeVerdict === 'settled' ? businessKey : undefined,
    });
    const effect = applyConfidenceTier(location);
    const requiresManual = effect.requires_manual || !location.triple.ok;

    stageCount.set(location.stage, (stageCount.get(location.stage) ?? 0) + 1);
    tierCount.set(
      location.confidence_tier,
      (tierCount.get(location.confidence_tier) ?? 0) + 1,
    );

    rows.push({
      event_fp: event.event_fp,
      interface_code: event.interface_code,
      attribution,
      business_key: businessKey,
      stage: location.stage,
      stage_label: FAILURE_STAGE_LABELS[location.stage],
      tier: location.confidence_tier,
      tier_label: CONFIDENCE_TIER_LABELS[location.confidence_tier],
      rule_id: location.rule_id ?? '（未命中）',
      confidence: location.confidence,
      basis: location.basis,
      requires_manual_review: requiresManual,
      blocks_resend: effect.blocks_resend,
      triple_ok: location.triple.ok,
      triple_missing: location.triple.missing,
      summary: location.summary,
    });
  }

  const manual = rows.filter((row) => row.requires_manual_review).length;
  const blocked = rows.filter((row) => row.blocks_resend).length;

  const payload = {
    generated_at: new Date().toISOString(),
    db: relative(PROJECT_ROOT, options.dbFile),
    counters: {
      events: rows.length,
      by_stage: Object.fromEntries(stageCount),
      by_tier: Object.fromEntries(tierCount),
      requires_manual_review: manual,
      blocks_resend: blocked,
    },
    rows,
  };

  mkdirSync(dirname(options.outFile), { recursive: true });
  if (options.json) {
    writeFileSync(options.outFile.replace(/\.md$/, '.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  // Markdown 报告：逐条一行，失败步 + 单号 + 依据行三件套齐备。
  const lines: string[] = [];
  lines.push('# 接口故障 · 失败步定位报告');
  lines.push('');
  lines.push(`生成时间：${payload.generated_at}`);
  lines.push(`台账：\`${payload.db}\`（驱动 ${opened.driverName}）`);
  lines.push('');
  lines.push(
    `事件 ${rows.length} 条 · 需人工 ${manual} 条 · 因定位把握不足而拦下补发 ${blocked} 条`,
  );
  lines.push('');
  lines.push('## 失败步分布');
  lines.push('');
  lines.push('| 失败步 | 事件数 | 说明 |');
  lines.push('|------|--------|------|');
  for (const [stage, count] of [...stageCount.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`| ${stage} | ${count} | ${FAILURE_STAGE_LABELS[stage as keyof typeof FAILURE_STAGE_LABELS]} |`);
  }
  lines.push('');
  lines.push('## 逐条定位');
  lines.push('');
  lines.push('| 事件指纹 | 接口编码 | 归属 | 业务单号 | 失败步 | 分层 | 规则 | 置信度 | 需人工 | 三件套 | 依据 |');
  lines.push('|----------|----------|------|----------|--------|------|------|--------|--------|--------|------|');
  for (const row of rows) {
    const basis = row.basis.join(' / ').replace(/\|/g, '\\|');
    lines.push(
      `| ${row.event_fp} | ${row.interface_code} | ${row.attribution} | ${row.business_key || '—'} | ${row.stage} | ` +
        `${row.tier_label} | ${row.rule_id} | ${row.confidence.toFixed(2)} | ` +
        `${row.requires_manual_review ? '是' : '否'} | ` +
        `${row.triple_ok ? '齐备' : `缺 ${row.triple_missing.join('/')}`} | ${basis} |`,
    );
  }
  lines.push('');
  writeFileSync(options.outFile, `${lines.join('\n')}\n`, 'utf8');

  process.stdout.write(
    `[定位] 事件 ${rows.length} 条 · 需人工 ${manual} 条 · 拦下补发 ${blocked} 条\n`,
  );
  const tierLine = [...tierCount.entries()]
    .map(([tier, count]) => `${CONFIDENCE_TIER_LABELS[tier as keyof typeof CONFIDENCE_TIER_LABELS]} ${count}`)
    .join(' · ');
  process.stdout.write(`[分层] ${tierLine}\n`);
  for (const [stage, count] of [...stageCount.entries()].sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  · ${stage}：${count} 条\n`);
  }
  for (const row of rows.slice(0, 5)) {
    process.stdout.write(
      `  · ${row.event_fp} ${row.interface_code} → ${row.stage}（${row.tier_label} · ${row.rule_id}）` +
        `${row.requires_manual_review ? ' · 转人工' : ''}\n`,
    );
  }
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.outFile)}\n`);
  if (options.json) {
    process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.outFile.replace(/\.md$/, '.json'))}\n`);
  }
  process.stdout.write(
    '[说明] 本命令只跑确定性侧（错误码语义表 → 特征表 → 日志正文特征）；' +
      '规则与模型互印的那一档由 npm run verdict 跑。\n',
  );

  // 置信度分层只用于人工分流，不改写事件状态机 —— 这里显式说明，避免误读。
  process.stdout.write('[边界] 定位结论不改写事件状态机，需人工的分流由值班岗在台账里确认。\n');

  ledger.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`失败步定位失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
