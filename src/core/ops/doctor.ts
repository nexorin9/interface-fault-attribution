/**
 * 运维体检（doctor）：凭据位逐项检查 + 三个取数源的可达性探活。
 *
 * ── 这一层回答什么 ──────────────────────────────────────────────────────
 *
 * 值班工程师在早班第一件事不是「打开窗口看看」，而是先问一句：
 * **「这套东西现在配好了吗？三个源通不通？」**
 *
 * 这句话在桌面窗口里答不合适 —— 窗口要等事件来了才有内容，
 * 而「配没配好」这件事**在事件来之前就该知道**。所以它归 CLI 运维通道：
 * 一条命令，不依赖有没有故障发生，直接把现状说清楚。
 *
 * ```
 *   doctor
 *     │
 *     ├─ ① 凭据位：A 层必填位逐项点名（缺哪个说哪个）· B 层缺省用默认值
 *     │      └─ A 层缺任一 ⇒ 退出码 2（配置缺失），并给出怎么补
 *     │
 *     └─ ② 三个取数源的可达性：网关日志目录 / HIS 只读视图 / 院内 ITSM
 *            ├─ 每个源**独立**判：某一个不通，不影响其余两个继续报
 *            ├─ 每个源**有界**：探活超时即判「未应答」，绝不挂住
 *            └─ 任一源不通 ⇒ 退出码 3（数据源不可用）
 * ```
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕 · 任务 41）─────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 * 的**连接级探活**（connection-level model probe）语义。
 *
 * 1. **探活应答单独成一路，不混进业务流量**
 *    （L99-100 `if matches!(message, ToServerMessage::ModelProbeResponse { .. })
 *    { return Routed::Probe; }`；同文件 `test.rs` L390-398 断言
 *    「probe responses must not be broadcast into a session transcript」）。
 *    ⇒ 融合后：doctor 的诊断结论走**自己的通道**（终端输出），
 *    **绝不写进**归因产物（`out/attribution.jsonl`）或台账 ——
 *    「源现在不通」不是一次接口故障，不能变成一条待派单的工单。
 *
 * 2. **探活不能挂住**
 *    （`test.rs` L444-463「an evicted probe should not hang」）。
 *    ⇒ 融合后：每个源的探活都有**独立超时**；超时判「未应答」，
 *    不是「可用」，也不是让 doctor 一直等下去。
 *
 * 3. **同一个问题问两次，答案不会打架**
 *    （L336-341「concurrent probes are the same question asked twice」）。
 *    ⇒ 融合后：doctor **只读不写**，重复跑结果一致；
 *    三个源**互不依赖**：HIS 连不上，不妨碍 ITSM 那条照常报出来。
 *
 * 4. **「没有应答来」是一种明确的答案**
 *    （L247-248 `type ProbeAnswers = watch::Sender<Option<ModelProbeResult>>`，
 *    L313-314 关闭时 `send(None)`）。
 *    ⇒ 融合后：源不通时区分「连不上」与「连上了但没应答」，
 *    两者的**排查方向不同**，不能都写成一句「不可用」。
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { SqlViewAdapter } from '../../adapters/sql-view/index.ts';
import { ItsmAdapter } from '../../adapters/http-itsm/index.ts';
import {
  CONFIG_ENV_VARS,
  NUMERIC_PARAM_SPECS,
  TEXT_PARAM_SPECS,
  redactDsn,
} from '../../main/config.ts';

/** 体检项的状态。 */
export type DoctorCheckState =
  /** 可用。 */
  | 'ok'
  /** 源不可用（连不上 / 视图没了 / 令牌无效）。 */
  | 'unavailable'
  /** 探活超时：源没有应答（不是「不可用」，是「没吭声」）。 */
  | 'timeout'
  /** 凭据位没配。 */
  | 'missing_config'
  /** 凭据位配了但取值不合法。 */
  | 'misconfigured';

/** 一次探活的结论。 */
export interface ProbeOutcome {
  /** 是否可用。 */
  ok: boolean;
  /** 人话说明（值班工程师直接看这句）。 */
  message: string;
  /** 机器可读错误码。 */
  error_code?: string | undefined;
  /** 怎么修（一句话，能照着做）。 */
  remedy?: string | undefined;
}

