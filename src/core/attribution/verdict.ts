/**
 * 归因判定内核 v1（核心差异化模块 M2 · 任务 19）。
 *
 * ── 这个模块解决什么 ──────────────────────────────────────────────────
 *
 * 归属索引引擎（任务 6–16）解决的是「**这次失败挂哪张单上**」——
 * 那是**确定性**问题：抽单号、对时间窗、认领、存边，全是规则。
 *
 * 但值班工程师真正卡住的是另一个问题：
 *
 * > 结算清单上传失败，网关说「ORA-12541 连不上目标库」，
 * > HIS 那边这张单还写着「处理中」，工单系统里三个月前有人报过一模一样的故障。
 * > **这到底是不是同一件事？这张单受没受影响？**
 *
 * 三处措辞完全不一致、没有统一错误码表，**一次检索命中不了** ——
 * 这正是模型相对规则不可替代的地方（`spec.md` §7 的必要增益）。
 *
 * 本模块做三件事：
 *
 * 1. **跨源拼接**：把网关日志、HIS 只读视图、院内工单历史三处证据
 *    拼成「同一件事」的结构化请求（版式在 `src/core/model/prompts/cross-source.ts`）；
 * 2. **守门**：模型给出的每一条结论，都要过 R1–R4 硬规则与补发三闸，
 *    **没过的不放行**（降级或拒判）；
 * 3. **落锚**：每一条被采纳的结论都必须挂 **≥1 条可回查的证据锚点**
 *    （`文件:行号`），点得回原始报文才算数。
 *
 * ── 三条不可协商的纪律 ──────────────────────────────────────────────────
 *
 * 1. **模型输出永不直接派单、补发或关单。**
 *    本模块只出**语义结论**（`AttributionVerdict`）；
 *    可执行动作由 `classify.ts` 的五分类 + 三闸、以及提交闸门决定。
 * 2. **没有证据就没有结论。**
 *    模型给不出可回查的证据锚点 ⇒ 拒判，并写明**缺哪个字段**，不放行半成品。
 * 3. **多主不替人选。**
 *    歧义事件的归属由 `disambiguate.ts`（确定性收敛）或人工判读决定，
 *    模型不能「取最像的一个」——那正是任务 7 明令禁止的回退。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现 1：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 * L67-74、L93-117
 *
 * ```rust
 * /// Which session each in-flight request and live ACP session belongs to.
 * pub(crate) struct Routes { … }
 * /// A response is claimed by whoever is waiting for it, and
 * /// the expectation is consumed - a second answer to one request has no owner.
 * pub(crate) fn route(&mut self, message: &ToServerMessage) -> Routed { … }
 * ```
 *
 * —— 源产品把**散在多处的应答收进一张路由表**，再按「谁在等这条应答」
 * 认领归属，且**期望值一次性消费**（第二份应答没有主人 ⇒ `Routed::Orphan`）。
 * 融合后：本模块是同一件事的**语义版本** —— 三处源的证据收进**一条**结论，
 * 而「谁拥有这条结论」由守门环节回答：模型说的还得再过一次 R1–R4 与三闸，
 * 过不了就是**无主**（拒判），不折进正常影响面清单。
 *
 * 参考实现 2：`github_ref/macro/crates/agent/src/model/mod.rs` L12
 * （`pub mod anthropic_prompt_layout;`）与
 * `github_ref/macro/crates/agent/src/lib.rs` L13-14
 * （「Structured output via prompted JSON generation」）
 *
 * —— 源产品把**提示版式**与**模型客户端**分模块，且结构化输出是提示式的：
 * 拿不到合规结构时调用方自己降级。
 * 融合后：版式（任务 18）与传输（任务 17）已经分开，本模块只做**第三件事** ——
 * 把合规结构**转成可回查的结论**：结构合法 ≠ 结论可采信，
 * 还得挂得上证据、过得了硬规则。这三段（版式 / 传输 / 守门）互不越界。
 *
 * 参考实现 3：`github_ref/macro/services/lexical-service/src/server.ts` L30-40
 * （`requiredVars` 逐项检查 + `process.exit(1)`）
 *
 * —— 源产品**缺配置就明确失败**，不带病启动。
 * 融合后：模型不可达 ⇒ 本模块返回 `status: 'degraded'` 并带出降级原因，
 * 由调用方转 `rules/degrade.ts` 的规则对账路径；**业务状态不推进、本轮不写回工单**。
 */

import { maskText } from '../../masking.ts';
import type { ModelCallAudit } from '../model/audit.ts';
import type { ModelCallOutcome } from '../model/gateway.ts';
import {
  buildVerdictPrompt,
  type PromptDictionary,
  type PromptEvidence,
  type VerdictPromptInput,
} from '../model/prompts.ts';
import {
  CROSS_SOURCE_SLOTS,
  DEFAULT_SOURCE_NAMES,
  type CrossSourceGroup,
} from '../model/prompts/cross-source.ts';
import {
  checkHardGates,
  parseLocator,
  RESPONSIBLE_ROLES,
  type ConclusionDraft,
  type GateReport,
} from '../rules/gates.ts';
import {
  evaluateResendGates,
  resolveClassifyConfig,
  resolveOwnerRole,
  type ResendGateOutcome,
} from './classify.ts';
import {
  applyConfidenceTier,
  guessFailureStage,
  locateFailureStep,
  tierAdjustedVerdict,
  verifyEvidenceIds,
  type StepLocation,
} from './locate-step.ts';
import { FAILURE_STAGES } from '../types.ts';
import type {
  AttributionVerdict,
  EvidenceRef,
  EvidenceSource,
  FailureEvent,
  RouteVerdict,
  VerdictKind,
} from '../types.ts';
import type { DegradeReason } from '../rules/degrade.ts';

