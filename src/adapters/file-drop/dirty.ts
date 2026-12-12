/**
 * 脏行分类与统计（取数适配层①深化 · 任务 26）。
 *
 * 真实网关日志的脏数据不是三种，而是十几种。任务 25 落地的是「三种最常见的」
 * （编码解不开 / 堆栈续行 / 半行截断）；本任务把脏形态**列成一张有编号的表**，
 * 让「这批日志脏在哪」变成可数、可查、可回归的事实，而不是一句「解析有点问题」。
 *
 * ── 为什么要有这张表 ────────────────────────────────────────────────────
 *
 * 脏行统计是值班工程师每天看的第一眼：
 * 「昨晚 3000 条失败里，有 1200 条是缺流水号、400 条编码解不开」——
 * 这直接决定他先找谁（配置问题 / 采集问题 / 网关打日志的问题）。
 * 没有分类统计，他只能看到「解析出 1400 条，丢了 1600 条」，等于没信息。
 *
 * ── 三档处置（disposition）────────────────────────────────────────────
 *
 * | 处置 | 含义 | 行是否产出记录 |
 * |---|---|---|
 * | `skip` | 行不可信 | **不产出**（只计数 + 告警） |
 * | `normalize` | 行脏但可救 | 产出记录，但带脏形态标记 |
 * | `note` | 行本身正常，只是记一笔形态 | 产出记录 |
 *
 * `skip` 的行**绝不参与归属**：缺关键字段的行只能计数与告警，
 * 不得被抽成业务单号（这是本任务的核心纪律，见 `normalize.ts` 的
 * `guardAttribution`）。
 *
 * ── 与参考实现的语义对应（任务 26 要求留痕）─────────────────────────────
 *
 * 参考实现：`github_ref/macro/services/agent_harness_service/src/runtime_commands.rs`
 * L57-69 —— 载荷解不开时 `tracing::warn!(error = ?error, "dropping malformed
 * runtime command broadcast")` 后 `continue`：**坏消息只告警并跳过这一条，
 * 不中断整批**。
 *
 * 源产品只做到「跳过」，没有做「分类」—— 因为它的载荷只有一种形态。
 * 本院把它往前推了一步：坏消息要**分门别类地计数**，值班工程师才看得出
 * 「哪一类脏数据在污染日志」。跳过是源产品的纪律，分类是本院新建的。
 */

/** 脏形态处置。 */
export type DirtyDisposition = 'skip' | 'normalize' | 'note';

/** 一个脏形态的定义。 */
export interface DirtyKindDef {
  /** 脏形态码（机器可读，进统计与运行指标）。 */
  code: string;
  /** 中文名（界面与告警里给值班工程师看）。 */
  label: string;
  /** 一句话说明。 */
  describe: string;
  /** 处置方式。 */
  disposition: DirtyDisposition;
}

/**
 * 脏形态表（真源）。
 *
 * 编号 `D01`–`D21` 固定不变：单测按编号引用，回归报告按编号指名，
 * 「上个月是哪几类脏数据在涨」这种跨轮对比依赖编号稳定。
 */
export const DIRTY_KINDS: readonly DirtyKindDef[] = [
  { code: 'empty_line', label: '空行', describe: '整行为空', disposition: 'skip' },
  { code: 'whitespace_only', label: '纯空白行', describe: '整行只有空白与制表符', disposition: 'skip' },
  {
    code: 'continuation_orphan',
    label: '孤行续行',
    describe: '堆栈续行出现在任何主行之前，没有可挂的主行',
    disposition: 'skip',
  },
  { code: 'missing_header', label: '无日志头', describe: '整行不符合网关日志格式', disposition: 'skip' },
  {
    code: 'missing_interface_code',
    label: '缺接口编码',
    describe: '行内没有接口编码字段',
    disposition: 'skip',
  },
  {
    code: 'missing_request_serial',
    label: '缺请求流水号',
    describe: '行内没有请求流水号字段',
    disposition: 'skip',
  },
  { code: 'missing_error_code', label: '缺错误码', describe: '行内没有错误码字段', disposition: 'skip' },
  {
    code: 'empty_error_code',
    label: '错误码是空值',
    describe: '错误码字段存在但值为空或占位符（null / N/A / 无）',
    disposition: 'skip',
  },
  {
    code: 'missing_timestamp',
    label: '缺时间戳',
    describe: '日志头里没有时间戳',
    disposition: 'skip',
  },
  {
    code: 'unparsable_timestamp',
    label: '时间戳认不出',
    describe: '时间戳存在但格式不认识，归一后仍取不到',
    disposition: 'skip',
  },
  {
    code: 'truncated_quote',
    label: '引号未闭合',
    describe: '字段值的引号成对出现才说明写完了，落单数说明写到一半',
    disposition: 'skip',
  },
  {
    code: 'truncated_tail',
    label: '末行截断',
    describe: '文件末尾没有行尾换行，末行可能没写完',
    disposition: 'skip',
  },
  { code: 'undecodable_bytes', label: '编码解不开', describe: 'UTF-8 与 GB18030 都解不开的字节', disposition: 'skip' },
  { code: 'non_error_level', label: '非失败级别', describe: '级别不是 ERROR / FATAL', disposition: 'skip' },
  {
    code: 'empty_business_key',
    label: '业务单号位是空值',
    describe: '单号字段存在但值为空或占位符 —— 这一行不得被挂到任何单据上',
    disposition: 'normalize',
  },
  {
    code: 'fullwidth_business_key',
    label: '单号含全角字符',
    describe: '单号前缀或数字是全角 —— 形状不合法，不得按半角猜回一个单号',
    disposition: 'normalize',
  },
  { code: 'separator_oddity', label: '字段分隔符异常', describe: '整行用冒号分隔而非等号', disposition: 'normalize' },
  {
    code: 'field_order_shuffled',
    label: '字段顺序颠倒',
    describe: '字段出现顺序与网关日志的规范顺序不一致',
    disposition: 'normalize',
  },
  { code: 'fullwidth_mixed', label: '全角半角混排', describe: '字段名或分隔符是全角字符', disposition: 'normalize' },
  { code: 'empty_field_value', label: '字段值为空', describe: '某个字段存在但值为空', disposition: 'normalize' },
  { code: 'duplicate_field', label: '同名字段重复', describe: '同一个字段名出现多次', disposition: 'normalize' },
  {
    code: 'timestamp_variant',
    label: '时间格式变体',
    describe: '时间戳不是最常见的「年月日 时分秒.毫秒」写法，但可归一',
    disposition: 'normalize',
  },
] as const;

