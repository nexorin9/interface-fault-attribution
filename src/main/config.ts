/**
 * 配置层：环境变量 → 运行期参数。
 *
 * ── 这一层解决什么 ──────────────────────────────────────────────────────
 *
 * 桌面壳是**常驻**程序：它启动时就在盯投递目录、随时可能要往院内 ITSM 派单、
 * 可能要去 HIS 只读视图捞业务单据、可能要调院内模型网关。
 * 这四件事各自有一个**凭据位**，少任何一个，这个程序就有一半是哑的。
 *
 * 哑着启动比不启动更糟：
 *
 * - 值守的值班工程师看到窗口开着、托盘角标在跳，以为「系统在看着」，
 *   其实它**根本没在监听投递目录**（`CF_GW_LOG_DIR` 缺失）；
 * - 或者它能取数、能归因，但**派单那一步永远送不出去**（`CF_ITSM_TOKEN` 缺失），
 *   故障越积越多，人却一直以为「已经报给厂商了」。
 *
 * 所以这一层的纪律是源产品那一套（`services/lexical-service/src/server.ts`
 * L30-40 的 `requiredVars` + `process.exit(1)`）：
 * **凭据位缺任一 ⇒ 启动即明确报错退出，并指名变量名；不带病启动。**
 *
 * ── 分层 ────────────────────────────────────────────────────────────────
 *
 * | 层 | 成员 | 缺失时 | 值非法时 |
 * |---|---|---|---|
 * | **A · 必填凭据位** | `CF_GW_LOG_DIR` `CF_ITSM_BASE_URL` `CF_ITSM_TOKEN` `CF_HIS_DSN` `CF_MODEL_BASE_URL` `CF_MODEL_API_KEY` `CF_MODEL_NAME` | **退出**（退出码 2），逐个指名变量名 | 退出（地址类不合法 ⇒ 指名变量名） |
 * | **B · 可调参数** | `CF_MODEL_TIMEOUT_MS` `CF_BATCH_SIZE` `CF_TIME_BUCKET_SECONDS` `CF_HIS_VIEW` `CF_LEDGER_PATH` `CF_LOG_FILE` `CF_ERROR_CODES_FILE` | 用默认值，**写进日志**（让人知道现在跑的是哪套参数） | 回退默认值 + **告警**（值非法不等于缺凭据，不该拦停） |
 *
 * B 层的「缺失用默认、非法回退并告警」是源产品 `PORT` 的写法
 * （`parseInt(process.env.PORT || '8096', 10)`）在本院的翻译：
 * 数值参数有安全默认值，缺了就用；写了但写得不对 ⇒ 明确告诉人「你写的那个没生效」。
 *
 * ── 两个档位 ────────────────────────────────────────────────────────────
 *
 * - `strict`（桌面常驻启动用）：A 层 7 个 + `CF_MODEL_TIMEOUT_MS` 共 8 个位，
 *   缺任一即退出。**超时也在这一档** —— 常驻程序要连模型网关，
 *   超时没配说明这台机器的配置不完整，让人当场补齐，别让它带着猜测跑一夜。
 * - `relaxed`（CLI 运维通道用）：A 层仍必填；B 层缺任一都能走默认值。
 *   CLI 的存在意义就是「主路径配坏了也要能进去看一眼」，所以它比桌面壳宽松一档。
 *
 * ── 秘密不进日志 ────────────────────────────────────────────────────────
 *
 * 令牌 / 密钥 / DSN 里的口令**一律不出现在**任何一条日志、告警或摘要里：
 * 摘要只说「已配置（长度 N）」，DSN 只保留用户名、主机与端口。
 */

/** 退出码：配置缺失（与 CLI 运维通道共用一套约定：2 = 配置缺失）。 */
export const CONFIG_MISSING_EXIT_CODE = 2;

