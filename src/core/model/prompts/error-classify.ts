/**
 * 未知错误码归类的提示版式（核心差异化模块 M2 · 任务 22）。
 *
 * ── 这个模块解决什么 ──────────────────────────────────────────────────
 *
 * 错误码字典是**有限且每天在长**的：本院《接口故障对照表》里没有的码，
 * 值班工程师就只能「翻日志、猜接口、问厂商」。本模块把这类码的归类
 * 变成一次**受约束的模型调用**：
 *
 *   未知错误码 → 接口目录给出语义范围 → 历史相似错误给出候选集 → 模型在候选集内选一个
 *
 * 三条硬约束（与 `src/core/model/prompts.ts` 的纪律同源）：
 *
 * 1. **只能在候选集内选**：候选集由**本产品**根据接口目录与相似历史检索算出来，
 *    模型只能在这个集合里挑一个 —— 它不能自造类别。
 * 2. **必须引用相似样本编号**（`S1` / `S2` …）：模型说「像 DB-UNREACHABLE」不算数，
 *    说「像 DB-UNREACHABLE，因为 S1 与 S3 都是目标库连接被拒」才可回查。
 * 3. **禁止临床措辞、禁止患者可识别信息**：本产品只做接口错误码归类，不碰临床。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent/src/model/mod.rs` L1-3
 *
 * ```rust
 * //! Models are strings
 * //! AgentModel exists to help the backend use AI
 * //! Model routing takes a string and returns the appropriate client
 * ```
 *
 * —— 源产品把「模型」当**字符串**处理：给一个名字，按名字路由到对应客户端，
 * **不在名字集合之外自造一个**。融合后：模型同样只在**本产品算出来的候选类别集合**
 * 里按名字选一个；选不中就说「不知道」（`undecided`），不硬归类。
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
 * —— 源产品**先查固定档**（查得到就用固定档，根本不碰后面的库），
 * **查不到就查用户配置**，**查不到就返回 `None`**（不是造一个出来）。
 * 融合后：字典内的码**走短路**（不检索、不调模型）；字典外的码**才**走
 * 「检索相似历史 → 模型在候选集内归类」；相似样本不足 ⇒ 返回「不知道」，
 * **不硬归类**（对应 `None`）。
 */

/**
 * 归类提示模板版本号。
 *
 * 模板内容变更 ⇒ 版本号同步递增 ⇒ 重跑 `tests/test_zero_shot.ts`。
 * 版本号随每次调用记进审计元数据（`src/core/model/audit.ts`）。
 */
export const CLASSIFY_PROMPT_VERSION = 'error-classify/2026-12-10.v1';

/**
 * 模型回答「我判不出来」时用的类别码。
 *
 * 这是**合法答案**：候选集里没有能对上的类别时，模型应当明说不知道，
 * 而不是硬挑一个最像的（与 R6 / R16 / R18 同一条纪律）。
 */
export const UNDECIDED_CATEGORY = 'undecided';

/** 一个候选类别（由本产品算出来，模型只能在里面选）。 */
export interface ClassifyCandidate {
  /** 类别码（如 `DB-UNREACHABLE`）。 */
  category: string;
  /** 类别中文名。 */
  label: string;
  /** 类别说明。 */
  description: string;
  /** 该类别适用的语义范围。 */
  scopes: readonly string[];
}

/** 一条相似历史错误样本（模型引用的是它的编号）。 */
export interface ClassifySample {
  /** 样本编号（`S1` / `S2` …）。 */
  id: string;
  /** 历史错误码（统一口径后）。 */
  code: string;
  /** 该历史样本所属类别。 */
  category: string;
  /** 与本次的相似度（0–1）。 */
  score: number;
  /** 证据定位串（`文件名:行号`）—— 模型引用的编号能点回原始日志行。 */
  locator: string;
  /** 日志正文片段。 */
  text: string;
}

