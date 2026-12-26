/**
 * in-process 多節點對測——證明 vendored 連線流程在 Node 端建構點之上真的能起、能連、能複寫：
 * 節點以 @libp2p/memory 傳輸互連。涵蓋複寫、信任根與位址的核對、世代與來源檢查點證明不對應時
 * 不啟動、以簽章鏈啟動（含由本節點擔任檢查點同步協定的回應端）、沒有來源時不開庫、檢查點採納
 * 通知、資料目錄被占用或留有另一條帳本的資料時的啟動失敗、關閉與重新啟動到較新一代的生命週期，
 * 以及鏈重生後的帳本（世代 2）以來源檢查點證明為起算點經簽章鏈啟動。
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as dagCbor from '@ipld/dag-cbor';
import { NextToLast } from 'blockstore-fs/sharding';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chainIdFromLedgerAddress,
  cidOfBytes,
  createBlockAccess,
  encodeDerivedState,
  LEDGER_RESYNC_REQUIRED_CODES,
  LEDGER_TRUST_ROOT_MISMATCH,
  LedgerCheckpointBootstrapError,
  LedgerInitialCheckpointError,
  type DerivedState,
  type InitialCheckpointProof,
  type PeerId,
} from '../core';
import {
  findOtherLedgerBeforeOpen,
  LedgerDataDirInUseError,
  LedgerDataOtherChainError,
  LedgerDataUndeterminedError,
} from './ledger-data-diagnosis';
import { resetNodeLedgerData } from './ledger-local-reset';
import {
  diagnoseOpenFailure,
  isClassifiedOpenFailure,
  startLedgerNode,
  type CheckpointAdoption,
  type LedgerNode,
} from './ledger-node';
import { assertChainGenerationMatchesProof, LedgerTrustRootConfigError } from './ledger-trust-root';
import { describeLedgerStartFailure } from './ledger-sync-supervisor';
import { createEntryBlockstore } from './stores';
import {
  addressOf,
  appendTestEvent,
  createTestClock,
  createTestDataDir,
  directoryDigest,
  finalizeTestCheckpoint,
  headsOf,
  peerIdForLabel,
  rebornLedgerFixture,
  removeTestDataDirs,
  testNodeConfig,
  testTrustRoot,
  type RebornLedgerFixture,
} from './ledger-node.test-support';
import { makeInitialCheckpointProofBundleFixture } from '../scripts/initial-checkpoint-proof-bundle.test-support';

const nodes: LedgerNode[] = [];
afterEach(async () => {
  while (nodes.length > 0) await nodes.pop()!.close();
  removeTestDataDirs();
});

/** 沒有任何來源在線的案例用的時限：不必等測試預設的時限。 */
const OFFLINE_BOOTSTRAP = { timeoutMs: 600, maxMs: 2_000, retryMs: 100 } as const;

/** 世代與來源檢查點證明不對應時，給操作者的說明附在錯誤訊息之後的部分。 */
const GENERATION_SETTINGS_HINT =
  '。檢查 LEDGER_CHAIN_GENERATION 與 LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH；這次啟動沒有建立任何儲存，資料目錄維持原狀';

async function start(...args: Parameters<typeof testNodeConfig>): Promise<LedgerNode> {
  const node = await startLedgerNode((await testNodeConfig(...args)).config);
  nodes.push(node);
  return node;
}

/** 目錄樹內的檔案數。 */
function fileCount(directory: string): number {
  return readdirSync(directory, { withFileTypes: true, recursive: true }).filter((entry) =>
    entry.isFile(),
  ).length;
}

function collectAdoptions(node: LedgerNode): CheckpointAdoption[] {
  const seen: CheckpointAdoption[] = [];
  node.onCheckpointAdopted((adoption) => seen.push(adoption));
  return seen;
}

describe('startLedgerNode：複寫', () => {
  it('以名稱建立帳本的節點得到由信任根算出的位址；另一個節點以該位址開啟並複寫一筆事件', async () => {
    const signer = await peerIdForLabel('rep-a');
    const trustRoot = testTrustRoot([signer]);
    const a = await start('rep-a', { trustRoot });
    expect(a.ledger.ledgerAddress).toBe(addressOf(trustRoot));
    expect(a.checkpointBootstrap()).toBeNull();

    const b = await start('rep-b', {
      trustRoot,
      ledgerDbAddress: a.ledger.ledgerAddress,
      dial: [a],
    });
    // 來源回報尚無檢查點：以創世為起點開庫。
    expect(b.checkpointBootstrap()).toMatchObject({ kind: 'genesis' });

    await appendTestEvent(a, signer);
    const expected = await headsOf(a);
    expect(expected).toHaveLength(1);
    await expect.poll(() => headsOf(b), { timeout: 20_000 }).toEqual(expected);
  }, 40_000);

  it('transferBlocks 經 Bitswap 取塊但不回填可對外供應的 ledger blockstore', async () => {
    const signer = await peerIdForLabel('tb-a');
    const trustRoot = testTrustRoot([signer]);
    const a = await start('tb-a', { trustRoot });
    const b = await start('tb-b', {
      trustRoot,
      ledgerDbAddress: a.ledger.ledgerAddress,
      dial: [a],
    });

    const bytes = new TextEncoder().encode('root-scoped content stays out of the ledger cache');
    const cid = await createBlockAccess(a.ipfs).putRaw(bytes);
    await expect(b.transferBlocks.get(cid, 5_000)).resolves.toEqual(bytes);

    await a.close();
    nodes.splice(nodes.indexOf(a), 1);
    await expect(createBlockAccess(b.ipfs).get(cid, 100)).resolves.toBeNull();
  }, 40_000);
});