/** 证据源名 → 证据来源类型（`EvidenceRef.source`）。 */
const SOURCE_NAME_TO_EVIDENCE_SOURCE: Readonly<Record<string, EvidenceSource>> = {
  [DEFAULT_SOURCE_NAMES.A]: 'gateway-log',
  [DEFAULT_SOURCE_NAMES.B]: 'his-view',
  [DEFAULT_SOURCE_NAMES.C]: 'itsm-ticket',
};

/** 证据编号的形状（`E1` / `E2` …）。 */
const EVIDENCE_ID_PATTERN = /^E\d+$/;

/** HIS 只读视图的一条记录。 */
export interface HisOrderRecord {
  /** 业务单号。 */
  business_key: string;
  /** 单据状态。 */
  status?: string | undefined;
  /** 金额。 */
  amount?: number | undefined;
  /** 科室。 */
  dept?: string | undefined;
  /** 更新时间（ISO8601）。 */
  updated_at?: string | undefined;
  /** 定位串（默认 `视图名:业务单号`）。 */
  locator?: string | undefined;
}

/** 院内工单历史的一条记录。 */
export interface ItsmTicketRecord {
  /** 工单号。 */
  ticket_id: string;
  /** 接口编码。 */
  interface_code?: string | undefined;
  /** 创建时间（ISO8601）。 */
  created_at?: string | undefined;
  /** 自由文本描述（同事当初怎么写的）。 */
  description?: string | undefined;
  /** 工单状态。 */
  status?: string | undefined;
  /** 定位串（默认 `工单:工单号`）。 */
  locator?: string | undefined;
}

/** 判定内核的输入。 */
export interface VerdictEngineInput {
  /** 失败事件（含网关侧证据行）。 */
  event: FailureEvent;
  /** 归属路由判定。 */
  route_verdict: RouteVerdict;
  /** 归属到的业务单号（路由判定为已定位时）。 */
  business_key?: string | undefined;
  /** 候选业务单号集合（模型给出的单号必须落在这个集合里）。 */
  candidate_business_keys?: readonly string[] | undefined;
  /** HIS 只读视图记录（源B）。 */
  his_records?: readonly HisOrderRecord[] | undefined;
  /** HIS 不可用时的原因（源不可用也要占位，模型才知道「没有证据」≠「没有事」）。 */
  his_unavailable_reason?: string | undefined;
  /** 院内工单历史（源C）。 */
  tickets?: readonly ItsmTicketRecord[] | undefined;
  /** 工单历史不可用时的原因。 */
  tickets_unavailable_reason?: string | undefined;
  /** 已知字典（接口目录 / 错误码语义 / 投递状态档）。 */
  dictionary?: readonly PromptDictionary[] | undefined;
  /** 补发幂等键。 */
  resend_token?: string | undefined;
  /** 是否已有「已成功投递」证据。 */
  delivered_evidence?: boolean | undefined;
  /** 起草时看到的事件版本。 */
  draft_version?: string | undefined;
  /** 台账里的当前事件版本。 */
  current_version?: string | undefined;
  /** 接口目录里的责任岗位（`owner` 字段）。 */
  interface_owner?: string | undefined;
  /** 结论单草稿（给了就按草稿守门；没给则按事件与模型结论生成默认草稿）。 */
  conclusion?: ConclusionDraft | undefined;
  /** HIS 只读视图名（写进定位串）。 */
  view_name?: string | undefined;
  /** 判定时刻（ISO8601）。 */
  now?: string | undefined;
}

/** 模型出口的最小接口（`ModelGateway` 天然满足；测试可注入本地替身）。 */
export interface VerdictModelPort {
  /** 调模型拿结构化结论。 */
  complete(input: VerdictPromptInput): Promise<ModelCallOutcome>;
}

/** 一条模型结论被采纳的方式。 */
export type VerdictAdoption =
  /** 采纳：结论成立，可进影响面清单。 */
  | 'adopted'
  /** 降级：语义成立但不可直接执行，转人工。 */
  | 'downgraded'
  /** 拒判：不放行。 */
  | 'rejected';

/** 一条模型结论的守门结果。 */
export interface VerdictGuardOutcome {
  /** 业务单号。 */
  business_key: string;
  /** 模型原始判定。 */
  model_verdict: VerdictKind;
  /** 守门后的判定。 */
  verdict: VerdictKind;
  /** 采纳方式。 */
  adoption: VerdictAdoption;
  /** 中文说明。 */
  reason: string;
  /** 缺失字段清单（拒判时写明缺哪个字段）。 */
  missing_fields: string[];
  /** 模型写的证据编号。 */
  evidence_refs: string[];
  /** 命中的规则编号。 */
  rules: string[];
  /** 是否允许产生补发动作（**仅** `needs_resend` 且三闸全过时为 true）。 */
  resend_allowed: boolean;
}

/** 一条被拒判的模型结论。 */
export interface VerdictRejection {
  /** 业务单号（模型给的，可能为空）。 */
  business_key: string;
  /** 模型原始判定。 */
  model_verdict: VerdictKind;
  /** 拒判后的判定（恒为 `reject`）。 */
  verdict: 'reject';
  /** 拒判原因。 */
  reason: string;
  /** 缺失字段清单。 */
  missing_fields: string[];
  /** 模型写的证据编号（回查不上时留痕）。 */
  evidence_refs: string[];
  /** 命中的规则编号。 */
  rules: string[];
}

