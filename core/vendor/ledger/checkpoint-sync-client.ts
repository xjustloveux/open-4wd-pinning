/**
 * 檢查點同步協定的請求端：向多個來源查詢最新檢查點，取回由創世到最新的整條簽章鏈並逐頁驗證，
 * 再與其餘來源的回報交叉比對。
 *
 * 產出只有純資料：已驗證的鏈（各代本體、憑證與更換後的簽署者集合 bytes）、最新一代與旗標。
 * 請求端不寫入任何儲存、不取狀態塊，查詢結果也不交給檢查點採納流程；如何使用由呼叫端決定。
 *
 * 來源的回應一律視為未驗證：本體與憑證通過 checkpoint-chain 的逐代驗證才採用；回應無法解讀、
 * 鏈驗不過或前後矛盾的來源記入拒絕名單，在保留時間內不再詢問。沒有回應、或回報暫時無法回答的
 * 來源只是這次略過。詢問的來源數、每個請求的時限、鏈的總代數與名單筆數都有上限，都是本機防護，
 * 不參與共識。
 *
 * 取鏈的順序與單一來源的用量：回報同一個最新一代的來源越多，越先向它們取鏈（同數時依詢問順序）；
 * 來源自稱的時間在驗證之前不參與排序。一個來源在一次查詢中可用的時間有上限，用完就換下一個來源；
 * 一頁給的代數少於要求、而還沒到它自己回報的最新一代時，也先換下一個來源，其餘來源都輪過之後再
 * 回到它。兩種情形下已驗的頁都保留，來源也不記入拒絕名單。
 *
 * 鏈通過了簽章驗證、只是代數超過由本機時鐘推得的上界時，原因可能在本機時鐘：這個來源列為尚未
 * 判定（不記入拒絕名單），這次查詢不會回報尚無檢查點。
 *
 * 同一個請求端在記憶體中保留歷次查詢已驗證的最長一段鏈（由創世起，不超過鏈的總代數上界）：
 * 之後的查詢由它的最後一代接著取，中斷或被取消的查詢不必從頭來。保留的各代都通過了簽章鏈
 * 驗證，但仍要有來源在當次查詢確認，才會出現在該次的結果裡。保留的位元組數有上限：一頁加入後
 * 會超過上限時，這一頁與其後各頁不保留，之後的查詢由已保留的最後一代續取，並通知呼叫端（查詢的
 * onRetentionExceeded）。未保留的部分每次查詢都要重新取得，所以它必須在一次查詢內取完：單一來源
 * 一個額度窗口取不完，或在單一來源一次查詢的時間上限內取不完時，這個請求端取不到鏈的尾端。已供頁
 * 的來源在取下一頁時回報額度用完會通知呼叫端（查詢的 onSupplierRateLimited），呼叫端據此提早失敗
 * （見 checkpoint-bootstrap）。
 *
 * 已有檢查點的節點可由本機已採納的一代接續（queryFrom）：只取其後的各代，以該代之後生效的簽署者
 * 集合為起算點。另提供取檢查點之後條目的一頁（fetchEntries）；條目的驗證由收下它的一方負責。
 */
