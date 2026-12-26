/**
 * 配額帳的重建——列出 Cluster 的每一筆 pin，從 Kubo 量測它們的完整 DAG，再把配額帳整本換成量得
 * 的結果。服務啟動時重建一次；帳不可用的期間，恢復動作依退避間隔重建，檢查點 reconcile 的每一次
 * 嘗試開始前也重建，任一次成功後帳轉為可用（接線見 `service-wiring.ts`）。
 *
 * 一次重建由 `beginRebuild` 到 `completeRebuild`：期間帳不可用，新 reservation 一律拒絕，所以
 * 重建進行中沒有新的 pin 入帳；期間的 unpin 由配額帳記下，完成時不被較早取得的列表加回。任一項
 * 列不出來或量不出來時放棄這一次，帳維持不可用，留待下一次。同一時間只進行一次重建，重疊的呼叫
 * 共用同一次的結果。
 *
 * 列表中帶等待確認標記的記錄不載入：標記表示這筆 pin 沒有回報過成功（見 `pinning/unfinished-pins.ts`）。
 * 重建先把它們登記並取消一次；取消不了的留待背景重試，不影響這一次重建。正在等待確認的 pin 有進行中的
 * 保留，不會被取消，通過確認時以自己的量測入帳。沒有標記的記錄通過過確認，量不出來時一律保留在
 * Cluster，這一次重建失敗。
 */
import type {
  ClusterClient,
  KuboClient,
  PinRecord,
  QuotaBlockMeasurement,
  UnfinishedPins,
} from '../pinning';
import { measureCompleteDag, type DagMeasurementResult } from '../subscriber';

/** 一次重建的結果。 */
export type QuotaRebuildResult =
  /** 帳可用。`rebuiltPins` 是這一次重建載入的 pin 筆數；帳本來就可用而沒有重建時為 null。 */
  | { readonly ok: true; readonly rebuiltPins: number | null }
  /** 重建沒有完成，帳維持不可用。 */
  | { readonly ok: false; readonly error: unknown };

/**
 * 一次重建沒有完成的原因分類：Cluster 的 pin 列表列不出來（`cluster_list`）、某筆 pin 的 DAG 有塊
 * 確定不在本機 Kubo（`dag_absent`）、內容不合格（`dag_invalid`）、Kubo 暫時讀不到（`dag_unreadable`）、
 * 換帳時配額帳拒絕量得的結果而拋錯（`quota_rejected`：區塊量測不合格，或同一個 block 量得兩種
 * 大小），或配額帳另外開始了一次重建而取代這一次（`superseded`）。
 */
export type QuotaRebuildFailureReason =
  | 'cluster_list'
  | 'dag_absent'
  | 'dag_invalid'
  | 'dag_unreadable'
  | 'quota_rejected'
  | 'superseded';

/** 一筆 pin 的完整 DAG 量不出來；訊息點名該筆 pin，`reason` 是原因分類。 */
class PinnedDagUnmeasurableError extends Error {
  constructor(
    message: string,
    readonly reason: 'dag_absent' | 'dag_invalid' | 'dag_unreadable',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PinnedDagUnmeasurableError';
  }
}

/** 重建用到的配額帳操作。 */
export interface RebuildableQuota {
  isAccountingAvailable(): boolean;
  beginRebuild(): number;
  completeRebuild(
    id: number,
    entries: Iterable<{
      readonly record: PinRecord;
      readonly blocks: readonly QuotaBlockMeasurement[];
    }>,
  ): boolean;
  abortRebuild(id: number): void;
}

/** {@link createQuotaAccounting} 的相依。 */
export interface QuotaAccountingDeps {
  readonly cluster: Pick<ClusterClient, 'list'>;
  readonly kubo: KuboClient;
  readonly quota: RebuildableQuota;
  /** 沒有完成的 pin 的登記與取消。 */
  readonly unfinished: Pick<UnfinishedPins, 'track' | 'retry'>;
  /** 每完成一次重建後呼叫一次，帶這一次載入的 pin 筆數；重疊的呼叫共用同一次，只通知一次。 */
  readonly onRebuilt?: (rebuiltPins: number) => void;
  /** 每一次重建沒有完成時呼叫一次，帶原因分類；重疊的呼叫共用同一次，只通知一次。 */
  readonly onRebuildFailed?: (reason: QuotaRebuildFailureReason) => void;
}