/** 守门报告。 */
export interface VerdictGuardReport {
  /** 逐条结论的守门结果。 */
  outcomes: VerdictGuardOutcome[];
  /** 被拒判的结论。 */
  rejections: VerdictRejection[];
  /** 硬规则守门报告（事件级）。 */
  gates: GateReport;
  /** 补发三闸的逐条判定。 */
  resend_gates: ResendGateOutcome[];
  /** 汇总说明。 */
  summary: string;
  /** 命中的规则编号（事件级）。 */
  rules: string[];
}

/** 判定内核的输出。 */
export interface VerdictEngineResult {
  /** 结局：`ok` = 拿到结论并过了守门；`degraded` = 模型不可达，已退回规则对账。 */
  status: 'ok' | 'degraded';
  /** 被采纳的结论（每条挂 ≥1 条可回查证据锚点）。 */
  verdicts: AttributionVerdict[];
  /** 被拒判的模型结论。 */
  rejections: VerdictRejection[];
  /** 守门报告。 */
  guard: VerdictGuardReport;
  /**
   * 失败步定位结果（判定内核 v2 · 任务 21）。
   *
   * 每条模型结论一条：**错在哪一环节 + 置信度分层 + 证据回验 + 三件套齐备性**。
   */
  step_locations: StepLocation[];
  /** 降级原因（模型不可达时）。 */
  degrade_reason?: DegradeReason | undefined;
  /** 降级细节（模型不可达时；**不含患者可识别内容**）。 */
  degrade_detail?: string | undefined;
  /** 是否应当停止自动路径。 */
  fatal: boolean;
  /** 可审计调用元数据。 */
  audit: ModelCallAudit;
  /** 本次实际发出的证据（编号 + 定位串），供界面展示「模型看到了什么」。 */
  evidence: PromptEvidence[];
}

/** 锚点自检结果。 */
export interface AnchorCheck {
  /** 每条证据都能在已知证据集里回查到。 */
  locatable: boolean;
  /** 回查得到的证据行。 */
  resolvable: EvidenceRef[];
  /** 回查不到的定位串（空 = 全可回查）。 */
  unresolved: string[];
  /** 至少挂了一条带可解析行号的日志锚点（`文件:行号`）。 */
  has_log_anchor: boolean;
}

/**
 * 校验一条结论挂的证据锚点能不能点回原始报文。
 *
 * 判定两件事：
 *
 * 1. **回查得到**：结论里的每个定位串都要能在本次发出的证据集里找到 ——
 *    找不到就说明模型引用了不存在的证据（或结论被手工改过）；
 * 2. **带行号**：至少一条锚点能解析成 `文件:行号` ——
 *    「点回原始日志行」是本产品的核心承诺，视图定位串（`视图名:主键`）不能替代它。
 *
 * @param verdict 待校验的结论
 * @param known 本次发出的证据集（按定位串索引）
 */
export function checkVerdictAnchors(
  verdict: AttributionVerdict,
  known: ReadonlyMap<string, EvidenceRef>,
): AnchorCheck {
  const resolvable: EvidenceRef[] = [];
  const unresolved: string[] = [];
  let hasLogAnchor = false;

  for (const ref of verdict.evidence_refs) {
    const locator = (ref.locator ?? '').trim();
    const hit = known.get(locator);
    if (hit) resolvable.push(hit);
    else unresolved.push(locator);
    if (parseLocator(locator) !== undefined) hasLogAnchor = true;
  }

  return {
    locatable: unresolved.length === 0 && resolvable.length > 0,
    resolvable,
    unresolved,
    has_log_anchor: hasLogAnchor,
  };
}

/**
 * 把一条 HIS 记录写成给模型看的证据正文。
 *
 * @param record HIS 记录
 */
function hisRecordText(record: HisOrderRecord): string {
  const parts = [`业务单号 ${record.business_key}`];
  if (record.status !== undefined && record.status !== '') parts.push(`状态=${record.status}`);
  if (record.dept !== undefined && record.dept !== '') parts.push(`科室=${record.dept}`);
  if (record.amount !== undefined) parts.push(`金额=${record.amount}`);
  if (record.updated_at !== undefined && record.updated_at !== '') {
    parts.push(`更新时间=${record.updated_at}`);
  }
  return parts.join(' ');
}

/**
 * 把一条工单记录写成给模型看的证据正文。
 *
 * @param record 工单记录
 */
function ticketRecordText(record: ItsmTicketRecord): string {
  const parts = [`工单 ${record.ticket_id}`];
  if (record.interface_code !== undefined && record.interface_code !== '') {
    parts.push(`接口=${record.interface_code}`);
  }
  if (record.status !== undefined && record.status !== '') parts.push(`状态=${record.status}`);
  if (record.created_at !== undefined && record.created_at !== '') {
    parts.push(`创建时间=${record.created_at}`);
  }
  if (record.description !== undefined && record.description !== '') {
    parts.push(`描述=${record.description}`);
  }
  return parts.join(' ');
}

/**
 * 推断证据来源（源名不认识时按定位串猜）。
 *
 * @param source_name 源名
 * @param locator 定位串
 */
function inferEvidenceSource(source_name: string, locator: string): EvidenceSource {
  const mapped = SOURCE_NAME_TO_EVIDENCE_SOURCE[source_name];
  if (mapped !== undefined) return mapped;
  if (/^v_[a-z0-9_]+:/i.test(locator)) return 'his-view';
  if (/^(itsm|ticket)/i.test(locator)) return 'itsm-ticket';
  return 'gateway-log';
}

