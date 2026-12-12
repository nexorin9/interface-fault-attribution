/**
 * 跨源拼接提示模板（归因判定内核 M2 · 任务 18）。
 *
 * ── 这个模块解决什么 ──────────────────────────────────────────────────
 *
 * 一次接口故障要判断「影响了哪几笔业务单据」，光看一处源是不够的：
 *
 * - **网关失败日志**：有接口编码、错误码、请求流水号，**没有**业务单号权威标识；
 * - **HIS 只读视图**：有业务单号与落地状态，**没有**网关侧那句报错；
 * - **院内工单历史**：有同事当初怎么描述这个故障，**措辞与前两处完全不一样**。
 *
 * 三处措辞不一致、又没有统一错误码表 —— 一次检索命中不了，
 * 这正是模型相对规则**不可替代**的地方（`spec.md` §7 的必要增益）。
 *
 * 所以本模块把三类源**压成同一件事的结构化请求**：
 * `{事件 / 源A / 源B / 源C / 候选业务单据 / 已知字典}`，
 * 并让模型只回答三件事：**这是什么事、影响了谁、证据在哪**。
 *
 * ── 三条硬纪律 ─────────────────────────────────────────────────────────
 *
 * 1. **证据编号跨源连续**：`E1`、`E2`、…，从源A 到源C 一路排下去，
 *    **不按源分段重置**。守门环节（任务 19 / 21）拿模型引用的编号
 *    回查本次发出的证据集，回查不上就拒判 —— 所以编号只有一处产生
 *    （`src/core/model/prompt-evidence.ts` 的 `assignEvidenceIds`）。
 * 2. **禁止编造行号**：模型只能引用 `E1`、`E2` 这样的编号，
 *    **不能自己写日志行号**。定位串由本产品掌握，模型改了就对不上原始报文。
 * 3. **不碰临床**：本产品只做接口故障归因，不给诊断、治疗、用药、处方方面的判断。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现 1：`github_ref/macro/crates/agent/src/model/mod.rs` L12
 *
 * ```rust
 * pub mod anthropic_prompt_layout;
 * ```
 *
 * —— 源产品把**提示版式单列一个模块**，与模型客户端（`mod openai` / `mod gemini`）
 * 分开：版式归版式、传输归传输。融合后：本模块（`prompts/cross-source.ts`）
 * 只负责**版式**，出站传输与错误语义全在 `src/core/model/gateway.ts`，
 * 业务层不碰模型 —— 「换端点不改版式、换版式不改传输」。
 *
 * 参考实现 2：`github_ref/macro/crates/agent_session/src/domain/connection.rs` L67-74、L93-117
 *
 * ```rust
 * /// Which session each in-flight request and live ACP session belongs to.
 * /// Separate from the connection so the rules can be exercised directly.
 * pub(crate) struct Routes { … }
 * /// A response is claimed by whoever is waiting for it, and the
 * /// expectation is consumed - a second answer to one request has no owner.
 * pub(crate) fn route(&mut self, message: &ToServerMessage) -> Routed { … }
 * ```
 *
 * —— 源产品把**散在多处的应答收进一张路由表**，再按「谁在等这条应答」
 * 认领归属，且**期望值一次性消费**（第二份应答没有主人 ⇒ 孤儿）。
 * 融合后：跨源拼接版式把三类源收进**同一件事**的一段请求里，
 * 让模型只给**一个**归属；本院侧对应的「一次性消费」纪律在
 * `src/core/attribution/router.ts`（期望值一次性认领）与
 * `src/core/attribution/align.ts`（窗内唯一命中才算对齐）里，
 * 模型说的一律还要再过这两道。
 *
 * 参考实现 3：`github_ref/macro/crates/agent/src/lib.rs` L13-14
 *
 * ```rust
 * /// Structured output via prompted JSON generation.
 * pub mod structured_output;
 * ```
 *
 * —— 源产品的结构化输出是**提示式生成**。融合后：本模块把输出结构写死在
 * 提示里（`{"verdicts": [...]}` + 字段清单），`src/core/model/schema.ts`
 * 机器校验，重试一次仍不合法 ⇒ 降级为规则对账、**不推进业务状态**。
 */

import {
  assignEvidenceIds,
  type PromptDictionary,
  type PromptEvidence,
  type PromptEvidenceInput,
} from '../prompt-evidence.ts';

/**
 * 跨源拼接提示模板版本号。
 *
 * **模板内容变更 ⇒ 版本号同步递增 ⇒ 重跑 `tests/test_prompts.ts`
 * 与 `tests/test_model_gateway.ts`。** 版本号会随每次调用记进审计元数据
 * （`src/core/model/audit.ts`），事后能查到「这条结论是哪一版版式出的」。
 */
