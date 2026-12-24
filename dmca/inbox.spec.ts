import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { ulid } from 'ulid';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSignedMessage, publicKeyToPeerId, verifySignedPayload, type PeerId } from '../core';
import {
  cleanupAll,
  confirmedCounter,
  confirmedNotice,
  dmcaTestCid,
  makeService,
  resourcesOf,
  TEST_OBSERVATION,
  validCounter,
  validNotice,
  withdrawnPinOf,
  type MadeService,
} from './dmca.test-support';
import { inboxEntryOf, inboxSummaryOf, INBOX_NOTICE_ID_PATTERN } from './inbox-view';
import {
  CONTENT_ITEMS_MAX,
  INBOX_PAGE_ENTRIES,
  INBOX_REQUEST_MAX_BYTES,
  INBOX_REQUESTS_PER_MIN,
} from './limits';
import { dmcaOpenApiDocument } from './openapi';
import { pinsOf } from './resource-state';
import { mountDmcaRoutes } from './routes';
import { createDmcaInboxCrypto, decodeSignedInboxWire, type DmcaInboxCrypto } from './signed-inbox';
import type {
  DmcaCidResource,
  DmcaCidResourceStatus,
  NoticeRecord,
  ProviderDmcaInboxSummary,
} from './types';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupAll();
});

const UPLOADER = 'inbox-uploader-peer';
const OTHER = 'inbox-other-peer';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 第 `n` 個測試案號：固定長度的 ULID 字串，字串序等於 `n` 的大小順序。 */
function noticeIdAt(n: number): string {
  let suffix = '';
  let rest = n;
  for (let i = 0; i < 10; i += 1) {
    suffix = CROCKFORD[rest % 32]! + suffix;
    rest = Math.floor(rest / 32);
  }
  return `01JF${'0'.repeat(12)}${suffix}`;
}

/** 直接寫入 store 的案卷；`owners` 為 CID 對應的上傳者。 */
function storedRecord(
  id: string,
  owners: Readonly<Record<string, string>>,
  options: { type?: NoticeRecord['type']; at?: number } = {},
): NoticeRecord {
  const at = options.at ?? 1_000;
  const affectedCIDs = Object.keys(owners);
  return {
    _id: id,
    type: options.type ?? 'notice',
    status: 'taken_down',
    payload: validNotice(),
    affectedCIDs,
    createdAt: at,
    legalStateChangedAt: at,
    processedAt: at,
    pinsByContent: Object.fromEntries(
      affectedCIDs.map((cid) => [
        cid,
        [
          {
            cid,
            uploader: owners[cid],
            resource: {
              status: 'withdrawn' as const,
              updatedAt: at,
              statusChangedAt: at,
              restoreAttempts: 0,
            },
          },
        ],
      ]),
    ),
    publicView: {
      noticeIdShort: id.slice(0, 8),
      claimantOrgRedacted: '個人',
      cidsAffected: affectedCIDs,
      status: 'taken_down',
      timestamps: { createdAt: at },
    },
    decisionLog: [],
  };
}

/** 案卷中一筆 pin 的資源狀態（原物件）。 */
function resourceIn(record: NoticeRecord, cid: string): DmcaCidResource {
  return withdrawnPinOf(record, cid)!.resource;
}

/** 寫入 `count` 張屬於 `owner`（預設 {@link UPLOADER}）的案件，回傳案號（由小到大）。 */
async function seedOwnNotices(
  made: MadeService,
  count: number,
  offset = 0,
  owner: string = UPLOADER,
): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < count; n += 1) {
    const id = noticeIdAt(offset + n);
    await made.store.create(storedRecord(id, { [dmcaTestCid(`own ${offset + n}`)]: owner }));
    ids.push(id);
  }
  return ids;
}

/** 依 nextBefore 翻完全部頁。 */
async function walkPages(
  made: MadeService,
  peerId: string,
): Promise<{ readonly entries: ProviderDmcaInboxSummary[]; readonly nextBefore: string | null }[]> {
  const pages = [];
  let before: string | null = null;
  for (;;) {
    const page = await made.svc.uploaderInboxPage(peerId, before);
    pages.push(page);
    if (page.nextBefore === null) return pages;
    before = page.nextBefore;
  }
}

describe('收件匣案卷的鍵', () => {
  it('notice 與反通知共用同一個鍵空間，鍵即案號，倒序走訪等於案號字串倒序', async () => {
    const made = await makeService();
    const ids: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      ids.push(await confirmedNotice(made.svc, [dmcaTestCid(`key order ${n}`)], UPLOADER));
      made.clock.advance(1);
    }
    const counterId = await confirmedCounter(made.svc, ids[0]!);
    const all = [...ids, counterId];
    for (const id of all) {
      expect(id).toMatch(INBOX_NOTICE_ID_PATTERN);
      expect((await made.store.get(id))?._id).toBe(id);
    }
    const listed = await made.store.noticesForUploaderDesc(UPLOADER, null, 10);
    expect(listed.map((record) => record._id)).toEqual([...ids].sort().reverse());
    expect(listed.map((record) => record._id)).not.toContain(counterId);
  });

  it('只取有 CID 屬於該上傳者的 notice，before 不含邊界，取到 limit 為止', async () => {
    const made = await makeService();
    const own = await seedOwnNotices(made, 5);
    await made.store.create(storedRecord(noticeIdAt(100), { [dmcaTestCid('others')]: OTHER }));
    await made.store.create(
      storedRecord(
        noticeIdAt(101),
        { [dmcaTestCid('counter cid')]: UPLOADER },
        {
          type: 'counter-notice',
        },
      ),
    );

    const ids = async (before: string | null, limit: number) =>
      (await made.store.noticesForUploaderDesc(UPLOADER, before, limit)).map((r) => r._id);
    expect(await ids(null, 10)).toEqual([...own].reverse());
    expect(await ids(own[3]!, 10)).toEqual([own[2], own[1], own[0]]);
    expect(await ids(null, 2)).toEqual([own[4], own[3]]);
    expect(await ids(own[0]!, 10)).toEqual([]);
  });
});