/**
 * 判定内核。
 *
 * 用法：
 *
 * ```ts
 * const engine = new VerdictEngine(new ModelGateway(resolveModelConfig()));
 * const result = await engine.attribute({
 *   event,
 *   route_verdict: 'settled',
 *   business_key: 'JS20261209000042',
 *   his_records: [{ business_key: 'JS20261209000042', status: '待提交' }],
 * });
 * if (result.status === 'degraded') {
 *   // 转 rules/degrade.ts 的规则对账路径，业务状态不推进
 * }
 * ```
 */
export class VerdictEngine {
  private readonly model: VerdictModelPort;

  constructor(model: VerdictModelPort) {
    this.model = model;
  }

  /**
   * 跑一次跨源归因判定。
   *
   * @param input 判定输入
   */
  async attribute(input: VerdictEngineInput): Promise<VerdictEngineResult> {
    const now = input.now ?? new Date().toISOString();
    const known = buildKnownEvidence(input);
    const promptInput = buildVerdictPromptInput(input);

    // 拼一次提示只是为了拿到**本次发出的证据编号 ↔ 定位串**映射。
    // `buildVerdictPrompt` 是纯函数，同一份输入两次拼出的编号必然一致
    // （重试时追加的「校验反馈」段不改动证据顺序）。
    const built = buildVerdictPrompt(promptInput);
    const evidenceById = new Map<string, PromptEvidence>();
    for (const item of built.evidence) evidenceById.set(item.id, item);

    const outcome = await this.model.complete(promptInput);

    if (outcome.status === 'degraded') {
      const guard: VerdictGuardReport = {
        outcomes: [],
        rejections: [],
        gates: {
          outcomes: [],
          passed: false,
          failed_rules: [],
          summary: '模型不可达：本轮未产生任何结论，转规则对账',
        },
        resend_gates: [],
        summary: `模型不可达（${outcome.degrade_reason ?? '未知原因'}）：本轮未产生任何结论`,
        rules: ['R9'],
      };
      return {
        status: 'degraded',
        verdicts: [],
        rejections: [],
        guard,
        step_locations: [],
        degrade_reason: outcome.degrade_reason,
        degrade_detail: outcome.degrade_detail,
        fatal: outcome.fatal,
        audit: outcome.audit,
        evidence: built.evidence,
      };
    }

    return this.guard({ input, now, known, evidenceById, outcome });
  }

