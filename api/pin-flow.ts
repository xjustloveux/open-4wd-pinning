/**
 * `POST /pin` 驗章、限流與授權之後的核心流程，不依賴 HTTP：CID 黑名單 → DMCA 下架期間 →
 * 既有 pin 記錄冪等短路 → quota.reserve → pinExecutor.preparePin → quota.recheck → cluster.pin →
 * DMCA 下架期間複查 → quota.commit。任何前置失敗都釋放保留；只有 Cluster 成功且複查通過才入帳。
 *
 * DMCA 下架期間的 CID 不受理 pin，不分 signer 與 category。`cluster.pin` 完成後、commit 之前以同一段
 * 同步程式複查一次：命中時取消這次的 pin、同步配額帳並釋放保留，回 {@link DMCA_TAKEN_DOWN}。下架
 * 流程在任何 unpin 之前把 CID 加入集合，因此複查之後才加入的下架必定看到已入帳的記錄並自行取消。
 */
import {
  dagPhysicalSizeBytes,
  unpinIfPinned,
  type PinMeta,
  type QuotaBlockMeasurement,
  type QuotaVerdict,
} from '../pinning';
import type { ClusterPort, DenyListPort, PinExecutor, QuotaPort } from './server';

/** DMCA 下架期間的 CID 被拒絕 pin 時回應的錯誤碼。 */
export const DMCA_TAKEN_DOWN = 'DMCA_TAKEN_DOWN';

/** DMCA 下架期間 CID 集合的查詢介面。 */
export interface DmcaTakedownPort {
  /** CID 是否在 DMCA 下架期間。 */
  isTakenDown(cid: string): boolean;
}

/** PinExecutor 用這個型別把結構／位元組硬上限失敗與網路逾時區分。 */
export class PinResourceLimitError extends Error {}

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
  if (deps.takedowns.isTakenDown(cid)) return dmcaTakenDown();

  // re-pin 不得移轉所有權：這個 CID 已經被別人（signer 不同）或系統自動（source:'auto'，不論
  // signer 欄位是否碰巧相同）pin 過，一律視為冪等成功——不呼叫 cluster.pin，不覆寫 metadata，
  // 不記配額。本人重 pin 自己已經 pin 過的 CID 照常往下走；配額帳對同一 cid 的重複記帳是
  // 「先扣舊帳再記新帳」的冪等語意。
  const existing = await deps.cluster.get(cid);
  if (
    existing !== undefined &&
    (existing.meta.signer !== signer || existing.meta.source === 'auto')
  ) {
    return { status: 200, body: { ok: true, cid } };
  }

  // 保留量是提案的最壞情況：簽章的 sizeHintBytes 是完整 DAG 的上限；physical 另加上同一 signer
  // 既有記錄已入帳的值，因為重送途中這筆記錄可能被移除、之後提交時整個 DAG 會重新計入配額。
  // metadata 的 physicalSizeBytes 仍寫逐塊實量的去重總和。
  const reservation = deps.quota.reserve({
    cid,
    signer,
    logicalSizeBytes: request.sizeHintBytes,
    physicalSizeBytes: (existing?.meta.physicalSizeBytes ?? 0) + request.sizeHintBytes,
  });
  if (!reservation.allowed) {
    return { status: 507, body: { error: 'QUOTA_EXCEEDED', reason: reservation.reason } };
  }

  // try/catch 只包住 preparePin 到 cluster.pin 這一段（逾時或 DAG 抓取失敗的來源）；commit 的錯誤
  // 屬於記帳不變式，交給呼叫端轉 500，不歸為逾時。
  const controller = new AbortController();
  let committed = false;
  try {
    let preparedBlocks: readonly QuotaBlockMeasurement[] = [];
    let meta: PinMeta;
    try {
      meta = await withTimeout(
        (async (): Promise<PinMeta> => {
          const result = await deps.pinExecutor.preparePin({
            cid,
            sizeHintBytes: request.sizeHintBytes,
            signal: controller.signal,
          });
          const physicalSizeBytes = dagPhysicalSizeBytes(result.blocks);
          const measured = {
            cid,
            signer,
            logicalSizeBytes: result.logicalSizeBytes,
            physicalSizeBytes,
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
            physicalSizeBytes,
            source: 'api',
          };
          await deps.cluster.pin(cid, nextMeta, controller.signal);
          preparedBlocks = result.blocks;
          return nextMeta;
        })(),
        deps.pinTimeoutMs,
        controller,
      );
    } catch (error) {
      if (error instanceof QuotaRecheckError) {
        return { status: 507, body: { error: 'QUOTA_EXCEEDED', reason: error.reason } };
      }
      if (error instanceof PinResourceLimitError) {
        return { status: 413, body: { error: 'PIN_LIMIT_EXCEEDED' } };
      }
      // 逾時或 pinExecutor 內部失敗（DAG 從 mesh 抓不齊等）一律回 504、不入帳。
      return { status: 504, body: { error: 'PIN_TIMEOUT' } };
    }
    // 複查與 commit 之間沒有 await：複查之後才開始的下架必定看到這次入帳的記錄。
    if (deps.takedowns.isTakenDown(cid)) {
      await cancelTakenDownPin(deps, cid);
      return dmcaTakenDown();
    }
    deps.quota.commit(reservation.reservationId, { cid, meta }, preparedBlocks);
    committed = true;
  } finally {
    if (!committed) deps.quota.release(reservation.reservationId);
  }
  return { status: 200, body: { ok: true, cid } };
}

/**
 * 取消 DMCA 下架期間的 CID 剛完成的 pin，並同步配額帳。CID 不在 pinset 時視為已取消；Cluster
 * 取消失敗時記警告，殘留的 pin 由 reconcile 的清理階段與下架重試取消。
 */
async function cancelTakenDownPin(deps: PinFlowDeps, cid: string): Promise<void> {
  try {
    await unpinIfPinned(deps.cluster, cid);
  } catch (error) {
    console.warn(`[api/pin-flow] DMCA 下架期間的 CID 取消 pin 失敗：${cid}`, error);
  }
  deps.quota.recordUnpin(cid);
}
