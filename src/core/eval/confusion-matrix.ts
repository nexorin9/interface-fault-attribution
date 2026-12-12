/**
 * 金标准混淆矩阵（任务 20 · 判定内核 M2 的证伪环节）。
 *
 * ── 这个模块回答什么 ────────────────────────────────────────────────────
 *
 * 「本产品比现状好多少」这句话，如果不落到数字上，就是一句广告。
 * 本模块把金标准夹具（`tests/gold/`，**人工标注**）当**考卷**，把两条判定路径当**考生**：
 *
 * | 臂 | 是什么 | 模拟的是谁 |
 * |----|--------|-----------|
 * | `baseline`（规则基线） | 只查字典：查错误码字典 → 查接口目录 → 全文 grep 单号 | 信息科**现在**的做法（导日志 → grep → 翻群 → 手写工单） |
 * | `product`（规则 + 模型） | 归属索引引擎（解析 + 路由 + R1–R14）+ R1–R4 守门链 + 判定内核 | 本产品的主路径 |
 *
 * 两条臂跑的是**同一批样例**，逐条比，差异指名到
 * 「这条属于哪条规则、缺哪个字段、该怎么修」（`misjudgements` 清单）。
 *
 * ── 指标口径 ────────────────────────────────────────────────────────────
 *
 * 正类 = **归属成立**（`settled`，挂到了唯一一张业务单据）。
 * 负类 = **不产出归属结论**（`orphan` 无主 / `reject` 拒判转人工）。
 *
 * - `precision` = 判成「挂上了」且真的挂对了的比例。**误挂是这套系统最贵的错**：
 *   把 A 单的失败挂到 B 单上，厂商去查 B 单的日志，整条链路都白跑。
 * - `recall` = 该挂的挂上了多少 —— 漏挂意味着这次故障没人管。
 * - **拒判率** = 不产出归属结论的比例。这个数是**刻意做高**的：
 *   宁可转人工，不可乱挂（R6 无主不得强行归因 / R7 多主不替人选）。
 * - **孤儿事件被误判成有归属 = 0** —— 硬门槛，单独统计。
 *
 * 「挂上了但挂错单号」同时计入 FP 与 FN：它既是误挂（精度），也是漏挂（召回）。
 *
 * ── 为什么正类取 settled 而不是 reject ────────────────────────────────────
 *
 * 因为这套系统的价值是**少让人白跑**。若把「该转人工的也挂上了」记成误挂，
 * 等于逼着产品去乱挂单；真正的危害只有一种：**不该挂的挂上了，而且挂错了**。
 * 所以正类取 settled，`reject` 与 `orphan` 合并成负类，另外单列**标签级差异**
 * （二分类判对、但三档标签不同），把口径分歧显式暴露出来而不是藏进指标里。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 参考实现 1：`github_ref/macro/crates/agent_runtime_protocol/src/testing.rs` L87-95
 *
 * ```rust
 * /// A direction-labelled wire test.
 * /// Outbound messages are compared using [`serde_json::Value`] equality.
 * ```
 *
 * —— 源产品把**同一份 transcript 在两个方向上逐条比对**，不一致时指名
 * 「哪一个方向、期望什么、实际什么」。它不比「谁更好」，只比「两边是否一致」。
 * 融合后：本模块就是同一批金标准样例的**两个方向** ——
 * 方向一「规则基线」与方向二「产品路径」逐条比对，差异指名到规则与字段。
 * **本模块只负责产出两个方向的答案，不负责下结论**（结论在 `src/cli/gold-matrix.ts`）。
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
 * ── 夹具装载器为什么从 `tests/support/` 借 ───────────────────────────────
 *
 * 夹具的字段格式、逐字回源校验、门槛常量都已经在
 * `tests/support/gold-loader.ts` 里定好。**再写一份就等于两份格式定义**，
 * 迟早漂。这里直接借用它，格式只有一处定义；模块本身不产夹具，只读夹具并判定。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseGatewayLog } from '../../adapters/file-drop/parse.ts';
import { baselineAttribute } from '../rules/baseline.ts';
import { routeWithSummary, type RoutableRecord, type RoutedEvent } from '../attribution/router.ts';
import { checkHardGates, RESPONSIBLE_ROLES, type ConclusionDraft } from '../rules/gates.ts';
import {
  guessFailureStage,
  resolveClassifyConfig,
  resolveOwnerRole,
} from '../attribution/classify.ts';
import { InterfaceRegistry } from '../fingerprint/interface-registry.ts';
import { ORPHAN_REASONS, type GoldVerdict } from '../types.ts';
import {
  GOLD_SOURCES_DIR,
  loadGoldCases,
  type GoldCase,
} from '../../../tests/support/gold-loader.ts';

// ── 指标门槛（与 spec.md §6 一致）────────────────────────────────────────

/** 精度门槛：判成「挂上了」且挂对了的比例。 */
export const GOLD_MIN_PRECISION = 0.9;
/** 召回门槛：该挂的挂上了多少。 */
export const GOLD_MIN_RECALL = 0.85;
/** 孤儿事件被误判成有归属的条数上限（硬门槛，必须为 0）。 */
export const GOLD_MAX_ORPHAN_MISJUDGED = 0;

