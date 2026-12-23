/**
 * 與執行環境無關的 Ledger 線上世代連線流程。每個世代借用 shell／行程生命週期的 content
 * storage，只擁有自己的網路 IPFS、Orbit entry store、checkpoint control storage 與 admission
 * outbox；環境專屬的建構點（IndexedDB 或 Level、Worker 或同執行緒 miner 等）全由 factories 提供。
 * 連線順序：先建 IPFS 與 checkpoint 庫並檢查 durable conflict，才開 Orbit log。log 的開庫邊界取
 * 淘汰邊界（最後一個已採納的檢查點）的 heads，不取 effective：衝突隔離把 effective 退回共同
 * previous，而它的 heads 在先前授予的邊界下可能已被本機淘汰（issue 001507）；狀態基底由帳本
 * 自行讀 effective。未給位址時
 * 以第一次開庫取得的 canonical address 推導 chainId，關閉暫時資源後以完整 chainId 重開；
 * 以完整 chainId 開庫前，從該鏈的 checkpoint control storage 讀取（首次以 CAS 建立）固定 Orbit
 * identity id，讓同一裝置重開後沿用同一寫入者 identity（准入事件日誌以鏈為範圍，不依身分）；動態 genesis
 * 的暫時開庫不帶 id、也不寫入。最後補完 pending boundary advance，並讓投票鎖定紀錄借用 checkpoint control storage 的
 * 讀寫視圖（關閉責任留在 checkpoint 庫，storage 只關一次）。同步中標記同樣借用這個視圖，鍵含 chainId。
 *
 * 以簽章鏈啟動：呼叫端提供 checkpointBootstrap、且已知帳本位址時，開 log 之前先決定起點
 * （checkpoint-bootstrap）。本機沒有檢查點、也沒有「已以創世為起點」的紀錄時向對等節點查詢：
 * 取得並驗證了鏈就把它落到本機，其中邊界條目以「帶著條目、以最新一代的 heads 為邊界開 log」寫入，
 * 這個 log 之後就是本世代的 log；來源回報尚無檢查點則以創世開庫；找不到來源或來源互斥時 connect
 * 以固定代碼失敗、不開庫。本機已有檢查點或紀錄時不查詢；設定要求首次起步時改以固定代碼失敗。
 * 允許找不到來源時以創世開庫的設定，遇到本機條目儲存已有條目或留有同步中標記時仍以固定代碼失敗。
 * 以創世為起點時，log 開啟成功之後才清掉殘留的同步中標記並寫下紀錄；開 log 失敗時都不寫，下一次
 * 連線照同一路徑重跑。動態 genesis 不查詢，並寫下紀錄。設定要求首次起步時的拒絕排在重新啟動到較新
 * 一代之前：留有「重新啟動進行中」紀錄的節點同樣被拒，不會接著重新啟動。
 *
 * 檢查點同步協定的回應端在 log 開啟後註冊（每個節點都回答別人的查詢），回傳的 log 埠在關閉前
 * 先撤除它。註冊是連線的最後一步，註冊失敗時沒有需要撤除的回應端。
 *
 * 檢查點之後條目的拉取（checkpoint-entries-pull）：設定了 checkpointBootstrap 時，連線後建立拉取器，
 * 在兩個時機要求背景拉取——這次連線以簽章鏈為起點（本機只有邊界條目），以及 log 通知遠端 heads
 * 的祖先補不齊。回傳的 log 埠在關閉前先取消訂閱並停止拉取器。
 *
 * 以來源檢查點證明為起算點：呼叫端提供 initialCheckpointProof（鏈重生後的帳本）時，每一次連線依序
 * 做三件事，本機已有起點、這一次不查詢時也一樣。(1) 建立任何資源之前比對描述與信任根：目標簽署者
 * 與信任根的治理簽署者逐項相同、來源帳本位址不是由信任根算出的本鏈位址、描述的 commitment 等於
 * 信任根的 rebirthCommitment、目標世代與網路標籤等於信任根的值；不取任何區塊。(2) 網路 IPFS 建立
 * 之後、開 checkpoint control storage 之前，以本世代的區塊存取驗證明，並核對驗過的起始狀態（套用
 * 名單變更之後）的治理簽署者與信任根相同。(3) 簽章鏈驗證的起算點取自驗過的起始狀態（治理簽署者與
 * derivedAt），請求端與同步監看都用它。任何一步不過，connect 以固定代碼失敗：不查詢、不開檢查點庫
 * （checkpoint control storage）、不讀寫條目儲存、不開 log。描述在建立 stack 時複製一份並凍結，
 * 各次連線與回傳的埠都用這一份；呼叫端之後改寫自己的物件不影響它。
 *
 * 清空進行中的紀錄（ledger-resync-required）還在時，connect 在開任何帳本儲存之前以固定代碼失敗；
 * 清空本身見 ledger-local-reset。
 *
 * 同步監看（ledger-sync-monitor）：設定了 checkpointBootstrap 時，連線後定期向對等節點比對最新
 * 檢查點，狀態經回傳的 syncStatus 埠交給帳本放進復原狀態。監看發現來源較新時只要求條目拉取，
 * 並與持有來源最新一代的節點各做一次 heads 交換，不把查詢到的檢查點交給採納流程；回傳的 log 埠
 * 在關閉前先停止它。
 *
 * 以本機最新一代為起點重新啟動到較新的一代（checkpoint-rebase）：呼叫端先以
 * requestCheckpointRebase 提出要求，再關閉目前的世代並重新 connect；connect 在開 log 之前執行，
 * 取得並驗證了較新的各代、狀態塊與邊界條目之後才清掉本機條目、落盤並改 latest，檢查點庫保留。
 * 要求只對下一次 connect 有效，不論成功或失敗；清除條目之後中斷的，由「重新啟動進行中」紀錄讓
 * 之後的每一次 connect 接著做完，不需要再提出要求。換到較新一代的時間記在 rebaseHistory（呼叫端
 * 提供時跨 stack 保存，省略時只在這個 stack 的記憶體裡），同步監看據以套用最短間隔。
 * 關閉順序：呼叫端先關 Ledger port（orbit log），再呼叫 shutdown 停止網路 IPFS。
 */
