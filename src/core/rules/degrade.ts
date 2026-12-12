/**
 * 降级规则对账（归属索引引擎⑨ · 任务 14）。
 *
 * ── 这条路径解决什么 ────────────────────────────────────────────────────
 *
 * 判定内核（模型）是本产品的**语义归因引擎**：报错文案、接口目录、工单描述
 * 三处措辞不一致，模型能把它们拼成同一件事。但模型是**外部依赖**：
 *
 * - 院内模型端点可能没配、可能超时、可能返回 5xx；
 * - 凭据可能失效（401/403）；
 * - 返回的 JSON 可能不满足 schema（重试一次仍不合法）。
 *
 * 这时候系统**不能瘫掉**，也**不能靠猜**。猜出来的结论会被值班工程师当成
 * 「模型说这张单受影响」而直接派单 —— 猜错一次，就是一张重复落地的业务单。
 *
 * 所以本模块是**降级路径**：模型不可达 ⇒ 退回**确定性规则对账** ——
 * 按**错误码字典**取出这次失败该比对哪些字段，把**网关侧**与 **HIS 侧**
 * 的同一张业务单据逐字段比一遍，产出**差异清单**，并给出一条
 * 「**待人工判读**」的降级结论。
 *
 * 降级结论的纪律只有一条，但它不可协商：
 *
 * > **降级态事件一律不产出可执行动作**（不生成补发动作、不自动派单、不自动关单），
 * > 状态**不推进**，本轮**不写回工单**，只进「待人工」清单等人判读。
 *
 * ── 为什么要做「字段级」而不是「整条结论」的对账 ──────────────────────
 *
 * 模型不可达时我们仍然能拿到**两边都有的事实**：网关日志写了单号与接口编码，
 * HIS 只读视图写了单号、状态、金额、科室。把这些事实逐字段比一遍，
 * 值班工程师看到的不是一句「模型挂了」，而是：
 *
 * ```
 * 业务单号 JS20261209000042   两侧一致
 * 接口编码 IF_SETTLE_UPLOAD    两侧一致
 * 状态档   网关=尚未落地 / HIS=尚未落地   两侧一致
 * ```
 *
 * 或者
 *
 * ```
 * 状态档   网关=尚未落地 / HIS=在途   ← 不一致：网关说回传失败，HIS 那边单据还在处理中
 * ```
 *
 * 后者正是**模型不可达时最该被人看见的一条差异** —— 它说明失败可能是假失败，
 * 也可能是时序问题，机器判不了，得人看。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 *
 * 1. `Routed::Orphan` L55-65：
 *    ```rust
 *    /// Nothing owns it. Kept as its own answer rather than folded into
 *    /// `Connection` so it can be counted and logged as the anomaly it is.
 *    Orphan,
 *    ```
 *    —— 源产品把「没有主人的应答」单列为一个答案，**不折进正常路径**，
 *    目的是「能计数、能当异常记录下来」。
 *    融合后：降级态事件同样**单列**：进「待人工」清单、单独计数、单独计量，
 *    不折进正常影响面清单，也不产生补发动作。
 *
 * 2. `route_inbound()` L466-477：
 *    ```rust
 *    Routed::Orphan => {
 *        tracing::warn!(
 *            frame = ?message,
 *            "dropping a runtime frame no session on this connection owns"
 *        );
 *    }
 *    ```
 *    —— 源产品对无主帧是 **warn-and-continue**：记一条告警，继续处理下一帧。
 *    融合后：模型不可达**不中断整批归因** —— 一条事件降级，其余事件照常判定。
 *
 * 3. `crates/agent/src/lib.rs` L14 `pub mod structured_output;`
 *    （「Structured output via prompted JSON generation」）
 *    —— 源产品的结构化输出是**提示式生成**，拿不到合规结构时调用方必须自己降级。
 *    融合后：schema 校验失败重试一次仍失败 ⇒ 走本模块的规则对账路径。
 *
 * 4. `crates/agent_runtime_protocol/src/testing.rs` L39-95 + L138-146
 *    （`Direction` / `to_runtime` / `to_server` / `WireTest`）
 *    —— 源产品的线级契约测试把**同一份 JSON 的两个方向**逐字段比对，
 *    方向不同则报 `WireTestFailure::Mismatch`。
 *    融合后：本模块的**字段级对账**是同一套思路的院内版：
 *    两份记录（网关侧 / HIS 侧）逐字段比，不一致就**指名道姓报出是哪个字段不一致**，
 *    而不是笼统地说「两边对不上」。
 */

import {
  DELIVERY_STATES,
  guessFailureStage,
  mapOrderStatus,
  resolveClassifyConfig,
  type DeliveryState,
} from '../attribution/classify.ts';
import { RESPONSIBLE_ROLES, type ResponsibleRole } from './gates.ts';
import {
  DEGRADE_REASONS,
  DEGRADE_REASON_LABELS,
  type DegradeReason,
} from './degrade-reasons.ts';
import { normalizeErrorCode } from '../fingerprint/normalize.ts';
import {
  buildDegradeReviewItem,
  type ManualReviewItem,
} from '../attribution/manual-review.ts';
import type { FailureEvent, RouteVerdict } from '../types.ts';

