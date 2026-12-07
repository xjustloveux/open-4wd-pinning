/**
 * 事件解碼層（log 值 → LedgerEvent）：①shape 閘——BaseEvent 四欄型別檢查、非
 * plain object 拒收（下游 fold／驗章的前置防線，malformed 條目在此止步）；
 * ②⭐bigint 歸一——dag-cbor 對安全範圍內的 bigint 編碼為一般 CBOR 整數、解碼回
 * number（超範圍才回 bigint）＝金額欄位過 log 往返會**靜默變型**，已知貨幣欄位
 * 安全整數一律歸一回 bigint（簽章 digest 不受影響：bigint 5n 與 number 5 編碼同 bytes）；
 * ugc-upload 的 metadata.fingerprint 量化欄位同理還原（與 checkpoint 還原共用規約）。
 */
import type { LedgerEvent } from '@open4wd/interfaces';
import { asBigIntIfSafeInteger, reviveFingerprint } from '../ugc-fork/fingerprint-wire';

/**
 * 已知貨幣欄位的 bigint 歸一（新事件型別若含金額，於此登記）。只轉安全整數、其餘原值保留：
 * 非整數或超出安全範圍的金額不在解碼層丟例外，交給 fold 守門的事件 schema 判為不套用。
 */
function normalizeAmounts(event: Record<string, unknown>): void {
  if (event['type'] === 'ugc-maintenance' && typeof event['burnAmount'] === 'number')
    event['burnAmount'] = asBigIntIfSafeInteger(event['burnAmount']);
  if (
    (event['type'] === 'slot-purchase' || event['type'] === 'ugc-sponsor-burn') &&
    typeof event['amount'] === 'number'
  )
    event['amount'] = asBigIntIfSafeInteger(event['amount']);
}

/**
 * ugc-upload 指紋歸一：量化欄位轉回 bigint，fold 的 fork 差異計算與 live 指紋比對才與
 * 本機 bigint 形同型。只轉安全整數、其餘原值保留——解碼層不丟例外，畸形值交給 schema 與
 * fork 檢查判拒（整筆回 null 會讓解碼層承擔深層 schema 判定，與本檔只驗共同底座的分工不符）。
 */
function normalizeUploadFingerprint(event: Record<string, unknown>): void {
  const metadata = event['metadata'];
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return;
  const fingerprint = (metadata as Record<string, unknown>)['fingerprint'];
  if (typeof fingerprint !== 'object' || fingerprint === null || Array.isArray(fingerprint)) return;
  event['metadata'] = {
    ...metadata,
    fingerprint: reviveFingerprint(fingerprint as Record<string, unknown>, asBigIntIfSafeInteger),
  };
}

function isUint8Array(value: unknown): value is Uint8Array {
  // 跨 realm（jsdom×cborg Buffer 快路徑）下 instanceof 不可靠——以結構判定
  return (
    value instanceof Uint8Array ||
    (typeof value === 'object' &&
      value !== null &&
      ArrayBuffer.isView(value) &&
      !(value instanceof DataView))
  );
}

/**
 * log 條目值 → LedgerEvent；shape 不符回 null（呼叫端跳過該條目）。
 * 僅驗 BaseEvent 共同底座——事件型別專屬深層 schema 隨各業務模組收件細則。
 */
export function decodeLedgerEvent(value: unknown): LedgerEvent | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record['type'] !== 'string' || record['type'].length === 0) return null;
  if (typeof record['timestamp'] !== 'number' || !Number.isFinite(record['timestamp'])) return null;
  if (typeof record['peerId'] !== 'string' || record['peerId'].length === 0) return null;
  if (!isUint8Array(record['signature'])) return null;
  normalizeAmounts(record);
  if (record['type'] === 'ugc-upload') normalizeUploadFingerprint(record);
  return record as unknown as LedgerEvent;
}
