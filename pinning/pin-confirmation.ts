/**
 * Cluster 收下一筆 pin 之後的確認。Cluster 的 `POST /pins/{cid}` 只寫入共享狀態，由 tracker 非同步
 * 請 Kubo 遞迴 pin；Kubo 完成 pin 之後，GC 才不會移除它的區塊。入帳與回報成功之前先經過這一步：
 * Cluster 回報已 pin，之後逐塊確認都在本機。
 *
 * 新建的記錄在確認期間的 `unconfirmed` 為 true，通過之後寫入 false。服務在確認期間停止，或
 * 失敗之後取消不了而留在 Cluster 上的記錄因此認得出來（見 `unfinished-pins.ts`）。
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { ClusterClient, PinMeta, PinRecord } from './cluster-client';
import type { KuboClient } from './kubo-client';

/** 沒有呼叫端時限時，等待 Cluster 回報已 pin 的上限（ms）；與管理 API 的 pin 預設時限相同。 */
export const PIN_CONFIRM_TIMEOUT_MS = 120_000;

/** 兩次查詢 Cluster 狀態之間的等待（ms）。 */
const PIN_STATUS_POLL_INTERVAL_MS = 250;

/** Cluster 在時限內沒有回報已 pin，或這筆 pin 的內容有區塊不在本機。 */
export class PinNotConfirmedError extends Error {}

/** 逐塊向 Kubo 確認都在本機。 */
async function assertBlocksPresent(
  kubo: Pick<KuboClient, 'hasBlock'>,
  root: string,
  blocks: readonly { readonly cid: string }[],
  signal: AbortSignal | undefined,
): Promise<void> {
  for (const { cid } of blocks) {
    signal?.throwIfAborted();
    if (!(await kubo.hasBlock(cid, signal))) {
      throw new PinNotConfirmedError(`pin ${root} 的區塊不在本機：${cid}`);
    }
  }
}

/**
 * 等到 Cluster 回報一筆剛寫入的 pin 已完成，並確認它的區塊都在本機。先看到已 pin、再檢查區塊：已
 * pin 的區塊不會被 GC 移除，檢查通過之後就一直齊全。還沒 pin 時先檢查一次區塊，已經缺塊就不等待。
 * `pin_error` 可能是寫入之前留下的狀態，與進行中一樣繼續等待。
 *
 * @param deps Cluster 的狀態查詢與 Kubo 的本機區塊查詢。
 * @param cid 剛寫入的 pin。
 * @param blocks 它的完整 DAG 的全部區塊。
 * @param signal 呼叫端的時限；省略時等待上限為 {@link PIN_CONFIRM_TIMEOUT_MS}。
 * @throws {PinNotConfirmedError} 有區塊不在本機，或等到上限還沒有 pin。
 */
export async function confirmPinned(
  deps: {
    readonly cluster: Pick<ClusterClient, 'isPinned'>;
    readonly kubo: Pick<KuboClient, 'hasBlock'>;
  },
  cid: string,
  blocks: readonly { readonly cid: string }[],
  signal?: AbortSignal,
): Promise<void> {
  const deadline =
    signal === undefined ? performance.now() + PIN_CONFIRM_TIMEOUT_MS : Number.POSITIVE_INFINITY;
  if (!(await deps.cluster.isPinned(cid, signal))) {
    await assertBlocksPresent(deps.kubo, cid, blocks, signal);
    do {
      if (performance.now() >= deadline) {
        throw new PinNotConfirmedError(
          `Cluster 在 ${PIN_CONFIRM_TIMEOUT_MS} ms 內沒有回報 pin 完成：${cid}`,
        );
      }
      await sleep(PIN_STATUS_POLL_INTERVAL_MS, undefined, signal && { signal });
    } while (!(await deps.cluster.isPinned(cid, signal)));
  }
  await assertBlocksPresent(deps.kubo, cid, blocks, signal);
}

/**
 * 把一筆 pin 寫進 Cluster 並等到確認通過。新建的記錄先以 `unconfirmed` 為 true 寫入，通過之後寫入
 * false；已有通過確認的記錄直接換成新的 metadata。呼叫端持有這個 CID 的記錄變更權與保留；拋出時以
 * `settleFailedPin` 處理。
 *
 * @param deps Cluster 的寫入與狀態查詢，以及 Kubo 的本機區塊查詢。
 * @param record 要寫入的記錄。
 * @param blocks 它的完整 DAG 的全部區塊。
 * @param options.hadRecord 寫入前 Cluster 是否已有通過確認的記錄。
 * @param options.signal 呼叫端的時限，見 {@link confirmPinned}。
 */
export async function writeConfirmedPin(
  deps: Parameters<typeof confirmPinned>[0] & { readonly cluster: Pick<ClusterClient, 'pin'> },
  { cid, meta }: PinRecord & { readonly meta: PinMeta },
  blocks: readonly { readonly cid: string }[],
  { hadRecord, signal }: { readonly hadRecord: boolean; readonly signal?: AbortSignal },
): Promise<void> {
  await deps.cluster.pin(cid, hadRecord ? meta : { ...meta, unconfirmed: true }, signal);
  await confirmPinned(deps, cid, blocks, signal);
  if (!hadRecord) await deps.cluster.pin(cid, { ...meta, unconfirmed: false }, signal);
}
