/**
 * 判定内核回归：按规则归因误判并生成可执行修复清单（任务 24 · 判定内核 M2 收口）。
 *
 * ── 这个模块回答什么 ────────────────────────────────────────────────────
 *
 * 任务 20 把「本产品比现状好多少」落成了**两个数**（precision / recall）与**一张误判清单**。
 * 但清单只说「这条错了」，没说「**这条错归哪条规则管、缺哪个字段、改哪里**」。
 * 于是清单变成一张没有人能执行的表 —— 值班工程师看完不知道该改哪张表。
 *
 * 本模块把那张清单变成**可执行的修复清单**：
 *
 * | 上一版给的是 | 本版给的是 |
 * |--------------|-----------|
 * | 「G-SETTLE-009 误挂」 | 「**R14** 单号形状校验不严 ⇒ 缺「合法形状的业务单号」⇒ 改**守门规则**：收紧单号形状校验 ⇒ 影响 **precision** 与 **孤儿误挂数**」 |
 *
 * 三个产出，缺一不可：
 *
 * 1. **误判分类器**：把每条误判按「属于哪条规则 / 缺哪个字段」归类（`classifyMisjudgement`）；
 * 2. **修复清单**：把同类误判归并成一条条「改哪里」的工单（`buildFixList`）；
 * 3. **版本对比 + 指标回退保护**：本轮与上一轮并排比，任一指标掉到 spec.md §6 门槛以下即**标红**
 *    （`compareVersions` / `checkThresholds`）。
 *
 * ── 为什么「规则归因」不能靠人写死 ──────────────────────────────────────
 *
 * 分类的输入全部来自**判定内核自己吐出来的东西**：命中规则编号（`rules`）、
 * 缺失字段（`missing_fields`）、判错理由（`reason` / `culprit` / `fix`）。
 * 本模块**不重新判定**任何一条样例 —— 判了两次就会出现两个口径，
 * 而「口径漂移」正是这套系统最不想要的毛病（见 `tests/gold/README.md` §七）。
 * 换句话说：**判定归判定内核，本模块只做归因与对账**。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 参考实现 1：`github_ref/macro/crates/agent_runtime_protocol/src/testing.rs` L186-215
 *
 * ```rust
 * for (step, expected) in self.messages.iter().enumerate() {
 *     ...
 *     let actual = harness.receive_from_subject().await.map_err(|source| { ... })?;
 *     if actual != expected.message {
 *         return Err(WireTestFailure::Mismatch {
 *             step,
 *             direction: expected.direction,
 *             expected: expected.message.clone(),
 *             actual,
 *         });
 *     }
 * }
 * ```
 *
 * —— 源产品做方向标注的报文契约测试：**每一步都有 expected**，实际值对不上就报
 * 「第几步、哪个方向、期望什么、实际什么」。它**不猜**哪儿错了，只把差异指名。
 * 融合后：本模块对每条误判指名「属于哪条规则、缺哪个字段」，
 * 对每一版指标指名「相对上一版差多少、掉没掉出门槛」——
 * **同样的纪律：指名，不猜。**
 *
 * 参考实现 2：`github_ref/macro/crates/agent_session/src/domain/connection/test.rs` 文件头
 *
 * ```rust
 * //! The routing rules, exercised without a socket or an actor.
 * ```
 *
 * —— 源产品把路由规则摘离网络单测。融合后：本模块是**纯函数**（不碰 socket、不碰院内端点），
 * 「误判该归哪条规则」这件事的判定本身也必须能离线复现。
 *
 * ── 边界纪律 ────────────────────────────────────────────────────────────
 *
 * - **不重新判定**：本模块只读混淆矩阵的结论，不跑第二遍归属内核。
 * - **不改门槛**：门槛常量来自 `src/core/eval/confusion-matrix.ts`（与 spec.md §6 同源），
 *   本模块只**读**它们并检查是否被突破，**不**提供改门槛的入口。
 * - **回退即报**：任何一项指标低于门槛都进 `breached`，渲染时标红；
 *   **不允许**因为「上一版更低」就当这一版没问题。
 */

import {
  GOLD_MAX_ORPHAN_MISJUDGED,
  GOLD_MIN_PRECISION,
  GOLD_MIN_RECALL,
  type ArmCaseResult,
  type ArmMatrix,
} from '../eval/confusion-matrix.ts';

// ── 误判分类 ─────────────────────────────────────────────────────────────

/**
 * 误判的三种形态。
 *
 * | 形态 | 含义 | 伤哪个指标 |
 * |------|------|-----------|
 * | `false_attach` | **误挂**：挂上了，但不该挂（或挂错了单） | precision（并直接抬高孤儿误挂数） |
 * | `false_miss` | **漏挂**：该挂的没挂上 | recall |
 * | `false_attach_and_miss` | **挂错单**：挂上了别的单 —— 同时是误挂与漏挂 | precision + recall |
 * | `label_mismatch` | **标签级差异**：二分类判对，但三档标签不同 | label_agreement |
 */
