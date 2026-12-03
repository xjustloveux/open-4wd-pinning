/**
 * 檢查點同步協定的 wire 形狀與編解碼。
 *
 * 協定名稱 `/open4wd/ledger-checkpoint-sync/1/<帳本位址>`，一條 stream 一問一答：請求端寫一個
 * 請求框，回應端寫一個回應框後關閉。框是 4 bytes 大端長度後接 canonical dag-cbor 內容，內容是
 * 以 `kind` 區分的封閉形狀（欄位多一個或少一個都拒絕）。解碼對任何輸入都回傳結果，不拋例外。
 *
 * 編解碼只檢查形狀與各上限，不驗檢查點內容；本體與憑證的驗證見 checkpoint-chain。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import { Protocol } from '@open4wd/system-constants';
import type { CID } from '@open4wd/interfaces';
import { LEDGER_SYNC_HEAD_MAX_BYTES, readFrame, writeFrame, type SyncStream } from './bounded-sync';
import { LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES } from './checkpoint';
import { LEDGER_CHECKPOINT_MAX_BYTES, LEDGER_CHECKPOINT_MAX_HEADS } from './checkpoint-body';
import { isCanonicalContentCid } from './checkpoint-chain';
import { LEDGER_SIGNER_SET_MAX_BYTES, cidOfBytes } from './state-codec';

const PROTOCOL_PREFIX = '/open4wd/ledger-checkpoint-sync/1';

/** 帳本位址對應的協定名稱（位址的前導斜線併入分隔）。 */
export function checkpointSyncProtocolId(ledgerAddress: string): string {
  return `${PROTOCOL_PREFIX}/${ledgerAddress}`.replace(/(?<=\/)\/+|^\.\//g, '');
}

/** entries 請求的游標：上一頁最後一筆條目的時鐘與 hash。 */
export interface CheckpointSyncEntriesCursor {
  readonly time: number;
  readonly hash: string;
}

/** 請求：最新檢查點、檢查點鏈的一頁、最新檢查點 heads 的條目，或檢查點之後的條目的一頁。 */
export type CheckpointSyncRequest =
  /** 最新已採納檢查點的 CID、本體與憑證。 */
  | { readonly kind: 'latest' }
  /**
   * 檢查點鏈中接在 after 之後的各代，由舊到新；after 為 null 表示由第一代起。limit 為 1 到
   * CHECKPOINT_SYNC_CHAIN_PAGE_MAX_ITEMS。
   */
  | { readonly kind: 'chain'; readonly after: CID | null; readonly limit: number }
  /**
   * checkpoint（必須是回應端的最新一代）log_head_cids 所指的條目，由第 offset 筆起、依本體內的
   * 順序。offset 為 0 到 LEDGER_CHECKPOINT_MAX_HEADS − 1。
   */
  | { readonly kind: 'boundary'; readonly checkpoint: CID; readonly offset: number }
  /**
   * 回應端檢查點切面內、請求端還沒有的條目的一頁。checkpoint 是請求端最新已採納的一代（尚無時為
   * null），必須與回應端的相同。have 是請求端切面的極大元素（條目 hash，至多
   * LEDGER_CHECKPOINT_MAX_HEADS 個、不重複）；回應端略過其中自己認得的條目與它們的祖先。頁內依
   * （時鐘、條目 hash 字串）升冪；after 是上一頁最後一筆（null 表示由頭取），只回排在它之後的條目。
   * limit 為 1 到 CHECKPOINT_SYNC_ENTRIES_PAGE_MAX_ITEMS。
   */
  | {
      readonly kind: 'entries';
      readonly checkpoint: CID | null;
      readonly have: readonly string[];
      readonly after: CheckpointSyncEntriesCursor | null;
      readonly limit: number;
    };

/** 回應端無法回答時的固定代碼。 */
export const CHECKPOINT_SYNC_ERROR_CODES = [
  /** 回應端目前不提供檢查點資料（衝突隔離中，或本機資料不齊）。 */
  'unavailable',
  /** 這個來源在目前窗口的請求數或位元組預算已用完。 */
  'rate-limited',
  /** chain 的 after 不在回應端已採納的鏈上。 */
  'unknown-checkpoint',
  /** boundary 的 checkpoint 不是回應端的最新一代。 */
  'not-latest',
  /** entries 的 checkpoint 與回應端最新已採納的一代不同（含一方尚無檢查點）。 */
  'anchor-mismatch',
] as const;

/** 回應端無法回答時的代碼。 */
export type CheckpointSyncErrorCode = (typeof CHECKPOINT_SYNC_ERROR_CODES)[number];

/** chain 回應中的一代：本體與憑證的 canonical bytes。 */
export interface CheckpointSyncChainItem {
  readonly body: Uint8Array;
  readonly certificate: Uint8Array;
  /**
   * 本體 next_signer_set_cid 所指 signer set 的 bytes；只在這一代更換簽署者集合
   * （next_signer_set_cid 與 signer_set_cid 不同）時攜帶。編解碼只檢查位元組上限，CID 是否相符
   * 由請求端在鏈驗證時比對。
   */
  readonly nextSignerSet?: Uint8Array;
}

/** 回應；`kind` 與請求相同，或為 `error`。 */
export type CheckpointSyncResponse =
  /** latest 為 null 表示回應端尚無已採納的檢查點；cid 是 body bytes 的 CID。 */
  | {
      readonly kind: 'latest';
      readonly latest: {
        readonly cid: CID;
        readonly body: Uint8Array;
        readonly certificate: Uint8Array;
      } | null;
    }
  /**
   * items 由舊到新、至多 CHECKPOINT_SYNC_CHAIN_PAGE_MAX_ITEMS 代；latest 是回應端最新一代的 CID
   * （尚無檢查點時為 null，此時 items 必為空）。最後一筆的 CID 等於 latest 時沒有下一頁。
   */
  | {
      readonly kind: 'chain';
      readonly items: readonly CheckpointSyncChainItem[];
      readonly latest: CID | null;
    }
  /** total 是該檢查點 log_head_cids 的筆數；entries 由請求的 offset 起，不超過 total 筆。 */
  | {
      readonly kind: 'boundary';
      readonly checkpoint: CID;
      readonly total: number;
      readonly entries: readonly Uint8Array[];
    }
  /**
   * checkpoint 與請求的相同。entries 至多 CHECKPOINT_SYNC_ENTRIES_PAGE_MAX_ITEMS 筆，依（時鐘、
   * 條目 hash 字串）升冪。done 為 true 表示這一頁之後沒有更多條目；沒有條目的頁必為 done。
   */
  | {
      readonly kind: 'entries';
      readonly checkpoint: CID | null;
      readonly entries: readonly Uint8Array[];
      readonly done: boolean;
    }
  | { readonly kind: 'error'; readonly code: CheckpointSyncErrorCode };

type Fields = Record<string, unknown>;

function hasExactKeys(value: unknown, keys: readonly string[]): value is Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (value instanceof Uint8Array) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isIntegerIn(value: unknown, minimum: number, maximum: number): value is number {
  return (
    Number.isSafeInteger(value) && (value as number) >= minimum && (value as number) <= maximum
  );
}

function isBytesWithin(value: unknown, maximum: number): value is Uint8Array {
  return value instanceof Uint8Array && value.byteLength > 0 && value.byteLength <= maximum;
}

/** 條目 hash 的 canonical 字串：CIDv1、dag-cbor、sha2-256，以 base58btc 表示。 */
function isCanonicalEntryHash(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('z')) return false;
  try {
    const cid = MultiformatsCID.parse(value, base58btc);
    return (
      cid.version === 1 &&
      cid.code === dagCbor.code &&
      cid.multihash.code === 0x12 &&
      cid.multihash.size === 32 &&
      cid.toString(base58btc) === value
    );
  } catch {
    return false;
  }
}