/**
 * 降级原因码与中文标签：**从 `degrade-reasons.ts` 转出**（对外接口不变）。
 *
 * 码表本体放在纯数据模块里 —— 渲染层（浏览器上下文）引不动本文件
 * （本文件要判定内核，而判定内核用 `node:crypto` 算事件版本指纹）。
 */
export { DEGRADE_REASONS, DEGRADE_REASON_LABELS, type DegradeReason };

/**
 * 降级态。
 *
 * - `none` —— 没降级（模型正常给出结论，或尚未走到判定内核）；
 * - `degraded` —— 已降级：模型不可达，转规则对账 + 待人工判读，**禁止提交**；
 * - `resolved` —— 人工已判读结案（降级闸门解除，但结论仍保留降级痕迹）。
 */
export const DEGRADE_STATES = {
  NONE: 'none',
  DEGRADED: 'degraded',
  RESOLVED: 'resolved',
} as const;

/** 降级态。 */
export type DegradeState = (typeof DEGRADE_STATES)[keyof typeof DEGRADE_STATES];

/** 待人工判读的中文标签（界面与工单描述共用同一措辞）。 */
export const MANUAL_REVIEW_LABEL = '待人工判读';

// ── 错误码字典：对账口径 ────────────────────────────────────────────────

/**
 * 字段比较方式。
 *
 * - `exact` —— 去首尾空白后逐字相等（单号、接口编码这类标识字段）；
 * - `numeric` —— 按数值比较，带容差（金额：分位误差不能算差异）；
 * - `status` —— 两侧各自映射到**投递状态档**后再比（网关侧写「上传失败」，
 *   HIS 侧写「待提交」，两者其实都是「尚未落地」）。
 */
export type FieldCompareMode = 'exact' | 'numeric' | 'status';

/** 一个参与对账的字段。 */
export interface ReconciliationField {
  /** 字段名（两侧同名）。 */
  name: string;
  /** 中文标签（进差异清单）。 */
  label: string;
  /** 比较方式。 */
  compare: FieldCompareMode;
}

/** 一个错误码的对账口径。 */
export interface ReconciliationSpec {
  /** 命中的错误码（归一后的语义码，或字典里的原始码）。 */
  code: string;
  /** 逐字段口径。 */
  fields: readonly ReconciliationField[];
  /** 中文说明：这个错误码下为什么比这几个字段。 */
  describe: string;
}

/** 常用字段（各错误码按需组合）。 */
const FIELD_BUSINESS_KEY: ReconciliationField = {
  name: 'business_key',
  label: '业务单号',
  compare: 'exact',
};
const FIELD_INTERFACE_CODE: ReconciliationField = {
  name: 'interface_code',
  label: '接口编码',
  compare: 'exact',
};
const FIELD_STATUS: ReconciliationField = {
  name: 'status',
  label: '状态档',
  compare: 'status',
};
const FIELD_AMOUNT: ReconciliationField = {
  name: 'amount',
  label: '金额',
  compare: 'numeric',
};
const FIELD_DEPT: ReconciliationField = {
  name: 'dept',
  label: '科室',
  compare: 'exact',
};

/**
 * **错误码字典 · 对账口径**。
 *
 * 键是**归一后的语义码**（`src/core/fingerprint/normalize.ts` 的 N1–N6 规则），
 * 值是「这个错误码下，该比哪些字段」。
 *
 * 为什么要有这张表：不同错误码的**可疑面**不一样。
 * 连不上目标库（`DB-UNREACHABLE`）时报文根本没出去，金额对不对毫无意义，
 * 比单号与接口编码就够；金额被拒（`DB-INVALID-NUMBER`）时金额本身就是重点，
 * 必须比金额。用一张表把「错误码 → 该比什么」固化下来，
 * 比在代码里写一堆 if 更可核验，也更容易被业务岗改口径。
 *
 * ⚠️ 这张表是**本院工程判断**（口径见 `spec.md` §5.3 待确认清单），
 * 不是官方口径。升级为正式口径须信息科与医保业务岗书面确认。
 */
