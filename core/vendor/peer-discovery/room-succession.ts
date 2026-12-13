/**
 * 房主繼任證明的共用型別與驗證：Gossip 內嵌簽章（nonce 與簽章以 base64url 字串承載）、房主簽署的
 * 繼任名冊、名冊摘要與名冊上的繼任順位。發現表與房間協議共用本檔。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import type { PeerId, Signature, SignedPayload } from '@open4wd/interfaces';
import { Protocol } from '@open4wd/system-constants';
import { lowercaseHex } from '../encoding/bytes';
import { verifySignedPayload } from '../key-manager/signed-payload';
import { parseRoomId, type RoomId } from '../room-identity';

/**
 * Gossip payload 內嵌的簽章 envelope：欄位與 SignedPayload 相同，nonce 與簽章以正規、不補位的
 * base64url 字串表示。
 */
export interface EmbeddedSigned<T> {
  payload: T;
  /** 毫秒 epoch。 */
  timestamp: number;
  signer: PeerId;
  /** 16 位元組 nonce 的 base64url。 */
  nonce: string;
  /** 64 位元組 Ed25519 簽章的 base64url。 */
  signature: string;
}

/** 房主簽署的繼任名冊；名單每次變動都重簽，序號在同一房號與世代內嚴格遞增。 */
export interface RoomSuccessionRosterPayload {
  type: 'room-succession-roster';
  roomId: RoomId;
  /** 名冊簽署者，也就是簽署當時的房主。 */
  hostPeerId: PeerId;
  /** 簽署當時的房主世代：建房為 0，每次繼任加 1。 */
  hostEpoch: number;
  rosterSeq: number;
  /**
   * 移出序號：同一房號與世代內從 0 起算；房主踢人、開賽前取消缺席成員，以及送出離開訊息的成員移出
   * 名單時各加 1，其餘名單變動不變。名冊序號較大的名冊，移出序號不小於序號較小者。
   */
  exclusionSeq: number;
  /** 參賽者依進房順序排列，含房主。 */
  members: PeerId[];
}

/** URL 安全的 base64 字母表。 */
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** 以正規、不補位的 base64url 編碼位元組。 */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = '';
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const block = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    out +=
      BASE64URL_ALPHABET[(block >>> 18) & 63]! +
      BASE64URL_ALPHABET[(block >>> 12) & 63]! +
      BASE64URL_ALPHABET[(block >>> 6) & 63]! +
      BASE64URL_ALPHABET[block & 63]!;
  }
  const rest = bytes.length - index;
  if (rest === 1) {
    const block = bytes[index]! << 16;
    out += BASE64URL_ALPHABET[(block >>> 18) & 63]! + BASE64URL_ALPHABET[(block >>> 12) & 63]!;
  } else if (rest === 2) {
    const block = (bytes[index]! << 16) | (bytes[index + 1]! << 8);
    out +=
      BASE64URL_ALPHABET[(block >>> 18) & 63]! +
      BASE64URL_ALPHABET[(block >>> 12) & 63]! +
      BASE64URL_ALPHABET[(block >>> 6) & 63]!;
  }
  return out;
}

/** 解碼正規、不補位且恰好 length 位元組的 base64url；任何其他表示回傳 null。 */
export function base64UrlToBytes(value: unknown, length: number): Uint8Array | null {
  if (typeof value !== 'string' || value.length !== Math.ceil((length * 4) / 3)) return null;
  const bytes = new Uint8Array(length);
  let buffer = 0;
  let bits = 0;
  let written = 0;
  for (const character of value) {
    const digit = BASE64URL_ALPHABET.indexOf(character);
    if (digit < 0) return null;
    buffer = ((buffer << 6) | digit) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (written >= length) return null;
      bytes[written++] = (buffer >>> bits) & 0xff;
    }
  }
  if (written !== length) return null;
  return bytesToBase64Url(bytes) === value ? bytes : null;
}

/** 字串長度介於 1 與上限之間。 */
function isBoundedString(value: unknown, maxChars: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars;
}

/** 合法的節點身分字串。 */
function isPeerId(value: unknown): value is PeerId {
  return isBoundedString(value, Protocol.security.P2P_MESSAGE_SIGNER_MAX_CHARS);
}

