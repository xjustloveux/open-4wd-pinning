/**
 * IPFS Cluster REST API 的最小客戶端——只覆蓋 pinning 服務需要的六個操作
 * （pin／unpin／get／isPinned／list／peers）。相依全走注入的 `fetchFn`（預設 `globalThis.fetch`），
 * 不吃任何 vendored／第三方 HTTP 套件，方便測試以 `node:http` 假伺服器抽換，
 * 也不增加供應鏈面。
 *
 * 官方 API 參考（ipfscluster.io/documentation/reference/api/）：
 * - `POST /pins/{cid}`   新增 pin；pin 選項（含自訂 metadata）以 query string 帶入，
 *   metadata 的每個鍵值對編碼成 `meta-<key>=<value>`（Cluster 的 `PinOptions.Metadata`）。
 * - `DELETE /pins/{cid}` 移除 pin。
 * - `GET /pins/{cid}`    查詢單一 CID 的 pin 狀態。⭐這個端點回的是「狀態」而不是「記錄」：
 *   未被 pin 過與已 unpin 的 CID 一樣回 200，只是 `peer_map` 內每個 peer 的 `status` 為
 *   `unpinned` 且沒有 metadata；是否真的存在受管 pin 必須看狀態，不能只看 HTTP 碼。
 *   `?local=true` 只回所連 peer 自己的狀態；`POST /pins/{cid}` 只寫入共享狀態就回應，Kubo 完成 pin
 *   之後這裡的 `status` 才是 `pinned`。
 * - `GET /pins`          列出 pinset，NDJSON 串流（每行一個 Pin JSON 物件）。
 * - `GET /peers`         列出 cluster peers，NDJSON 串流（每行一個 peer 物件）。
 *
 * Cluster 的 `Metadata` 是 `map[string]string`——寫入時把 logicalSizeBytes 序列化成
 * 字串，讀出時（`parsePinRecord`）再轉回 number；請求者集合序列化成以空白分隔的一個字串；其餘欄位
 * 原樣是字串。同一 CID 的 pin 是整筆覆寫，metadata 隨 query string 送出，長度上限是 Cluster REST API 的
 * `max_header_bytes`；超過時 Cluster 拒絕這次請求。
 *
 * 每個請求都有時限，依操作分級，見 `request-timeout.ts`：`GET /pins` 計連續沒有收到資料的時間，其餘
 * 操作計全程（含讀完回應本體）；方法另收選填的 signal，與時限合併。
 */

import { discardResponseBody, errorBodyExcerpt, readResponseText } from './response-body';
import {
  CLUSTER_LIST_IDLE_TIMEOUT_MS,
  CLUSTER_REQUEST_TIMEOUT_MS,
  withRequestTimeout,
  type RequestTimeoutScope,
} from './request-timeout';

/** 一筆 pin 寫進 Cluster metadata 的欄位。 */
export interface PinMeta {
  category: string;
  /** 請求保存這個 CID 的 signer，依加入的先後排列、不重複；沒有請求者時省略。 */
  signers?: readonly string[];
  logicalSizeBytes?: number;
  /** 有系統自動保存時為 `auto`，與請求者並存；只由請求者保存時為 `api`。 */
  source: 'api' | 'auto';
  /** pin 的 CID 是作品 CID 時，作品根區塊所指的內容 CID；其他 pin 沒有這個欄位。 */
  content?: string;
  /**
   * 為 true 時這筆新建的 pin 等待確認中，不算保存中的 pin：沒有回報過成功，不入帳，請求者集合也不沿用。
   * 確認通過之後寫入 false；讀取時只認 true，其他值與沒有這個欄位相同。
   */
  unconfirmed?: boolean;
}

/** 表示 Cluster 中單一 CID 與其 Pinning 中繼資料。 */
export interface PinRecord {
  cid: string;
  meta: Partial<PinMeta>;
}

/**
 * 一筆 pin 保存的內容 CID：metadata 的 `content`；沒有這個欄位時為 pin 自身的 CID。
 *
 * @param record Cluster 的 pin 記錄。
 */
export function pinContentOf(record: PinRecord): string {
  return record.meta.content ?? record.cid;
}

/**
 * 通過確認的 pin 記錄；沒有記錄，或記錄還帶等待確認的標記時為 undefined。
 *
 * @param record Cluster 的 pin 記錄。
 */
export function confirmedRecordOf(record: PinRecord | undefined): PinRecord | undefined {
  return record?.meta.unconfirmed === true ? undefined : record;
}

