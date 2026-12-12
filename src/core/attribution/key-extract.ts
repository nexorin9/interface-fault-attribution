import { ORPHAN_REASONS } from '../types.ts';

/**
 * 业务单号单键抽取（R7 · 报文只取一键完成归属）。
 *
 * 设计要点（对应 spec.md §5.2 的 R6 / R7）：
 *
 * - **只认单据号**。业务单号取的是「结算单 / 检验申请单 / 检查申请单 / 发药单 /
 *   打印任务号 / 耗材领用单」这类**业务单据标识**；姓名、住院号、证件号是患者可识别明细，
 *   由脱敏层处理，**不得**当作归属键，否则一次失败会挂到患者身上而不是挂到单据上。
 * - **抽 0 个 ⇒ 孤儿，拒判**（R6「无主即异常」）。
 * - **抽到 ≥2 个互不相容 ⇒ 歧义，拒判**。同一个值在多处重复出现不算歧义
 *   （重试日志会重复打同一个单号）；两个不同的值才算互不相容。
 * - **绝不回退为「取最像的一个」**。宁可进人工，也不产出一条看似合理实则错误的归属。
 *
 * ── 与参考实现的语义对应（任务 7 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 * 的 `acp_session_of()` L125-138。
 *
 * 它从原始报文的 params 里**只取一个字段**（`sessionId`）就完成归属，
 * 注释写得很直白：「the router only needs that one field」——
 * 不为了一次归属把整份报文反序列化一遍，报文格式一变就整体解析失败。
 *
 * 融合后的医院语义：从原始日志行里**只抽一个业务单号键**完成归属。
 * 正则抽键，不做全量反序列化；抽不到就走 R6 无主路径，抽到多个就走多主拒判路径。
 *
 * 附带两件「源产品没有、本院必须新建」的事（源侧对象是邮件/消息/文档/任务/联系人，
 * 没有「接口失败」这件事）：
 *
 * 1. **畸形单号要看得见**：截断的单号、带分隔符的单号、全角单号不是「合法单号」，
 *    但也**不是「没有单号」**——值班工程师要知道是网关把单号写坏了还是压根没写。
 *    这些进 `malformed` 清单，落进「待人工」，绝不按形状猜回一个单号。
 * 2. **患者可识别明细要认出来**：身份证号 / 手机号 / 住院号填在单号位上时，
 *    既不能当归属键，也不能原样落库。这里只报**类别与条数**，不报原值。
 */

/** 业务单号最小位数与最大位数。位數不足或超长都不构成合法单号。 */
export const BUSINESS_KEY_MIN_DIGITS = 12;
export const BUSINESS_KEY_MAX_DIGITS = 16;

/** 业务单号模式表。正则以源码保存，每次调用重新构造，避免 `g` 标志的 lastIndex 串味。 */
export interface BusinessKeyPattern {
  /** 单号前缀（半角大写，如 `JS`）。全角单号按前缀折半后比对。 */
  prefix: string;
  /** 业务单据种类，用于歧义判定、种类校验与界面分组。 */
  kind: string;
  /** 院内叫法，出现在结论单正文里。 */
  label: string;
  /** 正则源码（不含 `g` 标志）。 */
  source: string;
}

export const BUSINESS_KEY_PATTERNS: readonly BusinessKeyPattern[] = [
  { prefix: 'JS', kind: 'settlement', label: '结算单号', source: '(?<![A-Z0-9])JS\\d{12,16}(?![0-9])' },
  { prefix: 'JY', kind: 'lis_order', label: '检验申请单号', source: '(?<![A-Z0-9])JY\\d{12,16}(?![0-9])' },
  { prefix: 'JC', kind: 'exam_order', label: '检查申请单号', source: '(?<![A-Z0-9])JC\\d{12,16}(?![0-9])' },
  { prefix: 'FY', kind: 'dispense', label: '发药单号', source: '(?<![A-Z0-9])FY\\d{12,16}(?![0-9])' },
  { prefix: 'DY', kind: 'print', label: '打印任务号', source: '(?<![A-Z0-9])DY\\d{12,16}(?![0-9])' },
  { prefix: 'HC', kind: 'consume', label: '耗材领用单号', source: '(?<![A-Z0-9])HC\\d{12,16}(?![0-9])' },
];

