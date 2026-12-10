import { describe, expect, it, vi } from 'vitest';
import { verifySignedPayload } from '../core';
import { verifyPinRequest, NonceCache, type PinPayload } from './signed-request';
import {
  canonicalTestCid,
  cidV0Spelling,
  equivalentCidSpellings,
  unusableCidStrings,
} from '../scripts/cid-spellings.test-support';
import { makeSigner, signPinBody } from './auth.test-support';

// 驗章函式換成呼叫原實作的 spy，以觀測驗章是否發生；回傳值與原實作相同。
vi.mock('../core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core')>();
  return { ...actual, verifySignedPayload: vi.fn(actual.verifySignedPayload) };
});

const NOW = 1_700_000_000_000;
const CID_A = canonicalTestCid('signed-request a');
const CID_B = canonicalTestCid('signed-request b');
const CID_X = canonicalTestCid('signed-request x');

/** CIDv1 canonical base32 以外的各種寫法與無法使用的字串。 */
const nonCanonicalCids = (cid: string): readonly (readonly [string, string])[] => [
  ...equivalentCidSpellings(cid),
  ['CIDv0', cidV0Spelling(cid)],
  ...unusableCidStrings(cid),
];

describe('verifyPinRequest', () => {
  it.each(['part', 'track'] as const)('接受共享 API category：%s', async (category) => {
    const s = await makeSigner(1);
    const body = await signPinBody(
      s,
      { type: 'pinning-pin', cid: CID_A, category, sizeHintBytes: 1 },
      NOW,
    );
    expect(verifyPinRequest(body, NOW, new NonceCache()).ok).toBe(true);
  });

  it('拒絕共享 API 詞彙以外的 category，即使簽章本身正確', async () => {
    const s = await makeSigner(1);
    const body = await signPinBody(
      s,
      {
        type: 'pinning-pin',
        cid: CID_A,
        category: 'metrics-cardinality-bomb',
        sizeHintBytes: 1,
      } as unknown as PinPayload,
      NOW,
    );
    expect(verifyPinRequest(body, NOW, new NonceCache())).toEqual({
      ok: false,
      code: 'SIG_INVALID',
    });
  });

  it('合法 pin 請求通過並回 signer 與 payload', async () => {
    const s = await makeSigner(1);
    const body = await signPinBody(
      s,
      { type: 'pinning-pin', cid: CID_A, category: 'part', sizeHintBytes: 42 },
      NOW,
    );
    const r = verifyPinRequest(body, NOW, new NonceCache());
    expect(r).toMatchObject({ ok: true, signer: s.peerId, payload: { cid: CID_A } });
  });

  it('sizeHintBytes 必須是正整數；0 不再能通過簽章請求形狀檢查', async () => {
    const s = await makeSigner(1);
    const body = await signPinBody(
      s,
      { type: 'pinning-pin', cid: CID_A, category: 'part', sizeHintBytes: 0 },
      NOW,
    );
    expect(verifyPinRequest(body, NOW, new NonceCache())).toEqual({
      ok: false,
      code: 'SIG_INVALID',
    });
  });

  it('pin 簽章重放成 unpin＝拒（type 域分隔）', async () => {
    const s = await makeSigner(1);
    const body = await signPinBody(
      s,
      { type: 'pinning-pin', cid: CID_A, category: 'part', sizeHintBytes: 1 },
      NOW,
    );
    const replayedAsUnpin = { ...body, payload: { type: 'pinning-unpin', cid: CID_A } };
    expect(verifyPinRequest(replayedAsUnpin, NOW, new NonceCache()).ok).toBe(false);
  });

  it('時戳窗：±30s 恰界內過、+30,001ms 拒', async () => {
    const s = await makeSigner(1);
    const body = await signPinBody(s, { type: 'pinning-unpin', cid: CID_A }, NOW);
    expect(verifyPinRequest(body, NOW + 30_000, new NonceCache()).ok).toBe(true);
    expect(verifyPinRequest(body, NOW + 30_001, new NonceCache()).ok).toBe(false);
  });

  it('驗證通過回傳該請求的 nonce 與時戳，本身不收錄 nonce', async () => {
    const s = await makeSigner(1);
    const nonces = new NonceCache();
    const body = await signPinBody(s, { type: 'pinning-unpin', cid: CID_X }, NOW);
    const first = verifyPinRequest(body, NOW, nonces);
    expect(first).toMatchObject({ ok: true, nonce: body.nonce, timestamp: NOW });
    expect(nonces.has(s.peerId, body.nonce, NOW)).toBe(false);
    expect(verifyPinRequest(body, NOW, nonces).ok).toBe(true);
  });

  it('已收錄的 nonce 重送拒；不同 signer 同 nonce 各自獨立', async () => {
    const a = await makeSigner(1);
    const b = await makeSigner(2);
    const nonces = new NonceCache();
    const bodyA = await signPinBody(a, { type: 'pinning-unpin', cid: CID_X }, NOW);
    const verifiedA = verifyPinRequest(bodyA, NOW, nonces);
    if (!verifiedA.ok) throw new Error('expected the request to verify');
    expect(nonces.add(verifiedA.signer, verifiedA.nonce, verifiedA.timestamp)).toBe(true);
    expect(verifyPinRequest(bodyA, NOW, nonces).ok).toBe(false);
    const bodyB = await signPinBody(
      b,
      { type: 'pinning-unpin', cid: CID_X },
      NOW,
      // nonce 維持 Uint8Array：SignedBody.nonce 與 vendored SignedPayload<T> 介面一致，若轉型為
      // string 會因兩型別互不重疊而編譯失敗。
      (bodyA as { nonce: Uint8Array }).nonce,
    );
    expect(verifyPinRequest(bodyB, NOW, nonces).ok).toBe(true);
  });

  it('竄改 payload 任一欄＝SIG_INVALID', async () => {
    const s = await makeSigner(1);
    const body = await signPinBody(
      s,
      { type: 'pinning-pin', cid: CID_A, category: 'part', sizeHintBytes: 1 },
      NOW,
    );
    const tampered = {
      ...body,
      payload: { ...(body as { payload: object }).payload, cid: CID_B },
    };
    expect(verifyPinRequest(tampered, NOW, new NonceCache())).toEqual({
      ok: false,
      code: 'SIG_INVALID',
    });
  });

  it('簽章不符的請求不收錄 nonce：同 signer 同 nonce 的正確簽章請求隨後仍通過', async () => {
    const s = await makeSigner(1);
    const nonces = new NonceCache();
    const body = await signPinBody(s, { type: 'pinning-unpin', cid: CID_X }, NOW);
    const alteredSignature = {
      ...body,
      // 改動一個 byte，與原簽章必然不同；signer 與 nonce 相同
      signature: Uint8Array.from(body.signature, (b, i) => (i === 0 ? b ^ 0xff : b)),
    };
    expect(verifyPinRequest(alteredSignature, NOW, nonces).ok).toBe(false);
    expect(nonces.has(s.peerId, body.nonce, NOW)).toBe(false);
    expect(verifyPinRequest(body, NOW, nonces).ok).toBe(true);
  });

  it('pin 與 unpin 的 cid 只收 CIDv1 的 canonical base32；raw 與 dag-pb 都接受', async () => {
    const s = await makeSigner(1);
    for (const cid of [CID_A, canonicalTestCid('signed-request dag-pb', 'dag-pb')]) {
      const pin = await signPinBody(
        s,
        { type: 'pinning-pin', cid, category: 'part', sizeHintBytes: 1 },
        NOW,
      );
      const unpin = await signPinBody(s, { type: 'pinning-unpin', cid }, NOW);
      expect(verifyPinRequest(pin, NOW, new NonceCache()).ok, cid).toBe(true);
      expect(verifyPinRequest(unpin, NOW, new NonceCache()).ok, cid).toBe(true);
    }
  });

  it('簽章有效但 cid 不是 canonical base32 時回 SIG_INVALID，nonce 不被收錄', async () => {
    const s = await makeSigner(1);
    for (const [label, cid] of nonCanonicalCids(CID_A)) {
      const nonces = new NonceCache();
      const pin = await signPinBody(
        s,
        { type: 'pinning-pin', cid, category: 'part', sizeHintBytes: 1 },
        NOW,
      );
      const unpin = await signPinBody(s, { type: 'pinning-unpin', cid }, NOW);
      for (const body of [pin, unpin]) {
        expect(verifyPinRequest(body, NOW, nonces), label).toEqual({
          ok: false,
          code: 'SIG_INVALID',
        });
        expect(nonces.has(s.peerId, body.nonce, NOW), label).toBe(false);
      }
    }
  });

  it('cid 不是 canonical base32 時不進行簽章驗證；canonical cid 的請求各驗章一次', async () => {
    const s = await makeSigner(1);
    const verify = vi.mocked(verifySignedPayload);
    for (const [label, cid] of nonCanonicalCids(CID_A)) {
      const pin = await signPinBody(
        s,
        { type: 'pinning-pin', cid, category: 'part', sizeHintBytes: 1 },
        NOW,
      );
      const unpin = await signPinBody(s, { type: 'pinning-unpin', cid }, NOW);
      for (const body of [pin, unpin]) {
        verify.mockClear();
        expect(verifyPinRequest(body, NOW, new NonceCache()).ok, label).toBe(false);
        expect(verify, label).not.toHaveBeenCalled();
      }
    }
    const pin = await signPinBody(
      s,
      { type: 'pinning-pin', cid: CID_A, category: 'part', sizeHintBytes: 1 },
      NOW,
    );
    const unpin = await signPinBody(s, { type: 'pinning-unpin', cid: CID_A }, NOW);
    for (const body of [pin, unpin]) {
      verify.mockClear();
      expect(verifyPinRequest(body, NOW, new NonceCache()).ok).toBe(true);
      expect(verify).toHaveBeenCalledTimes(1);
    }
  });

  it('garbage body 不 throw：null／不成形物件／簽章欄非 Uint8Array 皆回 SIG_INVALID', () => {
    const nonces = new NonceCache();
    expect(verifyPinRequest(null, NOW, nonces)).toEqual({ ok: false, code: 'SIG_INVALID' });
    expect(verifyPinRequest({ a: 1 }, NOW, nonces)).toEqual({ ok: false, code: 'SIG_INVALID' });
    expect(
      verifyPinRequest(
        {
          payload: { type: 'pinning-unpin', cid: CID_X },
          timestamp: NOW,
          nonce: new Uint8Array(16),
          signer: 'peerX',
          signature: 'deadbeef', // 非 Uint8Array（例如漏做 wire 層 hex 解碼）——結構檢查應擋下、不拋例外
        },
        NOW,
        nonces,
      ),
    ).toEqual({ ok: false, code: 'SIG_INVALID' });
  });
});

