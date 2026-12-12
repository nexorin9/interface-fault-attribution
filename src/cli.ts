#!/usr/bin/env node
/**
 * CLI 运维通道：诊断 / 重放 / 导出 / 基准 / 运行摘要。
 *
 * ── 这个入口的定位 ──────────────────────────────────────────────────────
 *
 * **业务主入口是桌面窗口。** 值班的工程师日常用的是那个常驻小工具：
 * 窗口开着、托盘角标在跳、投递目录有人盯着。
 *
 * 那为什么还要一条 CLI？因为有**五件事**是窗口做不了的，或者窗口做反而更慢：
 *
 * | 时刻 | 为什么窗口不合适 | 这条命令干什么 |
 * |---|---|---|
 * | 早上到岗，先问「这套东西现在通不通」 | 窗口要等事件来才有内容 | `doctor` 逐项体检 |
 * | 昨天那个目录出事了，要重跑一遍看结论 | 窗口只处理新来的文件 | `replay` 重放一段目录 |
 * | 要把影响面清单发给厂商 | 窗口不产出可带走的文件 | `export` 导出清单 |
 * | 换机器 / 升版本后要确认性能没退 | 窗口跑不了基准 | `bench` 跑吞吐基准 |
 * | 昨晚到底跑没跑、跑了多少 | 窗口窗口会关 | `logs` 查最近运行摘要 |
 *
 * 所以这条通道的纪律是：**只读为主、结论与桌面一致、坏消息指名道姓。**
 *
 * - **只读为主**：只有 `replay` 与 `export` 会落产物，`doctor` 与 `logs` 一个字都不写。
 * - **结论与桌面一致**：`replay` 与桌面窗口、竖切命令调**同一个**重放函数
 *   （`src/core/attribution/replay.ts`），不存在「命令行一套算法、窗口另一套」。
 * - **坏消息指名道姓**：缺哪个环境变量就说哪个变量名，不说「配置有问题」。
 *
 * ── 退出码约定 ──────────────────────────────────────────────────────────
 *
 * | 退出码 | 含义 | 什么时候 |
 * |---|---|---|
 * | `0` | 成功 | 事办成了 |
 * | `1` | 参数错 | 未知参数、参数缺值、导出对不上账 |
 * | `2` | 配置缺失 | A 层必填位缺任一（**逐个指名**） |
 * | `3` | 数据源不可用 | 投递目录不可用、某个源探活不通 |
 *
 * 这套约定与配置层共用（`CONFIG_MISSING_EXIT_CODE = 2`），
 * 值班工程师记一条就够：**2 = 你少配了，3 = 别人家挂了。**
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕 · 任务 41）─────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 *
 * - **探活单独成一路**（L99-100 `Routed::Probe`；`test.rs` L390-398
 *   「probe responses must not be broadcast into a session transcript」）
 *   ⇒ 融合后：`doctor` 的诊断结论走终端，**绝不写进**归因产物或台账 ——
 *   「源现在不通」不是一次接口故障，不能变成一条待派单的工单。
 * - **探活不能挂住**（`test.rs` L444-463「an evicted probe should not hang」）
 *   ⇒ 融合后：每个源独立超时；不通就报不通，绝不把工程师晾在那儿。
 * - **同一个问题问两次，答案不会打架**（L336-341）
 *   ⇒ 融合后：doctor 只读；三个源互不依赖，一个不通其余照常报。
 * - **源产品的主入口是图形界面，命令形态的入口只做环境校验与启动**
 *   （`services/lexical-service/src/server.ts` L30-40 的 `requiredVars`
 *   逐项检查 + 指名变量名）
 *   ⇒ 融合后：本 CLI 与源产品同一定位：**运维排障通道，不是业务主入口**。
 */