/** 配額帳的重建入口。 */
export interface QuotaAccounting {
  /** 重建一次，不論帳目前是否可用。 */
  rebuild(): Promise<QuotaRebuildResult>;
  /** 帳可用時直接回報可用；不可用時重建一次。 */
  ensureAvailable(): Promise<QuotaRebuildResult>;
}

/**
 * 量測一筆 pin 的完整 DAG。錯誤訊息點名該筆 pin，並區分三種量不出來的情形：有塊確定不在本機
 * Kubo、內容不合格、Kubo 暫時讀不到（原錯誤放在 `cause`）。
 *
 * @param kubo 本機 Kubo。
 * @param root pin 的根 CID。
 * @returns DAG 的各區塊量測。
 * @throws 三種情形各自的錯誤。
 */
async function measurePinnedDag(
  kubo: KuboClient,
  root: string,
): Promise<readonly QuotaBlockMeasurement[]> {
  let result: DagMeasurementResult;
  try {
    result = await measureCompleteDag({ root, kubo });
  } catch (error) {
    throw new PinnedDagUnmeasurableError(
      `pinned DAG could not be read from Kubo: ${root}`,
      'dag_unreadable',
      { cause: error },
    );
  }
  if (result.kind === 'absent') {
    throw new PinnedDagUnmeasurableError(
      `pinned DAG is incomplete in Kubo: ${root} (block not found: ${result.cid})`,
      'dag_absent',
    );
  }
  if (result.kind === 'invalid') {
    throw new PinnedDagUnmeasurableError(
      `pinned DAG content is invalid in Kubo: ${root} (${result.reason}: ${result.cid})`,
      'dag_invalid',
    );
  }
  return result.measurement.blocks;
}

/**
 * 建立配額帳的重建入口。
 *
 * @param deps Cluster、Kubo 與配額帳。
 * @returns 可重複呼叫的重建入口。
 */
export function createQuotaAccounting(deps: QuotaAccountingDeps): QuotaAccounting {
  let inFlight: Promise<QuotaRebuildResult> | null = null;

  const run = async (): Promise<QuotaRebuildResult> => {
    const id = deps.quota.beginRebuild();
    const measured: { record: PinRecord; blocks: readonly QuotaBlockMeasurement[] }[] = [];
    let reason: QuotaRebuildFailureReason = 'cluster_list';
    try {
      const records: PinRecord[] = [];
      for await (const record of deps.cluster.list()) records.push(record);
      for (const { cid, meta } of records) {
        if (meta.unconfirmed === true) deps.unfinished.track(cid);
      }
      await deps.unfinished.retry();
      for (const record of records) {
        if (record.meta.unconfirmed === true) continue;
        measured.push({ record, blocks: await measurePinnedDag(deps.kubo, record.cid) });
      }
      reason = 'quota_rejected';
      const completed = deps.quota.completeRebuild(id, measured);
      reason = 'superseded';
      if (!completed) throw new Error('quota accounting rebuild was superseded');
    } catch (error) {
      deps.quota.abortRebuild(id);
      if (error instanceof PinnedDagUnmeasurableError) reason = error.reason;
      try {
        deps.onRebuildFailed?.(reason);
      } catch {
        // 通知是旁路，不影響重建的結果。
      }
      return { ok: false, error };
    }
    try {
      deps.onRebuilt?.(measured.length);
    } catch {
      // 通知是旁路，不影響重建的結果。
    }
    return { ok: true, rebuiltPins: measured.length };
  };

  const rebuild = (): Promise<QuotaRebuildResult> => {
    inFlight ??= run().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  return {
    rebuild,
    ensureAvailable: () =>
      deps.quota.isAccountingAvailable()
        ? Promise.resolve({ ok: true, rebuiltPins: null })
        : rebuild(),
  };
}