export const CROSS_SOURCE_PROMPT_VERSION = 'cross-source/2026-12-10.v2';

/** 三类源的槽位。顺序固定，不允许调换。 */
export const CROSS_SOURCE_SLOTS = ['A', 'B', 'C'] as const;

/** 源槽位。 */
export type CrossSourceSlot = (typeof CROSS_SOURCE_SLOTS)[number];

/** 三类源的默认源名（本院口径）。 */
export const DEFAULT_SOURCE_NAMES: Readonly<Record<CrossSourceSlot, string>> = {
  A: '网关失败日志',
  B: 'HIS 只读视图',
  C: '院内工单历史',
};

/** 一类源（网关日志 / 只读视图 / 工单历史）及其证据。 */
export interface CrossSourceGroup {
  /** 槽位（A / B / C）。 */
  slot: CrossSourceSlot;
  /** 源名（展示用）。 */
  name: string;
  /** 该源的证据。源不可用时为空。 */
  evidence: readonly PromptEvidenceInput[];
  /** 该源本次是否不可用（连接失败 / 超时 / 权限不足）。 */
  unavailable?: boolean | undefined;
  /** 不可用原因（源不可用时必须写清楚，模型才知道这里「没有证据」不是「没有事」）。 */
  unavailable_reason?: string | undefined;
}

/** 拼跨源提示的输入。 */
export interface CrossSourcePromptInput {
  /** 接口编码。 */
  interface_code: string;
  /** 原始错误码。 */
  error_code?: string | undefined;
  /** 请求流水号。 */
  request_serial?: string | undefined;
  /** 发生时间（ISO8601）。 */
  occurred_at: string;
  /** 事件指纹（幂等键）。 */
  event_fp?: string | undefined;
  /** 候选业务单据。空数组表示孤儿事件（没抽到任何业务单号）。 */
  candidate_business_keys?: readonly string[] | undefined;
  /** 三类源。必须齐备且各出现一次。 */
  sources: readonly CrossSourceGroup[];
  /** 已知字典（接口目录 / 错误码语义 / 投递状态档）。 */
  dictionary?: readonly PromptDictionary[] | undefined;
  /** 上一轮 schema 校验错误（**重试时**回灌给模型）。 */
  validation_feedback?: readonly string[] | undefined;
}

/** 拼好的跨源提示（分段视图，便于回验与测试）。 */
export interface BuiltCrossSourcePrompt {
  /** 系统提示。 */
  system: string;
  /** 用户提示（本次事件的三源证据）。 */
  user: string;
  /** 实际发出的证据（含编号），供守门环节做「引用编号是否在证据集内」的回验。 */
  evidence: PromptEvidence[];
  /** 提示模板版本号。 */
  prompt_version: string;
  /** 分段视图。 */
  sections: {
    /** 【事件】段。 */
    event: string;
    /** 【候选业务单据】段。 */
    candidates: string;
    /** 三类源段（按槽位顺序 A → B → C）。 */
    sources: {
      /** 槽位。 */
      slot: CrossSourceSlot;
      /** 源名。 */
      name: string;
      /** 段标题（如「【源A · 网关失败日志】」）。 */
      header: string;
      /** 段正文（证据行 / 不可用说明）。 */
      body: string;
    }[];
    /** 【已知字典】段。 */
    dictionary: string;
    /** 【回答要求】段。 */
    requirements: string;
    /** 【上一轮输出的校验反馈】段（重试时才有）。 */
    feedback: string;
  };
}

/** 输入不合规（源不齐 / 证据来源混用）。 */
export class CrossSourceInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrossSourceInputError';
  }
}

/**
 * 跨源拼接版的系统提示。**内容变更必须同步改 `CROSS_SOURCE_PROMPT_VERSION`。**
 *
 * 措辞上的硬约束（每条都对应一条可机检的纪律）：
 *
 * - 「只输出一个 JSON 对象」—— 部分 OpenAI-compatible 服务端对 `response_format`
 *   支持参差，模型端也要能自己把话收进 JSON 里；
 * - 「只能引用给定证据编号」—— 防止模型编行号；
 * - 「business_key 只能取自候选清单，且必须在证据里出现过」——
 *   防止模型把不相干的业务单号塞进结论；
 * - 「禁止给出诊断、治疗、用药、处方方面的判断」—— 本产品不碰临床。
 */
