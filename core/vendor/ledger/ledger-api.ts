/**
 * Open4wdLedger — canon LedgerApi 實作（storage 埠注入：事件鏈／檢查點永留庫／
 * 內容定址塊）。⭐驗證雙層設計：**fold 守門＝決定性檢查**（shape／單簽 timeless
 * 驗章／未來時戳排除；多簽事件之量化收件細則隨業務模組以 apply 守門落地——經濟
 * 重算等皆鏈上可決定）→ 所有 peer 無論何時同步 derive 收斂一致；**±30s 首播閘
 * ＝live 專屬**（只擋即時廣播、歷史同步＝鏈上既成事實）——live 拒收
 * 只擋即時 fold／通知、決定性去留一律由 fold 層統一裁（與晚同步 peer 收斂）。
 * 狀態變更（ingest／refold）走單一佇列序列化。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import { Protocol } from '@open4wd/system-constants';
import type {
  CID,
  Ledger,
  LedgerAdmissionActivity,
  LedgerEvent,
  LedgerPendingAnnouncementErrorCode,
  LedgerRecoveryStatus,
  LedgerSyncStatus,
  PeerId,
  Result,
  Signature,
  Timestamp,
  Unsubscribe,
} from '@open4wd/interfaces';
import { err, ok } from '@open4wd/interfaces';
// 深路徑匯入（不走 economy barrel 防環）：state-helpers 執行期僅依賴雜湊函式庫
import { gcExpiredWindowEntries } from '../economy/state-helpers';
import {
  bucketMatchesForCold,
  canFinalizeSignerSet,
  checkpointAnnouncementKey,
  checkpointQuorum,
  encodeCheckpointCertificate,
  trimCheckpointCertificate,
  verifyCheckpointCertificate,
} from './checkpoint';
import {
  authoritySinceAfter,
  checkpointBodyCid,
  encodeCheckpointBody,
  isCheckpointBodyShape,
} from './checkpoint-body';
import {
  checkpointLockReleaseConfirmation,
  checkpointLockReleaseStallElapsed,
  checkpointRoundAnchor,
  checkpointRoundOf,
  checkpointTriggerSatisfied,
  designatedCheckpointProposer,
} from './checkpoint-protocol';
import {
  CheckpointVoteLockConflictError,
  type CheckpointVoteLock,
  type CheckpointVoteLockStore,
} from './checkpoint-vote-lock-store';
import {
  CHECKPOINT_CONTROL_EVENT_TYPES,
  CheckpointProtocolError,
  applyCheckpointVotingEvent,
  buildCheckpointVotingIndex,
  checkpointCandidateTallies,
  checkpointVoteTarget,
  checkpointVotingStatus,
  pendingCheckpointView,
  type CheckpointProposeOutcome,
  type CheckpointProtocolErrorCode,
  type CheckpointRoundInfo,
  type CheckpointSignOutcome,
  type CheckpointVoteLockReleaseInput,
  type CheckpointVotingChange,
  type CheckpointVotingEntry,
  type CheckpointVotingIndex,
  type PendingCheckpointView,
} from './checkpoint-voting';
import {
  CheckpointAnnouncementBacklogError,
  decodeCheckpointBlock,
  LEDGER_CHECKPOINT_HISTORY_MAX,
  LEDGER_CHECKPOINT_MAX_BYTES,
  type CheckpointStore,
} from './checkpoint-store';
import type { CheckpointSyncMarkerStore } from './checkpoint-sync-marker';
import { ledgerResyncRequiredCodeOf } from './ledger-resync-required';
import {
  CheckpointAdoptionQueue,
  type CheckpointAdoptionVerdict,
} from './checkpoint-adoption-queue';
import type { ColdPartitionKey } from './derive-utils';
import type {
  ApplierRegistry,
  ColdMatchPartition,
  DerivedState,
  MatchRecord,
} from './derived-state';
import { emptyDerivedState, MULTISIG_EVENT_TYPES } from './derived-state';
import {
  LedgerRuleEpochUnknownError,
  applyLedgerEntry,
  assertKnownRuleEpoch,
  formCheckpointState,
  singleEraRulebook,
  type DeriveRulebook,
} from './derive-rulebook';
import { decodeLedgerEvent } from './event-codec';
import { isExactLedgerEvent } from './ledger-event-schema';
import type {
  LedgerCheckpoint,
  LedgerCheckpointCertificate,
  LedgerCheckpointCertificateEvent,
  LedgerCheckpointProposalEvent,
  LedgerCheckpointSignatureEvent,
  MatchParticipantLoadout,
  MatchResultEvent,
  ClientVersionInfo,
  SignerSignature,
} from './events';
import {
  canonicalLedgerEntryOrder,
  canonicalizeLedgerHeadCids,
  frontierHeadAmongParents,
  LedgerFrontierContinuityError,
  LRU_ENTRY_LIMIT,
  type BlockAccess,
  type EventLogStore,
  type LogEntry,
} from './orbit-log';
import {
  verifyEventSignature,
  verifyMatchResultSignatureSet,
  type ReceiveVerdict,
} from './receive-validation';
import { ledgerSigningDigest } from './ledger-signing';
import { LEDGER_CUT_FULL, ledgerCutCapacityErrorOf } from './ledger-cut';
import type {
  LedgerAdmissionCoverageBasis,
  LedgerAdmissionWriteOptions,
} from './ledger-admission-writer';
import { recoveryRetryDelayMs } from './ledger-retry-delays';
import { createLedgerReservedControlAuthority, ledgerEventKey } from './ledger-reserved-control';
import {
  appliedEventAgeFloor,
  appliedEventKeyOf,
  appliedEventKeysHas,
  pruneAppliedEventKeys,
  recordAppliedEventKey,
} from './applied-event-keys';
import { NotifiedEventKeyWindow } from './ledger-notified-event-keys';
import { AnnouncementVerdictCache } from './announcement-verdict-cache';
import {
  hasProcessedPaymentIntent,
  isPaymentIntentEvent,
  type PaymentIntentEvent,
} from './payment-intent';
import {
  collectMatchHistoryPage,
  type MatchHistoryPage,
  type MatchHistoryPageRequest,
} from './match-history';
import {
  LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED,
  LedgerInitialCheckpointError,
  initialCheckpointProofMatches,
  resolveInitialCheckpointState,
  type InitialCheckpointProof,
} from './initial-checkpoint-proof';
import {
  cidOfBytes,
  decodeColdPartition,
  decodeDerivedState,
  decodeSignerSet,
  encodeColdPartition,
  encodeDerivedState,
  encodeSignerSet,
  LEDGER_COLD_PARTITION_MAX_BYTES,
  LEDGER_DERIVED_STATE_MAX_BYTES,
  LEDGER_SIGNER_SET_MAX_BYTES,
} from './state-codec';

const TOLERANCE_MS = Protocol.security.P2P_MESSAGE_TIMESTAMP_TOLERANCE_SEC * 1000;
/**
 * defer 重審延遲（可恢復拒收＝base 未同步／視圖暖中）：末次落在 ±30s 容忍窗外
 * ——屆時改走 fold timeless 守門統一裁定（live 閘只擋即時面）。
 */
const DEFER_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 31_000];
/**
 * Open4wdLedger 向內容儲存取單一內容塊（檢查點本體、derived state、signer set、cold partition）時給
 * 內容儲存的期限（毫秒）；到期由內容儲存回報取不到。本機排程，不參與共識。
 */
export const BLOCK_FETCH_TIMEOUT_MS = 10_000;
/**
 * 採納佇列的一筆：定稿公告，加上入列時待定稿索引保留的同一本體（沒有則為 null）。本體由提案事件
 * 帶來、以本體 CID 為索引鍵，入列後不隨索引更換而失效。
 */
interface QueuedCheckpointAnnouncement {
  readonly event: LedgerCheckpointCertificateEvent;
  readonly localBody: LedgerCheckpoint | null;
}

/** 採納一則公告要讀的一個內容塊：CID 與這個塊的大小上限。 */
interface AdoptionBlock {
  readonly cid: CID;
  readonly maxBytes: number;
}

/**
 * 檢查點序列內的一段採納工作回報：blocks 列出的內容塊本機沒有，由呼叫端在序列外取得後，帶著取得的
 * bytes 重跑這一段。
 */
interface AdoptionBlocksMissing {
  readonly kind: 'blocks-missing';
  readonly blocks: readonly AdoptionBlock[];
}

/** 在檢查點序列外取得的內容塊 bytes，以 CID 為鍵；取塊時已依 CID 比對內容。 */
type FetchedAdoptionBlocks = ReadonlyMap<CID, Uint8Array>;

const NO_FETCHED_ADOPTION_BLOCKS: FetchedAdoptionBlocks = new Map();

/** 以檢查點重建時已取得的狀態塊：derived_state_cid 與它的 bytes。 */
interface KnownCheckpointState {
  readonly cid: CID;
  readonly bytes: Uint8Array;
}

/** 值是否為 AdoptionBlocksMissing。 */
function isAdoptionBlocksMissing(value: unknown): value is AdoptionBlocksMissing {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'blocks-missing'
  );
}

/** 採納時驗過、尚未被重建取用的涵蓋範圍至多保留的檢查點代數。 */
const ADOPTION_COVERAGE_MAX_GENERATIONS = 4;
/** 涵蓋依據尚未確認時，重讀同步狀態（同步比對是否已確認不再落後）的間隔（毫秒）。 */
const COVERAGE_BASIS_SYNC_POLL_MS = 1_000;
/**
 * 第一次交出涵蓋依據前等條目拉取閒置的上限（毫秒）：拉取一直有工作（來源持續有新條目或一直失敗
 * 重試）時，到時照樣交出。
 */
const COVERAGE_BASIS_PULL_IDLE_TIMEOUT_MS = 30_000;

/**
 * 同步狀態是否確認本機不再落後：最近一次比對有結論（current、no-checkpoint，或 newer 而沒有剩下要
 * 追的代），且沒有落後。還沒比對過、沒有結論的比對（no-source、failed、base-unavailable、
 * conflicting-chains）都不算確認。
 */
function syncConfirmsNotBehind(sync: LedgerSyncStatus | undefined): boolean {
  if (sync === undefined || sync.behind !== null || sync.lastQuery === null) return false;
  const { outcome } = sync.lastQuery;
  return outcome === 'current' || outcome === 'no-checkpoint' || outcome === 'newer';
}
/**
 * 公告送出的一輪之內，為判定既有公告而新驗的憑證簽章份數上限：累計達到這個數就不再開始驗下一則
 * （一則公告至多 64 份簽章，所以單輪實際至多 191 份）。驗過的條目有記錄、不佔之後各輪的額度。
 */
const ANNOUNCEMENT_VERIFY_SIGNATURES_PER_ROUND = 128;
/**
 * 折疊迴圈單一分段可連續佔用執行緒的牆鐘預算（毫秒）：每筆折之前檢查本段已耗時，達預算即讓出
 * 一次再續折，每段至少一筆。取值與 catch-up 日誌驗簽分片（SYNC_LOG_VERIFY_SLICE_MS）相同：
 * 低於 60 Hz 的一幀（約 16.7 ms），帳本所在執行緒在折疊期間仍能處理計時器、輸入與繪製。
 * 分段只影響折疊何時完成，不影響折疊結果。
 */
export const FOLD_SLICE_BUDGET_MS = 4;
/** 啟動時前景等待 durable checkpoint announcement 掃描完成的上限。 */
export const STARTUP_CHECKPOINT_SCAN_TIMEOUT_MS = 30_000;
export { LEDGER_RECOVERY_RETRY_DELAYS_MS } from './ledger-retry-delays';
/**
 * 檢查點控制事件（提案、投票、定稿公告）的寫入選項：提交失敗不留待送出紀錄，也不受待送出紀錄的
 * 上限阻擋。重試由帳本層重新產生事件：提案與投票重送鎖定的同一本體，公告由待送出清單補送。
 */
const CHECKPOINT_CONTROL_WRITE: LedgerAdmissionWriteOptions = Object.freeze({
  retainOnFailure: false,
});
/** 復原狀態中錯誤摘要的字元上限。 */
const RECOVERY_ERROR_SUMMARY_MAX_CHARS = 200;

/**
 * 重建時最新檢查點（衝突隔離時為 effective）的 derived state 塊在期限內取不到：內容儲存回報沒有
 * 這個塊、向網路取塊逾時、本機 bytes 與 CID 不符而刪除後重取也取不到，或本機讀取出錯而再讀一次
 * 也讀不到；內容儲存埠回報了本機故障摘要時，摘要記在 localFailure 並併入錯誤訊息。塊由 CID 定址，
 * 之後可由任何持有它的已連線節點補回，所以這是可重試的失敗；開庫的初始重建只把這一種失敗轉為
 * ingest recovery。呼叫端以型別或 code 辨識，不比對訊息。
 */
export class LedgerCheckpointStateUnavailableError extends Error {
  readonly code = 'checkpoint-state-unavailable';
  /** 狀態塊取不到的那個檢查點。 */
  readonly checkpointCid: CID;
  /** 內容儲存埠回報的本機內容儲存故障摘要（BlockAccess.localReadFailureOf）；沒有時為 null。 */
  readonly localFailure: string | null;
  constructor(checkpointCid: CID, localFailure: string | null = null) {
    super(
      localFailure === null
        ? 'ledger rebuild：最新 checkpoint 的 derived state 塊不可得'
        : `ledger rebuild：最新 checkpoint 的 derived state 塊不可得（本機內容儲存：${localFailure}）`,
    );
    this.name = 'LedgerCheckpointStateUnavailableError';
    this.checkpointCid = checkpointCid;
    this.localFailure = localFailure;
  }
}

/** 供介面顯示的錯誤摘要：錯誤名稱加訊息，截到固定長度。 */
function recoveryErrorSummary(error: Error): string {
  return `${error.name}: ${error.message}`.slice(0, RECOVERY_ERROR_SUMMARY_MAX_CHARS);
}
const IDLE_ADMISSION_ACTIVITY: LedgerAdmissionActivity = Object.freeze({
  phase: 'idle',
  queued: 0,
  startedAt: null,
  cid: null,
  canCancel: false,
  code: null,
});

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

function sameHeadSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((head, index) => head === right[index]);
}

/**
 * live 首播預設驗證：標準事件走完整單簽收件；多簽事件此處放行——其量化收件
 * （match-result 三道等需結算情境）由組裝層以 validateIncoming 注入覆蓋。
 */
export function defaultLiveValidator(
  event: LedgerEvent,
  localNow: Timestamp,
  ledgerAddress?: string,
): ReceiveVerdict {
  if (MULTISIG_EVENT_TYPES.has(event.type)) return { kind: 'accept' };
  if (Math.abs(localNow - event.timestamp) > TOLERANCE_MS)
    return { kind: 'reject', reason: 'timestamp-out-of-range' };
  if (!verifyEventSignature(event, ledgerAddress))
    return { kind: 'reject', reason: 'invalid-signature' };
  return { kind: 'accept' };
}

/** 所有業務讀寫前必須滿足的 open、checkpoint 與 ingest 健康狀態。 */
export interface LedgerBusinessReadiness {
  readonly open: boolean;
  readonly checkpointReconciliationPending: boolean;
  readonly checkpointConflict: boolean;
  readonly ingestFailure: Error | null;
}

/** 每個公開業務 view 在 queue drain 前後共用的封閉式失敗 predicate。 */
export function assertLedgerBusinessReady(readiness: LedgerBusinessReadiness): void {
  if (!readiness.open) throw new Error('ledger 未 open');
  if (readiness.checkpointReconciliationPending)
    throw new Error('checkpoint startup reconciliation 尚未完成');
  if (readiness.checkpointConflict) throw new Error('checkpoint sibling conflict：帳本已隔離');
  if (readiness.ingestFailure !== null) throw readiness.ingestFailure;
}

/**
 * 以 macrotask 讓出執行緒一次。用 MessageChannel 觸發續跑，避開巢狀 setTimeout 的最小間隔
 * 節流（瀏覽器巢狀 ≥ 4 ms）；通道用完即關，不留常駐 port。環境沒有 MessageChannel 時退回
 * setTimeout(0)。
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel === 'undefined') {
      setTimeout(resolve, 0);
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = (): void => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/**
 * fold 守門結果的內容鍵：sha256(dag-cbor([ledgerAddress, event]))。涵蓋 foldGuard 的全部輸入
 * （chain identity 與含簽章欄位的完整事件），不含條目 hash——同一 hash 若對到不同內容會得到
 * 不同的鍵。dag-cbor 無法編碼的值（例如含 undefined）回 null＝不快取。
 */
function foldGuardCacheKey(event: LedgerEvent, ledgerAddress: string): string | null {
  try {
    const encoded = dagCbor.encode([ledgerAddress, event]);
    const digest = sha256(new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength));
    return String.fromCharCode(...digest);
  } catch {
    return null;
  }
}

/**
 * fold 守門結果快取（有界 LRU）。foldGuard 是 (事件內容, ledgerAddress) 的純函式，不讀牆鐘、
 * fold 時鐘或 derived state，所以同一內容的判定可以重用；通過與不通過都記，重複折同一筆無效
 * 條目也不再重驗。守門拋出例外時不記錄。未來時戳排除、checkpoint 公告排除與 reducer 的
 * 狀態相依守門都不經過本快取，每次折疊照常執行。
 */
export class FoldGuardCache {
  /** 內容鍵 → 守門結果；Map 的插入序即最近使用序（命中時移到最後）。 */
  readonly #verdicts = new Map<string, boolean>();
  /** 保留筆數上限；超過時淘汰最久未使用的一筆。 */
  readonly #limit: number;

  constructor(limit: number = LRU_ENTRY_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('invalid fold guard cache limit');
    this.#limit = limit;
  }

  /** 目前保留的守門結果筆數。 */
  get size(): number {
    return this.#verdicts.size;
  }

  /** 回傳該內容的守門結果；未命中時執行 verify 並記下結果。 */
  resolve(event: LedgerEvent, ledgerAddress: string, verify: () => boolean): boolean {
    const key = foldGuardCacheKey(event, ledgerAddress);
    if (key === null) return verify();
    const cached = this.#verdicts.get(key);
    if (cached !== undefined) {
      this.#verdicts.delete(key);
      this.#verdicts.set(key, cached);
      return cached;
    }
    const verdict = verify();
    this.#verdicts.set(key, verdict);
    if (this.#verdicts.size > this.#limit) {
      const oldest = this.#verdicts.keys().next();
      if (oldest.done !== true) this.#verdicts.delete(oldest.value);
    }
    return verdict;
  }

  /** 清空全部結果。 */
  clear(): void {
    this.#verdicts.clear();
  }
}

/**
 * fold 守門（決定性、不吃牆鐘）：先以寫入准入的同一份事件 schema（isExactLedgerEvent）判定，
 * 不合 schema 的事件不套用；再驗簽，單簽事件簽章不符＝跨 era 一致跳過。schema 作用在解碼後的
 * 事件上：解碼只把安全範圍整數的金額與指紋量化欄位轉成 bigint，schema 對兩種形態判定相同。
 */
function foldGuard(event: LedgerEvent, ledgerAddress: string): boolean {
  if (!isExactLedgerEvent(event)) return false;
  // ⭐match-result＝簽章集 timeless 恆驗（log AC write:['*']；live 收件的時間窗不構成共識
  // 邊界，多簽事件的簽章集必須在 fold 恆驗）；config-update 的
  // quorum 驗證需讀 state（prevEpoch signer set）＝守門在 economy applier 首行；其餘
  // 多簽型別無 state reducer（race-consensus-anchor/desync）或另有驗證路（檢查點憑證由
  // 採納與定稿流程驗證）
  if (event.type === 'match-result')
    return verifyMatchResultSignatureSet(event as unknown as MatchResultEvent, ledgerAddress);
  if (MULTISIG_EVENT_TYPES.has(event.type)) return true;
  return verifyEventSignature(event, ledgerAddress);
}

/**
 * 單筆 canonical fold 的共同 fail-closed boundary。live 增量 fold 與 full refold
 * 必須共用：未來時戳、三種檢查點控制事件（CHECKPOINT_CONTROL_EVENT_TYPES）、timeless 簽章守門與
 * reducer 例外都收斂為 accepted=false，不允許單筆畸形事件中斷後續 replay。控制事件因此不推進
 * derivedAt、不記身分歸屬、不計入 eventsAppliedSinceCheckpoint。
 * 事件去重與年齡下限（LEDGER-R-124）也在這一層：時戳不是非負安全整數、單簽事件時戳早於
 * appliedEventAgeFloor（derivedAt − W 與容量逐出下限取大者）、或同一事件鍵已在
 * state.appliedEventKeys 內時同樣收斂為 accepted=false、原狀態不變。時戳低於該下限的多簽事件
 * 照常交給規則簿，但不查也不記集合；其餘多簽事件與單簽事件同樣去重。被接受的事件才把鍵記入集合；
 * 規則簿世代守門（statefulGuard）不接受的條目收斂為 accepted=false、原狀態不變，同一事件可在之後
 * 的位置被接受。判定只讀事件時戳與狀態（derivedAt、集合），不讀牆鐘。
 * guardCache 只重用 foldGuard 的結果；省略時每次都重驗，兩者折出的結果相同。
 * 唯一不收斂的例外：狀態所記的規則 epoch 不在規則簿內（LedgerRuleEpochUnknownError）。那不是這筆
 * 條目的問題，而是本機無法折疊任何條目，原樣拋出。
 */
export function foldLedgerEntrySafely(
  state: DerivedState,
  event: LedgerEvent,
  entryCid: string,
  rulebook: DeriveRulebook,
  now: Timestamp,
  ledgerAddress: string,
  guardCache?: FoldGuardCache,
): { accepted: boolean; state: DerivedState } {
  if (CHECKPOINT_CONTROL_EVENT_TYPES.has(event.type) || event.timestamp > now)
    return { accepted: false, state };
  // LEDGER-R-124：時戳必須是非負安全整數（去重鍵依時戳分路徑）。
  if (!Number.isSafeInteger(event.timestamp) || event.timestamp < 0)
    return { accepted: false, state };
  // 低於年齡下限：單簽事件不套用；多簽事件照常交給規則簿，但不查也不記去重集合（只靠各自的領域閘）。
  const belowFloor =
    event.timestamp < appliedEventAgeFloor(state.derivedAt, state.appliedEventKeys);
  if (belowFloor && !MULTISIG_EVENT_TYPES.has(event.type)) return { accepted: false, state };
  // 同一事件（鍵相同）已被接受過：不套用、不推進任何共通欄位。
  let eventKey: string | null = null;
  if (!belowFloor) {
    eventKey = appliedEventKeyOf(event);
    if (eventKey === null || appliedEventKeysHas(state.appliedEventKeys, eventKey, event.timestamp))
      return { accepted: false, state };
  }
  const guardPassed =
    guardCache === undefined
      ? foldGuard(event, ledgerAddress)
      : guardCache.resolve(event, ledgerAddress, () => foldGuard(event, ledgerAddress));
  if (!guardPassed) return { accepted: false, state };
  try {
    const folded = applyLedgerEntry(state, event, entryCid, rulebook);
    // 只記被接受的事件（LEDGER-R-124）：被規則簿世代守門（statefulGuard）拒絕、或 reducer 拋出例外的
    // 那一筆不記鍵，之後同一事件被接受時套用一次。守門通過、由 reducer 依狀態判定不改變領域欄位的
    // 事件屬被接受，同樣記鍵。
    if (!folded.accepted || eventKey === null) return folded;
    return {
      accepted: true,
      state: {
        ...folded.state,
        appliedEventKeys: recordAppliedEventKey(
          folded.state.appliedEventKeys,
          eventKey,
          event.timestamp,
        ),
      },
    };
  } catch (cause) {
    if (cause instanceof LedgerRuleEpochUnknownError) throw cause;
    return { accepted: false, state };
  }
}

/** MatchResultEvent →記憶體 MatchRecord 視圖（Record→Map；economy 等域 applier 重用） */
export function matchRecordFromEvent(
  event: MatchResultEvent,
  canonical: Pick<MatchRecord, 'settlement' | 'economyOutcome' | 'settledAt'> = {
    settlement: {
      mintEligible: false,
      monthFactorX100: 0,
      comboHash: '',
      matchPrizes: [],
      royalties: [],
    },
    economyOutcome: { status: 'not-eligible', mintedTotal: 0n },
    settledAt: event.timestamp,
  },
): MatchRecord {
  return {
    matchId: event.matchId,
    ranking: event.ranking,
    rounds: event.rounds,
    loadouts: new Map(Object.entries(event.loadouts) as [PeerId, MatchParticipantLoadout][]),
    matchRules: event.matchRules,
    disconnects: event.disconnects,
    startedAt: event.startedAt,
    finishedAt: event.finishedAt,
    ...canonical,
    clientVersions: new Map(Object.entries(event.clientVersions) as [PeerId, ClientVersionInfo][]),
  };
}

/**
 * ledger 自屬 reducer（結構性、非經濟）：match-result → hot MatchRecord（以
 * matchId 覆寫＝refold 冪等）。檢查點控制事件不進業務 fold，沒有 reducer。經濟／信譽等域
 * reducer 由各業務模組併入 registry。
 */
export const ledgerCoreAppliers: ApplierRegistry = {
  'match-result': (state, event) => {
    const record = matchRecordFromEvent(event as MatchResultEvent);
    const recentMatches = new Map(state.match.recentMatches);
    recentMatches.set(record.matchId, record);
    return { ...state, match: { ...state.match, recentMatches } };
  },
};

/** Ledger events 與 checkpoint proposals 使用的目前身分簽署埠。 */
export interface LedgerSigner {
  getPeerId(): PeerId;
  sign(message: Uint8Array): Promise<Signature>;
}

/** Open ledger runtime 所需的 event log、checkpoint 與 content block 三埠，以及投票鎖定紀錄。 */
export interface LedgerPorts {
  log: EventLogStore;
  checkpoints: CheckpointStore;
  blocks: BlockAccess;
  /** 本機投票鎖定紀錄；缺少時 proposeCheckpoint 與 signCheckpoint fail-closed。 */
  voteLocks?: CheckpointVoteLockStore;
  /**
   * 本機的同步中標記（節點以簽章鏈信任某一代檢查點為起點時寫入）。提供時，full-refold 模式每次
   * 採納新的檢查點成功、或自己定稿成功，在 latest 寫入之後清除它；quorum-follow 不清除。清除失敗
   * 不改變採納與定稿的結果。缺少時不做任何事。帳本只清除，不寫入也不讀取。
   */
  syncMarker?: Pick<CheckpointSyncMarkerStore, 'clear'>;
  /**
   * 相對於對等節點的同步狀態（同步中、來源旗標、落後、互斥、最近一次比對）。提供時帳本把它原樣
   * 放進 getRecoveryStatus 的 sync 欄位，並以它判斷何時把准入事件日誌的涵蓋依據交給 log；業務讀寫
   * 不依它改變。回 undefined 時沒有該欄位。
   */
  syncStatus?: () => LedgerSyncStatus | undefined;
  /**
   * 等檢查點之後條目的背景拉取（與它排定的重試）全部結束。提供時，帳本在本次開啟期間第一次交出
   * 涵蓋依據之前等它一次（至多 COVERAGE_BASIS_PULL_IDLE_TIMEOUT_MS），讓仍在對等節點上的條目先回到
   * 本機。缺少時不等。
   */
  entriesPullIdle?: () => Promise<void>;
  /**
   * 組裝層在這次連線驗過的來源檢查點證明描述（建立 stack 時固定下來的那一份）。提供時，帳本自己的
   * 描述的 commitment 必須與它相同，開庫時的驗證用這一份；缺少時帳本驗自己的描述。
   */
  initialCheckpointProof?: InitialCheckpointProof;
}

/** 遠端 checkpoint 採納後全量重摺或由 quorum state 跟隨的策略。 */
export type CheckpointAdoptionMode = 'full-refold' | 'quorum-follow';

