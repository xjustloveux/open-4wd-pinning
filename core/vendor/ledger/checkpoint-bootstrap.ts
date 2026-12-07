/**
 * 以簽章鏈信任最新檢查點為起點的啟動程序：本機沒有檢查點、也沒有「已以創世為起點」的紀錄時，
 * 開庫前先向對等節點查詢最新檢查點，依結果決定起點。
 *
 * - 取得並驗證了整條鏈：取最新一代的狀態塊並檢查，向持有這一代的來源取邊界條目，再把鏈、
 *   簽署者集合塊、邊界條目、同步中標記與 latest 依序落到本機（checkpoint-bootstrap-store）。
 * - 來源明確回報尚無檢查點，而且這一次啟動中沒有任何來源回報過檢查點：回 genesis，由呼叫端以
 *   創世開庫。
 * - 找不到可用來源：在時限內重新查詢；時限到仍沒有結果時以可重試的固定代碼失敗，不開庫。呼叫端
 *   允許時改以創世開庫，條件是至少完整跑完一次查詢、而且整個過程沒有任何來源回報過檢查點；本機
 *   留有先前落盤中斷的殘留（同步中標記或條目）時仍以固定代碼失敗。
 * - 這一次啟動中只要有來源回報過檢查點（含被時限打斷的那次查詢中已回報的），之後就不以創世開庫：
 *   其餘來源回報尚無檢查點時當作還沒有結果、繼續重新查詢，時限到時以可重試的固定代碼失敗。不論
 *   呼叫端是否允許在找不到來源時以創世開庫都一樣。
 * - 兩個來源各給出一條驗得過而互斥的鏈：以固定代碼失敗，不開庫。
 *
 * 回 genesis 時本程序不寫入任何東西：呼叫端以創世開庫成功之後才以 {@link commitLedgerGenesisStart}
 * 清掉殘留的同步中標記並寫下「已以創世為起點」的紀錄。開庫失敗時不留紀錄，下一次啟動照同一路徑重跑
 * （要求首次起步時也不會被當成已有起點）。
 *
 * 呼叫端要求本機尚未決定起點（操作者明示的首次起步）時，本機已有檢查點或「已以創世為起點」的紀錄
 * 即以固定代碼失敗，不查詢、不寫入。
 *
 * 昂貴的動作排在驗證之後：狀態塊只在整條鏈通過簽章鏈驗證後才取；cold 分區只保留狀態塊內的
 * CID 對照，啟動時不取回本體。查詢結果不交給檢查點採納流程。
 *
 * 時限有兩層：連續一段時間沒有進展就失敗（進展指新的一頁鏈通過驗證、第一次取得某一代的狀態塊、
 * 或某一代的邊界條目取得的筆數增加），另有不論進展的總時限。來源回報額度用完時等一個額度窗口再
 * 查詢，這段等待不計入沒有進展的時限，但仍受總時限約束。時限與重新查詢的間隔都是本機防護，不
 * 參與共識。
 *
 * 鏈比請求端跨查詢保留的位元組上限長時，未保留的部分每次查詢都要重新取得。一次查詢同時符合三項
 * 稱為符合判準：有已驗的頁因保留上限沒有保留；整次查詢沒有驗到任何先前沒驗過的一代；因來源額度
 * 用完而停下——查詢沒有結果、而且這次查詢中已經供頁的來源在取下一頁時回報額度用完（latest 被限流、
 * 還沒有供頁就被限流的來源不算），或查詢取到了最新一代、接著向每個持有它的來源取邊界條目都被回報
 * 額度用完。第一次符合時等一個額度窗口再查詢，讓下一次查詢由完整的額度開始；緊接著的下一次查詢仍然
 * 符合（連續兩次，見 {@link CHECKPOINT_BOOTSTRAP_OUT_OF_REACH_QUERIES}）才不等到總時限、以可重試的
 * 固定代碼失敗（chain-too-long），其間有一次查詢不符合就重新起算。未保留的部分連同邊界條目一個
 * 窗口取得完的鏈不受影響。連續兩次仍不保證之後的窗口一定取不完（例如兩個窗口都另有請求用掉部分
 * 額度），所以歸為可重試。
 */
import { Protocol } from '@open4wd/system-constants';
import type { CID } from '@open4wd/interfaces';
import { LEDGER_SYNC_PEER_WINDOW_MS } from './bounded-sync';
import type { ChainId } from './chain-identity';
import {
  persistCheckpointBootstrap,
  type CheckpointBootstrapInput,
} from './checkpoint-bootstrap-store';
import type { CheckpointStorage } from './checkpoint-store';
import type {
  CheckpointSyncClient,
  CheckpointSyncQueryReport,
  CheckpointSyncQueryResult,
} from './checkpoint-sync-client';
import type { CheckpointSyncMarkerStore } from './checkpoint-sync-marker';
import { assertKnownRuleEpoch } from './derive-rulebook';
import type { BlockAccess } from './orbit-log';
import {
  LEDGER_DERIVED_STATE_MAX_BYTES,
  cidOfBytes,
  decodeDerivedState,
  encodeDerivedState,
  encodeSignerSet,
} from './state-codec';

/** 「已以創世為起點」紀錄在 checkpoint control storage 的鍵前綴；完整鍵為 `<前綴>:<chainId>`。 */
export const LEDGER_GENESIS_ORIGIN_KEY_PREFIX = '__ledger_genesis_origin_v1__';

