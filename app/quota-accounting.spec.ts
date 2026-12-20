/**
 * 配額帳的重建——以可量測的 Cluster／Kubo 替身驗證：重建的結果與逐筆入帳相同、可以重複執行而
 * 不重複計入、列不出來或量不出來時帳維持不可用並通知原因分類、重疊的呼叫共用同一次，以及重建
 * 進行中的 unpin 不被較早取得的列表加回。
 */
import { describe, expect, it } from 'vitest';
import { QuotaLedger } from '../pinning';
import { kuboBlockNotFoundError } from '../pinning/kubo-not-found.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import { reconcileCheckpoint } from '../subscriber';
import { fakeCheckpoint } from '../subscriber/reconcile.test-support';
import { measurablePinning, type MeasurablePinning } from './app.test-support';
import { createQuotaAccounting } from './quota-accounting';

const limits = { perSignerMaxPins: 100, perSignerMaxSizeGb: 100, globalMaxSizeTb: 100 };

/** 先以一次 reconcile 讓 Cluster 有三件套與一個冷分區，回傳當時的配額快照。 */
async function pinnedFixture(): Promise<{
  pinning: MeasurablePinning;
  cids: string[];
  snapshot: ReturnType<QuotaLedger['snapshot']>;
}> {
  const pinning = measurablePinning();
  const cp = fakeCheckpoint({ coldParts: { '2026-Q1': 'cidQ1' } });
  const report = await reconcileCheckpoint(pinning.ctx, cp.checkpoint, cp.state);
  expect(report.warnings).toEqual([]);
  return { pinning, cids: report.pinned, snapshot: pinning.ctx.quota.snapshot() };
}