export type MisjudgementKind =
  | 'false_attach'
  | 'false_miss'
  | 'false_attach_and_miss'
  | 'label_mismatch';

/** 误判形态的中文名。 */
export const MISJUDGEMENT_KIND_LABELS: Readonly<Record<MisjudgementKind, string>> = {
  false_attach: '误挂',
  false_miss: '漏挂',
  false_attach_and_miss: '挂错单（同时误挂与漏挂）',
  label_mismatch: '标签级差异',
};

/**
 * 修复动作的四个种类。
 *
 * 这四类是「值班工程师改得动的东西」的分类 —— 改完都能落到一个具体文件 / 一张表。
 */
export type FixActionKind = '改守门规则' | '改字典' | '改提示模板' | '改口径';

/** 修复动作种类的中文说明。 */
export const FIX_ACTION_KIND_HINTS: Readonly<Record<FixActionKind, string>> = {
  改守门规则: '改 `src/core/attribution/` 下的路由 / 守门判定逻辑',
  改字典: '改 `config/interface-registry.json` 或 `src/core/fingerprint/normalize.ts` 的字典条目',
  改提示模板: '改 `src/core/model/prompts/` 下的提示模板（并同步改模板版本号）',
  改口径: '改金标准与产品的三档口径（`orphan` / `reject` 分界），须同步改夹具与 spec.md §5',
};

/**
 * 「缺哪个字段」→ 规则编号。
 *
 * 键是判定内核在 `explainRejectReason` / `baselineMissingFields` 里用的**原文标签**，
 * 值是 spec.md §5 规则表里的编号。查不到就说明这条缺字段还没被归过类。
 */
const FIELD_TO_RULE: Readonly<Record<string, string>> = {
  接口编码: 'R1',
  请求流水号: 'R1',
  发生时间: 'R1',
  '可定位的调用与证据行': 'R1',
  '失败级别的事件头行与三元组': 'R1',
  可解码的日志正文: 'R2',
  结论单要素: 'R3',
  业务单号: 'R6',
  唯一业务单号: 'R7',
  '与先到者一致的业务单号': 'R5',
  '请求流水号（形状不合法）': 'R12',
  '请求流水号（与业务单号不可区分）': 'R12',
  '与接口语义相符的单号种类': 'R13',
  合法形状的业务单号: 'R14',
  写完整的日志行: 'R26',
  错误码字典条目: 'DICT-CODE',
  接口目录条目: 'DICT-IFACE',
};

/**
 * 规则编号 → 修复动作种类。
 *
 * 只列**会被误判归因命中**的编号；未列出的默认按「改守门规则」处理。
 */
const RULE_ACTION_KIND: Readonly<Record<string, FixActionKind>> = {
  R25: '改提示模板',
  R28: '改提示模板',
  R29: '改提示模板',
  R30: '改提示模板',
  R32: '改提示模板',
  R31: '改字典',
  'DICT-CODE': '改字典',
  'DICT-IFACE': '改字典',
};

/** 归因到「本院字典资产」时的说明（报告里给人看的）。 */
const DICT_RULE_LABELS: Readonly<Record<string, string>> = {
  'DICT-CODE': '本院错误码字典',
  'DICT-IFACE': '本院接口目录',
};

/**
 * 一条误判的归因结论。
 */
export interface MisjudgementClassification {
  /** 样例编号。 */
  case_id: string;
  /** 误判形态。 */
  kind: MisjudgementKind;
  /** 形态中文名。 */
  kind_label: string;
  /** 所属规则（spec.md §5 的 R 编号，或本院字典资产标记）。 */
  rule_ids: string[];
  /** 主责规则（修复清单按它归并）。 */
  primary_rule: string;
  /** 主责规则的中文说明。 */
  primary_rule_label: string;
  /** 规则编号是从哪儿认出来的（便于事后核验归因没有拍脑袋）。 */
  rule_source: '命中规则' | '修复建议' | '判错理由' | '缺失字段反查' | '形态兜底';
  /** 缺哪个字段。 */
  missing_fields: string[];
  /** 建议动作（可执行的一句话）。 */
  suggested_action: string;
  /** 建议动作的种类。 */
  action_kind: FixActionKind;
  /** 预计影响的指标项。 */
  affected_metrics: string[];
  /** 证据定位串（能点回原始日志行的那些）。 */
  evidence_locators: string[];
  /** 判错理由（判定内核给的中文说明）。 */
  reason: string;
}

/**
 * 从任意文本里抽规则编号（`R1` / `R12` / `R26` …）。
 *
 * @param texts 待抽的文本片段
 * @returns 去重后的规则编号（保持出现顺序）
 */