/** 「已以創世為起點」紀錄內容損毀錯誤的固定代碼。 */
export const LEDGER_GENESIS_ORIGIN_CORRUPT = 'ledger-genesis-origin-corrupt';

/** 儲存的紀錄不是固定的記號時拋出；讀取不自動覆寫。 */
export class LedgerGenesisOriginCorruptError extends Error {
  /** 固定代碼，見 {@link LEDGER_GENESIS_ORIGIN_CORRUPT}。 */
  readonly code = LEDGER_GENESIS_ORIGIN_CORRUPT;

  constructor() {
    super('ledger genesis origin record is corrupt');
    this.name = 'LedgerGenesisOriginCorruptError';
  }
}

/**
 * 一條鏈的「已以創世為起點」紀錄：節點確認鏈上尚無檢查點（或自己建立了這條鏈）而以創世開庫成功後
 * 寫入。有這筆紀錄的節點之後在本機沒有檢查點時照常以創世開庫，不再查詢；沒有紀錄也沒有檢查點
 * 的節點視為尚未決定起點（全新，或先前的啟動在完成前中斷）。
 */
export interface LedgerGenesisOriginStore {
  /**
   * 是否已有紀錄。
   *
   * @throws LedgerGenesisOriginCorruptError 儲存的內容損毀。
   */
  read(): Promise<boolean>;
  /** 寫入紀錄；已有時不寫入。 */
  set(): Promise<void>;
}

const GENESIS_ORIGIN_RECORDED = 0x01;

/**
 * 建立一條鏈的「已以創世為起點」紀錄。
 *
 * @param options.storage 該鏈的 checkpoint control storage（只用到讀與寫）。
 * @param options.chainId 該鏈的 chainId（鍵的一部分）。
 */
export function createLedgerGenesisOriginStore(options: {
  readonly storage: Pick<CheckpointStorage, 'get' | 'put'>;
  readonly chainId: ChainId;
}): LedgerGenesisOriginStore {
  const { storage } = options;
  const key = `${LEDGER_GENESIS_ORIGIN_KEY_PREFIX}:${options.chainId}`;
  const read = async (): Promise<boolean> => {
    const bytes = await storage.get(key);
    if (bytes === undefined) return false;
    if (bytes.byteLength !== 1 || bytes[0] !== GENESIS_ORIGIN_RECORDED)
      throw new LedgerGenesisOriginCorruptError();
    return true;
  };
  return {
    read,
    set: async () => {
      if (await read()) return;
      await storage.put(key, new Uint8Array([GENESIS_ORIGIN_RECORDED]));
    },
  };
}

/** 啟動失敗的固定代碼。 */
export const LEDGER_CHECKPOINT_BOOTSTRAP_NO_SOURCE = 'ledger-checkpoint-bootstrap-no-source';
export const LEDGER_CHECKPOINT_BOOTSTRAP_CONFLICTING_CHAINS =
  'ledger-checkpoint-bootstrap-conflicting-chains';
export const LEDGER_CHECKPOINT_BOOTSTRAP_UNAVAILABLE = 'ledger-checkpoint-bootstrap-unavailable';
export const LEDGER_CHECKPOINT_BOOTSTRAP_INVALID_STATE =
  'ledger-checkpoint-bootstrap-invalid-state';
export const LEDGER_CHECKPOINT_BOOTSTRAP_ALREADY_INITIALIZED =
  'ledger-checkpoint-bootstrap-already-initialized';
export const LEDGER_CHECKPOINT_BOOTSTRAP_INTERRUPTED = 'ledger-checkpoint-bootstrap-interrupted';
export const LEDGER_CHECKPOINT_BOOTSTRAP_CHAIN_TOO_LONG =
  'ledger-checkpoint-bootstrap-chain-too-long';

/** 啟動失敗的固定代碼。 */
export type LedgerCheckpointBootstrapFailureCode =
  /**
   * 時限內沒有任何來源給出可用的結果。可重試。有來源的鏈通過簽章驗證而超過由本機時鐘推得的代數
   * 上界時也是這個代碼，錯誤另帶 clockSuspected。
   */
  | typeof LEDGER_CHECKPOINT_BOOTSTRAP_NO_SOURCE
  /** 兩個來源各給出一條驗得過的鏈，兩條互斥。不可重試。 */
  | typeof LEDGER_CHECKPOINT_BOOTSTRAP_CONFLICTING_CHAINS
  /** 鏈已驗證，但時限內取不到最新一代的狀態塊或邊界條目。可重試。 */
  | typeof LEDGER_CHECKPOINT_BOOTSTRAP_UNAVAILABLE
  /** 最新一代的狀態塊與本體不符。不可重試。 */
  | typeof LEDGER_CHECKPOINT_BOOTSTRAP_INVALID_STATE
  /** 呼叫端要求本機尚未決定起點，而本機已有檢查點或「已以創世為起點」的紀錄。不可重試。 */
  | typeof LEDGER_CHECKPOINT_BOOTSTRAP_ALREADY_INITIALIZED
  /**
   * 找不到來源而要以創世開庫，但本機有先前以檢查點落盤中斷的殘留（同步中標記或條目儲存已有條目）。
   * 不可重試：要等來源給出鏈，或清空本機帳本資料。
   */
  | typeof LEDGER_CHECKPOINT_BOOTSTRAP_INTERRUPTED
  /**
   * 檢查點鏈超過請求端跨查詢保留的位元組上限，其後的部分在來源的一個額度窗口內取不完：連續兩次
   * 查詢都因這次查詢中已供頁的來源（或每個持有最新一代的來源）額度用完而停下，而且都沒有驗到任何
   * 先前沒驗過的一代。可重試：連上更多來源時每個窗口可取的頁數較多，可能取得完；只有同一個來源、
   * 同一條鏈、額度沒有被別的請求分用時，重試預期得到相同的結果。
   */
  | typeof LEDGER_CHECKPOINT_BOOTSTRAP_CHAIN_TOO_LONG;

