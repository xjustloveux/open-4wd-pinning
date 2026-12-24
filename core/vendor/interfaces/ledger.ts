/**
 * Ledger — 事件帳本的可替換抽象（append-only、事件簽章、帳本檢查點多簽）；
 * 方法面＝完整 LedgerApi 中以介面層型別可表達的子集（比賽記錄查詢／經濟 config
 * 等需實作層型別的方法屬 src/ledger 具體類）。
 */
import type { CID, PeerId, Result, Signature, Timestamp, Unsubscribe } from './shared';

/** 一筆本機帳本寫入從排隊到確定結果的生命週期。 */
export type LedgerAdmissionPhase =
  | 'idle'
  | 'queued'
  | 'preparing'
  | 'mining'
  | 'sealing'
  | 'submitting'
  | 'retry-pending'
  | 'permanent-reject'
  | 'uncertain'
  /** 准入事件日誌名額已滿，新的寫入被拒；code 區分待送出名額與待涵蓋名額。 */
  | 'outbox-full';

/**
 * 准入事件日誌給使用者的提示：delayed-event 是較早記下的事件已照常補送；retry-expired 是待送出紀錄
 * 超過保留期、不再重送；event-expired 是事件已早於帳本可接受的時限（fold 年齡下限）、無法再送出或
 * 重新建立，需要時由使用者重新操作。
 */
export interface LedgerAdmissionNotice {
  readonly kind: 'delayed-event' | 'retry-expired' | 'event-expired';
  /** 寫入器內遞增的序號；介面以它分辨新提示與已關閉的提示。 */
  readonly sequence: number;
  /** 同一輪重送內同種提示涵蓋的紀錄筆數。 */
  readonly count: number;
}

/** 本機帳本工作狀態；不含 raw error 或事件內容，可安全直接呈現在全域 UI。 */
export interface LedgerAdmissionActivity {
  readonly phase: LedgerAdmissionPhase;
  readonly queued: number;
  readonly startedAt: number | null;
  readonly cid: string | null;
  readonly canCancel: boolean;
  readonly code: string | null;
  /**
   * 最近一次延遲事件補送的提示；之後的階段變化都帶著它，直到下一次延遲補送取代，不因同一輪後續
   * 紀錄的狀態消失。沒有時省略。
   */
  readonly delayedNotice?: LedgerAdmissionNotice;
  /** 最近一次待送出紀錄超過保留期被移出（retry-expired）的提示；保留方式同 delayedNotice。 */
  readonly retryExpiredNotice?: LedgerAdmissionNotice;
  /**
   * 最近一次因事件超出帳本可接受的時限而不再送出或重新建立（event-expired）的提示；保留方式同
   * delayedNotice，與 retryExpiredNotice 各自保留、互不取代。
   */
  readonly eventExpiredNotice?: LedgerAdmissionNotice;
}

/** 帳本自動復原的階段：閒置、ingest recovery 重試中、啟動 checkpoint 掃描重試中。 */
export type LedgerRecoveryPhase = 'idle' | 'ingest-recovery' | 'checkpoint-scan-retry';

/**
 * 定稿公告最近一次送不出去的原因：切面容量拒絕（cut-full）、待送出清單已滿使新的定稿被拒
 * （announcement-backlog-full）、該本體的憑證在本機取不到（certificate-unavailable）、其他寫入或
 * 儲存失敗（send-failed）、帳本在衝突隔離中而停送（conflict-quarantine；不計入 attempts、不排
 * 重試）。
 */
export type LedgerPendingAnnouncementErrorCode =
  | 'cut-full'
  | 'announcement-backlog-full'
  | 'certificate-unavailable'
  | 'send-failed'
  | 'conflict-quarantine';

/**
 * 本機已定稿、定稿公告尚未確認送出的情形。公告由舊到新送出，最舊一筆送不出時其後的也不送，
 * 所以 oldestCheckpointCid 就是目前卡住的那一筆。不影響業務讀寫，與 phase 互不遮蓋。
 */
export interface LedgerPendingAnnouncementStatus {
  /** 待送出的公告筆數。 */
  readonly count: number;
  /** 最舊一筆待送出公告所指的檢查點 CID。 */
  readonly oldestCheckpointCid: CID;
  /** 連續失敗的送出輪數；任何一輪把清單送完即歸零。 */
  readonly attempts: number;
  readonly lastErrorCode: LedgerPendingAnnouncementErrorCode | null;
  /** 最近一次錯誤的名稱與訊息的截短摘要。 */
  readonly lastError: string | null;
}

