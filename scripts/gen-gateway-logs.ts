#!/usr/bin/env node
/**
 * 合成网关失败日志语料生成器。
 *
 * 为什么要有这个脚本：
 *   真实院内 ESB 网关的失败日志拿不到（涉密、且没有公开数据集），
 *   但「脏数据形态」必须有人造出来 —— 否则解析层的鲁棒性只能靠几条手写夹具自证。
 *   本脚本按**固定种子**生成一整批真实形态的投递文件：
 *   GBK / GB18030 / UTF-8 混编、多行堆栈续行、半行截断、空行、
 *   同一请求流水号多次出现、孤儿事件、歧义样本、未知接口编码、字典外错误码。
 *
 * 三条纪律：
 *   1. **可重跑**：同一种子 ⇒ 逐字节一致 ⇒ 两次运行的 sha256 必须相同；
 *   2. **物理隔离**：只写 `tests/stress/`，绝不写 `tests/gold/`（金标准是人工标注的，
 *      生成器造出来的样例不得参与通过判定）；
 *   3. **不装懂**：生成完用产品自己的解析器与归属路由跑一遍，
 *      把「多少行 / 多少条失败记录 / 多少个事件」写进 manifest，
 *      数字是实测的，不是设计意图。
 *
 * 用法：
 *   node scripts/gen-gateway-logs.ts                 # 生成到 tests/stress/gateway/
 *   node scripts/gen-gateway-logs.ts --check         # 只比对，不写盘（可重跑性自检）
 *   node scripts/gen-gateway-logs.ts --files 24 --events 150
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';
import { parseGatewayLog } from '../src/adapters/file-drop/parse.ts';
import { routeRecords } from '../src/core/attribution/router.ts';
import { sha256, sha256Tree } from './lib/digest.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

/**
 * 固定随机种子。
 *
 * 改这个数等于换一整套语料；改了必须同步更新 `tests/stress/MANIFEST.json`
 * 与本文件顶部的说明，让语料变化可追溯。
 */
export const SEED = 20261210;

/** 单行编码标签。 */
type LineEncoding = 'utf-8' | 'gbk' | 'gb18030';

/** 一行日志（带编码标记，编码在写盘时才落定）。 */
interface LogLine {
  encoding: LineEncoding;
  text: string;
}

/** 语料规模默认值。 */
export interface CorpusOptions {
  /** 生成多少个投递文件。 */
  files?: number;
  /** 每个文件大约多少个失败事件（实际按分布浮动）。 */
  events_per_file?: number;
  /** 随机种子。 */
  seed?: number;
}

/** 生成结果的统计。 */
export interface CorpusStats {
  /** 语料总行数（含空行、INFO 行、续行）。 */
  lines: number;
  /** 用产品自己的解析器数出来的失败记录条数。 */
  failure_records: number;
  /** 用产品自己的归属路由数出来的事件数（重试已合并）。 */
  events: number;
  /** 其中已定位 / 孤儿 / 歧义的分布。 */
  settled: number;
  orphan: number;
  ambiguous: number;
  /** 解析统计里几个关键计数。 */
  blank_lines: number;
  info_lines: number;
  continuation_lines: number;
  truncated_lines: number;
  missing_field_lines: number;
  gbk_lines: number;
  gb18030_lines: number;
  utf8_lines: number;
}

/** 生成结果。 */
export interface GeneratedCorpus {
  /** 相对文件名 → 字节。 */
  files: Map<string, Buffer>;
  /** 实测统计。 */
  stats: CorpusStats;
  /** 本次使用的种子。 */
  seed: number;
}

