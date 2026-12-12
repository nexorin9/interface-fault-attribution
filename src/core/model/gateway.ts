/**
 * ModelGateway（归因判定内核 M2 · 任务 17）。
 *
 * ── 唯一出口 ────────────────────────────────────────────────────────────
 *
 * **整个产品只有一个模型出口，就是这个文件。**
 * 业务层（判定内核、影响面清单、结论单）**不得**直接发 HTTP、不得引厂商 SDK。
 * 理由不是洁癖：
 *
 * - 院内模型端点会换（自建推理服务 / 院内网关 / 院外服务），换端点不该改业务代码；
 * - 审计、限流、超时、降级这些横切关注点，散在各处就各写一遍、各错一遍；
 * - 模型输出**永不直接派单、补发或关单** —— 这条纪律要有一个**物理上的单点**
 *    来保证，业务层拿着 fetch 就等于把这条纪律绕过去了。
 *
 * ── 协议：只选一种（OpenAI-compatible）──────────────────────────────────
 *
 * `POST {CF_MODEL_BASE_URL}/chat/completions`
 * `Authorization: Bearer ${CF_MODEL_API_KEY}`
 * `Content-Type: application/json`
 *
 * 请求体：
 *
 * ```json
 * {
 *   "model": "inhouse-attribution",
 *   "messages": [{ "role": "system", "content": "…" }, { "role": "user", "content": "…" }],
 *   "temperature": 0,
 *   "max_tokens": 2048,
 *   "response_format": { "type": "json_object" }
 * }
 * ```
 *
 * 响应体按 OpenAI-compatible 取 `choices[0].message.content` 与 `usage`。
 *
 * `response_format` 在不同 OpenAI-compatible 服务端上支持度参差：
 * 端点若因该字段回 400 且正文里提到它，本模块**自动去掉该字段重发一次**
 * （这是协议兼容性，不是降级）。
 *
 * ── 错误语义（`spec.md` §7）────────────────────────────────────────────
 *
 * | 情形 | 结局 | 是否停止自动路径 |
 * |---|---|---|
 * | 超时 | 降级 `MODEL_TIMEOUT` | 否 |
 * | 连接失败 / DNS 失败 | 降级 `MODEL_UNREACHABLE` | 否 |
 * | 5xx / 429 | 降级 `MODEL_SERVER_ERROR` | 否 |
 * | **401 / 403** | 降级 `MODEL_AUTH_INVALID`，**明确报「模型凭据无效」** | **是** |
 * | 其它 4xx | 降级 `MODEL_REQUEST_REJECTED`（端点地址或模型名配错） | **是** |
 * | 正文不是合法 JSON / 结构不合法 | 重试 **1** 次 ⇒ 仍不合法 ⇒ 降级 `MODEL_SCHEMA_INVALID` | 否 |
 * | **部分**条目不合法（任务 23） | 重试 **1** 次 ⇒ 仍不合法 ⇒ **部分成功**：合法条目照常采纳，不合法条目**逐条拒答**（`outcome.rejections`） | 否 |
 *
 * **降级 ≠ 停摆**：降级后走规则对账（`src/core/rules/degrade.ts`），
 * 业务状态**不推进**、本轮**不写回工单**，只进「待人工判读」。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 1. `github_ref/macro/crates/agent/src/model/mod.rs` L1-3
 *    （「Models are strings … Model routing takes a string and returns the
 *    appropriate client」）—— 模型名当字符串、按字符串路由到客户端。
 *    融合后：模型名走 `CF_MODEL_NAME`，端点 / 密钥 / 超时走环境变量，
 *    业务层只见一个 `ModelGateway`。
 *
 * 2. `github_ref/macro/crates/agent/src/lib.rs` L13-14
 *    （「Structured output via prompted JSON generation」）—— 结构化输出是提示式的，
 *    拿不到合规结构时调用方自己降级。
 *    融合后：schema 校验失败重试一次，仍失败 ⇒ 降级为规则对账。
 *
 * 3. `github_ref/macro/services/lexical-service/src/server.ts` L30-40
 *    （`requiredVars` 逐项检查 + `process.exit(1)`）—— 凭据位缺失就明确失败，
 *    不带病启动。
 *    融合后：`resolveModelConfig()` 缺任一变量 ⇒ 抛 `ModelConfigError`
 *    并**指名变量名**，由启动层决定退出（任务 40）。
 */

