import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  describeMaskAudit,
  emptyMaskAudit,
  maskAuditHits,
  maskText,
  mergeMaskAudit,
  type MaskAudit,
  type MaskHit,
} from '../masking.ts';
import type { Ledger, ManualReviewRow, VerdictRow } from './repo.ts';

/**
 * 《接口故障影响面清单》导出（归属索引引擎⑪ · 任务 16）。
 *
 * ── 这份清单是什么 ────────────────────────────────────────────────────
 *
 * 归因引擎算出一堆结论之后，值班工程师要把它**带走**：
 * 贴进院内 ITSM 工单、发给厂商对接人、放进科务会的复盘材料。
 * 带走的形式就是一份清单 —— **一行一条失败事件，固定八列**。
 *
 * | 列 | 含义 |
 * |---|---|
 * | 事件指纹 | `event_fp`，幂等键，也是点回原始日志行的锚 |
 * | 接口编码 | 哪条接口 |
 * | 业务单号 | 这次失败挂在哪张业务单据上（多张用 ` | ` 分隔；无主留空） |
 * | 判定 | 五档判定：已了结 / 待处理 / 需补发 / 无主 / 拒判 |
 * | 置信度 | 0–1 |
 * | 依据 | 为什么这么判：规则编号 + 机器理由 + 人工复核意见 |
 * | 证据定位 | 原始日志行与视图行的定位串（`文件名:行号`），可逐条点回 |
 * | 状态 | 处置状态：已派单 / 已复核 / 待人工 / 无需动作 / 待复核 |
 *
 * ── 三条硬纪律 ────────────────────────────────────────────────────────
 *
 * 1. **列固定**：八列不多不少，列名一字不改。清单要能贴进工单模板，
 *    列一改，所有下游脚本都得跟着改。
 * 2. **行数可对账**：不加过滤时，导出行数必须等于台账事件数 ——
 *    对不上就说明导出漏了或多算了，导出物当场不可信。
 * 3. **导出物掩码**：患者可识别明细在**离开本机之前**就被掩掉。
 *    掩码只动内容，不动定位串 —— 掩码后仍要能点回同一行原文。
 *
 * ── 为什么清单里也有无主 / 拒判事件 ──────────────────────────────────
 *
 * R6 说「孤儿事件只计数，不产出影响面结论」—— 那指的是**不产出结论单**、
 * **不进派单路径**。清单是**分诊工具**：值班工程师要看到「今天有几条挂不上单、
 * 有几条字段不齐」，否则这些事件就永远没人管。它们的判定列写的是
 * `orphan` / `reject`，派单闸门不会放它们过去。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 *
 * 1. 文件头 L18-19：
 *    「Every inbound frame is logged to a session's transcript, which is that
 *    session's durable history, so a misrouted frame is not a delivery bug
 *    but a corrupted record.」
 *    —— 源产品把每一帧收进会话的**持久历史**。融合后：归因台账就是这次故障的
 *    持久历史；导出 = 把这段历史带走给不装本软件的人看（科务会 / 厂商 / 飞检素材）。
 *    导出因此**逐条带证据行**，而不是给一句总结。
 *
 * 2. `github_ref/macro/services/agent_harness_service/src/runtime_commands.rs`
 *    L60 / L67 `tracing::warn!(… "dropping malformed runtime command broadcast")`
 *    —— 坏消息 warn-and-continue，不中断整批。
 *    融合后：**一行渲染失败只记一条告警，其余行照导**，
 *    绝不让一行脏数据把整份清单打没（清单不全比清单里有一行报错更糟）。
 *
 * 3. `github_ref/macro/apps/web/src/features/block-agent/primitives/create-connector-continuation.ts`
 *    L24 / L37 的 `revision` 门禁 —— 继续跑之前先比对一次版本，变了就停下让人重新看。
 *    融合后：**人工复核覆盖机器判定**时把机器原判留痕
 *    （`manual_reviews.machine_verdict`），机器重跑也不许悄悄改回去。
 */

/** 导出列定义。**固定八列**，列名一字不改。 */
export const EXPORT_COLUMNS = [
  { key: 'event_fp', header: '事件指纹' },
  { key: 'interface_code', header: '接口编码' },
  { key: 'business_key', header: '业务单号' },
  { key: 'verdict', header: '判定' },
  { key: 'confidence', header: '置信度' },
  { key: 'basis', header: '依据' },
  { key: 'evidence_locators', header: '证据定位' },
  { key: 'status', header: '状态' },
] as const;