/** 判定臂。 */
export type EvalArm = 'baseline' | 'product';

/** 两条臂的中文名。 */
export const ARM_LABELS: Readonly<Record<EvalArm, string>> = {
  baseline: '规则基线（仅字典匹配 · 对照现状做法）',
  product: '规则 + 模型（产品真实路径 · 归属索引 + 守门链）',
};

// ── 单条样例的结果 ───────────────────────────────────────────────────────

/** 一条样例在某一臂上的判定结果。 */
export interface ArmCaseResult {
  /** 样例编号。 */
  case_id: string;
  /** 人工标注的期望判定。 */
  expected_verdict: GoldVerdict;
  /** 人工标注的期望单号。 */
  expected_business_key: string | null;
  /** 该臂给出的判定。 */
  predicted_verdict: GoldVerdict;
  /** 该臂给出的单号。 */
  predicted_business_key: string | null;
  /** 归属是否判对（正类 = 挂上了且单号相等）。 */
  attachment_correct: boolean;
  /** 误挂：判成挂上了，但不该挂（或挂错了单）。 */
  false_attach: boolean;
  /** 漏挂：该挂的没挂上。 */
  false_miss: boolean;
  /** 标签级差异：二分类判对，但三档标签不同（如 orphan ↔ reject）。 */
  label_mismatch: boolean;
  /** 动作是否被守门链降级为待人工（R3 / R4 不过；**不影响归属判定**）。 */
  downgraded: boolean;
  /** 标签级差异的说明。 */
  label_note: string;
  /** 命中的规则编号。 */
  rules: string[];
  /** 缺失或冲突的字段。 */
  missing_fields: string[];
  /** 中文说明（判定理由）。 */
  reason: string;
  /** 误判归因：错在哪条规则 / 哪个缺口。 */
  culprit: string;
  /** 怎么修。 */
  fix: string;
  /** 负样本类别。 */
  negative_category: string[];
  /** 证据定位串（产品路径臂才有）。 */
  locators: string[];
}

/** 一臂的混淆矩阵。 */
export interface ArmMatrix {
  /** 臂名。 */
  arm: EvalArm;
  /** 臂的中文名。 */
  arm_label: string;
  /** 样例总数。 */
  total: number;
  /** 判对且挂对了。 */
  tp: number;
  /** 误挂（挂上了但不该挂 / 挂错了单）。 */
  fp: number;
  /** 漏挂（该挂没挂）。 */
  fn: number;
  /** 正确地不挂。 */
  tn: number;
  /** 精度。 */
  precision: number;
  /** 召回。 */
  recall: number;
  /** F1。 */
  f1: number;
  /** 拒判率：不产出归属结论的比例。 */
  abstain_rate: number;
  /** 三档标签一致率。 */
  label_agreement: number;
  /** 孤儿事件被误判成有归属的条数（门槛 0）。 */
  orphan_misjudged_as_attached: number;
  /** 逐条结果。 */
  cases: ArmCaseResult[];
  /** 误判清单。 */
  misjudgements: ArmCaseResult[];
  /** 标签级差异清单。 */
  label_mismatches: ArmCaseResult[];
  /** 按负样本类别统计的误判分布。 */
  by_category: Record<string, { total: number; wrong: number }>;
}

// ── 评测环境 ─────────────────────────────────────────────────────────────

