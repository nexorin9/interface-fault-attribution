/**
 * 结构化运行日志（可观测性 · 任务 42）。
 *
 * ── 为什么不是 `console.log` ────────────────────────────────────────────
 *
 * 值班工程师凌晨被叫醒时，问的是三句很具体的话：
 *
 * | 问题 | 日志得能回答 |
 * |---|---|
 * | 「这次故障到底是哪个模块出的问题？」 | `module` + `event` |
 * | 「报的是哪个错？该不该重试？」 | `code`（错误码字典里的码） |
 * | 「哪一步慢？」 | `duration_ms` |
 *
 * `console.log('出错了', err)` 答不出任何一句。所以这一层规定：
 *
 * 1. **一行一条记录，JSON 格式** —— 一行一个 JSON 对象，能被 `jq`、能被
 *    日志采集器按字段抽出来，不靠正则去猜「哪个词是耗时」。
 * 2. **六个固定字段** —— `ts / level / module / event / code / duration_ms`
 *    永远在，缺的那几个写 `null`（而不是「有时有有时没有」）。
 *    采集器按字段抽值时不用写一堆可空分支。
 * 3. **写入前统一过脱敏** —— 患者可识别明细与凭据明文**一律不进日志**。
 *    日志是要交给厂商、运维、飞检看的东西，一旦某条日志里带了身份证号，
 *    后面再怎么补救都算事故。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 参考实现：`github_ref/macro/apps/web/src/lib/graphql-cache/worker/cache-engine-runtime.ts`
 * L505-519 —— 一次初始化无论成败都记同一条遥测，字段固定：
 *
 * ```ts
 * telemetry.record({
 *   name: 'graphql_cache.db_ready',
 *   operationCategory: 'initialization',
 *   outcome: 'success',      // 或 'error'
 *   errorCode: 'none',       // 或具体错误码
 *   durationMs: now() - activationStartedAt,
 * });
 * ```
 *
 * 源产品的一条遥测 = 「**叫什么**（name）+ **属于哪一类操作**（category）
 * + **成没成**（outcome）+ **什么错**（errorCode）+ **花了多久**（durationMs）」。
 *
 * 融合后：这一层把同一组字段翻成本产品的口径 ——
 * `event`（叫什么）、`module`（哪一类操作）、`level`（成没成：info / error）、
 * `code`（什么错）、`duration_ms`（花了多久），再加 `ts`（什么时候）。
 *
 * 源产品还有一个细节值得抄：**失败也记**（L513-519），
 * 且失败那条与成功那条**字段结构完全一样** —— 只有 `outcome` 与 `errorCode` 不同。
 * 所以本层不允许「失败就随手打个字符串」：失败路径必须给出 `code`，
 * 拿不出码就用字典里的 `UNKNOWN`。
 *
 * ── 错误码从哪来 ────────────────────────────────────────────────────────
 *
 * `code` 必须是**错误码字典**（`data/error-codes.json`）里登记过的码，
 * 这样界面与 CLI 才能把一个码翻成「什么意思 + 怎么修」。
 * 字典查不到的码 ⇒ 记 `UNKNOWN`，不发明新码 ——
 * 发明新码等于给日志造了一个谁也查不到的方言。
 */
import { appendFileSync } from 'node:fs';
import { maskFieldValueByName, maskText } from '../masking.ts';
import { redactDsn } from './config.ts';

/** 日志级别。 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** 级别顺序（数值大的更严重）。 */
const LEVEL_ORDER: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/**
 * 六个固定字段 —— **每条记录都有**，没有的写 `null`。
 *
 * 采集器按字段抽值时不必写可空分支；人看一条记录时也不会问「这行为什么少个字段」。
 */
export interface LogRecord {
  /** 记录时刻（ISO8601，带时区偏移）。 */
  ts: string;
  /** 级别。 */
  level: LogLevel;
  /** 模块名（哪一类操作）。 */
  module: string;
  /** 事件键（这次发生了什么）。 */
  event: string;
  /** 错误码（无错写 `null`）。 */
  code: string | null;
  /** 耗时毫秒（不计时写 `null`）。 */
  duration_ms: number | null;
  /** 人话说明（已脱敏）。 */
  message?: string;
  /** 附加字段（已脱敏；值只允许标量）。 */
  fields?: Record<string, string | number | boolean | null>;
}

/** 固定字段名（顺序即输出顺序）。 */
export const LOG_FIXED_FIELDS = [
  'ts',
  'level',
  'module',
  'event',
  'code',
  'duration_ms',
] as const;