function isEntriesCursor(value: unknown): value is CheckpointSyncEntriesCursor {
  return (
    hasExactKeys(value, ['time', 'hash']) &&
    isIntegerIn(value['time'], 1, Number.MAX_SAFE_INTEGER) &&
    isCanonicalEntryHash(value['hash'])
  );
}

function isRequest(value: unknown): value is CheckpointSyncRequest {
  if (typeof value !== 'object' || value === null) return false;
  switch ((value as Fields)['kind']) {
    case 'latest':
      return hasExactKeys(value, ['kind']);
    case 'chain':
      return (
        hasExactKeys(value, ['kind', 'after', 'limit']) &&
        (value['after'] === null || isCanonicalContentCid(value['after'])) &&
        isIntegerIn(value['limit'], 1, Protocol.ledger.CHECKPOINT_SYNC_CHAIN_PAGE_MAX_ITEMS)
      );
    case 'boundary':
      return (
        hasExactKeys(value, ['kind', 'checkpoint', 'offset']) &&
        isCanonicalContentCid(value['checkpoint']) &&
        isIntegerIn(value['offset'], 0, LEDGER_CHECKPOINT_MAX_HEADS - 1)
      );
    case 'entries': {
      if (!hasExactKeys(value, ['kind', 'checkpoint', 'have', 'after', 'limit'])) return false;
      const { have, after } = value;
      return (
        (value['checkpoint'] === null || isCanonicalContentCid(value['checkpoint'])) &&
        Array.isArray(have) &&
        have.length <= LEDGER_CHECKPOINT_MAX_HEADS &&
        have.every(isCanonicalEntryHash) &&
        new Set(have).size === have.length &&
        (after === null || isEntriesCursor(after)) &&
        isIntegerIn(value['limit'], 1, Protocol.ledger.CHECKPOINT_SYNC_ENTRIES_PAGE_MAX_ITEMS)
      );
    }
    default:
      return false;
  }
}

