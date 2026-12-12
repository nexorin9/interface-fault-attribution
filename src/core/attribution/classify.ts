import { createHash } from 'node:crypto';
import {
  checkHardGates,
  isResponsibleRole,
  RESPONSIBLE_ROLE_DETAILS,
  RESPONSIBLE_ROLES,
  type ConclusionDraft,
  type GateReport,
  type ResponsibleRole,
} from '../rules/gates.ts';
import {
  FAILURE_STAGES,
  type FailureEvent,
  type FailureStage,
  type RouteVerdict,
  type VerdictKind,
} from '../types.ts';
import { guessFailureStage } from './locate-step.ts';
import { TERMINAL_STATUSES } from './recompute.ts';

/**
 * 失败步枚举与粗粒度判定**从 `locate-step.ts` 取**（判定内核 v2 · 任务 21）。
 *
 * 失败步的枚举只有一处定义（`src/core/types.ts`），判定表也只有一处
 * （`src/core/attribution/locate-step.ts`）—— 本文件继续原样导出，
 * 调用方不必改 import 路径。
 */
export { FAILURE_STAGES, guessFailureStage };
export type { FailureStage };

/**
 * 影响面分类（归属索引引擎⑧ · 任务 13）。
 *
 * 归属解决了「这次失败挂在**哪张单**上」，但值班工程师还要知道三件事：
 *
 * 1. 这张单**受没受影响**（已成功落地？在途？还是压根没落地）？
 * 2. 要不要**补发**？
 * 3. 补不了的话，**该找谁**？
 *
 * 本模块把这三件事做成一档**五分类**：
 *
 * | 判定 | 含义 | 要不要人工动作 |
 * |---|---|---|
 * | `settled` | 归属确定，且业务单据**已成功落地**，这次失败没有留下影响 | 不用管 |
 * | `queued` | 归属确定，但**还不能动手**：单据在途 / 状态查不清 / 补发三闸没过 | 要，等人处理（本模块给出「该找谁」） |
 * | `needs_resend` | 归属确定，单据**尚未落地**，且补发三闸全过 | 要，且**允许**生成补发动作 |
 * | `orphan` | 无主（压根挂不上单） | 只计数，不产出结论 |
 * | `reject` | 拒判（多主 / 字段缺失 / 硬规则未过） | 转人工 |
 *
 * ── 补发三闸（任一不过即一票否决）──────────────────────────────────────
 *
 * 补发是把一次失败的接口调用**再发一遍**。发错的代价是**重复业务记录**
 * （同一张结算单落两遍），所以补发必须同时满足三条：
 *
 * | 闸 | 名称 | 判定算子 |
 * |---|---|---|
 * | ① | 幂等键闸 | 补发**必须带幂等键**（`resend_token`）；无幂等键不得补发 |
 * | ② | 已投递闸 | **没有**「已成功投递」证据；有 ⇒ 不得补发（会重复） |
 * | ③ | 版本闸 | 事件版本**未漂移**（起草时看到的版本 = 台账当前版本）；漂移 ⇒ 先重新复核 |
 *
 * 任一不过 ⇒ **不生成补发动作**，只产出「该找谁」说明。
 * 这是本模块最重要的一条纪律：宁可让值班工程师多问一句，也不要重复落一张单。
 *
 * ── R1–R4 硬规则守门 ──────────────────────────────────────────────────
 *
 * 分类之前先过 `src/core/rules/gates.ts` 的四条硬规则（一票否决）。
 * 硬规则挂的是官方依据（国家医疗保障局令第 2 号 / 国务院令第 735 号 /
 * 国卫办医发〔2018〕14 号 / 国卫医发〔2018〕8 号），不是本院工程判断。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 *
 * 1. `Routes::route()` L98-121：
 *    ```rust
 *    /// A response is claimed by whoever is waiting for it, and
 *    /// the expectation is consumed - a second answer to one request has no owner.
 *    if let Some(id) = frame.response_id() {
 *        return match self.requests.remove(id) {
 *            Some(session) => Routed::Session(session),
 *            None => Routed::Orphan,
 *        };
 *    }
 *    ```
 *    —— 源产品把「一次请求只登记一个等待者、应答只被消费一次」写进了路由。
 *    融合后：**补发就是「再消费一次」**，没有幂等键的补发在源语义里
 *    就是第二个应答 —— 它没有主人（`Routed::Orphan`），在本院就是一张重复落地的单。
 *    所以幂等键闸（①）不是保守，是照搬源语义。
 *
 * 2. `Routed::Orphan` L62-67：
 *    「Nothing owns it. Kept as its own answer rather than folded into `Connection`
 *    so it can be counted and logged as the anomaly it is.」
 *    融合后：已投递闸（②）宁可判「不能补发」，也不制造第二个无主应答；
 *    无主的失败单独计数，不折进正常路径。
 *
 * 3. `apps/web/src/features/block-agent/primitives/create-connector-continuation.ts` L24 / L37：
 *    ```ts
 *    const revision = deps.revision();
 *    ...
 *    if (deps.disabled() || revision !== deps.revision()) { … }
 *    ```
 *    —— 源产品在「继续跑之前」比对一次版本，变了就停下让人重新看。
 *    融合后：版本闸（③）照搬这条语义：**起草结论时看到的版本**
 *    与**台账里现在的版本**不一致，说明这期间有人处理过，
 *    必须重新复核，不许拿旧结论直接派单。
 */

