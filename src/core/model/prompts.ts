/**
 * 提示模板（归因判定内核 M2 · 任务 17）。
 *
 * ── 这个模块解决什么 ──────────────────────────────────────────────────
 *
 * 模型在本产品里只干**一件事**：把「网关失败日志 / HIS 只读视图 / 院内工单历史」
 * 三处措辞完全不一致的证据，压成**同一件事的结构化结论**。
 *
 * 为什么规则干不了这件事（`spec.md` §7 的必要增益）：
 *
 * - 报错文案、接口目录、工单描述三处措辞不一致，**没有统一错误码表**，
 *   一次检索命中不了；
 * - 三类源分属三个系统，**跨源拼接**才能判断「这是不是同一件事」；
 * - 错误码每天新增、类别数不定，标注不可得，传统分类模型不成立。
 *
 * 但模型**只产出结论草案**。结论要变成一条可派单的影响面，
 * 还得过 R1–R4 硬规则（`src/core/rules/gates.ts`）与补发三闸
 * （`src/core/attribution/classify.ts`）。**模型输出永不直接派单、补发或关单。**
 *
 * ── 提示模板的三条纪律 ────────────────────────────────────────────────
 *
 * 1. **证据编号**（`E1` / `E2` / …）：每段证据带一个编号，模型引用证据必须写编号。
 *    编号 → 定位串的映射由本产品掌握，模型只能引用编号、不能自己写行号 ——
 *    「模型编了个行号」是这种产品最容易出的事故。
 * 2. **禁止临床措辞**：提示里明写不得给出诊断、治疗、用药、处方方面的判断。
 *    本产品只做接口故障归因，不碰临床。
 * 3. **版本号**：`PROMPT_VERSION` 随模板内容同步递增。模板变了而版本号没变，
 *    事后无法解释「上周的结论为什么和这周不一样」。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent/src/lib.rs` L13-14
 *
 * ```rust
 * /// Structured output via prompted JSON generation.
 * pub mod structured_output;
 * ```
 *
 * —— 源产品的结构化输出是**提示式生成**（prompted JSON generation），
 * 不是「接口参数里带 schema」。这意味着：**拿不到合规结构时，调用方必须自己降级**。
 * 融合后：本模块产出提示 + 结构约定，`schema.ts` 校验 + `gateway.ts` 重试一次，
 * 仍不合法 ⇒ 降级为规则对账（`src/core/rules/degrade.ts`），**不推进业务状态**。
 *
 * 参考实现：`github_ref/macro/crates/agent/src/model/mod.rs` L1-3
 *
 * ```rust
 * //! Models are strings
 * //! AgentModel exists to help the backend use AI
 * //! Model routing takes a string and returns the appropriate client
 * ```
 *
 * —— 源产品把**模型名当字符串**，按字符串路由到对应客户端，业务层不碰厂商细节。
 * 融合后：本产品只实现**一种协议**（OpenAI-compatible），模型名走环境变量
 * （`CF_MODEL_NAME`），端点 / 密钥 / 超时全部配置化；业务层只调 `ModelGateway`，
 * **不引任何厂商 SDK**。
 */

/**
 * 提示模板版本号。
 *
 * 模板内容变更 ⇒ 版本号同步递增 ⇒ 重跑 `tests/test_model_gateway.ts` 与
 * `tests/test_prompts.ts`。版本号会随每次调用记进审计元数据
 * （`src/core/model/audit.ts`），事后能查到「这条结论是哪一版模板出的」。
 */
import {
  assignEvidenceIds,
  type PromptDictionary,
  type PromptEvidence,
  type PromptEvidenceInput,
} from './prompt-evidence.ts';
import {
  buildCrossSourcePrompt,
  CrossSourceInputError,
  type CrossSourceGroup,
} from './prompts/cross-source.ts';

/**
 * 证据基元与编号规则来自 `prompt-evidence.ts`（任务 18 抽出）。
 *
 * **编号只有一处实现** —— 平铺版模板与跨源拼接版模板共用同一套编号规则，
 * 守门环节（任务 19 / 21）回查「模型引用的编号是否真实存在」才对得上。
 * 本文件继续原样导出，调用方不必改 import 路径。
 */
export { assignEvidenceIds };
export type { PromptDictionary, PromptEvidence, PromptEvidenceInput };

