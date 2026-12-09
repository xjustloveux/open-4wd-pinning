import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PinMeta } from '../pinning';
import { createClusterModel, type ClusterModel } from '../pinning/cluster-model.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import type { QuotaLedger } from '../pinning';
import { canonicalTestCid } from '../scripts/cid-spellings.test-support';
import { createStubTakedowns, type StubTakedowns } from './api.test-support';
import { DMCA_TAKEN_DOWN, runPinFlow, type PinFlowDeps, type PinFlowRequest } from './pin-flow';
import type { PinExecutor } from './server';

const SIZE = 1024;
const SIGNER = 'signer-sample-a';
const OTHER = 'signer-sample-b';
const blockOf = (cid: string): string => `block:${cid}`;

interface Fixture {
  readonly cluster: ClusterModel;
  readonly quota: QuotaLedger;
  readonly takedowns: StubTakedowns;
  readonly blacklist: Set<string>;
  readonly prepareCalls: string[];
  readonly reserveCalls: string[];
  readonly getCalls: string[];
  readonly deps: PinFlowDeps;
}

function fixture(): Fixture {
  const cluster = createClusterModel();
  const quota = availableQuotaLedger({
    perSignerMaxPins: 10,
    perSignerMaxSizeGb: 1,
    globalMaxSizeTb: 1,
  });
  const takedowns = createStubTakedowns();
  const blacklist = new Set<string>();
  const prepareCalls: string[] = [];
  const reserveCalls: string[] = [];
  const getCalls: string[] = [];
  const pinExecutor: PinExecutor = {
    async preparePin({ cid }) {
      prepareCalls.push(cid);
      return { logicalSizeBytes: SIZE, blocks: [{ cid: blockOf(cid), sizeBytes: SIZE }] };
    },
    async unpin() {
      throw new Error('pin 流程不呼叫 PinExecutor.unpin');
    },
  };
  const deps: PinFlowDeps = {
    quota: {
      admit: (input) => quota.admit(input),
      reserve: (input) => {
        reserveCalls.push(input.cid);
        return quota.reserve(input);
      },
      recheck: (id, input) => quota.recheck(id, input),
      release: (id) => quota.release(id),
      commit: (id, rec, blocks) => quota.commit(id, rec, blocks),
      recordPin: (rec, blocks) => quota.recordPin(rec, blocks),
      recordUnpin: (cid) => quota.recordUnpin(cid),
      hasRootBlock: (root, block) => quota.hasRootBlock(root, block),
    },
    cluster: {
      ...cluster,
      get: async (cid) => {
        getCalls.push(cid);
        return cluster.get(cid);
      },
    },
    denyList: { isBlacklisted: (cid) => blacklist.has(cid) },
    takedowns,
    pinExecutor,
    pinTimeoutMs: 5_000,
  };
  return { cluster, quota, takedowns, blacklist, prepareCalls, reserveCalls, getCalls, deps };
}

const request = (cid: string, signer = SIGNER, category = 'part'): PinFlowRequest => ({
  signer,
  cid,
  category,
  sizeHintBytes: SIZE,
});

const TAKEN_DOWN = { status: 403, body: { error: DMCA_TAKEN_DOWN } };

