import { createHash } from 'node:crypto';
import {
  DEFAULT_CLASSIFY_CONFIG,
  guessFailureStage,
  resolveOwnerRole,
} from './classify.ts';
import { normalizeErrorCode } from '../fingerprint/normalize.ts';
import { DEFAULT_TIME_BUCKET_SECONDS, timeBucketOf } from '../fingerprint.ts';
import { RESPONSIBLE_ROLES, type ResponsibleRole } from '../rules/gates.ts';
import type { EvidenceRef, FailureEvent, RouteVerdict, VerdictKind } from '../types.ts';

/**
 * 夜间批量失败事件成批归因与合并成单（归属索引引擎⑩ · 任务 15）。
 *
 * ── 现场问题 ────────────────────────────────────────────────────────────
 *
 * 网关在夜间批量跑批时会一次喷出成百上千条失败记录。若逐条成单，
 * 值班工程师一夜要开几百张工单 —— 这不是「处理得快」，是**处理不了**。
 * 但也不能反过来糊成一张「夜间批量失败」的工单：写回给厂商的工单里
 * 必须能逐笔点回原始日志行，厂商才知道自己该改哪一段。
 *
 * 所以本模块做的是**同因聚簇 + 簇内逐笔留证**：
 *
 * - **聚簇键 = 接口编码 + 归一化错误码 + 时间窗分桶**。
 *   三者都相同 ⇒ 同一件事（同一接口、同一种错、同一段失败期）；
 *   任一不同 ⇒ 不同因，不聚。
 * - **簇内每笔事件逐笔保留自己的证据行**，不合并、不丢弃。
 * - **簇级结论单列出每一笔业务单号与逐条证据锚点** —— 只给总数不算结论单。
 * - **单笔簇与单条结论单完全一致**（规模为 1 时不另起一套逻辑）。
 * - **簇级结论单同样走人工确认闸门与幂等写回**，幂等键 = **簇指纹**。
 *
 * ── 簇指纹（cluster_fp）是幂等键 ───────────────────────────────────────
 *
 * `cluster_fp = hash(接口编码, 归一化错误码, 时间窗分桶, 桶宽)`
 *
 * 刻意**不含成员集合**：同一件事在同一段失败期里，无论先发现 3 笔还是 37 笔，
 * 都是同一张工单 —— 幂等键必须锚在「因」上，不能锚在「这次看到了多少笔」上。
 * 批次变大时，结论单内容更新，但**不产生第二张工单**。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/outbound/connection_gateway_realtime.rs`
 *
 * 1. 文件头 L31-41（该模块的报文契约说明）：
 *    > Each entry is exactly the entry shape `GET /agent-sessions/{id}/log` serves,
 *    > flattened in the same way. That is the point of the contract rather than an
 *    > accident of it: **a client catching up on a log and a client following one
 *    > are folding the same bytes, so they can share one fold and cannot disagree
 *    > about what a frame means. A batch rather than a frame because the writer
 *    > publishes once per flush, however many frames that is.**
 *    >
 *    > `agentSessionId` **both addresses the frame and is what the fold keys its
 *    > messages on**, so it must be passed through unchanged: a message is
 *    > identified by that session plus the session-local `"{turn}:{author}"` id
 *    > the fold derives.
 *
 *    —— 源产品的「一次 flush 发一批帧」是**协议级**的事实：一批与一条走**同一条折叠路径**，
 *    因此「一批的结论」与「一条的结论」不可能互相矛盾。
 *    融合后：**同因聚簇**就是这一条折叠路径的院内版 ——
 *    聚簇键（接口编码 + 归一化错误码 + 时间窗分桶）对应源产品的 `agentSessionId`，
 *    簇内逐笔保留证据行对应源产品的 `entries`（`Never empty`，逐帧一条）。
 *    「一批与一条不能有分歧」这条不变量，在本模块落成可测断言：
 *    **规模为 1 的簇，其结论单与单条结论单逐字段相等**。
 *
 * 2. `AgentSessionLogEvent` 结构 L80-91：
 *    `agent_session_id`（键） + `entries`（逐帧，Never empty）+ `turn_state`（折叠后的结论）。
 *    融合后：`BatchCluster` 同样是「键 + 逐笔成员 + 折叠结论」三段形状。
 *
 * 3. `crates/agent_session/src/domain/connection.rs` L98-121（期望值一次性消费）：
 *    同理适用：同一簇只对应一张工单，第二次写回是幂等命中，不是第二张工单。
 */

/** 聚簇键的三个组成字段（口径见 `spec.md` §5.2 R23）。 */
export const CLUSTER_KEY_FIELDS = ['interface_code', 'normalized_error_code', 'time_bucket'] as const;

/** 聚簇键：接口编码 + 归一化错误码 + 时间窗分桶。 */
export interface ClusterKey {
  /** 接口编码。 */
  interface_code: string;
  /** 归一化错误码（语义码，如 `DB-UNREACHABLE`）。 */
  normalized_error_code: string;
  /** 时间窗分桶编号。 */
  time_bucket: number;
}

