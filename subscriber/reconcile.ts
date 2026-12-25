/**
 * 檢查點採納後的 reconcile：把帳本 derive 出的最新狀態鏡射到 IPFS Cluster 的 pin 集合。
 *
 * 自動 pin 四類內容（檢查點本體／derived state／治理 signer set／各 cold partition，
 * metadata 為 `{ source: 'auto', logicalSizeBytes }`——source:'auto' 使 checkpoint 自動 pin
 * 不佔用任何 signer 的個人配額；global 用量由完整 DAG block 引用索引計算，logicalSizeBytes 是
 * 完整 DAG 逐塊實量去重後的總和，同一個 root 重試幾次都相同）。這個 CID 已有請求者時一併保留在
 * metadata；掃描 cluster 現有的服務自動 cold partition pin，對沒有任何 partition 引用的舊 CID（quarter
 * 隨時間合併／裁剪）解除系統自動保存：沒有請求者時 unpin，有請求者時把記錄換成只由請求者保存。
 *
 * 順序：先取消退役作品、治理黑名單與 DMCA 下架期間內容的 pin，再逐筆自動 pin，最後解除舊的冷分區。
 * 自動 pin 逐筆等待確認，取消不受這些等待延後。取消只針對 Cluster 目前的 pin 快照或配額帳裡有的 CID；
 * 取消回錯誤時配額帳依 Cluster 當下的記錄更新，帳目還在的留待下一輪。這一輪的帳本狀態列出候選，
 * 取得該 CID 的記錄變更權之後再以呼叫當下的狀態決定是否取消。`/pin` 與 DMCA 恢復讀同一份當下的狀態，
 * 也在持有變更權時入帳，所以取消退役之後重新保存成功的作品不會被這一輪取消。
 *
 * DMCA 下架以內容 CID 判定。自動 pin 清單裡在下架期間或治理黑名單上的 CID 不 pin，記進 report.skipped
 * （不算警告，不使這一代未完成）；Cluster 現況中保存下架期間內容的 pin 補進案卷後取消（補進失敗時不
 * 取消並記警告），配額帳裡 Cluster 已沒有的這類 pin 移除。Cluster 對不在 pinset 的 CID 回應的 unpin
 * 視為已取消。
 *
 * 每一筆 pin 在 Cluster 回報已 pin、區塊逐塊確認都在本機之後才入帳（見 `pin-confirmation.ts`）；沒有
 * 通過時取消這次新建的 pin、保留寫入前已有的記錄，並記為警告。取消失敗的登記到 `unfinished`，由背景
 * 取消。
 *
 * 配額帳不可用時 reconcile 照常執行：每一筆新的 pin 在搬運內容之前就被擋下並記為警告，unpin
 * 與清理照常進行。
 *
 * 每一筆 pin／unpin 各自獨立 try/catch：單筆失敗只記進 report.warnings，不會讓整個
 * reconcile 中途拋錯。cold partition 的清理以 cluster 現況為準，因此單筆 unpin 失敗後
 * 不會因前一份 checkpoint 推進而遺失；回報裡有警告的一代由排程器對同一代重試
 * （見 `checkpoint-reconciler.ts`），下一次採納時也會再次嘗試。
 */
import type { BlockAccess, CID, DerivedState, LedgerCheckpoint } from '../core';
import {
  confirmedRecordOf,
  dagPhysicalSizeBytes,
  type ClusterClient,
  type KuboClient,
  pinContentOf,
  type PinMeta,
  type PinRecord,
  type QuotaAdmission,
  type QuotaBlockMeasurement,
  type QuotaReservation,
  settleFailedPin,
  syncRecordAccounting,
  type UnfinishedPinSink,
  unpinIfPinned,
  withSigners,
  writeConfirmedPin,
} from '../pinning';
import { transferDag } from './dag-transfer';

