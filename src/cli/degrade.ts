#!/usr/bin/env node
/**
 * 降级规则对账（归属索引引擎⑨）：模型不可达时的确定性退路。
 *
 * 这是**运维排障通道**的一条子命令。当判定内核（模型）不可达 ——
 * 端点连不上、超时、5xx、凭据失效、结构化输出重试后仍不合法 ——
 * 系统不能瘫掉，也不能靠猜。这条命令跑的就是那条退路：
 *
 * ```
 *   归因台账 data/attribution.sqlite
 *        │  （已归属、路由判定为 settled 的事件 —— 本该走模型的那批）
 *        ├─ 网关侧字段：从失败日志行里读出 biz= / iface= / amount= / dept= / msg=
 *        ├─ HIS 侧字段：只读视图快照 --orders（生产路径是 SQL 直连 CF_HIS_DSN）
 *        │
 *   npm run degrade -- --reason MODEL_TIMEOUT
 *        │
 *        ├─ 错误码字典 → 该比哪些字段（业务单号 / 接口编码 / 状态档 / 金额 / 科室）
 *        ├─ 两侧逐字段对账 → 差异清单
 *        ├─ 降级结论：一律「待人工判读」，不产出可执行动作
 *        └─ 降级闸门：降级态事件禁止进入提交路径（服务端二次拦截）
 * ```
 *
 * 用法：
 *   node src/cli/degrade.ts [--db <file>] [--orders <file.json>] [--reason <code>]
 *                           [--out <file.json>] [--report <file.md>] [--limit <n>]
 *
 * `--reason` 是**降级原因**（`MODEL_UNREACHABLE` / `MODEL_TIMEOUT` /
 * `MODEL_SERVER_ERROR` / `MODEL_AUTH_INVALID` / `MODEL_SCHEMA_INVALID`），
 * 默认 `MODEL_TIMEOUT`。
 *
 * `--orders` 给的是 **HIS 只读视图快照**（`{ "<业务单号>": { status, dept, amount, ... } }`）；
 * 不给则 HIS 侧一律按「取不到」处理 —— 差异清单会如实记成「HIS 侧缺该字段」，
 * 不会把「没查」写成「查不到」。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveOwnerRole } from '../core/attribution/classify.ts';
import { InterfaceRegistry } from '../core/fingerprint/interface-registry.ts';
import {
  assertSubmittable,
  checkDegradeGate,
  degradeEvents,
  DEGRADE_REASONS,
  DEGRADE_REASON_LABELS,
  DEGRADE_STATES,
  defaultDueMinutes,
  extractGatewayFields,
  type DegradeInput,
  type DegradeReason,
  type GatewaySideFields,
  type HisSideFields,
  toRuntimeMetricRows,
} from '../core/rules/degrade.ts';
import type { RouteVerdict } from '../core/types.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface DegradeOptions {
  dbFile: string;
  ordersFile?: string | undefined;
  reason: DegradeReason;
  outFile: string;
  reportFile: string;
  limit: number;
}

const REASON_CODES = Object.values(DEGRADE_REASONS) as DegradeReason[];

function parseArgs(argv: readonly string[]): DegradeOptions {
  const options: DegradeOptions = {
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    ordersFile: undefined,
    reason: DEGRADE_REASONS.MODEL_TIMEOUT,
    outFile: join(PROJECT_ROOT, 'out/degradation-report.json'),
    reportFile: join(PROJECT_ROOT, 'out/degradation-diff.md'),
    limit: 200,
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
    else if (arg === '--orders') options.ordersFile = resolve(next());
    else if (arg === '--reason') {
      const raw = next().toUpperCase();
      if (!REASON_CODES.includes(raw as DegradeReason)) {
        throw new Error(`--reason 非法：${raw}（可选：${REASON_CODES.join(' / ')}）`);
      }
      options.reason = raw as DegradeReason;
    } else if (arg === '--out') options.outFile = resolve(next());
    else if (arg === '--report') options.reportFile = resolve(next());
    else if (arg === '--limit') options.limit = Number.parseInt(next(), 10);
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/degrade.ts [--db <file>] [--orders <file.json>] ' +
          '[--reason <code>] [--out <file.json>] [--report <file.md>] [--limit <n>]\n',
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

/** HIS 只读视图快照的一行。 */
interface OrderSnapshotRow {
  status?: string;
  updated_at?: string;
  dept?: string;
  amount?: number;
  interface_code?: string;
}