/**
 * 取一条事件的聚簇键。
 *
 * @param event 失败事件
 * @param bucketSeconds 时间窗桶宽（秒）
 */
export function clusterKeyOf(
  event: FailureEvent,
  bucketSeconds = DEFAULT_TIME_BUCKET_SECONDS,
): ClusterKey {
  return {
    interface_code: event.interface_code,
    normalized_error_code: normalizeErrorCode(event.error_code),
    time_bucket: timeBucketOf(event.occurred_at, bucketSeconds),
  };
}

/**
 * 聚簇键的哈希原材料。
 *
 * 桶宽也进材料：桶宽不同 ⇒ 分桶方式不同 ⇒ 同一个绝对时间窗会落在不同的桶，
 * 若不把桶宽算进去，两种桶宽下的簇会算出同一个指纹，幂等键就串了。
 *
 * @param key 聚簇键
 * @param bucketSeconds 时间窗桶宽（秒）
 */
export function clusterKeyMaterial(key: ClusterKey, bucketSeconds: number): string {
  return `${key.interface_code}|${key.normalized_error_code}|${key.time_bucket}|${bucketSeconds}`;
}

/**
 * 计算簇指纹（幂等键）。
 *
 * 同键同桶宽 ⇒ 同指纹（与成员数量无关）；键任一字段不同 ⇒ 指纹不同。
 *
 * @param key 聚簇键
 * @param bucketSeconds 时间窗桶宽（秒）
 */
