import * as dagPb from '@ipld/dag-pb';
import * as raw from 'multiformats/codecs/raw';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { describe, expect, it, vi } from 'vitest';
import { emptyDerivedState } from '../core';
import type { KuboClient, PinMeta, PinRecord } from '../pinning';
import { createClusterModel } from '../pinning/cluster-model.test-support';
import { kuboBlockNotFoundError } from '../pinning/kubo-not-found.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import { createDmcaLifecycleExecutor } from './lifecycle-executor';
import type { DmcaPinMetadata } from './types';

const limits = { perSignerMaxPins: 1, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 };

async function rawFixture(label: string): Promise<{ cid: string; bytes: Uint8Array }> {
  const bytes = new TextEncoder().encode(label);
  return { cid: CID.createV1(raw.code, await sha256.digest(bytes)).toString(), bytes };
}

function harness(stored: Map<string, Uint8Array>) {
  const pins = new Map<string, PinRecord>();
  const cluster = {
    async pin(cid: string, meta: PinMeta) {
      pins.set(cid, { cid, meta });
    },
    async unpin(cid: string) {
      pins.delete(cid);
    },
    async get(cid: string) {
      return pins.get(cid);
    },
    async *list() {
      yield* pins.values();
    },
    async peers() {
      return 1;
    },
  };
  const kubo: KuboClient = {
    async blockPut(): Promise<never> {
      throw new Error('restore measurement must not write');
    },
    async hasBlock(cid) {
      return stored.has(cid);
    },
    async blockGet(cid) {
      const bytes = stored.get(cid);
      if (bytes === undefined) throw kuboBlockNotFoundError(cid);
      return bytes;
    },
    async stats() {
      return { repoSizeBytes: 0, availableBytes: 0 };
    },
  };
  const quota = availableQuotaLedger(limits);
  return { pins, cluster, kubo, quota, currentState: emptyDerivedState };
}

