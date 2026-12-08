/**
 * 測試用的 CID 非 canonical 寫法：解析得出同一個 CID（或版本、codec 與 multihash 種類都相同的 CID）
 * 的字串，但不逐字等於該 CID 位元組以指定 multibase 編碼的標準寫法。僅供 *.spec.ts 使用。
 */
import { base36 } from 'multiformats/bases/base36';
import { base58btc } from 'multiformats/bases/base58';
import { CID } from 'multiformats/cid';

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