import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runBenchmark } from './core/bench.ts';
import { replayLogDirectory, ReplaySourceError } from './core/attribution/replay.ts';
import {
  describeConfiguredDsn,
  formatCredentialLines,
  formatSourceLines,
  runDoctor,
  type DoctorProbes,
} from './core/ops/doctor.ts';
import {
  exportImpactList,
  IMPACT_STATUS_LABELS,
  normalizeStatus,
} from './ledger/export.ts';
import { describeAuditEntry } from './ledger/audit.ts';
import { Ledger, openLedger } from './ledger/repo.ts';
import { buildRunSummary, formatRunSummary } from './ledger/run-summary.ts';
import { probeSources } from './ledger/source-health.ts';
import { findErrorCode } from './core/error-codes.ts';
import { loadErrorCodeDictionarySafe } from './main/error-codes.ts';
import { CONFIG_ENV_VARS } from './main/config.ts';

/** 退出码。 */
export const CLI_EXIT = {
  /** 成功。 */
  OK: 0,
  /** 参数错。 */
  USAGE: 1,
  /** 配置缺失（逐个指名变量名）。 */
  CONFIG_MISSING: 2,
  /** 数据源不可用。 */
  SOURCE_UNAVAILABLE: 3,
} as const;

/** 退出码类型。 */
export type CliExitCode = (typeof CLI_EXIT)[keyof typeof CLI_EXIT];

/** 子命令清单（3–6 条，本轮 6 条）。 */
export const SUBCOMMANDS = ['doctor', 'replay', 'export', 'bench', 'logs', 'codes'] as const;

/** 子命令。 */
export type Subcommand = (typeof SUBCOMMANDS)[number];

/** 子命令中文名（帮助里用）。 */
const SUBCOMMAND_LABELS: Record<Subcommand, string> = {
  doctor: '体检：凭据位与三个取数源',
  replay: '重放：把一段投递目录重跑一遍归因',
  export: '导出：影响面清单 CSV / JSON',
  bench: '基准：主路径吞吐',
  logs: '摘要：最近一次运行都发生了什么',
  codes: '码表：错误码是什么意思、怎么修',
};

/** CLI 的可注入依赖（测试里换掉环境与输出）。 */
export interface CliDeps {
  /** 环境变量。默认 `process.env`。 */
  env?: NodeJS.ProcessEnv | undefined;
  /** 标准输出。默认 `console.log`。 */
  out?: ((line: string) => void) | undefined;
  /** 标准错误。默认 `console.error`。 */
  err?: ((line: string) => void) | undefined;
  /** 项目根（用于把绝对路径显示成相对路径）。默认按本文件位置推导。 */
  projectRoot?: string | undefined;
  /** 探活实现（测试注入本地替身）。 */
  probes?: DoctorProbes | undefined;
  /** 单源探活超时（毫秒）。 */
  timeout_ms?: number | undefined;
}

/** 项目根默认值。 */
const DEFAULT_PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));

/** 一个命令行开关的规格。 */
interface FlagSpec {
  /** 开关名（含 `--`）。 */
  name: string;
  /** 取值占位名；不给 = 布尔开关。 */
  value?: string | undefined;
  /** 说明。 */
  describe: string;
}

/** 各子命令的开关规格。 */
const FLAGS: Record<Subcommand, readonly FlagSpec[]> = {
  doctor: [{ name: '--timeout', value: '毫秒', describe: '单个源探活的超时上限' }],
  replay: [
    { name: '--log-dir', value: '目录', describe: '要重放的投递目录' },
    { name: '--out', value: '文件', describe: '归因产物（JSONL）落点' },
    { name: '--report', value: '文件', describe: '歧义消解报告落点' },
    { name: '--db', value: '文件', describe: '本机台账路径' },
    { name: '--no-db', describe: '不落台账（只算不写）' },
  ],
  export: [
    { name: '--db', value: '文件', describe: '本机台账路径' },
    { name: '--out-dir', value: '目录', describe: '导出物落点目录' },
    { name: '--format', value: 'csv|json|both', describe: '导出格式' },
    { name: '--event', value: '事件指纹', describe: '只导这个事件' },
    { name: '--interface', value: '接口编码', describe: '只导这个接口' },
    { name: '--status', value: '状态码', describe: '只导这个处置状态' },
  ],
  bench: [
    { name: '--log-dir', value: '目录', describe: '基准用的投递目录' },
    { name: '--iterations', value: '次数', describe: '迭代次数' },
  ],
  logs: [
    { name: '--db', value: '文件', describe: '本机台账路径' },
    { name: '--limit', value: '条数', describe: '最近审计流水显示条数' },
    { name: '--all-metrics', describe: '逐来源打印全部运行指标（默认按指标键聚合）' },
  ],
  codes: [
    { name: '--code', value: '错误码', describe: '只查这一个错误码' },
    { name: '--category', value: '分类', describe: '只看这一类错误码' },
    { name: '--json', describe: '按 JSON 输出（给别的程序读）' },
  ],
};