function extractRuleIds(texts: readonly string[]): string[] {
  const found: string[] = [];
  for (const text of texts) {
    const matches = text.match(/R\d{1,3}/g);
    if (matches === null) continue;
    for (const match of matches) {
      if (!found.includes(match)) found.push(match);
    }
  }
  return found;
}

/**
 * 把一条误判按「属于哪条规则 / 缺哪个字段」归类。
 *
 * 归因顺序（**先命中先用**，逐级降级；每一步都记下是从哪儿认出来的）：
 *
 * 1. 判定内核给出的**命中规则**（`rules` 里的 `R\d+`）；
 * 2. **修复建议**里点名的规则（`fix`）—— 这一步最贴近「该改哪条」，
 *    因为修复建议本身就是判定内核写的「改 R14 / R12」；
 * 3. **判错理由**里点名的规则（`culprit`）；
 * 4. **缺失字段**反查规则表（`FIELD_TO_RULE`）；
 * 5. 兜底：按误判形态给一个**明确的**默认规则（误挂 ⇒ R14 单号形状校验；
 *    漏挂 ⇒ R6 无主；标签级差异 ⇒ R6 三档口径）。
 *
 * @param item 混淆矩阵里的一条逐条结果
 * @returns 归因结论；该条不是误判时返回 `null`
 */
export function classifyMisjudgement(item: ArmCaseResult): MisjudgementClassification | null {
  const kind = pickKind(item);
  if (kind === null) return null;

  const missingFields = item.missing_fields.filter((field) => field.length > 0);

  let ruleIds: string[] = [];
  let ruleSource: MisjudgementClassification['rule_source'] = '形态兜底';

  const fromRules = extractRuleIds(item.rules);
  if (fromRules.length > 0) {
    ruleIds = fromRules;
    ruleSource = '命中规则';
  } else {
    const fromFix = extractRuleIds([item.fix]);
    if (fromFix.length > 0) {
      ruleIds = fromFix;
      ruleSource = '修复建议';
    } else {
      const fromCulprit = extractRuleIds([item.culprit]);
      if (fromCulprit.length > 0) {
        ruleIds = fromCulprit;
        ruleSource = '判错理由';
      } else {
        for (const field of missingFields) {
          const mapped = FIELD_TO_RULE[field];
          if (mapped !== undefined) {
            ruleIds = [mapped];
            ruleSource = '缺失字段反查';
            break;
          }
        }
      }
    }
  }
  if (ruleIds.length === 0) {
    ruleIds = [defaultRuleForKind(kind)];
    ruleSource = '形态兜底';
  }

  const primaryRule = ruleIds[0] as string;
  const actionKind =
    kind === 'label_mismatch' ? '改口径' : (RULE_ACTION_KIND[primaryRule] ?? '改守门规则');

  return {
    case_id: item.case_id,
    kind,
    kind_label: MISJUDGEMENT_KIND_LABELS[kind],
    rule_ids: ruleIds,
    primary_rule: primaryRule,
    primary_rule_label: DICT_RULE_LABELS[primaryRule] ?? primaryRule,
    rule_source: ruleSource,
    missing_fields: missingFields,
    suggested_action: pickAction(item, actionKind),
    action_kind: actionKind,
    affected_metrics: affectedMetrics(item),
    evidence_locators: item.locators,
    reason: item.reason,
  };
}

/**
 * 判定一条结果的误判形态。
 *
 * @param item 逐条结果
 * @returns 形态；不是误判返回 `null`
 */
function pickKind(item: ArmCaseResult): MisjudgementKind | null {
  if (item.false_attach && item.false_miss) return 'false_attach_and_miss';
  if (item.false_attach) return 'false_attach';
  if (item.false_miss) return 'false_miss';
  if (item.label_mismatch) return 'label_mismatch';
  return null;
}

/**
 * 形态的兜底规则。
 *
 * @param kind 误判形态
 * @returns 规则编号
 */
function defaultRuleForKind(kind: MisjudgementKind): string {
  switch (kind) {
    case 'false_attach':
    case 'false_attach_and_miss':
      // 挂上了不该挂的 ⇒ 卡在「这个串到底是不是合法单号」这一关上。
      return 'R14';
    case 'false_miss':
      return 'R6';
    case 'label_mismatch':
      return 'R6';
    default:
      return 'R1';
  }
}

/**
 * 取「怎么修」。
 *
 * 优先用判定内核已经写好的修复建议（`fix`）—— **同一件事只写一次**，
 * 免得报告里的修法与误判清单里的修法对不上。
 *
 * @param item 逐条结果
 * @param actionKind 动作种类
 * @returns 建议动作
 */
