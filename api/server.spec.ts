import { connect } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { base58btc } from 'multiformats/bases/base58';
import * as raw from 'multiformats/codecs/raw';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  base32Padded,
  base32UpperCaseAfterPrefix,
  base36Spelling,
  base58WithCharOutsideAlphabet,
  canonicalTestCid,
  cidV0Spelling,
} from '../scripts/cid-spellings.test-support';
import { QuotaLedger, type PinRecord } from '../pinning';
import { kuboBlockNotFoundError } from '../pinning/kubo-not-found.test-support';
import { NonceCache } from '../auth';
import { createApiServer, PinResourceLimitError, type ApiDeps, type PinExecutor } from './server';
import { makeSigner, signedPin, signedUnpin, STUB_CONTENT, stubDeps } from './api.test-support';

let base = '';
let deps: ReturnType<typeof stubDeps>;
let server: Awaited<ReturnType<typeof createApiServer>>;

beforeAll(async () => {
  deps = stubDeps();
  server = createApiServer(deps);
  base = `http://127.0.0.1:${await server.ready}`;
});
afterAll(() => server.close());

describe('管理 API', () => {
  it.each([
    ['成功回應', '/provider', 200],
    ['錯誤回應', '/not-found', 404],
  ] as const)('%s 套用 canonical pinning security headers', async (_name, path, status) => {
    const response = await fetch(`${base}${path}`);

    expect(response.status).toBe(status);
    expect(Object.fromEntries(response.headers.entries())).toMatchObject({
      'content-security-policy':
        "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-opener-policy': 'same-origin',
      'permissions-policy': 'geolocation=(), microphone=(), camera=()',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'strict-transport-security': 'max-age=31536000; includeSubDomains; preload',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    });
  });

  it('GET /stats 回 quota admission 可觀測欄位', async () => {
    const body = (await (await fetch(`${base}/stats`)).json()) as Record<string, unknown>;
    for (const k of [
      'node_id',
      'version',
      'uptime',
      'total_pinned_count',
      'total_size_bytes',
      'available_space_bytes',
      'ipfs_cluster_peers',
      'last_sync_timestamp',
      'accepting_pins',
      'quota_used_bytes',
      'quota_limit_bytes',
    ])
      expect(body).toHaveProperty(k);
  });

  it('GET /provider 公開正交能力，DMCA disabled 不影響 UGC', async () => {
    const response = await fetch(`${base}/provider`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      schema_version: 1,
      provider_id: 'test-node',
      capabilities: {
        ugc_read: {
          enabled: true,
          content_profile: {
            id: 'open4wd-unixfs-1m-balanced-v1',
            root_codecs: ['raw', 'dag-pb'],
            multihash: 'sha2-256',
            chunk_bytes: 1_048_576,
            max_logical_bytes: 83_886_080,
            max_blocks: 81,
          },
          retrieval: {
            root_scoped_block_api: true,
            path_template: '/api/ugc/{rootCid}/blocks/{blockCid}',
            car_v1: false,
            cors: 'operator-allowlist',
          },
        },
        ugc_write: { enabled: true, authorization: 'operator-policy' },
        legal_notice: { enabled: false },
        counter_notice: { enabled: false },
        transparency: { enabled: false },
      },
      declarations: {
        designated_agent_registration: 'not-declared',
        safe_harbor_eligibility: 'not-asserted',
      },
      policies: {},
    });
  });

  it('UGC write disabled 只拒絕 /pin，仍允許 /unpin 清理', async () => {
    const localDeps = stubDeps({
      config: {
        provider: {
          ugcReadEnabled: true,
          ugcWriteEnabled: false,
          legalNoticeEnabled: false,
          counterNoticeEnabled: false,
          transparencyEnabled: false,
          designatedAgentRegistration: 'not-declared',
        },
      },
    });
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const pin = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(
          await signedPin(localDeps.whitelisted, canonicalTestCid('bafyDisabled')),
        ),
      });
      const unpin = await fetch(`${localBase}/unpin`, {
        method: 'POST',
        body: JSON.stringify(
          await signedUnpin(localDeps.whitelisted, canonicalTestCid('bafyDisabled')),
        ),
      });

      expect(pin.status).toBe(403);
      await expect(pin.json()).resolves.toEqual({ error: 'CAPABILITY_DISABLED' });
      expect(unpin.status).toBe(200);
    } finally {
      await localServer.close();
    }
  });

  it('POST /pin：合法簽章＋白名單＝200 且 cluster 收到 metadata（signer/source=api）', async () => {
    const res = await fetch(`${base}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(deps.whitelisted, canonicalTestCid('bafyOK'))),
    });
    expect(res.status).toBe(200);
    expect(deps.cluster.pinned[0]).toMatchObject({
      cid: canonicalTestCid('bafyOK'),
      meta: {
        source: 'api',
        signers: [deps.whitelisted.peerId],
        logicalSizeBytes: 1024,
      },
    });
    expect(deps.cluster.pinned[0]?.meta).not.toHaveProperty('physicalSizeBytes');
    expect(deps.quota.recordPinCalls.at(-1)).toMatchObject({
      cid: canonicalTestCid('bafyOK'),
      meta: { logicalSizeBytes: 1024 },
    });
  });

  it('未授權 signer＝403 NOT_AUTHORIZED；黑名單 CID＝403 BLACKLISTED；壞簽章＝403 SIG_INVALID', async () => {
    expect(
      (
        await fetch(`${base}/pin`, {
          method: 'POST',
          body: JSON.stringify(await signedPin(deps.stranger, canonicalTestCid('bafyOK'))),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/pin`, {
          method: 'POST',
          body: JSON.stringify(await signedPin(deps.whitelisted, deps.blacklistedCid)),
        })
      ).status,
    ).toBe(403);
    const bad = await signedPin(deps.whitelisted, canonicalTestCid('bafyOK'));
    (bad as { signatureHex: string }).signatureHex = '00'.repeat(64);
    expect((await fetch(`${base}/pin`, { method: 'POST', body: JSON.stringify(bad) })).status).toBe(
      403,
    );
  });

  it('超配額＝507；body 超 1 MiB＝413；每 IP 逾率＝429', async () => {
    deps.quota.nextVerdict = { allowed: false, reason: 'global-size' };
    expect(
      (
        await fetch(`${base}/pin`, {
          method: 'POST',
          body: JSON.stringify(await signedPin(deps.whitelisted, canonicalTestCid('bafyOK'))),
        })
      ).status,
    ).toBe(507);
    expect(
      (await fetch(`${base}/pin`, { method: 'POST', body: 'x'.repeat(1_048_577) })).status,
    ).toBe(413);
  });

  it('GET /list 不再公開，回 404 且不得列舉 cluster inventory', async () => {
    const listCallsBefore = deps.cluster.listCalls;
    const response = await fetch(`${base}/list`);

    await expect(response.json()).resolves.toEqual({ error: 'NOT_FOUND' });
    expect(response.status).toBe(404);
    expect(deps.cluster.listCalls).toBe(listCallsBefore);
  });
});

describe('pin／unpin 的 cid 寫法', () => {
  it('cid 不是 CIDv1 的 canonical base32 時 pin 與 unpin 都回 403 SIG_INVALID，不查黑名單、不查 Cluster、不準備 pin、不 unpin', async () => {
    const baseDeps = stubDeps();
    const isBlacklisted = vi.fn((cid: string) => cid === baseDeps.blacklistedCid);
    const preparePin = vi.fn(baseDeps.pinExecutor.preparePin);
    const unpin = vi.fn(baseDeps.pinExecutor.unpin);
    const localDeps = {
      ...baseDeps,
      denyList: { isBlacklisted, isRetired: () => false },
      pinExecutor: { ...baseDeps.pinExecutor, preparePin, unpin },
    };
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    const pinnable = canonicalTestCid('pin spelling target');
    // 各種寫法的完整矩陣在 signed-request 的測試；這裡以代表案例確認 HTTP 路徑的回應與下游呼叫。
    const cases: readonly (readonly [string, string])[] = [
      ['b 之後大寫', base32UpperCaseAfterPrefix(pinnable)],
      ['base58btc', CID.parse(pinnable).toString(base58btc)],
      ['CIDv0', cidV0Spelling(pinnable)],
      ['無法解析的字串', 'not-a-cid'],
    ];
    try {
      for (const [label, cid] of cases) {
        const pin = await fetch(`${localBase}/pin`, {
          method: 'POST',
          body: JSON.stringify(await signedPin(localDeps.whitelisted, cid)),
        });
        expect(pin.status, `pin ${label}`).toBe(403);
        expect(await pin.json(), `pin ${label}`).toEqual({ error: 'SIG_INVALID' });
        const unpinResponse = await fetch(`${localBase}/unpin`, {
          method: 'POST',
          body: JSON.stringify(await signedUnpin(localDeps.whitelisted, cid)),
        });
        expect(unpinResponse.status, `unpin ${label}`).toBe(403);
        expect(await unpinResponse.json(), `unpin ${label}`).toEqual({ error: 'SIG_INVALID' });
      }
      const listedCidNonCanonical = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(
          await signedPin(
            localDeps.whitelisted,
            base32UpperCaseAfterPrefix(baseDeps.blacklistedCid),
          ),
        ),
      });
      expect(listedCidNonCanonical.status).toBe(403);
      await expect(listedCidNonCanonical.json()).resolves.toEqual({ error: 'SIG_INVALID' });
      expect(isBlacklisted).not.toHaveBeenCalled();
      expect(localDeps.cluster.getCalls).toBe(0);
      expect(preparePin).not.toHaveBeenCalled();
      expect(unpin).not.toHaveBeenCalled();
      expect(localDeps.cluster.unpinned).toEqual([]);

      const accepted = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(await signedPin(localDeps.whitelisted, pinnable)),
      });
      expect(accepted.status).toBe(200);
      expect(isBlacklisted).toHaveBeenCalledWith(pinnable);
    } finally {
      await localServer.close();
    }
  });
});

