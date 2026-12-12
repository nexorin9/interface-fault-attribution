/**
 * 渲染层视图模型（类型出口）。
 *
 * 与 `spec.md` §2.2 的内部结构（FailureEvent / AttributionVerdict）刻意分开：
 * 内部结构是取数与归因引擎的契约，视图模型是界面怎么摆的问题。
 *
 * 事件树与影响面清单的视图模型放在 `impact-view.ts`（连同排序 / 过滤 / 分页
 * 的纯函数一起），本文件只留结论单草稿与数据源健康这两块，
 * 并把事件树/清单的类型统一从这里再导出一次，组件只认这一个出口。
 */
import type { ImpactDatasetSource } from '../core/impact-dataset.ts';

export type {
  EventFilter,
  EventNodeView,
  EventState,
  ImpactPage,
  ImpactRowView,
  Verdict,
} from './impact-view.ts';

/** 证据面板的视图模型（切分 / 定位串 / 高亮 / 编码标注）。 */
export type {
  EvidenceCardView,
  EvidenceContext,
  EvidenceLineView,
  EvidenceSegment,
  PanelStorage,
} from './evidence-view.ts';

/**
 * 结论单草稿（右侧面板）。
 *
 * 六段结构对应 `spec.md` §2.2 的结论单字段：
 * 结论 / 影响单据 / 失败步 / 依据 / 建议动作 / 责任岗位与时限。
 */
export interface ConclusionDraftView {
  /** 结论正文（模型起草，人工复核后定稿）。 */
  conclusion: string;
  /** 受影响业务单号（一条一行，逐条要人工表态）。 */
  affectedKeys: string[];
  /** 失败步（连接 / 鉴权 / 报文组装 / 发送 / 应答解析 / 落库）。 */
  failedStep: string;
  /** 依据（规则编号 + 机器理由 + 人工复核意见）。 */
  basis: string;
  /** 证据定位串（`文件名:行号`；点得回原始日志行）。 */
  evidenceRefs: string[];
  /** 建议动作。 */
  suggestedAction: string;
  /** 责任岗位（集成岗 / 值班岗 / 厂商对接人）。 */
  ownerRole: string;
  /** 处理时限。 */
  dueAt: string;
  /** 降级原因（降级态才有；给界面说明「为什么这一条不出可执行动作」）。 */
  degradeReason?: string;
}

/** 确认并派单面板的视图模型（勾选、许可现算、提交载荷）。 */
export type {
  ConfirmAvailability,
  ConfirmDecision,
  ConfirmEntryView,
  DecisionMap,
  SelectionPayload,
} from './confirm-view.ts';

/**
 * 数据源健康视图：顶部状态条一行看清「三个源通没通」。
 *
 * 与引擎侧的 `ImpactDatasetSource` 同一形状 —— 界面不再另造一套。
 */
export type SourceHealthView = ImpactDatasetSource;
