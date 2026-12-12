/**
 * 渲染层取数：一次把影响面数据包拿回来。
 *
 * ── 两条路，一份数据 ────────────────────────────────────────────────────
 *
 * | 环境 | 走哪条路 | 数据来源 |
 * |---|---|---|
 * | 桌面程序（Electron） | `window.attributionBridge.listImpact()`（IPC） | 主进程直接读本机台账 |
 * | 浏览器 / 截图台架 | `fetch('./impact-view.json')` | 台账的**同一份**数据快照 |
 *
 * 两条路拿到的都是**同一批行**（界面与导出 CSV 逐字段同值），
 * 差别只在于谁去开 SQLite。台架那条路存在的意义是：
 * 界面截图必须拍到**真数据**，不能是手写的假样例。
 *
 * 两条路都失败时返回 `ok: false` + **可执行的排查提示**，
 * 界面据此显示错态 —— 不给一张空白页。
 */
import type { ImpactDataset } from '../core/impact-dataset.ts';
import type { RuntimeStatus } from '../core/runtime-status.ts';
import type { ErrorCodeDictionary } from '../core/error-codes.ts';

/** 取数结果。 */
export interface ImpactLoadResult {
  /** 是否取到 */
  ok: boolean;
  /** 数据包（取到时才有） */
  dataset?: ImpactDataset;
  /** 失败原因（取不到时才有，写给人看） */
  error?: string;
  /** 走的是哪条路（界面显示用） */
  channel?: 'ipc' | 'snapshot';
}

/** 运行态取数结果。 */
export interface RuntimeStatusLoadResult {
  /** 是否取到 */
  ok: boolean;
  /** 运行态快照（取到时才有） */
  status?: RuntimeStatus;
  /** 失败原因（取不到时才有，写给人看） */
  error?: string;
}

/** 错误码字典取数结果。 */
export interface ErrorCodesLoadResult {
  /** 是否取到 */
  ok: boolean;
  /** 字典（取到时才有） */
  dictionary?: ErrorCodeDictionary;
  /** 失败原因（取不到时才有，写给人看） */
  error?: string;
  /** 走的是哪条路（界面显示用） */
  channel?: 'ipc' | 'static';
}

/** preload 暴露的窄通道（Electron 环境下才有）。 */
export interface AttributionBridge {
  listImpact(): Promise<ImpactLoadResult>;
  /** 运行态快照（只读）：投递目录 / 队列深度 / 三源可用性 / 最近归因。 */
  listRuntimeStatus(): Promise<RuntimeStatusLoadResult>;
  /** 托盘「查看待人工」⇒ 切到待人工筛选；返回退订函数。 */
  onFocusPending(handler: () => void): () => void;
  /** 托盘「立即归因」跑完 ⇒ 重新取数；返回退订函数。 */
  onRefresh(handler: () => void): () => void;
  /**
   * 提交一张结论单（**唯一写通道**）。
   *
   * 渲染层只递「事件指纹 + 逐条表态 + 确认人」；
   * 放行判定、出站与状态推进在主进程做（`src/main/submit.ts`）。
   */
  submitConclusion(request: {
    event_fp: string;
    selection: { business_key: string; decision: string }[];
    confirmed_by: string;
    conclusion?: string;
    suggested_action?: string;
  }): Promise<DesktopSubmitView>;
  /**
   * 错误码字典（**只读**，任务 42）。
   *
   * 界面拿它把一个码翻成「什么意思 + 怎么修」——
   * 与 CLI 读的是**同一份** `data/error-codes.json`。
   */
  listErrorCodes?(): Promise<ErrorCodesLoadResult>;
}

/** 提交结局（与主进程 `DesktopSubmitResult` 同形，渲染层只读这几项）。 */
export interface DesktopSubmitView {
  ok: boolean;
  code?: string;
  message: string;
  status?: string;
  ticket_id?: string;
  submitted_at?: string;
  state?: string;
  allowed?: string[];
  excluded?: string[];
  requires_re_review?: boolean;
  outbound_calls?: number;
  error_code?: string;
}

declare global {
  interface Window {
    attributionBridge?: AttributionBridge;
  }
}

/** 浏览器台架下的快照文件名（由 `scripts/shoot-ui.ts` 从真台账生成）。 */
export const SNAPSHOT_FILE = 'impact-view.json';

/** 浏览器台架下的错误码字典文件名（由 `scripts/shoot-ui.ts` 从项目里拷过去）。 */
export const ERROR_CODES_FILE = 'error-codes.json';

