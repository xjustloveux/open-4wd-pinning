/**
 * pin／unpin 請求的簽章驗證與重放檢查。
 *
 * 驗證序：envelope 結構 → payload 的 type 域（pin／unpin 各自欄位形）→ ±30s 時戳容忍窗 →
 * nonce 查詢（NonceCache.has）→ Ed25519 簽章。nonce 的收錄（NonceCache.add）由呼叫端在該請求
 * 通過授權之後執行：快取只保存已授權請求的 (signer, nonce)。簽章訊息＝sha256(dagCbor({ nonce,
 * payload, signer, timestamp }))，直接呼叫 vendored 驗章函式，待驗訊息由與簽署端相同的訊息組裝
 * 函式重建。
 *
 * `body` 是已結構化解碼過的值（`nonce`／`signature` 已是 Uint8Array）；HTTP wire 層的位元組
 * 編解碼（例如十六進位字串轉 bytes）由呼叫端在交給本函式之前完成，不在此模組範圍內。
 */
import type { PeerId, PinRequestCategory, Signature } from '../core';
import { PIN_REQUEST_CATEGORIES, Protocol, isCanonicalCid, verifySignedPayload } from '../core';

/** ms；±30s 容忍窗，衍生自協定常數（不另立字面量） */
const TOLERANCE_MS = Protocol.security.P2P_MESSAGE_TIMESTAMP_TOLERANCE_SEC * 1000;

/** ms；nonce 快取 TTL——理由見 NonceCache 類別註解 */
const NONCE_CACHE_TTL_MS = TOLERANCE_MS * 2;

/** 定義准入內容 DAG 的簽署請求內容。 */
export interface PinPayload {
  readonly type: 'pinning-pin';
  readonly cid: string;
  readonly category: PinRequestCategory;
  readonly sizeHintBytes: number;
}

/** 定義移除內容 DAG 的簽署請求內容。 */
export interface UnpinPayload {
  readonly type: 'pinning-unpin';
  readonly cid: string;
}

/** 列舉 Pinning 授權邊界接受的簽署操作。 */
export type PinRequestPayload = PinPayload | UnpinPayload;

/**
 * 回傳已驗證的簽署者、內容與該請求的 nonce 與時戳，或刻意不透明的簽章失敗。nonce 與時戳供呼叫端
 * 在授權通過後交給 NonceCache.add。
 */
export type VerifyResult =
  | {
      readonly ok: true;
      readonly signer: string;
      readonly payload: PinRequestPayload;
      readonly nonce: Uint8Array;
      readonly timestamp: number;
    }
  | { readonly ok: false; readonly code: 'SIG_INVALID' };

/**
 * nonce 重放快取：記錄 (signer, nonce) 配對，過 TTL 自動剪枝；容量滿載時 fail-closed。
 *
 * 以 signer 與 nonce 一起當 key：不同 signer 各自獨立，同一組 nonce bytes 由兩個不同身分使用
 * 是兩筆獨立的紀錄。
 *
 * TTL 取 2 倍容忍窗：本類別沒有獨立牆鐘來源，查詢與收錄的時間依據是呼叫端傳入、已通過 ±30s
 * 檢查的訊息時戳，這個時戳與實際時間最多相差一個容忍窗；保留兩倍寬度，落在合法時戳窗內的
 * 重送都查得到。
 *
 * 查詢（has）與收錄（add）是兩個方法：has() 在驗章之前執行，不收錄 nonce；add() 只在該請求通過簽章
 * 驗證與授權之後執行。快取名額只由已授權的請求佔用。
 *
 * 兩個方法都先剪除過期紀錄。容量硬頂（maxEntries，預設協定常數）滿載時新項目收錄失敗
 * （fail-closed），未過期的項目不被逐出。
 */
export class NonceCache {
  /** 每組已收錄 (signer, nonce) 的訊息時戳。 */
  readonly #entries = new Map<string, number>();
  /** 未過期紀錄數的硬上限。 */
  readonly #maxEntries: number;

