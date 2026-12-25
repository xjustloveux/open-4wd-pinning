/**
 * 檢查點採納後的 reconcile：把帳本 derive 出的最新狀態鏡射到 IPFS Cluster 的 pin 集合。
 *
 * 自動 pin 四類內容（檢查點本體／derived state／治理 signer set／各 cold partition，
 * metadata 為 `{ source: 'auto', logicalSizeBytes }`——source:'auto' 使 checkpoint 自動 pin
 * 不佔用任何 signer 的個人配額；global 用量由完整 DAG block 引用索引計算，logicalSizeBytes 是
 * 完整 DAG 逐塊實量去重後的總和，同一個 root 重試幾次都相同）。這個 CID 已有請求者時一併保留在
 * metadata；掃描 cluster 現有的服務自動 cold partition pin，對沒有任何 partition 引用的舊 CID（quarter
 * 隨時間合併／裁剪）解除系統自動保存：沒有請求者時 unpin，有請求者時把記錄換成只由請求者保存；另外
 * 掃 retired UGC 與
 * 治理黑名單，把「目前真的還 pin 著」的那些一併 unpin——只在 cluster 目前的 pin 快照裡
 * 找得到才會真的呼叫 unpin，避免對從沒 pin 過的 CID 送出無意義的請求。
 *
 * DMCA 下架以內容 CID 判定。自動 pin 清單裡在下架期間的 CID 不 pin，記進 report.skipped（不算警告，
 * 不使這一代未完成）；清理階段把 Cluster 現況中保存下架期間內容的 pin 補進案卷後取消（補進失敗時不
 * 取消並記警告），並把配額帳裡 Cluster 已沒有的這類 pin 移除。Cluster 對不在 pinset 的 CID 回應的
 * unpin 視為已取消。
 *
 * 配額帳不可用時 reconcile 照常執行：每一筆新的 pin 在搬運內容之前就被擋下並記為警告，unpin
 * 與清理照常進行。
 *
 * 每一筆 pin／unpin 各自獨立 try/catch：單筆失敗只記進 report.warnings，不會讓整個
 * reconcile 中途拋錯。cold partition 的清理以 cluster 現況為準，因此單筆 unpin 失敗後
 * 不會因前一份 checkpoint 推進而遺失；回報裡有警告的一代由排程器對同一代重試
 * （見 `checkpoint-reconciler.ts`），下一次採納時也會再次嘗試。
 */