/** 拼提示的输入。 */
export interface ErrorClassifyInput {
  /** 原始错误码。 */
  raw_code: string;
  /** 统一口径后的错误码。 */
  normalized_code: string;
  /** 接口编码。 */
  interface_code: string;
  /** 接口名称（来自接口目录）。 */
  interface_name?: string | undefined;
  /** 接口归属系统（来自接口目录）。 */
  interface_system?: string | undefined;
  /** 接口方向（来自接口目录）。 */
  interface_direction?: string | undefined;
  /** 责任岗位（来自接口目录）。 */
  interface_owner?: string | undefined;
  /** 语义范围（来自接口目录）。接口未登记时为空。 */
  scope?: string | undefined;
  /** 失败日志正文。 */
  message: string;
  /** 候选类别集合。**模型只能在里面选。** */
  candidates: readonly ClassifyCandidate[];
  /** 相似历史样本。 */
  samples: readonly ClassifySample[];
  /** 上一轮结构校验错误（重试时回灌给模型）。 */
  validation_feedback?: readonly string[] | undefined;
}

/** 拼好的提示。 */
export interface BuiltClassifyPrompt {
  /** 系统提示。 */
  system: string;
  /** 用户提示。 */
  user: string;
  /** 提示模板版本号。 */
  prompt_version: string;
}

/**
 * 系统提示。**模板内容变更必须同步改 `CLASSIFY_PROMPT_VERSION`。**
 */
export const CLASSIFY_SYSTEM_PROMPT = [
  '你是医院信息科的接口故障归因助手。现在给你一个**错误码字典里没有的错误码**，',
  '以及本产品检索出来的候选类别集合，请判断它最可能属于哪一类。',
  '',
  '输出要求：',
  '1. 只输出一个 JSON 对象，形如 {"classification": { ... }}。不要输出解释性文字，不要用 Markdown 代码块包裹。',
  '2. classification 里每一项包含：',
  '   - category：只能从「候选类别集合」里逐字照抄一个类别码；候选集合之外的类别一律不允许；',
  '   - confidence：0 到 1 之间的数字；',
  '   - reason：一句话中文说明，不超过 80 字；',
  '   - evidence_refs：字符串数组，每一项是相似样本编号（S1、S2 …），至少一项，必须来自本次列出的编号。',
  '3. 判断不了就把 category 写 "undecided"，并在 reason 里写明缺什么。',
  '   **不允许编造类别，也不允许硬挑一个最像的。**',
  '4. 禁止给出诊断、治疗、用药、处方方面的判断或建议 —— 你只做接口错误码归类，不碰临床。',
  '5. 禁止输出患者可识别信息（姓名、证件号、手机号、住院号、银行卡号）。',
].join('\n');

/**
 * 拼用户提示。
 *
 * 三段固定：**【未知错误码】**（这次是什么）→**【候选类别】**（能选哪些）→
 * **【相似样本】**（凭什么这么像）。顺序固定，便于回归时逐段比对。
 *
 * @param input 拼提示的输入
 */
export function buildErrorClassifyPrompt(input: ErrorClassifyInput): BuiltClassifyPrompt {
  const lines: string[] = [];

  lines.push('【未知错误码】');
  lines.push(`原始错误码：${input.raw_code}`);
  lines.push(`统一口径后的码：${input.normalized_code}`);
  lines.push(`接口编码：${input.interface_code}`);
  if (input.interface_name) lines.push(`接口名称：${input.interface_name}`);
  if (input.interface_system) lines.push(`归属系统：${input.interface_system}`);
  if (input.interface_direction) lines.push(`接口方向：${input.interface_direction}`);
  if (input.interface_owner) lines.push(`责任岗位：${input.interface_owner}`);
  lines.push(
    input.scope
      ? `语义范围：${input.scope}`
      : '语义范围：（接口未登记在接口目录中，候选集合未按范围收窄）',
  );
  lines.push(`失败日志正文：${input.message}`);

  lines.push('');
  lines.push('【候选类别】（category 只能从中逐字照抄一个）');
  if (input.candidates.length === 0) {
    lines.push('（空）—— 本次没有检索到任何候选类别，应当回答 undecided。');
  } else {
    input.candidates.forEach((candidate, index) => {
      lines.push(
        `C${index + 1} | ${candidate.category} | ${candidate.label} | 适用语义范围：${candidate.scopes.join('、') || '不限'}`,
      );
      lines.push(`    ${candidate.description}`);
    });
  }

  lines.push('');
  lines.push('【相似样本】（evidence_refs 只能引用这里的编号）');
  if (input.samples.length === 0) {
    lines.push('（空）—— 没有可供比对的历史样本，应当回答 undecided。');
  } else {
    for (const sample of input.samples) {
      lines.push(
        `${sample.id} | ${sample.code} | 类别 ${sample.category} | 相似度 ${sample.score.toFixed(2)} | ${sample.locator}`,
      );
      lines.push(`    ${sample.text}`);
    }
  }

  const feedback = input.validation_feedback ?? [];
  if (feedback.length > 0) {
    lines.push('');
    lines.push('【上一轮输出的校验反馈】请按下面的问题改正后重新输出：');
    for (const item of feedback) lines.push(`- ${item}`);
  }

  return {
    system: CLASSIFY_SYSTEM_PROMPT,
    user: lines.join('\n'),
    prompt_version: CLASSIFY_PROMPT_VERSION,
  };
}

