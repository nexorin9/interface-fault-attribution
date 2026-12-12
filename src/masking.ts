import {
  BUSINESS_KEY_PATTERNS,
  PATIENT_IDENTIFIER_PATTERNS,
} from './core/attribution/key-extract.ts';

/**
 * 脱敏（掩码）。
 *
 * 本模块只做一件事：**把患者可识别明细从会离开本机的文本里抹掉**。
 *
 * ── 为什么单独成模块 ──────────────────────────────────────────────────
 *
 * 患者可识别明细有两个出口，两个都要用同一套规则：
 *
 * | 出口 | 落点 | 触发任务 |
 * |---|---|---|
 * | **落库前** | 本机归因台账 SQLite（台账也要能直接给人看） | 任务 34 |
 * | **导出物** | 《接口故障影响面清单》CSV / JSON（要发给科务会、厂商、飞检素材） | 任务 16 |
 *
 * 两处用**同一套正则**（`PATIENT_IDENTIFIER_PATTERNS`），
 * 否则会出现「导出物掩了、台账里还是明文」这种最坏情况。
 *
 * ── 掩码口径 ───────────────────────────────────────────────────────────
 *
 * - **保留可核对的前后缀**（身份证留前 6 后 4、手机号留前 3 后 4、住院号留 `ZY` 前缀），
 *   这样值班工程师仍能拿掩码值去跟院内系统核一眼，但看不出完整号码；
 * - **姓名只留姓**（`张三` → `张*`）；
 * - **定位串不动**：`evidence_refs[].locator`（`文件名:行号`）是回查锚点，
 *   掩码后必须仍能定位到同一行 —— 掩码只动内容，不动锚点；
 * - **审计只记类别与条数，不记原值**：掩码日志里出现「身份证号 2 条」是合规的，
 *   出现原值就不是。
 *
 * ── 任务 34 补的两件事 ────────────────────────────────────────────────
 *
 * 1. **落库前生效**（不是导出时才做）：台账写入路径上，证据行片段、机器理由、
 *    人工复核意见、降级结论、消解报告里的自由文本**在写进 SQLite 之前**就掩掉。
 *    理由很直接：台账是要**直接给人看**的（值班工程师打开 SQLite 就能看到证据行），
 *    导出时才掩等于「本机库里长期躺着明文」。
 * 2. **保护内部标识符**：业务单号（`JS`/`JY`/`JC`/`FY`/`DY`/`HC` + 12–16 位数字）
 *    与带字母的十六进制指纹**不参与掩码**。它们是归属键与幂等键，
 *    掩掉之后结论就追不回去了 —— 而「16 位纯数字」恰好同时像银行卡号，
 *    这类形状冲突必须靠「先保护、后掩码」解决，不能靠事后补救。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 * 文件头 L18-19：
 *
 * > Every inbound frame is logged to a session's transcript, which is that
 * > session's durable history, so a misrouted frame is not a delivery bug
 * > but a corrupted record.
 *
 * —— 源产品把每一帧收进会话的**持久历史**。融合后：归因台账也是一次故障的持久历史。
 * 持久历史要能被直接打开看、还要能交给审计 ⇒ **落库前就得把不该留的抹掉**，
 * 而不是等到「要给人看的那一份导出物」才抹 —— 那等于本机长期存着明文。
 */

/** 一条掩码规则。 */
export interface MaskRule {
  /** 类别码（写进掩码审计）。 */
  category: string;
  /** 院内叫法。 */
  label: string;
  /** 正则源码（不含 `g` 标志）。 */
  source: string;
  /** 保留前缀长度（字符数）。 */
  keepPrefix: number;
  /** 保留后缀长度（字符数）。 */
  keepSuffix: number;
}

/**
 * 姓名规则单独列：中文姓名没有通用形态，只能靠**标签**认
 * （`患者姓名：张三` / `姓名=李四`），且必须带冒号或等号，
 * 否则「姓名校验失败」这种正常日志会被误抹。
 */
const NAME_RULE: MaskRule = {
  category: 'patient_name',
  label: '患者姓名',
  source: '((?:患者姓名|病人姓名|患者名字|姓名|患者)\\s*[：:=]\\s*)([\\u4e00-\\u9fa5]{2,4})',
  keepPrefix: 1,
  keepSuffix: 0,
};

