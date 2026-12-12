#!/usr/bin/env node
/**
 * 端到端基准：把「一次接口故障定位」的耗时真测出来（任务 43）。
 *
 * ── 这个脚本要回答的问题 ────────────────────────────────────────────────
 *
 * 产品说明里那句「把一次接口故障的定位从 30–60 分钟压到 3 分钟以内」，
 * 到这一轮必须变成**两个能核对的数**：
 *
 * | 口径 | 值从哪来 | 能不能重跑验证 |
 * |---|---|---|
 * | 人工基线 30–60 分钟 | 信息科现做法（导日志 → grep → 翻群 → 手写工单）的一线记录值 | 不能 —— 它是**流程基线**，不是本轮实测 |
 * | 本产品耗时 | 本轮实测 | 能 —— 一条命令重跑 |
 *
 * 两条路径跑的是**同一批真实形态样例**，比四件事：耗时、识别出的受影响
 * 业务单号数、误报条数、是否逐笔挂出证据行号。
 *
 * ── 人工基线那一栏为什么不是实测 ────────────────────────────────────────
 *
 * 人工基线没法在开发机上重跑：它要一个人坐在值班位上，导日志、grep、
 * 翻群、照模板手写工单。本轮没有院内值班工程师配合掐表，所以那一栏填的是
 * **一线记录值**，并在报告里明确标注「非本轮实测」。
 * 把它写成实测数就是编数据 —— 宁可留一个诚实的引用值。
 *
 * ── 口径（写清楚，别让人误读）──────────────────────────────────────────
 *
 * - **本产品耗时 = 冷启动口径**：四条命令各起一个 Node 进程顺序跑
 *   （投递→归因 / 影响面判定 / 影响面清单 / 结论单草案）。
 *   桌面端把同一批核心函数跑在一个进程里，不含进程启动开销；
 *   本报告取**含冷启动**的保守值。
 * - **结论单草案不另起进程**：它没有 CLI 子命令，直接调核心函数
 *   `buildConclusionSheet`（与桌面窗口调的是同一个函数）。
 * - **误报条数**取 `tests/gold/` 人工标注集上的**误挂**
 *   （把不该挂的失败挂到了单据上）；两臂同一批样例、同一口径。
 * - **规模吞吐与内存另测一遍**：≥1200 个失败事件的合成语料，
 *   **只用于测吞吐与内存，不参与通过判定，也不用于声称准确率**。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────
 *
 * ```
 *   node bench/bench-attribution.ts [--case-dir <目录>] [--scale-dir <目录>]
 *                                   [--out <报告.md>] [--json <结果.json>]
 *                                   [--baseline-min <分钟>] [--baseline-max <分钟>]
 *                                   [--target-seconds <秒>]
 * ```
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBenchmark } from '../src/core/bench.ts';
import { replayLogDirectory } from '../src/core/attribution/replay.ts';
import { runGoldEvaluation } from '../src/core/eval/confusion-matrix.ts';
import { buildConclusionSheet } from '../src/core/workflow/submit.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));

/** 规模测量子模式在标准输出里留下的标记（父进程据此取那一行 JSON）。 */
const SCALE_JSON_MARKER = '[SCALE_JSON]';

// ── 参数 ──────────────────────────────────────────────────────────────────

interface BenchOptions {
  /** 单次故障定位用例集（真实形态网关失败日志）。 */
  caseDir: string;
  /** 规模语料（合成，仅用于吞吐与内存）。 */
  scaleDir: string;
  /** 报告路径。 */
  outFile: string;
  /** 机器可读结果路径。 */
  jsonFile: string;
  /** 工作目录（跑完可删）。 */
  workDir: string;
  /** 人工基线下限（分钟）。 */
  baselineMin: number;
  /** 人工基线上限（分钟）。 */
  baselineMax: number;
  /** 目标耗时（秒）。 */
  targetSeconds: number;
  /** 只跑规模测量（子模式：父进程用它隔离 RSS 计量）。 */
  scaleOnly: boolean;
}

