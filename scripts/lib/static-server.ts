/**
 * 截图台架用的两件小事：本机静态服务 + 无头浏览器定位。
 *
 * 为什么走 HTTP 而不是 file://：Chrome 不允许从 file:// 加载 ES module
 * （CORS 限制），直接开文件会得到白屏，必须用 http://127.0.0.1 供给。
 *
 * 两个脚本共用这一份实现：`shoot-ui.ts`（四档视口静态实拍）与
 * `shoot-evidence.ts`（证据面板交互实拍）。
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';

export const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

/** 无头浏览器可执行文件候选（macOS / Linux 常见路径）。 */
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((p): p is string => Boolean(p));

/**
 * 找一个能用的无头浏览器。
 *
 * @returns 浏览器可执行文件路径
 */
export function findChrome(): string {
  for (const candidate of CHROME_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `找不到无头浏览器。已尝试：\n  ${CHROME_CANDIDATES.join('\n  ')}\n可用 CHROME_BIN 环境变量指定。`,
  );
}

/**
 * 起一个只读的本机静态服务。
 *
 * @param rootDir 要发布的目录
 * @returns 服务地址与关闭函数
 */
export function startStaticServer(rootDir: string): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const rel = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^(\.\.[/\\])+/, '');
    const file = join(rootDir, rel);
    if (!file.startsWith(rootDir) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(res);
  });

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('本机 HTTP 端口分配失败');
      }
      resolvePromise({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