function pickAction(item: ArmCaseResult, actionKind: FixActionKind): string {
  const fix = item.fix.trim();
  if (fix.length > 0 && fix !== '无需修' && fix !== '无') return fix;
  return `按 ${actionKind} 处理：查该事件的命中规则与缺失字段，补齐后再判`;
}

/**
 * 预计影响的指标项。
 *
 * @param item 逐条结果
 * @returns 指标名清单
 */
function affectedMetrics(item: ArmCaseResult): string[] {
  const metrics: string[] = [];
  if (item.false_attach) {
    metrics.push('precision');
    metrics.push('orphan_misjudged_as_attached');
  }
  if (item.false_miss) metrics.push('recall');
  if (item.label_mismatch) metrics.push('label_agreement');
  return metrics;
}

// ── 修复清单 ─────────────────────────────────────────────────────────────

/**
 * 一条修复建议（清单里的一行）。
 */
export interface FixItem {
  /** 清单编号（FIX-001 …）。 */
  id: string;
  /** 所属规则。 */
  rule_ids: string[];
  /** 主责规则。 */
  primary_rule: string;
  /** 规则编号的认出来源（便于事后核验归因没有拍脑袋）。 */
  rule_source: MisjudgementClassification['rule_source'];
  /** 缺哪个字段。 */
  missing_fields: string[];
  /** 动作种类。 */
  action_kind: FixActionKind;
  /** 建议动作。 */
  action: string;
  /** 预计影响的指标项。 */
  affected_metrics: string[];
  /** 受影响的样例编号。 */
  affected_case_ids: string[];
  /** 受影响样例条数。 */
  affected_case_count: number;
  /** 优先级（1 = 最高）。 */
  priority: number;
  /** 误判形态。 */
  kind: MisjudgementKind;
}

/**
 * 指标的重要度：数字越大越该先修。
 *
 * 排序用：孤儿误挂（最贵 —— 厂商去查错的日志）> precision > recall > 标签一致性。
 */
const METRIC_WEIGHT: Readonly<Record<string, number>> = {
  orphan_misjudged_as_attached: 4,
  precision: 3,
  recall: 2,
  label_agreement: 1,
};

/**
 * 生成修复清单。
 *
 * 归并口径：**同一条规则 + 同一种形态 + 同一组缺失字段** 归成一条。
 * 这样清单是「改一处、修一批」，而不是「135 行逐条待办」。
 *
 * @param matrix 一臂的混淆矩阵
 * @returns 修复清单（按优先级排序）
 */
export function buildFixList(matrix: ArmMatrix): FixItem[] {
  const classified: MisjudgementClassification[] = [];
  for (const item of matrix.cases) {
    const result = classifyMisjudgement(item);
    if (result !== null) classified.push(result);
  }

  interface Bucket {
    key: string;
    items: MisjudgementClassification[];
  }
  const buckets = new Map<string, Bucket>();
  for (const item of classified) {
    const key = `${item.primary_rule}|${item.kind}|${item.missing_fields.join('、')}`;
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, { key, items: [item] });
      continue;
    }
    bucket.items.push(item);
  }

  const fixItems: FixItem[] = [];
  for (const bucket of buckets.values()) {
    const first = bucket.items[0] as MisjudgementClassification;
    const metrics = new Set<string>();
    const caseIds: string[] = [];
    for (const item of bucket.items) {
      for (const metric of item.affected_metrics) metrics.add(metric);
      caseIds.push(item.case_id);
    }
    fixItems.push({
      id: '',
      rule_ids: first.rule_ids,
      primary_rule: first.primary_rule,
      rule_source: first.rule_source,
      missing_fields: first.missing_fields,
      action_kind: first.action_kind,
      action: first.suggested_action,
      affected_metrics: [...metrics],
      affected_case_ids: caseIds,
      affected_case_count: caseIds.length,
      priority: 0,
      kind: first.kind,
    });
  }

  fixItems.sort((a, b) => {
    const weightA = maxMetricWeight(a.affected_metrics);
    const weightB = maxMetricWeight(b.affected_metrics);
    if (weightA !== weightB) return weightB - weightA;
    if (a.affected_case_count !== b.affected_case_count) {
      return b.affected_case_count - a.affected_case_count;
    }
    return a.primary_rule.localeCompare(b.primary_rule);
  });

  fixItems.forEach((item, index) => {
    item.priority = index + 1;
    item.id = `FIX-${String(index + 1).padStart(3, '0')}`;
  });
  return fixItems;
}

/**
 * 取一组指标里最重要那项的权重。
 *
 * @param metrics 指标名清单
 * @returns 权重（无匹配返回 0）
 */
function maxMetricWeight(metrics: readonly string[]): number {
  let weight = 0;
  for (const metric of metrics) {
    const value = METRIC_WEIGHT[metric] ?? 0;
    if (value > weight) weight = value;
  }
  return weight;
}

// ── 指标快照与门槛 ───────────────────────────────────────────────────────