/** 跨源拼接版模板的版本号与输入错误类型（供审计与调用方引用）。 */
export { CROSS_SOURCE_PROMPT_VERSION, CrossSourceInputError } from './prompts/cross-source.ts';

export const PROMPT_VERSION = 'attribution-verdict/2026-12-10.v2';

/** 判定分类取值。与 `src/core/types.ts` 的 `VerdictKind` 逐字一致。 */
export const VERDICT_KINDS = [
  'settled',
  'queued',
  'needs_resend',
  'orphan',
  'reject',
] as const;

/** 判定分类。 */
export type PromptVerdictKind = (typeof VERDICT_KINDS)[number];

/** 拼提示的输入。 */
export interface VerdictPromptInput {
  /** 接口编码。 */
  interface_code: string;
  /** 原始错误码。 */
  error_code?: string | undefined;
  /** 请求流水号。 */
  request_serial?: string | undefined;
  /** 发生时间（ISO8601）。 */
  occurred_at: string;
  /** 事件指纹（幂等键）。跨源版式会写进「【事件】」段，便于模型对齐同一件事。 */
  event_fp?: string | undefined;
  /** 从日志里抽到的业务单号候选（可能为空或多个）。 */
  business_keys?: readonly string[] | undefined;
  /**
   * 业务单号候选集合（跨源对齐后的候选）。
   * 模型给出的 `business_key` **必须落在这个集合里** —— 这一条由守门环节强制。
   */
  candidate_business_keys?: readonly string[] | undefined;
  /** 证据集（**平铺版模板**用）。给了 `sources` 时不得再给这份 —— 见下。 */
  evidence?: readonly PromptEvidenceInput[] | undefined;
  /**
   * 三类源（网关失败日志 / HIS 只读视图 / 院内工单历史）。
   *
   * **给了这一项就走跨源拼接版式**（`src/core/model/prompts/cross-source.ts`）：
   * 证据按源分三段、编号跨源连续；不给则走本文件的平铺版式。
   *
   * 跨源版式下 `evidence` 必须为空 —— 证据只能按源分组传，
   * 否则同一段证据可能既在组里又平铺着，编号就对不上了。
   */
  sources?: readonly CrossSourceGroup[] | undefined;
  /** 已知字典。 */
  dictionary?: readonly PromptDictionary[] | undefined;
  /**
   * 上一轮 schema 校验错误（**重试时**回灌给模型）。
   * 不回灌的话，重试只是让模型换个姿势再错一遍。
   */
  validation_feedback?: readonly string[] | undefined;
}

/** 拼好的提示。 */
export interface BuiltPrompt {
  /** 系统提示。 */
  system: string;
  /** 用户提示（本次事件的证据）。 */
  user: string;
  /** 实际发出的证据（含编号），供守门环节做「引用编号是否在证据集内」的回验。 */
  evidence: PromptEvidence[];
  /** 提示模板版本号。 */
  prompt_version: string;
}

/**
 * 系统提示。**模板内容变更必须同步改 `PROMPT_VERSION`。
 *
 * 措辞上的三条硬约束：
 * - 「只输出一个 JSON 对象」——部分 OpenAI-compatible 服务端对 `response_format`
 *   的支持参差，模型端也要能自己把话收进 JSON 里；
 * - 「证据编号只能引用本次列出的编号」——防止模型编行号；
 * - 「禁止给出诊断、治疗、用药、处方方面的判断」——本产品不碰临床。
 */
