#!/usr/bin/env node
/**
 * 安装体检：一份刚 clone 下来的仓库，能不能真的跑起来。
 *
 * 为什么要有这个脚本：
 *   `npm install` 成功 ≠ 这个仓库能跑。这个项目有几处「缺了就起不来」的东西，
 *   它们都不在 package.json 里：
 *
 *   1. **Node 版本**：`package.json` 的 `engines.node` 写了 >= 22.6.0，
 *      因为代码用 `node --experimental-strip-types` 直接跑 `.ts` 源文件。
 *      版本低了会在第一条命令就报一串看不懂的语法错误。
 *   2. **错误码字典 `data/error-codes.json`**：界面与 CLI 的唯一口径。
 *      `src/main/error-codes.ts` 没有内置兜底 —— 找不到就直接报错退出。
 *      字典读不出来，整个界面每个错误码都显示「未登记」。
 *   3. **运行期依赖装上了没有**：`better-sqlite3` 是原生模块，
 *      `npm ci` 之后没编出来的话，第一条台账相关的命令就崩。
 *   4. **证据类文件还在不在**：金标准夹具（`tests/gold/`）、真实形态日志
 *      （`tests/samples/`）、实测截图（`docs/screenshots/`）——
 *      这些不是运行时数据，是「判得对」的证据和 README 的引用对象，
 *      清理时最容易被误删。
 *
 * 用法：
 *   npm run check:install
 *
 * 退出码：0 = 全部通过；1 = 有检查项不过（每项都写清怎么修）。
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ERROR_CODES_RELATIVE_PATH } from '../src/core/error-codes.ts';
import { loadErrorCodeDictionarySafe } from '../src/main/error-codes.ts';

/** 项目根目录（脚本在 `scripts/` 下 ⇒ 上两级是根）。 */
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** package.json 里声明的最低 Node 版本。 */
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 6;

/** 一项检查的结果。 */
interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  remedy: string;
}

/**
 * 判 Node 版本是否够。
 *
 * @param version `process.version` 形如 `v22.6.0`
 * @returns 是否满足最低版本
 */
export function nodeVersionOk(version: string): boolean {
  const match = /^v(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major !== MIN_NODE_MAJOR) return major > MIN_NODE_MAJOR;
  return minor >= MIN_NODE_MINOR;
}

/**
 * 判一个依赖包能不能被解析。
 *
 * 用 `require.resolve` 而不是 `import`，因为只想确认「装上了」，
 * 不想在体检阶段就把原生模块真的 load 进来。
 *
 * @param name 包名
 * @returns 是否可解析
 */
export function dependencyResolvable(name: string): boolean {
  try {
    createRequire(resolve(PROJECT_ROOT, 'package.json')).resolve(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * 跑一遍全部检查。
 *
 * @returns 逐项结果
 */
export function runChecks(): CheckResult[] {
  const results: CheckResult[] = [];

  // ① Node 版本
  const versionOk = nodeVersionOk(process.version);
  results.push({
    name: 'Node 版本',
    ok: versionOk,
    detail: `当前 ${process.version}，要求 >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`,
    remedy: '装一个 Node 22.6 或更新的版本（代码用 node 原生跑 .ts 源文件）',
  });

  // ② 依赖装上了没有
  const required = ['better-sqlite3', 'chokidar', 'vitest', 'typescript'];
  const missing = required.filter((name) => !dependencyResolvable(name));
  results.push({
    name: '运行期与开发期依赖',
    ok: missing.length === 0,
    detail:
      missing.length === 0
        ? `${required.join('、')} 均已就位`
        : `缺 ${missing.join('、')}`,
    remedy: '在项目根执行 npm ci（锁文件在，装出来的版本与本轮验收一致）',
  });

  // ③ 锁文件在不在（决定能不能可重装）
  results.push({
    name: 'package-lock.json',
    ok: existsSync(resolve(PROJECT_ROOT, 'package-lock.json')),
    detail: existsSync(resolve(PROJECT_ROOT, 'package-lock.json')) ? '在' : '不在',
    remedy: '锁文件必须随仓库发布，否则装不出与验收一致的版本',
  });

  // ④ 错误码字典：程序起不来的头号原因
  const dictionary = loadErrorCodeDictionarySafe({ env: process.env });
  const dictionaryOk = dictionary.error === null && dictionary.dictionary.codes.length > 0;
  results.push({
    name: `错误码字典 ${ERROR_CODES_RELATIVE_PATH}`,
    ok: dictionaryOk,
    detail: dictionaryOk
      ? `${dictionary.dictionary.codes.length} 条，版本 ${dictionary.dictionary.version}`
      : (dictionary.error ?? '字典为空'),
    remedy: `把 ${ERROR_CODES_RELATIVE_PATH} 放回项目根（它是静态数据，不是运行时产物）`,
  });

  // ⑤ 证据与引用类文件：清理时最容易被误删的一批
  const evidencePaths: [string, string][] = [
    ['tests/gold/', '人工标注金标准夹具（判得对的唯一证据）'],
    ['tests/samples/', '真实形态日志夹具'],
    ['tests/stress/', '合成压力语料（只做鲁棒性，不参与判定）'],
    ['docs/screenshots/', 'README 引用的真实运行截图'],
    ['docs/concepts/', '视觉目标卡'],
    ['design-system/', '设计令牌'],
    ['reports/', '混淆矩阵与基准报告'],
    ['src/', '源码'],
  ];
  const lostEvidence = evidencePaths
    .filter(([relative]) => !existsSync(resolve(PROJECT_ROOT, relative)))
    .map(([relative, why]) => `${relative}（${why}）`);
  results.push({
    name: '证据与源码目录',
    ok: lostEvidence.length === 0,
    detail: lostEvidence.length === 0 ? `${evidencePaths.length} 项齐全` : `缺 ${lostEvidence.join('、')}`,
    remedy: '这些是证据与源码，不是运行时产物；清理时应当保留',
  });

  // ⑥ README 引用的三件东西
  const readmePath = resolve(PROJECT_ROOT, 'README.md');
  const qrcodePath = resolve(PROJECT_ROOT, 'qrcode.jpg');
  const licensePath = resolve(PROJECT_ROOT, 'LICENSE');
  const readmeOk = existsSync(readmePath) && existsSync(qrcodePath) && existsSync(licensePath);
  results.push({
    name: 'README.md / qrcode.jpg / LICENSE',
    ok: readmeOk,
    detail: readmeOk
      ? '三件都在'
      : `缺 ${[!existsSync(readmePath) && 'README.md', !existsSync(qrcodePath) && 'qrcode.jpg', !existsSync(licensePath) && 'LICENSE']
          .filter(Boolean)
          .join('、')}`,
    remedy: 'README 与关注区块引用的二维码、许可证都要随仓库发布',
  });

  return results;
}

/**
 * 打印体检报告。
 *
 * @param results 逐项结果
 * @returns 退出码（0 = 全过，1 = 有不过）
 */
export function report(results: readonly CheckResult[]): number {
  console.log('[安装体检] 刚 clone 下来的仓库能不能跑起来');
  for (const item of results) {
    console.log(`  [${item.ok ? '通过' : '不过'}] ${item.name} —— ${item.detail}`);
    if (!item.ok) console.log(`         怎么修：${item.remedy}`);
  }
  const failed = results.filter((item) => !item.ok);
  if (failed.length === 0) {
    console.log(`[安装体检] 全部通过（${results.length} 项）`);
    return 0;
  }
  console.log(`[安装体检] ${failed.length} 项不过（共 ${results.length} 项）`);
  return 1;
}

const exitCode = report(runChecks());
process.exitCode = exitCode;
