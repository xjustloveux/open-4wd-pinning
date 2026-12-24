/**
 * `POST /pin` 驗章、限流與授權之後的核心流程，不依賴 HTTP：作品 CID 黑名單 → 既有 pin 記錄的內容是否
 * 在 DMCA 下架期間 → 進行中保留檢查 → 既有 pin 記錄冪等短路 → quota.reserve（查 Cluster 時沒有記錄而
 * 配額帳已入帳時釋放並以 in-flight 拒絕）→ pinExecutor.preparePin → DMCA 下架期間判定 →
 * quota.recheck → cluster.pin → DMCA 下架期間複查 → quota.commit。任何前置失敗都釋放保留；只有
 * Cluster 成功且複查通過才入帳。逾時或執行失敗時，這次請求已向 Cluster 送出、且進入流程前 Cluster
 * 沒有記錄的 pin 在回應之後取消（屆時配額帳已有這個 CID 就不取消），這一步結束才釋放保留。
 *
 * DMCA 以內容 CID 判定：內容在下架期間的作品不受理 pin，不分 signer 與 category。Cluster 沒有記錄的
 * 作品，由 preparePin 讀出內容 CID 時（任何區塊寫入 Kubo 之前）判定一次，準備完成後再判定一次。
 * `cluster.pin` 完成後、commit 之前以同一段同步程式複查：命中時取消這次的 pin、同步配額帳並釋放
 * 保留，回 {@link DMCA_TAKEN_DOWN}。下架流程在列舉與取消 pin 之前把內容 CID 加入集合，因此複查之後
 * 才加入的下架必定看到已入帳的記錄並自行取消。
 *
 * 請求的 CID 是作品 CID：preparePin 判定作品不合格時回 {@link INVALID_WORK}。pin、metadata 與
 * 配額帳都以作品 CID 為鍵，一件作品一筆；取消一件作品的 pin 只送出該作品 CID。
 */
import {
  dagPhysicalSizeBytes,
  pinContentOf,
  unpinIfPinned,
  type PinMeta,
  type QuotaBlockMeasurement,
  type QuotaVerdict,
} from '../pinning';
import type { ClusterPort, DenyListPort, PinExecutor, QuotaPort } from './server';

/** 作品的內容在 DMCA 下架期間而被拒絕 pin 時回應的錯誤碼。 */
export const DMCA_TAKEN_DOWN = 'DMCA_TAKEN_DOWN';

/** DMCA 下架期間內容 CID 集合的查詢介面。 */
export interface DmcaTakedownPort {
  /** 內容 CID 是否在 DMCA 下架期間。 */
  isTakenDown(content: string): boolean;
}

/** 準備 pin 的途中讀出作品的內容在 DMCA 下架期間。 */
class ContentTakenDownError extends Error {}

/** PinExecutor 用這個型別把結構／位元組硬上限失敗與網路逾時區分。 */
export class PinResourceLimitError extends Error {}

/** 要求 pin 的 CID 不是一件合格的作品，或與帳本紀錄不一致時回應的錯誤碼。 */
export const INVALID_WORK = 'INVALID_WORK';

/** PinExecutor 用這個型別回報 CID 不是一件合格的作品，或與帳本紀錄不一致。 */
export class PinInvalidWorkError extends Error {}

/** 逾時包裝拒絕時的錯誤。 */
export class PinTimeoutError extends Error {}

class QuotaRecheckError extends Error {
  constructor(readonly reason: NonNullable<QuotaVerdict['reason']>) {
    super(reason);
  }
}

/**
 * 包一層逾時：逾時就 abort signal 並以 PinTimeoutError 拒絕；無論哪邊先解決都清掉計時器。Promise
 * 本身不可取消，abort 只是把「請停手」的訊號傳給願意配合的實作（見 PinExecutor 介面註解）。
 *
 * @param promise 要等待的工作。
 * @param ms 時限。
 * @param controller 逾時時 abort 的控制器。
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  controller: AbortController,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new PinTimeoutError());
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** pin 核心流程的相依。 */
export interface PinFlowDeps {
  readonly quota: QuotaPort;
  readonly cluster: ClusterPort;
  readonly denyList: DenyListPort;
  readonly takedowns: DmcaTakedownPort;
  readonly pinExecutor: PinExecutor;
  /** preparePin 到 cluster.pin 的整體時限（ms）。 */
  readonly pinTimeoutMs: number;
}

/** 已通過驗章與授權的 pin 請求。 */
export interface PinFlowRequest {
  readonly signer: string;
  readonly cid: string;
  readonly category: string;
  readonly sizeHintBytes: number;
}

