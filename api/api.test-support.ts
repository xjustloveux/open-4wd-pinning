/**
 * 測試專用替身——僅供 api 目錄下的 *.spec.ts 使用，不是對外 API（不從 index.ts 匯出）。
 *
 * 金鑰生成與原始簽章以 @noble/curves 進行，待簽訊息以 vendored 的 buildSignedMessage 組裝。測試替身
 * 以目錄為範圍，本檔與 auth/auth.test-support.ts 各自獨立。
 *
 * 簽章輸出走 HTTP JSON body：nonce／signature 兩個二進位欄位序列化成 hex 字串，欄位名稱與編碼與
 * server.ts 的 decodeWireBody 一致。
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import type { AuthDeps, PinPayload, UnpinPayload } from '../auth';
import {
  Protocol,
  buildSignedMessage,
  publicKeyToPeerId,
  type PeerId,
  type PinRequestCategory,
} from '../core';
import { canonicalTestCid } from '../scripts/cid-spellings.test-support';
import type {
  ClusterClient,
  KuboClient,
  PinRecord,
  QuotaAdmission,
  QuotaVerdict,
} from '../pinning';
import type {
  ApiConfig,
  ApiDeps,
  ClusterPort,
  DenyListPort,
  DmcaTakedownPort,
  PinExecutor,
  QuotaPort,
  StatsBody,
} from './server';
import type { TokenBucketConfig } from './rate-limit';

export interface TestSigner {
  readonly peerId: PeerId;
  readonly privateKey: Uint8Array;
}

/** 以固定 seed 決定性衍生一把測試用 Ed25519 金鑰；同一 seed 恆回同一身分。純同步（無 I/O），
 * 讓 stubDeps() 整體維持同步——server.spec.ts 給定的 `deps = stubDeps();` 沒有 await。 */