/** 解析结果。 */
interface ParsedFlags {
  /** 开关取值（布尔开关为 true）。 */
  values: Record<string, string | boolean>;
  /** 解析错误（未知参数 / 参数缺值）。 */
  error?: string | undefined;
}

/**
 * 解析命令行开关。
 *
 * 未知参数**直接报错**，不静默忽略 —— 运维通道最怕的是
 * 「我敲了一个参数，它没生效，我还以为生效了」。
 *
 * @param argv 参数数组
 * @param specs 开关规格
 */
function parseFlags(argv: readonly string[], specs: readonly FlagSpec[]): ParsedFlags {
  const values: Record<string, string | boolean> = {};
  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (arg === '--help' || arg === '-h') {
      values['--help'] = true;
      continue;
    }
    const spec = byName.get(arg);
    if (spec === undefined) {
      return { values, error: `未知参数：${arg}` };
    }
    if (spec.value === undefined) {
      values[spec.name] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) {
      return { values, error: `参数 ${spec.name} 缺少取值（应为 ${spec.value}）` };
    }
    i += 1;
    values[spec.name] = value;
  }
  return { values };
}

/**
 * 生成某个子命令的帮助文本。
 *
 * @param sub 子命令（不给则生成总览）
 */
export function helpText(sub?: Subcommand): string {
  if (sub === undefined) {
    const lines = [
      '用法: node src/cli.ts <子命令> [参数]',
      '',
      'CLI 运维通道 —— 业务主入口是桌面窗口，这里只做排障与取证。',
      '',
      '子命令:',
    ];
    for (const name of SUBCOMMANDS) {
      lines.push(`  ${name.padEnd(8)} ${SUBCOMMAND_LABELS[name]}`);
    }
    lines.push(
      '',
      '退出码: 0 成功 · 1 参数错 · 2 配置缺失 · 3 数据源不可用',
      '',
      '凭据位一律从环境变量读（见 .env.example），命令行不接受令牌与口令。',
    );
    return lines.join('\n');
  }
  const specs = FLAGS[sub];
  const lines = [`用法: node src/cli.ts ${sub} [参数]`, '', `${SUBCOMMAND_LABELS[sub]}`];
  if (specs.length > 0) {
    lines.push('', '参数:');
    for (const spec of specs) {
      const left = spec.value === undefined ? spec.name : `${spec.name} <${spec.value}>`;
      lines.push(`  ${left.padEnd(24)} ${spec.describe}`);
    }
  }
  lines.push(`  ${'--help'.padEnd(24)} 看这一条`);
  return lines.join('\n');
}

/** 解析后的运行上下文。 */
interface Ctx {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  projectRoot: string;
  probes: DoctorProbes | undefined;
  timeout_ms: number | undefined;
}

/** 取投递目录默认值：环境变量优先，其次样例目录。 */
function defaultLogDir(ctx: Ctx): string {
  const configured = (ctx.env[CONFIG_ENV_VARS.GATEWAY_LOG_DIR] ?? '').trim();
  if (configured !== '') return resolve(configured);
  return join(ctx.projectRoot, 'tests/samples/gateway');
}

/** 取台账路径默认值。 */
function defaultDbFile(ctx: Ctx): string {
  const configured = (ctx.env[CONFIG_ENV_VARS.LEDGER_PATH] ?? '').trim();
  if (configured !== '') return resolve(configured);
  return join(ctx.projectRoot, 'data/attribution.sqlite');
}

