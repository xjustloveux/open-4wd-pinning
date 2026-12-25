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
    // 同時 fork 數上限為 6：各 fork 都載入 libp2p／helia 等重模組，上限讓整套測試的記憶體與 CPU
    // 用量維持在一般開發機能穩定承受的範圍，不隨核心數放大
    maxWorkers: 6,
    // 整合／e2e 測試各自獨立設定檔管理（pnpm test:integration／pnpm e2e），不進本套件；
    // tmp/** 為已列入 .gitignore 的本機暫存目錄，不屬於測試來源
    exclude: [
      ...configDefaults.exclude,
      'tmp/**',
      '**/*.integration.spec.ts',
      '**/*.e2e.spec.ts',
      'scripts/check-audit-diff.test.mjs',
      'scripts/comment-hook-runner.test.mjs',
      'scripts/eslint-comment-quality.test.mjs',
      'scripts/image-build-inputs.test.mjs',
      'scripts/issue-maintenance.test.mjs',
      'scripts/issue-references.test.mjs',
      'scripts/prepare-graphify-release.test.mjs',
      'scripts/run-graphify-release.test.mjs',
    ],
  },
});
