import { ORPHAN_REASONS } from '../types.ts';
import {
  buildManualReviewItem,
  type ManualReviewItem,
} from './manual-review.ts';

/**
 * 一次性认领（归属索引引擎④ · 任务 9）。
 *
 * 归属路由（`router.ts`）的 R5「同一请求不得被两个事件同时认领」是在**一次运行内**
 * 用内存 Map 做的检查。桌面常驻工具会有多个进程面（主进程、渲染进程、
 * 运维 CLI 通道），还会在**多次运行之间**继续处理同一批失败 —— 内存 Map 管不到。
 *
 * 这一层把认领下沉到**台账**：
 *
 * - **事务**（`BEGIN IMMEDIATE`）：读检查与写入在同一个写事务里，
 *   并发认领被数据库串行化；
 * - **唯一约束**：`claim_registry.event_fp` 主键 + `request_owner.claim_key` 主键，
 *   即便事务边界被绕过，第二个写入方也一定撞唯一约束 —— **先到者的归属不会被覆盖**。
 *
 * 抢占失败的一方**不覆盖**已有归属，转「待人工」，并记下先到者的指纹。
 *
 * ── 与参考实现的语义对应（任务 9 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 * `Routes::route()` L98-121：
 *
 * ```rust
 * if let Some(id) = frame.response_id() {
 *     return match self.requests.remove(id) {
 *         Some(session) => Routed::Session(session),
 *         None => Routed::Orphan,
 *     };
 * }
 * ```
 *
 * `self.requests.remove(id)` 是**期望值一次性消费**：一次请求只登记一个等待者，
 * 第一个应答把它取走，第二个应答就「无主」了。
 *
 * 融合后分两层落地：
 *
 * - **请求级**（`request_owner`）：一个 `claim_key`（接口编码 + 请求流水号）
 *   只能有**一个**业务单号当所有者 —— 这就是源产品里「一次请求只登记一个等待者」。
 * - **事件级**（`claim_registry`）：一个 `event_fp` 只能有一条认领凭证 ——
 *   这就是源产品里 `remove()` 的「取走就没了」。
 *
 * 源产品的 `Routed::Orphan`（无主即异常、单独计数）在融合后是
 * **抢占失败方转「待人工」**：不是丢掉，也不是硬覆盖，而是留给人判。
 */

/** 认领失败原因。 */
export const CLAIM_FAILURES = {
  /** 这个事件已经被别的业务单号认领过了。 */
  EVENT_ALREADY_CLAIMED: 'EVENT_ALREADY_CLAIMED',
  /** 这个请求已经有主人了（且不是同一张单据）。 */
  REQUEST_ALREADY_CLAIMED: 'REQUEST_ALREADY_CLAIMED',
} as const;

export type ClaimFailureReason = (typeof CLAIM_FAILURES)[keyof typeof CLAIM_FAILURES];

/** 事件认领凭证行。 */
export interface ClaimRow {
  event_fp: string;
  claim_key: string;
  business_key: string;
  claimed_at: string;
}

/** 请求归属所有者行。 */
export interface RequestOwnerRow {
  claim_key: string;
  business_key: string;
  first_event_fp: string;
  claimed_at: string;
}

/** 认领依赖的持久化窄接口（由 `src/ledger/repo.ts` 的 `Ledger` 实现）。 */
export interface ClaimRepository {
  /** 事务边界：一次认领要么全成，要么全不成。 */
  transaction<T>(fn: () => T): T;
  /** 写事件认领凭证；撞唯一约束返回 false（不覆盖先到者）。 */
  tryInsertClaim(row: ClaimRow): boolean;
  /** 按事件指纹取认领凭证。 */
  getClaimByEventFp(event_fp: string): ClaimRow | undefined;
  /** 写请求归属所有者；撞唯一约束返回 false。 */
  tryInsertRequestOwner(row: RequestOwnerRow): boolean;
  /** 按 claim_key 取请求归属所有者。 */
  getRequestOwner(claim_key: string): RequestOwnerRow | undefined;
}

/** 认领结果。 */
export type ClaimOutcome =
  | {
      /** 认领成功。 */
      ok: true;
      /** true 表示这是**重放**：同参重投，认领凭证早已存在。 */
      replayed: boolean;
      /** 认领凭证。 */
      claim: ClaimRow;
    }
  | {
      /** 认领失败。 */
      ok: false;
      /** 失败原因。 */
      reason: ClaimFailureReason;
      /** 先到者的指纹。 */
      claimed_by: string;
      /** 先到者的认领记录。 */
      existing: ClaimRow | RequestOwnerRow;
    };

/**
 * 认领键：接口编码 + 请求流水号。
 *
 * 同一个流水号在不同接口上是不同的请求，所以接口编码必须进键。
 */
export function buildClaimKey(interface_code: string, request_serial?: string | undefined): string {
  return `${interface_code}|${request_serial ?? ''}`;
}

/**
 * 认领冲突的内部信号：抛出以触发事务回滚，再在外层转成认领失败。
 *
 * 不用 TypeScript 的参数属性（`constructor(readonly x: T)`）——
 * Node 的类型擦除模式不支持那种写法，主路径是直接 `node src/cli/slice.ts` 跑的。
 */
class ClaimConflictError extends Error {
  readonly reason: ClaimFailureReason;

  readonly existing: ClaimRow | RequestOwnerRow;

  constructor(reason: ClaimFailureReason, existing: ClaimRow | RequestOwnerRow) {
    super(`认领冲突：${reason}`);
    this.name = 'ClaimConflictError';
    this.reason = reason;
    this.existing = existing;
  }
}

