/**
 * 產生來源檢查點證明時讀取來源鏈資料的唯讀讀取器。每個讀取器實作 vendored 的
 * {@link InitialCheckpointProofSource}，由 vendored 的推算函式經串接工具使用。
 *
 * 支援三種目錄：
 * - pinning 資料目錄：`checkpoints/<chainId>`（Level；本體鍵＝本體 CID，憑證鍵＝憑證鍵前綴加本體
 *   CID）、`ledger-blocks/` 與 `entry-blocks/`（blockstore-fs 的預設排法：
 *   `<multihash base32upper 末兩字>/<multihash base32upper>.data`，只以 multihash 定位）。
 * - 治理簽署工具資料目錄：`content-blocks/` 與 `entry-blocks/`（Level，鍵是完整 CID 字串）。
 * - 區塊目錄：每塊一個 `<CID>.block` 檔（與 `--blocks-dir` 相同的平面排法）。
 *
 * 本體、憑證與內容塊只認 CIDv1 的 canonical base32 字串，log head 條目只認 CIDv1 的 canonical base58btc
 * 字串；其他寫法視同沒有、回 null。
 *
 * pinning 資料目錄另交出名單變更要用的兩種資料：檢查點庫記錄的衝突，以及 `entry-blocks/` 內對指定
 * 檢查點的提案與投票簽章（見 {@link RebirthConflictReader}）。
 *
 * 檔案先以檔案大小比對上限，超過就不讀入。LevelDB 不提供不讀入值就得知值長度的方法，Level 的值讀入
 * 後才比對上限。每次讀取與開庫都有時限，逾時拋 {@link InitialCheckpointProofSourceError}。
 *
 * 讀取器不寫入任何檔案，但 LevelDB 沒有唯讀模式：開庫會更新 LOCK、LOG 等檔案，也可能把日誌整理成
 * 新的資料檔。所以只能在服務停止後的副本上執行。只開啟已確認是目錄的 Level 路徑，開庫時不建立缺少
 * 的庫：LevelDB 開一個不存在的路徑時仍會建出目錄與 LOCK、LOG，所以先以目錄檢查擋下不存在的路徑。
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as dagCbor from '@ipld/dag-cbor';
import { ClassicLevel } from 'classic-level';
import { NextToLast } from 'blockstore-fs/sharding';
import { base32 } from 'multiformats/bases/base32';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import {
  LEDGER_CHECKPOINT_CERTIFICATE_KEY_PREFIX,
  cidMatchesBytes,
  createCheckpointStore,
  isCidV1,
  isExactLedgerEvent,
  parseCanonicalCidString,
  rebirthCheckpointVoteOf,
  type ChainId,
  type CheckpointConflictEvidence,
  type CID,
  type InitialCheckpointProofSource,
  type RebirthCheckpointVote,
} from '../core';
import { checkpointStorageDirectory } from './checkpoint-storage';
import { isLevelLockedError } from './ledger-data-diagnosis';
import { createEntryBlockstore, entryBlockstoreDirectory } from './stores';

/** 每次讀取與開庫的預設時限（毫秒）。 */
export const INITIAL_CHECKPOINT_PROOF_SOURCE_TIMEOUT_MS = 30_000;

/** 讀取器失敗的固定代碼。 */
export type InitialCheckpointProofSourceErrorCode =
  /** 指定的目錄不存在或不是目錄。 */
  | 'source-missing'
  /** pinning 資料目錄沒有這條鏈的檢查點庫。 */
  | 'checkpoint-store-missing'
  /** 額外來源的目錄排法無法辨識。 */
  | 'source-unrecognized'
  /** Level 目錄的鎖被另一個開啟者持有（服務仍在執行時會持有）。 */
  | 'source-locked'
  /** Level 目錄因鎖以外的原因開不起來。 */
  | 'source-open-failed'
  /** 讀取時發生「不存在」以外的錯誤。 */
  | 'read-failed'
  /** 開庫或單次讀取超過時限。 */
  | 'read-timeout';

/** 讀取器的具名錯誤；path 是出錯的目錄或檔案。 */
export class InitialCheckpointProofSourceError extends Error {
  constructor(
    readonly code: InitialCheckpointProofSourceErrorCode,
    readonly path: string,
    options?: ErrorOptions,
  ) {
    super(`initial checkpoint proof source ${code}: ${path}`, options);
    this.name = 'InitialCheckpointProofSourceError';
  }
}

