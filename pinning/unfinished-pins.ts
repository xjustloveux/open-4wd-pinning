/**
 * 沒有完成的 pin：寫進 Cluster 之後沒有通過確認、取消又失敗，或服務在確認期間停止而留下的記錄。這些
 * 記錄的 `unconfirmed` 為 true（見 `cluster-client.ts` 的 {@link PinMeta}），請求者沒有收到成功的回應，所以
 * 一律取消；沒有標記的記錄通過過確認，區塊讀不到時照樣保留。
 *
 * 取消以這個 CID 的記錄變更權為準：寫入到確認結束全程持有它，所以取得之後讀到的標記不屬於等待確認中的
 * pin。有進行中保留的 CID 這一輪略過，由那次 pin 自己處理。
 */
import { unpinIfPinned, type ClusterClient, type PinRecord } from './cluster-client';

/** 登記一筆要取消的 pin。 */
export interface UnfinishedPinSink {
  /** 記下一筆沒有完成、還留在 Cluster 上的 pin。 */
  track(cid: string): void;
}

/** 沒有完成的 pin 的登記與取消。 */
export interface UnfinishedPins extends UnfinishedPinSink {
  /** 這個 CID 是否等待取消。 */
  isTracked(cid: string): boolean;
  /**
   * 對每一筆登記各取消一次。不拋出；沒有取消成功的留待下一次。
   *
   * @returns 還等待取消的筆數。
   */
  retry(): Promise<number>;
  /** 每次登記一筆新的 CID 時呼叫。 */
  onTracked(listener: () => void): void;
}

/** {@link createUnfinishedPins} 的相依。 */
export interface UnfinishedPinsDeps {
  readonly cluster: Pick<ClusterClient, 'unpin'> & {
    get(cid: string): Promise<PinRecord | undefined>;
  };
  readonly quota: {
    isAccountingAvailable(): boolean;
    hasPin(cid: string): boolean;
    hasReservation(cid: string): boolean;
    lockCid(cid: string): Promise<() => void>;
    recordUnpin(cid: string): void;
  };
}

/**
 * 建立沒有完成的 pin 的登記；登記只在記憶體，重新啟動後由配額帳重建依標記找回。
 *
 * @param deps Cluster 的單筆查詢與取消，以及配額帳。
 * @returns 登記與取消的入口。
 */
export function createUnfinishedPins(deps: UnfinishedPinsDeps): UnfinishedPins {
  const tracked = new Set<string>();
  const listeners: (() => void)[] = [];

  /** 取消一筆；已取消或不需要取消時移除登記。移除在釋放變更權之前，之後的登記因此不會被它移除。 */
  const discard = async (cid: string): Promise<void> => {
    if (deps.quota.hasReservation(cid)) return;
    const unlock = await deps.quota.lockCid(cid);
    try {
      const record = await deps.cluster.get(cid);
      if (record !== undefined && record.meta.unconfirmed !== true) {
        // 沒有標記：確認通過之後才失敗的寫入，或之後另一次 pin 已完成。已入帳的保留；配額帳不可用時
        // 分不出是哪一種，留待重建之後。
        if (deps.quota.hasPin(cid)) {
          tracked.delete(cid);
          return;
        }
        if (!deps.quota.isAccountingAvailable()) return;
      }
      if (record !== undefined) await unpinIfPinned(deps.cluster, cid);
      deps.quota.recordUnpin(cid);
      tracked.delete(cid);
    } finally {
      unlock();
    }
  };

  return {
    track(cid) {
      if (tracked.has(cid)) return;
      tracked.add(cid);
      for (const listener of listeners) listener();
    },
    isTracked: (cid) => tracked.has(cid),
    async retry() {
      for (const cid of [...tracked]) {
        try {
          await discard(cid);
        } catch (error) {
          console.warn(`[pinning/unfinished-pins] 取消沒有完成的 pin 失敗：${cid}`, error);
        }
      }
      return tracked.size;
    },
    onTracked: (listener) => void listeners.push(listener),
  };
}