export const ERROR_CODE_RECONCILIATION: Readonly<Record<string, ReconciliationSpec>> = {
  'DB-UNREACHABLE': {
    code: 'DB-UNREACHABLE',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '连不上目标库：报文没出去，金额无意义，只核单号、接口与状态档',
  },
  'DB-OBJECT-MISSING': {
    code: 'DB-OBJECT-MISSING',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '目标对象不存在：核单号、接口与状态档，确认单据确实没落地',
  },
  'DB-INVALID-NUMBER': {
    code: 'DB-INVALID-NUMBER',
    fields: [FIELD_BUSINESS_KEY, FIELD_AMOUNT, FIELD_STATUS],
    describe: '数值非法：金额本身就是可疑面，必须逐值比',
  },
  'DB-CURSOR-CLOSED': {
    code: 'DB-CURSOR-CLOSED',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '游标已关闭：核单号、接口与状态档',
  },
  'DB-INVALID-CURSOR': {
    code: 'DB-INVALID-CURSOR',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '游标无效：核单号、接口与状态档',
  },
  'HTTP-SERVER-ERROR': {
    code: 'HTTP-SERVER-ERROR',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '对端 5xx：核单号、接口与状态档（重点看 HIS 侧是否仍在途）',
  },
  'HTTP-CLIENT-ERROR': {
    code: 'HTTP-CLIENT-ERROR',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '对端 4xx：核单号、接口与状态档',
  },
  'NET-TIMEOUT': {
    code: 'NET-TIMEOUT',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '网络超时：核单号、接口与状态档',
  },
  'NET-UNREACHABLE': {
    code: 'NET-UNREACHABLE',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '网络不可达：核单号、接口与状态档',
  },
  'NET-RESET': {
    code: 'NET-RESET',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '连接被重置：核单号、接口与状态档',
  },
  'AUTH-FAILED': {
    code: 'AUTH-FAILED',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE],
    describe: '鉴权失败：与字段取值无关，只核是不是同一张单、同一条接口',
  },
  'DEVICE-OFFLINE': {
    code: 'DEVICE-OFFLINE',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '设备离线：核单号、接口与状态档',
  },
  'DEVICE-NOT-READY': {
    code: 'DEVICE-NOT-READY',
    fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS],
    describe: '设备未就绪：核单号、接口与状态档',
  },
};

/** 字典外错误码的兜底口径：能比的全比一遍。 */
export const DEFAULT_RECONCILIATION_SPEC: ReconciliationSpec = {
  code: 'DEFAULT',
  fields: [FIELD_BUSINESS_KEY, FIELD_INTERFACE_CODE, FIELD_STATUS, FIELD_AMOUNT, FIELD_DEPT],
  describe: '字典外错误码：按通用口径比对全部可得字段',
};

/**
 * 按错误码取对账口径。
 *
 * 先按归一后的**语义码**查（`ORA-12541` ⇒ `DB-UNREACHABLE`），
 * 查不到再按**原始码**查（厂商码本身就是字典键的情形），
 * 仍查不到 ⇒ 用兜底口径，并在说明里写明「字典外」。
 *
 * @param error_code 原始错误码（可带厂商前缀与尾部说明）
 */
export function resolveReconciliationSpec(
  error_code: string | undefined,
): { spec: ReconciliationSpec; semantic_code: string } {
  const semantic = normalizeErrorCode(error_code);
  const bySemantic = ERROR_CODE_RECONCILIATION[semantic];
  if (bySemantic) return { spec: bySemantic, semantic_code: semantic };

  const raw = (error_code ?? '').trim().toUpperCase();
  const byRaw = ERROR_CODE_RECONCILIATION[raw];
  if (byRaw) return { spec: byRaw, semantic_code: raw };

  return { spec: DEFAULT_RECONCILIATION_SPEC, semantic_code: semantic === '' ? 'UNKNOWN' : semantic };
}

// ── 两侧字段 ────────────────────────────────────────────────────────────

/** 网关侧字段（从失败日志行里读出来的）。 */
export interface GatewaySideFields {
  /** 业务单号。 */
  business_key?: string | undefined;
  /** 接口编码。 */
  interface_code?: string | undefined;
  /** 金额。 */
  amount?: string | number | undefined;
  /** 科室。 */
  dept?: string | undefined;
  /** 投递状态原文（`status=` 或 `msg=` 里的措辞）。 */
  status?: string | undefined;
}

/** HIS 只读视图侧的字段。 */
export interface HisSideFields {
  /** 业务单号。 */
  business_key?: string | undefined;
  /** 接口编码。 */
  interface_code?: string | undefined;
  /** 金额。 */
  amount?: string | number | undefined;
  /** 科室。 */
  dept?: string | undefined;
  /** 单据状态原文。 */
  status?: string | undefined;
  /** 更新时间（ISO8601）。 */
  updated_at?: string | undefined;
}