  /**
   * @param maxEntries 未過期項目數的硬上限；省略則取協定常數。到達上限後 add() fail-closed。
   * @throws maxEntries 不是正整數時拋出 RangeError。
   */
  constructor(maxEntries: number = Protocol.security.P2P_NONCE_SET_MAX_ENTRIES) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive integer');
    }
    this.#maxEntries = maxEntries;
  }

  /**
   * 查詢 (signer, nonce) 是否仍在快取內（先剪除過期紀錄，不寫入任何紀錄）。
   *
   * 在簽章驗證之前呼叫：查到 true 即拒收；查到 false 只表示這對 (signer, nonce) 未被收錄，訊息
   * 仍須完成型別與簽章的完整驗證。
   *
   * @param signer 簽署者識別字串。
   * @param nonce 訊息 nonce bytes。
   * @param now 剪枝的時間基準——使用呼叫端已通過 ±30s 檢查的訊息時戳。
   * @returns 這對 (signer, nonce) 目前仍在快取內（已收錄且未過期）為 true。
   */
  has(signer: string, nonce: Uint8Array, now: number): boolean {
    this.#prune(now);
    return this.#entries.has(signer + ':' + toHex(nonce));
  }

  /**
   * 收錄一筆 (signer, nonce)。只在該請求通過簽章驗證與授權之後呼叫。
   *
   * @param signer 簽署者識別字串。
   * @param nonce 訊息 nonce bytes。
   * @param timestamp 該訊息自身的時戳（ms epoch）——同時作為剪枝的時間基準。
   * @returns 這次呼叫新增了紀錄為 true；這對 (signer, nonce) 已在快取內，或容量已滿，為 false
   *   （未過期的項目不被逐出）。回 false 的請求由呼叫端拒收。
   */
  add(signer: string, nonce: Uint8Array, timestamp: number): boolean {
    this.#prune(timestamp);
    const key = signer + ':' + toHex(nonce);
    if (this.#entries.has(key)) return false;
    if (this.#entries.size >= this.#maxEntries) return false;
    this.#entries.set(key, timestamp);
    return true;
  }

  /** 移除已不可能落在允許時間窗內的紀錄。 */
  #prune(referenceNow: number): void {
    const cutoff = referenceNow - NONCE_CACHE_TTL_MS;
    for (const [key, ts] of this.#entries) {
      if (ts < cutoff) this.#entries.delete(key);
    }
  }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hasExactKeys(value: object, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === allowed.length && keys.every((k) => allowed.includes(k));
}

interface RawEnvelope {
  readonly payload: unknown;
  readonly timestamp: unknown;
  readonly nonce: unknown;
  readonly signer: unknown;
  readonly signature: unknown;
}

interface ShapedEnvelope {
  payload: unknown;
  timestamp: number;
  nonce: Uint8Array;
  signer: string;
  signature: Uint8Array;
}

/** envelope 結構檢查——5 鍵齊全、對應型別正確；payload 內容留給 isPinRequestPayload 檢查 */
function hasEnvelopeShape(body: unknown): body is ShapedEnvelope {
  if (typeof body !== 'object' || body === null) return false;
  const value = body as RawEnvelope;
  return (
    hasExactKeys(value, ['payload', 'timestamp', 'nonce', 'signer', 'signature']) &&
    typeof value.signer === 'string' &&
    value.signer.length > 0 &&
    value.signer.length <= Protocol.security.P2P_MESSAGE_SIGNER_MAX_CHARS &&
    Number.isSafeInteger(value.timestamp) &&
    value.nonce instanceof Uint8Array &&
    value.nonce.byteLength === Protocol.security.P2P_MESSAGE_NONCE_BYTES &&
    value.signature instanceof Uint8Array &&
    value.signature.byteLength === Protocol.security.ED25519_SIGNATURE_BYTES
  );
}

interface RawPinFields {
  readonly type: unknown;
  readonly cid: unknown;
  readonly category: unknown;
  readonly sizeHintBytes: unknown;
}

const PIN_REQUEST_CATEGORY_SET = new Set<string>(PIN_REQUEST_CATEGORIES);

/**
 * payload 的 type 域檢查——必須恰為 PinPayload 或 UnpinPayload 的欄位形，不容多餘欄位；cid 必須
 * 是 CIDv1 的 canonical base32 字串（{@link isCanonicalCid}），伺服器不代為正規化，因為 cid 在
 * 簽章範圍內。
 */
function isPinRequestPayload(payload: unknown): payload is PinRequestPayload {
  if (typeof payload !== 'object' || payload === null) return false;
  const value = payload as RawPinFields;
  if (value.type === 'pinning-pin') {
    return (
      hasExactKeys(value, ['type', 'cid', 'category', 'sizeHintBytes']) &&
      isCanonicalCid(value.cid) &&
      typeof value.category === 'string' &&
      PIN_REQUEST_CATEGORY_SET.has(value.category) &&
      Number.isSafeInteger(value.sizeHintBytes) &&
      (value.sizeHintBytes as number) > 0
    );
  }
  if (value.type === 'pinning-unpin') {
    return hasExactKeys(value, ['type', 'cid']) && isCanonicalCid(value.cid);
  }
  return false;
}

/**
 * 驗證一筆 pin／unpin 請求：結構、payload 型別域、時戳窗、nonce 查詢、簽章全部通過才回 ok。
 * 本函式不收錄 nonce（查詢時剪除過期紀錄）；回傳的 nonce 與時戳由呼叫端在授權通過後交給
 * NonceCache.add。
 *
 * @param body 未信任輸入（已結構化解碼，非 wire bytes）。
 * @param now 驗證當下時間（ms epoch）。
 * @param nonces 共用的重放快取；已收錄的 (signer, nonce) 回驗證失敗。
 */
export function verifyPinRequest(body: unknown, now: number, nonces: NonceCache): VerifyResult {
  if (!hasEnvelopeShape(body)) return { ok: false, code: 'SIG_INVALID' };
  const { payload, timestamp, nonce, signer, signature } = body;

  if (!isPinRequestPayload(payload)) return { ok: false, code: 'SIG_INVALID' };
  if (Math.abs(now - timestamp) > TOLERANCE_MS) return { ok: false, code: 'SIG_INVALID' };
  if (nonces.has(signer, nonce, timestamp)) return { ok: false, code: 'SIG_INVALID' };

  const verified = verifySignedPayload<PinRequestPayload>({
    payload,
    timestamp,
    nonce,
    signer: signer as PeerId,
    signature: signature as Signature,
  });
  if (!verified) return { ok: false, code: 'SIG_INVALID' };

  return { ok: true, signer, payload, nonce, timestamp };
}