/** Ledger 連線、簽署、derive、驗證與 checkpoint 啟動策略。 */
export interface Open4wdLedgerOptions {
  /** storage 三埠（瀏覽器＝orbit-log／checkpoint-store／createBlockAccess 產物） */
  connect: () => Promise<LedgerPorts>;
  signer: LedgerSigner;
  /** 域 reducer（預設僅 ledger 自屬；組裝層疊加業務域） */
  registry?: ApplierRegistry;
  /**
   * 鏈錨定 derive 規則簿；省略時由 registry 建立單一 derive-v1 epoch，它的檢查點成形步驟回傳原狀態
   * （不推進仲裁輪次）。
   */
  rulebook?: DeriveRulebook;
  /** live 首播驗證（預設 defaultLiveValidator；組裝層疊 match-result 三道） */
  validateIncoming?: (
    event: LedgerEvent,
    localNow: Timestamp,
    ledgerAddress: string,
  ) => ReceiveVerdict;
  /** 每次全量 fold 的共識 genesis；部署治理 trust root 必須由此進入所有重建路徑。 */
  genesisState?: () => DerivedState;
  /** 鏈重生專用來源 checkpoint proof；與 ordinary genesisState 嚴格互斥。 */
  initialCheckpointProof?: InitialCheckpointProof;
  now?: () => Timestamp;
  /** defer 重審延遲序列覆寫（測試縮短；省略＝2s／8s／31s） */
  deferRetryDelaysMs?: readonly number[];
  /** durable checkpoint startup scan 的前景等待上限；超時後不丟資料、改由背景續掃。 */
  checkpointStartupScanTimeoutMs?: number;
  /** 遠端 checkpoint 採納語意；瀏覽器預設全量重摺，輕節點可明示 quorum-follow。 */
  checkpointAdoptionMode?: CheckpointAdoptionMode;
}

/** 協調 event log、derive state、checkpoint、admission 與可靠通知的 ledger 門面。 */
export class Open4wdLedger implements Ledger {
  /** Runtime 連線、簽署與政策的 immutable options。 */
  readonly #options: Open4wdLedgerOptions;
  /** 所有 live/refold 共用的鏈錨定 derive rulebook。 */
  readonly #rulebook: DeriveRulebook;
  /** Live timestamp validation 與 checkpoint 建立使用的時鐘。 */
  readonly #now: () => Timestamp;
  /** 遠端 checkpoint 成功驗證後採取的 state 更新策略。 */
  readonly #checkpointAdoptionMode: CheckpointAdoptionMode;
  /** 已 commit accepted events 的業務 observers。 */
  readonly #handlers = new Set<(event: LedgerEvent) => void>();
  /** Admission activity 的 UI observers。 */
  readonly #admissionHandlers = new Set<(activity: LedgerAdmissionActivity) => void>();
  /** 業務狀態（重新）可讀時的 observers（組裝層據此刷新自己的狀態快照）。 */
  readonly #businessReadyHandlers = new Set<() => void>();
  /** 全量重建換上新狀態、或業務狀態轉為可讀時的 observers（持有狀態快照的呼叫端據此重讀）。 */
  readonly #stateRebuiltHandlers = new Set<() => void>();
  /** 待定稿索引改變的 observers（簽署工具）。 */
  readonly #votingHandlers = new Set<(change: CheckpointVotingChange) => void>();