import { base32 } from 'multiformats/bases/base32';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import { Protocol } from '@open4wd/system-constants';
import type { CID, PeerId, Timestamp } from '@open4wd/interfaces';
import type { SyncStream } from './bounded-sync';
import { authoritySinceAfter, decodeCheckpointBody } from './checkpoint-body';
import {
  nextChainAuthority,
  verifyCheckpointChain,
  type CheckpointChainAnchor,
  type VerifiedCheckpoint,
} from './checkpoint-chain';
import {
  checkpointSyncProtocolId,
  decodeCheckpointSyncResponse,
  encodeCheckpointSyncRequest,
  readCheckpointSyncFrame,
  writeCheckpointSyncFrame,
  type CheckpointSyncEntriesCursor,
  type CheckpointSyncRequest,
  type CheckpointSyncResponse,
} from './checkpoint-sync-protocol';
import { LEDGER_CHECKPOINT_HISTORY_MAX } from './checkpoint-store';
import { cidOfBytes } from './state-codec';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** 請求端使用的傳輸：列出可詢問的來源，並對一個來源做一問一答。 */
export interface CheckpointSyncTransport {
  /** 目前可詢問的來源，依偏好順序；請求端由前面取用。 */
  peers(): readonly string[] | Promise<readonly string[]>;
  /**
   * 送出一個請求框的內容，回傳一個回應框的內容。signal 中止時必須儘快以拒絕結束，並釋放這次
   * 請求佔用的連線資源。
   */
  request(peer: string, request: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
}

/** 請求端的各項上限；未指定者取協定常數。測試可縮小，正式組裝不指定。 */
export interface CheckpointSyncClientLimits {
  /** 一次查詢最多詢問幾個來源。 */
  readonly queryPeers: number;
  /** 單一請求（latest、chain 的一頁、boundary 的一頁）等待回應的時限。 */
  readonly queryTimeoutMs: number;
  /** 兩次查詢之間建議的最短間隔，見 {@link CheckpointSyncClient.requeryDue}。 */
  readonly requeryIntervalMs: number;
  /** 來源記入拒絕名單後多久內不再詢問。 */
  readonly negativeRetentionMs: number;
  /** 拒絕名單的筆數上限；滿時移除最早記入的來源。 */
  readonly negativeMax: number;
  /** 向來源要求的 chain 每頁代數。 */
  readonly chainPageMaxItems: number;
  /** 最新一代距本機時鐘超過多久時帶過時旗標。 */
  readonly staleAfterMs: number;
  /** 跨查詢保留的已驗證鏈的位元組上限（本體、憑證與更換後簽署者集合的編碼長度合計）。 */
  readonly retainedChainMaxBytes: number;
  /** 向來源要求的 entries 每頁筆數（呼叫端沒有指定時）。 */
  readonly entriesPageMaxItems: number;
  /** 一次查詢中等待單一來源回應（latest 與 chain 各頁合計）的時間上限。 */
  readonly sourceBudgetMs: number;
  /** 記住「已經算過一次進展」的代數上限；到上限時清空重記。 */
  readonly progressedMaxItems: number;
}

const DEFAULT_LIMITS: CheckpointSyncClientLimits = {
  queryPeers: Protocol.ledger.CHECKPOINT_SYNC_QUERY_PEERS,
  queryTimeoutMs: Protocol.ledger.CHECKPOINT_SYNC_QUERY_TIMEOUT_MS,
  requeryIntervalMs: Protocol.ledger.CHECKPOINT_SYNC_REQUERY_INTERVAL_MS,
  negativeRetentionMs: Protocol.ledger.CHECKPOINT_SYNC_NEGATIVE_RETENTION_MS,
  negativeMax: Protocol.ledger.CHECKPOINT_SYNC_NEGATIVE_MAX,
  chainPageMaxItems: Protocol.ledger.CHECKPOINT_SYNC_CHAIN_PAGE_MAX_ITEMS,
  staleAfterMs: Protocol.ledger.ROOM_PINNED_CHECKPOINT_MAX_AGE_HOURS * HOUR_MS,
  retainedChainMaxBytes: Protocol.ledger.CHECKPOINT_SYNC_RETAINED_CHAIN_MAX_BYTES,
  entriesPageMaxItems: Protocol.ledger.CHECKPOINT_SYNC_ENTRIES_PAGE_MAX_ITEMS,
  sourceBudgetMs: Protocol.ledger.CHECKPOINT_SYNC_SOURCE_BUDGET_MS,
  // 鏈的總代數上界的兩倍：一條合法的鏈重取時不會碰到上限。
  progressedMaxItems: 2 * LEDGER_CHECKPOINT_HISTORY_MAX,
};

/** {@link createCheckpointSyncClient} 的選項。 */
export interface CheckpointSyncClientOptions {
  readonly transport: CheckpointSyncTransport;
  /** canonical `/orbitdb/<CID>` 帳本位址；簽章涵蓋它。 */
  readonly ledgerAddress: string;
  /** 鏈驗證的起算點：創世簽署者（字串升冪）與創世狀態的 derivedAt。 */
  readonly genesis: { readonly authority: readonly PeerId[]; readonly derivedAt: Timestamp };
  /** 本機時鐘：用於代數上界、過時旗標、拒絕名單與重問間隔。 */
  readonly now?: () => number;
  readonly limits?: Partial<CheckpointSyncClientLimits>;
}

/** 通過驗證的一代；這一代更換簽署者集合時帶更換後集合的 bytes（CID 已與本體比對）。 */
export interface SyncedCheckpoint extends VerifiedCheckpoint {
  readonly nextSignerSet?: Uint8Array;
}

/** 來源被記入拒絕名單的原因。 */
export type CheckpointSyncRejectReason =
  /** 回應無法解碼、種類與請求不符、帶不適用的錯誤代碼，或一頁沒有進展。 */
  | 'malformed-response'
  /** 鏈上有一代沒有通過簽章鏈驗證。 */
  | 'invalid-chain'
  /**
   * 通過簽章鏈驗證的鏈超過由創世經過時間推得的代數上界。上界取自本機時鐘，原因可能在本機，
   * 所以這個來源這次不採用，但不記入拒絕名單，並列為尚未判定。
   */
  | 'too-many-generations'
  /** 來源給的鏈與它自己先前回報的最新一代矛盾。 */
  | 'inconsistent-latest';

/** 一次查詢中各來源的處置，供診斷與呈現。 */
export interface CheckpointSyncQueryReport {
  /** 這次詢問的來源，依詢問順序。 */
  readonly asked: readonly string[];
  /**
   * 沒有在時限內回應、傳輸失敗、回報暫時無法回答或額度用完，或用完了單一來源時間上限的來源；
   * 不記入拒絕名單。
   */
  readonly unreachable: readonly string[];
  /** 這次不採用的來源與原因；除 too-many-generations 以外都已記入拒絕名單。 */
  readonly rejected: readonly {
    readonly peer: string;
    readonly reason: CheckpointSyncRejectReason;
  }[];
  /**
   * 回報了不在結果鏈上的檢查點、而這次無法取得它的鏈來判定的來源；鏈通過簽章驗證而超過代數上界
   * 的來源也在其中（原因見 rejected）。
   */
  readonly unresolved: readonly string[];
  /** latest 回應帶了檢查點的來源（不論之後有沒有被採用）。 */
  readonly claimed: readonly string[];
  /** 回報這個窗口的額度已用完的來源（也列在 unreachable）。 */
  readonly rateLimited: readonly string[];
}

/** 查詢結果。只有 `chain` 帶可用的鏈。 */
export type CheckpointSyncQueryResult =
  /** 取得並驗證了由創世到最新的整條鏈。 */
  | {
      readonly kind: 'chain';
      /** 由創世後第一代到最新一代，由舊到新。 */
      readonly chain: readonly SyncedCheckpoint[];
      /**
       * chain 的最後一代：至少一個來源確認它是自己的最新一代（把鏈取到這一代為止，或回報它為最新
       * 而它在已驗的鏈上）。來源取到一半留下、沒有來源確認的各代不列入。
       */
      readonly latest: SyncedCheckpoint;
      /** 接續驗證 latest 之後各代時使用的起算點。 */
      readonly next: CheckpointChainAnchor;
      /** 已知持有 latest 的來源：先列把鏈取到 latest 的來源，再列只回報過它的來源。 */
      readonly tipSources: readonly string[];
      readonly flags: {
        /**
         * 為這條鏈作證（回報的一代在結果的鏈上）的來源少於兩個。回報尚無檢查點的來源不算作證。
         */
        readonly singleSource: boolean;
        /** latest 的 timestamp 距本機時鐘超過 staleAfterMs。 */
        readonly stale: boolean;
      };
      readonly report: CheckpointSyncQueryReport;
    }
  /**
   * 至少一個來源明確回報尚無檢查點，沒有任何尚未判定的檢查點回報，而且這個請求端從未有任何一代
   * 通過簽章鏈驗證（含通過驗證而超過代數上界、沒有採用的各代）。
   */
  | {
      readonly kind: 'no-checkpoint';
      /** singleSource：回報尚無檢查點的來源少於兩個。 */
      readonly flags: { readonly singleSource: boolean };
      readonly report: CheckpointSyncQueryReport;
    }
  /** 沒有取得可用的結果：沒有來源、來源都沒有回應，或回報的檢查點這次無法判定。 */
  | { readonly kind: 'no-source'; readonly report: CheckpointSyncQueryReport }
  /** 兩個來源各給出一條驗得過的鏈，兩條在同一個 previous 之後是不同的本體。 */
  | {
      readonly kind: 'conflicting-chains';
      /** 兩條鏈共同的最後一代；由第一代就不同時為 null。 */
      readonly previous: CID | null;
      /** 接在 previous 之後的兩個不同本體。 */
      readonly candidates: readonly [CID, CID];
      /**
       * 分別給出兩條鏈的來源，順序與 candidates 對應。第一個候選是本機已採納的一代（由本機的一代
       * 接續、而分歧點在本機的鏈上）時，第一個來源為 {@link CHECKPOINT_SYNC_LOCAL_SOURCE}。
       */
      readonly sources: readonly [string, string];
      readonly report: CheckpointSyncQueryReport;
    };

/** 互斥結果中代表「本機已採納的鏈」的來源名稱。 */
export const CHECKPOINT_SYNC_LOCAL_SOURCE = '';

/** 由本機已採納的一代接續查詢時的起點。 */
export interface CheckpointSyncQueryBase {
  /** 本機已採納的鏈：由創世後第一代到最新一代的本體 CID，由舊到新；不可為空。 */
  readonly chain: readonly CID[];
  /** 本機最新一代的 timestamp。 */
  readonly timestamp: Timestamp;
  /**
   * 驗證本機最新一代之後各代所用的簽署者集合（該代 next_signer_set_cid 所指的集合，字串升冪）；
   * 即本機該代狀態的治理簽署者。
   */
  readonly authority: readonly PeerId[];
  /** 本機最新一代之後那一代的 authority_since（checkpoint-body 的 authoritySinceAfter）。 */
  readonly nextAuthoritySince: CID | null;
}

/** {@link CheckpointSyncClient.queryFrom} 的結果。只有 `chain` 帶新的各代。 */
export type CheckpointSyncCatchupResult =
  /** 取得並驗證了本機最新一代之後的各代；chain 不含本機已有的各代。 */
  | Extract<CheckpointSyncQueryResult, { kind: 'chain' }>
  /**
   * 有來源回應，而沒有任何來源回報比本機新的一代：回報的都是本機鏈上的一代或尚無檢查點。
   * singleSource：回報的一代恰為本機最新一代的來源少於兩個。
   */
  | {
      readonly kind: 'current';
      readonly flags: { readonly singleSource: boolean };
      readonly report: CheckpointSyncQueryReport;
    }
  | Extract<CheckpointSyncQueryResult, { kind: 'no-source' | 'conflicting-chains' }>;

/** {@link CheckpointSyncClient.fetchEntries} 的結果。 */
export type CheckpointSyncEntriesResult =
  /** 來源切面內、排在游標之後的一頁條目 bytes（未驗證）；done 表示之後沒有更多。 */
  | { readonly ok: true; readonly entries: readonly Uint8Array[]; readonly done: boolean }
  | {
      readonly ok: false;
      /**
       * unreachable：沒有回應或傳輸失敗；unavailable：來源回報暫時無法回答；rate-limited：來源
       * 回報這個窗口的額度已用完；anchor-mismatch：來源最新已採納的一代與請求的不同；rejected：
       * 來源在拒絕名單上，或回應無法解讀、與請求不符（此時已記入拒絕名單）。
       */
      readonly reason:
        'unreachable' | 'unavailable' | 'rate-limited' | 'anchor-mismatch' | 'rejected';
    };

/** {@link CheckpointSyncClient.fetchBoundary} 的結果。 */
export type CheckpointSyncBoundaryResult =
  /** entries 與檢查點本體的 log_head_cids 逐筆對應，每筆的 CID 已比對。 */
  | { readonly ok: true; readonly entries: readonly Uint8Array[] }
  | {
      readonly ok: false;
      /**
       * unreachable：沒有回應或傳輸失敗；unavailable：來源回報暫時無法回答；rate-limited：來源回報
       * 這個窗口的額度已用完；not-latest：該檢查點不是來源的最新一代；rejected：回應無法解讀或與
       * 本體不符，來源已記入拒絕名單。
       */
      readonly reason: 'unreachable' | 'unavailable' | 'rate-limited' | 'not-latest' | 'rejected';
    };

/** 一次查詢的選項。 */
export interface CheckpointSyncQueryOptions {
  /** 呼叫端的取消；中止時查詢以它的 reason 拒絕。 */
  readonly signal?: AbortSignal;
  /**
   * 一頁通過驗證並接到已驗的鏈上、而且其中有這個請求端先前沒有驗過的一代時呼叫一次；整頁都是
   * 先前驗過的各代（超過保留上限而重新取得）時不呼叫。不得拋出。
   */
  readonly onProgress?: () => void;
  /**
   * 來源的 latest 回應帶了檢查點時立即呼叫（每個來源至多一次），不等其餘來源回應，也不論之後這個
   * 來源有沒有被採用；查詢之後被中止時，已呼叫過的不會收回。不得拋出。
   */
  readonly onCheckpointReported?: (peer: string) => void;
  /**
   * 一頁通過驗證並接到已驗的鏈上、但加入後超過保留的位元組上限而沒有保留時呼叫一次（每頁一次）：
   * 這一頁與其後各頁之後的查詢要重新取得。不得拋出。
   */
  readonly onRetentionExceeded?: () => void;
  /**
   * 這次查詢中已經向它取得至少一頁（通過驗證並接到已驗的鏈上）的來源，在取下一頁時回報額度用完時
   * 呼叫一次。latest 被限流的來源、還沒有取得任何一頁就被限流的來源都不呼叫。不得拋出。
   */
  readonly onSupplierRateLimited?: (peer: string) => void;
}

/** 檢查點同步協定的請求端。 */
export interface CheckpointSyncClient {
  /**
   * 查詢最新檢查點並取回整條鏈。signal 中止時以它的 reason 拒絕；其他情形一律回傳結果，不拋例外。
   */
  query(options?: CheckpointSyncQueryOptions): Promise<CheckpointSyncQueryResult>;
  /**
   * 向一個來源取某一代 log_head_cids 所指的條目 bytes。只比對條目的 CID；條目本身的准入、
   * 存取控制與簽章由寫入條目儲存的一方驗證。
   */
  fetchBoundary(input: {
    peer: string;
    checkpoint: Pick<VerifiedCheckpoint, 'cid' | 'checkpoint'>;
    signal?: AbortSignal;
    /** 每收到一頁並比對過 CID 後呼叫，參數是這次呼叫至今取得的筆數；不得拋出。 */
    onPage?: (received: number) => void;
  }): Promise<CheckpointSyncBoundaryResult>;
  /** 距上一次查詢結束是否已滿重問間隔；尚未查詢過時為 true。 */
  requeryDue(): boolean;
  /**
   * 由本機已採納的一代接續查詢：只取其後的各代並驗證。來源回報本機鏈上的一代（較舊或相同）或
   * 尚無檢查點時忽略；來源的鏈不接續本機的鏈時，取它由創世起的鏈判定是無效還是互斥。signal 中止
   * 時以它的 reason 拒絕。
   *
   * @throws TypeError base 的鏈是空的，或簽署者集合是空的。
   */
  queryFrom(
    base: CheckpointSyncQueryBase,
    options?: CheckpointSyncQueryOptions,
  ): Promise<CheckpointSyncCatchupResult>;
  /**
   * 向一個來源取檢查點之後條目的一頁。checkpoint 是本機最新已採納的一代（尚無時為 null），have
   * 是本機切面的極大元素，after 是上一頁最後一筆（null 表示由頭取）。只檢查回應的形狀與筆數；
   * 條目的准入、存取控制、簽章與切面判定由收下它的一方負責。
   */
  fetchEntries(input: {
    peer: string;
    checkpoint: CID | null;
    have: readonly string[];
    after: CheckpointSyncEntriesCursor | null;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<CheckpointSyncEntriesResult>;
  /** 目前可詢問的來源：去除重複與拒絕名單上的來源後，至多一次查詢的來源數。 */
  candidates(): Promise<readonly string[]>;
  /** 把來源記入拒絕名單（呼叫端驗出它提供了不合格的內容時）。 */
  markRejected(peer: string): void;
}

type Exchange =
  | { readonly kind: 'response'; readonly response: CheckpointSyncResponse }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'unreachable' };

/** 一次查詢中各來源已用掉的等待時間。 */
interface SourceBudgets {
  /** 來源還能用的時間；用完時為 0。 */
  remaining(peer: string): number;
  /** 記下一次請求用掉的時間。 */
  spend(peer: string, elapsedMs: number): void;
}

/** 量測等待時間用的單調時鐘；與代數上界使用的本機時鐘（可由呼叫端提供）無關。 */
const elapsedClock = (): number => performance.now();

/** 一條已驗證的鏈與接續驗證用的起算點。 */
interface ChainState {
  readonly chain: readonly SyncedCheckpoint[];
  readonly cids: ReadonlySet<CID>;
  readonly next: CheckpointChainAnchor;
  /** chain 各代本體、憑證與更換後簽署者集合的編碼長度合計。 */
  readonly bytes: number;
}

/** 一次查詢的起點：由創世，或由本機已採納的一代。 */
interface QueryOrigin {
  /** 本機已採納的鏈（由舊到新）；由創世起算時為空。 */
  readonly prefix: readonly CID[];
  /** 還沒有任何已驗的頁時的狀態。 */
  readonly start: ChainState;
  /** 先前查詢保留的狀態與最近一個讓它增長的來源。 */
  retained(): { readonly state: ChainState; readonly source: string } | null;
  /** 保留增長後的狀態；超過位元組上限時不保留並回 false。 */
  retain(state: ChainState, source: string): boolean;
}

type Extension =
  /** 取到來源目前的最新一代。 */
  | { readonly kind: 'complete'; readonly state: ChainState }
  /**
   * 沒有取到來源的最新一代；state 含已驗過的各頁。cause：unreachable＝沒有回應、暫時無法回答，或
   * 用完了單一來源的時間上限；rate-limited＝來源回報額度用完；short-page＝這一頁的代數少於要求而還
   * 沒到來源的最新一代。
   */
  | {
      readonly kind: 'partial';
      readonly state: ChainState;
      readonly cause: 'unreachable' | 'rate-limited' | 'short-page';
    }
  /** 來源不認得起點（它的鏈不含我方已驗的最後一代）。 */
  | { readonly kind: 'unknown-start' }
  | { readonly kind: 'rejected'; readonly reason: CheckpointSyncRejectReason };

function entryHashOf(bytes: Uint8Array): string {
  return MultiformatsCID.parse(cidOfBytes(bytes), base32).toString(base58btc);
}

/** 建立請求端。 */
export function createCheckpointSyncClient(
  options: CheckpointSyncClientOptions,
): CheckpointSyncClient {
  const { transport, ledgerAddress } = options;
  const limits: CheckpointSyncClientLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  const genesisAnchor: CheckpointChainAnchor = {
    authority: options.genesis.authority,
    previous: null,
    genesisDerivedAt: options.genesis.derivedAt,
  };
  /** 拒絕名單：來源 → 到期時間；依記入順序排列。 */
  const negative = new Map<string, number>();
  let lastQueryFinishedAt: number | null = null;
  /**
   * 歷次查詢已驗證的最長一段鏈（由創世起）與最近一個讓它增長的來源。長度受 extend 的代數上界
   * 約束，位元組數受 retainedChainMaxBytes 約束；只增長，不因來源之後被拒而縮短（各代的有效性
   * 由簽章決定，與來源無關）。
   */
  let retained: { readonly state: ChainState; readonly source: string } | null = null;
  /** 由本機已採納的一代接續時保留的各代；base 是當時本機的最新一代，換了起點就不沿用。 */
  let retainedFromBase: {
    readonly base: CID;
    readonly state: ChainState;
    readonly source: string;
  } | null = null;
  /**
   * 這個請求端是否曾有任何一代通過簽章鏈驗證（不論之後有沒有採用或保留）。成立之後，回報尚無
   * 檢查點的來源只是落後，查詢不再回報尚無檢查點。
   */
  let verifiedAny = false;
  /**
   * 已經算過一次進展的各代。筆數到達上限（limits.progressedMaxItems）時清空重記：之後重新取得的頁
   * 會再算一次進展，只影響呼叫端的時限多一次重新起算。
   */
  const progressed = new Set<CID>();
  /** 這一頁是否含先前沒有算過進展的一代；並把整頁記下。 */
  const notePageProgress = (page: readonly SyncedCheckpoint[]): boolean => {
    let fresh = false;
    for (const { cid } of page) {
      if (progressed.has(cid)) continue;
      if (progressed.size >= limits.progressedMaxItems) progressed.clear();
      progressed.add(cid);
      fresh = true;
    }
    return fresh;
  };

  const isNegative = (peer: string): boolean => {
    const expiry = negative.get(peer);
    if (expiry === undefined) return false;
    if (now() < expiry) return true;
    negative.delete(peer);
    return false;
  };
  const recordNegative = (peer: string): void => {
    negative.delete(peer);
    while (negative.size >= limits.negativeMax) {
      const oldest = negative.keys().next();
      if (oldest.done === true) break;
      negative.delete(oldest.value);
    }
    negative.set(peer, now() + limits.negativeRetentionMs);
  };

  /**
   * 合法鏈的代數上界：相鄰兩代至少相隔最短間隔，第一代不早於創世，所以代數不超過
   * floor((本機時鐘 − 創世) / 最短間隔) + 1；另加一代作為本機時鐘落後的容許量（一個最短間隔）。
   * 不超過檢查點庫走鏈的上限。
   */
  const maxGenerations = (): number => {
    const interval = Protocol.ledger.LEDGER_CHECKPOINT_MIN_INTERVAL_MINUTES * MINUTE_MS;
    const elapsed = Math.max(0, now() - options.genesis.derivedAt);
    return Math.min(LEDGER_CHECKPOINT_HISTORY_MAX, Math.floor(elapsed / interval) + 2);
  };

  /**
   * 一問一答，時限為 queryTimeoutMs（提供 budgets 時不超過來源剩餘的時間，並把用掉的時間記入）；
   * outer 中止時以它的 reason 拋出。
   */
  const exchange = async (
    peer: string,
    request: CheckpointSyncRequest,
    outer: AbortSignal | undefined,
    budgets?: SourceBudgets,
  ): Promise<Exchange> => {
    outer?.throwIfAborted();
    const controller = new AbortController();
    const onOuterAbort = (): void => controller.abort(outer?.reason);
    outer?.addEventListener('abort', onOuterAbort, { once: true });
    const startedAt = elapsedClock();
    const timer = setTimeout(
      () => controller.abort(new Error('checkpoint sync request timed out')),
      Math.min(limits.queryTimeoutMs, budgets?.remaining(peer) ?? Infinity),
    );
    try {
      const pending = transport.request(
        peer,
        encodeCheckpointSyncRequest(request),
        controller.signal,
      );
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener(
          'abort',
          () => reject(controller.signal.reason as Error),
          { once: true },
        );
      });
      // transport 不理會中止時也不會拖住請求端；它之後的結果被忽略。
      pending.catch(() => undefined);
      const bytes = await Promise.race([pending, aborted]);
      const response = bytes instanceof Uint8Array ? decodeCheckpointSyncResponse(bytes) : null;
      return response === null ? { kind: 'malformed' } : { kind: 'response', response };
    } catch {
      outer?.throwIfAborted();
      return { kind: 'unreachable' };
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
      budgets?.spend(peer, elapsedClock() - startedAt);
    }
  };

