import type { ImpactDatasetSource } from './impact-dataset.ts';

/**
 * 运行态状态：桌面常驻形态下的「心跳」。
 *
 * ── 为什么要有这一份 ────────────────────────────────────────────────────
 *
 * 本产品的形态是**桌面常驻小工具**：窗口不是唯一形态，程序挂在后台盯投递目录。
 * 那么值班工程师最先要回答的问题就不是「清单里有什么」，而是：
 *
 * | 问题 | 靠什么回答 |
 * |---|---|
 * | 程序还在听吗？ | watcher 状态 + 目录 |
 * | 有没有东西排着没处理？ | 队列深度（待处理 / 容量 / 丢弃） |
 * | 三个源通没通？ | 源可用性 |
 * | 上一次归因是什么时候？ | 最近归因时刻 |
 *
 * 这四个问题**必须有一处统一口径**，否则顶栏说「已接入」、底栏说「未配置」，
 * 值班工程师只能靠猜 —— 界面撒谎比缺信息贵得多。
 *
 * ── 边界纪律 ────────────────────────────────────────────────────────────
 *
 * 1. **只报看得见的事实**：`configured`（配了但没探活）与 `ready`（本机已就绪）
 *    是两回事，不能混成一个「已接入」。
 * 2. **丢弃数恒为 0**：有界缓冲溢出时落盘待处理项，不丢证据（见
 *    `src/core/attribution/backpressure.ts`）。这里把「丢弃」也显式摆出来，
 *    是为了让「恒为 0」这件事可被机检，而不是靠嘴说。
 * 3. **不含患者可识别明细**：这里只有计数、路径与时刻。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕 · 任务 39）────────────────
 *
 * 参考实现：`github_ref/macro/crates/coding_agent_worker/src/runtime.rs`
 * L1-5 —— 「The daemon's **persistent connection** to the harness service and
 * the ACP process behind it. Connecting when the daemon starts lets the
 * service **probe** models before the first agent is created. **One
 * connection carries every session** of every agent bound to this harness.」
 * L29-36 —— `Runtime { connected: watch::Receiver<bool>, … }`：
 * **常驻连接自带一个「活着没有」的状态位**，状态位与后台同生共死，
 * 不另开一条查询通道。
 *
 * 融合后：桌面程序就是那个常驻连接（`src/main/desktop-runtime.ts` 盯投递目录），
 * `RuntimeStatusProvider` 就是那个状态位 —— watcher 状态与后台同生共死，
 * 托盘角标与底部状态条取**同一份**快照，不另开查询口子。
 */

/** 投递目录监听状态。 */
export type WatcherState = 'unconfigured' | 'listening' | 'error' | 'stopped';

/** 监听状态 → 中文短名（状态不靠颜色单打独斗，文字本身就是承载）。 */
export const WATCHER_STATE_LABEL: Record<WatcherState, string> = {
  unconfigured: '未配置',
  listening: '监听中',
  error: '监听异常',
  stopped: '已停止',
};

/** 投递目录监听状态。 */
export interface WatcherStatus {
  /** 当前状态。 */
  state: WatcherState;
  /** 投递目录绝对路径；未配置时为 null。 */
  dir: string | null;
  /** 已排出去的工作条数（一次文件事件算一条）。 */
  batches: number;
  /** 已归因的失败记录条数。 */
  records: number;
  /** 告警条数（脏行、读失败等）。 */
  warnings: number;
  /** 出错次数。 */
  errors: number;
  /** 最近一次排到工作的时间。 */
  last_batch_at: string | null;
  /** 最近一次错误说明。 */
  last_error: string | null;
}

/** 后台队列状态。 */
export interface QueueStatus {
  /** 待处理条数（队列里还没归因完的记录 + 溢出落盘待捞的条数）。 */
  pending: number;
  /** 队列容量（有界缓冲上限）。 */
  capacity: number;
  /** 丢弃条数 —— 契约恒为 0（溢出落盘不丢）。 */
  dropped: number;
}