/** 畸形单号的原因分类。 */
export type MalformedKeyReason =
  | '位數不足'
  | '位數超长'
  | '含分隔符'
  | '含空格'
  | '含全角字符';

/** 一个「像单号但不合法」的候选。 */
export interface MalformedKeyCandidate {
  /** 原样文本（可能含空格、分隔符或全角字符）。 */
  value: string;
  /** 不合法的原因。 */
  reason: MalformedKeyReason;
  /** 若按半角归一后能对上某个单号种类，则给出该种类（仅供界面提示，不作为归属键）。 */
  normalized_kind?: string | undefined;
}

/** 患者可识别明细的形态。**不得**当作归属键，落库前须脱敏（任务 34）。 */
export interface PatientIdentifierPattern {
  /** 类别码（写进掩码审计）。 */
  category: string;
  /** 院内叫法。 */
  label: string;
  /** 正则源码（不含 `g` 标志）。 */
  source: string;
}

export const PATIENT_IDENTIFIER_PATTERNS: readonly PatientIdentifierPattern[] = [
  { category: 'id_card', label: '身份证号', source: '(?<![0-9Xx])\\d{17}[0-9Xx](?![0-9Xx])' },
  { category: 'phone', label: '手机号', source: '(?<![0-9])1[3-9]\\d{9}(?![0-9])' },
  { category: 'inpatient_no', label: '住院号', source: '(?<![A-Za-z0-9])ZY\\d{6,16}(?![0-9])' },
  { category: 'bank_card', label: '银行卡号', source: '(?<![0-9])\\d{16,19}(?![0-9])' },
];

/** 患者可识别明细的一次命中。只报类别与条数，**不报原值**。 */
export interface PatientIdentifierHit {
  category: string;
  label: string;
  count: number;
}

/** 抽取结果。 */
export interface KeyExtraction {
  /** 去重后的业务单号，按首次出现顺序。 */
  keys: string[];
  /** 与 keys 一一对应的业务单据种类。 */
  kinds: string[];
  /** 拒判原因码：0 个 ⇒ NO_BUSINESS_KEY / MALFORMED_BUSINESS_KEY；≥2 个 ⇒ AMBIGUOUS_BUSINESS_KEY。 */
  orphan_reason?: string;
  /** 像单号但不合法��候选。只用于「待人工」说明与脱敏审计，不参与归属。 */
  malformed: MalformedKeyCandidate[];
  /** 患者可识别明细命中（类别 + 条数，不含原值）。 */
  patient_identifiers: PatientIdentifierHit[];
}

/** 抽取选项。 */
export interface KeyExtractOptions {
  /**
   * 要从文本中抹掉的片段（如网关请求流水号本身）。
   * 流水号不是业务单号，扫业务单号时必须先把它挖掉，
   * 否则「流水号恰好长得像单号」会造出一条假归属。
   *
   * 注意：本选项抹掉的是**全部出现位置**。只想抹掉流水号字段那一处时，
   * 用 `blankFieldOccurrence()`——两者的差别见路由层的「请求标识与归属键不可区分」判定。
   */
  excludeValues?: readonly string[];
}

/** 宽松扫描：抓「前缀 + 数字/分隔符/空格」的疑似单号，用来识别畸形单号。 */
const MALFORMED_SCAN = /(?<![A-Za-z0-9])(JS|JY|JC|FY|DY|HC)([0-9][0-9\-\s]{0,24})/gi;

/**
 * 全角前缀扫描（ＪＳ / ＪＣ …）。全角单号**不得**自动归一后当真单号。
 *
 * 数字位允许半角与全角混排：真实日志里「前缀全角、数字半角」很常见
 * （输入法切了中文标点/字母模式，但数字键仍是半角）。
 */
