/**
 * in-process 多節點 e2e——證明帳本複寫與自動 pin 訂閱鏈在真實節點組裝（`startLedgerNode`）
 * ＋與服務進入點相同的 subscriber 接線（`subscribeCheckpointReconcile`）之下確實端到端接通：
 *
 * - 「定稿端定稿檢查點 → app 經帳本複寫採納 → 三件套 auto-pin」：定稿端以名稱建立帳本（N=1、
 *   quorum=1、signer＝定稿端 peerId），app 以由同一信任根算出的位址開啟。定稿端寫入一筆只有它
 *   具備 reducer 的事件並定稿；app 經 OrbitDB 複寫收到定稿公告 → 跑 quorum-follow 採納路徑
 *   （驗多簽、採納 checkpoint 內 canonical derived state，不要求本機具備該 domain reducer）→
 *   onCheckpointAdopted → reconcile 對記錄式 cluster 替身下 checkpoint／derived-state／signer-set
 *   三件套 auto-pin（`source==='auto'`）。採納前先斷言訂閱鏈不誤觸任何 pin。
 * - 「全新資料的 app 以簽章鏈啟動 → 追上檢查點之後的條目 → auto-pin」：定稿端先定稿並再寫入一筆
 *   事件，app 才以全新資料啟動；啟動期間取得的最新檢查點在 subscriber 接上後觸發 reconcile。
 *   之後另一個全新節點只連到 app，由 app 回答檢查點同步協定的查詢而啟動。
 * - 「重新啟動到較新一代後的自動 pin」：app 與定稿端中斷連線期間定稿端再定稿一代，app 以
 *   重新啟動到較新一代取得它；新一代在帳本重新開啟後才交給 subscriber，三件套被 pin。
 * - 「鏈重生後的帳本（世代 2）」：app 帶來源檢查點證明，以切點狀態開庫，採納新鏈的首個檢查點並
 *   auto-pin；之後經同步監督的接線重新啟動到較新的一代。
 * - 「reconcile 未完成時的重試」：app 啟動時 Cluster 替身尚未就緒，補通知的那一代持續重試，
 *   Cluster 就緒後三件套被 pin，Cluster 現況與配額都和一次成功相同。
 *
 * pin 的結果一律以 Cluster 替身的現況（目前 pin 著哪些 CID）與配額斷言，不以 `cluster.pin` 被
 * 呼叫的次數或順序斷言：一次 reconcile 沒有完成時會整個再執行，已經 pin 的內容可能再被呼叫一次。
 * - 「ws bootstrap 可達性」：app 節點開 `/ip4/127.0.0.1/tcp/0/ws` listener，另一節點以
 *   websockets transport 撥通並建立連線，收攤釋放埠。
 * - 「不是治理簽署者的節點不能提案」：採納與提案共用同一個授權 signer set。
 *
 * 正向案刻意令定稿端與 app 的 reducer 組合不同，是 pinning replica 不必重載整套遊戲 domain
 * registry 的正式回歸哨兵；若 node 組裝退回 full-refold，該案會因 derived state 不一致而失敗。
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import {
  createBlockAccess,
  libp2pPrivateKeyFromSeed,
  type ApplierRegistry,
  type BlockAccess,
  type PeerId,
} from '../core';
import { startLedgerNode, type CheckpointAdoption, type LedgerNode } from '../node';
import {
  appendTestEvent,
  createTestClock,
  createTestDataDir,
  finalizeTestCheckpoint,
  headsOf,
  peerIdForLabel,
  rebornLedgerFixture,
  removeTestDataDirs,
  seedFor,
  testNodeConfig,
  testTrustRoot,
  type TestNodeOptions,
} from '../node/ledger-node.test-support';
import { subscribeCheckpointReconcile } from '../app/reconcile-subscription';
import { superviseLedgerSync } from '../app/startup';
import { reconcileCheckpoint, type ReconcileCtx } from '../subscriber';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import {
  type QuotaLedger,
  type ClusterClient,
  type KuboClient,
  type PinMeta,
  type PinRecord,
} from '../pinning';

const nodes: LedgerNode[] = [];
afterEach(async () => {
  while (nodes.length > 0) await nodes.pop()!.close();
  removeTestDataDirs();
});

async function start(label: string, options: TestNodeOptions): Promise<LedgerNode> {
  const node = await startLedgerNode((await testNodeConfig(label, options)).config);
  nodes.push(node);
  return node;
}

// ── 記錄式 pinning 替身（cluster/kubo 不碰網路；blocks 直接讀 app 真 IPFS） ──

interface RecordingCluster extends ClusterClient {
  get(cid: string): Promise<PinRecord | undefined>;
  readonly pinned: PinRecord[];
  readonly unpinned: string[];
  /** false 時每一次呼叫都失敗，模擬尚未就緒的 Cluster。 */
  ready: boolean;
  /** 尚未就緒時被呼叫的次數。 */
  refused: number;
  /** 目前 pin 著的記錄。 */
  current(): PinRecord[];
}

