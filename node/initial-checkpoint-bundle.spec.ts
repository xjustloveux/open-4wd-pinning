/**
 * 來源檢查點證明 bundle 的讀檔與啟動前核對：四個固定代碼、判定的先後、原因代碼、檔案大小的守門，
 * 以及交回的區塊。每一案用自己的暫存目錄與 bundle 檔。
 */
import { constants as bufferConstants } from 'node:buffer';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cidMatchesBytes, serializeInitialCheckpointProofBundle, type PeerId } from '../core';
import { makeInitialCheckpointProofBundleFixture } from '../scripts/initial-checkpoint-proof-bundle.test-support';
import { createTestScratchDir } from '../scripts/test-scratch.test-support';
import {
  InitialCheckpointBundleFileError,
  LedgerInitialCheckpointBundleError,
  loadInitialCheckpointBundle,
  readInitialCheckpointBundleText,
} from './initial-checkpoint-bundle';
import { describeLedgerStartFailure } from './ledger-sync-supervisor';
import {
  addressOf,
  peerIdForLabel,
  rebornLedgerFixture,
  testTrustRoot,
  type RebornLedgerFixture,
} from './ledger-node.test-support';

const scratchDirs: string[] = [];
afterEach(() => {
  while (scratchDirs.length > 0)
    rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

/** 把文字寫成一個獨立暫存目錄裡的 bundle 檔。 */
function bundleFile(text: string): string {
  const dir = createTestScratchDir('o4wd-bundle');
  scratchDirs.push(dir);
  const path = join(dir, 'bundle.json');
  writeFileSync(path, text, 'utf8');
  return path;
}

/** 斷言訊息不帶 bundle 檔的路徑：完整路徑、所在目錄的名稱與檔名都不出現。 */
function expectNoPath(message: string, path: string): void {
  expect(message).not.toContain(path);
  expect(message).not.toContain(basename(dirname(path)));
  expect(message).not.toContain(basename(path));
}

async function fixtureFor(label: string): Promise<RebornLedgerFixture & { signer: PeerId }> {
  const signer = await peerIdForLabel(label);
  return { ...(await rebornLedgerFixture([signer])), signer };
}

/** 核對的失敗；沒有失敗時為 null。 */
async function failureOf(
  ...args: Parameters<typeof loadInitialCheckpointBundle>
): Promise<unknown> {
  return loadInitialCheckpointBundle(...args).then(
    () => null,
    (error: unknown) => error,
  );
}

describe('loadInitialCheckpointBundle', () => {
  it('合格的 bundle 與相符的設定：交回驗過的描述與全部區塊，每一塊的內容與 CID 相符', async () => {
    const fx = await fixtureFor('icb-ok');
    const loaded = await loadInitialCheckpointBundle({
      path: bundleFile(fx.bundleText),
      commitment: fx.proof.commitment,
      trustRoot: fx.trustRoot,
    });
    expect(loaded.proof).toEqual(fx.proof);
    expect([...loaded.blocks.keys()].sort()).toEqual([...fx.blockCids].sort());
    for (const [cid, bytes] of loaded.blocks) expect(cidMatchesBytes(cid, bytes)).toBe(true);
    expect(loaded.blocks).toBeInstanceOf(Map);
  });

  it('信任根的治理簽署者有重複、順序不同時，去除重複並排序後與目標簽署者相同即通過', async () => {
    const first = await peerIdForLabel('icb-order-a');
    const second = await peerIdForLabel('icb-order-b');
    const third = await peerIdForLabel('icb-order-c');
    const fx = await rebornLedgerFixture([first, second, third]);
    const reversed = [...fx.trustRoot.governanceSigners].sort().reverse();
    const loaded = await loadInitialCheckpointBundle({
      path: bundleFile(fx.bundleText),
      commitment: fx.proof.commitment,
      trustRoot: { ...fx.trustRoot, governanceSigners: [...reversed, reversed[0]!] },
    });
    expect(loaded.proof.commitment).toBe(fx.proof.commitment);
  });

  it('相對路徑以行程的工作目錄為基準', async () => {
    const fx = await fixtureFor('icb-relative');
    const path = relative(process.cwd(), bundleFile(fx.bundleText));
    expect(path.startsWith('tmp')).toBe(true);
    const loaded = await loadInitialCheckpointBundle({
      path,
      commitment: fx.proof.commitment,
      trustRoot: fx.trustRoot,
    });
    expect(loaded.blocks.size).toBe(fx.blockCids.length);
  });

  describe('ledger-initial-checkpoint-bundle-invalid', () => {
    it('檔案不存在：原因代碼 file-unreadable 與系統代碼 ENOENT，訊息點名設定變數、不含路徑', async () => {
      const fx = await fixtureFor('icb-missing');
      const dir = createTestScratchDir('o4wd-bundle');
      scratchDirs.push(dir);
      const path = join(dir, 'absent-bundle.json');
      const failure = await failureOf({
        path,
        commitment: fx.proof.commitment,
        trustRoot: fx.trustRoot,
      });
      expect(failure).toBeInstanceOf(LedgerInitialCheckpointBundleError);
      expect(failure).toMatchObject({
        code: 'ledger-initial-checkpoint-bundle-invalid',
        reason: 'file-unreadable',
      });
      const message = (failure as Error).message;
      expect(message).toContain(
        'ledger-initial-checkpoint-bundle-invalid（file-unreadable）：LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH',
      );
      expect(message).toContain('（ENOENT）');
      expect(message).not.toContain('absent-bundle');
      expect(message).not.toContain(dir);
      expect(message).not.toContain('\n');
      expect(describeLedgerStartFailure(failure)).toEqual({
        exitCode: 3,
        message: `設定錯誤——${message}`,
      });
    });

    it('路徑指向目錄：原因代碼 file-unreadable', async () => {
      const fx = await fixtureFor('icb-dir');
      const dir = createTestScratchDir('o4wd-bundle');
      scratchDirs.push(dir);
      mkdirSync(join(dir, 'bundle.json'));
      await expect(
        failureOf({
          path: join(dir, 'bundle.json'),
          commitment: fx.proof.commitment,
          trustRoot: fx.trustRoot,
        }),
      ).resolves.toMatchObject({
        code: 'ledger-initial-checkpoint-bundle-invalid',
        reason: 'file-unreadable',
      });
    });

    it.each([
      ['空檔', ''],
      ['截斷的 JSON', '{"version":1,"proof":'],
      ['不是 JSON 的文字', 'bundle'],
    ])('%s：原因代碼 not-json，訊息不含檔案內容', async (_title, text) => {
      const fx = await fixtureFor('icb-notjson');
      const failure = await failureOf({
        path: bundleFile(text),
        commitment: fx.proof.commitment,
        trustRoot: fx.trustRoot,
      });
      expect(failure).toMatchObject({
        code: 'ledger-initial-checkpoint-bundle-invalid',
        reason: 'not-json',
      });
      expect((failure as Error).message).not.toContain('{"version"');
    });

    it.each([
      ['JSON 陣列', () => '[]'],
      ['JSON null', () => 'null'],
      [
        '多一個鍵',
        (fx: RebornLedgerFixture) => JSON.stringify({ ...JSON.parse(fx.bundleText), extra: 1 }),
      ],
      [
        'version 不是 1',
        (fx: RebornLedgerFixture) => JSON.stringify({ ...JSON.parse(fx.bundleText), version: 2 }),
      ],
      [
        '少一塊',
        (fx: RebornLedgerFixture) => {
          const wire = JSON.parse(fx.bundleText) as { blocks: unknown[] };
          return JSON.stringify({ ...wire, blocks: wire.blocks.slice(1) });
        },
      ],
      [
        '某一塊的內容與 CID 不符',
        (fx: RebornLedgerFixture) => {
          const wire = JSON.parse(fx.bundleText) as { blocks: { cid: string }[] };
          const altered = wire.blocks.map((block, index) =>
            index === 0
              ? { cid: block.cid, bytesBase64: Buffer.from('altered').toString('base64') }
              : block,
          );
          return JSON.stringify({ ...wire, blocks: altered });
        },
      ],
      [
        '描述的 commitment 與描述的內容不符',
        (fx: RebornLedgerFixture) => {
          const wire = JSON.parse(fx.bundleText) as { proof: Record<string, unknown> };
          return JSON.stringify({ ...wire, proof: { ...wire.proof, commitment: 'b'.repeat(64) } });
        },
      ],
    ])('%s：原因代碼 verification-failed', async (_title, textOf) => {
      const fx = await fixtureFor('icb-verify');
      const failure = await failureOf({
        path: bundleFile(textOf(fx)),
        commitment: fx.proof.commitment,
        trustRoot: fx.trustRoot,
      });
      expect(failure).toBeInstanceOf(LedgerInitialCheckpointBundleError);
      expect(failure).toMatchObject({
        code: 'ledger-initial-checkpoint-bundle-invalid',
        reason: 'verification-failed',
      });
      expect(describeLedgerStartFailure(failure)?.exitCode).toBe(3);
    });

    it('verification-failed 的訊息在括號內帶離線驗證回報的原因', async () => {
      const fx = await fixtureFor('icb-verify-reason');
      const wire = JSON.parse(fx.bundleText) as { blocks: { cid: string }[] };
      const altered = wire.blocks.map((block, index) =>
        index === 0
          ? { cid: block.cid, bytesBase64: Buffer.from('altered').toString('base64') }
          : block,
      );
      const source = (text: string) => ({
        path: bundleFile(text),
        commitment: fx.proof.commitment,
        trustRoot: fx.trustRoot,
      });
      const prefix =
        'ledger-initial-checkpoint-bundle-invalid（verification-failed）：LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH 指向的來源檢查點證明 bundle 沒有通過離線驗證（';
      const mismatch = await failureOf(source(JSON.stringify({ ...wire, blocks: altered })));
      expect((mismatch as Error).message).toContain(
        `${prefix}initial checkpoint proof bundle block CID mismatch）；`,
      );
      const shape = await failureOf(source(JSON.stringify({ ...wire, version: 2 })));
      expect((shape as Error).message).toContain(
        `${prefix}invalid initial checkpoint proof bundle version or blocks）；`,
      );
    });

    it('含有驗證時沒有讀到的區塊：原因代碼 verification-failed', async () => {
      const fx = await fixtureFor('icb-extra');
      const other = await fixtureFor('icb-extra-other');
      const wire = JSON.parse(fx.bundleText) as { blocks: { cid: string }[] };
      const foreign = (JSON.parse(other.bundleText) as { blocks: { cid: string }[] }).blocks.find(
        (block) => !wire.blocks.some(({ cid }) => cid === block.cid),
      )!;
      await expect(
        failureOf({
          path: bundleFile(JSON.stringify({ ...wire, blocks: [...wire.blocks, foreign] })),
          commitment: fx.proof.commitment,
          trustRoot: fx.trustRoot,
        }),
      ).resolves.toMatchObject({
        code: 'ledger-initial-checkpoint-bundle-invalid',
        reason: 'verification-failed',
      });
    });

    it('檔案位元組數超過上限：原因代碼 file-too-large，沒有讀入檔案', async () => {
      const fx = await fixtureFor('icb-large');
      const path = bundleFile(fx.bundleText);
      const size = Buffer.byteLength(fx.bundleText, 'utf8');
      let reads = 0;
      const readTextFile = async (): Promise<string> => {
        reads += 1;
        return fx.bundleText;
      };
      const source = { path, commitment: fx.proof.commitment, trustRoot: fx.trustRoot };
      const failure = await failureOf(source, { maxFileBytes: size - 1, readTextFile });
      expect(failure).toMatchObject({
        code: 'ledger-initial-checkpoint-bundle-invalid',
        reason: 'file-too-large',
      });
      expect((failure as Error).message).toContain(
        'ledger-initial-checkpoint-bundle-invalid（file-too-large）',
      );
      expect((failure as Error).message).toContain('單一字串的長度上限');
      expect(reads).toBe(0);
      expect(describeLedgerStartFailure(failure)?.exitCode).toBe(3);
      // 位元組數恰好等於上限的檔案照常讀入。
      await expect(
        loadInitialCheckpointBundle(source, { maxFileBytes: size, readTextFile }),
      ).resolves.toMatchObject({ proof: { commitment: fx.proof.commitment } });
      expect(reads).toBe(1);
    });

    it('預設的上限是執行環境單一字串的長度上限：回報的位元組數超過它時不讀檔', async () => {
      const fx = await fixtureFor('icb-large-default');
      let reads = 0;
      const options = (size: number) => ({
        fileSize: async () => size,
        readTextFile: async () => {
          reads += 1;
          return fx.bundleText;
        },
      });
      const source = {
        path: bundleFile(fx.bundleText),
        commitment: fx.proof.commitment,
        trustRoot: fx.trustRoot,
      };
      await expect(
        failureOf(source, options(bufferConstants.MAX_STRING_LENGTH + 1)),
      ).resolves.toMatchObject({ reason: 'file-too-large' });
      expect(reads).toBe(0);
      await expect(
        loadInitialCheckpointBundle(source, options(bufferConstants.MAX_STRING_LENGTH)),
      ).resolves.toMatchObject({ proof: { commitment: fx.proof.commitment } });
      expect(reads).toBe(1);
    });

    it('取得大小之後讀成字串時被執行環境以長度上限拒絕：同樣是 file-too-large', async () => {
      const fx = await fixtureFor('icb-large-race');
      const tooLong = Object.assign(new Error('Cannot create a string longer than the limit'), {
        code: 'ERR_STRING_TOO_LONG',
      });
      await expect(
        failureOf(
          {
            path: bundleFile(fx.bundleText),
            commitment: fx.proof.commitment,
            trustRoot: fx.trustRoot,
          },
          { readTextFile: async () => Promise.reject(tooLong) },
        ),
      ).resolves.toMatchObject({
        code: 'ledger-initial-checkpoint-bundle-invalid',
        reason: 'file-too-large',
      });
    });

    it('讀檔錯誤的系統代碼只帶出大寫英文字母開頭、其後為大寫英數字或底線的字串', async () => {
      const fx = await fixtureFor('icb-syscode');
      const source = {
        path: bundleFile(fx.bundleText),
        commitment: fx.proof.commitment,
        trustRoot: fx.trustRoot,
      };
      const denied = await failureOf(source, {
        readTextFile: async () =>
          Promise.reject(Object.assign(new Error('denied /secret/path'), { code: 'EACCES' })),
      });
      expect((denied as Error).message).toContain('讀不到（EACCES）');
      expect((denied as Error).message).not.toContain('/secret/path');
      const odd = await failureOf(source, {
        readTextFile: async () =>
          Promise.reject(Object.assign(new Error('odd'), { code: 'not a code: /secret/path' })),
      });
      expect(odd).toMatchObject({ reason: 'file-unreadable' });
      expect((odd as Error).message).not.toContain('secret');
      expect((odd as Error).message).toContain('bundle 讀不到；');
      // 大寫字母開頭、其後帶路徑的代碼同樣不帶出。
      for (const code of ['E/secret/path', 'ENOENT /secret/path', 'E-SECRET', 'Enoent']) {
        const upper = await failureOf(source, {
          readTextFile: async () => Promise.reject(Object.assign(new Error('odd'), { code })),
        });
        expect(upper).toMatchObject({ reason: 'file-unreadable' });
        expect((upper as Error).message).not.toContain(code);
        expect((upper as Error).message).toContain('bundle 讀不到；');
      }
      // 不是大寫英文字母開頭的代碼不帶出；大寫字母開頭、其後含數字與底線的代碼帶出。
      for (const code of ['1ABC', '_X']) {
        const leading = await failureOf(source, {
          readTextFile: async () => Promise.reject(Object.assign(new Error('odd'), { code })),
        });
        expect((leading as Error).message).not.toContain(code);
        expect((leading as Error).message).toContain('bundle 讀不到；');
      }
      const digits = await failureOf(source, {
        readTextFile: async () =>
          Promise.reject(Object.assign(new Error('odd'), { code: 'E2BIG_X1' })),
      });
      expect((digits as Error).message).toContain('讀不到（E2BIG_X1）');
    });

    it('讀檔階段不屬於檔案讀取的失敗（路徑不是字串）同樣歸為 file-unreadable，不帶系統代碼', async () => {
      const fx = await fixtureFor('icb-not-a-path');
      const failure = await failureOf({
        path: undefined as unknown as string,
        commitment: fx.proof.commitment,
        trustRoot: fx.trustRoot,
      });
      expect(failure).toBeInstanceOf(LedgerInitialCheckpointBundleError);
      expect(failure).toMatchObject({
        code: 'ledger-initial-checkpoint-bundle-invalid',
        reason: 'file-unreadable',
      });
      expect((failure as Error).message).toContain('bundle 讀不到；');
    });
  });

  it('bundle 描述的 commitment 與設定的不同：ledger-initial-checkpoint-commitment-mismatch，訊息帶兩個 commitment', async () => {
    const fx = await fixtureFor('icb-commitment');
    const configured = 'c'.repeat(64);
    const path = bundleFile(fx.bundleText);
    const failure = await failureOf({ path, commitment: configured, trustRoot: fx.trustRoot });
    expectNoPath((failure as Error).message, path);
    expect(failure).toBeInstanceOf(LedgerInitialCheckpointBundleError);
    expect(failure).toMatchObject({ code: 'ledger-initial-checkpoint-commitment-mismatch' });
    expect((failure as LedgerInitialCheckpointBundleError).reason).toBeUndefined();
    const message = (failure as Error).message;
    expect(message).toContain('ledger-initial-checkpoint-commitment-mismatch：');
    expect(message).toContain(fx.proof.commitment);
    expect(message).toContain(configured);
    expect(message).toContain('LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT');
    expect(message).not.toContain('\n');
    expect(describeLedgerStartFailure(failure)).toEqual({
      exitCode: 3,
      message: `設定錯誤——${message}`,
    });
  });

  it.each([
    ['最後一個字元', 63],
    ['第一個字元', 0],
    ['中間的一個字元', 32],
  ])('設定的 commitment 只有%s與 bundle 的不同：以 commitment 不同被拒', async (_title, at) => {
    const fx = await fixtureFor('icb-commitment-one-char');
    const actual = fx.proof.commitment;
    const replaced = actual[at] === '0' ? '1' : '0';
    const configured = `${actual.slice(0, at)}${replaced}${actual.slice(at + 1)}`;
    expect(configured).toHaveLength(64);
    expect(configured).not.toBe(actual);
    await expect(
      failureOf({
        path: bundleFile(fx.bundleText),
        commitment: configured,
        trustRoot: fx.trustRoot,
      }),
    ).resolves.toMatchObject({ code: 'ledger-initial-checkpoint-commitment-mismatch' });
  });

  it('另一份合格的 bundle（目標簽署者相同）：以 commitment 不同被拒', async () => {
    const signer = await peerIdForLabel('icb-other-bundle');
    const used = await rebornLedgerFixture([signer]);
    const other = await rebornLedgerFixture([signer], (base) => ({
      ...base,
      derivedAt: 1_700_000_000_000,
    }));
    expect(other.proof.commitment).not.toBe(used.proof.commitment);
    await expect(
      failureOf({
        path: bundleFile(other.bundleText),
        commitment: used.proof.commitment,
        trustRoot: used.trustRoot,
      }),
    ).resolves.toMatchObject({ code: 'ledger-initial-checkpoint-commitment-mismatch' });
  });

  it.each([
    ['多一位簽署者', (signer: PeerId, extra: PeerId) => [signer, extra]],
    ['換成另一位簽署者', (_signer: PeerId, extra: PeerId) => [extra]],
  ])(
    '信任根的治理簽署者與目標簽署者不同（%s）：ledger-initial-checkpoint-signers-mismatch',
    async (_title, signersOf) => {
      const fx = await fixtureFor('icb-signers');
      const extra = await peerIdForLabel('icb-signers-extra');
      const path = bundleFile(fx.bundleText);
      const failure = await failureOf({
        path,
        commitment: fx.proof.commitment,
        trustRoot: { ...fx.trustRoot, governanceSigners: signersOf(fx.signer, extra) },
      });
      expect(failure).toBeInstanceOf(LedgerInitialCheckpointBundleError);
      expectNoPath((failure as Error).message, path);
      expect(failure).toMatchObject({ code: 'ledger-initial-checkpoint-signers-mismatch' });
      const message = (failure as Error).message;
      expect(message).toContain('ledger-initial-checkpoint-signers-mismatch：');
      expect(message).toContain('GOVERNANCE_SIGNERS');
      expect(describeLedgerStartFailure(failure)).toEqual({
        exitCode: 3,
        message: `設定錯誤——${message}`,
      });
    },
  );

  it('來源帳本位址就是由信任根算出的位址：ledger-initial-checkpoint-source-same-ledger', async () => {
    const signer = await peerIdForLabel('icb-same');
    const trustRoot = testTrustRoot([signer], { chainGeneration: 2 });
    const same = await makeInitialCheckpointProofBundleFixture({
      targetSigners: [signer],
      sourceLedgerAddress: addressOf(trustRoot),
    });
    const path = bundleFile(serializeInitialCheckpointProofBundle(same.bundle));
    const failure = await failureOf({ path, commitment: same.proof.commitment, trustRoot });
    expect(failure).toBeInstanceOf(LedgerInitialCheckpointBundleError);
    expectNoPath((failure as Error).message, path);
    expect(failure).toMatchObject({ code: 'ledger-initial-checkpoint-source-same-ledger' });
    const message = (failure as Error).message;
    expect(message).toContain('ledger-initial-checkpoint-source-same-ledger：');
    expect(message).toContain('LEDGER_DB_ADDRESS');
    expect(describeLedgerStartFailure(failure)).toEqual({
      exitCode: 3,
      message: `設定錯誤——${message}`,
    });
  });

  it('信任根不合格式而算不出位址：不是 bundle 的錯誤，原樣以 TypeError 交給呼叫端', async () => {
    const fx = await fixtureFor('icb-bad-root');
    const failure = await failureOf({
      path: bundleFile(fx.bundleText),
      commitment: fx.proof.commitment,
      trustRoot: { ...fx.trustRoot, networkLabel: 'Not A Label' },
    });
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).not.toBeInstanceOf(LedgerInitialCheckpointBundleError);
  });

  describe('判定的先後', () => {
    it('bundle 驗不過、commitment、簽署者與來源位址也都不符：回報 bundle-invalid', async () => {
      const fx = await fixtureFor('icb-order-invalid');
      const extra = await peerIdForLabel('icb-order-invalid-extra');
      await expect(
        failureOf({
          path: bundleFile('{}'),
          commitment: 'd'.repeat(64),
          trustRoot: { ...fx.trustRoot, governanceSigners: [extra] },
        }),
      ).resolves.toMatchObject({ code: 'ledger-initial-checkpoint-bundle-invalid' });
    });

    it('commitment 與簽署者都不符：回報 commitment-mismatch', async () => {
      const fx = await fixtureFor('icb-order-commitment');
      const extra = await peerIdForLabel('icb-order-commitment-extra');
      await expect(
        failureOf({
          path: bundleFile(fx.bundleText),
          commitment: 'd'.repeat(64),
          trustRoot: { ...fx.trustRoot, governanceSigners: [extra] },
        }),
      ).resolves.toMatchObject({ code: 'ledger-initial-checkpoint-commitment-mismatch' });
    });

    it('簽署者與來源位址都不符：回報 signers-mismatch', async () => {
      const signer = await peerIdForLabel('icb-order-signers');
      const extra = await peerIdForLabel('icb-order-signers-extra');
      // 來源位址等於「另一組簽署者的信任根」算出的位址；啟動用的正是那一組信任根。
      const trustRoot = testTrustRoot([extra], { chainGeneration: 2 });
      const both = await makeInitialCheckpointProofBundleFixture({
        targetSigners: [signer],
        sourceLedgerAddress: addressOf(trustRoot),
      });
      await expect(
        failureOf({
          path: bundleFile(serializeInitialCheckpointProofBundle(both.bundle)),
          commitment: both.proof.commitment,
          trustRoot,
        }),
      ).resolves.toMatchObject({ code: 'ledger-initial-checkpoint-signers-mismatch' });
    });
  });
});

describe('readInitialCheckpointBundleText', () => {
  it('讀不到的檔案以 InitialCheckpointBundleFileError 回報，帶原因與系統代碼', async () => {
    const dir = createTestScratchDir('o4wd-bundle');
    scratchDirs.push(dir);
    const failure = await readInitialCheckpointBundleText(join(dir, 'absent.json')).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(InitialCheckpointBundleFileError);
    expect(failure).toMatchObject({ reason: 'file-unreadable', systemCode: 'ENOENT' });
    expect((failure as Error).message).toBe(
      'initial checkpoint proof bundle file is unreadable (ENOENT)',
    );
  });

  it('位元組數超過上限的檔案不讀入，以一行固定訊息回報', async () => {
    const path = bundleFile('0123456789');
    const failure = await readInitialCheckpointBundleText(path, { maxFileBytes: 9 }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(InitialCheckpointBundleFileError);
    expect(failure).toMatchObject({ reason: 'file-too-large', systemCode: undefined });
    expect((failure as Error).message).toBe(
      'initial checkpoint proof bundle file exceeds the maximum string length of this runtime',
    );
    await expect(readInitialCheckpointBundleText(path, { maxFileBytes: 10 })).resolves.toBe(
      '0123456789',
    );
  });
});
