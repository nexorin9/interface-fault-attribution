/**
 * 渲染层视图模型（纯函数，无副作用、无 Node 依赖）。
 *
 * ── 分层纪律 ────────────────────────────────────────────────────────────
 *
 * ```
 *   ImpactDataset（引擎给的纯数据）
 *        │  本文件：排序 / 派生状态 / 过滤 / 分页 / 文案
 *        ▼
 *   EventNodeView · ImpactRowView（界面直接摆的形状）
 * ```
 *
 * 界面组件里**不写业务判断**：状态怎么算、列表怎么排、超过多少行分页、
 * 中文标签怎么写，都在这里。组件只负责摆。
 *
 * 这样做的两个好处：
 *
 * 1. **可测**：纯函数在 node 环境里直接跑单测，不必起浏览器；
 * 2. **不漂**：界面显示的判定/状态/置信度与导出的清单同源同值，
 *    不会出现「界面说 5 笔、导出 CSV 说 4 笔」。
 */
import type { ImpactDataset } from '../core/impact-dataset.ts';

/** 事件在界面上的四种态。 */
export type EventState = 'located' | 'orphan' | 'ambiguous' | 'degraded';

/** 判定码（与引擎一致）。 */
export type Verdict =
  | 'settled'
  | 'queued'
  | 'needs_resend'
  | 'orphan'
  | 'reject'
  | 'ambiguous'
  | 'pending_review';

/** 事件树的一行。 */
export interface EventNodeView {
  /** 事件指纹（幂等键） */
  id: string;
  /** 接口编码 */
  interfaceCode: string;
  /** 归一化错误码 */
  errorCode: string;
  /** 发生时间 `YYYY-MM-DD HH:mm:ss` */
  occurredAt: string;
  /** 事件态：已定位 / 孤儿 / 歧义 / 待人工判读 */
  state: EventState;
  /** 命中业务单号（孤儿与歧义可能为空） */
  businessKey?: string;
  /** 判定码 */
  verdict: Verdict;
  /** 证据行条数 */
  evidenceCount: number;
}

/** 影响面清单的一行。 */
export interface ImpactRowView {
  /** 事件指纹（行主键：业务单号可能重复，事件指纹不会） */
  eventFp: string;
  /** 业务单号（无主留空） */
  businessKey: string;
  /** 判定码 */
  verdict: Verdict;
  /** 判定中文 */
  verdictLabel: string;
  /** 置信度 0–1 */
  confidence: number;
  /** 失败环节 */
  failedStep: string;
  /** 第一条证据定位串（完整路径 `文件名:行号`，可复制进工单） */
  evidenceRef: string;
  /** 证据定位串的显示形态（只留文件名与行号，列窄时不至于截成半个词） */
  evidenceRefLabel: string;
  /** 证据行条数 */
  evidenceCount: number;
  /** 依据（规则编号 + 机器理由 + 人工复核意见） */
  basis: string;
  /** 处置状态码 */
  status: string;
  /** 处置状态中文 */
  statusLabel: string;
  /** 发生时间 */
  occurredAt: string;
  /** 接口编码 */
  interfaceCode: string;
  /** 建议动作（任务 37 的结论单草稿直接取这一句） */
  suggestedAction: string;
  /** 责任岗位（集成岗 / 值班岗 / 厂商对接人） */
  ownerRole: string;
  /** 是否降级态（降级不出可执行动作） */
  degraded: boolean;
  /** 已挂的院内工单号（派单成功后回填；未派单为空串） */
  ticketId: string;
  /** 降级原因码（降级态才有；空串表示非降级） */
  degradeReason: string;
}

/**
 * 判定码 → 中文。
 *
 * **与 `src/ledger/export.ts` 的 `VERDICT_LABELS` 逐字一致** ——
 * 界面上的判定词与导出的清单用同一套说法，贴进工单时不会出现两套词。
 */
export const VERDICT_LABELS: Readonly<Record<Verdict, string>> = {
  settled: '已了结',
  queued: '待处理',
  needs_resend: '需补发',
  orphan: '无主',
  reject: '拒判',
  ambiguous: '歧义',
  pending_review: '待复核',
};

/** 处置状态码 → 中文（与 `src/ledger/export.ts` 的 `IMPACT_STATUS_LABELS` 同口径）。 */
export const STATUS_LABELS: Readonly<Record<string, string>> = {
  dispatched: '已派单',
  reviewed: '已复核',
  manual_pending: '待人工',
  no_action: '无需动作',
  pending_review: '待复核',
};

/** 事件态 → 中文。 */
export const EVENT_STATE_LABELS: Readonly<Record<EventState, string>> = {
  located: '已定位',
  orphan: '孤儿',
  ambiguous: '歧义',
  degraded: '降级',
};

