import type { EvidenceSource, LineEncoding } from '../core/types.ts';
import type { DirtyRowKind } from './file-drop/dirty.ts';

/**
 * 三种取数形态（**文件投递** / **只读 SQL 视图** / **正式 HTTP 接口**）的**统一契约**。
 *
 * 这一层是 spec.md §2.2「三种 adapter 必须产出逐字段相等的同一结构」的落点：
 * 每个 adapter 只管把「自己那种形态的原始数据」读成 {@link RawRecord}，
 * 之后的归一、指纹、归属、判定一律走同一条主干 —— 三条路进来的数据，
 * 到判定内核时长得一模一样。
 *
 * ── 与参考实现的语义对应（任务 25 要求留痕）─────────────────────────────
 *
 * 1. **触发 → 一条工作**（`github_ref/macro/services/coding-agent-worker/index.ts`
 *    L8 的 `TRIGGER` 正则 + L35 `macro.events.on('message.posted')`）：
 *    源产品收到一条**能匹配触发词**的消息 ⇒ 起**一条**工作；
 *    匹配不上的直接 `return`，不当成工作。
 *    融合后：投递目录里出现新文件或追加写入 ⇒ 排**一条**工作（一次增量读取）；
 *    不是「一行日志排一条工作」，也不是「每来一个事件排一条」。
 *
 * 2. **坏消息 warn-and-continue**（`github_ref/macro/services/agent_harness_service/src/runtime_commands.rs`
 *    L57-69：`tracing::warn!(error = ?error, "dropping malformed runtime command broadcast")`
 *    后 `continue`）：
 *    源产品遇到**解不开的载荷**只告警并跳过这一条，**不中断整批**。
 *    融合后：脏行（半行截断 / 编码解不开 / 缺关键字段）只计数并告警，
 *    其余记录照常产出 —— 一行坏日志不能把整批失败记录判死。
 */

/** 源侧原始记录的公共字段。三种 adapter 的原始数据经各自的读取层后都长这样。 */
export interface RecordFields {
  /** 原始文件内的行号（1 起）。证据定位串用它。 */
  line_no: number;
  /** 事件发生时间，ISO8601 带 +08:00 院内本地时区偏移。 */
  occurred_at: string;
  /** 日志级别。 */
  level: string;
  /** 接口编码。 */
  interface_code: string;
  /** 请求流水号。 */
  request_serial: string;
  /** 原始错误码（未在字典中时原样保留）。 */
  error_code: string;
  /** 解析出的全部 key=value 字段。 */
  fields: Record<string, string>;
  /** 本行 + 续行的完整片段，作为证据行内容。 */
  snippet: string;
  /** 本行的原始编码。 */
  encoding: LineEncoding;
  /** 并入本条的堆栈续行条数。 */
  continuation_lines: number;
}

/**
 * adapter 产出的**统一原始记录**。
 *
 * 相比 {@link RecordFields} 多了两个「这条记录从哪儿来」的字段：
 * 证据来源标签与定位串的文件名部分。三种 adapter 都必须填这两个字段 ——
 * 归属索引引擎的证据边、影响面清单的定位串、导出物的脱敏都靠它们。
 */
export interface RawRecord extends RecordFields {
  /** 证据来源。 */
  source: EvidenceSource;
  /** 定位串的文件名部分（不含目录）。 */
  file_label: string;
  /**
   * 本行命中的脏形态（任务 26）。
   *
   * 取数层把「这行哪里脏」记在这里，界面与统计直接用；
   * 归一层的脏行护栏据此判断「这一行能不能挂到业务单据上」。
   */
  dirty_kinds?: DirtyRowKind[] | undefined;
}

/** 探活结果。源在不在、能不能用、不能用的原因是什么。 */
export interface AdapterProbe {
  /** 探活是否通过。 */
  ok: boolean;
  /** 适配器标识。 */
  adapter_id: string;
  /** 失败时的错误码（见 {@link ADAPTER_ERROR_CODES}）。 */
  error_code?: string | undefined;
  /** 失败时的中文说明（值班工程师直接看这句）。 */
  message?: string | undefined;
  /** 补充信息（如文件数、目录路径）。 */
  details?: Record<string, string | number | boolean> | undefined;
}

