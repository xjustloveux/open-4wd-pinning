/**
 * DMCA 業務邏輯層：notice／counter-notice 生命週期、admin 裁決、每日掃描、透明度彙總。
 * 儲存與寄信皆經注入（NoticeStore／Mailer），take_down／restore 的實際 unpin／re-pin 也經
 * 注入的 executor 完成——本檔完全不碰 IPFS Cluster，只決定「什麼時候該呼叫」。時鐘同樣注入，
 * 讓 72 小時未確認 Notice 清除、13–14 工作日反通知等待視窗都可以在測試裡用假時鐘瞬間推進驗證，不必真的
 * 等待。
 * 兩項強化：①寄信例外一律經 safeSend 收斂吞掉、只記警告，絕不反向阻斷已經持久化的案卷
 * 回傳；同信箱冷卻只在「上一筆確認信已確定寄送成功」時才生效，避免 SMTP 暫時故障把申訴人
 * 永久卡死收不到任何確認信。②counter-notice 需 original 已 take_down 才能提交；
 * 可驗證 uploader 簽章即受理，無簽章則等待人工身分審查；二者均只在接受時起算。
 */
import { randomBytes } from 'node:crypto';
import { ulid } from 'ulid';
import { pinContentOf, type PinRecord } from '../pinning';
import { addBusinessDays } from './business-days';
import { normalizeDmcaCid } from './cid';
import { inboxEntryOf, inboxSummaryOf } from './inbox-view';
import {
  AGENT_RELATIONSHIP_MAX_CHARS,
  CONTENT_DESCRIPTION_MAX_CHARS,
  CONTENT_ITEMS_MAX,
  CONTENT_URL_MAX_CHARS,
  CREATOR_PEER_ID_MAX_CHARS,
  EMAIL_MAX_CHARS,
  FEDERAL_DISTRICT_MAX_CHARS,
  INBOX_PAGE_ENTRIES,
  ORIGINAL_NOTICE_ID_MAX_CHARS,
  PERSON_NAME_MAX_CHARS,
  PHONE_MAX_CHARS,
  POSTAL_ADDRESS_MAX_CHARS,
  SIGNATURE_DATE_MAX_CHARS,
  SIGNATURE_MAX_CHARS,
  WORK_DESCRIPTION_MAX_CHARS,
  WORK_PUBLICATION_DATE_MAX_CHARS,
  WORK_REGISTRATION_NUMBER_MAX_CHARS,
  WORK_TITLE_MAX_CHARS,
} from './limits';
import {
  createMailerCounterNoticeDelivery,
  MailerQueueFullError,
  type CounterNoticeDeliveryPort,
  type Mailer,
} from './mailer';
import {
  cancelledResource,
  dmcaRestoreRetryDelayMs,
  dmcaRestoreTimerDelayMs,
  DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS,
  isRestoreDue,
  nextRestoreAttemptAt,
  pinsOf,
  requestersToRestore,
  resourceAvailabilityOf,
  resourceByCidOf,
  shouldLogRepeatedRestoreFailure,
  SYSTEM_RESTORE_TIMER,
  unsettledPinOf,
  uploadersOf,
  withoutRequester,
  withRequesters,
  type DmcaRestoreTimer,
} from './resource-state';
import { isRedactionDue, redactPayload, type NoticeStore } from './store';
import { isBlockingTakedown, type DmcaTakedownSet } from './takedown-set';
import { COPYRIGHTED_WORK_TYPES, INFRINGING_CONTENT_TYPES, isNoticePayload } from './types';
import type {
  AdminNoticeDetail,
  AdminNoticeSummary,
  CopyrightedWork,
  CounterIdentityStatus,
  CounterNoticeSubmissionV1,
  DecisionLogEntry,
  DmcaAdminAction,
  DmcaCidResource,
  DmcaCidResourceStatus,
  DmcaContentPin,
  DMCACounterNoticeV1,
  DMCANotice,
  DmcaNoticeStatus,
  DmcaPinMetadata,
  DmcaRestoreOutcome,
  DmcaRestoreRetryReason,
  DmcaWithdrawnPin,
  InfringingContentItem,
  LitigationHoldEvidence,
  NoticeRecord,
  PublicView,
  ProviderDmcaInboxEntry,
  ProviderDmcaInboxSummary,
  TakenDownContentItem,
} from './types';

const CONFIRM_TOKEN_BYTES = 32;
const UNCONFIRMED_TTL_MS = 72 * 60 * 60 * 1000;
const WAITING_PERIOD_BUSINESS_DAYS = 14;
// Pinning 營運政策的重複侵權者執法門檻，不屬於治理設定。
const REPEAT_INFRINGER_THRESHOLD = 3;
const ESTIMATED_PROCESSING_HOURS = 48;

/** 表示營運者操作引用了不存在的 DMCA 案件。 */
export class DmcaNotFoundError extends Error {
  constructor(id: string) {
    super(`DMCA 案件不存在：${id}`);
    this.name = 'DmcaNotFoundError';
  }
}

/** 表示請求了不支援的營運者操作。 */
export class DmcaInvalidActionError extends Error {
  constructor(action: string) {
    super(`不支援的 admin 裁決動作：${action}`);
    this.name = 'DmcaInvalidActionError';
  }
}

/** 表示原本有效的操作不允許從目前案件狀態執行。 */
export class DmcaInvalidTransitionError extends Error {
  constructor(status: DmcaNoticeStatus, action: DmcaAdminAction) {
    super(`DMCA 狀態 ${status} 不允許 admin 動作 ${action}`);
    this.name = 'DmcaInvalidTransitionError';
  }
}

/** 表示營運者裁定理由違反有界文字契約。 */
export class DmcaInvalidReasonError extends Error {
  constructor() {
    super('DMCA admin 裁決理由必須為 1 至 2000 字元');
    this.name = 'DmcaInvalidReasonError';
  }
}

/** 表示營運者稽核標籤違反有界文字契約。 */
export class DmcaInvalidOperatorError extends Error {
  constructor() {
    super('DMCA admin 操作者標籤必須為 1 至 200 字元');
    this.name = 'DmcaInvalidOperatorError';
  }
}

/** 表示訴訟保留缺少受認可程序的證據。 */
export class DmcaInvalidHoldEvidenceError extends Error {
  constructor() {
    super('hold requires qualifying federal-court or Copyright Claims Board evidence');
    this.name = 'DmcaInvalidHoldEvidenceError';
  }
}

/** 反通知對應的原始 notice 尚未 take_down 時丟出：等待期只能在實際下架且身分通過後起算。 */
export class DmcaCounterNotEligibleError extends Error {
  constructor(originalNoticeId: string) {
    super(`原始 notice 尚未下架（take_down），無法提交或確認反通知：${originalNoticeId}`);
    this.name = 'DmcaCounterNotEligibleError';
  }
}

/** 表示通知不符合受理的內容格式。 */
export class DmcaInvalidNoticeError extends Error {
  constructor() {
    super('通知必須符合受理的內容格式');
    this.name = 'DmcaInvalidNoticeError';
  }
}

/** 表示通知列出的 CID 屬於服務自動 pin 的內容（檢查點本體、derived state、signer set、冷分區）。 */
export class DmcaServiceManagedContentError extends Error {
  constructor() {
    super('通知列出的 CID 屬於服務自動 pin 的內容');
    this.name = 'DmcaServiceManagedContentError';
  }
}

/** 表示通知列出的 CID 不是內容 CID，也換不出內容 CID。 */
export class DmcaContentUnresolvedError extends Error {
  constructor() {
    super('通知列出的 CID 查不到對應的內容 CID');
    this.name = 'DmcaContentUnresolvedError';
  }
}

/** 表示收件時查詢 Cluster 或 Kubo 失敗，無法判定 CID 的來源與內容 CID。 */
export class DmcaContentCheckUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('暫時無法查詢通知列出的 CID', options);
    this.name = 'DmcaContentCheckUnavailableError';
  }
}

/** 表示反通知不符合受理的標準內容格式。 */
export class DmcaInvalidCounterNoticeError extends Error {
  constructor() {
    super('反通知必須符合 canonical v1 schema');
    this.name = 'DmcaInvalidCounterNoticeError';
  }
}

/** email 形狀：一個 `@`，兩側不含空白與 `@`，網域含 `.`。 */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

const COUNTER_NOTICE_KEYS = new Set([
  'schemaVersion',
  'uploaderName',
  'uploaderEmail',
  'uploaderPhone',
  'uploaderAddress',
  'originalNoticeId',
  'takenDownContent',
  'goodFaithMistakeOrMisidentification',
  'perjuryStatement',
  'federalDistrict',
  'acceptsServiceFromClaimant',
  'signature',
  'signatureDate',
  'submittedAt',
]);
const TAKEN_DOWN_CONTENT_KEYS = new Set(['cid', 'url', 'description']);

const NOTICE_REQUIRED_KEYS = [
  'claimantName',
  'claimantEmail',
  'claimantPhone',
  'claimantAddress',
  'isAuthorizedAgent',
  'copyrightedWork',
  'infringingContent',
  'goodFaithStatement',
  'perjuryStatement',
  'signature',
  'signatureDate',
  'submittedAt',
] as const;
const NOTICE_OPTIONAL_KEYS = ['claimantOrganization', 'agentName', 'agentRelationship'] as const;
const COPYRIGHTED_WORK_REQUIRED_KEYS = ['title', 'type', 'descriptionOfWork'] as const;
const COPYRIGHTED_WORK_OPTIONAL_KEYS = ['registrationNumber', 'dateOfFirstPublication'] as const;
const INFRINGING_CONTENT_REQUIRED_KEYS = ['type', 'cid', 'url', 'description'] as const;
const INFRINGING_CONTENT_OPTIONAL_KEYS = ['creatorPeerId'] as const;

function isBoundedText(value: unknown, maximum: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim() === value &&
    value.length > 0 &&
    value.length <= maximum
  );
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

/** 值是否為 plain object（原型為 Object.prototype 或 null；陣列與其他物件都不是）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** plain object 的鍵是否恰為必填鍵全部、加上可選鍵的任意子集。 */
function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
}