function isChainItem(value: unknown): value is CheckpointSyncChainItem {
  const withNextSignerSet = hasExactKeys(value, ['body', 'certificate', 'nextSignerSet']);
  if (!withNextSignerSet && !hasExactKeys(value, ['body', 'certificate'])) return false;
  return (
    isBytesWithin(value['body'], LEDGER_CHECKPOINT_MAX_BYTES) &&
    isBytesWithin(value['certificate'], LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES) &&
    (!withNextSignerSet || isBytesWithin(value['nextSignerSet'], LEDGER_SIGNER_SET_MAX_BYTES))
  );
}

function isLatestPayload(value: unknown): boolean {
  if (value === null) return true;
  return (
    hasExactKeys(value, ['cid', 'body', 'certificate']) &&
    isCanonicalContentCid(value['cid']) &&
    isBytesWithin(value['body'], LEDGER_CHECKPOINT_MAX_BYTES) &&
    isBytesWithin(value['certificate'], LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES) &&
    cidOfBytes(value['body']) === value['cid']
  );
}

function isResponse(value: unknown): value is CheckpointSyncResponse {
  if (typeof value !== 'object' || value === null) return false;
  switch ((value as Fields)['kind']) {
    case 'latest':
      return hasExactKeys(value, ['kind', 'latest']) && isLatestPayload(value['latest']);
    case 'chain': {
      if (!hasExactKeys(value, ['kind', 'items', 'latest'])) return false;
      const { items, latest } = value;
      return (
        Array.isArray(items) &&
        items.length <= Protocol.ledger.CHECKPOINT_SYNC_CHAIN_PAGE_MAX_ITEMS &&
        items.every(isChainItem) &&
        (latest === null ? items.length === 0 : isCanonicalContentCid(latest))
      );
    }
    case 'boundary': {
      if (!hasExactKeys(value, ['kind', 'checkpoint', 'total', 'entries'])) return false;
      const { total, entries } = value;
      return (
        isCanonicalContentCid(value['checkpoint']) &&
        isIntegerIn(total, 0, LEDGER_CHECKPOINT_MAX_HEADS) &&
        Array.isArray(entries) &&
        entries.length <= total &&
        entries.every((entry) => isBytesWithin(entry, LEDGER_SYNC_HEAD_MAX_BYTES))
      );
    }
    case 'entries': {
      if (!hasExactKeys(value, ['kind', 'checkpoint', 'entries', 'done'])) return false;
      const { entries, done } = value;
      return (
        (value['checkpoint'] === null || isCanonicalContentCid(value['checkpoint'])) &&
        Array.isArray(entries) &&
        entries.length <= Protocol.ledger.CHECKPOINT_SYNC_ENTRIES_PAGE_MAX_ITEMS &&
        entries.every((entry) => isBytesWithin(entry, LEDGER_SYNC_HEAD_MAX_BYTES)) &&
        typeof done === 'boolean' &&
        (done || entries.length > 0)
      );
    }
    case 'error':
      return (
        hasExactKeys(value, ['kind', 'code']) &&
        (CHECKPOINT_SYNC_ERROR_CODES as readonly unknown[]).includes(value['code'])
      );
    default:
      return false;
  }
}

