/**
 * DMCA 模組共用型別。表單 schema 對齊「權利人 Notice」與「上傳者 Counter-Notice」兩份介面；
 * NoticeRecord 是儲存層（level）實際落地的完整案卷結構，payload 含申訴人／上傳者聯絡個資，
 * publicView 是刻意去識別化、可安全對外揭露的子集（不含姓名／email／電話／地址）。
 * notice 與 counter-notice 共用同一個 store／同一組 _id 空間，用 type 欄位分辨。
 */

/** 受著作權保護作品的類別。 */
export const COPYRIGHTED_WORK_TYPES = [
  'character',
  'design',
  'name',
  'logo',
  'music',
  'other',
] as const;

/** 被指稱侵權內容的類別；'part' 涵蓋全部零件 type（不用逐一列舉零件細分類）。 */
export const INFRINGING_CONTENT_TYPES = ['part', 'track', 'audio', 'creator-profile'] as const;

/** 通知所主張受著作權保護的作品。 */
export interface CopyrightedWork {
  title: string;
  type: (typeof COPYRIGHTED_WORK_TYPES)[number];
  registrationNumber?: string;
  descriptionOfWork: string;
  dateOfFirstPublication?: string;
}

/** 識別通知中單一被指稱侵權的內容項目。 */
export interface InfringingContentItem {
  type: (typeof INFRINGING_CONTENT_TYPES)[number];
  /**
   * 內容 CID，CIDv1 的 canonical base32 字串（收件時正規化）；表單可填作品 CID，成案時換成它的內容
   * CID。
   */
  cid: string;
  url: string;
  creatorPeerId?: string;
  description: string;
}

/** 定義供應者接受的私人申訴人通知。 */
export interface DMCANotice {
  claimantName: string;
  claimantEmail: string;
  claimantPhone: string;
  claimantAddress: string;
  claimantOrganization?: string;
  isAuthorizedAgent: boolean;
  agentName?: string;
  agentRelationship?: string;
  copyrightedWork: CopyrightedWork;
  infringingContent: InfringingContentItem[];
  goodFaithStatement: boolean;
  perjuryStatement: boolean;
  signature: string;
  signatureDate: string;
  submittedAt: number;
  // ip/ua 僅伺服器側保存、不對外公開；歸檔抹除時一併清除
  ipAddress?: string;
  userAgent?: string;
}

/** 識別下架後由反通知處理的單一項目。 */
export interface TakenDownContentItem {
  /** 原通知列出的內容 CID，CIDv1 的 canonical base32 字串（收件時正規化）。 */
  cid: string;
  url: string;
  description: string;
}

/** 定義標準第一版反通知內容。 */
export interface DMCACounterNoticeV1 {
  readonly schemaVersion: 1;
  readonly uploaderName: string;
  readonly uploaderEmail: string;
  readonly uploaderPhone: string;
  readonly uploaderAddress: string;
  readonly originalNoticeId: string;
  readonly takenDownContent: readonly TakenDownContentItem[];
  readonly goodFaithMistakeOrMisidentification: true;
  readonly perjuryStatement: true;
  readonly federalDistrict: string;
  readonly acceptsServiceFromClaimant: true;
  readonly signature: string;
  readonly signatureDate: string;
  readonly submittedAt: number;
}

/** 以必要身分欄位區分申訴人通知與反通知。 */
export function isNoticePayload(payload: DMCANotice | DMCACounterNoticeV1): payload is DMCANotice {
  return 'claimantEmail' in payload;
}

/** 以十六進位 nonce 與簽章欄位編碼簽署法律內容。 */
export interface SignedWire<T> {
  readonly payload: T;
  readonly timestamp: number;
  readonly nonceHex: string;
  readonly signer: string;
  readonly signatureHex: string;
}

/** 選擇簽署上傳者驗證或明示人工身分審查。 */
export type CounterNoticeSubmissionV1 =
  | {
      readonly mode: 'signed-uploader';
      readonly signed: SignedWire<DMCACounterNoticeV1>;
    }
  | { readonly mode: 'manual-review'; readonly payload: DMCACounterNoticeV1 };

