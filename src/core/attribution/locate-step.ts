/**
 * 失败步定位 + 置信度分层 + 证据回验（判定内核 v2 · 任务 21）。
 *
 * ── 这个模块解决什么 ──────────────────────────────────────────────────
 *
 * 判定内核 v1（`verdict.ts`）回答的是「**影响了哪几笔业务单据**」。
 * 值班工程师真正要动手修的时候，还要知道第二件事：
 *
 * > 这笔单是**结算清单上传**接口挂在**目标库连不上**这一环，
 * > 还是挂在**报文组装**这一环？—— 前者找 DBA，后者改我们自己的组装代码。
 *
 * v1 的做法是拿错误码查一张**粗粒度对照表**（`classify.ts` 的 `STAGE_RULES`），
 * 三个问题解决不了：
 *
 * 1. **只看错误码会看错**：`ORA-12541`（连不上）与 `ORA-01000`（回包解不开）
 *    在某些网关日志里是**同一条异常链**的两端，只看错误码会判错环节；
 * 2. **只看错误码会看漏**：`HIS:ORA-12541: TNS:no listener` 归一化后只剩
 *    `ORA-12541`，真正点明「监听器没起来」的 `no listener` 只在**日志正文**里；
 * 3. **错误码每天新增**（任务 22 的零样本归类就是为这件事准备的）：
 *    字典外的码，规则查不到 ⇒ 只能靠模型从三段措辞不一致的证据里读出来。
 *
 * 所以本模块做三件事：
 *
 * 1. **失败步分类器** = **确定性规则**（错误码 / 语义码 / 日志正文特征）
 *    × **模型判定**（模型在候选集合内给出失败步）。两侧一致才给高置信度；
 * 2. **置信度分层**（高 / 中 / 低 / 待人工）：低与待人工**自动降为待人工**，
 *    **不得产出 `needs_resend`** —— 定位不准就不许动手补发；
 * 3. **证据回验**：模型引用的每个证据编号都必须能在**本次已加载的证据集**里
 *    回查到；回查不到 ⇒ **拒判**（模型编了个不存在的编号，或结论被人手改过）。
 *
 * ── 三条不可协商的纪律 ──────────────────────────────────────────────────
 *
 * 1. **两个来源对不上，就不认定**。规则说「连接」、模型说「落库」——
 *    本模块**不取「最像的一个」**，而是判「未定位」并转人工。
 *    这与任务 7 的歧义拒判、任务 11 的收敛门槛是同一条纪律。
 * 2. **模型说的失败步必须能被映射回枚举**。映射不上（说得太含糊）**不算数**，
 *    不猜、不硬套；映射到**多个**环节（说得自相矛盾）也不算数。
 * 3. **结论三件套缺一不可**：失败步 + 受影响单号 + 依据行。
 *    缺任何一件，这条结论**不输出**（`checkConclusionTriple`）。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现 1：`github_ref/macro/crates/agent_session/src/domain/connection.rs`
 * 文件头 L18-19 与 `Routes::route()` L98-121
 *
 * ```rust
 * //! Routing is the part that has to be exact. Every inbound frame is logged to
 * //! a session's transcript, which is that session's durable history, so a
 * //! misrouted frame is not a delivery bug but a corrupted record.
 * …
 * /// A response is claimed by whoever is waiting for it, and
 * /// the expectation is consumed - a second answer to one request has no owner.
 * ```
 *
 * —— 源产品对「这条应答归谁」的要求是**精确**：归错了不是投递故障，
 * 而是**记录损坏**。源产品的做法是「应答由等待者认领，期望值一次性消费」。
 * 融合后：失败步定位是同一件事的**语义版本** —— 两个来源（规则 / 模型）
 * 对同一环节的判断必须**互相印证**才敢写进结论单；对不上就判「未定位」，
 * **不写进结论单**，宁可让值班工程师多看一眼。
 * 这正是「misrouted frame is a corrupted record」的院内版：
 * **猜错一个失败步，结论单就会把责任派给错误的人。**
 *
 * 参考实现 2：`github_ref/macro/apps/web/src/features/block-agent/primitives/create-connector-continuation.ts`
 * L24 / L37（`revision` 门禁）
 *
 * ```ts
 * const revision = deps.revision();
 * …
 * if (deps.disabled() || revision !== deps.revision()) {
 *   deps.notify(`${app.name} connected. Send a message when you are ready to continue.`);
 *   return;
 * }
 * ```
 *
 * —— 源产品在「继续跑之前」比对一次版本，变了就**停下让人重新看**。
 * 融合后：置信度分层就是这条语义 ——
 * 定位把握不大（低 / 待人工）时**不许自动往下走**（不许补发），
 * 必须退回人工复核。
 *
 * 参考实现 3：`github_ref/macro/crates/agent_runtime_protocol/src/testing.rs`
 * L87-95（「同一份 transcript 两个方向逐条比对」）
 *
 * —— 源产品的契约测试要求**同一个对象在两个视角下逐条相等**。
 * 融合后：证据回验要求模型引用的证据编号与**本次实际发出的证据集**
 * 逐条对得上；有一条对不上，这条结论就不能用。
 */

