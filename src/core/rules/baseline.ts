/**
 * 规则基线（仅字典匹配 · 归因判定内核 M2 的对比基准 · 任务 20）。
 *
 * ── 这个模块是什么 ──────────────────────────────────────────────────────
 *
 * 一条**只查字典**的归属判定器：给它一条网关失败日志，它按三本字典查表，
 * 给出「挂不挂单、挂哪张」的结论，**不调用模型、不跨源拼接、不跑守门链**。
 *
 * 它**不是生产路径**，而是**对比基准**。存在的理由只有一个：
 * 让「本产品比现状好多少」这件事**可测**，而不是靠嘴说。
 *
 * 对照的现状做法就是医院信息科现在真在做的事：
 *
 *   1. 拿错误码去查《接口故障对照表》——表里有就去查单号，表里没有就不知道该查什么；
 *   2. 拿接口编码去查《接口目录》——目录里没有就不知道这个接口管哪类单据；
 *   3. 在日志里 grep 单号——grep 到几张就是几张，**不判断哪张才是**。
 *
 * ── 它与产品真实路径的差别（差别即本任务要测的东西）──────────────────────
 *
 * | 能力 | 规则基线（本模块） | 产品真实路径 |
 * |------|------------------|------------|
 * | 错误码字典 | **查不到 ⇒ 拒判** | 归因**不依赖**错误码字典（只看三元组 + 唯一单号） |
 * | 接口目录 | 查不到 ⇒ 拒判 | 目录查不到 ⇒ 事件**保留**，标 `unknown_interface` 单独计数 |
 * | 单号抽取 | 宽松（前缀 + ≥6 位数字），**整行**扫 | 严格（12–16 位）、**剔除流水号位**、认畸形与患者标识 |
 * | 多候选 | 拒判（但这是因为「字典定不了」，不是「不取最像的一个」的纪律） | 拒判（R7，多主即拒判） |
 * | 流水号可信度 | **不查** | 查（R12：形状不可信 ⇒ 拒判） |
 * | 单号种类 × 接口语义 | **不查** | 查（R13：种类不符 ⇒ 拒判） |
 * | 跨源 / 模型 / 守门链 | **无** | 有（R1–R4 守门 + 补发三闸） |
 *
 * 换句话说：**基线丢掉的每一个case，都是产品真实路径用一条规则挡住的那一次误挂。**
 * 这正是「规则先于模型」这条主张的可核对证据。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 参考实现 1：`github_ref/macro/crates/agent_runtime_protocol/src/testing.rs`
 *
 * ```rust
 * /// A direction-labelled wire test.
 * /// Outbound messages are compared using [`serde_json::Value`] equality.
 * /// ```
 *
 * —— 源产品把**同一份 transcript 在两个方向上逐条比对**，不一致时指名
 * 「哪一个方向、期望什么、实际什么」。它不比「谁更好」，只比「两边是否一致」。
 * 融合后：本模块（基线）与产品真实路径就是**同一批金标准样例的两个方向**：
 * 逐条比对，差异指名到「这条属于哪条规则、缺哪个字段、该怎么修」——
 * **本模块只负责产出方向一的答案，不负责比、不负责评**（比与评在
 * `src/core/eval/confusion-matrix.ts`）。
 *
 * 参考实现 2：`github_ref/macro/crates/agent_session/src/domain/connection/test.rs`
 *
 * ```rust
 * //! The routing rules, exercised without a socket or an actor.
 * ```
 *
 * —— 源产品把**路由规则从 socket 上摘下来单测**：规则是纯函数，
 * 「谁拥有这条应答」这件事不该依赖网络。
 * 融合后：本产品把归属规则挂在**金标准夹具**上离线跑（`tests/gold/`），
 * 同样不依赖网络与院内端点 —— 这也是「规则 + 模型」那一臂能在本轮
 * 拿到可核对数字的前提。
 *
 * ── 口径来源 ────────────────────────────────────────────────────────────
 *
 * 判定口径三档（`settled` / `orphan` / `reject`）与
 * `tests/gold/README.md` §2 一致，与 `src/core/types.ts` 的 `GoldVerdict` 逐字对齐。
 * 判定依据的编号见 `spec.md` §5（R1 / R6 / R7 / R12 / R13 / R14）。
 */

