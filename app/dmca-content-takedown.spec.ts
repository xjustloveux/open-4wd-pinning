/**
 * DMCA 以內容 CID 下架與恢復：真的 DMCA 服務（level 案卷 store）與執行器、管理 API、PinExecutor、
 * reconcile 與配額帳，加上 Cluster pinset 與 Kubo repo 的記憶體模型。作品是真的作品根區塊與內容 DAG。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiServer, DMCA_TAKEN_DOWN } from '../api';
import {
  makeSigner,
  signedPin,
  signedUnpin,
  stubDeps,
  type TestSigner,
} from '../api/api.test-support';
import {
  createDmcaLifecycleExecutor,
  createDmcaService,
  createNoticeStore,
  DmcaContentCheckUnavailableError,
  DmcaContentUnresolvedError,
  DmcaServiceManagedContentError,
  DmcaTakedownSet,
  resourceByCidOf,
  type NoticeRecord,
  type NoticeStore,
} from '../dmca';
import {
  createCapturingMailer,
  TEST_OBSERVATION,
  validCounter,
  validNotice,
} from '../dmca/dmca.test-support';
import { createUnfinishedPins, type QuotaLedger } from '../pinning';
import { createClusterModel } from '../pinning/cluster-model.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import { DenyList, reconcileCheckpoint } from '../subscriber';
import {
  fakeCheckpoint,
  fakeCtx,
  type FakeCheckpointOptions,
} from '../subscriber/reconcile.test-support';
import {
  CHUNK,
  cidOf,
  contentBytes,
  contentDagOf,
  createKuboRepoModel,
  sourceOf,
  stateWithRecords,
  workOf,
  type WorkFixture,
} from '../subscriber/work.test-support';
import { createPinExecutor } from './pin-wiring';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60_000;
const LIMITS = { perSignerMaxPins: 100, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 };

const CONTENT = contentDagOf(contentBytes(2 * CHUNK + 17));
/** 三位作者（種子 1、2、3）以同一份內容各建一件作品。 */
const WORKS = [1, 2, 3].map((seed) => workOf(seed, CONTENT)) as [
  WorkFixture,
  WorkFixture,
  WorkFixture,
];
/** 內容與 {@link WORKS} 不同的作品。 */
const UNRELATED = workOf(1, contentDagOf(contentBytes(4_096, 5)));

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function harness(
  options: {
    readonly works?: readonly WorkFixture[];
    readonly quota?: QuotaLedger;
    readonly pinTimeoutMs?: number;
  } = {},
) {
  const works = options.works ?? [...WORKS, UNRELATED];
  const dir = await mkdtemp(join(tmpdir(), 'dmca-content-'));
  const store: NoticeStore = createNoticeStore(join(dir, 'dmca-notices'));
  cleanups.push(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const stubs = stubDeps();
  // 三位請求者以信譽取得授權，`operator` 是白名單成員。
  const signers = [makeSigner(11), makeSigner(12), makeSigner(13)] as const;
  const operator = stubs.whitelisted;
  const cluster = createClusterModel();
  const kubo = createKuboRepoModel();
  const quota = options.quota ?? availableQuotaLedger(LIMITS);
  const takedowns = new DmcaTakedownSet();
  /** 治理黑名單上的作品 CID。 */
  const blacklist = new Set<string>();
  /** 節點帳本記為退役的作品 CID。 */
  const retired = new Set<string>();
  const records = new Map<string, { readonly author: string; readonly content: string }>();
  const mail = createCapturingMailer();
  let now = NOW;
  const unfinished = createUnfinishedPins({ cluster, quota });
  const executor = createDmcaLifecycleExecutor({
    unfinished,
    cluster,
    kubo,
    quota,
    currentState: () => stateWithRecords(records),
  });
  const svc = createDmcaService({
    store,
    mailer: mail,
    executor,
    clock: { now: () => now },
    takedowns,
    isBlacklisted: (cid) => blacklist.has(cid),
    isRetired: (cid) => retired.has(cid),
    agentEmail: 'agent@example.org',
  });
  const denyList = new DenyList({
    currentState: () => stateWithRecords(records),
    countNotRestoredTakedowns: (signer) => svc.countNotRestoredTakedowns(signer),
  });
  const server = createApiServer({
    ...stubs,
    config: {
      ...stubs.config,
      pinTimeoutMs: options.pinTimeoutMs ?? stubs.config.pinTimeoutMs,
      auth: { authorizedSigners: [operator.peerId], reputationThreshold: 500 },
    },
    authDeps: {
      reputationOf: () => 500,
      isRepeatInfringer: (signer) => denyList.isRepeatInfringer(signer),
    },
    cluster,
    kubo,
    quota,
    takedowns,
    heldRequests: svc,
    denyList: { ...stubs.denyList, isRetired: (cid) => retired.has(cid) },
    pinExecutor: createPinExecutor({
      cluster,
      kubo,
      blocks: sourceOf(...works),
      currentState: () => stateWithRecords(records),
    }),
  });
  cleanups.push(() => server.close());
  const base = `http://127.0.0.1:${await server.ready}`;

  const notify = async (cids: readonly string[]): Promise<string> => {
    const notice = validNotice();
    notice.infringingContent = cids.map((cid) => ({
      type: 'part',
      cid,
      url: 'https://example.org/part/1',
      description: 'infringing part',
    }));
    return (await svc.submitNotice(notice, TEST_OBSERVATION)).noticeId;
  };

  return {
    signers,
    operator,
    cluster,
    kubo,
    quota,
    takedowns,
    blacklist,
    retired,
    records,
    store,
    svc,
    notify,
    advance(ms: number): void {
      now += ms;
    },
    async pin(signer: TestSigner, work: WorkFixture) {
      const body = await signedPin(signer, work.root, { sizeHintBytes: work.totalBytes });
      const response = await fetch(`${base}/pin`, { method: 'POST', body: JSON.stringify(body) });
      return { status: response.status, body: (await response.json()) as unknown };
    },
    async unpin(signer: TestSigner, work: WorkFixture) {
      const body = await signedUnpin(signer, work.root);
      const response = await fetch(`${base}/unpin`, { method: 'POST', body: JSON.stringify(body) });
      return { status: response.status, body: (await response.json()) as unknown };
    },
    /** Cluster 上這件作品的請求者；沒有 pin 時為 undefined。 */
    requesters: (work: WorkFixture) => {
      const record = cluster.pins.get(work.root);
      return record === undefined ? undefined : (record.meta.signers ?? []);
    },
    /** 三位請求者之中，配額帳上有計費的。 */
    charged: () => {
      const rooms = signers.map((signer) =>
        quota.admit({
          cid: 'probe',
          signers: [signer.peerId],
          logicalSizeBytes: LIMITS.perSignerMaxSizeGb * 1024 ** 3,
          physicalSizeBytes: 1,
        }),
      );
      return signers.filter((_, index) => !rooms[index]!.allowed).map((signer) => signer.peerId);
    },
    /** 閘道供應作品根區塊時的狀態碼。 */
    async readStatus(work: WorkFixture): Promise<number> {
      return (await fetch(`${base}/api/ugc/${work.root}/blocks/${work.root}`)).status;
    },
    async takedown(cids: readonly string[]): Promise<string> {
      const noticeId = await notify(cids);
      await svc.confirmEmail(mail.lastConfirmToken());
      return noticeId;
    },
    confirm: () => svc.confirmEmail(mail.lastConfirmToken()),
    record: async (id: string): Promise<NoticeRecord> => (await store.get(id))!,
    async restore(id: string): Promise<void> {
      await svc.adminDecide(id, 'restore', 'restore');
      await svc.retryDueRestores(now);
    },
    retry: () => svc.retryDueRestores(now),
    sweep: () => svc.sweepTakedowns(now),
    async counter(id: string, signer: string) {
      const record = (await store.get(id))!;
      return svc.submitCounter(
        {
          mode: 'signed-uploader',
          signed: {
            payload: validCounter(id, record.affectedCIDs),
            timestamp: now,
            nonceHex: '00'.repeat(16),
            signer,
            signatureHex: '00'.repeat(64),
          },
        },
        signer,
      );
    },
    async reconcile(checkpoint: FakeCheckpointOptions = {}) {
      const { checkpoint: adopted, state } = fakeCheckpoint(checkpoint);
      return reconcileCheckpoint(
        {
          cluster,
          kubo,
          blocks: fakeCtx().blocks,
          quota,
          takedowns,
          denyList: {
            isBlacklisted: (cid) => blacklist.has(cid),
            isRetired: (cid) => retired.has(cid),
          },
          unfinished,
          beforeTakedownUnpin: (record) => svc.recordWithdrawnPin(record),
        },
        adopted,
        state,
      );
    },
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

/** 三位作者依序 pin 各自的作品。 */
async function pinWorks(h: Harness, works: readonly WorkFixture[]): Promise<void> {
  for (const [index, work] of works.entries()) {
    expect((await h.pin(h.signers[index]!, work)).status).toBe(200);
  }
}

/** 案卷記下的作品 pin：作品 CID → 上傳者。 */
function recordedPins(record: NoticeRecord): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.values(record.pinsByContent ?? {}).flatMap((pins) =>
      pins.map((pin) => [pin.cid, pin.uploader]),
    ),
  );
}

describe('一份內容的下架與恢復', () => {
  it('一份通知把同內容的作品全部下架；恢復後各自的請求者、metadata 與配額和下架之前相同', async () => {
    const h = await harness();
    const [first, second] = WORKS;
    await pinWorks(h, [first, second]);
    expect((await h.pin(h.signers[0], UNRELATED)).status).toBe(200);
    const before = new Map([...h.cluster.pins].map(([cid, { meta }]) => [cid, meta]));
    const usage = h.quota.snapshot();

    const id = await h.takedown([CONTENT.root]);

    expect([...h.cluster.pins.keys()]).toEqual([UNRELATED.root]);
    expect(h.quota.snapshot()).toMatchObject({
      totalPins: 1,
      totalLogicalSizeBytes: UNRELATED.totalBytes,
    });
    for (const work of [first, second]) expect(await h.readStatus(work)).toBe(404);
    expect(await h.readStatus(UNRELATED)).toBe(200);
    const record = await h.record(id);
    expect(record.status).toBe('taken_down');
    expect(recordedPins(record)).toEqual({
      [first.root]: h.signers[0].peerId,
      [second.root]: h.signers[1].peerId,
    });

    await h.restore(id);

    expect(new Map([...h.cluster.pins].map(([cid, { meta }]) => [cid, meta]))).toEqual(before);
    expect(h.quota.snapshot()).toEqual(usage);
    for (const work of [first, second]) expect(await h.readStatus(work)).toBe(200);
    expect(resourceByCidOf(await h.record(id))[CONTENT.root]?.status).toBe('restored');
  });

  it('下架期間第三位作者送出同內容的作品：/pin 回 DMCA_TAKEN_DOWN，不搬運內容、不留 pin 與保留', async () => {
    const h = await harness();
    await pinWorks(h, [WORKS[0]]);
    const id = await h.takedown([CONTENT.root]);
    h.kubo.stored.clear();

    expect(await h.pin(h.signers[2], WORKS[2])).toEqual({
      status: 403,
      body: { error: DMCA_TAKEN_DOWN },
    });

    expect(h.kubo.stored.size).toBe(0);
    expect(h.cluster.pinCalls).toEqual([WORKS[0].root]);
    expect(h.quota.hasReservation(WORKS[2].root)).toBe(false);
    expect(await h.readStatus(WORKS[2])).toBe(404);
    expect(Object.keys(recordedPins(await h.record(id)))).toEqual([WORKS[0].root]);
    // 內容不在下架期間的作品照常受理。
    expect((await h.pin(h.signers[2], UNRELATED)).status).toBe(200);
  });

  it.each<[string, (h: Harness) => Promise<unknown>]>([
    ['reconcile', (h) => h.reconcile()],
    ['巡檢', (h) => h.sweep()],
  ])(
    '下架期間 Cluster 上出現的同內容 pin 由%s補進案卷並取消，恢復時一起恢復',
    async (_label, clean) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const h = await harness();
      await pinWorks(h, WORKS);
      const late = h.cluster.pins.get(WORKS[2].root)!;
      h.cluster.pins.delete(WORKS[2].root);
      h.quota.recordUnpin(WORKS[2].root);
      const id = await h.takedown([CONTENT.root]);
      h.cluster.pins.set(WORKS[2].root, late);

      await clean(h);

      expect(h.cluster.pins.has(WORKS[2].root)).toBe(false);
      expect(recordedPins(await h.record(id))).toEqual(
        Object.fromEntries(WORKS.map((work, index) => [work.root, h.signers[index]!.peerId])),
      );

      await h.restore(id);

      for (const [index, work] of WORKS.entries()) {
        expect(h.cluster.pins.get(work.root)?.meta).toEqual({
          category: 'part',
          signers: [h.signers[index]!.peerId],
          source: 'api',
          logicalSizeBytes: work.totalBytes,
          content: work.content,
        });
      }
      expect(h.quota.rootsOfContent(CONTENT.root).sort()).toEqual(
        WORKS.map((work) => work.root).sort(),
      );
    },
  );

  it('reconcile 無法把 pin 補進案卷時不取消它並記警告；下一次補進案卷後取消', async () => {
    const h = await harness();
    await pinWorks(h, WORKS);
    const late = h.cluster.pins.get(WORKS[2].root)!;
    h.cluster.pins.delete(WORKS[2].root);
    const id = await h.takedown([CONTENT.root]);
    h.cluster.pins.set(WORKS[2].root, late);
    const put = vi.spyOn(h.store, 'put').mockRejectedValueOnce(new Error('store unavailable'));

    const report = await h.reconcile();

    expect(put).toHaveBeenCalled();
    expect(report.warnings).toEqual([
      { cid: WORKS[2].root, operation: 'unpin', message: 'store unavailable' },
    ]);
    expect(h.cluster.pins.has(WORKS[2].root)).toBe(true);
    expect(recordedPins(await h.record(id))).not.toHaveProperty(WORKS[2].root);

    expect((await h.reconcile()).warnings).toEqual([]);
    expect(h.cluster.pins.has(WORKS[2].root)).toBe(false);
    expect(recordedPins(await h.record(id))).toHaveProperty(WORKS[2].root);
  });

  it('治理下架其中一件：只取消那一件的 pin，同內容的另一件照常供應', async () => {
    const h = await harness();
    const [first, second] = WORKS;
    await pinWorks(h, [first, second]);
    h.blacklist.add(first.root);
    await h.reconcile({ blacklist: [first.root] });
    expect(h.cluster.pins.has(first.root)).toBe(false);
    expect(h.cluster.pins.has(second.root)).toBe(true);
    expect(await h.readStatus(second)).toBe(200);
    expect(h.takedowns.takenDownCids()).toEqual([]);
  });

  it('內容 CID 等於另一件作品的內容子塊：只下架以它為內容的作品', async () => {
    const chunk = contentBytes(2 * CHUNK + 17).slice(0, CHUNK);
    const small = workOf(2, contentDagOf(chunk));
    const large = WORKS[0];
    expect(large.blocks.has(small.content)).toBe(true);
    const h = await harness({ works: [small, large] });
    expect((await h.pin(h.signers[0], large)).status).toBe(200);
    expect((await h.pin(h.signers[1], small)).status).toBe(200);

    await h.takedown([small.content]);

    expect([...h.cluster.pins.keys()]).toEqual([large.root]);
    expect(await h.readStatus(small)).toBe(404);
    expect(await h.readStatus(large)).toBe(200);
  });

  it('下架執行到一半中斷：重跑之後全部取消，案卷記下的 pin 與一次完成時相同', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = await harness();
    await pinWorks(h, WORKS);
    h.cluster.failUnpin(WORKS[1].root, 500);
    await h.notify([CONTENT.root]);
    await expect(h.confirm()).rejects.toThrow();
    expect(h.cluster.pins.has(WORKS[0].root)).toBe(false);
    expect(h.cluster.pins.has(WORKS[1].root)).toBe(true);
    // 中斷期間沒有取消完的作品也不供應。
    expect(await h.readStatus(WORKS[1])).toBe(404);

    h.advance(DAY);
    await h.sweep();

    const [record] = await h.store.list({ status: 'taken_down' });
    expect(h.cluster.pins.size).toBe(0);
    expect(h.quota.snapshot().totalPins).toBe(0);
    expect(recordedPins(record!)).toEqual(
      Object.fromEntries(WORKS.map((work, index) => [work.root, h.signers[index]!.peerId])),
    );
    expect(record!.pinsByContent![CONTENT.root]).toHaveLength(WORKS.length);
    await h.restore(record!._id);
    expect([...h.cluster.pins.keys()].sort()).toEqual(WORKS.map((work) => work.root).sort());
  });

  it('補進案卷排在解除法律阻擋之後執行時，已解除的案件不加入那筆 pin', async () => {
    const h = await harness();
    const [first, second] = WORKS;
    await pinWorks(h, [first, second]);
    const late = h.cluster.pins.get(second.root)!;
    h.cluster.pins.delete(second.root);
    const id = await h.takedown([CONTENT.root]);
    await Promise.all([
      h.svc.adminDecide(id, 'restore', 'restore'),
      h.svc.recordWithdrawnPin(late),
    ]);
    expect(Object.keys(recordedPins(await h.record(id)))).toEqual([first.root]);
  });

  it('新通知不承接已結束案件中恢復完成的 pin：作者之後自行取消的作品不記入', async () => {
    const h = await harness();
    const [first, second] = WORKS;
    await pinWorks(h, [first, second]);
    await h.restore(await h.takedown([CONTENT.root]));
    h.cluster.pins.delete(second.root);
    h.quota.recordUnpin(second.root);
    h.advance(1_000);
    const next = await h.takedown([CONTENT.root]);
    expect(Object.keys(recordedPins(await h.record(next)))).toEqual([first.root]);
  });

  it('Cluster 的 pin 記錄不完整而擋住同內容的案件存有完整記錄：新案件採用完整的記錄', async () => {
    const h = await harness();
    const [first] = WORKS;
    await pinWorks(h, [first]);
    const older = await h.takedown([CONTENT.root]);
    h.cluster.pins.set(first.root, { cid: first.root, meta: { content: CONTENT.root } });
    h.advance(1_000);
    const newer = await h.takedown([CONTENT.root]);
    const pinOf = async (id: string) =>
      (await h.record(id)).pinsByContent![CONTENT.root]!.map(({ cid, uploader, metadata }) => ({
        cid,
        uploader,
        metadata,
      }));
    expect((await pinOf(newer))[0]!.metadata).toBeDefined();
    expect(await pinOf(newer)).toEqual(await pinOf(older));
  });

  it('同一內容先後兩份通知：第二份承接已取消的 pin，兩份都解除之後才恢復，每件入帳一次', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = await harness();
    const [first, second] = WORKS;
    await pinWorks(h, [first, second]);
    const usage = h.quota.snapshot();
    const older = await h.takedown([CONTENT.root]);
    h.advance(1_000);
    const newer = await h.takedown([first.root]);
    expect((await h.record(newer)).affectedCIDs).toEqual([CONTENT.root]);
    expect(recordedPins(await h.record(newer))).toEqual(recordedPins(await h.record(older)));

    await h.restore(older);
    expect(h.cluster.pins.size).toBe(0);

    await h.restore(newer);
    h.advance(DAY);
    await h.retry();
    expect([...h.cluster.pins.keys()].sort()).toEqual([first.root, second.root].sort());
    expect(h.quota.snapshot()).toEqual(usage);
    for (const id of [older, newer]) {
      expect(resourceByCidOf(await h.record(id))[CONTENT.root]?.status).toBe('restored');
    }
  });

  it('恢復的 Cluster pin 已送出時另一案開始下架同內容：回應後取消、不入帳；後案解除後全部恢復', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = await harness();
    const [first, second] = WORKS;
    await pinWorks(h, [first, second]);
    const usage = h.quota.snapshot();
    const older = await h.takedown([CONTENT.root]);
    const newer = await h.notify([CONTENT.root]);
    await h.svc.adminDecide(older, 'restore', 'restore');
    const held = h.cluster.holdPin(first.root, 'on-resolve');
    const restoring = h.retry();
    await held.sent;
    const confirming = h.confirm();
    await vi.waitFor(() => expect(h.takedowns.isTakenDown(CONTENT.root)).toBe(true));
    held.release();
    await restoring;
    await confirming;

    expect(h.cluster.pins.size).toBe(0);
    expect(h.quota.snapshot().totalPins).toBe(0);
    expect(recordedPins(await h.record(newer))).toEqual({
      [first.root]: h.signers[0].peerId,
      [second.root]: h.signers[1].peerId,
    });

    await h.restore(newer);
    h.advance(DAY);
    await h.retry();
    expect([...h.cluster.pins.keys()].sort()).toEqual([first.root, second.root].sort());
    expect(h.quota.snapshot()).toEqual(usage);
  });

  it('讀取其他案卷期間前案解除阻擋：新案件照樣承接前案記下的 pin', async () => {
    const h = await harness();
    const [first, second] = WORKS;
    await pinWorks(h, [first, second]);
    const older = await h.takedown([CONTENT.root]);
    const newer = await h.notify([CONTENT.root]);
    const list = h.store.list.bind(h.store);
    vi.spyOn(h.store, 'list').mockImplementationOnce(async (filter) => {
      const records = await list(filter);
      await h.svc.adminDecide(older, 'restore', 'restore');
      return records;
    });
    await h.confirm();
    expect((await h.record(older)).status).toBe('restored_after_counter');
    expect(recordedPins(await h.record(newer))).toEqual(recordedPins(await h.record(older)));
  });

  it('同一筆 pin 在 Cluster 與前案的請求者不同：新案件採用 Cluster 的記錄', async () => {
    const h = await harness();
    const [first] = WORKS;
    await pinWorks(h, [first]);
    const { meta } = h.cluster.pins.get(first.root)!;
    await h.takedown([CONTENT.root]);
    const current = { ...meta, signers: [h.signers[1].peerId], category: 'track' };
    h.cluster.pins.set(first.root, { cid: first.root, meta: current });
    const newer = await h.takedown([CONTENT.root]);
    expect((await h.record(newer)).pinsByContent![CONTENT.root]).toMatchObject([
      {
        cid: first.root,
        uploader: h.signers[1].peerId,
        metadata: { signers: [h.signers[1].peerId], category: 'track' },
      },
    ]);
  });

  it('巡檢兩張內容不同的已下架案件：各案只取消自己內容的 pin', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = await harness();
    await pinWorks(h, [WORKS[0]]);
    expect((await h.pin(h.signers[0], UNRELATED)).status).toBe(200);
    const live = [...h.cluster.pins];
    const ids = [await h.takedown([CONTENT.root]), await h.takedown([UNRELATED.content])];
    for (const [cid, record] of live) h.cluster.pins.set(cid, record);
    h.cluster.unpinCalls.length = 0;

    await h.sweep();

    expect(h.cluster.pins.size).toBe(0);
    expect([...h.cluster.unpinCalls].sort()).toEqual([WORKS[0].root, UNRELATED.root].sort());
    const lines = warn.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.endsWith(`${ids[0]} ${WORKS[0].root}`))).toHaveLength(1);
    expect(lines.filter((line) => line.endsWith(`${ids[1]} ${UNRELATED.root}`))).toHaveLength(1);
  });

  it('巡檢時 Cluster 無法列出 pin：正常結束並記警告，下一次巡檢取消', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = await harness();
    await pinWorks(h, [WORKS[0]]);
    const live = h.cluster.pins.get(WORKS[0].root)!;
    await h.takedown([CONTENT.root]);
    h.cluster.pins.set(WORKS[0].root, live);
    h.cluster.failList();

    await expect(h.sweep()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      '[dmca/service] 已下架內容的 Cluster 確認失敗',
      expect.any(Error),
    );
    expect(h.cluster.pins.has(WORKS[0].root)).toBe(true);
    await h.sweep();
    expect(h.cluster.pins.has(WORKS[0].root)).toBe(false);
  });

  it('下架期間 reconcile 取消 pin 失敗：配額帳保留這一筆，下一次取消後移除', async () => {
    const h = await harness();
    await pinWorks(h, [WORKS[0]]);
    h.takedowns.block('case', [CONTENT.root]);
    h.cluster.failUnpin(WORKS[0].root, 500);

    expect((await h.reconcile()).warnings).toMatchObject([
      { cid: WORKS[0].root, operation: 'unpin' },
    ]);
    expect(h.cluster.pins.has(WORKS[0].root)).toBe(true);
    expect(h.quota.hasPin(WORKS[0].root)).toBe(true);

    expect((await h.reconcile()).warnings).toEqual([]);
    expect(h.cluster.pins.has(WORKS[0].root)).toBe(false);
    expect(h.quota.hasPin(WORKS[0].root)).toBe(false);
  });

  it('恢復時其中一位作者的配額已滿：其餘作品照常恢復，那一件依退避重試到有額度為止', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const quota = availableQuotaLedger({ ...LIMITS, perSignerMaxPins: 1 });
    const h = await harness({ quota });
    await pinWorks(h, WORKS);
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(h.signers[0], UNRELATED)).status).toBe(200);

    await h.restore(id);

    expect([...h.cluster.pins.keys()].sort()).toEqual(
      [UNRELATED.root, WORKS[1].root, WORKS[2].root].sort(),
    );
    const partial = await h.record(id);
    expect(resourceByCidOf(partial)[CONTENT.root]?.status).toBe('restoring');
    expect(partial.pinsByContent![CONTENT.root]!.map((pin) => pin.resource.status)).toEqual([
      'restoring',
      'restored',
      'restored',
    ]);

    h.cluster.pins.delete(UNRELATED.root);
    quota.recordUnpin(UNRELATED.root);
    h.advance(DAY);
    await h.retry();
    expect(h.cluster.pins.get(WORKS[0].root)?.meta.signers).toEqual([h.signers[0].peerId]);
    expect(resourceByCidOf(await h.record(id))[CONTENT.root]?.status).toBe('restored');
  });

  it('下架開始時同內容的 pin 已送出、還沒回應：回應之後取消並拒絕，Cluster 與配額帳都沒有留下它', async () => {
    const h = await harness();
    await pinWorks(h, [WORKS[0]]);
    const held = h.cluster.holdPin(WORKS[1].root, 'on-resolve');
    const inFlight = h.pin(h.signers[1], WORKS[1]);
    await held.sent;
    await h.takedown([CONTENT.root]);
    held.release();
    expect(await inFlight).toEqual({ status: 403, body: { error: DMCA_TAKEN_DOWN } });
    expect(h.cluster.pins.size).toBe(0);
    expect(h.quota.snapshot().totalPins).toBe(0);
  });

  it('下架期間本人或他人重送 Cluster 有 pin 記錄的作品：回 DMCA_TAKEN_DOWN，Cluster 沒有新的 pin 請求', async () => {
    const h = await harness();
    await pinWorks(h, [WORKS[0]]);
    h.takedowns.block('case', [CONTENT.root]);
    for (const signer of [h.signers[0], h.signers[1]]) {
      expect(await h.pin(signer, WORKS[0])).toEqual({
        status: 403,
        body: { error: DMCA_TAKEN_DOWN },
      });
    }
    expect(h.cluster.pinCalls).toEqual([WORKS[0].root]);
  });
});

