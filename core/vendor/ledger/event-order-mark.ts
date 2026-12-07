/**
 * 事件在 (時戳, 事件鍵) 全序中的位置，供「同一個鍵只留一筆」的 reducer 做時序守門：新事件的位置
 * 嚴格大於現有紀錄的位置才取代。事件鍵＝appliedEventKeyOf（fold 去重鍵，等長小寫十六進位），
 * 時戳相同時以事件鍵決勝，所以兩筆不同事件之間的先後只由事件內容決定，與套用順序無關。
 */
import type { Timestamp } from '@open4wd/interfaces';
import { Protocol } from '@open4wd/system-constants';
import { appliedEventKeyOf } from './applied-event-keys';

/** 事件在 (時戳, 事件鍵) 全序中的位置。 */
export interface EventOrderMark {
  readonly at: Timestamp;
  readonly eventKey: string;
}

const EVENT_ORDER_KEY_PATTERN = new RegExp(
  `^[0-9a-f]{${Protocol.ledger.LEDGER_FOLD_EVENT_KEY_BYTES * 2}}$`,
);

/** (時戳, 事件鍵) 全序比較：先比時戳，相同時比事件鍵（等長小寫十六進位，字串序即位元組序）。 */
export function compareEventOrderMarks(left: EventOrderMark, right: EventOrderMark): number {
  if (left.at !== right.at) return left.at < right.at ? -1 : 1;
  if (left.eventKey === right.eventKey) return 0;
  return left.eventKey < right.eventKey ? -1 : 1;
}

/** 事件的全序位置；事件無法以 dag-cbor 編碼時回 null（呼叫端以 no-op 處理）。 */
export function eventOrderMarkOf(event: { readonly timestamp: Timestamp }): EventOrderMark | null {
  const eventKey = appliedEventKeyOf(event);
  return eventKey === null ? null : { at: event.timestamp, eventKey };
}

/** 狀態解碼用：時戳欄位須為非負安全整數。 */
export function isEventOrderTimestamp(value: unknown): value is Timestamp {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 狀態解碼用：事件鍵欄位須為 LEDGER_FOLD_EVENT_KEY_BYTES bytes 的小寫十六進位字串。 */
export function isEventOrderKey(value: unknown): value is string {
  return typeof value === 'string' && EVENT_ORDER_KEY_PATTERN.test(value);
}
