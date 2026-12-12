/**
 * 图标流水线：从 lucide-static 取 SVG，落到 assets/icons/，并生成渲染层图标表。
 *
 * 为什么要有这一层：
 *   1. 交付物必须自带图标件（assets/icons/），不能依赖 node_modules 才能跑；
 *   2. 渲染层要拿到「元素 + 属性」的结构，而不是一坨 innerHTML 字符串，
 *      这样颜色、线宽、尺寸全部由 CSS 令牌控制（currentColor），不出现裸色值；
 *   3. 图标是 ISC 许可，源文件保留原始 license 注释以便溯源。
 *
 * 用法：npm run icons:gen
 * 幂等：同一份 lucide-static 重跑，产物字节一致。
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const srcDir = join(root, 'node_modules', 'lucide-static', 'icons');
const outDir = join(root, 'assets', 'icons');
const genFile = join(root, 'src', 'renderer', 'components', 'icons.ts');

/** 骨架用到的图标清单：只取本产品真正用得到的，避免把两千多个图标全塞进仓库。 */
export const ICON_NAMES = [
  'activity',
  'alert-circle',
  'ban',
  'check-circle',
  'chevron-down',
  'chevron-left',
  'chevron-right',
  'circle-alert',
  'circle-check',
  'circle-dot',
  'circle-help',
  'circle-slash',
  'circle-x',
  'clipboard-list',
  'clock',
  'copy',
  'file-search',
  'file-text',
  'folder-open',
  'filter',
  'hash',
  'inbox',
  'info',
  'list-checks',
  'list-tree',
  'loader-circle',
  'panel-right',
  'refresh-cw',
  'search',
  'send',
  'server',
  'square-check',
  'triangle-alert',
  'wifi-off',
  'x',
] as const;

/** 单个图标内的图元标签：Lucide 只用这几种描述符画图。 */
const ELEMENT_TAGS = ['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse'] as const;

type ElementDesc = { tag: string; attrs: Record<string, string> };

/** 从一段 SVG 片段里抽出图元列表。 */
function parseElements(inner: string): ElementDesc[] {
  const out: ElementDesc[] = [];
  const re = /<(path|circle|rect|line|polyline|polygon|ellipse)\b([^>]*?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(inner)) !== null) {
    const tag = m[1] as string;
    const attrs: Record<string, string> = {};
    // 属性名可能带数字（x1 / y2 / cx …），字符类里要带上数字
    const attrRe = /([a-zA-Z][a-zA-Z0-9-]*)\s*=\s*"([^"]*)"/g;
    let a: RegExpExecArray | null;
    while ((a = attrRe.exec(m[2] ?? '')) !== null) {
      const attrName = a[1];
      const attrValue = a[2];
      if (attrName === undefined || attrValue === undefined) continue;
      attrs[attrName] = attrValue;
    }
    out.push({ tag, attrs });
  }
  return out;
}

function readIcon(name: string): { svg: string; elements: ElementDesc[] } {
  const raw = readFileSync(join(srcDir, `${name}.svg`), 'utf8');
  const inner = raw.slice(raw.indexOf('>', raw.indexOf('<svg')) + 1, raw.lastIndexOf('</svg>'));
  const elements = parseElements(inner);
  if (elements.length === 0) {
    throw new Error(`图标 ${name}.svg 解析不到图元`);
  }
  const svg = raw.trim();
  return { svg, elements };
}

function main(): void {
  mkdirSync(outDir, { recursive: true });
  mkdirSync(dirname(genFile), { recursive: true });

  const table: Record<string, ElementDesc[]> = {};
  const missing: string[] = [];

  for (const name of ICON_NAMES) {
    let parsed: { svg: string; elements: ElementDesc[] };
    try {
      parsed = readIcon(name);
    } catch {
      missing.push(name);
      continue;
    }
    // 落到 assets/icons/：保留 license 注释，去掉 class 属性（class 由渲染层统一加）
    const svgOut = parsed.svg
      .replace(/^\s*<!--[\s\S]*?-->\s*/u, '')
      .replace(/\s*class="[^"]*"/u, '');
    writeFileSync(join(outDir, `${name}.svg`), `${svgOut}\n`, 'utf8');
    table[name] = parsed.elements;
  }

  if (missing.length > 0) {
    throw new Error(`lucide-static 缺少图标：${missing.join(', ')}`);
  }

  const body = Object.entries(table)
    .map(([name, els]) => {
      const inner = els
        .map((el) => {
          const attrs = Object.entries(el.attrs)
            .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
            .join(' ');
          return `<${el.tag} ${attrs} />`;
        })
        .join('');
      return `  ${JSON.stringify(name)}: ${JSON.stringify(inner)},`;
    })
    .join('\n');

  const ts = `/**
 * 自动生成，勿手改。改图标请改 scripts/gen-icons.ts 的 ICON_NAMES 后跑 \`npm run icons:gen\`。
 * 来源：lucide-static（ISC）；SVG 件在 assets/icons/。
 *
 * 这里只放「图元标记」，颜色与线宽由 CSS 令牌控制（stroke: currentColor）。
 * 用整段标记而不是逐个图元组件：SVG 命名空间由浏览器解析器决定，
 * 手工构造 createElement('path') 会落进 HTML 命名空间而画不出来。
 */
export const ICONS: Readonly<Record<string, string>> = {
${body}
};

export type IconName = keyof typeof ICONS;
`;

  writeFileSync(genFile, ts, 'utf8');

  const written = readdirSync(outDir).filter((f) => f.endsWith('.svg'));
  process.stdout.write(
    `图标生成完成：assets/icons/ ${written.length} 个 SVG，src/renderer/components/icons.ts 已写出\n`,
  );
}

main();