describe('請求者取消與 DMCA 案卷', () => {
  const [WORK] = WORKS;
  const OK = { status: 200, body: { ok: true, cid: WORK.root } };
  const NOT_AUTHORIZED = { status: 403, body: { error: 'NOT_AUTHORIZED' } };
  const PIN_TIMEOUT = { status: 504, body: { error: 'PIN_TIMEOUT' } };
  const onePinEach = () => availableQuotaLedger({ ...LIMITS, perSignerMaxPins: 1 });

  /** A、B 依序保存 {@link WORK}。 */
  async function twoRequesters(options: Parameters<typeof harness>[0] = {}) {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = await harness(options);
    const [a, b, c] = h.signers;
    expect(await h.pin(a, WORK)).toEqual(OK);
    expect(await h.pin(b, WORK)).toEqual(OK);
    return { h, a, b, c };
  }
  /** 過了最長的重試間隔之後再嘗試一次。 */
  const retryLater = async (h: Harness) => {
    h.advance(DAY);
    await h.retry();
  };
  const pinIn = async (h: Harness, id: string) =>
    (await h.record(id)).pinsByContent![CONTENT.root]![0]!;

  it('下架期間請求者取消回 200，恢復時只放回其他請求者；再取消一次回 NOT_AUTHORIZED', async () => {
    const { h, a, b, c } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    expect(await h.unpin(c, WORK)).toEqual(NOT_AUTHORIZED);
    expect(await h.unpin(a, WORK)).toEqual(OK);
    expect(await h.unpin(a, WORK)).toEqual(NOT_AUTHORIZED);
    await h.restore(id);
    expect(h.requesters(WORK)).toEqual([b.peerId]);
    expect(h.charged()).toEqual([b.peerId]);
  });

  it.each<[string, (h: Harness) => Promise<unknown[]>]>([
    [
      '全部請求者各自取消',
      async (h) => [await h.unpin(h.signers[0], WORK), await h.unpin(h.signers[1], WORK)],
    ],
    ['白名單成員取消整件', async (h) => [await h.unpin(h.operator, WORK)]],
  ])('下架期間%s：恢復時不放回，結果為 requests-cancelled', async (_label, cancel) => {
    const { h, a } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    for (const result of await cancel(h)) expect(result).toEqual(OK);
    expect(await h.unpin(a, WORK)).toEqual(NOT_AUTHORIZED);
    await h.restore(id);
    await retryLater(h);
    expect(h.requesters(WORK)).toBeUndefined();
    expect(h.charged()).toEqual([]);
    expect(resourceByCidOf(await h.record(id))[CONTENT.root]).toMatchObject({
      status: 'unrestorable',
      outcome: 'requests-cancelled',
    });
  });

  const BLACKLISTED = { status: 'unrestorable', outcome: 'blacklisted' };

  it('下架期間作品進入治理黑名單：恢復時不放回、不計費，結果為 blacklisted；同內容的另一件照常放回', async () => {
    const { h, a, c } = await twoRequesters();
    const [, second] = WORKS;
    expect(await h.pin(c, second)).toMatchObject({ status: 200 });
    const id = await h.takedown([CONTENT.root]);
    h.blacklist.add(WORK.root);
    await h.restore(id);
    expect([h.requesters(WORK), h.requesters(second)]).toEqual([undefined, [c.peerId]]);
    expect(h.charged()).toEqual([c.peerId]);
    const pins = (await h.record(id)).pinsByContent![CONTENT.root]!;
    expect(pins.find((pin) => pin.cid === WORK.root)!.resource).toMatchObject(BLACKLISTED);
    await retryLater(h);
    expect(h.requesters(WORK)).toBeUndefined();
    expect(await h.unpin(a, WORK)).toEqual(NOT_AUTHORIZED);
  });

  it('請求者等待配額期間作品進入治理黑名單：結束等待、不放回他，案卷沒有等待的請求者與下一次嘗試', async () => {
    const { h, a, b } = await twoRequesters({ quota: onePinEach() });
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(a, UNRELATED)).status).toBe(200);
    await h.restore(id);
    expect((await pinIn(h, id)).waiting).toEqual([a.peerId]);

    h.blacklist.add(WORK.root);
    await h.reconcile({ blacklist: [WORK.root] });
    expect((await h.unpin(a, UNRELATED)).status).toBe(200);
    await retryLater(h);
    const pin = await pinIn(h, id);
    expect(pin.resource).toMatchObject(BLACKLISTED);
    expect([pin.waiting, pin.resource.nextAttemptAt]).toEqual([undefined, undefined]);
    expect(h.requesters(WORK)).toBeUndefined();
    expect([a, b].some(({ peerId }) => h.charged().includes(peerId))).toBe(false);
  });

  it('請求者等待配額期間作品進入治理黑名單，Cluster 的記錄與額度都沒有變動：同樣結束等待', async () => {
    const { h, a } = await twoRequesters({ quota: onePinEach() });
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(a, UNRELATED)).status).toBe(200);
    await h.restore(id);
    h.blacklist.add(WORK.root);
    await retryLater(h);
    const pin = await pinIn(h, id);
    expect(pin.resource).toMatchObject(BLACKLISTED);
    expect(pin.waiting).toBeUndefined();
  });

  it('恢復嘗試的 Cluster pin 進行中作品進入治理黑名單：取消這次的 pin、不入帳，結果為 blacklisted', async () => {
    const { h } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    await h.svc.adminDecide(id, 'restore', 'restore');
    const held = h.cluster.holdPin(WORK.root, 'on-resolve');
    const restoring = h.retry();
    await held.sent;
    h.blacklist.add(WORK.root);
    held.release();
    await restoring;
    expect(h.requesters(WORK)).toBeUndefined();
    expect(h.charged()).toEqual([]);
    expect((await pinIn(h, id)).resource).toMatchObject(BLACKLISTED);
  });

  it('退役期間 /pin 回 WORK_RETIRED，reconcile 取消既有的 pin；取消退役之後 /pin 成功，之後的 reconcile 維持它', async () => {
    const { h, a, c } = await twoRequesters();
    h.retired.add(WORK.root);
    expect(await h.pin(c, WORK)).toEqual({ status: 503, body: { error: 'WORK_RETIRED' } });
    expect(h.charged()).not.toContain(c.peerId);
    await h.reconcile({ retired: [...h.retired] });
    expect([h.requesters(WORK), h.charged()]).toEqual([undefined, []]);
    expect((await h.pin(a, WORK)).status).toBe(503);
    expect([h.requesters(WORK), h.charged()]).toEqual([undefined, []]);

    h.retired.clear();
    expect(await h.pin(a, WORK)).toEqual(OK);
    await h.reconcile({ retired: [...h.retired] });
    expect([h.requesters(WORK), h.charged()]).toEqual([[a.peerId], [a.peerId]]);
  });

  it.each(['退役', '治理黑名單'] as const)(
    '以%s期間的狀態開始的 reconcile 進行中，作品離開%s並重新保存：/pin 回 200 之後維持保存',
    async (reason) => {
      const h = await harness();
      const [a, b, c] = h.signers;
      const [, , other] = WORKS;
      await h.pin(b, WORK);
      await h.pin(c, other);
      const refused = reason === '退役' ? h.retired : h.blacklist;
      const cids = [other.root, WORK.root];
      for (const cid of cids) refused.add(cid);
      // 前一件的取消停住，這一輪在它之後處理 WORK。
      const held = h.cluster.holdUnpin(other.root);
      const running = h.reconcile(reason === '退役' ? { retired: cids } : { blacklist: cids });
      await held.sent;
      refused.clear();
      expect(await h.pin(a, WORK)).toEqual(OK);
      held.release();
      expect((await running).unpinned).toEqual([other.root]);
      expect(h.requesters(WORK)).toEqual([b.peerId, a.peerId]);
      expect(h.charged()).toEqual([a.peerId, b.peerId]);
    },
  );

  it('以退役期間的狀態開始的 reconcile 進行中，取消退役之後的恢復放回作品：維持保存', async () => {
    const { h, a, b, c } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(c, UNRELATED)).status).toBe(200);
    const cids = [UNRELATED.root, WORK.root];
    for (const cid of cids) h.retired.add(cid);
    await h.restore(id);
    // 列表含 WORK：本次 reconcile 開始時 Cluster 有它的記錄。
    const list = h.cluster.list.bind(h.cluster);
    vi.spyOn(h.cluster, 'list').mockImplementationOnce(async function* () {
      yield* list();
      yield { cid: WORK.root, meta: { category: 'part', source: 'api', content: CONTENT.root } };
    });
    const held = h.cluster.holdUnpin(UNRELATED.root);
    const running = h.reconcile({ retired: cids });
    await held.sent;
    h.retired.clear();
    await retryLater(h);
    held.release();
    await running;
    expect(h.requesters(WORK)).toEqual([a.peerId, b.peerId]);
    expect((await pinIn(h, id)).resource.status).toBe('restored');
  });

  it('恢復嘗試的 Cluster pin 進行中作品轉為退役：取消這次的 pin、不入帳，維持恢復中', async () => {
    const { h } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    await h.svc.adminDecide(id, 'restore', 'restore');
    const held = h.cluster.holdPin(WORK.root, 'on-resolve');
    const restoring = h.retry();
    await held.sent;
    h.retired.add(WORK.root);
    held.release();
    await restoring;
    expect([h.requesters(WORK), h.charged()]).toEqual([undefined, []]);
    expect((await pinIn(h, id)).resource).toMatchObject({
      status: 'restoring',
      retryReason: 'work-retired',
    });
  });

  it('恢復時作品退役：不放回、不計費，維持恢復中並重試；取消退役之後放回全部請求者', async () => {
    const { h, a, b } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    h.retired.add(WORK.root);
    await h.restore(id);
    expect([h.requesters(WORK), h.charged()]).toEqual([undefined, []]);
    expect((await pinIn(h, id)).resource).toMatchObject({
      status: 'restoring',
      retryReason: 'work-retired',
      restoreAttempts: 1,
    });
    h.retired.clear();
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([a.peerId, b.peerId]);
    expect((await pinIn(h, id)).resource).toMatchObject({ status: 'restored' });
  });

  it('請求者等待配額期間作品退役：保留在 waiting、不放回；取消退役之後放回', async () => {
    const { h, a } = await twoRequesters({ quota: onePinEach() });
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(a, UNRELATED)).status).toBe(200);
    await h.restore(id);
    h.retired.add(WORK.root);
    await h.reconcile({ retired: [WORK.root] });
    expect((await h.unpin(a, UNRELATED)).status).toBe(200);
    await retryLater(h);
    expect(h.requesters(WORK)).toBeUndefined();
    expect(await pinIn(h, id)).toMatchObject({
      waiting: [a.peerId],
      resource: { retryReason: 'work-retired' },
    });
    h.retired.clear();
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([a.peerId]);
  });

  it('兩張案件先後解除，後案已放回之後一位請求者取消：前案重試不放回他', async () => {
    const { h, a, b } = await twoRequesters();
    const older = await h.takedown([CONTENT.root]);
    h.advance(1_000);
    const newer = await h.takedown([CONTENT.root]);
    await h.restore(older);
    expect(h.requesters(WORK)).toBeUndefined();
    await h.restore(newer);
    expect(h.requesters(WORK)).toEqual([a.peerId, b.peerId]);

    expect(await h.unpin(a, WORK)).toEqual(OK);
    expect(h.requesters(WORK)).toEqual([b.peerId]);
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([b.peerId]);
    expect(h.charged()).toEqual([b.peerId]);
    expect((await pinIn(h, older)).resource.status).toBe('restored');
  });

  it('兩張案件先後解除，後案已放回之後全部請求者或白名單成員取消：前案重試不放回作品', async () => {
    for (const cancel of ['each', 'whole'] as const) {
      const { h, a, b } = await twoRequesters();
      const older = await h.takedown([CONTENT.root]);
      h.advance(1_000);
      const newer = await h.takedown([CONTENT.root]);
      await h.restore(older);
      await h.restore(newer);
      for (const signer of cancel === 'each' ? [a, b] : [h.operator]) {
        expect(await h.unpin(signer, WORK)).toEqual(OK);
      }
      expect(h.requesters(WORK)).toBeUndefined();
      await retryLater(h);
      expect(h.requesters(WORK)).toBeUndefined();
      expect(h.charged()).toEqual([]);
      expect((await pinIn(h, older)).resource).toMatchObject({
        status: 'unrestorable',
        outcome: 'requests-cancelled',
      });
    }
  });

  it('配額放不下的請求者留在案卷等待，其他請求者先放回；有額度之後只加入他', async () => {
    const { h, a, b } = await twoRequesters({ quota: onePinEach() });
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(a, UNRELATED)).status).toBe(200);
    await h.restore(id);
    expect(h.requesters(WORK)).toEqual([b.peerId]);
    expect(await pinIn(h, id)).toMatchObject({
      waiting: [a.peerId],
      resource: { status: 'restored', outcome: 'repinned', retryReason: 'quota-rejected' },
    });

    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([b.peerId]);
    expect((await pinIn(h, id)).waiting).toEqual([a.peerId]);

    expect((await h.unpin(a, UNRELATED)).status).toBe(200);
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([a.peerId, b.peerId]);
    expect(h.charged()).toEqual([a.peerId, b.peerId]);
    const done = await pinIn(h, id);
    expect(done.waiting).toBeUndefined();
    expect(done.resource.nextAttemptAt).toBeUndefined();
  });

  it('另一位請求者等待配額期間，已放回的請求者取消：之後只放回等待的那一位', async () => {
    const { h, a, b } = await twoRequesters({ quota: onePinEach() });
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(b, UNRELATED)).status).toBe(200);
    await h.restore(id);
    expect(h.requesters(WORK)).toEqual([a.peerId]);
    expect(await h.pin(a, WORK)).toEqual(OK);
    expect(await h.unpin(a, WORK)).toEqual(OK);
    expect(h.requesters(WORK)).toBeUndefined();

    expect((await h.unpin(b, UNRELATED)).status).toBe(200);
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([b.peerId]);
    expect(h.charged()).toEqual([b.peerId]);
  });

  it('等待配額的請求者取消：有額度之後也不放回，案卷沒有下一次嘗試', async () => {
    const { h, a, b } = await twoRequesters({ quota: onePinEach() });
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(b, UNRELATED)).status).toBe(200);
    await h.restore(id);
    expect(await h.unpin(b, WORK)).toEqual(OK);
    expect(h.requesters(WORK)).toEqual([a.peerId]);
    await expect(h.svc.nextRestoreRetryAt()).resolves.toBeUndefined();
    expect((await h.unpin(b, UNRELATED)).status).toBe(200);
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([a.peerId]);
  });

  it('下架時 Cluster 取消 pin 失敗，巡檢之前一位請求者取消：巡檢完成下架，恢復時不放回他', async () => {
    const { h, a, b } = await twoRequesters();
    h.cluster.failUnpin(WORK.root, 500);
    const id = await h.notify([CONTENT.root]);
    await expect(h.confirm()).rejects.toThrow();
    expect(await h.unpin(a, WORK)).toEqual(OK);
    expect(h.requesters(WORK)).toEqual([b.peerId]);
    h.advance(DAY);
    await h.sweep();
    expect((await h.record(id)).status).toBe('taken_down');
    await h.restore(id);
    expect(h.requesters(WORK)).toEqual([b.peerId]);
  });

  it.each(['存檔之前', '存檔之後'])(
    '下架讀出 pin、案卷%s請求者開始取消：回 200，恢復時不放回他',
    async (moment) => {
      const { h, a, b } = await twoRequesters();
      const begun = vi.spyOn(h.svc, 'beginCancellation');
      const listed = vi.spyOn(h.store, 'noticesWithPin');
      const put = h.store.put.bind(h.store);
      let leaving: ReturnType<typeof h.unpin> | undefined;
      vi.spyOn(h.store, 'put').mockImplementation(async (record) => {
        const first = leaving === undefined && record.pinsByContent !== undefined;
        if (!first || moment === '存檔之後') await put(record);
        if (!first) return;
        const reads = listed.mock.calls.length;
        leaving = h.unpin(a, WORK);
        await vi.waitFor(() => expect(begun).toHaveBeenCalledOnce());
        if (moment === '存檔之後') return;
        // 取消查完記有這個 CID 的案卷、還看不到這張案件的 pin 之後才存檔。
        await vi.waitFor(() => expect(listed.mock.calls.length).toBeGreaterThan(reads));
        await listed.mock.results.at(-1)!.value;
        await put(record);
      });
      const id = await h.takedown([CONTENT.root]);
      expect(await leaving).toEqual(OK);
      expect((await pinIn(h, id)).metadata?.signers).toEqual([b.peerId]);
      await h.restore(id);
      expect(h.requesters(WORK)).toEqual([b.peerId]);
      expect(h.charged()).toEqual([b.peerId]);
    },
  );

  it('下架讀記錄時有人的加入已寫入 Cluster、還沒回應：他收到 DMCA_TAKEN_DOWN，恢復時不放回他', async () => {
    const h = await harness();
    const [a, b] = h.signers;
    await h.pin(a, WORK);
    const held = h.cluster.holdPin(WORK.root, 'on-send');
    const joining = h.pin(b, WORK);
    await held.sent;
    const takingDown = h.takedown([CONTENT.root]);
    await vi.waitFor(() => expect(h.takedowns.isTakenDown(CONTENT.root)).toBe(true));
    held.release();
    expect(await joining).toEqual({ status: 403, body: { error: DMCA_TAKEN_DOWN } });
    const id = await takingDown;
    expect((await pinIn(h, id)).metadata?.signers).toEqual([a.peerId]);
    await h.restore(id);
    expect(h.requesters(WORK)).toEqual([a.peerId]);
    expect(h.charged()).toEqual([a.peerId]);
  });

  it('下架期間補進案卷的是 Cluster 當下的記錄；已沒有記錄的 CID 不補', async () => {
    const { h, a } = await twoRequesters();
    const listed = h.cluster.pins.get(WORK.root)!;
    h.cluster.pins.delete(WORK.root);
    h.quota.recordUnpin(WORK.root);
    const id = await h.takedown([CONTENT.root]);
    await h.svc.recordWithdrawnPin(listed);
    expect((await h.record(id)).pinsByContent![CONTENT.root]).toEqual([]);
    h.cluster.pins.set(WORK.root, {
      cid: WORK.root,
      meta: { ...listed.meta, signers: [a.peerId] },
    });
    await h.svc.recordWithdrawnPin(listed);
    expect((await pinIn(h, id)).metadata?.signers).toEqual([a.peerId]);
  });

  it('取消登記之後、案卷更新之前進行恢復：不放回取消的請求者；整件取消時不恢復', async () => {
    for (const whole of [false, true]) {
      const { h, a, b } = await twoRequesters();
      const id = await h.takedown([CONTENT.root]);
      const cancellation = h.svc.beginCancellation(WORK.root, whole ? undefined : a.peerId);
      await h.restore(id);
      const expected = whole ? undefined : [b.peerId];
      expect(h.requesters(WORK)).toEqual(expected);
      await cancellation.complete();
      expect(h.svc.isCancelling(WORK.root, a.peerId)).toBe(false);
      expect((await pinIn(h, id)).resource).toMatchObject(
        whole
          ? { status: 'unrestorable', outcome: 'requests-cancelled' }
          : { status: 'restored', outcome: 'repinned' },
      );
      await retryLater(h);
      expect(h.requesters(WORK)).toEqual(expected);
    }
  });

  it('請求全部取消的 pin 不由新案件承接', async () => {
    const { h, a, b } = await twoRequesters();
    await h.takedown([CONTENT.root]);
    expect(await h.unpin(a, WORK)).toEqual(OK);
    expect(await h.unpin(b, WORK)).toEqual(OK);
    h.advance(1_000);
    const newer = await h.takedown([CONTENT.root]);
    expect((await h.record(newer)).pinsByContent).toEqual({ [CONTENT.root]: [] });
  });

  it('承接作品已恢復、有請求者在等待配額的 pin：Cluster 沒有記錄時只承接等待的請求者', async () => {
    const { h, b } = await twoRequesters({ quota: onePinEach() });
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(b, UNRELATED)).status).toBe(200);
    await h.restore(id);
    expect((await pinIn(h, id)).waiting).toEqual([b.peerId]);
    h.cluster.pins.delete(WORK.root);
    h.quota.recordUnpin(WORK.root);
    h.advance(1_000);
    const newer = await h.takedown([CONTENT.root]);
    expect(await pinIn(h, newer)).toMatchObject({
      uploader: b.peerId,
      metadata: { signers: [b.peerId] },
    });
  });

  it('案卷沒有完整 metadata 的 pin 整件取消後，補進完整的記錄也不恢復', async () => {
    const { h } = await twoRequesters();
    const complete = h.cluster.pins.get(WORK.root)!;
    h.cluster.pins.set(WORK.root, { cid: WORK.root, meta: { content: CONTENT.root } });
    const id = await h.takedown([CONTENT.root]);
    expect(await h.unpin(h.operator, WORK)).toEqual(OK);
    h.cluster.pins.set(WORK.root, complete);
    await h.sweep();
    expect(h.requesters(WORK)).toBeUndefined();
    await h.restore(id);
    expect(h.requesters(WORK)).toBeUndefined();
    expect((await pinIn(h, id)).resource.outcome).toBe('requests-cancelled');
  });

  it('別人等待配額期間，已放回的請求者在 Cluster 沒有記錄時取消：回 NOT_AUTHORIZED', async () => {
    const { h, a, b } = await twoRequesters({ quota: onePinEach() });
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(b, UNRELATED)).status).toBe(200);
    await h.restore(id);
    h.cluster.pins.delete(WORK.root);
    h.quota.recordUnpin(WORK.root);
    expect(await h.unpin(a, WORK)).toEqual(NOT_AUTHORIZED);
    expect(await h.unpin(b, WORK)).toEqual(OK);
  });

  it('整件取消進行中：其他 signer 的 /pin 也回 in-flight', async () => {
    const { h, a, c } = await twoRequesters();
    const cancellation = h.svc.beginCancellation(WORK.root);
    for (const signer of [a, c]) {
      expect(await h.pin(signer, WORK)).toEqual({
        status: 507,
        body: { error: 'QUOTA_EXCEEDED', reason: 'in-flight' },
      });
    }
    await cancellation.complete();
    expect(await h.pin(c, WORK)).toEqual(OK);
  });

  it('新案件承接其他案件的 pin 時，進行中的取消要移除的請求者不記入', async () => {
    const { h, a, b } = await twoRequesters();
    await h.takedown([CONTENT.root]);
    const cancellation = h.svc.beginCancellation(WORK.root, a.peerId);
    h.advance(1_000);
    const newer = await h.takedown([CONTENT.root]);
    expect(await pinIn(h, newer)).toMatchObject({
      uploader: b.peerId,
      metadata: { signers: [b.peerId] },
    });
    await cancellation.complete();
  });

  it('同一位請求者的取消進行中：他的 /pin 回 in-flight，別人照常加入；取消完成後可以再加入', async () => {
    const { h, a, c } = await twoRequesters();
    const noticesWithPin = h.store.noticesWithPin.bind(h.store);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    vi.spyOn(h.store, 'noticesWithPin').mockImplementationOnce(async (cid) => {
      await gate;
      return noticesWithPin(cid);
    });
    const begun = vi.spyOn(h.svc, 'beginCancellation');
    const leaving = h.unpin(a, WORK);
    await vi.waitFor(() => expect(begun).toHaveBeenCalledOnce());
    expect(await h.pin(a, WORK)).toEqual({
      status: 507,
      body: { error: 'QUOTA_EXCEEDED', reason: 'in-flight' },
    });
    expect(await h.pin(c, WORK)).toEqual(OK);
    open();
    expect(await leaving).toEqual(OK);
    expect(await h.pin(a, WORK)).toEqual(OK);
    expect(h.requesters(WORK)).toEqual([h.signers[1].peerId, c.peerId, a.peerId]);
  });

  it('全部請求者都已取消、取消還沒完成時同一位請求者重新保存：回 in-flight，不搬運後送 pin', async () => {
    const h = await harness();
    const [a] = h.signers;
    await h.pin(a, WORK);
    h.cluster.pins.delete(WORK.root);
    h.quota.recordUnpin(WORK.root);
    const cancellation = h.svc.beginCancellation(WORK.root, a.peerId);
    const sent = h.cluster.pinCalls.length;
    expect(await h.pin(a, WORK)).toEqual({
      status: 507,
      body: { error: 'QUOTA_EXCEEDED', reason: 'in-flight' },
    });
    expect(h.cluster.pinCalls).toHaveLength(sent);
    expect(h.quota.hasReservation(WORK.root)).toBe(false);
    await cancellation.complete();
    expect(await h.pin(a, WORK)).toEqual(OK);
  });

  it('案卷存檔失敗，或沒有在時限內更新完：取消回 504；重送回 200，恢復時不放回', async () => {
    for (const failure of ['reject', 'timeout'] as const) {
      const { h, a, b } = await twoRequesters(
        failure === 'timeout' ? { pinTimeoutMs: 100 } : undefined,
      );
      const id = await h.takedown([CONTENT.root]);
      const put = h.store.put.bind(h.store);
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      vi.spyOn(h.store, 'put').mockImplementationOnce(async (record) => {
        if (failure === 'reject') throw new Error('store unavailable');
        await gate;
        await put(record);
      });
      expect(await h.unpin(a, WORK)).toEqual(PIN_TIMEOUT);
      open();
      await vi.waitFor(() => expect(h.svc.isCancelling(WORK.root, a.peerId)).toBe(false));
      // 存檔失敗時請求還在案卷裡，重送完成取消；逾時的那次已在背景完成。
      expect(await h.unpin(a, WORK)).toEqual(failure === 'reject' ? OK : NOT_AUTHORIZED);
      await h.restore(id);
      expect(h.requesters(WORK)).toEqual([b.peerId]);
    }
  });

  it('Cluster 寫入逾時：取消回 504，寫入結束後案卷也移除他', async () => {
    const { h, a, b } = await twoRequesters({ pinTimeoutMs: 100 });
    const older = await h.takedown([CONTENT.root]);
    h.advance(1_000);
    const newer = await h.takedown([CONTENT.root]);
    await h.restore(older);
    await h.restore(newer);
    const held = h.cluster.holdPin(WORK.root, 'on-resolve');
    expect(await h.unpin(a, WORK)).toEqual(PIN_TIMEOUT);
    held.release();
    await vi.waitFor(() => expect(h.svc.isCancelling(WORK.root, a.peerId)).toBe(false));
    expect(h.requesters(WORK)).toEqual([b.peerId]);
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([b.peerId]);
  });

  it('恢復結果還沒存檔時取消：以還沒存檔的結果移除請求者並一併存檔', async () => {
    for (const leaver of [0, 1] as const) {
      const { h, a, b } = await twoRequesters({ quota: onePinEach() });
      const id = await h.takedown([CONTENT.root]);
      expect((await h.pin(b, UNRELATED)).status).toBe(200);
      await h.svc.adminDecide(id, 'restore', 'restore');
      vi.spyOn(h.store, 'put').mockRejectedValueOnce(new Error('store unavailable'));
      await h.retry();
      expect(h.requesters(WORK)).toEqual([a.peerId]);
      expect((await pinIn(h, id)).resource.status).toBe('restoring');

      expect(await h.unpin(h.signers[leaver], WORK)).toEqual(OK);
      expect((await pinIn(h, id)).resource.status).toBe('restored');
      expect((await h.unpin(b, UNRELATED)).status).toBe(200);
      await retryLater(h);
      expect(h.requesters(WORK)).toEqual([h.signers[1 - leaver]!.peerId]);
    }
  });

  it('歸檔抹除與取消同時進行：案卷保留取消的結果', async () => {
    const { h, a, b } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    h.advance(400 * DAY);
    const list = h.store.list.bind(h.store);
    vi.spyOn(h.store, 'list').mockImplementationOnce(async (filter) => {
      const records = await list(filter);
      expect(await h.unpin(a, WORK)).toEqual(OK);
      return records;
    });
    await h.svc.redactClosed(NOW + 400 * DAY);
    expect((await h.record(id)).payload).toMatchObject({ claimantName: '[已抹除]' });
    await h.restore(id);
    expect(h.requesters(WORK)).toEqual([b.peerId]);
  });

  it('歸檔抹除讀出案卷、寫回之前請求者開始取消：取消排在寫回之後，案卷保留取消的結果', async () => {
    const { h, a, b } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    h.advance(400 * DAY);
    const put = h.store.put.bind(h.store);
    let leaving: ReturnType<typeof h.unpin> | undefined;
    vi.spyOn(h.store, 'put').mockImplementationOnce(async (record) => {
      leaving = h.unpin(a, WORK);
      // 取消不等寫回時，在這段時間內就會完成。
      await Promise.race([leaving, new Promise((resolve) => setTimeout(resolve, 200))]);
      await put(record);
    });
    await h.svc.redactClosed(NOW + 400 * DAY);
    expect(await leaving).toEqual(OK);
    const record = await h.record(id);
    expect(record.payload).toMatchObject({ claimantName: '[已抹除]' });
    expect((await pinIn(h, id)).metadata?.signers).toEqual([b.peerId]);
  });

  it('解除之後、恢復之前另一位 signer 保存同一作品，本機沒有完整內容：案卷的請求者全部加入他的記錄', async () => {
    const { h, a, b, c } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    await h.svc.adminDecide(id, 'restore', 'restore');
    expect(await h.pin(c, WORK)).toEqual(OK);
    h.kubo.stored.clear();
    await h.retry();
    expect(h.requesters(WORK)).toEqual([a.peerId, b.peerId, c.peerId]);
    expect(h.charged()).toEqual([a.peerId, b.peerId, c.peerId]);
    const { resource, waiting } = await pinIn(h, id);
    expect(resource).toMatchObject({ status: 'restored', outcome: 'repinned' });
    expect(waiting).toBeUndefined();
  });

  it('本機沒有內容而另一位 signer 的 /pin 進行中：排重試，/pin 完成後案卷的請求者加入他的記錄', async () => {
    const { h, a, b, c } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    await h.svc.adminDecide(id, 'restore', 'restore');
    const held = h.cluster.holdPin(WORK.root, 'on-resolve');
    const pinning = h.pin(c, WORK);
    await held.sent;
    h.kubo.stored.clear();
    await h.retry();
    expect((await pinIn(h, id)).resource).toMatchObject({
      status: 'restoring',
      retryReason: 'quota-rejected',
    });
    for (const [cid, bytes] of WORK.blocks) h.kubo.stored.set(cid, bytes);
    held.release();
    expect(await pinning).toEqual(OK);
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([a.peerId, b.peerId, c.peerId]);
  });

  it('等待配額期間本機失去內容：請求者留在 waiting，有額度之後加入既有的記錄', async () => {
    const { h, a, b } = await twoRequesters({ quota: onePinEach() });
    const id = await h.takedown([CONTENT.root]);
    expect((await h.pin(b, UNRELATED)).status).toBe(200);
    await h.restore(id);
    h.kubo.stored.clear();
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([a.peerId]);
    expect(await pinIn(h, id)).toMatchObject({
      waiting: [b.peerId],
      resource: { status: 'restored', retryReason: 'quota-rejected' },
    });
    expect((await h.unpin(b, UNRELATED)).status).toBe(200);
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([a.peerId, b.peerId]);
    expect(h.charged()).toEqual([a.peerId, b.peerId]);
  });

  it('Cluster 的記錄沒有大小、本機沒有內容：請求者留在 waiting 重試，記錄補齊之後加入', async () => {
    const { h, a, b, c } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    await h.svc.adminDecide(id, 'restore', 'restore');
    const incomplete = {
      cid: WORK.root,
      meta: {
        category: 'part',
        source: 'api' as const,
        signers: [c.peerId],
        content: CONTENT.root,
      },
    };
    h.cluster.pins.set(WORK.root, incomplete);
    h.kubo.stored.clear();
    await h.retry();
    expect(h.cluster.pins.get(WORK.root)).toEqual(incomplete);
    expect(await pinIn(h, id)).toMatchObject({
      waiting: [a.peerId, b.peerId],
      resource: {
        status: 'restored',
        outcome: 'already-pinned',
        retryReason: 'pin-record-incomplete',
      },
    });
    expect(await h.pin(c, WORK)).toEqual(OK);
    await retryLater(h);
    expect(h.requesters(WORK)).toEqual([a.peerId, b.peerId, c.peerId]);
  });

  it('登記取消之後配額帳拋出錯誤：回 500，登記結束，請求者可以再保存', async () => {
    const { h, a } = await twoRequesters();
    vi.spyOn(h.quota, 'updateRecord').mockImplementationOnce(() => {
      throw new Error('ledger failure');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await h.unpin(a, WORK)).status).toBe(500);
    await vi.waitFor(() => expect(h.svc.isCancelling(WORK.root, a.peerId)).toBe(false));
    expect(await h.pin(a, WORK)).toEqual(OK);
  });

  it('非請求者的 /unpin 只查記有這個 CID 的案卷，不走訪全部案卷', async () => {
    const { h, c } = await twoRequesters();
    await h.takedown([CONTENT.root]);
    const list = vi.spyOn(h.store, 'list');
    expect(await h.unpin(c, WORK)).toEqual(NOT_AUTHORIZED);
    expect(list).not.toHaveBeenCalled();
  });

  it('重複侵權計數與收件匣的上傳者在取消之後不變', async () => {
    const { h, a, b } = await twoRequesters();
    const id = await h.takedown([CONTENT.root]);
    expect(await h.unpin(a, WORK)).toEqual(OK);
    expect(recordedPins(await h.record(id))).toEqual({ [WORK.root]: a.peerId });
    expect(await h.svc.countNotRestoredTakedowns(a.peerId)).toBe(1);
    expect(await h.svc.countNotRestoredTakedowns(b.peerId)).toBe(0);
  });
});

