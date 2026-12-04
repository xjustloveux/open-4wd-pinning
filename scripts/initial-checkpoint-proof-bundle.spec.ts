import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createInitialCheckpointProofBundle,
  parseInitialCheckpointProofBundle,
  serializeInitialCheckpointProofBundle,
} from '../core';
import { InitialCheckpointBundleFileError } from '../node';
import {
  BUNDLE_OUTPUT_TOO_LARGE,
  runInitialCheckpointProofBundleCli,
} from './initial-checkpoint-proof-bundle';
import { createTestScratchDir } from './test-scratch.test-support';
import {
  entryBlock,
  makeInitialCheckpointProofBundleFixture as fixture,
} from './initial-checkpoint-proof-bundle.test-support';

describe('initial checkpoint proof bundle', () => {
  it('records exactly the blocks used by full offline proof verification', async () => {
    const { proof, blocks } = await fixture();
    const bundle = await createInitialCheckpointProofBundle(proof, {
      get: (cid) => Promise.resolve(blocks.get(cid) ?? null),
    });
    const parsed = await parseInitialCheckpointProofBundle(
      JSON.parse(serializeInitialCheckpointProofBundle(bundle)),
    );

    expect(parsed.proof).toEqual(proof);
    expect([...parsed.blocks.keys()].sort()).toEqual([...blocks.keys()].sort());
  });

  it('rejects missing, altered, duplicate, and unreferenced packaged blocks', async () => {
    const { proof, blocks } = await fixture();
    const bundle = await createInitialCheckpointProofBundle(proof, {
      get: (cid) => Promise.resolve(blocks.get(cid) ?? null),
    });
    const missing = { ...bundle, blocks: bundle.blocks.slice(1) };
    await expect(parseInitialCheckpointProofBundle(missing)).rejects.toThrow(/missing/u);

    const altered = {
      ...bundle,
      blocks: bundle.blocks.map((block, index) =>
        index === 0 ? { ...block, bytesBase64: Buffer.from('altered').toString('base64') } : block,
      ),
    };
    await expect(parseInitialCheckpointProofBundle(altered)).rejects.toThrow(/CID/u);

    const duplicate = { ...bundle, blocks: [...bundle.blocks, bundle.blocks[0]!] };
    await expect(parseInitialCheckpointProofBundle(duplicate)).rejects.toThrow(/duplicate/u);

    const extra = entryBlock('not-referenced');
    const unreferenced = {
      ...bundle,
      blocks: [
        ...bundle.blocks,
        { cid: extra.cid, bytesBase64: Buffer.from(extra.bytes).toString('base64') },
      ],
    };
    await expect(parseInitialCheckpointProofBundle(unreferenced)).rejects.toThrow(/unreferenced/u);
  });
});

