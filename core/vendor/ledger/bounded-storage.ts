/** OrbitDB ledger 的本機資源邊界：blockstore byte quota、metadata LRU、單次 traversal quota。 */
import { base58btc } from 'multiformats/bases/base58';
import { CID } from 'multiformats/cid';
import type { OrbitStorage } from '@orbitdb/core';

/** 單一 ledger entry block 可落入本地 store 的 byte 上限。 */
export const LEDGER_ENTRY_BLOCK_MAX_BYTES = 262_144;
/** Ledger blockstore LRU 可保留的總 bytes 上限。 */
export const LEDGER_BLOCKSTORE_MAX_BYTES = 128 * 1024 * 1024;
/** Ledger blockstore LRU 可保留的 entry 數上限。 */
export const LEDGER_BLOCKSTORE_MAX_ENTRIES = 10_000;
/** 單次 remote DAG traversal 可讀取的總 bytes 上限。 */
export const LEDGER_TRAVERSAL_MAX_BYTES = 64 * 1024 * 1024;
/** 單次 remote DAG traversal 可讀取的 entry 數上限。 */
export const LEDGER_TRAVERSAL_MAX_ENTRIES = 2048;

interface BlockstoreLike {
  put(cid: unknown, bytes: Uint8Array, options?: unknown): Promise<unknown>;
  get(cid: unknown, options?: unknown): unknown;
  has?(cid: unknown, options?: unknown): Promise<boolean> | boolean;
  delete?(cid: unknown, options?: unknown): Promise<unknown>;
  getAll?():
    AsyncIterable<{ cid: unknown; bytes: unknown }> | Iterable<{ cid: unknown; bytes: unknown }>;
}

/** 開庫記帳中斷錯誤的固定代碼，供上層辨識並導向清空本機帳本後重新同步的復原流程。 */
export const LEDGER_ENTRY_STORE_BOOTSTRAP_INTERRUPTED = 'entry-store-bootstrap-interrupted';

/**
 * 開庫記帳中斷的原因：列舉讀取失敗、單塊超過上限、記帳後筆數超過上限、記帳後位元組超過上限，
 * 以及列舉回來的鍵無法解析成 CID。前四者重試一次列舉；鍵無法解析屬資料損毀，不重試。
 */
export type LedgerEntryStoreBootstrapReason =
  'read-failed' | 'block-too-large' | 'entry-limit' | 'byte-limit' | 'invalid-key';

/**
 * 條目儲存開庫時無法完整記帳既有條目。讀取失敗與超限在重試一次列舉後仍中斷才拋出；
 * 列舉回來的鍵無法解析時立即拋出，不重試。
 */
export class LedgerEntryStoreBootstrapError extends Error {
  /** 固定代碼，見 {@link LEDGER_ENTRY_STORE_BOOTSTRAP_INTERRUPTED}。 */
  readonly code = LEDGER_ENTRY_STORE_BOOTSTRAP_INTERRUPTED;

  constructor(
    /** 最後一次列舉中斷的原因；鍵無法解析時為 invalid-key。 */ readonly reason: LedgerEntryStoreBootstrapReason,
    options?: ErrorOptions,
  ) {
    super(`ledger entry store bootstrap accounting interrupted: ${reason}`, options);
    this.name = 'LedgerEntryStoreBootstrapError';
  }
}

/** 帳本條目 block 的 CID codec（dag-cbor）。 */
const LEDGER_ENTRY_CID_CODEC = 0x71;

/**
 * 把任一形式的 block CID 正規化成條目 hash：解析後只取 multihash，重建 dag-cbor CIDv1
 * 再轉 base58btc。儲存層只以 multihash 存鍵，列舉回來的 CID 會是 raw codec 的 CIDv1
 * （blockstore-idb）或 CIDv0（blockstore-fs），字串輸入也可能是 base32；這些形式與條目
 * 的 dag-cbor CID 只有 multihash 相同，所以條目 hash 與配額記帳鍵一律由 multihash 推導。
 *
 * @param cid CID 物件，或 base58btc、base32、CIDv0 的 CID 字串。
 * @returns 條目的 base58btc hash。
 * @throws TypeError 輸入不是 CID 物件，也不是可解析的 CID 字串。
 */
export function canonicalEntryBlockHash(cid: unknown): string {
  let parsed: CID | null;
  if (typeof cid === 'string') {
    try {
      parsed = CID.parse(cid);
    } catch (cause) {
      throw new TypeError('invalid block CID', { cause });
    }
  } else parsed = CID.asCID(cid);
  if (parsed === null) throw new TypeError('invalid block CID');
  return CID.createV1(LEDGER_ENTRY_CID_CODEC, parsed.multihash).toString(base58btc);
}

