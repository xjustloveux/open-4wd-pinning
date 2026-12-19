/**
 * kubo（go-ipfs）RPC API 的最小客戶端——只覆蓋 pinning 服務需要的四個操作
 * （放 block／查 block 是否存在／讀 block／查倉庫用量）。與 cluster-client 同一套風格：
 * 純 `fetch`（注入 `fetchFn`，預設 `globalThis.fetch`），零第三方依賴。
 *
 * 官方 API 參考（docs.ipfs.tech/reference/kubo/rpc）：kubo 的 RPC 端點一律是 POST，
 * 即使語意是讀取查詢也一樣。
 * - `POST /api/v0/block/put?cid-codec=<codec>`  放入一個 block（multipart 檔案上傳），
 *   回 `{ Key, Size }`；`Key` 即產出的 CID。
 * - `POST /api/v0/block/stat?arg=<cid>&offline=true` 查詢本地是否存在該 block；不存在時回非 2xx。
 * - `POST /api/v0/block/get?arg=<cid>&offline=true`  讀出本地該 block 的原始位元組；不存在時回非 2xx。
 * - `POST /api/v0/repo/stat`                    倉庫用量：`{ RepoSize, StorageMax, ... }`。
 *
 * 本檔 wire 正確性由後續對真 kubo 的整合測試驗證——此處先照官方 API 文件老實實作。
 *
 * 每個請求在時限內完成（含讀完回應本體），時限依操作分級，見 `request-timeout.ts`；方法另收選填的
 * signal，與時限合併。
 */

import { discardResponseBody, errorBodyExcerpt } from './response-body';
import {
  KUBO_BLOCK_STAT_TIMEOUT_MS,
  KUBO_BLOCK_TRANSFER_TIMEOUT_MS,
  KUBO_REPO_STAT_TIMEOUT_MS,
  withRequestTimeout,
} from './request-timeout';

/** 定義服務所需的最小 Kubo 操作介面。 */
export interface KuboClient {
  blockPut(bytes: Uint8Array, cidCodec: string, signal?: AbortSignal): Promise<string>;
  hasBlock(cid: string, signal?: AbortSignal): Promise<boolean>;
  blockGet?(cid: string, signal?: AbortSignal): Promise<Uint8Array>;
  stats(signal?: AbortSignal): Promise<{
    repoSizeBytes: number;
    availableBytes: number;
    /** 真實 Kubo StorageMax；舊測試替身可省略，production client 一定提供。 */
    storageMaxBytes?: number;
  }>;
}

type FetchFn = typeof globalThis.fetch;

/** 各操作的請求時限（ms）。 */
export interface KuboRequestTimeouts {
  readonly blockStatMs: number;
  readonly blockTransferMs: number;
  readonly repoStatMs: number;
}

const DEFAULT_KUBO_REQUEST_TIMEOUTS: KuboRequestTimeouts = {
  blockStatMs: KUBO_BLOCK_STAT_TIMEOUT_MS,
  blockTransferMs: KUBO_BLOCK_TRANSFER_TIMEOUT_MS,
  repoStatMs: KUBO_REPO_STAT_TIMEOUT_MS,
};

/**
 * Kubo 以離線語意（`offline=true`）讀取或查詢本機不存在的區塊時，HTTP 500 回應本體 JSON 的
 * `Message` 欄位開頭。對應 Kubo v0.42.0：本體為
 * `{"Message":"block was not found locally (offline): ipld: could not find <cid>","Code":0,"Type":"error"}`。
 * Kubo 的其他錯誤同樣回 500，所以只有狀態碼與這個開頭同時相符才表示「本機沒有這一塊」。
 */
export const KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX = 'block was not found locally';

/**
 * 取出 Kubo 錯誤回應本體 JSON 的 `Message` 欄位。
 *
 * @param body 非 2xx 回應的本體。
 * @returns 本體是 JSON 物件且 `Message` 為字串時回傳該字串，其餘情形為 undefined。
 */
