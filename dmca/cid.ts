/**
 * DMCA 收件時的 CID 正規化：通知與反通知表單上的 CID 字串在收件解碼時換成 CIDv1 的 canonical
 * base32 字串，之後的存放、比對與對外輸出都使用正規化後的值。
 */
import { bases } from 'multiformats/basics';
import { base32 } from 'multiformats/bases/base32';
import { base58btc } from 'multiformats/bases/base58';
import { CID } from 'multiformats/cid';
import { CID_STRING_MAX_CHARS, isCanonicalCid } from '../core';

/** multiformats 提供的全部 multibase，以前綴字元查詢。 */
const MULTIBASE_BY_PREFIX: ReadonlyMap<string, { decode(text: string): Uint8Array }> = new Map(
  Object.values(bases).map((codec) => [codec.prefix, codec.decoder]),
);

/**
 * 去除前後空白後的輸入長度上限（字元數）。正規化結果至多 {@link CID_STRING_MAX_CHARS} 字元，
 * 位元組數少於這個字元數；最冗長的 multibase（base2）每個位元組用 8 個字元，另加 1 個前綴字元。
 */
export const DMCA_CID_INPUT_MAX_CHARS = 1 + 8 * CID_STRING_MAX_CHARS;

const ASCII_ONLY = /^\p{ASCII}*$/u;

/**
 * 把表單上的 CID 字串正規化成 CIDv1 的 canonical base32 字串。
 *
 * 規則：只收 ASCII 字串；去除前後空白後不得為空、不得超過 {@link DMCA_CID_INPUT_MAX_CHARS}；
 * 接受 multiformats 全部 multibase 的寫法，以及不帶前綴、以 `Q` 開頭的 CIDv0 base58btc 字串；
 * 由解出的位元組重建 CID，CIDv0 轉成 CIDv1（codec 仍為 dag-pb）；輸出 base32 字串，且必須通過
 * {@link isCanonicalCid}（至多 {@link CID_STRING_MAX_CHARS} 字元）。
 *
 * @param value 不可信的值。
 * @returns 正規化後的字串；不合格時為 null。
 */
export function normalizeDmcaCid(value: unknown): string | null {
  if (typeof value !== 'string' || !ASCII_ONLY.test(value)) return null;
  const text = value.trim();
  if (text.length === 0 || text.length > DMCA_CID_INPUT_MAX_CHARS) return null;
  let cid: CID;
  try {
    if (text.startsWith('Q')) {
      cid = CID.decode(base58btc.baseDecode(text));
      if (cid.version !== 0) return null;
    } else {
      const decoder = MULTIBASE_BY_PREFIX.get(text[0]!);
      if (decoder === undefined) return null;
      cid = CID.decode(decoder.decode(text));
    }
  } catch {
    return null;
  }
  const v1 = cid.version === 0 ? cid.toV1() : cid;
  const canonical = CID.decode(v1.bytes).toString(base32);
  return isCanonicalCid(canonical) ? canonical : null;
}
