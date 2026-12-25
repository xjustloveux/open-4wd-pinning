import type { PinRecord } from './cluster-client';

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