describe('createQuotaAccounting', () => {
  it('重建：列出 Cluster 的每一筆 pin 並量測完整 DAG，結果與逐筆入帳時的配額相同', async () => {
    const { pinning, cids, snapshot } = await pinnedFixture();
    expect(cids).toHaveLength(4);
    const quota = new QuotaLedger(limits);
    const accounting = createQuotaAccounting({ ...pinning.ctx, quota });
    expect(await accounting.rebuild()).toEqual({ ok: true, rebuiltPins: 4 });
    expect(quota.isAccountingAvailable()).toBe(true);
    expect(quota.snapshot()).toEqual(snapshot);
    for (const cid of cids) expect(quota.hasRootBlock(cid, cid)).toBe(true);
  });

  it('重複重建不重複計入', async () => {
    const { pinning, snapshot } = await pinnedFixture();
    const quota = new QuotaLedger(limits);
    const accounting = createQuotaAccounting({ ...pinning.ctx, quota });
    const listedBefore = pinning.cluster.listed;
    for (let round = 0; round < 3; round += 1) {
      expect(await accounting.rebuild()).toEqual({ ok: true, rebuiltPins: 4 });
      expect(quota.snapshot()).toEqual(snapshot);
    }
    expect(pinning.cluster.listed).toBe(listedBefore + 3);
  });

  it('Cluster 列不出來：回報失敗與原因，帳不可用、內容不變；Cluster 就緒後再重建即可用', async () => {
    const { pinning, snapshot } = await pinnedFixture();
    const quota = new QuotaLedger(limits);
    const accounting = createQuotaAccounting({ ...pinning.ctx, quota });
    pinning.cluster.ready = false;
    const failed = await accounting.rebuild();
    expect(failed).toMatchObject({ ok: false });
    expect(String((failed as { error: unknown }).error)).toContain('cluster api is not ready');
    expect(quota.isAccountingAvailable()).toBe(false);
    expect(quota.snapshot()).toMatchObject({ totalPins: 0, acceptingPins: false });
    expect(quota.reserve({ cid: 'next', logicalSizeBytes: 1, physicalSizeBytes: 1 })).toEqual({
      allowed: false,
      reason: 'accounting-unavailable',
    });
    // 失敗的那一次已經結束：之後的 unpin 不會被記到下一次重建。
    quota.recordUnpin(pinning.cluster.current()[0]!.cid);

    pinning.cluster.ready = true;
    expect(await accounting.ensureAvailable()).toEqual({ ok: true, rebuiltPins: 4 });
    expect(quota.snapshot()).toEqual(snapshot);
  });

  it('有一筆 pin 的完整 DAG 在 Kubo 量不出來：回報失敗並點名那一筆，帳不可用', async () => {
    const { pinning, cids } = await pinnedFixture();
    const quota = new QuotaLedger(limits);
    const accounting = createQuotaAccounting({ ...pinning.ctx, quota });
    pinning.dropBlock(cids[2]!);
    const failed = await accounting.rebuild();
    expect(failed).toMatchObject({ ok: false });
    expect(String((failed as { error: unknown }).error)).toContain(
      `pinned DAG is incomplete in Kubo: ${cids[2]}`,
    );
    expect(quota.isAccountingAvailable()).toBe(false);
    expect(quota.snapshot().totalPins).toBe(0);
  });

  it('量不出來的原因寫在錯誤訊息：區塊不在本機、內容不合格、Kubo 暫時讀不到（原錯誤在 cause）', async () => {
    const { pinning, cids } = await pinnedFixture();
    const target = cids[1]!;
    const blockGet = pinning.ctx.kubo.blockGet!.bind(pinning.ctx.kubo);
    const failure = new TypeError('fetch failed');
    let mode: 'absent' | 'invalid' | 'transient' = 'absent';
    const kubo = {
      ...pinning.ctx.kubo,
      blockGet: async (cid: string) => {
        if (cid !== target) return blockGet(cid);
        if (mode === 'absent') throw kuboBlockNotFoundError(cid);
        if (mode === 'invalid') return new TextEncoder().encode('bytes that do not match');
        throw failure;
      },
    };
    const run = async (): Promise<Error> => {
      const quota = new QuotaLedger(limits);
      const result = await createQuotaAccounting({
        cluster: pinning.cluster,
        kubo,
        quota,
      }).rebuild();
      expect(result.ok).toBe(false);
      expect(quota.isAccountingAvailable()).toBe(false);
      return (result as { error: Error }).error;
    };

    expect((await run()).message).toBe(
      `pinned DAG is incomplete in Kubo: ${target} (block not found: ${target})`,
    );
    mode = 'invalid';
    expect((await run()).message).toBe(
      `pinned DAG content is invalid in Kubo: ${target} (hash-mismatch: ${target})`,
    );
    mode = 'transient';
    const transient = await run();
    expect(transient.message).toBe(`pinned DAG could not be read from Kubo: ${target}`);
    expect(transient.cause).toBe(failure);
  });

  it('每一次沒有完成的重建通知一次原因分類：Cluster 列不出來、區塊不在本機、內容不合格、Kubo 暫時讀不到', async () => {
    const { pinning, cids } = await pinnedFixture();
    const target = cids[1]!;
    const blockGet = pinning.ctx.kubo.blockGet!.bind(pinning.ctx.kubo);
    let mode: 'absent' | 'invalid' | 'transient' | 'ok' = 'ok';
    const kubo = {
      ...pinning.ctx.kubo,
      blockGet: async (cid: string) => {
        if (cid !== target || mode === 'ok') return blockGet(cid);
        if (mode === 'absent') throw kuboBlockNotFoundError(cid);
        if (mode === 'invalid') return new TextEncoder().encode('bytes that do not match');
        throw new TypeError('fetch failed');
      },
    };
    const failed: string[] = [];
    const accounting = createQuotaAccounting({
      cluster: pinning.cluster,
      kubo,
      quota: new QuotaLedger(limits),
      onRebuildFailed: (reason) => void failed.push(reason),
    });

    pinning.cluster.ready = false;
    await accounting.rebuild();
    pinning.cluster.ready = true;
    for (const next of ['absent', 'invalid', 'transient'] as const) {
      mode = next;
      await accounting.rebuild();
    }
    expect(failed).toEqual(['cluster_list', 'dag_absent', 'dag_invalid', 'dag_unreadable']);

    mode = 'absent';
    await Promise.all([accounting.rebuild(), accounting.ensureAvailable()]);
    expect(failed).toHaveLength(5);
    mode = 'ok';
    expect(await accounting.rebuild()).toEqual({ ok: true, rebuiltPins: 4 });
    expect(failed).toHaveLength(5);
  });

  it('另外開始的重建取代這一次時，原因分類是 superseded；通知丟出例外不影響結果', async () => {
    const { pinning } = await pinnedFixture();
    const quota = new QuotaLedger(limits);
    const blockGet = pinning.ctx.kubo.blockGet!.bind(pinning.ctx.kubo);
    let started = false;
    const kubo = {
      ...pinning.ctx.kubo,
      blockGet: async (cid: string) => {
        if (!started) {
          started = true;
          quota.beginRebuild();
        }
        return blockGet(cid);
      },
    };
    const failed: string[] = [];
    const accounting = createQuotaAccounting({
      cluster: pinning.cluster,
      kubo,
      quota,
      onRebuildFailed: (reason) => {
        failed.push(reason);
        throw new Error('output is closed');
      },
    });
    const result = await accounting.rebuild();
    expect(result).toMatchObject({ ok: false });
    expect(String((result as { error: unknown }).error)).toContain('superseded');
    expect(failed).toEqual(['superseded']);
  });

  it('配額帳換帳時拋錯：回報失敗並附原錯誤，原因分類是 quota_rejected，帳不可用', async () => {
    const { pinning } = await pinnedFixture();
    const ledger = new QuotaLedger(limits);
    const conflict = new Error('block cidA was measured with two sizes');
    const quota = {
      isAccountingAvailable: () => ledger.isAccountingAvailable(),
      beginRebuild: () => ledger.beginRebuild(),
      completeRebuild: () => {
        throw conflict;
      },
      abortRebuild: (id: number) => ledger.abortRebuild(id),
    };
    const failed: string[] = [];
    const result = await createQuotaAccounting({
      cluster: pinning.cluster,
      kubo: pinning.ctx.kubo,
      quota,
      onRebuildFailed: (reason) => void failed.push(reason),
    }).rebuild();
    expect(result).toEqual({ ok: false, error: conflict });
    expect(failed).toEqual(['quota_rejected']);
    expect(ledger.isAccountingAvailable()).toBe(false);
  });

  it('ensureAvailable：帳可用時不重建也不呼叫 Cluster；不可用時重建一次', async () => {
    const { pinning, snapshot } = await pinnedFixture();
    const quota = availableQuotaLedger(limits);
    const accounting = createQuotaAccounting({ ...pinning.ctx, quota });
    const listedBefore = pinning.cluster.listed;
    expect(await accounting.ensureAvailable()).toEqual({ ok: true, rebuiltPins: null });
    expect(pinning.cluster.listed).toBe(listedBefore);
    expect(quota.snapshot().totalPins).toBe(0);

    quota.abortRebuild(quota.beginRebuild());
    expect(await accounting.ensureAvailable()).toEqual({ ok: true, rebuiltPins: 4 });
    expect(pinning.cluster.listed).toBe(listedBefore + 1);
    expect(quota.snapshot()).toEqual(snapshot);
    expect(await accounting.ensureAvailable()).toEqual({ ok: true, rebuiltPins: null });
    expect(pinning.cluster.listed).toBe(listedBefore + 1);
  });

  it('重疊的呼叫共用同一次重建；結束後的呼叫另起一次', async () => {
    const { pinning, snapshot } = await pinnedFixture();
    const quota = new QuotaLedger(limits);
    const accounting = createQuotaAccounting({ ...pinning.ctx, quota });
    const listedBefore = pinning.cluster.listed;
    const results = await Promise.all([
      accounting.rebuild(),
      accounting.ensureAvailable(),
      accounting.rebuild(),
    ]);
    expect(results).toEqual(Array(3).fill({ ok: true, rebuiltPins: 4 }));
    expect(pinning.cluster.listed).toBe(listedBefore + 1);
    expect(quota.snapshot()).toEqual(snapshot);
    await accounting.rebuild();
    expect(pinning.cluster.listed).toBe(listedBefore + 2);
  });

  it('重建進行中 unpin 的內容不被較早取得的列表加回', async () => {
    const { pinning, cids } = await pinnedFixture();
    const quota = new QuotaLedger(limits);
    const removed = cids[3]!;
    // 量測第一筆時（列表已經取得）另一條路徑 unpin 了最後一筆。
    const blockGet = pinning.ctx.kubo.blockGet!.bind(pinning.ctx.kubo);
    let unpinned = false;
    const kubo = {
      ...pinning.ctx.kubo,
      blockGet: async (cid: string) => {
        if (!unpinned) {
          unpinned = true;
          await pinning.cluster.unpin(removed);
          quota.recordUnpin(removed);
        }
        return blockGet(cid);
      },
    };
    const accounting = createQuotaAccounting({ cluster: pinning.cluster, kubo, quota });
    expect(await accounting.rebuild()).toEqual({ ok: true, rebuiltPins: 4 });
    expect(quota.snapshot().totalPins).toBe(3);
    expect(quota.hasRootBlock(removed, removed)).toBe(false);

    const expected = new QuotaLedger(limits);
    await createQuotaAccounting({ ...pinning.ctx, quota: expected }).rebuild();
    expect(quota.snapshot()).toEqual(expected.snapshot());
  });

  it('重建進行中配額帳另外開始了一次重建：這一次回報失敗，不覆蓋較新的那一次', async () => {
    const { pinning } = await pinnedFixture();
    const quota = new QuotaLedger(limits);
    const blockGet = pinning.ctx.kubo.blockGet!.bind(pinning.ctx.kubo);
    let other: number | null = null;
    const kubo = {
      ...pinning.ctx.kubo,
      blockGet: async (cid: string) => {
        other ??= quota.beginRebuild();
        return blockGet(cid);
      },
    };
    const accounting = createQuotaAccounting({ cluster: pinning.cluster, kubo, quota });
    const result = await accounting.rebuild();
    expect(result).toMatchObject({ ok: false });
    expect(String((result as { error: unknown }).error)).toContain('superseded');
    expect(quota.isAccountingAvailable()).toBe(false);
    expect(quota.snapshot().totalPins).toBe(0);
    // 較新的那一次仍在進行中，可以照常完成。
    expect(quota.completeRebuild(other!, [])).toBe(true);
  });

  it('每完成一次重建通知一次並帶載入的筆數：重疊的呼叫只通知一次，沒有完成或沒有重建時不通知', async () => {
    const { pinning } = await pinnedFixture();
    const quota = new QuotaLedger(limits);
    const rebuilt: number[] = [];
    const accounting = createQuotaAccounting({
      ...pinning.ctx,
      quota,
      onRebuilt: (pins) => void rebuilt.push(pins),
    });
    pinning.cluster.ready = false;
    expect(await accounting.rebuild()).toMatchObject({ ok: false });
    expect(rebuilt).toEqual([]);

    pinning.cluster.ready = true;
    await Promise.all([accounting.ensureAvailable(), accounting.rebuild(), accounting.rebuild()]);
    expect(rebuilt).toEqual([4]);
    // 帳已可用：不重建，也不通知。
    expect(await accounting.ensureAvailable()).toEqual({ ok: true, rebuiltPins: null });
    expect(rebuilt).toEqual([4]);
    await accounting.rebuild();
    expect(rebuilt).toEqual([4, 4]);
  });

  it('通知丟出例外不影響重建的結果', async () => {
    const { pinning, snapshot } = await pinnedFixture();
    const quota = new QuotaLedger(limits);
    const accounting = createQuotaAccounting({
      ...pinning.ctx,
      quota,
      onRebuilt: () => {
        throw new Error('output is closed');
      },
    });
    expect(await accounting.rebuild()).toEqual({ ok: true, rebuiltPins: 4 });
    expect(quota.snapshot()).toEqual(snapshot);
    // 進行中的紀錄已清掉：下一次呼叫另起一次重建。
    const listed = pinning.cluster.listed;
    await accounting.rebuild();
    expect(pinning.cluster.listed).toBe(listed + 1);
  });
});