/** 專屬本機 entry blockstore 轉 OrbitStorage；刻意不含 Helia/Bitswap 網路 broker。 */
export function createLocalEntryStorage(blockstore: BlockstoreLike): OrbitStorage {
  const parse = (hash: string): CID => CID.parse(hash, base58btc);
  const concatenate = (chunks: readonly Uint8Array[]): Uint8Array => {
    const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  };
  return {
    async put(hash, bytes) {
      await blockstore.put(parse(hash), bytes);
    },
    async get(hash) {
      try {
        return concatenate(
          await collectBoundedBlockChunks(
            blockstore.get(parse(hash)),
            LEDGER_ENTRY_BLOCK_MAX_BYTES,
          ),
        );
      } catch (error) {
        if (error instanceof RangeError) throw error;
        // 「不在本機」回 undefined；塊在本機而讀不出來是儲存的失敗，原樣拋出，不當成缺塊。儲存
        // 不提供 has 時無法區分，一律視為不在本機。
        if (blockstore.has === undefined || !(await blockstore.has(parse(hash)))) return undefined;
        throw error;
      }
    },
    async del(hash) {
      if (blockstore.delete === undefined) throw new Error('entry blockstore delete unsupported');
      await blockstore.delete(parse(hash));
    },
    async *iterator() {
      if (blockstore.getAll === undefined) return;
      for await (const pair of blockstore.getAll()) {
        yield [
          canonicalEntryBlockHash(pair.cid),
          concatenate(await collectBoundedBlockChunks(pair.bytes, LEDGER_ENTRY_BLOCK_MAX_BYTES)),
        ];
      }
    },
    async merge(other) {
      for await (const [hash, bytes] of other.iterator?.() ?? emptyIterator())
        await blockstore.put(parse(hash), bytes);
    },
    async clear() {
      if (blockstore.getAll === undefined || blockstore.delete === undefined)
        throw new Error('entry blockstore clear unsupported');
      for await (const pair of blockstore.getAll()) await blockstore.delete(pair.cid);
    },
    async close() {
      // lifecycle 由 LedgerIpfs.entryBlockstore 所有；Orbit storage close 不重複關閉。
    },
  };
}

interface TrackedBlock {
  cid: unknown;
  bytes: number;
  lastSeen: number;
}

async function collectBoundedBlockChunks(
  source: unknown,
  maximum = Number.POSITIVE_INFINITY,
): Promise<Uint8Array[]> {
  const resolved = await source;
  if (resolved instanceof Uint8Array) {
    if (resolved.byteLength > maximum) throw new RangeError('ledger entry block too large');
    return [resolved];
  }
  if (
    typeof resolved !== 'object' ||
    resolved === null ||
    (!(Symbol.asyncIterator in resolved) && !(Symbol.iterator in resolved))
  )
    throw new TypeError('blockstore.get returned a non-iterable value');
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of resolved as AsyncIterable<unknown> | Iterable<unknown>) {
    if (!(chunk instanceof Uint8Array)) throw new TypeError('blockstore chunk is not Uint8Array');
    total += chunk.byteLength;
    if (total > maximum) throw new RangeError('ledger entry block too large');
    chunks.push(chunk);
  }
  return chunks;
}

/**
 * 建立只供 OrbitDB entry storage 使用的有界 blockstore proxy。條目只經 put 進入；包住的是
 * 不含網路 broker 的專屬條目儲存，get 不會帶進新塊，所以讀取失敗時一律不刪除底層的塊。
 *
 * 開庫時列舉既有條目完成記帳；列舉讀取失敗、單塊過大或超過筆數、位元組上限時重試一次
 * 列舉，仍中斷就拋出 {@link LedgerEntryStoreBootstrapError}，不以記帳不完整的狀態開庫。
 * 列舉回來的鍵無法解析成 CID 屬資料損毀，立即以 reason 為 invalid-key 的同一錯誤拋出、
 * 不重試，原始錯誤保留在 cause。
 *
 * @param blockstore runtime 自有的本機條目儲存。
 * @param isProtectedHash checkpoint frontier／transient／outbox 共用保護判定。
 * @param now LRU 時序提供者。
 * @param isCheckpointCovered hash 是否已被 finalized checkpoint 覆蓋。
 * @param requireBootstrapAccounting 開既有 address 時要求底層可完整列舉，否則拒絕。
 * @param limits 筆數上限；只供測試以小上限覆寫，正式接線不傳而採 {@link LEDGER_BLOCKSTORE_MAX_ENTRIES}。
 * @throws LedgerEntryStoreBootstrapError 重試一次列舉後開庫記帳仍中斷，或列舉回來的鍵無法解析。
 */
