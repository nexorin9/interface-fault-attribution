/**
 * 影响面数据集：从本机台账拼出**界面一次取数**要拿到的全部内容。
 *
 * ── 为什么不是「界面自己查库」 ──────────────────────────────────────────
 *
 * 界面在浏览器上下文里，查不了 SQLite；而且**界面不该有两套口径**：
 * 界面里显示几笔、导出 CSV 里几笔，必须同源同值。
 * 所以取数只有这一条路：
 *
 * ```
 *   台账 ──collectImpact()──▶ 行 + 明细 ──buildImpactDataset()──▶ ImpactDataset
 *                                    │
 *                                    └──▶ 导出 CSV / JSON（同一批行）
 * ```
 *
 * 界面拿到的 `rows` 与导出的 CSV **逐字段同值**；界面额外要的
 * 失败步 / 建议动作 / 证据行 / 复核留痕在 `details` 里，与 `rows` 同序。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 * L67-74 —— 散在多处的应答被收进**一张路由表**，应答由等待者认领。
 * 融合后：散在事件表 / 证据表 / 归属表 / 判定表 / 工单表里的事实，
 * 被收进**一个数据包**，界面一次取走 —— 不让界面开五把查询，
 * 免得界面口径与导出口径各自漂移。
 */
import { existsSync, readFileSync } from 'node:fs';
import type {
  ImpactDataset,
  ImpactDatasetDetail,
  ImpactDatasetSource,
} from '../core/impact-dataset.ts';
import { collectImpact, type ExportFilter } from './export.ts';
import { Ledger, openLedger } from './repo.ts';

/** 构建影响面数据集的选项。 */
export interface BuildImpactDatasetOptions {
  /** 过滤条件（与导出的过滤条件同一套口径）。 */
  filter?: ExportFilter;
  /** 生成时刻（ISO8601；缺省取当前时间）。 */
  now?: string;
  /** 台账路径（写进包里，界面上让人知道数据是从哪儿读的）。 */
  ledgerPath?: string;
  /** 三个取数源的可用性（由主进程探活后传入）。 */
  sources?: ImpactDatasetSource[];
}

/**
 * 从台账拼出界面数据包。
 *
 * **单行组装失败只记一条告警**（warn-and-continue）：一行坏数据不许把
 * 整屏打没 —— 清单不全比清单里有一行报错更糟。
 *
 * @param ledger 台账
 * @param options 选项
 */
export function buildImpactDataset(
  ledger: Ledger,
  options: BuildImpactDatasetOptions = {},
): ImpactDataset {
  const collected = collectImpact(ledger, options.filter ?? {});

  // 降级态：模型不可达时走规则对账落下的记录。降级事件**不出可执行动作**，
  // 界面上要标成「待人工判读」，不能让值班工程师以为它跟已定位的一样。
  // 降级原因一并带出去 —— 界面要说得清「为什么这一条提交不了」。
  const degradedFps = new Set<string>();
  const degradeReasons = new Map<string, string>();
  for (const row of ledger.listDegradations()) {
    if (row.state === 'degraded') {
      degradedFps.add(row.event_fp);
      degradeReasons.set(row.event_fp, row.degrade_reason);
    }
  }

  const details: ImpactDatasetDetail[] = collected.details.map((detail, index) => {
    const eventFp = collected.rows[index]?.event_fp ?? '';
    return {
      occurred_at: detail.occurred_at,
      error_code: detail.error_code,
      delivery_state: detail.delivery_state,
      failed_step: detail.failed_step,
      suggested_action: detail.suggested_action,
      owner_role: detail.owner_role,
      machine_verdict: detail.machine_verdict,
      verdict_source: detail.verdict_source,
      ticket_id: detail.ticket_id,
      cluster_fp: detail.cluster_fp,
      degraded: degradedFps.has(eventFp),
      degrade_reason: degradeReasons.get(eventFp) ?? null,
      evidence: detail.evidence,
      review: detail.review,
    };
  });

  return {
    generated_at: options.now ?? new Date().toISOString(),
    source: 'ledger',
    ledger_path: options.ledgerPath ?? '',
    ledger_events: collected.ledger_events,
    rows: collected.rows,
    details,
    warnings: collected.warnings,
    sources: options.sources ?? [],
  };
}

/** 读一次影响面数据包时的路径参数。 */
export interface ReadImpactDatasetOptions {
  /** 台账路径 */
  ledgerPath: string;
  /** 快照路径（台账读不到时的退路） */
  snapshotPath?: string | undefined;
  /** 三个取数源的可用性 */
  sources?: ImpactDatasetSource[] | undefined;
  /** 生成时刻（ISO8601；缺省取当前时间） */
  now?: string | undefined;
}

/**
 * 读一次影响面数据包：**台账优先，台账读不到就退快照，两条都不行才抛错**。
 *
 * 退快照时不是装作没数据 —— 包里标 `source: 'snapshot'`，
 * 并在 `warnings` 里写明「台账为什么打不开、快照是什么时候的」。
 * 值班工程师一眼能看出手上这份数据是不是旧的。
 *
 * 本函数**不 import electron**（桌面主进程与 CLI 共用同一段逻辑，
 * 也因此能在 node 环境里直接测它的失败路径）。
 *
 * @param options 路径与源可用性
 */
export async function readImpactDataset(
  options: ReadImpactDatasetOptions,
): Promise<ImpactDataset> {
  const sources = options.sources ?? [];
  try {
    const { driver, driverName } = await openLedger(options.ledgerPath);
    const ledger = new Ledger(driver, driverName);
    const dataset = buildImpactDataset(ledger, {
      now: options.now ?? new Date().toISOString(),
      ledgerPath: options.ledgerPath,
      sources,
    });
    driver.close();
    return dataset;
  } catch (ledgerError) {
    const snapshot = options.snapshotPath ?? '';
    try {
      if (snapshot === '' || !existsSync(snapshot)) throw new Error('快照文件不存在');
      const raw = readFileSync(snapshot, 'utf8');
      const parsed = JSON.parse(raw) as ImpactDataset;
      if (!parsed || !Array.isArray(parsed.rows)) {
        throw new Error('快照结构不对：缺 rows 数组');
      }
      return {
        ...parsed,
        source: 'snapshot',
        sources: parsed.sources.length > 0 ? parsed.sources : sources,
        warnings: [
          ...parsed.warnings,
          `归因台账打不开（${ledgerError instanceof Error ? ledgerError.message : String(ledgerError)}），当前显示最近一次归因快照（${parsed.generated_at}）。`,
        ],
      };
    } catch (snapshotError) {
      throw new Error(
        `归因台账与快照都读不到：台账 ${options.ledgerPath} —— ${
          ledgerError instanceof Error ? ledgerError.message : String(ledgerError)
        }；快照 ${snapshot} —— ${
          snapshotError instanceof Error ? snapshotError.message : String(snapshotError)
        }`,
      );
    }
  }
}
