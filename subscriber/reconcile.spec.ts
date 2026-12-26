import { describe, expect, it, vi } from 'vitest';
import { ClusterClientError, type PinRecord } from '../pinning';
import { DenyList, reconcileCheckpoint } from './reconcile';
import {
  fakeBlockSize,
  fakeCtx,
  fakeDagCid,
  fakeDagWithLinks,
  fakeState,
  fakeCheckpoint,
} from './reconcile.test-support';

describe('reconcileCheckpoint', () => {
  it('pin 檢查點三件套與全部 cold partitions（metadata source=auto）', async () => {
    const ctx = fakeCtx();
    const cp = fakeCheckpoint({ coldParts: { '2026-Q1': 'cidQ1', '2026-Q2': 'cidQ2' } });
    await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(ctx.cluster.pinned.map((p) => p.cid)).toEqual(
      expect.arrayContaining([
        cp.checkpoint.cid,
        cp.checkpoint.derived_state_cid,
        fakeDagCid('cidQ1'),
        fakeDagCid('cidQ2'),
      ]),
    );
    expect(new Set(ctx.cluster.pinned.map((p) => p.meta.source))).toEqual(new Set(['auto']));
  });

  it('上一檢查點已 pin、本輪消失的 partition 被 unpin', async () => {
    const oldCid = fakeDagCid('cidOld');
    const ctx = fakeCtx({
      initialPins: [{ cid: oldCid, meta: { category: 'cold-partition', source: 'auto' } }],
    });
    const prev = fakeState({ coldParts: { '2026-Q1': 'cidOld' } });
    const cur = fakeCheckpoint({ coldParts: { '2026-H1': 'cidMerged' } });
    await reconcileCheckpoint(ctx, cur.checkpoint, cur.state, prev);
    expect(ctx.cluster.unpinned).toContain(oldCid);
  });

  it('服務自動 cold partition 即使不在 prev，仍由 cluster 現況辨識；首次失敗會在下一輪重試', async () => {
    const orphanCid = fakeDagCid('cidOrphan');
    const activeCid = fakeDagCid('cidActive');
    const apiCid = fakeDagCid('cidApiCold');
    const ctx = fakeCtx({
      initialPins: [
        { cid: orphanCid, meta: { category: 'cold-partition', source: 'auto' } },
        { cid: activeCid, meta: { category: 'cold-partition', source: 'auto' } },
        { cid: apiCid, meta: { category: 'cold-partition', source: 'api' } },
      ],
      failUnpinOnceCids: [orphanCid],
    });
    const cur = fakeCheckpoint({ coldParts: { current: activeCid } });

    const first = await reconcileCheckpoint(ctx, cur.checkpoint, cur.state, fakeState());
    expect(first.warnings).toEqual([
      expect.objectContaining({ cid: orphanCid, operation: 'unpin' }),
    ]);
    expect(ctx.cluster.unpinned).not.toContain(orphanCid);

    const second = await reconcileCheckpoint(ctx, cur.checkpoint, cur.state, cur.state);
    expect(second.warnings).toEqual([]);
    expect(ctx.cluster.unpinned).toContain(orphanCid);
    expect(ctx.cluster.unpinned).not.toContain(activeCid);
    expect(ctx.cluster.unpinned).not.toContain(apiCid);
  });

  it('retired UGC 與黑名單 CID 被 unpin；單筆 pin 失敗只記 warning 不中斷', async () => {
    const ctx = fakeCtx({ failPinCids: ['cidQ1'] });
    const cp = fakeCheckpoint({
      coldParts: { '2026-Q1': 'cidQ1', '2026-Q2': 'cidQ2' },
      retired: ['cidRetired'],
      blacklist: ['cidBad'],
    });
    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(ctx.cluster.unpinned).toEqual(expect.arrayContaining(['cidRetired', 'cidBad']));
    expect(ctx.cluster.pinned.map((p) => p.cid)).toContain(fakeDagCid('cidQ2'));
    expect(report.warnings.length).toBe(1);
  });
});

