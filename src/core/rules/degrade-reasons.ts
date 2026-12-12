/**
 * 降级原因码与中文标签（**纯数据，无任何 import**）。
 *
 * ── 为什么单独拆一个文件 ─────────────────────────────────────────────────
 *
 * `src/core/rules/degrade.ts` 要用判定内核（`classify.ts`）做落地状态判定，
 * 而判定内核里用了 `node:crypto`（事件版本指纹）——
 * 渲染层（浏览器上下文）**引不动**它。
 *
 * 界面上要显示「模型调用超时」这句话，就得能单独拿到这张码表，
 * 于是把「码 → 中文」这一层拆出来：
 *
 * - 引擎侧（`degrade.ts`）从这里取并再导出，**对外接口一个字没变**；
 * - 渲染层只引这个纯数据模块，不把 `node:crypto` 拖进浏览器包。
 *
 * 码表只有一处（这份文件），两边不会漂。
 */

/** 降级原因：模型为什么没能给出结论。 */
export const DEGRADE_REASONS = {
  /** 模型端点连不上（连接失败 / DNS 失败）。 */
  MODEL_UNREACHABLE: 'MODEL_UNREACHABLE',
  /** 模型调用超时。 */
  MODEL_TIMEOUT: 'MODEL_TIMEOUT',
  /** 模型返回 5xx。 */
  MODEL_SERVER_ERROR: 'MODEL_SERVER_ERROR',
  /** 模型凭据无效（401 / 403）：自动路径停止，须人工修配置。 */
  MODEL_AUTH_INVALID: 'MODEL_AUTH_INVALID',
  /** 结构化输出重试一次后仍不合法。 */
  MODEL_SCHEMA_INVALID: 'MODEL_SCHEMA_INVALID',
  /** 模型端点拒绝请求（HTTP 4xx 且非 401/403）：端点地址或模型名配错了。 */
  MODEL_REQUEST_REJECTED: 'MODEL_REQUEST_REJECTED',
} as const;

/** 降级原因。 */
export type DegradeReason = (typeof DEGRADE_REASONS)[keyof typeof DEGRADE_REASONS];

/** 降级原因的中文标签。 */
export const DEGRADE_REASON_LABELS: Readonly<Record<DegradeReason, string>> = {
  [DEGRADE_REASONS.MODEL_UNREACHABLE]: '模型端点不可达',
  [DEGRADE_REASONS.MODEL_TIMEOUT]: '模型调用超时',
  [DEGRADE_REASONS.MODEL_SERVER_ERROR]: '模型服务端报错（5xx）',
  [DEGRADE_REASONS.MODEL_AUTH_INVALID]: '模型凭据无效（401/403）',
  [DEGRADE_REASONS.MODEL_SCHEMA_INVALID]: '结构化输出重试后仍不合法',
  [DEGRADE_REASONS.MODEL_REQUEST_REJECTED]: '模型端点拒绝请求（HTTP 4xx，端点地址或模型名可能配错）',
};
