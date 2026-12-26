import { Protocol } from '@open4wd/system-constants';
import type {
  LedgerAdmissionActivity,
  LedgerAdmissionNotice,
  LedgerAdmissionPhase,
} from '@open4wd/interfaces';
import type { PreparedCommitResult, PreparedLedgerEntry } from './bounded-events-database';
import {
  LEDGER_ADMISSION_V1,
  LEDGER_EVENT_NOT_ADMISSIBLE,
  LedgerAdmissionPermanentError,
  sealLedgerEntry,
  type LedgerAdmissionScheme,
  type LedgerOrbitBaseEntry,
  type SealedLedgerEntry,
} from './ledger-entry-admission';
import {
  LedgerAdmissionOutboxQuotaError,
  decodeLedgerAdmissionEvent,
  encodeLedgerAdmissionEvent,
  isLedgerAdmissionOutboxActive,
  ledgerAdmissionAwaitingCoverageFull,
  ledgerAdmissionOutboxQuotaFailure,
  ledgerAdmissionOutboxUsage,
  type LedgerAdmissionOutbox,
  type LedgerAdmissionOutboxPatch,
  type LedgerAdmissionOutboxRecord,
} from './ledger-admission-outbox';
import type { AdmissionMiner } from './ledger-admission-miner';
import {
  appliedEventAgeFloor,
  appliedEventKeyFromEventKey,
  appliedEventKeysHas,
  type AppliedEventKeySet,
} from './applied-event-keys';
import { MULTISIG_EVENT_TYPES } from './derived-state';
import {
  isCheckpointAnnouncementValue,
  isCheckpointControlEventValue,
} from './ledger-reserved-control';
import { recoveryRetryDelayMs } from './ledger-retry-delays';

export type {
  LedgerAdmissionActivity,
  LedgerAdmissionNotice,
  LedgerAdmissionPhase,
} from '@open4wd/interfaces';

/** Writer 在 enqueue、cancel、retry 與終止邊界的穩定錯誤碼。 */
export type LedgerAdmissionWriterCode =
  | 'queue-full'
  | 'outbox-full'
  | 'retry-pending'
  | 'permanent-reject'
  | 'cancelled'
  | 'closed'
  /** 不保留紀錄的寫入提交失敗：沒有任何紀錄留下，原因在 cause，由呼叫端自行重試。 */
  | 'not-retained';

/** 單筆寫入的選項。 */
export interface LedgerAdmissionWriteOptions {
  /**
   * 設為 false 時這筆寫入不經過事件日誌：提交失敗（含切面容量拒絕）不留任何紀錄、不由寫入器重送，
   * 也不受日誌名額阻擋；錯誤以 `not-retained`（原因在 cause）或 `permanent-reject` 回給呼叫端。
   * 給重試由帳本層自行驅動的檢查點控制事件使用；提交前中斷時這筆寫入就此消失，
   * 呼叫端必須能重新產生它。預設 true。
   */
  readonly retainOnFailure?: boolean;
}

/** 帶可供 UI/恢復流程分流 code 的 writer error。 */
export class LedgerAdmissionWriterError extends Error {
  constructor(
    readonly code: LedgerAdmissionWriterCode,
    options?: ErrorOptions,
  ) {
    super(`ledger Admission writer: ${code}`, options);
    this.name = 'LedgerAdmissionWriterError';
  }
}

/** Prepare/commit entry 並管理暫時 protection owner 的 database 介面。 */
export interface PreparedLedgerDatabase {
  prepare(value: unknown): Promise<PreparedLedgerEntry>;
  commitPrepared(bytes: Uint8Array, cid: string): Promise<PreparedCommitResult>;
  releasePrepared(owner: string): Promise<void>;
}

type SealEntry = (
  baseEntry: LedgerOrbitBaseEntry,
  nonce: Uint8Array,
  scheme: LedgerAdmissionScheme,
) => Promise<SealedLedgerEntry>;

/** 排一個計時器並回傳取消函式；預設以 setTimeout 實作。 */
export type LedgerAdmissionTimerScheduler = (callback: () => void, delayMs: number) => () => void;

/** 建立可靠 admission writer 的 database、事件日誌與 miner 依賴。 */
export interface LedgerAdmissionWriterOptions {
  readonly database: PreparedLedgerDatabase;
  readonly outbox: LedgerAdmissionOutbox;
  readonly miner: AdmissionMiner;
  readonly admissionScheme?: LedgerAdmissionScheme;
  readonly now?: () => number;
  /** 單元測試 seam；production 一律使用 sealLedgerEntry。 */
  readonly sealEntry?: SealEntry;
  /** 退避重送的計時器；省略時使用 setTimeout。 */
  readonly scheduleTimer?: LedgerAdmissionTimerScheduler;
  /**
   * 本執行期 Orbit identity 的 publicKey，也就是自己條目的 `clock.id`（LEDGER-R-107：clock id 等於
   * entry.key 等於 identity.publicKey）。省略時不重新建立任何孤兒。
   */
  readonly writerKey?: string;
  /** 條目目前相對於檢查點切面的狀態；重送前與孤兒重新建立前以它判斷條目是否已提交或已涵蓋。 */
  readonly entryStatus?: (hash: string) => LedgerEntryCutStatus;
  /**
   * 涵蓋依據是否就是本機目前檢查點邊界那一代的狀態（依據的 logHeads 與邊界相同）。判定「條目已被
   * 涵蓋、事件鍵卻不在集合內」只用這樣的依據；省略時一律視為是。
   */
  readonly coverageBasisCurrent?: (basis: LedgerAdmissionCoverageBasis) => boolean;
}

/**
 * 涵蓋依據：最新已採納檢查點狀態（尚無檢查點時為創世狀態）的 fold 去重集合與 derivedAt，以及那一代
 * 的 log heads（創世為空）。由帳本層在本機確認不再落後（同步比對確認、或本執行期採納了檢查點）之後
 * 交給寫入器，之後每換上新的一代再交一次。寫入器以它判定事件是否已被套用，並推算 fold 的年齡下限。
 */
export interface LedgerAdmissionCoverageBasis {
  readonly appliedEventKeys: AppliedEventKeySet;
  readonly derivedAt: number;
  readonly logHeads: readonly string[];
}

/**
 * 條目已被檢查點涵蓋的紀錄的處置：remove＝移除；expired＝轉永久失敗（event-expired）並提示；
 * defer＝保留，等目前這一代的涵蓋依據到位再判定。
 */
type CoveredDisposition = 'remove' | 'expired' | 'defer';

/**
 * 條目相對於檢查點切面的狀態：已被最新已採納檢查點涵蓋（含其 heads）為 covered，在 S 內、尚未
 * 涵蓋為 live，孤兒為 orphan，其餘（含本機沒有）為 unknown。
 */
export type LedgerEntryCutStatus = 'covered' | 'live' | 'orphan' | 'unknown';

/** 交給寫入器重新建立的孤兒條目（取自 orbit-log 的孤兒通知）。 */
export interface OrphanedLedgerEntry {
  readonly hash: string;
  readonly value: unknown;
  readonly clock: { readonly id: string };
}

interface Intent {
  readonly value: unknown;
  readonly resolve: (hash: string) => void;
  readonly reject: (error: unknown) => void;
  /** 不經過事件日誌的寫入（{@link LedgerAdmissionWriteOptions.retainOnFailure} 為 false）。 */
  readonly volatile?: boolean;
  /** 自己已提交、之後成為孤兒的條目 CID：以同一事件重新建立。 */
  readonly orphanHash?: string;
}

/** 一輪重送的條件；同時有多個觸發時合併（任一為 true 即為 true）。 */
interface ResendPass {
  /** 開庫還原：日誌讀取失敗時拋給 recover 的呼叫端。 */
  readonly startup: boolean;
  /** 不理會退避間隔。 */
  readonly ignoreBackoff: boolean;
  /** 待送出名額已滿時不理會退避間隔（寫入前觸發：不讓使用者的寫入卡在計時器後面）。 */
  readonly forceWhenFull: boolean;
  /** 先移除條目已被檢查點涵蓋的待涵蓋紀錄。 */
  readonly releaseCovered: boolean;
}

const STARTUP_PASS: ResendPass = Object.freeze({
  startup: true,
  ignoreBackoff: true,
  forceWhenFull: true,
  releaseCovered: false,
});
const WRITE_PASS: ResendPass = Object.freeze({
  startup: false,
  ignoreBackoff: false,
  forceWhenFull: true,
  releaseCovered: false,
});
const CHECKPOINT_PASS: ResendPass = Object.freeze({
  startup: false,
  ignoreBackoff: false,
  forceWhenFull: false,
  releaseCovered: true,
});
const TIMER_PASS: ResendPass = Object.freeze({
  startup: false,
  ignoreBackoff: true,
  forceWhenFull: true,
  releaseCovered: false,
});
/**
 * 開庫後於背景執行的還原輪：日誌已在開庫時讀過一次（讀不出來時開庫失敗），這一輪的讀取失敗與
 * 執行期的觸發一樣只排退避。
 */
const BACKGROUND_RECOVERY_PASS: ResendPass = TIMER_PASS;
/**
 * 涵蓋依據交付後的一輪，以及上一輪因待送出名額只轉回一部分待重建紀錄時接著的一輪：同一輪內先
 * 整理（移除已涵蓋、移出超齡、轉回待送出），再送出；送出與檢查點觸發一樣遵守退避間隔（整理不受
 * 退避影響）。接著的那一輪排在一輪全部送完、退避已清除之後。
 */
const BASIS_PASS: ResendPass = Object.freeze({
  startup: false,
  ignoreBackoff: false,
  forceWhenFull: false,
  releaseCovered: false,
});

function mergePasses(left: ResendPass | null, right: ResendPass): ResendPass {
  if (left === null) return right;
  return {
    startup: left.startup || right.startup,
    ignoreBackoff: left.ignoreBackoff || right.ignoreBackoff,
    forceWhenFull: left.forceWhenFull || right.forceWhenFull,
    releaseCovered: left.releaseCovered || right.releaseCovered,
  };
}

