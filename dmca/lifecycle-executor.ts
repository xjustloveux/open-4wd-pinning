import {
  dagPhysicalSizeBytes,
  type KuboClient,
  type PinMeta,
  type PinRecord,
  type QuotaAdmission,
  type QuotaBlockMeasurement,
  type QuotaReservation,
  unpinIfPinned,
} from '../pinning';
import { measureCompleteDag, type DagMeasurementResult } from '../subscriber';
import type { DmcaExecutor } from './service';
import type { DmcaPinMetadata } from './types';

/** 提供排程 DMCA 生命週期工作所需的持久化、投遞與時鐘連接埠。 */
export interface DmcaLifecycleExecutorDeps {
  readonly cluster: {
    get(cid: string): Promise<PinRecord | undefined>;
    pin(cid: string, meta: PinMeta): Promise<void>;
    unpin(cid: string): Promise<void>;
  };
  readonly kubo: KuboClient;
  readonly quota: {
    reserve(input: QuotaAdmission): QuotaReservation;
    release(reservationId: string): void;
    commit(
      reservationId: string,
      record: PinRecord,
      blocks?: readonly QuotaBlockMeasurement[],
    ): void;
    recordUnpin(cid: string): void;
    /** 根 CID 是否已入帳。 */
    hasPin(cid: string): boolean;
  };
}

function normalizedMetadata(meta: Partial<PinMeta> | undefined): DmcaPinMetadata | undefined {
  const logicalSizeBytes = meta?.logicalSizeBytes;
  const physicalSizeBytes = meta?.physicalSizeBytes;
  if (
    meta === undefined ||
    typeof meta.category !== 'string' ||
    (meta.source !== 'api' && meta.source !== 'auto') ||
    !Number.isSafeInteger(logicalSizeBytes) ||
    (logicalSizeBytes ?? -1) < 0 ||
    !Number.isSafeInteger(physicalSizeBytes) ||
    (physicalSizeBytes ?? -1) < 0 ||
    (meta.signer !== undefined && typeof meta.signer !== 'string') ||
    (meta.source === 'api' && meta.signer === undefined)
  ) {
    return undefined;
  }
  return {
    category: meta.category,
    source: meta.source,
    ...(meta.signer === undefined ? {} : { signer: meta.signer }),
    logicalSizeBytes: logicalSizeBytes as number,
    physicalSizeBytes: physicalSizeBytes as number,
  };
}

function completeMetadata(record: PinRecord | undefined): DmcaPinMetadata | undefined {
  return normalizedMetadata(record?.meta);
}

/**
 * Cluster 的 pin 記錄是否與本案保存的 pin metadata 屬於同一筆：比對擁有者（signer）、source 與
 * category 三個欄位。
 */
function matchesSavedMetadata(record: PinRecord, saved: DmcaPinMetadata): boolean {
  const current = normalizedMetadata(record.meta);
  return (
    current !== undefined &&
    current.category === saved.category &&
    current.source === saved.source &&
    current.signer === saved.signer
  );
}