/** 读 HIS 只读视图快照。 */
function readOrders(file: string | undefined): Map<string, OrderSnapshotRow> {
  const map = new Map<string, OrderSnapshotRow>();
  if (!file) return map;
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (!raw || typeof raw !== 'object') throw new Error('单据状态快照格式不对：应为「单号 → 状态」对象');
  for (const [business_key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (business_key.startsWith('_')) continue;
    map.set(business_key, (value ?? {}) as OrderSnapshotRow);
  }
  return map;
}

/** 把网关侧的多个证据行合并成一份字段表。 */
function gatewayFieldsFrom(event: { evidence_refs: { snippet: string }[] }): GatewaySideFields {
  const merged: GatewaySideFields = {};
  for (const ref of event.evidence_refs) {
    const fields = extractGatewayFields(ref.snippet);
    if (merged.business_key === undefined) merged.business_key = fields.business_key;
    if (merged.interface_code === undefined) merged.interface_code = fields.interface_code;
    if (merged.amount === undefined) merged.amount = fields.amount;
    if (merged.dept === undefined) merged.dept = fields.dept;
    if (merged.status === undefined) merged.status = fields.status;
  }
  return merged;
}

/** 差异清单的 Markdown 片段。 */
function renderReport(
  payload: {
    generated_at: string;
    degrade_reason: DegradeReason;
    orders_source: string;
    counters: Record<string, number>;
    metrics: Record<string, unknown>;
  },
  conclusions: readonly {
    event_fp: string;
    interface_code: string;
    business_key?: string | undefined;
    matched_code: string;
    matched_describe: string;
    diff_count: number;
    reason: string;
    basis: string[];
    diffs: readonly {
      label: string;
      kind: string;
      gateway_value: string;
      his_value: string;
      message: string;
    }[];
  }[],
): string {
  const lines: string[] = [];
  lines.push('# 降级规则对账 · 差异清单');
  lines.push('');
  lines.push(`- 生成时刻：${payload.generated_at}`);
  lines.push(`- 降级原因：${DEGRADE_REASON_LABELS[payload.degrade_reason]}`);
  lines.push(`- HIS 侧数据来源：${payload.orders_source}`);
  lines.push(
    `- 本批事件 ${payload.counters.total ?? 0} 条 · 降级 ${payload.counters.degraded ?? 0} 条 · ` +
      `有差异 ${payload.counters.with_diff ?? 0} 条 · 无差异 ${payload.counters.without_diff ?? 0} 条`,
  );
  lines.push('');
  lines.push('> 降级结论一律标「待人工判读」：**不产出补发动作、不自动派单、不推进业务状态**。');
  lines.push('');
  for (const conclusion of conclusions) {
    lines.push(`## ${conclusion.interface_code} · ${conclusion.business_key ?? '(无单号)'}`);
    lines.push('');
    lines.push(`- 事件指纹：\`${conclusion.event_fp}\``);
    lines.push(`- 对账口径：\`${conclusion.matched_code}\` —— ${conclusion.matched_describe}`);
    lines.push(`- 真差异：${conclusion.diff_count} 处`);
    lines.push(`- 结论：${conclusion.reason}`);
    lines.push(`- 依据：${conclusion.basis.map((item) => `\`${item}\``).join('、')}`);
    lines.push('');
    lines.push('| 字段 | 差异 | 网关侧 | HIS 侧 | 说明 |');
    lines.push('|------|------|--------|--------|------|');
    for (const diff of conclusion.diffs) {
      lines.push(
        `| ${diff.label} | ${diff.kind} | ${diff.gateway_value || '（无）'} | ${diff.his_value || '（无）'} | ${diff.message} |`,
      );
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const orders = readOrders(options.ordersFile);
  const registry = await InterfaceRegistry.load();
  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);

  // 本该走模型的那批事件：路由判定为 settled（归属已定，结论还没出）。
  const rows = opened.driver.all<{ event_fp: string; verdict: string }>(
    `SELECT s.event_fp AS event_fp, s.verdict AS verdict
       FROM event_states s
      WHERE s.verdict = 'settled'
      ORDER BY s.updated_at
      LIMIT ?`,
    [options.limit],
  );

  const now = new Date().toISOString();
  const inputs: DegradeInput[] = [];

  for (const row of rows) {
    const event = ledger.getEvent(row.event_fp);
    if (!event) continue;
    const keys = ledger.listBusinessKeysByEventFp(row.event_fp);
    const businessKey = keys[0];
    const lookup = registry.lookup(event.interface_code);
    const owner = lookup.known ? resolveOwnerRole(lookup.entry.owner) : undefined;
    const orderRow = businessKey ? orders.get(businessKey) : undefined;

    const his: HisSideFields = orderRow
      ? {
          business_key: businessKey,
          interface_code: orderRow.interface_code,
          amount: orderRow.amount,
          dept: orderRow.dept,
          status: orderRow.status,
          updated_at: orderRow.updated_at,
        }
      : { business_key: businessKey };

    const dueMinutes = defaultDueMinutes(owner);
    inputs.push({
      event,
      business_key: businessKey,
      route_verdict: row.verdict as RouteVerdict,
      gateway: gatewayFieldsFrom(event),
      his,
      degrade_reason: options.reason,
      degrade_detail: `判定内核（模型）${DEGRADE_REASON_LABELS[options.reason]}，已退回规则对账`,
      owner_role: owner,
      due_at: new Date(Date.parse(now) + dueMinutes * 60_000).toISOString(),
    });
  }

  const batch = degradeEvents(inputs);

  // 落台账：降级记录 + 运行指标（降级比例）。
  ledger.transaction(() => {
    for (const conclusion of batch.conclusions) {
      ledger.writeDegradation({
        event_fp: conclusion.event_fp,
        interface_code: conclusion.interface_code,
        business_key: conclusion.business_key,
        degrade_reason: conclusion.degrade_reason,
        matched_code: conclusion.matched_code,
        matched_fields: JSON.stringify(conclusion.matched_fields),
        diff_count: conclusion.diff_count,
        diffs: JSON.stringify(conclusion.diffs),
        conclusion: conclusion.reason,
        basis: JSON.stringify(conclusion.basis),
        created_at: now,
        updated_at: now,
      });
    }
    for (const metric of toRuntimeMetricRows(batch.metrics, now)) {
      ledger.writeRuntimeMetric(metric);
    }
  });

  // 降级闸门：降级态事件禁止进入提交路径（服务端二次拦截）。
  let blocked = 0;
  const blockedList: string[] = [];
  for (const conclusion of batch.conclusions) {
    const outcome = checkDegradeGate({
      event_fp: conclusion.event_fp,
      degrade_state: DEGRADE_STATES.DEGRADED,
      degrade_reason: conclusion.degrade_reason,
    });
    if (!outcome.blocked) continue;
    blocked += 1;
    try {
      assertSubmittable({
        event_fp: conclusion.event_fp,
        degrade_state: DEGRADE_STATES.DEGRADED,
        degrade_reason: conclusion.degrade_reason,
      });
    } catch (error) {
      blockedList.push(
        `${conclusion.interface_code} / ${conclusion.business_key ?? '(无单号)'}：` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const payload = {
    generated_at: now,
    degrade_reason: options.reason,
    orders_source: options.ordersFile ?? '(未提供：HIS 侧一律按取不到处理)',
    counters: {
      total: batch.counters.total,
      degraded: batch.counters.degraded,
      with_diff: batch.counters.with_diff,
      without_diff: batch.counters.without_diff,
    },
    metrics: {
      total_events: batch.metrics.total_events,
      degraded_events: batch.metrics.degraded_events,
      degrade_ratio: batch.metrics.degrade_ratio,
      diff_total: batch.metrics.diff_total,
      by_reason: batch.metrics.by_reason,
    },
    manual_review: batch.manual_review.map((item) => ({
      event_fp: item.event_fp,
      interface_code: item.interface_code,
      business_key: item.candidate_keys[0] ?? null,
      review_kind: item.review_kind,
      degrade_reason: item.reason_code,
      diff_count: item.diff_count,
      reason: item.reason,
      evidence_locators: item.evidence_locators,
    })),
    conclusions: batch.conclusions,
    submit_blocked: blocked,
    submit_blocked_list: blockedList,
  };

  mkdirSync(dirname(options.outFile), { recursive: true });
  writeFileSync(options.outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  mkdirSync(dirname(options.reportFile), { recursive: true });
  writeFileSync(
    options.reportFile,
    renderReport(payload, batch.conclusions),
    'utf8',
  );

  process.stdout.write(
    `[降级] 原因 ${DEGRADE_REASON_LABELS[options.reason]} · 事件 ${batch.counters.total} 条 · ` +
      `降级 ${batch.counters.degraded} 条 · 有差异 ${batch.counters.with_diff} 条 · ` +
      `无差异 ${batch.counters.without_diff} 条\n`,
  );
  process.stdout.write(
    `[指标] 降级比例 ${(batch.metrics.degrade_ratio * 100).toFixed(1)}% · ` +
      `真差异合计 ${batch.metrics.diff_total} 处 · 已写运行指标\n`,
  );
  process.stdout.write(
    `[闸门] 降级态事件 ${blocked} 条被拦在提交路径之外（提交按钮禁用 + 服务端二次拦截）\n`,
  );
  for (const line of blockedList.slice(0, 5)) process.stdout.write(`  · ${line}\n`);
  process.stdout.write(`[待人工] 降级类待判 ${batch.manual_review.length} 条\n`);
  for (const item of batch.manual_review.slice(0, 5)) {
    process.stdout.write(
      `  · ${item.interface_code} / ${item.candidate_keys[0] ?? '(无单号)'} · 差异 ${item.diff_count ?? 0} 处 · ${item.reason}\n`,
    );
  }
  process.stdout.write(`[台账] ${relative(PROJECT_ROOT, options.dbFile)}（驱动 ${opened.driverName}）\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.outFile)}\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.reportFile)}\n`);

  ledger.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`降级对账失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
