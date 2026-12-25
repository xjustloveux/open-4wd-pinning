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
