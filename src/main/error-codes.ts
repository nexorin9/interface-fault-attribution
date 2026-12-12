/**
 * 错误码字典的**文件读取**（主进程与 CLI 用；渲染层走 IPC，不读文件）。
 *
 * ── 为什么单独一个文件 ──────────────────────────────────────────────────
 *
 * `src/core/error-codes.ts` 是**纯逻辑**（类型、校验、查表），不碰文件系统，
 * 所以渲染层可以安全 import 它（浏览器里没有 `node:fs`）。
 * 读文件这件事只发生在主进程与 CLI 里，放在这里。
 *
 * ── 路径怎么定 ──────────────────────────────────────────────────────────
 *
 * 候选路径按顺序试，命中第一个存在的：
 *
 * 1. `CF_ERROR_CODES_FILE` 环境变量（现场自定义码面时用）；
 * 2. **本文件所在项目的** `data/error-codes.json`（开发态与打包态都对）；
 * 3. 当前工作目录下的 `data/error-codes.json`（从别处跑 CLI 时兜底）。
 *
 * 一个都找不到 ⇒ **明确报错**，不静默用空字典 ——
 * 空字典意味着界面上每一个错误码都显示「未登记」，那比报错糟得多。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ERROR_CODES_RELATIVE_PATH,
  validateErrorCodeDictionary,
  type ErrorCodeDictionary,
} from '../core/error-codes.ts';
import { CONFIG_ENV_VARS } from './config.ts';

/** 自定义码面文件的环境变量名（唯一定义处在 `src/main/config.ts`）。 */
export const ERROR_CODES_FILE_ENV = CONFIG_ENV_VARS.ERROR_CODES_FILE;

/** 读字典时的候选路径（按顺序）。 */
export function errorCodeCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates: string[] = [];
  const configured = env[ERROR_CODES_FILE_ENV];
  if (configured !== undefined && configured.trim() !== '') {
    candidates.push(isAbsolute(configured.trim()) ? configured.trim() : resolve(configured.trim()));
  }
  // 本文件在 `src/main/` 下 ⇒ 上两级是项目根。
  const here = dirname(fileURLToPath(import.meta.url));
  candidates.push(resolve(here, '..', '..', ERROR_CODES_RELATIVE_PATH));
  candidates.push(resolve(process.cwd(), ERROR_CODES_RELATIVE_PATH));
  return candidates;
}

/**
 * 读一份错误码字典。
 *
 * @param options 参数（可指定路径与环境变量）
 */
export function loadErrorCodeDictionary(options: {
  path?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
} = {}): ErrorCodeDictionary {
  const env = options.env ?? process.env;
  const candidates = options.path !== undefined ? [options.path] : errorCodeCandidates(env);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error(
      `找不到错误码字典（试过 ${candidates.join('、')}）。` +
        `请确认 ${ERROR_CODES_RELATIVE_PATH} 在，或用 ${ERROR_CODES_FILE_ENV} 指定路径。`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(found, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(
      `错误码字典读不出来（${found}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return validateErrorCodeDictionary(parsed);
}

/**
 * 读字典，失败时返回一份**只含兜底条目**的字典。
 *
 * 给「不能让界面因为一份配置文件崩掉」的场景用 ——
 * 界面照样能显示「未登记的错误码 + 按错误信息排查」，
 * 而不是整块白屏。
 *
 * @param options 参数
 */
export function loadErrorCodeDictionarySafe(options: {
  path?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
} = {}): { dictionary: ErrorCodeDictionary; error: string | null } {
  try {
    return { dictionary: loadErrorCodeDictionary(options), error: null };
  } catch (error) {
    return {
      dictionary: {
        version: 'unavailable',
        note: '错误码字典不可用，界面只显示兜底说明。',
        codes: [],
      },
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
