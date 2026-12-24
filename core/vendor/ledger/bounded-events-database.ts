/**
 * OrbitDB Events 的窄版 database adapter：保留 core Log/Sync wire 相容性，但將每個
 * remote head 的 join 包在 traversal quota，並在 Log 建立前 seed checkpoint index。
 */
import { Entry, Log, type OrbitEventsDb, type OrbitStorage } from '@orbitdb/core';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import {
  LEDGER_ENTRY_BLOCK_MAX_BYTES,
  LedgerTraversalQuotaError,
  TraversalBudgetStorage,
  canonicalEntryBlockHash,
  canonicalEntryHash,
} from './bounded-storage';
import { BoundedSync } from './bounded-sync';
import { parseCanonicalCidString } from './content-cid';
import { ledgerOperationAdmissionFailure } from './ledger-admission';
import {
  LEDGER_ADMISSION_V1,
  LedgerEventNotAdmissibleError,
  admissionBaseDigest,
  requiredAdmissionBits,
  type LedgerAdmissionScheme,
  type LedgerOrbitBaseEntry,
  validateCanonicalLedgerEntryBytes,
} from './ledger-entry-admission';
import { LedgerEntryProtectionRegistry } from './ledger-entry-protection';
import {
  LedgerCheckpointBoundaryEntryMissingError,
  LedgerStoragePoisonedError,
} from './ledger-resync-required';
import {
  LedgerCutCapacityError,
  LedgerCutViolationError,
  type LedgerCutReader,
} from './ledger-cut';
import { cidOfBytes } from './state-codec';

type Listener = (...args: unknown[]) => void;

function compareLedgerEntries(left: OrbitEntry, right: OrbitEntry): number {
  const time = left.clock.time - right.clock.time;
  if (time !== 0) return time;
  if (left.clock.id !== right.clock.id) return left.clock.id < right.clock.id ? -1 : 1;
  const a = MultiformatsCID.parse(canonicalEntryHash(left.hash), base58btc).bytes;
  const b = MultiformatsCID.parse(canonicalEntryHash(right.hash), base58btc).bytes;
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index++) {
    const difference = a[index]! - b[index]!;
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

class LocalEmitter {
  /** Event name 至 observers 的本地集合。 */
  private readonly listeners = new Map<string, Set<Listener>>();
  on(name: string, listener: Listener): this {
    const set = this.listeners.get(name) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(name, set);
    return this;
  }
  off(name: string, listener: Listener): this {
    this.listeners.get(name)?.delete(listener);
    return this;
  }
  emit(name: string, ...args: unknown[]): boolean {
    const listeners = [...(this.listeners.get(name) ?? [])];
    for (const listener of listeners) {
      try {
        listener(...args);
      } catch {
        // 一個 observer 不得阻止其後的 durable-state consumers 收到已 commit entry。
      }
    }
    return listeners.length > 0;
  }
}

interface AccessController {
  canAppend(entry: unknown): Promise<boolean>;
  close?(): Promise<void>;
  drop?(): Promise<void>;
  type: string;
  write?: readonly string[];
}

interface DatabaseParams {
  ipfs: Parameters<typeof BoundedSync>[0]['ipfs'];
  identity: unknown;
  address: string;
  name: string;
  access: AccessController;
  meta?: unknown;
  headsStorage: OrbitStorage;
  entryStorage: OrbitStorage;
  indexStorage: OrbitStorage;
  syncAutomatically?: boolean;
  onUpdate?: (log: OrbitLog, entry: OrbitEntry) => void | Promise<void>;
  encryption?: unknown;
}

interface OrbitEntry {
  hash: string;
  id: string;
  clock: { id: string; time: number };
  payload: { op: string; key: string | null; value: unknown };
  next: string[];
  refs: string[];
}

/** 單一 ledger entry 可直接引用的 parent links 上限。 */
export const LEDGER_ENTRY_MAX_NEXT_LINKS = 64;
/** 單一 ledger entry 可攜帶的 skip/reference links 上限。 */
export const LEDGER_ENTRY_MAX_REFERENCE_LINKS = 128;
/** 同時可接受的 OrbitDB frontier heads 數上限。 */
export const LEDGER_HEADS_MAX = 64;
/** Canonical heads metadata 的編碼 byte 上限。 */
export const LEDGER_HEADS_VALUE_MAX_BYTES = 65_536;
/**
 * 逐筆取回條目（依時鐘、hash 升冪）時，「本機切面加上記憶體暫存的條目」極大元素個數的上限。合併
 * 條目排在它合併的各筆之後，還沒等到合併條目時這個個數可以多於 {@link LEDGER_HEADS_MAX}；這段期間
 * 條目只放在記憶體暫存，不寫入儲存。取 {@link LEDGER_HEADS_MAX} 的 4 倍。
 */
export const LEDGER_PULL_HEADS_HARD_MAX = 256;
/**
 * 逐筆取回條目的記憶體暫存位元組上限（各筆條目 bytes 長度合計）。取單一來源每個窗口受理的條目
 * 請求數（8）乘單一回應框的上限（1 MiB）；單一來源每個窗口實際送出的回應另有 4 MiB 的位元組預算，
 * 實測合計恰為這個量的條目要三個窗口才送完。來源額度用完時暫存可以保留到下一個窗口接著累積，仍以這個值
 * 為界。
 */
export const LEDGER_PULL_STAGED_MAX_BYTES = 8_388_608;

interface StagedEntry {
  hash: string;
  bytes: Uint8Array;
}

/** rollback 本身失敗代表 storage 狀態不可再信任，runtime 必須 fail-closed。 */
export class LedgerJoinRollbackError extends Error {}

function requireRollback(
  storage: OrbitStorage,
  label: string,
): asserts storage is OrbitStorage & {
  del(key: string): Promise<void>;
} {
  if (storage.del === undefined)
    throw new Error(`${label} storage does not support atomic rollback`);
}

async function restoreValue(
  storage: OrbitStorage & { del(key: string): Promise<void> },
  key: string,
  previous: Uint8Array | undefined,
): Promise<void> {
  if (previous === undefined) await storage.del(key);
  else await storage.put(key, previous);
}

/**
 * 「這一批條目正在寫入」紀錄在 entry-integrity 儲存的鍵。值是這一批裡寫入前不在條目儲存的條目 hash
 * （JSON 字串陣列）。一次寫入多筆新條目之前寫入，整批（條目、index、heads）寫完才移除；開庫時紀錄
 * 還在，代表上一次寫入沒有做完。
 */
export const LEDGER_PENDING_BATCH_KEY = '__open4wd_ledger_pending_batch_v1__';

function encodePendingBatch(hashes: readonly string[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(hashes));
}

/** 解出紀錄列出的條目 hash；內容不是 canonical 條目 hash 的非空陣列時回 null。 */
function decodePendingBatch(bytes: Uint8Array): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const hashes: string[] = [];
  for (const hash of parsed) {
    if (typeof hash !== 'string' || parseCanonicalCidString(hash, 'base58btc') === null)
      return null;
    hashes.push(hash);
  }
  return hashes;
}

/**
 * 開庫時收回上一次沒有寫完的一批條目：「這一批條目正在寫入」的紀錄還在時，把它列出的條目自條目
 * 儲存移除，再移除紀錄。必須在讀取條目儲存（預先提供的邊界條目、邊界驗證與重建）之前呼叫。
 * 紀錄列出的都是那一次寫入前不在本機的條目，移除後條目儲存回到那一次寫入之前的內容；它們之後
 * 由來源重新取得。移除到一半再中斷時紀錄仍在，下一次開庫重做。
 *
 * @param storages 條目儲存（entry），與存放紀錄的 entry-integrity 儲存（journal）。
 * @returns 移除的條目數；沒有紀錄時為 0。
 * @throws LedgerStoragePoisonedError 紀錄無法解讀：無從得知哪些條目只寫了一半。
 */