function encodeCanonical(value: unknown): Uint8Array {
  const encoded = dagCbor.encode(value);
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}

/** 解碼並確認輸入就是該值的 canonical 編碼；不是時回 null。 */
function decodeCanonical(bytes: unknown, maximum: number): unknown {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maximum)
    return null;
  try {
    const decoded: unknown = dagCbor.decode(bytes);
    const canonical = encodeCanonical(decoded);
    if (
      canonical.byteLength !== bytes.byteLength ||
      !canonical.every((byte, index) => byte === bytes[index])
    )
      return null;
    return decoded;
  } catch {
    return null;
  }
}

/** 請求的 canonical bytes；形狀不合格拋 TypeError，超過請求位元組上限拋 RangeError。 */
export function encodeCheckpointSyncRequest(request: CheckpointSyncRequest): Uint8Array {
  if (!isRequest(request)) throw new TypeError('invalid checkpoint sync request');
  const bytes = encodeCanonical(request);
  if (bytes.byteLength > Protocol.ledger.CHECKPOINT_SYNC_REQUEST_MAX_BYTES)
    throw new RangeError('checkpoint sync request too large');
  return bytes;
}

/** 解碼不可信的請求 bytes；超過位元組上限、不是 canonical 編碼或形狀不合格時回 null。 */
export function decodeCheckpointSyncRequest(bytes: Uint8Array): CheckpointSyncRequest | null {
  const decoded = decodeCanonical(bytes, Protocol.ledger.CHECKPOINT_SYNC_REQUEST_MAX_BYTES);
  return isRequest(decoded) ? decoded : null;
}

/**
 * 回應的 canonical bytes；形狀不合格拋 TypeError，超過回應位元組上限拋 RangeError。
 * maxBytes 只能比 CHECKPOINT_SYNC_RESPONSE_MAX_BYTES 小。
 */
export function encodeCheckpointSyncResponse(
  response: CheckpointSyncResponse,
  maxBytes: number = Protocol.ledger.CHECKPOINT_SYNC_RESPONSE_MAX_BYTES,
): Uint8Array {
  if (!isResponse(response)) throw new TypeError('invalid checkpoint sync response');
  const bytes = encodeCanonical(response);
  if (bytes.byteLength > Math.min(maxBytes, Protocol.ledger.CHECKPOINT_SYNC_RESPONSE_MAX_BYTES))
    throw new RangeError('checkpoint sync response too large');
  return bytes;
}

/** 解碼不可信的回應 bytes；超過位元組上限、不是 canonical 編碼或形狀不合格時回 null。 */
export function decodeCheckpointSyncResponse(bytes: Uint8Array): CheckpointSyncResponse | null {
  const decoded = decodeCanonical(bytes, Protocol.ledger.CHECKPOINT_SYNC_RESPONSE_MAX_BYTES);
  return isResponse(decoded) ? decoded : null;
}

/** 寫出一個框（4 bytes 大端長度後接內容）。 */
export async function writeCheckpointSyncFrame(
  stream: SyncStream,
  bytes: Uint8Array,
): Promise<void> {
  await writeFrame(stream, bytes);
}

/**
 * 讀一個框。宣告長度超過 maxBytes 時在配置內容之前拋錯；長度為 0、stream 提前結束或框後還有
 * 多餘的 bytes 也拋錯。
 */
export async function readCheckpointSyncFrame(
  stream: SyncStream,
  maxBytes: number,
): Promise<Uint8Array> {
  const frame = await readFrame(stream, maxBytes);
  if (frame === null) throw new Error('checkpoint sync frame is empty');
  return frame;
}