interface StubPinningCtx {
  readonly ctx: ReconcileCtx;
  readonly cluster: RecordingCluster;
  readonly quota: QuotaLedger;
}

/** Cluster 替身目前 pin 著的 CID，依字串排序。 */
const currentCids = (cluster: RecordingCluster): string[] =>
  cluster
    .current()
    .map(({ cid }) => cid)
    .sort();

/** 一代檢查點的三件套 CID，依字串排序、去除重複。 */
const bundleCids = (...adoptions: CheckpointAdoption[]): string[] =>
  [
    ...new Set(
      adoptions.flatMap(({ cid, checkpoint }) => [
        cid,
        checkpoint.derived_state_cid,
        checkpoint.signer_set_cid,
      ]),
    ),
  ].sort();

function stubPinningCtx(blocks: BlockAccess): StubPinningCtx {
  const pinned: PinRecord[] = [];
  const unpinned: string[] = [];
  const snapshot = new Map<string, PinRecord>();

  const assertReady = (): void => {
    if (cluster.ready) return;
    cluster.refused += 1;
    throw new Error('cluster api is not ready');
  };
  const cluster: RecordingCluster = {
    pinned,
    unpinned,
    ready: true,
    refused: 0,
    current: () => [...snapshot.values()],
    async pin(cid: string, meta: PinMeta) {
      assertReady();
      const record: PinRecord = { cid, meta };
      pinned.push(record);
      snapshot.set(cid, record);
    },
    async unpin(cid: string) {
      assertReady();
      unpinned.push(cid);
      snapshot.delete(cid);
    },
    async get(cid: string) {
      assertReady();
      return snapshot.get(cid);
    },
    async isPinned(cid: string) {
      assertReady();
      return snapshot.has(cid);
    },
    async *list() {
      assertReady();
      for (const record of snapshot.values()) yield record;
    },
    async peers() {
      return 1;
    },
  };

  const stored = new Map<string, Uint8Array>();
  const kubo: KuboClient = {
    async blockPut(bytes: Uint8Array, codec: string) {
      const code = codec === 'raw' ? 0x55 : dagCbor.code;
      const cid = CID.createV1(code, Digest.create(0x12, sha256(bytes))).toString();
      stored.set(cid, bytes);
      return cid;
    },
    async hasBlock(cid: string) {
      return stored.has(cid);
    },
    async stats() {
      return { repoSizeBytes: 0, availableBytes: 0 };
    },
  };

  const quota = availableQuotaLedger({
    perSignerMaxPins: 100,
    perSignerMaxSizeGb: 100,
    globalMaxSizeTb: 100,
  });
  return {
    ctx: {
      cluster,
      kubo,
      blocks,
      quota,
      takedowns: { isTakenDown: () => false, takenDownCids: () => [] },
      denyList: { isBlacklisted: () => false, isRetired: () => false },
      unfinished: { track: () => undefined },
    },
    cluster,
    quota,
  };
}

/**
 * 與 main.ts 相同的訂閱接線（`subscribeCheckpointReconcile`），另外記下收到的採納通知。
 * `settled` 在沒有執行中的 reconcile、也沒有排定的重試時 resolve。
 */
