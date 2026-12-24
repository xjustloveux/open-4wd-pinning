/**
 * OrbitDB 事件鏈適配層。entry 使用 traversal + block quota、remote sync 在 decode 前
 * 限制 raw head，Events join 以 checkpoint boundary 截斷並 staged commit；heads/index
 * 使用 protected LRU。custom `open4wd-ledger` access-controller 在 persistence 前驗
 * Orbit identity 與 deterministic event admission，live 時效／業務共識仍由收件與 fold
 * 守門。排序契約：retained()＝舊→新、iterator()＝新→舊，entriesAfter 反轉供 replay。
 */
import {
  ComposedStorage,
  createOrbitDB,
  Entry,
  Identities,
  IPFSBlockStorage,
  KeyStore,
  LevelStorage,
  LRUStorage,
  type OrbitDBInstance,
  type OrbitEventsDb,
  type OrbitIdentities,
  type OrbitKeyStore,
  type OrbitLogEntry,
  type OrbitStorage,
} from '@orbitdb/core';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import type { CID, LedgerAdmissionActivity, Unsubscribe } from '@open4wd/interfaces';
import { Protocol } from '@open4wd/system-constants';
import { createDeadlineSignal } from '../deadline-signal';
import type { AppliedEventKeySet } from './applied-event-keys';
import {
  LEDGER_CONTENT_BLOCK_MAX_BYTES,
  cidMatchesBytes,
  cidOfDagCborBytes,
  cidOfRawBytes,
  isCidV1,
  parseCanonicalCidString,
} from './content-cid';
import {
  ensureOpen4wdLedgerAccessControllerRegistered,
  OPEN4WD_LEDGER_ACCESS_TYPE,
  Open4wdLedgerAccessController,
} from './ledger-access-controller';
import {
  LEDGER_DATABASE_NAME,
  LEDGER_DATABASE_TYPE,
  LedgerTrustRootMismatchError,
  ledgerManifestBlocks,
  ledgerTrustRootMeta,
  ledgerTrustRootMetaMatches,
  type LedgerManifestBlocks,
  type LedgerTrustRoot,
} from './ledger-manifest';
import {
  BoundedEventsDatabase,
  type CutCommittedEntry,
  type CutStoredEntry,
  type DiscardedPulledEntries,
  type PulledLedgerEntryResult,
} from './bounded-events-database';
import {
  canonicalEntryHash,
  createBoundedLedgerBlockstore,
  createLocalEntryStorage,
  LEDGER_BLOCKSTORE_MAX_ENTRIES,
  LEDGER_ENTRY_BLOCK_MAX_BYTES,
  protectedLruStorage,
  TraversalBudgetStorage,
} from './bounded-storage';
import { LedgerEntryProtectionRegistry } from './ledger-entry-protection';
import {
  LEDGER_ADMISSION_V1,
  validateCanonicalLedgerEntryBytes,
  type LedgerAdmissionScheme,
} from './ledger-entry-admission';
import type { LedgerAdmissionOutbox } from './ledger-admission-outbox';
import type { AdmissionMiner } from './ledger-admission-miner';
import {
  LedgerAdmissionWriter,
  type LedgerAdmissionCoverageBasis,
  type LedgerAdmissionWriteOptions,
} from './ledger-admission-writer';
import {
  isCheckpointAnnouncementValue,
  isCheckpointControlEventValue,
  isReservedControlBatch,
  ledgerEventKey,
  type LedgerReservedControlAuthority,
} from './ledger-reserved-control';
import { LedgerCheckpointBoundaryEntryMissingError } from './ledger-resync-required';
import {
  LEDGER_CUT_BYTE_LIMITS,
  LedgerCoveredRangeIntegrityError,
  LedgerCut,
  LedgerCutCapacityError,
  LedgerCutViolationError,
  type LedgerCutByteLimits,
  type LedgerCutNode,
  type LedgerCutRetained,
} from './ledger-cut';

/**
 * 起始值（客戶端儲存調參、非共識；發版後依 storage estimate 動態調）。同時是檢查點切面 S 的筆數硬
 * 上限；筆數業務上限為 `Protocol.ledger.LEDGER_CUT_BUSINESS_ENTRY_LIMIT`，位元組上限見
 * {@link LEDGER_CUT_BYTE_LIMITS}（LEDGER-R-045）。
 */
export const LRU_ENTRY_LIMIT = Protocol.ledger.LEDGER_CUT_HARD_ENTRY_LIMIT;

/** 切面的筆數上限（硬上限與業務上限），與選填的位元組上限；位元組上限省略時為正式值。 */
export interface LedgerCutLimits {
  readonly hard: number;
  readonly business: number;
  readonly bytes?: LedgerCutByteLimits;
}

/** 測試用的一組上限是否合法：正整數、業務上限不大於硬上限，且都不大於正式值。 */
function isShrunkCutLimit(limits: LedgerCutByteLimits, production: LedgerCutByteLimits): boolean {
  return (
    Number.isSafeInteger(limits.hard) &&
    Number.isSafeInteger(limits.business) &&
    limits.business >= 1 &&
    limits.business <= limits.hard &&
    limits.hard <= production.hard &&
    limits.business <= production.business
  );
}

/**
 * 決定切面上限。正式開庫不傳 override，採正式值；測試傳入的值只能縮小，不能放寬任何一個上限。
 *
 * @param override 測試用的小上限。
 * @returns 生效的上限。
 * @throws RangeError override 不是正整數、業務上限大於硬上限，或任一值大於正式值。
 */
function resolveLedgerCutLimits(override: LedgerCutLimits | undefined): Required<LedgerCutLimits> {
  const production = {
    hard: LRU_ENTRY_LIMIT,
    business: Protocol.ledger.LEDGER_CUT_BUSINESS_ENTRY_LIMIT,
    bytes: LEDGER_CUT_BYTE_LIMITS,
  };
  if (override === undefined) return production;
  const { hard, business, bytes = production.bytes } = override;
  if (!isShrunkCutLimit(override, production) || !isShrunkCutLimit(bytes, production.bytes))
    throw new RangeError('invalid ledger test cut limits');
  return { hard, business, bytes };
}

/**
 * 面向 OrbitDB 的單一線上 Ledger generation Helia surface。內容 block 與 pin 狀態可由
 * shell 生命週期權威儲存支持，而 Orbit entry blockstore 一律由此 generation 擁有。
 * {@link stop} 會停止網路資源與自有 entry store，但絕不開啟或關閉借用的權威儲存。
 */
export interface LedgerIpfs {
  /** 內容定址 block surface，可能由非自有權威 adapter 支持。 */
  blockstore: {
    put(cid: unknown, bytes: Uint8Array, options?: unknown): Promise<unknown>;
    get(cid: unknown, options?: { signal?: AbortSignal }): unknown;
    /** 本機內容儲存是否有這個塊（不經網路）。 */
    has?(cid: unknown, options?: unknown): Promise<boolean>;
    delete?(cid: unknown, options?: unknown): Promise<unknown>;
  };
  /**
   * 刪除本機內容儲存中的一個塊，pin 紀錄保持不變；之後讀這個 CID 時由網路取得並寫回本機。沒有提供時
   * 以 `blockstore.delete` 刪除。
   */
  discardLocalBlock?(cid: unknown): Promise<void>;
  /**
   * generation 自有的本機 Orbit entry store；絕非 Helia／Bitswap broker 或共用內容 store，
   * 且由 generation 生命週期精確關閉一次。
   */
  entryBlockstore: {
    put(cid: unknown, bytes: Uint8Array, options?: unknown): Promise<unknown>;
    get(cid: unknown, options?: { signal?: AbortSignal }): unknown;
    has(cid: unknown, options?: unknown): Promise<boolean>;
    delete(cid: unknown, options?: unknown): Promise<unknown>;
    getAll():
      AsyncIterable<{ cid: unknown; bytes: unknown }> | Iterable<{ cid: unknown; bytes: unknown }>;
  };
  pins: {
    add(cid: unknown, options?: unknown): AsyncIterable<unknown>;
    isPinned(cid: unknown, options?: unknown): Promise<boolean>;
  };
  /** OrbitDB 使用且由 generation 擁有的網路 surface。 */
  libp2p: { peerId: unknown; services: Record<string, unknown> };
  /**
   * 停止 generation 自有網路與 entry-store 資源，且不關閉借用的內容 blockstore
   * 或 datastore 權威。
   *
   * @returns generation 清理後 settled 的 promise。
   * @throws 第一個網路或自有 entry-store 清理失敗。
   */
  stop?(): Promise<void>;
}

/** Ledger fold 可消費的 Orbit entry 最小形。 */
export interface LogEntry {
  hash: string;
  value: unknown;
  /** Ledger consensus Lamport clock；full-DAG fold 不可退化成到達順序。 */
  clock: { id: string; time: number };
  /** 因果 parents；live incremental 用來維護已 fold frontier。 */
  next?: readonly string[];
}

/** 選取 active head 所需的 hash 與 Lamport clock。 */
export interface DeterministicLogHead {
  hash: string;
  clock: { id?: string; time: number };
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.byteLength, right.byteLength);
  for (let index = 0; index < length; index++) {
    const difference = left[index]! - right[index]!;
    if (difference !== 0) return difference;
  }
  return left.byteLength - right.byteLength;
}

function compareEntryCidBytes(left: string, right: string): number {
  return compareBytes(
    MultiformatsCID.parse(canonicalEntryHash(left), base58btc).bytes,
    MultiformatsCID.parse(canonicalEntryHash(right), base58btc).bytes,
  );
}

/**
 * Ledger consensus full-DAG total order。正常 clock 與 OrbitDB LWW 一致；惡意或
 * crash-replayed same-identity/same-time fork 再以 entry CID bytes 穩定化，避免到達序分歧。
 */
export function canonicalLedgerEntryOrder(left: LogEntry, right: LogEntry): number {
  const time = left.clock.time - right.clock.time;
  if (time !== 0) return time;
  if (left.clock.id !== right.clock.id) return left.clock.id < right.clock.id ? -1 : 1;
  return compareEntryCidBytes(left.hash, right.hash);
}

/** checkpoint head-set 的 canonical serialization（與 reducer LWW 排序刻意分離）。 */
export function canonicalizeLedgerHeadCids(heads: readonly string[]): string[] {
  if (heads.length === 0) throw new RangeError('ledger head set must be non-empty');
  if (heads.length > 64) throw new RangeError('ledger head set exceeds 64');
  const canonical = heads.map(canonicalEntryHash);
  if (new Set(canonical).size !== canonical.length)
    throw new Error('ledger head set must be unique');
  return canonical.sort(compareEntryCidBytes);
}

/** 多 head active view：clock 最大；平手取 hash 字典序最小，輸入順序完全不影響。 */
export function selectDeterministicLogHead<T extends DeterministicLogHead>(
  heads: readonly T[],
): T | null {
  let selected: T | null = null;
  for (const candidate of heads) {
    if (
      selected === null ||
      candidate.clock.time > selected.clock.time ||
      (candidate.clock.time === selected.clock.time && candidate.hash < selected.hash)
    )
      selected = candidate;
  }
  return selected;
}

