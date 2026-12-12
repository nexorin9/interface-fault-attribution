import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EMPTY_LABEL,
  ERROR_LABEL,
  FEEDBACK_DURATION_MS,
  FEEDBACK_ICON,
  FEEDBACK_KINDS,
  FEEDBACK_LABEL,
  FEEDBACK_LIVE,
  FEEDBACK_ORDER,
  LOADING_LABEL,
  describeSubmitError,
  describeSubmitOutcome,
  feedbackDuration,
  feedbackLive,
  scheduleDismiss,
} from '../src/renderer/state-feedback';

/**
 * 界面反馈契约的机检。
 *
 * 这份契约是「加载 / 空 / 错三态 + 四类 Toast」的唯一真源。
 * 契约一旦被各屏幕各写各的绕过去，界面上同一个意思就会出现几种说法，
 * 值班工程师要自己猜是不是一回事 —— 那正是这个模块要防的事。
 */

describe('反馈契约：四类反馈齐备', () => {
  it('四类反馈（成功 / 失败 / 降级 / 待重投）都在枚举里', () => {
    expect([...FEEDBACK_KINDS].sort()).toEqual(['degraded', 'failure', 'pending', 'success']);
  });

  it('四类反馈都有中文短名、图标、朗读紧急度与自动消失时长', () => {
    for (const kind of FEEDBACK_KINDS) {
      expect(FEEDBACK_LABEL[kind], `${kind} 缺中文名`).toBeTruthy();
      expect(FEEDBACK_ICON[kind], `${kind} 缺图标`).toBeTruthy();
      expect(FEEDBACK_LIVE[kind], `${kind} 缺朗读紧急度`).toMatch(/polite|assertive/);
      expect(FEEDBACK_DURATION_MS[kind], `${kind} 缺自动消失时长`).toBeGreaterThan(0);
    }
  });

  it('四类反馈的图标互不相同（形状能区分，不靠颜色单打独斗 · WCAG 1.4.1）', () => {
    const icons = FEEDBACK_KINDS.map((kind) => FEEDBACK_ICON[kind]);
    expect(new Set(icons).size, '有反馈共用了同一个图标').toBe(icons.length);
  });

  it('失败与降级的停留时间不短于成功（错误码要看得清、抄得走）', () => {
    expect(FEEDBACK_DURATION_MS.failure).toBeGreaterThanOrEqual(FEEDBACK_DURATION_MS.success);
    expect(FEEDBACK_DURATION_MS.degraded).toBeGreaterThanOrEqual(FEEDBACK_DURATION_MS.success);
  });

  it('失败用 assertive 朗读，其余用 polite 不打断', () => {
    expect(feedbackLive('failure')).toBe('assertive');
    for (const kind of ['success', 'degraded', 'pending'] as const) {
      expect(feedbackLive(kind)).toBe('polite');
    }
  });

  it('feedbackDuration 与 feedbackLive 对未知类型有兜底，不返回 undefined', () => {
    const bogus = 'nope' as never;
    expect(feedbackDuration(bogus)).toBeGreaterThan(0);
    expect(feedbackLive(bogus)).toBe('polite');
  });

  it('展示顺序按「成了没 → 错还是降级 → 还在排队」排', () => {
    expect([...FEEDBACK_ORDER]).toEqual(['success', 'failure', 'degraded', 'pending']);
    expect([...FEEDBACK_ORDER].sort()).toEqual([...FEEDBACK_KINDS].sort());
  });
});