/** 非負安全整數。 */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 純物件（非陣列、非 null）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 物件恰好只有指定的鍵。 */
function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return (
    own.length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

/** 繼任名冊 payload 的封閉 schema：名單 1 至每場人數上限位、不重複且含簽署的房主。 */
export function isRoomSuccessionRosterPayload(
  value: unknown,
): value is RoomSuccessionRosterPayload {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      'type',
      'roomId',
      'hostPeerId',
      'hostEpoch',
      'rosterSeq',
      'exclusionSeq',
      'members',
    ]) ||
    value['type'] !== 'room-succession-roster' ||
    parseRoomId(value['roomId']) === null ||
    !isPeerId(value['hostPeerId']) ||
    !isNonNegativeInteger(value['hostEpoch']) ||
    !isNonNegativeInteger(value['rosterSeq']) ||
    !isNonNegativeInteger(value['exclusionSeq'])
  )
    return false;
  const members = value['members'];
  return (
    Array.isArray(members) &&
    members.length >= 1 &&
    members.length <= Protocol.matchmaking.PLAYERS_PER_RACE_MAX &&
    members.every(isPeerId) &&
    new Set(members).size === members.length &&
    members.includes(value['hostPeerId'])
  );
}

/** 內嵌簽章 envelope 的封閉 schema；payload 由呼叫端提供的判斷式檢查。 */
export function isEmbeddedSigned<T>(
  value: unknown,
  isPayload: (payload: unknown) => payload is T,
): value is EmbeddedSigned<T> {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['payload', 'timestamp', 'signer', 'nonce', 'signature']) &&
    isPayload(value['payload']) &&
    isNonNegativeInteger(value['timestamp']) &&
    isPeerId(value['signer']) &&
    base64UrlToBytes(value['nonce'], Protocol.security.P2P_MESSAGE_NONCE_BYTES) !== null &&
    base64UrlToBytes(value['signature'], Protocol.security.ED25519_SIGNATURE_BYTES) !== null
  );
}

/** 將已簽 envelope 轉為可放進 Gossip payload 的內嵌形式，不重新簽署。 */
export function embedSigned<T>(signed: SignedPayload<T>): EmbeddedSigned<T> {
  return {
    payload: signed.payload,
    timestamp: signed.timestamp,
    signer: signed.signer,
    nonce: bytesToBase64Url(signed.nonce),
    signature: bytesToBase64Url(signed.signature),
  };
}

/**
 * 還原內嵌簽章並驗證簽章（不檢查時效、不收錄 nonce）；編碼不正規或簽章不符回傳 null。
 */
export function verifyEmbeddedSigned<T>(embedded: EmbeddedSigned<T>): SignedPayload<T> | null {
  const nonce = base64UrlToBytes(embedded.nonce, Protocol.security.P2P_MESSAGE_NONCE_BYTES);
  const signature = base64UrlToBytes(embedded.signature, Protocol.security.ED25519_SIGNATURE_BYTES);
  if (nonce === null || signature === null) return null;
  const signed: SignedPayload<T> = {
    payload: embedded.payload,
    timestamp: embedded.timestamp,
    nonce,
    signer: embedded.signer,
    signature: signature as Signature,
  };
  try {
    return verifySignedPayload(signed) ? signed : null;
  } catch {
    return null;
  }
}

/** 名冊內容摘要：payload 的 dag-cbor 編碼取 SHA-256，以小寫十六進位表示。 */
export function rosterDigest(payload: RoomSuccessionRosterPayload): string {
  const encoded = dagCbor.encode(payload);
  return lowercaseHex(
    sha256(new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength)),
  );
}

/**
 * 名冊上排在 predecessor 之後第 rank 位的成員（循環序，rank 從 1 起算）；predecessor 不在名冊或
 * rank 不在 1 到名冊人數減一之間時回傳 null。
 */
export function successorAt(
  members: readonly PeerId[],
  predecessor: PeerId,
  rank: number,
): PeerId | null {
  const start = members.indexOf(predecessor);
  if (start < 0 || !Number.isSafeInteger(rank) || rank < 1 || rank >= members.length) return null;
  return members[(start + rank) % members.length] ?? null;
}