/**
 * 姓名的第二种形态：**标签 + 空格**（`姓名 李四`）。
 *
 * 规则比带冒号的那条更严：
 *
 * - 姓名只取 **2–3 个汉字**（带冒号那条取 2–4 个）；
 * - 名字后面**不能再跟汉字**（`姓名 校验失败` ⇒ 「校验」后面还有「失败」，
 *   匹配不上，所以不会被误抹）。
 *
 * 为什么冒号那条可以放宽到 4 个：冒号/等号本身就是分隔符，
 * `姓名：张三丰` 里的四个字一定是名字；空格不是分隔符，
 * `姓名 校验失败` 里的四个字可能是词组，所以宁可漏掉也不误伤。
 */
const NAME_RULE_SPACED: MaskRule = {
  category: 'patient_name',
  label: '患者姓名',
  source: '((?:患者姓名|病人姓名|患者名字|姓名|患者)\\s+)([\\u4e00-\\u9fa5]{2,3})(?![\\u4e00-\\u9fa5])',
  keepPrefix: 1,
  keepSuffix: 0,
};

/** 各类别保留的前后缀长度。 */
const KEEP_BY_CATEGORY: Readonly<Record<string, { prefix: number; suffix: number }>> = {
  id_card: { prefix: 6, suffix: 4 },
  phone: { prefix: 3, suffix: 4 },
  inpatient_no: { prefix: 2, suffix: 2 },
  bank_card: { prefix: 4, suffix: 4 },
  patient_name: { prefix: 1, suffix: 0 },
};

/**
 * 掩码规则表。
 *
 * 前四条的正则直接取 `src/core/attribution/key-extract.ts` 的
 * `PATIENT_IDENTIFIER_PATTERNS` —— **单一真源**，不允许两处各写一份。
 */
export const MASK_RULES: readonly MaskRule[] = [
  ...PATIENT_IDENTIFIER_PATTERNS.map((pattern): MaskRule => {
    const keep = KEEP_BY_CATEGORY[pattern.category] ?? { prefix: 0, suffix: 0 };
    return {
      category: pattern.category,
      label: pattern.label,
      source: pattern.source,
      keepPrefix: keep.prefix,
      keepSuffix: keep.suffix,
    };
  }),
  NAME_RULE,
  NAME_RULE_SPACED,
];

/**
 * 本产品必须覆盖的五类患者可识别明细。
 *
 * 台账与导出物里出现这五类中的任何一类原值，都算合规事故。
 */
export const MASK_CATEGORIES = {
  /** 患者姓名（只留姓）。 */
  PATIENT_NAME: 'patient_name',
  /** 身份证号（证件号）。 */
  ID_CARD: 'id_card',
  /** 手机号。 */
  PHONE: 'phone',
  /** 住院号。 */
  INPATIENT_NO: 'inpatient_no',
  /** 银行卡号。 */
  BANK_CARD: 'bank_card',
} as const;

/** 类别码。 */
export type MaskCategory = (typeof MASK_CATEGORIES)[keyof typeof MASK_CATEGORIES];

/** 必须覆盖的五个类别码（按固定顺序，便于逐项断言）。 */
export const REQUIRED_MASK_CATEGORIES: readonly MaskCategory[] = [
  MASK_CATEGORIES.PATIENT_NAME,
  MASK_CATEGORIES.ID_CARD,
  MASK_CATEGORIES.PHONE,
  MASK_CATEGORIES.INPATIENT_NO,
  MASK_CATEGORIES.BANK_CARD,
];

/** 一次掩码命中。只报类别与条数，**不报原值**。 */
export interface MaskHit {
  category: string;
  label: string;
  count: number;
}

/** 掩码结果。 */
export interface MaskResult {
  /** 掩码后的文本。 */
  text: string;
  /** 命中的类别与条数。 */
  hits: MaskHit[];
}

/** 掩码审计：按类别累计条数。 */
export interface MaskAudit {
  /** 类别 → 条数与标签。 */
  counts: Record<string, { label: string; count: number }>;
}

/** 空审计。 */
export function emptyMaskAudit(): MaskAudit {
  return { counts: {} };
}

/**
 * 把一次掩码结果并进审计。
 *
 * @param audit 审计（原地累加）
 * @param hits 命中列表
 */
export function mergeMaskAudit(audit: MaskAudit, hits: readonly MaskHit[]): MaskAudit {
  for (const hit of hits) {
    const current = audit.counts[hit.category];
    if (current) current.count += hit.count;
    else audit.counts[hit.category] = { label: hit.label, count: hit.count };
  }
  return audit;
}

