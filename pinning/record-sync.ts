import { unpinIfPinned, type ClusterClient, type PinRecord } from './cluster-client';
import type { UnfinishedPinSink } from './unfinished-pins';

/**
 * Cluster 寫入的結果不明（逾時或回錯誤）時，讀出 Cluster 上的記錄並讓配額帳與它一致：記錄不存在時移除
 * 帳目，存在時換成記錄的請求者。讀不到時記警告，配額帳不動。呼叫端持有這個 CID 的記錄變更權。
 *
 * @param deps Cluster 的單筆查詢與配額帳。
 * @param cid 要同步的 CID。
 */
export async function syncRecordAccounting(
  deps: {
    readonly cluster: { get(cid: string): Promise<PinRecord | undefined> };
    readonly quota: { updateRecord(record: PinRecord): void; recordUnpin(cid: string): void };
  },
  cid: string,
): Promise<void> {
  let record: PinRecord | undefined;
  try {
    record = await deps.cluster.get(cid);
  } catch (error) {
    console.warn(`[pinning/record-sync] 讀取 Cluster 記錄失敗，配額帳沒有同步：${cid}`, error);
    return;
  }
  if (record === undefined) deps.quota.recordUnpin(cid);
  else deps.quota.updateRecord(record);
}

/**
 * 讀出 Cluster 上的記錄，並讓已入帳的帳目與它一致：沒有記錄時移除帳目，有通過確認的記錄時換成記錄的
 * 請求者。寫入已生效而回應與之後的讀取都失敗時，帳目與記錄的請求者不同，由下一次處理這個 CID 的請求在
 * 這裡對齊。對齊與重建相同，依記錄入帳而不判定上限。
 *
 * 有進行中的保留時帳目不動，由那次 pin 處理；沒有入帳的 CID 與等待確認的記錄都不入帳。呼叫端持有這個
 * CID 的記錄變更權。
 *
 * @param deps Cluster 的單筆查詢與配額帳。
 * @param cid 要讀的 CID。
 * @returns Cluster 上的記錄；沒有時為 undefined。
 * @throws 讀不到 Cluster 時的錯誤，帳目不動。
 */
export async function readRecordInSync(
  deps: {
    readonly cluster: { get(cid: string): Promise<PinRecord | undefined> };
    readonly quota: {
      hasPin(cid: string): boolean;
      hasReservation(cid: string): boolean;
      recordUnpin(cid: string): void;
      updateRecord(record: PinRecord): void;
    };
  },
  cid: string,
): Promise<PinRecord | undefined> {
  const record = await deps.cluster.get(cid);
  if (deps.quota.hasPin(cid) && !deps.quota.hasReservation(cid)) {
    if (record === undefined) deps.quota.recordUnpin(cid);
    else if (record.meta.unconfirmed !== true) deps.quota.updateRecord(record);
  }
  return record;
}

/**
 * 處理一次沒有完成的 pin：Cluster 寫入逾時或失敗，或寫入之後沒有通過確認。寫入前已有的記錄照樣保留，
 * 讓配額帳與它一致；這次新建的記錄取消並移除帳目，進行中的配額帳重建因此不載入它。取消失敗時記警告、
 * 登記到 `unfinished` 由背景重試，配額帳不動。呼叫端持有這個 CID 的記錄變更權與保留，寫入前沒有記錄的
 * CID 在這段期間只有這次的寫入。
 *
 * @param deps Cluster 的單筆查詢、取消、配額帳與沒有完成的 pin 的登記。
 * @param cid 沒有完成的 pin。
 * @param hadRecord 寫入前 Cluster 是否已有通過確認、要保留的記錄。
 */
export async function settleFailedPin(
  deps: Parameters<typeof syncRecordAccounting>[0] & {
    readonly cluster: Pick<ClusterClient, 'unpin'>;
    readonly unfinished: UnfinishedPinSink;
  },
  cid: string,
  hadRecord: boolean,
): Promise<void> {
  if (hadRecord) {
    await syncRecordAccounting(deps, cid);
    return;
  }
  try {
    await unpinIfPinned(deps.cluster, cid);
  } catch (error) {
    console.warn(`[pinning/record-sync] 取消沒有完成的 pin 失敗：${cid}`, error);
    deps.unfinished.track(cid);
    return;
  }
  deps.quota.recordUnpin(cid);
}