const FULLWIDTH_SCAN = new RegExp(
  '(?<![A-Za-z0-9\\uFF21-\\uFF3A\\uFF41-\\uFF5A])' +
    '([\\uFF21-\\uFF3A]{2})' +
    '([\\uFF10-\\uFF190-9][\\uFF10-\\uFF190-9\\-\\s]{0,24})',
  'g',
);

/**
 * 预编译好的扫描正则。
 *
 * 归属路由对每条日志行都要扫一遍，日志量大时按调用现场 `new RegExp` 会成为瓶颈
 * （每条记录要构造十几个正则对象）。这里在模块加载时编译一次，
 * 每次使用前把 `lastIndex` 归零 —— 单线程同步执行，不会互相串味。
 */
const KEY_REGEXES: readonly RegExp[] = BUSINESS_KEY_PATTERNS.map(
  (pattern) => new RegExp(pattern.source, 'gi'),
);
const ANCHORED_KEY_REGEXES: readonly RegExp[] = BUSINESS_KEY_PATTERNS.map(
  (pattern) => new RegExp(`^(?:${pattern.source})$`, 'i'),
);
const PATIENT_REGEXES: readonly RegExp[] = PATIENT_IDENTIFIER_PATTERNS.map(
  (pattern) => new RegExp(pattern.source, 'g'),
);

/** 把全角字符折成半角，仅用于**判断**「它本来是不是个单号」，不用来生成归属键。 */
function toHalfWidth(text: string): string {
  return text.replace(/[！-～]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  );
}

/** 单号前缀 → 种类。 */
const KIND_BY_PREFIX: Readonly<Record<string, string>> = Object.fromEntries(
  BUSINESS_KEY_PATTERNS.map((pattern) => [pattern.prefix, pattern.kind]),
);

/**
 * 判断一个字符串是不是**完整合法的业务单号**。
 *
 * @param value 待判断的字符串
 */
export function looksLikeBusinessKey(value: string): boolean {
  const candidate = value.trim().toUpperCase();
  if (candidate === '') return false;
  return ANCHORED_KEY_REGEXES.some((regex) => regex.test(candidate));
}

/**
 * 取业务单号的种类。取不到返回 undefined。
 *
 * @param value 业务单号
 */
export function businessKeyKind(value: string): string | undefined {
  const candidate = value.trim().toUpperCase();
  for (const [index, regex] of ANCHORED_KEY_REGEXES.entries()) {
    if (regex.test(candidate)) return BUSINESS_KEY_PATTERNS[index]?.kind;
  }
  return undefined;
}

/**
 * 抹掉文本里**第一处** `<字段名>=<值>` 出现（引号可有可无），抹成等长空格。
 *
 * 为什么只抹第一处、且带字段名：流水号位填了业务单号时（网关把单号写进了 serial 位），
 * 业务单号位上还有一个**同样的值**。整串抹掉会连业务单号位一起抹掉，
 * 造成「明明有单号却说无主」的假孤儿；只抹流水号字段那一处，才能看清
 * 「请求标识与归属键不可区分」这个真实问题。
 *
 * @param text 原始文本
 * @param fieldName 字段名（如 `serial`）
 * @param value 字段值
 */
export function blankFieldOccurrence(text: string, fieldName: string, value: string): string {
  if (value === '') return text;
  const candidates = [
    `${fieldName}=${value}`,
    `${fieldName}="${value}"`,
    `${fieldName}='${value}'`,
  ];
  for (const candidate of candidates) {
    const index = text.indexOf(candidate);
    if (index < 0) continue;
    return `${text.slice(0, index)}${' '.repeat(candidate.length)}${text.slice(index + candidate.length)}`;
  }
  return text;
}