describe('反通知', () => {
  it.each([0, 1])(
    '任一位上傳者（第 %i 位）簽署即受理，期滿後同內容的作品全部恢復',
    async (index) => {
      const h = await harness();
      await pinWorks(h, [WORKS[0], WORKS[1]]);
      const id = await h.takedown([CONTENT.root]);
      await expect(h.counter(id, h.signers[index]!.peerId)).resolves.toMatchObject({
        identityStatus: 'verified-uploader-signature',
      });
      h.advance(40 * DAY);
      await h.svc.sweepCounterRestores(NOW + 40 * DAY);
      await h.retry();
      expect([...h.cluster.pins.keys()].sort()).toEqual([WORKS[0].root, WORKS[1].root].sort());
    },
  );

  it('不是上傳者的簽署者：轉人工審查', async () => {
    const h = await harness();
    await pinWorks(h, [WORKS[0]]);
    const id = await h.takedown([CONTENT.root]);
    await expect(h.counter(id, h.signers[2].peerId)).resolves.toMatchObject({
      identityStatus: 'pending-identity-review',
    });
  });

  it('通知列出兩份內容而簽署者只上傳其中一份：轉人工審查', async () => {
    const h = await harness();
    await pinWorks(h, [WORKS[0], WORKS[1]]);
    expect((await h.pin(h.signers[0], UNRELATED)).status).toBe(200);
    const id = await h.takedown([CONTENT.root, UNRELATED.content]);
    await expect(h.counter(id, h.signers[1].peerId)).resolves.toMatchObject({
      identityStatus: 'pending-identity-review',
    });
    await expect(h.counter(id, h.signers[0].peerId)).resolves.toMatchObject({
      identityStatus: 'verified-uploader-signature',
    });
  });
});