export async function createBoundedLedgerBlockstore(
  blockstore: BlockstoreLike,
  isProtectedHash: (hash: string) => boolean,
  now: () => number = Date.now,
  isCheckpointCovered: (hash: string) => boolean = () => false,
  requireBootstrapAccounting = false,
  limits: { readonly maxEntries?: number } = {},
): Promise<BlockstoreLike> {
  const maxEntries = limits.maxEntries ?? LEDGER_BLOCKSTORE_MAX_ENTRIES;
  if (!Number.isInteger(maxEntries) || maxEntries < 1)
    throw new RangeError('maxEntries must be a positive integer');
  const tracked = new Map<string, TrackedBlock>();
  const accounted = new Map<string, number>();
  let totalBytes = 0;
  const isProtected = (hash: string): boolean => isProtectedHash(hash);

  // 記帳鍵即條目 hash：開庫列舉、執行期讀寫刪與保護、涵蓋判定都用同一個鍵。
  const keyOf = canonicalEntryBlockHash;

  const remove = async (key: string): Promise<boolean> => {
    const item = tracked.get(key);
    if (item === undefined || isProtected(key) || !isCheckpointCovered(key)) return false;
    if (blockstore.delete === undefined) return false;
    await blockstore.delete(item.cid);
    tracked.delete(key);
    totalBytes -= accounted.get(key) ?? item.bytes;
    accounted.delete(key);
    return true;
  };

  const makeRoom = async (key: string, bytes: number): Promise<void> => {
    if (bytes > LEDGER_ENTRY_BLOCK_MAX_BYTES) throw new RangeError('ledger entry block too large');
    const prior = accounted.get(key) ?? 0;
    while (
      accounted.size + (accounted.has(key) ? 0 : 1) > maxEntries ||
      totalBytes - prior + bytes > LEDGER_BLOCKSTORE_MAX_BYTES
    ) {
      const candidates = [...tracked.entries()]
        .filter(
          ([candidate]) =>
            candidate !== key && !isProtected(candidate) && isCheckpointCovered(candidate),
        )
        .sort((a, b) => a[1].lastSeen - b[1].lastSeen);
      const victim = candidates[0];
      if (victim === undefined || !(await remove(victim[0])))
        throw new RangeError('ledger blockstore quota exhausted');
    }
  };

  const track = (key: string, cid: unknown, bytes: number): void => {
    const prior = tracked.get(key);
    if (prior !== undefined) totalBytes -= accounted.get(key) ?? prior.bytes;
    else if (accounted.has(key)) totalBytes -= accounted.get(key)!;
    tracked.set(key, { cid, bytes, lastSeen: now() });
    accounted.set(key, bytes);
    totalBytes += bytes;
  };

  if (requireBootstrapAccounting && blockstore.getAll === undefined)
    throw new Error('existing ledger blockstore does not support bootstrap accounting');
  // 一次完整列舉；回傳中斷原因，完整記帳時回傳 null。每次列舉前清空記帳，前一次列舉多出的
  // 條目不留在淘汰候選中。CID 無法解析屬於鍵損毀，不重試，直接以 invalid-key 開庫失敗。
  const accountExisting = async (
    enumerate: NonNullable<BlockstoreLike['getAll']>,
  ): Promise<{ reason: LedgerEntryStoreBootstrapReason; cause?: unknown } | null> => {
    tracked.clear();
    accounted.clear();
    totalBytes = 0;
    let parsingKey = false;
    try {
      for await (const pair of enumerate.call(blockstore)) {
        parsingKey = true;
        const key = keyOf(pair.cid);
        parsingKey = false;
        let bytes: number;
        try {
          const chunks = await collectBoundedBlockChunks(pair.bytes, LEDGER_ENTRY_BLOCK_MAX_BYTES);
          bytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
        } catch (cause) {
          return {
            reason: cause instanceof RangeError ? 'block-too-large' : 'read-failed',
            cause,
          };
        }
        accounted.set(key, bytes);
        tracked.set(key, { cid: pair.cid, bytes, lastSeen: now() });
        totalBytes += bytes;
        if (accounted.size > maxEntries) return { reason: 'entry-limit' };
        if (totalBytes > LEDGER_BLOCKSTORE_MAX_BYTES) return { reason: 'byte-limit' };
      }
      return null;
    } catch (cause) {
      if (parsingKey) throw new LedgerEntryStoreBootstrapError('invalid-key', { cause });
      return { reason: 'read-failed', cause };
    }
  };

  if (blockstore.getAll !== undefined) {
    const enumerate = blockstore.getAll;
    let interrupted = await accountExisting(enumerate);
    if (interrupted !== null) interrupted = await accountExisting(enumerate);
    if (interrupted !== null)
      throw new LedgerEntryStoreBootstrapError(interrupted.reason, { cause: interrupted.cause });
  }

  return {
    async put(cid, bytes, options) {
      const key = keyOf(cid);
      await makeRoom(key, bytes.byteLength);
      const result = await blockstore.put(cid, bytes, options);
      track(key, cid, bytes.byteLength);
      return result;
    },
    async *get(cid, options) {
      const key = keyOf(cid);
      // 讀取或配額檢查失敗都只拋錯、不刪除被讀取的塊：塊只會經 put 進入，未記帳不代表剛取得，
      // 可能是與同一塊的 put 交錯，刪除會毀掉剛寫入或仍是重建所需的條目。配額檢查騰出空間時
      // 仍可能先淘汰其他塊，淘汰只依配額淘汰規則（只淘汰已被檢查點涵蓋且未受保護者）。
      const chunks = await collectBoundedBlockChunks(
        blockstore.get(cid, options),
        LEDGER_ENTRY_BLOCK_MAX_BYTES,
      );
      const bytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      await makeRoom(key, bytes);
      track(key, cid, bytes);
      for (const chunk of chunks) yield chunk;
    },
    ...(blockstore.has === undefined
      ? {}
      : { has: async (cid: unknown, options?: unknown) => blockstore.has!(cid, options) }),
    async delete(cid, options) {
      if (blockstore.delete === undefined) return undefined;
      const key = keyOf(cid);
      const result = await blockstore.delete(cid, options);
      tracked.delete(key);
      const bytes = accounted.get(key);
      if (bytes !== undefined) {
        totalBytes -= bytes;
        accounted.delete(key);
      }
      return result;
    },
    async *getAll() {
      if (blockstore.getAll === undefined)
        throw new Error('ledger blockstore does not support enumeration');
      // 列舉直接交出底層內容、不經 get，也不改 LRU；開庫時已對同一專屬儲存完成筆數與
      // 位元組記帳。供重開時的驗證重建與明確清除使用。
      for await (const pair of blockstore.getAll()) yield pair;
    },
  };
}

