/**
 * 未知错误码零样本归类（核心差异化模块 M2 · 任务 22）。
 *
 * ── 这个模块解决什么 ──────────────────────────────────────────────────
 *
 * 本院的《接口故障对照表》（错误码字典）是**有限且每天在长**的：
 * 厂商改一个错误码、换一个中间件、新上个接口，都会冒出一个字典里没有的码。
 * 值班工程师碰到字典外的码，现在只能：翻日志 → 猜接口 → 问厂商。
 * 一个码问一次厂商要等半天，一个晚上冒三个码，这事就压不住了。
 *
 * 本模块把这件事变成一条**可核对的三步链路**：
 *
 * ```
 *   未知错误码
 *      │
 *      ├─ ① 接口目录检索 ──► 语义范围（这条接口归哪类业务、哪个系统、谁负责）
 *      │
 *      ├─ ② 历史相似错误检索 ──► 候选集合（历史上像它的那些错，各归哪类）
 *      │
 *      └─ ③ 模型在候选集合内归类 ──► **建议**（带相似样本引用，可点回原始日志行）
 * ```
 *
 * ── 三条纪律 ──────────────────────────────────────────────────────────
 *
 * 1. **输出是「建议」，不是事实**。归类结果永远带 `suggestion: true`，
 *    未经人工确认**不改写错误码字典**，也不进事件判定 —— 归因结论照旧由
 *    确定性内核给出（R6 / R7 / R25），模型在归因这一项上无权改写。
 * 2. **相似样本不足 ⇒ 转人工，不硬归类**。候选检索不到足够像的样本时，
 *    连模型都不调（调了也是让模型在空气里分类），直接进「待人工」。
 * 3. **模型只能在候选集合内选**。模型给出候选集合之外的类别 ⇒ 拒答转人工；
 *    引用了不存在的相似样本编号 ⇒ 拒答转人工。
 *    与 R6 / R16 / R18 同一条纪律：**不取「最像的一个」**。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/services/agent_harness_service/src/agent_runtime_directory.rs`
 *
 * ```rust
 * /// Resolves fixed system profiles first, then user/team agent configuration.
 * async fn runtime_for(&self, bot_id: BotId) -> Result<Option<AgentRuntimeConfig>> {
 *     if let Some((_, runtime)) = self.fixed.iter().find(|(fixed, _)| *fixed == bot_id) {
 *         return Ok(Some(runtime.clone()));
 *     }
 *     let agent = self.repo.get_agent(bot_id).await?;
 *     Ok(agent.filter(...).map(...))
 * }
 * ```
 *
 * —— 源产品**先查固定档**（查得到就返回，根本不碰后面的库），
 * **查不到才去查用户配置**，**查不到就返回 `None`**（不是造一个出来）。
 * 融合后：
 * - 「先查固定档」⇒ **字典内的码走短路**（不检索、不调模型）；
 * - 「查不到才查用户配置」⇒ 字典外的码才走「检索相似历史 → 模型在候选集内归类」；
 * - 「查不到就返回 `None`」⇒ 相似样本不足 ⇒ 返回「不知道」（转人工），**不硬归类**。
 *
 * 参考实现：`github_ref/macro/crates/agent/src/model/mod.rs` L1-3
 * （「Model routing takes a string and returns the appropriate client」）
 * —— 模型按**名字**路由到对应客户端，不在名字集合之外自造一个。
 * 融合后：模型只在**本产品算出来的候选类别集合**里按类别码选一个。
 *
 * ── 与既有口径的关系 ──────────────────────────────────────────────────
 *
 * - 错误码统一口径（N1–N6）仍由 `src/core/fingerprint/normalize.ts` 负责，
 *   本模块**只消费**归一结果，不重写归一规则；
 * - 候选类别的取值域 = 既有语义码表（`ERROR_CODE_SEMANTIC_MAP`）的值域 ——
 *   **不另起一套分类**，否则同一个码在两处会归到两个类；
 * - 人工确认后的归类写进**候选字典**（台账 `error_code_candidates` 表），
 *   **不写进 `ERROR_CODE_SEMANTIC_MAP`** —— 那张表参与事件指纹材料计算
 *   （N6 语义折叠），改了会让历史事件的指纹对不上。
 */

