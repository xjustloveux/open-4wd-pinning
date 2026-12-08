/**
 * 客戶端測試用的 fetch 替身：收到請求之後不回應，或送出狀態碼與回應本體的開頭之後停住。兩種情形都
 * 只在請求帶的 signal 中止時以 signal 的原因結束——不回應時 fetch 以它 reject，本體停住時本體串流以它
 * 出錯——與 fetch 在 signal 中止時的行為相同。不開任何連線；連線確實被關閉由停住伺服器的測試確認。
 */
import type { StallMode } from './stalled-server.test-support';

/** 替身收到的一個請求。 */
export interface StalledFetchCall {
  /** 請求的網址。 */
  readonly url: string;
  /** 請求帶的 signal；沒有帶時為 undefined。 */
  readonly signal: AbortSignal | undefined;
}

/** 停住的 fetch 替身。 */
export interface StalledFetch {
  /** 交給客戶端的 fetch。 */
  readonly fetch: typeof globalThis.fetch;
  /** 已收到的請求，依收到的順序。 */
  readonly calls: readonly StalledFetchCall[];
}

/**
 * 建立一個收到請求後停住的 fetch 替身。
 *
 * @param mode 收到請求之後的行為。
 * @returns 替身與它收到的請求。
 */
export function stalledFetch(mode: StallMode): StalledFetch {
  const calls: StalledFetchCall[] = [];
  const fetchFn = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    calls.push({ url: input instanceof Request ? input.url : String(input), signal });
    if (mode === 'no-response') {
      return new Promise<Response>((_resolve, reject) => {
        if (signal === undefined) return;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
        if (signal === undefined) return;
        if (signal.aborted) controller.error(signal.reason);
        else
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    });
    return Promise.resolve(
      new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
    );
  };
  return { fetch: fetchFn, calls };
}