/** 額外來源的目錄排法。 */
export type InitialCheckpointProofSourceKind =
  'pinning-data-dir' | 'signer-data-dir' | 'blocks-dir';

/** 由 pinning 資料目錄讀出檢查點衝突與投票。 */
export interface RebirthConflictReader {
  /** 檢查點庫記錄的衝突；沒有記錄或沒有這條鏈的檢查點庫時為 null。 */
  readConflict(): Promise<CheckpointConflictEvidence | null>;
  /**
   * 條目儲存內這條帳本對指定檢查點的提案與投票簽章，次序不定、可重複。只取事件 schema 合格的條目；
   * 簽章由推算名單變更的一方驗。
   */
  readVotes(checkpointCids: ReadonlySet<CID>): Promise<readonly RebirthCheckpointVote[]>;
}

/** 開啟後的讀取器；用畢以 close 關閉它開啟的 Level 庫。 */
export interface OpenedInitialCheckpointProofSource {
  readonly kind: InitialCheckpointProofSourceKind;
  readonly path: string;
  readonly source: InitialCheckpointProofSource;
  /** 衝突與投票的讀取；只有 pinning 資料目錄提供。 */
  readonly conflicts?: RebirthConflictReader;
  close(): Promise<void>;
}

/** 讀取器的調整。 */
export interface InitialCheckpointProofSourceOptions {
  /** 每次讀取與開庫的時限（毫秒）；省略時為 {@link INITIAL_CHECKPOINT_PROOF_SOURCE_TIMEOUT_MS}。 */
  readonly timeoutMs?: number;
}

/**
 * 在時限內等待一件工作；逾時拋 read-timeout。
 *
 * @param work 要等待的工作。
 * @param timeoutMs 時限（毫秒）。
 * @param path 錯誤訊息中的目錄。
 * @returns 工作的結果。
 */