describe('ledger:rebirth-proof 命令列', () => {
  const scratchDirs: string[] = [];
  afterEach(() => {
    while (scratchDirs.length > 0)
      rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  });
  const scratch = (): string => {
    const dir = createTestScratchDir('o4wd-rebirth-proof');
    scratchDirs.push(dir);
    return dir;
  };

  /** 執行命令列並收集輸出。 */
  async function run(
    argv: readonly string[],
    read?: Parameters<typeof runInitialCheckpointProofBundleCli>[1]['read'],
  ): Promise<string[]> {
    const lines: string[] = [];
    await runInitialCheckpointProofBundleCli(argv, {
      stdout: (line) => lines.push(line),
      ...(read === undefined ? {} : { read }),
    });
    return lines;
  }

  it('由描述與區塊目錄產生 bundle，--verify 印出同一個 commitment 與區塊數；輸出檔已存在時不覆寫', async () => {
    const { proof, blocks } = await fixture();
    const dir = scratch();
    const blocksDir = join(dir, 'blocks');
    mkdirSync(blocksDir);
    for (const [cid, bytes] of blocks) writeFileSync(join(blocksDir, `${cid}.block`), bytes);
    const proofPath = join(dir, 'proof.json');
    writeFileSync(proofPath, JSON.stringify(proof), 'utf8');
    const output = join(dir, 'bundle.json');

    const args = ['--proof', proofPath, '--blocks-dir', blocksDir, '--output', output];
    expect(await run(args)).toEqual([
      `Initial checkpoint proof bundle created and verified: ${proof.commitment} (${blocks.size} blocks)`,
    ]);
    expect(await run(['--verify', output])).toEqual([
      `Initial checkpoint proof bundle verified: ${proof.commitment} (${blocks.size} blocks)`,
    ]);
    // 產出的檔案就是 vendored 模組輸出的文字。
    const parsed = await parseInitialCheckpointProofBundle(
      JSON.parse(readFileSync(output, 'utf8')),
    );
    expect(parsed.proof).toEqual(proof);

    const before = readFileSync(output, 'utf8');
    await expect(run(args)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(output, 'utf8')).toBe(before);
  });

  it('產生的 bundle 寫成文字時超過字串長度上限：以固定訊息結束，不寫出輸出檔；其他失敗原樣交出', async () => {
    const { proof, blocks } = await fixture();
    const dir = scratch();
    const blocksDir = join(dir, 'blocks');
    mkdirSync(blocksDir);
    for (const [cid, bytes] of blocks) writeFileSync(join(blocksDir, `${cid}.block`), bytes);
    const proofPath = join(dir, 'proof.json');
    writeFileSync(proofPath, JSON.stringify(proof), 'utf8');
    const output = join(dir, 'bundle.json');
    const args = ['--proof', proofPath, '--blocks-dir', blocksDir, '--output', output];
    const lines: string[] = [];
    const runWith = (failure: Error): Promise<void> =>
      runInitialCheckpointProofBundleCli(args, {
        stdout: (line) => lines.push(line),
        serialize: () => {
          throw failure;
        },
      });

    const tooLong = await runWith(new RangeError('Invalid string length')).then(
      () => null,
      (error: unknown) => error,
    );
    expect(tooLong).toBeInstanceOf(Error);
    expect(tooLong).not.toBeInstanceOf(RangeError);
    expect((tooLong as Error).message).toBe(BUNDLE_OUTPUT_TOO_LARGE);
    expect(BUNDLE_OUTPUT_TOO_LARGE).toBe(
      'initial checkpoint proof bundle output exceeds the maximum string length of this runtime',
    );
    expect(existsSync(output)).toBe(false);

    const other = new Error('serializer failed');
    await expect(runWith(other)).rejects.toBe(other);
    expect(existsSync(output)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('--verify 的檔案位元組數超過上限時不讀檔，以固定訊息結束；等於上限時照常驗證', async () => {
    const { bundle, proof } = await fixture();
    const text = serializeInitialCheckpointProofBundle(bundle);
    const path = join(scratch(), 'bundle.json');
    writeFileSync(path, text, 'utf8');
    const size = Buffer.byteLength(text, 'utf8');
    let reads = 0;
    const readTextFile = async (): Promise<string> => {
      reads += 1;
      return text;
    };

    const failure = await run(['--verify', path], { maxFileBytes: size - 1, readTextFile }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(InitialCheckpointBundleFileError);
    expect((failure as Error).message).toBe(
      'initial checkpoint proof bundle file exceeds the maximum string length of this runtime',
    );
    expect(reads).toBe(0);

    expect(await run(['--verify', path], { maxFileBytes: size, readTextFile })).toEqual([
      `Initial checkpoint proof bundle verified: ${proof.commitment} (${bundle.blocks.length} blocks)`,
    ]);
    expect(reads).toBe(1);
  });

  it('--verify 的檔案不存在時回報讀不到與系統代碼', async () => {
    await expect(run(['--verify', join(scratch(), 'absent.json')])).rejects.toMatchObject({
      reason: 'file-unreadable',
      systemCode: 'ENOENT',
    });
  });

  it.each([
    [[]],
    [['--verify']],
    [['--proof', 'p.json', '--blocks-dir', 'blocks']],
    [['--proof', 'p.json', '--proof', 'q.json', '--blocks-dir', 'b', '--output', 'o']],
    [['--unknown', 'x', '--blocks-dir', 'b', '--output', 'o']],
  ])('參數 %j 不合法時印出用法，不寫任何檔案', async (argv) => {
    const dir = scratch();
    await expect(run(argv)).rejects.toThrow(
      'usage: --verify <bundle> OR --proof <json> --blocks-dir <dir> --output <bundle>',
    );
    expect(existsSync(join(dir, 'o'))).toBe(false);
  });
});
