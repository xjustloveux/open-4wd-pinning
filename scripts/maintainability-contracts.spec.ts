import { access, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const source = (path: string): Promise<string> => readFile(new URL(path, root), 'utf8');

interface VitestTestOptions {
  readonly exclude?: readonly string[];
  readonly maxWorkers?: number;
}

/** 三份 vitest 設定（單元、整合、e2e）各自的 `test` 區段。 */
async function vitestSuites(): Promise<VitestTestOptions[]> {
  const suites = await Promise.all([
    import('../vitest.config'),
    import('../vitest.integration.config'),
    import('../vitest.e2e.config'),
  ]);
  return suites.map((suite) => (suite.default as { test?: VitestTestOptions }).test ?? {});
}

describe('pinning maintainability contracts', () => {
  it('keeps deploy TypeScript inside the main typecheck', async () => {
    const config = JSON.parse(await source('tsconfig.json')) as { exclude?: string[] };
    expect(config.exclude ?? []).not.toContain('deploy');
  });

  it('keeps the ignored local tmp directory out of typecheck, lint, and every vitest suite', async () => {
    const config = JSON.parse(await source('tsconfig.json')) as { exclude?: string[] };
    expect(config.exclude ?? []).toContain('tmp');

    // eslint.config.js 是沒有型別宣告的 JS 模組，以 URL 動態載入。
    const eslintConfig = new URL('../eslint.config.js', import.meta.url).href;
    const eslint = ((await import(eslintConfig)) as { default: unknown }).default as {
      ignores?: string[];
      files?: unknown;
    }[];
    const globalIgnores = eslint
      .filter((entry) => entry.files === undefined && Object.keys(entry).join() === 'ignores')
      .flatMap((entry) => entry.ignores ?? []);
    expect(globalIgnores).toContain('tmp/**');

    for (const test of await vitestSuites()) {
      expect(test.exclude ?? []).toContain('tmp/**');
      expect(test.exclude ?? []).toContain('**/node_modules/**');
    }
    // 本案載入整份 eslint 設定（含 typescript-eslint），載入時間隨機器負載變動。
  }, 30_000);

  it('caps concurrent vitest workers at six in every suite', async () => {
    for (const test of await vitestSuites()) {
      expect(test.maxWorkers).toBeLessThanOrEqual(6);
    }
  });

  it('provides node and DMCA barrels for external consumers', async () => {
    await expect(access(new URL('node/index.ts', root))).resolves.toBeUndefined();
    const [dmcaExport, config, main, genesis] = await Promise.all([
      source('scripts/dmca-export.ts'),
      source('config/load.ts'),
      source('app/main.ts'),
      source('scripts/ledger-genesis.ts'),
    ]);
    expect(dmcaExport).not.toMatch(/from ['"]\.\.\/dmca\//u);
    expect(config).not.toMatch(/from ['"]\.\.\/api\//u);
    expect(main).not.toMatch(/from ['"]\.\.\/node\//u);
    expect(genesis).not.toMatch(/from ['"]\.\.\/node\//u);
  });

  it('defines the notice payload guard once and shares it', async () => {
    const [service, store, types] = await Promise.all([
      source('dmca/service.ts'),
      source('dmca/store.ts'),
      source('dmca/types.ts'),
    ]);
    expect([service, store, types].join('\n').match(/function isNoticePayload/g)).toHaveLength(1);
  });

  it('workflow tests resolve files from import.meta.url instead of process CWD', async () => {
    const workflowSpec = await source('scripts/workflow.spec.ts');
    expect(workflowSpec).toContain('new URL(');
    expect(workflowSpec).not.toContain("readFile('.github/");
  });

  it('pins the Docker base image to a complete registry digest', async () => {
    const dockerfile = await source('deploy/docker/Dockerfile');
    expect(dockerfile).toMatch(/^FROM node:24-alpine@sha256:[0-9a-f]{64}$/mu);
  });
});