/** 事件鏈埠——LedgerApi 依此消費（OrbitDB 適配之外測試可注入記憶體實作） */
export interface EventLogStore {
  readonly address: string;
  /**
   * 寫入一筆、回條目 hash（＝EventId）。options 見 {@link LedgerAdmissionWriteOptions}；不支援的埠
   * （記憶體／測試）可以忽略它。
   */
  add(value: unknown, options?: LedgerAdmissionWriteOptions): Promise<string>;
  /**
   * 本機保留範圍、舊→新：以本 log 自己的淘汰邊界為起點（不含邊界條目）走到目前 heads；
   * 尚無邊界時為創世到 heads。邊界之前的條目可被本機淘汰，本埠沒有讀全部條目的專用入口。
   * entriesBetween 以空的起點呼叫、entriesAfter 不帶起點時仍等於從創世走訪：尚無邊界時可用；
   * 已有邊界後，走訪經過已被淘汰的條目就會拋錯。
   */
  retained(): Promise<LogEntry[]>;
  /** 完整 frontier，CID bytes canonical order。 */
  heads(): Promise<string[]>;
  /** Reach(untilHeads) \\ Reach(afterHeads)，依 ledger consensus total order 舊→新。 */
  entriesBetween(afterHeads: readonly string[], untilHeads: readonly string[]): Promise<LogEntry[]>;
  /**
   * 指定條目編碼後的位元組數合計（canonical bytes 的長度，由條目 CID 決定、各節點相同）；任一筆不在
   * 本機時拋出。檢查點的位元組觸發門檻依它判定（LEDGER-R-038）。
   */
  entriesByteLength(hashes: readonly string[]): Promise<number>;
  /** (afterHash, untilHash] 區段、舊→新；兩參數皆可省 */
  entriesAfter(afterHash?: string, untilHash?: string): Promise<LogEntry[]>;
  /** 決定性單一 head（多 head 併發時取 clock 最大、hash 字典序最小） */
  head(): Promise<string | null>;
  onUpdate(handler: (entry: LogEntry) => void): Unsubscribe;
  /** Admission 工作狀態；記憶體／測試埠可省略。 */
  onAdmissionActivity?(handler: (activity: LedgerAdmissionActivity) => void): Unsubscribe;
  /**
   * 設定檢查點控制事件保留類別的判定依據（LEDGER-R-110）；換錨、換簽署者名單時由帳本層重新設定，
   * null 表示撤除。未設定時沒有保留類別：切面超過業務上限後一律拒絕新條目。記憶體／測試埠可省略。
   */
  setReservedControlAuthority?(authority: LedgerReservedControlAuthority | null): void;
  /**
   * 交付准入事件日誌的涵蓋依據（{@link LedgerAdmissionCoverageBasis}）：帳本層在本機確認不再落後
   * （同步比對確認、或本執行期採納了檢查點）之後交出最新已採納檢查點狀態的去重集合與 derivedAt，
   * 之後每換上新的一代再交一次；null 表示撤除。交付後寫入器排一輪整理與重送。記憶體／測試埠可省略。
   */
  setAdmissionCoverageBasis?(basis: LedgerAdmissionCoverageBasis | null): void;
  /**
   * 訂閱未落盤的遠端定稿公告（LEDGER-R-046）：遠端送來的一批條目以切面容量為第一個不通過的檢查
   * 時，其中的 `ledger-checkpoint-certificate` 條目逐筆交給訂閱者；整批（含公告本身與同批祖先）都
   * 不落盤，也不經 onUpdate。交出的條目已通過准入、access controller、條目簽章與切面判定；公告內的憑證尚未
   * 驗證，由訂閱者負責。因其他原因被拒的條目、本機寫入的公告與其他型別的條目不交出。同一筆公告
   * 可能交出多次，去重由訂閱者負責。記憶體／測試埠可省略；沒有訂閱者時 log 的行為不變。
   */
  onUnstoredAnnouncement?(handler: (entry: LogEntry) => void): Unsubscribe;
  /** 取消 prepare/mine，或在 submitting 後停止本機 exact retry。 */
  cancelAdmissionWork?(): Promise<void>;
  /**
   * 唯讀查詢：檢查點切面內由本機 Orbit identity 寫入、且不在最新已採納檢查點涵蓋範圍內的條目數。
   * 邊界條目本身已被涵蓋，不計入；孤兒不在切面內，也不計入。切面內有條目讀不到、或 log 已關閉時
   * 拋出。記憶體／測試埠可省略。
   */
  countOwnUncoveredEntries?(): Promise<number>;
  /**
   * 唯讀查詢：上一項的自有條目中，清空或重新啟動之後無法自動以同一事件重新送出的筆數——准入事件
   * 日誌沒有紀錄最近一次提交的是它，或事件已低於推算的 fold 年齡下限。檢查點控制事件與定稿公告不
   * 計入：它們不經事件日誌，換到較新一代之後也不再有作用。失敗條件同上。記憶體／測試埠可省略。
   */
  countOwnUnrebuildableEntries?(): Promise<number>;
  /**
   * 唯讀查詢：准入事件日誌中本機寫入、還沒有結果的事件（未永久失敗，且事件鍵不在 applied 內）。
   * 沒有事件日誌的記憶體／測試埠可省略。
   */
  unsettledOwnEvents?(applied: AppliedEventKeySet): Promise<readonly unknown[]>;
  /** read-only 驗證新 boundary，回傳不含 await、不可失敗的 in-memory commit。 */
  prepareCheckpointBoundary?(heads: readonly string[]): Promise<{
    /** synchronous in-memory commit；不得 await。 */
    commit(): void;
    /** setLatest 失敗時同步還原舊 boundary/coverage。 */
    rollback(): void;
  }>;
  /** finalized checkpoint 持久化成功後推進本機 storage eviction boundary。 */
  advanceCheckpointBoundary?(heads: readonly string[]): Promise<void>;
  /** 真 Orbit runtime 的完整 teardown；測試埠可省略而只實作 close。 */
  stop?(): Promise<void>;
  close(): Promise<void>;
}

/** Current frontier 無法完整延續 previous frontier 時的重折疊訊號。 */
export class LedgerFrontierContinuityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerFrontierContinuityError';
  }
}

/**
 * 檢查點 heads 的反鏈判定（定稿前的邊界準備與簽署前的覆核共用）：從 heads 往下走訪到的條目若以
 * 某個 head 為 parent，那個 head 就是另一個 head 的祖先。每筆走訪到的條目只多做 parents 數量次
 * 集合查詢，不另外走訪。
 * @param parents 一筆走訪到的條目的 parents（與 heads 同一種 CID 字串形式）。
 * @param heads 檢查點的 heads。
 * @returns 第一個出現在 parents 裡的 head；沒有時為 null。
 */
export function frontierHeadAmongParents(
  parents: readonly string[],
  heads: ReadonlySet<string>,
): string | null {
  for (const parent of parents) if (heads.has(parent)) return parent;
  return null;
}

/**
 * Orbit adapter 與確定性 DAG fixture 共用的 production frontier traversal。
 * 每個目前 head 都必須獨立到達前一 frontier，且每個前一 head 都必須持續受到涵蓋；
 * 因此 `[A] -> [A,B]` 這類 sibling 成長不符合增量連續性，必須從 checkpoint／genesis
 * 邊界執行完整 DAG refold。
 *
 * isMember 給定時（正式 Orbit log 傳「檢查點切面 S ∪ 已涵蓋範圍」），走到不是成員的條目就以
 * {@link LedgerCutViolationError}（traversal-outside-cut）停下，不往歷史走到配額或缺塊。
 */
export async function collectLedgerEntriesBetween(
  afterHeads: readonly string[],
  untilHeads: readonly string[],
  getEntry: (hash: string) => Promise<LogEntry | undefined>,
  isMember?: (hash: string) => boolean,
): Promise<LogEntry[]> {
  const previous = afterHeads.length === 0 ? [] : canonicalizeLedgerHeadCids(afterHeads);
  const current = canonicalizeLedgerHeadCids(untilHeads);
  const previousSet = new Set(previous);
  const reachedPrevious = new Set<string>();
  const collected = new Map<string, LogEntry>();

  for (const start of current) {
    const pending = [start];
    const visited = new Set<string>();
    let reachedFromCurrent = previous.length === 0;
    while (pending.length > 0) {
      const hash = canonicalEntryHash(pending.pop()!);
      if (previousSet.has(hash)) {
        reachedPrevious.add(hash);
        reachedFromCurrent = true;
        continue;
      }
      if (visited.has(hash)) continue;
      if (isMember !== undefined && !isMember(hash))
        throw new LedgerCutViolationError('traversal-outside-cut', hash);
      // 範圍可以跨進已涵蓋、還留在本機的條目，所以上限取條目儲存的筆數配額。
      if (collected.size >= LEDGER_BLOCKSTORE_MAX_ENTRIES)
        throw new RangeError('ledger frontier traversal exceeds local limit');
      const entry = await getEntry(hash);
      if (entry === undefined) throw new Error('ledger frontier entry is unavailable');
      if (canonicalEntryHash(entry.hash) !== hash)
        throw new Error('ledger frontier lookup returned a different entry CID');
      visited.add(hash);
      collected.set(hash, entry);
      for (const parent of entry.next ?? []) pending.push(parent);
    }
    if (!reachedFromCurrent)
      throw new LedgerFrontierContinuityError(
        'current ledger head does not reach the previous frontier',
      );
  }
  if (previous.some((head) => !reachedPrevious.has(head)))
    throw new LedgerFrontierContinuityError(
      'previous ledger frontier contains an uncovered branch',
    );
  return [...collected.values()].sort(canonicalLedgerEntryOrder);
}

/** 開啟正式 Orbit event log 的網路、storage、checkpoint 與 admission 選項。 */
export interface OpenOrbitEventLogOptions {
  ipfs: LedgerIpfs;
  /** 既有 exact `/orbitdb/<CIDv1-base58btc>` 位址或明確 genesis 用新庫名。 */
  addressOrName?: string;
  /**
   * 部署的信任根：以名稱建立帳本時寫進 database manifest 的 meta；以位址開庫時，要求的位址必須等於
   * 由它算出的位址，否則在讀寫任何儲存之前以 {@link LedgerTrustRootMismatchError} 失敗。
   */
  trustRoot: LedgerTrustRoot;
  /** 單機（測試）可關同步；預設 true */
  sync?: boolean;
  /** OrbitDB 身分金鑰儲存（測試注入 MemoryStorage；預設落 directory 下 level） */
  keystoreStorage?: OrbitStorage;
  directory?: string;
  /**
   * 固定 OrbitDB identity id；同一 keystore 下同 id 會得到同一 identity。省略時由 OrbitDB
   * 每次隨機產生（`createLedgerStack` 只在動態 genesis 的暫時開庫省略；正式開庫傳入該鏈
   * checkpoint control storage 保存的 id）。空字串會被拒絕。
   */
  orbitId?: string;
  /** 覆寫 entry 儲存（預設＝LRU＋專屬本機 bounded entry blockstore） */
  entryStorage?: OrbitStorage;
  headsStorage?: OrbitStorage;
  /** 注意：Node 測試務必注入 MemoryStorage——預設 level 會在 CWD 落盤（瀏覽器＝IDB 無此事） */
  indexStorage?: OrbitStorage;
  accessControllerStorage?: OrbitStorage;
  /** join rollback poison marker；production 預設 Level/IDB。 */
  integrityStorage?: OrbitStorage;
  /** 最新 finalized checkpoint 的完整 frontier；用來 seed index 並截斷 next/refs traversal。 */
  checkpointBoundary?: () => Promise<readonly string[] | null>;
  /**
   * 預先提供的檢查點邊界條目 bytes：條目儲存還沒有邊界條目的節點（以簽章鏈信任某一代檢查點為
   * 起點）在開庫時由此取得。必須恰好是 checkpointBoundary 的每一筆（順序不拘）；每一筆都經過與
   * 本機既有邊界條目相同的驗證，全部通過才寫入條目儲存，否則開庫以
   * LedgerCheckpointBoundarySeedError 失敗、條目儲存維持原狀。邊界條目已在條目儲存時再提供一次
   * 不改變內容。省略時不寫入任何條目。
   */
  checkpointBoundaryEntries?: readonly Uint8Array[];
  /** prepare 到提交結束期間的 parent protection；省略時建立此 log 專用 registry。 */
  entryProtection?: LedgerEntryProtectionRegistry;
  /** Runtime composition 注入的 PeerId parser；ledger 核心不直接依賴 libp2p identity 實作。 */
  peerTargetFromString?: (peer: string) => unknown | Promise<unknown>;
  /** 准入事件日誌與 Worker miner；正式 Orbit log 不允許裸 append。 */
  admission: {
    readonly outbox: LedgerAdmissionOutbox;
    readonly miner: AdmissionMiner;
    /** Unit/integration-test seam；production 省略並固定 Admission v1。 */
    readonly scheme?: LedgerAdmissionScheme;
  };
  /**
   * 只供測試：縮小切面的硬上限與業務上限，讓滿載情境不必真的寫入上萬筆。正式組裝一律省略；
   * 值只能小於等於正式上限，否則開庫失敗。
   */
  readonly testCutLimits?: LedgerCutLimits;
  /**
   * 准入寫入器的本機時鐘（待送出保留期、年齡下限推算、退避）；省略時為 Date.now。測試以帳本時鐘
   * 覆寫，讓寫入器與事件時戳同一時間基準。
   */
  readonly admissionNow?: () => number;
}