/** 脏形态码。 */
export type DirtyRowKind = (typeof DIRTY_KINDS)[number]['code'];

/** 脏形态码 → 定义。 */
export const DIRTY_KIND_BY_CODE: Readonly<Record<string, DirtyKindDef>> = Object.fromEntries(
  DIRTY_KINDS.map((kind) => [kind.code, kind]),
);

/** 全部脏形态码（顺序与定义表一致）。 */
export const ALL_DIRTY_KINDS: readonly DirtyRowKind[] = DIRTY_KINDS.map((kind) => kind.code);

/** 脏行统计：每种脏形态各一个计数。 */
export type DirtyStats = Record<DirtyRowKind, number>;

/** 空统计（所有形态计数为 0）。 */
export function emptyDirtyStats(): DirtyStats {
  const stats = {} as DirtyStats;
  for (const kind of ALL_DIRTY_KINDS) stats[kind] = 0;
  return stats;
}

/**
 * 给某一种脏形态计数 +1。
 *
 * @param stats 统计（原地改）
 * @param kind 脏形态码
 */
export function countDirty(stats: DirtyStats, kind: DirtyRowKind): void {
  stats[kind] = (stats[kind] ?? 0) + 1;
}

/**
 * 合并两份统计。
 *
 * @param left 左
 * @param right 右
 */
export function mergeDirtyStats(left: DirtyStats, right: DirtyStats): DirtyStats {
  const merged = emptyDirtyStats();
  for (const kind of ALL_DIRTY_KINDS) {
    merged[kind] = (left[kind] ?? 0) + (right[kind] ?? 0);
  }
  return merged;
}

/** 脏行总数（各形态之和，同一行命中多种形态会重复计）。 */
export function dirtyTotal(stats: DirtyStats): number {
  return ALL_DIRTY_KINDS.reduce((sum, kind) => sum + (stats[kind] ?? 0), 0);
}

/** 命中过「跳过」类处置的形态集合。 */
export function skipKinds(): readonly DirtyRowKind[] {
  return DIRTY_KINDS.filter((kind) => kind.disposition === 'skip').map((kind) => kind.code);
}

/**
 * 脏行统计 ⇒ 运行指标行。
 *
 * 运行指标的写入接口是 `ledger.writeRuntimeMetric({metric_key, source, metric_value, recorded_at})`，
 * 主键是 `(metric_key, source)`。这里把每个形态写成一个指标，
 * `source` 取文件标识 —— 值班工程师能按文件看「哪一份日志最脏」，
 * 也能把所有文件的同名指标按 source 汇总。
 *
 * 指标键约定：
 * - `dirty_rows_total` —— 该来源的脏行总数；
 * - `dirty_rows.<形态码>` —— 该形态的行数；
 * - `dirty_rows_ratio` —— 脏行数 ÷ 总行数（比例，0–1）。
 *
 * @param stats 统计
 * @param source 来源标识（文件名或 `gateway-log`）
 * @param totalLines 总行数（算比例用；<=0 时比例记 0）
 * @param recorded_at 记录时间
 */
export function dirtyMetricRows(
  stats: DirtyStats,
  source: string,
  totalLines: number,
  recorded_at: string,
): { metric_key: string; source: string; metric_value: number; recorded_at: string }[] {
  const rows: { metric_key: string; source: string; metric_value: number; recorded_at: string }[] = [];
  const total = dirtyTotal(stats);
  rows.push({ metric_key: 'dirty_rows_total', source, metric_value: total, recorded_at });
  for (const kind of ALL_DIRTY_KINDS) {
    const value = stats[kind] ?? 0;
    if (value === 0) continue;
    rows.push({ metric_key: `dirty_rows.${kind}`, source, metric_value: value, recorded_at });
  }
  const ratio = totalLines > 0 ? total / totalLines : 0;
  rows.push({ metric_key: 'dirty_rows_ratio', source, metric_value: ratio, recorded_at });
  return rows;
}

/**
 * 把统计渲染成中文摘要（告警与报告里用）。
 *
 * 只列命中过的形态，按计数从大到小排 —— 值班工程师先看数量最大的那类。
 *
 * @param stats 统计
 * @returns 形如「缺请求流水号 12 · 编码解不开 3」
 */
export function summarizeDirty(stats: DirtyStats): string {
  return DIRTY_KINDS.map((kind) => ({ kind, count: stats[kind.code] ?? 0 }))
    .filter((item) => item.count > 0)
    .sort((left, right) => right.count - left.count)
    .map((item) => `${item.kind.label} ${item.count}`)
    .join(' · ');
}
