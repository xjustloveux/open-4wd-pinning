import * as raw from 'multiformats/codecs/raw';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { describe, expect, it, vi } from 'vitest';
import type { KuboClient, PinMeta, PinRecord } from '../pinning';
import { createClusterModel } from '../pinning/cluster-model.test-support';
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
      if (bytes === undefined) throw new Error('missing');
      return bytes;
    },
    async stats() {
      return { repoSizeBytes: 0, availableBytes: 0 };
    },
  };
  const quota = availableQuotaLedger(limits);
  return { pins, cluster, kubo, quota };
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
      physicalSizeBytes: fixture.bytes.byteLength,
    };
    h.pins.set(fixture.cid, { cid: fixture.cid, meta });
    h.quota.recordPin({ cid: fixture.cid, meta });
    const executor = createDmcaLifecycleExecutor(h);

    await expect(executor.pinMetadataFor(fixture.cid)).resolves.toEqual(meta);
    await executor.unpin([fixture.cid]);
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
      physicalSizeBytes: fixture.bytes.byteLength,
    };
    h.pins.set(fixture.cid, { cid: fixture.cid, meta });
    h.quota.recordPin({ cid: fixture.cid, meta });
    h.cluster.unpin = () => Promise.reject(new Error('cluster unavailable'));

    await expect(createDmcaLifecycleExecutor(h).unpin([fixture.cid])).rejects.toThrow(
      /cluster unavailable/,
    );
    expect(h.quota.snapshot()).toMatchObject({ totalPins: 1 });
  });

  it('restore 重新量 logical 與 physical 大小、保留原 ownership，Cluster 成功才 commit', async () => {
    const fixture = await rawFixture('restorable raw resource');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    const executor = createDmcaLifecycleExecutor(h);
    const saved: DmcaPinMetadata = {
      category: 'track',
      signer: 'original-uploader',
      source: 'api',
      logicalSizeBytes: 999,
      physicalSizeBytes: 77,
    };

    await executor.restore([fixture.cid], { [fixture.cid]: saved }, () => false);

    expect(h.pins.get(fixture.cid)?.meta).toEqual({
      ...saved,
      logicalSizeBytes: fixture.bytes.byteLength,
      physicalSizeBytes: fixture.bytes.byteLength,
    });
    expect(h.quota.snapshot()).toMatchObject({
      totalPins: 1,
      totalLogicalSizeBytes: fixture.bytes.byteLength,
      physicalSizeBytes: fixture.bytes.byteLength,
    });
  });

  it('restore 配額被拒時不建立 Cluster pin', async () => {
    const occupied = await rawFixture('occupied');
    const restoring = await rawFixture('restoring');
    const h = harness(new Map([[restoring.cid, restoring.bytes]]));
    const occupiedMeta: PinMeta = {
      category: 'part',
      signer: 'same-signer',
      source: 'api',
      logicalSizeBytes: occupied.bytes.byteLength,
      physicalSizeBytes: occupied.bytes.byteLength,
    };
    h.pins.set(occupied.cid, { cid: occupied.cid, meta: occupiedMeta });
    h.quota.recordPin({ cid: occupied.cid, meta: occupiedMeta });
    const executor = createDmcaLifecycleExecutor(h);

    await expect(
      executor.restore(
        [restoring.cid],
        {
          [restoring.cid]: {
            category: 'part',
            signer: 'same-signer',
            source: 'api',
            logicalSizeBytes: restoring.bytes.byteLength,
            physicalSizeBytes: restoring.bytes.byteLength,
          },
        },
        () => false,
      ),
    ).rejects.toThrow(/quota/);
    expect(h.pins.has(restoring.cid)).toBe(false);
  });

  it('Cluster restore 失敗時釋放 reservation 且不提交 quota', async () => {
    const fixture = await rawFixture('failed restore');
    const h = harness(new Map([[fixture.cid, fixture.bytes]]));
    h.cluster.pin = () => Promise.reject(new Error('cluster unavailable'));
    const executor = createDmcaLifecycleExecutor(h);

    await expect(
      executor.restore(
        [fixture.cid],
        {
          [fixture.cid]: {
            category: 'part',
            signer: 'uploader',
            source: 'api',
            logicalSizeBytes: fixture.bytes.byteLength,
            physicalSizeBytes: fixture.bytes.byteLength,
          },
        },
        () => false,
      ),
    ).rejects.toThrow(/cluster unavailable/);
    expect(h.quota.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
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
        if (cid !== fixture.cid) throw new Error('missing');
        return fixture.bytes;
      },
      async stats() {
        return { repoSizeBytes: 0, availableBytes: 0 };
      },
    };
    const saved: Record<string, DmcaPinMetadata> = {
      [fixture.cid]: {
        category: 'part',
        signer: 'uploader',
        source: 'api',
        logicalSizeBytes: fixture.bytes.byteLength,
        physicalSizeBytes: fixture.bytes.byteLength,
      },
    };
    const executor = createDmcaLifecycleExecutor({ cluster, kubo, quota });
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
      const restoring = m.executor.restore([m.cid], m.saved, (cid) => blocked.has(cid));
      await held.sent;
      // 其他案件的下架：先加入集合，再取消 pin。
      blocked.add(m.cid);
      await m.executor.unpin([m.cid]);
      held.release();

      await expect(restoring).resolves.toBeUndefined();
      m.expectAbsent();
    },
  );

  it('複查命中而 Cluster 取消失敗：不入帳、記警告，恢復照常往下走', async () => {
    const m = await restoreModel('restore recheck cancel fails');
    const held = m.cluster.holdPin(m.cid, 'on-resolve');
    let blocked = false;
    const restoring = m.executor.restore([m.cid], m.saved, () => blocked);
    await held.sent;
    blocked = true;
    m.cluster.failUnpin(m.cid, 500);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      held.release();
      await expect(restoring).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
    expect(m.cluster.pins.has(m.cid)).toBe(true);
    expect(m.quota.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
  });

  it('複查未命中時照常入帳', async () => {
    const m = await restoreModel('restore recheck clear');
    await m.executor.restore([m.cid], m.saved, () => false);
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
        physicalSizeBytes: 10,
      };
      cluster.pins.set(cid, { cid, meta });
      quota.recordPin({ cid, meta });
    };
    return {
      cluster,
      quota,
      seed,
      executor: createDmcaLifecycleExecutor({ cluster, kubo, quota }),
    };
  };

  it('CID 不在 pinset 時視為已取消，配額帳照常同步', async () => {
    const m = model();
    const pinned = (await rawFixture('unpin pinned')).cid;
    const absent = (await rawFixture('unpin absent')).cid;
    m.seed(pinned);
    await m.executor.unpin([absent, pinned]);
    expect(m.cluster.unpinCalls).toEqual([absent, pinned]);
    expect(m.cluster.pins.size).toBe(0);
    expect(m.quota.snapshot().totalPins).toBe(0);
  });

  it('Cluster 回 404 以外的錯誤時拋出，配額帳保留該 CID', async () => {
    const m = model();
    const cid = (await rawFixture('unpin server error')).cid;
    m.seed(cid);
    m.cluster.failUnpin(cid, 500);
    await expect(m.executor.unpin([cid])).rejects.toMatchObject({ status: 500 });
    expect(m.quota.snapshot().totalPins).toBe(1);
  });

  it('unpinRemaining 只取消 Cluster 仍持有的 CID，並移除配額帳中 Cluster 已沒有的 CID', async () => {
    const m = model();
    const held = (await rawFixture('remaining held')).cid;
    const gone = (await rawFixture('remaining gone')).cid;
    m.seed(held);
    m.quota.recordPin({
      cid: gone,
      meta: { category: 'part', signer: 'uploader', source: 'api', physicalSizeBytes: 5 },
    });
    await expect(m.executor.unpinRemaining([held, gone])).resolves.toEqual([held]);
    expect(m.cluster.unpinCalls).toEqual([held]);
    expect(m.quota.snapshot().totalPins).toBe(0);
  });

  it('pinSourceFor 回傳 pin 記錄的 source，不在 pinset 時為 undefined', async () => {
    const m = model();
    const user = (await rawFixture('source api')).cid;
    const managed = (await rawFixture('source auto')).cid;
    m.seed(user);
    m.cluster.pins.set(managed, { cid: managed, meta: { category: 'checkpoint', source: 'auto' } });
    await expect(m.executor.pinSourceFor(user)).resolves.toBe('api');
    await expect(m.executor.pinSourceFor(managed)).resolves.toBe('auto');
    await expect(
      m.executor.pinSourceFor((await rawFixture('source absent')).cid),
    ).resolves.toBeUndefined();
  });
});