/**
 * 同一筆 pin 換成指定的請求者之後的 metadata；其他欄位不變。
 *
 * @param meta Cluster 記錄的 metadata。
 * @param signers 換成的請求者；重複的只留第一個。
 */
export function withSigners(meta: Partial<PinMeta>, signers: readonly string[]): PinMeta {
  const next: PinMeta = {
    ...meta,
    category: meta.category ?? 'unknown',
    source: meta.source ?? 'api',
  };
  if (signers.length === 0) delete next.signers;
  else next.signers = [...new Set(signers)];
  return next;
}

/** 定義服務所需的最小 IPFS Cluster 操作介面。 */
export interface ClusterClient {
  pin(cid: string, meta: PinMeta, signal?: AbortSignal): Promise<void>;
  unpin(cid: string, signal?: AbortSignal): Promise<void>;
  /** 單筆查詢：某 cid 目前的 pin 記錄，不存在（或已被 unpin）回 undefined——呼叫端只需要
   * 檢查/讀取單一 CID 現況時，不該為此線性掃過整份 pinset（那是 `list()` 的代價量級）。
   * 標為可選：這個方法比介面其餘四個晚加入，把它訂為可選能讓在它加入之前就已經實作這個
   * 介面的既有替身維持有效，不強迫回頭補一個用不到的方法；`createClusterClient()` 的
   * 回傳型別會把它收斂成必要（見該函式定義處）。 */
  get?(cid: string, signal?: AbortSignal): Promise<PinRecord | undefined>;
  /** 所連的 Cluster peer 是否已完成這個 CID 的 pin；排隊中、進行中、出錯與不在 pinset 都是 false。 */
  isPinned(cid: string, signal?: AbortSignal): Promise<boolean>;
  list(signal?: AbortSignal): AsyncIterable<PinRecord>;
  peers(signal?: AbortSignal): Promise<number>;
}

type FetchFn = typeof globalThis.fetch;

/** 各操作的請求時限（ms）。 */
export interface ClusterRequestTimeouts {
  /** `pin`、`unpin`、`get`、`isPinned` 與 `peers`：全程。 */
  readonly requestMs: number;
  /** `list`：連續沒有收到資料的時間。 */
  readonly listIdleMs: number;
}

const DEFAULT_CLUSTER_REQUEST_TIMEOUTS: ClusterRequestTimeouts = {
  requestMs: CLUSTER_REQUEST_TIMEOUT_MS,
  listIdleMs: CLUSTER_LIST_IDLE_TIMEOUT_MS,
};

/**
 * 非 2xx 回應統一包成這個錯誤，訊息＋`status` 欄位都帶狀態碼，方便呼叫端判斷或記 log。回應本體
 * 只留開頭一段（見 `errorBodyExcerpt`）。
 */
export class ClusterClientError extends Error {
  constructor(
    method: string,
    path: string,
    readonly status: number,
    body: string,
  ) {
    super(
      `cluster ${method} ${path} 回應非 2xx：HTTP ${status}${body ? ` — ${errorBodyExcerpt(body)}` : ''}`,
    );
    this.name = 'ClusterClientError';
  }
}

/**
 * 判斷錯誤是否為 Cluster 對「CID 不在 pinset」的 unpin 回應：`DELETE /pins/{cid}` 對不在 pinset
 * 的 CID 回 HTTP 404。
 *
 * @param error 呼叫 `unpin` 時拋出的值。
 * @returns 是 HTTP 404 的 {@link ClusterClientError} 時為 true。
 */
export function isPinNotInPinsetError(error: unknown): boolean {
  return error instanceof ClusterClientError && error.status === 404;
}

/**
 * 取消一筆 pin；CID 不在 pinset 時視為已取消。其餘錯誤照常拋出。
 *
 * @param cluster 提供 `unpin` 的 Cluster 客戶端。
 * @param cid 要取消的 CID。
 * @param signal 選填的取消訊號，原樣交給 `unpin`。
 */
export async function unpinIfPinned(
  cluster: Pick<ClusterClient, 'unpin'>,
  cid: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await cluster.unpin(cid, signal);
  } catch (error) {
    if (!isPinNotInPinsetError(error)) throw error;
  }
}

/**
 * 一筆 pin 送往 Cluster 的 metadata 鍵值。請求者集合一律寫出，沒有請求者時為空字串，移除最後一位請求者
 * 因此是值的變更。
 *
 * @param meta 要寫入的 metadata。
 */