function wireSubscriber(
  node: LedgerNode,
  ctx: ReconcileCtx,
  retry: { retryBaseMs: number; retryMaxMs: number } = { retryBaseMs: 20, retryMaxMs: 100 },
): {
  settled: () => Promise<void>;
  adoptions: CheckpointAdoption[];
  completed: string[];
  stop: () => Promise<void>;
} {
  const adoptions: CheckpointAdoption[] = [];
  const completed: string[] = [];
  const unsub = node.onCheckpointAdopted((adoption) => adoptions.push(adoption));
  const subscription = subscribeCheckpointReconcile({
    node,
    ctx,
    retry,
    onReconciled: ({ cid }) => completed.push(cid),
  });
  return {
    settled: () => subscription.idle(),
    adoptions,
    completed,
    stop: async () => {
      unsub();
      await subscription.stop();
    },
  };
}

/** 只有定稿端具備的 reducer：每筆 ugc-maintenance 讓 totalBurned 加一。 */
const sourceOnlyRegistry: ApplierRegistry = {
  'ugc-maintenance': (state) => ({
    ...state,
    economy: {
      ...state.economy,
      totalBurned: state.economy.totalBurned + 1n,
    },
  }),
};

describe('e2e：帳本複寫 → 跨節點採納 → 自動 pin 全鏈', () => {
  it('產生端含 replica 未知 domain reducer，quorum-follow 仍採納 state 並 auto-pin 三件套', async () => {
    // 治理 trust root＝定稿端 peerId（N=1、quorum=1）；兩端以同一信任根算出同一個帳本位址。
    const signer: PeerId = await peerIdForLabel('fc-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('fc-finalizer', { trustRoot, registry: sourceOnlyRegistry });
    const app = await start('fc-app', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
    });
    expect(app.checkpointBootstrap()).toMatchObject({ kind: 'genesis' });

    // app 端以 main.ts 形態接上真 subscriber：沒有 checkpoint 被採納時不得對 cluster 下任何 pin。
    const { ctx, cluster } = stubPinningCtx(createBlockAccess(app.ipfs));
    const subscription = wireSubscriber(app, ctx);

    // 定稿端寫入一筆合法事件並等它複寫到 app（確認 mesh 已通、app 具備 fold checkpoint 所需條目）。
    await appendTestEvent(finalizer, signer);
    const heads = await headsOf(finalizer);
    await expect.poll(() => headsOf(app), { timeout: 30_000 }).toEqual(heads);
    await subscription.settled();
    expect(cluster.pinned, '採納前不得誤觸 pin').toHaveLength(0);

    // 定稿端定稿 → 定稿公告經 OrbitDB 複寫 → app 跑 vendored 採納路徑。
    const checkpointCid = await finalizeTestCheckpoint(finalizer);
    await expect.poll(() => subscription.completed, { timeout: 30_000 }).toEqual([checkpointCid]);
    await subscription.settled();
    await subscription.stop();

    // app 端帳本確已採納此 checkpoint（跨節點採納閘真的通過，非僅訂閱旁路）。
    const latest = await app.ledger.getLatestCheckpoint();
    expect(latest.ok ? latest.value : null).toBe(checkpointCid);
    expect((await app.ledger.getDerivedState()).economy.totalBurned).toBe(1n);

    // Cluster 現況正是 checkpoint、derived-state、signer-set 三件套、全 source=auto、無 unpin。
    expect(subscription.adoptions.map(({ cid }) => cid)).toEqual([checkpointCid]);
    expect(currentCids(cluster)).toEqual(bundleCids(subscription.adoptions[0]!));
    expect(new Set(cluster.current().map((record) => record.meta.source))).toEqual(
      new Set(['auto']),
    );
    expect(cluster.unpinned).toHaveLength(0);
  }, 60_000);

  it('全新資料的 app 以簽章鏈啟動、追上檢查點之後的條目並 auto-pin；再回答另一個全新節點的同步查詢', async () => {
    const clock = createTestClock();
    const signer: PeerId = await peerIdForLabel('sc-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('sc-finalizer', {
      trustRoot,
      clock,
      registry: sourceOnlyRegistry,
    });
    const address = finalizer.ledger.ledgerAddress;
    await appendTestEvent(finalizer, signer, 'covered by the checkpoint');
    const checkpointCid = await finalizeTestCheckpoint(finalizer);
    // 檢查點之後再寫入一筆：app 啟動後要補上它。
    await appendTestEvent(finalizer, signer, 'after the checkpoint');
    const heads = await headsOf(finalizer);

    const app = await start('sc-app', {
      trustRoot,
      ledgerDbAddress: address,
      dial: [finalizer],
      clock,
    });
    expect(app.checkpointBootstrap()).toMatchObject({
      kind: 'checkpoint',
      latest: checkpointCid,
      generations: 1,
    });

    // subscriber 在節點啟動完成後才接上：啟動期間取得的最新檢查點同樣觸發 reconcile。
    const { ctx, cluster } = stubPinningCtx(createBlockAccess(app.ipfs));
    const subscription = wireSubscriber(app, ctx);
    await expect.poll(() => subscription.completed, { timeout: 30_000 }).toEqual([checkpointCid]);
    await subscription.settled();
    expect(subscription.adoptions.map(({ cid }) => cid)).toEqual([checkpointCid]);
    expect(currentCids(cluster)).toEqual(bundleCids(subscription.adoptions[0]!));
    expect(new Set(cluster.current().map((record) => record.meta.source))).toEqual(
      new Set(['auto']),
    );

    // 追上檢查點之後的條目；採納的狀態來自檢查點（app 沒有定稿端的 reducer）。
    await expect.poll(() => headsOf(app), { timeout: 30_000 }).toEqual(heads);
    expect((await app.ledger.getDerivedState()).economy.totalBurned).toBe(1n);

    // 另一個全新節點只連到 app：由 app 擔任檢查點同步協定的回應端。
    const second = await start('sc-second', {
      trustRoot,
      ledgerDbAddress: address,
      dial: [app],
      clock,
    });
    // 起點的查詢只問了 app 一個來源。
    expect(second.checkpointBootstrap()).toMatchObject({
      kind: 'checkpoint',
      latest: checkpointCid,
      report: { asked: [app.libp2p.peerId.toString()] },
    });

    // 定稿端再定稿一代：app 照常經帳本複寫採納並 pin 新一代的三件套。
    clock.advanceHours(25);
    const next = await finalizeTestCheckpoint(finalizer);
    await expect
      .poll(() => subscription.adoptions.map(({ cid }) => cid), { timeout: 30_000 })
      .toEqual([checkpointCid, next]);
    await expect
      .poll(() => subscription.completed, { timeout: 30_000 })
      .toEqual([checkpointCid, next]);
    await subscription.settled();
    await subscription.stop();
    expect(currentCids(cluster)).toEqual(bundleCids(...subscription.adoptions));
    expect(cluster.unpinned).toHaveLength(0);
  }, 120_000);
});