/** 业务单据的落地状态。 */
export const DELIVERY_STATES = {
  /** 已成功落地：结算完成 / 投递成功 / 已生效。 */
  LANDED: 'landed',
  /** 在途：已受理待处理 / 排队中 / 重试中。 */
  IN_FLIGHT: 'in_flight',
  /** 尚未落地：失败 / 待提交 / 未上传。 */
  NOT_LANDED: 'not_landed',
  /** 已终结：已退费 / 已作废 / 已撤销 / 已取消 —— 不再有后续处理空间。 */
  TERMINAL: 'terminal',
  /** 未知：状态查不清（查不成 / 没查 / 状态字段不认识）。 */
  UNKNOWN: 'unknown',
} as const;

/** 业务单据的落地状态。 */
export type DeliveryState = (typeof DELIVERY_STATES)[keyof typeof DELIVERY_STATES];

/** 落地状态的中文标签。 */
export const DELIVERY_STATE_LABELS: Readonly<Record<DeliveryState, string>> = {
  [DELIVERY_STATES.LANDED]: '已成功落地',
  [DELIVERY_STATES.IN_FLIGHT]: '在途',
  [DELIVERY_STATES.NOT_LANDED]: '尚未落地',
  [DELIVERY_STATES.TERMINAL]: '已终结',
  [DELIVERY_STATES.UNKNOWN]: '状态未知',
};

/** 补发三闸的名称。 */
export const RESEND_GATE_NAMES = {
  /** ① 幂等键闸。 */
  IDEMPOTENCY_KEY: 'idempotency_key',
  /** ② 已投递闸（没有已成功投递证据）。 */
  NOT_ALREADY_DELIVERED: 'not_already_delivered',
  /** ③ 版本闸（事件版本未漂移）。 */
  EVENT_VERSION_STABLE: 'event_version_stable',
} as const;

/** 补发闸名称。 */
export type ResendGateName = (typeof RESEND_GATE_NAMES)[keyof typeof RESEND_GATE_NAMES];

/** 补发闸的中文标签。 */
export const RESEND_GATE_LABELS: Readonly<Record<ResendGateName, string>> = {
  [RESEND_GATE_NAMES.IDEMPOTENCY_KEY]: '幂等键闸',
  [RESEND_GATE_NAMES.NOT_ALREADY_DELIVERED]: '已投递闸',
  [RESEND_GATE_NAMES.EVENT_VERSION_STABLE]: '版本闸',
};

/**
 * 失败步（错在哪一环节）的枚举与判定表在 `locate-step.ts`（判定内核 v2 · 任务 21）。
 *
 * v1 在这里放的是一张**只看错误码**的粗粒度对照表；v2 把它升级为
 * 「错误码 + 语义码 + 日志正文特征 × 模型判定」的合并判定，
 * 并给出**置信度分层**。本文件继续原样导出 `FAILURE_STAGES` 与
 * `guessFailureStage`（只看错误码的粗粒度档），调用方不必改 import 路径。
 */

