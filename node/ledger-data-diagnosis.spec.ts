/**
 * 資料目錄判定的單元測試——以真實的檔案系統條目儲存與 LevelDB 驗證各判定的結果，以及判定本身
 * 不建立、不改動資料目錄。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as dagCbor from '@ipld/dag-cbor';
import { ClassicLevel } from 'classic-level';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { afterEach, describe, expect, it } from 'vitest';
import { chainIdFromLedgerAddress } from '../core';
import {
  findEntryOfOtherLedger,
  findOtherLedgerBeforeOpen,
  isLevelDirectoryLocked,
  isLevelLockedError,
  LedgerDataUndeterminedError,
  otherLedgerCheckpointDirectories,
} from './ledger-data-diagnosis';
import { startLedgerNode } from './ledger-node';
import {
  addressOf,
  createTestDataDir,
  directoryDigest,
  peerIdForLabel,
  removeTestDataDirs,
  testNodeConfig,
  testTrustRoot,
} from './ledger-node.test-support';
import { createEntryBlockstore } from './stores';

afterEach(() => removeTestDataDirs());

async function addressFor(label: string): Promise<string> {
  return addressOf(testTrustRoot([await peerIdForLabel(label)]));
}

/** 把若干物件以 dag-cbor 寫進資料目錄的條目儲存。 */
async function putEntries(dataDir: string, values: readonly unknown[]): Promise<void> {
  const entries = createEntryBlockstore(dataDir);
  await entries.open();
  for (const value of values) {
    const bytes = value instanceof Uint8Array ? value : dagCbor.encode(value);
    await entries.put(CID.createV1(dagCbor.code, await sha256.digest(bytes)), bytes);
  }
  await entries.close();
}

function checkpointDirectory(dataDir: string, name: string): string {
  const path = join(dataDir, 'checkpoints', name);
  mkdirSync(path, { recursive: true });
  return path;
}

describe('isLevelLockedError', () => {
  it('只有原因是鎖被占用的開啟失敗才算', () => {
    expect(isLevelLockedError({ cause: { code: 'LEVEL_LOCKED' } })).toBe(true);
    expect(isLevelLockedError({ cause: { code: 'LEVEL_CORRUPTION' } })).toBe(false);
    expect(isLevelLockedError({ code: 'LEVEL_LOCKED' })).toBe(false);
    expect(isLevelLockedError(new Error('other'))).toBe(false);
    expect(isLevelLockedError(null)).toBe(false);
    expect(isLevelLockedError('LEVEL_LOCKED')).toBe(false);
  });
});

