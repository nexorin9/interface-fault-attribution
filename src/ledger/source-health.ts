/**
 * 三个取数源的可用性探活。
 *
 * ── 只报看得见的事实 ────────────────────────────────────────────────────
 *
 * | 源 | 能确认的 | 不能确认的 |
 * |---|---|---|
 * | 网关日志投递目录 | 目录在不在（`existsSync`） | 里面有没有新失败日志 |
 * | HIS 只读视图 | 凭据位 `CF_HIS_DSN` 配没配 | 连没连上、视图结构变没变 |
 * | 院内 ITSM | `CF_ITSM_BASE_URL` / `CF_ITSM_TOKEN` 配没配 | 服务端通不通 |
 *
 * 所以状态分三档：`ready`（本机已就绪）/ `configured`（配了但本轮没探活）/
 * `unavailable`（没配或探活失败）。
 *
 * **不把「配了」说成「已接入」** —— 界面顶部那一行是值班工程师判断
 * 「是不是源挂了」的唯一依据，撒谎比缺信息更贵。
 */
import { existsSync } from 'node:fs';
import type { ImpactDatasetSource } from '../core/impact-dataset.ts';

/**
 * 探活三个取数源。
 *
 * @param env 环境变量（缺省读 `process.env`；测试可注入）
 * @returns 三个源的状态（顺序固定：网关日志 / HIS 只读视图 / 院内 ITSM）
 */
export function probeSources(env: NodeJS.ProcessEnv = process.env): ImpactDatasetSource[] {
  const logDir = env.CF_GW_LOG_DIR;
  const gwReady = logDir !== undefined && logDir.trim() !== '' && existsSync(logDir);
  const gw: ImpactDatasetSource = {
    id: 'file-drop',
    label: '网关日志',
    state: gwReady ? 'ready' : 'unavailable',
    available: gwReady,
  };
  if (!gwReady) {
    gw.reason =
      logDir === undefined || logDir.trim() === ''
        ? '未配置 CF_GW_LOG_DIR'
        : `投递目录不存在：${logDir}`;
  }

  const dsn = env.CF_HIS_DSN;
  const hisConfigured = dsn !== undefined && dsn.trim() !== '';
  const his: ImpactDatasetSource = {
    id: 'sql-view',
    label: 'HIS 只读视图',
    state: hisConfigured ? 'configured' : 'unavailable',
    available: hisConfigured,
  };
  his.reason = hisConfigured ? '已配置，本轮未探活' : '未配置 CF_HIS_DSN';

  const itsmUrl = env.CF_ITSM_BASE_URL;
  const itsmToken = env.CF_ITSM_TOKEN;
  const itsmConfigured = (itsmUrl ?? '').trim() !== '' && (itsmToken ?? '').trim() !== '';
  const itsm: ImpactDatasetSource = {
    id: 'http-itsm',
    label: '院内 ITSM',
    state: itsmConfigured ? 'configured' : 'unavailable',
    available: itsmConfigured,
  };
  itsm.reason = itsmConfigured
    ? '已配置，本轮未探活'
    : '未配置 CF_ITSM_BASE_URL / CF_ITSM_TOKEN';

  return [gw, his, itsm];
}