/**
 * mulberry32 伪随机数发生器。
 *
 * 为什么不用 `Math.random()`：那不可重跑，两次运行产出不同，sha256 校验就失去意义。
 * 为什么不用固定种子的第三方库：一个小函数够了，不必为它引依赖。
 *
 * @param seed 种子
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** 接口编码目录（院内网关侧的真实接口命名风格）。 */
const INTERFACES = [
  { code: 'IF_SETTLE_UPLOAD', name: '结算清单上传', key: 'settlement' },
  { code: 'IF_LIS_RESULT_CALLBACK', name: '检验结果回传', key: 'lis_order' },
  { code: 'IF_HIS_SYNTAX', name: '电子病历提交', key: null },
  { code: 'IF_MIS_PRINT', name: '自助机打印', key: 'print' },
  { code: 'IF_PHARMACY_DISPENSE', name: '药房发药回执', key: 'dispense' },
  { code: 'IF_BATCH_SETTLE', name: '夜间批量结算', key: 'settlement' },
  { code: 'IF_INSURANCE_UPLOAD', name: '医保结算上传', key: 'settlement' },
  { code: 'IF_EXAM_ORDER_PUSH', name: '检查申请单下发', key: 'exam_order' },
  { code: 'IF_CONSUME_APPLY', name: '耗材领用单回传', key: 'consume' },
  { code: 'IF_PATIENT_BILL_SYNC', name: '患者费用同步', key: 'settlement' },
] as const;

/** 字典内错误码。 */
const KNOWN_CODES = [
  { code: 'ORA-12541', msg: '目标库连接被拒绝' },
  { code: 'ORA-00942', msg: '目标表或视图不存在' },
  { code: 'ORA-01017', msg: '游标已失效' },
  { code: 'HTTP-502', msg: '上游服务返回网关错误' },
  { code: 'HTTP-500', msg: '上游服务内部错误' },
  { code: 'HTTP-404', msg: '上游服务找不到资源' },
  { code: 'TIMEOUT', msg: '请求超时' },
  { code: 'ETIMEDOUT', msg: '连接超时' },
  { code: 'CONNREFUSED', msg: '对端拒绝连接' },
  { code: 'ECONNRESET', msg: '连接被重置' },
  { code: 'UNAUTHORIZED', msg: '接口凭据校验未通过' },
  { code: 'FORBIDDEN', msg: '无调用权限' },
  { code: 'PRINT_DEVICE_OFFLINE', msg: '票据打印机未连接' },
  { code: 'PRINTER_NOT_READY', msg: '打印机缺纸或未就绪' },
] as const;

/** 字典外错误码（厂商自定义，零样本归类任务的输入）。 */
const UNKNOWN_CODES = [
  { code: 'E-GW-9182', msg: '厂商扩展错误码，未收录进错误码字典' },
  { code: 'VND-X-4417', msg: '第三方回执解析异常' },
  { code: 'ESB-ERR-77', msg: '报文组装阶段异常' },
] as const;

/** 简体中文消息（UTF-8 行）。 */
const MSG_ZH = [
  '上传失败：目标库连接被拒绝',
  '回传失败：上游服务返回网关错误',
  '请求超时，等待重试',
  '报文组装失败：必填字段缺失',
  '写入失败：目标表不存在',
  '回执解析异常：响应体不是预期格式',
  '凭据校验未通过，请核对接口授权',
] as const;

/** 繁体中文消息（GBK 行用；所选字均在 GB2312 扩展区可编码）。 */
const MSG_TW = [
  '自助機打印失敗：票據打印機未連接',
  '結算清單上傳失敗：目標庫連線被拒',
  '檢驗結果回傳失敗：上游服務閘道錯誤',
  '處方回執上傳失敗：報文格式不符',
  '藥房發藥回執推送失敗：連線逾時',
] as const;

/** 堆栈续行模板。 */
const STACK_LINES = [
  '    at com.his.esb.adapter.SettleUpload.invoke(SettleUpload.java:142)',
  '    at com.his.esb.adapter.LisCallback.post(LisCallback.java:96)',
  '    at com.his.esb.adapter.PrintDispatch.send(PrintDispatch.java:57)',
  '    at com.his.esb.core.Gateway.dispatch(Gateway.java:88)',
  '    at com.his.esb.core.client.HttpClient.execute(HttpClient.java:205)',
  'Caused by: java.sql.SQLException: ORA-12541: TNS:no listener currently available',
  'Caused by: java.io.IOException: Broken pipe',
  '    ... 3 more',
] as const;