import {
  ERROR_CODE_SEMANTIC_MAP,
  isSemanticCode,
  normalizeErrorCode,
} from '../fingerprint/normalize.ts';
import type { InterfaceEntry, InterfaceRegistry } from '../fingerprint/interface-registry.ts';
import { ModelGateway } from '../model/gateway.ts';
import type { DegradeReason } from '../rules/degrade.ts';
import {
  UNDECIDED_CATEGORY,
  type ClassifyCandidate,
  type ClassifySample,
} from '../model/prompts/error-classify.ts';

// ── 分类字典（本院自建 · 源产品无）──────────────────────────────────────

/**
 * 一个故障类别。
 *
 * `scopes` 是这个类别**适用的语义范围**：接口目录给出接口的语义范围后，
 * 候选集合按范围收窄（打印接口不会归到「数据库对象缺失」）。
 */
export interface ErrorCategory {
  /** 类别码。与语义码表的值域逐字一致（`DB-UNREACHABLE` 等）。 */
  code: string;
  /** 中文名。界面上给值班工程师看。 */
  label: string;
  /** 一句话说明。 */
  description: string;
  /** 适用的语义范围。空数组 = 不限。 */
  scopes: string[];
}

/**
 * 故障类别表（候选集合的来源）。
 *
 * **取值域必须覆盖 `ERROR_CODE_SEMANTIC_MAP` 的全部值域** ——
 * 否则归一后的码会落到「有语义码但没有类别」的空洞里。
 * 单测里有这一条断言。
 */
export const ERROR_CATEGORIES: readonly ErrorCategory[] = [
  {
    code: 'DB-UNREACHABLE',
    label: '数据库不可达',
    description: '连不上目标库：监听器没起、网络不通、地址写错。',
    scopes: ['数据接口', '批量', '报文', '护理'],
  },
  {
    code: 'DB-OBJECT-MISSING',
    label: '数据库对象缺失',
    description: '表、视图或存储过程不存在：对象被删或名字写错。',
    scopes: ['数据接口', '批量', '报文'],
  },
  {
    code: 'DB-INVALID-CURSOR',
    label: '游标失效',
    description: '游标已被关闭或失效，通常是长事务被中断。',
    scopes: ['数据接口', '批量'],
  },
  {
    code: 'DB-INVALID-NUMBER',
    label: '数值无效',
    description: '报文里的数字转不成数：格式错、超长、越界。',
    scopes: ['数据接口', '批量', '报文'],
  },
  {
    code: 'DB-CURSOR-CLOSED',
    label: '游标已关闭',
    description: '游标在遍历途中被关闭，取数被截断。',
    scopes: ['数据接口', '批量'],
  },
  {
    code: 'HTTP-SERVER-ERROR',
    label: '对端服务端错误',
    description: '对端回了 5xx：对端服务异常或正在重启。',
    scopes: ['数据接口', '批量', '设备', '打印', '报文', '护理'],
  },
  {
    code: 'HTTP-CLIENT-ERROR',
    label: '对端拒绝请求',
    description: '对端回了 4xx：报文不合规、路径不对、参数缺失。',
    scopes: ['数据接口', '批量', '设备', '打印', '报文', '护理'],
  },
  {
    code: 'NET-TIMEOUT',
    label: '网络超时',
    description: '等不到应答：链路慢、对端不响应。',
    scopes: ['数据接口', '批量', '设备', '打印', '报文', '护理'],
  },
  {
    code: 'NET-UNREACHABLE',
    label: '网络不可达',
    description: '网络层就断了：主机不可达、路由不通。',
    scopes: ['数据接口', '批量', '设备', '打印', '报文', '护理'],
  },
  {
    code: 'NET-RESET',
    label: '连接被重置',
    description: '连接被对端或中间设备强行断开。',
    scopes: ['数据接口', '批量', '设备'],
  },
  {
    code: 'AUTH-FAILED',
    label: '鉴权失败',
    description: '账号、口令、权限或证书被拒。',
    scopes: ['数据接口', '批量', '设备', '打印', '报文', '护理'],
  },
  {
    code: 'DEVICE-OFFLINE',
    label: '设备离线',
    description: '自助机等硬件掉线、网络不通。',
    scopes: ['设备', '打印'],
  },
  {
    code: 'DEVICE-NOT-READY',
    label: '设备未就绪',
    description: '设备在但不接活：缺纸、卡纸、忙。',
    scopes: ['设备', '打印'],
  },
] as const;