/** 评测环境：两臂共用的字典资产与源日志读取器。 */
export interface EvalEnvironment {
  /** 接口目录。 */
  registry: InterfaceRegistry;
  /** 已登记的接口编码（大写）。 */
  known_interfaces: ReadonlySet<string>;
  /** 接口编码 → 接口目录里的 owner 字段。 */
  interface_owners: ReadonlyMap<string, string>;
  /** 读一份源日志的原始字节。 */
  readSource: (sourceFile: string) => Uint8Array;
}

/**
 * 建评测环境。
 *
 * @param options 接口目录路径（缺省读 `config/interface-registry.json`）
 * @returns 评测环境
 */
export async function createEvalEnvironment(
  options: { registry_path?: string | undefined } = {},
): Promise<EvalEnvironment> {
  const registry = await InterfaceRegistry.load(
    options.registry_path === undefined ? {} : { path: options.registry_path },
  );
  const known = new Set<string>();
  const owners = new Map<string, string>();
  for (const entry of registry.entries()) {
    known.add(entry.code);
    if (entry.owner !== undefined) owners.set(entry.code, entry.owner);
  }
  return {
    registry,
    known_interfaces: known,
    interface_owners: owners,
    readSource: (sourceFile: string): Uint8Array =>
      readFileSync(join(GOLD_SOURCES_DIR, sourceFile)),
  };
}

// ── 规则基线臂（对照现状做法）────────────────────────────────────────────

/** 基线用的日志头（只取字段串，不做归因）。 */
const BASELINE_HEADER = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?\s+\[[A-Za-z]{3,8}\s*\]\s*(.*)$/;
/** 基线用的 key=value（只取第一段裸串）。 */
const BASELINE_KV = /([a-zA-Z_][a-zA-Z0-9_]*)=("[^"]*"|[^\s]+)/g;

/**
 * 从片段里取出接口编码与错误码（**独立于产品解析器**）。
 *
 * 为什么自己写一份：两条臂必须是**独立**的判定路径。
 * 拿产品解析器的结论去喂基线，比的就不是「规则 vs 规则」，而是「自己 vs 自己」。
 *
 * @param text 日志片段
 * @returns 接口编码与错误码
 */
function baselineHeadFields(text: string): { interface_code: string; error_code: string } {
  let interface_code = '';
  let error_code = '';
  for (const line of text.split('\n')) {
    const header = BASELINE_HEADER.exec(line.trim());
    if (header === null) continue;
    const rest = header[1] ?? '';
    BASELINE_KV.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = BASELINE_KV.exec(rest)) !== null) {
      const key = match[1] ?? '';
      const raw = match[2] ?? '';
      const value = raw.startsWith('"') ? raw.slice(1, -1) : raw;
      if (key === 'iface' || key === 'interface') interface_code = value;
      if (key === 'code' || key === 'error_code') error_code = value;
    }
    break;
  }
  return { interface_code, error_code };
}

/**
 * 跑「规则基线」这一臂。
 *
 * ��模拟的是信息科现在的做法：拿错误码查字典 → 拿接口编码查目录 → 全文 grep 单号。
 * 不查流水号可信度、不查单号种类、不查畸形单号、不跨源、不跑守门链。
 *
 * @param cases 金标准样例
 * @param env 评测环境
 * @returns 混淆矩阵
 */
export function evaluateBaselineArm(
  cases: readonly GoldCase[],
  env: EvalEnvironment,
): ArmMatrix {
  const results: ArmCaseResult[] = [];
  for (const item of cases) {
    const head = baselineHeadFields(item.input.snippet);
    const decision = baselineAttribute({
      interface_code: head.interface_code,
      error_code: head.error_code,
      snippet: item.input.snippet,
      known_interfaces: env.known_interfaces,
    });
    results.push(
      buildCaseResult({
        item,
        predicted_verdict: decision.verdict,
        predicted_business_key: decision.business_key,
        reason: decision.reason,
        rules: decision.basis,
        missing_fields: baselineMissingFields(decision.reason),
        culprit: baselineCulprit(decision.verdict, item.expected_verdict),
        fix: baselineFix(decision.verdict, item.expected_verdict),
        locators: [],
      }),
    );
  }
  return summarize('baseline', results);
}

/**
 * 规则基线的「缺哪个字段」：从它自己的拒判理由里反推。
 *
 * @param reason 基线的中文理由
 * @returns 缺失字段清单
 */
function baselineMissingFields(reason: string): string[] {
  if (reason.includes('错误码')) return ['错误码字典条目'];
  if (reason.includes('接口编码')) return ['接口目录条目'];
  if (reason.includes('候选单号')) return ['唯一业务单号'];
  if (reason.includes('抽不到业务单号')) return ['业务单号'];
  return [];
}