  const emptyState = (): ChainState => ({
    chain: [],
    cids: new Set(),
    next: genesisAnchor,
    bytes: 0,
  });
  const withinRetention = (state: ChainState): boolean =>
    state.bytes <= limits.retainedChainMaxBytes;
  const genesisOrigin: QueryOrigin = {
    prefix: [],
    start: emptyState(),
    retained: () => retained,
    retain: (state, source) => {
      if (!withinRetention(state)) return false;
      retained = { state, source };
      return true;
    },
  };

  /**
   * 已驗證的鏈截到某一代為止時，接續驗證用的起算點：authority 是截止處之前最後一次更換的簽署者
   * 集合（沒有更換過時為這條鏈起點的簽署者集合），previous 是截止的那一代。chain 不可為空。
   */
  const anchorAfter = (
    chain: readonly SyncedCheckpoint[],
    initial: readonly PeerId[],
  ): CheckpointChainAnchor => {
    const tip = chain.at(-1)!;
    let rotated: Uint8Array | undefined;
    for (const { nextSignerSet } of chain) rotated = nextSignerSet ?? rotated;
    return {
      authority: rotated === undefined ? initial : nextChainAuthority(rotated),
      previous: {
        cid: tip.cid,
        timestamp: tip.checkpoint.timestamp,
        nextAuthoritySince: authoritySinceAfter(tip),
      },
    };
  };

