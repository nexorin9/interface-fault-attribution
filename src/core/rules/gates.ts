import type { FailureEvent } from '../types.ts';

/**
 * 硬规则守门 R1–R4（归属索引引擎⑧ · 任务 13）。
 *
 * 「硬规则」的意思是：**这四条挂官方依据，不是本院工程判断**。
 * 判定内核（模型）可以写结论，但结论要变成一条**可派单**的影响面，
 * 必须先过这四道闸。任何一条不过 —— 结论单不予采纳，事件落「待人工」。
 *
 * | 规则 | 一句话 | 依据 |
 * |---|---|---|
 * | R1 | 接口传输失败必须能定位到**具体哪一次调用**，并留证 | 国家医疗保障局令第 2 号 第二十四条 |
 * | R2 | 失败**不得静默丢弃**，必须可回查 | 国务院令第 735 号 第十六条 |
 * | R3 | 信息系统故障须有**应急预案落点**（结论单） | 国卫办医发〔2018〕14 号 第九条 |
 * | R4 | 应急机制须落到**责任链**（责任岗位 + 时限） | 国卫医发〔2018〕8 号 第 3 条 |
 *
 * ── 依据的取用纪律 ────────────────────────────────────────────────────
 *
 * 每条规则的依据都写在 `HARD_RULE_BASIS` 里，包含**文件 + 文号 + 条款 + 原文摘录 + 判定算子**
 * 五要素，与 `spec.md` §5.1 的三列表逐条对齐。代码里写死的依据与 spec.md 必须一致：
 * `tests/test_classify.ts` 有一条断言专门盯着这件事（依据非空 + 带文号 + 与 spec.md 对得上）。
 * **禁止**凭印象补条款 —— 要加规则先回 `domain/corpus/` 查原文。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 *
 * 1. `Routes` L69-73：
 *    「Which session each in-flight request and live ACP session belongs to.
 *    Separate from the connection so the rules can be exercised directly.」
 *    —— 源产品把**归属规则**与连接收发分开，规则因此能脱离 socket 直接单测。
 *    融合后：R1–R4 是纯函数守门，不碰网络、不碰台账，输入一个事件与一份结论单草稿即可判定。
 *
 * 2. `SESSION_INBOUND_BUFFER` L45-48：
 *    「Bounded rather than lossy on purpose: a dropped frame is a hole in a
 *    session's transcript, so a session that cannot keep up slows the router
 *    instead of losing history.」
 *    —— 源产品宁可变慢也不丢历史。
 *    融合后：R2「不得静默丢弃」在这里是**证据行级别**的硬要求 ——
 *    一条结论至少挂一条可回查的原始日志行；证据行取不到 ⇒ 结论不予采纳。
 *
 * 3. `Routed::Orphan` L62-67：
 *    「Nothing owns it. Kept as its own answer rather than folded into `Connection`
 *    so it can be counted and logged as the anomaly it is.」
 *    融合后：R1/R2 不过的事件与孤儿事件同样**单独计数 + 进待人工**，
 *    不折进正常路径（这条落在 `router.ts` 与 `manual-review.ts`）。
 */

/** 硬规则编号。 */
export const HARD_RULE_IDS = ['R1', 'R2', 'R3', 'R4'] as const;

/** 硬规则编号。 */
export type HardRuleId = (typeof HARD_RULE_IDS)[number];

/** 一条硬规则的完整依据。 */
export interface RuleBasis {
  /** 规则编号。 */
  rule: HardRuleId;
  /** 规则标题（一句话）。 */
  title: string;
  /** 依据文件（相对 ChaosForge 仓库根；语料库不在发布包内）。 */
  source_file: string;
  /** 文号。 */
  doc_number: string;
  /** 条款。 */
  clause: string;
  /** 原文摘录。 */
  quote: string;
  /** 判定算子。 */
  operator: string;
}

/**
 * 四条硬规则的依据。
 *
 * 原文摘录直接从 `domain/corpus/` 的官方全文里摘（`python cf_corpus.py --grep …` 可复核），
 * **不是**转述、不是记忆。
 */
