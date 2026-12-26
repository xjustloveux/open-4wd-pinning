import { sha256 } from '@noble/hashes/sha2.js';
import { base32 } from 'multiformats/bases/base32';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import type { CID } from '@open4wd/interfaces';

const DAG_CBOR_CODE = 0x71;
const RAW_CODE = 0x55;
const SHA2_256_CODE = 0x12;
const SHA2_256_BYTES = 32;

/** 共用 Ledger 內容 block 邊界接受的 byte 長度上限。 */
export const LEDGER_CONTENT_BLOCK_MAX_BYTES = 64 * 1024 * 1024;

/** CID 字串表示使用的 multibase：塊與作品的 CID 為 base32，條目 hash 與帳本位址為 base58btc。 */
export type CidStringBase = 'base32' | 'base58btc';

/** 解析出的 CID 是否符合呼叫端對版本、codec 或雜湊的要求。 */
export type CidRequirement = (cid: MultiformatsCID) => boolean;

/** CID 字串合乎 multibase 的語法，卻不符合呼叫端要求或不是標準寫法。 */
export class NonCanonicalCidStringError extends TypeError {
  constructor() {
    super('CID string is not in the required canonical form');
    this.name = 'NonCanonicalCidStringError';
  }
}

const anyCid: CidRequirement = () => true;

/**
 * 要求 CID 為第 1 版。
 *
 * @param cid 解析出的 CID。
 * @returns 第 1 版時為 true。
 */
export const isCidV1: CidRequirement = (cid) => cid.version === 1;

/**
 * 建立 CID 要求：第 1 版、sha2-256（32 bytes），且 codec 為指定的其中之一。
 *
 * @param codecs 允許的 multicodec 代碼。
 * @returns 可交給 {@link requireCanonicalCidString} 的要求。
 */
export const sha256V1CidWithCodec =
  (...codecs: readonly number[]): CidRequirement =>
  (cid) =>
    cid.version === 1 &&
    codecs.includes(cid.code) &&
    cid.multihash.code === SHA2_256_CODE &&
    cid.multihash.size === SHA2_256_BYTES;

const isDagCborSha256V1 = sha256V1CidWithCodec(DAG_CBOR_CODE);

/**
 * 解析 CID 字串並要求它是 canonical 字串，否則拋錯。canonical 字串逐字等於該 CID 位元組以指定
 * multibase 的標準寫法：base32 為 `b` 前綴、小寫、不補 `=`；base58btc 的 CIDv1 為 `z` 前綴，
 * CIDv0 為不帶前綴的 `Qm` 字串。
 *
 * 先檢查 `requirement`，通過後才比對寫法。`CID.parse` 會把輸入字串留作該 CID 的字串表示，
 * `toString` 直接回傳它，所以比對時先由位元組重建 CID 再編碼。
 *
 * @param value 不可信的字串。
 * @param base 要求的 multibase。
 * @param requirement 對解析出的 CID 的額外要求；預設不限。
 * @returns 解析出的 CID。
 * @throws NonCanonicalCidStringError 不符合 `requirement` 或不是標準寫法。
 * @throws Error 字串無法以指定 multibase 解析為 CID（multiformats 拋出的錯誤）。
 */
export function requireCanonicalCidString(
  value: string,
  base: CidStringBase,
  requirement: CidRequirement = anyCid,
): MultiformatsCID {
  const codec = base === 'base32' ? base32 : base58btc;
  const cid = MultiformatsCID.parse(value, codec);
  if (!requirement(cid) || MultiformatsCID.decode(cid.bytes).toString(codec) !== value)
    throw new NonCanonicalCidStringError();
  return cid;
}

/**
 * 與 {@link requireCanonicalCidString} 同規則，不合格時回 null 而不拋錯。
 *
 * @param value 不可信的值。
 * @param base 要求的 multibase。
 * @param requirement 對解析出的 CID 的額外要求；預設不限。
 * @returns 合格時回解析出的 CID；不是字串、無法解析、不符合要求或不是標準寫法時回 null。
 */
export function parseCanonicalCidString(
  value: unknown,
  base: CidStringBase,
  requirement: CidRequirement = anyCid,
): MultiformatsCID | null {
  if (typeof value !== 'string') return null;
  try {
    return requireCanonicalCidString(value, base, requirement);
  } catch {
    return null;
  }
}

/** 帳本事件與 pinning 請求中 CID 字串的長度上限（字元數）。 */
export const CID_STRING_MAX_CHARS = 256;

/**
 * 值是否為 canonical CIDv1 字串：不限 codec 與雜湊，須為標準 base32 寫法（見
 * {@link requireCanonicalCidString}），長度至多 {@link CID_STRING_MAX_CHARS} 字元。帳本事件的 CID
 * 欄位與 pinning 的 pin／unpin 請求共用這個判定。
 *
 * @param value 不可信的值。
 * @returns 合格時為 true。
 */
export function isCanonicalCid(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > CID_STRING_MAX_CHARS) return false;
  return parseCanonicalCidString(value, 'base32', isCidV1) !== null;
}

/**
 * 值是否為 dag-cbor 區塊的 canonical CID：CIDv1、dag-cbor、sha2-256（32 bytes），以標準 base32 字串
 * 表示（見 {@link requireCanonicalCidString}）。
 *
 * @param value 不可信的值。
 * @returns 合格時為 true。
 */
export function isCanonicalDagCborCid(value: unknown): value is CID {
  return parseCanonicalCidString(value, 'base32', isDagCborSha256V1) !== null;
}

/**
 * 值是否為 canonical 形的條目 hash：CIDv1、dag-cbor、sha2-256（32 bytes），以標準 base58btc 字串表示
 * （見 {@link requireCanonicalCidString}）。
 *
 * @param value 不可信的值。
 * @returns 合格時為 true。
 */
export function isCanonicalEntryHash(value: unknown): value is string {
  return parseCanonicalCidString(value, 'base58btc', isDagCborSha256V1) !== null;
}

function cidOfCodecBytes(codec: number, bytes: Uint8Array): CID {
  const realm = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const digest = Digest.create(SHA2_256_CODE, sha256(realm));
  return MultiformatsCID.createV1(codec, digest).toString() as CID;
}

/** 以 CIDv1(dag-cbor, sha2-256) 定址的 canonical DAG-CBOR bytes。 */
export function cidOfDagCborBytes(bytes: Uint8Array): CID {
  return cidOfCodecBytes(DAG_CBOR_CODE, bytes);
}

/** 以 CIDv1(raw, sha2-256) 定址的不透明 bytes。 */
export function cidOfRawBytes(bytes: Uint8Array): CID {
  return cidOfCodecBytes(RAW_CODE, bytes);
}

/** 依 CID 驗證 bytes，同時保留 CID 宣告的 multicodec。 */
export function cidMatchesBytes(cid: CID, bytes: Uint8Array): boolean {
  try {
    const parsed = MultiformatsCID.parse(cid);
    return parsed.equals(MultiformatsCID.parse(cidOfCodecBytes(parsed.code, bytes)));
  } catch {
    return false;
  }
}