  /**
   * 由 state 的最後一代之後向來源逐頁取鏈並驗證，直到來源的最新一代。claimed 是這個來源先前
   * 回報的最新一代；取完後它不在鏈上即為矛盾。preceding 是 start 之前、不在 state 內的代數
   * （由本機已採納的一代接續時為本機鏈的代數），計入代數上界。onPage 在每一頁通過驗證後以增長後
   * 的鏈呼叫，並帶這一頁是否含先前沒有驗過的一代。來源的時間上限用完，或一頁的代數少於要求而還沒到來源的最新一代時，帶著已驗的各頁
   * 提前結束（partial）。
   */
  const extend = async (
    start: ChainState,
    peer: string,
    claimed: CID,
    signal: AbortSignal | undefined,
    budgets: SourceBudgets,
    preceding = 0,
    onPage?: (state: ChainState, fresh: boolean) => void,
  ): Promise<Extension> => {
    let state = start;
    const bound = maxGenerations() - preceding;
    for (;;) {
      // 來源的時間已經用完：不再送請求（請求的時限也以剩餘時間為界，這裡擋的是恰好用完的情形）。
      if (budgets.remaining(peer) <= 0) return { kind: 'partial', state, cause: 'unreachable' };
      const after = state.next.previous?.cid ?? null;
      const answer = await exchange(
        peer,
        { kind: 'chain', after, limit: limits.chainPageMaxItems },
        signal,
        budgets,
      );
      if (answer.kind === 'unreachable') return { kind: 'partial', state, cause: 'unreachable' };
      if (answer.kind === 'malformed') return { kind: 'rejected', reason: 'malformed-response' };
      const response = answer.response;
      if (response.kind === 'error') {
        if (response.code === 'rate-limited')
          return { kind: 'partial', state, cause: 'rate-limited' };
        if (response.code === 'unavailable')
          return { kind: 'partial', state, cause: 'unreachable' };
        // 來源不認得起點只在第一頁、且起點不是創世時有意義；其餘都是不適用的代碼。
        if (response.code === 'unknown-checkpoint' && state === start && after !== null)
          return { kind: 'unknown-start' };
        return { kind: 'rejected', reason: 'malformed-response' };
      }
      if (response.kind !== 'chain') return { kind: 'rejected', reason: 'malformed-response' };
      if (response.items.length === 0) {
        // 空頁只在起點已是來源的最新一代時合理；來源改口說尚無檢查點時，由結尾的檢查判為矛盾。
        if (response.latest !== after) return { kind: 'rejected', reason: 'malformed-response' };
        break;
      }
      // 先驗簽章鏈、再比對代數上界：驗不過是來源的問題；驗得過而超過上界時，原因可能是本機時鐘。
      // 一頁的代數已由回應的解碼限制在每頁上限以內。
      const verdict = verifyCheckpointChain({
        ledgerAddress,
        anchor: state.next,
        links: response.items,
        limits: {
          maxGenerations: response.items.length,
          maxBytes: Protocol.ledger.CHECKPOINT_SYNC_RESPONSE_MAX_BYTES,
        },
      });
      if (!verdict.ok) return { kind: 'rejected', reason: 'invalid-chain' };
      verifiedAny = true;
      if (response.items.length > bound - state.chain.length)
        return { kind: 'rejected', reason: 'too-many-generations' };
      const page: SyncedCheckpoint[] = verdict.checkpoints.map((verified, index) => {
        const nextSignerSet = response.items[index]!.nextSignerSet;
        return nextSignerSet === undefined ? verified : { ...verified, nextSignerSet };
      });
      const cids = new Set(state.cids);
      for (const { cid } of page) cids.add(cid);
      let bytes = state.bytes;
      for (const item of response.items)
        bytes +=
          item.body.byteLength +
          item.certificate.byteLength +
          (item.nextSignerSet?.byteLength ?? 0);
      state = { chain: [...state.chain, ...page], cids, next: verdict.next, bytes };
      onPage?.(state, notePageProgress(page));
      if (page.at(-1)!.cid === response.latest) break;
      // 這一頁沒有給滿、又還沒到來源自己的最新一代：先讓其他來源取，已驗的各頁保留。
      if (response.items.length < limits.chainPageMaxItems)
        return { kind: 'partial', state, cause: 'short-page' };
    }
    if (!state.cids.has(claimed)) return { kind: 'rejected', reason: 'inconsistent-latest' };
    return { kind: 'complete', state };
  };

