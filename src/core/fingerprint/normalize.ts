/**
 * 错误码归一化（归属索引引擎① · 第二段）。
 *
 * 为什么要归一：网关侧同一件事在不同厂商、不同机器、不同行里会写出不同的错误码。
 * `ORA-12541` / `ORA-12541: TNS:no listener` / `HIS:ORA-12541` / `ora-12541` 是同一次
 * 数据库连不上；`HTTP-502` / `502` / `HTTP 502` 是同一类服务端错误。
 * 不归一，同一次失败会被算成好几个事件，幂等键就废了。
 *
 * 归一结果直接进事件指纹：`event_fp = hash(interface_code, request_serial, 归一化错误码, 时间窗桶)`。
 * 因此**归一规则本身必须是确定性的、可被单测逐条引用的**，而不是散在代码里的 if。
 */

/**
 * 归一化规则表。规则按序执行，编号与注释一一对应，单测按编号引用。
 *
 * 规则表是「判定依据」的一部分：界面上「为什么这条错误码被归成这一类」要能指回某条规则。
 */
export interface NormalizeRule {
  /** 规则编号。单测按此引用，例如 `N3`。 */
  id: string;
  /** 规则说明（中文，一句话）。 */
  describe: string;
}

/** 归一化规则表（真源）。改规则必须同步改这里的编号与说明。 */
export const NORMALIZE_RULES: readonly NormalizeRule[] = [
  { id: 'N1', describe: '去首尾空白' },
  { id: 'N2', describe: '统一大写（ora-12541 → ORA-12541）' },
  {
    id: 'N3',
    describe:
      '取冒号分段中的代码段：首段是纯字母厂商前缀且次段含数字则取次段（HIS:ORA-12541 → ORA-12541），否则取首段（ORA-12541: TNS:no listener → ORA-12541）',
  },
  { id: 'N4', describe: '砍掉尾部说明（取第一段空白前的内容，ORA-12541 at line 42 → ORA-12541）' },
  {
    id: 'N5',
    describe:
      'HTTP 状态折叠成族（HTTP-502 / HTTP_502 / 502 → HTTP-5XX，404 → HTTP-4XX）；3 位纯数字按 HTTP 处理，4 位及以上是院内业务错误码，不折叠',
  },
  { id: 'N6', describe: '语义折叠：查语义码表，命中即换成统一语义码' },
] as const;

/**
 * 语义码表：把「厂商码」与「厂商码的等价家族」映射到同一个语义码。
 *
 * 这一层是本院自建的**错误码字典**（源产品完全没有 —— 源侧对象是邮件/消息/文档/任务，
 * 没有「接口失败」这件事）。字典分两类：
 *
 * - 数据库族：`ORA-12541`（连不上）与 `ORA-00942`（对象不存在）**语义不同，不折叠成一类**；
 * - 等价家族：网络超时 `TIMEOUT` 与 `ETIMEDOUT` 是同一件事，折叠。
 */
export const ERROR_CODE_SEMANTIC_MAP: Readonly<Record<string, string>> = {
  // 数据库族 —— 语义不同，各自成码
  'ORA-12541': 'DB-UNREACHABLE',
  'ORA-00942': 'DB-OBJECT-MISSING',
  'ORA-01017': 'DB-INVALID-CURSOR',
  'ORA-01722': 'DB-INVALID-NUMBER',
  'ORA-01002': 'DB-CURSOR-CLOSED',
  // HTTP 族
  'HTTP-5XX': 'HTTP-SERVER-ERROR',
  'HTTP-4XX': 'HTTP-CLIENT-ERROR',
  // 网络族
  TIMEOUT: 'NET-TIMEOUT',
  ETIMEDOUT: 'NET-TIMEOUT',
  CONNREFUSED: 'NET-UNREACHABLE',
  ECONNRESET: 'NET-RESET',
  EHOSTUNREACH: 'NET-UNREACHABLE',
  ENETUNREACH: 'NET-UNREACHABLE',
  // 鉴权族
  UNAUTHORIZED: 'AUTH-FAILED',
  'AUTH-FAILED': 'AUTH-FAILED',
  FORBIDDEN: 'AUTH-FAILED',
  // 打印 / 设备族（本院自助机与票据打印）
  PRINT_DEVICE_OFFLINE: 'DEVICE-OFFLINE',
  PRINTER_NOT_READY: 'DEVICE-NOT-READY',
};

