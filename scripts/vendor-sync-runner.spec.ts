import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestScratchDir } from './test-scratch.test-support';
import { PINNED_PACKAGES } from './vendor-contract';
import { syncVendor } from './vendor-sync-runner';
import type { GitRunner } from './vendor-upstream-revision';

const scratchDirs: string[] = [];
const UPSTREAM_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const LISTED_FILES = ['ledger/example.ts', 'ledger/other.ts'];

interface GitCall {
  readonly args: readonly string[];
  readonly cwd: string;
}

interface FakeGitOptions {
  readonly status?: string;
  readonly head?: string;
  /** 提交內的 blob；未列出的路徑取呼叫當下的工作區檔。鍵是 `cat-file` 收到的路徑（含 `./`）。 */
  readonly blobs?: Readonly<Record<string, string>>;
  /** 每次 `cat-file` 之前執行。 */
  readonly beforeCatFile?: () => Promise<void>;
  /** 收到這個子命令時拋錯。 */
  readonly failOn?: string;
}

function fakeGit(options: FakeGitOptions = {}) {
  const calls: GitCall[] = [];
  const git: GitRunner = async (args, cwd) => {
    calls.push({ args, cwd });
    if (args[0] === options.failOn) throw new Error(`git ${args[0]} failed`);
    if (args[0] === 'status') return Buffer.from(options.status ?? '');
    if (args[0] === 'rev-parse') return Buffer.from(options.head ?? `${UPSTREAM_COMMIT}\n`);
    await options.beforeCatFile?.();
    const path = args[2]!.slice(args[2]!.indexOf(':') + 1);
    const blob = options.blobs?.[path];
    return blob === undefined ? readFile(join(cwd, path)) : Buffer.from(blob);
  };
  return { git, calls };
}

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(omitPackage?: string) {
  const root = createTestScratchDir('open4wd-pinning-sync');
  scratchDirs.push(root);
  const repoRoot = join(root, 'pinning');
  const upstreamRoot = join(root, 'main', 'src');
  const vendorRoot = join(repoRoot, 'core', 'vendor');
  await mkdir(join(upstreamRoot, 'ledger'), { recursive: true });
  await mkdir(join(vendorRoot, 'ledger'), { recursive: true });
  await mkdir(join(repoRoot, 'scripts'), { recursive: true });
  const packages = Object.fromEntries(
    PINNED_PACKAGES.filter((name) => name !== omitPackage).map((name) => [name, '^1.2.3']),
  );
  await writeFile(join(root, 'main', 'package.json'), JSON.stringify({ dependencies: packages }));
  await writeFile(join(upstreamRoot, 'ledger', 'example.ts'), 'new source');
  await writeFile(join(upstreamRoot, 'ledger', 'other.ts'), 'other source');
  await writeFile(join(vendorRoot, 'ledger', 'example.ts'), 'old target');
  await writeFile(join(vendorRoot, 'ledger', 'other.ts'), 'old other');
  await writeFile(
    join(vendorRoot, 'MANIFEST.json'),
    JSON.stringify({
      files: LISTED_FILES.map((path) => ({ path, upstream: `src/${path}`, sha256: 'old' })),
    }),
  );
  await writeFile(
    join(repoRoot, 'scripts', 'vendor-list.json'),
    JSON.stringify({
      upstreamRoot: '../main/src',
      targetRoot: 'core/vendor',
      files: LISTED_FILES,
    }),
  );
  return { repoRoot, upstreamRoot, vendorRoot, git: fakeGit().git };
}

async function snapshot(vendorRoot: string) {
  return Promise.all(
    [...LISTED_FILES, 'MANIFEST.json'].map((path) => readFile(join(vendorRoot, path))),
  );
}

describe('pinning vendor sync semantic package contract', () => {
  it('writes the upstream package declarations used by the same sync', async () => {
    const paths = await fixture();

    await syncVendor(paths);

    const manifest = JSON.parse(await readFile(join(paths.vendorRoot, 'MANIFEST.json'), 'utf8'));
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.upstreamRepo).toBe('xjustloveux/open-4wd');
    expect(manifest.semanticPackages).toEqual(
      Object.fromEntries(PINNED_PACKAGES.map((name) => [name, '^1.2.3'])),
    );
  });

  it('rejects a missing semantic package before changing targets or MANIFEST', async () => {
    const paths = await fixture(PINNED_PACKAGES[0]);
    const before = await snapshot(paths.vendorRoot);

    await expect(syncVendor(paths)).rejects.toThrow(PINNED_PACKAGES[0]);
    expect(await snapshot(paths.vendorRoot)).toEqual(before);
  });

  it('rejects an import type outside the source list before changing targets or MANIFEST', async () => {
    const paths = await fixture();
    const before = await snapshot(paths.vendorRoot);
    await writeFile(
      join(paths.upstreamRoot, 'ledger', 'example.ts'),
      "type Missing = import('./missing').Missing;\nexport const value: Missing | null = null;\n",
    );

    await expect(syncVendor(paths)).rejects.toThrow('import 閉包不完整');
    expect(await snapshot(paths.vendorRoot)).toEqual(before);
  });
});

