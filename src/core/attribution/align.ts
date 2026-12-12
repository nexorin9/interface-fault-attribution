import type { EvidenceRef, FailureEvent } from '../types.ts';

/**
 * 跨源时间窗对齐（归属索引引擎⑤）。
 *
 * 网关侧只有 `request_serial`，业务单号的**权威**在 HIS 只读视图，
 * 两套编号、两套时钟。网关日志里没写单号的那些失败（孤儿事件），
 * 要在这里跨过 HIS 侧重新找回来。
 *
 * ```
 *   网关失败事件（occurred_at）
 *        │
 *        ├─ 时间窗 [occurred_at − W, occurred_at + W]
 *        │        └─▶ HIS 只读视图查询（接口编码 + 状态 + 时间范围）
 *        │                 ├─ 0 候选 ─▶ 宽窗探测（W + T）
 *        │                 │             ├─ 近邻命中 ─▶ 时钟漂移告警（不判孤儿）
 *        │                 │             └─ 仍为空 ─▶ 孤儿（只计数，不产出结论）
 *        │                 ├─ 1 候选 ─▶ 已对齐（记录偏移秒数）
 *        │                 └─ ≥2 候选 ─▶ 多主歧义（进人工，不取「最像的一个」）
 *        └─ 偏移秒数 = HIS 侧时间 − 网关侧时间（供人工复核判断）
 * ```
 *
 * ── 三条规则（写进 spec.md §5.2）─────────────────────────────────────────
 *
 * - **R15 跨源时间窗对齐**：网关侧只取 `request_serial` 当锚点，
 *   业务单号以 HIS 只读视图为权威；命中唯一的候选才算对齐。
 * - **R16 多主即歧义**：窗内命中多于一条 ⇒ 判歧义并进人工，
 *   绝不取「最像的一个」；超过候选上限的按截断处理并单独计数。
 * - **R17 时钟漂移容忍**：两套时钟的偏移超过容忍阈值时给漂移告警，
 *   **不直接判孤儿** —— 判错了就等于把一次真故障从清单里抹掉。
 *
 * ── 与参考实现的语义对应（任务 10 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 *
 * 1. 文件头 L18-19：
 *    「Every inbound frame is logged to a session's transcript, which is that
 *    session's durable history, so a misrouted frame is not a delivery bug but
 *    a corrupted record.」
 *    —— 源产品把「写错归属」定性为**记录损坏**。
 *    融合后：把一次接口失败挂到错误的业务单据上同样是**记录损坏**
 *    （影响面清单会告诉科室「这张单受影响」，而底下的证据其实是另一张单）。
 *    因此窗内多于一条候选时**一律判歧义转人工**，不替人挑一条。
 *
 * 2. `acp_session_of()` L120-133：「Read out of the raw params rather than by
 *    deserializing each request type … the router only needs that one field.」
 *    —— 源产品归属只取帧上的**一个**字段。
 *    融合后：网关侧只拿 `request_serial` 当对齐锚点，不做全量反序列化；
 *    业务单号从 HIS 只读视图按时间窗捞（**源产品没有「业务单据权威标识」
 *    这一实体，本院新建**）。
 *
 * 3. `SESSION_INBOUND_BUFFER` L43-48：「Bounded rather than lossy on purpose:
 *    a dropped frame is a hole in a session's transcript, so a session that
 *    cannot keep up slows the router instead of losing history.」
 *    —— 源产品宁可变慢也不丢历史。
 *    融合后：HIS 侧查询失败 ⇒ 事件标「该源不可用」转人工，
 *    **不**当成「查无此单」判成孤儿；时钟漂移同理，宁可报警也不丢事件。
 */

/** 默认时间窗半宽（分钟）。 */
export const DEFAULT_ALIGN_WINDOW_MINUTES = 5;

/** 默认候选上限。超过即视为窗内多主，按截断处理。 */
export const DEFAULT_ALIGN_MAX_CANDIDATES = 5;

/** 默认时钟漂移容忍（秒）。偏移超过这个值就认为两套时钟对不上。 */
export const DEFAULT_DRIFT_TOLERANCE_SECONDS = 120;

