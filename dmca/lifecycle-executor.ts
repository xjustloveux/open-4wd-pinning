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
import { measureCompleteDag } from '../subscriber';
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

/** 建立依序處理到期反通知與恢復轉移的執行器。 */
export function createDmcaLifecycleExecutor(deps: DmcaLifecycleExecutorDeps): DmcaExecutor {
  /**
   * 取消恢復剛完成、但 CID 已被其他案件擋住的 pin，並同步配額帳。CID 不在 pinset 時視為已取消；
   * Cluster 取消失敗時記警告，殘留的 pin 由擋住它的案件的下架重試與 reconcile 的清理階段取消。
   */
  const cancelRestoredPin = async (cid: string): Promise<void> => {
    try {
      await unpinIfPinned(deps.cluster, cid);
    } catch (error) {
      console.warn(`[dmca/lifecycle-executor] 恢復後取消下架期間 CID 的 pin 失敗：${cid}`, error);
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
    async hasExactBytes(cid) {
      return (await measureCompleteDag({ root: cid, kubo: deps.kubo })) !== null;
    },
    async restore(cids, pinMetadataByCid, isBlockedByOthers) {
      for (const cid of cids) {
        const saved = normalizedMetadata(pinMetadataByCid[cid]);
        if (saved === undefined) throw new Error(`DMCA restore metadata missing: ${cid}`);
        const measured = await measureCompleteDag({ root: cid, kubo: deps.kubo });
        if (measured === null) throw new Error(`DMCA restore resource missing: ${cid}`);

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
          throw new Error(`DMCA restore quota rejected: ${reservation.reason}`);
        }

        let committed = false;
        try {
          await deps.cluster.pin(cid, meta);
          // pin 完成後、入帳前再查一次：其他案件在這段期間開始下架時取消這次 pin、不入帳。
          // 複查與 commit 之間沒有 await，複查之後才開始的下架會看到入帳的記錄並自行取消。
          if (isBlockedByOthers(cid)) {
            await cancelRestoredPin(cid);
            continue;
          }
          deps.quota.commit(reservation.reservationId, { cid, meta }, measured.blocks);
          committed = true;
        } finally {
          if (!committed) deps.quota.release(reservation.reservationId);
        }
      }
    },
  };
}