/** 导出列的 key（类型安全用）。 */
export type ExportColumnKey = (typeof EXPORT_COLUMNS)[number]['key'];

/** 导出列的中文表头（按固定顺序）。 */
export const EXPORT_HEADERS: readonly string[] = EXPORT_COLUMNS.map((column) => column.header);

/** 处置状态码。 */
export const IMPACT_STATUS = {
  /** 已派单：事件已挂院内工单。 */
  DISPATCHED: 'dispatched',
  /** 已复核：人工复核过，尚未派单。 */
  REVIEWED: 'reviewed',
  /** 待人工：判定为待处理 / 无主 / 拒判，且没人复核过。 */
  MANUAL_PENDING: 'manual_pending',
  /** 无需动作：判定为已了结，这次失败没留下影响。 */
  NO_ACTION: 'no_action',
  /** 待复核：还没跑影响面分类，机器没给判定。 */
  PENDING_REVIEW: 'pending_review',
} as const;

/** 处置状态码。 */
export type ImpactStatus = (typeof IMPACT_STATUS)[keyof typeof IMPACT_STATUS];

/** 处置状态的中文标签。 */
export const IMPACT_STATUS_LABELS: Readonly<Record<ImpactStatus, string>> = {
  [IMPACT_STATUS.DISPATCHED]: '已派单',
  [IMPACT_STATUS.REVIEWED]: '已复核',
  [IMPACT_STATUS.MANUAL_PENDING]: '待人工',
  [IMPACT_STATUS.NO_ACTION]: '无需动作',
  [IMPACT_STATUS.PENDING_REVIEW]: '待复核',
};

/** 要人看的判定。 */
const MANUAL_VERDICTS = new Set(['queued', 'orphan', 'reject']);

/** 判定码 → 中文标签。 */
const VERDICT_LABELS: Readonly<Record<string, string>> = {
  settled: '已了结',
  queued: '待处理',
  needs_resend: '需补发',
  orphan: '无主',
  reject: '拒判',
  ambiguous: '歧义',
  pending_review: '待复核',
};

/** 一行导出记录。字段与 `EXPORT_COLUMNS` 一一对应。 */
export interface ImpactExportRow {
  event_fp: string;
  interface_code: string;
  business_key: string;
  verdict: string;
  confidence: number;
  basis: string;
  evidence_locators: string;
  status: ImpactStatus;
}

/** 导出过滤条件。 */
export interface ExportFilter {
  /** 按事件指纹过滤。 */
  event_fp?: string | undefined;
  /** 按接口编码过滤。 */
  interface_code?: string | undefined;
  /** 按处置状态过滤（状态码或中文标签都认）。 */
  status?: string | undefined;
}

/** 导出的对账结果。 */
export interface ExportReconciliation {
  /** 台账里的事件总数。 */
  ledger_events: number;
  /** 导出的行数。 */
  exported_rows: number;
  /** 行数与台账是否对得上（加过滤条件时本就对不上）。 */
  matched: boolean;
}

/** 导出产物。 */
export interface ExportResult {
  /** CSV 路径（未生成时为 undefined）。 */
  csv_path?: string | undefined;
  /** JSON 路径（未生成时为 undefined）。 */
  json_path?: string | undefined;
  /** 导出行数。 */
  rows: number;
  /** 文件名（不含目录，不含扩展名）。 */
  file_stem: string;
  /**
   * 掩码审计（**合计口径**：落库前已掩的 + 本次导出补掩的）。
   *
   * 读这个数的人在问「这份清单里一共掩掉了多少患者明细」，
   * 所以口径必须是**端到端**的，不是「导出这一步动了多少」。
   */
  mask_audit: MaskAudit;
  /** 本次导出**补掩**的部分（导出层自己的动作，落库前已掩的不重复计入）。 */
  export_mask_audit: MaskAudit;
  /** 渲染告警（warn-and-continue：单行失败不中断整批）。 */
  warnings: string[];
  /** 对账结果。 */
  reconciliation: ExportReconciliation;
}