describe('收件匣清單的分頁', () => {
  for (const count of [0, 1, 99, 100, 101, 200, 250]) {
    it(`${count} 張案件：嚴格倒序翻完，非最後一頁恰為每頁筆數，nextBefore 接續最後一筆`, async () => {
      const made = await makeService();
      const ids = await seedOwnNotices(made, count);
      const pages = await walkPages(made, UPLOADER);

      expect(pages).toHaveLength(Math.max(1, Math.ceil(count / INBOX_PAGE_ENTRIES)));
      pages.forEach((page, index) => {
        const last = index === pages.length - 1;
        if (last) {
          expect(page.entries).toHaveLength(count - INBOX_PAGE_ENTRIES * index);
          expect(page.nextBefore).toBeNull();
        } else {
          expect(page.entries).toHaveLength(INBOX_PAGE_ENTRIES);
          expect(page.nextBefore).toBe(page.entries.at(-1)!.noticeId);
        }
      });
      const listed = pages.flatMap((page) => page.entries.map((entry) => entry.noticeId));
      expect(listed).toEqual([...ids].reverse());
      for (let i = 1; i < listed.length; i += 1) {
        expect(listed[i]! < listed[i - 1]!).toBe(true);
      }
    });
  }

  it('每頁筆數為 100', () => {
    expect(INBOX_PAGE_ENTRIES).toBe(100);
  });

  it('before 不含邊界：從某一筆的案號開始時，第一筆是它的下一張', async () => {
    const made = await makeService();
    const ids = await seedOwnNotices(made, 3);
    const page = await made.svc.uploaderInboxPage(UPLOADER, ids[2]!);
    expect(page.entries.map((entry) => entry.noticeId)).toEqual([ids[1], ids[0]]);
    expect(page.nextBefore).toBeNull();
  });

  it('反通知、他人的案件與只含他人 CID 的案件不出現；同時含兩人 CID 的案件只計自己的 CID', async () => {
    const made = await makeService();
    const mine = dmcaTestCid('mixed mine');
    const theirs = dmcaTestCid('mixed theirs');
    await made.store.create(storedRecord(noticeIdAt(1), { [mine]: UPLOADER, [theirs]: OTHER }));
    await made.store.create(storedRecord(noticeIdAt(2), { [theirs]: OTHER }));
    await made.store.create(
      storedRecord(noticeIdAt(3), { [mine]: UPLOADER }, { type: 'counter-notice' }),
    );

    expect(await made.svc.uploaderInboxPage(UPLOADER, null)).toEqual({
      entries: [
        expect.objectContaining({
          noticeId: noticeIdAt(1),
          cidCount: 1,
          resourceCounts: { withdrawn: 1, restoring: 0, restored: 0, absent: 0, unrestorable: 0 },
        }),
      ],
      nextBefore: null,
    });
    expect(
      (await made.svc.uploaderInboxPage(OTHER, null)).entries.map((entry) => entry.noticeId),
    ).toEqual([noticeIdAt(2), noticeIdAt(1)]);
  });

  it('翻頁途中新增案件：案號大於游標的不出現在之後的頁，小於游標的出現', async () => {
    const made = await makeService();
    await seedOwnNotices(made, 150, 10);
    const first = await made.svc.uploaderInboxPage(UPLOADER, null);
    expect(first.nextBefore).toBe(noticeIdAt(60));

    await made.store.create(storedRecord(noticeIdAt(500), { [dmcaTestCid('newer')]: UPLOADER }));
    await made.store.create(storedRecord(noticeIdAt(5), { [dmcaTestCid('older')]: UPLOADER }));
    const second = await made.svc.uploaderInboxPage(UPLOADER, first.nextBefore);
    const listed = second.entries.map((entry) => entry.noticeId);
    expect(listed).not.toContain(noticeIdAt(500));
    expect(listed.at(-1)).toBe(noticeIdAt(5));
    expect(listed).toHaveLength(51);
    expect(second.nextBefore).toBeNull();
  });
});

describe('收件匣的摘要與明細', () => {
  it('摘要的 resourceCounts 依各 CID 的資源狀態計數，總和等於 cidCount', () => {
    const statuses: DmcaCidResourceStatus[] = [
      'withdrawn',
      'restoring',
      'restoring',
      'restored',
      'absent',
      'unrestorable',
      'unrestorable',
      'unrestorable',
    ];
    const owners = Object.fromEntries(
      statuses.map((_, index) => [dmcaTestCid(`count ${index}`), UPLOADER]),
    );
    owners[dmcaTestCid('count other')] = OTHER;
    const record = storedRecord(noticeIdAt(1), owners);
    statuses.forEach((status, index) => {
      resourceIn(record, dmcaTestCid(`count ${index}`)).status = status;
    });
    record.waitingPeriodEndDate = 9_000;
    record.litigationNoticedAt = 8_000;

    const summary = inboxSummaryOf(record, UPLOADER);
    expect(summary).toEqual({
      noticeId: noticeIdAt(1),
      legalStatus: 'taken_down',
      resourceAvailability: 'withdrawn',
      cidCount: 8,
      resourceCounts: { withdrawn: 1, restoring: 2, restored: 1, absent: 1, unrestorable: 3 },
      waitingPeriodEndDate: 9_000,
      litigationHold: true,
      updatedAt: 1_000,
    });
    const counts = Object.values(summary!.resourceCounts);
    expect(counts.reduce((sum, value) => sum + value, 0)).toBe(summary!.cidCount);
    expect(inboxEntryOf(record, UPLOADER)?.affectedCIDs).toEqual(
      statuses.map((_, index) => dmcaTestCid(`count ${index}`)),
    );
  });

  it('沒有等待期時摘要與明細都省略 waitingPeriodEndDate', () => {
    const record = storedRecord(noticeIdAt(1), { [dmcaTestCid('no wait')]: UPLOADER });
    expect(inboxSummaryOf(record, UPLOADER)).not.toHaveProperty('waitingPeriodEndDate');
    expect(inboxEntryOf(record, UPLOADER)).not.toHaveProperty('waitingPeriodEndDate');
  });

  it('明細：案件不存在、是反通知、或沒有屬於該上傳者的 CID 時皆為 undefined', async () => {
    const made = await makeService();
    const counterId = noticeIdAt(2);
    await made.store.create(
      storedRecord(
        counterId,
        { [dmcaTestCid('detail counter')]: UPLOADER },
        {
          type: 'counter-notice',
        },
      ),
    );
    await made.store.create(storedRecord(noticeIdAt(3), { [dmcaTestCid('detail other')]: OTHER }));
    await made.store.create(storedRecord(noticeIdAt(4), { [dmcaTestCid('detail own')]: UPLOADER }));

    expect(await made.svc.uploaderInboxNotice(UPLOADER, noticeIdAt(1))).toBeUndefined();
    expect(await made.svc.uploaderInboxNotice(UPLOADER, counterId)).toBeUndefined();
    expect(await made.svc.uploaderInboxNotice(UPLOADER, noticeIdAt(3))).toBeUndefined();
    expect(await made.svc.uploaderInboxNotice(UPLOADER, noticeIdAt(4))).toMatchObject({
      noticeId: noticeIdAt(4),
      affectedCIDs: [dmcaTestCid('detail own')],
    });
  });

  it('摘要與明細的資源可用性只依該上傳者的 CID 彙總；明細的 resourceByCid 只含這些 CID', async () => {
    const made = await makeService();
    const mine = dmcaTestCid('availability mine');
    const theirs = dmcaTestCid('availability theirs');
    const record = storedRecord(noticeIdAt(1), { [mine]: UPLOADER, [theirs]: OTHER });
    resourceIn(record, mine).status = 'restored';
    await made.store.create(record);

    const [summary] = (await made.svc.uploaderInboxPage(UPLOADER, null)).entries;
    expect(summary).toMatchObject({
      resourceAvailability: 'available',
      resourceCounts: { withdrawn: 0, restoring: 0, restored: 1, absent: 0, unrestorable: 0 },
    });
    expect(await made.svc.uploaderInboxNotice(UPLOADER, noticeIdAt(1))).toMatchObject({
      affectedCIDs: [mine],
      resourceAvailability: 'available',
      resourceByCid: { [mine]: 'restored' },
    });
    expect(
      Object.keys((await made.svc.uploaderInboxNotice(UPLOADER, noticeIdAt(1)))!.resourceByCid),
    ).toEqual([mine]);
    expect(await made.svc.uploaderInboxNotice(OTHER, noticeIdAt(1))).toMatchObject({
      affectedCIDs: [theirs],
      resourceAvailability: 'withdrawn',
      resourceByCid: { [theirs]: 'withdrawn' },
    });
  });
});