/** 記錄反通知提交者身分的評估方式。 */
export type CounterIdentityStatus =
  'verified-uploader-signature' | 'pending-identity-review' | 'verified-manual' | 'rejected-manual';

/** 追蹤已受理反通知向原申訴人的投遞狀態。 */
export type CounterDeliveryStatus = 'not-ready' | 'pending' | 'delivered' | 'retrying';

/** 記錄依法暫停自動恢復的程序。 */
export interface LitigationHoldEvidence {
  readonly proceeding: 'us-federal-court' | 'copyright-claims-board';
  readonly reference: string;
  readonly receivedAt: number;
}

/** 在共用儲存中區分申訴人通知與上傳者反通知。 */
export type DmcaRecordType = 'notice' | 'counter-notice';

// pending-email-confirm：已提交、待寄信確認信箱真實性（防濫用關卡，尚未打擾任何人）
// received：notice 的信箱已確認、下架未完成（確認後系統立即下架，下架失敗時停在這個狀態，由背景
//   掃描重試）；counter-notice 已受理、等待期已起算
// taken_down：下架已執行、內容已停止由本 provider 供應（信箱確認後系統自動下架、admin 裁定 take_down，
//   或背景下架重試完成）
// rejected_by_admin：admin 裁定不成立
// restored_after_counter：下架的法律阻擋已解除（反通知恢復時點已到時系統自動恢復，或 admin 裁定
//   restore）；各作品 pin 的恢復進度見資源狀態（pinsByContent）
/** 列舉通知與反通知共用的持久生命週期狀態。 */
export type DmcaNoticeStatus =
  | 'pending-email-confirm'
  | 'pending-identity-review'
  | 'received'
  | 'taken_down'
  | 'rejected_by_admin'
  | 'restored_after_counter';

/** 列舉受保護管理 API 接受的營運者裁定。 */
export type DmcaAdminAction = 'take_down' | 'reject' | 'restore' | 'hold' | 'release_hold';

/**
 * 單一作品 pin（或由它們算出的單一內容 CID）在一張 notice 中的資源狀態，與案件的法律狀態分開記錄：
 * - `withdrawn`：本案件下架時已停止供應，本案件仍在下架狀態。
 * - `restoring`：本案件已解除法律阻擋，恢復待完成；排程器在 `nextAttemptAt` 嘗試，未完成時依退避
 *   間隔重試。
 * - `restored`：已恢復供應，結果見 {@link DmcaRestoreOutcome}（`repinned` 或 `already-pinned`）。帶有
 *   `nextAttemptAt` 時還有請求者在等待自己的配額（{@link DmcaWithdrawnPin.waiting}），排程器只處理這些
 *   請求者，其間作品進入治理黑名單時轉為 `unrestorable`；沒有時為終態。
 * - `absent`：確定無法由本機恢復：Kubo 明確回報有塊不在本機，或內容不合格。終態。
 * - `unrestorable`：不自動恢復：案卷沒有留下完整的 pin metadata、保存它的請求全部取消，或作品在治理
 *   黑名單上。終態。
 */
export type DmcaCidResourceStatus =
  'withdrawn' | 'restoring' | 'restored' | 'absent' | 'unrestorable';

/** 恢復中的 CID 最近一次嘗試沒有完成的原因。 */
export type DmcaRestoreRetryReason =
  /** 解除法律阻擋後，第一次嘗試之前。 */
  | 'not-attempted'
  /** 仍被其他 notice 下架。 */
  | 'blocked-by-other-notice'
  /** 節點帳本記作品為退役；取消退役之後放回。 */
  | 'work-retired'
  /** 查詢 Cluster 的 pin 記錄失敗。 */
  | 'pin-record-check-failed'
  /**
   * Cluster 的記錄缺少要放回的請求者，而記錄沒有大小或內容 CID、或還沒入帳，本機也沒有完整、合格的
   * 內容：請求者列在等待中，之後再嘗試。
   */
  | 'pin-record-incomplete'
  /** 從本機 Kubo 量測內容時發生「不在本機」以外的錯誤。 */
  | 'content-check-failed'
  /**
   * 配額保留被拒：配額帳不可用、同一 CID 已有進行中的保留，或保留後會超過該 signer 的 pin 數上限、
   * 該 signer 的容量上限或 provider 全域容量上限。
   */
  | 'quota-rejected'
  /** Cluster pin 失敗、在時限內沒有回報已 pin，或 pin 完成後有區塊不在本機。 */
  | 'pin-failed'
  /** 量測確定無法由本機恢復，取消 Cluster 上與本案相符、未入帳的 pin 失敗。 */
  | 'pin-cancel-failed';