export function clusterMetadataOf(meta: PinMeta): Record<string, string> {
  return {
    category: meta.category,
    source: meta.source,
    signers: (meta.signers ?? []).join(' '),
    ...(meta.logicalSizeBytes === undefined
      ? {}
      : { logicalSizeBytes: String(meta.logicalSizeBytes) }),
    ...(meta.content === undefined ? {} : { content: meta.content }),
    ...(meta.unconfirmed === undefined ? {} : { unconfirmed: String(meta.unconfirmed) }),
  };
}

const metaToQuery = (meta: PinMeta): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(clusterMetadataOf(meta))) {
    params.set(`meta-${key}`, value);
  }
  return params.toString();
};

/** Cluster 回傳的 Pin JSON——只挑我們讀得懂、用得到的欄位，其餘（allocations／created…）不理會。 */
interface ClusterPinJson {
  cid?: unknown;
  Cid?: unknown;
  metadata?: Record<string, string>;
  peer_map?: Record<string, { status?: unknown }>;
}

/** 代表「這個 CID 目前不在 pinset 內」的 tracker 狀態；其餘狀態（pinned、pinning、
 * pin_queued、remote、各種 error）都表示 cluster 仍在管這顆 CID。 */
const UNTRACKED_PIN_STATUSES = new Set(['unpinned', 'undefined']);

/** 判斷單筆狀態回應是否代表一筆真的存在的受管 pin。
 *
 * 未被 pin 過與已 unpin 的 CID 都會拿到 200 與一份 `peer_map` 全為 `unpinned` 的狀態物件；
 * 它不代表 Cluster 保存這顆 CID，不算 pin 記錄。
 * `peer_map` 缺席時視為存在：寫入前讀到的記錄決定新的請求者集合與 metadata，讀不出狀態的記錄照樣
 * 納入，寫入時保留它的請求者。
 * `peer_map` 是空物件時沒有任何 peer 在管這顆 CID，`some` 不成立，與「全部 peer 都是 unpinned」
 * 同樣視為不存在。 */
function isTrackedPin(raw: unknown): boolean {
  const peerMap = (raw as ClusterPinJson).peer_map;
  if (peerMap === undefined || peerMap === null) return true;
  const statuses = Object.values(peerMap).map((peer) => peer?.status);
  return statuses.some(
    (status) => typeof status !== 'string' || !UNTRACKED_PIN_STATUSES.has(status),
  );
}

const parsePinRecord = (raw: unknown): PinRecord => {
  const obj = raw as ClusterPinJson;
  const cidValue = obj.cid ?? obj.Cid;
  const cid = typeof cidValue === 'string' ? cidValue : String(cidValue);
  const metadata = obj.metadata ?? {};

  const meta: Partial<PinMeta> = {};
  if (typeof metadata['category'] === 'string') meta.category = metadata['category'];
  const signers = (metadata['signers'] ?? '').split(' ').filter((signer) => signer !== '');
  if (signers.length > 0) meta.signers = [...new Set(signers)];
  if (typeof metadata['source'] === 'string') meta.source = metadata['source'] as PinMeta['source'];
  if (typeof metadata['logicalSizeBytes'] === 'string' && metadata['logicalSizeBytes'] !== '') {
    const parsed = Number(metadata['logicalSizeBytes']);
    if (Number.isFinite(parsed)) meta.logicalSizeBytes = parsed;
  }
  if (typeof metadata['content'] === 'string') meta.content = metadata['content'];
  if (metadata['unconfirmed'] === 'true') meta.unconfirmed = true;
  return { cid, meta };
};

/** 逐行切開 NDJSON（每行一個 JSON 物件），忽略空白行。 */
function* ndjsonLines(text: string): Iterable<string> {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed !== '') yield trimmed;
  }
}

/**
 * 建立服務使用的最小 IPFS Cluster REST API 客戶端。
 *
 * 回傳型別刻意比 `ClusterClient` 本身更精確：把 `get()` 從介面宣告的可選收斂成必要——這裡
 * 是 `ClusterClient` 唯一的真實實作，一定會提供它；呼叫端（例如 api/ 的安全閘）因此可以
 * 直接呼叫 `client.get(cid)`，不必每次都先判斷這個方法存不存在。
 *
 * @param baseUrl Cluster REST API 的網址。
 * @param fetchFn 送出請求的 fetch。
 * @param timeouts 各操作的請求時限；省略的項目用 `request-timeout.ts` 的常數。
 */