describe('createDmcaLifecycleExecutor', () => {
  it('成功 takedown 才同步釋放 quota，並可讀取完整原 metadata', async () => {
    const fixture = await rawFixture('dmca quota lifecycle');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const meta: PinMeta = {
      category: 'part',
      signer: 'uploader',
      source: 'api',
      logicalSizeBytes: fixture.bytes.byteLength,
    };
    h.pins.set(fixture.cid, { cid: fixture.cid, meta });
    h.quota.recordPin({ cid: fixture.cid, meta });
    const executor = createDmcaLifecycleExecutor(h);

    await expect(executor.pinsOfContents([fixture.cid])).resolves.toEqual([
      { cid: fixture.cid, content: fixture.cid, uploader: 'uploader', metadata: meta },
    ]);
    await executor.unpin([fixture.cid], [fixture.cid]);
    expect(h.quota.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
  });

  it('Cluster unpin 失敗時不先釋放 quota', async () => {
    const fixture = await rawFixture('failed takedown');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const meta: PinMeta = {
      category: 'part',
      signer: 'uploader',
      source: 'api',
      logicalSizeBytes: fixture.bytes.byteLength,
    };
    h.pins.set(fixture.cid, { cid: fixture.cid, meta });
    h.quota.recordPin({ cid: fixture.cid, meta });
    h.cluster.unpin = () => Promise.reject(new Error('cluster unavailable'));

    await expect(
      createDmcaLifecycleExecutor(h).unpin([fixture.cid], [fixture.cid]),
    ).rejects.toThrow(/cluster unavailable/);
    expect(h.quota.snapshot()).toMatchObject({ totalPins: 1 });
  });

  it('restore 重新量 logical 大小、保留原 ownership，Cluster 成功才 commit', async () => {
    const fixture = await rawFixture('restorable raw resource');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const executor = createDmcaLifecycleExecutor(h);
    const saved: DmcaPinMetadata = {
      category: 'track',
      signer: 'original-uploader',
      source: 'api',
      logicalSizeBytes: 999,
    };

    await expect(executor.restore(fixture.cid, saved, () => false)).resolves.toEqual({
      kind: 'restored',
      outcome: 'repinned',
    });

    expect(h.pins.get(fixture.cid)?.meta).toEqual({
      ...saved,
      logicalSizeBytes: fixture.bytes.byteLength,
    });
    expect(h.quota.snapshot()).toMatchObject({
      totalPins: 1,
      totalLogicalSizeBytes: fixture.bytes.byteLength,
      physicalSizeBytes: fixture.bytes.byteLength,
    });
  });

  it('restore 配額被拒時不建立 Cluster pin，回報配額拒絕待重試', async () => {
    const occupied = await rawFixture('occupied');
    const restoring = await rawFixture('restoring');
    const h = harness(new Map([[restoring.cid, restoring.bytes]]));
    const occupiedMeta: PinMeta = {
      category: 'part',
      signer: 'same-signer',
      source: 'api',
      logicalSizeBytes: occupied.bytes.byteLength,
    };
    h.pins.set(occupied.cid, { cid: occupied.cid, meta: occupiedMeta });
    h.quota.recordPin({ cid: occupied.cid, meta: occupiedMeta });
    const executor = createDmcaLifecycleExecutor(h);

    await expect(
      executor.restore(
        restoring.cid,
        {
          category: 'part',
          signer: 'same-signer',
          source: 'api',
          logicalSizeBytes: restoring.bytes.byteLength,
        },
        () => false,
      ),
    ).resolves.toEqual({ kind: 'retry', reason: 'quota-rejected', error: 'signer-pins' });
    expect(h.pins.has(restoring.cid)).toBe(false);
  });

  it('Cluster restore 失敗時釋放 reservation 且不提交 quota，回報 pin 失敗待重試', async () => {
    const fixture = await rawFixture('failed restore');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    h.cluster.pin = () => Promise.reject(new Error('cluster unavailable'));
    const executor = createDmcaLifecycleExecutor(h);

    await expect(
      executor.restore(
        fixture.cid,
        {
          category: 'part',
          signer: 'uploader',
          source: 'api',
          logicalSizeBytes: fixture.bytes.byteLength,
        },
        () => false,
      ),
    ).resolves.toMatchObject({ kind: 'retry', reason: 'pin-failed' });
    expect(h.quota.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
    const probe = h.quota.reserve({ cid: fixture.cid, logicalSizeBytes: 1, physicalSizeBytes: 1 });
    expect(probe.allowed).toBe(true);
  });
});

describe('createDmcaLifecycleExecutor 的恢復：pin 完成後複查集合', () => {
  const restoreModel = async (label: string) => {
    const fixture = await rawFixture(label);
    const cluster = createClusterModel();
    const quota = availableQuotaLedger(limits);
    const kubo: KuboClient = {
      async blockPut(): Promise<never> {
        throw new Error('restore measurement must not write');
      },
      async hasBlock(cid) {
        return cid === fixture.cid;
      },
      async blockGet(cid) {
        if (cid !== fixture.cid) throw kuboBlockNotFoundError(cid);
        return fixture.bytes;
      },
      async stats() {
        return { repoSizeBytes: 0, availableBytes: 0 };
      },
    };
    const saved: DmcaPinMetadata = {
      category: 'part',
      signer: 'uploader',
      source: 'api',
      logicalSizeBytes: fixture.bytes.byteLength,
    };
    const executor = createDmcaLifecycleExecutor({
      cluster,
      kubo,
      quota,
      currentState: emptyDerivedState,
    });
    const expectAbsent = (): void => {
      expect(cluster.pins.has(fixture.cid)).toBe(false);
      expect(quota.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
      const probe = quota.reserve({ cid: fixture.cid, logicalSizeBytes: 1, physicalSizeBytes: 1 });
      expect(probe.allowed).toBe(true);
    };
    return { cid: fixture.cid, cluster, quota, saved, executor, expectAbsent };
  };

  it.each(['on-send', 'on-resolve'] as const)(
    'cluster.pin 期間其他案件開始下架（Cluster 處理順序 %s）：取消這次 pin、不入帳',
    async (applyPin) => {
      const m = await restoreModel(`restore recheck ${applyPin}`);
      const blocked = new Set<string>();
      const held = m.cluster.holdPin(m.cid, applyPin);
      const restoring = m.executor.restore(m.cid, m.saved, () => blocked.has(m.cid));
      await held.sent;
      // 其他案件的下架：先加入集合，再取消 pin。
      blocked.add(m.cid);
      await m.executor.unpin([m.cid], [m.cid]);
      held.release();

      await expect(restoring).resolves.toEqual({
        kind: 'retry',
        reason: 'blocked-by-other-notice',
      });
      m.expectAbsent();
    },
  );

  it('複查命中而 Cluster 取消失敗：不入帳、記警告，恢復照常往下走', async () => {
    const m = await restoreModel('restore recheck cancel fails');
    const held = m.cluster.holdPin(m.cid, 'on-resolve');
    let blocked = false;
    const restoring = m.executor.restore(m.cid, m.saved, () => blocked);
    await held.sent;
    blocked = true;
    m.cluster.failUnpin(m.cid, 500);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      held.release();
      await expect(restoring).resolves.toEqual({
        kind: 'retry',
        reason: 'blocked-by-other-notice',
      });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
    expect(m.cluster.pins.has(m.cid)).toBe(true);
    expect(m.quota.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
  });

  it('複查未命中時照常入帳', async () => {
    const m = await restoreModel('restore recheck clear');
    await expect(m.executor.restore(m.cid, m.saved, () => false)).resolves.toEqual({
      kind: 'restored',
      outcome: 'repinned',
    });
    expect(m.cluster.pins.has(m.cid)).toBe(true);
    expect(m.quota.snapshot().totalPins).toBe(1);
  });
});

describe('createDmcaLifecycleExecutor 的取消 pin', () => {
  const model = () => {
    const cluster = createClusterModel();
    const quota = availableQuotaLedger(limits);
    const kubo: KuboClient = {
      async blockPut(): Promise<never> {
        throw new Error('not used');
      },
      async hasBlock() {
        return false;
      },
      async stats() {
        return { repoSizeBytes: 0, availableBytes: 0 };
      },
    };
    const seed = (cid: string): void => {
      const meta: PinMeta = {
        category: 'part',
        signer: 'uploader',
        source: 'api',
        logicalSizeBytes: 10,
      };
      cluster.pins.set(cid, { cid, meta });
      quota.recordPin({ cid, meta });
    };
    return {
      cluster,
      quota,
      seed,
      executor: createDmcaLifecycleExecutor({
        cluster,
        kubo,
        quota,
        currentState: emptyDerivedState,
      }),
    };
  };

  it('CID 不在 pinset 時視為已取消，配額帳照常同步', async () => {
    const m = model();
    const pinned = (await rawFixture('unpin pinned')).cid;
    const absent = (await rawFixture('unpin absent')).cid;
    m.seed(pinned);
    await m.executor.unpin([absent, pinned], [absent, pinned]);
    expect(m.cluster.unpinCalls).toEqual([absent, pinned]);
    expect(m.cluster.pins.size).toBe(0);
    expect(m.quota.snapshot().totalPins).toBe(0);
  });

  it('Cluster 回 404 以外的錯誤時拋出，配額帳保留該 CID', async () => {
    const m = model();
    const cid = (await rawFixture('unpin server error')).cid;
    m.seed(cid);
    m.cluster.failUnpin(cid, 500);
    await expect(m.executor.unpin([cid], [cid])).rejects.toMatchObject({ status: 500 });
    expect(m.quota.snapshot().totalPins).toBe(1);
  });

  it('同內容的第二筆 pin 取消失敗時，已取消的第一筆已移出配額帳', async () => {
    const m = model();
    const content = (await rawFixture('shared content')).cid;
    const [first, second] = [
      (await rawFixture('first pin')).cid,
      (await rawFixture('second pin')).cid,
    ];
    for (const cid of [first, second]) {
      const meta: PinMeta = {
        category: 'part',
        signer: 'uploader',
        source: 'api',
        logicalSizeBytes: 5,
        content,
      };
      m.cluster.pins.set(cid, { cid, meta });
      m.quota.recordPin({ cid, meta });
    }
    m.cluster.failUnpin(second, 500);
    await expect(m.executor.unpin([content], [first, second])).rejects.toMatchObject({
      status: 500,
    });
    expect([first, second].map((cid) => m.quota.hasPin(cid))).toEqual([false, true]);
  });

  it('pinsOfContents 只列 Cluster 持有的 pin；unpin 並移除配額帳中 Cluster 已沒有的 CID', async () => {
    const m = model();
    const held = (await rawFixture('remaining held')).cid;
    const gone = (await rawFixture('remaining gone')).cid;
    m.seed(held);
    m.seed((await rawFixture('unrelated held')).cid);
    m.quota.recordPin({
      cid: gone,
      meta: { category: 'part', signer: 'uploader', source: 'api', logicalSizeBytes: 5 },
    });
    const pins = await m.executor.pinsOfContents([held, gone]);
    expect(pins.map((pin) => pin.cid)).toEqual([held]);
    await m.executor.unpin([held, gone], [held]);
    expect(m.cluster.unpinCalls).toEqual([held]);
    expect([held, gone].map((cid) => m.quota.hasPin(cid))).toEqual([false, false]);
    expect(m.quota.snapshot().totalPins).toBe(1);
  });

  it('Cluster 列表沒有列出、配額帳已入帳的 pin 逐筆查詢後列入', async () => {
    const m = model();
    const cid = (await rawFixture('listing misses recorded')).cid;
    m.seed(cid);
    m.cluster.list = () => createClusterModel().list();
    const pins = await m.executor.pinsOfContents([cid]);
    expect(pins.map((pin) => pin.cid)).toEqual([cid]);
  });

  it('resolveContent：服務自動 pin 的 CID 為 service-managed，內容 CID 原樣回傳', async () => {
    const m = model();
    const user = (await rawFixture('source api')).cid;
    const managed = (await rawFixture('source auto')).cid;
    const absent = (await rawFixture('source absent')).cid;
    m.seed(user);
    m.cluster.pins.set(managed, { cid: managed, meta: { category: 'checkpoint', source: 'auto' } });
    await expect(m.executor.resolveContent(managed)).resolves.toEqual({ kind: 'service-managed' });
    for (const cid of [user, absent]) {
      await expect(m.executor.resolveContent(cid)).resolves.toEqual({
        kind: 'content',
        content: cid,
      });
    }
  });
});

describe('createDmcaLifecycleExecutor 的單一 CID 恢復嘗試', () => {
  const saved = (bytes: Uint8Array): DmcaPinMetadata => ({
    category: 'part',
    signer: 'uploader',
    source: 'api',
    logicalSizeBytes: bytes.byteLength,
  });

  it('Cluster 已有屬於他人且已入帳的 pin 記錄：沿用該記錄，不 pin、不覆寫、不入帳', async () => {
    const fixture = await rawFixture('restore already pinned');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const existing: PinMeta = {
      category: 'track',
      signer: 'someone-else',
      source: 'api',
      logicalSizeBytes: fixture.bytes.byteLength,
    };
    const record = { cid: fixture.cid, meta: existing };
    h.pins.set(fixture.cid, record);
    h.quota.recordPin(record, [{ cid: fixture.cid, sizeBytes: fixture.bytes.byteLength }]);
    const pin = vi.spyOn(h.cluster, 'pin');
    const commit = vi.spyOn(h.quota, 'commit');
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
    ).resolves.toEqual({ kind: 'restored', outcome: 'already-pinned' });
    expect(pin).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(h.pins.get(fixture.cid)?.meta).toEqual(existing);
    expect(h.quota.snapshot().totalPins).toBe(1);
  });

  it('Cluster 的 pin 記錄與保存的 metadata 相符且已入帳：判定已恢復，不量測、不入帳', async () => {
    const fixture = await rawFixture('restore matching recorded');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const record = { cid: fixture.cid, meta: { ...saved(fixture.bytes) } };
    h.pins.set(fixture.cid, record);
    h.quota.recordPin(record, [{ cid: fixture.cid, sizeBytes: fixture.bytes.byteLength }]);
    const blockGet = vi.spyOn(h.kubo, 'blockGet');
    const commit = vi.spyOn(h.quota, 'commit');
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
    ).resolves.toEqual({ kind: 'restored', outcome: 'already-pinned' });
    expect(blockGet).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(h.quota.snapshot().totalPins).toBe(1);
  });

  it('Cluster 的 pin 記錄與保存的 metadata 相符而未入帳：不呼叫 pin，量測後入帳一次', async () => {
    const fixture = await rawFixture('restore matching unrecorded');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const meta: PinMeta = { ...saved(fixture.bytes) };
    h.pins.set(fixture.cid, { cid: fixture.cid, meta });
    const pin = vi.spyOn(h.cluster, 'pin');
    const commit = vi.spyOn(h.quota, 'commit');
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
    ).resolves.toMatchObject({ kind: 'restored' });
    expect(pin).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledTimes(1);
    expect(h.quota.hasPin(fixture.cid)).toBe(true);
  });

  it.each([
    ['category', (base: PinMeta): PinMeta => ({ ...base, category: 'track' })],
    // 只有 source 不同（signer 相同）。
    ['source', (base: PinMeta): PinMeta => ({ ...base, source: 'auto' })],
    ['擁有者', (base: PinMeta): PinMeta => ({ ...base, signer: 'another-uploader' })],
  ] as const)(
    '相符判定比對擁有者、source 與 category：Cluster 的 pin 記錄的 %s 與保存的 metadata 不同時不補入帳、不覆寫該記錄',
    async (field, change) => {
      const fixture = await rawFixture(`restore differs ${field}`);
      const h = harness(new Map([[fixture.cid, fixture.bytes]]));
      const meta = change({ ...saved(fixture.bytes) });
      h.pins.set(fixture.cid, { cid: fixture.cid, meta });
      const commit = vi.spyOn(h.quota, 'commit');
      await createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false);
      expect(commit).not.toHaveBeenCalled();
      expect(h.pins.get(fixture.cid)?.meta).toEqual(meta);
    },
  );

  it('補入帳前 CID 被其他案件擋住：取消該 pin、不入帳，retry（blocked-by-other-notice）', async () => {
    const fixture = await rawFixture('restore matching unrecorded blocked');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    h.pins.set(fixture.cid, { cid: fixture.cid, meta: { ...saved(fixture.bytes) } });
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => true),
    ).resolves.toEqual({ kind: 'retry', reason: 'blocked-by-other-notice' });
    expect(h.pins.has(fixture.cid)).toBe(false);
    expect(h.quota.hasPin(fixture.cid)).toBe(false);
    expect(
      h.quota.reserve({ cid: fixture.cid, logicalSizeBytes: 1, physicalSizeBytes: 1 }),
    ).toMatchObject({ allowed: true });
  });

  it('量測期間其他流程完成 pin：保留之後再查到 pin 記錄，判定已恢復、不 pin、不入帳並釋放保留', async () => {
    const fixture = await rawFixture('restore pinned during measurement');
    const stored = new Map([[fixture.cid, fixture.bytes]]);
    const h = harness(stored);
    const other: PinMeta = {
      category: 'part',
      signer: 'another-uploader',
      source: 'api',
      logicalSizeBytes: fixture.bytes.byteLength,
    };
    h.kubo.blockGet = async (cid) => {
      h.pins.set(fixture.cid, { cid: fixture.cid, meta: other });
      h.quota.recordPin({ cid: fixture.cid, meta: other });
      return stored.get(cid)!;
    };
    const pin = vi.spyOn(h.cluster, 'pin');
    const commit = vi.spyOn(h.quota, 'commit');
    const reserve = vi.spyOn(h.quota, 'reserve');
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
    ).resolves.toEqual({ kind: 'restored', outcome: 'already-pinned' });
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(pin).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(h.pins.get(fixture.cid)?.meta).toEqual(other);
    expect(h.quota.snapshot().totalPins).toBe(1);
    const probe = h.quota.reserve({ cid: fixture.cid, logicalSizeBytes: 1, physicalSizeBytes: 1 });
    expect(probe.allowed).toBe(true);
  });

  it('保留之後查詢 Cluster pin 記錄失敗：retry（pin-record-check-failed），不 pin 並釋放保留', async () => {
    const fixture = await rawFixture('restore second lookup fails');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const failure = new Error('cluster lookup unavailable');
    const get = h.cluster.get.bind(h.cluster);
    let lookups = 0;
    h.cluster.get = (cid) => {
      lookups += 1;
      return lookups === 2 ? Promise.reject(failure) : get(cid);
    };
    const pin = vi.spyOn(h.cluster, 'pin');
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
    ).resolves.toEqual({ kind: 'retry', reason: 'pin-record-check-failed', error: failure });
    expect(lookups).toBe(2);
    expect(pin).not.toHaveBeenCalled();
    expect(
      h.quota.reserve({ cid: fixture.cid, logicalSizeBytes: 1, physicalSizeBytes: 1 }),
    ).toMatchObject({ allowed: true });
  });

  it('Kubo 回報本機沒有：absent（not-found-locally），不保留配額', async () => {
    const fixture = await rawFixture('restore not found');
    const h = harness(new Map());
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
    ).resolves.toEqual({ kind: 'absent', outcome: 'not-found-locally', detail: fixture.cid });
    expect(h.pins.size).toBe(0);
    expect(
      h.quota.reserve({ cid: fixture.cid, logicalSizeBytes: 1, physicalSizeBytes: 1 }),
    ).toMatchObject({
      allowed: true,
    });
  });

  it('內容不合格：absent（invalid-content）', async () => {
    const fixture = await rawFixture('restore invalid');
    const h = harness(new Map([[fixture.cid, new TextEncoder().encode('other content')]]));
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
    ).resolves.toEqual({
      kind: 'absent',
      outcome: 'invalid-content',
      detail: `hash-mismatch: ${fixture.cid}`,
    });
    expect(h.pins.size).toBe(0);
  });

  it.each([
    [
      'non-canonical',
      async (): Promise<{ cid: string; bytes: Uint8Array }> => {
        const bytes = dagPb.encode({ Links: [] });
        return { cid: CID.createV1(dagPb.code, await sha256.digest(bytes)).toString(), bytes };
      },
    ],
    [
      'unsupported-codec',
      async (): Promise<{ cid: string; bytes: Uint8Array }> => {
        const bytes = new TextEncoder().encode('{"sample":true}');
        return { cid: CID.createV1(0x0200, await sha256.digest(bytes)).toString(), bytes };
      },
    ],
  ] as const)(
    '內容不合格（%s）：absent（invalid-content），detail 點名原因與區塊，不保留配額、不 pin',
    async (reason, build) => {
      const fixture = await build();
      const h = harness(new Map([[fixture.cid, fixture.bytes]]));
      const reserve = vi.spyOn(h.quota, 'reserve');
      await expect(
        createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
      ).resolves.toEqual({
        kind: 'absent',
        outcome: 'invalid-content',
        detail: `${reason}: ${fixture.cid}`,
      });
      expect(reserve).not.toHaveBeenCalled();
      expect(h.pins.size).toBe(0);
    },
  );

  it('Kubo 暫時錯誤：retry（content-check-failed），附上原錯誤', async () => {
    const fixture = await rawFixture('restore kubo transient');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const failure = new TypeError('fetch failed');
    h.kubo.blockGet = () => Promise.reject(failure);
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
    ).resolves.toEqual({ kind: 'retry', reason: 'content-check-failed', error: failure });
    expect(h.pins.size).toBe(0);
  });

  it('查詢 Cluster pin 記錄失敗：retry（pin-record-check-failed），不讀 Kubo', async () => {
    const fixture = await rawFixture('restore lookup fails');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const failure = new Error('cluster lookup unavailable');
    h.cluster.get = () => Promise.reject(failure);
    const blockGet = vi.spyOn(h.kubo, 'blockGet');
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
    ).resolves.toEqual({ kind: 'retry', reason: 'pin-record-check-failed', error: failure });
    expect(blockGet).not.toHaveBeenCalled();
  });

  it('入帳失敗：取消這次 pin、釋放保留，retry（pin-failed）', async () => {
    const fixture = await rawFixture('restore commit fails');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const failure = new Error('sample commit failure');
    h.quota.commit = () => {
      throw failure;
    };
    await expect(
      createDmcaLifecycleExecutor(h).restore(fixture.cid, saved(fixture.bytes), () => false),
    ).resolves.toEqual({ kind: 'retry', reason: 'pin-failed', error: failure });
    expect(h.pins.has(fixture.cid)).toBe(false);
    expect(
      h.quota.reserve({ cid: fixture.cid, logicalSizeBytes: 1, physicalSizeBytes: 1 }),
    ).toMatchObject({ allowed: true });
  });

  it('保存的 pin metadata 不完整：unrestorable，不查 Cluster 與 Kubo', async () => {
    const fixture = await rawFixture('restore metadata incomplete');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const get = vi.spyOn(h.cluster, 'get');
    await expect(
      createDmcaLifecycleExecutor(h).restore(
        fixture.cid,
        { category: 'part', source: 'api', logicalSizeBytes: 1 },
        () => false,
      ),
    ).resolves.toEqual({ kind: 'unrestorable' });
    expect(get).not.toHaveBeenCalled();
  });
});
