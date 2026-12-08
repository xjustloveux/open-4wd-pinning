/**
 * 客戶端測試用的回應替身：本體是一個分別記錄「被讀到結尾」與「被取消」的串流，供測試斷言客戶端
 * 處理完回應後把本體讀到結尾（連線因此可以重用），而不是取消串流。
 */

/** 回應本體串流的處理結果。 */
export interface TrackedBody {
  /** 串流已被讀到結尾。 */
  readonly drained: boolean;
  /** 串流已被取消。 */
  readonly cancelled: boolean;
}

/**
 * 建立本體分兩段送出的回應，並回傳記錄串流處理結果的物件。
 *
 * @param body 回應本體的文字。
 * @param status HTTP 狀態碼。
 * @returns 回應與它的串流處理結果。
 */
export function trackedResponse(
  body: string,
  status: number,
): { readonly response: Response; readonly body: TrackedBody } {
  const state = { drained: false, cancelled: false };
  const bytes = new TextEncoder().encode(body);
  const half = Math.floor(bytes.length / 2);
  const chunks = [bytes.subarray(0, half), bytes.subarray(half)];
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next === undefined) {
        state.drained = true;
        controller.close();
        return;
      }
      controller.enqueue(next);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(stream, { status }), body: state };
}