export function makeSigner(seed: number): TestSigner {
  const privateKey = new Uint8Array(32).fill(seed);
  const publicKey = ed25519.getPublicKey(privateKey);
  return { peerId: publicKeyToPeerId(publicKey), privateKey };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 簽出一筆 pin／unpin 請求的 wire body（JSON 可序列化：nonce／signature 皆已轉 hex 字串）。 */
export async function signBody(
  signer: TestSigner,
  payload: PinPayload | UnpinPayload,
  timestamp: number = Date.now(),
): Promise<Record<string, unknown>> {
  const nonce = crypto.getRandomValues(new Uint8Array(Protocol.security.P2P_MESSAGE_NONCE_BYTES));
  const message = buildSignedMessage(payload, timestamp, nonce, signer.peerId);
  const signature = ed25519.sign(message, signer.privateKey);
  return {
    payload,
    timestamp,
    nonceHex: bytesToHex(nonce),
    signer: signer.peerId,
    signatureHex: bytesToHex(signature),
  };
}

const DEFAULT_CATEGORY = 'part';
const DEFAULT_SIZE_HINT_BYTES = 1024;

export async function signedPin(
  signer: TestSigner,
  cid: string,
  opts: { category?: PinRequestCategory; sizeHintBytes?: number; timestamp?: number } = {},
): Promise<Record<string, unknown>> {
  const payload: PinPayload = {
    type: 'pinning-pin',
    cid,
    category: opts.category ?? DEFAULT_CATEGORY,
    sizeHintBytes: opts.sizeHintBytes ?? DEFAULT_SIZE_HINT_BYTES,
  };
  return signBody(signer, payload, opts.timestamp);
}

export async function signedUnpin(
  signer: TestSigner,
  cid: string,
  opts: { timestamp?: number } = {},
): Promise<Record<string, unknown>> {
  const payload: UnpinPayload = { type: 'pinning-unpin', cid };
  return signBody(signer, payload, opts.timestamp);
}

export interface StubCluster extends ClusterPort {
  readonly pinned: PinRecord[];
  readonly unpinned: string[];
  /** list() 被呼叫的累計次數——供測試斷言授權判定沒有掃描整份 pinset。 */
  readonly listCalls: number;
  /** get() 被呼叫的累計次數——同上，供測試斷言單筆查詢確實被使用（或確實沒被使用，例如
   * 白名單短路情境）。 */
  readonly getCalls: number;
}

function createStubCluster(): StubCluster {
  const pinned: PinRecord[] = [];
  const unpinned: string[] = [];
  let listCalls = 0;
  let getCalls = 0;
  return {
    pinned,
    unpinned,
    get listCalls() {
      return listCalls;
    },
    get getCalls() {
      return getCalls;
    },
    async pin(cid, meta) {
      // 真 cluster 的 POST /pins/{cid} 是以 cid 為主鍵的 upsert：同一 cid 再次呼叫用新
      // metadata 整筆覆寫舊記錄（last-writer-wins），不是新增一筆重複紀錄。這裡照樣模擬。
      const idx = pinned.findIndex((p) => p.cid === cid);
      if (idx === -1) pinned.push({ cid, meta });
      else pinned[idx] = { cid, meta };
    },
    async unpin(cid) {
      unpinned.push(cid);
      const idx = pinned.findIndex((p) => p.cid === cid);
      if (idx !== -1) pinned.splice(idx, 1);
    },
    async *list() {
      listCalls += 1;
      // 對 pinned 拍一份快照再迭代：呼叫端（例如 reconcile 風格的掃描）可能在迭代過程中
      // 觸發 pin/unpin 副作用，若直接迭代活陣列，中途增刪會讓走訪行為不可預期。
      for (const record of [...pinned]) yield record;
    },
    async get(cid) {
      getCalls += 1;
      return pinned.find((p) => p.cid === cid);
    },
    async isPinned() {
      return true;
    },
    async peers() {
      return 1;
    },
  };
}

function createStubKubo(): KuboClient {
  return {
    async blockPut() {
      return 'bafyStub';
    },
    async hasBlock() {
      return true;
    },
    async stats() {
      return { repoSizeBytes: 0, availableBytes: 0 };
    },
  };
}

export interface StubQuota extends QuotaPort {
  nextVerdict: QuotaVerdict;
  readonly recordPinCalls: PinRecord[];
  readonly recordUnpinCalls: string[];
  readonly activeReservations: number;
}

function createStubQuota(): StubQuota {
  const recordPinCalls: PinRecord[] = [];
  const recordUnpinCalls: string[] = [];
  let verdict: QuotaVerdict = { allowed: true };
  let nextReservationId = 1;
  const reservations = new Map<string, QuotaAdmission>();
  return {
    get nextVerdict() {
      return verdict;
    },
    set nextVerdict(v: QuotaVerdict) {
      verdict = v;
    },
    admit: () => verdict,
    reserve: (input) => {
      if (!verdict.allowed) {
        return { allowed: false, reason: verdict.reason ?? 'global-size' };
      }
      const reservationId = `stub-${nextReservationId}`;
      nextReservationId += 1;
      reservations.set(reservationId, input);
      return { allowed: true, reservationId };
    },
    recheck: (reservationId, input) => {
      const reserved = reservations.get(reservationId);
      if (
        reserved === undefined ||
        input.logicalSizeBytes > reserved.logicalSizeBytes ||
        input.physicalSizeBytes > reserved.physicalSizeBytes
      ) {
        return { allowed: false, reason: 'reservation-exceeded' };
      }
      return verdict;
    },
    release: (reservationId) => {
      reservations.delete(reservationId);
    },
    commit: (reservationId, rec) => {
      reservations.delete(reservationId);
      recordPinCalls.push(rec);
    },
    recordPin: (rec) => {
      recordPinCalls.push(rec);
    },
    recordUnpin: (cid) => {
      recordUnpinCalls.push(cid);
    },
    updateRecord: (rec) => {
      recordPinCalls.push(rec);
    },
    lockCid: async () => () => undefined,
    hasPin: () => false,
    hasReservation: (cid) => [...reservations.values()].some((input) => input.cid === cid),
    hasRootBlock: () => false,
    contentOf: (cid) => cid,
    recordPinCalls,
    recordUnpinCalls,
    get activeReservations() {
      return reservations.size;
    },
  };
}

function createStubDenyList(blacklistedCid: string): DenyListPort {
  return {
    isBlacklisted: (cid) => cid === blacklistedCid,
    isRetired: () => false,
  };
}

export interface StubTakedowns extends DmcaTakedownPort {
  /** DMCA 下架期間的內容 CID；測試直接增刪。 */
  readonly cids: Set<string>;
}

/** DMCA 下架期間內容 CID 集合的替身；預設為空。 */
export function createStubTakedowns(): StubTakedowns {
  const cids = new Set<string>();
  return { cids, isTakenDown: (cid) => cids.has(cid) };
}

function createStubAuthDeps(): AuthDeps {
  return {
    reputationOf: () => undefined,
    isRepeatInfringer: () => false,
  };
}

/** PinExecutor 替身中每件作品的內容 CID。 */
export const STUB_CONTENT = 'stub-content';

function createStubPinExecutor(cluster: ClusterClient): PinExecutor {
  void cluster;
  return {
    async preparePin({ sizeHintBytes, onContent }) {
      onContent(STUB_CONTENT);
      return {
        logicalSizeBytes: sizeHintBytes,
        blocks: [{ cid: `stub:${sizeHintBytes}`, sizeBytes: sizeHintBytes }],
        content: STUB_CONTENT,
      };
    },
    async unpin({ cid }) {
      await cluster.unpin(cid);
    },
  };
}

async function stubStats(): Promise<StatsBody> {
  return {
    node_id: 'test-node',
    version: '0.0.0-test',
    uptime: 0,
    total_pinned_count: 0,
    total_size_bytes: 0,
    available_space_bytes: 0,
    ipfs_cluster_peers: 1,
    last_sync_timestamp: 0,
    accepting_pins: true,
    quota_used_bytes: 0,
    quota_limit_bytes: 1024 ** 4,
  };
}

export interface StubConfigOverrides {
  readonly auth?: ApiConfig['auth'];
  readonly pinTimeoutMs?: number;
  readonly rateLimit?: TokenBucketConfig;
  readonly signerRateLimit?: TokenBucketConfig;
  readonly provider?: ApiConfig['provider'];
}

export interface StubOverrides {
  readonly config?: StubConfigOverrides;
  readonly authDeps?: AuthDeps;
  readonly pinExecutor?: PinExecutor;
}

export interface StubDepsResult extends ApiDeps {
  readonly quota: StubQuota;
  readonly cluster: StubCluster;
  readonly takedowns: StubTakedowns;
  readonly whitelisted: TestSigner;
  readonly stranger: TestSigner;
  readonly blacklistedCid: string;
}

/**
 * 建立一整套 ApiDeps 測試替身（同步——見 makeSigner 註解）。預設：`whitelisted` 是唯一白名單
 * signer、`stranger` 未獲任何授權、`blacklistedCid` 恆被 denyList 判黑名單、quota 恆放行
 * （可經 `.nextVerdict` 動態改判）、rate limit 的 capacity/refillPerSec 皆
 * 1000，供多個 it() 共用同一顆 server。驗證限流邊界的測試以 overrides.config.rateLimit 給小值，並建立
 * 獨立的 server 實例。
 */
export function stubDeps(overrides: StubOverrides = {}): StubDepsResult {
  const whitelisted = makeSigner(1);
  const stranger = makeSigner(2);
  const blacklistedCid = canonicalTestCid('blacklisted');

  const cluster = createStubCluster();
  const kubo = createStubKubo();
  const quota = createStubQuota();
  const denyList = createStubDenyList(blacklistedCid);
  const authDeps = overrides.authDeps ?? createStubAuthDeps();
  const pinExecutor = overrides.pinExecutor ?? createStubPinExecutor(cluster);

  const config: ApiConfig = {
    port: 0,
    auth: overrides.config?.auth ?? { authorizedSigners: [whitelisted.peerId] },
    pinTimeoutMs: overrides.config?.pinTimeoutMs ?? 5_000,
    rateLimit: overrides.config?.rateLimit ?? { capacity: 1000, refillPerSec: 1000 },
    signerRateLimit: overrides.config?.signerRateLimit ?? { capacity: 1000, refillPerSec: 1000 },
    provider: overrides.config?.provider ?? {
      ugcReadEnabled: true,
      ugcWriteEnabled: true,
      legalNoticeEnabled: false,
      counterNoticeEnabled: false,
      transparencyEnabled: false,
      designatedAgentRegistration: 'not-declared',
    },
  };

  return {
    config,
    quota,
    cluster,
    kubo,
    denyList,
    takedowns: createStubTakedowns(),
    authDeps,
    stats: stubStats,
    providerId: 'test-node',
    pinExecutor,
    unfinished: { track: () => undefined },
    whitelisted,
    stranger,
    blacklistedCid,
  };
}
