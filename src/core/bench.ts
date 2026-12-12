/**
 * 竖切主路径的吞吐基准（可复用）。
 *
 * ── 为什么抽出来 ────────────────────────────────────────────────────────
 *
 * 基准要回答的问题只有一个：**「投递目录 → 解析 → 归属路由 → 事件」这条主路径
 * 每秒能处理多少条失败记录**。它有两个调用方：
 *
 * - `npm run bench`：工程师手动跑一次，看当前机器上的数；
 * - CLI 运维通道的 `bench` 子命令：排障时顺手跑一次，和 doctor 放在同一条命令通道里。
 *
 * 两个调用方必须跑**同一个基准实现** —— 否则「命令行报的数」和「包脚本报的数」
 * 会因为预热次数、迭代次数、统计口径不同而对不上，基准本身就失去意义。
 *
 * ```
 *   投递目录 ──读入内存──▶ 预热一次（不计入吞吐）──▶ 迭代 N 次
 *      │                                                    │
 *      └──────────── 解析条数 / 路由事件数 / 耗时 / 吞吐 ◀───┘
 * ```
 *
 * 口径固定为：**解析条数 / 总耗时秒数**。路由出来的事件数单独报，
 * 不混进吞吐分子（一条失败记录可能落进同一个事件，重试行就是这种情况）。
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseGatewayLog } from '../adapters/file-drop/parse.ts';
import { routeRecords } from './attribution/router.ts';

/** 基准参数。 */
export interface BenchmarkOptions {
  /** 投递目录。 */
  logDir: string;
  /** 迭代次数（默认 200）。 */
  iterations?: number | undefined;
}

/** 基准结果。 */
export interface BenchmarkResult {
  /** 参与基准的日志文件数。 */
  files: number;
  /** 实际迭代次数。 */
  iterations: number;
  /** 总耗时（毫秒）。 */
  elapsed_ms: number;
  /** 累计解析出的失败记录条数。 */
  records: number;
  /** 累计路由出的事件数。 */
  events: number;
  /** 吞吐（条/秒）。 */
  throughput: number;
  /** 峰值 RSS（MB）。 */
  rss_mb: number;
}

/** 基准失败：投递目录里没有日志。 */
export class BenchmarkSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BenchmarkSourceError';
  }
}

/**
 * 跑一次基准。
 *
 * @param options 基准参数
 * @returns 基准结果
 * @throws {BenchmarkSourceError} 投递目录里没有 `.log` 文件
 */
export function runBenchmark(options: BenchmarkOptions): BenchmarkResult {
  const iterations = options.iterations ?? 200;
  const files = readdirSync(options.logDir)
    .filter((name) => name.endsWith('.log'))
    .sort();
  if (files.length === 0) {
    throw new BenchmarkSourceError(`投递目录里没有 .log 文件: ${options.logDir}`);
  }

  const buffers = files.map((name) => ({
    label: name,
    bytes: readFileSync(join(options.logDir, name)),
  }));

  // 预热一次，避免把 JIT 编译时间算进吞吐。
  for (const item of buffers) {
    const parsed = parseGatewayLog(item.bytes);
    routeRecords(parsed.records, { file_label: item.label });
  }

  const startedAt = process.hrtime.bigint();
  let records = 0;
  let events = 0;
  for (let i = 0; i < iterations; i += 1) {
    for (const item of buffers) {
      const parsed = parseGatewayLog(item.bytes);
      records += parsed.records.length;
      events += routeRecords(parsed.records, { file_label: item.label }).length;
    }
  }
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

  return {
    files: files.length,
    iterations,
    elapsed_ms: elapsedMs,
    records,
    events,
    throughput: records / (elapsedMs / 1000),
    rss_mb: process.memoryUsage().rss / 1024 / 1024,
  };
}