describe('收件匣 updatedAt 的取值規則', () => {
  /** 案卷的 `legalStateChangedAt` 與各 CID 的 `statusChangedAt` 都拿掉。 */
  function withoutChangeMoments(record: NoticeRecord): NoticeRecord {
    const stripped = { ...record } as Partial<NoticeRecord>;
    delete stripped.legalStateChangedAt;
    for (const pin of pinsOf(record)) {
      delete (pin.resource as Partial<DmcaCidResource>).statusChangedAt;
    }
    return stripped as NoticeRecord;
  }

  it('取存在的時刻中最大者；兩者都沒有時為建立時刻', () => {
    const mine = dmcaTestCid('moment mine');
    const second = dmcaTestCid('moment second');
    const both = storedRecord(noticeIdAt(1), { [mine]: UPLOADER, [second]: UPLOADER }, { at: 100 });
    both.legalStateChangedAt = 300;
    resourceIn(both, mine).statusChangedAt = 500;
    expect(inboxSummaryOf(both, UPLOADER)?.updatedAt).toBe(500);

    const caseOnly = storedRecord(noticeIdAt(2), { [mine]: UPLOADER }, { at: 100 });
    caseOnly.legalStateChangedAt = 300;
    delete (resourceIn(caseOnly, mine) as Partial<DmcaCidResource>).statusChangedAt;
    expect(inboxSummaryOf(caseOnly, UPLOADER)?.updatedAt).toBe(300);

    const cidOnly = storedRecord(noticeIdAt(3), { [mine]: UPLOADER }, { at: 100 });
    delete (cidOnly as Partial<NoticeRecord>).legalStateChangedAt;
    resourceIn(cidOnly, mine).statusChangedAt = 400;
    expect(inboxSummaryOf(cidOnly, UPLOADER)?.updatedAt).toBe(400);

    const neither = withoutChangeMoments(storedRecord(noticeIdAt(4), { [mine]: UPLOADER }));
    neither.createdAt = 200;
    expect(inboxSummaryOf(neither, UPLOADER)?.updatedAt).toBe(200);
    expect(inboxEntryOf(neither, UPLOADER)?.updatedAt).toBe(200);
  });

  it('案卷沒有這兩種時刻時，清單與明細照常簽章回應，updatedAt 為建立時刻，同頁其他案件不受影響', async () => {
    const f = await routeFixture();
    const plain = storedRecord(
      noticeIdAt(1),
      { [dmcaTestCid('plain')]: f.requesterId },
      {
        at: 3_000,
      },
    );
    const bare = withoutChangeMoments(
      storedRecord(noticeIdAt(2), { [dmcaTestCid('bare')]: f.requesterId }, { at: 2_000 }),
    );
    await f.made.store.create(plain);
    await f.made.store.create(bare);

    const page = await invoke(f.handler, '/api/dmca/inbox', await f.sign(pageRequest(f)));
    expect(page.status).toBe(200);
    const signedPage = decodeSignedInboxWire<{ entries: ProviderDmcaInboxSummary[] }>(
      JSON.parse(page.text),
    );
    expect(signedPage === null ? false : verifySignedPayload(signedPage)).toBe(true);
    expect(signedPage?.payload.entries).toEqual([
      expect.objectContaining({ noticeId: noticeIdAt(2), updatedAt: 2_000 }),
      expect.objectContaining({ noticeId: noticeIdAt(1), updatedAt: 3_000 }),
    ]);

    const detail = await invoke(
      f.handler,
      '/api/dmca/inbox/notice',
      await f.sign(noticeRequest(f, noticeIdAt(2))),
    );
    expect(detail.status).toBe(200);
    const signedDetail = decodeSignedInboxWire<{ entry: { updatedAt: number } }>(
      JSON.parse(detail.text),
    );
    expect(signedDetail === null ? false : verifySignedPayload(signedDetail)).toBe(true);
    expect(signedDetail?.payload.entry.updatedAt).toBe(2_000);
  });
});

