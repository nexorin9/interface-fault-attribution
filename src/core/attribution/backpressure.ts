/**
 * 有界入站缓冲（归属索引引擎④ · 任务 9）。
 *
 * 取数有三个来源：网关日志投递目录、HIS 只读视图、院内 ITSM 工单历史。
 * 三个源的到达速度差得很远 —— 网关夜间批量失败一次能压进来几千条，
 * HIS 只读视图可能几十秒才回一次。**一个慢源不该把快源一起拖住**，
 * 所以缓冲是**按源分开的有界队列**，而不是一条公共队列。
 *
 * ── 三条硬规则 ────────────────────────────────────────────────────────
 *
 * 1. **有界**：每个源的缓冲容量固定（可配）。容量满了以后**背压**，不扩容。
 * 2. **宁慢不丢**：证据行丢了就是台账上的一个洞，事后没人说得清那次失败到底
 *    有没有影响到哪张单。所以等待超时以后，溢出项**落盘为待处理项**，
 *    绝不静默丢弃 —— `dropped` 这个计数**恒为 0**，而且是**算出来的**：
 *    `dropped = 入队 - 出队 - 当前水位 - 溢出落盘`，任何一条漏掉的路径都会让它变成正数。
 * 3. **慢源只变慢**：慢源的积压只压它自己；快源的入队与出队不因为慢源而等待。
 *
 * ── 与参考实现的语义对应（任务 9 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs` L43-48
 *
 * ```rust
 * /// Inbound frames buffered per session before the router applies backpressure.
 * ///
 * /// Bounded rather than lossy on purpose: a dropped frame is a hole in a
 * /// session's transcript, so a session that cannot keep up slows the router
 * /// instead of losing history.
 * const SESSION_INBOUND_BUFFER: usize = 1028;
 * ```
 *
 * 三处语义被搬进医院产品：
 *
 * 1. **「per session」⇒ 按源分队列**。源产品是「每个会话一条有界缓冲」，
 *    融合后是「每个数据源一条有界缓冲」—— 慢的 HIS 视图不会堵住快的网关日志。
 * 2. **「bounded rather than lossy」⇒ 溢出落盘不丢弃**。源产品宁可让路由变慢，
 *    融合后宁可把溢出项落成待处理项，也不让证据行凭空消失。
 * 3. **容量 1028 ⇒ 默认容量沿用同一量级**。1028 这个数不是 2 的幂，
 *    是源实现刻意挑的；本产品默认容量取同一量级，可配。
 */

/** 已知数据源标签。 */
export const SOURCE_LABELS = {
  /** 网关日志投递目录。 */
  GATEWAY_LOG: 'gateway-log',
  /** HIS 只读视图。 */
  HIS_VIEW: 'his-view',
  /** 院内 ITSM 工单历史。 */
  ITSM_TICKET: 'itsm-ticket',
} as const;

/** 入站载荷：能被序列化成 JSON 的普通对象。 */
export type InboundPayload = Record<string, unknown>;

/**
 * 载荷的类型约束。
 *
 * 用 `object` 而不是 `Record<string, unknown>`：接口类型（interface）
 * 在 TypeScript 里不带隐式索引签名，不能直接赋给 `Record<string, unknown>`，
 * 而网关记录这类载荷本来就是接口声明的。
 */
export type InboundObject = object;

/** 背压配置。 */
export interface BackpressureConfig {
  /** 每个来源的入站缓冲容量（有界）。 */
  capacity: number;
  /** 队列满时的最长等待（毫秒）；超时后落盘为待处理项。 */
  wait_timeout_ms: number;
  /** 等待时的轮询间隔（毫秒）。 */
  poll_interval_ms: number;
}

/**
 * 默认配置。
 *
 * 容量 1028 与参考实现的 `SESSION_INBOUND_BUFFER` 同量级；
 * 等待上限 2 秒 —— 超过这个时间说明下游真的卡住了，溢出项落盘等人捞，
 * 比让界面一直转圈更诚实。
 */
export const DEFAULT_BACKPRESSURE_CONFIG: BackpressureConfig = {
  capacity: 1028,
  wait_timeout_ms: 2000,
  poll_interval_ms: 5,
};

/** 背压溢出原因码。 */
export const PENDING_REASONS = {
  /** 队列满且等待超时 ⇒ 落盘为待处理项。 */
  BACKPRESSURE_TIMEOUT: 'BACKPRESSURE_TIMEOUT',
} as const;