describe('退役、黑名單與下架的取消', () => {
  const WORK = 'cidWork';
  const CONTENT = 'content';
  const RECORD: PinRecord = {
    cid: WORK,
    meta: { category: 'part', source: 'api', signers: ['requester'], content: CONTENT },
  };
  const REASONS = ['退役', '黑名單', '下架'] as const;
  /** 三種理由各自成立的狀態；`lift` 讓理由在 reconcile 進行中消失。 */
  function refusedBy(reason: (typeof REASONS)[number]) {
    const ctx = fakeCtx({ initialPins: [RECORD], quotaRecords: [RECORD] });
    const cp = fakeCheckpoint({
      retired: reason === '退役' ? [WORK] : [],
      blacklist: reason === '黑名單' ? [WORK] : [],
    });
    if (reason === '下架') ctx.takedowns.cids.add(CONTENT);
    const lift = (): void => {
      fakeState();
      ctx.takedowns.cids.clear();
    };
    return { ctx, cp, lift };
  }

  it.each(REASONS)('%s：在自動 pin 開始之前取消，不等自動 pin 的確認', async (reason) => {
    const { ctx, cp } = refusedBy(reason);
    let open!: () => void;
    const gate = new Promise<boolean>((resolve) => {
      open = () => resolve(true);
    });
    const isPinned = vi.spyOn(ctx.cluster, 'isPinned').mockReturnValue(gate);
    const running = reconcileCheckpoint(ctx, cp.checkpoint, cp.state);
    await vi.waitFor(() => expect(isPinned).toHaveBeenCalled());
    expect(ctx.cluster.unpinned).toEqual([WORK]);
    expect(ctx.quota.hasPin(WORK)).toBe(false);
    open();
    expect((await running).warnings).toEqual([]);
  });

  it.each(REASONS)(
    '%s：等候記錄變更權的期間理由消失，不取消重新保存的作品，也不列入結果',
    async (reason) => {
      const { ctx, cp, lift } = refusedBy(reason);
      const unlock = await ctx.quota.lockCid(WORK);
      const lockCid = vi.spyOn(ctx.quota, 'lockCid');
      const running = reconcileCheckpoint(ctx, cp.checkpoint, cp.state);
      await vi.waitFor(() => expect(lockCid).toHaveBeenCalledWith(WORK));
      lift();
      unlock();
      const report = await running;
      expect(ctx.cluster.unpinned).toEqual([]);
      expect([report.unpinned, report.warnings]).toEqual([[], []]);
      expect(ctx.quota.hasPin(WORK)).toBe(true);
    },
  );

  it.each(['退役', '黑名單'] as const)(
    '%s：取消已生效而 Cluster 回錯誤，配額帳依 Cluster 的記錄更新；讀不到時由下一次 reconcile 移除帳目',
    async (reason) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      for (const readable of [true, false]) {
        const { ctx, cp } = refusedBy(reason);
        const unpin = ctx.cluster.unpin.bind(ctx.cluster);
        vi.spyOn(ctx.cluster, 'unpin').mockImplementationOnce(async (cid) => {
          await unpin(cid);
          if (!readable) {
            vi.spyOn(ctx.cluster, 'get').mockRejectedValueOnce(new Error('read unavailable'));
          }
          throw new ClusterClientError('DELETE', `/pins/${cid}`, 500, 'applied');
        });
        const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state);
        expect(report.warnings).toMatchObject([{ cid: WORK, operation: 'unpin' }]);
        expect(ctx.quota.hasPin(WORK)).toBe(!readable);
        const next = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state);
        expect([next.warnings, ctx.quota.hasPin(WORK)]).toEqual([[], false]);
      }
      vi.restoreAllMocks();
    },
  );

  it('黑名單上的自動 pin CID：不搬運、不 pin，記為 blacklisted，不算警告，其餘照常', async () => {
    const { signer_set_cid: listed } = fakeCheckpoint().checkpoint;
    const cp = fakeCheckpoint({ blacklist: [listed] });
    const ctx = fakeCtx();
    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state);
    expect(report.skipped).toEqual([
      { cid: listed, category: 'signer-set', reason: 'blacklisted' },
    ]);
    expect([report.warnings, report.pinned.includes(listed)]).toEqual([[], false]);
    expect(report.pinned).toHaveLength(2);
    expect(await ctx.cluster.get(listed)).toBeUndefined();
  });

  it('Cluster 列不出來：自動 pin 照常完成，這一次以列表的錯誤結束', async () => {
    const { ctx, cp } = refusedBy('退役');
    ctx.cluster.list = async function* () {
      yield* [] as PinRecord[];
      throw new Error('listing unavailable');
    };
    await expect(reconcileCheckpoint(ctx, cp.checkpoint, cp.state)).rejects.toThrow(
      'listing unavailable',
    );
    expect(ctx.cluster.pinned).toHaveLength(3);
  });

  it('自動 pin 沒有通過確認、取消也失敗：登記為等待取消', async () => {
    const cp = fakeCheckpoint();
    const { cid } = cp.checkpoint;
    const ctx = fakeCtx({ failUnpinOnceCids: [cid] });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(ctx.cluster, 'isPinned').mockRejectedValueOnce(new Error('status unavailable'));
    await reconcileCheckpoint(ctx, cp.checkpoint, cp.state);
    expect((await ctx.cluster.get(cid))?.meta.unconfirmed).toBe(true);
    expect(await ctx.unfinished.retry()).toBe(0);
    expect(await ctx.cluster.get(cid)).toBeUndefined();
    vi.restoreAllMocks();
  });
});

