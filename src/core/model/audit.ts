/**
 * 模型调用的可审计元数据（归因判定内核 M2 · 任务 17）。
 *
 * ── 记什么、不记什么 ──────────────────────────────────────────────────
 *
 * **记**（事后能回答「这条结论是谁、哪一版提示、什么时候、用哪个模型出的」）：
 *
 * | 字段 | 为什么记 |
 * |---|---|
 * | `model` | 换了模型，结论口径可能就变了 |
 * | `base_url_host` | 换了端点（院内网关 vs 院外服务），可信度不同。**只记主机名**，不记完整 URL 与路径里的任何凭据 |
 * | `item_count` | 这次调用出了几条结论 |
 * | `duration_ms` | 慢是常态，超时是故障，两者要能分开看 |
 * | `usage` | token 用量进成本与容量账 |
 * | `degraded` / `degrade_reason` | 哪些结论是降级产物（降级结论一律「待人工判读」，不能当机器判定用） |
 * | `prompt_version` | 模板换版后，事后能解释结论差异 |
 * | `retry_count` | 校验失败重试过几次 |
 * | `rejected_count` | 有几条模型结论被拒答（部分成功时非 0）—— 事后能看出「这轮不是全量成功」 |
 * | `http_status` | 出站调用的原始状态码 |
 *
 * **不记**（记了就等于把患者信息抄进审计流水）：
 *
 * - 提示正文、模型正文、证据行正文 —— **一律不落**；
 * - 业务单号 —— 它是业务标识，不是审计要素，审计要的是「调了谁、调了几条、多久、多少 token」；
 * - 任何凭据（`api_key` 本身、请求头）—— 端点只留主机名。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent/src/model/mod.rs` L8
 * `pub mod metering;` + `pub mod metering_http;`
 * —— 源产品把**用量计量**做成一等模块（metering），并提供 HTTP 侧的计量上报。
 * 融合后：调用元数据同样是一等公民，每次调用都产出一条可落库、可追溯的记录。
 */

import type { DegradeReason } from '../rules/degrade.ts';

/** token 用量。 */
export interface ModelUsage {
  /** 输入 token 数。 */
  prompt_tokens: number;
  /** 输出 token 数。 */
  completion_tokens: number;
  /** 合计 token 数。 */
  total_tokens: number;
}

/** 全零用量（服务端没回 usage 时用）。 */
export const EMPTY_USAGE: ModelUsage = {
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
};

/**
 * 一次模型调用的审计记录。
 *
 * **这个对象里没有任何提示正文、模型正文或证据正文** —— 这是它的定义性约束，
 * 不是「暂时没放」。
 */
export interface ModelCallAudit {
  /** 模型名。 */
  model: string;
  /** 端点主机名（只到 host，不含路径与凭据）。 */
  base_url_host: string;
  /** 端点路径（`/v1/chat/completions` 这类，不含查询串）。 */
  base_url_path: string;
  /** 本次产出（或尝试产出）的结论条数。 */
  item_count: number;
  /** 耗时（毫秒）。 */
  duration_ms: number;
  /** token 用量。 */
  usage: ModelUsage;
  /** 是否降级（模型不可达 / 输出不合法）。 */
  degraded: boolean;
  /** 降级原因（未降级时为空）。 */
  degrade_reason?: DegradeReason | undefined;
  /** 是否应当**停止自动路径**（凭据无效 / 端点拒绝请求 ⇒ 继续跑只会刷错误）。 */
  fatal: boolean;
  /** 提示模板版本。 */
  prompt_version: string;
  /** 因 schema 校验失败而重试的次数（0 = 一次过）。 */
  retry_count: number;
  /**
   * 被拒答的条目数（**任务 23**：模型输出部分条目不合法时，
   * 合法条目照常采纳、不合法条目逐条拒答）。
   *
   * 这个数不为 0 就说明「这次调用是部分成功」—— 事后能看出
   * 「模型这轮有几条结论没用上」，不至于把部分成功当成全量成功。
   */
  rejected_count: number;
  /** HTTP 状态码（未拿到响应时为空）。 */
  http_status?: number | undefined;
  /** 调用时刻（ISO8601）。 */
  called_at: string;
}

/** 构造审计记录所需的字段。 */
export interface AuditInit {
  /** 模型名。 */
  model: string;
  /** 端点主机名。 */
  base_url_host: string;
  /** 端点路径。 */
  base_url_path: string;
  /** 结论条数。 */
  item_count: number;
  /** 耗时（毫秒）。 */
  duration_ms: number;
  /** token 用量。 */
  usage?: ModelUsage | undefined;
  /** 是否降级。 */
  degraded: boolean;
  /** 降级原因。 */
  degrade_reason?: DegradeReason | undefined;
  /** 是否停止自动路径。 */
  fatal?: boolean | undefined;
  /** 提示模板版本。 */
  prompt_version: string;
  /** 重试次数。 */
  retry_count?: number | undefined;
  /** 被拒答的条目数（部分成功时非 0）。 */
  rejected_count?: number | undefined;
  /** HTTP 状态码。 */
  http_status?: number | undefined;
  /** 调用时刻（ISO8601）。 */
  called_at: string;
}

