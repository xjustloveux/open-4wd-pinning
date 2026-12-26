/**
 * 管理 HTTP 服務：`GET /stats`／`POST /pin`／`POST /unpin`。
 *
 * pin 流程閘順序（固定，不可調換）：per-IP 限流 → verify（簽章＋時戳＋nonce 查詢）→ authorize（白名單 ∪
 * 信譽閾值，pin 動作另過 repeat-infringer 一票否決）→ per-signer 限流 → nonce 收錄 →
 * denyList（作品 CID 黑名單與退役，不擋 unpin）→ 既有 pin 記錄的內容是否在 DMCA 下架期間
 * （不分 signer 與 category 一律拒絕）→ 已保存的作品加入請求者（見下方「請求者集合」）→ quota.reserve
 * （以 signed sizeHintBytes 保留最壞情況）→ pinExecutor.preparePin（有界搬 DAG；讀出作品
 * 的內容 CID 時判定 DMCA 下架期間，命中即停止搬運並拒絕）→ quota.recheck（實量）→ 取得該 CID 的
 * 記錄變更權，依目前的狀態再判定黑名單、退役與 DMCA 下架期間 → cluster.pin →
 * 確認 Cluster 已 pin、區塊都在本機 → DMCA 下架期間複查 → quota.commit。任何前置失敗都 release
 * reservation；只有確認與複查都通過才入帳。自 denyList 起的流程在 `pin-flow.ts`（不依賴 HTTP）。UGC
 * 讀取路徑以 root 入帳的內容 CID 判定，不供應 DMCA 下架期間的內容；Kubo 回報區塊不在本機時回 404，
 * 其他 Kubo 錯誤回 503。
 *
 * 請求者集合：一件作品在 Cluster 只有一筆 pin，metadata 的 `signers` 記下每一位請求保存它的 signer。
 * Cluster 對同一 CID 的 pin 是以 cid 為主鍵的 upsert、整筆覆寫 metadata，所以每次寫入都帶完整的集合。
 * 對已保存的作品送出 /pin 的 signer 加入集合，不搬運內容；系統自動保存（source:'auto'）與請求者並存。
 *
 * unpin 的授權規則與 `authorize()` 的白名單∪信譽門檻不同：白名單成員取消整件，不查 cluster；其他人
 * 只能取消自己在請求者集合裡，或在 DMCA 案卷裡等待放回的那一筆，兩者都沒有即 NOT_AUTHORIZED。集合清空且沒有
 * 系統自動保存時解除保存（見 `unpin-flow.ts`）。repeat-infringer 否決與信譽門檻皆不適用於 unpin
 * （被標記者可以取消自己的請求）。
 *
 * 重複侵權的判定來自 `authDeps.isRepeatInfringer`（由組裝端決定其依據），本檔只透過 `authorize()`
 * 間接使用；`denyList` 提供作品 CID 的黑名單與退役兩項查詢，`ApiDeps.denyList` 的型別只要求這兩個方法。
 *
 * 請求處理的界線：
 * 1. socket 的 error listener 置於請求處理最前面，涵蓋整個請求生命週期。
 * 2. body 讀取設 1 MiB 硬上限，超過立即中止累積（不 destroy socket，讓回應能正常送出）。
 * 3. per-IP 限流在讀取 body 之前執行；授權通過後再套 per-signer／operation 桶。
 */
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { isCidV1, parseCanonicalCidString } from '../core';
import { authorize, NonceCache, verifyPinRequest, type AuthConfig, type AuthDeps } from '../auth';
import {
  isKuboBlockNotFoundError,
  type ClusterClient,
  type KuboClient,
  type PinRecord,
  type QuotaAdmission,
  type QuotaBlockMeasurement,
  type QuotaReservation,
  type QuotaVerdict,
  type UnfinishedPinSink,
} from '../pinning';
import { runPinFlow, type DmcaTakedownPort, type HeldRequestsPort } from './pin-flow';
import { canCancel, runUnpinFlow } from './unpin-flow';
import {
  checkRate,
  pruneRateWindows,
  type TokenBucketConfig,
  type TokenBucketState,
} from './rate-limit';
import type { ApiMetricRoute, HttpStatusClass, PinningMetrics } from '../metrics';
import {
  makeProviderDescriptor,
  type DesignatedAgentRegistration,
  type ProviderPolicyUrls,
} from './provider-descriptor';