describe('isLevelDirectoryLocked', () => {
  it('目錄不存在時回 false，不建立目錄', async () => {
    const path = join(createTestDataDir('dl-missing'), 'datastore');
    expect(await isLevelDirectoryLocked(path)).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it('另一個連線持有鎖時回 true；鎖釋放後回 false，檢查完不留著鎖', async () => {
    const path = join(createTestDataDir('dl-held'), 'datastore');
    const holder = new ClassicLevel(path);
    await holder.open();
    expect(await isLevelDirectoryLocked(path)).toBe(true);
    await holder.close();
    expect(await isLevelDirectoryLocked(path)).toBe(false);
    // 檢查自己開過的連線已關閉：其他連線開得起來。
    const next = new ClassicLevel(path);
    await expect(next.open()).resolves.toBeUndefined();
    await next.close();
  });

  it('路徑是檔案時回 false，不拋錯', async () => {
    const dataDir = createTestDataDir('lk-file');
    const path = join(dataDir, 'datastore');
    writeFileSync(path, 'x');
    expect(await isLevelDirectoryLocked(path)).toBe(false);
  });

  it('目錄存在但不是可開啟的 LevelDB 時回 false', async () => {
    const path = join(createTestDataDir('dl-broken'), 'datastore');
    mkdirSync(path);
    writeFileSync(join(path, 'CURRENT'), 'not a manifest pointer');
    expect(await isLevelDirectoryLocked(path)).toBe(false);
  });
});

describe('otherLedgerCheckpointDirectories', () => {
  it('列出設定的帳本以外的檢查點庫目錄，依名稱排序；暫存目錄與檔案不算', async () => {
    const dataDir = createTestDataDir('od-list');
    const own = chainIdFromLedgerAddress(await addressFor('od-own'));
    const second = chainIdFromLedgerAddress(await addressFor('od-second'));
    const third = chainIdFromLedgerAddress(await addressFor('od-third'));
    for (const name of [own, third, second, 'unbound']) checkpointDirectory(dataDir, name);
    writeFileSync(join(dataDir, 'checkpoints', 'stray-file'), 'x');
    expect(await otherLedgerCheckpointDirectories(dataDir, own)).toEqual([second, third].sort());
  });

  it('資料目錄沒有檢查點庫時回空陣列，不建立目錄', async () => {
    const dataDir = createTestDataDir('od-empty');
    const own = chainIdFromLedgerAddress(await addressFor('od-own'));
    expect(await otherLedgerCheckpointDirectories(dataDir, own)).toEqual([]);
    expect(readdirSync(dataDir)).toEqual([]);
  });
});

describe('findEntryOfOtherLedger', () => {
  it('條目儲存不存在時回 null，不建立條目儲存', async () => {
    const dataDir = createTestDataDir('fe-missing');
    expect(await findEntryOfOtherLedger(dataDir, await addressFor('fe-own'))).toBeNull();
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('只有設定的帳本的條目、讀不出來的區塊與位址欄位不是合法位址字串的條目時回 null', async () => {
    const dataDir = createTestDataDir('fe-own-only');
    const own = await addressFor('fe-own');
    const other = await addressFor('fe-other');
    await putEntries(dataDir, [
      { id: own, payload: 1 },
      { id: '/orbitdb/not-a-canonical-cid', payload: 2 },
      // 位址欄位不是字串：內容轉成字串後即使像一個合法位址也不算。
      { id: [other], payload: 3 },
      { id: 7, payload: 4 },
      { payload: 5 },
      'not an entry',
      new Uint8Array([0xff, 0x00, 0xff]),
    ]);
    expect(await findEntryOfOtherLedger(dataDir, own)).toBeNull();
  });

  it('回報另一條帳本的條目記載的位址；它排在數千筆設定的帳本的條目之後也找得到', async () => {
    const dataDir = createTestDataDir('fe-many');
    const own = await addressFor('fe-own');
    const other = await addressFor('fe-other');
    const total = 5_000;
    await putEntries(
      dataDir,
      Array.from({ length: total }, (_, index) => ({ id: own, payload: index })),
    );
    expect(await findEntryOfOtherLedger(dataDir, own)).toBeNull();

    // 列舉順序由檔案系統決定：逐一嘗試不同內容的條目，直到有一筆排在列舉順序的最後十分之一。
    const entries = createEntryBlockstore(dataDir);
    await entries.open();
    let position = -1;
    for (let attempt = 0; attempt < 200 && position < total * 0.9; attempt += 1) {
      const bytes = dagCbor.encode({ id: other, payload: `other-${attempt}` });
      const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
      await entries.put(cid, bytes);
      let index = 0;
      for await (const entry of entries.getAll()) {
        // 條目儲存以 multihash 為鍵，列舉時的 CID 不保留寫入時的 codec。
        if (Buffer.compare(entry.cid.multihash.bytes, cid.multihash.bytes) === 0) position = index;
        index += 1;
      }
      if (position < total * 0.9) await entries.delete(cid);
    }
    await entries.close();
    expect(position).toBeGreaterThanOrEqual(total * 0.9);
    expect(await findEntryOfOtherLedger(dataDir, own)).toBe(other);
  }, 180_000);
});

describe('findOtherLedgerBeforeOpen', () => {
  it('條目儲存的路徑是檔案：拋錯而不當成沒有條目，資料目錄逐檔不變', async () => {
    const dataDir = createTestDataDir('fb-entry-file');
    writeFileSync(join(dataDir, 'entry-blocks'), 'x');
    const before = directoryDigest(dataDir);
    await expect(
      findOtherLedgerBeforeOpen(dataDir, await addressFor('fb-own')),
    ).rejects.toMatchObject({
      code: 'ledger-data-undetermined',
      dataDir,
      unreadable: 'entry-blocks',
      message: expect.stringContaining('存在但不是目錄'),
    });
    await expect(findEntryOfOtherLedger(dataDir, await addressFor('fb-own'))).rejects.toThrow(
      '存在但不是目錄',
    );
    expect(directoryDigest(dataDir)).toEqual(before);
  });

  it('設定的帳本的檢查點庫路徑是檔案：拋錯而不當成沒有檢查點庫，資料目錄逐檔不變', async () => {
    const dataDir = createTestDataDir('fb-store-file');
    const own = await addressFor('fb-own');
    mkdirSync(join(dataDir, 'checkpoints'), { recursive: true });
    writeFileSync(join(dataDir, 'checkpoints', chainIdFromLedgerAddress(own)), 'x');
    const before = directoryDigest(dataDir);
    await expect(findOtherLedgerBeforeOpen(dataDir, own)).rejects.toMatchObject({
      code: 'ledger-data-undetermined',
      unreadable: 'checkpoints',
      message: expect.stringContaining('存在但不是目錄'),
    });
    expect(directoryDigest(dataDir)).toEqual(before);
  });

  it('檢查點庫的上層 checkpoints 本身是檔案：拋錯而不當成全新的資料目錄，資料目錄逐檔不變', async () => {
    const dataDir = createTestDataDir('fb-root-file');
    writeFileSync(join(dataDir, 'checkpoints'), 'x');
    const before = directoryDigest(dataDir);
    await expect(
      findOtherLedgerBeforeOpen(dataDir, await addressFor('fb-own')),
    ).rejects.toMatchObject({
      code: 'ledger-data-undetermined',
      unreadable: 'checkpoints',
      message: expect.stringContaining('存在但不是目錄'),
    });
    expect(directoryDigest(dataDir)).toEqual(before);
  });

  it('checkpoints 本身是檔案時啟動帳本節點：在建立任何儲存之前以判定做不完結束，資料目錄逐檔不變', async () => {
    const trustRoot = testTrustRoot([await peerIdForLabel('fb-root-start')]);
    const dataDir = createTestDataDir('fb-root-start');
    writeFileSync(join(dataDir, 'checkpoints'), 'x');
    const { config } = await testNodeConfig('fb-root-start', {
      trustRoot,
      ledgerDbAddress: addressOf(trustRoot),
      dataDir,
    });
    const before = directoryDigest(dataDir);
    const failure = await startLedgerNode(config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(LedgerDataUndeterminedError);
    expect(failure).toMatchObject({ dataDir, unreadable: 'checkpoints' });
    expect(directoryDigest(dataDir)).toEqual(before);
    expect(readdirSync(dataDir)).toEqual(['checkpoints']);
  });

  it('全新的資料目錄：回 null，不建立任何目錄或檔案', async () => {
    const dataDir = createTestDataDir('fb-fresh');
    expect(await findOtherLedgerBeforeOpen(dataDir, await addressFor('fb-own'))).toBeNull();
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('設定的帳本還沒有檢查點庫、條目屬於另一條帳本：回報該帳本的位址，資料目錄逐檔不變', async () => {
    const dataDir = createTestDataDir('fb-foreign');
    const own = await addressFor('fb-own');
    const other = await addressFor('fb-other');
    checkpointDirectory(dataDir, chainIdFromLedgerAddress(other));
    await putEntries(dataDir, [{ id: other, payload: 1 }]);
    const before = directoryDigest(dataDir);
    expect(await findOtherLedgerBeforeOpen(dataDir, own)).toBe(other);
    expect(directoryDigest(dataDir)).toEqual(before);
  });

  it('沒有任何檢查點庫而條目屬於另一條帳本：同樣回報', async () => {
    const dataDir = createTestDataDir('fb-no-store');
    const other = await addressFor('fb-other');
    await putEntries(dataDir, [{ id: other, payload: 1 }]);
    expect(await findOtherLedgerBeforeOpen(dataDir, await addressFor('fb-own'))).toBe(other);
  });

  it('設定的帳本與另一條帳本的檢查點庫並存：檢視條目，依條目的歸屬回報', async () => {
    const dataDir = createTestDataDir('fb-both');
    const own = await addressFor('fb-own');
    const other = await addressFor('fb-other');
    checkpointDirectory(dataDir, chainIdFromLedgerAddress(own));
    checkpointDirectory(dataDir, chainIdFromLedgerAddress(other));
    await putEntries(dataDir, [{ id: own, payload: 1 }]);
    expect(await findOtherLedgerBeforeOpen(dataDir, own)).toBeNull();
    await putEntries(dataDir, [{ id: other, payload: 2 }]);
    expect(await findOtherLedgerBeforeOpen(dataDir, own)).toBe(other);
  });

  it('檢查點庫只有設定的這條帳本時不檢視條目：回 null', async () => {
    const dataDir = createTestDataDir('fb-own-only');
    const own = await addressFor('fb-own');
    checkpointDirectory(dataDir, chainIdFromLedgerAddress(own));
    checkpointDirectory(dataDir, 'unbound');
    await putEntries(dataDir, [{ id: await addressFor('fb-other'), payload: 1 }]);
    expect(await findOtherLedgerBeforeOpen(dataDir, own)).toBeNull();
  });
});
