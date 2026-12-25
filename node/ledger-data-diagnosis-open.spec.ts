/**
 * 條目儲存開不起來時開帳本前判定的行為：開啟時的錯誤原樣拋出，不當成沒有條目；服務在建立任何儲存
 * 之前以「判定做不完」結束。條目儲存以替身取代，其餘模組照常使用。
 */
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findEntryOfOtherLedger,
  findOtherLedgerBeforeOpen,
  LedgerDataUndeterminedError,
} from './ledger-data-diagnosis';
import {
  addressOf,
  createTestDataDir,
  directoryDigest,
  peerIdForLabel,
  removeTestDataDirs,
  testNodeConfig,
  testTrustRoot,
} from './ledger-node.test-support';
import { startLedgerNode } from './ledger-node';

const { openFailure } = vi.hoisted(() => ({
  openFailure: new Error('entry store cannot be opened'),
}));

vi.mock('./stores', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./stores')>();
  return {
    ...actual,
    createEntryBlockstore: () => ({
      open: async () => {
        throw openFailure;
      },
      close: async () => undefined,
      getAll: () => {
        throw new Error('getAll is not expected after a failed open');
      },
    }),
  };
});

afterEach(() => removeTestDataDirs());

async function prepared(label: string) {
  const trustRoot = testTrustRoot([await peerIdForLabel(label)]);
  const dataDir = createTestDataDir(label);
  mkdirSync(join(dataDir, 'entry-blocks'));
  return { trustRoot, dataDir, address: addressOf(trustRoot) };
}

describe('條目儲存開不起來', () => {
  it('findEntryOfOtherLedger 原樣拋出開啟時的錯誤，不回 null', async () => {
    const { dataDir, address } = await prepared('eo-find');
    await expect(findEntryOfOtherLedger(dataDir, address)).rejects.toBe(openFailure);
    await expect(findOtherLedgerBeforeOpen(dataDir, address)).rejects.toMatchObject({
      code: 'ledger-data-undetermined',
      unreadable: 'entry-blocks',
      cause: openFailure,
    });
  });

  it('啟動帳本節點：以判定做不完結束並附上開啟時的錯誤，資料目錄逐檔不變', async () => {
    const { trustRoot, dataDir, address } = await prepared('eo-start');
    const { config } = await testNodeConfig('eo-start', {
      trustRoot,
      ledgerDbAddress: address,
      dataDir,
    });
    const before = directoryDigest(dataDir);
    const failure = await startLedgerNode(config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(LedgerDataUndeterminedError);
    expect((failure as Error).cause).toBe(openFailure);
    expect(directoryDigest(dataDir)).toEqual(before);
    expect(readdirSync(dataDir)).toEqual(['entry-blocks']);
  });
});