async function withinTimeout<T>(work: Promise<T>, timeoutMs: number, path: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new InitialCheckpointProofSourceError('read-timeout', path)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 為讀取埠的四個方法各自加上時限。
 *
 * @param source 讀取埠。
 * @param timeoutMs 單次讀取的時限（毫秒）。
 * @param path 錯誤訊息中的目錄。
 * @returns 加上時限的讀取埠；逾時拋 read-timeout。
 */
export function withInitialCheckpointProofReadTimeout(
  source: InitialCheckpointProofSource,
  timeoutMs: number,
  path: string,
): InitialCheckpointProofSource {
  return {
    readCheckpointBody: (cid, maxBytes) =>
      withinTimeout(source.readCheckpointBody(cid, maxBytes), timeoutMs, path),
    readCheckpointCertificate: (cid, maxBytes, usable) =>
      withinTimeout(source.readCheckpointCertificate(cid, maxBytes, usable), timeoutMs, path),
    readContentBlock: (cid, maxBytes) =>
      withinTimeout(source.readContentBlock(cid, maxBytes), timeoutMs, path),
    readEntryBlock: (cid, maxBytes) =>
      withinTimeout(source.readEntryBlock(cid, maxBytes), timeoutMs, path),
  };
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function requireDirectory(path: string): Promise<void> {
  if (!(await isDirectory(path)))
    throw new InitialCheckpointProofSourceError('source-missing', path);
}

/**
 * 讀一個檔案：先以檔案大小比對上限，超過就不讀入。
 *
 * @returns 檔案內容；檔案不存在或超過上限時為 null。
 */
async function readBoundedFile(path: string, maxBytes: number): Promise<Uint8Array | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    const bytes = await readFile(path);
    return bytes.byteLength > maxBytes ? null : new Uint8Array(bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new InitialCheckpointProofSourceError('read-failed', path, { cause: error });
  }
}

/** 讀取埠收到的 CID 字串的解析器；不合格時為 null。 */
type RequestedCidParser = (cid: string) => MultiformatsCID | null;

/**
 * 解析本體、憑證與內容塊方法收到的 CID 字串：只認 CIDv1 的 canonical base32 字串。
 *
 * @param cid 讀取埠收到的 CID 字串。
 * @returns 解析出的 CID；不合格時為 null。
 */
const parseContentCid: RequestedCidParser = (cid) =>
  parseCanonicalCidString(cid, 'base32', isCidV1);

/**
 * 解析條目方法收到的 CID 字串：只認 CIDv1 的 canonical base58btc 字串。
 *
 * @param cid 讀取埠收到的 CID 字串。
 * @returns 解析出的 CID；不合格時為 null。
 */
const parseEntryCid: RequestedCidParser = (cid) =>
  parseCanonicalCidString(cid, 'base58btc', isCidV1);

/**
 * 一個 CIDv1 在 Level 庫與區塊目錄可能使用的鍵：base32 與 base58btc 的 canonical 字串。
 *
 * @param cid 已解析的 CIDv1。
 * @returns 各鍵。
 */
function cidSpellings(cid: MultiformatsCID): string[] {
  // 由位元組重建 CID 再編碼，取得各 multibase 的標準寫法。
  const rebuilt = MultiformatsCID.decode(cid.bytes);
  return [rebuilt.toString(base32), rebuilt.toString(base58btc)];
}

const SHARDING = new NextToLast();

/** blockstore-fs 預設排法下，一塊在 blockstore 目錄內的檔案路徑。 */
function fsBlockPath(directory: string, cid: MultiformatsCID): string {
  const { dir, file } = SHARDING.encode(cid);
  return join(directory, dir, file);
}

/** 依序讀各 blockstore-fs 目錄內的一塊，交回第一份讀到的；都沒有或超過上限時為 null。 */
async function readFsBlock(
  directories: readonly string[],
  cid: MultiformatsCID,
  maxBytes: number,
): Promise<Uint8Array | null> {
  for (const directory of directories) {
    const bytes = await readBoundedFile(fsBlockPath(directory, cid), maxBytes);
    if (bytes !== null) return bytes;
  }
  return null;
}

/** 開啟後只供讀取的 Level 庫。 */
interface ReadOnlyLevel {
  /** 讀一個鍵；不存在或超過上限時為 null。 */
  get(key: string, maxBytes: number): Promise<Uint8Array | null>;
  close(): Promise<void>;
}

/** 開啟 Level 目錄的選項：不建立缺少的庫。 */
const LEVEL_OPEN_OPTIONS = { createIfMissing: false } as const;

/**
 * 開啟既有的 Level 目錄，不建立缺少的庫。呼叫端先確認路徑是目錄：LevelDB 開一個不存在的路徑時仍會
 * 建出目錄與 LOCK、LOG。
 *
 * @throws InitialCheckpointProofSourceError 鎖被持有（source-locked）、其他開庫失敗
 *   （source-open-failed）或逾時（read-timeout）。
 */
async function openReadOnlyLevel(path: string, timeoutMs: number): Promise<ReadOnlyLevel> {
  const database = new ClassicLevel<string, Uint8Array>(path, { valueEncoding: 'view' });
  try {
    await withinTimeout(database.open(LEVEL_OPEN_OPTIONS), timeoutMs, path);
  } catch (error) {
    if (error instanceof InitialCheckpointProofSourceError) {
      // 逾時之後開庫仍可能完成；完成時關閉，不留著鎖。前一次開庫失敗時這裡會再開一次，所以用同樣的
      // 選項，不建立缺少的庫。
      void database.open(LEVEL_OPEN_OPTIONS).then(
        () => database.close(),
        () => undefined,
      );
      throw error;
    }
    throw new InitialCheckpointProofSourceError(
      isLevelLockedError(error) ? 'source-locked' : 'source-open-failed',
      path,
      { cause: error },
    );
  }
  return {
    get: async (key, maxBytes) => {
      let value: Uint8Array | undefined;
      try {
        value = await database.get(key);
      } catch (error) {
        if ((error as { code?: unknown }).code === 'LEVEL_NOT_FOUND') return null;
        throw new InitialCheckpointProofSourceError('read-failed', path, { cause: error });
      }
      if (value === undefined || value.byteLength > maxBytes) return null;
      return new Uint8Array(value);
    },
    close: () => database.close(),
  };
}

/** 依序讀各 Level 庫的各種 CID 寫法，交回第一份讀到的。 */
async function readLevelBlock(
  databases: readonly ReadOnlyLevel[],
  cid: MultiformatsCID,
  maxBytes: number,
): Promise<Uint8Array | null> {
  for (const database of databases)
    for (const key of cidSpellings(cid)) {
      const bytes = await database.get(key, maxBytes);
      if (bytes !== null) return bytes;
    }
  return null;
}

async function closeAll(databases: readonly ReadOnlyLevel[]): Promise<void> {
  const results = await Promise.allSettled(databases.map((database) => database.close()));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed !== undefined) throw (failed as PromiseRejectedResult).reason;
}

