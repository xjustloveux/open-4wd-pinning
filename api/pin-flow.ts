/**
 * `POST /pin` 驗章、限流與授權之後的核心流程，不依賴 HTTP：作品 CID 黑名單 → 帳本是否記作品為退役
 * （{@link WORK_RETIRED}）→ 既有 pin 記錄的內容是否在 DMCA 下架期間 → 進行中保留檢查 → 已入帳的作品
 * 加入請求者（{@link joinRecord}）→ quota.reserve → pinExecutor.preparePin → DMCA 下架期間判定 →
 * quota.recheck → 寫入 Cluster、等它回報已 pin 並逐塊確認都在本機（{@link writeConfirmedPin}）→ DMCA
 * 下架期間複查 → quota.commit。配額帳已入帳的 CID 先在變更權內重讀記錄，讓帳目與它一致
 * （{@link readRecordInSync}），之後的判定都用重讀的結果。
 *
 * 任何前置失敗都釋放保留；只有確認與複查都通過才入帳。逾時、執行失敗或沒有通過確認時回 504，這次請求
 * 已向 Cluster 送出的 pin 在回應之後處理：寫入前 Cluster 沒有通過確認的記錄時取消並移除帳目，已有時讓
 * 配額帳與 Cluster 的記錄一致；這一步結束才釋放保留。取消失敗的 pin 登記到 `unfinished`，由背景取消。
 *
 * 一件作品一筆 pin，metadata 的 `signers` 是請求者集合。寫入 Cluster 之前取得這個 CID 的記錄變更權並
 * 重讀記錄，把請求者併入當下的集合，提交之後才釋放；加入、取消、reconcile 與 DMCA 對同一筆記錄的
 * 變更因此依序進行。取得變更權之後、寫入之前，依目前的狀態再判定一次黑名單、退役與 DMCA 下架期間，
 * 命中時回與請求送到時相同的拒絕，不寫入 Cluster。
 *
 * DMCA 以內容 CID 判定：內容在下架期間的作品不受理 pin，不分 signer 與 category。Cluster 沒有記錄的
 * 作品，由 preparePin 讀出內容 CID 時（任何區塊寫入 Kubo 之前）判定一次，準備完成後再判定一次。
 * 確認完成後、commit 之前以同一段同步程式複查：命中時回 {@link DMCA_TAKEN_DOWN}，這次新建的 pin 取消並
 * 同步配額帳，寫入前已有的記錄放回寫入前的請求者、由下架流程取消；取消或放回失敗時結果不明，回 504。
 * 下架流程在列舉與取消 pin 之前把內容 CID 加入集合，因此複查之後才加入的下架必定看到已入帳的記錄並自行
 * 取消。
 *
 * 請求的 CID 是作品 CID：preparePin 判定作品不合格時回 {@link INVALID_WORK}。pin、metadata 與
 * 配額帳都以作品 CID 為鍵，一件作品一筆；取消一件作品的 pin 只送出該作品 CID。
 */
import {
  confirmedRecordOf,
  dagPhysicalSizeBytes,
  type KuboClient,
  pinContentOf,
  readRecordInSync,
  settleFailedPin,
  syncRecordAccounting,
  type UnfinishedPinSink,
  unpinIfPinned,
  withSigners,
  writeConfirmedPin,
  type PinRecord,
  type QuotaBlockMeasurement,
  type QuotaVerdict,
} from '../pinning';
import type { ClusterPort, DenyListPort, PinExecutor, QuotaPort } from './server';

/** 作品的內容在 DMCA 下架期間而被拒絕 pin 時回應的錯誤碼。 */
export const DMCA_TAKEN_DOWN = 'DMCA_TAKEN_DOWN';

/** 節點帳本記作品為退役而拒絕 pin 時回應的錯誤碼；取消退役的事件到達節點之後，同一請求可以重送。 */
export const WORK_RETIRED = 'WORK_RETIRED';

/** DMCA 下架期間內容 CID 集合的查詢介面。 */
export interface DmcaTakedownPort {
  /** 內容 CID 是否在 DMCA 下架期間。 */
  isTakenDown(content: string): boolean;
}

/**
 * DMCA 案卷裡等待放回的請求：下架期間，以及解除之後還沒恢復或還在等待個人配額時，請求者記在案卷裡。
 */
export interface HeldRequestsPort {
  /** 這位請求者是否在案卷裡等待放回。 */
  holdsRequest(cid: string, signer: string): Promise<boolean>;
  /**
   * 登記一筆取消，省略 signer 表示取消整件。呼叫端持有這個 CID 的記錄變更權，釋放之後呼叫一次
   * `complete`：從案卷移除並存檔，然後結束登記。
   */
  beginCancellation(cid: string, signer?: string): { complete(): Promise<void> };
  /** 這位請求者對這個 CID 是否有登記後還沒完成的取消，包括取消整件。 */
  isCancelling(cid: string, signer: string): boolean;
}

