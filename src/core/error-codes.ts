/**
 * 错误码字典（可观测性 · 任务 42）。
 *
 * ── 这一层解决什么 ──────────────────────────────────────────────────────
 *
 * 一个错误码散落在十几个模块里（取数三类、出站、模型、归因、闸门、工作流…），
 * 值班工程师在界面上看到一串 `MODEL_TIMEOUT` 时，需要立刻知道两件事：
 *
 * 1. **它是什么意思**（业务语义，不是英文码面）；
 * 2. **我下一步该干什么**（可执行的处置动作）。
 *
 * 这两件事写在代码里各处就会漂 —— 同一个码在三个地方三种说法。
 * 所以它们只写一遍：**`data/error-codes.json`**，
 * 界面与 CLI 都从这一份读（界面走 IPC，CLI 直接读文件，**同一份数据**）。
 *
 * ── 为什么是「字典」而不是「枚举」 ──────────────────────────────────────
 *
 * 错误码是**给现场看的**：现场会加码、换码、跟别的系统对齐码面。
 * 写死在 TypeScript 里就意味着改一个码要改代码、要重新发版。
 * 放成 JSON 文件 ⇒ 现场按本院码面改文件即可，程序不用动。
 *
 * ── 纪律 ────────────────────────────────────────────────────────────────
 *
 * 1. **字典是唯一口径**：代码里不再各写各的中文说明；
 * 2. **查不到就是查不到**：不在字典里的码一律按「未登记」显示，
 *    **不发明新码** —— 发明新码等于造一个谁也查不到的方言；
 * 3. **每条必须能落地**：meaning 说清是什么，remedy 说清下一步干什么，
 *    两者都写不出来 ⇒ 这条码不合格。
 *
 * ── 与参考实现的语义对应（adapt 模式要求留痕）────────────────────────────
 *
 * 参考实现：`github_ref/macro/services/lexical-service/src/server.ts` L30-40 ——
 * 启动时逐项检查必填变量，缺哪一个就**指名那一个**：
 *
 * ```ts
 * for (const varName of requiredVars) {
 *   if (!env[varName]) {
 *     console.error(`Missing required environment variable: ${varName}`);
 *     process.exit(1);
 *   }
 * }
 * ```
 *
 * 源产品的纪律是「**错误要能指名到具体那一项**」，不是抛一句笼统的失败。
 * 融合后：错误码字典里的 `remedy` 一律指名到**具体的环境变量 / 具体的那一步**，
 * 「怎么修」必须能照着做。
 */

/** 字典里的一条错误码。 */
export interface ErrorCodeEntry {
  /** 错误码（机器可读，大写下划线）。 */
  code: string;
  /** 短标题（界面上做徽标文案用）。 */
  label: string;
  /** 分类（界面按类分组用）。 */
  category: string;
  /** 含义：这是什么。 */
  meaning: string;
  /** 处置建议：下一步干什么。 */
  remedy: string;
}

/** 一整份错误码字典。 */
export interface ErrorCodeDictionary {
  /** 字典版本。 */
  version: string;
  /** 说明。 */
  note: string;
  /** 全部条目（按文件里的顺序）。 */
  codes: ErrorCodeEntry[];
}

/** 字典查不到时的兜底条目。 */
export const UNKNOWN_ERROR_CODE_ENTRY: ErrorCodeEntry = Object.freeze({
  code: 'UNKNOWN',
  label: '未登记的错误码',
  category: 'unknown',
  meaning: '这个错误码没登记在错误码字典里。',
  remedy: '按错误信息本身排查；确认后把码补进 data/error-codes.json。',
});

/** 字典文件在项目里的相对路径。 */
export const ERROR_CODES_RELATIVE_PATH = 'data/error-codes.json';

/** 字典结构不对时的错误。 */
export class ErrorCodeDictionaryError extends Error {
  readonly details: string[];

  constructor(message: string, details: readonly string[] = []) {
    super(message);
    this.name = 'ErrorCodeDictionaryError';
    this.details = [...details];
  }
}

/**
 * 校验一份原始字典。
 *
 * **挑得狠**：结构不对就抛错，不「尽力而为地读一半」。
 * 一份缺了 `remedy` 的字典比没有字典更坏 —— 界面会显示一句「怎么修：」，
 * 后面是空的。
 *
 * @param raw 解析出来的原始 JSON
 */