describe('收件時的 CID 換算', () => {
  it('Cluster 的 pin 記錄帶有內容 CID：作品 CID 換成內容 CID', async () => {
    const h = await harness();
    await pinWorks(h, [WORKS[0]]);
    h.kubo.stored.clear();
    const record = await h.record(await h.notify([WORKS[0].root]));
    expect(record.affectedCIDs).toEqual([CONTENT.root]);
    expect(record.publicView.cidsAffected).toEqual([CONTENT.root]);
    expect(record.payload).toMatchObject({ infringingContent: [{ cid: CONTENT.root }] });
  });

  it('只有帳本紀錄：以紀錄的內容 CID 換算', async () => {
    const h = await harness();
    h.records.set(WORKS[0].root, { author: WORKS[0].author, content: WORKS[0].content });
    expect((await h.record(await h.notify([WORKS[0].root]))).affectedCIDs).toEqual([CONTENT.root]);
  });

  it('只有本機 Kubo 的作品根區塊：由區塊解出內容 CID', async () => {
    const h = await harness();
    h.kubo.stored.set(WORKS[0].root, WORKS[0].blocks.get(WORKS[0].root)!);
    expect((await h.record(await h.notify([WORKS[0].root]))).affectedCIDs).toEqual([CONTENT.root]);
  });

  it('同內容的兩件作品，或作品 CID 與它的內容 CID：合併成一個內容 CID', async () => {
    const h = await harness();
    await pinWorks(h, [WORKS[0], WORKS[1]]);
    const record = await h.record(
      await h.notify([WORKS[0].root, UNRELATED.content, WORKS[1].root, CONTENT.root]),
    );
    expect(record.affectedCIDs).toEqual([CONTENT.root, UNRELATED.content]);
  });

  it('沒有任何來源換得出內容 CID：DmcaContentUnresolvedError，不入庫', async () => {
    const h = await harness();
    // 作品 CID、與 CID 不符的本機區塊，以及不是作品根的 dag-cbor 區塊。
    await expect(h.notify([WORKS[0].root])).rejects.toBeInstanceOf(DmcaContentUnresolvedError);
    h.kubo.stored.set(WORKS[0].root, WORKS[1].blocks.get(WORKS[1].root)!);
    await expect(h.notify([WORKS[0].root])).rejects.toBeInstanceOf(DmcaContentUnresolvedError);
    const other = new Uint8Array([0xa0]);
    h.kubo.stored.set(cidOf(other, 0x71), other);
    await expect(h.notify([cidOf(other, 0x71)])).rejects.toBeInstanceOf(DmcaContentUnresolvedError);
    expect(await h.store.list()).toEqual([]);
  });

  it('沒有見過的內容 CID 直接受理', async () => {
    const h = await harness();
    expect((await h.record(await h.notify([CONTENT.root]))).affectedCIDs).toEqual([CONTENT.root]);
  });

  it('服務自動 pin 的內容拒收；查不到 pin 記錄或讀不到本機區塊時請申訴人稍後重送', async () => {
    const h = await harness();
    const auto = cidOf(new Uint8Array([0xa0]), 0x71);
    h.cluster.pins.set(auto, { cid: auto, meta: { category: 'checkpoint', source: 'auto' } });
    await expect(h.notify([auto])).rejects.toBeInstanceOf(DmcaServiceManagedContentError);
    h.cluster.failGet(WORKS[0].root);
    await expect(h.notify([WORKS[0].root])).rejects.toBeInstanceOf(
      DmcaContentCheckUnavailableError,
    );
    vi.spyOn(h.kubo, 'blockGet').mockRejectedValueOnce(new Error('kubo unavailable'));
    await expect(h.notify([WORKS[0].root])).rejects.toBeInstanceOf(
      DmcaContentCheckUnavailableError,
    );
    expect(await h.store.list()).toEqual([]);
  });
});