/** pin 送往 Cluster 之前判定作品不受理：黑名單、退役，或內容在 DMCA 下架期間。 */
class PinRefusedError extends Error {
  constructor(readonly result: PinFlowResult) {
    super();
  }
}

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
  /** 查詢區塊是否在本機。 */
  readonly kubo: Pick<KuboClient, 'hasBlock'>;
  readonly denyList: DenyListPort;
  readonly takedowns: DmcaTakedownPort;
  /** DMCA 案卷裡等待放回的請求；DMCA 關閉時省略。 */
  readonly heldRequests?: HeldRequestsPort | undefined;
  readonly pinExecutor: PinExecutor;
  /** 取消失敗、留待背景取消的 pin 登記到這裡。 */
  readonly unfinished: UnfinishedPinSink;
  /** preparePin 到 pin 確認完成的整體時限（ms）。 */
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
const quotaExceeded = (reason: NonNullable<QuotaVerdict['reason']>): PinFlowResult => ({
  status: 507,
  body: { error: 'QUOTA_EXCEEDED', reason },
});
const pinTimedOut = (): PinFlowResult => ({ status: 504, body: { error: 'PIN_TIMEOUT' } });
const pinned = (cid: string): PinFlowResult => ({ status: 200, body: { ok: true, cid } });

/** 帳本目前把作品列在黑名單或記為退役時的拒絕，兩者都成立時回黑名單的；都不成立時為 undefined。 */
function refusalByLedger(denyList: DenyListPort, cid: string): PinFlowResult | undefined {
  if (denyList.isBlacklisted(cid)) return { status: 403, body: { error: 'BLACKLISTED' } };
  if (denyList.isRetired(cid)) return { status: 503, body: { error: WORK_RETIRED } };
  return undefined;
}