import {
  DEGRADE_REASONS,
  type DegradeReason,
} from '../rules/degrade.ts';
import { createAudit, EMPTY_USAGE, type ModelCallAudit, type ModelUsage } from './audit.ts';
import {
  buildErrorClassifyPrompt,
  CLASSIFY_PROMPT_VERSION,
  formatClassificationIssues,
  parseErrorClassification,
  type ClassificationParseResult,
  type ErrorClassification,
  type ErrorClassifyInput,
} from './prompts/error-classify.ts';
import {
  buildVerdictPrompt,
  PROMPT_VERSION,
  type VerdictPromptInput,
} from './prompts.ts';
import {
  buildSchemaFeedback,
  formatSchemaIssues,
  parseVerdictContent,
  type SchemaEnforcementResult,
  type SchemaRejection,
  type VerdictDraft,
} from './schema.ts';

// ── 配置 ────────────────────────────────────────────────────────────────

/** 模型网关的环境变量名。凭据位一律从这里读，不从命令行参数读。 */
export const MODEL_ENV_VARS = {
  /** 端点根地址（OpenAI-compatible，形如 `https://model-gateway.hospital.example/v1`）。 */
  BASE_URL: 'CF_MODEL_BASE_URL',
  /** 密钥。 */
  API_KEY: 'CF_MODEL_API_KEY',
  /** 模型名。 */
  NAME: 'CF_MODEL_NAME',
  /** 超时（毫秒）。 */
  TIMEOUT_MS: 'CF_MODEL_TIMEOUT_MS',
} as const;

/** 默认超时（毫秒）。 */
export const DEFAULT_MODEL_TIMEOUT_MS = 30_000;

/** 默认最大输出 token。 */
export const DEFAULT_MAX_TOKENS = 2048;

/** 模型网关配置。 */
export interface ModelGatewayConfig {
  /** 端点根地址（不带尾斜杠）。 */
  base_url: string;
  /** 密钥。 */
  api_key: string;
  /** 模型名。 */
  model: string;
  /** 超时（毫秒）。 */
  timeout_ms: number;
  /** 最大输出 token。 */
  max_tokens: number;
}

/** 配置缺失错误（指名变量名）。 */
export class ModelConfigError extends Error {
  /** 缺失的环境变量名。 */
  readonly missing: string[];

  constructor(missing: readonly string[]) {
    super(`模型网关配置缺失：${missing.join(' / ')}`);
    this.name = 'ModelConfigError';
    this.missing = [...missing];
  }
}

/**
 * 解析超时值：非法值回退默认（配置层的告警在任务 40 统一处理）。
 *
 * @param raw 原始值
 */