/**
 * 规则基线的误判归因。
 *
 * @param predicted 基线判定
 * @param expected 人工标注判定
 * @returns 归因一句话
 */
function baselineCulprit(predicted: GoldVerdict, expected: GoldVerdict): string {
  if (predicted === 'settled' && expected !== 'settled') {
    return '基线宽松抽键（≥6 位数字即认单号，且不剔除流水号位）';
  }
  if (predicted !== 'settled' && expected === 'settled') {
    return '基线把「字典查不到」当成「判不了」';
  }
  if (predicted !== expected) {
    return '基线的三档口径与人工口径不一致（orphan / reject 分界）';
  }
  return '无';
}

/**
 * 规则基线的「怎么修」。
 *
 * @param predicted 基线判定
 * @param expected 人工标注判定
 * @returns 修复方向一句话
 */
function baselineFix(predicted: GoldVerdict, expected: GoldVerdict): string {
  if (predicted === 'settled' && expected !== 'settled') {
    return '收紧单号形状校验（R14：位数 / 全角 / 分隔符），并把流水号位从抽键范围里剔除（R7 / R12）';
  }
  if (predicted !== 'settled' && expected === 'settled') {
    return '字典未命中时仍按「三元组齐备 + 唯一单号」判定（R1 / R7），错误码字典只作辅助不作门槛';
  }
  if (predicted !== expected) {
    return '按金标准 §2 的三档口径统一：orphan 只留给「抽不出单号」，其余拒判归 reject';
  }
  return '无需修';
}

// ── 产品真实路径臂（规则 + 模型）─────────────────────────────────────────

/** 产品臂的事件判定严重度序（越大越严重）。 */
const VERDICT_SEVERITY: Readonly<Record<GoldVerdict, number>> = {
  settled: 0,
  orphan: 1,
  reject: 2,
};

/**
 * 把一条样例在产品路径下的若干事件收敛成一个样例级判定。
 *
 * 一条样例可能覆盖**多个事件**（例如同一流水号先后带了两张单）。
 * 收敛规则：**最严重的一档说了算**；全部 settled 但单号不一致 ⇒ 判 reject（多主）。
 *
 * @param events 路由出来的事件
 * @returns 样例级判定与单号
 */
function collapseEvents(events: readonly RoutedEvent[]): {
  verdict: GoldVerdict;
  business_key: string | null;
  reason: string;
  rules: string[];
} {
  if (events.length === 0) {
    return { verdict: 'reject', business_key: null, reason: '没有事件', rules: [] };
  }
  let worst = events[0] as RoutedEvent;
  for (const item of events) {
    if (VERDICT_SEVERITY[item.gold_verdict] > VERDICT_SEVERITY[worst.gold_verdict]) worst = item;
  }
  if (worst.gold_verdict === 'settled') {
    const keys = new Set(
      events
        .filter((item) => item.gold_verdict === 'settled')
        .map((item) => item.business_key ?? ''),
    );
    if (keys.size > 1) {
      return {
        verdict: 'reject',
        business_key: null,
        reason: `同一段日志里出现 ${keys.size} 个互不相容的业务单号（${[...keys].join('、')}）：多主即拒判`,
        rules: ['R6', 'R7'],
      };
    }
    return {
      verdict: 'settled',
      business_key: [...keys][0] ?? null,
      reason: worst.reason,
      rules: worst.rules,
    };
  }
  return {
    verdict: worst.gold_verdict,
    business_key: null,
    reason: worst.reason,
    rules: worst.rules,
  };
}

/**
 * 拒判原因码 → 「缺哪个字段 / 怎么修」。
 *
 * @param reason_code 拒判原因码
 * @returns 字段清单与修复方向
 */
