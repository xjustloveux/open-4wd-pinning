/**
 * Kubo 替身共用的「本機沒有這一塊」錯誤（僅供 *.spec.ts 與其他測試輔助）：與 Kubo v0.42.0 以離線
 * 語意讀取本機不存在的區塊時的回應相同——HTTP 500，本體 JSON 的 `Message` 以
 * `KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX` 開頭。
 */
import { KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX, KuboClientError } from './kubo-client';

/**
 * 建立 Kubo 對本機不存在的區塊回報的錯誤。
 *
 * @param cid 讀不到的區塊。
 */
export function kuboBlockNotFoundError(cid: string): KuboClientError {
  return new KuboClientError(
    '/api/v0/block/get',
    500,
    JSON.stringify({
      Message: `${KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX} (offline): ipld: could not find ${cid}`,
      Code: 0,
      Type: 'error',
    }),
  );
}
