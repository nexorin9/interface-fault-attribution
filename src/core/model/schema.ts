/**
 * 结论 schema（归因判定内核 M2 · 任务 17 建立 · **任务 23 强约束 + 逐条拒答**）。
 *
 * ── 为什么要有这一层 ──────────────────────────────────────────────────
 *
 * 模型返回的正文是**一段文本**。这段文本要被机器消费 —— 要落台账、
 * 要进影响面清单、最后要写进院内工单。中间不能有任何一步靠人眼去读。
 *
 * 所以模型输出必须先过 schema。任务 23 把约束从「整份对不对」加到
 * 「**每一条**对不对」：
 *
 * | 层级 | 判定 | 处置 |
 * |---|---|---|
 * | **结构性失败** | 正文不是 JSON / 没有 `verdicts` 数组 | 整份不可用 ⇒ 重试一次 ⇒ 仍失败 ⇒ 降级为规则对账 |
 * | **条目级失败** | 某一条的枚举越界 / 置信度越界 / 单号为空 / 证据编号不在证据集内 | **该条拒答**（写明缺哪个字段），**其余合法条目照常采纳** |
 * | **缺失部分** | 模型只给了部分候选单号的结论 | 缺失的单号**按拒答处理**（未判定），**不得臆造** |
 *
 * 「部分成功」是本任务的核心：**宁可一条结论少给，也不给一条编出来的**。
 * 少给的那条会出现在「待人工」清单里，由值班工程师判读；
 * 编出来的那条会被派成一张工单，科室照着单子去找一个不存在的故障。
 *
 * ── 强约束的五条（S1–S8）──────────────────────────────────────────────
 *
 * | 编号 | 约束 | 判定算子 |
 * |---|---|---|
 * | S1 | `verdict` 取值枚举 | 落在 `settled / queued / needs_resend / orphan / reject` 五个词内 |
 * | S2 | `confidence ∈ [0,1]` | 数值且不越界 |
 * | S3 | `business_key` 非空 | 去空白后长度 ≥ 1 |
 * | S4 | `evidence_ref` 必填且形状合法 | 匹配 `^E\d+$` |
 * | S5 | `evidence_ref`（及 `basis` 里的证据编号）**须在本次证据集内** | 回查证据编号集合 |
 * | S6 | `basis` 依据行非空 | 至少一条非空字符串 |
 * | S7 | `business_key` 须在候选集合内（**可选开关**，默认关） | 落在候选集合内 |
 * | S8 | 候选单号未被模型覆盖 ⇒ 按拒答处理 | 候选集合减去已覆盖单号 |
 *
 * **S7 为什么默认关**：杜撰单号的判断（R6）在业务守门层做 ——
 * 那层知道事件本身的候选集合与路由判定，口径更权威。
 * schema 层只管「机器能不能消费」，业务对错交给守门层。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent/src/lib.rs` L13-14
 * ```rust
 * /// Structured output via prompted JSON generation.
 * pub mod structured_output;
 * ```
 * —— 源产品的结构化输出是**提示式生成**，拿不到合规结构时调用方自己降级。
 * 融合后：schema 校验失败 ⇒ 重试一次 ⇒ 仍失败 ⇒ 降级为规则对账
 * （`src/core/rules/degrade.ts`），**不推进业务状态、不写回工单**；
 * 而**部分条目不合法**时只拒答那一条，其余照常采纳（warn-and-continue 语义）。
 *
 * 参考实现：`github_ref/macro/services/agent_harness_service/src/runtime_commands.rs`
 * L60 / L67（坏消息 `tracing::warn!` 后继续，不中断整批）
 * —— 源产品对**一条坏消息**不中断整批处理。
 * 融合后：一条结论不合法 ⇒ 拒答那一条 ⇒ 其余结论照常采纳。
 */

import { VERDICT_KINDS, type PromptVerdictKind } from './prompts.ts';

/** 结论 schema 版本号。字段口径变更时同步递增（`verdict/1` → `verdict/2` = 强约束 + 逐条拒答）。 */
export const VERDICT_SCHEMA_VERSION = 'verdict/2';

/** 判定分类（与 `src/core/types.ts` 的 `VerdictKind` 逐字一致）。 */
export type VerdictKind = PromptVerdictKind;

