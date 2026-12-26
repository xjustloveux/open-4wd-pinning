import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupAll,
  confirmedCounter,
  confirmedNotice,
  dmcaTestCid,
  makeService,
  resourcesOf,
  TEST_OBSERVATION,
  validNotice,
  type MadeService,
} from './dmca.test-support';
import {
  createDmcaService,
  DmcaContentCheckUnavailableError,
  DmcaServiceManagedContentError,
} from './service';
import { DmcaTakedownSet } from './takedown-set';
import type { InfringingContentItem } from './types';

afterEach(async () => {
  await cleanupAll();
});

const HOLD_EVIDENCE = {
  proceeding: 'us-federal-court' as const,
  reference: 'Example v. Sample, No. 1:26-cv-00001',
  receivedAt: 1_700_000_000_000,
};

function noticeFor(cids: readonly string[], email = 'claimant@example.org') {
  const notice = validNotice(email);
  notice.infringingContent = cids.map((cid): InfringingContentItem => ({
    type: 'part',
    cid,
    url: `https://example.org/part/${cid}`,
    description: 'listed content',
  }));
  return notice;
}

/** 提交並確認一張通知；確認時的下架失敗留給呼叫端以案件狀態判斷。 */
async function submitAndConfirm(made: MadeService, cids: readonly string[]): Promise<string> {
  const { noticeId } = await made.svc.submitNotice(noticeFor(cids), TEST_OBSERVATION);
  await made.svc.confirmEmail(made.mail.lastConfirmToken()).catch(() => undefined);
  return noticeId;
}