describe('root-scoped UGC retrieval', () => {
  async function fixture(label: string): Promise<{ cid: string; bytes: Uint8Array }> {
    const bytes = new TextEncoder().encode(label);
    return { cid: CID.createV1(raw.code, await sha256.digest(bytes)).toString(), bytes };
  }

  it('只有啟用 read、合法 root traversal membership 且未被 deny 的 block 能讀取', async () => {
    const root = await fixture('root block');
    const child = await fixture('child block');
    const outsider = await fixture('other root block');
    const baseDeps = stubDeps();
    const blockGet = vi.fn(async (cid: string) => {
      if (cid === root.cid) return root.bytes;
      if (cid === child.cid) return child.bytes;
      throw new Error('missing');
    });
    const localDeps = {
      ...baseDeps,
      quota: {
        ...baseDeps.quota,
        hasRootBlock: (rootCid: string, blockCid: string) =>
          rootCid === root.cid && (blockCid === root.cid || blockCid === child.cid),
      },
      kubo: { ...baseDeps.kubo, blockGet },
    };
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const allowed = await fetch(`${localBase}/api/ugc/${root.cid}/blocks/${child.cid}`);
      expect(allowed.status).toBe(200);
      expect(new Uint8Array(await allowed.arrayBuffer())).toEqual(child.bytes);

      expect((await fetch(`${localBase}/api/ugc/${outsider.cid}/blocks/${child.cid}`)).status).toBe(
        404,
      );
      expect((await fetch(`${localBase}/api/ugc/${root.cid}/blocks/${outsider.cid}`)).status).toBe(
        404,
      );
      expect(blockGet).toHaveBeenCalledTimes(1);
    } finally {
      await localServer.close();
    }
  });

  it('root 與 block 只接受 CIDv1 的 canonical base32 字串，同一個 CID 的其他寫法回 400 且不查索引', async () => {
    const root = await fixture('canonical root');
    const child = await fixture('canonical child');
    const cidV0 = CID.createV0(await sha256.digest(child.bytes)).toString();
    const hasRootBlock = vi.fn(() => true);
    const blockGet = vi.fn(async () => child.bytes);
    const baseDeps = stubDeps();
    const localServer = createApiServer({
      ...baseDeps,
      quota: { ...baseDeps.quota, hasRootBlock },
      kubo: { ...baseDeps.kubo, blockGet },
    });
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    const request = (rootCid: string, blockCid: string): Promise<Response> =>
      fetch(
        `${localBase}/api/ugc/${encodeURIComponent(rootCid)}/blocks/${encodeURIComponent(blockCid)}`,
      );
    /** 斷言回 400 與 INVALID_CID_PATH。 */
    const expectInvalidPath = async (
      rootCid: string,
      blockCid: string,
      label: string,
    ): Promise<void> => {
      const response = await request(rootCid, blockCid);
      expect(response.status, label).toBe(400);
      expect(await response.json(), label).toEqual({ error: 'INVALID_CID_PATH' });
    };
    try {
      const spellingsOf = (cid: string): readonly (readonly [string, string])[] => {
        const base58 = CID.parse(cid).toString(base58btc);
        return [
          ['大寫 base32', base32UpperCaseAfterPrefix(cid)],
          ['補 = 的 base32', base32Padded(cid)],
          ['base36', base36Spelling(cid)],
          ['base58btc', base58],
          ['base58btc 夾字母表以外的字元', base58WithCharOutsideAlphabet(base58)],
          ['前後空白', ` ${cid} `],
        ];
      };
      for (const [label, spelling] of spellingsOf(root.cid))
        await expectInvalidPath(spelling, child.cid, `root ${label}`);
      for (const [label, spelling] of spellingsOf(child.cid))
        await expectInvalidPath(root.cid, spelling, `block ${label}`);
      await expectInvalidPath(root.cid, cidV0, 'block CIDv0');
      expect(hasRootBlock).not.toHaveBeenCalled();
      expect(blockGet).not.toHaveBeenCalled();

      expect((await request(root.cid, child.cid)).status).toBe(200);
      expect(hasRootBlock).toHaveBeenCalledWith(root.cid, child.cid);
    } finally {
      await localServer.close();
    }
  });

  it('ugc_read disabled、blacklisted root、無效 CID 與 Kubo miss 都 fail closed', async () => {
    const root = await fixture('disabled root');
    const disabledDeps = stubDeps({
      config: {
        provider: {
          ugcReadEnabled: false,
          ugcWriteEnabled: true,
          legalNoticeEnabled: false,
          counterNoticeEnabled: false,
          transparencyEnabled: false,
          designatedAgentRegistration: 'not-declared',
        },
      },
    });
    const localServer = createApiServer({
      ...disabledDeps,
      quota: { ...disabledDeps.quota, hasRootBlock: () => true },
      kubo: {
        ...disabledDeps.kubo,
        blockGet: async () => {
          throw new Error('missing');
        },
      },
    });
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      expect((await fetch(`${localBase}/api/ugc/${root.cid}/blocks/${root.cid}`)).status).toBe(403);
    } finally {
      await localServer.close();
    }

    const enabledBase = stubDeps();
    const enabledServer = createApiServer({
      ...enabledBase,
      denyList: { isBlacklisted: (cid) => cid === root.cid, isRetired: () => false },
      quota: { ...enabledBase.quota, hasRootBlock: () => true },
      kubo: {
        ...enabledBase.kubo,
        blockGet: async (cid) => {
          throw kuboBlockNotFoundError(cid);
        },
      },
    });
    const enabledUrl = `http://127.0.0.1:${await enabledServer.ready}`;
    try {
      expect((await fetch(`${enabledUrl}/api/ugc/not-a-cid/blocks/${root.cid}`)).status).toBe(400);
      expect((await fetch(`${enabledUrl}/api/ugc/${root.cid}/blocks/${root.cid}`)).status).toBe(
        404,
      );

      const other = await fixture('not blacklisted');
      expect((await fetch(`${enabledUrl}/api/ugc/${other.cid}/blocks/${other.cid}`)).status).toBe(
        404,
      );
    } finally {
      await enabledServer.close();
    }
  });

  it('Kubo 回報本機沒有這個區塊時回 404；其他 Kubo 錯誤回 503 BLOCK_UNAVAILABLE', async () => {
    const root = await fixture('kubo read outcomes');
    const base = stubDeps();
    const blockGet = vi.fn(async (cid: string): Promise<Uint8Array> => {
      throw kuboBlockNotFoundError(cid);
    });
    const server = createApiServer({
      ...base,
      quota: { ...base.quota, hasRootBlock: () => true },
      kubo: { ...base.kubo, blockGet },
    });
    const target = `http://127.0.0.1:${await server.ready}/api/ugc/${root.cid}/blocks/${root.cid}`;
    try {
      const missing = await fetch(target);
      expect([missing.status, await missing.json()]).toEqual([404, { error: 'NOT_FOUND' }]);
      blockGet.mockRejectedValueOnce(new TypeError('fetch failed'));
      const failed = await fetch(target);
      expect([failed.status, await failed.json()]).toEqual([503, { error: 'BLOCK_UNAVAILABLE' }]);
    } finally {
      await server.close();
    }
  });

  it('root 在黑名單時回 404 且不讀 Kubo；同一個 block 經不在黑名單的 root 可以讀取', async () => {
    const listed = await fixture('listed root');
    const other = await fixture('unlisted root');
    const block = await fixture('block under both roots');
    const base = stubDeps();
    const blockGet = vi.fn(async () => block.bytes);
    const server = createApiServer({
      ...base,
      denyList: { isBlacklisted: (cid) => cid === listed.cid, isRetired: () => false },
      quota: { ...base.quota, hasRootBlock: () => true },
      kubo: { ...base.kubo, blockGet },
    });
    const url = `http://127.0.0.1:${await server.ready}`;
    try {
      const denied = await fetch(`${url}/api/ugc/${listed.cid}/blocks/${block.cid}`);
      expect(denied.status).toBe(404);
      expect(await denied.json()).toEqual({ error: 'NOT_FOUND' });
      expect(blockGet).not.toHaveBeenCalled();
      expect((await fetch(`${url}/api/ugc/${other.cid}/blocks/${block.cid}`)).status).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe('管理 API metrics', () => {
  it('在 response finish 後以封閉 route/status class 記錄，不攜帶 CID 或 IP', async () => {
    const recordApi = vi.fn();
    const localServer = createApiServer({
      ...stubDeps(),
      metrics: {
        recordApi,
        recordDmcaSweep: vi.fn(),
        recordDmcaDelivery: vi.fn(),
        recordCluster: vi.fn(),
        recordQuotaRebuild: vi.fn(),
        setCapacity: vi.fn(),
        render: () => '',
      },
    });
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      expect((await fetch(`${localBase}/stats`)).status).toBe(200);
      expect((await fetch(`${localBase}/unknown`)).status).toBe(404);
      expect(recordApi).toHaveBeenCalledWith('stats', '2xx', expect.any(Number));
      expect(recordApi).toHaveBeenCalledWith('not_found', '4xx', expect.any(Number));
    } finally {
      await localServer.close();
    }
  });
});

// 以下為補充測試，涵蓋上面『管理 API』區塊沒有測到、但屬於本模組行為契約一部分的情境
// （429 邊界、逾時 504、unpin 授權規則、連線層硬化）。每一組各自起獨立的 server／stubDeps
// 實例，避免與上面共用同一顆 server 的『管理 API』區塊互相汙染限流狀態或 nonce 快取。

describe('POST /pin：每 IP 速率限制（token bucket 邊界，HTTP 層 wiring 驗證）', () => {
  // 邊界案用 refillPerSec 0：第三次請求必為 429，不再依賴三次 HTTP 請求合計在一次補充間隔內完成
  // （server 以真實時鐘補充；補充計算本身已由 rate-limit.spec 以注入的 now 決定性覆蓋）。
  let edgeDeps: ReturnType<typeof stubDeps>;
  let edgeServer: Awaited<ReturnType<typeof createApiServer>>;
  let edgeBase = '';
  // 恢復案用 capacity 1、refillPerSec 50：等得夠久後必可再通過，runner 停頓只會讓它更成立。
  let refillDeps: ReturnType<typeof stubDeps>;
  let refillServer: Awaited<ReturnType<typeof createApiServer>>;
  let refillBase = '';

  beforeAll(async () => {
    edgeDeps = stubDeps({ config: { rateLimit: { capacity: 2, refillPerSec: 0 } } });
    edgeServer = createApiServer(edgeDeps);
    edgeBase = `http://127.0.0.1:${await edgeServer.ready}`;
    refillDeps = stubDeps({ config: { rateLimit: { capacity: 1, refillPerSec: 50 } } });
    refillServer = createApiServer(refillDeps);
    refillBase = `http://127.0.0.1:${await refillServer.ready}`;
  });
  afterAll(async () => {
    await edgeServer.close();
    await refillServer.close();
  });

  it('容量耗盡後再打一次＝429，且不隨請求耗時改變', async () => {
    const s1 = await fetch(`${edgeBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(edgeDeps.whitelisted, canonicalTestCid('bafyRate1'))),
    });
    const s2 = await fetch(`${edgeBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(edgeDeps.whitelisted, canonicalTestCid('bafyRate2'))),
    });
    const s3 = await fetch(`${edgeBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(edgeDeps.whitelisted, canonicalTestCid('bafyRate3'))),
    });
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);
    expect(s3.status).toBe(429);
  });

  it('耗盡後等待補充再打可過', async () => {
    const s1 = await fetch(`${refillBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(refillDeps.whitelisted, canonicalTestCid('bafyRate4'))),
    });
    expect(s1.status).toBe(200);
    // refillPerSec=50 → 每 20 毫秒補一顆；等 100 毫秒必補回至少一顆（桶上限 1）。
    await new Promise((resolve) => setTimeout(resolve, 100));
    const s2 = await fetch(`${refillBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(refillDeps.whitelisted, canonicalTestCid('bafyRate5'))),
    });
    expect(s2.status).toBe(200);
  });
});

describe('限流順序：rate limit 在 body 解析前執行', () => {
  let localDeps: ReturnType<typeof stubDeps>;
  let localServer: Awaited<ReturnType<typeof createApiServer>>;
  let localBase = '';

  beforeAll(async () => {
    localDeps = stubDeps({ config: { rateLimit: { capacity: 1, refillPerSec: 0 } } });
    localServer = createApiServer(localDeps);
    localBase = `http://127.0.0.1:${await localServer.ready}`;
  });
  afterAll(() => localServer.close());

  it('耗盡唯一 token 後，即使 body 超過 1 MiB 上限也回 429（而非 413）——證明限流先於 body 讀取', async () => {
    const first = await fetch(`${localBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(localDeps.whitelisted, canonicalTestCid('bafyBudget'))),
    });
    expect(first.status).toBe(200);

    const second = await fetch(`${localBase}/pin`, {
      method: 'POST',
      body: 'x'.repeat(1_048_577),
    });
    expect(second.status).toBe(429);
  });
});

describe('授權後 per-signer 限流與實量配額複查', () => {
  it('未獲授權的 pin 與 unpin 不扣 per-signer 桶：重送仍回 403 NOT_AUTHORIZED，之後獲授權的請求照常通過', async () => {
    const admin = makeSigner(33);
    const owner = makeSigner(34);
    const unlisted = makeSigner(35);
    const localDeps = stubDeps({
      config: {
        auth: { authorizedSigners: [admin.peerId], reputationThreshold: 500 },
        rateLimit: { capacity: 100, refillPerSec: 100 },
        signerRateLimit: { capacity: 1, refillPerSec: 0 },
      },
      authDeps: {
        reputationOf: (signer) => (signer === owner.peerId ? 600 : undefined),
        isRepeatInfringer: () => false,
      },
    });
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    const post = (path: string, body: unknown): Promise<Response> =>
      fetch(`${localBase}${path}`, { method: 'POST', body: JSON.stringify(body) });
    try {
      const ownedCid = canonicalTestCid('signer-bucket owned');
      const adminCid = canonicalTestCid('signer-bucket admin');
      expect((await post('/pin', await signedPin(admin, adminCid))).status).toBe(200);

      const unlistedPin = await signedPin(unlisted, canonicalTestCid('signer-bucket unlisted'));
      for (let i = 0; i < 3; i += 1) {
        const res = await post('/pin', unlistedPin);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'NOT_AUTHORIZED' });
      }

      // owner 對不屬於自己的 CID 的同一筆 unpin 送三次都被拒，自己的 unpin 桶（容量 1）維持滿桶。
      const ownerUnpinOfAdminCid = await signedUnpin(owner, adminCid);
      for (let i = 0; i < 3; i += 1) {
        const res = await post('/unpin', ownerUnpinOfAdminCid);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'NOT_AUTHORIZED' });
      }
      expect((await post('/pin', await signedPin(owner, ownedCid))).status).toBe(200);
      expect((await post('/unpin', await signedUnpin(owner, ownedCid))).status).toBe(200);

      // 已授權的請求扣桶：owner 的 pin 桶已用掉唯一的一顆。
      const secondCid = canonicalTestCid('signer-bucket owned second');
      expect((await post('/pin', await signedPin(owner, secondCid))).status).toBe(429);
    } finally {
      await localServer.close();
    }
  });

  it('已授權的 pin 與 unpin 逾額回 429 且不收錄 nonce：桶補充後同一筆請求原樣重送回 200', async () => {
    const admin = makeSigner(36);
    const localDeps = stubDeps({
      config: {
        auth: { authorizedSigners: [admin.peerId] },
        rateLimit: { capacity: 100, refillPerSec: 100 },
        // 每秒補 2 顆、連續累積：緊接的兩筆之間累積不到一顆；等待 700 ms 後累積超過一顆。
        signerRateLimit: { capacity: 1, refillPerSec: 2 },
      },
    });
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    const post = (path: string, body: unknown): Promise<Response> =>
      fetch(`${localBase}${path}`, { method: 'POST', body: JSON.stringify(body) });
    const waitForRefill = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 700));
    try {
      const firstCid = canonicalTestCid('signer-bucket refill first');
      const secondCid = canonicalTestCid('signer-bucket refill second');

      expect((await post('/pin', await signedPin(admin, firstCid))).status).toBe(200);
      const limitedPin = await signedPin(admin, secondCid);
      expect((await post('/pin', limitedPin)).status).toBe(429);
      await waitForRefill();
      expect((await post('/pin', limitedPin)).status).toBe(200);

      expect((await post('/unpin', await signedUnpin(admin, firstCid))).status).toBe(200);
      const limitedUnpin = await signedUnpin(admin, secondCid);
      expect((await post('/unpin', limitedUnpin)).status).toBe(429);
      expect(localDeps.cluster.unpinned).not.toContain(secondCid);
      await waitForRefill();
      expect((await post('/unpin', limitedUnpin)).status).toBe(200);
    } finally {
      await localServer.close();
    }
  });

  it('同一 signer 即使 IP 桶尚有額度仍被自己的桶限制，不影響另一 signer', async () => {
    const signerA = makeSigner(31);
    const signerB = makeSigner(32);
    const localDeps = stubDeps({
      config: {
        auth: { authorizedSigners: [signerA.peerId, signerB.peerId] },
        rateLimit: { capacity: 100, refillPerSec: 100 },
        signerRateLimit: { capacity: 1, refillPerSec: 0 },
      },
    });
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      expect(
        (
          await fetch(`${localBase}/pin`, {
            method: 'POST',
            body: JSON.stringify(await signedPin(signerA, canonicalTestCid('bafySignerA1'))),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${localBase}/pin`, {
            method: 'POST',
            body: JSON.stringify(await signedPin(signerA, canonicalTestCid('bafySignerA2'))),
          })
        ).status,
      ).toBe(429);
      // pin 與 unpin 分桶：pin flood 不得阻止同一身分自清內容。
      expect(
        (
          await fetch(`${localBase}/unpin`, {
            method: 'POST',
            body: JSON.stringify(await signedUnpin(signerA, canonicalTestCid('bafySignerA1'))),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${localBase}/pin`, {
            method: 'POST',
            body: JSON.stringify(await signedPin(signerB, canonicalTestCid('bafySignerB1'))),
          })
        ).status,
      ).toBe(200);
    } finally {
      await localServer.close();
    }
  });

  it('第一次 cluster.pin 失敗、客戶端重送成功時，Cluster 只留一筆記錄，metadata 與入帳記錄的 logicalSizeBytes 都是 executor 回報的值', async () => {
    const dagBlocks = [
      { cid: 'block-root', sizeBytes: 300 },
      { cid: 'block-child', sizeBytes: 200 },
      { cid: 'block-root', sizeBytes: 300 },
    ];
    const localDeps = stubDeps({
      pinExecutor: {
        async preparePin() {
          return { logicalSizeBytes: 500, blocks: dagBlocks, content: 'content-sample' };
        },
        unpin: () => Promise.resolve(),
      },
    });
    const clusterPin = localDeps.cluster.pin.bind(localDeps.cluster);
    let pinAttempts = 0;
    localDeps.cluster.pin = async (cid, meta) => {
      pinAttempts += 1;
      if (pinAttempts === 1) throw new Error('cluster pin 首次失敗（測試模擬）');
      await clusterPin(cid, meta);
    };
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const send = async (): Promise<Response> =>
        fetch(`${localBase}/pin`, {
          method: 'POST',
          body: JSON.stringify(
            await signedPin(localDeps.whitelisted, canonicalTestCid('bafyRetried')),
          ),
        });
      expect((await send()).status).toBe(504);
      expect((await send()).status).toBe(200);
      expect(localDeps.cluster.pinned).toEqual([
        expect.objectContaining({
          cid: canonicalTestCid('bafyRetried'),
          meta: expect.objectContaining({ logicalSizeBytes: 500 }),
        }),
      ]);
      expect(localDeps.quota.recordPinCalls.at(-1)?.meta.logicalSizeBytes).toBe(500);
    } finally {
      await localServer.close();
    }
  });

  it('executor 回報超過 signed reservation 的實量時不 cluster.pin，並釋放 reservation', async () => {
    const overReporter: PinExecutor = {
      async preparePin({ sizeHintBytes }) {
        return {
          logicalSizeBytes: sizeHintBytes + 1,
          blocks: [{ cid: 'over-reported', sizeBytes: sizeHintBytes + 1 }],
          content: 'content-sample',
        };
      },
      unpin: () => Promise.resolve(),
    };
    const localDeps = stubDeps({ pinExecutor: overReporter });
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const response = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(
          await signedPin(localDeps.whitelisted, canonicalTestCid('bafyMeasuredTooLarge'), {
            sizeHintBytes: 10,
          }),
        ),
      });
      expect(response.status).toBe(507);
      expect(localDeps.cluster.pinned).toEqual([]);
      expect(localDeps.quota.activeReservations).toBe(0);
    } finally {
      await localServer.close();
    }
  });

  it('結構／bytes 硬上限有獨立 413，不誤報成網路逾時', async () => {
    const limited: PinExecutor = {
      async preparePin() {
        throw new PinResourceLimitError('maxBytes');
      },
      unpin: () => Promise.resolve(),
    };
    const localDeps = stubDeps({ pinExecutor: limited });
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const response = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(await signedPin(localDeps.whitelisted, canonicalTestCid('bafyLimit'))),
      });
      expect(response.status).toBe(413);
      expect(localDeps.quota.activeReservations).toBe(0);
    } finally {
      await localServer.close();
    }
  });
});

describe('POST /pin：body 恰為 1 MiB 不觸發 413（邊界另一側）', () => {
  let localDeps: ReturnType<typeof stubDeps>;
  let localServer: Awaited<ReturnType<typeof createApiServer>>;
  let localBase = '';

  beforeAll(async () => {
    localDeps = stubDeps();
    localServer = createApiServer(localDeps);
    localBase = `http://127.0.0.1:${await localServer.ready}`;
  });
  afterAll(() => localServer.close());

  it('恰好 1_048_576 bytes（非合法 JSON）不是 413，而是走到 JSON 解析失敗＝403 SIG_INVALID', async () => {
    const res = await fetch(`${localBase}/pin`, { method: 'POST', body: 'x'.repeat(1_048_576) });
    expect(res.status).not.toBe(413);
    expect(res.status).toBe(403);
  });
});

describe('pinExecutor 逾時：整筆失敗回 504、不記入配額（不半 pin）', () => {
  it('逾時＝504 且 quota.recordPin 未被呼叫', async () => {
    const hangingExecutor: PinExecutor = {
      // 永不 resolve/reject，模擬 DAG 從 mesh 抓不齊而卡住——刻意的空 executor。
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      preparePin: () => new Promise(() => {}),
      // 本案不會呼叫到 unpin，僅為滿足 PinExecutor 介面形。
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      unpin: async () => {},
    };
    const localDeps = stubDeps({ config: { pinTimeoutMs: 30 }, pinExecutor: hangingExecutor });
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const res = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(
          await signedPin(localDeps.whitelisted, canonicalTestCid('bafyTimeout')),
        ),
      });
      expect(res.status).toBe(504);
      expect(localDeps.quota.recordPinCalls).toEqual([]);
      expect(localDeps.quota.activeReservations).toBe(0);
    } finally {
      await localServer.close();
    }
  });
});

