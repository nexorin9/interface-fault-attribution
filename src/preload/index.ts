import { contextBridge, ipcRenderer } from 'electron';

/**
 * 预加载：渲染层与主进程之间只留一条窄通道。
 *
 * 暴露的东西只有两样：
 *
 * 1. `desktopRuntime` —— 运行时信息（平台、版本），够顶部状态条显示；
 * 2. `attributionBridge` —— 影响面取数（只读）+ 确认派单提交（唯一写通道）。
 *
 * 纪律：
 *
 * - 不开「万能 API」口子 —— 渲染层能调的只有这两个方法；
 * - **写通道只递载荷，不递凭据** —— 令牌不出现在 IPC 报文里，
 *   出站由主进程用环境变量里的凭据去做；
 * - **界面点一下不等于派出一张单** —— 主进程还会再过一次人工确认闸门
 *   （逐条表态 + 状态指纹比对 + 降级二次拦截）；
 * - 不把 `ipcRenderer` 本身交出去（那等于把通道原样递给渲染层）。
 */
const runtime = {
  platform: process.platform,
  appVersion: process.env.npm_package_version ?? '0.0.0',
  electronVersion: process.versions.electron ?? '',
  nodeVersion: process.versions.node ?? '',
};

/**
 * 影响面取数（只读）+ 确认派单提交（唯一写通道）。
 *
 * 返回结构与渲染层的 `ImpactLoadResult` 一致（失败时给可执行的排查提示）。
 */
const attribution = {
  listImpact: (): Promise<{
    ok: boolean;
    dataset?: unknown;
    error?: string;
  }> => ipcRenderer.invoke('attribution:list-impact'),
  /** 运行态快照（只读）：投递目录 / 队列深度 / 三源可用性 / 最近归因。 */
  listRuntimeStatus: (): Promise<{
    ok: boolean;
    status?: unknown;
    error?: string;
  }> => ipcRenderer.invoke('attribution:runtime-status'),
  /**
   * 托盘「查看待人工」⇒ 渲染层切到待人工筛选。
   *
   * 返回退订函数（组件卸载时调用），免得监听器越挂越多。
   */
  onFocusPending: (handler: () => void): (() => void) => {
    const listener = (): void => handler();
    ipcRenderer.on('attribution:focus-pending', listener);
    return () => {
      ipcRenderer.removeListener('attribution:focus-pending', listener);
    };
  },
  /**
   * 托盘「立即归因」跑完 ⇒ 渲染层重新取数。
   *
   * 同样返回退订函数。
   */
  onRefresh: (handler: () => void): (() => void) => {
    const listener = (): void => handler();
    ipcRenderer.on('attribution:refresh', listener);
    return () => {
      ipcRenderer.removeListener('attribution:refresh', listener);
    };
  },
  /** 提交一张结论单：只递「事件指纹 + 逐条表态 + 确认人」。 */
  submitConclusion: (request: {
    event_fp: string;
    selection: { business_key: string; decision: string }[];
    confirmed_by: string;
    conclusion?: string;
    suggested_action?: string;
  }): Promise<{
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
  }> => ipcRenderer.invoke('attribution:submit', request),
  /**
   * 错误码字典（只读，任务 42）。
   *
   * 界面拿它把一个码（如 `MODEL_TIMEOUT`）翻成「什么意思 + 怎么修」。
   * 字典在主进程读，渲染层不碰文件系统。
   */
  listErrorCodes: (): Promise<{
    ok: boolean;
    dictionary?: unknown;
    error?: string;
  }> => ipcRenderer.invoke('attribution:error-codes'),
};

contextBridge.exposeInMainWorld('desktopRuntime', runtime);
contextBridge.exposeInMainWorld('attributionBridge', attribution);

export type DesktopRuntime = typeof runtime;
export type AttributionBridge = typeof attribution;
