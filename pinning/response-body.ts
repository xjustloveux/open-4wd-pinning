/**
 * Cluster 與 Kubo 客戶端共用的回應本體處理：非 2xx 回應本體進錯誤訊息前的截斷——錯誤訊息會進服務
 * 記錄，本體只留開頭一段，其餘以總長度代表；以及不需要內容的回應本體一律讀完丟棄。
 */

/** 回應本體留在錯誤訊息裡的字元數上限。 */
export const ERROR_BODY_MAX_CHARS = 300;

/**
 * 取回應本體的開頭一段供錯誤訊息使用。
 *
 * @param body 非 2xx 回應的本體。
 * @returns 不超過上限時原樣回傳；超過時回開頭的上限字元數，並註明本體的總長度。
 */
export function errorBodyExcerpt(body: string): string {
  if (body.length <= ERROR_BODY_MAX_CHARS) return body;
  return `${body.slice(0, ERROR_BODY_MAX_CHARS)}…（回應本體共 ${body.length} 字元，已截斷）`;
}

/**
 * 讀完並丟棄不需要內容的回應本體。fetch 在本體讀完之後才把連線放回連線池，留著沒讀的本體會讓
 * 下一個請求另開一條連線；這裡逐段讀到結尾、不累積內容。讀取途中出錯時直接結束，不影響呼叫端
 * 依狀態碼得出的結果。
 *
 * @param res 不需要本體內容的回應。
 */
export async function discardResponseBody(res: Response): Promise<void> {
  if (res.body === null || res.bodyUsed) return;
  const reader = res.body.getReader();
  try {
    while (!(await reader.read()).done) {
      // 只需讀到結尾，內容不保留。
    }
  } catch {
    await reader.cancel().catch(() => undefined);
  } finally {
    reader.releaseLock();
  }
}