/** 业务单据当前状态的三种来源。 */
export type OrderStateInput =
  /** 查到了这张单。 */
  | { kind: 'found'; status: string; dept?: string | undefined; amount?: number | undefined }
  /** 查无此单：HIS 只读视图里没有这张业务记录。 */
  | { kind: 'not_found' }
  /** 查不成：HIS 只读视图不可用（连不上 / 超时 / 字段改名）。 */
  | { kind: 'unavailable'; error?: string | undefined }
  /** 根本没查：状态未知。 */
  | { kind: 'unknown' };

/** 分类配置。 */
export interface ClassifyConfig {
  /** 已成功落地的状态关键词（包含匹配）。 */
  landed_statuses?: readonly string[] | undefined;
  /** 在途的状态关键词（包含匹配）。 */
  in_flight_statuses?: readonly string[] | undefined;
  /** 尚未落地的状态关键词（包含匹配）。 */
  not_landed_statuses?: readonly string[] | undefined;
  /** 终结态（精确匹配）：不再有后续处理空间 ⇒ 不补发。 */
  terminal_statuses?: readonly string[] | undefined;
  /** 各责任岗位的默认时限（分钟）。 */
  role_due_minutes?: Partial<Record<ResponsibleRole, number>> | undefined;
}

/** 默认配置。 */
export const DEFAULT_CLASSIFY_CONFIG: ClassifyConfig = {
  landed_statuses: [
    '已结算',
    '结算完成',
    '已完成',
    '已投递',
    '投递成功',
    '已生效',
    '已审核',
    '审核通过',
    '成功',
  ],
  in_flight_statuses: [
    '处理中',
    '在途',
    '已受理',
    '排队中',
    '待重试',
    '重试中',
    '待处理',
    '已接收',
    '申请中',
    '审核中',
    '已提交',
    '已推送',
  ],
  not_landed_statuses: [
    '失败',
    '未提交',
    '待提交',
    '未上传',
    '待上传',
    '未落地',
    '待落地',
    '异常',
    '中断',
    '超时',
  ],
  terminal_statuses: TERMINAL_STATUSES,
  role_due_minutes: {
    [RESPONSIBLE_ROLES.INTEGRATION]: 30,
    [RESPONSIBLE_ROLES.DUTY]: 15,
    [RESPONSIBLE_ROLES.VENDOR]: 60,
  },
};

/** 解析后的配置。 */
export interface ResolvedClassifyConfig {
  landed_statuses: readonly string[];
  in_flight_statuses: readonly string[];
  not_landed_statuses: readonly string[];
  terminal_statuses: readonly string[];
  role_due_minutes: Record<ResponsibleRole, number>;
}

/**
 * 解析并校验配置。配置非法**直接抛错**，不静默回退默认值。
 *
 * @param config 分类配置
 */
export function resolveClassifyConfig(config: ClassifyConfig = {}): ResolvedClassifyConfig {
  const landed = config.landed_statuses ?? DEFAULT_CLASSIFY_CONFIG.landed_statuses ?? [];
  const inFlight = config.in_flight_statuses ?? DEFAULT_CLASSIFY_CONFIG.in_flight_statuses ?? [];
  const notLanded = config.not_landed_statuses ?? DEFAULT_CLASSIFY_CONFIG.not_landed_statuses ?? [];
  const terminal = config.terminal_statuses ?? DEFAULT_CLASSIFY_CONFIG.terminal_statuses ?? [];
  const due = config.role_due_minutes ?? DEFAULT_CLASSIFY_CONFIG.role_due_minutes ?? {};

  if (landed.length === 0) throw new Error('已落地状态关键词为空：所有单据都会被判成未知');
  if (inFlight.length === 0) throw new Error('在途状态关键词为空：在途单据会被判成未知');
  if (notLanded.length === 0) throw new Error('未落地状态关键词为空：待提交单据会被判成未知');
  if (terminal.length === 0) throw new Error('终结态集合为空：已退费单据会被误判成待补发');

  const roleDue: Record<ResponsibleRole, number> = {
    [RESPONSIBLE_ROLES.INTEGRATION]: 30,
    [RESPONSIBLE_ROLES.DUTY]: 15,
    [RESPONSIBLE_ROLES.VENDOR]: 60,
  };
  for (const role of [RESPONSIBLE_ROLES.INTEGRATION, RESPONSIBLE_ROLES.DUTY, RESPONSIBLE_ROLES.VENDOR]) {
    const value = due[role];
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`责任岗位 ${role} 的时限非法：${value}（须为正数分钟）`);
    }
    roleDue[role] = value;
  }

  return {
    landed_statuses: [...landed],
    in_flight_statuses: [...inFlight],
    not_landed_statuses: [...notLanded],
    terminal_statuses: [...terminal],
    role_due_minutes: roleDue,
  };
}