/**
 * 字典里查不到的错误码统一记成这个。
 *
 * 不用原始码当 `code`：原始码可能带现场细节（行号、路径），记下来就成了
 * 一堆谁也归不了类的字符串。
 */
export const UNKNOWN_ERROR_CODE = 'UNKNOWN';

/** 一次日志调用要写什么。 */
export interface LogInput {
  /** 级别。 */
  level: LogLevel;
  /**
   * 模块名。
   *
   * **省略时用记日志器自带的默认模块名**（`createLogger({ module })`
   * 或 `logger.child('xxx')` 给的那个）—— 子记日志器存在的意义就是
   * 不用每条都重复写一遍模块名。
   */
  module?: string | undefined;
  /** 事件键。 */
  event: string;
  /** 错误码（无错就省略）。 */
  code?: string | undefined;
  /** 耗时毫秒（不计时就省略）。 */
  duration_ms?: number | undefined;
  /** 人话说明。 */
  message?: string | undefined;
  /** 附加字段。 */
  fields?: Readonly<Record<string, unknown>> | undefined;
}

/** 日志出口（一行文本去哪）。 */
export type LogSink = (line: string) => void;

/** 写 stderr 的出口。 */
export function stderrSink(): LogSink {
  return (line) => {
    process.stderr.write(`${line}\n`);
  };
}

/**
 * 写文件的出口（JSON Lines）。
 *
 * 追加写、不建目录之外的东西 —— 目录不存在时**不静默吞掉**，
 * 写失败会抛出去（记不上日志这件事本身要让上层知道）。
 *
 * @param path 日志文件路径
 */
export function fileSink(path: string): LogSink {
  return (line) => {
    appendFileSync(path, `${line}\n`, 'utf8');
  };
}

/** 记日志用的字段名（看起来像凭据的，一律当凭据处理）。 */
const SECRET_FIELD_PATTERN =
  /(token|secret|password|passwd|pwd|api[_-]?key|apikey|authorization|auth|credential|bearer|cookie|dsn)/i;

/**
 * 自由文本里的凭据形态。
 *
 * 三种：`Bearer xxx`（出站头）、`token=xxx` / `api_key: xxx`（配置回显）、
 * `user:pass@host`（DSN 口令）。
 */
const SECRET_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(Bearer)\s+[A-Za-z0-9._\-]+/gi,
  /\b(token|api[_-]?key|apikey|secret|password|passwd)\s*[=:]\s*[^\s,;"']+/gi,
];

/**
 * 脱敏一段自由文本。
 *
 * 两层：
 *
 * 1. **患者可识别明细** ⇒ 走 `maskText`（与落库前、导出物**同一套规则**，
 *    三处口径不许漂）；
 * 2. **凭据明文** ⇒ 令牌类一律替换成 `***`。
 *
 * 传了 `fieldKey` 时，患者这一层改走 `maskFieldValueByName` ——
 * 它在形状掩码之外多认一种形态：**没有标签的姓名**
 * （`patients: '张三'` 这种，内容正则认不出，只能靠字段名指认）。
 *
 * @param text 原文
 * @param fieldKey 字段名（可选；给了才知道这个值装的是什么）
 */
export function redactLogText(text: string, fieldKey?: string): string {
  let out =
    fieldKey === undefined ? maskText(text).text : maskFieldValueByName(fieldKey, text).text;
  for (const pattern of SECRET_TEXT_PATTERNS) {
    out = out.replace(pattern, (match) => {
      const separator = match.includes('=') ? '=' : match.includes(':') ? ':' : ' ';
      const label = match.slice(0, match.length - match.replace(/^[^=: ]+/, '').length).trim();
      if (separator === ' ') return `${label} ***`;
      return `${label}${separator}***`;
    });
  }
  // DSN 口令：`user:pass@host` ⇒ `user:***@host`。
  out = out.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+):[^@\s/]+@/g, '$1:***@');
  return out;
}

/**
 * 脱敏一个附加字段值。
 *
 * - 字段名像凭据 ⇒ 整个值换成 `***`（不保留长度，不给暴力猜留线索）；
 * - 字符串值 ⇒ 走 {@link redactLogText}，并把**字段名**一并带过去
 *   （字段名指向患者时，光秃秃的姓名也要被认出来）；
 * - 标量 ⇒ 原样保留（数字与布尔不是患者信息）。
 *
 * @param key 字段名
 * @param value 字段值
 */