/** 一个凭据位的体检结果。 */
export interface CredentialCheck {
  /** 环境变量名。 */
  env: string;
  /** 中文名。 */
  label: string;
  /** 是否必填（A 层必填、B 层可调）。 */
  required: boolean;
  /** 是否已配置。 */
  configured: boolean;
  /** 说明（不泄露取值）。 */
  note: string;
}

/** 一个取数源的体检结果。 */
export interface SourceCheck {
  /** 源标识（与取数适配层一致）。 */
  id: string;
  /** 源中文名。 */
  label: string;
  /** 状态。 */
  state: DoctorCheckState;
  /** 人话说明。 */
  message: string;
  /** 怎么修。 */
  remedy?: string | undefined;
  /** 探活耗时（毫秒）。 */
  elapsed_ms: number;
}

/** 体检总结果。 */
export interface DoctorResult {
  /** 凭据位逐项结果（顺序固定）。 */
  credentials: CredentialCheck[];
  /** 缺失的 A 层必填位（逐个指名）。 */
  missing_required: string[];
  /** 三个取数源的结果（顺序固定：网关日志 / HIS 只读视图 / 院内 ITSM）。 */
  sources: SourceCheck[];
  /** 凭据位是否齐。 */
  config_ok: boolean;
  /** 三个源是否都可用。 */
  sources_ok: boolean;
  /** 全部通过。 */
  ok: boolean;
}

/** 探活实现（可注入：测试里换本地替身，现场走真实适配器）。 */
export interface DoctorProbes {
  /** 网关日志投递目录。 */
  gateway?: ((dir: string) => Promise<ProbeOutcome>) | undefined;
  /** HIS 只读视图。 */
  his?: ((dsn: string, view: string) => Promise<ProbeOutcome>) | undefined;
  /** 院内 ITSM 工单历史。 */
  itsm?: ((baseUrl: string, token: string) => Promise<ProbeOutcome>) | undefined;
}

/** 体检参数。 */
export interface DoctorOptions {
  /** 环境变量。 */
  env: NodeJS.ProcessEnv;
  /** 单个源探活的超时（毫秒）。默认 5000。 */
  timeout_ms?: number | undefined;
  /** 探活实现（默认走真实适配器）。 */
  probes?: DoctorProbes | undefined;
}

/** 默认探活超时。 */
export const DEFAULT_DOCTOR_TIMEOUT_MS = 5000;

/**
 * 给一个 promise 加超时。
 *
 * 超时不是「失败」而是「没应答」—— 两者的排查方向不同，
 * 所以单独给一个 `timeout` 状态，不混进「连不上」。
 *
 * @param promise 待等待的 promise
 * @param ms 超时毫秒
 */
async function withTimeout(
  promise: Promise<ProbeOutcome>,
  ms: number,
): Promise<ProbeOutcome> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<ProbeOutcome>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            ok: false,
            error_code: 'PROBE_TIMEOUT',
            message: `探活 ${ms} 毫秒内没有应答（源既没连上，也没回话）`,
            remedy: '先确认源本身在不在响应；本机网络策略有没有拦这条链路',
          });
        }, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 网关日志投递目录的默认探活：目录在不在、读不读得动。 */
async function probeGatewayDir(dir: string): Promise<ProbeOutcome> {
  if (!existsSync(dir)) {
    return {
      ok: false,
      error_code: 'LOG_DIR_MISSING',
      message: `投递目录不存在：${dir}`,
      remedy: '确认 CF_GW_LOG_DIR 指向的目录存在，且网关失败日志确实往这里投',
    };
  }
  if (!statSync(dir).isDirectory()) {
    return {
      ok: false,
      error_code: 'LOG_DIR_NOT_DIRECTORY',
      message: `投递路径不是目录：${dir}`,
      remedy: '把 CF_GW_LOG_DIR 改成网关失败日志实际落地的那个目录',
    };
  }
  try {
    const logs = readdirSync(dir).filter((name) => name.endsWith('.log'));
    return {
      ok: true,
      message: `目录可读 · 现有 ${logs.length} 份日志`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error_code: 'LOG_DIR_NOT_READABLE',
      message: `投递目录读不了：${dir}（${message}）`,
      remedy: '检查目录权限；跑服务的账号要能读这个目录',
    };
  }
}