import { peerIdFromString } from '@libp2p/peer-id';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import type { PeerId, Timestamp } from '@open4wd/interfaces';
import {
  bootstrapLedgerFromCheckpointChain,
  untilAborted,
  commitLedgerGenesisStart,
  chainIdFromLedgerAddress,
  createCheckpointEntriesPuller,
  createCheckpointSyncClient,
  createCheckpointSyncMarkerStore,
  createLedgerCheckpointRebasePendingStore,
  createLedgerGenesisOriginStore,
  createLedgerLocalResetPendingStore,
  createLibp2pCheckpointSyncTransport,
  LEDGER_CHECKPOINT_BOOTSTRAP_ALREADY_INITIALIZED,
  LEDGER_DERIVED_STATE_MAX_BYTES,
  LEDGER_RECOVERY_RETRY_DELAYS_MS,
  LEDGER_SIGNER_SET_MAX_BYTES,
  LedgerCheckpointBootstrapError,
  assertInitialCheckpointProofTargetsTrustRoot,
  assertInitialCheckpointStateTargetsTrustRoot,
  readLocalCheckpointSyncBase,
  rebaseLedgerToNewerCheckpoint,
  resolveInitialCheckpointState,
  snapshotInitialCheckpointProof,
  startCheckpointSyncService,
  type createBlockAccess,
  type createCheckpointStore,
  type createCheckpointVoteLockStore,
  type openOrbitEventLog,
} from '../ledger';
import type {
  BlockAccess,
  BorrowedLedgerContentStorage,
  ChainId,
  CheckpointAdoptionMode,
  CheckpointControlStorage,
  CheckpointEntriesPuller,
  CheckpointSyncClient,
  CheckpointSyncDialer,
  CheckpointSyncLibp2p,
  CheckpointSyncService,
  CheckpointSyncSource,
  CheckpointSyncTransport,
  DerivedState,
  InitialCheckpointProof,
  LedgerCheckpointBootstrapOutcome,
  LedgerCheckpointRebaseOutcome,
  LedgerIpfs,
  LedgerPorts,
} from '../ledger';
import { createLedgerSyncMonitor, type LedgerSyncMonitor } from './ledger-sync-monitor';
import type { AdmissionMiner } from '../ledger/ledger-admission-miner';
import {
  LedgerTrustRootMismatchError,
  ledgerManifestBlocks,
  type LedgerTrustRoot,
} from '../ledger/ledger-manifest';
import type { LedgerAdmissionOutbox } from '../ledger/ledger-admission-outbox';

/**
 * 可重新連線的 Ledger 世代邊界。stack 只擁有線上資源，絕不公開 cache、pin、GC 或借用儲存區的
 * 生命週期 authority。
 */
export interface LedgerStack {
  /**
   * 在借用的 authority 儲存區上建立一個線上世代。
   *
   * @param signal 中止這次連線：驗證明、向其他節點查詢並以簽章鏈啟動或重新啟動、取狀態塊等等待
   *   盡快結束，已建立的資源依反向順序關閉（log、事件日誌、檢查點庫、網路 IPFS）後以中止原因拒絕；
   *   之後可以照常 shutdown。
   * @returns checkpoint、admission、Orbit 與區塊存取就緒後的 Ledger port。
   * @throws 已在連線／已連線、已中止，或任何世代資源啟動失敗時拋出。
   */
  connect(signal?: AbortSignal): Promise<LedgerPorts>;
  /**
   * 呼叫端關閉 Ledger port 後停止已連線的網路 IPFS。此操作具冪等性，且絕不關閉借用的 authority 儲存區。
   *
   * @returns 世代擁有的網路清理後結束的 Promise。
   * @throws 連線仍在進行或世代網路清理失敗時拋出。
   */
  shutdown(): Promise<void>;
  /**
   * 最近一次成功的 connect 如何決定帳本的起點；供對外狀態讀取（是否以簽章鏈為起點、來源旗標與
   * 各來源的處置）。沒有設定 checkpointBootstrap、動態 genesis，或尚未成功連線時為 null。
   */
  lastCheckpointBootstrap(): LedgerCheckpointBootstrapOutcome | null;
  /**
   * 目前這次連線的條目拉取器：立即拉一輪（pull）、要求背景拉取（request）、等背景拉取結束
   * （idle）。沒有設定 checkpointBootstrap、尚未連線或已 shutdown 時為 null。log 埠關閉後它已
   * 停止，pull 回 stopped。
   */
  checkpointEntriesPull(): Pick<CheckpointEntriesPuller, 'pull' | 'request' | 'idle'> | null;
  /**
   * 這個 stack 的檢查點同步請求端（跨連線沿用，保留歷次已驗的鏈與拒絕名單）；供連線之後的查詢
   * 使用。沒有設定 checkpointBootstrap、或還沒有任何一次連線建立過它時為 null。
   */
  checkpointSyncClient(): CheckpointSyncClient | null;
  /**
   * 目前這次連線的同步監看：讀目前的同步狀態（status）、立即向對等節點比對一次（check）。沒有設定
   * checkpointBootstrap、尚未連線或已 shutdown 時為 null。log 埠關閉後它已停止，check 回當時的狀態。
   */
  syncMonitor(): Pick<LedgerSyncMonitor, 'status' | 'check' | 'recheck'> | null;
  /**
   * 要求下一次 connect 以本機最新一代為起點重新啟動到對等節點較新的一代（本機條目會被清掉、
   * 檢查點庫保留）。只在設定了 checkpointBootstrap 時有作用；要求在下一次 connect 用掉，不論
   * 成功或失敗。呼叫端要先關閉目前的世代再 connect。
   */
  requestCheckpointRebase(): void;
  /**
   * 最近一次成功的 connect 中重新啟動的結果；那次 connect 沒有執行重新啟動時為 null。
   */
  lastCheckpointRebase(): LedgerCheckpointRebaseOutcome | null;
}

/** 鏈驗證由創世起算的起算點：創世簽署者（去除重複後字串升冪）與創世狀態的 derivedAt。 */
export interface LedgerStackChainStart {
  readonly authority: readonly PeerId[];
  readonly derivedAt: Timestamp;
}