/** 识别畸形单号。 */
function scanMalformed(haystack: string, validValues: ReadonlySet<string>): MalformedKeyCandidate[] {
  const malformed: MalformedKeyCandidate[] = [];
  const seen = new Set<string>();

  const push = (value: string, reason: MalformedKeyReason, normalizedKind?: string): void => {
    const trimmed = value.trim();
    if (trimmed === '' || seen.has(trimmed)) return;
    if (validValues.has(trimmed.toUpperCase())) return;
    seen.add(trimmed);
    malformed.push({ value: trimmed, reason, normalized_kind: normalizedKind });
  };

  MALFORMED_SCAN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MALFORMED_SCAN.exec(haystack)) !== null) {
    const raw = match[0];
    const digits = (match[2] ?? '').replace(/[^0-9]/g, '');
    let reason: MalformedKeyReason;
    if (match[2]?.includes('-')) reason = '含分隔符';
    else if (/\s/.test(match[2] ?? '')) reason = '含空格';
    else if (digits.length < BUSINESS_KEY_MIN_DIGITS) reason = '位數不足';
    else reason = '位數超长';
    push(raw, reason);
  }

  FULLWIDTH_SCAN.lastIndex = 0;
  while ((match = FULLWIDTH_SCAN.exec(haystack)) !== null) {
    // 只把**前缀**折成半写来判断「它本来是不是个单号」；
    // 折出来的值不会拿去当归属键——全角单号按畸形处理。
    const kind = KIND_BY_PREFIX[toHalfWidth(match[1] ?? '').toUpperCase()];
    if (!kind) continue;
    push(match[0], '含全角字符', kind);
  }

  return malformed;
}

/** 识别患者可识别明细（只报类别与条数）。 */
function scanPatientIdentifiers(haystack: string): PatientIdentifierHit[] {
  // 便宜的预筛：身份证 / 手机号 / 银行卡都需要 11 位以上连续数字，
  // 住院号必带 `ZY` 前缀。两者都不沾边的行不必跑四遍正则。
  if (!/\d{11,}/.test(haystack) && !haystack.includes('ZY')) return [];

  const occupied: Array<[number, number]> = [];
  const counts = new Map<string, { label: string; count: number }>();

  for (const [index, regex] of PATIENT_REGEXES.entries()) {
    const pattern = PATIENT_IDENTIFIER_PATTERNS[index];
    if (!pattern) continue;
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(haystack)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      // 已被更靠前的类别（身份证优先于银行卡）占掉的片段不再重复计数。
      if (occupied.some(([s, e]) => start < e && end > s)) continue;
      occupied.push([start, end]);
      const current = counts.get(pattern.category);
      if (current) current.count += 1;
      else counts.set(pattern.category, { label: pattern.label, count: 1 });
    }
  }

  return [...counts.entries()].map(([category, info]) => ({
    category,
    label: info.label,
    count: info.count,
  }));
}

/**
 * 从一段文本里抽业务单号。
 *
 * @param text 待扫描文本（通常是整行日志或字段拼接串）
 * @param options 抽取选项
 */
export function extractBusinessKeys(text: string, options: KeyExtractOptions = {}): KeyExtraction {
  let haystack = text;
  for (const value of options.excludeValues ?? []) {
    if (value && value.length >= 6) {
      haystack = haystack.split(value).join(' '.repeat(value.length));
    }
  }

  const keys: string[] = [];
  const kinds: string[] = [];
  const seen = new Set<string>();

  for (const [index, regex] of KEY_REGEXES.entries()) {
    const pattern = BUSINESS_KEY_PATTERNS[index];
    if (!pattern) continue;
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(haystack)) !== null) {
      const value = match[0].toUpperCase();
      if (seen.has(value)) continue;
      seen.add(value);
      keys.push(value);
      kinds.push(pattern.kind);
    }
  }

  // 畸形单号只在「一个合法单号都没抽到」时才影响判定（区分「没写单号」与
  // 「单号被写坏」）。抽到了合法单号时它只是备查信息，跳过扫描省一次全文扫描。
  const malformed = keys.length === 0 ? scanMalformed(haystack, seen) : [];
  const patient_identifiers = scanPatientIdentifiers(haystack);

  if (keys.length === 0) {
    return {
      keys: [],
      kinds: [],
      orphan_reason:
        malformed.length > 0 ? ORPHAN_REASONS.MALFORMED_BUSINESS_KEY : ORPHAN_REASONS.NO_BUSINESS_KEY,
      malformed,
      patient_identifiers,
    };
  }
  if (keys.length > 1) {
    return { keys, kinds, orphan_reason: ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY, malformed, patient_identifiers };
  }
  return { keys, kinds, malformed, patient_identifiers };
}