describe('DMCA 下架期間的內容 CID 集合', () => {
  it('下架開始時先把內容 CID 加入集合，之後才取消 pin', async () => {
    const { svc, executor, takedowns } = await makeService();
    const cid = dmcaTestCid('order first');
    const seenAtUnpin: boolean[] = [];
    const unpin = executor.unpin.bind(executor);
    executor.unpin = async (contents, cids) => {
      seenAtUnpin.push(...contents.map((item) => takedowns.isTakenDown(item)));
      await unpin(contents, cids);
    };
    await confirmedNotice(svc, [cid]);
    expect(seenAtUnpin).toEqual([true]);
    expect(takedowns.isTakenDown(cid)).toBe(true);
  });

  it('取消 pin 失敗而維持 received 時仍在集合內；下架重試完成後仍在集合內', async () => {
    const made = await makeService();
    const { svc, executor, takedowns, clock } = made;
    const cid = dmcaTestCid('received retry');
    executor.failNextUnpin();
    const id = await submitAndConfirm(made, [cid]);
    expect((await svc.getNotice(id))?.status).toBe('received');
    expect(takedowns.isTakenDown(cid)).toBe(true);

    await svc.sweepTakedowns(clock.now());
    expect((await svc.getNotice(id))?.status).toBe('taken_down');
    expect(takedowns.isTakenDown(cid)).toBe(true);
  });

  it('下架中的案件被營運者拒絕時移出集合', async () => {
    const made = await makeService();
    const { svc, executor, takedowns } = made;
    const cid = dmcaTestCid('rejected while received');
    executor.failNextUnpin();
    const id = await submitAndConfirm(made, [cid]);
    await svc.adminDecide(id, 'reject', '不成立');
    expect(takedowns.isTakenDown(cid)).toBe(false);
  });

  it('兩張通知共用 CID：一張恢復不 re-pin 共用 CID；兩張都恢復後才移出集合', async () => {
    const { svc, executor, takedowns, clock } = await makeService();
    const shared = dmcaTestCid('two notices shared');
    const onlyA = dmcaTestCid('two notices only a');
    const onlyB = dmcaTestCid('two notices only b');
    const first = await confirmedNotice(svc, [shared, onlyA]);
    const second = await confirmedNotice(svc, [shared, onlyB]);

    await svc.adminDecide(first, 'restore', '反通知期滿');
    await svc.retryDueRestores(clock.now());
    expect(executor.repinned).toEqual([onlyA]);
    expect((await svc.getNotice(first))?.status).toBe('restored_after_counter');
    expect(takedowns.isTakenDown(shared)).toBe(true);
    expect(takedowns.isTakenDown(onlyA)).toBe(false);

    await svc.adminDecide(second, 'restore', '反通知期滿');
    await svc.retryDueRestores(clock.now());
    expect(executor.repinned).toEqual([onlyA, shared, onlyB]);
    expect(takedowns.takenDownCids()).toEqual([]);
  });

  it('re-pin 沒有完成時法律狀態照常解除、移出集合，CID 為恢復中', async () => {
    const { svc, executor, takedowns, clock } = await makeService();
    const cid = dmcaTestCid('restore throws');
    const id = await confirmedNotice(svc, [cid]);
    executor.restore = async () => {
      throw new Error('stub restore unavailable');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const restored = await svc.adminDecide(id, 'restore', '反通知期滿');
    expect(restored.status).toBe('restored_after_counter');
    await svc.retryDueRestores(clock.now());
    expect(resourcesOf(await svc.getNotice(id))[cid]).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-failed',
    });
    expect(takedowns.isTakenDown(cid)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('恢復的法律狀態存檔失敗時案件仍在集合內，不嘗試 re-pin', async () => {
    const { svc, executor, store, takedowns } = await makeService();
    const cid = dmcaTestCid('restore write throws');
    const id = await confirmedNotice(svc, [cid]);
    const put = store.put.bind(store);
    store.put = async () => {
      throw new Error('stub store write unavailable');
    };
    await expect(svc.adminDecide(id, 'restore', '反通知期滿')).rejects.toThrow(
      'stub store write unavailable',
    );
    store.put = put;
    expect(takedowns.isTakenDown(cid)).toBe(true);
    expect(executor.repinned).toEqual([]);
    expect((await svc.getNotice(id))?.status).toBe('taken_down');
  });

  it('下架重試取消已下架案件中 Cluster 仍持有的 CID', async () => {
    const { svc, executor, clock } = await makeService();
    const held = dmcaTestCid('sweep held');
    const gone = dmcaTestCid('sweep gone');
    await confirmedNotice(svc, [held, gone]);
    executor.heldInCluster.add(held);

    await svc.sweepTakedowns(clock.now());
    expect(executor.remainingUnpinned).toEqual([held]);
    expect(executor.heldInCluster.size).toBe(0);
  });

  it('重啟後由案卷重建集合：各案件狀態依對照表擋或不擋', async () => {
    const made: MadeService = await makeService();
    const { svc, executor } = made;
    const cid = {
      received: dmcaTestCid('rebuild received'),
      takenDown: dmcaTestCid('rebuild taken down'),
      hold: dmcaTestCid('rebuild hold'),
      rejected: dmcaTestCid('rebuild rejected'),
      restored: dmcaTestCid('rebuild restored'),
      pending: dmcaTestCid('rebuild pending'),
    };

    executor.failNextUnpin();
    await submitAndConfirm(made, [cid.received]);
    await confirmedNotice(svc, [cid.takenDown]);
    const holdId = await confirmedNotice(svc, [cid.hold], 'hold-uploader');
    await confirmedCounter(svc, holdId);
    await svc.adminDecide(holdId, 'hold', '訴訟程序', undefined, HOLD_EVIDENCE);
    executor.failNextUnpin();
    const rejectedId = await submitAndConfirm(made, [cid.rejected]);
    await svc.adminDecide(rejectedId, 'reject', '不成立');
    const restoredId = await confirmedNotice(svc, [cid.restored]);
    await svc.adminDecide(restoredId, 'restore', '反通知期滿');
    await svc.submitNotice(noticeFor([cid.pending], 'pending@example.org'), TEST_OBSERVATION);

    const rebuilt = new DmcaTakedownSet();
    const restarted = createDmcaService({
      store: made.store,
      mailer: made.mail,
      executor,
      clock: made.clock,
      takedowns: rebuilt,
      isBlacklisted: () => false,
      isRetired: () => false,
      agentEmail: 'agent@example.org',
    });
    await restarted.rebuildTakedowns();

    expect(rebuilt.isTakenDown(cid.received)).toBe(true);
    expect(rebuilt.isTakenDown(cid.takenDown)).toBe(true);
    expect(rebuilt.isTakenDown(cid.hold)).toBe(true);
    expect(rebuilt.isTakenDown(cid.rejected)).toBe(false);
    expect(rebuilt.isTakenDown(cid.restored)).toBe(false);
    expect(rebuilt.isTakenDown(cid.pending)).toBe(false);
  });
});

describe('DMCA 通知指向服務自動 pin 的內容', () => {
  it('任一 CID 的 pin 記錄 source 為 auto 時拒絕整張通知，不入庫、不寄信', async () => {
    const { svc, executor, store, mail } = await makeService();
    const user = dmcaTestCid('intake user content');
    const managed = dmcaTestCid('intake checkpoint body');
    executor.resolutions.set(managed, { kind: 'service-managed' });

    await expect(svc.submitNotice(noticeFor([user, managed]), TEST_OBSERVATION)).rejects.toThrow(
      DmcaServiceManagedContentError,
    );
    expect(await store.list()).toEqual([]);
    expect(mail.log).toEqual([]);
  });

  it('使用者 pin 的 CID 與不在 pinset 的 CID 照常受理', async () => {
    const { svc, executor, store } = await makeService();
    const user = dmcaTestCid('intake api pin');
    const absent = dmcaTestCid('intake not pinned');
    executor.uploaderPeerIds.set(user, 'uploader-sample');

    const result = await svc.submitNotice(noticeFor([user, absent]), TEST_OBSERVATION);
    expect(result.status).toBe('pending-email-confirm');
    expect((await store.list()).map((record) => record._id)).toEqual([result.noticeId]);
  });

  it('無法查詢 pin 記錄時不受理，不入庫、不寄信', async () => {
    const { svc, executor, store, mail } = await makeService();
    executor.failNextResolve();
    await expect(
      svc.submitNotice(noticeFor([dmcaTestCid('intake lookup down')]), TEST_OBSERVATION),
    ).rejects.toThrow(DmcaContentCheckUnavailableError);
    expect(await store.list()).toEqual([]);
    expect(mail.log).toEqual([]);
  });
});
