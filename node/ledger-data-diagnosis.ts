/**
 * 資料目錄與設定的帳本是否相符的判定，以及兩種啟動失敗的判定。判定另一條帳本的各函式只讀取
 * 資料目錄，不建立、不改動任何檔案，也不開啟 LevelDB；{@link isLevelDirectoryLocked} 會實際開啟
 * 並關閉一個既有的 LevelDB 一次。
 *
 * - 資料目錄留有另一條帳本的條目：條目儲存裡有一筆條目，它記載的帳本位址是合法位址而且不是設定
 *   的帳本位址。讀不出來或位址不合法的條目不算。
 *   開帳本之前的判定（{@link findOtherLedgerBeforeOpen}）以檢查點庫的目錄為線索決定要不要檢視
 *   條目：每條帳本的檢查點庫各占 `checkpoints/<chainId>` 一個目錄，資料目錄的檢查點庫只有設定的
 *   這條帳本時不檢視條目——正常重新啟動只多一次列目錄；其餘情形（設定的帳本還沒有檢查點庫，或
 *   留有其他帳本的檢查點庫）逐筆檢視全部條目。
 *   需要檢視條目而條目儲存開不起來、列舉失敗，條目儲存與檢查點庫的路徑存在但不是目錄、讀不到
 *   路徑狀態，或 `checkpoints` 列不出內容時，開帳本之前的判定下不了結論，以
 *   {@link LedgerDataUndeterminedError} 指出檢視不完的子目錄；服務在建立任何儲存之前結束。
 * - 資料目錄被另一個行程占用：datastore 的 LevelDB 鎖由另一個行程持有。
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import * as dagCbor from '@ipld/dag-cbor';
import { ClassicLevel } from 'classic-level';
import { chainIdFromLedgerAddress, type ChainId } from '../core';
import { checkpointStorageDirectory, UNBOUND_CHECKPOINT_DIRECTORY } from './checkpoint-storage';
import { directoryExists } from './directory-exists';
import { createEntryBlockstore, entryBlockstoreDirectory } from './stores';

/** 資料目錄被另一個行程占用時的固定代碼。 */
export const LEDGER_DATA_DIR_IN_USE = 'ledger-data-dir-in-use';
/** 資料目錄留有另一條帳本的條目時的固定代碼。 */
export const LEDGER_DATA_OTHER_CHAIN = 'ledger-data-other-chain';

/** 資料目錄被另一個行程占用。 */
export class LedgerDataDirInUseError extends Error {
  /** 固定代碼。 */
  readonly code = LEDGER_DATA_DIR_IN_USE;
  constructor(
    /** 被占用的資料目錄。 */
    readonly dataDir: string,
    options?: ErrorOptions,
  ) {
    super(
      `${LEDGER_DATA_DIR_IN_USE}：資料目錄 ${dataDir} 被另一個行程占用；同一個資料目錄同時只能由一個服務或維運指令使用`,
      options,
    );
    this.name = 'LedgerDataDirInUseError';
  }
}

/** 開帳本之前無法判定資料目錄屬於哪一條帳本時的固定代碼。 */
export const LEDGER_DATA_UNDETERMINED = 'ledger-data-undetermined';

/** 判定時檢視的資料目錄子目錄。 */
export type LedgerDataPart = 'checkpoints' | 'entry-blocks';

/** 各子目錄在訊息裡的稱呼。 */
export const LEDGER_DATA_PART_LABELS: Readonly<Record<LedgerDataPart, string>> = {
  checkpoints: '檢查點庫（資料目錄的 checkpoints）',
  'entry-blocks': '條目儲存（資料目錄的 entry-blocks）',
};

/** 開帳本之前檢視檢查點庫的目錄或條目儲存而檢視做不完；檢視時的失敗放在 cause。 */
export class LedgerDataUndeterminedError extends Error {
  /** 固定代碼。 */
  readonly code = LEDGER_DATA_UNDETERMINED;
  constructor(
    /** 無法判定的資料目錄。 */
    readonly dataDir: string,
    /** 檢視不完的子目錄。 */
    readonly unreadable: LedgerDataPart,
    /** 檢視時收到的錯誤。 */
    cause: unknown,
  ) {
    super(
      `${LEDGER_DATA_UNDETERMINED}：無法判定資料目錄 ${dataDir} 屬於哪一條帳本，${LEDGER_DATA_PART_LABELS[unreadable]}檢視不完（${
        cause instanceof Error ? cause.message : String(cause)
      }）`,
      { cause },
    );
    this.name = 'LedgerDataUndeterminedError';
  }
}

/** 資料目錄留有另一條帳本的條目。開啟帳本失敗後才判定時，開啟時的失敗放在 cause。 */
export class LedgerDataOtherChainError extends Error {
  /** 固定代碼。 */
  readonly code = LEDGER_DATA_OTHER_CHAIN;
  constructor(
    /** 設定的帳本位址。 */
    readonly ledgerAddress: string,
    /** 本機條目記載的帳本位址。 */
    readonly foundAddress: string,
    options?: ErrorOptions,
  ) {
    super(
      `${LEDGER_DATA_OTHER_CHAIN}：資料目錄留有另一條帳本（${foundAddress}）的條目，設定的帳本是 ${ledgerAddress}`,
      options,
    );
    this.name = 'LedgerDataOtherChainError';
  }

  /**
   * 判定是否在建立任何儲存之前完成。true 時這次啟動沒有寫入資料目錄；false 表示判定發生在開啟
   * 帳本失敗之後（原始失敗在 cause），那時資料目錄的儲存已經開啟過。
   */
  get detectedBeforeOpen(): boolean {
    return this.cause === undefined;
  }
}