/** 狀態塊不合格的原因。 */
export type LedgerCheckpointBootstrapStateDefect =
  /** bytes 的 CID 不是本體的 derived_state_cid。 */
  | 'cid-mismatch'
  /** 無法解碼，或重新編碼後與原 bytes 不同。 */
  | 'not-canonical'
  /** 狀態的 fromCheckpoint 不是本體的 previous_checkpoint_cid。 */
  | 'lineage-mismatch'
  /** 狀態的治理簽署者集合不是本體的 next_signer_set_cid。 */
  | 'signer-set-mismatch';

/** 以簽章鏈啟動失敗；拋出時本機的 latest 仍未設定，呼叫端不得開庫。 */
export class LedgerCheckpointBootstrapError extends Error {
  /** 重新啟動（之後再試一次）是否可能成功。 */
  readonly retryable: boolean;
  /**
   * 最後一次查詢中，有來源的鏈通過了簽章驗證、卻超過由本機時鐘推得的代數上界：本機時鐘可能落後。
   */
  readonly clockSuspected: boolean;

  constructor(
    /** 固定代碼。 */
    readonly code: LedgerCheckpointBootstrapFailureCode,
    /** 最後一次查詢中各來源的處置；尚未完成任何一次查詢時為 null。 */
    readonly report: CheckpointSyncQueryReport | null,
    /** 互斥的兩條鏈（代碼為 conflicting-chains 時）。 */
    readonly conflict: {
      readonly previous: CID | null;
      readonly candidates: readonly [CID, CID];
      readonly sources: readonly [string, string];
    } | null = null,
    /** 狀態塊不合格的原因（代碼為 invalid-state 時）。 */
    readonly stateDefect: LedgerCheckpointBootstrapStateDefect | null = null,
  ) {
    const clockSuspected =
      report?.rejected.some(({ reason }) => reason === 'too-many-generations') === true;
    super(
      clockSuspected
        ? `ledger checkpoint bootstrap failed: ${code} (a source holds a validly signed chain longer than the local clock allows; check the local clock)`
        : code === LEDGER_CHECKPOINT_BOOTSTRAP_CHAIN_TOO_LONG
          ? `ledger checkpoint bootstrap failed: ${code} (the checkpoint chain is longer than this node retains between queries, and the rest does not fit in one source quota window)`
          : `ledger checkpoint bootstrap failed: ${code}`,
    );
    this.name = 'LedgerCheckpointBootstrapError';
    this.clockSuspected = clockSuspected;
    this.retryable =
      code === LEDGER_CHECKPOINT_BOOTSTRAP_NO_SOURCE ||
      code === LEDGER_CHECKPOINT_BOOTSTRAP_UNAVAILABLE ||
      code === LEDGER_CHECKPOINT_BOOTSTRAP_CHAIN_TOO_LONG;
  }
}

/** 啟動程序的結果；供呼叫端決定如何開庫，並留給對外狀態使用。 */
export type LedgerCheckpointBootstrapOutcome =
  /** 本機已有檢查點，或已有「已以創世為起點」的紀錄：沒有查詢，照本機現況開庫。 */
  | { readonly kind: 'local' }
  /** 以創世為起點。 */
  | {
      readonly kind: 'genesis';
      readonly flags: {
        /** 回報尚無檢查點的來源少於兩個。 */
        readonly singleSource: boolean;
        /** 沒有任何來源確認尚無檢查點（呼叫端允許在找不到來源時以創世開庫）。 */
        readonly unconfirmed: boolean;
      };
      readonly report: CheckpointSyncQueryReport | null;
    }
  /** 以簽章鏈信任 latest 這一代為起點；鏈、邊界條目、標記與 latest 都已落到本機。 */
  | {
      readonly kind: 'checkpoint';
      /** 起點那一代的本體 CID。 */
      readonly latest: CID;
      /** 由創世到起點的代數。 */
      readonly generations: number;
      readonly flags: {
        /** 為這條鏈作證的來源少於兩個。 */
        readonly singleSource: boolean;
        /** 起點那一代距本機時鐘超過可接受的帳齡。 */
        readonly stale: boolean;
        /** 有來源回報了不在這條鏈上的檢查點，而這次無法取得它的鏈來判定。 */
        readonly unresolved: boolean;
      };
      readonly report: CheckpointSyncQueryReport;
    };