describe('pin 逾時中止 Cluster 請求', () => {
  it('cluster.pin 收到的 signal 在 pin 逾時回 504 時已中止', async () => {
    const localDeps = stubDeps({ config: { pinTimeoutMs: 30 } });
    let clusterSignal: AbortSignal | undefined;
    localDeps.cluster.pin = (_cid, _meta, signal) => {
      clusterSignal = signal;
      // 停住到 signal 中止為止，模擬 Cluster 收下請求之後一直沒有回應。
      return new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const res = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(
          await signedPin(localDeps.whitelisted, canonicalTestCid('bafyClusterStalled')),
        ),
      });
      expect(res.status).toBe(504);
      expect(clusterSignal?.aborted).toBe(true);
      expect(localDeps.quota.recordPinCalls).toEqual([]);
      expect(localDeps.quota.activeReservations).toBe(0);
    } finally {
      await localServer.close();
    }
  });
});

describe('同一 signer 重送已入帳 CID 時的全域實體配額', () => {
  const GLOBAL_LIMIT_BYTES = 1024 ** 4;

  /** 以指定的既有帳目建立一份可用的配額帳（全域上限 1 TiB）。 */
  function ledgerWith(records: readonly { record: PinRecord; blockCid: string }[]): QuotaLedger {
    const ledger = new QuotaLedger({
      perSignerMaxPins: 100,
      perSignerMaxSizeGb: 1024,
      globalMaxSizeTb: 1,
    });
    const entries = records.map(({ record, blockCid }) => ({
      record,
      blocks: [{ cid: blockCid, sizeBytes: record.meta.logicalSizeBytes ?? 0 }],
    }));
    expect(ledger.completeRebuild(ledger.beginRebuild(), entries)).toBe(true);
    return ledger;
  }

  function apiRecord(cid: string, signer: string, sizeBytes: number): PinRecord {
    return {
      cid,
      meta: {
        category: 'part',
        signers: [signer],
        logicalSizeBytes: sizeBytes,
        source: 'api',
      },
    };
  }

  function autoRecord(cid: string, sizeBytes: number): PinRecord {
    return {
      cid,
      meta: { logicalSizeBytes: sizeBytes, source: 'auto' },
    };
  }

  /** 依 CID 回傳固定 DAG 的 executor；unpin 送往測試用 Cluster。 */
  function fixedDagExecutor(
    cluster: ReturnType<typeof stubDeps>['cluster'],
    dags: ReadonlyMap<string, { blockCid: string; sizeBytes: number }>,
  ): PinExecutor {
    return {
      async preparePin({ cid }) {
        const dag = dags.get(cid);
        if (dag === undefined) throw new Error(`測試未定義的 DAG：${cid}`);
        return {
          logicalSizeBytes: dag.sizeBytes,
          blocks: [{ cid: dag.blockCid, sizeBytes: dag.sizeBytes }],
          content: 'content-sample',
        };
      },
      async unpin({ cid }) {
        await cluster.unpin(cid);
      },
    };
  }

  it('既有記錄 500 bytes、重送 sizeHint 1000、全域已用為上限減 600：保留量含既有值，回 507 global-size', async () => {
    const base = stubDeps();
    const signer = base.whitelisted.peerId;
    const existing = apiRecord(canonicalTestCid('bafyResent'), signer, 500);
    base.cluster.pinned.push(existing);
    const ledger = ledgerWith([
      { record: existing, blockCid: 'block-resent' },
      {
        record: autoRecord(canonicalTestCid('bafyFiller'), GLOBAL_LIMIT_BYTES - 1_100),
        blockCid: 'block-filler',
      },
    ]);
    expect(ledger.snapshot().physicalSizeBytes).toBe(GLOBAL_LIMIT_BYTES - 600);
    const deps: ApiDeps = {
      ...base,
      quota: ledger,
      pinExecutor: fixedDagExecutor(
        base.cluster,
        new Map([[canonicalTestCid('bafyResent'), { blockCid: 'block-resent', sizeBytes: 500 }]]),
      ),
    };
    const localServer = createApiServer(deps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const res = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(
          await signedPin(base.whitelisted, canonicalTestCid('bafyResent'), {
            sizeHintBytes: 1_000,
          }),
        ),
      });
      expect(res.status).toBe(507);
      expect(await res.json()).toEqual({ error: 'QUOTA_EXCEEDED', reason: 'global-size' });
      expect(base.cluster.pinned).toEqual([existing]);
      expect(ledger.snapshot().physicalSizeBytes).toBe(GLOBAL_LIMIT_BYTES - 600);
    } finally {
      await localServer.close();
    }
  });

  it('既有記錄 2000 bytes 大於重送 sizeHint 500、全域已用為上限減 400：保留量仍為既有值加 sizeHint，回 507 global-size', async () => {
    const base = stubDeps();
    const signer = base.whitelisted.peerId;
    const existing = apiRecord(canonicalTestCid('bafyResentLarger'), signer, 2_000);
    base.cluster.pinned.push(existing);
    const ledger = ledgerWith([
      { record: existing, blockCid: 'block-resent-larger' },
      {
        record: autoRecord(canonicalTestCid('bafyFiller'), GLOBAL_LIMIT_BYTES - 2_400),
        blockCid: 'block-filler',
      },
    ]);
    expect(ledger.snapshot().physicalSizeBytes).toBe(GLOBAL_LIMIT_BYTES - 400);
    const deps: ApiDeps = {
      ...base,
      quota: ledger,
      pinExecutor: fixedDagExecutor(
        base.cluster,
        new Map([
          [
            canonicalTestCid('bafyResentLarger'),
            { blockCid: 'block-resent-larger', sizeBytes: 500 },
          ],
        ]),
      ),
    };
    const localServer = createApiServer(deps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const res = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(
          await signedPin(base.whitelisted, canonicalTestCid('bafyResentLarger'), {
            sizeHintBytes: 500,
          }),
        ),
      });
      expect(res.status).toBe(507);
      expect(await res.json()).toEqual({ error: 'QUOTA_EXCEEDED', reason: 'global-size' });
      expect(base.cluster.pinned).toEqual([existing]);
      expect(ledger.snapshot().physicalSizeBytes).toBe(GLOBAL_LIMIT_BYTES - 400);
    } finally {
      await localServer.close();
    }
  });

  it('重送停在準備內容期間該 CID 被 unpin、另一筆 pin 進來：兩筆都完成後全域已用不超過上限', async () => {
    const base = stubDeps();
    const signer = base.whitelisted.peerId;
    const existing = apiRecord(canonicalTestCid('bafyResent'), signer, 1_000);
    base.cluster.pinned.push(existing);
    const ledger = ledgerWith([
      { record: existing, blockCid: 'block-resent' },
      {
        record: autoRecord(canonicalTestCid('bafyFiller'), GLOBAL_LIMIT_BYTES - 2_000),
        blockCid: 'block-filler',
      },
    ]);
    expect(ledger.snapshot().physicalSizeBytes).toBe(GLOBAL_LIMIT_BYTES - 1_000);

    let reachPrepare: () => void = () => undefined;
    const reachedPrepare = new Promise<void>((resolve) => {
      reachPrepare = resolve;
    });
    let releasePrepare: () => void = () => undefined;
    const prepareReleased = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    const executor = fixedDagExecutor(
      base.cluster,
      new Map([
        [canonicalTestCid('bafyResent'), { blockCid: 'block-resent', sizeBytes: 1_000 }],
        [canonicalTestCid('bafyNext'), { blockCid: 'block-next', sizeBytes: 2_000 }],
      ]),
    );
    const deps: ApiDeps = {
      ...base,
      quota: ledger,
      pinExecutor: {
        ...executor,
        async preparePin(input) {
          if (input.cid === canonicalTestCid('bafyResent')) {
            reachPrepare();
            await prepareReleased;
          }
          return executor.preparePin(input);
        },
      },
    };
    const localServer = createApiServer(deps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const resent = fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(
          await signedPin(base.whitelisted, canonicalTestCid('bafyResent'), {
            sizeHintBytes: 1_000,
          }),
        ),
      });
      await reachedPrepare;

      const unpinRes = await fetch(`${localBase}/unpin`, {
        method: 'POST',
        body: JSON.stringify(await signedUnpin(base.whitelisted, canonicalTestCid('bafyResent'))),
      });
      expect(unpinRes.status).toBe(200);
      expect(ledger.snapshot().physicalSizeBytes).toBe(GLOBAL_LIMIT_BYTES - 2_000);

      const nextRes = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(
          await signedPin(base.whitelisted, canonicalTestCid('bafyNext'), { sizeHintBytes: 2_000 }),
        ),
      });
      expect(nextRes.status).toBe(507);
      expect(await nextRes.json()).toEqual({ error: 'QUOTA_EXCEEDED', reason: 'global-size' });

      releasePrepare();
      expect((await resent).status).toBe(200);
      expect(ledger.snapshot().physicalSizeBytes).toBeLessThanOrEqual(GLOBAL_LIMIT_BYTES);
      expect(ledger.snapshot().physicalSizeBytes).toBe(GLOBAL_LIMIT_BYTES - 1_000);
    } finally {
      releasePrepare();
      await localServer.close();
    }
  });
});