const DEFAULT_DB_NAME = LEDGER_DATABASE_NAME;

/**
 * 以 exact address 開庫前，在本機寫入自算的帳本 manifest 兩個塊（呼叫端已確認要求的位址等於自算
 * 位址）。寫入走 OrbitDB 自己的區塊儲存（寫入即 pin）；另給了 access controller 專用儲存時，access
 * manifest 也寫進那一份。寫入失敗時原樣拋出，開庫失敗：本機內容儲存寫不進去時，之後開庫也讀不到
 * 這兩個塊。
 */
async function seedLedgerManifest(
  ipfs: LedgerIpfs,
  blocks: LedgerManifestBlocks,
  accessControllerStorage: OrbitStorage | undefined,
): Promise<void> {
  const storage = await IPFSBlockStorage({ ipfs, pin: true });
  try {
    await storage.put(blocks.access.hash, blocks.access.bytes);
    await storage.put(blocks.database.hash, blocks.database.bytes);
  } finally {
    await storage.close?.();
  }
  await accessControllerStorage?.put(blocks.access.hash, blocks.access.bytes);
}

/** openOrbitEventLog 未指定 directory 時 OrbitDB 儲存的根目錄。 */
export const LEDGER_ORBITDB_DEFAULT_DIRECTORY = 'open4wd/orbitdb';

/**
 * entry-integrity（含不可信標記）的 Level 位置。
 *
 * @param directory OrbitDB 儲存的根目錄；省略時為預設。
 * @returns Level 的位置。
 */
export function ledgerEntryIntegrityPath(
  directory: string = LEDGER_ORBITDB_DEFAULT_DIRECTORY,
): string {
  return `${directory}/entry-integrity`;
}

function asLogEntry(entry: OrbitLogEntry): LogEntry {
  return {
    hash: canonicalEntryHash(entry.hash),
    value: entry.payload.value,
    clock: { id: entry.clock.id, time: entry.clock.time },
    next: entry.next.map(canonicalEntryHash),
  };
}

/**
 * 驗證正式 OrbitDB address 的 exact wire shape：`/orbitdb/<CIDv1-base58btc>`。
 *
 * @param value 不可信部署值。
 * @returns 合法時回 canonical address，否則 null。
 */
export function exactOrbitDbAddress(value: string): string | null {
  const match = /^\/orbitdb\/([^/]+)$/.exec(value);
  if (match === null || !match[1]!.startsWith('z')) return null;
  return parseCanonicalCidString(match[1], 'base58btc', isCidV1) !== null ? value : null;
}

/**
 * 涵蓋依據所記的 log heads 是否與本機目前的檢查點邊界相同：筆數相同，且邊界的每個 head 都在依據的
 * heads 內（以 canonical hash 比對）。邊界為 null（還沒有檢查點）時視為空集合。
 *
 * @param logHeads 涵蓋依據那一代的 log heads（創世為空）。
 * @param boundary 本機目前的檢查點邊界（已正規化）；沒有時為 null。
 * @returns 相同時為 true。
 */
export function coverageBasisHeadsMatch(
  logHeads: readonly string[],
  boundary: readonly string[] | null,
): boolean {
  const current = boundary ?? [];
  if (logHeads.length !== current.length) return false;
  const heads = new Set(logHeads.map(canonicalEntryHash));
  return current.every((hash) => heads.has(hash));
}

/** 能完整停止 OrbitDB owned resources 的 production event log。 */
export interface OrbitEventLog extends EventLogStore {
  /** 連帶停掉 OrbitDB 實例（keystore 等）；不停 ipfs（呼叫端所有） */
  stop(): Promise<void>;
  setReservedControlAuthority(authority: LedgerReservedControlAuthority | null): void;
  setAdmissionCoverageBasis(basis: LedgerAdmissionCoverageBasis | null): void;
  onUnstoredAnnouncement(handler: (entry: LogEntry) => void): Unsubscribe;
  /** 檢查點切面目前的快照（S、孤兒與由 S 決定的 heads），供寫入器與測試讀取。 */
  ledgerCut(): LedgerCutSnapshot;
  /**
   * 檢查點切面是否放不下再一筆單塊上限大小的業務條目。業務上限只計 S；硬上限計 S 加上離開 S 後還
   * 不可淘汰的條目。兩者各有筆數與位元組兩項，任一項放不下即為 true。
   */
  ledgerCutAtCapacity(): boolean;
  /** 等候已排入的切面整理（heads／index 改寫與孤兒通知）完成；失敗不拋出。 */
  ledgerCutSettled(): Promise<void>;
  /**
   * 訂閱孤兒通知：條目成為孤兒（不在 S、也不在已涵蓋範圍）時，以 canonical 順序交出條目。
   * 訂閱當下先重播一次目前所有仍在本機的孤兒；同一條目可能被通知多次，去重由訂閱者負責。
   */
  onOrphans(handler: (orphans: readonly LogEntry[]) => void): Unsubscribe;
  /**
   * 檢查點切面的成員與各自的 parents、時鐘，以及切面所依的邊界；供回答對等節點「檢查點之後的
   * 條目」的查詢。每次呼叫回傳新的複本。
   */
  ledgerCutNodes(): LedgerCutNodes;
  /**
   * 收下一筆由對等節點逐筆取回的條目 bytes。與遠端 heads 走同一條驗證與切面判定路徑，但不向來源
   * 取祖先（呼叫端依因果順序逐筆送入），切面容量不足時也不交出未落盤的公告。條目造成的拒絕以結果
   * 回報；本機儲存的失敗與 log 已關閉時拋出。
   *
   * 寫入後 heads 會多於上限的條目先放在記憶體暫存（回報 staged），等之後的條目使「切面加暫存」的
   * 極大元素回到上限以內時一次寫入；儲存裡的 heads、{@link heads} 與切面在這之前都不變。暫存只屬於
   * 一個來源，換來源時丟棄。暫存到達本機上限時回報 local-limit，存取控制或簽章的驗證途中失敗時
   * 回報 unverified，切面在暫存期間換過而暫存接不上時回報 stale；三者都不是條目不合格。
   *
   * @param bytes 條目的 canonical bytes。
   * @param source 提供這筆條目的節點。
   */
  joinPulledEntry(bytes: Uint8Array, source: string): Promise<PulledLedgerEntryResult>;
  /**
   * 丟棄逐筆取回條目的記憶體暫存，回報丟棄當時的內容。向一個來源取條目結束（不論有沒有取到尾端）
   * 時呼叫；儲存與切面不受影響。
   */
  discardPulledEntries(): Promise<DiscardedPulledEntries>;
  /**
   * 訂閱「遠端 heads 的祖先補不齊」的通知：向來源取祖先失敗，或單次走訪到達上限，使該批條目整批
   * 不落盤時，以來源呼叫。條目本身不合格而被拒時不通知。
   */
  onRemoteJoinShortfall(handler: (source: string) => void): Unsubscribe;
  /**
   * 主動與一個節點做一次 heads 交換（送出本機的 heads、收下對方的）。收到的 heads 與對方主動送來的
   * 走同一條收件路徑。log 沒有開啟 heads 交換、已關閉，或 heads stream 已達並行上限時回 false。
   *
   * @param peer 對方節點（字串形式）。
   * @returns 是否已排入一次交換。
   */
  requestHeadsFrom(peer: string): Promise<boolean>;
}

/** 檢查點切面的成員與邊界。 */
export interface LedgerCutNodes {
  /** 最新已採納檢查點 K 的 heads；null 表示 S 從創世起算。 */
  readonly boundary: readonly string[] | null;
  /** S 的全部成員：條目 hash、因果 parents 與時鐘。 */
  readonly members: readonly {
    readonly hash: string;
    readonly next: readonly string[];
    readonly time: number;
  }[];
}

/** 檢查點切面的唯讀快照。 */
export interface LedgerCutSnapshot {
  /** 最新已採納檢查點 K 的 heads；null 表示 S 從創世起算。 */
  readonly boundary: readonly string[] | null;
  /** S 的成員，CID bytes canonical order。 */
  readonly members: readonly string[];
  /** 孤兒，CID bytes canonical order。 */
  readonly orphans: readonly string[];
  /** S 的極大元素，CID bytes canonical order；log 的 heads 等於它。 */
  readonly heads: readonly string[];
}