function parseTimeout(raw: string | undefined): number {
  const text = (raw ?? '').trim();
  if (text === '') return DEFAULT_MODEL_TIMEOUT_MS;
  const parsed = Number.parseInt(text, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_MODEL_TIMEOUT_MS;
  return parsed;
}

/**
 * 从环境变量解析模型网关配置。
 *
 * 缺任一**必填**变量 ⇒ 抛 `ModelConfigError`，错误信息里**指名变量名**
 * （源产品同构：`lexical-service/src/server.ts` 的 `requiredVars` + `process.exit(1)`）。
 *
 * @param env 环境变量（默认 `process.env`）
 */
export function resolveModelConfig(env: NodeJS.ProcessEnv = process.env): ModelGatewayConfig {
  const missing: string[] = [];
  const base_url = (env[MODEL_ENV_VARS.BASE_URL] ?? '').trim();
  const api_key = (env[MODEL_ENV_VARS.API_KEY] ?? '').trim();
  const model = (env[MODEL_ENV_VARS.NAME] ?? '').trim();

  if (base_url === '') missing.push(MODEL_ENV_VARS.BASE_URL);
  if (api_key === '') missing.push(MODEL_ENV_VARS.API_KEY);
  if (model === '') missing.push(MODEL_ENV_VARS.NAME);
  if (missing.length > 0) throw new ModelConfigError(missing);

  return {
    base_url: base_url.replace(/\/+$/, ''),
    api_key,
    model,
    timeout_ms: parseTimeout(env[MODEL_ENV_VARS.TIMEOUT_MS]),
    max_tokens: DEFAULT_MAX_TOKENS,
  };
}

// ── 传输层 ──────────────────────────────────────────────────────────────

/** fetch 的最小签名（便于在测试里注入协议替身）。 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** 传输成功。 */
export interface TransportOk {
  /** 成功标记。 */
  ok: true;
  /** 模型正文。 */
  content: string;
  /** token 用量。 */
  usage: ModelUsage;
  /** HTTP 状态码。 */
  http_status: number;
  /** 协议层面的提示（响应体不是 JSON 等）。 */
  note?: string | undefined;
}

/** 传输失败（已归类到降级原因）。 */
export interface TransportError {
  /** 失败标记。 */
  ok: false;
  /** 降级原因。 */
  reason: DegradeReason;
  /** 中文说明。 */
  detail: string;
  /** 是否停止自动路径。 */
  fatal: boolean;
  /** HTTP 状态码（没拿到响应时为空）。 */
  http_status?: number | undefined;
  /** 原始响应体（用于判断是否该去掉 `response_format` 重发）。 */
  body?: string | undefined;
}

/** 传输结果。 */
export type TransportResult = TransportOk | TransportError;

/** 一次 HTTP 往返的原始结果（还没解析成模型正文）。 */
export type PostResult =
  | { ok: true; status: number; body: string }
  | {
      ok: false;
      reason: DegradeReason;
      detail: string;
      fatal: boolean;
      http_status?: number | undefined;
      body?: string | undefined;
    };

/** 一次调用的结局。 */
export interface ModelCallOutcome {
  /** 结局：`ok` = 拿到合规结论；`degraded` = 已降级，**不得当作机器判定使用**。 */
  status: 'ok' | 'degraded';
  /** 结论草案（`ok` 时非空）。 */
  verdicts: VerdictDraft[];
  /**
   * 逐条拒答（**任务 23**：模型输出结构不合法 / 候选单号缺失时的拒答清单）。
   *
   * **部分成功**：有的条目合法、有的不合法时，合法条目进 `verdicts`，
   * 不合法的进这里 —— **不放行半成品，也不因为一条坏的就丢掉整份**。
   */
  rejections?: SchemaRejection[] | undefined;
  /** 模型正文原文（`ok` 时）。 */
  content: string;
  /** 降级原因（降级时）。 */
  degrade_reason?: DegradeReason | undefined;
  /** 降级细节（降级时）。**不含患者可识别内容。** */
  degrade_detail?: string | undefined;
  /** 是否应当停止自动路径。 */
  fatal: boolean;
  /** 可审计调用元数据。 */
  audit: ModelCallAudit;
}

/** 网关的可注入依赖。 */
export interface ModelGatewayDeps {
  /** fetch 实现（默认全局 `fetch`）。 */
  fetch?: FetchLike | undefined;
  /** 取当前时刻（毫秒）。默认 `Date.now`。 */
  now?: (() => number) | undefined;
  /** 取 ISO8601 时刻。默认 `new Date().toISOString()`。 */
  nowIso?: (() => string) | undefined;
}

/**
 * 一次归类调用的结局（未知错误码零样本归类 · 任务 22）。
 *
 * 与 `ModelCallOutcome` 分开：**归类的输出形状与归因结论不同**
 * （一个类别码 + 置信度 + 相似样本引用，不是「这笔单归给谁」），
 * 但**传输、错误语义、审计、降级纪律完全一致** —— 仍然只有这一个出口。
 */
export interface ClassificationOutcome {
  /** 结局：`ok` = 拿到结构合规的归类草案；`degraded` = 已降级，**不得当作归类结论使用**。 */
  status: 'ok' | 'degraded';
  /** 归类草案（`ok` 时非空）。 */
  classification?: ErrorClassification | undefined;
  /** 结构校验问题（`ok` 时为空）。 */
  issues: string[];
  /** 模型正文原文（`ok` 时）。 */
  content: string;
  /** 降级原因（降级时）。 */
  degrade_reason?: DegradeReason | undefined;
  /** 降级细节（降级时）。**不含患者可识别内容。** */
  degrade_detail?: string | undefined;
  /** 是否应当停止自动路径。 */
  fatal: boolean;
  /** 可审计调用元数据。 */
  audit: ModelCallAudit;
}

/** 错误信息提取。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 唯一的模型出口。
 *
 * 用法：
 *
 * ```ts
 * const gateway = new ModelGateway(resolveModelConfig());
 * const outcome = await gateway.complete({
 *   interface_code: 'IF_SETTLE_UPLOAD',
 *   occurred_at: '2026-12-09T03:14:22.000Z',
 *   candidate_business_keys: ['JS20261209000042'],
 *   evidence: [{ source: '网关失败日志', locator: 'gateway-2026-12-09.log:2', text: '…' }],
 * });
 * if (outcome.status === 'degraded') { ... }   // 走规则对账
 * ```
 */
export class ModelGateway {
  private readonly config: ModelGatewayConfig;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly nowIso: () => string;

  constructor(config: ModelGatewayConfig, deps: ModelGatewayDeps = {}) {
    this.config = config;
    this.fetchImpl = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = deps.now ?? (() => Date.now());
    this.nowIso = deps.nowIso ?? (() => new Date().toISOString());
  }

  /** 端点主机名（审计用，只到 host）。 */
  get host(): string {
    return parseHost(this.config.base_url);
  }

  /** 端点路径（审计用）。 */
  get endpointPath(): string {
    return `${parsePath(this.config.base_url)}/chat/completions`;
  }

  /**
   * 调模型并拿结构化结论。
   *
   * 流程：拼提示 → 请求 → **强约束校验**（任务 23）→（不合法则**回灌校验错误重试 1 次**）→
   * 按校验结果分流。整个过程产出一条审计记录。
   *
   * **重试后的分流（任务 23 的核心）**：
   *
   * | 重试后仍是 | 处置 |
   * |---|---|
   * | 结构性失败（正文不是 JSON / 没有 `verdicts` 数组） | 降级 `MODEL_SCHEMA_INVALID`（整份不可用） |
   * | 全部条目都不合法 | 降级 `MODEL_SCHEMA_INVALID`（**不放行半成品**；逐条原因写进降级说明） |
   * | 部分条目不合法 | **部分成功**：合法条目照常采纳，不合法条目**逐条拒答**（写明缺哪个字段） |
   *
   * @param input 拼提示的输入
   */
  async complete(input: VerdictPromptInput): Promise<ModelCallOutcome> {
    const startedAt = this.now();
    const built = buildVerdictPrompt(input);

    // 本次发出的证据编号集合 —— 强约束的「证据编号必须在集内」靠它回查。
    // 编号由 `buildVerdictPrompt` 统一产生（跨源连续），重试时**不变**。
    const evidenceIds = built.evidence.map((item) => item.id);
    const candidates = input.candidate_business_keys ?? input.business_keys ?? [];

    let attempt = 0;
    let validation: SchemaEnforcementResult | undefined;
    let protocolNote: string | undefined;
    // 末次尝试的用量与状态码：部分成功 / 降级两条路径都要记账（token 成本不丢）。
    let lastUsage = EMPTY_USAGE;
    let lastHttpStatus: number | undefined;

    // 最多两次：第一次 + 重试一次。
    while (attempt < 2) {
      attempt += 1;
      const transport = await this.callOnce(built.system, built.user);

      if (!transport.ok) {
        const audit = createAudit({
          model: this.config.model,
          base_url_host: this.host,
          base_url_path: this.endpointPath,
          item_count: 0,
          duration_ms: this.now() - startedAt,
          degraded: true,
          degrade_reason: transport.reason,
          fatal: transport.fatal,
          prompt_version: built.prompt_version,
          retry_count: attempt - 1,
          http_status: transport.http_status,
          called_at: this.nowIso(),
        });
        return {
          status: 'degraded',
          verdicts: [],
          rejections: [],
          content: '',
          degrade_reason: transport.reason,
          degrade_detail: transport.detail,
          fatal: transport.fatal,
          audit,
        };
      }

      validation = parseVerdictContent(transport.content, {
        evidence_ids: evidenceIds,
        candidate_business_keys: candidates,
      });
      protocolNote = transport.note;
      lastUsage = transport.usage;
      lastHttpStatus = transport.http_status;

      if (validation.ok) {
        const audit = createAudit({
          model: this.config.model,
          base_url_host: this.host,
          base_url_path: this.endpointPath,
          item_count: validation.verdicts.length,
          duration_ms: this.now() - startedAt,
          usage: transport.usage,
          degraded: false,
          fatal: false,
          prompt_version: built.prompt_version,
          retry_count: attempt - 1,
          http_status: transport.http_status,
          called_at: this.nowIso(),
        });
        return {
          status: 'ok',
          verdicts: validation.verdicts,
          rejections: [],
          content: transport.content,
          fatal: false,
          audit,
        };
      }

      // 结构不合法：把校验错误回灌，重试一次（最后一次循环后不再重试）。
      if (attempt === 1) {
        built.user = buildVerdictPrompt({
          ...input,
          validation_feedback: buildSchemaFeedback(validation),
        }).user;
      }
    }

    const issues = validation?.issues ?? [];
    const rejections = validation?.rejections ?? [];
    const detail = [
      protocolNote,
      issues.length > 0 ? `结构化输出不合规：${formatSchemaIssues(issues).join('；')}` : '结构化输出不合规',
      rejections.length > 0
        ? `逐条拒答 ${rejections.length} 条：${rejections.map((item) => item.reason).join('；')}`
        : '',
    ]
      .filter((part): part is string => typeof part === 'string' && part !== '')
      .join('；');

    // ── 重试后的分流（任务 23）────────────────────────────────────────
    //
    // 结构性失败 / 全部条目不合法 ⇒ 整份不可用 ⇒ 降级（**不放行半成品**）。
    // 部分条目不合法 ⇒ **部分成功**：合法条目照常采纳，不合法条目逐条拒答。
    const usable = validation?.verdicts ?? [];
    const partial = !validation?.structural_failure && usable.length > 0;

    const audit = createAudit({
      model: this.config.model,
      base_url_host: this.host,
      base_url_path: this.endpointPath,
      item_count: partial ? usable.length : (validation?.parsed_count ?? 0),
      duration_ms: this.now() - startedAt,
      usage: lastUsage,
      degraded: !partial,
      degrade_reason: partial ? undefined : DEGRADE_REASONS.MODEL_SCHEMA_INVALID,
      fatal: false,
      prompt_version: built.prompt_version,
      retry_count: attempt - 1,
      rejected_count: partial ? rejections.length : (validation?.rejected_count ?? 0),
      http_status: lastHttpStatus,
      called_at: this.nowIso(),
    });

    if (partial) {
      return {
        status: 'ok',
        verdicts: usable,
        rejections,
        content: '',
        fatal: false,
        audit,
      };
    }

    return {
      status: 'degraded',
      verdicts: [],
      rejections,
      content: '',
      degrade_reason: DEGRADE_REASONS.MODEL_SCHEMA_INVALID,
      degrade_detail: detail,
      fatal: false,
      audit,
    };
  }

  /**
   * 调模型给一个**未知错误码**归类（任务 22）。
   *
   * 与 `complete()` 的差别只在**提示版式与输出形状**；传输、错误语义、
   * 重试一次、审计、降级纪律完全一致 —— 整个产品仍然只有这一个模型出口。
   *
   * 流程：拼提示 → 请求 → 结构校验 →（不合法则**回灌校验错误重试 1 次**）→
   * 仍不合法 ⇒ 降级。整个过程产出一条审计记录。
   *
   * 注意：本方法**只做结构校验**。「类别在不在候选集内」「引用的编号是不是真的存在」
   * 由业务层（`src/core/attribution/zero-shot.ts`）判 —— 判不过 ⇒ 转人工，
   * 而不是当成结构错误去重试。
   *
   * @param input 拼提示的输入
   */
  async classify(input: ErrorClassifyInput): Promise<ClassificationOutcome> {
    const startedAt = this.now();
    const built = buildErrorClassifyPrompt(input);

    let attempt = 0;
    let validation: ClassificationParseResult | undefined;
    let protocolNote: string | undefined;

    while (attempt < 2) {
      attempt += 1;
      const transport = await this.callOnce(built.system, built.user);

      if (!transport.ok) {
        const audit = createAudit({
          model: this.config.model,
          base_url_host: this.host,
          base_url_path: this.endpointPath,
          item_count: 0,
          duration_ms: this.now() - startedAt,
          degraded: true,
          degrade_reason: transport.reason,
          fatal: transport.fatal,
          prompt_version: built.prompt_version,
          retry_count: attempt - 1,
          http_status: transport.http_status,
          called_at: this.nowIso(),
        });
        return {
          status: 'degraded',
          classification: undefined,
          issues: [],
          content: '',
          degrade_reason: transport.reason,
          degrade_detail: transport.detail,
          fatal: transport.fatal,
          audit,
        };
      }

      validation = parseErrorClassification(transport.content);
      protocolNote = transport.note;

      if (validation.ok && validation.classification) {
        const audit = createAudit({
          model: this.config.model,
          base_url_host: this.host,
          base_url_path: this.endpointPath,
          item_count: 1,
          duration_ms: this.now() - startedAt,
          usage: transport.usage,
          degraded: false,
          fatal: false,
          prompt_version: built.prompt_version,
          retry_count: attempt - 1,
          http_status: transport.http_status,
          called_at: this.nowIso(),
        });
        return {
          status: 'ok',
          classification: validation.classification,
          issues: [],
          content: transport.content,
          fatal: false,
          audit,
        };
      }

      // 结构不合法：把校验错误回灌，重试一次（最后一次循环后不再重试）。
      if (attempt === 1) {
        built.user = buildErrorClassifyPrompt({
          ...input,
          validation_feedback: formatClassificationIssues(validation?.issues ?? []),
        }).user;
      }
    }

    const issues = validation?.issues ?? [];
    const detail = [
      protocolNote,
      issues.length > 0
        ? `结构化输出不合规：${formatClassificationIssues(issues).join('；')}`
        : '结构化输出不合规',
    ]
      .filter((part): part is string => typeof part === 'string' && part !== '')
      .join('；');

    const audit = createAudit({
      model: this.config.model,
      base_url_host: this.host,
      base_url_path: this.endpointPath,
      item_count: 0,
      duration_ms: this.now() - startedAt,
      degraded: true,
      degrade_reason: DEGRADE_REASONS.MODEL_SCHEMA_INVALID,
      fatal: false,
      prompt_version: built.prompt_version,
      retry_count: attempt - 1,
      called_at: this.nowIso(),
    });

    return {
      status: 'degraded',
      classification: undefined,
      issues: formatClassificationIssues(issues),
      content: '',
      degrade_reason: DEGRADE_REASONS.MODEL_SCHEMA_INVALID,
      degrade_detail: detail,
      fatal: false,
      audit,
    };
  }

  /**
   * 单次传输（含 `response_format` 兼容回退）。
   *
   * @param system 系统提示
   * @param user 用户提示
   */
  private async callOnce(system: string, user: string): Promise<TransportResult> {
    const first = await this.post(system, user, true);

    // 端点因 response_format 回 400 ⇒ 去掉该字段重发一次（协议兼容，不是降级）。
    if (!first.ok && first.http_status === 400 && /response_format/i.test(first.body ?? '')) {
      const second = await this.post(system, user, false);
      return second.ok ? this.parseResponse(second) : second;
    }

    return first.ok ? this.parseResponse(first) : first;
  }

  /**
   * 发一次 HTTP 请求。
   *
   * @param system 系统提示
   * @param user 用户提示
   * @param withResponseFormat 是否带 `response_format`
   */
  private async post(
    system: string,
    user: string,
    withResponseFormat: boolean,
  ): Promise<PostResult> {
    const url = `${this.config.base_url}/chat/completions`;
    const payload: Record<string, unknown> = {
      model: this.config.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0,
      max_tokens: this.config.max_tokens,
    };
    if (withResponseFormat) payload['response_format'] = { type: 'json_object' };

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.config.timeout_ms);

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${this.config.api_key}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const body = await response.text();

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          reason: DEGRADE_REASONS.MODEL_AUTH_INVALID,
          detail: `模型凭据无效（HTTP ${response.status}）：请检查 ${MODEL_ENV_VARS.API_KEY} 与 ${MODEL_ENV_VARS.BASE_URL}，自动路径已停止`,
          fatal: true,
          http_status: response.status,
          body,
        };
      }
      if (response.status === 429 || response.status >= 500) {
        return {
          ok: false,
          reason: DEGRADE_REASONS.MODEL_SERVER_ERROR,
          detail: `模型服务端报错（HTTP ${response.status}）：已退回规则对账`,
          fatal: false,
          http_status: response.status,
          body,
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          reason: DEGRADE_REASONS.MODEL_REQUEST_REJECTED,
          detail: `模型端点拒绝请求（HTTP ${response.status}）：请检查 ${MODEL_ENV_VARS.BASE_URL} 与 ${MODEL_ENV_VARS.NAME}，自动路径已停止`,
          fatal: true,
          http_status: response.status,
          body,
        };
      }

      return { ok: true, status: response.status, body };
    } catch (error) {
      if (timedOut) {
        return {
          ok: false,
          reason: DEGRADE_REASONS.MODEL_TIMEOUT,
          detail: `模型调用超时（超过 ${this.config.timeout_ms} ms）：已退回规则对账`,
          fatal: false,
        };
      }
      return {
        ok: false,
        reason: DEGRADE_REASONS.MODEL_UNREACHABLE,
        detail: `模型端点不可达：${errorMessage(error)}`,
        fatal: false,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 解析 OpenAI-compatible 响应体。
   *
   * @param response 原始响应
   */
  private parseResponse(
    response: { ok: true; status: number; body: string },
  ): TransportResult {
    let payload: unknown;
    try {
      payload = JSON.parse(response.body);
    } catch (error) {
      return {
        ok: true,
        content: '',
        usage: EMPTY_USAGE,
        http_status: response.status,
        note: `模型响应体不是合法 JSON：${errorMessage(error)}`,
      };
    }

    const record = (payload ?? {}) as Record<string, unknown>;
    const choices = Array.isArray(record['choices']) ? record['choices'] : [];
    const first = (choices[0] ?? {}) as Record<string, unknown>;
    const message = (first['message'] ?? {}) as Record<string, unknown>;
    const content = typeof message['content'] === 'string' ? message['content'] : '';

    const usageRaw = (record['usage'] ?? {}) as Record<string, unknown>;
    const promptTokens = numberOr(usageRaw['prompt_tokens'], 0);
    const completionTokens = numberOr(usageRaw['completion_tokens'], 0);
    const totalTokens = numberOr(usageRaw['total_tokens'], promptTokens + completionTokens);
    const usage: ModelUsage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
    };

    if (content === '') {
      return {
        ok: true,
        content: '',
        usage,
        http_status: response.status,
        note: '模型响应里没有 choices[0].message.content：不符合 OpenAI-compatible 结构',
      };
    }

    return { ok: true, content, usage, http_status: response.status };
  }
}

/**
 * 取端点主机名（只到 host，不含凭据与路径）。
 *
 * @param base_url 端点根地址
 */
function parseHost(base_url: string): string {
  try {
    return new URL(base_url).host;
  } catch {
    return '(非法端点地址)';
  }
}

/**
 * 取端点路径（不含查询串）。
 *
 * @param base_url 端点根地址
 */
function parsePath(base_url: string): string {
  try {
    const url = new URL(base_url);
    return url.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/**
 * 取数值（拿不到就用缺省值）。
 *
 * @param raw 原始值
 * @param fallback 缺省值
 */
function numberOr(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

/** 供审计与日志引用的提示模板版本号。 */
export { PROMPT_VERSION };

/** 归类提示模板版本号（未知错误码零样本归类 · 任务 22）。 */
export { CLASSIFY_PROMPT_VERSION };