/** 默认 HIS 只读视图名（写进证据定位串 `视图名:业务单号`）。 */
export const DEFAULT_HIS_VIEW_NAME = 'v_biz_order';

/** 院内本地时区固定偏移（分钟）。中国大陆无夏令时，固定 +08:00 成立。 */
export const HOSPITAL_UTC_OFFSET_MINUTES = 8 * 60;

/**
 * HIS 只读视图里的一行业务单据。
 *
 * 字段与 spec.md §2.1「数据库只读视图 / 只读 SQL」一行对齐：
 * `business_key` / `status` / `amount?` / `dept` / `updated_at`。
 */
export interface HisBusinessRecord {
  /** 业务单号（权威标识）。 */
  business_key: string;
  /** 单据状态。 */
  status: string;
  /** 金额（视图带才有）。 */
  amount?: number | undefined;
  /** 科室（视图带才有）。 */
  dept?: string | undefined;
  /** HIS 侧时间字段（本院视图用 `updated_at`）。 */
  updated_at: string;
  /** 该单据对应的接口编码（视图带才有；带了就要核对）。 */
  interface_code?: string | undefined;
}

/** 一次候选查询的条件。 */
export interface HisCandidateQuery {
  /** 接口编码。 */
  interface_code: string;
  /** 网关请求流水号（视图若带此列可进一步收窄）。 */
  request_serial?: string | undefined;
  /** 时间窗起（含）。 */
  window_start: string;
  /** 时间窗止（含）。 */
  window_end: string;
  /** 取回条数上限。 */
  limit: number;
  /** 只取这些状态；不给表示不过滤。 */
  statuses?: readonly string[] | undefined;
}

/**
 * HIS 只读视图来源的**窄端口**。
 *
 * 引擎只认这一个接口：具体连库、只读护栏、编码兜底由取数适配层
 * （`src/adapters/sql-view/`）负责，引擎不碰 DSN、不碰凭据。
 */
export interface HisBusinessSource {
  /** 来源标识，进台账与运行指标。 */
  readonly id: string;
  /** 按时间窗捞候选业务单据。 */
  queryCandidates(query: HisCandidateQuery): Promise<HisBusinessRecord[]>;
}

/** 对齐配置。 */
export interface AlignConfig {
  /** 时间窗半宽（分钟），默认 5。 */
  window_minutes?: number | undefined;
  /** 候选上限，默认 5。 */
  max_candidates?: number | undefined;
  /** 时钟漂移容忍（秒），默认 120。 */
  drift_tolerance_seconds?: number | undefined;
  /** 只接受这些状态；不给表示不过滤。 */
  allowed_statuses?: readonly string[] | undefined;
  /** 视图名，写进证据定位串。 */
  view_name?: string | undefined;
}

/** 解析后的配置。 */
export interface ResolvedAlignConfig {
  window_minutes: number;
  window_seconds: number;
  max_candidates: number;
  drift_tolerance_seconds: number;
  allowed_statuses: readonly string[] | undefined;
  view_name: string;
}

/**
 * 解析并校验配置。
 *
 * 配置非法**直接抛错**：窗口配错一次就会把整批事件挂错单，
 * 这类问题必须当场炸掉，不能悄悄回退默认值。
 *
 * @param config 对齐配置
 */
export function resolveAlignConfig(config: AlignConfig = {}): ResolvedAlignConfig {
  const windowMinutes = config.window_minutes ?? DEFAULT_ALIGN_WINDOW_MINUTES;
  const maxCandidates = config.max_candidates ?? DEFAULT_ALIGN_MAX_CANDIDATES;
  const drift = config.drift_tolerance_seconds ?? DEFAULT_DRIFT_TOLERANCE_SECONDS;

  if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    throw new Error(`时间窗半宽非法：${windowMinutes}（须为正数分钟）`);
  }
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1) {
    throw new Error(`候选上限非法：${maxCandidates}（须为 ≥1 的整数）`);
  }
  if (!Number.isFinite(drift) || drift < 0) {
    throw new Error(`时钟漂移容忍非法：${drift}（须为 ≥0 的秒数）`);
  }

  return {
    window_minutes: windowMinutes,
    window_seconds: Math.round(windowMinutes * 60),
    max_candidates: maxCandidates,
    drift_tolerance_seconds: Math.round(drift),
    allowed_statuses: config.allowed_statuses ? [...config.allowed_statuses] : undefined,
    view_name: config.view_name ?? DEFAULT_HIS_VIEW_NAME,
  };
}