import { ERROR_CODE_SEMANTIC_MAP, normalizeErrorCode } from '../fingerprint/normalize.ts';
import {
  CONFIDENCE_TIERS,
  FAILURE_STAGES,
  type ConfidenceTier,
  type FailureEvent,
  type FailureStage,
  type VerdictKind,
} from '../types.ts';

// ── 失败步枚举（从 `types.ts` 转出，调用方不必改 import 路径）────────────

export { FAILURE_STAGES };
export type { ConfidenceTier, FailureStage };

/** 失败步的中文说明（进结论单正文）。 */
export const FAILURE_STAGE_LABELS: Readonly<Record<FailureStage, string>> = {
  [FAILURE_STAGES.CONNECT]: '连接：目标库或对端服务连不上',
  [FAILURE_STAGES.AUTH]: '鉴权：账号、口令或权限被拒',
  [FAILURE_STAGES.BUILD_PAYLOAD]: '报文组装：报文本身有问题（字段缺、目标不存在、格式不对）',
  [FAILURE_STAGES.SEND]: '发送：发出去了但没等到应答',
  [FAILURE_STAGES.PARSE_RESPONSE]: '应答解析：对端回的内容解不开',
  [FAILURE_STAGES.PERSIST]: '落库：写不进去（唯一键冲突、死锁）',
  [FAILURE_STAGES.UNKNOWN]: '未定位：规则与模型都没给出可判定的环节',
};

// ── ① 确定性规则 ────────────────────────────────────────────────────────

/** 规则匹配的取材范围。 */
export type StageScope = 'code' | 'text' | 'both';

/** 一条失败步特征。 */
export interface StageSignature {
  /** 规则编号（`S1`…）。进结论单的依据行，便于事后核验「为什么判成这一环」。 */
  id: string;
  /** 命中的失败步。 */
  stage: FailureStage;
  /** 取材范围：错误码 / 日志正文 / 两者。 */
  scope: StageScope;
  /** 特征正则。 */
  pattern: RegExp;
  /** 中文依据（一句话）：这个特征为什么指向这个环节。 */
  basis: string;
  /** 命中即认为可信的置信度（0–1）。 */
  confidence: number;
}

/**
 * 失败步特征表（确定性侧的真源）。
 *
 * 顺序敏感：**先匹配到的先生效**，更具体的排在前面。
 *
 * 取材范围说明：
 *
 * - `code` —— 只看错误码与其语义码（`ORA-12541` / `DB-UNREACHABLE`）；
 * - `text` —— 只看**日志正文**（`TNS:no listener` 这类点明现场的措辞，
 *   归一化后会被砍掉，只在正文里）；
 * - `both` —— 两边都看。
 */
export const STAGE_SIGNATURES: readonly StageSignature[] = [
  {
    id: 'S1',
    stage: FAILURE_STAGES.AUTH,
    scope: 'both',
    pattern:
      /ORA-01017|ORA-28000|ORA-28001|ORA-28002|invalid\s+username|invalid\s+password|password|credential|unauthori|forbidden|\b401\b|\b403\b|口令|密码|权限不足|认证失败|鉴权失败/i,
    basis: '凭据 / 权限被拒的特征（ORA-01017、ORA-28000、HTTP 401/403、口令错误）⇒ 卡在鉴权',
    confidence: 0.95,
  },
  {
    id: 'S2',
    stage: FAILURE_STAGES.BUILD_PAYLOAD,
    scope: 'both',
    pattern:
      /ORA-00942|ORA-00904|ORA-00933|ORA-01400|ORA-01722|invalid\s+identifier|invalid\s+number|does\s+not\s+exist|syntax\s+error|字段缺失|缺少字段|参数错误|报文格式|无法组装/i,
    basis: '「对象不存在 / 字段缺失 / 格式不对」类特征（ORA-00942、ORA-00904）⇒ 卡在报文组装',
    confidence: 0.92,
  },
  {
    id: 'S3',
    stage: FAILURE_STAGES.PERSIST,
    scope: 'both',
    pattern:
      /ORA-00001|ORA-00060|ORA-01555|unique\s+constraint|deadlock|duplicate\s+key|违反唯一|唯一键冲突|死锁|写入失败|落库失败/i,
    basis: '「唯一键冲突 / 死锁 / 写入失败」类特征（ORA-00001、ORA-01555）⇒ 卡在落库',
    confidence: 0.93,
  },
  {
    id: 'S4',
    stage: FAILURE_STAGES.PARSE_RESPONSE,
    scope: 'both',
    pattern:
      /ORA-01000|malformed|unexpected\s+token|parse\s+error|json\s+parse|xml\s+parse|报文解析|解析失败|反序列化|响应格式/i,
    basis: '「回包解不开 / 格式不符」类特征（ORA-01000、malformed、unexpected token）⇒ 卡在应答解析',
    confidence: 0.9,
  },
  {
    id: 'S5',
    stage: FAILURE_STAGES.SEND,
    scope: 'both',
    pattern: /ORA-12170|ORA-12547|read\s+timeout|broken\s+pipe|等待应答|应答超时|发送超时|写入超时/i,
    basis: '「发出去了但没等到应答」类特征（ORA-12170、ORA-12547）⇒ 卡在发送',
    confidence: 0.93,
  },
  {
    id: 'S6',
    stage: FAILURE_STAGES.CONNECT,
    scope: 'both',
    pattern:
      /ORA-12541|ORA-12154|ORA-12502|ORA-12514|TNS-12535|TNS-12560|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|no\s+listener|listener\s+not\s+found|目标库不可达|无法连接|连接失败|连接被关闭|连不上/i,
    basis: '「连不上 / 目标不可达 / 监听器没起来」类特征（ORA-12541、TNS:no listener）⇒ 卡在连接',
    confidence: 0.95,
  },
  {
    id: 'S7',
    stage: FAILURE_STAGES.CONNECT,
    scope: 'text',
    pattern: /SQLRecoverableException|connection\s+was\s+closed|no\s+route\s+to\s+host|network\s+is\s+unreachable/i,
    basis: '异常正文点名「连接被关闭 / 网络不可达」⇒ 卡在连接（错误码里看不出来，只能看正文）',
    confidence: 0.88,
  },
  {
    id: 'S8',
    stage: FAILURE_STAGES.SEND,
    scope: 'text',
    pattern: /SocketTimeoutException|Read\s+timed\s+out|no\s+response\s+from|应答无返回/i,
    basis: '异常正文点名「读超时 / 对端无应答」⇒ 卡在发送',
    confidence: 0.88,
  },
];