/** {@link bootstrapLedgerFromCheckpointChain} 的輸入。 */
export interface LedgerCheckpointBootstrapInput {
  /** 檢查點同步協定的請求端。 */
  readonly client: Pick<CheckpointSyncClient, 'query' | 'fetchBoundary'>;
  /** 本機內容儲存：取狀態塊、存入並 pin 簽署者集合塊與狀態塊。 */
  readonly blocks: Pick<BlockAccess, 'get' | 'putDagCbor' | 'pin'>;
  /** 本機檢查點庫。 */
  readonly checkpoints: CheckpointBootstrapInput['checkpoints'];
  /** 本機的同步中標記。 */
  readonly marker: Pick<CheckpointSyncMarkerStore, 'read' | 'set' | 'clear'>;
  /** 本機的「已以創世為起點」紀錄。 */
  readonly genesisOrigin: LedgerGenesisOriginStore;
  /** 本節點採納檢查點的方式；決定是否寫入同步中標記。 */
  readonly adoptionMode: CheckpointBootstrapInput['adoptionMode'];
  /** 驗證並寫入邊界條目；見 {@link CheckpointBootstrapInput.writeBoundaryEntries}。 */
  readonly writeBoundaryEntries: CheckpointBootstrapInput['writeBoundaryEntries'];
  /**
   * 本機條目儲存是否已有任何條目。尚未決定起點的節點有條目，代表先前以檢查點落盤到一半；
   * 只在找不到來源而要以創世開庫時讀取。
   */
  readonly hasLocalEntries: () => Promise<boolean>;
  /**
   * 本機規則簿內的規則 epoch。提供時，最新一代狀態所記的 epoch 不在其中就以
   * LedgerRuleEpochUnknownError 失敗、不寫入任何東西：這個 client 折疊不了該狀態之後的條目。
   * 省略時不檢查（帳本開庫時仍會擋下）。
   */
  readonly ruleEpochs?: readonly string[];
  /**
   * 時限內找不到任何可用來源時是否改以創世開庫：要有至少一次完整跑完的查詢，而且歷次查詢都沒有
   * 來源回報過檢查點。只給自己就能建立這條鏈、不需要其他節點的節點使用；省略或 false 時以
   * no-source 失敗。本機有先前落盤中斷的殘留時一律不以創世開庫。
   */
  readonly allowGenesisWithoutSource?: boolean;
  /**
   * 要求本機尚未決定起點（操作者明示的首次起步）：本機已有檢查點或「已以創世為起點」的紀錄時以
   * already-initialized 失敗，不查詢、不寫入。省略或 false 時照本機現況開庫。
   */
  readonly requireFirstStart?: boolean;
  /** 連續多久沒有進展就失敗；省略時取協定常數。 */
  readonly timeoutMs?: number;
  /** 不論進展的總時限；省略時取協定常數。 */
  readonly maxMs?: number;
  /** 重新查詢的間隔；省略時取協定常數。 */
  readonly retryMs?: number;
  /** 來源回報額度用完後等多久再查詢；省略時為回應端每來源額度的窗口長度。 */
  readonly rateLimitWaitMs?: number;
  /** 呼叫端的取消；中止時以它的 reason 拒絕。 */
  readonly signal?: AbortSignal;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++)
    if (left[index] !== right[index]) return false;
  return true;
}

type ChainResult = Extract<CheckpointSyncQueryResult, { kind: 'chain' }>;

/**
 * 最新一代的狀態塊與本體的四項比對；通過時回傳治理簽署者集合的 canonical bytes（其 CID 即本體的
 * next_signer_set_cid）與狀態所記的規則 epoch。
 */
function checkCheckpointState(
  tip: ChainResult['latest'],
  bytes: Uint8Array,
):
  | { ok: true; signerSet: Uint8Array; ruleEpoch: string }
  | { ok: false; defect: LedgerCheckpointBootstrapStateDefect } {
  if (cidOfBytes(bytes) !== tip.checkpoint.derived_state_cid)
    return { ok: false, defect: 'cid-mismatch' };
  let state: ReturnType<typeof decodeDerivedState>;
  try {
    state = decodeDerivedState(bytes);
    if (!sameBytes(bytes, encodeDerivedState(state))) return { ok: false, defect: 'not-canonical' };
  } catch {
    return { ok: false, defect: 'not-canonical' };
  }
  if (state.fromCheckpoint !== tip.checkpoint.previous_checkpoint_cid)
    return { ok: false, defect: 'lineage-mismatch' };
  let signerSet: Uint8Array;
  try {
    signerSet = encodeSignerSet(new Set(state.economyConfig.governanceSigners));
  } catch {
    return { ok: false, defect: 'signer-set-mismatch' };
  }
  if (cidOfBytes(signerSet) !== tip.checkpoint.next_signer_set_cid)
    return { ok: false, defect: 'signer-set-mismatch' };
  return { ok: true, signerSet, ruleEpoch: state.deriveRuleEpoch };
}

/**
 * 以創世開庫成功之後，清掉殘留的同步中標記，再寫下「已以創世為起點」的紀錄。標記先清：兩步之間中斷時
 * 本機沒有紀錄也沒有標記，下一次啟動重新決定起點；反過來則會留下有紀錄、卻仍標示以檢查點為起點的狀態。
 *
 * @param stores.marker 本機的同步中標記。
 * @param stores.genesisOrigin 本機的「已以創世為起點」紀錄。
 */
export async function commitLedgerGenesisStart(stores: {
  readonly marker: Pick<CheckpointSyncMarkerStore, 'clear'>;
  readonly genesisOrigin: Pick<LedgerGenesisOriginStore, 'set'>;
}): Promise<void> {
  await stores.marker.clear();
  await stores.genesisOrigin.set();
}