/** 时间窗。 */
export interface TimeWindow {
  /** 窗起点（ISO8601，带 +08:00 院内本地偏移）。 */
  start: string;
  /** 窗终点（ISO8601，带 +08:00 院内本地偏移）。 */
  end: string;
  start_ms: number;
  end_ms: number;
}

/**
 * 把时间戳格式化成院内本地时间（+08:00）的 ISO8601 字符串。
 *
 * @param ms epoch 毫秒
 */
export function formatHospitalLocalIso(ms: number): string {
  const shifted = new Date(ms + HOSPITAL_UTC_OFFSET_MINUTES * 60_000);
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}` +
    `.${pad(shifted.getUTCMilliseconds(), 3)}+08:00`
  );
}

/**
 * 以发生时间为中心取时间窗。
 *
 * @param occurred_at 事件发生时间（ISO8601）
 * @param windowMinutes 窗半宽（分钟）
 */
export function buildTimeWindow(occurred_at: string, windowMinutes: number): TimeWindow {
  const ms = Date.parse(occurred_at);
  if (Number.isNaN(ms)) {
    throw new Error(`发生时间无法解析，无法计算时间窗：${occurred_at}`);
  }
  const half = Math.round(windowMinutes * 60) * 1000;
  return {
    start: formatHospitalLocalIso(ms - half),
    end: formatHospitalLocalIso(ms + half),
    start_ms: ms - half,
    end_ms: ms + half,
  };
}

/** 对齐判定。 */
export type AlignVerdict =
  /** 窗内唯一候选，已对齐。 */
  | 'aligned'
  /** 窗内多主，进人工。 */
  | 'ambiguous'
  /** 窗内窗外都没有候选，无主。 */
  | 'orphan'
  /** 两套时钟对不上：近邻命中但偏移超窗，不能直接判孤儿。 */
  | 'clock_drift'
  /** HIS 侧不可用：查不成 ≠ 查不到。 */
  | 'source_unavailable'
  /** 三元组不齐，拒判。 */
  | 'reject';

/** 一个候选业务单据。 */
export interface AlignedCandidate {
  /** 业务单号。 */
  business_key: string;
  /** 单据状态。 */
  status: string;
  /** 科室。 */
  dept?: string | undefined;
  /** 金额。 */
  amount?: number | undefined;
  /** HIS 侧时间 − 网关侧时间（毫秒）。正数 = HIS 行比网关失败晚。 */
  offset_ms: number;
  /** 同上，单位秒。人工复核时看这个。 */
  offset_seconds: number;
  /** 是否落在时间窗内。 */
  in_window: boolean;
  /** 偏移是否超出漂移容忍（两套时钟差得太多）。 */
  drift_suspected: boolean;
  /** HIS 侧证据行。定位串固定为 `视图名:业务单号`。 */
  evidence_ref: EvidenceRef;
}

/** 一次对齐的结果。 */
export interface AlignResult {
  /** 事件指纹。 */
  event_fp: string;
  /** 接口编码。 */
  interface_code: string;
  /** 请求流水号。 */
  request_serial?: string | undefined;
  /** 网关侧发生时间。 */
  occurred_at: string;
  /** 对齐判定。 */
  verdict: AlignVerdict;
  /** 对齐到的业务单号（仅 `aligned`）。 */
  business_key?: string | undefined;
  /** 候选集合（按 |偏移| 升序）。 */
  candidates: AlignedCandidate[];
  /** 时间窗起点。 */
  window_start: string;
  /** 时间窗终点。 */
  window_end: string;
  /** 时钟漂移偏移（毫秒），有漂移嫌疑时给出。 */
  drift_ms?: number | undefined;
  /** 候选是否因超过上限而被截断。 */
  truncated?: boolean | undefined;
  /** 网关侧已抽到的业务单号（若与对齐结果一致即互相印证）。 */
  gateway_business_key?: string | undefined;
  /** 对齐结果与网关侧单号是否一致。 */
  gateway_confirmed?: boolean | undefined;
  /** 人类可读理由，进结论单正文与待人工清单。 */
  reason: string;
  /** 命中的规则编号。 */
  rules: string[];
}

/** 命中的规则编号。 */
export const ALIGN_RULES = {
  /** R15 跨源时间窗对齐。 */
  CROSS_SOURCE_WINDOW: 'R15',
  /** R16 多主即歧义。 */
  MULTI_OWNER: 'R16',
  /** R17 时钟漂移容忍。 */
  CLOCK_DRIFT_TOLERANCE: 'R17',
} as const;

/** 告警码。 */
export const ALIGN_ALERT_CODES = {
  /** 窗内多主。 */
  MULTI_OWNER: 'ALIGN_MULTI_OWNER',
  /** 时钟漂移。 */
  CLOCK_DRIFT: 'ALIGN_CLOCK_DRIFT',
  /** HIS 侧不可用。 */
  SOURCE_UNAVAILABLE: 'ALIGN_SOURCE_UNAVAILABLE',
  /** 窗内窗外都无候选。 */
  NO_CANDIDATE: 'ALIGN_NO_CANDIDATE',
} as const;

/** 一条待人工处理项。 */
export interface AlignReviewItem {
  event_fp: string;
  occurred_at: string;
  interface_code: string;
  request_serial?: string | undefined;
  verdict: AlignVerdict;
  reason: string;
  candidate_keys: string[];
  evidence_locators: string[];
  drift_ms?: number | undefined;
}

/** 一条告警。 */
export interface AlignAlert {
  level: 'warn' | 'info';
  code: string;
  message: string;
  event_fp: string;
  occurred_at: string;
}

/** 运行计数。 */
export interface AlignCounters {
  /** 事件总数。 */
  total: number;
  /** 已对齐。 */
  aligned: number;
  /** 窗内多主。 */
  ambiguous: number;
  /** 无候选。 */
  orphan: number;
  /** 时钟漂移。 */
  clock_drift: number;
  /** 源不可用。 */
  source_unavailable: number;
  /** 拒判。 */
  reject: number;
  /** 跨源取到的候选总条数。 */
  candidates: number;
  /** 候选被上限截断的事件数。 */
  truncated: number;
}

/** 一批对齐的产出。 */
export interface AlignBatch {
  results: AlignResult[];
  counters: AlignCounters;
  /** 待人工清单：歧义 / 时钟漂移 / 源不可用 / 孤儿。 */
  manual_review: AlignReviewItem[];
  alerts: AlignAlert[];
}

/** 把一行 HIS 记录转成候选。 */
function toCandidate(
  record: HisBusinessRecord,
  gatewayMs: number,
  window: TimeWindow,
  cfg: ResolvedAlignConfig,
): AlignedCandidate | undefined {
  const hisMs = Date.parse(record.updated_at);
  if (Number.isNaN(hisMs)) return undefined;
  const offset_ms = hisMs - gatewayMs;
  const inWindow = hisMs >= window.start_ms && hisMs <= window.end_ms;
  return {
    business_key: record.business_key,
    status: record.status,
    dept: record.dept,
    amount: record.amount,
    offset_ms,
    offset_seconds: Math.round(offset_ms / 1000),
    in_window: inWindow,
    drift_suspected: Math.abs(offset_ms) > cfg.drift_tolerance_seconds * 1000,
    evidence_ref: {
      source: 'his-view',
      locator: `${cfg.view_name}:${record.business_key}`,
      snippet: `业务单号 ${record.business_key} 状态 ${record.status}` +
        (record.dept ? ` 科室 ${record.dept}` : '') +
        ` 单据时间 ${record.updated_at}` +
        `（与网关失败相差 ${Math.round(offset_ms / 1000)} 秒）`,
      encoding: 'utf-8',
    },
  };
}

/**
 * 过滤候选：状态不符、接口编码不符的都不算数。
 *
 * 源侧可能不认状态过滤（视图没有 status 列时只能全给），
 * 这里再兜一层，免得把一张已作废的单挂进影响面清单。
 */
function acceptable(
  record: HisBusinessRecord,
  event: FailureEvent,
  cfg: ResolvedAlignConfig,
): boolean {
  if (cfg.allowed_statuses && !cfg.allowed_statuses.includes(record.status)) return false;
  if (record.interface_code && record.interface_code !== event.interface_code) return false;
  return true;
}

/**
 * 对齐一个失败事件。
 *
 * @param event 网关侧失败事件
 * @param source HIS 只读视图来源
 * @param config 对齐配置
 */
export async function alignEvent(
  event: FailureEvent,
  source: HisBusinessSource,
  config: AlignConfig = {},
): Promise<AlignResult> {
  const cfg = resolveAlignConfig(config);
  const base = {
    event_fp: event.event_fp,
    interface_code: event.interface_code,
    request_serial: event.request_serial,
    occurred_at: event.occurred_at,
  };

  // ── R1 三元组不齐 ⇒ 拒判（与路由层同口径）──────────────────────────────
  if (!event.interface_code) {
    return {
      ...base,
      verdict: 'reject',
      candidates: [],
      window_start: '',
      window_end: '',
      reason: '缺接口编码，无法定位到具体调用，跨源对齐无从谈起',
      rules: ['R1'],
    };
  }
  if (!event.occurred_at) {
    return {
      ...base,
      verdict: 'reject',
      candidates: [],
      window_start: '',
      window_end: '',
      reason: '缺发生时间，无法计算时间窗，跨源对齐无从谈起',
      rules: ['R1'],
    };
  }

  const gatewayMs = Date.parse(event.occurred_at);
  if (Number.isNaN(gatewayMs)) {
    return {
      ...base,
      verdict: 'reject',
      candidates: [],
      window_start: '',
      window_end: '',
      reason: `发生时间无法解析（${event.occurred_at}），无法计算时间窗`,
      rules: ['R1'],
    };
  }

  let window: TimeWindow;
  try {
    window = buildTimeWindow(event.occurred_at, cfg.window_minutes);
  } catch (error) {
    return {
      ...base,
      verdict: 'reject',
      candidates: [],
      window_start: '',
      window_end: '',
      reason: error instanceof Error ? error.message : String(error),
      rules: ['R1'],
    };
  }

  const limit = cfg.max_candidates + 1;

  // ── 窄窗查询：接口编码 + 状态 + 时间范围 ────────────────────────────────
  let rows: HisBusinessRecord[];
  try {
    rows = await source.queryCandidates({
      interface_code: event.interface_code,
      request_serial: event.request_serial,
      window_start: window.start,
      window_end: window.end,
      limit,
      statuses: cfg.allowed_statuses,
    });
  } catch (error) {
    // 查不成 ≠ 查不到：源不可用时不能把事件判成孤儿。
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      verdict: 'source_unavailable',
      candidates: [],
      window_start: window.start,
      window_end: window.end,
      reason: `HIS 只读视图不可用（${message}）；本次不做跨源对齐，事件转人工，不按「查无此单」处理`,
      rules: [ALIGN_RULES.CROSS_SOURCE_WINDOW],
    };
  }

  const narrow = rows
    .filter((row) => acceptable(row, event, cfg))
    .map((row) => toCandidate(row, gatewayMs, window, cfg))
    .filter((candidate): candidate is AlignedCandidate => candidate !== undefined)
    .filter((candidate) => candidate.in_window)
    .sort((a, b) => Math.abs(a.offset_ms) - Math.abs(b.offset_ms) || a.business_key.localeCompare(b.business_key));

  const truncated = narrow.length > cfg.max_candidates;
  const shown = truncated ? narrow.slice(0, cfg.max_candidates) : narrow;
  const gatewayKey = event.business_keys.length === 1 ? event.business_keys[0] : undefined;

  // ── 窗内唯一候选 ⇒ 已对齐 ─────────────────────────────────────────────
  if (narrow.length === 1) {
    const hit = shown[0] as AlignedCandidate;
    const driftNote = hit.drift_suspected
      ? `；HIS 与网关两套时钟相差 ${hit.offset_seconds} 秒，请人工核对后再进清单`
      : '';
    return {
      ...base,
      verdict: 'aligned',
      business_key: hit.business_key,
      candidates: shown,
      window_start: window.start,
      window_end: window.end,
      drift_ms: hit.drift_suspected ? hit.offset_ms : undefined,
      gateway_business_key: gatewayKey,
      gateway_confirmed: gatewayKey ? gatewayKey === hit.business_key : undefined,
      reason:
        `按时间窗 ±${cfg.window_minutes} 分钟在 HIS 只读视图命中唯一候选 ${hit.business_key}` +
        `（偏移 ${hit.offset_seconds} 秒）${driftNote}`,
      rules: [ALIGN_RULES.CROSS_SOURCE_WINDOW],
    };
  }

  // ── 窗内多主 ⇒ 歧义（超过上限的按截断处理并单独计数）──────────────────
  if (narrow.length >= 2) {
    const keys = narrow.map((candidate) => candidate.business_key);
    const overflow = truncated
      ? `，候选超过上限 ${cfg.max_candidates} 个（实际 ${narrow.length} 个），已按上限截断`
      : '';
    return {
      ...base,
      verdict: 'ambiguous',
      candidates: shown,
      window_start: window.start,
      window_end: window.end,
      truncated,
      gateway_business_key: gatewayKey,
      reason:
        `时间窗 ±${cfg.window_minutes} 分钟内命中 ${narrow.length} 个候选业务单据` +
        `（${keys.join('、')}）${overflow}；多主不自动收敛，转人工判读`,
      rules: [ALIGN_RULES.CROSS_SOURCE_WINDOW, ALIGN_RULES.MULTI_OWNER],
    };
  }

  // ── 窄窗为空 ⇒ 宽窗探测，区分「真孤儿」与「时钟漂移」──────────────────
  const wideHalf = (cfg.window_seconds + cfg.drift_tolerance_seconds) * 1000;
  const wideStart = gatewayMs - wideHalf;
  const wideEnd = gatewayMs + wideHalf;
  const wideWindow: TimeWindow = {
    start: formatHospitalLocalIso(wideStart),
    end: formatHospitalLocalIso(wideEnd),
    start_ms: wideStart,
    end_ms: wideEnd,
  };

  let wideRows: HisBusinessRecord[] = [];
  try {
    wideRows = await source.queryCandidates({
      interface_code: event.interface_code,
      request_serial: event.request_serial,
      window_start: wideWindow.start,
      window_end: wideWindow.end,
      limit,
      statuses: cfg.allowed_statuses,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      verdict: 'source_unavailable',
      candidates: [],
      window_start: window.start,
      window_end: window.end,
      reason: `HIS 只读视图不可用（${message}）；宽窗探测失败，事件转人工，不按「查无此单」处理`,
      rules: [ALIGN_RULES.CROSS_SOURCE_WINDOW],
    };
  }

  const nearMiss = wideRows
    .filter((row) => acceptable(row, event, cfg))
    // in_window 一律按**窄窗**判定：宽窗带里的行对不上窄窗才算「近邻」。
    .map((row) => toCandidate(row, gatewayMs, window, cfg))
    .filter((candidate): candidate is AlignedCandidate => candidate !== undefined)
    .filter((candidate) => !candidate.in_window)
    .sort((a, b) => Math.abs(a.offset_ms) - Math.abs(b.offset_ms) || a.business_key.localeCompare(b.business_key));

  if (nearMiss.length > 0) {
    const nearest = nearMiss[0] as AlignedCandidate;
    return {
      ...base,
      verdict: 'clock_drift',
      candidates: nearMiss,
      window_start: window.start,
      window_end: window.end,
      drift_ms: nearest.offset_ms,
      gateway_business_key: gatewayKey,
      reason:
        `窄窗 ±${cfg.window_minutes} 分钟内无候选，但放宽到 ±${cfg.window_seconds + cfg.drift_tolerance_seconds} 秒` +
        `后命中 ${nearMiss.length} 个近邻单据（最近 ${nearest.business_key}，相差 ${nearest.offset_seconds} 秒）；` +
        `判定为两套时钟漂移，不直接判孤儿，转人工核对`,
      rules: [ALIGN_RULES.CROSS_SOURCE_WINDOW, ALIGN_RULES.CLOCK_DRIFT_TOLERANCE],
    };
  }

  // ── 宽窗也没有 ⇒ 真孤儿：只计数，不产出影响面结论 ─────────────────────
  return {
    ...base,
    verdict: 'orphan',
    candidates: [],
    window_start: window.start,
    window_end: window.end,
    gateway_business_key: gatewayKey,
    reason:
      `HIS 只读视图在 ±${cfg.window_seconds + cfg.drift_tolerance_seconds} 秒内查不到对应业务单据；` +
      `无主事件只计数，不产出影响面结论`,
    rules: [ALIGN_RULES.CROSS_SOURCE_WINDOW],
  };
}

/**
 * 批量对齐。
 *
 * 逐条**串行**执行：同一批事件的判定顺序要稳定可复现，
 * 界面上的「待人工」清单顺序不能随机器负载跳动。
 *
 * @param events 待对齐事件
 * @param source HIS 只读视图来源
 * @param config 对齐配置
 */
export async function alignEvents(
  events: readonly FailureEvent[],
  source: HisBusinessSource,
  config: AlignConfig = {},
): Promise<AlignBatch> {
  const results: AlignResult[] = [];
  const manual_review: AlignReviewItem[] = [];
  const alerts: AlignAlert[] = [];

  for (const event of events) {
    const result = await alignEvent(event, source, config);
    results.push(result);

    if (result.verdict === 'aligned') continue;

    const candidateKeys = result.candidates.map((candidate) => candidate.business_key);
    manual_review.push({
      event_fp: result.event_fp,
      occurred_at: result.occurred_at,
      interface_code: result.interface_code,
      request_serial: result.request_serial,
      verdict: result.verdict,
      reason: result.reason,
      candidate_keys: candidateKeys,
      evidence_locators: result.candidates.map((candidate) => candidate.evidence_ref.locator),
      drift_ms: result.drift_ms,
    });

    const code =
      result.verdict === 'ambiguous'
        ? ALIGN_ALERT_CODES.MULTI_OWNER
        : result.verdict === 'clock_drift'
          ? ALIGN_ALERT_CODES.CLOCK_DRIFT
          : result.verdict === 'source_unavailable'
            ? ALIGN_ALERT_CODES.SOURCE_UNAVAILABLE
            : ALIGN_ALERT_CODES.NO_CANDIDATE;
    alerts.push({
      level: 'warn',
      code,
      message: result.reason,
      event_fp: result.event_fp,
      occurred_at: result.occurred_at,
    });
  }

  const counters: AlignCounters = {
    total: results.length,
    aligned: results.filter((item) => item.verdict === 'aligned').length,
    ambiguous: results.filter((item) => item.verdict === 'ambiguous').length,
    orphan: results.filter((item) => item.verdict === 'orphan').length,
    clock_drift: results.filter((item) => item.verdict === 'clock_drift').length,
    source_unavailable: results.filter((item) => item.verdict === 'source_unavailable').length,
    reject: results.filter((item) => item.verdict === 'reject').length,
    candidates: results.reduce((sum, item) => sum + item.candidates.length, 0),
    truncated: results.filter((item) => item.truncated === true).length,
  };

  return { results, counters, manual_review, alerts };
}