/** 終態 CID 的結果。 */
export type DmcaRestoreOutcome =
  /**
   * 本案件的恢復嘗試完成 re-pin 並入帳；Cluster 上已有與保存的 pin metadata 相符、未入帳的
   * pin 時，沿用它並補入帳。
   */
  | 'repinned'
  /** 輪到時 Cluster 已有該 CID 已入帳或屬於他人的 pin 記錄，沿用該記錄、不入帳。 */
  | 'already-pinned'
  /** Kubo 明確回報有塊不在本機。 */
  | 'not-found-locally'
  /** 內容不合格（雜湊不符、非 canonical、超過上限）。 */
  | 'invalid-content'
  /** 案卷沒有留下完整的 pin metadata。 */
  | 'pin-metadata-missing'
  /** 恢復之前，保存這件作品的請求全部取消。 */
  | 'requests-cancelled'
  /** 恢復時，或還有請求者在等待配額時，作品在治理黑名單上。 */
  | 'blacklisted';

/** 單一作品 pin 或單一內容 CID 的資源狀態與恢復進度。 */
export interface DmcaCidResource {
  status: DmcaCidResourceStatus;
  /** 狀態最後一次變更或嘗試的時刻。 */
  updatedAt: number;
  /** 狀態最後一次改變的時刻；嘗試之後狀態不變時維持原值。 */
  statusChangedAt: number;
  /** 已進行的恢復嘗試次數；`withdrawn` 時為 0。 */
  restoreAttempts: number;
  /** 下一次嘗試的時刻；`restoring`，以及 `restored` 而還有請求者在等待時才有。 */
  nextAttemptAt?: number;
  /** 最近一次嘗試沒有完成的原因；與 `nextAttemptAt` 同時存在。 */
  retryReason?: DmcaRestoreRetryReason;
  /** `restored`、`absent` 與 `unrestorable` 的結果。 */
  outcome?: DmcaRestoreOutcome;
}

/**
 * 資源狀態的彙總，由各項的 {@link DmcaCidResourceStatus} 依序判定。案件層級的各項是案卷的每一筆作品
 * pin，加上沒有任何 pin 的內容 CID；收件匣的各項是屬於該上傳者的內容 CID。
 * - `withdrawn`：有一項為 `withdrawn`。
 * - `restoring`：有一項為 `restoring`。
 * - `available`：全部為 `restored`。
 * - `missing`：沒有任何一項為 `restored`（全部為 `absent` 或 `unrestorable`）。
 * - `partial`：其餘（部分 `restored`，其餘為 `absent` 或 `unrestorable`）。
 */
export type DmcaResourceAvailability =
  'withdrawn' | 'restoring' | 'available' | 'partial' | 'missing';

/** 在案件稽核軌跡中記錄一筆已驗證營運者裁定。 */
export interface DecisionLogEntry {
  action: DmcaAdminAction;
  reason: string;
  at: number;
  /** 由受保護的管理端部署設定注入，不接受 request body 自報。 */
  operatorId: string;
}

/** 提供受保護營運者清單使用的去識別案件列。 */
export interface AdminNoticeSummary {
  id: string;
  type: DmcaRecordType;
  status: DmcaNoticeStatus;
  createdAt: number;
  processedAt?: number;
  affectedCidCount: number;
  claimantLabelRedacted: string;
  hasPendingCounter: boolean;
  litigationHold: boolean;
}