/** 证据编号的形状（`E1` / `E2` …）。 */
export const EVIDENCE_ID_PATTERN = /^E\d+$/;

/**
 * 强约束：结论条目的 JSON Schema（机器可读）。
 *
 * 这份声明是**唯一的口径来源**：提示里写的字段清单是给人看的，
 * 这里是给机器看的 —— 校验代码按它执行，测试按它断言，
 * 事后能拿它解释「当时到底允许什么」。
 */
export interface VerdictItemJsonSchema {
  /** 条目类型。 */
  type: 'object';
  /** 必填字段。 */
  required: readonly string[];
  /** 是否允许额外字段（`failed_step` 是后加的，故允许）。 */
  additionalProperties: boolean;
  /** 字段级约束。 */
  properties: {
    business_key: { type: 'string'; minLength: number };
    verdict: { type: 'string'; enum: readonly string[] };
    basis: { type: 'array'; minItems: number; items: { type: 'string'; minLength: number } };
    evidence_ref: { type: 'string'; pattern: string };
    confidence: { type: 'number'; minimum: number; maximum: number };
    reason: { type: 'string'; maxLength: number };
    failed_step: { type: 'string' };
  };
}

/** 结论条目的强约束 schema。 */
export const VERDICT_ITEM_JSON_SCHEMA: VerdictItemJsonSchema = {
  type: 'object',
  required: ['business_key', 'verdict', 'basis', 'evidence_ref', 'confidence'],
  additionalProperties: true,
  properties: {
    business_key: { type: 'string', minLength: 1 },
    verdict: { type: 'string', enum: VERDICT_KINDS },
    basis: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
    evidence_ref: { type: 'string', pattern: EVIDENCE_ID_PATTERN.source },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string', maxLength: 80 },
    failed_step: { type: 'string' },
  },
};

/** schema 层的规则编号（与业务守门层的 R 编号分开，避免两套口径混淆）。 */
export const SCHEMA_RULES = {
  /** S1：判定分类越界。 */
  VERDICT_ENUM: 'S1',
  /** S2：置信度越界。 */
  CONFIDENCE_RANGE: 'S2',
  /** S3：业务单号为空。 */
  BUSINESS_KEY_EMPTY: 'S3',
  /** S4：证据编号缺失或形状不合法。 */
  EVIDENCE_REF_MISSING: 'S4',
  /** S5：证据编号不在本次证据集内（杜撰）。 */
  EVIDENCE_REF_UNKNOWN: 'S5',
  /** S6：依据行为空。 */
  BASIS_EMPTY: 'S6',
  /** S7：业务单号不在候选集合内（可选开关，默认关）。 */
  CANDIDATE_NOT_IN_SET: 'S7',
  /** S8：候选单号未被模型覆盖（缺失部分按拒答处理）。 */
  MISSING_CANDIDATE: 'S8',
} as const;

/**
 * 一条结论草案。
 *
 * 字段名与 `spec.md` §2.2 的 `AttributionVerdict` **逐字对齐**
 * （`business_key` / `verdict` / `basis` / `evidence_ref` / `confidence`），
 * 另加一句 `reason`。`evidence_ref` 是**单条**证据编号（每条结论至少挂一条），
 * 多条依据写在 `basis` 里。
 */
export interface VerdictDraft {
  /** 业务单号。 */
  business_key: string;
  /** 判定分类。 */
  verdict: VerdictKind;
  /** 依据行数组（证据编号或官方依据的「文件+条款」）。 */
  basis: string[];
  /** 证据编号（`E1` / `E2` / …），必须来自已加载证据集。 */
  evidence_ref: string;
  /** 置信度（0–1）。 */
  confidence: number;
  /** 中文说明。 */
  reason: string;
  /**
   * 模型判定的失败步（错在哪一环节）。
   *
   * **可选**（判定内核 v2 · 任务 21）：模型给出「错在哪一步」，
   * 由 `src/core/attribution/locate-step.ts` 与确定性规则**互相印证**。
   * 模型没给 ⇒ 只用规则侧的定位（置信度封顶为「中」），**不影响**结论是否被采纳。
   */
  failed_step?: string | undefined;
}

