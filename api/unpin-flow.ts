/**
 * `POST /unpin` 驗章、限流與授權之後的核心流程，不依賴 HTTP。一件作品的 pin 由它的請求者集合與系統自動
 * 保存共同持有：請求者取消自己那一筆，集合還有其他請求者或有系統自動保存時把 Cluster 記錄換成剩下的
 * 請求者，兩者都沒有時解除保存；白名單成員取消整件。
 *
 * 作品在 DMCA 下架期間或等待恢復時，請求者記在案卷裡。取消同時從每一張案件移除他，之後的恢復不放回；
 * 他只在案卷裡時也可以取消。
 *
 * 讀記錄、寫 Cluster 與更新配額帳之間持有這個 CID 的記錄變更權，與加入、reconcile、DMCA 對同一筆記錄
 * 的變更依序進行。逾時或 Cluster 失敗時回 504，在那次請求結束後讓配額帳與 Cluster 的記錄一致，再釋放
 * 變更權；這時讀不到 Cluster 的，由下一次 /pin 或 /unpin 讀到記錄或確定沒有記錄時對齊。
 *
 * 取消案卷裡的請求分兩步：持有變更權時登記，釋放變更權之後更新案卷。DMCA 流程持有案件佇列時會等變更
 * 權，所以更新案卷時不持有它；兩步之間的恢復由登記擋下，同一位請求者的 /pin 以 in-flight 拒絕。案卷都
 * 存檔之後才回 200；案卷沒有在時限內更新完或存檔失敗時回 504。
 */
import {
  readRecordInSync,
  syncRecordAccounting,
  unpinIfPinned,
  withSigners,
  type PinMeta,
  type PinRecord,
} from '../pinning';
import { settled, withTimeout, type HeldRequestsPort, type PinFlowResult } from './pin-flow';
import type { ClusterPort, PinExecutor, QuotaPort } from './server';

/** unpin 核心流程的相依。 */
export interface UnpinFlowDeps {
  readonly quota: QuotaPort;
  readonly cluster: ClusterPort;
  readonly pinExecutor: Pick<PinExecutor, 'unpin'>;
  /** DMCA 案卷裡等待放回的請求；DMCA 關閉時省略。 */
  readonly heldRequests?: HeldRequestsPort | undefined;
  /** 對 Cluster 寫入的時限，也是更新案卷的時限（ms）。 */
  readonly pinTimeoutMs: number;
}

/** 已通過驗章與授權的 unpin 請求。 */
export interface UnpinFlowRequest {
  readonly signer: string;
  readonly cid: string;
  /** 為 true 時取消整件，不看請求者集合，也不查 Cluster。 */
  readonly whole: boolean;
}

/** 這位 signer 是否在記錄的請求者集合裡。 */
function isRequester(record: PinRecord | undefined, signer: string): record is PinRecord {
  return record?.meta.signers?.includes(signer) ?? false;
}

/**
 * 這位 signer 是否可以取消這個 CID：在 Cluster 記錄的請求者集合裡，或在案卷裡等待放回。
 *
 * 持有記錄變更權時依序讀 Cluster 與案卷：下架先存案卷再取消 pin，恢復先寫 Cluster 再更新案卷，兩者寫
 * Cluster 都要變更權，等待放回的請求者因此至少在其中一邊讀得到。
 */
export async function canCancel(
  deps: Pick<UnpinFlowDeps, 'quota' | 'cluster' | 'heldRequests'>,
  cid: string,
  signer: string,
): Promise<boolean> {
  const unlock = await deps.quota.lockCid(cid);
  try {
    return (
      isRequester(await readRecordInSync(deps, cid), signer) || (await isHeld(deps, cid, signer))
    );
  } finally {
    unlock();
  }
}

/** 這位 signer 是否在案卷裡等待放回；DMCA 關閉時為 false。 */
const isHeld = async (
  deps: Pick<UnpinFlowDeps, 'heldRequests'>,
  cid: string,
  signer: string,
): Promise<boolean> => (await deps.heldRequests?.holdsRequest(cid, signer)) ?? false;

const timedOut = (): PinFlowResult => ({ status: 504, body: { error: 'PIN_TIMEOUT' } });

/**
 * 執行一筆已通過驗章與授權的 unpin 請求。
 *
 * @param deps 配額、Cluster、PinExecutor、案卷裡的請求與時限。
 * @param request 請求者、CID 與取消的範圍。
 * @returns 回應的狀態碼與本體；取得變更權後 Cluster 記錄與案卷都沒有這位請求者時為 403
 *   `NOT_AUTHORIZED`。
 */
export async function runUnpinFlow(
  deps: UnpinFlowDeps,
  { signer, cid, whole }: UnpinFlowRequest,
): Promise<PinFlowResult> {
  let cancellation: ReturnType<HeldRequestsPort['beginCancellation']> | undefined;
  /** 更新案卷並結束登記；呼叫時已釋放變更權。 */
  const cancelHeldRequests = async (): Promise<void> => {
    await cancellation?.complete();
  };
  const cancelInBackground = (): Promise<void> =>
    cancelHeldRequests().catch((error: unknown) => {
      console.warn(`[api/unpin-flow] 從 DMCA 案卷取消請求失敗：${cid}`, error);
    });

  const unlock = await deps.quota.lockCid(cid);
  let deferred = false;
  let done = false;
  try {
    const current = whole ? undefined : await readRecordInSync(deps, cid);
    const requested = isRequester(current, signer);
    if (!whole && !requested && !(await isHeld(deps, cid, signer))) {
      return { status: 403, body: { error: 'NOT_AUTHORIZED' } };
    }
    cancellation = deps.heldRequests?.beginCancellation(cid, whole ? undefined : signer);
    if (whole || requested) {
      let kept: { readonly cid: string; readonly meta: PinMeta } | undefined;
      const remaining = (current?.meta.signers ?? []).filter((other) => other !== signer);
      if (requested && (remaining.length > 0 || current.meta.source === 'auto')) {
        kept = { cid, meta: withSigners(current.meta, remaining) };
      }
      const controller = new AbortController();
      const write =
        kept === undefined
          ? // 整件取消時作品可能正在下架期間，Cluster 沒有它的 pin；不在 pinset 視為已取消。
            unpinIfPinned(
              { unpin: () => deps.pinExecutor.unpin({ cid, signal: controller.signal }) },
              cid,
            )
          : deps.cluster.pin(cid, kept.meta, controller.signal);
      // try/catch 只包住對 Cluster 的寫入；配額帳的錯誤交給呼叫端轉 500，不歸為逾時。
      try {
        await withTimeout(write, deps.pinTimeoutMs, controller);
      } catch {
        deferred = true;
        void settled(write)
          .then(() => syncRecordAccounting(deps, cid))
          .finally(unlock)
          .then(cancelInBackground, cancelInBackground);
        return timedOut();
      }
      if (kept === undefined) deps.quota.recordUnpin(cid);
      else deps.quota.updateRecord(kept);
    }
    done = true;
  } finally {
    if (!deferred) {
      unlock();
      if (!done) void cancelInBackground();
    }
  }
  try {
    await withTimeout(cancelHeldRequests(), deps.pinTimeoutMs, new AbortController());
  } catch (error) {
    console.warn(`[api/unpin-flow] 從 DMCA 案卷取消請求沒有完成：${cid}`, error);
    return timedOut();
  }
  return { status: 200, body: { ok: true, cid } };
}
