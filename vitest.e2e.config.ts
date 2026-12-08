import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@open4wd/interfaces': source('./core/vendor/interfaces/index.ts'),
      '@open4wd/system-constants': source('./core/vendor/system-constants/index.ts'),
    },
  },
  test: {
    // 多節點 in-process e2e，獨立於單元測試套件（pnpm e2e）
    include: ['e2e/**/*.e2e.spec.ts'],
    // tmp/** 為已列入 .gitignore 的本機暫存目錄，不屬於測試來源
    exclude: [...configDefaults.exclude, 'tmp/**'],
    // 同時 fork 數上限與單元測試套件一致，避免多個 fork 同時載入 libp2p／helia 等重模組時資源吃緊
    maxWorkers: 6,
    testTimeout: 60_000,
    environment: 'node',
  },
});