  /** 目前可詢問的來源：去除重複與拒絕名單上的來源後，至多 queryPeers 個。 */
  const candidates = async (): Promise<string[]> => {
    let available: readonly string[];
    try {
      available = await transport.peers();
    } catch {
      // 列不出來源等同沒有來源。
      available = [];
    }
    const chosen: string[] = [];
    for (const peer of new Set(available)) {
      if (chosen.length >= limits.queryPeers) break;
      if (!isNegative(peer)) chosen.push(peer);
    }
    return chosen;
  };

  const runQuery = async (
    origin: QueryOrigin,
    queryOptions: CheckpointSyncQueryOptions,
  ): Promise<
    CheckpointSyncQueryResult | Extract<CheckpointSyncCatchupResult, { kind: 'current' }>
  > => {
    const { signal, onProgress } = queryOptions;
    signal?.throwIfAborted();
    const prefixSet = new Set(origin.prefix);
    const asked: string[] = [];
    const unreachable = new Set<string>();
    const rejected: { peer: string; reason: CheckpointSyncRejectReason }[] = [];
    const unresolved = new Set<string>();
    const claimed = new Set<string>();
    const rateLimited = new Set<string>();
    const reject = (peer: string, reason: CheckpointSyncRejectReason): void => {
      // 驗得過而只超過代數上界：原因可能在本機時鐘，不記入拒絕名單，列為尚未判定。
      if (reason === 'too-many-generations') unresolved.add(peer);
      else recordNegative(peer);
      rejected.push({ peer, reason });
    };
    const report = (): CheckpointSyncQueryReport => ({
      asked,
      unreachable: asked.filter((peer) => unreachable.has(peer)),
      rejected,
      unresolved: asked.filter((peer) => unresolved.has(peer)),
      claimed: asked.filter((peer) => claimed.has(peer)),
      rateLimited: asked.filter((peer) => rateLimited.has(peer)),
    });
    /** 這次查詢中各來源已用掉的等待時間。 */
    const spent = new Map<string, number>();
    const budgets: SourceBudgets = {
      remaining: (peer) => Math.max(0, limits.sourceBudgetMs - (spent.get(peer) ?? 0)),
      spend: (peer, elapsedMs) => void spent.set(peer, (spent.get(peer) ?? 0) + elapsedMs),
    };
    try {
      asked.push(...(await candidates()));
      const answers = await Promise.all(
        asked.map(async (peer) => {
          const answer = await exchange(peer, { kind: 'latest' }, signal, budgets);
          // 不等其餘來源：查詢之後被中止時，呼叫端仍知道這個來源回報過檢查點。
          if (
            answer.kind === 'response' &&
            answer.response.kind === 'latest' &&
            answer.response.latest !== null
          )
            queryOptions.onCheckpointReported?.(peer);
          return answer;
        }),
      );
      signal?.throwIfAborted();

      /** 回報尚無檢查點的來源。 */
      const empty: string[] = [];
      /** 回報了檢查點的來源與回報的 CID，依詢問順序。 */
      const claims: { peer: string; cid: CID }[] = [];
      for (const [index, answer] of answers.entries()) {
        const peer = asked[index]!;
        if (answer.kind === 'unreachable') {
          unreachable.add(peer);
          continue;
        }
        if (answer.kind === 'malformed') {
          reject(peer, 'malformed-response');
          continue;
        }
        const response = answer.response;
        if (response.kind === 'error') {
          if (response.code === 'rate-limited') rateLimited.add(peer);
          if (response.code === 'unavailable' || response.code === 'rate-limited')
            unreachable.add(peer);
          else reject(peer, 'malformed-response');
          continue;
        }
        if (response.kind !== 'latest') {
          reject(peer, 'malformed-response');
          continue;
        }
        if (response.latest === null) {
          empty.push(peer);
          continue;
        }
        claimed.add(peer);
        try {
          decodeCheckpointBody(response.latest.cid, response.latest.body);
          claims.push({ peer, cid: response.latest.cid });
        } catch {
          reject(peer, 'malformed-response');
        }
      }
      // 回報同一個最新一代的來源越多越先取鏈；同數時維持詢問順序（sort 是穩定的）。本體自稱的
      // 時間還沒有經過驗證，不拿來排序。
      const support = new Map<CID, number>();
      for (const { cid } of claims) support.set(cid, (support.get(cid) ?? 0) + 1);
      const queue = [...claims].sort(
        (left, right) => support.get(right.cid)! - support.get(left.cid)!,
      );

      // 由先前已驗的鏈接著取；這次的各代仍要有來源確認才列入結果。
      const kept = origin.retained();
      let main = kept?.state ?? origin.start;
      /** 把鏈取到它自己最新一代的來源，與當時鏈的最後一代。 */
      const completed: { peer: string; tip: CID }[] = [];
      /** 最近一個讓 main 增長的來源；main 是空的時候沒有意義。 */
      let mainSource = kept?.source ?? '';
      /** 這次查詢中讓 main 增長過（供了至少一頁）的來源。 */
      const suppliers = new Set<string>();
      for (let claim = queue.shift(); claim !== undefined; claim = queue.shift()) {
        const source = claim.peer;
        // 回報的一代在本機已採納的鏈上（較舊或相同），或已在這次已驗的鏈上：不必向它取鏈。
        if (main.cids.has(claim.cid) || prefixSet.has(claim.cid)) continue;
        const extension = await extend(
          main,
          claim.peer,
          claim.cid,
          signal,
          budgets,
          origin.prefix.length,
          (state, fresh) => {
            if (!origin.retain(state, source)) queryOptions.onRetentionExceeded?.();
            if (fresh) onProgress?.();
          },
        );
        if (extension.kind === 'rejected') {
          reject(claim.peer, extension.reason);
          continue;
        }
        if (extension.kind === 'unknown-start') {
          // 來源的鏈不含我方已驗的最後一代：由創世取它的整條鏈，判定是無效還是互斥。
          const separate = await extend(emptyState(), claim.peer, claim.cid, signal, budgets);
          if (separate.kind === 'rejected') {
            reject(claim.peer, separate.reason);
            continue;
          }
          if (separate.kind !== 'complete') {
            unreachable.add(claim.peer);
            if (separate.kind === 'partial' && separate.cause === 'rate-limited')
              rateLimited.add(claim.peer);
            continue;
          }
          const other = separate.state.chain;
          // 我方的整條鏈：本機已採納的各代，接著這次已驗的各代。
          const ours = [...origin.prefix, ...main.chain.map(({ cid }) => cid)];
          const index = other.findIndex((entry, at) => entry.cid !== ours[at]);
          if (index >= 0 && index < ours.length)
            return {
              kind: 'conflicting-chains',
              previous: index === 0 ? null : ours[index - 1]!,
              candidates: [ours[index]!, other[index]!.cid],
              sources: [
                index < origin.prefix.length ? CHECKPOINT_SYNC_LOCAL_SOURCE : mainSource,
                claim.peer,
              ],
              report: report(),
            };
          // 沒有分歧點：它的鏈其實含我方的最後一代（或是我方的鏈的前段），與它剛才的回答矛盾。
          reject(claim.peer, 'malformed-response');
          continue;
        }
        if (extension.state.chain.length > main.chain.length) {
          mainSource = claim.peer;
          suppliers.add(claim.peer);
        }
        main = extension.state;
        if (extension.kind === 'complete') {
          completed.push({ peer: claim.peer, tip: main.chain.at(-1)!.cid });
        } else if (extension.cause === 'short-page') {
          // 排到其餘來源之後再回來；輪到時它回報的一代若已在已驗的鏈上，就不必再向它取。
          queue.push(claim);
        } else {
          unreachable.add(claim.peer);
          if (extension.cause === 'rate-limited') {
            rateLimited.add(claim.peer);
            if (suppliers.has(claim.peer)) queryOptions.onSupplierRateLimited?.(claim.peer);
          }
        }
      }

      // main 可能含某個來源取到一半留下的各代：它們都已驗證，但不是任何來源已確認的最新一代。
      // 結果只到「有來源確認為最新」的最後一代：把鏈取到底的來源當時的最後一代，或來源回報、
      // 而且在已驗鏈上的一代。
      const live = claims.filter(({ peer }) => !rejected.some((entry) => entry.peer === peer));
      const positionOf = new Map(main.chain.map(({ cid }, index) => [cid, index]));
      const confirmed = Math.max(
        -1,
        ...completed.map(({ tip }) => positionOf.get(tip) ?? -1),
        ...live.map(({ cid }) => positionOf.get(cid) ?? -1),
      );
      const chain = main.chain.slice(0, confirmed + 1);
      const onChain = (cid: CID): boolean => (positionOf.get(cid) ?? Infinity) <= confirmed;
      for (const { peer, cid } of live)
        if (!onChain(cid) && !prefixSet.has(cid)) unresolved.add(peer);
      const latest = chain.at(-1);
      if (latest === undefined) {
        if (origin.prefix.length > 0) {
          // 沒有比本機新的一代：至少一個來源給了可用的回報（本機鏈上的一代，或尚無檢查點），
          // 而且沒有尚未判定的回報、也沒有已驗而無人確認的新一代。
          const onLocal = live.filter(({ cid }) => prefixSet.has(cid));
          if (
            unresolved.size === 0 &&
            main.chain.length === 0 &&
            (onLocal.length > 0 || empty.length > 0)
          )
            return {
              kind: 'current',
              flags: {
                singleSource: onLocal.filter(({ cid }) => cid === origin.prefix.at(-1)).length < 2,
              },
              report: report(),
            };
          return { kind: 'no-source', report: report() };
        }
        // 已有任何一代通過簽章鏈驗證時，回報尚無檢查點的來源只是落後，不能據以判定尚無檢查點。
        if (empty.length > 0 && unresolved.size === 0 && !verifiedAny)
          return {
            kind: 'no-checkpoint',
            flags: { singleSource: empty.length < 2 },
            report: report(),
          };
        return { kind: 'no-source', report: report() };
      }
      const attesting = live.filter(({ cid }) => onChain(cid)).length;
      const fetchedToTip = completed
        .filter(({ tip }) => tip === latest.cid)
        .map(({ peer }) => peer);
      const tipSources = [
        ...fetchedToTip,
        ...live
          .filter(({ peer, cid }) => cid === latest.cid && !fetchedToTip.includes(peer))
          .map(({ peer }) => peer),
      ];
      return {
        kind: 'chain',
        chain,
        latest,
        next:
          chain.length === main.chain.length
            ? main.next
            : anchorAfter(chain, origin.start.next.authority),
        tipSources,
        flags: {
          singleSource: attesting < 2,
          stale: now() - latest.checkpoint.timestamp > limits.staleAfterMs,
        },
        report: report(),
      };
    } finally {
      lastQueryFinishedAt = now();
    }
  };