describe('e2e：重新啟動到較新一代後的自動 pin', () => {
  it('app 重新啟動到定稿端較新的一代：新一代的三件套被 pin、採納通知各一次', async () => {
    const clock = createTestClock();
    const signer: PeerId = await peerIdForLabel('rg-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('rg-finalizer', { trustRoot, clock });
    await appendTestEvent(finalizer, signer, 'covered by the first checkpoint');
    const first = await finalizeTestCheckpoint(finalizer);

    const app = await start('rg-app', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
      clock,
    });
    const { ctx, cluster, quota } = stubPinningCtx(createBlockAccess(app.ipfs));
    const subscription = wireSubscriber(app, ctx);
    await expect.poll(() => subscription.completed, { timeout: 30_000 }).toEqual([first]);
    await subscription.settled();
    expect(currentCids(cluster)).toEqual(bundleCids(subscription.adoptions[0]!));

    // 中斷連線後定稿端再定稿一代：app 沒有經帳本複寫收到這一代。
    await app.libp2p.hangUp(finalizer.libp2p.peerId);
    await expect.poll(() => app.libp2p.getConnections().length).toBe(0);
    clock.advanceHours(25);
    await appendTestEvent(finalizer, signer, 'covered by the second checkpoint');
    const second = await finalizeTestCheckpoint(finalizer);
    const before = await app.ledger.getLatestCheckpoint();
    expect(before.ok ? before.value : null).toBe(first);

    await expect(app.rebaseToNewerCheckpoint()).resolves.toMatchObject({
      kind: 'rebased',
      from: first,
      latest: second,
    });
    await subscription.settled();
    expect(subscription.adoptions.map(({ cid }) => cid)).toEqual([first, second]);
    expect(subscription.completed).toEqual([first, second]);
    expect(currentCids(cluster)).toEqual(bundleCids(...subscription.adoptions));
    const latest = await app.ledger.getLatestCheckpoint();
    expect(latest.ok ? latest.value : null).toBe(second);
    const pinsAfterSecond = cluster.current();
    const quotaAfterSecond = quota.snapshot();

    // 來源沒有更新的一代時再要求一次：帳本重新開啟，沒有新的通知，Cluster 現況與配額不變。
    await expect(app.rebaseToNewerCheckpoint()).resolves.toMatchObject({ kind: 'current' });
    await subscription.settled();
    await subscription.stop();
    expect(subscription.adoptions.map(({ cid }) => cid)).toEqual([first, second]);
    expect(subscription.completed).toEqual([first, second]);
    expect(cluster.current()).toEqual(pinsAfterSecond);
    expect(quota.snapshot()).toEqual(quotaAfterSecond);
    expect(cluster.unpinned).toHaveLength(0);
  }, 120_000);
});

