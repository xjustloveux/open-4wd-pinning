/**
 * 多位請求者保存同一件作品：真的管理 API、PinExecutor、DAG 搬運、DMCA 執行器與配額帳，加上 Cluster
 * pinset 與 Kubo repo 的記憶體模型。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../api';
import {
  createStubTakedowns,
  makeSigner,
  signedPin,
  signedUnpin,
  stubDeps,
  type TestSigner,
} from '../api/api.test-support';
import { emptyDerivedState } from '../core';
import { createDmcaLifecycleExecutor } from '../dmca';
import { createUnfinishedPins, QuotaLedger, type QuotaLimits } from '../pinning';
import { createClusterModel } from '../pinning/cluster-model.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import {
  contentBytes,
  contentDagOf,
  createKuboRepoModel,
  sourceOf,
  workOf,
} from '../subscriber/work.test-support';
import { createPinExecutor } from './pin-wiring';
import { createQuotaAccounting } from './quota-accounting';

const LIMITS: QuotaLimits = { perSignerMaxPins: 1, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 };
const WORK = workOf(1, contentDagOf(contentBytes(4_096)));
const NEXT_WORK = workOf(2, contentDagOf(contentBytes(2_048)));
const OK = { status: 200, body: { ok: true, cid: WORK.root } };
const NOT_AUTHORIZED = { status: 403, body: { error: 'NOT_AUTHORIZED' } };

const alice = makeSigner(11);
const bob = makeSigner(12);
const carol = makeSigner(13);

let closeApi: (() => Promise<void>) | undefined;

afterEach(async () => {
  await closeApi?.();
  closeApi = undefined;
  vi.restoreAllMocks();
});

/** 三位請求者以信譽取得授權，`operator` 是白名單成員。 */
async function harness(options: { pinTimeoutMs?: number } = {}) {
  const stubs = stubDeps();
  const cluster = createClusterModel();
  const kubo = createKuboRepoModel();
  const quota = availableQuotaLedger(LIMITS);
  const takedowns = createStubTakedowns();
  const executor = createPinExecutor({
    cluster,
    kubo,
    blocks: sourceOf(WORK, NEXT_WORK),
    currentState: emptyDerivedState,
  });
  const preparePin = vi.fn(executor.preparePin);
  const server = createApiServer({
    ...stubs,
    config: {
      ...stubs.config,
      pinTimeoutMs: options.pinTimeoutMs ?? 5_000,
      auth: { authorizedSigners: [stubs.whitelisted.peerId], reputationThreshold: 500 },
    },
    authDeps: { reputationOf: () => 500, isRepeatInfringer: () => false },
    cluster,
    kubo,
    quota,
    takedowns,
    pinExecutor: { ...executor, preparePin },
  });
  closeApi = () => server.close();
  const base = `http://127.0.0.1:${await server.ready}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as unknown };
  };
  return {
    operator: stubs.whitelisted,
    cluster,
    kubo,
    quota,
    takedowns,
    preparePin,
    pin: async (signer: TestSigner, work = WORK, sizeHintBytes = work.totalBytes) =>
      post('/pin', await signedPin(signer, work.root, { sizeHintBytes })),
    unpin: async (signer: TestSigner, cid = WORK.root) =>
      post('/unpin', await signedUnpin(signer, cid)),
    /** 請求者在配額帳上是否已用掉唯一的一筆額度。 */
    charged: (signer: TestSigner) =>
      quota.admit({
        cid: 'probe',
        signers: [signer.peerId],
        logicalSizeBytes: 1,
        physicalSizeBytes: 1,
      }).reason === 'signer-pins',
    signers: () => cluster.pins.get(WORK.root)?.meta.signers,
  };
}

describe('多位請求者保存同一件作品', () => {
  it('先請求的人取消後作品維持保存，最後一位取消才解除保存', async () => {
    const h = await harness();
    expect(await h.pin(alice)).toEqual(OK);
    expect(await h.pin(bob)).toEqual(OK);

    expect(await h.unpin(alice)).toEqual(OK);
    expect(h.cluster.pins.has(WORK.root)).toBe(true);
    expect(h.quota.hasRootBlock(WORK.root, WORK.content)).toBe(true);
    expect(await h.unpin(alice)).toEqual(NOT_AUTHORIZED);

    expect(await h.unpin(bob)).toEqual(OK);
    expect(h.cluster.pins.has(WORK.root)).toBe(false);
    expect(h.quota.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
  });

  it('加入時不搬運；各自計入一筆個人配額，provider 用量只計一次，取消後各自退回', async () => {
    const h = await harness();
    await h.pin(alice);
    const before = h.quota.snapshot();
    await h.pin(bob);
    expect(h.preparePin).toHaveBeenCalledTimes(1);
    expect(h.signers()).toEqual([alice.peerId, bob.peerId]);
    expect(h.quota.snapshot()).toEqual(before);
    expect([h.charged(alice), h.charged(bob), h.charged(carol)]).toEqual([true, true, false]);
    await h.unpin(alice);
    expect(h.quota.snapshot()).toEqual(before);
    expect([h.charged(alice), h.charged(bob)]).toEqual([false, true]);
  });

  it('個人配額已滿的請求者加入時回 507，不留請求', async () => {
    const h = await harness();
    await h.pin(alice);
    await h.pin(bob, NEXT_WORK);
    expect(await h.pin(bob)).toEqual({
      status: 507,
      body: { error: 'QUOTA_EXCEEDED', reason: 'signer-pins' },
    });
    expect(h.signers()).toEqual([alice.peerId]);
    expect(h.quota.hasReservation(WORK.root)).toBe(false);
  });

  it('作品大於簽章的 sizeHintBytes 時加入回 413，不留請求', async () => {
    const h = await harness();
    await h.pin(alice);
    expect(await h.pin(bob, WORK, WORK.totalBytes - 1)).toEqual({
      status: 413,
      body: { error: 'PIN_LIMIT_EXCEEDED' },
    });
    expect(h.signers()).toEqual([alice.peerId]);
  });

  it('不在請求者集合的人取消回 NOT_AUTHORIZED；白名單成員取消整件', async () => {
    const h = await harness();
    await h.pin(alice);
    await h.pin(bob);
    expect(await h.unpin(carol)).toEqual(NOT_AUTHORIZED);
    expect(h.signers()).toEqual([alice.peerId, bob.peerId]);
    expect(await h.unpin(h.operator)).toEqual(OK);
    expect(h.cluster.pins.has(WORK.root)).toBe(false);
    expect([h.charged(alice), h.charged(bob)]).toEqual([false, false]);
  });

  it('由 Cluster 重建的配額帳與逐筆入帳相同', async () => {
    const h = await harness();
    await h.pin(alice);
    await h.pin(bob);
    const rebuilt = new QuotaLedger(LIMITS);
    const accounting = createQuotaAccounting({
      cluster: h.cluster,
      kubo: h.kubo,
      quota: rebuilt,
      unfinished: createUnfinishedPins({ cluster: h.cluster, quota: rebuilt }),
    });
    await expect(accounting.ensureAvailable()).resolves.toEqual({ ok: true, rebuiltPins: 1 });
    expect(rebuilt.snapshot()).toEqual(h.quota.snapshot());
    for (const [signer, reason] of [
      [alice, 'signer-pins'],
      [bob, 'signer-pins'],
      [carol, undefined],
    ] as const) {
      expect(
        rebuilt.admit({
          cid: 'probe',
          signers: [signer.peerId],
          logicalSizeBytes: 1,
          physicalSizeBytes: 1,
        }).reason,
      ).toBe(reason);
    }
  });

  it('DMCA 下架取消整件，恢復時放回全部請求者', async () => {
    const h = await harness();
    await h.pin(alice);
    await h.pin(bob);
    const executor = createDmcaLifecycleExecutor({
      cluster: h.cluster,
      kubo: h.kubo,
      quota: h.quota,
      currentState: emptyDerivedState,
      unfinished: createUnfinishedPins(h),
    });
    const [saved] = await executor.pinsOfContents([WORK.content]);
    expect(saved?.uploader).toBe(alice.peerId);
    await executor.unpin([WORK.content], [WORK.root]);
    expect(h.cluster.pins.has(WORK.root)).toBe(false);
    expect([h.charged(alice), h.charged(bob)]).toEqual([false, false]);

    await expect(executor.restore(WORK.root, saved!.metadata!, () => false)).resolves.toEqual({
      kind: 'restored',
      outcome: 'repinned',
    });
    expect(h.signers()).toEqual([alice.peerId, bob.peerId]);
    expect([h.charged(alice), h.charged(bob)]).toEqual([true, true]);
  });
});

describe('同一件作品的併發請求', () => {
  it('兩人同時加入：兩筆請求都留下', async () => {
    const h = await harness();
    await h.pin(alice);
    const held = h.cluster.holdPin(WORK.root, 'on-resolve');
    const first = h.pin(bob);
    await held.sent;
    const second = h.pin(carol);
    held.release();
    const results = await Promise.all([first, second]);
    expect(results[0]).toEqual(OK);
    // 前一筆還在寫入時送達的請求以 in-flight 拒絕，重送即加入。
    if (results[1]!.status !== 200) {
      expect(results[1]).toEqual({
        status: 507,
        body: { error: 'QUOTA_EXCEEDED', reason: 'in-flight' },
      });
      expect(await h.pin(carol)).toEqual(OK);
    }
    expect(h.signers()).toEqual([alice.peerId, bob.peerId, carol.peerId]);
  });

  it('一人加入的寫入期間另一人取消：留下加入的人', async () => {
    const h = await harness();
    await h.pin(alice);
    const held = h.cluster.holdPin(WORK.root, 'on-resolve');
    const joining = h.pin(bob);
    await held.sent;
    const leaving = h.unpin(alice);
    held.release();
    expect(await joining).toEqual(OK);
    expect(await leaving).toEqual(OK);
    expect(h.signers()).toEqual([bob.peerId]);
    expect([h.charged(alice), h.charged(bob)]).toEqual([false, true]);
  });

  it('最後一位取消的期間有新請求：新請求在取消之後完整保存', async () => {
    const h = await harness();
    await h.pin(alice);
    const held = h.cluster.holdUnpin(WORK.root);
    const leaving = h.unpin(alice);
    await held.sent;
    const arriving = h.pin(bob);
    held.release();
    expect(await leaving).toEqual(OK);
    expect(await arriving).toEqual(OK);
    expect(h.signers()).toEqual([bob.peerId]);
    expect(h.quota.hasRootBlock(WORK.root, WORK.content)).toBe(true);
    expect([h.charged(alice), h.charged(bob)]).toEqual([false, true]);
  });

  it('兩位請求者同時取消：兩筆都取消，作品解除保存', async () => {
    const h = await harness();
    await h.pin(alice);
    await h.pin(bob);
    const held = h.cluster.holdPin(WORK.root, 'on-resolve');
    const first = h.unpin(alice);
    await held.sent;
    const second = h.unpin(bob);
    held.release();
    expect(await Promise.all([first, second])).toEqual([OK, OK]);
    expect(h.cluster.pins.has(WORK.root)).toBe(false);
    expect(h.quota.snapshot().totalPins).toBe(0);
  });

  it('取消等候變更權的期間自己已不在請求者集合：回 NOT_AUTHORIZED，記錄不變', async () => {
    const h = await harness();
    await h.pin(alice);
    await h.pin(bob);
    const unlock = await h.quota.lockCid(WORK.root);
    const lockCid = vi.spyOn(h.quota, 'lockCid');
    const leaving = h.unpin(alice);
    await vi.waitFor(() => expect(lockCid).toHaveBeenCalledOnce());
    const { cid, meta } = h.cluster.pins.get(WORK.root)!;
    h.cluster.pins.set(cid, { cid, meta: { ...meta, signers: [bob.peerId] } });
    const writes = h.cluster.pinCalls.length;
    unlock();
    expect(await leaving).toEqual(NOT_AUTHORIZED);
    expect(h.signers()).toEqual([bob.peerId]);
    expect(h.cluster.pinCalls).toHaveLength(writes);
  });

  it('加入的寫入逾時：回 504，配額帳依 Cluster 的記錄同步，重送回 200', async () => {
    const h = await harness({ pinTimeoutMs: 30 });
    await h.pin(alice);
    const held = h.cluster.holdPin(WORK.root, 'on-resolve');
    expect(await h.pin(bob)).toEqual({ status: 504, body: { error: 'PIN_TIMEOUT' } });
    held.release();
    await vi.waitFor(() => expect(h.quota.hasReservation(WORK.root)).toBe(false));
    expect(h.signers()).toEqual([alice.peerId, bob.peerId]);
    expect(h.charged(bob)).toBe(true);
    expect(await h.pin(bob)).toEqual(OK);
    expect(h.signers()).toEqual([alice.peerId, bob.peerId]);
  });

  it('取消的寫入逾時：回 504，配額帳依 Cluster 的記錄同步', async () => {
    const h = await harness({ pinTimeoutMs: 30 });
    await h.pin(alice);
    await h.pin(bob);
    const held = h.cluster.holdPin(WORK.root, 'on-resolve');
    expect(await h.unpin(alice)).toEqual({ status: 504, body: { error: 'PIN_TIMEOUT' } });
    held.release();
    await vi.waitFor(() => expect(h.charged(alice)).toBe(false));
    expect(h.signers()).toEqual([bob.peerId]);
    expect(h.charged(bob)).toBe(true);
  });

  it('加入的寫入期間內容進入下架期間：回 DMCA_TAKEN_DOWN，記錄回到加入前的請求者', async () => {
    const h = await harness();
    await h.pin(alice);
    const held = h.cluster.holdPin(WORK.root, 'on-resolve');
    const joining = h.pin(bob);
    await held.sent;
    h.takedowns.cids.add(WORK.content);
    held.release();
    expect(await joining).toEqual({ status: 403, body: { error: 'DMCA_TAKEN_DOWN' } });
    expect(h.signers()).toEqual([alice.peerId]);
    expect(h.charged(bob)).toBe(false);
  });
});
