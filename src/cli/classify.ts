#!/usr/bin/env node
/**
 * 影响面分类（归属索引引擎⑧）：归属结论 ⇒ 五档影响面判定 + 补发三闸 + 「该找谁」。
 *
 * 这是**运维排障通道**的一条子命令：把台账里已归属的事件逐条分类，
 * 产出《接口故障影响面清单》的分类部分（任务 16 负责导出 CSV/JSON 的完整列）。
 *
 * ```
 *   归因台账 data/attribution.sqlite
 *        │
 *        ├─ 事件 + 归属边 + 事件判定（归属索引引擎①–⑦ 的产出）
 *        ├─ HIS 只读视图快照 --orders（生产路径是 SQL 直连；本命令读文件用于离线重放与演练）
 *        │
 *   npm run classify -- --orders tests/samples/his-view/orders-snapshot.json
 *        │
 *        ├─ 硬规则 R1–R4 守门（一票否决）
 *        ├─ 落地状态判定（已落地 / 在途 / 尚未落地 / 已终结 / 未知）
 *        ├─ 补发三闸（幂等键 / 已投递 / 版本）
 *        └─ 五档判定 + 「该找谁」说明
 * ```
 *
 * 用法：
 *   node src/cli/classify.ts [--orders <file.json>] [--db <file>] [--out <file>]
 *                           [--draft-version <event_fp>:<version>] [--limit <n>]
 *
 * `--orders` 给的是 **HIS 只读视图快照**（`{ "<业务单号>": { status, updated_at, ... } }`）；
 * 不给则全部按「状态未知」处理 —— 查不到状态就不据此补发。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyLedgerEvents,
  type OrderSnapshotRow,
} from '../core/attribution/classify-ledger.ts';
import { InterfaceRegistry } from '../core/fingerprint/interface-registry.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface ClassifyOptions {
  ordersFile?: string | undefined;
  dbFile: string;
  outFile: string;
  draftVersions: Map<string, string>;
  limit: number;
}

function parseArgs(argv: readonly string[]): ClassifyOptions {
  const options: ClassifyOptions = {
    ordersFile: undefined,
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    outFile: join(PROJECT_ROOT, 'out/impact-classification.json'),
    draftVersions: new Map(),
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
    if (arg === '--orders') options.ordersFile = resolve(next());
    else if (arg === '--db') options.dbFile = resolve(next());
    else if (arg === '--out') options.outFile = resolve(next());
    else if (arg === '--limit') options.limit = Number.parseInt(next(), 10);
    else if (arg === '--draft-version') {
      const raw = next();
      const at = raw.indexOf(':');
      if (at <= 0) throw new Error(`--draft-version 格式应为 <event_fp>:<version>，收到 ${raw}`);
      options.draftVersions.set(raw.slice(0, at), raw.slice(at + 1));
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/classify.ts [--orders <file.json>] [--db <file>] [--out <file>] ' +
          '[--draft-version <event_fp>:<version>] [--limit <n>]\n',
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

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const orders = readOrders(options.ordersFile);
  const registry = await InterfaceRegistry.load();
  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);

  // 判定逻辑在 core（src/core/attribution/classify-ledger.ts）——
  // CLI、桌面窗口、测试夹具调**同一个函数**，判定口径只有一份。
  const classified = await classifyLedgerEvents({
    ledger,
    orders,
    registry,
    limit: options.limit,
    draftVersions: options.draftVersions,
  });
  const items = classified.items;
  const counters = classified.counters;
  const gateFailures = classified.gate_failures;
  const resendBlocked = classified.resend_blocked;

  const payload = {
    generated_at: new Date().toISOString(),
    orders_source: options.ordersFile ?? '(未提供：全部按状态未知处理)',
    counters,
    gate_failures: gateFailures,
    resend_blocked: resendBlocked,
    items,
  };
  mkdirSync(dirname(options.outFile), { recursive: true });
  writeFileSync(options.outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  process.stdout.write(
    `[分类] 事件 ${items.length} 条 · 已了结 ${counters.settled ?? 0} · 待处理 ${counters.queued ?? 0} · ` +
      `需补发 ${counters.needs_resend ?? 0} · 无主 ${counters.orphan ?? 0} · 拒判 ${counters.reject ?? 0}\n`,
  );
  const gateText = Object.entries(gateFailures)
    .map(([rule, count]) => `${rule} ${count}`)
    .join(' · ');
  process.stdout.write(`[守门] 硬规则未过：${gateText || '无'}\n`);
  process.stdout.write(`[补发] 三闸拦截 ${resendBlocked.length} 条（不生成补发动作，只给「该找谁」）\n`);
  for (const line of resendBlocked.slice(0, 5)) process.stdout.write(`  · ${line}\n`);
  process.stdout.write(`[台账] ${relative(PROJECT_ROOT, options.dbFile)}（驱动 ${opened.driverName}）\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.outFile)}\n`);

  ledger.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`分类失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