export const HARD_RULE_BASIS: Readonly<Record<HardRuleId, RuleBasis>> = {
  R1: {
    rule: 'R1',
    title: '接口传输失败必须可定位到具体调用并留证',
    source_file:
      'domain/corpus/regulation/hosp_fixed_mgmt_no2_医疗机构医疗保障定点管理暂行办法医保局2号令.html',
    doc_number: '国家医疗保障局令第 2 号',
    clause: '第二十四条',
    quote:
      '定点医疗机构应当做好与医保有关的信息系统安全保障工作，遵守数据安全有关制度，保护参保人员隐私。' +
      '定点医疗机构重新安装信息系统时，应当保持信息系统技术接口标准与医保信息系统有效对接，' +
      '并按规定及时全面准确向医保信息系统传送医保结算和审核所需的有关数据。',
    operator:
      '三元组齐备（interface_code + request_serial + 发生时间）且 ≥1 条原始日志行可回指 ⇒ 通过；三者缺一 ⇒ 拒判',
  },
  R2: {
    rule: 'R2',
    title: '失败不得静默丢弃，须可回查',
    source_file:
      'domain/corpus/regulation/regulation_735_医疗保障基金使用监督管理条例.html',
    doc_number: '国务院令第 735 号',
    clause: '第十六条',
    quote:
      '定点医药机构应当按照规定保管财务账目、会计凭证、处方、病历、治疗检查记录、费用明细、' +
      '药品和医用耗材出入库记录等资料，及时通过医疗保障信息系统全面准确传送医疗保障基金使用有关数据，' +
      '向医疗保障行政部门报告医疗保障基金使用监督管理所需信息。',
    operator: '每条结论 ≥1 条原始日志行号且行号可复现定位；取数队列有界，宁可变慢不丢证据',
  },
  R3: {
    rule: 'R3',
    title: '信息系统故障须有应急预案落点',
    source_file:
      'domain/corpus/prescribing/rx_review_spec_full_医疗机构处方审核规范全文转载.html',
    doc_number: '国卫办医发〔2018〕14 号',
    clause: '第九条',
    quote:
      '第九条 医疗机构应当制定信息系统相关的安全保密制度,防止药品、患者用药等信息泄露，' +
      '做好相应的信息系统故障应急预案。',
    operator: '每个失败事件必须产出结论单（失败步 / 影响单据 / 建议动作 / 责任人）；无结论单 ⇒ 不通过',
  },
  R4: {
    rule: 'R4',
    title: '应急工作机制须落到责任链',
    source_file:
      'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html',
    doc_number: '国卫医发〔2018〕8 号',
    clause: '第 3 条',
    quote:
      '3.医疗机构应当建立患者诊疗信息安全风险评估和应急工作机制，制定应急预案。',
    operator: '结论单必须绑定责任岗位（集成岗 / 值班岗 / 厂商对接人）与时限；缺责任方 ⇒ 拒判',
  },
};

/** 责任岗位（R4）。三个岗位对应本院接口故障的三类处置人。 */
export const RESPONSIBLE_ROLES = {
  /** 信息科接口集成岗：日常接口对接与变更。 */
  INTEGRATION: '集成岗',
  /** 信息科值班工程师：夜间批量与一线报障。 */
  DUTY: '值班岗',
  /** 厂商对接工程师：第三方系统侧故障。 */
  VENDOR: '厂商对接人',
} as const;

/** 责任岗位。 */
export type ResponsibleRole = (typeof RESPONSIBLE_ROLES)[keyof typeof RESPONSIBLE_ROLES];

/** 全部责任岗位取值。 */
export const RESPONSIBLE_ROLE_VALUES: readonly ResponsibleRole[] = [
  RESPONSIBLE_ROLES.INTEGRATION,
  RESPONSIBLE_ROLES.DUTY,
  RESPONSIBLE_ROLES.VENDOR,
];