function isContentUrl(value: unknown): value is string {
  if (!isBoundedText(value, CONTENT_URL_MAX_CHARS)) return false;
  try {
    return ['https:', 'http:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function isOptionalBoundedText(value: unknown, maximum: number): boolean {
  return value === undefined || isBoundedText(value, maximum);
}

/**
 * 把一張表單上各項的 CID 正規化（見 {@link normalizeDmcaCid}）；有任何一項不合格、或正規化後
 * 有重複時回 null。
 */
function normalizeContentCids(cids: readonly unknown[]): string[] | null {
  const normalized: string[] = [];
  for (const cid of cids) {
    const canonical = normalizeDmcaCid(cid);
    if (canonical === null) return null;
    normalized.push(canonical);
  }
  return new Set(normalized).size === normalized.length ? normalized : null;
}

function decodeCopyrightedWork(value: unknown): CopyrightedWork | null {
  if (
    !isPlainObject(value) ||
    !hasExactKeys(value, COPYRIGHTED_WORK_REQUIRED_KEYS, COPYRIGHTED_WORK_OPTIONAL_KEYS) ||
    !isBoundedText(value['title'], WORK_TITLE_MAX_CHARS) ||
    !(COPYRIGHTED_WORK_TYPES as readonly unknown[]).includes(value['type']) ||
    !isBoundedText(value['descriptionOfWork'], WORK_DESCRIPTION_MAX_CHARS) ||
    !isOptionalBoundedText(value['registrationNumber'], WORK_REGISTRATION_NUMBER_MAX_CHARS) ||
    !isOptionalBoundedText(value['dateOfFirstPublication'], WORK_PUBLICATION_DATE_MAX_CHARS)
  ) {
    return null;
  }
  const work = value as unknown as CopyrightedWork;
  return {
    title: work.title,
    type: work.type,
    descriptionOfWork: work.descriptionOfWork,
    ...(work.registrationNumber === undefined
      ? {}
      : { registrationNumber: work.registrationNumber }),
    ...(work.dateOfFirstPublication === undefined
      ? {}
      : { dateOfFirstPublication: work.dateOfFirstPublication }),
  };
}

function decodeInfringingContent(value: unknown): InfringingContentItem[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > CONTENT_ITEMS_MAX) return null;
  for (const item of value as unknown[]) {
    if (
      !isPlainObject(item) ||
      !hasExactKeys(item, INFRINGING_CONTENT_REQUIRED_KEYS, INFRINGING_CONTENT_OPTIONAL_KEYS) ||
      !(INFRINGING_CONTENT_TYPES as readonly unknown[]).includes(item['type']) ||
      !isContentUrl(item['url']) ||
      !isBoundedText(item['description'], CONTENT_DESCRIPTION_MAX_CHARS) ||
      !isOptionalBoundedText(item['creatorPeerId'], CREATOR_PEER_ID_MAX_CHARS)
    ) {
      return null;
    }
  }
  const items = value as InfringingContentItem[];
  const cids = normalizeContentCids(items.map((item) => item.cid));
  if (cids === null) return null;
  return items.map((item, index) => ({
    type: item.type,
    cid: cids[index]!,
    url: item.url,
    description: item.description,
    ...(item.creatorPeerId === undefined ? {} : { creatorPeerId: item.creatorPeerId }),
  }));
}

/** 伺服器觀測到的提交來源；只由伺服器填入通知。 */
export interface NoticeObservation {
  readonly ipAddress?: string;
  readonly userAgent?: string;
}

/**
 * 解碼並驗證一張通知：頂層與巢狀物件都要是 plain object 且鍵集合精確；文字欄位有界（非空、不得
 * 有前後空白、不超過上限），email 要合乎形狀；isAuthorizedAgent 為 true 時 agentName 與
 * agentRelationship 必填；聲明必須為 true；各項的 CID 正規化成 canonical base32 且不得重複。
 * 表單不得自帶 ipAddress 或 userAgent，兩者由伺服器觀測後填入。
 *
 * @param raw 不可信的請求內容。
 * @param observed 伺服器觀測到的提交來源。
 * @returns 正規化後的通知。
 * @throws DmcaInvalidNoticeError 不合格。
 */
function decodeNotice(raw: unknown, observed: NoticeObservation): DMCANotice {
  if (!isPlainObject(raw) || !hasExactKeys(raw, NOTICE_REQUIRED_KEYS, NOTICE_OPTIONAL_KEYS)) {
    throw new DmcaInvalidNoticeError();
  }
  const isAuthorizedAgent = raw['isAuthorizedAgent'];
  const textFields: readonly (readonly [string, number])[] = [
    ['claimantName', PERSON_NAME_MAX_CHARS],
    ['claimantEmail', EMAIL_MAX_CHARS],
    ['claimantPhone', PHONE_MAX_CHARS],
    ['claimantAddress', POSTAL_ADDRESS_MAX_CHARS],
    ['signature', SIGNATURE_MAX_CHARS],
    ['signatureDate', SIGNATURE_DATE_MAX_CHARS],
  ];
  const optionalTextFields: readonly (readonly [string, number])[] = [
    ['claimantOrganization', PERSON_NAME_MAX_CHARS],
    ['agentName', PERSON_NAME_MAX_CHARS],
    ['agentRelationship', AGENT_RELATIONSHIP_MAX_CHARS],
  ];
  if (
    textFields.some(([key, maximum]) => !isBoundedText(raw[key], maximum)) ||
    optionalTextFields.some(([key, maximum]) => !isOptionalBoundedText(raw[key], maximum)) ||
    !EMAIL_SHAPE.test(raw['claimantEmail'] as string) ||
    typeof isAuthorizedAgent !== 'boolean' ||
    (isAuthorizedAgent &&
      (raw['agentName'] === undefined || raw['agentRelationship'] === undefined)) ||
    raw['goodFaithStatement'] !== true ||
    raw['perjuryStatement'] !== true ||
    !Number.isSafeInteger(raw['submittedAt']) ||
    (raw['submittedAt'] as number) < 0
  ) {
    throw new DmcaInvalidNoticeError();
  }
  const copyrightedWork = decodeCopyrightedWork(raw['copyrightedWork']);
  const infringingContent = decodeInfringingContent(raw['infringingContent']);
  if (copyrightedWork === null || infringingContent === null) throw new DmcaInvalidNoticeError();
  const notice = raw as unknown as DMCANotice;
  return {
    claimantName: notice.claimantName,
    claimantEmail: notice.claimantEmail,
    claimantPhone: notice.claimantPhone,
    claimantAddress: notice.claimantAddress,
    ...(notice.claimantOrganization === undefined
      ? {}
      : { claimantOrganization: notice.claimantOrganization }),
    isAuthorizedAgent: notice.isAuthorizedAgent,
    ...(notice.agentName === undefined ? {} : { agentName: notice.agentName }),
    ...(notice.agentRelationship === undefined
      ? {}
      : { agentRelationship: notice.agentRelationship }),
    copyrightedWork,
    infringingContent,
    goodFaithStatement: true,
    perjuryStatement: true,
    signature: notice.signature,
    signatureDate: notice.signatureDate,
    submittedAt: notice.submittedAt,
    ...(observed.ipAddress === undefined ? {} : { ipAddress: observed.ipAddress }),
    ...(observed.userAgent === undefined ? {} : { userAgent: observed.userAgent }),
  };
}

/**
 * 驗證一張反通知並回傳 CID 正規化後的副本：鍵集合精確、文字欄位有界、聲明為 true、
 * takenDownContent 1–{@link CONTENT_ITEMS_MAX} 項；各項的 CID 正規化成 canonical base32 且
 * 不得重複。
 *
 * @throws DmcaInvalidCounterNoticeError 不合格。
 */
function decodeCounterNotice(value: unknown): DMCACounterNoticeV1 {
  const textFields: readonly (readonly [string, number])[] = [
    ['uploaderName', PERSON_NAME_MAX_CHARS],
    ['uploaderEmail', EMAIL_MAX_CHARS],
    ['uploaderPhone', PHONE_MAX_CHARS],
    ['uploaderAddress', POSTAL_ADDRESS_MAX_CHARS],
    ['originalNoticeId', ORIGINAL_NOTICE_ID_MAX_CHARS],
    ['federalDistrict', FEDERAL_DISTRICT_MAX_CHARS],
    ['signature', SIGNATURE_MAX_CHARS],
    ['signatureDate', SIGNATURE_DATE_MAX_CHARS],
  ];
  if (typeof value !== 'object' || value === null) throw new DmcaInvalidCounterNoticeError();
  const raw = value as Record<string, unknown>;
  if (
    !hasOnlyKeys(raw, COUNTER_NOTICE_KEYS) ||
    Object.keys(raw).length !== COUNTER_NOTICE_KEYS.size ||
    raw['schemaVersion'] !== 1 ||
    raw['goodFaithMistakeOrMisidentification'] !== true ||
    raw['perjuryStatement'] !== true ||
    raw['acceptsServiceFromClaimant'] !== true ||
    !Number.isSafeInteger(raw['submittedAt']) ||
    (raw['submittedAt'] as number) < 0 ||
    textFields.some(([key, maximum]) => !isBoundedText(raw[key], maximum)) ||
    !Array.isArray(raw['takenDownContent']) ||
    raw['takenDownContent'].length === 0 ||
    raw['takenDownContent'].length > CONTENT_ITEMS_MAX
  ) {
    throw new DmcaInvalidCounterNoticeError();
  }
  for (const item of raw['takenDownContent'] as unknown[]) {
    if (typeof item !== 'object' || item === null) throw new DmcaInvalidCounterNoticeError();
    const candidate = item as Record<string, unknown>;
    if (
      !hasOnlyKeys(candidate, TAKEN_DOWN_CONTENT_KEYS) ||
      Object.keys(candidate).length !== TAKEN_DOWN_CONTENT_KEYS.size ||
      !isContentUrl(candidate['url']) ||
      !isBoundedText(candidate['description'], CONTENT_DESCRIPTION_MAX_CHARS)
    ) {
      throw new DmcaInvalidCounterNoticeError();
    }
  }
  const counter = value as DMCACounterNoticeV1;
  const cids = normalizeContentCids(counter.takenDownContent.map((item) => item.cid));
  if (cids === null) throw new DmcaInvalidCounterNoticeError();
  return {
    ...counter,
    takenDownContent: counter.takenDownContent.map((item, index): TakenDownContentItem => ({
      cid: cids[index]!,
      url: item.url,
      description: item.description,
    })),
  };
}

function decodeCounterSubmission(
  submission: CounterNoticeSubmissionV1,
  verifiedSigner: string | undefined,
): { counter: DMCACounterNoticeV1; signer?: string } {
  const raw = submission as unknown as Record<string, unknown>;
  if (raw['mode'] === 'manual-review') {
    if (!hasOnlyKeys(raw, new Set(['mode', 'payload'])) || Object.keys(raw).length !== 2) {
      throw new DmcaInvalidCounterNoticeError();
    }
    return { counter: decodeCounterNotice(raw['payload']) };
  }
  if (raw['mode'] !== 'signed-uploader') throw new DmcaInvalidCounterNoticeError();
  if (!hasOnlyKeys(raw, new Set(['mode', 'signed'])) || Object.keys(raw).length !== 2) {
    throw new DmcaInvalidCounterNoticeError();
  }
  const signed = raw['signed'];
  if (typeof signed !== 'object' || signed === null) throw new DmcaInvalidCounterNoticeError();
  const wire = signed as Record<string, unknown>;
  if (
    !hasOnlyKeys(wire, new Set(['payload', 'timestamp', 'nonceHex', 'signer', 'signatureHex'])) ||
    Object.keys(wire).length !== 5 ||
    typeof wire['signer'] !== 'string' ||
    verifiedSigner !== wire['signer']
  ) {
    throw new DmcaInvalidCounterNoticeError();
  }
  return { counter: decodeCounterNotice(wire['payload']), signer: wire['signer'] };
}

/** 提供可注入的牆鐘，供決定性生命週期處理使用。 */
export interface Clock {
  now(): number;
}

/** 通知列出的 CID 換算成內容 CID 的結果。 */
export type DmcaContentResolution =
  | { readonly kind: 'content'; readonly content: string }
  /** CID 屬於服務自動 pin 的內容。 */
  | { readonly kind: 'service-managed' }
  /** CID 不是內容 CID，也沒有任何來源換得出內容 CID。 */
  | { readonly kind: 'unresolved' };

/** take_down／restore 的實際下架/恢復動作；由呼叫端注入（正式環境以 ClusterClient 的 unpin／pin 實作）。 */
export interface DmcaExecutor {
  /**
   * 把通知列出的 CID 換成內容 CID。Cluster 的 pin 記錄屬於服務自動 pin 時為 `service-managed`；CID
   * 本身是內容 CID 時原樣回傳；其餘依序以 pin 記錄的 `content`、帳本的作品紀錄、本機 Kubo 的作品
   * 根區塊換算。
   *
   * @param cid canonical CID 字串。
   * @throws 查詢 Cluster 或 Kubo 失敗時拋出。
   */
  resolveContent(cid: string): Promise<DmcaContentResolution>;
  /**
   * Cluster 目前保存指定內容的全部 pin；上傳者與 metadata 取自 provider 自己的 pin 記錄。找出 CID 之後
   * 以 {@link currentPins} 逐筆讀取。
   *
   * @param contents 內容 CID。
   * @throws 查詢 Cluster 失敗時拋出。
   */
  pinsOfContents(contents: readonly string[]): Promise<DmcaContentPin[]>;
  /**
   * 指定 CID 目前在 Cluster 的 pin；不在 Cluster 的省略。每一筆都在取得該 CID 的記錄變更權之後才讀，
   * 讀到的是前一個變更（含寫回）結束後的記錄。
   *
   * @param cids 作品 CID。
   * @throws 查詢 Cluster 失敗時拋出。
   */
  currentPins(cids: readonly string[]): Promise<DmcaContentPin[]>;
  /**
   * 逐筆取消 pin 並同步配額帳，CID 不在 pinset 時視為已取消；全部取消之後，配額帳上保存這些
   * 內容的其他根也一併移除。
   *
   * @param contents 下架的內容 CID。
   * @param cids 要取消的 pin。
   */
  unpin(contents: readonly string[], cids: readonly string[]): Promise<void>;
  /**
   * 對一筆 pin 進行一次恢復嘗試，不拋出。Cluster 的記錄缺少要放回的請求者，而記錄帶大小與內容 CID、已
   * 入帳時，以記錄的大小檢查個人配額後把放得下的加入，不讀內容（和 `/pin` 加入請求者相同）。其餘情形
   * 依序查 Cluster 的 pin 記錄、從本機 Kubo 量測完整 DAG
   * （不從網路抓取）、取得該 CID 的記錄變更權並再查一次 Cluster 的 pin 記錄、逐一檢查請求者的個人配額、
   * 為放得下的請求者保留配額、`cluster.pin`，等 Cluster 回報已 pin 並逐塊確認都在本機；沒有通過時取消
   * 這次的 pin（併入既有記錄時保留該記錄）、之後重試。確認之後、入帳前以 `isBlocked` 再查一次，命中時
   * 取消該次 pin、不入帳。
   *
   * 每位請求者只受自己的配額影響：放得下的放回，放不下的列在結果的 `waiting`。沒有任何一位放得下、
   * `source` 不是 `auto`，而 Cluster 沒有其他人保存的記錄時，這次不恢復。
   *
   * Cluster 已有 pin 記錄時：缺少要放回的請求者就把他們併入記錄並入帳（`isBlocked` 命中時由擋住的案件
   * 取消整筆）；未入帳、請求者都在 `pinMetadata` 裡且 source、category 相同時（恢復嘗試已寫入的
   * pin），或記錄是沒有完成的 pin 時，重新寫入、確認後入帳；其餘判定為已恢復、不入帳。
   *
   * @param cid 要恢復的 pin 的 CID。
   * @param pinMetadata 案卷保存的 pin metadata。
   * @param isBlocked 這筆 pin 目前是否不得放回：內容在下架期間，或作品在治理黑名單上、已退役。
   * @param requests 要放回的請求者與正在取消的請求；省略時放回 `pinMetadata` 的全部請求者。
   * @returns 這次嘗試的結果。
   */
  restore(
    cid: string,
    pinMetadata: DmcaPinMetadata,
    isBlocked: () => boolean,
    requests?: DmcaRestoreRequests,
  ): Promise<DmcaRestoreAttempt>;
}

/** 一次恢復嘗試要放回的請求者。 */
export interface DmcaRestoreRequests {
  /** 要放回的請求者，都在 pin metadata 的 `signers` 裡。 */
  readonly signers: readonly string[];
  /**
   * 這位請求者是否正在取消；省略 signer 時為是否正在取消整件。在持有該 CID 的記錄變更權時查詢，正在
   * 取消的不放回。
   */
  isCancelling(signer?: string): boolean;
}

/** 單一作品 pin 一次恢復嘗試的結果。 */
export type DmcaRestoreAttempt =
  /**
   * 已恢復供應。`repinned`：這次嘗試入帳，pin 由這次嘗試放回 Cluster、把保存的請求者併入 Cluster
   * 既有的記錄，或 Cluster 上已有恢復嘗試寫入、未入帳的 pin 時沿用它補入帳。
   * `already-pinned`：沿用 Cluster 上既有的 pin 記錄、不入帳；包括記錄已有要放回的全部請求者、要放回的
   * 請求者都放不下，以及記錄缺少配額檢查要用的資料而本機沒有完整、合格的內容。`waiting`：之後再放回的
   * 請求者；沒有時省略。`waitingReason`：他們等待的原因，省略時為個人配額放不下。
   */
  | {
      readonly kind: 'restored';
      readonly outcome: 'repinned' | 'already-pinned';
      readonly waiting?: readonly string[];
      readonly waitingReason?: 'pin-record-incomplete';
    }
  /** 要放回的請求者全部正在取消，或正在取消整件；沒有變更 Cluster 與配額帳。 */
  | { readonly kind: 'cancelling' }
  /**
   * 確定無法由本機恢復；`detail` 點名讀不到或不合格的區塊。Cluster 上有與保存的 metadata 相符、
   * 未入帳的 pin 時，取消成功之後才是這個結果。
   */
  | {
      readonly kind: 'absent';
      readonly outcome: 'not-found-locally' | 'invalid-content';
      readonly detail: string;
    }
  /** 保存的 pin metadata 不完整，無法自動恢復。 */
  | { readonly kind: 'unrestorable' }
  /** 這次沒有完成，之後重試；`error` 供記錄診斷。 */
  | {
      readonly kind: 'retry';
      readonly reason: Exclude<DmcaRestoreRetryReason, 'not-attempted'>;
      readonly error?: unknown;
    };

/** 向 DMCA 服務提供持久化、郵件、執行、時間與政策輸入。 */
export interface DmcaServiceDeps {
  store: NoticeStore;
  mailer: Mailer;
  executor: DmcaExecutor;
  clock: Clock;
  /** 下架期間的內容 CID 集合；本服務在下架、恢復與拒絕時維護它。 */
  takedowns: DmcaTakedownSet;
  /** 作品 CID 目前是否在治理黑名單上；在名單上的作品不恢復。 */
  isBlacklisted: (cid: string) => boolean;
  /** 節點帳本目前是否記這件作品為退役；退役期間不恢復，取消退役之後由重試恢復。 */
  isRetired: (cid: string) => boolean;
  /** Provider 私有 DMCA 維運信箱；Notice 成案與人工審查提醒寄到這裡。 */
  agentEmail: string;
  counterDelivery?: CounterNoticeDeliveryPort;
  counterDeliveryRetryBaseMs?: number;
  counterDeliveryRetryMaxMs?: number;
  businessDayHolidays?: readonly string[];
  recordCounterDelivery?: (outcome: 'delivered' | 'retrying') => void;
  /** 恢復中 CID 的重試計時器；省略時用 `setTimeout`。 */
  restoreTimer?: DmcaRestoreTimer;
}

/** 回報已受理通知的識別、狀態與預期處理時間窗。 */
export interface SubmitNoticeResult {
  noticeId: string;
  status: DmcaNoticeStatus;
  estimatedProcessingTimeHours: number;
}

/** 回報反通知准入與因此產生的等待期時間戳。 */
export interface SubmitCounterResult {
  counterNoticeId: string;
  status: DmcaNoticeStatus;
  identityStatus: CounterIdentityStatus;
  acceptedAt?: number;
  waitingPeriodEndDate?: number;
}

/** 上傳者收件匣的一頁摘要。 */
export interface UploaderInboxPage {
  /** 依案號字串倒序；不是最後一頁時恰為 {@link INBOX_PAGE_ENTRIES} 筆。 */
  entries: ProviderDmcaInboxSummary[];
  /** 下一頁的 `before`：不是最後一頁時為本頁最後一筆的案號，最後一頁為 null。 */
  nextBefore: string | null;
}

/** 表示透明度報告中的單一去識別申訴人彙總。 */
export interface TopClaimant {
  claimantOrgRedacted: string;
  count: number;
}

/** 彙總年度 DMCA 結果，且不暴露私人案件內容。 */
export interface TransparencyReport {
  year: number;
  notices: number;
  removed: number;
  counter: number;
  restored: number;
  repeatInfringersTerminated: number;
  topClaimants: TopClaimant[];
}

/** 一筆已登記的取消。 */
export interface DmcaRequestCancellation {
  /**
   * 從每一張案件還沒有結果的這筆 pin 移除請求者並存檔，然後結束登記。會等待案件佇列，持有案件佇列的
   * 流程可能在等這個 CID 的記錄變更權，所以呼叫端要先釋放變更權。
   *
   * @throws 案卷讀取或存檔失敗時拋出；登記照樣結束。
   */
  complete(): Promise<void>;
}

/** 已記入案卷、等待寄出的一次反通知交付。 */
interface CounterDelivery {
  readonly counterId: string;
  /** 案件鍵：它所反通知的 notice 案號。 */
  readonly caseId: string;
  readonly now: number;
  readonly input: Parameters<CounterNoticeDeliveryPort['deliverToClaimant']>[0];
}

/** 提供完整通知、反通知、營運者與透明度生命週期。 */
export interface DmcaService {
  /**
   * 解碼並受理一張通知，列出的作品 CID 換成內容 CID，相同的內容 CID 只列一次。請求內容不合格時拋
   * DmcaInvalidNoticeError，列出的 CID 屬於服務自動 pin 的內容時拋 DmcaServiceManagedContentError，
   * 換不出內容 CID 時拋 DmcaContentUnresolvedError，查詢失敗時拋 DmcaContentCheckUnavailableError；
   * 四者都不入庫、不寄信。
   *
   * @param raw 不可信的請求內容。
   * @param observed 伺服器觀測到的提交來源。
   */
  submitNotice(raw: unknown, observed: NoticeObservation): Promise<SubmitNoticeResult>;
  /** token 對應不到任何案卷（已用過／不存在）時回傳 undefined，呼叫端可視為「靜默忽略」。
   * counter-notice 類型的 token 若對應的原始 notice 尚未 take_down，會拋出
   * DmcaCounterNotEligibleError（明確業務規則違反，不應被當成「token 不存在」靜默忽略）。 */
  confirmEmail(token: string): Promise<NoticeRecord | undefined>;
  getNotice(id: string): Promise<NoticeRecord | undefined>;
  /**
   * 上傳者收件匣的一頁摘要：記有該上傳者作品 pin 的 notice，依案號字串倒序，至多
   * {@link INBOX_PAGE_ENTRIES} 筆。
   *
   * @param peerId 已驗簽的上傳者 PeerId。
   * @param before 只列案號字串小於它的案件；null 時從最新的開始。
   */
  uploaderInboxPage(peerId: string, before: string | null): Promise<UploaderInboxPage>;
  /**
   * 上傳者收件匣的單一案件明細。
   *
   * @param peerId 已驗簽的上傳者 PeerId。
   * @param noticeId 案號。
   * @returns 案件不存在、不是 notice、或沒有該上傳者的作品 pin 時為 undefined。
   */
  uploaderInboxNotice(
    peerId: string,
    noticeId: string,
  ): Promise<ProviderDmcaInboxEntry | undefined>;
  /** original 尚未 take_down 時拋出 DmcaCounterNotEligibleError；理由見同名 class 註解。 */
  submitCounter(
    submission: CounterNoticeSubmissionV1,
    verifiedSigner?: string,
  ): Promise<SubmitCounterResult>;
  adminIdentityDecide(
    id: string,
    action: 'accept' | 'reject',
    reason: string,
    operatorId?: string,
  ): Promise<NoticeRecord>;
  transparency(): Promise<TransparencyReport>;
  adminList(query?: {
    status?: DmcaNoticeStatus;
    cursor?: string;
    limit?: number;
  }): Promise<{ cases: AdminNoticeSummary[]; nextCursor?: string }>;
  adminGet(id: string): Promise<AdminNoticeDetail | undefined>;
  adminDecide(
    id: string,
    action: DmcaAdminAction,
    reason: string,
    operatorId?: string,
    holdEvidence?: LitigationHoldEvidence,
  ): Promise<NoticeRecord>;
  /**
   * 重試已受理但 provider-local unpin 暫時失敗的 notice；再列出 Cluster 上保存已下架內容的 pin，
   * 補進案卷後取消。
   */
  sweepTakedowns(now: number): Promise<void>;
  /**
   * 把下架期間在 Cluster 上發現的一筆 pin 補進擋住它內容的每一張案件；呼叫端在它完成後取消該 pin。
   * 內容不在下架期間時不做任何事。存進案卷的是輪到該案件時 Cluster 當下的記錄；屆時已沒有記錄時不補。
   *
   * @param record Cluster 列表中的 pin 記錄，用來判定 CID 與內容。
   * @throws 讀取 Cluster 或案卷存檔失敗時拋出。
   */
  recordWithdrawnPin(record: PinRecord): Promise<void>;
  /**
   * 這位請求者是否在案卷裡等待放回：有案件記下這個作品 CID、還沒有結果的 pin，而他在還要放回的請求者
   * 之中。
   *
   * @param cid 作品 CID。
   * @param signer 請求者。
   */
  holdsRequest(cid: string, signer: string): Promise<boolean>;
  /**
   * 登記一筆取消。呼叫端持有這個 CID 的記錄變更權，在變更 Cluster 的記錄之前呼叫；登記之後恢復嘗試
   * 不放回這位請求者。之後一定要呼叫一次 `complete`。
   *
   * @param cid 作品 CID。
   * @param signer 取消的請求者；省略表示取消整件。
   */
  beginCancellation(cid: string, signer?: string): DmcaRequestCancellation;
  /** 這位請求者對這個 CID 是否有登記後還沒完成的取消，包括取消整件。 */
  isCancelling(cid: string, signer: string): boolean;
  /** 由案卷 store 重建下架期間的內容 CID 集合。 */
  rebuildTakedowns(): Promise<void>;
  /**
   * 逐案解除反通知恢復時點（`restorationEligibleAt`，沒有時為 `waitingPeriodEndDate`）已到、沒有
   * hold 且仍為 `taken_down` 的 notice 的法律阻擋；各 CID 記為恢復中並立即到期，由恢復
   * 重試的計時器進行嘗試。法律狀態存檔失敗的案件依退避間隔由計時器再解除一次，每日巡檢也會再處理。
   */
  sweepCounterRestores(now: number): Promise<void>;
  /**
   * 執行一輪恢復重試：再解除法律狀態存檔失敗而已到重試時刻的自動恢復案件，再對已到下一次嘗試時刻
   * 的恢復中 CID 各嘗試一次。停止之後不開始新的案件與 CID（進行中的那一個 CID 照常完成）。
   */
  retryDueRestores(now: number): Promise<void>;
  /**
   * 下一輪恢復重試的時刻：恢復中 CID 的下一次嘗試時刻、資源狀態存檔失敗的案件的延後時刻與自動恢復
   * 待重試的時刻中最早者；都沒有時為 undefined。
   */
  nextRestoreRetryAt(): Promise<number | undefined>;
  /**
   * 開始依計時器重試恢復中的 CID：由案卷找出下一輪的時刻排程，之後每輪處理完再排下一輪。啟動之前
   * 不排程；恢復與重試照常寫入下一次嘗試時刻。
   */
  startRestoreRetries(): Promise<void>;
  /**
   * 停止恢復重試的計時器；進行中的一輪不開始新的自動恢復案件、案件與 CID 嘗試（進行中的那一個照常
   * 完成）。
   */
  stopRestoreRetries(): void;
  sweepCounterDeliveries(now: number): Promise<void>;
  purgeUnconfirmed(now: number): Promise<void>;
  countNotRestoredTakedowns(signer: string): Promise<number>;
  /**
   * 歸檔抹除：`processedAt` 早於 `before` 的已結案 notice 與它們的反通知，保留 publicView、抹除聯絡個資。
   * 逐案在案件佇列內重讀案卷後寫回。
   */
  redactClosed(before: number): Promise<void>;
}

/**
 * 寄信失敗記錄用的錯誤類別：錯誤名稱，加上由大寫英數字與底線組成的錯誤代碼（例如 SMTP 用戶端的
 * `EAUTH`）。不含錯誤訊息。
 */
function mailErrorClass(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(code)
    ? `${err.name}/${code}`
    : err.name;
}

function newConfirmToken(): string {
  return randomBytes(CONFIRM_TOKEN_BYTES).toString('hex');
}

function toAdminDetail(record: NoticeRecord): AdminNoticeDetail {
  return {
    id: record._id,
    type: record.type,
    status: record.status,
    payload: record.payload,
    affectedCIDs: [...record.affectedCIDs],
    createdAt: record.createdAt,
    processedAt: record.processedAt,
    litigationNoticedAt: record.litigationNoticedAt,
    litigationHoldEvidence: record.litigationHoldEvidence,
    waitingPeriodEndDate: record.waitingPeriodEndDate,
    restorationEligibleAt: record.restorationEligibleAt,
    acceptedAt: record.acceptedAt,
    counterIdentityStatus: record.counterIdentityStatus,
    counterSignerPeerId: record.counterSignerPeerId,
    counterIdentityDecisionAt: record.counterIdentityDecisionAt,
    counterIdentityDecisionReason: record.counterIdentityDecisionReason,
    counterIdentityDecisionOperatorId: record.counterIdentityDecisionOperatorId,
    counterDeliveryStatus: record.counterDeliveryStatus,
    counterDeliveryAttemptCount: record.counterDeliveryAttemptCount,
    counterDeliveryNextAttemptAt: record.counterDeliveryNextAttemptAt,
    counterDeliveredAt: record.counterDeliveredAt,
    counterDeliveryLastErrorCode: record.counterDeliveryLastErrorCode,
    resourceAvailability: resourceAvailabilityOf(record),
    resourceByCid: resourceByCidOf(record),
    pinsByContent: structuredClone(record.pinsByContent ?? {}),
    decisionLog: [...record.decisionLog],
  };
}

function parseAdminCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  try {
    const parsed = Number.parseInt(Buffer.from(cursor, 'base64url').toString('utf8'), 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function validateReason(reason: string): string {
  const normalized = reason.trim();
  if (normalized.length === 0 || normalized.length > 2000) throw new DmcaInvalidReasonError();
  return normalized;
}

function validateOperatorId(operatorId: string): string {
  const normalized = operatorId.trim();
  if (normalized.length === 0 || normalized.length > 200) throw new DmcaInvalidOperatorError();
  return normalized;
}

function validateHoldEvidence(
  evidence: LitigationHoldEvidence | undefined,
  now: number,
): LitigationHoldEvidence {
  const raw = evidence as unknown as Record<string, unknown> | undefined;
  if (
    evidence === undefined ||
    raw === undefined ||
    Object.keys(raw).length !== 3 ||
    !Object.keys(raw).every((key) => ['proceeding', 'reference', 'receivedAt'].includes(key)) ||
    !['us-federal-court', 'copyright-claims-board'].includes(evidence.proceeding) ||
    !isBoundedText(evidence.reference, 1000) ||
    !Number.isSafeInteger(evidence.receivedAt) ||
    evidence.receivedAt < 0 ||
    evidence.receivedAt > now
  ) {
    throw new DmcaInvalidHoldEvidenceError();
  }
  return { ...evidence, reference: evidence.reference.trim() };
}

function isTransitionAllowed(record: NoticeRecord, action: DmcaAdminAction): boolean {
  if (record.type !== 'notice') return false;
  if (action === 'take_down' || action === 'reject') return record.status === 'received';
  if (action === 'restore') return record.status === 'taken_down';
  if (action === 'release_hold') {
    return record.status === 'taken_down' && record.litigationHoldEvidence !== undefined;
  }
  return (
    action === 'hold' &&
    record.status === 'taken_down' &&
    record.waitingPeriodEndDate !== undefined &&
    record.litigationNoticedAt === undefined
  );
}

function buildPublicView(record: {
  _id: string;
  status: DmcaNoticeStatus;
  payload: DMCANotice | DMCACounterNoticeV1;
  affectedCIDs: string[];
  createdAt: number;
  processedAt?: number;
}): PublicView {
  const org = isNoticePayload(record.payload) ? record.payload.claimantOrganization : undefined;
  return {
    noticeIdShort: record._id.slice(0, 8),
    claimantOrgRedacted: org ?? '個人',
    cidsAffected: record.affectedCIDs,
    status: record.status,
    timestamps: { createdAt: record.createdAt, processedAt: record.processedAt },
  };
}

/** 案卷的 `pinsByContent`，每一筆 pin 換成 `next` 的結果。 */
function mapPins(
  record: Pick<NoticeRecord, 'affectedCIDs' | 'pinsByContent'>,
  next: (pin: DmcaWithdrawnPin) => DmcaWithdrawnPin,
): Record<string, DmcaWithdrawnPin[]> {
  return Object.fromEntries(
    record.affectedCIDs.map((content) => [
      content,
      (record.pinsByContent?.[content] ?? []).map(next),
    ]),
  );
}

function confirmMailText(token: string): string {
  return (
    `您好，請確認您剛提交的 DMCA 表單。\n\nConfirm token: ${token}\n\n` +
    `請將此 token 提供給確認端點以完成驗證；此 token 僅一次有效，未確認的申請將於 72 ` +
    `小時後自動清除。`
  );
}

/**
 * 案件鍵：notice 是自己的案號，反通知是它所反通知的 notice 案號。反通知的操作會更新原 notice，
 * 所以兩者共用一個案件佇列。
 */
function caseIdOf(record: Pick<NoticeRecord, '_id' | 'type' | 'payload'>): string {
  return record.type === 'counter-notice'
    ? (record.payload as DMCACounterNoticeV1).originalNoticeId
    : record._id;
}

/** 以注入的私人儲存與副作用連接埠建立 DMCA 領域服務。 */
export function createDmcaService(deps: DmcaServiceDeps): DmcaService {
  const { store, mailer, executor, clock, agentEmail, takedowns, isBlacklisted, isRetired } = deps;
  const counterDelivery = deps.counterDelivery ?? createMailerCounterNoticeDelivery(mailer);
  const counterDeliveryRetryBaseMs = deps.counterDeliveryRetryBaseMs ?? 60_000;
  const counterDeliveryRetryMaxMs = deps.counterDeliveryRetryMaxMs ?? 24 * 60 * 60_000;
  const businessDayHolidays = new Set(deps.businessDayHolidays ?? []);
  const restoreTimer = deps.restoreTimer ?? SYSTEM_RESTORE_TIMER;

  // 案件佇列：同一案件的操作依序執行，不同案件之間互不等待。持有一個案件的佇列時不等待寄信，也不等待
  // 另一個案件的佇列；共用 CID 的不同案件之間由拒絕集的逐案計數處理。
  const caseQueues = new Map<string, Promise<void>>();

  /**
   * 在案件佇列內執行一個操作。操作輪到時才開始，並應在開始時重新讀取案卷再判斷是否仍適用。
   *
   * @param caseId 案件鍵（見 {@link caseIdOf}）。
   * @param run 要執行的操作。
   * @returns 操作的結果；操作拋出時原樣拋出，佇列照常往下走。
   */
  const withCaseQueue = async <T>(caseId: string, run: () => Promise<T>): Promise<T> => {
    const previous = caseQueues.get(caseId) ?? Promise.resolve();
    let finish!: () => void;
    const current = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const tail = previous.then(() => current);
    caseQueues.set(caseId, tail);
    await previous;
    try {
      return await run();
    } finally {
      finish();
      if (caseQueues.get(caseId) === tail) caseQueues.delete(caseId);
    }
  };

  // 寄信例外絕不能反向阻斷已經持久化的案卷回傳——record 早在呼叫寄信之前就已經
  // store.create／store.put 完成，SMTP 掛掉只代表「這封通知信沒送到」，不代表案卷本身失敗。
  // 這裡統一收斂例外、記警告後回傳是否寄送成功；呼叫端（submitNotice）依成功與否決定要不要
  // 記錄 confirmMailSentAt（同信箱冷卻用）。警告只記案件識別碼、信件種類與錯誤類別，不記收件位址、
  // 主旨與原始錯誤物件。
  const safeSend = async (
    mail: { readonly caseId: string; readonly kind: 'notice-confirm' | 'agent-notification' },
    to: string,
    subject: string,
    text: string,
  ): Promise<boolean> => {
    try {
      await mailer.send(to, subject, text);
      return true;
    } catch (err) {
      console.warn(
        `[dmca/service] 寄信失敗 case=${mail.caseId} kind=${mail.kind} error=${mailErrorClass(err)}，不影響已持久化的案卷`,
      );
      return false;
    }
  };

  const notifyAgent = async (caseId: string, subject: string, text: string): Promise<void> => {
    await safeSend({ caseId, kind: 'agent-notification' }, agentEmail, subject, text);
  };

  const sendConfirmMail = async (
    caseId: string,
    to: string,
    subject: string,
    token: string,
  ): Promise<boolean> => {
    return safeSend({ caseId, kind: 'notice-confirm' }, to, subject, confirmMailText(token));
  };

  // CID 鎖：同一 CID 的恢復嘗試依序執行，不同案件對同一 CID 的嘗試不會同時查 Cluster 與 re-pin。
  // 持有 CID 鎖時不等待案件佇列，也不同時持有第二把 CID 鎖。
  const cidLocks = new Map<string, Promise<void>>();

  const withCidLock = async <T>(cid: string, run: () => Promise<T>): Promise<T> => {
    const previous = cidLocks.get(cid) ?? Promise.resolve();
    let finish!: () => void;
    const current = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const tail = previous.then(() => current);
    cidLocks.set(cid, tail);
    await previous;
    try {
      return await run();
    } finally {
      finish();
      if (cidLocks.get(cid) === tail) cidLocks.delete(cid);
    }
  };

  /**
   * 其他 notice 記下、已從 Cluster 取消的同內容 pin：先是目前擋住該內容的案件記下的全部 pin，再來是
   * 其他案件恢復中的 pin；同類中建立時間較晚的案件在前。
   *
   * 擋住的案件在讀取案卷之前取得：解除阻擋排在案卷存成恢復中之後，讀取期間才解除的案件算作擋住的
   * 案件，讀取之前已解除的案件在案卷中是恢復中。
   *
   * 請求者只列還要放回的；請求全部取消的 pin 不列。讀取開始時進行中的取消可能還沒寫進讀到的案卷，
   * 對讀到的 pin 再套用一次；讀取開始之後才登記的取消，會等本案件存檔之後更新本案件的案卷。
   */
  const handoverPinsFor = async (record: NoticeRecord): Promise<DmcaContentPin[]> => {
    const pending = [...cancellations];
    const blockersByContent = new Map(
      record.affectedCIDs.map((content) => [content, new Set(takedowns.blockersOf(content))]),
    );
    const others = (await store.list()).filter(
      (other) => other.type === 'notice' && other._id !== record._id,
    );
    return [...blockersByContent].flatMap(([content, blockers]) => {
      const pinsIn = (other: NoticeRecord): DmcaWithdrawnPin[] =>
        (other.pinsByContent?.[content] ?? [])
          .map((pin) =>
            pending
              .filter(({ cid }) => cid === pin.cid)
              .reduce((left, { signer }) => withoutRequester(left, signer, clock.now()), pin),
          )
          .filter((pin) => pin.cancelled !== true);
      return [
        ...others.filter((other) => blockers.has(other._id)).flatMap(pinsIn),
        ...others
          .filter((other) => !blockers.has(other._id))
          .flatMap((other) => pinsIn(other).filter((pin) => isRestoreDue(pin.resource))),
      ].map((pin): DmcaContentPin => {
        const signers = [...requestersToRestore(pin)];
        const uploader = pin.metadata === undefined ? pin.uploader : signers[0];
        return {
          cid: pin.cid,
          content,
          ...(uploader === undefined ? {} : { uploader }),
          ...(pin.metadata === undefined
            ? {}
            : { metadata: withRequesters(pin.metadata, signers) }),
        };
      });
    });
  };

  /**
   * 把 `found` 併入案卷的作品 pin，新增的記為 `withdrawn`。同一個 CID 只留一筆：案卷已有的優先，
   * 其次是 `found` 中較前的；先到的那筆沒有完整 metadata、請求沒有全部取消而後到的有時，換成後到的
   * 上傳者與 metadata。
   *
   * @returns 案卷因此改變時為 true。
   */
  const mergePins = (
    record: NoticeRecord,
    found: readonly DmcaContentPin[],
    now: number,
  ): boolean => {
    let changed = record.pinsByContent === undefined;
    const pinsByContent = Object.fromEntries(
      record.affectedCIDs.map((content): [string, DmcaWithdrawnPin[]] => [
        content,
        [...(record.pinsByContent?.[content] ?? [])],
      ]),
    );
    for (const { content, ...pin } of found) {
      const pins = pinsByContent[content];
      if (pins === undefined) continue;
      const index = pins.findIndex((known) => known.cid === pin.cid);
      if (index === -1) {
        pins.push({
          ...pin,
          resource: {
            status: 'withdrawn',
            updatedAt: now,
            statusChangedAt: now,
            restoreAttempts: 0,
          },
        });
      } else if (
        pins[index]!.metadata === undefined &&
        pins[index]!.cancelled !== true &&
        pin.metadata !== undefined
      ) {
        pins[index] = { ...pin, resource: pins[index]!.resource };
      } else continue;
      changed = true;
    }
    record.pinsByContent = pinsByContent;
    return changed;
  };

  /** 把這些 CID 目前在 Cluster 的 pin 補進案卷（在案件佇列內），案卷改變時存檔。 */
  const recordCurrentPins = (
    record: NoticeRecord,
    cids: readonly string[],
    now: number,
  ): Promise<void> =>
    recordingPins(record._id, async () => {
      if (mergePins(record, await executor.currentPins(cids), now)) await store.put(record);
    });

  const applyTakedown = async (record: NoticeRecord, now: number): Promise<void> => {
    // 下架期間的內容不受理 pin：先加入集合，再列舉與取消。
    takedowns.block(record._id, record.affectedCIDs);
    await recordingPins(record._id, async () => {
      const live = await executor.pinsOfContents(record.affectedCIDs);
      mergePins(record, [...live, ...(await handoverPinsFor(record))], now);
      // 先把恢復與配額要用的 pin metadata 存進案卷，再逐筆取消；部分取消成功後的重試由案卷取得已移除的
      // pin。取消全部成功之前，狀態維持 received。
      await store.put(record);
    });
    await executor.unpin(
      record.affectedCIDs,
      pinsOf(record).map((pin) => pin.cid),
    );
    record.status = 'taken_down';
    record.processedAt = now;
    record.legalStateChangedAt = now;
  };

  // 進行中的取消：持有該 CID 的記錄變更權時登記，案卷都更新之後移除。signer 為 undefined 表示取消整件。
  const cancellations = new Set<{ readonly cid: string; readonly signer: string | undefined }>();
  // 正在讀 Cluster 或其他案卷的 pin、還沒存進自己案卷的案件；取消要等它們存檔之後再更新它們的案卷。
  const recordingCases = new Set<string>();

  const isCancelling = (cid: string, signer?: string): boolean =>
    [...cancellations].some(
      (entry) => entry.cid === cid && (entry.signer === undefined || entry.signer === signer),
    );

  /**
   * 執行一段讀出 pin 並存進案卷的工作（在該案件的佇列內），期間把案件列在 {@link recordingCases}。
   * 工作在存檔完成之後才結束。
   */
  const recordingPins = async <T>(caseId: string, run: () => Promise<T>): Promise<T> => {
    recordingCases.add(caseId);
    try {
      return await run();
    } finally {
      recordingCases.delete(caseId);
    }
  };

  /**
   * 在案件佇列內，把一筆取消套用到案卷並存檔；案卷沒有取消要移除的請求者時不做任何事。還沒存檔的恢復
   * 結果一併存檔。
   */
  const cancelInQueue = async (
    caseId: string,
    cid: string,
    signer: string | undefined,
  ): Promise<void> => {
    const stored = await store.get(caseId);
    const saved = stored === undefined ? undefined : unsettledPinOf(stored, cid);
    if (stored === undefined || saved === undefined) return;
    const now = clock.now();
    if (withoutRequester(saved, signer, now) === saved) return;
    const record = withUnsavedPins(stored);
    const pin = unsettledPinOf(record, cid);
    record.pinsByContent = mapPins(record, (known) =>
      known === pin ? withoutRequester(known, signer, now) : known,
    );
    await store.put(record);
    unsavedRestores.delete(caseId);
  };

  // 恢復重試的計時器：只保留一個，對準下一輪的時刻（等待時間見 dmcaRestoreTimerDelayMs）。
  let restoreRetriesStarted = false;
  // 停止之後為 true：進行中的一輪不開始新的案件與 CID。
  let restoreRetriesStopped = false;
  let armedRestoreRetry: { readonly fireAt: number; readonly handle: unknown } | undefined;
  // 一輪進行中為 true：這段期間要求的排程只記下最早的時刻，等這一輪結束後再排，兩輪不重疊。
  let restoreRetryRunning = false;
  let restoreRetryRequestedAt: number | undefined;

  /**
   * 資源狀態存檔失敗的案件（案號 → 延後狀態），只存在記憶體：`until` 之前不處理這張案件；
   * `pins` 是沒存進案卷的各作品 pin，下一輪以它為準並一併存檔。存檔成功後移除。
   */
  const unsavedRestores = new Map<
    string,
    {
      readonly until: number;
      readonly failures: number;
      readonly pins: ReadonlyMap<string, DmcaWithdrawnPin>;
    }
  >();

  /** 案卷，各作品 pin 換成 {@link unsavedRestores} 裡還沒存檔的內容。 */
  const withUnsavedPins = (record: NoticeRecord): NoticeRecord => {
    const pins = unsavedRestores.get(record._id)?.pins;
    return pins === undefined
      ? record
      : { ...record, pinsByContent: mapPins(record, (pin) => pins.get(pin.cid) ?? pin) };
  };

  /**
   * 自動恢復時法律狀態存檔失敗的案件（案號 → 下一次解除的時刻與連續失敗次數），只存在記憶體；
   * 由恢復重試的計時器依退避間隔再解除，每日巡檢也會再處理。解除成功或案件不符合自動恢復條件時移除。
   */
  const pendingAutoLifts = new Map<string, { readonly until: number; readonly failures: number }>();

  // 恢復重試這一輪讀取案卷連續失敗的次數；讀取成功後歸零。
  let restoreReadFailures = 0;

  /**
   * 排程在 `at` 執行一輪恢復重試；已排的那一輪不晚於它時不變。啟動之前不排程。一輪進行中時只記下
   * 最早要求的時刻，由這一輪結束時一併排程。
   */
  const armRestoreRetry = (at: number): void => {
    if (!restoreRetriesStarted) return;
    if (restoreRetryRunning) {
      restoreRetryRequestedAt = Math.min(restoreRetryRequestedAt ?? at, at);
      return;
    }
    const now = clock.now();
    const delayMs = dmcaRestoreTimerDelayMs(at, now);
    const fireAt = now + delayMs;
    if (armedRestoreRetry !== undefined) {
      if (armedRestoreRetry.fireAt <= fireAt) return;
      restoreTimer.clear(armedRestoreRetry.handle);
    }
    armedRestoreRetry = { fireAt, handle: restoreTimer.set(runRestoreRetries, delayMs) };
  };

  /**
   * 記錄一個 CID 恢復嘗試後的狀態變化：第一次失敗與原因改變時各記一行；同一原因連續失敗時，嘗試
   * 次數為 {@link DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS} 的倍數時記一行摘要。嘗試次數與時刻
   * 留在案卷。
   */
  const logRestoreChange = (
    noticeId: string,
    cid: string,
    previous: DmcaCidResource,
    next: DmcaCidResource,
    error: unknown,
  ): void => {
    if (isRestoreDue(next)) {
      if (previous.retryReason === next.retryReason) {
        if (next.restoreAttempts % DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS !== 0) return;
        console.warn(
          `[dmca/service] 恢復仍未完成：${noticeId} ${cid} reason=${next.retryReason} attempts=${next.restoreAttempts}`,
          ...(error === undefined ? [] : [error]),
        );
        return;
      }
      console.warn(
        `[dmca/service] 恢復未完成，排程重試：${noticeId} ${cid} reason=${next.retryReason} attempts=${next.restoreAttempts}`,
        ...(error === undefined ? [] : [error]),
      );
      return;
    }
    if (next.status === 'absent' || next.status === 'unrestorable') {
      console.warn(
        `[dmca/service] 恢復結束，內容不由本 provider 恢復：${noticeId} ${cid} status=${next.status} outcome=${next.outcome}`,
        ...(error === undefined ? [] : [error]),
      );
    }
  };

  /**
   * 對一筆等待恢復的作品 pin 進行一次恢復嘗試（在 CID 鎖內執行），回傳嘗試後的 pin：沒有保存的 pin
   * metadata，或作品在治理黑名單上 → `unrestorable`；內容被其他案件擋住，或帳本記作品為退役 → 之後
   * 重試；其餘交給執行器。放回之後還有請求者在等待配額時為 `restored`，記下這些請求者與下一次嘗試的時刻，
   * 之後的嘗試只處理他們，沒有完成時狀態不變；其間作品進入治理黑名單時轉為 `unrestorable`，結束等待。
   * 請求者正在取消時 pin 不變，由取消更新案卷。
   */
  const attemptRestore = async (
    record: NoticeRecord,
    content: string,
    pin: DmcaWithdrawnPin,
    now: number,
  ): Promise<DmcaWithdrawnPin> => {
    const { cid, metadata, resource: previous } = pin;
    const saved = { ...pin };
    delete saved.waiting;
    const restoreAttempts = previous.restoreAttempts + 1;
    const settled = (
      status: Exclude<DmcaCidResourceStatus, 'withdrawn' | 'restoring'>,
      outcome: DmcaRestoreOutcome,
    ): DmcaCidResource => ({
      status,
      updatedAt: now,
      statusChangedAt: previous.status === status ? previous.statusChangedAt : now,
      restoreAttempts,
      outcome,
    });
    const nextAttempt = (
      reason: DmcaCidResource['retryReason'],
    ): Pick<DmcaCidResource, 'nextAttemptAt' | 'retryReason'> => ({
      nextAttemptAt: clock.now() + dmcaRestoreRetryDelayMs(restoreAttempts),
      retryReason: reason,
    });
    const retrying = (reason: DmcaCidResource['retryReason']): DmcaCidResource => ({
      ...previous,
      updatedAt: now,
      restoreAttempts,
      ...nextAttempt(reason),
    });

    let next: DmcaCidResource;
    let waiting = pin.waiting;
    let error: unknown;
    if (metadata === undefined) {
      next = settled('unrestorable', 'pin-metadata-missing');
    } else if (isBlacklisted(cid)) {
      next = settled('unrestorable', 'blacklisted');
    } else if (takedowns.isTakenDown(content)) {
      next = retrying('blocked-by-other-notice');
    } else if (isRetired(cid)) {
      next = retrying('work-retired');
    } else {
      let attempt: DmcaRestoreAttempt;
      const isBlocked = (): boolean =>
        takedowns.isTakenDown(content) || isBlacklisted(cid) || isRetired(cid);
      try {
        attempt = await executor.restore(cid, metadata, isBlocked, {
          signers: requestersToRestore(pin),
          isCancelling: (signer) => isCancelling(cid, signer),
        });
      } catch (thrown) {
        // 執行器不拋出；意外的例外按 pin 失敗重試。
        attempt = { kind: 'retry', reason: 'pin-failed', error: thrown };
      }
      if (attempt.kind === 'cancelling') return pin;
      if (attempt.kind === 'restored') {
        waiting = attempt.waiting === undefined ? undefined : [...attempt.waiting];
        next = {
          ...settled('restored', attempt.outcome),
          ...(waiting === undefined ? {} : nextAttempt(attempt.waitingReason ?? 'quota-rejected')),
        };
      } else if (attempt.kind === 'absent') {
        next = settled('absent', attempt.outcome);
        error = attempt.detail;
      } else if (attempt.kind === 'unrestorable') {
        next = settled('unrestorable', 'pin-metadata-missing');
      } else if (isBlacklisted(cid)) {
        next = settled('unrestorable', 'blacklisted');
      } else {
        const retired = attempt.reason === 'blocked-by-other-notice' && isRetired(cid);
        next = retrying(retired ? 'work-retired' : attempt.reason);
        error = attempt.error;
      }
    }
    logRestoreChange(record._id, cid, previous, next, error);
    return {
      ...saved,
      ...(waiting === undefined || !isRestoreDue(next) ? {} : { waiting }),
      resource: next,
    };
  };

  /** 案件下一輪要處理的時刻：資源狀態存檔失敗而延後時為延後時刻，其餘情形為最早到期的恢復中 CID。 */
  const restoreDueAt = (record: NoticeRecord): number | undefined =>
    unsavedRestores.get(record._id)?.until ?? nextRestoreAttemptAt(record);

  /**
   * 對案卷中已到期的恢復中 CID 各進行一次恢復嘗試，存檔後依最早的下一次嘗試時刻排程。不拋出。
   *
   * 資源狀態存檔失敗時，這一輪的結果與延後時刻（依連續失敗次數的退避間隔）留在記憶體，計時器
   * 對準延後時刻；下一輪以記憶體中的狀態為準並一併存檔，存檔成功後清除。記錄只在第一次失敗與
   * 依 {@link shouldLogRepeatedRestoreFailure} 的摘要時輸出。
   *
   * @param record 呼叫端在案件佇列內讀取、法律阻擋已解除的案卷。
   * @param now 處理時刻。
   */
  const attemptDueRestores = async (record: NoticeRecord, now: number): Promise<void> => {
    const unsaved = unsavedRestores.get(record._id);
    const pinsByContent = withUnsavedPins(record).pinsByContent ?? {};
    const updated = new Map<string, DmcaWithdrawnPin>();
    let attempted = 0;
    for (const content of record.affectedCIDs) {
      for (const pin of pinsByContent[content] ?? []) {
        updated.set(pin.cid, pin);
        if (!isRestoreDue(pin.resource) || (pin.resource.nextAttemptAt ?? 0) > now) continue;
        if (restoreRetriesStopped) continue;
        updated.set(
          pin.cid,
          await withCidLock(pin.cid, () => attemptRestore(record, content, pin, now)),
        );
        attempted += 1;
      }
    }
    if (attempted === 0 && unsaved === undefined) return;
    record.pinsByContent = mapPins(record, (pin) => updated.get(pin.cid)!);
    try {
      await store.put(record);
    } catch (error) {
      const failures = (unsaved?.failures ?? 0) + 1;
      const until = now + dmcaRestoreRetryDelayMs(failures);
      unsavedRestores.set(record._id, { until, failures, pins: updated });
      if (shouldLogRepeatedRestoreFailure(failures)) {
        console.warn(
          `[dmca/service] 恢復結果存檔失敗，依退避間隔重試：${record._id} failures=${failures}`,
          error,
        );
      }
      armRestoreRetry(until);
      return;
    }
    unsavedRestores.delete(record._id);
    const nextAt = nextRestoreAttemptAt(record);
    if (nextAt !== undefined) armRestoreRetry(nextAt);
  };

  /**
   * 解除一張已下架 notice 的法律阻擋。法律狀態轉為 `restored_after_counter`、各 CID 記為恢復中且
   * 立即到期，存檔成功後解除這張案件的阻擋，再讓恢復重試的計時器對準現在；各 CID 的 re-pin 由計時器
   * 那一輪進行，不影響法律狀態，未完成的 CID 依退避間隔重試。請求全部取消的 pin 直接轉為
   * `unrestorable`（`requests-cancelled`）。
   *
   * @param record 呼叫端在案件佇列內重新讀取、狀態為 `taken_down` 的案卷。
   * @param now 處理時刻。
   * @param entry 寫入 decisionLog 的裁決記錄。
   * @throws 法律狀態存檔失敗時拋出原錯誤；案卷維持 `taken_down`、集合維持擋住。
   */
  const liftTakedown = async (
    record: NoticeRecord,
    now: number,
    entry: DecisionLogEntry,
  ): Promise<void> => {
    record.status = 'restored_after_counter';
    record.processedAt = now;
    record.legalStateChangedAt = now;
    record.decisionLog = [...record.decisionLog, entry];
    record.pinsByContent = mapPins(record, (pin) => ({
      ...pin,
      resource:
        pin.cancelled === true
          ? cancelledResource(pin.resource, now)
          : {
              status: 'restoring',
              updatedAt: now,
              statusChangedAt: now,
              restoreAttempts: 0,
              nextAttemptAt: now,
              retryReason: 'not-attempted',
            },
    }));
    record.publicView = buildPublicView(record);
    await store.put(record);
    takedowns.unblock(record._id, record.affectedCIDs);
    armRestoreRetry(now);
  };

  // 交付進行中的反通知案號：從在佇列內開始一次交付，到結果寫回案卷為止。期間不開始另一次交付。
  const deliveringCounters = new Set<string>();

  /**
   * 在案件佇列內開始一次反通知交付：把嘗試次數存進案卷，回傳釋放佇列之後要寄的內容。不需要交付、
   * 重試時刻未到或已有交付進行中時為 undefined。
   *
   * @param record 呼叫端在案件佇列內讀取的反通知。
   * @param original 它所反通知的 notice。
   * @param now 處理時刻。
   */
  const beginCounterDelivery = async (
    record: NoticeRecord,
    original: NoticeRecord,
    now: number,
  ): Promise<CounterDelivery | undefined> => {
    if (
      record.type !== 'counter-notice' ||
      record.acceptedAt === undefined ||
      (record.counterDeliveryStatus !== 'pending' && record.counterDeliveryStatus !== 'retrying') ||
      (record.counterDeliveryNextAttemptAt !== undefined &&
        now < record.counterDeliveryNextAttemptAt) ||
      deliveringCounters.has(record._id) ||
      !isNoticePayload(original.payload)
    ) {
      return undefined;
    }
    record.counterDeliveryAttemptCount = (record.counterDeliveryAttemptCount ?? 0) + 1;
    record.counterDeliveryNextAttemptAt = undefined;
    await store.put(record);
    deliveringCounters.add(record._id);
    return {
      counterId: record._id,
      caseId: original._id,
      now,
      input: {
        claimantEmail: original.payload.claimantEmail,
        counterNotice: record.payload as DMCACounterNoticeV1,
      },
    };
  };

  /**
   * 寄出一次反通知交付，再於案件佇列內重新讀取反通知、寫回結果。呼叫端不持有案件佇列，寄信期間同一
   * 案件的其他操作照常執行。
   *
   * @param delivery {@link beginCounterDelivery} 的結果；undefined 時不做任何事。
   * @returns 寫回結果之後的反通知；沒有交付或案卷已不存在時為 undefined。
   */
  const completeCounterDelivery = async (
    delivery: CounterDelivery | undefined,
  ): Promise<NoticeRecord | undefined> => {
    if (delivery === undefined) return undefined;
    const { counterId, caseId, now, input } = delivery;
    try {
      let errorCode: NoticeRecord['counterDeliveryLastErrorCode'];
      try {
        await counterDelivery.deliverToClaimant(input);
      } catch (error) {
        errorCode = error instanceof MailerQueueFullError ? 'mailer-queue-full' : 'delivery-failed';
      }
      deps.recordCounterDelivery?.(errorCode === undefined ? 'delivered' : 'retrying');
      if (errorCode !== undefined) {
        console.warn(`[dmca/service] counter delivery retry scheduled code=${errorCode}`);
      }
      return await withCaseQueue(caseId, async () => {
        const record = await store.get(counterId);
        if (record === undefined) return undefined;
        record.counterDeliveryLastErrorCode = errorCode;
        if (errorCode === undefined) {
          record.counterDeliveryStatus = 'delivered';
          record.counterDeliveredAt = now;
        } else {
          const attempts = record.counterDeliveryAttemptCount ?? 1;
          record.counterDeliveryStatus = 'retrying';
          record.counterDeliveryNextAttemptAt =
            now +
            Math.min(
              counterDeliveryRetryBaseMs * 2 ** Math.max(0, attempts - 1),
              counterDeliveryRetryMaxMs,
            );
        }
        await store.put(record);
        return record;
      });
    } finally {
      deliveringCounters.delete(counterId);
    }
  };

  /** 信箱確認（在案件佇列內執行）：重新讀取案卷，token 仍對應這張案卷時才受理並下架。 */
  const confirmInQueue = async (id: string, token: string): Promise<NoticeRecord | undefined> => {
    const record = await store.get(id);
    if (record?.confirmToken !== token) return undefined;
    if (record.type !== 'notice') throw new DmcaInvalidCounterNoticeError();

    const now = clock.now();
    record.confirmToken = undefined;
    record.status = 'received';
    record.legalStateChangedAt = now;
    record.publicView = buildPublicView(record);
    await store.put(record);
    await applyTakedown(record, now);
    record.decisionLog = [
      ...record.decisionLog,
      {
        action: 'take_down',
        reason: '通知完成信箱確認，系統自動停止本 provider 供應',
        at: now,
        operatorId: 'system:auto-takedown',
      },
    ];
    record.publicView = buildPublicView(record);
    await store.put(record);
    return record;
  };

  /**
   * 營運者裁決（在案件佇列內執行）：重新讀取案卷，依最新狀態判斷轉移是否允許。拒絕與恢復在存檔
   * 成功之後才解除阻擋。
   */
  const decideInQueue = async (
    id: string,
    action: DmcaAdminAction,
    reason: string,
    operatorId: string,
    holdEvidence: LitigationHoldEvidence | undefined,
  ): Promise<NoticeRecord> => {
    const record = await store.get(id);
    if (record === undefined) throw new DmcaNotFoundError(id);
    const normalizedReason = reason.trim();
    if (normalizedReason.length === 0 || normalizedReason.length > 2000) {
      throw new DmcaInvalidReasonError();
    }
    const normalizedOperatorId = operatorId.trim();
    if (normalizedOperatorId.length === 0 || normalizedOperatorId.length > 200) {
      throw new DmcaInvalidOperatorError();
    }
    if (!isTransitionAllowed(record, action)) {
      throw new DmcaInvalidTransitionError(record.status, action);
    }
    const now = clock.now();
    const entry: DecisionLogEntry = {
      action,
      reason: normalizedReason,
      at: now,
      operatorId: normalizedOperatorId,
    };

    if (action === 'restore') {
      await liftTakedown(record, now, entry);
      return record;
    }
    if (action === 'take_down') {
      await applyTakedown(record, now);
    } else if (action === 'reject') {
      record.status = 'rejected_by_admin';
      record.processedAt = now;
      record.legalStateChangedAt = now;
    } else if (action === 'hold') {
      record.litigationHoldEvidence = validateHoldEvidence(holdEvidence, now);
      record.litigationNoticedAt = now;
      record.legalStateChangedAt = now;
    } else if (action === 'release_hold') {
      record.litigationHoldEvidence = undefined;
      record.litigationNoticedAt = undefined;
      record.legalStateChangedAt = now;
    } else throw new DmcaInvalidActionError(action);

    record.decisionLog = [...record.decisionLog, entry];
    record.publicView = buildPublicView(record);
    await store.put(record);
    if (action === 'reject') takedowns.unblock(record._id, record.affectedCIDs);
    return record;
  };

  /**
   * 自動恢復一張案件（在案件佇列內執行）：重新讀取案卷，反通知等待期已到、沒有 hold 且仍為
   * `taken_down` 時解除法律阻擋。法律狀態存檔失敗時記下依退避間隔的下一次時刻並讓計時器對準它；
   * 解除成功或案件不符合自動恢復條件時移除記錄。不拋出。
   */
  async function autoLiftInQueue(id: string, now: number): Promise<void> {
    const record = await store.get(id);
    const waitingPeriodEndDate = record?.waitingPeriodEndDate;
    if (
      record?.type !== 'notice' ||
      record.status !== 'taken_down' ||
      waitingPeriodEndDate === undefined ||
      record.litigationNoticedAt !== undefined || // 已被 hold 攔停
      now < (record.restorationEligibleAt ?? waitingPeriodEndDate)
    ) {
      pendingAutoLifts.delete(id);
      return;
    }
    try {
      await liftTakedown(record, now, {
        action: 'restore',
        reason:
          now < waitingPeriodEndDate
            ? '反通知第 13 工作日恢復緩衝已到，系統自動恢復'
            : '反通知第 14 工作日期限已到，系統強制嘗試恢復',
        at: now,
        operatorId: 'system:auto-restore',
      });
      pendingAutoLifts.delete(id);
    } catch (error) {
      const failures = (pendingAutoLifts.get(id)?.failures ?? 0) + 1;
      const until = now + dmcaRestoreRetryDelayMs(failures);
      pendingAutoLifts.set(id, { until, failures });
      if (shouldLogRepeatedRestoreFailure(failures)) {
        console.warn(
          `[dmca/service] 自動恢復的法律狀態存檔失敗，依退避間隔重試：${id} failures=${failures}`,
          error,
        );
      }
      armRestoreRetry(until);
    }
  }

  /**
   * 一輪恢復重試：先再解除已到重試時刻的自動恢復案件，再對已到期的恢復中 CID 各嘗試一次（逐案件在
   * 案件佇列內執行，重新讀取案卷）。停止之後不開始新的案件。
   */
  async function retryDueRestores(now: number): Promise<void> {
    for (const [id, pending] of [...pendingAutoLifts]) {
      if (restoreRetriesStopped) return;
      if (pending.until > now) continue;
      await withCaseQueue(id, () => autoLiftInQueue(id, now));
    }
    const restored = await store.list({ status: 'restored_after_counter' });
    for (const listed of restored) {
      if (restoreRetriesStopped) return;
      const dueAt = restoreDueAt(listed);
      if (listed.type !== 'notice' || dueAt === undefined || dueAt > now) continue;
      await withCaseQueue(listed._id, async () => {
        const record = await store.get(listed._id);
        if (record?.type !== 'notice' || record.status !== 'restored_after_counter') return;
        if ((unsavedRestores.get(record._id)?.until ?? now) > now) return;
        await attemptDueRestores(record, now);
      });
    }
  }

  /** 下一輪恢復重試的時刻（見 {@link DmcaService.nextRestoreRetryAt}）。 */
  async function nextRestoreRetryAt(): Promise<number | undefined> {
    let earliest: number | undefined;
    const consider = (at: number | undefined): void => {
      if (at !== undefined && (earliest === undefined || at < earliest)) earliest = at;
    };
    for (const pending of pendingAutoLifts.values()) consider(pending.until);
    for (const record of await store.list({ status: 'restored_after_counter' })) {
      if (record.type === 'notice') consider(restoreDueAt(record));
    }
    return earliest;
  }

  /**
   * 計時器到期時執行一輪恢復重試，再依案卷與這一輪期間要求的時刻中較早者排下一輪。讀取案卷失敗時
   * 依連續失敗次數的退避間隔再試，記錄只在第一次失敗與依 {@link shouldLogRepeatedRestoreFailure}
   * 的摘要時輸出。不 reject。
   */
  async function runRestoreRetries(): Promise<void> {
    armedRestoreRetry = undefined;
    if (!restoreRetriesStarted) return;
    let nextAt: number | undefined;
    restoreRetryRunning = true;
    try {
      await retryDueRestores(clock.now());
      nextAt = await nextRestoreRetryAt();
      restoreReadFailures = 0;
    } catch (error) {
      restoreReadFailures += 1;
      if (shouldLogRepeatedRestoreFailure(restoreReadFailures)) {
        console.warn(
          `[dmca/service] 恢復重試的案卷讀取失敗，依退避間隔重試 failures=${restoreReadFailures}`,
          error,
        );
      }
      nextAt = clock.now() + dmcaRestoreRetryDelayMs(restoreReadFailures);
    } finally {
      restoreRetryRunning = false;
    }
    const requestedAt = restoreRetryRequestedAt;
    restoreRetryRequestedAt = undefined;
    if (requestedAt !== undefined) nextAt = Math.min(nextAt ?? requestedAt, requestedAt);
    if (nextAt !== undefined) armRestoreRetry(nextAt);
  }

  return {
    async submitNotice(raw: unknown, observed: NoticeObservation): Promise<SubmitNoticeResult> {
      const submitted = decodeNotice(raw, observed);
      // 下架以內容 CID 判定，作品 CID 在成案時換成內容 CID。服務自動 pin 的內容與換不出內容 CID 的
      // CID 不受理；查詢失敗時不受理，由申訴人重送。
      const infringingContent: InfringingContentItem[] = [];
      for (const item of submitted.infringingContent) {
        let resolution: DmcaContentResolution;
        try {
          resolution = await executor.resolveContent(item.cid);
        } catch (error) {
          throw new DmcaContentCheckUnavailableError({ cause: error });
        }
        if (resolution.kind === 'service-managed') throw new DmcaServiceManagedContentError();
        if (resolution.kind === 'unresolved') throw new DmcaContentUnresolvedError();
        infringingContent.push({ ...item, cid: resolution.content });
      }
      const notice: DMCANotice = { ...submitted, infringingContent };
      const now = clock.now();
      const id = ulid(now);
      const token = newConfirmToken();
      const affectedCIDs = [...new Set(infringingContent.map((item) => item.cid))];
      // 冷卻檢查必須在 store.create 之前——晚了會連自己剛建立的那筆都算進「已有未確認案」。
      const alreadyPending = await store.findPendingByEmail(notice.claimantEmail);

      const record: NoticeRecord = {
        _id: id,
        type: 'notice',
        status: 'pending-email-confirm',
        payload: notice,
        affectedCIDs,
        createdAt: now,
        legalStateChangedAt: now,
        confirmToken: token,
        decisionLog: [],
        publicView: buildPublicView({
          _id: id,
          status: 'pending-email-confirm',
          payload: notice,
          affectedCIDs,
          createdAt: now,
        }),
      };
      await store.create(record);

      // 冷卻只在「上一筆 pending 案的確認信已確定寄送成功」時才生效；若上一筆從未寄成功
      // （SMTP 一時故障等，confirmMailSentAt 未設），這裡仍要重新嘗試寄送，不能讓申訴人被
      // 永久卡死收不到任何確認信。
      if (alreadyPending?.confirmMailSentAt === undefined) {
        const sent = await sendConfirmMail(id, notice.claimantEmail, 'DMCA 表單信箱確認', token);
        if (sent) {
          // 寄信期間案件可能已完成信箱確認；只在仍待確認時記下寄送時刻。
          await withCaseQueue(id, async () => {
            const current = await store.get(id);
            if (current?.status !== 'pending-email-confirm') return;
            current.confirmMailSentAt = now;
            await store.put(current);
          });
        }
      }

      return {
        noticeId: id,
        status: record.status,
        estimatedProcessingTimeHours: ESTIMATED_PROCESSING_HOURS,
      };
    },

    async confirmEmail(token: string): Promise<NoticeRecord | undefined> {
      const found = await store.findByConfirmToken(token);
      if (found === undefined) return undefined;
      const record = await withCaseQueue(caseIdOf(found), () => confirmInQueue(found._id, token));
      if (record === undefined) return undefined;
      await notifyAgent(
        record._id,
        `新 DMCA notice 已自動下架：${record._id}`,
        `案號 ${record._id} 的申訴人信箱已完成確認，本 provider 已停止供應相關 CID。`,
      );
      return record;
    },

    async getNotice(id: string): Promise<NoticeRecord | undefined> {
      return store.get(id);
    },

    async uploaderInboxPage(peerId: string, before: string | null): Promise<UploaderInboxPage> {
      // 多取一筆，判斷之後是否還有案件。
      const records = await store.noticesForUploaderDesc(peerId, before, INBOX_PAGE_ENTRIES + 1);
      const page = records.slice(0, INBOX_PAGE_ENTRIES);
      const entries = page.flatMap((record) => inboxSummaryOf(record, peerId) ?? []);
      return {
        entries,
        nextBefore: records.length > INBOX_PAGE_ENTRIES ? page.at(-1)!._id : null,
      };
    },

    async uploaderInboxNotice(
      peerId: string,
      noticeId: string,
    ): Promise<ProviderDmcaInboxEntry | undefined> {
      const record = await store.get(noticeId);
      return record === undefined ? undefined : inboxEntryOf(record, peerId);
    },

    async submitCounter(
      submission: CounterNoticeSubmissionV1,
      verifiedSigner?: string,
    ): Promise<SubmitCounterResult> {
      const { counter, signer } = decodeCounterSubmission(submission, verifiedSigner);
      const { result, delivery } = await withCaseQueue(counter.originalNoticeId, async () => {
        const original = await store.get(counter.originalNoticeId);
        if (original === undefined) throw new DmcaNotFoundError(counter.originalNoticeId);
        // 反通知只在原通知為 taken_down 時受理；14 工作日等待期自下架起算。
        if (original.status !== 'taken_down') {
          throw new DmcaCounterNotEligibleError(counter.originalNoticeId);
        }
        // 反通知列出的每個 CID 都屬於原案，轉寄給權利人的內容清單與原案一致。
        const originalCids = new Set(original.affectedCIDs);
        if (!counter.takenDownContent.every((item) => originalCids.has(item.cid))) {
          throw new DmcaInvalidCounterNoticeError();
        }

        const now = clock.now();
        const id = ulid(now);
        // 簽署者是案件每一份內容的上傳者之一時即受理；同內容的其他上傳者不需另外提出。
        const verifiedUploader =
          signer !== undefined &&
          original.affectedCIDs.length > 0 &&
          original.affectedCIDs.every((content) =>
            original.pinsByContent?.[content]?.some((pin) => pin.uploader === signer),
          );
        const identityStatus: CounterIdentityStatus = verifiedUploader
          ? 'verified-uploader-signature'
          : 'pending-identity-review';
        const record: NoticeRecord = {
          _id: id,
          type: 'counter-notice',
          status: verifiedUploader ? 'received' : 'pending-identity-review',
          payload: counter,
          affectedCIDs: original.affectedCIDs,
          createdAt: now,
          legalStateChangedAt: now,
          counterIdentityStatus: identityStatus,
          ...(signer === undefined ? {} : { counterSignerPeerId: signer }),
          counterDeliveryStatus: verifiedUploader ? 'pending' : 'not-ready',
          counterDeliveryAttemptCount: 0,
          decisionLog: [],
          publicView: buildPublicView({
            _id: id,
            status: verifiedUploader ? 'received' : 'pending-identity-review',
            payload: counter,
            affectedCIDs: original.affectedCIDs,
            createdAt: now,
          }),
        };
        if (verifiedUploader) {
          record.acceptedAt = now;
          original.restorationEligibleAt ??= addBusinessDays(now, 13, businessDayHolidays);
          if (original.waitingPeriodEndDate === undefined) {
            original.waitingPeriodEndDate = addBusinessDays(
              now,
              WAITING_PERIOD_BUSINESS_DAYS,
              businessDayHolidays,
            );
            original.legalStateChangedAt = now;
          }
          original.publicView = buildPublicView(original);
          await store.put(original);
        }
        await store.create(record);
        const submitted: SubmitCounterResult = {
          counterNoticeId: id,
          status: record.status,
          identityStatus,
          ...(record.acceptedAt === undefined ? {} : { acceptedAt: record.acceptedAt }),
          ...(original.waitingPeriodEndDate === undefined
            ? {}
            : { waitingPeriodEndDate: original.waitingPeriodEndDate }),
        };
        return { result: submitted, delivery: await beginCounterDelivery(record, original, now) };
      });
      await completeCounterDelivery(delivery);
      return result;
    },

    async adminIdentityDecide(id, action, reason, operatorId = 'self-hosted-admin') {
      const normalizedReason = validateReason(reason);
      const normalizedOperatorId = validateOperatorId(operatorId);
      const found = await store.get(id);
      if (found === undefined) throw new DmcaNotFoundError(id);
      const { decided, delivery } = await withCaseQueue(caseIdOf(found), async () => {
        const record = await store.get(id);
        if (record === undefined) throw new DmcaNotFoundError(id);
        if (
          record.type !== 'counter-notice' ||
          record.counterIdentityStatus !== 'pending-identity-review'
        ) {
          throw new DmcaInvalidTransitionError(record.status, 'restore');
        }
        const now = clock.now();
        record.counterIdentityDecisionAt = now;
        record.counterIdentityDecisionReason = normalizedReason;
        record.counterIdentityDecisionOperatorId = normalizedOperatorId;
        if (action === 'reject') {
          record.counterIdentityStatus = 'rejected-manual';
          record.status = 'rejected_by_admin';
          record.legalStateChangedAt = now;
          record.counterDeliveryStatus = 'not-ready';
          record.publicView = buildPublicView(record);
          await store.put(record);
          return { decided: record, delivery: undefined };
        }
        const counter = record.payload as DMCACounterNoticeV1;
        const original = await store.get(counter.originalNoticeId);
        if (original === undefined || original.status !== 'taken_down') {
          throw new DmcaCounterNotEligibleError(counter.originalNoticeId);
        }
        record.counterIdentityStatus = 'verified-manual';
        record.status = 'received';
        record.legalStateChangedAt = now;
        record.acceptedAt ??= now;
        record.counterDeliveryStatus = 'pending';
        original.restorationEligibleAt ??= addBusinessDays(
          record.acceptedAt,
          13,
          businessDayHolidays,
        );
        if (original.waitingPeriodEndDate === undefined) {
          original.waitingPeriodEndDate = addBusinessDays(
            record.acceptedAt,
            WAITING_PERIOD_BUSINESS_DAYS,
            businessDayHolidays,
          );
          original.legalStateChangedAt = now;
        }
        record.publicView = buildPublicView(record);
        original.publicView = buildPublicView(original);
        await store.put(original);
        await store.put(record);
        return { decided: record, delivery: await beginCounterDelivery(record, original, now) };
      });
      return (await completeCounterDelivery(delivery)) ?? decided;
    },

    async transparency(): Promise<TransparencyReport> {
      const now = clock.now();
      const year = new Date(now).getUTCFullYear();
      const all = await store.list();
      const records = all.filter((r) => new Date(r.createdAt).getUTCFullYear() === year);

      const notices = records.filter((r) => r.type === 'notice');
      const counters = records.filter((r) => r.type === 'counter-notice');
      const removed = notices.filter((r) =>
        r.decisionLog.some((d) => d.action === 'take_down'),
      ).length;
      const restored = notices.filter((r) =>
        r.decisionLog.some((d) => d.action === 'restore'),
      ).length;

      const signers = new Set<string>();
      for (const r of notices) {
        for (const signer of uploadersOf(r)) signers.add(signer);
      }
      const repeatCounts = await Promise.all(
        [...signers].map((signer) => store.countNotRestoredTakedowns(signer)),
      );
      const repeatInfringersTerminated = repeatCounts.filter(
        (c) => c >= REPEAT_INFRINGER_THRESHOLD,
      ).length;

      const claimantCounts = new Map<string, number>();
      for (const r of notices) {
        const key = r.publicView.claimantOrgRedacted;
        claimantCounts.set(key, (claimantCounts.get(key) ?? 0) + 1);
      }
      const topClaimants: TopClaimant[] = [...claimantCounts.entries()]
        .map(([claimantOrgRedacted, count]) => ({ claimantOrgRedacted, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10);

      return {
        year,
        notices: notices.length,
        removed,
        counter: counters.length,
        restored,
        repeatInfringersTerminated,
        topClaimants,
      };
    },

    async adminList(query = {}): Promise<{ cases: AdminNoticeSummary[]; nextCursor?: string }> {
      const records = await store.list(
        query.status !== undefined ? { status: query.status } : undefined,
      );
      const allRecords = await store.list();
      const pendingOriginalIds = new Set(
        allRecords
          .filter(
            (candidate) => candidate.type === 'counter-notice' && candidate.status === 'received',
          )
          .map((candidate) => (candidate.payload as DMCACounterNoticeV1).originalNoticeId),
      );
      const offset = parseAdminCursor(query.cursor);
      const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
      const slice = records.slice(offset, offset + limit);
      const cases = slice.map((record): AdminNoticeSummary => ({
        id: record._id,
        type: record.type,
        status: record.status,
        createdAt: record.createdAt,
        processedAt: record.processedAt,
        affectedCidCount: record.affectedCIDs.length,
        claimantLabelRedacted: record.publicView.claimantOrgRedacted,
        hasPendingCounter: pendingOriginalIds.has(record._id),
        litigationHold: record.litigationNoticedAt !== undefined,
      }));
      const nextOffset = offset + slice.length;
      return {
        cases,
        nextCursor:
          nextOffset < records.length
            ? Buffer.from(String(nextOffset), 'utf8').toString('base64url')
            : undefined,
      };
    },

    async adminGet(id: string): Promise<AdminNoticeDetail | undefined> {
      const record = await store.get(id);
      return record === undefined ? undefined : toAdminDetail(record);
    },

    async adminDecide(
      id: string,
      action: DmcaAdminAction,
      reason: string,
      operatorId = 'self-hosted-admin',
      holdEvidence?: LitigationHoldEvidence,
    ): Promise<NoticeRecord> {
      return withCaseQueue(id, () => decideInQueue(id, action, reason, operatorId, holdEvidence));
    },
    async sweepTakedowns(now: number): Promise<void> {
      const received = await store.list({ status: 'received' });
      for (const listed of received) {
        if (listed.type !== 'notice') continue;
        const completed = await withCaseQueue(listed._id, async () => {
          const record = await store.get(listed._id);
          if (record?.type !== 'notice' || record.status !== 'received') return false;
          try {
            await applyTakedown(record, now);
            record.decisionLog = [
              ...record.decisionLog,
              {
                action: 'take_down',
                reason: 'provider 下架重試成功',
                at: now,
                operatorId: 'system:auto-takedown-retry',
              },
            ];
            record.publicView = buildPublicView(record);
            await store.put(record);
            return true;
          } catch (error) {
            console.warn(`[dmca/service] notice 下架重試失敗：${record._id}`, error);
            return false;
          }
        });
        if (completed) {
          await notifyAgent(
            listed._id,
            `DMCA notice 下架重試成功：${listed._id}`,
            `案號 ${listed._id} 的 provider-local 下架已由背景掃描完成。`,
          );
        }
      }
      const takenDown = (await store.list({ status: 'taken_down' })).filter(
        (listed) => listed.type === 'notice',
      );
      // 全部案件共用一份 Cluster 列表；內容在集合內，列表之後不會有新的 pin 入帳。
      let live: DmcaContentPin[];
      try {
        live = await executor.pinsOfContents([
          ...new Set(takenDown.flatMap((listed) => listed.affectedCIDs)),
        ]);
      } catch (error) {
        console.warn('[dmca/service] 已下架內容的 Cluster 確認失敗', error);
        return;
      }
      for (const listed of takenDown) {
        await withCaseQueue(listed._id, async () => {
          const record = await store.get(listed._id);
          if (record?.type !== 'notice' || record.status !== 'taken_down') return;
          const remaining = live.filter((pin) => record.affectedCIDs.includes(pin.content));
          try {
            await recordCurrentPins(
              record,
              remaining.map((pin) => pin.cid),
              now,
            );
            await executor.unpin(
              record.affectedCIDs,
              remaining.map((pin) => pin.cid),
            );
            if (remaining.length > 0) {
              console.warn(
                `[dmca/service] Cluster 上有已下架 notice 內容的 pin，已取消：${record._id} ${remaining.map((pin) => pin.cid).join(',')}`,
              );
            }
          } catch (error) {
            console.warn(`[dmca/service] 已下架 notice 的 pin 取消失敗：${record._id}`, error);
          }
        });
      }
    },

    async recordWithdrawnPin(pinRecord: PinRecord): Promise<void> {
      for (const noticeId of takedowns.blockersOf(pinContentOf(pinRecord))) {
        await withCaseQueue(noticeId, async () => {
          const record = await store.get(noticeId);
          if (record === undefined || !isBlockingTakedown(record)) return;
          await recordCurrentPins(record, [pinRecord.cid], clock.now());
        });
      }
    },

    isCancelling,

    async holdsRequest(cid: string, signer: string): Promise<boolean> {
      return (await store.noticesWithPin(cid)).some((record) => {
        const pin = unsettledPinOf(record, cid);
        return pin !== undefined && requestersToRestore(pin).includes(signer);
      });
    },

    beginCancellation(cid: string, signer?: string): DmcaRequestCancellation {
      const cancellation = { cid, signer };
      cancellations.add(cancellation);
      return {
        async complete(): Promise<void> {
          try {
            // 先記下正在讀 pin 的案件再讀案卷：這之前結束的案件已存檔，會列在讀到的案卷裡；這之後開始的
            // 案件，讀 Cluster 時請求者已移除，讀其他案卷時會套用這筆進行中的取消。
            const caseIds = new Set(recordingCases);
            for (const record of await store.noticesWithPin(cid)) {
              if (unsettledPinOf(record, cid) !== undefined) caseIds.add(record._id);
            }
            for (const caseId of caseIds) {
              await withCaseQueue(caseId, () => cancelInQueue(caseId, cid, signer));
            }
          } finally {
            cancellations.delete(cancellation);
          }
        },
      };
    },

    async rebuildTakedowns(): Promise<void> {
      takedowns.replaceAll(await store.list());
    },

    async sweepCounterRestores(now: number): Promise<void> {
      const takenDown = await store.list({ status: 'taken_down' });
      for (const listed of takenDown) {
        if (listed.type !== 'notice') continue;
        await withCaseQueue(listed._id, () => autoLiftInQueue(listed._id, now));
      }
    },

    retryDueRestores,
    nextRestoreRetryAt,

    async startRestoreRetries(): Promise<void> {
      restoreRetriesStarted = true;
      restoreRetriesStopped = false;
      const nextAt = await nextRestoreRetryAt();
      if (nextAt !== undefined) armRestoreRetry(nextAt);
    },

    stopRestoreRetries(): void {
      restoreRetriesStarted = false;
      restoreRetriesStopped = true;
      if (armedRestoreRetry !== undefined) restoreTimer.clear(armedRestoreRetry.handle);
      armedRestoreRetry = undefined;
    },

    async sweepCounterDeliveries(now: number): Promise<void> {
      const isDeliveryDue = (record: NoticeRecord): boolean =>
        record.type === 'counter-notice' &&
        record.acceptedAt !== undefined &&
        (record.counterDeliveryStatus === 'pending' || record.counterDeliveryStatus === 'retrying');
      const records = await store.list();
      for (const listed of records) {
        if (!isDeliveryDue(listed)) continue;
        const delivery = await withCaseQueue(caseIdOf(listed), async () => {
          const record = await store.get(listed._id);
          if (record === undefined || !isDeliveryDue(record)) return undefined;
          const original = await store.get(caseIdOf(record));
          return original === undefined ? undefined : beginCounterDelivery(record, original, now);
        });
        await completeCounterDelivery(delivery);
      }
    },

    async purgeUnconfirmed(now: number): Promise<void> {
      const cutoff = now - UNCONFIRMED_TTL_MS;
      const pending = await store.list({ status: 'pending-email-confirm' });
      for (const listed of pending) {
        if (listed.createdAt >= cutoff) continue;
        await withCaseQueue(caseIdOf(listed), async () => {
          const record = await store.get(listed._id);
          if (record?.status !== 'pending-email-confirm' || record.createdAt >= cutoff) return;
          await store.delete(record._id);
        });
      }
    },

    async countNotRestoredTakedowns(signer: string): Promise<number> {
      return store.countNotRestoredTakedowns(signer);
    },

    async redactClosed(before: number): Promise<void> {
      for (const listed of await store.list()) {
        const caseId = caseIdOf(listed);
        await withCaseQueue(caseId, async () => {
          const notice = await store.get(caseId);
          if (notice === undefined || !isRedactionDue(notice, before)) return;
          const record = await store.get(listed._id);
          if (record === undefined) return;
          await store.put({ ...record, payload: redactPayload(record.payload) });
        });
      }
    },
  };
}