/** 向已驗證營運者提供完整私人案件檢視。 */
export interface AdminNoticeDetail {
  id: string;
  type: DmcaRecordType;
  status: DmcaNoticeStatus;
  payload: DMCANotice | DMCACounterNoticeV1;
  affectedCIDs: string[];
  createdAt: number;
  processedAt?: number;
  litigationNoticedAt?: number;
  litigationHoldEvidence?: LitigationHoldEvidence;
  waitingPeriodEndDate?: number;
  restorationEligibleAt?: number;
  acceptedAt?: number;
  counterIdentityStatus?: CounterIdentityStatus;
  counterSignerPeerId?: string;
  counterIdentityDecisionAt?: number;
  counterIdentityDecisionReason?: string;
  counterIdentityDecisionOperatorId?: string;
  counterDeliveryStatus?: CounterDeliveryStatus;
  counterDeliveryAttemptCount?: number;
  counterDeliveryNextAttemptAt?: number;
  counterDeliveredAt?: number;
  counterDeliveryLastErrorCode?: string;
  /** 由案卷的各筆作品 pin 彙總；案卷沒有資源狀態（下架開始之前、反通知）時省略。 */
  resourceAvailability?: DmcaResourceAvailability;
  /** 各內容 CID 的資源狀態；下架開始之前與反通知為空物件。 */
  resourceByCid: Record<string, DmcaCidResource>;
  /** 各內容 CID 下架的作品 pin；下架開始之前與反通知為空物件。 */
  pinsByContent: Record<string, DmcaWithdrawnPin[]>;
  decisionLog: DecisionLogEntry[];
}

/** 包含刻意去識別且可安全公開報告的案件欄位。 */
export interface PublicView {
  noticeIdShort: string;
  // 組織公開／個人遮蔽：claimantOrganization 有填就顯示組織名，否則顯示「個人」通用標籤
  claimantOrgRedacted: string;
  cidsAffected: string[];
  status: DmcaNoticeStatus;
  timestamps: { createdAt: number; processedAt?: number };
}

/** 保存單一案件的完整私人狀態、稽核歷程與保留中繼資料。 */
export interface NoticeRecord {
  _id: string;
  type: DmcaRecordType;
  status: DmcaNoticeStatus;
  payload: DMCANotice | DMCACounterNoticeV1;
  /** 案件涉及的內容 CID，不重複。 */
  affectedCIDs: string[];
  createdAt: number;
  /**
   * 法律狀態（`status`）、訴訟保留（`litigationNoticedAt` 是否存在）或 `waitingPeriodEndDate`
   * 最後一次改變的時刻；建立時為 `createdAt`。
   */
  legalStateChangedAt: number;
  processedAt?: number;
  litigationNoticedAt?: number;
  litigationHoldEvidence?: LitigationHoldEvidence;
  waitingPeriodEndDate?: number;
  restorationEligibleAt?: number;
  acceptedAt?: number;
  counterIdentityStatus?: CounterIdentityStatus;
  counterSignerPeerId?: string;
  counterIdentityDecisionAt?: number;
  counterIdentityDecisionReason?: string;
  counterIdentityDecisionOperatorId?: string;
  counterDeliveryStatus?: CounterDeliveryStatus;
  counterDeliveryAttemptCount?: number;
  counterDeliveryNextAttemptAt?: number;
  counterDeliveredAt?: number;
  counterDeliveryLastErrorCode?: string;
  /**
   * 各內容 CID 下架的作品 pin：下架開始時列舉 Cluster 上保存該內容的每一筆 pin 並全部記為
   * `withdrawn`，下架期間在 Cluster 上發現的同內容 pin 也補進來；解除法律阻擋時記為 `restoring`，
   * 之後逐筆進入終態。鍵與 `affectedCIDs` 相同；下架開始之前與反通知沒有這個欄位。內容與案件層級的
   * 狀態由它算出，不另外保存。
   */
  pinsByContent?: Record<string, DmcaWithdrawnPin[]>;
  publicView: PublicView;
  /** 一次性確認 token（隨機 32 bytes hex）；confirm 成功後立刻清空，防止重放。 */
  confirmToken?: string;
  /** 確認信「實際寄送成功」的時間戳；同信箱冷卻判斷用——若上一筆 pending 案的確認信從未
   * 成功寄出（SMTP 失敗等），不能被冷卻擋死，下次同信箱提交仍應重新嘗試寄送（見
   * service.ts 的 submitNotice／submitCounter）。 */
  confirmMailSentAt?: number;
  /** admin 裁決稽核軌跡；每次 adminDecide／自動 restore 都附加一筆，供合規稽核與透明度統計使用。 */
  decisionLog: DecisionLogEntry[];
}

