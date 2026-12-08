import { bases } from 'multiformats/basics';
import { base32 } from 'multiformats/bases/base32';
import { base58btc } from 'multiformats/bases/base58';
import { CID } from 'multiformats/cid';
import { identity } from 'multiformats/hashes/identity';
import { describe, expect, it } from 'vitest';
import {
  canonicalTestCid,
  cidV0Spelling,
  equivalentCidSpellings,
  unusableCidStrings,
} from '../scripts/cid-spellings.test-support';
import { DMCA_CID_INPUT_MAX_CHARS, normalizeDmcaCid } from './cid';

describe('normalizeDmcaCid', () => {
  const canonical = canonicalTestCid('normalize');

  it('canonical base32 字串原樣交回', () => {
    expect(normalizeDmcaCid(canonical)).toBe(canonical);
  });

  it.each(equivalentCidSpellings(canonical))('%s 正規化成 canonical base32', (_label, spelling) => {
    expect(normalizeDmcaCid(spelling)).toBe(canonical);
  });

  it('multiformats 的每一種 ASCII multibase 寫法都正規化成同一個 canonical base32', () => {
    const parsed = CID.parse(canonical);
    for (const codec of Object.values(bases)) {
      const spelling = parsed.toString(codec);
      if (!/^\p{ASCII}*$/u.test(spelling)) continue;
      expect(normalizeDmcaCid(spelling), codec.name).toBe(canonical);
    }
  });

  it('非 ASCII 的 multibase 寫法（base256emoji）拒收', () => {
    const spelling = CID.parse(canonical).toString(bases.base256emoji);
    expect(normalizeDmcaCid(spelling)).toBeNull();
  });

  it('CIDv0 轉成 codec 為 dag-pb 的 CIDv1', () => {
    const dagPb = canonicalTestCid('normalize dag-pb', 'dag-pb');
    const normalized = normalizeDmcaCid(cidV0Spelling(dagPb));
    expect(normalized).toBe(dagPb);
    expect(CID.parse(normalized!).code).toBe(0x70);
  });

  it.each([
    ...unusableCidStrings(canonical),
    ['只有空白', '   '],
    ['未知 multibase 前綴', `x${canonical.slice(1)}`],
    ['解出的位元組後面多出資料', CID.parse(canonical).toString(bases.base16) + '00'],
  ] as const)('%s 拒收', (_label, value) => {
    expect(normalizeDmcaCid(value)).toBeNull();
  });

  it('不帶前綴、Q 開頭而解出的是 CIDv1 時拒收', () => {
    const cidV1 = CID.createV1(0x55, identity.digest(new Uint8Array(122)));
    const spelling = base58btc.baseEncode(cidV1.bytes);
    expect(spelling.startsWith('Q')).toBe(true);
    expect(normalizeDmcaCid(`z${spelling}`)).toBe(cidV1.toString(base32));
    expect(normalizeDmcaCid(spelling)).toBeNull();
  });

  it('不是字串的值拒收', () => {
    for (const value of [undefined, null, 42, ['b'], { cid: canonical }])
      expect(normalizeDmcaCid(value)).toBeNull();
  });

  it('base2 寫法在輸入上限內；去除前後空白後超過輸入上限的字串拒收', () => {
    const base2 = CID.parse(canonical).toString(bases.base2);
    expect(base2.length).toBeLessThanOrEqual(DMCA_CID_INPUT_MAX_CHARS);
    expect(normalizeDmcaCid(base2)).toBe(canonical);
    expect(normalizeDmcaCid(`0${'0'.repeat(DMCA_CID_INPUT_MAX_CHARS)}`)).toBeNull();
  });

  it('canonical 恰為 256 字元的 CID 以 base2 寫出（1273 字元）時受理並正規化成同一個 canonical', () => {
    const longest = CID.createV1(0x55, identity.digest(new Uint8Array(154).fill(7)));
    const longestCanonical = longest.toString(base32);
    expect(longestCanonical).toHaveLength(256);
    const base2 = longest.toString(bases.base2);
    expect(base2).toHaveLength(1273);
    expect(normalizeDmcaCid(base2)).toBe(longestCanonical);
  });

  it.each([
    ['前後 tab', (cid: string) => `\t${cid}\t`],
    ['尾端換行', (cid: string) => `${cid}\n`],
    ['尾端 CRLF', (cid: string) => `${cid}\r\n`],
    ['tab 與換行包夾', (cid: string) => `\t\n${cid}\r\n\t`],
  ] as const)('%s 的 cid 去除後受理', (_label, wrap) => {
    expect(normalizeDmcaCid(wrap(canonical))).toBe(canonical);
    expect(normalizeDmcaCid(wrap(CID.parse(canonical).toString(bases.base2)))).toBe(canonical);
  });
});
