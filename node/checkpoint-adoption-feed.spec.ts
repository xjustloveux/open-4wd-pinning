import { afterEach, describe, expect, it } from 'vitest';
import type { LedgerCheckpoint } from '../core';
import {
  createCheckpointAdoptionFeed,
  holdAdoptionsDuring,
  type CheckpointAdoption,
} from './checkpoint-adoption-feed';

const adoption = (cid: string): CheckpointAdoption =>
  ({ cid, checkpoint: { marker: cid } as unknown as LedgerCheckpoint }) as CheckpointAdoption;

/** 等註冊時排入的補交送達。 */
const microtasks = (): Promise<void> => Promise.resolve();

type Feed = ReturnType<typeof createCheckpointAdoptionFeed>;

/** 以一個已知的最新檢查點完成開啟。 */
const complete = (feed: Feed, latest: CheckpointAdoption | null): Promise<void> =>
  feed.completeOpening(() => Promise.resolve(latest));

/** 可由測試決定何時回答的讀取。 */
function deferredRead(): {
  read: () => Promise<CheckpointAdoption | null>;
  calls: () => number;
  answer: (latest: CheckpointAdoption | null) => void;
  fail: (error: Error) => void;
} {
  const pending: {
    resolve: (latest: CheckpointAdoption | null) => void;
    reject: (error: Error) => void;
  }[] = [];
  let calls = 0;
  return {
    read: () => {
      calls += 1;
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
    calls: () => calls,
    answer: (latest) => pending.shift()!.resolve(latest),
    fail: (error) => pending.shift()!.reject(error),
  };
}

function collect(feed: Feed): {
  cids: string[];
  unsub: () => void;
} {
  const cids: string[] = [];
  const unsub = feed.subscribe(({ cid }) => cids.push(cid));
  return { cids, unsub };
}

describe('createCheckpointAdoptionFeed：世代開啟期間', () => {
  it('開啟期間的採納在開啟成功前不交付，成功後依發生順序各交付一次', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.beginOpening();
    feed.note(adoption('a'));
    feed.note(adoption('b'));
    expect(listener.cids).toEqual([]);
    await complete(feed, adoption('b'));
    expect(listener.cids).toEqual(['a', 'b']);
  });

  it('開啟成功時以最新檢查點補通知一次；與最後一次交付相同時不重複', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.beginOpening();
    await complete(feed, adoption('local'));
    expect(listener.cids).toEqual(['local']);
    feed.beginOpening();
    await complete(feed, adoption('local'));
    expect(listener.cids).toEqual(['local']);
    feed.beginOpening();
    feed.note(adoption('next'));
    await complete(feed, adoption('next'));
    expect(listener.cids).toEqual(['local', 'next']);
  });

  it('最新檢查點已在暫存之內時不另外補通知：它不是暫存的最後一筆也不會排到最後', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.beginOpening();
    feed.note(adoption('older'));
    feed.note(adoption('newer'));
    await complete(feed, adoption('older'));
    expect(listener.cids).toEqual(['older', 'newer']);
  });

  it('最新檢查點不在暫存之內時，排在暫存的採納之後補通知一次', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.beginOpening();
    feed.note(adoption('held'));
    await complete(feed, adoption('latest'));
    expect(listener.cids).toEqual(['held', 'latest']);
    // 稍後才到的同一代通知不重複交付。
    feed.note(adoption('latest'));
    expect(listener.cids).toEqual(['held', 'latest']);
  });

  it('讀取最新檢查點的途中又有採納時重讀；補通知用的是期間沒有新採納的那一次讀取', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    const latest = deferredRead();
    feed.beginOpening();
    const done = feed.completeOpening(latest.read);
    expect(latest.calls()).toBe(1);
    // 第一次讀取還沒回答就有新的採納：讀到的值可能比它舊。
    feed.note(adoption('during-read'));
    latest.answer(adoption('stale'));
    await expect.poll(() => latest.calls()).toBe(2);
    expect(listener.cids).toEqual([]);
    latest.answer(adoption('fresh'));
    await done;
    expect(listener.cids).toEqual(['during-read', 'fresh']);
  });

  it('讀不出最新檢查點時只交付暫存的採納，開啟照常完成', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.beginOpening();
    feed.note(adoption('held'));
    await expect(
      feed.completeOpening(() => Promise.reject(new Error('ledger is not readable'))),
    ).resolves.toBeUndefined();
    expect(listener.cids).toEqual(['held']);
    // 開啟已完成：之後的採納立即交付。
    feed.note(adoption('later'));
    expect(listener.cids).toEqual(['held', 'later']);
  });

  it('讀取期間開啟被放棄時不交付任何採納', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    const latest = deferredRead();
    feed.beginOpening();
    feed.note(adoption('held'));
    const done = feed.completeOpening(latest.read);
    feed.abandonOpening();
    latest.answer(adoption('latest'));
    await done;
    expect(listener.cids).toEqual([]);
  });

  it('沒有檢查點的世代開啟成功時不通知', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.beginOpening();
    await complete(feed, null);
    expect(listener.cids).toEqual([]);
  });

  it('開啟失敗時暫存的採納不交付，也不留到下一次開啟', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.beginOpening();
    feed.note(adoption('dropped'));
    feed.abandonOpening();
    expect(listener.cids).toEqual([]);
    // 開啟失敗之後的採納照常立即交付。
    feed.note(adoption('later'));
    expect(listener.cids).toEqual(['later']);
    feed.beginOpening();
    await complete(feed, null);
    expect(listener.cids).toEqual(['later']);
  });

  it('開啟成功後暫存清空：下一次開啟只交付那一次開啟期間的採納', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.beginOpening();
    feed.note(adoption('a'));
    feed.note(adoption('b'));
    await complete(feed, null);
    feed.beginOpening();
    feed.note(adoption('c'));
    await complete(feed, null);
    expect(listener.cids).toEqual(['a', 'b', 'c']);
  });

  it('已在開啟期間時再次宣告開始不改變暫存：先前暫存的採納在開啟成功後照常交付', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.beginOpening();
    feed.note(adoption('while-closing'));
    feed.beginOpening();
    feed.note(adoption('while-opening'));
    expect(listener.cids).toEqual([]);
    await complete(feed, null);
    expect(listener.cids).toEqual(['while-closing', 'while-opening']);
  });

  it('開啟失敗後的下一次開啟從空的暫存開始', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.beginOpening();
    feed.note(adoption('first-attempt'));
    feed.abandonOpening();
    feed.beginOpening();
    await complete(feed, null);
    expect(listener.cids).toEqual([]);
  });
});

