/**
 * 檢查點採納通知的派送——檢查點庫的 `setLatest` 是本機最新檢查點唯一的寫入點（遠端定稿公告的
 * 採納、以簽章鏈啟動，以及重新啟動到較新一代都經過它）；本模組決定每一次採納何時交給監聽器。
 *
 * 規則：
 * - 帳本世代開啟期間發生的採納一律暫存。開啟期間從 `beginOpening` 起算：首次啟動時是開帳本之前，
 *   重新啟動到較新一代時是關閉上一個世代之前——上一個世代關閉途中的採納同樣暫存。
 * - 世代開啟成功後依發生順序交付暫存的採納，再以帳本當時的最新檢查點補通知一次。補通知涵蓋兩種
 *   情形：本機已有最新檢查點而這個行程還沒有通知過；以及最新檢查點不在暫存之內。最新檢查點在
 *   暫存之內時不另外補通知。讀取最新檢查點的途中又有採納時重讀，直到一次讀取期間沒有新的採納
 *   為止，所以補通知的檢查點不會比暫存的任何一筆舊；讀取失敗時只交付暫存的採納。
 * - 世代開啟失敗時暫存的採納全部捨棄、不交付；它們已落在檢查點庫，下一次成功開啟時由補通知交付
 *   最新的一代。
 * - 世代開啟完成之後的採納立即交付。
 * - cid 與最近一次已交付的採納相同的通知略過：每一代對每個監聽器至多通知一次。交付只代表通知
 *   送達，不代表監聽器處理成功；需要重試的監聽器自行負責。
 * - 每個監聽器在註冊後的下一個 microtask 收到「目前最近一次已交付的採納」（還沒有任何採納時沒有
 *   這一步），之後收到其後的每一次採納。監聽器數量與註冊順序不影響彼此收到的內容；在補交送達前
 *   退訂的監聽器收不到，也不影響其他監聽器。
 * - 監聽器同步丟出的例外，以及它回傳的 promise 的拒絕，都在這裡接住：不影響其他監聽器，不回頭
 *   影響檢查點庫的寫入，也不成為未處理的 promise 拒絕。
 */
import type { CheckpointStore, LedgerCheckpoint } from '../core';

type CheckpointCid = Parameters<CheckpointStore['setLatest']>[0];

/** 回報節點採納的持久檢查點指標與已解碼檢查點。 */
export interface CheckpointAdoption {
  readonly cid: CheckpointCid;
  readonly checkpoint: LedgerCheckpoint;
}

/** 移除先前註冊的檢查點採納監聽器。 */
export type Unsub = () => void;

/** 檢查點採納的監聽器；回傳值不使用，回傳 promise 時它的拒絕由派送器接住。 */
export type CheckpointAdoptionListener = (adoption: CheckpointAdoption) => void;

/** 檢查點採納通知的派送器。 */
export interface CheckpointAdoptionFeed {
  /** 檢查點庫寫入最新檢查點後呼叫。 */
  note(adoption: CheckpointAdoption): void;
  /** 一個帳本世代開始開啟：其後的採納暫存。已在開啟期間時不改變暫存。 */
  beginOpening(): void;
  /**
   * 世代開啟成功：依序交付暫存的採納，再以帳本的最新檢查點補通知一次。
   *
   * @param readLatest 讀出帳本開啟後的最新檢查點；沒有檢查點時回 null。
   * @returns 交付完成後 resolve；讀取失敗不會讓它 reject。
   */
  completeOpening(readLatest: () => Promise<CheckpointAdoption | null>): Promise<void>;
  /** 世代開啟失敗：捨棄暫存的採納。 */
  abandonOpening(): void;
  /** 註冊監聽器；回傳退訂函式。 */
  subscribe(listener: CheckpointAdoptionListener): Unsub;
}

interface Subscription {
  readonly listener: CheckpointAdoptionListener;
  /** 註冊當下最近一次已交付的採納，尚未補交給這個監聽器時保留在此。 */
  replay: CheckpointAdoption | null;
}

/**
 * 建立檢查點採納通知的派送器。
 *
 * @returns 尚未處於開啟期間、沒有任何監聽器的派送器。
 */
export function createCheckpointAdoptionFeed(): CheckpointAdoptionFeed {
  const subscriptions = new Set<Subscription>();
  let opening = false;
  let held: CheckpointAdoption[] = [];
  /** 開啟期間累計收到的採納數；用來判斷一次讀取期間有沒有新的採納。 */
  let noted = 0;
  let current: CheckpointAdoption | null = null;

  const call = (subscription: Subscription, adoption: CheckpointAdoption): void => {
    try {
      const pending: unknown = subscription.listener(adoption);
      // 非同步監聽器的拒絕在這裡接住，不留成未處理的 promise 拒絕。
      if (pending instanceof Promise) pending.catch(() => undefined);
    } catch {
      // 單一監聽器故障不得影響其他監聽器或帳本提交流程。
    }
  };
  const flushReplay = (subscription: Subscription): void => {
    const replay = subscription.replay;
    subscription.replay = null;
    if (replay !== null) call(subscription, replay);
  };
  const publish = (adoption: CheckpointAdoption): void => {
    if (adoption.cid === current?.cid) return;
    current = adoption;
    for (const subscription of [...subscriptions]) {
      if (!subscriptions.has(subscription)) continue;
      // 註冊時的補交還沒送達：先補交，維持發生順序。
      flushReplay(subscription);
      call(subscription, adoption);
    }
  };

  return {
    note: (adoption) => {
      if (!opening) {
        publish(adoption);
        return;
      }
      noted += 1;
      held.push(adoption);
    },
    beginOpening: () => {
      opening = true;
    },
    completeOpening: async (readLatest) => {
      let latest: CheckpointAdoption | null;
      for (;;) {
        const before = noted;
        try {
          latest = await readLatest();
        } catch {
          // 補通知是旁路；讀不出最新檢查點時只交付開啟期間暫存的採納。
          latest = null;
        }
        // 讀取期間開啟已被放棄：沒有可交付的內容。
        if (!opening) return;
        if (noted === before) break;
      }
      const queued = held;
      opening = false;
      held = [];
      for (const adoption of queued) publish(adoption);
      // 最新檢查點已在暫存之內時不另外補通知；不在其內時它不比任何一筆暫存舊，排在最後。
      if (latest !== null && !queued.some(({ cid }) => cid === latest.cid)) publish(latest);
    },
    abandonOpening: () => {
      opening = false;
      held = [];
    },
    subscribe: (listener) => {
      const subscription: Subscription = { listener, replay: current };
      subscriptions.add(subscription);
      if (subscription.replay !== null)
        queueMicrotask(() => {
          if (subscriptions.has(subscription)) flushReplay(subscription);
        });
      return () => {
        subscriptions.delete(subscription);
      };
    },
  };
}

/**
 * 在暫存採納的狀態下執行一個步驟；步驟失敗時捨棄暫存的採納並把失敗原樣拋出。步驟成功時派送器
 * 仍處於開啟期間，由呼叫端接著完成開啟。
 *
 * @param feed 派送器。
 * @param step 關閉上一個世代或開啟帳本。
 */
export async function holdAdoptionsDuring(
  feed: Pick<CheckpointAdoptionFeed, 'beginOpening' | 'abandonOpening'>,
  step: () => Promise<void>,
): Promise<void> {
  feed.beginOpening();
  try {
    await step();
  } catch (error) {
    feed.abandonOpening();
    throw error;
  }
}