/** 全部特征规则编号（不含语义码表那一档）。 */
export const STAGE_SIGNATURE_IDS: readonly string[] = STAGE_SIGNATURES.map((item) => item.id);

/**
 * 全部失败步规则编号 —— `locateRuleStage` 可能返回的**每一个**编号。
 *
 * `S0` 是语义码表（字典口径，优先级最高），`S1` 起是特征表。
 * 结论单的「依据行」引用的是这里的编号，所以这张表必须能穷举。
 */
export const STAGE_RULE_IDS: readonly string[] = ['S0', ...STAGE_SIGNATURE_IDS];

/**
 * 语义码 → 失败步。
 *
 * 语义码是本院**错误码字典**的一层（`normalize.ts` 的 `ERROR_CODE_SEMANTIC_MAP`），
 * 它把「厂商码」与「等价家族」折叠成统一语义码。
 * 这一层是**字典外错误码**（任务 22 的零样本归类）之前的兜底：
 * 字典里有 ⇒ 环节可判；字典里没有 ⇒ 交给模型 + 日志正文。
 */
export const SEMANTIC_STAGE_MAP: Readonly<Record<string, FailureStage>> = {
  'DB-UNREACHABLE': FAILURE_STAGES.CONNECT,
  'DB-OBJECT-MISSING': FAILURE_STAGES.BUILD_PAYLOAD,
  'DB-INVALID-CURSOR': FAILURE_STAGES.AUTH,
  'DB-INVALID-NUMBER': FAILURE_STAGES.BUILD_PAYLOAD,
  'DB-CURSOR-CLOSED': FAILURE_STAGES.BUILD_PAYLOAD,
  'HTTP-SERVER-ERROR': FAILURE_STAGES.SEND,
  'HTTP-CLIENT-ERROR': FAILURE_STAGES.BUILD_PAYLOAD,
  'NET-TIMEOUT': FAILURE_STAGES.SEND,
  'NET-UNREACHABLE': FAILURE_STAGES.CONNECT,
  'NET-RESET': FAILURE_STAGES.CONNECT,
  'AUTH-FAILED': FAILURE_STAGES.AUTH,
  'DEVICE-OFFLINE': FAILURE_STAGES.CONNECT,
  'DEVICE-NOT-READY': FAILURE_STAGES.SEND,
};

/** 规则命中的一次结果。 */
export interface RuleHit {
  /** 命中哪一条特征。 */
  rule_id: string;
  /** 命中的失败步。 */
  stage: FailureStage;
  /** 中文依据。 */
  basis: string;
  /** 命中时的置信度。 */
  confidence: number;
  /** 命中的原文片段（截断到 120 字，进结论单便于核对）。 */
  matched: string;
}

/**
 * 命中原文片段的最大长度（进结论单时截断）。 */
const MATCH_SNIPPET_LIMIT = 120;

/**
 * 规则侧取材：错误码的三种形态拼成一个 haystack。
 *
 * - **原样**：未经归一化的错误码（可能带厂商前缀与尾部说明）；
 * - **归一**：去掉厂商前缀与尾部说明后的码；
 * - **语义**：查语义码表得到的统一语义码。
 *
 * 三样都留着，是因为归一化会砍掉现场措辞（`TNS:no listener` 会被砍成 `ORA-12541`），
 * 而那部分信息在**日志正文**里另有出处。
 *
 * @param error_code 原始错误码
 */
function buildCodeHaystack(error_code: string | undefined): string {
  const raw = (error_code ?? '').trim().toUpperCase();
  if (raw === '') return '';
  const normalized = normalizeErrorCode(error_code).toUpperCase();
  const semantic = (ERROR_CODE_SEMANTIC_MAP[normalized] ?? normalized).toUpperCase();
  return `${raw} ${normalized} ${semantic}`;
}