/** ApiDeps.quota 所需的最小介面——QuotaLedger 的公開方法子集，只含 api 模組會用到的方法。QuotaLedger
 * 是帶 private 欄位的 class，TS 對它採名義型別；這個介面讓 QuotaLedger 實例與純物件的測試替身都能注入。 */
export interface QuotaPort {
  admit(input: QuotaAdmission): QuotaVerdict;
  reserve(input: QuotaAdmission): QuotaReservation;
  recheck(reservationId: string, input: QuotaAdmission): QuotaVerdict;
  release(reservationId: string): void;
  commit(reservationId: string, rec: PinRecord, blocks?: readonly QuotaBlockMeasurement[]): void;
  recordPin(rec: PinRecord, blocks?: readonly QuotaBlockMeasurement[]): void;
  recordUnpin(cid: string): void;
  /** 把一筆已入帳的 pin 換成 Cluster 記錄目前的請求者與 metadata。 */
  updateRecord(record: PinRecord): void;
  /** 等候並取得一個 CID 的記錄變更權；回傳釋放函式。 */
  lockCid(cid: string): Promise<() => void>;
  /** 指定根 CID 是否已入帳。 */
  hasPin(cid: string): boolean;
  /** 指定根 CID 是否有進行中的保留。 */
  hasReservation(cid: string): boolean;
  /** 目前仍受本 provider 保留的 root，是否真的包含指定 traversal block。 */
  hasRootBlock(rootCid: string, blockCid: string): boolean;
  /** 指定根 CID 入帳的 pin 所保存的內容 CID；沒有入帳時為 undefined。 */
  contentOf(cid: string): string | undefined;
}

/** ApiDeps.denyList 所需的最小介面——黑名單與退役查詢；DenyList 實例與純物件的測試替身都滿足它。 */
export interface DenyListPort {
  isBlacklisted(cid: string): boolean;
  /** 節點帳本目前是否記這件作品為退役。 */
  isRetired(cid: string): boolean;
}

/** ApiDeps.cluster 所需的介面：ClusterClient 的全部操作，其中 get()（單筆查詢）為必要——pin／unpin
 * 以它判定請求者集合。`createClusterClient()` 的回傳型別滿足這個介面。 */
export interface ClusterPort extends ClusterClient {
  get(cid: string): Promise<PinRecord | undefined>;
}

/** 描述公開統計端點回傳的服務運作狀態。 */
export interface StatsBody {
  readonly node_id: string;
  readonly version: string;
  readonly uptime: number;
  readonly total_pinned_count: number;
  readonly total_size_bytes: number;
  readonly available_space_bytes: number;
  readonly ipfs_cluster_peers: number;
  readonly last_sync_timestamp: number;
  readonly accepting_pins: boolean;
  readonly quota_used_bytes: number;
  readonly quota_limit_bytes: number;
}

/** 承載準備 pin 所需的有界且可取消輸入。 */
export interface PinExecutorPinParams {
  readonly cid: string;
  /** 簽章涵蓋的完整 logical DAG 硬上限；實作必須在寫入超額 block 前停止。 */
  readonly sizeHintBytes: number;
  /** pinTimeoutMs 逾時時會被 abort；Promise 本身不可取消，實作以這個 signal 停止底層的 DAG 抓取。 */
  readonly signal: AbortSignal;
  /** 讀出作品的內容 CID 之後、任何區塊寫入 Kubo 之前呼叫；拋出時停止準備並把該錯誤原樣傳出。 */
  readonly onContent: (content: string) => void;
}

/** 承載移除 pin 所需的目標與取消訊號。 */
export interface PinExecutorUnpinParams {
  readonly cid: string;
  readonly signal: AbortSignal;
}

/** 準備作品的完整 DAG 與取消 pin 的執行介面；實作見 `app/pin-wiring.ts` 的 `createPinExecutor`。 */
export interface PinExecutor {
  /**
   * 準備一件作品的完整 DAG：作品根區塊與它所指的內容。
   *
   * @returns 完整 DAG 的位元組數（含作品根區塊）、逐塊量測與作品的內容 CID。
   * @throws PinInvalidWorkError CID 不是一件合格的作品，或與帳本紀錄不一致。
   * @throws PinResourceLimitError DAG 超過大小或結構上限。
   */
  preparePin(params: PinExecutorPinParams): Promise<{
    logicalSizeBytes: number;
    blocks: readonly QuotaBlockMeasurement[];
    content: string;
  }>;
  unpin(params: PinExecutorUnpinParams): Promise<void>;
}