/**
 * 事件树的状态过滤取值。
 *
 * 除四种事件态与 `all` 外，多一个 **`pending`（待人工）**：
 * 它不是一个事件态，而是「**所有需要人判读的事件**」——
 * 孤儿（找不到业务单号）、歧义（多主不取最像的一个）、降级（模型不可达转字段对账）。
 *
 * 这三类的共同点是：**机器给不出可执行结论，只能交人**。
 * 托盘菜单的「查看待人工」就是要一键落到这个集合上，
 * 所以过滤条上必须有它 —— 否则托盘点完，界面上看不出自己到了哪儿。
 */
export type EventStateFilter = EventState | 'all' | 'pending';

/** `pending`（待人工）包含哪些事件态。 */
export const PENDING_EVENT_STATES: readonly EventState[] = ['orphan', 'ambiguous', 'degraded'];

/** 待人工事件数（孤儿 + 歧义 + 降级）。 */
export function countPendingEvents(nodes: readonly EventNodeView[]): number {
  return nodes.filter((node) => node.state !== 'located').length;
}

/** 一页最多显示多少行（超过就分页 —— 核查类表格不能一次铺几千行）。 */
export const IMPACT_PAGE_SIZE = 200;

/**
 * 时间归一：库里可能是 `2026-12-09 02:14:07`，也可能是 ISO8601。
 * 界面统一显示 `YYYY-MM-DD HH:mm:ss`（院内看表习惯）。
 *
 * @param raw 原始时间串
 */