describe('e2e：reconcile 未完成時的重試', () => {
  it('app 啟動時 Cluster 尚未就緒：補通知的那一代持續重試，Cluster 就緒後三件套被 pin，Cluster 現況與配額都和一次成功相同', async () => {
    const signer: PeerId = await peerIdForLabel('rt-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('rt-finalizer', { trustRoot });
    await appendTestEvent(finalizer, signer, 'covered by the checkpoint');
    const checkpointCid = await finalizeTestCheckpoint(finalizer);

    const app = await start('rt-app', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
    });
    const { ctx, cluster, quota } = stubPinningCtx(createBlockAccess(app.ipfs));
    cluster.ready = false;
    const subscription = wireSubscriber(app, ctx);
    // 至少重試過兩輪（每一輪對三件套各呼叫一次 pin，再列一次現況）。
    await expect.poll(() => cluster.refused, { timeout: 30_000 }).toBeGreaterThanOrEqual(8);
    expect(cluster.current()).toEqual([]);
    expect(subscription.completed).toEqual([]);
    expect(subscription.adoptions.map(({ cid }) => cid)).toEqual([checkpointCid]);

    cluster.ready = true;
    await expect.poll(() => subscription.completed, { timeout: 30_000 }).toEqual([checkpointCid]);
    await subscription.settled();
    await subscription.stop();
    // 採納通知仍只有一次：重試由訂閱端負責。
    expect(subscription.adoptions).toHaveLength(1);
    expect(subscription.completed).toEqual([checkpointCid]);

    // 對照：同一代在一組隨時就緒的替身上只 reconcile 一次。
    const adoption = subscription.adoptions[0]!;
    const once = stubPinningCtx(createBlockAccess(app.ipfs));
    const report = await reconcileCheckpoint(
      once.ctx,
      { ...adoption.checkpoint, cid: adoption.cid },
      await app.ledger.getDerivedState(),
    );
    expect(report.warnings).toEqual([]);
    expect(currentCids(once.cluster)).toEqual(bundleCids(adoption));
    expect(currentCids(cluster)).toEqual(currentCids(once.cluster));
    expect(quota.snapshot()).toEqual(once.quota.snapshot());
    expect(cluster.unpinned).toHaveLength(0);
  }, 90_000);
});