/**
 * 判斷一個 LevelDB 開啟失敗是不是因為鎖由另一個行程持有。
 *
 * @param error 開啟 LevelDB 時收到的錯誤。
 * @returns 失敗原因是鎖被占用時為 true。
 */
export function isLevelLockedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { cause?: { code?: unknown } }).cause?.code === 'LEVEL_LOCKED'
  );
}

/**
 * 判斷一個既有 Level 目錄的鎖是否由另一個行程持有。會實際開啟並關閉該 LevelDB 一次。
 *
 * @param path Level 目錄。
 * @returns 目錄存在而且鎖被占用時為 true；目錄不存在、開得起來或以其他原因失敗時為 false。
 */
export async function isLevelDirectoryLocked(path: string): Promise<boolean> {
  if (!(await directoryExists(path).catch(() => false))) return false;
  const database = new ClassicLevel(path);
  try {
    await database.open();
  } catch (error) {
    return isLevelLockedError(error);
  }
  await database.close();
  return false;
}

/**
 * 列出資料目錄裡不屬於指定帳本的檢查點庫目錄。
 *
 * @param dataDir 服務的資料目錄。
 * @param chainId 設定的帳本 chainId。
 * @returns 其他帳本的檢查點庫目錄名（即它們的 chainId），依名稱排序；位址尚未得知時的暫存目錄
 *   不算。資料目錄沒有檢查點庫時為空陣列。
 * @throws `checkpoints` 存在而列不出內容時原樣拋出。
 */
export async function otherLedgerCheckpointDirectories(
  dataDir: string,
  chainId: ChainId,
): Promise<string[]> {
  let names: string[];
  try {
    names = (await readdir(join(dataDir, 'checkpoints'), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names.filter((name) => name !== chainId && name !== UNBOUND_CHECKPOINT_DIRECTORY).sort();
}

function ledgerAddressOfEntry(bytes: Uint8Array): string | null {
  let decoded: unknown;
  try {
    decoded = dagCbor.decode(bytes);
  } catch {
    return null;
  }
  const id =
    typeof decoded === 'object' && decoded !== null ? (decoded as { id?: unknown }).id : undefined;
  if (typeof id !== 'string') return null;
  try {
    chainIdFromLedgerAddress(id);
  } catch {
    return null;
  }
  return id;
}

/**
 * 在資料目錄的條目儲存裡找一筆屬於另一條帳本的條目；逐筆檢視全部條目，找到即停。
 *
 * @param dataDir 服務的資料目錄。
 * @param ledgerAddress 設定的帳本位址。
 * @returns 找到時回該條目記載的帳本位址；條目儲存不存在或沒有這種條目時回 null。
 * @throws 條目儲存的路徑存在但不是目錄、讀不到路徑狀態、開不起來或列舉失敗時原樣拋出。
 */
export async function findEntryOfOtherLedger(
  dataDir: string,
  ledgerAddress: string,
): Promise<string | null> {
  if (!(await directoryExists(entryBlockstoreDirectory(dataDir)))) return null;
  const entries = createEntryBlockstore(dataDir);
  await entries.open();
  try {
    for await (const { bytes } of entries.getAll()) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of bytes) chunks.push(chunk);
      const address = ledgerAddressOfEntry(
        chunks.length === 1 ? chunks[0]! : new Uint8Array(Buffer.concat(chunks)),
      );
      if (address !== null && address !== ledgerAddress) return address;
    }
    return null;
  } finally {
    await entries.close();
  }
}

/**
 * 開帳本之前判定資料目錄是否留有另一條帳本的條目。只讀取，不建立任何目錄或檔案。
 *
 * @param dataDir 服務的資料目錄。
 * @param ledgerAddress 設定的帳本位址。
 * @returns 留有另一條帳本的條目時回該條目記載的帳本位址。資料目錄的檢查點庫只有設定的這條帳本
 *   時不檢視條目，回 null；沒有這種條目時回 null。
 * @throws LedgerDataUndeterminedError 檢查點庫、其上層 `checkpoints` 或條目儲存的路徑存在但不是目錄、
 *   讀不到路徑狀態，`checkpoints` 列不出內容，或條目儲存開不起來、列舉失敗時。
 */
export async function findOtherLedgerBeforeOpen(
  dataDir: string,
  ledgerAddress: string,
): Promise<string | null> {
  try {
    if (await hasOnlyOwnCheckpointStore(dataDir, chainIdFromLedgerAddress(ledgerAddress)))
      return null;
  } catch (error) {
    throw new LedgerDataUndeterminedError(dataDir, 'checkpoints', error);
  }
  try {
    return await findEntryOfOtherLedger(dataDir, ledgerAddress);
  } catch (error) {
    throw new LedgerDataUndeterminedError(dataDir, 'entry-blocks', error);
  }
}

/** 資料目錄有設定的帳本的檢查點庫，而且沒有其他帳本的檢查點庫。 */
async function hasOnlyOwnCheckpointStore(dataDir: string, chainId: ChainId): Promise<boolean> {
  const checkpointsRoot = join(dataDir, 'checkpoints');
  // 先確認檢查點庫的上層本身：它是檔案時，各平台對其下路徑回報的錯誤碼不同（ENOTDIR 或
  // ENOENT），在這裡直接以「存在但不是目錄」拋出，判定結果不隨平台而異。
  return (
    (await directoryExists(checkpointsRoot)) &&
    (await directoryExists(checkpointStorageDirectory(checkpointsRoot, chainId))) &&
    (await otherLedgerCheckpointDirectories(dataDir, chainId)).length === 0
  );
}
