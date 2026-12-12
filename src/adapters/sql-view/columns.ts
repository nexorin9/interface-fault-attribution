/**
 * HIS 只读视图的**列探测**。
 *
 * ── 为什么要探测而不是写死列名 ────────────────────────────────────────────
 *
 * 院内视图是别人建的，改列名不打招呼。spec.md §2.1 写的
 * `business_key / status / amount? / dept / updated_at` 是**本产品期望的语义**，
 * 不是某个具体视图的物理列名 —— 同一个语义在不同科室的视图里可能叫
 * `biz_no`、`bill_no`、`order_no`；状态可能叫 `status`、`order_status`、`state`。
 *
 * 所以本模块的职责是：**把「期望的语义字段」映射到「实际的物理列」**，
 * 探测不到必需字段就报「视图结构变更」并把期望列清单带出来，
 * 让人去核对，而不是让产品拿着一个空数组继续跑。
 *
 * 映射规则（先精确、后忽略下划线，两段都按候选名顺序取第一个命中）：
 *
 * 1. **精确匹配**（大小写不敏感）：候选名与实际列名完全一致；
 * 2. **归一匹配**：去掉下划线后再比（`BIZ_NO` ↔ `biz_no`）；
 * 3. 都不中 ⇒ 该语义字段**没有列**。
 *
 * 可选字段（`amount` / `interface_code`）缺列不算故障 —— 缺了就是「这条信息没有」，
 * 下游按「无可比对的证据」取中性值（spec.md §5.2 R18）。
 */

/** 视图里本产品需要的语义字段。 */
export const HIS_VIEW_FIELDS = [
  'business_key',
  'status',
  'amount',
  'dept',
  'updated_at',
  'interface_code',
] as const;

export type HisViewField = (typeof HIS_VIEW_FIELDS)[number];

/** 必需字段：缺任何一个 ⇒ 视图结构变更（源不可用）。 */
export const REQUIRED_VIEW_FIELDS: readonly HisViewField[] = ['business_key', 'status', 'dept', 'updated_at'];

/** 可选字段：缺列不算故障，只是这条信息没有。 */
export const OPTIONAL_VIEW_FIELDS: readonly HisViewField[] = ['amount', 'interface_code'];

/**
 * 每个语义字段的**候选列名**（按优先级）。
 *
 * 候选名来自院内 HIS 视图的常见叫法；本院实际列名以现场为准 ——
 * 探测不到就报「视图结构变更」，由人核对后再补候选名。
 */
export const COLUMN_CANDIDATES: Readonly<Record<HisViewField, readonly string[]>> = {
  business_key: [
    'business_key',
    'biz_key',
    'biz_no',
    'bill_no',
    'order_no',
    'order_key',
    'settle_no',
    'medical_order_no',
  ],
  status: ['status', 'order_status', 'biz_status', 'state', 'order_state', 'bill_status'],
  amount: ['amount', 'amt', 'total_amount', 'total_amt', 'sum_amount', 'fee_amount', 'money'],
  dept: ['dept', 'dept_code', 'dept_name', 'dept_id', 'dept_no', 'department'],
  updated_at: [
    'updated_at',
    'update_time',
    'updated_time',
    'modified_at',
    'modify_time',
    'last_update_time',
    'gmt_modified',
  ],
  interface_code: ['interface_code', 'iface_code', 'inter_code', 'interface', 'iface', 'api_code'],
};

/** 语义字段 → 实际物理列名。值为 `undefined` 表示该视图没有这一列。 */
export type ColumnMapping = Readonly<Record<HisViewField, string | undefined>>;

/** 探测结果。 */
export interface ColumnProbeResult {
  /** 语义字段 → 实际列名。 */
  mapping: ColumnMapping;
  /** 探测不到的必需字段。 */
  missing: HisViewField[];
  /** 视图实际列名（原始大小写）。 */
  actual_columns: string[];
}

/** 去掉下划线并转小写，用于归一匹配。 */
function normalizeColumnName(name: string): string {
  return name.replace(/_/g, '').trim().toLowerCase();
}

/**
 * 探测视图列名，把语义字段映射到实际物理列。
 *
 * @param actualColumns 视图实际列名
 */
export function probeColumns(actualColumns: readonly string[]): ColumnProbeResult {
  const exact = new Map<string, string>();
  const normalized = new Map<string, string>();
  for (const column of actualColumns) {
    const key = column.trim().toLowerCase();
    if (key !== '' && !exact.has(key)) exact.set(key, column);
    const normKey = normalizeColumnName(column);
    if (normKey !== '' && !normalized.has(normKey)) normalized.set(normKey, column);
  }

  const mapping: Record<HisViewField, string | undefined> = {
    business_key: undefined,
    status: undefined,
    amount: undefined,
    dept: undefined,
    updated_at: undefined,
    interface_code: undefined,
  };
  const missing: HisViewField[] = [];

  for (const field of HIS_VIEW_FIELDS) {
    let hit: string | undefined;
    for (const candidate of COLUMN_CANDIDATES[field]) {
      const byExact = exact.get(candidate.toLowerCase());
      if (byExact) {
        hit = byExact;
        break;
      }
      const byNormalized = normalized.get(normalizeColumnName(candidate));
      if (byNormalized) {
        hit = byNormalized;
        break;
      }
    }
    mapping[field] = hit;
    if (hit === undefined && REQUIRED_VIEW_FIELDS.includes(field)) missing.push(field);
  }

  return { mapping, missing, actual_columns: [...actualColumns] };
}

/**
 * 期望列清单 —— 放进「视图结构变更」错误里，让值班工程师拿着去核对。
 *
 * @param fields 探测不到的必需字段
 */
export function expectedColumnsHint(fields: readonly HisViewField[]): string {
  return fields
    .map((field) => {
      const candidates = COLUMN_CANDIDATES[field].slice(0, 4).join(' / ');
      return `${field}（候选列名：${candidates}）`;
    })
    .join('；');
}

/**
 * 视图期望的语义字段清单（人类可读），用于错误说明与 CLI 输出。
 */
export function describeExpectedFields(): string {
  return REQUIRED_VIEW_FIELDS.map((field) => `${field}（候选：${COLUMN_CANDIDATES[field].slice(0, 3).join('/')}）`).join(
    '，',
  );
}
