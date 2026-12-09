import { randomBytes } from 'node:crypto';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { describe, expect, it } from 'vitest';
import { buildSignedMessage, publicKeyToPeerId, verifySignedPayload, type PeerId } from '../core';
import {
  createDmcaInboxCrypto,
  decodeSignedInboxWire,
  isInboxNoticeRequestPayload,
  isInboxPageRequestPayload,
  type DmcaInboxCrypto,
} from './signed-inbox';

const NOW = 1_700_000_000_000;
const NOTICE_ID = '01JF7Z8Q4M2N3P5R6S7T8V9W0X';

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;

async function peer(): Promise<{ key: KeyPair; id: PeerId }> {
  const key = await generateKeyPair('Ed25519');
  return { key, id: publicKeyToPeerId(key.publicKey.raw) as PeerId };
}

async function signWire(
  key: KeyPair,
  signer: PeerId,
  payload: unknown,
  timestamp = NOW,
  nonce: Uint8Array = randomBytes(16),
) {
  const signature = await key.sign(buildSignedMessage(payload, timestamp, nonce, signer));
  return {
    payload,
    timestamp,
    nonceHex: Buffer.from(nonce).toString('hex'),
    signer,
    signatureHex: Buffer.from(signature).toString('hex'),
  };
}

async function setup(): Promise<{
  crypto: DmcaInboxCrypto;
  providerId: PeerId;
  requester: { key: KeyPair; id: PeerId };
}> {
  const provider = await peer();
  const requester = await peer();
  const crypto = createDmcaInboxCrypto({
    providerId: provider.id,
    now: () => NOW,
    randomNonce: () => randomBytes(16),
    sign: (message) => Promise.resolve(provider.key.sign(message)),
  });
  return { crypto, providerId: provider.id, requester };
}

const pagePayload = (providerId: PeerId, subjectPeerId: PeerId, before: unknown = null) => ({
  type: 'open4wd-provider-dmca-inbox-request',
  providerId,
  subjectPeerId,
  before,
});

const noticePayload = (
  providerId: PeerId,
  subjectPeerId: PeerId,
  noticeId: unknown = NOTICE_ID,
) => ({
  type: 'open4wd-provider-dmca-inbox-notice-request',
  providerId,
  subjectPeerId,
  noticeId,
});

describe('收件匣請求的 payload 形狀', () => {
  const base = { type: 'open4wd-provider-dmca-inbox-request', providerId: 'p', subjectPeerId: 's' };

  it('清單請求：before 為 null 或 26 字元的大寫 ULID', () => {
    expect(isInboxPageRequestPayload({ ...base, before: null })).toBe(true);
    expect(isInboxPageRequestPayload({ ...base, before: NOTICE_ID })).toBe(true);
    for (const before of [
      NOTICE_ID.toLowerCase(),
      NOTICE_ID.slice(1),
      `${NOTICE_ID}0`,
      `${NOTICE_ID.slice(1)}I`,
      `${NOTICE_ID.slice(1)}U`,
      123,
      undefined,
    ]) {
      expect(isInboxPageRequestPayload({ ...base, before }), String(before)).toBe(false);
    }
  });

  it('清單請求：缺 before、多出的鍵、type 不符、providerId 或 subjectPeerId 不是字串皆不合格', () => {
    expect(isInboxPageRequestPayload(base)).toBe(false);
    expect(isInboxPageRequestPayload({ ...base, before: null, extra: 1 })).toBe(false);
    expect(
      isInboxPageRequestPayload({
        ...base,
        type: 'open4wd-provider-dmca-inbox-notice-request',
        before: null,
      }),
    ).toBe(false);
    expect(isInboxPageRequestPayload({ ...base, providerId: 1, before: null })).toBe(false);
    expect(isInboxPageRequestPayload({ ...base, subjectPeerId: null, before: null })).toBe(false);
    expect(isInboxPageRequestPayload(null)).toBe(false);
    expect(isInboxPageRequestPayload([base])).toBe(false);
  });

  it('明細請求：noticeId 必須是 ULID，鍵集合精確', () => {
    const notice = { ...base, type: 'open4wd-provider-dmca-inbox-notice-request' };
    expect(isInboxNoticeRequestPayload({ ...notice, noticeId: NOTICE_ID })).toBe(true);
    expect(isInboxNoticeRequestPayload({ ...notice, noticeId: NOTICE_ID.toLowerCase() })).toBe(
      false,
    );
    expect(isInboxNoticeRequestPayload({ ...notice, noticeId: null })).toBe(false);
    expect(isInboxNoticeRequestPayload(notice)).toBe(false);
    expect(isInboxNoticeRequestPayload({ ...notice, noticeId: NOTICE_ID, before: null })).toBe(
      false,
    );
    expect(isInboxNoticeRequestPayload({ ...base, noticeId: NOTICE_ID })).toBe(false);
  });
});