describe('POST /pin：repeat-infringer 一票否決（403 REPEAT_INFRINGER，且不影響 unpin）', () => {
  const infringer = makeSigner(9);
  let localDeps: ReturnType<typeof stubDeps>;
  let localServer: Awaited<ReturnType<typeof createApiServer>>;
  let localBase = '';

  beforeAll(async () => {
    localDeps = stubDeps({
      config: { auth: { authorizedSigners: [infringer.peerId] } },
      authDeps: {
        reputationOf: () => undefined,
        isRepeatInfringer: (signer) => signer === infringer.peerId,
      },
    });
    localServer = createApiServer(localDeps);
    localBase = `http://127.0.0.1:${await localServer.ready}`;
  });
  afterAll(() => localServer.close());

  it('pin 被一票否決＝403 REPEAT_INFRINGER', async () => {
    const res = await fetch(`${localBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(infringer, canonicalTestCid('bafyInfringer'))),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'REPEAT_INFRINGER' });
  });

  it('unpin 不受 repeat-infringer 否決影響（白名單身分本身即可 unpin）', async () => {
    const res = await fetch(`${localBase}/unpin`, {
      method: 'POST',
      body: JSON.stringify(await signedUnpin(infringer, canonicalTestCid('bafySomethingElse'))),
    });
    expect(res.status).toBe(200);
  });
});

describe('POST /unpin：請求者取消自己那一筆，白名單成員取消整件', () => {
  const admin = makeSigner(10); // 白名單成員
  const selfServicer = makeSigner(11); // 非白名單，靠信譽門檻可以 pin，但只能 unpin 自己 pin 過的
  const outsider = makeSigner(12); // 與這筆 CID 完全無關的第三人
  let localDeps: ReturnType<typeof stubDeps>;
  let localServer: Awaited<ReturnType<typeof createApiServer>>;
  let localBase = '';

  beforeAll(async () => {
    localDeps = stubDeps({
      config: { auth: { authorizedSigners: [admin.peerId], reputationThreshold: 500 } },
      authDeps: {
        reputationOf: (signer) => (signer === selfServicer.peerId ? 600 : undefined),
        isRepeatInfringer: () => false,
      },
    });
    localServer = createApiServer(localDeps);
    localBase = `http://127.0.0.1:${await localServer.ready}`;
    // selfServicer 走完整 /pin 流程建立自己的一筆 pin（真實授權路徑：信譽達標，非白名單）。
    const pinRes = await fetch(`${localBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(
        await signedPin(selfServicer, canonicalTestCid('bafyOwnedBySelfServicer')),
      ),
    });
    expect(pinRes.status).toBe(200);
  });
  afterAll(() => localServer.close());

  it('唯一的請求者 unpin＝200，Cluster 的 pin 取消', async () => {
    const res = await fetch(`${localBase}/unpin`, {
      method: 'POST',
      body: JSON.stringify(
        await signedUnpin(selfServicer, canonicalTestCid('bafyOwnedBySelfServicer')),
      ),
    });
    expect(res.status).toBe(200);
    expect(localDeps.cluster.unpinned).toContain(canonicalTestCid('bafyOwnedBySelfServicer'));
  });

  it('不在請求者集合、也不在白名單的 signer unpin＝403 NOT_AUTHORIZED，pin 維持', async () => {
    await fetch(`${localBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(
        await signedPin(selfServicer, canonicalTestCid('bafyOwnedBySelfServicer2')),
      ),
    });
    const res = await fetch(`${localBase}/unpin`, {
      method: 'POST',
      body: JSON.stringify(
        await signedUnpin(outsider, canonicalTestCid('bafyOwnedBySelfServicer2')),
      ),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'NOT_AUTHORIZED' });
    expect(
      localDeps.cluster.pinned.some((p) => p.cid === canonicalTestCid('bafyOwnedBySelfServicer2')),
    ).toBe(true);
  });

  it('不在請求者集合的白名單成員 unpin＝200', async () => {
    const res = await fetch(`${localBase}/unpin`, {
      method: 'POST',
      body: JSON.stringify(await signedUnpin(admin, canonicalTestCid('bafyOwnedBySelfServicer2'))),
    });
    expect(res.status).toBe(200);
  });
});

// 以下兩組覆蓋請求者集合的授權：每位請求者只能加入與取消自己那一筆，以及 unpin 的授權判定不得在
// 授權成立前觸發整份 pinset 掃描。

describe('POST /pin 與 /unpin：每位請求者各持有一筆', () => {
  const first = makeSigner(20);
  const second = makeSigner(21); // 兩位都不在白名單，信譽達標
  let localDeps: ReturnType<typeof stubDeps>;
  let localServer: Awaited<ReturnType<typeof createApiServer>>;
  let localBase = '';

  beforeAll(async () => {
    localDeps = stubDeps({
      config: { auth: { authorizedSigners: [], reputationThreshold: 500 } },
      authDeps: {
        reputationOf: (signer) =>
          signer === first.peerId || signer === second.peerId ? 600 : undefined,
        isRepeatInfringer: () => false,
      },
    });
    localServer = createApiServer(localDeps);
    localBase = `http://127.0.0.1:${await localServer.ready}`;
    const pinRes = await fetch(`${localBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(first, canonicalTestCid('bafyOwnerPinned'))),
    });
    expect(pinRes.status).toBe(200);
  });
  afterAll(() => localServer.close());

  const cid = canonicalTestCid('bafyOwnerPinned');
  const recordOf = () => localDeps.cluster.pinned.find((record) => record.cid === cid);
  const unpin = async (signer: typeof first) =>
    fetch(`${localBase}/unpin`, {
      method: 'POST',
      body: JSON.stringify(await signedUnpin(signer, cid)),
    });

  it('(a) 沒有請求過的 signer unpin＝403；送出 /pin 之後加入同一筆記錄，查詢只走單筆', async () => {
    const refused = await unpin(second);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'NOT_AUTHORIZED' });

    const joined = await fetch(`${localBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(second, cid)),
    });
    expect(joined.status).toBe(200);
    expect(recordOf()?.meta.signers).toEqual([first.peerId, second.peerId]);
    expect(localDeps.cluster.listCalls).toBe(0);
  });

  it('(b) 其中一位 unpin 後記錄留給另一位；最後一位 unpin 後才從 Cluster 取消', async () => {
    expect((await unpin(first)).status).toBe(200);
    expect(recordOf()?.meta.signers).toEqual([second.peerId]);
    expect(localDeps.cluster.unpinned).toEqual([]);
    expect((await unpin(first)).status).toBe(403);

    expect((await unpin(second)).status).toBe(200);
    expect(localDeps.cluster.unpinned).toEqual([cid]);
    expect(localDeps.quota.recordUnpinCalls).toEqual([cid]);
  });
});