/** 一次啟動（或重新啟動）的時限與重新查詢的等待。 */
export interface CheckpointBootstrapDeadline {
  /** 時限到或呼叫端取消時中止；交給查詢與取邊界條目的請求。 */
  readonly signal: AbortSignal;
  /** 時限到時的中止原因（兩層時限共用）；呼叫端以它分辨「時限到」與其他中止。 */
  readonly expired: Error;
  /** 距較早到期的一層時限還剩多少毫秒。 */
  remainingMs(): number;
  /**
   * 記一次進展：沒有進展的時限重新起算。帶 key 時，同一個 key 只在第一次算進展（重複取得同一份
   * 內容不算）。
   */
  progress(key?: string): void;
  /** 等一段重新查詢的間隔；時限到或呼叫端取消時以中止原因拒絕。 */
  pause(): Promise<void>;
  /**
   * 等來源的額度窗口過去。等待期間不計入沒有進展的時限，結束時該時限重新起算；總時限到或呼叫端
   * 取消時以中止原因拒絕。
   */
  waitForRateLimit(): Promise<void>;
  /** 撤除計時器與對呼叫端 signal 的監聽。 */
  dispose(): void;
}

/**
 * 開始計時一次啟動的時限。
 *
 * @param options.timeoutMs 連續多久沒有進展就到期；省略時取協定常數。
 * @param options.maxMs 不論進展的總時限；省略時取協定常數。
 * @param options.retryMs 重新查詢的間隔；省略時取協定常數。
 * @param options.rateLimitWaitMs 等來源額度窗口的時間；省略時為回應端每來源額度的窗口長度。
 * @param options.signal 呼叫端的取消。
 */
export function startCheckpointBootstrapDeadline(options: {
  readonly timeoutMs?: number;
  readonly maxMs?: number;
  readonly retryMs?: number;
  readonly rateLimitWaitMs?: number;
  readonly signal?: AbortSignal;
}): CheckpointBootstrapDeadline {
  const timeoutMs = options.timeoutMs ?? Protocol.ledger.CHECKPOINT_SYNC_BOOTSTRAP_TIMEOUT_MS;
  const maxMs = options.maxMs ?? Protocol.ledger.CHECKPOINT_SYNC_BOOTSTRAP_MAX_MS;
  const retryMs = options.retryMs ?? Protocol.ledger.CHECKPOINT_SYNC_BOOTSTRAP_RETRY_MS;
  const rateLimitWaitMs = options.rateLimitWaitMs ?? LEDGER_SYNC_PEER_WINDOW_MS;
  const expired = new Error('checkpoint bootstrap deadline reached');
  const controller = new AbortController();
  const onOuterAbort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const expire = (): void => controller.abort(expired);
  // 剩餘時間以單調時鐘計：本機時鐘在啟動途中被調整時不受影響。
  const elapsedClock = (): number => performance.now();
  const startedAt = elapsedClock();
  const maxTimer = setTimeout(expire, maxMs);
  /** 沒有進展的時限的計時器；等額度窗口期間為 null。 */
  let stallTimer: ReturnType<typeof setTimeout> | null = setTimeout(expire, timeoutMs);
  let stallStartedAt = startedAt;
  const seen = new Set<string>();
  const restartStall = (): void => {
    if (stallTimer !== null) clearTimeout(stallTimer);
    stallStartedAt = elapsedClock();
    stallTimer = controller.signal.aborted ? null : setTimeout(expire, timeoutMs);
  };
  /** 等 ms 毫秒；時限到或呼叫端取消時以中止原因拒絕。 */
  const wait = (ms: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(waiting);
        reject(controller.signal.reason as Error);
      };
      const waiting = setTimeout(() => {
        controller.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener('abort', onAbort, { once: true });
    });
  return {
    signal: controller.signal,
    expired,
    remainingMs: () => {
      const now = elapsedClock();
      const untilMax = maxMs - (now - startedAt);
      const untilStall = stallTimer === null ? untilMax : timeoutMs - (now - stallStartedAt);
      // 取整：呼叫端把它交給只接受整數毫秒的計時器。
      return Math.max(0, Math.floor(Math.min(untilMax, untilStall)));
    },
    progress: (key) => {
      if (key !== undefined) {
        if (seen.has(key)) return;
        seen.add(key);
      }
      if (stallTimer !== null) restartStall();
    },
    pause: () => wait(retryMs),
    waitForRateLimit: async () => {
      if (stallTimer !== null) clearTimeout(stallTimer);
      stallTimer = null;
      try {
        await wait(rateLimitWaitMs);
      } finally {
        restartStall();
      }
    },
    dispose: () => {
      clearTimeout(maxTimer);
      if (stallTimer !== null) clearTimeout(stallTimer);
      stallTimer = null;
      options.signal?.removeEventListener('abort', onOuterAbort);
    },
  };
}

/**
 * 連續幾次查詢都符合「鏈超過請求端保留上限而取不完」的判準才以 chain-too-long 失敗。取 2：第一次
 * 符合之後等一個額度窗口，下一次查詢由完整的額度開始，仍然符合才斷定。
 */
export const CHECKPOINT_BOOTSTRAP_OUT_OF_REACH_QUERIES = 2;

/**
 * 一次查詢之後對「鏈是否取不完」的判定：within-reach＝這次查詢不符合判準；suspected＝符合，但
 * 連續符合的次數還不到 {@link CHECKPOINT_BOOTSTRAP_OUT_OF_REACH_QUERIES}；out-of-reach＝已到。
 */
