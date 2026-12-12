import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { resolve } from 'node:path';
import solid from 'vite-plugin-solid';

/**
 * Electron 主进程 / 预加载 / 渲染进程三段构建配置。
 *
 * 主进程承载归因引擎与本机 SQLite 台账；渲染进程是 SolidJS 工作台；
 * 两个进程之间只走 preload 暴露的窄 IPC 通道（任务 39 补齐托盘与常驻）。
 */
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') },
      },
    },
  },
  renderer: {
    // SolidJS 的 JSX 转换：没有它 .tsx 里的 JSX 会被当成 React 编译
    plugins: [solid()],
    resolve: {
      alias: {
        '@renderer': resolve(__dirname, 'src/renderer'),
        '@core': resolve(__dirname, 'src/core'),
      },
    },
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html') },
      },
    },
  },
});