export async function recoverInterruptedLedgerBatch(storages: {
  entry: OrbitStorage;
  journal: OrbitStorage;
}): Promise<number> {
  const record = await storages.journal.get(LEDGER_PENDING_BATCH_KEY);
  if (record === undefined) return 0;
  const hashes = decodePendingBatch(record);
  if (hashes === null)
    throw new LedgerStoragePoisonedError(
      'pending ledger batch record is unreadable; explicit local ledger cache rebuild required',
    );
  requireRollback(storages.entry, 'entry');
  requireRollback(storages.journal, 'integrity');
  let removed = 0;
  for (const hash of hashes) {
    if ((await storages.entry.get(hash)) === undefined) continue;
    await storages.entry.del(hash);
    removed += 1;
  }
  await storages.journal.del(LEDGER_PENDING_BATCH_KEY);
  return removed;
}

/**
 * 將已完整驗證／編碼的一批條目一次提交；任一步驟失敗即還原 entry、index、heads。
 *
 * 條目儲存沒有「一次寫入多筆」的原子操作，行程可能在兩筆之間中斷。這一批有兩筆以上寫入前不在
 * 條目儲存的條目時，先在 journal 寫下「這一批條目正在寫入」的紀錄（列出那些條目），heads 寫完才
 * 移除；開庫時由 {@link recoverInterruptedLedgerBatch} 收回沒有寫完的一批。只有一筆新條目時不寫
 * 紀錄：單筆寫入本身不會停在一半，而且呼叫端已判定加入它之後 heads 不超過上限。
 *
 * @param staged 尚未對 log 可見的 entries。
 * @param headBytes 新 head metadata。
 * @param storages OrbitDB 三層 storage，以及存放「正在寫入」紀錄的 entry-integrity 儲存（journal）。
 */
export async function commitJoinedEntriesAtomically(
  staged: readonly StagedEntry[],
  headBytes: Uint8Array,
  storages: {
    entry: OrbitStorage;
    index: OrbitStorage;
    heads: OrbitStorage;
    journal: OrbitStorage;
  },
): Promise<void> {
  requireRollback(storages.entry, 'entry');
  requireRollback(storages.index, 'index');
  requireRollback(storages.heads, 'heads');
  requireRollback(storages.journal, 'integrity');
  const previousEntries = new Map<string, Uint8Array | undefined>();
  const previousIndexes = new Map<string, Uint8Array | undefined>();
  for (const entry of staged) {
    previousEntries.set(entry.hash, await storages.entry.get(entry.hash));
    previousIndexes.set(entry.hash, await storages.index.get(entry.hash));
  }
  const previousHeads = await storages.heads.get('heads');
  const fresh = staged
    .map(({ hash }) => hash)
    .filter((hash) => previousEntries.get(hash) === undefined);
  const journaled = fresh.length > 1;
  const touched: {
    storage: OrbitStorage & { del(key: string): Promise<void> };
    key: string;
    previous: Uint8Array | undefined;
  }[] = [];
  /** 紀錄的寫入已經開始（不論有沒有成功）：還原時要確定它不留下。 */
  let journalStarted = false;
  try {
    if (journaled) {
      journalStarted = true;
      await storages.journal.put(LEDGER_PENDING_BATCH_KEY, encodePendingBatch(fresh));
    }
    for (const entry of staged) {
      touched.push({
        storage: storages.entry,
        key: entry.hash,
        previous: previousEntries.get(entry.hash),
      });
      await storages.entry.put(entry.hash, entry.bytes);
    }
    for (const entry of staged) {
      touched.push({
        storage: storages.index,
        key: entry.hash,
        previous: previousIndexes.get(entry.hash),
      });
      await storages.index.put(entry.hash, new Uint8Array([1]));
    }
    touched.push({ storage: storages.heads, key: 'heads', previous: previousHeads });
    await storages.heads.put('heads', headBytes);
    // 紀錄最後移除：移除失敗時整批還原，不留下「已寫完、紀錄卻還在」而在下一次開庫被收回的狀態。
    if (journaled) await storages.journal.del(LEDGER_PENDING_BATCH_KEY);
  } catch (cause) {
    const rollbackFailures: unknown[] = [];
    for (const item of touched.reverse()) {
      try {
        await restoreValue(item.storage, item.key, item.previous);
      } catch (error) {
        rollbackFailures.push(error);
      }
    }
    // 條目都還原之後才移除紀錄；紀錄移不掉時，之後單筆寫入的同一批條目會在下一次開庫被收回，
    // 所以視同還原失敗。
    if (journalStarted)
      try {
        await storages.journal.del(LEDGER_PENDING_BATCH_KEY);
      } catch (error) {
        rollbackFailures.push(error);
      }
    if (rollbackFailures.length > 0)
      throw new LedgerJoinRollbackError('ledger join rollback failed', {
        cause: new AggregateError([cause, ...rollbackFailures]),
      });
    throw cause;
  }
}

/** 驗證 entry links 數量、canonical CID、唯一性與禁止 self-link。 */
export function validateLedgerEntryLinks(entry: Pick<OrbitEntry, 'hash' | 'next' | 'refs'>): void {
  if (entry.next.length > LEDGER_ENTRY_MAX_NEXT_LINKS)
    throw new RangeError('ledger entry has too many next links');
  if (entry.refs.length > LEDGER_ENTRY_MAX_REFERENCE_LINKS)
    throw new RangeError('ledger entry has too many reference links');
  const links = new Set<string>();
  for (const hash of [...entry.next, ...entry.refs]) {
    if (typeof hash !== 'string' || parseCanonicalCidString(hash, 'base58btc') === null)
      throw new Error('ledger entry contains an invalid link');
    if (hash === entry.hash || links.has(hash))
      throw new Error('ledger entry contains a duplicate or self link');
    links.add(hash);
  }
}

interface OrbitLog {
  id: string;
  get(hash: string): Promise<OrbitEntry | undefined>;
  iterator(options?: Record<string, unknown>): AsyncIterable<OrbitEntry>;
  heads(): Promise<OrbitEntry[]>;
  close(): Promise<void>;
  clear(): Promise<void>;
  storage: OrbitStorage;
  encryption: {
    replication?: { decrypt?: unknown };
    data?: { decrypt?: unknown };
  };
}

interface SyncInstance {
  add(entry: OrbitEntry): Promise<void>;
  fetchEntry(hash: string, peer: string): Promise<Uint8Array>;
  start(): Promise<void>;
  stop(): Promise<void>;
  peers: Set<string>;
  requestHeads(peer: string): Promise<boolean>;
}