describe('收件匣的 updatedAt', () => {
  const summaryOf = async (made: MadeService, peerId: string, noticeId: string) =>
    (await made.svc.uploaderInboxPage(peerId, null)).entries.find(
      (entry) => entry.noticeId === noticeId,
    );
  const updatedAtOf = async (made: MadeService, peerId: string, noticeId: string) => {
    const summary = await summaryOf(made, peerId, noticeId);
    const entry = await made.svc.uploaderInboxNotice(peerId, noticeId);
    expect(entry?.updatedAt).toBe(summary?.updatedAt);
    return summary?.updatedAt;
  };

  it('等待期設定、hold、release_hold、解除阻擋與 CID 恢復完成時更新；恢復嘗試而狀態不變與他人 CID 的變動不更新', async () => {
    const made = await makeService();
    const { svc, clock, executor } = made;
    const mine = dmcaTestCid('updated mine');
    const theirs = dmcaTestCid('updated theirs');
    executor.uploaderPeerIds.set(mine, UPLOADER);
    executor.uploaderPeerIds.set(theirs, OTHER);
    const noticeId = await confirmedNotice(svc, [mine, theirs]);
    const takenDownAt = clock.now();
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(takenDownAt);

    clock.advance(1_000);
    const first = await svc.submitCounter({
      mode: 'manual-review',
      payload: validCounter(noticeId, [mine]),
    });
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(takenDownAt);
    clock.advance(500);
    await svc.adminIdentityDecide(first.counterNoticeId, 'accept', 'identity verified');
    const waitingSetAt = clock.now();
    expect((await made.store.get(first.counterNoticeId))?.legalStateChangedAt).toBe(waitingSetAt);
    expect((await summaryOf(made, UPLOADER, noticeId))?.waitingPeriodEndDate).toBeDefined();
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(waitingSetAt);

    clock.advance(1_000);
    const second = await svc.submitCounter({
      mode: 'manual-review',
      payload: validCounter(noticeId, [mine]),
    });
    await svc.adminIdentityDecide(second.counterNoticeId, 'accept', 'identity verified');
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(waitingSetAt);

    clock.advance(1_000);
    await svc.adminDecide(noticeId, 'hold', 'lawsuit filed', 'operator', {
      proceeding: 'us-federal-court',
      reference: 'Case 1',
      receivedAt: clock.now() - 1,
    });
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(clock.now());
    expect((await summaryOf(made, UPLOADER, noticeId))?.litigationHold).toBe(true);

    clock.advance(1_000);
    await svc.adminDecide(noticeId, 'release_hold', 'lawsuit dismissed');
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(clock.now());

    clock.advance(1_000);
    executor.restoreResults.set(mine, { kind: 'retry', reason: 'pin-failed' });
    executor.restoreResults.set(theirs, { kind: 'retry', reason: 'pin-failed' });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await svc.adminDecide(noticeId, 'restore', 'counter period elapsed');
    const liftedAt = clock.now();
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(liftedAt);
    expect((await made.store.get(noticeId))?.legalStateChangedAt).toBe(liftedAt);

    clock.advance(1_000);
    await svc.retryDueRestores(clock.now());
    expect(resourcesOf(await made.store.get(noticeId))[mine]).toMatchObject({
      status: 'restoring',
      updatedAt: clock.now(),
      statusChangedAt: liftedAt,
    });
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(liftedAt);

    clock.advance(60 * 60_000);
    executor.restoreResults.set(mine, { kind: 'retry', reason: 'quota-rejected' });
    await svc.retryDueRestores(clock.now());
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(liftedAt);

    clock.advance(60 * 60_000);
    executor.restoreResults.delete(mine);
    await svc.retryDueRestores(clock.now());
    const restoredAt = clock.now();
    expect((await summaryOf(made, UPLOADER, noticeId))?.resourceAvailability).toBe('available');
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(restoredAt);
    expect(await updatedAtOf(made, OTHER, noticeId)).toBe(liftedAt);

    clock.advance(60 * 60_000);
    executor.restoreResults.delete(theirs);
    await svc.retryDueRestores(clock.now());
    expect(await updatedAtOf(made, OTHER, noticeId)).toBe(clock.now());
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(restoredAt);
  });

  it('反通知的身分審查拒絕時，反通知案卷的 legalStateChangedAt 更新，原案件不變', async () => {
    const made = await makeService();
    const noticeId = await confirmedNotice(made.svc, [dmcaTestCid('rejected counter')], UPLOADER);
    const takenDownAt = made.clock.now();
    const counter = await made.svc.submitCounter({
      mode: 'manual-review',
      payload: validCounter(noticeId, [dmcaTestCid('rejected counter')]),
    });
    made.clock.advance(1_000);
    await made.svc.adminIdentityDecide(counter.counterNoticeId, 'reject', 'identity not verified');
    expect((await made.store.get(counter.counterNoticeId))?.legalStateChangedAt).toBe(
      made.clock.now(),
    );
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(takenDownAt);
  });

  it('上傳者簽章的反通知設定等待期時更新；之後的反通知不更新', async () => {
    const made = await makeService();
    const noticeId = await confirmedNotice(made.svc, [dmcaTestCid('signed counter')], UPLOADER);
    made.clock.advance(1_000);
    await confirmedCounter(made.svc, noticeId);
    const waitingSetAt = made.clock.now();
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(waitingSetAt);
    made.clock.advance(1_000);
    await confirmedCounter(made.svc, noticeId);
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(waitingSetAt);
  });

  it('下架重試：完成時依法律狀態改變更新，CID 的 statusChangedAt 沿用；之後的確認掃描不更新', async () => {
    const made = await makeService();
    const { svc, clock, executor, mail } = made;
    const cid = dmcaTestCid('takedown retry');
    executor.uploaderPeerIds.set(cid, UPLOADER);
    const notice = validNotice();
    notice.infringingContent = [
      { type: 'part', cid, url: 'https://example.org/part/retry', description: 'listed' },
    ];
    const { noticeId } = await svc.submitNotice(notice, TEST_OBSERVATION);
    clock.advance(1_000);
    const confirmedAt = clock.now();
    executor.failNextUnpin();
    await expect(svc.confirmEmail(mail.lastConfirmToken())).rejects.toThrow();
    expect(await summaryOf(made, UPLOADER, noticeId)).toMatchObject({
      legalStatus: 'received',
      updatedAt: confirmedAt,
    });
    expect((await made.store.get(noticeId))?.legalStateChangedAt).toBe(confirmedAt);

    clock.advance(1_000);
    await svc.sweepTakedowns(clock.now());
    const takenDownAt = clock.now();
    expect(resourcesOf(await made.store.get(noticeId))[cid]?.statusChangedAt).toBe(confirmedAt);
    expect(await summaryOf(made, UPLOADER, noticeId)).toMatchObject({
      legalStatus: 'taken_down',
      updatedAt: takenDownAt,
    });

    clock.advance(1_000);
    await svc.sweepTakedowns(clock.now());
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(takenDownAt);
  });

  it('確認時與下一次巡檢的下架都失敗時維持確認時刻；之後巡檢下架成功時才更新', async () => {
    const made = await makeService();
    const { svc, clock, executor, mail } = made;
    const cid = dmcaTestCid('takedown failing sweep');
    executor.uploaderPeerIds.set(cid, UPLOADER);
    const notice = validNotice();
    notice.infringingContent = [
      { type: 'part', cid, url: 'https://example.org/part/failing', description: 'listed' },
    ];
    const { noticeId } = await svc.submitNotice(notice, TEST_OBSERVATION);
    clock.advance(1_000);
    const confirmedAt = clock.now();
    executor.failNextUnpin();
    await expect(svc.confirmEmail(mail.lastConfirmToken())).rejects.toThrow();

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    clock.advance(1_000);
    executor.failNextUnpin();
    await svc.sweepTakedowns(clock.now());
    expect((await made.store.get(noticeId))?.status).toBe('received');
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(confirmedAt);

    clock.advance(1_000);
    await svc.sweepTakedowns(clock.now());
    expect((await made.store.get(noticeId))?.status).toBe('taken_down');
    expect(await updatedAtOf(made, UPLOADER, noticeId)).toBe(clock.now());
  });

  it('營運者拒絕已受理的案件時更新', async () => {
    const made = await makeService();
    const { svc, clock, executor, mail } = made;
    const cid = dmcaTestCid('rejected case');
    executor.uploaderPeerIds.set(cid, UPLOADER);
    const notice = validNotice();
    notice.infringingContent = [
      { type: 'part', cid, url: 'https://example.org/part/rejected', description: 'listed' },
    ];
    const { noticeId } = await svc.submitNotice(notice, TEST_OBSERVATION);
    executor.failNextUnpin();
    await expect(svc.confirmEmail(mail.lastConfirmToken())).rejects.toThrow();
    clock.advance(1_000);
    await svc.adminDecide(noticeId, 'reject', 'not infringing');
    expect(await summaryOf(made, UPLOADER, noticeId)).toMatchObject({
      legalStatus: 'rejected_by_admin',
      updatedAt: clock.now(),
    });
  });
});

