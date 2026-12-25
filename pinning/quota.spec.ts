import { describe, expect, it } from 'vitest';
import { QuotaLedger } from './quota';
import { availableQuotaLedger } from './quota.test-support';

const limits = { perSignerMaxPins: 2, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 };
const rec = (cid: string, signer: string, logicalSizeBytes: number) => ({
  cid,
  meta: {
    category: 'part',
    signers: [signer],
    logicalSizeBytes,
    source: 'api' as const,
  },
});

describe('QuotaLedger', () => {
  it('以內容 CID 查根：列出保存它的全部根；沒有 metadata.content 的 pin 以自己的 CID 為內容', () => {
    const q = availableQuotaLedger(limits);
    const work = (cid: string, signer: string) => {
      const base = rec(cid, signer, 1);
      return { ...base, meta: { ...base.meta, content: 'shared' } };
    };
    q.recordPin(work('w1', 's1'));
    q.recordPin(work('w2', 's2'));
    q.recordPin(rec('plain', 's1', 1));
    expect(q.rootsOfContent('shared')).toEqual(['w1', 'w2']);
    expect(q.rootsOfContent('plain')).toEqual(['plain']);
    expect(q.rootsOfContent('w1')).toEqual([]);
    expect(q.contentOf('w1')).toBe('shared');
    expect(q.contentOf('plain')).toBe('plain');
    q.recordUnpin('w1');
    expect(q.contentOf('w1')).toBeUndefined();
    expect(q.rootsOfContent('shared')).toEqual(['w2']);
  });

  it('件數上限：第 3 件拒、unpin 後放行', () => {
    const q = availableQuotaLedger(limits);
    q.recordPin(rec('c1', 's1', 10));
    q.recordPin(rec('c2', 's1', 10));
    expect(
      q.admit({ cid: 'c3', signers: ['s1'], logicalSizeBytes: 10, physicalSizeBytes: 10 }),
    ).toEqual({ allowed: false, reason: 'signer-pins' });
    q.recordUnpin('c1');
    expect(
      q.admit({ cid: 'c3', signers: ['s1'], logicalSizeBytes: 10, physicalSizeBytes: 10 }).allowed,
    ).toBe(true);
  });

  it('簽署者上限只看 logical bytes，global 上限只看 physical bytes 且包含 auto pin', () => {
    const q = availableQuotaLedger(limits);
    expect(
      q.admit({
        cid: 'too-logical',
        signers: ['s1'],
        logicalSizeBytes: 2 * 1024 ** 3,
        physicalSizeBytes: 1,
      }).reason,
    ).toBe('signer-size');
    q.recordPin(
      {
        cid: 'a1',
        meta: { category: 'checkpoint', source: 'auto', logicalSizeBytes: 2 * 1024 ** 4 },
      },
      [{ cid: 'a1-block', sizeBytes: 1024 ** 4 }],
    );
    expect(
      q.admit({ cid: 'global-full', signers: ['s1'], logicalSizeBytes: 10, physicalSizeBytes: 1 })
        .reason,
    ).toBe('global-size');
  });

  it('auto pin 沒有請求者時不計入任何簽署者；有請求者時照件數與容量計入那位請求者', () => {
    const q = availableQuotaLedger({ ...limits, perSignerMaxPins: 1 });
    q.recordPin(
      {
        cid: 'checkpoint',
        meta: { category: 'checkpoint', source: 'auto', logicalSizeBytes: 1024 ** 3 },
      },
      [{ cid: 'checkpoint-block', sizeBytes: 1 }],
    );
    expect(
      q.admit({ cid: 'c1', signers: ['s1'], logicalSizeBytes: 1, physicalSizeBytes: 1 }),
    ).toEqual({ allowed: true });
    q.recordPin(
      {
        cid: 'auto',
        meta: {
          category: 'part',
          signers: ['s1'],
          source: 'auto',
          logicalSizeBytes: 1024 ** 3,
        },
      },
      [{ cid: 'auto-block', sizeBytes: 1 }],
    );
    expect(
      q.admit({ cid: 'c1', signers: ['s1'], logicalSizeBytes: 1, physicalSizeBytes: 1 }),
    ).toEqual({ allowed: false, reason: 'signer-pins' });
  });

  it('同一筆 pin 的每位請求者各計一件與完整容量，實體容量只計一次；集合變更後跟著更新', () => {
    const q = availableQuotaLedger({
      perSignerMaxPins: 1,
      perSignerMaxSizeGb: 1,
      globalMaxSizeTb: 1,
    });
    const shared = (signers: string[]) => ({
      cid: 'work',
      meta: { category: 'part', signers, source: 'api' as const, logicalSizeBytes: 100 },
    });
    const probe = (signer: string) =>
      q.admit({ cid: 'next', signers: [signer], logicalSizeBytes: 1, physicalSizeBytes: 1 });
    const full = { allowed: false, reason: 'signer-pins' };

    q.recordPin(shared(['s1']), [{ cid: 'work-block', sizeBytes: 80 }]);
    q.updateRecord(shared(['s1', 's2']));
    expect([probe('s1'), probe('s2')]).toEqual([full, full]);
    expect(q.snapshot()).toMatchObject({
      totalPins: 1,
      totalLogicalSizeBytes: 100,
      physicalSizeBytes: 80,
    });
    expect(q.hasRootBlock('work', 'work-block')).toBe(true);

    q.updateRecord(shared(['s2']));
    expect([probe('s1'), probe('s2')]).toEqual([{ allowed: true }, full]);
    q.recordUnpin('work');
    expect(probe('s2')).toEqual({ allowed: true });
    expect(q.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
  });

  it('保留含多位請求者時每一位都要在上限內；保留期間占用每一位的額度', () => {
    const q = availableQuotaLedger({
      perSignerMaxPins: 1,
      perSignerMaxSizeGb: 1,
      globalMaxSizeTb: 1,
    });
    q.recordPin(rec('taken', 's2', 1));
    const both = {
      cid: 'work',
      signers: ['s1', 's2'],
      logicalSizeBytes: 1,
      physicalSizeBytes: 1,
    };
    expect(q.reserve(both)).toEqual({ allowed: false, reason: 'signer-pins' });
    q.recordUnpin('taken');
    const reservation = q.reserve(both);
    expect(reservation.allowed).toBe(true);
    for (const signer of ['s1', 's2']) {
      expect(
        q.admit({ cid: 'next', signers: [signer], logicalSizeBytes: 1, physicalSizeBytes: 1 }),
        signer,
      ).toEqual({ allowed: false, reason: 'signer-pins' });
    }
  });

  it('同一 CID 的變更權依取得順序交接，不同 CID 互不等待；重複釋放無作用', async () => {
    const q = availableQuotaLedger(limits);
    const order: string[] = [];
    const first = await q.lockCid('a');
    const second = q.lockCid('a').then((unlock) => {
      order.push('second');
      return unlock;
    });
    const third = q.lockCid('a').then((unlock) => {
      order.push('third');
      return unlock;
    });
    (await q.lockCid('b'))();
    await Promise.resolve();
    expect(order).toEqual([]);
    first();
    first();
    const unlockSecond = await second;
    await Promise.resolve();
    expect(order).toEqual(['second']);
    unlockSecond();
    (await third)();
    expect(order).toEqual(['second', 'third']);
  });

  it('前一位釋放時還有人在等：之後才來的排在他們後面', async () => {
    const q = availableQuotaLedger(limits);
    const first = await q.lockCid('a');
    const second = q.lockCid('a');
    first();
    const unlockSecond = await second;
    let lastAcquired = false;
    const last = q.lockCid('a').then((unlock) => {
      lastAcquired = true;
      return unlock;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(lastAcquired).toBe(false);
    unlockSecond();
    (await last)();
    expect(lastAcquired).toBe(true);
  });

  it('updateRecord 對沒有入帳的 CID 不建立帳目', () => {
    const q = availableQuotaLedger(limits);
    q.updateRecord(rec('unknown', 's1', 100));
    expect(q.hasPin('unknown')).toBe(false);
    expect(q.snapshot().totalPins).toBe(0);
  });

  it('記錄重複列出同一位請求者時只計一次', () => {
    const q = availableQuotaLedger({ ...limits, perSignerMaxPins: 2 });
    const base = rec('work', 's1', 100);
    q.recordPin({ ...base, meta: { ...base.meta, signers: ['s1', 's1'] } });
    expect(
      q.admit({ cid: 'next', signers: ['s1'], logicalSizeBytes: 1, physicalSizeBytes: 1 }),
    ).toEqual({ allowed: true });
  });

  it('recheck 的請求者與保留時不同：回 reservation-exceeded', () => {
    const q = availableQuotaLedger(limits);
    const input = { cid: 'work', signers: ['s1'], logicalSizeBytes: 10, physicalSizeBytes: 10 };
    const reservation = q.reserve(input);
    if (!reservation.allowed) throw new Error('fixture reservation must be allowed');
    expect(q.recheck(reservation.reservationId, { ...input, signers: ['s2'] })).toEqual({
      allowed: false,
      reason: 'reservation-exceeded',
    });
    expect(q.recheck(reservation.reservationId, input)).toEqual({ allowed: true });
  });

  it('重建期間變更請求者集合：重建完成後以變更後的集合與量得的區塊入帳', () => {
    const q = availableQuotaLedger({
      perSignerMaxPins: 1,
      perSignerMaxSizeGb: 1,
      globalMaxSizeTb: 1,
    });
    const id = q.beginRebuild();
    const base = rec('work', 's1', 100);
    q.updateRecord({ ...base, meta: { ...base.meta, signers: ['s2'] } });
    expect(
      q.completeRebuild(id, [{ record: base, blocks: [{ cid: 'work-block', sizeBytes: 80 }] }]),
    ).toBe(true);
    expect(q.hasRootBlock('work', 'work-block')).toBe(true);
    expect(q.snapshot()).toMatchObject({ totalPins: 1, physicalSizeBytes: 80 });
    const probe = (signer: string) =>
      q.admit({ cid: 'next', signers: [signer], logicalSizeBytes: 1, physicalSizeBytes: 1 });
    expect(probe('s1')).toEqual({ allowed: true });
    expect(probe('s2')).toEqual({ allowed: false, reason: 'signer-pins' });
  });

  it('同 CID replacement admission 先扣舊帳，不增加件數或重複 physical attribution', () => {
    const q = availableQuotaLedger({ ...limits, perSignerMaxPins: 1 });
    q.recordPin(rec('same', 's1', 100), [{ cid: 'same-block', sizeBytes: 80 }]);
    expect(q.physicalSizeBytesFor('same')).toBe(80);

    expect(
      q.admit({ cid: 'same', signers: ['s1'], logicalSizeBytes: 120, physicalSizeBytes: 80 }),
    ).toEqual({ allowed: true });
    q.recordPin(rec('same', 's1', 120), [{ cid: 'same-block', sizeBytes: 80 }]);

    expect(q.snapshot()).toEqual({
      totalPins: 1,
      totalLogicalSizeBytes: 120,
      physicalSizeBytes: 80,
      globalMaxSizeBytes: 1024 ** 4,
      acceptingPins: true,
    });
  });

  it('一建立是不可用的：reservation 與 admit 都被拒，入帳與移除照常；完成一次重建後才收件', () => {
    const q = new QuotaLedger(limits);
    const admission = { cid: 'c2', signers: ['s1'], logicalSizeBytes: 10, physicalSizeBytes: 10 };
    expect(q.isAccountingAvailable()).toBe(false);
    expect(q.reserve(admission)).toEqual({ allowed: false, reason: 'accounting-unavailable' });
    expect(q.admit(admission)).toEqual({ allowed: false, reason: 'accounting-unavailable' });
    expect(q.snapshot()).toMatchObject({ totalPins: 0, acceptingPins: false });
    q.recordPin(rec('c1', 's1', 10));
    expect(q.snapshot()).toMatchObject({ totalPins: 1, acceptingPins: false });
    q.recordUnpin('c1');
    expect(q.snapshot()).toMatchObject({ totalPins: 0, acceptingPins: false });

    expect(q.completeRebuild(q.beginRebuild(), [])).toBe(true);
    expect(q.isAccountingAvailable()).toBe(true);
    expect(q.reserve(admission).allowed).toBe(true);
    expect(q.snapshot().acceptingPins).toBe(true);
  });

  it('in-flight reservation 會占住額度，失敗 release 後才讓下一筆進入', () => {
    const q = availableQuotaLedger({ ...limits, perSignerMaxPins: 1 });
    const first = q.reserve({
      cid: 'c1',
      signers: ['s1'],
      logicalSizeBytes: 100,
      physicalSizeBytes: 100,
    });
    expect(first.allowed).toBe(true);
    expect(
      q.reserve({ cid: 'c2', signers: ['s1'], logicalSizeBytes: 100, physicalSizeBytes: 100 }),
    ).toEqual({ allowed: false, reason: 'signer-pins' });

    if (!first.allowed) throw new Error('fixture reservation must be allowed');
    q.release(first.reservationId);
    expect(
      q.reserve({ cid: 'c2', signers: ['s1'], logicalSizeBytes: 100, physicalSizeBytes: 100 })
        .allowed,
    ).toBe(true);
  });

  it('measured recheck 與 commit 以實量取代保留量，且同 CID 不能同時保留兩次', () => {
    const q = availableQuotaLedger(limits);
    const reserved = q.reserve({
      cid: 'c1',
      signers: ['s1'],
      logicalSizeBytes: 100,
      physicalSizeBytes: 100,
    });
    if (!reserved.allowed) throw new Error('fixture reservation must be allowed');
    expect(
      q.reserve({ cid: 'c1', signers: ['s1'], logicalSizeBytes: 100, physicalSizeBytes: 100 }),
    ).toEqual({ allowed: false, reason: 'in-flight' });

    const measured = { cid: 'c1', signers: ['s1'], logicalSizeBytes: 60, physicalSizeBytes: 40 };
    expect(q.recheck(reserved.reservationId, measured)).toEqual({ allowed: true });
    q.commit(reserved.reservationId, rec('c1', 's1', 60), [{ cid: 'c1-block', sizeBytes: 40 }]);
    expect(q.snapshot()).toMatchObject({
      totalPins: 1,
      totalLogicalSizeBytes: 60,
      physicalSizeBytes: 40,
    });
  });

  it('兩個 roots 共用 child 時只計一次；任一 unpin 順序都保留仍被引用的 bytes', () => {
    const shared = { cid: 'shared-child', sizeBytes: 30 };
    const rootA = { cid: 'root-a-block', sizeBytes: 10 };
    const rootB = { cid: 'root-b-block', sizeBytes: 20 };

    const build = (): QuotaLedger => {
      const q = availableQuotaLedger(limits);
      q.recordPin(rec('root-a', 's1', 40), [rootA, shared]);
      q.recordPin(rec('root-b', 's2', 50), [rootB, shared]);
      expect(q.snapshot().physicalSizeBytes).toBe(60);
      return q;
    };

    const aFirst = build();
    aFirst.recordUnpin('root-a');
    expect(aFirst.snapshot().physicalSizeBytes).toBe(50);
    aFirst.recordUnpin('root-b');
    expect(aFirst.snapshot().physicalSizeBytes).toBe(0);

    const bFirst = build();
    bFirst.recordUnpin('root-b');
    expect(bFirst.snapshot().physicalSizeBytes).toBe(40);
    bFirst.recordUnpin('root-a');
    expect(bFirst.snapshot().physicalSizeBytes).toBe(0);
  });

  it('root-scoped 讀取只承認仍入帳 root 自己的 traversal blocks', () => {
    const q = availableQuotaLedger(limits);
    const shared = { cid: 'shared-child', sizeBytes: 30 };
    q.recordPin(rec('root-a', 's1', 40), [{ cid: 'root-a', sizeBytes: 10 }, shared]);
    q.recordPin(rec('root-b', 's2', 50), [{ cid: 'root-b', sizeBytes: 20 }, shared]);

    expect(q.hasRootBlock('root-a', 'root-a')).toBe(true);
    expect(q.hasRootBlock('root-a', 'shared-child')).toBe(true);
    expect(q.hasRootBlock('root-a', 'root-b')).toBe(false);
    expect(q.hasRootBlock('missing-root', 'shared-child')).toBe(false);

    q.recordUnpin('root-a');
    expect(q.hasRootBlock('root-a', 'shared-child')).toBe(false);
    expect(q.hasRootBlock('root-b', 'shared-child')).toBe(true);
  });

  it('以量得的結果重建與增量 block index 一致；之後的重建沒有完成時 reservation fail-closed', () => {
    const blocks = [
      { cid: 'root-block', sizeBytes: 10 },
      { cid: 'child-block', sizeBytes: 30 },
    ];
    const record = rec('root', 's1', 40);
    const incremental = availableQuotaLedger(limits);
    incremental.recordPin(record, blocks);

    const rebuilt = availableQuotaLedger(limits);
    expect(rebuilt.completeRebuild(rebuilt.beginRebuild(), [{ record, blocks }])).toBe(true);
    expect(rebuilt.snapshot()).toEqual(incremental.snapshot());

    rebuilt.abortRebuild(rebuilt.beginRebuild());
    expect(
      rebuilt.reserve({ cid: 'next', signers: ['s1'], logicalSizeBytes: 1, physicalSizeBytes: 1 }),
    ).toEqual({ allowed: false, reason: 'accounting-unavailable' });
    expect(rebuilt.snapshot().acceptingPins).toBe(false);
  });

  it('實量 recheck 與 commit 只為尚未被其他 root 引用的 blocks 保留及入帳', () => {
    const q = availableQuotaLedger(limits);
    const shared = { cid: 'shared', sizeBytes: 30 };
    q.recordPin(rec('root-a', 's1', 40), [{ cid: 'root-a-block', sizeBytes: 10 }, shared]);

    const reserved = q.reserve({
      cid: 'root-b',
      signers: ['s2'],
      logicalSizeBytes: 50,
      physicalSizeBytes: 50,
    });
    expect(reserved.allowed).toBe(true);
    if (!reserved.allowed) return;

    const measuredBlocks = [{ cid: 'root-b-block', sizeBytes: 20 }, shared];
    const measured = {
      cid: 'root-b',
      signers: ['s2'],
      logicalSizeBytes: 50,
      physicalSizeBytes: 20,
      blocks: measuredBlocks,
    };
    expect(q.recheck(reserved.reservationId, measured)).toEqual({ allowed: true });
    q.commit(reserved.reservationId, rec('root-b', 's2', 50), measuredBlocks);
    expect(q.snapshot().physicalSizeBytes).toBe(60);
  });

  it('沒有逐 block 實量的入帳以 logicalSizeBytes 計入 global physical', () => {
    const q = availableQuotaLedger(limits);
    q.recordPin(rec('plain', 's1', 33));
    expect(q.physicalSizeBytesFor('plain')).toBe(33);
    expect(q.snapshot()).toMatchObject({ totalLogicalSizeBytes: 33, physicalSizeBytes: 33 });
  });
});

describe('QuotaLedger：保留期間移除同一 CID 的既有帳目', () => {
  /** 帳裡已有 s1 的 `x`（60 bytes），再對 `x` 建立一筆保留。 */
  const reservedOverLedgered = (limitsOverride: Partial<typeof limits>) => {
    const q = availableQuotaLedger({ ...limits, ...limitsOverride });
    q.recordPin(rec('x', 's1', 60), [{ cid: 'x-block', sizeBytes: 60 }]);
    const reserved = q.reserve({
      cid: 'x',
      signers: ['s1'],
      logicalSizeBytes: 60,
      physicalSizeBytes: 60,
    });
    if (!reserved.allowed) throw new Error('fixture reservation must be allowed');
    q.recordUnpin('x');
    return { q, reservationId: reserved.reservationId };
  };
  const commitX = (q: QuotaLedger, reservationId: string): void => {
    q.commit(reservationId, rec('x', 's1', 60), [{ cid: 'x-block', sizeBytes: 60 }]);
  };

  it('釋出的 global physical 額度留在這筆保留：其他保留超過上限時被拒，提交後不超過上限', () => {
    const { q, reservationId } = reservedOverLedgered({ globalMaxSizeTb: 100 / 1024 ** 4 });
    expect(
      q.reserve({ cid: 'y', signers: ['s2'], logicalSizeBytes: 50, physicalSizeBytes: 50 }),
    ).toEqual({ allowed: false, reason: 'global-size' });
    commitX(q, reservationId);
    expect(q.snapshot().physicalSizeBytes).toBe(60);
  });

  it('釋出的件數額度留在這筆保留：同一 signer 的其他保留超過件數上限時被拒', () => {
    const { q, reservationId } = reservedOverLedgered({ perSignerMaxPins: 1 });
    expect(
      q.reserve({ cid: 'z', signers: ['s1'], logicalSizeBytes: 1, physicalSizeBytes: 1 }),
    ).toEqual({ allowed: false, reason: 'signer-pins' });
    commitX(q, reservationId);
    expect(q.snapshot().totalPins).toBe(1);
  });

  it('釋出的 logical 額度留在這筆保留：同一 signer 的其他保留超過大小上限時被拒', () => {
    const { q, reservationId } = reservedOverLedgered({ perSignerMaxSizeGb: 100 / 1024 ** 3 });
    expect(
      q.reserve({ cid: 'z', signers: ['s1'], logicalSizeBytes: 50, physicalSizeBytes: 50 }),
    ).toEqual({ allowed: false, reason: 'signer-size' });
    commitX(q, reservationId);
    expect(q.snapshot().totalLogicalSizeBytes).toBe(60);
  });

  it('移除的是其他 CID 時，以逐 block 實量保留的增量照當下的帳重算', () => {
    const shared = { cid: 'shared', sizeBytes: 30 };
    const q = availableQuotaLedger({ ...limits, globalMaxSizeTb: 100 / 1024 ** 4 });
    q.recordPin(rec('a', 's1', 30), [shared]);
    const blocks = [shared, { cid: 'b-block', sizeBytes: 20 }];
    const reserved = q.reserve({
      cid: 'b',
      signers: ['s2'],
      logicalSizeBytes: 50,
      physicalSizeBytes: 50,
      blocks,
    });
    expect(reserved.allowed).toBe(true);
    q.recordUnpin('a');
    // 帳是空的，b 的保留是 50：再保留 51 會超過 100。
    expect(
      q.reserve({ cid: 'c', signers: ['s3'], logicalSizeBytes: 51, physicalSizeBytes: 51 }),
    ).toEqual({ allowed: false, reason: 'global-size' });
    expect(
      q.reserve({ cid: 'c', signers: ['s3'], logicalSizeBytes: 50, physicalSizeBytes: 50 }).allowed,
    ).toBe(true);
  });
});

describe('QuotaLedger：進行中保留依變動後的帳重算', () => {
  /** global 上限 100 bytes；帳裡有 s1 的 `x`（block 合計 60），再對 `x` 保留 physical 60（增量 0）。 */
  const reservedOverX = () => {
    const q = availableQuotaLedger({ ...limits, globalMaxSizeTb: 100 / 1024 ** 4 });
    q.recordPin(rec('x', 's1', 60), [{ cid: 'x-block', sizeBytes: 60 }]);
    const reserved = q.reserve({
      cid: 'x',
      signers: ['s1'],
      logicalSizeBytes: 60,
      physicalSizeBytes: 60,
    });
    if (!reserved.allowed) throw new Error('fixture reservation must be allowed');
    return q;
  };
  /** 帳 20 bytes、`x` 的保留增量 40：再保留 40 剛好到上限，41 超過。 */
  const expectRemaining40 = (q: QuotaLedger): void => {
    expect(
      q.admit({ cid: 'y', signers: ['s2'], logicalSizeBytes: 41, physicalSizeBytes: 41 }),
    ).toEqual({ allowed: false, reason: 'global-size' });
    expect(
      q.admit({ cid: 'y', signers: ['s2'], logicalSizeBytes: 40, physicalSizeBytes: 40 }).allowed,
    ).toBe(true);
  };

  it('沒有逐 block 實量的保留扣的是既有 block 合計，不是既有 logical', () => {
    const q = availableQuotaLedger({ ...limits, globalMaxSizeTb: 400 / 1024 ** 4 });
    q.recordPin(rec('x', 's1', 100), [
      { cid: 'x-a', sizeBytes: 150 },
      { cid: 'x-b', sizeBytes: 150 },
    ]);
    // 帳 300＋增量 350−300＝50，共 350。
    expect(
      q.reserve({ cid: 'x', signers: ['s1'], logicalSizeBytes: 100, physicalSizeBytes: 350 })
        .allowed,
    ).toBe(true);
    expect(
      q.admit({ cid: 'y', signers: ['s2'], logicalSizeBytes: 51, physicalSizeBytes: 51 }),
    ).toEqual({ allowed: false, reason: 'global-size' });
    expect(
      q.admit({ cid: 'y', signers: ['s2'], logicalSizeBytes: 50, physicalSizeBytes: 50 }).allowed,
    ).toBe(true);
  });

  it('同一 CID 取代入帳後，保留依取代後的帳重算', () => {
    const q = reservedOverX();
    q.recordPin(rec('x', 's1', 20), [{ cid: 'x-small', sizeBytes: 20 }]);
    expectRemaining40(q);
  });

  it('重建完成換帳後，保留依換帳後的內容重算', () => {
    const q = reservedOverX();
    expect(
      q.completeRebuild(q.beginRebuild(), [
        { record: rec('x', 's1', 20), blocks: [{ cid: 'x-small', sizeBytes: 20 }] },
      ]),
    ).toBe(true);
    expectRemaining40(q);
  });
});

describe('QuotaLedger：重建', () => {
  const shared = { cid: 'shared', sizeBytes: 30 };
  const entryA = {
    record: rec('root-a', 's1', 40),
    blocks: [{ cid: 'root-a-block', sizeBytes: 10 }, shared],
  };
  const entryB = {
    record: rec('root-b', 's2', 50),
    blocks: [{ cid: 'root-b-block', sizeBytes: 20 }, shared],
  };
  const admission = { cid: 'next', signers: ['s3'], logicalSizeBytes: 1, physicalSizeBytes: 1 };
  const reference = (): QuotaLedger => {
    const q = availableQuotaLedger(limits);
    q.recordPin(entryA.record, entryA.blocks);
    q.recordPin(entryB.record, entryB.blocks);
    return q;
  };

  it('開始到完成之前帳不可用；完成後帳可用，內容與逐筆入帳相同', () => {
    const q = availableQuotaLedger(limits);
    expect(q.isAccountingAvailable()).toBe(true);
    const id = q.beginRebuild();
    expect(q.isAccountingAvailable()).toBe(false);
    expect(q.reserve(admission)).toEqual({ allowed: false, reason: 'accounting-unavailable' });
    expect(q.admit(admission)).toEqual({ allowed: false, reason: 'accounting-unavailable' });
    expect(q.snapshot().acceptingPins).toBe(false);

    expect(q.completeRebuild(id, [entryA, entryB])).toBe(true);
    expect(q.isAccountingAvailable()).toBe(true);
    expect(q.snapshot()).toEqual(reference().snapshot());
    expect(q.snapshot().physicalSizeBytes).toBe(60);
    expect(q.reserve(admission).allowed).toBe(true);
  });

  it('重複重建不重複計入：每次完成都以量得的結果取代已入帳的內容，不在結果裡的 root 不留', () => {
    const q = availableQuotaLedger(limits);
    q.recordPin(rec('gone', 's2', 7), [{ cid: 'gone-block', sizeBytes: 7 }]);
    q.recordPin(rec('gone-too', 's2', 7), [{ cid: 'gone-too-block', sizeBytes: 7 }]);
    for (let round = 0; round < 3; round += 1) {
      expect(q.completeRebuild(q.beginRebuild(), [entryA, entryB])).toBe(true);
      expect(q.snapshot()).toEqual(reference().snapshot());
    }
    expect(q.hasRootBlock('gone', 'gone-block')).toBe(false);
    expect(q.physicalSizeBytesFor('root-a')).toBe(40);
    // 個人配額同樣整本取代、只計一次：s1 與 s2 各有一件，在上限 2 件之內各能再放一件、放不下兩件。
    for (const signer of ['s1', 's2']) {
      const one = q.reserve({
        cid: `${signer}-one`,
        signers: [signer],
        logicalSizeBytes: 1,
        physicalSizeBytes: 1,
      });
      expect(one.allowed, signer).toBe(true);
      expect(
        q.admit({
          cid: `${signer}-two`,
          signers: [signer],
          logicalSizeBytes: 1,
          physicalSizeBytes: 1,
        }),
        signer,
      ).toEqual({ allowed: false, reason: 'signer-pins' });
      if (one.allowed) q.release(one.reservationId);
    }
    expect(q.completeRebuild(q.beginRebuild(), [])).toBe(true);
    expect(q.snapshot()).toMatchObject({
      totalPins: 0,
      totalLogicalSizeBytes: 0,
      physicalSizeBytes: 0,
    });
  });

  it('放棄的重建不改內容，帳維持不可用；之後再重建一次即可用', () => {
    const q = reference();
    const before = q.snapshot();
    const id = q.beginRebuild();
    q.abortRebuild(id);
    expect(q.isAccountingAvailable()).toBe(false);
    expect(q.snapshot()).toEqual({ ...before, acceptingPins: false });
    // 已放棄的那一次不能再完成。
    expect(q.completeRebuild(id, [])).toBe(false);
    expect(q.snapshot()).toEqual({ ...before, acceptingPins: false });

    expect(q.completeRebuild(q.beginRebuild(), [entryA])).toBe(true);
    expect(q.isAccountingAvailable()).toBe(true);
    expect(q.snapshot().totalPins).toBe(1);
  });

  it('被較新的一次取代的重建不能完成也不能放棄較新的那一次', () => {
    const q = availableQuotaLedger(limits);
    const first = q.beginRebuild();
    const second = q.beginRebuild();
    expect(second).not.toBe(first);
    expect(q.completeRebuild(first, [entryA])).toBe(false);
    expect(q.isAccountingAvailable()).toBe(false);
    expect(q.snapshot().totalPins).toBe(0);
    q.abortRebuild(first);
    expect(q.completeRebuild(second, [entryB])).toBe(true);
    expect(q.hasRootBlock('root-b', 'shared')).toBe(true);
    expect(q.hasRootBlock('root-a', 'shared')).toBe(false);
  });

  it('重建進行中移除的 root 不因為列表較早取得而被加回', () => {
    const q = availableQuotaLedger(limits);
    const id = q.beginRebuild();
    // 列表取得之後、完成之前，root-a 被 unpin。
    q.recordUnpin('root-a');
    expect(q.completeRebuild(id, [entryA, entryB])).toBe(true);
    const expected = availableQuotaLedger(limits);
    expected.recordPin(entryB.record, entryB.blocks);
    expect(q.snapshot()).toEqual(expected.snapshot());
    expect(q.hasRootBlock('root-a', 'shared')).toBe(false);

    // 上一次重建期間的移除不影響下一次：root-a 仍在 Cluster 時下一次重建照樣載入。
    expect(q.completeRebuild(q.beginRebuild(), [entryA, entryB])).toBe(true);
    expect(q.snapshot()).toEqual(reference().snapshot());
  });

  it('重建進行中入帳的 root 在完成後保留，內容以入帳時為準；先入帳後移除的不留，先移除後入帳的保留', () => {
    const q = availableQuotaLedger(limits);
    const reserved = q.reserve({
      cid: 'root-b',
      signers: ['s2'],
      logicalSizeBytes: 50,
      physicalSizeBytes: 50,
    });
    expect(reserved.allowed).toBe(true);
    if (!reserved.allowed) return;
    const id = q.beginRebuild();
    // 重建開始前取得保留的 pin 在重建進行中提交。
    q.commit(reserved.reservationId, entryB.record, entryB.blocks);
    q.recordPin(rec('transient', 's1', 5), [{ cid: 'transient-block', sizeBytes: 5 }]);
    q.recordUnpin('transient');
    q.recordUnpin('root-a');
    q.recordPin(entryA.record, entryA.blocks);
    // 列表較早取得：沒有 root-b，root-a 的量測是舊的，transient 還在。
    expect(
      q.completeRebuild(id, [
        { record: rec('root-a', 's1', 999), blocks: [{ cid: 'stale', sizeBytes: 999 }] },
        {
          record: rec('transient', 's1', 5),
          blocks: [{ cid: 'transient-block', sizeBytes: 5 }],
        },
      ]),
    ).toBe(true);
    expect(q.snapshot()).toEqual(reference().snapshot());
    // 入帳時的逐 block 實量一併保留。
    expect(q.hasRootBlock('root-b', 'root-b-block')).toBe(true);
    expect(q.hasRootBlock('root-a', 'shared')).toBe(true);
    expect(q.hasRootBlock('root-a', 'stale')).toBe(false);
    expect(q.hasRootBlock('transient', 'transient-block')).toBe(false);
  });

  it('沒有逐 block 實量的入帳在重建進行中同樣保留', () => {
    const q = availableQuotaLedger(limits);
    const id = q.beginRebuild();
    q.recordPin(rec('plain', 's1', 12));
    expect(q.completeRebuild(id, [])).toBe(true);
    const expected = availableQuotaLedger(limits);
    expected.recordPin(rec('plain', 's1', 12));
    expect(q.snapshot()).toEqual(expected.snapshot());
    expect(q.physicalSizeBytesFor('plain')).toBe(12);
  });

  it('還沒結束就被下一次取代的重建，期間的移除不帶到下一次：下一次載入它量到的每一筆', () => {
    const q = availableQuotaLedger(limits);
    q.beginRebuild();
    q.recordUnpin('root-a');
    // 上一次沒有完成也沒有放棄，直接開始下一次。
    const second = q.beginRebuild();
    expect(q.completeRebuild(second, [entryA, entryB])).toBe(true);
    expect(q.snapshot()).toEqual(reference().snapshot());
    expect(q.hasRootBlock('root-a', 'shared')).toBe(true);
  });

  it('重建進行中對已入帳的 root 再入帳一次：完成後這個 root 保留，內容以再入帳時為準', () => {
    const q = reference();
    const id = q.beginRebuild();
    q.recordPin(rec('root-a', 's1', 41), [{ cid: 'root-a-renewed', sizeBytes: 41 }]);
    // 列表較早取得：root-a 的量測是再入帳之前的。
    expect(q.completeRebuild(id, [entryA, entryB])).toBe(true);
    expect(q.snapshot().totalPins).toBe(2);
    expect(q.hasRootBlock('root-a', 'root-a-renewed')).toBe(true);
    expect(q.hasRootBlock('root-a', 'root-a-block')).toBe(false);
    expect(q.physicalSizeBytesFor('root-a')).toBe(41);
    // 列表裡沒有這個 root 時同樣保留。
    const again = q.beginRebuild();
    q.recordPin(rec('root-a', 's1', 41), [{ cid: 'root-a-renewed', sizeBytes: 41 }]);
    expect(q.completeRebuild(again, [entryB])).toBe(true);
    expect(q.snapshot().totalPins).toBe(2);
    expect(q.hasRootBlock('root-a', 'root-a-renewed')).toBe(true);
  });

  it('尚未提交的保留不受重建影響：完成後仍占額度，也能照常提交', () => {
    const q = availableQuotaLedger(limits);
    const reserved = q.reserve({
      cid: 'root-b',
      signers: ['s2'],
      logicalSizeBytes: 50,
      physicalSizeBytes: 50,
    });
    expect(reserved.allowed).toBe(true);
    if (!reserved.allowed) return;
    expect(q.completeRebuild(q.beginRebuild(), [entryA])).toBe(true);
    expect(
      q.reserve({ cid: 'root-b', signers: ['s2'], logicalSizeBytes: 1, physicalSizeBytes: 1 }),
    ).toEqual({ allowed: false, reason: 'in-flight' });
    q.commit(reserved.reservationId, entryB.record, entryB.blocks);
    expect(q.snapshot()).toEqual(reference().snapshot());
  });

  it('量得的結果互相矛盾時完成失敗：內容不變、帳維持不可用，這一次重建結束', () => {
    const q = reference();
    const before = q.snapshot();
    const id = q.beginRebuild();
    expect(() =>
      q.completeRebuild(id, [
        entryA,
        { record: entryB.record, blocks: [{ cid: 'shared', sizeBytes: 31 }] },
      ]),
    ).toThrow('conflicting quota block size: shared');
    expect(q.isAccountingAvailable()).toBe(false);
    expect(q.snapshot()).toEqual({ ...before, acceptingPins: false });
    expect(q.completeRebuild(id, [])).toBe(false);
    // 這一次重建已經結束，之後的移除不記到下一次：下一次重建載入它量到的每一筆。
    q.recordUnpin('root-a');
    expect(q.completeRebuild(q.beginRebuild(), [entryA, entryB])).toBe(true);
    expect(q.snapshot()).toEqual(reference().snapshot());
  });
});

describe('QuotaLedger：只做 CID 互斥的保留', () => {
  const admission = (cid: string) => ({
    cid,
    signers: ['s1'],
    logicalSizeBytes: 1,
    physicalSizeBytes: 1,
  });

  it('持有期間同一 CID 的 reserve 與 holdCid 回 in-flight、hasReservation 為 true；其他 CID 不受影響', () => {
    const q = availableQuotaLedger(limits);
    const hold = q.holdCid('held');
    expect(hold.allowed).toBe(true);
    expect(q.hasReservation('held')).toBe(true);
    expect(q.reserve(admission('held'))).toEqual({ allowed: false, reason: 'in-flight' });
    expect(q.holdCid('held')).toEqual({ allowed: false, reason: 'in-flight' });
    expect(q.reserve(admission('other')).allowed).toBe(true);
  });

  it('同一 CID 已有一般保留時 holdCid 回 in-flight', () => {
    const q = availableQuotaLedger(limits);
    expect(q.reserve(admission('reserved')).allowed).toBe(true);
    expect(q.holdCid('reserved')).toEqual({ allowed: false, reason: 'in-flight' });
  });

  it('不計用量：實體用量差 1 byte 到全域上限時，持有期間與帳重算之後快照與 1 byte 的提案判定不變', () => {
    const q = availableQuotaLedger(limits);
    q.recordPin(rec('c1', 's1', 10), [{ cid: 'c1', sizeBytes: 1024 ** 4 - 11 }]);
    q.recordPin(rec('c3', 's2', 10), [{ cid: 'c3', sizeBytes: 10 }]);
    const oneByte = { cid: 'c2', logicalSizeBytes: 1, physicalSizeBytes: 1 };
    expect(q.admit(oneByte)).toEqual({ allowed: true });
    const hold = q.holdCid('not-ledgered');
    expect(hold.allowed).toBe(true);
    expect(q.snapshot().acceptingPins).toBe(true);
    expect(q.admit(oneByte)).toEqual({ allowed: true });
    // 帳變動時進行中的保留依變動後的帳重算增量；重算之後這筆保留同樣不計用量。
    q.recordUnpin('c3');
    q.recordPin(rec('c3', 's2', 10), [{ cid: 'c3', sizeBytes: 10 }]);
    expect(q.snapshot().acceptingPins).toBe(true);
    expect(q.admit(oneByte)).toEqual({ allowed: true });
  });

  it('實體用量超過全域上限時 reserve 零量被拒，holdCid 成功', () => {
    const q = availableQuotaLedger(limits);
    q.recordPin(rec('big', 's2', 1), [{ cid: 'big', sizeBytes: 2 * 1024 ** 4 }]);
    expect(q.reserve({ cid: 'x', logicalSizeBytes: 0, physicalSizeBytes: 0 })).toEqual({
      allowed: false,
      reason: 'global-size',
    });
    expect(q.holdCid('x').allowed).toBe(true);
    expect(q.holdCid('big').allowed).toBe(true);
  });

  it('帳不可用時 holdCid 成功，同一 CID 互斥；重建完成之後保留還在、不計用量', () => {
    const q = new QuotaLedger(limits);
    expect(q.holdCid('c').allowed).toBe(true);
    expect(q.holdCid('c')).toEqual({ allowed: false, reason: 'in-flight' });
    expect(q.completeRebuild(q.beginRebuild(), [])).toBe(true);
    expect(q.reserve(admission('c'))).toEqual({ allowed: false, reason: 'in-flight' });
    expect(q.snapshot().acceptingPins).toBe(true);
  });

  it('release 之後同一 CID 可再 reserve 或 holdCid', () => {
    const q = availableQuotaLedger(limits);
    const hold = q.holdCid('c');
    if (!hold.allowed) throw new Error('hold rejected');
    q.release(hold.reservationId);
    expect(q.hasReservation('c')).toBe(false);
    const reserved = q.reserve(admission('c'));
    expect(reserved.allowed).toBe(true);
    if (reserved.allowed) q.release(reserved.reservationId);
    expect(q.holdCid('c').allowed).toBe(true);
  });

  it.each(['holdCid', 'reserve'] as const)(
    '重建期間與重建之後，%s 取得的保留行為相同：重建期間新的 reserve 被拒、holdCid 成功、既有保留留著，完成後互斥直到 release',
    (kind) => {
      const q = availableQuotaLedger(limits);
      const held = kind === 'holdCid' ? q.holdCid('c') : q.reserve(admission('c'));
      if (!held.allowed) throw new Error('hold rejected');
      const id = q.beginRebuild();
      expect(q.hasReservation('c')).toBe(true);
      expect(q.reserve(admission('d'))).toEqual({
        allowed: false,
        reason: 'accounting-unavailable',
      });
      expect(q.holdCid('d').allowed).toBe(true);
      expect(q.completeRebuild(id, [])).toBe(true);
      expect(q.hasReservation('c')).toBe(true);
      expect(q.reserve(admission('c'))).toEqual({ allowed: false, reason: 'in-flight' });
      expect(q.holdCid('c')).toEqual({ allowed: false, reason: 'in-flight' });
      q.release(held.reservationId);
      expect(q.reserve(admission('c')).allowed).toBe(true);
    },
  );
});