/** 開啟或加入 bounded、admission-protected 的 Orbit ledger event log。 */
export async function openOrbitEventLog(options: OpenOrbitEventLogOptions): Promise<OrbitEventLog> {
  const { ipfs } = options;
  const requested = options.addressOrName;
  const requestedExact = requested === undefined ? null : exactOrbitDbAddress(requested);
  if (requested?.startsWith('/orbitdb/') && requestedExact === null)
    throw new RangeError('LEDGER_DB_ADDRESS must be an exact OrbitDB address');
  if (options.orbitId === '') throw new RangeError('orbitId must be a non-empty string');
  const trustRootMeta = ledgerTrustRootMeta(options.trustRoot);
  // 以位址開庫：要求的位址必須是由本機信任根算出的位址。不同時在這裡就失敗，不讀寫任何儲存，
  // 也不向對等節點取任何塊。
  const exactManifest = requestedExact === null ? null : ledgerManifestBlocks(options.trustRoot);
  if (exactManifest !== null && exactManifest.address !== requestedExact)
    throw new LedgerTrustRootMismatchError();
  let keystore: OrbitKeyStore | undefined;
  let identities: OrbitIdentities | undefined;
  let orbitdb: OrbitDBInstance | undefined;
  let orbitdbKeystore: OrbitKeyStore | undefined;
  let entryStorage: OrbitStorage | undefined;
  let headsStorage: OrbitStorage | undefined;
  let indexStorage: OrbitStorage | undefined;
  let integrityStorage: OrbitStorage | undefined;
  let db: OrbitEventsDb | undefined;
  let writer: LedgerAdmissionWriter | undefined;
  const admissionScheme = options.admission.scheme ?? LEDGER_ADMISSION_V1;
  const cutLimits = resolveLedgerCutLimits(options.testCutLimits);
  let ledgerAddressForAdmission = requestedExact;
  const currentLedgerAddress = (): string | null => ledgerAddressForAdmission;
  const initialCheckpointBoundary = (await options.checkpointBoundary?.()) ?? null;
  // 首個檢查點可以沒有 heads（創世狀態直接成形）；空 frontier 不涵蓋任何條目，等同尚無邊界。
  let checkpointBoundary =
    initialCheckpointBoundary === null || initialCheckpointBoundary.length === 0
      ? null
      : canonicalizeLedgerHeadCids(initialCheckpointBoundary);
  const checkpointCovered = new Set<string>();
  /**
   * 已確認事件日誌不再有其紀錄的已涵蓋條目（寫入器以 releaseCoverage 回報）。已涵蓋條目要同時在
   * 這裡才可被淘汰：清日誌一定早於淘汰。例外是等目前這一代涵蓋依據而保留的單簽紀錄：它們的條目
   * 在這裡照樣放行，重開後可能被判成孤兒。所以寫入器對開庫時就已是孤兒的紀錄，在涵蓋依據到位之前
   * 不重建：依據到位時事件鍵在集合內就移除紀錄，其餘依年齡下限重建或轉 event-expired；依據一直
   * 沒到時，單簽事件低於以本機時鐘推算的年齡下限就轉 event-expired。開庫時為空，開庫的整理完成後
   * 才有值。
   */
  let releasedCovered: ReadonlySet<string> = new Set<string>();
  /**
   * 邊界 rollback 時遞增：rollback 之前取的快照，整理可能在條目回到切面後才做（紀錄因此保留），回報時
   * 已不同就不採用。commit 只會讓涵蓋範圍變大，之前取的快照仍是它的子集，不必遞增。
   */
  let coverageGeneration = 0;
  // 檢查點切面 S（LEDGER-R-045）；開庫重建或由儲存的 heads 求出後才有值。
  let cut: LedgerCut | undefined;
  const entryProtection = options.entryProtection ?? new LedgerEntryProtectionRegistry();
  /**
   * 離開 S 的本機條目（hash → 位元組數）：邊界推進時掉出 S 的條目，與開庫時已涵蓋、還在本機的條目。
   * 可淘汰之後由 {@link retainedOutsideCut} 移除。
   */
  const leftCut = new Map<string, number>();
  /** 已涵蓋、且寫入器已回報整理完成（見 {@link releasedCovered}）。 */
  const isReleasedCovered = (hash: string): boolean =>
    checkpointCovered.has(hash) && releasedCovered.has(hash);
  /**
   * 離開 S 後條目儲存還不可淘汰的條目合計：已涵蓋但還沒放行的，與準備中的寫入所保護的。切面的硬上限
   * 把它與 S 一起計算。待涵蓋紀錄指向的自有孤兒不在這裡，由條目儲存配額與硬上限的差容納。
   */
  const retainedOutsideCut = (): LedgerCutRetained => {
    let bytes = 0;
    for (const [hash, size] of leftCut) {
      const retained =
        !(cut?.has(hash) ?? false) &&
        (entryProtection.isProtected(hash) ||
          (checkpointCovered.has(hash) && !isReleasedCovered(hash)));
      if (retained) bytes += size;
      else leftCut.delete(hash);
    }
    return { entries: leftCut.size, bytes };
  };
  const rebuildDefaultRuntimeMetadata =
    options.entryStorage === undefined &&
    options.headsStorage === undefined &&
    options.indexStorage === undefined;
  const deferSynchronizationStart = options.sync ?? true;
  let rebuildUnselected: readonly string[] = [];
  /** 待通知的新孤兒；值為已知的條目內容，null 表示通知時再從 log 讀。 */
  const pendingOrphanNotices = new Map<string, LogEntry | null>();
  const orphanHandlers = new Set<(orphans: readonly LogEntry[]) => void>();
  let cutMaintenance: Promise<void> = Promise.resolve();
  /**
   * 最近一次邊界 commit 之後提交的條目（hash、parents、時鐘）；rollback 時依還原的 S 重新判定。
   * 下一次邊界 commit 時清空，所以筆數不超過兩個檢查點之間的寫入量（受 S 上限約束）。
   */
  let committedSinceBoundary: { hash: string; node: LedgerCutNode }[] | null = null;
  /** 帳本層提供的保留類別判定依據；null 表示沒有保留類別。 */
  let reservedControlAuthority: LedgerReservedControlAuthority | null = null;
  /**
   * 本機已知的檢查點提案與投票條目：條目 hash → 事件鍵，與反向的事件鍵 → 條目 hash。查詢時只算仍在
   * S 的條目；邊界推進時移除不在新 S 的條目，rollback 時還原。
   */
  const controlKeyByHash = new Map<string, string>();
  const controlHashesByKey = new Map<string, Set<string>>();
  const noteControlEntry = (hash: string, key: string): void => {
    if (controlKeyByHash.has(hash)) return;
    controlKeyByHash.set(hash, key);
    const hashes = controlHashesByKey.get(key);
    if (hashes === undefined) controlHashesByKey.set(key, new Set([hash]));
    else hashes.add(hash);
  };
  const noteControlValue = (hash: string, value: unknown): void => {
    if (!isCheckpointControlEventValue(value)) return;
    const key = ledgerEventKey(value);
    if (key !== null) noteControlEntry(hash, key);
  };
  /** 移除不符合 keep 的條目，回傳被移除的（hash, 事件鍵）供 rollback 還原。 */
  const pruneControlEntries = (keep: (hash: string) => boolean): [string, string][] => {
    const removed: [string, string][] = [];
    for (const [hash, key] of controlKeyByHash) {
      if (keep(hash)) continue;
      removed.push([hash, key]);
      controlKeyByHash.delete(hash);
      const hashes = controlHashesByKey.get(key)!;
      hashes.delete(hash);
      if (hashes.size === 0) controlHashesByKey.delete(key);
    }
    return removed;
  };
  /** S 內是否已有相同事件內容的檢查點控制條目。 */
  const cutHasControlEventKey = (key: string): boolean => {
    const current = cut;
    if (current === undefined) return false;
    for (const hash of controlHashesByKey.get(key) ?? []) if (current.has(hash)) return true;
    return false;
  };
  const readLogEntry = async (hash: string): Promise<LogEntry | undefined> => {
    try {
      const entry = await db?.log.get(hash);
      return entry === undefined ? undefined : asLogEntry(entry);
    } catch {
      return undefined;
    }
  };
  const reconcileStorage = async (): Promise<void> => {
    const reconcile = (db as { reconcileLedgerCut?: () => Promise<void> } | undefined)
      ?.reconcileLedgerCut;
    if (reconcile === undefined) throw new Error('bounded database does not expose cut reconcile');
    await reconcile();
  };
  const notifyOrphans = async (
    hashes: Iterable<[string, LogEntry | null]>,
    handlers: Iterable<(orphans: readonly LogEntry[]) => void>,
  ): Promise<readonly LogEntry[]> => {
    const entries: LogEntry[] = [];
    for (const [hash, known] of hashes) {
      if (cut === undefined || !cut.isOrphan(hash)) continue;
      const entry = known ?? (await readLogEntry(hash));
      if (entry !== undefined) entries.push(entry);
    }
    if (entries.length === 0) return entries;
    entries.sort(canonicalLedgerEntryOrder);
    for (const handler of handlers)
      try {
        handler(entries);
      } catch {
        // 一個訂閱者失敗不阻斷其他訂閱者。
      }
    return entries;
  };
  /**
   * 取目前 checkpointCovered 的快照交給寫入器整理事件日誌；整理完成、且期間 checkpointCovered 沒有
   * 被替換時，快照內的條目才可被淘汰。整理失敗時寫入器在之後的重送輪再做，回報前一直不可淘汰。
   */
  const coverageRelease = (): ((released: boolean) => void) => {
    const generation = coverageGeneration;
    const covered = new Set(checkpointCovered);
    return (released) => {
      if (released && generation === coverageGeneration) releasedCovered = covered;
    };
  };
  /**
   * 依目前的 S 整理 heads／index，再送出待通知的孤兒；串行執行，失敗留給下一次整理或重啟。
   * `boundaryChanged` 為 true（邊界推進或 rollback 後）時，孤兒交給寫入器之後再要求寫入器移除已涵蓋紀錄
   * 並重送；移除完成後已涵蓋的條目才可被淘汰。
   */
  const scheduleCutMaintenance = (boundaryChanged = false): void => {
    cutMaintenance = cutMaintenance
      .then(async () => {
        try {
          await reconcileStorage();
        } catch {
          // heads() 與走訪以記憶體中的 S 為準；storage 落差由下一次整理或重啟的重建修正。
        }
        const notices = [...pendingOrphanNotices];
        pendingOrphanNotices.clear();
        const orphaned = await notifyOrphans(notices, [...orphanHandlers]);
        // 這裡的孤兒都是本執行期由 S 轉出（邊界推進、rollback、提交當下重判），可以證明不是已涵蓋的
        // 舊條目；寫入器只重新建立其中自己的條目。開庫重建得到的孤兒不經過這裡（見 rebuildOrphans）。
        writer?.rebuildOrphans(orphaned);
        if (boundaryChanged && writer !== undefined) {
          // 快照先取：寫入器的整理一定在它之後才讀切面狀態。
          const onReleased = coverageRelease();
          void writer.releaseCoverage().then(onReleased);
        }
      })
      .catch(() => undefined);
  };
  /** 依 S 判定一筆已提交的條目：有效就加入 S，否則記為孤兒並排整理。 */
  const judgeCommittedEntry = (hash: string, node: LedgerCutNode, known: LogEntry | null): void => {
    const current = cut;
    if (current === undefined || current.has(hash) || checkpointCovered.has(hash)) return;
    if (current.judge({ next: node.next, clock: { time: node.time } }).ok) {
      try {
        current.admit(hash, node);
        return;
      } catch {
        // S 已滿：條目留在切面外，等同孤兒（拒寫由 join 的容量檢查負責）。
      }
    }
    current.markOrphan(hash);
    pendingOrphanNotices.set(hash, known);
    scheduleCutMaintenance();
  };
  /**
   * S 唯一的成長點：database 在 join 或本機提交的 storage commit 成功後、update 事件之前，以拓撲
   * 順序同步交來新條目。join 已以同一個 S 判定過；期間若有邊界 commit 換掉 S，這裡依新的 S 重判，
   * 不合格的成為孤兒。
   */
  const observeCommittedEntries = (entries: readonly CutStoredEntry[]): void => {
    for (const entry of entries) {
      const hash = canonicalEntryHash(entry.hash);
      const next = entry.next.map(canonicalEntryHash);
      const node = { next, time: entry.clock.time, bytes: entry.byteLength };
      noteControlValue(hash, entry.payload.value);
      committedSinceBoundary?.push({ hash, node });
      judgeCommittedEntry(hash, node, {
        hash,
        value: entry.payload.value,
        clock: { id: entry.clock.id, time: entry.clock.time },
        next,
      });
    }
  };
  const unstoredAnnouncementHandlers = new Set<(entry: LogEntry) => void>();
  /** 遠端一批條目因切面容量被拒（容量是第一個不通過的檢查）：只把其中的定稿公告逐筆交給訂閱者。 */
  const handOffUnstoredAnnouncements = (entries: readonly CutCommittedEntry[]): void => {
    if (unstoredAnnouncementHandlers.size === 0) return;
    for (const entry of entries) {
      if (!isCheckpointAnnouncementValue(entry.payload.value)) continue;
      const handed: LogEntry = {
        hash: canonicalEntryHash(entry.hash),
        value: entry.payload.value,
        clock: { id: entry.clock.id, time: entry.clock.time },
        next: entry.next.map(canonicalEntryHash),
      };
      for (const handler of [...unstoredAnnouncementHandlers])
        try {
          handler(handed);
        } catch {
          // 一個訂閱者失敗不阻斷其他訂閱者，也不改變這一批的拒絕結果。
        }
    }
  };
  const shortfallHandlers = new Set<(source: string) => void>();
  /** 遠端 heads 的祖先補不齊：逐一通知訂閱者。 */
  const notifyRemoteJoinShortfall = (source: string): void => {
    for (const handler of [...shortfallHandlers])
      try {
        handler(source);
      } catch {
        // 一個訂閱者失敗不阻斷其他訂閱者。
      }
  };
  let auxiliaryStorageClosed = false;
  const closeAuxiliaryStorage = async (): Promise<void> => {
    if (
      auxiliaryStorageClosed ||
      integrityStorage === undefined ||
      integrityStorage === indexStorage
    )
      return;
    auxiliaryStorageClosed = true;
    await integrityStorage.close?.();
  };
  try {
    if (options.keystoreStorage !== undefined) {
      keystore = await KeyStore({ storage: options.keystoreStorage });
      identities = await Identities({ keystore, ipfs });
    }
    orbitdb = await createOrbitDB({
      ipfs,
      identities,
      directory: options.directory ?? LEDGER_ORBITDB_DEFAULT_DIRECTORY,
      ...(options.orbitId === undefined ? {} : { id: options.orbitId }),
    });
    orbitdbKeystore = (orbitdb as unknown as { keystore?: OrbitKeyStore }).keystore ?? keystore;
    let rawEntryStorage: OrbitStorage;
    if (options.entryStorage !== undefined) rawEntryStorage = options.entryStorage;
    else {
      const primary = await LRUStorage({ size: LRU_ENTRY_LIMIT });
      let fallback: OrbitStorage | undefined;
      try {
        const boundedEntries = await createBoundedLedgerBlockstore(
          ipfs.entryBlockstore,
          (hash) =>
            (checkpointBoundary?.includes(hash) ?? false) || entryProtection.isProtected(hash),
          Date.now,
          // 已涵蓋、且事件日誌已不再有其紀錄的條目與孤兒可淘汰；S 內的條目不可淘汰。事件日誌仍有待涵蓋
          // 紀錄指向它的自有孤兒也不可淘汰：紀錄轉回待送出（重建已交出）之前崩潰時，重開後要靠條目還在
          // 才判定得出孤兒，再由寫入器在涵蓋依據到位後移除或重建；轉回待送出之後重建只用紀錄裡的事件，
          // 條目就可淘汰。
          (hash) =>
            isReleasedCovered(hash) ||
            ((cut?.isOrphan(hash) ?? false) && writer?.awaitingCoverageEntry(hash) !== true),
          requestedExact !== null,
        );
        fallback = createLocalEntryStorage(boundedEntries);
        rawEntryStorage = await ComposedStorage(primary, fallback);
      } catch (error) {
        try {
          await fallback?.close?.();
        } catch {
          /* preserve construction failure */
        }
        try {
          await primary.close?.();
        } catch {
          /* preserve construction failure */
        }
        throw error;
      }
    }
    entryStorage = new TraversalBudgetStorage(rawEntryStorage);
    headsStorage = options.headsStorage ?? protectedLruStorage(64);
    indexStorage =
      options.indexStorage ??
      protectedLruStorage(
        LRU_ENTRY_LIMIT,
        (key) => (checkpointBoundary?.includes(key) ?? false) || entryProtection.isProtected(key),
      );
    integrityStorage =
      options.integrityStorage ??
      options.indexStorage ??
      (await LevelStorage({ path: ledgerEntryIntegrityPath(options.directory) }));
    if (exactManifest !== null)
      await seedLedgerManifest(ipfs, exactManifest, options.accessControllerStorage);
    ensureOpen4wdLedgerAccessControllerRegistered(ipfs, admissionScheme, currentLedgerAddress);
    db = await orbitdb.open(options.addressOrName ?? DEFAULT_DB_NAME, {
      type: LEDGER_DATABASE_TYPE,
      // 以名稱建立時這個值寫入 manifest；以位址開庫時 OrbitDB 由 manifest 讀回 `meta`。
      meta: trustRootMeta,
      sync: options.sync ?? true,
      entryStorage,
      headsStorage,
      indexStorage,
      Database: BoundedEventsDatabase({
        entryStorage: entryStorage as TraversalBudgetStorage,
        checkpointBoundary: () => checkpointBoundary,
        ...(options.checkpointBoundaryEntries === undefined
          ? {}
          : { checkpointBoundarySeed: options.checkpointBoundaryEntries }),
        integrityStorage,
        entryProtection,
        admissionScheme,
        ledgerAddress: currentLedgerAddress,
        deferSynchronizationStart,
        peerTargetFromString: options.peerTargetFromString,
        ledgerCut: () => cut,
        isCheckpointCovered: (hash) => checkpointCovered.has(hash),
        onCutCommitted: observeCommittedEntries,
        onCapacityRejected: handOffUnstoredAnnouncements,
        onRemoteJoinShortfall: notifyRemoteJoinShortfall,
        reservedBatch: (entries) =>
          isReservedControlBatch(
            entries.map((entry) => entry.payload.value),
            {
              authority: reservedControlAuthority,
              boundary: checkpointBoundary,
              hasEventKey: cutHasControlEventKey,
            },
          ),
      }),
      AccessController: Open4wdLedgerAccessController({
        storage: options.accessControllerStorage,
        admissionScheme,
        ledgerAddress: currentLedgerAddress,
      }),
    });
    ledgerAddressForAdmission = db.address;
    if (
      requestedExact !== null &&
      (db.address !== requestedExact ||
        db.name !== DEFAULT_DB_NAME ||
        db.type !== 'events' ||
        db.access.type !== OPEN4WD_LEDGER_ACCESS_TYPE ||
        db.access.write?.length !== 1 ||
        db.access.write[0] !== '*')
    ) {
      try {
        await db.close();
      } catch {
        /* orbitdb.stop below still gets a chance */
      }
      throw new Error('OrbitDB runtime contract mismatch');
    }
    // 讀回的 manifest 再比對一次；同步在這之後才啟動。
    if (!ledgerTrustRootMetaMatches(db.meta, trustRootMeta)) {
      try {
        await db.close();
      } catch {
        /* orbitdb.stop below still gets a chance */
      }
      throw new LedgerTrustRootMismatchError();
    }
    if (rebuildDefaultRuntimeMetadata) {
      if (
        entryStorage.iterator === undefined ||
        indexStorage.clear === undefined ||
        headsStorage.clear === undefined
      )
        throw new Error('ledger runtime metadata rebuild requires enumerable storages');
      type RebuildEntry = OrbitLogEntry & { id: string; refs: string[] };
      const verifiedEntries = new Map<string, RebuildEntry>();
      const nodes = new Map<string, LedgerCutNode>();
      for await (const [rawHash, bytes] of entryStorage.iterator()) {
        if (verifiedEntries.size >= LEDGER_BLOCKSTORE_MAX_ENTRIES)
          throw new RangeError('ledger runtime metadata rebuild exceeds local limit');
        const hash = canonicalEntryHash(rawHash);
        let validated;
        try {
          validated = await validateCanonicalLedgerEntryBytes(bytes, hash, admissionScheme);
        } catch (cause) {
          throw new Error('ledger runtime metadata entry is corrupt during restart', { cause });
        }
        const entry = validated.entry as unknown as RebuildEntry;
        if (entry.hash !== hash || entry.id !== db.address)
          throw new Error('ledger runtime metadata entry CID/address mismatch');
        if (db.access.canAppend === undefined || !(await db.access.canAppend(entry)))
          throw new Error('ledger runtime metadata entry access verification failed');
        if (!(await Entry.verify(orbitdb.identity, entry)))
          throw new Error('ledger runtime metadata entry signature verification failed');
        verifiedEntries.set(hash, entry);
        nodes.set(hash, {
          next: entry.next.map(canonicalEntryHash),
          time: entry.clock.time,
          bytes: bytes.byteLength,
        });
      }
      if (
        checkpointBoundary !== null &&
        checkpointBoundary.some((boundary) => !nodes.has(canonicalEntryHash(boundary)))
      )
        throw new LedgerCheckpointBoundaryEntryMissingError(
          'checkpoint frontier is unavailable during metadata rebuild',
        );
      // S＝K heads 加「每個 parent 都已選中且時鐘恰等於」的閉包；未選中的條目不使開庫失敗，
      // 扣除涵蓋範圍後就是孤兒（LEDGER-R-045）。
      // 開庫重建只以硬上限為界：S 介於業務上限與硬上限之間的既有資料照常開啟（LEDGER-R-108）。
      const computed = LedgerCut.compute(
        checkpointBoundary?.map(canonicalEntryHash) ?? null,
        nodes,
        cutLimits.hard,
        cutLimits.business,
        cutLimits.bytes,
      );
      cut = computed.cut;
      rebuildUnselected = computed.unselected;
      for (const [hash, entry] of verifiedEntries)
        if (cut.has(hash)) noteControlValue(hash, entry.payload.value);
      const rebuiltHeads = cut.maximal();
      if (rebuiltHeads.length > 64) throw new RangeError('ledger rebuilt head count exceeds limit');
      const rebuiltHeadsBytes = new TextEncoder().encode(JSON.stringify(rebuiltHeads));
      if (rebuiltHeadsBytes.byteLength > 65_536)
        throw new RangeError('ledger rebuilt heads metadata exceeds byte limit');
      await indexStorage.clear();
      await headsStorage.clear();
      for (const hash of cut.memberHashes()) await indexStorage.put(hash, new Uint8Array([1]));
      if (rebuiltHeads.length > 0) await headsStorage.put('heads', rebuiltHeadsBytes);
    }
    if (checkpointBoundary !== null) {
      checkpointBoundary = canonicalizeLedgerHeadCids(checkpointBoundary);
      const boundaryEntries: (OrbitLogEntry | undefined)[] = [];
      for (const boundary of checkpointBoundary) boundaryEntries.push(await db.log.get(boundary));
      if (boundaryEntries.some((entry) => entry === undefined))
        throw new LedgerCheckpointBoundaryEntryMissingError('checkpoint frontier is unavailable');
      // 涵蓋範圍（K heads 與其本機仍有的祖先）的時鐘：相鄰兩筆都在本機時檢查恰等於。
      const coveredNodes = new Map<string, Pick<LedgerCutNode, 'next' | 'time'>>();
      for (const entry of boundaryEntries)
        coveredNodes.set(canonicalEntryHash(entry!.hash), {
          next: entry!.next.map(canonicalEntryHash),
          time: entry!.clock.time,
        });
      const pending = boundaryEntries.flatMap((entry) => entry!.next);
      const visited = new Set<string>();
      while (pending.length > 0) {
        const hash = canonicalEntryHash(pending.pop()!);
        if (visited.has(hash)) continue;
        const bytes = await entryStorage.get(hash);
        if (bytes === undefined) {
          // 缺塊可能是已安全淘汰；但專屬 store 仍宣稱存在卻無法 decode 代表
          // checksum/version/bytes 損壞，不能誤當 evicted 而授予 coverage 淘汰權。
          if (await ipfs.entryBlockstore.has(MultiformatsCID.parse(hash, base58btc)))
            throw new Error('checkpoint-covered entry is corrupt during restart');
          // 已淘汰的祖先仍屬涵蓋範圍：之後若有人重送它，不得被誤判為孤兒。
          visited.add(hash);
          checkpointCovered.add(hash);
          continue;
        }
        // 只計本機有的條目（含 K heads）；已淘汰的祖先只以 parent 的形式出現，每筆本機條目至多帶出
        // 64 個。
        if (coveredNodes.size >= LEDGER_BLOCKSTORE_MAX_ENTRIES)
          throw new RangeError('checkpoint coverage restoration exceeds local limit');
        let validated;
        try {
          validated = await validateCanonicalLedgerEntryBytes(bytes, hash, admissionScheme);
        } catch (cause) {
          throw new Error('checkpoint-covered entry is corrupt during restart', { cause });
        }
        const entry = validated.entry as unknown as OrbitLogEntry;
        if (
          entry.hash !== hash ||
          !(await db.access.canAppend?.(entry)) ||
          !(await Entry.verify(orbitdb.identity, entry))
        )
          throw new Error('checkpoint-covered entry verification failed during restart');
        visited.add(hash);
        checkpointCovered.add(hash);
        leftCut.set(hash, bytes.byteLength);
        coveredNodes.set(hash, {
          next: entry.next.map(canonicalEntryHash),
          time: entry.clock.time,
        });
        for (const parent of entry.next) pending.push(parent);
      }
      for (const [hash, node] of coveredNodes) {
        if (node.next.length === 0) {
          if (node.time !== 1) throw new LedgerCoveredRangeIntegrityError(hash);
          continue;
        }
        const parentTimes = node.next.map((parent) => coveredNodes.get(parent)?.time);
        const present = parentTimes.filter((time): time is number => time !== undefined);
        // 有 parent 已淘汰時只能檢查「大於每個仍在本機的 parent」；全部都在時要恰等於最大值加 1。
        if (present.some((time) => node.time <= time))
          throw new LedgerCoveredRangeIntegrityError(hash);
        if (present.length === parentTimes.length && node.time !== Math.max(...present) + 1)
          throw new LedgerCoveredRangeIntegrityError(hash);
      }
    }
    if (cut === undefined) {
      // 注入 storage 的路徑（測試）沒有重建：從儲存的 heads 往回走到 K heads（或創世）求 S，
      // 不跟進已涵蓋或本機沒有的條目；heads 與 index 再依 S 整理，與正式路徑同一規則。
      const boundary = checkpointBoundary;
      const nodes = new Map<string, LedgerCutNode>();
      const values = new Map<string, unknown>();
      const boundarySet = new Set(boundary ?? []);
      const pending = [...(boundary ?? []), ...(await db.log.heads()).map((head) => head.hash)];
      while (pending.length > 0) {
        const hash = canonicalEntryHash(pending.pop()!);
        if (nodes.has(hash) || (checkpointCovered.has(hash) && !boundarySet.has(hash))) continue;
        if (nodes.size >= LRU_ENTRY_LIMIT)
          throw new RangeError('ledger checkpoint cut restoration exceeds local limit');
        const entry = await db.log.get(hash);
        const stored = await entryStorage.get(hash);
        if (entry === undefined || stored === undefined) continue;
        const next = entry.next.map(canonicalEntryHash);
        nodes.set(hash, { next, time: entry.clock.time, bytes: stored.byteLength });
        values.set(hash, entry.payload.value);
        if (!boundarySet.has(hash)) pending.push(...next);
      }
      const computed = LedgerCut.compute(
        boundary,
        nodes,
        cutLimits.hard,
        cutLimits.business,
        cutLimits.bytes,
      );
      cut = computed.cut;
      rebuildUnselected = computed.unselected;
      for (const [hash, value] of values) if (cut.has(hash)) noteControlValue(hash, value);
    }
    for (const hash of rebuildUnselected) if (!checkpointCovered.has(hash)) cut.markOrphan(hash);
    cut.trackRetained(retainedOutsideCut);
    if (!rebuildDefaultRuntimeMetadata) await reconcileStorage();
    writer = new LedgerAdmissionWriter({
      database: db,
      // 事件日誌以鏈為範圍、不分 Orbit 身分：重開後以本執行期的身分與 heads 重新封存待送出事件。
      outbox: options.admission.outbox,
      miner: options.admission.miner,
      admissionScheme,
      ...(options.admissionNow === undefined ? {} : { now: options.admissionNow }),
      // 本執行期的 Orbit identity。經 createLedgerStack 開庫時同一鏈重開後不變。孤兒重建處理本執行期
      // 由 S 轉出的孤兒，以及開庫時就已是孤兒、事件日誌仍有待涵蓋紀錄的自有條目（後者由寫入器的
      // 整理在涵蓋依據到位後判定；見 releasedCovered）。
      writerKey: (orbitdb.identity as { publicKey?: string }).publicKey,
      entryStatus: (hash) => {
        if (cut === undefined) return 'unknown';
        if (cut.isOrphan(hash)) return 'orphan';
        // 最新檢查點的 heads 在 S 內，但已被這個檢查點涵蓋。
        if (checkpointCovered.has(hash) || (checkpointBoundary?.includes(hash) ?? false))
          return 'covered';
        return cut.has(hash) ? 'live' : 'unknown';
      },
      coverageBasisCurrent: (basis) => coverageBasisHeadsMatch(basis.logHeads, checkpointBoundary),
    });
    // 開庫只等事件日誌讀取成功（讀不出來時開庫失敗）；待送出紀錄的重送在背景進行，不讓開庫與
    // 同步啟動等每筆重新挖礦。重送與之後的寫入、檢查點觸發共用寫入器的單一 drain 迴圈。背景那一輪
    // 先移除條目已涵蓋的紀錄，完成後開庫時已涵蓋的條目才可被淘汰。
    await writer.startRecovery(coverageRelease());
    if (deferSynchronizationStart) {
      const start = (
        db as OrbitEventsDb & {
          startBoundedSynchronization?: () => Promise<void>;
        }
      ).startBoundedSynchronization;
      if (start === undefined)
        throw new Error('bounded database does not expose deferred synchronization start');
      await start();
    }
  } catch (error) {
    try {
      await writer?.close();
    } catch {
      /* preserve open failure */
    }
    if (orbitdb !== undefined) {
      try {
        await orbitdb.stop();
      } catch {
        try {
          await orbitdbKeystore?.close();
        } catch {
          /* preserve open failure */
        }
      }
    } else {
      try {
        await keystore?.close();
      } catch {
        /* preserve open failure */
      }
    }
    const storages = [
      entryStorage,
      headsStorage,
      indexStorage,
      options.accessControllerStorage,
      integrityStorage,
    ];
    const closed = new Set<OrbitStorage>();
    for (const storage of storages) {
      if (storage === undefined || closed.has(storage)) continue;
      closed.add(storage);
      try {
        await storage.close?.();
      } catch {
        /* preserve open failure */
      }
    }
    try {
      await options.admission.outbox.close();
    } catch {
      /* preserve open failure */
    }
    throw error;
  }

  const openedCut = (): LedgerCut => {
    if (cut === undefined) throw new Error('ledger checkpoint cut is unavailable');
    return cut;
  };

  // heads 由 S 決定：等於 S 的極大元素。storage 的 heads 由整理工作改寫成同一組，整理完成前
  // 也不會把孤兒交出去（LEDGER-R-045）。
  const heads = async (): Promise<string[]> => {
    const current = openedCut().maximal();
    return current.length === 0
      ? []
      : canonicalizeLedgerHeadCids(current.map((entry) => entry.hash));
  };

  const isViewMember = (hash: string): boolean =>
    openedCut().has(hash) || checkpointCovered.has(hash);

  const entriesBetween = async (
    afterHeads: readonly string[],
    untilHeads: readonly string[],
  ): Promise<LogEntry[]> =>
    collectLedgerEntriesBetween(
      afterHeads,
      untilHeads,
      async (hash) => {
        const entry = await db.log.get(hash);
        return entry === undefined ? undefined : asLogEntry(entry);
      },
      isViewMember,
    );

  const entriesByteLength = async (hashes: readonly string[]): Promise<number> => {
    const storage = entryStorage as TraversalBudgetStorage;
    let total = 0;
    for (const raw of hashes) {
      const hash = canonicalEntryHash(raw);
      // S 的成員已記有長度；其餘（已涵蓋、還在本機的）讀條目儲存，不計入進行中 remote join 的預算。
      const length =
        openedCut().bytesOf(hash) ?? (await storage.getOutsideTraversal(hash))?.byteLength;
      if (length === undefined) throw new Error('ledger entry bytes are unavailable');
      total += length;
    }
    return total;
  };

  const entriesAfter = async (afterHash?: string, untilHash?: string): Promise<LogEntry[]> => {
    const current = untilHash === undefined ? await heads() : [untilHash];
    if (current.length === 0) return [];
    return entriesBetween(afterHash === undefined ? [] : [afterHash], current);
  };

  const head = async (): Promise<string | null> => {
    const current = openedCut();
    return (
      selectDeterministicLogHead(
        current.maximal().map(({ hash }) => ({ hash, clock: { time: current.timeOf(hash)! } })),
      )?.hash ?? null
    );
  };

  const onUpdate = (handler: (entry: LogEntry) => void): Unsubscribe => {
    const listener = (entry: OrbitLogEntry): void => {
      // 不在 S 的條目（孤兒）不進入 log 視圖，也不交給訂閱者。
      if (!openedCut().has(canonicalEntryHash(entry.hash))) return;
      handler(asLogEntry(entry));
    };
    db.events.on('update', listener);
    return () => void db.events.off('update', listener);
  };

  const prepareCheckpointBoundary = async (
    nextHeads: readonly string[],
  ): Promise<{ commit(): void; rollback(): void }> => {
    // 空 frontier 只可能是首個檢查點：不涵蓋任何條目，邊界維持「尚無」；已有邊界後不得退回。
    if (nextHeads.length === 0) {
      if (checkpointBoundary !== null)
        throw new Error('empty checkpoint frontier cannot follow an existing boundary');
      return { commit: () => undefined, rollback: () => undefined };
    }
    const nextBoundary = canonicalizeLedgerHeadCids(nextHeads);
    if (
      checkpointBoundary !== null &&
      nextBoundary.length === checkpointBoundary.length &&
      nextBoundary.every((head, index) => head === checkpointBoundary![index])
    )
      return { commit: () => undefined, rollback: () => undefined };
    // K' 的 heads 必須都在目前的 S；不在就是無效檢查點（LEDGER-R-045）。
    const preparedCut = openedCut();
    for (const head of nextBoundary)
      if (!preparedCut.has(head)) throw new LedgerCutViolationError('checkpoint-outside-cut', head);
    const previous = checkpointBoundary;
    const previousSet = new Set(previous ?? []);
    const nextHeadSet = new Set(nextBoundary);
    const reachedPrevious = new Set<string>();
    const visited = new Set<string>();
    for (const start of nextBoundary) {
      const pending = [start];
      const branchVisited = new Set<string>();
      let branchReachedPrevious = previous === null;
      while (pending.length > 0) {
        const current = canonicalEntryHash(pending.pop()!);
        if (previousSet.has(current)) {
          reachedPrevious.add(current);
          branchReachedPrevious = true;
          continue;
        }
        if (branchVisited.has(current)) continue;
        // S 內條目的祖先路徑一定先遇到 K heads；走出 S 代表狀態不一致，以確定的錯誤停下。
        if (!preparedCut.has(current))
          throw new LedgerCutViolationError('traversal-outside-cut', current);
        if (visited.size >= LRU_ENTRY_LIMIT)
          throw new RangeError('checkpoint frontier traversal exceeds local ledger limit');
        let entry;
        try {
          entry = await db.log.get(current);
        } catch {
          throw new Error('checkpoint frontier is not in the verified local log');
        }
        if (entry === undefined)
          throw new Error('checkpoint frontier is not in the verified local log');
        if (canonicalEntryHash(entry.hash) !== current)
          throw new Error('checkpoint frontier lookup returned a different entry CID');
        branchVisited.add(current);
        visited.add(current);
        const parents = entry.next.map(canonicalEntryHash);
        // heads 必須彼此沒有祖先關係（反鏈）；先於前一代 heads 的判定，前一代的 head 留在新 heads
        // 內又是另一個 head 的祖先時同樣拒絕。
        if (frontierHeadAmongParents(parents, nextHeadSet) !== null)
          throw new Error('checkpoint frontier heads must not be ancestors of one another');
        for (const parent of parents) pending.push(parent);
      }
      if (!branchReachedPrevious)
        throw new Error('current checkpoint head does not reach the previous frontier');
    }
    if (previous?.some((head) => !reachedPrevious.has(head)))
      throw new Error('previous checkpoint frontier contains an uncovered branch');
    const nextCovered = new Set(checkpointCovered);
    for (const head of previous ?? []) nextCovered.add(head);
    for (const covered of visited) if (!nextHeadSet.has(covered)) nextCovered.add(covered);
    // prepare 當下的 S 試算結果；commit 時改用當下的 S，萬一失敗（期間另有邊界 commit）才退回這份。
    const preparedRestriction = preparedCut.restrict(nextBoundary);
    const previousCovered = new Set(checkpointCovered);
    let restoredCut: LedgerCut | null = null;
    let prunedControlEntries: [string, string][] = [];
    let committed = false;
    return {
      // 所有非同步驗證完成後才同步替換 S、孤兒、可淘汰集合與 boundary；失敗維持舊狀態。
      commit: () => {
        if (committed) return;
        const current = openedCut();
        // 以 commit 當下的 S 計算 S'：prepare 之後才提交的條目也要算進去。
        let restriction = preparedRestriction;
        try {
          restriction = current.restrict(nextBoundary);
        } catch {
          /* commit 不得失敗：沿用 prepare 時的結果 */
        }
        const { cut: nextCut, dropped } = restriction;
        for (const hash of dropped)
          leftCut.set(hash, current.bytesOf(hash) ?? preparedCut.bytesOf(hash)!);
        for (const hash of dropped)
          if (!nextCovered.has(hash)) {
            nextCut.markOrphan(hash);
            pendingOrphanNotices.set(hash, null);
          }
        restoredCut = current;
        cut = nextCut;
        prunedControlEntries = pruneControlEntries((hash) => nextCut.has(hash));
        checkpointCovered.clear();
        for (const covered of nextCovered) checkpointCovered.add(covered);
        checkpointBoundary = nextBoundary;
        committedSinceBoundary = [];
        committed = true;
        scheduleCutMaintenance(true);
      },
      rollback: () => {
        if (!committed || restoredCut === null) return;
        const replay = committedSinceBoundary ?? [];
        committedSinceBoundary = null;
        cut = restoredCut;
        for (const [hash, key] of prunedControlEntries) noteControlEntry(hash, key);
        prunedControlEntries = [];
        checkpointCovered.clear();
        for (const covered of previousCovered) checkpointCovered.add(covered);
        coverageGeneration += 1;
        checkpointBoundary = previous;
        committed = false;
        // commit 之後提交的條目只加進了新的 S；依還原後的 S 重新判定。
        for (const { hash, node } of replay) judgeCommittedEntry(hash, node, null);
        // rollback 之前要求的整理不採用：以還原後的涵蓋範圍重新要求一次。
        scheduleCutMaintenance(true);
      },
    };
  };
  /**
   * 檢查點切面內由本機 Orbit identity 寫入、且不在最新已採納檢查點涵蓋範圍內的條目。切面內有條目
   * 讀不到、或 identity 公鑰取不到時拋出。
   */
  const ownUncoveredEntries = async (): Promise<{ hash: string; value: unknown }[]> => {
    // 與寫入器辨認自己條目的方式相同：條目的 clock id 等於本機 Orbit identity 的公鑰。
    const writerKey = (orbitdb?.identity as { publicKey?: unknown } | undefined)?.publicKey;
    if (typeof writerKey !== 'string' || writerKey.length === 0)
      throw new Error('Orbit identity public key is unavailable');
    // 最新檢查點的 heads（邊界條目）在 S 內，但已被這個檢查點涵蓋；更早的涵蓋範圍不在 S 內。
    const boundary = new Set(checkpointBoundary ?? []);
    // 不經 db.log.get：那條路徑的讀取會計入同時進行中的 remote join 的走訪預算。
    const storage = entryStorage as TraversalBudgetStorage | undefined;
    if (storage === undefined) throw new Error('ledger entry storage is unavailable');
    const own: { hash: string; value: unknown }[] = [];
    for (const hash of openedCut().memberHashes()) {
      if (boundary.has(hash) || checkpointCovered.has(hash)) continue;
      const bytes = await storage.getOutsideTraversal(hash);
      if (bytes === undefined) throw new Error('ledger cut entry is unavailable');
      const entry = (await Entry.decode(bytes)) as OrbitLogEntry;
      if (entry.clock.id === writerKey) own.push({ hash, value: entry.payload.value });
    }
    return own;
  };
  const advanceCheckpointBoundary = async (heads: readonly string[]): Promise<void> => {
    const prepared = await prepareCheckpointBoundary(heads);
    prepared.commit();
  };

  return {
    address: db.address,
    add: (value, writeOptions) => writer.add(value, writeOptions),
    setReservedControlAuthority: (authority) => void (reservedControlAuthority = authority),
    setAdmissionCoverageBasis: (basis) => writer.setCoverageBasis(basis),
    onUnstoredAnnouncement: (handler) => {
      unstoredAnnouncementHandlers.add(handler);
      return () => void unstoredAnnouncementHandlers.delete(handler);
    },
    retained: async () => {
      const current = await heads();
      // 起點取本 log 的淘汰邊界：可淘汰的只有它之前的條目，因此這段範圍必定仍在本機。
      return current.length === 0 ? [] : entriesBetween(checkpointBoundary ?? [], current);
    },
    heads,
    entriesBetween,
    entriesByteLength,
    entriesAfter,
    head,
    onUpdate,
    onAdmissionActivity: (handler) => writer.subscribe(handler),
    cancelAdmissionWork: () => writer.cancelCurrent(),
    prepareCheckpointBoundary,
    advanceCheckpointBoundary,
    ledgerCut: () => {
      const current = openedCut();
      const canonical = (hashes: readonly string[]): string[] =>
        [...hashes].sort(compareEntryCidBytes);
      return {
        boundary: checkpointBoundary === null ? null : [...checkpointBoundary],
        members: canonical(current.memberHashes()),
        orphans: canonical(current.orphans()),
        heads: canonical(current.maximal().map(({ hash }) => hash)),
      };
    },
    ledgerCutAtCapacity: () => {
      try {
        openedCut().assertCapacity(1, LEDGER_ENTRY_BLOCK_MAX_BYTES);
        return false;
      } catch (error) {
        if (error instanceof LedgerCutCapacityError) return true;
        throw error;
      }
    },
    ledgerCutNodes: () => ({
      boundary: checkpointBoundary === null ? null : [...checkpointBoundary],
      members: openedCut().memberNodes(),
    }),
    countOwnUncoveredEntries: async () => (await ownUncoveredEntries()).length,
    countOwnUnrebuildableEntries: async () => {
      let count = 0;
      for (const { hash, value } of await ownUncoveredEntries()) {
        if (isCheckpointControlEventValue(value) || isCheckpointAnnouncementValue(value)) continue;
        if (!writer.rebuildableEntry(hash, value)) count += 1;
      }
      return count;
    },
    unsettledOwnEvents: (applied) => writer.unsettledEvents(applied),
    joinPulledEntry: (bytes, source) => {
      const join = (
        db as {
          joinPulledEntry?: (bytes: Uint8Array, source: string) => Promise<PulledLedgerEntryResult>;
        }
      ).joinPulledEntry;
      if (join === undefined)
        return Promise.reject(new Error('bounded database does not expose pulled entry join'));
      return join(bytes, source);
    },
    discardPulledEntries: () => {
      const discard = (db as { discardPulledEntries?: () => Promise<DiscardedPulledEntries> })
        .discardPulledEntries;
      if (discard === undefined)
        return Promise.reject(new Error('bounded database does not expose pulled entry staging'));
      return discard();
    },
    requestHeadsFrom: async (peer) => {
      const request = (db as { requestHeads?: (peer: string) => Promise<boolean> }).requestHeads;
      return request === undefined ? false : request(peer);
    },
    onRemoteJoinShortfall: (handler) => {
      shortfallHandlers.add(handler);
      return () => void shortfallHandlers.delete(handler);
    },
    ledgerCutSettled: async () => {
      // 等候期間可能又排入新的整理；直到佇列尾端不再改變。
      let observed: Promise<void>;
      do {
        observed = cutMaintenance;
        await observed;
      } while (observed !== cutMaintenance);
    },
    onOrphans: (handler) => {
      orphanHandlers.add(handler);
      cutMaintenance = cutMaintenance
        .then(async () => {
          // 訂閱當下的重播只給這個訂閱者，不交給寫入器重新建立（含開庫重建得到的孤兒）。
          await notifyOrphans(
            openedCut()
              .orphans()
              .map((hash): [string, null] => [hash, null]),
            orphanHandlers.has(handler) ? [handler] : [],
          );
        })
        .catch(() => undefined);
      return () => void orphanHandlers.delete(handler);
    },
    close: async () => {
      let failure: unknown;
      try {
        await writer.close();
      } catch (error) {
        failure = error;
      }
      try {
        await db.close();
      } catch (error) {
        failure ??= error;
      }
      try {
        await options.admission.outbox.close();
      } catch (error) {
        failure ??= error;
      }
      try {
        await closeAuxiliaryStorage();
      } catch (error) {
        failure ??= error;
      }
      if (failure !== undefined) throw failure;
    },
    stop: async () => {
      let failure: unknown;
      let databaseClosed = true;
      let orbitdbStopped = true;
      try {
        await writer.close();
      } catch (error) {
        failure = error;
      }
      try {
        await db.close();
      } catch (error) {
        databaseClosed = false;
        failure ??= error;
      }
      try {
        await options.admission.outbox.close();
      } catch (error) {
        failure ??= error;
      }
      try {
        await orbitdb.stop();
      } catch (error) {
        orbitdbStopped = false;
        failure ??= error;
      }
      try {
        await closeAuxiliaryStorage();
      } catch (error) {
        failure ??= error;
      }
      if (!databaseClosed && !orbitdbStopped) {
        const storages = [
          entryStorage,
          headsStorage,
          indexStorage,
          options.accessControllerStorage,
          integrityStorage,
        ];
        const closed = new Set<OrbitStorage>();
        for (const storage of storages) {
          if (storage === undefined || closed.has(storage)) continue;
          closed.add(storage);
          try {
            await storage.close?.();
          } catch {
            /* preserve the first shutdown failure */
          }
        }
      }
      if (!orbitdbStopped) {
        try {
          await orbitdbKeystore?.close();
        } catch {
          /* preserve the first shutdown failure */
        }
      }
      if (failure !== undefined) throw failure;
    },
  };
}

