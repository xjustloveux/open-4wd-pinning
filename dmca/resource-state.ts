/**
 * DMCA notice 的資源狀態：由案卷各筆作品 pin 的狀態算出內容 CID 與案件層級的狀態，以及恢復中 pin
 * 的重試間隔。
 *
 * 法律狀態（案件 status）與資源狀態分開：解除法律阻擋只取決於案卷存檔，re-pin 逐筆進行並記錄
 * 結果。恢復中的 pin 依 {@link dmcaRestoreRetryDelayMs} 的退避間隔重試，沒有次數上限。
 */
import { isBlockingTakedown } from './takedown-set';
import type {
  DmcaCidResource,
  DmcaCidResourceStatus,
  DmcaPinMetadata,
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

/** 資源狀態是否等待下一次恢復嘗試：`restoring`，或 `restored` 而還有請求者在等待。 */
export function isRestoreDue(resource: DmcaCidResource): boolean {
  return resource.status === 'restoring' || resource.nextAttemptAt !== undefined;
}

/**
 * 案卷的一筆 pin 之後還要放回的請求者：作品已恢復保存時為等待配額的請求者，其餘為保存的全部請求者。
 *
 * @param pin 案卷記下的作品 pin。
 */
export function requestersToRestore(pin: DmcaWithdrawnPin): readonly string[] {
  return pin.waiting ?? pin.metadata?.signers ?? [];
}

/** 案卷的一筆 pin 是否還沒有結果：下架中，或等待下一次恢復嘗試，且請求沒有全部取消。 */
function isUnsettledPin({ cancelled, resource }: DmcaWithdrawnPin): boolean {
  return cancelled !== true && (resource.status === 'withdrawn' || isRestoreDue(resource));
}

/**
 * 案卷中一個作品 CID 還沒有結果的 pin。案件的下架在進行或已完成、或法律阻擋已解除時才有；其餘狀態的
 * 案件不恢復 pin，為 undefined。
 *
 * @param record 案卷。
 * @param cid 作品 CID。
 */
export function unsettledPinOf(record: NoticeRecord, cid: string): DmcaWithdrawnPin | undefined {
  if (!isBlockingTakedown(record) && record.status !== 'restored_after_counter') return undefined;
  return pinsOf(record).find((pin) => pin.cid === cid && isUnsettledPin(pin));
}

/** 保存的 pin metadata，請求者換成 `signers`；沒有請求者時省略該欄。 */
export function withRequesters(metadata: DmcaPinMetadata, signers: string[]): DmcaPinMetadata {
  const fields = { ...metadata };
  delete fields.signers;
  return signers.length === 0 ? fields : { ...fields, signers };
}

/**
 * 從一筆還沒有結果的 pin 移除取消的請求者。`source` 為 `api` 而沒有剩下的請求者，或取消整件時，這筆
 * pin 標為 `cancelled`：恢復中的轉為 `unrestorable`（`requests-cancelled`），下架中的在解除法律阻擋時
 * 才轉。作品已恢復保存、只有請求者在等待的，移除後沒有人在等待時即為終態。
 *
 * @param pin 還沒有結果的 pin。
 * @param signer 取消的請求者；undefined 表示取消整件。
 * @param now 處理時刻。
 * @returns 移除後的 pin；請求者不在這筆 pin 裡時為同一個物件。
 */
export function withoutRequester(
  pin: DmcaWithdrawnPin,
  signer: string | undefined,
  now: number,
): DmcaWithdrawnPin {
  const saved = pin.metadata?.signers ?? [];
  if (signer !== undefined && !saved.includes(signer)) return pin;
  const keep = (signers: readonly string[]): string[] =>
    signer === undefined ? [] : signers.filter((other) => other !== signer);
  const { metadata, waiting, resource, ...rest } = pin;
  const signers = keep(saved);
  const next: DmcaWithdrawnPin = {
    ...rest,
    ...(metadata === undefined ? {} : { metadata: withRequesters(metadata, signers) }),
    resource,
  };
  if (waiting !== undefined) {
    const left = keep(waiting);
    if (left.length > 0) return { ...next, waiting: left };
    const settled = { ...resource, updatedAt: now };
    delete settled.nextAttemptAt;
    delete settled.retryReason;
    return { ...next, resource: settled };
  }
  if (signer !== undefined && (signers.length > 0 || metadata?.source === 'auto')) return next;
  return {
    ...next,
    cancelled: true,
    resource: resource.status === 'restoring' ? cancelledResource(resource, now) : resource,
  };
}

/** 請求全部取消、不恢復的 pin 的資源狀態。 */
export function cancelledResource(previous: DmcaCidResource, now: number): DmcaCidResource {
  return {
    status: 'unrestorable',
    updatedAt: now,
    statusChangedAt: now,
    restoreAttempts: previous.restoreAttempts,
    outcome: 'requests-cancelled',
  };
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
  const dueAt = (resource: DmcaCidResource): number =>
    isRestoreDue(resource) ? (resource.nextAttemptAt ?? 0) : Number.MAX_SAFE_INTEGER;
  const status = CONTENT_STATUS_ORDER.find((candidate) =>
    resources.some((resource) => resource.status === candidate),
  )!;
  const [lead] = resources
    .filter((resource) => resource.status === status)
    .sort((left, right) => dueAt(left) - dueAt(right));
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
 * 案卷中等待恢復嘗試（{@link isRestoreDue}）的作品 pin 最早的下一次嘗試時刻。
 *
 * @param record 案卷。
 * @returns 沒有等待恢復嘗試的 pin 時為 undefined。
 */
export function nextRestoreAttemptAt(
  record: Pick<NoticeRecord, 'affectedCIDs' | 'pinsByContent'>,
): number | undefined {
  let earliest: number | undefined;
  for (const { resource } of pinsOf(record)) {
    if (!isRestoreDue(resource)) continue;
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