/** 类别表按类别码索引。 */
const CATEGORY_BY_CODE = new Map(ERROR_CATEGORIES.map((c) => [c.code, c]));

/**
 * 查一个类别码。
 *
 * @param code 类别码
 */
export function lookupErrorCategory(code: string): ErrorCategory | undefined {
  return CATEGORY_BY_CODE.get(code);
}

/**
 * 按语义范围收窄候选类别。
 *
 * 范围**收窄不了时退回全集**（并由调用方记一笔）——
 * 宁可多给几个候选，不可因为范围没登记就把候选清空（清空 = 直接转人工 = 白查一遍）。
 *
 * @param scope 语义范围（来自接口目录）
 */
export function categoriesForScope(scope: string | undefined): {
  categories: ErrorCategory[];
  /** 是否因为范围收窄过（false = 用了全集）。 */
  narrowed: boolean;
} {
  if (!scope) return { categories: [...ERROR_CATEGORIES], narrowed: false };
  const matched = ERROR_CATEGORIES.filter(
    (category) => category.scopes.length === 0 || category.scopes.includes(scope),
  );
  if (matched.length === 0) return { categories: [...ERROR_CATEGORIES], narrowed: false };
  return { categories: matched, narrowed: true };
}

// ── 转人工原因码 ───────────────────────────────────────────────────────

/** 零样本归类转人工的原因码。 */
export const ZERO_SHOT_REASONS = {
  /** 相似历史样本不足：检索不到足够像的样本，不硬归类。 */
  INSUFFICIENT_SIMILAR_SAMPLES: 'INSUFFICIENT_SIMILAR_SAMPLES',
  /** 模型不可达（超时 / 5xx / 凭据无效 / 结构不合法重试后仍不合法）。 */
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
  /** 模型给的类别不在候选集合内。 */
  CATEGORY_OUT_OF_RANGE: 'CATEGORY_OUT_OF_RANGE',
  /** 模型明说判不出来（`undecided`）。 */
  MODEL_UNDECIDED: 'MODEL_UNDECIDED',
  /** 模型引用了不存在的相似样本编号。 */
  EVIDENCE_REF_UNKNOWN: 'EVIDENCE_REF_UNKNOWN',
  /** 没配模型端点（凭据位缺失）。 */
  MODEL_NOT_CONFIGURED: 'MODEL_NOT_CONFIGURED',
} as const;

export type ZeroShotReason =
  (typeof ZERO_SHOT_REASONS)[keyof typeof ZERO_SHOT_REASONS];

// ── 相似度 ─────────────────────────────────────────────────────────────

/**
 * 归一化文本：统一大写、非字母数字一律折成空格、压缩连续空格。
 *
 * 中文按字处理（不切词）—— 错误日志里的中文短语很短，
 * 切词反而会把「连接被拒」和「被拒连接」判成不像。
 */
