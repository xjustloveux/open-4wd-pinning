import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PinMeta } from './cluster-client';
import { createClusterModel } from './cluster-model.test-support';
import { QuotaLedger } from './quota';
import { availableQuotaLedger } from './quota.test-support';
import { createUnfinishedPins } from './unfinished-pins';

const CID = 'work';
const LIMITS = { perSignerMaxPins: 10, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 };
const META: PinMeta = {
  category: 'part',
  source: 'api',
  signers: ['requester'],
  logicalSizeBytes: 10,
};

function fixture(quota: QuotaLedger = availableQuotaLedger(LIMITS)) {
  const cluster = createClusterModel();
  const unfinished = createUnfinishedPins({ cluster, quota });
  const write = (meta: PinMeta): void => void cluster.pins.set(CID, { cid: CID, meta });
  return { cluster, quota, unfinished, write };
}

const state = (f: ReturnType<typeof fixture>) => ({
  pinned: f.cluster.pins.has(CID),
  tracked: f.unfinished.isTracked(CID),
});

describe('createUnfinishedPins', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('帶等待確認標記的記錄：取消並移除登記，配額帳不可用時也一樣', async () => {
    for (const quota of [availableQuotaLedger(LIMITS), new QuotaLedger(LIMITS)]) {
      const f = fixture(quota);
      f.write({ ...META, unconfirmed: true });
      f.unfinished.track(CID);
      expect(await f.unfinished.retry()).toBe(0);
      expect(state(f)).toEqual({ pinned: false, tracked: false });
    }
  });

  it('Cluster 取消失敗：記警告並保留登記，下一次取消', async () => {
    const f = fixture();
    f.write({ ...META, unconfirmed: true });
    f.unfinished.track(CID);
    f.cluster.failUnpin(CID, 500);
    expect(await f.unfinished.retry()).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(state(f)).toEqual({ pinned: true, tracked: true });
    expect(await f.unfinished.retry()).toBe(0);
    expect(state(f)).toEqual({ pinned: false, tracked: false });
  });

  it('有進行中保留的 CID（等待確認中的 pin）：不讀取、不取消，保留登記', async () => {
    const f = fixture();
    f.write({ ...META, unconfirmed: true });
    f.unfinished.track(CID);
    const hold = f.quota.reserve({ cid: CID, logicalSizeBytes: 1, physicalSizeBytes: 1 });
    expect(await f.unfinished.retry()).toBe(1);
    expect(f.cluster.unpinCalls).toEqual([]);
    if (hold.allowed) f.quota.release(hold.reservationId);
    expect(await f.unfinished.retry()).toBe(0);
  });

  it('等候變更權的期間那次 pin 完成並入帳：不取消，移除登記', async () => {
    const f = fixture();
    f.write({ ...META, unconfirmed: true });
    f.unfinished.track(CID);
    const unlock = await f.quota.lockCid(CID);
    const retrying = f.unfinished.retry();
    f.write(META);
    f.quota.recordPin({ cid: CID, meta: META });
    unlock();
    expect(await retrying).toBe(0);
    expect(state(f)).toEqual({ pinned: true, tracked: false });
    expect(f.quota.hasPin(CID)).toBe(true);
  });

  it('沒有標記、未入帳的登記（確認之後的寫入已生效而回錯誤）：取消', async () => {
    const f = fixture();
    f.write(META);
    f.unfinished.track(CID);
    expect(await f.unfinished.retry()).toBe(0);
    expect(state(f)).toEqual({ pinned: false, tracked: false });
  });

  it('沒有標記而配額帳不可用：不取消，保留登記', async () => {
    const f = fixture(new QuotaLedger(LIMITS));
    f.write(META);
    f.unfinished.track(CID);
    expect(await f.unfinished.retry()).toBe(1);
    expect(state(f)).toEqual({ pinned: true, tracked: true });
  });

  it('Cluster 沒有記錄：移除登記與帳目，不送取消', async () => {
    const f = fixture();
    f.quota.recordPin({ cid: CID, meta: META });
    f.unfinished.track(CID);
    expect(await f.unfinished.retry()).toBe(0);
    expect([f.quota.hasPin(CID), f.cluster.unpinCalls]).toEqual([false, []]);
  });

  it('一筆查詢失敗不影響其他登記的取消', async () => {
    const f = fixture();
    f.write({ ...META, unconfirmed: true });
    f.cluster.pins.set('other', { cid: 'other', meta: { ...META, unconfirmed: true } });
    f.unfinished.track(CID);
    f.unfinished.track('other');
    f.cluster.failGet(CID);
    expect(await f.unfinished.retry()).toBe(1);
    expect([f.cluster.pins.has(CID), f.cluster.pins.has('other')]).toEqual([true, false]);
  });

  it('每筆新的登記通知一次，重複登記不通知', () => {
    const f = fixture();
    const listener = vi.fn();
    f.unfinished.onTracked(listener);
    f.unfinished.track(CID);
    f.unfinished.track(CID);
    f.unfinished.track('other');
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