/** 建立 bounded Orbit Events adapter 的 storage、checkpoint 與 admission 選項。 */
export interface BoundedEventsDatabaseOptions {
  entryStorage: TraversalBudgetStorage;
  checkpointBoundary: () => readonly string[] | null;
  /**
   * 開庫時預先提供的檢查點邊界條目 bytes：條目儲存還沒有邊界條目的節點（以簽章鏈信任某一代檢查點
   * 為起點）由此取得。提供時必須恰好是 checkpointBoundary 的每一筆（順序不拘），每一筆都經過與
   * 本機既有邊界條目相同的驗證（canonical validator 含准入工作量、帳本位址、access controller、
   * 條目簽章）；全部通過才寫入條目儲存，否則拋 {@link LedgerCheckpointBoundarySeedError}、
   * 條目儲存維持原狀。省略時不寫入任何條目。
   */
  checkpointBoundarySeed?: readonly Uint8Array[];
  integrityStorage: OrbitStorage;
  entryProtection?: LedgerEntryProtectionRegistry;
  admissionScheme?: LedgerAdmissionScheme;
  /** 目前精確帳本位址；OrbitDB open 後立即可取得 genesis。 */
  ledgerAddress?: () => string | null;
  /** Unit-test seam；production 一律省略並使用 canonical Admission validator。 */
  validateEntryBytes?: (
    bytes: Uint8Array,
    expectedCid: string,
    scheme: LedgerAdmissionScheme,
  ) => Promise<ValidatedLedgerEntryBytes>;
  /**
   * Unit-test seam：縮小逐筆取回條目的記憶體暫存位元組上限；production 一律省略並使用
   * {@link LEDGER_PULL_STAGED_MAX_BYTES}。值大於正式上限時開庫失敗。
   */
  pulledStagedMaxBytes?: number;
  /** metadata/coverage rebuild 完成前由 openOrbitEventLog 延後啟動網路同步。 */
  deferSynchronizationStart?: boolean;
  /** 組裝層提供的 authenticated PeerId string parser。 */
  peerTargetFromString?: (peer: string) => unknown | Promise<unknown>;
  /**
   * 目前的檢查點切面 S（LEDGER-R-045）；由 orbit-log 持有並在開庫算出前回 undefined。
   * {@link reconcileLedgerCut} 依它整理 heads 與 index；join 與本機提交的判定也讀這裡。
   * 未提供或回 undefined 時，join、本機提交與 prepare 一律拒絕（fail-closed）。
   */
  ledgerCut?: () => LedgerCutReader | undefined;
  /** 條目是否已被最新檢查點涵蓋（K 的祖先）；已涵蓋的條目重送時視為已存在，當 parent 時為 stale。 */
  isCheckpointCovered?: (hash: string) => boolean;
  /**
   * join 或本機提交的 storage commit 成功後、update 事件之前，以拓撲順序同步交出新條目；
   * 由切面的持有者把它們加入 S（S 唯一的成長點）。
   */
  onCutCommitted?: (entries: readonly CutStoredEntry[]) => void;
  /**
   * 保留批次判定（LEDGER-R-110）：S 加入這一批後筆數或位元組數會超過業務上限、但都未超過硬上限時，
   * 以拓撲順序同步交出整批條目（遠端 join 的 head 加同批祖先，或本機提交的一筆）；回 true 才可佔用
   * 保留區。join 與本機提交共用。未提供時沒有保留類別，超過業務上限一律拒絕。
   */
  reservedBatch?: (entries: readonly CutCommittedEntry[]) => boolean;
  /**
   * 遠端 join 的一批條目，切面容量是第一個不通過的檢查時（LEDGER-R-046），以拓撲順序同步交出整批。
   * 交出時每一筆都已通過 canonical validator、access controller、條目簽章與切面判定；排在容量之後
   * 的 heads 數上限與儲存層提交還沒有執行，不保證容量足夠時這一批就會被收下。整批仍不落盤，錯誤
   * 照常拋回。本機提交、逐筆取回的條目與其他原因的拒絕不呼叫。訂閱者拋出的錯誤會被忽略。
   */
  onCapacityRejected?: (entries: readonly CutCommittedEntry[]) => void;
  /**
   * 遠端 heads 的祖先補不齊而整批被拒時，以來源同步通知：向來源取祖先失敗（來源沒有、額度用完或
   * 逾時），或單次走訪到達筆數或位元組上限。條目本身不合格而被拒時不呼叫；逐筆取回的條目不向來源
   * 取祖先，也不呼叫。訂閱者拋出的錯誤會被忽略。
   */
  onRemoteJoinShortfall?: (source: string) => void;
}

/**
 * 逐筆取回的條目的收件結果。
 *
 * - committed：這一筆與先前暫存的條目已一次寫入儲存並進入切面，written 是這次寫入的筆數。
 * - staged：這一筆已通過驗證與切面判定，但寫入後 heads 的個數或 metadata 位元組數會超過上限，
 *   先放在記憶體暫存；儲存與切面都沒有改變。同一筆再送一次時仍回 staged。
 * - present：本機已有（在切面內或已被檢查點涵蓋）。
 * - capacity：切面容量不足而沒有收下。
 * - invalid：條目沒有通過驗證或切面判定（無法解讀、不屬於本帳本、存取控制或簽章不過、parent 不在
 *   切面也不在暫存、時鐘不符）。
 *
 * 以下三種與條目是否合格無關，條目都沒有收下：
 *
 * - local-limit：加入暫存後極大元素會超過 {@link LEDGER_PULL_HEADS_HARD_MAX}，或暫存會超過
 *   {@link LEDGER_PULL_STAGED_MAX_BYTES}；暫存維持原狀。
 * - unverified：存取控制或簽章的驗證途中失敗（沒有得到通過或不通過的結論）。
 * - stale：本機切面在暫存期間換過（採納了新的一代，或還原到先前的一代），暫存的條目已接不上，
 *   暫存已清空。
 */
export type PulledLedgerEntryResult =
  | {
      readonly outcome: 'committed';
      /** 條目 hash。 */
      readonly hash: string;
      /** 條目的時鐘。 */
      readonly time: number;
      /** 這次寫入儲存的筆數（這一筆加上先前暫存的各筆）。 */
      readonly written: number;
    }
  | {
      readonly outcome: 'staged' | 'present';
      /** 條目 hash。 */
      readonly hash: string;
      /** 條目的時鐘。 */
      readonly time: number;
    }
  | { readonly outcome: 'capacity' | 'invalid' | 'local-limit' | 'unverified' | 'stale' };

/** 丟棄逐筆取回條目的記憶體暫存時，暫存當時的內容。 */
export interface DiscardedPulledEntries {
  /**
   * 被丟棄的條目數；0 表示沒有條目被丟棄（暫存本來就是空的，或暫存的條目在這期間都已由別的路徑
   * 進入切面）。
   */
  readonly staged: number;
  /**
   * 「本機切面加暫存」的極大元素之中，由這個來源在這一次取回中送來的（已寫入、本機已有或仍在暫存）
   * 是否已經多於 {@link LEDGER_HEADS_MAX}，或它們的 heads metadata 是否已經超過
   * {@link LEDGER_HEADS_VALUE_MAX_BYTES}。本機自己另有的極大元素不計入。
   */
  readonly exceedsHeadsLimit: boolean;
}

/** join 的來源與它可用的手段。 */
interface JoinMode {
  /** 送來條目的節點；本機提交為 null。 */
  readonly source: string | null;
  /** 本機沒有的 parent 是否向來源取。 */
  readonly fetchAncestors: boolean;
  /** 只因切面容量被拒時是否把整批交給 onCapacityRejected。 */
  readonly handOffCapacity: boolean;
}

/**
 * 向一個來源逐筆取回條目的進度：這個來源送來過的條目，以及其中已通過驗證與切面判定、還沒有寫入
 * 儲存的記憶體暫存。
 */
interface PulledStaging {
  /** 提供這些條目的節點；換來源時整份丟棄。 */
  readonly source: string;
  /** 這個來源送來、已寫入、本機已有或仍在暫存的條目 hash。 */
  readonly seen: Set<string>;
  /** 暫存條目依加入順序（parent 一定排在前面）。 */
  readonly entries: Map<string, { readonly entry: OrbitEntry; readonly bytes: Uint8Array }>;
  /** 暫存條目引用為 parent 的全部 hash。 */
  readonly parents: Set<string>;
  /** 暫存條目中沒有被其他暫存條目引用為 parent 的 hash。 */
  readonly maximal: Set<string>;
  /** 暫存條目 bytes 長度合計。 */
  bytes: number;
  /** 上一次判定時的切面與它的條目數；任一個不同就重新判定整份暫存。 */
  cut: LedgerCutReader;
  cutSize: number;
}

/** 一次 join 的經過，供呼叫端分辨失敗的性質。 */
interface JoinTrace {
  /** 向來源取祖先失敗（來源沒有、額度用完或逾時）。 */
  shortfall: boolean;
  /** 已通過全部判定、開始寫入儲存。 */
  reachedCommit: boolean;
  /** 判定途中讀取本機的條目儲存或索引失敗（不是條目的問題）。 */
  localReadFailed?: boolean;
  /** 存取控制或簽章的驗證途中失敗：沒有得到通過或不通過的結論。 */
  verificationFailed?: boolean;
}

/** 交給保留批次判定與容量拒絕通知的條目內容。 */
export interface CutCommittedEntry {
  readonly hash: string;
  readonly next: readonly string[];
  readonly clock: { readonly id: string; readonly time: number };
  readonly payload: { readonly value: unknown };
}

/** 交給 {@link BoundedEventsDatabaseOptions.onCutCommitted} 的已提交條目。 */
export interface CutStoredEntry extends CutCommittedEntry {
  /** 寫入條目儲存的 bytes 長度。 */
  readonly byteLength: number;
}