/** HIS 只读视图的默认探活：走真实适配器。 */
async function probeHisView(dsn: string, view: string): Promise<ProbeOutcome> {
  const adapter = new SqlViewAdapter({ dsn, view });
  const probe = await adapter.probe();
  if (probe.ok) {
    return {
      ok: true,
      message: probe.message ?? '视图可读',
      error_code: probe.error_code,
    };
  }
  return {
    ok: false,
    message: probe.message ?? '视图不可用',
    error_code: probe.error_code,
    remedy: '检查 CF_HIS_DSN 的主机/端口/服务名与只读账号口令；该账号需有视图的 SELECT 权限',
  };
}

/** 院内 ITSM 的默认探活：走真实适配器。 */
async function probeItsm(baseUrl: string, token: string): Promise<ProbeOutcome> {
  const adapter = new ItsmAdapter({ base_url: baseUrl, token });
  const probe = await adapter.probe();
  if (probe.ok) {
    return {
      ok: true,
      message: probe.message ?? '工单历史可读',
      error_code: probe.error_code,
    };
  }
  const code = probe.error_code ?? '';
  const remedy =
    code === 'UNAUTHORIZED' || code === 'FORBIDDEN'
      ? '令牌无效或权限不足：换一个有效令牌，或让院内 ITSM 那边给这个账号派单权限'
      : '检查 CF_ITSM_BASE_URL 与 CF_ITSM_TOKEN；确认院内网络策略没拦这条链路';
  return {
    ok: false,
    message: probe.message ?? '工单历史不可用',
    error_code: probe.error_code,
    remedy,
  };
}

/**
 * 跑一次体检。
 *
 * **只读**：不写台账、不写产物、不派单。重复跑结果一致。
 *
 * @param options 体检参数
 * @returns 体检结果
 */