  /**
   * 守门环节：逐条过 R1–R4 与三闸。
   *
   * @param ctx 守门上下文
   */
  private guard(ctx: {
    input: VerdictEngineInput;
    now: string;
    known: Map<string, EvidenceRef>;
    evidenceById: Map<string, PromptEvidence>;
    outcome: ModelCallOutcome;
  }): VerdictEngineResult {
    const { input, now, known, evidenceById, outcome } = ctx;
    const candidates = resolveCandidates(input);

    const outcomes: VerdictGuardOutcome[] = [];
    const rejections: VerdictRejection[] = [];
    const accepted: { draft: (typeof outcome.verdicts)[number]; refs: EvidenceRef[]; basis: string[] }[] = [];

    // ── ⓪ schema 层逐条拒答（任务 23）───────────────────────────────────
    //
    // 模型输出里**结构不合法**的条目与**模型没覆盖到的候选单号**，
    // 在 schema 层（`src/core/model/schema.ts`）就已经被拒掉了 ——
    // 它们根本没进 `outcome.verdicts`，业务守门也就不再重复处理一遍。
    // 这里把它们并进拒答清单，让「待人工」清单能一次看全：
    // **模型结论缺什么、缺哪一条，机器已经写清楚了。**
    const schemaRejections = outcome.rejections ?? [];
    for (const rejection of schemaRejections) {
      rejections.push({
        business_key: rejection.business_key,
        model_verdict: 'reject',
        verdict: 'reject',
        reason: rejection.reason,
        missing_fields: rejection.missing_fields,
        evidence_refs: rejection.evidence_refs,
        rules: rejection.rules,
      });
      outcomes.push({
        business_key: rejection.business_key,
        model_verdict: 'reject',
        verdict: 'reject',
        adoption: 'rejected',
        reason: rejection.reason,
        missing_fields: rejection.missing_fields,
        evidence_refs: rejection.evidence_refs,
        rules: rejection.rules,
        resend_allowed: false,
      });
    }

    // ── ① 逐条前置守门（证据 / 单号 / 路由）─────────────────────────────
    for (const draft of outcome.verdicts) {
      const missing: string[] = [];
      const rules: string[] = [];

      // 证据守门：模型给的编号必须能在本次证据集里回查。
      const primary = evidenceById.get((draft.evidence_ref ?? '').trim());
      if ((draft.evidence_ref ?? '').trim() === '') {
        missing.push('证据编号');
      } else if (primary === undefined) {
        missing.push(`证据编号 ${draft.evidence_ref.trim()}（不在本次证据集内）`);
      }
      if ((draft.basis ?? []).length === 0) missing.push('依据行');
      if ((draft.business_key ?? '').trim() === '') missing.push('业务单号');

      if (missing.length > 0) {
        const reason = `模型结论缺 ${missing.join(' / ')}：没有可回查的证据锚点，不放行，转人工`;
        rules.push('R2');
        rejections.push({
          business_key: (draft.business_key ?? '').trim(),
          model_verdict: draft.verdict,
          verdict: 'reject',
          reason,
          missing_fields: missing,
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
        });
        outcomes.push({
          business_key: (draft.business_key ?? '').trim(),
          model_verdict: draft.verdict,
          verdict: 'reject',
          adoption: 'rejected',
          reason,
          missing_fields: missing,
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
          resend_allowed: false,
        });
        continue;
      }

      // 证据回验（判定内核 v2 · R30）：**依据行里**引用的每个证据编号，
      // 都必须能在本次已加载的证据集里回查到。回查不到 ⇒ 拒判
      // （模型编了个不存在的编号，或结论被人手改过）。
      const citedIds = (draft.basis ?? [])
        .map((entry) => (entry ?? '').trim())
        .filter((entry) => EVIDENCE_ID_PATTERN.test(entry));
      const verification = verifyEvidenceIds(citedIds, evidenceById);
      if (!verification.ok) {
        const missingFields = verification.unresolved.map(
          (id) => `证据编号 ${id}（不在本次证据集内）`,
        );
        const reason = `模型结论引用的证据编号回查不到（${verification.unresolved.join('、')}）：不放行，转人工`;
        rules.push('R30');
        rejections.push({
          business_key: (draft.business_key ?? '').trim(),
          model_verdict: draft.verdict,
          verdict: 'reject',
          reason,
          missing_fields: missingFields,
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
        });
        outcomes.push({
          business_key: (draft.business_key ?? '').trim(),
          model_verdict: draft.verdict,
          verdict: 'reject',
          adoption: 'rejected',
          reason,
          missing_fields: missingFields,
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
          resend_allowed: false,
        });
        continue;
      }

      // 单号守门：模型说的单号必须在候选集合里（防杜撰）。
      const key = (draft.business_key ?? '').trim();
      if (candidates.length > 0 && !candidates.includes(key)) {
        const reason = `模型给出的业务单号 ${key} 不在候选集合（${candidates.join('、')}）内：视为杜撰，不放行`;
        rules.push('R6');
        rejections.push({
          business_key: key,
          model_verdict: draft.verdict,
          verdict: 'reject',
          reason,
          missing_fields: ['候选业务单号'],
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
        });
        outcomes.push({
          business_key: key,
          model_verdict: draft.verdict,
          verdict: 'reject',
          adoption: 'rejected',
          reason,
          missing_fields: ['候选业务单号'],
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
          resend_allowed: false,
        });
        continue;
      }

      // 路由守门：多主 / 无主 / 已拒判的事件，模型不能替人选归属。
      if (input.route_verdict !== 'settled') {
        const reason = routeRejectReason(input.route_verdict, key);
        rules.push('R6');
        rejections.push({
          business_key: key,
          model_verdict: draft.verdict,
          verdict: 'reject',
          reason,
          missing_fields: ['唯一归属'],
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
        });
        outcomes.push({
          business_key: key,
          model_verdict: draft.verdict,
          verdict: 'reject',
          adoption: 'rejected',
          reason,
          missing_fields: ['唯一归属'],
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
          resend_allowed: false,
        });
        continue;
      }

      // 证据落锚：把模型引用的编号换回真实定位串。
      const refs = resolveEvidenceRefs(draft, evidenceById, known);
      const basis = buildBasis(draft, evidenceById);
      accepted.push({ draft, refs, basis });
    }

    // ── ② 失败步定位（判定内核 v2 · R28–R30）────────────────────────────
    //
    // 放在硬规则之前：R3 要求结论单里有**失败步**，而失败步正是这一步定出来的。
    // 定位 = 确定性规则 × 模型判定；两侧对不上就判「未定位」（不取最像的一个）。
    const stepLocations: StepLocation[] = [];
    const locationByKey = new Map<string, StepLocation>();
    for (const item of accepted) {
      const draft = item.draft;
      const key = (draft.business_key ?? '').trim();
      const citedIds = [
        (draft.evidence_ref ?? '').trim(),
        ...(draft.basis ?? []).map((entry) => (entry ?? '').trim()),
      ].filter((entry) => EVIDENCE_ID_PATTERN.test(entry));

      const location = locateFailureStep({
        event: input.event,
        business_key: key,
        model_failed_step: draft.failed_step,
        model_confidence: draft.confidence,
        model_evidence_refs: citedIds,
        evidence_index: evidenceById,
      });
      stepLocations.push(location);
      locationByKey.set(key, location);
    }

    // ── ③ 事件级硬规则 R1–R4（一票否决）───────────────────────────────
    const conclusion = buildConclusion(input, accepted.map((a) => a.draft.business_key), stepLocations, now);
    const gates = checkHardGates({ event: input.event, conclusion, now });

    const locationGateFailed = gates.failed_rules.some((rule) => rule === 'R1' || rule === 'R2');
    const conclusionGateFailed = gates.failed_rules.some((rule) => rule === 'R3' || rule === 'R4');

    // ── ③ 补发三闸 ─────────────────────────────────────────────────────
    const resendGates = evaluateResendGates({
      event: input.event,
      route_verdict: input.route_verdict,
      resend_token: input.resend_token,
      delivered_evidence: input.delivered_evidence,
      draft_version: input.draft_version,
      current_version: input.current_version,
    });
    const resendBlocked = resendGates.filter((gate) => !gate.passed);

    // ── ④ 汇总裁决 ─────────────────────────────────────────────────────
    const verdicts: AttributionVerdict[] = [];

    for (const item of accepted) {
      const draft = item.draft;
      const key = (draft.business_key ?? '').trim();
      const rules: string[] = ['R1', 'R2'];

      let verdict: VerdictKind = draft.verdict;
      let reason = (draft.reason ?? '').trim();
      let adoption: VerdictAdoption = 'adopted';
      let resendAllowed = false;

      // R1 / R2 不过 ⇒ 事件本身定位不到具体哪一次调用 ⇒ 一律拒判。
      if (locationGateFailed) {
        const detail = gates.outcomes
          .filter((o) => !o.passed && (o.rule === 'R1' || o.rule === 'R2'))
          .map((o) => `${o.rule} ${o.message}`)
          .join('；');
        const rejectReason = `硬规则未过，不予采纳：${detail}`;
        rules.push(...gates.failed_rules);
        rejections.push({
          business_key: key,
          model_verdict: draft.verdict,
          verdict: 'reject',
          reason: rejectReason,
          missing_fields: ['可定位的调用与证据行'],
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
        });
        outcomes.push({
          business_key: key,
          model_verdict: draft.verdict,
          verdict: 'reject',
          adoption: 'rejected',
          reason: rejectReason,
          missing_fields: ['可定位的调用与证据行'],
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
          resend_allowed: false,
        });
        continue;
      }

      // R3 / R4 不过 ⇒ 语义结论仍成立，但**不可直接执行** ⇒ 降级为待人工。
      if (conclusionGateFailed) {
        const detail = gates.outcomes
          .filter((o) => !o.passed && (o.rule === 'R3' || o.rule === 'R4'))
          .map((o) => `${o.rule} ${o.message}`)
          .join('；');
        rules.push(...gates.failed_rules);
        verdict = 'queued';
        adoption = 'downgraded';
        reason = `${reason}；${detail}：结论降级为待人工，不产生可执行动作`;
      }

      // 失败步置信度分层（判定内核 v2 · R29）：
      // 低 / 待人工 ⇒ 自动降为「待人工」，**不得产出补发动作**。
      const location = locationByKey.get(key);
      const tierEffect = location !== undefined ? applyConfidenceTier(location) : undefined;
      if (tierEffect !== undefined && tierEffect.requires_manual) {
        rules.push('R29');
        verdict = tierAdjustedVerdict(verdict, tierEffect);
        adoption = 'downgraded';
        reason = `${reason}；${tierEffect.note}`;
      }

      // 结论三件套（判定内核 v2 · R30）：失败步 + 受影响单号 + 依据行，缺一不输出。
      if (location !== undefined && !location.triple.ok) {
        const rejectReason = `结论三件套缺 ${location.triple.missing.join(' / ')}：不输出`;
        rules.push('R30');
        rejections.push({
          business_key: key,
          model_verdict: draft.verdict,
          verdict: 'reject',
          reason: rejectReason,
          missing_fields: location.triple.missing,
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
        });
        outcomes.push({
          business_key: key,
          model_verdict: draft.verdict,
          verdict: 'reject',
          adoption: 'rejected',
          reason: rejectReason,
          missing_fields: location.triple.missing,
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
          resend_allowed: false,
        });
        continue;
      }

      // 模型判 needs_resend ⇒ 必须过三闸（一票否决）**且**置信度分层不拦截。
      if (draft.verdict === 'needs_resend') {
        const blockedByTier = tierEffect?.blocks_resend === true;
        if (resendBlocked.length === 0 && !blockedByTier) {
          resendAllowed = true;
          rules.push('R10');
        } else {
          verdict = 'queued';
          adoption = 'downgraded';
          rules.push('R10');
          reason = blockedByTier
            ? `${reason}；${tierEffect?.note ?? '置信度不足'}：不生成补发动作，只给出该找谁`
            : `${reason}；补发闸未全过（${resendBlocked.map((gate) => gate.label).join(' / ')}）：` +
              `不生成补发动作，只给出该找谁`;
        }
      }

      const anchor = checkVerdictAnchors(
        { business_key: key, verdict, basis: item.basis, evidence_refs: item.refs, confidence: draft.confidence, reason },
        known,
      );
      if (!anchor.locatable || !anchor.has_log_anchor) {
        const rejectReason = anchor.unresolved.length > 0
          ? `结论挂的证据定位串回查不到（${anchor.unresolved.join('、')}）：不放行，转人工`
          : '结论没有挂带行号的原始日志锚点：点不回原始报文，不放行，转人工';
        rules.push('R2');
        rejections.push({
          business_key: key,
          model_verdict: draft.verdict,
          verdict: 'reject',
          reason: rejectReason,
          missing_fields: anchor.unresolved.length > 0 ? ['可回查的证据定位串'] : ['带行号的日志锚点'],
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
        });
        outcomes.push({
          business_key: key,
          model_verdict: draft.verdict,
          verdict: 'reject',
          adoption: 'rejected',
          reason: rejectReason,
          missing_fields: anchor.unresolved.length > 0 ? ['可回查的证据定位串'] : ['带行号的日志锚点'],
          evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
          rules,
          resend_allowed: false,
        });
        continue;
      }

      rules.push('R3', 'R4');
      verdicts.push({
        business_key: key,
        verdict,
        basis: item.basis,
        evidence_refs: item.refs,
        confidence: draft.confidence,
        reason: reason === '' ? '模型给出结论，未附说明' : reason,
      });
      outcomes.push({
        business_key: key,
        model_verdict: draft.verdict,
        verdict,
        adoption,
        reason: reason === '' ? '模型给出结论，未附说明' : reason,
        missing_fields: [],
        evidence_refs: [draft.evidence_ref].filter((id) => (id ?? '').trim() !== ''),
        rules,
        resend_allowed: resendAllowed,
      });
    }

    const adopted = outcomes.filter((o) => o.adoption === 'adopted').length;
    const downgraded = outcomes.filter((o) => o.adoption === 'downgraded').length;
    const rejected = outcomes.filter((o) => o.adoption === 'rejected').length;
    const tierBlocked = stepLocations.filter((item) => item.blocks_resend).length;
    const schemaRejected = schemaRejections.length;
    const summary =
      `模型结论 ${outcome.verdicts.length + schemaRejected} 条 · 采纳 ${adopted} · 降级 ${downgraded} · 拒判 ${rejected}` +
      `（schema 拒答 ${schemaRejected} · 硬规则未过 ${gates.failed_rules.join('/') || '无'} · 补发闸拦截 ${resendBlocked.length} 条` +
      ` · 置信度分层拦截 ${tierBlocked} 条）`;

    const guard: VerdictGuardReport = {
      outcomes,
      rejections,
      gates,
      resend_gates: resendGates,
      summary,
      rules: [...new Set(outcomes.flatMap((o) => o.rules))],
    };

    return {
      status: 'ok',
      verdicts,
      rejections,
      guard,
      step_locations: stepLocations,
      fatal: false,
      audit: outcome.audit,
      evidence: [...evidenceById.values()],
    };
  }
}