describe('NonceCache', () => {
  it('TTL 逐出：add 後經過 2×容忍窗＋1ms，has() 回 false', () => {
    const nonces = new NonceCache();
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    expect(nonces.add('peerX', nonce, NOW)).toBe(true);
    expect(nonces.has('peerX', nonce, NOW)).toBe(true);
    // 容忍窗 30s；TTL＝2×容忍窗＝60s，故 60,001ms 後應已被剪枝逐出
    expect(nonces.has('peerX', nonce, NOW + 60_001)).toBe(false);
  });

  it('同一對 (signer, nonce) 第二次 add 回 false，紀錄仍在；不同 signer 同 nonce 可各自收錄', () => {
    const nonces = new NonceCache();
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    expect(nonces.add('peerX', nonce, NOW)).toBe(true);
    expect(nonces.add('peerX', nonce, NOW)).toBe(false);
    expect(nonces.has('peerX', nonce, NOW)).toBe(true);
    expect(nonces.add('peerY', nonce, NOW)).toBe(true);
  });

  it('硬頂 fail-closed：滿載時新項目被拒、既有項目不被逐出', () => {
    const nonces = new NonceCache(2); // 小值注入，不需真填協定常數的滿量
    const n1 = crypto.getRandomValues(new Uint8Array(16));
    const n2 = crypto.getRandomValues(new Uint8Array(16));
    const n3 = crypto.getRandomValues(new Uint8Array(16));
    expect(nonces.add('peerX', n1, NOW)).toBe(true);
    expect(nonces.add('peerX', n2, NOW)).toBe(true);
    // 滿載——與 vendored NonceSet.add 同語意：拒收新項目，不逐出任何既有項目
    expect(nonces.add('peerX', n3, NOW)).toBe(false);
    expect(nonces.has('peerX', n1, NOW)).toBe(true);
    expect(nonces.has('peerX', n2, NOW)).toBe(true);
    expect(nonces.has('peerX', n3, NOW)).toBe(false);
  });
});