export function computeClusterFp(
  key: ClusterKey,
  bucketSeconds = DEFAULT_TIME_BUCKET_SECONDS,
): string {
  return createHash('sha256')
    .update(clusterKeyMaterial(key, bucketSeconds), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * 簇内一笔事件的分类结果（**窄接口**）。
 *
 * 只需三样：这一笔被判成什么、允不允许补发、补发幂等键。
 * 完整的 `ImpactClassification` 结构上满足本接口（多出来的字段不影响）。
 */
export interface MemberClassification {
  /** 五分类判定。 */
  verdict: VerdictKind;
  /** 是否允许产生补发动作。 */
  resend_allowed: boolean;
  /** 补发幂等键（仅允许补发时有值）。 */
  resend_token?: string | undefined;
}

/** 簇内一笔事件。 */
export interface BatchMember {
  /** 事件指纹（单笔的幂等键）。 */
  event_fp: string;
  /** 接口编码。 */
  interface_code: string;
  /** 网关请求流水号。 */
  request_serial?: string | undefined;
  /** 原始错误码。 */
  error_code?: string | undefined;
  /** 归一化错误码。 */
  normalized_error_code: string;
  /** 发生时间。 */
  occurred_at: string;
  /** 归属到的业务单号（仅 settled 有值）。 */
  business_key?: string | undefined;
  /** 路由判定。 */
  verdict: RouteVerdict;
  /** 该笔自己的证据行（逐笔保留，不合并）。 */
  evidence_refs: readonly EvidenceRef[];
  /** 可选：该笔的五分类结果（任务 13 产出）。 */
  classification?: MemberClassification | undefined;
}

/**
 * 把一条失败事件转成簇成员。
 *
 * @param event 失败事件
 * @param extra 路由判定 / 归属单号 / 分类结果
 */
export function toBatchMember(
  event: FailureEvent,
  extra: {
    verdict: RouteVerdict;
    business_key?: string | undefined;
    classification?: MemberClassification | undefined;
  },
): BatchMember {
  return {
    event_fp: event.event_fp,
    interface_code: event.interface_code,
    request_serial: event.request_serial,
    error_code: event.error_code,
    normalized_error_code: normalizeErrorCode(event.error_code),
    occurred_at: event.occurred_at,
    business_key: extra.business_key,
    verdict: extra.verdict,
    evidence_refs: [...event.evidence_refs],
    classification: extra.classification,
  };
}

/** 结论单里逐笔列出的一笔受影响业务单据。 */
export interface AffectedItem {
  /** 业务单号。 */
  business_key: string;
  /** 该笔的事件指纹。 */
  event_fp: string;
  /** 发生时间。 */
  occurred_at: string;
  /** 网关请求流水号。 */
  request_serial?: string | undefined;
  /** 该笔的五分类判定。 */
  verdict: VerdictKind;
  /** 该笔自己的证据定位串（逐条，不合并）。 */
  evidence_locators: string[];
}

/** 结论单的适用范围：单笔事件（规模 1）或同因簇（规模 > 1）。 */
export type SheetScope = 'single' | 'cluster';

/** 结论单草稿。字段与 `spec.md` §2.3 出站字段规范对齐。 */
export interface ConclusionSheet {
  /** 适用范围。规模为 1 时是 `single` —— 与单条结论单逐字段一致。 */
  scope: SheetScope;
  /** 标题（进工单标题）。 */
  title: string;
  /** 接口编码。 */
  interface_code: string;
  /** 接口名称（来自接口目录；未登记时为空）。 */
  interface_name?: string | undefined;
  /** 归一化错误码。 */
  normalized_error_code: string;
  /** 簇内出现的原始错误码（去重、保序）。 */
  raw_error_codes: string[];
  /** 失败步。 */
  failed_step: string;
  /** 结论正文。 */
  conclusion: string;
  /** 建议动作。 */
  suggested_action: string;
  /** 受影响的每一笔业务单号与逐条证据锚点。 */
  affected_items: AffectedItem[];
  /** 受影响业务单号（去重、保序）。 */
  affected_business_keys: string[];
  /** 依据行（全部证据定位串，去重、保序）。 */
  basis: string[];
  /** 责任岗位（R4）。 */
  owner_role: ResponsibleRole;
  /** 时限（R4）。 */
  due_at: string;
  /** 簇内五分类分布。 */
  verdict_counts: Record<VerdictKind, number>;
  /** 允许补发的业务单号（逐笔，来自各笔的三闸结论）。 */
  resend_allowed_items: string[];
  /**
   * 簇级是否允许生成补发动作。
   *
   * **簇级恒为 false**：补发幂等键是**逐笔**的，一张工单一个补发幂等键
   * 覆盖不了几十笔单据。簇级结论单只指出「哪几笔可以补发」，补发动作
   * 由逐笔路径生成 —— 宁可多一步，不重复落单。
   */
  resend_allowed: boolean;
  /** 命中的规则编号。 */
  rules: string[];
  /** 涉及的事件笔数。 */
  size: number;
  /** 时间窗。 */
  time_window: {
    /** 窗内最早发生时间。 */
    start: string;
    /** 窗内最晚发生时间。 */
    end: string;
    /** 分桶编号。 */
    bucket: number;
    /** 桶宽（秒）。 */
    bucket_seconds: number;
  };
}

/** 一个同因簇。 */
export interface BatchCluster {
  /** 簇指纹（幂等键）。 */
  cluster_fp: string;
  /** 聚簇键。 */
  key: ClusterKey;
  /** 时间窗桶宽（秒）。 */
  bucket_seconds: number;
  /** 簇内成员（逐笔，含各自证据行）。 */
  members: BatchMember[];
  /** 簇内笔数。 */
  size: number;
  /** 簇内已定位（settled）笔数。 */
  settled_count: number;
  /**
   * 簇内**无主 / 未定位**的成员。
   *
   * 它们不产出影响面结论（孤儿只计数），但**不能悄悄消失** ——
   * 同因失败里有一笔挂不上单据，本身就是要人看的事。
   */
  unattributed_members: BatchMember[];
  /** 簇级结论单。 */
  conclusion: ConclusionSheet;
}

/** 聚簇选项。 */
export interface BatchOptions {
  /** 时间窗桶宽（秒）。 */
  bucket_seconds?: number | undefined;
  /** 接口名称表（接口编码 → 名称），用于标题与正文。 */
  interface_names?: Readonly<Record<string, string>> | undefined;
  /** 接口目录里的责任岗位称谓（接口编码 → owner）。 */
  interface_owners?: Readonly<Record<string, string>> | undefined;
  /** 各责任岗位的默认时限（分钟）。 */
  role_due_minutes?: Partial<Record<ResponsibleRole, number>> | undefined;
  /** 判定时刻（ISO8601）。 */
  now?: string | undefined;
}

/** 解析后的聚簇选项。 */
interface ResolvedBatchOptions {
  bucket_seconds: number;
  interface_names: Readonly<Record<string, string>>;
  interface_owners: Readonly<Record<string, string>>;
  role_due_minutes: Record<ResponsibleRole, number>;
  now: string;
}

/**
 * 解析并校验聚簇选项。配置非法**直接抛错**，不静默回退默认值。
 *
 * @param options 聚簇选项
 */
export function resolveBatchOptions(options: BatchOptions = {}): ResolvedBatchOptions {
  const bucketSeconds = options.bucket_seconds ?? DEFAULT_TIME_BUCKET_SECONDS;
  if (!Number.isFinite(bucketSeconds) || bucketSeconds <= 0) {
    throw new Error(`时间窗桶宽非法：${bucketSeconds}（须为正数秒）`);
  }
  const roleDue: Record<ResponsibleRole, number> = {
    [RESPONSIBLE_ROLES.INTEGRATION]: DEFAULT_CLASSIFY_CONFIG.role_due_minutes?.[
      RESPONSIBLE_ROLES.INTEGRATION
    ] ?? 30,
    [RESPONSIBLE_ROLES.DUTY]: DEFAULT_CLASSIFY_CONFIG.role_due_minutes?.[
      RESPONSIBLE_ROLES.DUTY
    ] ?? 15,
    [RESPONSIBLE_ROLES.VENDOR]: DEFAULT_CLASSIFY_CONFIG.role_due_minutes?.[
      RESPONSIBLE_ROLES.VENDOR
    ] ?? 60,
  };
  for (const role of [RESPONSIBLE_ROLES.INTEGRATION, RESPONSIBLE_ROLES.DUTY, RESPONSIBLE_ROLES.VENDOR]) {
    const value = options.role_due_minutes?.[role];
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`责任岗位 ${role} 的时限非法：${value}（须为正数分钟）`);
    }
    roleDue[role] = value;
  }
  return {
    bucket_seconds: bucketSeconds,
    interface_names: options.interface_names ?? {},
    interface_owners: options.interface_owners ?? {},
    role_due_minutes: roleDue,
    now: options.now ?? new Date().toISOString(),
  };
}