  const query = async (
    queryOptions: CheckpointSyncQueryOptions = {},
  ): Promise<CheckpointSyncQueryResult> => {
    const result = await runQuery(genesisOrigin, queryOptions);
    // 由創世起算時沒有本機的鏈，不會得到 current。
    if (result.kind === 'current') return { kind: 'no-source', report: result.report };
    return result;
  };

  const queryFrom: CheckpointSyncClient['queryFrom'] = async (base, queryOptions = {}) => {
    const tip = Array.isArray(base.chain) ? base.chain.at(-1) : undefined;
    if (tip === undefined) throw new TypeError('checkpoint sync base chain must not be empty');
    if (!Array.isArray(base.authority) || base.authority.length === 0)
      throw new TypeError('checkpoint sync base authority must not be empty');
    if (retainedFromBase !== null && retainedFromBase.base !== tip) retainedFromBase = null;
    const origin: QueryOrigin = {
      prefix: base.chain,
      start: {
        chain: [],
        cids: new Set(),
        next: {
          authority: base.authority,
          previous: {
            cid: tip,
            timestamp: base.timestamp,
            nextAuthoritySince: base.nextAuthoritySince,
          },
        },
        bytes: 0,
      },
      retained: () => retainedFromBase,
      retain: (state, source) => {
        if (!withinRetention(state)) return false;
        retainedFromBase = { base: tip, state, source };
        return true;
      },
    };
    const result = await runQuery(origin, queryOptions);
    // 已有本機的鏈時不會判定為尚無檢查點。
    if (result.kind === 'no-checkpoint') return { kind: 'no-source', report: result.report };
    return result;
  };