export type CheckpointChainReachVerdict = 'within-reach' | 'suspected' | 'out-of-reach';

/** 一次查詢中取鏈的經過：供判斷鏈是否超過請求端保留上限而取不完。 */
export interface CheckpointChainFetchWatch {
  /** 交給查詢：有先前沒驗過的一代通過驗證時記一次進展。 */
  readonly onProgress: () => void;
  /** 交給查詢：有已驗的頁因保留上限沒有保留。 */
  readonly onRetentionExceeded: () => void;
  /** 交給查詢：這次查詢中已供頁的來源在取下一頁時回報額度用完。 */
  readonly onSupplierRateLimited: () => void;
  /**
   * 查詢沒有結果時的判定。符合判準＝有已驗的頁因保留上限沒有保留、整次查詢沒有驗到任何先前沒驗過
   * 的一代，而且這次查詢中已供頁的來源回報了額度用完。
   */
  chainVerdict(): CheckpointChainReachVerdict;
  /**
   * 查詢取到了最新一代而邊界條目取不到時的判定。rateLimited＝每個持有最新一代的來源都回報額度
   * 用完；判準的其餘兩項同 {@link chainVerdict}，取鏈途中有沒有來源被限流不看。
   */
  boundaryVerdict(rateLimited: boolean): CheckpointChainReachVerdict;
}

/** 一次啟動（或重新啟動）中歷次查詢的取鏈經過。 */
export interface CheckpointChainReach {
  /**
   * 開始觀察一次查詢；每次查詢各呼叫一次。上一次查詢沒有判定為符合判準（含沒有做判定）時，連續
   * 符合的次數由這一次重新起算。
   */
  watch(): CheckpointChainFetchWatch;
}

/**
 * 開始記錄一次啟動中歷次查詢的取鏈經過；每次啟動各建立一個。
 *
 * @param deadline 啟動的時限：有新的一代通過驗證時記一次進展。
 */
export function trackCheckpointChainReach(
  deadline: Pick<CheckpointBootstrapDeadline, 'progress'>,
): CheckpointChainReach {
  /** 到上一次查詢為止，連續符合判準的查詢次數。 */
  let consecutive = 0;
  return {
    watch: () => {
      const before = consecutive;
      consecutive = 0;
      let freshPages = 0;
      let unretained = false;
      let supplierRateLimited = false;
      const verdictOf = (stoppedByQuota: boolean): CheckpointChainReachVerdict => {
        if (!stoppedByQuota || !unretained || freshPages > 0) return 'within-reach';
        consecutive = before + 1;
        return consecutive >= CHECKPOINT_BOOTSTRAP_OUT_OF_REACH_QUERIES
          ? 'out-of-reach'
          : 'suspected';
      };
      return {
        onProgress: () => {
          freshPages += 1;
          deadline.progress();
        },
        onRetentionExceeded: () => {
          unretained = true;
        },
        onSupplierRateLimited: () => {
          supplierRateLimited = true;
        },
        chainVerdict: () => verdictOf(supplierRateLimited),
        boundaryVerdict: verdictOf,
      };
    },
  };
}

/**
 * 等 work 完成；signal 先中止時以中止原因拒絕（work 之後的結果被忽略）。
 *
 * @param work 要等的工作。
 * @param signal 中止信號。
 * @returns work 的結果。
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason as Error);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * 鏈已驗證之後，取最新一代的狀態塊並檢查，再向持有這一代的來源取邊界條目。
 *
 * @returns 取得時為治理簽署者集合的 canonical bytes 與邊界條目；暫時取不到時為 retry——pause 表示
 * 等一段間隔後重新查詢，now 表示來源已前進到更新的一代、立即重新查詢；rateLimited 表示邊界條目
 * 取不到的原因是每一個被詢問的來源都回報額度用完。
 * @throws LedgerCheckpointBootstrapError 狀態塊與本體不符（invalid-state）。
 * @throws LedgerRuleEpochUnknownError 狀態所記的規則 epoch 不在 ruleEpochs 內。
 */
export async function fetchCheckpointTipMaterial(input: {
  readonly client: Pick<CheckpointSyncClient, 'fetchBoundary'>;
  readonly blocks: Pick<BlockAccess, 'get'>;
  readonly result: ChainResult;
  readonly deadline: CheckpointBootstrapDeadline;
  readonly ruleEpochs?: readonly string[];
}): Promise<
  | { readonly signerSet: Uint8Array; readonly boundaryEntries: readonly Uint8Array[] }
  | { readonly retry: 'pause' | 'now'; readonly rateLimited: boolean }
