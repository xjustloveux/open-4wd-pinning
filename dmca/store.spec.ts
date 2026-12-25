import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClassicLevel } from 'classic-level';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNoticeStore, type NoticeStore } from './store';
import type { NoticeRecord } from './types';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function openStore(location: string): Promise<NoticeStore> {
  const store = createNoticeStore(location);
  cleanups.push(() => store.close());
  return store;
}

async function location(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dmca-store-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'notices');
}

/** 一張記有這些作品 CID 的 pin 的案卷。 */
const notice = (id: string, cids: readonly string[]): NoticeRecord =>
  ({
    _id: id,
    type: 'notice',
    status: 'taken_down',
    createdAt: 1,
    affectedCIDs: ['content'],
    pinsByContent: {
      content: cids.map((cid) => ({
        cid,
        resource: { status: 'withdrawn', updatedAt: 1, statusChangedAt: 1, restoreAttempts: 0 },
      })),
    },
    decisionLog: [],
  }) as unknown as NoticeRecord;

const idsWith = async (store: NoticeStore, cid: string): Promise<string[]> =>
  (await store.noticesWithPin(cid)).map((record) => record._id).sort();

describe('noticesWithPin', () => {
  it('依作品 CID 取案卷：新增、更新後加入的 pin 都找得到，已刪除的案卷與沒有記錄的 CID 不列', async () => {
    const store = await openStore(await location());
    await store.create(notice('n1', ['work-1']));
    await store.create(notice('n2', ['work-1', 'work-2']));
    expect(await idsWith(store, 'work-1')).toEqual(['n1', 'n2']);
    expect(await idsWith(store, 'work-2')).toEqual(['n2']);
    expect(await idsWith(store, 'work-3')).toEqual([]);

    await store.put(notice('n1', ['work-1', 'work-3']));
    expect(await idsWith(store, 'work-3')).toEqual(['n1']);
    await store.delete('n1');
    expect(await idsWith(store, 'work-1')).toEqual(['n2']);
  });

  it('重新開啟後由一次走訪建立索引，之後的查詢不走訪', async () => {
    const path = await location();
    const first = createNoticeStore(path);
    await first.create(notice('n1', ['work-1']));
    await first.close();

    const store = await openStore(path);
    // 開啟完成之後才計算走訪次數。
    await store.get('n1');
    const iterator = vi.spyOn(ClassicLevel.prototype, 'iterator');
    expect(await idsWith(store, 'work-1')).toEqual(['n1']);
    expect(iterator).toHaveBeenCalledTimes(1);
    expect(await idsWith(store, 'work-1')).toEqual(['n1']);
    expect(await idsWith(store, 'work-2')).toEqual([]);
    expect(iterator).toHaveBeenCalledTimes(1);
  });

  it('第一次走訪失敗：下一次查詢重新走訪', async () => {
    const path = await location();
    const first = createNoticeStore(path);
    await first.create(notice('n1', ['work-1']));
    await first.close();

    const store = await openStore(path);
    vi.spyOn(ClassicLevel.prototype, 'iterator').mockImplementationOnce(() => {
      throw new Error('store unavailable');
    });
    await expect(store.noticesWithPin('work-1')).rejects.toThrow('store unavailable');
    expect(await idsWith(store, 'work-1')).toEqual(['n1']);
  });
});

describe('countNotRestoredTakedowns', () => {
  /** 一張內容由這些上傳者 pin 過的 notice。 */
  const uploaded = (
    id: string,
    uploaders: readonly string[],
    changes: Partial<NoticeRecord> = {},
  ): NoticeRecord => {
    const record = notice(id, []);
    record.pinsByContent = {
      content: uploaders.map((uploader) => ({
        cid: `${id} ${uploader}`,
        uploader,
        resource: { status: 'withdrawn', updatedAt: 1, statusChangedAt: 1, restoreAttempts: 0 },
      })),
    };
    return { ...record, ...changes };
  };

  it('只數狀態為 taken_down、記有該上傳者的 notice，隨寫入、狀態轉移與刪除立即更新', async () => {
    const store = await openStore(await location());
    await store.create(uploaded('n1', ['alice', 'bob']));
    await store.create(uploaded('n2', ['alice'], { status: 'received' }));
    await store.create(uploaded('n3', ['alice'], { type: 'counter-notice' }));
    expect(await store.countNotRestoredTakedowns('alice')).toBe(1);
    expect(await store.countNotRestoredTakedowns('bob')).toBe(1);
    expect(await store.countNotRestoredTakedowns('carol')).toBe(0);

    await store.put(uploaded('n2', ['alice', 'carol']));
    expect(await store.countNotRestoredTakedowns('alice')).toBe(2);
    expect(await store.countNotRestoredTakedowns('carol')).toBe(1);

    await store.put(uploaded('n1', ['alice', 'bob'], { status: 'restored_after_counter' }));
    expect(await store.countNotRestoredTakedowns('alice')).toBe(1);
    expect(await store.countNotRestoredTakedowns('bob')).toBe(0);

    await store.delete('n2');
    expect(await store.countNotRestoredTakedowns('alice')).toBe(0);
  });

  it('重新開啟後由一次走訪取得既有案卷，之後的查詢不走訪', async () => {
    const path = await location();
    const first = createNoticeStore(path);
    await first.create(uploaded('n1', ['alice']));
    await first.create(uploaded('n2', ['alice']));
    await first.close();

    const store = await openStore(path);
    await store.put(uploaded('n2', ['alice'], { status: 'restored_after_counter' }));
    const iterator = vi.spyOn(ClassicLevel.prototype, 'iterator');
    expect(await store.countNotRestoredTakedowns('alice')).toBe(1);
    expect(await store.countNotRestoredTakedowns('bob')).toBe(0);
    expect(iterator).toHaveBeenCalledTimes(1);
  });

  it('走訪期間完成的寫入：以寫入的案卷計數', async () => {
    const path = await location();
    const first = createNoticeStore(path);
    await first.create(uploaded('n1', ['alice']));
    await first.close();

    const store = await openStore(path);
    await store.get('n1');
    const open = ClassicLevel.prototype.iterator as unknown as (
      this: unknown,
      ...args: unknown[]
    ) => AsyncIterable<unknown>;
    // 走訪以開始時的內容為準；第一筆交出之前，同一張案卷已轉為恢復。
    vi.spyOn(ClassicLevel.prototype, 'iterator').mockImplementationOnce(function (
      this: unknown,
      ...args: unknown[]
    ) {
      const source = open.apply(this, args);
      return (async function* () {
        for await (const entry of source) {
          await store.put(uploaded('n1', ['alice'], { status: 'restored_after_counter' }));
          yield entry;
        }
      })() as never;
    });
    expect(await store.countNotRestoredTakedowns('alice')).toBe(0);
  });

  it('寫入失敗：計數維持案卷存著的內容', async () => {
    const store = await openStore(await location());
    await store.create(uploaded('n1', ['alice']));
    vi.spyOn(ClassicLevel.prototype, 'put').mockRejectedValueOnce(new Error('disk full'));
    await expect(
      store.put(uploaded('n1', ['alice'], { status: 'restored_after_counter' })),
    ).rejects.toThrow('disk full');
    expect(await store.countNotRestoredTakedowns('alice')).toBe(1);
  });
});