describe('pinning vendor sync upstream commit', () => {
  it('records the upstream HEAD commit in MANIFEST', async () => {
    const paths = await fixture();

    await syncVendor(paths);

    const manifest = JSON.parse(await readFile(join(paths.vendorRoot, 'MANIFEST.json'), 'utf8'));
    expect(manifest.upstreamCommit).toBe(UPSTREAM_COMMIT);
  });

  it('asks git for the status of every listed file and the upstream package.json', async () => {
    const paths = await fixture();
    const { git, calls } = fakeGit();

    await syncVendor({ ...paths, git });

    const status = calls.find((call) => call.args[0] === 'status');
    expect(status?.cwd).toBe(paths.upstreamRoot);
    expect(status?.args.slice(status.args.indexOf('--') + 1)).toEqual([
      ...LISTED_FILES,
      '../package.json',
    ]);
  });

  it('copies blobs of the recorded commit even when the working tree changes during the read', async () => {
    const paths = await fixture();
    const { git } = fakeGit({
      blobs: {
        './ledger/example.ts': 'committed example',
        './ledger/other.ts': 'committed other',
      },
      beforeCatFile: async () => {
        for (const path of LISTED_FILES)
          await writeFile(join(paths.upstreamRoot, path), 'working tree edit');
      },
    });

    await syncVendor({ ...paths, git });

    expect(await readFile(join(paths.vendorRoot, 'ledger', 'example.ts'), 'utf8')).toBe(
      'committed example',
    );
    expect(await readFile(join(paths.vendorRoot, 'ledger', 'other.ts'), 'utf8')).toBe(
      'committed other',
    );
    const manifest = JSON.parse(await readFile(join(paths.vendorRoot, 'MANIFEST.json'), 'utf8'));
    expect(manifest.files.map(({ sha256 }: { sha256: string }) => sha256)).toEqual([
      createHash('sha256').update('committed example').digest('hex'),
      createHash('sha256').update('committed other').digest('hex'),
    ]);
  });

  it('reads package.json declarations from the recorded commit', async () => {
    const paths = await fixture();
    const committedPackages = Object.fromEntries(PINNED_PACKAGES.map((name) => [name, '7.7.7']));
    const { git } = fakeGit({
      blobs: { '../package.json': JSON.stringify({ dependencies: committedPackages }) },
    });

    await syncVendor({ ...paths, git });

    const manifest = JSON.parse(await readFile(join(paths.vendorRoot, 'MANIFEST.json'), 'utf8'));
    expect(manifest.semanticPackages).toEqual(committedPackages);
  });

  it('rejects uncommitted upstream content before changing targets or MANIFEST', async () => {
    const paths = await fixture();
    const before = await snapshot(paths.vendorRoot);

    await expect(
      syncVendor({ ...paths, git: fakeGit({ status: ' M src/ledger/other.ts\n' }).git }),
    ).rejects.toThrow('src/ledger/other.ts');
    expect(await snapshot(paths.vendorRoot)).toEqual(before);
  });

  it('rejects an upstream HEAD that is not a 40-character hex commit before changing targets or MANIFEST', async () => {
    const paths = await fixture();
    const before = await snapshot(paths.vendorRoot);

    await expect(syncVendor({ ...paths, git: fakeGit({ head: 'HEAD\n' }).git })).rejects.toThrow(
      '40 字元',
    );
    expect(await snapshot(paths.vendorRoot)).toEqual(before);
  });

  it.each([['status'], ['rev-parse'], ['cat-file']])(
    'stops without writing any file when git %s fails',
    async (failOn) => {
      const paths = await fixture();
      const before = await snapshot(paths.vendorRoot);

      await expect(syncVendor({ ...paths, git: fakeGit({ failOn }).git })).rejects.toThrow();
      expect(await snapshot(paths.vendorRoot)).toEqual(before);
    },
  );
});