/** 聚簇键排序用的比较器（先接口、再错误码、最后桶号）。 */
function compareKeys(a: ClusterKey, b: ClusterKey): number {
  if (a.interface_code !== b.interface_code) return a.interface_code < b.interface_code ? -1 : 1;
  if (a.normalized_error_code !== b.normalized_error_code) {
    return a.normalized_error_code < b.normalized_error_code ? -1 : 1;
  }
  return a.time_bucket - b.time_bucket;
}

/**
 * 按聚簇键把成员分组。
 *
 * 分组只认三件事：接口编码、归一化错误码、时间窗分桶。
 * **不同因不聚** —— 错误码不同（哪怕是同一接口）、接口不同、时段不同，都分开。
 *
 * @param members 簇成员
 * @param options 聚簇选项
 */
export function groupByCluster(
  members: readonly BatchMember[],
  options: BatchOptions = {},
): Map<string, BatchMember[]> {
  const cfg = resolveBatchOptions(options);
  const groups = new Map<string, BatchMember[]>();
  for (const member of members) {
    const key: ClusterKey = {
      interface_code: member.interface_code,
      normalized_error_code: member.normalized_error_code,
      time_bucket: timeBucketOf(member.occurred_at, cfg.bucket_seconds),
    };
    const material = clusterKeyMaterial(key, cfg.bucket_seconds);
    const bucket = groups.get(material);
    if (bucket) bucket.push(member);
    else groups.set(material, [member]);
  }
  return groups;
}