export const CROSS_SOURCE_SYSTEM_PROMPT = [
  '你是医院信息科的接口故障归因助手。给你一次接口失败的三源证据：源A（网关失败日志）、源B（HIS 只读视图）、源C（院内工单历史）。',
  '请判断「这是什么事、影响了哪几笔业务单据、证据在哪」。',
  '',
  '输出要求：',
  '1. 只输出一个 JSON 对象，形如 {"verdicts": [ ... ]}。不要输出解释性文字，不要用 Markdown 代码块包裹。',
  '2. verdicts 数组里每一项包含：',
  '   - business_key：业务单号字符串；必须来自「候选业务单据」清单，不得杜撰；',
  '   - verdict：只能是 settled | queued | needs_resend | orphan | reject 五者之一；',
  '   - basis：字符串数组，每一项要么是证据编号（E1、E2 …），要么是官方依据的「文件+条款」；',
  '   - evidence_ref：单个证据编号（E1、E2 …），必须来自本次给定证据集；',
  '   - confidence：0 到 1 之间的数字；',
  '   - failed_step（可选）：这次失败卡在哪个环节，只能是 连接 | 鉴权 | 报文组装 | 发送 | 应答解析 | 落库 六个词之一；',
  '     判断不了就写「未定位」，不要猜、不要自己造词；',
  '   - reason（可选）：一句话中文说明，不超过 80 字。',
  '3. 证据编号只能引用本次列出的编号。禁止编造日志行号、证据编号或定位串。',
  '4. 禁止输出与三段证据无关的业务单号：business_key 只能取自「候选业务单据」清单，',
  '   且该单号必须在至少一段证据里出现过；找不到对应证据就不要给它下结论。',
  '5. 跨源拼接：若三段证据指向同一件事（同一接口编码 + 同一请求流水号，或时间窗内的同一笔业务），',
  '   在 basis 里同时写出跨源的证据编号（例如网关行与 HIS 视图行各一个）；',
  '   若不是同一件事，就只依据实际支持的那一段证据下结论。',
  '6. 判断不了就不要硬凑：把该笔单号写进 verdicts，verdict 取 orphan 或 reject，',
  '   并在 reason 里写明缺哪个字段。空数组（verdicts 为 []）是合法回答，表示这次失败影响不到已知单据。',
  '7. 禁止给出诊断、治疗、用药、处方方面的判断或建议 —— 你只做接口故障归因，不碰临床。',
  '8. 禁止输出患者可识别信息（姓名、证件号、手机号、住院号、银行卡号）。',
  '9. 你只产出结论草案：不要输出派单、补发、关单动作，也不要替人决定责任归属。',
].join('\n');

/** 用户提示里的回答要求段（与系统提示同口径的精简版）。 */
export const CROSS_SOURCE_REQUIREMENT_LINES = [
  '- 只输出一个 JSON 对象：{"verdicts": [ ... ]}；不要输出解释文字。',
  '- 每条结论必须给出 business_key / verdict / confidence，并挂上证据编号（E1、E2 …）与依据行（basis）。',
  '- 失败步（failed_step）只写这六个词之一：连接 | 鉴权 | 报文组装 | 发送 | 应答解析 | 落库；判断不了写「未定位」。',
  '- 禁止编造日志行号与证据编号；禁止给出与三段证据无关的业务单号。',
  '- 禁止给出诊断、治疗、用药、处方方面的判断；判断不了就写 orphan 或 reject，并说明缺哪个字段。',
];

/**
 * 校验并归一化三类源。
 *
 * 纪律：**三类源必须齐备且各出现一次**。缺一段就说明取证没做全 ——
 * 这时候拼出来的提示会悄悄少一块证据，而模型看不见「本来还有一段」。
 * 与其让它在残缺的证据上编故事，不如当场报错。
 *
 * @param sources 传入的源
 */
function normalizeSources(sources: readonly CrossSourceGroup[]): CrossSourceGroup[] {
  const bySlot = new Map<CrossSourceSlot, CrossSourceGroup>();
  for (const group of sources) {
    if (bySlot.has(group.slot)) {
      throw new CrossSourceInputError(`源槽位 ${group.slot} 重复：三类源各只能出现一次`);
    }
    bySlot.set(group.slot, group);
  }
  const missing = CROSS_SOURCE_SLOTS.filter((slot) => !bySlot.has(slot));
  if (missing.length > 0) {
    throw new CrossSourceInputError(
      `三类源不齐：缺 ${missing.join(' / ')}（源不可用也要占位，把 unavailable 置 true 并写明原因）`,
    );
  }
  return CROSS_SOURCE_SLOTS.map((slot) => {
    const group = bySlot.get(slot) as CrossSourceGroup;
    const name = group.name.trim() === '' ? DEFAULT_SOURCE_NAMES[group.slot] : group.name;
    return { ...group, name };
  });
}

/**
 * 拼跨源拼接提示。
 *
 * 三段结构固定：`【事件】` → `【候选业务单据】` → `【源A】` `【源B】` `【源C】`
 * → `【已知字典】` → `【回答要求】`（→ `【上一轮输出的校验反馈】`）。
 *
 * @param input 拼提示的输入
 */