/** 保留恢復先前移除 pin 所需的最小供應者本機資料。 */
export interface DmcaPinMetadata {
  category: string;
  /** 下架時的請求者，扣除之後取消的，依加入的先後排列；沒有請求者時省略。 */
  signers?: string[];
  logicalSizeBytes: number;
  source: 'api' | 'auto';
}

/** Cluster 上保存某份內容的一筆 pin。 */
export interface DmcaContentPin {
  /** pin 的 CID（作品 CID）。 */
  cid: string;
  /** pin 保存的內容 CID；pin 記錄沒有內容 CID 時為 pin 自身的 CID。 */
  content: string;
  /** pin 記錄中最早加入、還在集合裡的請求者；由 provider 自己的 pin metadata 解析，不採信通知表單的 creatorPeerId。 */
  uploader?: string;
  /** 恢復原 pin 與雙配額所需的最小 metadata；pin 記錄不完整時省略。 */
  metadata?: DmcaPinMetadata;
}

/**
 * 案卷記下的一筆已下架作品 pin 與它的資源狀態；不含表單聯絡個資。`uploader` 記下架時的上傳者，請求者
 * 取消之後不變。
 */
export interface DmcaWithdrawnPin extends Omit<DmcaContentPin, 'content'> {
  resource: DmcaCidResource;
  /**
   * 作品已恢復保存，而這些請求者的個人配額放不下、還在等待；依加入的先後排列，都在
   * `metadata.signers` 裡。沒有人在等待時省略。
   */
  waiting?: string[];
  /**
   * 保存這件作品的請求全部取消：白名單成員取消整件，或 `source` 為 `api` 的 pin 沒有剩下的請求者。
   * 解除法律阻擋後不恢復這筆 pin。
   */
  cancelled?: true;
}

/** 收件匣中一張案件屬於該上傳者的內容 CID 在各資源狀態的數量。 */
export type DmcaInboxResourceCounts = Record<DmcaCidResourceStatus, number>;

/**
 * 經 requester 驗簽後才回傳的 provider-local 案件摘要，只計屬於該上傳者的內容 CID（該內容有該
 * 上傳者的作品 pin），狀態只由該上傳者自己的 pin 算出；不得加入表單 payload 欄位。
 */
export interface ProviderDmcaInboxSummary {
  /** 案號（ULID）。 */
  noticeId: string;
  legalStatus: DmcaNoticeStatus;
  /** 由屬於該上傳者的內容 CID 的資源狀態彙總。 */
  resourceAvailability: DmcaResourceAvailability;
  /** 屬於該上傳者的內容 CID 數。 */
  cidCount: number;
  /** 屬於該上傳者的內容 CID 在各資源狀態的數量；總和等於 `cidCount`。 */
  resourceCounts: DmcaInboxResourceCounts;
  waitingPeriodEndDate?: number;
  litigationHold: boolean;
  /**
   * 該上傳者可見內容最後一次改變的時刻：案卷的 `legalStateChangedAt` 與該上傳者各筆 pin 的
   * `statusChangedAt` 中最晚者。
   */
  updatedAt: number;
}

/** 經 requester 驗簽後才回傳的 provider-local 單一案件明細；不得加入表單 payload 欄位。 */
export interface ProviderDmcaInboxEntry {
  /** 案號（ULID）。 */
  noticeId: string;
  /** 屬於該上傳者的內容 CID，依案卷順序。 */
  affectedCIDs: string[];
  legalStatus: DmcaNoticeStatus;
  /** 由 `resourceByCid` 彙總。 */
  resourceAvailability: DmcaResourceAvailability;
  /** 上傳者名下各內容 CID 的資源狀態；鍵與 `affectedCIDs` 相同。 */
  resourceByCid: Record<string, DmcaCidResourceStatus>;
  waitingPeriodEndDate?: number;
  litigationHold: boolean;
  /** 與 {@link ProviderDmcaInboxSummary.updatedAt} 相同。 */
  updatedAt: number;
}