function kuboErrorMessageOf(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const message = (parsed as Record<string, unknown>)['Message'];
    return typeof message === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 非 2xx 回應統一包成這個錯誤，訊息＋`status` 欄位都帶狀態碼，方便呼叫端判斷或記 log。回應本體
 * 只留開頭一段（見 `errorBodyExcerpt`）；本體 JSON 的 `Message` 欄位另存於 `kuboMessage`。
 */
export class KuboClientError extends Error {
  /** 回應本體 JSON 的 `Message` 欄位；本體不是 JSON 物件或沒有字串 `Message` 時為 undefined。 */
  readonly kuboMessage: string | undefined;

  constructor(
    path: string,
    readonly status: number,
    body: string,
  ) {
    super(`kubo ${path} 回應非 2xx：HTTP ${status}${body ? ` — ${errorBodyExcerpt(body)}` : ''}`);
    this.name = 'KuboClientError';
    this.kuboMessage = kuboErrorMessageOf(body);
  }
}

/**
 * 判斷錯誤是否表示 Kubo 本機沒有這一塊：`KuboClientError`、狀態碼 500，且回應本體 JSON 的
 * `Message` 以 {@link KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX} 開頭。其他錯誤（其他 500、其他狀態碼、
 * 逾時、網路錯誤、中止）都不是。
 *
 * @param error 讀取區塊時拋出的錯誤。
 */
export function isKuboBlockNotFoundError(error: unknown): boolean {
  return (
    error instanceof KuboClientError &&
    error.status === 500 &&
    error.kuboMessage?.startsWith(KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX) === true
  );
}

interface BlockPutResponse {
  Key: string;
}

interface RepoStatResponse {
  RepoSize: number;
  StorageMax: number;
}

/**
 * 區塊查詢與讀取一律要求離線語意：kubo 預設在本地沒有該 block 時改向網路抓取，而本服務這
 * 兩個呼叫的語意都只問「本地有沒有」——`hasBlock` 決定要不要重灌，`blockGet` 供既有 DAG 的
 * 量測與 root-scoped 讀取。少了這個旗標會有三個後果：Routing.Type=none 的公版預設沒有 peer
 * 可問，`block/stat` 會無限等待而讓 pin 流程停住；`block/get` 會先送出 200、只在 trailer 報錯，
 * 使呼叫端的非 2xx 判斷失效；而在營運者改開 public routing 時，節點會替請求方向公共網路抓取
 * 未持有的內容，等於在 RPC 路徑重現 Gateway.NoFetch 想擋掉的 generic block 供應。
 */
const OFFLINE_QUERY = (cid: string): string => `arg=${encodeURIComponent(cid)}&offline=true`;

/**
 * 建立服務使用的最小 Kubo HTTP API 客戶端。
 *
 * @param baseUrl Kubo RPC API 的網址。
 * @param fetchFn 送出請求的 fetch。
 * @param timeouts 各操作的請求時限；省略的項目用 `request-timeout.ts` 的常數。
 */
export function createKuboClient(
  baseUrl: string,
  fetchFn: FetchFn = globalThis.fetch,
  timeouts: Partial<KuboRequestTimeouts> = {},
): KuboClient & { blockGet(cid: string, signal?: AbortSignal): Promise<Uint8Array> } {
  const root = baseUrl.replace(/\/$/, '');
  const url = (path: string, query?: string): string => `${root}${path}${query ? `?${query}` : ''}`;
  const limits = { ...DEFAULT_KUBO_REQUEST_TIMEOUTS, ...timeouts };
  const timed = <T>(
    path: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> =>
    withRequestTimeout({ service: 'kubo', operation: `POST ${path}`, timeoutMs }, signal, run);

  return {
    async blockPut(bytes, cidCodec, signal) {
      const path = '/api/v0/block/put';
      const form = new FormData();
      // `new Uint8Array(bytes)` 一律配出全新、純 ArrayBuffer 背書的視圖（規格保證，不會沿用
      // 呼叫端可能傳進來、以 SharedArrayBuffer 背書的緩衝區）——`Blob`/`BlobPart` 的型別只接受
      // ArrayBuffer 背書的 view，這裡做一次防禦性複製把 `Uint8Array<ArrayBufferLike>` 收斂成
      // `Uint8Array<ArrayBuffer>`，讓公開介面能維持原本寬鬆的 `Uint8Array` 參數型別。
      form.append('file', new Blob([new Uint8Array(bytes)]));
      return timed(path, limits.blockTransferMs, signal, async (requestSignal) => {
        const res = await fetchFn(url(path, `cid-codec=${encodeURIComponent(cidCodec)}`), {
          method: 'POST',
          body: form,
          signal: requestSignal,
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new KuboClientError(path, res.status, body);
        }
        const json = (await res.json()) as BlockPutResponse;
        return json.Key;
      });
    },

    async hasBlock(cid, signal) {
      // kubo 對「block 不存在」與其他錯誤同樣回非 2xx（通常 500），RPC 層沒有更細的狀態碼
      // 可辨。呼叫端（reconcile 的 transferDag）只需要「要不要重灌這個 block」的粗粒度答案，
      // 這裡採保守解讀：任何非 2xx 一律視為「沒有這個 block」，讓上層安全地重灌一次
      // （block/put 以內容定址、冪等，重灌不會造成資料錯誤，只有可忽略的多餘成本）。
      const path = '/api/v0/block/stat';
      return timed(path, limits.blockStatMs, signal, async (requestSignal) => {
        const res = await fetchFn(url(path, OFFLINE_QUERY(cid)), {
          method: 'POST',
          signal: requestSignal,
        });
        await discardResponseBody(res);
        return res.ok;
      });
    },

    async blockGet(cid, signal) {
      const path = '/api/v0/block/get';
      return timed(path, limits.blockTransferMs, signal, async (requestSignal) => {
        const res = await fetchFn(url(path, OFFLINE_QUERY(cid)), {
          method: 'POST',
          signal: requestSignal,
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new KuboClientError(path, res.status, body);
        }
        return new Uint8Array(await res.arrayBuffer());
      });
    },

    async stats(signal) {
      const path = '/api/v0/repo/stat';
      return timed(path, limits.repoStatMs, signal, async (requestSignal) => {
        const res = await fetchFn(url(path), { method: 'POST', signal: requestSignal });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new KuboClientError(path, res.status, body);
        }
        const json = (await res.json()) as RepoStatResponse;
        return {
          repoSizeBytes: json.RepoSize,
          availableBytes: Math.max(json.StorageMax - json.RepoSize, 0),
          storageMaxBytes: json.StorageMax,
        };
      });
    },
  };
}