import {
  BUSINESS_KEY_PATTERNS,
  type BusinessKeyPattern,
} from '../attribution/key-extract.ts';
import {
  ERROR_CODE_SEMANTIC_MAP,
  isSemanticCode,
  normalizeErrorCode,
} from '../fingerprint/normalize.ts';
import { normalizeInterfaceCode } from '../fingerprint/interface-registry.ts';
import type { GoldVerdict } from '../types.ts';

/**
 * 规则基线采用的**宽松**单号位数下限。
 *
 * 为什么比产品真实路径（12 位）松：基线模拟的是「grep 一下看像不像单号」，
 * 它没有本院《业务单据编号规范》这张表，所以位数一松，畸形单号就会被它捞进来。
 * **这个差距本身就是产物** —— 它是 R14（畸形单号不得当归属键）存在的理由。
 */
export const BASELINE_KEY_MIN_DIGITS = 6;

/** 规则基线的判定结论。 */
export interface BaselineDecision {
  /** 判定（三档，与金标准同口径）。 */
  verdict: GoldVerdict;
  /** 归属到的业务单号（仅 `settled` 有值）。 */
  business_key: string | null;
  /** 中文理由（进误判清单）。 */
  reason: string;
  /** 命中的字典条目（错误码语义 / 接口目录条目）。 */
  basis: string[];
}

/** 规则基线的输入（一条网关失败日志）。 */
export interface BaselineInput {
  /** 接口编码。 */
  interface_code: string;
  /** 错误码（原始写法，基线自己归一）。 */
  error_code?: string | undefined;
  /** 日志原文（宽松抽键要扫全文）。 */
  snippet: string;
  /** 已登记的接口编码集合（大写）。基线只查这张表。 */
  known_interfaces: ReadonlySet<string>;
}

/**
 * 宽松单号正则：已知业务单号前缀 + ≥6 位数字。
 *
 * 与产品真实路径的差别有两处，都是**故意的**：
 *
 * 1. **位数下限 6 而非 12**：基线没有《业务单据编号规范》，
 *    所以 `JS2026`（位数不足）会被它当成单号 —— 这正是 R14 要挡的误挂。
 * 2. **扫整行而不是只扫 `biz=` 位**：基线是 grep，
 *    所以流水号位里的单号也会被它捞出来 —— 这正是 R12/R1 要挡的误挂。
 */
const LOOSE_KEY_REGEX = buildLooseKeyRegex();

/**
 * 拼宽松单号正则（每次调用新建，避免 `lastIndex` 串味）。
 *
 * @returns 宽松单号正则
 */
function buildLooseKeyRegex(): RegExp {
  const prefixes = BUSINESS_KEY_PATTERNS.map((pattern) => pattern.prefix).join('|');
  return new RegExp(
    `(?<![A-Z0-9])(${prefixes})\\d{${BASELINE_KEY_MIN_DIGITS},}(?![0-9])`,
    'gi',
  );
}

/**
 * 宽松抽单号（扫全文、去重、保持首次出现顺序）。
 *
 * @param text 日志原文
 * @returns 抽到的单号（大写）
 */
export function baselineExtractKeys(text: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const regex = new RegExp(LOOSE_KEY_REGEX.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const value = match[0].toUpperCase();
    if (seen.has(value)) continue;
    seen.add(value);
    keys.push(value);
  }
  return keys;
}