/** 入站项。 */
export interface InboundItem<T extends InboundObject = InboundPayload> {
  /** 数据源标签。 */
  source: string;
  /** 载荷。 */
  payload: T;
  /** 入队时刻（epoch 毫秒）。 */
  enqueued_at: number;
  /** 全局递增序号，保证同源出队顺序稳定。 */
  seq: number;
}

/** 入队结果。 */
export type OfferOutcome =
  | {
      /** 已进入有界缓冲。 */
      status: 'accepted';
      /** 本次入队因队列满而等待的毫秒数。 */
      wait_ms: number;
      /** 入队后的当前水位。 */
      depth: number;
    }
  | {
      /** 等待超时，已落盘为待处理项（**没有丢**）。 */
      status: 'spilled';
      /** 等待的毫秒数。 */
      wait_ms: number;
      /** 入队时的当前水位。 */
      depth: number;
      /** 待处理项 id。 */
      pending_id: number;
    };

/** 单个来源的排队计量。 */
export interface SourceQueueMetrics {
  source: string;
  capacity: number;
  /** 当前水位。 */
  depth: number;
  /** 峰值水位。 */
  peak_depth: number;
  /** 投进这个源的总条数（含落盘溢出的）。 */
  enqueued: number;
  /** 已出队的条数。 */
  dequeued: number;
  /** 落盘待处理的条数。 */
  spilled: number;
  /**
   * 丢弃条数 —— **恒为 0**。
   *
   * 这不是计数器而是**算式**：`入队 - 出队 - 当前水位 - 溢出落盘`。
   * 任何一条漏掉证据的路径都会让这个数变成正数，因此它是一条**可核验的不变量**，
   * 而不是一句承诺。
   */
  dropped: number;
  /** 因队列满而等待过的次数。 */
  blocked: number;
  /** 出队侧排队时延累计（毫秒）：项在缓冲里待了多久。 */
  wait_total_ms: number;
  /** 出队侧排队时延峰值（毫秒）。 */
  wait_max_ms: number;
  /** 出队侧平均排队时延（毫秒）。 */
  wait_avg_ms: number;
  /** 入队侧因队列满而等待的累计毫秒数。 */
  offer_wait_total_ms: number;
}

/** 全局计量。 */
export interface BackpressureMetrics {
  /** 每源容量。 */
  capacity: number;
  /** 当前总水位。 */
  depth: number;
  /** 总丢弃数（恒为 0）。 */
  dropped: number;
  /** 总溢出落盘数。 */
  spilled: number;
  /** 按来源分桶。 */
  by_source: Record<string, SourceQueueMetrics>;
}

/** 待处理项落盘接口（由台账实现）。 */
export interface PendingIngestSink {
  /**
   * 把溢出项落盘。
   *
   * @param input 待处理项
   * @returns 待处理项 id
   */
  enqueuePendingIngest(input: {
    source: string;
    payload: string;
    reason_code: string;
    enqueued_at: string;
  }): number;
}

/** 运行指标写入接口（由台账实现）。 */
export interface MetricsSink {
  /** 写一条运行指标。 */
  writeRuntimeMetric(record: {
    metric_key: string;
    source: string;
    metric_value: number;
    recorded_at: string;
  }): void;
}

/**
 * 内存版待处理项落盘（测试与无台账场景用）。
 *
 * 落盘不了也**不丢**：东西留在这里，等有台账时再搬过去。
 */
export class InMemoryPendingSink implements PendingIngestSink {
  private readonly items: Array<{
    id: number;
    source: string;
    payload: string;
    reason_code: string;
    enqueued_at: string;
  }> = [];

  private nextId = 1;

  enqueuePendingIngest(input: {
    source: string;
    payload: string;
    reason_code: string;
    enqueued_at: string;
  }): number {
    const id = this.nextId;
    this.nextId += 1;
    this.items.push({ id, ...input });
    return id;
  }

  /** 已落盘的待处理项。 */
  list(): ReadonlyArray<{
    id: number;
    source: string;
    payload: string;
    reason_code: string;
    enqueued_at: string;
  }> {
    return this.items;
  }
}

/** 运行指标键。 */
export const METRIC_KEYS = {
  /** 当前水位。 */
  DEPTH: 'queue.depth',
  /** 峰值水位。 */
  PEAK_DEPTH: 'queue.peak_depth',
  /** 出队侧平均排队时延（毫秒）。 */
  WAIT_AVG_MS: 'queue.wait_avg_ms',
  /** 出队侧排队时延峰值（毫秒）。 */
  WAIT_MAX_MS: 'queue.wait_max_ms',
  /** 因队列满而等待的次数。 */
  BLOCKED: 'queue.blocked',
  /** 丢弃条数（恒为 0）。 */
  DROPPED: 'queue.dropped',
  /** 溢出落盘条数。 */
  SPILLED: 'queue.spilled',
} as const;