/** 环境变量名（唯一定义处；其它模块从这里取名，不再各写各的字符串）。 */
export const CONFIG_ENV_VARS = {
  /** 网关失败日志投递目录。 */
  GATEWAY_LOG_DIR: 'CF_GW_LOG_DIR',
  /** 院内工单系统根地址。 */
  ITSM_BASE_URL: 'CF_ITSM_BASE_URL',
  /** 院内工单系统令牌。 */
  ITSM_TOKEN: 'CF_ITSM_TOKEN',
  /** HIS 只读视图 DSN。 */
  HIS_DSN: 'CF_HIS_DSN',
  /** HIS 只读视图名。 */
  HIS_VIEW: 'CF_HIS_VIEW',
  /** 模型网关根地址（OpenAI-compatible）。 */
  MODEL_BASE_URL: 'CF_MODEL_BASE_URL',
  /** 模型网关密钥。 */
  MODEL_API_KEY: 'CF_MODEL_API_KEY',
  /** 模型名。 */
  MODEL_NAME: 'CF_MODEL_NAME',
  /** 模型调用超时（毫秒）。 */
  MODEL_TIMEOUT_MS: 'CF_MODEL_TIMEOUT_MS',
  /** 归因台账路径。 */
  LEDGER_PATH: 'CF_LEDGER_PATH',
  /** 批量处理条数（一次取数 / 一次归因的上限）。 */
  BATCH_SIZE: 'CF_BATCH_SIZE',
  /** 事件指纹时间窗桶宽（秒）。 */
  TIME_BUCKET_SECONDS: 'CF_TIME_BUCKET_SECONDS',
  /** 结构化运行日志落盘路径（JSON Lines；不配则只写 stderr）。 */
  LOG_FILE: 'CF_LOG_FILE',
  /** 错误码字典文件（现场按本院码面换一份即可，程序不用改）。 */
  ERROR_CODES_FILE: 'CF_ERROR_CODES_FILE',
} as const;

/** A 层 · 必填凭据位（缺任一 ⇒ 启动即退出，指名变量名）。 */
export const REQUIRED_ENV_VARS: readonly string[] = [
  CONFIG_ENV_VARS.GATEWAY_LOG_DIR,
  CONFIG_ENV_VARS.ITSM_BASE_URL,
  CONFIG_ENV_VARS.ITSM_TOKEN,
  CONFIG_ENV_VARS.HIS_DSN,
  CONFIG_ENV_VARS.MODEL_BASE_URL,
  CONFIG_ENV_VARS.MODEL_API_KEY,
  CONFIG_ENV_VARS.MODEL_NAME,
];

/** 数值参数规格（边界校验 + 默认值）。 */
export interface NumericParamSpec {
  /** 环境变量名。 */
  env: string;
  /** 中文名（告警里用）。 */
  label: string;
  /** 默认值。 */
  fallback: number;
  /** 下界（含）。 */
  min: number;
  /** 上界（含）。 */
  max: number;
  /** 单位（告警里用）。 */
  unit: string;
}

/** B 层 · 数值参数（缺失用默认、非法回退并告警）。 */
export const NUMERIC_PARAM_SPECS: readonly NumericParamSpec[] = [
  {
    env: CONFIG_ENV_VARS.MODEL_TIMEOUT_MS,
    label: '模型调用超时',
    fallback: 30_000,
    min: 1_000,
    max: 600_000,
    unit: '毫秒',
  },
  {
    env: CONFIG_ENV_VARS.BATCH_SIZE,
    label: '批量处理条数',
    fallback: 500,
    min: 1,
    max: 50_000,
    unit: '条',
  },
  {
    env: CONFIG_ENV_VARS.TIME_BUCKET_SECONDS,
    label: '事件指纹时间窗桶宽',
    fallback: 60,
    min: 1,
    max: 3_600,
    unit: '秒',
  },
];

/** 文本参数规格（缺失用默认）。 */
export interface TextParamSpec {
  /** 环境变量名。 */
  env: string;
  /** 中文名（告警里用）。 */
  label: string;
  /** 默认值。 */
  fallback: string;
}

/** B 层 · 文本参数。 */
export const TEXT_PARAM_SPECS: readonly TextParamSpec[] = [
  {
    env: CONFIG_ENV_VARS.HIS_VIEW,
    label: 'HIS 只读视图名',
    fallback: 'v_biz_order',
  },
  {
    env: CONFIG_ENV_VARS.LEDGER_PATH,
    label: '归因台账路径',
    fallback: 'data/attribution.sqlite',
  },
];

/** 校验档位。 */
export type ConfigProfile = 'strict' | 'relaxed';

/** 配置错误码。 */
export type ConfigErrorCode = 'CONFIG_MISSING' | 'CONFIG_INVALID';

/** 配置错误：必填位缺失或必填值不合法。 */
export class ConfigError extends Error {
  /** 错误码。 */
  readonly code: ConfigErrorCode;
  /** 缺失的变量名（逐个指名）。 */
  readonly missing: string[];
  /** 值不合法的变量（变量名 + 为什么）。 */
  readonly invalid: { env: string; reason: string }[];