describe('POST /unpin：source=auto 的系統 pin 只有白名單能整件取消', () => {
  const admin = makeSigner(22);
  const requester = makeSigner(23); // 信譽達標，具備 pin 資格，但不是白名單
  let localDeps: ReturnType<typeof stubDeps>;
  let localServer: Awaited<ReturnType<typeof createApiServer>>;
  let localBase = '';

  beforeAll(async () => {
    localDeps = stubDeps({
      config: { auth: { authorizedSigners: [admin.peerId], reputationThreshold: 500 } },
      authDeps: {
        reputationOf: (signer) => (signer === requester.peerId ? 600 : undefined),
        isRepeatInfringer: () => false,
      },
    });
    // 系統性 pin（例如 checkpoint）：直接種進 stub cluster，不經過 /pin——那是給玩家用的
    // 路徑，系統性 pin 由 reconcile 之類的內部流程直接對 cluster 下 pin，本測試只需要它
    //「已經存在」這個前提。
    localDeps.cluster.pinned.push({
      cid: canonicalTestCid('bafyAutoCheckpoint'),
      meta: { category: 'checkpoint', source: 'auto' },
    });
    localServer = createApiServer(localDeps);
    localBase = `http://127.0.0.1:${await localServer.ready}`;
  });
  afterAll(() => localServer.close());

  it('(c) 請求者加入系統性 pin 後取消自己那一筆：系統自動保存維持，再取消一次＝403', async () => {
    const cid = canonicalTestCid('bafyAutoCheckpoint');
    const recordOf = () => localDeps.cluster.pinned.find((record) => record.cid === cid);
    const unpin = async () =>
      fetch(`${localBase}/unpin`, {
        method: 'POST',
        body: JSON.stringify(await signedUnpin(requester, cid)),
      });
    expect((await unpin()).status).toBe(403);
    const joined = await fetch(`${localBase}/pin`, {
      method: 'POST',
      body: JSON.stringify(await signedPin(requester, cid)),
    });
    expect(joined.status).toBe(200);
    expect(recordOf()?.meta).toMatchObject({ source: 'auto', signers: [requester.peerId] });

    expect((await unpin()).status).toBe(200);
    expect(recordOf()?.meta.source).toBe('auto');
    expect(recordOf()?.meta.signers ?? []).toEqual([]);
    expect(localDeps.cluster.unpinned).toEqual([]);

    const again = await unpin();
    expect(again.status).toBe(403);
    expect(await again.json()).toMatchObject({ error: 'NOT_AUTHORIZED' });
  });

  it('(d) 白名單成員可以 unpin 系統性 pin', async () => {
    const unpinRes = await fetch(`${localBase}/unpin`, {
      method: 'POST',
      body: JSON.stringify(await signedUnpin(admin, canonicalTestCid('bafyAutoCheckpoint'))),
    });
    expect(unpinRes.status).toBe(200);
  });
});