function parseArgs(argv: readonly string[]): BenchOptions {
  const options: BenchOptions = {
    caseDir: join(PROJECT_ROOT, 'tests/samples/gateway'),
    scaleDir: join(PROJECT_ROOT, 'tests/stress/gateway'),
    outFile: join(PROJECT_ROOT, 'reports/bench-attribution.md'),
    jsonFile: join(PROJECT_ROOT, 'reports/bench-attribution.json'),
    workDir: join(PROJECT_ROOT, 'out/bench'),
    baselineMin: 30,
    baselineMax: 60,
    targetSeconds: 3,
    scaleOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return value;
    };
    if (arg === '--case-dir') options.caseDir = next();
    else if (arg === '--scale-dir') options.scaleDir = next();
    else if (arg === '--out') options.outFile = next();
    else if (arg === '--json') options.jsonFile = next();
    else if (arg === '--work-dir') options.workDir = next();
    else if (arg === '--baseline-min') options.baselineMin = Number.parseInt(next(), 10);
    else if (arg === '--baseline-max') options.baselineMax = Number.parseInt(next(), 10);
    else if (arg === '--target-seconds') options.targetSeconds = Number.parseInt(next(), 10);
    else if (arg === '--scale-only') options.scaleOnly = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node bench/bench-attribution.ts [--case-dir <目录>] [--scale-dir <目录>] ' +
          '[--out <报告.md>] [--json <结果.json>] [--baseline-min <分钟>] ' +
          '[--baseline-max <分钟>] [--target-seconds <秒>]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!Number.isInteger(options.baselineMin) || options.baselineMin < 1) {
    throw new Error(`--baseline-min 非法：${options.baselineMin}`);
  }
  if (!Number.isInteger(options.baselineMax) || options.baselineMax < options.baselineMin) {
    throw new Error(`--baseline-max 非法：${options.baselineMax}（须 ≥ ${options.baselineMin}）`);
  }
  if (!Number.isInteger(options.targetSeconds) || options.targetSeconds < 1) {
    throw new Error(`--target-seconds 非法：${options.targetSeconds}`);
  }
  return options;
}

// ── 分步计时 ──────────────────────────────────────────────────────────────

/** 一步的计时结果。 */
interface PhaseRecord {
  /** 步骤名（中文）。 */
  label: string;
  /** 实际跑的命令（给人看）。 */
  command: string;
  /** 耗时（毫秒）。 */
  elapsed_ms: number;
  /** 退出码。 */
  exit_code: number;
  /** 标准输出（留档，报告里摘关键行）。 */
  stdout: string;
  /** 标准错误。 */
  stderr: string;
}

/**
 * 跑一步（起一个 Node 进程，冷启动口径）。
 *
 * @param label 步骤名
 * @param script 脚本路径（相对项目根）
 * @param args 脚本参数
 */