/** 同一寫入意圖被切面拒絕（stale-parent）後最多重新建立的次數；超過就停在 retry-pending。 */
export const LEDGER_ADMISSION_MAX_REBUILDS = 3;

const STALE_PARENT = 'stale-parent';
/** 待送出紀錄超過保留期、轉為永久失敗時的原因碼。 */
export const LEDGER_ADMISSION_RETRY_EXPIRED = 'retry-expired';
/** 重送的事件時戳已超出 P2P 時戳容許範圍時，活動狀態帶的 code（照常送出）。 */
export const LEDGER_ADMISSION_DELAYED_EVENT = 'delayed-event';
/**
 * 事件時戳已低於 fold 可套用的年齡下限（LEDGER-R-124）的推算值、不送出也不重新建立時的原因碼：這樣
 * 的條目即使提交，fold 也不會套用。多簽事件不受年齡下限約束，不會得到這個原因碼。
 */
export const LEDGER_ADMISSION_EVENT_EXPIRED = 'event-expired';
/** 同一事件已有待送出紀錄時，再次寫入回的 retry-pending 所帶的原因碼（不另做一次嘗試）。 */
export const LEDGER_ADMISSION_ALREADY_PENDING = 'already-pending';

/**
 * 只與單筆紀錄有關的暫時失敗原因碼：重送時這一筆留在待送出，同一輪繼續處理其他紀錄。分類依據是
 * 原因是否只來自這筆事件本身（目前只有 prepare 的准入檢查不通過）；網路、帳本未開啟或未就緒、
 * 切面容量、名額、儲存失敗、挖礦逾時、切面拒絕用完重建次數等都可能影響每一筆，屬整體性失敗，
 * 停止這一輪並退避。
 */
const RECORD_LEVEL_CODES = new Set<string>([LEDGER_EVENT_NOT_ADMISSIBLE]);

const PERMANENT_CODES = new Set([
  'entry-too-large',
  'non-canonical-entry',
  'cid-mismatch',
  'invalid-entry-shape',
  'invalid-proof-shape',
  'insufficient-work',
  // 誠實寫入端以 S 的時鐘最大值加 1 建立條目；本機提交得到時鐘不符代表程式錯誤，同一組 bytes 永遠無效。
  'clock-mismatch',
]);

/** drain 結束後仍維持、等使用者看見的活動階段。 */
const STICKY_PHASES = new Set<LedgerAdmissionPhase>([
  'retry-pending',
  'permanent-reject',
  'uncertain',
  'outbox-full',
]);

