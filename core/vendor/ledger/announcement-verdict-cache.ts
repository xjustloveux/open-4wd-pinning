/**
 * 既有定稿公告的憑證驗證結果，以 log 條目 hash 為鍵（LEDGER-R-076）。公告重送的每一輪要判定本機
 * 保留範圍內同一本體的公告是否可供其他節點採納；條目 hash 由條目內容定址，本體與它前一代的
 * signer set 由本體 CID 決定，所以同一條目的判定結果不變，驗過一次就不必重驗。
 *
 * 只記實際驗過的結果（有效或無效）；無從驗證的條目不記。筆數有上限，滿了先移出最早記入的；
 * 被移出的條目下次遇到時重驗，結果相同。呼叫端每一輪另以 retainOnly 移出已不在保留範圍、或所屬
 * 本體已不在待送出清單的條目。只存在記憶體。
 */
import { LRU_ENTRY_LIMIT } from './orbit-log';

/** 條目 hash 對憑證驗證結果的有界對照。 */
export class AnnouncementVerdictCache {
  /** 筆數上限。 */
  readonly limit: number;
  /** 條目 hash → 憑證是否有效；Map 的插入序即記入的先後。 */
  readonly #verdicts = new Map<string, boolean>();

  constructor(limit: number = LRU_ENTRY_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('announcement verdict limit must be a positive integer');
    this.limit = limit;
  }

  /** 目前記住的筆數。 */
  get size(): number {
    return this.#verdicts.size;
  }

  /** 這筆條目驗過的結果；沒有記錄時為 undefined。 */
  get(entryHash: string): boolean | undefined {
    return this.#verdicts.get(entryHash);
  }

  /** 記下一筆剛驗過的結果；已滿時先移出最早記入的一筆。 */
  record(entryHash: string, valid: boolean): void {
    if (!this.#verdicts.has(entryHash) && this.#verdicts.size >= this.limit) {
      const oldest = this.#verdicts.keys().next();
      if (!oldest.done) this.#verdicts.delete(oldest.value);
    }
    this.#verdicts.set(entryHash, valid);
  }

  /** 只留下指定的條目，其餘移出。 */
  retainOnly(entryHashes: ReadonlySet<string>): void {
    for (const entryHash of this.#verdicts.keys())
      if (!entryHashes.has(entryHash)) this.#verdicts.delete(entryHash);
  }

  /** 全部移出。 */
  clear(): void {
    this.#verdicts.clear();
  }
}
