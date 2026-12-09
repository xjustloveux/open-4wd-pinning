/**
 * DMCA notice 的資源狀態：各 CID 的狀態彙總成案件層級的可用性，以及恢復中 CID 的重試間隔。
 *
 * 法律狀態（案件 status）與資源狀態分開：解除法律阻擋只取決於案卷存檔，re-pin 逐 CID 進行並記錄
 * 結果。恢復中的 CID 依 {@link dmcaRestoreRetryDelayMs} 的退避間隔重試，沒有次數上限。
 */
import type {
  DmcaCidResource,
  DmcaCidResourceStatus,
  DmcaResourceAvailability,
  NoticeRecord,
} from './types';

/** 恢復中 CID 第一次重試前的等待時間（ms）。 */
export const DMCA_RESTORE_RETRY_BASE_MS = 30_000;

/** 恢復中 CID 兩次重試之間的最長等待時間（ms）。 */
export const DMCA_RESTORE_RETRY_MAX_MS = 60 * 60_000;

/** 恢復重試計時器每次等待的最短時間（ms）；已到期的工作在這段時間之後執行。 */
export const DMCA_RESTORE_RETRY_MIN_DELAY_MS = 1_000;

/**
 * 同一原因連續失敗時，每隔這麼多次嘗試記一行摘要（第一次失敗與原因改變時另外各記一行）。
 */
export const DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS = 24;

/**
 * 第 `attempts` 次嘗試沒有完成之後，到下一次嘗試的等待時間：自 {@link DMCA_RESTORE_RETRY_BASE_MS}
 * 起每次加倍，上限 {@link DMCA_RESTORE_RETRY_MAX_MS}。
 *
 * @param attempts 已進行的嘗試次數（至少 1）。
 */
export function dmcaRestoreRetryDelayMs(attempts: number): number {
  return Math.min(
    DMCA_RESTORE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
    DMCA_RESTORE_RETRY_MAX_MS,
  );
}

/**
 * 計時器對準 `at` 時的等待時間，夾在 {@link DMCA_RESTORE_RETRY_MIN_DELAY_MS} 與
 * {@link DMCA_RESTORE_RETRY_MAX_MS} 之間：已到期的時刻等最短時間；遠於上限的時刻（例如系統時間
 * 回撥之後）等上限，到時由案卷重新排程。
 *
 * @param at 目標時刻。
 * @param now 目前時刻。
 */
export function dmcaRestoreTimerDelayMs(at: number, now: number): number {
  return Math.min(Math.max(at - now, DMCA_RESTORE_RETRY_MIN_DELAY_MS), DMCA_RESTORE_RETRY_MAX_MS);
}

/**
 * 同一原因連續失敗的第 `failures` 次是否記一行：第一次，以及每
 * {@link DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS} 次一行摘要。
 *
 * @param failures 同一原因連續失敗的次數（至少 1）。
 */
export function shouldLogRepeatedRestoreFailure(failures: number): boolean {
  return failures === 1 || failures % DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS === 0;
}

/**
 * 把各 CID 的資源狀態彙總成可用性（規則見 {@link DmcaResourceAvailability}）。
 *
 * @param statuses 各 CID 的狀態；至少一個。
 */
export function aggregateResourceAvailability(
  statuses: readonly DmcaCidResourceStatus[],
): DmcaResourceAvailability {
  if (statuses.includes('withdrawn')) return 'withdrawn';
  if (statuses.includes('restoring')) return 'restoring';
  const restored = statuses.filter((status) => status === 'restored').length;
  if (restored === statuses.length) return 'available';
  return restored === 0 ? 'missing' : 'partial';
}

/**
 * 案卷中一個 CID 的資源狀態；案卷沒有記錄這個 CID 時視為 `withdrawn`。
 *
 * @param record 案卷。
 * @param cid 案卷的 affectedCIDs 之一。
 */
export function cidResourceStatusOf(
  record: Pick<NoticeRecord, 'resourceByCid'>,
  cid: string,
): DmcaCidResourceStatus {
  return record.resourceByCid?.[cid]?.status ?? 'withdrawn';
}

/**
 * 案卷的資源可用性；案卷沒有資源狀態（下架開始之前、反通知）時為 undefined。
 *
 * @param record 案卷。
 */
export function resourceAvailabilityOf(
  record: Pick<NoticeRecord, 'affectedCIDs' | 'resourceByCid'>,
): DmcaResourceAvailability | undefined {
  if (record.resourceByCid === undefined || record.affectedCIDs.length === 0) return undefined;
  return aggregateResourceAvailability(
    record.affectedCIDs.map((cid) => cidResourceStatusOf(record, cid)),
  );
}

/**
 * 案卷中恢復中、且最早一次到期的 CID 的下一次嘗試時刻。
 *
 * @param record 案卷。
 * @returns 沒有恢復中的 CID 時為 undefined。
 */
export function nextRestoreAttemptAt(
  record: Pick<NoticeRecord, 'resourceByCid'>,
): number | undefined {
  let earliest: number | undefined;
  for (const resource of Object.values(record.resourceByCid ?? {}) as DmcaCidResource[]) {
    if (resource.status !== 'restoring') continue;
    const at = resource.nextAttemptAt ?? 0;
    if (earliest === undefined || at < earliest) earliest = at;
  }
  return earliest;
}

/** 排程恢復重試用的計時器；回呼回傳的 promise 在這一輪重試處理完時結束，且不會 reject。 */
export interface DmcaRestoreTimer {
  set(callback: () => Promise<void>, delayMs: number): unknown;
  clear(handle: unknown): void;
}

/** 以 `setTimeout` 實作的計時器；計時器不讓行程為它保持存活。 */
export const SYSTEM_RESTORE_TIMER: DmcaRestoreTimer = {
  set(callback, delayMs) {
    const handle = setTimeout(() => {
      void callback();
    }, delayMs);
    handle.unref();
    return handle;
  },
  clear(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};
