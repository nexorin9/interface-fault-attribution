#!/usr/bin/env node
/**
 * 院内 ITSM 工单历史探活（取数适配层③ · 任务 28）。
 *
 * 这是**运维排障通道**的一条子命令，回答信息科每天问的三句话：
 *
 * 1. 「院内工单系统现在能不能用？」—— 探活：凭据位在不在、端点通不通、回执认不认；
 * 2. 「这条故障以前是不是有人报过？」—— 读工单历史，看同事当初怎么写的；
 * 3. 「取到的是全部还是一半？」—— **截断与部分成功必须显式说清楚**，
 *    不能让人以为「没查到」就是「没有」。
 *
 * ```
 *   CF_ITSM_BASE_URL + CF_ITSM_TOKEN（凭据位）
 *        │
 *        ├─ 探活：GET /api/v1/tickets?page=1&page_size=1
 *        │        └─ 失败 ⇒ 明确错误码（401 / 403 / 429 / 超时 / 回执错误 / 连不上）
 *        │
 *        └─ 读历史：GET /api/v1/tickets?page=N&page_size=M（按接口约定翻页）
 *                 ├─ 429 ⇒ 按 Retry-After 或指数退避重试，退避用尽 ⇒ 该源不可用
 *                 ├─ 某页失败 ⇒ 已取数据保留，标「部分成功」
 *                 └─ 取到上限 ⇒ 标「已截断」
 * ```
 *
 * 用法：
 *   node src/cli/itsm-probe.ts [--tickets] [--limit <条数>] [--interface <接口编码>]
 *
 * **凭据只从环境变量读**（`CF_ITSM_BASE_URL` / `CF_ITSM_TOKEN`），命令行不接受令牌 ——
 * 令牌进命令行就会进 shell 历史、进进程列表。
 */
import { ItsmAdapter } from '../adapters/http-itsm/index.ts';
import { ItsmHttpError } from '../adapters/http-itsm/errors.ts';

interface ProbeOptions {
  tickets: boolean;
  limit: number;
  interfaceCode: string | undefined;
}

function parseArgs(argv: readonly string[]): ProbeOptions {
  const options: ProbeOptions = { tickets: false, limit: 20, interfaceCode: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--tickets') options.tickets = true;
    else if (arg === '--limit') options.limit = Number.parseInt(next(), 10);
    else if (arg === '--interface') options.interfaceCode = next();
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法：npm run itsm:probe -- [--tickets] [--limit <条数>] [--interface <接口编码>]\n' +
          '凭据位：环境变量 CF_ITSM_BASE_URL（院内 ITSM 根地址）与 CF_ITSM_TOKEN（访问令牌）\n',
      );
      process.exit(0);
    }
  }
  return options;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const adapter = new ItsmAdapter({ max_records: options.limit });

  if (!options.tickets) {
    // 只探活：凭据位在不在、端点通不通、回执认不认。
    const probe = await adapter.probe();
    if (!probe.ok) {
      process.stdout.write(`[院内 ITSM 工单历史] 不可用 · 错误码=${probe.error_code ?? 'UNKNOWN'}\n`);
      process.stdout.write(`${probe.message ?? '未说明原因'}\n`);
      return 1;
    }
    process.stdout.write(`[院内 ITSM 工单历史] 可用 · ${probe.message ?? ''}\n`);
    process.stdout.write('（加 --tickets 可再读工单历史，验证取数链路）\n');
    return 0;
  }

  // 读工单历史：直接取数，不再单独探活（免得同一份数据取两遍）。
  const warnings: string[] = [];
  let result;
  try {
    result = await adapter.loadTickets({
      view_query: {
        interface_code: options.interfaceCode,
        limit: options.limit,
      },
      on_warn: (warning) => warnings.push(warning.message),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof ItsmHttpError ? error.code : 'UNKNOWN';
    process.stdout.write(`[院内 ITSM 工单历史] 不可用 · 错误码=${code}\n`);
    process.stdout.write(`${message}\n`);
    return 1;
  }

  process.stdout.write(`[院内 ITSM 工单历史] 可用 · 共取到 ${result.records.length} 条工单记录\n`);

  for (const ticket of result.tickets.slice(0, 5)) {
    process.stdout.write(
      `[工单 ${ticket.ticket_id}] 接口=${ticket.interface_code ?? '-'} · 状态=${ticket.status ?? '-'} · ` +
        `创建时间=${ticket.created_at ?? '-'}\n`,
    );
    const description = (ticket.description ?? '').replace(/\s+/g, ' ').trim();
    if (description !== '') process.stdout.write(`    描述：${description.slice(0, 80)}\n`);
  }

  const stats = result.stats;
  process.stdout.write(
    `[统计] 页 ${stats.pages} · 源条数 ${stats.fetched} · 产出 ${stats.mapped} · 跳过 ${stats.skipped}` +
      `${stats.partial ? ' · **部分成功**' : ''}${stats.truncated ? ' · **已截断**' : ''}\n`,
  );
  if (stats.partial) {
    process.stdout.write(`[部分成功] ${stats.partial_reason ?? ''}（已取到的 ${stats.mapped} 条已保留）\n`);
  }
  if (stats.truncated) {
    process.stdout.write(`[已截断] 取到上限 ${stats.max_records} 条，结果不完整（后续页未取）\n`);
  }
  for (const warning of warnings) process.stdout.write(`[告警] ${warning}\n`);
  return 0;
}

const exitCode = await main();
process.exit(exitCode);
