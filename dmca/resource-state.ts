/**
 * DMCA notice 的資源狀態：由案卷各筆作品 pin 的狀態算出內容 CID 與案件層級的狀態，以及恢復中 pin
 * 的重試間隔。
 *
 * 法律狀態（案件 status）與資源狀態分開：解除法律阻擋只取決於案卷存檔，re-pin 逐筆進行並記錄
 * 結果。恢復中的 pin 依 {@link dmcaRestoreRetryDelayMs} 的退避間隔重試，沒有次數上限。
 */
import type {
  DmcaCidResource,
  DmcaCidResourceStatus,
  DmcaResourceAvailability,
  DmcaWithdrawnPin,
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
 * 把各項的資源狀態彙總成可用性（規則見 {@link DmcaResourceAvailability}）。
 *
 * @param statuses 各項的狀態；至少一個。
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
 * 案卷記下的全部作品 pin，依 `affectedCIDs` 與各內容內的順序。
 *
 * @param record 案卷。
 */
export function pinsOf(
  record: Pick<NoticeRecord, 'affectedCIDs' | 'pinsByContent'>,
): DmcaWithdrawnPin[] {
  return record.affectedCIDs.flatMap((content) => record.pinsByContent?.[content] ?? []);
}

/**
 * 案卷記下的作品 pin 的上傳者，不重複。
 *
 * @param record 案卷。
 */
export function uploadersOf(
  record: Pick<NoticeRecord, 'affectedCIDs' | 'pinsByContent'>,
): string[] {
  return [...new Set(pinsOf(record).flatMap((pin) => pin.uploader ?? []))];
}

/** 內容 CID 的狀態由它的各筆 pin 依這個順序取第一個出現的狀態。 */
const CONTENT_STATUS_ORDER: readonly DmcaCidResourceStatus[] = [
  'withdrawn',
  'restoring',
  'restored',
  'absent',
  'unrestorable',
];

/**
 * 由同一份內容的各筆 pin 算出內容的資源狀態：狀態取 {@link CONTENT_STATUS_ORDER} 中第一個出現的，
 * 重試原因、結果與最早的下一次嘗試時刻取自該狀態的 pin，時刻與嘗試次數取全部 pin 的最大值。
 *
 * @param pins 至少一筆。
 */
export function contentResourceOf(pins: readonly DmcaWithdrawnPin[]): DmcaCidResource {
  const resources = pins.map((pin) => pin.resource);
  const status = CONTENT_STATUS_ORDER.find((candidate) =>
    resources.some((resource) => resource.status === candidate),
  )!;
  const [lead] = resources
    .filter((resource) => resource.status === status)
    .sort((left, right) => (left.nextAttemptAt ?? 0) - (right.nextAttemptAt ?? 0));
  return {
    ...lead!,
    updatedAt: Math.max(...resources.map((resource) => resource.updatedAt)),
    statusChangedAt: Math.max(...resources.map((resource) => resource.statusChangedAt)),
    restoreAttempts: Math.max(...resources.map((resource) => resource.restoreAttempts)),
  };
}

/** 沒有任何 pin 的內容的資源狀態：解除法律阻擋之後為 `unrestorable`，其餘時候為 `withdrawn`。 */
function emptyContentResource(
  record: Pick<NoticeRecord, 'status' | 'processedAt' | 'legalStateChangedAt'>,
): DmcaCidResource {
  const at = record.processedAt ?? record.legalStateChangedAt;
  const moments = { updatedAt: at, statusChangedAt: at, restoreAttempts: 0 };
  return record.status === 'restored_after_counter'
    ? { status: 'unrestorable', ...moments, outcome: 'pin-metadata-missing' }
    : { status: 'withdrawn', ...moments };
}

type ResourceFields = Pick<
  NoticeRecord,
  'affectedCIDs' | 'pinsByContent' | 'status' | 'processedAt' | 'legalStateChangedAt'
>;

/**
 * 案卷各內容 CID 的資源狀態，由它們的 pin 算出；案卷沒有資源狀態（下架開始之前、反通知）時為空
 * 物件。
 *
 * @param record 案卷。
 */
export function resourceByCidOf(record: ResourceFields): Record<string, DmcaCidResource> {
  const { pinsByContent } = record;
  if (pinsByContent === undefined) return {};
  return Object.fromEntries(
    record.affectedCIDs.map((content) => {
      const pins = pinsByContent[content] ?? [];
      return [content, pins.length === 0 ? emptyContentResource(record) : contentResourceOf(pins)];
    }),
  );
}

/**
 * 案卷的資源可用性，由每一筆作品 pin 與沒有任何 pin 的內容彙總；案卷沒有資源狀態（下架開始之前、
 * 反通知）時為 undefined。
 *
 * @param record 案卷。
 */
export function resourceAvailabilityOf(
  record: ResourceFields,
): DmcaResourceAvailability | undefined {
  const { pinsByContent } = record;
  if (pinsByContent === undefined || record.affectedCIDs.length === 0) return undefined;
  return aggregateResourceAvailability(
    record.affectedCIDs.flatMap((content) => {
      const pins = pinsByContent[content] ?? [];
      return pins.length === 0
        ? [emptyContentResource(record).status]
        : pins.map((pin) => pin.resource.status);
    }),
  );
}

/**
 * 案卷中恢復中、且最早一次到期的作品 pin 的下一次嘗試時刻。
 *
 * @param record 案卷。
 * @returns 沒有恢復中的 pin 時為 undefined。
 */
export function nextRestoreAttemptAt(
  record: Pick<NoticeRecord, 'affectedCIDs' | 'pinsByContent'>,
): number | undefined {
  let earliest: number | undefined;
  for (const { resource } of pinsOf(record)) {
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