/** 厂商前缀段：纯字母、长度 ≤ 10。 */
const VENDOR_PREFIX = /^[A-Z]{1,10}$/;

/** HTTP 状态：`HTTP-502` / `HTTP_502` / `HTTP 502` / `502`。 */
const HTTP_STATUS = /^HTTP[-_ ]?(\d{3})$/;

/** 裸 3 位数字也按 HTTP 状态处理（4 位以上是院内业务错误码，不动）。 */
const BARE_HTTP_STATUS = /^(\d{3})$/;

/**
 * 错误码归一化。
 *
 * 空值返回空串：缺错误码的事件仍要有指纹，只是指纹材料里这一段为空。
 * 函数是**幂等**的 —— 对归一结果再归一一次，结果不变（单测断言）。
 *
 * @param raw 原始错误码，可能是厂商码、带前缀码、带尾部说明的码
 */
export function normalizeErrorCode(raw: string | undefined | null): string {
  return describeErrorCodeNormalization(raw).normalized;
}

/**
 * 归一化 + 说明：返回归一结果，并列出**实际命中的规则编号**。
 *
 * 界面上「这条错误码为什么被归成这一类」要能点回规则编号，审计与调试都需要这条链。
 *
 * @param raw 原始错误码
 */
export function describeErrorCodeNormalization(raw: string | undefined | null): {
  raw: string;
  normalized: string;
  /** 命中的规则编号，按执行顺序。 */
  applied_rules: string[];
} {
  const applied: string[] = [];

  if (raw === undefined || raw === null) {
    return { raw: '', normalized: '', applied_rules: applied };
  }

  // N1：去首尾空白
  let code = String(raw).trim();
  if (code !== String(raw)) applied.push('N1');

  // N2：统一大写
  const upper = code.toUpperCase();
  if (upper !== code) applied.push('N2');
  code = upper;

  if (code === '') {
    return { raw: String(raw), normalized: '', applied_rules: applied };
  }

  // N3：取冒号分段中的代码段
  const segments = code.split(':');
  if (segments.length > 1) {
    const first = segments[0] ?? '';
    const second = segments[1] ?? '';
    const before = code;
    if (VENDOR_PREFIX.test(first) && /\d/.test(second)) {
      code = second;
    } else {
      code = first;
    }
    if (code !== before) applied.push('N3');
  }

  // N4：砍掉尾部说明
  const head = code.split(/\s+/)[0] ?? code;
  if (head !== code) applied.push('N4');
  code = head;
  if (code === '') {
    return { raw: String(raw), normalized: '', applied_rules: applied };
  }

  // N5：HTTP 状态折叠成族
  const httpMatch = HTTP_STATUS.exec(code) ?? BARE_HTTP_STATUS.exec(code);
  if (httpMatch) {
    const status = httpMatch[1] ?? '';
    const family = status.charAt(0);
    const folded = family === '4' || family === '5' ? `HTTP-${family}XX` : `HTTP-${status}`;
    if (folded !== code) applied.push('N5');
    code = folded;
  }

  // N6：语义折叠
  const semantic = ERROR_CODE_SEMANTIC_MAP[code];
  if (semantic !== undefined) {
    if (semantic !== code) applied.push('N6');
    code = semantic;
  }

  return { raw: String(raw), normalized: code, applied_rules: applied };
}

/**
 * 判断一个码是否已经是语义码（在语义码表的值域里）。
 *
 * 界面上「已归一 / 未归一」的徽标要用它。
 */
export function isSemanticCode(code: string): boolean {
  return Object.values(ERROR_CODE_SEMANTIC_MAP).includes(code);
}
