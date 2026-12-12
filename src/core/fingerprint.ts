import { createHash } from 'node:crypto';
import {
  UNKNOWN_INTERFACE_REASON,
  type InterfaceRegistry,
} from './fingerprint/interface-registry.ts';
import { normalizeErrorCode } from './fingerprint/normalize.ts';

/**
 * 事件指纹（event_fp）——本产品的**幂等键**。
 *
 * 公式（spec.md §2.2）：
 *   event_fp = hash(interface_code, request_serial, 归一化错误码, 时间窗桶)
 *
 * 同参两次计算必须相等；不同时间窗桶必须不等；仅错误码大小写不同必须相等。
 * 哈希取 sha256 前 16 位十六进制，短到能贴进工单标题，又足以在单院规模下避免碰撞。
 *
 * ── 与参考实现的语义对应（任务 6 要求留痕）─────────────────────────────
 *
 * 参考实现：`crates/agent_session/src/domain/connection.rs` 的 `Routes::route()`。
 * 它在认领一帧应答时做的是 `self.requests.remove(id)` —— **期望值一次性消费**：
 * 一次请求只登记一个等待者，第一个应答把它取走，第二个应答就「无主」了
 * （`Routed::Orphan`，「a second answer to one request has no owner」）。
 *
 * 融合后的医院语义：一次失败调用（接口编码 + 请求流水号 + 归一化错误码 + 时间窗桶）
 * 只被认领一次。同一笔失败被重试多次、日志被重复投递、两个进程同时处理同一批日志，
 * 算出来的都是**同一个 `event_fp`**，走同一条归属边、写回时拿到**同一张工单**。
 * 第二个来认领的处理器拿到的不是「一个新事件」，而是「这个事件我已经处理过了」。
 */

/** 默认时间窗桶宽（秒）。跨桶即视为两次独立失败，不做跨桶合并。 */
export const DEFAULT_TIME_BUCKET_SECONDS = 60;

/** 错误码归一化规则表与函数从 `./fingerprint/normalize.ts` 导出，这里转出以便既有调用方继续用。 */
export {
  ERROR_CODE_SEMANTIC_MAP,
  NORMALIZE_RULES,
  describeErrorCodeNormalization,
  isSemanticCode,
  normalizeErrorCode,
} from './fingerprint/normalize.ts';
export type { NormalizeRule } from './fingerprint/normalize.ts';

/** 接口目录相关导出同样转出：调用方一般只认 `core/fingerprint` 这一个入口。 */
export {
  BUILTIN_INTERFACES,
  InterfaceRegistry,
  UNKNOWN_INTERFACE_REASON,
  normalizeInterfaceCode,
} from './fingerprint/interface-registry.ts';
export type {
  InterfaceEntry,
  InterfaceLookup,
  KnownInterface,
  RegistryLoadInfo,
  UnknownInterface,
} from './fingerprint/interface-registry.ts';

/**
 * 时间窗桶。occurred_at 解析失败时抛错——时间戳缺失的事件本就该拒判，
 * 不能悄悄落到某个桶里与别的失败混成一件事。
 */
export function timeBucketOf(occurred_at: string, bucketSeconds = DEFAULT_TIME_BUCKET_SECONDS): number {
  const ms = Date.parse(occurred_at);
  if (Number.isNaN(ms)) {
    throw new Error(`无法解析时间戳，无法计算时间窗桶: ${occurred_at}`);
  }
  if (!Number.isFinite(bucketSeconds) || bucketSeconds <= 0) {
    throw new Error(`时间窗桶宽非法: ${bucketSeconds}`);
  }
  return Math.floor(ms / 1000 / bucketSeconds);
}

/** 参与指纹计算的四个输入。 */
export interface EventFpInput {
  interface_code: string;
  request_serial?: string | undefined;
  error_code?: string | undefined;
  occurred_at: string;
}