/** doctor 子命令。 */
async function runDoctorCommand(ctx: Ctx, flags: Record<string, string | boolean>): Promise<number> {
  const timeoutRaw = flags['--timeout'];
  let timeoutMs = ctx.timeout_ms;
  if (typeof timeoutRaw === 'string') {
    if (!/^\d+$/.test(timeoutRaw)) {
      ctx.err(`[参数] --timeout 取值 "${timeoutRaw}" 非法（应为整数毫秒）`);
      return CLI_EXIT.USAGE;
    }
    timeoutMs = Number.parseInt(timeoutRaw, 10);
  }

  const result = await runDoctor({
    env: ctx.env,
    timeout_ms: timeoutMs,
    probes: ctx.probes,
  });

  ctx.out(`[体检] ${SUBCOMMAND_LABELS.doctor}`);
  ctx.out('[凭据位]');
  for (const line of formatCredentialLines(result.credentials)) ctx.out(`  ${line}`);
  ctx.out(`[HIS 只读视图] ${describeConfiguredDsn(ctx.env)}`);
  ctx.out('[数据源]');
  for (const line of formatSourceLines(result.sources)) ctx.out(`  ${line}`);

  if (!result.config_ok) {
    ctx.err(
      `[体检] 配置缺失：A 层必填位缺 ${result.missing_required.length} 项 —— ` +
        `${result.missing_required.join(' / ')}`,
    );
    ctx.err('[体检] 按 .env.example 补齐上述变量后重跑 doctor；本程序不会带着缺失的凭据位继续跑。');
    return CLI_EXIT.CONFIG_MISSING;
  }
  if (!result.sources_ok) {
    const down = result.sources
      .filter((item) => item.state !== 'ok')
      .map((item) => `${item.label}（${item.state === 'timeout' ? '未应答' : item.state === 'missing_config' ? '未配置' : '不可用'}）`);
    ctx.err(`[体检] 数据源不可用：${down.join(' / ')}`);
    return CLI_EXIT.SOURCE_UNAVAILABLE;
  }

  ctx.out('[体检] 凭据位齐 · 三个源都可用');
  ctx.out('[体检] 模型网关本轮只查了凭据位，没发探活请求（真发一次要花钱且会留下调用记录）。');
  return CLI_EXIT.OK;
}

