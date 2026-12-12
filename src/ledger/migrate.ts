/**
 * 台账迁移执行器（任务 33）。
 *
 * ── 三件事 ──────────────────────────────────────────────────────────────
 *
 * 1. **建版本台账**：`schema_migrations` 记「这个库现在到哪一版了、什么时候升的」。
 * 2. **按序执行**：版本号从小到大；已执行的版本跳过（可重复执行，不报错）。
 * 3. **留痕**：每条执行记录带版本号、名字、执行时刻。
 *
 * ── 为什么基线表结构不算「迁移」 ────────────────────────────────────────
 *
 * 版本 1（基础表结构）在 `repo.ts` 的 `SCHEMA` 常量里：它跟台账门面同生共死，
 * 拆出去反而多一层间接。迁移清单从版本 2 开始 —— 也就是本轮加的
 * 「人工确认 / 提交流水 / 审计流水」三张表。
 */

/** 执行迁移用的窄接口（两个 SQLite 驱动都满足）。 */
export interface MigrationSink {
  exec(sql: string): void;
  run(sql: string, params?: readonly unknown[]): void;
  get<T>(sql: string, params?: readonly unknown[]): T | undefined;
  all<T>(sql: string, params?: readonly unknown[]): T[];
}

/** 版本台账表。 */
const SCHEMA_MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`;

/** 一条已执行的迁移记录。 */
export interface MigrationRecord {
  version: number;
  name: string;
  applied_at: string;
}

/** 一次迁移执行的结果。 */
export interface MigrationResult {
  /** 本次**新执行**的版本数。 */
  applied: number;
  /** 本次**跳过**（此前已执行）的版本数。 */
  skipped: number;
  /** 执行后库里的全部版本记录（按版本号升序）。 */
  records: MigrationRecord[];
}

/**
 * 列已执行的迁移记录。
 *
 * @param sink 台账
 */
export function listAppliedMigrations(sink: MigrationSink): MigrationRecord[] {
  sink.exec(SCHEMA_MIGRATIONS_TABLE);
  return sink
    .all<Record<string, unknown>>('SELECT version, name, applied_at FROM schema_migrations ORDER BY version')
    .map((row) => ({
      version: Number(row.version),
      name: String(row.name),
      applied_at: String(row.applied_at),
    }));
}

/**
 * 执行迁移。
 *
 * **幂等**：同一份迁移清单跑两遍，第二遍全部跳过，不报错、不重复建表。
 *
 * @param sink 台账
 * @param migrations 迁移清单（按版本号升序）
 * @param now 执行时刻（ISO8601）
 */
export function applyMigrations(
  sink: MigrationSink,
  migrations: readonly { version: number; name: string; sql: string }[],
  now: string = new Date().toISOString(),
): MigrationResult {
  sink.exec(SCHEMA_MIGRATIONS_TABLE);

  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  const seen = new Set<number>();
  for (const migration of ordered) {
    if (seen.has(migration.version)) {
      throw new Error(`迁移版本号重复：${migration.version}`);
    }
    seen.add(migration.version);
  }

  const applied = new Set(listAppliedMigrations(sink).map((record) => record.version));
  let appliedCount = 0;
  let skippedCount = 0;

  for (const migration of ordered) {
    if (applied.has(migration.version)) {
      skippedCount += 1;
      continue;
    }
    sink.exec(migration.sql);
    sink.run('INSERT OR REPLACE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', [
      migration.version,
      migration.name,
      now,
    ]);
    appliedCount += 1;
  }

  return { applied: appliedCount, skipped: skippedCount, records: listAppliedMigrations(sink) };
}

/**
 * 查库现在到哪一版了（给 CLI 与体检用）。
 *
 * @param sink 台账
 * @param latest 迁移清单里的最高版本号
 */
export function migrationStatus(
  sink: MigrationSink,
  latest: number,
): { version: number; latest: number; up_to_date: boolean; records: MigrationRecord[] } {
  const records = listAppliedMigrations(sink);
  const version = records.reduce((max, record) => Math.max(max, record.version), 0);
  return { version, latest, up_to_date: version >= latest, records };
}