/**
 * 把业务单据状态映射成落地状态。
 *
 * 匹配顺序：**终结态（精确）→ 在途 → 已落地 → 未落地 → 未知**。
 *
 * - 终结态用**精确匹配**：「退费申请中」不是「已退费」，
 *   按包含匹配会把它当成已退费，从而判成不该补发（而它其实还在流程里）；
 * - 其余用**包含匹配**：「已退费完成」「待上传（重试中）」这类前缀式状态要能落到正确的档。
 *
 * ⚠️ 状态关键词表是**本院工程判断**（见 `spec.md` §5.3 待确认清单），
 * 不是官方口径；升级为正式口径需信息科与医保业务岗书面确认。
 *
 * @param status 单据状态
 * @param cfg 已解析配置
 */
export function mapOrderStatus(
  status: string | undefined,
  cfg: ResolvedClassifyConfig = resolveClassifyConfig(),
): DeliveryState {
  const value = (status ?? '').trim();
  if (value === '') return DELIVERY_STATES.UNKNOWN;
  if (cfg.terminal_statuses.includes(value)) return DELIVERY_STATES.TERMINAL;
  for (const keyword of cfg.in_flight_statuses) {
    if (value.includes(keyword)) return DELIVERY_STATES.IN_FLIGHT;
  }
  for (const keyword of cfg.landed_statuses) {
    if (value.includes(keyword)) return DELIVERY_STATES.LANDED;
  }
  for (const keyword of cfg.not_landed_statuses) {
    if (value.includes(keyword)) return DELIVERY_STATES.NOT_LANDED;
  }
  return DELIVERY_STATES.UNKNOWN;
}

/**
 * 从接口目录的责任岗位字符串推出责任岗位。
 *
 * 接口目录的 `owner` 字段写的是完整称谓（「信息科接口集成岗」/「信息科值班工程师」/
 * 「XX 厂商对接人」），这里把它收敛成三个标准岗位。
 *
 * @param owner 接口目录里的 owner 字段
 */
export function resolveOwnerRole(owner: string | undefined): ResponsibleRole | undefined {
  const value = (owner ?? '').trim();
  if (value === '') return undefined;
  if (value.includes('厂商')) return RESPONSIBLE_ROLES.VENDOR;
  if (value.includes('值班')) return RESPONSIBLE_ROLES.DUTY;
  if (value.includes('集成')) return RESPONSIBLE_ROLES.INTEGRATION;
  return undefined;
}

/** 一条补发闸的判定结果。 */
export interface ResendGateOutcome {
  /** 闸名称。 */
  name: ResendGateName;
  /** 中文标签。 */
  label: string;
  /** 是否通过。 */
  passed: boolean;
  /** 中文说明。 */
  message: string;
  /** 依据（R8 / R10 / spec.md §2.3）。 */
  basis: string;
}

/** 分类输入。 */
export interface ClassifyInput {
  /** 失败事件。 */
  event: FailureEvent;
  /** 归属路由判定。 */
  route_verdict: RouteVerdict;
  /** 归属到的业务单号（仅 `settled` 有值）。 */
  business_key?: string | undefined;
  /** 候选业务单号（歧义时 >1，孤儿时 0）。 */
  candidate_keys?: readonly string[] | undefined;
  /** 业务单据当前状态。 */
  order_state?: OrderStateInput | undefined;
  /** 补发幂等键。 */
  resend_token?: string | undefined;
  /** 是否已有「已成功投递」证据。 */
  delivered_evidence?: boolean | undefined;
  /** 结论起草时看到的事件版本。 */
  draft_version?: string | undefined;
  /** 台账里的当前事件版本。 */
  current_version?: string | undefined;
  /** 结论单草稿。**给了就按草稿守门**（缺项即拒判）；没给则由系统生成默认结论单。 */
  conclusion?: ConclusionDraft | undefined;
  /** 接口目录里的责任岗位（`owner` 字段）。 */
  interface_owner?: string | undefined;
  /** HIS 只读视图名，写进依据行。 */
  view_name?: string | undefined;
  /** 配置。 */
  config?: ClassifyConfig | undefined;
  /** 判定时刻（ISO8601）。 */
  now?: string | undefined;
}