// ── 內容定址塊存取（derived state／cold partition／signer set 塊） ──

/** 定義帳本流程交換的 BlockAccess 資料欄位與約束。 */
export interface BlockAccess {
  /** 寫入 canonical DAG-CBOR bytes、回 CIDv1(dag-cbor)（內容定址） */
  putDagCbor(bytes: Uint8Array): Promise<CID>;
  /** 寫入 opaque bytes、回 CIDv1(raw)（UGC GLB 等非 IPLD 結構內容） */
  putRaw(bytes: Uint8Array): Promise<CID>;
  /** 僅在提供的 CID digest 與精確 bytes 相符時寫入 raw 或 IPLD block。 */
  putExact?(cid: CID, bytes: Uint8Array): Promise<boolean>;
  /** timeout 內取回；缺塊／逾時回 null（呼叫端決定 defer／降級） */
  get(cid: CID, timeoutMs: number, maxBytes?: number): Promise<Uint8Array | null>;
  /**
   * 只讀本機內容儲存：內容儲存回報本機有這個塊時，在 timeout 內讀取一次並比對 CID，相符且不超過
   * maxBytes 時回 bytes。本機沒有、內容儲存無法回報本機有無、這個 CID 的刪除與重取正在進行、讀取出錯、
   * 與 CID 不符或逾時都回 null；不刪除、不重取，也不更動 localReadFailureOf 的摘要。
   */
  getLocal?(cid: CID, timeoutMs: number, maxBytes?: number): Promise<Uint8Array | null>;
  /**
   * 這個 CID 最近一次 get 遇到的本機內容儲存故障摘要（本機 bytes 與 CID 不符，接著是刪除失敗或重取
   * 的結果；或讀取例外，接著是再讀一次的結果）。get 的期限在刪除與重取結束前到時是
   * `local-block-mismatch; repair-unfinished`，修復結束時換成它的結果。沒有紀錄、之後的 get 已取回
   * 正確 bytes，或修復時本機已沒有這個塊而摘要是 repair-unfinished 時回 null。摘要只含固定代碼、
   * 錯誤名稱與字串 code。
   */
  localReadFailureOf?(cid: CID): string | null;
  /** 冪等 pin（已 pin 略過） */
  pin(cid: CID): Promise<void>;
}