/** 单个来源的有界缓冲。 */
interface SourceState<T extends InboundObject> {
  source: string;
  items: InboundItem<T>[];
  enqueued: number;
  dequeued: number;
  spilled: number;
  blocked: number;
  peak_depth: number;
  wait_total_ms: number;
  wait_max_ms: number;
  offer_wait_total_ms: number;
}

/** 协调器选项。 */
export interface BackpressureOptions {
  /** 背压配置；未给的项取默认值。 */
  config?: Partial<BackpressureConfig>;
  /** 溢出落盘去处；缺省用内存版（同样不丢）。 */
  pending?: PendingIngestSink;
  /** 运行指标去处；缺省不写。 */
  metrics?: MetricsSink;
  /** 时钟（epoch 毫秒），测试可注入。 */
  now?: () => number;
  /** 等待实现，测试可注入。 */
  sleep?: (ms: number) => Promise<void>;
}

/** 默认等待实现。 */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 有界入站缓冲协调器。
 *
 * 按来源分队列：每个源一条**有界**队列，慢源只压自己。
 */
export class BackpressureCoordinator<T extends InboundObject = InboundPayload> {
  readonly config: BackpressureConfig;

  private readonly states = new Map<string, SourceState<T>>();
  private readonly pending: PendingIngestSink;
  private readonly metrics?: MetricsSink;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private seq = 0;