/** 設定 HTTP API 邊界、授權、限制與對外聲明能力。 */
export interface ApiConfig {
  /** 監聽埠；0＝由作業系統指派（測試用）。 */
  readonly port: number;
  /**
   * 瀏覽器跨來源 API 的明示 origin allowlist；空集／省略＝fail-closed。只接受 HTTP(S)
   * origin，不接受 wildcard、credentials、path、query 或 fragment。
   */
  readonly corsAllowedOrigins?: readonly string[];
  readonly auth: AuthConfig;
  /** pinExecutor 整體逾時（ms）；省略＝120_000。 */
  readonly pinTimeoutMs?: number;
  /** 省略＝套用本檔的保守內建預設（見 DEFAULT_RATE_LIMIT）。 */
  readonly rateLimit?: TokenBucketConfig;
  /** 授權通過後依 signer 身分與操作計算的第二層 token bucket。 */
  readonly signerRateLimit?: TokenBucketConfig;
  readonly provider: {
    readonly ugcReadEnabled: boolean;
    readonly ugcWriteEnabled: boolean;
    readonly legalNoticeEnabled: boolean;
    readonly counterNoticeEnabled: boolean;
    readonly transparencyEnabled: boolean;
    readonly designatedAgentRegistration: DesignatedAgentRegistration;
    readonly policies?: ProviderPolicyUrls;
  };
}

/** 注入 HTTP API 使用的儲存、政策、指標與執行連接埠。 */
export interface ApiDeps {
  readonly config: ApiConfig;
  readonly quota: QuotaPort;
  readonly cluster: ClusterPort;
  readonly kubo: KuboClient;
  readonly denyList: DenyListPort;
  /** DMCA 下架期間的內容 CID；`/pin` 拒絕保存它的作品，UGC 讀取路徑不供應。 */
  readonly takedowns: DmcaTakedownPort;
  /** DMCA 案卷裡等待放回的請求；DMCA 關閉時省略。 */
  readonly heldRequests?: HeldRequestsPort;
  readonly authDeps: AuthDeps;
  stats(): Promise<StatsBody>;
  readonly providerId: string;
  readonly pinExecutor: PinExecutor;
  /** 取消失敗、留待背景取消的 pin 登記到這裡。 */
  readonly unfinished: UnfinishedPinSink;
  /**
   * `/api/dmca/*` 命名空間的委派處理器（單一 dispatcher 注入點）。組裝端在 DMCA 啟用時
   * 傳入 dmca 模組的請求處理器——本 server 對這個前綴的請求直接委派給它，由它全權負責回應
   * （含 dmca 自有的限流／body 上限）。http.Server 只掛本檔這一個 request listener。未提供
   * （DMCA 關閉）時，`/api/dmca/*` 一律回 404 並正常結束回應。
   */
  readonly dmcaHandler?: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  /** 明示啟用後才把 self-host Swagger 的 `/admin/*` 路徑交給 dmcaHandler。 */
  readonly dmcaAdminDocsEnabled?: boolean;
  /** 預設省略＝no-op；metrics listener 與本 API listener 必須分離。 */
  readonly metrics?: PinningMetrics;
}

/** 提供執行中 API 的實際監聽埠與平順關閉操作。 */
export interface RunningApiServer {
  /** 實際監聽的埠；config.port 為 0 時由作業系統指派，故須等 listen 完成。 */
  readonly ready: Promise<number>;
  readonly close: () => Promise<void>;
}

const DEFAULT_PIN_TIMEOUT_MS = 120_000;
// 1 MiB；超過立即中止累積、回 413。
const MAX_BODY_BYTES = 1_048_576;

// capacity=20／refillPerSec=1：單一桶在 NonceCache 的 60s TTL 窗內至多放行
// capacity + refillPerSec*60 = 80 筆（初始滿桶 20 顆 + 60 秒內以 1/sec 補充的 60 顆）。
// per-IP 桶與 per-signer／operation 桶預設都取這組值。
const DEFAULT_RATE_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSec: 1 };
const CORS_ALLOWED_METHODS = 'GET, POST';
const CORS_ALLOWED_HEADERS = 'content-type';
const PINNING_SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'geolocation=(), microphone=(), camera=()',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000; includeSubDomains; preload',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
} as const;