/** 业务单号前缀（与 `src/core/attribution/key-extract.ts` 的模式表一致）。 */
const KEY_PREFIX: Record<string, string> = {
  settlement: 'JS',
  lis_order: 'JY',
  exam_order: 'JC',
  dispense: 'FY',
  print: 'DY',
  consume: 'HC',
};

/**
 * 把毫秒偏移格式化成网关日志用的墙上时间。
 *
 * 基准取 `Date.UTC(2026, 11, 1, 22, 0, 0)`，再用 UTC 取值格式化 ——
 * 这样无论生成脚本在哪台机器、哪个时区跑，产出的时间串都一样（可重跑的前提）。
 *
 * @param offsetMs 相对基准的毫秒偏移
 */
function formatTimestamp(offsetMs: number): string {
  const date = new Date(Date.UTC(2026, 11, 1, 22, 0, 0) + offsetMs);
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${pad(date.getUTCMilliseconds(), 3)}`
  );
}

/**
 * 生成一个业务单号。
 *
 * @param kind 单据种类
 * @param serialNumber 单号自增序号
 */
function makeBusinessKey(kind: string, serialNumber: number): string {
  const prefix = KEY_PREFIX[kind] ?? 'JS';
  return `${prefix}${String(20261200000000 + serialNumber)}`;
}

/**
 * GBK 安全编码。
 *
 * iconv-lite 遇到 GBK 不可编码的字符会静默替换成 `?`，那会让语料里的中文变成问号，
 * 看起来像脏数据，实际是把「编码正确性」和「内容正确性」两件事搅在一起。
 * 这里做一次往返校验，不可编码就退回纯 ASCII 消息。
 *
 * @param text 原文
 */
function encodeGbk(text: string): Buffer {
  const encoded = iconv.encode(text, 'gbk');
  return iconv.decode(encoded, 'gbk') === text ? encoded : Buffer.from(text.replace(/[^\x20-\x7E]/g, '?'), 'utf8');
}

/** 语料里刻意混入的 GB18030 专属字符（GBK 编不了，GB18030 用 4 字节编码）。 */
const GB18030_ONLY_CHAR = '\u{20000}';

/**
 * 一份语料文件的构造器。
 */
class FileBuilder {
  /** 累积的行。 */
  readonly lines: LogLine[] = [];

  /**
   * 追加一行。
   *
   * @param encoding 行编码
   * @param text 行内容
   */
  add(encoding: LineEncoding, text: string): void {
    this.lines.push({ encoding, text });
  }

  /**
   * 追加若干空行。
   *
   * @param count 空行条数
   */
  addBlanks(count: number): void {
    for (let i = 0; i < count; i += 1) this.lines.push({ encoding: 'utf-8', text: '' });
  }
}

/**
 * 把文件构造器落成字节。
 *
 * @param builder 构造器
 * @param truncateLast 末行是否做半行截断（且不补行尾换行）
 */
function renderFile(builder: FileBuilder, truncateLast: boolean): Buffer {
  const chunks: Buffer[] = [];
  const lines = builder.lines;
  const lastIndex = lines.length - 1;

  lines.forEach((line, index) => {
    const isLast = index === lastIndex;
    let text = line.text;
    if (isLast && truncateLast) {
      // 半行截断：进程被杀时日志只写到一半。
      // 截断点刻意落在 `code=` 之前 —— 这样这一行**缺关键字段**，
      // 解析层才会走「半行截断」分支（而不是被当成一条字段残缺但仍可解析的记录）。
      const cut = text.indexOf(' code=');
      text = cut > 0 ? text.slice(0, cut) : text.slice(0, Math.max(1, Math.floor(text.length / 2)));
    }
    let body: Buffer;
    if (line.encoding === 'utf-8') body = Buffer.from(text, 'utf8');
    else if (line.encoding === 'gbk') body = encodeGbk(text);
    else body = iconv.encode(text, 'gb18030');
    chunks.push(body);
    if (!isLast || !truncateLast) chunks.push(Buffer.from('\n', 'utf8'));
  });

  return Buffer.concat(chunks);
}

/**
 * 生成一整批合成语料。
 *
 * @param options 规模与种子
 */
export function generateCorpus(options: CorpusOptions = {}): GeneratedCorpus {
  const fileCount = options.files ?? 20;
  const eventsPerFile = options.events_per_file ?? 130;
  const seed = options.seed ?? SEED;
  const random = mulberry32(seed);

  const files = new Map<string, Buffer>();
  let serialCounter = 1000;
  let keyCounter = 2000;

  for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
    // 每个文件一个独立的种子流：改一个文件的规模不会牵动其它文件的产出
    const localRandom = mulberry32((seed + fileIndex * 7919) >>> 0);
    const builder = new FileBuilder();
    const gateway = `esb-gw-${String((fileIndex % 4) + 1).padStart(2, '0')}`;
    // 编码分布：三种文件形态轮转（混编 / 纯 UTF-8 / 含 GB18030）
    const fileMode = fileIndex % 3;
    const dateOffsetDays = fileIndex;

    let clockMs = dateOffsetDays * 86_400_000;

    const pickEncoding = (): LineEncoding => {
      if (fileMode === 1) return 'utf-8';
      if (fileMode === 2) return localRandom() < 0.12 ? 'gb18030' : localRandom() < 0.4 ? 'gbk' : 'utf-8';
      return localRandom() < 0.22 ? 'gbk' : 'utf-8';
    };

    const pickMessage = (encoding: LineEncoding): string => {
      if (encoding === 'utf-8') return MSG_ZH[Math.floor(localRandom() * MSG_ZH.length)] as string;
      return MSG_TW[Math.floor(localRandom() * MSG_TW.length)] as string;
    };

    for (let eventIndex = 0; eventIndex < eventsPerFile; eventIndex += 1) {
      clockMs += 1_000 + Math.floor(localRandom() * 9_000);
      const timestamp = formatTimestamp(clockMs);
      const iface = INTERFACES[Math.floor(localRandom() * INTERFACES.length)] as (typeof INTERFACES)[number];
      const useUnknownCode = localRandom() < 0.08;
      const codeInfo = useUnknownCode
        ? (UNKNOWN_CODES[Math.floor(localRandom() * UNKNOWN_CODES.length)] as (typeof UNKNOWN_CODES)[number])
        : (KNOWN_CODES[Math.floor(localRandom() * KNOWN_CODES.length)] as (typeof KNOWN_CODES)[number]);

      serialCounter += 1;
      const serial = `REQ${String(20261200 + dateOffsetDays).slice(0, 8)}${String(serialCounter).padStart(6, '0')}`;
      const encoding = pickEncoding();
      const message = pickMessage(encoding);

      // 形态分布：正常 / 孤儿 / 歧义 / 未知接口 / 缺字段 / 跨桶同流水号
      const roll = localRandom();

      // 少量 INFO 行：解析层必须跳过它们
      if (roll < 0.14) {
        builder.add(
          'utf-8',
          `${timestamp} [INFO ] gw=${gateway} iface=${iface.code} serial=${serial} msg="开始处理${iface.name}"`,
        );
        builder.addBlanks(localRandom() < 0.5 ? 1 : 0);
        continue;
      }

      const headerEncoding = encoding;

      if (roll < 0.22) {
        // 孤儿：日志里没有任何业务单号
        builder.add(
          headerEncoding,
          `${timestamp} [ERROR] gw=${gateway} iface=${iface.code} serial=${serial} code=${codeInfo.code} msg="${message}" retry=0`,
        );
      } else if (roll < 0.30) {
        // 歧义：一行里出现两个互不相容的业务单号
        keyCounter += 1;
        const firstKey = makeBusinessKey(iface.key ?? 'settlement', keyCounter);
        keyCounter += 1;
        const secondKey = makeBusinessKey('lis_order', keyCounter);
        builder.add(
          headerEncoding,
          `${timestamp} [ERROR] gw=${gateway} iface=${iface.code} serial=${serial} code=${codeInfo.code} biz=${firstKey} ref=${secondKey} msg="${message}" retry=0`,
        );
      } else if (roll < 0.35) {
        // 未知接口编码：字典外接口，零样本归类任务的输入
        builder.add(
          headerEncoding,
          `${timestamp} [ERROR] gw=${gateway} iface=IF_EXTERNAL_VENDOR_${Math.floor(localRandom() * 900 + 100)} serial=${serial} code=${codeInfo.code} biz=${makeBusinessKey(iface.key ?? 'settlement', (keyCounter += 1))} msg="${message}" retry=0`,
        );
      } else if (roll < 0.40) {
        // 缺关键字段：缺流水号，解析层必须跳过并计数
        builder.add(
          headerEncoding,
          `${timestamp} [ERROR] gw=${gateway} iface=${iface.code} code=${codeInfo.code} msg="${message}" retry=0`,
        );
      } else if (roll < 0.44) {
        // 半行截断形态（行内字段残缺）：只写一半的内容
        const full = `${timestamp} [ERROR] gw=${gateway} iface=${iface.code} serial=${serial} code=${codeInfo.code} biz=${makeBusinessKey(iface.key ?? 'settlement', (keyCounter += 1))} msg="${message}" retry=0`;
        builder.add(headerEncoding, full.slice(0, Math.floor(full.length * 0.6)));
      } else if (roll < 0.50) {
        // 同一请求跨两个时间窗桶：同一流水号、同一错误码，但时间差超过 60 秒 ⇒ 两个事件
        keyCounter += 1;
        const key = makeBusinessKey(iface.key ?? 'settlement', keyCounter);
        const retryAt = formatTimestamp(clockMs + 180_000);
        builder.add(
          headerEncoding,
          `${timestamp} [ERROR] gw=${gateway} iface=${iface.code} serial=${serial} code=${codeInfo.code} biz=${key} msg="${message}" retry=0`,
        );
        builder.add(
          headerEncoding,
          `${retryAt} [ERROR] gw=${gateway} iface=${iface.code} serial=${serial} code=${codeInfo.code} biz=${key} msg="${message}" retry=3`,
        );
      } else {
        // 正常失败：一条主行 + 可能的续行 + 可能的同桶重试
        keyCounter += 1;
        const key = makeBusinessKey(iface.key ?? 'settlement', keyCounter);
        builder.add(
          headerEncoding,
          `${timestamp} [ERROR] gw=${gateway} iface=${iface.code} serial=${serial} code=${codeInfo.code} biz=${key} msg="${message}" retry=0`,
        );

        if (localRandom() < 0.45) {
          const stackCount = 1 + Math.floor(localRandom() * 3);
          for (let s = 0; s < stackCount; s += 1) {
            const stackLine = STACK_LINES[Math.floor(localRandom() * STACK_LINES.length)] as string;
            builder.add(localRandom() < 0.5 ? headerEncoding : 'utf-8', stackLine);
          }
        }

        if (localRandom() < 0.22) {
          // 同桶重试：同一流水号、同一分钟、同一错误码 ⇒ 落同一个事件指纹
          const retryAt = formatTimestamp(clockMs + Math.floor(localRandom() * 20_000));
          builder.add(
            headerEncoding,
            `${retryAt} [ERROR] gw=${gateway} iface=${iface.code} serial=${serial} code=${codeInfo.code} biz=${key} msg="${message}" retry=1`,
          );
        }
      }

      builder.addBlanks(localRandom() < 0.45 ? 1 : 0);
    }

    // 每隔几个文件放一条 GB18030 专属字符行（GBK 编不了，只能用 GB18030 解）
    if (fileMode === 2 && localRandom() < 0.8) {
      builder.add(
        'gb18030',
        `${formatTimestamp(clockMs + 5_000)} [ERROR] gw=${gateway} iface=IF_BATCH_SETTLE serial=REQ${String(serialCounter + 7).padStart(6, '0')} code=ESB-ERR-77 biz=${makeBusinessKey('settlement', (keyCounter += 1))} msg="批量结算回执解析异常（含生僻字${GB18030_ONLY_CHAR}）" retry=0`,
      );
    }

    const day = String(1 + dateOffsetDays).padStart(2, '0');
    const name = `gw-stress-2026-12-${day}.log`;
    const isLastFile = fileIndex === fileCount - 1;

    if (isLastFile) {
      // 最后一个文件的最后一行做半行截断：进程被杀，日志写到一半。
      // 这行必须**是文件的最后一行**（后面不能再有空行），否则解析层看不到截断。
      serialCounter += 1;
      builder.add(
        'utf-8',
        `${formatTimestamp(clockMs + 9_000)} [ERROR] gw=${gateway} iface=IF_BATCH_SETTLE serial=REQ${String(serialCounter).padStart(6, '0')} code=ORA-12541 biz=${makeBusinessKey('settlement', (keyCounter += 1))} msg="夜间批量结算中断，进程被运维重启，日志写到一半" retry=0`,
      );
    }

    files.set(name, renderFile(builder, isLastFile));
  }

  return { files, stats: measureCorpus(files), seed };
}

/**
 * 用产品自己的解析器与归属路由量一遍语料。
 *
 * 这一步很关键：manifest 里写的「多少行 / 多少条失败记录 / 多少个事件」
 * 必须是**产品代码实测出来的数字**，不是设计意图。
 *
 * @param files 相对文件名 → 字节
 */
export function measureCorpus(files: ReadonlyMap<string, Buffer>): CorpusStats {
  const stats: CorpusStats = {
    lines: 0,
    failure_records: 0,
    events: 0,
    settled: 0,
    orphan: 0,
    ambiguous: 0,
    blank_lines: 0,
    info_lines: 0,
    continuation_lines: 0,
    truncated_lines: 0,
    missing_field_lines: 0,
    gbk_lines: 0,
    gb18030_lines: 0,
    utf8_lines: 0,
  };

  const allRecords = [];
  for (const [name, bytes] of files) {
    const parsed = parseGatewayLog(bytes);
    stats.lines += parsed.stats.total_lines;
    stats.failure_records += parsed.stats.error_records;
    stats.blank_lines += parsed.stats.skipped_empty;
    stats.info_lines += parsed.stats.skipped_non_error;
    stats.continuation_lines += parsed.stats.merged_continuation;
    stats.truncated_lines += parsed.stats.skipped_truncated;
    stats.missing_field_lines += parsed.stats.skipped_missing_field;
    stats.gbk_lines += parsed.stats.gbk_lines;
    stats.gb18030_lines += parsed.stats.gb18030_lines;
    stats.utf8_lines += parsed.stats.utf8_lines;
    for (const record of parsed.records) allRecords.push({ record, label: name });
  }

  const routed = routeRecords(
    allRecords.map((item) => item.record),
    { file_label: 'tests/stress/gateway' },
  );
  stats.events = routed.length;
  for (const item of routed) {
    if (item.verdict === 'settled') stats.settled += 1;
    else if (item.verdict === 'orphan') stats.orphan += 1;
    else stats.ambiguous += 1;
  }
  return stats;
}

/** 命令行参数解析。 */
function argValue(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1] !== undefined) return process.argv[index + 1] as string;
  return fallback;
}

/** 是否带了某个开关。 */
function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

/**
 * 生成语料并落盘。
 *
 * @param outDir 输出目录（默认 `tests/stress/gateway`）
 * @param options 规模与种子
 */
export function writeCorpus(
  outDir: string,
  options: CorpusOptions = {},
): { corpus: GeneratedCorpus; manifestPath: string } {
  const corpus = generateCorpus(options);
  mkdirSync(outDir, { recursive: true });
  for (const [name, bytes] of corpus.files) {
    writeFileSync(join(outDir, name), bytes);
  }

  const manifest = {
    generator: 'scripts/gen-gateway-logs.ts',
    seed: corpus.seed,
    note: '本目录为合成压力语料，只用于鲁棒性与吞吐测量，不参与通过判定（准确率只认 tests/gold/）',
    files: [...corpus.files.keys()].sort().map((name) => ({
      name,
      bytes: (corpus.files.get(name) as Buffer).length,
      sha256: sha256(corpus.files.get(name) as Buffer),
    })),
    tree_sha256: sha256Tree(corpus.files),
    stats: corpus.stats,
  };
  const manifestPath = join(outDir, '..', 'MANIFEST.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { corpus, manifestPath };
}

/** 命令行入口。 */
function main(): void {
  const files = Number.parseInt(argValue('--files', '20'), 10);
  const events = Number.parseInt(argValue('--events', '130'), 10);
  const seed = Number.parseInt(argValue('--seed', String(SEED)), 10);
  const outDir = resolve(PROJECT_ROOT, argValue('--out-dir', 'tests/stress/gateway'));

  if (hasFlag('--check')) {
    // 可重跑性自检：重新生成一份（不写盘），与磁盘上的产物比对 sha256
    const corpus = generateCorpus({ files, events_per_file: events, seed });
    let mismatched = 0;
    for (const [name, bytes] of corpus.files) {
      const path = join(outDir, name);
      let onDisk: Buffer;
      try {
        onDisk = readFileSync(path);
      } catch {
        console.error(`缺少产物：${path}`);
        mismatched += 1;
        continue;
      }
      if (sha256(onDisk) !== sha256(bytes)) {
        console.error(`sha256 不一致：${name}`);
        mismatched += 1;
      }
    }
    const treeSha = sha256Tree(corpus.files);
    console.log(`可重跑性自检：${corpus.files.size} 个文件，不一致 ${mismatched} 个，树摘要 ${treeSha}`);
    if (mismatched > 0) process.exit(1);
    return;
  }

  const { corpus, manifestPath } = writeCorpus(outDir, { files, events_per_file: events, seed });
  const stats = corpus.stats;
  console.log('合成网关失败日志语料已生成');
  console.log('='.repeat(56));
  console.log(`输出目录        : ${outDir}`);
  console.log(`文件数          : ${corpus.files.size}`);
  console.log(`总行数          : ${stats.lines}（门槛 ≥ 5000）`);
  console.log(`失败记录（实测） : ${stats.failure_records}`);
  console.log(`失败事件（实测） : ${stats.events}（门槛 ≥ 1200）`);
  console.log(`归属分布        : 已定位 ${stats.settled} / 孤儿 ${stats.orphan} / 歧义 ${stats.ambiguous}`);
  console.log(`脏行分布        : 空行 ${stats.blank_lines} / 续行 ${stats.continuation_lines} / 截断 ${stats.truncated_lines} / 缺字段 ${stats.missing_field_lines}`);
  console.log(`编码分布        : UTF-8 ${stats.utf8_lines} / GBK ${stats.gbk_lines} / GB18030 ${stats.gb18030_lines}`);
  console.log(`树摘要 sha256   : ${sha256Tree(corpus.files)}`);
  console.log(`manifest        : ${manifestPath}`);
}

/** 判断是否作为命令行入口被调用。 */
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === `file://${resolve(process.argv[1])}`;
if (invokedDirectly) main();