/**
 * 候选业务单号集合：模型说的单号必须落在里面。
 *
 * @param input 判定输入
 */
function resolveCandidates(input: VerdictEngineInput): string[] {
  if (input.candidate_business_keys !== undefined) return [...input.candidate_business_keys];
  if (input.route_verdict === 'settled' && (input.business_key ?? '').trim() !== '') {
    return [(input.business_key ?? '').trim()];
  }
  return [...input.event.business_keys];
}

/**
 * 路由非「已定位」时的拒判理由。
 *
 * @param route_verdict 路由判定
 * @param key 模型给出的单号
 */
function routeRejectReason(route_verdict: RouteVerdict, key: string): string {
  switch (route_verdict) {
    case 'ambiguous':
      return `多主事件：模型挑了 ${key || '(空)'}，但归属尚未唯一确定 —— 不取「最像的一个」，须先经歧义消解或人工判读`;
    case 'orphan':
      return '无主事件：抽不到合法业务单号，只计数，不产出影响面结论';
    default:
      return '归属已被拒判（关键字段不齐或已被别的事件认领）：模型结论不予采纳，转人工';
  }
}

/**
 * 把模型引用的证据编号换回真实的证据行。
 *
 * @param draft 模型结论
 * @param evidenceById 编号 → 提示证据
 * @param known 定位串 → 证据行
 */