describe('反馈契约：提交结果翻成统一口径的反馈', () => {
  it('成功：带工单号，确认人与写回笔数进明细', () => {
    const feedback = describeSubmitOutcome(
      { ok: true, ticket_id: 'ITSM-7781', allowed: ['JS1', 'JS2'], state: '已派单' },
      '值班工程师张三',
    );
    expect(feedback.kind).toBe('success');
    expect(feedback.message).toContain('ITSM-7781');
    expect(feedback.detail).toContain('值班工程师张三');
    expect(feedback.detail).toContain('写回 2 笔');
    expect(feedback.detail).toContain('已派单');
  });

  it('成功但没有工单号：不许报成功（按失败处理）', () => {
    const feedback = describeSubmitOutcome({ ok: true, ticket_id: '' });
    expect(feedback.kind).toBe('failure');
    expect(feedback.message).not.toContain('已派单');
  });

  it('待重投：走 pending，不是 failure（还没成，不是不行）', () => {
    const feedback = describeSubmitOutcome({
      ok: false,
      status: 'queued_for_retry',
      message: 'ITSM 超时，已进待重投队列',
    });
    expect(feedback.kind).toBe('pending');
    expect(feedback.message).toContain('待重投队列');
    expect(feedback.detail).toContain('ITSM 超时');
  });

  it('状态漂移要求重审：走 degraded，且文案说明是「要重新复核」', () => {
    const feedback = describeSubmitOutcome({
      ok: false,
      requires_re_review: true,
      message: '台账结论版本已变',
    });
    expect(feedback.kind).toBe('degraded');
    expect(feedback.message).toContain('重新复核');
    expect(feedback.detail).toContain('台账结论版本已变');
  });

  it('失败：错误码进明细（值班工程师要贴进工单）', () => {
    const feedback = describeSubmitOutcome({
      ok: false,
      message: '闸门未过：缺确认人',
      code: 'MISSING_CONFIRMED_BY',
    });
    expect(feedback.kind).toBe('failure');
    expect(feedback.detail).toBe('MISSING_CONFIRMED_BY');
  });

  it('失败且没有错误码：明细整个不出现，而不是显示字符串 undefined', () => {
    const feedback = describeSubmitOutcome({ ok: false, message: '失败了' });
    expect(feedback.kind).toBe('failure');
    expect(feedback.detail).toBeUndefined();
    expect('detail' in feedback).toBe(false);
  });

  it('提交通道抛异常：走 failure（连回话都没有，不是降级）', () => {
    const feedback = describeSubmitError(new Error('IPC 通道断开'));
    expect(feedback.kind).toBe('failure');
    expect(feedback.message).toContain('主进程没有回话');
    expect(feedback.detail).toBe('IPC 通道断开');
  });

  it('提交通道抛出非 Error 值：也要如实显示，不崩', () => {
    const feedback = describeSubmitError('字符串错误');
    expect(feedback.kind).toBe('failure');
    expect(feedback.detail).toBe('字符串错误');
  });
});

describe('反馈契约：三态文案齐备', () => {
  it('加载态每种都有「在做什么」的具体文案，不是「加载中」', () => {
    for (const [key, value] of Object.entries(LOADING_LABEL)) {
      expect(value, `加载文案 ${key} 为空`).toBeTruthy();
      expect(value, `加载文案 ${key} 太笼统`).not.toBe('加载中');
      expect(value.length).toBeGreaterThan(4);
    }
  });

  it('空态每种都有标题（说明为什么空）', () => {
    for (const [key, value] of Object.entries(EMPTY_LABEL)) {
      expect(value, `空态标题 ${key} 为空`).toBeTruthy();
    }
  });

  it('错态每种都有标题（说明错在哪）', () => {
    for (const [key, value] of Object.entries(ERROR_LABEL)) {
      expect(value, `错态标题 ${key} 为空`).toBeTruthy();
    }
  });
});