export function validateErrorCodeDictionary(raw: unknown): ErrorCodeDictionary {
  const problems: string[] = [];
  if (raw === null || typeof raw !== 'object') {
    throw new ErrorCodeDictionaryError('错误码字典不是一个 JSON 对象');
  }
  const obj = raw as Record<string, unknown>;
  const list = obj['codes'];
  if (!Array.isArray(list)) {
    throw new ErrorCodeDictionaryError('错误码字典缺少 codes 数组');
  }
  const codes: ErrorCodeEntry[] = [];
  const seen = new Set<string>();
  for (const [index, item] of list.entries()) {
    if (item === null || typeof item !== 'object') {
      problems.push(`第 ${index + 1} 条不是对象`);
      continue;
    }
    const entry = item as Record<string, unknown>;
    const code = typeof entry['code'] === 'string' ? entry['code'].trim() : '';
    if (code === '') {
      problems.push(`第 ${index + 1} 条缺 code`);
      continue;
    }
    if (seen.has(code)) {
      problems.push(`错误码重复：${code}`);
      continue;
    }
    seen.add(code);
    const meaning = typeof entry['meaning'] === 'string' ? entry['meaning'].trim() : '';
    const remedy = typeof entry['remedy'] === 'string' ? entry['remedy'].trim() : '';
    if (meaning === '') problems.push(`${code} 缺 meaning`);
    if (remedy === '') problems.push(`${code} 缺 remedy`);
    codes.push({
      code,
      label: typeof entry['label'] === 'string' && entry['label'].trim() !== '' ? entry['label'].trim() : code,
      category:
        typeof entry['category'] === 'string' && entry['category'].trim() !== ''
          ? entry['category'].trim()
          : 'unknown',
      meaning,
      remedy,
    });
  }
  if (problems.length > 0) {
    throw new ErrorCodeDictionaryError(`错误码字典不合格：${problems.join('；')}`, problems);
  }
  return {
    version: typeof obj['version'] === 'string' ? obj['version'] : 'unknown',
    note: typeof obj['note'] === 'string' ? obj['note'] : '',
    codes,
  };
}

/** 按码建索引（查得快）。 */
export function indexErrorCodes(dictionary: ErrorCodeDictionary): Map<string, ErrorCodeEntry> {
  return new Map(dictionary.codes.map((entry) => [entry.code, entry]));
}

/**
 * 查一条错误码。
 *
 * 查不到返回兜底条目（`UNKNOWN`），**不返回 undefined** ——
 * 界面与 CLI 都直接用它的 meaning 与 remedy 渲染，
 * 让「码不在字典里」这件事也变成一句人话。
 *
 * @param dictionary 字典
 * @param code 错误码
 */
export function findErrorCode(
  dictionary: ErrorCodeDictionary,
  code: string | null | undefined,
): ErrorCodeEntry {
  if (code === null || code === undefined || code.trim() === '') {
    return UNKNOWN_ERROR_CODE_ENTRY;
  }
  const entry = indexErrorCodes(dictionary).get(code.trim());
  return entry ?? UNKNOWN_ERROR_CODE_ENTRY;
}

/**
 * 把一个错误码翻成一句人话 + 一句怎么修。
 *
 * @param dictionary 字典
 * @param code 错误码
 */
export function describeErrorCode(
  dictionary: ErrorCodeDictionary,
  code: string | null | undefined,
): { code: string; label: string; meaning: string; remedy: string } {
  const entry = findErrorCode(dictionary, code);
  return {
    code: entry.code,
    label: entry.label,
    meaning: entry.meaning,
    remedy: entry.remedy,
  };
}

/**
 * 按分类分组（界面按类展示用）。
 *
 * @param dictionary 字典
 */
export function groupErrorCodesByCategory(
  dictionary: ErrorCodeDictionary,
): { category: string; entries: ErrorCodeEntry[] }[] {
  const groups = new Map<string, ErrorCodeEntry[]>();
  for (const entry of dictionary.codes) {
    const list = groups.get(entry.category) ?? [];
    list.push(entry);
    groups.set(entry.category, list);
  }
  return [...groups.entries()].map(([category, entries]) => ({ category, entries }));
}