> {
  const { result, deadline } = input;
  const tip = result.latest;
  // 內容儲存的等待時間以剩餘時限為界；它沒有在時限內交回時，時限到就不再等。
  const stateBytes = await untilAborted(
    input.blocks.get(
      tip.checkpoint.derived_state_cid,
      deadline.remainingMs(),
      LEDGER_DERIVED_STATE_MAX_BYTES,
    ),
    deadline.signal,
  );
  deadline.signal.throwIfAborted();
  if (stateBytes === null) return { retry: 'pause', rateLimited: false };
  deadline.progress(`state:${tip.checkpoint.derived_state_cid}`);
  const checked = checkCheckpointState(tip, stateBytes);
  if (!checked.ok)
    throw new LedgerCheckpointBootstrapError(
      LEDGER_CHECKPOINT_BOOTSTRAP_INVALID_STATE,
      result.report,
      null,
      checked.defect,
    );
  if (input.ruleEpochs !== undefined) assertKnownRuleEpoch(checked.ruleEpoch, input.ruleEpochs);
  let advanced = false;
  /** 被詢問的來源中回報額度用完的個數。 */
  let limited = 0;
  for (const peer of result.tipSources) {
    const boundary = await input.client.fetchBoundary({
      peer,
      checkpoint: tip,
      signal: deadline.signal,
      onPage: (received) => deadline.progress(`boundary:${tip.cid}:${received}`),
    });
    if (boundary.ok) return { signerSet: checked.signerSet, boundaryEntries: boundary.entries };
    // 來源已前進到新的一代：重新查詢，改以新的一代為目標。
    if (boundary.reason === 'not-latest') advanced = true;
    if (boundary.reason === 'rate-limited') limited += 1;
  }
  if (advanced) return { retry: 'now', rateLimited: false };
  return {
    retry: 'pause',
    rateLimited: result.tipSources.length > 0 && limited === result.tipSources.length,
  };
}

/**
 * 以 {@link fetchCheckpointTipMaterial} 取最新一代的材料；暫時取不到時依這次查詢的取鏈經過判定，
 * 先做完該做的等待再回傳 null，由呼叫端重新查詢。
 *
 * @returns 取得時為治理簽署者集合的 canonical bytes 與邊界條目；暫時取不到時為 null。判定為
 * suspected 時已等過額度窗口；否則 retry 為 pause 時已呼叫過 pause，為 now 時不等待。
 * @throws LedgerCheckpointBootstrapError 判定為 out-of-reach（chain-too-long，附 report）；以及
 * {@link fetchCheckpointTipMaterial} 拋出的錯誤。
 * @throws LedgerRuleEpochUnknownError 同 {@link fetchCheckpointTipMaterial}。
 */
export async function fetchCheckpointTipMaterialOrWait(input: {
  readonly client: Pick<CheckpointSyncClient, 'fetchBoundary'>;
  readonly blocks: Pick<BlockAccess, 'get'>;
  readonly result: ChainResult;
  readonly deadline: CheckpointBootstrapDeadline;
  readonly ruleEpochs: readonly string[] | undefined;
  readonly watch: Pick<CheckpointChainFetchWatch, 'boundaryVerdict'>;
  readonly report: CheckpointSyncQueryReport | null;
  /** retry 為 pause 且判定不是 suspected 時呼叫的等待。 */
  readonly pause: () => Promise<void>;
}): Promise<{
  readonly signerSet: Uint8Array;
  readonly boundaryEntries: readonly Uint8Array[];
} | null> {
  const { watch, deadline } = input;
  const material = await fetchCheckpointTipMaterial({
    client: input.client,
    blocks: input.blocks,
    result: input.result,
    deadline,
    ...(input.ruleEpochs === undefined ? {} : { ruleEpochs: input.ruleEpochs }),
  });
  if (!('retry' in material)) return material;
  // 重新取得同一段之後，同一個窗口已沒有額度取邊界條目，連續兩個窗口都如此：之後也會是同樣的
  // 經過。
  const verdict = watch.boundaryVerdict(material.rateLimited);
  if (verdict === 'out-of-reach')
    throw new LedgerCheckpointBootstrapError(
      LEDGER_CHECKPOINT_BOOTSTRAP_CHAIN_TOO_LONG,
      input.report,
    );
  // 第一次符合：等窗口過去，下一次查詢由完整的額度開始，才分得出是不是每個窗口都如此。
  if (verdict === 'suspected') await deadline.waitForRateLimit();
  else if (material.retry === 'pause') await input.pause();
  return null;
}

/**
 * 決定本機帳本的起點，必要時以簽章鏈載入最新檢查點。必須在開 log 之前呼叫；回傳 kind 為
 * checkpoint 時，writeBoundaryEntries 已被呼叫過一次，本機的 latest 已是起點那一代。
 *
 * @returns 啟動結果；見 {@link LedgerCheckpointBootstrapOutcome}。
 * @throws LedgerCheckpointBootstrapError 找不到來源、來源互斥、狀態塊或邊界條目取不到、狀態塊
 * 不合格、要求首次起步而本機已有起點、要以創世開庫而本機有落盤中斷的殘留、鏈超過請求端保留上限
 * 而其後的部分連續兩個額度窗口都取不完。拋出時本機的 latest
 * 仍未設定（already-initialized 時維持本機原狀）。
 * @throws LedgerRuleEpochUnknownError 最新一代狀態所記的規則 epoch 不在 ruleEpochs 內；沒有寫入。
 * @throws CheckpointBootstrapError 落盤被拒（本機在衝突隔離中，或途中 latest 被設成別的一代）。
 * 邊界條目被寫入方拒絕、儲存寫入失敗與呼叫端取消時原樣拋出原始錯誤。
 */