/** 导出选项。 */
export interface ExportOptions {
  /** 过滤条件。 */
  filter?: ExportFilter | undefined;
  /** 产物目录。 */
  out_dir: string;
  /** 要生成哪些格式。 */
  formats?: readonly ('csv' | 'json')[] | undefined;
  /** 文件名用的时间戳（ISO8601；缺省取当前时间）。 */
  now?: string | undefined;
  /** CSV 是否带 UTF-8 BOM（Excel 打开中文不乱码）。 */
  bom?: boolean | undefined;
}

/** JSON 导出的逐行明细。 */
export interface ExportJsonRowDetail {
  occurred_at: string;
  error_code: string | null;
  delivery_state: string | null;
  failed_step: string;
  suggested_action: string;
  owner_role: string | null;
  machine_verdict: string | null;
  verdict_source: string;
  ticket_id: string | null;
  /** 所属同因簇的簇指纹（夜间批量失败合并成单时用）。 */
  cluster_fp: string | null;
  evidence: { source: string; locator: string; encoding: string; snippet: string }[];
  review: {
    reviewed_by: string;
    reviewed_at: string;
    review_comment: string;
    machine_verdict: string;
    reviewed_verdict: string;
  } | null;
}

/** 一次收集的产物。 */
export interface CollectedImpact {
  rows: ImpactExportRow[];
  details: ExportJsonRowDetail[];
  /** 本次导出**补掩**的（导出层自己的动作）。 */
  mask_audit: MaskAudit;
  /** 落库前已经掩掉的（台账里记着的那部分）。 */
  ledger_mask_audit: MaskAudit;
  warnings: string[];
  ledger_events: number;
}

/** 把状态标签/状态码归一成语料状态码。 */
export function normalizeStatus(value: string | undefined): ImpactStatus | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const raw = value.trim();
  for (const status of Object.values(IMPACT_STATUS)) {
    if (status === raw) return status;
  }
  for (const [status, label] of Object.entries(IMPACT_STATUS_LABELS)) {
    if (label === raw) return status as ImpactStatus;
  }
  return undefined;
}