/** 认领注册表。 */
export class ClaimRegistry {
  private readonly repo: ClaimRepository;
  private readonly now: () => string;

  /**
   * @param repo 持久化窄接口（通常是 `Ledger`）
   * @param options 落库时间源（测试可注入固定值）
   */
  constructor(repo: ClaimRepository, options: { now?: () => string } = {}) {
    this.repo = repo;
    this.now = options.now ?? ((): string => new Date().toISOString());
  }

  /**
   * 认领一次归属。
   *
   * 三种结果：
   *
   * - **成功**（`replayed: false`）：这次是第一次认领；
   * - **成功**（`replayed: true`）：同参重投（同事件同单号），幂等；
   * - **失败**：事件已被别的单号认领，或请求已有另一个主人 —— 转「待人工」，
   *   **不覆盖**先到者的归属。
   *
   * @param input 认领输入
   */
  claim(input: {
    event_fp: string;
    interface_code: string;
    request_serial?: string | undefined;
    business_key: string;
  }): ClaimOutcome {
    const claim_key = buildClaimKey(input.interface_code, input.request_serial);
    try {
      return this.repo.transaction(() => this.claimInTransaction(input, claim_key));
    } catch (error) {
      if (error instanceof ClaimConflictError) {
        return {
          ok: false,
          reason: error.reason,
          claimed_by: firstEventFp(error.existing),
          existing: error.existing,
        };
      }
      throw error;
    }
  }

  /** 事务内的一次认领。 */
  private claimInTransaction(
    input: { event_fp: string; business_key: string },
    claim_key: string,
  ): ClaimOutcome {
    const now = this.now();

    // ① 事件级：一个事件只能有一条认领凭证。同事件同单号 ⇒ 幂等重放。
    const existingEvent = this.repo.getClaimByEventFp(input.event_fp);
    if (existingEvent) {
      if (existingEvent.business_key === input.business_key) {
        return { ok: true, replayed: true, claim: existingEvent };
      }
      throw new ClaimConflictError(CLAIM_FAILURES.EVENT_ALREADY_CLAIMED, existingEvent);
    }

    // ② 请求级：一个请求流水号只能有一个业务单号当所有者。
    //    同一请求的另一次失败落到**同一张**单据上不是冲突（可重复认领同一所有者）。
    const owner = this.repo.getRequestOwner(claim_key);
    if (owner && owner.business_key !== input.business_key) {
      throw new ClaimConflictError(CLAIM_FAILURES.REQUEST_ALREADY_CLAIMED, owner);
    }

    // ③ 写入。唯一约束是并发下的原子兜底：撞了就说明别人先认领了。
    if (!owner) {
      const inserted = this.repo.tryInsertRequestOwner({
        claim_key,
        business_key: input.business_key,
        first_event_fp: input.event_fp,
        claimed_at: now,
      });
      if (!inserted) {
        const winner = this.repo.getRequestOwner(claim_key);
        if (winner && winner.business_key !== input.business_key) {
          throw new ClaimConflictError(CLAIM_FAILURES.REQUEST_ALREADY_CLAIMED, winner);
        }
      }
    }

    const claim: ClaimRow = {
      event_fp: input.event_fp,
      claim_key,
      business_key: input.business_key,
      claimed_at: now,
    };
    if (!this.repo.tryInsertClaim(claim)) {
      const winner = this.repo.getClaimByEventFp(input.event_fp);
      if (winner && winner.business_key === input.business_key) {
        return { ok: true, replayed: true, claim: winner };
      }
      if (!winner) {
        // 撞了唯一约束却查不到冲突行：台账状态异常，不能当成普通冲突糊弄过去。
        throw new Error(`事件 ${input.event_fp} 的认领写入失败且查不到冲突行，台账状态异常`);
      }
      throw new ClaimConflictError(CLAIM_FAILURES.EVENT_ALREADY_CLAIMED, winner);
    }

    return { ok: true, replayed: false, claim };
  }
}

/** 冲突记录里的事件指纹。 */
function firstEventFp(row: ClaimRow | RequestOwnerRow): string {
  return 'first_event_fp' in row ? row.first_event_fp : row.event_fp;
}

/**
 * 把认领失败转成「待人工」条目。
 *
 * 抢占失败的一方**不进影响面清单**：归属边不写、结论不生成，
 * 但它进待人工清单，并记下先到者的指纹，值班工程师能顺着查过去。
 *
 * @param input 冲突信息
 */
export function claimConflictToManualReview(input: {
  event_fp: string;
  occurred_at: string;
  interface_code: string;
  request_serial?: string | undefined;
  business_key: string;
  outcome: Extract<ClaimOutcome, { ok: false }>;
}): ManualReviewItem {
  const reason =
    input.outcome.reason === CLAIM_FAILURES.EVENT_ALREADY_CLAIMED
      ? `事件 ${input.event_fp} 已被认领到另一张业务单据，本次不重复认领（先到者：${input.outcome.claimed_by}）`
      : `同一请求（${input.interface_code} / ${input.request_serial ?? ''}）已由事件 ${input.outcome.claimed_by} 认领到别的业务单据，本次不重复认领`;
  return buildManualReviewItem({
    event_fp: input.event_fp,
    occurred_at: input.occurred_at,
    interface_code: input.interface_code,
    request_serial: input.request_serial,
    verdict: 'reject',
    gold_verdict: 'reject',
    reason_code: ORPHAN_REASONS.REQUEST_SERIAL_CONFLICT,
    reason,
    candidate_keys: [input.business_key],
    evidence_locators: [],
    claimed_by: input.outcome.claimed_by,
  });
}
