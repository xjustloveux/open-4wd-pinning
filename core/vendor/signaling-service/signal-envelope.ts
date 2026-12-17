/**
 * Signaling v1 的端對端簽章封裝。JSON wire 只負責把 nonce／signature 轉成固定長度
 * lower-case hex；真正簽章仍覆蓋 canonical DAG-CBOR 的 SignedPayload 訊息。
 */
import type {
  PeerId,
  Result,
  SignalMessage,
  SignalRoomRecord,
  Signature,
  SignedPayload,
} from '@open4wd/interfaces';
import { err, ok } from '@open4wd/interfaces';
import { Protocol } from '@open4wd/system-constants';
import { lowercaseHex as toHex } from '../encoding/bytes';
import { buildSignedMessage, peerIdToPublicKey, verifySignedPayload } from '../key-manager';
import { parseRoomId } from '../room-identity';

const MAX_SDP_BYTES = 128 * 1024;
const MAX_CANDIDATE_CHARS = 4096;
const MAX_ICE_FIELD_CHARS = 256;
/**
 * 房間頻道紀錄（JSON UTF-8）的位元組上限。最大的紀錄是附兩份繼任名冊（自己的名冊與繼任證明內嵌的
 * 前任名冊）與前任關房的房主公告：名冊各 8 個節點身分（簽署者本人之外至多 256 字元），加上至多 2048
 * 字元的 signaling 端點、512 字元的場地識別與 64 字元的版本字串，數字欄位取最大安全整數；這樣組出的
 * 紀錄實測為 9,450 位元組。上限取 16 KiB，收得下這則紀錄。
 */
export const ROOM_RECORD_MAX_BYTES = 16 * 1024;
/**
 * signaling 伺服器每條連線每分鐘轉送的訊息則數上限；超過的訊息由伺服器丟棄。用戶端的送出額度以此推導。
 */
export const SIGNALING_MESSAGES_PER_MINUTE_PER_CONNECTION = 1_200;
/** 房間頻道紀錄 nonce 的 base64url 字元數（16 位元組、不補位）。 */
const RECORD_NONCE_CHARS = 22;
/** 房間頻道紀錄簽章的 base64url 字元數（64 位元組、不補位）。 */
const RECORD_SIGNATURE_CHARS = 86;
const NONCE_BYTES = Protocol.security.P2P_MESSAGE_NONCE_BYTES;
const SIGNATURE_BYTES = Protocol.security.ED25519_SIGNATURE_BYTES;
const TIMESTAMP_TOLERANCE_MS = Protocol.security.P2P_MESSAGE_TIMESTAMP_TOLERANCE_SEC * 1000;

/** 經嚴格欄位與大小驗證後，可進入簽章 payload 的 signaling 訊息。 */
export type NormalizedSignalMessage =
  | { readonly type: 'sdp-offer' | 'sdp-answer'; readonly sdp: string }
  | {
      readonly type: 'ice-candidate';
      readonly candidate: {
        readonly candidate: string;
        readonly sdpMid: string | null;
        readonly sdpMLineIndex: number | null;
        readonly usernameFragment: string | null;
      };
    }
  | { readonly type: 'room-record'; readonly record: SignalRoomRecord };

/** 綁定 scope 與接收者、尚未附上簽章 metadata 的 signaling payload。 */
export interface SignalEnvelope {
  readonly type: 'signal-v1';
  readonly scope: string;
  readonly target: PeerId;
  readonly message: NormalizedSignalMessage;
}

/** 可在 JSON wire 傳輸並由接收者驗證時效、nonce 與簽章的完整封套。 */
export interface SignedSignalWire extends SignalEnvelope {
  readonly timestamp: number;
  readonly nonceHex: string;
  readonly signer: PeerId;
  readonly signatureHex: string;
}

/** 建立 signaling 簽章封套時由呼叫端提供的訊息與新鮮度材料。 */
export interface SignSignalEnvelopeInput {
  readonly scope: string;
  readonly target: PeerId;
  readonly message: SignalMessage;
  readonly now: number;
  readonly nonce: Uint8Array;
}

type SignalSigner = (message: Uint8Array) => Promise<Uint8Array>;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function boundedString(value: unknown, maxChars: number, allowEmpty = false): value is string {
  return typeof value === 'string' && (allowEmpty || value.length > 0) && value.length <= maxChars;
}

function optionalIceString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || boundedString(value, MAX_ICE_FIELD_CHARS, true);
}

/**
 * ICE candidate 所屬的 ICE ufrag：取 usernameFragment；沒有時取 candidate 字串中以空白分隔、緊接在
 * 「ufrag」之後的值。兩者都沒有時回傳 null。欄位可以是原型上的存取子。
 */