/** 一批條目附上各自寫入條目儲存的 bytes 長度，順序不變。 */
function withStoredLength(
  entries: readonly OrbitEntry[],
  writes: readonly StagedEntry[],
): CutStoredEntry[] {
  const lengths = new Map(writes.map(({ hash, bytes }) => [hash, bytes.byteLength]));
  return entries.map(({ hash, next, clock, payload }) => ({
    hash,
    next,
    clock,
    payload,
    byteLength: lengths.get(hash)!,
  }));
}

/** 刻意保持狹窄的內部 validator seam；production 提供完整 sealed entry。 */
export interface ValidatedLedgerEntryBytes {
  readonly cid: string;
  readonly bytes: Uint8Array;
  readonly entry: unknown;
  readonly parentHashes: readonly string[];
  readonly requiredBits: number;
}

/** 尚未挖 admission nonce、但已 canonical 編碼並受 protection 持有的 entry。 */
export interface PreparedLedgerEntry {
  readonly baseEntry: LedgerOrbitBaseEntry;
  readonly baseEntryBytes: Uint8Array;
  readonly baseDigest: Uint8Array;
  readonly requiredBits: number;
  readonly parentHashes: readonly string[];
  readonly protectionOwner: string;
}

/** Prepared entry 提交後的 CID 與既存冪等結果。 */
export interface PreparedCommitResult {
  readonly hash: string;
  readonly alreadyPresent: boolean;
}

const POISON_KEY = '__open4wd_ledger_join_poison_v1__';

/** 開庫時預先提供的檢查點邊界條目被拒的固定代碼。 */
export const LEDGER_CHECKPOINT_BOUNDARY_SEED_REJECTED = 'checkpoint-boundary-seed-rejected';

/** 預先提供的邊界條目被拒的原因。 */
export type LedgerCheckpointBoundarySeedReason =
  /** 輸入不是 bytes、是空的，或超過單筆條目的位元組上限。 */
  | 'invalid-entry'
  /** 條目的 CID 不在邊界清單內（含沒有邊界卻提供了條目）。 */
  | 'not-boundary-entry'
  /** 同一筆條目提供了兩次。 */
  | 'duplicate-entry'
  /** 邊界清單內有條目沒有提供。 */
  | 'missing-entry'
  /** 有條目沒有通過邊界條目的驗證；原始錯誤在 cause。 */
  | 'verification-failed'
  /** 寫入條目儲存失敗；本次已寫入的條目已撤回，原始錯誤在 cause。 */
  | 'write-failed';

/** 開庫時預先提供的檢查點邊界條目被拒；條目儲存維持提供之前的內容。 */
export class LedgerCheckpointBoundarySeedError extends Error {
  /** 固定代碼，見 {@link LEDGER_CHECKPOINT_BOUNDARY_SEED_REJECTED}。 */
  readonly code = LEDGER_CHECKPOINT_BOUNDARY_SEED_REJECTED;

  constructor(
    /** 被拒的原因。 */ readonly reason: LedgerCheckpointBoundarySeedReason,
    options?: ErrorOptions,
  ) {
    super(`checkpoint boundary seed rejected: ${reason}`, options);
    this.name = 'LedgerCheckpointBoundarySeedError';
  }
}

/** rollback 失敗必須先 durable 標記，下一個 runtime 才能在讀取不一致狀態前拒開。 */
export async function persistLedgerRollbackPoison(
  error: unknown,
  storage: OrbitStorage,
): Promise<boolean> {
  if (!(error instanceof LedgerJoinRollbackError)) return false;
  await storage.put(POISON_KEY, new Uint8Array([1]));
  return true;
}

/**
 * 建立給 `orbitdb.open({ Database })` 的 Events factory。
 *
 * @param options 已配置 quota 的 entry storage 與本機 checkpoint boundary。
 * @returns OrbitDB-compatible Events database factory。
 */