export function createClusterClient(
  baseUrl: string,
  fetchFn: FetchFn = globalThis.fetch,
  timeouts: Partial<ClusterRequestTimeouts> = {},
): ClusterClient & { get(cid: string, signal?: AbortSignal): Promise<PinRecord | undefined> } {
  const root = baseUrl.replace(/\/$/, '');
  const url = (path: string, query?: string): string => `${root}${path}${query ? `?${query}` : ''}`;
  const limits = { ...DEFAULT_CLUSTER_REQUEST_TIMEOUTS, ...timeouts };

  /**
   * 在時限內送出一個請求並交給 consume 讀完回應；非 2xx 時讀取本體開頭後拋 ClusterClientError，
   * passStatuses 列出的狀態碼例外，同樣交給 consume。
   */
  const request = <T>(
    method: string,
    path: string,
    options: {
      readonly query?: string;
      readonly timeoutMs: number;
      readonly scope?: RequestTimeoutScope;
      readonly signal: AbortSignal | undefined;
      readonly passStatuses?: readonly number[];
    },
    consume: (res: Response, received: () => void) => Promise<T>,
  ): Promise<T> =>
    withRequestTimeout(
      {
        service: 'cluster',
        operation: `${method} ${path}`,
        timeoutMs: options.timeoutMs,
        scope: options.scope ?? 'total',
      },
      options.signal,
      async (signal, received) => {
        const res = await fetchFn(url(path, options.query), { method, signal });
        if (!res.ok && !(options.passStatuses ?? []).includes(res.status)) {
          const body = await res.text().catch(() => '');
          throw new ClusterClientError(method, path, res.status, body);
        }
        return consume(res, received);
      },
    );

  return {
    async pin(cid, meta, signal) {
      await request(
        'POST',
        `/pins/${encodeURIComponent(cid)}`,
        { query: metaToQuery(meta), timeoutMs: limits.requestMs, signal },
        discardResponseBody,
      );
    },

    async unpin(cid, signal) {
      await request(
        'DELETE',
        `/pins/${encodeURIComponent(cid)}`,
        { timeoutMs: limits.requestMs, signal },
        discardResponseBody,
      );
    },

    // 單筆查詢的 404 是「這個 cid 沒被 pin 過」的正常狀態、不是錯誤，轉譯成 undefined 讓呼叫端
    // 能用單一 if 判斷「有沒有」。其餘非 2xx（伺服器錯誤等）仍與其他操作一致：拋
    // ClusterClientError。200 也不代表存在：此端點對未 pin 與已 unpin 的 CID 同樣回 200，必須由
    // tracker 狀態判定（見 isTrackedPin）。
    async get(cid, signal) {
      return request(
        'GET',
        `/pins/${encodeURIComponent(cid)}`,
        { timeoutMs: limits.requestMs, signal, passStatuses: [404] },
        async (res) => {
          if (res.status === 404) {
            await discardResponseBody(res);
            return undefined;
          }
          const raw: unknown = JSON.parse(await res.text());
          if (!isTrackedPin(raw)) return undefined;
          return parsePinRecord(raw);
        },
      );
    },

    // `local=true` 只查所連 peer 自己的狀態：這個 peer 請求的 Kubo 就是服務寫入區塊的 Kubo。
    async isPinned(cid, signal) {
      return request(
        'GET',
        `/pins/${encodeURIComponent(cid)}`,
        { query: 'local=true', timeoutMs: limits.requestMs, signal, passStatuses: [404] },
        async (res) => {
          if (res.status === 404) {
            await discardResponseBody(res);
            return false;
          }
          const { peer_map: peerMap } = JSON.parse(await res.text()) as ClusterPinJson;
          const peers = Object.values(peerMap ?? {});
          return peers.length > 0 && peers.every((peer) => peer?.status === 'pinned');
        },
      );
    },

    // 整份讀完才逐筆交出：呼叫端處理每一筆的時間不計入時限。
    async *list(signal) {
      const text = await request(
        'GET',
        '/pins',
        { timeoutMs: limits.listIdleMs, scope: 'idle', signal },
        readResponseText,
      );
      for (const line of ndjsonLines(text)) {
        yield parsePinRecord(JSON.parse(line));
      }
    },

    async peers(signal) {
      const text = await request(
        'GET',
        '/peers',
        { timeoutMs: limits.requestMs, signal },
        async (res) => res.text(),
      );
      return Array.from(ndjsonLines(text)).length;
    },
  };
}