export function buildCrossSourcePrompt(input: CrossSourcePromptInput): BuiltCrossSourcePrompt {
  const groups = normalizeSources(input.sources);

  // 证据按槽位顺序拉平，编号跨源连续（不按源分段重置）。
  const flatEvidence: PromptEvidenceInput[] = [];
  for (const group of groups) {
    if (group.unavailable) continue;
    flatEvidence.push(...group.evidence);
  }
  const evidence = assignEvidenceIds(flatEvidence);

  // 每段源消费掉属于它的那几条编号（编号是全局连续的，所以按顺序切）。
  let cursor = 0;
  const sourceSections = groups.map((group) => {
    const count = group.unavailable ? 0 : group.evidence.length;
    const own = evidence.slice(cursor, cursor + count);
    cursor += count;

    const header = `【源${group.slot} · ${group.name}】`;
    let body: string;
    if (group.unavailable) {
      const reason = (group.unavailable_reason ?? '').trim();
      body =
        reason === ''
          ? '（该源本次不可用，没有可用证据）'
          : `（该源本次不可用：${reason}）`;
    } else if (own.length === 0) {
      body = '（该源本次没有可用证据）';
    } else {
      const lines: string[] = [];
      for (const item of own) {
        lines.push(`${item.id} | 来源：${item.source} | 定位：${item.locator}`);
        lines.push(`    ${item.text}`);
      }
      body = lines.join('\n');
    }
    return { slot: group.slot, name: group.name, header, body };
  });

  // ── 事件段 ──
  const eventLines: string[] = ['【事件】'];
  eventLines.push(`接口编码：${input.interface_code}`);
  if (input.error_code) eventLines.push(`错误码：${input.error_code}`);
  if (input.request_serial) eventLines.push(`请求流水号：${input.request_serial}`);
  eventLines.push(`发生时间：${input.occurred_at}`);
  if (input.event_fp) eventLines.push(`事件指纹：${input.event_fp}`);
  const event = eventLines.join('\n');

  // ── 候选业务单据段 ──
  const candidates = input.candidate_business_keys ?? [];
  const candidateLines: string[] = ['【候选业务单据】'];
  if (candidates.length === 0) {
    candidateLines.push('（空）—— 本次没抽到任何业务单号，多半是孤儿事件：判 orphan 或 reject，并说明缺哪个字段。');
  } else {
    for (const key of candidates) candidateLines.push(key);
    candidateLines.push('（business_key 只能取上面的单号；某个单号在三段证据里找不到对应记录，就不要给它下结论。）');
  }
  const candidateSection = candidateLines.join('\n');

  // ── 已知字典段 ──
  const dictionaries = input.dictionary ?? [];
  const dictionaryLines: string[] = ['【已知字典】'];
  if (dictionaries.length === 0) {
    dictionaryLines.push('（本次没有可用字典）');
  } else {
    for (const dict of dictionaries) dictionaryLines.push(`${dict.name}：${dict.items.join('；')}`);
  }
  const dictionary = dictionaryLines.join('\n');

  // ── 回答要求段 ──
  const requirements = ['【回答要求】', ...CROSS_SOURCE_REQUIREMENT_LINES].join('\n');

  // ── 校验反馈段（重试时才有）──
  const feedbackList = input.validation_feedback ?? [];
  const feedback =
    feedbackList.length === 0
      ? ''
      : ['【上一轮输出的校验反馈】请按下面的问题改正后重新输出：', ...feedbackList.map((item) => `- ${item}`)].join(
          '\n',
        );

  const userParts = [
    event,
    candidateSection,
    ...sourceSections.map((section) => `${section.header}\n${section.body}`),
    dictionary,
    requirements,
  ];
  if (feedback !== '') userParts.push(feedback);

  return {
    system: CROSS_SOURCE_SYSTEM_PROMPT,
    user: userParts.join('\n\n'),
    evidence,
    prompt_version: CROSS_SOURCE_PROMPT_VERSION,
    sections: {
      event,
      candidates: candidateSection,
      sources: sourceSections,
      dictionary,
      requirements,
      feedback,
    },
  };
}

/**
 * 按编号回查证据。**编号查不到 ⇒ 结论不可采信**（守门环节的入口）。
 *
 * @param built 拼好的提示
 * @param id 证据编号（`E1` / `E2` …）
 */
export function findEvidence(
  built: BuiltCrossSourcePrompt,
  id: string,
): PromptEvidence | undefined {
  const needle = (id ?? '').trim();
  if (needle === '') return undefined;
  return built.evidence.find((item) => item.id === needle);
}