// DenyList 是 reconcile 對外契約的一部分——這裡補一組小案例驗證其兩個判定方法，而不是
// 只靠型別檢查交差。
describe('DenyList', () => {
  it('isBlacklisted 讀 currentState() 當下的 moderation.blacklist', () => {
    let state = fakeState({ blacklist: ['cidBad'] });
    const denyList = new DenyList({ currentState: () => state });

    expect(denyList.isBlacklisted('cidBad')).toBe(true);
    expect(denyList.isBlacklisted('cidOk')).toBe(false);

    // currentState 是存取器、非建構時快照——state 換掉後查詢立刻反映新值。
    state = fakeState({ blacklist: [] });
    expect(denyList.isBlacklisted('cidBad')).toBe(false);
  });

  it('isRetired 讀 currentState() 當下的作品紀錄；沒有紀錄的 CID 為 false', () => {
    let state = fakeState({ retired: ['cidRetired'] });
    const denyList = new DenyList({ currentState: () => state });
    expect(denyList.isRetired('cidRetired')).toBe(true);
    expect(denyList.isRetired('cidUnknown')).toBe(false);
    // 取消退役之後紀錄還在，retired 為 false。
    const active = new Map([['cidRetired', { retired: false }]]);
    state = { ...state, ugc: { ugcRecords: active } } as unknown as typeof state;
    expect(denyList.isRetired('cidRetired')).toBe(false);
  });

  it('isRepeatInfringer 以注入計數與門檻 3 比較；未注入 countNotRestoredTakedowns 時恆回 false', async () => {
    const withoutInjection = new DenyList({ currentState: () => fakeState() });
    expect(await withoutInjection.isRepeatInfringer('anySigner')).toBe(false);

    const withInjection = new DenyList({
      currentState: () => fakeState(),
      countNotRestoredTakedowns: async (signer) => (signer === 'badSigner' ? 3 : 1),
    });
    expect(await withInjection.isRepeatInfringer('badSigner')).toBe(true);
    expect(await withInjection.isRepeatInfringer('okSigner')).toBe(false);
  });
});