  constructor(
    code: ConfigErrorCode,
    missing: readonly string[],
    invalid: readonly { env: string; reason: string }[] = [],
  ) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`缺少必填环境变量：${missing.join(' / ')}`);
    if (invalid.length > 0) {
      parts.push(
        `环境变量取值不合法：${invalid.map((item) => `${item.env}（${item.reason}）`).join(' / ')}`,
      );
    }
    super(parts.join('；'));
    this.name = 'ConfigError';
    this.code = code;
    this.missing = [...missing];
    this.invalid = invalid.map((item) => ({ ...item }));
  }
}

/** 告警类别。 */
export type ConfigWarningKind = 'default_used' | 'invalid_fallback';

/** 一条配置告警（缺省用了默认值 / 非法值回退了默认值）。 */
export interface ConfigWarning {
  /** 变量名。 */
  env: string;
  /** 类别。 */
  kind: ConfigWarningKind;
  /** 人话说明（可直接写进日志）。 */
  message: string;
  /** 触发的原始值（非法值回退时才有）。 */
  raw?: string | undefined;
  /** 回退到的值。 */
  fallback: number | string;
}

/** 运行期参数（解析后的配置）。 */
export interface RuntimeConfig {
  /** 网关失败日志投递目录。 */
  gateway_log_dir: string;
  /** 院内工单系统根地址（不带尾斜杠）。 */
  itsm_base_url: string;
  /** 院内工单系统令牌。 */
  itsm_token: string;
  /** HIS 只读视图 DSN。 */
  his_dsn: string;
  /** HIS 只读视图名。 */
  his_view: string;
  /** 模型网关根地址（不带尾斜杠）。 */
  model_base_url: string;
  /** 模型网关密钥。 */
  model_api_key: string;
  /** 模型名。 */
  model_name: string;
  /** 模型调用超时（毫秒）。 */
  model_timeout_ms: number;
  /** 归因台账路径。 */
  ledger_path: string;
  /** 批量处理条数。 */
  batch_size: number;
  /** 事件指纹时间窗桶宽（秒）。 */
  time_bucket_seconds: number;
}

/** 解析结果：配置 + 告警 + 用到默认值的变量。 */
export interface ConfigResolution {
  /** 解析出的运行期参数。 */
  config: RuntimeConfig;
  /** 告警（缺省用默认 / 非法回退）。 */
  warnings: ConfigWarning[];
  /** 用了默认值的变量名（写进日志）。 */
  defaults_applied: string[];
}

/** 解析选项。 */
export interface ResolveConfigOptions {
  /** 校验档位（默认 `strict`）。 */
  profile?: ConfigProfile;
}

/**
 * 取环境变量值的「干净」形式：去空白；未设置或只有空白 ⇒ 空串。
 *
 * @param env 环境变量
 * @param name 变量名
 */
function readEnv(env: NodeJS.ProcessEnv, name: string): string {
  const raw = env[name];
  if (raw === undefined) return '';
  return raw.trim();
}

/**
 * 校验绝对地址（只认 http/https）。
 *
 * @param value 原始值
 */
function checkAbsoluteUrl(value: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return '不是合法绝对地址';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '只支持 http/https';
  }
  return undefined;
}

/**
 * 解析数值参数：必须是非负整数且落在边界内。
 *
 * 刻意不用 `Number.parseInt`：`parseInt('30 秒')` 会得到 30，
 * 那等于把「人写错了」悄悄改成「人写对了」——配置错了要让人知道，不是要替他猜。
 *
 * @param raw 原始值
 * @param spec 规格
 */
function parseNumeric(raw: string, spec: NumericParamSpec): { value: number; reason?: string } {
  if (!/^\d+$/.test(raw)) {
    return { value: spec.fallback, reason: '应为整数' };
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) {
    return { value: spec.fallback, reason: '数值超出可表示范围' };
  }
  if (parsed < spec.min || parsed > spec.max) {
    return { value: spec.fallback, reason: `应落在 ${spec.min}–${spec.max} 之间` };
  }
  return { value: parsed };
}

/**
 * 查缺哪些必填位。
 *
 * `strict` 档额外要求 `CF_MODEL_TIMEOUT_MS`（见文件头「两个档位」）。
 *
 * @param env 环境变量
 * @param profile 校验档位
 */
export function missingRequiredVars(
  env: NodeJS.ProcessEnv = process.env,
  profile: ConfigProfile = 'strict',
): string[] {
  const missing: string[] = [];
  for (const name of REQUIRED_ENV_VARS) {
    if (readEnv(env, name) === '') missing.push(name);
  }
  if (profile === 'strict') {
    const timeout = CONFIG_ENV_VARS.MODEL_TIMEOUT_MS;
    if (readEnv(env, timeout) === '') missing.push(timeout);
  }
  return missing;
}