function explainRejectReason(reason_code: string | undefined): {
  missing_fields: string[];
  culprit: string;
  fix: string;
} {
  switch (reason_code) {
    case ORPHAN_REASONS.NO_INTERFACE_CODE:
      return {
        missing_fields: ['接口编码'],
        culprit: 'R1 三元组不齐：缺接口编码',
        fix: '日志必须带 iface=；缺了就无法定位到具体哪一次调用（R1）',
      };
    case ORPHAN_REASONS.NO_REQUEST_SERIAL:
      return {
        missing_fields: ['请求流水号'],
        culprit: 'R1 三元组不齐：缺请求流水号',
        fix: '日志必须带 serial=；缺了就没法与业务单据建立唯一联系（R1）',
      };
    case ORPHAN_REASONS.NO_TIMESTAMP:
      return {
        missing_fields: ['发生时间'],
        culprit: 'R1 三元组不齐：缺发生时间',
        fix: '日志必须带时间戳；缺了算不出时间窗（R1）',
      };
    case ORPHAN_REASONS.MALFORMED_REQUEST_SERIAL:
      return {
        missing_fields: ['请求流水号（形状不合法）'],
        culprit: 'R12 流水号可信度：形状不符本院格式',
        fix: '流水号须为 REQ + 8 位日期 + 可选 6 位序号；不可信就不作幂等键（R12）',
      };
    case ORPHAN_REASONS.REQUEST_ID_NOT_DISTINGUISHABLE:
      return {
        missing_fields: ['请求流水号（与业务单号不可区分）'],
        culprit: 'R12 流水号可信度：流水号位填的是业务单号',
        fix: '流水号位不得填业务单号；否则请求标识与归属键不可区分（R12）',
      };
    case ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY:
      return {
        missing_fields: ['唯一业务单号'],
        culprit: 'R7 多主即拒判：抽到多个互不相容的单号',
        fix: '一行只承载一笔业务单据；多主不替人选，转人工判读（R7）',
      };
    case ORPHAN_REASONS.MALFORMED_BUSINESS_KEY:
      return {
        missing_fields: ['合法形状的业务单号'],
        culprit: 'R14 畸形单号：单号位数不足 / 带空格 / 全角',
        fix: '单号须满足本院编号规范（12–16 位）；畸形单号不补位、不归一（R14）',
      };
    case ORPHAN_REASONS.KEY_KIND_MISMATCH:
      return {
        missing_fields: ['与接口语义相符的单号种类'],
        culprit: 'R13 单号种类 × 接口语义不符',
        fix: '接口目录登记该接口管的单据种类；种类不符的单号不挂（R13）',
      };
    case ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT:
      return {
        missing_fields: ['与先到者一致的业务单号'],
        culprit: 'R5 期望值一次性消费：同一请求已被别的事件认领',
        fix: '一个请求只能被一个事件认领；后到者转人工，不得改绑（R5）',
      };
    case ORPHAN_REASONS.NO_BUSINESS_KEY:
      return {
        missing_fields: ['业务单号'],
        culprit: 'R6 无主不得强行归因：抽不到合法业务单号',
        fix: '日志须带 biz= 位且单号合法；抽不到只计数，不产出影响面结论（R6）',
      };
    default:
      return {
        missing_fields: [],
        culprit: '未分类的拒判',
        fix: '查该事件的 orphan_reason 与规则编号',
      };
  }
}

/**
 * 跑「规则 + 模型（产品真实路径）」这一臂。
 *
 * 路径与生产**逐字同源**：
 * `parseGatewayLog`（真实字节 → 编码探测 / 续行合并 / 截断跳过）
 * → `routeWithSummary`（归属索引引擎：R1 / R6 / R7 / R12 / R13 / R14）
 * → `checkHardGates`（R1–R4 守门链）。
 *
 * **模型在这一臂里的位置**（必须写清楚，否则数字会被误读）：
 * 归属标签由**确定性内核**给出，模型**无权**改写它 ——
 * R6 / R7 明令「模型不得替人选归属」，R25 明令「模型说的还得再过一次守门」。
 * 所以归属这一项的数字与模型是否可达**无关**；
 * 模型的增益在**语义分类**（错在哪一步、要不要补发）上，
 * 而金标准只标归属，不标语义，**故模型对语义分类的增益在本夹具上不可测**。
 *
 * @param cases 金标准样例
 * @param env 评测环境
 * @returns 混淆矩阵
 */
