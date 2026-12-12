#!/usr/bin/env node
/**
 * 增量重算（归属索引引擎⑦）：业务单据状态变更 ⇒ 归属边失效标记 ⇒ 逐条重算 ⇒ 变更审计留痕。
 *
 * 这是**运维排障通道**的一条子命令，供夜间批量失败后的批量重算使用：
 *
 * ```
 *   HIS 只读视图快照（前）
 *        │
 *   HIS 只读视图快照（后）── diff ──▶ 状态变更清单
 *        │
 *   npm run recompute -- --changes <变更清单.json> --snapshot <HIS 视图快照.json>
 *        │
 *        ├─ 标脏：命中该业务单号的归属边标记为「待重算」
 *        ├─ 重算：逐条重新判定（受有界队列保护，溢出落盘不丢）
 *        └─ 留痕：结论变了写变更审计；已派单的工单不自动改写，只提示人工跟单
 * ```
 *
 * 用法：
 *   node src/cli/recompute.ts --changes <file.json> [--snapshot <file.json>] [--db <file>] [--out <file>]
 *
 * `--changes` 接受两种形态（等价）：
 *   1. 状态变更清单：`[{ business_key, trigger, previous_status, current_status, changed_at, new_business_key? }]`
 *   2. HIS 视图快照：`{ "<业务单号>": { business_key, status, updated_at, ... } }`
 *      —— 此时用 `--before <file.json>` 给变更前的快照，由程序自行 diff。
 *
 * `--snapshot` 给出**当前**的单据状态（生产路径是 SQL 直连 HIS 只读视图；
 * 本命令读文件用于夜间批量重算的离线重放与演练）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RecomputeEngine,
  classifyTrigger,
  detectStatusChanges,
  type HisOrderState,
  type OrderStatusChange,
} from '../core/attribution/recompute.ts';
import { Ledger, openLedger } from '../ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface RecomputeOptions {
  changesFile: string;
  beforeFile?: string | undefined;
  snapshotFile?: string | undefined;
  dbFile: string;
  outFile: string;
}

function parseArgs(argv: readonly string[]): RecomputeOptions {
  const options: RecomputeOptions = {
    changesFile: '',
    dbFile: join(PROJECT_ROOT, 'data/attribution.sqlite'),
    outFile: join(PROJECT_ROOT, 'out/recompute-report.json'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--changes') options.changesFile = resolve(next());
    else if (arg === '--before') options.beforeFile = resolve(next());
    else if (arg === '--snapshot') options.snapshotFile = resolve(next());
    else if (arg === '--db') options.dbFile = resolve(next());
    else if (arg === '--out') options.outFile = resolve(next());
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node src/cli/recompute.ts --changes <file.json> [--before <file.json>] ' +
          '[--snapshot <file.json>] [--db <file>] [--out <file>]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (options.changesFile === '') throw new Error('必须指定 --changes <file.json>');
  return options;
}

/** 读一个 JSON 文件。 */
function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** 把快照文件解析成单据状态数组。 */
function parseSnapshot(raw: unknown): HisOrderState[] {
  const entries: HisOrderState[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) entries.push(item as HisOrderState);
    return entries;
  }
  if (raw && typeof raw === 'object') {
    for (const [business_key, value] of Object.entries(raw as Record<string, unknown>)) {
      const state = value as Partial<HisOrderState>;
      entries.push({
        business_key: state.business_key ?? business_key,
        status: state.status ?? '',
        updated_at: state.updated_at ?? '',
        dept: state.dept,
        amount: state.amount,
        interface_code: state.interface_code,
        supersedes: state.supersedes,
      });
    }
    return entries;
  }
  throw new Error('快照文件格式不对：应为数组或「单号 → 单据状态」对象');
}

/** 把状态变更清单读出来。 */
function parseChanges(raw: unknown): OrderStatusChange[] {
  if (!Array.isArray(raw)) throw new Error('变更清单格式不对：应为 JSON 数组');
  return raw.map((item) => {
    const change = item as Partial<OrderStatusChange>;
    if (!change.business_key) throw new Error('变更清单里有一条缺 business_key');
    return {
      business_key: change.business_key,
      trigger: change.trigger ?? classifyTrigger(change.current_status),
      previous_status: change.previous_status,
      current_status: change.current_status,
      changed_at: change.changed_at ?? new Date().toISOString(),
      new_business_key: change.new_business_key,
    };
  });
}

/** 快照来源：按单号查状态；查无此单返回 undefined。 */
class SnapshotOrderSource {
  readonly id = 'his-view';

  private readonly states: Map<string, HisOrderState>;

  constructor(states: readonly HisOrderState[]) {
    this.states = new Map(states.map((state) => [state.business_key, state]));
  }

  async fetchOrder(business_key: string): Promise<HisOrderState | undefined> {
    return this.states.get(business_key);
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const raw = readJson(options.changesFile);

  let changes: OrderStatusChange[];
  let states: HisOrderState[] = [];
  if (Array.isArray(raw)) {
    changes = parseChanges(raw);
  } else {
    // 快照形态：需要 --before 才能 diff 出变更。
    const after = parseSnapshot(raw);
    if (!options.beforeFile) {
      throw new Error('给了快照形态的 --changes；还需要 --before <file.json> 才能比对出状态变更');
    }
    const before = parseSnapshot(readJson(options.beforeFile));
    changes = detectStatusChanges(before, after);
    states = after;
  }
  if (options.snapshotFile) states = parseSnapshot(readJson(options.snapshotFile));

  const opened = await openLedger(options.dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);

  const engine = new RecomputeEngine(ledger, new SnapshotOrderSource(states), {
    pending: ledger,
    metrics: ledger,
  });
  const result = await engine.recomputeBatch(changes);

  const payload = {
    generated_at: new Date().toISOString(),
    counters: result.counters,
    marks: result.marks,
    outcomes: result.outcomes,
    alerts: result.alerts,
    backpressure: {
      capacity: result.backpressure.capacity,
      depth: result.backpressure.depth,
      dropped: result.backpressure.dropped,
      spilled: result.backpressure.spilled,
    },
  };
  mkdirSync(dirname(options.outFile), { recursive: true });
  writeFileSync(options.outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  const c = result.counters;
  process.stdout.write(
    `[重算] 状态变更 ${c.changes} 条 · 标脏 ${c.marked} 条 · 未命中归属边 ${c.unaffected} 条 · ` +
      `重算 ${c.recomputed} 条\n`,
  );
  process.stdout.write(
    `[结论] 变化 ${c.changed} 条 · 未变 ${c.unchanged} 条 · 需人工跟单 ${c.follow_up} 条 · ` +
      `HIS 不可用 ${c.source_unavailable} 条 · 变更审计 ${c.audits} 条\n`,
  );
  process.stdout.write(
    `[背压] 容量 ${result.backpressure.capacity} · 溢出落盘 ${result.backpressure.spilled} · ` +
      `丢弃 ${result.backpressure.dropped}（恒为 0）\n`,
  );
  process.stdout.write(`[台账] ${relative(PROJECT_ROOT, options.dbFile)}（驱动 ${opened.driverName}）\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.outFile)}\n`);

  ledger.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`重算失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