/** createBlockAccess 保留本機內容儲存故障摘要的 CID 數上限；超過時捨棄最舊的一筆。 */
const LOCAL_BLOCK_FAILURE_MEMORY = 32;

/**
 * 一次讀取的結果：取回的 bytes、取不到（缺塊、逾時、中止、超過大小、形狀不符），或故障（bytes 與
 * CID 不符，或讀取拋出中止、逾時以外的例外）。
 */
type BlockReadOutcome =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'mismatch' }
  | { readonly kind: 'error'; readonly error: unknown };

const BLOCK_UNAVAILABLE: BlockReadOutcome = Object.freeze({ kind: 'unavailable' });
const BLOCK_MISMATCH: BlockReadOutcome = Object.freeze({ kind: 'mismatch' });
/** 讀取的期限先到、刪除與重取還在進行時的故障摘要。 */
const REPAIR_UNFINISHED = 'local-block-mismatch; repair-unfinished';

/**
 * 內容儲存錯誤的摘要：固定的階段代碼，加上錯誤名稱與字串 code（各自只在符合識別字形狀時帶入）。
 * 錯誤訊息不帶入：檔案型儲存的訊息可能含本機路徑。
 */
function storageErrorSummary(stage: string, error: unknown): string {
  const name =
    error instanceof Error && /^[A-Za-z]\w{0,63}$/u.test(error.name) ? error.name : 'Error';
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^[A-Za-z][\w-]{0,31}$/u.test(code)
    ? `${stage}: ${name} ${code}`
    : `${stage}: ${name}`;
}

