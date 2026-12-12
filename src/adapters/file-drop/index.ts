import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  ADAPTER_ERROR_CODES,
  SourceAdapterError,
  type AdapterProbe,
  type AdapterWarning,
  type LoadOptions,
  type RawRecord,
  type SourceAdapter,
} from '../types.ts';
import { parseGatewayLog, type ParseStats } from './parse.ts';
import { summarizeDirty } from './dirty.ts';
import { TailTracker } from './tail.ts';

/**
 * 取数形态①：**网关错误日志投递目录**。
 *
 * 院内 ESB / 接口网关把错误日志写进一个固定目录，桌面工具盯着这个目录。
 * 这是三种取数形态里最脏的一种：编码混编、堆栈续行、半行截断、空行、缺列、
 * 同一个文件被反复追加 —— 全部是现场真实存在的形态，本层逐个扛住。
 *
 * ── 与参考实现的语义对应（任务 25 要求留痕）─────────────────────────────
 *
 * 1. **触发 → 一条工作**（`github_ref/macro/services/coding-agent-worker/index.ts`
 *    L8 `TRIGGER` 正则 + L35 `macro.events.on('message.posted')`）：
 *    源产品一条能匹配触发词的消息 ⇒ 起**一条**工作；匹配不上的直接 `return`。
 *    融合后：**新文件或追加写入 ⇒ 排一条工作**（一次增量读取），
 *    不是「一行日志排一条工作」。
 *
 * 2. **坏消息 warn-and-continue**（`github_ref/macro/services/agent_harness_service/src/runtime_commands.rs`
 *    L57-69：`tracing::warn!(… "dropping malformed runtime command broadcast")` 后 `continue`）：
 *    源产品遇到解不开的载荷只告警并跳过这一条，**不中断整批**。
 *    融合后：脏行只计数并告警（`on_warn`），其余记录照常产出。
 */

/** 投递目录的环境变量名。**凭据位** —— 缺它就是明确失败，不静默用默认目录。 */
export const GATEWAY_LOG_DIR_ENV = 'CF_GW_LOG_DIR';

/** 默认接受的文件扩展名。 */
export const DEFAULT_LOG_EXTENSIONS: readonly string[] = ['.log'];

/** 文件投递适配器的构造参数。 */
export interface FileDropAdapterOptions {
  /** 投递目录。不传则读环境变量 `CF_GW_LOG_DIR`。 */
  dir?: string | undefined;
  /** 文件扩展名白名单，默认 `.log`。 */
  extensions?: readonly string[] | undefined;
  /**
   * 增量读取器。
   *
   * 给了就**只读新增段**（同一文件被追加多次时只处理新增的行）；
   * 不给就整份读（一次性批处理场景）。
   */
  tail?: TailTracker | undefined;
}

/** 读一个文件的结果。 */
export interface FileReadResult {
  /** 文件名（不含目录）。 */
  file: string;
  /** 读出来的失败记录。 */
  records: RawRecord[];
  /** 本次读到的行数。 */
  new_lines: number;
  /** 挂起的半行字节数（还没写完）。 */
  pending_bytes: number;
  /** 文件被轮转 / 替换 ⇒ 从头重读。 */
  reset: boolean;
  /** 解析统计。 */
  stats: ParseStats;
}

/** 读一个日志文件的参数。 */
export interface ReadLogFileOptions {
  /** 增量读取器；给了就只读新增段。 */
  tail?: TailTracker | undefined;
  /** 告警回调（脏行、编码探测失败等）。 */
  on_warn?: ((warning: AdapterWarning) => void) | undefined;
}

/**
 * 汇总一批文件的脏行情况，出一条告警。
 *
 * 坏行只告警、不中断整批 —— 与源产品 warn-and-continue 同一条纪律。
 */