/** replay 子命令。 */
async function runReplayCommand(ctx: Ctx, flags: Record<string, string | boolean>): Promise<number> {
  const logDir =
    typeof flags['--log-dir'] === 'string' ? resolve(flags['--log-dir']) : defaultLogDir(ctx);
  const outFile =
    typeof flags['--out'] === 'string'
      ? resolve(flags['--out'])
      : join(ctx.projectRoot, 'out/replay/attribution.jsonl');
  const reportFile =
    typeof flags['--report'] === 'string'
      ? resolve(flags['--report'])
      : join(ctx.projectRoot, 'out/replay/disambiguation-report.md');
  const dbFile = flags['--no-db'] === true ? undefined : (typeof flags['--db'] === 'string' ? resolve(flags['--db']) : defaultDbFile(ctx));

  let result;
  try {
    result = await replayLogDirectory({
      logDir,
      outFile,
      reportFile,
      dbFile,
      projectRoot: ctx.projectRoot,
    });
  } catch (error) {
    if (error instanceof ReplaySourceError) {
      ctx.err(`[重放] 投递目录不可用（${error.code}）：${error.message}`);
      ctx.err('[重放] 用 --log-dir 指到网关失败日志实际落地的目录再试一次。');
      return CLI_EXIT.SOURCE_UNAVAILABLE;
    }
    throw error;
  }

  const first = result.first;
  if (first) {
    const locator = first.event.evidence_refs[0]?.locator ?? '(无证据行)';
    ctx.out(
      `首条归因 interface_code=${first.event.interface_code} ` +
        `error_code=${first.event.error_code ?? '(无)'} locator=${locator}`,
    );
  }
  ctx.out(`[重放] 目录 ${relative(ctx.projectRoot, logDir) || logDir} · 文件 ${result.files.length} 个`);
  ctx.out(
    `[解析] 总行 ${result.stats.total_lines} · 失败记录 ${result.stats.error_records} · ` +
      `UTF-8 ${result.stats.utf8_lines} / GBK ${result.stats.gbk_lines} / GB18030 ${result.stats.gb18030_lines}`,
  );
  ctx.out(
    `[归因] 事件 ${result.routed.length} · 已定位 ${result.settled} · 歧义 ${result.ambiguous}` +
      ` · 拒判 ${result.rejected} · 孤儿 ${result.orphan}`,
  );
  ctx.out(`[待人工] ${result.manual_review} 条 · 告警 ${result.alerts} 条 · 认领冲突 ${result.conflicts}`);
  ctx.out(
    `[背压] 容量 ${result.backpressure.capacity} · 溢出落盘 ${result.backpressure.spilled}` +
      ` · 丢弃 ${result.backpressure.dropped}（恒为 0）`,
  );
  if (result.counts) {
    ctx.out(
      `[台账] 事件 ${result.counts.events} · 证据行 ${result.counts.evidence_refs}` +
        ` · 归属边 ${result.counts.attributions} · 业务单号 ${result.counts.business_keys}` +
        ` · 孤儿 ${result.counts.orphans}`,
    );
  }
  ctx.out(`[消解] 歧义事件 ${result.disambiguation.length} 条 · 已收敛 ${result.converged} · 仍歧义 ${result.still_ambiguous}（转人工，不取最像的一个）`);
  if (result.out_file) ctx.out(`[产物] ${relative(ctx.projectRoot, result.out_file)}（${result.routed.length} 行）`);
  if (result.report_file) ctx.out(`[消解报告] ${relative(ctx.projectRoot, result.report_file)}`);
  return CLI_EXIT.OK;
}

/** export 子命令。 */
async function runExportCommand(ctx: Ctx, flags: Record<string, string | boolean>): Promise<number> {
  const dbFile = typeof flags['--db'] === 'string' ? resolve(flags['--db']) : defaultDbFile(ctx);
  const outDir =
    typeof flags['--out-dir'] === 'string' ? resolve(flags['--out-dir']) : join(ctx.projectRoot, 'out');

  let formats: ('csv' | 'json')[] = ['csv', 'json'];
  const formatRaw = flags['--format'];
  if (typeof formatRaw === 'string') {
    if (formatRaw === 'csv') formats = ['csv'];
    else if (formatRaw === 'json') formats = ['json'];
    else if (formatRaw === 'both') formats = ['csv', 'json'];
    else {
      ctx.err(`[参数] --format 取值 "${formatRaw}" 非法（可选 csv / json / both）`);
      return CLI_EXIT.USAGE;
    }
  }

  const filter: { event_fp?: string; interface_code?: string; status?: string } = {};
  if (typeof flags['--event'] === 'string') filter.event_fp = flags['--event'];
  if (typeof flags['--interface'] === 'string') filter.interface_code = flags['--interface'];
  if (typeof flags['--status'] === 'string') {
    const status = normalizeStatus(flags['--status']);
    if (status === undefined) {
      const known = Object.entries(IMPACT_STATUS_LABELS)
        .map(([code, label]) => `${code}（${label}）`)
        .join(' / ');
      ctx.err(`[参数] --status 取值 "${flags['--status']}" 非法（可选 ${known}）`);
      return CLI_EXIT.USAGE;
    }
    filter.status = status;
  }

  const opened = await openLedger(dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);
  try {
    const result = exportImpactList(ledger, { filter, out_dir: outDir, formats, bom: true });
    const filtered =
      filter.event_fp !== undefined || filter.interface_code !== undefined || filter.status !== undefined;
    ctx.out(`[导出] 影响面清单 ${result.rows} 行 · 台账 ${relative(ctx.projectRoot, dbFile) || dbFile}`);
    ctx.out(
      `[对账] 台账事件 ${result.reconciliation.ledger_events} · 导出行 ${result.reconciliation.exported_rows} · ` +
        (filtered
          ? '已按过滤条件筛选（不与全量对账）'
          : result.reconciliation.matched
            ? '一致'
            : '不一致（导出物不可信）'),
    );
    if (result.csv_path) ctx.out(`[产物] ${relative(ctx.projectRoot, result.csv_path)}`);
    if (result.json_path) ctx.out(`[产物] ${relative(ctx.projectRoot, result.json_path)}`);
    if (result.warnings.length > 0) {
      ctx.out(`[告警] ${result.warnings.length} 条（单行失败不中断整批）`);
    }
    if (!filtered && !result.reconciliation.matched) {
      ctx.err('[导出] 导出行数与台账事件数对不上，导出物不可信，请检查导出链路。');
      return CLI_EXIT.USAGE;
    }
    return CLI_EXIT.OK;
  } finally {
    ledger.close();
  }
}

