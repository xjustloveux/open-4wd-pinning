/**
 * 清空本機帳本資料：條目儲存、由條目推得的中介資料，以及檢查點庫在 checkpoint control storage 的
 * 內容（control、各代本體與憑證、衝突證據、同步中標記、「已以創世為起點」紀錄、「重新啟動進行中」
 * 紀錄）。清完之後節點
 * 等同還沒有決定起點，下一次連線由對等節點以簽章鏈重新啟動。
 *
 * 不清的東西：固定 Orbit identity id、投票鎖定紀錄，以及 control storage 內任何不認得的鍵；准入
 * 事件日誌、內容塊、金鑰都不在這裡，由呼叫端決定不碰它們。事件日誌保留，所以清完重新同步之後，
 * 尚未被涵蓋的自有事件由寫入器依涵蓋依據以同一事件重新送出（見 checkpoint-rebase 檔頭）。
 *
 * 順序固定：寫「清空進行中」紀錄 → 條目 → 中介資料 → 檢查點庫（本體、憑證與衝突證據 → 同步中
 * 標記 → control → 創世紀錄）→ 移除進行中紀錄。進行中紀錄還在時開庫一律以固定代碼失敗
 * （ledger-resync-required），所以任何一步中斷都不會留下可以開起來的半套資料；每一步都是冪等的
 * 刪除，重跑一次即收斂到與一次清完相同的結果。
 *
 * 必須在使用這些儲存的線上世代完全關閉之後呼叫；本模組只以注入的儲存埠操作，不開也不關任何儲存。
 */
import {
  LEDGER_CHECKPOINT_CERTIFICATE_KEY_PREFIX,
  LEDGER_CHECKPOINT_CONTROL_KEY,
  LEDGER_CHECKPOINT_REBASE_PENDING_KEY_PREFIX,
  LEDGER_CHECKPOINT_SYNC_MARKER_KEY_PREFIX,
  LEDGER_CHECKPOINT_VOTE_LOCK_KEY_PREFIX,
  LEDGER_GENESIS_ORIGIN_KEY_PREFIX,
  LEDGER_LOCAL_RESET_PENDING_KEY_PREFIX,
  createLedgerLocalResetPendingStore,
  isCanonicalContentCid,
  type ChainId,
  type CheckpointControlResetStorage,
} from '../ledger';
import { LEDGER_ORBIT_ID_KEY_PREFIX } from './ledger-stack';

/** 清空失敗的固定代碼。 */
export const LEDGER_LOCAL_RESET_FAILED = 'ledger-local-reset-failed';

/** 清空的階段。 */
export type LedgerLocalResetStage =
  /** 寫入「清空進行中」紀錄。 */
  | 'mark'
  /** 清條目儲存。 */
  | 'entries'
  /** 清由條目推得的中介資料。 */
  | 'entry-metadata'
  /** 清檢查點庫在 control storage 的內容。 */
  | 'checkpoints'
  /** 移除「清空進行中」紀錄。 */
  | 'finish';

/**
 * 清空在某個階段失敗；原始錯誤在 cause。階段不是 mark 時「清空進行中」紀錄已寫入，之後的開庫會
 * 被擋下，重跑一次清空即可。
 */
export class LedgerLocalResetError extends Error {
  /** 固定代碼，見 {@link LEDGER_LOCAL_RESET_FAILED}。 */
  readonly code = LEDGER_LOCAL_RESET_FAILED;

  constructor(
    /** 失敗的階段。 */ readonly stage: LedgerLocalResetStage,
    options: ErrorOptions,
  ) {
    super(`local ledger reset failed at ${stage}`, options);
    this.name = 'LedgerLocalResetError';
  }
}

/** {@link resetLocalLedger} 操作的儲存。 */
export interface LedgerLocalResetPorts {
  /** 要清空的鏈。 */
  readonly chainId: ChainId;
  /** 該鏈的 checkpoint control storage（讀、寫、列舉與刪除鍵）。 */
  readonly control: Pick<CheckpointControlResetStorage, 'get' | 'put' | 'keys' | 'delete'>;
  /** 清掉條目儲存的全部條目，回傳清掉的筆數；已清空時回 0。 */
  readonly entries: { clear(): Promise<number> };
  /**
   * 清掉由條目推得的中介資料（index、heads、entry-integrity 與其中的不可信標記及「這一批條目正在
   * 寫入」紀錄）；可重複呼叫。
   */
  readonly entryMetadata: { clear(): Promise<void> };
}