function resolveEvidenceRefs(
  draft: { basis: string[]; evidence_ref: string },
  evidenceById: ReadonlyMap<string, PromptEvidence>,
  known: ReadonlyMap<string, EvidenceRef>,
): EvidenceRef[] {
  const refs: EvidenceRef[] = [];
  const push = (locator: string): void => {
    if (locator === '' || refs.some((ref) => ref.locator === locator)) return;
    const hit = known.get(locator);
    if (hit) refs.push(hit);
  };

  const primary = evidenceById.get((draft.evidence_ref ?? '').trim());
  if (primary !== undefined) push(primary.locator);

  for (const entry of draft.basis ?? []) {
    const trimmed = (entry ?? '').trim();
    if (EVIDENCE_ID_PATTERN.test(trimmed)) {
      const hit = evidenceById.get(trimmed);
      if (hit !== undefined) push(hit.locator);
      continue;
    }
    // 不是证据编号的条目按「官方依据的文号条款」处理，不进证据锚点。
  }

  return refs;
}

/**
 * 把模型的依据行换成**可回查定位串**（`文件:行号` / `视图名:主键`）。
 *
 * 官方依据（文号 + 条款）原样保留 —— 那是依据，不是证据锚点。
 *
 * @param draft 模型结论
 * @param evidenceById 编号 → 提示证据
 */
function buildBasis(
  draft: { basis: string[]; evidence_ref: string },
  evidenceById: ReadonlyMap<string, PromptEvidence>,
): string[] {
  const basis: string[] = [];
  const push = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed === '' || basis.includes(trimmed)) return;
    basis.push(trimmed);
  };

  for (const entry of draft.basis ?? []) {
    const trimmed = (entry ?? '').trim();
    if (EVIDENCE_ID_PATTERN.test(trimmed)) {
      const hit = evidenceById.get(trimmed);
      if (hit !== undefined) push(hit.locator);
      continue;
    }
    push(trimmed);
  }

  const primary = evidenceById.get((draft.evidence_ref ?? '').trim());
  if (primary !== undefined) push(primary.locator);

  return basis;
}

/**
 * 建本次已知的证据集（按定位串索引）。
 *
 * 网关侧证据直接取事件里的原始证据行；HIS 侧与工单侧的证据由本次输入合成。
 *
 * @param input 判定输入
 */
function buildKnownEvidence(input: VerdictEngineInput): Map<string, EvidenceRef> {
  const known = new Map<string, EvidenceRef>();

  for (const ref of input.event.evidence_refs) {
    const locator = (ref.locator ?? '').trim();
    if (locator === '') continue;
    known.set(locator, {
      source: ref.source,
      locator,
      snippet: maskText(ref.snippet ?? '').text,
      encoding: ref.encoding,
    });
  }

  const viewName = input.view_name ?? 'v_biz_order';
  for (const record of input.his_records ?? []) {
    const locator = (record.locator ?? `${viewName}:${record.business_key}`).trim();
    if (locator === '' || known.has(locator)) continue;
    known.set(locator, {
      source: 'his-view',
      locator,
      snippet: maskText(hisRecordText(record)).text,
      encoding: 'utf-8',
    });
  }

  for (const record of input.tickets ?? []) {
    const locator = (record.locator ?? `itsm_ticket:${record.ticket_id}`).trim();
    if (locator === '' || known.has(locator)) continue;
    known.set(locator, {
      source: 'itsm-ticket',
      locator,
      snippet: maskText(ticketRecordText(record)).text,
      encoding: 'utf-8',
    });
  }

  return known;
}

