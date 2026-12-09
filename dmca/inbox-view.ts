/**
 * 上傳者收件匣的檢視：由案卷算出單一上傳者可見的案件摘要與明細。兩者只含案卷中屬於該上傳者的
 * CID，不含表單 payload 欄位。
 */
import { aggregateResourceAvailability, cidResourceStatusOf } from './resource-state';
import type {
  DmcaCidResourceStatus,
  DmcaInboxResourceCounts,
  NoticeRecord,
  ProviderDmcaInboxEntry,
  ProviderDmcaInboxSummary,
} from './types';

/** 收件匣的案號與游標格式：ULID 的 Crockford base32 大寫字串。 */
export const INBOX_NOTICE_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;

/**
 * 案卷中屬於該上傳者的 CID，依案卷的 `affectedCIDs` 順序。
 *
 * @param record 案卷。
 * @param peerId 上傳者 PeerId。
 */
export function uploaderCidsOf(
  record: Pick<NoticeRecord, 'affectedCIDs' | 'uploaderByCid'>,
  peerId: string,
): string[] {
  return record.affectedCIDs.filter((cid) => record.uploaderByCid?.[cid] === peerId);
}

/**
 * 該上傳者可見內容最後一次改變的時刻：取案卷的 `legalStateChangedAt` 與 `cids` 各自
 * `statusChangedAt` 中存在的時刻（有限數值）的最大者；一個都沒有時為案卷的 `createdAt`。
 *
 * @param record 案卷。
 * @param cids 屬於該上傳者的 CID。
 */
export function inboxUpdatedAtOf(
  record: Pick<NoticeRecord, 'createdAt' | 'legalStateChangedAt' | 'resourceByCid'>,
  cids: readonly string[],
): number {
  const moments: unknown[] = [
    record.legalStateChangedAt,
    ...cids.map((cid) => record.resourceByCid?.[cid]?.statusChangedAt),
  ];
  const present = moments.filter((moment): moment is number => Number.isFinite(moment));
  return present.length === 0 ? record.createdAt : Math.max(...present);
}

interface UploaderView {
  readonly cids: string[];
  readonly statuses: DmcaCidResourceStatus[];
}

function uploaderViewOf(record: NoticeRecord, peerId: string): UploaderView | undefined {
  if (record.type !== 'notice') return undefined;
  const cids = uploaderCidsOf(record, peerId);
  if (cids.length === 0) return undefined;
  return { cids, statuses: cids.map((cid) => cidResourceStatusOf(record, cid)) };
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
    updatedAt: inboxUpdatedAtOf(record, view.cids),
  };
}

/**
 * 單一上傳者看到的案件摘要。
 *
 * @param record 案卷。
 * @param peerId 上傳者 PeerId。
 * @returns 案卷不是 notice、或沒有屬於該上傳者的 CID 時為 undefined。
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
 * @returns 案卷不是 notice、或沒有屬於該上傳者的 CID 時為 undefined。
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