/**
 * 指纹原材料。单独暴露是为了让「同参相等、异参不等」可被单测直接断言，
 * 也便于日志里打印「这条事件为什么会落到这个指纹」。
 */
export function eventFpMaterial(input: EventFpInput, bucketSeconds = DEFAULT_TIME_BUCKET_SECONDS): string {
  const code = normalizeErrorCode(input.error_code);
  const bucket = timeBucketOf(input.occurred_at, bucketSeconds);
  return `${input.interface_code}|${input.request_serial ?? ''}|${code}|${bucket}`;
}

/**
 * 计算事件指纹。
 *
 * @param input 接口编码 / 请求流水号 / 错误码 / 发生时间
 * @param bucketSeconds 时间窗桶宽，默认 60 秒
 */
export function computeEventFp(input: EventFpInput, bucketSeconds = DEFAULT_TIME_BUCKET_SECONDS): string {
  return createHash('sha256')
    .update(eventFpMaterial(input, bucketSeconds), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * 指纹的完整解释。界面上「为什么这条失败落到这个指纹」要能逐段展开给值班工程师看。
 */
export interface EventFpExplanation {
  /** 幂等键。 */
  event_fp: string;
  /** 参与哈希的原材料（`接口编码|流水号|归一化错误码|时间窗桶`）。 */
  material: string;
  /** 归一化后的错误码。 */
  normalized_error_code: string;
  /** 原始错误码。 */
  raw_error_code: string;
  /** 时间窗桶编号。 */
  time_bucket: number;
  /** 桶宽（秒）。 */
  bucket_seconds: number;
}

/**
 * 计算事件指纹，并给出完整解释。
 *
 * @param input 接口编码 / 请求流水号 / 错误码 / 发生时间
 * @param bucketSeconds 时间窗桶宽，默认 60 秒
 */
export function explainEventFp(
  input: EventFpInput,
  bucketSeconds = DEFAULT_TIME_BUCKET_SECONDS,
): EventFpExplanation {
  const normalized = normalizeErrorCode(input.error_code);
  const bucket = timeBucketOf(input.occurred_at, bucketSeconds);
  const material = `${input.interface_code}|${input.request_serial ?? ''}|${normalized}|${bucket}`;
  return {
    event_fp: createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 16),
    material,
    normalized_error_code: normalized,
    raw_error_code: input.error_code ?? '',
    time_bucket: bucket,
    bucket_seconds: bucketSeconds,
  };
}

/** 指纹 + 接口目录联查的结果。 */
export interface FingerprintResult extends EventFpExplanation {
  /** 接口编码查表是否命中。 */
  interface_known: boolean;
  /** 未登记时的标记码（恒为 `unknown_interface`）。 */
  interface_unknown_reason?: typeof UNKNOWN_INTERFACE_REASON | undefined;
}

/**
 * 算指纹，并顺手查一下接口编码在不在目录里。
 *
 * **未登记的接口不会被丢弃**：照样给出 `event_fp`、照样进归因队列，
 * 只是额外挂一个 `unknown_interface` 标记交给人看。丢弃等于漏报一次接口故障。
 *
 * @param input 接口编码 / 请求流水号 / 错误码 / 发生时间
 * @param options 时间窗桶宽 + 可选的接口目录（不传则跳过查表）
 */
export function fingerprintEvent(
  input: EventFpInput,
  options: { bucket_seconds?: number | undefined; registry?: InterfaceRegistry | undefined } = {},
): FingerprintResult {
  const bucketSeconds = options.bucket_seconds ?? DEFAULT_TIME_BUCKET_SECONDS;
  const explanation = explainEventFp(input, bucketSeconds);
  if (!options.registry) {
    return { ...explanation, interface_known: true };
  }
  const lookup = options.registry.lookup(input.interface_code);
  if (lookup.known) {
    return { ...explanation, interface_known: true };
  }
  return {
    ...explanation,
    interface_known: false,
    interface_unknown_reason: lookup.unknown_reason,
  };
}