import type { BlockAccess, DerivedState, LedgerCheckpoint } from '../core';
import {
  dagPhysicalSizeBytes,
  type ClusterClient,
  type KuboClient,
  pinContentOf,
  type PinMeta,
  type PinRecord,
  type QuotaAdmission,
  type QuotaBlockMeasurement,
  type QuotaReservation,
  unpinIfPinned,
  withSigners,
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

/** 記錄一筆因 DMCA 下架期間而沒有 pin 的自動 pin 內容，供診斷。 */
export interface ReconcileSkip {
  readonly cid: string;
  readonly category: string;
  readonly reason: 'dmca-takedown';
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
        const meta = autoPinMeta(category, logicalDagBytes, await ctx.cluster.get(cid));
        await ctx.cluster.pin(cid, meta);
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

/** 取消一筆 pin 並同步配額帳；`confirm` 有值時先等它，結果為 false 時不取消，拋出時記為警告。 */
async function unpinOne(
  ctx: ReconcileCtx,
  cid: string,
  report: ReconcileReport,
  confirm?: () => Promise<boolean>,
): Promise<void> {
  try {
    // confirm 會等案卷的佇列，持有案卷佇列的流程可能在等這個 CID 的變更權，所以先等完 confirm。
    if (confirm !== undefined && !(await confirm())) return;
    await withCidLock(ctx, cid, async () => {
      await unpinIfPinned(ctx.cluster, cid);
      ctx.quota.recordUnpin(cid);
    });
    report.unpinned.push(cid);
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
        await ctx.cluster.pin(cid, meta);
        ctx.quota.updateRecord({ cid, meta });
        return;
      }
      await unpinIfPinned(ctx.cluster, cid);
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
  // 保留既有呼叫介面；清理權威已改為 Cluster 持久現況，不能再依賴相鄰 checkpoint diff。
  void prev;
  const report: ReconcileReport = { pinned: [], unpinned: [], skipped: [], warnings: [] };

  // pin 順序＝checkpoint→derived-state→signer-set→cold parts；每一筆先 transferDag
  // 確保 kubo 本地有完整內容，成功後才對 cluster 下 pin（見 pinOne）。
  await pinOne(ctx, cp.cid, 'checkpoint', report);
  await pinOne(ctx, cp.derived_state_cid, 'derived-state', report);
  await pinOne(ctx, cp.signer_set_cid, 'signer-set', report);
  for (const partitionCid of state.coldMatchPartitions.values()) {
    await pinOne(ctx, partitionCid, 'cold-partition', report);
  }

  // cold partition／retired／黑名單共用同一份 cluster pin 快照。清理冷分區時直接以這份
  // 持久現況比對目前 state，不再依賴僅相鄰兩份 checkpoint 的 diff；如此上輪 unpin 失敗
  // 留下的 orphan 在下輪仍然看得到。source/category 必須同時精確吻合，絕不碰 API pin、
  // 其他 auto 類別或缺少 metadata 的舊記錄。
  const currentPins: PinRecord[] = [];
  const currentlyPinned = new Set<string>();
  for await (const record of ctx.cluster.list()) {
    currentPins.push(record);
    currentlyPinned.add(record.cid);
  }

  // 同一 CID 若同時符合多個清理條件，一輪只嘗試一次；失敗留待下一次 reconcile 重試。
  const attemptedUnpins = new Set<string>();
  const unpinCurrent = async (cid: string, confirm?: () => Promise<boolean>): Promise<void> => {
    if (!currentlyPinned.has(cid) || attemptedUnpins.has(cid)) return;
    attemptedUnpins.add(cid);
    await unpinOne(ctx, cid, report, confirm);
  };

  const currentPartitionCids = new Set<string>(state.coldMatchPartitions.values());
  for (const record of currentPins) {
    if (isColdPartitionPin(record) && !currentPartitionCids.has(record.cid)) {
      if ((record.meta.signers ?? []).length === 0) attemptedUnpins.add(record.cid);
      await releaseAutoPin(ctx, record.cid, report);
    }
  }

  for (const [ugcCid, record] of state.ugc.ugcRecords) {
    if (record.retired) await unpinCurrent(ugcCid);
  }
  for (const blacklistedCid of state.moderation.blacklist) {
    await unpinCurrent(blacklistedCid);
  }
  // DMCA 下架期間的內容：Cluster 現況中保存它的 pin 補進案卷後取消；Cluster 已沒有的從配額帳移除。
  // 補進案卷的等待期間下架已解除時不取消。
  for (const record of currentPins) {
    const content = pinContentOf(record);
    if (!ctx.takedowns.isTakenDown(content)) continue;
    await unpinCurrent(record.cid, async () => {
      await ctx.beforeTakedownUnpin?.(record);
      return ctx.takedowns.isTakenDown(content);
    });
  }
  for (const content of ctx.takedowns.takenDownCids()) {
    for (const cid of ctx.quota.rootsOfContent(content)) {
      if (!currentlyPinned.has(cid)) ctx.quota.recordUnpin(cid);
    }
  }

  return report;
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

/** 拒服務名單：CID 黑名單（下架≠退役，查中即拒絕 re-pin）與 repeat-infringer（拒新 pin，
 * 不影響既有內容的自清 unpin）兩個獨立判定。 */
export class DenyList {
  constructor(private readonly deps: DenyListDeps) {}

  /** 判斷指定 CID 是否位於目前治理封鎖清單。 */
  isBlacklisted(cid: string): boolean {
    return new Set<string>(this.deps.currentState().moderation.blacklist).has(cid);
  }

  /** 判斷簽署者是否已達營運政策的重複侵權門檻。 */
  async isRepeatInfringer(signer: string): Promise<boolean> {
    const count = (await this.deps.countNotRestoredTakedowns?.(signer)) ?? 0;
    return count >= REPEAT_INFRINGER_THRESHOLD;
  }
}
