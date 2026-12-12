/**
 * 证据面板视图模型（纯函数，无副作用、无 DOM 依赖）。
 *
 * ── 这一层解决什么 ──────────────────────────────────────────────────────
 *
 * 值班工程师点开一条影响面清单，右侧要能立刻回答三个问题：
 *
 * 1. **当时到底写了什么** —— 原始日志行，逐字，不加工；
 * 2. **哪几个字是关键** —— 业务单号 / 错误码 / 流水号要一眼能挑出来；
 * 3. **怎么把它贴进工单** —— 一键复制 `文件:行号`，不手敲、不截半句。
 *
 * 这三件事都在本文件里做成**纯函数**：切分、定位串解析、高亮切段、编码标注。
 * 组件（`screens/EvidencePanel.tsx`）只负责摆，不做判断 ——
 * 与 `impact-view.ts` 同一套分层纪律（数据 → 派生 → 组件）。
 *
 * ── 与源产品的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/apps/web/src/features/block-agent/ui/index.ts`
 * L4-5 —— 源产品的 UI 组件库文件头写明纪律：「Everything here is props-in,
 * JSX-out — no contexts, no queries.」；L32-36 导出一族 `Folded*` 组件
 * （`FoldedOutput` / `FoldedTerminal` / `FoldedPathList` / `FoldedAnsiText`）
 * 专门负责**可折叠的输出块**。
 *
 * 融合后：
 *
 * - 「props-in, JSX-out, 不查上下文不查数据源」⇒ 本文件只吃数据、
 *   `EvidencePanel.tsx` 只吃 props，组件里不碰 store、不发请求；
 * - `Folded*` 的折叠语义 ⇒ 堆栈续行默认折叠、点开才拼出完整堆栈，
 *   折叠**不是隐藏数据**而是折叠展示（数据仍在，随时可展开）。
 */
import type { ImpactDatasetEvidence } from '../core/impact-dataset.ts';

/** 证据来源 → 中文名（与 `src/core/types.ts` 的 `EvidenceSource` 对齐）。 */
export const EVIDENCE_SOURCE_LABELS: Readonly<Record<string, string>> = {
  'gateway-log': '网关日志',
  'his-view': 'HIS 只读视图',
  'itsm-ticket': '院内工单历史',
};

/** 未知来源时的兜底文案。 */
export const EVIDENCE_SOURCE_FALLBACK = '其他来源';

/**
 * 高亮片段：一段文本 + 是否命中。
 *
 * 命中片段用 `hit: true` 标出，组件只管加不高亮样式。
 */
export interface EvidenceSegment {
  text: string;
  hit: boolean;
}

/** 证据面板的一行（主行或堆栈续行）。 */
export interface EvidenceLineView {
  /**
   * 行号标签：
   *
   * - 主行 = 定位串里的**绝对行号**（如 `19`）；
   * - 续行 = 相对主行的偏移（如 `+1`），因为采集器会跳过空行，
   *   续行的绝对行号在采集时已丢失，硬凑一个绝对号会指错行。
   */
  lineLabel: string;
  /** 是否堆栈续行 */
  continuation: boolean;
  /** 行正文 */
  text: string;
  /** 命中片段切段 */
  segments: EvidenceSegment[];
}

/** 证据卡片（一条证据行 = 一张卡片）。 */
export interface EvidenceCardView {
  /** 卡片主键（定位串） */
  key: string;
  /** 证据来源码 */
  source: string;
  /** 证据来源中文 */
  sourceLabel: string;
  /** 完整定位串（`路径:行号`），复制用的就是它 */
  locator: string;
  /** 短显示用的文件名 */
  fileName: string;
  /** 主行绝对行号（定位串里没有行号时为 null） */
  lineNo: number | null;
  /** 源文件编码（`utf-8` / `gbk` / `gb18030`） */
  encoding: string;
  /** 编码标注（界面上给值班工程师看的一句话） */
  encodingLabel: string;
  /** 编码说明（非 UTF-8 时解释替换符的来源） */
  encodingNote: string;
  /** 是否 UTF-8（false 时界面必须提示「乱码不是业务数据」） */
  encodingIsUtf8: boolean;
  /** 全部行（主行 + 堆栈续行） */
  lines: EvidenceLineView[];
  /** 堆栈续行条数 */
  continuationCount: number;
  /** 复制到工单的文本 */
  copyText: string;
}