/**
 * LedgerCheckpoint 本體是內容定址的 dag-cbor block，不含自己的 CID（CID 是外部對它的
 * canonical bytes 編碼＋雜湊算出來的，不可能把結果嵌回被雜湊的內容裡）。reconcile 的
 * 呼叫端（檢查點採納流程）拿到已解碼的 checkpoint 物件時，本來就同時持有它的 CID
 * （例如 checkpointStore.getLatest() 回傳 `{ cid, checkpoint }`），故以此形態傳入，
 * reconcile 不需要重做一次「canonical CBOR 編碼＋雜湊」才能知道自己在 pin 什麼。
 */
export type AdoptedCheckpoint = LedgerCheckpoint & { readonly cid: string };

/** 提供檢查點同步所需的 Cluster、Kubo、區塊與配額連接埠。 */
export interface ReconcileCtx {
  readonly cluster: ClusterClient & Required<Pick<ClusterClient, 'get'>>;
  readonly kubo: KuboClient;
  readonly blocks: Pick<BlockAccess, 'get'>;
  readonly quota: {
    isAccountingAvailable(): boolean;
    reserve(input: QuotaAdmission): QuotaReservation;
    release(reservationId: string): void;
    commit(
      reservationId: string,
      record: PinRecord,
      blocks?: readonly QuotaBlockMeasurement[],
    ): void;
    hasPin(cid: string): boolean;
    recordUnpin(cid: string): void;
    updateRecord(record: PinRecord): void;
    lockCid(cid: string): Promise<() => void>;
    /** 已入帳、保存指定內容 CID 的全部根 CID。 */
    rootsOfContent(content: string): string[];
  };
  /** DMCA 下架期間的內容 CID。 */
  readonly takedowns: {
    isTakenDown(content: string): boolean;
    takenDownCids(): Iterable<string>;
  };
  /**
   * 呼叫當下的退役與治理黑名單查詢；與管理 API 的 `/pin` 和 DMCA 恢復讀同一份帳本狀態。這一輪採用的
   * 狀態只用來列出要檢查的 CID，是否取消由取消當下的查詢決定。
   */
  readonly denyList: {
    isRetired(cid: string): boolean;
    isBlacklisted(cid: string): boolean;
  };
  /** 取消失敗、留待背景取消的 pin 登記到這裡。 */
  readonly unfinished: UnfinishedPinSink;
  /**
   * 取消一筆內容在 DMCA 下架期間的 pin 之前以列表中的記錄呼叫，由對方讀取 Cluster 當下的記錄補進案卷；
   * 拋出時這一輪不取消它，記為警告。DMCA 關閉時省略。
   */
  readonly beforeTakedownUnpin?: (record: PinRecord) => Promise<void>;
}

/** 記錄單一 pin 或 unpin 失敗，供後續診斷與重試。 */
export interface ReconcileWarning {
  readonly cid: string;
  readonly operation: 'pin' | 'unpin';
  readonly message: string;
}

/** 記錄一筆因 DMCA 下架期間或治理黑名單而沒有 pin 的自動 pin 內容，供診斷。 */
export interface ReconcileSkip {
  readonly cid: string;
  readonly category: string;
  readonly reason: 'dmca-takedown' | 'blacklisted';
}

/** 彙整一次檢查點同步完成、移除、略過與警告項目。 */
export interface ReconcileReport {
  readonly pinned: string[];
  readonly unpinned: string[];
  readonly skipped: ReconcileSkip[];
  readonly warnings: ReconcileWarning[];
}

// auto pin metadata 保存完整 DAG 的 logical bytes；global physical 由 QuotaLedger 的唯一 block
// 引用索引計算。`existing` 是 Cluster 上這個 CID 的記錄，它的請求者與內容 CID 一併保留。
const autoPinMeta = (
  category: string,
  logicalSizeBytes: number,
  existing: PinRecord | undefined,
): PinMeta =>
  withSigners(
    { ...existing?.meta, category, source: 'auto', logicalSizeBytes },
    existing?.meta.signers ?? [],
  );