export function normalizeOccurredAt(raw: string | undefined): string {
  if (raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(trimmed);
  if (match) return `${match[1]} ${match[2]}`;
  return trimmed;
}

/**
 * 排序键：把时间换成可比较的数值。
 *
 * 解析不了就退化成 0（排在最后），**不猜时间** —— 猜出来的顺序会骗人。
 *
 * @param raw 原始时间串
 */
export function occurredAtSortKey(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const normalized = raw.trim().replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * 定位串的短显示：只留文件名与行号。
 *
 * 清单里存的是「相对路径:行号」（如
 * `tests/samples/gateway/gateway-2026-12-09.log:2`），列宽有限时直接贴
 * 会被截成半个词，看不出是哪一行。短显示保留**文件名 + 行号**，
 * 完整路径仍在单元格的 `title` 与复制内容里 —— 定位串一字不改。
 *
 * @param locator 完整定位串
 */
export function shortenLocator(locator: string): string {
  if (locator === '') return '';
  const index = locator.lastIndexOf(':');
  if (index <= 0) return locator;
  const path = locator.slice(0, index);
  const line = locator.slice(index + 1);
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? `${path.slice(slash + 1)}:${line}` : locator;
}

/**
 * 置信度显示：`0.93` → `93%`。
 *
 * 界面用百分比而不是小数，是因为值班工程师判断「要不要信这条」时
 * 心里是按百分比想的；小数两三位看着像精确值，其实是拍的。
 *
 * @param value 0–1 的置信度
 */
export function formatConfidence(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const percent = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return `${percent}%`;
}

/**
 * 判定码归一：库里出现未知判定码时退回「待复核」，不硬套一个标签。
 *
 * @param raw 原始判定码
 */
export function normalizeVerdict(raw: string | undefined): Verdict {
  switch (raw) {
    case 'settled':
    case 'queued':
    case 'needs_resend':
    case 'orphan':
    case 'reject':
    case 'ambiguous':
    case 'pending_review':
      return raw;
    default:
      return 'pending_review';
  }
}

/**
 * 事件态推导。
 *
 * 顺序有讲究：
 *
 * 1. **降级优先** —— 模型不可达时落下的规则对账结论一律标「待人工判读」，
 *    哪怕它挂上了业务单号：这类结论**不出可执行动作**，不能看着像已定位。
 * 2. **无主** —— 判定就是 orphan，或压根没挂上业务单号。
 * 3. **多主** —— 判定是 ambiguous，或业务单号位给了多个候选（` | ` 分隔）。
 * 4. 其余才是**已定位**。
 *
 * @param row 清单行
 * @param detail 行明细
 */
export function deriveEventState(
  row: ImpactDataset['rows'][number],
  detail: ImpactDataset['details'][number] | undefined,
): EventState {
  if (detail?.degraded === true) return 'degraded';
  if (row.verdict === 'orphan') return 'orphan';
  if (row.business_key.trim() === '') return 'orphan';
  if (row.verdict === 'ambiguous') return 'ambiguous';
  if (row.business_key.includes(' | ')) return 'ambiguous';
  return 'located';
}

/**
 * 数据包 → 事件树节点（**按时间倒序**）。
 *
 * 倒序的理由：值班工程师看的是「刚出的事」，最新一条必须在最上面。
 * 同一时刻的按事件指纹排序，保证每次刷新顺序稳定（不跳行）。
 *
 * @param dataset 界面数据包
 */
export function toEventNodes(dataset: ImpactDataset): EventNodeView[] {
  const nodes: EventNodeView[] = dataset.rows.map((row, index) => {
    const detail = dataset.details[index];
    const businessKey = row.business_key.trim();
    return {
      id: row.event_fp,
      interfaceCode: row.interface_code,
      errorCode: detail?.error_code ?? '',
      occurredAt: normalizeOccurredAt(detail?.occurred_at),
      state: deriveEventState(row, detail),
      ...(businessKey === '' ? {} : { businessKey }),
      verdict: normalizeVerdict(row.verdict),
      evidenceCount: detail?.evidence.length ?? 0,
    };
  });

  nodes.sort((left, right) => {
    const diff = occurredAtSortKey(right.occurredAt) - occurredAtSortKey(left.occurredAt);
    if (diff !== 0) return diff;
    return right.id.localeCompare(left.id);
  });
  return nodes;
}

/**
 * 数据包 → 影响面清单行（与导出的 CSV 同序）。
 *
 * @param dataset 界面数据包
 */
export function toImpactRows(dataset: ImpactDataset): ImpactRowView[] {
  return dataset.rows.map((row, index) => {
    const detail = dataset.details[index];
    const locators = row.evidence_locators
      .split('；')
      .map((item) => item.trim())
      .filter((item) => item !== '');
    return {
      eventFp: row.event_fp,
      businessKey: row.business_key,
      verdict: normalizeVerdict(row.verdict),
      verdictLabel: VERDICT_LABELS[normalizeVerdict(row.verdict)],
      confidence: row.confidence,
      failedStep: detail?.failed_step ?? '',
      evidenceRef: locators[0] ?? '',
      evidenceRefLabel: shortenLocator(locators[0] ?? ''),
      evidenceCount: detail?.evidence.length ?? locators.length,
      basis: row.basis,
      status: row.status,
      statusLabel: STATUS_LABELS[row.status] ?? row.status,
      occurredAt: normalizeOccurredAt(detail?.occurred_at),
      interfaceCode: row.interface_code,
      suggestedAction: detail?.suggested_action ?? '',
      ownerRole: detail?.owner_role ?? '',
      degraded: detail?.degraded === true,
      ticketId: detail?.ticket_id ?? '',
      degradeReason: detail?.degrade_reason ?? '',
    };
  });
}

/** 事件过滤条件。 */
export interface EventFilter {
  /** 事件态过滤；`all` 或不给 = 不按状态过滤；`pending` = 所有待人工事件 */
  state?: EventStateFilter | undefined;
  /** 接口编码过滤；空串或不给 = 不按接口过滤 */
  interfaceCode?: string | undefined;
}

/**
 * 过滤事件（状态 + 接口两个维度同时生效）。
 *
 * @param nodes 事件节点
 * @param filter 过滤条件
 */
export function filterEventNodes(
  nodes: readonly EventNodeView[],
  filter: EventFilter = {},
): EventNodeView[] {
  const state = filter.state ?? 'all';
  const interfaceCode = (filter.interfaceCode ?? '').trim();
  return nodes.filter((node) => {
    if (state === 'pending') {
      if (node.state === 'located') return false;
    } else if (state !== 'all' && node.state !== state) {
      return false;
    }
    if (interfaceCode !== '' && node.interfaceCode !== interfaceCode) return false;
    return true;
  });
}

/**
 * 各状态的事件数（过滤条上的角标）。
 *
 * @param nodes 事件节点
 */
export function countEventsByState(
  nodes: readonly EventNodeView[],
): Record<EventState, number> {
  const counts: Record<EventState, number> = { located: 0, orphan: 0, ambiguous: 0, degraded: 0 };
  for (const node of nodes) counts[node.state] += 1;
  return counts;
}

/**
 * 接口清单（带条数）：过滤下拉里的选项按条数倒序，多的排前面。
 *
 * @param nodes 事件节点
 */
export function listInterfaces(
  nodes: readonly EventNodeView[],
): Array<{ code: string; count: number }> {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    counts.set(node.interfaceCode, (counts.get(node.interfaceCode) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((left, right) =>
      right.count === left.count ? left.code.localeCompare(right.code) : right.count - left.count,
    );
}

/** 分页结果。 */
export interface ImpactPage {
  /** 当前页码（从 1 开始） */
  page: number;
  /** 总页数 */
  pageCount: number;
  /** 总条数 */
  total: number;
  /** 当前页的行 */
  rows: ImpactRowView[];
}

/**
 * 影响面清单分页。
 *
 * 超过 `pageSize`（默认 200）才分页；不足一页时 `pageCount` 为 1，
 * 界面据此决定要不要显示翻页控件。
 *
 * @param rows 全部行
 * @param page 目标页码（从 1 开始）
 * @param pageSize 每页行数
 */
export function paginateImpactRows(
  rows: readonly ImpactRowView[],
  page: number,
  pageSize: number = IMPACT_PAGE_SIZE,
): ImpactPage {
  const total = rows.length;
  const size = Math.max(1, Math.floor(pageSize));
  const pageCount = Math.max(1, Math.ceil(total / size));
  // 页码越界时回到最后一页，不返回空页（空页会被误读成「没有数据」）
  const current = Math.min(Math.max(1, Math.floor(page) || 1), pageCount);
  const start = (current - 1) * size;
  return {
    page: current,
    pageCount,
    total,
    rows: rows.slice(start, start + size),
  };
}