/** 高亮上下文：这一条结论涉及的「关键字」。 */
export interface EvidenceContext {
  /** 业务单号（歧义时多张） */
  businessKeys?: readonly string[];
  /** 归一化错误码（语义码，如 `DB-UNREACHABLE`） */
  errorCode?: string;
  /** 接口编码 */
  interfaceCode?: string;
}

/**
 * 折叠状态下展示的行数（只留主行）。
 *
 * 取 1 而不是 2：一条证据若只有一行堆栈续行，折叠时也应当**真的少显示一行** ——
 * 否则「展开堆栈续行」这个按钮点了没变化，是骗人的。
 */
export const EVIDENCE_FOLD_PREVIEW_LINES = 1;

/** 面板折叠状态在本地存储里的键名。 */
export const EVIDENCE_COLLAPSED_STORAGE_KEY = 'ifa.evidence.panel.collapsed';

/** 最小 localStorage 形态（测试里塞一个假实现即可）。 */
export interface PanelStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * 解析定位串 `路径:行号`。
 *
 * 只认**最后一个冒号**后面的数字 —— 路径里带冒号（Windows 盘符、URL）也不怕。
 * 认不出行号时（比如只读视图的 `视图名:主键`）整串当锚点，
 * `lineNo` 为 null，界面显示锚点本身即可，不硬凑一个号。
 *
 * @param locator 定位串
 */
export function parseLocator(locator: string): {
  path: string;
  fileName: string;
  lineNo: number | null;
} {
  const trimmed = locator.trim();
  const index = trimmed.lastIndexOf(':');
  if (index <= 0) {
    return { path: trimmed, fileName: trimmed, lineNo: null };
  }
  const tail = trimmed.slice(index + 1);
  if (!/^\d+$/.test(tail)) {
    // 不是行号（视图名:主键 这类锚点）⇒ 整串保留
    return { path: trimmed, fileName: trimmed, lineNo: null };
  }
  const path = trimmed.slice(0, index);
  const lineNo = Number(tail);
  const slash = path.lastIndexOf('/');
  const fileName = slash >= 0 ? path.slice(slash + 1) : path;
  return { path, fileName, lineNo };
}

/**
 * 把合并后的证据片段拆成行。
 *
 * 采集器把「主行 + 堆栈续行」并成一段文本（用换行连接），
 * 这里原样拆回来 —— **不做任何裁剪**：
 * 原始日志行逐字呈现是这块面板的全部价值。
 *
 * @param snippet 证据正文
 */
export function splitSnippet(snippet: string): string[] {
  if (snippet === '') return [];
  return snippet.split('\n');
}

/**
 * 从一行里取出「值得高亮」的关键字。
 *
 * 取三类：
 *
 * 1. 行里自带的 `biz=` / `code=` / `serial=` / `iface=` 值；
 * 2. 上下文给的业务单号、错误码、接口编码（**只有在行里真的出现才算命中**）。
 *
 * 第 2 条的「真的出现」是硬条件：归一化错误码是语义码
 * （`ORA-12541` → `DB-UNREACHABLE`），原日志里根本没有这串字，
 * 高亮一个不存在的词只会让人以为日志被改过。
 *
 * @param text 行正文
 * @param context 上下文
 */
