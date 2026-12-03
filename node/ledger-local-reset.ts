/**
 * 清空資料目錄內的本機帳本資料——條目區塊、Orbit 目錄下的 entry-integrity，以及該鏈 checkpoint
 * control storage 內的檢查點庫（control、各代本體與憑證、衝突證據、同步中標記與各種起點紀錄）。
 * 清完之後節點等同還沒有決定起點，下一次啟動向對等節點查詢並以簽章鏈啟動。
 *
 * 不碰：內容區塊、datastore、Orbit keystore、固定 Orbit identity id 與投票鎖定紀錄。
 *
 * 清空的順序與中斷後的收斂由 vendored 的清空流程負責：先寫「清空進行中」紀錄，全部清完才移除；
 * 紀錄還在時服務拒絕開庫，重跑一次即可完成。必須在服務停止後呼叫——服務執行中時 checkpoint
 * control storage 的 LevelDB 鎖讓本模組開不了它，直接失敗而不動任何資料。
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ClassicLevel } from 'classic-level';
import {
  clearLedgerEntryBlockstore,
  createCheckpointStore,
  createLedgerLocalResetPendingStore,
  resetLocalLedger,
  type ChainId,
  type LedgerLocalResetReport,
} from '../core';
import { checkpointStorageDirectory, createLevelCheckpointStorage } from './checkpoint-storage';
import { createEntryBlockstore, entryBlockstoreDirectory } from './stores';

/** 清空前讀到的本機現況；只供操作者判斷，讀不到不阻擋清空。 */
export interface LocalLedgerSnapshot {
  /** 資料目錄是否已有這條鏈的檢查點庫。 */
  readonly hasCheckpointStore: boolean;
  /** 先前的清空是否沒有完成。 */
  readonly resetPending: boolean;
  /** 目前的最新檢查點；沒有或讀不到時為 null。 */
  readonly latestCheckpoint: string | null;
  /** 檢查點庫是否讀得出來。 */
  readonly readable: boolean;
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** 清掉一個 Level 目錄的全部內容；目錄不存在時不建立。 */
async function clearLevelDirectory(path: string): Promise<void> {
  if (!(await directoryExists(path))) return;
  const database = new ClassicLevel<string, Uint8Array>(path, { valueEncoding: 'view' });
  await database.open();
  try {
    await database.clear();
  } finally {
    await database.close();
  }
}

/**
 * 讀出某條鏈在資料目錄內的現況，不改動任何資料；資料目錄還沒有這條鏈時不建立儲存。
 *
 * @param dataDir 服務的資料目錄。
 * @param chainId 帳本 chainId。
 * @returns 本機現況。
 * @throws checkpoint control storage 開不起來時（例如服務仍在執行而持有 LevelDB 鎖）。
 */
export async function readLocalLedgerSnapshot(
  dataDir: string,
  chainId: ChainId,
): Promise<LocalLedgerSnapshot> {
  const directory = checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId);
  if (!(await directoryExists(directory)))
    return {
      hasCheckpointStore: false,
      resetPending: false,
      latestCheckpoint: null,
      readable: true,
    };
  const control = await createLevelCheckpointStorage(directory);
  try {
    const resetPending = await createLedgerLocalResetPendingStore({
      storage: control,
      chainId,
    }).read();
    try {
      const store = await createCheckpointStore({ storage: control, chainId });
      const latest = await store.getEvictionBoundary();
      return {
        hasCheckpointStore: true,
        resetPending,
        latestCheckpoint: latest?.cid ?? null,
        readable: true,
      };
    } catch {
      return { hasCheckpointStore: true, resetPending, latestCheckpoint: null, readable: false };
    }
  } finally {
    await control.close?.();
  }
}

/**
 * 清空某條鏈在資料目錄內的本機帳本資料。
 *
 * @param dataDir 服務的資料目錄。
 * @param chainId 帳本 chainId。
 * @returns 清掉與保留的數量。
 * @throws LedgerLocalResetError 某個階段失敗；「清空進行中」紀錄留著，重跑一次即可。checkpoint
 *   control storage 開不起來時原樣拋出，此時沒有動任何資料。
 */
export async function resetNodeLedgerData(
  dataDir: string,
  chainId: ChainId,
): Promise<LedgerLocalResetReport> {
  const control = await createLevelCheckpointStorage(
    checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId),
  );
  try {
    return await resetLocalLedger({
      chainId,
      control,
      entries: {
        clear: async () => {
          if (!(await directoryExists(entryBlockstoreDirectory(dataDir)))) return 0;
          const entries = createEntryBlockstore(dataDir);
          await entries.open();
          try {
            return await clearLedgerEntryBlockstore(entries);
          } finally {
            await entries.close();
          }
        },
      },
      entryMetadata: {
        clear: () => clearLevelDirectory(join(dataDir, 'orbitdb', 'entry-integrity')),
      },
    });
  } finally {
    await control.close?.();
  }
}