/**
 * 规则侧取材：日志正文。
 *
 * 只取**网关日志**证据（`gateway-log`）—— HIS 视图行与工单描述里的话
 * 是业务措辞，拿去匹配技术特征只会误判。
 *
 * @param event 失败事件
 */
function buildTextHaystack(event: FailureEvent): string {
  return event.evidence_refs
    .filter((ref) => ref.source === 'gateway-log')
    .map((ref) => ref.snippet ?? '')
    .join(' \n ');
}

/**
 * 用确定性规则定位失败步。
 *
 * 顺序：`语义码表` → `特征表`。语义码表命中即返回（它是本院字典的正式口径）；
 * 特征表按顺序匹配，先中先生效。
 *
 * @param error_code 原始错误码
 * @param log_text 日志正文（网关日志证据拼接）
 */
export function locateRuleStage(
  error_code: string | undefined,
  log_text: string,
): RuleHit | undefined {
  const haystack = buildCodeHaystack(error_code);

  // ① 语义码表（字典口径，优先级最高）。
  if (haystack !== '') {
    for (const token of haystack.split(' ')) {
      const stage = SEMANTIC_STAGE_MAP[token];
      if (stage !== undefined) {
        return {
          rule_id: 'S0',
          stage,
          basis: `错误码语义表命中 ${token} ⇒ ${FAILURE_STAGE_LABELS[stage]}`,
          confidence: 0.94,
          matched: token,
        };
      }
    }
  }

  // ② 特征表。
  for (const signature of STAGE_SIGNATURES) {
    const useCode = signature.scope === 'code' || signature.scope === 'both';
    const useText = signature.scope === 'text' || signature.scope === 'both';

    if (useCode && haystack !== '') {
      const found = haystack.match(signature.pattern);
      if (found !== null) {
        return {
          rule_id: signature.id,
          stage: signature.stage,
          basis: signature.basis,
          confidence: signature.confidence,
          matched: truncate(found[0]),
        };
      }
    }

    if (useText && log_text !== '') {
      const found = log_text.match(signature.pattern);
      if (found !== null) {
        return {
          rule_id: signature.id,
          stage: signature.stage,
          basis: signature.basis,
          confidence: signature.confidence,
          matched: truncate(found[0]),
        };
      }
    }
  }

  return undefined;
}

/**
 * 粗粒度猜失败步（**只看错误码**，没有日志正文）。
 *
 * 保留这个函数是为了兼容既有调用方（`batch.ts` 聚簇 / `degrade.ts` 降级对账 /
 * `confusion-matrix.ts` 评估）—— 它们手里只有一个错误码，
 * 判定内核 v2 的完整能力（正文特征 + 模型印证）用不上。
 * 判定内核自己走 `locateFailureStep`。
 *
 * @param error_code 原始错误码
 */
export function guessFailureStage(error_code: string | undefined): FailureStage {
  const hit = locateRuleStage(error_code, '');
  return hit?.stage ?? FAILURE_STAGES.UNKNOWN;
}

/**
 * 截断命中片段。
 *
 * @param text 原文
 */
function truncate(text: string): string {
  const value = (text ?? '').trim();
  return value.length <= MATCH_SNIPPET_LIMIT ? value : `${value.slice(0, MATCH_SNIPPET_LIMIT)}…`;
}

// ── ② 模型给的失败步 → 枚举 ─────────────────────────────────────────────

/** 各失败步在模型措辞里的关键词（短语级，避免子串互相咬住）。 */
export const MODEL_STAGE_KEYWORDS: Readonly<Record<FailureStage, readonly string[]>> = {
  [FAILURE_STAGES.CONNECT]: ['连接', '建连', '网络', '不可达', '连不上', 'connect', '监听', '端口'],
  [FAILURE_STAGES.AUTH]: [
    '鉴权',
    '认证',
    '授权',
    '口令',
    '密码',
    '权限',
    '账号',
    '凭据',
    'auth',
    'credential',
    'unauthorized',
    'forbidden',
  ],
  [FAILURE_STAGES.BUILD_PAYLOAD]: ['报文组装', '组装', '参数', '字段', '格式', 'payload', 'build'],
  [FAILURE_STAGES.SEND]: ['发送', '写出', '投递', '超时', 'timeout', 'send'],
  [FAILURE_STAGES.PARSE_RESPONSE]: ['应答', '响应', '解析', '回包', '反序列化', 'parse', 'response'],
  [FAILURE_STAGES.PERSIST]: ['落库', '入库', '写库', '保存', '提交', 'insert', 'persist', 'commit', '唯一键', '死锁'],
  [FAILURE_STAGES.UNKNOWN]: [],
};

/** 模型措辞里常见的尾部修饰（去掉后再匹配枚举）。 */
const MODEL_STAGE_SUFFIXES = ['失败', '阶段', '环节', '不成功', '异常', '错误', '出问题', '上'];

/** 模型给的失败步映射结果。 */
export interface ModelStageMapping {
  /** 映射到的枚举（映射不上时为 undefined）。 */
  stage?: FailureStage | undefined;
  /** 模型原文（去空白后）。 */
  raw: string;
  /** 是否**逐字**命中枚举。 */
  exact: boolean;
  /** 是否命中多个环节（自相矛盾 ⇒ 不采信）。 */
  ambiguous: boolean;
  /** 命中的关键词（自相矛盾时用来解释「为什么不算数」）。 */
  matched: string[];
  /** 中文说明（为什么采信 / 为什么不采信）。 */
  note: string;
}