/** 等一項工作結束，不論成敗。 */
export const settled = (work: Promise<unknown>): Promise<void> =>
  work.then(
    () => undefined,
    () => undefined,
  );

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

  const refusedOnArrival = refusalByLedger(deps.denyList, cid);
  if (refusedOnArrival !== undefined) return refusedOnArrival;

  let existing = confirmedRecordOf(await deps.cluster.get(cid));
  const resending = existing?.meta.signers?.includes(signer) === true;
  // 配額帳已入帳：取得變更權之後重讀，讓帳目與 Cluster 的記錄一致，之後以重讀的結果判定。沒有記錄時
  // 帳目已移除，照新的 pin 處理。
  if (deps.quota.hasPin(cid) && !deps.quota.hasReservation(cid)) {
    const unlockRecord = await deps.quota.lockCid(cid);
    try {
      existing = confirmedRecordOf(await readRecordInSync(deps, cid));
    } finally {
      unlockRecord();
    }
  }
  if (existing !== undefined && deps.takedowns.isTakenDown(pinContentOf(existing))) {
    return dmcaTakenDown();
  }
  // 同一 CID 有進行中的保留時（另一個 pin 流程進行中，或逾時後的取消還沒結束），不分 signer 一律
  // 以 in-flight 拒絕，加入請求者也不例外。
  if (deps.quota.hasReservation(cid)) return quotaExceeded('in-flight');
  // 請求送到時請求者集合已有這個 signer 的照常往下走：重新準備內容並更新記錄，配額帳對同一 cid 的重複
  // 記帳是「先扣舊帳再記新帳」的冪等語意。等候變更權的期間才加入的由 joinRecord 回 200。
  if (existing !== undefined && !resending) {
    const joined = await joinRecord(deps, request);
    if (joined !== undefined) return joined;
  }

  // 保留量是提案的最壞情況：簽章的 sizeHintBytes 是完整 DAG 的上限；physical 另加上既有記錄的
  // logicalSizeBytes，因為途中這筆記錄可能被移除、之後提交時整個 DAG 會重新計入配額。
  const reservation = deps.quota.reserve({
    cid,
    signers: [signer],
    logicalSizeBytes: request.sizeHintBytes,
    physicalSizeBytes: (existing?.meta.logicalSizeBytes ?? 0) + request.sizeHintBytes,
  });
  if (!reservation.allowed) return quotaExceeded(reservation.reason);
  // 讀不到通過確認的記錄而配額帳已入帳這個 CID：Cluster 與帳目由別的流程處理中，這次不送 pin，以
  // in-flight 拒絕。reserve 與這項檢查之間沒有 await，保留持有期間別的 pin 流程也無法提交同一 CID。
  if (existing === undefined && deps.quota.hasPin(cid)) {
    deps.quota.release(reservation.reservationId);
    return quotaExceeded('in-flight');
  }

  // try/catch 只包住 preparePin 到 pin 確認這一段（逾時或 DAG 抓取失敗的來源）；commit 的錯誤
  // 屬於記帳不變式，交給呼叫端轉 500，不歸為逾時。
  const controller = new AbortController();
  const refuseTakenDown = (content: string): void => {
    if (deps.takedowns.isTakenDown(content)) throw new PinRefusedError(dmcaTakenDown());
  };
  let committed = false;
  let releaseDeferred = false;
  let unlock: (() => void) | undefined;
  try {
    let preparedBlocks: readonly QuotaBlockMeasurement[] = [];
    let previous: PinRecord | undefined;
    let pinSent = false;
    const work = (async (): Promise<PinRecord> => {
      const result = await deps.pinExecutor.preparePin({
        cid,
        sizeHintBytes: request.sizeHintBytes,
        signal: controller.signal,
        onContent: refuseTakenDown,
      });
      refuseTakenDown(result.content);
      const measured = {
        cid,
        signers: [signer],
        logicalSizeBytes: result.logicalSizeBytes,
        physicalSizeBytes: dagPhysicalSizeBytes(result.blocks),
        blocks: result.blocks,
      };
      const measuredVerdict = deps.quota.recheck(reservation.reservationId, measured);
      if (!measuredVerdict.allowed) {
        throw new QuotaRecheckError(measuredVerdict.reason ?? 'reservation-exceeded');
      }
      if (controller.signal.aborted) throw new PinTimeoutError();
      unlock = await deps.quota.lockCid(cid);
      if (deps.heldRequests?.isCancelling(cid, signer)) throw new QuotaRecheckError('in-flight');
      previous = confirmedRecordOf(await deps.cluster.get(cid));
      if (controller.signal.aborted) throw new PinTimeoutError();
      // 準備內容與等候變更權的期間作品的狀態可能變了：寫入 Cluster 之前依目前的狀態再判定一次。
      const refused = refusalByLedger(deps.denyList, cid);
      if (refused !== undefined) throw new PinRefusedError(refused);
      refuseTakenDown(result.content);
      const meta = withSigners(
        {
          category: request.category,
          ...previous?.meta,
          logicalSizeBytes: result.logicalSizeBytes,
          content: result.content,
        },
        [...(previous?.meta.signers ?? []), signer],
      );
      pinSent = true;
      await writeConfirmedPin(deps, { cid, meta }, result.blocks, {
        hadRecord: previous !== undefined,
        signal: controller.signal,
      });
      preparedBlocks = result.blocks;
      return { cid, meta };
    })();
    let record: PinRecord;
    try {
      record = await withTimeout(work, deps.pinTimeoutMs, controller);
    } catch (error) {
      if (error instanceof PinRefusedError) {
        unlock?.();
        return error.result;
      }
      if (error instanceof QuotaRecheckError) {
        unlock?.();
        return quotaExceeded(error.reason);
      }
      if (error instanceof PinResourceLimitError) {
        return { status: 413, body: { error: 'PIN_LIMIT_EXCEEDED' } };
      }
      if (error instanceof PinInvalidWorkError) {
        return { status: 422, body: { error: INVALID_WORK } };
      }
      // 逾時、pinExecutor 內部失敗（DAG 從 mesh 抓不齊等）或寫入之後沒有通過確認，一律回 504、不
      // 入帳。已向 Cluster 送出的 pin 在回應之後等那次請求結束再處理：這次新建的記錄取消，寫入前已
      // 有的記錄同步配額帳。這一步結束之前保留不釋放，同一 CID 的新請求以 in-flight 拒絕。記錄變更
      // 權在那次請求結束、處理完之後釋放。
      releaseDeferred = pinSent;
      void settled(work)
        .then(() => (pinSent ? settleFailedPin(deps, cid, previous !== undefined) : undefined))
        .finally(() => {
          deps.quota.release(reservation.reservationId);
          unlock?.();
        });
      return pinTimedOut();
    }
    // 複查與 commit 之間沒有 await：複查之後才開始的下架必定看到這次入帳的記錄。
    if (deps.takedowns.isTakenDown(pinContentOf(record))) {
      const undone =
        previous === undefined
          ? await cancelTakenDownPin(deps, cid)
          : await putBackRecord(deps, previous);
      unlock?.();
      return undone ? dmcaTakenDown() : pinTimedOut();
    }
    try {
      deps.quota.commit(reservation.reservationId, record, preparedBlocks);
      committed = true;
    } finally {
      unlock?.();
    }
  } finally {
    if (!committed && !releaseDeferred) deps.quota.release(reservation.reservationId);
  }
  return pinned(cid);
}