/**
 * 把审计渲染成一行中文摘要（给终端与日志用）。
 *
 * @param audit 审计
 */
export function describeMaskAudit(audit: MaskAudit): string {
  const entries = Object.entries(audit.counts);
  if (entries.length === 0) return '无';
  return entries
    .map(([category, item]) => `${item.label} ${item.count}`)
    .join(' · ');
}

/**
 * 把审计还原成命中列表（写台账时用）。
 *
 * @param audit 审计
 */
export function maskAuditHits(audit: MaskAudit): MaskHit[] {
  return Object.entries(audit.counts).map(([category, item]) => ({
    category,
    label: item.label,
    count: item.count,
  }));
}

/** 掩码一个值（保留前后缀）。 */
function maskValue(value: string, rule: MaskRule): string {
  const prefix = value.slice(0, rule.keepPrefix);
  const suffix = rule.keepSuffix > 0 ? value.slice(Math.max(rule.keepPrefix, value.length - rule.keepSuffix)) : '';
  const middle = Math.max(0, value.length - rule.keepPrefix - rule.keepSuffix);
  return `${prefix}${'*'.repeat(middle)}${suffix}`;
}

/**
 * 按类别掩码一个值（姓名只留姓，其余保留前后缀）。
 *
 * @param value 原值
 * @param category 类别码
 */
export function maskValueByCategory(value: string, category: string): string {
  const rule = MASK_RULES.find((item) => item.category === category);
  if (!rule) return value;
  if (category === MASK_CATEGORIES.PATIENT_NAME) {
    const keep = rule.keepPrefix > 0 ? value.slice(0, rule.keepPrefix) : '';
    return `${keep}${'*'.repeat(Math.max(0, value.length - keep.length))}`;
  }
  return maskValue(value, rule);
}

/**
 * 一段**受保护**的文本区间：内部标识符，掩码时跳过。
 *
 * 保护两类：
 *
 * 1. **业务单号**（`JS20261209000042` 这类前缀 + 12–16 位数字）——
 *    它是归属键，掩掉之后这条结论就追不回原始单据；
 * 2. **带字母的十六进制指纹**（`0b8d322e0fa8fe17` 这类 16 位）——
 *    事件指纹 / 幂等键 / 簇指纹都长这样，掩掉之后点不回原始事件。
 *
 * 纯数字的 16 位串**不保护**：它与银行卡号形状完全一样，按患者明细处理
 * （保护了就等于给银行卡开了个口子）。
 */
interface ProtectedSpan {
  start: number;
  end: number;
}

