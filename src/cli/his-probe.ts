#!/usr/bin/env node
/**
 * HIS 只读视图探活（取数适配层② · 任务 27）。
 *
 * 这是**运维排障通道**的一条子命令，回答信息科每天问的两句话：
 *
 * 1. 「HIS 只读视图现在能不能用？」—— 探活：连得上吗、视图在吗、列对吗、字符集对吗；
 * 2. 「查不到单据，是单据真没有，还是我根本查不着？」—— 读几行看看。
 *
 * ```
 *   CF_HIS_DSN（凭据位）
 *        │
 *        ├─ 探活：建连 → 库字符集 → 视图列名 → 语义字段映射
 *        │        └─ 失败 ⇒ 明确错误码（连不上 / 字段改名 / 无权限 / 池超时 / 编码）
 *        │
 *        └─ 读行：SELECT（只读）→ 逐行解码 → 统一记录
 *                 └─ 行级解码失败 ⇒ 跳过该行并计数，其余行照常产出
 * ```
 *
 * 用法：
 *   node src/cli/his-probe.ts [--view <视图名>] [--limit <条数>] [--rows]
 *
 * **凭据只从环境变量读**（`CF_HIS_DSN`），命令行不接受口令 ——
 * 口令进命令行就会进 shell 历史、进进程列表。
 */
import { SqlViewAdapter } from '../adapters/sql-view/index.ts';

interface ProbeOptions {
  view: string | undefined;
  limit: number;
  rows: boolean;
}

function parseArgs(argv: readonly string[]): ProbeOptions {
  const options: ProbeOptions = { view: undefined, limit: 10, rows: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--view') options.view = next();
    else if (arg === '--limit') options.limit = Number.parseInt(next(), 10);
    else if (arg === '--rows') options.rows = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法：npm run his:probe -- [--view <视图名>] [--limit <条数>] [--rows]\n' +
          '凭据位：环境变量 CF_HIS_DSN（<scheme>://用户:口令@主机:1521/服务名）\n',
      );
      process.exit(0);
    }
  }
  return options;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const adapter = new SqlViewAdapter(options.view === undefined ? {} : { view: options.view });

  const probe = await adapter.probe();
  if (!probe.ok) {
    process.stdout.write(`[HIS 只读视图] 不可用 · 错误码=${probe.error_code ?? 'UNKNOWN'}\n`);
    process.stdout.write(`${probe.message ?? '未说明原因'}\n`);
    return 1;
  }

  process.stdout.write(`[HIS 只读视图] 可用 · ${probe.message ?? ''}\n`);
  const details = probe.details ?? {};
  process.stdout.write(
    `[视图] ${String(details.view ?? '-')} · [字符集] ${String(details.charset ?? '-')}` +
      `${details.encoding_fallback === true ? '（非 UTF-8，已按库编码兜底解码）' : ''}\n`,
  );
  process.stdout.write(`[字段映射] ${String(details.mapped_fields ?? '-')}\n`);

  if (!options.rows) {
    process.stdout.write('（加 --rows 可再读几行，验证取数链路）\n');
    return 0;
  }

  const warnings: string[] = [];
  let count = 0;
  try {
    for await (const record of adapter.load({
      view_query: { limit: options.limit },
      on_warn: (warning) => warnings.push(warning.message),
    })) {
      count += 1;
      if (count <= 5) {
        process.stdout.write(
          `[行 ${record.line_no}] ${String(record.fields.business_key ?? '')} · ` +
            `状态=${String(record.fields.status ?? '')} · ` +
            `科室=${String(record.fields.dept ?? '')} · ` +
            `更新时间=${record.occurred_at}\n`,
        );
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`[HIS 只读视图] 读取失败：${message}\n`);
    return 1;
  }

  const stats = adapter.stats();
  process.stdout.write(
    `[统计] 源行数 ${String(stats?.rows ?? 0)} · 产出 ${count} · 跳过 ${String(stats?.skipped ?? 0)}` +
      `（其中解码失败 ${String(stats?.decode_failed ?? 0)}）\n`,
  );
  for (const warning of warnings) process.stdout.write(`[告警] ${warning}\n`);
  return 0;
}

const exitCode = await main();
process.exit(exitCode);
