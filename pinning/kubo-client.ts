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
 * wire 格式依官方 API 文件，對真 kubo 的驗證見 `integration/pin-flow.integration.spec.ts`。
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
    /** Kubo 的 StorageMax；{@link createKuboClient} 一定提供，測試替身可省略。 */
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
 * 區塊查詢與讀取的查參，一律要求離線語意：kubo 只查本地的 block，本地沒有時回非 2xx。
 * `hasBlock` 以它決定要不要重灌，`blockGet` 供既有 DAG 的量測與 root-scoped 讀取。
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
      // `Blob` 的型別只接受 ArrayBuffer 背書的 view；複製一份把 `Uint8Array<ArrayBufferLike>` 收斂成
      // `Uint8Array<ArrayBuffer>`，公開介面的參數型別是 `Uint8Array`。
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
      // 任何非 2xx 一律視為「沒有這個 block」，由上層（transferDag）重灌一次；block/put 以內容定址、
      // 冪等。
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