function normalizeForSimilarity(text: string): string {
  return text
    .toUpperCase()
    .replace(/[^0-9A-Z一-鿿]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** 字符二元组计数。 */
function bigramCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (text.length < 2) {
    if (text.length === 1) counts.set(text, 1);
    return counts;
  }
  for (let i = 0; i + 1 < text.length; i += 1) {
    const gram = text.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

/**
 * Dice 系数（字符二元组）。
 *
 * 选它而不是编辑距离：网关日志的错误文案每天在变（「连接被拒」/「拒绝连接」/「目标库连不上」），
 * 二元组对语序变化不敏感，而编辑距离对语序极其敏感。
 *
 * @param a 文本 A
 * @param b 文本 B
 */
export function diceSimilarity(a: string, b: string): number {
  const left = normalizeForSimilarity(a);
  const right = normalizeForSimilarity(b);
  if (left === '' || right === '') return 0;
  if (left === right) return 1;

  const countsA = bigramCounts(left);
  const countsB = bigramCounts(right);

  let overlap = 0;
  for (const [gram, count] of countsA) {
    const other = countsB.get(gram);
    if (other === undefined) continue;
    overlap += Math.min(count, other);
  }

  let totalA = 0;
  for (const count of countsA.values()) totalA += count;
  let totalB = 0;
  for (const count of countsB.values()) totalB += count;

  if (totalA + totalB === 0) return 0;
  return (2 * overlap) / (totalA + totalB);
}

/**
 * 两条历史/当前错误之间的相似度。
 *
 * **错误码占权重小、正文占权重大**：错误码常常是全新的（`ORA-20001`），
 * 真正说明问题的是正文措辞（「目标库连接被拒」）。
 *
 * @param codeA 错误码 A
 * @param textA 正文 A
 * @param codeB 错误码 B
 * @param textB 正文 B
 * @param codeWeight 错误码权重（默认 0.35，正文占 0.65）
 */
export function errorSimilarity(
  codeA: string,
  textA: string,
  codeB: string,
  textB: string,
  codeWeight = 0.35,
): number {
  const codeScore = diceSimilarity(codeA, codeB);
  const textScore = diceSimilarity(textA, textB);
  const weight = Math.min(1, Math.max(0, codeWeight));
  return weight * codeScore + (1 - weight) * textScore;
}

// ── 历史相似样本 ───────────────────────────────────────────────────────

/** 一条历史相似错误样本。 */
export interface HistoricalErrorSample {
  /** 统一口径后的错误码。 */
  code: string;
  /** 该样本所属类别。 */
  category: string;
  /** 接口编码。 */
  interface_code: string;
  /** 日志正文。 */
  text: string;
  /** 证据定位串（`文件名:行号`）—— 点回原始日志行用。 */
  locator: string;
  /** 发生时间。 */
  occurred_at: string;
}

/** 带编号与相似度的相似样本。 */
export interface SimilarSample extends HistoricalErrorSample {
  /** 样本编号（`S1` / `S2` …）。模型引用的是这个编号。 */
  id: string;
  /** 相似度（0–1）。 */
  score: number;
}

/**
 * 从台账事件里攒出「历史相似错误」样本。
 *
 * **只收字典内的码**（或人工确认过的候选码）—— 字典外的码本身还没有类别，
 * 拿它当「历史样本」等于拿不知道答案的题去考模型。
 *
 * @param events 台账事件行
 * @param refs 证据行行
 * @param confirmed 已确认的错误码候选叠加层（码 → 类别）
 */
export function buildHistorySamples(
  events: readonly {
    event_fp: string;
    interface_code: string;
    error_code: string | null;
    occurred_at: string;
  }[],
  refs: readonly { event_fp: string; locator: string; snippet: string }[],
  confirmed: ReadonlyMap<string, string> = new Map(),
): HistoricalErrorSample[] {
  const textByEvent = new Map<string, { locator: string; snippet: string }[]>();
  for (const ref of refs) {
    const list = textByEvent.get(ref.event_fp) ?? [];
    list.push({ locator: ref.locator, snippet: ref.snippet });
    textByEvent.set(ref.event_fp, list);
  }

  const samples: HistoricalErrorSample[] = [];
  for (const event of events) {
    if (!event.error_code) continue;
    const normalized = normalizeErrorCode(event.error_code);
    const category = confirmed.get(normalized) ?? (isSemanticCode(normalized) ? normalized : undefined);
    if (category === undefined) continue;

    const evidence = textByEvent.get(event.event_fp) ?? [];
    const first = evidence[0];
    if (!first) continue;

    samples.push({
      code: normalized,
      category,
      interface_code: event.interface_code,
      text: first.snippet,
      locator: first.locator,
      occurred_at: event.occurred_at,
    });
  }
  return samples;
}

/**
 * 检索相似历史样本。
 *
 * @param code 本次错误码
 * @param text 本次日志正文
 * @param samples 历史样本
 * @param options `min_score` / `max_samples`
 */
export function findSimilarSamples(
  code: string,
  text: string,
  samples: readonly HistoricalErrorSample[],
  options: { min_score?: number; max_samples?: number } = {},
): SimilarSample[] {
  const minScore = options.min_score ?? 0.3;
  const maxSamples = options.max_samples ?? 5;

  const scored = samples
    .map((sample) => ({
      sample,
      score: errorSimilarity(code, text, sample.code, sample.text),
    }))
    .filter((item) => item.score >= minScore)
    .sort((a, b) => b.score - a.score || a.sample.locator.localeCompare(b.sample.locator))
    .slice(0, maxSamples);

  return scored.map((item, index) => ({
    ...item.sample,
    id: `S${index + 1}`,
    score: Number(item.score.toFixed(4)),
  }));
}

// ── 分类器 ─────────────────────────────────────────────────────────────

/** 零样本归类的参数。 */
export interface ZeroShotConfig {
  /** 相似样本条数下限。低于此值 ⇒ 转人工，不调模型。 */
  min_similar_samples: number;
  /** 相似度门槛。 */
  min_score: number;
  /** 参与比对的样本上限。 */
  max_samples: number;
  /** 候选类别上限。 */
  max_candidates: number;
  /** 错误码在相似度里的权重（正文占其余）。 */
  code_weight: number;
}

/** 默认参数。 */
export const DEFAULT_ZERO_SHOT_CONFIG: ZeroShotConfig = {
  min_similar_samples: 2,
  min_score: 0.3,
  max_samples: 5,
  max_candidates: 4,
  code_weight: 0.35,
};

/** 分类器的可注入依赖。 */
export interface ZeroShotClassifierDeps {
  /** 接口目录（提供语义范围）。 */
  registry: InterfaceRegistry;
  /** 模型网关。**不给 ⇒ 全部转人工**（没有模型就没有归类结论）。 */
  gateway?: ModelGateway | undefined;
  /** 参数覆盖。 */
  config?: Partial<ZeroShotConfig> | undefined;
  /** 已确认的错误码候选叠加层（码 → 类别）。 */
  confirmed?: ReadonlyMap<string, string> | undefined;
}

/** 一次归类的输入。 */
export interface ZeroShotInput {
  /** 原始错误码。 */
  code: string;
  /** 接口编码。 */
  interface_code: string;
  /** 日志正文。 */
  text: string;
  /** 事件指纹（用于落台账时定位事件）。 */
  event_fp?: string | undefined;
  /** 证据定位串。 */
  evidence_locator?: string | undefined;
  /** 发生时间。 */
  occurred_at?: string | undefined;
}

/** 一个候选类别在结论里的样子。 */
export interface ZeroShotCandidate {
  /** 类别码。 */
  code: string;
  /** 中文名。 */
  label: string;
  /** 命中该类别的相似样本条数。 */
  sample_count: number;
  /** 该类别下最高的相似度。 */
  best_score: number;
}

/** 一次归类的结论。 */
export interface ZeroShotOutcome {
  /**
   * 结论档位：
   * - `known` —— 字典内已有（或人工已确认），直接给出类别，**不调模型**；
   * - `suggested` —— 给出**建议**类别（带相似样本引用），待人工确认；
   * - `needs_manual` —— 转人工，不硬归类。
   */
  status: 'known' | 'suggested' | 'needs_manual';
  /** 原始错误码。 */
  raw_code: string;
  /** 统一口径后的错误码。 */
  normalized_code: string;
  /** 接口编码。 */
  interface_code: string;
  /** 接口是否已登记在接口目录里。 */
  interface_known: boolean;
  /** 接口名称。 */
  interface_name?: string | undefined;
  /** 接口归属系统。 */
  interface_system?: string | undefined;
  /** 责任岗位。 */
  interface_owner?: string | undefined;
  /** 语义范围（接口未登记时为空）。 */
  scope?: string | undefined;
  /** 候选集合是否按语义范围收窄过。 */
  scope_narrowed: boolean;
  /** 候选类别集合。 */
  candidate_categories: ZeroShotCandidate[];
  /** 相似样本（带编号与定位串）。 */
  similar_samples: SimilarSample[];
  /** 建议类别（`suggested` 时非空）。 */
  category?: string | undefined;
  /** 建议类别的中文名。 */
  category_label?: string | undefined;
  /** 置信度（0–1）。 */
  confidence?: number | undefined;
  /** 模型引用的相似样本编号。 */
  evidence_refs: string[];
  /** 中文说明（为什么给出这个结论 / 为什么转人工）。 */
  reason: string;
  /** 恒为 `true`：这是**建议**，不是事实。 */
  suggestion: true;
  /** 是否已被人确认（`confirmed` 档为 `true`）。 */
  confirmed: boolean;
  /** 类别来源：字典 / 人工确认的候选 / 模型建议。 */
  category_source?: 'dictionary' | 'confirmed_candidate' | 'model_suggestion' | undefined;
  /** 转人工原因码。 */
  manual_reason?: ZeroShotReason | undefined;
  /** 模型降级原因。 */
  degrade_reason?: DegradeReason | undefined;
}

/**
 * 未知错误码零样本归类器。
 *
 * 用法：
 *
 * ```ts
 * const classifier = new ZeroShotClassifier({ registry, gateway });
 * const outcome = await classifier.classify({
 *   code: 'ORA-20001',
 *   interface_code: 'IF_SETTLE_UPLOAD',
 *   text: '目标库连接被拒',
 * });
 * ```
 */
export class ZeroShotClassifier {
  private readonly registry: InterfaceRegistry;
  private readonly gateway: ModelGateway | undefined;
  private readonly config: ZeroShotConfig;
  private readonly confirmed: ReadonlyMap<string, string>;

  constructor(deps: ZeroShotClassifierDeps) {
    this.registry = deps.registry;
    this.gateway = deps.gateway;
    this.config = { ...DEFAULT_ZERO_SHOT_CONFIG, ...(deps.config ?? {}) };
    this.confirmed = deps.confirmed ?? new Map<string, string>();
  }

  /**
   * 归类一个错误码。
   *
   * @param input 归类输入
   * @param samples 历史相似样本
   */
  async classify(
    input: ZeroShotInput,
    samples: readonly HistoricalErrorSample[],
  ): Promise<ZeroShotOutcome> {
    const normalized = normalizeErrorCode(input.code);
    const lookup = this.registry.lookup(input.interface_code);
    const entry: InterfaceEntry | undefined = lookup.known ? lookup.entry : undefined;
    const scope = entry?.scope;

    // ── 短路一：字典内已有该码（源产品「先查固定档」）──────────────────
    if (isSemanticCode(normalized)) {
      const category = lookupErrorCategory(normalized);
      return this.knownOutcome(input, normalized, {
        category: normalized,
        label: category?.label ?? normalized,
        source: 'dictionary',
        reason: '错误码字典内已有该码（统一口径后即语义码），无需归类',
      });
    }

    // ── 短路二：人工已确认过的候选码（沉淀生效）────────────────────────
    const confirmedCategory = this.confirmed.get(normalized);
    if (confirmedCategory !== undefined) {
      const category = lookupErrorCategory(confirmedCategory);
      return this.knownOutcome(input, normalized, {
        category: confirmedCategory,
        label: category?.label ?? confirmedCategory,
        source: 'confirmed_candidate',
        reason: `该码已由人工确认归入「${category?.label ?? confirmedCategory}」（沉淀候选字典），直接采用`,
      });
    }

    // ── 第一步：接口目录检索拿语义范围 ────────────────────────────────
    const scoped = categoriesForScope(scope);

    // ── 第二步：历史相似错误检索，形成候选集 ──────────────────────────
    const similar = findSimilarSamples(normalized, input.text, samples, {
      min_score: this.config.min_score,
      max_samples: this.config.max_samples,
    });

    const candidateCategories = this.collectCandidates(similar, scoped.categories);

    // 相似样本不足 ⇒ 转人工，**不调模型**（在空气里分类没有意义）。
    if (similar.length < this.config.min_similar_samples) {
      return {
        ...this.baseOutcome(input, normalized, lookup, scope, scoped.narrowed),
        candidate_categories: candidateCategories,
        similar_samples: similar,
        status: 'needs_manual',
        evidence_refs: [],
        reason: `相似历史样本只有 ${similar.length} 条（门槛 ${this.config.min_similar_samples} 条），判不出类别，转人工`,
        manual_reason: ZERO_SHOT_REASONS.INSUFFICIENT_SIMILAR_SAMPLES,
      };
    }

    // 候选集合为空 ⇒ 同样转人工。
    if (candidateCategories.length === 0) {
      return {
        ...this.baseOutcome(input, normalized, lookup, scope, scoped.narrowed),
        candidate_categories: candidateCategories,
        similar_samples: similar,
        status: 'needs_manual',
        evidence_refs: [],
        reason: '相似样本没能落进任何已知类别，候选集合为空，转人工',
        manual_reason: ZERO_SHOT_REASONS.INSUFFICIENT_SIMILAR_SAMPLES,
      };
    }

    // 没配模型端点 ⇒ 转人工（凭据位缺失就明确说缺，不静默用规则硬猜）。
    if (this.gateway === undefined) {
      return {
        ...this.baseOutcome(input, normalized, lookup, scope, scoped.narrowed),
        candidate_categories: candidateCategories,
        similar_samples: similar,
        status: 'needs_manual',
        evidence_refs: [],
        reason: '未配置模型端点，无法在候选集合内归类，转人工',
        manual_reason: ZERO_SHOT_REASONS.MODEL_NOT_CONFIGURED,
      };
    }

    // ── 第三步：模型在候选集合内归类 ──────────────────────────────────
    const candidates: ClassifyCandidate[] = candidateCategories.map((item) => {
      const category = lookupErrorCategory(item.code);
      return {
        category: item.code,
        label: item.label,
        description: category?.description ?? '',
        scopes: category?.scopes ?? [],
      };
    });
    const classifiableSamples: ClassifySample[] = similar.map((sample) => ({
      id: sample.id,
      code: sample.code,
      category: sample.category,
      score: sample.score,
      locator: sample.locator,
      text: sample.text,
    }));

    const outcome = await this.gateway.classify({
      raw_code: input.code,
      normalized_code: normalized,
      interface_code: input.interface_code,
      interface_name: entry?.name,
      interface_system: entry?.system,
      interface_direction: entry?.direction,
      interface_owner: entry?.owner,
      scope,
      message: input.text,
      candidates,
      samples: classifiableSamples,
    });

    const base = this.baseOutcome(input, normalized, lookup, scope, scoped.narrowed);

    if (outcome.status === 'degraded') {
      return {
        ...base,
        candidate_categories: candidateCategories,
        similar_samples: similar,
        status: 'needs_manual',
        evidence_refs: [],
        reason: `模型不可用（${outcome.degrade_reason ?? '未知原因'}）：${outcome.degrade_detail ?? ''}。转人工，不硬归类`,
        manual_reason: ZERO_SHOT_REASONS.MODEL_UNAVAILABLE,
        degrade_reason: outcome.degrade_reason,
      };
    }

    const classification = outcome.classification;
    if (classification === undefined) {
      return {
        ...base,
        candidate_categories: candidateCategories,
        similar_samples: similar,
        status: 'needs_manual',
        evidence_refs: [],
        reason: '模型没有给出结构合规的归类结论，转人工',
        manual_reason: ZERO_SHOT_REASONS.MODEL_UNAVAILABLE,
      };
    }

    // 业务闸门一：模型明说判不出来（`undecided` 是**合法答案**，先于越界判定）。
    if (classification.category === UNDECIDED_CATEGORY) {
      return {
        ...base,
        candidate_categories: candidateCategories,
        similar_samples: similar,
        status: 'needs_manual',
        evidence_refs: [],
        reason: `模型判不出来（${classification.reason || '未给说明'}），转人工`,
        manual_reason: ZERO_SHOT_REASONS.MODEL_UNDECIDED,
      };
    }

    // 业务闸门二：类别必须在候选集合内。
    if (!candidateCategories.some((item) => item.code === classification.category)) {
      return {
        ...base,
        candidate_categories: candidateCategories,
        similar_samples: similar,
        status: 'needs_manual',
        evidence_refs: [],
        reason: `模型给的类别「${classification.category}」不在候选集合内，拒绝采信，转人工`,
        manual_reason: ZERO_SHOT_REASONS.CATEGORY_OUT_OF_RANGE,
      };
    }

    // 业务闸门三：引用的相似样本编号必须真实存在。
    const knownIds = new Set(classifiableSamples.map((sample) => sample.id));
    const unknownRefs = classification.evidence_refs.filter((ref) => !knownIds.has(ref));
    if (unknownRefs.length > 0) {
      return {
        ...base,
        candidate_categories: candidateCategories,
        similar_samples: similar,
        status: 'needs_manual',
        evidence_refs: [],
        reason: `模型引用了不存在的相似样本编号（${unknownRefs.join('、')}），拒绝采信，转人工`,
        manual_reason: ZERO_SHOT_REASONS.EVIDENCE_REF_UNKNOWN,
      };
    }

    const chosen = candidateCategories.find((item) => item.code === classification.category);
    return {
      ...base,
      candidate_categories: candidateCategories,
      similar_samples: similar,
      status: 'suggested',
      category: classification.category,
      category_label: chosen?.label ?? classification.category,
      confidence: classification.confidence,
      evidence_refs: classification.evidence_refs,
      reason: classification.reason || '模型在候选集合内给出归类建议',
      category_source: 'model_suggestion',
    };
  }

  /**
   * 汇总候选类别：按命中样本数与最高相似度排序，取前 N 个。
   */
  private collectCandidates(
    similar: readonly SimilarSample[],
    scopedCategories: readonly ErrorCategory[],
  ): ZeroShotCandidate[] {
    const allowed = new Set(scopedCategories.map((category) => category.code));
    const buckets = new Map<string, { count: number; best: number }>();
    for (const sample of similar) {
      if (!allowed.has(sample.category)) continue;
      const bucket = buckets.get(sample.category) ?? { count: 0, best: 0 };
      bucket.count += 1;
      bucket.best = Math.max(bucket.best, sample.score);
      buckets.set(sample.category, bucket);
    }
    return [...buckets.entries()]
      .sort((a, b) => b[1].best - a[1].best || b[1].count - a[1].count || a[0].localeCompare(b[0]))
      .slice(0, this.config.max_candidates)
      .map(([code, bucket]) => ({
        code,
        label: lookupErrorCategory(code)?.label ?? code,
        sample_count: bucket.count,
        best_score: bucket.best,
      }));
  }

  /** 结论的公共字段。 */
  private baseOutcome(
    input: ZeroShotInput,
    normalized: string,
    lookup: ReturnType<InterfaceRegistry['lookup']>,
    scope: string | undefined,
    scopeNarrowed: boolean,
  ): Omit<ZeroShotOutcome, 'status' | 'evidence_refs' | 'reason'> {
    return {
      raw_code: input.code,
      normalized_code: normalized,
      interface_code: input.interface_code,
      interface_known: lookup.known,
      interface_name: lookup.known ? lookup.entry.name : undefined,
      interface_system: lookup.known ? lookup.entry.system : undefined,
      interface_owner: lookup.known ? lookup.entry.owner : undefined,
      scope,
      scope_narrowed: scopeNarrowed,
      candidate_categories: [],
      similar_samples: [],
      suggestion: true,
      confirmed: false,
    };
  }

  /** 「字典内已有 / 已确认」的短路结论。 */
  private knownOutcome(
    input: ZeroShotInput,
    normalized: string,
    detail: {
      category: string;
      label: string;
      source: 'dictionary' | 'confirmed_candidate';
      reason: string;
    },
  ): ZeroShotOutcome {
    const lookup = this.registry.lookup(input.interface_code);
    const scoped = categoriesForScope(lookup.known ? lookup.entry.scope : undefined);
    return {
      ...this.baseOutcome(input, normalized, lookup, lookup.known ? lookup.entry.scope : undefined, scoped.narrowed),
      status: 'known',
      category: detail.category,
      category_label: detail.label,
      confidence: 1,
      evidence_refs: [],
      reason: detail.reason,
      confirmed: detail.source === 'confirmed_candidate',
      category_source: detail.source,
    };
  }
}

/**
 * 语义码表的值域（供测试断言「候选类别表覆盖全部语义码」）。
 *
 * @returns 语义码集合
 */
export function semanticCodeDomain(): string[] {
  return [...new Set(Object.values(ERROR_CODE_SEMANTIC_MAP))].sort();
}
