import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSignedMessage, publicKeyToPeerId, verifySignedPayload, type PeerId } from '../core';
import { base32UpperCaseAfterPrefix } from '../scripts/cid-spellings.test-support';
import {
  cleanupAll,
  confirmedNotice,
  makeService,
  validCounter,
  validNotice,
  dmcaTestCid,
  TEST_OBSERVATION,
} from './dmca.test-support';
import { mountDmcaRoutes } from './routes';
import { createDmcaInboxCrypto, decodeSignedInboxWire, type DmcaInboxCrypto } from './signed-inbox';
import type { DmcaService } from './service';
import type { DMCACounterNoticeV1, DMCANotice } from './types';

afterEach(async () => {
  await cleanupAll();
});

const ADMIN_TOKEN = 'secret-admin-token';

/** 建一顆完全不掛任何其他 handler 的 http.Server，路由全交給 mountDmcaRoutes，避免與其他
 * request listener 互相搶著回應同一個請求（見 routes.ts 檔頭關於多重 listener 共存的說明）。 */
function buildServer(svc: DmcaService, inboxCrypto = sampleInboxCrypto()): Server {
  const server = createServer();
  mountDmcaRoutes(server, svc, inboxCrypto, ADMIN_TOKEN, 'access:operator@example.org');
  return server;
}

function buildAccessTrustedServer(svc: DmcaService): Server {
  const server = createServer();
  mountDmcaRoutes(server, svc, sampleInboxCrypto(), ADMIN_TOKEN, 'self-hosted-admin', true);
  return server;
}

function buildAdminDocsServer(svc: DmcaService): Server {
  const server = createServer();
  mountDmcaRoutes(server, svc, sampleInboxCrypto(), ADMIN_TOKEN, 'self-hosted-admin', false, true);
  return server;
}

/** 不檢查收件匣回應簽章的路由測試所用的驗章與簽章；回應簽章固定為 64 個零位元組。 */
function sampleInboxCrypto(): DmcaInboxCrypto {
  return createDmcaInboxCrypto({
    providerId: 'sample-provider-peer' as PeerId,
    now: () => Date.now(),
    randomNonce: () => randomBytes(16),
    sign: () => Promise.resolve(new Uint8Array(64)),
  });
}

