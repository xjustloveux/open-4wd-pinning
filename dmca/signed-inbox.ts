import { buildSignedMessage, verifySignedPayload } from '../core';
import type { PeerId, Signature, SignedPayload } from '../core';
import { INBOX_NOTICE_ID_PATTERN } from './inbox-view';
import type { ProviderDmcaInboxEntry, ProviderDmcaInboxSummary } from './types';

const FRESHNESS_MS = 5 * 60_000;
const NONCE_BYTES = 16;
const SIGNATURE_BYTES = 64;

/** 上傳者取得供應者本機 DMCA 收件匣一頁摘要的簽署請求。 */
export interface DmcaInboxPageRequestPayload {
  type: 'open4wd-provider-dmca-inbox-request';
  providerId: PeerId;
  subjectPeerId: PeerId;
  /** 只列案號字串小於它的案件（ULID）；null 時從最新的開始。 */
  before: string | null;
}

/** 上傳者取得供應者本機 DMCA 收件匣單一案件明細的簽署請求。 */
export interface DmcaInboxNoticeRequestPayload {
  type: 'open4wd-provider-dmca-inbox-notice-request';
  providerId: PeerId;
  subjectPeerId: PeerId;
  /** 案號（ULID）。 */
  noticeId: string;
}

/** 收件匣一頁摘要的回應；由供應者簽署。 */
export interface DmcaInboxPagePayload {
  type: 'open4wd-provider-dmca-inbox-page';
  providerId: PeerId;
  subjectPeerId: PeerId;
  generatedAt: number;
  /** 本次請求外層的 `nonceHex`。 */
  requestNonceHex: string;
  /** 請求的 `before`。 */
  before: string | null;
  /** 依案號字串倒序。 */
  entries: ProviderDmcaInboxSummary[];
  /** 不是最後一頁時為本頁最後一筆的案號；最後一頁為 null。 */
  nextBefore: string | null;
}

/** 收件匣單一案件明細的回應；由供應者簽署。 */
export interface DmcaInboxNoticePayload {
  type: 'open4wd-provider-dmca-inbox-notice';
  providerId: PeerId;
  subjectPeerId: PeerId;
  generatedAt: number;
  /** 本次請求外層的 `nonceHex`。 */
  requestNonceHex: string;
  entry: ProviderDmcaInboxEntry;
}

/** 收件匣回應的 payload。 */
export type DmcaInboxResponsePayload = DmcaInboxPagePayload | DmcaInboxNoticePayload;

/** 以十六進位二進位欄位編碼簽署收件匣請求或回應。 */
export interface SignedInboxWire<T> {
  payload: T;
  timestamp: number;
  nonceHex: string;
  signer: PeerId;
  signatureHex: string;
}

/**
 * 收件匣請求的驗證結果。`invalid_signature`：外層格式、簽章、時效或 nonce 不合格，或 payload 的
 * providerId 不是本供應者、subjectPeerId 不是簽署者；`invalid_body`：驗章通過但 payload 形狀不合。
 */
export type VerifiedInboxRequest<T> =
  | { readonly ok: true; readonly payload: T; readonly requestNonceHex: string }
  | { readonly ok: false; readonly error: 'invalid_signature' | 'invalid_body' };

/** 驗證收件匣請求並簽署供應者擁有的收件匣回應。 */
export interface DmcaInboxCrypto {
  readonly providerId: PeerId;
  /** 驗證外層格式、簽章、時效與 nonce；不檢查 payload 形狀。 */
  verifySignedRequest<T>(raw: unknown): SignedPayload<T> | null;
  verifyPageRequest(raw: unknown): VerifiedInboxRequest<DmcaInboxPageRequestPayload>;
  verifyNoticeRequest(raw: unknown): VerifiedInboxRequest<DmcaInboxNoticeRequestPayload>;
  signResponse<T extends DmcaInboxResponsePayload>(payload: T): Promise<SignedInboxWire<T>>;
}

interface DmcaInboxCryptoDeps {
  providerId: PeerId;
  now(): number;
  randomNonce(): Uint8Array;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function decodeHex(value: unknown, bytes: number): Uint8Array | null {
  if (typeof value !== 'string' || value.length !== bytes * 2 || !/^[0-9a-f]+$/.test(value))
    return null;
  return new Uint8Array(Buffer.from(value, 'hex'));
}

/** 解碼精確的簽署收件匣 wire 形狀，且不接受多餘欄位。 */
export function decodeSignedInboxWire<T>(raw: unknown): SignedPayload<T> | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const wire = raw as Record<string, unknown>;
  if (!exactKeys(wire, ['payload', 'timestamp', 'nonceHex', 'signer', 'signatureHex'])) return null;
  if (!Number.isSafeInteger(wire['timestamp']) || typeof wire['signer'] !== 'string') return null;
  const nonce = decodeHex(wire['nonceHex'], NONCE_BYTES);
  const signature = decodeHex(wire['signatureHex'], SIGNATURE_BYTES);
  if (nonce === null || signature === null) return null;
  return {
    payload: wire['payload'] as T,
    timestamp: wire['timestamp'] as number,
    nonce,
    signer: wire['signer'] as PeerId,
    signature: signature as Signature,
  };
}

