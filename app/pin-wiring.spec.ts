import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiServer, PinInvalidWorkError, PinResourceLimitError, type ApiDeps } from '../api';
import { signedPin, signedUnpin, stubDeps } from '../api/api.test-support';
import { emptyDerivedState, type CID, type DerivedState, type PeerId } from '../core';
import { createNoopMetrics } from '../metrics';
import { createClusterClient } from '../pinning';
import { stalledFetch, type StalledFetch } from '../pinning/stalled-fetch.test-support';
import { canonicalTestCid } from '../scripts/cid-spellings.test-support';
import {
  DagTransferLimitError,
  DEFAULT_DAG_TRANSFER_LIMITS,
  InvalidWorkError,
  transferDag,
  type TransferDagResult,
} from '../subscriber';
import { stateWithRecords } from '../subscriber/work.test-support';
import {
  createPinExecutor,
  instrumentClusterClient,
  type ServiceClusterClient,
} from './pin-wiring';

vi.mock('../subscriber', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../subscriber')>();
  return { ...actual, transferDag: vi.fn(actual.transferDag) };
});

const transferDagMock = vi.mocked(transferDag);
const PIN_STALLED_CID = canonicalTestCid('wiring pin stalled');
const UNPIN_STALLED_CID = canonicalTestCid('wiring unpin stalled');
const work: NonNullable<TransferDagResult['work']> = {
  author: 'author-sample' as PeerId,
  content: 'bafyContent' as CID,
};

afterEach(() => {
  transferDagMock.mockReset();
});

