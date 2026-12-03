/**
 * 「本機帳本資料要清空後重新同步才能恢復」的固定代碼。
 *
 * 這幾種失敗的共同點：本機的條目儲存或檢查點庫已不能當成可信的起點，重試或等待都不會恢復；出口是
 * 清空本機帳本資料，再由對等節點以簽章鏈重新啟動。上層以 {@link ledgerResyncRequiredCodeOf} 辨識
 * 它們，不必比對錯誤訊息。
 *
 * 另含「清空進行中」的持久紀錄：清空開始時寫入、全部清完才移除；紀錄還在時開庫一律以固定代碼
 * 失敗，所以中斷的清空不會留下可以開起來的半套資料，重跑一次清空即可收斂。
 */
import { LEDGER_ENTRY_STORE_BOOTSTRAP_INTERRUPTED } from './bounded-storage';
import type { ChainId } from './chain-identity';
import type { CheckpointStorage } from './checkpoint-store';
import { LEDGER_COVERED_CLOCK_MISMATCH } from './ledger-cut';

/** 儲存在一次寫入的回復失敗後被標記為不可信。 */
export const LEDGER_STORAGE_POISONED = 'ledger-storage-poisoned';
/** 開庫所依的檢查點邊界條目不在本機條目儲存。 */
export const LEDGER_CHECKPOINT_BOUNDARY_ENTRY_MISSING = 'checkpoint-boundary-entry-missing';
/** 先前的清空沒有完成。 */
export const LEDGER_LOCAL_RESET_INCOMPLETE = 'ledger-local-reset-incomplete';

/** 需要清空本機帳本資料後重新同步才能恢復的固定代碼。 */
export const LEDGER_RESYNC_REQUIRED_CODES = [
  LEDGER_STORAGE_POISONED,
  /** 條目儲存開庫時無法完整記帳既有條目。 */
  LEDGER_ENTRY_STORE_BOOTSTRAP_INTERRUPTED,
  LEDGER_CHECKPOINT_BOUNDARY_ENTRY_MISSING,
  /** 檢查點已涵蓋範圍內的條目時鐘不符合規則。 */
  LEDGER_COVERED_CLOCK_MISMATCH,
  LEDGER_LOCAL_RESET_INCOMPLETE,
] as const;

/** 需要清空後重新同步才能恢復的代碼。 */
export type LedgerResyncRequiredCode = (typeof LEDGER_RESYNC_REQUIRED_CODES)[number];

/** 儲存已被標記為不可信（先前一次寫入的回復失敗），或本次執行期的回復剛失敗。 */
export class LedgerStoragePoisonedError extends Error {
  /** 固定代碼，見 {@link LEDGER_STORAGE_POISONED}。 */
  readonly code = LEDGER_STORAGE_POISONED;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LedgerStoragePoisonedError';
  }
}

/** 開庫所依的檢查點邊界條目不在本機條目儲存；本機的檢查點與條目對不上。 */
export class LedgerCheckpointBoundaryEntryMissingError extends Error {
  /** 固定代碼，見 {@link LEDGER_CHECKPOINT_BOUNDARY_ENTRY_MISSING}。 */
  readonly code = LEDGER_CHECKPOINT_BOUNDARY_ENTRY_MISSING;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LedgerCheckpointBoundaryEntryMissingError';
  }
}

/** 先前的清空沒有完成；重跑一次清空後才可開庫。 */
export class LedgerLocalResetIncompleteError extends Error {
  /** 固定代碼，見 {@link LEDGER_LOCAL_RESET_INCOMPLETE}。 */
  readonly code = LEDGER_LOCAL_RESET_INCOMPLETE;

  constructor() {
    super('local ledger reset did not finish; run the reset again before opening the ledger');
    this.name = 'LedgerLocalResetIncompleteError';
  }
}

/**
 * 由錯誤與其 cause 鏈找出「需要清空後重新同步」的代碼。
 *
 * @param error 任意值。
 * @returns 找到的代碼；鏈上沒有時回 null。
 */
export function ledgerResyncRequiredCodeOf(error: unknown): LedgerResyncRequiredCode | null {
  const visited = new Set<unknown>();
  let current = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    const code = (current as { code?: unknown }).code;
    if ((LEDGER_RESYNC_REQUIRED_CODES as readonly unknown[]).includes(code))
      return code as LedgerResyncRequiredCode;
    visited.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** 「清空進行中」紀錄在 checkpoint control storage 的鍵前綴；完整鍵為 `<前綴>:<chainId>`。 */
export const LEDGER_LOCAL_RESET_PENDING_KEY_PREFIX = '__ledger_local_reset_pending_v1__';

const RESET_PENDING = 0x01;

/** 「清空進行中」紀錄使用的儲存：讀取必備；寫入與刪除只有清空程序需要。 */
export interface LedgerLocalResetPendingStorage {
  get: CheckpointStorage['get'];
  put?: CheckpointStorage['put'];
  delete?(key: string): Promise<void>;
}

/** 一條鏈的「清空進行中」紀錄。 */
export interface LedgerLocalResetPendingStore {
  /** 紀錄是否存在；鍵存在即視為進行中，不論內容。 */
  read(): Promise<boolean>;
  /**
   * 紀錄存在時拋出，否則通過；開庫前呼叫。
   *
   * @throws LedgerLocalResetIncompleteError 先前的清空沒有完成。
   */
  assertClear(): Promise<void>;
  /** 寫入紀錄；已有時不重寫。 */
  set(): Promise<void>;
  /** 移除紀錄；沒有時不做事。 */
  clear(): Promise<void>;
}

/**
 * 建立一條鏈的「清空進行中」紀錄。
 *
 * @param options.storage 該鏈的 checkpoint control storage。
 * @param options.chainId 該鏈的 chainId（鍵的一部分）。
 */
export function createLedgerLocalResetPendingStore(options: {
  readonly storage: LedgerLocalResetPendingStorage;
  readonly chainId: ChainId;
}): LedgerLocalResetPendingStore {
  const { storage } = options;
  const key = `${LEDGER_LOCAL_RESET_PENDING_KEY_PREFIX}:${options.chainId}`;
  const read = async (): Promise<boolean> => (await storage.get(key)) !== undefined;
  return {
    read,
    assertClear: async () => {
      if (await read()) throw new LedgerLocalResetIncompleteError();
    },
    set: async () => {
      if (await read()) return;
      if (storage.put === undefined)
        throw new Error('local reset pending record requires a writable storage');
      await storage.put(key, new Uint8Array([RESET_PENDING]));
    },
    clear: async () => {
      if (!(await read())) return;
      if (storage.delete === undefined)
        throw new Error('local reset pending record requires a storage that can delete keys');
      await storage.delete(key);
    },
  };
}