/** 一次影响面分类的结论。 */
export interface ImpactClassification {
  /** 事件指纹。 */
  event_fp: string;
  /** 接口编码。 */
  interface_code: string;
  /** 归属到的业务单号。 */
  business_key?: string | undefined;
  /** 五档判定。 */
  verdict: VerdictKind;
  /** 业务单据落地状态。 */
  delivery_state: DeliveryState;
  /** 置信度（0–1）。 */
  confidence: number;
  /** 中文说明（进结论单正文）。 */
  reason: string;
  /** 依据行（证据锚点）。 */
  basis: string[];
  /** 硬规则守门报告。 */
  gates: GateReport;
  /** 补发三闸的逐条判定。 */
  resend_gates: ResendGateOutcome[];
  /** 是否允许产生补发动作。只有 `needs_resend` 为 true。 */
  resend_allowed: boolean;
  /** 补发幂等键（仅允许补发时有值）。 */
  resend_token?: string | undefined;
  /** 责任岗位。 */
  owner_role?: ResponsibleRole | undefined;
  /** 时限。 */
  due_at?: string | undefined;
  /** 失败步。 */
  failed_step: string;
  /** 建议动作。 */
  suggested_action: string;
  /** 「该找谁」说明（不能补发时给出）。 */
  owner_hint?: string | undefined;
  /** 命中的规则编号。 */
  rules: string[];
}

/** 补发幂等键的形状：8–128 位字母数字与 `_.:-`。 */
export const RESEND_TOKEN_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

/**
 * 计算事件版本指纹。
 *
 * 版本 = 事件的**内容指纹**：事件指纹 + 发生时间 + 归属单号集合 + 证据定位串集合。
 *
 * 归属结论被改写（增量重算、人工判读）时，这几项内容会变 ⇒ 版本跟着变；
 * 版本变了就说明「起草结论时看到的那一版」已经不是现在这一版了，
 * 必须重新复核（补发三闸的版本闸）。
 *
 * @param event 事件
 */