/**
 * 组装三类源（源A 网关 / 源B HIS / 源C 工单历史）。
 *
 * **源不可用也要占位** —— 提示里写明「该源本次不可用」，
 * 模型才知道「这里没有证据」不等于「这里没有事」。
 *
 * @param input 判定输入
 */
function buildSourceGroups(input: VerdictEngineInput): CrossSourceGroup[] {
  const gateway = input.event.evidence_refs
    .filter((ref) => ref.source === 'gateway-log')
    .map((ref) => ({
      source: DEFAULT_SOURCE_NAMES.A,
      locator: ref.locator,
      text: maskText(ref.snippet ?? '').text,
    }));

  const viewName = input.view_name ?? 'v_biz_order';
  const his = (input.his_records ?? []).map((record) => ({
    source: DEFAULT_SOURCE_NAMES.B,
    locator: (record.locator ?? `${viewName}:${record.business_key}`).trim(),
    text: maskText(hisRecordText(record)).text,
  }));

  const tickets = (input.tickets ?? []).map((record) => ({
    source: DEFAULT_SOURCE_NAMES.C,
    locator: (record.locator ?? `itsm_ticket:${record.ticket_id}`).trim(),
    text: maskText(ticketRecordText(record)).text,
  }));

  const groups: CrossSourceGroup[] = [
    {
      slot: CROSS_SOURCE_SLOTS[0],
      name: DEFAULT_SOURCE_NAMES.A,
      evidence: gateway,
      unavailable: input.event.evidence_refs.length === 0,
      unavailable_reason:
        input.event.evidence_refs.length === 0 ? '本次失败没有带出可引用的网关日志行' : undefined,
    },
    {
      slot: CROSS_SOURCE_SLOTS[1],
      name: DEFAULT_SOURCE_NAMES.B,
      evidence: his,
      unavailable: (input.his_records ?? []).length === 0,
      unavailable_reason:
        (input.his_records ?? []).length === 0
          ? (input.his_unavailable_reason ?? '本次没有取到 HIS 只读视图记录')
          : undefined,
    },
    {
      slot: CROSS_SOURCE_SLOTS[2],
      name: DEFAULT_SOURCE_NAMES.C,
      evidence: tickets,
      unavailable: (input.tickets ?? []).length === 0,
      unavailable_reason:
        (input.tickets ?? []).length === 0
          ? (input.tickets_unavailable_reason ?? '本次没有取到院内工单历史')
          : undefined,
    },
  ];

  return groups;
}

/**
 * 拼模型的请求输入（三类源 + 候选单号 + 字典）。
 *
 * **导出给运维通道**：`npm run verdict -- --dry-run` 用它打印
 * 「这次要发给模型的东西」，与真实路径**逐字同源** ——
 * 干跑看到的证据集与真跑发出的证据集必然一致。
 *
 * @param input 判定输入
 */
export function buildVerdictPromptInput(input: VerdictEngineInput): VerdictPromptInput {
  const candidates = resolveCandidates(input);
  return {
    interface_code: input.event.interface_code,
    error_code: input.event.error_code,
    request_serial: input.event.request_serial,
    occurred_at: input.event.occurred_at,
    event_fp: input.event.event_fp,
    candidate_business_keys: candidates,
    sources: buildSourceGroups(input),
    dictionary: input.dictionary,
  };
}

/**
 * 生成结论单草稿（供 R3 / R4 守门）。
 *
 * **调用方给了草稿就按草稿守门**（`input.conclusion`，逐字用，不替他补要素 ——
 * 补了就守不住门了）；没给才按事件与模型结论生成默认草稿。
 *
 * 默认草稿的失败步**取判定内核 v2 的定位结果**（`locateFailureStep`）——
 * v1 只能拿错误码查一张粗粒度对照表，v2 是「确定性规则 × 模型判定」互印出来的。
 * 影响单据取模型给出的单号，责任岗位来自接口目录，时限按岗位 SLA。
 *
 * **多条定位互相矛盾时不取「最像的一个」**：判「未定位」，
 * 让 R29（置信度分层）把它降为待人工。
 *
 * @param input 判定输入
 * @param affected 模型给出的业务单号
 * @param stepLocations 失败步定位结果
 * @param now 判定时刻
 */
function buildConclusion(
  input: VerdictEngineInput,
  affected: readonly string[],
  stepLocations: readonly StepLocation[],
  now: string,
): ConclusionDraft {
  if (input.conclusion !== undefined) return input.conclusion;

  const cfg = resolveClassifyConfig();
  const role = resolveOwnerRole(input.interface_owner);
  const minutes = cfg.role_due_minutes[role ?? RESPONSIBLE_ROLES.DUTY] ?? 30;
  const dueAt = new Date(Date.parse(now) + minutes * 60_000).toISOString();

  // 失败步：定位结果里**唯一**一个非「未定位」的环节。
  // 定位为空（模型没给出任何可用结论）⇒ 回落到错误码粗判（v1 的老口径）；
  // 定位有多个互不相同的环节 ⇒ 不取任何一个，判「未定位」。
  const located = [
    ...new Set(
      stepLocations
        .map((item) => item.stage)
        .filter((stage) => stage !== FAILURE_STAGES.UNKNOWN),
    ),
  ];
  const failedStep =
    located.length === 1
      ? (located[0] as string)
      : located.length === 0
        ? guessFailureStage(input.event.error_code)
        : FAILURE_STAGES.UNKNOWN;

  return {
    failed_step: failedStep,
    affected_business_keys: affected,
    suggested_action: '按结论单派单修复或补发（人工确认后写回工单）',
    owner_role: role ?? RESPONSIBLE_ROLES.DUTY,
    due_at: dueAt,
  };
}