/** 受保护区间在文本中的位置。 */
function findProtectedSpans(text: string): ProtectedSpan[] {
  const spans: ProtectedSpan[] = [];
  for (const pattern of BUSINESS_KEY_PATTERNS) {
    const regex = new RegExp(pattern.source, 'gi');
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      spans.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  // 16 位十六进制串：带字母的才算指纹（纯数字的留给银行卡号规则）。
  const hexRegex = /(?<![0-9A-Za-z])[0-9a-f]{16}(?![0-9A-Za-z])/g;
  let hexMatch: RegExpExecArray | null;
  while ((hexMatch = hexRegex.exec(text)) !== null) {
    if (!/[a-f]/.test(hexMatch[0])) continue;
    spans.push({ start: hexMatch.index, end: hexMatch.index + hexMatch[0].length });
  }
  return spans;
}

/** 某个命中区间是否与受保护区间相交。 */
function overlapsProtected(start: number, length: number, spans: readonly ProtectedSpan[]): boolean {
  const end = start + length;
  return spans.some((span) => start < span.end && end > span.start);
}

/**
 * 掩码一段文本里的患者可识别明细。
 *
 * **掩码前后长度不变**（用 `*` 等长替换），因此下游可以放心按位置对齐；
 * 受保护的内部标识符原样保留。
 *
 * @param text 原文
 */
export function maskText(text: string): MaskResult {
  if (text === '') return { text, hits: [] };
  const protectedSpans = findProtectedSpans(text);
  let out = text;
  const hits = new Map<string, MaskHit>();

  for (const rule of MASK_RULES) {
    const regex = new RegExp(rule.source, 'g');
    out = out.replace(regex, (...args: unknown[]): string => {
      const match = String(args[0]);
      const groups = args.slice(1, -2) as (string | undefined)[];
      const offset = Number(args[args.length - 2]);
      // 命中内部标识符 ⇒ 原样返回，不掩码、不计数。
      if (Number.isFinite(offset) && overlapsProtected(offset, match.length, protectedSpans)) {
        return match;
      }
      let masked: string;
      if (rule.category === NAME_RULE.category) {
        // 姓名规则：第一个捕获组是标签，第二个是姓名。
        const label = groups[0] ?? '';
        const name = groups[1] ?? match;
        const keep = rule.keepPrefix > 0 ? name.slice(0, rule.keepPrefix) : '';
        masked = `${label}${keep}${'*'.repeat(Math.max(0, name.length - keep.length))}`;
      } else {
        masked = maskValue(match, rule);
      }
      const current = hits.get(rule.category);
      if (current) current.count += 1;
      else hits.set(rule.category, { category: rule.category, label: rule.label, count: 1 });
      return masked;
    });
  }

  return { text: out, hits: [...hits.values()] };
}

/**
 * 掩码一个字段值（返回掩码后的字符串与命中列表）。
 *
 * @param value 字段值
 */
export function maskValueField(value: string): MaskResult {
  return maskText(value);
}

/**
 * 字段名本身就说清了它装的是患者可识别明细。
 *
 * 命中这些名字的字段（`patient` / `patients` / `patient_name` / `患者姓名`…）
 * 装的就是患者本人的信息 —— 内容正则认不出的那类（**光秃秃一个姓名**）
 * 也要按患者明细处理。
 *
 * 只认「患者」这一族，**不认光秃秃的 `name`**：
 * `name` 可能装文件名、主机名、接口名，误伤代价比漏一个名字大。
 */
const PATIENT_CARRIER_FIELD = /(patient|患者|病人|姓名)/i;

/**
 * 一段**光秃秃的姓名**：2–4 个汉字，没有标签、没有别的字符。
 *
 * 这是姓名唯一能安全认出来的形态：中文没有通用姓名边界，
 * 只有「像姓名 + 字段名指向患者」两个条件同时成立才敢掩。
 */
const BARE_CHINESE_NAME = /^[一-龥]{2,4}$/;

/**
 * 判断一个字段名是否指向患者可识别明细。
 *
 * @param key 字段名
 */
export function isPatientCarrierField(key: string): boolean {
  return PATIENT_CARRIER_FIELD.test(key);
}

/**
 * 按**字段名**掩码一个值（内容掩码 + 姓名兜底）。
 *
 * 内容掩码（{@link maskText}）认的是形状：身份证号、手机号、住院号、
 * 银行卡号，以及带标签的姓名（「姓名：张三」）。
 * 它认不出的是**没有标签的姓名** —— `patients: '张三'` 这种。
 *
 * 所以这里补一条：**字段名指向患者** + **值是光秃秃的 2–4 个汉字**
 * ⇒ 按姓名类别掩掉（只留姓）。
 *
 * 业务单号（`JS20261209000042`）不是纯汉字，不会命中这条；
 * 它本来就受保护，不受影响。
 *
 * @param key 字段名
 * @param value 字段值
 */
export function maskFieldValueByName(key: string, value: string): MaskResult {
  const masked = maskText(value);
  if (masked.text === value && isPatientCarrierField(key) && BARE_CHINESE_NAME.test(value)) {
    return {
      text: maskValueByCategory(value, MASK_CATEGORIES.PATIENT_NAME),
      hits: [{ category: MASK_CATEGORIES.PATIENT_NAME, label: '患者姓名', count: 1 }],
    };
  }
  return masked;
}

/**
 * 判断一段文本里是否含患者可识别明细（不产掩码结果）。
 *
 * @param text 原文
 */
export function containsPatientIdentifier(text: string): boolean {
  return MASK_RULES.some((rule) => new RegExp(rule.source).test(text));
}

// ── 出站工单（唯一离开本机的产物）─────────────────────────────────────────

/**
 * 出站工单里**可以带自由文本**的字段。
 *
 * ── 为什么只有这两个字段要掩 ────────────────────────────────────────────
 *
 * 出站工单（`POST /api/v1/tickets`）是本产品**唯一离开本机**的产物：
 * 它进的是院内 ITSM，而 ITSM 常常由厂商运维、跨科室可见。
 * 所以这一层的口径比「落库前」更严 —— **凡是自由文本一律掩**。
 *
 * | 字段 | 掩不掩 | 为什么 |
 * |---|---|---|
 * | `conclusion` | **掩** | 模型起草 + 人工改写 ⇒ 自由文本 |
 * | `suggested_action` | **掩** | 人工可改 ⇒ 自由文本 |
 * | `event_fp` | 不掩 | 事件指纹：幂等键，掩了幂等就失效 |
 * | `interface_code` | 不掩 | 接口编码：不是患者信息 |
 * | `affected_business_keys` | 不掩 | 业务单号：厂商要靠它定位单据 |
 * | `verdicts[].business_key` | 不掩 | 同上 |
 * | `verdicts[].verdict` | 不掩 | 枚举值 |
 * | `verdicts[].basis` / `evidence_ref` | 不掩 | 规则编号与证据定位串（锚点不能动） |
 * | `confirmed_by` | 不掩 | 人工确认人：问责锚点，掩了就查不到谁点的 |
 *
 * ── 为什么不复用「业务单号受保护」那套 ──────────────────────────────────
 *
 * 落库前那层保护的是**归属键**（掩了就追不回原单据）；
 * 这里保护的是**问责键与锚点**（掩了就追不回谁点的、点不回哪一行）。
 * 两者共同点是：**这些值不是患者明细，掩它们只会把链路弄坏**。
 */
export const OUTBOUND_FREE_TEXT_FIELDS = ['conclusion', 'suggested_action'] as const;

/** 出站自由文本字段名。 */
export type OutboundFreeTextField = (typeof OUTBOUND_FREE_TEXT_FIELDS)[number];

/**
 * 掩码出站工单里的自由文本字段。
 *
 * 返回**逐字段**的掩码结果与合并后的命中列表，
 * 便于调用方按字段来源分别记审计（`outbound.conclusion` / `outbound.suggested_action`）。
 *
 * @param request 出站工单（只读，不改原对象）
 * @returns 掩码后的工单与命中列表
 */
export function maskOutboundRequest<T extends { conclusion: string; suggested_action: string }>(
  request: T,
): { request: T; hits: MaskHit[]; byField: Record<string, MaskHit[]> } {
  const hits: MaskHit[] = [];
  const byField: Record<string, MaskHit[]> = {};
  const masked = { ...request };

  for (const field of OUTBOUND_FREE_TEXT_FIELDS) {
    const value = request[field];
    if (typeof value !== 'string' || value === '') continue;
    const result = maskText(value);
    if (result.hits.length === 0) continue;
    masked[field] = result.text;
    hits.push(...result.hits);
    byField[field] = result.hits;
  }

  return { request: masked as T, hits, byField };
}

// ── 证据行（落库前用）─────────────────────────────────────────────────────

/** 可掩码的证据行结构（与 `core/types.ts` 的 `EvidenceRef` 结构兼容）。 */
export interface MaskableEvidenceRef {
  source: string;
  locator: string;
  snippet: string;
  encoding: string;
}

/** 一次证据行掩码的结果。 */
export interface MaskedEvidenceRefs<T> {
  /** 掩码后的证据行（`locator` 与 `source` 逐字未动）。 */
  refs: T[];
  /** 命中的类别与条数。 */
  hits: MaskHit[];
}

/**
 * 掩码一组证据行：**只动 `snippet`，不动 `locator`**。
 *
 * `locator`（`文件名:行号`）是回查锚点 —— 掩码后仍要能点回原始日志的**同一行**。
 * 掩掉它，结论就再也点不回原文了。
 *
 * @param refs 证据行
 */
export function maskEvidenceRefs<T extends MaskableEvidenceRef>(
  refs: readonly T[],
): MaskedEvidenceRefs<T> {
  const hits: MaskHit[] = [];
  const masked = refs.map((ref) => {
    const result = maskText(ref.snippet);
    if (result.hits.length > 0) hits.push(...result.hits);
    return { ...ref, snippet: result.text };
  });
  return { refs: masked, hits };
}

// ── 结构化文本（JSON 叶子）──────────────────────────────────────────────

/**
 * **结构化字段名 → 掩码规则类别**。
 *
 * 自由文本里判断「这三个字是不是姓名」很难（没有通用形态），
 * 但**结构化数据里字段名已经把话说尽了**：
 * 差异清单里写着 `{"field":"patient_name","gateway":"张三"}`，
 * 这时候不需要猜 —— 字段名就是依据。
 *
 * 这条表是「按字段名判定」的单一真源，掩码与残留复检共用。
 */
export const FIELD_NAME_CATEGORIES: Readonly<Record<string, MaskCategory>> = {
  patient_name: MASK_CATEGORIES.PATIENT_NAME,
  patientname: MASK_CATEGORIES.PATIENT_NAME,
  pat_name: MASK_CATEGORIES.PATIENT_NAME,
  pname: MASK_CATEGORIES.PATIENT_NAME,
  姓名: MASK_CATEGORIES.PATIENT_NAME,
  患者姓名: MASK_CATEGORIES.PATIENT_NAME,
  病人姓名: MASK_CATEGORIES.PATIENT_NAME,
  id_card: MASK_CATEGORIES.ID_CARD,
  idcard: MASK_CATEGORIES.ID_CARD,
  身份证号: MASK_CATEGORIES.ID_CARD,
  证件号: MASK_CATEGORIES.ID_CARD,
  phone: MASK_CATEGORIES.PHONE,
  mobile: MASK_CATEGORIES.PHONE,
  手机号: MASK_CATEGORIES.PHONE,
  联系电话: MASK_CATEGORIES.PHONE,
  联系方式: MASK_CATEGORIES.PHONE,
  inpatient_no: MASK_CATEGORIES.INPATIENT_NO,
  inpatientno: MASK_CATEGORIES.INPATIENT_NO,
  住院号: MASK_CATEGORIES.INPATIENT_NO,
  bank_card: MASK_CATEGORIES.BANK_CARD,
  bankcard: MASK_CATEGORIES.BANK_CARD,
  银行卡号: MASK_CATEGORIES.BANK_CARD,
  银行卡: MASK_CATEGORIES.BANK_CARD,
};

/**
 * 「这一条记录说的是哪个字段」的提示键名。
 *
 * 差异清单长这样：`{ field: 'patient_name', gateway: '张三', his: '张三' }` ——
 * 值在 `gateway` / `his` 这两个键下，但**说的是哪个字段**写在 `field` 里。
 *
 * 这里刻意**不含** `name` / `key` 这类泛化键名：它们既可能是「字段提示」，
 * 也可能就是**数据本身**（`{"name":"张三"}` 里的值就是姓名）。
 * 宁可少认一种形态，也不把数据当成提示而放过掩码。
 */
const FIELD_HINT_KEYS: readonly string[] = [
  'field',
  'field_name',
  'fieldName',
  '字段',
  '字段名',
  '属性',
];

/** 把字段名（小写、去空白）归一成类别码；认不出来返回 undefined。 */
export function categoryOfFieldName(field: string | undefined): MaskCategory | undefined {
  if (field === undefined) return undefined;
  const key = field.trim().toLowerCase();
  if (key === '') return undefined;
  return FIELD_NAME_CATEGORIES[key];
}

/** 一次 JSON 叶子掩码的结果。 */
export interface MaskedJson {
  value: unknown;
  hits: MaskHit[];
}

/**
 * 掩码一个 JSON 结构里的**字符串叶子**。
 *
 * 为什么不能直接对 JSON 文本做整体替换：JSON 里未加引号的数字
 * （如 `{"amount":1234567890123456789}`）被换成 `*` 之后就不是合法 JSON 了。
 * 所以这里走「解析 → 逐个字符串叶子掩码 → 重新序列化」，结构永远合法。
 *
 * **按字段名判定的优先级高于通用正则**：
 * 差异清单里 `{"field":"patient_name","gateway":"张三"}` 的值是裸姓名，
 * 正则认不出来（没标签），但字段名认得出来 —— 这种情况按字段名掩。
 *
 * @param value 任意 JSON 值
 */
export function maskJsonStrings(value: unknown): MaskedJson {
  const hits: MaskHit[] = [];
  const addHit = (category: MaskCategory, count: number): void => {
    const label = MASK_RULES.find((rule) => rule.category === category)?.label ?? category;
    const current = hits.find((hit) => hit.category === category);
    if (current) current.count += count;
    else hits.push({ category, label, count });
  };

  const walk = (node: unknown, hint: MaskCategory | undefined): unknown => {
    if (typeof node === 'string') {
      if (hint !== undefined) {
        // 字段名已经说清这是什么 ⇒ 按类别掩，不靠猜。
        const masked = maskValueByCategory(node, hint);
        if (masked !== node) addHit(hint, 1);
        return masked;
      }
      const result = maskText(node);
      if (result.hits.length > 0) hits.push(...result.hits);
      return result.text;
    }
    if (Array.isArray(node)) return node.map((item) => walk(item, hint));
    if (node !== null && typeof node === 'object') {
      const entries = Object.entries(node as Record<string, unknown>);
      // 先找「这条记录说的是哪个字段」。
      let recordHint = hint;
      for (const [key, item] of entries) {
        if (!FIELD_HINT_KEYS.includes(key.toLowerCase())) continue;
        const category = categoryOfFieldName(typeof item === 'string' ? item : undefined);
        if (category !== undefined) recordHint = category;
      }
      const output: Record<string, unknown> = {};
      for (const [key, item] of entries) {
        const isHintKey = FIELD_HINT_KEYS.includes(key.toLowerCase());
        const keyCategory = categoryOfFieldName(key);
        // 提示键自己的值是**字段名**（如 `field: 'patient_name'`），不是数据 —— 不能掩。
        output[key] = walk(item, isHintKey ? undefined : (keyCategory ?? recordHint));
      }
      return output;
    }
    return node;
  };

  return { value: walk(value, undefined), hits };
}

// ── 残留复检（导出物 / 台账反查）────────────────────────────────────────

/**
 * 找出文本里**仍然以原形出现**的患者可识别明细。
 *
 * 掩码后的值形状已经被打断（`110101********8888` 不再是 18 位连续数字），
 * 所以「还能被规则匹配上」= 「这里没掩干净」。
 * 这是导出物与台账的**独立复检口径**，不需要相信写入方说自己掩过了。
 *
 * @param text 待复检文本
 */
export function scanResidualIdentifiers(text: string): MaskHit[] {
  if (text === '') return [];
  const protectedSpans = findProtectedSpans(text);
  const hits = new Map<string, MaskHit>();
  for (const rule of MASK_RULES) {
    const regex = new RegExp(rule.source, 'g');
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (overlapsProtected(match.index, match[0].length, protectedSpans)) continue;
      const current = hits.get(rule.category);
      if (current) current.count += 1;
      else hits.set(rule.category, { category: rule.category, label: rule.label, count: 1 });
    }
  }
  return [...hits.values()];
}