describe('reconcileCheckpoint：auto-pin 共用 quota 與雙計量', () => {
  it('同一個檢查點再 reconcile 一次：配額的 pin 數與位元組數不變，沒有任何 unpin', async () => {
    const ctx = fakeCtx();
    const cp = fakeCheckpoint({ coldParts: { '2026-Q1': 'cidQ1' } });
    await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    const first = ctx.quota.snapshot();
    expect(first.totalPins).toBeGreaterThan(0);

    const again = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(again.warnings).toEqual([]);
    expect(again.unpinned).toEqual([]);
    expect(ctx.quota.snapshot()).toEqual(first);
  });

  it('每一筆 auto-pin 帶 logical/physical bytes，成功後立即記入同一 ledger', async () => {
    const ctx = fakeCtx();
    const cp = fakeCheckpoint({ coldParts: { '2026-Q1': 'cidQ1' } });
    await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);

    const checkpointPin = ctx.cluster.pinned.find((p) => p.cid === cp.checkpoint.cid);
    expect(checkpointPin).toBeDefined();
    const checkpointBytes = await ctx.blocks.get(
      cp.checkpoint.cid as Parameters<typeof ctx.blocks.get>[0],
      1,
    );
    expect(checkpointBytes).not.toBeNull();
    expect(checkpointPin?.meta.logicalSizeBytes).toBe(checkpointBytes?.byteLength);

    for (const pin of ctx.cluster.pinned) {
      expect(typeof pin.meta.logicalSizeBytes).toBe('number');
      expect(pin.meta).not.toHaveProperty('physicalSizeBytes');
    }
    expect(ctx.quota.snapshot().totalPins).toBe(ctx.cluster.pinned.length);
    expect(ctx.quota.snapshot().physicalSizeBytes).toBeGreaterThan(0);
  });

  it('第一次 cluster.pin 失敗、重試成功時，logicalSizeBytes 與入帳的逐 block 實量都等於完整 DAG 逐塊實量去重後的總和', async () => {
    const shared = fakeDagCid('cidSharedChild');
    const other = fakeDagCid('cidOtherChild');
    const parent = fakeDagWithLinks('cidParent', [shared, shared, other]);
    const expected = fakeBlockSize(parent) + fakeBlockSize(shared) + fakeBlockSize(other);
    const ctx = fakeCtx({ failPinOnceCids: [parent] });
    const cp = fakeCheckpoint({ coldParts: { '2026-Q1': parent } });

    const first = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(first.warnings.map((warning) => warning.cid)).toEqual([parent]);
    expect(await ctx.kubo.hasBlock(shared)).toBe(true);

    const retry = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(retry.warnings).toEqual([]);
    const record = ctx.cluster.pinned.find((pin) => pin.cid === parent);
    expect(record?.meta).toMatchObject({ logicalSizeBytes: expected });
    expect(ctx.quota.physicalSizeBytesFor(parent)).toBe(expected);
  });

  it('Cluster 回報已 pin 而 Kubo 缺區塊：取消這次的 pin、不入帳並記警告，下一次補齊內容後完成', async () => {
    const ctx = fakeCtx();
    const cp = fakeCheckpoint();
    const { cid } = cp.checkpoint;
    const { hasBlock } = ctx.kubo;
    const evicted = vi.spyOn(ctx.kubo, 'hasBlock').mockImplementation(async (block) => {
      const sent = (await ctx.cluster.get(cid)) !== undefined;
      return !(sent && block === cid) && hasBlock(block);
    });
    const first = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(first.warnings).toMatchObject([{ cid, operation: 'pin' }]);
    expect(first.pinned).not.toContain(cid);
    expect(await ctx.cluster.get(cid)).toBeUndefined();
    expect([ctx.quota.hasPin(cid), ctx.quota.hasReservation(cid)]).toEqual([false, false]);

    evicted.mockRestore();
    const retry = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(retry.warnings).toEqual([]);
    expect(ctx.quota.hasPin(cid)).toBe(true);
  });

  it('已有請求者的記錄改寫之後確認失敗：不取消那筆記錄，帳目依 Cluster 的記錄', async () => {
    const cp = fakeCheckpoint();
    const { cid } = cp.checkpoint;
    const record: PinRecord = {
      cid,
      meta: { category: 'part', source: 'api', signers: ['requester'], logicalSizeBytes: 1 },
    };
    const ctx = fakeCtx({ initialPins: [record], quotaRecords: [record] });
    vi.spyOn(ctx.cluster, 'isPinned').mockRejectedValueOnce(new Error('status unavailable'));
    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(report.warnings).toEqual([{ cid, operation: 'pin', message: 'status unavailable' }]);
    expect((await ctx.cluster.get(cid))?.meta).toMatchObject({
      source: 'auto',
      signers: ['requester'],
    });
    expect([ctx.quota.hasPin(cid), ctx.quota.hasReservation(cid)]).toEqual([true, false]);
  });

  it('global physical quota 拒絕 auto pin 時不呼叫 cluster.pin，並逐筆留下 warning', async () => {
    const ctx = fakeCtx({
      quotaLimits: {
        perSignerMaxPins: 100,
        perSignerMaxSizeGb: 100,
        globalMaxSizeTb: 1 / 1024 ** 4,
      },
    });
    const cp = fakeCheckpoint();

    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);

    expect(ctx.cluster.pinned).toEqual([]);
    expect(report.warnings).toHaveLength(3);
    expect(report.warnings.every((warning) => warning.message.includes('global-size'))).toBe(true);
    expect(ctx.quota.snapshot().physicalSizeBytes).toBe(0);
  });

  it('配額帳不可用：每一筆 pin 在搬運內容之前被擋下並留下 warning，Kubo 沒有收到任何區塊；unpin 與清理照常', async () => {
    const orphan = fakeDagCid('cidOrphan');
    const ctx = fakeCtx({
      initialPins: [{ cid: orphan, meta: { category: 'cold-partition', source: 'auto' } }],
    });
    ctx.quota.abortRebuild(ctx.quota.beginRebuild());
    let stored = 0;
    const blockPut = ctx.kubo.blockPut.bind(ctx.kubo);
    ctx.kubo.blockPut = async (bytes, codec) => {
      stored += 1;
      return blockPut(bytes, codec);
    };
    let read = 0;
    const get = ctx.blocks.get.bind(ctx.blocks);
    (ctx.blocks as { get: typeof get }).get = async (...args) => {
      read += 1;
      return get(...args);
    };
    const cp = fakeCheckpoint({
      coldParts: { '2026-Q1': 'cidQ1' },
      retired: ['cidRetired'],
      blacklist: ['cidBad'],
    });

    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);

    expect(ctx.cluster.pinned).toEqual([]);
    expect(report.pinned).toEqual([]);
    expect(report.warnings).toEqual(
      [
        cp.checkpoint.cid,
        cp.checkpoint.derived_state_cid,
        cp.checkpoint.signer_set_cid,
        fakeDagCid('cidQ1'),
      ].map((cid) => ({
        cid,
        operation: 'pin',
        message: 'quota admission rejected: accounting-unavailable',
      })),
    );
    expect(stored).toBe(0);
    expect(read).toBe(0);
    expect([...report.unpinned].sort()).toEqual([orphan, 'cidRetired', 'cidBad'].sort());
    expect([...ctx.cluster.unpinned].sort()).toEqual([orphan, 'cidRetired', 'cidBad'].sort());
    expect(ctx.quota.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
  });

  it('cluster.unpin 成功後立即從 ledger 扣除舊 CID', async () => {
    const oldCid = fakeDagCid('cidOld');
    const old = {
      cid: oldCid,
      meta: {
        category: 'cold-partition',
        source: 'auto' as const,
        logicalSizeBytes: 8,
      },
    };
    const ctx = fakeCtx({ initialPins: [old], quotaRecords: [old] });
    const prev = fakeState({ coldParts: { '2026-Q1': 'cidOld' } });
    const cur = fakeCheckpoint({ coldParts: {} });

    await reconcileCheckpoint(ctx, cur.checkpoint, cur.state, prev);

    expect(ctx.cluster.unpinned).toContain(oldCid);
    expect(ctx.quota.snapshot().physicalSizeBytes).not.toBe(8);
  });
});