describe('POST /unpin：授權判定不得在授權成立前觸發整份 pinset 掃描（DoS 放大防護）', () => {
  const admin = makeSigner(24); // 白名單成員
  const stranger = makeSigner(25); // 簽章合法，但不在白名單，也不是這個 CID 的請求者

  // 每個 it() 各自建立獨立的 localDeps／localServer（不共用 beforeAll）：listCalls／
  // getCalls 是整顆 stub cluster 累計的計數器，若兩個 it() 共用同一個 cluster 實例，前一個
  // 案例呼叫過 get() 的次數會殘留污染到下一個案例的斷言，讓斷言值取決於執行順序。

  it('不在白名單、也不是請求者的 signer unpin 被拒：授權判定只呼叫單 CID 查詢一次，從未呼叫 list()', async () => {
    const localDeps = stubDeps({ config: { auth: { authorizedSigners: [admin.peerId] } } });
    localDeps.cluster.pinned.push({
      cid: canonicalTestCid('bafySomeoneElseOwns'),
      meta: { category: 'part', signers: ['someone-else'], source: 'api' },
    });
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const res = await fetch(`${localBase}/unpin`, {
        method: 'POST',
        body: JSON.stringify(await signedUnpin(stranger, canonicalTestCid('bafySomeoneElseOwns'))),
      });
      expect(res.status).toBe(403);
      expect(localDeps.cluster.listCalls).toBe(0);
      expect(localDeps.cluster.getCalls).toBe(1);
    } finally {
      await localServer.close();
    }
  });

  it('白名單者 unpin：完全不觸碰 cluster 的查詢方法（短路——白名單資格本身已足夠授權）', async () => {
    const localDeps = stubDeps({ config: { auth: { authorizedSigners: [admin.peerId] } } });
    localDeps.cluster.pinned.push({
      cid: canonicalTestCid('bafySomeoneElseOwns'),
      meta: { category: 'part', signers: ['someone-else'], source: 'api' },
    });
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const res = await fetch(`${localBase}/unpin`, {
        method: 'POST',
        body: JSON.stringify(await signedUnpin(admin, canonicalTestCid('bafySomeoneElseOwns'))),
      });
      expect(res.status).toBe(200);
      expect(localDeps.cluster.listCalls).toBe(0);
      expect(localDeps.cluster.getCalls).toBe(0);
    } finally {
      await localServer.close();
    }
  });
});

