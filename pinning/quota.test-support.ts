/**
 * 配額帳的測試輔助——配額帳一建立是不可用的，要經過一次完成的重建才收件；這裡提供一本已經完成
 * 一次空重建的帳，讓不以重建為主題的測試直接從可用的帳開始。僅供 *.spec.ts 與其他測試輔助使用。
 */
import type { PinRecord } from './cluster-client';
import { QuotaLedger, type QuotaLimits } from './quota';

/**
 * 建立一本可用的配額帳。
 *
 * @param limits 配額上限。
 * @param records 完成重建後逐筆入帳的 pin（沒有逐 block 實量）。
 * @returns 已完成一次空重建、再入帳 `records` 的配額帳。
 */
export function availableQuotaLedger(
  limits: QuotaLimits,
  records: Iterable<PinRecord> = [],
): QuotaLedger {
  const quota = new QuotaLedger(limits);
  quota.completeRebuild(quota.beginRebuild(), []);
  for (const record of records) quota.recordPin(record);
  return quota;
}