/** 解析可能存着 JSON 对象的列。 */
function safeJsonObject(raw: string): Record<string, unknown> {
  if (raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** 解析可能存着 JSON 数组的列。 */
function safeJsonArray(raw: string): string[] {
  if (raw.trim() === '') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/**
 * 依据行的组装：规则编号 + 机器理由 + 人工复核意见。
 *
 * **只掩码自由文本，不动内部标识符**。
 *
 * 这是个容易踩的坑：簇指纹 / 事件指纹都是十六进制串，
 * 纯数字的簇指纹（例如 `1458776027200320`）会被「银行卡号 16–19 位连续数字」
 * 这条规则误判成患者明细，掩掉之后簇就追不回去了。
 * 所以这里把依据拆成两段：
 *
 * - `texts` —— 来自人写的自由文本（机器理由、复核意见）⇒ **要掩码**；
 * - `refs` —— 系统内部的标识符（簇指纹、规则编号、判定码）⇒ **不掩码**。
 *
 * @param verdict 影响面结论
 * @param review 最近一次人工复核
 * @param clusterFp 所属同因簇的簇指纹
 */
function buildBasis(
  verdict: VerdictRow | undefined,
  review: ManualReviewRow | undefined,
  clusterFp?: string | undefined,
): { basis: string; hits: MaskHit[] } {
  const texts: string[] = [];
  const refs: string[] = [];
  if (clusterFp !== undefined && clusterFp !== '') refs.push(`同因簇 ${clusterFp}`);
  if (verdict) {
    const rules = safeJsonArray(verdict.basis).filter((item) => /^R\d/.test(item));
    if (rules.length > 0) refs.push(`命中规则 ${rules.join('/')}`);
    if (verdict.reason.trim() !== '') texts.push(verdict.reason.trim());
    if (
      verdict.verdict_source === 'manual' &&
      verdict.machine_verdict &&
      verdict.machine_verdict !== verdict.verdict
    ) {
      refs.push(`机器原判 ${verdict.machine_verdict}（已被人工覆盖）`);
    }
  }
  if (review) {
    const comment = review.review_comment.trim();
    const tail = comment === '' ? '' : `：${comment}`;
    texts.push(`人工复核（${review.reviewed_by} ${review.reviewed_at}）${tail}`);
  }

  const hits: MaskHit[] = [];
  const maskedTexts = texts.map((text) => {
    const masked = maskText(text);
    hits.push(...masked.hits);
    return masked.text;
  });
  return { basis: [...maskedTexts, ...refs].join('；'), hits };
}

/**
 * 没有影响面结论时的兜底置信度（工程判断，见 `spec.md` §5.3）。
 *
 * 路由判定本身就说明了把握程度：归属唯一 ⇒ 高；无主 / 拒判也是高
 * （**判不出来**这件事本身是确定的）；歧义最低（还不知道挂哪张单）。
 */
function defaultConfidence(verdict: string | undefined): number {
  switch (verdict) {
    case 'settled':
      return 0.9;
    case 'orphan':
      return 0.9;
    case 'reject':
      return 0.9;
    case 'ambiguous':
      return 0.6;
    default:
      return 0;
  }
}

/**
 * 处置状态推导。
 *
 * 优先级：**已派单 > 已复核 > 按判定分流 > 待复核**。
 * 派单与复核都是**人在流程里动过**的痕迹，优先级高于机器判定。
 *
 * @param input 判定与人工痕迹
 */
export function resolveImpactStatus(input: {
  verdict: string | undefined;
  has_ticket: boolean;
  has_review: boolean;
}): ImpactStatus {
  if (input.has_ticket) return IMPACT_STATUS.DISPATCHED;
  if (input.has_review) return IMPACT_STATUS.REVIEWED;
  if (input.verdict === undefined || input.verdict === '') return IMPACT_STATUS.PENDING_REVIEW;
  if (input.verdict === 'settled') return IMPACT_STATUS.NO_ACTION;
  if (MANUAL_VERDICTS.has(input.verdict)) return IMPACT_STATUS.MANUAL_PENDING;
  return IMPACT_STATUS.MANUAL_PENDING;
}

/**
 * 收集影响面清单的行与明细（导出与对账共用的唯一取数路径）。
 *
 * **单行组装失败只记一条告警**（warn-and-continue），其余行照导。
 *
 * @param ledger 台账
 * @param filter 过滤条件
 */
export function collectImpact(ledger: Ledger, filter: ExportFilter): CollectedImpact {
  const warnings: string[] = [];
  const maskAudit = emptyMaskAudit();
  const rows: ImpactExportRow[] = [];
  const details: ExportJsonRowDetail[] = [];

  const events = ledger.listEvents();
  const evidenceRows = ledger.listEvidenceRows();
  const attributionRows = ledger.listAttributionRows();
  const verdictRows = new Map(ledger.listVerdicts().map((row) => [row.event_fp, row]));
  const tickets = ledger.listEventTicketMap();
  const reviews = new Map<string, ManualReviewRow>();
  for (const review of ledger.listManualReviews()) {
    const previous = reviews.get(review.event_fp);
    if (!previous || previous.reviewed_at <= review.reviewed_at) {
      reviews.set(review.event_fp, review);
    }
  }

  // 落库前已经掩掉的（任务 34）：台账里按事件记着，导出时汇总成「这份清单里
  // 一共掩掉多少患者明细」。**只取挂具体事件的那部分** —— 导出物自身那行
  // （event_fp 为空）是整份清单的合计，拿它再汇一次就成了自喂。
  const ledgerMaskByEvent = new Map<string, MaskHit[]>();
  for (const row of ledger.listMaskAudits()) {
    if (row.event_fp === '') continue;
    const list = ledgerMaskByEvent.get(row.event_fp) ?? [];
    list.push({ category: row.category, label: row.label, count: row.count });
    ledgerMaskByEvent.set(row.event_fp, list);
  }
  const ledgerMaskAudit = emptyMaskAudit();

  const evidenceByEvent = new Map<string, ExportJsonRowDetail['evidence']>();
  for (const row of evidenceRows) {
    const list = evidenceByEvent.get(row.event_fp) ?? [];
    const masked = maskText(row.snippet);
    mergeMaskAudit(maskAudit, masked.hits);
    list.push({
      source: row.source,
      locator: row.locator,
      encoding: row.encoding,
      snippet: masked.text,
    });
    evidenceByEvent.set(row.event_fp, list);
  }

  const keysByEvent = new Map<string, string[]>();
  for (const row of attributionRows) {
    const list = keysByEvent.get(row.event_fp) ?? [];
    list.push(row.business_key);
    keysByEvent.set(row.event_fp, list);
  }

  // 同因簇 → 成员事件：簇级结论单也要能被清单带出去（簇指纹进「依据」列）。
  const clusterByEvent = new Map<string, string>();
  for (const cluster of ledger.listFailureClusters()) {
    const sheet = safeJsonObject(cluster.sheet);
    const items = Array.isArray(sheet.affected_items) ? sheet.affected_items : [];
    for (const item of items) {
      const fp = (item as { event_fp?: unknown }).event_fp;
      if (typeof fp === 'string') clusterByEvent.set(fp, cluster.cluster_fp);
    }
  }

  const statusFilter = normalizeStatus(filter.status);

  for (const event of events) {
    try {
      if (filter.event_fp !== undefined && event.event_fp !== filter.event_fp) continue;
      if (filter.interface_code !== undefined && event.interface_code !== filter.interface_code) continue;

      const verdict = verdictRows.get(event.event_fp);
      const review = reviews.get(event.event_fp);
      const ticketId = tickets[event.event_fp];

      // 业务单号：已归属的取归属边；歧义事件还没有归属边，取候选集合
      // （值班工程师要看到候选才能判）。
      const attributed = keysByEvent.get(event.event_fp) ?? [];
      const candidates = safeJsonArray(event.business_keys);
      const businessKey = attributed.length > 0 ? attributed.join(' | ') : candidates.join(' | ');

      const effectiveVerdict = verdict?.verdict ?? (event.orphan_reason ? 'orphan' : undefined);
      const status = resolveImpactStatus({
        verdict: effectiveVerdict,
        has_ticket: ticketId !== undefined,
        has_review: review !== undefined,
      });
      if (statusFilter !== undefined && status !== statusFilter) continue;

      const clusterFp = clusterByEvent.get(event.event_fp);
      const basis = buildBasis(verdict, review, clusterFp);
      const maskedKey = maskText(businessKey);
      // 复核意见与建议动作是**自由文本**：CSV 的「依据」列已经掩过，
      // 但 JSON 明细里还会再出现一次 —— 两处都要掩，否则等于没掩。
      const maskedComment = review ? maskText(review.review_comment) : undefined;
      const maskedAction = maskText(verdict?.suggested_action ?? '');
      mergeMaskAudit(maskAudit, [
        ...basis.hits,
        ...maskedKey.hits,
        ...(maskedComment?.hits ?? []),
        ...maskedAction.hits,
      ]);
      // 落库前那部分也并进「这份清单一共掩掉多少」的合计口径。
      mergeMaskAudit(ledgerMaskAudit, ledgerMaskByEvent.get(event.event_fp) ?? []);

      // 证据定位 = 原始日志行（台账证据表）+ 跨源对齐到的视图行（影响面结论的证据清单）。
      const locators = [
        ...(evidenceByEvent.get(event.event_fp) ?? []).map((item) => item.locator),
        ...safeJsonArray(verdict?.evidence ?? ''),
      ];

      rows.push({
        event_fp: event.event_fp,
        interface_code: event.interface_code,
        business_key: maskedKey.text,
        verdict: effectiveVerdict ?? 'pending_review',
        confidence: verdict?.confidence ?? defaultConfidence(effectiveVerdict),
        basis: basis.basis,
        evidence_locators: [...new Set(locators)].join('；'),
        status,
      });

      details.push({
        occurred_at: event.occurred_at,
        error_code: event.error_code,
        delivery_state: verdict?.delivery_state ?? null,
        failed_step: verdict?.failed_step ?? '',
        suggested_action: maskedAction.text,
        owner_role: verdict?.owner_role ?? null,
        machine_verdict: verdict?.machine_verdict ?? null,
        verdict_source: verdict?.verdict_source ?? 'machine',
        ticket_id: ticketId ?? null,
        cluster_fp: clusterFp ?? null,
        evidence: evidenceByEvent.get(event.event_fp) ?? [],
        review: review
          ? {
              reviewed_by: review.reviewed_by,
              reviewed_at: review.reviewed_at,
              review_comment: maskedComment?.text ?? review.review_comment,
              machine_verdict: review.machine_verdict,
              reviewed_verdict: review.reviewed_verdict,
            }
          : null,
      });
    } catch (error) {
      warnings.push(
        `事件 ${event.event_fp} 导出失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    rows,
    details,
    mask_audit: maskAudit,
    ledger_mask_audit: ledgerMaskAudit,
    warnings,
    ledger_events: events.length,
  };
}

/**
 * 从台账取出影响面清单的行。
 *
 * 行数 = 台账事件数（未过滤时），可对账。
 *
 * @param ledger 台账
 * @param filter 过滤条件
 */
export function buildImpactRows(ledger: Ledger, filter: ExportFilter = {}): ImpactExportRow[] {
  return collectImpact(ledger, filter).rows;
}

/**
 * CSV 字段转义（RFC 4180）：含逗号 / 引号 / 换行的字段加引号，引号翻倍。
 */
export function csvEscape(value: string): string {
  if (!/[",\n\r]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * 渲染 CSV。
 *
 * @param rows 导出行
 * @param bom 是否带 UTF-8 BOM
 */
export function toCsv(rows: readonly ImpactExportRow[], bom = false): string {
  const lines: string[] = [EXPORT_HEADERS.join(',')];
  for (const row of rows) {
    lines.push(
      [
        row.event_fp,
        row.interface_code,
        row.business_key,
        row.verdict,
        String(row.confidence),
        row.basis,
        row.evidence_locators,
        row.status,
      ]
        .map((value) => csvEscape(String(value)))
        .join(','),
    );
  }
  const text = `${lines.join('\n')}\n`;
  return bom ? `﻿${text}` : text;
}

/** JSON 导出的产物结构。 */
export interface ExportJsonPayload {
  generated_at: string;
  tool: string;
  /** 固定八列（key + 中文表头）。 */
  columns: readonly { key: ExportColumnKey; header: string }[];
  filter: ExportFilter;
  counts: {
    rows: number;
    ledger_events: number;
    reconciled: boolean;
    warnings: number;
    by_status: Record<string, number>;
    by_verdict: Record<string, number>;
  };
  /** 与 CSV 同序同值的行（八列固定字段 + detail 明细）。 */
  rows: (ImpactExportRow & {
    detail: {
      occurred_at: string;
      error_code: string | null;
      delivery_state: string | null;
      failed_step: string;
      suggested_action: string;
      owner_role: string | null;
      verdict_label: string;
      machine_verdict: string | null;
      verdict_source: string;
      ticket_id: string | null;
      /** 所属同因簇的簇指纹。 */
      cluster_fp: string | null;
      evidence: { source: string; locator: string; encoding: string; snippet: string }[];
      review: {
        reviewed_by: string;
        reviewed_at: string;
        review_comment: string;
        machine_verdict: string;
        reviewed_verdict: string;
      } | null;
    };
  })[];
}

/**
 * 渲染 JSON。
 *
 * JSON 比 CSV 多一层 `detail`：原始日志片段（**已掩码**）、失败步、
 * 建议动作、责任岗位、工单号、复核留痕。CSV 保持八列固定不变。
 *
 * @param rows 导出行
 * @param detail 逐行明细
 * @param meta 元信息
 */
export function toJson(
  rows: readonly ImpactExportRow[],
  detail: readonly ExportJsonRowDetail[],
  meta: {
    generated_at: string;
    filter: ExportFilter;
    ledger_events: number;
    reconciled: boolean;
    warnings: readonly string[];
  },
): string {
  const byStatus: Record<string, number> = {};
  const byVerdict: Record<string, number> = {};
  for (const row of rows) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    byVerdict[row.verdict] = (byVerdict[row.verdict] ?? 0) + 1;
  }

  const payload: ExportJsonPayload = {
    generated_at: meta.generated_at,
    tool: '接口故障归因系统 · 影响面清单导出',
    columns: EXPORT_COLUMNS.map((column) => ({ key: column.key, header: column.header })),
    filter: meta.filter,
    counts: {
      rows: rows.length,
      ledger_events: meta.ledger_events,
      reconciled: meta.reconciled,
      warnings: meta.warnings.length,
      by_status: byStatus,
      by_verdict: byVerdict,
    },
    rows: rows.map((row, index) => {
      const item = detail[index];
      return {
        ...row,
        detail: {
          occurred_at: item?.occurred_at ?? '',
          error_code: item?.error_code ?? null,
          delivery_state: item?.delivery_state ?? null,
          failed_step: item?.failed_step ?? '',
          suggested_action: item?.suggested_action ?? '',
          owner_role: item?.owner_role ?? null,
          verdict_label: VERDICT_LABELS[row.verdict] ?? row.verdict,
          machine_verdict: item?.machine_verdict ?? null,
          verdict_source: item?.verdict_source ?? 'machine',
          ticket_id: item?.ticket_id ?? null,
          cluster_fp: item?.cluster_fp ?? null,
          evidence: item?.evidence ?? [],
          review: item?.review ?? null,
        },
      };
    }),
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * 文件名：过滤条件写进文件名。
 *
 * `impact-list_iface-IF_SETTLE_UPLOAD_status-manual_pending_2026-12-10T09-00-00Z.csv`
 * —— 清单发出去以后，看文件名就知道它是哪个范围导的，不必再问一句。
 *
 * @param filter 过滤条件
 * @param now 时间戳（ISO8601）
 */
export function buildFileStem(filter: ExportFilter = {}, now: string): string {
  const parts: string[] = ['impact-list'];
  if (filter.event_fp !== undefined && filter.event_fp !== '') parts.push(`event-${filter.event_fp}`);
  if (filter.interface_code !== undefined && filter.interface_code !== '') {
    parts.push(`iface-${filter.interface_code}`);
  }
  const status = normalizeStatus(filter.status);
  if (status !== undefined) parts.push(`status-${status}`);
  parts.push(now.replace(/[:.]/g, '-'));
  return parts.join('_');
}

/**
 * 导出影响面清单。
 *
 * @param ledger 台账
 * @param options 导出选项
 */
export function exportImpactList(ledger: Ledger, options: ExportOptions): ExportResult {
  const now = options.now ?? new Date().toISOString();
  const filter = options.filter ?? {};
  const formats = options.formats ?? ['csv', 'json'];
  const collected = collectImpact(ledger, filter);

  const reconciliation: ExportReconciliation = {
    ledger_events: collected.ledger_events,
    exported_rows: collected.rows.length,
    matched: collected.rows.length === collected.ledger_events,
  };

  mkdirSync(options.out_dir, { recursive: true });
  const stem = buildFileStem(filter, now);

  // 导出物的掩码也要**留痕**（任务 34）：不然事后没人说得清
  // 「发出去的那份清单里到底掩掉了什么」。事件指纹留空 —— 这一行是整份清单的合计。
  //
  // 这里只记**导出层补掩**的部分：落库前已经掩过的（台账里逐条记着）
  // 已经在 `mask_audits` 里，再抄一遍就成了重复计数。
  if (Object.keys(collected.mask_audit.counts).length > 0) {
    ledger.writeMaskAuditHits('', 'export.impact_list', maskAuditHits(collected.mask_audit), now);
  }

  // 合计口径：落库前已掩的 + 本次导出补掩的。
  const totalMaskAudit = emptyMaskAudit();
  mergeMaskAudit(totalMaskAudit, maskAuditHits(collected.ledger_mask_audit));
  mergeMaskAudit(totalMaskAudit, maskAuditHits(collected.mask_audit));

  const result: ExportResult = {
    rows: collected.rows.length,
    file_stem: stem,
    mask_audit: totalMaskAudit,
    export_mask_audit: collected.mask_audit,
    warnings: collected.warnings,
    reconciliation,
  };

  if (formats.includes('csv')) {
    const path = join(options.out_dir, `${stem}.csv`);
    writeFileSync(path, toCsv(collected.rows, options.bom ?? false), 'utf8');
    result.csv_path = path;
  }
  if (formats.includes('json')) {
    const path = join(options.out_dir, `${stem}.json`);
    writeFileSync(
      path,
      toJson(collected.rows, collected.details, {
        generated_at: now,
        filter,
        ledger_events: collected.ledger_events,
        reconciled: reconciliation.matched,
        warnings: collected.warnings,
      }),
      'utf8',
    );
    result.json_path = path;
  }

  return result;
}

/**
 * 对账：导出行数与台账事件数是否对得上。
 *
 * @param ledger 台账
 * @param rows 导出行
 */
export function reconcileExport(
  ledger: Ledger,
  rows: readonly ImpactExportRow[],
): ExportReconciliation {
  const ledgerEvents = ledger.countEvents();
  return {
    ledger_events: ledgerEvents,
    exported_rows: rows.length,
    matched: rows.length === ledgerEvents,
  };
}

/**
 * 掩码审计的一行中文摘要（给终端用）。
 *
 * @param audit 审计
 */
export function describeExportMask(audit: MaskAudit): string {
  return describeMaskAudit(audit);
}