/**
 * 把請求者加入一件已保存作品的記錄，不搬運內容：依目前的狀態判定黑名單、退役與 DMCA 下架期間，以作品
 * 既有的 logical 用量保留請求者的個人配額，寫入併入這位請求者的 metadata，複查 DMCA 下架期間之後更新
 * 配額帳。全程持有這個 CID 的記錄變更權。
 *
 * 只處理記錄帶內容 CID 與大小、已通過確認、已入帳，而且 Cluster 回報已 pin 的作品；其他情形（記錄已被
 * 取消、沒有入帳、只有系統自動保存而沒有驗證過是作品，或 Cluster 還沒完成 pin）由完整的 pin 流程處理，
 * 與新的 pin 一樣確認之後才回報成功。
 *
 * 寫入逾時或失敗時回 504，在那次請求結束後讓配額帳與 Cluster 的記錄一致，再釋放保留與變更權。
 *
 * @returns 這次請求的結果；要改走完整的 pin 流程時為 undefined。
 */
async function joinRecord(
  deps: PinFlowDeps,
  { signer, cid, sizeHintBytes }: PinFlowRequest,
): Promise<PinFlowResult | undefined> {
  const unlock = await deps.quota.lockCid(cid);
  let deferred = false;
  try {
    const current = confirmedRecordOf(await deps.cluster.get(cid));
    const { content, logicalSizeBytes, signers = [] } = current?.meta ?? {};
    if (content === undefined || logicalSizeBytes === undefined || !deps.quota.hasPin(cid)) {
      return undefined;
    }
    if (!(await deps.cluster.isPinned(cid))) return undefined;
    const refused = refusalByLedger(deps.denyList, cid);
    if (refused !== undefined) return refused;
    if (deps.takedowns.isTakenDown(content)) return dmcaTakenDown();
    if (deps.heldRequests?.isCancelling(cid, signer)) return quotaExceeded('in-flight');
    if (signers.includes(signer)) return pinned(cid);
    if (logicalSizeBytes > sizeHintBytes) {
      return { status: 413, body: { error: 'PIN_LIMIT_EXCEEDED' } };
    }
    const reservation = deps.quota.reserve({
      cid,
      signers: [signer],
      logicalSizeBytes,
      physicalSizeBytes: 0,
    });
    if (!reservation.allowed) return quotaExceeded(reservation.reason);
    const release = (): void => deps.quota.release(reservation.reservationId);

    const meta = withSigners(current!.meta, [...signers, signer]);
    const controller = new AbortController();
    const write = deps.cluster.pin(cid, meta, controller.signal);
    try {
      await withTimeout(write, deps.pinTimeoutMs, controller);
    } catch {
      deferred = true;
      void settled(write)
        .then(() => syncRecordAccounting(deps, cid))
        .finally(() => {
          release();
          unlock();
        });
      return pinTimedOut();
    }
    if (deps.takedowns.isTakenDown(content)) {
      const undone = await putBackRecord(deps, current!);
      release();
      return undone ? dmcaTakenDown() : pinTimedOut();
    }
    release();
    deps.quota.updateRecord({ cid, meta });
    return pinned(cid);
  } finally {
    if (!deferred) unlock();
  }
}

/**
 * 把 Cluster 上的記錄寫回這次變更之前的內容；失敗時記警告，並讓配額帳與 Cluster 當下的記錄一致。
 *
 * @returns 已寫回時為 true；為 false 時記錄可能還有這次的請求者。
 */
async function putBackRecord(deps: PinFlowDeps, previous: PinRecord): Promise<boolean> {
  try {
    await deps.cluster.pin(previous.cid, withSigners(previous.meta, previous.meta.signers ?? []));
    return true;
  } catch (error) {
    console.warn(`[api/pin-flow] 寫回變更前的 pin 記錄失敗：${previous.cid}`, error);
    await syncRecordAccounting(deps, previous.cid);
    return false;
  }
}

/**
 * 取消內容在 DMCA 下架期間的作品剛完成的 pin，並同步配額帳。CID 不在 pinset 時視為已取消；Cluster
 * 取消失敗時記警告並登記，由背景重試取消；reconcile 的清理階段與 DMCA 巡檢也會取消它。
 *
 * @returns 已取消時為 true。
 */
async function cancelTakenDownPin(deps: PinFlowDeps, cid: string): Promise<boolean> {
  let cancelled = true;
  try {
    await unpinIfPinned(deps.cluster, cid);
  } catch (error) {
    cancelled = false;
    deps.unfinished.track(cid);
    console.warn(`[api/pin-flow] 內容在 DMCA 下架期間的作品取消 pin 失敗：${cid}`, error);
  }
  deps.quota.recordUnpin(cid);
  return cancelled;
}
