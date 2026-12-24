/**
 * DMCA 以內容 CID 下架與恢復：真的 DMCA 服務（level 案卷 store）與執行器、管理 API、PinExecutor、
 * reconcile 與配額帳，加上 Cluster pinset 與 Kubo repo 的記憶體模型。作品是真的作品根區塊與內容 DAG。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiServer, DMCA_TAKEN_DOWN } from '../api';
import { makeSigner, signedPin, stubDeps, type TestSigner } from '../api/api.test-support';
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
import type { QuotaLedger } from '../pinning';
import { createClusterModel } from '../pinning/cluster-model.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import { reconcileCheckpoint } from '../subscriber';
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
  options: { readonly works?: readonly WorkFixture[]; readonly quota?: QuotaLedger } = {},
) {
  const works = options.works ?? [...WORKS, UNRELATED];
  const dir = await mkdtemp(join(tmpdir(), 'dmca-content-'));
  const store: NoticeStore = createNoticeStore(join(dir, 'dmca-notices'));
  cleanups.push(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const stubs = stubDeps();
  const signers = [stubs.whitelisted, stubs.stranger, makeSigner(3)] as const;
  const cluster = createClusterModel();
  const kubo = createKuboRepoModel();
  const quota = options.quota ?? availableQuotaLedger(LIMITS);
  const takedowns = new DmcaTakedownSet();
  const records = new Map<string, { readonly author: string; readonly content: string }>();
  const mail = createCapturingMailer();
  let now = NOW;
  const executor = createDmcaLifecycleExecutor({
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
    agentEmail: 'agent@example.org',
  });
  const server = createApiServer({
    ...stubs,
    config: {
      ...stubs.config,
      auth: { authorizedSigners: signers.map((signer) => signer.peerId) },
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
    cluster,
    kubo,
    quota,
    takedowns,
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
  it('一份通知把同內容的作品全部下架；恢復後各自的擁有者、metadata 與配額和下架之前相同', async () => {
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
          signer: h.signers[index]!.peerId,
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
    await h.confirm();
    held.release();
    await restoring;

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

  it('同一筆 pin 在 Cluster 與前案的擁有者不同：新案件採用 Cluster 的記錄', async () => {
    const h = await harness();
    const [first] = WORKS;
    await pinWorks(h, [first]);
    const { meta } = h.cluster.pins.get(first.root)!;
    await h.takedown([CONTENT.root]);
    const current = { ...meta, signer: h.signers[1].peerId, category: 'track' };
    h.cluster.pins.set(first.root, { cid: first.root, meta: current });
    const newer = await h.takedown([CONTENT.root]);
    expect((await h.record(newer)).pinsByContent![CONTENT.root]).toMatchObject([
      {
        cid: first.root,
        uploader: h.signers[1].peerId,
        metadata: { signer: h.signers[1].peerId, category: 'track' },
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
    expect(h.cluster.pins.get(WORKS[0].root)?.meta.signer).toBe(h.signers[0].peerId);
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

  it('下架期間本人或他人重送 Cluster 有 pin 記錄的作品：回 DMCA_TAKEN_DOWN，不走冪等短路', async () => {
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