/** 去重且保序。 */
function uniqueOrdered(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** 把簇成员按发生时间排序（同刻按事件指纹稳定排序）。 */
function sortMembers(members: readonly BatchMember[]): BatchMember[] {
  return [...members].sort((a, b) => {
    if (a.occurred_at !== b.occurred_at) return a.occurred_at < b.occurred_at ? -1 : 1;
    return a.event_fp.localeCompare(b.event_fp);
  });
}

/**
 * 生成簇级结论单。
 *
 * **逐笔列出**每一笔受影响业务单号与它的证据锚点 —— 只给总数不算结论单。
 *
 * @param key 聚簇键
 * @param members 簇成员
 * @param cfg 已解析选项
 */
function buildSheet(
  key: ClusterKey,
  members: readonly BatchMember[],
  cfg: ResolvedBatchOptions,
): ConclusionSheet {
  const sorted = sortMembers(members);
  const affectedItems: AffectedItem[] = [];
  const unattributed: BatchMember[] = [];
  const rawCodes: string[] = [];
  const basis: string[] = [];
  const resendAllowed: string[] = [];
  const verdictCounts: Record<VerdictKind, number> = {
    settled: 0,
    queued: 0,
    needs_resend: 0,
    orphan: 0,
    reject: 0,
  };

  for (const member of sorted) {
    if (member.error_code) rawCodes.push(member.error_code);
    for (const ref of member.evidence_refs) basis.push(ref.locator);

    if (member.verdict !== 'settled' || !member.business_key) {
      unattributed.push(member);
      const kind: VerdictKind =
        member.verdict === 'orphan'
          ? 'orphan'
          : member.verdict === 'ambiguous'
            ? 'reject'
            : member.verdict === 'reject'
              ? 'reject'
              : 'orphan';
      verdictCounts[kind] += 1;
      continue;
    }

    const classification = member.classification;
    const kind: VerdictKind = classification?.verdict ?? 'queued';
    verdictCounts[kind] += 1;
    if (classification?.resend_allowed && classification.resend_token) {
      resendAllowed.push(member.business_key);
    }

    affectedItems.push({
      business_key: member.business_key,
      event_fp: member.event_fp,
      occurred_at: member.occurred_at,
      request_serial: member.request_serial,
      verdict: kind,
      evidence_locators: member.evidence_refs.map((ref) => ref.locator),
    });
  }

  const start = sorted[0]?.occurred_at ?? '';
  const end = sorted[sorted.length - 1]?.occurred_at ?? '';
  const interfaceName = cfg.interface_names[key.interface_code];
  const ownerRole =
    resolveOwnerRole(cfg.interface_owners[key.interface_code]) ?? RESPONSIBLE_ROLES.DUTY;
  const dueMinutes = cfg.role_due_minutes[ownerRole];
  const dueAt = new Date(Date.parse(cfg.now) + dueMinutes * 60_000).toISOString();
  const failedStep = guessFailureStage(sorted[0]?.error_code) || '未定位';
  const affectedKeys = uniqueOrdered(affectedItems.map((item) => item.business_key));
  const scope: SheetScope = sorted.length === 1 ? 'single' : 'cluster';

  const conclusion =
    scope === 'single'
      ? `接口 ${key.interface_code}${interfaceName ? `（${interfaceName}）` : ''} 于 ${start} 发生 1 次失败，` +
        `错误码 ${key.normalized_error_code}，影响业务单据 ${affectedKeys.join('、') || '（无）'}。`
      : `夜间批量失败：接口 ${key.interface_code}${interfaceName ? `（${interfaceName}）` : ''} 在 ` +
        `${start} ~ ${end} 的同一时间窗内出现 ${sorted.length} 次同因失败（归一错误码 ${key.normalized_error_code}），` +
        `其中 ${affectedItems.length} 笔已定位到业务单据，${unattributed.length} 笔未定位（转人工），` +
        `逐笔证据行见附表。`;

  const suggestedAction =
    scope === 'single'
      ? '按本单结论处置：修复对应接口或补发该笔业务单据'
      : `按同一接口一次性排查（${key.normalized_error_code} 同因）；` +
        `簇内 ${resendAllowed.length} 笔可补发，补发须逐笔确认并逐笔给幂等键，簇级不生成补发动作` +
        (unattributed.length > 0 ? `；${unattributed.length} 笔未定位须人工判读挂单` : '');

  const title =
    scope === 'single'
      ? `接口故障结论单 · ${key.interface_code} · ${key.normalized_error_code} · ${affectedKeys[0] ?? '无归属'}`
      : `接口故障结论单 · ${key.interface_code} · ${key.normalized_error_code} · ${start} ~ ${end} · ${sorted.length} 笔`;

  return {
    scope,
    title,
    interface_code: key.interface_code,
    interface_name: interfaceName,
    normalized_error_code: key.normalized_error_code,
    raw_error_codes: uniqueOrdered(rawCodes),
    failed_step: failedStep,
    conclusion,
    suggested_action: suggestedAction,
    affected_items: affectedItems,
    affected_business_keys: affectedKeys,
    basis: uniqueOrdered(basis),
    owner_role: ownerRole,
    due_at: dueAt,
    verdict_counts: verdictCounts,
    resend_allowed_items: uniqueOrdered(resendAllowed),
    resend_allowed: false,
    rules: ['R1', 'R2', 'R3', 'R4', 'R23'],
    size: sorted.length,
    time_window: {
      start,
      end,
      bucket: key.time_bucket,
      bucket_seconds: cfg.bucket_seconds,
    },
  };
}

/**
 * 建一个同因簇。
 *
 * @param key 聚簇键
 * @param members 簇成员
 * @param options 聚簇选项
 */
export function buildCluster(
  key: ClusterKey,
  members: readonly BatchMember[],
  options: BatchOptions = {},
): BatchCluster {
  const cfg = resolveBatchOptions(options);
  const sorted = sortMembers(members);
  const sheet = buildSheet(key, sorted, cfg);
  return {
    cluster_fp: computeClusterFp(key, cfg.bucket_seconds),
    key,
    bucket_seconds: cfg.bucket_seconds,
    members: sorted,
    size: sorted.length,
    settled_count: sorted.filter((member) => member.verdict === 'settled').length,
    unattributed_members: sorted.filter(
      (member) => member.verdict !== 'settled' || !member.business_key,
    ),
    conclusion: sheet,
  };
}

/**
 * 把一批事件聚成同因簇。
 *
 * 簇按「最早发生时间 → 簇指纹」排序，输出稳定。
 *
 * @param members 簇成员
 * @param options 聚簇选项
 */
export function buildClusters(
  members: readonly BatchMember[],
  options: BatchOptions = {},
): BatchCluster[] {
  const cfg = resolveBatchOptions(options);
  const groups = groupByCluster(members, cfg);
  const clusters: BatchCluster[] = [];
  for (const group of groups.values()) {
    const sorted = sortMembers(group);
    const head = sorted[0];
    if (!head) continue;
    const key: ClusterKey = {
      interface_code: head.interface_code,
      normalized_error_code: head.normalized_error_code,
      time_bucket: timeBucketOf(head.occurred_at, cfg.bucket_seconds),
    };
    clusters.push(buildCluster(key, sorted, cfg));
  }
  clusters.sort((a, b) => {
    const at = a.conclusion.time_window.start;
    const bt = b.conclusion.time_window.start;
    if (at !== bt) return at < bt ? -1 : 1;
    return a.cluster_fp.localeCompare(b.cluster_fp);
  });
  return clusters;
}

/**
 * 单笔事件的结论单（走与簇**同一条**代码路径）。
 *
 * 规模为 1 的簇与本函数产出逐字段相等 —— 「一批与一条不能有分歧」
 * 这条不变量在代码层面成立，不靠测试凑。
 *
 * @param member 单笔成员
 * @param options 聚簇选项
 */
export function buildSingleSheet(
  member: BatchMember,
  options: BatchOptions = {},
): ConclusionSheet {
  const cfg = resolveBatchOptions(options);
  const key: ClusterKey = {
    interface_code: member.interface_code,
    normalized_error_code: member.normalized_error_code,
    time_bucket: timeBucketOf(member.occurred_at, cfg.bucket_seconds),
  };
  return buildSheet(key, [member], cfg);
}

/**
 * 人工确认闸门的拒判码。
 *
 * 簇级结论单与单笔结论单守**同一套**闸：缺确认人不许提交、没勾选不许提交、
 * 勾了不在本簇里的事件不许提交。
 */
export const CLUSTER_REJECT_CODES = {
  /** 没填确认人姓名。 */
  MISSING_CONFIRMED_BY: 'MISSING_CONFIRMED_BY',
  /** 一条都没勾选。 */
  NOTHING_SELECTED: 'NOTHING_SELECTED',
  /** 勾选的事件不在本簇的受影响列表里。 */
  SELECTED_OUT_OF_SCOPE: 'SELECTED_OUT_OF_SCOPE',
  /** 派写出站失败（未写回，未推进任何状态）。 */
  DISPATCH_FAILED: 'DISPATCH_FAILED',
} as const;

/** 人工确认闸门的拒判码。 */
export type ClusterRejectCode = (typeof CLUSTER_REJECT_CODES)[keyof typeof CLUSTER_REJECT_CODES];

/** 人工确认闸门的判定结果。 */
export interface ClusterPermission {
  /** 是否允许提交。 */
  allowed: boolean;
  /** 拒判码（不通过时）。 */
  code?: ClusterRejectCode | undefined;
  /** 中文说明（界面直接显示）。 */
  message: string;
  /** 允许提交的逐笔条目（按当前勾选现算）。 */
  permitted_items: AffectedItem[];
  /** 确认人。 */
  confirmed_by: string;
  /** 许可计算时刻（ISO8601）。 */
  computed_at: string;
}

/**
 * 人工确认闸门：**按当前勾选状态现算**许可，不缓存过期许可。
 *
 * @param cluster 同因簇
 * @param selected_event_fps 人工勾选的事件指纹
 * @param confirmed_by 确认人姓名
 * @param now 计算时刻（ISO8601）
 */
export function evaluateClusterPermission(
  cluster: BatchCluster,
  selected_event_fps: readonly string[],
  confirmed_by: string,
  now: string = new Date().toISOString(),
): ClusterPermission {
  const who = (confirmed_by ?? '').trim();
  if (who === '') {
    return {
      allowed: false,
      code: CLUSTER_REJECT_CODES.MISSING_CONFIRMED_BY,
      message: '没填确认人姓名：结论单不得提交',
      permitted_items: [],
      confirmed_by: '',
      computed_at: now,
    };
  }

  const selected = new Set(selected_event_fps.map((fp) => fp.trim()).filter((fp) => fp !== ''));
  if (selected.size === 0) {
    return {
      allowed: false,
      code: CLUSTER_REJECT_CODES.NOTHING_SELECTED,
      message: '一条都没勾选：结论单不得提交',
      permitted_items: [],
      confirmed_by: who,
      computed_at: now,
    };
  }

  const scope = new Set(cluster.conclusion.affected_items.map((item) => item.event_fp));
  const outOfScope = [...selected].filter((fp) => !scope.has(fp));
  if (outOfScope.length > 0) {
    return {
      allowed: false,
      code: CLUSTER_REJECT_CODES.SELECTED_OUT_OF_SCOPE,
      message: `勾选的 ${outOfScope.length} 条事件不在本簇的受影响列表里（${outOfScope
        .slice(0, 3)
        .join('、')}）：结论单不得提交`,
      permitted_items: [],
      confirmed_by: who,
      computed_at: now,
    };
  }

  const permitted = cluster.conclusion.affected_items.filter((item) => selected.has(item.event_fp));
  return {
    allowed: true,
    message: `已按当前勾选现算许可：${permitted.length} / ${cluster.conclusion.affected_items.length} 笔可提交（确认人 ${who}）`,
    permitted_items: permitted,
    confirmed_by: who,
    computed_at: now,
  };
}

/** 出站请求体。字段名与 `spec.md` §2.3 出站字段规范**逐字一致**。 */
export interface ClusterDispatchRequest {
  /** 幂等键。簇级派单时此处放**簇指纹**（同一件事同一张工单）。 */
  event_fp: string;
  /** 接口编码。 */
  interface_code: string;
  /** 受影响业务单号（脱敏后）。 */
  affected_business_keys: string[];
  /** 每条：业务单号 / 分类 / 依据 / 证据行锚点。 */
  verdicts: {
    business_key: string;
    verdict: VerdictKind;
    basis: string[];
    evidence_ref: string[];
  }[];
  /** 结论正文。 */
  conclusion: string;
  /** 建议动作。 */
  suggested_action: string;
  /** 补发幂等键。簇级**恒不填**（幂等键是逐笔的）。 */
  resend_token?: string | undefined;
  /** 人工确认人姓名。 */
  confirmed_by: string;
}

/** 出站客户端的窄接口。任务 30 落地真实 ITSM HTTP 客户端后注入。 */
export interface ClusterDispatcher {
  /** 派单。返回院内工单号。 */
  dispatch(request: ClusterDispatchRequest): Promise<{ ticket_id: string }>;
}

/** 一条派单记录（幂等台账）。 */
export interface ClusterDispatchRecord {
  /** 簇指纹（幂等键）。 */
  cluster_fp: string;
  /** 院内工单号。 */
  ticket_id: string;
  /** 确认人。 */
  confirmed_by: string;
  /** 派单时刻（ISO8601）。 */
  dispatched_at: string;
  /** 本次派单覆盖的事件指纹。 */
  event_fps: string[];
}

/** 派单台账的窄接口（由 `src/ledger/repo.ts` 的 `Ledger` 实现）。 */
export interface ClusterDispatchStore {
  /** 取某簇的派单记录。 */
  getClusterDispatch(cluster_fp: string): ClusterDispatchRecord | undefined;
  /** 写一条派单记录（同键覆盖）。 */
  putClusterDispatch(record: ClusterDispatchRecord): void;
}

/** 台账里派单行的形状（`event_fps` 存 JSON 串）。 */
export interface ClusterDispatchLedgerRow {
  cluster_fp: string;
  ticket_id: string;
  confirmed_by: string;
  event_fps: string;
  dispatched_at: string;
}

/** 台账的窄接口（`Ledger` 满足它）。 */
export interface ClusterDispatchLedgerLike {
  /** 取某簇的派单记录。 */
  getClusterDispatch(cluster_fp: string): ClusterDispatchLedgerRow | undefined;
  /** 写一条派单记录。 */
  putClusterDispatch(record: {
    cluster_fp: string;
    ticket_id: string;
    confirmed_by: string;
    event_fps: readonly string[];
    dispatched_at: string;
  }): void;
}

/**
 * 把台账适配成派单台账窄接口（`event_fps` 的 JSON 串在这里解析）。
 *
 * @param ledger 台账
 */
export function toClusterDispatchStore(ledger: ClusterDispatchLedgerLike): ClusterDispatchStore {
  return {
    getClusterDispatch(cluster_fp) {
      const row = ledger.getClusterDispatch(cluster_fp);
      if (!row) return undefined;
      let eventFps: string[] = [];
      try {
        const parsed = JSON.parse(row.event_fps) as unknown;
        if (Array.isArray(parsed)) eventFps = parsed.filter((x): x is string => typeof x === 'string');
      } catch {
        eventFps = [];
      }
      return {
        cluster_fp: row.cluster_fp,
        ticket_id: row.ticket_id,
        confirmed_by: row.confirmed_by,
        dispatched_at: row.dispatched_at,
        event_fps: eventFps,
      };
    },
    putClusterDispatch(record) {
      ledger.putClusterDispatch({
        cluster_fp: record.cluster_fp,
        ticket_id: record.ticket_id,
        confirmed_by: record.confirmed_by,
        event_fps: [...record.event_fps],
        dispatched_at: record.dispatched_at,
      });
    },
  };
}

/** 派单结果。 */
export interface ClusterDispatchOutcome {
  /** 是否派单成功。 */
  ok: boolean;
  /** 拒判码（失败时）。 */
  code?: ClusterRejectCode | undefined;
  /** 中文说明。 */
  message: string;
  /** 院内工单号。 */
  ticket_id?: string | undefined;
  /** 幂等命中：同一簇指纹已派过单，本次**未再出站**。 */
  idempotent?: boolean | undefined;
  /** 本次实际写回的条目。 */
  permitted_items?: AffectedItem[] | undefined;
}

/**
 * 簇级派单：人工确认闸门 + 幂等写回。
 *
 * 三道纪律：
 *
 * 1. **人工确认闸门**：没确认人 / 没勾选 / 勾了不在本簇 ⇒ 拒绝，**不出站**。
 * 2. **幂等**：同一 `cluster_fp` 已派过单 ⇒ 直接返回同一 `ticket_id`，**不再出站**。
 * 3. **失败不推进状态**：出站抛错 ⇒ 不写台账、不返回工单号，只报失败。
 *
 * @param input 派单输入
 */
export async function dispatchCluster(input: {
  cluster: BatchCluster;
  selected_event_fps: readonly string[];
  confirmed_by: string;
  dispatcher: ClusterDispatcher;
  store: ClusterDispatchStore;
  now?: string | undefined;
}): Promise<ClusterDispatchOutcome> {
  const now = input.now ?? new Date().toISOString();
  const permission = evaluateClusterPermission(
    input.cluster,
    input.selected_event_fps,
    input.confirmed_by,
    now,
  );
  if (!permission.allowed) {
    return {
      ok: false,
      code: permission.code,
      message: permission.message,
      permitted_items: [],
    };
  }

  const existing = input.store.getClusterDispatch(input.cluster.cluster_fp);
  if (existing) {
    return {
      ok: true,
      idempotent: true,
      ticket_id: existing.ticket_id,
      message: `簇指纹 ${input.cluster.cluster_fp} 已派过单（工单 ${existing.ticket_id}），幂等命中，不再出站`,
      permitted_items: permission.permitted_items,
    };
  }

  const request: ClusterDispatchRequest = {
    event_fp: input.cluster.cluster_fp,
    interface_code: input.cluster.conclusion.interface_code,
    affected_business_keys: permission.permitted_items.map((item) => item.business_key),
    verdicts: permission.permitted_items.map((item) => ({
      business_key: item.business_key,
      verdict: item.verdict,
      basis: item.evidence_locators,
      evidence_ref: item.evidence_locators,
    })),
    conclusion: input.cluster.conclusion.conclusion,
    suggested_action: input.cluster.conclusion.suggested_action,
    confirmed_by: permission.confirmed_by,
  };

  let ticketId: string;
  try {
    const response = await input.dispatcher.dispatch(request);
    ticketId = response.ticket_id;
  } catch (error) {
    return {
      ok: false,
      code: CLUSTER_REJECT_CODES.DISPATCH_FAILED,
      message: `派单失败：${error instanceof Error ? error.message : String(error)}（未写台账，未推进状态）`,
      permitted_items: permission.permitted_items,
    };
  }

  input.store.putClusterDispatch({
    cluster_fp: input.cluster.cluster_fp,
    ticket_id: ticketId,
    confirmed_by: permission.confirmed_by,
    dispatched_at: now,
    event_fps: permission.permitted_items.map((item) => item.event_fp),
  });

  return {
    ok: true,
    idempotent: false,
    ticket_id: ticketId,
    message: `簇 ${input.cluster.cluster_fp} 已派单，工单 ${ticketId}（覆盖 ${permission.permitted_items.length} 笔）`,
    permitted_items: permission.permitted_items,
  };
}

/**
 * 把簇级结论单渲染成 Markdown（写回工单的正文 / 人工核对用的清单）。
 *
 * **逐笔列出**业务单号与证据锚点 —— 只给总数不给人看。
 *
 * @param cluster 同因簇
 */
export function renderClusterSheetMarkdown(cluster: BatchCluster): string {
  const sheet = cluster.conclusion;
  const lines: string[] = [];
  lines.push(`# ${sheet.title}`);
  lines.push('');
  lines.push(`- 簇指纹（幂等键）：\`${cluster.cluster_fp}\``);
  lines.push(`- 接口：${sheet.interface_code}${sheet.interface_name ? `（${sheet.interface_name}）` : ''}`);
  lines.push(`- 归一错误码：\`${sheet.normalized_error_code}\`（原始码：${sheet.raw_error_codes.join('、') || '—'}）`);
  lines.push(`- 失败步：${sheet.failed_step}`);
  lines.push(`- 时间窗：${sheet.time_window.start} ~ ${sheet.time_window.end}（分桶 #${sheet.time_window.bucket}，桶宽 ${sheet.time_window.bucket_seconds}s）`);
  lines.push(`- 笔数：${cluster.size}（已定位 ${cluster.settled_count}，未定位 ${cluster.unattributed_members.length}）`);
  lines.push(`- 责任岗位：${sheet.owner_role}；时限：${sheet.due_at}`);
  lines.push('');
  lines.push('## 结论');
  lines.push('');
  lines.push(sheet.conclusion);
  lines.push('');
  lines.push('## 建议动作');
  lines.push('');
  lines.push(sheet.suggested_action);
  lines.push('');
  lines.push('## 受影响业务单据（逐笔挂证据行）');
  lines.push('');
  if (sheet.affected_items.length === 0) {
    lines.push('（无已定位业务单据）');
  } else {
    lines.push('| # | 业务单号 | 事件指纹 | 分类 | 发生时间 | 证据定位 |');
    lines.push('|---|----------|----------|------|----------|----------|');
    sheet.affected_items.forEach((item, index) => {
      lines.push(
        `| ${index + 1} | ${item.business_key} | \`${item.event_fp}\` | ${item.verdict} | ${item.occurred_at} | ${item.evidence_locators.join('、')} |`,
      );
    });
  }
  lines.push('');
  if (cluster.unattributed_members.length > 0) {
    lines.push('## 未定位（转人工，不并入影响面）');
    lines.push('');
    lines.push('| 事件指纹 | 判定 | 发生时间 | 证据定位 |');
    lines.push('|----------|------|----------|----------|');
    for (const member of cluster.unattributed_members) {
      lines.push(
        `| \`${member.event_fp}\` | ${member.verdict} | ${member.occurred_at} | ${member.evidence_refs
          .map((ref) => ref.locator)
          .join('、')} |`,
      );
    }
    lines.push('');
  }
  lines.push('## 依据');
  lines.push('');
  for (const line of sheet.basis) lines.push(`- ${line}`);
  lines.push('');
  return `${lines.join('\n')}`;
}