/** 网关日志行里 `key=value` 的取值。 */
const GATEWAY_KV = /([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|\S+)/g;

/**
 * 从一行网关日志里抽出对账要用的字段。
 *
 * 只取**键值对**里的确定事实（`biz=` / `iface=` / `amount=` / `dept=` / `status=`），
 * 自由文本（`msg=`）只在含明确状态措辞时兜底成 `status`。
 *
 * ⚠️ 这是**降级路径专用的轻量读法**：完整的日志字段归一化由
 * `src/adapters/file-drop/normalize.ts` 承担（取数适配层深化任务）。
 * 本函数只保证「模型不可达时，手上还有这些确定事实可用」。
 *
 * @param snippet 网关日志行原文
 */
export function extractGatewayFields(snippet: string): GatewaySideFields {
  const fields: GatewaySideFields = {};
  const text = snippet ?? '';
  let match: RegExpExecArray | null;
  GATEWAY_KV.lastIndex = 0;
  while ((match = GATEWAY_KV.exec(text)) !== null) {
    const key = (match[1] ?? '').toLowerCase();
    const raw = (match[2] ?? '').replace(/^"|"$/g, '');
    if (key === 'biz' && fields.business_key === undefined) fields.business_key = raw;
    else if (key === 'iface' && fields.interface_code === undefined) fields.interface_code = raw;
    else if (key === 'amount' && fields.amount === undefined) fields.amount = raw;
    else if (key === 'dept' && fields.dept === undefined) fields.dept = raw;
    else if (key === 'status' && fields.status === undefined) fields.status = raw;
  }
  if (fields.status === undefined) {
    const msg = /\bmsg="([^"]*)"/.exec(text)?.[1];
    if (msg !== undefined && msg !== '') fields.status = msg;
  }
  return fields;
}

/**
 * 网关侧措辞 → 投递状态档。
 *
 * 网关写的是**这次投递的结局**（「上传失败」「重试中」），
 * HIS 写的是**单据的状态**（「待提交」「处理中」），
 * 两侧要落到同一档才能比。
 *
 * @param text 网关侧状态原文
 */
export function mapGatewayDeliveryState(text: string | undefined): DeliveryState {
  const value = (text ?? '').trim();
  if (value === '') return DELIVERY_STATES.UNKNOWN;
  if (/已退费|作废|撤销|取消/.test(value)) return DELIVERY_STATES.TERMINAL;
  if (/重试中|处理中|排队|待重试|已受理|在途|重试/.test(value)) return DELIVERY_STATES.IN_FLIGHT;
  if (/投递成功|已投递|已完成|成功/.test(value)) return DELIVERY_STATES.LANDED;
  if (/失败|未提交|待提交|未上传|未落地|超时|中断|异常|拒绝/.test(value)) {
    return DELIVERY_STATES.NOT_LANDED;
  }
  return DELIVERY_STATES.UNKNOWN;
}

// ── 差异清单 ────────────────────────────────────────────────────────────

/** 差异类型。 */
export const DIFF_KINDS = {
  /** 两侧一致。 */
  EQUAL: 'equal',
  /** 两侧取值不一致。 */
  MISMATCH: 'mismatch',
  /** 网关侧没有这个字段。 */
  MISSING_GATEWAY: 'missing_gateway',
  /** HIS 侧没有这个字段。 */
  MISSING_HIS: 'missing_his',
  /** 两侧都没有这个字段。 */
  MISSING_BOTH: 'missing_both',
} as const;

/** 差异类型。 */
export type DiffKind = (typeof DIFF_KINDS)[keyof typeof DIFF_KINDS];

/** 差异类型的中文标签。 */
export const DIFF_KIND_LABELS: Readonly<Record<DiffKind, string>> = {
  [DIFF_KINDS.EQUAL]: '两侧一致',
  [DIFF_KINDS.MISMATCH]: '取值不一致',
  [DIFF_KINDS.MISSING_GATEWAY]: '网关侧缺该字段',
  [DIFF_KINDS.MISSING_HIS]: 'HIS 侧缺该字段',
  [DIFF_KINDS.MISSING_BOTH]: '两侧都缺该字段',
};

/** 一条字段级差异。 */
export interface FieldDiff {
  /** 字段名。 */
  field: string;
  /** 字段中文标签。 */
  label: string;
  /** 差异类型。 */
  kind: DiffKind;
  /** 网关侧取值（缺时为空串）。 */
  gateway_value: string;
  /** HIS 侧取值（缺时为空串）。 */
  his_value: string;
  /** 中文说明。 */
  message: string;
}

/** 对账容差与缺省值。 */
export interface ReconcileOptions {
  /** 金额比较容差（绝对值，默认 0.01 元）。 */
  amount_tolerance?: number | undefined;
  /** HIS 单据状态 → 投递状态档所用的关键词表（默认沿用分类模块口径）。 */
  status_mapper?: ((status: string | undefined) => DeliveryState) | undefined;
}

/** 金额比较容差的默认值。 */
export const DEFAULT_AMOUNT_TOLERANCE = 0.01;

/**
 * 把任意金额写法转成数值。转不成返回 `undefined`（不是 0 —— 0 会被误当成「金额为零」）。
 */