/** 模型给出的一条归类结论。 */
export interface ErrorClassification {
  /** 类别码。`undecided` 表示判不出来。 */
  category: string;
  /** 置信度（0–1）。 */
  confidence: number;
  /** 中文说明。 */
  reason: string;
  /** 引用的相似样本编号。 */
  evidence_refs: string[];
}

/** 归类结论的校验结果。 */
export interface ClassificationParseResult {
  /** 结构是否合法（**不含**「类别是否在候选集内」的判定 —— 那是业务闸门的事）。 */
  ok: boolean;
  /** 合法时的结论。 */
  classification?: ErrorClassification | undefined;
  /** 校验问题清单。 */
  issues: { path: string; message: string }[];
}

/**
 * 解析模型正文并做**结构**校验。
 *
 * 只管结构：字段齐不齐、类型对不对、置信度在不在 `[0,1]`、证据编号是不是字符串。
 *
 * **不管**「类别在不在候选集内」「引用的编号是不是真的存在」——
 * 这两条是**业务闸门**，归 `src/core/attribution/zero-shot.ts` 判，
 * 判不过 ⇒ 转人工，而不是当成结构错误去重试。
 *
 * @param content 模型正文
 */
export function parseErrorClassification(content: string): ClassificationParseResult {
  const text = (content ?? '').trim();
  if (text === '') {
    return { ok: false, issues: [{ path: '$.body', message: '模型正文为空：没有拿到结构化输出' }] };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, issues: [{ path: '$.body', message: `模型正文不是合法 JSON：${detail}` }] };
  }

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, issues: [{ path: '$', message: '输出不是 JSON 对象' }] };
  }

  const record = payload as Record<string, unknown>;
  const raw = record['classification'];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      issues: [{ path: '$.classification', message: '输出里没有 classification 对象：结构化输出不合规' }],
    };
  }

  const item = raw as Record<string, unknown>;
  const issues: { path: string; message: string }[] = [];

  const category = typeof item['category'] === 'string' ? item['category'].trim() : '';
  if (category === '') {
    issues.push({ path: '$.classification.category', message: '类别为空：必须逐字照抄候选集合里的类别码' });
  }

  const confidenceRaw = item['confidence'];
  let confidence = Number.NaN;
  if (typeof confidenceRaw === 'number') {
    confidence = confidenceRaw;
  } else if (typeof confidenceRaw === 'string' && confidenceRaw.trim() !== '') {
    confidence = Number(confidenceRaw);
  }
  if (!Number.isFinite(confidence)) {
    issues.push({ path: '$.classification.confidence', message: '置信度不是数字' });
  } else if (confidence < 0 || confidence > 1) {
    issues.push({ path: '$.classification.confidence', message: `置信度 ${confidence} 越界：必须在 0 与 1 之间` });
  }

  const reason = typeof item['reason'] === 'string' ? item['reason'].trim() : '';

  const refsRaw = item['evidence_refs'];
  const evidence_refs: string[] = [];
  if (!Array.isArray(refsRaw)) {
    issues.push({ path: '$.classification.evidence_refs', message: '证据编号不是数组' });
  } else {
    for (const entry of refsRaw) {
      if (typeof entry === 'string' && entry.trim() !== '') evidence_refs.push(entry.trim());
    }
    if (evidence_refs.length === 0) {
      issues.push({
        path: '$.classification.evidence_refs',
        message: '证据编号为空：归类结论必须引用至少一条相似样本，否则不可回查',
      });
    }
  }

  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    classification: { category, confidence, reason, evidence_refs },
    issues: [],
  };
}

/**
 * 把校验问题压成一行行可回灌给模型的文字。
 *
 * @param issues 校验问题
 */
export function formatClassificationIssues(
  issues: readonly { path: string; message: string }[],
): string[] {
  return issues.map((issue) => `${issue.path}：${issue.message}`);
}