  const fetchEntries: CheckpointSyncClient['fetchEntries'] = async (input) => {
    const { peer, checkpoint } = input;
    if (isNegative(peer)) return { ok: false, reason: 'rejected' };
    const limit = input.limit ?? limits.entriesPageMaxItems;
    const mismatch = (): CheckpointSyncEntriesResult => {
      recordNegative(peer);
      return { ok: false, reason: 'rejected' };
    };
    const answer = await exchange(
      peer,
      { kind: 'entries', checkpoint, have: input.have, after: input.after, limit },
      input.signal,
    );
    if (answer.kind === 'unreachable') return { ok: false, reason: 'unreachable' };
    if (answer.kind === 'malformed') return mismatch();
    const response = answer.response;
    if (response.kind === 'error') {
      if (response.code === 'anchor-mismatch') return { ok: false, reason: 'anchor-mismatch' };
      if (response.code === 'rate-limited') return { ok: false, reason: 'rate-limited' };
      if (response.code === 'unavailable') return { ok: false, reason: 'unavailable' };
      return mismatch();
    }
    if (
      response.kind !== 'entries' ||
      response.checkpoint !== checkpoint ||
      response.entries.length > limit
    )
      return mismatch();
    return { ok: true, entries: response.entries, done: response.done };
  };