export function computeEventVersion(event: FailureEvent): string {
  const material = [
    event.event_fp,
    event.occurred_at,
    [...event.business_keys].sort().join(','),
    event.evidence_refs.map((ref) => ref.locator).sort().join(','),
  ].join('|');
  return createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 评估补发三闸。
 *
 * 三条闸**全过**才允许生成补发动作；任一不过即一票否决。
 *
 * @param input 分类输入
 */
export function evaluateResendGates(input: ClassifyInput): ResendGateOutcome[] {
  const token = (input.resend_token ?? '').trim();
  const tokenOk = token !== '' && RESEND_TOKEN_PATTERN.test(token);
  const delivered = input.delivered_evidence === true;
  const draft = (input.draft_version ?? '').trim();
  const current = (input.current_version ?? '').trim();
  const versionComparable = draft !== '' && current !== '';

  return [
    {
      name: RESEND_GATE_NAMES.IDEMPOTENCY_KEY,
      label: RESEND_GATE_LABELS[RESEND_GATE_NAMES.IDEMPOTENCY_KEY],
      passed: tokenOk,
      message: tokenOk
        ? `补发幂等键 ${token} 可用`
        : token === ''
          ? '没有补发幂等键：无幂等键的补发可能落成第二张业务单'
          : `补发幂等键「${token}」形状不合法（须 8–128 位字母数字与 _ . : -）`,
      basis:
        'R10（经验推断，spec.md §5.3）：业务单据尚未成功落地且无幂等键 ⇒ 不可安全补发；' +
        '源语义对应 connection.rs L98-121「一次请求只登记一个等待者、应答只被消费一次」',
    },
    {
      name: RESEND_GATE_NAMES.NOT_ALREADY_DELIVERED,
      label: RESEND_GATE_LABELS[RESEND_GATE_NAMES.NOT_ALREADY_DELIVERED],
      passed: !delivered,
      message: delivered
        ? '已有「已成功投递」证据：再补发一次会造成重复业务记录'
        : '没有已成功投递的证据',
      basis:
        'spec.md §2.3 出站字段规范（resend_token 幂等键语义）+ 工程口径：已成功投递的单据再次补发会产生重复业务记录',
    },
    {
      name: RESEND_GATE_NAMES.EVENT_VERSION_STABLE,
      label: RESEND_GATE_LABELS[RESEND_GATE_NAMES.EVENT_VERSION_STABLE],
      passed: versionComparable && draft === current,
      message:
        draft === '' || current === ''
          ? '拿不到事件版本（起草版本 / 台账版本缺一）：无法确认结论没过期，按可能漂移处理'
          : draft === current
            ? `事件版本未漂移（${draft}）`
            : `事件版本已漂移（起草时 ${draft}，台账当前 ${current}）：须重新复核后再补发`,
      basis:
        'R8（spec.md §5.2）：改状态前先比对状态是否已变 —— 源语义对应 ' +
        'apps/web/.../create-connector-continuation.ts L24 / L37 的 revision 门禁',
    },
  ];
}

/**
 * 生成默认结论单。
 *
 * 结论单里的每一项都有出处：失败步由错误码粗判（任务 21 会细化），
 * 影响单据来自归属结果，建议动作来自分类结果，责任岗位来自接口目录，时限来自岗位 SLA。
 *
 * @param input 分类输入
 * @param cfg 已解析配置
 * @param now 判定时刻
 */
function buildDefaultConclusion(
  input: ClassifyInput,
  cfg: ResolvedClassifyConfig,
  now: string,
): ConclusionDraft {
  const role = resolveOwnerRole(input.interface_owner);
  const minutes = role ? cfg.role_due_minutes[role] : cfg.role_due_minutes[RESPONSIBLE_ROLES.DUTY];
  const dueAt = new Date(Date.parse(now) + minutes * 60_000).toISOString();
  const failedStep = guessFailureStage(input.event.error_code);
  const affected = input.business_key ? [input.business_key] : [];
  return {
    failed_step: failedStep,
    affected_business_keys: affected,
    suggested_action: '（分类后回填）',
    owner_role: role,
    due_at: dueAt,
  };
}

/**
 * 判定业务单据的落地状态。
 *
 * - 查无此单 ⇒ **尚未落地**（业务记录压根没建出来，正是这次失败挡住的）；
 * - 查不成 / 没查 ⇒ **未知**（查不成 ≠ 查不到，不当成已落地也不当成未落地）。
 *
 * @param input 分类输入
 * @param cfg 已解析配置
 */
export function resolveDeliveryState(
  input: ClassifyInput,
  cfg: ResolvedClassifyConfig = resolveClassifyConfig(),
): DeliveryState {
  const state = input.order_state;
  if (!state) return DELIVERY_STATES.UNKNOWN;
  switch (state.kind) {
    case 'found':
      return mapOrderStatus(state.status, cfg);
    case 'not_found':
      return DELIVERY_STATES.NOT_LANDED;
    case 'unavailable':
      return DELIVERY_STATES.UNKNOWN;
    case 'unknown':
      return DELIVERY_STATES.UNKNOWN;
    default: {
      const exhaustive: never = state;
      throw new Error(`未知业务单据状态来源：${JSON.stringify(exhaustive)}`);
    }
  }
}

/** 各判定的默认置信度（工程判断，见 `spec.md` §5.3）。 */
const VERDICT_CONFIDENCE: Readonly<Record<VerdictKind, number>> = {
  settled: 0.9,
  queued: 0.7,
  needs_resend: 0.85,
  orphan: 0.9,
  reject: 0.9,
};

/**
 * 影响面分类。
 *
 * 判定顺序（**先守门、后分类**）：
 *
 * ```
 * 路由判定
 *   ├─ orphan ────────────────▶ orphan（只计数，不产出结论）
 *   ├─ ambiguous / reject ────▶ reject（转人工）
 *   └─ settled
 *        ├─ 硬规则 R1–R4 有一条不过 ──▶ reject（结论不予采纳，转人工）
 *        └─ 全部通过
 *             ├─ 单据已落地 ──────▶ settled（不用管）
 *             ├─ 单据在途 ────────▶ queued（等重试）
 *             ├─ 状态未知 ────────▶ queued（转人工，给「该找谁」）
 *             └─ 单据尚未落地
 *                  ├─ 三闸全过 ────▶ needs_resend（允许补发）
 *                  └─ 任一不过 ────▶ queued（不补发，给「该找谁」）
 * ```
 *
 * @param input 分类输入
 */
export function classifyEvent(input: ClassifyInput): ImpactClassification {
  const cfg = resolveClassifyConfig(input.config ?? {});
  const now = input.now ?? new Date().toISOString();
  const { event } = input;

  const basis = event.evidence_refs.map((ref) => ref.locator);
  const viewName = input.view_name ?? 'v_biz_order';
  if (input.business_key) basis.push(`${viewName}:${input.business_key}`);

  const delivery = resolveDeliveryState(input, cfg);
  const conclusion = input.conclusion ?? buildDefaultConclusion(input, cfg, now);
  const gates = checkHardGates({ event, conclusion, now });

  const ownerRole = isResponsibleRole(conclusion.owner_role) ? conclusion.owner_role : undefined;
  const dueAt = (conclusion.due_at ?? '').trim() || undefined;

  /** 组装一条结论。 */
  const build = (
    verdict: VerdictKind,
    reason: string,
    extra: Partial<ImpactClassification> = {},
  ): ImpactClassification => ({
    event_fp: event.event_fp,
    interface_code: event.interface_code,
    business_key: input.business_key,
    verdict,
    delivery_state: delivery,
    confidence: VERDICT_CONFIDENCE[verdict],
    reason,
    basis,
    gates,
    resend_gates: [],
    resend_allowed: false,
    owner_role: ownerRole,
    due_at: dueAt,
    failed_step: (conclusion.failed_step ?? '').trim(),
    suggested_action: (conclusion.suggested_action ?? '').trim(),
    rules: [],
    ...extra,
  });

  // ── ① 无主：只计数，不产出影响面结论 ────────────────────────────────
  if (input.route_verdict === 'orphan') {
    return build('orphan', '无主事件：抽不到合法业务单号，只计数，不产出影响面结论', {
      rules: ['R6'],
      suggested_action: '转人工：确认该次失败对应哪张业务单据',
      failed_step: (conclusion.failed_step ?? '').trim() || FAILURE_STAGES.UNKNOWN,
    });
  }

  // ── ② 多主 / 其余拒判 ──────────────────────────────────────────────
  if (input.route_verdict !== 'settled') {
    const candidates = (input.candidate_keys ?? []).join('、');
    return build(
      'reject',
      input.route_verdict === 'ambiguous'
        ? `多主事件：抽到${candidates === '' ? '多个' : ` ${candidates} `}互不相容的业务单号，需人工判读后再定影响面`
        : '拒判事件：关键字段不齐或已被别的事件认领，需人工复核',
      {
        rules: input.route_verdict === 'ambiguous' ? ['R6', 'R7'] : ['R5'],
        suggested_action: '转人工：复核该事件后再定影响面',
        failed_step: (conclusion.failed_step ?? '').trim() || FAILURE_STAGES.UNKNOWN,
      },
    );
  }

  // ── ③ 归属成立但没有单号：自相矛盾，拒判 ────────────────────────────
  if (!input.business_key) {
    return build('reject', '路由判定为已定位但没有归属单号：结论不成立，拒判转人工', {
      rules: ['R1'],
      suggested_action: '转人工：复核归属结果',
      failed_step: (conclusion.failed_step ?? '').trim() || FAILURE_STAGES.UNKNOWN,
    });
  }

  // ── ④ 硬规则守门（一票否决）─────────────────────────────────────────
  if (!gates.passed) {
    return build('reject', `硬规则未过，不予采纳：${gates.summary}`, {
      rules: gates.failed_rules,
      suggested_action: '转人工：补齐硬规则要求的材料后重新出结论单',
      failed_step: (conclusion.failed_step ?? '').trim() || FAILURE_STAGES.UNKNOWN,
    });
  }

  const stage = (conclusion.failed_step ?? '').trim() || FAILURE_STAGES.UNKNOWN;
  const ownerText = ownerRole
    ? `${ownerRole}（${RESPONSIBLE_ROLE_DETAILS[ownerRole]}）`
    : '当班值班工程师';

  // ── ⑤ 已落地：这次失败没留下影响 ───────────────────────────────────
  if (delivery === DELIVERY_STATES.LANDED) {
    return build(
      'settled',
      `业务单据 ${input.business_key} 已成功落地（${DELIVERY_STATE_LABELS[delivery]}），本次失败未留下影响`,
      {
        rules: ['R1', 'R2', 'R3', 'R4'],
        suggested_action: '无需动作，留档备查',
        failed_step: stage,
      },
    );
  }

  // ── ⑥ 已终结：退费 / 作废 / 撤销 / 取消，不再有后续处理空间 ──────────
  if (delivery === DELIVERY_STATES.TERMINAL) {
    return build(
      'settled',
      `业务单据 ${input.business_key} 已终结（${DELIVERY_STATE_LABELS[delivery]}）：不再有后续处理空间，本次失败不补发，留档备查`,
      {
        rules: ['R1', 'R2', 'R3', 'R4'],
        suggested_action: '无需动作（业务单据已终结），留档备查',
        failed_step: stage,
      },
    );
  }

  // ── ⑦ 在途：等重试，不补发 ──────────────────────────────────────────
  if (delivery === DELIVERY_STATES.IN_FLIGHT) {    return build(
      'queued',
      `业务单据 ${input.business_key} 在途（${DELIVERY_STATE_LABELS[delivery]}），等系统重试，本次不补发`,
      {
        rules: ['R1', 'R2', 'R3', 'R4'],
        suggested_action: '观察重试队列；重试仍失败再转人工',
        failed_step: stage,
        owner_hint: `该找谁：${ownerText} —— 单据仍在流程中，先看重试结果`,
      },
    );
  }

  // ── ⑧ 状态未知：查不成 ≠ 查不到，转人工 ────────────────────────────
  if (delivery === DELIVERY_STATES.UNKNOWN) {
    return build(
      'queued',
      `业务单据 ${input.business_key} 当前状态查不清（${DELIVERY_STATE_LABELS[delivery]}）：查不成不等于查不到，不据此补发`,
      {
        rules: ['R1', 'R2', 'R3', 'R4'],
        suggested_action: '转人工：核对业务单据当前状态后再定是否补发',
        failed_step: stage,
        owner_hint: `该找谁：${ownerText} —— 状态查不清，需人工核对后再决定是否补发`,
      },
    );
  }

  // ── ⑨ 尚未落地：走补发三闸 ──────────────────────────────────────────
  const resendGates = evaluateResendGates(input);
  const blocked = resendGates.filter((gate) => !gate.passed);
  const suggestedAction =
    blocked.length === 0
      ? '补发失败调用（带幂等键）并核对业务单据落地'
      : '转人工核对后处理（当前不可安全补发）';

  if (blocked.length > 0) {
    return build(
      'queued',
      `业务单据 ${input.business_key} 尚未落地，但补发闸未全过（${blocked
        .map((gate) => gate.label)
        .join(' / ')}）：不生成补发动作，只给出该找谁`,
      {
        rules: ['R1', 'R2', 'R3', 'R4', 'R10'],
        resend_gates: resendGates,
        suggested_action: suggestedAction,
        failed_step: stage,
        owner_hint:
          `该找谁：${ownerText} —— ${blocked.map((gate) => gate.message).join('；')}`,
      },
    );
  }

  return build(
    'needs_resend',
    `业务单据 ${input.business_key} 尚未落地且补发三闸全过：允许补发（幂等键 ${(input.resend_token ?? '').trim()}）`,
    {
      rules: ['R1', 'R2', 'R3', 'R4', 'R10'],
      resend_gates: resendGates,
      resend_allowed: true,
      resend_token: (input.resend_token ?? '').trim(),
      suggested_action: suggestedAction,
      failed_step: stage,
      owner_hint: `该找谁：${ownerText} —— 补发后请核对业务单据是否落地`,
    },
  );
}