/** 以簽章鏈啟動的設定。 */
export interface LedgerStackCheckpointBootstrap {
  /**
   * 鏈驗證的起算點；必須與帳本的創世狀態一致，見 {@link checkpointBootstrapGenesisOf}。一般創世
   * 必須提供。stack 帶 initialCheckpointProof 時必須省略：起算點取自驗過的起始狀態。
   */
  readonly genesis?: LedgerStackChainStart;
  /** 本節點採納檢查點的方式；省略時為 full-refold。必須與帳本的設定相同。 */
  readonly adoptionMode?: CheckpointAdoptionMode;
  /**
   * 時限內找不到任何可用來源時是否改以創世開庫。只給自己就能建立這條鏈的節點使用；省略或
   * false 時 connect 以可重試的固定代碼失敗。本機有先前落盤中斷的殘留（同步中標記或條目）時
   * connect 仍以固定代碼失敗。
   */
  readonly allowGenesisWithoutSource?: boolean;
  /**
   * 要求本機尚未決定起點（操作者明示的首次起步）：本機已有檢查點或「已以創世為起點」的紀錄時
   * connect 以固定代碼失敗，不查詢、不開 log。
   */
  readonly requireFirstStart?: boolean;
  /** 本機時鐘（鏈的代數上界、過時旗標）；省略時為 Date.now。 */
  readonly now?: () => number;
  /** 啟動連續多久沒有進展就失敗；省略時取協定常數。測試可縮短。 */
  readonly timeoutMs?: number;
  /** 一次啟動不論進展的總時限；省略時取協定常數。測試可縮短。 */
  readonly maxMs?: number;
  /** 重新查詢的間隔；省略時取協定常數。測試可縮短。 */
  readonly retryMs?: number;
  /** 來源回報額度用完後等多久再查詢；省略時為回應端每來源額度的窗口長度。測試可縮短。 */
  readonly rateLimitWaitMs?: number;
  /**
   * 本機規則簿內的規則 epoch（與組裝帳本時使用的規則簿相同）。提供時，以簽章鏈取得的檢查點狀態
   * 所記的 epoch 不在其中就不落盤、connect 以固定代碼失敗；省略時由帳本開庫擋下。
   */
  readonly ruleEpochs?: readonly string[];
  /** 同步監看的間隔與寬限時間；省略的項目取協定常數。測試可縮短。 */
  readonly monitor?: {
    readonly intervalMs?: number;
    readonly graceMs?: number;
    readonly rebaseMinIntervalMs?: number;
  };
}

/**
 * 由帳本的創世狀態得出鏈驗證的起算點。
 *
 * @param genesis 帳本使用的創世狀態（與 Open4wdLedger 的 genesisState 相同）。
 * @returns 創世簽署者（去除重複後字串升冪）與創世狀態的 derivedAt。
 */
export function checkpointBootstrapGenesisOf(genesis: DerivedState): LedgerStackChainStart {
  return {
    authority: [...new Set(genesis.economyConfig.governanceSigners)].sort(),
    derivedAt: genesis.derivedAt,
  };
}

/** Ledger stack 各可替換建構點的 factory 集合；環境差異只在這裡注入。 */
export interface LedgerStackFactories {
  /** 以借用的內容儲存建立此世代擁有的網路 IPFS。 */
  createLedgerIpfs: (options: {
    libp2p: unknown;
    contentStorage: BorrowedLedgerContentStorage;
  }) => Promise<LedgerIpfs>;
  /** 開啟依 chainId 分開的 checkpoint control storage；未分鏈時 chainId 為 undefined。 */
  createCheckpointControlStorage: (chainId?: ChainId) => Promise<CheckpointControlStorage>;
  createCheckpointStore: typeof createCheckpointStore;
  openOrbitEventLog: typeof openOrbitEventLog;
  createBlockAccess: typeof createBlockAccess;
  createVoteLockStore: typeof createCheckpointVoteLockStore;
  /** 開啟依 chainId 分開的持久 admission outbox；未分鏈時不帶 chainId。 */
  createAdmissionOutbox: (options: { chainId?: ChainId }) => Promise<LedgerAdmissionOutbox>;
  /** 建立此世代使用的 admission 工作量計算器。 */
  createAdmissionMiner: () => AdmissionMiner;
  /** 建立檢查點同步協定請求端使用的傳輸（列出已連線的來源、對來源一問一答）。 */
  createCheckpointSyncTransport: (options: {
    libp2p: unknown;
    ledgerAddress: string;
  }) => CheckpointSyncTransport;
  /** 在此世代的網路上註冊檢查點同步協定的回應端。 */
  startCheckpointSyncService: (options: {
    libp2p: unknown;
    ledgerAddress: string;
    source: CheckpointSyncSource;
  }) => Promise<CheckpointSyncService>;
}

/** 走 libp2p 連線的檢查點同步建構點；瀏覽器與 node 的正式組裝共用。 */
export const LIBP2P_CHECKPOINT_SYNC_FACTORIES: Pick<
  LedgerStackFactories,
  'createCheckpointSyncTransport' | 'startCheckpointSyncService'
> = {
  createCheckpointSyncTransport: ({ libp2p, ledgerAddress }) =>
    createLibp2pCheckpointSyncTransport({ libp2p: libp2p as CheckpointSyncDialer, ledgerAddress }),
  startCheckpointSyncService: ({ libp2p, ledgerAddress, source }) =>
    startCheckpointSyncService({ libp2p: libp2p as CheckpointSyncLibp2p, ledgerAddress, source }),
};

/** createLedgerStack 的依賴；factories 必須明確提供，不含任何環境預設。 */
export interface LedgerStackOptions {
  /** 可替換線上世代擁有的 libp2p 節點。 */
  libp2p: unknown;
  /** 每個世代借用且精確保留身分的長生命週期內容儲存區。 */
  contentStorage: BorrowedLedgerContentStorage;
  /**
   * 既有 `/orbitdb/...` 位址；未給或是空字串時選用動態 genesis。其他不是形狀合法位址的字串（含只有
   * 空白字元的字串）以 `TypeError` 拒絕。
   */
  ledgerAddress?: string;
  /**
   * 部署的信任根（創世治理簽署者、網路標籤、世代、來源檢查點證明的 commitment）：動態 genesis 時寫進
   * 帳本 manifest 的 meta；帶形狀合法的位址連線時，位址不是由它算出的位址即以
   * `ledger-trust-root-mismatch` 失敗，信任根不合格式而算不出位址則以 `TypeError` 失敗；兩者都不建立
   * 資源、不向對等節點查詢。
   */
  trustRoot: LedgerTrustRoot;
  /**
   * 鏈重生後的帳本的來源檢查點證明（與帳本的 initialCheckpointProof 相同）。提供時，每一次連線在
   * 建立任何資源之前比對描述與信任根，再以本世代的區塊存取驗證明；任何一步不過即以
   * `ledger-initial-checkpoint-*` 的固定代碼失敗，不查詢、不開檢查點庫（checkpoint control
   * storage）、不讀寫條目儲存、不開 log。建立 stack 時複製一份並凍結，回傳的埠帶著這一份。
   */
  initialCheckpointProof?: InitialCheckpointProof;
  /**
   * 以簽章鏈啟動的設定；省略時不查詢對等節點，本機沒有檢查點即以創世開庫。
   */
  checkpointBootstrap?: LedgerStackCheckpointBootstrap;
  /**
   * 最近一次換到較新一代的時間（本機時鐘）的保存處；同步監看據以判斷距上一次重新啟動是否已滿
   * 最短間隔。呼叫端每個世代建立新的 stack 時，提供同一個保存處讓最短間隔跨 stack 有效。省略時
   * 只記在這個 stack 的記憶體裡。
   */
  rebaseHistory?: LedgerStackRebaseHistory;
  /** 環境專屬的資源建構點。 */
  factories: LedgerStackFactories;
}