/**
 * 从一组日志片段里抽业务单号（**取数层与归属层共用的唯一实现**）。
 *
 * 为什么要有这一层：文件投递 adapter（`src/adapters/file-drop/normalize.ts`）
 * 与归属路由（`src/core/attribution/router.ts`）都要回答同一个问题 ——
 * 「这段日志里的业务单号是哪个」。两处各写一遍，迟早会漂：
 * 取数层说「孤儿」、归属层说「已定位」，值班工程师看到的就是两套口径。
 * 所以抽键规则只有这一处，两边都调它。
 *
 * 抽键前先把**流水号字段那一处**从原文里抹掉：抹掉整串会把业务单号位上的同值一起抹掉，
 * 造成「明明有单号却说无主」的假孤儿。
 *
 * @param snippets 日志片段与各自的请求流水号
 */
export function extractKeysFromSnippets(
  snippets: readonly { snippet: string; request_serial?: string | undefined }[],
): KeyExtraction {
  const extractions = snippets.map((item) => {
    let text = item.snippet;
    if (item.request_serial) {
      text = blankFieldOccurrence(text, 'serial', item.request_serial);
      text = blankFieldOccurrence(text, 'request_serial', item.request_serial);
    }
    return extractBusinessKeys(text);
  });
  return mergeExtractions(extractions);
}

/**
 * 合并多次抽取的结果（同一事件可能有多条日志行）。
 *
 * 合并后：并集去重；并集为空 ⇒ 孤儿；并集大小 > 1 ⇒ 歧义。
 * 同一业务单号在多行重复出现（重试日志）不构成歧义。
 */
export function mergeExtractions(extractions: readonly KeyExtraction[]): KeyExtraction {
  const keys: string[] = [];
  const kinds: string[] = [];
  const seen = new Set<string>();
  const malformed: MalformedKeyCandidate[] = [];
  const malformedSeen = new Set<string>();
  const patientIdentifiers = new Map<string, PatientIdentifierHit>();

  for (const extraction of extractions) {
    extraction.keys.forEach((key, index) => {
      if (seen.has(key)) return;
      seen.add(key);
      keys.push(key);
      kinds.push(extraction.kinds[index] ?? 'unknown');
    });
    for (const candidate of extraction.malformed) {
      if (malformedSeen.has(candidate.value)) continue;
      malformedSeen.add(candidate.value);
      malformed.push(candidate);
    }
    for (const hit of extraction.patient_identifiers) {
      const current = patientIdentifiers.get(hit.category);
      if (current) current.count += hit.count;
      else patientIdentifiers.set(hit.category, { ...hit });
    }
  }

  const patient_identifiers = [...patientIdentifiers.values()];

  if (keys.length === 0) {
    return {
      keys: [],
      kinds: [],
      orphan_reason:
        malformed.length > 0 ? ORPHAN_REASONS.MALFORMED_BUSINESS_KEY : ORPHAN_REASONS.NO_BUSINESS_KEY,
      malformed,
      patient_identifiers,
    };
  }
  if (keys.length > 1) {
    return { keys, kinds, orphan_reason: ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY, malformed, patient_identifiers };
  }
  return { keys, kinds, malformed, patient_identifiers };
}