/** 清空的結果。 */
export interface LedgerLocalResetReport {
  /** 這次清掉的條目數。 */
  readonly entries: number;
  /** 這次由 control storage 刪除的檢查點庫鍵數。 */
  readonly checkpointKeys: number;
  /** 依規則保留的鍵數（固定 Orbit id 與投票鎖定）。 */
  readonly preservedKeys: number;
  /** 不認得而沒有動的鍵數。 */
  readonly unknownKeys: number;
}

/** control storage 內各類鍵；要刪的幾類依數字由小到大刪，Preserved 與 Unknown 不刪。 */
const KeyClass = {
  Block: 0,
  SyncMarker: 1,
  Control: 2,
  GenesisOrigin: 3,
  Preserved: 4,
  Unknown: 5,
} as const;
type KeyClassValue = (typeof KeyClass)[keyof typeof KeyClass];

function classify(key: string, chainId: ChainId): KeyClassValue {
  if (
    key.startsWith(`${LEDGER_ORBIT_ID_KEY_PREFIX}:`) ||
    key.startsWith(`${LEDGER_CHECKPOINT_VOTE_LOCK_KEY_PREFIX}:`)
  )
    return KeyClass.Preserved;
  // 本體與衝突證據以內容 CID 為鍵；憑證以固定前綴加本體 CID 為鍵。
  if (isCanonicalContentCid(key) || key.startsWith(LEDGER_CHECKPOINT_CERTIFICATE_KEY_PREFIX))
    return KeyClass.Block;
  if (key === `${LEDGER_CHECKPOINT_SYNC_MARKER_KEY_PREFIX}:${chainId}`) return KeyClass.SyncMarker;
  if (
    key === LEDGER_CHECKPOINT_CONTROL_KEY ||
    key === `${LEDGER_CHECKPOINT_CONTROL_KEY}:${chainId}`
  )
    return KeyClass.Control;
  // 「重新啟動進行中」紀錄與創世紀錄同一類：檢查點庫清掉之後它已沒有意義，留著會讓下一次連線
  // 以為還有一次中斷的重新啟動要接續。
  if (
    key === `${LEDGER_GENESIS_ORIGIN_KEY_PREFIX}:${chainId}` ||
    key === `${LEDGER_CHECKPOINT_REBASE_PENDING_KEY_PREFIX}:${chainId}`
  )
    return KeyClass.GenesisOrigin;
  return KeyClass.Unknown;
}

/**
 * 清掉條目儲存的全部條目。
 *
 * @param store 條目 blockstore（列舉與刪除）。
 * @returns 刪除的筆數。
 * @throws 列舉或刪除失敗時原樣拋出；已刪除的不復原。
 */
export async function clearLedgerEntryBlockstore(store: {
  getAll(): AsyncIterable<{ cid: unknown }> | Iterable<{ cid: unknown }>;
  delete(cid: unknown): Promise<unknown>;
}): Promise<number> {
  // 先列完再刪：不在列舉進行中改動同一個儲存。
  const cids: unknown[] = [];
  for await (const { cid } of store.getAll()) cids.push(cid);
  for (const cid of cids) await store.delete(cid);
  return cids.length;
}

/**
 * 清空本機帳本資料。
 *
 * @param ports 要清空的鏈與它的儲存。
 * @returns 清掉與保留的數量。
 * @throws LedgerLocalResetError 某個階段失敗；重跑一次即可。
 */
export async function resetLocalLedger(
  ports: LedgerLocalResetPorts,
): Promise<LedgerLocalResetReport> {
  const { chainId, control } = ports;
  const pending = createLedgerLocalResetPendingStore({ storage: control, chainId });
  const stage = async <T>(name: LedgerLocalResetStage, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (cause) {
      throw new LedgerLocalResetError(name, { cause });
    }
  };

  await stage('mark', () => pending.set());
  const entries = await stage('entries', () => ports.entries.clear());
  await stage('entry-metadata', () => ports.entryMetadata.clear());
  const counts = await stage('checkpoints', async () => {
    const pendingKey = `${LEDGER_LOCAL_RESET_PENDING_KEY_PREFIX}:${chainId}`;
    const classified = (await control.keys())
      .filter((key) => key !== pendingKey)
      .map((key) => ({ key, kind: classify(key, chainId) }));
    const doomed = classified
      .filter(({ kind }) => kind < KeyClass.Preserved)
      .sort((left, right) => left.kind - right.kind);
    for (const { key } of doomed) await control.delete(key);
    return {
      checkpointKeys: doomed.length,
      preservedKeys: classified.filter(({ kind }) => kind === KeyClass.Preserved).length,
      unknownKeys: classified.filter(({ kind }) => kind === KeyClass.Unknown).length,
    };
  });
  await stage('finish', () => pending.clear());
  return { entries, ...counts };
}