/** 建立依序處理到期反通知與恢復轉移的執行器。 */
export function createDmcaLifecycleExecutor(deps: DmcaLifecycleExecutorDeps): DmcaExecutor {
  /**
   * 取消恢復嘗試建立而不入帳的 pin（CID 被其他案件擋住，或入帳失敗），並同步配額帳。CID 不在 pinset
   * 時視為已取消；Cluster 取消失敗時記警告並照常同步配額帳。
   */
  const cancelRestoredPin = async (cid: string): Promise<void> => {
    try {
      await unpinIfPinned(deps.cluster, cid);
    } catch (error) {
      console.warn(`[dmca/lifecycle-executor] 恢復後取消未入帳的 pin 失敗：${cid}`, error);
    }
    deps.quota.recordUnpin(cid);
  };

  return {
    async uploaderPeerIdFor(cid) {
      return (await deps.cluster.get(cid))?.meta.signer;
    },
    async pinMetadataFor(cid) {
      return completeMetadata(await deps.cluster.get(cid));
    },
    async pinSourceFor(cid) {
      const source = (await deps.cluster.get(cid))?.meta.source;
      return source === 'api' || source === 'auto' ? source : undefined;
    },
    // CID 不在 pinset 時視為已取消；配額帳照常同步（未入帳的 CID 是無動作）。
    async unpin(cids) {
      for (const cid of cids) {
        await unpinIfPinned(deps.cluster, cid);
        deps.quota.recordUnpin(cid);
      }
    },
    async unpinRemaining(cids) {
      const found: string[] = [];
      for (const cid of cids) {
        if ((await deps.cluster.get(cid)) !== undefined) {
          await unpinIfPinned(deps.cluster, cid);
          found.push(cid);
        }
        deps.quota.recordUnpin(cid);
      }
      return found;
    },
    async restore(cid, pinMetadata, isBlockedByOthers) {
      const saved = normalizedMetadata(pinMetadata);
      if (saved === undefined) return { kind: 'unrestorable' };

      // Cluster 已有 pin 記錄時沿用該記錄，不覆寫擁有者與 metadata：已入帳，或屬於他人（例如解除
      // 法律阻擋後經一般 /pin 放回）時判定為已恢復、不入帳；與本案保存的 metadata 相符而未入帳時
      // （本服務的恢復嘗試留下、未入帳的 pin），往下量測並補入帳。
      const existingPin = async (): Promise<
        | { readonly kind: 'none' | 'settled' }
        | { readonly kind: 'unrecorded'; readonly record: PinRecord }
      > => {
        const existing = await deps.cluster.get(cid);
        if (existing === undefined) return { kind: 'none' };
        if (deps.quota.hasPin(cid) || !matchesSavedMetadata(existing, saved)) {
          return { kind: 'settled' };
        }
        return { kind: 'unrecorded', record: existing };
      };
      try {
        if ((await existingPin()).kind === 'settled') {
          return { kind: 'restored', outcome: 'already-pinned' };
        }
      } catch (error) {
        return { kind: 'retry', reason: 'pin-record-check-failed', error };
      }

      let result: DagMeasurementResult;
      try {
        result = await measureCompleteDag({ root: cid, kubo: deps.kubo });
      } catch (error) {
        return { kind: 'retry', reason: 'content-check-failed', error };
      }
      if (result.kind === 'absent') {
        return { kind: 'absent', outcome: 'not-found-locally', detail: result.cid };
      }
      if (result.kind === 'invalid') {
        return {
          kind: 'absent',
          outcome: 'invalid-content',
          detail: `${result.reason}: ${result.cid}`,
        };
      }
      const measured = result.measurement;

      const physicalSizeBytes = dagPhysicalSizeBytes(measured.blocks);
      const meta: PinMeta = {
        ...saved,
        logicalSizeBytes: measured.logicalDagBytes,
        physicalSizeBytes,
      };
      const reservation = deps.quota.reserve({
        cid,
        ...(saved.source === 'api' ? { signer: saved.signer } : {}),
        logicalSizeBytes: measured.logicalDagBytes,
        physicalSizeBytes,
        blocks: measured.blocks,
      });
      if (!reservation.allowed) {
        return { kind: 'retry', reason: 'quota-rejected', error: reservation.reason };
      }

      let committed = false;
      try {
        // 保留持有期間，一般 /pin 與 reconcile 對同一 CID 的保留回 in-flight，兩者不會同時 pin。
        // 量測期間其他流程完成的 pin 在這裡看到：沿用該記錄，不 pin、不入帳。
        let current: Awaited<ReturnType<typeof existingPin>>;
        try {
          current = await existingPin();
        } catch (error) {
          return { kind: 'retry', reason: 'pin-record-check-failed', error };
        }
        if (current.kind === 'settled') return { kind: 'restored', outcome: 'already-pinned' };
        let record: PinRecord;
        if (current.kind === 'unrecorded') {
          record = current.record;
        } else {
          try {
            await deps.cluster.pin(cid, meta);
          } catch (error) {
            return { kind: 'retry', reason: 'pin-failed', error };
          }
          record = { cid, meta };
        }
        // pin 完成後、入帳前再查一次：其他案件在這段期間開始下架時取消這次 pin、不入帳。
        // 複查與 commit 之間沒有 await，複查之後才開始的下架會看到入帳的記錄並自行取消。
        if (isBlockedByOthers(cid)) {
          await cancelRestoredPin(cid);
          return { kind: 'retry', reason: 'blocked-by-other-notice' };
        }
        try {
          deps.quota.commit(reservation.reservationId, record, measured.blocks);
        } catch (error) {
          await cancelRestoredPin(cid);
          return { kind: 'retry', reason: 'pin-failed', error };
        }
        committed = true;
        return { kind: 'restored', outcome: 'repinned' };
      } finally {
        if (!committed) deps.quota.release(reservation.reservationId);
      }
    },
  };
}
