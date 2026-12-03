/**
 * 已通知事件鍵的有界集合（LEDGER-R-049；issue 001552）。同一個事件被重新建立時條目 CID 不同、
 * 事件內容相同（LEDGER-R-109）；帳本的通知層以事件鍵（ledgerEventKey）辨認它，同一執行期內只通知
 * 一次。集合分成目前與前一個兩個世代：世代隨檢查點錨前進而輪替，重新建立的條目是在檢查點被採納
 * 之後才到，所以鍵要跨過一次錨的前進；再前進一次仍沒有再出現的鍵即移出。每個世代另有筆數上限，
 * 目前世代滿了就提前輪替，總數不超過上限的兩倍。
 *
 * 鍵移出後同一事件再到會再通知一次；集合只存在記憶體，重啟後從空的開始。兩者都只會多通知、不會
 * 漏通知，訂閱者本來就必須冪等。
 */
import { LRU_ENTRY_LIMIT } from './orbit-log';

/** 兩個世代的已通知事件鍵集合。 */
export class NotifiedEventKeyWindow {
  /** 每個世代的筆數上限。 */
  readonly limit: number;
  /** 目前世代：新通知的事件鍵記在這裡。 */
  #current = new Set<string>();
  /** 前一個世代：只供查詢，下一次輪替時整代移出。 */
  #previous = new Set<string>();
  /** 目前世代所屬的檢查點錨（創世為 null）；尚未指定時為 undefined。 */
  #anchor: string | null | undefined = undefined;

  constructor(limit: number = LRU_ENTRY_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('notified event key limit must be a positive integer');
    this.limit = limit;
  }

  /** 兩個世代合計的鍵數。 */
  get size(): number {
    let size = this.#current.size;
    for (const key of this.#previous) if (!this.#current.has(key)) size++;
    return size;
  }

  /** 這個事件鍵是否在目前或前一個世代內。 */
  has(key: string): boolean {
    return this.#current.has(key) || this.#previous.has(key);
  }

  /** 把事件鍵記入目前世代（已在前一個世代的鍵因此留到目前世代）；目前世代已滿時先輪替。 */
  record(key: string): void {
    if (this.#current.has(key)) return;
    if (this.#current.size >= this.limit) this.#rotate();
    this.#current.add(key);
  }

  /** 指定目前的檢查點錨；與上一次指定的不同時輪替世代。第一次指定不輪替。 */
  advance(anchor: string | null): void {
    if (this.#anchor !== undefined && this.#anchor !== anchor) this.#rotate();
    this.#anchor = anchor;
  }

  /** 清空兩個世代並忘記錨。 */
  clear(): void {
    this.#current = new Set();
    this.#previous = new Set();
    this.#anchor = undefined;
  }

  /** 目前世代成為前一個世代，原本的前一個世代移出。 */
  #rotate(): void {
    this.#previous = this.#current;
    this.#current = new Set();
  }
}