async function listen(server: Server): Promise<{ port: number; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('DMCA routes', () => {
  it('POST inbox 要求 requester 驗簽並回 provider-signed 的一頁摘要', async () => {
    const { svc, executor } = await makeService();
    const providerKey = await generateKeyPair('Ed25519');
    const providerId = publicKeyToPeerId(providerKey.publicKey.raw) as PeerId;
    const requesterKey = await generateKeyPair('Ed25519');
    const requesterId = publicKeyToPeerId(requesterKey.publicKey.raw) as PeerId;
    executor.uploaderPeerIds.set(dmcaTestCid('cid-inbox'), requesterId);
    const noticeId = await confirmedNotice(svc, [dmcaTestCid('cid-inbox')], 'untrusted-form-peer');
    const inboxCrypto = createDmcaInboxCrypto({
      providerId,
      now: () => Date.now(),
      randomNonce: () => randomBytes(16),
      sign: (message) => Promise.resolve(providerKey.sign(message)),
    });
    const payload = {
      type: 'open4wd-provider-dmca-inbox-request' as const,
      providerId,
      subjectPeerId: requesterId,
      before: null,
    };
    const timestamp = Date.now();
    const nonce = randomBytes(16);
    const signature = await requesterKey.sign(
      buildSignedMessage(payload, timestamp, nonce, requesterId),
    );
    const { port, close } = await listen(buildServer(svc, inboxCrypto));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/inbox`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          payload,
          timestamp,
          nonceHex: Buffer.from(nonce).toString('hex'),
          signer: requesterId,
          signatureHex: Buffer.from(signature).toString('hex'),
        }),
        signal: AbortSignal.timeout(1_000),
      });
      expect(res.status).toBe(200);
      const raw: unknown = await res.json();
      const signed = decodeSignedInboxWire<{ requestNonceHex: string; entries: unknown[] }>(raw);
      expect(signed?.signer).toBe(providerId);
      expect(signed === null ? false : verifySignedPayload(signed)).toBe(true);
      expect(signed?.payload.requestNonceHex).toBe(Buffer.from(nonce).toString('hex'));
      expect(signed?.payload.entries).toEqual([expect.objectContaining({ noticeId })]);
      expect(JSON.stringify(raw)).not.toContain('claimant@example.org');
      expect(JSON.stringify(raw)).not.toContain('untrusted-form-peer');
    } finally {
      await close();
    }
  });

  it('反通知驗證完整 payload 簽章、freshness 與 nonce replay，manual 則進人工覆核', async () => {
    const { svc, executor } = await makeService();
    const providerKey = await generateKeyPair('Ed25519');
    const providerId = publicKeyToPeerId(providerKey.publicKey.raw) as PeerId;
    const requesterKey = await generateKeyPair('Ed25519');
    const requesterId = publicKeyToPeerId(requesterKey.publicKey.raw) as PeerId;
    executor.uploaderPeerIds.set(dmcaTestCid('cid-counter-route'), requesterId);
    const noticeId = await confirmedNotice(svc, [dmcaTestCid('cid-counter-route')]);
    const now = Date.now();
    const inboxCrypto = createDmcaInboxCrypto({
      providerId,
      now: () => now,
      randomNonce: () => randomBytes(16),
      sign: (message) => Promise.resolve(providerKey.sign(message)),
    });
    const payload = validCounter(noticeId, [dmcaTestCid('cid-counter-route')]);
    const makeWire = async (timestamp: number, nonce: Uint8Array) => ({
      payload,
      timestamp,
      nonceHex: Buffer.from(nonce).toString('hex'),
      signer: requesterId,
      signatureHex: Buffer.from(
        await requesterKey.sign(buildSignedMessage(payload, timestamp, nonce, requesterId)),
      ).toString('hex'),
    });
    const nonce = randomBytes(16);
    const wire = await makeWire(now, nonce);
    const { port, close } = await listen(buildServer(svc, inboxCrypto));
    try {
      const submit = (body: unknown) =>
        fetch(`http://127.0.0.1:${port}/api/dmca/counter-notice`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const accepted = await submit({ mode: 'signed-uploader', signed: wire });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toMatchObject({
        status: 'received',
        identityStatus: 'verified-uploader-signature',
      });
      expect((await submit({ mode: 'signed-uploader', signed: wire })).status).toBe(401);
      const staleWire = await makeWire(now - 6 * 60_000, randomBytes(16));
      expect((await submit({ mode: 'signed-uploader', signed: staleWire })).status).toBe(401);
      const manual = await submit({ mode: 'manual-review', payload });
      expect(manual.status).toBe(200);
      expect(await manual.json()).toMatchObject({
        status: 'pending-identity-review',
        identityStatus: 'pending-identity-review',
      });
    } finally {
      await close();
    }
  });

  it('啟用時以本機資產提供 Swagger，且不持久化或預載 Admin token', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildAdminDocsServer(svc));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/admin/docs`, {
        signal: AbortSignal.timeout(2_000),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
      const html = await res.text();
      expect(html).toContain('/admin/assets/swagger-ui.css');
      expect(html).toContain('/admin/assets/swagger-ui-bundle.js');
      expect(html).toContain('/admin/assets/swagger-initializer.js');
      expect(html).not.toMatch(/https?:\/\//);
      expect(html).not.toContain(ADMIN_TOKEN);

      const initializer = await fetch(
        `http://127.0.0.1:${port}/admin/assets/swagger-initializer.js`,
      );
      expect(initializer.status).toBe(200);
      const script = await initializer.text();
      expect(script).toContain("url: '/api/dmca/openapi.json'");
      expect(script).toContain('persistAuthorization: false');
      expect(script).toContain('validatorUrl: null');
      expect(script).not.toContain('preauthorizeApiKey');
      expect(script).not.toContain(ADMIN_TOKEN);
    } finally {
      await close();
    }
  });

  it('Swagger 靜態資產只允許明確清單，不接受任意路徑', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildAdminDocsServer(svc));
    try {
      const css = await fetch(`http://127.0.0.1:${port}/admin/assets/swagger-ui.css`);
      expect(css.status).toBe(200);
      expect(css.headers.get('content-type')).toContain('text/css');
      expect((await css.text()).length).toBeGreaterThan(1_000);

      const unknown = await fetch(`http://127.0.0.1:${port}/admin/assets/../package.json`);
      expect(unknown.status).toBe(404);
    } finally {
      await close();
    }
  });

  it('GET /api/dmca/openapi.json 提供可供 Swagger/Postman 匯入的契約', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/openapi.json`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ openapi: '3.1.0' });
    } finally {
      await close();
    }
  });

  it('admin 端點缺 Authorization header → 401', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/admin/notices`);
      expect(res.status).toBe(401);
    } finally {
      await close();
    }
  });

  it('admin 端點 token 錯誤 → 403', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/admin/notices`, {
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(res.status).toBe(403);
    } finally {
      await close();
    }
  });

  it('admin 端點帶正確 Bearer token → 200', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/admin/notices`, {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ cases: [] });
    } finally {
      await close();
    }
  });

  it('admin 清單拒絕無效 status／limit，避免無界或不明確查詢', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      for (const query of ['status=unknown', 'limit=0', 'limit=101']) {
        const res = await fetch(`http://127.0.0.1:${port}/api/dmca/admin/notices?${query}`, {
          headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
        });
        expect(res.status).toBe(400);
      }
    } finally {
      await close();
    }
  });

  it('admin 詳情使用獨立受保護端點，且不洩漏一次性確認 token', async () => {
    const { svc } = await makeService();
    const { noticeId } = await svc.submitNotice(
      validNotice('detail@example.org'),
      TEST_OBSERVATION,
    );
    const { port, close } = await listen(buildServer(svc));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/admin/notices/${noticeId}`, {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).toContain('detail@example.org');
      expect(raw).not.toContain('confirmToken');
    } finally {
      await close();
    }
  });

  it('只有明確信任 Access/Tunnel 時才採用 Cloudflare 注入的操作者身分', async () => {
    const { svc, mail } = await makeService();
    const { noticeId } = await svc.submitNotice(validNotice(), TEST_OBSERVATION);
    await svc.confirmEmail(mail.lastConfirmToken());
    const { port, close } = await listen(buildAccessTrustedServer(svc));
    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/api/dmca/admin/notice/${noticeId}/decision`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${ADMIN_TOKEN}`,
            'content-type': 'application/json',
            'cf-access-authenticated-user-email': 'operator@example.org',
          },
          body: JSON.stringify({ action: 'restore', reason: 'erroneous notice reversal' }),
        },
      );
      expect(res.status).toBe(200);
      expect((await svc.getNotice(noticeId))?.decisionLog.at(-1)?.operatorId).toBe(
        'access:operator@example.org',
      );
    } finally {
      await close();
    }
  });

  it('GET /api/dmca/transparency → 200', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/transparency`);
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      expect(body).toMatchObject({ notices: 0, removed: 0 });
    } finally {
      await close();
    }
  });

  it('公開 POST 超過 payload 上限 → 413', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const oversized = 'x'.repeat(300_000);
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/notice`, {
        method: 'POST',
        body: oversized,
      });
      expect(res.status).toBe(413);
    } finally {
      await close();
    }
  });

  it('公開 POST 逾 per-IP 速率上限 → 429（前 5 次照常受理、第 6 次才擋）', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const body = JSON.stringify(validNotice());
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await fetch(`http://127.0.0.1:${port}/api/dmca/notice`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        statuses.push(res.status);
      }
      expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
      expect(statuses[5]).toBe(429);
    } finally {
      await close();
    }
  });

  it('POST /api/dmca/notice 成功受理，回傳 pending-email-confirm', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/notice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validNotice()),
      });
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      expect(body).toMatchObject({
        status: 'pending-email-confirm',
        estimatedProcessingTimeHours: 48,
      });
    } finally {
      await close();
    }
  });

  it('GET /api/dmca/notice/:id 帶 token 觸發確認並自動轉為 taken_down', async () => {
    const { svc, mail } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const submitRes = await fetch(`http://127.0.0.1:${port}/api/dmca/notice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validNotice()),
      });
      const { noticeId } = (await submitRes.json()) as { noticeId: string };
      const token = mail.lastConfirmToken();

      const res = await fetch(
        `http://127.0.0.1:${port}/api/dmca/notice/${noticeId}?token=${token}`,
      );
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      expect(body).toMatchObject({ id: noticeId, status: 'taken_down' });
    } finally {
      await close();
    }
  });

  it('GET /api/dmca/notice/:id 查無案卷 → 404', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/notice/does-not-exist`);
      expect(res.status).toBe(404);
    } finally {
      await close();
    }
  });

  it('POST /api/dmca/notice：伺服器觀測的 ipAddress 與 user-agent 存入案卷', async () => {
    const { svc } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/notice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'observed-agent' },
        body: JSON.stringify(validNotice()),
      });
      expect(res.status).toBe(200);
      const { noticeId } = (await res.json()) as { noticeId: string };
      const payload = (await svc.getNotice(noticeId))?.payload as DMCANotice;
      expect(payload.userAgent).toBe('observed-agent');
      expect(payload.ipAddress).toMatch(/127\.0\.0\.1/u);
    } finally {
      await close();
    }
  });

  it('POST /api/dmca/notice：請求內容不合格時回 400 invalid_body，不入庫、不寄信', async () => {
    const { svc, store, mail } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    const notice = validNotice() as unknown as Record<string, unknown>;
    const bodies: readonly (readonly [string, unknown])[] = [
      ['body 是陣列', [notice]],
      ['infringingContent 不是陣列', { ...notice, infringingContent: { cid: 'x' } }],
      ['自帶 ipAddress', { ...notice, ipAddress: '198.51.100.1' }],
      ['自帶 userAgent', { ...notice, userAgent: 'client-agent' }],
      [
        'cid 無法解析',
        {
          ...notice,
          infringingContent: [
            { type: 'part', cid: 'not-a-cid', url: 'https://example.org/p', description: 'd' },
          ],
        },
      ],
    ];
    try {
      for (const [label, body] of bodies) {
        const res = await fetch(`http://127.0.0.1:${port}/api/dmca/notice`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(res.status, label).toBe(400);
        expect(await res.json(), label).toEqual({ error: 'invalid_body' });
      }
      expect(await store.list()).toEqual([]);
      expect(mail.log).toEqual([]);
    } finally {
      await close();
    }
  });

  it('簽章模式的反通知以非 canonical 寫法的 cid 簽署：以原始內容驗簽成功，存放正規化後的 cid', async () => {
    const { svc, executor, store } = await makeService();
    const providerKey = await generateKeyPair('Ed25519');
    const providerId = publicKeyToPeerId(providerKey.publicKey.raw) as PeerId;
    const requesterKey = await generateKeyPair('Ed25519');
    const requesterId = publicKeyToPeerId(requesterKey.publicKey.raw) as PeerId;
    const canonical = dmcaTestCid('signed counter spelling');
    executor.uploaderPeerIds.set(canonical, requesterId);
    const noticeId = await confirmedNotice(svc, [canonical]);
    const spelling = ` ${base32UpperCaseAfterPrefix(canonical)} `;
    const payload = {
      ...validCounter(noticeId, []),
      takenDownContent: [{ cid: spelling, url: 'https://example.org/part/x', description: 'd' }],
    };
    const inboxCrypto = createDmcaInboxCrypto({
      providerId,
      now: () => Date.now(),
      randomNonce: () => randomBytes(16),
      sign: (message) => Promise.resolve(providerKey.sign(message)),
    });
    const timestamp = Date.now();
    const nonce = randomBytes(16);
    const signature = await requesterKey.sign(
      buildSignedMessage(payload, timestamp, nonce, requesterId),
    );
    const { port, close } = await listen(buildServer(svc, inboxCrypto));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dmca/counter-notice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'signed-uploader',
          signed: {
            payload,
            timestamp,
            nonceHex: Buffer.from(nonce).toString('hex'),
            signer: requesterId,
            signatureHex: Buffer.from(signature).toString('hex'),
          },
        }),
      });
      expect(res.status).toBe(200);
      const { counterNoticeId, identityStatus } = (await res.json()) as {
        counterNoticeId: string;
        identityStatus: string;
      };
      expect(identityStatus).toBe('verified-uploader-signature');
      const stored = (await store.get(counterNoticeId))?.payload as DMCACounterNoticeV1;
      expect(stored.takenDownContent.map(({ cid }) => cid)).toEqual([canonical]);
    } finally {
      await close();
    }
  });

  it('POST /api/dmca/counter-notice：原通知不是已下架狀態回 409 counter_not_eligible，CID 不屬於原通知回 400 invalid_body，皆不入庫', async () => {
    const { svc, store } = await makeService();
    const takenDownId = await confirmedNotice(svc, [dmcaTestCid('counter-own-cid')]);
    const pendingNotice = await svc.submitNotice(
      validNotice('pending-claimant@example.org'),
      TEST_OBSERVATION,
    );
    const { port, close } = await listen(buildServer(svc));
    const submit = (payload: DMCACounterNoticeV1) =>
      fetch(`http://127.0.0.1:${port}/api/dmca/counter-notice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'manual-review', payload }),
      });
    try {
      const notEligible = await submit(
        validCounter(pendingNotice.noticeId, [dmcaTestCid('counter-pending-cid')]),
      );
      expect(notEligible.status).toBe(409);
      expect(await notEligible.json()).toEqual({ error: 'counter_not_eligible' });

      const foreign = await submit(
        validCounter(takenDownId, [
          dmcaTestCid('counter-own-cid'),
          dmcaTestCid('counter-foreign-cid'),
        ]),
      );
      expect(foreign.status).toBe(400);
      expect(await foreign.json()).toEqual({ error: 'invalid_body' });

      expect((await store.list({})).filter((record) => record.type === 'counter-notice')).toEqual(
        [],
      );
    } finally {
      await close();
    }
  });

  it('POST /api/dmca/notice：CID 屬於服務自動 pin 的內容或換不出內容 CID 回 422，pin 記錄無法查詢回 503，皆不入庫、不寄信', async () => {
    const { svc, store, mail, executor } = await makeService();
    const { port, close } = await listen(buildServer(svc));
    const managed = dmcaTestCid('routes checkpoint body');
    const notice = validNotice();
    notice.infringingContent = [
      { type: 'part', cid: managed, url: 'https://example.org/p', description: 'listed' },
    ];
    const post = () =>
      fetch(`http://127.0.0.1:${port}/api/dmca/notice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(notice),
      });
    try {
      executor.resolutions.set(managed, { kind: 'service-managed' });
      const rejected = await post();
      expect(rejected.status).toBe(422);
      expect(await rejected.json()).toEqual({ error: 'service_managed_content' });

      executor.resolutions.set(managed, { kind: 'unresolved' });
      const unresolved = await post();
      expect(unresolved.status).toBe(422);
      expect(await unresolved.json()).toEqual({ error: 'content_unresolved' });

      executor.failNextResolve();
      const unavailable = await post();
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toEqual({ error: 'content_check_unavailable' });

      expect(await store.list()).toEqual([]);
      expect(mail.log).toEqual([]);
    } finally {
      await close();
    }
  });
});