export function evaluateProductArm(
  cases: readonly GoldCase[],
  env: EvalEnvironment,
): ArmMatrix {
  const results: ArmCaseResult[] = [];
  const parsedCache = new Map<string, ReturnType<typeof parseGatewayLog>>();

  for (const item of cases) {
    const file = item.input.source_file;
    let parsed = parsedCache.get(file);
    if (parsed === undefined) {
      parsed = parseGatewayLog(env.readSource(file));
      parsedCache.set(file, parsed);
    }

    const wanted = new Set(item.input.source_lines);
    const records = parsed.records.filter((record) => wanted.has(record.line_no));

    // ── 解析阶段就把它挡住了：截断 / 解不开 / 非失败级别 / 缺关键字段 ──
    if (records.length === 0) {
      const detail = explainParseRejection(parsed.stats, item);
      results.push(
        buildCaseResult({
          item,
          predicted_verdict: 'reject',
          predicted_business_key: null,
          reason: detail.reason,
          rules: detail.rules,
          missing_fields: detail.missing_fields,
          culprit: detail.culprit,
          fix: detail.fix,
          locators: [],
        }),
      );
      continue;
    }

    const routed = routeWithSummary(records as RoutableRecord[], { file_label: file });
    const collapsed = collapseEvents(routed.events);

    // ── 守门链（R1–R4）：定位不到具体调用 ⇒ 拒判；结论单要素不全 ⇒ 动作降级 ──
    //
    // 注意两条的**归属含义不同**（R25）：
    // - R1 / R2 不过 ⇒ 事件定位不到具体哪一次调用 ⇒ **归属作废**，判 reject；
    // - R3 / R4 不过 ⇒ 语义结论仍成立（挂在哪张单上不变），只是结论单要素不全、
    //   不可直接执行 ⇒ **动作**降级为待人工。归属判定本身不受影响。
    let verdict: GoldVerdict = collapsed.verdict;
    let businessKey = collapsed.business_key;
    let reason = collapsed.reason;
    const rules = [...collapsed.rules];
    let missingFields: string[] = [];
    let culprit = '无';
    let fix = '无需修';
    let downgraded = false;

    if (verdict === 'settled') {
      const event = (routed.events.find((item2) => item2.gold_verdict === 'settled') ??
        routed.events[0]) as RoutedEvent;
      const gates = checkHardGates({
        event: event.event,
        conclusion: buildConclusionDraft(event, env),
        now: new Date().toISOString(),
      });
      if (!gates.passed) {
        const detail = gates.outcomes
          .filter((outcome) => !outcome.passed)
          .map((outcome) => `${outcome.rule} ${outcome.message}`)
          .join('；');
        if (gates.failed_rules.some((rule) => rule === 'R1' || rule === 'R2')) {
          verdict = 'reject';
          businessKey = null;
          culprit = `守门链未过：${gates.failed_rules.join('/')}`;
          fix = '补齐三元组与原始日志行锚点后再判（R1 / R2）';
          missingFields = ['可定位的调用与证据行'];
        } else {
          downgraded = true;
          culprit = `守门链未过：${gates.failed_rules.join('/')}`;
          fix = '结论单补齐失败步 / 影响单据 / 建议动作 / 责任岗位与时限后再判（R3 / R4）';
          missingFields = ['结论单要素'];
          reason = `${reason}；${detail}：动作降级为待人工，归属判定不变`;
        }
        reason = `${reason}；${detail}`;
        rules.push(...gates.failed_rules);
      }
    } else {
      const explained = explainRejectReason(
        routed.events.find((item2) => item2.gold_verdict !== 'settled')?.orphan_reason,
      );
      missingFields = explained.missing_fields;
      culprit = explained.culprit;
      fix = explained.fix;
    }

    const locators = routed.events.flatMap((item2) =>
      item2.event.evidence_refs.map((ref) => ref.locator),
    );

    results.push(
      buildCaseResult({
        item,
        predicted_verdict: verdict,
        predicted_business_key: businessKey,
        reason,
        rules,
        missing_fields: missingFields,
        culprit,
        fix,
        locators,
        downgraded,
      }),
    );
  }

  return summarize('product', results);
}

/**
 * 解析阶段没产出记录时，说清是被哪一条挡住了。
 *
 * @param stats 解析统计
 * @param item 金标准样例
 * @returns 说明与归因
 */