/**
 * 寬限時間過後仍沒有追上來源時的原因：本機檢查點切面已到容量上限（cut-full）、本機最新一代的
 * 狀態塊取不到（state-unavailable）、其餘一律歸為條目補不齊（entries-unavailable）。
 */
export type LedgerSyncBehindReason = 'cut-full' | 'entries-unavailable' | 'state-unavailable';

/**
 * 最近一次向對等節點比對最新檢查點的結果：current＝沒有來源回報比本機新的一代；newer＝來源有
 * 本機鏈之後的有效各代；no-checkpoint＝本機與來源都尚無檢查點；no-source＝沒有取得可用的結果；
 * conflicting-chains＝取得兩條驗得過而互斥的鏈；base-unavailable＝本機讀不到比對所需的資料（本機
 * 鏈或最新一代之後生效的簽署者集合）；failed＝查詢本身失敗。
 */
export type LedgerSyncQueryOutcome =
  | 'current'
  | 'newer'
  | 'no-checkpoint'
  | 'no-source'
  | 'conflicting-chains'
  | 'base-unavailable'
  | 'failed';

/**
 * 本機帳本相對於對等節點的同步狀態；只供標示，不改變業務讀寫的行為。由持有檢查點同步請求端的
 * 組裝層提供；沒有設定檢查點同步的節點沒有這份狀態。
 */
export interface LedgerSyncStatus {
  /**
   * 同步中：本機以簽章鏈信任某一代檢查點為起點，而且還沒有以全量重算驗過任何一代時，為起點那
   * 一代的 CID；否則為 null。
   */
  readonly trustedBase: CID | null;
  /** 為本機所在的鏈作證的來源少於兩個（依啟動或最近一次有結果的比對）。 */
  readonly singleSource: boolean;
  /** 已知最新的一代距本機時鐘超過可接受的帳齡。 */
  readonly stale: boolean;
  /**
   * 有來源回報了不在已知鏈上的檢查點，而無法取得它的鏈來判定；鏈通過簽章驗證而超過由本機時鐘
   * 推得的代數上界的來源也算。
   */
  readonly unresolved: boolean;
  /** 落後：來源有本機鏈之後的有效各代、本機還沒有採納到其中最新的一代；沒有落後時為 null。 */
  readonly behind: {
    /** 落後的代數（來源最新一代與本機最新一代之間的距離）。 */
    readonly generations: number;
    /** 來源最新一代的 CID。 */
    readonly remoteLatest: CID;
    /** 第一次發現落後的時間。 */
    readonly since: Timestamp;
    /** 簽署「本機最新一代的下一代」的簽署者集合（字串升冪）。 */
    readonly authority: readonly PeerId[];
    /** 寬限時間過後仍未追上的原因；還在寬限時間內為 null。 */
    readonly reason: LedgerSyncBehindReason | null;
    /**
     * 寬限時間已過、距上一次重新啟動也已滿最短間隔：建議以本機最新一代為起點重新啟動到來源的
     * 最新一代。是否執行由上層決定。
     */
    readonly rebaseAdvised: boolean;
  } | null;
  /** 取得了兩條驗得過而互斥的鏈；沒有時為 null。 */
  readonly conflict: {
    /** 兩條鏈共同的最後一代；由第一代就不同時為 null。 */
    readonly previous: CID | null;
    /** 接在 previous 之後的兩個不同本體。 */
    readonly candidates: readonly [CID, CID];
    /** 其中一條是本機已採納的鏈。 */
    readonly localInvolved: boolean;
  } | null;
  /** 最近一次比對；尚未比對過時為 null。 */
  readonly lastQuery: {
    readonly at: Timestamp;
    readonly outcome: LedgerSyncQueryOutcome;
    /** 這次詢問的來源數。 */
    readonly asked: number;
    /** 沒有回應或暫時無法回答的來源數。 */
    readonly unreachable: number;
    /** 這次不採用的來源數。 */
    readonly rejected: number;
  } | null;
}

