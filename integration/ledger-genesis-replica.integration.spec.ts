/**
 * 帳本上線順序的 in-process 驗證：one-shot 建立帳本並輸出 receipt → 治理簽署者所在的節點以創世
 * 起步並定稿第一個檢查點 → 全新資料的 replica 以簽章鏈啟動；鏈重生後的新鏈（世代 2）走同一個
 * 順序，起步用的是來源檢查點證明的切點狀態。節點之間以 @libp2p/memory 傳輸互連；one-shot 只開本機
 * loopback 的 ws listener，不對外連線。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { libp2pPrivateKeyFromSeed, type PeerId } from '../core';
import { startLedgerNode, type LedgerNode } from '../node';
import {
  addressOf,
  appendTestEvent,
  finalizeTestCheckpoint,
  peerIdForLabel,
  rebornLedgerFixture,
  removeTestDataDirs,
  seedFor,
  testNodeConfig,
  testTrustRoot,
  TEST_NETWORK_LABEL,
} from '../node/ledger-node.test-support';
import { runLedgerGenesis } from '../scripts/ledger-genesis';
import { createTestScratchDir } from '../scripts/test-scratch.test-support';

const nodes: LedgerNode[] = [];
const scratchRoots: string[] = [];
afterEach(async () => {
  while (nodes.length > 0) await nodes.pop()!.close();
  removeTestDataDirs();
  while (scratchRoots.length > 0)
    rmSync(scratchRoots.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

async function start(...args: Parameters<typeof testNodeConfig>): Promise<LedgerNode> {
  const node = await startLedgerNode((await testNodeConfig(...args)).config);
  nodes.push(node);
  return node;
}

describe('ledger genesis → 治理簽署者以創世起步 → replica 以簽章鏈啟動', () => {
  it('one-shot 的 receipt 位址由信任根算出；簽署者節點定稿後，全新資料的 replica 取得同一條鏈', async () => {
    const signer: PeerId = await peerIdForLabel('order-signer');
    const trustRoot = testTrustRoot([signer]);
    const root = mkdtempSync(join(tmpdir(), 'o4wd-genesis-order-'));
    scratchRoots.push(root);

    // 1. one-shot：以名稱建立帳本，核對產出位址並輸出 receipt；完成後行程結束，不留在線上。
    const receipt = await runLedgerGenesis({
      dataDir: join(root, 'genesis-data'),
      receiptPath: join(root, 'receipt.json'),
      listen: ['/ip4/127.0.0.1/tcp/0/ws'],
      bootstrap: [],
      governanceSigners: new Set([signer]),
      networkLabel: TEST_NETWORK_LABEL,
      chainGeneration: 1,
      privateKey: await libp2pPrivateKeyFromSeed(seedFor('order-genesis')),
      releaseCommit: '0123456789abcdef0123456789abcdef01234567',
    });
    expect(receipt.ledgerAddress).toBe(addressOf(trustRoot));
    expect(receipt).toMatchObject({
      version: 1,
      networkLabel: TEST_NETWORK_LABEL,
      chainGeneration: 1,
      governanceSigners: [signer],
    });
    expect(JSON.parse(readFileSync(join(root, 'receipt.json'), 'utf8'))).toEqual(receipt);

    // 2. 治理簽署者所在的節點：全新資料、沒有任何來源，明示以創世起步。
    const signerNode = await start('order-signer', {
      trustRoot,
      ledgerDbAddress: receipt.ledgerAddress,
      checkpointBootstrap: {
        allowGenesisWithoutSource: true,
        timeoutMs: 600,
        maxMs: 2_000,
        retryMs: 100,
      },
    });
    expect(signerNode.checkpointBootstrap()).toMatchObject({
      kind: 'genesis',
      flags: { unconfirmed: true },
    });
    await appendTestEvent(signerNode, signer);
    const first = await finalizeTestCheckpoint(signerNode);

    // 3. replica：全新資料，以簽章鏈啟動。
    const replica = await start('order-replica', {
      trustRoot,
      ledgerDbAddress: receipt.ledgerAddress,
      dial: [signerNode],
    });
    expect(replica.ledger.ledgerAddress).toBe(receipt.ledgerAddress);
    expect(replica.checkpointBootstrap()).toMatchObject({ kind: 'checkpoint', latest: first });
    const latest = await replica.ledger.getLatestCheckpoint();
    expect(latest.ok ? latest.value : null).toBe(first);
  }, 90_000);

  it('全新資料的 replica 沒有來源回答時不開庫；明示以創世起步的節點可離線開啟同一個位址', async () => {
    const signer: PeerId = await peerIdForLabel('order-offline-signer');
    const trustRoot = testTrustRoot([signer]);
    const address = addressOf(trustRoot);

    const { config } = await testNodeConfig('order-offline-replica', {
      trustRoot,
      ledgerDbAddress: address,
      checkpointBootstrap: { timeoutMs: 600, maxMs: 2_000, retryMs: 100 },
    });
    await expect(startLedgerNode(config)).rejects.toMatchObject({
      code: 'ledger-checkpoint-bootstrap-no-source',
    });

    // 同一個位址在明示以創世起步時可以離線開啟：manifest 由信任根在本機算出。
    const offline = await start('order-offline-genesis', {
      trustRoot,
      ledgerDbAddress: address,
      checkpointBootstrap: {
        allowGenesisWithoutSource: true,
        timeoutMs: 600,
        maxMs: 2_000,
        retryMs: 100,
      },
    });
    expect(offline.ledger.ledgerAddress).toBe(address);
  }, 60_000);

  it('形狀不合法的位址與不是由信任根算出的位址都被拒', async () => {
    const signer: PeerId = await peerIdForLabel('order-reject-signer');
    const other: PeerId = await peerIdForLabel('order-reject-other');
    const malformed = await testNodeConfig('order-reject-malformed', {
      trustRoot: testTrustRoot([signer]),
      ledgerDbAddress: '/orbitdb/not-a-canonical-cid',
    });
    await expect(startLedgerNode(malformed.config)).rejects.toMatchObject({
      code: 'ledger-trust-root-mismatch',
    });
    const mismatched = await testNodeConfig('order-reject-mismatch', {
      trustRoot: testTrustRoot([other]),
      ledgerDbAddress: addressOf(testTrustRoot([signer])),
    });
    await expect(startLedgerNode(mismatched.config)).rejects.toMatchObject({
      code: 'ledger-trust-root-mismatch',
    });
  });
});

describe('鏈重生：one-shot 建立新鏈 → 第一個節點以切點狀態起步 → replica 以簽章鏈啟動', () => {
  it('rebirth receipt 的位址由信任根算出；第一個節點定稿新鏈的首個檢查點後，全新資料的 replica 由它啟動；ceremony 的時間不影響輪次', async () => {
    const signer: PeerId = await peerIdForLabel('rebirth-signer');
    const reborn = await rebornLedgerFixture([signer], (base) => ({
      ...base,
      // 切點狀態的 derivedAt 與 ceremony 的時間不同。
      derivedAt: 1_700_000_000_000,
      reputation: { ...base.reputation, scores: new Map([[signer, 640]]) },
    }));
    const root = createTestScratchDir('o4wd-rebirth-order');
    scratchRoots.push(root);

    // 1. one-shot：以來源檢查點證明建立新鏈並輸出 rebirth receipt。
    const ceremony = new Date('2026-08-01T00:00:00.000Z');
    const receipt = await runLedgerGenesis(
      {
        dataDir: join(root, 'genesis-data'),
        receiptPath: join(root, 'receipt.json'),
        listen: ['/ip4/127.0.0.1/tcp/0/ws'],
        bootstrap: [],
        governanceSigners: new Set([signer]),
        networkLabel: TEST_NETWORK_LABEL,
        chainGeneration: 2,
        initialCheckpointProof: reborn.proof,
        initialCheckpointProofBlocks: reborn.blocks(),
        privateKey: await libp2pPrivateKeyFromSeed(seedFor('rebirth-genesis')),
        releaseCommit: '0123456789abcdef0123456789abcdef01234567',
      },
      { startNode: startLedgerNode, now: () => ceremony },
    );
    expect(receipt.ledgerAddress).toBe(reborn.address);
    expect(receipt).toMatchObject({
      version: 1,
      genesisMode: 'rebirth',
      chainGeneration: 2,
      governanceSigners: [signer],
      genesisTimestamp: ceremony.getTime(),
      initialCheckpointProof: {
        commitment: reborn.proof.commitment,
        sourceLedgerAddress: reborn.proof.sourceLedgerAddress,
      },
    });
    expect(receipt.genesisTimestamp).not.toBe(reborn.state.derivedAt);
    expect(JSON.parse(readFileSync(join(root, 'receipt.json'), 'utf8'))).toEqual(receipt);

    // 2. 新鏈的第一個節點：全新資料、沒有任何來源，明示以證明的切點狀態起步。
    const first = await start('rebirth-signer', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: receipt.ledgerAddress,
      reborn,
      checkpointBootstrap: {
        allowGenesisWithoutSource: true,
        timeoutMs: 600,
        maxMs: 2_000,
        retryMs: 100,
      },
    });
    expect(first.checkpointBootstrap()).toMatchObject({
      kind: 'genesis',
      flags: { unconfirmed: true },
    });
    const cut = await first.ledger.getDerivedState();
    expect(cut.derivedAt).toBe(1_700_000_000_000);
    expect(cut.reputation.scores.get(signer)).toBe(640);
    await appendTestEvent(first, signer);
    const checkpoint = await finalizeTestCheckpoint(first);

    // 3. replica：全新資料，帶同一份證明，以簽章鏈由新鏈的首個檢查點啟動。
    const replica = await start('rebirth-replica', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: receipt.ledgerAddress,
      reborn,
      dial: [first],
    });
    expect(replica.ledger.ledgerAddress).toBe(receipt.ledgerAddress);
    expect(replica.checkpointBootstrap()).toMatchObject({
      kind: 'checkpoint',
      latest: checkpoint,
      generations: 1,
    });
    const latest = await replica.ledger.getLatestCheckpoint();
    expect(latest.ok ? latest.value : null).toBe(checkpoint);
    expect((await replica.ledger.getDerivedState()).reputation.scores.get(signer)).toBe(640);
  }, 120_000);

  it('全新資料的 replica 在新鏈上沒有來源回答時不開庫', async () => {
    const signer: PeerId = await peerIdForLabel('rebirth-offline-signer');
    const reborn = await rebornLedgerFixture([signer]);
    const { config } = await testNodeConfig('rebirth-offline-replica', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      checkpointBootstrap: { timeoutMs: 600, maxMs: 2_000, retryMs: 100 },
    });
    await expect(startLedgerNode(config)).rejects.toMatchObject({
      code: 'ledger-checkpoint-bootstrap-no-source',
    });
  }, 60_000);
});