export function iceCandidateUfrag(candidate: {
  readonly candidate?: string | null;
  readonly usernameFragment?: string | null;
}): string | null {
  const fromField = candidate.usernameFragment;
  if (typeof fromField === 'string' && fromField !== '') return fromField;
  const text = candidate.candidate;
  if (typeof text !== 'string') return null;
  const fields = text.split(' ');
  const index = fields.indexOf('ufrag');
  const value = index >= 0 ? fields[index + 1] : undefined;
  return value === undefined || value === '' ? null : value;
}

/** SDP 中所有 a=ice-ufrag 行的值（各媒體段可各有一行）。 */
export function sdpIceUfrags(sdp: string): ReadonlySet<string> {
  return new Set(Array.from(sdp.matchAll(/^a=ice-ufrag:(\S+)\s*$/gmu), (match) => match[1]!));
}

/** 僅允許正式房間實例 ID 與 match digest，避免 global lobby 或任意 namespace。 */
export function isSignalingScope(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ((value.startsWith('room:') && parseRoomId(value.slice('room:'.length)) !== null) ||
      /^match:[0-9a-f]{64}$/.test(value))
  );
}

/**
 * 指定字元數、正規且不補位的 base64url 字串。16 與 64 位元組的編碼末字元都只帶 2 個資料位元，其餘
 * 4 個位元為零，所以末字元是 A、Q、g、w 之一。
 */
function canonicalBase64Url(value: unknown, chars: number): value is string {
  return typeof value === 'string' && new RegExp(`^[A-Za-z0-9_-]{${chars - 1}}[AQgw]$`).test(value);
}

/**
 * 房間頻道紀錄的結構檢查：五個欄位齊全且沒有其他欄位、payload 是帶合法房號的物件、時戳是不小於 0 的
 * 安全整數、簽署者是合法節點身分、nonce 與簽章是正規 base64url，JSON UTF-8 不超過
 * `ROOM_RECORD_MAX_BYTES`。回傳經 JSON 正規化的副本；payload 內容與簽章由收件端以房間頻道的同一套
 * 檢核驗證。
 */
function normalizeRoomRecord(value: unknown): SignalRoomRecord | null {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    return null;
  }
  if (
    typeof encoded !== 'string' ||
    new TextEncoder().encode(encoded).byteLength > ROOM_RECORD_MAX_BYTES
  )
    return null;
  const copy = record(JSON.parse(encoded) as unknown);
  const payload = record(copy?.['payload']);
  const timestamp = copy?.['timestamp'];
  if (
    copy === null ||
    payload === null ||
    !hasExactKeys(copy, ['payload', 'timestamp', 'signer', 'nonce', 'signature']) ||
    parseRoomId(payload['roomId']) === null ||
    typeof timestamp !== 'number' ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0 ||
    !validPeerId(copy['signer']) ||
    !canonicalBase64Url(copy['nonce'], RECORD_NONCE_CHARS) ||
    !canonicalBase64Url(copy['signature'], RECORD_SIGNATURE_CHARS)
  )
    return null;
  return copy as unknown as SignalRoomRecord;
}

/** 驗證不可信 signaling payload 並轉為無額外欄位的 canonical 形狀。 */
export function normalizeSignalMessage(message: unknown): Result<NormalizedSignalMessage> {
  const value = record(message);
  if (value === null || typeof value['type'] !== 'string')
    return err(new Error('invalid signal message'));

  if (value['type'] === 'sdp-offer' || value['type'] === 'sdp-answer') {
    if (
      !hasExactKeys(value, ['type', 'sdp']) ||
      typeof value['sdp'] !== 'string' ||
      value['sdp'].length === 0 ||
      new TextEncoder().encode(value['sdp']).byteLength > MAX_SDP_BYTES
    )
      return err(new Error('invalid SDP'));
    return ok({ type: value['type'], sdp: value['sdp'] });
  }

  if (value['type'] === 'room-record') {
    const normalizedRecord = hasExactKeys(value, ['type', 'record'])
      ? normalizeRoomRecord(value['record'])
      : null;
    return normalizedRecord === null
      ? err(new Error('invalid room record'))
      : ok({ type: 'room-record', record: normalizedRecord });
  }

  if (value['type'] !== 'ice-candidate' || !hasExactKeys(value, ['type', 'candidate']))
    return err(new Error('invalid signal message'));
  const candidate = record(value['candidate']);
  if (
    candidate === null ||
    !hasExactKeys(candidate, [
      'candidate',
      ...(candidate['sdpMid'] === undefined ? [] : ['sdpMid']),
      ...(candidate['sdpMLineIndex'] === undefined ? [] : ['sdpMLineIndex']),
      ...(candidate['usernameFragment'] === undefined ? [] : ['usernameFragment']),
    ]) ||
    !boundedString(candidate['candidate'], MAX_CANDIDATE_CHARS) ||
    !optionalIceString(candidate['sdpMid']) ||
    !optionalIceString(candidate['usernameFragment']) ||
    (candidate['sdpMLineIndex'] !== undefined &&
      candidate['sdpMLineIndex'] !== null &&
      (!Number.isInteger(candidate['sdpMLineIndex']) || (candidate['sdpMLineIndex'] as number) < 0))
  )
    return err(new Error('invalid ICE candidate'));

  return ok({
    type: 'ice-candidate',
    candidate: {
      candidate: candidate['candidate'],
      sdpMid: (candidate['sdpMid'] as string | null | undefined) ?? null,
      sdpMLineIndex: (candidate['sdpMLineIndex'] as number | null | undefined) ?? null,
      usernameFragment: (candidate['usernameFragment'] as string | null | undefined) ?? null,
    },
  });
}