  const fetchBoundary: CheckpointSyncClient['fetchBoundary'] = async ({
    peer,
    checkpoint,
    signal,
    onPage,
  }) => {
    const heads = checkpoint.checkpoint.log_head_cids;
    const entries: Uint8Array[] = [];
    const mismatch = (): CheckpointSyncBoundaryResult => {
      recordNegative(peer);
      return { ok: false, reason: 'rejected' };
    };
    // 拒絕名單上的來源在保留時間內不再詢問。
    if (heads.length > 0 && isNegative(peer)) return { ok: false, reason: 'rejected' };
    while (entries.length < heads.length) {
      const answer = await exchange(
        peer,
        { kind: 'boundary', checkpoint: checkpoint.cid, offset: entries.length },
        signal,
      );
      if (answer.kind === 'unreachable') return { ok: false, reason: 'unreachable' };
      if (answer.kind === 'malformed') return mismatch();
      const response = answer.response;
      if (response.kind === 'error') {
        if (response.code === 'not-latest') return { ok: false, reason: 'not-latest' };
        if (response.code === 'rate-limited') return { ok: false, reason: 'rate-limited' };
        if (response.code === 'unavailable') return { ok: false, reason: 'unavailable' };
        return mismatch();
      }
      if (
        response.kind !== 'boundary' ||
        response.checkpoint !== checkpoint.cid ||
        response.total !== heads.length ||
        response.entries.length === 0 ||
        entries.length + response.entries.length > heads.length
      )
        return mismatch();
      for (const bytes of response.entries) {
        if (entryHashOf(bytes) !== heads[entries.length]) return mismatch();
        entries.push(bytes);
      }
      onPage?.(entries.length);
    }
    return { ok: true, entries };
  };

  return {
    query,
    queryFrom,
    fetchBoundary,
    fetchEntries,
    candidates,
    markRejected: recordNegative,
    requeryDue: () =>
      lastQueryFinishedAt === null || now() - lastQueryFinishedAt >= limits.requeryIntervalMs,
  };
}

/** 請求端使用的 libp2p 子集。 */
export interface CheckpointSyncDialer {
  /** 目前的連線；來源取自各連線的遠端節點。 */
  getConnections(): readonly { readonly remotePeer: unknown }[];
  dialProtocol(
    peer: unknown,
    protocol: string,
    options?: { signal?: AbortSignal },
  ): Promise<SyncStream>;
}

/**
 * 以 libp2p 連線實作請求端的傳輸：來源是目前已連線的節點（同一節點有多條連線時會重複列出，
 * 請求端自己去重）；每個請求開一條 stream，寫一個請求框、讀一個回應框後關閉。signal 中止時
 * 中止撥號與 stream。
 */
export function createLibp2pCheckpointSyncTransport(options: {
  readonly libp2p: CheckpointSyncDialer;
  /** canonical `/orbitdb/<CID>` 帳本位址；決定協定名稱。 */
  readonly ledgerAddress: string;
}): CheckpointSyncTransport {
  const { libp2p } = options;
  const protocol = checkpointSyncProtocolId(options.ledgerAddress);
  const targetOf = (peer: string): unknown =>
    libp2p.getConnections().find(({ remotePeer }) => String(remotePeer) === peer)?.remotePeer;
  return {
    peers: () => libp2p.getConnections().map(({ remotePeer }) => String(remotePeer)),
    request: async (peer, request, signal) => {
      signal.throwIfAborted();
      const target = targetOf(peer);
      if (target === undefined) throw new Error('checkpoint sync source is not connected');
      const stream = await libp2p.dialProtocol(target, protocol, { signal });
      const onAbort = (): void => stream.abort?.(signal.reason as Error);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        signal.throwIfAborted();
        await writeCheckpointSyncFrame(stream, request);
        const response = await readCheckpointSyncFrame(
          stream,
          Protocol.ledger.CHECKPOINT_SYNC_RESPONSE_MAX_BYTES,
        );
        signal.throwIfAborted();
        try {
          await stream.close();
        } catch {
          // 回應已完整讀到；關閉失敗不改變結果。
        }
        return response;
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        stream.abort?.(error);
        throw error;
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
  };
}