// 以下涵蓋 /api/dmca/* 命名空間的單一 dispatcher 委派（防止早退不寫 res 造成連線懸置）：
// 未注入 dmcaHandler 時回 404 並正常關閉；注入時委派給該處理器全權回應，且非 dmca 路徑
// 不受影響、不觸發委派。

describe('/api/dmca/* 委派：未注入 dmcaHandler（DMCA 關閉）＝404 且不懸置連線', () => {
  let localDeps: ReturnType<typeof stubDeps>;
  let localServer: Awaited<ReturnType<typeof createApiServer>>;
  let localBase = '';

  beforeAll(async () => {
    localDeps = stubDeps();
    localServer = createApiServer(localDeps);
    localBase = `http://127.0.0.1:${await localServer.ready}`;
  });
  afterAll(() => localServer.close());

  it('GET /api/dmca/notice/xyz＝404（回應正常送達，不 hang）', async () => {
    // 若仍是舊的「早退不寫 res」行為，這個 fetch 會一直等到逾時；能正常拿到回應即證明已修。
    const res = await fetch(`${localBase}/api/dmca/notice/xyz`, {
      signal: AbortSignal.timeout(5_000),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'NOT_FOUND' });
  });

  it('POST /api/dmca/notice＝404（同樣正常關閉連線）', async () => {
    const res = await fetch(`${localBase}/api/dmca/notice`, {
      method: 'POST',
      body: JSON.stringify({ any: 'thing' }),
      signal: AbortSignal.timeout(5_000),
    });
    expect(res.status).toBe(404);
  });
});

describe('/api/dmca/* 委派：注入 dmcaHandler（DMCA 開啟）＝委派給它全權回應', () => {
  const dmcaPaths: string[] = [];
  let localServer: Awaited<ReturnType<typeof createApiServer>>;
  let localBase = '';

  beforeAll(async () => {
    const dmcaHandler = (req: IncomingMessage, res: ServerResponse): void => {
      dmcaPaths.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ delegated: true, path: req.url }));
    };
    localServer = createApiServer({
      ...stubDeps({
        config: {
          provider: {
            ugcReadEnabled: true,
            ugcWriteEnabled: true,
            legalNoticeEnabled: true,
            counterNoticeEnabled: true,
            transparencyEnabled: true,
            designatedAgentRegistration: 'not-declared',
          },
        },
      }),
      dmcaHandler,
    });
    localBase = `http://127.0.0.1:${await localServer.ready}`;
  });
  afterAll(() => localServer.close());

  it('/api/dmca/* 交給注入的 handler 回應', async () => {
    const res = await fetch(`${localBase}/api/dmca/transparency`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.json()).toMatchObject({ delegated: true, path: '/api/dmca/transparency' });
    expect(dmcaPaths).toContain('/api/dmca/transparency');
  });

  it('非 dmca 路徑不觸發委派、照走本 server 路由（/stats 仍由 api 回）', async () => {
    const before = dmcaPaths.length;
    const res = await fetch(`${localBase}/stats`);
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty('node_id');
    expect(dmcaPaths.length).toBe(before); // 委派未被呼叫
  });

  it('透明度 capability 可關閉且不影響其他 DMCA 路由', async () => {
    const seen: string[] = [];
    const dmcaHandler = (req: IncomingMessage, res: ServerResponse): void => {
      seen.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{}');
    };
    const server = createApiServer({ ...stubDeps(), dmcaHandler });
    const base = `http://127.0.0.1:${await server.ready}`;
    try {
      expect((await fetch(`${base}/api/dmca/transparency`)).status).toBe(404);
      expect((await fetch(`${base}/api/dmca/notice/example`)).status).toBe(200);
      expect(seen).toEqual(['/api/dmca/notice/example']);
    } finally {
      await server.close();
    }
  });
});

describe('/admin Swagger 委派：必須另外明示啟用', () => {
  it('只有 dmcaAdminDocsEnabled=true 才把 /admin/docs 交給 DMCA handler', async () => {
    const seen: string[] = [];
    const dmcaHandler = (req: IncomingMessage, res: ServerResponse): void => {
      seen.push(req.url ?? '');
      res.writeHead(200, {
        'content-security-policy': "default-src 'self'",
        'content-type': 'text/html; charset=utf-8',
      });
      res.end('<!doctype html><title>DMCA Admin</title>');
    };

    const disabled = createApiServer({ ...stubDeps(), dmcaHandler });
    const disabledBase = `http://127.0.0.1:${await disabled.ready}`;
    try {
      const res = await fetch(`${disabledBase}/admin/docs`);
      expect(res.status).toBe(404);
      expect(seen).toEqual([]);
    } finally {
      await disabled.close();
    }

    const enabled = createApiServer({
      ...stubDeps(),
      dmcaHandler,
      dmcaAdminDocsEnabled: true,
    });
    const enabledBase = `http://127.0.0.1:${await enabled.ready}`;
    try {
      const res = await fetch(`${enabledBase}/admin/docs`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-security-policy')).toBe("default-src 'self'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await res.text()).toContain('DMCA Admin');
      expect(seen).toEqual(['/admin/docs']);
    } finally {
      await enabled.close();
    }
  });
});

describe('連線層硬化：用戶端中途斷線不得讓伺服器崩潰（socket error handler 置頂）', () => {
  let localDeps: ReturnType<typeof stubDeps>;
  let localServer: Awaited<ReturnType<typeof createApiServer>>;
  let localBase = '';
  let localPort = 0;

  beforeAll(async () => {
    localDeps = stubDeps();
    localServer = createApiServer(localDeps);
    localPort = await localServer.ready;
    localBase = `http://127.0.0.1:${localPort}`;
  });
  afterAll(() => localServer.close());

  it('送出 headers 後立刻摧毀連線，伺服器仍存活並可正常處理後續請求', async () => {
    await new Promise<void>((resolve, reject) => {
      const socket = connect(localPort, '127.0.0.1', () => {
        socket.write('POST /pin HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1000000\r\n\r\n');
        socket.destroy();
        resolve();
      });
      socket.on('error', reject);
    });

    // 給伺服器一點時間處理這個連線中斷事件
    await new Promise((resolve) => setTimeout(resolve, 100));

    const res = await fetch(`${localBase}/stats`);
    expect(res.status).toBe(200);
  });
});

describe('瀏覽器跨來源 CORS：明示 allowlist、preflight 與安全預設', () => {
  const trustedOrigin = 'https://play.open4wd.org';

  function corsDeps(origins?: readonly string[]): ReturnType<typeof stubDeps> {
    const localDeps = stubDeps();
    if (origins !== undefined) {
      Object.assign(localDeps.config, { corsAllowedOrigins: origins });
    }
    return localDeps;
  }

  it('可信 origin 的 POST preflight 回 204，明示單一 origin、GET/POST 方法與 content-type header', async () => {
    const localServer = createApiServer(corsDeps([trustedOrigin]));
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const res = await fetch(`${localBase}/pin`, {
        method: 'OPTIONS',
        headers: {
          origin: trustedOrigin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(trustedOrigin);
      expect(res.headers.get('access-control-allow-origin')).not.toBe('*');
      expect(res.headers.get('access-control-allow-methods')).toBe('GET, POST');
      expect(res.headers.get('access-control-allow-headers')).toBe('content-type');
      expect(res.headers.get('vary')).toContain('Origin');
    } finally {
      await localServer.close();
    }
  });

  it('可信 origin 的 GET 與 POST 實際回應都帶 ACAO；不啟用 credentials', async () => {
    const localDeps = corsDeps([trustedOrigin]);
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const getRes = await fetch(`${localBase}/stats`, {
        headers: { origin: trustedOrigin },
      });
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('access-control-allow-origin')).toBe(trustedOrigin);
      expect(getRes.headers.get('access-control-allow-credentials')).toBeNull();

      const postRes = await fetch(`${localBase}/pin`, {
        method: 'POST',
        headers: { origin: trustedOrigin, 'content-type': 'application/json' },
        body: JSON.stringify(await signedPin(localDeps.whitelisted, canonicalTestCid('bafyCors'))),
      });
      expect(postRes.status).toBe(200);
      expect(postRes.headers.get('access-control-allow-origin')).toBe(trustedOrigin);
      expect(postRes.headers.get('access-control-allow-credentials')).toBeNull();
    } finally {
      await localServer.close();
    }
  });

  it('未列入 allowlist 的 origin preflight fail-closed，且不回 ACAO', async () => {
    const localServer = createApiServer(corsDeps([trustedOrigin]));
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const res = await fetch(`${localBase}/pin`, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://attacker.example',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      });
      expect(res.status).toBe(403);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
      expect(res.headers.get('vary')).toContain('Origin');
    } finally {
      await localServer.close();
    }
  });

  it('空 allowlist 預設不開放跨來源；沒有 Origin 的同源請求維持正常', async () => {
    const localServer = createApiServer(corsDeps());
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const crossOrigin = await fetch(`${localBase}/stats`, {
        headers: { origin: trustedOrigin },
      });
      expect(crossOrigin.status).toBe(200);
      expect(crossOrigin.headers.get('access-control-allow-origin')).toBeNull();

      const sameOrigin = await fetch(`${localBase}/stats`);
      expect(sameOrigin.status).toBe(200);
      expect(await sameOrigin.json()).toHaveProperty('node_id');
    } finally {
      await localServer.close();
    }
  });

  it('preflight 不消耗 API token bucket 配額', async () => {
    const localDeps = corsDeps([trustedOrigin]);
    Object.assign(localDeps.config, { rateLimit: { capacity: 1, refillPerSec: 0 } });
    const localServer = createApiServer(localDeps);
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const preflight = await fetch(`${localBase}/stats`, {
        method: 'OPTIONS',
        headers: {
          origin: trustedOrigin,
          'access-control-request-method': 'GET',
        },
      });
      expect(preflight.status).toBe(204);

      const actual = await fetch(`${localBase}/stats`, {
        headers: { origin: trustedOrigin },
      });
      expect(actual.status).toBe(200);
    } finally {
      await localServer.close();
    }
  });

  it('直接組裝 ApiConfig 也拒絕 wildcard，不能繞過 loadConfig 開成全網域', () => {
    expect(() => createApiServer(corsDeps(['*']))).toThrow(/corsAllowedOrigins/);
  });

  it.each([
    {
      name: '非 GET/POST 方法',
      headers: {
        origin: trustedOrigin,
        'access-control-request-method': 'DELETE',
      },
    },
    {
      name: '未允許的 authorization header',
      headers: {
        origin: trustedOrigin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization',
      },
    },
  ] satisfies readonly { name: string; headers: Record<string, string> }[])(
    '$name 的 preflight fail-closed',
    async ({ headers }) => {
      const localServer = createApiServer(corsDeps([trustedOrigin]));
      const localBase = `http://127.0.0.1:${await localServer.ready}`;
      try {
        const res = await fetch(`${localBase}/pin`, {
          method: 'OPTIONS',
          headers: headers as Record<string, string>,
        });
        expect(res.status).toBe(403);
        expect(res.headers.get('access-control-allow-origin')).toBe(trustedOrigin);
      } finally {
        await localServer.close();
      }
    },
  );
});