/** bench 子命令。 */
async function runBenchCommand(ctx: Ctx, flags: Record<string, string | boolean>): Promise<number> {
  const logDir =
    typeof flags['--log-dir'] === 'string' ? resolve(flags['--log-dir']) : defaultLogDir(ctx);
  let iterations = 200;
  const iterationsRaw = flags['--iterations'];
  if (typeof iterationsRaw === 'string') {
    if (!/^\d+$/.test(iterationsRaw)) {
      ctx.err(`[参数] --iterations 取值 "${iterationsRaw}" 非法（应为正整数）`);
      return CLI_EXIT.USAGE;
    }
    iterations = Number.parseInt(iterationsRaw, 10);
    if (iterations < 1) {
      ctx.err('[参数] --iterations 至少为 1');
      return CLI_EXIT.USAGE;
    }
  }

  let result;
  try {
    result = runBenchmark({ logDir, iterations });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.err(`[基准] 投递目录不可用：${message}`);
    return CLI_EXIT.SOURCE_UNAVAILABLE;
  }

  ctx.out(
    `[基准] 文件 ${result.files} 个 · 迭代 ${result.iterations} 次 · 耗时 ${result.elapsed_ms.toFixed(1)} ms`,
  );
  ctx.out(
    `[基准] 解析 ${result.records} 条失败记录 · 路由 ${result.events} 个事件 · ` +
      `${result.throughput.toFixed(0)} 条/秒 · 峰值 RSS ${result.rss_mb.toFixed(1)} MB`,
  );
  return CLI_EXIT.OK;
}