/** 檢查點庫 control envelope 與衝突記錄讀入後的大小上限。 */
const CONFLICT_VALUE_MAX_BYTES = 1024 * 1024;

/** 讀檢查點庫記錄的衝突，內容由 vendored 的檢查點庫核對；讀不通時以 read-failed 回報。 */
async function readStoredConflict(
  store: ReadOnlyLevel,
  chainId: ChainId,
  path: string,
): Promise<CheckpointConflictEvidence | null> {
  const readOnly = (): never => {
    throw new Error('the checkpoint store of a proof source is read-only');
  };
  try {
    const checkpoints = await createCheckpointStore({
      storage: {
        get: async (key) => (await store.get(key, CONFLICT_VALUE_MAX_BYTES)) ?? undefined,
        put: async () => readOnly(),
        compareAndSwap: async () => readOnly(),
      },
      chainId,
    });
    return await checkpoints.getConflict();
  } catch (error) {
    if (error instanceof InitialCheckpointProofSourceError) throw error;
    throw new InitialCheckpointProofSourceError('read-failed', path, { cause: error });
  }
}

/** 一個條目內對指定檢查點的投票；不是這條帳本的提案或投票事件時為 null。 */
function voteOfEntry(
  bytes: Uint8Array,
  ledgerAddress: string,
  checkpointCids: ReadonlySet<CID>,
): RebirthCheckpointVote | null {
  let entry: { id?: unknown; payload?: { value?: unknown } | null } | null;
  try {
    entry = dagCbor.decode(bytes);
  } catch {
    return null;
  }
  if (entry?.id !== ledgerAddress) return null;
  const event = entry.payload?.value;
  if (!isExactLedgerEvent(event)) return null;
  if (
    event['type'] !== 'ledger-checkpoint-proposal' &&
    event['type'] !== 'ledger-checkpoint-signature'
  )
    return null;
  const vote = rebirthCheckpointVoteOf(
    event as unknown as Parameters<typeof rebirthCheckpointVoteOf>[0],
  );
  return checkpointCids.has(vote.checkpointCid) ? vote : null;
}

/** 逐條讀條目儲存，取出對指定檢查點的投票；沒有條目儲存時為空。每讀一條各有時限。 */
async function readEntryVotes(
  dataDir: string,
  ledgerAddress: string,
  checkpointCids: ReadonlySet<CID>,
  timeoutMs: number,
): Promise<RebirthCheckpointVote[]> {
  const directory = entryBlockstoreDirectory(dataDir);
  if (!(await isDirectory(directory))) return [];
  const entries = createEntryBlockstore(dataDir);
  const votes: RebirthCheckpointVote[] = [];
  try {
    await withinTimeout(Promise.resolve(entries.open()), timeoutMs, directory);
    const iterator = entries.getAll();
    const readNext = async (): Promise<Uint8Array | null> => {
      const next = await iterator.next();
      if (next.done === true) return null;
      const chunks: Uint8Array[] = [];
      for await (const chunk of next.value.bytes) chunks.push(chunk);
      return new Uint8Array(Buffer.concat(chunks));
    };
    for (;;) {
      const bytes = await withinTimeout(readNext(), timeoutMs, directory);
      if (bytes === null) return votes;
      const vote = voteOfEntry(bytes, ledgerAddress, checkpointCids);
      if (vote !== null) votes.push(vote);
    }
  } catch (error) {
    if (error instanceof InitialCheckpointProofSourceError) throw error;
    throw new InitialCheckpointProofSourceError('read-failed', directory, { cause: error });
  } finally {
    await entries.close();
  }
}