/** 例外是否屬於中止或逾時（呼叫端取消、期限到、或底層以 AbortError／TimeoutError 回報）。 */
function isAbortOrTimeout(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
  );
}

/**
 * 等 work 完成；signal 先中止時回 fallback（work 照常跑完，這次呼叫捨棄它的結果）。
 *
 * @param work 要等待的工作；不得 reject。
 * @param signal 呼叫端的期限。
 * @param fallback 期限先到時的回傳值。
 * @returns work 的結果或 fallback。
 */
function settleBefore<T>(work: Promise<T>, signal: AbortSignal, fallback: T): Promise<T> {
  if (signal.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolve) => {
    const onAbort = (): void => resolve(fallback);
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then((value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    });
  });
}

/**
 * 以 LedgerIpfs 實作 BlockAccess。get 讀到與 CID 不符的本機 bytes 時，刪除本機的這個塊（不改變 pin
 * 紀錄）並在同一個期限內重取一次，重取得到的 bytes 同樣經 CID 比對。同一 CID 並行的 get 共用一次
 * 刪除與重取，後到的在自己的期限內等它的結果；發起的 get 等刪除也只等到自己的期限，期限先到時回
 * null，刪除在背景完成、不重取，下一次 get 向網路取。不同 CID 的修復各自進行。讀取拋出中止、逾時
 * 以外的例外時不刪除，在同一個期限內
 * 再讀一次。`blockstore.has` 回報本機沒有這個塊時，兩種情形都直接回 null，不刪除、不重取、不重讀。
 * 這些步驟之後取不到時回 null，故障摘要由 localReadFailureOf 取得。getLocal 只在 `blockstore.has`
 * 回報本機有這個塊時讀一次；沒有 `blockstore.has` 時一律回 null。
 */
