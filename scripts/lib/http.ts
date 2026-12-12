/**
 * 极简 HTTP 取数封装（Node 内置 fetch，不引第三方依赖）。
 *
 * 为什么自己包一层而不是直接用 fetch：
 *   1. **超时要显式**：院内前置机、医保平台、GitHub 镜像三类对端的响应时间差别很大，
 *      一律挂 `AbortSignal.timeout`，避免一个挂死的连接把整轮数据准备拖住；
 *   2. **要重试**：镜像站点偶发 5xx / 连接重置是常态，重试次数与退避写死在这里，
 *      各取数路径行为一致；
 *   3. **失败要说人话**：错误对象里带 URL、HTTP 状态与失败阶段，
 *      写进 manifest 时不需要再猜「到底是超时还是 404」。
 */

/** 一次取数的结果。 */
export interface FetchOutcome {
  /** 是否成功拿到 2xx 响应体。 */
  ok: boolean;
  /** HTTP 状态码；网络层失败时为 0。 */
  status: number;
  /** 响应体字节。失败时为空。 */
  bytes: Buffer;
  /** 失败原因（成功时为空串）。 */
  error: string;
  /** 最终使用的 URL（跟随重定向后）。 */
  url: string;
  /** 实际耗时（毫秒）。 */
  elapsed_ms: number;
}

/** 取数参数。 */
export interface FetchOptions {
  /** 单次请求超时（毫秒），默认 30 秒。 */
  timeout_ms?: number;
  /** 失败重试次数（不含首次），默认 2 次。 */
  retries?: number;
  /** 退避基数（毫秒），第 n 次重试等待 base * 2^n。 */
  backoff_ms?: number;
  /** 请求头。 */
  headers?: Record<string, string>;
}

/**
 * 等待一段毫秒。
 *
 * @param ms 毫秒数
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 取一个 URL 的字节内容，带超时与重试。
 *
 * 重试策略：只对**网络层失败**与 **5xx / 429** 重试；
 * 4xx（404 / 403 / 401）重试没有意义，直接失败并把状态码如实带回。
 *
 * @param url 目标地址
 * @param options 取数参数
 */
export async function fetchBytes(url: string, options: FetchOptions = {}): Promise<FetchOutcome> {
  const timeoutMs = options.timeout_ms ?? 30_000;
  const retries = options.retries ?? 2;
  const backoffMs = options.backoff_ms ?? 800;
  let lastError = '未知错误';
  let lastStatus = 0;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const startedAt = Date.now();
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'interface-fault-attribution/data-prepare', ...(options.headers ?? {}) },
        redirect: 'follow',
      });
      const status = response.status;
      if (status >= 500 || status === 429) {
        lastStatus = status;
        lastError = `HTTP ${status}`;
        // 响应体必须消费掉，否则连接不会释放
        await response.arrayBuffer().catch(() => undefined);
        if (attempt < retries) {
          await sleep(backoffMs * 2 ** attempt);
          continue;
        }
        return { ok: false, status, bytes: Buffer.alloc(0), error: lastError, url, elapsed_ms: Date.now() - startedAt };
      }
      if (status < 200 || status >= 300) {
        await response.arrayBuffer().catch(() => undefined);
        return {
          ok: false,
          status,
          bytes: Buffer.alloc(0),
          error: `HTTP ${status}`,
          url,
          elapsed_ms: Date.now() - startedAt,
        };
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      return { ok: true, status, bytes: buffer, error: '', url, elapsed_ms: Date.now() - startedAt };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastStatus = 0;
      lastError = message;
      if (attempt < retries) {
        await sleep(backoffMs * 2 ** attempt);
        continue;
      }
    }
  }

  return {
    ok: false,
    status: lastStatus,
    bytes: Buffer.alloc(0),
    error: lastError,
    url,
    elapsed_ms: 0,
  };
}

/**
 * 并发跑一批任务，限制同时在飞的数量。
 *
 * 取数路径一次要拉几十上百个文件，串行会被每个文件的握手时间拖死；
 * 但也不能一次全开（对端会限流），所以用固定大小的工人池。
 *
 * @param items 待办列表
 * @param worker 单个任务的执行体
 * @param concurrency 并发上限
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  concurrency = 8,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runWorker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      const item = items[index] as T;
      results[index] = await worker(item, index);
    }
  };

  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, () => runWorker());
  await Promise.all(workers);
  return results;
}