/** logs 子命令。 */
async function runLogsCommand(ctx: Ctx, flags: Record<string, string | boolean>): Promise<number> {
  const dbFile = typeof flags['--db'] === 'string' ? resolve(flags['--db']) : defaultDbFile(ctx);
  const allMetrics = flags['--all-metrics'] === true;
  let limit = 10;
  const limitRaw = flags['--limit'];
  if (typeof limitRaw === 'string') {
    if (!/^\d+$/.test(limitRaw)) {
      ctx.err(`[参数] --limit 取值 "${limitRaw}" 非法（应为正整数）`);
      return CLI_EXIT.USAGE;
    }
    limit = Number.parseInt(limitRaw, 10);
  }

  const startedAt = Date.now();
  const opened = await openLedger(dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);
  try {
    const events = ledger.listEvents();
    const byVerdict = ledger.countByVerdict();
    const verdictText = Object.entries(byVerdict)
      .map(([key, value]) => `${key} ${value}`)
      .join(' · ');

    // 运行摘要**只读台账**，不自己重算 —— 摘要与台账对不上比没有摘要更糟。
    const summary = buildRunSummary(ledger, {
      sources: probeSources(ctx.env),
      duration_ms: Date.now() - startedAt,
    });

    ctx.out(`[摘要] 台账 ${relative(ctx.projectRoot, dbFile) || dbFile}（驱动 ${opened.driverName}）`);
    ctx.out(
      `[摘要] 事件 ${ledger.countEvents()} · 证据行 ${ledger.countEvidenceRefs()}` +
        ` · 归属边 ${ledger.countAttributions()} · 业务单号 ${ledger.countBusinessKeys()}` +
        ` · 工单 ${ledger.countTickets()} · 待处理项 ${ledger.countPendingIngest()}`,
    );
    ctx.out(`[判定] ${verdictText === '' ? '暂无' : verdictText}`);
    for (const line of formatRunSummary(summary).slice(1)) ctx.out(line);

    const lastEvent = events.length > 0 ? events[events.length - 1] : undefined;
    ctx.out(
      `[最近] 最近一次失败事件 ${lastEvent?.occurred_at ?? '（无）'}` +
        `${lastEvent ? ` · 接口 ${lastEvent.interface_code}` : ''}`,
    );

    const metrics = ledger.listRuntimeMetrics();
    if (metrics.length === 0) {
      ctx.out('[指标] 暂无运行指标');
    } else if (allMetrics) {
      ctx.out(`[指标] 共 ${metrics.length} 条（全量）`);
      for (const metric of metrics) {
        ctx.out(`  · ${metric.metric_key} · ${metric.source} = ${metric.metric_value}`);
      }
    } else {
      // 按指标键聚合：计数类求和，比率类取最大（求和没有意义）。
      const grouped = new Map<string, { sum: number; max: number; sources: number }>();
      for (const metric of metrics) {
        const current = grouped.get(metric.metric_key) ?? { sum: 0, max: 0, sources: 0 };
        current.sum += metric.metric_value;
        current.max = Math.max(current.max, metric.metric_value);
        current.sources += 1;
        grouped.set(metric.metric_key, current);
      }
      const isRatio = (key: string): boolean => key.endsWith('_ratio');
      ctx.out(`[指标] 共 ${metrics.length} 条 · 按指标键聚合 ${grouped.size} 项（计数求和 · 比率取最大）`);
      for (const key of [...grouped.keys()].sort()) {
        const item = grouped.get(key);
        if (item === undefined) continue;
        const value = isRatio(key) ? item.max : item.sum;
        const unit = isRatio(key) ? '（比率）' : '';
        const note = key === 'queue.dropped' ? '（契约恒为 0）' : '';
        ctx.out(`  · ${key} = ${value}${unit}${note} · 覆盖 ${item.sources} 个来源`);
      }
      ctx.out('[指标] 要看逐来源明细加 --all-metrics');
    }

    const entries = ledger.listAuditEntries({ limit });
    ctx.out(`[审计] 共 ${ledger.countAuditEntries()} 条 · 最近 ${entries.length} 条`);
    for (const entry of entries.slice(-limit)) {
      ctx.out(`  · ${describeAuditEntry(entry)}`);
    }
    return CLI_EXIT.OK;
  } finally {
    ledger.close();
  }
}

/**
 * codes 子命令：查错误码是什么意思、怎么修。
 *
 * **只读**：一个字都不写。
 *
 * 值班工程师在界面上看到一串 `MODEL_TIMEOUT`，或终端里看到一串 `ORA-12541`，
 * 都可以用这一条命令问「这码什么意思、我下一步干什么」——
 * 与界面读的是**同一份** `data/error-codes.json`。
 */
