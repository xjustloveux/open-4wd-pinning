/**
 * 上傳者收件匣的檢視：由案卷算出單一上傳者可見的案件摘要與明細。兩者只含該上傳者有作品 pin 的內容
 * CID，狀態只由該上傳者自己的 pin 算出，不含其他上傳者的資訊與表單 payload 欄位。
 */
import { aggregateResourceAvailability, contentResourceOf } from './resource-state';
import type {
  DmcaCidResourceStatus,
  DmcaInboxResourceCounts,
  DmcaWithdrawnPin,
  NoticeRecord,
  ProviderDmcaInboxEntry,
  ProviderDmcaInboxSummary,
} from './types';

/** 收件匣的案號與游標格式：ULID 的 Crockford base32 大寫字串。 */
export const INBOX_NOTICE_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;

/** 一份內容與該上傳者對它的作品 pin。 */
interface UploaderContent {
  readonly content: string;
  readonly pins: readonly DmcaWithdrawnPin[];
}

/**
 * 案卷中該上傳者有作品 pin 的內容，依案卷的 `affectedCIDs` 順序。
 *
 * @param record 案卷。
 * @param peerId 上傳者 PeerId。
 * @returns 每份內容與該上傳者對它的 pin（至少一筆）。
 */
export function uploaderContentsOf(
  record: Pick<NoticeRecord, 'affectedCIDs' | 'pinsByContent'>,
  peerId: string,
): UploaderContent[] {
  return record.affectedCIDs
    .map((content) => ({
      content,
      pins: (record.pinsByContent?.[content] ?? []).filter((pin) => pin.uploader === peerId),
    }))
    .filter(({ pins }) => pins.length > 0);
}

/**
 * 該上傳者可見內容最後一次改變的時刻：取案卷的 `legalStateChangedAt` 與 `pins` 各自
 * `statusChangedAt` 中存在的時刻（有限數值）的最大者；一個都沒有時為案卷的 `createdAt`。
 *
 * @param record 案卷。
 * @param pins 屬於該上傳者的作品 pin。
 */
export function inboxUpdatedAtOf(
  record: Pick<NoticeRecord, 'createdAt' | 'legalStateChangedAt'>,
  pins: readonly DmcaWithdrawnPin[],
): number {
  const moments: unknown[] = [
    record.legalStateChangedAt,
    ...pins.map((pin) => pin.resource.statusChangedAt),
  ];
  const present = moments.filter((moment): moment is number => Number.isFinite(moment));
  return present.length === 0 ? record.createdAt : Math.max(...present);
}

interface UploaderView {
  readonly cids: string[];
  readonly statuses: DmcaCidResourceStatus[];
  readonly pins: readonly DmcaWithdrawnPin[];
}

function uploaderViewOf(record: NoticeRecord, peerId: string): UploaderView | undefined {
  if (record.type !== 'notice') return undefined;
  const contents = uploaderContentsOf(record, peerId);
  if (contents.length === 0) return undefined;
  return {
    cids: contents.map(({ content }) => content),
    statuses: contents.map(({ pins }) => contentResourceOf(pins).status),
    pins: contents.flatMap(({ pins }) => pins),
  };
}

function caseFieldsOf(
  record: NoticeRecord,
  view: UploaderView,
): Pick<ProviderDmcaInboxSummary, 'waitingPeriodEndDate' | 'litigationHold' | 'updatedAt'> {
  return {
    ...(record.waitingPeriodEndDate === undefined
      ? {}
      : { waitingPeriodEndDate: record.waitingPeriodEndDate }),
    litigationHold: record.litigationNoticedAt !== undefined,
    updatedAt: inboxUpdatedAtOf(record, view.pins),
  };
}

/**
 * 單一上傳者看到的案件摘要。
 *
 * @param record 案卷。
 * @param peerId 上傳者 PeerId。
 * @returns 案卷不是 notice、或沒有該上傳者的作品 pin 時為 undefined。
 */
export function inboxSummaryOf(
  record: NoticeRecord,
  peerId: string,
): ProviderDmcaInboxSummary | undefined {
  const view = uploaderViewOf(record, peerId);
  if (view === undefined) return undefined;
  const resourceCounts: DmcaInboxResourceCounts = {
    withdrawn: 0,
    restoring: 0,
    restored: 0,
    absent: 0,
    unrestorable: 0,
  };
  for (const status of view.statuses) resourceCounts[status] += 1;
  return {
    noticeId: record._id,
    legalStatus: record.status,
    resourceAvailability: aggregateResourceAvailability(view.statuses),
    cidCount: view.cids.length,
    resourceCounts,
    ...caseFieldsOf(record, view),
  };
}

/**
 * 單一上傳者看到的案件明細。
 *
 * @param record 案卷。
 * @param peerId 上傳者 PeerId。
 * @returns 案卷不是 notice、或沒有該上傳者的作品 pin 時為 undefined。
 */
export function inboxEntryOf(
  record: NoticeRecord,
  peerId: string,
): ProviderDmcaInboxEntry | undefined {
  const view = uploaderViewOf(record, peerId);
  if (view === undefined) return undefined;
  return {
    noticeId: record._id,
    affectedCIDs: view.cids,
    legalStatus: record.status,
    resourceAvailability: aggregateResourceAvailability(view.statuses),
    resourceByCid: Object.fromEntries(view.cids.map((cid, index) => [cid, view.statuses[index]!])),
    ...caseFieldsOf(record, view),
  };
}