/**
 * 一臂的指标快照（只有指标，不含逐条结果 —— 台账要轻）。
 */
export interface MetricSnapshot {
  /** 样例总数。 */
  total: number;
  /** 挂对。 */
  tp: number;
  /** 误挂。 */
  fp: number;
  /** 漏挂。 */
  fn: number;
  /** 正确不挂。 */
  tn: number;
  /** 精度。 */
  precision: number;
  /** 召回。 */
  recall: number;
  /** F1。 */
  f1: number;
  /** 拒判率。 */
  abstain_rate: number;
  /** 三档标签一致率。 */
  label_agreement: number;
  /** 孤儿事件被误判成有归属的条数。 */
  orphan_misjudged_as_attached: number;
}

/**
 * 把一臂的混淆矩阵压成指标快照。
 *
 * @param matrix 混淆矩阵
 * @returns 指标快照
 */
export function snapshotArm(matrix: ArmMatrix): MetricSnapshot {
  return {
    total: matrix.total,
    tp: matrix.tp,
    fp: matrix.fp,
    fn: matrix.fn,
    tn: matrix.tn,
    precision: matrix.precision,
    recall: matrix.recall,
    f1: matrix.f1,
    abstain_rate: matrix.abstain_rate,
    label_agreement: matrix.label_agreement,
    orphan_misjudged_as_attached: matrix.orphan_misjudged_as_attached,
  };
}

/**
 * 门槛检查的一条结果。
 */
export interface ThresholdCheck {
  /** 指标名。 */
  metric: string;
  /** 本轮取值。 */
  value: number;
  /** 门槛值。 */
  threshold: number;
  /** 比较方向。 */
  comparison: '>=' | '<=';
  /** 是否达标。 */
  passed: boolean;
  /** 是否未达标（= 需要标红）。 */
  breached: boolean;
  /** 中文说明。 */
  message: string;
}

/**
 * 按 spec.md §6 的三个门槛检查一臂的指标。
 *
 * 门槛常量来自 `src/core/eval/confusion-matrix.ts`（与 spec.md §6 同源，
 * **这里只读不改** —— 改门槛得改 spec.md 并重新裁决，不是代码里随手拧一下的事）。
 *
 * @param snapshot 指标快照
 * @returns 门槛检查结果（三条）
 */
export function checkThresholds(snapshot: MetricSnapshot): ThresholdCheck[] {
  const checks: ThresholdCheck[] = [
    {
      metric: 'precision',
      value: snapshot.precision,
      threshold: GOLD_MIN_PRECISION,
      comparison: '>=',
      passed: snapshot.precision >= GOLD_MIN_PRECISION,
      breached: snapshot.precision < GOLD_MIN_PRECISION,
      message: `precision ${snapshot.precision.toFixed(4)} ${snapshot.precision >= GOLD_MIN_PRECISION ? '≥' : '<'} ${GOLD_MIN_PRECISION}`,
    },
    {
      metric: 'recall',
      value: snapshot.recall,
      threshold: GOLD_MIN_RECALL,
      comparison: '>=',
      passed: snapshot.recall >= GOLD_MIN_RECALL,
      breached: snapshot.recall < GOLD_MIN_RECALL,
      message: `recall ${snapshot.recall.toFixed(4)} ${snapshot.recall >= GOLD_MIN_RECALL ? '≥' : '<'} ${GOLD_MIN_RECALL}`,
    },
    {
      metric: 'orphan_misjudged_as_attached',
      value: snapshot.orphan_misjudged_as_attached,
      threshold: GOLD_MAX_ORPHAN_MISJUDGED,
      comparison: '<=',
      passed: snapshot.orphan_misjudged_as_attached <= GOLD_MAX_ORPHAN_MISJUDGED,
      breached: snapshot.orphan_misjudged_as_attached > GOLD_MAX_ORPHAN_MISJUDGED,
      message: `孤儿事件被误判成有归属 ${snapshot.orphan_misjudged_as_attached} 条 ${snapshot.orphan_misjudged_as_attached <= GOLD_MAX_ORPHAN_MISJUDGED ? '≤' : '>'} ${GOLD_MAX_ORPHAN_MISJUDGED} 条`,
    },
  ];
  return checks;
}

// ── 版本对比 ─────────────────────────────────────────────────────────────

/**
 * 一个迭代版本的快照。
 */
export interface VersionSnapshot {
  /** 版本号（如 `iteration-2`）。 */
  version: string;
  /** 版本标题（人话）。 */
  label: string;
  /** 这一版改了什么。 */
  change_note: string;
  /** 生成时间（ISO）。 */
  generated_at: string;
  /** 产品路径臂指标。 */
  product: MetricSnapshot;
  /** 规则基线臂指标。 */
  baseline: MetricSnapshot;
}