/**
 * 判断一段文本里是否还有**没掩干净**的患者可识别明细。
 *
 * @param text 待复检文本
 */
export function hasResidualIdentifier(text: string): boolean {
  return scanResidualIdentifiers(text).length > 0;
}

/**
 * 复检一段 JSON 文本里还有没有没掩干净的患者明细。
 *
 * 结构化数据里光看正则不够：裸姓名（`{"patient_name":"张三"}`）正则认不出来，
 * 但**字段名认得出来**。所以这里先按字段名判一遍，再对剩下的字符串走通用扫描。
 *
 * @param text JSON 文本
 */
export function scanResidualJson(text: string): MaskHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return scanResidualIdentifiers(text);
  }
  const hits = new Map<string, MaskHit>();
  const add = (hit: MaskHit): void => {
    const current = hits.get(hit.category);
    if (current) current.count += hit.count;
    else hits.set(hit.category, { ...hit });
  };

  const walk = (node: unknown, hint: MaskCategory | undefined): void => {
    if (typeof node === 'string') {
      if (hint !== undefined) {
        // 字段名说了这是患者明细，而值**仍是原形** ⇒ 没掩干净。
        const masked = maskValueByCategory(node, hint);
        if (masked === node) {
          const label = MASK_RULES.find((rule) => rule.category === hint)?.label ?? hint;
          add({ category: hint, label, count: 1 });
        }
        return;
      }
      for (const hit of scanResidualIdentifiers(node)) add(hit);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, hint);
      return;
    }
    if (node !== null && typeof node === 'object') {
      const entries = Object.entries(node as Record<string, unknown>);
      let recordHint = hint;
      for (const [key, item] of entries) {
        if (!FIELD_HINT_KEYS.includes(key.toLowerCase())) continue;
        const category = categoryOfFieldName(typeof item === 'string' ? item : undefined);
        if (category !== undefined) recordHint = category;
      }
      for (const [key, item] of entries) {
        const isHintKey = FIELD_HINT_KEYS.includes(key.toLowerCase());
        const keyCategory = categoryOfFieldName(key);
        walk(item, isHintKey ? undefined : (keyCategory ?? recordHint));
      }
    }
  };

  walk(parsed, undefined);
  return [...hits.values()];
}