/** 最近一次換到較新一代的時間的保存處，見 {@link LedgerStackOptions.rebaseHistory}。 */
export interface LedgerStackRebaseHistory {
  /** 最近一次換到較新一代的時間；沒有時為 null。 */
  read(): number | null;
  /** 記下這次換到較新一代的時間。 */
  record(at: number): void;
}

/** 固定 Orbit identity id 在 checkpoint control storage 的鍵前綴；完整鍵為 `<前綴>:<chainId>`。 */
export const LEDGER_ORBIT_ID_KEY_PREFIX = '__ledger_orbit_id_v1__';

const ORBIT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** checkpoint control storage 內的固定 Orbit identity id 紀錄不是小寫 UUID 時拋出；不自動覆寫。 */
export class LedgerOrbitIdCorruptError extends Error {
  readonly code = 'ledger-orbit-id-corrupt';
  constructor() {
    super('ledger orbit id record is corrupt');
    this.name = 'LedgerOrbitIdCorruptError';
  }
}

function decodeOrbitId(bytes: Uint8Array): string {
  let value: string;
  try {
    value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new LedgerOrbitIdCorruptError();
  }
  if (!ORBIT_ID_PATTERN.test(value)) throw new LedgerOrbitIdCorruptError();
  return value;
}

/**
 * 讀取某條鏈的固定 Orbit identity id；不存在時產生新 id 並以 compareAndSwap 首寫。並行首寫只有
 * 一方成功，另一方讀回成功者的值。id 只是本機 keystore 的標籤，不從任何玩家金鑰推導。
 *
 * @param storage 該鏈的 checkpoint control storage。
 * @param chainId 該鏈的 chainId（鍵的一部分）。
 * @param generateId 產生新 id 的函式；預設 `crypto.randomUUID`。
 * @returns 該鏈在本機的固定 Orbit identity id。
 * @throws LedgerOrbitIdCorruptError 既有紀錄不是小寫 UUID 時；CAS 失敗後仍讀不到紀錄時拋出 Error。
 */
export async function loadOrCreateLedgerOrbitId(
  storage: CheckpointControlStorage,
  chainId: ChainId,
  generateId: () => string = () => globalThis.crypto.randomUUID(),
): Promise<string> {
  const key = `${LEDGER_ORBIT_ID_KEY_PREFIX}:${chainId}`;
  const existing = await storage.get(key);
  if (existing !== undefined) return decodeOrbitId(existing);
  const created = generateId();
  if (!ORBIT_ID_PATTERN.test(created)) throw new RangeError('generated orbit id is not a UUID');
  if (await storage.compareAndSwap(key, undefined, new TextEncoder().encode(created)))
    return created;
  const winner = await storage.get(key);
  if (winner === undefined)
    throw new Error('ledger orbit id compare-and-swap lost without a record');
  return decodeOrbitId(winner);
}

/**
 * checkpoint control storage 的讀寫視圖（不含 close）。投票鎖定紀錄以它寫入，關閉責任留在
 * checkpoint 庫。
 */
function borrowedControlStorage(storage: CheckpointControlStorage): CheckpointControlStorage {
  return {
    get: (key) => storage.get(key),
    put: (key, value) => storage.put(key, value),
    compareAndSwap: (key, expectedValue, nextValue) =>
      storage.compareAndSwap(key, expectedValue, nextValue),
  };
}

// 判定落後原因時讀本機狀態塊的等待上限：塊在本機時立即讀到；不在本機時不為一次判定久等。
const LOCAL_BLOCK_READ_TIMEOUT_MS = 1_000;

/**
 * 把 blockstore 的讀取結果（bytes，或 bytes 片段的序列）收成單一 bytes；形狀不符、或合計超過
 * maxBytes 時回 undefined。
 */