/**
 * 一项指标在两版之间的差。
 */
export interface MetricDelta {
  /** 指标名。 */
  metric: string;
  /** 上一版取值（无上一版为 `null`）。 */
  previous: number | null;
  /** 本版取值。 */
  current: number;
  /** 差值（本版 − 上一版）。 */
  delta: number | null;
  /** 变化方向。 */
  direction: 'up' | 'down' | 'flat' | 'unknown';
  /** **变差**（越低越好的指标变高，或越高的指标变低）。 */
  is_regression: boolean;
  /** 本版取值低于 spec.md §6 门槛。 */
  below_threshold: boolean;
}

/**
 * 指标的方向（越大越好 / 越小越好 / 中性）。
 */
const METRIC_DIRECTION: Readonly<Record<string, 'higher_better' | 'lower_better' | 'neutral'>> = {
  precision: 'higher_better',
  recall: 'higher_better',
  f1: 'higher_better',
  label_agreement: 'higher_better',
  tp: 'higher_better',
  fp: 'lower_better',
  fn: 'lower_better',
  tn: 'neutral',
  abstain_rate: 'neutral',
  orphan_misjudged_as_attached: 'lower_better',
};

/** 参与版本对比的指标（顺序即报告里的呈现顺序）。 */
export const COMPARED_METRICS: readonly string[] = [
  'precision',
  'recall',
  'f1',
  'orphan_misjudged_as_attached',
  'label_agreement',
  'tp',
  'fp',
  'fn',
  'tn',
  'abstain_rate',
];

/**
 * 两版对比的结果。
 */
export interface VersionComparison {
  /** 上一版（没有则为 `null`）。 */
  previous: VersionSnapshot | null;
  /** 本版。 */
  current: VersionSnapshot;
  /** 产品路径臂逐指标差。 */
  product_deltas: MetricDelta[];
  /** 规则基线臂逐指标差。 */
  baseline_deltas: MetricDelta[];
  /** 产品路径臂**回退**的指标（变差）。 */
  regressions: MetricDelta[];
  /** 产品路径臂**改善**的指标（变好）。 */
  improvements: MetricDelta[];
  /** 门槛检查结果。 */
  threshold_checks: ThresholdCheck[];
  /** **未达门槛**的项（报告里标红）。 */
  breached: ThresholdCheck[];
}

/**
 * 取一臂快照里的某个指标值。
 *
 * @param snapshot 指标快照
 * @param metric 指标名
 * @returns 取值（未知指标返回 `undefined`）
 */
function metricValue(snapshot: MetricSnapshot, metric: string): number | undefined {
  const record = snapshot as unknown as Record<string, number>;
  return record[metric];
}

/**
 * 比两版指标。
 *
 * @param previous 上一版快照（无则 `null`）
 * @param current 本版快照
 * @returns 对比结果
 */
export function compareVersions(
  previous: VersionSnapshot | null,
  current: VersionSnapshot,
): VersionComparison {
  const productDeltas =
    previous === null ? [] : diffSnapshots(previous.product, current.product);
  const baselineDeltas =
    previous === null ? [] : diffSnapshots(previous.baseline, current.baseline);

  const thresholdChecks = checkThresholds(current.product);
  const breached = thresholdChecks.filter((check) => check.breached);

  const regressions = productDeltas.filter((delta) => delta.is_regression);
  const improvements = productDeltas.filter(
    (delta) => delta.direction !== 'unknown' && !delta.is_regression && delta.delta !== 0,
  );

  return {
    previous,
    current,
    product_deltas: productDeltas,
    baseline_deltas: baselineDeltas,
    regressions,
    improvements,
    threshold_checks: thresholdChecks,
    breached,
  };
}

/**
 * 比两臂快照的逐指标差。
 *
 * @param previous 上一版
 * @param current 本版
 * @returns 逐指标差
 */
function diffSnapshots(previous: MetricSnapshot, current: MetricSnapshot): MetricDelta[] {
  const thresholds = new Map<string, number>();
  for (const check of checkThresholds(current)) thresholds.set(check.metric, check.threshold);

  const deltas: MetricDelta[] = [];
  for (const metric of COMPARED_METRICS) {
    const before = metricValue(previous, metric);
    const after = metricValue(current, metric);
    if (before === undefined || after === undefined) continue;
    const delta = after - before;
    const direction = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
    const orientation = METRIC_DIRECTION[metric] ?? 'neutral';
    let isRegression = false;
    if (orientation === 'higher_better' && delta < 0) isRegression = true;
    if (orientation === 'lower_better' && delta > 0) isRegression = true;
    const threshold = thresholds.get(metric);
    const belowThreshold =
      threshold !== undefined &&
      (orientation === 'higher_better' ? after < threshold : after > threshold);
    deltas.push({
      metric,
      previous: before,
      current: after,
      delta,
      direction,
      is_regression: isRegression,
      below_threshold: belowThreshold,
    });
  }
  return deltas;
}