export async function bootstrapLedgerFromCheckpointChain(
  input: LedgerCheckpointBootstrapInput,
): Promise<LedgerCheckpointBootstrapOutcome> {
  const { client, blocks, checkpoints, marker, genesisOrigin } = input;
  input.signal?.throwIfAborted();
  if ((await checkpoints.getEvictionBoundary()) !== null || (await genesisOrigin.read())) {
    if (input.requireFirstStart === true)
      throw new LedgerCheckpointBootstrapError(
        LEDGER_CHECKPOINT_BOOTSTRAP_ALREADY_INITIALIZED,
        null,
      );
    return { kind: 'local' };
  }

  const deadline = startCheckpointBootstrapDeadline(input);
  let report: CheckpointSyncQueryReport | null = null;
  /** 鏈已通過驗證（之後的失敗是取不到狀態塊或邊界條目，不是找不到來源）。 */
  let chainVerified = false;
  /** 完整跑完（沒有被時限或取消打斷）的查詢次數。 */
  let completedQueries = 0;
  /**
   * 這一次啟動中是否有來源回報過檢查點：含回報了而無法判定的，也含被時限打斷的那次查詢中已經
   * 回報的。成立之後不以創世開庫。
   */
  let checkpointReported = false;
  const reach = trackCheckpointChainReach(deadline);
  try {
    for (;;) {
      const watch = reach.watch();
      const result = await client.query({
        signal: deadline.signal,
        onProgress: watch.onProgress,
        onRetentionExceeded: watch.onRetentionExceeded,
        onSupplierRateLimited: watch.onSupplierRateLimited,
        onCheckpointReported: () => void (checkpointReported = true),
      });
      report = result.report;
      completedQueries += 1;
      if (report.claimed.length > 0 || report.unresolved.length > 0) checkpointReported = true;
      if (result.kind === 'conflicting-chains')
        throw new LedgerCheckpointBootstrapError(
          LEDGER_CHECKPOINT_BOOTSTRAP_CONFLICTING_CHAINS,
          report,
          { previous: result.previous, candidates: result.candidates, sources: result.sources },
        );
      if (result.kind === 'no-checkpoint') {
        if (!checkpointReported)
          return {
            kind: 'genesis',
            flags: { singleSource: result.flags.singleSource, unconfirmed: false },
            report,
          };
        // 先前有來源回報過檢查點：這次回報尚無檢查點的來源可能只是落後，當作還沒有結果。
        await deadline.pause();
        continue;
      }
      if (result.kind === 'no-source') {
        // 超過保留上限的部分連續兩個窗口都沒有取完、也沒有任何新的一代：之後的窗口只會重取同一段。
        if (watch.chainVerdict() === 'out-of-reach')
          throw new LedgerCheckpointBootstrapError(
            LEDGER_CHECKPOINT_BOOTSTRAP_CHAIN_TOO_LONG,
            report,
          );
        // 有來源額度用完：等窗口過去再查詢，這段等待不算沒有進展。
        if (report.rateLimited.length > 0) await deadline.waitForRateLimit();
        else await deadline.pause();
        continue;
      }

      chainVerified = true;
      const tip = result.latest;
      const material = await fetchCheckpointTipMaterialOrWait({
        client,
        blocks,
        result,
        deadline,
        ruleEpochs: input.ruleEpochs,
        watch,
        report,
        pause: () => deadline.pause(),
      });
      if (material === null) continue;

      // 下一代檢查點由這個集合簽署，採納時要讀它；狀態塊是開庫時的狀態基底。兩塊都是內容定址，
      // 重跑時再存一次不改變內容。
      await blocks.pin(await blocks.putDagCbor(material.signerSet));
      await blocks.pin(tip.checkpoint.derived_state_cid);
      deadline.signal.throwIfAborted();
      await persistCheckpointBootstrap({
        checkpoints,
        marker,
        adoptionMode: input.adoptionMode,
        chain: result.chain,
        boundaryEntries: material.boundaryEntries,
        writeBoundaryEntries: input.writeBoundaryEntries,
        signerSets: {
          save: async (cid, bytes) => {
            if ((await blocks.putDagCbor(bytes)) !== cid)
              throw new Error('signer set block CID mismatch');
            await blocks.pin(cid);
          },
        },
      });
      return {
        kind: 'checkpoint',
        latest: tip.cid,
        generations: result.chain.length,
        flags: {
          singleSource: result.flags.singleSource,
          stale: result.flags.stale,
          unresolved: report.unresolved.length > 0,
        },
        report,
      };
    }
  } catch (cause) {
    if (cause !== deadline.expired) throw cause;
    // 以創世開庫要有依據：至少一次查詢完整跑完（結果只會是找不到來源），而且歷次查詢都沒有來源
    // 回報過檢查點——有來源回報了檢查點（鏈驗過、驗不過或無法判定）時，不能當成鏈上尚無檢查點。
    if (input.allowGenesisWithoutSource === true && completedQueries > 0 && !checkpointReported) {
      // 尚未決定起點的節點留有同步中標記或條目，代表先前以檢查點落盤到一半：本機已有某條鏈的
      // 邊界條目，不能當成創世開庫。
      if ((await marker.read()) !== null || (await input.hasLocalEntries()))
        throw new LedgerCheckpointBootstrapError(LEDGER_CHECKPOINT_BOOTSTRAP_INTERRUPTED, report);
      return { kind: 'genesis', flags: { singleSource: true, unconfirmed: true }, report };
    }
    throw new LedgerCheckpointBootstrapError(
      chainVerified
        ? LEDGER_CHECKPOINT_BOOTSTRAP_UNAVAILABLE
        : LEDGER_CHECKPOINT_BOOTSTRAP_NO_SOURCE,
      report,
    );
  } finally {
    deadline.dispose();
  }
}