/** 运行态全量状态。 */
export interface RuntimeStatus {
  /** 投递目录监听状态。 */
  watcher: WatcherStatus;
  /** 后台队列状态。 */
  queue: QueueStatus;
  /** 最近一次归因完成时刻。 */
  last_attribution_at: string | null;
  /** 三个数据源可用性（顺序固定：网关日志 / HIS 只读视图 / 院内 ITSM）。 */
  sources: ImpactDatasetSource[];
  /** 程序是否常驻托盘（关窗口不退出的那种常驻）。 */
  resident: boolean;
}

/** 构造运行态状态时的输入（缺的项用默认值补齐）。 */
export interface RuntimeStatusInput {
  watcher?: Partial<WatcherStatus> | undefined;
  queue?: Partial<QueueStatus> | undefined;
  last_attribution_at?: string | null | undefined;
  sources?: ImpactDatasetSource[] | undefined;
  resident?: boolean | undefined;
}

/** 空运行态（程序刚起来、什么都还没发生时）。 */
export const EMPTY_RUNTIME_STATUS: RuntimeStatus = Object.freeze({
  watcher: Object.freeze({
    state: 'unconfigured' as WatcherState,
    dir: null,
    batches: 0,
    records: 0,
    warnings: 0,
    errors: 0,
    last_batch_at: null,
    last_error: null,
  }),
  queue: Object.freeze({ pending: 0, capacity: 0, dropped: 0 }),
  last_attribution_at: null,
  sources: Object.freeze([]) as unknown as ImpactDatasetSource[],
  resident: false,
});

/**
 * 构造一份运行态状态。
 *
 * 纯函数：输入给什么就拼什么，不读环境变量、不读文件系统 ——
 * 这样它在 node 里能直接测，主进程与 CLI 也能共用同一段口径。
 */
export function buildRuntimeStatus(input: RuntimeStatusInput = {}): RuntimeStatus {
  const watcher = input.watcher ?? {};
  const queue = input.queue ?? {};
  return {
    watcher: {
      state: watcher.state ?? 'unconfigured',
      dir: watcher.dir ?? null,
      batches: watcher.batches ?? 0,
      records: watcher.records ?? 0,
      warnings: watcher.warnings ?? 0,
      errors: watcher.errors ?? 0,
      last_batch_at: watcher.last_batch_at ?? null,
      last_error: watcher.last_error ?? null,
    },
    queue: {
      pending: Math.max(0, queue.pending ?? 0),
      capacity: Math.max(0, queue.capacity ?? 0),
      dropped: Math.max(0, queue.dropped ?? 0),
    },
    last_attribution_at: input.last_attribution_at ?? null,
    sources: input.sources ?? [],
    resident: input.resident ?? false,
  };
}

/**
 * 运行态里需要**主动报警**的事。
 *
 * 正常运行时这一列是空的 —— 界面不需要为「一切正常」喊一声。
 */
export function runtimeStatusAlerts(status: RuntimeStatus): string[] {
  const alerts: string[] = [];
  if (status.watcher.state === 'error') {
    alerts.push(status.watcher.last_error ?? '投递目录监听异常');
  }
  if (status.watcher.state === 'unconfigured') {
    alerts.push('未配置网关日志投递目录，程序没有在监听任何东西');
  }
  if (status.queue.dropped > 0) {
    alerts.push(`队列丢弃 ${status.queue.dropped} 条（契约上应为 0，请查背压实现）`);
  }
  return alerts;
}

/**
 * 队列深度的中文说法。
 *
 * 例：`待处理 3 / 容量 1028`。
 */
export function describeQueue(queue: QueueStatus): string {
  if (queue.capacity === 0) return `待处理 ${queue.pending}`;
  return `待处理 ${queue.pending} / 容量 ${queue.capacity}`;
}
