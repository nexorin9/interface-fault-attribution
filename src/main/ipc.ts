/**
 * 主进程 ↔ 渲染层的窄 IPC 通道。
 *
 * ── 纪律 ────────────────────────────────────────────────────────────────
 *
 * 1. **两条通道，各有各的边界**：
 *    - `attribution:list-impact` —— **只读**，把台账里的结论读出来给界面看；
 *    - `attribution:submit` —— **唯一写通道**，只递「事件指纹 + 逐条表态 +
 *      确认人」，放行判定、出站、状态推进全在主进程做
 *      （`src/main/submit.ts`）。界面点一下**不等于**派出一张单。
 * 2. **不开「万能 API」口子**（开了就会被当成后门）：渲染层能调的只有这两个。
 * 3. **失败要说人话**：台账打不开、路径不对、目录不存在，
 *    都得把原因原样带回去，界面据此显示错态与下一步动作。
 *
 * ── 分层 ────────────────────────────────────────────────────────────────
 *
 * 取数逻辑本体在 `src/ledger/impact-dataset.ts::readImpactDataset`
 * （台账优先 ⇒ 台账打不开退最近一次归因快照 ⇒ 两条都不行才抛错），
 * **不 import electron**，因此同一段代码既被桌面主进程用，也被 CLI 用，
 * 还能在 node 环境里直接测它的失败路径。
 * 提交逻辑本体在 `src/main/submit.ts`，同样**不 import electron**，
 * 因此能在 node 环境里对着本地替身端点真跑一遍。
 * 本文件只做 electron 相关的三件事：解析路径、注册通道、把错误包成结果。
 */
import { app, ipcMain } from 'electron';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { ImpactDataset } from '../core/impact-dataset.ts';
import { readImpactDataset } from '../ledger/impact-dataset.ts';
import { probeSources } from '../ledger/source-health.ts';
import { loadErrorCodeDictionarySafe } from './error-codes.ts';
import type { RuntimeStatusProvider } from './runtime-status.ts';
import {
  submitConclusionFromDesktop,
  type DesktopSubmitRequest,
  type DesktopSubmitResult,
} from './submit.ts';

/** IPC 通道名（渲染层只认这一个）。 */
export const CHANNEL_LIST_IMPACT = 'attribution:list-impact';

/**
 * 运行态通道名（**只读**，任务 39 新增）。
 *
 * 底部状态条要的四个事实（投递目录 / 队列深度 / 三源可用性 / 最近归因）
 * 都从这里取 —— 与托盘角标**同一份数据**（`RuntimeStatusProvider`），
 * 不会出现「角标说 3 条、状态条说 5 条」。
 */
export const CHANNEL_RUNTIME_STATUS = 'attribution:runtime-status';

/**
 * 提交通道名（**唯一的写通道**）。
 *
 * 渲染层能递上来的只有「事件指纹 + 逐条表态 + 确认人」；
 * 放行判定、出站、状态推进全在主进程做（`src/main/submit.ts`）。
 */
export const CHANNEL_SUBMIT = 'attribution:submit';

/**
 * 错误码字典通道名（**只读**，任务 42 新增）。
 *
 * 界面看到一串 `MODEL_TIMEOUT` 时，要能立刻翻成「什么意思 + 怎么修」。
 * 字典在主进程读（渲染层不碰文件系统），通过这条窄通道递过去 ——
 * 界面与 CLI 读的是**同一份** `data/error-codes.json`。
 */
export const CHANNEL_ERROR_CODES = 'attribution:error-codes';

/** 应用根目录（开发态 = 项目根；打包态由 `app.getAppPath()` 给出）。 */
function appRoot(): string {
  try {
    return app.getAppPath();
  } catch {
    return process.cwd();
  }
}

/** 台账路径：环境变量优先，否则落在应用根的 `data/` 下。 */
export function ledgerPath(): string {
  const configured = process.env.CF_LEDGER_PATH;
  if (configured !== undefined && configured.trim() !== '') {
    return isAbsolute(configured) ? configured : resolve(appRoot(), configured);
  }
  return resolve(appRoot(), 'data/attribution.sqlite');
}

/** 快照路径：台账打不开时的退路。 */
export function snapshotPath(): string {
  const configured = process.env.CF_IMPACT_SNAPSHOT;
  if (configured !== undefined && configured.trim() !== '') {
    return isAbsolute(configured) ? configured : resolve(appRoot(), configured);
  }
  return resolve(appRoot(), 'out/impact-view.json');
}

/**
 * 读一次影响面数据包（桌面主进程侧入口）。
 *
 * @param path 台账路径（缺省按环境变量 / 应用根解析）
 */
export async function loadImpactDataset(path: string = ledgerPath()): Promise<ImpactDataset> {
  return readImpactDataset({
    ledgerPath: path,
    snapshotPath: snapshotPath(),
    sources: probeSources(),
  });
}

/** 注册 IPC 通道（主进程启动时调一次）。 */
export function registerIpcHandlers(options: { provider?: RuntimeStatusProvider } = {}): void {
  ipcMain.handle(CHANNEL_LIST_IMPACT, async () => {
    try {
      const dataset = await loadImpactDataset();
      return { ok: true, dataset };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  // 运行态（只读）：底部状态条与托盘角标取的是同一份快照。
  // 没装运行态提供器时也返回 ok + 空状态 —— 界面显示「未配置」，
  // 而不是把整个状态条渲染成错误态。
  ipcMain.handle(CHANNEL_RUNTIME_STATUS, async () => {
    try {
      const status = options.provider
        ? options.provider.getStatus(probeSources())
        : undefined;
      return { ok: true, status };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  // 唯一的写通道：人工确认闸门 → 出站 → 状态机 → 回填台账，全在主进程。
  // 渲染层**递不进来**令牌，也**不能**绕过闸门直接出站。
  ipcMain.handle(
    CHANNEL_SUBMIT,
    async (_event, request: DesktopSubmitRequest): Promise<DesktopSubmitResult> => {
      try {
        return await submitConclusionFromDesktop(request, { ledgerPath: ledgerPath() });
      } catch (error) {
        return {
          ok: false,
          code: 'SUBMIT_ERROR',
          message: `提交失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  );

  // 错误码字典（只读）：界面用它把一个码翻成「什么意思 + 怎么修」。
  // 字典读不出来时**不报错退出** —— 界面显示兜底说明即可，
  // 不能因为一份配置文件读不到就让整块界面挂掉。
  ipcMain.handle(CHANNEL_ERROR_CODES, async () => {
    const loaded = loadErrorCodeDictionarySafe();
    return {
      ok: loaded.error === null,
      dictionary: loaded.dictionary,
      error: loaded.error ?? undefined,
    };
  });
}

/** 台账文件是否在（启动时打一行日志用）。 */
export function ledgerExists(path: string = ledgerPath()): boolean {
  return existsSync(path) && statSync(path).isFile();
}