describe('反馈契约：Toast 自动消失', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('四类反馈都在各自约定的时长后消失', () => {
    for (const kind of FEEDBACK_KINDS) {
      vi.useFakeTimers();
      const onDismiss = vi.fn();
      scheduleDismiss(kind, onDismiss);
      vi.advanceTimersByTime(FEEDBACK_DURATION_MS[kind] - 1);
      expect(onDismiss, `${kind} 提前消失了`).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onDismiss, `${kind} 没按时消失`).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    }
  });

  it('失败类比成功类停得久（错误码要看得清、抄得走）', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    scheduleDismiss('failure', onDismiss);
    vi.advanceTimersByTime(FEEDBACK_DURATION_MS.success);
    expect(onDismiss, '失败反馈不该跟成功反馈同时消失').not.toHaveBeenCalled();
    vi.advanceTimersByTime(FEEDBACK_DURATION_MS.failure - FEEDBACK_DURATION_MS.success);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('取消后不再触发（组件卸载 / 反馈换类型时不误消）', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const cancel = scheduleDismiss('success', onDismiss);
    cancel();
    vi.advanceTimersByTime(FEEDBACK_DURATION_MS.success * 2);
    expect(onDismiss, '取消后仍触发了').not.toHaveBeenCalled();
  });

  it('时长 0 表示不自动消失（样例区与需要人工介入的场景）', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    scheduleDismiss('failure', onDismiss, 0);
    vi.advanceTimersByTime(60_000);
    expect(onDismiss, '时长 0 却还是消失了').not.toHaveBeenCalled();
  });

  it('显式覆盖时长时按覆盖的来', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    scheduleDismiss('success', onDismiss, 1000);
    vi.advanceTimersByTime(1000);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('界面源码：三态与焦点纪律的机检', () => {
  const rendererDir = join(fileURLToPath(new URL('../', import.meta.url)), 'src', 'renderer');

  it('src/renderer 下无 emoji（emoji 是「像 demo」的最强信号）', () => {
    const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/u;
    const offenders: string[] = [];
    for (const file of listFiles(rendererDir)) {
      if (emoji.test(readFileSync(file, 'utf-8'))) offenders.push(file);
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('src/renderer 下无裸十六进制色值与裸 px 字号', () => {
    const offenders: string[] = [];
    for (const file of listFiles(rendererDir)) {
      const text = readFileSync(file, 'utf-8');
      const hex = text.match(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g);
      if (hex) offenders.push(`${file}（色值 ${hex.join(', ')}）`);
      if (/font-size\s*:\s*\d+px/i.test(text)) offenders.push(`${file}（裸 px 字号）`);
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('组件层样式含 :focus-visible 与 prefers-reduced-motion 降级块', () => {
    const css = readFileSync(join(rendererDir, 'styles', 'app.css'), 'utf-8');
    expect(css).toMatch(/:focus-visible/);
    expect(css).not.toMatch(/outline\s*:\s*none/);
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    expect(css).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
  });

  it('可聚焦项（事件树条目 / 表格行）都有焦点环，不只靠全局规则兜底', () => {
    const css = readFileSync(join(rendererDir, 'styles', 'app.css'), 'utf-8');
    expect(css, '事件树条目缺焦点环').toMatch(/\.tree__item:focus-visible/);
    expect(css, '表格行缺焦点环').toMatch(/\.table__row:focus-visible/);
  });

  it('加载态骨架是静态的（不引入循环高光动画，动效只留按钮转圈一处）', () => {
    const css = readFileSync(join(rendererDir, 'styles', 'app.css'), 'utf-8');
    const skeletonBlock = css.slice(css.indexOf('.state__skeleton'), css.indexOf('.state__hint'));
    expect(skeletonBlock).not.toMatch(/animation/);
    // 循环动效全项目只允许按钮转圈一处
    const infinite = css.match(/animation:[^;]*infinite/g) ?? [];
    expect(infinite.length, `循环动效有 ${infinite.length} 处，应只有按钮转圈`).toBe(1);
  });

  it('降级块让按钮转圈停下但保留形状（版面不变）', () => {
    const css = readFileSync(join(rendererDir, 'styles', 'app.css'), 'utf-8');
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced, '降级块没让转圈停下').toMatch(/\.btn__spinner\s*\{[^}]*animation:\s*none\s*!important/);
    expect(reduced, '降级块没处理 Toast 位移').toMatch(/\.toast\s*\{[^}]*animation:\s*none\s*!important/);
  });

  it('三态组件各自成文件，空态与错态都带下一步动作位', () => {
    const components = join(rendererDir, 'components');
    for (const name of ['LoadingState.tsx', 'EmptyState.tsx', 'ErrorState.tsx', 'Toast.tsx']) {
      expect(listFiles(components).some((f) => f.endsWith(name)), `缺 ${name}`).toBe(true);
    }
    const empty = readFileSync(join(components, 'EmptyState.tsx'), 'utf-8');
    expect(empty, '空态没有动作位').toMatch(/action\?: JSX\.Element/);
    const error = readFileSync(join(components, 'ErrorState.tsx'), 'utf-8');
    expect(error, '错态没有重试动作').toMatch(/onRetry\?/);
    expect(error, '错态的排查提示不能复制').toMatch(/copyToClipboard/);
  });

  it('四类反馈只有一处定义（屏幕与组件都从契约取，不各写各的）', () => {
    const feedback = readFileSync(join(rendererDir, 'state-feedback.ts'), 'utf-8');
    expect(feedback, '契约里没有四类反馈的时长表').toMatch(/FEEDBACK_DURATION_MS/);
    // 屏幕组件里不应再出现自定的反馈时长数字
    const offenders: string[] = [];
    for (const file of listFiles(rendererDir)) {
      if (file.endsWith('state-feedback.ts')) continue;
      const text = readFileSync(file, 'utf-8');
      if (/duration\s*=\s*\{?\s*\d{3,}/.test(text)) offenders.push(file);
    }
    expect(offenders, `这些文件自定了反馈时长：${offenders.join(', ')}`).toEqual([]);
  });

  it('状态不靠颜色单打独斗：每个 Badge 都带文字（WCAG 1.4.1）', () => {
    // Badge 的 label 是必填属性，TypeScript 已经拦了一道；
    // 这里再扫一遍源码，防止有人把 label 改成可选后又只用色块表意。
    const badge = readFileSync(join(rendererDir, 'components', 'Badge.tsx'), 'utf-8');
    expect(badge, 'Badge 的 label 变成可选了').toMatch(/label:\s*string;/);
    expect(badge, 'Badge 不渲染文字了').toMatch(/badge__text/);

    const offenders: string[] = [];
    for (const file of listFiles(rendererDir)) {
      const text = readFileSync(file, 'utf-8');
      for (const tag of extractOpeningTags(text, ['Badge'])) {
        if (!/\blabel=/.test(tag)) offenders.push(`${file}: ${tag.replace(/\s+/g, ' ').slice(0, 90)}`);
      }
    }
    expect(offenders, `这些 Badge 没有文字标签：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('可交互元素键盘可达：自定义可点元素都带 tabindex 与回车/空格处理', () => {
    const offenders: string[] = [];
    for (const file of listFiles(rendererDir)) {
      const text = readFileSync(file, 'utf-8');
      // 带 onClick 的非原生元素（li / tr / div / span）必须自己处理键盘
      for (const tag of extractOpeningTags(text, ['li', 'tr', 'div', 'span'])) {
        if (!/\bonClick\b/.test(tag)) continue;
        if (/\btabindex\b/i.test(tag)) continue;
        if (/\brole\s*=\s*["']?button/.test(tag)) continue;
        offenders.push(`${file}: ${tag.replace(/\s+/g, ' ').slice(0, 100)}`);
      }
    }
    expect(offenders, `这些可点元素键盘不可达：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('Tab 顺序与视觉顺序一致：主屏按「顶栏 → 事件树 → 清单 → 右栏」排列', () => {
    const app = readFileSync(join(rendererDir, 'App.tsx'), 'utf-8');
    const order = ['TopBar', 'EventTree', 'ImpactTable', 'EvidencePanel', 'ConclusionDraft', 'ConfirmPanel'];
    let cursor = -1;
    for (const name of order) {
      // 匹配 JSX 用法 <Name 而不是类型用法 <NameView
      const match = new RegExp(`<${name}(\\s|>)`).exec(app);
      expect(match, `${name} 不在主屏里`).not.toBeNull();
      const at = match!.index;
      expect(at, `${name} 的位置不在视觉顺序上`).toBeGreaterThan(cursor);
      cursor = at;
    }
  });
});

/**
 * 抽出源码里的 JSX 开标签（含属性）。
 *
 * 不能用 `/<li\b[^>]*>/` 这类正则：属性值里的箭头函数 `() => ...`
 * 会把正则的 `[^>]*` 提前截断，标签内容看不全，判定就成了假阳性。
 * 这里按「花括号 / 圆括号深度」扫到真正闭合的那个 `>`。
 *
 * @param text 源码
 * @param tagNames 要抽的标签名
 */
function extractOpeningTags(text: string, tagNames: string[]): string[] {
  const out: string[] = [];
  for (const name of tagNames) {
    const open = new RegExp(`<${name}(?=[\\s/>])`, 'g');
    let match: RegExpExecArray | null;
    while ((match = open.exec(text)) !== null) {
      const start = match.index;
      let depth = 0;
      let end = -1;
      for (let i = start + 1; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '{' || ch === '(') depth += 1;
        else if (ch === '}' || ch === ')') depth -= 1;
        else if (ch === '>' && depth <= 0) {
          end = i;
          break;
        }
      }
      if (end === -1) break;
      out.push(text.slice(start, end + 1));
      open.lastIndex = end + 1;
    }
  }
  return out;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out;
}
