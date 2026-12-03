/**
 * 檢查點投票鎖定的本機持久紀錄：每位 signer 對每個 previous 只鎖定一個本體。
 * 每位 signer 一個 key（`__checkpoint_vote_locks_v1__:<chainId>:<signer>`），值為 canonical
 * dag-cbor 的 `{ version: 1, locks }`，locks 依 previous 排序（genesis 在前，其餘字串升冪）。
 * 所有更新都以 compareAndSwap 寫入；CAS 失敗時重讀並重新判定，因此同一儲存上的並行寫入者
 * 不會對同一 previous 鎖定兩個本體。
 */
import * as dagCbor from '@ipld/dag-cbor';
import type { CID, PeerId, Timestamp } from '@open4wd/interfaces';
import type { ChainId } from './chain-identity';
import type { CheckpointControlStorage } from './checkpoint-store';
import { isCanonicalCid, isCanonicalPeerId } from './ledger-event-schema';

/** 投票鎖定紀錄在 checkpoint control storage 的鍵前綴；完整鍵為 `<前綴>:<chainId>:<signer>`。 */
export const LEDGER_CHECKPOINT_VOTE_LOCK_KEY_PREFIX = '__checkpoint_vote_locks_v1__';
const KEY_PREFIX = LEDGER_CHECKPOINT_VOTE_LOCK_KEY_PREFIX;
const MEMORY_NAMESPACE = 'memory';
const RECORD_KEYS = ['locks', 'version'];
const LOCK_KEYS = ['checkpoint', 'lockedAt', 'previous', 'released'];
const CAS_ATTEMPTS = 8;

/** 一位 signer 對一個 previous 的鎖定。 */
export interface CheckpointVoteLock {
  /** 鎖定所屬的前一檢查點；創世為 null。 */
  readonly previousCheckpointCid: CID | null;
  /** 目前鎖定的本體 CID。 */
  readonly checkpointCid: CID;
  /** 鎖定（或改鎖）當下的時間。 */
  readonly lockedAt: Timestamp;
  /** 已人工釋放過的本體 CID，依釋放順序排列。 */
  readonly released: readonly CID[];
}

/** 鎖定請求。 */
export interface CheckpointVoteLockRequest {
  readonly previousCheckpointCid: CID | null;
  readonly checkpointCid: CID;
  readonly lockedAt: Timestamp;
}

/** 釋放請求：checkpointCid 必須是目前鎖定的本體。 */
export interface CheckpointVoteReleaseRequest {
  readonly previousCheckpointCid: CID | null;
  readonly checkpointCid: CID;
}

/** 本機投票鎖定紀錄。 */
export interface CheckpointVoteLockStore {
  /** 讀取 signer 對 previous 的鎖定；沒有則為 null。 */
  get(signer: PeerId, previousCheckpointCid: CID | null): Promise<CheckpointVoteLock | null>;
  /**
   * 鎖定本體。沒有鎖定時新增；已鎖同一本體時冪等回傳既有鎖定；目前鎖定的本體已列入
   * released 時改鎖並更新 lockedAt；其餘情形拋 CheckpointVoteLockConflictError。
   */
  lock(signer: PeerId, request: CheckpointVoteLockRequest): Promise<CheckpointVoteLock>;
  /** 把目前鎖定的本體記入 released（已記入則冪等）；沒有鎖定或本體不符時拋錯。 */
  release(signer: PeerId, request: CheckpointVoteReleaseRequest): Promise<CheckpointVoteLock>;
  /** 刪除 signer 除 keepPreviousCheckpointCid 以外的所有鎖定。 */
  prune(signer: PeerId, keepPreviousCheckpointCid: CID | null): Promise<void>;
  close?(): Promise<void>;
}

/** 已鎖定其他本體時 lock 拋出的錯誤。 */
export class CheckpointVoteLockConflictError extends Error {
  constructor(readonly existing: CheckpointVoteLock) {
    super('checkpoint vote lock is held on another checkpoint');
    this.name = 'CheckpointVoteLockConflictError';
  }
}