/** 责任岗位的完整称谓（进结论单正文）。 */
export const RESPONSIBLE_ROLE_DETAILS: Readonly<Record<ResponsibleRole, string>> = {
  [RESPONSIBLE_ROLES.INTEGRATION]: '信息科接口集成岗',
  [RESPONSIBLE_ROLES.DUTY]: '信息科值班工程师',
  [RESPONSIBLE_ROLES.VENDOR]: '厂商对接工程师',
};

/**
 * 判断一个字符串是不是合法责任岗位。
 *
 * @param value 待判断的值
 */
export function isResponsibleRole(value: unknown): value is ResponsibleRole {
  return (
    typeof value === 'string' && (RESPONSIBLE_ROLE_VALUES as readonly string[]).includes(value)
  );
}

/** 结论单草稿（R3 / R4 的检查对象）。 */
export interface ConclusionDraft {
  /** 失败步（R3）：错在哪一环节。 */
  failed_step?: string | undefined;
  /** 受影响业务单据（R3）。 */
  affected_business_keys?: readonly string[] | undefined;
  /** 建议动作（R3）：派单修复 / 补发 / 转人工。 */
  suggested_action?: string | undefined;
  /** 责任岗位（R4）。 */
  owner_role?: string | undefined;
  /** 时限（R4）。ISO8601。 */
  due_at?: string | undefined;
}

/** 守门对象。 */
export interface GateSubject {
  /** 失败事件。 */
  event: FailureEvent;
  /** 结论单草稿（R3 / R4 的检查对象）。 */
  conclusion?: ConclusionDraft | undefined;
  /** 判定时刻（ISO8601）；用于校验时限是否已过（R4）。 */
  now?: string | undefined;
}

/** 一条规则的判定结果。 */
export interface GateOutcome {
  /** 规则编号。 */
  rule: HardRuleId;
  /** 规则标题。 */
  title: string;
  /** 是否通过。 */
  passed: boolean;
  /** 依据（文件 + 文号 + 条款 + 原文 + 算子）。 */
  basis: RuleBasis;
  /** 中文说明（通过与不通过都给一句话）。 */
  message: string;
}

/** 四条硬规则的总体判定。 */
export interface GateReport {
  /** 逐条结果（按 R1 → R4 顺序）。 */
  outcomes: GateOutcome[];
  /** 是否全部通过。 */
  passed: boolean;
  /** 未通过的规则编号。 */
  failed_rules: HardRuleId[];
  /** 汇总说明。 */
  summary: string;
}

/** 定位串解析结果。 */
export interface ParsedLocator {
  /** 文件名（或视图名）。 */
  file: string;
  /** 行号（正整数）。 */
  line: number;
}

/**
 * 解析定位串 `文件名:行号`。
 *
 * 行号取**最后一段**冒号 —— 视图侧的定位串是 `视图名:主键`（主键不是行号），
 * 这类定位串解析出来的 `line` 拿不到，调用方据此判定「这不是一条日志行」。
 *
 * @param locator 定位串
 */
export function parseLocator(locator: string): ParsedLocator | undefined {
  const value = (locator ?? '').trim();
  if (value === '') return undefined;
  const at = value.lastIndexOf(':');
  if (at <= 0 || at === value.length - 1) return undefined;
  const file = value.slice(0, at);
  const lineText = value.slice(at + 1);
  if (!/^\d+$/.test(lineText)) return undefined;
  const line = Number.parseInt(lineText, 10);
  if (!Number.isInteger(line) || line < 1) return undefined;
  return { file, line };
}

/**
 * 把依据格式化成一句人话：`《国家医疗保障局令第 2 号》第二十四条`。
 *
 * @param basis 规则依据
 */
export function formatBasis(basis: RuleBasis): string {
  return `《${basis.doc_number}》${basis.clause}`;
}

/**
 * R1：接口传输失败必须可定位到具体调用并留证。
 *
 * @param subject 守门对象
 */
