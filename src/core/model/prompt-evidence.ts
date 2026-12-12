/**
 * 提示基元：证据与证据编号（归因判定内核 M2 · 任务 18）。
 *
 * ── 为什么单独抽一个文件 ────────────────────────────────────────────────
 *
 * 本产品有两版提示模板：
 *
 * - `src/core/model/prompts.ts` —— 平铺版：证据一条条平铺在「【证据】」段里；
 * - `src/core/model/prompts/cross-source.ts` —— **跨源拼接版**：证据按
 *   「源A 网关失败日志 / 源B HIS 只读视图 / 源C 院内工单历史」分三段。
 *
 * 两版模板**共用同一套证据编号规则**。编号规则只有一处实现，是硬要求：
 * 守门环节（任务 19 / 21）要拿「模型引用的证据编号」回查「本次实际发出的
 * 证据集」，编号一旦有两套产生方式，回查就会对不上 ——
 * 而「点不回原始日志行」正是这类产品最要命的事故。
 *
 * 所以编号函数放在这里，两版模板都从这里取。
 */

/** 一条待编号的证据。 */
export interface PromptEvidenceInput {
  /** 证据来源名（网关失败日志 / HIS 只读视图 / 院内工单历史）。 */
  source: string;
  /** 定位串（`文件:行号` / `视图名:主键`）。模型看到它是为了能引用，不许改写。 */
  locator: string;
  /** 证据正文。**须已脱敏**（姓名 / 住院号 / 证件号 / 手机号 / 银行卡号不得进正文）。 */
  text: string;
}

/** 带编号的一条证据。 */
export interface PromptEvidence extends PromptEvidenceInput {
  /** 证据编号（`E1` / `E2` / …）。模型引用证据必须写这个编号。 */
  id: string;
}

/** 已知字典（接口目录 / 错误码语义）。让模型对齐本院口径，而不是自己猜。 */
export interface PromptDictionary {
  /** 字典名（接口目录 / 错误码语义 / 投递状态档）。 */
  name: string;
  /** 字典条目。 */
  items: readonly string[];
}

/**
 * 给证据编号。
 *
 * 编号规则：`E1`、`E2`、…，按传入顺序，**跨源连续**（不按源分段重置）。
 * 编号**只在这一处产生** —— 两版提示模板都从这里取，
 * 守门环节据此回验模型引用的编号是否真实存在。
 *
 * @param items 待编号证据
 */
export function assignEvidenceIds(items: readonly PromptEvidenceInput[]): PromptEvidence[] {
  return items.map((item, index) => ({ ...item, id: `E${index + 1}` }));
}