/** 以擷取的處理器直接呼叫路由，不開 HTTP 連線。 */
type CapturedHandler = (req: IncomingMessage, res: ServerResponse) => void;

function captureRoutes(made: MadeService, inboxCrypto: DmcaInboxCrypto): CapturedHandler {
  let handler: CapturedHandler | undefined;
  mountDmcaRoutes(
    {
      on: (_event, listener) => {
        handler = listener;
      },
    },
    made.svc,
    inboxCrypto,
    'sample-admin-token',
  );
  return handler!;
}

function invoke(
  handler: CapturedHandler,
  path: string,
  body: string | undefined,
  ip = '198.51.100.20',
): Promise<{ readonly status: number; readonly text: string }> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(body)]), {
    method: 'POST',
    url: path,
    headers: { 'content-type': 'application/json' },
    socket: { remoteAddress: ip },
  });
  return new Promise((resolve) => {
    let status = 0;
    const res = {
      headersSent: false,
      writeHead(code: number) {
        status = code;
        this.headersSent = true;
        return this;
      },
      end(chunk: string) {
        resolve({ status, text: chunk });
      },
    };
    handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  });
}

interface RouteFixture {
  readonly made: MadeService;
  readonly handler: CapturedHandler;
  readonly providerId: PeerId;
  readonly requesterId: PeerId;
  sign(payload: unknown): Promise<string>;
}

async function routeFixture(): Promise<RouteFixture> {
  const made = await makeService();
  const providerKey = await generateKeyPair('Ed25519');
  const providerId = publicKeyToPeerId(providerKey.publicKey.raw) as PeerId;
  const requesterKey = await generateKeyPair('Ed25519');
  const requesterId = publicKeyToPeerId(requesterKey.publicKey.raw) as PeerId;
  const inboxCrypto = createDmcaInboxCrypto({
    providerId,
    now: () => Date.now(),
    randomNonce: () => randomBytes(16),
    sign: (message) => Promise.resolve(providerKey.sign(message)),
  });
  return {
    made,
    handler: captureRoutes(made, inboxCrypto),
    providerId,
    requesterId,
    async sign(payload) {
      const timestamp = Date.now();
      const nonce = randomBytes(16);
      const signature = await requesterKey.sign(
        buildSignedMessage(payload, timestamp, nonce, requesterId),
      );
      return JSON.stringify({
        payload,
        timestamp,
        nonceHex: Buffer.from(nonce).toString('hex'),
        signer: requesterId,
        signatureHex: Buffer.from(signature).toString('hex'),
      });
    },
  };
}

const pageRequest = (f: RouteFixture, before: string | null = null) => ({
  type: 'open4wd-provider-dmca-inbox-request',
  providerId: f.providerId,
  subjectPeerId: f.requesterId,
  before,
});

const noticeRequest = (f: RouteFixture, noticeId: string) => ({
  type: 'open4wd-provider-dmca-inbox-notice-request',
  providerId: f.providerId,
  subjectPeerId: f.requesterId,
  noticeId,
});