describe('createCheckpointAdoptionFeed：開啟完成之後', () => {
  it('採納立即交付；cid 與最近一次交付相同的通知略過', () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.note(adoption('a'));
    feed.note(adoption('a'));
    feed.note(adoption('b'));
    feed.note(adoption('b'));
    expect(listener.cids).toEqual(['a', 'b']);
  });

  it('單一監聽器丟出例外不影響其他監聽器，也不傳回呼叫端', () => {
    const feed = createCheckpointAdoptionFeed();
    feed.subscribe(() => {
      throw new Error('listener failure');
    });
    const listener = collect(feed);
    expect(() => feed.note(adoption('a'))).not.toThrow();
    expect(listener.cids).toEqual(['a']);
  });
});

describe('holdAdoptionsDuring', () => {
  it('步驟進行中的採納暫存；先關閉上一個世代再開啟新世代時，兩段期間的採納都在開啟成功後才交付', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    feed.note(adoption('before'));
    await holdAdoptionsDuring(feed, async () => {
      feed.note(adoption('while-closing'));
      await Promise.resolve();
      expect(listener.cids).toEqual(['before']);
    });
    await holdAdoptionsDuring(feed, async () => {
      feed.note(adoption('while-opening'));
      await Promise.resolve();
    });
    expect(listener.cids).toEqual(['before']);
    await complete(feed, adoption('while-opening'));
    expect(listener.cids).toEqual(['before', 'while-closing', 'while-opening']);
  });

  it('步驟失敗時原樣拋出失敗，暫存的採納不交付，之後的採納立即交付', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    const failure = new Error('generation did not close');
    await expect(
      holdAdoptionsDuring(feed, async () => {
        feed.note(adoption('held'));
        await Promise.resolve();
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(listener.cids).toEqual([]);
    feed.note(adoption('later'));
    expect(listener.cids).toEqual(['later']);
  });
});

describe('createCheckpointAdoptionFeed：非同步監聽器', () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => void rejections.push(reason);
  afterEach(() => {
    process.off('unhandledRejection', onRejection);
    rejections.length = 0;
  });

  it('監聽器回傳的 promise 被拒絕時不產生未處理的拒絕，其他監聽器照常收到', async () => {
    process.on('unhandledRejection', onRejection);
    const feed = createCheckpointAdoptionFeed();
    feed.subscribe(() => Promise.reject(new Error('async listener failure')));
    feed.subscribe(async () => {
      await Promise.resolve();
      throw new Error('late async listener failure');
    });
    const listener = collect(feed);
    feed.note(adoption('a'));
    expect(listener.cids).toEqual(['a']);
    // unhandledRejection 在 microtask 佇列清空後的下一個 macrotask 才回報。
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(rejections).toEqual([]);
  });
});

