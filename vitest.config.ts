import { defineConfig } from 'vitest/config';

/**
 * 测试只收 `tests/test_*.ts`。
 *
 * 夹具与语料放在 `tests/samples/`、`tests/gold/`、`tests/stress/`，
 * 那些是被测数据，不是测试文件；这里显式排除，避免把夹具当测试跑。
 */
export default defineConfig({
  test: {
    include: ['tests/test_*.ts'],
    exclude: ['node_modules/**', 'dist/**', 'out/**', 'data/**'],
    environment: 'node',
    reporters: 'default',
  },
});