/**
 * 把模型给的失败步映射回枚举。
 *
 * 三步：
 *
 * 1. **逐字命中**：模型直接写了枚举里的名字（提示里列了六个环节，模型多半照抄）；
 * 2. **去掉尾部修饰**再逐字命中（「落库失败」→「落库」）；
 * 3. **关键词扫描**：按短语关键词扫描，**命中唯一一个**环节才采信；
 *    命中多个 ⇒ 自相矛盾，**不采信**（不取「最像的一个」）。
 *
 * 三步都不成立 ⇒ 映射不上，**当作模型没给**（不是「判未定位」的凭据）。
 *
 * @param text 模型给的失败步原文
 */
export function mapModelStage(text: string | undefined): ModelStageMapping {
  const raw = (text ?? '').trim();
  if (raw === '') {
    return { raw: '', exact: false, ambiguous: false, matched: [], note: '模型未给出失败步' };
  }

  const enumValues = Object.values(FAILURE_STAGES) as readonly string[];

  // ① 逐字命中。
  if (enumValues.includes(raw)) {
    return {
      stage: raw as FailureStage,
      raw,
      exact: true,
      ambiguous: false,
      matched: [raw],
      note: `模型给出的失败步「${raw}」与环节枚举逐字一致`,
    };
  }

  // ② 去掉尾部修饰再逐字命中。
  let stripped = raw;
  for (const suffix of MODEL_STAGE_SUFFIXES) {
    if (stripped.length > suffix.length && stripped.endsWith(suffix)) {
      stripped = stripped.slice(0, stripped.length - suffix.length);
      break;
    }
  }
  if (stripped !== raw && enumValues.includes(stripped)) {
    return {
      stage: stripped as FailureStage,
      raw,
      exact: false,
      ambiguous: false,
      matched: [stripped],
      note: `模型给出的失败步「${raw}」去掉尾部修饰后命中环节「${stripped}」`,
    };
  }

  // ③ 关键词扫描。
  const haystack = raw.toLowerCase();
  const hitStages: FailureStage[] = [];
  const matched: string[] = [];
  for (const [stage, keywords] of Object.entries(MODEL_STAGE_KEYWORDS) as [FailureStage, readonly string[]][]) {
    for (const keyword of keywords) {
      if (haystack.includes(keyword.toLowerCase())) {
        if (!hitStages.includes(stage)) hitStages.push(stage);
        matched.push(`${stage}←${keyword}`);
        break;
      }
    }
  }

  if (hitStages.length === 1) {
    return {
      stage: hitStages[0] as FailureStage,
      raw,
      exact: false,
      ambiguous: false,
      matched,
      note: `模型给出的失败步「${raw}」按关键词命中环节「${hitStages[0]}」`,
    };
  }

  if (hitStages.length > 1) {
    return {
      raw,
      exact: false,
      ambiguous: true,
      matched,
      note: `模型给出的失败步「${raw}」同时指向 ${hitStages.join(' / ')}：自相矛盾，不采信`,
    };
  }

  return {
    raw,
    exact: false,
    ambiguous: false,
    matched: [],
    note: `模型给出的失败步「${raw}」不在环节枚举内，也不匹配任何关键词：按「模型未给出」处理`,
  };
}

// ── ③ 置信度分层 ────────────────────────────────────────────────────────

/** 置信度分层阈值。 */
export interface ConfidenceThresholds {
  /** 高档门槛（且需两侧互印）。 */
  high: number;
  /** 中档门槛。 */
  medium: number;
  /** 低档门槛；低于此 ⇒ 待人工。 */
  low: number;
}

/** 默认阈值。 */
export const DEFAULT_CONFIDENCE_THRESHOLDS: ConfidenceThresholds = {
  high: 0.85,
  medium: 0.65,
  low: 0.35,
};

/** 置信度分层的中文标签。 */
export const CONFIDENCE_TIER_LABELS: Readonly<Record<ConfidenceTier, string>> = {
  [CONFIDENCE_TIERS.HIGH]: '高',
  [CONFIDENCE_TIERS.MEDIUM]: '中',
  [CONFIDENCE_TIERS.LOW]: '低',
  [CONFIDENCE_TIERS.MANUAL]: '待人工',
};

/**
 * 解析并校验置信度阈值。非法**直接抛错**，不静默回退默认值。
 *
 * @param thresholds 阈值
 */
export function resolveConfidenceThresholds(
  thresholds: ConfidenceThresholds = DEFAULT_CONFIDENCE_THRESHOLDS,
): ConfidenceThresholds {
  const { high, medium, low } = thresholds;
  for (const [name, value] of [
    ['high', high],
    ['medium', medium],
    ['low', low],
  ] as const) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`置信度阈值 ${name} 非法：${value}（须为 0 与 1 之间的数字）`);
    }
  }
  if (!(low <= medium && medium <= high)) {
    throw new Error(`置信度阈值顺序非法：须满足 low ≤ medium ≤ high（当前 ${low} / ${medium} / ${high}）`);
  }
  return { high, medium, low };
}