describe('reconcileCheckpoint：請求者與系統自動保存並存', () => {
  const requested = (cid: string, source: 'api' | 'auto', category: string): PinRecord => ({
    cid,
    meta: {
      category,
      signers: ['requester-a', 'requester-b'],
      source,
      logicalSizeBytes: 8,
      content: 'requested-content',
    },
  });
  const recordOf = async (ctx: ReturnType<typeof fakeCtx>, cid: string) =>
    (await ctx.cluster.get(cid))?.meta;

  it('自動 pin 一筆已有請求者的記錄：請求者與內容 CID 保留，source 為 auto', async () => {
    const cid = fakeDagCid('cidRequestedPartition');
    const record = requested(cid, 'api', 'part');
    const ctx = fakeCtx({ initialPins: [record], quotaRecords: [record] });
    const cp = fakeCheckpoint({ coldParts: { '2026-Q1': 'cidRequestedPartition' } });
    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);

    expect(report.warnings).toEqual([]);
    expect(await recordOf(ctx, cid)).toMatchObject({
      category: 'cold-partition',
      source: 'auto',
      signers: ['requester-a', 'requester-b'],
      content: 'requested-content',
    });
  });

  it('冷分區清理：有請求者的記錄換成 source=api 並維持保存，配額帳沿用', async () => {
    const cid = fakeDagCid('cidRequestedOldPartition');
    const record = requested(cid, 'auto', 'cold-partition');
    const ctx = fakeCtx({ initialPins: [record], quotaRecords: [record] });
    const cp = fakeCheckpoint();
    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);

    expect(report.warnings).toEqual([]);
    expect(report.unpinned).not.toContain(cid);
    expect(ctx.cluster.unpinned).not.toContain(cid);
    expect(await recordOf(ctx, cid)).toMatchObject({
      source: 'api',
      signers: ['requester-a', 'requester-b'],
    });
    expect(ctx.quota.hasPin(cid)).toBe(true);
  });

  it('清單快照之後請求者加入冷分區：以當下的記錄判定，不取消', async () => {
    const cid = fakeDagCid('cidJoinedAfterListing');
    const joined = requested(cid, 'auto', 'cold-partition');
    const listed: PinRecord = {
      cid,
      meta: { category: 'cold-partition', source: 'auto', logicalSizeBytes: 8 },
    };
    const ctx = fakeCtx({
      initialPins: [joined],
      quotaRecords: [listed],
      quotaLimits: { perSignerMaxPins: 1, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 },
    });
    const list = ctx.cluster.list.bind(ctx.cluster);
    ctx.cluster.list = async function* () {
      for await (const record of list()) yield record.cid === cid ? listed : record;
    };
    const cp = fakeCheckpoint();
    await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);

    expect(ctx.cluster.unpinned).not.toContain(cid);
    expect(await recordOf(ctx, cid)).toMatchObject({
      source: 'api',
      signers: ['requester-a', 'requester-b'],
    });
    // 配額帳換成當下記錄的請求者。
    for (const signer of ['requester-a', 'requester-b']) {
      expect(
        ctx.quota.admit({
          cid: 'probe',
          signers: [signer],
          logicalSizeBytes: 1,
          physicalSizeBytes: 1,
        }).reason,
      ).toBe('signer-pins');
    }
  });

  it('整件取消等候 CID 的記錄變更權', async () => {
    const cid = fakeDagCid('cidBlacklistedLocked');
    const record = requested(cid, 'api', 'part');
    const ctx = fakeCtx({ initialPins: [record], quotaRecords: [record] });
    const cp = fakeCheckpoint({ blacklist: [cid] });
    const unlock = await ctx.quota.lockCid(cid);
    const lockCid = vi.spyOn(ctx.quota, 'lockCid');
    const running = reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    await vi.waitFor(() => expect(lockCid).toHaveBeenCalledWith(cid));
    expect(ctx.cluster.unpinned).not.toContain(cid);
    unlock();
    await running;
    expect(ctx.cluster.unpinned).toContain(cid);
  });

  it('有請求者的舊冷分區同時在黑名單：解除自動保存後，同一輪取消整件', async () => {
    const cid = fakeDagCid('cidRequestedOldPartitionBlacklisted');
    const record = requested(cid, 'auto', 'cold-partition');
    const ctx = fakeCtx({ initialPins: [record], quotaRecords: [record] });
    const cp = fakeCheckpoint({ blacklist: [cid] });
    await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(ctx.cluster.unpinned).toEqual([cid]);
    expect(await recordOf(ctx, cid)).toBeUndefined();
    expect(ctx.quota.hasPin(cid)).toBe(false);
  });

  it('自動 pin 等候變更權期間請求者加入：以取得後的記錄保留請求者', async () => {
    const cid = fakeDagCid('cidLockedPartition');
    const ctx = fakeCtx();
    const cp = fakeCheckpoint({ coldParts: { '2026-Q1': 'cidLockedPartition' } });
    const unlock = await ctx.quota.lockCid(cid);
    const lockCid = vi.spyOn(ctx.quota, 'lockCid');
    const running = reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    await vi.waitFor(() => expect(lockCid).toHaveBeenCalledWith(cid));
    await ctx.cluster.pin(cid, {
      category: 'part',
      source: 'api',
      signers: ['requester-a', 'requester-b'],
    });
    unlock();
    await running;
    expect(await recordOf(ctx, cid)).toMatchObject({
      source: 'auto',
      signers: ['requester-a', 'requester-b'],
    });
  });

  it('沒有請求者的舊冷分區同時在黑名單：同一輪只取消一次', async () => {
    const cid = fakeDagCid('cidOldPartitionBlacklisted');
    const record: PinRecord = {
      cid,
      meta: { category: 'cold-partition', source: 'auto', logicalSizeBytes: 8 },
    };
    const ctx = fakeCtx({ initialPins: [record], quotaRecords: [record] });
    const cp = fakeCheckpoint({ blacklist: [cid] });
    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(ctx.cluster.unpinned).toEqual([cid]);
    expect(report.unpinned).toEqual([cid]);
  });

  it('下架期間的內容：先以列表中的記錄呼叫補進案卷的步驟，完成後取消 pin', async () => {
    const cid = fakeDagCid('cidTakenDownRecorded');
    const listed = requested(cid, 'api', 'part');
    const ctx = fakeCtx({
      initialPins: [listed],
      quotaRecords: [listed],
      takenDownCids: ['requested-content'],
    });
    const recorded: PinRecord[] = [];
    const unpinnedBefore: string[][] = [];
    const cp = fakeCheckpoint();
    await reconcileCheckpoint(
      {
        ...ctx,
        beforeTakedownUnpin: async (pin) => {
          recorded.push(pin);
          unpinnedBefore.push([...ctx.cluster.unpinned]);
        },
      },
      cp.checkpoint,
      cp.state,
      undefined,
    );
    expect(recorded.map((pin) => pin.cid)).toEqual([cid]);
    expect(unpinnedBefore).toEqual([[]]);
    expect(ctx.cluster.unpinned).toEqual([cid]);
  });

  it('清單快照之後記錄已不是冷分區的自動 pin：不變更', async () => {
    const cid = fakeDagCid('cidReplacedAfterListing');
    const current: PinRecord = {
      cid,
      meta: { category: 'cold-partition', source: 'api', logicalSizeBytes: 8 },
    };
    const ctx = fakeCtx({ initialPins: [current], quotaRecords: [current] });
    const list = ctx.cluster.list.bind(ctx.cluster);
    ctx.cluster.list = async function* () {
      for await (const record of list()) {
        yield record.cid === cid
          ? { cid, meta: { ...record.meta, source: 'auto' as const } }
          : record;
      }
    };
    const cp = fakeCheckpoint();
    await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);

    expect(ctx.cluster.unpinned).not.toContain(cid);
    expect(await recordOf(ctx, cid)).toEqual(current.meta);
  });
});

