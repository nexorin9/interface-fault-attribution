import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 设计令牌一致性校验。
 *
 * 目的：design-system/tokens.css（CSS 变量，主）与 design-system/tokens.json（机器可读副本）
 * 必须逐值一致，否则界面与文档会出现两套真相。本文件是「令牌先行」这条硬约束的机检。
 */

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const TOKENS_CSS_PATH = join(PROJECT_ROOT, 'design-system/tokens.css');
const TOKENS_JSON_PATH = join(PROJECT_ROOT, 'design-system/tokens.json');

const cssText = readFileSync(TOKENS_CSS_PATH, 'utf-8');
/** 去掉 CSS 注释后再做「禁用写法」扫描，避免注释里的示例文字被当成实际声明。 */
const cssCode = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
const jsonDoc = JSON.parse(readFileSync(TOKENS_JSON_PATH, 'utf-8')) as {
  tokens: Record<string, Record<string, { value: string; usage?: string }>>;
};

/** 解析 tokens.css 里的 `--name: value;` 声明（只取 :root 块内的自定义属性）。 */
function parseCssTokens(css: string): Map<string, string> {
  const out = new Map<string, string>();
  const decl = /--([a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let m: RegExpExecArray | null;
  while ((m = decl.exec(css)) !== null) {
    const name = m[1];
    const raw = m[2];
    if (name === undefined || raw === undefined) continue;
    out.set(name, raw.trim().replace(/\s+/g, ' '));
  }
  return out;
}

/** 把 tokens.json 的分组展平成 `--<group>-<key>` 形式的扁平表。 */
function flattenJsonTokens(doc: typeof jsonDoc): Map<string, string> {
  const out = new Map<string, string>();
  for (const [group, entries] of Object.entries(doc.tokens)) {
    for (const [key, def] of Object.entries(entries)) {
      out.set(`${group}-${key}`, def.value.replace(/\s+/g, ' '));
    }
  }
  return out;
}

const cssTokens = parseCssTokens(cssText);
const jsonTokens = flattenJsonTokens(jsonDoc);

describe('设计令牌：CSS ↔ JSON 一致性', () => {
  it('tokens.css 解析出足量令牌（不少于 100 条）', () => {
    expect(cssTokens.size).toBeGreaterThanOrEqual(100);
  });

  it('tokens.json 的每个令牌都在 tokens.css 中存在且取值相同', () => {
    const mismatches: string[] = [];
    for (const [name, value] of jsonTokens) {
      if (!cssTokens.has(name)) {
        mismatches.push(`${name}: JSON 有，CSS 缺`);
        continue;
      }
      if (cssTokens.get(name) !== value) {
        mismatches.push(`${name}: CSS=${cssTokens.get(name)} JSON=${value}`);
      }
    }
    expect(mismatches, mismatches.join('\n')).toEqual([]);
  });

  it('tokens.css 的每个令牌都在 tokens.json 中登记（防止漏登记）', () => {
    const missing: string[] = [];
    for (const [name] of cssTokens) {
      if (!jsonTokens.has(name)) missing.push(name);
    }
    expect(missing, `未登记的令牌：${missing.join(', ')}`).toEqual([]);
  });
});

describe('设计令牌：硬约束条款', () => {
  it('页面底色为浅底 #F7F8F8，主色唯一且为深青 #0F5C6B', () => {
    expect(cssTokens.get('color-bg-page')).toBe('#F7F8F8');
    expect(cssTokens.get('color-bg-card')).toBe('#FFFFFF');
    expect(cssTokens.get('color-primary')).toBe('#0F5C6B');
  });

  it('语义四色齐全且取基线规定值', () => {
    expect(cssTokens.get('color-danger')).toBe('#B42318');
    expect(cssTokens.get('color-warning')).toBe('#B54708');
    expect(cssTokens.get('color-success')).toBe('#067647');
    expect(cssTokens.get('color-info')).toBe('#175CD3');
  });

  it('中性文字三层齐备', () => {
    expect(cssTokens.get('color-text-primary')).toBe('#1A1F24');
    expect(cssTokens.get('color-text-secondary')).toBe('#5B6670');
    expect(cssTokens.get('color-text-tertiary')).toBe('#98A2AC');
  });

  it('字号阶梯为 11/12/13/14/16/20/26/32 的 rem 等价值（基数 14）', () => {
    const expected: Record<string, string> = {
      'text-2xs': '0.6875rem',
      'text-xs': '0.75rem',
      'text-sm': '0.8125rem',
      'text-base': '0.875rem',
      'text-lg': '1rem',
      'text-xl': '1.25rem',
      'text-2xl': '1.625rem',
      'text-3xl': '2rem',
    };
    for (const [name, value] of Object.entries(expected)) {
      expect(cssTokens.get(name), `--${name}`).toBe(value);
    }
  });

  it('动效只有四档 120/180/240/320ms', () => {
    expect(cssTokens.get('dur-1')).toBe('120ms');
    expect(cssTokens.get('dur-2')).toBe('180ms');
    expect(cssTokens.get('dur-3')).toBe('240ms');
    expect(cssTokens.get('dur-4')).toBe('320ms');
  });

  it('阴影不超过三级', () => {
    const shadows = [...cssTokens.entries()].filter(([k]) => k.startsWith('shadow-'));
    expect(shadows.length).toBe(3);
  });

  it('间距栅格以 4 为基数、8 为主格', () => {
    for (const name of ['space-1', 'space-2', 'space-3', 'space-4', 'space-5', 'space-6', 'space-8', 'space-10', 'space-12']) {
      const px = Number(String(cssTokens.get(name)).replace('px', ''));
      expect(px % 4, `--${name} 不是 4 的倍数`).toBe(0);
    }
  });

  it('含 :focus-visible 焦点环，且不以 outline:none 了事', () => {
    expect(cssCode).toMatch(/:focus-visible/);
    expect(cssCode).not.toMatch(/outline\s*:\s*none/);
    expect(cssTokens.get('color-ring')).toBeTruthy();
  });

  it('含 prefers-reduced-motion 降级块且把时长降到 0.01ms', () => {
    expect(cssText).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    expect(cssText).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
    expect(cssText).toMatch(/animation-duration:\s*0\.01ms\s*!important/);
  });

  it('字号全部用 rem 声明，不出现 font-size: NNpx 的裸值', () => {
    expect(cssCode).not.toMatch(/font-size\s*:\s*\d+px/i);
  });

  it('中文字体栈为系统栈，不联网加载字体', () => {
    const sans = String(cssTokens.get('font-sans'));
    expect(sans).toContain('PingFang SC');
    expect(sans).toContain('Microsoft YaHei');
    expect(cssText).not.toMatch(/fonts\.googleapis\.com/i);
    expect(cssText).not.toMatch(/@import\s+url\(/i);
  });

  it('含 tabular-nums 数字对齐规则', () => {
    expect(cssText).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });

  it('不使用 emoji 当图标', () => {
    const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    expect(emoji.test(cssText), 'tokens.css 出现 emoji').toBe(false);
  });
});

describe('设计令牌：源码裸值扫描', () => {
  it('src/ 下除令牌文件外无裸十六进制色值', () => {
    // src/ 目前只有 TypeScript；后续界面任务引入 CSS 后此断言继续生效。
    const files = listFiles(join(PROJECT_ROOT, 'src'));
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf-8');
      const hits = text.match(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g);
      if (hits) offenders.push(`${file}: ${hits.join(', ')}`);
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('src/ 下无 font-size: NNpx 裸字号', () => {
    const files = listFiles(join(PROJECT_ROOT, 'src'));
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf-8');
      if (/font-size\s*:\s*\d+px/i.test(text)) offenders.push(file);
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });
});

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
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