function isNoticeId(value: unknown): value is string {
  return typeof value === 'string' && INBOX_NOTICE_ID_PATTERN.test(value);
}

/** payload 是否為精確鍵集合的物件，且 type、providerId、subjectPeerId 合格。 */
function hasRequestShape(raw: unknown, type: string, extraKey: string): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const payload = raw as Record<string, unknown>;
  return (
    exactKeys(payload, ['type', 'providerId', 'subjectPeerId', extraKey]) &&
    payload['type'] === type &&
    typeof payload['providerId'] === 'string' &&
    typeof payload['subjectPeerId'] === 'string'
  );
}

/** 收件匣清單請求的 payload 形狀是否合格：精確鍵集合，before 為 null 或 ULID。 */
export function isInboxPageRequestPayload(raw: unknown): raw is DmcaInboxPageRequestPayload {
  if (!hasRequestShape(raw, 'open4wd-provider-dmca-inbox-request', 'before')) return false;
  const before = (raw as Record<string, unknown>)['before'];
  return before === null || isNoticeId(before);
}

/** 收件匣明細請求的 payload 形狀是否合格：精確鍵集合，noticeId 為 ULID。 */
export function isInboxNoticeRequestPayload(raw: unknown): raw is DmcaInboxNoticeRequestPayload {
  return (
    hasRequestShape(raw, 'open4wd-provider-dmca-inbox-notice-request', 'noticeId') &&
    isNoticeId((raw as Record<string, unknown>)['noticeId'])
  );
}

/** 建立具重放防護的收件匣簽署與驗證操作。 */
export function createDmcaInboxCrypto(deps: DmcaInboxCryptoDeps): DmcaInboxCrypto {
  const seenNonces = new Map<string, number>();

  const verifySignedRequest = <T>(raw: unknown): SignedPayload<T> | null => {
    const signed = decodeSignedInboxWire<T>(raw);
    if (signed === null) return null;
    const now = deps.now();
    if (Math.abs(now - signed.timestamp) > FRESHNESS_MS || !verifySignedPayload(signed))
      return null;
    for (const [key, seenAt] of seenNonces) {
      if (now - seenAt > FRESHNESS_MS) seenNonces.delete(key);
    }
    const replayKey = `${signed.signer}:${Buffer.from(signed.nonce).toString('hex')}`;
    if (seenNonces.has(replayKey)) return null;
    seenNonces.set(replayKey, now);
    return signed;
  };

  const verifyInboxRequest = <T extends { providerId: PeerId; subjectPeerId: PeerId }>(
    raw: unknown,
    hasShape: (payload: unknown) => payload is T,
  ): VerifiedInboxRequest<T> => {
    const signed = verifySignedRequest<unknown>(raw);
    if (signed === null) return { ok: false, error: 'invalid_signature' };
    const payload = signed.payload;
    if (!hasShape(payload)) return { ok: false, error: 'invalid_body' };
    if (payload.providerId !== deps.providerId || payload.subjectPeerId !== signed.signer) {
      return { ok: false, error: 'invalid_signature' };
    }
    return { ok: true, payload, requestNonceHex: Buffer.from(signed.nonce).toString('hex') };
  };

  return {
    providerId: deps.providerId,
    verifySignedRequest,

    verifyPageRequest(raw) {
      return verifyInboxRequest(raw, isInboxPageRequestPayload);
    },

    verifyNoticeRequest(raw) {
      return verifyInboxRequest(raw, isInboxNoticeRequestPayload);
    },

    async signResponse<T extends DmcaInboxResponsePayload>(
      payload: T,
    ): Promise<SignedInboxWire<T>> {
      if (payload.providerId !== deps.providerId) throw new Error('DMCA inbox providerId mismatch');
      const timestamp = deps.now();
      const nonce = deps.randomNonce();
      if (nonce.byteLength !== NONCE_BYTES) throw new Error('DMCA inbox nonce must be 16 bytes');
      const signature = await deps.sign(
        buildSignedMessage(payload, timestamp, nonce, deps.providerId),
      );
      if (signature.byteLength !== SIGNATURE_BYTES)
        throw new Error('DMCA inbox signature must be 64 bytes');
      return {
        payload,
        timestamp,
        nonceHex: Buffer.from(nonce).toString('hex'),
        signer: deps.providerId,
        signatureHex: Buffer.from(signature).toString('hex'),
      };
    },
  };
}