/** 帳本自動復原狀態；lastError 只含錯誤名稱與訊息的截短摘要，不含事件內容。 */
export interface LedgerRecoveryStatus {
  readonly phase: LedgerRecoveryPhase;
  /**
   * 該階段已失敗並排定下一次重試的重建（啟動掃描為掃描）次數；進入 ingest failure 後立即執行的
   * 第一次 recovery 失敗也計入。
   */
  readonly attempts: number;
  /** 最近錯誤的「名稱: 訊息」截短摘要；沒有錯誤時為 null。 */
  readonly lastError: string | null;
  /**
   * 最近的錯誤帶有本機內容儲存故障摘要時的摘要本身（固定代碼、錯誤名稱與字串 code，不截短、不含
   * 錯誤訊息原文）；其餘情形沒有這個欄位。
   */
  readonly localStorageFailure?: string;
  /** 有定稿公告待送出時才存在；清單為空時沒有這個欄位。 */
  readonly pendingAnnouncement?: LedgerPendingAnnouncementStatus;
  /**
   * 目前的失敗屬於「本機帳本資料要清空後重新同步才能恢復」時的固定代碼（重試不會恢復）；其餘
   * 情形沒有這個欄位。
   */
  readonly resyncRequired?: string;
  /** 相對於對等節點的同步狀態；組裝層沒有提供時沒有這個欄位。與 phase 互不遮蓋。 */
  readonly sync?: LedgerSyncStatus;
  /**
   * 本次開庫以來 onEvent 訂閱者拋出例外的次數與最近一次的摘要；沒有發生過時沒有這個欄位。訂閱者
   * 彼此隔離：拋出例外的訂閱者不影響其他訂閱者、不改變 phase，該筆事件照常記為已通知。`close` 與
   * `open` 失敗時歸零。
   */
  readonly eventSubscriberFailures?: LedgerEventSubscriberFailures;
}

/** onEvent 訂閱者拋出例外的累計；lastError 只含錯誤名稱與訊息的截短摘要。 */
export interface LedgerEventSubscriberFailures {
  readonly count: number;
  readonly lastError: string;
}

/** 事件帳本的同步、追加、查詢、衍生與 admission 控制契約。 */
export interface Ledger {
  /** 連線目標位址＝鏈身分（build 注入的 LEDGER_DB_ADDRESS） */
  readonly ledgerAddress: string;
  /** 上線並 sync 至最新檢查點 */
  open(myPeerId: PeerId): Promise<Result<void>>;
  /** 標準單簽事件：自動 stamp（timestamp／peerId）＋自動簽章 */
  appendEvent<T extends LedgerEvent>(
    event: Omit<T, 'signature' | 'peerId' | 'timestamp'>,
  ): Promise<Result<EventId>>;
  /**
   * 讀指定 checkpoint 之後的事件；該 checkpoint 不在本機時迭代即拋錯。本機不保證保留 checkpoint
   * 之前的條目，沒有全史讀取。事件自帶 BaseEvent.signature（非 SignedPayload——事件無 nonce、
   * CID 冪等＋首播時戳容差取代重放防護）
   */
  readEvents(sinceCheckpoint: CID): AsyncIterable<LedgerEvent>;
  getDerivedState(): Promise<DerivedState>;
  /** 純函數重算（不動本機 cache）；拉不齊（總超時）回 null */
  deriveStateAt(logHeadCids: readonly CID[]): Promise<DerivedState | null>;
  /** 同步／診斷用完整 frontier；空帳本回空集合 */
  getLatestLogHeads(): Promise<readonly CID[]>;
  onEvent(handler: (event: LedgerEvent) => void): Unsubscribe;
  onAdmissionActivity(handler: (activity: LedgerAdmissionActivity) => void): Unsubscribe;
  cancelAdmissionWork(): Promise<void>;
  /** 自動復原狀態（ingest recovery／啟動掃描重試）與定稿公告待送出的情形，供介面顯示。 */
  getRecoveryStatus(): LedgerRecoveryStatus;
  /**
   * 唯讀查詢：已寫入 log、尚未被最新已採納檢查點涵蓋的自有條目數（清空本機帳本或重新啟動到較新
   * 一代時可能需要重新操作的筆數）。帳本沒有開啟或查詢失敗時回 null（無法確認）。
   */
  countOwnUncoveredEntries(): Promise<number | null>;
  /**
   * 唯讀查詢：上一項的自有條目中，清空本機帳本或重新啟動到較新一代之後無法自動以同一事件重新送出
   * 的筆數：准入事件日誌沒有它的紀錄，或事件已早於帳本可接受的時限。檢查點控制事件不計入（它們
   * 不經事件日誌，換到較新一代之後也不再有作用）。帳本沒有開啟或查詢失敗時回 null（無法確認）。
   */
  countOwnUnrebuildableEntries(): Promise<number | null>;
  /**
   * 提案：已鎖定時回傳表內得票最多的本體、不投新票；未鎖定時依票數序覆核表內本體並投第一個
   * 通過者；沒有本體通過覆核（含表為空）時本節點須為本輪指定提案者才產生新本體；quorum 為 1
   * 時直接定稿。已鎖定自己提出的本體而帳本沒有該提案時，重送同一本體的提案事件，不產生新本體。
   */
  proposeCheckpoint(): Promise<Result<CheckpointProposeOutcome>>;
  /** 覆核待定稿表中的本體（便宜檢查後重算比對）並寫入本節點的投票。 */
  signCheckpoint(checkpointCid: CID): Promise<Result<CheckpointSignOutcome>>;
  /**
   * 以待定稿表中的票組成憑證定稿本體，回傳檢查點（本體）CID；已是最新檢查點時冪等成功。成功代表
   * 本機已採納該檢查點並推進邊界；定稿公告在這之後才寫入，寫入失敗不影響結果，由帳本在背景重送。
   */
  finalizeCheckpoint(checkpointCid: CID): Promise<Result<CID>>;
  /** 待定稿表的檢視（本體、票、可定稿本體、本機鎖定、重複簽署與卡死狀態）。 */
  getPendingCheckpoints(): Promise<Result<object>>;
  /** 本機時鐘所在的輪次、指定提案者與觸發條件。 */
  getCheckpointRound(): Promise<Result<CheckpointRoundSummary>>;
  /** 卡死滿下限後人工釋放本節點的投票鎖定（需逐字確認）。 */
  releaseCheckpointVoteLock(request: CheckpointVoteLockReleaseRequest): Promise<Result<void>>;
  getLatestCheckpoint(): Promise<Result<CID>>;
  syncFromCheckpoint(): Promise<Result<void>>;
  syncEventsSince(cids: readonly CID[]): Promise<Result<number>>;
}
/** 已寫入帳本事件的穩定識別碼。 */
export type EventId = string;