// ── 迭代台账 ─────────────────────────────────────────────────────────────

/**
 * 迭代台账（全部版本的快照）。
 */
export interface IterationLedger {
  /** 版本清单，按时间先后。 */
  iterations: VersionSnapshot[];
}

/**
 * 往台账里追加一个版本。
 *
 * 同版本号重复追加时**覆盖**（重跑同一版不应让台账长两条）。
 *
 * @param ledger 现有台账
 * @param snapshot 新版本快照
 * @returns 新台账
 */
export function appendIteration(
  ledger: IterationLedger,
  snapshot: VersionSnapshot,
): IterationLedger {
  const iterations = ledger.iterations.filter((item) => item.version !== snapshot.version);
  iterations.push(snapshot);
  return { iterations };
}

/**
 * 从台账里取上一版（最后一版）。
 *
 * @param ledger 台账
 * @returns 上一版快照；台账为空返回 `null`
 */
export function previousIteration(ledger: IterationLedger): VersionSnapshot | null {
  if (ledger.iterations.length === 0) return null;
  return ledger.iterations[ledger.iterations.length - 1] ?? null;
}

// ── 报告渲染（修复清单）─────────────────────────────────────────────────

/**
 * 一臂的修复清单（连同臂名，便于报告分栏渲染）。
 */
export interface ArmFixList {
  /** 臂名。 */
  arm: string;
  /** 臂的中文名。 */
  arm_label: string;
  /** 修复清单。 */
  items: FixItem[];
}

/**
 * 渲染「修复清单」小节（Markdown）。
 *
 * 每条一行：**优先级 · 所属规则 · 缺哪个字段 · 改哪里 · 影响哪个指标 · 涉及哪些样例**。
 *
 * @param lists 各臂的修复清单
 * @returns Markdown 文本
 */
export function renderFixListMarkdown(lists: readonly ArmFixList[]): string {
  const lines: string[] = [];
  lines.push('## 七、修复清单（按规则归因 · 改哪里）');
  lines.push('');
  lines.push(
    '第三节的误判清单是**逐条**的；这里是**归并后**的：' +
      '同一条规则、同一种形态、同一组缺失字段的误判合成一条 —— ' +
      '**改一处、修一批**，而不是 19 行逐条待办。',
  );
  lines.push('');

  for (const list of lists) {
    lines.push(`### ${list.arm_label}`);
    lines.push('');
    if (list.items.length === 0) {
      lines.push('**无待修项** —— 该臂在金标准上逐条一致，没有可归因的误判。');
      lines.push('');
      continue;
    }
    lines.push('| 优先级 | 所属规则 | 缺哪个字段 | 改哪里 | 怎么改 | 影响哪个指标 | 涉及样例 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const item of list.items) {
      lines.push(
        `| ${item.priority} | ${item.rule_ids.join(' / ')} | ` +
          `${item.missing_fields.join(' / ') || '—'} | ${item.action_kind} | ${item.action} | ` +
          `${item.affected_metrics.join(' / ')} | ${item.affected_case_count} 条` +
          `（${item.affected_case_ids.slice(0, 3).join('、')}` +
          `${item.affected_case_ids.length > 3 ? ' …' : ''}） |`,
      );
    }
    lines.push('');
    lines.push(
      '动作落点：' +
        list.items
          .map(
            (item) =>
              `「${item.action_kind}」→ ${FIX_ACTION_KIND_HINTS[item.action_kind]}`,
          )
          .filter((value, index, all) => all.indexOf(value) === index)
          .join('；'),
    );
    lines.push('');
  }
  return lines.join('\n');
}

// ── 报告渲染（迭代记录）─────────────────────────────────────────────────

/** 标红文字（指标回退）。 */
export const REGRESSION_TEXT = '〔回退〕';
/** 标红文字（未达门槛）。 */
export const BREACH_TEXT = '〔未达标〕';

/**
 * 标红选项。
 *
 * 颜色**从设计令牌取**（`design-system/tokens.json` 的 `color-danger`），
 * 不在本模块里写死十六进制 —— 令牌是颜色的唯一出处
 * （`tests/test_tokens.ts` 会扫 `src/`，裸色值一律算违规）。
 */
export interface MarkerOptions {
  /** 标红用的颜色值（取设计令牌里的 danger 语义色）。 */
  dangerColor: string;
}

/**
 * 生成「指标回退」标红标记。
 *
 * @param options 标红选项
 * @returns HTML 片段
 */
export function regressionMark(options: MarkerOptions): string {
  return `<span style="color:${options.dangerColor}">${REGRESSION_TEXT}</span>`;
}

/**
 * 生成「未达门槛」标红标记。
 *
 * @param options 标红选项
 * @returns HTML 片段
 */
