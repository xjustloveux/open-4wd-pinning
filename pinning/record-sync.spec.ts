import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PinRecord } from './cluster-client';
import { createClusterModel } from './cluster-model.test-support';
import { availableQuotaLedger } from './quota.test-support';
import { syncRecordAccounting } from './record-sync';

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
  return { cluster, quota, hasRoom };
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