function checkR1(subject: GateSubject): GateOutcome {
  const basis = HARD_RULE_BASIS.R1;
  const { event } = subject;
  const missing: string[] = [];
  if ((event.interface_code ?? '').trim() === '') missing.push('接口编码');
  if ((event.request_serial ?? '').trim() === '') missing.push('请求流水号');
  if ((event.occurred_at ?? '').trim() === '') missing.push('发生时间');
  else if (Number.isNaN(Date.parse(event.occurred_at))) missing.push('发生时间（无法解析）');
  const hasEvidence = event.evidence_refs.length > 0;

  if (missing.length > 0) {
    return {
      rule: 'R1',
      title: basis.title,
      passed: false,
      basis,
      message: `缺 ${missing.join(' / ')}：定位不到具体哪一次调用，不满足「可定位到具体调用并留证」`,
    };
  }
  if (!hasEvidence) {
    return {
      rule: 'R1',
      title: basis.title,
      passed: false,
      basis,
      message: '事件没有关联的证据行：留不下证就不能定位到具体调用',
    };
  }
  return {
    rule: 'R1',
    title: basis.title,
    passed: true,
    basis,
    message:
      `三元组齐备（接口 ${event.interface_code} / 流水号 ${event.request_serial} / ${event.occurred_at}），` +
      `并有 ${event.evidence_refs.length} 条证据行可回指`,
  };
}

/**
 * R2：失败不得静默丢弃，须可回查。
 *
 * 要求至少一条**网关日志**证据带可解析的行号（视图行 `视图名:主键` 不算日志行）。
 *
 * @param subject 守门对象
 */
function checkR2(subject: GateSubject): GateOutcome {
  const basis = HARD_RULE_BASIS.R2;
  const refs = subject.event.evidence_refs;

  if (refs.length === 0) {
    return {
      rule: 'R2',
      title: basis.title,
      passed: false,
      basis,
      message: '事件没有证据行：失败被静默丢掉了，没人能回查',
    };
  }

  const emptyLocator = refs.filter((ref) => (ref.locator ?? '').trim() === '');
  if (emptyLocator.length > 0) {
    return {
      rule: 'R2',
      title: basis.title,
      passed: false,
      basis,
      message: `有 ${emptyLocator.length} 条证据缺定位串：行号回查不到`,
    };
  }

  const logRefs = refs.filter((ref) => ref.source === 'gateway-log');
  const locatable = logRefs.filter(
    (ref) => parseLocator(ref.locator) !== undefined && (ref.snippet ?? '').trim() !== '',
  );
  if (locatable.length === 0) {
    return {
      rule: 'R2',
      title: basis.title,
      passed: false,
      basis,
      message:
        logRefs.length === 0
          ? '没有一条网关日志证据：结论挂不住原始日志行，无法回查'
          : '网关日志证据都定位不到行号（或正文为空）：结论挂不住原始日志行，无法回查',
    };
  }

  return {
    rule: 'R2',
    title: basis.title,
    passed: true,
    basis,
    message: `${locatable.length} 条原始日志行可按「文件:行号」回查`,
  };
}

/**
 * R3：信息系统故障须有应急预案落点（必须产出结论单）。
 *
 * @param subject 守门对象
 */
function checkR3(subject: GateSubject): GateOutcome {
  const basis = HARD_RULE_BASIS.R3;
  const conclusion = subject.conclusion;
  if (!conclusion) {
    return {
      rule: 'R3',
      title: basis.title,
      passed: false,
      basis,
      message: '没有结论单：信息系统故障没有应急预案落点，不予采纳',
    };
  }
  const missing: string[] = [];
  if ((conclusion.failed_step ?? '').trim() === '') missing.push('失败步');
  if ((conclusion.affected_business_keys ?? []).length === 0) missing.push('影响单据');
  if ((conclusion.suggested_action ?? '').trim() === '') missing.push('建议动作');
  if (missing.length > 0) {
    return {
      rule: 'R3',
      title: basis.title,
      passed: false,
      basis,
      message: `结论单缺 ${missing.join(' / ')}：应急预案落点不完整，不予采纳`,
    };
  }
  return {
    rule: 'R3',
    title: basis.title,
    passed: true,
    basis,
    message:
      `结论单齐备（失败步「${(conclusion.failed_step ?? '').trim()}」/ ` +
      `影响单据 ${(conclusion.affected_business_keys ?? []).length} 笔 / 建议动作已给）`,
  };
}