/**
 * 開啟 pinning 資料目錄的讀取器。
 *
 * - 本體：先讀檢查點庫；值超過上限或與 CID 不符時改讀 `ledger-blocks/`。
 * - 憑證：讀檢查點庫的憑證鍵。
 * - 內容塊與條目：依序讀 `ledger-blocks/`、`entry-blocks/`；兩者只差收到的 CID 字串的寫法。
 *
 * @param dataDir pinning 資料目錄（停機後的副本）。
 * @param chainId 來源帳本的 chainId。
 * @param options 時限。
 * @param requireCheckpointStore 沒有這條鏈的檢查點庫時是否失敗；作為額外來源時只讀區塊即可。
 * @returns 開啟後的讀取器。
 * @throws InitialCheckpointProofSourceError 目錄不存在、需要而沒有檢查點庫、鎖被持有、開庫失敗或逾時。
 */
export async function openPinningDataDirSource(
  dataDir: string,
  chainId: ChainId,
  options: InitialCheckpointProofSourceOptions = {},
  requireCheckpointStore = true,
): Promise<OpenedInitialCheckpointProofSource> {
  const timeoutMs = options.timeoutMs ?? INITIAL_CHECKPOINT_PROOF_SOURCE_TIMEOUT_MS;
  await requireDirectory(dataDir);
  const storeDirectory = checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId);
  let store: ReadOnlyLevel | null = null;
  if (await isDirectory(storeDirectory)) store = await openReadOnlyLevel(storeDirectory, timeoutMs);
  else if (requireCheckpointStore)
    throw new InitialCheckpointProofSourceError('checkpoint-store-missing', storeDirectory);
  const ledgerBlocks = join(dataDir, 'ledger-blocks');
  const blockDirectories = [ledgerBlocks, entryBlockstoreDirectory(dataDir)];
  const readBlock =
    (parse: RequestedCidParser) =>
    async (cid: CID, maxBytes: number): Promise<Uint8Array | null> => {
      const parsed = parse(cid);
      return parsed === null ? null : readFsBlock(blockDirectories, parsed, maxBytes);
    };
  const source: InitialCheckpointProofSource = {
    readCheckpointBody: async (cid, maxBytes) => {
      const parsed = parseContentCid(cid);
      if (parsed === null) return null;
      const stored = await store?.get(cid, maxBytes);
      if (stored !== undefined && stored !== null && cidMatchesBytes(cid, stored)) return stored;
      return readFsBlock([ledgerBlocks], parsed, maxBytes);
    },
    readCheckpointCertificate: async (cid, maxBytes) =>
      parseContentCid(cid) === null
        ? null
        : ((await store?.get(`${LEDGER_CHECKPOINT_CERTIFICATE_KEY_PREFIX}${cid}`, maxBytes)) ??
          null),
    readContentBlock: readBlock(parseContentCid),
    readEntryBlock: readBlock(parseEntryCid),
  };
  return {
    kind: 'pinning-data-dir',
    path: dataDir,
    source: withInitialCheckpointProofReadTimeout(source, timeoutMs, dataDir),
    conflicts: {
      readConflict: async () =>
        store === null
          ? null
          : withinTimeout(
              readStoredConflict(store, chainId, storeDirectory),
              timeoutMs,
              storeDirectory,
            ),
      readVotes: (checkpointCids) =>
        readEntryVotes(dataDir, `/orbitdb/${chainId}`, checkpointCids, timeoutMs),
    },
    close: () => closeAll(store === null ? [] : [store]),
  };
}

/**
 * 開啟治理簽署工具資料目錄的讀取器：內容塊與條目依序讀 `content-blocks/`、`entry-blocks/`（Level，
 * 鍵是完整 CID 字串；以該 CID 的 base32 與 base58btc 寫法查）。本體同樣從這兩個庫讀；憑證不從這個
 * 目錄讀。
 */