/**
 * 构造审计记录。
 *
 * @param init 字段
 */
export function createAudit(init: AuditInit): ModelCallAudit {
  return {
    model: init.model,
    base_url_host: init.base_url_host,
    base_url_path: init.base_url_path,
    item_count: init.item_count,
    duration_ms: init.duration_ms,
    usage: init.usage ?? EMPTY_USAGE,
    degraded: init.degraded,
    degrade_reason: init.degrade_reason,
    fatal: init.fatal ?? false,
    prompt_version: init.prompt_version,
    retry_count: init.retry_count ?? 0,
    rejected_count: init.rejected_count ?? 0,
    http_status: init.http_status,
    called_at: init.called_at,
  };
}

/** 审计记录的平铺行（供台账落库用）。 */
export interface ModelAuditRow {
  /** 模型名。 */
  model: string;
  /** 端点主机名。 */
  base_url_host: string;
  /** 端点路径。 */
  base_url_path: string;
  /** 结论条数。 */
  item_count: number;
  /** 耗时（毫秒）。 */
  duration_ms: number;
  /** 输入 token 数。 */
  prompt_tokens: number;
  /** 输出 token 数。 */
  completion_tokens: number;
  /** 合计 token 数。 */
  total_tokens: number;
  /** 是否降级（0/1，落库便于统计）。 */
  degraded: number;
  /** 降级原因。 */
  degrade_reason: string | null;
  /** 是否停止自动路径（0/1）。 */
  fatal: number;
  /** 提示模板版本。 */
  prompt_version: string;
  /** 重试次数。 */
  retry_count: number;
  /** 被拒答的条目数（部分成功时非 0）。 */
  rejected_count: number;
  /** HTTP 状态码。 */
  http_status: number | null;
  /** 调用时刻。 */
  called_at: string;
}

/**
 * 审计记录 → 平铺行（供台账 `model_calls` 表落库）。
 *
 * @param audit 审计记录
 */
export function toAuditRow(audit: ModelCallAudit): ModelAuditRow {
  return {
    model: audit.model,
    base_url_host: audit.base_url_host,
    base_url_path: audit.base_url_path,
    item_count: audit.item_count,
    duration_ms: audit.duration_ms,
    prompt_tokens: audit.usage.prompt_tokens,
    completion_tokens: audit.usage.completion_tokens,
    total_tokens: audit.usage.total_tokens,
    degraded: audit.degraded ? 1 : 0,
    degrade_reason: audit.degrade_reason ?? null,
    fatal: audit.fatal ? 1 : 0,
    prompt_version: audit.prompt_version,
    retry_count: audit.retry_count,
    rejected_count: audit.rejected_count,
    http_status: audit.http_status ?? null,
    called_at: audit.called_at,
  };
}

/**
 * 审计记录 → 结构化日志行（一行 JSON）。
 *
 * 任务 42 的运行日志会复用这个格式：**一行一件事**，便于 grep 与聚合。
 *
 * @param audit 审计记录
 */
export function formatAuditLine(audit: ModelCallAudit): string {
  return JSON.stringify({
    event: 'model.call',
    called_at: audit.called_at,
    model: audit.model,
    base_url_host: audit.base_url_host,
    item_count: audit.item_count,
    duration_ms: audit.duration_ms,
    total_tokens: audit.usage.total_tokens,
    degraded: audit.degraded,
    degrade_reason: audit.degrade_reason ?? null,
    fatal: audit.fatal,
    prompt_version: audit.prompt_version,
    retry_count: audit.retry_count,
    rejected_count: audit.rejected_count,
    http_status: audit.http_status ?? null,
  });
}

/**
 * 审计体检：确认审计记录里**没有**不该出现的内容。
 *
 * 用途：测试里对每条审计记录跑一遍，把「模型正文 / 证据正文 / 业务单号 /
 * 凭据」一网打尽。生产路径上也可以在写审计前调它 —— 宁可拒写，不可漏写。
 *
 * @param audit 审计记录
 * @param forbidden 不该出现的字符串片段（提示正文、证据正文、业务单号、密钥……）
 * @throws 命中禁止片段时抛错（错误信息只报片段长度，不回显片段本身）
 */
export function assertNoSensitiveContent(
  audit: ModelCallAudit,
  forbidden: readonly string[],
): void {
  const serialized = JSON.stringify(audit);
  for (const fragment of forbidden) {
    const needle = (fragment ?? '').trim();
    if (needle === '') continue;
    if (serialized.includes(needle)) {
      throw new Error(
        `审计记录里出现了不该出现的内容（片段长度 ${needle.length}）：模型正文 / 证据正文 / 凭据一律不得进审计`,
      );
    }
  }
}