/** pin 核心流程的結果：HTTP 狀態碼與 JSON 回應本體。 */
export interface PinFlowResult {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}

const dmcaTakenDown = (): PinFlowResult => ({ status: 403, body: { error: DMCA_TAKEN_DOWN } });

/**
 * 執行一筆已通過驗章與授權的 pin 請求。
 *
 * @param deps 配額、Cluster、黑名單、DMCA 下架集合、PinExecutor 與時限。
 * @param request 請求者與簽章 payload 的內容。
 * @returns 回應的狀態碼與本體。
 * @throws quota.commit 拋出的錯誤（記帳不變式被破壞），由呼叫端轉成 500。
 */
export async function runPinFlow(
  deps: PinFlowDeps,
  request: PinFlowRequest,
): Promise<PinFlowResult> {
  const { signer, cid } = request;

  if (deps.denyList.isBlacklisted(cid)) {
    return { status: 403, body: { error: 'BLACKLISTED' } };
  }

  // re-pin 不得移轉所有權：這個 CID 已經被別人（signer 不同）或系統自動（source:'auto'，不論
  // signer 欄位是否碰巧相同）pin 過，一律視為冪等成功——不呼叫 cluster.pin，不覆寫 metadata，
  // 不記配額。本人重 pin 自己已經 pin 過的 CID 照常往下走；配額帳對同一 cid 的重複記帳是
  // 「先扣舊帳再記新帳」的冪等語意。
  const existing = await deps.cluster.get(cid);
  if (existing !== undefined && deps.takedowns.isTakenDown(pinContentOf(existing))) {
    return dmcaTakenDown();
  }
  // 同一 CID 有進行中的保留時（另一個 pin 流程進行中，或逾時後的取消還沒結束），不分 signer 一律
  // 以 in-flight 拒絕，冪等短路也不例外。
  if (deps.quota.hasReservation(cid)) {
    return { status: 507, body: { error: 'QUOTA_EXCEEDED', reason: 'in-flight' } };
  }
  if (
    existing !== undefined &&
    (existing.meta.signer !== signer || existing.meta.source === 'auto')
  ) {
    return { status: 200, body: { ok: true, cid } };
  }

  // 保留量是提案的最壞情況：簽章的 sizeHintBytes 是完整 DAG 的上限；physical 另加上同一 signer
  // 既有記錄的 logicalSizeBytes，因為重送途中這筆記錄可能被移除、之後提交時整個 DAG 會重新計入配額。
  const reservation = deps.quota.reserve({
    cid,
    signer,
    logicalSizeBytes: request.sizeHintBytes,
    physicalSizeBytes: (existing?.meta.logicalSizeBytes ?? 0) + request.sizeHintBytes,
  });
  if (!reservation.allowed) {
    return { status: 507, body: { error: 'QUOTA_EXCEEDED', reason: reservation.reason } };
  }
  // 查 Cluster 時沒有記錄、配額帳卻已入帳這個 CID：查詢之後別的流程已完成 pin，這次不送 pin，以
  // in-flight 拒絕。reserve 與這項檢查之間沒有 await，保留持有期間別的 pin 流程也無法提交同一 CID。
  if (existing === undefined && deps.quota.hasPin(cid)) {
    deps.quota.release(reservation.reservationId);
    return { status: 507, body: { error: 'QUOTA_EXCEEDED', reason: 'in-flight' } };
  }

  // try/catch 只包住 preparePin 到 cluster.pin 這一段（逾時或 DAG 抓取失敗的來源）；commit 的錯誤
  // 屬於記帳不變式，交給呼叫端轉 500，不歸為逾時。
  const controller = new AbortController();
  const refuseTakenDown = (content: string): void => {
    if (deps.takedowns.isTakenDown(content)) throw new ContentTakenDownError();
  };
  let committed = false;
  let releaseDeferred = false;
  try {
    let preparedBlocks: readonly QuotaBlockMeasurement[] = [];
    let pinSent = false;
    const work = (async (): Promise<PinMeta> => {
      const result = await deps.pinExecutor.preparePin({
        cid,
        sizeHintBytes: request.sizeHintBytes,
        signal: controller.signal,
        onContent: refuseTakenDown,
      });
      refuseTakenDown(result.content);
      const measured = {
        cid,
        signer,
        logicalSizeBytes: result.logicalSizeBytes,
        physicalSizeBytes: dagPhysicalSizeBytes(result.blocks),
        blocks: result.blocks,
      };
      const measuredVerdict = deps.quota.recheck(reservation.reservationId, measured);
      if (!measuredVerdict.allowed) {
        throw new QuotaRecheckError(measuredVerdict.reason ?? 'reservation-exceeded');
      }
      if (controller.signal.aborted) throw new PinTimeoutError();
      const nextMeta: PinMeta = {
        category: request.category,
        signer,
        logicalSizeBytes: result.logicalSizeBytes,
        source: 'api',
        content: result.content,
      };
      pinSent = true;
      await deps.cluster.pin(cid, nextMeta, controller.signal);
      preparedBlocks = result.blocks;
      return nextMeta;
    })();
    let meta: PinMeta;
    try {
      meta = await withTimeout(work, deps.pinTimeoutMs, controller);
    } catch (error) {
      if (error instanceof ContentTakenDownError) return dmcaTakenDown();
      if (error instanceof QuotaRecheckError) {
        return { status: 507, body: { error: 'QUOTA_EXCEEDED', reason: error.reason } };
      }
      if (error instanceof PinResourceLimitError) {
        return { status: 413, body: { error: 'PIN_LIMIT_EXCEEDED' } };
      }
      if (error instanceof PinInvalidWorkError) {
        return { status: 422, body: { error: INVALID_WORK } };
      }
      // 逾時或 pinExecutor 內部失敗（DAG 從 mesh 抓不齊等）一律回 504、不入帳。已向 Cluster 送出
      // 的 pin 若是這次請求新建的記錄，在回應之後等那次請求結束再取消；這一步結束之前保留不釋放，
      // 同一 CID 的新請求以 in-flight 拒絕。同一 signer 的既有記錄維持原狀。
      if (pinSent && existing === undefined) {
        releaseDeferred = true;
        void cancelUnrecordedPin(deps, work, cid).finally(() =>
          deps.quota.release(reservation.reservationId),
        );
      }
      return { status: 504, body: { error: 'PIN_TIMEOUT' } };
    }
    // 複查與 commit 之間沒有 await：複查之後才開始的下架必定看到這次入帳的記錄。
    if (deps.takedowns.isTakenDown(pinContentOf({ cid, meta }))) {
      await cancelTakenDownPin(deps, cid);
      return dmcaTakenDown();
    }
    deps.quota.commit(reservation.reservationId, { cid, meta }, preparedBlocks);
    committed = true;
  } finally {
    if (!committed && !releaseDeferred) deps.quota.release(reservation.reservationId);
  }
  return { status: 200, body: { ok: true, cid } };
}