/** 一条校验问题。 */
export interface SchemaIssue {
  /** 问题定位（`verdicts[0].confidence` 这样）。 */
  path: string;
  /** 中文说明。 */
  message: string;
}

/** 校验结果。 */
export interface SchemaValidationResult {
  /** 是否整份合法（无任何问题）。 */
  ok: boolean;
  /** 合法的结论条目。 */
  verdicts: VerdictDraft[];
  /** 校验问题清单。 */
  issues: SchemaIssue[];
  /** 模型给出的条目总数（含不合法的）。 */
  parsed_count: number;
}

/**
 * 一条**逐条拒答**（任务 23 的落点）。
 *
 * 与「整份降级」的区别：整份降级是「模型这轮没给出可用东西」；
 * 逐条拒答是「这一条不能用，其余能用」。
 */
export interface SchemaRejection {
  /** 条目在 payload 里的定位（`verdicts[1]`）。 */
  path: string;
  /** 业务单号（模型给的，可能为空）。 */
  business_key: string;
  /** 拒答后的判定（恒为 `reject`）。 */
  verdict: 'reject';
  /** 中文拒答原因（写明缺哪个字段 / 越界在哪）。 */
  reason: string;
  /** 缺失或越界的字段清单。 */
  missing_fields: string[];
  /** 命中的规则编号（S1–S8）。 */
  rules: string[];
  /** 模型写的证据编号（回查不上时留痕）。 */
  evidence_refs: string[];
}

/** 强约束的可选开关。 */
export interface SchemaEnforcementOptions {
  /**
   * 本次已加载的**证据编号集合**。
   *
   * 给了 ⇒ 强约束「模型引用的证据编号必须在集内」（S5）。
   * 不给 ⇒ 不校验编号真伪（只校验形状），用于没有证据集的场合。
   */
  evidence_ids?: readonly string[] | undefined;
  /**
   * 候选业务单号集合。
   *
   * 给了 ⇒ ①可用于 S8（缺失部分按拒答处理）；②在 `enforce_candidate_set` 打开时用于 S7。
   */
  candidate_business_keys?: readonly string[] | undefined;
  /**
   * 是否强约束「单号必须在候选集合内」（S7）。**默认关** ——
   * 杜撰单号的判断归业务守门层（R6），schema 层不重复下结论。
   */
  enforce_candidate_set?: boolean | undefined;
  /**
   * 候选单号未被模型覆盖时，是否按拒答处理（S8）。**默认开**。
   *
   * 例外：模型返回**空数组**（`verdicts: []`）是「这次失败影响不到已知单据」
   * 的明确回答 —— 候选集合里的单号都被判过了，不算缺失，不产生拒答。
   */
  reject_missing_candidates?: boolean | undefined;
}

/** 强约束的执行结果。 */
export interface SchemaEnforcementResult extends SchemaValidationResult {
  /** 逐条拒答（部分成功的落点）。 */
  rejections: SchemaRejection[];
  /** 被拒答的条目数（含缺失候选）。 */
  rejected_count: number;
  /** 候选单号里模型没覆盖到的（缺失部分）。 */
  missing_candidates: string[];
  /**
   * 是否**结构性失败**（正文不是 JSON / 没有 `verdicts` 数组）。
   *
   * 结构性失败 ⇒ 整份不可用 ⇒ 降级；条目级失败 ⇒ 只拒答那几条。
   */
  structural_failure: boolean;
}

/** 空结果（解析失败时用）。 */
function emptyResult(
  issues: SchemaIssue[],
  parsed_count = 0,
  structural_failure = true,
): SchemaEnforcementResult {
  return {
    ok: issues.length === 0,
    verdicts: [],
    issues,
    parsed_count,
    rejections: [],
    rejected_count: 0,
    missing_candidates: [],
    structural_failure,
  };
}

/** 一条条目的校验产出。 */
interface ItemOutcome {
  /** 合规条目（合规时才有）。 */
  draft?: VerdictDraft | undefined;
  /** 校验问题。 */
  issues: SchemaIssue[];
  /** 命中的规则编号。 */
  rules: string[];
}

/**
 * 校验一个结论条目。
 *
 * @param item 待校验条目
 * @param path 条目在 payload 里的定位
 * @param options 强约束开关
 */