export function createBlockAccess(ipfs: LedgerIpfs): BlockAccess {
  const put = async (cid: CID, bytes: Uint8Array): Promise<CID> => {
    if (bytes.byteLength > LEDGER_CONTENT_BLOCK_MAX_BYTES)
      throw new RangeError('ledger content block too large');
    await ipfs.blockstore.put(MultiformatsCID.parse(cid), bytes);
    return cid;
  };
  const failures = new Map<CID, string>();
  const remember = (cid: CID, summary: string): void => {
    failures.delete(cid);
    failures.set(cid, summary);
    for (const oldest of failures.keys()) {
      if (failures.size <= LOCAL_BLOCK_FAILURE_MEMORY) break;
      failures.delete(oldest);
    }
  };
  const readOnce = async (
    cid: CID,
    parsed: MultiformatsCID,
    maxBytes: number,
    owner: AbortController,
    signal: AbortSignal,
  ): Promise<BlockReadOutcome> => {
    try {
      const source = await ipfs.blockstore.get(parsed, { signal });
      if (source instanceof Uint8Array) {
        if (source.byteLength > maxBytes) return BLOCK_UNAVAILABLE;
        return cidMatchesBytes(cid, source) ? { kind: 'bytes', bytes: source } : BLOCK_MISMATCH;
      }
      if (typeof source !== 'object' || source === null || !(Symbol.asyncIterator in source))
        return BLOCK_UNAVAILABLE;
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of source as AsyncIterable<unknown>) {
        if (!(chunk instanceof Uint8Array)) return BLOCK_UNAVAILABLE;
        total += chunk.byteLength;
        if (total > maxBytes) {
          owner.abort();
          return BLOCK_UNAVAILABLE;
        }
        chunks.push(chunk);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return cidMatchesBytes(cid, bytes) ? { kind: 'bytes', bytes } : BLOCK_MISMATCH;
    } catch (error) {
      return isAbortOrTimeout(error, signal) ? BLOCK_UNAVAILABLE : { kind: 'error', error };
    }
  };
  /**
   * 內容儲存回報本機沒有這個塊時回 'absent'（讀到的 bytes 或例外來自向網路取塊）；沒有 has、或回報
   * 有時回 'present'；檢查拋出時回故障摘要。
   */
  const localPresence = async (
    parsed: MultiformatsCID,
  ): Promise<'present' | 'absent' | { summary: string }> => {
    try {
      return ipfs.blockstore.has !== undefined && !(await ipfs.blockstore.has(parsed))
        ? 'absent'
        : 'present';
    } catch (error) {
      return { summary: storageErrorSummary('local-block-check-failed', error) };
    }
  };
  /** 刪除本機的這個塊；本機沒有時回 'absent'，檢查或刪除失敗時回故障摘要。 */
  const discardLocal = async (
    parsed: MultiformatsCID,
  ): Promise<'discarded' | 'absent' | { summary: string }> => {
    const presence = await localPresence(parsed);
    if (presence !== 'present') return presence;
    const discard =
      ipfs.discardLocalBlock?.bind(ipfs) ??
      (ipfs.blockstore.delete === undefined
        ? undefined
        : async (key: unknown) => void (await ipfs.blockstore.delete!(key)));
    if (discard === undefined) return { summary: 'local-block-delete-unsupported' };
    try {
      await discard(parsed);
      return 'discarded';
    } catch (error) {
      return { summary: storageErrorSummary('local-block-delete-failed', error) };
    }
  };
  /**
   * 進行中的刪除與重取；同一 CID 同時只有一筆。result 是修復的結果，deleteSettled 在刪除（含本機
   * 有無的檢查）結束時 settled。
   */
  const repairs = new Map<
    CID,
    { readonly result: Promise<Uint8Array | null>; readonly deleteSettled: Promise<true> }
  >();
  /**
   * 刪除本機與 CID 不符的塊並以發起這次修復的讀取的期限重取一次（大小上限取
   * LEDGER_CONTENT_BLOCK_MAX_BYTES，由各呼叫端再比對自己的上限）。期限在刪除完成前到時，刪除照常
   * 完成、不重取。結束時記下結果的故障摘要並回 null，取回正確 bytes 時清除摘要並回 bytes；本機已沒有
   * 這個塊時只清除「修復未完成」的摘要。
   */
  const startRepair = (
    cid: CID,
    parsed: MultiformatsCID,
    owner: AbortController,
    signal: AbortSignal,
  ): { readonly result: Promise<Uint8Array | null>; readonly deleteSettled: Promise<true> } => {
    let deleteDone!: () => void;
    const deleteSettled = new Promise<true>((resolve) => (deleteDone = () => resolve(true)));
    const result = (async (): Promise<Uint8Array | null> => {
      const discarded = await discardLocal(parsed);
      deleteDone();
      if (discarded === 'absent') {
        if (failures.get(cid) === REPAIR_UNFINISHED) failures.delete(cid);
        return null;
      }
      if (discarded !== 'discarded') {
        remember(cid, `local-block-mismatch; ${discarded.summary}`);
        return null;
      }
      if (signal.aborted) {
        remember(cid, 'local-block-mismatch; refetch-unavailable');
        return null;
      }
      const refetched = await readOnce(cid, parsed, LEDGER_CONTENT_BLOCK_MAX_BYTES, owner, signal);
      if (refetched.kind === 'bytes') {
        failures.delete(cid);
        return refetched.bytes;
      }
      const retry =
        refetched.kind === 'unavailable'
          ? 'refetch-unavailable'
          : refetched.kind === 'mismatch'
            ? 'refetched-block-mismatch'
            : storageErrorSummary('refetch-failed', refetched.error);
      remember(cid, `local-block-mismatch; ${retry}`);
      return null;
    })().finally(() => repairs.delete(cid));
    const entry = { result, deleteSettled };
    repairs.set(cid, entry);
    return entry;
  };
  /** 讀取參數合格時回解析後的 CID：maxBytes 是 0 到內容塊上限之間的安全整數、CID 解析得出。 */
  const parseRead = (cid: CID, maxBytes: number): MultiformatsCID | null => {
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      maxBytes > LEDGER_CONTENT_BLOCK_MAX_BYTES
    )
      return null;
    try {
      return MultiformatsCID.parse(cid);
    } catch {
      return null;
    }
  };
  return {
    putDagCbor: (bytes) => put(cidOfDagCborBytes(bytes), bytes),
    putRaw: (bytes) => put(cidOfRawBytes(bytes), bytes),
    putExact: async (cid, bytes) => {
      if (!cidMatchesBytes(cid, bytes)) return false;
      await put(cid, bytes);
      return true;
    },
    getLocal: async (cid, timeoutMs, maxBytes = LEDGER_CONTENT_BLOCK_MAX_BYTES) => {
      const parsed = parseRead(cid, maxBytes);
      if (parsed === null || ipfs.blockstore.has === undefined || repairs.has(cid)) return null;
      if ((await localPresence(parsed)) !== 'present') return null;
      const owner = new AbortController();
      const deadline = createDeadlineSignal(timeoutMs, owner.signal);
      try {
        const read = await readOnce(cid, parsed, maxBytes, owner, deadline.signal);
        return read.kind === 'bytes' ? read.bytes : null;
      } finally {
        deadline.dispose();
      }
    },
    get: async (cid, timeoutMs, maxBytes = LEDGER_CONTENT_BLOCK_MAX_BYTES) => {
      const parsed = parseRead(cid, maxBytes);
      if (parsed === null) return null;
      const owner = new AbortController();
      const deadline = createDeadlineSignal(timeoutMs, owner.signal);
      try {
        const first = await readOnce(cid, parsed, maxBytes, owner, deadline.signal);
        if (first.kind === 'bytes') {
          failures.delete(cid);
          return first.bytes;
        }
        if (first.kind === 'unavailable') return null;
        if (first.kind === 'mismatch') {
          // 同一 CID 已有進行中的刪除與重取時，在自己的期限內等它的結果。沒有時由這次讀取發起：刪除要
          // 取內容儲存的鎖、不受期限約束，只等到期限；刪除結束後的重取以同一個期限進行，等它結束。
          const running = repairs.get(cid);
          const repair = running ?? startRepair(cid, parsed, owner, deadline.signal);
          const repaired =
            running !== undefined
              ? await settleBefore(running.result, deadline.signal, null)
              : (await settleBefore(repair.deleteSettled, deadline.signal, false))
                ? await repair.result
                : null;
          // 期限先到、修復還在進行：記下修復未完成，修復結束時以結果取代。
          if (repaired === null && repairs.get(cid) === repair) remember(cid, REPAIR_UNFINISHED);
          return repaired !== null && repaired.byteLength <= maxBytes ? repaired : null;
        }
        // 本機沒有這個塊時，例外來自向網路取塊：與取不到相同。
        if ((await localPresence(parsed)) === 'absent') return null;
        // 讀取例外可能是暫時性的，本機的塊可能是唯一的副本：不刪除，再讀一次。
        const reread = await readOnce(cid, parsed, maxBytes, owner, deadline.signal);
        if (reread.kind === 'bytes') {
          failures.delete(cid);
          return reread.bytes;
        }
        const retry =
          reread.kind === 'unavailable'
            ? 'reread-unavailable'
            : reread.kind === 'mismatch'
              ? 'reread-block-mismatch'
              : storageErrorSummary('reread-failed', reread.error);
        remember(cid, `${storageErrorSummary('local-block-read-failed', first.error)}; ${retry}`);
        return null;
      } finally {
        deadline.dispose();
      }
    },
    localReadFailureOf: (cid) => failures.get(cid) ?? null,
    pin: async (cid) => {
      const parsed = MultiformatsCID.parse(cid);
      if (await ipfs.pins.isPinned(parsed)) return;
      // pins.add 回 AsyncIterable——drain 完成才算 pin 完
      for await (const _ of ipfs.pins.add(parsed)) void _;
    },
  };
}