function explainParseRejection(
  stats: ReturnType<typeof parseGatewayLog>['stats'],
  item: GoldCase,
): {
  reason: string;
  rules: string[];
  missing_fields: string[];
  culprit: string;
  fix: string;
} {
  const lines = item.input.source_lines;
  const marker = `${item.input.source_file}:${lines.join(',')}`;
  if (item.input.encoding === 'undecodable') {
    return {
      reason: `解析阶段未产出记录：${marker} 的字节两种编码都解不开`,
      rules: ['R2'],
      missing_fields: ['可解码的日志正文'],
      culprit: '解码失败：整行字节非法',
      fix: '跳过并计数，不猜单号（R2：失败不得静默丢弃，须可回查 ⇒ 但不可回查的行不进归因）',
    };
  }
  if (item.input.snippet.includes('msg="') && !item.input.snippet.includes('" retry=') &&
      !/msg="[^"]*"(\s|$)/.test(item.input.snippet)) {
    return {
      reason: `解析阶段未产出记录：${marker} 属于半行截断（字段值引号未闭合，写盘写到一半）`,
      rules: ['R1'],
      missing_fields: ['写完整的日志行'],
      culprit: '半行截断：字段值引号未闭合',
      fix: '截断行一律跳过并计数；不得据此产出归属（字段集可能不完整）',
    };
  }
  if (stats.skipped_truncated > 0) {
    return {
      reason: `解析阶段未产出记录：${marker} 属于截断行`,
      rules: ['R1'],
      missing_fields: ['写完整的日志行'],
      culprit: '半行截断：写盘未完成',
      fix: '截断行一律跳过并计数；不得据此产出归属',
    };
  }
  return {
    reason: `解析阶段未产出记录：${marker} 不是失败事件（非失败级别 / 缺关键字段 / 缺事件头行）`,
    rules: ['R1'],
    missing_fields: ['失败级别的事件头行与三元组'],
    culprit: '解析层未认定为失败事件',
    fix: '失败事件须带级别 + 三元组；缺一不产出归属结论',
  };
}

/**
 * 用事件与接口目录拼一份结论单草稿（供 R3 / R4 守门）。
 *
 * @param event 路由出来的事件
 * @param env 评测环境
 * @returns 结论单草稿
 */
function buildConclusionDraft(event: RoutedEvent, env: EvalEnvironment): ConclusionDraft {
  const cfg = resolveClassifyConfig();
  const owner = env.interface_owners.get(event.event.interface_code);
  const role = resolveOwnerRole(owner) ?? RESPONSIBLE_ROLES.DUTY;
  const minutes = cfg.role_due_minutes[role] ?? 30;
  const dueAt = new Date(Date.now() + minutes * 60_000).toISOString();
  return {
    failed_step: guessFailureStage(event.event.error_code),
    affected_business_keys: event.business_key === undefined ? [] : [event.business_key],
    suggested_action: '按结论单派单修复或补发（人工确认后写回工单）',
    owner_role: role,
    due_at: dueAt,
  };
}

// ── 结果汇总 ─────────────────────────────────────────────────────────────

/**
 * 把单条结果补齐成对照表的一行。
 *
 * @param params 判定参数
 * @returns 一行结果
 */
function buildCaseResult(params: {
  item: GoldCase;
  predicted_verdict: GoldVerdict;
  predicted_business_key: string | null;
  reason: string;
  rules: string[];
  missing_fields: string[];
  culprit: string;
  fix: string;
  locators: string[];
  downgraded?: boolean | undefined;
}): ArmCaseResult {
  const expected = params.item.expected_verdict;
  const expectedKey = params.item.expected_business_key;
  const predicted = params.predicted_verdict;
  const predictedKey = params.predicted_business_key;

  const predictedAttached = predicted === 'settled';
  const expectedAttached = expected === 'settled';
  const keyMatches = expectedKey !== null && expectedKey === predictedKey;

  // **二分类判对** = 「都挂」且单号相等，或「都不挂」。
  // 注意「正确地不挂」也是判对 —— 否则拒判率越高、指标反而越差，
  // 等于逼着产品去乱挂单（这正是本系统明令禁止的）。
  const attachmentCorrect =
    predictedAttached === expectedAttached && (!predictedAttached || keyMatches);

  const falseAttach = predictedAttached && !attachmentCorrect;
  const falseMiss = expectedAttached && !attachmentCorrect;
  const labelMismatch = attachmentCorrect && predicted !== expected;

  let labelNote = '';
  if (labelMismatch) {
    labelNote = `二分类判对（都没有产出归属），但三档标签不同：期望 ${expected} / 实得 ${predicted}`;
  }

  return {
    case_id: params.item.case_id,
    expected_verdict: expected,
    expected_business_key: expectedKey,
    predicted_verdict: predicted,
    predicted_business_key: predictedKey,
    attachment_correct: attachmentCorrect,
    false_attach: falseAttach,
    false_miss: falseMiss,
    label_mismatch: labelMismatch,
    label_note: labelNote,
    downgraded: params.downgraded ?? false,
    rules: params.rules,
    missing_fields: params.missing_fields,
    reason: params.reason,
    culprit: params.culprit,
    fix: params.fix,
    negative_category: params.item.negative_category ?? [],
    locators: params.locators,
  };
}