describe('收件匣請求的驗證', () => {
  it('清單請求通過時回傳 payload 與外層的 nonceHex；同一 nonce 再送為 invalid_signature', async () => {
    const { crypto, providerId, requester } = await setup();
    const wire = await signWire(requester.key, requester.id, pagePayload(providerId, requester.id));

    expect(crypto.verifyPageRequest(wire)).toEqual({
      ok: true,
      payload: pagePayload(providerId, requester.id),
      requestNonceHex: wire.nonceHex,
    });
    expect(crypto.verifyPageRequest(wire)).toEqual({ ok: false, error: 'invalid_signature' });
  });

  it('明細請求通過時回傳 payload 與外層的 nonceHex', async () => {
    const { crypto, providerId, requester } = await setup();
    const wire = await signWire(
      requester.key,
      requester.id,
      noticePayload(providerId, requester.id),
    );
    expect(crypto.verifyNoticeRequest(wire)).toEqual({
      ok: true,
      payload: noticePayload(providerId, requester.id),
      requestNonceHex: wire.nonceHex,
    });
  });

  it('簽章不符、時效外、外層格式不合、providerId 或 subjectPeerId 不符為 invalid_signature', async () => {
    const { crypto, providerId, requester } = await setup();
    const other = await peer();
    const valid = await signWire(
      requester.key,
      requester.id,
      pagePayload(providerId, requester.id),
    );
    const cases: readonly (readonly [string, unknown])[] = [
      [
        '簽署後改動 payload',
        { ...valid, payload: pagePayload(providerId, requester.id, NOTICE_ID) },
      ],
      [
        '時效外',
        await signWire(
          requester.key,
          requester.id,
          pagePayload(providerId, requester.id),
          NOW - 6 * 60_000,
        ),
      ],
      ['外層多出鍵', { ...valid, extra: true }],
      ['外層不是物件', 'text'],
      ['本體為空', undefined],
      [
        'providerId 不是本 provider',
        await signWire(requester.key, requester.id, pagePayload(other.id, requester.id)),
      ],
      [
        'subjectPeerId 不是簽署者',
        await signWire(requester.key, requester.id, pagePayload(providerId, other.id)),
      ],
    ];
    for (const [label, wire] of cases) {
      expect(crypto.verifyPageRequest(wire), label).toEqual({
        ok: false,
        error: 'invalid_signature',
      });
    }
  });

  it('驗章通過但 payload 形狀不合為 invalid_body', async () => {
    const { crypto, providerId, requester } = await setup();
    const pageCases: readonly unknown[] = [
      { ...pagePayload(providerId, requester.id), extra: 1 },
      pagePayload(providerId, requester.id, 'not-a-ulid'),
      noticePayload(providerId, requester.id),
    ];
    for (const payload of pageCases) {
      const wire = await signWire(requester.key, requester.id, payload);
      expect(crypto.verifyPageRequest(wire), JSON.stringify(payload)).toEqual({
        ok: false,
        error: 'invalid_body',
      });
    }
    const noticeCases: readonly unknown[] = [
      noticePayload(providerId, requester.id, NOTICE_ID.toLowerCase()),
      pagePayload(providerId, requester.id),
    ];
    for (const payload of noticeCases) {
      const wire = await signWire(requester.key, requester.id, payload);
      expect(crypto.verifyNoticeRequest(wire), JSON.stringify(payload)).toEqual({
        ok: false,
        error: 'invalid_body',
      });
    }
  });
});

describe('收件匣回應的簽章', () => {
  it('回應由 provider 簽章，requestNonceHex 在簽章範圍內：改動後驗章失敗', async () => {
    const { crypto, providerId, requester } = await setup();
    const wire = await crypto.signResponse({
      type: 'open4wd-provider-dmca-inbox-page',
      providerId,
      subjectPeerId: requester.id,
      generatedAt: NOW,
      requestNonceHex: 'ab'.repeat(16),
      before: null,
      entries: [],
      nextBefore: null,
    });
    const decoded = decodeSignedInboxWire(JSON.parse(JSON.stringify(wire)));
    expect(decoded?.signer).toBe(providerId);
    expect(decoded === null ? false : verifySignedPayload(decoded)).toBe(true);

    const altered = decodeSignedInboxWire({
      ...wire,
      payload: { ...wire.payload, requestNonceHex: 'cd'.repeat(16) },
    });
    expect(altered === null ? true : verifySignedPayload(altered)).toBe(false);
  });

  it('providerId 不是本 provider 的回應拒絕簽署', async () => {
    const { crypto, requester } = await setup();
    await expect(
      crypto.signResponse({
        type: 'open4wd-provider-dmca-inbox-page',
        providerId: requester.id,
        subjectPeerId: requester.id,
        generatedAt: NOW,
        requestNonceHex: 'ab'.repeat(16),
        before: null,
        entries: [],
        nextBefore: null,
      }),
    ).rejects.toThrow('providerId mismatch');
  });
});
