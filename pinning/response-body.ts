/**
 * 非 2xx 回應本體進錯誤訊息前的截斷——Cluster 與 Kubo 客戶端的錯誤訊息會進服務記錄，本體只留開頭
 * 一段，其餘以總長度代表。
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