/**
 * 定置信度分层。
 *
 * 两条附加约束：
 *
 * 1. **单侧定位封顶为「中」**：只有规则或只有模型给出定位时，
 *    无论置信度多高都**不算「高」** —— 没互相印证过；
 * 2. **低于低档门槛 ⇒ 待人工**：连把握都没有的事不许自动往下走。
 *
 * @param confidence 合并后的置信度（0–1）
 * @param corroborated 规则与模型是否互相印证
 * @param thresholds 阈值
 */
export function resolveConfidenceTier(
  confidence: number,
  corroborated: boolean,
  thresholds: ConfidenceThresholds = DEFAULT_CONFIDENCE_THRESHOLDS,
): ConfidenceTier {
  const cfg = resolveConfidenceThresholds(thresholds);
  if (!Number.isFinite(confidence) || confidence < cfg.low) return CONFIDENCE_TIERS.MANUAL;
  if (corroborated && confidence >= cfg.high) return CONFIDENCE_TIERS.HIGH;
  if (confidence >= cfg.medium) return CONFIDENCE_TIERS.MEDIUM;
  return CONFIDENCE_TIERS.LOW;
}

// ── ④ 证据回验 ──────────────────────────────────────────────────────────

/** 证据回验结果。 */
export interface EvidenceVerification {
  /** 是否全部回查得到。 */
  ok: boolean;
  /** 回查得到的证据（编号 → 定位串）。 */
  resolved: { id: string; locator: string }[];
  /** 回查不到的编号（空 = 全能回查）。 */
  unresolved: string[];
}

/**
 * 证据回验：模型引用的每个编号都必须能在**本次已加载的证据集**里找到。
 *
 * 找不到有两种可能：模型编了个不存在的编号；结论被人手改过。
 * 两种都不能放行 —— 所以**回查不到即拒判**。
 *
 * @param cited 模型引用的编号（`E1` / `E2` …）
 * @param index 编号 → 证据（结构上只要有 `locator` 就行）
 */
export function verifyEvidenceIds(
  cited: readonly string[],
  index: ReadonlyMap<string, { readonly locator: string }>,
): EvidenceVerification {
  const resolved: { id: string; locator: string }[] = [];
  const unresolved: string[] = [];

  for (const raw of cited) {
    const id = (raw ?? '').trim();
    if (id === '') continue;
    const hit = index.get(id);
    if (hit === undefined) {
      unresolved.push(id);
      continue;
    }
    if (!resolved.some((item) => item.id === id)) {
      resolved.push({ id, locator: hit.locator });
    }
  }

  return { ok: unresolved.length === 0, resolved, unresolved };
}

// ── ⑤ 结论三件套 ────────────────────────────────────────────────────────

/** 结论三件套：失败步 + 受影响单号 + 依据行。 */
export interface ConclusionTriple {
  /** 失败步。 */
  failed_step?: string | undefined;
  /** 受影响业务单号。 */
  affected_business_keys?: readonly string[] | undefined;
  /** 依据行（证据定位串或官方依据条款）。 */
  basis?: readonly string[] | undefined;
}

/** 三件套齐备性检查结果。 */
export interface TripleCheck {
  /** 是否齐备。 */
  ok: boolean;
  /** 缺了哪几件（空 = 齐备）。 */
  missing: string[];
}

/**
 * 检查结论三件套齐不齐。
 *
 * 缺任何一件 ⇒ 这条结论**不输出**（`locateFailureStep` 的调用方据此拒判）。
 *
 * @param conclusion 结论单草稿
 */
export function checkConclusionTriple(conclusion: ConclusionTriple): TripleCheck {
  const missing: string[] = [];
  if ((conclusion.failed_step ?? '').trim() === '') missing.push('失败步');
  if ((conclusion.affected_business_keys ?? []).filter((key) => key.trim() !== '').length === 0) {
    missing.push('受影响单号');
  }
  if ((conclusion.basis ?? []).filter((item) => item.trim() !== '').length === 0) missing.push('依据行');
  return { ok: missing.length === 0, missing };
}

// ── ⑥ 失败步定位（规则 × 模型）──────────────────────────────────────────

/** 失败步定位的输入。 */
export interface LocateStepInput {
  /** 失败事件。 */
  event: FailureEvent;
  /** 受影响业务单号（结论挂的那一笔）。 */
  business_key?: string | undefined;
  /** 模型给出的失败步原文。 */
  model_failed_step?: string | undefined;
  /** 模型自评置信度（0–1）。 */
  model_confidence?: number | undefined;
  /** 模型引用的证据编号（用于回验）。 */
  model_evidence_refs?: readonly string[] | undefined;
  /** 本次已加载的证据集（编号 → 证据）。 */
  evidence_index?: ReadonlyMap<string, { readonly locator: string }> | undefined;
  /** 置信度阈值。 */
  thresholds?: ConfidenceThresholds | undefined;
}