export function pickHitValues(text: string, context: EvidenceContext = {}): string[] {
  const candidates: string[] = [];
  const push = (value: string | undefined | null): void => {
    if (value === undefined || value === null) return;
    const trimmed = value.trim();
    if (trimmed === '') return;
    candidates.push(trimmed);
  };

  // 行内自带的关键字段
  const fieldPattern = /(?:^|\s)(biz|code|serial|iface)=("[^"]*"|'[^']*'|[^\s]*)/g;
  let match: RegExpExecArray | null;
  while ((match = fieldPattern.exec(text)) !== null) {
    push(match[2]?.replace(/^["']|["']$/g, ''));
  }

  // 上下文给的（歧义时多张单号）
  for (const key of context.businessKeys ?? []) {
    push(key);
  }
  push(context.errorCode);
  push(context.interfaceCode);

  const lower = text.toLowerCase();
  const hits = candidates.filter((value) => lower.includes(value.toLowerCase()));
  // 长串优先：避免 `JS20261209000042` 被 `JS2026` 抢先命中
  return [...new Set(hits)].sort((left, right) => right.length - left.length);
}

/**
 * 把一行正文切成「命中 / 未命中」的片段序列。
 *
 * 规则：**取最靠左的命中；同一位置命中多个时取最长的那个**。
 * 命中片段之间不重叠，切完把相邻同类片段合并。
 *
 * @param text 行正文
 * @param targets 命中目标（通常来自 {@link pickHitValues}）
 */
export function segmentText(text: string, targets: readonly string[]): EvidenceSegment[] {
  const usable = [...new Set(targets.filter((item) => item !== ''))].sort(
    (left, right) => right.length - left.length,
  );
  if (text === '') return [];
  if (usable.length === 0) return [{ text, hit: false }];

  const lower = text.toLowerCase();
  const segments: EvidenceSegment[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    let bestIndex = -1;
    let bestLength = 0;
    for (const target of usable) {
      const index = lower.indexOf(target.toLowerCase(), cursor);
      if (index < 0) continue;
      if (
        bestIndex < 0 ||
        index < bestIndex ||
        (index === bestIndex && target.length > bestLength)
      ) {
        bestIndex = index;
        bestLength = target.length;
      }
    }
    if (bestIndex < 0) {
      segments.push({ text: text.slice(cursor), hit: false });
      break;
    }
    if (bestIndex > cursor) {
      segments.push({ text: text.slice(cursor, bestIndex), hit: false });
    }
    segments.push({ text: text.slice(bestIndex, bestIndex + bestLength), hit: true });
    cursor = bestIndex + bestLength;
  }

  // 合并相邻同态片段
  const merged: EvidenceSegment[] = [];
  for (const segment of segments) {
    const last = merged[merged.length - 1];
    if (last && last.hit === segment.hit) {
      last.text += segment.text;
      continue;
    }
    merged.push({ ...segment });
  }
  return merged;
}

/**
 * 编码标注。
 *
 * **为什么要显眼地写编码**：投递目录里的网关日志可能是 GBK / GB18030。
 * 采集器按原编码解码还原后，个别生僻字仍会显示成替换符（U+FFFD）。
 * 值班工程师若不知道这是解码还原，就会把「显示不出来的字」当成
 * 「业务数据被改写了」，进而怀疑整条证据 —— 所以面板必须替他把这句话说在前面。
 *
 * @param encoding 源文件编码
 */
export function describeEncoding(encoding: string): {
  label: string;
  note: string;
  isUtf8: boolean;
} {
  const normalized = encoding.trim().toLowerCase();
  if (normalized === '' || normalized === 'unknown') {
    return {
      label: '编码未标注',
      note: '采集时未记录源文件编码；若正文出现替换符（U+FFFD），属解码还原，不据此判定业务数据被改写。',
      isUtf8: false,
    };
  }
  if (normalized === 'utf-8' || normalized === 'utf8') {
    return {
      label: 'UTF-8',
      note: '源文件为 UTF-8 编码，正文可直接逐字核对。',
      isUtf8: true,
    };
  }
  if (normalized === 'gbk') {
    return {
      label: 'GBK',
      note: '源文件为 GBK 编码（非 UTF-8）：正文由采集器按 GBK 解码还原，生僻字可能显示为替换符（U+FFFD），属解码还原，不是业务数据被改写。',
      isUtf8: false,
    };
  }
  if (normalized === 'gb18030') {
    return {
      label: 'GB18030',
      note: '源文件为 GB18030 编码（非 UTF-8，含 GBK 之外的生僻字）：正文由采集器按 GB18030 解码还原，个别字可能显示为替换符（U+FFFD），不是业务数据被改写。',
      isUtf8: false,
    };
  }
  return {
    label: encoding.trim().toUpperCase(),
    note: `源文件编码为 ${encoding.trim().toUpperCase()}（非 UTF-8）：正文已由采集器按原编码解码还原，生僻字可能显示为替换符（U+FFFD），不是业务数据被改写。`,
    isUtf8: false,
  };
}

/**
 * 证据集合 → 证据卡片。
 *
 * 每条证据一张卡片，按定位串原序（采集顺序 = 日志里出现的顺序）。
 *
 * @param evidence 证据集合
 * @param context 高亮上下文
 */
export function buildEvidenceCards(
  evidence: readonly ImpactDatasetEvidence[],
  context: EvidenceContext = {},
): EvidenceCardView[] {
  return evidence.map((item) => {
    const parsed = parseLocator(item.locator);
    const rawLines = splitSnippet(item.snippet);
    const encoding = describeEncoding(item.encoding);

    const lines: EvidenceLineView[] = rawLines.map((text, index) => {
      const continuation = index > 0;
      const targets = pickHitValues(text, context);
      return {
        lineLabel: continuation
          ? `+${index}`
          : parsed.lineNo === null
            ? '—'
            : String(parsed.lineNo),
        continuation,
        text,
        segments: segmentText(text, targets),
      };
    });

    return {
      key: item.locator,
      source: item.source,
      sourceLabel: EVIDENCE_SOURCE_LABELS[item.source] ?? EVIDENCE_SOURCE_FALLBACK,
      locator: item.locator,
      fileName: parsed.fileName,
      lineNo: parsed.lineNo,
      encoding: item.encoding,
      encodingLabel: encoding.label,
      encodingNote: encoding.note,
      encodingIsUtf8: encoding.isUtf8,
      lines,
      continuationCount: Math.max(0, lines.length - 1),
      copyText: item.locator,
    };
  });
}

/**
 * 卡片当前该显示哪些行。
 *
 * 折叠时只留前 {@link EVIDENCE_FOLD_PREVIEW_LINES} 行（主行 + 堆栈首行），
 * 展开时给全部行。**折叠不丢数据**：被折叠的行随时能展开。
 *
 * @param card 证据卡片
 * @param expanded 是否展开堆栈续行
 */
export function visibleEvidenceLines(
  card: EvidenceCardView,
  expanded: boolean,
): EvidenceLineView[] {
  if (expanded) return card.lines;
  return card.lines.slice(0, EVIDENCE_FOLD_PREVIEW_LINES);
}

/**
 * 读面板折叠状态。
 *
 * 存本地存储的理由：折叠是**个人习惯**（有人爱看日志、有人只看结论），
 * 不是业务状态，不进台账；但也不该每次开程序都被重置。
 *
 * @param storage 本地存储（没有就按「不折叠」处理）
 */
export function readPanelCollapsed(storage?: PanelStorage | undefined): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(EVIDENCE_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    // 存储不可用（隐私模式、配额满）不该让界面起不来
    return false;
  }
}

/**
 * 写面板折叠状态。
 *
 * @param storage 本地存储
 * @param collapsed 是否折叠
 */
export function writePanelCollapsed(
  storage: PanelStorage | undefined,
  collapsed: boolean,
): void {
  if (!storage) return;
  try {
    storage.setItem(EVIDENCE_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    /* 同上：写不进去也不能影响主流程 */
  }
}

/**
 * 取本机 localStorage（没有 window 就返回 undefined）。
 *
 * @returns 可用的存储实现，或 undefined
 */
export function browserPanelStorage(): PanelStorage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const storage = window.localStorage;
    if (!storage) return undefined;
    return storage;
  } catch {
    return undefined;
  }
}