function fromLowerHex(value: unknown, bytes: number): Uint8Array | null {
  if (typeof value !== 'string' || !new RegExp(`^[0-9a-f]{${bytes * 2}}$`).test(value)) return null;
  const decoded = new Uint8Array(bytes);
  for (let index = 0; index < bytes; index += 1)
    decoded[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return decoded;
}

function validPeerId(value: unknown): value is PeerId {
  return typeof value === 'string' && peerIdToPublicKey(value as PeerId) !== null;
}

/**
 * 房間頻道紀錄與封套的綁定：紀錄的簽署者等於封套的簽署者，紀錄的房號等於 `room:` 範圍的房號。其他
 * 訊息型別恆為真。
 */
function roomRecordBoundToEnvelope(
  scope: string,
  signer: PeerId,
  message: NormalizedSignalMessage,
): boolean {
  return (
    message.type !== 'room-record' ||
    (message.record.signer === signer && scope === `room:${message.record.payload.roomId}`)
  );
}

/** 正規化訊息、綁定傳輸域並產生可驗證的 signed wire。 */
export async function signSignalEnvelope(
  input: SignSignalEnvelopeInput,
  sign: SignalSigner,
  signer: PeerId,
): Promise<SignedSignalWire> {
  if (!isSignalingScope(input.scope)) throw new TypeError('invalid signaling scope');
  if (!validPeerId(input.target) || !validPeerId(signer))
    throw new TypeError('invalid signaling PeerId');
  if (!Number.isSafeInteger(input.now)) throw new TypeError('invalid signaling timestamp');
  if (!(input.nonce instanceof Uint8Array) || input.nonce.byteLength !== NONCE_BYTES)
    throw new TypeError('invalid signaling nonce');
  const normalized = normalizeSignalMessage(input.message);
  if (!normalized.ok) throw normalized.error;
  if (!roomRecordBoundToEnvelope(input.scope, signer, normalized.value))
    throw new TypeError('room record does not match signaling scope or signer');

  const payload: SignalEnvelope = {
    type: 'signal-v1',
    scope: input.scope,
    target: input.target,
    message: normalized.value,
  };
  const signature = await sign(buildSignedMessage(payload, input.now, input.nonce, signer));
  if (!(signature instanceof Uint8Array) || signature.byteLength !== SIGNATURE_BYTES)
    throw new TypeError('invalid signaling signature');

  return {
    ...payload,
    timestamp: input.now,
    nonceHex: toHex(input.nonce),
    signer,
    signatureHex: toHex(signature),
  };
}

/**
 * 將不可信 JSON wire 解碼為通過結構與基本身分檢查的簽章 payload；房間頻道紀錄另須與封套的簽署者及
 * 範圍綁定。
 */
export function decodeSignedSignalWire(raw: unknown): SignedPayload<SignalEnvelope> | null {
  const wire = record(raw);
  const timestamp = wire?.['timestamp'];
  if (
    wire === null ||
    !hasExactKeys(wire, [
      'type',
      'scope',
      'target',
      'message',
      'timestamp',
      'nonceHex',
      'signer',
      'signatureHex',
    ]) ||
    wire['type'] !== 'signal-v1' ||
    !isSignalingScope(wire['scope']) ||
    !validPeerId(wire['target']) ||
    !validPeerId(wire['signer']) ||
    typeof timestamp !== 'number' ||
    !Number.isSafeInteger(timestamp)
  )
    return null;

  const message = normalizeSignalMessage(wire['message']);
  if (!message.ok || !roomRecordBoundToEnvelope(wire['scope'], wire['signer'], message.value))
    return null;
  const nonce = fromLowerHex(wire['nonceHex'], NONCE_BYTES);
  const signature = fromLowerHex(wire['signatureHex'], SIGNATURE_BYTES);
  if (nonce === null || signature === null) return null;

  return {
    payload: {
      type: 'signal-v1',
      scope: wire['scope'],
      target: wire['target'],
      message: message.value,
    },
    timestamp,
    nonce,
    signer: wire['signer'],
    signature: signature as Signature,
  };
}

/** 驗證封套時間窗與 Ed25519 簽章；scope/target 路由仍由 session 檢查。 */
export function verifySignalEnvelope(signed: SignedPayload<SignalEnvelope>, now: number): boolean {
  return (
    Number.isSafeInteger(now) &&
    Math.abs(now - signed.timestamp) <= TIMESTAMP_TOLERANCE_MS &&
    verifySignedPayload(signed)
  );
}
