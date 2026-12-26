import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PinMeta } from './cluster-client';
import { createClusterModel } from './cluster-model.test-support';
import {
  confirmPinned,
  PIN_CONFIRM_TIMEOUT_MS,
  PinNotConfirmedError,
  writeConfirmedPin,
} from './pin-confirmation';

const CID = 'work';
const BLOCKS = [{ cid: 'root' }, { cid: 'leaf' }];

/** Cluster 有這筆 pin、Kubo 有全部區塊的狀態。 */
function fixture() {
  const cluster = createClusterModel();
  cluster.pins.set(CID, { cid: CID, meta: { category: 'part', source: 'api' } });
  const stored = new Set(BLOCKS.map(({ cid }) => cid));
  return { cluster, stored, kubo: { hasBlock: async (cid: string) => stored.has(cid) } };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('confirmPinned', () => {
  it('Cluster 回報已 pin、區塊齊全時完成', async () => {
    const f = fixture();
    await expect(confirmPinned(f, CID, BLOCKS)).resolves.toBeUndefined();
    expect(f.cluster.statusCalls).toEqual([CID]);
  });

  it('Cluster 還在 pin 時持續查詢，回報已 pin 之後才完成', async () => {
    const f = fixture();
    f.cluster.delayPinning(CID);
    let confirmed = false;
    const confirming = confirmPinned(f, CID, BLOCKS).then(() => {
      confirmed = true;
    });
    await vi.waitFor(() => expect(f.cluster.statusCalls.length).toBeGreaterThan(1), 3_000);
    expect(confirmed).toBe(false);
    f.cluster.finishPinning(CID);
    await confirming;
  });

  it('等待期間少了一塊：Cluster 回報已 pin 之後驗出缺塊而失敗', async () => {
    const f = fixture();
    f.cluster.delayPinning(CID);
    const confirming = confirmPinned(f, CID, BLOCKS);
    const failure = expect(confirming).rejects.toThrow(PinNotConfirmedError);
    await vi.waitFor(() => expect(f.cluster.statusCalls.length).toBeGreaterThan(1), 3_000);
    f.stored.delete('leaf');
    f.cluster.finishPinning(CID);
    await failure;
  });

  it('Cluster 還在 pin 而已經缺塊：不等 Cluster 就失敗', async () => {
    const f = fixture();
    f.cluster.delayPinning(CID);
    f.stored.delete('leaf');
    await expect(confirmPinned(f, CID, BLOCKS)).rejects.toThrow('leaf');
    expect(f.cluster.statusCalls).toEqual([CID]);
  });

  it('沒有帶 signal 時，Cluster 到時限都沒有回報已 pin 就失敗', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.cluster.delayPinning(CID);
    let failure: unknown;
    const confirming = confirmPinned(f, CID, BLOCKS).catch((error: unknown) => {
      failure = error;
    });
    await vi.advanceTimersByTimeAsync(PIN_CONFIRM_TIMEOUT_MS - 1_000);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    await confirming;
    expect(failure).toBeInstanceOf(PinNotConfirmedError);
  });

  it('帶 signal 時由 signal 決定等待上限', async () => {
    const f = fixture();
    f.cluster.delayPinning(CID);
    let elapsedMs = 0;
    const clock = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => (elapsedMs += PIN_CONFIRM_TIMEOUT_MS + 1));
    const confirming = confirmPinned(f, CID, BLOCKS, new AbortController().signal);
    const completion = expect(confirming).resolves.toBeUndefined();
    await vi.waitFor(() => expect(f.cluster.statusCalls).toHaveLength(1));
    f.cluster.finishPinning(CID);
    await completion;
    clock.mockRestore();
  });

  it('兩次查詢之間 signal 中止：不等到下一次查詢就失敗', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.cluster.delayPinning(CID);
    const controller = new AbortController();
    let failed = false;
    confirmPinned(f, CID, BLOCKS, controller.signal).catch(() => {
      failed = true;
    });
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(failed).toBe(true);
  });

  it('等待期間 signal 中止：立即以它的原因失敗，查詢停在當下的次數', async () => {
    const f = fixture();
    f.cluster.delayPinning(CID);
    const controller = new AbortController();
    const confirming = confirmPinned(f, CID, BLOCKS, controller.signal);
    const failure = expect(confirming).rejects.toThrow('stopped');
    await vi.waitFor(() => expect(f.cluster.statusCalls).toHaveLength(1));
    controller.abort(new Error('stopped'));
    await failure;
    expect(f.cluster.statusCalls).toHaveLength(1);
  });
});

describe('writeConfirmedPin', () => {
  const META: PinMeta = { category: 'part', source: 'api', signers: ['requester'] };

  it('新建的記錄：確認期間帶等待確認的標記，通過之後不帶標記', async () => {
    const f = fixture();
    f.cluster.pins.clear();
    f.cluster.delayPinning(CID);
    const writing = writeConfirmedPin(f, { cid: CID, meta: META }, BLOCKS, { hadRecord: false });
    await vi.waitFor(() => expect(f.cluster.statusCalls).toHaveLength(1));
    expect(f.cluster.pins.get(CID)?.meta).toEqual({ ...META, unconfirmed: true });
    f.cluster.finishPinning(CID);
    await writing;
    expect(f.cluster.pins.get(CID)?.meta).toEqual(META);
  });

  it('新建的記錄寫入兩次：確認之前 unconfirmed 為 true，之後為 false', async () => {
    const f = fixture();
    f.cluster.pins.clear();
    const pin = vi.spyOn(f.cluster, 'pin');
    await writeConfirmedPin(f, { cid: CID, meta: META }, BLOCKS, { hadRecord: false });
    expect(pin.mock.calls.map(([, meta]) => meta)).toEqual([
      { ...META, unconfirmed: true },
      { ...META, unconfirmed: false },
    ]);
  });

  it('Cluster 把鍵值都已存在的 metadata 視為沒有變更：確認之後的記錄同樣不是等待確認', async () => {
    const f = fixture();
    f.cluster.pins.clear();
    f.cluster.ignoreSubsetMetadata();
    await writeConfirmedPin(f, { cid: CID, meta: META }, BLOCKS, { hadRecord: false });
    expect((await f.cluster.get(CID))?.meta).toEqual(META);
  });

  it('新建的記錄沒有通過確認：標記留在 Cluster 的記錄上', async () => {
    const f = fixture();
    f.cluster.pins.clear();
    f.stored.delete('leaf');
    await expect(
      writeConfirmedPin(f, { cid: CID, meta: META }, BLOCKS, { hadRecord: false }),
    ).rejects.toThrow(PinNotConfirmedError);
    expect(f.cluster.pins.get(CID)?.meta.unconfirmed).toBe(true);
  });

  it('已有通過確認的記錄：以新的 metadata 寫入一次，不帶標記', async () => {
    const f = fixture();
    const pin = vi.spyOn(f.cluster, 'pin');
    await writeConfirmedPin(f, { cid: CID, meta: META }, BLOCKS, { hadRecord: true });
    expect(pin.mock.calls.map(([, meta]) => meta)).toEqual([META]);
  });
});