/**
 * 解析环境变量 → 运行期参数。
 *
 * 必填位缺失 ⇒ 抛 `ConfigError`（`CONFIG_MISSING`，逐个指名变量名）。
 * 必填位**值不合法** ⇒ 抛 `ConfigError`（`CONFIG_INVALID`，指名变量名与原因）。
 * 可选数值参数值非法 ⇒ 回退默认值并记一条告警（**不拦停**）。
 *
 * @param env 环境变量（默认 `process.env`）
 * @param options 解析选项
 */
export function resolveConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveConfigOptions = {},
): ConfigResolution {
  const profile = options.profile ?? 'strict';
  const warnings: ConfigWarning[] = [];
  const defaults_applied: string[] = [];

  const missing = missingRequiredVars(env, profile);
  if (missing.length > 0) {
    throw new ConfigError('CONFIG_MISSING', missing);
  }

  // ── A 层：必填位取值与合法性 ───────────────────────────────────────
  const invalid: { env: string; reason: string }[] = [];

  const gateway_log_dir = readEnv(env, CONFIG_ENV_VARS.GATEWAY_LOG_DIR);
  const itsm_base_url = readEnv(env, CONFIG_ENV_VARS.ITSM_BASE_URL).replace(/\/+$/, '');
  const itsm_token = readEnv(env, CONFIG_ENV_VARS.ITSM_TOKEN);
  const his_dsn = readEnv(env, CONFIG_ENV_VARS.HIS_DSN);
  const model_base_url = readEnv(env, CONFIG_ENV_VARS.MODEL_BASE_URL).replace(/\/+$/, '');
  const model_api_key = readEnv(env, CONFIG_ENV_VARS.MODEL_API_KEY);
  const model_name = readEnv(env, CONFIG_ENV_VARS.MODEL_NAME);

  const itsm_url_problem = checkAbsoluteUrl(itsm_base_url);
  if (itsm_url_problem !== undefined) {
    invalid.push({ env: CONFIG_ENV_VARS.ITSM_BASE_URL, reason: itsm_url_problem });
  }
  const model_url_problem = checkAbsoluteUrl(model_base_url);
  if (model_url_problem !== undefined) {
    invalid.push({ env: CONFIG_ENV_VARS.MODEL_BASE_URL, reason: model_url_problem });
  }

  if (invalid.length > 0) {
    throw new ConfigError('CONFIG_INVALID', [], invalid);
  }

  // ── B 层：可选参数（缺省用默认 / 非法回退并告警）────────────────────
  const numeric: Record<string, number> = {};
  for (const spec of NUMERIC_PARAM_SPECS) {
    const raw = readEnv(env, spec.env);
    if (raw === '') {
      numeric[spec.env] = spec.fallback;
      defaults_applied.push(spec.env);
      warnings.push({
        env: spec.env,
        kind: 'default_used',
        message: `${spec.env} 未设置，${spec.label}使用默认值 ${spec.fallback} ${spec.unit}`,
        fallback: spec.fallback,
      });
      continue;
    }
    const parsed = parseNumeric(raw, spec);
    numeric[spec.env] = parsed.value;
    if (parsed.reason !== undefined) {
      warnings.push({
        env: spec.env,
        kind: 'invalid_fallback',
        message: `${spec.env} 取值 "${raw}" 非法（${parsed.reason}），${spec.label}回退默认值 ${spec.fallback} ${spec.unit}`,
        raw,
        fallback: spec.fallback,
      });
    }
  }

  const text: Record<string, string> = {};
  for (const spec of TEXT_PARAM_SPECS) {
    const raw = readEnv(env, spec.env);
    if (raw === '') {
      text[spec.env] = spec.fallback;
      defaults_applied.push(spec.env);
      warnings.push({
        env: spec.env,
        kind: 'default_used',
        message: `${spec.env} 未设置，${spec.label}使用默认值 ${spec.fallback}`,
        fallback: spec.fallback,
      });
      continue;
    }
    text[spec.env] = raw;
  }

  return {
    config: {
      gateway_log_dir,
      itsm_base_url,
      itsm_token,
      his_dsn,
      his_view: text[CONFIG_ENV_VARS.HIS_VIEW] ?? 'v_biz_order',
      model_base_url,
      model_api_key,
      model_name,
      model_timeout_ms: numeric[CONFIG_ENV_VARS.MODEL_TIMEOUT_MS] ?? 30_000,
      ledger_path: text[CONFIG_ENV_VARS.LEDGER_PATH] ?? 'data/attribution.sqlite',
      batch_size: numeric[CONFIG_ENV_VARS.BATCH_SIZE] ?? 500,
      time_bucket_seconds: numeric[CONFIG_ENV_VARS.TIME_BUCKET_SECONDS] ?? 60,
    },
    warnings,
    defaults_applied,
  };
}

