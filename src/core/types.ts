/**
 * 三种取数形态（文件投递 / 只读 SQL 视图 / 正式 HTTP 接口）产出**逐字段相等**的同一内部结构。
 * 字段名与 spec.md §2.2 逐字对齐，后续判定内核、影响面清单、出站写回一律引用这里的定义。
 */

/** 证据来源。同一结构可来自三类源，靠这个字段区分。 */
export type EvidenceSource = 'gateway-log' | 'his-view' | 'itsm-ticket';

/** 行编码。日志投递目录里的文件可能是 GBK / GB18030 / UTF-8，证据行必须带原编码标注。 */
export type LineEncoding = 'utf-8' | 'gbk' | 'gb18030';

/**
 * 一条证据行。
 *
 * `locator` 是**可复现定位串**，格式固定为 `文件名:行号`（或 `视图名:主键`）。
 * 界面上的「点回原始日志行」与出站工单里的引用锚点，都只用这一个字段。
 */
export interface EvidenceRef {
  source: EvidenceSource;
  locator: string;
  snippet: string;
  encoding: LineEncoding;
}

/**
 * 一次失败调用 = 一个事件。
 *
 * `event_fp` 是幂等键：hash(interface_code, request_serial, 归一化错误码, 时间窗桶)。
 * 同一失败被重试多次、同一批日志被重复投递，都必须落到同一个 `event_fp`。
 */
export interface FailureEvent {
  event_fp: string;
  interface_code: string;
  request_serial?: string | undefined;
  error_code?: string | undefined;
  occurred_at: string;
  /** 从来源抽出的业务单号候选。0 个 = 孤儿事件；>1 个 = 歧义；两者都拒判。 */
  business_keys: string[];
  /** business_keys 为空或歧义时的原因码。 */
  orphan_reason?: string | undefined;
  evidence_refs: EvidenceRef[];
}

/** 判定分类。`queued` / `needs_resend` 由任务 13 的三闸产生。 */
export type VerdictKind = 'settled' | 'queued' | 'needs_resend' | 'orphan' | 'reject';

/**
 * 失败步（错在哪一环节）。
 *
 * 六个环节 + 一个「未定位」。这是**判定内核 v2**（任务 21）的核心产物：
 * v1 只回答「影响了哪几笔」，v2 才回答「**错在哪一步**」。
 *
 * 枚举放在本文件（而不是 `locate-step.ts`）是为了让 `types.ts` 保持**叶子模块**：
 * 失败步既被分类器用、也被判定内核用，两边都从这里取，**只有一处定义**。
 */
export const FAILURE_STAGES = {
  /** 连接：连不上 / 网络不可达 / 目标库起不来。 */
  CONNECT: '连接',
  /** 鉴权：账号、口令、权限被拒。 */
  AUTH: '鉴权',
  /** 报文组装：报文本身有问题（字段缺、目标不存在、格式不对）。 */
  BUILD_PAYLOAD: '报文组装',
  /** 发送：发出去了但没等到应答 / 等待应答超时。 */
  SEND: '发送',
  /** 应答解析：对端回的东西解不开。 */
  PARSE_RESPONSE: '应答解析',
  /** 落库：写不进去（唯一键冲突、死锁）。 */
  PERSIST: '落库',
  /** 未定位：规则与模型都没给出可判定的环节。 */
  UNKNOWN: '未定位',
} as const;

/** 失败步。 */
export type FailureStage = (typeof FAILURE_STAGES)[keyof typeof FAILURE_STAGES];

/**
 * 置信度分层（任务 21）。
 *
 * | 档 | 含义 | 能不能进可执行动作 |
 * |---|---|---|
 * | `high` | 规则与模型**互相印证**，定位明确 | 能 |
 * | `medium` | 只有一侧给出定位（未经印证） | 能，但结论单标「未经印证」 |
 * | `low` | 两侧**冲突**或置信度偏低 | **不能**（自动降为待人工） |
 * | `manual` | 两侧都没定位出来 | **不能**（自动降为待人工） |
 *
 * 「低」与「待人工」一律**不得产出 `needs_resend`** —— 这是任务 21 的硬纪律。
 */