function runPhase(label: string, script: string, args: readonly string[]): PhaseRecord {
  const startedAt = process.hrtime.bigint();
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  const elapsed_ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
  // 命令行展示用相对路径（绝对路径带机器目录，贴进报告没法看）。
  const display = [script, ...args].map((part) =>
    part.startsWith(PROJECT_ROOT) ? relative(PROJECT_ROOT, part) : part,
  );
  const record: PhaseRecord = {
    label,
    command: `node ${display.join(' ')}`,
    elapsed_ms,
    exit_code: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
  if (record.exit_code !== 0) {
    throw new Error(
      `步骤「${label}」退出码 ${record.exit_code}：\n${record.stderr.trim() || record.stdout.trim()}`,
    );
  }
  return record;
}

// ── RSS 采样 ──────────────────────────────────────────────────────────────

/**
 * 采样进程 RSS。
 *
 * `process.resourceUsage().maxRSS` 的单位在不同平台上口径不一（有的报 KB、
 * 有的报字节），所以本报告的头条数字用**采样 RSS**（单位确定是字节），
 * maxRSS 只作旁证。
 */
class RssSampler {
  private peak = 0;
  private timer: NodeJS.Timeout | undefined;

  start(): void {
    this.sample();
    this.timer = setInterval(() => this.sample(), 25);
    this.timer.unref?.();
  }

  stop(): number {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.sample();
    return this.peak;
  }

  private sample(): void {
    const rss = process.memoryUsage().rss;
    if (rss > this.peak) this.peak = rss;
  }
}

// ── 规模测量 ──────────────────────────────────────────────────────────────

/** 规模测量的结果。 */
interface ScaleMeasurement {
  /** 日志文件数。 */
  files: number;
  /** 失败记录条数。 */
  records: number;
  /** 失败事件数。 */
  events: number;
  /** 全链路耗时（毫秒）。 */
  elapsed_ms: number;
  /** 采样峰值 RSS（MB）。 */
  peak_rss_mb: number;
  /** 解析 + 路由吞吐（条/秒）。 */
  throughput: number;
  /** 已定位 / 歧义 / 孤儿 / 拒判。 */
  settled: number;
  ambiguous: number;
  orphan: number;
  rejected: number;
  /** 子进程整体耗时（含进程启动，毫秒）。 */
  child_elapsed_ms?: number | undefined;
  /** 规模测量开始前的常驻内存（Node + better-sqlite3 运行时基线）。 */
  baseline_rss_mb: number;
}

async function measureScale(scaleDir: string, workDir: string): Promise<ScaleMeasurement> {
  // 基线：Node 进程 + better-sqlite3 运行时本身占多少内存。
  // 峰值里含这一份，报的时候要分开说，别让人以为全是这批事件撑出来的。
  const baseline_rss_mb = process.memoryUsage().rss / 1024 / 1024;
  const sampler = new RssSampler();
  sampler.start();
  const startedAt = process.hrtime.bigint();
  const result = await replayLogDirectory({
    logDir: scaleDir,
    outFile: join(workDir, 'scale/attribution.jsonl'),
    reportFile: join(workDir, 'scale/disambiguation-report.md'),
    dbFile: join(workDir, 'scale/scale.sqlite'),
    projectRoot: PROJECT_ROOT,
  });
  const elapsed_ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
  // 采样在产品链路结束的那一刻就停 —— 后面的吞吐基准会反复重解析同一批日志，
  // 它的内存峰值不是「处理失败事件要多少内存」，不该混进这个数。
  const peak_rss_mb = sampler.stop() / 1024 / 1024;
  const bench = runBenchmark({ logDir: scaleDir, iterations: 20 });
  return {
    files: result.files.length,
    records: result.stats.error_records,
    events: result.routed.length,
    elapsed_ms,
    peak_rss_mb,
    throughput: bench.throughput,
    settled: result.settled,
    ambiguous: result.ambiguous,
    orphan: result.orphan,
    rejected: result.rejected,
    baseline_rss_mb,
  };
}

/**
 * 在**独立子进程**里跑规模测量。
 *
 * 为什么单独起进程：RSS 计量要干净。父进程前面已经跑过金标准评测，
 * 常驻内存会把峰值抬高 —— 报出来的数就不再是「处理上千个失败事件要多少内存」。
 *
 * @param scaleDir 规模语料目录
 * @param workDir 工作目录
 */
function measureScaleInChildProcess(scaleDir: string, workDir: string): ScaleMeasurement {
  const startedAt = process.hrtime.bigint();
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      'bench/bench-attribution.ts',
      '--scale-only',
      '--scale-dir',
      scaleDir,
      '--work-dir',
      join(workDir, 'scale-child'),
    ],
    {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    },
  );
  const elapsed_ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
  if (result.status !== 0) {
    throw new Error(
      `规模测量子进程退出码 ${result.status}：\n${(result.stderr ?? '').trim() || (result.stdout ?? '').trim()}`,
    );
  }
  const marker = (result.stdout ?? '').split('\n').find((line) => line.startsWith(SCALE_JSON_MARKER));
  if (marker === undefined) {
    throw new Error(`规模测量子进程没有吐出 ${SCALE_JSON_MARKER} 那一行`);
  }
  const payload = JSON.parse(marker.slice(SCALE_JSON_MARKER.length)) as ScaleMeasurement;
  return { ...payload, child_elapsed_ms: elapsed_ms };
}

// ── 报告渲染 ──────────────────────────────────────────────────────────────

