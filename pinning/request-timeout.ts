/**
 * Cluster 與 Kubo 客戶端共用的請求逾時。每個請求從送出到讀完回應本體都在一個時限內完成；時限是本檔
 * 的具名常數，依操作的資料量分級，不經設定檔調整。呼叫端另外帶了 signal 時兩者合併，任一個先觸發
 * 就中止請求。時限到了以 {@link RequestTimeoutError} 失敗，訊息點名服務、操作與時限；fetch 隨 signal
 * 中止連線，讀取中的回應串流一併取消。
 */

/** Kubo `block/stat`（離線）：只查本機有沒有一個區塊，回應是固定大小的小型 JSON。 */
export const KUBO_BLOCK_STAT_TIMEOUT_MS = 10_000;

/** Kubo `block/put`、`block/get`（離線）：上傳或讀取單一區塊，內容區塊上限 1 MiB。 */
export const KUBO_BLOCK_TRANSFER_TIMEOUT_MS = 30_000;

/** Kubo `repo/stat`：Kubo 逐一列舉倉庫內的區塊來計數，耗時隨倉庫大小成長。 */
export const KUBO_REPO_STAT_TIMEOUT_MS = 60_000;

/** Cluster 單筆操作（`pin`、`unpin`、單一 CID 的 `get`）與 `peers`：回應是單筆或少量資料。 */
export const CLUSTER_REQUEST_TIMEOUT_MS = 30_000;

/** Cluster `GET /pins`：整份 pinset 以 NDJSON 串流回傳，耗時隨 pin 數成長。 */
export const CLUSTER_LIST_TIMEOUT_MS = 120_000;

/** 請求在時限內沒有完成。 */
export class RequestTimeoutError extends Error {
  constructor(
    readonly service: 'cluster' | 'kubo',
    readonly operation: string,
    readonly timeoutMs: number,
    options?: ErrorOptions,
  ) {
    super(`${service} ${operation} 在 ${timeoutMs} ms 內沒有完成，已中止請求`, options);
    this.name = 'RequestTimeoutError';
  }
}

/** 一個請求的服務、操作與時限。 */
export interface RequestTimeoutTarget {
  readonly service: 'cluster' | 'kubo';
  readonly operation: string;
  readonly timeoutMs: number;
}

/** 判斷錯誤是否來自 signal 的中止：fetch 與回應本體的讀取在中止時拋出 signal 的原因或中止錯誤。 */
function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (error === signal.reason) return true;
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/**
 * 在時限內執行一個請求，包含讀取回應本體。
 *
 * @param target 請求的服務、操作與時限。
 * @param callerSignal 呼叫端的 signal；有值時與時限合併。
 * @param run 以合併後的 signal 送出請求並讀完回應。
 * @returns run 的結果。
 * @throws RequestTimeoutError 時限先到時；呼叫端 signal 先觸發時拋出它的原因，其餘錯誤原樣拋出。
 */
export async function withRequestTimeout<T>(
  target: RequestTimeoutTarget,
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeout = AbortSignal.timeout(target.timeoutMs);
  const signal = callerSignal === undefined ? timeout : AbortSignal.any([timeout, callerSignal]);
  try {
    return await run(signal);
  } catch (error) {
    if (signal.aborted && signal.reason === timeout.reason && isAbortError(error, signal)) {
      throw new RequestTimeoutError(target.service, target.operation, target.timeoutMs, {
        cause: error,
      });
    }
    throw error;
  }
}