/** 一条告警。坏行只告警、不中断整批 —— warn-and-continue 的载体。 */
export interface AdapterWarning {
  /** 适配器标识。 */
  adapter_id: string;
  /** 告警类别码。 */
  code: string;
  /** 中文说明。 */
  message: string;
  /** 相关文件（文件名，不含目录）。 */
  file?: string | undefined;
  /** 相关行号。 */
  line_no?: number | undefined;
}

/** 只读视图适配器的查询条件（`LoadOptions.view_query`）。 */
export interface ViewQuery {
  /** 接口编码过滤。 */
  interface_code?: string | undefined;
  /** 时间窗起（ISO8601，含）。 */
  window_start?: string | undefined;
  /** 时间窗止（ISO8601，含）。 */
  window_end?: string | undefined;
  /** 取回条数上限。 */
  limit?: number | undefined;
}

/** 加载参数。 */
export interface LoadOptions {
  /** 只加载这些文件（文件名，不含目录）。不传 = 目录内全部 `.log`。 */
  files?: readonly string[] | undefined;
  /** 行号偏移：增量读取时保持行号与原文件连续。 */
  line_offset?: number | undefined;
  /** 末行是否完整。增量读取时为 `true`（半行已被挂起，等写完再处理）。 */
  tail_complete?: boolean | undefined;
  /** 告警回调。坏行只走这里，不抛异常、不中断整批。 */
  on_warn?: ((warning: AdapterWarning) => void) | undefined;
  /**
   * 只读视图的查询条件（取数形态② 用；文件投递形态忽略）。
   *
   * 不给 ⇒ 按默认窗口取最近 N 行。
   */
  view_query?: ViewQuery | undefined;
}

/**
 * 取数适配器。
 *
 * 三个方法各管一件事：
 * - `id` / `label`：形态标识，界面上「这个源是什么」用；
 * - `probe()`：探活。**源不可用必须显式报错**，不静默当空结果 ——
 *   「查不成」和「查不到」是两回事（spec.md §5.2 R17 / R21）。
 * - `load()`：读数据。坏行 warn-and-continue，一行坏的不拖垮整批。
 */
export interface SourceAdapter {
  /** 适配器标识（机器可读）。 */
  readonly id: string;
  /** 适配器中文名（界面用）。 */
  readonly label: string;
  /** 探活。 */
  probe(): Promise<AdapterProbe>;
  /** 加载记录。 */
  load(options?: LoadOptions): AsyncIterable<RawRecord>;
}

/** 适配器错误码。 */
export const ADAPTER_ERROR_CODES = {
  /** 配置缺失：环境变量没配（如 `CF_GW_LOG_DIR`）。 */
  CONFIG_MISSING: 'CONFIG_MISSING',
  /** 投递目录不存在。 */
  LOG_DIR_MISSING: 'LOG_DIR_MISSING',
  /** 投递目录不是目录。 */
  LOG_DIR_NOT_DIRECTORY: 'LOG_DIR_NOT_DIRECTORY',
  /** 投递目录读不了（权限）。 */
  LOG_DIR_NOT_READABLE: 'LOG_DIR_NOT_READABLE',
  /** 目标文件不存在。 */
  LOG_FILE_MISSING: 'LOG_FILE_MISSING',
  /** 整个文件一行都解不开（编码探测失败）。 */
  ENCODING_PROBE_FAILED: 'ENCODING_PROBE_FAILED',
  /** 读取过程出错。 */
  LOAD_FAILED: 'LOAD_FAILED',
} as const;

export type AdapterErrorCode = (typeof ADAPTER_ERROR_CODES)[keyof typeof ADAPTER_ERROR_CODES];

/**
 * 适配器错误。
 *
 * **只在「源不可用」时抛出**；脏行不抛异常，走 `on_warn`。
 * 区分这两者很重要：源不可用是「这台机器现在拿不到数据」，
 * 脏行是「数据里有几行坏了」—— 前者要中止并告警，后者只计数。
 */
export class SourceAdapterError extends Error {
  readonly code: AdapterErrorCode;
  readonly details: Record<string, string | number | boolean>;

  constructor(
    code: AdapterErrorCode,
    message: string,
    details: Record<string, string | number | boolean> = {},
  ) {
    super(message);
    this.name = 'SourceAdapterError';
    this.code = code;
    this.details = details;
  }
}