describe('管理 API 逾時經由進入點接線中止 Cluster 請求', () => {
  let closeApi: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await closeApi?.();
    closeApi = undefined;
  });

  /**
   * 以停住的 Cluster 組出管理 API：Cluster 客戶端是真的 HTTP 客戶端，送出的請求交給停住的 fetch
   * 替身；單筆查詢回「沒有記錄」。
   */
  async function apiWithStalledCluster(
    pinExecutorOf: (cluster: ReturnType<typeof instrumentClusterClient>) => ApiDeps['pinExecutor'],
  ): Promise<{ base: string; deps: ReturnType<typeof stubDeps>; cluster: StalledFetch }> {
    const stalled = stalledFetch('no-response');
    const http = createClusterClient('http://cluster.test', stalled.fetch);
    const cluster = instrumentClusterClient(
      { ...http, get: () => Promise.resolve(undefined) },
      createNoopMetrics(),
    );
    const deps = stubDeps({ config: { pinTimeoutMs: 50 } });
    const server = createApiServer({ ...deps, cluster, pinExecutor: pinExecutorOf(cluster) });
    closeApi = () => server.close();
    return { base: `http://127.0.0.1:${await server.ready}`, deps, cluster: stalled };
  }

  it('pin 逾時回 504 時，送往 Cluster 的 pin 請求被中止', async () => {
    const {
      base,
      deps,
      cluster: stalledCluster,
    } = await apiWithStalledCluster(() => stubDeps().pinExecutor);
    const res = await fetch(`${base}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(deps.whitelisted, PIN_STALLED_CID)),
    });
    expect(res.status).toBe(504);
    expect(new URL(stalledCluster.calls[0]?.url ?? '').pathname).toBe(`/pins/${PIN_STALLED_CID}`);
    await vi.waitUntil(() => stalledCluster.calls[0]?.signal?.aborted === true, { timeout: 2_000 });
    // 中止的 pin 結束之後，回應之外另送一次取消同一 CID 的請求。
    await vi.waitUntil(() => stalledCluster.calls.length === 2, { timeout: 2_000 });
    expect(new URL(stalledCluster.calls[1]?.url ?? '').pathname).toBe(`/pins/${PIN_STALLED_CID}`);
    expect(deps.quota.recordPinCalls).toEqual([]);
  });

  it('unpin 逾時回 504 時，送往 Cluster 的 unpin 請求被中止', async () => {
    const {
      base,
      deps,
      cluster: stalledCluster,
    } = await apiWithStalledCluster((cluster) =>
      createPinExecutor({
        cluster,
        kubo: stubDeps().kubo,
        blocks: { get: () => Promise.resolve(null) },
        currentState: emptyDerivedState,
      }),
    );
    const res = await fetch(`${base}/unpin`, {
      method: 'POST',
      body: JSON.stringify(await signedUnpin(deps.whitelisted, UNPIN_STALLED_CID)),
    });
    expect(res.status).toBe(504);
    expect(stalledCluster.calls).toHaveLength(1);
    expect(new URL(stalledCluster.calls[0]?.url ?? '').pathname).toBe(`/pins/${UNPIN_STALLED_CID}`);
    await vi.waitUntil(() => stalledCluster.calls[0]?.signal?.aborted === true, { timeout: 2_000 });
    // 中止的請求結束之後以單筆查詢同步配額帳；這個替身的查詢回「沒有記錄」。
    await vi.waitFor(() => expect(deps.quota.recordUnpinCalls).toEqual([UNPIN_STALLED_CID]));
  });
});

describe('createPinExecutor', () => {
  const blocks = { get: () => Promise.resolve(null) };
  const onContent = (): void => undefined;

  it('unpin 把呼叫端的 signal 交給 Cluster 客戶端', async () => {
    const received: (AbortSignal | undefined)[] = [];
    const executor = createPinExecutor({
      cluster: {
        unpin: (_cid, signal) => {
          received.push(signal);
          return Promise.resolve();
        },
      },
      kubo: stubDeps().kubo,
      blocks,
      currentState: emptyDerivedState,
    });
    const controller = new AbortController();
    await executor.unpin({ cid: 'bafyUnpinSignal', signal: controller.signal });
    expect(received).toEqual([controller.signal]);
  });

  it('signal 已中止時 unpin 不送出 Cluster 請求', async () => {
    let calls = 0;
    const executor = createPinExecutor({
      cluster: {
        unpin: () => {
          calls += 1;
          return Promise.resolve();
        },
      },
      kubo: stubDeps().kubo,
      blocks,
      currentState: emptyDerivedState,
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      executor.unpin({ cid: 'bafyUnpinAborted', signal: controller.signal }),
    ).rejects.toThrow('pin executor aborted');
    expect(calls).toBe(0);
  });

  it.each([
    ['有紀錄時帶紀錄', { author: 'author-sample', content: 'bafyContent' }],
    ['沒有紀錄時不帶紀錄', undefined],
  ])('preparePin 要求根是作品，依作品 CID 查帳本紀錄：%s', async (_label, record) => {
    transferDagMock.mockResolvedValue({
      blockCount: 0,
      logicalDagBytes: 0,
      newPhysicalBytes: 0,
      blocks: [],
      work,
      complete: true,
    });
    // 狀態在 executor 建立之後才換成有紀錄的一份。
    let state: DerivedState = emptyDerivedState();
    const executor = createPinExecutor({
      cluster: { unpin: vi.fn() },
      kubo: stubDeps().kubo,
      blocks,
      currentState: () => state,
    });
    state = stateWithRecords(
      new Map([
        ['bafyOther', { author: 'author-other', content: 'bafyOtherContent' }],
        ...(record === undefined ? [] : [['bafyRecorded', record] as const]),
      ]),
    );
    await executor.preparePin({
      cid: 'bafyRecorded',
      sizeHintBytes: 1,
      signal: new AbortController().signal,
      onContent,
    });
    expect(transferDagMock.mock.calls[0]?.[0].work).toEqual({
      onContent,
      ...(record === undefined ? {} : { record }),
    });
  });

  it('preparePin 把 root、區塊來源、Kubo 客戶端與呼叫端的 signal 交給 transferDag，並回傳實量結果與內容 CID', async () => {
    const kubo = stubDeps().kubo;
    const measured = [{ cid: 'bafyBlockA', sizeBytes: 10 }];
    transferDagMock.mockResolvedValue({
      blockCount: 1,
      logicalDagBytes: 10,
      newPhysicalBytes: 10,
      blocks: measured,
      work,
      complete: true,
    });
    const executor = createPinExecutor({
      cluster: { unpin: vi.fn() },
      kubo,
      blocks,
      currentState: emptyDerivedState,
    });
    const controller = new AbortController();

    const result = await executor.preparePin({
      cid: 'bafyPrepare',
      sizeHintBytes: 1_000,
      signal: controller.signal,
      onContent,
    });

    expect(transferDagMock).toHaveBeenCalledTimes(1);
    const [options] = transferDagMock.mock.calls[0] ?? [];
    expect(options?.root).toBe('bafyPrepare');
    expect(options?.blocks).toBe(blocks);
    expect(options?.kubo).toBe(kubo);
    expect(options?.signal).toBe(controller.signal);
    expect(result).toEqual({ logicalSizeBytes: 10, blocks: measured, content: 'bafyContent' });
  });

  it.each([
    ['sizeHint 小於上限時取 sizeHint', 1_000, 1_000],
    [
      'sizeHint 等於上限時取上限',
      DEFAULT_DAG_TRANSFER_LIMITS.maxBytes,
      DEFAULT_DAG_TRANSFER_LIMITS.maxBytes,
    ],
    [
      'sizeHint 大於上限時取上限',
      DEFAULT_DAG_TRANSFER_LIMITS.maxBytes + 1,
      DEFAULT_DAG_TRANSFER_LIMITS.maxBytes,
    ],
  ])('preparePin 的 maxBytes：%s', async (_label, sizeHintBytes, expected) => {
    transferDagMock.mockResolvedValue({
      blockCount: 0,
      logicalDagBytes: 0,
      newPhysicalBytes: 0,
      blocks: [],
      work,
      complete: true,
    });
    const executor = createPinExecutor({
      cluster: { unpin: vi.fn() },
      kubo: stubDeps().kubo,
      blocks,
      currentState: emptyDerivedState,
    });

    await executor.preparePin({
      cid: 'bafyLimit',
      sizeHintBytes,
      signal: new AbortController().signal,
      onContent,
    });

    expect(transferDagMock.mock.calls[0]?.[0].limits?.maxBytes).toBe(expected);
  });

  it('preparePin 遇到 DagTransferLimitError、InvalidWorkError 時各以同一訊息的 PinResourceLimitError、PinInvalidWorkError 失敗；其他錯誤原樣拋出', async () => {
    const executor = createPinExecutor({
      cluster: { unpin: vi.fn() },
      kubo: stubDeps().kubo,
      blocks,
      currentState: emptyDerivedState,
    });
    const request = {
      cid: 'bafyOverLimit',
      sizeHintBytes: 1_000,
      signal: new AbortController().signal,
      onContent,
    };

    transferDagMock.mockRejectedValueOnce(new DagTransferLimitError('transferDag：超過 maxBytes'));
    const limited = await executor.preparePin(request).then(
      () => null,
      (error: unknown) => error,
    );
    expect(limited).toBeInstanceOf(PinResourceLimitError);
    expect((limited as Error).message).toBe('transferDag：超過 maxBytes');

    transferDagMock.mockRejectedValueOnce(new InvalidWorkError('transferDag：不是作品根區塊'));
    const invalid = await executor.preparePin(request).then(
      () => null,
      (error: unknown) => error,
    );
    expect(invalid).toBeInstanceOf(PinInvalidWorkError);
    expect((invalid as Error).message).toBe('transferDag：不是作品根區塊');

    const other = new Error('kubo unavailable');
    transferDagMock.mockRejectedValueOnce(other);
    await expect(executor.preparePin(request)).rejects.toBe(other);
  });

  it('transferDag 的結果沒有作品時 preparePin 失敗', async () => {
    transferDagMock.mockResolvedValue({
      blockCount: 0,
      logicalDagBytes: 0,
      newPhysicalBytes: 0,
      blocks: [],
      complete: true,
    });
    const executor = createPinExecutor({
      cluster: { unpin: vi.fn() },
      kubo: stubDeps().kubo,
      blocks,
      currentState: emptyDerivedState,
    });
    await expect(
      executor.preparePin({
        cid: 'bafyNoWork',
        sizeHintBytes: 1,
        signal: new AbortController().signal,
        onContent,
      }),
    ).rejects.toThrow('transferDag 沒有回傳作品');
  });

  it('signal 已中止時 preparePin 不搬移 DAG', async () => {
    const executor = createPinExecutor({
      cluster: { unpin: vi.fn() },
      kubo: stubDeps().kubo,
      blocks,
      currentState: emptyDerivedState,
    });
    const controller = new AbortController();
    controller.abort();

    await expect(
      executor.preparePin({
        cid: 'bafyAborted',
        sizeHintBytes: 1_000,
        signal: controller.signal,
        onContent,
      }),
    ).rejects.toThrow('pin executor aborted');
    expect(transferDagMock).not.toHaveBeenCalled();
  });
});

describe('instrumentClusterClient', () => {
  /** 每個方法都依 outcome 成功或失敗的 Cluster 客戶端替身。 */
  function clusterThat(outcome: 'success' | 'error'): ServiceClusterClient {
    const settle = <T>(value: T): Promise<T> =>
      outcome === 'success' ? Promise.resolve(value) : Promise.reject(new Error('cluster down'));
    return {
      pin: () => settle(undefined),
      unpin: () => settle(undefined),
      get: () => settle(undefined),
      isPinned: () => settle(true),
      async *list() {
        yield* [] as never[];
        if (outcome === 'error') throw new Error('cluster down');
      },
      peers: () => settle(1),
    };
  }
  const meta = { category: 'track', signers: ['peerA'], source: 'api' } as const;
  const runAll = async (client: ServiceClusterClient): Promise<void> => {
    const swallow = (promise: Promise<unknown>): Promise<unknown> => promise.catch(() => undefined);
    await swallow(client.pin('cidX', meta));
    await swallow(client.unpin('cidX'));
    await swallow(client.get('cidX'));
    await swallow(client.isPinned('cidX'));
    await swallow(
      (async () => {
        for await (const record of client.list()) void record;
      })(),
    );
    await swallow(client.peers());
  };

  it.each(['success', 'error'] as const)(
    '每個操作結束時依結果記一筆 %s 的 Cluster metric',
    async (outcome) => {
      const metrics = createNoopMetrics();
      const record = vi.spyOn(metrics, 'recordCluster');

      await runAll(instrumentClusterClient(clusterThat(outcome), metrics));

      expect(record.mock.calls.map(([operation, result]) => [operation, result])).toEqual([
        ['pin', outcome],
        ['unpin', outcome],
        ['get', outcome],
        ['get', outcome],
        ['list', outcome],
        ['peers', outcome],
      ]);
    },
  );

  it('失敗時把底層的錯誤原樣拋出', async () => {
    const failure = new Error('cluster down');
    const client = instrumentClusterClient(
      { ...clusterThat('success'), pin: () => Promise.reject(failure) },
      createNoopMetrics(),
    );
    await expect(client.pin('cidX', meta)).rejects.toBe(failure);
  });
});