describe('reconcileCheckpoint：DMCA 下架期間的內容', () => {
  it('自動 pin 清單中的下架期間 CID 不 pin，記進 skipped，整輪沒有警告', async () => {
    const cp = fakeCheckpoint({ coldParts: { '2026-Q1': 'cidQ1' } });
    const ctx = fakeCtx({ takenDownCids: [cp.checkpoint.derived_state_cid] });
    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);

    expect(ctx.cluster.pinned.map((p) => p.cid)).not.toContain(cp.checkpoint.derived_state_cid);
    expect(ctx.cluster.pinned.map((p) => p.cid)).toContain(cp.checkpoint.cid);
    expect(report.skipped).toEqual([
      { cid: cp.checkpoint.derived_state_cid, category: 'derived-state', reason: 'dmca-takedown' },
    ]);
    expect(report.warnings).toEqual([]);
  });

  it('清理階段取消 Cluster 現況中下架期間 CID 的 pin，並同步配額帳', async () => {
    const residual = fakeDagCid('cidTakenDownResidual');
    const ledgerOnly = fakeDagCid('cidTakenDownLedgerOnly');
    const record = {
      cid: residual,
      meta: {
        category: 'part',
        signers: ['uploader'],
        source: 'api' as const,
        logicalSizeBytes: 7,
      },
    };
    const ctx = fakeCtx({
      initialPins: [record],
      quotaRecords: [
        record,
        { cid: ledgerOnly, meta: { category: 'part', signers: ['uploader'], source: 'api' } },
      ],
      takenDownCids: [residual, ledgerOnly],
    });
    expect(ctx.quota.hasRootBlock(ledgerOnly, `unmeasured:${ledgerOnly}`)).toBe(true);
    const cp = fakeCheckpoint();
    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);

    expect(ctx.cluster.unpinned).toContain(residual);
    expect(ctx.cluster.unpinned).not.toContain(ledgerOnly);
    expect(report.unpinned).toContain(residual);
    expect(report.warnings).toEqual([]);
    expect(ctx.quota.hasRootBlock(residual, `unmeasured:${residual}`)).toBe(false);
    expect(ctx.quota.hasRootBlock(ledgerOnly, `unmeasured:${ledgerOnly}`)).toBe(false);
  });

  it('等待補進案卷期間下架已解除時不取消該 pin', async () => {
    const cid = fakeDagCid('cidLiftedWhileRecording');
    const record = {
      cid,
      meta: {
        category: 'part',
        signers: ['uploader'],
        source: 'api' as const,
        logicalSizeBytes: 7,
        content: 'shared-content',
      },
    };
    const ctx = fakeCtx({
      initialPins: [record],
      quotaRecords: [record],
      takenDownCids: ['shared-content'],
    });
    const recorded: string[] = [];
    const beforeTakedownUnpin = async (pin: PinRecord): Promise<void> => {
      recorded.push(pin.cid);
      ctx.takedowns.cids.delete('shared-content');
    };
    const cp = fakeCheckpoint();
    const report = await reconcileCheckpoint(
      { ...ctx, beforeTakedownUnpin },
      cp.checkpoint,
      cp.state,
      undefined,
    );
    expect(recorded).toEqual([cid]);
    expect(ctx.cluster.unpinned).not.toContain(cid);
    expect(report.warnings).toEqual([]);
    expect(ctx.quota.hasPin(cid)).toBe(true);
  });
});