export const CONFIDENCE_TIERS = {
  /** 高：规则与模型互相印证。 */
  HIGH: 'high',
  /** 中：只有一侧给出定位。 */
  MEDIUM: 'medium',
  /** 低：两侧冲突，或置信度低于中等门槛。 */
  LOW: 'low',
  /** 待人工：两侧都没定位出来，或置信度低于低档门槛。 */
  MANUAL: 'manual',
} as const;

/** 置信度分层。 */
export type ConfidenceTier = (typeof CONFIDENCE_TIERS)[keyof typeof CONFIDENCE_TIERS];

/** 一条归因结论。每条必须挂 ≥1 条证据行锚点。 */
export interface AttributionVerdict {
  business_key: string;
  verdict: VerdictKind;
  /** 每条依据：文号条款或源日志行号。 */
  basis: string[];
  evidence_refs: EvidenceRef[];
  confidence: number;
  reason: string;
}

/** 拒判原因码。出现在 `FailureEvent.orphan_reason` 与 `AttributionVerdict.reason`。 */
export const ORPHAN_REASONS = {
  /** 关键字段缺失：接口编码 / 请求流水号 / 时间戳任一缺失。 */
  NO_INTERFACE_CODE: 'NO_INTERFACE_CODE',
  NO_REQUEST_SERIAL: 'NO_REQUEST_SERIAL',
  /** 关键字段缺失：错误码缺失（取数层按脏行处理，任务 26 引入）。 */
  NO_ERROR_CODE: 'NO_ERROR_CODE',
  NO_TIMESTAMP: 'NO_TIMESTAMP',
  /** 从来源抽不到任何业务单号。 */
  NO_BUSINESS_KEY: 'NO_BUSINESS_KEY',
  /** 抽到像业务单号但形状不合法（位數不足 / 位數超长 / 含分隔符 / 含空格 / 含全角字符）。 */
  MALFORMED_BUSINESS_KEY: 'MALFORMED_BUSINESS_KEY',
  /** 抽到 ≥2 个互不相容的业务单号。 */
  AMBIGUOUS_BUSINESS_KEY: 'AMBIGUOUS_BUSINESS_KEY',
  /** 单号种类与接口语义不符（例：检查报告回传接口上出现结算单号）。 */
  KEY_KIND_MISMATCH: 'KEY_KIND_MISMATCH',
  /** 流水号形状不可信（不是 REQ + 8 位日期 + 可选 6 位序号）。 */
  MALFORMED_REQUEST_SERIAL: 'MALFORMED_REQUEST_SERIAL',
  /** 流水号位填了业务单号 ⇒ 请求标识与归属键不可区分。 */
  REQUEST_ID_NOT_DISTINGUISHABLE: 'REQUEST_ID_NOT_DISTINGUISHABLE',
  /** 同一 (接口编码, 请求流水号) 在别的事件里已绑定到别的业务单号。 */
  REQUEST_SERIAL_CONFLICT: 'REQUEST_SERIAL_CONFLICT',
} as const;

export type OrphanReason = (typeof ORPHAN_REASONS)[keyof typeof ORPHAN_REASONS];

/**
 * 归属路由的判定（归属索引引擎② 的内部口径）。
 *
 * - `settled` —— 归属唯一确定，可进影响面清单；
 * - `ambiguous` —— 多主（抽到 ≥2 个互不相容的单号），须人工判读挂哪一张；
 * - `orphan` —— **无主**（压根抽不到合法业务单号），只计数，不产出影响面结论；
 * - `reject` —— 其余拒判（三元组不齐 / 流水号不可信 / 单号种类不符 / 已被别的事件认领）。
 */
export type RouteVerdict = 'settled' | 'ambiguous' | 'orphan' | 'reject';

/**
 * 与金标准夹具（`tests/gold/`）对齐的判定口径。
 *
 * 金标准只有三档：`settled` / `orphan` / `reject`。
 * 歧义在金标准里属于 `reject`（多主即拒判转人工），
 * 但产品内部仍保留 `ambiguous` 单独一档——值班工程师对「两笔单据同时在途」
 * 与「字段缺失」的处置动作不一样，界面上不该混成一个状态。
 */
export type GoldVerdict = 'settled' | 'orphan' | 'reject';
