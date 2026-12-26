/**
 * 兩件作品共用同一份內容時的保存：真的管理 API、PinExecutor、DAG 搬運、reconcile、DMCA 執行器與
 * 配額帳，加上 Cluster pinset 與 Kubo repo 的記憶體模型。Kubo 模型的 GC 以目前 pinset 的 CID 為根
 * 標記可達的區塊並移除其餘區塊。
 */
import * as dagPb from '@ipld/dag-pb';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiServer } from '../api';
import {
  createStubTakedowns,
  signedPin,
  signedUnpin,
  stubDeps,
  type TestSigner,
} from '../api/api.test-support';
import { decodeWorkRoot, emptyDerivedState } from '../core';
import { createDmcaLifecycleExecutor } from '../dmca';
import { createUnfinishedPins, QuotaLedger } from '../pinning';
import { createClusterModel } from '../pinning/cluster-model.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import { measureCompleteDag, reconcileCheckpoint, type RequiredWork } from '../subscriber';
import {
  fakeCheckpoint,
  fakeCtx,
  fakeDenyList,
  type FakeCheckpointOptions,
} from '../subscriber/reconcile.test-support';
import {
  authorOf,
  CHUNK,
  cidOf,
  contentBytes,
  contentDagOf,
  createKuboRepoModel,
  identityCidOf,
  sourceOf,
  stateWithRecords,
  unixFsNode,
  workOf,
  type WorkFixture,
} from '../subscriber/work.test-support';
import { createPinExecutor } from './pin-wiring';
import { createQuotaAccounting } from './quota-accounting';

const CONTENTS = [
  ['單塊內容', contentDagOf(contentBytes(4_096))],
  ['多塊內容', contentDagOf(contentBytes(2 * CHUNK + 17))],
  ['含重複區塊的內容', contentDagOf(new Uint8Array(3 * CHUNK + 5).fill(7))],
] as const;

const LIMITS = { perSignerMaxPins: 100, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 };

let closeApi: (() => Promise<void>) | undefined;

afterEach(async () => {
  await closeApi?.();
  closeApi = undefined;
});

async function harness(works: readonly WorkFixture[], quota: QuotaLedger = newQuota()) {
  const stubs = stubDeps();
  const cluster = createClusterModel();
  const kubo = createKuboRepoModel();
  const takedowns = createStubTakedowns();
  const records = new Map<string, NonNullable<RequiredWork['record']>>();
  const server = createApiServer({
    ...stubs,
    config: {
      ...stubs.config,
      auth: { authorizedSigners: [stubs.whitelisted.peerId, stubs.stranger.peerId] },
    },
    cluster,
    kubo,
    quota,
    takedowns,
    pinExecutor: createPinExecutor({
      cluster,
      kubo,
      blocks: sourceOf(...works),
      currentState: () => stateWithRecords(records),
    }),
  });
  closeApi = () => server.close();
  const base = `http://127.0.0.1:${await server.ready}`;
  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body) });
  const block = (root: string, cid: string): Promise<Response> =>
    fetch(`${base}/api/ugc/${root}/blocks/${cid}`);

  /** 只以作品 CID 由公開 API 取回完整檔案；任何一塊取不到時為 null。 */
  const download = async (root: string): Promise<Uint8Array | null> => {
    const read = async (cid: string): Promise<Uint8Array | null> => {
      const response = await block(root, cid);
      return response.status === 200 ? new Uint8Array(await response.arrayBuffer()) : null;
    };
    const rootBytes = await read(root);
    const content = rootBytes === null ? undefined : decodeWorkRoot(rootBytes)?.content;
    const contentRoot = content === undefined ? null : await read(content);
    if (content === undefined || contentRoot === null) return null;
    if (CID.parse(content).code !== dagPb.code) return contentRoot;
    const parts: Uint8Array[] = [];
    for (const link of dagPb.decode(contentRoot).Links) {
      const part = await read(link.Hash.toString());
      if (part === null) return null;
      parts.push(part);
    }
    return new Uint8Array(Buffer.concat(parts));
  };

  return {
    alice: stubs.whitelisted,
    bob: stubs.stranger,
    cluster,
    kubo,
    quota,
    takedowns,
    records,
    block,
    download,
    async pin(signer: TestSigner, cid: string, sizeHintBytes: number) {
      const response = await post('/pin', await signedPin(signer, cid, { sizeHintBytes }));
      return { status: response.status, body: (await response.json()) as unknown };
    },
    async unpin(signer: TestSigner, cid: string) {
      return (await post('/unpin', await signedUnpin(signer, cid))).status;
    },
    async reconcile(options: FakeCheckpointOptions) {
      const { checkpoint, state } = fakeCheckpoint(options);
      return reconcileCheckpoint(
        {
          cluster,
          kubo,
          blocks: fakeCtx().blocks,
          quota,
          takedowns: { ...takedowns, takenDownCids: () => [...takedowns.cids] },
          denyList: fakeDenyList,
          unfinished: createUnfinishedPins({ cluster, quota }),
        },
        checkpoint,
        state,
      );
    },
    gc: () => kubo.gc(cluster.pins.keys()),
  };
}