function dirtyWarning(file: string, stats: ParseStats): AdapterWarning | undefined {
  const parts: string[] = [];
  if (stats.skipped_truncated > 0) parts.push(`半行截断 ${stats.skipped_truncated}`);
  if (stats.skipped_missing_field > 0) parts.push(`缺关键字段 ${stats.skipped_missing_field}`);
  if (stats.undecodable_lines > 0) parts.push(`编码解不开 ${stats.undecodable_lines}`);
  if (stats.skipped_empty > 0) parts.push(`空行 ${stats.skipped_empty}`);
  // 堆栈续行并入主记录是**正常形态**，不计入脏行告警（只是计数，不告警）。
  if (parts.length === 0) return undefined;
  // 分类计数（任务 26）：告诉值班工程师「脏的是哪几类」，而不只是「丢了几行」。
  const byKind = summarizeDirty(stats.dirty_counts);
  const detail = byKind ? `；分类：${byKind}` : '';
  return {
    adapter_id: 'gateway-log',
    code: 'DIRTY_LINES',
    file,
    message: `${file}：${parts.join(' · ')}（已跳过并计数，其余记录照常产出）${detail}`,
  };
}

/**
 * 读一个网关日志文件，产出统一原始记录。
 *
 * 这是文件投递形态的**唯一读取路径**：adapter 的一次性批处理与 watcher 的
 * 增量监听都走它 —— 两条路读出来的记录结构必须一模一样。
 *
 * @param path 文件绝对路径
 * @param options 读取选项
 */
export function readLogFile(path: string, options: ReadLogFileOptions = {}): FileReadResult {
  const file = basename(path);
  let bytes: Uint8Array;
  let lineOffset = 0;
  let tailComplete = false;
  let pendingBytes = 0;
  let reset = false;

  if (options.tail) {
    const chunk = options.tail.readSince(path);
    bytes = chunk.bytes;
    lineOffset = chunk.line_offset;
    tailComplete = true;
    pendingBytes = chunk.pending_bytes;
    reset = chunk.reset;
  } else {
    bytes = new Uint8Array(readFileSync(path));
  }

  if (bytes.length === 0) {
    const emptyStats = parseGatewayLog(new Uint8Array(0)).stats;
    return {
      file,
      records: [],
      new_lines: 0,
      pending_bytes: pendingBytes,
      reset,
      stats: emptyStats,
    };
  }

  const parsed = parseGatewayLog(bytes, { tail_complete: tailComplete, line_offset: lineOffset });

  // 整个文件一行都解不开 ⇒ 编码探测失败：这批数据不可信，明确告警。
  if (parsed.stats.decoded_lines === 0) {
    options.on_warn?.({
      adapter_id: 'gateway-log',
      code: ADAPTER_ERROR_CODES.ENCODING_PROBE_FAILED,
      file,
      message: `${file}：整份文件按 UTF-8 与 GB18030 都解不开，编码探测失败，本文件跳过`,
    });
    return { file, records: [], new_lines: parsed.stats.total_lines, pending_bytes: pendingBytes, reset, stats: parsed.stats };
  }

  const warning = dirtyWarning(file, parsed.stats);
  if (warning) options.on_warn?.(warning);
  if (pendingBytes > 0) {
    options.on_warn?.({
      adapter_id: 'gateway-log',
      code: 'PENDING_TAIL',
      file,
      message: `${file}：末尾 ${pendingBytes} 字节还没写完，挂着等写完再处理`,
    });
  }

  const records: RawRecord[] = parsed.records.map((record) => ({
    line_no: record.line_no,
    occurred_at: record.occurred_at,
    level: record.level,
    interface_code: record.interface_code,
    request_serial: record.request_serial,
    error_code: record.error_code,
    fields: record.fields,
    snippet: record.snippet,
    encoding: record.encoding,
    continuation_lines: record.continuation_lines,
    source: 'gateway-log',
    file_label: file,
    dirty_kinds: record.dirty_kinds ?? [],
  }));

  return {
    file,
    records,
    new_lines: parsed.stats.total_lines,
    pending_bytes: pendingBytes,
    reset,
    stats: parsed.stats,
  };
}

/**
 * 文件投递适配器。
 *
 * 用法：
 * ```ts
 * const adapter = new FileDropAdapter({ dir: process.env.CF_GW_LOG_DIR });
 * const probe = await adapter.probe();
 * if (!probe.ok) throw new Error(probe.message);
 * for await (const record of adapter.load()) { … }
 * ```
 */
export class FileDropAdapter implements SourceAdapter {
  readonly id = 'gateway-log';
  readonly label = '网关错误日志投递目录';