/** 所有帳本事件的共同底座 */
export interface BaseEvent {
  type: string;
  timestamp: Timestamp;
  /** 簽署者 */
  peerId: PeerId;
  /** 對 canonical 序列化簽章 */
  signature: Signature;
  /** 因果關係（可選） */
  parentEventCid?: CID;
}

/**
 * 介面層的結構上界；production persistence 不是開放 type：custom access-controller
 * 以 src/ledger/ledger-admission 的封閉事件目錄與 exact deep schema 在落盤前裁定。
 */
export type LedgerEvent = BaseEvent;

/** 全帳本推導狀態契約上界——完整巢狀結構（hot／cold）見 src/ledger DerivedState */
export type DerivedState = object;

/** proposeCheckpoint 的結果；檢查點 CID 即本體 CID。 */
export interface CheckpointProposeOutcome {
  readonly checkpointCid: CID;
  readonly kind: 'proposed' | 'existing';
  /** 本次呼叫是否寫入了本節點的一票。 */
  readonly voted: boolean;
  /** quorum 為 1 時本次直接定稿的檢查點 CID；其餘為 null。 */
  readonly finalizedCid: CID | null;
}

/** signCheckpoint 的結果。 */
export interface CheckpointSignOutcome {
  readonly checkpointCid: CID;
  readonly kind: 'signed' | 'already-signed';
}

/** 檢查點輪次與觸發條件（本體結構見 src/ledger）。 */
export interface CheckpointRoundSummary {
  readonly previousCheckpointCid: CID | null;
  readonly round: number | null;
  readonly proposer: PeerId | null;
  readonly roundStartsAt: Timestamp | null;
  readonly roundEndsAt: Timestamp | null;
  readonly trigger: {
    readonly satisfied: boolean;
    readonly reason: 'genesis' | 'interval' | 'entry-count' | 'entry-bytes' | null;
    readonly entryCount: number;
    readonly entryBytes: number;
  };
}

/** 人工釋放投票鎖定的請求。 */
export interface CheckpointVoteLockReleaseRequest {
  readonly previousCheckpointCid: CID | null;
  readonly fromCheckpointCid: CID;
  readonly toCheckpointCid: CID;
  readonly confirmation: string;
}
