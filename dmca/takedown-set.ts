/**
 * DMCA 拒絕集：下架期間的內容 CID，成員為各案件的 affectedCIDs。一件作品是否在下架期間以它的內容
 * CID 查詢。服務為單一副本，集合放在記憶體，啟動時由案卷 store 重建。
 *
 * 每個 CID 記下擋住它的 notice 案號；只要還有一張案件在擋，CID 就留在集合內。notice 處於
 * {@link TAKEDOWN_BLOCKING_STATUSES} 的狀態時擋住它的全部 affectedCIDs：`received` 表示下架已開始
 * （或由下架重試接手）、unpin 進行中或待重試，`taken_down` 表示下架完成、案件仍在下架狀態（含訴訟
 * 保留）。反通知不擋任何 CID。DMCA 服務加入 CID 時案卷已存成擋住的狀態，解除排在案卷存檔成功
 * 之後。
 */
import type { DmcaNoticeStatus, NoticeRecord } from './types';

/** notice 擋住 pin 的狀態。 */
export const TAKEDOWN_BLOCKING_STATUSES: ReadonlySet<DmcaNoticeStatus> = new Set([
  'received',
  'taken_down',
]);

/**
 * 判斷案卷是否擋住它的 affectedCIDs。
 *
 * @param record 案卷。
 * @returns notice 且狀態屬於 {@link TAKEDOWN_BLOCKING_STATUSES} 時為 true。
 */
export function isBlockingTakedown(record: Pick<NoticeRecord, 'type' | 'status'>): boolean {
  return record.type === 'notice' && TAKEDOWN_BLOCKING_STATUSES.has(record.status);
}

/** 下架期間的內容 CID 集合；同步可讀，供 pin 流程、reconcile 與 UGC 讀取路徑查詢。 */
export class DmcaTakedownSet {
  /** 內容 CID → 擋住它的 notice 案號。 */
  private readonly noticesByCid = new Map<string, Set<string>>();

  /** 內容 CID 是否在下架期間。 */
  isTakenDown(cid: string): boolean {
    return this.noticesByCid.has(cid);
  }

  /** 目前下架期間的全部內容 CID。 */
  takenDownCids(): string[] {
    return [...this.noticesByCid.keys()];
  }

  /**
   * 記下一張 notice 擋住的 CID；重複記同一張是無動作。
   *
   * @param noticeId notice 案號。
   * @param cids 它的 affectedCIDs。
   */
  block(noticeId: string, cids: readonly string[]): void {
    for (const cid of cids) {
      const notices = this.noticesByCid.get(cid) ?? new Set<string>();
      notices.add(noticeId);
      this.noticesByCid.set(cid, notices);
    }
  }

  /**
   * 解除一張 notice 對 CID 的阻擋；CID 只在沒有其他 notice 擋住時移出集合。
   *
   * @param noticeId notice 案號。
   * @param cids 它的 affectedCIDs。
   */
  unblock(noticeId: string, cids: readonly string[]): void {
    for (const cid of cids) {
      const notices = this.noticesByCid.get(cid);
      if (notices === undefined) continue;
      notices.delete(noticeId);
      if (notices.size === 0) this.noticesByCid.delete(cid);
    }
  }

  /**
   * CID 是否被指定 notice 以外的案件擋住。
   *
   * @param noticeId 不計入的 notice 案號。
   * @param cid CID。
   */
  isBlockedByOthers(noticeId: string, cid: string): boolean {
    const notices = this.noticesByCid.get(cid);
    if (notices === undefined) return false;
    for (const id of notices) if (id !== noticeId) return true;
    return false;
  }

  /**
   * 擋住 CID 的 notice 案號。
   *
   * @param cid CID。
   * @returns CID 不在集合內時為空陣列。
   */
  blockersOf(cid: string): string[] {
    return [...(this.noticesByCid.get(cid) ?? [])];
  }

  /**
   * 以全部案卷重建集合：只採計擋住 pin 的 notice（見 {@link isBlockingTakedown}）。
   *
   * @param records 案卷 store 的全部案卷。
   */
  replaceAll(records: Iterable<NoticeRecord>): void {
    this.noticesByCid.clear();
    for (const record of records) {
      if (isBlockingTakedown(record)) this.block(record._id, record.affectedCIDs);
    }
  }
}
