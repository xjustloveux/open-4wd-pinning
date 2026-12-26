/**
 * 列不出資料目錄 `checkpoints` 的內容時的行為：啟動帳本節點以「判定做不完」結束，重新同步指令說明
 * 列不出來並照常執行。列目錄以替身取代，對 `checkpoints` 以指定的錯誤碼失敗，其餘呼叫照常。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chainIdFromLedgerAddress } from '../core';
import { otherLedgerCheckpointDirectories, startLedgerNode } from '../node';
import {
  addressOf,
  createTestDataDir,
  directoryDigest,
  peerIdForLabel,
  removeTestDataDirs,
  testNodeConfig,
  testTrustRoot,
  TEST_NETWORK_LABEL,
} from '../node/ledger-node.test-support';
import { RESYNC_EXIT, runLedgerResync } from './ledger-resync';

const listing = vi.hoisted(() => ({ code: null as string | null }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = (path: string, ...rest: unknown[]): Promise<unknown> =>
    listing.code !== null && path.endsWith('checkpoints')
      ? Promise.reject(Object.assign(new Error(`${listing.code}: scandir`), { code: listing.code }))
      : (actual.readdir as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  return { ...actual, readdir };
});

afterEach(() => {
  listing.code = null;
  removeTestDataDirs();
});

/** 資料目錄只有設定的帳本的檢查點庫目錄。 */
async function prepared(label: string) {
  const signer = await peerIdForLabel(label);
  const trustRoot = testTrustRoot([signer]);
  const address = addressOf(trustRoot);
  const chainId = chainIdFromLedgerAddress(address);
  const dataDir = createTestDataDir(label);
  mkdirSync(join(dataDir, 'checkpoints', chainId), { recursive: true });
  return { signer, trustRoot, address, chainId, dataDir };
}

describe('列不出 checkpoints 的內容', () => {
  it('otherLedgerCheckpointDirectories：目錄不存在時回空陣列，其他原因的失敗拋出', async () => {
    const { dataDir, chainId } = await prepared('cl-direct');
    listing.code = 'ENOENT';
    await expect(otherLedgerCheckpointDirectories(dataDir, chainId)).resolves.toEqual([]);
    listing.code = 'EACCES';
    await expect(otherLedgerCheckpointDirectories(dataDir, chainId)).rejects.toMatchObject({
      code: 'EACCES',
    });
  });

  it('啟動帳本節點：建立任何儲存之前以判定做不完結束，指出讀不完的是 checkpoints，資料目錄逐檔不變', async () => {
    const { trustRoot, address, dataDir } = await prepared('cl-start');
    const { config } = await testNodeConfig('cl-start', {
      trustRoot,
      ledgerDbAddress: address,
      dataDir,
      checkpointBootstrap: { timeoutMs: 600, maxMs: 2_000, retryMs: 100 },
    });
    const before = directoryDigest(dataDir);
    listing.code = 'EACCES';
    await expect(startLedgerNode(config)).rejects.toMatchObject({
      code: 'ledger-data-undetermined',
      unreadable: 'checkpoints',
      cause: { code: 'EACCES' },
    });
    expect(directoryDigest(dataDir)).toEqual(before);
  });

  it('重新同步指令：說明列不出其他帳本的檢查點庫與原因，確認後照常清空並以成功結束', async () => {
    const { signer, address, chainId, dataDir } = await prepared('cl-resync');
    const run = async (argv: readonly string[]) => {
      const lines: string[] = [];
      const code = await runLedgerResync({
        env: {
          CONFIG_PATH: join(dataDir, 'no-config.yaml'),
          DATA_DIR: dataDir,
          LEDGER_DB_ADDRESS: address,
          GENESIS_TIMESTAMP: '1785168000000',
          GOVERNANCE_SIGNERS: signer,
          LEDGER_NETWORK_LABEL: TEST_NETWORK_LABEL,
          LEDGER_CHAIN_GENERATION: '1',
        },
        argv,
        stdout: (line) => lines.push(line),
        stderr: (line) => lines.push(line),
      });
      return { code, lines };
    };
    const notice = `列不出 ${join(dataDir, 'checkpoints')} 的內容（EACCES: scandir）；資料目錄若另有其他帳本的檢查點庫，本指令不清除，也沒有列出它們。`;
    listing.code = 'EACCES';
    const preview = await run([]);
    expect(preview.code).toBe(RESYNC_EXIT.unconfirmed);
    expect(preview.lines).toContain(notice);
    const confirmed = await run(['--confirm', `resync ${chainId}`]);
    expect(confirmed.code).toBe(RESYNC_EXIT.success);
    expect(confirmed.lines).toContain(notice);
  });
});