function validateItem(
  item: unknown,
  path: string,
  options: SchemaEnforcementOptions,
): ItemOutcome {
  const issues: SchemaIssue[] = [];
  const rules: string[] = [];

  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    return {
      issues: [{ path, message: '结论条目不是对象' }],
      rules: [SCHEMA_RULES.BUSINESS_KEY_EMPTY],
    };
  }
  const record = item as Record<string, unknown>;

  const business_key =
    typeof record['business_key'] === 'string' ? record['business_key'].trim() : '';
  if (business_key === '') {
    issues.push({ path: `${path}.business_key`, message: '业务单号为空：结论挂不到具体单据' });
    rules.push(SCHEMA_RULES.BUSINESS_KEY_EMPTY);
  }

  const verdictRaw = typeof record['verdict'] === 'string' ? record['verdict'].trim() : '';
  if (!(VERDICT_KINDS as readonly string[]).includes(verdictRaw)) {
    issues.push({
      path: `${path}.verdict`,
      message: `判定分类「${verdictRaw || '(空)'}」不在允许范围（${VERDICT_KINDS.join(' / ')}）`,
    });
    rules.push(SCHEMA_RULES.VERDICT_ENUM);
  }

  const basisRaw = record['basis'];
  const basis: string[] = [];
  if (!Array.isArray(basisRaw)) {
    issues.push({ path: `${path}.basis`, message: '依据行不是数组' });
    rules.push(SCHEMA_RULES.BASIS_EMPTY);
  } else {
    for (const entry of basisRaw) {
      if (typeof entry === 'string' && entry.trim() !== '') basis.push(entry.trim());
    }
    if (basis.length === 0) {
      issues.push({
        path: `${path}.basis`,
        message: '依据行为空：没有依据行的结论点不回原始日志，不可派单',
      });
      rules.push(SCHEMA_RULES.BASIS_EMPTY);
    }
  }

  const evidence_ref =
    typeof record['evidence_ref'] === 'string' ? record['evidence_ref'].trim() : '';
  if (evidence_ref === '') {
    issues.push({
      path: `${path}.evidence_ref`,
      message: '缺证据编号：每条结论至少要挂一条可回查的证据',
    });
    rules.push(SCHEMA_RULES.EVIDENCE_REF_MISSING);
  } else if (!EVIDENCE_ID_PATTERN.test(evidence_ref)) {
    issues.push({
      path: `${path}.evidence_ref`,
      message: `证据编号「${evidence_ref}」形状不合法：只能是 E1、E2 这样的编号`,
    });
    rules.push(SCHEMA_RULES.EVIDENCE_REF_MISSING);
  }

  // 证据编号回查（S5）：模型引用的编号必须**真实存在于本次发出的证据集**。
  // 这是「模型编了个行号」的最后一道拦截 —— 点不回原始报文的结论不可派单。
  const knownIds = options.evidence_ids;
  if (knownIds !== undefined) {
    const known = new Set(knownIds);
    const cited: string[] = [];
    if (evidence_ref !== '' && EVIDENCE_ID_PATTERN.test(evidence_ref)) cited.push(evidence_ref);
    for (const entry of basis) {
      if (EVIDENCE_ID_PATTERN.test(entry)) cited.push(entry);
    }
    const unknown = [...new Set(cited)].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      issues.push({
        path: `${path}.evidence_ref`,
        message: `证据编号 ${unknown.join('、')} 不在本次证据集内（本次共 ${known.size} 条：${[
          ...known,
        ]
          .slice(0, 8)
          .join('、')}）：模型编的编号不可采信`,
      });
      rules.push(SCHEMA_RULES.EVIDENCE_REF_UNKNOWN);
    }
  }

  const confidenceRaw = record['confidence'];
  let confidence = Number.NaN;
  if (typeof confidenceRaw === 'number') {
    confidence = confidenceRaw;
  } else if (typeof confidenceRaw === 'string' && confidenceRaw.trim() !== '') {
    confidence = Number(confidenceRaw);
  }
  if (!Number.isFinite(confidence)) {
    issues.push({ path: `${path}.confidence`, message: '置信度不是数字' });
    rules.push(SCHEMA_RULES.CONFIDENCE_RANGE);
  } else if (confidence < 0 || confidence > 1) {
    issues.push({
      path: `${path}.confidence`,
      message: `置信度 ${confidence} 越界：必须在 0 与 1 之间`,
    });
    rules.push(SCHEMA_RULES.CONFIDENCE_RANGE);
  }

  const reason = typeof record['reason'] === 'string' ? record['reason'].trim() : '';

  // 失败步（可选，判定内核 v2）：给了就得是字符串。
  // **枚举校验不在这一层** —— 环节枚举是业务语义，归 `locate-step.ts` 管：
  // 模型说得含糊或自相矛盾时，那里按「模型未给出」处理，不让整条结论作废。
  const failedStepRaw = record['failed_step'];
  let failed_step: string | undefined;
  if (failedStepRaw !== undefined && failedStepRaw !== null) {
    if (typeof failedStepRaw !== 'string') {
      issues.push({ path: `${path}.failed_step`, message: '失败步不是字符串' });
    } else {
      const trimmed = failedStepRaw.trim();
      if (trimmed !== '') failed_step = trimmed;
    }
  }

  // S7（可选）：单号必须在候选集合内。
  const candidates = options.candidate_business_keys;
  if (
    options.enforce_candidate_set === true &&
    candidates !== undefined &&
    candidates.length > 0 &&
    business_key !== '' &&
    !candidates.includes(business_key)
  ) {
    issues.push({
      path: `${path}.business_key`,
      message: `业务单号 ${business_key} 不在候选集合（${candidates.join('、')}）内`,
    });
    rules.push(SCHEMA_RULES.CANDIDATE_NOT_IN_SET);
  }

  if (issues.length > 0) return { issues, rules };

  return {
    draft: {
      business_key,
      verdict: verdictRaw as VerdictKind,
      basis,
      evidence_ref,
      confidence,
      reason,
      failed_step,
    },
    issues,
    rules,
  };
}