  constructor(options: BackpressureOptions = {}) {
    this.config = { ...DEFAULT_BACKPRESSURE_CONFIG, ...(options.config ?? {}) };
    this.pending = options.pending ?? new InMemoryPendingSink();
    this.metrics = options.metrics;
    this.now = options.now ?? ((): number => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * 入队一项。
   *
   * 队列未满 ⇒ 直接进缓冲；队列已满 ⇒ **背压**等待（上限 `wait_timeout_ms`），
   * 等到空间就进缓冲，等不到就**落盘为待处理项**（绝不丢弃）。
   *
   * @param source 数据源标签
   * @param payload 载荷
   */
  async offer(source: string, payload: T): Promise<OfferOutcome> {
    const state = this.stateFor(source);
    const started = this.now();
    // 投进这个源的每一条都要有去向：进缓冲、落盘，或者（不该发生的）丢掉。
    state.enqueued += 1;
    let blocked = false;

    while (state.items.length >= this.config.capacity) {
      if (!blocked) {
        blocked = true;
        state.blocked += 1;
      }
      const elapsed = this.now() - started;
      const remaining = this.config.wait_timeout_ms - elapsed;
      if (remaining <= 0) {
        // ── 背压超时 ⇒ 落盘为待处理项（不丢证据）────────────────────────
        const pending_id = this.pending.enqueuePendingIngest({
          source,
          payload: serializePayload(payload),
          reason_code: PENDING_REASONS.BACKPRESSURE_TIMEOUT,
          enqueued_at: this.nowIso(),
        });
        state.spilled += 1;
        return {
          status: 'spilled',
          wait_ms: elapsed,
          depth: state.items.length,
          pending_id,
        };
      }
      await this.sleep(Math.min(this.config.poll_interval_ms, remaining));
    }

    const item: InboundItem<T> = {
      source,
      payload,
      enqueued_at: this.now(),
      seq: this.seq,
    };
    this.seq += 1;
    state.items.push(item);
    state.peak_depth = Math.max(state.peak_depth, state.items.length);
    state.offer_wait_total_ms += this.now() - started;
    return { status: 'accepted', wait_ms: this.now() - started, depth: state.items.length };
  }

  /**
   * 从某个源取一项（FIFO）。空队列返回 undefined。
   *
   * @param source 数据源标签
   */
  take(source: string): InboundItem<T> | undefined {
    const state = this.states.get(source);
    if (!state || state.items.length === 0) return undefined;
    const item = state.items.shift() as InboundItem<T>;
    state.dequeued += 1;
    const waited = Math.max(0, this.now() - item.enqueued_at);
    state.wait_total_ms += waited;
    state.wait_max_ms = Math.max(state.wait_max_ms, waited);
    return item;
  }

  /**
   * 从任一有货的源取一项（按入队序号取最早的）。
   *
   * 跨源取用序号而不是按源轮询，避免慢源把快源饿死。
   */
  takeAny(): InboundItem<T> | undefined {
    let best: InboundItem<T> | undefined;
    for (const state of this.states.values()) {
      const head = state.items[0];
      if (!head) continue;
      if (!best || head.seq < best.seq) best = head;
    }
    if (!best) return undefined;
    return this.take(best.source);
  }

  /** 某个源的当前水位。 */
  depth(source: string): number {
    return this.states.get(source)?.items.length ?? 0;
  }

  /** 计量快照（不落盘）。 */
  metricsSnapshot(): BackpressureMetrics {
    const by_source: Record<string, SourceQueueMetrics> = {};
    let depth = 0;
    let dropped = 0;
    let spilled = 0;
    for (const state of this.states.values()) {
      const sourceDropped = state.enqueued - state.dequeued - state.items.length - state.spilled;
      depth += state.items.length;
      dropped += sourceDropped;
      spilled += state.spilled;
      by_source[state.source] = {
        source: state.source,
        capacity: this.config.capacity,
        depth: state.items.length,
        peak_depth: state.peak_depth,
        enqueued: state.enqueued,
        dequeued: state.dequeued,
        spilled: state.spilled,
        dropped: sourceDropped,
        blocked: state.blocked,
        wait_total_ms: state.wait_total_ms,
        wait_max_ms: state.wait_max_ms,
        wait_avg_ms: state.dequeued > 0 ? Math.round(state.wait_total_ms / state.dequeued) : 0,
        offer_wait_total_ms: state.offer_wait_total_ms,
      };
    }
    return { capacity: this.config.capacity, depth, dropped, spilled, by_source };
  }

  /**
   * 计量快照**并写入运行指标**。
   *
   * 慢源的排队时延与峰值水位落到台账的 `runtime_metrics` 表，
   * 值班工程师看「哪个源在拖后腿」时读的就是这张表。
   */
  snapshot(): BackpressureMetrics {
    const snapshot = this.metricsSnapshot();
    if (!this.metrics) return snapshot;
    const recorded_at = this.nowIso();
    for (const metrics of Object.values(snapshot.by_source)) {
      this.metrics.writeRuntimeMetric({
        metric_key: METRIC_KEYS.DEPTH,
        source: metrics.source,
        metric_value: metrics.depth,
        recorded_at,
      });
      this.metrics.writeRuntimeMetric({
        metric_key: METRIC_KEYS.PEAK_DEPTH,
        source: metrics.source,
        metric_value: metrics.peak_depth,
        recorded_at,
      });
      this.metrics.writeRuntimeMetric({
        metric_key: METRIC_KEYS.WAIT_AVG_MS,
        source: metrics.source,
        metric_value: metrics.wait_avg_ms,
        recorded_at,
      });
      this.metrics.writeRuntimeMetric({
        metric_key: METRIC_KEYS.WAIT_MAX_MS,
        source: metrics.source,
        metric_value: metrics.wait_max_ms,
        recorded_at,
      });
      this.metrics.writeRuntimeMetric({
        metric_key: METRIC_KEYS.BLOCKED,
        source: metrics.source,
        metric_value: metrics.blocked,
        recorded_at,
      });
      this.metrics.writeRuntimeMetric({
        metric_key: METRIC_KEYS.DROPPED,
        source: metrics.source,
        metric_value: metrics.dropped,
        recorded_at,
      });
      this.metrics.writeRuntimeMetric({
        metric_key: METRIC_KEYS.SPILLED,
        source: metrics.source,
        metric_value: metrics.spilled,
        recorded_at,
      });
    }
    return snapshot;
  }

  /** 取出（或新建）某个源的状态。 */
  private stateFor(source: string): SourceState<T> {
    let state = this.states.get(source);
    if (!state) {
      state = {
        source,
        items: [],
        enqueued: 0,
        dequeued: 0,
        spilled: 0,
        blocked: 0,
        peak_depth: 0,
        wait_total_ms: 0,
        wait_max_ms: 0,
        offer_wait_total_ms: 0,
      };
      this.states.set(source, state);
    }
    return state;
  }

  /** 当前时刻的 ISO 串。 */
  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }
}

/**
 * 把载荷序列化成 JSON 字符串。
 *
 * 序列化失败**不能**让 offer 抛错 —— 抛错等于把这一项丢在门口。
 * 因此失败时落一个带错误说明的占位载荷，东西仍在，只是要人工看。
 */
function serializePayload(payload: InboundObject): string {
  try {
    return JSON.stringify(payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return JSON.stringify({ __serialization_error__: message });
  }
}
