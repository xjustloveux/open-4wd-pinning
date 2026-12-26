import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PinRecord } from './cluster-client';
import { createClusterModel } from './cluster-model.test-support';
import { availableQuotaLedger } from './quota.test-support';
import { readRecordInSync, settleFailedPin, syncRecordAccounting } from './record-sync';
import { createUnfinishedPins } from './unfinished-pins';

const CID = 'work';
const recordOf = (...signers: string[]): PinRecord => ({
  cid: CID,
  meta: { category: 'part', source: 'api', signers, logicalSizeBytes: 10 },
});

/** Cluster 上沒有記錄、配額帳以 `s1` 入帳的狀態；個人上限一件。 */
function fixture() {
  const cluster = createClusterModel();
  const quota = availableQuotaLedger({
    perSignerMaxPins: 1,
    perSignerMaxSizeGb: 1,
    globalMaxSizeTb: 1,
  });
  quota.recordPin(recordOf('s1'), [{ cid: 'block', sizeBytes: 10 }]);
  const hasRoom = (signer: string): boolean =>
    quota.admit({ cid: 'next', signers: [signer], logicalSizeBytes: 1, physicalSizeBytes: 1 })
      .allowed;
  const unfinished = createUnfinishedPins({ cluster, quota });
  return { cluster, quota, unfinished, hasRoom };
}

describe('syncRecordAccounting', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Cluster 有記錄時帳目換成記錄的請求者，區塊沿用', async () => {
    const f = fixture();
    f.cluster.pins.set(CID, recordOf('s2'));
    await syncRecordAccounting(f, CID);
    expect([f.hasRoom('s1'), f.hasRoom('s2')]).toEqual([true, false]);
    expect(f.quota.hasRootBlock(CID, 'block')).toBe(true);
  });

  it('Cluster 沒有記錄時移除帳目', async () => {
    const f = fixture();
    await syncRecordAccounting(f, CID);
    expect(f.quota.hasPin(CID)).toBe(false);
  });

  it('讀不到 Cluster 時記警告，帳目不動', async () => {
    const f = fixture();
    f.cluster.failGet(CID);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await syncRecordAccounting(f, CID);
    expect(warn).toHaveBeenCalledTimes(1);
    expect([f.quota.hasPin(CID), f.hasRoom('s1')]).toEqual([true, false]);
  });
});

describe('readRecordInSync', () => {
  it('Cluster 有記錄：回傳記錄，帳目換成記錄的請求者，區塊沿用', async () => {
    const f = fixture();
    f.cluster.pins.set(CID, recordOf('s2'));
    expect(await readRecordInSync(f, CID)).toEqual(recordOf('s2'));
    expect([f.hasRoom('s1'), f.hasRoom('s2')]).toEqual([true, false]);
    expect(f.quota.hasRootBlock(CID, 'block')).toBe(true);
  });

  it('記錄的請求者已用滿個人配額：照樣入帳，他的用量超過上限', async () => {
    const f = fixture();
    f.quota.recordPin({ ...recordOf('s2'), cid: 'other' }, [{ cid: 'other', sizeBytes: 10 }]);
    f.cluster.pins.set(CID, recordOf('s1', 's2'));
    await readRecordInSync(f, CID);
    f.quota.recordUnpin('other');
    expect([f.hasRoom('s1'), f.hasRoom('s2')]).toEqual([false, false]);
  });

  it('Cluster 有記錄而有進行中的保留：帳目不動', async () => {
    const f = fixture();
    f.cluster.pins.set(CID, recordOf('s2'));
    expect(f.quota.holdCid(CID).allowed).toBe(true);
    await readRecordInSync(f, CID);
    expect([f.hasRoom('s1'), f.hasRoom('s2')]).toEqual([false, true]);
  });

  it('Cluster 的記錄等待確認：回傳記錄，帳目不動', async () => {
    const f = fixture();
    const { meta } = recordOf('s2');
    f.cluster.pins.set(CID, { cid: CID, meta: { ...meta, unconfirmed: true } });
    expect((await readRecordInSync(f, CID))?.meta.unconfirmed).toBe(true);
    expect([f.hasRoom('s1'), f.hasRoom('s2')]).toEqual([false, true]);
  });

  it('Cluster 有記錄而沒有入帳：不入帳', async () => {
    const f = fixture();
    f.quota.recordUnpin(CID);
    f.cluster.pins.set(CID, recordOf('s2'));
    await readRecordInSync(f, CID);
    expect([f.quota.hasPin(CID), f.hasRoom('s2')]).toEqual([false, true]);
  });

  it('Cluster 沒有記錄：移除帳目', async () => {
    const f = fixture();
    expect(await readRecordInSync(f, CID)).toBeUndefined();
    expect([f.quota.hasPin(CID), f.hasRoom('s1')]).toEqual([false, true]);
  });

  it('Cluster 沒有記錄而有進行中的保留：帳目不動', async () => {
    const f = fixture();
    expect(f.quota.holdCid(CID).allowed).toBe(true);
    expect(await readRecordInSync(f, CID)).toBeUndefined();
    expect(f.quota.hasPin(CID)).toBe(true);
  });

  it('讀不到 Cluster：拋出，帳目不動', async () => {
    const f = fixture();
    f.cluster.failGet(CID);
    await expect(readRecordInSync(f, CID)).rejects.toThrow('model lookup unavailable');
    expect(f.quota.hasPin(CID)).toBe(true);
  });
});

describe('settleFailedPin', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('這次新建的記錄：取消並移除帳目', async () => {
    const f = fixture();
    f.cluster.pins.set(CID, recordOf('s1'));
    await settleFailedPin(f, CID, false);
    expect([f.cluster.pins.has(CID), f.quota.hasPin(CID)]).toEqual([false, false]);
    expect(f.unfinished.isTracked(CID)).toBe(false);
  });

  it('這次新建的記錄取消失敗：記警告，帳目不動，登記為等待取消', async () => {
    const f = fixture();
    f.cluster.pins.set(CID, recordOf('s1'));
    f.cluster.failUnpin(CID, 500);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await settleFailedPin(f, CID, false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect([f.quota.hasPin(CID), f.unfinished.isTracked(CID)]).toEqual([true, true]);
  });

  it('寫入前已有的記錄：不取消，帳目換成記錄的請求者', async () => {
    const f = fixture();
    f.cluster.pins.set(CID, recordOf('s2'));
    await settleFailedPin(f, CID, true);
    expect(f.cluster.unpinCalls).toEqual([]);
    expect([f.hasRoom('s1'), f.hasRoom('s2')]).toEqual([true, false]);
  });
});
