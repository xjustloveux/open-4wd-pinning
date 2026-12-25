import { decodeWorkRoot, isUgcContentCid, workCidOf, type CID, type DerivedState } from '../core';
import {
  dagPhysicalSizeBytes,
  isKuboBlockNotFoundError,
  type KuboClient,
  pinContentOf,
  type PinMeta,
  type PinRecord,
  type QuotaAdmission,
  type QuotaBlockMeasurement,
  type QuotaReservation,
  type QuotaVerdict,
  settleFailedPin,
  type UnfinishedPins,
  unpinIfPinned,
  withSigners,
  writeConfirmedPin,
} from '../pinning';
import {
  measureCompleteDag,
  type CompleteDagMeasurement,
  type DagMeasurementResult,
} from '../subscriber';
import type { DmcaExecutor, DmcaRestoreAttempt } from './service';
import type { DmcaContentPin, DmcaPinMetadata } from './types';

/** 提供 DMCA 換算內容 CID、下架與恢復所需的 Cluster、Kubo、配額與帳本狀態連接埠。 */
export interface DmcaLifecycleExecutorDeps {
  readonly cluster: {
    get(cid: string): Promise<PinRecord | undefined>;
    /** 所連的 Cluster peer 是否已完成這個 CID 的 pin。 */
    isPinned(cid: string): Promise<boolean>;
    list(): AsyncIterable<PinRecord>;
    pin(cid: string, meta: PinMeta): Promise<void>;
    unpin(cid: string): Promise<void>;
  };
  readonly kubo: KuboClient;
  /** 目前的帳本狀態；換算作品 CID 時讀 `ugc.ugcRecords`。 */
  readonly currentState: () => Pick<DerivedState, 'ugc'>;
  readonly quota: {
    /** 不改變狀態，判定一筆提案目前放不放得下。 */
    admit(input: QuotaAdmission): QuotaVerdict;
    reserve(input: QuotaAdmission): QuotaReservation;
    /** 只做同一 CID 互斥的保留，不計用量、不做容量判定。 */
    holdCid(cid: string): QuotaReservation;
    /** 同一 CID 是否有進行中的保留。 */
    hasReservation(cid: string): boolean;
    release(reservationId: string): void;
    commit(
      reservationId: string,
      record: PinRecord,
      blocks?: readonly QuotaBlockMeasurement[],
    ): void;
    recordUnpin(cid: string): void;
    updateRecord(record: PinRecord): void;
    lockCid(cid: string): Promise<() => void>;
    /** 根 CID 是否已入帳。 */
    hasPin(cid: string): boolean;
    /** 已入帳、保存指定內容 CID 的全部根 CID。 */
    rootsOfContent(content: string): string[];
  };
  /** 取消失敗、留待背景取消的 pin。 */
  readonly unfinished: Pick<UnfinishedPins, 'track' | 'isTracked'>;
}

function normalizedMetadata(meta: Partial<PinMeta> | undefined): DmcaPinMetadata | undefined {
  const logicalSizeBytes = meta?.logicalSizeBytes;
  const signers = meta?.signers ?? [];
  if (
    meta === undefined ||
    typeof meta.category !== 'string' ||
    (meta.source !== 'api' && meta.source !== 'auto') ||
    !Number.isSafeInteger(logicalSizeBytes) ||
    (logicalSizeBytes ?? -1) < 0 ||
    !Array.isArray(signers) ||
    !signers.every((signer) => typeof signer === 'string') ||
    (meta.source === 'api' && signers.length === 0)
  ) {
    return undefined;
  }
  return {
    category: meta.category,
    source: meta.source,
    ...(signers.length === 0 ? {} : { signers: [...signers] }),
    logicalSizeBytes: logicalSizeBytes as number,
  };
}

/**
 * 由 Cluster 的 pin 記錄取出案卷要保存的內容。
 *
 * @param record Cluster 的 pin 記錄。
 * @returns 內容 CID、上傳者（最早加入、還在集合裡的請求者）與 metadata；metadata 不完整時省略該欄。
 */