describe('上傳者與營運者看到的案件', () => {
  it('收件匣只算該上傳者自己的 pin；營運者明細列出每件作品的 pin', async () => {
    const h = await harness();
    await pinWorks(h, [WORKS[0], WORKS[1]]);
    const id = await h.takedown([CONTENT.root]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const cid of WORKS[1].blocks.keys()) {
      if (cid === WORKS[1].root) h.kubo.stored.delete(cid);
    }
    await h.restore(id);

    const entryOf = (index: number) => h.svc.uploaderInboxNotice(h.signers[index]!.peerId, id);
    await expect(entryOf(0)).resolves.toMatchObject({
      affectedCIDs: [CONTENT.root],
      resourceAvailability: 'available',
      resourceByCid: { [CONTENT.root]: 'restored' },
    });
    await expect(entryOf(1)).resolves.toMatchObject({
      affectedCIDs: [CONTENT.root],
      resourceAvailability: 'missing',
      resourceByCid: { [CONTENT.root]: 'absent' },
    });
    await expect(entryOf(2)).resolves.toBeUndefined();
    const detail = (await h.svc.adminGet(id))!;
    expect(detail.resourceByCid[CONTENT.root]?.status).toBe('restored');
    expect(
      detail.pinsByContent[CONTENT.root]!.map(({ cid, uploader, resource }) => [
        cid,
        uploader,
        resource.status,
      ]),
    ).toEqual([
      [WORKS[0].root, h.signers[0].peerId, 'restored'],
      [WORKS[1].root, h.signers[1].peerId, 'absent'],
    ]);
  });

  it('重複侵權計數：一份通知下架的每位上傳者各計一次', async () => {
    const h = await harness();
    await pinWorks(h, [WORKS[0], WORKS[1]]);
    await h.takedown([CONTENT.root]);
    expect(await h.svc.countNotRestoredTakedowns(h.signers[0].peerId)).toBe(1);
    expect(await h.svc.countNotRestoredTakedowns(h.signers[1].peerId)).toBe(1);
    expect(await h.svc.countNotRestoredTakedowns(h.signers[2].peerId)).toBe(0);
  });
});

describe('重複侵權者的 /pin', () => {
  it('第三次下架完成後立即拒絕新的 pin，其他人與 unpin 照常；恢復其中一件後立即受理', async () => {
    const works = [21, 22, 23].map((seed) => workOf(1, contentDagOf(contentBytes(512, seed))));
    const extra = workOf(1, contentDagOf(contentBytes(512, 24)));
    const kept = UNRELATED;
    const h = await harness({ works: [...works, extra, kept] });
    const [author, other] = h.signers;
    for (const work of [...works, kept]) expect((await h.pin(author, work)).status).toBe(200);

    const ids: string[] = [];
    for (const work of works.slice(0, 2)) ids.push(await h.takedown([work.content]));
    expect((await h.pin(author, kept)).status).toBe(200);

    ids.push(await h.takedown([works[2]!.content]));
    expect(await h.pin(author, extra)).toEqual({
      status: 403,
      body: { error: 'REPEAT_INFRINGER' },
    });
    expect((await h.pin(other, extra)).status).toBe(200);
    expect((await h.unpin(author, kept)).status).toBe(200);

    await h.restore(ids[0]!);
    expect((await h.pin(author, extra)).status).toBe(200);
  });
});