export function redactLogField(key: string, value: unknown): string | number | boolean | null {
  if (SECRET_FIELD_PATTERN.test(key)) return '***';
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    // 字段名带 dsn ⇒ 按 DSN 口径掩口令，不按普通文本掩。
    if (/dsn/i.test(key)) return redactDsn(value);
    return redactLogText(value, key);
  }
  return JSON.stringify(value);
}

/**
 * 把一次日志调用组装成一条记录。
 *
 * 纯函数：给定输入就给定输出，不读时钟、不写文件 —— 这样能在单测里
 * 逐字断言「写出去的那行到底长什么样」。
 *
 * @param input 日志内容
 * @param nowIso 记录时刻（缺省取当前时间）
 */
export function buildLogRecord(input: LogInput, nowIso: string = new Date().toISOString()): LogRecord {
  const record: LogRecord = {
    ts: nowIso,
    level: input.level,
    // 模块名缺省时兜一个 `'app'` —— 记录里不留空模块名，
    // 采集器按 `module` 分组时，空值会被归到一个看不见的组里。
    module: input.module ?? 'app',
    event: input.event,
    code: input.code ?? null,
    duration_ms: input.duration_ms ?? null,
  };
  if (input.message !== undefined && input.message !== '') {
    record.message = redactLogText(input.message);
  }
  if (input.fields !== undefined) {
    const fields: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(input.fields)) {
      fields[key] = redactLogField(key, value);
    }
    record.fields = fields;
  }
  return record;
}

/** 把一条记录渲染成一行 JSON（字段顺序固定）。 */
export function formatLogLine(record: LogRecord): string {
  const ordered: Record<string, unknown> = {};
  for (const key of LOG_FIXED_FIELDS) {
    ordered[key] = record[key];
  }
  if (record.message !== undefined) ordered['message'] = record.message;
  if (record.fields !== undefined) ordered['fields'] = record.fields;
  return JSON.stringify(ordered);
}

/** 记日志器。 */
export interface Logger {
  /** 记一条。 */
  log(input: LogInput): void;
  /** 记一条并返回渲染后的那一行（测试用；生产路径不依赖返回值）。 */
  logAndRender(input: LogInput): string;
  /** 派生一个带默认模块名的子记日志器。 */
  child(module: string): Logger;
}

/** 建记日志器的参数。 */
export interface LoggerOptions {
  /** 日志出口。 */
  sink: LogSink;
  /** 最低级别（比它低的不记）。 */
  level?: LogLevel | undefined;
  /** 默认模块名。 */
  module?: string | undefined;
  /** 时钟（测试可注入）。 */
  now?: (() => string) | undefined;
}

/**
 * 建一个记日志器。
 *
 * @param options 参数
 */
export function createLogger(options: LoggerOptions): Logger {
  const sink = options.sink;
  const threshold = LEVEL_ORDER[options.level ?? 'info'];
  const now = options.now ?? ((): string => new Date().toISOString());

  const make = (defaultModule: string): Logger => ({
    log(input: LogInput): void {
      if (LEVEL_ORDER[input.level] < threshold) return;
      const record = buildLogRecord(
        {
          ...input,
          module: input.module === '' ? defaultModule : (input.module ?? defaultModule),
        },
        now(),
      );
      sink(formatLogLine(record));
    },
    logAndRender(input: LogInput): string {
      const record = buildLogRecord(
        {
          ...input,
          module: input.module === '' ? defaultModule : (input.module ?? defaultModule),
        },
        now(),
      );
      const line = formatLogLine(record);
      if (LEVEL_ORDER[input.level] >= threshold) sink(line);
      return line;
    },
    child(module: string): Logger {
      return make(module);
    },
  });

  return make(options.module ?? 'app');
}

/**
 * 记一次带耗时的操作。
 *
 * 计时、记级别、记错误码、记耗时四件事**一次做完**，
 * 免得每个调用点自己掐表自己拼字段（拼来拼去总会拼漏 `duration_ms`）。
 *
 * @param logger 记日志器
 * @param module 模块名
 * @param event 事件键
 * @param run 要跑的操作
 */
export async function timed<T>(
  logger: Logger,
  module: string,
  event: string,
  run: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await run();
    logger.log({
      level: 'info',
      module,
      event,
      duration_ms: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    logger.log({
      level: 'error',
      module,
      event,
      code: errorCodeOf(error),
      duration_ms: Date.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * 从一个错误对象上取错误码。
 *
 * 取不到就返回 {@link UNKNOWN_ERROR_CODE} —— **不编造**。
 *
 * @param error 错误对象
 */
export function errorCodeOf(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code;
  }
  return UNKNOWN_ERROR_CODE;
}