/**
 * 把 DSN 里的口令掩掉（保留用户名、主机、端口、服务名）。
 *
 * 两种写法都要认：
 * - URL 形式 `readonly://用户:口令@主机:端口/服务名`（用 `:` 分隔）；
 * - Oracle 传统写法 `用户/口令@主机:端口/服务名`（用 `/` 分隔）。
 *
 * @param dsn 原始 DSN
 */
export function redactDsn(dsn: string): string {
  const at = dsn.lastIndexOf('@');
  if (at < 0) return dsn;
  const head = dsn.slice(0, at);
  const tail = dsn.slice(at + 1);
  const schemeEnd = head.indexOf('://');
  const userinfoStart = schemeEnd >= 0 ? schemeEnd + 3 : 0;
  // 有 scheme ⇒ 口令段用 `:` 分隔；没有 ⇒ 用 `/` 分隔。
  const cut =
    schemeEnd >= 0
      ? head.indexOf(':', userinfoStart)
      : head.indexOf('/', userinfoStart);
  if (cut < 0) return `${head}@${tail}`;
  return `${head.slice(0, cut)}***@${tail}`;
}

/**
 * 生成可写进日志的配置摘要。
 *
 * **令牌、密钥、口令一律不出现在摘要里**：只说「已配置（长度 N）」。
 *
 * @param config 运行期参数
 */
export function formatConfigSummary(config: RuntimeConfig): string[] {
  return [
    `投递目录 ${config.gateway_log_dir}`,
    `工单系统 ${config.itsm_base_url}（令牌已配置，长度 ${config.itsm_token.length}）`,
    `HIS 只读视图 ${redactDsn(config.his_dsn)}（视图 ${config.his_view}）`,
    `模型网关 ${config.model_base_url}（模型 ${config.model_name}，密钥已配置，长度 ${config.model_api_key.length}）`,
    `模型超时 ${config.model_timeout_ms} 毫秒`,
    `批量条数 ${config.batch_size} 条`,
    `时间窗桶宽 ${config.time_bucket_seconds} 秒`,
    `归因台账 ${config.ledger_path}`,
  ];
}

/** 启动校验的副作用（便于测试里接住，不真的退出进程）。 */
export interface StartupHooks {
  /** 写一行到错误输出（默认 `process.stderr.write`）。 */
  write_error?: ((line: string) => void) | undefined;
  /** 退出（默认 `process.exit`；测试里换成「记下退出码」的钩子）。 */
  exit?: ((code: number) => void) | undefined;
}

/** 启动校验的选项。 */
export interface StartupConfigOptions extends ResolveConfigOptions {
  /** 副作用钩子。 */
  hooks?: StartupHooks | undefined;
}

/**
 * **启动即校验**：缺任一必填位 ⇒ 写明变量名并以退出码 2 退出；不带病启动。
 *
 * 可选参数用了默认值或发生了非法回退 ⇒ 逐条写进日志（让人知道现在跑的是哪套参数）。
 *
 * @param env 环境变量（默认 `process.env`）
 * @param options 校验选项
 */
export function assertStartupConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: StartupConfigOptions = {},
): RuntimeConfig {
  const write_error = options.hooks?.write_error ?? ((line: string) => void process.stderr.write(line));
  const exit = options.hooks?.exit ?? ((code: number) => void process.exit(code));

  let resolution: ConfigResolution;
  try {
    resolution = resolveConfig(env, { profile: options.profile ?? 'strict' });
  } catch (error) {
    if (error instanceof ConfigError) {
      write_error(`[配置] 启动中止：${error.message}\n`);
      write_error('[配置] 请按 .env.example 逐项补齐后重新启动；本程序不会带着缺失的凭据位继续运行。\n');
      exit(CONFIG_MISSING_EXIT_CODE);
      // 自定义 exit 钩子可能不真的退出进程：这里照样把错误抛出去，
      // 保证「没退出」时调用方拿到的仍是失败，而不是一份带病配置。
      throw error;
    }
    throw error;
  }

  for (const warning of resolution.warnings) {
    write_error(`[配置] ${warning.message}\n`);
  }
  for (const line of formatConfigSummary(resolution.config)) {
    write_error(`[配置] ${line}\n`);
  }
  return resolution.config;
}