/** 一次失败步定位的完整结果。 */
export interface StepLocation {
  /** 受影响业务单号。 */
  business_key: string;
  /** 定位到的失败步。两侧冲突或都没定位出来时为「未定位」。 */
  stage: FailureStage;
  /** 中文说明（为什么是这个环节）。 */
  basis: string[];
  /** 合并后的置信度（0–1）。 */
  confidence: number;
  /** 置信度分层。 */
  confidence_tier: ConfidenceTier;
  /** 规则侧的失败步（规则没命中时为空）。 */
  rule_stage?: FailureStage | undefined;
  /** 规则编号。 */
  rule_id?: string | undefined;
  /** 模型侧的失败步（模型没给出或映射不上时为空）。 */
  model_stage?: FailureStage | undefined;
  /** 模型原文。 */
  model_stage_raw?: string | undefined;
  /** 规则与模型是否冲突。 */
  conflict: boolean;
  /** 证据回验结果。 */
  evidence_check: EvidenceVerification;
  /** 三件套齐备性。 */
  triple: TripleCheck;
  /** 是否必须转人工。 */
  requires_manual_review: boolean;
  /** 是否禁止补发动作。 */
  blocks_resend: boolean;
  /** 命中的产品内部规则编号。 */
  rules: string[];
  /** 中文小结（进结论单正文）。 */
  summary: string;
}

/**
 * 失败步定位：**确定性规则 × 模型判定**。
 *
 * 合并口径：
 *
 * | 规则 | 模型 | 结论 | 置信度 |
 * |---|---|---|---|
 * | 命中 | 一致 | 取该环节 | 两者均值（**高**档） |
 * | 命中 | 冲突 | **未定位** | 两者较小值的一半（**低**档） |
 * | 命中 | 未给出 | 取该环节 | 规则置信度（**中**档封顶） |
 * | 未命中 | 给出 | 取该环节 | 模型置信度 × 0.8（**中**档封顶） |
 * | 未命中 | 未给出 | **未定位** | 0（**待人工**） |
 *
 * @param input 定位输入
 */
export function locateFailureStep(input: LocateStepInput): StepLocation {
  const thresholds = resolveConfidenceThresholds(input.thresholds ?? DEFAULT_CONFIDENCE_THRESHOLDS);
  const rules: string[] = [];

  const text = buildTextHaystack(input.event);
  const ruleHit = locateRuleStage(input.event.error_code, text);
  if (ruleHit !== undefined) rules.push(ruleHit.rule_id);

  const modelMapping = mapModelStage(input.model_failed_step);
  const modelConfidence =
    typeof input.model_confidence === 'number' && Number.isFinite(input.model_confidence)
      ? Math.min(1, Math.max(0, input.model_confidence))
      : undefined;

  let stage: FailureStage = FAILURE_STAGES.UNKNOWN;
  let confidence = 0;
  let corroborated = false;
  let conflict = false;

  if (ruleHit !== undefined && modelMapping.stage !== undefined) {
    if (ruleHit.stage === modelMapping.stage) {
      stage = ruleHit.stage;
      corroborated = true;
      const modelSide = modelConfidence ?? ruleHit.confidence;
      confidence = (ruleHit.confidence + modelSide) / 2;
    } else {
      // 两侧对不上 ⇒ 不认定（不取「最像的一个」）。
      stage = FAILURE_STAGES.UNKNOWN;
      conflict = true;
      const modelSide = modelConfidence ?? 0;
      confidence = Math.min(ruleHit.confidence, modelSide) * 0.5;
    }
  } else if (ruleHit !== undefined) {
    stage = ruleHit.stage;
    confidence = ruleHit.confidence;
  } else if (modelMapping.stage !== undefined) {
    stage = modelMapping.stage;
    confidence = (modelConfidence ?? 0.5) * 0.8;
  }

  const tier = resolveConfidenceTier(confidence, corroborated, thresholds);
  const requiresManual = tier === CONFIDENCE_TIERS.LOW || tier === CONFIDENCE_TIERS.MANUAL;
  const blocksResend = requiresManual;

  // 证据回验：模型引用的编号必须回查得到。
  const evidenceCheck = verifyEvidenceIds(
    input.model_evidence_refs ?? [],
    input.evidence_index ?? new Map<string, { readonly locator: string }>(),
  );
  if (!evidenceCheck.ok) rules.push('R30');

  // 三件套：失败步 + 受影响单号 + 依据行。
  const basis = buildBasis(input, ruleHit, modelMapping, evidenceCheck);
  const triple = checkConclusionTriple({
    failed_step: stage,
    affected_business_keys: input.business_key === undefined ? [] : [input.business_key],
    basis,
  });
  if (!triple.ok) rules.push('R30');

  if (tier === CONFIDENCE_TIERS.LOW || tier === CONFIDENCE_TIERS.MANUAL) rules.push('R29');

  const summary = buildSummary({
    stage,
    tier,
    conflict,
    ruleHit,
    modelMapping,
    evidenceCheck,
    triple,
  });

  return {
    business_key: input.business_key ?? '',
    stage,
    basis,
    confidence: round4(confidence),
    confidence_tier: tier,
    rule_stage: ruleHit?.stage,
    rule_id: ruleHit?.rule_id,
    model_stage: modelMapping.stage,
    model_stage_raw: modelMapping.raw === '' ? undefined : modelMapping.raw,
    conflict,
    evidence_check: evidenceCheck,
    triple,
    requires_manual_review: requiresManual,
    blocks_resend: blocksResend,
    rules: [...new Set(rules)],
    summary,
  };
}