describe('createCheckpointAdoptionFeed：監聽器註冊', () => {
  it('每個監聽器在註冊後的下一個 microtask 收到最近一次已交付的採納，不論註冊順序與數量', async () => {
    const feed = createCheckpointAdoptionFeed();
    feed.note(adoption('a'));
    feed.note(adoption('b'));
    const one = collect(feed);
    const two = collect(feed);
    expect(one.cids).toEqual([]);
    await microtasks();
    expect(one.cids).toEqual(['b']);
    expect(two.cids).toEqual(['b']);
    const three = collect(feed);
    await microtasks();
    expect(three.cids).toEqual(['b']);
    feed.note(adoption('c'));
    expect([one.cids, two.cids, three.cids]).toEqual([
      ['b', 'c'],
      ['b', 'c'],
      ['b', 'c'],
    ]);
  });

  it('還沒有任何採納時註冊的監聽器沒有補交', async () => {
    const feed = createCheckpointAdoptionFeed();
    const listener = collect(feed);
    await microtasks();
    expect(listener.cids).toEqual([]);
  });

  it('補交送達前退訂的監聽器收不到，其他監聽器照常收到', async () => {
    const feed = createCheckpointAdoptionFeed();
    feed.note(adoption('a'));
    const withdrawn = collect(feed);
    withdrawn.unsub();
    const kept = collect(feed);
    await microtasks();
    expect(withdrawn.cids).toEqual([]);
    expect(kept.cids).toEqual(['a']);
    feed.note(adoption('b'));
    expect(withdrawn.cids).toEqual([]);
    expect(kept.cids).toEqual(['a', 'b']);
  });

  it('補交送達前就有新的採納時，先補交再交付新的一次，各一次', async () => {
    const feed = createCheckpointAdoptionFeed();
    feed.note(adoption('a'));
    const listener = collect(feed);
    feed.note(adoption('b'));
    expect(listener.cids).toEqual(['a', 'b']);
    await microtasks();
    expect(listener.cids).toEqual(['a', 'b']);
  });

  it('開啟期間註冊的監聽器先收到開啟前的最近一次採納，開啟成功後再收到暫存的採納', async () => {
    const feed = createCheckpointAdoptionFeed();
    feed.note(adoption('before'));
    feed.beginOpening();
    feed.note(adoption('held'));
    const listener = collect(feed);
    await microtasks();
    expect(listener.cids).toEqual(['before']);
    await complete(feed, adoption('held'));
    expect(listener.cids).toEqual(['before', 'held']);
  });

  it('監聽器在交付途中註冊新的監聽器時，新的監聽器只經由註冊後的補交收到這一次', async () => {
    const feed = createCheckpointAdoptionFeed();
    const late: string[] = [];
    let registered = false;
    feed.subscribe(() => {
      if (registered) return;
      registered = true;
      feed.subscribe(({ cid }) => late.push(cid));
    });
    feed.note(adoption('a'));
    // 交付途中註冊的監聽器不在這一輪的名單內。
    expect(late).toEqual([]);
    await microtasks();
    expect(late).toEqual(['a']);
  });

  it('監聽器在交付途中退訂另一個監聽器時，被退訂者收不到這一次', () => {
    const feed = createCheckpointAdoptionFeed();
    const second: string[] = [];
    let unsubSecond = (): void => undefined;
    feed.subscribe(() => unsubSecond());
    unsubSecond = feed.subscribe(({ cid }) => second.push(cid));
    feed.note(adoption('a'));
    expect(second).toEqual([]);
  });
});
