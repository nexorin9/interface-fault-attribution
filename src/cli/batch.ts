#!/usr/bin/env node
/**
 * 夜间批量失败成批归因与合并成单（归属索引引擎⑩）。
 *
 * 这是**运维排障通道**的一条子命令：把归因台账里的失败事件按
 * 「接口编码 + 归一化错误码 + 时间窗分桶」聚成同因簇，逐笔列出受影响业务单号
 * 与各自的证据行，产出一张簇级结论单，而不是让值班工程师一夜开几百张工单。
 *
 * ```
 *   归因台账 data/attribution.sqlite（事件 + 归属边 + 事件判定）
 *        │
 *        ├─ 可选：影响面分类结果 out/impact-classification.json（任务 13 产出）
 *        │
 *   npm run batch -- [--classification out/impact-classification.json]
 *        │
 *        ├─ 同因聚簇（聚簇键 = 接口编码 + 归一化错误码 + 时间窗分桶）
 *        ├─ 簇级结论单（逐笔业务单号 + 逐条证据锚点）
 *        ├─ 待派单计划（出站字段按 spec.md §2.3 规范逐字段列出）
 *        └─ 簇与派单台账落本机 SQLite
 * ```
 *
 * **本命令不出站**：真正的 ITSM 写回由出站客户端承担（任务 30），
 * 这里只产出**待派单计划**（字段与线上一致），以及簇级幂等键。
 *
 * 用法：
 *   node src/cli/batch.ts [--db <file>] [--classification <file.json>]
 *                          [--out <file.json>] [--md <file.md>]
 *                          [--plan <file.json>] [--bucket-seconds <n>] [--limit <n>]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildClusters,
  renderClusterSheetMarkdown,
  toBatchMember,
  type BatchMember,
  type MemberClassification,
} from '../core/attribution/batch.ts';
import { InterfaceRegistry } from '../core/fingerprint/interface-registry.ts';
import type { RouteVerdict, VerdictKind } from '../core/types.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface BatchOptions {
  dbFile: string;
  classificationFile?: string | undefined;
  outFile: string;
  mdFile: string;
  planFile: string;
  bucketSeconds: number;
  limit: number;
}

function parseArgs(argv: readonly string[]): BatchOptions {
  const options: BatchOptions = {
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    classificationFile: undefined,
    outFile: join(PROJECT_ROOT, 'out/batch-clusters.json'),
    mdFile: join(PROJECT_ROOT, 'out/batch-cluster-sheets.md'),
    planFile: join(PROJECT_ROOT, 'out/batch-dispatch-plan.json'),
    bucketSeconds: 60,
    limit: 5000,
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
    else if (arg === '--classification') options.classificationFile = resolve(next());
    else if (arg === '--out') options.outFile = resolve(next());
    else if (arg === '--md') options.mdFile = resolve(next());
    else if (arg === '--plan') options.planFile = resolve(next());
    else if (arg === '--bucket-seconds') options.bucketSeconds = Number.parseInt(next(), 10);
    else if (arg === '--limit') options.limit = Number.parseInt(next(), 10);
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/batch.ts [--db <file>] [--classification <file.json>] ' +
          '[--out <file.json>] [--md <file.md>] [--plan <file.json>] ' +
          '[--bucket-seconds <n>] [--limit <n>]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!Number.isInteger(options.bucketSeconds) || options.bucketSeconds < 1) {
    throw new Error(`--bucket-seconds 非法：${options.bucketSeconds}（须为 ≥1 的整数秒）`);
  }
  if (!Number.isInteger(options.limit) || options.limit < 1) {
    throw new Error(`--limit 非法：${options.limit}（须为 ≥1 的整数）`);
  }
  return options;
}

/** 读影响面分类结果（任务 13 的产物），按事件指纹索引。 */
function readClassifications(file: string | undefined): Map<string, MemberClassification> {
  const map = new Map<string, MemberClassification>();
  if (!file) return map;
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  const items =
    raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)
      ? ((raw as { items: unknown[] }).items)
      : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const eventFp = typeof record['event_fp'] === 'string' ? record['event_fp'] : '';
    if (eventFp === '') continue;
    const verdict = typeof record['verdict'] === 'string' ? (record['verdict'] as VerdictKind) : 'queued';
    const resendToken =
      typeof record['resend_token'] === 'string' ? (record['resend_token'] as string) : undefined;
    map.set(eventFp, {
      verdict,
      resend_allowed: record['resend_allowed'] === true,
      resend_token: resendToken,
    });
  }
  return map;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const classifications = readClassifications(options.classificationFile);
  const registry = await InterfaceRegistry.load();
  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);

  const names: Record<string, string> = {};
  const owners: Record<string, string> = {};
  for (const entry of registry.entries()) {
    names[entry.code] = entry.name;
    if (entry.owner) owners[entry.code] = entry.owner;
  }

  const eventRows = opened.driver.all<{ event_fp: string }>(
    'SELECT event_fp FROM events ORDER BY occurred_at LIMIT ?',
    [options.limit],
  );

  const members: BatchMember[] = [];
  for (const row of eventRows) {
    const event = ledger.getEvent(row.event_fp);
    if (!event) continue;
    const state = ledger.getEventState(row.event_fp);
    const verdict = (state?.verdict ?? 'orphan') as RouteVerdict;
    const keys = ledger.listBusinessKeysByEventFp(event.event_fp);
    members.push(
      toBatchMember(event, {
        verdict,
        business_key: verdict === 'settled' ? keys[0] : undefined,
        classification: classifications.get(event.event_fp),
      }),
    );
  }

  const clusters = buildClusters(members, {
    bucket_seconds: options.bucketSeconds,
    interface_names: names,
    interface_owners: owners,
  });

  // ── 簇与派单台账落本机 SQLite ─────────────────────────────────────────
  const now = new Date().toISOString();
  for (const cluster of clusters) {
    ledger.writeFailureCluster({
      cluster_fp: cluster.cluster_fp,
      interface_code: cluster.conclusion.interface_code,
      normalized_error_code: cluster.conclusion.normalized_error_code,
      time_bucket: cluster.key.time_bucket,
      bucket_seconds: cluster.bucket_seconds,
      size: cluster.size,
      settled_count: cluster.settled_count,
      affected_keys: cluster.conclusion.affected_business_keys,
      sheet: cluster.conclusion,
      now,
    });
  }

  // ── 产物 1：簇结构（JSON）──────────────────────────────────────────────
  const payload = {
    generated_at: now,
    bucket_seconds: options.bucketSeconds,
    classification_source: options.classificationFile ?? '(未提供：簇内不挂五分类分布)',
    counters: {
      events: members.length,
      clusters: clusters.length,
      clustered_events: clusters.reduce((sum, cluster) => sum + cluster.size, 0),
      affected_business_keys: clusters.reduce(
        (sum, cluster) => sum + cluster.conclusion.affected_business_keys.length,
        0,
      ),
      unattributed: clusters.reduce((sum, cluster) => sum + cluster.unattributed_members.length, 0),
      dispatched_clusters: ledger.countClusterDispatches(),
    },
    clusters: clusters.map((cluster) => ({
      cluster_fp: cluster.cluster_fp,
      key: cluster.key,
      size: cluster.size,
      settled_count: cluster.settled_count,
      members: cluster.members.map((member) => ({
        event_fp: member.event_fp,
        business_key: member.business_key ?? null,
        verdict: member.verdict,
        occurred_at: member.occurred_at,
        evidence_locators: member.evidence_refs.map((ref) => ref.locator),
      })),
      conclusion: cluster.conclusion,
    })),
  };
  mkdirSync(dirname(options.outFile), { recursive: true });
  writeFileSync(options.outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  // ── 产物 2：簇级结论单（Markdown，人工核对用）──────────────────────────
  const md = [
    '# 夜间批量失败 · 同因聚簇结论单',
    '',
    `生成时间：${now}　聚簇键：接口编码 + 归一化错误码 + 时间窗分桶（桶宽 ${options.bucketSeconds}s）`,
    '',
    ...clusters.map((cluster) => `${renderClusterSheetMarkdown(cluster)}\n---\n`),
  ].join('\n');
  mkdirSync(dirname(options.mdFile), { recursive: true });
  writeFileSync(options.mdFile, md, 'utf8');

  // ── 产物 3：待派单计划（出站字段按 spec.md §2.3 逐字段列出）──────────
  const plan = clusters.map((cluster) => ({
    idempotency_key: cluster.cluster_fp,
    endpoint: 'POST {CF_ITSM_BASE_URL}/api/v1/tickets',
    body: {
      event_fp: cluster.cluster_fp,
      interface_code: cluster.conclusion.interface_code,
      affected_business_keys: cluster.conclusion.affected_business_keys,
      verdicts: cluster.conclusion.affected_items.map((item) => ({
        business_key: item.business_key,
        verdict: item.verdict,
        basis: item.evidence_locators,
        evidence_ref: item.evidence_locators,
      })),
      conclusion: cluster.conclusion.conclusion,
      suggested_action: cluster.conclusion.suggested_action,
      confirmed_by: '(提交前必须由人工填写)',
    },
    dispatched: ledger.getClusterDispatch(cluster.cluster_fp)?.ticket_id ?? null,
  }));
  mkdirSync(dirname(options.planFile), { recursive: true });
  writeFileSync(options.planFile, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');

  // ── 终端回显 ──────────────────────────────────────────────────────────
  const multi = clusters.filter((cluster) => cluster.size > 1);
  process.stdout.write(
    `[聚簇] 事件 ${members.length} 条 · 同因簇 ${clusters.length} 个（其中多笔簇 ${multi.length} 个）· ` +
      `受影响业务单号 ${payload.counters.affected_business_keys} 笔 · 未定位 ${payload.counters.unattributed} 笔\n`,
  );
  for (const cluster of clusters.slice(0, 5)) {
    process.stdout.write(
      `  · ${cluster.cluster_fp} ${cluster.conclusion.interface_code} / ${cluster.conclusion.normalized_error_code} · ` +
        `${cluster.size} 笔 · 影响 ${cluster.conclusion.affected_business_keys.length} 笔 · ` +
        `${cluster.conclusion.time_window.start} ~ ${cluster.conclusion.time_window.end}\n`,
    );
  }
  if (clusters.length > 5) process.stdout.write(`  · …（其余 ${clusters.length - 5} 个簇见产物文件）\n`);
  process.stdout.write(`[台账] ${relative(PROJECT_ROOT, options.dbFile)}（驱动 ${opened.driverName}）· 簇 ${ledger.countFailureClusters()} 个\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.outFile)}\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.mdFile)}\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.planFile)}（待派单计划；实际写回由 ITSM 出站客户端承担）\n`);

  ledger.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`聚簇失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