describe('收件匣路由', () => {
  it('清單回應由 provider 簽章，回顯 before 與請求的 nonceHex', async () => {
    const f = await routeFixture();
    const cid = dmcaTestCid('route page');
    f.made.executor.uploaderPeerIds.set(cid, f.requesterId);
    const noticeId = await confirmedNotice(f.made.svc, [cid]);
    const body = await f.sign(pageRequest(f));

    const res = await invoke(f.handler, '/api/dmca/inbox', body);
    expect(res.status).toBe(200);
    const signed = decodeSignedInboxWire<Record<string, unknown>>(JSON.parse(res.text));
    expect(signed?.signer).toBe(f.providerId);
    expect(signed === null ? false : verifySignedPayload(signed)).toBe(true);
    expect(signed?.payload).toEqual({
      type: 'open4wd-provider-dmca-inbox-page',
      providerId: f.providerId,
      subjectPeerId: f.requesterId,
      generatedAt: expect.any(Number),
      requestNonceHex: (JSON.parse(body) as { nonceHex: string }).nonceHex,
      before: null,
      entries: [expect.objectContaining({ noticeId, cidCount: 1 })],
      nextBefore: null,
    });
    expect(res.text).not.toContain(cid);
  });

  it('清單以非 null 的 before 請求時，回應回顯該 before 並由 provider 簽章', async () => {
    const f = await routeFixture();
    await seedOwnNotices(f.made, 3, 0, f.requesterId);
    const res = await invoke(
      f.handler,
      '/api/dmca/inbox',
      await f.sign(pageRequest(f, noticeIdAt(2))),
    );
    expect(res.status).toBe(200);
    const signed = decodeSignedInboxWire<{
      before: string | null;
      entries: ProviderDmcaInboxSummary[];
      nextBefore: string | null;
    }>(JSON.parse(res.text));
    expect(signed === null ? false : verifySignedPayload(signed)).toBe(true);
    expect(signed?.payload.before).toBe(noticeIdAt(2));
    expect(signed?.payload.entries.map((entry) => entry.noticeId)).toEqual([
      noticeIdAt(1),
      noticeIdAt(0),
    ]);
    expect(signed?.payload.nextBefore).toBeNull();
  });

  it('多頁中的一頁：簽章涵蓋 before、nextBefore、entries 與 generatedAt，任一被改動即驗簽失敗', async () => {
    const f = await routeFixture();
    await seedOwnNotices(f.made, INBOX_PAGE_ENTRIES + 50, 0, f.requesterId);
    const res = await invoke(
      f.handler,
      '/api/dmca/inbox',
      await f.sign(pageRequest(f, noticeIdAt(1_000))),
    );
    const signed = decodeSignedInboxWire<{
      generatedAt: number;
      before: string | null;
      entries: ProviderDmcaInboxSummary[];
      nextBefore: string | null;
    }>(JSON.parse(res.text))!;
    expect(signed.payload.before).toBe(noticeIdAt(1_000));
    expect(signed.payload.entries).toHaveLength(INBOX_PAGE_ENTRIES);
    expect(signed.payload.nextBefore).toBe(noticeIdAt(50));
    expect(verifySignedPayload(signed)).toBe(true);

    const tampered = [
      { ...signed.payload, before: noticeIdAt(999) },
      { ...signed.payload, before: null },
      { ...signed.payload, nextBefore: null },
      { ...signed.payload, nextBefore: noticeIdAt(49) },
      { ...signed.payload, entries: signed.payload.entries.slice(1) },
      {
        ...signed.payload,
        entries: [
          { ...signed.payload.entries[0]!, cidCount: 2 },
          ...signed.payload.entries.slice(1),
        ],
      },
      { ...signed.payload, generatedAt: signed.payload.generatedAt + 1 },
    ];
    for (const payload of tampered) {
      expect(verifySignedPayload({ ...signed, payload })).toBe(false);
    }
  });

  it('明細回應的簽章涵蓋 entry，entry 被改動即驗簽失敗', async () => {
    const f = await routeFixture();
    const cid = dmcaTestCid('route tamper');
    f.made.executor.uploaderPeerIds.set(cid, f.requesterId);
    const noticeId = await confirmedNotice(f.made.svc, [cid]);
    const res = await invoke(
      f.handler,
      '/api/dmca/inbox/notice',
      await f.sign(noticeRequest(f, noticeId)),
    );
    const signed = decodeSignedInboxWire<{ entry: Record<string, unknown> }>(JSON.parse(res.text))!;
    expect(verifySignedPayload(signed)).toBe(true);
    for (const entry of [
      { ...signed.payload.entry, affectedCIDs: [] },
      { ...signed.payload.entry, resourceAvailability: 'available' },
      { ...signed.payload.entry, updatedAt: Number(signed.payload.entry['updatedAt']) + 1 },
    ]) {
      expect(verifySignedPayload({ ...signed, payload: { ...signed.payload, entry } })).toBe(false);
    }
  });

  it('明細回應由 provider 簽章，含屬於簽署者的 CID 與請求的 nonceHex', async () => {
    const f = await routeFixture();
    const cid = dmcaTestCid('route notice');
    f.made.executor.uploaderPeerIds.set(cid, f.requesterId);
    const noticeId = await confirmedNotice(f.made.svc, [cid]);
    const body = await f.sign(noticeRequest(f, noticeId));

    const res = await invoke(f.handler, '/api/dmca/inbox/notice', body);
    expect(res.status).toBe(200);
    const signed = decodeSignedInboxWire<Record<string, unknown>>(JSON.parse(res.text));
    expect(signed === null ? false : verifySignedPayload(signed)).toBe(true);
    expect(signed?.payload).toEqual({
      type: 'open4wd-provider-dmca-inbox-notice',
      providerId: f.providerId,
      subjectPeerId: f.requesterId,
      generatedAt: expect.any(Number),
      requestNonceHex: (JSON.parse(body) as { nonceHex: string }).nonceHex,
      entry: expect.objectContaining({ noticeId, affectedCIDs: [cid] }),
    });
  });

  it('明細：不存在、反通知與只含他人 CID 的案件回相同的 404', async () => {
    const f = await routeFixture();
    const own = dmcaTestCid('route own');
    f.made.executor.uploaderPeerIds.set(own, f.requesterId);
    const ownNotice = await confirmedNotice(f.made.svc, [own]);
    const counterId = await confirmedCounter(f.made.svc, ownNotice);
    const othersNotice = await confirmedNotice(f.made.svc, [dmcaTestCid('route others')], OTHER);

    const responses = [];
    for (const noticeId of [ulid(), counterId, othersNotice]) {
      responses.push(
        await invoke(f.handler, '/api/dmca/inbox/notice', await f.sign(noticeRequest(f, noticeId))),
      );
    }
    for (const res of responses) {
      expect(res).toEqual({ status: 404, text: JSON.stringify({ error: 'not_found' }) });
    }
  });

  it('錯誤碼：JSON 無法解析 400、形狀不合 400、驗章失敗 401、本體超過上限 413', async () => {
    const f = await routeFixture();
    const expectError = async (path: string, body: string | undefined, status: number) => {
      const res = await invoke(f.handler, path, body);
      expect(res.status, `${path} ${status}`).toBe(status);
      return JSON.parse(res.text) as { error: string };
    };
    for (const path of ['/api/dmca/inbox', '/api/dmca/inbox/notice']) {
      expect(await expectError(path, '{not json', 400)).toEqual({ error: 'invalid_json' });
      expect(await expectError(path, undefined, 401)).toEqual({ error: 'invalid_signature' });
      expect(await expectError(path, '{}', 401)).toEqual({ error: 'invalid_signature' });
      expect(
        await expectError(path, ' '.repeat(INBOX_REQUEST_MAX_BYTES + 1 - 2) + '{}', 413),
      ).toEqual({ error: 'payload_too_large' });
      expect(await expectError(path, ' '.repeat(INBOX_REQUEST_MAX_BYTES - 2) + '{}', 401)).toEqual({
        error: 'invalid_signature',
      });
    }
    expect(
      await expectError('/api/dmca/inbox', await f.sign(pageRequest(f, 'not-a-ulid')), 400),
    ).toEqual({ error: 'invalid_body' });
    expect(
      await expectError('/api/dmca/inbox', await f.sign({ ...pageRequest(f), extra: true }), 400),
    ).toEqual({ error: 'invalid_body' });
    expect(
      await expectError('/api/dmca/inbox/notice', await f.sign(noticeRequest(f, 'x')), 400),
    ).toEqual({ error: 'invalid_body' });
    expect(INBOX_REQUEST_MAX_BYTES).toBe(4_096);
  });

  it('外層格式正確、簽章不符且 payload 形狀也不合的請求回 401 invalid_signature', async () => {
    const f = await routeFixture();
    const withWrongSignature = async (payload: unknown) => {
      const wire = JSON.parse(await f.sign(payload)) as { signatureHex: string };
      wire.signatureHex =
        (wire.signatureHex.startsWith('0') ? '1' : '0') + wire.signatureHex.slice(1);
      return JSON.stringify(wire);
    };
    const cases: readonly (readonly [string, unknown])[] = [
      ['/api/dmca/inbox', { ...pageRequest(f), extra: true }],
      ['/api/dmca/inbox', pageRequest(f, 'not-a-ulid')],
      ['/api/dmca/inbox/notice', noticeRequest(f, 'x')],
      ['/api/dmca/inbox/notice', { ...noticeRequest(f, noticeIdAt(1)), extra: true }],
    ];
    for (const [path, payload] of cases) {
      expect(await invoke(f.handler, path, await withWrongSignature(payload)), path).toEqual({
        status: 401,
        text: JSON.stringify({ error: 'invalid_signature' }),
      });
    }
  });

  it('限流窗口長 60 秒：同一窗口內第 31 次被拒，窗口過後恢復', async () => {
    const f = await routeFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = Date.UTC(2030, 0, 1);
      vi.setSystemTime(start);
      const ip = '198.51.100.90';
      for (let i = 0; i < INBOX_REQUESTS_PER_MIN; i += 1) {
        expect((await invoke(f.handler, '/api/dmca/inbox', '{}', ip)).status).toBe(401);
      }
      expect((await invoke(f.handler, '/api/dmca/inbox', '{}', ip)).status).toBe(429);
      vi.setSystemTime(start + 10_001);
      expect((await invoke(f.handler, '/api/dmca/inbox/notice', '{}', ip)).status).toBe(429);
      vi.setSystemTime(start + 60_000);
      expect((await invoke(f.handler, '/api/dmca/inbox', '{}', ip)).status).toBe(429);
      vi.setSystemTime(start + 60_001);
      expect((await invoke(f.handler, '/api/dmca/inbox', '{}', ip)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it('收件匣兩個端點合計每分鐘 30 次，與 notice 的限流互不影響', async () => {
    const f = await routeFixture();
    expect(INBOX_REQUESTS_PER_MIN).toBe(30);
    const ip = '198.51.100.77';
    const statuses: number[] = [];
    for (let i = 0; i < INBOX_REQUESTS_PER_MIN; i += 1) {
      const path = i % 2 === 0 ? '/api/dmca/inbox' : '/api/dmca/inbox/notice';
      statuses.push((await invoke(f.handler, path, '{}', ip)).status);
    }
    expect(statuses).toEqual(Array.from({ length: INBOX_REQUESTS_PER_MIN }, () => 401));
    expect((await invoke(f.handler, '/api/dmca/inbox', '{}', ip)).status).toBe(429);
    expect((await invoke(f.handler, '/api/dmca/inbox/notice', '{}', ip)).status).toBe(429);
    expect((await invoke(f.handler, '/api/dmca/inbox', '{}', '198.51.100.78')).status).toBe(401);

    const noticeBody = JSON.stringify(validNotice());
    const noticeStatuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      noticeStatuses.push((await invoke(f.handler, '/api/dmca/notice', noticeBody, ip)).status);
    }
    expect(noticeStatuses).toEqual([200, 200, 200, 200, 200, 429]);

    const otherIp = '198.51.100.79';
    for (let i = 0; i < 5; i += 1) {
      expect((await invoke(f.handler, '/api/dmca/notice', noticeBody, otherIp)).status).toBe(200);
    }
    expect((await invoke(f.handler, '/api/dmca/notice', noticeBody, otherIp)).status).toBe(429);
    expect((await invoke(f.handler, '/api/dmca/inbox', '{}', otherIp)).status).toBe(401);
  });

  it('清單回應的鍵集合與 OpenAPI schema 的 required／properties 一致', async () => {
    const f = await routeFixture();
    const cid = dmcaTestCid('route schema');
    f.made.executor.uploaderPeerIds.set(cid, f.requesterId);
    const noticeId = await confirmedNotice(f.made.svc, [cid]);
    await f.made.svc.adminDecide(noticeId, 'restore', 'counter period elapsed');
    const schemas = dmcaOpenApiDocument().components.schemas;
    const page = JSON.parse(
      (await invoke(f.handler, '/api/dmca/inbox', await f.sign(pageRequest(f)))).text,
    ) as { payload: Record<string, unknown> & { entries: Record<string, unknown>[] } };
    const detail = JSON.parse(
      (await invoke(f.handler, '/api/dmca/inbox/notice', await f.sign(noticeRequest(f, noticeId))))
        .text,
    ) as { payload: Record<string, unknown> & { entry: Record<string, unknown> } };

    const conforms = (
      value: Record<string, unknown>,
      schema: { required: readonly string[]; properties: Record<string, unknown> },
    ) => {
      for (const key of schema.required) expect(value, key).toHaveProperty(key);
      for (const key of Object.keys(value)) expect(schema.properties, key).toHaveProperty(key);
    };
    conforms(page, schemas.SignedInboxPageResponse);
    conforms(page.payload, schemas.InboxPagePayload);
    conforms(page.payload.entries[0]!, schemas.ProviderDmcaInboxSummary);
    conforms(
      page.payload.entries[0]!['resourceCounts'] as Record<string, unknown>,
      schemas.ProviderDmcaInboxSummary.properties.resourceCounts,
    );
    conforms(detail.payload, schemas.InboxNoticePayload);
    conforms(detail.payload.entry, schemas.ProviderDmcaInboxEntry);
  });
});

describe('收件匣回應的大小上界', () => {
  const LIMIT_BYTES = 60 * 1024;
  const MAX_TIME = Number.MAX_SAFE_INTEGER;

  async function signer() {
    const providerKey = await generateKeyPair('Ed25519');
    const providerId = publicKeyToPeerId(providerKey.publicKey.raw) as PeerId;
    const subjectKey = await generateKeyPair('Ed25519');
    const subjectPeerId = publicKeyToPeerId(subjectKey.publicKey.raw) as PeerId;
    const crypto = createDmcaInboxCrypto({
      providerId,
      now: () => MAX_TIME,
      randomNonce: () => randomBytes(16),
      sign: (message) => Promise.resolve(providerKey.sign(message)),
    });
    return { crypto, providerId, subjectPeerId };
  }

  /** 每個 CID 256 字元、屬於同一上傳者的案卷；各欄位取最長的值。 */
  function worstRecord(
    id: string,
    subjectPeerId: string,
    statuses: readonly DmcaCidResourceStatus[],
  ): NoticeRecord {
    const owners = Object.fromEntries(
      statuses.map((_, index) => [`b${String(index).padStart(255, 'a')}`, subjectPeerId]),
    );
    const record = storedRecord(id, owners, { at: MAX_TIME });
    statuses.forEach((status, index) => {
      resourceIn(record, `b${String(index).padStart(255, 'a')}`).status = status;
    });
    record.status = 'pending-identity-review';
    record.waitingPeriodEndDate = MAX_TIME;
    return record;
  }

  it('100 筆最壞摘要的一頁，含簽章外層，不超過 60 KiB', async () => {
    const { crypto, providerId, subjectPeerId } = await signer();
    // 各欄位取序列化後最長的值（cidCount 的上限是收件上限 20）：
    // - resourceCounts 五項加總為 cidCount（≤ 20）。兩位數的項至少是 10，所以至多兩項是兩位數：
    //   兩項各 10、其餘為 0 時共 2 + 2 + 3 = 7 位數；只有一項是兩位數時共至多 2 + 4 = 6 位數。
    // - cidCount 取 20（2 位數）。resourceAvailability 在含 withdrawn 時為 'withdrawn'（9 字，
    //   與 'restoring' 同為最長）。legalStatus 取最長的 'pending-identity-review'（23 字）。
    // - litigationHold 取 false（5 字，長於 true）；時刻取 Number.MAX_SAFE_INTEGER（16 位數）。
    expect(CONTENT_ITEMS_MAX).toBe(20);
    const statuses = (['withdrawn', 'restoring'] as const).flatMap((status) =>
      Array.from({ length: 10 }, (): DmcaCidResourceStatus => status),
    );
    const entries = Array.from({ length: INBOX_PAGE_ENTRIES }, (_, n) =>
      inboxSummaryOf(worstRecord(noticeIdAt(n), subjectPeerId, statuses), subjectPeerId)!,
    );
    expect(entries[0]).toEqual({
      noticeId: noticeIdAt(0),
      legalStatus: 'pending-identity-review',
      resourceAvailability: 'withdrawn',
      cidCount: 20,
      resourceCounts: { withdrawn: 10, restoring: 10, restored: 0, absent: 0, unrestorable: 0 },
      waitingPeriodEndDate: MAX_TIME,
      litigationHold: false,
      updatedAt: MAX_TIME,
    });
    expect(String(MAX_TIME)).toHaveLength(16);
    const wire = await crypto.signResponse({
      type: 'open4wd-provider-dmca-inbox-page',
      providerId,
      subjectPeerId,
      generatedAt: MAX_TIME,
      requestNonceHex: 'f'.repeat(32),
      before: noticeIdAt(999),
      entries,
      nextBefore: noticeIdAt(0),
    });
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(LIMIT_BYTES);
  });

  it('收件上限數量的 256 字元 CID 的最壞明細，含簽章外層，不超過 60 KiB', async () => {
    const { crypto, providerId, subjectPeerId } = await signer();
    const record = worstRecord(
      noticeIdAt(1),
      subjectPeerId,
      Array.from({ length: CONTENT_ITEMS_MAX }, (): DmcaCidResourceStatus => 'unrestorable'),
    );
    const entry = inboxEntryOf(record, subjectPeerId)!;
    expect(entry.affectedCIDs).toHaveLength(CONTENT_ITEMS_MAX);
    expect(entry.affectedCIDs.every((cid) => cid.length === 256)).toBe(true);
    const wire = await crypto.signResponse({
      type: 'open4wd-provider-dmca-inbox-notice',
      providerId,
      subjectPeerId,
      generatedAt: MAX_TIME,
      requestNonceHex: 'f'.repeat(32),
      entry,
    });
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(LIMIT_BYTES);
  });
});