describe('startLedgerNode：信任根與帳本位址', () => {
  it('位址不是由信任根算出的位址時啟動失敗，訊息指出兩個位址；給操作者的說明列出相關設定，資料目錄不建立任何儲存', async () => {
    const signer = await peerIdForLabel('tr-a');
    const other = await peerIdForLabel('tr-other');
    const address = addressOf(testTrustRoot([signer]));
    const dataDir = createTestDataDir('tr-mismatch');

    for (const trustRoot of [
      testTrustRoot([other]),
      testTrustRoot([signer], { networkLabel: 'open4wd-other' }),
      testTrustRoot([signer], { chainGeneration: 2 }),
    ]) {
      const { config } = await testNodeConfig('tr-node', {
        trustRoot,
        ledgerDbAddress: address,
        dataDir,
      });
      const failure = await startLedgerNode(config).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({
        name: 'LedgerTrustRootConfigError',
        code: 'ledger-trust-root-mismatch',
      });
      const { message } = failure as Error;
      expect(message).toContain(address);
      expect(message).toContain(addressOf(trustRoot));
      expect(message).not.toMatch(/[A-Z]+_[A-Z]/u);
      expect(describeLedgerStartFailure(failure)?.message).toMatch(
        /LEDGER_DB_ADDRESS.*GOVERNANCE_SIGNERS.*LEDGER_NETWORK_LABEL.*LEDGER_CHAIN_GENERATION.*LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT/u,
      );
    }
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('形狀不合法的位址同樣在開任何儲存之前被拒', async () => {
    const signer = await peerIdForLabel('tr-b');
    const dataDir = createTestDataDir('tr-malformed');
    const { config } = await testNodeConfig('tr-malformed', {
      trustRoot: testTrustRoot([signer]),
      ledgerDbAddress: '/orbitdb/not-a-canonical-cid',
      dataDir,
    });
    await expect(startLedgerNode(config)).rejects.toMatchObject({
      code: 'ledger-trust-root-mismatch',
    });
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it.each([2, 3, Number.MAX_SAFE_INTEGER])(
    '世代 %i 的信任根沒有來源檢查點證明時（帶由它算出的位址）以設定錯誤拒絕啟動：結束碼 3，不建立任何儲存、不建立連線',
    async (chainGeneration) => {
      const signer = await peerIdForLabel('cg-a');
      const trustRoot = testTrustRoot([signer], { chainGeneration });
      const dataDir = createTestDataDir('cg-address');
      const { config } = await testNodeConfig('cg-a', {
        trustRoot,
        ledgerDbAddress: addressOf(trustRoot),
        dataDir,
      });
      const beforeLedgerOpen = vi.fn(async () => undefined);
      const failure = await startLedgerNode({ ...config, beforeLedgerOpen }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(LedgerTrustRootConfigError);
      expect(failure).toMatchObject({
        name: 'LedgerTrustRootConfigError',
        code: 'ledger-chain-generation-proof-mismatch',
        message: `ledger-chain-generation-proof-mismatch：信任根的世代為 ${chainGeneration}，世代大於 1 的帳本以來源檢查點證明為起算點，節點沒有拿到證明`,
      });
      expect(isClassifiedOpenFailure(failure)).toBe(true);
      expect(describeLedgerStartFailure(failure)).toEqual({
        exitCode: 3,
        message: `設定錯誤——${(failure as Error).message}${GENERATION_SETTINGS_HINT}`,
      });
      expect((failure as Error).message).not.toContain('\n');
      // 節點在取得網路之後、開帳本之前才呼叫這個掛點；沒有被呼叫表示沒有走到建立連線的階段。
      expect(beforeLedgerOpen).not.toHaveBeenCalled();
      expect(readdirSync(dataDir)).toEqual([]);
    },
  );

  it('世代 2 的信任根沒有來源檢查點證明時，以名稱建立帳本同樣被拒，資料目錄不建立任何儲存', async () => {
    const signer = await peerIdForLabel('cg-b');
    const dataDir = createTestDataDir('cg-named');
    const { config } = await testNodeConfig('cg-b', {
      trustRoot: testTrustRoot([signer], { chainGeneration: 2 }),
      dataDir,
    });
    await expect(startLedgerNode(config)).rejects.toMatchObject({
      name: 'LedgerTrustRootConfigError',
      code: 'ledger-chain-generation-proof-mismatch',
    });
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('世代 2 的信任根與位址不符時回報位址不符，不回報世代', async () => {
    const signer = await peerIdForLabel('cg-c');
    const other = await peerIdForLabel('cg-other');
    const dataDir = createTestDataDir('cg-mismatch');
    for (const address of [
      addressOf(testTrustRoot([signer])),
      addressOf(testTrustRoot([other], { chainGeneration: 2 })),
      addressOf(testTrustRoot([signer], { chainGeneration: 3 })),
    ]) {
      const { config } = await testNodeConfig('cg-c', {
        trustRoot: testTrustRoot([signer], { chainGeneration: 2 }),
        ledgerDbAddress: address,
        dataDir,
      });
      await expect(startLedgerNode(config)).rejects.toMatchObject({
        name: 'LedgerTrustRootConfigError',
        code: 'ledger-trust-root-mismatch',
      });
    }
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('世代 2 的信任根帶來源檢查點證明時照常啟動，帶由它算出的位址也一樣', async () => {
    const reborn = await rebornLedgerFixture([await peerIdForLabel('cg-proof')]);
    const { config } = await testNodeConfig('cg-proof', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      // 沒有任何來源在線：明示以切點狀態起步。
      checkpointBootstrap: { ...OFFLINE_BOOTSTRAP, allowGenesisWithoutSource: true },
    });
    const node = await startLedgerNode(config);
    nodes.push(node);
    expect(node.ledger.ledgerAddress).toBe(reborn.address);
    expect(existsSync(join(config.dataDir, 'datastore'))).toBe(true);
  }, 40_000);

  it.each([
    ['帶由信任根算出的位址', true],
    ['以名稱建立帳本', false],
  ])(
    '世代 1 的信任根帶了來源檢查點證明時（%s）以設定錯誤拒絕啟動：結束碼 3，不建立任何儲存、不建立連線',
    async (_title, withAddress) => {
      const signer = await peerIdForLabel('cg-one-proof');
      const reborn = await rebornLedgerFixture([signer]);
      const trustRoot = testTrustRoot([signer]);
      const dataDir = createTestDataDir('cg-one-proof');
      const { config } = await testNodeConfig('cg-one-proof', {
        trustRoot,
        ...(withAddress ? { ledgerDbAddress: addressOf(trustRoot) } : {}),
        dataDir,
      });
      const beforeLedgerOpen = vi.fn(async () => undefined);
      const blocks = reborn.blocks();
      const failure = await startLedgerNode({
        ...config,
        initialCheckpointProof: reborn.proof,
        initialCheckpointProofBlocks: blocks,
        beforeLedgerOpen,
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(LedgerTrustRootConfigError);
      expect(failure).toMatchObject({
        code: 'ledger-chain-generation-proof-mismatch',
        message:
          'ledger-chain-generation-proof-mismatch：信任根的世代為 1，世代 1 的帳本由一般創世開始，節點卻拿到了來源檢查點證明',
      });
      expect(isClassifiedOpenFailure(failure)).toBe(true);
      expect(describeLedgerStartFailure(failure)).toEqual({
        exitCode: 3,
        message: `設定錯誤——${(failure as Error).message}${GENERATION_SETTINGS_HINT}`,
      });
      expect(beforeLedgerOpen).not.toHaveBeenCalled();
      expect(readdirSync(dataDir)).toEqual([]);
      // 沒有寫入任何區塊，交來的區塊原樣留著。
      expect(blocks.size).toBe(reborn.blockCids.length);
    },
  );

  it('世代與來源檢查點證明的對應：世代 1 只在不帶證明時通過，世代大於 1 只在帶證明時通過', async () => {
    const signer = await peerIdForLabel('cg-d');
    const generation = (chainGeneration: number) => testTrustRoot([signer], { chainGeneration });
    expect(() => assertChainGenerationMatchesProof(generation(1), false)).not.toThrow();
    for (const chainGeneration of [2, 3, Number.MAX_SAFE_INTEGER])
      expect(() =>
        assertChainGenerationMatchesProof(generation(chainGeneration), true),
      ).not.toThrow();
    for (const [chainGeneration, hasProof] of [
      [1, true],
      [2, false],
      [3, false],
      [Number.MAX_SAFE_INTEGER, false],
    ] as const)
      expect(() =>
        assertChainGenerationMatchesProof(generation(chainGeneration), hasProof),
      ).toThrow(expect.objectContaining({ code: 'ledger-chain-generation-proof-mismatch' }));
  });

  it('世代 1 的信任根沒有來源檢查點證明時照常啟動並建立儲存', async () => {
    const signer = await peerIdForLabel('cg-e');
    const { config } = await testNodeConfig('cg-e', { trustRoot: testTrustRoot([signer]) });
    const node = await startLedgerNode(config);
    nodes.push(node);
    expect(node.ledger.ledgerAddress).toBe(addressOf(testTrustRoot([signer])));
    expect(existsSync(join(config.dataDir, 'datastore'))).toBe(true);
  }, 40_000);

  it('信任根不合格式而算不出位址時以固定代碼失敗', async () => {
    const signer = await peerIdForLabel('tr-c');
    const { config } = await testNodeConfig('tr-uncomputable', {
      trustRoot: testTrustRoot([signer], { networkLabel: 'Not A Label' }),
      ledgerDbAddress: addressOf(testTrustRoot([signer])),
    });
    const failure = await startLedgerNode(config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: 'ledger-address-uncomputable' });
    expect((failure as Error).message).not.toMatch(/[A-Z]+_[A-Z]/u);
    expect(describeLedgerStartFailure(failure)?.message).toMatch(
      /GOVERNANCE_SIGNERS.*LEDGER_NETWORK_LABEL.*LEDGER_CHAIN_GENERATION.*LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT/u,
    );
  });

  it.each([
    ['世代 0', { chainGeneration: 0 }],
    ['世代 -1', { chainGeneration: -1 }],
    ['世代 1.5', { chainGeneration: 1.5 }],
    ['世代 NaN', { chainGeneration: Number.NaN }],
    ['世代 2^53', { chainGeneration: Number.MAX_SAFE_INTEGER + 1 }],
    ['不合格式的網路標籤', { networkLabel: 'Not A Label' }],
  ])(
    '以名稱建立帳本而信任根不合格式（%s）：以固定代碼失敗，資料目錄不建立任何儲存',
    async (_title, overrides) => {
      const signer = await peerIdForLabel('tr-named');
      const dataDir = createTestDataDir('tr-named');
      const { config } = await testNodeConfig('tr-named', {
        trustRoot: testTrustRoot([signer], overrides),
        dataDir,
      });
      await expect(startLedgerNode(config)).rejects.toMatchObject({
        name: 'LedgerTrustRootConfigError',
        code: 'ledger-address-uncomputable',
      });
      expect(readdirSync(dataDir)).toEqual([]);
    },
  );
});

// 驗證規則：〔LEDGER-R-090〕正常服務的起點
describe('startLedgerNode：以簽章鏈啟動', () => {
  it('全新資料的節點沒有任何來源回答時不開庫，以可重試的固定代碼失敗', async () => {
    const signer = await peerIdForLabel('ns-signer');
    const trustRoot = testTrustRoot([signer]);
    const { config } = await testNodeConfig('ns-fresh', {
      trustRoot,
      ledgerDbAddress: addressOf(trustRoot),
      checkpointBootstrap: { timeoutMs: 600, maxMs: 2_000, retryMs: 100 },
    });
    await expect(startLedgerNode(config)).rejects.toMatchObject({
      name: 'LedgerCheckpointBootstrapError',
      code: 'ledger-checkpoint-bootstrap-no-source',
      retryable: true,
    });
    // 沒有開庫：資料目錄裡沒有 Orbit log 的目錄。
    expect(existsSync(`${config.dataDir}/orbitdb`)).toBe(false);
  }, 30_000);

  it('全新資料的節點由定稿端取得簽章鏈並通知採納；它再擔任回應端讓另一個全新節點啟動；之後照常採納下一代', async () => {
    const clock = createTestClock();
    const signer: PeerId = await peerIdForLabel('sc-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('sc-finalizer', { trustRoot, clock });
    const address = finalizer.ledger.ledgerAddress;
    await appendTestEvent(finalizer, signer, 'before first checkpoint');
    const first = await finalizeTestCheckpoint(finalizer);

    // 全新資料、只連到定稿端：以簽章鏈為起點。
    const follower = await start('sc-follower', {
      trustRoot,
      ledgerDbAddress: address,
      dial: [finalizer],
      clock,
    });
    expect(follower.checkpointBootstrap()).toMatchObject({
      kind: 'checkpoint',
      latest: first,
      flags: { stale: false },
    });
    // 以治理 quorum 採納的節點不留「同步中」的起點標記。
    expect(follower.syncStatus()?.trustedBase).toBeNull();
    const followerLatest = await follower.ledger.getLatestCheckpoint();
    expect(followerLatest.ok ? followerLatest.value : null).toBe(first);
    // 監聽器在節點啟動完成後才註冊：啟動期間取得的最新檢查點仍會交給它。
    const followerAdoptions = collectAdoptions(follower);
    await expect.poll(() => followerAdoptions.map(({ cid }) => cid)).toEqual([first]);
    expect(followerAdoptions[0]!.checkpoint.previous_checkpoint_cid).toBeNull();

    // 另一個全新節點只連到 follower：由 follower 回答檢查點同步協定的查詢。
    const second = await start('sc-second', {
      trustRoot,
      ledgerDbAddress: address,
      dial: [follower],
      clock,
    });
    // follower 回答了起點的查詢：它在詢問的來源中、回應帶了檢查點，而且沒有被判為無法連線或
    // 不採用。節點發現可能讓 second 另外連到定稿端，詢問的來源因此可能不只 follower 一個。
    const followerId = follower.libp2p.peerId.toString();
    const bootstrap = second.checkpointBootstrap();
    expect(bootstrap).toMatchObject({ kind: 'checkpoint', latest: first });
    const report = bootstrap?.kind === 'checkpoint' ? bootstrap.report : null;
    expect(report?.asked).toContain(followerId);
    expect(report?.claimed).toContain(followerId);
    expect(report?.unreachable).not.toContain(followerId);
    expect(report?.rejected.map(({ peer }) => peer)).not.toContain(followerId);
    const secondAdoptions = collectAdoptions(second);
    await expect.poll(() => secondAdoptions.map(({ cid }) => cid)).toEqual([first]);

    // 定稿端再定稿一代：follower 經帳本複寫收到定稿公告後採納，並通知一次。
    clock.advanceHours(25);
    await appendTestEvent(finalizer, signer, 'before second checkpoint');
    const next = await finalizeTestCheckpoint(finalizer);
    expect(next).not.toBe(first);
    await expect
      .poll(() => followerAdoptions.map(({ cid }) => cid), { timeout: 30_000 })
      .toEqual([first, next]);
    const latest = await follower.ledger.getLatestCheckpoint();
    expect(latest.ok ? latest.value : null).toBe(next);
  }, 90_000);

  it('已有起點的節點重新啟動時照本機現況開庫，不需要來源', async () => {
    const signer = await peerIdForLabel('rs-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('rs-finalizer', { trustRoot });
    await appendTestEvent(finalizer, signer);
    const first = await finalizeTestCheckpoint(finalizer);

    const setup = await testNodeConfig('rs-follower', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
    });
    const follower = await startLedgerNode(setup.config);
    expect(follower.checkpointBootstrap()).toMatchObject({ kind: 'checkpoint' });
    await follower.close();

    // 重新啟動：不連任何節點。
    const restarted = await startLedgerNode({ ...setup.config, beforeLedgerOpen: undefined });
    nodes.push(restarted);
    expect(restarted.checkpointBootstrap()).toEqual({ kind: 'local' });
    const latest = await restarted.ledger.getLatestCheckpoint();
    expect(latest.ok ? latest.value : null).toBe(first);
  }, 60_000);

  it('要求重新啟動到較新一代而來源沒有更新的一代時，帳本重新開啟，最新檢查點是同一代', async () => {
    const signer = await peerIdForLabel('rb-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('rb-finalizer', { trustRoot });
    await appendTestEvent(finalizer, signer);
    const first = await finalizeTestCheckpoint(finalizer);
    const follower = await start('rb-follower', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
    });

    await expect(follower.rebaseToNewerCheckpoint()).resolves.toMatchObject({ kind: 'current' });
    const latest = await follower.ledger.getLatestCheckpoint();
    expect(latest.ok ? latest.value : null).toBe(first);
    expect(follower.resyncRequired()).toBeNull();
  }, 60_000);
});

describe('startLedgerNode：檢查點採納通知', () => {
  it('啟動期間取得的最新檢查點交給每一個監聽器各一次；送達前退訂的監聽器收不到', async () => {
    const signer = await peerIdForLabel('an-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('an-finalizer', { trustRoot });
    await appendTestEvent(finalizer, signer);
    const first = await finalizeTestCheckpoint(finalizer);
    const follower = await start('an-follower', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
    });

    const withdrawn: CheckpointAdoption[] = [];
    follower.onCheckpointAdopted((adoption) => withdrawn.push(adoption))();
    const one = collectAdoptions(follower);
    const two = collectAdoptions(follower);
    await expect.poll(() => two.map(({ cid }) => cid)).toEqual([first]);
    expect(one.map(({ cid }) => cid)).toEqual([first]);
    expect(withdrawn).toEqual([]);

    // 定稿端自己定稿的那一代，同樣交給之後才註冊的監聽器。
    const own = collectAdoptions(finalizer);
    await expect.poll(() => own.map(({ cid }) => cid)).toEqual([first]);
  }, 60_000);

  it('本機已有最新檢查點的節點重新啟動後，對監聽器補通知那一代一次', async () => {
    const signer = await peerIdForLabel('ar-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('ar-finalizer', { trustRoot });
    await appendTestEvent(finalizer, signer);
    const first = await finalizeTestCheckpoint(finalizer);
    const setup = await testNodeConfig('ar-follower', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
    });
    const follower = await startLedgerNode(setup.config);
    await follower.close();

    const restarted = await startLedgerNode({ ...setup.config, beforeLedgerOpen: undefined });
    nodes.push(restarted);
    expect(restarted.checkpointBootstrap()).toEqual({ kind: 'local' });
    const adoptions = collectAdoptions(restarted);
    await expect.poll(() => adoptions.map(({ cid }) => cid)).toEqual([first]);

    // 來源沒有更新的一代時重新啟動到較新一代：帳本重新開啟，同一代不重複通知。
    await restarted.libp2p.dial(finalizer.libp2p.getMultiaddrs()[0]!);
    await expect(restarted.rebaseToNewerCheckpoint()).resolves.toMatchObject({ kind: 'current' });
    expect(adoptions.map(({ cid }) => cid)).toEqual([first]);
  }, 60_000);

  it('尚無檢查點的節點不通知任何監聽器', async () => {
    const signer = await peerIdForLabel('ae-a');
    const node = await start('ae-a', { trustRoot: testTrustRoot([signer]) });
    const adoptions = collectAdoptions(node);
    await appendTestEvent(node, signer);
    await expect.poll(() => headsOf(node)).toHaveLength(1);
    expect(adoptions).toEqual([]);
  }, 40_000);
});

describe('startLedgerNode：信任根的正規化與時鐘', () => {
  it('治理簽署者的重複與順序不影響創世狀態：寫入的是去除重複後字串升冪的名單', async () => {
    const own = await peerIdForLabel('tn-a');
    const other = await peerIdForLabel('tn-other');
    const canonical = [...new Set([own, other])].sort();
    const node = await start('tn-a', {
      trustRoot: testTrustRoot([canonical[1]!, canonical[0]!, canonical[1]!]),
    });
    expect(node.ledger.ledgerAddress).toBe(addressOf(testTrustRoot(canonical)));
    expect((await node.ledger.getDerivedState()).economyConfig.governanceSigners).toEqual(
      canonical,
    );
  }, 40_000);

  it('以簽章鏈啟動時依節點設定的時鐘判斷起點是否過舊', async () => {
    const signer = await peerIdForLabel('tc-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('tc-finalizer', { trustRoot });
    await appendTestEvent(finalizer, signer);
    const first = await finalizeTestCheckpoint(finalizer);

    // 這個節點的時鐘比定稿端晚一年。
    const late = createTestClock();
    late.advanceHours(24 * 365);
    const follower = await start('tc-follower', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
      clock: late,
    });
    expect(follower.checkpointBootstrap()).toMatchObject({
      kind: 'checkpoint',
      latest: first,
      flags: { stale: true },
    });
  }, 60_000);

  it('鏈重生的證明與已驗證的區塊必須一起提供，否則在開任何儲存之前被拒', async () => {
    const signer = await peerIdForLabel('tp-a');
    const dataDir = createTestDataDir('tp-proof');
    const { config } = await testNodeConfig('tp-a', {
      trustRoot: testTrustRoot([signer]),
      dataDir,
    });
    await expect(
      startLedgerNode({ ...config, initialCheckpointProof: {} as InitialCheckpointProof }),
    ).rejects.toThrow(TypeError);
    await expect(
      startLedgerNode({ ...config, initialCheckpointProofBlocks: new Map() }),
    ).rejects.toThrow('initial checkpoint proof and verified blocks must be provided together');
    expect(readdirSync(dataDir)).toEqual([]);
  });
});

describe('startLedgerNode：資料目錄的啟動失敗', () => {
  it('資料目錄被另一個執行中的節點占用時以固定代碼失敗；執行中的節點不受影響', async () => {
    const signer = await peerIdForLabel('du-a');
    const trustRoot = testTrustRoot([signer]);
    const setup = await testNodeConfig('du-a', { trustRoot });
    const running = await startLedgerNode(setup.config);
    nodes.push(running);

    const second = await testNodeConfig('du-b', {
      trustRoot,
      dataDir: setup.config.dataDir,
      ledgerDbAddress: running.ledger.ledgerAddress,
    });
    const failure = await startLedgerNode(second.config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      name: 'LedgerDataDirInUseError',
      code: 'ledger-data-dir-in-use',
      dataDir: setup.config.dataDir,
    });
    const described = describeLedgerStartFailure(failure);
    expect(described?.exitCode).toBe(1);
    expect(described?.message).toContain(setup.config.dataDir);
    expect(described?.message).toContain('被另一個行程占用');

    await appendTestEvent(running, signer);
    expect(await headsOf(running)).toHaveLength(1);
  }, 40_000);

  it('datastore 因其他原因開不起來時回報該原因，不歸類為被占用', async () => {
    const signer = await peerIdForLabel('du-c');
    const dataDir = createTestDataDir('du-blocked');
    // datastore 的位置是一個檔案：Level 無法在這裡建立資料庫，但沒有任何行程持有鎖。
    writeFileSync(join(dataDir, 'datastore'), 'not a directory');
    const { config } = await testNodeConfig('du-c', {
      trustRoot: testTrustRoot([signer]),
      dataDir,
    });
    const failure = await startLedgerNode(config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(LedgerDataDirInUseError);
    expect(describeLedgerStartFailure(failure)).toBeNull();
  });

  /** 建立一個已複寫 `former` 帳本條目的資料目錄，節點已關閉。 */
  async function dataDirReplicating(label: string, former: LedgerNode, signer: PeerId) {
    const dataDir = createTestDataDir(label);
    const setup = await testNodeConfig(label, {
      trustRoot: testTrustRoot([signer]),
      ledgerDbAddress: former.ledger.ledgerAddress,
      dial: [former],
      dataDir,
    });
    const replica = await startLedgerNode(setup.config);
    await expect.poll(() => headsOf(replica), { timeout: 20_000 }).toEqual(await headsOf(former));
    await replica.close();
    expect(fileCount(join(dataDir, 'entry-blocks'))).toBeGreaterThan(0);
    return { dataDir, config: setup.config };
  }

  it.each([
    { title: '設定的帳本的來源已有檢查點', finalize: true },
    { title: '設定的帳本的來源尚無檢查點', finalize: false },
    { title: '設定的帳本沒有來源回答', finalize: null },
  ])(
    '資料目錄留有另一條帳本的條目（$title）：建立任何儲存之前以設定錯誤回報，資料目錄逐檔不變；把設定指回資料目錄所屬的帳本可以啟動，清空後可以跟上設定的帳本',
    async ({ finalize }) => {
      const suffix = finalize === null ? 'ns' : finalize ? 'cp' : 'gen';
      // 兩條帳本的治理簽署者不同，位址也就不同。
      const formerSigner = await peerIdForLabel(`oc-former-${suffix}`);
      const former = await start(`oc-former-${suffix}`, {
        trustRoot: testTrustRoot([formerSigner]),
      });
      await appendTestEvent(former, formerSigner, 'entry of the former ledger');
      await finalizeTestCheckpoint(former);
      await appendTestEvent(former, formerSigner, 'second entry of the former ledger');
      const { dataDir, config: formerConfig } = await dataDirReplicating(
        `oc-replica-${suffix}`,
        former,
        formerSigner,
      );

      const signer = await peerIdForLabel(`oc-current-${suffix}`);
      const trustRoot = testTrustRoot([signer]);
      const current = await start(`oc-current-${suffix}`, { trustRoot });
      const address = current.ledger.ledgerAddress;
      expect(address).not.toBe(former.ledger.ledgerAddress);
      await appendTestEvent(current, signer, 'entry of the configured ledger');
      const checkpoint = finalize === true ? await finalizeTestCheckpoint(current) : null;

      const setup = await testNodeConfig(`oc-replica-${suffix}`, {
        trustRoot,
        ledgerDbAddress: address,
        dial: finalize === null ? [] : [current],
        dataDir,
      });
      const before = directoryDigest(dataDir);
      const failure = await startLedgerNode(setup.config).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({
        name: 'LedgerDataOtherChainError',
        code: 'ledger-data-other-chain',
        ledgerAddress: address,
        foundAddress: former.ledger.ledgerAddress,
      });
      const described = describeLedgerStartFailure(failure);
      expect(described?.exitCode).toBe(3);
      expect(described?.message).toContain('ledger-data-other-chain');
      expect(described?.message).toContain('ledger:resync');
      expect(described?.message).toContain('這次啟動沒有寫入資料目錄');
      // 判定發生在開帳本之前：沒有開啟時的失敗可附，資料目錄的檔案清單與每個檔案的內容都沒有變。
      expect((failure as Error).cause).toBeUndefined();
      expect(directoryDigest(dataDir)).toEqual(before);
      expect(Object.keys(before).some((name) => name.startsWith('entry-blocks/'))).toBe(true);

      // 把設定指回資料目錄所屬的帳本：照本機現況開啟。
      const reverted = await startLedgerNode(formerConfig);
      expect(reverted.ledger.ledgerAddress).toBe(former.ledger.ledgerAddress);
      expect(await headsOf(reverted)).toEqual(await headsOf(former));
      await reverted.close();

      if (finalize === null) return;
      // 要改跟設定的帳本：清空本機帳本資料後以簽章鏈啟動。
      await resetNodeLedgerData(dataDir, chainIdFromLedgerAddress(address));
      const restarted = await startLedgerNode(setup.config);
      nodes.push(restarted);
      expect(restarted.checkpointBootstrap()).toMatchObject(
        checkpoint === null ? { kind: 'genesis' } : { kind: 'checkpoint', latest: checkpoint },
      );
    },
    120_000,
  );

  it('清空後跟上另一條帳本的資料目錄留有兩條帳本的檢查點庫：條目都屬於設定的帳本時照常重新啟動；把設定指回先前的帳本則在開帳本之前被拒', async () => {
    const formerSigner = await peerIdForLabel('ob2-former');
    const former = await start('ob2-former', { trustRoot: testTrustRoot([formerSigner]) });
    await appendTestEvent(former, formerSigner, 'entry of the former ledger');
    const { dataDir, config: formerConfig } = await dataDirReplicating(
      'ob2-replica',
      former,
      formerSigner,
    );
    const signer = await peerIdForLabel('ob2-current');
    const trustRoot = testTrustRoot([signer]);
    const current = await start('ob2-current', { trustRoot });
    await appendTestEvent(current, signer, 'entry of the configured ledger');
    const setup = await testNodeConfig('ob2-replica', {
      trustRoot,
      ledgerDbAddress: current.ledger.ledgerAddress,
      dial: [current],
      dataDir,
    });
    await resetNodeLedgerData(dataDir, chainIdFromLedgerAddress(current.ledger.ledgerAddress));
    const switched = await startLedgerNode(setup.config);
    await expect.poll(() => headsOf(switched), { timeout: 20_000 }).toEqual(await headsOf(current));
    await switched.close();
    expect(readdirSync(join(dataDir, 'checkpoints')).sort()).toEqual(
      [
        chainIdFromLedgerAddress(former.ledger.ledgerAddress),
        chainIdFromLedgerAddress(current.ledger.ledgerAddress),
      ].sort(),
    );

    const again = await startLedgerNode(setup.config);
    expect(await headsOf(again)).toEqual(await headsOf(current));
    await again.close();

    const before = directoryDigest(dataDir);
    await expect(startLedgerNode(formerConfig)).rejects.toMatchObject({
      code: 'ledger-data-other-chain',
      ledgerAddress: former.ledger.ledgerAddress,
      foundAddress: current.ledger.ledgerAddress,
    });
    expect(directoryDigest(dataDir)).toEqual(before);
  }, 120_000);

  it('世代 2 的信任根沒有來源檢查點證明、資料目錄留有世代 1 帳本的條目：回報世代與證明不對應，不回報另一條帳本，資料目錄逐檔不變', async () => {
    const signer = await peerIdForLabel('cgo-former');
    const former = await start('cgo-former', { trustRoot: testTrustRoot([signer]) });
    await appendTestEvent(former, signer, 'entry of the generation 1 ledger');
    const { dataDir } = await dataDirReplicating('cgo-replica', former, signer);

    const trustRoot = testTrustRoot([signer], { chainGeneration: 2 });
    const address = addressOf(trustRoot);
    // 前提：只看資料目錄時，這個設定會被判定為留有另一條帳本的條目。
    await expect(findOtherLedgerBeforeOpen(dataDir, address)).resolves.toBe(
      former.ledger.ledgerAddress,
    );
    const setup = await testNodeConfig('cgo-replica', {
      trustRoot,
      ledgerDbAddress: address,
      dataDir,
    });
    const before = directoryDigest(dataDir);
    const failure = await startLedgerNode(setup.config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: 'ledger-chain-generation-proof-mismatch' });
    expect(describeLedgerStartFailure(failure)?.exitCode).toBe(3);
    expect(describeLedgerStartFailure(failure)?.message).not.toContain('ledger:resync');
    expect(directoryDigest(dataDir)).toEqual(before);
    expect(Object.keys(before).some((name) => name.startsWith('entry-blocks/'))).toBe(true);
  }, 60_000);

  it('世代 2 的信任根沒有來源檢查點證明、資料目錄的條目儲存列舉不完：回報世代與證明不對應（結束碼 3），不回報無法判定，資料目錄逐檔不變', async () => {
    const signer = await peerIdForLabel('cgu-signer');
    const trustRoot = testTrustRoot([signer], { chainGeneration: 2 });
    const address = addressOf(trustRoot);
    const dataDir = createTestDataDir('cgu-fresh');
    const shard = join(dataDir, 'entry-blocks', 'ZZ');
    mkdirSync(shard, { recursive: true });
    writeFileSync(join(shard, 'garbage!!.data'), 'x');
    // 前提：只看資料目錄時，這個資料目錄的判定做不完。
    await expect(findOtherLedgerBeforeOpen(dataDir, address)).rejects.toThrow();
    const { config } = await testNodeConfig('cgu-node', {
      trustRoot,
      ledgerDbAddress: address,
      dataDir,
    });
    const before = directoryDigest(dataDir);
    const failure = await startLedgerNode(config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: 'ledger-chain-generation-proof-mismatch' });
    expect(failure).not.toBeInstanceOf(LedgerDataUndeterminedError);
    expect(describeLedgerStartFailure(failure)?.exitCode).toBe(3);
    expect(directoryDigest(dataDir)).toEqual(before);
  });

  /** 在條目儲存的每一個分片目錄放一個檔名不是 CID、排序在最前面的檔。 */
  function plantUnlistableFiles(dataDir: string): void {
    const root = join(dataDir, 'entry-blocks');
    const shards = readdirSync(root, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory(),
    );
    expect(shards.length).toBeGreaterThan(0);
    for (const shard of shards) writeFileSync(join(root, shard.name, '!0.data'), 'x');
  }

  it('開帳本前的判定做不完（全新的資料目錄，條目儲存裡有檔名不是 CID 的檔）：建立任何儲存之前以一般失敗結束，資料目錄逐檔不變', async () => {
    const signer = await peerIdForLabel('oj-signer');
    const trustRoot = testTrustRoot([signer]);
    const dataDir = createTestDataDir('oj-fresh');
    // 資料目錄沒有設定的帳本的檢查點庫，判定會逐筆檢視全部條目；其中一個檔的檔名不是 CID。
    const shard = join(dataDir, 'entry-blocks', 'ZZ');
    mkdirSync(shard, { recursive: true });
    writeFileSync(join(shard, 'garbage!!.data'), 'x');
    const address = addressOf(trustRoot);
    const listing = await findOtherLedgerBeforeOpen(dataDir, address).then(
      () => null,
      (error: unknown) => error,
    );
    expect(listing).toBeInstanceOf(Error);

    const { config } = await testNodeConfig('oj-fresh', {
      trustRoot,
      ledgerDbAddress: address,
      dataDir,
      checkpointBootstrap: { timeoutMs: 600, maxMs: 2_000, retryMs: 100 },
    });
    const before = directoryDigest(dataDir);
    const failure = await startLedgerNode(config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(LedgerDataUndeterminedError);
    expect(failure).toMatchObject({ code: 'ledger-data-undetermined', dataDir });
    // 檢視時的失敗放在 cause，它的訊息寫進說明。
    expect((failure as Error).cause).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe((listing as Error).message);
    expect((failure as Error).message).toContain(((failure as Error).cause as Error).message);
    expect(isClassifiedOpenFailure(failure)).toBe(false);
    const described = describeLedgerStartFailure(failure);
    expect(described?.exitCode).toBe(1);
    expect(described?.message).toContain('無法判定資料目錄');
    expect(described?.message).toContain('屬於哪一條帳本');
    expect(described?.message).toContain('這次啟動沒有改動資料目錄');
    expect(described?.message).toContain('排除條目儲存（資料目錄的 entry-blocks）讀不出來的原因');
    expect(described?.message).not.toContain('檢查點庫');
    expect(described?.message).not.toContain('ledger:resync');
    expect(described?.message).not.toContain('設定錯誤');
    expect(directoryDigest(dataDir)).toEqual(before);
    expect(existsSync(join(dataDir, 'datastore'))).toBe(false);
    expect(existsSync(join(dataDir, 'checkpoints'))).toBe(false);
  }, 30_000);

  it('條目儲存的路徑是檔案：開帳本前的判定做不完，建立任何儲存之前以一般失敗結束，資料目錄逐檔不變', async () => {
    const signer = await peerIdForLabel('ef-signer');
    const trustRoot = testTrustRoot([signer]);
    const dataDir = createTestDataDir('ef-fresh');
    writeFileSync(join(dataDir, 'entry-blocks'), 'x');
    const address = addressOf(trustRoot);
    const { config } = await testNodeConfig('ef-fresh', {
      trustRoot,
      ledgerDbAddress: address,
      dataDir,
      checkpointBootstrap: { timeoutMs: 600, maxMs: 2_000, retryMs: 100 },
    });
    const before = directoryDigest(dataDir);
    const failure = await startLedgerNode(config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(LedgerDataUndeterminedError);
    expect(failure).toMatchObject({ code: 'ledger-data-undetermined', dataDir });
    expect(((failure as Error).cause as Error).message).toContain('存在但不是目錄');
    expect(describeLedgerStartFailure(failure)?.exitCode).toBe(1);
    expect(directoryDigest(dataDir)).toEqual(before);
    expect(readdirSync(dataDir)).toEqual(['entry-blocks']);
  }, 30_000);

  it.each([
    { title: '設定的帳本有來源', source: true },
    { title: '設定的帳本沒有來源回答', source: false },
  ])(
    '資料目錄留有另一條帳本的條目而條目儲存列舉不完（$title）：建立任何儲存之前以一般失敗結束，重複啟動資料目錄仍逐檔不變；資料目錄的檢查點庫只有所屬的帳本時判定不列舉，啟動的結果由開啟帳本決定',
    async ({ source }) => {
      const suffix = source ? 'src' : 'ns';
      const formerSigner = await peerIdForLabel(`ou-former-${suffix}`);
      const former = await start(`ou-former-${suffix}`, {
        trustRoot: testTrustRoot([formerSigner]),
      });
      await appendTestEvent(former, formerSigner, 'entry of the former ledger');
      await finalizeTestCheckpoint(former);
      await appendTestEvent(former, formerSigner, 'second entry of the former ledger');
      const { dataDir, config: formerConfig } = await dataDirReplicating(
        `ou-replica-${suffix}`,
        former,
        formerSigner,
      );
      const signer = await peerIdForLabel(`ou-current-${suffix}`);
      const trustRoot = testTrustRoot([signer]);
      const current = await start(`ou-current-${suffix}`, { trustRoot });
      await appendTestEvent(current, signer, 'entry of the configured ledger');
      await finalizeTestCheckpoint(current);
      const setup = await testNodeConfig(`ou-replica-${suffix}`, {
        trustRoot,
        ledgerDbAddress: current.ledger.ledgerAddress,
        dial: source ? [current] : [],
        dataDir,
      });

      plantUnlistableFiles(dataDir);
      const before = directoryDigest(dataDir);
      for (let round = 0; round < 2; round += 1) {
        const failure = await startLedgerNode(setup.config).then(
          () => null,
          (error: unknown) => error,
        );
        expect(failure).toMatchObject({
          name: 'LedgerDataUndeterminedError',
          code: 'ledger-data-undetermined',
        });
        expect(describeLedgerStartFailure(failure)?.exitCode).toBe(1);
        expect(directoryDigest(dataDir)).toEqual(before);
      }

      // 設定指回資料目錄所屬的帳本：檢查點庫只有這一條帳本，開帳本前的判定不列舉條目儲存、
      // 不下結論；啟動的結果由開啟帳本決定（開啟時條目儲存同樣列舉不完）。
      expect(await findOtherLedgerBeforeOpen(dataDir, former.ledger.ledgerAddress)).toBeNull();
      const opened = await startLedgerNode(formerConfig).then(
        async (node) => {
          await node.close();
          return null;
        },
        (error: unknown) => error,
      );
      expect(opened).toMatchObject({ name: 'LedgerEntryStoreBootstrapError' });
      expect(existsSync(join(dataDir, 'datastore'))).toBe(true);
    },
    120_000,
  );

  it('條目儲存裡只有設定的帳本的條目與讀不出帳本位址的區塊時不算另一條帳本：回報開啟時的失敗', async () => {
    const signer = await peerIdForLabel('ob-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('ob-finalizer', { trustRoot });
    await appendTestEvent(finalizer, signer);
    const dataDir = createTestDataDir('ob-replica');
    const { config } = await testNodeConfig('ob-replica', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
      dataDir,
    });
    // 先讓資料目錄有設定的帳本自己的條目。
    const replica = await startLedgerNode(config);
    await expect
      .poll(() => headsOf(replica), { timeout: 20_000 })
      .toEqual(await headsOf(finalizer));
    await replica.close();
    expect(fileCount(join(dataDir, 'entry-blocks'))).toBeGreaterThan(0);

    // 再放進一個形狀像條目、但帳本位址不合法的區塊，以及一個不是 dag-cbor 的區塊。
    const entries = createEntryBlockstore(dataDir);
    await entries.open();
    for (const bytes of [
      dagCbor.encode({ id: '/orbitdb/not-a-canonical-cid', payload: 1 }),
      new Uint8Array([0xff, 0x00, 0xff]),
    ])
      await entries.put(CID.createV1(dagCbor.code, await sha256.digest(bytes)), bytes);
    await entries.close();

    const failure = await startLedgerNode(config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toMatchObject({ code: 'ledger-data-other-chain' });
    expect(describeLedgerStartFailure(failure)).toBeNull();
  }, 60_000);
});

describe('startLedgerNode：開啟失敗後的另一條帳本判定', () => {
  it('檢查點庫只有設定的這條帳本、條目儲存卻有另一條帳本的條目而開不起來時，以設定錯誤回報並附上開啟時的失敗', async () => {
    const signer = await peerIdForLabel('pd-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('pd-finalizer', { trustRoot });
    await appendTestEvent(finalizer, signer);
    const dataDir = createTestDataDir('pd-replica');
    const { config } = await testNodeConfig('pd-replica', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
      dataDir,
    });
    const replica = await startLedgerNode(config);
    await expect
      .poll(() => headsOf(replica), { timeout: 20_000 })
      .toEqual(await headsOf(finalizer));
    await replica.close();

    const other = addressOf(testTrustRoot([await peerIdForLabel('pd-other')]));
    const bytes = dagCbor.encode({ id: other, payload: 1 });
    const entries = createEntryBlockstore(dataDir);
    await entries.open();
    await entries.put(CID.createV1(dagCbor.code, await sha256.digest(bytes)), bytes);
    await entries.close();

    const failure = await startLedgerNode(config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      code: 'ledger-data-other-chain',
      ledgerAddress: finalizer.ledger.ledgerAddress,
      foundAddress: other,
    });
    expect((failure as Error).cause).toBeInstanceOf(Error);
    expect(describeLedgerStartFailure(failure)?.message).toContain(
      '這次啟動已開啟過資料目錄的儲存',
    );
  }, 60_000);
});

describe('diagnoseOpenFailure', () => {
  const target = { dataDir: 'unused-data-dir', ledgerDbAddress: '/orbitdb/configured' };
  const failure = new Error('ledger did not open');

  it('沒有固定分類的失敗、條目儲存有另一條帳本的條目：改以另一條帳本回報，原始失敗留在 cause', async () => {
    const asked: [string, string][] = [];
    const diagnosed = await diagnoseOpenFailure(failure, target, async (dataDir, address) => {
      asked.push([dataDir, address]);
      return '/orbitdb/other';
    });
    expect(asked).toEqual([['unused-data-dir', '/orbitdb/configured']]);
    expect(diagnosed).toBeInstanceOf(LedgerDataOtherChainError);
    expect(diagnosed).toMatchObject({
      ledgerAddress: '/orbitdb/configured',
      foundAddress: '/orbitdb/other',
      cause: failure,
    });
  });

  it('條目儲存沒有另一條帳本的條目，或檢查本身失敗：回原始失敗', async () => {
    expect(await diagnoseOpenFailure(failure, target, async () => null)).toBe(failure);
    expect(
      await diagnoseOpenFailure(failure, target, async () => {
        throw new Error('entry store is not readable');
      }),
    ).toBe(failure);
  });

  it('以名稱建立帳本（沒有設定位址）時不檢查條目', async () => {
    let asked = 0;
    const diagnosed = await diagnoseOpenFailure(failure, { dataDir: 'unused' }, async () => {
      asked += 1;
      return '/orbitdb/other';
    });
    expect(diagnosed).toBe(failure);
    expect(asked).toBe(0);
  });

  it.each([
    ['信任根算不出位址', new LedgerTrustRootConfigError('ledger-address-uncomputable', 'x')],
    [
      '位址或 manifest 與信任根不符',
      Object.assign(new Error('x'), { code: LEDGER_TRUST_ROOT_MISMATCH }),
    ],
    [
      '以簽章鏈啟動失敗',
      new LedgerCheckpointBootstrapError('ledger-checkpoint-bootstrap-no-source', null),
    ],
    ['必須重新同步', Object.assign(new Error('x'), { code: LEDGER_RESYNC_REQUIRED_CODES[0] })],
  ])('已有固定分類的失敗（%s）維持原樣，不檢查條目', async (_title, classified) => {
    expect(isClassifiedOpenFailure(classified)).toBe(true);
    let asked = 0;
    const diagnosed = await diagnoseOpenFailure(classified, target, async () => {
      asked += 1;
      return '/orbitdb/other';
    });
    expect(diagnosed).toBe(classified);
    expect(asked).toBe(0);
  });

  it('沒有固定分類的失敗不算已分類', () => {
    expect(isClassifiedOpenFailure(failure)).toBe(false);
    expect(isClassifiedOpenFailure(null)).toBe(false);
    expect(isClassifiedOpenFailure({ code: 'something-else' })).toBe(false);
  });
});

describe('startLedgerNode：關閉與重新啟動到較新一代的生命週期', () => {
  it('關閉可以重複呼叫：資源只釋放一次；關閉後要求重新啟動到較新一代會被拒', async () => {
    const signer = await peerIdForLabel('lc-a');
    const node = await startLedgerNode(
      (await testNodeConfig('lc-a', { trustRoot: testTrustRoot([signer]) })).config,
    );
    const stop = vi.spyOn(node.libp2p, 'stop');
    await node.close();
    await expect(node.close()).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(node.rebaseToNewerCheckpoint()).rejects.toThrow('ledger node is closed');
    expect(stop).toHaveBeenCalledTimes(1);
  }, 40_000);

  it('重新啟動到較新一代時，上一個世代關閉途中採納的檢查點等新世代開啟後才通知，每一代各一次', async () => {
    const clock = createTestClock();
    const signer = await peerIdForLabel('lh-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('lh-finalizer', { trustRoot, clock });
    await appendTestEvent(finalizer, signer, 'before first checkpoint');
    const first = await finalizeTestCheckpoint(finalizer);
    const follower = await start('lh-follower', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
      clock,
    });
    const adoptions = collectAdoptions(follower);
    await expect.poll(() => adoptions.map(({ cid }) => cid)).toEqual([first]);

    const latestOf = async (): Promise<string | null> => {
      const latest = await follower.ledger.getLatestCheckpoint();
      return latest.ok ? latest.value : null;
    };
    const closeLedger = follower.ledger.close.bind(follower.ledger);
    let second: string | null = null;
    let notifiedBeforeClose: string[] | null = null;
    // 帳本關閉之前讓 follower 先採納下一代：採納發生在上一個世代關閉途中。
    vi.spyOn(follower.ledger, 'close').mockImplementationOnce(async () => {
      clock.advanceHours(25);
      await appendTestEvent(finalizer, signer, 'before second checkpoint');
      second = await finalizeTestCheckpoint(finalizer);
      await expect.poll(latestOf, { timeout: 30_000 }).toBe(second);
      // 採納通知在最新檢查點寫入後接著讀出本體才發出：再讀一次本體，並讓出一輪事件迴圈。
      await follower.ledger.getCheckpoint(second as never);
      await new Promise((resolve) => setImmediate(resolve));
      notifiedBeforeClose = adoptions.map(({ cid }) => cid);
      return closeLedger();
    });

    await follower.rebaseToNewerCheckpoint();
    expect(second).not.toBeNull();
    expect(notifiedBeforeClose).toEqual([first]);
    await expect.poll(() => adoptions.map(({ cid }) => cid)).toEqual([first, second]);
  }, 90_000);

  it('重新啟動到較新一代後帳本開不起來時回報失敗，期間的採納不交付', async () => {
    const signer = await peerIdForLabel('lf-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('lf-finalizer', { trustRoot });
    await appendTestEvent(finalizer, signer);
    const first = await finalizeTestCheckpoint(finalizer);
    const setup = await testNodeConfig('lf-follower', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
    });
    const follower = await startLedgerNode(setup.config);
    nodes.push(follower);
    const adoptions = collectAdoptions(follower);
    await expect.poll(() => adoptions.map(({ cid }) => cid)).toEqual([first]);

    // 條目儲存多了一個讀不出來的區塊：帳本重新開啟時驗不過。
    const bytes = new Uint8Array([0xff, 0x00, 0xff]);
    const entries = createEntryBlockstore(setup.config.dataDir);
    await entries.open();
    await entries.put(CID.createV1(dagCbor.code, await sha256.digest(bytes)), bytes);
    await entries.close();

    await expect(follower.rebaseToNewerCheckpoint()).rejects.toBeInstanceOf(Error);
    expect(adoptions.map(({ cid }) => cid)).toEqual([first]);
  }, 60_000);
});

describe('startLedgerNode：鏈重生後的帳本（世代 2）以來源檢查點證明為起算點', () => {
  const equalBytes = (left: Uint8Array, right: Uint8Array): boolean =>
    Buffer.from(left).equals(Buffer.from(right));

  /** 切點狀態：信譽分數、黑名單與 derivedAt 都有可辨識的內容。 */
  const cutState =
    (signer: PeerId) =>
    (base: DerivedState): DerivedState => ({
      ...base,
      derivedAt: 1_700_000_000_000,
      reputation: { ...base.reputation, scores: new Map([[signer, 777]]) },
    });

  /** 新鏈第一個節點：沒有任何來源，明示以切點狀態起步。 */
  async function startFirstNode(
    label: string,
    reborn: RebornLedgerFixture,
    clock?: ReturnType<typeof createTestClock>,
  ): Promise<LedgerNode> {
    return start(label, {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      ...(clock === undefined ? {} : { clock }),
      checkpointBootstrap: { ...OFFLINE_BOOTSTRAP, allowGenesisWithoutSource: true },
    });
  }

  it('第一個節點以切點狀態開庫：首個檢查點之前的狀態與切點狀態逐位元組相同；證明區塊已在內容儲存，交來的區塊 Map 被清空', async () => {
    const signer = await peerIdForLabel('rg-first');
    const reborn = await rebornLedgerFixture([signer], cutState(signer));
    const { config } = await testNodeConfig('rg-first', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      checkpointBootstrap: { ...OFFLINE_BOOTSTRAP, allowGenesisWithoutSource: true },
    });
    const blocks = config.initialCheckpointProofBlocks!;
    expect(blocks.size).toBe(reborn.blockCids.length);
    const node = await startLedgerNode(config);
    nodes.push(node);

    expect(node.ledger.ledgerAddress).toBe(reborn.address);
    expect(node.checkpointBootstrap()).toMatchObject({
      kind: 'genesis',
      flags: { unconfirmed: true },
    });
    const state = await node.ledger.getDerivedState();
    expect(equalBytes(encodeDerivedState(state), encodeDerivedState(reborn.state))).toBe(true);
    expect(state.derivedAt).toBe(1_700_000_000_000);
    expect(state.reputation.scores.get(signer)).toBe(777);
    // 新鏈還沒有檢查點：來源鏈的各代只在證明內驗證，不寫入新鏈的檢查點庫。
    expect((await node.ledger.getLatestCheckpoint()).ok).toBe(false);
    expect(await node.ledger.getCheckpointHistory(10)).toEqual([]);

    expect(blocks.size).toBe(0);
    // 內容儲存裡有每一塊：節點沒有連到任何對等節點，讀到的是本機的區塊。
    expect(node.libp2p.getPeers()).toEqual([]);
    for (const cid of reborn.blockCids)
      expect((await node.transferBlocks.get(cid, 1_000))?.byteLength ?? 0).toBeGreaterThan(0);
    expect(fileCount(join(config.dataDir, 'ledger-blocks'))).toBeGreaterThanOrEqual(
      reborn.blockCids.length,
    );
    // 有同步監看，可以要求重新啟動到較新一代。
    expect(node.syncStatus()).toBeDefined();
  }, 60_000);

  it('多個 log head、單塊數百 KiB 的 bundle：每一塊都寫入內容儲存並供應給連線的節點，交來的區塊 Map 被清空', async () => {
    const signer = await peerIdForLabel('rg-multi-head');
    const reborn = await rebornLedgerFixture([signer], cutState(signer), [
      300 * 1024,
      200 * 1024,
      100 * 1024,
    ]);
    expect(reborn.proof.hops).toHaveLength(1);
    expect(reborn.blockCids.length).toBeGreaterThanOrEqual(9);
    const { config } = await testNodeConfig('rg-multi-head', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      checkpointBootstrap: { ...OFFLINE_BOOTSTRAP, allowGenesisWithoutSource: true },
    });
    const holder = await startLedgerNode(config);
    nodes.push(holder);
    expect(config.initialCheckpointProofBlocks!.size).toBe(0);
    const other = await peerIdForLabel('rg-multi-head-other');
    const fetcher = await start('rg-multi-head-other', {
      trustRoot: testTrustRoot([other]),
      dial: [holder],
    });
    let total = 0;
    for (const [cid, bytes] of reborn.blocks()) {
      const fetched = await fetcher.transferBlocks.get(cid, 10_000);
      expect(fetched === null ? null : equalBytes(fetched, bytes)).toBe(true);
      total += bytes.byteLength;
    }
    expect(total).toBeGreaterThan(600 * 1024);
  }, 60_000);

  it('全新資料的節點時限內沒有來源回答時不開帳本，以可重試的固定代碼失敗（結束碼 1）；條目儲存沒有條目', async () => {
    const signer = await peerIdForLabel('rg-nosource');
    const reborn = await rebornLedgerFixture([signer]);
    const { config } = await testNodeConfig('rg-nosource', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      checkpointBootstrap: OFFLINE_BOOTSTRAP,
    });
    const failure = await startLedgerNode(config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(LedgerCheckpointBootstrapError);
    expect(failure).toMatchObject({
      code: 'ledger-checkpoint-bootstrap-no-source',
      retryable: true,
    });
    expect(describeLedgerStartFailure(failure)).toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('帳本未開啟'),
    });
    expect(fileCount(join(config.dataDir, 'entry-blocks'))).toBe(0);
    expect(existsSync(join(config.dataDir, 'orbitdb'))).toBe(false);
  }, 40_000);

  it('來源在線但還沒有檢查點：節點以切點狀態開庫（start 為 genesis），之後採納新鏈的首個檢查點並通知監聽器', async () => {
    const clock = createTestClock();
    const signer = await peerIdForLabel('rg-follow-signer');
    const reborn = await rebornLedgerFixture([signer], cutState(signer));
    const first = await startFirstNode('rg-follow-signer', reborn, clock);
    const follower = await start('rg-follow-node', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      dial: [first],
      clock,
    });
    const origin = follower.checkpointBootstrap();
    expect(origin).toMatchObject({ kind: 'genesis' });
    expect(origin?.kind === 'genesis' ? origin.flags.unconfirmed : null).not.toBe(true);
    const before = await follower.ledger.getDerivedState();
    expect(equalBytes(encodeDerivedState(before), encodeDerivedState(reborn.state))).toBe(true);
    const adoptions = collectAdoptions(follower);

    await appendTestEvent(first, signer, 'first event of the new chain');
    const checkpoint = await finalizeTestCheckpoint(first);
    await expect
      .poll(() => adoptions.map(({ cid }) => cid), { timeout: 30_000 })
      .toEqual([checkpoint]);
    expect(adoptions[0]!.checkpoint.previous_checkpoint_cid).toBeNull();
    const latest = await follower.ledger.getLatestCheckpoint();
    expect(latest.ok ? latest.value : null).toBe(checkpoint);
  }, 90_000);

  it('晚加入的節點由新鏈的最新檢查點啟動（start 為 checkpoint），狀態與定稿端相同', async () => {
    const clock = createTestClock();
    const signer = await peerIdForLabel('rg-late-signer');
    const reborn = await rebornLedgerFixture([signer], cutState(signer));
    const first = await startFirstNode('rg-late-signer', reborn, clock);
    await appendTestEvent(first, signer, 'covered by the first checkpoint');
    const checkpoint = await finalizeTestCheckpoint(first);

    const late = await start('rg-late-node', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      dial: [first],
      clock,
    });
    expect(late.checkpointBootstrap()).toMatchObject({
      kind: 'checkpoint',
      latest: checkpoint,
      generations: 1,
    });
    const adoptions = collectAdoptions(late);
    await expect.poll(() => adoptions.map(({ cid }) => cid)).toEqual([checkpoint]);
    const expected = await first.ledger.getDerivedState();
    await expect
      .poll(async () =>
        equalBytes(
          encodeDerivedState(await late.ledger.getDerivedState()),
          encodeDerivedState(expected),
        ),
      )
      .toBe(true);
  }, 90_000);

  it('檢查點狀態帶三個階段的仲裁案件紀錄：採納的節點讀回相同內容，重新編碼與檢查點狀態逐位元組相同', async () => {
    const clock = createTestClock();
    const signer = await peerIdForLabel('rg-cases-signer');
    const panel = new Map(
      await Promise.all(
        Array.from(
          { length: 7 },
          async (_, index) => [await peerIdForLabel(`rg-cases-${index}`), 100 + index] as const,
        ),
      ),
    );
    const cases: DerivedState['moderation']['arbitrationCases'] = new Map([
      ['case-awaiting', { phase: 'awaiting-draw', openedAt: 1_700_000_000_000 }],
      [
        'case-voting',
        {
          phase: 'voting',
          openedAt: 1_700_000_000_000,
          round: 1,
          drawId: 'ab'.repeat(32),
          drawnAt: 1_700_345_600_000,
          panel,
          votes: new Map([
            [
              [...panel.keys()][0]!,
              { vote: 'reject', votedAt: 1_700_345_600_001, eventKey: 'cd'.repeat(16) },
            ],
          ]),
          excluded: new Set([signer]),
        },
      ],
      [
        'case-concluded',
        {
          phase: 'concluded',
          drawId: 'ef'.repeat(32),
          concludedAt: 1_700_345_600_000,
          result: 'pass',
          passRatioX100: 75,
        },
      ],
    ]);
    const reborn = await rebornLedgerFixture([signer], (base) => ({
      ...cutState(signer)(base),
      moderation: { ...base.moderation, arbitrationCases: cases },
    }));
    const first = await startFirstNode('rg-cases-signer', reborn, clock);
    const checkpoint = await finalizeTestCheckpoint(first);

    const late = await start('rg-cases-node', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      dial: [first],
      clock,
    });
    expect(late.checkpointBootstrap()).toMatchObject({ kind: 'checkpoint', latest: checkpoint });
    const adopted = await late.ledger.getDerivedState();
    expect(adopted.moderation.arbitrationCases).toEqual(cases);
    const adoptions = collectAdoptions(late);
    await expect.poll(() => adoptions.map(({ cid }) => cid)).toEqual([checkpoint]);
    // 檢查點本體以狀態位元組的 CID 指向狀態：重新編碼的位元組算出同一個 CID。
    expect(cidOfBytes(encodeDerivedState(adopted))).toBe(
      adoptions[0]!.checkpoint.derived_state_cid,
    );
  }, 90_000);

  it('沒有 bundle 的節點只連到帶 bundle 的節點，經 bitswap 取得全部證明區塊，內容與 CID 相符', async () => {
    const signer = await peerIdForLabel('rg-supply-signer');
    const reborn = await rebornLedgerFixture([signer], cutState(signer));
    const holder = await startFirstNode('rg-supply-signer', reborn);
    // 另一條帳本（世代 1）的節點：它的設定沒有證明，也沒有這些區塊。
    const other = await peerIdForLabel('rg-supply-other');
    const fetcher = await start('rg-supply-other', {
      trustRoot: testTrustRoot([other]),
      dial: [holder],
    });
    expect(fetcher.libp2p.getPeers().map(String)).toEqual([String(holder.libp2p.peerId)]);
    const expected = reborn.blocks();
    expect(expected.size).toBeGreaterThan(0);
    for (const [cid, bytes] of expected) {
      const fetched = await fetcher.transferBlocks.get(cid, 10_000);
      expect(fetched === null ? null : equalBytes(fetched, bytes)).toBe(true);
    }
  }, 60_000);

  it('同一個行程重新啟動到較新一代：區塊 Map 已清空，證明由內容儲存再驗一次，節點換到來源較新的一代', async () => {
    const clock = createTestClock();
    const signer = await peerIdForLabel('rg-rebase-signer');
    const reborn = await rebornLedgerFixture([signer], cutState(signer));
    const first = await startFirstNode('rg-rebase-signer', reborn, clock);
    await appendTestEvent(first, signer, 'covered by the first checkpoint');
    const firstCheckpoint = await finalizeTestCheckpoint(first);

    const { config } = await testNodeConfig('rg-rebase-node', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      dial: [first],
      clock,
    });
    const follower = await startLedgerNode(config);
    nodes.push(follower);
    expect(config.initialCheckpointProofBlocks!.size).toBe(0);
    const adoptions = collectAdoptions(follower);
    await expect.poll(() => adoptions.map(({ cid }) => cid)).toEqual([firstCheckpoint]);

    // 中斷連線期間定稿端再定稿一代：follower 不經一般的同步取得它。
    await follower.libp2p.hangUp(first.libp2p.peerId);
    await expect.poll(() => follower.libp2p.getPeers().length).toBe(0);
    clock.advanceHours(25);
    await appendTestEvent(first, signer, 'covered by the second checkpoint');
    const secondCheckpoint = await finalizeTestCheckpoint(first);
    expect(secondCheckpoint).not.toBe(firstCheckpoint);
    const latestOf = async (): Promise<string | null> => {
      const latest = await follower.ledger.getLatestCheckpoint();
      return latest.ok ? latest.value : null;
    };
    expect(await latestOf()).toBe(firstCheckpoint);

    await follower.libp2p.dial(first.libp2p.getMultiaddrs()[0]!);
    const generation = follower.ipfs;
    const outcome = await follower.rebaseToNewerCheckpoint();
    expect(outcome).not.toBeNull();
    expect(outcome).toMatchObject({ kind: 'rebased' });
    expect(follower.ipfs).not.toBe(generation);
    expect(await latestOf()).toBe(secondCheckpoint);
    await expect
      .poll(() => adoptions.map(({ cid }) => cid))
      .toEqual([firstCheckpoint, secondCheckpoint]);
    expect(follower.resyncRequired()).toBeNull();
    expect(follower.syncStatus()).toBeDefined();
  }, 120_000);

  it('來源沒有更新的一代時要求重新啟動到較新一代：帳本重新開啟，結果不是 null', async () => {
    const signer = await peerIdForLabel('rg-current-signer');
    const reborn = await rebornLedgerFixture([signer]);
    const first = await startFirstNode('rg-current-signer', reborn);
    await appendTestEvent(first, signer);
    const checkpoint = await finalizeTestCheckpoint(first);
    const follower = await start('rg-current-node', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      dial: [first],
    });
    const generation = follower.ipfs;
    await expect(follower.rebaseToNewerCheckpoint()).resolves.toMatchObject({ kind: 'current' });
    expect(follower.ipfs).not.toBe(generation);
    const latest = await follower.ledger.getLatestCheckpoint();
    expect(latest.ok ? latest.value : null).toBe(checkpoint);
  }, 60_000);

  it('已有起點的節點以同一個資料目錄重新啟動：交來空的區塊 Map 也照本機現況開庫，不需要來源', async () => {
    const signer = await peerIdForLabel('rg-restart-signer');
    const reborn = await rebornLedgerFixture([signer], cutState(signer));
    const setup = await testNodeConfig('rg-restart-signer', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      checkpointBootstrap: { ...OFFLINE_BOOTSTRAP, allowGenesisWithoutSource: true },
    });
    const first = await startLedgerNode(setup.config);
    await appendTestEvent(first, signer, 'written before the restart');
    const heads = await headsOf(first);
    await first.close();

    const restarted = await startLedgerNode({
      ...setup.config,
      initialCheckpointProofBlocks: new Map(),
      checkpointBootstrap: OFFLINE_BOOTSTRAP,
    });
    nodes.push(restarted);
    expect(restarted.checkpointBootstrap()).toEqual({ kind: 'local' });
    expect(await headsOf(restarted)).toEqual(heads);
    expect((await restarted.ledger.getDerivedState()).reputation.scores.get(signer)).toBe(777);
  }, 60_000);

  it('以名稱建立帳本（one-shot genesis 的用法）：產出的位址由信任根算出，狀態是切點狀態；再帶位址開啟同一個資料目錄時不需要來源', async () => {
    const signer = await peerIdForLabel('rg-named');
    const reborn = await rebornLedgerFixture([signer], cutState(signer));
    const setup = await testNodeConfig('rg-named', {
      trustRoot: reborn.trustRoot,
      reborn,
      checkpointBootstrap: OFFLINE_BOOTSTRAP,
    });
    const created = await startLedgerNode(setup.config);
    expect(created.ledger.ledgerAddress).toBe(reborn.address);
    expect(created.checkpointBootstrap()).toBeNull();
    const state = await created.ledger.getDerivedState();
    expect(equalBytes(encodeDerivedState(state), encodeDerivedState(reborn.state))).toBe(true);
    await created.close();

    const reopened = await startLedgerNode({
      ...setup.config,
      ledgerDbAddress: reborn.address,
      initialCheckpointProofBlocks: new Map(),
    });
    nodes.push(reopened);
    expect(reopened.checkpointBootstrap()).toEqual({ kind: 'local' });
    expect(reopened.ledger.ledgerAddress).toBe(reborn.address);
  }, 60_000);

  it.each([
    [
      '描述的目標簽署者與信任根不同',
      'ledger-initial-checkpoint-signers-mismatch',
      async () => {
        const reborn = await rebornLedgerFixture([await peerIdForLabel('rg-stack-target')]);
        const trustRoot = testTrustRoot([await peerIdForLabel('rg-stack-other')], {
          chainGeneration: 2,
        });
        return { reborn, trustRoot };
      },
    ],
    [
      '描述的來源帳本位址就是本鏈位址',
      'ledger-initial-checkpoint-source-same-ledger',
      async () => {
        // 來源是世代 2 的帳本，目標簽署者沿用來源的；節點的信任根就是來源帳本的信任根。
        const fixture = await makeInitialCheckpointProofBundleFixture({
          targetSigners: 'source',
          sourceChainGeneration: 2,
        });
        const { proof } = fixture;
        const trustRoot = testTrustRoot(proof.targetGovernanceSigners, {
          networkLabel: proof.sourceNetworkLabel,
          chainGeneration: 2,
          rebirthCommitment: proof.sourceRebirthCommitment,
        });
        const reborn = {
          ...(await rebornLedgerFixture(proof.targetGovernanceSigners)),
          proof,
          blocks: () => new Map(fixture.blocks),
        };
        return { reborn, trustRoot };
      },
    ],
    [
      '描述的 commitment 與信任根不同',
      'ledger-initial-checkpoint-trust-root-commitment-mismatch',
      async () => {
        const signer = await peerIdForLabel('rg-stack-commitment');
        const reborn = await rebornLedgerFixture([signer]);
        return { reborn, trustRoot: testTrustRoot([signer], { chainGeneration: 2 }) };
      },
    ],
    [
      '描述的目標世代與信任根不同',
      'ledger-initial-checkpoint-target-mismatch',
      async () => {
        const reborn = await rebornLedgerFixture([await peerIdForLabel('rg-stack-generation')]);
        return { reborn, trustRoot: { ...reborn.trustRoot, chainGeneration: 3 } };
      },
    ],
  ])(
    '沒有經過 bundle 核對的呼叫端交來不相符的描述（%s）：連線流程拒絕，以 %s 分類為設定錯誤（結束碼 3），條目儲存與檢查點庫都沒有建立',
    async (_title, code, build) => {
      const { reborn, trustRoot } = await build();
      const { config } = await testNodeConfig('rg-stack-node', {
        trustRoot,
        ledgerDbAddress: addressOf(trustRoot),
        reborn,
        checkpointBootstrap: { ...OFFLINE_BOOTSTRAP, allowGenesisWithoutSource: true },
      });
      const failure = await startLedgerNode(config).then(
        () => null,
        (error: unknown) => error,
      );
      expect(isClassifiedOpenFailure(failure)).toBe(true);
      expect(describeLedgerStartFailure(failure)).toMatchObject({
        exitCode: 3,
        message: expect.stringContaining(`設定錯誤——${code}：`),
      });
      // 連線流程在建立這一次連線的任何資源之前拒絕：條目儲存的目錄沒有被建立。
      expect(existsSync(join(config.dataDir, 'entry-blocks'))).toBe(false);
      expect(existsSync(join(config.dataDir, 'checkpoints'))).toBe(false);
    },
    40_000,
  );

  it('連線流程回報 ledger-initial-checkpoint-proof-unavailable：一般失敗（結束碼 1），訊息標示可重試並指向內容儲存，不改以另一條帳本回報', () => {
    const failure = new LedgerInitialCheckpointError(
      'ledger-initial-checkpoint-proof-unavailable',
      { cause: new Error('block') },
    );
    expect(isClassifiedOpenFailure(failure)).toBe(true);
    expect(describeLedgerStartFailure(failure)).toEqual({
      exitCode: 1,
      message:
        '以來源檢查點證明為起算點失敗（ledger-initial-checkpoint-proof-unavailable，可重試）——帳本未開啟。開帳本時內容儲存（資料目錄的 ledger-blocks）交不出證明引用的某一塊；確認它所在的儲存空間可以讀寫，再重新啟動',
    });
  });

  it('連線流程回報 ledger-initial-checkpoint-proof-rejected：一般失敗（結束碼 1），訊息說明重新啟動不會恢復，不標示可重試', () => {
    const failure = new LedgerInitialCheckpointError('ledger-initial-checkpoint-proof-rejected', {
      cause: new Error('block'),
    });
    expect(isClassifiedOpenFailure(failure)).toBe(true);
    const described = describeLedgerStartFailure(failure);
    expect(described).toEqual({
      exitCode: 1,
      message:
        '以來源檢查點證明為起算點失敗（ledger-initial-checkpoint-proof-rejected）——帳本未開啟。證明引用的區塊都取得了，而證明沒有通過驗證；同一份 bundle 與同一批區塊再驗一次結果相同，重新啟動不會恢復',
    });
    expect(described?.message).not.toContain('可重試');
    expect(described?.message).not.toContain('再重新啟動');
  });

  it('證明區塊寫入內容儲存途中失敗：啟動失敗，前面的區塊已寫入，交來的區塊 Map 原樣留著；排除寫入失敗的原因後以同一個 Map 重試成功', async () => {
    const signer = await peerIdForLabel('rg-write-failure');
    const reborn = await rebornLedgerFixture([signer]);
    const { config } = await testNodeConfig('rg-write-failure', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      checkpointBootstrap: { ...OFFLINE_BOOTSTRAP, allowGenesisWithoutSource: true },
    });
    const blocks = config.initialCheckpointProofBlocks!;
    // 內容儲存（資料目錄的 ledger-blocks）依 CID 的倒數第二、三個字元分子目錄存放每一塊。
    const sharding = new NextToLast();
    const fileOf = (cid: string): { dir: string; file: string } => {
      const { dir, file } = sharding.encode(CID.parse(cid));
      return { dir: join(config.dataDir, 'ledger-blocks', dir), file };
    };
    const cids = [...blocks.keys()];
    // 選一塊子目錄不與其他區塊共用的，排到 Map 的最後；它的子目錄位置先放一個一般檔案，寫入它時
    // 建不了子目錄而失敗，排在它前面的區塊照常寫入。
    const failing = cids.find((cid) =>
      cids.every((other) => other === cid || fileOf(other).dir !== fileOf(cid).dir),
    )!;
    expect(failing).toBeDefined();
    const failingBytes = blocks.get(failing)!;
    blocks.delete(failing);
    blocks.set(failing, failingBytes);
    const before = [...blocks.entries()];
    mkdirSync(join(config.dataDir, 'ledger-blocks'), { recursive: true });
    writeFileSync(fileOf(failing).dir, 'occupied');

    await expect(startLedgerNode(config)).rejects.toBeInstanceOf(Error);
    // 寫入失敗時 Map 原樣留著；前面的區塊已在內容儲存，寫入失敗的那一塊不在。
    expect([...blocks.entries()]).toEqual(before);
    for (const cid of cids.filter((cid) => cid !== failing)) {
      const { dir, file } = fileOf(cid);
      expect(existsSync(join(dir, file))).toBe(true);
    }
    expect(existsSync(join(fileOf(failing).dir, fileOf(failing).file))).toBe(false);

    rmSync(fileOf(failing).dir);
    const node = await startLedgerNode(config);
    nodes.push(node);
    expect(blocks.size).toBe(0);
    expect(node.ledger.ledgerAddress).toBe(reborn.address);
  }, 60_000);
});