export const VERDICT_SYSTEM_PROMPT = [
  '你是医院信息科的接口故障归因助手。给你一次接口失败的多源证据（网关失败日志、HIS 只读视图、院内工单历史），',
  '请判断「这是什么事、影响了哪几笔业务单据、证据在哪」。',
  '',
  '输出要求：',
  '1. 只输出一个 JSON 对象，形如 {"verdicts": [ ... ]}。不要输出解释性文字，不要用 Markdown 代码块包裹。',
  '2. verdicts 数组里每一项包含：',
  '   - business_key：业务单号字符串；必须来自「候选业务单号集合」，不得杜撰；',
  '   - verdict：只能是 settled | queued | needs_resend | orphan | reject 五者之一；',
  '   - basis：字符串数组，每一项要么是证据编号（E1、E2 …），要么是官方依据的「文件+条款」；',
  '   - evidence_ref：单个证据编号（E1、E2 …），必须来自本次给定证据集；',
  '   - confidence：0 到 1 之间的数字；',
  '   - failed_step（可选）：这次失败卡在哪个环节，只能是 连接 | 鉴权 | 报文组装 | 发送 | 应答解析 | 落库 六个词之一；',
  '     判断不了就写「未定位」，不要猜、不要自己造词；',
  '   - reason（可选）：一句话中文说明，不超过 80 字。',
  '3. 证据编号只能引用本次列出的编号。禁止编造日志行号、证据编号或业务单号。',
  '4. 判断不了就不要硬凑：把该笔单号写进 verdicts，verdict 取 orphan 或 reject，',
  '   并在 reason 里写明缺哪个字段。空数组（verdicts 为 []）是合法回答，表示这次失败影响不到已知单据。',
  '5. 禁止给出诊断、治疗、用药、处方方面的判断或建议 —— 你只做接口故障归因，不碰临床。',
  '6. 禁止输出患者可识别信息（姓名、证件号、手机号、住院号、银行卡号）。',
].join('\n');

/**
 * 拼用户提示（本次事件的证据）。
 *
 * **给了 `sources` ⇒ 走跨源拼接版式**（三类源分三段、编号跨源连续）；
 * 不给 ⇒ 走本文件的平铺版式。两条路产出的结构一样
 * （`system` / `user` / `evidence` / `prompt_version`），
 * 所以 `ModelGateway` 不用改 —— 换端点不改版式、换版式不改传输。
 *
 * @param input 拼提示的输入
 */
export function buildVerdictPrompt(input: VerdictPromptInput): BuiltPrompt {
  if (input.sources && input.sources.length > 0) {
    // 跨源版式下证据只能按源分组传；两处都给 ⇒ 当场报错，不静默挑一份。
    if (input.evidence && input.evidence.length > 0) {
      throw new CrossSourceInputError(
        '跨源拼接版式下证据必须按源分组传入（sources），不要再单独传 evidence：同一段证据两处都传，编号会重复',
      );
    }
    return buildCrossSourcePrompt({
      interface_code: input.interface_code,
      error_code: input.error_code,
      request_serial: input.request_serial,
      occurred_at: input.occurred_at,
      event_fp: input.event_fp,
      candidate_business_keys: input.candidate_business_keys ?? input.business_keys,
      sources: input.sources,
      dictionary: input.dictionary,
      validation_feedback: input.validation_feedback,
    });
  }

  const evidence = assignEvidenceIds(input.evidence ?? []);

  const lines: string[] = [];
  lines.push('【事件】');
  lines.push(`接口编码：${input.interface_code}`);
  if (input.error_code) lines.push(`错误码：${input.error_code}`);
  if (input.request_serial) lines.push(`请求流水号：${input.request_serial}`);
  lines.push(`发生时间：${input.occurred_at}`);
  const candidates = input.candidate_business_keys ?? input.business_keys ?? [];
  lines.push(
    candidates.length > 0
      ? `候选业务单号集合（结论只能落在这个集合里）：${candidates.join('、')}`
      : '候选业务单号集合：（空）—— 本次未抽到任何业务单号，多半是孤儿事件，请判 orphan 或 reject',
  );

  lines.push('');
  lines.push('【证据】');
  if (evidence.length === 0) {
    lines.push('（本次没有可引用的证据行）');
  } else {
    for (const item of evidence) {
      lines.push(`${item.id} | 来源：${item.source} | 定位：${item.locator}`);
      lines.push(`    ${item.text}`);
    }
  }

  const dictionaries = input.dictionary ?? [];
  if (dictionaries.length > 0) {
    lines.push('');
    lines.push('【已知字典】');
    for (const dict of dictionaries) {
      lines.push(`${dict.name}：${dict.items.join('；')}`);
    }
  }

  const feedback = input.validation_feedback ?? [];
  if (feedback.length > 0) {
    lines.push('');
    lines.push('【上一轮输出的校验反馈】请按下面的问题改正后重新输出：');
    for (const item of feedback) lines.push(`- ${item}`);
  }

  return {
    system: VERDICT_SYSTEM_PROMPT,
    user: lines.join('\n'),
    evidence,
    prompt_version: PROMPT_VERSION,
  };
}