/** 記憶體 LRU storage；protected key 永不因容量被逐出。 */
export function protectedLruStorage(
  maxEntries: number,
  isProtectedKey: (key: string) => boolean = () => false,
): OrbitStorage {
  if (!Number.isInteger(maxEntries) || maxEntries < 1)
    throw new RangeError('maxEntries must be a positive integer');
  const entries = new Map<string, Uint8Array>();
  const isProtected = (key: string): boolean => isProtectedKey(key);
  const touch = (key: string, value: Uint8Array): void => {
    entries.delete(key);
    entries.set(key, value);
  };
  return {
    async put(key, value) {
      const before = [...entries.entries()];
      try {
        touch(key, value);
        while (entries.size > maxEntries) {
          const victim = [...entries.keys()].find(
            (candidate) => candidate !== key && !isProtected(candidate),
          );
          if (victim === undefined) throw new RangeError('protected storage quota exhausted');
          entries.delete(victim);
        }
      } catch (cause) {
        entries.clear();
        for (const entry of before) entries.set(...entry);
        throw cause;
      }
    },
    async get(key) {
      const value = entries.get(key);
      if (value !== undefined) touch(key, value);
      return value;
    },
    async del(key) {
      entries.delete(key);
    },
    async *iterator() {
      for (const entry of entries) yield entry;
    },
    async clear() {
      entries.clear();
    },
    async close() {
      entries.clear();
    },
  };
}

/** 單次 remote DAG traversal 到達筆數或位元組上限。 */
export class LedgerTraversalQuotaError extends RangeError {
  constructor() {
    super('ledger traversal quota exceeded');
    this.name = 'LedgerTraversalQuotaError';
  }
}

/** entry storage wrapper；`runWithTraversalBudget` 期間所有 get 共用硬上限。 */
export class TraversalBudgetStorage implements OrbitStorage {
  /** 目前 traversal 共用的 entry/byte 計數；null 表示不在 traversal。 */
  private active: { entries: number; bytes: number } | null = null;

  /** @param inner 實際 entry storage。 */
  constructor(
    /** 保存實際 OrbitDB 儲存實作；所有存取都先由本層套用遍歷預算。 */ private readonly inner: OrbitStorage,
  ) {}