function newQuota(): QuotaLedger {
  return availableQuotaLedger(LIMITS);
}

/** 把取回的檔案重新切成內容 DAG，回傳它的內容 CID；沒有取回時為 null。 */
function contentCidOf(file: Uint8Array | null): string | null {
  return file === null ? null : contentDagOf(file).root;
}

describe('以作品 CID 保存', () => {
  it.each(CONTENTS)('%s：只給作品 CID 就完成搬運、pin 與下載', async (_label, content) => {
    const work = workOf(1, content);
    const h = await harness([work]);
    h.records.set(work.root, { author: work.author, content: work.content });

    expect(await h.pin(h.alice, work.root, work.totalBytes)).toEqual({
      status: 200,
      body: { ok: true, cid: work.root },
    });
    expect([...h.cluster.pins.values()]).toEqual([
      {
        cid: work.root,
        meta: {
          category: 'part',
          signers: [h.alice.peerId],
          source: 'api',
          logicalSizeBytes: work.totalBytes,
          content: work.content,
        },
      },
    ]);
    h.gc();
    expect(contentCidOf(await h.download(work.root))).toBe(work.content);
    // 內容 CID 只在作品 CID 之下供應；以內容 CID 為根時沒有入帳。
    expect((await h.block(work.root, work.content)).status).toBe(200);
    expect((await h.block(work.content, work.content)).status).toBe(404);
  });

  it.each<[string, (work: WorkFixture) => { cid?: string; author?: string; content?: string }]>([
    ['CID 是內容 CID', (work) => ({ cid: work.content })],
    ['作者與帳本紀錄不同', () => ({ author: authorOf(2) })],
    ['內容與帳本紀錄不同', () => ({ content: CONTENTS[0][1].root })],
  ])('%s：422，不留 pin、入帳與保留', async (_label, change) => {
    const work = workOf(1, CONTENTS[1][1]);
    const h = await harness([work]);
    const { cid = work.root, author = work.author, content = work.content } = change(work);
    h.records.set(work.root, { author, content });
    expect(await h.pin(h.alice, cid, work.totalBytes)).toEqual({
      status: 422,
      body: { error: 'INVALID_WORK' },
    });
    expect(h.cluster.pinCalls).toEqual([]);
    expect(h.quota.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
    expect(h.quota.hasReservation(work.root)).toBe(false);
  });

  it('內容子塊的雜湊是 identity：422，不留 pin 與入帳', async () => {
    const full = contentBytes(CHUNK);
    const tail = contentBytes(17);
    const fullCid = cidOf(full, raw.code);
    const node = unixFsNode([
      { cid: fullCid, size: CHUNK },
      { cid: identityCidOf(tail), size: tail.byteLength },
    ]);
    const root = cidOf(node, dagPb.code);
    const blocks = new Map([
      [root, node],
      [fullCid, full],
      [identityCidOf(tail), tail],
    ]);
    const work = workOf(1, { root, blocks });
    const h = await harness([work]);
    expect(await h.pin(h.alice, work.root, work.totalBytes)).toEqual({
      status: 422,
      body: { error: 'INVALID_WORK' },
    });
    expect(h.cluster.pinCalls).toEqual([]);
    expect(h.quota.snapshot().totalPins).toBe(0);
  });

  it.each(['作品根', '內容塊'])('來源的%s bytes 與 CID 不符：504，不留 pin', async (which) => {
    const work = workOf(1, CONTENTS[1][1]);
    const target = which === '作品根' ? work.root : [...work.blocks.keys()].at(-1)!;
    const blocks = new Map([...work.blocks, [target, contentBytes(9)]] as const);
    const h = await harness([{ ...work, blocks }]);
    expect((await h.pin(h.alice, work.root, work.totalBytes)).status).toBe(504);
    expect(h.cluster.pinCalls).toEqual([]);
    expect(h.quota.snapshot().totalPins).toBe(0);
  });
});

describe('兩件作品共用同一份內容', () => {
  const pair = (content: (typeof CONTENTS)[number][1]) => {
    const first = workOf(1, content);
    const second = workOf(2, content);
    return { first, second };
  };

  type Harness = Awaited<ReturnType<typeof harness>>;
  const REMOVALS: readonly (readonly [string, (h: Harness, cid: string) => Promise<unknown>])[] = [
    ['退役', (h, cid) => h.reconcile({ retired: [cid] })],
    ['進黑名單', (h, cid) => h.reconcile({ blacklist: [cid] })],
    ['由請求者取消', (h, cid) => h.unpin(h.alice, cid)],
  ];

  it.each(
    CONTENTS.flatMap(([label, content]) =>
      REMOVALS.map(([name, remove]) => [label, name, remove, content] as const),
    ),
  )(
    '%s，其中一件%s：另一件取得到完整檔案，兩件都取消後區塊全部移除',
    async (_label, _name, remove, content) => {
      const { first, second } = pair(content);
      const h = await harness([first, second]);
      expect((await h.pin(h.alice, first.root, first.totalBytes)).status).toBe(200);
      expect((await h.pin(h.bob, second.root, second.totalBytes)).status).toBe(200);
      expect(h.quota.snapshot()).toMatchObject({
        totalPins: 2,
        totalLogicalSizeBytes: first.totalBytes + second.totalBytes,
        physicalSizeBytes: second.totalBytes + first.blocks.get(first.root)!.byteLength,
      });

      await remove(h, first.root);
      h.gc();

      expect(h.cluster.pins.has(first.root)).toBe(false);
      expect(h.cluster.pins.has(second.root)).toBe(true);
      expect(h.quota.hasPin(first.root)).toBe(false);
      expect(h.kubo.stored.has(first.root)).toBe(false);
      expect(await h.download(first.root)).toBeNull();
      expect(contentCidOf(await h.download(second.root))).toBe(second.content);
      await expect(measureCompleteDag({ root: second.root, kubo: h.kubo })).resolves.toMatchObject({
        kind: 'complete',
      });

      expect(await h.unpin(h.bob, second.root)).toBe(200);
      h.gc();
      for (const cid of [...first.blocks.keys(), ...second.blocks.keys()]) {
        expect(h.kubo.stored.has(cid)).toBe(false);
      }
    },
  );

  it.each(CONTENTS)(
    '%s，內容在 DMCA 下架期間的 reconcile：兩件都取消，區塊全部移除，配額帳歸零',
    async (_label, content) => {
      const { first, second } = pair(content);
      const h = await harness([first, second]);
      await h.pin(h.alice, first.root, first.totalBytes);
      await h.pin(h.bob, second.root, second.totalBytes);
      h.takedowns.cids.add(first.content);
      await h.reconcile({});
      h.gc();
      for (const work of [first, second]) {
        expect(h.cluster.pins.has(work.root)).toBe(false);
        expect(h.quota.hasPin(work.root)).toBe(false);
        for (const cid of work.blocks.keys()) expect(h.kubo.stored.has(cid)).toBe(false);
      }
    },
  );

  it('重建的配額帳與逐筆入帳相同：件數與 logical 各計、physical 的共用區塊計一次', async () => {
    const { first, second } = pair(CONTENTS[2][1]);
    const h = await harness([first, second]);
    await h.pin(h.alice, first.root, first.totalBytes);
    await h.pin(h.bob, second.root, second.totalBytes);
    const rebuilt = new QuotaLedger(LIMITS);
    const accounting = createQuotaAccounting({
      cluster: h.cluster,
      kubo: h.kubo,
      quota: rebuilt,
      unfinished: createUnfinishedPins({ cluster: h.cluster, quota: rebuilt }),
    });
    await expect(accounting.ensureAvailable()).resolves.toEqual({ ok: true, rebuiltPins: 2 });
    expect(rebuilt.snapshot()).toEqual(h.quota.snapshot());
    expect(rebuilt.hasRootBlock(first.root, first.content)).toBe(true);
  });

  it('DMCA 執行器恢復其中一件：以作品 CID 重新 pin，metadata 帶內容 CID', async () => {
    const { first, second } = pair(CONTENTS[1][1]);
    const h = await harness([first, second]);
    await h.pin(h.alice, first.root, first.totalBytes);
    await h.pin(h.bob, second.root, second.totalBytes);
    const executor = createDmcaLifecycleExecutor({
      cluster: h.cluster,
      kubo: h.kubo,
      quota: h.quota,
      currentState: emptyDerivedState,
      unfinished: createUnfinishedPins(h),
    });
    const saved = await executor.pinsOfContents([first.content]);
    expect(saved.map((pin) => pin.cid).sort()).toEqual([first.root, second.root].sort());
    await executor.unpin(
      [first.content],
      saved.map((pin) => pin.cid),
    );
    const { metadata } = saved.find((pin) => pin.cid === first.root)!;
    await expect(executor.restore(first.root, metadata!, () => false)).resolves.toEqual({
      kind: 'restored',
      outcome: 'repinned',
    });
    expect(h.cluster.pins.get(first.root)?.meta).toMatchObject({
      signers: [h.alice.peerId],
      logicalSizeBytes: first.totalBytes,
      content: first.content,
    });
  });
});

describe('多件作品任意 pin 與取消', () => {
  it('每一步 GC 之後，留下的區塊等於目前各 pin 可達區塊的聯集，配額帳的 physical 等於它們的總和', async () => {
    const works = CONTENTS.flatMap(([, content]) => [1, 2, 3].map((seed) => workOf(seed, content)));
    const h = await harness(works);
    let state = 0x2f6e2b1;
    const next = (bound: number): number => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (state >>> 8) % bound;
    };
    let removals = 0;
    for (let step = 0; step < 60; step += 1) {
      const work = works[next(works.length)]!;
      if (h.cluster.pins.has(work.root)) {
        expect(await h.unpin(h.alice, work.root)).toBe(200);
        removals += 1;
      } else {
        expect((await h.pin(h.alice, work.root, work.totalBytes)).status).toBe(200);
      }
      h.gc();
      const expected = new Map(
        works.filter(({ root }) => h.cluster.pins.has(root)).flatMap(({ blocks }) => [...blocks]),
      );
      expect(new Set(h.kubo.stored.keys())).toEqual(new Set(expected.keys()));
      const bytes = [...expected.values()].reduce((sum, block) => sum + block.byteLength, 0);
      expect(h.quota.snapshot().physicalSizeBytes).toBe(bytes);
    }
    expect(removals).toBeGreaterThan(10);
  });
});