class PayloadTooLargeError extends Error {}
class InvalidJsonError extends Error {}

export {
  DMCA_TAKEN_DOWN,
  INVALID_WORK,
  PinInvalidWorkError,
  PinResourceLimitError,
  type DmcaTakedownPort,
} from './pin-flow';

function metricRoute(req: IncomingMessage): ApiMetricRoute {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (path === '/provider') return 'provider';
  if (path === '/stats') return 'stats';
  if (path === '/pin') return 'pin';
  if (path === '/unpin') return 'unpin';
  if (path.startsWith('/api/ugc/')) return 'ugc_read';
  if (path.startsWith('/api/dmca/')) return 'dmca';
  if (path.startsWith('/admin/')) return 'dmca';
  return 'not_found';
}

/**
 * 解析受控 UGC block 讀取路徑。root 與 block 都必須是 CIDv1 的 canonical base32 字串：pin 記錄、
 * traversal 索引與黑名單都以這個字串為鍵，同一個 CID 只有這一種寫法會被接受。
 *
 * @param pathname 請求路徑。
 * @returns 兩段 CID 字串；路徑不符或任一段不是 canonical 字串時為 undefined。
 */
function parseUgcBlockPath(pathname: string): { rootCid: string; blockCid: string } | undefined {
  const match = /^\/api\/ugc\/([^/]+)\/blocks\/([^/]+)$/.exec(pathname);
  if (match === null) return undefined;
  let rootCid: string;
  let blockCid: string;
  try {
    rootCid = decodeURIComponent(match[1]!);
    blockCid = decodeURIComponent(match[2]!);
  } catch {
    return undefined;
  }
  if (
    parseCanonicalCidString(rootCid, 'base32', isCidV1) === null ||
    parseCanonicalCidString(blockCid, 'base32', isCidV1) === null
  )
    return undefined;
  return { rootCid, blockCid };
}

function statusClass(status: number): HttpStatusClass {
  if (status >= 500) return '5xx';
  if (status >= 400) return '4xx';
  return '2xx';
}