function seed(f: Fixture, cid: string, signer = SIGNER): void {
  const meta: PinMeta = {
    category: 'part',
    signer,
    source: 'api',
    logicalSizeBytes: SIZE,
    physicalSizeBytes: SIZE,
  };
  f.cluster.pins.set(cid, { cid, meta });
  f.quota.recordPin({ cid, meta }, [{ cid: blockOf(cid), sizeBytes: SIZE }]);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runPinFlow', () => {
  it('一般 CID 照常 pin 並入帳', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow plain');
    expect(await runPinFlow(f.deps, request(cid))).toEqual({
      status: 200,
      body: { ok: true, cid },
    });
    expect(f.cluster.pins.get(cid)?.meta).toMatchObject({ signer: SIGNER, source: 'api' });
    expect(f.quota.hasRootBlock(cid, blockOf(cid))).toBe(true);
  });

  it('DMCA 下架期間的 CID：任何 signer、任何 category 都回 403 DMCA_TAKEN_DOWN，下游不被呼叫', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow taken down');
    f.takedowns.cids.add(cid);
    for (const [signer, category] of [
      [SIGNER, 'part'],
      [OTHER, 'track'],
      [OTHER, 'audio'],
    ] as const) {
      expect(await runPinFlow(f.deps, request(cid, signer, category))).toEqual(TAKEN_DOWN);
    }
    expect(f.getCalls).toEqual([]);
    expect(f.reserveCalls).toEqual([]);
    expect(f.prepareCalls).toEqual([]);
    expect(f.cluster.pinCalls).toEqual([]);
    expect(f.quota.snapshot().totalPins).toBe(0);
  });

  it('同時在 CID 黑名單與 DMCA 下架期間時回 BLACKLISTED', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow both lists');
    f.takedowns.cids.add(cid);
    f.blacklist.add(cid);
    expect(await runPinFlow(f.deps, request(cid))).toEqual({
      status: 403,
      body: { error: 'BLACKLISTED' },
    });
  });

  it('cluster.pin 完成時 CID 已在下架期間：取消這次的 pin、不入帳、釋放保留', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow recheck');
    seed(f, cid);
    const held = f.cluster.holdPin(cid, 'on-resolve');
    const pending = runPinFlow(f.deps, request(cid));
    await held.sent;
    f.takedowns.cids.add(cid);
    held.release();

    expect(await pending).toEqual(TAKEN_DOWN);
    expect(f.cluster.pins.has(cid)).toBe(false);
    expect(f.quota.snapshot().totalPins).toBe(0);
    const probe = f.quota.reserve({ cid, logicalSizeBytes: 1, physicalSizeBytes: 1 });
    expect(probe.allowed).toBe(true);
  });

  it.each(['on-send', 'on-resolve'] as const)(
    '複查命中（Cluster 處理順序 %s）：quota.commit 一次都不被呼叫',
    async (applyPin) => {
      const f = fixture();
      const cid = canonicalTestCid(`flow recheck no commit ${applyPin}`);
      const commit = vi.fn(f.deps.quota.commit);
      const deps: PinFlowDeps = { ...f.deps, quota: { ...f.deps.quota, commit } };
      const held = f.cluster.holdPin(cid, applyPin);
      const pending = runPinFlow(deps, request(cid));
      await held.sent;
      f.takedowns.cids.add(cid);
      held.release();

      expect(await pending).toEqual(TAKEN_DOWN);
      expect(commit).not.toHaveBeenCalled();
      expect(f.cluster.pins.has(cid)).toBe(false);
    },
  );

  it('複查未命中時 quota.commit 恰好呼叫一次', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow recheck clear commit');
    const commit = vi.fn(f.deps.quota.commit);
    const deps: PinFlowDeps = { ...f.deps, quota: { ...f.deps.quota, commit } };
    expect((await runPinFlow(deps, request(cid))).status).toBe(200);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('複查命中時 CID 不在 pinset：視為已取消，回 DMCA_TAKEN_DOWN', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow recheck absent');
    const held = f.cluster.holdPin(cid, 'on-send');
    const pending = runPinFlow(f.deps, request(cid));
    await held.sent;
    f.takedowns.cids.add(cid);
    f.cluster.pins.delete(cid);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    held.release();

    expect(await pending).toEqual(TAKEN_DOWN);
    expect(warn).not.toHaveBeenCalled();
    expect(f.quota.snapshot().totalPins).toBe(0);
  });

  it('複查命中而 Cluster 取消失敗：仍回 DMCA_TAKEN_DOWN、配額帳沒有該 CID、記警告', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow recheck cancel fails');
    const held = f.cluster.holdPin(cid, 'on-send');
    const pending = runPinFlow(f.deps, request(cid));
    await held.sent;
    f.takedowns.cids.add(cid);
    f.cluster.failUnpin(cid, 500);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    held.release();

    expect(await pending).toEqual(TAKEN_DOWN);
    expect(f.quota.snapshot().totalPins).toBe(0);
    expect(f.cluster.pins.has(cid)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
