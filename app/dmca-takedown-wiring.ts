/**
 * 服務進入點裡 DMCA 下架期間內容 CID 集合的接線：決定各啟動階段的順序，並讓各階段共用同一份集合。
 *
 * - 進入點只建立一份集合，DMCA 服務、checkpoint 追蹤（reconcile）與管理 API 拿到的都是這一份。
 * - DMCA 啟用時，集合在 DMCA 預熱與巡檢、checkpoint 追蹤與 API 收件之前由案卷重建；讀不出案卷時
 *   拋出，進入點因此啟動失敗。
 * - DMCA 關閉時不重建、不巡檢，集合恆空。
 */
import { DmcaTakedownSet } from '../dmca';

/** 由案卷重建集合的 DMCA 接線。 */
export interface TakedownRebuildingDmca {
  rebuildTakedowns(): Promise<void>;
}

/** 進入點依序執行的各階段；每個階段都拿到同一份集合或以它建立的元件。 */
export interface DmcaTakedownStartup<TBuilt extends { readonly dmca?: TakedownRebuildingDmca }> {
  /** 以集合建立服務元件；DMCA 關閉時 `dmca` 為 undefined。 */
  build(takedowns: DmcaTakedownSet): TBuilt;
  /** 集合重建之後執行：DMCA 的預熱與巡檢。只在 DMCA 啟用時呼叫。 */
  startDmcaSweeps(built: TBuilt & { readonly dmca: TakedownRebuildingDmca }): Promise<void>;
  /** 啟動 checkpoint 追蹤；reconcile 讀這份集合。 */
  startCheckpointFollowers(built: TBuilt, takedowns: DmcaTakedownSet): void;
  /** 啟動管理 API；`/pin` 與 UGC 讀取讀這份集合。 */
  startApi(built: TBuilt, takedowns: DmcaTakedownSet): Promise<void>;
}

/**
 * 建立集合並依序執行：建立元件 → 由案卷重建集合（DMCA 啟用時）→ DMCA 預熱與巡檢 → checkpoint
 * 追蹤 → 管理 API。
 *
 * @param startup 各階段。
 * @returns 建立的元件與集合。
 * @throws 重建或任一階段失敗時原樣拋出，後續階段不執行。
 */
export async function startWithDmcaTakedowns<
  TBuilt extends { readonly dmca?: TakedownRebuildingDmca },
>(startup: DmcaTakedownStartup<TBuilt>): Promise<{ built: TBuilt; takedowns: DmcaTakedownSet }> {
  const takedowns = new DmcaTakedownSet();
  const built = startup.build(takedowns);
  const { dmca } = built;
  if (dmca !== undefined) {
    await dmca.rebuildTakedowns();
    await startup.startDmcaSweeps({ ...built, dmca });
  }
  startup.startCheckpointFollowers(built, takedowns);
  await startup.startApi(built, takedowns);
  return { built, takedowns };
}