/**
 * 校验结论 payload（**强约束 + 逐条拒答**）。
 *
 * 接受两种外层形状（都见过）：
 * - `{"verdicts": [ ... ]}` —— 提示里要求的形式；
 * - `[ ... ]` —— 部分模型直接吐数组。
 *
 * 两种都接受，但**内层字段一律按 schema 校验**。
 *
 * @param payload 模型给出的 payload（已 `JSON.parse`）
 * @param options 强约束开关
 */
export function validateVerdictPayload(
  payload: unknown,
  options: SchemaEnforcementOptions = {},
): SchemaEnforcementResult {
  if (typeof payload !== 'object' || payload === null) {
    return emptyResult([{ path: '$', message: '输出不是 JSON 对象' }]);
  }

  let rawItems: unknown[];
  if (Array.isArray(payload)) {
    rawItems = payload as unknown[];
  } else {
    const verdictsField = (payload as Record<string, unknown>)['verdicts'];
    if (!Array.isArray(verdictsField)) {
      return emptyResult([
        {
          path: '$.verdicts',
          message: '输出里没有 verdicts 数组：结构化输出不合规',
        },
      ]);
    }
    rawItems = verdictsField as unknown[];
  }

  const issues: SchemaIssue[] = [];
  const verdicts: VerdictDraft[] = [];
  const rejections: SchemaRejection[] = [];

  rawItems.forEach((item, index) => {
    const path = `verdicts[${index}]`;
    const result = validateItem(item, path, options);
    issues.push(...result.issues);
    if (result.draft) {
      verdicts.push(result.draft);
      return;
    }
    // 条目不合规 ⇒ **只拒答这一条**，其余条目照常采纳（部分成功）。
    const record = (item ?? {}) as Record<string, unknown>;
    const business_key =
      typeof record['business_key'] === 'string' ? record['business_key'].trim() : '';
    const evidence_ref =
      typeof record['evidence_ref'] === 'string' ? record['evidence_ref'].trim() : '';
    rejections.push({
      path,
      business_key,
      verdict: 'reject',
      reason: `模型结论结构不合法（${result.rules.join(' / ')}）：${result.issues
        .map((issue) => `${issue.path} ${issue.message}`)
        .join('；')} —— 该条拒答，不放行`,
      missing_fields: result.issues.map((issue) => issue.path.split('.').pop() ?? issue.path),
      rules: result.rules,
      evidence_refs: evidence_ref === '' ? [] : [evidence_ref],
    });
  });

  // ── S8：缺失的候选单号按拒答处理（**不得臆造**）────────────────────
  //
  // 模型给了部分结论 ⇒ 没覆盖到的候选单号**不是「没影响」**，而是「没判定」。
  // 把它当成「没影响」会漏掉一笔业务；替它编一个结论会凭空多出一张工单。
  // 两种都不行 ⇒ 记成拒答（未判定），进「待人工」。
  const missing = collectMissingCandidates(rawItems, verdicts, options);
  for (const key of missing) {
    rejections.push({
      path: `candidates[${key}]`,
      business_key: key,
      verdict: 'reject',
      reason: `模型未对业务单号 ${key} 给出结论：缺失部分按拒答处理，不得臆造 —— 须人工判读`,
      missing_fields: ['模型结论'],
      rules: [SCHEMA_RULES.MISSING_CANDIDATE],
      evidence_refs: [],
    });
  }

  return {
    ok: issues.length === 0,
    verdicts,
    issues,
    parsed_count: rawItems.length,
    rejections,
    rejected_count: rejections.length,
    missing_candidates: missing,
    structural_failure: false,
  };
}