/**
 * 判断一个错误码**在本院字典里**。
 *
 * 字典 = `src/core/fingerprint/normalize.ts` 的语义码表
 * （`ERROR_CODE_SEMANTIC_MAP` 的值域：`DB-UNREACHABLE` / `HTTP-SERVER-ERROR` …）。
 *
 * 归一后落在值域里 ⇒ 字典里有这一类失败 ⇒ 基线知道该怎么查；
 * 落在外面 ⇒ 字典里没有 ⇒ 基线**不知道这类失败影响哪张单** ⇒ 拒判。
 *
 * @param error_code 原始错误码
 * @returns 字典命中情况
 */
export function baselineLookupErrorCode(
  error_code: string | undefined,
): { hit: boolean; normalized: string; semantic: string | undefined } {
  const normalized = normalizeErrorCode(error_code);
  const semantic = ERROR_CODE_SEMANTIC_MAP[normalized];
  if (semantic !== undefined) {
    return { hit: true, normalized, semantic };
  }
  return { hit: isSemanticCode(normalized), normalized, semantic: undefined };
}

/**
 * 规则基线判定：**只查字典**。
 *
 * 判定顺序（与产品的真实路径**故意不同**，差别即被测对象）：
 *
 * 1. 错误码查《错误码字典》：**查不到 ⇒ 拒判**（字典里没有这类失败，判不了）；
 * 2. 接口编码查《接口目录》：**查不到 ⇒ 拒判**（不知道这个接口管哪类单据）；
 * 3. 在日志全文里宽松抽单号：
 *    - 0 个 ⇒ 无主（orphan）；
 *    - ≥2 个 ⇒ 拒判（字典匹配定不了挂哪张）；
 *    - 恰好 1 个 ⇒ 归属成立（settled）。
 *
 * 它**不查**：流水号可信度、单号种类 × 接口语义、畸形单号、患者标识、
 * 跨源证据、模型结论、硬规则守门。
 *
 * @param input 基线输入
 * @returns 判定结论
 */
export function baselineAttribute(input: BaselineInput): BaselineDecision {
  const basis: string[] = [];

  // ① 错误码字典
  const code = baselineLookupErrorCode(input.error_code);
  if (!code.hit) {
    const shown = (input.error_code ?? '').trim() || '(空)';
    return {
      verdict: 'reject',
      business_key: null,
      reason: `错误码 ${shown}（归一后 ${code.normalized || '(空)'}）不在本院错误码字典里：字典匹配判不了这类失败影响哪张单`,
      basis,
    };
  }
  basis.push(`错误码字典：${code.normalized} → ${code.semantic ?? code.normalized}`);

  // ② 接口目录
  const iface = normalizeInterfaceCode(input.interface_code);
  if (!input.known_interfaces.has(iface)) {
    return {
      verdict: 'reject',
      business_key: null,
      reason: `接口编码 ${iface || '(空)'} 未登记在接口目录里：不知道这个接口管哪类单据，字典匹配判不了`,
      basis,
    };
  }
  basis.push(`接口目录：${iface}`);

  // ③ 宽松抽单号（扫全文）
  const keys = baselineExtractKeys(input.snippet);
  if (keys.length === 0) {
    return {
      verdict: 'orphan',
      business_key: null,
      reason: '日志里抽不到业务单号：无主事件',
      basis,
    };
  }
  if (keys.length > 1) {
    return {
      verdict: 'reject',
      business_key: null,
      reason: `抽到 ${keys.length} 个候选单号（${keys.join('、')}）：字典匹配定不了挂哪张`,
      basis,
    };
  }
  return {
    verdict: 'settled',
    business_key: keys[0] as string,
    reason: `抽到唯一候选单号 ${keys[0]}：按字典匹配归属成立`,
    basis,
  };
}

/**
 * 基线用的业务单号前缀表（导出以便测试与报告引用）。
 */
export const BASELINE_KEY_PREFIXES: readonly string[] = BUSINESS_KEY_PATTERNS.map(
  (pattern: BusinessKeyPattern) => pattern.prefix,
);