/**
 * R4：应急工作机制须落到责任链（责任岗位 + 时限）。
 *
 * @param subject 守门对象
 */
function checkR4(subject: GateSubject): GateOutcome {
  const basis = HARD_RULE_BASIS.R4;
  const conclusion = subject.conclusion;
  if (!conclusion) {
    return {
      rule: 'R4',
      title: basis.title,
      passed: false,
      basis,
      message: '没有结论单：应急机制落不到责任链，不予采纳',
    };
  }
  const role = conclusion.owner_role;
  if (!isResponsibleRole(role)) {
    return {
      rule: 'R4',
      title: basis.title,
      passed: false,
      basis,
      message:
        role === undefined || (role ?? '').trim() === ''
          ? '结论单没写责任岗位：应急机制落不到责任链，不予采纳'
          : `责任岗位「${String(role)}」不在允许清单（${RESPONSIBLE_ROLE_VALUES.join(' / ')}）内`,
    };
  }
  const dueAt = (conclusion.due_at ?? '').trim();
  if (dueAt === '') {
    return {
      rule: 'R4',
      title: basis.title,
      passed: false,
      basis,
      message: '结论单没写时限：责任岗位有了但没时限，等于没人催',
    };
  }
  const dueTime = Date.parse(dueAt);
  if (Number.isNaN(dueTime)) {
    return {
      rule: 'R4',
      title: basis.title,
      passed: false,
      basis,
      message: `时限「${dueAt}」不是可解析的时间戳`,
    };
  }
  const nowText = subject.now ?? new Date().toISOString();
  const nowTime = Date.parse(nowText);
  if (!Number.isNaN(nowTime) && dueTime <= nowTime) {
    return {
      rule: 'R4',
      title: basis.title,
      passed: false,
      basis,
      message: `时限「${dueAt}」已过：结论单过期，须重新复核后再派单`,
    };
  }
  return {
    rule: 'R4',
    title: basis.title,
    passed: true,
    basis,
    message: `责任岗位 ${RESPONSIBLE_ROLE_DETAILS[role]}（${role}），时限 ${dueAt}`,
  };
}

/**
 * 跑单条硬规则。
 *
 * @param rule 规则编号
 * @param subject 守门对象
 */
export function checkRule(rule: HardRuleId, subject: GateSubject): GateOutcome {
  switch (rule) {
    case 'R1':
      return checkR1(subject);
    case 'R2':
      return checkR2(subject);
    case 'R3':
      return checkR3(subject);
    case 'R4':
      return checkR4(subject);
    default: {
      const exhaustive: never = rule;
      throw new Error(`未知硬规则：${String(exhaustive)}`);
    }
  }
}

/**
 * 跑全部四条硬规则。
 *
 * 判定是**一票否决**制：任一条不过 ⇒ 整份结论不予采纳。
 * 但四条结果都会保留下来 —— 值班工程师要看到的是「哪一条没过、为什么」，
 * 而不是一句笼统的「不合规」。
 *
 * @param subject 守门对象
 */
export function checkHardGates(subject: GateSubject): GateReport {
  const outcomes = HARD_RULE_IDS.map((rule) => checkRule(rule, subject));
  const failed = outcomes.filter((outcome) => !outcome.passed).map((outcome) => outcome.rule);
  const passed = failed.length === 0;
  const summary = passed
    ? `R1–R4 全部通过（依据：${HARD_RULE_IDS.map((rule) => formatBasis(HARD_RULE_BASIS[rule])).join('、')}）`
    : `硬规则未过 ${failed.join(' / ')}：` +
      outcomes
        .filter((outcome) => !outcome.passed)
        .map((outcome) => `${outcome.rule} ${outcome.message}`)
        .join('；');
  return { outcomes, passed, failed_rules: failed, summary };
}