interface WireLock {
  previous: CID | null;
  checkpoint: CID;
  lockedAt: number;
  released: CID[];
}

interface WireRecord {
  version: 1;
  locks: WireLock[];
}

const invalidRecord = (): Error => new Error('invalid checkpoint vote lock record');

const sameKeys = (value: object, keys: readonly string[]): boolean =>
  Object.keys(value).sort().join('\0') === keys.join('\0');

const comparePrevious = (left: CID | null, right: CID | null): number => {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return left < right ? -1 : 1;
};

function isWireLock(value: unknown): value is WireLock {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (!sameKeys(value, LOCK_KEYS)) return false;
  const lock = value as Record<string, unknown>;
  return (
    (lock['previous'] === null || isCanonicalCid(lock['previous'])) &&
    isCanonicalCid(lock['checkpoint']) &&
    Number.isSafeInteger(lock['lockedAt']) &&
    Array.isArray(lock['released']) &&
    lock['released'].every((cid) => isCanonicalCid(cid)) &&
    new Set(lock['released']).size === lock['released'].length
  );
}

function encodeRecord(record: WireRecord): Uint8Array {
  const encoded = dagCbor.encode(record);
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}

function decodeRecord(bytes: Uint8Array | undefined): WireRecord {
  if (bytes === undefined) return { version: 1, locks: [] };
  let value: unknown;
  try {
    value = dagCbor.decode(bytes);
  } catch (cause) {
    throw new Error('invalid checkpoint vote lock record', { cause });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalidRecord();
  if (!sameKeys(value, RECORD_KEYS)) throw invalidRecord();
  const record = value as Record<string, unknown>;
  const locks = record['locks'];
  if (record['version'] !== 1 || !Array.isArray(locks) || !locks.every(isWireLock))
    throw invalidRecord();
  for (let index = 1; index < locks.length; index++)
    if (comparePrevious(locks[index - 1]!.previous, locks[index]!.previous) >= 0)
      throw invalidRecord();
  const decoded: WireRecord = { version: 1, locks };
  const canonical = encodeRecord(decoded);
  if (
    canonical.byteLength !== bytes.byteLength ||
    canonical.some((byte, index) => byte !== bytes[index])
  )
    throw invalidRecord();
  return decoded;
}

const toLock = (wire: WireLock): CheckpointVoteLock => ({
  previousCheckpointCid: wire.previous,
  checkpointCid: wire.checkpoint,
  lockedAt: wire.lockedAt,
  released: [...wire.released],
});

function assertSigner(signer: PeerId): void {
  if (!isCanonicalPeerId(signer)) throw new TypeError('invalid checkpoint vote lock signer');
}

function assertPrevious(previous: CID | null): void {
  if (previous !== null && !isCanonicalCid(previous))
    throw new TypeError('invalid checkpoint vote lock previous CID');
}

function assertCheckpoint(checkpointCid: CID): void {
  if (!isCanonicalCid(checkpointCid)) throw new TypeError('invalid checkpoint vote lock CID');
}

/** 單次更新的結果：next 為 null 表示不需寫入。 */
interface Mutation<T> {
  readonly next: WireRecord | null;
  readonly result: T;
}

function createVoteLockStoreOn(
  storage: CheckpointControlStorage,
  namespace: string,
): CheckpointVoteLockStore {
  const keyOf = (signer: PeerId): string => `${KEY_PREFIX}:${namespace}:${signer}`;

  const mutate = async <T>(
    signer: PeerId,
    apply: (record: WireRecord) => Mutation<T>,
  ): Promise<T> => {
    const key = keyOf(signer);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const bytes = await storage.get(key);
      const { next, result } = apply(decodeRecord(bytes));
      if (next === null) return result;
      if (await storage.compareAndSwap(key, bytes, encodeRecord(next))) return result;
    }
    throw new Error('checkpoint vote lock update did not converge');
  };

  const withLock = (record: WireRecord, lock: WireLock): WireRecord => ({
    version: 1,
    locks: [...record.locks.filter(({ previous }) => previous !== lock.previous), lock].sort(
      (left, right) => comparePrevious(left.previous, right.previous),
    ),
  });

  return {
    async get(signer, previousCheckpointCid) {
      assertSigner(signer);
      assertPrevious(previousCheckpointCid);
      const record = decodeRecord(await storage.get(keyOf(signer)));
      const found = record.locks.find(({ previous }) => previous === previousCheckpointCid);
      return found === undefined ? null : toLock(found);
    },

    async lock(signer, request) {
      assertSigner(signer);
      assertPrevious(request.previousCheckpointCid);
      assertCheckpoint(request.checkpointCid);
      if (!Number.isSafeInteger(request.lockedAt))
        throw new TypeError('invalid checkpoint vote lock time');
      return mutate(signer, (record) => {
        const current = record.locks.find(
          ({ previous }) => previous === request.previousCheckpointCid,
        );
        if (current?.checkpoint === request.checkpointCid)
          return { next: null, result: toLock(current) };
        if (current !== undefined && !current.released.includes(current.checkpoint))
          throw new CheckpointVoteLockConflictError(toLock(current));
        const lock: WireLock = {
          previous: request.previousCheckpointCid,
          checkpoint: request.checkpointCid,
          lockedAt: request.lockedAt,
          released: current === undefined ? [] : [...current.released],
        };
        return { next: withLock(record, lock), result: toLock(lock) };
      });
    },

    async release(signer, request) {
      assertSigner(signer);
      assertPrevious(request.previousCheckpointCid);
      assertCheckpoint(request.checkpointCid);
      return mutate(signer, (record) => {
        const current = record.locks.find(
          ({ previous }) => previous === request.previousCheckpointCid,
        );
        if (current === undefined || current.checkpoint !== request.checkpointCid)
          throw new Error('checkpoint vote lock is not held on that checkpoint');
        if (current.released.includes(current.checkpoint))
          return { next: null, result: toLock(current) };
        const lock: WireLock = { ...current, released: [...current.released, current.checkpoint] };
        return { next: withLock(record, lock), result: toLock(lock) };
      });
    },

    async prune(signer, keepPreviousCheckpointCid) {
      assertSigner(signer);
      assertPrevious(keepPreviousCheckpointCid);
      return mutate(signer, (record) => {
        const kept = record.locks.filter(({ previous }) => previous === keepPreviousCheckpointCid);
        if (kept.length === record.locks.length) return { next: null, result: undefined };
        return { next: { version: 1, locks: kept }, result: undefined };
      });
    },

    close: async () => storage.close?.(),
  };
}

/** 以 checkpoint 控制儲存建立鎖定紀錄；key 綁定 chainId，不同鏈互不影響。 */
export function createCheckpointVoteLockStore(options: {
  readonly storage: CheckpointControlStorage;
  readonly chainId: ChainId;
}): CheckpointVoteLockStore {
  if (typeof options.storage.compareAndSwap !== 'function')
    throw new Error('atomic checkpoint control CAS storage is required');
  return createVoteLockStoreOn(options.storage, options.chainId);
}

/** 行程內記憶體版鎖定紀錄，語意與持久版相同，重啟即遺失。 */
export function createMemoryCheckpointVoteLockStore(): CheckpointVoteLockStore {
  const map = new Map<string, Uint8Array>();
  const sameBytes = (left: Uint8Array | undefined, right: Uint8Array | undefined): boolean =>
    left === undefined || right === undefined
      ? left === right
      : left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
  return createVoteLockStoreOn(
    {
      put: async (key, value) => void map.set(key, value),
      get: async (key) => map.get(key),
      compareAndSwap: async (key, expectedValue, nextValue) => {
        if (!sameBytes(map.get(key), expectedValue)) return false;
        map.set(key, nextValue);
        return true;
      },
    },
    MEMORY_NAMESPACE,
  );
}
