#!/usr/bin/env node
/**
 * 竖切主路径的吞吐基准。
 *
 * 测的是「投递目录 → 解析 → 归属路由 → 事件」这条主路径每秒能处理多少条失败记录，
 * 用来盯住两件事：① 有界背压与增量重算落地后性能不退化；② 夜间批量失败场景下
 * 一次性上千个事件不会被解析卡死。
 *
 * ── 与 CLI 运维通道的关系（任务 41）─────────────────────────────────────
 *
 * 基准实现抽在 `src/core/bench.ts`（`runBenchmark`），本命令与
 * `npm run cli -- bench` 调的是**同一个函数** —— 两个入口报的数不会因为
 * 预热次数、迭代次数、统计口径不同而对不上。
 *
 * 用法：node src/cli/bench.ts [--log-dir <目录>] [--iterations <次数>]
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBenchmark } from '../core/bench.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function argValue(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1] !== undefined) return process.argv[index + 1] as string;
  return fallback;
}

const logDir = join(PROJECT_ROOT, argValue('--log-dir', 'tests/samples/gateway'));
const iterations = Number.parseInt(argValue('--iterations', '200'), 10);

let result;
try {
  result = runBenchmark({ logDir, iterations });
} catch (error) {
  process.stderr.write(
    `投递目录里没有 .log 文件: ${logDir}（${error instanceof Error ? error.message : String(error)}）\n`,
  );
  process.exit(1);
}

process.stdout.write(
  `[基准] 文件 ${result.files} 个 · 迭代 ${result.iterations} 次 · 耗时 ${result.elapsed_ms.toFixed(1)} ms\n`,
);
process.stdout.write(
  `[基准] 解析 ${result.records} 条失败记录 · 路由 ${result.events} 个事件 · ` +
    `${result.throughput.toFixed(0)} 条/秒 · 峰值 RSS ${result.rss_mb.toFixed(1)} MB\n`,
);