export function contentPinOf(record: PinRecord): DmcaContentPin {
  const metadata = normalizedMetadata(record.meta);
  const uploader = record.meta.signers?.[0];
  return {
    cid: record.cid,
    content: pinContentOf(record),
    ...(uploader === undefined ? {} : { uploader }),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

/**
 * Cluster 的 pin 記錄是否為本案的恢復嘗試所寫：source 與 category 和保存的 pin metadata 相同，請求者
 * 都在保存的請求者裡。
 */
function writtenByRestore(record: PinRecord, saved: DmcaPinMetadata): boolean {
  const current = normalizedMetadata(record.meta);
  return (
    current !== undefined &&
    current.category === saved.category &&
    current.source === saved.source &&
    (current.signers ?? []).every((signer) => saved.signers?.includes(signer))
  );
}

/** 恢復嘗試查到的 Cluster pin 記錄。 */
type ExistingPin =
  /** Cluster 沒有記錄。 */
  | { readonly kind: 'none' }
  /** 記錄已有要放回的全部請求者：已恢復。 */
  | { readonly kind: 'settled' }
  /**
   * 已寫入 Cluster、未入帳的 pin：恢復嘗試寫入的，或沒有完成而留下的。量測後重新寫入、確認並入帳；
   * `record` 只在恢復嘗試所寫時帶請求者。
   */
  | { readonly kind: 'unrecorded'; readonly record: PinRecord }
  /**
   * 記錄缺少要放回的請求者（例如解除法律阻擋後經一般 /pin 放回）：把他們併入記錄。`joinable` 表示不讀
   * 內容就能加入：記錄帶內容 CID 與大小、已入帳，而且 Cluster 回報已 pin（條件與 /pin 加入請求者相同）。
   */
  | { readonly kind: 'partial'; readonly record: PinRecord; readonly joinable: boolean };

/** 建立依序處理到期反通知與恢復轉移的執行器。 */
export function createDmcaLifecycleExecutor(deps: DmcaLifecycleExecutorDeps): DmcaExecutor {
  /**
   * 取消恢復嘗試建立而不入帳的 pin（內容被其他案件擋住，或入帳失敗），並同步配額帳。CID 不在 pinset
   * 時視為已取消；Cluster 取消失敗時記警告、登記由背景重試，並照常同步配額帳。
   */
  const cancelRestoredPin = async (cid: string): Promise<void> => {
    try {
      await unpinIfPinned(deps.cluster, cid);
    } catch (error) {
      console.warn(`[dmca/lifecycle-executor] 恢復後取消未入帳的 pin 失敗：${cid}`, error);
      deps.unfinished.track(cid);
    }
    deps.quota.recordUnpin(cid);
  };

  /** 記錄是否可以不讀內容就加入請求者，見 {@link ExistingPin} 的 `joinable`。 */
  const isJoinable = async ({ cid, meta }: PinRecord): Promise<boolean> =>
    meta.content !== undefined &&
    meta.logicalSizeBytes !== undefined &&
    deps.quota.hasPin(cid) &&
    (await deps.cluster.isPinned(cid));

  const currentPins = async (cids: Iterable<string>): Promise<DmcaContentPin[]> => {
    const pins: DmcaContentPin[] = [];
    for (const cid of cids) {
      const unlock = await deps.quota.lockCid(cid);
      try {
        const record = await deps.cluster.get(cid);
        if (record !== undefined) pins.push(contentPinOf(record));
      } finally {
        unlock();
      }
    }
    return pins;
  };

  return {
    currentPins,
    async resolveContent(cid) {
      const pinned = await deps.cluster.get(cid);
      if (pinned?.meta.source === 'auto') return { kind: 'service-managed' };
      if (isUgcContentCid(cid)) return { kind: 'content', content: cid };
      const known =
        pinned?.meta.content ?? deps.currentState().ugc.ugcRecords.get(cid as CID)?.content;
      if (known !== undefined) return { kind: 'content', content: known };
      if (deps.kubo.blockGet === undefined) return { kind: 'unresolved' };
      let bytes: Uint8Array;
      try {
        bytes = await deps.kubo.blockGet(cid);
      } catch (error) {
        if (isKuboBlockNotFoundError(error)) return { kind: 'unresolved' };
        throw error;
      }
      const work = decodeWorkRoot(bytes);
      return work !== null && workCidOf(work) === cid
        ? { kind: 'content', content: work.content }
        : { kind: 'unresolved' };
    },
    // Cluster 的列表與配額帳上保存這份內容的根只用來找出 CID，記錄逐筆重讀：列表可能含有還會寫回的
    // 變更。
    async pinsOfContents(contents) {
      const wanted = new Set(contents);
      if (wanted.size === 0) return [];
      const cids = new Set<string>();
      for await (const record of deps.cluster.list()) {
        if (wanted.has(pinContentOf(record))) cids.add(record.cid);
      }
      for (const cid of contents.flatMap((content) => deps.quota.rootsOfContent(content))) {
        cids.add(cid);
      }
      return (await currentPins(cids)).filter((pin) => wanted.has(pin.content));
    },
    // CID 不在 pinset 時視為已取消；配額帳照常同步（未入帳的 CID 是無動作）。
    async unpin(contents, cids) {
      for (const cid of cids) {
        const unlock = await deps.quota.lockCid(cid);
        try {
          await unpinIfPinned(deps.cluster, cid);
          deps.quota.recordUnpin(cid);
        } finally {
          unlock();
        }
      }
      for (const cid of contents.flatMap((content) => deps.quota.rootsOfContent(content))) {
        deps.quota.recordUnpin(cid);
      }
    },
    async restore(cid, pinMetadata, isBlocked, requests) {
      const saved = normalizedMetadata(pinMetadata);
      if (saved === undefined) return { kind: 'unrestorable' };

      const { signers: requesters, isCancelling } = requests ?? {
        signers: saved.signers ?? [],
        isCancelling: () => false,
      };
      /** 這次要放回的請求者，扣除正在取消的。 */
      const wanted = (): string[] => requesters.filter((signer) => !isCancelling(signer));
      const nothingWanted = (): boolean =>
        isCancelling() || (saved.source === 'api' && wanted().length === 0);
      const existingPin = async (): Promise<ExistingPin> => {
        const record = await deps.cluster.get(cid);
        if (record === undefined) return { kind: 'none' };
        if (!deps.quota.hasPin(cid)) {
          if (writtenByRestore(record, saved)) return { kind: 'unrecorded', record };
          if (record.meta.unconfirmed === true || deps.unfinished.isTracked(cid)) {
            return { kind: 'unrecorded', record: { cid, meta: {} } };
          }
        }
        const present = record.meta.signers ?? [];
        return wanted().every((signer) => present.includes(signer))
          ? { kind: 'settled' }
          : { kind: 'partial', record, joinable: await isJoinable(record) };
      };
      /** 取消恢復嘗試已寫入、未入帳的 pin；呼叫時持有記錄變更權。 */
      const discardUnrecorded = async (absent: DmcaRestoreAttempt): Promise<DmcaRestoreAttempt> => {
        // 互斥保留不計用量、不做容量判定；持有期間一般 /pin 與 reconcile 對同一 CID 回 in-flight。
        // 取消成功才是終態；取消失敗時維持恢復中，下一次嘗試重新判定。
        const hold = deps.quota.holdCid(cid);
        if (!hold.allowed) return { kind: 'retry', reason: 'quota-rejected', error: hold.reason };
        try {
          await unpinIfPinned(deps.cluster, cid);
          deps.quota.recordUnpin(cid);
          return absent;
        } catch (error) {
          return { kind: 'retry', reason: 'pin-cancel-failed', error };
        } finally {
          deps.quota.release(hold.reservationId);
        }
      };

      /**
       * 把放得下的請求者寫進 Cluster 的記錄並入帳；呼叫時持有記錄變更權。
       *
       * @param current 持有變更權後查到的記錄。
       * @param measured 本機內容的量測；undefined 表示加入帶大小與內容 CID、已入帳的記錄，配額以記錄的
       *   大小檢查，和 /pin 加入請求者相同。
       */
      const place = async (
        current: Exclude<ExistingPin, { readonly kind: 'settled' }>,
        measured: CompleteDagMeasurement | undefined,
      ): Promise<DmcaRestoreAttempt> => {
        const existing = current.kind === 'none' ? undefined : current.record;
        const present = existing?.meta.signers ?? [];
        const proposal =
          measured === undefined
            ? { cid, logicalSizeBytes: existing!.meta.logicalSizeBytes!, physicalSizeBytes: 0 }
            : {
                cid,
                logicalSizeBytes: measured.logicalDagBytes,
                physicalSizeBytes: dagPhysicalSizeBytes(measured.blocks),
                blocks: measured.blocks,
              };
        const content = measured?.work?.content;
        const measuredMeta = {
          logicalSizeBytes: proposal.logicalSizeBytes,
          ...(content === undefined ? {} : { content }),
        };

        // 個人配額逐一檢查，放不下的留待之後；全域容量、配額帳不可用與進行中的保留由 reserve 判定。
        const placed: string[] = [];
        const waiting: string[] = [];
        for (const signer of wanted()) {
          if (current.kind === 'partial' && present.includes(signer)) continue;
          const { reason } = deps.quota.admit({ ...proposal, signers: [signer] });
          (reason === 'signer-pins' || reason === 'signer-size' ? waiting : placed).push(signer);
        }
        const left = waiting.length === 0 ? {} : { waiting };
        if (current.kind === 'partial' && placed.length === 0) {
          return { kind: 'restored', outcome: 'already-pinned', ...left };
        }
        const holders = new Set([
          ...present.filter((signer) => !waiting.includes(signer)),
          ...placed,
        ]);
        const signers = [
          ...(saved.signers ?? []).filter((signer) => holders.delete(signer)),
          ...holders,
        ];
        if (signers.length === 0 && saved.source === 'api') {
          return { kind: 'retry', reason: 'quota-rejected', error: '請求者的個人配額都放不下' };
        }
        const reservation = deps.quota.reserve({ ...proposal, signers: placed });
        if (!reservation.allowed) {
          return { kind: 'retry', reason: 'quota-rejected', error: reservation.reason };
        }
        const { reservationId } = reservation;
        try {
          const meta = withSigners({ ...saved, ...existing?.meta, ...measuredMeta }, signers);
          delete meta.unconfirmed;
          const record = { cid, meta };
          try {
            // 不讀內容就加入的記錄，Cluster 已回報 pin 完成；其餘在入帳前確認。
            if (measured === undefined) await deps.cluster.pin(cid, meta);
            else {
              await writeConfirmedPin(deps, record, measured.blocks, {
                hadRecord: current.kind === 'partial',
              });
            }
          } catch (error) {
            await settleFailedPin(deps, cid, current.kind === 'partial');
            return { kind: 'retry', reason: 'pin-failed', error };
          }
          // 確認完成後、入帳前再查一次：其他案件在這段期間開始下架，或作品進入治理黑名單、轉為退役時
          // 取消這次 pin、不入帳。複查與入帳之間沒有 await，複查之後才開始的下架會看到入帳的記錄並自行
          // 取消。併入既有記錄時由那件下架或 reconcile 的清理取消整筆，這裡只讓配額帳與記錄一致。
          if (isBlocked()) {
            if (current.kind === 'partial') deps.quota.updateRecord(record);
            else await cancelRestoredPin(cid);
            return { kind: 'retry', reason: 'blocked-by-other-notice' };
          }
          try {
            if (measured === undefined) deps.quota.updateRecord(record);
            else deps.quota.commit(reservationId, record, measured.blocks);
          } catch (error) {
            if (current.kind !== 'partial') await cancelRestoredPin(cid);
            return { kind: 'retry', reason: 'pin-failed', error };
          }
          return { kind: 'restored', outcome: 'repinned', ...left };
        } finally {
          deps.quota.release(reservationId);
        }
      };

      /**
       * 持有記錄變更權，依 Cluster 當下的記錄處理一次。
       *
       * @param result 本機內容的量測結果；還沒量測時省略。
       * @returns 這次嘗試的結果；要先量測本機內容時為 undefined。
       */
      const attempt = async (
        result?: DagMeasurementResult,
      ): Promise<DmcaRestoreAttempt | undefined> => {
        const unlock = await deps.quota.lockCid(cid);
        try {
          // 取消在持有記錄變更權時登記，這裡看到的取消都已從 Cluster 的記錄移除請求者；取得變更權之後
          // 才開始的取消會看到這次寫入的記錄。
          if (nothingWanted()) return { kind: 'cancelling' };
          let current: ExistingPin;
          try {
            current = await existingPin();
          } catch (error) {
            return { kind: 'retry', reason: 'pin-record-check-failed', error };
          }
          if (current.kind === 'settled') return { kind: 'restored', outcome: 'already-pinned' };
          if (current.kind === 'partial' && current.joinable) {
            return await place(current, undefined);
          }
          if (result === undefined) return undefined;
          if (result.kind === 'complete') return await place(current, result.measurement);
          // 本機沒有完整、合格的內容。記錄缺少配額檢查要用的資料時，請求者留待之後再放回。
          if (current.kind === 'partial') {
            const present = current.record.meta.signers ?? [];
            return {
              kind: 'restored',
              outcome: 'already-pinned',
              waiting: wanted().filter((signer) => !present.includes(signer)),
              waitingReason: 'pin-record-incomplete',
            };
          }
          const absent: DmcaRestoreAttempt =
            result.kind === 'absent'
              ? { kind: 'absent', outcome: 'not-found-locally', detail: result.cid }
              : {
                  kind: 'absent',
                  outcome: 'invalid-content',
                  detail: `${result.reason}: ${result.cid}`,
                };
          return current.kind === 'none' ? absent : await discardUnrecorded(absent);
        } finally {
          unlock();
        }
      };

      if (nothingWanted()) return { kind: 'cancelling' };
      let initial: ExistingPin;
      try {
        initial = await existingPin();
      } catch (error) {
        return { kind: 'retry', reason: 'pin-record-check-failed', error };
      }
      if (initial.kind === 'settled') return { kind: 'restored', outcome: 'already-pinned' };
      if (initial.kind === 'partial' && initial.joinable) {
        const joined = await attempt();
        if (joined !== undefined) return joined;
      }
      let result: DagMeasurementResult;
      try {
        result = await measureCompleteDag({ root: cid, kubo: deps.kubo });
      } catch (error) {
        return { kind: 'retry', reason: 'content-check-failed', error };
      }
      // 進行中的 /pin 會寫入記錄：這次不取消、不判定為不在本機，也不等它結束，下一次嘗試依它寫入的記錄處理。
      if (result.kind !== 'complete' && deps.quota.hasReservation(cid)) {
        return { kind: 'retry', reason: 'quota-rejected', error: 'in-flight' };
      }
      return (await attempt(result))!;
    },
  };
}