async function runCodesCommand(ctx: Ctx, flags: Record<string, string | boolean>): Promise<number> {
  const loaded = loadErrorCodeDictionarySafe({ env: ctx.env });
  if (loaded.error !== null) {
    ctx.err(`[码表] 错误码字典读不出来：${loaded.error}`);
    ctx.err('[码表] 程序不会用空字典糊弄过去；请确认 data/error-codes.json 在。');
    return CLI_EXIT.CONFIG_MISSING;
  }
  const dictionary = loaded.dictionary;

  const only = typeof flags['--code'] === 'string' ? flags['--code'].trim() : '';
  const category = typeof flags['--category'] === 'string' ? flags['--category'].trim() : '';
  const asJson = flags['--json'] === true;

  if (only !== '') {
    const entry = findErrorCode(dictionary, only);
    if (entry.code === 'UNKNOWN') {
      ctx.err(`[码表] 字典里没有错误码 "${only}"。`);
      ctx.err('[码表] 确认后可把它补进 data/error-codes.json；在此之前按错误信息本身排查。');
      return CLI_EXIT.USAGE;
    }
    if (asJson) {
      ctx.out(JSON.stringify(entry, null, 2));
      return CLI_EXIT.OK;
    }
    ctx.out(`[码表] ${entry.code} · ${entry.label}（分类：${entry.category}）`);
    ctx.out(`[码表] 什么意思：${entry.meaning}`);
    ctx.out(`[码表] 怎么修：${entry.remedy}`);
    return CLI_EXIT.OK;
  }

  const entries =
    category === ''
      ? dictionary.codes
      : dictionary.codes.filter((entry) => entry.category === category);
  if (entries.length === 0) {
    ctx.err(
      `[码表] 分类 "${category}" 下一个码都没有。` +
        `现有分类：${[...new Set(dictionary.codes.map((entry) => entry.category))].join(' / ')}`,
    );
    return CLI_EXIT.USAGE;
  }

  if (asJson) {
    ctx.out(JSON.stringify({ version: dictionary.version, codes: entries }, null, 2));
    return CLI_EXIT.OK;
  }

  ctx.out(`[码表] 版本 ${dictionary.version} · 共 ${dictionary.codes.length} 条（本轮显示 ${entries.length} 条）`);
  for (const entry of entries) {
    ctx.out(`  · ${entry.code} · ${entry.label} —— ${entry.meaning}`);
    ctx.out(`      怎么修：${entry.remedy}`);
  }
  return CLI_EXIT.OK;
}

/**
 * 跑一次 CLI。
 *
 * **不调用 `process.exit`**：返回退出码，由调用方决定怎么结束进程 ——
 * 这样测试能直接断言退出码，不必 spawn 子进程。
 *
 * @param argv 参数数组（不含 `node` 与脚本名）
 * @param deps 可注入依赖
 * @returns 退出码
 */
export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const ctx: Ctx = {
    env: deps.env ?? process.env,
    out: deps.out ?? ((line: string) => void console.log(line)),
    err: deps.err ?? ((line: string) => void console.error(line)),
    projectRoot: deps.projectRoot ?? DEFAULT_PROJECT_ROOT,
    probes: deps.probes,
    timeout_ms: deps.timeout_ms,
  };

  const args = [...argv];
  const sub = args[0];

  if (sub === undefined || sub === '--help' || sub === '-h') {
    if (sub === undefined) {
      ctx.err('[用法] 少了子命令。');
      ctx.err(helpText());
      return CLI_EXIT.USAGE;
    }
    ctx.out(helpText());
    return CLI_EXIT.OK;
  }

  if (!(SUBCOMMANDS as readonly string[]).includes(sub)) {
    ctx.err(`[用法] 未知子命令 "${sub}"。`);
    ctx.err(helpText());
    return CLI_EXIT.USAGE;
  }

  const subcommand = sub as Subcommand;
  const rest = args.slice(1);
  const parsed = parseFlags(rest, FLAGS[subcommand]);
  if (parsed.error !== undefined) {
    ctx.err(`[参数] ${parsed.error}`);
    ctx.err(helpText(subcommand));
    return CLI_EXIT.USAGE;
  }
  if (parsed.values['--help'] === true) {
    ctx.out(helpText(subcommand));
    return CLI_EXIT.OK;
  }

  try {
    switch (subcommand) {
      case 'doctor':
        return await runDoctorCommand(ctx, parsed.values);
      case 'replay':
        return await runReplayCommand(ctx, parsed.values);
      case 'export':
        return await runExportCommand(ctx, parsed.values);
      case 'bench':
        return await runBenchCommand(ctx, parsed.values);
      case 'logs':
        return await runLogsCommand(ctx, parsed.values);
      case 'codes':
        return await runCodesCommand(ctx, parsed.values);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.err(`[${subcommand}] 执行失败：${message}`);
    return CLI_EXIT.USAGE;
  }
}

/** 直接运行时：跑完按退出码结束进程。 */
async function main(): Promise<void> {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    process.stderr.write(`[cli] 执行失败: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = CLI_EXIT.USAGE;
  });
}