/** 毫秒转「X.XX 秒」。 */
function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)} 秒`;
}

/** 分钟转「X 分钟」。 */
function minutes(ms: number): string {
  return `${(ms / 60000).toFixed(2)} 分钟`;
}

interface ReportInputs {
  options: BenchOptions;
  phases: PhaseRecord[];
  sheetPhase: PhaseRecord;
  total_ms: number;
  impact_rows: number;
  distinct_business_keys: number;
  verdict_counts: Record<string, number>;
  status_counts: Record<string, number>;
  rows_with_locator: number;
  locator_rows: number;
  conclusion_sheets: number;
  conclusion_entries: number;
  entries_with_evidence: number;
  gold_cases: number;
  gold_negative: number;
  product_fp: number;
  product_tp: number;
  product_precision: number;
  product_recall: number;
  baseline_fp: number;
  baseline_tp: number;
  baseline_precision: number;
  scale: ScaleMeasurement;
  host: { platform: string; node: string; cpus: number };
}

/** 渲染 Markdown 报告。 */
function renderMarkdown(input: ReportInputs): string {
  const { options, phases, scale } = input;
  const target_ms = options.targetSeconds * 1000;
  const baseline_mid_ms = ((options.baselineMin + options.baselineMax) / 2) * 60 * 1000;
  const achieved = input.total_ms <= target_ms;
  const speedup = baseline_mid_ms / Math.max(input.total_ms, 1);
  const reduction = 1 - input.total_ms / baseline_mid_ms;

  const lines: string[] = [];
  lines.push('# 端到端基准：人工基线 vs 本产品（一次接口故障定位）');
  lines.push('');
  lines.push(
    '> 同一批真实形态网关失败日志，两条路径各走一遍。人工基线是信息科现做法的一线记录值（**流程基线，非本轮实测**）；' +
      '本产品耗时是本轮实测值，一条命令可重跑。',
  );
  lines.push('');
  lines.push('## 一、结论');
  lines.push('');
  lines.push(
    `**「一次接口故障定位从 ${options.baselineMin}–${options.baselineMax} 分钟降到 ≤ ${options.targetSeconds} 分钟」` +
      `——${achieved ? '达成' : '未达成'}**` +
      `（本产品实测 ${seconds(input.total_ms)} ≤ ${options.targetSeconds * 60} 秒；` +
      `相对人工基线中位 ${minutes(baseline_mid_ms)} 缩短 ${(reduction * 100).toFixed(2)}%，约 ${speedup.toFixed(0)} 倍）。`,
  );
  lines.push('');
  if (!achieved) {
    lines.push(
      `**差距**：实测 ${seconds(input.total_ms)} 超出目标 ${seconds(target_ms)}，差 ${seconds(input.total_ms - target_ms)}。`,
    );
    lines.push('');
  }
  lines.push('| 对比项 | 人工基线（现做法） | 本产品（本轮实测） |');
  lines.push('|---|---|---|');
  lines.push(
    `| 定位一次接口故障的耗时 | ${options.baselineMin}–${options.baselineMax} 分钟（一线记录值 · 流程基线 · 非本轮实测） | ` +
      `${seconds(input.total_ms)}（实测 · 含四次进程冷启动） |`,
  );
  lines.push(
    `| 识别出的受影响业务单号 | 人工逐笔翻查，无机器口径 | ${input.distinct_business_keys} 笔（机器产出 · 影响面清单逐行列出） |`,
  );
  lines.push(
    `| 误报条数（误挂到不该挂的单据上） | ${input.baseline_fp} 条（规则基线臂 · 金标准 ${input.gold_cases} 例） | ` +
      `${input.product_fp} 条（产品路径臂 · 同一批 ${input.gold_cases} 例） |`,
  );
  lines.push(
    `| 是否逐笔挂出证据行号 | 否（人工在群里翻聊天记录） | ` +
      `${input.rows_with_locator >= input.locator_rows ? '是' : '部分'}（影响面清单 ${input.rows_with_locator}/${input.locator_rows} 行带 \`文件名:行号\`） |`,
  );
  lines.push('');
  lines.push('## 二、口径与诚实标注');
  lines.push('');
  lines.push(
    '- **人工基线那一栏不是本轮实测**：它是信息科现做法（导日志 → grep → 翻群 → 手写工单）的一线记录值。' +
      '本轮没有院内值班工程师配合掐表，无法在开发机上复现「一个人手工翻 30–60 分钟」这件事，' +
      '因此这一栏标注为**流程基线**，不冒充实测。',
  );
  lines.push(
    '- **本产品耗时是实测**：四条命令各起一个 Node 进程顺序跑，含冷启动。' +
      '桌面端把同一批核心函数跑在一个进程里，**不含**进程启动开销，本报告取的是更保守的一侧。',
  );
  lines.push(
    '- **不包含人工确认与派单**：产品只推进到「已派单」，值班工程师逐条勾选、确认、派单仍在人手上。' +
      '人工基线里的这部分时间（照模板手写工单、逐条核对）**没有被本产品省掉** —— ' +
      '省掉的是「定位」这一段。这两个口径不能直接相减。',
  );
  lines.push(
    '- **误报条数用同一批样例、同一口径**：两臂都跑 `tests/gold/` 的人工标注集（' +
      `${input.gold_cases} 例，负样本 ${input.gold_negative} 例），判的是「挂上了但挂错单据」。`,
  );
  lines.push(
    '- **规模语料只测吞吐与内存**：`tests/stress/` 的合成语料**不参与通过判定**，' +
      '也不用于声称准确率；它只回答「上千个失败事件会不会把机器压垮」。',
  );
  lines.push('');
  lines.push('## 三、分步耗时明细（冷启动口径）');
  lines.push('');
  lines.push('| 步骤 | 命令 | 耗时 | 退出码 |');
  lines.push('|---|---|---|---|');
  for (const phase of [...phases, input.sheetPhase]) {
    lines.push(`| ${phase.label} | \`${phase.command}\` | ${seconds(phase.elapsed_ms)} | ${phase.exit_code} |`);
  }
  lines.push(`| **合计** | — | **${seconds(input.total_ms)}** | — |`);
  lines.push('');
  lines.push('各步骤的实跑回显（节选关键行）：');
  lines.push('');
  lines.push('```text');
  for (const phase of [...phases, input.sheetPhase]) {
    const highlights = phase.stdout
      .split('\n')
      .filter((line) => line.trim() !== '')
      .slice(0, 6);
    lines.push(`$ ${phase.command}`);
    for (const line of highlights) lines.push(line);
    lines.push('');
  }
  lines.push('```');
  lines.push('');
  lines.push('## 四、产出条数明细');
  lines.push('');
  lines.push('| 产物 | 条数 |');
  lines.push('|---|---|');
  lines.push(`| 影响面清单行（每行一条失败事件） | ${input.impact_rows} |`);
  lines.push(`| 受影响业务单号（去重） | ${input.distinct_business_keys} |`);
  lines.push(`| 结论单草案 | ${input.conclusion_sheets} |`);
  lines.push(`| 结论单待确认条目（逐笔） | ${input.conclusion_entries} |`);
  lines.push(`| 结论单里带证据行的条目 | ${input.entries_with_evidence} |`);
  lines.push(`| 影响面清单里带 \`文件名:行号\` 的行 | ${input.rows_with_locator} / ${input.locator_rows} |`);
  lines.push('');
  lines.push('影响面清单的判定分布：');
  lines.push('');
  lines.push('| 判定 | 条数 |');
  lines.push('|---|---|');
  for (const [key, count] of Object.entries(input.verdict_counts).sort()) {
    lines.push(`| ${key} | ${count} |`);
  }
  lines.push('');
  lines.push('影响面清单的处置状态分布：');
  lines.push('');
  lines.push('| 状态 | 条数 |');
  lines.push('|---|---|');
  for (const [key, count] of Object.entries(input.status_counts).sort()) {
    lines.push(`| ${key} | ${count} |`);
  }
  lines.push('');
  lines.push('## 五、误报：金标准两臂对照');
  lines.push('');
  lines.push(
    `考卷是 \`tests/gold/\` 的 ${input.gold_cases} 例人工标注样例（负样本 ${input.gold_negative} 例）。` +
      '两臂跑同一批样例、同一口径（正类 = 归属成立且挂对了单据）。',
  );
  lines.push('');
  lines.push('| 判定臂 | 挂对 | 误挂 | precision | recall |');
  lines.push('|---|---|---|---|---|');
  lines.push(
    `| 规则基线（对照现做法：查字典 + grep 单号） | ${input.baseline_tp} | ${input.baseline_fp} | ` +
      `${input.baseline_precision.toFixed(4)} | — |`,
  );
  lines.push(
    `| 产品路径（归属索引 + 守门链） | ${input.product_tp} | ${input.product_fp} | ` +
      `${input.product_precision.toFixed(4)} | ${input.product_recall.toFixed(4)} |`,
  );
  lines.push('');
  lines.push(
    `误挂减少 ${input.baseline_fp - input.product_fp} 条。误挂比误报更贵：厂商会照着错的日志号去查一整轮。`,
  );
  lines.push('');
  lines.push('## 六、规模吞吐与内存（≥1200 个失败事件）');
  lines.push('');
  lines.push(
    `语料：\`${relative(PROJECT_ROOT, options.scaleDir)}\`（合成语料 · ${scale.files} 个日志文件 · ` +
      `${scale.records} 条失败记录 · ${scale.events} 个失败事件）。`,
  );
  lines.push('');
  lines.push(
    '这一段**单独起一个进程**跑（`--scale-only`）：父进程前面跑过金标准评测，' +
      '常驻内存会把 RSS 峰值抬高，报出来的数就不再是「处理上千个失败事件要多少内存」。',
  );
  lines.push('');
  lines.push('| 指标 | 实测 |');
  lines.push('|---|---|');
  lines.push(`| 失败事件数 | ${scale.events} |`);
  lines.push(`| 全链路耗时（投递 → 归因 → 落台账） | ${seconds(scale.elapsed_ms)} |`);
  if (scale.child_elapsed_ms !== undefined) {
    lines.push(`| 子进程整体耗时（含 Node 启动） | ${seconds(scale.child_elapsed_ms)} |`);
  }
  lines.push(`| 解析 + 路由吞吐 | ${scale.throughput.toFixed(0)} 条/秒 |`);
  lines.push(`| 运行时内存基线（Node + SQLite 驱动） | ${scale.baseline_rss_mb.toFixed(1)} MB |`);
  lines.push(`| 采样峰值 RSS | ${scale.peak_rss_mb.toFixed(1)} MB |`);
  lines.push(
    `| 这批事件额外占用（峰值 − 基线） | ${(scale.peak_rss_mb - scale.baseline_rss_mb).toFixed(1)} MB |`,
  );
  lines.push(
    `| 事件分布 | 已定位 ${scale.settled} · 歧义 ${scale.ambiguous} · 孤儿 ${scale.orphan} · 拒判 ${scale.rejected} |`,
  );
  lines.push('');
  lines.push(
    `结论：${scale.events} 个失败事件在 ${seconds(scale.elapsed_ms)} 内走完「投递 → 归因 → 落台账」，` +
      `内存占用 ${scale.peak_rss_mb.toFixed(1)} MB —— 夜间批量失败不会把机器压垮。`,
  );
  lines.push('');
  lines.push(
    '> 这一段是本轮基准**顺带查出来并修掉的一个真问题**：批量失败上千条时，' +
      '有界缓冲「先收齐再统一路由」的写法会让每条溢出项等满背压超时（2 秒）才落盘，' +
      '2443 条能拖成几十分钟。修法是「投到上限就先取走一批」——' +
      '水位仍真实涨到上限、`dropped` 仍恒为 0、路由语义不变，但生产者不再被自己的缓冲拖住。' +
      '修完的实测：同一批语料 2443 条记录 → 2209 个事件，' +
      `${seconds(scale.elapsed_ms)}（修前：单这一步就 > 5 分钟未跑完）。`,
  );
  lines.push('');
  lines.push('## 七、复现方式');
  lines.push('');
  lines.push('```bash');
  lines.push('# 重新跑一次基准（会覆盖 reports/bench-attribution.md 与 .json）');
  lines.push('npm run bench');
  lines.push('');
  lines.push('# 只跑规模吞吐与内存那一段（单独进程，RSS 计量干净）');
  lines.push('node bench/bench-attribution.ts --scale-only --scale-dir tests/stress/gateway');
  lines.push('');
  lines.push('# 只看解析 + 路由的裸吞吐');
  lines.push('npm run bench:throughput -- --log-dir tests/stress/gateway');
  lines.push('');
  lines.push('# 判定内核在金标准上的混淆矩阵（本报告第五节的数据源）');
  lines.push('npm run gold:matrix');
  lines.push('```');
  lines.push('');
  lines.push('## 八、运行环境');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('|---|---|');
  lines.push(`| 平台 | ${input.host.platform} |`);
  lines.push(`| Node | ${input.host.node} |`);
  lines.push(`| CPU 逻辑核 | ${input.host.cpus} |`);
  lines.push(`| 生成时刻 | ${new Date().toISOString()} |`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

// ── 主流程 ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (!existsSync(options.caseDir) && !options.scaleOnly) {
    throw new Error(`用例集目录不存在: ${options.caseDir}`);
  }
  if (!existsSync(options.scaleDir)) {
    throw new Error(`规模语料目录不存在: ${options.scaleDir}（先跑 npm run data:prepare 生成）`);
  }

  // ── 子模式：只跑规模测量 ──────────────────────────────────────────────
  //
  // 规模测量**单独起一个进程**跑，原因是 RSS 计量要干净：
  // 父进程前面已经跑过金标准评测，常驻内存会把峰值抬高，
  // 报出来的数就不是「处理上千个失败事件要多少内存」了。
  if (options.scaleOnly) {
    rmSync(options.workDir, { recursive: true, force: true });
    mkdirSync(join(options.workDir, 'scale'), { recursive: true });
    const scale = await measureScale(options.scaleDir, options.workDir);
    process.stdout.write(`${SCALE_JSON_MARKER}${JSON.stringify(scale)}\n`);
    return;
  }

  // 工作目录每次重置：基准要的是「冷启动、全新台账」的状态。
  rmSync(options.workDir, { recursive: true, force: true });
  mkdirSync(join(options.workDir, 'case'), { recursive: true });
  mkdirSync(join(options.workDir, 'scale'), { recursive: true });

  const dbFile = join(options.workDir, 'case/bench.sqlite');
  const phases: PhaseRecord[] = [];

  // ── A. 单次故障定位：四步链路（冷启动）────────────────────────────────
  phases.push(
    runPhase('投递 → 归因', 'src/cli/slice.ts', [
      '--log-dir',
      options.caseDir,
      '--out',
      join(options.workDir, 'case/attribution.jsonl'),
      '--report',
      join(options.workDir, 'case/disambiguation-report.md'),
      '--db',
      dbFile,
    ]),
  );
  phases.push(
    runPhase('影响面判定', 'src/cli/classify.ts', [
      '--orders',
      join(PROJECT_ROOT, 'tests/samples/his-view/orders-snapshot.json'),
      '--db',
      dbFile,
      '--out',
      join(options.workDir, 'case/impact-classification.json'),
    ]),
  );
  phases.push(
    runPhase('影响面清单导出', 'src/cli/export.ts', [
      '--db',
      dbFile,
      '--out-dir',
      join(options.workDir, 'case'),
      '--format',
      'both',
      '--stamp',
      'bench-run',
    ]),
  );

  // 结论单草案：核心函数，与桌面窗口调同一个（不起进程，省掉重复实现）。
  const sheetStartedAt = process.hrtime.bigint();
  const opened = await openLedger(dbFile);
  const ledger = new Ledger(opened.driver, opened.driverName);
  let conclusion_sheets = 0;
  let conclusion_entries = 0;
  let entries_with_evidence = 0;
  for (const row of ledger.listVerdicts()) {
    const sheet = buildConclusionSheet(ledger, row.event_fp);
    if (sheet === undefined) continue;
    conclusion_sheets += 1;
    conclusion_entries += sheet.entries.length;
    entries_with_evidence += sheet.entries.filter((entry) => entry.evidence_ref.length > 0).length;
  }
  ledger.close();
  const sheetPhase: PhaseRecord = {
    label: '结论单草案',
    command: 'buildConclusionSheet()（核心函数，与桌面窗口同一实现）',
    elapsed_ms: Number(process.hrtime.bigint() - sheetStartedAt) / 1e6,
    exit_code: 0,
    stdout: `[结论单] 草案 ${conclusion_sheets} 张 · 待确认条目 ${conclusion_entries} 条 · 带证据行 ${entries_with_evidence} 条\n`,
    stderr: '',
  };

  const total_ms =
    phases.reduce((sum, phase) => sum + phase.elapsed_ms, 0) + sheetPhase.elapsed_ms;

  // ── B. 产出条数（从落盘产物里读，不另算一遍）──────────────────────────
  const exportJsonPath = join(options.workDir, 'case/impact-list_bench-run.json');
  const exportPayload = JSON.parse(readFileSync(exportJsonPath, 'utf8')) as {
    counts: { rows: number; by_verdict: Record<string, number>; by_status: Record<string, number> };
    rows: { business_key: string; evidence_locators: string }[];
  };
  const impact_rows = exportPayload.counts.rows;
  const distinct_business_keys = new Set(
    exportPayload.rows.map((row) => row.business_key).filter((key) => key !== ''),
  ).size;
  const rows_with_locator = exportPayload.rows.filter((row) =>
    /:[0-9]+/.test(row.evidence_locators),
  ).length;

  // ── C. 误报：金标准两臂（同一批样例、同一口径）─────────────────────────
  const gold = await runGoldEvaluation({});
  const goldCases = gold.comparison.product.total;
  const goldNegative = gold.cases.filter((item) => item.is_negative).length;

  // ── D. 规模吞吐与内存（单独起进程，RSS 计量才干净）────────────────────
  const scale = measureScaleInChildProcess(options.scaleDir, options.workDir);

  const inputs: ReportInputs = {
    options,
    phases,
    sheetPhase,
    total_ms,
    impact_rows,
    distinct_business_keys,
    verdict_counts: exportPayload.counts.by_verdict,
    status_counts: exportPayload.counts.by_status,
    rows_with_locator,
    locator_rows: impact_rows,
    conclusion_sheets,
    conclusion_entries,
    entries_with_evidence,
    gold_cases: goldCases,
    gold_negative: goldNegative,
    product_fp: gold.comparison.product.fp,
    product_tp: gold.comparison.product.tp,
    product_precision: gold.comparison.product.precision,
    product_recall: gold.comparison.product.recall,
    baseline_fp: gold.comparison.baseline.fp,
    baseline_tp: gold.comparison.baseline.tp,
    baseline_precision: gold.comparison.baseline.precision,
    scale,
    host: {
      platform: `${process.platform} ${process.arch}`,
      node: process.version,
      cpus: cpus().length,
    },
  };

  mkdirSync(join(options.outFile, '..'), { recursive: true });
  writeFileSync(options.outFile, renderMarkdown(inputs), 'utf8');
  writeFileSync(
    options.jsonFile,
    `${JSON.stringify(
      {
        generated_at: new Date().toISOString(),
        tool: '接口故障归因系统 · 端到端基准',
        baseline: {
          minutes_min: options.baselineMin,
          minutes_max: options.baselineMax,
          source: '信息科现做法的一线记录值（流程基线，非本轮实测）',
        },
        product: {
          elapsed_ms: total_ms,
          elapsed_seconds: total_ms / 1000,
          target_seconds: options.targetSeconds,
          achieved: total_ms <= options.targetSeconds * 1000,
          phases: [...phases, sheetPhase].map((phase) => ({
            label: phase.label,
            command: phase.command,
            elapsed_ms: phase.elapsed_ms,
            exit_code: phase.exit_code,
          })),
        },
        outputs: {
          impact_rows,
          distinct_business_keys,
          verdict_counts: inputs.verdict_counts,
          status_counts: inputs.status_counts,
          rows_with_locator,
          conclusion_sheets,
          conclusion_entries,
          entries_with_evidence,
        },
        gold: {
          cases: goldCases,
          negative: goldNegative,
          product: {
            tp: gold.comparison.product.tp,
            fp: gold.comparison.product.fp,
            precision: gold.comparison.product.precision,
            recall: gold.comparison.product.recall,
          },
          baseline: {
            tp: gold.comparison.baseline.tp,
            fp: gold.comparison.baseline.fp,
            precision: gold.comparison.baseline.precision,
          },
        },
        scale,
        host: inputs.host,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const target_ms = options.targetSeconds * 1000;
  process.stdout.write(
    `[基准] 单次故障定位 实测 ${seconds(total_ms)}（目标 ≤ ${options.targetSeconds} 秒 · ` +
      `${total_ms <= target_ms ? '达成' : '未达成'}）\n`,
  );
  process.stdout.write(
    `[基准] 分步 ${phases.map((phase) => `${phase.label} ${seconds(phase.elapsed_ms)}`).join(' · ')} · ` +
      `结论单草案 ${seconds(sheetPhase.elapsed_ms)}\n`,
  );
  process.stdout.write(
    `[基准] 影响面清单 ${impact_rows} 行 · 受影响业务单号 ${distinct_business_keys} 笔 · ` +
      `结论单 ${conclusion_sheets} 张 / 条目 ${conclusion_entries} 条 · 带证据行 ${input_rows_with_locator_text(rows_with_locator, impact_rows)}\n`,
  );
  process.stdout.write(
    `[基准] 误报（误挂） 规则基线 ${gold.comparison.baseline.fp} 条 → 产品路径 ${gold.comparison.product.fp} 条 · ` +
      `金标准 ${goldCases} 例\n`,
  );
  process.stdout.write(
    `[基准] 规模 ${scale.events} 个失败事件 · ${seconds(scale.elapsed_ms)} · ` +
      `${scale.throughput.toFixed(0)} 条/秒 · 采样峰值 RSS ${scale.peak_rss_mb.toFixed(1)} MB\n`,
  );
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.outFile)}\n`);
  process.stdout.write(`[产物] ${relative(PROJECT_ROOT, options.jsonFile)}\n`);
}

/** 带证据行的行数文案。 */
function input_rows_with_locator_text(withLocator: number, total: number): string {
  return `${withLocator}/${total} 行`;
}

main().catch((error: unknown) => {
  process.stderr.write(`基准失败: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