/**
 * 汇总成一臂的混淆矩阵。
 *
 * @param arm 臂名
 * @param results 逐条结果
 * @returns 混淆矩阵
 */
export function summarize(arm: EvalArm, results: readonly ArmCaseResult[]): ArmMatrix {
  const total = results.length;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let labelSame = 0;
  let orphanMisjudged = 0;
  const byCategory: Record<string, { total: number; wrong: number }> = {};

  for (const result of results) {
    if (result.attachment_correct) {
      if (result.predicted_verdict === 'settled') tp += 1;
      else tn += 1;
    } else {
      // 「挂上了但挂错单」同时是误挂（FP）与漏挂（FN）。
      if (result.predicted_verdict === 'settled') fp += 1;
      if (result.expected_verdict === 'settled') fn += 1;
    }

    if (result.predicted_verdict === result.expected_verdict) labelSame += 1;
    if (result.expected_verdict === 'orphan' && result.predicted_verdict === 'settled') {
      orphanMisjudged += 1;
    }

    for (const category of result.negative_category) {
      const bucket = byCategory[category] ?? { total: 0, wrong: 0 };
      bucket.total += 1;
      if (!result.attachment_correct) bucket.wrong += 1;
      byCategory[category] = bucket;
    }
  }

  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const abstained = results.filter((result) => result.predicted_verdict !== 'settled').length;

  return {
    arm,
    arm_label: ARM_LABELS[arm],
    total,
    tp,
    fp,
    fn,
    tn,
    precision,
    recall,
    f1,
    abstain_rate: total === 0 ? 0 : abstained / total,
    label_agreement: total === 0 ? 0 : labelSame / total,
    orphan_misjudged_as_attached: orphanMisjudged,
    cases: [...results],
    misjudgements: results.filter((result) => !result.attachment_correct),
    label_mismatches: results.filter((result) => result.label_mismatch),
    by_category: byCategory,
  };
}

/** 两臂对照结果。 */
export interface ArmComparison {
  /** 基线臂。 */
  baseline: ArmMatrix;
  /** 产品臂。 */
  product: ArmMatrix;
  /** 产品臂相对基线臂的精度增量。 */
  precision_delta: number;
  /** 产品臂相对基线臂的召回增量。 */
  recall_delta: number;
  /** 产品臂相对基线臂少挂错的条数（正数 = 产品更安全）。 */
  false_attach_reduced: number;
  /** 产品臂相对基线臂多挂对的条数（正数 = 产品更有用）。 */
  true_attach_gained: number;
  /** 两臂都判错的条数（产品路径也解决不了的部分）。 */
  both_wrong: number;
}

/**
 * 对比两臂。
 *
 * @param baseline 基线臂矩阵
 * @param product 产品臂矩阵
 * @returns 对照结果
 */
export function compareArms(baseline: ArmMatrix, product: ArmMatrix): ArmComparison {
  const baselineIds = new Map(baseline.cases.map((item) => [item.case_id, item]));
  let bothWrong = 0;
  for (const item of product.cases) {
    const other = baselineIds.get(item.case_id);
    if (other !== undefined && !other.attachment_correct && !item.attachment_correct) {
      bothWrong += 1;
    }
  }
  return {
    baseline,
    product,
    precision_delta: product.precision - baseline.precision,
    recall_delta: product.recall - baseline.recall,
    false_attach_reduced: baseline.fp - product.fp,
    true_attach_gained: product.tp - baseline.tp,
    both_wrong: bothWrong,
  };
}

/**
 * 跑完整评测（两臂 + 对照）。
 *
 * @param options 评测选项
 * @returns 对照结果与金标准统计
 */
export async function runGoldEvaluation(
  options: { registry_path?: string | undefined } = {},
): Promise<{ comparison: ArmComparison; cases: GoldCase[] }> {
  const cases = loadGoldCases();
  const env = await createEvalEnvironment(options);
  const baseline = evaluateBaselineArm(cases, env);
  const product = evaluateProductArm(cases, env);
  return { comparison: compareArms(baseline, product), cases };
}