/**
 * 逾時或執行失敗後取消這次請求向 Cluster 送出、沒有入帳的 pin：先等送出的那次 Cluster 請求結束，
 * 這時配額帳已有這個 CID 就不取消，沒有才取消；CID 不在 pinset 時視為已取消。取消完成後以
 * recordUnpin 同步配額帳，進行中的重建因此不載入這筆；取消失敗時記警告，配額帳不動。
 *
 * @param deps pin 流程的相依。
 * @param work 包含這次 Cluster 請求的工作；不論成功或失敗都只等它結束。
 * @param cid 要取消的 CID。
 */
async function cancelUnrecordedPin(
  deps: PinFlowDeps,
  work: Promise<unknown>,
  cid: string,
): Promise<void> {
  await work.then(
    () => undefined,
    () => undefined,
  );
  // 配額帳上已有這個 CID（例如重建完成時載入了 Cluster 上的這筆）時，Cluster 上的 pin 屬於那筆
  // 記錄，不取消。
  if (deps.quota.hasPin(cid)) return;
  try {
    await unpinIfPinned(deps.cluster, cid);
  } catch (error) {
    console.warn(`[api/pin-flow] 逾時後取消未入帳的 pin 失敗：${cid}`, error);
    return;
  }
  // 保留在這次請求手上，別的 pin 流程無法對這個 CID 入帳：帳上有這筆時是等待取消期間重建完成載入
  // 的，一併移除；沒有時只把進行中重建的變動記為已移除。
  deps.quota.recordUnpin(cid);
}

/**
 * 取消內容在 DMCA 下架期間的作品剛完成的 pin，並同步配額帳。CID 不在 pinset 時視為已取消；Cluster
 * 取消失敗時記警告，殘留的 pin 由 reconcile 的清理階段與 DMCA 巡檢取消。
 */
async function cancelTakenDownPin(deps: PinFlowDeps, cid: string): Promise<void> {
  try {
    await unpinIfPinned(deps.cluster, cid);
  } catch (error) {
    console.warn(`[api/pin-flow] 內容在 DMCA 下架期間的作品取消 pin 失敗：${cid}`, error);
  }
  deps.quota.recordUnpin(cid);
}
