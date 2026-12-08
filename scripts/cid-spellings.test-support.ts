/**
 * 測試用的 CID 非 canonical 寫法：解析得出同一個 CID（或版本、codec 與 multihash 種類都相同的 CID）
 * 的字串，但不逐字等於該 CID 位元組以指定 multibase 編碼的標準寫法。僅供 *.spec.ts 使用。
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { base16 } from 'multiformats/bases/base16';
import { base32 } from 'multiformats/bases/base32';
import { base36 } from 'multiformats/bases/base36';
import { base58btc } from 'multiformats/bases/base58';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { identity } from 'multiformats/hashes/identity';

const RAW_CODE = 0x55;
const DAG_PB_CODE = 0x70;
const SHA2_256_CODE = 0x12;

/** base58btc 字母表以外、碼位大於 255 的字元。 */
export const OUTSIDE_BASE58_ALPHABET = 'Ā';

/**
 * base32 CID 字串在 `b` 前綴之後全部換成大寫。
 *
 * @param cid 標準 base32 字串。
 * @returns 解析得出同一個 CID 的大寫寫法。
 */
export function base32UpperCaseAfterPrefix(cid: string): string {
  return `b${cid.slice(1).toUpperCase()}`;
}

/**
 * base32 CID 字串尾端補上 `=`。
 *
 * @param cid 標準 base32 字串。
 * @returns 解析得出同一個 CID 的補位寫法。
 */
export function base32Padded(cid: string): string {
  return `${cid}=`;
}

/**
 * 同一個 CIDv1 的 base36 寫法（`k` 前綴）。
 *
 * @param cid 任一 multibase 的 CIDv1 字串。
 * @returns base36 寫法。
 */
export function base36Spelling(cid: string): string {
  return CID.decode(CID.parse(cid, cid.startsWith('z') ? base58btc : undefined).bytes).toString(
    base36,
  );
}

/**
 * base58btc CID 字串中某一個字元換成字母表以外的字元，且 multiformats 仍解析得出版本、codec 與
 * multihash 種類與長度都相同的 CID。由尾端往前找第一個符合的位置。
 *
 * @param cid 標準 base58btc 字串（`z` 前綴）。
 * @returns 含字母表以外字元、仍可解析的字串。
 * @throws Error 找不到符合的位置。
 */
export function base58WithCharOutsideAlphabet(cid: string): string {
  const original = CID.parse(cid, base58btc);
  for (let index = cid.length - 1; index > 0; index--) {
    const candidate = `${cid.slice(0, index)}${OUTSIDE_BASE58_ALPHABET}${cid.slice(index + 1)}`;
    try {
      const parsed = CID.parse(candidate, base58btc);
      if (
        parsed.version === original.version &&
        parsed.code === original.code &&
        parsed.multihash.code === original.multihash.code &&
        parsed.multihash.size === original.multihash.size
      )
        return candidate;
    } catch {
      // 這個位置換字元後無法解析，改試前一個位置。
    }
  }
  throw new Error('no parseable spelling with a character outside the base58 alphabet');
}

/**
 * 由標籤決定的 canonical CIDv1 字串：multihash 為標籤 UTF-8 位元組的 sha2-256，以標準 base32 表示。
 *
 * @param label 標籤；不同標籤得到不同 CID。
 * @param codec CID 的 codec；預設 raw。
 * @returns canonical base32 字串。
 */
export function canonicalTestCid(label: string, codec: 'raw' | 'dag-pb' = 'raw'): string {
  const digest = Digest.create(SHA2_256_CODE, sha256(new TextEncoder().encode(label)));
  return CID.createV1(codec === 'raw' ? RAW_CODE : DAG_PB_CODE, digest).toString(base32);
}

/**
 * 與 CID 相同 multihash 的 CIDv0 字串（不帶前綴的 `Qm…`）。
 *
 * @param cid canonical base32 字串；multihash 須為 sha2-256。
 * @returns CIDv0 字串。
 */
export function cidV0Spelling(cid: string): string {
  return CID.createV0(CID.parse(cid).multihash as Digest.Digest<0x12, 32>).toString();
}

/**
 * 解析得出同一個 CIDv1、但不是 canonical base32 的寫法。
 *
 * @param cid canonical base32 字串。
 * @returns 標籤與寫法。
 */
export function equivalentCidSpellings(cid: string): readonly (readonly [string, string])[] {
  const parsed = CID.parse(cid);
  return [
    ['b 之後大寫', base32UpperCaseAfterPrefix(cid)],
    ['整串大寫', cid.toUpperCase()],
    ['補 = 的 base32', base32Padded(cid)],
    ['base36', base36Spelling(cid)],
    ['base58btc', parsed.toString(base58btc)],
    ['base16', parsed.toString(base16)],
    ['前後空白', ` ${cid} `],
  ];
}

/** 以 identity multihash 包住 200 個位元組的 CIDv1：base32 寫法超過 256 字元。 */
export function overlongIdentityCid(): string {
  return CID.createV1(RAW_CODE, identity.digest(new Uint8Array(200).fill(7))).toString(base32);
}

/**
 * 無法當作 CID 使用的字串：夾非 ASCII 字元、前後為非 ASCII 的空白、空字串、超長的 identity CID
 * 與長串無意義字元。
 *
 * @param cid canonical base32 字串，用來產生夾非 ASCII 字元的寫法。
 * @returns 標籤與字串。
 */
export function unusableCidStrings(cid: string): readonly (readonly [string, string])[] {
  return [
    ['夾非 ASCII 字元', `${cid.slice(0, 10)}é${cid.slice(10)}`],
    ['前後為非 ASCII 的空白', `\u00a0${cid}\u3000`],
    ['空字串', ''],
    ['超長的 identity CID', overlongIdentityCid()],
    ['長串無意義字元', `b${'a'.repeat(5_000)}`],
  ];
}