function toAmount(value: string | number | undefined): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const text = value.replace(/[^0-9.\-]/g, '');
  if (text === '' || text === '-' || text === '.') return undefined;
  const parsed = Number.parseFloat(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** 把任意取值转成用于显示的字符串。 */
function display(value: string | number | undefined): string {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

/**
 * 逐字段对账：比对两侧在同一业务单据上的取值，产出差异清单。
 *
 * 判定顺序：`equal` → `mismatch` → `missing_gateway` / `missing_his` / `missing_both`。
 *
 * **两侧都缺的字段不算差异**（记 `missing_both`）——
 * 网关日志里压根没有 `dept=` 时，不是「两边对不上」，是「这条信息本来就没有」。
 *
 * @param gateway 网关侧字段
 * @param his HIS 侧字段
 * @param spec 对账口径
 * @param options 容差与状态映射
 */
export function reconcileFields(
  gateway: GatewaySideFields,
  his: HisSideFields,
  spec: ReconciliationSpec,
  options: ReconcileOptions = {},
): FieldDiff[] {
  const tolerance = options.amount_tolerance ?? DEFAULT_AMOUNT_TOLERANCE;
  const mapStatus = options.status_mapper ?? ((status: string | undefined) => mapOrderStatus(status));

  const diffs: FieldDiff[] = [];

  for (const field of spec.fields) {
    const gatewayRaw =
      field.name === 'business_key'
        ? gateway.business_key
        : field.name === 'interface_code'
          ? gateway.interface_code
          : field.name === 'amount'
            ? gateway.amount
            : field.name === 'dept'
              ? gateway.dept
              : gateway.status;
    const hisRaw =
      field.name === 'business_key'
        ? his.business_key
        : field.name === 'interface_code'
          ? his.interface_code
          : field.name === 'amount'
            ? his.amount
            : field.name === 'dept'
              ? his.dept
              : his.status;

    const gatewayText = display(gatewayRaw);
    const hisText = display(hisRaw);

    if (gatewayText === '' && hisText === '') {
      diffs.push({
        field: field.name,
        label: field.label,
        kind: DIFF_KINDS.MISSING_BOTH,
        gateway_value: '',
        his_value: '',
        message: `${field.label}：两侧都没有这条取值，无从比对`,
      });
      continue;
    }
    if (gatewayText === '') {
      diffs.push({
        field: field.name,
        label: field.label,
        kind: DIFF_KINDS.MISSING_GATEWAY,
        gateway_value: '',
        his_value: hisText,
        message: `${field.label}：网关侧没有这条取值（HIS 侧为「${hisText}」），本次失败前拿不到该字段`,
      });
      continue;
    }
    if (hisText === '') {
      diffs.push({
        field: field.name,
        label: field.label,
        kind: DIFF_KINDS.MISSING_HIS,
        gateway_value: gatewayText,
        his_value: '',
        message: `${field.label}：HIS 侧没有这条取值（网关侧为「${gatewayText}」），查不成不等于查不到`,
      });
      continue;
    }

    if (field.compare === 'numeric') {
      const left = toAmount(gatewayRaw);
      const right = toAmount(hisRaw);
      if (left === undefined || right === undefined) {
        diffs.push({
          field: field.name,
          label: field.label,
          kind: DIFF_KINDS.MISMATCH,
          gateway_value: gatewayText,
          his_value: hisText,
          message: `${field.label}：至少一侧取值不是数值（网关「${gatewayText}」/ HIS「${hisText}」），无法按数值比对`,
        });
        continue;
      }
      const delta = Math.abs(left - right);
      const same = delta <= tolerance;
      diffs.push({
        field: field.name,
        label: field.label,
        kind: same ? DIFF_KINDS.EQUAL : DIFF_KINDS.MISMATCH,
        gateway_value: gatewayText,
        his_value: hisText,
        message: same
          ? `${field.label}：两侧一致（差 ${delta}，容差 ${tolerance}）`
          : `${field.label}：不一致（网关 ${left} / HIS ${right}，差 ${delta} 超过容差 ${tolerance}）`,
      });
      continue;
    }

    if (field.compare === 'status') {
      const left = mapGatewayDeliveryState(gatewayText);
      const right = mapStatus(hisText);
      const same = left === right;
      diffs.push({
        field: field.name,
        label: field.label,
        kind: same ? DIFF_KINDS.EQUAL : DIFF_KINDS.MISMATCH,
        gateway_value: gatewayText,
        his_value: hisText,
        message: same
          ? `${field.label}：两侧一致（均为「${left}」）`
          : `${field.label}：不一致（网关「${left}」/ HIS「${right}」）`,
      });
      continue;
    }

    const same = gatewayText === hisText;
    diffs.push({
      field: field.name,
      label: field.label,
      kind: same ? DIFF_KINDS.EQUAL : DIFF_KINDS.MISMATCH,
      gateway_value: gatewayText,
      his_value: hisText,
      message: same
        ? `${field.label}：两侧一致`
        : `${field.label}：不一致（网关「${gatewayText}」/ HIS「${hisText}」）`,
    });
  }

  return diffs;
}

/**
 * 只算「真差异」：取值不一致，或某一侧缺这个字段。
 * 两侧都缺不算差异（那条信息本来就没有）。
 *
 * @param diffs 差异清单
 */
export function countRealDiffs(diffs: readonly FieldDiff[]): number {
  return diffs.filter((diff) => diff.kind !== DIFF_KINDS.EQUAL && diff.kind !== DIFF_KINDS.MISSING_BOTH)
    .length;
}

// ── 降级结论 ────────────────────────────────────────────────────────────

/** 降级输入。 */
export interface DegradeInput {
  /** 失败事件。 */
  event: FailureEvent;
  /** 归属到的业务单号（路由已定，但结论出不来）。 */
  business_key?: string | undefined;
  /** 路由判定（降级不改变归属这一步的结果，默认 `settled`）。 */
  route_verdict?: RouteVerdict | undefined;
  /** 网关侧字段。 */
  gateway: GatewaySideFields;
  /** HIS 侧字段。 */
  his: HisSideFields;
  /** 降级原因。 */
  degrade_reason: DegradeReason;
  /** 降级细节（模型错误摘要；**不得含患者可识别内容**）。 */
  degrade_detail?: string | undefined;
  /** 责任岗位（R4）。 */
  owner_role?: ResponsibleRole | undefined;
  /** 时限（R4，ISO8601）。 */
  due_at?: string | undefined;
  /** HIS 只读视图名，进依据行。 */
  view_name?: string | undefined;
  /** 对账容差。 */
  amount_tolerance?: number | undefined;
  /** 判定时刻（ISO8601）。 */
  now?: string | undefined;
}

/** 降级结论。 */
export interface DegradeConclusion {
  /** 事件指纹。 */
  event_fp: string;
  /** 接口编码。 */
  interface_code: string;
  /** 业务单号。 */
  business_key?: string | undefined;
  /** 降级原因。 */
  degrade_reason: DegradeReason;
  /** 降级原因中文标签。 */
  degrade_reason_label: string;
  /** 降级细节。 */
  degrade_detail: string;
  /** 命中的对账口径（语义码或 `DEFAULT`）。 */
  matched_code: string;
  /** 对账口径说明。 */
  matched_describe: string;
  /** 参与对账的字段名。 */
  matched_fields: string[];
  /** 差异清单。 */
  diffs: FieldDiff[];
  /** 真差异条数。 */
  diff_count: number;
  /** 是否有真差异。 */
  has_diff: boolean;
  /**
   * 结论档：一律 `queued`（转人工）。
   *
   * 降级路径**永远不产出** `needs_resend` —— 模型不可达时机器没有把握，
   * 让它去生成补发动作等于让它替人做决定。
   */
  verdict: 'queued';
  /** 一律 `false`：降级态不产出任何可执行动作。 */
  resend_allowed: false;
  /** 一律 `true`：降级结论必须人工判读。 */
  requires_manual_review: true;
  /** 待人工判读标签。 */
  manual_review_label: typeof MANUAL_REVIEW_LABEL;
  /** 中文说明（进结论单正文）。 */
  reason: string;
  /** 依据行（可回查定位串）。 */
  basis: string[];
  /** 建议动作。 */
  suggested_action: string;
  /** 责任岗位。 */
  owner_role?: ResponsibleRole | undefined;
  /** 时限。 */
  due_at?: string | undefined;
  /** 失败步（由错误码粗判）。 */
  failed_step: string;
  /** 命中的规则编号。 */
  rules: string[];
}

/**
 * 降级结论构造。
 *
 * 结论的**形状**是固定的：无论两侧字段是否一致，结论都标「待人工判读」，
 * 都**不产出可执行动作**。差别只体现在差异清单与说明文字上 ——
 * 「字段一致」不等于「机器能下结论」，只说明「模型不可达时，
 * 确定性事实没有互相打架」。
 *
 * @param input 降级输入
 */
export function degradeEvent(input: DegradeInput): DegradeConclusion {
  const { event } = input;
  const { spec, semantic_code } = resolveReconciliationSpec(event.error_code);
  const diffs = reconcileFields(input.gateway, input.his, spec, {
    amount_tolerance: input.amount_tolerance,
  });
  const diffCount = countRealDiffs(diffs);
  const hasDiff = diffCount > 0;

  const viewName = input.view_name ?? 'v_biz_order';
  const basis = event.evidence_refs.map((ref) => ref.locator);
  if (input.business_key) basis.push(`${viewName}:${input.business_key}`);

  const detail = (input.degrade_detail ?? '').trim();
  const reasonText = hasDiff
    ? `${DEGRADE_REASON_LABELS[input.degrade_reason]}：已退回规则对账，${spec.fields.length} 个字段里有 ${diffCount} 处对不上，${MANUAL_REVIEW_LABEL}`
    : `${DEGRADE_REASON_LABELS[input.degrade_reason]}：已退回规则对账，${spec.fields.length} 个字段均一致，但模型不可达、语义归因未完成，${MANUAL_REVIEW_LABEL}`;

  const ownerRole = input.owner_role ?? RESPONSIBLE_ROLES.DUTY;
  const dueAt = (input.due_at ?? '').trim() || undefined;

  return {
    event_fp: event.event_fp,
    interface_code: event.interface_code,
    business_key: input.business_key,
    degrade_reason: input.degrade_reason,
    degrade_reason_label: DEGRADE_REASON_LABELS[input.degrade_reason],
    degrade_detail: detail,
    matched_code: spec.code,
    matched_describe: spec.describe,
    matched_fields: spec.fields.map((field) => field.name),
    diffs,
    diff_count: diffCount,
    has_diff: hasDiff,
    verdict: 'queued',
    resend_allowed: false,
    requires_manual_review: true,
    manual_review_label: MANUAL_REVIEW_LABEL,
    reason: reasonText,
    basis,
    suggested_action: hasDiff
      ? `转人工判读：先按差异清单核对两侧字段（${diffListText(diffs)}），确认后再决定是否补发或派单`
      : '转人工判读：两侧确定性字段无冲突，但语义归因未完成，须人工确认后再派单',
    owner_role: ownerRole,
    due_at: dueAt,
    failed_step: guessStage(event.error_code),
    rules: ['R9', 'R22'],
  };
}

/** 差异清单的一行摘要。 */
function diffListText(diffs: readonly FieldDiff[]): string {
  const real = diffs.filter((diff) => diff.kind !== DIFF_KINDS.EQUAL && diff.kind !== DIFF_KINDS.MISSING_BOTH);
  if (real.length === 0) return '无';
  return real.map((diff) => `${diff.label}（${DIFF_KIND_LABELS[diff.kind]}）`).join('、');
}

/** 失败步粗判（与 `classify.ts` 同一口径，本模块不重复维护一份表）。 */
function guessStage(error_code: string | undefined): string {
  return guessFailureStage(error_code);
}

// ── 降级闸门（提交拦截）────────────────────────────────────────────────

/** 降级闸门码。 */
export const DEGRADE_GATE_CODES = {
  /** 事件处于降级态：禁止进入提交路径。 */
  DEGRADED_EVENT: 'DEGRADED_EVENT',
  /** 事件不处于降级态：放行。 */
  OK: 'OK',
} as const;

/** 降级闸门码。 */
export type DegradeGateCode = (typeof DEGRADE_GATE_CODES)[keyof typeof DEGRADE_GATE_CODES];

/** 降级闸门输入。 */
export interface DegradeGateInput {
  /** 事件指纹。 */
  event_fp: string;
  /** 台账里的降级态。 */
  degrade_state: DegradeState | undefined;
  /** 降级原因（带出来给界面显示）。 */
  degrade_reason?: DegradeReason | undefined;
}

/** 降级闸门结论。 */
export interface DegradeGateOutcome {
  /** 是否拦截。 */
  blocked: boolean;
  /** 闸门码。 */
  code: DegradeGateCode;
  /** 中文说明（界面禁用提交按钮时展示的就是这句）。 */
  message: string;
}

/**
 * 降级闸门：降级态事件**禁止**进入提交路径。
 *
 * 这是**服务端二次拦截**。界面上的「确认并派单」按钮禁用是**第一道**，
 * 闸门是第二道 —— 界面可能被绕过（CLI 通道、脚本、界面状态过期），
 * 但闸门在业务逻辑里，任何提交请求都得先过它。
 *
 * @param input 闸门输入
 */
export function checkDegradeGate(input: DegradeGateInput): DegradeGateOutcome {
  const state = input.degrade_state ?? DEGRADE_STATES.NONE;
  if (state !== DEGRADE_STATES.DEGRADED) {
    return {
      blocked: false,
      code: DEGRADE_GATE_CODES.OK,
      message: state === DEGRADE_STATES.RESOLVED ? '降级已人工结案，可正常提交' : '未处于降级态',
    };
  }
  const reasonLabel = input.degrade_reason
    ? DEGRADE_REASON_LABELS[input.degrade_reason]
    : '模型不可达';
  return {
    blocked: true,
    code: DEGRADE_GATE_CODES.DEGRADED_EVENT,
    message: `事件 ${input.event_fp} 处于降级态（${reasonLabel}）：已退回规则对账，须人工判读后才能提交`,
  };
}

/** 降级拦截错误（服务端二次拦截用）。 */
export class DegradeBlockedError extends Error {
  /** 闸门码。 */
  readonly code: DegradeGateCode;
  /** 事件指纹。 */
  readonly event_fp: string;

  constructor(outcome: DegradeGateOutcome, event_fp: string) {
    super(outcome.message);
    this.name = 'DegradeBlockedError';
    this.code = outcome.code;
    this.event_fp = event_fp;
  }
}

/**
 * 提交前的服务端二次拦截：降级态直接抛错。
 *
 * 提交路径（任务 31）必须先调它 —— 界面禁用按钮只是提示，
 * 这里才是**不写回**的保证。
 *
 * @param input 闸门输入
 */
export function assertSubmittable(input: DegradeGateInput): void {
  const outcome = checkDegradeGate(input);
  if (outcome.blocked) throw new DegradeBlockedError(outcome, input.event_fp);
}

// ── 批量降级：计数与运行指标 ───────────────────────────────────────────

/** 降级计数。 */
export interface DegradeCounters {
  /** 本批事件总数。 */
  total: number;
  /** 降级事件数。 */
  degraded: number;
  /** 有真差异的事件数。 */
  with_diff: number;
  /** 无真差异的事件数。 */
  without_diff: number;
  /** 按降级原因分桶。 */
  by_reason: Record<string, number>;
}

/** 降级运行指标。 */
export interface DegradeMetrics {
  /** 本批事件总数。 */
  total_events: number;
  /** 降级事件数。 */
  degraded_events: number;
  /** 降级比例（0–1）。 */
  degrade_ratio: number;
  /** 按降级原因分桶。 */
  by_reason: Record<string, number>;
  /** 真差异总条数。 */
  diff_total: number;
}

/** 一条待人工处理项（降级类）。 */
export type DegradeReviewItem = ManualReviewItem;

/** 批量降级产出。 */
export interface DegradeBatchOutput {
  /** 逐条降级结论。 */
  conclusions: DegradeConclusion[];
  /** 待人工清单（降级类）。 */
  manual_review: ManualReviewItem[];
  /** 计数。 */
  counters: DegradeCounters;
  /** 运行指标。 */
  metrics: DegradeMetrics;
}

/**
 * 批量降级：逐条产出降级结论、待人工清单与运行指标。
 *
 * **一条事件降级不影响其余事件**（源产品对无主帧是 warn-and-continue，
 * 融合后是「模型挂了就降级，别的不停」）。
 *
 * @param inputs 降级输入
 */
export function degradeEvents(inputs: readonly DegradeInput[]): DegradeBatchOutput {
  const conclusions: DegradeConclusion[] = [];
  const manualReview: DegradeReviewItem[] = [];
  const byReason: Record<string, number> = {};
  let withDiff = 0;
  let diffTotal = 0;

  for (const input of inputs) {
    const conclusion = degradeEvent(input);
    conclusions.push(conclusion);
    byReason[input.degrade_reason] = (byReason[input.degrade_reason] ?? 0) + 1;
    if (conclusion.has_diff) withDiff += 1;
    diffTotal += conclusion.diff_count;
    manualReview.push(
      buildDegradeReviewItem({
        event_fp: conclusion.event_fp,
        occurred_at: input.event.occurred_at,
        interface_code: conclusion.interface_code,
        request_serial: input.event.request_serial,
        route_verdict: input.route_verdict ?? 'settled',
        degrade_reason: conclusion.degrade_reason,
        reason: conclusion.reason,
        business_key: conclusion.business_key,
        diff_count: conclusion.diff_count,
        evidence_locators: conclusion.basis,
      }),
    );
  }

  const total = conclusions.length;
  const degraded = conclusions.length;
  const counters: DegradeCounters = {
    total,
    degraded,
    with_diff: withDiff,
    without_diff: degraded - withDiff,
    by_reason: { ...byReason },
  };
  const metrics: DegradeMetrics = {
    total_events: total,
    degraded_events: degraded,
    degrade_ratio: total === 0 ? 0 : degraded / total,
    by_reason: { ...byReason },
    diff_total: diffTotal,
  };

  return { conclusions, manual_review: manualReview, counters, metrics };
}

/**
 * 运行指标行（供台账 `runtime_metrics` 表落盘）。
 *
 * 指标的 `source` 列放**降级原因**，这样值班工程师能一眼看出
 * 「是超时多、还是凭据失效多」；比例与总量另用 `model-gateway` 作 source。
 *
 * @param metrics 降级指标
 * @param recorded_at 记录时刻（ISO8601）
 */
export function toRuntimeMetricRows(
  metrics: DegradeMetrics,
  recorded_at: string,
): { metric_key: string; source: string; metric_value: number; recorded_at: string }[] {
  const rows: { metric_key: string; source: string; metric_value: number; recorded_at: string }[] = [
    {
      metric_key: 'degrade_total',
      source: 'model-gateway',
      metric_value: metrics.total_events,
      recorded_at,
    },
    {
      metric_key: 'degrade_ratio',
      source: 'model-gateway',
      metric_value: metrics.degrade_ratio,
      recorded_at,
    },
  ];
  for (const [reason, count] of Object.entries(metrics.by_reason)) {
    rows.push({
      metric_key: 'degrade_count',
      source: reason,
      metric_value: count,
      recorded_at,
    });
  }
  return rows;
}

/**
 * 降级态下的责任岗位默认时限（分钟）。
 *
 * 降级比正常判定更急 —— 模型不可达意味着**整条自动路径停了**，
 * 这时候人得尽快接手。时限沿用分类模块的岗位 SLA 口径。
 */
export function defaultDueMinutes(role: ResponsibleRole | undefined): number {
  const cfg = resolveClassifyConfig();
  return cfg.role_due_minutes[role ?? RESPONSIBLE_ROLES.DUTY] ?? 30;
}