/**
 * 找出「模型没覆盖到」的候选单号。
 *
 * **空数组不算缺失**：模型返回 `verdicts: []` 是「这次失败影响不到已知单据」
 * 的明确回答 —— 候选集合里的单号都被判过了（判为不受影响）。
 *
 * @param rawItems 模型给出的原始条目
 * @param verdicts 合规条目
 * @param options 强约束开关
 */
function collectMissingCandidates(
  rawItems: readonly unknown[],
  verdicts: readonly VerdictDraft[],
  options: SchemaEnforcementOptions,
): string[] {
  const candidates = options.candidate_business_keys ?? [];
  if (candidates.length === 0) return [];
  if (options.reject_missing_candidates === false) return [];
  // 模型明确回答「都不受影响」⇒ 不是缺失。
  if (rawItems.length === 0) return [];

  const covered = new Set<string>();
  for (const item of rawItems) {
    const record = (item ?? {}) as Record<string, unknown>;
    const key = typeof record['business_key'] === 'string' ? record['business_key'].trim() : '';
    if (key !== '') covered.add(key);
  }
  for (const draft of verdicts) covered.add(draft.business_key);

  return candidates.filter((key) => !covered.has(key));
}

/**
 * 解析模型正文并校验。
 *
 * 正文不是合法 JSON 时，返回一条 `$.body` 问题 —— 这是**结构化不合法**，
 * 不是「模型没给出结论」，两者的降级说明要分开写。
 *
 * @param content 模型正文
 * @param options 强约束开关
 */
export function parseVerdictContent(
  content: string,
  options: SchemaEnforcementOptions = {},
): SchemaEnforcementResult {
  const text = (content ?? '').trim();
  if (text === '') {
    return emptyResult([{ path: '$.body', message: '模型正文为空：没有拿到结构化输出' }]);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return emptyResult([{ path: '$.body', message: `模型正文不是合法 JSON：${detail}` }]);
  }
  return validateVerdictPayload(payload, options);
}

/**
 * 把校验问题压成一行行可回灌给模型的文字。
 *
 * 用途：**重试时把「哪儿错了」告诉模型**，而不是让它换个姿势再错一遍。
 *
 * @param issues 校验问题
 */
export function formatSchemaIssues(issues: readonly SchemaIssue[]): string[] {
  return issues.map((issue) => `${issue.path}：${issue.message}`);
}

/**
 * 把一次校验结果压成**回灌给模型**的行。
 *
 * 两类内容都回灌：
 * - 校验问题（哪儿错了）；
 * - 逐条拒答的原因（这条为什么不能用）。
 *
 * 少了第二条，模型会反复把同一条写错 —— 它不知道「这条已经被拒了」。
 *
 * @param result 校验结果
 */
export function buildSchemaFeedback(result: SchemaEnforcementResult): string[] {
  const lines = formatSchemaIssues(result.issues);
  for (const rejection of result.rejections) {
    if (rejection.rules.includes(SCHEMA_RULES.MISSING_CANDIDATE)) continue;
    lines.push(`${rejection.path}：${rejection.reason}`);
  }
  return lines;
}