describe('e2e：ws bootstrap 可達性', () => {
  it('app 節點 ws listener 可被另一節點以 websockets transport 撥通並建立連線', async () => {
    const appPrivateKey = await libp2pPrivateKeyFromSeed(seedFor('ws-app'));
    const app = await startLedgerNode({
      dataDir: createTestDataDir('ws-app'),
      privateKey: appPrivateKey,
      listen: ['/ip4/127.0.0.1/tcp/0/ws'],
      bootstrap: [],
      relayEnabled: false,
      trustRoot: testTrustRoot([await peerIdForLabel('ws-app')]),
      checkpointStartupScanTimeoutMs: 500,
    });
    nodes.push(app);

    const wsAddress = app.libp2p
      .getMultiaddrs()
      .map((address) => address.toString())
      .find((address) => address.includes('/ws'));
    expect(wsAddress, 'app 節點應公告一個 ws multiaddr').toBeDefined();

    const clientPrivateKey = await libp2pPrivateKeyFromSeed(seedFor('ws-client'));
    const client = await startLedgerNode({
      dataDir: createTestDataDir('ws-client'),
      privateKey: clientPrivateKey,
      listen: [],
      bootstrap: [],
      relayEnabled: false,
      trustRoot: testTrustRoot([await peerIdForLabel('ws-client')]),
      checkpointStartupScanTimeoutMs: 500,
    });
    nodes.push(client);

    await client.libp2p.dial(app.libp2p.getMultiaddrs()[0]!, {
      signal: AbortSignal.timeout(15_000),
    });

    const appPeerId = app.libp2p.peerId.toString();
    await expect
      .poll(
        () => client.libp2p.getConnections().some((c) => c.remotePeer.toString() === appPeerId),
        {
          timeout: 15_000,
        },
      )
      .toBe(true);
    const clientPeerId = client.libp2p.peerId.toString();
    expect(app.libp2p.getConnections().some((c) => c.remotePeer.toString() === clientPeerId)).toBe(
      true,
    );
  }, 45_000);
});