export function BoundedEventsDatabase(options: BoundedEventsDatabaseOptions): unknown {
  const factory = async (params: DatabaseParams): Promise<OrbitEventsDb> => {
    const entryProtection = options.entryProtection ?? new LedgerEntryProtectionRegistry();
    const admissionScheme = options.admissionScheme ?? LEDGER_ADMISSION_V1;
    const validateEntryBytes = options.validateEntryBytes ?? validateCanonicalLedgerEntryBytes;
    const pulledStagedMaxBytes = options.pulledStagedMaxBytes ?? LEDGER_PULL_STAGED_MAX_BYTES;
    if (
      !Number.isSafeInteger(pulledStagedMaxBytes) ||
      pulledStagedMaxBytes < 0 ||
      pulledStagedMaxBytes > LEDGER_PULL_STAGED_MAX_BYTES
    )
      throw new RangeError('invalid pulled entry staging byte limit');
    if ((await options.integrityStorage.get(POISON_KEY)) !== undefined)
      throw new LedgerStoragePoisonedError(
        'ledger cache is poisoned; explicit local ledger cache rebuild required',
      );
    const encryption = params.encryption as
      | {
          replication?: { encrypt?: unknown; decrypt?: unknown };
          data?: { encrypt?: unknown; decrypt?: unknown };
        }
      | undefined;
    if (
      encryption?.replication?.encrypt !== undefined ||
      encryption?.replication?.decrypt !== undefined ||
      encryption?.data?.encrypt !== undefined ||
      encryption?.data?.decrypt !== undefined
    )
      throw new Error('Admission v1 ledger does not support encrypted Orbit entries');
    if (params.entryStorage !== options.entryStorage)
      throw new Error('bounded database entry storage mismatch');
    if (
      !options.entryStorage.supportsDelete ||
      params.indexStorage.del === undefined ||
      params.headsStorage.del === undefined ||
      options.integrityStorage.del === undefined
    )
      throw new Error('bounded database requires rollback-capable storages');
    // 上一次沒有寫完的一批條目先收回，之後才讀條目儲存。
    await recoverInterruptedLedgerBatch({
      entry: params.entryStorage,
      journal: options.integrityStorage,
    });

    const initialBoundary = options.checkpointBoundary();
    /**
     * 邊界條目的驗證：canonical validator（含准入工作量與 CID）、帳本位址、access controller、條目
     * 簽章。本機既有的邊界條目與預先提供的邊界條目都只經過這一條路徑。
     */
    const verifyBoundaryEntry = async (
      bytes: Uint8Array,
      boundary: string,
    ): Promise<OrbitEntry> => {
      const validated = await validateEntryBytes(bytes, boundary, admissionScheme);
      const decoded = validated.entry as unknown as OrbitEntry;
      if (decoded.hash !== boundary || decoded.id !== params.address)
        throw new Error('checkpoint boundary entry does not belong to this ledger');
      if (!(await params.access.canAppend(decoded)))
        throw new Error('checkpoint boundary entry access verification failed');
      if (!(await Entry.verify(params.identity, decoded)))
        throw new Error('checkpoint boundary entry signature verification failed');
      return decoded;
    };
    if (options.checkpointBoundarySeed !== undefined) {
      // 先確認提供的條目恰好是邊界清單，再逐筆驗證；全部通過才寫入。
      const expected = new Set((initialBoundary ?? []).map(canonicalEntryHash));
      const provided = new Map<string, Uint8Array>();
      for (const bytes of options.checkpointBoundarySeed) {
        if (
          !(bytes instanceof Uint8Array) ||
          bytes.byteLength === 0 ||
          bytes.byteLength > LEDGER_ENTRY_BLOCK_MAX_BYTES
        )
          throw new LedgerCheckpointBoundarySeedError('invalid-entry');
        const hash = canonicalEntryBlockHash(cidOfBytes(bytes));
        if (!expected.has(hash)) throw new LedgerCheckpointBoundarySeedError('not-boundary-entry');
        if (provided.has(hash)) throw new LedgerCheckpointBoundarySeedError('duplicate-entry');
        provided.set(hash, bytes);
      }
      if (provided.size !== expected.size)
        throw new LedgerCheckpointBoundarySeedError('missing-entry');
      for (const [hash, bytes] of provided) {
        try {
          await verifyBoundaryEntry(bytes, hash);
        } catch (cause) {
          throw new LedgerCheckpointBoundarySeedError('verification-failed', { cause });
        }
      }
      const written: string[] = [];
      try {
        for (const [hash, bytes] of provided) {
          if ((await params.entryStorage.get(hash)) !== undefined) continue;
          written.push(hash);
          await params.entryStorage.put(hash, bytes);
        }
      } catch (cause) {
        for (const hash of written.reverse()) {
          try {
            await params.entryStorage.del?.(hash);
          } catch {
            // 撤回失敗時留下的是已通過驗證、內容定址的條目，不影響之後的開庫。
          }
        }
        throw new LedgerCheckpointBoundarySeedError('write-failed', { cause });
      }
    }
    if (initialBoundary !== null) {
      const decodedBoundaries: OrbitEntry[] = [];
      for (const rawBoundary of initialBoundary) {
        const boundary = canonicalEntryHash(rawBoundary);
        const bytes = await params.entryStorage.get(boundary);
        if (bytes === undefined)
          throw new LedgerCheckpointBoundaryEntryMissingError(
            'checkpoint boundary entry is unavailable',
          );
        const decoded = await verifyBoundaryEntry(bytes, boundary);
        await params.indexStorage.put(boundary, new Uint8Array([1]));
        decodedBoundaries.push(decoded);
      }
      if ((await params.headsStorage.get('heads')) === undefined) {
        const encodedHeads = new TextEncoder().encode(
          JSON.stringify(
            decodedBoundaries.map((decoded) => ({
              hash: decoded.hash,
              next: (decoded as OrbitEntry & { next: string[] }).next,
            })),
          ),
        );
        await params.headsStorage.put('heads', encodedHeads);
      }
    }

    const log = (await Log(params.identity, {
      logId: params.address,
      access: params.access,
      entryStorage: params.entryStorage,
      headsStorage: params.headsStorage,
      indexStorage: params.indexStorage,
      encryption: params.encryption,
    })) as OrbitLog;
    const events = new LocalEmitter();
    let storagePoisoned = false;
    const poisonAfterRollbackFailure = async (error: unknown): Promise<boolean> => {
      if (!(error instanceof LedgerJoinRollbackError)) return false;
      // 記憶體閘必須先關；durable marker 自身失敗也不得讓同 runtime 繼續操作半套 storage。
      storagePoisoned = true;
      try {
        await persistLedgerRollbackPoison(error, options.integrityStorage);
      } catch (markerFailure) {
        throw new LedgerJoinRollbackError('ledger poison marker persistence failed', {
          cause: new AggregateError([error, markerFailure]),
        });
      }
      return true;
    };
    let queue = Promise.resolve();
    let prepareSequence = 0;
    let lifecycle: 'open' | 'dropping' | 'dropped' | 'closed' = 'open';
    let dropPromise: Promise<void> | null = null;
    const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
      const result = queue.then(work, work);
      queue = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    };

    /** 有效性只能以切面 S 判定；S 尚未算出或未接線時一律拒絕，不退回 index 判斷。 */
    const requireCut = (): LedgerCutReader => {
      const cut = options.ledgerCut?.();
      if (cut === undefined) throw new Error('ledger checkpoint cut is unavailable');
      return cut;
    };
    const isCovered = (hash: string): boolean => options.isCheckpointCovered?.(hash) ?? false;

    /**
     * 遠端 join 與本機提交共用的唯一判定路徑（LEDGER-R-045）：條目有效若且唯若每個 parent 都在 S
     * 或是同一批已判定有效的暫存條目，且時鐘恰等於 parent 最大值加 1（沒有 parent 時為 1，且只在
     * S 從創世起算時有效）。違反時拋 {@link LedgerCutViolationError}（stale-parent／clock-mismatch），
     * 不寫入任何 storage。
     */
    /** 讀取本機的條目儲存或索引；失敗時在 trace 記下「本機讀取失敗」再原樣拋出。 */
    const readLocal = async <T>(trace: JoinTrace, read: () => Promise<T>): Promise<T> => {
      try {
        return await read();
      } catch (error) {
        trace.localReadFailed = true;
        throw error;
      }
    };
    /** 執行存取控制或簽章的驗證；驗證本身失敗（不是回報不通過）時在 trace 記下再原樣拋出。 */
    const verifying = async (trace: JoinTrace, check: () => Promise<boolean>): Promise<boolean> => {
      try {
        return await check();
      } catch (error) {
        trace.verificationFailed = true;
        throw error;
      }
    };
    const joinFromBoundary = async (
      head: OrbitEntry,
      mode: JoinMode,
      rawHeadBytes: Uint8Array,
      trace: JoinTrace = { shortfall: false, reachedCommit: false },
    ): Promise<OrbitEntry[]> => {
      const { source } = mode;
      if (storagePoisoned)
        throw new LedgerStoragePoisonedError('ledger storage is poisoned after failed rollback');
      const cut = requireCut();
      if (cut.has(head.hash) || isCovered(head.hash)) return [];
      const encodedHead = { hash: head.hash, bytes: rawHeadBytes };
      options.entryStorage.chargeExternal(rawHeadBytes.byteLength);
      // K heads 以外的 S 成員時鐘都大於 K heads 的最小時鐘；時鐘不大於它的非成員永遠進不了 S，
      // 走訪碰到就以 stale-parent 停下，不往歷史走到配額或缺塊。
      const floor =
        cut.boundary === null
          ? null
          : cut.boundary.reduce(
              (minimum, hash) => Math.min(minimum, cut.timeOf(hash) ?? Infinity),
              Infinity,
            );
      const entries = new Map<string, OrbitEntry>();
      const encodedEntries = new Map<string, Uint8Array>([[head.hash, encodedHead.bytes]]);
      const pending: OrbitEntry[] = [head];
      while (pending.length > 0) {
        const entry = pending.pop()!;
        if (entries.has(entry.hash)) continue;
        if (
          entry.id !== params.address ||
          !Array.isArray(entry.next) ||
          !Array.isArray(entry.refs) ||
          !(await verifying(trace, async () => params.access.canAppend(entry))) ||
          !(await verifying(trace, async () => Entry.verify(params.identity, entry)))
        )
          throw new Error('remote ledger entry verification failed');
        validateLedgerEntryLinks(entry);
        if (entries.size >= 2048) throw new LedgerTraversalQuotaError();
        entries.set(entry.hash, entry);
        // refs 是 OrbitDB 的 skip-list 查詢捷徑，不是因果 parent；完整性由逐筆 next
        // 鏈與 entry 簽章/CID 證明。刻意不追 refs，避免其繞過 checkpoint traversal 截斷。
        for (const hash of entry.next) {
          // S 成員（含 K heads）不再往下取：K heads 的 parents 可能已淘汰，由檢查點擔保。
          if (cut.has(hash) || entries.has(hash)) continue;
          // parent 已在本機但不在 S（已涵蓋、孤兒或 index 殘留）：確定不在切面內，立即拒絕。
          if (
            isCovered(hash) ||
            cut.isOrphan(hash) ||
            (await readLocal(trace, () => params.indexStorage.get(hash))) !== undefined
          )
            throw new LedgerCutViolationError('stale-parent', entry.hash);
          let bytes = await readLocal(trace, () => params.entryStorage.get(hash));
          if (bytes === undefined) {
            // 本機條目的 parents 取自 S 的極大元素；不在 S 也不在本機，就已不在切面內。逐筆取回的
            // 條目依因果順序送來，parent 不在本機同樣視為不在切面內，不向來源取。
            if (source === null || !mode.fetchAncestors)
              throw new LedgerCutViolationError('stale-parent', entry.hash);
            try {
              bytes = await sync.fetchEntry(hash, source);
            } catch (error) {
              trace.shortfall = true;
              throw error;
            }
            options.entryStorage.chargeExternal(bytes.byteLength);
          }
          const validated = await validateEntryBytes(bytes, hash, admissionScheme);
          const ancestor = validated.entry as unknown as OrbitEntry;
          if (floor !== null && ancestor.clock.time <= floor)
            throw new LedgerCutViolationError('stale-parent', entry.hash);
          encodedEntries.set(hash, validated.bytes);
          pending.push(ancestor);
        }
      }
      const staged: StagedEntry[] = [];
      for (const entry of entries.values()) {
        let bytes = encodedEntries.get(entry.hash);
        if (bytes === undefined) {
          const encoded = (await Entry.encode(entry)) as { hash: string; bytes: Uint8Array };
          if (encoded.hash !== entry.hash) throw new Error('ledger entry encoding mismatch');
          bytes = encoded.bytes;
          encodedEntries.set(entry.hash, bytes);
        }
        staged.push({ hash: entry.hash, bytes });
      }
      const remaining = new Set(entries.keys());
      const ordered: OrbitEntry[] = [];
      while (remaining.size > 0) {
        const ready = [...remaining]
          .filter((hash) => entries.get(hash)!.next.every((parent) => !remaining.has(parent)))
          .map((hash) => entries.get(hash)!)
          .sort(compareLedgerEntries);
        if (ready.length === 0) throw new Error('remote ledger entries contain a cycle');
        for (const entry of ready) {
          remaining.delete(entry.hash);
          ordered.push(entry);
        }
      }
      // 依拓撲順序判定：parent 不是 S 成員時，只能是本批中已判定有效的條目。
      const stagedTimes = new Map<string, number>();
      for (const entry of ordered) {
        const verdict = cut.judge(entry, (hash) => stagedTimes.get(hash));
        if (!verdict.ok) throw new LedgerCutViolationError(verdict.code, entry.hash);
        stagedTimes.set(entry.hash, entry.clock.time);
      }
      try {
        cut.assertCapacity(
          ordered.length,
          staged.reduce((sum, { bytes }) => sum + bytes.byteLength, 0),
          () => options.reservedBatch?.(ordered) === true,
        );
      } catch (error) {
        // 走到這裡的整批已驗完；遠端 heads 送來的才交出，本機寫入被拒由寫入端自己處理。
        if (mode.handOffCapacity && error instanceof LedgerCutCapacityError)
          try {
            options.onCapacityRejected?.(ordered);
          } catch {
            // 訂閱者失敗不改變這一批的拒絕結果。
          }
        throw error;
      }
      // heads＝加入本批後 S 的極大元素；storage 裡的舊 heads（可能含孤兒）不再沿用。
      const stagedParents = new Set(ordered.flatMap((entry) => entry.next));
      const nextHeads = [
        ...cut
          .maximal()
          .filter(({ hash }) => !stagedParents.has(hash))
          .map(({ hash, next }) => ({ hash, next: [...next] })),
        ...ordered
          .filter(({ hash }) => !stagedParents.has(hash))
          .map(({ hash, next }) => ({ hash, next })),
      ];
      if (nextHeads.length > LEDGER_HEADS_MAX)
        throw new RangeError('ledger head count exceeds limit');
      const nextHeadsBytes = new TextEncoder().encode(JSON.stringify(nextHeads));
      if (nextHeadsBytes.byteLength > LEDGER_HEADS_VALUE_MAX_BYTES)
        throw new RangeError('ledger heads metadata exceeds byte limit');
      trace.reachedCommit = true;
      try {
        await commitJoinedEntriesAtomically(staged, nextHeadsBytes, {
          entry: params.entryStorage,
          index: params.indexStorage,
          heads: params.headsStorage,
          journal: options.integrityStorage,
        });
      } catch (error) {
        await poisonAfterRollbackFailure(error);
        throw error;
      }
      // 與 storage commit 同一個佇列工作內、update 事件之前，交給切面持有者加入 S。
      options.onCutCommitted?.(withStoredLength(ordered, staged));
      return ordered;
    };

    /** storage 已 commit 的條目：依序交給 onUpdate 與 update 訂閱者；訂閱端的失敗不改變結果。 */
    const announceCommitted = async (committed: readonly OrbitEntry[]): Promise<void> => {
      for (const committedEntry of committed) {
        try {
          await params.onUpdate?.(log, committedEntry);
        } catch {
          // storage 已 commit；仍須讓其餘本地 consumers 收到，不能回報可重試假象。
        }
        events.emit('update', committedEntry);
      }
    };
    const applyOperation = (
      entry: OrbitEntry,
      source: string,
      rawBytes: Uint8Array,
    ): Promise<void> =>
      lifecycle !== 'open'
        ? Promise.reject(new Error(`ledger database is ${lifecycle}`))
        : enqueue(async () => {
            const validated = await validateEntryBytes(rawBytes, entry.hash, admissionScheme);
            const trace: JoinTrace = { shortfall: false, reachedCommit: false };
            let committed: OrbitEntry[];
            try {
              committed = await options.entryStorage.runWithTraversalBudget(() =>
                joinFromBoundary(
                  validated.entry as unknown as OrbitEntry,
                  { source, fetchAncestors: true, handOffCapacity: true },
                  validated.bytes,
                  trace,
                ),
              );
            } catch (error) {
              // 祖先補不齊：向來源取祖先失敗，或單次走訪到達筆數或位元組上限。
              if (trace.shortfall || error instanceof LedgerTraversalQuotaError)
                try {
                  options.onRemoteJoinShortfall?.(source);
                } catch {
                  // 訂閱者失敗不改變這一批的拒絕結果。
                }
              throw error;
            }
            await announceCommitted(committed);
          });
    /** 逐筆取回條目的記憶體暫存；沒有暫存中的條目時為 null。只在 database 佇列內讀寫。 */
    let pulledStaging: PulledStaging | null = null;
    /**
     * 切面換過或長大之後重新判定整份暫存：已進入切面或已被涵蓋的條目移出暫存，其餘依加入順序重新
     * 判定。有條目不再通過時回 false（呼叫端丟棄整份暫存）。
     */
    const refreshPulledStaging = (staging: PulledStaging, cut: LedgerCutReader): boolean => {
      const kept = [...staging.entries.values()].filter(
        ({ entry }) => !cut.has(entry.hash) && !isCovered(entry.hash),
      );
      staging.entries.clear();
      staging.parents.clear();
      staging.maximal.clear();
      staging.bytes = 0;
      staging.cut = cut;
      staging.cutSize = cut.size;
      for (const staged of kept) {
        const { entry } = staged;
        if (!cut.judge(entry, (hash) => staging.entries.get(hash)?.entry.clock.time).ok)
          return false;
        staging.entries.set(entry.hash, staged);
        staging.bytes += staged.bytes.byteLength;
        for (const parent of entry.next) {
          staging.parents.add(parent);
          staging.maximal.delete(parent);
        }
        staging.maximal.add(entry.hash);
      }
      return true;
    };
    /**
     * 逐筆取回的條目的收件入口：與遠端 heads 走同一組驗證與切面判定（canonical validator、帳本位址、
     * access controller、條目簽章、切面與容量），但不向來源取祖先，容量被拒時也不交出未落盤的
     * 公告。條目造成的拒絕以結果回報；本機儲存的失敗（判定途中讀取失敗、寫入失敗）照常拋出，不回報
     * 為條目不合格。
     *
     * 條目依（時鐘、hash）升冪逐筆送來，合併條目排在它合併的各筆之後。寫入後 heads 的個數或
     * metadata 位元組數會超過上限的條目先放在記憶體暫存；之後某一筆使「切面加暫存」的極大元素回到
     * 上限以內時，暫存與那一筆在同一次儲存提交中寫入。這次提交逐筆寫入條目，寫入前先留下「這一批
     * 條目正在寫入」的紀錄（見 {@link commitJoinedEntriesAtomically}）：行程在途中中斷時，下一次開庫
     * 把這一批收回，所以開庫重建看到的 heads 不會多於 {@link LEDGER_HEADS_MAX}。暫存只屬於一個
     * 來源：換來源、關閉 database 或呼叫 {@link discardPulledEntries} 時丟棄；呼叫端在來源額度用完
     * 時可以不丟棄，等窗口過去後向同一個來源接著送。
     */
    const joinPulledEntry = (
      rawBytes: Uint8Array,
      source: string,
    ): Promise<PulledLedgerEntryResult> =>
      lifecycle !== 'open'
        ? Promise.reject(new Error(`ledger database is ${lifecycle}`))
        : enqueue(async () => {
            if (storagePoisoned)
              throw new LedgerStoragePoisonedError(
                'ledger storage is poisoned after failed rollback',
              );
            const cut = requireCut();
            if (pulledStaging !== null && pulledStaging.source !== source) pulledStaging = null;
            let validated: ValidatedLedgerEntryBytes;
            try {
              if (
                !(rawBytes instanceof Uint8Array) ||
                rawBytes.byteLength === 0 ||
                rawBytes.byteLength > LEDGER_ENTRY_BLOCK_MAX_BYTES
              )
                return { outcome: 'invalid' };
              validated = await validateEntryBytes(
                rawBytes,
                canonicalEntryBlockHash(cidOfBytes(rawBytes)),
                admissionScheme,
              );
            } catch {
              return { outcome: 'invalid' };
            }
            const entry = validated.entry as unknown as OrbitEntry;
            if (
              pulledStaging !== null &&
              (pulledStaging.cut !== cut || pulledStaging.cutSize !== cut.size) &&
              !refreshPulledStaging(pulledStaging, cut)
            ) {
              pulledStaging = null;
              return { outcome: 'stale' };
            }
            const located = { hash: entry.hash, time: entry.clock.time };
            const staging: PulledStaging = (pulledStaging ??= {
              source,
              seen: new Set(),
              entries: new Map(),
              parents: new Set(),
              maximal: new Set(),
              bytes: 0,
              cut,
              cutSize: cut.size,
            });
            if (cut.has(entry.hash) || isCovered(entry.hash)) {
              staging.seen.add(entry.hash);
              return { outcome: 'present', ...located };
            }
            if (staging.entries.has(entry.hash)) return { outcome: 'staged', ...located };
            const batch = (): OrbitEntry[] => [
              ...[...staging.entries.values()].map((staged) => staged.entry),
              entry,
            ];
            const trace: JoinTrace = { shortfall: false, reachedCommit: false };
            try {
              return await options.entryStorage.runWithTraversalBudget(async () => {
                options.entryStorage.chargeExternal(validated.bytes.byteLength);
                if (
                  entry.id !== params.address ||
                  !Array.isArray(entry.next) ||
                  !Array.isArray(entry.refs) ||
                  !(await verifying(trace, async () => params.access.canAppend(entry))) ||
                  !(await verifying(trace, async () => Entry.verify(params.identity, entry)))
                )
                  throw new Error('remote ledger entry verification failed');
                validateLedgerEntryLinks(entry);
                // parent 只能是切面成員或暫存中的條目；其餘（已涵蓋、孤兒、index 殘留、本機沒有）
                // 都不在切面內，不向來源取。
                for (const hash of entry.next) {
                  if (cut.has(hash) || staging.entries.has(hash)) continue;
                  if (!isCovered(hash) && !cut.isOrphan(hash)) {
                    await readLocal(trace, () => params.indexStorage.get(hash));
                    await readLocal(trace, () => params.entryStorage.get(hash));
                  }
                  throw new LedgerCutViolationError('stale-parent', entry.hash);
                }
                const verdict = cut.judge(
                  entry,
                  (hash) => staging.entries.get(hash)?.entry.clock.time,
                );
                if (!verdict.ok) throw new LedgerCutViolationError(verdict.code, entry.hash);
                cut.assertCapacity(
                  staging.entries.size + 1,
                  staging.bytes + validated.bytes.byteLength,
                  () => options.reservedBatch?.(batch()) === true,
                );
                // 「切面加暫存加這一筆」的極大元素：暫存與這一筆中沒有被引用為 parent 的，加上切面
                // 極大元素中沒有被它們引用為 parent 的。
                const parents = new Set([...staging.parents, ...entry.next]);
                const nextHeads = [
                  ...cut
                    .maximal()
                    .filter(({ hash }) => !parents.has(hash))
                    .map(({ hash, next }) => ({ hash, next: [...next] })),
                  ...[...staging.maximal]
                    .filter((hash) => !parents.has(hash))
                    .map((hash) => ({ hash, next: staging.entries.get(hash)!.entry.next })),
                  { hash: entry.hash, next: entry.next },
                ];
                const nextHeadsBytes =
                  nextHeads.length > LEDGER_HEADS_MAX
                    ? null
                    : new TextEncoder().encode(JSON.stringify(nextHeads));
                if (
                  nextHeadsBytes === null ||
                  nextHeadsBytes.byteLength > LEDGER_HEADS_VALUE_MAX_BYTES
                ) {
                  // 這一筆要進暫存：暫存的兩個上限在這裡判定，到達時暫存維持原狀。
                  if (
                    nextHeads.length > LEDGER_PULL_HEADS_HARD_MAX ||
                    staging.bytes + validated.bytes.byteLength > pulledStagedMaxBytes
                  )
                    return { outcome: 'local-limit' };
                  staging.entries.set(entry.hash, { entry, bytes: validated.bytes });
                  staging.bytes += validated.bytes.byteLength;
                  for (const parent of entry.next) {
                    staging.parents.add(parent);
                    staging.maximal.delete(parent);
                  }
                  staging.maximal.add(entry.hash);
                  staging.seen.add(entry.hash);
                  return { outcome: 'staged', ...located };
                }
                const ordered = batch();
                const writes = [
                  ...[...staging.entries.values()].map((staged) => ({
                    hash: staged.entry.hash,
                    bytes: staged.bytes,
                  })),
                  { hash: entry.hash, bytes: validated.bytes },
                ];
                trace.reachedCommit = true;
                // 不論提交成敗，暫存都不再保留：成功時已寫入，失敗時由呼叫端重新取。
                staging.entries.clear();
                staging.parents.clear();
                staging.maximal.clear();
                staging.bytes = 0;
                try {
                  await commitJoinedEntriesAtomically(writes, nextHeadsBytes, {
                    entry: params.entryStorage,
                    index: params.indexStorage,
                    heads: params.headsStorage,
                    journal: options.integrityStorage,
                  });
                } catch (error) {
                  await poisonAfterRollbackFailure(error);
                  throw error;
                }
                options.onCutCommitted?.(withStoredLength(ordered, writes));
                staging.seen.add(entry.hash);
                staging.cutSize = staging.cut.size;
                await announceCommitted(ordered);
                return { outcome: 'committed', ...located, written: ordered.length };
              });
            } catch (error) {
              // 讀取本機儲存失敗，或已開始寫入儲存之後的失敗，是本機的問題，不是條目的問題。
              if (trace.reachedCommit || trace.localReadFailed === true || storagePoisoned)
                throw error;
              if (trace.verificationFailed === true) return { outcome: 'unverified' };
              return {
                outcome: error instanceof LedgerCutCapacityError ? 'capacity' : 'invalid',
              };
            }
          });
    /**
     * 結束向一個來源逐筆取回條目：丟棄記憶體暫存與這個來源的進度，回報丟棄當時的內容。儲存與切面
     * 不受影響；被丟棄的條目之後要重新向來源取。
     */
    const discardPulledEntries = (): Promise<DiscardedPulledEntries> =>
      enqueue(async () => {
        const staging = pulledStaging;
        pulledStaging = null;
        const cut = options.ledgerCut?.();
        if (staging === null || cut === undefined) return { staged: 0, exceedsHeadsLimit: false };
        const stagedBefore = staging.entries.size;
        if (
          (staging.cut !== cut || staging.cutSize !== cut.size) &&
          !refreshPulledStaging(staging, cut)
        )
          return { staged: stagedBefore, exceedsHeadsLimit: false };
        // 重新判定之後才計數：暫存期間已由別的路徑進入切面的條目不算被丟棄。
        const staged = staging.entries.size;
        // 「切面加暫存」的極大元素之中，這個來源送來過的那些。
        const fromSource = [
          ...cut
            .maximal()
            .filter(({ hash }) => !staging.parents.has(hash) && staging.seen.has(hash))
            .map(({ hash, next }) => ({ hash, next: [...next] })),
          ...[...staging.maximal].map((hash) => ({
            hash,
            next: staging.entries.get(hash)!.entry.next,
          })),
        ];
        return {
          staged,
          exceedsHeadsLimit:
            fromSource.length > LEDGER_HEADS_MAX ||
            new TextEncoder().encode(JSON.stringify(fromSource)).byteLength >
              LEDGER_HEADS_VALUE_MAX_BYTES,
        };
      });
    // heads 交換只交出 S 的極大元素：storage heads 在整理工作完成前可能仍含孤兒（LEDGER-R-045）。
    const syncLog = {
      id: log.id,
      storage: log.storage,
      encryption: log.encryption,
      heads: async (): Promise<{ hash: string }[]> =>
        (options.ledgerCut?.()?.maximal() ?? []).map(({ hash }) => ({ hash })),
    };
    const sync = (await BoundedSync({
      ipfs: params.ipfs,
      log: syncLog,
      events,
      onSynced: applyOperation,
      start: false,
      headsSync: params.syncAutomatically ?? true,
      peerTargetFromString: options.peerTargetFromString,
    })) as SyncInstance;
    let synchronizationStarted = false;
    const startBoundedSynchronization = async (): Promise<void> => {
      if (synchronizationStarted || !(params.syncAutomatically ?? true)) return;
      await sync.start();
      synchronizationStarted = true;
    };
    if (!options.deferSynchronizationStart) await startBoundedSynchronization();

    const prepare = (value: unknown): Promise<PreparedLedgerEntry> =>
      lifecycle !== 'open'
        ? Promise.reject(new Error(`ledger database is ${lifecycle}`))
        : enqueue(async () => {
            const operation = { op: 'ADD', key: null, value } as const;
            const admissionFailure = ledgerOperationAdmissionFailure(
              operation,
              options.ledgerAddress?.() ?? undefined,
            );
            if (admissionFailure !== null)
              throw new LedgerEventNotAdmissibleError(admissionFailure);
            // parents 取 S 的極大元素，不讀 storage heads（整理完成前可能仍含孤兒）。
            const cut = requireCut();
            const heads = cut.maximal();
            if (heads.length > LEDGER_HEADS_MAX)
              throw new RangeError('ledger head count exceeds limit');
            const next = heads.map(({ hash }) => canonicalEntryHash(hash));
            const maxTime = heads.reduce(
              (maximum, head) => Math.max(maximum, cut.timeOf(head.hash) ?? 0),
              0,
            );
            // 本機條目不帶 refs：完整性只由 next 鏈證明，join 也不跟隨 refs。
            const refs: string[] = [];
            validateLedgerEntryLinks({ hash: '', next, refs });
            const identity = params.identity as { publicKey?: unknown };
            if (typeof identity.publicKey !== 'string' || identity.publicKey.length === 0)
              throw new Error('Orbit identity public key is unavailable');
            const protectionOwner = `prepare:${++prepareSequence}`;
            const parentHashes = Object.freeze([...next]);
            entryProtection.hold(protectionOwner, parentHashes);
            try {
              const created = (await Entry.create(
                params.identity,
                params.address,
                operation,
                undefined,
                { id: identity.publicKey, time: maxTime + 1 },
                next,
                refs,
              )) as unknown as LedgerOrbitBaseEntry;
              const encoded = await Entry.encode(created);
              return Object.freeze({
                baseEntry: created,
                baseEntryBytes: encoded.bytes,
                baseDigest: admissionBaseDigest(encoded.bytes),
                requiredBits: requiredAdmissionBits(encoded.bytes.byteLength, admissionScheme),
                parentHashes,
                protectionOwner,
              });
            } catch (cause) {
              entryProtection.release(protectionOwner);
              throw cause;
            }
          });

    const commitPrepared = (bytes: Uint8Array, cid: string): Promise<PreparedCommitResult> =>
      lifecycle !== 'open'
        ? Promise.reject(new Error(`ledger database is ${lifecycle}`))
        : enqueue(async () => {
            const cut = requireCut();
            if (cut.has(cid) || isCovered(cid)) return { hash: cid, alreadyPresent: true };
            const validated = await validateEntryBytes(bytes, cid, admissionScheme);
            const committed = await options.entryStorage.runWithTraversalBudget(() =>
              joinFromBoundary(
                validated.entry as unknown as OrbitEntry,
                { source: null, fetchAncestors: false, handOffCapacity: false },
                validated.bytes,
              ),
            );
            await announceCommitted(committed);
            if (committed.length > 0 && lifecycle === 'open')
              try {
                await sync.add(committed.at(-1)!);
              } catch {
                // exact outbox retry／heads sync 可重送；durable success 不回報假失敗。
              }
            return { hash: cid, alreadyPresent: committed.length === 0 };
          });

    /**
     * 依目前的切面整理 storage：heads 改寫為 S 的極大元素、孤兒移出 index、S 成員補回 index。
     * 在 database 佇列中執行，與 join／prepare 串行；以執行當下的 S 為準，所以 rollback 後再跑一次
     * 就回到還原後的狀態。冪等。
     */
    const reconcileLedgerCut = (): Promise<void> =>
      lifecycle !== 'open'
        ? Promise.reject(new Error(`ledger database is ${lifecycle}`))
        : enqueue(async () => {
            if (storagePoisoned)
              throw new LedgerStoragePoisonedError(
                'ledger storage is poisoned after failed rollback',
              );
            const cut = options.ledgerCut?.();
            if (cut === undefined) return;
            const heads = cut.maximal();
            if (heads.length > LEDGER_HEADS_MAX)
              throw new RangeError('ledger head count exceeds limit');
            const headBytes = new TextEncoder().encode(
              JSON.stringify(heads.map(({ hash, next }) => ({ hash, next: [...next] }))),
            );
            if (headBytes.byteLength > LEDGER_HEADS_VALUE_MAX_BYTES)
              throw new RangeError('ledger heads metadata exceeds byte limit');
            for (const orphan of cut.orphans())
              if ((await params.indexStorage.get(orphan)) !== undefined)
                await params.indexStorage.del!(orphan);
            for (const member of cut.memberHashes())
              if ((await params.indexStorage.get(member)) === undefined)
                await params.indexStorage.put(member, new Uint8Array([1]));
            if (heads.length === 0) await params.headsStorage.del!('heads');
            else await params.headsStorage.put('heads', headBytes);
          });

    const iterator = async function* (filters: Record<string, unknown> = {}) {
      for await (const entry of log.iterator(filters))
        yield { hash: entry.hash, value: entry.payload.value };
    };
    const all = async (): Promise<{ hash: string; value: unknown }[]> => {
      const values: { hash: string; value: unknown }[] = [];
      for await (const value of iterator()) values.unshift(value);
      return values;
    };
    const close = async (): Promise<void> => {
      lifecycle = 'closed';
      await sync.stop();
      await queue;
      await log.close();
      await params.access.close?.();
      events.emit('close');
    };
    const drop = async (): Promise<void> => {
      if (lifecycle === 'dropped') return;
      if (dropPromise !== null) return dropPromise;
      lifecycle = 'dropping';
      dropPromise = (async () => {
        // 先關 transport，既有 accepted operation 由同一 queue 完成；新 local/remote
        // 已由 lifecycle gate 拒絕，故 clear 後不可能再復活。
        await sync.stop();
        await enqueue(async () => {
          await log.clear();
          await params.access.drop?.();
          await options.integrityStorage.del?.(POISON_KEY);
          await options.integrityStorage.del?.(LEDGER_PENDING_BATCH_KEY);
          lifecycle = 'dropped';
          events.emit('drop');
        });
      })();
      try {
        await dropPromise;
      } finally {
        if ((lifecycle as string) !== 'dropped') dropPromise = null;
      }
    };

    return {
      address: params.address,
      name: params.name,
      type: 'events',
      meta: params.meta,
      access: params.access,
      prepare,
      commitPrepared,
      releasePrepared: async (owner: string) => void entryProtection.release(owner),
      reconcileLedgerCut,
      joinPulledEntry,
      discardPulledEntries,
      requestHeads: (peer: string): Promise<boolean> =>
        lifecycle !== 'open' || !synchronizationStarted
          ? Promise.resolve(false)
          : sync.requestHeads(peer),
      add: () =>
        Promise.reject(
          new Error('direct ledger add is disabled; use the prepared Admission writer'),
        ),
      async get(hash: string) {
        const entry = await log.get(hash);
        return entry?.payload.value;
      },
      iterator,
      all,
      log,
      startBoundedSynchronization,
      events,
      close,
      drop,
      sync,
      peers: sync.peers,
    } as unknown as OrbitEventsDb;
  };
  Object.assign(factory, { type: 'events' });
  return factory;
}