  private readonly options: FileDropAdapterOptions;

  constructor(options: FileDropAdapterOptions = {}) {
    this.options = options;
  }

  /**
   * 解析投递目录。
   *
   * 目录来自构造参数或环境变量 `CF_GW_LOG_DIR`。**两者都没有时明确报错** ——
   * 凭据位缺失就明确失败，不静默退回某个默认目录（源产品
   * `services/lexical-service/src/server.ts` L30-38 的 `requiredVars` 纪律）。
   *
   * @throws {SourceAdapterError} `CONFIG_MISSING` / `LOG_DIR_MISSING` / `LOG_DIR_NOT_DIRECTORY`
   */
  resolveDir(): string {
    const raw = this.options.dir ?? process.env[GATEWAY_LOG_DIR_ENV];
    if (!raw || raw.trim() === '') {
      throw new SourceAdapterError(
        ADAPTER_ERROR_CODES.CONFIG_MISSING,
        `未配置网关日志投递目录：请设置环境变量 ${GATEWAY_LOG_DIR_ENV}（或显式传入目录）`,
        { env: GATEWAY_LOG_DIR_ENV },
      );
    }
    const dir = resolve(raw.trim());
    let info;
    try {
      info = statSync(dir);
    } catch {
      throw new SourceAdapterError(
        ADAPTER_ERROR_CODES.LOG_DIR_MISSING,
        `网关日志投递目录不存在: ${dir}`,
        { dir },
      );
    }
    if (!info.isDirectory()) {
      throw new SourceAdapterError(
        ADAPTER_ERROR_CODES.LOG_DIR_NOT_DIRECTORY,
        `网关日志投递路径不是目录: ${dir}`,
        { dir },
      );
    }
    return dir;
  }

  /**
   * 探活：目录在不在、能不能读、里面有没有可处理的日志文件。
   *
   * **源不可用必须显式报错**，不静默当空结果 ——
   * 「查不成」和「查不到」是两回事（spec.md §5.2 R17 / R21）。
   */
  async probe(): Promise<AdapterProbe> {
    let dir: string;
    try {
      dir = this.resolveDir();
    } catch (error) {
      const adapterError = error as SourceAdapterError;
      return {
        ok: false,
        adapter_id: this.id,
        error_code: adapterError.code ?? ADAPTER_ERROR_CODES.CONFIG_MISSING,
        message: adapterError.message,
        details: adapterError.details,
      };
    }

    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        adapter_id: this.id,
        error_code: ADAPTER_ERROR_CODES.LOG_DIR_NOT_READABLE,
        message: `网关日志投递目录读不了: ${dir}（${message}）`,
        details: { dir },
      };
    }

    const files = this.listFiles(names);
    return {
      ok: true,
      adapter_id: this.id,
      message: `投递目录可用：${dir}，待处理日志文件 ${files.length} 个`,
      details: { dir, files: files.length },
    };
  }

  /** 按扩展名挑出可处理的日志文件。 */
  private listFiles(names: readonly string[]): string[] {
    const extensions = this.options.extensions ?? DEFAULT_LOG_EXTENSIONS;
    return names
      .filter((name) => extensions.some((ext) => name.toLowerCase().endsWith(ext)))
      .sort();
  }

  /**
   * 读取投递目录里的失败记录。
   *
   * - 目录不存在 ⇒ **抛错**（`LOG_DIR_MISSING`），不静默返回空；
   * - 脏行 ⇒ 只计数并走 `on_warn`，**不中断整批**；
   * - 给了 `tail` ⇒ 只读新增段（同一文件多次追加只处理新增部分）。
   */
  async *load(options: LoadOptions = {}): AsyncIterable<RawRecord> {
    const dir = this.resolveDir();
    const names = readdirSync(dir);
    const all = this.listFiles(names);
    const wanted = options.files ? all.filter((name) => options.files?.includes(name)) : all;

    for (const name of wanted) {
      const result = readLogFile(join(dir, name), {
        tail: this.options.tail,
        on_warn: options.on_warn,
      });
      for (const record of result.records) {
        yield record;
      }
    }
  }
}