export function breachMark(options: MarkerOptions): string {
  return `<span style="color:${options.dangerColor}">${BREACH_TEXT}</span>`;
}

/**
 * 数值格式化（保留四位小数，整数原样）。
 *
 * @param value 数值
 * @returns 字符串
 */
function num(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(4);
}

/**
 * 渲染「迭代记录」小节（Markdown）。
 *
 * 三块内容：
 *
 * 1. **版本对照**：本轮 vs 上一轮，逐指标并排，差的标红；
 * 2. **指标回退保护**：spec.md §6 的三个门槛逐条核对，未达标的标红；
 * 3. **历史迭代**：全部版本的指标流水。
 *
 * @param comparison 版本对比结果
 * @param ledger 迭代台账
 * @param options 标红选项（颜色取自设计令牌）
 * @returns Markdown 文本
 */
export function renderIterationMarkdown(
  comparison: VersionComparison,
  ledger: IterationLedger,
  options: MarkerOptions,
): string {
  const lines: string[] = [];
  const current = comparison.current;
  const regression = regressionMark(options);
  const breach = breachMark(options);

  lines.push('## 六、迭代记录（改了什么 → 指标变化）');
  lines.push('');
  lines.push(
    '每一版都把「这一版改了什么」与「指标动了多少」写在同一张表里 —— ' +
      '**只报本轮数字不算闭环，能说清相对上一版动了什么才算**。',
  );
  lines.push('');

  // ── 6.1 版本对照 ──
  lines.push('### 6.1 本轮 vs 上一轮');
  lines.push('');
  if (comparison.previous === null) {
    lines.push('（无上一版可比 —— 这是台账里的第一版。）');
    lines.push('');
  } else {
    const previous = comparison.previous;
    lines.push(
      `上一版 **${previous.version}**（${previous.label}） → 本版 **${current.version}**（${current.label}）`,
    );
    lines.push('');
    lines.push('| 指标项 | 上一版 | 本版 | 变化 | 判定 |');
    lines.push('|---|---|---|---|---|');
    for (const delta of comparison.product_deltas) {
      const changed = delta.delta === null ? '—' : `${delta.delta > 0 ? '+' : ''}${num(delta.delta)}`;
      let verdict = '持平';
      if (delta.is_regression) verdict = regression;
      else if (delta.direction === 'up' || delta.direction === 'down') verdict = '改善';
      if (delta.below_threshold) verdict = `${verdict} ${breach}`;
      lines.push(
        `| ${delta.metric} | ${delta.previous === null ? '—' : num(delta.previous)} | ` +
          `${num(delta.current)} | ${changed} | ${verdict} |`,
      );
    }
    lines.push('');
    lines.push(
      `本版变更说明：${current.change_note}`,
    );
    lines.push('');
    if (comparison.regressions.length === 0) {
      lines.push('**本轮无指标回退。**');
    } else {
      lines.push(
        `**本轮有 ${comparison.regressions.length} 项指标回退**：${comparison.regressions
          .map((delta) => `${delta.metric}（${num(delta.previous ?? 0)} → ${num(delta.current)}）`)
          .join('、')} —— 按修复清单逐条处理后再跑一遍本命令。`,
      );
    }
    lines.push('');
  }

  // ── 6.2 指标回退保护 ──
  lines.push('### 6.2 指标回退保护（spec.md §6 门槛）');
  lines.push('');
  lines.push('| 指标 | 本轮值 | 门槛 | 判定 |');
  lines.push('|---|---|---|---|');
  for (const check of comparison.threshold_checks) {
    lines.push(
      `| ${check.metric} | ${num(check.value)} | ${check.comparison} ${num(check.threshold)} | ` +
        `${check.breached ? breach : '达标'} |`,
    );
  }
  lines.push('');
  if (comparison.breached.length === 0) {
    lines.push('三个门槛全部达标。');
  } else {
    lines.push(
      `**${comparison.breached.length} 项未达标**：${comparison.breached
        .map((check) => check.message)
        .join('；')} —— 报告标红，不因「上一版更低」而放过。`,
    );
  }
  lines.push('');

  // ── 6.3 历史迭代 ──
  lines.push('### 6.3 历史迭代');
  lines.push('');
  if (ledger.iterations.length === 0) {
    lines.push('（无）');
  } else {
    lines.push('| 版本 | 时间 | 改了什么 | precision | recall | 拒判率 | 孤儿误挂 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const item of ledger.iterations) {
      lines.push(
        `| ${item.version} | ${item.generated_at} | ${item.change_note} | ` +
          `${num(item.product.precision)} | ${num(item.product.recall)} | ` +
          `${(item.product.abstain_rate * 100).toFixed(2)}% | ` +
          `${item.product.orphan_misjudged_as_attached} |`,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}
