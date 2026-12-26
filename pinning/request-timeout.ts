/**
 * Cluster 與 Kubo 客戶端共用的請求逾時。時限有兩種：`total` 涵蓋從送出到讀完回應本體的全程；`idle`
 * 是連續沒有收到資料的時間，從送出開始計，每收到一段資料重新計時，用在耗時隨資料量成長的串流回應。
 * 時限是本檔的具名常數，依操作的資料量分級，不經設定檔調整。呼叫端另外帶了 signal 時兩者合併，任一個
 * 先觸發就中止請求。時限到了以 {@link RequestTimeoutError} 失敗，訊息點名服務、操作與時限；fetch 隨
 * signal 中止連線，讀取中的回應串流一併取消。
 */

/** Kubo `block/stat`（離線）：只查本機有沒有一個區塊，回應是固定大小的小型 JSON。 */
export const KUBO_BLOCK_STAT_TIMEOUT_MS = 10_000;

/** Kubo `block/put`、`block/get`（離線）：上傳或讀取單一區塊，內容區塊上限 1 MiB。 */
export const KUBO_BLOCK_TRANSFER_TIMEOUT_MS = 30_000;

/** Kubo `repo/stat`：Kubo 逐一列舉倉庫內的區塊來計數，耗時隨倉庫大小成長。 */
export const KUBO_REPO_STAT_TIMEOUT_MS = 60_000;

/** Cluster 單筆操作（`pin`、`unpin`、單一 CID 的 `get` 與 `isPinned`）與 `peers`：回應是單筆或少量資料。 */
export const CLUSTER_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Cluster `GET /pins`：整份 pinset 以 NDJSON 串流回傳，耗時隨 pin 數成長。這是連續沒有收到資料的
 * 時限（`idle`），含等到第一段資料的時間。
 */
export const CLUSTER_LIST_IDLE_TIMEOUT_MS = 120_000;

/** 時限涵蓋的範圍：全程，或連續沒有收到資料的時間。 */
export type RequestTimeoutScope = 'total' | 'idle';

/** 請求在時限內沒有完成，或連續沒有收到資料達到時限。 */
export class RequestTimeoutError extends Error {
  constructor(
    readonly service: 'cluster' | 'kubo',
    readonly operation: string,
    readonly timeoutMs: number,
    readonly scope: RequestTimeoutScope = 'total',
    options?: ErrorOptions,
  ) {
    super(
      `${service} ${operation} ${
        scope === 'total'
          ? `在 ${timeoutMs} ms 內沒有完成`
          : `連續 ${timeoutMs} ms 沒有收到回應資料`
      }，已中止請求`,
      options,
    );
    this.name = 'RequestTimeoutError';
  }
}

/** 一個請求的服務、操作與時限。 */
export interface RequestTimeoutTarget {
  readonly service: 'cluster' | 'kubo';
  readonly operation: string;
  readonly timeoutMs: number;
  /** 時限涵蓋的範圍；省略時為全程。 */
  readonly scope?: RequestTimeoutScope;
}

/** 判斷錯誤是否來自 signal 的中止：fetch 與回應本體的讀取在中止時拋出 signal 的原因或中止錯誤。 */
function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (error === signal.reason) return true;
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/** 一個請求的計時：到時中止的 signal、收到資料時的通知與結束計時。 */
interface RequestLimit {
  readonly signal: AbortSignal;
  readonly received: () => void;
  readonly clear: () => void;
}

function totalLimit(timeoutMs: number): RequestLimit {
  return {
    signal: AbortSignal.timeout(timeoutMs),
    received: () => undefined,
    clear: () => undefined,
  };
}

function idleLimit(timeoutMs: number): RequestLimit {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('no data within the time limit', 'TimeoutError')),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    received: () => void timer.refresh(),
    clear: () => clearTimeout(timer),
  };
}

/**
 * 在時限內執行一個請求，包含讀取回應本體。
 *
 * @param target 請求的服務、操作與時限。
 * @param callerSignal 呼叫端的 signal；有值時與時限合併。
 * @param run 以合併後的 signal 送出請求並讀完回應；每收到一段資料呼叫 `received`，`idle` 的時限重新計時。
 * @returns run 的結果。
 * @throws RequestTimeoutError 時限先到時；呼叫端 signal 先觸發時拋出它的原因，其餘錯誤原樣拋出。
 */
export async function withRequestTimeout<T>(
  target: RequestTimeoutTarget,
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal, received: () => void) => Promise<T>,
): Promise<T> {
  const limit =
    target.scope === 'idle' ? idleLimit(target.timeoutMs) : totalLimit(target.timeoutMs);
  const signal =
    callerSignal === undefined ? limit.signal : AbortSignal.any([limit.signal, callerSignal]);
  try {
    return await run(signal, limit.received);
  } catch (error) {
    if (signal.aborted && signal.reason === limit.signal.reason && isAbortError(error, signal)) {
      throw new RequestTimeoutError(
        target.service,
        target.operation,
        target.timeoutMs,
        target.scope,
        { cause: error },
      );
    }
    throw error;
  } finally {
    limit.clear();
  }
}