/**
 * 组装依据行：规则的依据 + 模型的措辞 + 回查得到的证据定位串。
 *
 * @param input 定位输入
 * @param ruleHit 规则命中
 * @param modelMapping 模型映射
 * @param evidenceCheck 证据回验结果
 */
function buildBasis(
  input: LocateStepInput,
  ruleHit: RuleHit | undefined,
  modelMapping: ModelStageMapping,
  evidenceCheck: EvidenceVerification,
): string[] {
  const basis: string[] = [];
  const push = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed === '' || basis.includes(trimmed)) return;
    basis.push(trimmed);
  };

  if (ruleHit !== undefined) push(`${ruleHit.rule_id}：${ruleHit.basis}`);
  if (modelMapping.raw !== '') push(modelMapping.note);
  for (const item of evidenceCheck.resolved) push(item.locator);
  for (const id of evidenceCheck.unresolved) push(`未回查到的证据编号 ${id}`);

  // 事件自己的证据行：结论挂不上原始日志行 ⇒ R2 不通过。
  for (const ref of input.event.evidence_refs) {
    if (ref.source === 'gateway-log') push(ref.locator);
  }

  return basis;
}

/**
 * 拼中文小结（进结论单正文）。
 *
 * @param ctx 小结上下文
 */
function buildSummary(ctx: {
  stage: FailureStage;
  tier: ConfidenceTier;
  conflict: boolean;
  ruleHit: RuleHit | undefined;
  modelMapping: ModelStageMapping;
  evidenceCheck: EvidenceVerification;
  triple: TripleCheck;
}): string {
  const parts: string[] = [];
  parts.push(`失败步：${ctx.stage}`);

  if (ctx.conflict) {
    parts.push(
      `规则判「${ctx.ruleHit?.stage ?? '未定位'}」、模型判「${ctx.modelMapping.stage ?? '未定位'}」：` +
        `两侧不一致，不取「最像的一个」，判未定位转人工`,
    );
  } else if (ctx.ruleHit !== undefined && ctx.modelMapping.stage !== undefined) {
    parts.push('规则与模型互相印证');
  } else if (ctx.ruleHit !== undefined) {
    parts.push('仅规则定位，未经模型印证');
  } else if (ctx.modelMapping.stage !== undefined) {
    parts.push('仅模型定位，未经规则印证');
  } else {
    parts.push('规则与模型都没定位出环节');
  }

  parts.push(`置信度分层：${CONFIDENCE_TIER_LABELS[ctx.tier]}`);

  if (!ctx.evidenceCheck.ok) {
    parts.push(`证据编号 ${ctx.evidenceCheck.unresolved.join('、')} 回查不到，不放行`);
  }
  if (!ctx.triple.ok) {
    parts.push(`结论三件套缺 ${ctx.triple.missing.join(' / ')}，不输出`);
  }

  return parts.join('；');
}

/**
 * 保留四位小数（避免浮点尾巴进结论单）。
 *
 * @param value 数值
 */
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

// ── ⑦ 置信度分层对判定的影响 ────────────────────────────────────────────

/** 置信度分层对判定的影响。 */
export interface TierEffect {
  /** 是否必须转人工。 */
  requires_manual: boolean;
  /** 是否禁止补发动作。 */
  blocks_resend: boolean;
  /** 中文说明（拼进结论的 reason）。 */
  note: string;
}

/**
 * 置信度分层 ⇒ 判定动作。
 *
 * 「低」与「待人工」一律**降为待人工**（`queued`）并**禁止补发**。
 *
 * @param location 定位结果
 */
export function applyConfidenceTier(location: StepLocation): TierEffect {
  const label = CONFIDENCE_TIER_LABELS[location.confidence_tier];
  switch (location.confidence_tier) {
    case CONFIDENCE_TIERS.HIGH:
      return {
        requires_manual: false,
        blocks_resend: false,
        note: `失败步定位置信度：${label}（规则与模型互相印证）`,
      };
    case CONFIDENCE_TIERS.MEDIUM:
      return {
        requires_manual: false,
        blocks_resend: false,
        note: `失败步定位置信度：${label}（仅单侧定位，未经互相印证）`,
      };
    case CONFIDENCE_TIERS.LOW:
      return {
        requires_manual: true,
        blocks_resend: true,
        note: `失败步定位置信度：${label}（两侧不一致或把握不足）：转人工复核，不产出可执行动作`,
      };
    default:
      return {
        requires_manual: true,
        blocks_resend: true,
        note: '失败步未定位：转人工复核，不产出可执行动作',
      };
  }
}

/**
 * 按置信度分层调整判定分类。
 *
 * 低 / 待人工 ⇒ 强制降为 `queued`（待人工），**不得**产出 `needs_resend`。
 *
 * @param verdict 原判定
 * @param effect 分层影响
 */
export function tierAdjustedVerdict(verdict: VerdictKind, effect: TierEffect): VerdictKind {
  if (!effect.requires_manual) return verdict;
  if (verdict === 'orphan' || verdict === 'reject') return verdict;
  return 'queued';
}