/** 持有一個 CID 的記錄變更權執行一段工作，結束後釋放。 */
async function withCidLock<T>(ctx: ReconcileCtx, cid: string, run: () => Promise<T>): Promise<T> {
  const unlock = await ctx.quota.lockCid(cid);
  try {
    return await run();
  } finally {
    unlock();
  }
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

async function pinOne(
  ctx: ReconcileCtx,
  cid: string,
  category: string,
  report: ReconcileReport,
): Promise<void> {
  if (ctx.takedowns.isTakenDown(cid)) {
    report.skipped.push({ cid, category, reason: 'dmca-takedown' });
    return;
  }
  if (ctx.denyList.isBlacklisted(cid)) {
    report.skipped.push({ cid, category, reason: 'blacklisted' });
    return;
  }
  try {
    // 配額帳不可用時每一筆新的 pin 都會被配額檢查拒絕：在搬運內容之前就擋下，還不能入帳的內容
    // 不放進 Kubo。
    if (!ctx.quota.isAccountingAvailable()) {
      throw new Error('quota admission rejected: accounting-unavailable');
    }
    const { logicalDagBytes, blocks } = await transferDag({
      root: cid,
      blocks: ctx.blocks,
      kubo: ctx.kubo,
    });
    const reservation = ctx.quota.reserve({
      cid,
      logicalSizeBytes: logicalDagBytes,
      physicalSizeBytes: dagPhysicalSizeBytes(blocks),
      blocks,
    });
    if (!reservation.allowed) {
      throw new Error(`quota admission rejected: ${reservation.reason}`);
    }
    let committed = false;
    try {
      await withCidLock(ctx, cid, async () => {
        const existing = confirmedRecordOf(await ctx.cluster.get(cid));
        const meta = autoPinMeta(category, logicalDagBytes, existing);
        try {
          await writeConfirmedPin(ctx, { cid, meta }, blocks, {
            hadRecord: existing !== undefined,
          });
        } catch (error) {
          await settleFailedPin(ctx, cid, existing !== undefined);
          throw error;
        }
        ctx.quota.commit(reservation.reservationId, { cid, meta }, blocks);
        committed = true;
      });
    } finally {
      if (!committed) ctx.quota.release(reservation.reservationId);
    }
    report.pinned.push(cid);
  } catch (error) {
    report.warnings.push({ cid, operation: 'pin', message: errorMessage(error) });
  }
}

/** 執行一次 Cluster 寫入；回錯誤時寫入可能已生效，讓配額帳與 Cluster 當下的記錄一致後再拋出。 */
async function syncedOnFailure(
  ctx: ReconcileCtx,
  cid: string,
  write: () => Promise<unknown>,
): Promise<void> {
  try {
    await write();
  } catch (error) {
    await syncRecordAccounting(ctx, cid);
    throw error;
  }
}

/**
 * 取消一筆 pin 並同步配額帳。
 *
 * @param isRefused 取消的理由目前是否成立。取得記錄變更權之後才查：等待期間理由消失、同一件作品重新
 *   保存成功時不取消它。
 * @param prepare 取消之前要完成的工作；拋出時不取消，記為警告。
 */
async function unpinOne(
  ctx: ReconcileCtx,
  cid: string,
  report: ReconcileReport,
  isRefused: () => boolean,
  prepare?: () => Promise<void>,
): Promise<void> {
  try {
    // prepare 會等案卷的佇列，持有案卷佇列的流程可能在等這個 CID 的變更權，所以先等完 prepare。
    await prepare?.();
    await withCidLock(ctx, cid, async () => {
      if (!isRefused()) return;
      await syncedOnFailure(ctx, cid, () => unpinIfPinned(ctx.cluster, cid));
      ctx.quota.recordUnpin(cid);
      report.unpinned.push(cid);
    });
  } catch (error) {
    report.warnings.push({ cid, operation: 'unpin', message: errorMessage(error) });
  }
}

/**
 * 解除一個冷分區 CID 的系統自動保存：沒有請求者時取消 pin，有請求者時把記錄換成 `source:'api'`、由
 * 請求者保存。以 Cluster 當下的記錄判定，記錄已不是冷分區的自動 pin 時不變更。
 */
async function releaseAutoPin(
  ctx: ReconcileCtx,
  cid: string,
  report: ReconcileReport,
): Promise<void> {
  try {
    await withCidLock(ctx, cid, async () => {
      const current = await ctx.cluster.get(cid);
      if (current === undefined || !isColdPartitionPin(current)) return;
      const signers = current.meta.signers ?? [];
      if (signers.length > 0) {
        const meta = withSigners({ ...current.meta, source: 'api' }, signers);
        await syncedOnFailure(ctx, cid, () => ctx.cluster.pin(cid, meta));
        ctx.quota.updateRecord({ cid, meta });
        return;
      }
      await syncedOnFailure(ctx, cid, () => unpinIfPinned(ctx.cluster, cid));
      ctx.quota.recordUnpin(cid);
      report.unpinned.push(cid);
    });
  } catch (error) {
    report.warnings.push({ cid, operation: 'unpin', message: errorMessage(error) });
  }
}

const isColdPartitionPin = ({ meta }: PinRecord): boolean =>
  meta.source === 'auto' && meta.category === 'cold-partition';

/** 將採納的檢查點與衍生狀態同步至供應者的 Cluster pin 集合。 */
export async function reconcileCheckpoint(
  ctx: ReconcileCtx,
  cp: AdoptedCheckpoint,
  state: DerivedState,
  prev?: DerivedState,
): Promise<ReconcileReport> {
  // 清理以 Cluster 的持久現況為準，用不到前一份狀態。
  void prev;
  const report: ReconcileReport = { pinned: [], unpinned: [], skipped: [], warnings: [] };

  // 退役、黑名單與下架的取消先做：自動 pin 逐筆等待確認，取消不受這些等待延後。Cluster 列不出來時
  // 自動 pin 照常進行，這一次嘗試以列表的錯誤結束。
  let currentPins: readonly PinRecord[];
  try {
    currentPins = await unpinRefused(ctx, state, report);
  } finally {
    // pin 順序＝checkpoint→derived-state→signer-set→cold parts；每一筆先 transferDag
    // 確保 kubo 本地有完整內容，成功後才對 cluster 下 pin（見 pinOne）。
    await pinOne(ctx, cp.cid, 'checkpoint', report);
    await pinOne(ctx, cp.derived_state_cid, 'derived-state', report);
    await pinOne(ctx, cp.signer_set_cid, 'signer-set', report);
    for (const partitionCid of state.coldMatchPartitions.values()) {
      await pinOne(ctx, partitionCid, 'cold-partition', report);
    }
  }

  // 冷分區的換代在新分區 pin 完之後：以 Cluster 的持久現況比對目前 state，上一輪沒有解除成功的分區
  // 這一輪照樣列得出來。source 與 category 都吻合的才處理，API pin、其他 auto 類別與缺少 metadata 的
  // 記錄不在內。
  const currentPartitionCids = new Set<string>(state.coldMatchPartitions.values());
  const attempted = new Set([
    ...report.unpinned,
    ...report.warnings.filter(({ operation }) => operation === 'unpin').map(({ cid }) => cid),
  ]);
  for (const record of currentPins) {
    if (
      isColdPartitionPin(record) &&
      !currentPartitionCids.has(record.cid) &&
      !attempted.has(record.cid)
    ) {
      await releaseAutoPin(ctx, record.cid, report);
    }
  }

  return report;
}

/**
 * 取消 Cluster 現況中已退役、在治理黑名單上，或內容在 DMCA 下架期間的 pin。同一 CID 符合多個條件時
 * 一輪只嘗試一次；失敗留待下一次 reconcile 重試。
 *
 * @returns 開始時列出的 Cluster 現況。
 */
async function unpinRefused(
  ctx: ReconcileCtx,
  state: DerivedState,
  report: ReconcileReport,
): Promise<readonly PinRecord[]> {
  const currentPins: PinRecord[] = [];
  for await (const record of ctx.cluster.list()) currentPins.push(record);
  const currentlyPinned = new Set(currentPins.map(({ cid }) => cid));
  const attempted = new Set<string>();
  /** Cluster 或配額帳還有這個 CID，而且這一輪沒有嘗試過取消。 */
  const isHeld = (cid: string): boolean =>
    !attempted.has(cid) && (currentlyPinned.has(cid) || ctx.quota.hasPin(cid));

  for (const [ugcCid, record] of state.ugc.ugcRecords) {
    if (!record.retired || !isHeld(ugcCid)) continue;
    if (!ctx.denyList.isRetired(ugcCid)) continue;
    attempted.add(ugcCid);
    await unpinOne(ctx, ugcCid, report, () => ctx.denyList.isRetired(ugcCid));
  }
  for (const cid of state.moderation.blacklist) {
    if (!isHeld(cid) || !ctx.denyList.isBlacklisted(cid)) continue;
    attempted.add(cid);
    await unpinOne(ctx, cid, report, () => ctx.denyList.isBlacklisted(cid));
  }
  // DMCA 下架期間的內容：Cluster 現況中保存它的 pin 補進案卷後取消；Cluster 已沒有的從配額帳移除。
  for (const record of currentPins) {
    const content = pinContentOf(record);
    if (attempted.has(record.cid) || !ctx.takedowns.isTakenDown(content)) continue;
    await unpinOne(
      ctx,
      record.cid,
      report,
      () => ctx.takedowns.isTakenDown(content),
      () => ctx.beforeTakedownUnpin?.(record) ?? Promise.resolve(),
    );
  }
  for (const content of ctx.takedowns.takenDownCids()) {
    for (const cid of ctx.quota.rootsOfContent(content)) {
      if (!currentlyPinned.has(cid)) ctx.quota.recordUnpin(cid);
    }
  }
  return currentPins;
}

/** repeat-infringer 認定門檻：同一 signer 名下未復原的下架次數達到這個數字，就視為
 * 慣犯、拒絕其後續 pin 請求（著作權安全港慣例的「三振」政策）。這是 pinning 節點自己
 * 的維運政策常數、不是治理 config，本模組獨立持有這個值，不依賴外部設定或其他模組。 */
const REPEAT_INFRINGER_THRESHOLD = 3;

/** 提供 CID 封鎖與重複侵權者判定所需的最新狀態。 */
export interface DenyListDeps {
  /** 目前的 derived state 存取器（黑名單判定唯一事實來源；通常是閉包捕捉「reconcile
   * 迴圈手上最新一份」的參照）——每次查詢都讀當下最新值，DenyList 本身不快取、不持有
   * 自己的一份拷貝，永遠與呼叫端手上的帳本狀態同步。 */
  currentState(): DerivedState;
  /** repeat-infringer 計數來源；由呼叫端注入、與判定依據（DMCA 模組）解耦——本檔刻意
   * 不 import dmca，由組裝層（app/main.ts）注入。省略＝恆回 0（DMCA_ENABLE 關閉時沒有人
   * 會被判 repeat-infringer）。 */
  countNotRestoredTakedowns?(signer: string): Promise<number>;
}

/** 拒服務名單：CID 黑名單（查中即拒絕 re-pin）、作品退役（退役期間拒絕 pin，取消退役後可再 pin）與
 * repeat-infringer（拒新 pin，不影響既有內容的自清 unpin）三個獨立判定。 */
export class DenyList {
  constructor(private readonly deps: DenyListDeps) {}

  /** 判斷指定 CID 是否位於目前治理封鎖清單。 */
  isBlacklisted(cid: string): boolean {
    return new Set<string>(this.deps.currentState().moderation.blacklist).has(cid);
  }

  /** 節點帳本目前是否記這件作品為退役；帳本沒有這件作品的紀錄時為 false。 */
  isRetired(cid: string): boolean {
    return this.deps.currentState().ugc.ugcRecords.get(cid as CID)?.retired === true;
  }

  /** 判斷簽署者是否已達營運政策的重複侵權門檻。 */
  async isRepeatInfringer(signer: string): Promise<boolean> {
    const count = (await this.deps.countNotRestoredTakedowns?.(signer)) ?? 0;
    return count >= REPEAT_INFRINGER_THRESHOLD;
  }
}