async function openSignerDataDirSource(
  directory: string,
  timeoutMs: number,
): Promise<OpenedInitialCheckpointProofSource> {
  const databases: ReadOnlyLevel[] = [];
  try {
    for (const name of ['content-blocks', 'entry-blocks']) {
      const path = join(directory, name);
      if (await isDirectory(path)) databases.push(await openReadOnlyLevel(path, timeoutMs));
    }
  } catch (error) {
    await closeAll(databases).catch(() => undefined);
    throw error;
  }
  const readBlock =
    (parse: RequestedCidParser) =>
    async (cid: CID, maxBytes: number): Promise<Uint8Array | null> => {
      const parsed = parse(cid);
      return parsed === null ? null : readLevelBlock(databases, parsed, maxBytes);
    };
  return {
    kind: 'signer-data-dir',
    path: directory,
    source: withInitialCheckpointProofReadTimeout(
      {
        readCheckpointBody: readBlock(parseContentCid),
        readCheckpointCertificate: async () => null,
        readContentBlock: readBlock(parseContentCid),
        readEntryBlock: readBlock(parseEntryCid),
      },
      timeoutMs,
      directory,
    ),
    close: () => closeAll(databases),
  };
}

/** 區塊目錄的讀取器：以各種 CID 寫法找 `<CID>.block` 檔。 */
function blocksDirSource(directory: string, timeoutMs: number): OpenedInitialCheckpointProofSource {
  const readBlock =
    (parse: RequestedCidParser) =>
    async (cid: CID, maxBytes: number): Promise<Uint8Array | null> => {
      const parsed = parse(cid);
      if (parsed === null) return null;
      for (const spelling of cidSpellings(parsed)) {
        const bytes = await readBoundedFile(join(directory, `${spelling}.block`), maxBytes);
        if (bytes !== null) return bytes;
      }
      return null;
    };
  return {
    kind: 'blocks-dir',
    path: directory,
    source: withInitialCheckpointProofReadTimeout(
      {
        readCheckpointBody: readBlock(parseContentCid),
        readCheckpointCertificate: async () => null,
        readContentBlock: readBlock(parseContentCid),
        readEntryBlock: readBlock(parseEntryCid),
      },
      timeoutMs,
      directory,
    ),
    close: async () => undefined,
  };
}

/**
 * 辨識額外來源的排法：有 `content-blocks/` 子目錄是治理簽署工具資料目錄；有 `ledger-blocks/` 或
 * `checkpoints/` 子目錄是 pinning 資料目錄；兩者都不是而目錄內有 `.block` 檔是區塊目錄。同時符合
 * 兩種資料目錄、或都不符合時無法辨識。
 *
 * @param directory 額外來源的目錄。
 * @returns 排法。
 * @throws InitialCheckpointProofSourceError 目錄不存在（source-missing）或無法辨識（source-unrecognized）。
 */
export async function detectInitialCheckpointProofSourceKind(
  directory: string,
): Promise<InitialCheckpointProofSourceKind> {
  await requireDirectory(directory);
  const signer = await isDirectory(join(directory, 'content-blocks'));
  const pinning =
    (await isDirectory(join(directory, 'ledger-blocks'))) ||
    (await isDirectory(join(directory, 'checkpoints')));
  if (signer && !pinning) return 'signer-data-dir';
  if (pinning && !signer) return 'pinning-data-dir';
  if (!signer && !pinning) {
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && entry.name.endsWith('.block')))
      return 'blocks-dir';
  }
  throw new InitialCheckpointProofSourceError('source-unrecognized', directory);
}

/**
 * 開啟一個額外來源：先辨識排法，再開啟對應的讀取器。作為額外來源的 pinning 資料目錄沒有這條鏈的
 * 檢查點庫時只讀區塊。
 *
 * @param directory 額外來源的目錄（停機後的副本）。
 * @param chainId 來源帳本的 chainId。
 * @param options 時限。
 * @returns 開啟後的讀取器。
 * @throws InitialCheckpointProofSourceError 目錄不存在、無法辨識、鎖被持有、開庫失敗或逾時。
 */
export async function openExtraInitialCheckpointProofSource(
  directory: string,
  chainId: ChainId,
  options: InitialCheckpointProofSourceOptions = {},
): Promise<OpenedInitialCheckpointProofSource> {
  const timeoutMs = options.timeoutMs ?? INITIAL_CHECKPOINT_PROOF_SOURCE_TIMEOUT_MS;
  const kind = await detectInitialCheckpointProofSourceKind(directory);
  if (kind === 'pinning-data-dir')
    return openPinningDataDirSource(directory, chainId, options, false);
  if (kind === 'signer-data-dir') return openSignerDataDirSource(directory, timeoutMs);
  return blocksDirSource(directory, timeoutMs);
}
