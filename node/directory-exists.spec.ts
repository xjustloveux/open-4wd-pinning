/**
 * 子目錄存在判定的單元測試，以及清空本機帳本資料時遇到「路徑存在但不是目錄」的處理。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { chainIdFromLedgerAddress } from '../core';
import { directoryExists } from './directory-exists';
import { readLocalLedgerSnapshot, resetNodeLedgerData } from './ledger-local-reset';
import {
  addressOf,
  createTestDataDir,
  peerIdForLabel,
  removeTestDataDirs,
  testTrustRoot,
} from './ledger-node.test-support';

afterEach(() => removeTestDataDirs());

describe('directoryExists', () => {
  it('路徑不存在時回 false', async () => {
    const dataDir = createTestDataDir('de-missing');
    expect(await directoryExists(join(dataDir, 'absent'))).toBe(false);
  });

  it('路徑是目錄時回 true', async () => {
    const dataDir = createTestDataDir('de-dir');
    mkdirSync(join(dataDir, 'present'));
    expect(await directoryExists(join(dataDir, 'present'))).toBe(true);
  });

  it('路徑是檔案時拋錯', async () => {
    const dataDir = createTestDataDir('de-file');
    writeFileSync(join(dataDir, 'file'), 'x');
    await expect(directoryExists(join(dataDir, 'file'))).rejects.toThrow('存在但不是目錄');
  });

  it('讀取路徑狀態以「不存在」以外的原因失敗時原樣拋出', async () => {
    const dataDir = createTestDataDir('de-invalid');
    await expect(directoryExists(join(dataDir, 'in\0valid'))).rejects.toMatchObject({
      code: 'ERR_INVALID_ARG_VALUE',
    });
  });
});

describe('清空本機帳本資料遇到路徑存在但不是目錄', () => {
  async function chainIdFor(label: string) {
    return chainIdFromLedgerAddress(addressOf(testTrustRoot([await peerIdForLabel(label)])));
  }

  it('entry-integrity 的路徑是檔案：清空在該階段失敗，檔案原樣保留', async () => {
    const dataDir = createTestDataDir('rs-integrity-file');
    const chainId = await chainIdFor('rs-integrity-file');
    mkdirSync(join(dataDir, 'orbitdb'));
    const integrity = join(dataDir, 'orbitdb', 'entry-integrity');
    writeFileSync(integrity, 'x');

    await expect(resetNodeLedgerData(dataDir, chainId)).rejects.toMatchObject({
      name: 'LedgerLocalResetError',
      stage: 'entry-metadata',
    });
    expect(readFileSync(integrity, 'utf8')).toBe('x');
  });

  it('條目儲存的路徑是檔案：清空在該階段失敗，檔案原樣保留', async () => {
    const dataDir = createTestDataDir('rs-entries-file');
    const chainId = await chainIdFor('rs-entries-file');
    const entries = join(dataDir, 'entry-blocks');
    writeFileSync(entries, 'x');

    await expect(resetNodeLedgerData(dataDir, chainId)).rejects.toMatchObject({
      name: 'LedgerLocalResetError',
      stage: 'entries',
    });
    expect(readFileSync(entries, 'utf8')).toBe('x');
  });

  it('檢查點庫的路徑是檔案：讀取現況時拋錯，而不回報沒有檢查點庫', async () => {
    const dataDir = createTestDataDir('rs-store-file');
    const chainId = await chainIdFor('rs-store-file');
    mkdirSync(join(dataDir, 'checkpoints'));
    writeFileSync(join(dataDir, 'checkpoints', chainId), 'x');

    await expect(readLocalLedgerSnapshot(dataDir, chainId)).rejects.toThrow('存在但不是目錄');
  });
});
