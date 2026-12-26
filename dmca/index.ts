/**
 * dmca/ 模組對外唯一出口。DMCA_ENABLE 開啟時，app 組裝層經這裡取得
 * store／mailer／service 建構器與 mountDmcaRoutes；其餘檔案不應被外部直接 import。
 */
export { createNoticeStore, type NoticeStore } from './store';
export { createNodemailerMailer, type Mailer, type MailerOptions } from './mailer';
export {
  createDmcaService,
  DmcaContentCheckUnavailableError,
  DmcaContentUnresolvedError,
  DmcaCounterNotEligibleError,
  DmcaInvalidActionError,
  DmcaInvalidNoticeError,
  DmcaInvalidOperatorError,
  DmcaInvalidReasonError,
  DmcaInvalidTransitionError,
  DmcaNotFoundError,
  DmcaServiceManagedContentError,
  type Clock,
  type DmcaContentResolution,
  type DmcaExecutor,
  type DmcaRequestCancellation,
  type DmcaRestoreAttempt,
  type DmcaRestoreRequests,
  type DmcaService,
  type DmcaServiceDeps,
  type NoticeObservation,
  type SubmitCounterResult,
  type SubmitNoticeResult,
  type TopClaimant,
  type TransparencyReport,
  type UploaderInboxPage,
} from './service';
export { mountDmcaRoutes, type MountableServer } from './routes';
export {
  aggregateResourceAvailability,
  DMCA_RESTORE_RETRY_BASE_MS,
  DMCA_RESTORE_RETRY_MAX_MS,
  DMCA_RESTORE_RETRY_MIN_DELAY_MS,
  DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS,
  dmcaRestoreRetryDelayMs,
  dmcaRestoreTimerDelayMs,
  pinsOf,
  resourceAvailabilityOf,
  resourceByCidOf,
  SYSTEM_RESTORE_TIMER,
  uploadersOf,
  type DmcaRestoreTimer,
} from './resource-state';
export { DmcaTakedownSet, isBlockingTakedown, TAKEDOWN_BLOCKING_STATUSES } from './takedown-set';
export {
  createDmcaInboxCrypto,
  decodeSignedInboxWire,
  type DmcaInboxCrypto,
  type DmcaInboxNoticePayload,
  type DmcaInboxNoticeRequestPayload,
  type DmcaInboxPagePayload,
  type DmcaInboxPageRequestPayload,
  type DmcaInboxResponsePayload,
  type SignedInboxWire,
  type VerifiedInboxRequest,
} from './signed-inbox';
export { dmcaOpenApiDocument } from './openapi';
export { addBusinessDays } from './business-days';
export { DMCA_CID_INPUT_MAX_CHARS, normalizeDmcaCid } from './cid';
export {
  decryptDmcaExport,
  encryptDmcaExport,
  writeDmcaExportExclusive,
  type DmcaEncryptedExportHeaderV1,
  type DmcaEncryptedExportPayloadV1,
} from './export-archive';
export { createDmcaLifecycleExecutor, type DmcaLifecycleExecutorDeps } from './lifecycle-executor';
export { checkFixedWindowRate, type RateResult, type RateWindow } from './rate-limit';
export type {
  AdminNoticeDetail,
  AdminNoticeSummary,
  CopyrightedWork,
  CounterDeliveryStatus,
  CounterIdentityStatus,
  CounterNoticeSubmissionV1,
  DecisionLogEntry,
  DmcaAdminAction,
  DmcaCidResource,
  DmcaCidResourceStatus,
  DmcaContentPin,
  DmcaInboxResourceCounts,
  DmcaRecordType,
  DmcaNoticeStatus,
  DmcaPinMetadata,
  DmcaResourceAvailability,
  DmcaRestoreOutcome,
  DmcaRestoreRetryReason,
  DmcaWithdrawnPin,
  DMCACounterNoticeV1,
  DMCANotice,
  InfringingContentItem,
  LitigationHoldEvidence,
  NoticeRecord,
  PublicView,
  ProviderDmcaInboxEntry,
  ProviderDmcaInboxSummary,
  TakenDownContentItem,
  SignedWire,
} from './types';