describe('e2e：檢查點授權來自信任根的治理簽署者', () => {
  it('不是治理簽署者的節點不能提案檢查點，cluster 無任何 pin', async () => {
    const signer: PeerId = await peerIdForLabel('ns-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await start('ns-finalizer', { trustRoot });
    const app = await start('ns-app', {
      trustRoot,
      ledgerDbAddress: finalizer.ledger.ledgerAddress,
      dial: [finalizer],
    });
    const { ctx, cluster } = stubPinningCtx(createBlockAccess(app.ipfs));
    const subscription = wireSubscriber(app, ctx);

    await appendTestEvent(finalizer, signer);
    const heads = await headsOf(finalizer);
    await expect.poll(() => headsOf(app), { timeout: 30_000 }).toEqual(heads);

    // 啟動期的檢查點對帳完成後，提案在授權檢查被擋下。
    await expect
      .poll(
        async () => {
          const proposed = await app.ledger.proposeCheckpoint();
          return proposed.ok ? 'proposed' : proposed.error.message;
        },
        { timeout: 20_000 },
      )
      .toContain('非治理 signer');

    await subscription.settled();
    await subscription.stop();
    expect((await app.ledger.getLatestCheckpoint()).ok).toBe(false);
    expect(cluster.pinned).toHaveLength(0);
    expect(cluster.unpinned).toHaveLength(0);
  }, 60_000);
});

describe('e2e：鏈重生後的帳本（世代 2）以來源檢查點證明為起算點', () => {
  it('app 以切點狀態開庫、採納新鏈的首個檢查點並 auto-pin 三件套；同步監督建議重新啟動時換到較新的一代，新一代的三件套被 pin', async () => {
    const clock = createTestClock();
    const signer: PeerId = await peerIdForLabel('rb2-finalizer');
    const reborn = await rebornLedgerFixture([signer], (base) => ({
      ...base,
      derivedAt: 1_700_000_000_000,
      reputation: { ...base.reputation, scores: new Map([[signer, 555]]) },
    }));
    // 新鏈的第一個節點：沒有任何來源，明示以證明的切點狀態起步。
    const finalizer = await start('rb2-finalizer', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      clock,
      checkpointBootstrap: {
        allowGenesisWithoutSource: true,
        timeoutMs: 600,
        maxMs: 2_000,
        retryMs: 100,
      },
    });

    // app：來源在線、還沒有檢查點，以切點狀態開庫。
    const app = await start('rb2-app', {
      trustRoot: reborn.trustRoot,
      ledgerDbAddress: reborn.address,
      reborn,
      dial: [finalizer],
      clock,
    });
    expect(app.checkpointBootstrap()).toMatchObject({ kind: 'genesis' });
    expect((await app.ledger.getDerivedState()).reputation.scores.get(signer)).toBe(555);
    const { ctx, cluster } = stubPinningCtx(createBlockAccess(app.ipfs));
    const subscription = wireSubscriber(app, ctx);
    await subscription.settled();
    // 還沒有檢查點：證明區塊不因屬於證明而被 pin。
    expect(currentCids(cluster)).toEqual([]);

    await appendTestEvent(finalizer, signer, 'covered by the first checkpoint');
    const first = await finalizeTestCheckpoint(finalizer);
    await expect.poll(() => subscription.completed, { timeout: 30_000 }).toEqual([first]);
    await subscription.settled();
    expect(subscription.adoptions[0]!.checkpoint.previous_checkpoint_cid).toBeNull();
    expect(currentCids(cluster)).toEqual(bundleCids(subscription.adoptions[0]!));

    // 中斷連線後定稿端再定稿一代：app 沒有經帳本複寫收到這一代。
    await app.libp2p.hangUp(finalizer.libp2p.peerId);
    await expect.poll(() => app.libp2p.getConnections().length).toBe(0);
    clock.advanceHours(25);
    await appendTestEvent(finalizer, signer, 'covered by the second checkpoint');
    const second = await finalizeTestCheckpoint(finalizer);
    const before = await app.ledger.getLatestCheckpoint();
    expect(before.ok ? before.value : null).toBe(first);

    // 與服務進入點相同的同步監督接線；同步狀態由測試指定為「建議重新啟動到較新一代」。
    const logged: string[] = [];
    const fatal: string[] = [];
    let rebased = 0;
    const supervisor = superviseLedgerSync({
      node: {
        resyncRequired: () => app.resyncRequired(),
        rebaseToNewerCheckpoint: () => app.rebaseToNewerCheckpoint(),
        syncStatus: () => {
          const status = app.syncStatus();
          return status === undefined
            ? undefined
            : {
                ...status,
                behind: {
                  generations: 1,
                  remoteLatest: second,
                  since: clock.now(),
                  authority: [signer],
                  reason: 'entries-unavailable' as const,
                  rebaseAdvised: true,
                },
              };
        },
      },
      onRebased: () => {
        rebased += 1;
      },
      exit: {
        shutdown: async () => undefined,
        exit: (code) => fatal.push(`exit ${code}`),
        log: (message) => fatal.push(message),
      },
      info: (message) => logged.push(message),
      intervalMs: 0,
    });
    await supervisor.tick();
    await supervisor.stop();
    expect(fatal).toEqual([]);
    expect(logged).toEqual(['[pinning] 帳本重新啟動到較新一代：rebased']);
    expect(rebased).toBe(1);

    await subscription.settled();
    expect(subscription.adoptions.map(({ cid }) => cid)).toEqual([first, second]);
    expect(subscription.completed).toEqual([first, second]);
    expect(currentCids(cluster)).toEqual(bundleCids(...subscription.adoptions));
    const latest = await app.ledger.getLatestCheckpoint();
    expect(latest.ok ? latest.value : null).toBe(second);
    // 換到較新一代之後信譽分數仍在：新一代的狀態承接切點狀態。
    expect((await app.ledger.getDerivedState()).reputation.scores.get(signer)).toBe(555);
    await subscription.stop();
  }, 120_000);
});
