import { defineConfig } from 'vitest/config';
import path from 'node:path';
export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts', 'test/integration/**/*.test.ts'],
    testTimeout: 60000,
    hookTimeout: 60000,
    pool: 'forks',
    poolOptions: { forks: { singleFork: false } },
  },
  resolve: { alias: { vscode: path.resolve(__dirname, 'test/helpers/vscodeMock.ts') } },
});