async function collectBlockBytes(
  source: unknown,
  maxBytes = Infinity,
): Promise<Uint8Array | undefined> {
  if (source instanceof Uint8Array) return source.byteLength > maxBytes ? undefined : source;
  if (typeof source !== 'object' || source === null || !(Symbol.asyncIterator in source))
    return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of source as AsyncIterable<unknown>) {
    if (!(chunk instanceof Uint8Array)) return undefined;
    chunks.push(chunk);
    total += chunk.byteLength;
    if (total > maxBytes) return undefined;
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * 回應端讀取的本機資料：檢查點庫、本世代的條目儲存、借用的內容儲存中的簽署者集合塊，以及本世代
 * log 的檢查點切面。簽署者集合塊直接讀借用的本機內容儲存、先確認本機有才讀：不經區塊存取——它的
 * 讀取在本機沒有時會向網路取塊，並把取回的塊寫入本機，而回應端只讀本機、不寫入。
 */
function checkpointSyncSourceOf(
  ipfs: LedgerIpfs,
  checkpoints: CheckpointSyncSource['checkpoints'],
  content: BorrowedLedgerContentStorage['blockstore'],
  log: Pick<Awaited<ReturnType<typeof openOrbitEventLog>>, 'ledgerCutNodes'>,
): CheckpointSyncSource {
  return {
    checkpoints,
    cut: () => {
      try {
        return log.ledgerCutNodes();
      } catch {
        // 切面讀不到（log 已關閉）時不回答條目查詢。
        return undefined;
      }
    },
    entries: {
      get: async (hash) => {
        const cid = MultiformatsCID.parse(hash, base58btc);
        if (!(await ipfs.entryBlockstore.has(cid))) return undefined;
        return collectBlockBytes(await ipfs.entryBlockstore.get(cid));
      },
    },
    signerSets: {
      get: async (cid) => {
        const parsed = MultiformatsCID.parse(cid);
        if (!(await content.has(parsed))) return undefined;
        return collectBlockBytes(await content.get(parsed), LEDGER_SIGNER_SET_MAX_BYTES);
      },
    },
  };
}

/**
 * 回傳給呼叫端的 log 埠：關閉（stop 或 close）之前先執行 beforeClose；beforeClose 失敗時仍關閉
 * log，再拋出該失敗。
 */
function closingAfter<Log extends { stop(): Promise<void> }>(
  log: Log,
  beforeClose: () => Promise<void>,
): Log {
  const wrap =
    (close: () => Promise<void>): (() => Promise<void>) =>
    async () => {
      let failure: unknown;
      let failed = false;
      try {
        await beforeClose();
      } catch (cause) {
        failed = true;
        failure = cause;
      }
      await close();
      if (failed) throw failure;
    };
  const close = (log as { close?: () => Promise<void> }).close;
  return {
    ...log,
    stop: wrap(() => log.stop()),
    ...(close === undefined ? {} : { close: wrap(() => close.call(log)) }),
  };
}

/**
 * 設定裡的起算點：帶來源檢查點證明時起算點取自驗過的起始狀態，設定不得另給；一般創世設定了以
 * 簽章鏈啟動時必須給。
 *
 * @returns 設定的起算點；沒有設定以簽章鏈啟動，或帶來源檢查點證明時為 null。
 * @throws {TypeError} 兩者同時提供，或一般創世的以簽章鏈啟動沒有起算點時。
 */
function configuredChainStartOf(options: LedgerStackOptions): LedgerStackChainStart | null {
  const configured = options.checkpointBootstrap?.genesis;
  if (options.initialCheckpointProof !== undefined) {
    if (configured !== undefined)
      throw new TypeError(
        'checkpointBootstrap.genesis and initialCheckpointProof are mutually exclusive',
      );
    return null;
  }
  if (options.checkpointBootstrap === undefined) return null;
  if (configured === undefined)
    throw new TypeError('checkpointBootstrap.genesis is required without initialCheckpointProof');
  return configured;
}

/**
 * 連線階段用的區塊存取：取塊與 pin（可能向網路取塊）在 signal 中止時立即以中止原因結束；寫入照常。
 * 被放棄的取塊由之後的 IPFS 停止結束。
 */
function abortableBlockAccess(blocks: BlockAccess, signal: AbortSignal | undefined): BlockAccess {
  if (signal === undefined) return blocks;
  return {
    putDagCbor: (bytes) => blocks.putDagCbor(bytes),
    putRaw: (bytes) => blocks.putRaw(bytes),
    ...(blocks.putExact === undefined
      ? {}
      : { putExact: (cid, bytes) => blocks.putExact!(cid, bytes) }),
    get: (cid, timeoutMs, maxBytes) => untilAborted(blocks.get(cid, timeoutMs, maxBytes), signal),
    pin: (cid) => untilAborted(blocks.pin(cid), signal),
  };
}

/**
 * 建立可重新連線且借用一個長生命週期內容 authority 的 Ledger stack。
 *
 * @param options 網路身分、共用內容儲存區、選填 Ledger 位址與環境 factory。
 * @returns 具有連線與僅世代關閉生命週期操作的 stack。
 * @throws {TypeError} 以簽章鏈啟動的起算點與來源檢查點證明的組合不合格時。
 */
export function createLedgerStack(options: LedgerStackOptions): LedgerStack {
  const { factories } = options;
  const configuredChainStart = configuredChainStartOf(options);
  // 描述固定為建立當下的內容：比對、驗證與交給帳本的都是這一份。
  const proof =
    options.initialCheckpointProof === undefined
      ? undefined
      : snapshotInitialCheckpointProof(options.initialCheckpointProof);
  let ipfsRef: LedgerIpfs | null = null;
  let connecting = false;
  let bootstrapOutcome: LedgerCheckpointBootstrapOutcome | null = null;
  // 請求端跨 connect 沿用：先前已驗證的各頁留在它的記憶體裡，重試時由已驗的位置續取。
  let syncClient: CheckpointSyncClient | null = null;
  let entriesPuller: CheckpointEntriesPuller | null = null;
  let syncMonitor: LedgerSyncMonitor | null = null;
  let rebaseRequested = false;
  let rebaseOutcome: LedgerCheckpointRebaseOutcome | null = null;
  /** 最近一次換到較新一代的時間（本機時鐘）；同步監看據以判斷距上一次重新啟動是否已滿最短間隔。 */
  let lastRebaseAt: number | null = null;
  const rebaseHistory: LedgerStackRebaseHistory = options.rebaseHistory ?? {
    read: () => lastRebaseAt,
    record: (at) => {
      lastRebaseAt = at;
    },
  };
  return {
    lastCheckpointBootstrap: () => bootstrapOutcome,
    checkpointEntriesPull: () => entriesPuller,
    checkpointSyncClient: () => syncClient,
    syncMonitor: () => syncMonitor,
    // 要求只在設定了 checkpointBootstrap 的連線流程裡被讀取。
    requestCheckpointRebase: () => {
      rebaseRequested = true;
    },
    lastCheckpointRebase: () => rebaseOutcome,
    connect: async (signal?: AbortSignal) => {
      if (connecting || ipfsRef !== null)
        throw new Error('ledger stack already connected or connecting');
      connecting = true;
      const throwIfAborted = (): void => signal?.throwIfAborted();
      let ipfs: LedgerIpfs | null = null;
      let checkpointStorage: CheckpointControlStorage | null = null;
      let checkpoints: Awaited<ReturnType<typeof createCheckpointStore>> | null = null;
      let log: Awaited<ReturnType<typeof openOrbitEventLog>> | null = null;
      let admissionOutbox: LedgerAdmissionOutbox | null = null;
      let puller: CheckpointEntriesPuller | null = null;
      let monitor: LedgerSyncMonitor | null = null;
      let unsubscribeShortfall: (() => void) | null = null;
      try {
        let chainId =
          options.ledgerAddress === undefined || options.ledgerAddress === ''
            ? undefined
            : chainIdFromLedgerAddress(options.ledgerAddress);
        // 帶位址連線：設定的位址必須是由本機信任根算出的位址。不同時在這裡就失敗——還沒有建立任何
        // 資源，也還沒有向對等節點查詢檢查點鏈、狀態塊或邊界條目。
        if (
          chainId !== undefined &&
          ledgerManifestBlocks(options.trustRoot).address !== options.ledgerAddress
        )
          throw new LedgerTrustRootMismatchError();
        // 帶來源檢查點證明：描述的目標、來源位址與 commitment 先與信任根比對。同樣還沒有建立任何
        // 資源，也不取任何區塊；不帶位址連線時來源位址與由信任根算出的位址比對。
        if (proof !== undefined)
          assertInitialCheckpointProofTargetsTrustRoot(proof, options.trustRoot);
        throwIfAborted();
        ipfs = await factories.createLedgerIpfs({
          libp2p: options.libp2p,
          contentStorage: options.contentStorage,
        });
        throwIfAborted();
        let blocks: BlockAccess | null = null;
        let provenChainStart: LedgerStackChainStart | null = null;
        if (proof !== undefined) {
          // 驗不過或區塊取不到時，checkpoint control storage 還沒有開，條目儲存沒有被讀寫。
          // 驗過的起始狀態再與信任根核對一次，起算點取自這份狀態本身。
          blocks = factories.createBlockAccess(ipfs);
          const initialState = await resolveInitialCheckpointState(
            proof,
            abortableBlockAccess(blocks, signal),
          );
          assertInitialCheckpointStateTargetsTrustRoot(initialState, options.trustRoot);
          provenChainStart = checkpointBootstrapGenesisOf(initialState);
        }
        // 設定了以簽章鏈啟動時一定有起算點（建立 stack 時已檢查）；只在該設定存在時讀取。
        const chainStart = (provenChainStart ?? configuredChainStart) as LedgerStackChainStart;
        throwIfAborted();
        checkpointStorage = await factories.createCheckpointControlStorage(chainId);
        // 先前的清空沒有完成時，本機的條目與檢查點庫可能只清了一部分：不讀、不開。
        if (chainId !== undefined)
          await createLedgerLocalResetPendingStore({
            storage: checkpointStorage,
            chainId,
          }).assertClear();
        checkpoints = await factories.createCheckpointStore({
          storage: checkpointStorage,
          ...(chainId === undefined ? {} : { chainId }),
        });
        // 開 Orbit log 前先讀 durable conflict（control 損毀時在此失敗），再取淘汰邊界：log 已授予
        // 過的淘汰範圍不隨衝突隔離後退，開庫邊界必須是它。
        await checkpoints.getConflict();
        let evictionBoundary = await checkpoints.getEvictionBoundary();
        let pendingBoundary = await checkpoints.getPendingBoundaryAdvance();
        admissionOutbox = await factories.createAdmissionOutbox(
          chainId === undefined ? {} : { chainId },
        );
        const admissionMiner = factories.createAdmissionMiner();
        // 已知 chainId 時這次就是正式開庫，先取得該鏈的固定 Orbit id；動態 genesis 的暫時開庫
        // 不帶 id，也不在未分鏈的 storage 留下任何紀錄。
        const orbitId =
          chainId === undefined
            ? undefined
            : await loadOrCreateLedgerOrbitId(checkpointStorage, chainId);
        const bootstrap = options.checkpointBootstrap;
        let outcome: LedgerCheckpointBootstrapOutcome | null = null;
        let rebase: LedgerCheckpointRebaseOutcome | null = null;
        /** 決定以創世為起點時，開庫成功之後才清標記、寫紀錄。 */
        let commitGenesis: (() => Promise<void>) | null = null;
        if (bootstrap !== undefined && chainId !== undefined && orbitId !== undefined) {
          // 已知位址：開 log 之前先決定起點。取得鏈時，邊界條目以「帶著條目、以最新一代的 heads
          // 為邊界開 log」寫入；這個 log 留作本世代的 log，之後任何一步失敗都由下方的清理關掉。
          const ledgerAddress = options.ledgerAddress as string;
          const openOutbox = admissionOutbox;
          const bootIpfs = ipfs;
          blocks ??= factories.createBlockAccess(ipfs);
          // 查詢、取狀態塊與 pin 都可能等網路：中止時這些等待立即結束。
          const bootBlocks = abortableBlockAccess(blocks, signal);
          syncClient ??= createCheckpointSyncClient({
            transport: factories.createCheckpointSyncTransport({
              libp2p: options.libp2p,
              ledgerAddress,
            }),
            ledgerAddress,
            genesis: chainStart,
            ...(bootstrap.now === undefined ? {} : { now: bootstrap.now }),
          });
          const bootMarker = createCheckpointSyncMarkerStore({
            storage: borrowedControlStorage(checkpointStorage),
            chainId,
          });
          const writeBoundaryEntries = async (
            heads: readonly string[],
            entries: readonly Uint8Array[],
          ): Promise<void> => {
            const previous = log;
            log = null;
            await previous?.stop();
            log = await factories.openOrbitEventLog({
              trustRoot: options.trustRoot,
              ipfs: bootIpfs,
              addressOrName: ledgerAddress,
              orbitId,
              checkpointBoundary: async () => heads,
              checkpointBoundaryEntries: entries,
              admission: { outbox: openOutbox, miner: admissionMiner },
              peerTargetFromString: peerIdFromString,
            });
          };
          const tuning = {
            ...(bootstrap.timeoutMs === undefined ? {} : { timeoutMs: bootstrap.timeoutMs }),
            ...(bootstrap.maxMs === undefined ? {} : { maxMs: bootstrap.maxMs }),
            ...(bootstrap.retryMs === undefined ? {} : { retryMs: bootstrap.retryMs }),
            ...(bootstrap.rateLimitWaitMs === undefined
              ? {}
              : { rateLimitWaitMs: bootstrap.rateLimitWaitMs }),
            ...(bootstrap.ruleEpochs === undefined ? {} : { ruleEpochs: bootstrap.ruleEpochs }),
            ...(signal === undefined ? {} : { signal }),
          };
          const rebasePending = createLedgerCheckpointRebasePendingStore({
            storage: borrowedControlStorage(checkpointStorage),
            chainId,
          });
          const genesisOrigin = createLedgerGenesisOriginStore({
            storage: borrowedControlStorage(checkpointStorage),
            chainId,
          });
          // 重新啟動到較新的一代：先前中斷的一定接著做；新的要求只在沒有未完成的邊界推進時執行
          // （有的話這次照常開庫把它補完，要求作廢，由上層再提出）。
          const resumeRebase = (await rebasePending.read()) !== null;
          const startRebase = rebaseRequested && pendingBoundary === null;
          rebaseRequested = false;
          // 操作者明示的首次起步：本機已有檢查點、「已以創世為起點」的紀錄，或留有「重新啟動進行中」
          // 的紀錄（只有決定過起點的節點才會有）時拒絕。判斷排在重新啟動之前：留有紀錄的節點在
          // 這裡就被拒絕，不會接著重新啟動。
          if (
            bootstrap.requireFirstStart === true &&
            (evictionBoundary !== null || resumeRebase || (await genesisOrigin.read()))
          )
            throw new LedgerCheckpointBootstrapError(
              LEDGER_CHECKPOINT_BOOTSTRAP_ALREADY_INITIALIZED,
              null,
            );
          if (resumeRebase || startRebase) {
            rebase = await rebaseLedgerToNewerCheckpoint({
              client: syncClient,
              blocks: bootBlocks,
              checkpoints,
              marker: bootMarker,
              pending: rebasePending,
              adoptionMode: bootstrap.adoptionMode ?? 'full-refold',
              clearEntries: async () => {
                // 先列完再刪：不在列舉進行中改動同一個儲存。
                const cids: unknown[] = [];
                for await (const { cid } of bootIpfs.entryBlockstore.getAll()) cids.push(cid);
                for (const cid of cids) await bootIpfs.entryBlockstore.delete(cid);
              },
              writeBoundaryEntries,
              ...tuning,
            });
            outcome = { kind: 'local' };
            evictionBoundary = await checkpoints.getEvictionBoundary();
            pendingBoundary = await checkpoints.getPendingBoundaryAdvance();
          } else {
            outcome = await bootstrapLedgerFromCheckpointChain({
              client: syncClient,
              blocks: bootBlocks,
              checkpoints,
              marker: bootMarker,
              genesisOrigin,
              adoptionMode: bootstrap.adoptionMode ?? 'full-refold',
              writeBoundaryEntries,
              hasLocalEntries: async () => {
                // 有一筆即足以判定，不列舉其餘。
                for await (const entry of bootIpfs.entryBlockstore.getAll())
                  if (entry !== undefined) return true;
                return false;
              },
              ...(bootstrap.allowGenesisWithoutSource === undefined
                ? {}
                : { allowGenesisWithoutSource: bootstrap.allowGenesisWithoutSource }),
              ...(bootstrap.requireFirstStart === undefined
                ? {}
                : { requireFirstStart: bootstrap.requireFirstStart }),
              ...tuning,
            });
            if (outcome.kind === 'checkpoint')
              evictionBoundary = await checkpoints.getEvictionBoundary();
            if (outcome.kind === 'genesis')
              commitGenesis = () => commitLedgerGenesisStart({ marker: bootMarker, genesisOrigin });
          }
        }
        throwIfAborted();
        log ??= await factories.openOrbitEventLog({
          trustRoot: options.trustRoot,
          ipfs,
          ...(options.ledgerAddress === undefined || options.ledgerAddress === ''
            ? {}
            : { addressOrName: options.ledgerAddress }),
          ...(orbitId === undefined ? {} : { orbitId }),
          checkpointBoundary: async () => evictionBoundary?.checkpoint.log_head_cids ?? null,
          admission: { outbox: admissionOutbox, miner: admissionMiner },
          peerTargetFromString: peerIdFromString,
        });
        // 中止時不寫下以創世為起點的紀錄：下一次連線照同一路徑重新決定起點。
        throwIfAborted();
        // 以創世開庫成功：這時才清殘留的同步中標記、寫下「已以創世為起點」紀錄。開庫失敗時兩者都
        // 不動，下一次連線照同一路徑重新決定起點。
        await commitGenesis?.();
        if (chainId === undefined) {
          // 動態 genesis：第一次 open 只為取得 canonical OrbitDB address，尚未允許任何
          // application write。立即關閉未分鏈的空 control/outbox，再以完整 chainId 重開。
          const ledgerAddress = log.address;
          chainId = chainIdFromLedgerAddress(ledgerAddress);
          await log.stop();
          log = null;
          await admissionOutbox.close();
          admissionOutbox = null;
          await checkpoints.close();
          checkpoints = null;
          checkpointStorage = await factories.createCheckpointControlStorage(chainId);
          await createLedgerLocalResetPendingStore({
            storage: checkpointStorage,
            chainId,
          }).assertClear();
          checkpoints = await factories.createCheckpointStore({
            storage: checkpointStorage,
            chainId,
          });
          await checkpoints.getConflict();
          evictionBoundary = await checkpoints.getEvictionBoundary();
          pendingBoundary = await checkpoints.getPendingBoundaryAdvance();
          admissionOutbox = await factories.createAdmissionOutbox({ chainId });
          log = await factories.openOrbitEventLog({
            trustRoot: options.trustRoot,
            ipfs,
            addressOrName: ledgerAddress,
            orbitId: await loadOrCreateLedgerOrbitId(checkpointStorage, chainId),
            checkpointBoundary: async () => evictionBoundary?.checkpoint.log_head_cids ?? null,
            admission: { outbox: admissionOutbox, miner: admissionMiner },
            peerTargetFromString: peerIdFromString,
          });
          // 本節點不帶位址開庫，就是以創世為這條鏈的起點：之後帶位址重開時不必再查詢。
          if (bootstrap !== undefined)
            await createLedgerGenesisOriginStore({
              storage: borrowedControlStorage(checkpointStorage),
              chainId,
            }).set();
        }
        if (pendingBoundary !== null && pendingBoundary.cid === evictionBoundary?.cid) {
          await log.advanceCheckpointBoundary?.(pendingBoundary.checkpoint.log_head_cids);
          await checkpoints.completeBoundaryAdvance(
            pendingBoundary.cid,
            await checkpoints.getRevision(),
          );
        }
        blocks ??= factories.createBlockAccess(ipfs);
        // 鎖定紀錄綁定最終的 chainId 與 control storage；動態 genesis 重開後才建立，不會寫進
        // 已關閉的暫時 storage。
        const voteLocks = factories.createVoteLockStore({
          storage: borrowedControlStorage(checkpointStorage),
          chainId,
        });
        // 同步中標記與鎖定紀錄一樣綁定最終的 chainId 與 control storage。連線本身不寫入標記；
        // 帳本在以全量重算採納新檢查點成功時清除它。
        const syncMarker = createCheckpointSyncMarkerStore({
          storage: borrowedControlStorage(checkpointStorage),
          chainId,
        });
        // 條目拉取器：只在設定了以簽章鏈啟動時建立（請求端的鏈驗證起算點由該設定提供）。建立
        // 本身不送任何請求；動態 genesis 到這裡才知道位址，請求端也在這時建立。
        if (bootstrap !== undefined) {
          const openCheckpoints = checkpoints;
          syncClient ??= createCheckpointSyncClient({
            transport: factories.createCheckpointSyncTransport({
              libp2p: options.libp2p,
              ledgerAddress: log.address,
            }),
            ledgerAddress: log.address,
            genesis: chainStart,
            ...(bootstrap.now === undefined ? {} : { now: bootstrap.now }),
          });
          const created = createCheckpointEntriesPuller({
            client: syncClient,
            latestCheckpoint: async () =>
              (await openCheckpoints.getEvictionBoundary())?.cid ?? null,
            log,
            retryDelaysMs: LEDGER_RECOVERY_RETRY_DELAYS_MS,
          });
          puller = created;
          unsubscribeShortfall = log.onRemoteJoinShortfall(() => created.request());
          // 同步監看：建立本身不送任何請求，連線完成後才開始。同步中標記只在本機已有檢查點時
          // 有意義；讀不出來（內容損毀）時當作沒有，不擋連線。
          const openBlocks = blocks;
          const openLog = log;
          let trustedBase: Awaited<ReturnType<typeof syncMarker.read>> = null;
          if (evictionBoundary !== null)
            try {
              trustedBase = await syncMarker.read();
            } catch {
              trustedBase = null;
            }
          const startFlags =
            rebase?.kind === 'rebased'
              ? rebase.flags
              : outcome?.kind === 'checkpoint'
                ? outcome.flags
                : null;
          monitor = createLedgerSyncMonitor({
            client: syncClient,
            readBase: () => readLocalCheckpointSyncBase(openCheckpoints, openBlocks),
            genesisAuthority: chainStart.authority,
            // 來源與本機同一代時由條目拉取補齊；來源已到下一代時拉取對不上，改以一次 heads 交換
            // 讓條目經一般的收件路徑到達（祖先補不齊時 log 會再通知拉取）。
            requestCatchUp: (sources) => {
              created.request();
              for (const peer of sources)
                void openLog.requestHeadsFrom(peer).catch(() => undefined);
            },
            diagnose: async () => {
              if (openLog.ledgerCutAtCapacity()) return 'cut-full';
              const latest = await openCheckpoints.getEvictionBoundary();
              return latest !== null &&
                (await openBlocks.get(
                  latest.checkpoint.derived_state_cid,
                  LOCAL_BLOCK_READ_TIMEOUT_MS,
                  LEDGER_DERIVED_STATE_MAX_BYTES,
                )) === null
                ? 'state-unavailable'
                : 'entries-unavailable';
            },
            initial: { trustedBase, ...startFlags },
            lastRebaseAt: () => rebaseHistory.read(),
            ...(bootstrap.now === undefined ? {} : { now: bootstrap.now }),
            ...bootstrap.monitor,
          });
        }
        throwIfAborted();
        // log 已開：註冊檢查點同步協定的回應端，回答別的節點對本機已採納的鏈的查詢。這是 connect
        // 最後一個會失敗的步驟，所以失敗清理不必撤除它；在它之後加入會失敗的步驟時要補上撤除。
        // 拉取器在它之前已建立並訂閱通知，註冊失敗時由失敗清理取消訂閱並停止。
        const service = await factories.startCheckpointSyncService({
          libp2p: options.libp2p,
          ledgerAddress: log.address,
          source: checkpointSyncSourceOf(ipfs, checkpoints, options.contentStorage.blockstore, log),
        });
        ipfsRef = ipfs;
        bootstrapOutcome = outcome;
        rebaseOutcome = rebase;
        if (rebase?.kind === 'rebased') rebaseHistory.record((bootstrap?.now ?? Date.now)());
        entriesPuller = puller;
        syncMonitor = monitor;
        // 以簽章鏈為起點（或剛換到較新的一代）的節點只有邊界條目：連線後就補檢查點之後的條目。
        const connectedPuller = puller;
        const connectedMonitor = monitor;
        const unsubscribe = unsubscribeShortfall;
        if (
          outcome?.kind === 'checkpoint' ||
          rebase?.kind === 'rebased' ||
          rebase?.kind === 'restored'
        )
          connectedPuller?.request();
        connectedMonitor?.start();
        return {
          log: closingAfter(log, async () => {
            try {
              unsubscribe?.();
              await connectedMonitor?.stop();
              await connectedPuller?.stop();
            } finally {
              await service.stop();
            }
          }),
          checkpoints,
          blocks,
          voteLocks,
          // 帳本在採納或定稿成功、latest 寫入之後清除標記：同一時點通知監看本機已前進。
          syncMarker:
            connectedMonitor === null
              ? syncMarker
              : {
                  ...syncMarker,
                  clear: async () => {
                    try {
                      await syncMarker.clear();
                      connectedMonitor.noteTrustedBaseCleared();
                    } finally {
                      void connectedMonitor.noteLocalAdvance();
                    }
                  },
                },
          ...(connectedMonitor === null ? {} : { syncStatus: () => connectedMonitor.status() }),
          // 帳本第一次交出准入事件日誌的涵蓋依據之前，等檢查點之後條目的拉取閒置一次。
          ...(connectedPuller === null ? {} : { entriesPullIdle: () => connectedPuller.idle() }),
          ...(proof === undefined ? {} : { initialCheckpointProof: proof }),
        };
      } catch (cause) {
        // 任一組裝階段失敗都不得留下已 dispose 卻看似 connected 的 reference。
        ipfsRef = null;
        try {
          unsubscribeShortfall?.();
          await monitor?.stop();
          await puller?.stop();
        } catch {
          /* continue reverse cleanup */
        }
        try {
          await log?.stop();
        } catch {
          /* continue reverse cleanup */
        }
        try {
          await admissionOutbox?.close();
        } catch {
          /* continue reverse cleanup */
        }
        try {
          if (checkpoints !== null) await checkpoints.close();
          else await checkpointStorage?.close?.();
        } catch {
          /* continue reverse cleanup */
        }
        try {
          await ipfs?.stop?.();
        } catch {
          /* preserve connect failure */
        }
        // 中止後的失敗一律以中止原因拒絕（等待被中止時各階段包裝出的錯誤不代表帳本本身的狀態）。
        throw signal?.aborted === true ? signal.reason : cause;
      } finally {
        connecting = false;
      }
    },
    shutdown: async () => {
      if (connecting) throw new Error('ledger stack is still connecting');
      const ipfs = ipfsRef;
      ipfsRef = null;
      entriesPuller = null;
      syncMonitor = null;
      await ipfs?.stop?.();
    },
  };
}