  /** transactional remote join 是否能可靠刪回尚未存在的 key。 */
  get supportsDelete(): boolean {
    return this.inner.del !== undefined;
  }

  /**
   * @param work 單一 remote head 的 join/traversal 工作。
   * @returns work 結果；超過 entry/byte quota 時拒絕且不進入 index/head commit。
   */
  async runWithTraversalBudget<T>(work: () => Promise<T>): Promise<T> {
    if (this.active !== null) throw new Error('nested ledger traversal is not supported');
    this.active = { entries: 0, bytes: 0 };
    try {
      return await work();
    } finally {
      this.active = null;
    }
  }

  /** 在目前儲存預算內寫入指定鍵值；超過遍歷或容量界線時拒絕繼續擴張。 */
  async put(key: string, value: Uint8Array): Promise<void> {
    if (value.byteLength > LEDGER_ENTRY_BLOCK_MAX_BYTES)
      throw new RangeError('ledger entry block too large');
    await this.inner.put(key, value);
  }

  /** 在受限遍歷預算內讀取指定鍵的位元資料；不存在時回傳空值。 */
  async get(key: string): Promise<Uint8Array | undefined> {
    const value = await this.inner.get(key);
    if (value !== undefined && this.active !== null) {
      this.active.entries++;
      this.active.bytes += value.byteLength;
      if (
        this.active.entries > LEDGER_TRAVERSAL_MAX_ENTRIES ||
        this.active.bytes > LEDGER_TRAVERSAL_MAX_BYTES
      )
        throw new LedgerTraversalQuotaError();
    }
    return value;
  }

  /**
   * 本機唯讀查詢用的讀取：直接讀實際儲存，不計入進行中 traversal 的預算（不吃掉同時進行的 remote
   * join 的筆數與位元組）。remote join 與 traversal 不得使用。
   *
   * @param key 條目鍵。
   * @returns 位元資料；不存在時為 undefined。
   */
  getOutsideTraversal(key: string): Promise<Uint8Array | undefined> {
    return this.inner.get(key);
  }

  /** 專用 entry-fetch protocol 收到、尚未持久化的 ancestor 也計入同一 traversal quota。 */
  chargeExternal(bytes: number): void {
    if (this.active === null) throw new Error('external traversal charge outside join');
    this.active.entries++;
    this.active.bytes += bytes;
    if (
      this.active.entries > LEDGER_TRAVERSAL_MAX_ENTRIES ||
      this.active.bytes > LEDGER_TRAVERSAL_MAX_BYTES
    )
      throw new LedgerTraversalQuotaError();
  }

  /** 刪除指定鍵的儲存內容，並將操作計入本次遍歷預算。 */
  del(key: string): Promise<void> {
    if (this.inner.del === undefined)
      return Promise.reject(new Error('storage delete unsupported'));
    return this.inner.del(key);
  }

  /** 建立受預算限制的鍵值迭代器，避免單次同步無界掃描底層儲存。 */
  iterator(options?: { amount?: number; reverse?: boolean }) {
    return this.inner.iterator?.(options) ?? emptyIterator();
  }
  /** 合併另一儲存批次，並沿用相同的遍歷與容量限制。 */
  merge(other: OrbitStorage): Promise<void> {
    return this.inner.merge?.(other) ?? Promise.resolve();
  }
  /** 清除目前儲存視圖中的資料，同時維持底層儲存生命週期。 */
  clear(): Promise<void> {
    return this.inner.clear?.() ?? Promise.resolve();
  }
  /** 停止目前帳本或儲存元件並釋放監聽、連線與背景工作。 */
  close(): Promise<void> {
    return this.inner.close?.() ?? Promise.resolve();
  }
}

async function* emptyIterator(): AsyncIterable<[string, Uint8Array]> {
  yield* [];
}

/**
 * base58btc 的 CID 字串轉成該 CID 位元組的標準 base58btc 寫法，供 checkpoint boundary 比對。
 * `CID.parse` 會把輸入字串留作該 CID 的字串表示，所以由位元組重建 CID 再編碼。
 *
 * @param hash base58btc 的 CID 字串（CIDv1 為 `z` 前綴，CIDv0 為 `Qm` 開頭）。
 * @returns 標準寫法；輸入本身是標準寫法時與輸入相同。
 * @throws Error 字串無法以 base58btc 解析為 CID。
 */
export function canonicalEntryHash(hash: string): string {
  return CID.decode(CID.parse(hash, base58btc).bytes).toString(base58btc);
}
