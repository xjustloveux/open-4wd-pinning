/**
 * 同步中標記：節點以簽章鏈信任某一代檢查點為起點時寫入，內容是起點那一代的本體 CID；第一次以
 * 全量重算採納新的檢查點成功後清除。標記跨重啟保留，只供標示，不影響業務讀寫。
 *
 * 存在檢查點 control storage 的獨立鍵（每條鏈一個），不屬於 control envelope，寫入與清除都不改
 * 檢查點庫的 revision。control storage 沒有刪除操作，清除是把值改寫成固定的清除記號。
 */
import type { CID } from '@open4wd/interfaces';
import type { ChainId } from './chain-identity';
import { isCanonicalContentCid } from './checkpoint-chain';
import type { CheckpointStorage } from './checkpoint-store';

/** 同步中標記在 checkpoint control storage 的鍵前綴；完整鍵為 `<前綴>:<chainId>`。 */
export const LEDGER_CHECKPOINT_SYNC_MARKER_KEY_PREFIX = '__ledger_checkpoint_sync_marker_v1__';

/** 標記內容損毀錯誤的固定代碼。 */
export const LEDGER_CHECKPOINT_SYNC_MARKER_CORRUPT = 'ledger-checkpoint-sync-marker-corrupt';

/** 儲存的標記既不是合格的檢查點 CID 也不是清除記號時拋出；讀取不自動覆寫。 */
export class LedgerCheckpointSyncMarkerCorruptError extends Error {
  /** 固定代碼，見 {@link LEDGER_CHECKPOINT_SYNC_MARKER_CORRUPT}。 */
  readonly code = LEDGER_CHECKPOINT_SYNC_MARKER_CORRUPT;

  constructor() {
    super('ledger checkpoint sync marker is corrupt');
    this.name = 'LedgerCheckpointSyncMarkerCorruptError';
  }
}

/** 一條鏈的同步中標記。 */
export interface CheckpointSyncMarkerStore {
  /**
   * 讀取標記：起點那一代的本體 CID；沒有標記或已清除時回 null。
   *
   * @throws LedgerCheckpointSyncMarkerCorruptError 儲存的內容損毀。
   */
  read(): Promise<CID | null>;
  /** 寫入標記，覆寫既有的值。base 不是 canonical 的內容 CID 時拋 TypeError、不寫入。 */
  set(base: CID): Promise<void>;
  /** 清除標記；沒有標記或已清除時不寫入。可以蓋掉損毀的內容。 */
  clear(): Promise<void>;
}

// 清除記號：單一 0x00。CID 字串以 'b' 開頭，不會與它相同。
const CLEARED = 0x00;

function isCleared(bytes: Uint8Array): boolean {
  return bytes.byteLength === 1 && bytes[0] === CLEARED;
}

/**
 * 建立一條鏈的同步中標記。
 *
 * @param options.storage 該鏈的 checkpoint control storage（只用到讀與寫）。
 * @param options.chainId 該鏈的 chainId（鍵的一部分）。
 */
export function createCheckpointSyncMarkerStore(options: {
  readonly storage: Pick<CheckpointStorage, 'get' | 'put'>;
  readonly chainId: ChainId;
}): CheckpointSyncMarkerStore {
  const { storage } = options;
  const key = `${LEDGER_CHECKPOINT_SYNC_MARKER_KEY_PREFIX}:${options.chainId}`;
  return {
    read: async () => {
      const bytes = await storage.get(key);
      if (bytes === undefined || isCleared(bytes)) return null;
      let value: string;
      try {
        value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new LedgerCheckpointSyncMarkerCorruptError();
      }
      if (!isCanonicalContentCid(value)) throw new LedgerCheckpointSyncMarkerCorruptError();
      return value;
    },
    set: async (base) => {
      if (!isCanonicalContentCid(base))
        throw new TypeError('checkpoint sync marker base must be a canonical content CID');
      await storage.put(key, new TextEncoder().encode(base));
    },
    clear: async () => {
      const bytes = await storage.get(key);
      if (bytes === undefined || isCleared(bytes)) return;
      await storage.put(key, new Uint8Array([CLEARED]));
    },
  };
}