describe('reconcileCheckpoint：清理時 CID 已不在 pinset', () => {
  it.each([
    {
      name: '冷分區清理',
      cid: () => fakeDagCid('cidColdGone'),
      meta: { category: 'cold-partition', source: 'auto' as const, logicalSizeBytes: 9 },
      checkpoint: () => fakeCheckpoint({ coldParts: {} }),
    },
    {
      name: '退役 UGC 清理',
      cid: () => 'cidRetiredGone',
      meta: {
        category: 'part',
        signers: ['uploader'],
        source: 'api' as const,
        logicalSizeBytes: 9,
      },
      checkpoint: () => fakeCheckpoint({ retired: ['cidRetiredGone'] }),
    },
    {
      name: '黑名單清理',
      cid: () => 'cidBlacklistGone',
      meta: {
        category: 'part',
        signers: ['uploader'],
        source: 'api' as const,
        logicalSizeBytes: 9,
      },
      checkpoint: () => fakeCheckpoint({ blacklist: ['cidBlacklistGone'] }),
    },
  ])('$name：清單快照之後 CID 已不在 pinset（404）時算已取消並同步配額帳', async (row) => {
    const cid = row.cid();
    const record = { cid, meta: row.meta };
    const ctx = fakeCtx({ initialPins: [record], quotaRecords: [record] });
    expect(ctx.quota.hasRootBlock(cid, `unmeasured:${cid}`)).toBe(true);
    const unpin = ctx.cluster.unpin.bind(ctx.cluster);
    ctx.cluster.unpin = async (target, signal) => {
      if (target === cid) {
        throw new ClusterClientError('DELETE', `/pins/${target}`, 404, 'not part of the pinset');
      }
      await unpin(target, signal);
    };
    const cp = row.checkpoint();
    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, cp.state);

    expect(report.warnings).toEqual([]);
    expect(report.unpinned).toContain(cid);
    expect(ctx.quota.hasRootBlock(cid, `unmeasured:${cid}`)).toBe(false);
  });

  it('DMCA 下架期間 CID 的清理：Cluster 回 404 時視為已取消', async () => {
    const residual = fakeDagCid('cidTakenDownGone');
    const ctx = fakeCtx({
      initialPins: [{ cid: residual, meta: { category: 'part', source: 'api' } }],
      takenDownCids: [residual],
    });
    const unpin = ctx.cluster.unpin.bind(ctx.cluster);
    ctx.cluster.unpin = async (cid, signal) => {
      if (cid === residual) {
        throw new ClusterClientError(
          'DELETE',
          `/pins/${cid}`,
          404,
          'pin is not part of the pinset',
        );
      }
      await unpin(cid, signal);
    };
    const cp = fakeCheckpoint();
    const report = await reconcileCheckpoint(ctx, cp.checkpoint, cp.state, undefined);
    expect(report.warnings).toEqual([]);
    expect(report.unpinned).toContain(residual);
  });
});