/**
 * 读一次影响面数据包。
 *
 * 桌面程序优先走 IPC；没有 IPC（浏览器台架）就退回快照文件。
 */
export async function loadImpactDataset(): Promise<ImpactLoadResult> {
  const bridge = typeof window === 'undefined' ? undefined : window.attributionBridge;
  if (bridge) {
    try {
      const result = await bridge.listImpact();
      if (result.ok && result.dataset) return { ...result, channel: 'ipc' };
      return {
        ok: false,
        channel: 'ipc',
        error:
          result.error ??
          '主进程读取归因台账失败。请确认 data/attribution.sqlite 存在且当前用户可读写。',
      };
    } catch (error) {
      return {
        ok: false,
        channel: 'ipc',
        error: `IPC 通道异常：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return { ok: false, error: '当前环境没有可用的取数通道（既无 IPC 也无 fetch）。' };
  }

  try {
    const response = await fetch(`./${SNAPSHOT_FILE}`, { cache: 'no-store' });
    if (!response.ok) {
      return {
        ok: false,
        channel: 'snapshot',
        error: `读不到影响面快照（HTTP ${response.status}）。先跑 npm run slice 生成台账，再跑 npm run gallery 重建快照。`,
      };
    }
    const dataset = (await response.json()) as ImpactDataset;
    if (!dataset || !Array.isArray(dataset.rows)) {
      return { ok: false, channel: 'snapshot', error: '影响面快照结构不对（缺 rows 数组）。' };
    }
    return { ok: true, dataset, channel: 'snapshot' };
  } catch (error) {
    return {
      ok: false,
      channel: 'snapshot',
      error: `读影响面快照失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * 读一次运行态快照（底部状态条用）。
 *
 * 与影响面数据包不同：这一条**只有桌面程序有**（浏览器台架没有后台进程），
 * 所以取不到时如实说「没有运行态通道」，界面显示「不可用」——
 * 不拿台账里的旧数据冒充后台心跳。
 */
export async function loadRuntimeStatus(): Promise<RuntimeStatusLoadResult> {
  const bridge = typeof window === 'undefined' ? undefined : window.attributionBridge;
  if (!bridge || typeof bridge.listRuntimeStatus !== 'function') {
    return {
      ok: false,
      error: '快照查看模式：后台监听状态不可见（运行态通道不存在），请在桌面程序里查看。',
    };
  }
  try {
    const result = await bridge.listRuntimeStatus();
    if (result.ok && result.status) return { ok: true, status: result.status };
    return {
      ok: false,
      error: result.error ?? '主进程未提供运行态快照。',
    };
  } catch (error) {
    return {
      ok: false,
      error: `运行态通道异常：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * 读一次错误码字典。
 *
 * 桌面程序走 IPC（主进程读 `data/error-codes.json`）；
 * 浏览器台架退到静态文件（`scripts/shoot-ui.ts` 从项目里拷过去的那一份）。
 *
 * 两条路读的是**同一份**字典 —— 界面与 CLI 不会对同一个码给出两种说法。
 */
export async function loadErrorCodeDictionary(): Promise<ErrorCodesLoadResult> {
  const bridge = typeof window === 'undefined' ? undefined : window.attributionBridge;
  if (bridge && typeof bridge.listErrorCodes === 'function') {
    try {
      const result = await bridge.listErrorCodes();
      if (result.ok && result.dictionary) {
        return { ok: true, dictionary: result.dictionary, channel: 'ipc' };
      }
      return {
        ok: false,
        channel: 'ipc',
        error: result.error ?? '主进程未提供错误码字典。',
      };
    } catch (error) {
      return {
        ok: false,
        channel: 'ipc',
        error: `错误码字典通道异常：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return { ok: false, error: '当前环境没有可用的取数通道（既无 IPC 也无 fetch）。' };
  }

  try {
    const response = await fetch(`./${ERROR_CODES_FILE}`, { cache: 'no-store' });
    if (!response.ok) {
      return {
        ok: false,
        channel: 'static',
        error: `读不到错误码字典（HTTP ${response.status}）。请在桌面程序里查看，或先跑 npm run gallery 重建静态资源。`,
      };
    }
    const dictionary = (await response.json()) as ErrorCodeDictionary;
    if (!dictionary || !Array.isArray(dictionary.codes)) {
      return { ok: false, channel: 'static', error: '错误码字典结构不对（缺 codes 数组）。' };
    }
    return { ok: true, dictionary, channel: 'static' };
  } catch (error) {
    return {
      ok: false,
      channel: 'static',
      error: `读错误码字典失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