export async function runDoctor(options: DoctorOptions): Promise<DoctorResult> {
  const env = options.env;
  const timeoutMs = options.timeout_ms ?? DEFAULT_DOCTOR_TIMEOUT_MS;

  // ── ① 凭据位 ───────────────────────────────────────────────────────
  const credentials: CredentialCheck[] = [];
  const missingRequired: string[] = [];

  const requiredLabels: Record<string, string> = {
    [CONFIG_ENV_VARS.GATEWAY_LOG_DIR]: '网关失败日志投递目录',
    [CONFIG_ENV_VARS.ITSM_BASE_URL]: '院内工单系统根地址',
    [CONFIG_ENV_VARS.ITSM_TOKEN]: '院内工单系统访问令牌',
    [CONFIG_ENV_VARS.HIS_DSN]: 'HIS 只读视图 DSN',
    [CONFIG_ENV_VARS.MODEL_BASE_URL]: '模型网关根地址',
    [CONFIG_ENV_VARS.MODEL_API_KEY]: '模型网关密钥',
    [CONFIG_ENV_VARS.MODEL_NAME]: '模型名',
  };

  for (const [envName, label] of Object.entries(requiredLabels)) {
    const raw = env[envName];
    const configured = raw !== undefined && raw.trim() !== '';
    if (!configured) missingRequired.push(envName);
    credentials.push({
      env: envName,
      label,
      required: true,
      configured,
      note: configured ? '已配置' : '缺失',
    });
  }

  for (const spec of NUMERIC_PARAM_SPECS) {
    const raw = env[spec.env];
    const configured = raw !== undefined && raw.trim() !== '';
    credentials.push({
      env: spec.env,
      label: spec.label,
      required: false,
      configured,
      note: configured ? `已配置（${raw?.trim()} ${spec.unit}）` : `未配置 · 用默认值 ${spec.fallback} ${spec.unit}`,
    });
  }

  for (const spec of TEXT_PARAM_SPECS) {
    const raw = env[spec.env];
    const configured = raw !== undefined && raw.trim() !== '';
    credentials.push({
      env: spec.env,
      label: spec.label,
      required: false,
      configured,
      note: configured ? '已配置' : `未配置 · 用默认值 ${spec.fallback}`,
    });
  }

  const configOk = missingRequired.length === 0;

  // ── ② 三个取数源的可达性 ───────────────────────────────────────────
  const gatewayProbe = options.probes?.gateway ?? probeGatewayDir;
  const hisProbe = options.probes?.his ?? probeHisView;
  const itsmProbe = options.probes?.itsm ?? probeItsm;

  const gatewayDir = (env[CONFIG_ENV_VARS.GATEWAY_LOG_DIR] ?? '').trim();
  const hisDsn = (env[CONFIG_ENV_VARS.HIS_DSN] ?? '').trim();
  const hisView = (env[CONFIG_ENV_VARS.HIS_VIEW] ?? 'v_biz_order').trim() || 'v_biz_order';
  const itsmBaseUrl = (env[CONFIG_ENV_VARS.ITSM_BASE_URL] ?? '').trim();
  const itsmToken = (env[CONFIG_ENV_VARS.ITSM_TOKEN] ?? '').trim();

  const sources: SourceCheck[] = [];

  const runCheck = async (
    id: string,
    label: string,
    missingConfig: boolean,
    missingReason: string,
    probe: () => Promise<ProbeOutcome>,
  ): Promise<void> => {
    const startedAt = Date.now();
    if (missingConfig) {
      sources.push({
        id,
        label,
        state: 'missing_config',
        message: missingReason,
        remedy: '按 .env.example 补齐后重跑 doctor',
        elapsed_ms: 0,
      });
      return;
    }
    let outcome: ProbeOutcome;
    try {
      outcome = await withTimeout(probe(), timeoutMs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcome = {
        ok: false,
        error_code: 'PROBE_FAILED',
        message: `探活抛错：${message}`,
        remedy: '看这条错误里的原因；配好之后重跑 doctor',
      };
    }
    sources.push({
      id,
      label,
      state: outcome.ok ? 'ok' : outcome.error_code === 'PROBE_TIMEOUT' ? 'timeout' : 'unavailable',
      message: outcome.message,
      remedy: outcome.remedy,
      elapsed_ms: Date.now() - startedAt,
    });
  };

  // 三个源**互不依赖**：逐个跑，一个失败不影响其余两个照常报出来。
  await runCheck(
    'file-drop',
    '网关日志投递目录',
    gatewayDir === '',
    '未配置 CF_GW_LOG_DIR',
    () => gatewayProbe(gatewayDir),
  );
  await runCheck(
    'sql-view',
    'HIS 只读视图',
    hisDsn === '',
    '未配置 CF_HIS_DSN',
    () => hisProbe(hisDsn, hisView),
  );
  await runCheck(
    'http-itsm',
    '院内 ITSM 工单历史',
    itsmBaseUrl === '' || itsmToken === '',
    '未配置 CF_ITSM_BASE_URL / CF_ITSM_TOKEN',
    () => itsmProbe(itsmBaseUrl, itsmToken),
  );

  const sourcesOk = sources.every((item) => item.state === 'ok');

  return {
    credentials,
    missing_required: missingRequired,
    sources,
    config_ok: configOk,
    sources_ok: sourcesOk,
    ok: configOk && sourcesOk,
  };
}

/**
 * 把体检结果里的凭据位摘要成一行行可读文本。
 *
 * **不泄露取值**：令牌与密钥只说「已配置」，DSN 只留用户名、主机与端口。
 *
 * @param credentials 凭据位结果
 */
export function formatCredentialLines(credentials: readonly CredentialCheck[]): string[] {
  return credentials.map((item) => {
    const mark = item.required ? (item.configured ? '[已配]' : '[缺失]') : '[可选]';
    return `${mark} ${item.env} · ${item.label} · ${item.note}`;
  });
}

/**
 * 把体检结果里的源状态摘要成一行行可读文本。
 *
 * @param sources 源体检结果
 */
export function formatSourceLines(sources: readonly SourceCheck[]): string[] {
  const labels: Record<DoctorCheckState, string> = {
    ok: '可用',
    unavailable: '不可用',
    timeout: '未应答',
    missing_config: '未配置',
    misconfigured: '配置不合法',
  };
  return sources.map((item) => {
    const head = `[${labels[item.state]}] ${item.label} · ${item.message}`;
    return item.remedy === undefined ? head : `${head}\n         怎么修：${item.remedy}`;
  });
}

/**
 * 体检结果的 DSN 摘要（口令已掩）。
 *
 * @param env 环境变量
 */
export function describeConfiguredDsn(env: NodeJS.ProcessEnv): string {
  const dsn = (env[CONFIG_ENV_VARS.HIS_DSN] ?? '').trim();
  if (dsn === '') return '（未配置）';
  return redactDsn(dsn);
}