describe('DMCA 下架期間的內容（HTTP）', () => {
  it('POST /pin 回 403 DMCA_TAKEN_DOWN；UGC 讀取不供應保存該內容的 root', async () => {
    const localDeps = stubDeps();
    const takenDown = canonicalTestCid('http taken down');
    const served = canonicalTestCid('http served');
    localDeps.takedowns.cids.add(STUB_CONTENT);
    const bytes = new TextEncoder().encode('block bytes');
    const localServer = createApiServer({
      ...localDeps,
      quota: {
        ...localDeps.quota,
        hasRootBlock: () => true,
        contentOf: (root) =>
          root === takenDown ? STUB_CONTENT : root === served ? `content:${root}` : undefined,
      },
      kubo: { ...localDeps.kubo, blockGet: async () => bytes },
    });
    const localBase = `http://127.0.0.1:${await localServer.ready}`;
    try {
      const pin = await fetch(`${localBase}/pin`, {
        method: 'POST',
        body: JSON.stringify(await signedPin(localDeps.whitelisted, takenDown)),
      });
      expect(pin.status).toBe(403);
      await expect(pin.json()).resolves.toEqual({ error: 'DMCA_TAKEN_DOWN' });

      for (const root of [takenDown, canonicalTestCid('http not recorded')]) {
        const hidden = await fetch(`${localBase}/api/ugc/${root}/blocks/${root}`);
        expect(hidden.status).toBe(404);
        await hidden.arrayBuffer();
      }
      const visible = await fetch(`${localBase}/api/ugc/${served}/blocks/${served}`);
      expect(visible.status).toBe(200);
      await visible.arrayBuffer();
    } finally {
      await localServer.close();
    }
  });
});

describe('pin／unpin 的 nonce 在授權通過後收錄', () => {
  const admin = makeSigner(40); // 白名單成員
  const owner = makeSigner(41); // 非白名單，信譽達標
  const unlisted = makeSigner(42); // 非白名單，無信譽
  let localDeps: ReturnType<typeof stubDeps>;
  let localServer: Awaited<ReturnType<typeof createApiServer>>;
  let localBase = '';

  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(`${localBase}${path}`, { method: 'POST', body: JSON.stringify(body) });

  beforeAll(async () => {
    localDeps = stubDeps({
      config: {
        auth: { authorizedSigners: [admin.peerId], reputationThreshold: 500 },
        rateLimit: { capacity: 1000, refillPerSec: 0 },
        signerRateLimit: { capacity: 1000, refillPerSec: 0 },
      },
      authDeps: {
        reputationOf: (signer) => (signer === owner.peerId ? 600 : undefined),
        isRepeatInfringer: () => false,
      },
    });
    localServer = createApiServer(localDeps);
    localBase = `http://127.0.0.1:${await localServer.ready}`;
  });
  afterAll(() => localServer.close());

  it('已授權的 pin 請求原樣重送回 403 SIG_INVALID', async () => {
    const body = await signedPin(admin, canonicalTestCid('nonce-order pin resend'));
    expect((await post('/pin', body)).status).toBe(200);
    const resent = await post('/pin', body);
    expect(resent.status).toBe(403);
    expect(await resent.json()).toMatchObject({ error: 'SIG_INVALID' });
  });

  it('未獲授權的 pin 請求原樣重送，兩次都回 403 NOT_AUTHORIZED', async () => {
    const body = await signedPin(unlisted, canonicalTestCid('nonce-order pin unlisted'));
    for (let i = 0; i < 2; i += 1) {
      const res = await post('/pin', body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'NOT_AUTHORIZED' });
    }
  });

  it('已授權的 unpin 請求原樣重送回 403 SIG_INVALID', async () => {
    const cid = canonicalTestCid('nonce-order unpin resend');
    expect((await post('/pin', await signedPin(owner, cid))).status).toBe(200);
    const body = await signedUnpin(admin, cid);
    expect((await post('/unpin', body)).status).toBe(200);
    const resent = await post('/unpin', body);
    expect(resent.status).toBe(403);
    expect(await resent.json()).toMatchObject({ error: 'SIG_INVALID' });
  });

  it('未獲授權的 unpin 請求原樣重送，兩次都回 403 NOT_AUTHORIZED', async () => {
    const cid = canonicalTestCid('nonce-order unpin unlisted');
    expect((await post('/pin', await signedPin(owner, cid))).status).toBe(200);
    const body = await signedUnpin(unlisted, cid);
    for (let i = 0; i < 2; i += 1) {
      const res = await post('/unpin', body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'NOT_AUTHORIZED' });
    }
    expect(localDeps.cluster.unpinned).not.toContain(cid);
  });

  it('nonce 收錄失敗時，已授權的 pin 與 unpin 都回 403 SIG_INVALID，不 pin 也不 unpin', async () => {
    const cid = canonicalTestCid('nonce-order add rejected');
    const pinnedCid = canonicalTestCid('nonce-order add rejected pinned');
    expect((await post('/pin', await signedPin(owner, pinnedCid))).status).toBe(200);
    const addSpy = vi.spyOn(NonceCache.prototype, 'add').mockReturnValue(false);
    try {
      const pinRes = await post('/pin', await signedPin(admin, cid));
      expect(pinRes.status).toBe(403);
      expect(await pinRes.json()).toMatchObject({ error: 'SIG_INVALID' });
      expect(localDeps.cluster.pinned.some((p) => p.cid === cid)).toBe(false);

      const unpinRes = await post('/unpin', await signedUnpin(admin, pinnedCid));
      expect(unpinRes.status).toBe(403);
      expect(await unpinRes.json()).toMatchObject({ error: 'SIG_INVALID' });
      expect(localDeps.cluster.unpinned).not.toContain(pinnedCid);
    } finally {
      addSpy.mockRestore();
    }
  });

  it('同一筆 unpin 請求在授權查詢期間同時到達兩次：一筆 200、一筆 403 SIG_INVALID，只 unpin 一次', async () => {
    const cid = canonicalTestCid('nonce-order unpin concurrent');
    expect((await post('/pin', await signedPin(owner, cid))).status).toBe(200);
    const body = await signedUnpin(owner, cid);

    // 兩筆請求的單 CID 查詢都到達後才一起放行，讓兩筆都在對方收錄 nonce 之前完成授權查詢。
    const originalGet = localDeps.cluster.get.bind(localDeps.cluster);
    let arrived = 0;
    let releaseBoth: () => void = () => undefined;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const getSpy = vi.spyOn(localDeps.cluster, 'get').mockImplementation(async (queried) => {
      const record = await originalGet(queried);
      arrived += 1;
      if (arrived === 2) releaseBoth();
      await bothArrived;
      return record;
    });
    try {
      const responses = await Promise.all([post('/unpin', body), post('/unpin', body)]);
      const statuses = responses.map((res) => res.status).sort((a, b) => a - b);
      expect(statuses).toEqual([200, 403]);
      const rejected = responses.find((res) => res.status === 403);
      expect(await rejected?.json()).toMatchObject({ error: 'SIG_INVALID' });
      expect(localDeps.cluster.unpinned.filter((unpinned) => unpinned === cid)).toHaveLength(1);
    } finally {
      getSpy.mockRestore();
    }
  });
});