function causeCode(cause: unknown): string | null {
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return null;
  const code = (cause as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

function isPermanentFailure(cause: unknown): boolean {
  const code = causeCode(cause);
  return (
    cause instanceof LedgerAdmissionPermanentError || (code !== null && PERMANENT_CODES.has(code))
  );
}

function isStaleParent(cause: unknown): boolean {
  return causeCode(cause) === STALE_PARENT;
}

function isWriterError(cause: unknown, code: LedgerAdmissionWriterCode): boolean {
  return cause instanceof LedgerAdmissionWriterError && cause.code === code;
}

/** retry-pending 錯誤的原因只與單筆紀錄有關（見 RECORD_LEVEL_CODES）。 */
function isRecordLevelFailure(cause: unknown): boolean {
  if (!isWriterError(cause, 'retry-pending')) return false;
  const code = causeCode((cause as LedgerAdmissionWriterError).cause);
  return code !== null && RECORD_LEVEL_CODES.has(code);
}

/** 同一事件已有待送出紀錄而沒有做嘗試的 retry-pending：不計入重送退避。 */
function isAlreadyPending(cause: unknown): boolean {
  return (
    isWriterError(cause, 'retry-pending') &&
    causeCode((cause as LedgerAdmissionWriterError).cause) === LEDGER_ADMISSION_ALREADY_PENDING
  );
}

function immutableActivity(
  phase: LedgerAdmissionPhase,
  queued: number,
  startedAt: number | null,
  cid: string | null,
  canCancel: boolean,
  code: string | null,
  notices: ActivityNotices,
): LedgerAdmissionActivity {
  // 沒有提示時省略欄位，與其他實作的 idle 活動狀態形狀相同。
  return Object.freeze({ phase, queued, startedAt, cid, canCancel, code, ...notices });
}

/** 活動狀態上的提示欄位；每種提示各一欄，沒有的種類省略。 */
type ActivityNotices = Partial<
  Pick<LedgerAdmissionActivity, 'delayedNotice' | 'retryExpiredNotice' | 'eventExpiredNotice'>
>;

/** 提示種類對應的活動狀態欄位。 */
const NOTICE_FIELDS = Object.freeze({
  'delayed-event': 'delayedNotice',
  'retry-expired': 'retryExpiredNotice',
  'event-expired': 'eventExpiredNotice',
} as const satisfies Record<LedgerAdmissionNotice['kind'], keyof ActivityNotices>);

/**
 * 寫入器推算 fold 年齡下限時的保守容差（毫秒）：fold 的下限以套用當下的 derivedAt（已套用事件時戳的
 * 最大值）起算，而 derivedAt 可能比本機時鐘超前到 P2P 時戳容許範圍；推算值因此取本機時鐘加上這段
 * 容差，寧可多判超齡，也不送出會被 fold 拒收的條目。
 */
const EVENT_AGE_TOLERANCE_MS = Protocol.security.P2P_MESSAGE_TIMESTAMP_TOLERANCE_SEC * 1000;

/** 事件的時戳與型別（日誌紀錄或條目解出的值）；不是物件或沒有數字時戳時回 null。 */
function eventTimestampAndType(value: unknown): { timestamp: number; type: unknown } | null {
  if (typeof value !== 'object' || value === null) return null;
  const { timestamp, type } = value as { timestamp?: unknown; type?: unknown };
  return typeof timestamp === 'number' ? { timestamp, type } : null;
}

const defaultScheduleTimer: LedgerAdmissionTimerScheduler = (callback, delayMs) => {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
};

/**
 * 將寫入意圖記入事件日誌，依序 prepare、mine、seal 並提交的可靠寫入狀態機。每次嘗試都以目前
 * heads 重新封存；待送出紀錄在三個時機重送（寫入前、檢查點邊界推進後、退避計時器），三者與開庫
 * 的 recover 都在同一個 drain 迴圈內依序執行，不會同時進行兩輪。
 */
export class LedgerAdmissionWriter {
  /** 提供 prepare 與 atomic commit 的 bounded database。 */
  readonly #database: PreparedLedgerDatabase;
  /** 以鏈為範圍的事件日誌；寫入器自己的讀寫都經由它，並同步更新 #recordStates。 */
  readonly #outbox: LedgerAdmissionOutbox;
  /** 同一份事件日誌的直接讀取入口，供外部查詢列舉；讀取不影響 #recordStates。 */
  readonly #journal: Pick<LedgerAdmissionOutbox, 'list'>;
  /** 可取消的 admission work 執行器。 */
  readonly #miner: AdmissionMiner;
  /** Seal 使用的 admission scheme。 */
  readonly #scheme: LedgerAdmissionScheme;
  /** Activity timestamps、日誌時間與退避使用的本地時鐘。 */
  readonly #now: () => number;
  /** Production seal function 或測試 seam。 */
  readonly #sealEntry: SealEntry;
  /** 退避計時器。 */
  readonly #scheduleTimer: LedgerAdmissionTimerScheduler;
  /** Admission activity observers；個別例外不影響 writer。 */
  readonly #observers = new Set<(activity: LedgerAdmissionActivity) => void>();
  /** 尚未開始的 FIFO write intents。 */
  readonly #queue: Intent[] = [];
  /** 對 UI 公布的 immutable admission activity。 */
  #activity = immutableActivity('idle', 0, null, null, false, null, {});
  /** Drain loop 是否已取得 writer 執行權。 */
  #active = false;
  /** 目前 drain loop，供 close 等待完整 settle。 */
  #drainPromise: Promise<void> | null = null;
  /** Close 後拒絕新 intents 並終止 loop。 */
  #closed = false;
  /** 取消目前 prepare/mine 工作的 controller。 */
  #currentController: AbortController | null = null;
  /** 目前 database prepare protection owner；提交結束後才釋放。 */
  #currentPreparedOwner: string | null = null;
  /** Commit 已開始，取消只能轉 uncertain 而不能宣稱未送出。 */
  #submissionStarted = false;
  /** 使用者在 submission 後要求取消的記錄。 */
  #submissionCancelled = false;
  /** 最近停在 retry-pending 或 permanent-reject 的紀錄 id，供取消操作使用。 */
  #terminalId: string | null = null;
  /** 目前處理中的是不經過日誌的寫入；取消時沒有紀錄可標記。 */
  #currentVolatile = false;
  /** 等待執行的重送輪；null 表示沒有。 */
  #pendingPass: ResendPass | null = null;
  /** 等待下一輪重送完成的呼叫端（recover）。 */
  #passWaiters: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  /** 開庫還原是否正在等待或執行。 */
  #recovering = false;
  /** 連續失敗的重送輪數，決定退避間隔。 */
  #resendFailures = 0;
  /** 事件觸發的重送不早於這個時間（毫秒）。 */
  #nextResendAt = 0;
  /** 已排的退避計時器的取消函式。 */
  #cancelResendTimer: (() => void) | null = null;
  /** 自己條目的 clock id；undefined 表示不重新建立孤兒。 */
  readonly #writerKey: string | undefined;
  /** 條目在切面中的狀態查詢；未提供時視為 unknown。 */
  readonly #entryStatus: (hash: string) => LedgerEntryCutStatus;
  /** 涵蓋依據是否為本機目前檢查點邊界那一代的狀態。 */
  readonly #coverageBasisCurrent: (basis: LedgerAdmissionCoverageBasis) => boolean;
  /**
   * 已排入、進行中或已交給重送的孤兒重建（記憶體去重；同一孤兒可能被通知多次）。重建沒有做成
   * （輪到時已不是孤兒、讀日誌失敗等）就移除，之後再成為孤兒或下一輪整理時可以再排。
   */
  readonly #seenOrphans = new Set<string>();
  /**
   * 本執行期收到孤兒通知的條目（由 S 轉出的孤兒）。整理時，不在這裡的孤兒是開庫時就已是孤兒的
   * 條目，要等涵蓋依據到位才判定；筆數隨本執行期自己的孤兒數增長，與 #seenOrphans 相同。
   */
  readonly #runtimeOrphans = new Set<string>();
  /**
   * 經本寫入器讀寫過的日誌紀錄的狀態與條目 CID（以紀錄 id 為鍵）：每次 list 以讀到的內容重設，put、
   * update、remove 成功後就地更新。供 {@link awaitingCoverageEntry} 同步查詢。
   */
  readonly #recordStates = new Map<
    string,
    { readonly state: LedgerAdmissionOutboxRecord['state']; readonly entryCid: string | null }
  >();
  /** 待涵蓋紀錄的條目 CID；#recordStates 變動時作廢、查詢時重算。 */
  #awaitingEntries: ReadonlySet<string> | null = null;
  /** 等待下一次「移除已涵蓋紀錄」整理完成的呼叫端（{@link releaseCoverage}）。 */
  #coverageWaiters: ((released: boolean) => void)[] = [];
  /**
   * 各種提示最近一次的內容與產生時的重送輪序號；之後每次活動狀態都帶著它，直到被同種的新提示取代。
   * 不同種類各自保留，互不取代。
   */
  readonly #notices = new Map<
    LedgerAdmissionNotice['kind'],
    { readonly notice: LedgerAdmissionNotice; readonly pass: number }
  >();
  /** 提示序號。 */
  #noticeSequence = 0;
  /** 重送輪的序號；同一輪內同種提示累計筆數。 */
  #passSerial = 0;
  /** 帳本層交來的涵蓋依據；null 表示還沒到位（條目已不在本機的待涵蓋紀錄保留、不判定）。 */
  #coverageBasis: LedgerAdmissionCoverageBasis | null = null;

  constructor(options: LedgerAdmissionWriterOptions) {
    this.#database = options.database;
    this.#outbox = this.#trackRecords(options.outbox);
    this.#journal = options.outbox;
    this.#miner = options.miner;
    this.#scheme = options.admissionScheme ?? LEDGER_ADMISSION_V1;
    this.#now = options.now ?? Date.now;
    this.#sealEntry = options.sealEntry ?? sealLedgerEntry;
    this.#scheduleTimer = options.scheduleTimer ?? defaultScheduleTimer;
    this.#writerKey = options.writerKey;
    this.#entryStatus = options.entryStatus ?? (() => 'unknown');
    this.#coverageBasisCurrent = options.coverageBasisCurrent ?? (() => true);
  }

  /**
   * 包裝事件日誌：讀寫成功後記下各紀錄的狀態與條目 CID（{@link #recordStates}），其餘原樣轉交。
   *
   * @param outbox 以鏈為範圍的事件日誌。
   * @returns 轉交讀寫的包裝。
   */
  #trackRecords(outbox: LedgerAdmissionOutbox): LedgerAdmissionOutbox {
    const states = this.#recordStates;
    const changed = (): void => {
      this.#awaitingEntries = null;
    };
    return {
      list: async () => {
        const records = await outbox.list();
        states.clear();
        for (const { id, state, entryCid } of records) states.set(id, { state, entryCid });
        changed();
        return records;
      },
      put: async (record) => {
        await outbox.put(record);
        states.set(record.id, { state: record.state, entryCid: record.entryCid });
        changed();
      },
      update: async (id: string, patch: LedgerAdmissionOutboxPatch) => {
        await outbox.update(id, patch);
        const previous = states.get(id);
        states.set(id, {
          state: patch.state,
          entryCid: patch.entryCid !== undefined ? patch.entryCid : (previous?.entryCid ?? null),
        });
        changed();
      },
      remove: async (id) => {
        await outbox.remove(id);
        states.delete(id);
        changed();
      },
      close: () => outbox.close(),
    };
  }

  /**
   * 條目是否為事件日誌中某筆待涵蓋紀錄最近一次提交的條目（同步、只看本寫入器讀寫過的內容）。條目
   * 儲存據此不淘汰這樣的自有孤兒：在紀錄轉回待送出之前崩潰時，重開後仍找得到條目、能判定為孤兒，
   * 等涵蓋依據到位後再決定移除或重建。開庫時在 startRecovery 讀過日誌之後才有內容。
   *
   * @param hash 條目 CID。
   * @returns 有這樣的紀錄時為 true。
   */
  awaitingCoverageEntry(hash: string): boolean {
    if (this.#awaitingEntries === null) {
      const entries = new Set<string>();
      for (const { state, entryCid } of this.#recordStates.values())
        if (state === 'committed-awaiting-coverage' && entryCid !== null) entries.add(entryCid);
      this.#awaitingEntries = entries;
    }
    return this.#awaitingEntries.has(hash);
  }

  /** 訂閱 admission 寫入器的活動狀態，並回傳可解除監聽的函式。 */
  subscribe(handler: (activity: LedgerAdmissionActivity) => void): () => void {
    this.#observers.add(handler);
    try {
      handler(this.#activity);
    } catch {
      // Observer isolation is part of the writer contract.
    }
    return () => this.#observers.delete(handler);
  }

  /** 更新 immutable activity 並隔離通知所有 observers。 */
  #transition(
    phase: LedgerAdmissionPhase,
    options: {
      startedAt?: number | null;
      cid?: string | null;
      canCancel?: boolean;
      code?: string | null;
    } = {},
  ): void {
    this.#activity = immutableActivity(
      phase,
      this.#queue.length,
      options.startedAt === undefined ? this.#activity.startedAt : options.startedAt,
      options.cid === undefined ? this.#activity.cid : options.cid,
      options.canCancel ?? false,
      options.code === undefined ? null : options.code,
      this.#noticeFields(),
    );
    for (const observer of [...this.#observers])
      try {
        observer(this.#activity);
      } catch {
        // A UI observer must not affect durable writer state.
      }
  }

  /** 以目前階段與欄位重新發出活動狀態（佇列長度或提示變了、階段不變）。 */
  #republish(): void {
    const { phase, startedAt, cid, canCancel, code } = this.#activity;
    this.#transition(phase, { startedAt, cid, canCancel, code });
  }

  /** 目前保留的各種提示，轉成活動狀態欄位。 */
  #noticeFields(): ActivityNotices {
    const fields: { -readonly [K in keyof ActivityNotices]: ActivityNotices[K] } = {};
    for (const [kind, { notice }] of this.#notices) fields[NOTICE_FIELDS[kind]] = notice;
    return fields;
  }

  /**
   * 記下一則提示（延遲補送、待送出紀錄移出或待涵蓋紀錄移出）；同一輪內的同種提示累計筆數，跨輪時
   * 重新計數；不同種類各自保留。只更新欄位，隨下一次活動狀態變化一起發出。
   */
  #note(kind: LedgerAdmissionNotice['kind']): void {
    const current = this.#notices.get(kind);
    const count =
      current !== undefined && current.pass === this.#passSerial ? current.notice.count + 1 : 1;
    const notice = Object.freeze({ kind, sequence: ++this.#noticeSequence, count });
    this.#notices.set(kind, { notice, pass: this.#passSerial });
  }

  /** 準備、保護並提交新的帳本事件，成功時回傳其內容識別碼。 */
  add(value: unknown, options: LedgerAdmissionWriteOptions = {}): Promise<string> {
    if (this.#closed) return Promise.reject(new LedgerAdmissionWriterError('closed'));
    const occupied = (this.#active ? 1 : 0) + this.#queue.length;
    if (occupied >= Protocol.ledger.LEDGER_ADMISSION_INTENT_QUEUE_MAX)
      return Promise.reject(new LedgerAdmissionWriterError('queue-full'));
    const promise = new Promise<string>((resolve, reject) => {
      this.#queue.push({ value, resolve, reject, volatile: options.retainOnFailure === false });
    });
    if (this.#active) this.#republish();
    this.#startDrain();
    return promise;
  }

  /** Single-flight 啟動 drain loop：依序執行重送輪與 FIFO intents。 */
  #startDrain(): void {
    if (this.#active) return;
    this.#active = true;
    this.#drainPromise = (async () => {
      while (!this.#closed && (this.#pendingPass !== null || this.#queue.length > 0)) {
        if (this.#pendingPass !== null) {
          await this.#servePendingPass();
          continue;
        }
        const intent = this.#queue.shift()!;
        try {
          let hash: string | null;
          if (intent.volatile === true) hash = await this.#processVolatile(intent.value);
          else if (intent.orphanHash !== undefined)
            hash = await this.#processOrphan(intent.orphanHash, intent.value);
          else {
            // 寫入前的重送觸發：與其他觸發共用這個迴圈，不另起一輪。
            await this.#runPass(WRITE_PASS);
            hash = await this.#processWrite(intent.value);
          }
          if (hash !== null) intent.resolve(hash);
        } catch (cause) {
          if (isWriterError(cause, 'retry-pending') && !isAlreadyPending(cause))
            this.#noteResendFailure();
          intent.reject(cause);
        }
      }
      if (this.#closed) {
        this.#rejectPassWaiters(new LedgerAdmissionWriterError('closed'));
        this.#settleCoverageWaiters(false);
      }
      this.#active = false;
      this.#drainPromise = null;
      if (!STICKY_PHASES.has(this.#activity.phase))
        this.#transition('idle', { startedAt: null, cid: null, canCancel: false });
    })();
  }

  /** 合併一輪重送請求並啟動 drain；已有等待中的請求時併入同一輪。 */
  #requestPass(pass: ResendPass): void {
    this.#pendingPass = mergePasses(this.#pendingPass, pass);
    this.#startDrain();
  }

  /** 執行等待中的重送輪，並通知等待它的呼叫端。 */
  async #servePendingPass(): Promise<void> {
    const pass = this.#pendingPass!;
    this.#pendingPass = null;
    const waiters = this.#passWaiters.splice(0);
    try {
      await this.#runPass(pass);
      for (const waiter of waiters) waiter.resolve();
    } catch (cause) {
      for (const waiter of waiters) waiter.reject(cause);
    }
  }

  /** 以指定原因拒絕所有等待重送輪的呼叫端（關閉時）。 */
  #rejectPassWaiters(cause: unknown): void {
    for (const waiter of this.#passWaiters.splice(0)) waiter.reject(cause);
  }

  /**
   * 設定涵蓋依據（{@link LedgerAdmissionCoverageBasis}），null 表示撤除。設定後排一輪整理與重送：條目
   * 已不在本機（unknown）的待涵蓋紀錄在這一輪內依依據判定——事件鍵在集合內就移除；事件已低於推算
   * 的年齡下限就轉永久失敗（event-expired）並提示；其餘以同一事件轉回待送出，不在退避間隔內就在
   * 同一輪送出（轉回的筆數受待送出名額限制，放不下的在接著的一輪轉回）。開庫時就已是孤兒的待涵蓋
   * 紀錄也在這一輪判定：事件鍵在集合內就移除，其餘排入以同一事件重新建立（年齡在重建時檢查）。
   */
  setCoverageBasis(basis: LedgerAdmissionCoverageBasis | null): void {
    this.#coverageBasis = basis;
    if (basis !== null && !this.#closed) this.#requestPass(BASIS_PASS);
  }

  /**
   * fold 年齡下限的保守推算值：本機時鐘加上容差減 W，與涵蓋依據的 appliedEventAgeFloor（含容量逐出
   * 抬高的下限）取大者；依據還沒到位時只用前者。
   */
  #eventAgeFloor(): number {
    const clockFloor = this.#clockAgeFloor();
    const basis = this.#coverageBasis;
    return basis === null
      ? clockFloor
      : Math.max(clockFloor, appliedEventAgeFloor(basis.derivedAt, basis.appliedEventKeys));
  }

  /** 只看本機時鐘的年齡下限推算值：本機時鐘加上容差減 W。 */
  #clockAgeFloor(): number {
    return this.#now() + EVENT_AGE_TOLERANCE_MS - Protocol.ledger.LEDGER_FOLD_EVENT_DEDUP_WINDOW_MS;
  }

  /**
   * 事件是否已低於 fold 可套用的年齡下限（推算值，見 {@link #eventAgeFloor}）：低於者即使提交也不會被
   * 套用。多簽事件不受年齡下限約束，一律回 false；沒有數字時戳的值也回 false（交給准入檢查）。
   */
  #eventExpired(value: unknown): boolean {
    const event = eventTimestampAndType(value);
    if (event === null || (typeof event.type === 'string' && MULTISIG_EVENT_TYPES.has(event.type)))
      return false;
    return event.timestamp < this.#eventAgeFloor();
  }

  /**
   * 紀錄的事件是否已被涵蓋依據的檢查點套用過：事件鍵（紀錄 id 的前 16 bytes）以事件時戳查得到。
   * 時戳低於該檢查點下限的多簽事件不記入集合，所以查不到；這樣的紀錄交給重新建立，由各型別的領域
   * 閘維持重複時不生效。
   */
  #coveredByBasis(
    record: LedgerAdmissionOutboxRecord,
    basis: LedgerAdmissionCoverageBasis,
  ): boolean {
    const event = eventTimestampAndType(decodeLedgerAdmissionEvent(record));
    return (
      event !== null &&
      appliedEventKeysHas(
        basis.appliedEventKeys,
        appliedEventKeyFromEventKey(record.id),
        event.timestamp,
      )
    );
  }

  /**
   * 條目已被檢查點涵蓋的紀錄的處置。多簽事件（或沒有數字時戳的值）移除：重複由各型別的領域閘處理。
   * 單簽事件：
   * - 事件鍵在涵蓋依據的集合內（已被套用）：移除。
   * - 依據是本機目前檢查點邊界那一代、事件鍵卻不在集合內：轉永久失敗（event-expired）並提示。時戳
   *   不低於依據下限時，代表條目被涵蓋而 fold 沒有套用；低於下限時集合已修剪或逐出這一段，無法判定
   *   是否套用。兩種都不靜默移除，提示的文案不斷言沒有入帳。
   * - 還沒有目前這一代的依據：事件已低於只看本機時鐘的年齡下限就轉 event-expired，否則保留（defer），
   *   等那一代的依據到位再判定。保留期間條目仍可依涵蓋規則淘汰；淘汰後重開時條目會被判成孤兒或
   *   不在本機，紀錄改依那兩種規則判定（依據到位後鍵在集合內移除，否則重建或轉 event-expired）。
   */
  #coveredDisposition(record: LedgerAdmissionOutboxRecord): CoveredDisposition {
    const event = eventTimestampAndType(decodeLedgerAdmissionEvent(record));
    if (event === null || (typeof event.type === 'string' && MULTISIG_EVENT_TYPES.has(event.type)))
      return 'remove';
    const basis = this.#coverageBasis;
    if (basis !== null && this.#coveredByBasis(record, basis)) return 'remove';
    if (basis !== null && this.#coverageBasisCurrent(basis)) return 'expired';
    return event.timestamp < this.#clockAgeFloor() ? 'expired' : 'defer';
  }

  /**
   * 自有條目在清空或重新啟動之後能否以同一事件重新送出：事件日誌有一筆待送出或待涵蓋紀錄最近一次
   * 提交的就是這筆條目，而且事件沒有低於推算的年齡下限（同步、只看本寫入器讀寫過的內容）。
   *
   * @param hash 條目 CID。
   * @param value 條目的事件內容。
   * @returns 可以重新送出時為 true。
   */
  rebuildableEntry(hash: string, value: unknown): boolean {
    for (const { state, entryCid } of this.#recordStates.values())
      if (entryCid === hash && state !== 'permanent') return !this.#eventExpired(value);
    return false;
  }

  /**
   * 本機寫入而還沒有結果的事件：事件日誌中未永久失敗（待送出、提交中、待涵蓋），且事件鍵不在 applied
   * 內的紀錄。
   *
   * @param applied 目前狀態的去重集合。
   * @returns 事件內容，依日誌順序。
   */
  async unsettledEvents(applied: AppliedEventKeySet): Promise<readonly unknown[]> {
    const events: unknown[] = [];
    for (const record of await this.#journal.list()) {
      if (record.state === 'permanent') continue;
      const value = decodeLedgerAdmissionEvent(record);
      const event = eventTimestampAndType(value);
      const key = appliedEventKeyFromEventKey(record.id);
      if (event === null || !appliedEventKeysHas(applied, key, event.timestamp)) events.push(value);
    }
    return events;
  }

  /** 檢查點採納或邊界推進後呼叫：先移除已被涵蓋的紀錄，再依退避重送待送出紀錄。 */
  onCheckpointAdvanced(): void {
    void this.releaseCoverage();
  }

  /**
   * 要求一輪移除已涵蓋紀錄的整理（與 {@link onCheckpointAdvanced} 同一輪），回傳的 Promise 在某一輪
   * 的整理完成時以 true 解決：此時呼叫當下條目已涵蓋的紀錄都已處置（移除、移出，或等目前這一代
   * 的涵蓋依據而保留，見 {@link #coveredDisposition}）。整理失敗（讀寫日誌失敗）時不解決，由之後的
   * 重送輪（含退避計時器）再做；寫入器關閉時以 false 解決。orbit-log 只在它解決之後才讓那時已涵蓋
   * 的條目可被淘汰，所以除了保留中的紀錄，「清日誌」一定早於淘汰；保留中的紀錄在條目淘汰後改依條目
   * 不在本機的規則判定。
   */
  releaseCoverage(): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      this.#coverageWaiters.push(resolve);
      this.#requestPass(CHECKPOINT_PASS);
    });
  }

  /** 以指定結果解決所有等待整理的呼叫端。 */
  #settleCoverageWaiters(released: boolean): void {
    for (const resolve of this.#coverageWaiters.splice(0)) resolve(released);
  }

  /** 一輪重送失敗：增加退避並排下一次計時器。 */
  #noteResendFailure(): void {
    if (this.#closed) return;
    this.#resendFailures += 1;
    const delay = recoveryRetryDelayMs(this.#resendFailures);
    this.#nextResendAt = this.#now() + delay;
    this.#cancelResendTimer?.();
    this.#cancelResendTimer = this.#scheduleTimer(() => {
      this.#cancelResendTimer = null;
      if (!this.#closed) this.#requestPass(TIMER_PASS);
    }, delay);
  }

  /** 沒有待送出紀錄或一輪全部完成：清除退避與計時器。 */
  #resetBackoff(): void {
    this.#resendFailures = 0;
    this.#nextResendAt = 0;
    this.#cancelResendTimer?.();
    this.#cancelResendTimer = null;
  }

  /**
   * 一輪重送：先整理待涵蓋紀錄，再依建立順序逐筆處理待送出紀錄。遇到整體性的暫時失敗就停止這一輪
   * 並退避（原因多半仍在，每次觸發至多付出一次失敗的嘗試）；只與單筆紀錄有關的暫時失敗、永久失敗
   * 與已確認提交的紀錄不中斷這一輪，但有單筆暫時失敗時這一輪結束後仍排退避，讓那一筆之後再試。
   * 結束時若名額已不再不足，活動狀態離開 outbox-full。
   */
  async #runPass(pass: ResendPass): Promise<void> {
    this.#passSerial += 1;
    // 等待整理的呼叫端在這一輪開始時取走；整理沒有完成就放回去，交給之後的重送輪。
    const coverageWaiters = this.#coverageWaiters.splice(0);
    const releaseCovered = pass.releaseCovered || coverageWaiters.length > 0;
    try {
      await this.#runPassRecords(pass, releaseCovered, coverageWaiters);
    } finally {
      this.#coverageWaiters.unshift(...coverageWaiters);
    }
  }

  /** {@link #runPass} 的本體：整理成功後以 true 解決 coverageWaiters（從陣列取走）。 */
  async #runPassRecords(
    pass: ResendPass,
    releaseCovered: boolean,
    coverageWaiters: ((released: boolean) => void)[],
  ): Promise<void> {
    // 開庫還原時日誌讀不出來（例如紀錄損壞）要讓開庫失敗，不修復也不丟棄。
    let records = pass.startup ? await this.#outbox.list() : null;
    try {
      records ??= await this.#outbox.list();
      const swept = await this.#sweepAwaiting(records, releaseCovered);
      records = swept.remaining;
      for (const resolve of coverageWaiters.splice(0)) resolve(true);
      const active = records.filter(isLedgerAdmissionOutboxActive);
      if (active.length === 0) {
        this.#resetBackoff();
        return;
      }
      const full = ledgerAdmissionOutboxQuotaFailure(ledgerAdmissionOutboxUsage(records), 0);
      const forced = pass.forceWhenFull && full?.code === 'outbox-pending-full';
      if (!pass.ignoreBackoff && !forced && this.#now() < this.#nextResendAt) return;
      let recordFailed = false;
      for (const record of active) {
        if (this.#closed) return;
        const outcome = await this.#resendRecord(record);
        if (outcome === 'stop') {
          this.#noteResendFailure();
          return;
        }
        if (outcome === 'record-failed') recordFailed = true;
      }
      if (recordFailed) this.#noteResendFailure();
      else {
        this.#resetBackoff();
        // 待送出名額只容得下一部分待重建紀錄：這一輪送完後接著一輪轉回其餘的。
        if (swept.deferred && !this.#closed) this.#requestPass(BASIS_PASS);
      }
    } catch {
      this.#noteResendFailure();
    } finally {
      await this.#refreshOutboxFull();
    }
  }

  /**
   * 活動狀態停在 outbox-full 時重新檢查名額：新增一筆紀錄已不會被擋就回到 idle；仍被擋但名額種類
   * 改變時更新 code。讀取日誌失敗時維持原狀。
   */
  async #refreshOutboxFull(): Promise<void> {
    if (this.#closed || this.#activity.phase !== 'outbox-full') return;
    let failure: LedgerAdmissionOutboxQuotaError | null;
    try {
      failure = ledgerAdmissionOutboxQuotaFailure(
        ledgerAdmissionOutboxUsage(await this.#outbox.list()),
        0,
      );
    } catch {
      return;
    }
    if (this.#activity.phase !== 'outbox-full') return;
    if (failure === null)
      this.#transition('idle', { startedAt: null, cid: null, canCancel: false });
    else if (failure.code !== this.#activity.code)
      this.#transition('outbox-full', {
        startedAt: null,
        cid: null,
        canCancel: false,
        code: failure.code,
      });
  }

  /**
   * 有日誌紀錄的條目相對於切面的狀態，供待涵蓋紀錄的整理與重送判斷。這裡只回報切面狀態，孤兒的事件
   * 是否已被套用由涵蓋依據判定：等涵蓋依據而保留的單簽紀錄，條目已涵蓋時照樣可被淘汰，重開後會被判
   * 成孤兒。所以開庫時就已是孤兒的紀錄，整理在依據到位之前不重建（見 {@link #sweepAwaiting}）；
   * 本執行期收到孤兒通知的條目照常排入重建，重建前若依據已到位且事件鍵在集合內就不重建。沒有
   * writerKey 時不重新建立孤兒，孤兒與 unknown 一樣處理。
   */
  #rebuildStatus(hash: string): LedgerEntryCutStatus {
    const status = this.#entryStatus(hash);
    return status === 'orphan' && this.#writerKey === undefined ? 'unknown' : status;
  }

  /**
   * 整理事件日誌，回傳剩下的紀錄（轉換者以轉換後的狀態列入），以及是否有待重建紀錄因待送出名額
   * 不足而留待下一輪：
   * - 移除已涵蓋紀錄的一輪（releaseCovered：檢查點觸發、{@link releaseCovered}）處置條目 CID 已被
   *   最新已採納檢查點涵蓋的紀錄，不論狀態（清除鉤子）：處置見 {@link #coveredDisposition}，永久
   *   失敗紀錄一律移除。
   * 其餘只處理待涵蓋紀錄：
   * - 條目已涵蓋（covered）的紀錄在任何一輪都依 {@link #coveredDisposition} 處置；條目仍在切面（live）
   *   的紀錄保留，之後會被涵蓋或成為孤兒。
   * - 條目是孤兒的紀錄：事件鍵已在涵蓋依據的集合內就移除；其餘保留，並確保有一次以同一事件重新
   *   建立的工作（年齡在重建時檢查）。開庫時就已是孤兒（本執行期沒有收到它的孤兒通知）的紀錄，依據
   *   還沒到位時不排重建，等依據到位那一輪再判定；這段期間單簽事件已低於只看本機時鐘的下限就轉
   *   event-expired。本執行期轉出的孤兒，先前的重建沒做成時在這裡再排一次。
   * - 條目已不在本機（unknown，例如清空或重新啟動之後）的紀錄：依據還沒到位時，單簽事件已低於只看
   *   本機時鐘的年齡下限就轉永久失敗（event-expired）並提示，其餘保留。依據到位後，事件鍵在依據的
   *   集合內就移除（已被套用）；事件已低於推算的年齡下限就轉 event-expired 並提示；其餘以同一事件
   *   轉回待送出（createdAt 重設，之後送出）。轉回後的待送出筆數與位元組，最多到待送出名額扣掉
   *   LEDGER_ADMISSION_OUTBOX_REBUILD_RESERVED_ENTRIES／_BYTES（留給使用者的新寫入），放不下的留到
   *   下一輪。
   */
  async #sweepAwaiting(
    records: readonly LedgerAdmissionOutboxRecord[],
    releaseCovered: boolean,
  ): Promise<{ readonly remaining: LedgerAdmissionOutboxRecord[]; readonly deferred: boolean }> {
    const remaining: LedgerAdmissionOutboxRecord[] = [];
    const basis = this.#coverageBasis;
    let { activeCount, activeBytes } = ledgerAdmissionOutboxUsage(records);
    let noted = false;
    let deferred = false;
    const ledger = Protocol.ledger;
    for (const record of records) {
      const awaiting = record.state === 'committed-awaiting-coverage';
      if (
        (releaseCovered || awaiting) &&
        record.entryCid !== null &&
        this.#entryStatus(record.entryCid) === 'covered'
      ) {
        const disposition =
          record.state === 'permanent' ? 'remove' : this.#coveredDisposition(record);
        if (disposition === 'remove') await this.#outbox.remove(record.id);
        else if (disposition === 'expired') {
          remaining.push(await this.#markEventExpired(record));
          noted = true;
        } else remaining.push(record);
        continue;
      }
      if (!awaiting) {
        remaining.push(record);
        continue;
      }
      const status = this.#rebuildStatus(record.entryCid!);
      // 事件鍵在依據的集合內：事件已被套用，不論條目是孤兒或不在本機都移除。
      if (status !== 'live' && basis !== null && this.#coveredByBasis(record, basis)) {
        await this.#outbox.remove(record.id);
        continue;
      }
      if (status === 'orphan' && !this.#seenOrphans.has(record.entryCid!)) {
        // 開庫時就已是孤兒（本執行期沒有收到它的孤兒通知）而依據還沒到位：先不重建，等依據到位的
        // 那一輪再判定（鍵在集合內移除，其餘重建）；單簽事件已低於只看本機時鐘的下限就轉為
        // 永久失敗（event-expired）。
        if (basis === null && !this.#runtimeOrphans.has(record.entryCid!)) {
          if (this.#eventExpired(decodeLedgerAdmissionEvent(record))) {
            remaining.push(await this.#markEventExpired(record));
            noted = true;
          } else remaining.push(record);
          continue;
        }
        this.#queueOrphan(record.entryCid!, decodeLedgerAdmissionEvent(record));
      }
      if (status !== 'unknown') {
        remaining.push(record);
        continue;
      }
      // 依據還沒到位時 #eventExpired 只看本機時鐘：佔用以 W 為界。
      if (this.#eventExpired(decodeLedgerAdmissionEvent(record))) {
        remaining.push(await this.#markEventExpired(record));
        noted = true;
        continue;
      }
      if (basis === null) {
        remaining.push(record);
        continue;
      }
      if (
        activeCount + 1 >
          ledger.LEDGER_ADMISSION_OUTBOX_MAX_ENTRIES -
            ledger.LEDGER_ADMISSION_OUTBOX_REBUILD_RESERVED_ENTRIES ||
        activeBytes + record.byteSize >
          ledger.LEDGER_ADMISSION_OUTBOX_MAX_BYTES -
            ledger.LEDGER_ADMISSION_OUTBOX_REBUILD_RESERVED_BYTES
      ) {
        deferred = true;
        remaining.push(record);
        continue;
      }
      const now = this.#now();
      const patch = {
        state: 'pending',
        createdAt: now,
        updatedAt: now,
        rejectionCode: null,
      } as const;
      await this.#outbox.update(record.id, patch);
      activeCount += 1;
      activeBytes += record.byteSize;
      remaining.push({ ...record, ...patch });
    }
    if (noted) this.#republish();
    return { remaining, deferred };
  }

  /**
   * 紀錄轉為永久失敗（event-expired）並記下提示，回傳轉換後的紀錄。只以提示告知，不轉
   * permanent-reject；使用者關閉提示不影響紀錄（永久失敗紀錄依保留數淘汰）。
   */
  async #markEventExpired(
    record: LedgerAdmissionOutboxRecord,
  ): Promise<LedgerAdmissionOutboxRecord> {
    const patch = {
      state: 'permanent',
      updatedAt: this.#now(),
      rejectionCode: LEDGER_ADMISSION_EVENT_EXPIRED,
    } as const;
    await this.#outbox.update(record.id, patch);
    this.#note(LEDGER_ADMISSION_EVENT_EXPIRED);
    return { ...record, ...patch };
  }

  /** 待送出紀錄因保留期滿被移出：記下提示並以 permanent-reject 通知（可關閉並移除這筆紀錄）。 */
  #noteRetryExpired(record: LedgerAdmissionOutboxRecord): void {
    this.#note(LEDGER_ADMISSION_RETRY_EXPIRED);
    this.#terminalId = record.id;
    this.#transition('permanent-reject', {
      startedAt: null,
      cid: record.entryCid,
      canCancel: true,
      code: LEDGER_ADMISSION_RETRY_EXPIRED,
    });
  }

  /**
   * 依紀錄記下的條目 CID 判斷前一次嘗試是否其實已提交：已涵蓋就依 {@link #coveredDisposition} 處置
   * （保留時轉為待涵蓋），仍在切面就轉為待涵蓋，兩者都回傳那筆條目 CID；否則回 null。
   * 轉為待涵蓋時 updatedAt 設為現在。待涵蓋紀錄不設保留期，由整理依涵蓋依據與年齡下限處置。
   * 永久失敗紀錄（重寫時）也可轉回待涵蓋；但它原本不計待涵蓋名額，名額已滿時維持原本的
   * 永久失敗、照樣回條目 CID（條目已在切面，這次寫入確實完成，不必讓呼叫端以為失敗而重試）。
   */
  async #settleCommitted(record: LedgerAdmissionOutboxRecord): Promise<string | null> {
    if (record.entryCid === null) return null;
    const status = this.#entryStatus(record.entryCid);
    if (status === 'covered') {
      const disposition =
        record.state === 'permanent' ? 'remove' : this.#coveredDisposition(record);
      if (disposition === 'remove') await this.#outbox.remove(record.id);
      else if (disposition === 'expired') {
        await this.#markEventExpired(record);
        this.#republish();
      } else
        await this.#outbox.update(record.id, {
          state: 'committed-awaiting-coverage',
          updatedAt: this.#now(),
          rejectionCode: null,
        });
      return record.entryCid;
    }
    if (status === 'live') {
      if (
        record.state === 'permanent' &&
        ledgerAdmissionAwaitingCoverageFull(
          ledgerAdmissionOutboxUsage(await this.#outbox.list()),
          record.byteSize,
        )
      )
        return record.entryCid;
      await this.#outbox.update(record.id, {
        state: 'committed-awaiting-coverage',
        updatedAt: this.#now(),
        rejectionCode: null,
      });
      return record.entryCid;
    }
    return null;
  }

  /**
   * 重送一筆待送出紀錄。回傳 ok（已送出、已確認提交、永久失敗或保留期滿移出）、record-failed
   * （只與這一筆有關的暫時失敗，紀錄留在待送出）或 stop（整體性的暫時失敗，這一輪應停止）。
   * 先依紀錄記下的條目 CID 判斷前一次是否其實已提交，是的話不重建；條目不在本機而涵蓋依據已到位、
   * 事件鍵在集合內時，前一次已被涵蓋，移除紀錄、不重建。事件已低於推算的年齡下限時不送出，轉
   * 永久失敗（event-expired）並提示。
   */
  async #resendRecord(
    record: LedgerAdmissionOutboxRecord,
  ): Promise<'ok' | 'record-failed' | 'stop'> {
    if ((await this.#settleCommitted(record)) !== null) return 'ok';
    const basis = this.#coverageBasis;
    if (basis !== null && this.#coveredByBasis(record, basis)) {
      await this.#outbox.remove(record.id);
      return 'ok';
    }
    if (this.#eventExpired(decodeLedgerAdmissionEvent(record))) {
      await this.#markEventExpired(record);
      this.#republish();
      return 'ok';
    }
    if (
      this.#now() - record.createdAt >
      Protocol.ledger.LEDGER_ADMISSION_OUTBOX_RETRY_RETENTION_MS
    ) {
      await this.#outbox.update(record.id, {
        state: 'permanent',
        updatedAt: this.#now(),
        rejectionCode: LEDGER_ADMISSION_RETRY_EXPIRED,
      });
      this.#noteRetryExpired(record);
      return 'ok';
    }
    try {
      await this.#attempt(record, decodeLedgerAdmissionEvent(record), null);
      return 'ok';
    } catch (cause) {
      if (isWriterError(cause, 'permanent-reject')) return 'ok';
      return isRecordLevelFailure(cause) ? 'record-failed' : 'stop';
    }
  }

  /** 事件時戳超出 P2P 容許範圍（未廣播即崩潰、久後才重開等）；照常送出，只反映在活動狀態。 */
  #isDelayedEvent(value: unknown): boolean {
    const timestamp = (value as { timestamp?: unknown } | null)?.timestamp;
    return (
      typeof timestamp === 'number' &&
      Math.abs(this.#now() - timestamp) >
        Protocol.security.P2P_MESSAGE_TIMESTAMP_TOLERANCE_SEC * 1000
    );
  }

  /** 名額不足：活動狀態轉為 outbox-full（帶名額種類），回 outbox-full 錯誤。 */
  #outboxFull(failure: LedgerAdmissionOutboxQuotaError): never {
    this.#transition('outbox-full', {
      startedAt: null,
      cid: null,
      canCancel: false,
      code: failure.code,
    });
    throw new LedgerAdmissionWriterError('outbox-full', { cause: failure });
  }

  /**
   * 新寫入：先記入事件日誌（檢查名額），再嘗試提交。同一事件（事件 bytes 相同，紀錄 id 相同）已有
   * 紀錄時不覆寫，交給 {@link #rewrite} 依既有狀態處理。
   */
  async #processWrite(value: unknown): Promise<string> {
    let encoded: ReturnType<typeof encodeLedgerAdmissionEvent>;
    try {
      encoded = encodeLedgerAdmissionEvent(value);
    } catch (cause) {
      throw new LedgerAdmissionWriterError('permanent-reject', { cause });
    }
    const records = await this.#outbox.list();
    const existing = records.find((record) => record.id === encoded.id);
    if (existing !== undefined) return this.#rewrite(existing, value, records);
    const failure = ledgerAdmissionOutboxQuotaFailure(
      ledgerAdmissionOutboxUsage(records),
      encoded.eventBytes.byteLength,
    );
    if (failure !== null) this.#outboxFull(failure);
    const now = this.#now();
    const record: LedgerAdmissionOutboxRecord = {
      id: encoded.id,
      eventBytes: encoded.eventBytes,
      byteSize: encoded.eventBytes.byteLength,
      createdAt: now,
      updatedAt: now,
      state: 'pending',
      attempts: 0,
      entryCid: null,
      rejectionCode: null,
    };
    try {
      await this.#outbox.put(record);
    } catch (cause) {
      if (cause instanceof LedgerAdmissionOutboxQuotaError) this.#outboxFull(cause);
      throw cause;
    }
    return this.#attempt(record, value, () => this.#outbox.remove(record.id));
  }

  /**
   * 同一事件再寫入一次：既有紀錄的 createdAt 與 entryCid 都不變。
   * - 待涵蓋：已提交過，直接回既有條目 CID，不再提交。
   * - 待送出（pending、submitting）：前一次其實已提交（entryCid 已在切面或已涵蓋）就回那筆條目
   *   CID；否則這筆寫入已在待送出、會由重送處理，回 retry-pending（原因碼 already-pending），與
   *   前一次寫入得到的結果一致；不另做一次嘗試，也不計入重送退避。
   * - 永久失敗而事件已低於推算的年齡下限（{@link #eventExpired}）：不再嘗試，回 permanent-reject
   *   （原因碼 event-expired），紀錄不變。
   * - 其他永久失敗：當成新的一次嘗試，紀錄重設為 pending（受待送出名額限制）。permanent 只是保留供
   *   診斷的紀錄、不再送出也不計名額，使用者再次送出同一事件就是要再試一次；提交開始前失敗或取消
   *   時紀錄回復原本的永久失敗狀態。createdAt 不變，所以 retry-expired 的紀錄這次立即嘗試，若
   *   暫時失敗，下一輪重送會再次因保留期滿移出。
   */
  async #rewrite(
    existing: LedgerAdmissionOutboxRecord,
    value: unknown,
    records: readonly LedgerAdmissionOutboxRecord[],
  ): Promise<string> {
    if (existing.state === 'committed-awaiting-coverage') return existing.entryCid!;
    const committed = await this.#settleCommitted(existing);
    if (committed !== null) return committed;
    if (existing.state !== 'permanent') {
      this.#terminalId = existing.id;
      this.#transition('retry-pending', {
        startedAt: null,
        cid: existing.entryCid,
        canCancel: true,
        code: existing.rejectionCode,
      });
      throw new LedgerAdmissionWriterError('retry-pending', {
        cause: Object.assign(new Error('the same event is already waiting to be resent'), {
          code: LEDGER_ADMISSION_ALREADY_PENDING,
        }),
      });
    }
    if (this.#eventExpired(value)) this.#rejectExpiredWrite();
    const failure = ledgerAdmissionOutboxQuotaFailure(
      ledgerAdmissionOutboxUsage(records),
      existing.byteSize,
    );
    if (failure !== null) this.#outboxFull(failure);
    const updatedAt = this.#now();
    await this.#outbox.update(existing.id, { state: 'pending', updatedAt, rejectionCode: null });
    return this.#attempt(
      { ...existing, state: 'pending', updatedAt, rejectionCode: null },
      value,
      () =>
        this.#outbox.update(existing.id, {
          state: 'permanent',
          updatedAt: this.#now(),
          rejectionCode: existing.rejectionCode,
        }),
    );
  }

  /**
   * 使用者再寫入一次的事件（日誌已有它的永久失敗紀錄）已低於推算的年齡下限：不嘗試，回
   * permanent-reject（原因碼 event-expired）。這樣的條目即使提交，fold 也不會套用。
   */
  #rejectExpiredWrite(): never {
    throw new LedgerAdmissionWriterError('permanent-reject', {
      cause: Object.assign(new Error('the event is older than the ledger accepts'), {
        code: LEDGER_ADMISSION_EVENT_EXPIRED,
      }),
    });
  }

  /** 釋放目前已準備事件占用的保護標記與暫存資源。 */
  async #releasePrepared(): Promise<void> {
    const owner = this.#currentPreparedOwner;
    if (owner === null) return;
    this.#currentPreparedOwner = null;
    await this.#database.releasePrepared(owner);
  }

  /**
   * 接收 orbit-log 的孤兒通知：只把自己（clock id 等於本執行期 writerKey）已提交、之後成為孤兒的
   * 條目以同一事件排入重新建立；別人的孤兒不理會。同一孤兒 CID 只排一次。
   * 檢查點控制事件（提案、投票、定稿公告）的條目不重新建立（LEDGER-R-109）：它們的寫入本來就不經
   * 事件日誌，同一錨下由帳本層重送；錨已更換時舊條目不再有作用。
   * 呼叫端只能交來「本執行期由 S 轉成孤兒」的條目（邊界推進、rollback 或提交當下的重判），不能交
   * 開庫重建得到、日誌沒有紀錄的孤兒：那些可能是祖先已隔代淘汰、無法證明已涵蓋的舊條目，重建會
   * 重複套用。開庫時就已是孤兒、日誌仍有待涵蓋紀錄者由整理（{@link #sweepAwaiting}）在涵蓋依據到位
   * 之後判定。
   */
  rebuildOrphans(entries: readonly OrphanedLedgerEntry[]): void {
    if (this.#closed || this.#writerKey === undefined) return;
    let queued = false;
    for (const entry of entries) {
      if (entry.clock.id !== this.#writerKey || this.#seenOrphans.has(entry.hash)) continue;
      if (isCheckpointControlEventValue(entry.value) || isCheckpointAnnouncementValue(entry.value))
        continue;
      this.#runtimeOrphans.add(entry.hash);
      this.#queueOrphan(entry.hash, entry.value);
      queued = true;
    }
    if (queued) this.#startDrain();
  }

  /** 把一筆孤兒以同一事件排入重新建立（記入去重集合）；由呼叫端啟動 drain。 */
  #queueOrphan(hash: string, value: unknown): void {
    this.#seenOrphans.add(hash);
    this.#queue.push({
      value,
      resolve: () => undefined,
      reject: () => undefined,
      orphanHash: hash,
    });
  }

  /**
   * 重新建立一筆自己的孤兒。輪到時再確認：條目仍是孤兒；同一事件的日誌紀錄若已在待送出中，由重送
   * 處理；若最近一次提交的是另一筆條目且它不是孤兒（替代條目仍有效），不再重建。待涵蓋紀錄轉回
   * 待送出重建（createdAt 重設）；日誌沒有紀錄時新增一筆（受名額限制）。事件已低於推算的年齡下限
   * 時不重建：待涵蓋紀錄轉永久失敗（event-expired），沒有紀錄時記下一筆同原因的永久失敗紀錄，兩者
   * 都記下提示。事件鍵已在涵蓋依據的集合內（事件已被套用）時不重建，也不新增或改動紀錄。回傳 null
   * 表示不需要（或不能）重建。
   * 紀錄沒有轉回待送出（回 null、名額不足、讀寫日誌失敗）時把這個孤兒移出去重集合：之後它再成為
   * 孤兒時的通知、或下一輪整理，都能再排一次重建。
   */
  async #processOrphan(hash: string, value: unknown): Promise<string | null> {
    let handedOff = false;
    try {
      return await this.#rebuildOrphan(hash, value, () => (handedOff = true));
    } finally {
      if (!handedOff) this.#seenOrphans.delete(hash);
    }
  }

  /** {@link #processOrphan} 的本體；紀錄轉回待送出（或新增）之後呼叫 handOff。 */
  async #rebuildOrphan(hash: string, value: unknown, handOff: () => void): Promise<string | null> {
    if (this.#entryStatus(hash) !== 'orphan') return null;
    let encoded: ReturnType<typeof encodeLedgerAdmissionEvent>;
    try {
      encoded = encodeLedgerAdmissionEvent(value);
    } catch {
      return null;
    }
    // 事件已被涵蓋依據的那一代套用：不重建，也不新增紀錄（既有紀錄由整理移除）。
    const basis = this.#coverageBasis;
    const timestamp = eventTimestampAndType(value)?.timestamp;
    if (
      basis !== null &&
      timestamp !== undefined &&
      appliedEventKeysHas(
        basis.appliedEventKeys,
        appliedEventKeyFromEventKey(encoded.id),
        timestamp,
      )
    )
      return null;
    const records = await this.#outbox.list();
    const existing = records.find((record) => record.id === encoded.id);
    let record: LedgerAdmissionOutboxRecord;
    if (existing !== undefined) {
      if (existing.state !== 'committed-awaiting-coverage') return null;
      if (existing.entryCid !== hash && this.#entryStatus(existing.entryCid!) !== 'orphan')
        return null;
      if (this.#eventExpired(value)) {
        await this.#markEventExpired(existing);
        this.#republish();
        return null;
      }
      const now = this.#now();
      const patch = {
        state: 'pending',
        createdAt: now,
        updatedAt: now,
        rejectionCode: null,
      } as const;
      await this.#outbox.update(existing.id, patch);
      handOff();
      record = { ...existing, ...patch };
    } else {
      if (this.#eventExpired(value)) {
        const now = this.#now();
        await this.#outbox.put({
          id: encoded.id,
          eventBytes: encoded.eventBytes,
          byteSize: encoded.eventBytes.byteLength,
          createdAt: now,
          updatedAt: now,
          state: 'permanent',
          attempts: 0,
          entryCid: hash,
          rejectionCode: LEDGER_ADMISSION_EVENT_EXPIRED,
        });
        this.#note(LEDGER_ADMISSION_EVENT_EXPIRED);
        this.#republish();
        return null;
      }
      const failure = ledgerAdmissionOutboxQuotaFailure(
        ledgerAdmissionOutboxUsage(records),
        encoded.eventBytes.byteLength,
      );
      if (failure !== null) this.#outboxFull(failure);
      const now = this.#now();
      record = {
        id: encoded.id,
        eventBytes: encoded.eventBytes,
        byteSize: encoded.eventBytes.byteLength,
        createdAt: now,
        updatedAt: now,
        state: 'pending',
        attempts: 0,
        entryCid: null,
        rejectionCode: null,
      };
      await this.#outbox.put(record);
      handOff();
    }
    return this.#attempt(record, value, null);
  }

  /**
   * 一次提交嘗試：以目前 heads prepare、mine、seal，先把紀錄標成 submitting（記下條目 CID）再提交；
   * prepare 的保護持有到提交結束。被切面拒絕（stale-parent）時以同一事件重新建立，最多
   * LEDGER_ADMISSION_MAX_REBUILDS 次，紀錄就地更新（不另寫新列）。提交成功轉為待涵蓋；永久失敗
   * 轉為 permanent；其他失敗回到 pending 等重送。
   * `abandon` 不為 null（使用者這次寫入的嘗試）時，提交開始前的失敗或取消以它還原紀錄（新紀錄移除、
   * 取代的永久失敗紀錄回復原狀）並把原因回給呼叫端；為 null（重送、孤兒重建）時紀錄留著等重送。
   */
  async #attempt(
    record: LedgerAdmissionOutboxRecord,
    value: unknown,
    abandon: (() => Promise<void>) | null,
  ): Promise<string> {
    const startedAt = this.#now();
    const controller = new AbortController();
    this.#currentController = controller;
    this.#currentPreparedOwner = null;
    this.#submissionStarted = false;
    this.#submissionCancelled = false;
    this.#terminalId = null;
    const code =
      abandon === null && this.#isDelayedEvent(value) ? LEDGER_ADMISSION_DELAYED_EVENT : null;
    let attempts = record.attempts;
    let lastCid = record.entryCid;
    const assertNotAborted = (): void => {
      if (controller.signal.aborted || this.#closed)
        throw new LedgerAdmissionWriterError('cancelled');
    };
    try {
      for (let rebuilds = 0; ; rebuilds += 1) {
        this.#transition('preparing', { startedAt, cid: lastCid, canCancel: true, code });
        const prepared = await this.#database.prepare(value);
        this.#currentPreparedOwner = prepared.protectionOwner;
        assertNotAborted();
        this.#transition('mining', { startedAt, cid: lastCid, canCancel: true, code });
        const nonce = await this.#miner.mine(
          { baseDigest: prepared.baseDigest, requiredBits: prepared.requiredBits },
          controller.signal,
        );
        assertNotAborted();
        this.#transition('sealing', { startedAt, cid: lastCid, canCancel: true, code });
        const sealed = await this.#sealEntry(prepared.baseEntry, nonce, this.#scheme);
        assertNotAborted();
        attempts += 1;
        await this.#outbox.update(record.id, {
          state: 'submitting',
          updatedAt: this.#now(),
          attempts,
          entryCid: sealed.cid,
          rejectionCode: null,
        });
        lastCid = sealed.cid;
        this.#submissionStarted = true;
        if (!this.#submissionCancelled)
          this.#transition('submitting', { startedAt, cid: sealed.cid, canCancel: true, code });
        try {
          const result = await this.#database.commitPrepared(sealed.bytes, sealed.cid);
          if (result.hash !== sealed.cid)
            throw new Error('prepared commit returned a different CID');
        } catch (cause) {
          await this.#releasePrepared();
          if (
            isStaleParent(cause) &&
            rebuilds < LEDGER_ADMISSION_MAX_REBUILDS &&
            !this.#submissionCancelled &&
            !this.#closed
          ) {
            // 前一次提交已確定被拒；重新建立的這次在開始提交前，取消不是 uncertain。
            this.#submissionStarted = false;
            continue;
          }
          if (isPermanentFailure(cause))
            return await this.#markPermanent(record.id, lastCid, cause);
          return await this.#markRetryPending(record.id, lastCid, cause);
        }
        // 條目已提交：之後的清理失敗不能讓這筆寫入被當成未送出。
        await this.#releasePrepared().catch(() => undefined);
        try {
          await this.#outbox.update(record.id, {
            state: 'committed-awaiting-coverage',
            updatedAt: this.#now(),
            rejectionCode: null,
          });
        } catch {
          // 條目已提交；紀錄停在 submitting，下一輪重送依 entryCid 查到它在切面內再補記，不重建。
        }
        this.#terminalId = null;
        if (code !== null) this.#note(LEDGER_ADMISSION_DELAYED_EVENT);
        this.#transition('idle', { startedAt: null, cid: null, canCancel: false });
        return sealed.cid;
      }
    } catch (cause) {
      if (cause instanceof LedgerAdmissionWriterError) {
        if (cause.code !== 'cancelled') throw cause;
      }
      // 提交開始前失敗（prepare、mine、seal 或標記 submitting）。
      if (abandon !== null && attempts === record.attempts) {
        try {
          await abandon();
        } catch {
          // 還原失敗時紀錄留在待送出，之後照常重送。
        }
        if (controller.signal.aborted) throw new LedgerAdmissionWriterError('cancelled', { cause });
        throw cause;
      }
      return this.#markRetryPending(record.id, lastCid, cause);
    } finally {
      await this.#releasePrepared();
      this.#currentController = null;
      this.#submissionStarted = false;
      this.#submissionCancelled = false;
    }
  }

  /**
   * 不經過日誌的寫入：prepare、mine、seal 後直接提交，parents 由 prepare 的保護持有到提交結束。
   * 被切面拒絕（stale-parent）時與一般寫入一樣以同一事件重新建立，最多
   * LEDGER_ADMISSION_MAX_REBUILDS 次；其餘失敗不留紀錄，直接回給呼叫端。
   */
  async #processVolatile(value: unknown): Promise<string> {
    const startedAt = this.#now();
    const controller = new AbortController();
    this.#currentController = controller;
    this.#currentPreparedOwner = null;
    this.#submissionStarted = false;
    this.#submissionCancelled = false;
    this.#terminalId = null;
    this.#currentVolatile = true;
    const assertNotAborted = (): void => {
      if (controller.signal.aborted) throw new LedgerAdmissionWriterError('cancelled');
    };
    try {
      for (let rebuilds = 0; ; rebuilds += 1) {
        this.#transition('preparing', { startedAt, cid: null, canCancel: true });
        const prepared = await this.#database.prepare(value);
        this.#currentPreparedOwner = prepared.protectionOwner;
        assertNotAborted();
        this.#transition('mining', { startedAt, cid: null, canCancel: true });
        const nonce = await this.#miner.mine(
          { baseDigest: prepared.baseDigest, requiredBits: prepared.requiredBits },
          controller.signal,
        );
        assertNotAborted();
        this.#transition('sealing', { startedAt, cid: null, canCancel: true });
        const sealed = await this.#sealEntry(prepared.baseEntry, nonce, this.#scheme);
        assertNotAborted();
        this.#submissionStarted = true;
        this.#transition('submitting', { startedAt, cid: sealed.cid, canCancel: false });
        try {
          const result = await this.#database.commitPrepared(sealed.bytes, sealed.cid);
          if (result.hash !== sealed.cid)
            throw new Error('prepared commit returned a different CID');
          return sealed.cid;
        } catch (cause) {
          if (
            isStaleParent(cause) &&
            rebuilds < LEDGER_ADMISSION_MAX_REBUILDS &&
            !controller.signal.aborted &&
            !this.#closed
          ) {
            await this.#releasePrepared();
            this.#submissionStarted = false;
            continue;
          }
          throw new LedgerAdmissionWriterError(
            isPermanentFailure(cause) ? 'permanent-reject' : 'not-retained',
            { cause },
          );
        }
      }
    } catch (cause) {
      if (controller.signal.aborted && !this.#submissionStarted)
        throw new LedgerAdmissionWriterError('cancelled', { cause });
      throw cause;
    } finally {
      await this.#releasePrepared();
      this.#currentController = null;
      this.#submissionStarted = false;
      this.#submissionCancelled = false;
      this.#currentVolatile = false;
    }
  }

  /** 暫時失敗：紀錄回到 pending（保留最近一次的條目 CID 供下次判斷是否其實已提交），中止本次流程。 */
  async #markRetryPending(id: string, entryCid: string | null, cause: unknown): Promise<never> {
    let retryCause = cause;
    try {
      await this.#outbox.update(id, {
        state: 'pending',
        updatedAt: this.#now(),
        rejectionCode: causeCode(cause),
      });
    } catch (updateFailure) {
      retryCause = new AggregateError(
        [cause, updateFailure],
        'outbox retry state persistence failed',
      );
    }
    this.#terminalId = id;
    this.#transition(this.#submissionCancelled ? 'uncertain' : 'retry-pending', {
      cid: entryCid,
      canCancel: true,
      code: causeCode(cause),
    });
    throw new LedgerAdmissionWriterError('retry-pending', { cause: retryCause });
  }

  /** 永久失敗：紀錄轉為 permanent（不計名額、保留最近幾筆供診斷），中止本次流程。 */
  async #markPermanent(id: string, entryCid: string | null, cause: unknown): Promise<never> {
    const code = causeCode(cause) ?? 'permanent-reject';
    try {
      await this.#outbox.update(id, {
        state: 'permanent',
        updatedAt: this.#now(),
        rejectionCode: code,
      });
    } catch (updateFailure) {
      return this.#markRetryPending(id, entryCid, updateFailure);
    }
    this.#terminalId = id;
    this.#transition('permanent-reject', { cid: entryCid, canCancel: true, code });
    throw new LedgerAdmissionWriterError('permanent-reject', { cause });
  }

  /**
   * 開庫還原：執行一輪不理會退避的重送（與執行期的觸發走同一個迴圈，不會重入）。日誌讀取失敗時
   * 拋錯；個別紀錄的暫時失敗只留在 pending、排退避重送。
   */
  async recover(): Promise<void> {
    if (this.#closed) throw new LedgerAdmissionWriterError('closed');
    if (this.#recovering) throw new Error('ledger Admission writer is busy');
    this.#recovering = true;
    try {
      await new Promise<void>((resolve, reject) => {
        this.#passWaiters.push({ resolve, reject });
        this.#requestPass(STARTUP_PASS);
      });
    } finally {
      this.#recovering = false;
    }
  }

  /**
   * 開庫用的還原：先讀一次事件日誌（讀不出來時拋錯，讓開庫失敗；例如
   * LedgerAdmissionOutboxFormatError），再把一輪不理會退避的重送排進 drain 迴圈後立即返回，不等
   * 每筆重新挖礦送出。這一輪完成前 recover／startRecovery 仍不可重入；其中的讀取失敗只排退避。
   * 給了 onCoverageReleased 時，這一輪先移除條目已涵蓋的紀錄（同 {@link releaseCoverage}），整理完成
   * 時（在任何重送之前）以 true 呼叫它；整理失敗就留給之後的重送輪，寫入器關閉時以 false 呼叫。
   */
  async startRecovery(onCoverageReleased?: (released: boolean) => void): Promise<void> {
    if (this.#closed) throw new LedgerAdmissionWriterError('closed');
    if (this.#recovering) throw new Error('ledger Admission writer is busy');
    this.#recovering = true;
    try {
      await this.#outbox.list();
    } catch (cause) {
      this.#recovering = false;
      throw cause;
    }
    if (this.#closed) {
      this.#recovering = false;
      throw new LedgerAdmissionWriterError('closed');
    }
    const settle = (): void => {
      this.#recovering = false;
    };
    this.#passWaiters.push({ resolve: settle, reject: settle });
    if (onCoverageReleased !== undefined) this.#coverageWaiters.push(onCoverageReleased);
    this.#requestPass(BACKGROUND_RECOVERY_PASS);
  }

  /** 中止目前 admission 工作；提交已開始時只能轉為 uncertain，紀錄保留供重送判斷。 */
  async cancelCurrent(): Promise<void> {
    if (this.#terminalId !== null) {
      const id = this.#terminalId;
      if (this.#activity.phase === 'permanent-reject') {
        await this.#outbox.remove(id);
        this.#terminalId = null;
        this.#transition('idle', { startedAt: null, cid: null, canCancel: false });
      } else
        this.#transition('uncertain', { cid: this.#activity.cid, canCancel: true, code: null });
      return;
    }
    if (this.#currentController === null) return;
    if (this.#currentVolatile) {
      // 沒有紀錄可標記：提交開始前中止，開始後結果照常回給呼叫端。
      this.#currentController.abort();
      return;
    }
    this.#submissionCancelled = this.#submissionStarted;
    this.#currentController.abort();
    if (this.#submissionStarted)
      this.#transition('uncertain', { cid: this.#activity.cid, canCancel: true, code: null });
  }

  /** 停止目前帳本或儲存元件並釋放監聽、連線與背景工作。 */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#cancelResendTimer?.();
    this.#cancelResendTimer = null;
    this.#currentController?.abort();
    while (this.#queue.length > 0)
      this.#queue.shift()!.reject(new LedgerAdmissionWriterError('closed'));
    await this.#drainPromise;
    this.#rejectPassWaiters(new LedgerAdmissionWriterError('closed'));
    this.#settleCoverageWaiters(false);
    this.#transition('idle', { startedAt: null, cid: null, canCancel: false });
    this.#observers.clear();
  }
}
