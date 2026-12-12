import type { ImpactDatasetSource } from '../core/impact-dataset.ts';
import {
  buildRuntimeStatus,
  type QueueStatus,
  type RuntimeStatus,
  type WatcherState,
  type WatcherStatus,
} from '../core/runtime-status.ts';

/**
 * 运行态提供器：主进程侧**唯一**改运行态的地方。
 *
 * ── 为什么单独一个类 ────────────────────────────────────────────────────
 *
 * 运行态会被三处读：托盘角标、状态条、IPC 通道。
 * 如果三处各自维护一份计数，就会出现「角标说 3 条、状态条说 5 条」。
 * 所以这里收口：**只有本类能改**，读的人拿到的都是同一份快照。
 *
 * 不 import electron：这样它能在 node 里直接测（托盘与状态条的口径一致性
 * 靠单测守住，不靠人眼）。
 */

/** 事件入队的一次记录。 */
export interface BatchNote {
  /** 本次排到工作的文件条数。 */
  files: number;
  /** 本次新增的失败记录条数。 */
  records: number;
  /** 发生时刻（ISO 字符串）。 */
  at: string;
}

/** 运行态提供器。 */
export class RuntimeStatusProvider {
  private watcher: WatcherStatus = {
    state: 'unconfigured',
    dir: null,
    batches: 0,
    records: 0,
    warnings: 0,
    errors: 0,
    last_batch_at: null,
    last_error: null,
  };

  private queue: QueueStatus = { pending: 0, capacity: 0, dropped: 0 };

  private lastAttributionAt: string | null = null;

  /** 用户还没看过的新失败事件数（托盘角标就是它）。 */
  private unseenEvents = 0;

  /** 待人工条数（孤儿 + 歧义 + 拒判 + 降级）。 */
  private pendingManual = 0;

  /** 程序是否常驻托盘（关窗口不退出）。 */
  private resident = false;

  /** 标程序是否常驻托盘。 */
  setResident(resident: boolean): void {
    this.resident = resident;
  }

  /** 记一次投递目录事件（一次文件事件 = 一条工作）。 */
  noteBatch(note: BatchNote): void {
    this.watcher.batches += note.files;
    this.watcher.records += note.records;
    this.watcher.last_batch_at = note.at;
    if (this.watcher.state === 'unconfigured' || this.watcher.state === 'stopped') {
      this.watcher.state = 'listening';
    }
  }

  /** 记一次告警（脏行、读失败等）。 */
  noteWarning(message?: string): void {
    this.watcher.warnings += 1;
    if (message !== undefined && this.watcher.last_error === null) {
      this.watcher.last_error = message;
    }
  }

  /** 记一次错误：监听状态转异常，并把原因摆到界面上。 */
  noteError(message: string): void {
    this.watcher.errors += 1;
    this.watcher.last_error = message;
    this.watcher.state = 'error';
  }

  /** 改监听状态（启动 / 停止）。 */
  setWatcherState(state: WatcherState, dir?: string | null): void {
    this.watcher.state = state;
    if (dir !== undefined) this.watcher.dir = dir;
  }

  /** 设置投递目录路径。 */
  setWatcherDir(dir: string | null): void {
    this.watcher.dir = dir;
  }

  /** 改队列水位。 */
  setQueue(queue: Partial<QueueStatus>): void {
    this.queue = {
      pending: Math.max(0, queue.pending ?? this.queue.pending),
      capacity: Math.max(0, queue.capacity ?? this.queue.capacity),
      dropped: Math.max(0, queue.dropped ?? this.queue.dropped),
    };
  }

  /**
   * 记一次归因完成。
   *
   * @param count 本次归因出的失败事件条数
   * @param at 完成时刻
   */
  noteAttribution(count: number, at: string): void {
    this.lastAttributionAt = at;
    if (count > 0) this.unseenEvents += count;
  }

  /** 改待人工条数。 */
  setPendingManual(count: number): void {
    this.pendingManual = Math.max(0, count);
  }

  /** 用户看过窗口了：未读事件清零（角标消失）。 */
  markSeen(): void {
    this.unseenEvents = 0;
  }

  /** 用户还没看过的新事件数。 */
  getUnseenEvents(): number {
    return this.unseenEvents;
  }

  /** 待人工条数。 */
  getPendingManual(): number {
    return this.pendingManual;
  }

  /** 取一份运行态快照。 */
  getStatus(sources: ImpactDatasetSource[] = []): RuntimeStatus {
    return buildRuntimeStatus({
      watcher: { ...this.watcher },
      queue: { ...this.queue },
      last_attribution_at: this.lastAttributionAt,
      sources,
      resident: this.resident,
    });
  }
}