function normalizeCorsOrigin(value: string, configField: string): string {
  if (value === '*') {
    throw new TypeError(`${configField} does not allow wildcard "*"`);
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${configField} contains an invalid origin`);
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    (url.pathname !== '' && url.pathname !== '/') ||
    url.search !== '' ||
    url.hash !== '' ||
    url.origin === 'null'
  ) {
    throw new TypeError(
      `${configField} accepts only scheme + host (+ port), without credentials/path/query/fragment`,
    );
  }
  return url.origin;
}

function appendVaryOrigin(res: ServerResponse): void {
  const existing = res.getHeader('vary');
  const values = (
    Array.isArray(existing) ? existing : typeof existing === 'string' ? existing.split(',') : []
  ).map((value) => value.trim());
  if (!values.some((value) => value.toLowerCase() === 'origin')) values.push('Origin');
  res.setHeader('vary', values.join(', '));
}

function requestCorsOrigin(req: IncomingMessage): string | undefined {
  const header = req.headers.origin;
  if (typeof header !== 'string') return undefined;
  try {
    return normalizeCorsOrigin(header, 'Origin');
  } catch {
    return undefined;
  }
}

function requestedCorsHeaders(req: IncomingMessage): string[] {
  const header = req.headers['access-control-request-headers'];
  if (typeof header !== 'string') return [];
  return header
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value !== '');
}

function applySecurityHeaders(res: ServerResponse): void {
  for (const [name, value] of Object.entries(PINNING_SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(text);
}

function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

/** 讀取整包 request body，超過上限立即中止累積並拒收；不 destroy socket，錯誤回應由同一條連線送出，
 * 剩餘 body 讀到但不保留。空 body 回 undefined；JSON 語法錯誤拋 InvalidJsonError。 */
function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new InvalidJsonError());
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function hexToBytes(hex: string): Uint8Array | undefined {
  if (hex.length === 0 || hex.length % 2 !== 0) return undefined;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    const byteStr = hex.slice(i * 2, i * 2 + 2);
    if (!/^[0-9a-fA-F]{2}$/.test(byteStr)) return undefined;
    bytes[i] = Number.parseInt(byteStr, 16);
  }
  return bytes;
}

/**
 * wire body（`{ payload, timestamp, nonceHex, signer, signatureHex }`，nonce／signature 以
 * hex 字串攜帶——JSON 無法直接乘載原始 bytes）解碼成 `verifyPinRequest` 認得的形狀
 * （`nonce`／`signature` 為 Uint8Array）。nonce 與 signature 兩個二進位欄位統一用同一種
 * hex 編碼慣例，wire 格式只需要一套編解碼規則、呼叫端也不用記兩種寫法。任何欄位缺失或 hex
 * 格式不對，個別產出 undefined，交給 `verifyPinRequest` 內部的形狀檢查統一判定為
 * SIG_INVALID，這裡不用另外拋錯。
 */
function decodeWireBody(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const obj = raw as Record<string, unknown>;
  const nonceHex = obj['nonceHex'];
  const signatureHex = obj['signatureHex'];
  return {
    payload: obj['payload'],
    timestamp: obj['timestamp'],
    nonce: typeof nonceHex === 'string' ? hexToBytes(nonceHex) : undefined,
    signer: obj['signer'],
    signature: typeof signatureHex === 'string' ? hexToBytes(signatureHex) : undefined,
  };
}

/** 以失敗關閉授權與有界請求處理啟動 Pinning HTTP API。 */
export function createApiServer(deps: ApiDeps): RunningApiServer {
  const nonces = new NonceCache();
  const rateWindows = new Map<string, TokenBucketState>();
  const signerRateWindows = new Map<string, TokenBucketState>();
  const rateLimitConfig = deps.config.rateLimit ?? DEFAULT_RATE_LIMIT;
  const signerRateLimitConfig = deps.config.signerRateLimit ?? DEFAULT_RATE_LIMIT;
  const pinTimeoutMs = deps.config.pinTimeoutMs ?? DEFAULT_PIN_TIMEOUT_MS;
  const corsAllowedOrigins = new Set(
    (deps.config.corsAllowedOrigins ?? []).map((origin) =>
      normalizeCorsOrigin(origin, 'corsAllowedOrigins'),
    ),
  );

  const checkClientRate = (req: IncomingMessage): boolean => {
    const ip = clientIp(req);
    const now = Date.now();
    const result = checkRate(rateWindows.get(ip), now, rateLimitConfig);
    rateWindows.set(ip, result.state);
    // 存回這次請求的桶狀態之後才回收 rateWindows（見 pruneRateWindows）：每次呼叫結束時 map 大小都
    // 不超過上限。
    pruneRateWindows(rateWindows, now, rateLimitConfig);
    return result.allowed;
  };

  const checkSignerRate = (signer: string, operation: 'pin' | 'unpin'): boolean => {
    const now = Date.now();
    // pin 與 unpin 分桶：pin 的用量不計入 unpin 的額度。
    const key = `${operation}:${signer}`;
    const result = checkRate(signerRateWindows.get(key), now, signerRateLimitConfig);
    signerRateWindows.set(key, result.state);
    pruneRateWindows(signerRateWindows, now, signerRateLimitConfig);
    return result.allowed;
  };

  const handlePin = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      if (err instanceof InvalidJsonError) {
        // 解析不出結構的 body 沒有可驗的簽章，回 SIG_INVALID。
        sendJson(res, 403, { error: 'SIG_INVALID' });
        return;
      }
      throw err;
    }

    const verified = verifyPinRequest(decodeWireBody(rawBody), Date.now(), nonces);
    if (!verified.ok) {
      sendJson(res, 403, { error: verified.code });
      return;
    }
    if (verified.payload.type !== 'pinning-pin') {
      sendJson(res, 403, { error: 'SIG_INVALID' });
      return;
    }
    const { signer, payload } = verified;

    const verdict = await authorize(signer, payload.type, deps.config.auth, deps.authDeps);
    if (!verdict.allowed) {
      sendJson(res, 403, { error: verdict.code });
      return;
    }
    // per-signer 桶只由已授權的請求扣除。
    if (!checkSignerRate(signer, 'pin')) {
      sendJson(res, 429, { error: 'RATE_LIMITED' });
      return;
    }
    // nonce 在授權通過後收錄；收錄失敗（同一對 (signer, nonce) 已收錄，或快取已滿）即拒收。
    if (!nonces.add(signer, verified.nonce, verified.timestamp)) {
      sendJson(res, 403, { error: 'SIG_INVALID' });
      return;
    }

    const result = await runPinFlow(
      {
        quota: deps.quota,
        cluster: deps.cluster,
        kubo: deps.kubo,
        denyList: deps.denyList,
        takedowns: deps.takedowns,
        heldRequests: deps.heldRequests,
        pinExecutor: deps.pinExecutor,
        unfinished: deps.unfinished,
        pinTimeoutMs,
      },
      {
        signer,
        cid: payload.cid,
        category: payload.category,
        sizeHintBytes: payload.sizeHintBytes,
      },
    );
    sendJson(res, result.status, result.body);
  };

  const handleUnpin = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      if (err instanceof InvalidJsonError) {
        sendJson(res, 403, { error: 'SIG_INVALID' });
        return;
      }
      throw err;
    }

    const verified = verifyPinRequest(decodeWireBody(rawBody), Date.now(), nonces);
    if (!verified.ok) {
      sendJson(res, 403, { error: verified.code });
      return;
    }
    if (verified.payload.type !== 'pinning-unpin') {
      sendJson(res, 403, { error: 'SIG_INVALID' });
      return;
    }
    const { signer, payload } = verified;

    // unpin 授權規則與 pin 不同（見檔頭說明）：白名單成員取消整件；其他人要在請求者集合或 DMCA 案卷
    // 裡，只取消自己那一筆。以單筆查詢判定，不列出整份 pinset。
    const isWhitelisted = deps.config.auth.authorizedSigners.includes(signer);
    if (!isWhitelisted && !(await canCancel(deps, payload.cid, signer))) {
      sendJson(res, 403, { error: 'NOT_AUTHORIZED' });
      return;
    }
    // 同 handlePin：per-signer 桶只由已授權的請求扣除。
    if (!checkSignerRate(signer, 'unpin')) {
      sendJson(res, 429, { error: 'RATE_LIMITED' });
      return;
    }
    // 同 handlePin：nonce 在授權通過後收錄。授權查詢期間到達的同一筆請求由 add() 的回傳值擋下。
    if (!nonces.add(signer, verified.nonce, verified.timestamp)) {
      sendJson(res, 403, { error: 'SIG_INVALID' });
      return;
    }

    const result = await runUnpinFlow(
      {
        quota: deps.quota,
        cluster: deps.cluster,
        pinExecutor: deps.pinExecutor,
        heldRequests: deps.heldRequests,
        pinTimeoutMs,
      },
      { signer, cid: payload.cid, whole: isWhitelisted },
    );
    sendJson(res, result.status, result.body);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 在任何 CORS、preflight、委派 handler 或一般 route 之前套用安全基線，讓 2xx／4xx／5xx、
    // JSON／raw block 的回應都帶它。個別 route 可覆寫需要更精確的值，例如 self-host Swagger 的 CSP。
    applySecurityHeaders(res);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    const origin = requestCorsOrigin(req);
    const corsAllowed = origin !== undefined && corsAllowedOrigins.has(origin);

    // ACAO 逐 request 回顯已核准的單一 origin；不設 credentials，也不使用 wildcard。
    // 沒有 Origin 的同源／server-to-server 呼叫不帶 ACAO，照常處理。
    if (req.headers.origin !== undefined && corsAllowedOrigins.size > 0) {
      appendVaryOrigin(res);
    }
    if (corsAllowed) res.setHeader('access-control-allow-origin', origin);

    // Preflight 在 API 限流與路由之前回應，不扣 token。
    if (method === 'OPTIONS' && req.headers.origin !== undefined) {
      if (!corsAllowed) {
        sendJson(res, 403, { error: 'CORS_ORIGIN_DENIED' });
        return;
      }
      const requestedMethod = req.headers['access-control-request-method'];
      const headers = requestedCorsHeaders(req);
      if (
        (requestedMethod !== 'GET' && requestedMethod !== 'POST') ||
        headers.some((header) => header !== CORS_ALLOWED_HEADERS)
      ) {
        sendJson(res, 403, { error: 'CORS_PREFLIGHT_DENIED' });
        return;
      }
      res.setHeader('access-control-allow-methods', CORS_ALLOWED_METHODS);
      res.setHeader('access-control-allow-headers', CORS_ALLOWED_HEADERS);
      res.writeHead(204);
      res.end();
      return;
    }

    // /api/dmca/* 命名空間：以單一 dispatcher 委派給注入的 dmcaHandler（見 ApiDeps.dmcaHandler
    // 說明）。委派處理器全權負責回應（含它自己的 rate limit／body 上限），故此處不套用本 server
    // 的 token bucket 限流、也不走下方的路由。未提供 handler（DMCA 關閉）時直接回 404 並正常
    // 結束回應。
    const isDmcaAdminDocsPath =
      url.pathname === '/admin/docs' || url.pathname.startsWith('/admin/assets/');
    if (
      url.pathname.startsWith('/api/dmca/') ||
      (deps.dmcaAdminDocsEnabled === true && isDmcaAdminDocsPath)
    ) {
      if (url.pathname === '/api/dmca/transparency' && !deps.config.provider.transparencyEnabled) {
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      if (deps.dmcaHandler !== undefined) await deps.dmcaHandler(req, res);
      else sendJson(res, 404, { error: 'NOT_FOUND' });
      return;
    }

    if (!checkClientRate(req)) {
      sendJson(res, 429, { error: 'RATE_LIMITED' });
      return;
    }

    if (method === 'GET' && url.pathname === '/stats') {
      sendJson(res, 200, await deps.stats());
      return;
    }

    if (method === 'GET' && url.pathname === '/provider') {
      sendJson(
        res,
        200,
        makeProviderDescriptor({
          providerId: deps.providerId,
          ...deps.config.provider,
        }),
      );
      return;
    }

    if (method === 'GET' && url.pathname.startsWith('/api/ugc/')) {
      if (!deps.config.provider.ugcReadEnabled) {
        sendJson(res, 403, { error: 'CAPABILITY_DISABLED' });
        return;
      }
      const request = parseUgcBlockPath(url.pathname);
      if (request === undefined) {
        sendJson(res, 400, { error: 'INVALID_CID_PATH' });
        return;
      }
      const content = deps.quota.contentOf(request.rootCid);
      if (
        deps.denyList.isBlacklisted(request.rootCid) ||
        content === undefined ||
        deps.takedowns.isTakenDown(content) ||
        !deps.quota.hasRootBlock(request.rootCid, request.blockCid) ||
        deps.kubo.blockGet === undefined
      ) {
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      try {
        const bytes = await deps.kubo.blockGet(request.blockCid);
        if (res.headersSent) return;
        res.writeHead(200, {
          'content-type': 'application/vnd.ipld.raw',
          'content-length': String(bytes.byteLength),
          'cache-control': 'private, no-store',
        });
        res.end(bytes);
      } catch (error) {
        if (isKuboBlockNotFoundError(error)) sendJson(res, 404, { error: 'NOT_FOUND' });
        else sendJson(res, 503, { error: 'BLOCK_UNAVAILABLE' });
      }
      return;
    }

    if (method === 'POST' && url.pathname === '/pin') {
      if (!deps.config.provider.ugcWriteEnabled) {
        sendJson(res, 403, { error: 'CAPABILITY_DISABLED' });
        return;
      }
      await handlePin(req, res);
      return;
    }

    if (method === 'POST' && url.pathname === '/unpin') {
      await handleUnpin(req, res);
      return;
    }

    sendJson(res, 404, { error: 'NOT_FOUND' });
  };

  const httpServer = createHttpServer((req, res) => {
    // 接住連線層錯誤（如用戶端中途斷線）；在限流與 body 讀取之前掛上，涵蓋整個請求生命週期。
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    req.socket.on('error', () => {});
    if (deps.metrics !== undefined) {
      const startedAt = Date.now();
      const route = metricRoute(req);
      res.once('finish', () => {
        deps.metrics?.recordApi(route, statusClass(res.statusCode), Date.now() - startedAt);
      });
    }
    void handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: 'INTERNAL_ERROR' });
      console.error('[api/server] 未預期錯誤', err);
    });
  });

  const ready = new Promise<number>((resolve) => {
    httpServer.listen(deps.config.port, () => {
      const address = httpServer.address();
      resolve(typeof address === 'object' && address !== null ? address.port : deps.config.port);
    });
  });

  return {
    ready,
    close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())),
  };
}
