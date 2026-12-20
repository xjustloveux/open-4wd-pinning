import { describe, expect, it } from 'vitest';
import { readCommittedUpstream, type GitRunner } from './vendor-upstream-revision';

const COMMIT = 'fedcba9876543210fedcba9876543210fedcba98';

function recordingGit(status: string, head: string, blob: (spec: string) => Buffer = Buffer.from) {
  const calls: (readonly string[])[] = [];
  const git: GitRunner = async (args) => {
    calls.push(args);
    if (args[0] === 'status') return Buffer.from(status);
    if (args[0] === 'rev-parse') return Buffer.from(head);
    return blob(args[2]!);
  };
  return { git, calls };
}

describe('committed upstream content', () => {
  it('returns the trimmed HEAD commit when the listed paths are clean', async () => {
    const { git } = recordingGit('', `${COMMIT}\n`);

    await expect(
      readCommittedUpstream({ cwd: '/upstream/src', paths: ['ledger/a.ts'], git }),
    ).resolves.toMatchObject({ commit: COMMIT });
  });

  it('lists modified, untracked, and ignored paths in status output', async () => {
    const { git, calls } = recordingGit('', `${COMMIT}\n`);

    await readCommittedUpstream({ cwd: '/upstream/src', paths: ['ledger/a.ts'], git });

    expect(calls[0]).toEqual([
      'status',
      '--porcelain=v1',
      '--untracked-files=all',
      '--ignored=matching',
      '--',
      'ledger/a.ts',
    ]);
  });

  it('reads every path as a blob of the HEAD commit, relative to the working directory', async () => {
    const { git, calls } = recordingGit('', `${COMMIT}\n`);

    await readCommittedUpstream({
      cwd: '/upstream/src',
      paths: ['ledger/a.ts', 'ledger/b.ts', '../package.json'],
      git,
    });

    expect(calls.slice(2)).toEqual([
      ['cat-file', 'blob', `${COMMIT}:./ledger/a.ts`],
      ['cat-file', 'blob', `${COMMIT}:./ledger/b.ts`],
      ['cat-file', 'blob', `${COMMIT}:../package.json`],
    ]);
  });

  it('returns blob bytes unchanged, keyed by the requested path', async () => {
    const bytes = Buffer.from([0x61, 0x0d, 0x0a, 0xff, 0x00]);
    const { git } = recordingGit('', `${COMMIT}\n`, () => bytes);

    const result = await readCommittedUpstream({ cwd: '/upstream/src', paths: ['a.bin'], git });

    expect([...result.files.keys()]).toEqual(['a.bin']);
    expect(result.files.get('a.bin')).toEqual(bytes);
  });

  it('rejects a path that the HEAD commit does not contain', async () => {
    const { git } = recordingGit('', `${COMMIT}\n`, () => {
      throw new Error('fatal: path does not exist');
    });

    await expect(
      readCommittedUpstream({ cwd: '/upstream/src', paths: ['ledger/a.ts'], git }),
    ).rejects.toThrow(`上游提交 ${COMMIT} 內讀不到 ledger/a.ts`);
  });

  it.each([[' M src/ledger/a.ts'], ['?? src/ledger/a.ts'], ['!! src/ledger/a.ts']])(
    'rejects status line %s without reading HEAD',
    async (line) => {
      const { git, calls } = recordingGit(`${line}\r\n`, `${COMMIT}\n`);

      await expect(
        readCommittedUpstream({ cwd: '/upstream/src', paths: ['ledger/a.ts'], git }),
      ).rejects.toThrow(line);
      expect(calls.map((args) => args[0])).toEqual(['status']);
    },
  );

  it.each([['HEAD'], [COMMIT.toUpperCase()], [COMMIT.slice(0, 39)], [`${COMMIT}0`]])(
    'rejects HEAD output %s that is not 40 lowercase hex characters without reading blobs',
    async (head) => {
      const { git, calls } = recordingGit('', `${head}\n`);

      await expect(
        readCommittedUpstream({ cwd: '/upstream/src', paths: ['ledger/a.ts'], git }),
      ).rejects.toThrow('40 字元');
      expect(calls.map((args) => args[0])).toEqual(['status', 'rev-parse']);
    },
  );
});