  /** Open 後持有的 log/checkpoint/block ports。 */
  #ports: LedgerPorts | null = null;
  /** 最新 committed fold derived state。 */
  #state: DerivedState;
  /**
   * 待定稿索引：錨為最新已採納檢查點。全量重建（含採納或定稿後）以同一份條目重建、增量條目逐筆
   * 套用；衝突隔離期間、尚未建立或 close 後為 null。
   */
  #checkpointVoting: CheckpointVotingIndex | null = null;
  /** open 時完整驗證後的 rebirth genesis；close／失敗即清除並於下次 open 重驗。 */
  #resolvedInitialCheckpointState: DerivedState | null = null;
  /** 事件 log 更新 subscription 清理。 */
  #unsubscribe: Unsubscribe | null = null;
  /** 未落盤公告 subscription 清理；log 不提供這個訂閱時為 null。 */
  #unsubscribeUnstoredAnnouncements: Unsubscribe | null = null;
  /** 准入活動 subscription 清理。 */
  #unsubscribeAdmission: Unsubscribe | null = null;
  /** 最新 admission writer activity 快照。 */
  #admissionActivity = IDLE_ADMISSION_ACTIVITY;
  /** 狀態變更佇列——ingest 與 refold 序列化，防非同步交錯覆寫（lost update） */
  #queue: Promise<void> = Promise.resolve();
  /** finalize／遠端 adoption 共用 compare-and-commit 序列。 */
  #checkpointQueue: Promise<void> = Promise.resolve();
  /**
   * 採納公告時在檢查點序列外進行中的取塊：每次開啟（ports）各一張表，以「大小上限:CID」為鍵；同一次
   * 開啟期間要同一個塊的公告共用一次取塊。取塊結束時移除。
   */
  readonly #adoptionBlockFetches = new WeakMap<
    LedgerPorts,
    Map<string, Promise<Uint8Array | null>>
  >();
  /** 與 fold queue 隔離的 bounded remote checkpoint adoption queue。 */
  #adoptionQueue: CheckpointAdoptionQueue<QueuedCheckpointAnnouncement> | null = null;
  /**
   * 本 runtime 最近一次覆核通過的提案所重算出的內容塊（狀態塊、新成形的 cold 塊與下一代 signer set
   * 塊），以該提案的 derived_state_cid 為鍵、只留一份；自己定稿同一提案時據此寫入並 pin。下一次覆核通過時取代，
   * 定稿成功或 close 時清除。
   */
  #reviewedCheckpointBlocks: {
    readonly derivedStateCid: CID;
    readonly blocks: readonly Uint8Array[];
  } | null = null;
  /** durable sibling conflict 載入後 fail-closed；只允許 log transport 繼續同步。 */
  #checkpointConflict = false;
  /** conflict 已 durable、但 effective pointer/state 尚未回到共同 previous；業務讀取也必須阻擋。 */
  #checkpointReconciliationPending = false;
  /** Conflict quarantine 已啟動但共同祖先 state 尚未重建。 */
  #checkpointConflictReconciliationPending = false;
  /** Durable log checkpoint announcements 的啟動掃描正在進行。 */
  #startupCheckpointScanActive = false;
  /** 掃描期間有新 announcement，完成後需再掃一輪。 */
  #checkpointRescanRequested = false;
  /** 丟棄舊 async startup scan 結果的 generation。 */
  #startupScanGeneration = 0;
  /** Startup scan 已送檢的公告鍵（本體 CID 加簽章摘要）。 */
  readonly #startupExaminedAnnouncementKeys = new Set<string>();
  /** 取得 serialization lock 後重讀的 durable CAS epoch。 */
  #checkpointRevision = 0;
  /** durable log 已前進但增量 fold 失敗：full refold 完成前所有業務讀寫 fail-closed。 */
  #ingestFailure: Error | null = null;
  /** Ingest failure 的 full-refold recovery 是否已排入 state 佇列（single-flight）。 */
  #recoveryScheduled = false;
  /** 本次 ingest failure 期間 recovery 已失敗的次數；成功清除 failure 時歸零。 */
  #recoveryFailedAttempts = 0;
  /** 下一次 recovery 最早可執行的帳本時鐘；事件觸發的重試早於此刻時只等計時器。 */
  #recoveryNotBefore: Timestamp = 0;
  /** recovery 的退避計時器；失敗期間未排入佇列時恆有一個。 */
  #recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /** 啟動掃描在背景失敗的原因；與 ingest failure 分開，由重掃清除。 */
  #startupScanFailure: Error | null = null;
  /** 啟動掃描已連續失敗的次數；掃描達成 stable 時歸零。 */
  #startupScanFailedAttempts = 0;
  /** 啟動掃描的重掃退避計時器。 */
  #startupScanRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 公告待送出清單在最近一次讀取或送出後的內容（由舊到新），供對外狀態同步讀取。開庫、每一輪送出與
   * 定稿失敗時更新；同一份儲存上其他 runtime 的變更要到下一次更新才看得到。
   */
  #announcementBacklog: readonly CID[] = [];
  /** 連續失敗的公告送出輪數；任何一輪把清單送完即歸零。 */
  #announcementFailedAttempts = 0;
  /** 最近一次公告送不出去的原因；清單送完即清除。 */
  #announcementLastError: {
    readonly code: LedgerPendingAnnouncementErrorCode;
    readonly error: Error;
  } | null = null;
  /** 本次開庫以來 onEvent 訂閱者拋出例外的次數與最近一次的錯誤；沒有發生過時為 null。 */
  #eventSubscriberFailures: { readonly count: number; readonly lastError: Error } | null = null;
  /** 公告重送的退避計時器；與 recovery、啟動重掃的計時器各自獨立。 */
  #announcementRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** 背景重送是否已排入檢查點序列（single-flight）。 */
  #announcementResendScheduled = false;
  /** close 與開庫失敗時遞增：進行中的送出輪比對後停下，已排入的重送與計時器回呼不再動作。 */
  #announcementEpoch = 0;
  /**
   * 既有公告的憑證驗證結果，以條目 hash 為鍵：同一條目不重驗。每一輪送出後只留下仍在本機保留範圍、
   * 所屬本體仍在待送出清單的條目，筆數因此不超過保留範圍；待送出清單清空、close 與開庫失敗時清除。
   */
  readonly #announcementVerdicts = new AnnouncementVerdictCache();
  /**
   * 本執行期已寫出公告、待送出紀錄還沒清掉的本體：之後各輪只重試清除紀錄，不再寫一則。筆數不超過
   * 待送出清單；紀錄清除、本體離開清單、close 與開庫失敗時移出。只存在記憶體。
   */
  readonly #announcementsWritten = new Set<CID>();
  /** 有落盤的公告未被採納、也沒有列入 negative cache 而離開佇列或被佇列拒收：需要一輪背景重掃。 */
  #adoptionRescanNeeded = false;
  /** 背景重掃正在進行（同一時間至多一輪）。 */
  #adoptionRescanRunning = false;
  /** 連續幾輪背景重掃之後仍有未採納的公告；某一輪之後沒有即歸零。 */
  #adoptionRescanAttempts = 0;
  /** 背景重掃的退避計時器；與 recovery、啟動重掃、公告重送的計時器各自獨立。 */
  #adoptionRescanTimer: ReturnType<typeof setTimeout> | null = null;
  /** close 與開庫失敗時遞增：進行中的背景重掃比對後停下，計時器回呼不再動作。 */
  #adoptionRescanEpoch = 0;
  /** 等待背景重掃閒置的呼叫端；重掃沒有進行中、也沒有排定下一輪時解決。 */
  #adoptionRescanIdleWaiters: (() => void)[] = [];
  /** 已套用 segment 的 canonical 尾鍵、frontier 與 entry 去重集。 */
  #lastCanonicalEntry: LogEntry | null = null;
  /** 目前 state 已 fold 到的完整 canonical frontier。 */
  #foldFrontier: readonly string[] = [];
  /**
   * 通過確定性 fold 准入且實際交給 applier 的 entry。
   * Refold 會以 checkpoint 後有界 replay window（本機 log 上限 10k）取代此集合，
   * 因此通知 diff 不會脫離保留的帳本 entry 獨立成長。
   */
  readonly #acceptedEntries = new Map<string, LogEntry>();
  /**
   * 增量路徑已處理但未接受的 entry（live 拒收、fold 拒收、checkpoint 公告、無法解碼）。
   * 它們已推進 canonical 尾鍵；下一批 pending 若再含它們，會與尾鍵（常是自己）比較而誤觸全量 refold
   * （issue 001480）。Refold 以新 frontier 取代時清空；超過本機 log 上限時也清空，退回 refold 路徑。
   */
  readonly #processedRejectedEntries = new Set<string>();
  /** 已接受但未通知的 payload；獨立於 checkpoint 後已接受 replay window。 */
  readonly #pendingNotificationEntries = new Map<string, LogEntry>();
  /** 已證明由完整驗證／採用 checkpoint 涵蓋的待處理 entry。 */
  readonly #checkpointCoveredPendingNotifications = new Set<string>();
  /**
   * 採納時重算驗過、被該檢查點涵蓋的條目，以檢查點 CID 為鍵，連同它的前一代（Map 的插入序即採納
   * 序）。重建成功時取用並釋放基底檢查點的那一份，以及沿前一代連續往回、尚未取用的各份（它們同樣
   * 被這個基底涵蓋）：其中本 runtime 還沒通知過的條目列入待通知。已折疊而待通知的不會被當作已不在
   * 帳本而移除（issue 001561）；ingest failure 期間到達、從未折疊的也在這時補上，通知與否不取決於
   * 採納與退避重試的先後，前一代還沒取用就採納下一代時也一樣（issue 001568）。至多保留
   * ADOPTION_COVERAGE_MAX_GENERATIONS 代，每一代的筆數不超過兩個檢查點之間的條目數（受本機 log
   * 上限約束）；超過時捨棄最舊的一代，它涵蓋而未通知的條目不再補通知。close、開庫失敗與進入衝突
   * 隔離時清除；只存在記憶體，重啟後通知基線重新建立。
   */
  readonly #adoptionCoverage = new Map<
    CID,
    { readonly previousCid: CID | null; readonly entries: readonly LogEntry[] }
  >();
  /**
   * 准入事件日誌涵蓋依據的候選：最近一次重建所依的檢查點（創世為 null）與其狀態的去重集合、
   * derivedAt；衝突隔離或還沒重建過時為 null。
   */
  #coverageBasisCandidate: {
    readonly source: CID | null;
    readonly basis: LedgerAdmissionCoverageBasis;
  } | null = null;
  /** 本次開啟期間已確認本機不再落後：同步比對確認過，或採納、定稿了檢查點。 */
  #coverageBasisConfirmed = false;
  /** 最近一次交給 log 的涵蓋依據所依的檢查點；undefined 表示目前沒有交出的依據。 */
  #deliveredCoverageBasisSource: CID | null | undefined = undefined;
  /** 等候同步比對確認時重讀同步狀態的計時器。 */
  #coverageBasisTimer: ReturnType<typeof setTimeout> | null = null;
  /** 本次開啟期間第一次交出依據前的條目拉取等待：idle 未開始、waiting 等待中、settled 已結束。 */
  #coverageBasisPull: 'idle' | 'waiting' | 'settled' = 'idle';
  /** 條目拉取等待的逾時計時器。 */
  #coverageBasisPullTimer: ReturnType<typeof setTimeout> | null = null;
  /** 已交付至目前 runtime 事件 stream 的 hash。 */
  readonly #notifiedEntryHashes = new Set<string>();
  /**
   * 已交付事件的事件鍵（有界、兩個世代，隨檢查點錨輪替）。重新建立的事件條目 CID 不同、事件內容
   * 相同，送出通知前以它辨認，同一事件在本 runtime 只通知一次（issue 001552）。只影響通知，fold
   * 照常處理每一筆條目；只存在記憶體，close 與開庫失敗時清除。
   */
  readonly #notifiedEventKeys = new NotifiedEventKeyWindow();
  /** 初次 refold 後才允許把新 accepted events 通知業務 observers。 */
  #notificationBaselineEstablished = false;
  /** fold 守門結果快取：增量 fold 與全量 refold 共用，refold 不重驗已驗過的條目內容。 */
  readonly #foldGuardCache = new FoldGuardCache();
  /** defer 重審 timer，以被暫緩條目 hash 為鍵、每筆至多一條鏈（close／全量 refold 時全清） */
  readonly #deferTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: Open4wdLedgerOptions) {
    if (options.genesisState !== undefined && options.initialCheckpointProof !== undefined)
      throw new TypeError(
        'ordinary genesisState and initialCheckpointProof are mutually exclusive',
      );
    const adoptionMode = options.checkpointAdoptionMode ?? 'full-refold';
    if (adoptionMode !== 'full-refold' && adoptionMode !== 'quorum-follow')
      throw new TypeError('unknown checkpoint adoption mode');
    this.#options = options;
    this.#rulebook =
      options.rulebook === undefined
        ? singleEraRulebook(
            'derive-v1',
            1,
            { ...ledgerCoreAppliers, ...options.registry },
            (state) => state,
          )
        : {
            ...options.rulebook,
            eras: options.rulebook.eras.map((era) => ({
              ...era,
              registry: { ...ledgerCoreAppliers, ...era.registry },
            })),
          };
    this.#now = options.now ?? (() => Date.now());
    this.#checkpointAdoptionMode = adoptionMode;
    this.#state =
      options.initialCheckpointProof === undefined ? this.#genesisState() : emptyDerivedState();
  }

  /** 從指定 state 取得 checkpoint governance signer set。 */
  #authorizedSignerSet(state: DerivedState): ReadonlySet<PeerId> {
    return new Set(state.economyConfig.governanceSigners);
  }

  get ledgerAddress(): string {
    return this.#ports?.log.address ?? '';
  }

  /** 開啟本機帳本、索引與同步端口，完成初始重建後才提供讀寫服務。 */
  async open(myPeerId: PeerId): Promise<Result<void>> {
    if (this.#ports !== null) return err(new Error('open：ledger 已開啟'));
    if (myPeerId !== this.#options.signer.getPeerId())
      return err(new Error('open：myPeerId 與 signer 身分不符'));
    let connected: LedgerPorts | null = null;
    try {
      connected = await this.#options.connect();
      this.#ports = connected;
      const ownProof = this.#options.initialCheckpointProof;
      const stackProof = connected.initialCheckpointProof;
      if (ownProof !== undefined || stackProof !== undefined) {
        // 組裝層驗過描述時，帳本的描述的 commitment 必須與它相同；驗證用組裝層固定下來的那一份。
        if (stackProof !== undefined && !initialCheckpointProofMatches(ownProof, stackProof))
          throw new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED, {
            cause: new Error(
              'initial checkpoint proof differs from the one verified by the ledger stack',
            ),
          });
        this.#resolvedInitialCheckpointState = await resolveInitialCheckpointState(
          (stackProof ?? ownProof) as InitialCheckpointProof,
          connected.blocks,
        );
        this.#state = this.#resolvedInitialCheckpointState;
      }
      this.#unsubscribeAdmission =
        connected.log.onAdmissionActivity?.((activity) => {
          this.#admissionActivity = activity;
          this.#notifyAdmission(activity);
        }) ?? null;
      const existingConflict = await connected.checkpoints.getConflict();
      this.#checkpointRevision = await connected.checkpoints.getRevision();
      this.#announcementBacklog = await connected.checkpoints.getPendingAnnouncements();
      this.#checkpointConflict = existingConflict !== null;
      this.#checkpointConflictReconciliationPending = existingConflict !== null;
      if (existingConflict !== null) this.#noteAnnouncementQuarantine();
      // durable announcement watermark 尚未穩定前，一律 fail-closed；open timeout 只釋放 UI。
      this.#checkpointReconciliationPending = true;
      this.#startupCheckpointScanActive = true;
      this.#checkpointRescanRequested = true;
      const startupGeneration = ++this.#startupScanGeneration;
      // 這次開啟期間公告處理的先後：ended 在目前已開始處理的公告全部結束時落定。
      const announcementTurns = { ended: Promise.resolve() };
      this.#adoptionQueue = new CheckpointAdoptionQueue<QueuedCheckpointAnnouncement>(
        (queued, signal, priority) =>
          this.#processCheckpointAnnouncement(
            connected!,
            queued,
            signal,
            announcementTurns,
            priority,
          ),
        {
          onSettled: (_key, unresolved, unstored) => {
            // 未落盤的公告不在 log 內，重掃讀不到它；只有落盤的公告重試用盡才需要重掃。
            if (unresolved && !unstored) this.#noteUnadoptedAnnouncement(connected!);
          },
        },
        () => this.#now(),
        // 入列時本機已有本體的公告排優先道。
        (queued) => queued.localBody !== null,
      );
      // ingest failure 期間到達的條目不折疊，只當作一次 recovery 觸發；其中的定稿公告照常送進
      // 採納佇列（採納後以新檢查點為基底的重建可能正是恢復的途徑，issue 001510）。
      const requestRecovery = (): void => this.#requestIngestRecovery();
      this.#unsubscribe = connected.log.onUpdate((entry) => {
        void this.#enqueue(async () => {
          if (this.#ingestFailure !== null) {
            const event = decodeLedgerEvent(entry.value);
            if (event?.type === 'ledger-checkpoint-certificate')
              this.#enqueueCheckpointAnnouncement(event as LedgerCheckpointCertificateEvent);
            return;
          }
          try {
            await this.#applyEntry(entry);
          } catch (cause) {
            this.#ingestFailure =
              cause instanceof Error ? cause : new Error(`ledger ingest failed: ${String(cause)}`);
            throw this.#ingestFailure;
          }
        }).then(requestRecovery, requestRecovery);
      });
      this.#unsubscribeUnstoredAnnouncements =
        connected.log.onUnstoredAnnouncement?.((entry) =>
          this.#receiveUnstoredAnnouncement(connected!, entry),
        ) ?? null;
      await this.#initialRebuild(connected);
      this.#checkpointConflictReconciliationPending = false;
      // restart 不能只信 latest pointer：repeat-until-stable 掃 durable log；timeout 後背景續跑。
      const scanPromise = this.#scanCheckpointAnnouncementsUntilStable(
        connected,
        startupGeneration,
      );
      this.#superviseStartupScan(scanPromise, connected, startupGeneration);
      const scanTimeout =
        this.#options.checkpointStartupScanTimeoutMs ?? STARTUP_CHECKPOINT_SCAN_TIMEOUT_MS;
      if (!Number.isSafeInteger(scanTimeout) || scanTimeout < 0)
        throw new RangeError('invalid checkpoint startup scan timeout');
      await new Promise<void>((resolve, reject) => {
        const handle = setTimeout(resolve, scanTimeout);
        void scanPromise.then(
          () => {
            clearTimeout(handle);
            resolve();
          },
          (cause) => {
            clearTimeout(handle);
            reject(cause);
          },
        );
      });
      return ok(undefined);
    } catch (cause) {
      this.#unsubscribe?.();
      this.#unsubscribe = null;
      this.#unsubscribeUnstoredAnnouncements?.();
      this.#unsubscribeUnstoredAnnouncements = null;
      this.#unsubscribeAdmission?.();
      this.#unsubscribeAdmission = null;
      this.#publishIdleAdmission();
      await this.#adoptionQueue?.stop();
      this.#adoptionQueue = null;
      this.#checkpointConflict = false;
      this.#checkpointReconciliationPending = false;
      this.#checkpointConflictReconciliationPending = false;
      this.#startupCheckpointScanActive = false;
      this.#startupScanGeneration++;
      this.#announcementEpoch++;
      this.#adoptionRescanEpoch++;
      this.#startupExaminedAnnouncementKeys.clear();
      this.#announcementVerdicts.clear();
      this.#announcementsWritten.clear();
      this.#ingestFailure = null;
      this.#resetRecoveryRetries();
      this.#acceptedEntries.clear();
      this.#processedRejectedEntries.clear();
      this.#foldGuardCache.clear();
      this.#pendingNotificationEntries.clear();
      this.#checkpointCoveredPendingNotifications.clear();
      this.#adoptionCoverage.clear();
      this.#resetCoverageBasis();
      this.#notifiedEntryHashes.clear();
      this.#notifiedEventKeys.clear();
      this.#notificationBaselineEstablished = false;
      this.#resolvedInitialCheckpointState = null;
      this.#checkpointVoting = null;
      this.#state =
        this.#options.initialCheckpointProof === undefined
          ? this.#genesisState()
          : emptyDerivedState();
      this.#ports = null;
      if (connected !== null) {
        try {
          await this.#disposePorts(connected);
        } catch {
          /* preserve the original open failure */
        }
      }
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }

  /** 停止目前帳本或儲存元件並釋放監聽、連線與背景工作。 */
  async close(): Promise<void> {
    this.#startupScanGeneration++;
    this.#announcementEpoch++;
    this.#adoptionRescanEpoch++;
    this.#checkpointRescanRequested = false;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#unsubscribeUnstoredAnnouncements?.();
    this.#unsubscribeUnstoredAnnouncements = null;
    this.#unsubscribeAdmission?.();
    this.#unsubscribeAdmission = null;
    this.#publishIdleAdmission();
    this.#clearDeferTimers();
    this.#clearRecoveryTimers();
    if (this.#ports !== null) {
      const ports = this.#ports;
      await this.#adoptionQueue?.stop();
      this.#adoptionQueue = null;
      await this.#checkpointQueue;
      this.#ports = null;
      await this.#queue;
      await this.#disposePorts(ports);
    }
    this.#checkpointConflict = false;
    this.#checkpointReconciliationPending = false;
    this.#checkpointConflictReconciliationPending = false;
    this.#startupCheckpointScanActive = false;
    this.#startupExaminedAnnouncementKeys.clear();
    this.#announcementVerdicts.clear();
    this.#announcementsWritten.clear();
    this.#checkpointRevision = 0;
    this.#ingestFailure = null;
    this.#recoveryScheduled = false;
    this.#resetRecoveryRetries();
    this.#lastCanonicalEntry = null;
    this.#foldFrontier = [];
    this.#acceptedEntries.clear();
    this.#processedRejectedEntries.clear();
    this.#foldGuardCache.clear();
    this.#pendingNotificationEntries.clear();
    this.#checkpointCoveredPendingNotifications.clear();
    this.#adoptionCoverage.clear();
    this.#resetCoverageBasis();
    this.#notifiedEntryHashes.clear();
    this.#notifiedEventKeys.clear();
    this.#notificationBaselineEstablished = false;
    this.#reviewedCheckpointBlocks = null;
    this.#resolvedInitialCheckpointState = null;
    this.#checkpointVoting = null;
    this.#state =
      this.#options.initialCheckpointProof === undefined
        ? this.#genesisState()
        : emptyDerivedState();
  }

  /** 關閉指定帳本端口及其背景工作，彙整清理期間發生的錯誤。 */
  async #disposePorts(ports: LedgerPorts): Promise<void> {
    let failure: unknown;
    try {
      if (ports.log.stop !== undefined) await ports.log.stop();
      else await ports.log.close();
    } catch (error) {
      failure = error;
    }
    try {
      await ports.checkpoints.close();
    } catch (error) {
      failure ??= error;
    }
    try {
      await ports.voteLocks?.close?.();
    } catch (error) {
      failure ??= error;
    }
    if (failure !== undefined) throw failure;
  }

  // ── 寫入 ──

  /** 標準單簽事件：自動 stamp（本地鐘）＋自動簽章 */
  appendEvent<T extends LedgerEvent>(
    event: Omit<T, 'signature' | 'peerId' | 'timestamp'>,
  ): Promise<Result<string>> {
    return this.#appendSigned<T>(event);
  }

  /**
   * stamp、簽章並寫入一筆單簽事件。options 只由檢查點提案與投票帶入（CHECKPOINT_CONTROL_WRITE）；
   * 寫入失敗時原樣回傳 log 的錯誤，切面容量拒絕可用 ledgerCutCapacityErrorOf 由錯誤的 cause 鏈辨識。
   */
  async #appendSigned<T extends LedgerEvent>(
    event: Omit<T, 'signature' | 'peerId' | 'timestamp'>,
    options?: LedgerAdmissionWriteOptions,
  ): Promise<Result<string>> {
    const ports = this.#ports;
    if (ports === null) return err(new Error('ledger 未 open'));
    if (this.#checkpointReconciliationPending)
      return err(new Error('checkpoint startup reconciliation 尚未完成'));
    if (this.#checkpointConflict) return err(new Error('checkpoint sibling conflict：帳本已隔離'));
    if (this.#ingestFailure !== null) return err(new Error('ledger ingest recovery 尚未完成'));
    try {
      const unsigned = {
        ...event,
        timestamp: this.#now(),
        peerId: this.#options.signer.getPeerId(),
        signature: new Uint8Array(0) as Signature,
      };
      const signature = await this.#options.signer.sign(
        ledgerSigningDigest(ports.log.address, unsigned),
      );
      const signed = { ...unsigned, signature } as LedgerEvent;
      if (
        isPaymentIntentEvent(signed) &&
        hasProcessedPaymentIntent(this.#state, signed as PaymentIntentEvent)
      )
        return err(new Error('payment intent already processed'));
      const hash =
        options === undefined ? await ports.log.add(signed) : await ports.log.add(signed, options);
      return ok(hash);
    } catch (cause) {
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }

  /**
   * 多簽事件寫入（match-result／race-consensus-anchor 等）：timestamp／peerId 已由提案
   * 流程定稿且被 signatures[] 覆蓋——原樣上鏈、不得重 stamp（會廢掉全部簽章）。
   */
  async appendPreSigned(event: LedgerEvent): Promise<Result<string>> {
    const ports = this.#ports;
    if (ports === null) return err(new Error('ledger 未 open'));
    if (this.#checkpointReconciliationPending)
      return err(new Error('checkpoint startup reconciliation 尚未完成'));
    if (this.#checkpointConflict) return err(new Error('checkpoint sibling conflict：帳本已隔離'));
    if (this.#ingestFailure !== null) return err(new Error('ledger ingest recovery 尚未完成'));
    try {
      if (
        isPaymentIntentEvent(event) &&
        hasProcessedPaymentIntent(this.#state, event as PaymentIntentEvent)
      )
        return err(new Error('payment intent already processed'));
      return ok(await ports.log.add(event));
    } catch (cause) {
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }

  // ── 讀取 ──

  /**
   * 串流讀取指定 checkpoint 之後的帳本事件。該 checkpoint 不在本機時拋錯：
   * 本機不保證保留 checkpoint 之前的條目，沒有可退回的全史讀取。
   */
  async *readEvents(sinceCheckpoint: CID): AsyncIterable<LedgerEvent> {
    const ports = this.#requirePorts();
    const checkpoint = await ports.checkpoints.load(sinceCheckpoint);
    if (checkpoint === null) throw new Error('readEvents：指定的 checkpoint 不在本機');
    const heads = await ports.log.heads();
    const entries =
      heads.length === 0 ? [] : await ports.log.entriesBetween(checkpoint.log_head_cids, heads);
    for (const entry of entries) {
      const event = decodeLedgerEvent(entry.value);
      if (event !== null) yield event;
    }
  }

  /** 取得由目前已驗證事件推導出的最新應用狀態快照。 */
  async getDerivedState(): Promise<DerivedState> {
    await this.#awaitBusinessReady();
    return this.#state;
  }

  /** 取得目前帳本各分支的最新內容識別碼，供增量同步與 checkpoint 使用。 */
  async getLatestLogHeads(): Promise<readonly CID[]> {
    return (await this.#requirePorts().log.heads()) as CID[];
  }

  /**
   * 訂閱新採用的帳本事件，並回傳可停止接收通知的函式。訂閱者拋出的例外不影響其他訂閱者與帳本，
   * 由 getRecoveryStatus 的 eventSubscriberFailures 回報。
   */
  onEvent(handler: (event: LedgerEvent) => void): Unsubscribe {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  /**
   * 訂閱「業務狀態可讀」：啟動對帳完成時，以及每次 ingest failure 由成功的重建解除時各通知一次
   * （當下仍被其他條件擋下時不通知）。這些時點帳本狀態可能已改變而沒有任何 onEvent——開庫時就在
   * recovery、恢復時把既有條目併入通知基線即是如此——持有狀態快照的呼叫端據此重讀。可能重複通知。
   */
  onBusinessReady(handler: () => void): Unsubscribe {
    this.#businessReadyHandlers.add(handler);
    return () => this.#businessReadyHandlers.delete(handler);
  }

  /**
   * 訂閱「業務狀態已整份換掉」：每次全量重建成功（檢查點採納或定稿後、recovery、明確同步、增量
   * 套用改走的 refold），以及 onBusinessReady 的每個時點各通知一次；當下業務讀取被擋下時不通知。
   * 全量重建可能讓重建前接受的條目在重建後不被接受，這時不發任何 onEvent，持有狀態快照的呼叫端
   * 據此重讀。可能重複通知；訂閱者拋錯不影響帳本與其他訂閱者。
   */
  onStateRebuilt(handler: () => void): Unsubscribe {
    this.#stateRebuiltHandlers.add(handler);
    return () => this.#stateRebuiltHandlers.delete(handler);
  }

  /** 訂閱 admission 佇列狀態，供介面顯示處理中、重試或失敗。 */
  onAdmissionActivity(handler: (activity: LedgerAdmissionActivity) => void): Unsubscribe {
    this.#admissionHandlers.add(handler);
    try {
      handler(this.#admissionActivity);
    } catch {
      // 狀態觀察者屬 UI 邊界；不得反向中斷帳本生命週期。
    }
    return () => this.#admissionHandlers.delete(handler);
  }

  /**
   * 等到未採納公告的背景重掃閒置：沒有進行中的一輪、也沒有排定下一輪時解決；呼叫時已閒置就立即解決。
   * 一輪結束後仍有未採納的公告而排定下一輪時不解決，等到之後某一輪結束而不再排、或帳本關閉。
   */
  whenAdoptionRescanIdle(): Promise<void> {
    if (!this.#adoptionRescanRunning && this.#adoptionRescanTimer === null)
      return Promise.resolve();
    return new Promise((resolve) => this.#adoptionRescanIdleWaiters.push(resolve));
  }

  /** 背景重掃已閒置：解決所有等待者。 */
  #notifyAdoptionRescanIdle(): void {
    for (const resolve of this.#adoptionRescanIdleWaiters.splice(0)) resolve();
  }

  /** 中止目前 admission 計算與提交工作，但保留可恢復的持久紀錄。 */
  cancelAdmissionWork(): Promise<void> {
    return this.#ports?.log.cancelAdmissionWork?.() ?? Promise.resolve();
  }

  /**
   * 目前的自動復原狀態，供介面顯示；組裝層提供了同步狀態時另帶 sync，失敗屬於要清空後重新同步的
   * 種類時另帶 resyncRequired。ingest recovery 與啟動掃描重試同時存在時回報前者；
   * attempts 是該階段已失敗並排定下一次重試的重建（啟動掃描為掃描）次數；進入 ingest failure 後
   * 立即執行的第一次 recovery 失敗也計入。有定稿公告待送出時另帶 pendingAnnouncement，與 phase
   * 互不遮蓋；清單為空時沒有這個欄位。onEvent 訂閱者拋出過例外時另帶 eventSubscriberFailures。
   */
  getRecoveryStatus(): LedgerRecoveryStatus {
    return this.#withSubscriberFailures(
      this.#withSyncStatus(this.#withPendingAnnouncement(this.#recoveryPhaseStatus())),
    );
  }

  /** onEvent 訂閱者拋出過例外時在狀態加上 eventSubscriberFailures。 */
  #withSubscriberFailures(status: LedgerRecoveryStatus): LedgerRecoveryStatus {
    const failures = this.#eventSubscriberFailures;
    if (failures === null) return status;
    return {
      ...status,
      eventSubscriberFailures: {
        count: failures.count,
        lastError: recoveryErrorSummary(failures.lastError),
      },
    };
  }

  /**
   * 唯讀查詢：已寫入 log、尚未被最新已採納檢查點涵蓋的自有條目數（log 的檢查點切面中，Orbit
   * identity 為本機的條目）。帳本沒有開啟、log 不提供這項查詢，或查詢失敗時回 null（無法確認）。
   */
  async countOwnUncoveredEntries(): Promise<number | null> {
    const count = this.#ports?.log.countOwnUncoveredEntries;
    if (count === undefined) return null;
    try {
      return await count.call(this.#ports!.log);
    } catch {
      return null;
    }
  }

  /**
   * 唯讀查詢：上一項的自有條目中，清空或重新啟動之後無法自動以同一事件重新送出的筆數（准入事件
   * 日誌沒有紀錄，或事件已低於推算的 fold 年齡下限；檢查點控制事件不計入）。帳本沒有開啟、log 不
   * 提供這項查詢，或查詢失敗時回 null（無法確認）。
   */
  async countOwnUnrebuildableEntries(): Promise<number | null> {
    const count = this.#ports?.log.countOwnUnrebuildableEntries;
    if (count === undefined) return null;
    try {
      return await count.call(this.#ports!.log);
    } catch {
      return null;
    }
  }

  /**
   * 唯讀查詢：本機寫入、還沒有結果的事件——准入事件日誌中待送出、提交中，或已提交而目前狀態還沒套用
   * 的事件。呼叫端據此判斷同一件事是否已經寫過一筆。log 沒有事件日誌時回空陣列；帳本沒有開啟或
   * 日誌讀取失敗時拋錯。
   */
  async unsettledOwnEvents(): Promise<readonly LedgerEvent[]> {
    const state = await this.getDerivedState();
    const { log } = this.#requirePorts();
    const values = (await log.unsettledOwnEvents?.(state.appliedEventKeys)) ?? [];
    return values.map(decodeLedgerEvent).filter((event): event is LedgerEvent => event !== null);
  }

  /**
   * 唯讀查詢：作品目前沒有紀錄，且時戳不晚於 latestTimestamp 的上傳事件都已低於單簽事件的年齡下限
   * （LEDGER-R-124）。下限取最近一次重建所依的檢查點狀態（沒有檢查點時為起始狀態）；年齡下限不倒退，
   * 所以這些事件之後也不會被套用。帳本沒有開啟、沒有重建過或在衝突隔離中時回 false。
   */
  isUgcUploadExpired(cid: CID, latestTimestamp: Timestamp): boolean {
    const basis = this.#coverageBasisCandidate?.basis;
    return (
      basis !== undefined &&
      !this.#state.ugc.ugcRecords.has(cid) &&
      latestTimestamp < appliedEventAgeFloor(basis.derivedAt, basis.appliedEventKeys)
    );
  }

  /** 自動復原的階段、次數與最近的錯誤；錯誤屬於要清空後重新同步的種類時另帶固定代碼。 */
  #recoveryPhaseStatus(): LedgerRecoveryStatus {
    const failure = this.#ingestFailure ?? this.#startupScanFailure;
    if (failure === null) return { phase: 'idle', attempts: 0, lastError: null };
    const resyncRequired = ledgerResyncRequiredCodeOf(failure);
    const localStorageFailure =
      failure instanceof LedgerCheckpointStateUnavailableError ? failure.localFailure : null;
    return {
      ...(this.#ingestFailure !== null
        ? { phase: 'ingest-recovery', attempts: this.#recoveryFailedAttempts }
        : { phase: 'checkpoint-scan-retry', attempts: this.#startupScanFailedAttempts }),
      lastError: recoveryErrorSummary(failure),
      ...(localStorageFailure === null ? {} : { localStorageFailure }),
      ...(resyncRequired === null ? {} : { resyncRequired }),
    };
  }

  /** 組裝層提供了同步狀態時放進 sync 欄位；提供者拋錯時當作沒有。 */
  #withSyncStatus(status: LedgerRecoveryStatus): LedgerRecoveryStatus {
    let sync: LedgerSyncStatus | undefined;
    try {
      sync = this.#ports?.syncStatus?.();
    } catch {
      sync = undefined;
    }
    return sync === undefined ? status : { ...status, sync };
  }

  /** 公告待送出清單非空時在狀態加上 pendingAnnouncement；最舊一筆就是目前要送（或卡住）的那一筆。 */
  #withPendingAnnouncement(status: LedgerRecoveryStatus): LedgerRecoveryStatus {
    const oldest = this.#announcementBacklog[0];
    if (oldest === undefined) return status;
    const last = this.#announcementLastError;
    return {
      ...status,
      pendingAnnouncement: {
        count: this.#announcementBacklog.length,
        oldestCheckpointCid: oldest,
        attempts: this.#announcementFailedAttempts,
        lastErrorCode: last?.code ?? null,
        lastError: last === null ? null : recoveryErrorSummary(last.error),
      },
    };
  }

  /** Close/disconnect 時發布一次 idle admission 快照。 */
  #publishIdleAdmission(): void {
    if (this.#admissionActivity.phase === 'idle') return;
    this.#admissionActivity = IDLE_ADMISSION_ACTIVITY;
    this.#notifyAdmission(IDLE_ADMISSION_ACTIVITY);
  }

  /** 隔離通知 admission observers，避免 UI 例外影響 ledger。 */
  #notifyAdmission(activity: LedgerAdmissionActivity): void {
    for (const handler of [...this.#admissionHandlers]) {
      try {
        handler(activity);
      } catch {
        // 單一 UI 觀察者故障不影響其他觀察者或帳本提交流程。
      }
    }
  }

  // ── 比賽記錄查詢（hot → cold lazy） ──

  /** 依 「matchId」 取得 Promise<MatchRecord | null>；沒有符合項目時回傳空值，且不修改來源資料。 */
  async getMatchRecord(matchId: string): Promise<MatchRecord | null> {
    await this.#awaitBusinessReady();
    const hot = this.#state.match.recentMatches.get(matchId);
    if (hot !== undefined) return hot;
    // hot miss → cold 由新到舊逐 partition 拉（quarter 鍵字典序＝時間序）
    const keys = [...this.#state.coldMatchPartitions.keys()].sort().reverse();
    for (const key of keys) {
      const found = await this.#getMatchFromPartitionReady(key, matchId);
      if (found !== null) return found;
    }
    return null;
  }

  /** 依 「key」 與 「matchId」 取得 Promise<MatchRecord | null>；沒有符合項目時回傳空值，且不修改來源資料。 */
  async getMatchFromPartition(key: ColdPartitionKey, matchId: string): Promise<MatchRecord | null> {
    await this.#awaitBusinessReady();
    return this.#getMatchFromPartitionReady(key, matchId);
  }

  /** 依 「key」 與 「matchId」 取得 Promise<MatchRecord | null>；沒有符合項目時回傳空值，且不修改來源資料。 */
  async #getMatchFromPartitionReady(
    key: ColdPartitionKey,
    matchId: string,
  ): Promise<MatchRecord | null> {
    const partition = await this.#getColdPartitionReady(key);
    return partition?.matchRecords.get(matchId) ?? null;
  }

  /** 依 「key」 取得 Promise<ColdMatchPartition | null>；沒有符合項目時回傳空值，且不修改來源資料。 */
  async #getColdPartitionReady(key: ColdPartitionKey): Promise<ColdMatchPartition | null> {
    const cid = this.#state.coldMatchPartitions.get(key);
    if (cid === undefined) return null;
    const bytes = await this.#requirePorts().blocks.get(
      cid,
      BLOCK_FETCH_TIMEOUT_MS,
      LEDGER_COLD_PARTITION_MAX_BYTES,
    );
    this.#assertBusinessReady();
    if (bytes === null) return null;
    return decodeColdPartition(bytes);
  }

  /** 依 「peerId」 與 「request」 取得 Promise<MatchHistoryPage>，且不修改來源資料。 */
  async getRecentMatchesForPlayer(
    peerId: PeerId,
    request: MatchHistoryPageRequest = {},
  ): Promise<MatchHistoryPage> {
    await this.#awaitBusinessReady();
    return collectMatchHistoryPage({
      peerId,
      hotRecords: this.#state.match.recentMatches,
      coldPartitionKeys: [...this.#state.coldMatchPartitions.keys()],
      loadPartition: (key) => this.#getColdPartitionReady(key),
      request,
    });
  }

  // ── 推導 ──

  /**
   * canon 純函數形：不動本機 cache。目標恰為本機檢查點鏈上某個檢查點的 heads 時回傳該檢查點自己的
   * 狀態；否則只支援最新檢查點之後的 frontier（尚無檢查點時為創世之後）。其餘目標、或塊／條目
   * 拉不齊（總超時 10s）回 null。空的 heads 集合是創世點：鏈上有 heads 為空的檢查點時回它的狀態，
   * 尚無檢查點時回創世狀態，與非空目標同一規則。
   */
  async deriveStateAt(logHeadCids: readonly CID[]): Promise<DerivedState | null> {
    const deadline = this.#now() + Protocol.ledger.DERIVE_STATE_TIMEOUT_MS;
    try {
      const canonical =
        logHeadCids.length === 0 ? [] : (canonicalizeLedgerHeadCids(logHeadCids) as CID[]);
      return await this.#withDeadline(this.#deriveStateAtInner(canonical), deadline);
    } catch {
      return null;
    }
  }

  /**
   * 從指定 log heads 推導一致狀態；歷史不足或無法驗證時回傳空值。已有檢查點時不從創世重放：
   * 最新檢查點之前的條目可被本機淘汰，求值結果不得取決於它們是否剛好還在。
   */
  async #deriveStateAtInner(logHeadCids: readonly CID[]): Promise<DerivedState | null> {
    const ports = this.#requirePorts();
    const now = this.#now();
    const latest = await ports.checkpoints.getLatest();
    if (latest === null) {
      // 目標 head 未知＝entriesBetween 拋出→外層 null；空目標＝創世點，沒有條目
      const entries =
        logHeadCids.length === 0 ? [] : await ports.log.entriesBetween([], logHeadCids);
      return (await this.#foldEntries(this.#genesisState(), entries, now)).state;
    }
    const matched = await this.#checkpointWithHeads(ports, latest.checkpoint, logHeadCids);
    if (matched !== null) return this.#loadCheckpointDerivedState(ports, matched);
    const bytes = await ports.blocks.get(
      latest.checkpoint.derived_state_cid,
      BLOCK_FETCH_TIMEOUT_MS,
      LEDGER_DERIVED_STATE_MAX_BYTES,
    );
    if (bytes === null) return null;
    // 目標不在最新檢查點之後（含 fork 邊界、兩個較舊檢查點之間）＝entriesBetween 拋出→外層 null
    const entries = await ports.log.entriesBetween(latest.checkpoint.log_head_cids, logHeadCids);
    return (await this.#foldEntries(decodeDerivedState(bytes), entries, now)).state;
  }

  /**
   * 由最新檢查點沿 previous_checkpoint_cid 往回找 head 集合與目標完全相同的檢查點（不限最新）。
   * logHeadCids 須已 canonical，與檢查點 log_head_cids 的排序相同，比對因此與順序無關。
   * 走訪筆數以 LEDGER_CHECKPOINT_HISTORY_MAX 為上限；鏈中斷、成環或達上限即停，回 null。
   */
  async #checkpointWithHeads(
    ports: LedgerPorts,
    latest: LedgerCheckpoint,
    logHeadCids: readonly CID[],
  ): Promise<LedgerCheckpoint | null> {
    const visited = new Set<CID>();
    let cursor: LedgerCheckpoint | null = latest;
    while (cursor !== null) {
      if (sameHeadSet(cursor.log_head_cids, logHeadCids)) return cursor;
      const previousCid: CID | null = cursor.previous_checkpoint_cid;
      if (
        previousCid === null ||
        visited.has(previousCid) ||
        visited.size + 1 >= LEDGER_CHECKPOINT_HISTORY_MAX
      )
        return null;
      visited.add(previousCid);
      cursor = await ports.checkpoints.load(previousCid);
    }
    return null;
  }

  /**
   * 載入檢查點自己的狀態塊：本機有就用本機的，沒有才由內容儲存向網路取；取不到、bytes 不是
   * canonical 編碼、或 CID 與檢查點記錄的不符都回 null。
   */
  async #loadCheckpointDerivedState(
    ports: LedgerPorts,
    checkpoint: LedgerCheckpoint,
  ): Promise<DerivedState | null> {
    const bytes = await ports.blocks.get(
      checkpoint.derived_state_cid,
      BLOCK_FETCH_TIMEOUT_MS,
      LEDGER_DERIVED_STATE_MAX_BYTES,
    );
    if (bytes === null) return null;
    const canonical = encodeDerivedState(decodeDerivedState(bytes));
    if (!sameBytes(bytes, canonical) || cidOfBytes(canonical) !== checkpoint.derived_state_cid)
      return null;
    return decodeDerivedState(canonical);
  }

  // ── 檢查點多簽協定（本代 authority＝previous checkpoint state；首代＝genesis） ──

  /**
   * 檢查點協定的共同閘門：帳本已開啟、啟動對帳完成、未隔離、沒有 ingest failure，且待定稿索引
   * 可用。回傳 null 表示通過；未開啟或索引尚未建立同樣歸為 ingest-failure（帳本狀態不可用）。
   */
  #checkpointGate(): CheckpointProtocolError | null {
    if (this.#ports === null)
      return new CheckpointProtocolError('ingest-failure', 'ledger 未 open');
    if (this.#checkpointReconciliationPending)
      return new CheckpointProtocolError(
        'reconciliation-pending',
        'checkpoint startup reconciliation 尚未完成',
      );
    if (this.#checkpointConflict)
      return new CheckpointProtocolError('conflict', 'checkpoint sibling conflict：帳本已隔離');
    if (this.#ingestFailure !== null)
      return new CheckpointProtocolError('ingest-failure', 'ledger ingest recovery 尚未完成');
    if (this.#checkpointVoting === null)
      return new CheckpointProtocolError('ingest-failure', '待定稿索引尚未建立');
    return null;
  }

  /** 等狀態佇列清空後再過一次閘門，回傳當下的索引；不通過時回傳錯誤。 */
  async #readyCheckpointVoting(): Promise<CheckpointVotingIndex | CheckpointProtocolError> {
    const before = this.#checkpointGate();
    if (before !== null) return before;
    await this.#queue;
    const after = this.#checkpointGate();
    if (after !== null) return after;
    const index = this.#checkpointVoting!;
    const latest = await this.#requirePorts().checkpoints.getLatest();
    if ((latest?.cid ?? null) !== index.anchor)
      return new CheckpointProtocolError('stale-previous', '待定稿索引的錨不是目前的最新檢查點');
    return index;
  }

  /**
   * 本節點對索引錨的投票約束：本機鎖定紀錄、索引中自己的票（扣除鎖定紀錄已釋放者），兩者的
   * 聯集為 bound；索引中未釋放的票有兩個以上本體時為 selfEquivocation。
   */
  async #myVoteState(
    index: CheckpointVotingIndex,
    voteLocks: CheckpointVoteLockStore | undefined,
  ): Promise<{
    readonly lock: CheckpointVoteLock | null;
    readonly bound: ReadonlySet<CID>;
    readonly selfEquivocation: boolean;
  }> {
    const me = this.#options.signer.getPeerId();
    const lock = voteLocks === undefined ? null : await voteLocks.get(me, index.anchor);
    const released = new Set(lock?.released ?? []);
    const indexVotes = (index.votesBySigner.get(me) ?? []).filter((cid) => !released.has(cid));
    const bound = new Set(indexVotes);
    if (lock !== null && !released.has(lock.checkpointCid)) bound.add(lock.checkpointCid);
    return { lock, bound, selfEquivocation: indexVotes.length > 1 };
  }

  /**
   * 投一票的固定順序：先寫本機鎖定（已鎖其他本體即回 locked），再簽本體，最後寫入提案或投票
   * 事件。回傳本節點的簽章。
   */
  async #lockSignAppend(
    voteLocks: CheckpointVoteLockStore,
    checkpoint: LedgerCheckpoint,
    checkpointCid: CID,
    append: (signature: Signature) => Promise<Result<string>>,
  ): Promise<Result<Signature>> {
    const ports = this.#requirePorts();
    const me = this.#options.signer.getPeerId();
    try {
      await voteLocks.lock(me, {
        previousCheckpointCid: checkpoint.previous_checkpoint_cid,
        checkpointCid,
        lockedAt: this.#now(),
      });
    } catch (cause) {
      if (cause instanceof CheckpointVoteLockConflictError)
        return err(
          new CheckpointProtocolError('locked', `本節點已鎖定 ${cause.existing.checkpointCid}`),
        );
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
    const signature = await this.#options.signer.sign(
      ledgerSigningDigest(ports.log.address, checkpoint),
    );
    const appended = await append(signature);
    return appended.ok ? ok(signature) : appended;
  }

  /**
   * 提案。本節點已鎖定時不投新票：表非空就回傳得票最多者（existing）。未鎖定時依票數降序、同票
   * CID 升序逐一以與 signCheckpoint 相同的覆核檢查表內本體，投給第一個通過者（existing）。沒有
   * 本體通過覆核（含表為空）時只有本輪指定提案者可提出新本體：先定 timestamp 與 round，以覆核
   * 相同的候選折疊成形（不設總期限），觸發條件不成立即不折疊；內容塊寫入並 pin 後依「寫鎖 →
   * 簽 → 寫入提案事件」投下提案者的一票。quorum 為 1 時以自己的簽章直接定稿。提案事件寫入失敗時
   * 鎖定不撤；已鎖定自己提出的本體而索引沒有保留它時，重送同一本體（#resendLockedProposal）。
   */
  async proposeCheckpoint(): Promise<Result<CheckpointProposeOutcome>> {
    const ready = await this.#readyCheckpointVoting();
    if (ready instanceof CheckpointProtocolError) return err(ready);
    const index = ready;
    const ports = this.#requirePorts();
    const voteLocks = ports.voteLocks;
    if (voteLocks === undefined)
      return err(new CheckpointProtocolError('lock-store-unavailable', '缺少投票鎖定紀錄'));
    const me = this.#options.signer.getPeerId();
    if (!index.signerSet.has(me))
      return err(new CheckpointProtocolError('not-signer', 'proposeCheckpoint：非治理 signer'));
    try {
      const mine = await this.#myVoteState(index, voteLocks);
      if (mine.selfEquivocation || mine.bound.size > 1)
        return err(
          new CheckpointProtocolError('self-equivocation', '本節點對同一 previous 投過兩個本體'),
        );

      let rejected: CheckpointProtocolErrorCode[] = [];
      if (mine.bound.size > 0) {
        const resent = await this.#resendLockedProposal(index, voteLocks, [...mine.bound][0]!);
        if (resent !== null) return resent;
        const target = checkpointVoteTarget(index);
        if (target !== null) return await this.#reportExisting(index, target);
      } else {
        const voted = await this.#voteForFirstReviewed(index, voteLocks);
        if ('outcome' in voted) return voted.outcome;
        rejected = voted.rejected;
      }

      const timestamp = this.#now();
      const round = checkpointRoundOf(timestamp, index.roundAnchor);
      if (
        round === null ||
        designatedCheckpointProposer({
          ledgerAddress: ports.log.address,
          previousCheckpointCid: index.anchor,
          signers: index.signers,
          round,
        }) !== me
      )
        return err(
          new CheckpointProtocolError(
            'not-designated',
            rejected.length === 0
              ? '本節點不是本輪指定提案者'
              : `表內沒有本體通過覆核（${rejected.join('、')}），且本節點不是本輪指定提案者`,
          ),
        );
      if (mine.bound.size > 0)
        return err(new CheckpointProtocolError('locked', '本節點已鎖定其他本體'));
      // 誠實提案者在同一錨只提出一個本體；釋放過自己的本體後也不得再提出新本體。
      if (index.firstProposalBySigner.has(me))
        return err(new CheckpointProtocolError('locked', '本節點已在此錨提出過本體'));
      const logHeads = (await ports.log.heads()) as CID[];
      const formingBody = {
        timestamp,
        log_head_cids: logHeads,
        previous_checkpoint_cid: index.anchor,
      };
      const candidate = await this.#deriveCheckpointCandidateState(formingBody);
      if (candidate.kind === 'unavailable')
        return err(
          new CheckpointProtocolError(
            'state-unavailable',
            'proposeCheckpoint：無法從完整 ledger frontier 推導狀態',
          ),
        );
      // log.heads() 是目前切面的極大元素，彼此不會有祖先關係；仍照覆核端的同一判定處理。
      if (candidate.kind === 'heads-not-antichain')
        return err(
          new CheckpointProtocolError(
            'invalid-checkpoint',
            'proposeCheckpoint：log heads 之間有祖先關係',
          ),
        );
      if (candidate.kind === 'not-triggered')
        return err(
          new CheckpointProtocolError('trigger-not-met', 'proposeCheckpoint：未達觸發條件'),
        );

      const built = await this.#buildCheckpointState(candidate.state, formingBody);
      if (!built.ok) return built;
      const nextSignerSet = new Set(built.value.state.economyConfig.governanceSigners);
      if (!canFinalizeSignerSet(nextSignerSet.size))
        return err(
          new CheckpointProtocolError(
            'invalid-checkpoint',
            'proposeCheckpoint：下一代 signer set 只允許 N=1 或 N>=3',
          ),
        );
      // 先以內容算出各塊的 CID、組出本體並檢查形狀；通過之後才寫入並 pin，被拒時不留下任何塊。
      const referenced = [
        encodeDerivedState(built.value.state),
        encodeSignerSet(index.signerSet),
        encodeSignerSet(nextSignerSet),
      ] as const;
      const [derivedStateCid, signerSetCid, nextSignerSetCid] = referenced.map(cidOfBytes) as [
        CID,
        CID,
        CID,
      ];
      const checkpoint: LedgerCheckpoint = {
        checkpoint_version: 1,
        timestamp,
        round,
        log_head_cids: logHeads,
        derived_state_cid: derivedStateCid,
        previous_checkpoint_cid: index.anchor,
        signer_set_cid: signerSetCid,
        signer_set_size: index.signers.length,
        quorum: index.quorum,
        proposer: me,
        next_signer_set_cid: nextSignerSetCid,
        authority_since: index.authoritySince,
      };
      if (!isCheckpointBodyShape(checkpoint))
        return err(
          new CheckpointProtocolError('invalid-checkpoint', 'proposeCheckpoint：本體 shape 無效'),
        );
      const checkpointCid = checkpointBodyCid(checkpoint);
      for (const block of built.value.coldBlocks) {
        await ports.blocks.putDagCbor(block.bytes);
        await ports.blocks.pin(block.cid);
      }
      for (const [position, bytes] of referenced.entries()) {
        const stored = await ports.blocks.putDagCbor(bytes);
        if (stored !== [derivedStateCid, signerSetCid, nextSignerSetCid][position])
          throw new Error('proposeCheckpoint：內容塊的 CID 與本體引用的不同');
        await ports.blocks.pin(stored);
      }
      // 本體先存成內容塊再寫鎖：提案事件寫入失敗或重啟後，鎖定紀錄的 CID 仍取得回同一本體重送。
      await ports.blocks.pin(await ports.blocks.putDagCbor(encodeCheckpointBody(checkpoint)));
      const signed = await this.#lockSignAppend(voteLocks, checkpoint, checkpointCid, (sig) =>
        this.#appendSigned<LedgerCheckpointProposalEvent>(
          { type: 'ledger-checkpoint-proposal', checkpoint, checkpointSignature: sig },
          CHECKPOINT_CONTROL_WRITE,
        ),
      );
      if (!signed.ok) return signed;
      const finalizedCid =
        index.quorum === 1
          ? await this.#finalizeOwnVote(checkpoint, checkpointCid, signed.value)
          : ok(null);
      if (!finalizedCid.ok) return finalizedCid;
      return ok({ checkpointCid, kind: 'proposed', voted: true, finalizedCid: finalizedCid.value });
    } catch (cause) {
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }

  /**
   * 本節點已鎖定、而待定稿索引沒有保留該本體：前次提案事件沒有寫進帳本（寫入失敗，或寫鎖之後
   * 中斷）。鎖定的本體是自己對目前錨提出的，就由內容塊取回同一本體，重簽（同一本體的簽章相同）並
   * 重寫提案事件；quorum 為 1 時接著定稿。索引已保留該本體、本體塊取不到、本體不是自己對此錨
   * 提出的、或本機保留範圍已有自己對同一本體寫出、事件簽章有效的提案事件（不重複寫，等索引收下），回 null 交回
   * 一般流程。不產生新本體，也不改鎖定紀錄。
   */
  async #resendLockedProposal(
    index: CheckpointVotingIndex,
    voteLocks: CheckpointVoteLockStore,
    lockedCid: CID,
  ): Promise<Result<CheckpointProposeOutcome> | null> {
    if (index.proposals.has(lockedCid)) return null;
    const ports = this.#requirePorts();
    let checkpoint: LedgerCheckpoint;
    try {
      const bytes = await ports.blocks.get(
        lockedCid,
        BLOCK_FETCH_TIMEOUT_MS,
        LEDGER_CHECKPOINT_MAX_BYTES,
      );
      if (bytes === null) return null;
      checkpoint = decodeCheckpointBlock(lockedCid, bytes);
    } catch {
      return null;
    }
    const me = this.#options.signer.getPeerId();
    if (checkpoint.proposer !== me || checkpoint.previous_checkpoint_cid !== index.anchor)
      return null;
    // 本機保留範圍已有自己對同一本體寫出的提案事件：不再重寫，等索引收下它。「自己寫出的」以
    // 事件簽章為準（與索引收錄提案時驗的是同一個簽章），只看署名不算。
    const ownSignature = this.#votingBaseVerifier(ports.log.address);
    for (const entry of await this.#retainedForControlLookup(ports)) {
      const event = decodeLedgerEvent(entry.value);
      if (event?.type !== 'ledger-checkpoint-proposal' || event.peerId !== me) continue;
      const proposed = (event as LedgerCheckpointProposalEvent).checkpoint;
      if (
        isCheckpointBodyShape(proposed) &&
        checkpointBodyCid(proposed) === lockedCid &&
        ownSignature(event)
      )
        return null;
    }
    const signed = await this.#lockSignAppend(voteLocks, checkpoint, lockedCid, (sig) =>
      this.#appendSigned<LedgerCheckpointProposalEvent>(
        { type: 'ledger-checkpoint-proposal', checkpoint, checkpointSignature: sig },
        CHECKPOINT_CONTROL_WRITE,
      ),
    );
    if (!signed.ok) return signed;
    const finalizedCid =
      index.quorum === 1
        ? await this.#finalizeOwnVote(checkpoint, lockedCid, signed.value)
        : ok(null);
    if (!finalizedCid.ok) return finalizedCid;
    return ok({
      checkpointCid: lockedCid,
      kind: 'proposed',
      voted: true,
      finalizedCid: finalizedCid.value,
    });
  }

  /**
   * existing 路徑（已鎖定）：不投新票，回傳表內得票最多者；quorum 為 1 且本節點已投它時直接定稿。
   */
  async #reportExisting(
    index: CheckpointVotingIndex,
    target: CID,
  ): Promise<Result<CheckpointProposeOutcome>> {
    const me = this.#options.signer.getPeerId();
    const candidate = index.candidates.get(target)!;
    const signature = candidate.votes.get(me)?.signature ?? null;
    let finalizedCid: CID | null = null;
    if (index.quorum === 1 && signature !== null) {
      const finalized = await this.#finalizeOwnVote(candidate.checkpoint, target, signature);
      if (!finalized.ok) return finalized;
      finalizedCid = finalized.value;
    }
    return ok({ checkpointCid: target, kind: 'existing', voted: false, finalizedCid });
  }

  /**
   * existing 路徑（未鎖定）：依票數降序、同票本體 CID 升序逐一覆核表內本體（跳過本節點已投過、
   * 即已人工釋放的本體），投給第一個通過者；quorum 為 1 時以自己的簽章直接定稿。覆核因本節點
   * 狀態（previous 已過期、不是 signer）失敗時直接回報；其餘失敗視為該本體不通過，回傳各本體的
   * 失敗碼供呼叫端改走新提案。
   */
  async #voteForFirstReviewed(
    index: CheckpointVotingIndex,
    voteLocks: CheckpointVoteLockStore,
  ): Promise<
    | { readonly outcome: Result<CheckpointProposeOutcome> }
    | { readonly rejected: CheckpointProtocolErrorCode[] }
  > {
    const me = this.#options.signer.getPeerId();
    const rejected: CheckpointProtocolErrorCode[] = [];
    for (const { checkpointCid } of checkpointCandidateTallies(index)) {
      const candidate = index.candidates.get(checkpointCid)!;
      if (candidate.votes.has(me)) continue;
      // 投票前與 signCheckpoint 相同地覆核：不替未重算過的本體背書。
      const reviewed = await this.#reviewCheckpoint(candidate.checkpoint);
      if (!reviewed.ok) {
        const code = reviewed.error instanceof CheckpointProtocolError ? reviewed.error.code : null;
        if (code === null || code === 'stale-previous' || code === 'not-signer')
          return { outcome: reviewed };
        rejected.push(code);
        continue;
      }
      const signed = await this.#lockSignAppend(
        voteLocks,
        candidate.checkpoint,
        checkpointCid,
        (sig) =>
          this.#appendSigned<LedgerCheckpointSignatureEvent>(
            { type: 'ledger-checkpoint-signature', checkpointCid, checkpointSignature: sig },
            CHECKPOINT_CONTROL_WRITE,
          ),
      );
      if (!signed.ok) return { outcome: signed };
      this.#reviewedCheckpointBlocks = reviewed.value;
      let finalizedCid: CID | null = null;
      if (index.quorum === 1) {
        const finalized = await this.#finalizeOwnVote(
          candidate.checkpoint,
          checkpointCid,
          signed.value,
        );
        if (!finalized.ok) return { outcome: finalized };
        finalizedCid = finalized.value;
      }
      return { outcome: ok({ checkpointCid, kind: 'existing', voted: true, finalizedCid }) };
    }
    return { rejected };
  }

  /** quorum 為 1：以本節點自己的簽章組成憑證並定稿。 */
  async #finalizeOwnVote(
    checkpoint: LedgerCheckpoint,
    checkpointCid: CID,
    signature: Signature,
  ): Promise<Result<CID>> {
    const me = this.#options.signer.getPeerId();
    return this.#serializeCheckpoint(() =>
      this.#finalizeFromSignatures(checkpoint, checkpointCid, [{ signer: me, sig: signature }]),
    );
  }

  /**
   * 覆核並投票。順序：閘門 → 索引取候選本體 → 鎖定與自身重複簽署檢查 → 便宜檢查（形狀、previous
   * 為目前 latest、authority 與 signer set、authority_since、成員、輪次與指定提案者、timestamp 上限、
   * 與前一檢查點的最小間隔）→ 重算比對 derived_state_cid、next_signer_set_cid 與條目數觸發 →
   * 寫鎖 → 簽 → 寫入投票事件。
   */
  async signCheckpoint(checkpointCid: CID): Promise<Result<CheckpointSignOutcome>> {
    const ready = await this.#readyCheckpointVoting();
    if (ready instanceof CheckpointProtocolError) return err(ready);
    const index = ready;
    const ports = this.#requirePorts();
    const voteLocks = ports.voteLocks;
    if (voteLocks === undefined)
      return err(new CheckpointProtocolError('lock-store-unavailable', '缺少投票鎖定紀錄'));
    const candidate = index.candidates.get(checkpointCid);
    if (candidate === undefined)
      return err(
        new CheckpointProtocolError(
          'unknown-checkpoint',
          'signCheckpoint：本體不是待定稿索引的候選',
        ),
      );
    const me = this.#options.signer.getPeerId();
    if (!index.signerSet.has(me))
      return err(new CheckpointProtocolError('not-signer', 'signCheckpoint：非治理 signer'));
    try {
      const mine = await this.#myVoteState(index, voteLocks);
      // 自身重複簽署優先於 already-signed：同一金鑰的另一個實例投過此本體時，也要回報重複簽署。
      if (mine.selfEquivocation || mine.bound.size > 1)
        return err(
          new CheckpointProtocolError('self-equivocation', '本節點對同一 previous 投過兩個本體'),
        );
      if (candidate.votes.has(me)) return ok({ checkpointCid, kind: 'already-signed' });
      if (mine.bound.size === 1 && !mine.bound.has(checkpointCid))
        return err(new CheckpointProtocolError('locked', '本節點已鎖定其他本體'));
      const reviewed = await this.#reviewCheckpoint(candidate.checkpoint);
      if (!reviewed.ok) return reviewed;
      const signed = await this.#lockSignAppend(
        voteLocks,
        candidate.checkpoint,
        checkpointCid,
        (sig) =>
          this.#appendSigned<LedgerCheckpointSignatureEvent>(
            { type: 'ledger-checkpoint-signature', checkpointCid, checkpointSignature: sig },
            CHECKPOINT_CONTROL_WRITE,
          ),
      );
      if (!signed.ok) return signed;
      this.#reviewedCheckpointBlocks = reviewed.value;
      return ok({ checkpointCid, kind: 'signed' });
    } catch (cause) {
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }

  /**
   * 覆核本體：便宜且決定性的檢查全部通過才重算，重算結果與本體逐位比對。回傳重算出的內容塊
   * （新成形的 cold 塊、狀態塊與下一代 signer set 塊），供本節點之後定稿時寫入。
   */
  async #reviewCheckpoint(
    checkpoint: LedgerCheckpoint,
  ): Promise<Result<{ readonly derivedStateCid: CID; readonly blocks: readonly Uint8Array[] }>> {
    const ports = this.#requirePorts();
    const invalid = (message: string) =>
      err(new CheckpointProtocolError('invalid-checkpoint', `signCheckpoint：${message}`));
    if (!isCheckpointBodyShape(checkpoint)) return invalid('提案 shape 無效');
    const latest = await ports.checkpoints.getLatest();
    if (checkpoint.previous_checkpoint_cid !== (latest?.cid ?? null))
      return err(
        new CheckpointProtocolError('stale-previous', 'signCheckpoint：previous checkpoint 已過期'),
      );
    const authorityState = await this.#checkpointAuthorityState(checkpoint.previous_checkpoint_cid);
    if (authorityState === null)
      return err(
        new CheckpointProtocolError(
          'state-unavailable',
          'signCheckpoint：前一 checkpoint 治理狀態不可得',
        ),
      );
    const signerSet = this.#authorizedSignerSet(authorityState);
    if (!signerSet.has(checkpoint.proposer)) return invalid('提案者不在治理 signer set');
    if (
      checkpoint.signer_set_size !== signerSet.size ||
      checkpoint.quorum !== checkpointQuorum(signerSet.size) ||
      cidOfBytes(encodeSignerSet(signerSet)) !== checkpoint.signer_set_cid
    )
      return invalid('signer set／quorum 與前一 checkpoint 治理不符');
    if (checkpoint.authority_since !== authoritySinceAfter(latest))
      return invalid('authority_since 與由前一 checkpoint 推出的值不符');
    if (!signerSet.has(this.#options.signer.getPeerId()))
      return err(new CheckpointProtocolError('not-signer', 'signCheckpoint：非治理 signer'));
    const round = checkpointRoundOf(
      checkpoint.timestamp,
      checkpointRoundAnchor({
        previousCheckpoint: latest?.checkpoint ?? null,
        authorityDerivedAt: authorityState.derivedAt,
      }),
    );
    if (round !== checkpoint.round) return invalid('round 與 timestamp 不符');
    if (
      designatedCheckpointProposer({
        ledgerAddress: ports.log.address,
        previousCheckpointCid: checkpoint.previous_checkpoint_cid,
        signers: signerSet,
        round,
      }) !== checkpoint.proposer
    )
      return err(
        new CheckpointProtocolError('not-designated', 'signCheckpoint：提案者不是該輪指定提案者'),
      );
    if (checkpoint.timestamp > this.#now() + TOLERANCE_MS)
      return invalid('timestamp 晚於本機時鐘容許範圍');
    if (
      latest !== null &&
      checkpoint.timestamp - latest.checkpoint.timestamp <
        Protocol.ledger.LEDGER_CHECKPOINT_MIN_INTERVAL_MINUTES * 60_000
    )
      return err(
        new CheckpointProtocolError('trigger-not-met', 'signCheckpoint：未達觸發條件（最小間隔）'),
      );
    // 便宜且決定性的檢查全部通過後才重算。
    const candidate = await this.#deriveCheckpointCandidateState(checkpoint);
    if (candidate.kind === 'unavailable')
      return err(
        new CheckpointProtocolError('state-unavailable', 'signCheckpoint：無法重算 derived state'),
      );
    if (candidate.kind === 'heads-not-antichain') return invalid('log heads 之間有祖先關係');
    if (candidate.kind === 'not-triggered')
      return err(
        new CheckpointProtocolError('trigger-not-met', 'signCheckpoint：未達觸發條件（節流拒簽）'),
      );
    const rebuilt = await this.#buildCheckpointState(candidate.state, checkpoint);
    if (!rebuilt.ok) return rebuilt;
    const rebuiltStateBytes = encodeDerivedState(rebuilt.value.state);
    if (cidOfBytes(rebuiltStateBytes) !== checkpoint.derived_state_cid)
      return err(
        new CheckpointProtocolError('recompute-mismatch', 'signCheckpoint：derived state 重算不符'),
      );
    const nextSignerSet = new Set(rebuilt.value.state.economyConfig.governanceSigners);
    const nextSignerSetBytes = encodeSignerSet(nextSignerSet);
    if (
      !canFinalizeSignerSet(nextSignerSet.size) ||
      cidOfBytes(nextSignerSetBytes) !== checkpoint.next_signer_set_cid
    )
      return err(
        new CheckpointProtocolError(
          'recompute-mismatch',
          'signCheckpoint：下一代 signer set 不符或不合法',
        ),
      );
    return ok({
      derivedStateCid: checkpoint.derived_state_cid,
      blocks: [
        ...rebuilt.value.coldBlocks.map((block) => block.bytes),
        rebuiltStateBytes,
        nextSignerSetBytes,
      ],
    });
  }

  /**
   * 定稿：在檢查點序列化鎖內從索引取候選本體與票，組成依 signer 升冪的憑證並裁成 quorum 份，交給
   * #finalizeWithCertificate。本體已是 latest 時冪等成功。
   */
  async finalizeCheckpoint(checkpointCid: CID): Promise<Result<CID>> {
    // 不比對索引錨：本體可能已由同一儲存上的其他 runtime 寫成 latest，此時仍要完成本機收尾。
    const before = this.#checkpointGate();
    if (before !== null) return err(before);
    await this.#queue;
    return this.#serializeCheckpoint(async () => {
      try {
        const ports = this.#requirePorts();
        const latest = await ports.checkpoints.getLatest();
        if (latest?.cid === checkpointCid)
          return await this.#completeCommittedCheckpoint(ports, checkpointCid);
        const gate = this.#checkpointGate();
        if (gate !== null) return err(gate);
        const candidate = this.#checkpointVoting!.candidates.get(checkpointCid);
        if (candidate === undefined)
          return err(
            new CheckpointProtocolError(
              'unknown-checkpoint',
              'finalizeCheckpoint：本體不是待定稿索引的候選',
            ),
          );
        const signatures = [...candidate.votes].map(([signer, vote]) => ({
          signer,
          sig: vote.signature,
        }));
        return await this.#finalizeFromSignatures(candidate.checkpoint, checkpointCid, signatures);
      } catch (cause) {
        return err(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  /**
   * 在序列化鎖內以給定簽章定稿：previous 必須是目前 latest、signer set 錨定前一檢查點治理，
   * 簽章依 signer 排序後整份驗證且至少 quorum 份，通過後裁成 quorum 份交給 #finalizeWithCertificate。
   */
  async #finalizeFromSignatures(
    checkpoint: LedgerCheckpoint,
    checkpointCid: CID,
    signatures: readonly SignerSignature[],
  ): Promise<Result<CID>> {
    const ports = this.#requirePorts();
    if (this.#checkpointConflict)
      return err(
        new CheckpointProtocolError(
          'conflict',
          'finalizeCheckpoint：checkpoint sibling conflict 已隔離',
        ),
      );
    const latest = await ports.checkpoints.getLatest();
    if (latest?.cid === checkpointCid)
      return this.#completeCommittedCheckpoint(ports, checkpointCid);
    if (checkpoint.previous_checkpoint_cid !== (latest?.cid ?? null))
      return err(
        new CheckpointProtocolError(
          'stale-previous',
          'finalizeCheckpoint：previous checkpoint 已過期',
        ),
      );
    const authorityState = await this.#checkpointAuthorityState(checkpoint.previous_checkpoint_cid);
    if (authorityState === null)
      return err(
        new CheckpointProtocolError(
          'state-unavailable',
          'finalizeCheckpoint：前一 checkpoint 治理狀態不可得',
        ),
      );
    const signerSet = this.#authorizedSignerSet(authorityState);
    const ordered = signatures
      .filter(({ signer }) => signerSet.has(signer))
      .sort((left, right) =>
        left.signer < right.signer ? -1 : left.signer > right.signer ? 1 : 0,
      );
    if (ordered.length < checkpoint.quorum)
      return err(
        new CheckpointProtocolError('below-quorum', 'finalizeCheckpoint：簽章數未達 quorum'),
      );
    if (!verifyCheckpointCertificate(checkpoint, ordered, signerSet, ports.log.address))
      return err(
        new CheckpointProtocolError('invalid-checkpoint', 'finalizeCheckpoint：本體或簽章無效'),
      );
    const certificate = trimCheckpointCertificate(
      { checkpoint_cid: checkpointCid, signatures: ordered },
      checkpoint.quorum,
    );
    return this.#finalizeWithCertificate(checkpoint, certificate, signerSet);
  }

  /**
   * 本體已是 latest：前次定稿或採納在 pointer 之後中斷時重做邊界推進並完成 journal，接著送一輪仍在
   * 待送出清單的定稿公告；索引仍錨在舊檢查點時重建。之後冪等回傳成功。
   */
  async #completeCommittedCheckpoint(ports: LedgerPorts, checkpointCid: CID): Promise<Result<CID>> {
    const pending = await ports.checkpoints.getPendingBoundaryAdvance();
    if (pending?.cid === checkpointCid) await this.#completeBoundaryAdvanceJournal(ports, pending);
    await this.#sendPendingAnnouncements(ports);
    if (this.#checkpointVoting?.anchor !== checkpointCid)
      await this.#rebuildAfterCheckpointCommit(ports);
    return ok(checkpointCid);
  }

  /** 推進紀錄指向的本體已是 latest：把 log 的邊界推進到它的 heads 並完成紀錄。 */
  async #completeBoundaryAdvanceJournal(
    ports: LedgerPorts,
    journal: { readonly cid: CID; readonly checkpoint: LedgerCheckpoint },
  ): Promise<void> {
    await ports.log.advanceCheckpointBoundary?.(journal.checkpoint.log_head_cids);
    this.#checkpointRevision = await ports.checkpoints.completeBoundaryAdvance(
      journal.cid,
      this.#checkpointRevision,
    );
  }

  /** 待定稿索引的檢視：本體與票、可定稿本體、本機鎖定、重複簽署者與卡死狀態。 */
  async getPendingCheckpoints(): Promise<Result<PendingCheckpointView>> {
    const ready = await this.#readyCheckpointVoting();
    if (ready instanceof CheckpointProtocolError) return err(ready);
    try {
      const mine = await this.#myVoteState(ready, this.#requirePorts().voteLocks);
      return ok(
        pendingCheckpointView(ready, {
          myLock: mine.lock,
          selfEquivocation: mine.selfEquivocation,
        }),
      );
    } catch (cause) {
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }

  /** 本機時鐘所在的輪次、指定提案者、輪次起訖與觸發條件（條目數與位元組數以 DAG 走訪計）。 */
  async getCheckpointRound(): Promise<Result<CheckpointRoundInfo>> {
    const ready = await this.#readyCheckpointVoting();
    if (ready instanceof CheckpointProtocolError) return err(ready);
    const index = ready;
    try {
      const ports = this.#requirePorts();
      const now = this.#now();
      const latest = await ports.checkpoints.getLatest();
      const heads = await ports.log.heads();
      const entries =
        heads.length === 0
          ? []
          : await ports.log.entriesBetween(latest?.checkpoint.log_head_cids ?? [], heads);
      const entryCount = entries.length;
      const entryBytes = await ports.log.entriesByteLength(entries.map(({ hash }) => hash));
      const reason = checkpointTriggerSatisfied({
        previousTimestamp: latest?.checkpoint.timestamp ?? null,
        timestamp: now,
        entryCount,
        entryBytes,
      });
      const round = checkpointRoundOf(now, index.roundAnchor);
      const roundStartsAt =
        round === null
          ? null
          : index.roundAnchor + round * Protocol.ledger.CHECKPOINT_ROUND_TIMEOUT_MS;
      return ok({
        previousCheckpointCid: index.anchor,
        round,
        proposer:
          round === null || index.signers.length === 0
            ? null
            : designatedCheckpointProposer({
                ledgerAddress: ports.log.address,
                previousCheckpointCid: index.anchor,
                signers: index.signers,
                round,
              }),
        roundStartsAt,
        roundEndsAt:
          roundStartsAt === null
            ? null
            : roundStartsAt + Protocol.ledger.CHECKPOINT_ROUND_TIMEOUT_MS,
        trigger: { satisfied: reason !== null, reason, entryCount, entryBytes },
      });
    } catch (cause) {
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }

  /**
   * 人工釋放投票鎖定（受控的重複簽署）。條件：previous 為目前錨、索引判定卡死且已持續
   * CHECKPOINT_LOCK_RELEASE_MIN_STALL_HOURS、from 是本節點目前唯一的鎖定、本節點對此 previous
   * 尚未釋放過、to 是全網一致的投票對象（得票最多、同票取本體 CID 較小者）且 from 不是它、
   * 確認字串逐字相符。成功只把 from 記為已釋放（本機鎖定
   * 紀錄），之後由 signCheckpoint(to) 改投。
   */
  async releaseCheckpointVoteLock(request: CheckpointVoteLockReleaseInput): Promise<Result<void>> {
    const ready = await this.#readyCheckpointVoting();
    if (ready instanceof CheckpointProtocolError) return err(ready);
    const index = ready;
    const voteLocks = this.#requirePorts().voteLocks;
    if (voteLocks === undefined)
      return err(new CheckpointProtocolError('lock-store-unavailable', '缺少投票鎖定紀錄'));
    const notAllowed = (message: string) =>
      err(new CheckpointProtocolError('release-not-allowed', message));
    try {
      if (request.previousCheckpointCid !== index.anchor)
        return err(new CheckpointProtocolError('stale-previous', 'previous 不是目前的錨'));
      const status = checkpointVotingStatus(index);
      if (!status.stalled) return err(new CheckpointProtocolError('not-stalled', '投票未卡死'));
      if (!checkpointLockReleaseStallElapsed({ stallSince: status.stallSince, now: this.#now() }))
        return err(new CheckpointProtocolError('stall-too-short', '卡死持續時間未達下限'));
      const me = this.#options.signer.getPeerId();
      const mine = await this.#myVoteState(index, voteLocks);
      if (
        mine.selfEquivocation ||
        mine.bound.size !== 1 ||
        !mine.bound.has(request.fromCheckpointCid)
      )
        return notAllowed('from 不是本節點目前唯一的鎖定');
      if ((mine.lock?.released.length ?? 0) > 0)
        return notAllowed('本節點對此 previous 已釋放過一次');
      // 只有綁在投票對象以外本體的簽署者能改投，且只能改投投票對象：各節點的投票對象一致，
      // 改投因此只會往同一個本體集中。
      const target = checkpointVoteTarget(index);
      if (target === request.fromCheckpointCid) return notAllowed('from 已是全網一致的投票對象');
      if (target !== request.toCheckpointCid) return notAllowed('to 不是全網一致的投票對象');
      if (request.confirmation !== checkpointLockReleaseConfirmation(request))
        return err(new CheckpointProtocolError('confirmation-mismatch', '確認字串不符'));
      if (mine.lock === null)
        await voteLocks.lock(me, {
          previousCheckpointCid: index.anchor,
          checkpointCid: request.fromCheckpointCid,
          lockedAt: this.#now(),
        });
      await voteLocks.release(me, {
        previousCheckpointCid: index.anchor,
        checkpointCid: request.fromCheckpointCid,
      });
      return ok(undefined);
    } catch (cause) {
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }

  /** 本機保存的檢查點憑證（第一份驗證通過、裁成 quorum 份）；沒有則為 null。 */
  getCheckpointCertificate(checkpointCid: CID): Promise<LedgerCheckpointCertificate | null> {
    return this.#requirePorts().checkpoints.loadCertificate(checkpointCid);
  }

  /** 訂閱待定稿索引的改變（保留提案、收票、升格、整體重建）；回傳取消函式。 */
  onCheckpointVotingChange(handler: (change: CheckpointVotingChange) => void): Unsubscribe {
    this.#votingHandlers.add(handler);
    return () => this.#votingHandlers.delete(handler);
  }

  /** 通知索引訂閱者；單一訂閱者的例外不影響帳本。 */
  #notifyCheckpointVoting(change: CheckpointVotingChange): void {
    for (const handler of [...this.#votingHandlers]) {
      try {
        handler(change);
      } catch {
        // 訂閱者屬簽署工具邊界；不得反向中斷帳本。
      }
    }
  }

  /**
   * 啟動掃描穩定後對齊本機鎖定紀錄：索引中本節點對目前錨只有一票、本機沒有鎖定時補寫鎖定；
   * 之後刪除其他 previous 的鎖定。鎖定紀錄缺少或失敗時不影響帳本。
   */
  async #reconcileVoteLocks(ports: LedgerPorts): Promise<void> {
    const voteLocks = ports.voteLocks;
    const index = this.#checkpointVoting;
    if (voteLocks === undefined || index === null || this.#ports !== ports) return;
    const me = this.#options.signer.getPeerId();
    const lock = await voteLocks.get(me, index.anchor);
    const voted = index.votesBySigner.get(me) ?? [];
    if (lock === null && voted.length === 1) {
      const at = index.proposals.get(voted[0]!)?.votes.get(me)?.at ?? this.#now();
      await voteLocks.lock(me, {
        previousCheckpointCid: index.anchor,
        checkpointCid: voted[0]!,
        lockedAt: at,
      });
    }
    await voteLocks.prune(me, index.anchor);
  }

  /**
   * 以已驗證、已裁剪的憑證完成本機定稿。順序：邊界的唯讀驗證 → 本體、signer set 與覆核過的內容塊
   * 寫入並 pin，本體與憑證存入檢查點庫（憑證已存時保留第一份），憑證 bytes 另以塊 CID 寫入並
   * pin → 邊界推進紀錄連同公告待送出一次寫入 → latest → 邊界 commit → 完成推進紀錄 → 寫公告並
   * 清除待送出 → 重建。推進紀錄寫入之前失敗不留下 control 變更；推進紀錄（連同公告待送出）寫入
   * 之後、latest 寫入失敗時，這兩筆已寫入並留著，latest 不變。公告寫入失敗不改變定稿結果，待送出
   * 紀錄留著。
   */
  async #finalizeWithCertificate(
    checkpoint: LedgerCheckpoint,
    certificate: LedgerCheckpointCertificate,
    signerSet: ReadonlySet<PeerId>,
  ): Promise<Result<CID>> {
    const ports = this.#requirePorts();
    const encodedBytes = encodeCheckpointBody(checkpoint);
    const candidateCid = certificate.checkpoint_cid;
    const latest = await ports.checkpoints.getLatest();
    if (checkpoint.previous_checkpoint_cid !== (latest?.cid ?? null))
      return err(new Error('finalizeCheckpoint：previous checkpoint 已過期'));
    if (checkpoint.log_head_cids.length > 0) {
      try {
        await ports.log.entriesBetween(
          latest?.checkpoint.log_head_cids ?? [],
          checkpoint.log_head_cids,
        );
      } catch {
        return err(new Error('finalizeCheckpoint：log head 不在目前已驗鏈上'));
      }
    }
    let preparedBoundary: { commit(): void; rollback(): void } | undefined;
    try {
      // 邊界先做唯讀驗證：檢查點 heads 不能成為本機邊界時，在任何持久變更之前就失敗。
      preparedBoundary = await ports.log.prepareCheckpointBoundary?.(checkpoint.log_head_cids);
      const cid = await ports.blocks.putDagCbor(encodedBytes);
      if (cid !== candidateCid) throw new Error('finalizeCheckpoint：content store CID 不一致');
      await ports.blocks.pin(cid);
      await this.#storeFinalizedCheckpointBlocks(ports, checkpoint, signerSet);
      await ports.checkpoints.save(cid, checkpoint);
      await ports.checkpoints.saveCertificate(cid, certificate);
      const stored = (await ports.checkpoints.loadCertificate(cid)) ?? certificate;
      await ports.blocks.pin(await ports.blocks.putDagCbor(encodeCheckpointCertificate(stored)));
      // crash-safe 順序：redo journal（連同公告待送出）→ durable pointer → boundary/eviction →
      // journal complete。pointer 前絕不授予 coverage；pointer 後 crash 最多多留舊資料，重啟可安全
      // redo，公告由待送出清單補送。
      this.#checkpointRevision = await ports.checkpoints.beginBoundaryAdvance(
        cid,
        this.#checkpointRevision,
        { announce: true },
      );
      this.#checkpointRevision = await ports.checkpoints.setLatest(cid, this.#checkpointRevision);
      // 定稿的狀態同樣由本機以前一代狀態加條目算出：節點不再只憑簽章鏈信任 latest 的狀態。
      if (this.#checkpointAdoptionMode === 'full-refold') await this.#clearSyncMarker(ports);
      preparedBoundary?.commit();
      this.#checkpointRevision = await ports.checkpoints.completeBoundaryAdvance(
        cid,
        this.#checkpointRevision,
      );
    } catch (cause) {
      preparedBoundary?.rollback();
      if (cause instanceof CheckpointAnnouncementBacklogError)
        this.#announcementLastError = { code: 'announcement-backlog-full', error: cause };
      // 推進紀錄連同公告待送出可能已寫入（之後的步驟才失敗）：清單非空就確保有一輪重送在排程中。
      await this.#refreshAnnouncementBacklog(ports);
      if (this.#announcementBacklog.length > 0) this.#ensureAnnouncementResend(ports);
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
    // 邊界已推進，切面縮到檢查點 heads 與其後的條目；公告在這之後才寫入。
    await this.#sendPendingAnnouncements(ports);
    // commit 已完成，定稿結果不因重建失敗改變；失敗時進入 ingest failure 並依退避重試。
    await this.#rebuildAfterCheckpointCommit(ports);
    if (this.#reviewedCheckpointBlocks?.derivedStateCid === checkpoint.derived_state_cid)
      this.#reviewedCheckpointBlocks = null;
    return ok(candidateCid);
  }

  /**
   * 送出一輪：依待送出清單由舊到新寫出定稿公告，寫入成功，或本機保留範圍已有同一本體、憑證有效
   * 的公告（#deliveredAnnouncements），即清除該筆紀錄。寫入成功而清除紀錄失敗時，同一執行期之後
   * 各輪只重試清除、不再寫一則。送出前，推進紀錄若指向 latest 而尚未完成
   * （定稿在 latest 寫入之後失敗、邊界已 rollback），先補做邊界推進、完成紀錄，並在索引仍錨在
   * 舊檢查點時重建；補做失敗時這一輪記為失敗。公告是控制事件，不讀業務狀態：ingest failure 與
   * 啟動對帳期間照送，只在衝突隔離期間不送也不補做（清單保留；進入隔離時原因已記為
   * conflict-quarantine，不計入失敗次數）。其他節點要先採納前一代才能採納
   * 下一代，所以某一筆送不出時就停下，其後的也不送；該輪記為失敗並依退避表排下一輪，原因由對外
   * 狀態回報。整份清單送完即把失敗次數歸零。帳本關閉或換代時在兩筆之間停下。不拋出。呼叫端須在
   * 檢查點序列化鎖內。
   */
  async #sendPendingAnnouncements(ports: LedgerPorts): Promise<void> {
    const epoch = this.#announcementEpoch;
    const current = (): boolean => this.#announcementEpoch === epoch && this.#ports === ports;
    let failure: {
      readonly code: LedgerPendingAnnouncementErrorCode;
      readonly error: Error;
    } | null = null;
    try {
      let remaining = await ports.checkpoints.getPendingAnnouncements();
      if (!current()) return;
      this.#announcementBacklog = remaining;
      const written = this.#announcementsWritten;
      for (const cid of written) if (!remaining.includes(cid)) written.delete(cid);
      if (this.#checkpointConflict) return;
      if (remaining.length === 0) {
        this.#announcementVerdicts.clear();
        this.#resetAnnouncementRetries();
        return;
      }
      // 定稿在 latest 寫入之後失敗時，邊界已 rollback、推進紀錄還指向 latest：公告送出前先補做。
      // 補做失敗即這一輪失敗，依退避再試。
      const journal = await ports.checkpoints.getPendingBoundaryAdvance();
      if (journal !== null && (await ports.checkpoints.getLatest())?.cid === journal.cid) {
        if (!current()) return;
        await this.#completeBoundaryAdvanceJournal(ports, journal);
        if (!current()) return;
        if (this.#checkpointVoting?.anchor !== journal.cid)
          await this.#rebuildAfterCheckpointCommit(ports);
        if (!current()) return;
      }
      const announced = await this.#deliveredAnnouncements(
        ports,
        remaining.filter((cid) => !written.has(cid)),
        current,
      );
      if (!current()) return;
      for (const cid of remaining) {
        if (!current()) return;
        if (!announced.has(cid) && !written.has(cid)) {
          const certificate = await ports.checkpoints.loadCertificate(cid);
          if (certificate === null) {
            failure = {
              code: 'certificate-unavailable',
              error: new Error('checkpoint certificate is not available locally'),
            };
            break;
          }
          try {
            await ports.log.add(
              {
                type: 'ledger-checkpoint-certificate',
                timestamp: this.#now(),
                peerId: this.#options.signer.getPeerId(),
                signature: new Uint8Array(0) as Signature,
                checkpointCid: cid,
                signatures: certificate.signatures,
              },
              CHECKPOINT_CONTROL_WRITE,
            );
          } catch (cause) {
            failure = {
              code: ledgerCutCapacityErrorOf(cause) === null ? 'send-failed' : LEDGER_CUT_FULL,
              error: cause instanceof Error ? cause : new Error(String(cause)),
            };
            break;
          }
          // 寫入成功而清除紀錄失敗時，之後各輪只重試清除，不再寫一則。
          if (current()) written.add(cid);
        }
        this.#checkpointRevision = await ports.checkpoints.completeAnnouncement(
          cid,
          this.#checkpointRevision,
        );
        written.delete(cid);
        remaining = remaining.filter((pending) => pending !== cid);
        if (current()) this.#announcementBacklog = remaining;
      }
      if (current() && remaining.length === 0) this.#announcementVerdicts.clear();
    } catch (cause) {
      failure = {
        code: 'send-failed',
        error: cause instanceof Error ? cause : new Error(String(cause)),
      };
    }
    if (!current()) return;
    if (failure === null) this.#resetAnnouncementRetries();
    else this.#noteAnnouncementFailure(ports, failure.code, failure.error);
  }

  /**
   * 待送出的本體之中，本機保留範圍已有可供其他節點採納的公告者。判定與採納端對公告的檢查一致：
   * 時戳不早於本體、簽章以本體前一代的 signer set 整份驗過且至少 quorum 份
   * （不要求與本機保存的憑證是同一組簽章）。本體或前一代的治理狀態在本機讀不到時無從驗證，
   * 一律不算，由呼叫端照常寫出自己的公告；重複的公告在採納時冪等。
   *
   * 驗證結果以條目為單位記住，同一條目不重驗。一輪之內新驗的簽章份數有上限
   * （ANNOUNCEMENT_VERIFY_SIGNATURES_PER_ROUND）：額度用完後還沒驗過的公告這一輪不算，留待之後
   * 各輪依保留範圍的順序接續；已記住結果的條目不受額度限制。無從驗證的條目不記、不佔額度。
   * 形狀不合（採納佇列也不收）的公告記為無效，佔一份額度。
   */
  async #deliveredAnnouncements(
    ports: LedgerPorts,
    pending: readonly CID[],
    current: () => boolean,
  ): Promise<ReadonlySet<CID>> {
    const wanted = new Set(pending);
    const delivered = new Set<CID>();
    const verdicts = this.#announcementVerdicts;
    const inRange = new Set<string>();
    let budget = ANNOUNCEMENT_VERIFY_SIGNATURES_PER_ROUND;
    const contexts = new Map<
      CID,
      { checkpoint: LedgerCheckpoint; signerSet: ReadonlySet<PeerId> } | null
    >();
    for (const entry of await this.#retainedForControlLookup(ports)) {
      const event = decodeLedgerEvent(entry.value);
      if (event?.type !== 'ledger-checkpoint-certificate') continue;
      const announcement = event as LedgerCheckpointCertificateEvent;
      const cid = announcement.checkpointCid;
      if (!wanted.has(cid)) continue;
      inRange.add(entry.hash);
      if (delivered.has(cid)) continue;
      let valid = verdicts.get(entry.hash);
      if (valid === undefined) {
        if (budget <= 0) continue;
        // 形狀不合的公告其他節點也不會採納：記為無效，不必讀本體。
        if (this.#checkpointAnnouncementAdmission(announcement) === null) {
          budget -= 1;
          verdicts.record(entry.hash, false);
          continue;
        }
        let context = contexts.get(cid);
        if (context === undefined) {
          const checkpoint = await ports.checkpoints.load(cid);
          const authority =
            checkpoint === null
              ? null
              : await this.#checkpointAuthorityState(checkpoint.previous_checkpoint_cid);
          // 帳本已關閉或換代：不再記錄，回傳值由呼叫端捨棄。
          if (!current()) return delivered;
          context =
            checkpoint === null || authority === null
              ? null
              : { checkpoint, signerSet: this.#authorizedSignerSet(authority) };
          contexts.set(cid, context);
        }
        if (context === null) continue;
        budget -= announcement.signatures.length;
        valid =
          context.checkpoint.timestamp <= announcement.timestamp &&
          verifyCheckpointCertificate(
            context.checkpoint,
            announcement.signatures,
            context.signerSet,
            ports.log.address,
          );
        verdicts.record(entry.hash, valid);
      }
      if (valid) delivered.add(cid);
    }
    verdicts.retainOnly(inRange);
    return delivered;
  }

  /**
   * 記一輪公告送出失敗並依退避表排下一輪。已有待執行的計時器時不改變它（定稿等同步呼叫的那一輪
   * 失敗不會把既有的退避往後推，也不會多排一個）。
   */
  #noteAnnouncementFailure(
    ports: LedgerPorts,
    code: LedgerPendingAnnouncementErrorCode,
    error: Error,
  ): void {
    this.#announcementFailedAttempts++;
    this.#announcementLastError = { code, error };
    if (this.#announcementRetryTimer !== null) return;
    const epoch = this.#announcementEpoch;
    this.#announcementRetryTimer = setTimeout(() => {
      this.#announcementRetryTimer = null;
      // 計時器只對排定它的那一代帳本有效。
      if (this.#ports !== ports || this.#announcementEpoch !== epoch) return;
      this.#requestAnnouncementResend(ports);
    }, recoveryRetryDelayMs(this.#announcementFailedAttempts));
  }

  /**
   * 要求在背景重送待送出的公告（啟動掃描穩定後、退避計時器到期、採納新檢查點之後共用）。排進
   * 檢查點序列，與定稿、採納互斥；single-flight，已排入時不重複排。排入時撤掉退避計時器；輪到它
   * 執行時若又有計時器（排隊期間定稿自己那一輪剛失敗並重新排定退避），就不立即再試。
   */
  #requestAnnouncementResend(ports: LedgerPorts): void {
    if (this.#ports !== ports || this.#announcementResendScheduled) return;
    this.#announcementResendScheduled = true;
    this.#clearAnnouncementRetryTimer();
    const epoch = this.#announcementEpoch;
    const current = (): boolean => this.#announcementEpoch === epoch && this.#ports === ports;
    void this.#serializeCheckpoint(async () => {
      if (!current()) return;
      this.#announcementResendScheduled = false;
      if (this.#announcementRetryTimer !== null) return;
      await this.#sendPendingAnnouncements(ports);
    }).catch((cause: unknown) => {
      if (!current()) return;
      this.#announcementResendScheduled = false;
      this.#noteAnnouncementFailure(
        ports,
        'send-failed',
        cause instanceof Error ? cause : new Error(String(cause)),
      );
    });
  }

  /** 沒有待執行的退避計時器、也沒有已排入的重送時才要求重送；不打斷既有的退避。 */
  #ensureAnnouncementResend(ports: LedgerPorts): void {
    if (this.#announcementRetryTimer !== null || this.#announcementResendScheduled) return;
    this.#requestAnnouncementResend(ports);
  }

  /** 重讀公告待送出清單供對外狀態使用；讀取失敗時維持原值。 */
  async #refreshAnnouncementBacklog(ports: LedgerPorts): Promise<void> {
    try {
      const pending = await ports.checkpoints.getPendingAnnouncements();
      if (this.#ports === ports) this.#announcementBacklog = pending;
    } catch {
      // 狀態只供顯示；下一輪送出時會再讀。
    }
  }

  /**
   * 衝突隔離期間公告停送：最近一次原因記為 conflict-quarantine，供對外狀態區分其他卡住的原因。
   * 進入隔離與開庫時載入既有衝突時呼叫；隔離期間的送出輪不改寫它。不計入失敗次數、不排退避計時器。
   */
  #noteAnnouncementQuarantine(): void {
    this.#announcementLastError = {
      code: 'conflict-quarantine',
      error: new Error('checkpoint conflict quarantine holds pending announcements'),
    };
  }

  /** 撤掉公告重送的退避計時器。 */
  #clearAnnouncementRetryTimer(): void {
    if (this.#announcementRetryTimer === null) return;
    clearTimeout(this.#announcementRetryTimer);
    this.#announcementRetryTimer = null;
  }

  /** 公告已送完（或清單為空）：失敗次數、最近一次錯誤與計時器全部歸零。 */
  #resetAnnouncementRetries(): void {
    this.#clearAnnouncementRetryTimer();
    this.#announcementFailedAttempts = 0;
    this.#announcementLastError = null;
  }

  /**
   * 定稿者把手上已驗過的內容塊寫入本機並 pin：signer set 塊（定稿已驗其 CID）恆寫；狀態塊、新成形
   * 的 cold 塊與下一代 signer set 塊只有本 runtime 覆核過同一提案時才有 bytes。提案者在提案時已寫入同一批塊；未覆核
   * 就定稿、或覆核後重啟過的節點手上沒有 bytes，仍由內容儲存向網路取。寫入或 pin 失敗不影響定稿
   * 結果。
   */
  async #storeFinalizedCheckpointBlocks(
    ports: LedgerPorts,
    checkpoint: LedgerCheckpoint,
    signerSet: ReadonlySet<PeerId>,
  ): Promise<void> {
    const reviewed = this.#reviewedCheckpointBlocks;
    const blocks = [
      encodeSignerSet(signerSet),
      ...(reviewed?.derivedStateCid === checkpoint.derived_state_cid ? reviewed.blocks : []),
    ];
    try {
      for (const bytes of blocks) await ports.blocks.pin(await ports.blocks.putDagCbor(bytes));
    } catch {
      // 內容塊屬可重取的 content-addressed artifact；缺塊時重建走 recovery 重試。
    }
  }

  /**
   * 讀本機保留範圍以找既有的定稿公告或提案事件。目前 heads 含有不經過邊界的分支時這段範圍無法
   * 界定，回空陣列：當作其中沒有既有事件（重複的公告在採納時冪等，重複的提案由索引去重）。其他
   * 讀取失敗照常拋出，不當作沒有。
   */
  async #retainedForControlLookup(ports: LedgerPorts): Promise<LogEntry[]> {
    try {
      return await ports.log.retained();
    } catch (cause) {
      if (cause instanceof LedgerFrontierContinuityError) return [];
      throw cause;
    }
  }

  /** 取得最新已驗證 checkpoint 的內容識別碼；尚無可用 checkpoint 時回傳拒絕原因。 */
  async getLatestCheckpoint(): Promise<Result<CID>> {
    const latest = await this.#requirePorts().checkpoints.getLatest();
    return latest === null ? err(new Error('無帳本檢查點')) : ok(latest.cid);
  }

  /** 依 CID 讀取並驗證指定 ledger checkpoint；本機不存在時回傳 null。 */
  getCheckpoint(cid: CID): Promise<LedgerCheckpoint | null> {
    return this.#requirePorts().checkpoints.load(cid);
  }

  /** 依上限讀取最近的 checkpoint 紀錄，保持由新到舊的穩定順序。 */
  async getCheckpointHistory(limit: number): Promise<LedgerCheckpoint[]> {
    return this.#requirePorts().checkpoints.history(limit);
  }

  // ── 同步 ──

  /** 從最新可採用 checkpoint 還原狀態，再補齊其後事件以縮短冷啟動時間。 */
  async syncFromCheckpoint(): Promise<Result<void>> {
    try {
      await this.#enqueue(async () => {
        this.#redriveRebuiltAnnouncements(await this.#rebuildInner());
        // 與 refold state assignment 同一 queue transaction 清 latch，避免 stale read window。
        const recovered = this.#ingestFailure !== null;
        this.#ingestFailure = null;
        this.#flushAcceptedNotifications();
        this.#resetIngestRecoveryRetries();
        // 重建當下 ingest failure 擋著通知；清掉之後補通知一次。
        if (recovered) this.#notifyStateRebuilt();
      });
      return ok(undefined);
    } catch (cause) {
      const failure = cause instanceof Error ? cause : new Error(String(cause));
      this.#ingestFailure = failure;
      this.#armIngestRecoveryRetry(this.#ports);
      return err(failure);
    }
  }

  /** 自指定內容識別碼集合增量同步缺少的事件，並維持驗證與遍歷預算。 */
  async syncEventsSince(cids: readonly CID[]): Promise<Result<number>> {
    const ports = this.#requirePorts();
    try {
      const current = await ports.log.heads();
      const entries = current.length === 0 ? [] : await ports.log.entriesBetween(cids, current);
      await this.#rebuildFromCheckpoint();
      return ok(entries.length);
    } catch (cause) {
      return err(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }

  // ── 內部 ──

  /** Web Locks 可用時跨同源分頁序列化；缺少時明確只保證此 runtime 內序列。 */
  #serializeCheckpoint<T>(
    work: () => Promise<T>,
    abortSignal?: AbortSignal,
    abortValue?: T,
  ): Promise<T> {
    const run = async (): Promise<T> => {
      const locks = (
        globalThis as unknown as {
          navigator?: {
            locks?: { request<R>(name: string, callback: () => Promise<R>): Promise<R> };
          };
        }
      ).navigator?.locks;
      const guardedWork = async (): Promise<T> => {
        const ports = this.#ports;
        if (ports !== null) {
          const conflict = await ports.checkpoints.getConflict();
          this.#checkpointRevision = await ports.checkpoints.getRevision();
          if (conflict !== null && !this.#checkpointConflict) this.#enterConflictQuarantine(ports);
        }
        return work();
      };
      if (locks === undefined) return guardedWork();
      return locks.request(`open4wd-checkpoint:${this.ledgerAddress}`, guardedWork);
    };
    const rawResult = this.#checkpointQueue.then(run, run);
    const result =
      abortSignal === undefined
        ? rawResult
        : Promise.race([
            rawResult,
            new Promise<T>((resolve) => {
              if (abortSignal.aborted) resolve(abortValue as T);
              else
                abortSignal.addEventListener('abort', () => resolve(abortValue as T), {
                  once: true,
                });
            }),
          ]);
    this.#checkpointQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * 進入衝突隔離：業務讀寫與檢查點協定立即 fail-closed，並撤除 log 的保留判定依據（隔離期間沒有
   * 可定稿的錨，檢查點控制事件不再佔用保留區）。隔離後不再補通知，尚未取用的涵蓋範圍一併清除。
   */
  #enterConflictQuarantine(ports: LedgerPorts): void {
    this.#checkpointConflict = true;
    this.#checkpointConflictReconciliationPending = true;
    this.#checkpointReconciliationPending = true;
    this.#adoptionCoverage.clear();
    this.#noteAnnouncementQuarantine();
    ports.log.setReservedControlAuthority?.(null);
    this.#withdrawCoverageBasis(ports);
  }

  /**
   * 驗證 announcement 大小後以公告鍵送入 bounded adoption queue。落盤的公告與未落盤的公告共用這個
   * 入口。unstoredWriter 不是 null 表示公告不在本機 log，值為交出條目的寫入者：啟動掃描與背景重掃
   * 都讀不到它，佇列沒有收下時不要求重掃（重掃救不回它），也不記進已檢查的公告鍵；佇列另對它套用
   * 未落盤名額、每寫入者上限與冷卻。落盤的公告到達時，佇列把同一公告鍵仍算未落盤的那一筆改算落盤。
   * 落盤的公告只因佇列容量被拒時，啟動掃描進行中由該掃描再讀一輪，其餘時候排一輪背景重掃
   * （issue 001564）。
   */
  #enqueueCheckpointAnnouncement(
    event: LedgerCheckpointCertificateEvent,
    unstoredWriter: string | null = null,
  ): boolean {
    const admission = this.#checkpointAnnouncementAdmission(event);
    if (admission === null) return false;
    const queue = this.#adoptionQueue;
    const queued = this.#queuedAnnouncement(event);
    if (unstoredWriter !== null)
      return queue?.enqueue(admission.key, queued, admission.bytes, unstoredWriter) ?? false;
    const accepted = queue?.enqueue(admission.key, queued, admission.bytes) ?? false;
    if (this.#checkpointReconciliationPending) {
      if (accepted) this.#startupExaminedAnnouncementKeys.add(admission.key);
      else this.#checkpointRescanRequested = true;
    }
    if (
      !accepted &&
      !this.#startupCheckpointScanActive &&
      this.#ports !== null &&
      queue?.lacksCapacityFor(admission.key, admission.bytes) === true
    )
      this.#noteUnadoptedAnnouncement(this.#ports);
    return accepted;
  }

  /**
   * 待定稿索引保留的本體（含尚未成為候選的提案）；索引以本體 CID 為鍵，沒有這個本體時回 null。
   * 索引只收 previous 等於索引的錨的提案；錨是建立索引時本機最新已採納的檢查點（尚無檢查點時為
   * null），所以回傳本體的 previous 等於它。
   */
  #localCheckpointBody(checkpointCid: CID): LedgerCheckpoint | null {
    return this.#checkpointVoting?.proposals.get(checkpointCid)?.checkpoint ?? null;
  }

  /** 把公告包成採納佇列的一筆，帶上此刻待定稿索引保留的本體。 */
  #queuedAnnouncement(event: LedgerCheckpointCertificateEvent): QueuedCheckpointAnnouncement {
    return { event, localBody: this.#localCheckpointBody(event.checkpointCid) };
  }

  /**
   * 有落盤的公告沒有被採納、也沒有列入 negative cache（重試用盡，或佇列已滿而被拒收）：記下需要
   * 重掃，並在沒有進行中的一輪、也沒有待執行的計時器時依退避表排一輪。
   */
  #noteUnadoptedAnnouncement(ports: LedgerPorts): void {
    if (this.#ports !== ports) return;
    this.#adoptionRescanNeeded = true;
    this.#armAdoptionRescan(ports);
  }

  /** 依退避表排下一輪背景重掃；已有進行中的一輪或待執行的計時器時不動作。 */
  #armAdoptionRescan(ports: LedgerPorts): void {
    if (this.#adoptionRescanRunning || this.#adoptionRescanTimer !== null) return;
    this.#adoptionRescanAttempts++;
    const epoch = this.#adoptionRescanEpoch;
    this.#adoptionRescanTimer = setTimeout(() => {
      this.#adoptionRescanTimer = null;
      // 計時器只對排定它的那一代帳本有效。
      if (this.#ports !== ports || this.#adoptionRescanEpoch !== epoch) return;
      void this.#rescanUnadoptedAnnouncements(ports, epoch);
    }, recoveryRetryDelayMs(this.#adoptionRescanAttempts));
  }

  /**
   * 背景重掃一輪：重讀本機保留範圍，把其中的定稿公告以 backpressure 重新送進採納佇列並等佇列處理
   * 完。不設啟動對帳的 pending，業務讀寫不受影響；採納照常先驗憑證與 signer set 再重算，已列入
   * negative cache 的公告由佇列擋下、不重驗。這一輪期間又有公告重試用盡或被拒收（或讀取失敗）就
   * 依退避表排下一輪，否則停下並把次數歸零。未落盤的公告不在保留範圍內，重掃救不回，只能等對方
   * 再送。帳本關閉或換代時停下、不再排。不拋出。
   */
  async #rescanUnadoptedAnnouncements(ports: LedgerPorts, epoch: number): Promise<void> {
    const current = (): boolean => this.#ports === ports && this.#adoptionRescanEpoch === epoch;
    this.#adoptionRescanRunning = true;
    this.#adoptionRescanNeeded = false;
    try {
      for (const entry of await ports.log.retained()) {
        if (!current()) return;
        const event = decodeLedgerEvent(entry.value);
        if (event?.type !== 'ledger-checkpoint-certificate') continue;
        const announcement = event as LedgerCheckpointCertificateEvent;
        const admission = this.#checkpointAnnouncementAdmission(announcement);
        if (admission === null) continue;
        await this.#adoptionQueue?.enqueueWithBackpressure(
          admission.key,
          this.#queuedAnnouncement(announcement),
          admission.bytes,
        );
      }
      await this.#adoptionQueue?.drain();
    } catch {
      if (current()) this.#adoptionRescanNeeded = true;
    } finally {
      if (current()) this.#adoptionRescanRunning = false;
    }
    if (!current()) return;
    if (this.#adoptionRescanNeeded) this.#armAdoptionRescan(ports);
    else {
      this.#adoptionRescanAttempts = 0;
      this.#notifyAdoptionRescanIdle();
    }
  }

  /**
   * log 交來的未落盤公告（遠端送來、本機切面容量是第一個不通過的檢查；issue 001505）：條目的准入、簽章與切面
   * 判定已由 log 完成，這裡只取定稿公告，送進與落盤公告相同的採納佇列，由採納流程先驗憑證與
   * signer set 再重算。條目寫入者取條目的 clock id：log 交出前已驗過條目簽章，且 clock id 等於簽章
   * 金鑰（〔LEDGER-R-107〕）。佇列沒有收下（處理中、已知無效、已滿、未落盤名額或該寫入者的名額已
   * 用完、或同一公告鍵仍在冷卻時間內）就丟棄，等對方再送。ingest failure 期間與落盤的公告一樣照常
   * 送進佇列。
   */
  #receiveUnstoredAnnouncement(ports: LedgerPorts, entry: LogEntry): void {
    if (this.#ports !== ports) return;
    const event = decodeLedgerEvent(entry.value);
    if (event?.type !== 'ledger-checkpoint-certificate') return;
    this.#enqueueCheckpointAnnouncement(event as LedgerCheckpointCertificateEvent, entry.clock.id);
  }

  /** 重複掃描 checkpoint 公告直到沒有新可採用項目或執行世代已失效。 */
  async #scanCheckpointAnnouncementsUntilStable(
    ports: LedgerPorts,
    generation: number,
  ): Promise<void> {
    while (this.#startupScanGeneration === generation && this.#ports === ports) {
      this.#checkpointRescanRequested = false;
      const beforeHeads = await ports.log.heads();
      // 只掃本機保留範圍：接續最新已採納 checkpoint 的後續 checkpoint，其公告必在 log 淘汰邊界之後。
      for (const entry of await ports.log.retained()) {
        if (this.#startupScanGeneration !== generation || this.#ports !== ports) return;
        const event = decodeLedgerEvent(entry.value);
        if (event?.type !== 'ledger-checkpoint-certificate') continue;
        const checkpointEvent = event as LedgerCheckpointCertificateEvent;
        const admission = this.#checkpointAnnouncementAdmission(checkpointEvent);
        if (admission === null) continue;
        if (this.#startupExaminedAnnouncementKeys.has(admission.key)) continue;
        await this.#adoptionQueue?.enqueueWithBackpressure(
          admission.key,
          this.#queuedAnnouncement(checkpointEvent),
          admission.bytes,
        );
        // unavailable/retry-exhausted 只代表本輪 hint 已有界檢查；不阻塞 durable watermark。
        this.#startupExaminedAnnouncementKeys.add(admission.key);
      }
      await this.#adoptionQueue?.drain();
      if (this.#startupScanGeneration !== generation || this.#ports !== ports) return;
      const afterHeads = await ports.log.heads();
      if (this.#checkpointRescanRequested || !sameHeadSet(beforeHeads, afterHeads)) continue;
      let stable = false;
      await this.#enqueue(async () => {
        const finalHeads = await ports.log.heads();
        stable =
          this.#startupScanGeneration === generation &&
          this.#ports === ports &&
          !this.#checkpointRescanRequested &&
          sameHeadSet(afterHeads, finalHeads);
        if (stable) {
          this.#startupCheckpointScanActive = false;
          this.#checkpointReconciliationPending = this.#checkpointConflictReconciliationPending;
          this.#flushAcceptedNotifications();
          this.#notifyBusinessReady();
        }
      });
      if (stable) {
        this.#startupExaminedAnnouncementKeys.clear();
        // 鎖定紀錄只是雙重保險；對齊失敗不影響帳本，下一次提案或投票仍取本機鎖與索引的聯集。
        await this.#reconcileVoteLocks(ports).catch(() => undefined);
        // 上次執行留下的待送出公告：啟動掃描穩定後接著送。
        if (
          this.#startupScanGeneration === generation &&
          this.#ports === ports &&
          this.#announcementBacklog.length > 0
        )
          this.#requestAnnouncementResend(ports);
        return;
      }
    }
  }

  /**
   * 公告的佇列鍵與估計 bytes：checkpointCid 為長度有界的字串、BaseEvent.signature 為空、
   * signatures 為 1..64 個 {signer, sig}（signer 為長度有界的字串、sig 為 64 bytes）。
   * bytes 以固定 128 加 checkpointCid、peerId 與各 {signer, sig} 的長度估計；畸形回 null。
   */
  #checkpointAnnouncementAdmission(
    event: LedgerCheckpointCertificateEvent,
  ): { key: string; bytes: number } | null {
    const signatures = (event as { signatures?: unknown }).signatures;
    if (
      typeof event.checkpointCid !== 'string' ||
      event.checkpointCid.length > 128 ||
      typeof event.peerId !== 'string' ||
      !(event.signature instanceof Uint8Array) ||
      event.signature.byteLength !== 0 ||
      !Array.isArray(signatures) ||
      signatures.length === 0 ||
      signatures.length > 64 ||
      signatures.some(
        (item) =>
          typeof item !== 'object' ||
          item === null ||
          typeof (item as SignerSignature).signer !== 'string' ||
          (item as SignerSignature).signer.length > 128 ||
          !((item as SignerSignature).sig instanceof Uint8Array) ||
          (item as SignerSignature).sig.byteLength !== 64,
      )
    )
      return null;
    const key = checkpointAnnouncementKey(event.checkpointCid, signatures);
    if (key === null) return null;
    const bytes =
      128 +
      event.checkpointCid.length +
      event.peerId.length +
      (signatures as SignerSignature[]).reduce(
        (total, item) => total + item.signer.length + item.sig.byteLength,
        0,
      );
    return { key, bytes };
  }

  /**
   * 採納佇列對一則公告的處理，分三段。第一段在檢查點序列內、不需要本體：衝突隔離中的裁定，以及
   * 本體是否已在本機檢查點鏈上；這兩種情況在這一段得到裁定，不取公告指向的本體。第二段在檢查點
   * 序列之外取得本體：入列時或此刻待定稿索引保留著同一本體時直接使用，不向內容儲存取塊；否則以
   * checkpointCid 向內容儲存取本體塊，同時進行的數量不超過採納佇列一般道的並行上限；取不到（含
   * 內容儲存拋錯）回 retry、解不出回 permanent-invalid。兩種來源的本體都要時戳不晚於公告時戳，
   * 否則回 rejected。第三段回到檢查點序列內，從讀取最新狀態開始做完整的驗證與提交：
   * 第二段期間本機狀態可能已變動，所以衝突隔離與本機鏈的判定在這一段重做，第一段的結果不帶進來；
   * 帶進來的只有已依 checkpointCid 驗過內容的本體。
   * 第三段依開始處理的先後回到檢查點序列：turns.ended 在同一次開啟期間已開始處理的公告全部結束時
   * 落定；本體取得後先在序列之外等比自己早開始的公告都結束，才排第三段。前一代的公告先開始處理
   * 時，接續它的公告在前一代這一次處理結束之後才驗證 previous。第二段得到 retry、
   * permanent-invalid 或 rejected 的公告直接結束，不等較早開始的公告。每筆只等比自己早開始的
   * 處理，所以等待不成環；每筆不論結果或拋錯都在結束時落定。
   * 優先道的公告（priority）入列時本機已有本體，本體的 previous 等於待定稿索引的錨（建立索引時
   * 本機最新已採納的檢查點，尚無檢查點時為 null），不依賴任何處理中的公告先被採納：它取得本體後
   * 直接排第三段，不等比自己早開始的公告。優先道同一時間只處理一則。一般道的公告照常等所有比
   * 自己早開始的公告，含優先道的。優先道的公告也登記進 turns.ended；它在第一段結束到排第三段
   * 之間沒有非同步等待，第三段必定比較晚開始的公告先排進檢查點序列，所以這筆登記在這個前提下
   * 不改變順序。第一段與第三段要讀的內容塊本機沒有時，這一段離開序列、在序列外取塊後重跑（見
   * #serializeAdoptionWork）；序列外取塊期間，檢查點序列可由本機定稿、其他公告的第一段與優先道
   * 公告的第三段使用。比這一則晚開始的一般道公告照樣等這一則處理結束（含序列外取塊與重跑）才排
   * 第三段。
   */
  async #processCheckpointAnnouncement(
    ports: LedgerPorts,
    queued: QueuedCheckpointAnnouncement,
    signal: AbortSignal,
    turns: { ended: Promise<void> },
    priority: boolean,
  ): Promise<CheckpointAdoptionVerdict> {
    const { event } = queued;
    const startedEarlier = turns.ended;
    let finish!: () => void;
    const own = new Promise<void>((resolve) => (finish = resolve));
    turns.ended = Promise.all([startedEarlier, own]).then(() => undefined);
    try {
      const settled = await this.#serializeAdoptionWork<CheckpointAdoptionVerdict | null>(
        ports,
        (fetched) => this.#settleAnnouncementWithoutBody(ports, event, signal, fetched),
        signal,
      );
      if (settled !== null) return settled;
      const localBody = queued.localBody ?? this.#localCheckpointBody(event.checkpointCid);
      let checkpoint: LedgerCheckpoint;
      // 本體取自待定稿索引時，內容儲存不一定有這個塊：把 bytes 交給第三段，在 pin 之前寫入。
      let bytesToStore: Uint8Array | null = null;
      if (localBody !== null) {
        // 索引以本體 CID 為鍵、收錄時已驗過本體的形狀與編碼：直接使用，不經內容儲存。
        checkpoint = localBody;
        bytesToStore = encodeCheckpointBody(localBody);
      } else {
        let checkpointBytes: Uint8Array | null;
        try {
          checkpointBytes = await ports.blocks.get(
            event.checkpointCid,
            BLOCK_FETCH_TIMEOUT_MS,
            LEDGER_CHECKPOINT_MAX_BYTES,
          );
        } catch {
          return 'retry';
        }
        if (checkpointBytes === null) return 'retry';
        try {
          checkpoint = decodeCheckpointBlock(event.checkpointCid, checkpointBytes);
        } catch {
          return 'permanent-invalid';
        }
      }
      if (checkpoint.timestamp > event.timestamp) return 'rejected';
      if (!priority) await startedEarlier;
      // 佇列已停止（帳本關閉時先停佇列）：不進檢查點序列。
      if (signal.aborted) return 'rejected';
      return await this.#serializeAdoptionWork<CheckpointAdoptionVerdict>(
        ports,
        (fetched) =>
          this.#adoptCheckpointAnnouncement(event, checkpoint, signal, bytesToStore, fetched),
        signal,
      );
    } finally {
      finish();
    }
  }

  /**
   * 在檢查點序列內執行一段採納工作。work 回報有內容塊本機沒有時，離開序列、在序列外取得那些塊（見
   * #fetchAdoptionBlocks），再把這一段重新排入序列、帶著取得的 bytes 從頭重跑：重跑的 work 從讀取最新
   * 狀態開始重新判定，帶進去的只有依 CID 取得的 bytes。一次呼叫至多在序列外取塊一次，重跑時又回報缺
   * 塊即回 retry。
   */
  async #serializeAdoptionWork<T extends CheckpointAdoptionVerdict | null>(
    ports: LedgerPorts,
    work: (fetched: FetchedAdoptionBlocks) => Promise<T | AdoptionBlocksMissing>,
    signal: AbortSignal,
  ): Promise<T | CheckpointAdoptionVerdict> {
    const first = await this.#serializeCheckpoint<T | AdoptionBlocksMissing | 'rejected'>(
      () => work(NO_FETCHED_ADOPTION_BLOCKS),
      signal,
      'rejected',
    );
    if (!isAdoptionBlocksMissing(first)) return first;
    const fetched = await this.#fetchAdoptionBlocks(ports, first.blocks);
    if (typeof fetched === 'string') return fetched;
    // 佇列已停止（帳本關閉時先停佇列）：不進檢查點序列。
    if (signal.aborted) return 'rejected';
    const second = await this.#serializeCheckpoint<T | AdoptionBlocksMissing | 'rejected'>(
      () => work(fetched),
      signal,
      'rejected',
    );
    return isAdoptionBlocksMissing(second) ? 'retry' : second;
  }

  /**
   * 在檢查點序列外取得 blocks，每塊期限 BLOCK_FETCH_TIMEOUT_MS、大小上限取它自己的 maxBytes。同一次開啟
   * 期間已有同一塊（同一大小上限）的取塊進行中時共用那一次。任何一塊取不到或取塊拋錯回 retry。帳本
   * 關閉時採納佇列不等這一步；取塊結束時佇列已停止，呼叫端不排入序列。
   */
  async #fetchAdoptionBlocks(
    ports: LedgerPorts,
    blocks: readonly AdoptionBlock[],
  ): Promise<FetchedAdoptionBlocks | 'retry'> {
    const reads = await Promise.all(
      blocks.map((block) => this.#sharedAdoptionBlockFetch(ports, block)),
    );
    const fetched = new Map<CID, Uint8Array>();
    for (const [index, bytes] of reads.entries()) {
      if (bytes === null) return 'retry';
      fetched.set(blocks[index]!.cid, bytes);
    }
    return fetched;
  }

  /** 取一個採納要讀的內容塊；拋錯時回 null。同一次開啟期間同一塊的進行中取塊共用。 */
  #sharedAdoptionBlockFetch(ports: LedgerPorts, block: AdoptionBlock): Promise<Uint8Array | null> {
    let fetches = this.#adoptionBlockFetches.get(ports);
    if (fetches === undefined) {
      fetches = new Map();
      this.#adoptionBlockFetches.set(ports, fetches);
    }
    const key = `${block.maxBytes}:${block.cid}`;
    const running = fetches.get(key);
    if (running !== undefined) return running;
    const bytes = Promise.resolve()
      .then(() => ports.blocks.get(block.cid, BLOCK_FETCH_TIMEOUT_MS, block.maxBytes))
      .catch((): null => null);
    fetches.set(key, bytes);
    const table = fetches;
    void bytes.then(() => table.delete(key));
    return bytes;
  }

  /**
   * 在檢查點序列內收集 blocks 的 bytes：fetched 有的直接使用；其餘在內容儲存提供只讀本機的讀取
   * （getLocal）時以它讀，期限 BLOCK_FETCH_TIMEOUT_MS。有任何一塊本機沒有（含讀取拋錯）時回
   * AdoptionBlocksMissing 列出這些塊。內容儲存沒有 getLocal 時，回傳只含 fetched 裡的塊，其餘由呼叫端
   * 以 get 取塊。
   */
  async #collectAdoptionBlocks(
    ports: LedgerPorts,
    fetched: FetchedAdoptionBlocks,
    blocks: readonly AdoptionBlock[],
  ): Promise<Map<CID, Uint8Array> | AdoptionBlocksMissing> {
    const collected = new Map<CID, Uint8Array>();
    const missing: AdoptionBlock[] = [];
    for (const block of blocks) {
      const known = fetched.get(block.cid);
      if (known !== undefined) {
        collected.set(block.cid, known);
        continue;
      }
      if (ports.blocks.getLocal === undefined) continue;
      let local: Uint8Array | null;
      try {
        local = await ports.blocks.getLocal(block.cid, BLOCK_FETCH_TIMEOUT_MS, block.maxBytes);
      } catch {
        local = null;
      }
      if (local === null) missing.push(block);
      else collected.set(block.cid, local);
    }
    return missing.length === 0 ? collected : { kind: 'blocks-missing', blocks: missing };
  }

  /**
   * 衝突隔離中的公告裁定；不在隔離中回 null。隔離且尚未對帳時，讀到衝突紀錄就以檢查點重建並完成
   * 對帳；已對帳則直接拒絕。這一步不取公告指向的本體；尚未對帳時的重建會讀 effective 檢查點（衝突的
   * 共同 previous）的狀態塊，沒有共同 previous 時不讀。內容儲存提供 getLocal 時，重建之前先在序列內
   * 只讀本機收集這個狀態塊：本機沒有時回 AdoptionBlocksMissing，不重建；收集到的 bytes 交給重建使用。
   */
  async #settleAnnouncementInQuarantine(
    ports: LedgerPorts,
    aborted: () => boolean,
    fetched: FetchedAdoptionBlocks,
  ): Promise<CheckpointAdoptionVerdict | AdoptionBlocksMissing | null> {
    if (!this.#checkpointConflict) return null;
    if (!this.#checkpointConflictReconciliationPending) return 'rejected';
    try {
      const conflict = await ports.checkpoints.getConflict();
      if (aborted()) return 'rejected';
      if (conflict === null) return 'rejected';
      let knownState: KnownCheckpointState | null = null;
      const effective = await ports.checkpoints.getLatest();
      if (aborted()) return 'rejected';
      if (effective !== null) {
        const cid = effective.checkpoint.derived_state_cid;
        const collected = await this.#collectAdoptionBlocks(ports, fetched, [
          { cid, maxBytes: LEDGER_DERIVED_STATE_MAX_BYTES },
        ]);
        if (aborted()) return 'rejected';
        if (isAdoptionBlocksMissing(collected)) return collected;
        const bytes = collected.get(cid);
        if (bytes !== undefined) knownState = { cid, bytes };
      }
      await this.#rebuildFromCheckpoint(knownState);
      if (aborted()) return 'rejected';
      this.#checkpointConflictReconciliationPending = false;
      if (!this.#startupCheckpointScanActive) this.#checkpointReconciliationPending = false;
      return 'accepted';
    } catch {
      return 'retry';
    }
  }

  /**
   * 不需要本體就能得到的裁定（在檢查點序列內執行）：先看衝突隔離，再看公告指向的本體是否已在本機
   * 檢查點鏈上。本體在鏈上時裁定與帶著本體走完整流程相同：本體時戳晚於公告時戳拒絕；本體是 latest
   * 時補完可能中斷的邊界推進；其餘視為已採納。兩者都不是（含本機鏈走不到底）回 null，由呼叫端取
   * 本體後走完整流程。帳本關閉後才輪到執行時，這裡只做讀取；隔離的對帳與邊界推進的補做各自在
   * 動手之前檢查中止。fetched 是序列外取得的內容塊，交給隔離的對帳使用。
   */
  async #settleAnnouncementWithoutBody(
    ports: LedgerPorts,
    event: LedgerCheckpointCertificateEvent,
    signal: AbortSignal,
    fetched: FetchedAdoptionBlocks,
  ): Promise<CheckpointAdoptionVerdict | AdoptionBlocksMissing | null> {
    const aborted = (): boolean => signal.aborted || this.#ports !== ports;
    const quarantined = await this.#settleAnnouncementInQuarantine(ports, aborted, fetched);
    if (quarantined !== null) return quarantined;
    const latest = await ports.checkpoints.getLatest();
    let cursor = latest;
    const visited = new Set<CID>();
    while (cursor !== null) {
      if (cursor.cid === event.checkpointCid) {
        if (cursor.checkpoint.timestamp > event.timestamp) return 'rejected';
        return cursor === latest
          ? this.#completeAdoptedLatest(ports, event.checkpointCid, aborted)
          : 'accepted';
      }
      const previousCid = cursor.checkpoint.previous_checkpoint_cid;
      if (previousCid === null || visited.has(previousCid)) return null;
      visited.add(previousCid);
      const previous = await ports.checkpoints.load(previousCid);
      if (previous === null) return null;
      cursor = { cid: previousCid, checkpoint: previous };
    }
    return null;
  }

  /**
   * 以已取得並解碼的本體驗證公告的憑證、與本機歷史的相容性，回傳採用或拒絕裁定（在檢查點序列內
   * 執行，所有本機狀態都在這裡讀取）。同 previous、不同本體 CID 才是 sibling；憑證須以前代
   * signer set 驗過至少 quorum 份。採納時保存依 signer 升冪裁成 quorum 份的憑證，已保存者不替換。
   * bodyBytesToStore 不是 null 表示本體不是由內容儲存取得：pin 本體之前先把這份 bytes 寫入內容儲存。
   * 憑證驗過之後才收集本 checkpoint 的狀態塊與 signer set 塊（#collectAdoptionBlocks）：本機沒有時回
   * AdoptionBlocksMissing，由呼叫端在序列外取得後帶著 fetched 重跑；fetched 有的塊直接使用。
   */
  async #adoptCheckpointAnnouncement(
    event: LedgerCheckpointCertificateEvent,
    checkpoint: LedgerCheckpoint,
    signal: AbortSignal | undefined,
    bodyBytesToStore: Uint8Array | null,
    fetched: FetchedAdoptionBlocks,
  ): Promise<CheckpointAdoptionVerdict | AdoptionBlocksMissing> {
    if (this.#ports === null || signal?.aborted) return 'rejected';
    const ports = this.#ports;
    const aborted = (): boolean => signal?.aborted === true || this.#ports !== ports;
    const quarantined = await this.#settleAnnouncementInQuarantine(ports, aborted, fetched);
    if (quarantined !== null) return quarantined;

    const latest = await ports.checkpoints.getLatest();
    if (aborted()) return 'rejected';
    let cursor = latest;
    let sibling: { cid: CID; checkpoint: LedgerCheckpoint } | null = null;
    const visited = new Set<CID>();
    while (cursor !== null) {
      // 同一本體已在本機鏈上：不同簽章組合視為同一檢查點，保留已存的憑證。本體是 latest 時
      // 前次採納可能在 latest 寫入後中斷，先補完邊界推進。
      if (cursor.cid === event.checkpointCid)
        return cursor === latest
          ? this.#completeAdoptedLatest(ports, event.checkpointCid, aborted)
          : 'accepted';
      if (
        cursor.checkpoint.previous_checkpoint_cid === checkpoint.previous_checkpoint_cid &&
        sibling === null
      )
        sibling = cursor;
      const previousCid = cursor.checkpoint.previous_checkpoint_cid;
      if (previousCid === null) break;
      if (visited.has(previousCid)) return 'rejected';
      visited.add(previousCid);
      const previous = await ports.checkpoints.load(previousCid);
      if (aborted()) return 'rejected';
      if (previous === null) return 'retry';
      cursor = { cid: previousCid, checkpoint: previous };
    }

    const expectedPrevious = latest?.cid ?? null;
    if (checkpoint.previous_checkpoint_cid !== expectedPrevious && sibling === null) return 'retry';
    const previous =
      checkpoint.previous_checkpoint_cid === null
        ? null
        : await ports.checkpoints.load(checkpoint.previous_checkpoint_cid);
    if (aborted()) return 'rejected';
    if (checkpoint.previous_checkpoint_cid !== null && previous === null) return 'retry';
    if (
      previous !== null &&
      checkpoint.timestamp - previous.timestamp <
        Protocol.ledger.LEDGER_CHECKPOINT_MIN_INTERVAL_MINUTES * 60_000
    )
      return 'rejected';

    // 先驗 signer set、authority_since、round 與憑證，全部通過才重算狀態：這些只需要本體、前一檢查點的治理狀態
    // 與 log 位址，不依賴重算結果。
    const authorityState = await this.#checkpointAuthorityState(checkpoint.previous_checkpoint_cid);
    if (aborted()) return 'rejected';
    if (authorityState === null) return 'retry';
    const trustedSignerSet = this.#authorizedSignerSet(authorityState);
    // signer set、authority_since 與輪次起點由本體自己記錄的 previous_checkpoint_cid 決定、簽章在
    // 公告內；同一公告鍵的判定結果不會改變，屬永久內在無效。
    if (
      !trustedSignerSet.has(checkpoint.proposer) ||
      checkpoint.authority_since !==
        authoritySinceAfter(
          previous === null
            ? null
            : { cid: checkpoint.previous_checkpoint_cid!, checkpoint: previous },
        ) ||
      checkpoint.round !==
        checkpointRoundOf(
          checkpoint.timestamp,
          checkpointRoundAnchor({
            previousCheckpoint: previous,
            authorityDerivedAt: authorityState.derivedAt,
          }),
        ) ||
      !verifyCheckpointCertificate(
        checkpoint,
        event.signatures,
        trustedSignerSet,
        ports.log.address,
      )
    )
      return 'permanent-invalid';
    const certificate = trimCheckpointCertificate(
      { checkpoint_cid: event.checkpointCid, signatures: event.signatures },
      checkpoint.quorum,
    );
    // 憑證通過之後才收集狀態塊與 signer set 塊；本機沒有的塊交給呼叫端在序列外取得。
    const adoptionBlocks = await this.#collectAdoptionBlocks(ports, fetched, [
      { cid: checkpoint.derived_state_cid, maxBytes: LEDGER_DERIVED_STATE_MAX_BYTES },
      { cid: checkpoint.signer_set_cid, maxBytes: LEDGER_SIGNER_SET_MAX_BYTES },
    ]);
    if (aborted()) return 'rejected';
    if (isAdoptionBlocksMissing(adoptionBlocks)) return adoptionBlocks;
    let candidateFold: { state: DerivedState; acceptedEntries: LogEntry[] };
    if (this.#checkpointAdoptionMode === 'full-refold') {
      const derived = await this.#deriveCheckpointCandidateState(checkpoint);
      if (aborted()) return 'rejected';
      if (derived.kind === 'unavailable') return 'retry';
      if (derived.kind === 'heads-not-antichain' || derived.kind === 'not-triggered')
        return 'rejected';
      candidateFold = derived;
    } else {
      candidateFold = { state: authorityState, acceptedEntries: [] };
    }

    let derivedBytes: Uint8Array;
    let adoptedState: DerivedState;
    try {
      const fetchedDerived =
        adoptionBlocks.get(checkpoint.derived_state_cid) ??
        (await ports.blocks.get(
          checkpoint.derived_state_cid,
          BLOCK_FETCH_TIMEOUT_MS,
          LEDGER_DERIVED_STATE_MAX_BYTES,
        ));
      if (aborted()) return 'rejected';
      if (fetchedDerived === null) return 'retry';
      const canonicalDerived = encodeDerivedState(decodeDerivedState(fetchedDerived));
      if (
        !sameBytes(fetchedDerived, canonicalDerived) ||
        cidOfBytes(canonicalDerived) !== checkpoint.derived_state_cid
      )
        return 'rejected';
      derivedBytes = canonicalDerived;
      adoptedState = decodeDerivedState(canonicalDerived);

      const signerBytes =
        adoptionBlocks.get(checkpoint.signer_set_cid) ??
        (await ports.blocks.get(
          checkpoint.signer_set_cid,
          BLOCK_FETCH_TIMEOUT_MS,
          LEDGER_SIGNER_SET_MAX_BYTES,
        ));
      if (aborted()) return 'rejected';
      if (signerBytes === null) return 'retry';
      const decodedSigners = decodeSignerSet(signerBytes);
      const canonicalSigners = encodeSignerSet(decodedSigners);
      if (
        !sameBytes(signerBytes, canonicalSigners) ||
        cidOfBytes(canonicalSigners) !== checkpoint.signer_set_cid ||
        decodedSigners.size !== trustedSignerSet.size ||
        [...decodedSigners].some((signer) => !trustedSignerSet.has(signer))
      )
        return 'rejected';
    } catch {
      return 'rejected';
    }
    let checkpointState: DerivedState;
    if (this.#checkpointAdoptionMode === 'full-refold') {
      const rebuilt = await this.#buildCheckpointState(candidateFold.state, checkpoint);
      if (aborted()) return 'rejected';
      if (!rebuilt.ok) return 'retry';
      if (
        cidOfBytes(encodeDerivedState(rebuilt.value.state)) !== checkpoint.derived_state_cid ||
        !sameBytes(encodeDerivedState(rebuilt.value.state), derivedBytes)
      )
        return 'rejected';
      checkpointState = rebuilt.value.state;
    } else {
      if (
        adoptedState.fromCheckpoint !== checkpoint.previous_checkpoint_cid ||
        adoptedState.economyConfig.epoch < candidateFold.state.economyConfig.epoch
      )
        return 'rejected';
      checkpointState = adoptedState;
    }
    // 兩種模式都驗下一代 signer set：與成形後狀態的治理集合相符，且大小為 1 或至少 3。
    const nextSignerSet = new Set(checkpointState.economyConfig.governanceSigners);
    const nextSignerSetBytes = encodeSignerSet(nextSignerSet);
    if (
      !canFinalizeSignerSet(nextSignerSet.size) ||
      cidOfBytes(nextSignerSetBytes) !== checkpoint.next_signer_set_cid
    )
      return 'rejected';

    // 邊界先做唯讀驗證：檢查點 heads 不能成為本機邊界時回 retry，此時還沒有任何持久變更。同
    // previous 的 sibling 不推進邊界，不需要這一步。
    let preparedBoundary: { commit(): void; rollback(): void } | undefined;
    if (sibling === null) {
      try {
        preparedBoundary = await ports.log.prepareCheckpointBoundary?.(checkpoint.log_head_cids);
      } catch {
        return 'retry';
      }
    }

    try {
      if (aborted()) return 'rejected';
      if (bodyBytesToStore !== null) {
        const stored = await ports.blocks.putDagCbor(bodyBytesToStore);
        if (aborted()) return 'rejected';
        // 內容儲存回報的 CID 與公告指向的本體不同時不 pin，回重試。
        if (stored !== event.checkpointCid) return 'retry';
      }
      await ports.blocks.pin(event.checkpointCid);
      if (aborted()) return 'rejected';
      await ports.blocks.pin(checkpoint.derived_state_cid);
      if (aborted()) return 'rejected';
      await ports.blocks.pin(checkpoint.signer_set_cid);
      if (aborted()) return 'rejected';
      await ports.blocks.pin(await ports.blocks.putDagCbor(nextSignerSetBytes));
      if (aborted()) return 'rejected';
      for (const cid of checkpointState.coldMatchPartitions.values()) {
        await ports.blocks.pin(cid);
        if (aborted()) return 'rejected';
      }
    } catch {
      return 'retry';
    }

    if (sibling !== null) {
      const siblingAuthorityState = await this.#checkpointAuthorityState(
        sibling.checkpoint.previous_checkpoint_cid,
      );
      if (aborted()) return 'rejected';
      if (siblingAuthorityState === null) return 'retry';
      const siblingTrustedSet = this.#authorizedSignerSet(siblingAuthorityState);
      const siblingCertificate = await ports.checkpoints.loadCertificate(sibling.cid);
      if (aborted()) return 'rejected';
      if (siblingCertificate === null) return 'rejected';
      // 只作證據：兩份本機憑證 signer 的交集。
      const siblingSigners = new Set(siblingCertificate.signatures.map(({ signer }) => signer));
      const equivocatedSigners = certificate.signatures
        .map(({ signer }) => signer)
        .filter((signer) => siblingSigners.has(signer));
      await ports.checkpoints.save(event.checkpointCid, checkpoint);
      if (aborted()) return 'rejected';
      await ports.checkpoints.saveCertificate(event.checkpointCid, certificate);
      if (aborted()) return 'rejected';
      this.#checkpointRevision = await ports.checkpoints.recordConflict(
        {
          previousCheckpointCid: checkpoint.previous_checkpoint_cid,
          candidateCids: [sibling.cid, event.checkpointCid],
          verifiedSignerSets: [
            {
              checkpointCid: sibling.cid,
              signerSetCid: sibling.checkpoint.signer_set_cid,
              signers: [...siblingTrustedSet],
            },
            {
              checkpointCid: event.checkpointCid,
              signerSetCid: checkpoint.signer_set_cid,
              signers: [...trustedSignerSet],
            },
          ],
          equivocatedSigners,
        },
        this.#checkpointRevision,
      );
      if (aborted()) return 'rejected';
      // durable evidence 一旦成功即 fail-closed；pointer/state reconciliation 失敗不得暫時放行。
      this.#enterConflictQuarantine(ports);
      await this.#rebuildFromCheckpoint();
      if (aborted()) return 'rejected';
      this.#checkpointConflictReconciliationPending = false;
      if (!this.#startupCheckpointScanActive) this.#checkpointReconciliationPending = false;
      return 'accepted';
    }

    // 提交順序與定稿相同：邊界推進紀錄 → latest → 邊界 commit → 完成推進紀錄 → 重建。推進紀錄
    // 寫入之前失敗不留下 control 變更；推進紀錄已寫入而 latest 寫入失敗時，推進紀錄留著、latest
    // 不變。commit 之後完成推進紀錄失敗時 rollback 邊界並回 retry，推進紀錄留著，由
    // #completeAdoptedLatest 補做。
    try {
      if (aborted()) return 'rejected';
      await ports.checkpoints.save(event.checkpointCid, checkpoint);
      if (aborted()) return 'rejected';
      await ports.checkpoints.saveCertificate(event.checkpointCid, certificate);
      if (aborted()) return 'rejected';
      const stored = (await ports.checkpoints.loadCertificate(event.checkpointCid)) ?? certificate;
      await ports.blocks.pin(await ports.blocks.putDagCbor(encodeCheckpointCertificate(stored)));
      if (aborted()) return 'rejected';
      this.#checkpointRevision = await ports.checkpoints.beginBoundaryAdvance(
        event.checkpointCid,
        this.#checkpointRevision,
      );
      if (aborted()) return 'rejected';
      // 重算驗過的涵蓋範圍在 latest 寫入之前記下：之後不論由誰以這個檢查點重建，都帶得到。
      this.#recordAdoptionCoverage(
        event.checkpointCid,
        checkpoint.previous_checkpoint_cid,
        candidateFold.acceptedEntries,
      );
      this.#checkpointRevision = await ports.checkpoints.setLatest(
        event.checkpointCid,
        this.#checkpointRevision,
      );
      // 這一代已由本機重算驗過並成為 latest：節點不再只憑簽章鏈信任它的狀態。
      if (this.#checkpointAdoptionMode === 'full-refold') await this.#clearSyncMarker(ports);
      if (aborted()) return 'rejected';
      preparedBoundary?.commit();
      this.#checkpointRevision = await ports.checkpoints.completeBoundaryAdvance(
        event.checkpointCid,
        this.#checkpointRevision,
      );
    } catch {
      preparedBoundary?.rollback();
      return 'retry';
    }
    if (aborted()) return 'rejected';
    // 邊界剛推進、切面縮小：原本寫不進的待送出公告現在可能寫得進，不等退避到期。
    if (this.#announcementBacklog.length > 0) this.#requestAnnouncementResend(ports);
    // 採納已提交，結果不因重建失敗改變；失敗時進入 ingest failure 並依退避重試。
    await this.#rebuildAfterCheckpointCommit(ports);
    if (aborted()) return 'rejected';
    return 'accepted';
  }

  /**
   * 清除同步中標記。標記只供標示：清除失敗不拋出、不改變採納或定稿的結果，留到下一次採納或
   * 定稿成功時再清。
   */
  async #clearSyncMarker(ports: LedgerPorts): Promise<void> {
    try {
      await ports.syncMarker?.clear();
    } catch {
      // 見上：留到下一次採納或定稿。
    }
  }

  /**
   * 公告的本體已是 latest。前次採納在 latest 寫入之後、推進紀錄完成之前失敗時（已 commit 的邊界
   * 已 rollback、回 retry），推進紀錄仍指向它：比照定稿重試交給 #completeCommittedCheckpoint 補做
   * 邊界推進、完成紀錄並以檢查點重建。沒有指向它的推進紀錄＝已完整採納，直接回 accepted；
   * 補做失敗回 retry。
   */
  async #completeAdoptedLatest(
    ports: LedgerPorts,
    checkpointCid: CID,
    aborted: () => boolean,
  ): Promise<CheckpointAdoptionVerdict> {
    try {
      const pending = await ports.checkpoints.getPendingBoundaryAdvance();
      if (aborted()) return 'rejected';
      if (pending?.cid !== checkpointCid) return 'accepted';
      await this.#completeCommittedCheckpoint(ports, checkpointCid);
      return aborted() ? 'rejected' : 'accepted';
    } catch {
      return 'retry';
    }
  }

  /**
   * 檢查點定稿或採納提交後的重建。失敗時在同一個佇列工作內標為 ingest failure（業務讀寫照常
   * fail-closed，不再提供檢查點之前的狀態），之後依退避表排重試；已有待執行的重試時不改變它。
   * 不拋出：檢查點已提交，呼叫端的結果不因重建失敗改變。
   */
  async #rebuildAfterCheckpointCommit(ports: LedgerPorts): Promise<void> {
    try {
      await this.#enqueue(async () => {
        try {
          this.#redriveRebuiltAnnouncements(await this.#rebuildInner());
          this.#settleRecoveredState();
          // 本執行期採納或定稿了檢查點：本機已追上這一代，涵蓋依據可以交給事件日誌。
          this.#coverageBasisConfirmed = true;
          this.#offerCoverageBasis();
        } catch (cause) {
          if (this.#ports === ports)
            this.#ingestFailure =
              cause instanceof Error ? cause : new Error(`ledger rebuild failed: ${String(cause)}`);
          throw cause;
        }
      });
    } catch {
      this.#armIngestRecoveryRetry(ports);
    }
  }

  /**
   * ingest failure 期間的 recovery 觸發（進入 failure、新條目到達、退避計時器到期共用）。
   * Single-flight：已排入佇列時不重複排；fromTimer 以外的觸發早於目前退避間隔時只等計時器，
   * 避免每筆條目都引發一次全量重建。
   */
  #requestIngestRecovery(fromTimer = false): void {
    const ports = this.#ports;
    if (ports === null || this.#ingestFailure === null || this.#recoveryScheduled) return;
    if (!fromTimer && this.#now() < this.#recoveryNotBefore) return;
    this.#recoveryScheduled = true;
    this.#clearIngestRecoveryTimer();
    void this.#enqueue(async () => {
      try {
        // 排隊期間已由其他重建（採納或定稿後、明確同步）清除時不再重建。
        if (this.#ingestFailure === null) return;
        this.#redriveRebuiltAnnouncements(await this.#rebuildInner());
        this.#settleRecoveredState();
      } catch (cause) {
        this.#ingestFailure =
          cause instanceof Error ? cause : new Error(`ledger refold failed: ${String(cause)}`);
        throw this.#ingestFailure;
      } finally {
        this.#recoveryScheduled = false;
      }
    }).then(
      () => undefined,
      () => this.#armIngestRecoveryRetry(ports),
    );
  }

  /**
   * recovery 失敗後安排下一次重試：失敗次數加一，依退避表設定最早可重試時刻與計時器。
   * 帳本已關閉或換代、failure 已清除、或已有待執行的重試時不動作。
   */
  #armIngestRecoveryRetry(ports: LedgerPorts | null): void {
    if (ports === null || this.#ports !== ports || this.#ingestFailure === null) return;
    if (this.#recoveryScheduled || this.#recoveryTimer !== null) return;
    this.#recoveryFailedAttempts++;
    const delay = recoveryRetryDelayMs(this.#recoveryFailedAttempts);
    this.#recoveryNotBefore = this.#now() + delay;
    this.#recoveryTimer = setTimeout(() => {
      this.#recoveryTimer = null;
      // 計時器只對排定它的那一代帳本有效。
      if (this.#ports !== ports) return;
      this.#requestIngestRecovery(true);
    }, delay);
  }

  /**
   * 重建成功後在同一個佇列工作內解除 ingest failure 並補發積欠的通知。訂閱者的例外在通知時
   * 隔離（#notifyEvent），不影響這裡；補發本身拋出例外時視同本次重建失敗：failure 維持、退避次數
   * 不歸零。
   */
  #settleRecoveredState(): void {
    if (this.#ingestFailure === null) return;
    this.#ingestFailure = null;
    try {
      this.#flushAcceptedNotifications();
    } catch (cause) {
      this.#ingestFailure =
        cause instanceof Error ? cause : new Error(`ledger refold failed: ${String(cause)}`);
      throw this.#ingestFailure;
    }
    this.#resetIngestRecoveryRetries();
    this.#notifyBusinessReady();
  }

  /** 撤掉 recovery 退避計時器。 */
  #clearIngestRecoveryTimer(): void {
    if (this.#recoveryTimer === null) return;
    clearTimeout(this.#recoveryTimer);
    this.#recoveryTimer = null;
  }

  /** ingest failure 已清除：退避次數、最早重試時刻與計時器全部歸零。 */
  #resetIngestRecoveryRetries(): void {
    this.#clearIngestRecoveryTimer();
    this.#recoveryFailedAttempts = 0;
    this.#recoveryNotBefore = 0;
  }

  /**
   * 監看一輪啟動掃描：達成 stable 時清除失敗狀態；失敗時記錄原因並依退避重掃。掃描未達 stable
   * 前 checkpoint reconciliation 維持 pending，業務讀寫照常 fail-closed；全量 refold 治不了
   * 掃描失敗，所以不借用 ingest failure。
   */
  #superviseStartupScan(scan: Promise<void>, ports: LedgerPorts, generation: number): void {
    const current = (): boolean =>
      this.#startupScanGeneration === generation && this.#ports === ports;
    void scan.then(
      () => {
        if (!current()) return;
        this.#startupScanFailure = null;
        this.#startupScanFailedAttempts = 0;
      },
      (cause: unknown) => {
        if (!current()) return;
        this.#startupScanFailure =
          cause instanceof Error
            ? cause
            : new Error(`checkpoint startup scan failed: ${String(cause)}`);
        this.#startupScanFailedAttempts++;
        this.#startupScanRetryTimer = setTimeout(() => {
          this.#startupScanRetryTimer = null;
          if (!current()) return;
          this.#superviseStartupScan(
            this.#scanCheckpointAnnouncementsUntilStable(ports, generation),
            ports,
            generation,
          );
        }, recoveryRetryDelayMs(this.#startupScanFailedAttempts));
      },
    );
  }

  /** 撤掉 recovery、啟動重掃、公告重送與採納背景重掃的計時器（帳本關閉或開啟失敗時）。 */
  #clearRecoveryTimers(): void {
    this.#clearIngestRecoveryTimer();
    this.#clearAnnouncementRetryTimer();
    if (this.#adoptionRescanTimer !== null) {
      clearTimeout(this.#adoptionRescanTimer);
      this.#adoptionRescanTimer = null;
    }
    if (this.#startupScanRetryTimer !== null) {
      clearTimeout(this.#startupScanRetryTimer);
      this.#startupScanRetryTimer = null;
    }
  }

  /** 清除各種重試的計時器與計數，以及公告待送出的狀態（帳本關閉或開啟失敗時）。 */
  #resetRecoveryRetries(): void {
    this.#clearRecoveryTimers();
    this.#announcementFailedAttempts = 0;
    this.#announcementLastError = null;
    this.#announcementResendScheduled = false;
    this.#announcementBacklog = [];
    this.#adoptionRescanNeeded = false;
    this.#adoptionRescanRunning = false;
    this.#adoptionRescanAttempts = 0;
    this.#notifyAdoptionRescanIdle();
    this.#recoveryFailedAttempts = 0;
    this.#recoveryNotBefore = 0;
    this.#startupScanFailure = null;
    this.#startupScanFailedAttempts = 0;
    this.#eventSubscriberFailures = null;
  }

  /**
   * 候選折疊（提案、覆核與 full-refold 採納共用）：以本體自報的 previous 檢查點狀態為基底（null 為
   * 創世），取 previous heads 之後到本體 heads 的條目（含無法解碼與控制事件），先以條目數、位元組數與
   * timestamp 判定觸發條件，成立才以 fold 時鐘＝本體 timestamp 折疊。不依賴目前 active/latest
   * 分支，也不設總期限。基底或條目取不到回 unavailable；本體 heads 之間有祖先關係（以與定稿前
   * 邊界準備相同的 frontierHeadAmongParents 判定）回 heads-not-antichain。
   */
  async #deriveCheckpointCandidateState(
    checkpoint: Pick<LedgerCheckpoint, 'timestamp' | 'log_head_cids' | 'previous_checkpoint_cid'>,
  ): Promise<
    | { kind: 'unavailable' }
    | { kind: 'heads-not-antichain' }
    | { kind: 'not-triggered'; entryCount: number }
    | {
        kind: 'folded';
        state: DerivedState;
        acceptedEntries: LogEntry[];
        entryCount: number;
      }
  > {
    const ports = this.#requirePorts();
    let base: DerivedState;
    let previousTimestamp: Timestamp | null = null;
    let entries: LogEntry[];
    let entryBytes: number;
    try {
      base = this.#genesisState();
      let previousHeads: readonly CID[] = [];
      if (checkpoint.previous_checkpoint_cid !== null) {
        const previous = await ports.checkpoints.load(checkpoint.previous_checkpoint_cid);
        if (previous === null) return { kind: 'unavailable' };
        const bytes = await ports.blocks.get(
          previous.derived_state_cid,
          BLOCK_FETCH_TIMEOUT_MS,
          LEDGER_DERIVED_STATE_MAX_BYTES,
        );
        if (bytes === null) return { kind: 'unavailable' };
        const canonical = encodeDerivedState(decodeDerivedState(bytes));
        if (!sameBytes(bytes, canonical) || cidOfBytes(canonical) !== previous.derived_state_cid)
          return { kind: 'unavailable' };
        base = decodeDerivedState(canonical);
        previousHeads = previous.log_head_cids;
        previousTimestamp = previous.timestamp;
      }
      entries =
        checkpoint.log_head_cids.length === 0
          ? []
          : await ports.log.entriesBetween(previousHeads, checkpoint.log_head_cids);
      entryBytes = await ports.log.entriesByteLength(entries.map(({ hash }) => hash));
    } catch {
      return { kind: 'unavailable' };
    }
    const heads = new Set<string>(checkpoint.log_head_cids);
    if (entries.some((entry) => frontierHeadAmongParents(entry.next ?? [], heads) !== null))
      return { kind: 'heads-not-antichain' };
    const entryCount = entries.length;
    if (
      checkpointTriggerSatisfied({
        previousTimestamp,
        timestamp: checkpoint.timestamp,
        entryCount,
        entryBytes,
      }) === null
    )
      return { kind: 'not-triggered', entryCount };
    const folded = await this.#foldEntries(base, entries, checkpoint.timestamp);
    return { kind: 'folded', ...folded, entryCount };
  }

  /**
   * quorum-follow 只信任已採納 previous state；本次 checkpoint state 只能推進下一 epoch。previous 是本機
   * 檢查點庫裡的檢查點。previous 由遠端公告採納時，採納已 pin 它的狀態塊；由本機定稿時，本 runtime
   * 提案或覆核過同一提案才在本機寫入並 pin 這個塊，其餘情形由定稿後的重建向內容儲存讀取這個塊。
   * 這裡以 BLOCK_FETCH_TIMEOUT_MS 讀取：本機沒有這個塊時由內容儲存向網路取塊，在檢查點序列內呼叫時
   * 序列等這一次讀取。
   */
  async #checkpointAuthorityState(previousCheckpointCid: CID | null): Promise<DerivedState | null> {
    if (previousCheckpointCid === null) return this.#genesisState();
    try {
      const ports = this.#requirePorts();
      const previous = await ports.checkpoints.load(previousCheckpointCid);
      if (previous === null) return null;
      const bytes = await ports.blocks.get(
        previous.derived_state_cid,
        BLOCK_FETCH_TIMEOUT_MS,
        LEDGER_DERIVED_STATE_MAX_BYTES,
      );
      if (bytes === null) return null;
      const canonical = encodeDerivedState(decodeDerivedState(bytes));
      if (!sameBytes(bytes, canonical) || cidOfBytes(canonical) !== previous.derived_state_cid)
        return null;
      return decodeDerivedState(canonical);
    } catch {
      return null;
    }
  }

  /** 取得 open ports；未 open 時 fail closed。 */
  #requirePorts(): LedgerPorts {
    if (this.#ports === null) throw new Error('ledger 未 open');
    return this.#ports;
  }

  /** 以目前 internal flags 套用共用業務 readiness 守門。 */
  #assertBusinessReady(): void {
    assertLedgerBusinessReady({
      open: this.#ports !== null,
      checkpointReconciliationPending: this.#checkpointReconciliationPending,
      checkpointConflict: this.#checkpointConflict,
      ingestFailure: this.#ingestFailure,
    });
  }

  /** 公開業務讀取在 drain 前後共用單一封閉式失敗就緒 contract。 */
  async #awaitBusinessReady(): Promise<void> {
    this.#assertBusinessReady();
    await this.#queue;
    this.#assertBusinessReady();
  }

  /** 狀態變更全走佇列（錯誤不斷鏈、向呼叫端傳遞） */
  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(work);
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * 條目落地（佇列內執行）：live 窗內走注入驗證＝即時 fold／通知的快閘；窗外
   * 走 fold 決定性守門。⭐live 拒收只擋「即時」——決定性去留由 #foldEntries 統一
   * 裁（refold 時與晚同步 peer 收斂一致；業務級量化拒收由各域 apply 守門落地）。
   * retryAttempt 只由 defer 重審 timer 帶入（>0），一般 onUpdate 觸發恆為 0。
   */
  async #applyEntry(entry: LogEntry, retryAttempt = 0): Promise<void> {
    const ports = this.#requirePorts();
    const stableHeads = await ports.log.heads();
    if (sameHeadSet(this.#foldFrontier, stableHeads)) return;
    let pending: LogEntry[];
    try {
      pending = (
        stableHeads.length === 0
          ? []
          : await ports.log.entriesBetween(this.#foldFrontier, stableHeads)
      ).filter(
        (candidate) =>
          !this.#acceptedEntries.has(candidate.hash) &&
          !this.#processedRejectedEntries.has(candidate.hash),
      );
    } catch (cause) {
      if (!(cause instanceof LedgerFrontierContinuityError)) throw cause;
      // P→A 已 fold 後，P→B sibling 到達形成 [A,B]；production continuity 正確拒絕
      // [A]→[A,B] 的增量差集，改由 checkpoint/genesis 對 stable full DAG refold。
      this.#enqueueRefoldedAnnouncements(await this.#rebuildInner(true));
      return;
    }
    let previous = this.#lastCanonicalEntry;
    if (
      pending.some((candidate) => {
        if (previous !== null && canonicalLedgerEntryOrder(candidate, previous) <= 0) return true;
        previous = candidate;
        return false;
      })
    ) {
      this.#enqueueRefoldedAnnouncements(await this.#rebuildInner(true));
      return;
    }
    for (const [index, candidate] of pending.entries()) {
      if (
        !(await this.#processIncrementalEntry(candidate, {
          // 只有 pending 尾端可以停住等重審；有後繼條目時 defer 直接交給 fold。
          tail: index === pending.length - 1,
          retryAttempt: candidate.hash === entry.hash ? retryAttempt : 0,
        }))
      )
        return;
    }
    this.#foldFrontier = stableHeads;
  }

  /**
   * 增量路徑改走全量 refold 時，新到的條目不會逐筆經過 #processIncrementalEntry；refold 範圍內的
   * 定稿公告（例如分區合併後另一分支的公告）在此送入採納佇列，與逐筆路徑相同。
   */
  #enqueueRefoldedAnnouncements(announcements: readonly LedgerCheckpointCertificateEvent[]): void {
    for (const announcement of announcements) this.#enqueueCheckpointAnnouncement(announcement);
  }

  /**
   * 全量重建（ingest recovery、明確同步、檢查點提交後）回傳的範圍內公告送進採納佇列：觸發 ingest
   * failure 的那一筆若是公告，沒有逐筆處理過，只會在這裡出現（issue 001510）。已採納的公告由採納
   * 流程以便宜的檢查結束，處理中的由公告鍵擋下。啟動掃描進行中時由該掃描讀同一段保留範圍，
   * 這裡不重複送。
   */
  #redriveRebuiltAnnouncements(announcements: readonly LedgerCheckpointCertificateEvent[]): void {
    if (this.#startupCheckpointScanActive) return;
    this.#enqueueRefoldedAnnouncements(announcements);
  }

  /** 驗證並處理單筆增量日誌項目；回傳 false＝尾端條目暫緩等重審、frontier 不推進。 */
  async #processIncrementalEntry(
    entry: LogEntry,
    position: { readonly tail: boolean; readonly retryAttempt: number },
  ): Promise<boolean> {
    const event = decodeLedgerEvent(entry.value);
    if (event === null) {
      this.#advanceCanonicalWatermark(entry, false);
      return true;
    }
    if (event.type === 'ledger-checkpoint-certificate') {
      this.#enqueueCheckpointAnnouncement(event as LedgerCheckpointCertificateEvent);
      this.#advanceCanonicalWatermark(entry, false);
      return true;
    }
    if (this.#checkpointConflict) {
      this.#advanceCanonicalWatermark(entry, false);
      return true;
    }
    const now = this.#now();
    if (CHECKPOINT_CONTROL_EVENT_TYPES.has(event.type)) {
      // 提案與投票：窗內先過標準時戳與簽章檢查，再由索引判定成員與收錄條件；不進業務 fold。
      const live =
        Math.abs(now - event.timestamp) > TOLERANCE_MS ||
        (this.#options.validateIncoming ?? defaultLiveValidator)(event, now, this.ledgerAddress)
          .kind !== 'reject';
      const index = this.#checkpointVoting;
      if (live && index !== null && this.#applyCheckpointVoting(index, event, entry.hash))
        this.#notifyCheckpointVoting({
          previousCheckpointCid: index.anchor,
          checkpointCid: this.#votedCheckpointCid(event),
        });
      this.#advanceCanonicalWatermark(entry, false);
      return true;
    }
    if (Math.abs(now - event.timestamp) <= TOLERANCE_MS) {
      const validate = this.#options.validateIncoming ?? defaultLiveValidator;
      const verdict = validate(event, now, this.ledgerAddress);
      if (verdict.kind === 'defer') {
        // 尾端且重審未用盡才暫緩；否則等同離開時間窗，交給 fold 決定性守門，
        // 不擋 canonical 順序在後的條目（最終去留與全量 refold 相同）。
        if (position.tail && this.#holdDeferredTail(entry, position.retryAttempt)) return false;
      } else if (verdict.kind !== 'accept') {
        this.#advanceCanonicalWatermark(entry, false);
        return true;
      }
    }
    const folded = foldLedgerEntrySafely(
      this.#state,
      event,
      entry.hash,
      this.#rulebook,
      now,
      this.ledgerAddress,
      this.#foldGuardCache,
    );
    if (!folded.accepted) {
      this.#advanceCanonicalWatermark(entry, false);
      return true;
    }
    this.#state = folded.state;
    this.#advanceCanonicalWatermark(entry, true);
    this.#flushAcceptedNotifications();
    return true;
  }

  /** 索引驗 base 單簽的方式：與 fold 守門相同，結果共用 fold 守門快取。 */
  #votingBaseVerifier(ledgerAddress: string): (event: LedgerEvent) => boolean {
    return (event) =>
      this.#foldGuardCache.resolve(event, ledgerAddress, () => foldGuard(event, ledgerAddress));
  }

  /** 套用一筆提案或投票事件到索引，回傳索引是否改變。 */
  #applyCheckpointVoting(
    index: CheckpointVotingIndex,
    event: LedgerEvent,
    entryHash: string,
  ): boolean {
    return applyCheckpointVotingEvent(
      index,
      event,
      entryHash,
      this.#votingBaseVerifier(index.ledgerAddress),
    );
  }

  /** 提案或投票事件所指的本體 CID（通知用）。 */
  #votedCheckpointCid(event: LedgerEvent): CID | null {
    if (event.type === 'ledger-checkpoint-signature')
      return (event as unknown as LedgerCheckpointSignatureEvent).checkpointCid;
    try {
      return checkpointBodyCid((event as unknown as LedgerCheckpointProposalEvent).checkpoint);
    } catch {
      return null;
    }
  }

  /** 推進 canonical entry 尾鍵，並追蹤 accepted notification 候選。 */
  #advanceCanonicalWatermark(entry: LogEntry, accepted: boolean): void {
    this.#releaseDeferTimer(entry.hash);
    this.#lastCanonicalEntry = entry;
    if (!accepted) {
      if (this.#processedRejectedEntries.size >= LRU_ENTRY_LIMIT)
        this.#processedRejectedEntries.clear();
      this.#processedRejectedEntries.add(entry.hash);
      return;
    }
    this.#acceptedEntries.set(entry.hash, entry);
    if (this.#acceptedEntries.size > LRU_ENTRY_LIMIT)
      throw new RangeError('accepted ledger notification window exceeds local log retention');
    if (!this.#notifiedEntryHashes.has(entry.hash))
      this.#pendingNotificationEntries.set(entry.hash, entry);
    this.#boundPendingNotifications();
  }

  /**
   * defer＝可恢復（base 未同步／視圖暖中）：尾端條目有界延遲重審，回傳是否暫緩。
   * 已有重審鏈時一般觸發不重排（計數不歸零、不疊鏈）；重審用盡回 false＝交給 fold。
   */
  #holdDeferredTail(entry: LogEntry, retryAttempt: number): boolean {
    if (retryAttempt === 0 && this.#deferTimers.has(entry.hash)) return true;
    const delays = this.#options.deferRetryDelaysMs ?? DEFER_RETRY_DELAYS_MS;
    const delay = delays[retryAttempt];
    if (delay === undefined) return false;
    clearTimeout(this.#deferTimers.get(entry.hash));
    // timer 觸發後到重審執行前仍保留鍵，期間的一般觸發不另開新鏈。
    const handle = setTimeout(() => {
      if (this.#ports === null) return;
      this.#enqueue(() => this.#applyEntry(entry, retryAttempt + 1)).catch(() => undefined);
    }, delay);
    this.#deferTimers.set(entry.hash, handle);
    return true;
  }

  /** 條目已推進 canonical 尾鍵（fold 或拒收）後，撤掉其殘留的 defer 重審鏈。 */
  #releaseDeferTimer(hash: string): void {
    const handle = this.#deferTimers.get(hash);
    if (handle === undefined) return;
    clearTimeout(handle);
    this.#deferTimers.delete(hash);
  }

  /** 撤掉全部 defer 重審鏈（close 或全量 refold 已涵蓋所有條目時）。 */
  #clearDeferTimers(): void {
    for (const handle of this.#deferTimers.values()) clearTimeout(handle);
    this.#deferTimers.clear();
  }

  /**
   * 開庫的初始重建。只有「最新檢查點的狀態塊取不到」不讓開庫失敗：在同一個佇列工作內標為 ingest
   * failure（業務讀寫與檢查點協定照常 fail-closed），再依退避表排重取，之後由 recovery 重建；通知
   * 基線到第一次成功的重建才建立，在那之前到達的條目併入基線、不補發。狀態塊的讀取經內容儲存埠
   * （createBlockAccess 的 get）：本機 bytes 與 CID 不符時，那一層刪除本機的塊並重取一次；讀取出錯
   * 時再讀一次。這之後取不到就回 null，所以這些情形也走「狀態塊取不到」這一條、開庫停在 recovery
   * 重取，故障摘要帶在錯誤訊息裡。其他失敗（log.heads() 與 checkpoints.getLatest()
   * 拋出的錯誤、走訪失敗、狀態塊無法解碼）照常拋出讓開庫失敗。
   */
  async #initialRebuild(ports: LedgerPorts): Promise<void> {
    try {
      await this.#enqueue(async () => {
        try {
          this.#redriveRebuiltAnnouncements(await this.#rebuildInner());
          this.#settleRecoveredState();
        } catch (cause) {
          if (cause instanceof LedgerCheckpointStateUnavailableError) this.#ingestFailure = cause;
          throw cause;
        }
      });
    } catch (cause) {
      if (!(cause instanceof LedgerCheckpointStateUnavailableError)) throw cause;
      this.#armIngestRecoveryRetry(ports);
    }
  }

  /**
   * 通知業務狀態可讀：啟動對帳完成、或 ingest failure 由成功的重建解除，且當下沒有其他擋下業務
   * 讀取的條件時呼叫（在 state 佇列內）。訂閱者拋錯不影響帳本。
   */
  #notifyBusinessReady(): void {
    if (!this.#notificationsReady()) return;
    for (const handler of [...this.#businessReadyHandlers]) {
      try {
        handler();
      } catch {
        // 訂閱者屬組裝層邊界；不得反向中斷帳本的重建或啟動對帳。
      }
    }
    this.#notifyStateRebuilt();
  }

  /** 通知 onStateRebuilt 的訂閱者（業務讀取被擋下時不通知）。訂閱者拋錯不影響帳本。 */
  #notifyStateRebuilt(): void {
    if (!this.#notificationsReady()) return;
    for (const handler of [...this.#stateRebuiltHandlers]) {
      try {
        handler();
      } catch {
        // 訂閱者屬組裝層邊界；不得反向中斷帳本的重建。
      }
    }
  }

  /**
   * 檢查點基底＋後續條目全量 refold（佇列序列化）。knownState 的 CID 等於重建時 latest 的狀態塊時，
   * 以它的 bytes 為基底，不向內容儲存取這個塊。
   */
  #rebuildFromCheckpoint(knownState: KnownCheckpointState | null = null): Promise<void> {
    return this.#enqueue(async () => {
      this.#redriveRebuiltAnnouncements(await this.#rebuildInner(false, knownState));
      this.#settleRecoveredState();
    });
  }

  /** 記下一代採納時驗過的涵蓋範圍；超過保留代數時捨棄最舊的。 */
  #recordAdoptionCoverage(
    checkpointCid: CID,
    previousCid: CID | null,
    entries: readonly LogEntry[],
  ): void {
    this.#adoptionCoverage.delete(checkpointCid);
    this.#adoptionCoverage.set(checkpointCid, { previousCid, entries });
    for (const oldest of this.#adoptionCoverage.keys()) {
      if (this.#adoptionCoverage.size <= ADOPTION_COVERAGE_MAX_GENERATIONS) break;
      this.#adoptionCoverage.delete(oldest);
    }
  }

  /** 由 checkpointCid 起沿前一代連續往回、暫存中還在的各代（由新到舊）。 */
  #unconsumedCoverageUpTo(checkpointCid: CID): CID[] {
    const chain: CID[] = [];
    let cursor: CID | null = checkpointCid;
    while (cursor !== null) {
      const coverage = this.#adoptionCoverage.get(cursor);
      if (coverage === undefined) break;
      chain.push(cursor);
      cursor = coverage.previousCid;
    }
    return chain;
  }

  /**
   * 以檢查點為基底重建前，把採納時重算驗過、被它涵蓋而本 runtime 還沒通知過的條目列入待通知並標為
   * 已涵蓋：已折疊而待通知的照舊保留，從未折疊的（ingest failure 期間到達）在此補上。已通知過的
   * 不列入——開庫時建立的通知基線就記在已通知集合裡，開庫前的歷史不會因此變成新事件；通知基線
   * 尚未建立時，接下來的 #commitFoldWatermark 會把這裡列入的一併清掉。送出統一由
   * #flushAcceptedNotifications 依 canonical order 進行。
   */
  #preserveValidatedCheckpointNotifications(entries: readonly LogEntry[]): void {
    for (const entry of entries) {
      if (this.#notifiedEntryHashes.has(entry.hash)) continue;
      if (!this.#pendingNotificationEntries.has(entry.hash))
        this.#pendingNotificationEntries.set(entry.hash, entry);
      this.#checkpointCoveredPendingNotifications.add(entry.hash);
    }
  }

  /** 從目前可達日誌重建推導狀態與索引，並依設定通知新採用事件。 */
  async #rebuildInner(
    emitNew = false,
    knownState: KnownCheckpointState | null = null,
  ): Promise<readonly LedgerCheckpointCertificateEvent[]> {
    const ports = this.#requirePorts();
    // 先固定 active log head；此後到達的 onUpdate 會排在本 refold 後增量套用，
    // 不得用 generation 將 snapshot watermark 之後的 durable entry 一併丟棄。
    const targetHeads = await ports.log.heads();
    const latest = await ports.checkpoints.getLatest();
    if (latest !== null) {
      const bytes =
        knownState?.cid === latest.checkpoint.derived_state_cid
          ? knownState.bytes
          : await ports.blocks.get(
              latest.checkpoint.derived_state_cid,
              BLOCK_FETCH_TIMEOUT_MS,
              LEDGER_DERIVED_STATE_MAX_BYTES,
            );
      // 已有檢查點時不退回創世重放：檢查點之前的條目可能已被本機淘汰，由 recovery 重試再取狀態塊。
      if (bytes === null)
        throw new LedgerCheckpointStateUnavailableError(
          latest.cid,
          ports.blocks.localReadFailureOf?.(latest.checkpoint.derived_state_cid) ?? null,
        );
      // 檢查點狀態所記的規則 epoch 必須在本機規則簿內，否則其後的條目一筆都折不了：在換上這份
      // 狀態之前以固定代碼失敗（開庫時使 open 失敗；執行中使重建失敗並留在 ingest recovery）。
      const authority = decodeDerivedState(bytes);
      assertKnownRuleEpoch(
        authority.deriveRuleEpoch,
        this.#rulebook.eras.map((era) => era.id),
      );
      if (this.#checkpointConflict) {
        this.#state = authority;
        this.#withdrawCoverageBasis(ports);
        this.#replaceCheckpointVoting(null);
        this.#commitFoldWatermark(targetHeads, [], [], emitNew);
        return [];
      }
      const entries =
        targetHeads.length === 0 || sameHeadSet(targetHeads, latest.checkpoint.log_head_cids)
          ? []
          : await ports.log.entriesBetween(latest.checkpoint.log_head_cids, targetHeads);
      const folded = await this.#foldEntries(authority, entries, this.#now());
      this.#state = folded.state;
      this.#coverageBasisCandidate = {
        source: latest.cid,
        basis: {
          appliedEventKeys: authority.appliedEventKeys,
          derivedAt: authority.derivedAt,
          logHeads: latest.checkpoint.log_head_cids,
        },
      };
      this.#offerCoverageBasis();
      this.#replaceCheckpointVoting(
        this.#buildVotingIndex(latest, authority, folded.controlEntries, ports.log.address),
        latest.checkpoint.log_head_cids,
      );
      // 基底與它之前連續幾代尚未取用的涵蓋範圍：其中還沒通知過的條目在換上新的已接受集合前列入
      // 待通知並標為已涵蓋，重建成功後這幾份暫存即釋放。
      const covered = this.#unconsumedCoverageUpTo(latest.cid);
      for (const cid of covered)
        this.#preserveValidatedCheckpointNotifications(this.#adoptionCoverage.get(cid)!.entries);
      this.#notifiedEventKeys.advance(latest.cid);
      this.#commitFoldWatermark(targetHeads, entries, folded.acceptedEntries, emitNew);
      for (const cid of covered) this.#adoptionCoverage.delete(cid);
      this.#notifyStateRebuilt();
      return folded.announcements;
    }
    if (this.#checkpointConflict) {
      this.#state = this.#genesisState();
      this.#withdrawCoverageBasis(ports);
      this.#replaceCheckpointVoting(null);
      this.#commitFoldWatermark(targetHeads, [], [], emitNew);
      return [];
    }
    const entries = targetHeads.length === 0 ? [] : await ports.log.entriesBetween([], targetHeads);
    const genesis = this.#genesisState();
    const folded = await this.#foldEntries(genesis, entries, this.#now());
    this.#state = folded.state;
    this.#coverageBasisCandidate = {
      source: null,
      basis: {
        appliedEventKeys: genesis.appliedEventKeys,
        derivedAt: genesis.derivedAt,
        logHeads: [],
      },
    };
    this.#offerCoverageBasis();
    this.#replaceCheckpointVoting(
      this.#buildVotingIndex(null, genesis, folded.controlEntries, ports.log.address),
    );
    this.#notifiedEventKeys.advance(null);
    this.#commitFoldWatermark(targetHeads, entries, folded.acceptedEntries, emitNew);
    this.#notifyStateRebuilt();
    return folded.announcements;
  }

  /**
   * 把涵蓋依據的候選交給 log（{@link EventLogStore.setAdmissionCoverageBasis}）：只在本次開啟期間已
   * 確認本機不再落後之後才交，同一代只交一次。還沒確認時讀一次同步狀態，確認不再落後就交，否則
   * （有同步狀態可讀時）排一次重讀；沒有同步狀態的節點要等本執行期採納或定稿了檢查點。
   * 依據到位之前，事件日誌裡條目已不在本機、或開庫時就已是孤兒的待涵蓋紀錄不重建；其中單簽事件
   * 已低於只看本機時鐘的年齡下限的轉 event-expired，其餘保留到依據到位再判定。
   */
  #offerCoverageBasis(): void {
    const ports = this.#ports;
    const candidate = this.#coverageBasisCandidate;
    if (ports === null || candidate === null) return;
    if (!this.#coverageBasisConfirmed) {
      let sync: LedgerSyncStatus | undefined;
      try {
        sync = ports.syncStatus?.();
      } catch {
        sync = undefined;
      }
      if (!syncConfirmsNotBehind(sync)) {
        this.#armCoverageBasisPoll(ports);
        return;
      }
      this.#coverageBasisConfirmed = true;
    }
    if (this.#deliveredCoverageBasisSource === candidate.source) return;
    if (this.#coverageBasisPull !== 'settled' && ports.entriesPullIdle !== undefined) {
      this.#awaitEntriesPull(ports, ports.entriesPullIdle);
      return;
    }
    this.#deliveredCoverageBasisSource = candidate.source;
    ports.log.setAdmissionCoverageBasis?.(candidate.basis);
  }

  /**
   * 第一次交出依據前等條目拉取閒置一次，至多 COVERAGE_BASIS_PULL_IDLE_TIMEOUT_MS；拉取失敗也算結束。
   * 結束後重新嘗試交出。已在等待時不重複等。
   */
  #awaitEntriesPull(ports: LedgerPorts, idle: () => Promise<void>): void {
    if (this.#coverageBasisPull !== 'idle') return;
    this.#coverageBasisPull = 'waiting';
    const settle = (): void => {
      if (this.#ports !== ports || this.#coverageBasisPull !== 'waiting') return;
      if (this.#coverageBasisPullTimer !== null) clearTimeout(this.#coverageBasisPullTimer);
      this.#coverageBasisPullTimer = null;
      this.#coverageBasisPull = 'settled';
      this.#offerCoverageBasis();
    };
    this.#coverageBasisPullTimer = setTimeout(settle, COVERAGE_BASIS_PULL_IDLE_TIMEOUT_MS);
    let waiting: Promise<void>;
    try {
      waiting = idle();
    } catch {
      waiting = Promise.resolve();
    }
    void waiting.then(settle, settle);
  }

  /** 有同步狀態可讀時排一次重讀；已有排定的重讀時不重複排。 */
  #armCoverageBasisPoll(ports: LedgerPorts): void {
    if (ports.syncStatus === undefined || this.#coverageBasisTimer !== null) return;
    this.#coverageBasisTimer = setTimeout(() => {
      this.#coverageBasisTimer = null;
      if (this.#ports === ports) this.#offerCoverageBasis();
    }, COVERAGE_BASIS_SYNC_POLL_MS);
  }

  /** 衝突隔離：撤除交給 log 的涵蓋依據並清掉候選（之後的重建再建立）。 */
  #withdrawCoverageBasis(ports: LedgerPorts): void {
    this.#coverageBasisCandidate = null;
    if (this.#deliveredCoverageBasisSource !== undefined)
      ports.log.setAdmissionCoverageBasis?.(null);
    this.#deliveredCoverageBasisSource = undefined;
  }

  /** 清除涵蓋依據的候選、確認狀態與重讀計時器（帳本關閉或開啟失敗時）。 */
  #resetCoverageBasis(): void {
    if (this.#coverageBasisTimer !== null) clearTimeout(this.#coverageBasisTimer);
    this.#coverageBasisTimer = null;
    if (this.#coverageBasisPullTimer !== null) clearTimeout(this.#coverageBasisPullTimer);
    this.#coverageBasisPullTimer = null;
    this.#coverageBasisPull = 'idle';
    this.#coverageBasisCandidate = null;
    this.#coverageBasisConfirmed = false;
    this.#deliveredCoverageBasisSource = undefined;
  }

  /**
   * 以錨（最新已採納檢查點，null 為創世）、其治理狀態與錨之後的控制事件建立待定稿索引。
   */
  #buildVotingIndex(
    latest: { cid: CID; checkpoint: LedgerCheckpoint } | null,
    authority: DerivedState,
    controlEntries: readonly CheckpointVotingEntry[],
    ledgerAddress: string,
  ): CheckpointVotingIndex {
    return buildCheckpointVotingIndex(
      {
        ledgerAddress,
        anchor: latest?.cid ?? null,
        roundAnchor: checkpointRoundAnchor({
          previousCheckpoint: latest?.checkpoint ?? null,
          authorityDerivedAt: authority.derivedAt,
        }),
        signers: this.#authorizedSignerSet(authority),
        authoritySince: authoritySinceAfter(latest),
      },
      controlEntries,
      this.#votingBaseVerifier(ledgerAddress),
    );
  }

  /**
   * 換上新的待定稿索引並通知 observers，同時把保留判定依據交給 log：本代簽署者、索引的錨與錨的
   * heads（anchorHeads，創世為 null），提案是否已保留則每次判定即時查這份索引。索引為 null（衝突
   * 隔離）時撤除依據。全量重建、定稿與採納後的重建都經過這裡，錨或簽署者名單變動時依據隨之更新。
   */
  #replaceCheckpointVoting(
    index: CheckpointVotingIndex | null,
    anchorHeads: readonly string[] | null = null,
  ): void {
    this.#checkpointVoting = index;
    this.#ports?.log.setReservedControlAuthority?.(
      index === null
        ? null
        : createLedgerReservedControlAuthority({
            anchor: index.anchor,
            anchorHeads,
            signers: index.signers,
            retainsProposal: (checkpointCid) => index.proposals.has(checkpointCid),
          }),
    );
    if (index !== null)
      this.#notifyCheckpointVoting({ previousCheckpointCid: index.anchor, checkpointCid: null });
  }

  /** 原子替換 fold frontier/accepted 索引並決定可通知 entries。 */
  #commitFoldWatermark(
    targetHeads: readonly string[],
    entries: readonly LogEntry[],
    acceptedEntries: readonly LogEntry[],
    emitNew: boolean,
  ): void {
    this.#clearDeferTimers();
    this.#lastCanonicalEntry = entries.at(-1) ?? null;
    this.#foldFrontier = targetHeads.length === 0 ? [] : canonicalizeLedgerHeadCids(targetHeads);
    this.#acceptedEntries.clear();
    this.#processedRejectedEntries.clear();
    for (const entry of acceptedEntries) this.#acceptedEntries.set(entry.hash, entry);
    if (this.#acceptedEntries.size > LRU_ENTRY_LIMIT)
      throw new RangeError('accepted ledger notification window exceeds local log retention');

    if (this.#checkpointConflict) {
      this.#pendingNotificationEntries.clear();
      this.#checkpointCoveredPendingNotifications.clear();
    } else {
      for (const hash of this.#pendingNotificationEntries.keys())
        if (
          !this.#acceptedEntries.has(hash) &&
          !this.#checkpointCoveredPendingNotifications.has(hash)
        )
          this.#pendingNotificationEntries.delete(hash);
      for (const [hash, entry] of this.#acceptedEntries)
        if (!this.#notifiedEntryHashes.has(hash)) this.#pendingNotificationEntries.set(hash, entry);
      this.#boundPendingNotifications();
    }
    for (const hash of this.#notifiedEntryHashes)
      if (
        !this.#acceptedEntries.has(hash) &&
        !this.#checkpointCoveredPendingNotifications.has(hash)
      )
        this.#notifiedEntryHashes.delete(hash);

    if (!this.#notificationBaselineEstablished) {
      // open 前已存在的 durable history 是 baseline，不可在 open timeout 後補送成 live event。
      this.#pendingNotificationEntries.clear();
      this.#checkpointCoveredPendingNotifications.clear();
      this.#notifiedEntryHashes.clear();
      for (const hash of this.#acceptedEntries.keys()) this.#notifiedEntryHashes.add(hash);
      this.#notificationBaselineEstablished = true;
      return;
    }
    if (emitNew || this.#notificationsReady()) this.#flushAcceptedNotifications();
  }

  /** 判斷 baseline、reconciliation 與 ingest 狀態是否允許事件通知。 */
  #notificationsReady(): boolean {
    return (
      this.#ports !== null &&
      !this.#checkpointReconciliationPending &&
      !this.#checkpointConflict &&
      this.#ingestFailure === null
    );
  }

  /**
   * canonical 已接受減已通知 flush；就緒轉換與呼叫都在 state queue 執行。同一個事件（事件鍵相同）
   * 已由另一筆條目通知過時不再呼叫訂閱者，條目照樣記為已通知。
   */
  #flushAcceptedNotifications(): void {
    if (!this.#notificationsReady()) return;
    const pending = [...this.#pendingNotificationEntries.values()].sort(canonicalLedgerEntryOrder);
    for (const entry of pending) {
      if (
        !this.#acceptedEntries.has(entry.hash) &&
        !this.#checkpointCoveredPendingNotifications.has(entry.hash)
      ) {
        this.#pendingNotificationEntries.delete(entry.hash);
        continue;
      }
      if (this.#notifiedEntryHashes.has(entry.hash)) {
        this.#pendingNotificationEntries.delete(entry.hash);
        this.#checkpointCoveredPendingNotifications.delete(entry.hash);
        continue;
      }
      const event = decodeLedgerEvent(entry.value);
      if (event === null || CHECKPOINT_CONTROL_EVENT_TYPES.has(event.type)) {
        this.#pendingNotificationEntries.delete(entry.hash);
        this.#checkpointCoveredPendingNotifications.delete(entry.hash);
        continue;
      }
      const eventKey = ledgerEventKey(entry.value);
      if (eventKey === null || !this.#notifiedEventKeys.has(eventKey)) this.#notifyEvent(event);
      if (eventKey !== null) this.#notifiedEventKeys.record(eventKey);
      this.#notifiedEntryHashes.add(entry.hash);
      this.#pendingNotificationEntries.delete(entry.hash);
      this.#checkpointCoveredPendingNotifications.delete(entry.hash);
    }
  }

  /**
   * 逐一通知 onEvent 訂閱者。訂閱者彼此隔離：某一個拋出例外時記入 eventSubscriberFailures，
   * 其餘訂閱者照常收到，呼叫端照常把該筆條目記為已通知。通知以開始時的訂閱者清單為準：
   * 通知途中退訂的訂閱者這一輪照常收到，途中新訂閱的這一輪不收到。
   */
  #notifyEvent(event: LedgerEvent): void {
    for (const handler of [...this.#handlers]) {
      try {
        handler(event);
      } catch (cause) {
        this.#eventSubscriberFailures = {
          count: (this.#eventSubscriberFailures?.count ?? 0) + 1,
          lastError: cause instanceof Error ? cause : new Error(String(cause)),
        };
      }
    }
  }

  /**
   * 待通知緩衝不超過本機 log 上限。超過時由最早列入的開始，捨棄已不在已接受集合、只靠檢查點涵蓋
   * 標記留著的條目（它們不再補通知），直到回到上限內。已接受集合本身受同一上限約束，其餘待通知的
   * 條目都在其中，所以捨棄後必在上限內，不會因此進入 ingest failure。
   */
  #boundPendingNotifications(): void {
    for (const hash of this.#pendingNotificationEntries.keys()) {
      if (this.#pendingNotificationEntries.size <= LRU_ENTRY_LIMIT) return;
      if (this.#acceptedEntries.has(hash)) continue;
      this.#pendingNotificationEntries.delete(hash);
      this.#checkpointCoveredPendingNotifications.delete(hash);
    }
  }

  /** 從部署注入 trust root 或 canonical 預設建立全新 fold 起點。 */
  #genesisState(): DerivedState {
    if (this.#options.initialCheckpointProof !== undefined) {
      if (this.#resolvedInitialCheckpointState === null)
        throw new Error('initial checkpoint proof has not been verified');
      return this.#resolvedInitialCheckpointState;
    }
    return this.#options.genesisState?.() ?? emptyDerivedState();
  }

  /**
   * fold 統一守門（決定性）：shape／單簽 timeless 驗章／未來時戳（> fold 時鐘）
   * 排除——未來戳若放行會把 consensus clock 推去未來、癱瘓全部 time-based derive；
   * 各誠實 peer 於各自 fold 時刻做同判定＝時間推進下收斂（近未來戳＝檢查點重算
   * 兩造可能短暫不一致→拒簽重試、fail-closed）。
   * 迴圈每段至多連續佔用 FOLD_SLICE_BUDGET_MS，段與段之間讓出執行緒；條目集合、fold 時鐘與
   * ledgerAddress 都在進入時固定，累積狀態只存在區域變數，讓出期間到達的條目不會混入本次折疊。
   */
  async #foldEntries(
    base: DerivedState,
    entries: readonly LogEntry[],
    now: Timestamp,
  ): Promise<{
    state: DerivedState;
    acceptedEntries: LogEntry[];
    controlEntries: CheckpointVotingEntry[];
    announcements: LedgerCheckpointCertificateEvent[];
  }> {
    // close 會在折疊讓出期間清掉 ports；chain identity 取進入時的值，不隨之變成空字串
    // （空字串不是合法位址，單簽守門算簽署摘要時會拋 TypeError，使本次折疊中途失敗）。
    const ledgerAddress = this.ledgerAddress;
    let state = base;
    const acceptedEntries: LogEntry[] = [];
    const controlEntries: CheckpointVotingEntry[] = [];
    const announcements: LedgerCheckpointCertificateEvent[] = [];
    let sliceStartedAt = performance.now();
    for (const entry of entries) {
      if (performance.now() - sliceStartedAt >= FOLD_SLICE_BUDGET_MS) {
        await yieldToEventLoop();
        sliceStartedAt = performance.now();
      }
      const event = decodeLedgerEvent(entry.value);
      if (event === null) continue;
      // 提案與投票不進業務 fold，另交給待定稿索引；同一次走訪收集，不重複解碼。
      if (
        event.type === 'ledger-checkpoint-proposal' ||
        event.type === 'ledger-checkpoint-signature'
      ) {
        controlEntries.push({ entry, event });
        continue;
      }
      // 定稿公告同樣不進業務 fold；收集起來供呼叫端送入採納佇列。
      if (event.type === 'ledger-checkpoint-certificate') {
        announcements.push(event as LedgerCheckpointCertificateEvent);
        continue;
      }
      const folded = foldLedgerEntrySafely(
        state,
        event,
        entry.hash,
        this.#rulebook,
        now,
        ledgerAddress,
        this.#foldGuardCache,
      );
      if (folded.accepted) {
        state = folded.state;
        acceptedEntries.push(entry);
      }
    }
    return { state, acceptedEntries, controlEntries, announcements };
  }

  /**
   * 檢查點狀態成形（proposer 與 reviewAndSign 共用＝重算可逐位比對）：先對時間窗
   * 結構 GC（recentMatchCombos／recentPrizedMatches／ugcUsageStats[].lastRoyaltyAtByPlayer／
   * monthlyFlowsByMonth
   * 修剪過窗 entry；純函式、讀點自帶窗過濾＝不影響任何判定；settledMatchIds 為
   * 冪等閘持久集、永不逐出）與 fold 去重鍵（appliedEventKeys，以 derivedAt − W 修剪，
   * LEDGER-R-124），接著以本體的時戳、前一檢查點與 log heads 執行規則簿的成形步驟（讀得到這次要
   * 移入 cold 的比賽），再 hot/cold 以 consensusNow（＝state.derivedAt）
   * 分桶（保留範圍見 retainedMatchIds）、其餘比賽併既有 cold partition 成新塊；基線 fromCheckpoint＝
   * previous、套用計數歸零。GC 窗長與 hot 保留窗皆讀 state 的 epoch 化治理
   * config——proposer 與 reviewer 對同一 base 必得同結果。
   */
  async #buildCheckpointState(
    base: DerivedState,
    body: Pick<LedgerCheckpoint, 'timestamp' | 'log_head_cids' | 'previous_checkpoint_cid'>,
  ): Promise<Result<{ state: DerivedState; coldBlocks: { cid: CID; bytes: Uint8Array }[] }>> {
    const ports = this.#requirePorts();
    // 檢查點時 GC（共識時鐘＝derivedAt、禁牆鐘）：兩端同式修剪＝derived_state_cid 可逐位比對
    const gcTrimmed = gcExpiredWindowEntries(base, base.derivedAt);
    // LEDGER-R-124：去重鍵以 derivedAt − W 修剪（不改變判定，年齡下限本來就擋下這些事件）
    const trimmed = formCheckpointState(
      {
        ...gcTrimmed,
        appliedEventKeys: pruneAppliedEventKeys(gcTrimmed.appliedEventKeys, gcTrimmed.derivedAt),
      },
      {
        timestamp: body.timestamp,
        previousCheckpointCid: body.previous_checkpoint_cid,
        logHeadCids: body.log_head_cids,
      },
      this.#rulebook,
    );
    const { hot, cold } = bucketMatchesForCold(
      trimmed.match.recentMatches,
      trimmed.derivedAt,
      trimmed.economyConfig.hot_match_quarters,
    );
    const coldMap = new Map(trimmed.coldMatchPartitions);
    const coldBlocks: { cid: CID; bytes: Uint8Array }[] = [];
    for (const [key, bucket] of cold) {
      const merged = new Map(bucket);
      const existingCid = coldMap.get(key);
      if (existingCid !== undefined) {
        const existingBytes = await ports.blocks.get(
          existingCid,
          BLOCK_FETCH_TIMEOUT_MS,
          LEDGER_COLD_PARTITION_MAX_BYTES,
        );
        if (existingBytes === null)
          return err(new Error(`checkpoint：既有 cold partition ${key} 塊不可得、無法安全合併`));
        for (const [matchId, record] of decodeColdPartition(existingBytes).matchRecords)
          if (!merged.has(matchId)) merged.set(matchId, record);
      }
      const bytes = encodeColdPartition({ partitionKey: key, matchRecords: merged });
      const cid = cidOfBytes(bytes);
      coldBlocks.push({ cid, bytes });
      coldMap.set(key, cid);
    }
    return ok({
      state: {
        ...trimmed,
        match: { ...trimmed.match, recentMatches: hot },
        coldMatchPartitions: coldMap,
        fromCheckpoint: body.previous_checkpoint_cid,
        eventsAppliedSinceCheckpoint: 0,
      },
      coldBlocks,
    });
  }

  /** 在指定期限內執行非同步工作；逾時時中止並回報期限錯誤。 */
  async #withDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
    const remaining = deadline - this.#now();
    if (remaining <= 0) throw new Error('deadline exceeded');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('deadline exceeded')), remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
