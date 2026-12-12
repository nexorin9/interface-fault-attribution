/**
 * 界面数据契约：归因引擎 → 桌面工作台的**唯一交接格式**。
 *
 * ── 为什么单独定一份契约 ────────────────────────────────────────────────
 *
 * 引擎侧（`src/ledger/`）住在 Node 侧，能开 SQLite、能读文件；
 * 界面侧（`src/renderer/`）在浏览器上下文里，只能吃 JSON。
 * 两边之间隔着一道进程边界（Electron IPC），所以必须有一份**纯数据**的格式：
 *
 * - 只含可 JSON 序列化的字段（字符串 / 数字 / 布尔 / 数组 / 对象）；
 * - 不含任何节点内建对象（Buffer、Date、Error、类实例）；
 * - 字段名与 `spec.md` §2.2 的内部结构一一对应，不另造一套黑话。
 *
 * 这份文件**只放类型**，不 import 任何运行时模块 —— 界面侧 import 它时
 * 不会把 `node:fs` 之类拖进浏览器包（`import type` 在编译期就被抹掉）。
 *
 * ── 字段来源 ────────────────────────────────────────────────────────────
 *
 * | 字段 | 来源 | 说明 |
 * |---|---|---|
 * | `rows[]` | `src/ledger/export.ts` 的影响面清单八列 | 与导出的 CSV **逐字段同值** |
 * | `details[]` | 同上，与 `rows[]` **同序** | 界面额外要的明细（失败步、建议动作、证据行、复核留痕） |
 * | `sources[]` | 主进程探活 | 三个取数源通没通，不通时给原因 |
 * | `source` | 主进程 | `ledger` = 直接读台账；`snapshot` = 台账打不开时读最近一次归因快照 |
 *
 * 「界面看到的数」与「导出的清单」必须同源 —— 界面里显示 5 笔，
 * 导出的 CSV 也必须是 5 笔，对不上就说明有一处口径漂了。
 */

/** 一条证据行（原始日志行或只读视图行）。 */
export interface ImpactDatasetEvidence {
  /** 证据来源：网关日志 / HIS 只读视图 / 院内工单历史 */
  source: string;
  /** 定位串：`文件名:行号` */
  locator: string;
  /** 源文件编码（非 UTF-8 时界面要标注，避免乱码被误读成业务数据） */
  encoding: string;
  /** 证据正文（**已掩码**） */
  snippet: string;
}

/** 人工复核留痕。 */
export interface ImpactDatasetReview {
  reviewed_by: string;
  reviewed_at: string;
  review_comment: string;
  /** 机器原判（人工覆盖后仍留痕，机器重跑不许悄悄改回去） */
  machine_verdict: string;
  reviewed_verdict: string;
}

/**
 * 影响面清单的一行。
 *
 * 字段与 `src/ledger/export.ts` 的 `ImpactExportRow` **逐字一致** ——
 * 界面与导出物因此必然对得上。
 */
export interface ImpactDatasetRow {
  /** 事件指纹（幂等键，也是点回原始日志行的锚） */
  event_fp: string;
  /** 接口编码 */
  interface_code: string;
  /** 业务单号（多张用 ` | ` 分隔；无主留空） */
  business_key: string;
  /** 判定码：settled / queued / needs_resend / orphan / reject / ambiguous / pending_review */
  verdict: string;
  /** 置信度 0–1 */
  confidence: number;
  /** 依据：规则编号 + 机器理由 + 人工复核意见 */
  basis: string;
  /** 证据定位串（`文件名:行号`，多条用 `；` 分隔） */
  evidence_locators: string;
  /** 处置状态码：dispatched / reviewed / manual_pending / no_action / pending_review */
  status: string;
}

/** 一行事件的明细（界面额外要的字段）。 */
export interface ImpactDatasetDetail {
  /** 事件发生时刻 */
  occurred_at: string;
  /** 归一化错误码 */
  error_code: string | null;
  /** 业务单据在 HIS 侧的落地状态 */
  delivery_state: string | null;
  /** 失败环节：连接 / 鉴权 / 报文组装 / 发送 / 应答解析 / 落库 */
  failed_step: string;
  /** 建议动作 */
  suggested_action: string;
  /** 责任岗位（集成岗 / 值班岗 / 厂商对接人） */
  owner_role: string | null;
  /** 机器原判 */
  machine_verdict: string | null;
  /** 判定来源：machine / manual */
  verdict_source: string;
  /** 已挂的院内工单号 */
  ticket_id: string | null;
  /** 所属同因簇的簇指纹 */
  cluster_fp: string | null;
  /** 是否处于降级态（模型不可达时的规则对账结论）：降级态不出可执行动作 */
  degraded: boolean;
  /**
   * 降级原因码（降级态才有）。
   *
   * 界面上要说清「为什么这一条不出可执行动作」——
   * 只说「待人工判读」不够，得让人知道是模型不可达、超时还是凭据无效。
   */
  degrade_reason: string | null;
  /** 证据行明细 */
  evidence: ImpactDatasetEvidence[];
  /** 人工复核留痕（未复核为 null） */
  review: ImpactDatasetReview | null;
}

/** 一个取数源的可用性。 */
export interface ImpactDatasetSource {
  /** 源标识：file-drop / sql-view / http-itsm */
  id: string;
  /** 展示名 */
  label: string;
  /**
   * 源的状态，三档：
   *
   * - `ready` —— 本机已就绪（投递目录在、连接通着）；
   * - `configured` —— 凭据位配了，但**本轮没探活**（不谎称「已接入」）；
   * - `unavailable` —— 没配或探活失败，`reason` 写清原因。
   */
  state: 'ready' | 'configured' | 'unavailable';
  /** 是否可用（`ready` 或 `configured` 都算可用） */
  available: boolean;
  /** 不可用（或未探活）时的原因 */
  reason?: string;
}

/** 界面一次取数拿到的完整数据包。 */
export interface ImpactDataset {
  /** 数据生成时刻（ISO8601） */
  generated_at: string;
  /** 数据来源：ledger = 直接读台账；snapshot = 读最近一次归因快照 */
  source: 'ledger' | 'snapshot';
  /** 台账路径（快照模式下也是快照来源路径） */
  ledger_path: string;
  /** 台账里的事件总数（与 `rows.length` 可对账） */
  ledger_events: number;
  /** 影响面清单行（与导出 CSV 同序同值） */
  rows: ImpactDatasetRow[];
  /** 行明细（与 `rows` 同序） */
  details: ImpactDatasetDetail[];
  /** 渲染告警（单行失败不中断整批） */
  warnings: string[];
  /** 三个取数源的可用性 */
  sources: ImpactDatasetSource[];
}
