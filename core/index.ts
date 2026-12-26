/**
 * vendored 內容的唯一出口——repo 內其餘模組只准經這個 barrel 取用 core/vendor/** 的東西，
 * 不得直接 import vendor 路徑。重新匯出的名稱與來源以 vendored 實檔的實際匯出為準；
 * 這個檔案可依需要調整（來源路徑、改名、增補），但 core/vendor/** 底下的檔案內容不得更動。
 */
export { Protocol, Network, EconomyConfig } from '@open4wd/system-constants';
export {
  DMCA_FORM_LIMITS,
  PIN_REQUEST_CATEGORIES,
  PINNING_QUOTA_REASONS,
} from '@open4wd/interfaces';
export type {
  CID,
  PeerId,
  PinRequestCategory,
  PinningQuotaReason,
  LedgerSyncStatus,
  Timestamp,
  Signature,
  SignedPayload,
} from '@open4wd/interfaces';

export {
  Open4wdLedger,
  type Open4wdLedgerOptions,
  type LedgerPorts,
} from './vendor/ledger/ledger-api';
export { createLedgerIpfs, type CreateLedgerIpfsOptions } from './vendor/ledger/ipfs-node';
export {
  createBlockAccess,
  exactOrbitDbAddress,
  ledgerEntryIntegrityPath,
  openOrbitEventLog,
  type BlockAccess,
  type EventLogStore,
  type LedgerIpfs,
} from './vendor/ledger/orbit-log';
export { MemoryLedgerAdmissionOutbox } from './vendor/ledger/ledger-admission-outbox';
export {
  CID_STRING_MAX_CHARS,
  LEDGER_CONTENT_BLOCK_MAX_BYTES,
  cidMatchesBytes,
  isCanonicalCid,
  isCanonicalDagCborCid,
  isCidV1,
  parseCanonicalCidString,
} from './vendor/ledger/content-cid';
export {
  decodeWorkRoot,
  encodeWorkRoot,
  isUgcContentCid,
  workCidOf,
  type WorkRoot,
} from './vendor/ledger/work-root';
export {
  LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED,
  LEDGER_INITIAL_CHECKPOINT_PROOF_UNAVAILABLE,
  LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH,
  LEDGER_INITIAL_CHECKPOINT_SOURCE_SAME_LEDGER,
  LEDGER_INITIAL_CHECKPOINT_TRUST_ROOT_COMMITMENT_MISMATCH,
  LedgerInitialCheckpointError,
  assertInitialCheckpointProofTargetsTrustRoot,
  initialCheckpointProofCommitment,
  ledgerInitialCheckpointFailureCodeOf,
  parseInitialCheckpointProof,
  verifyInitialCheckpointProof,
  type InitialCheckpointProof,
  type LedgerInitialCheckpointFailureCode,
} from './vendor/ledger/initial-checkpoint-proof';
export {
  INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BLOCKS,
  INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BYTES,
  createInitialCheckpointProofBundle,
  parseInitialCheckpointProofBundle,
  serializeInitialCheckpointProofBundle,
  type InitialCheckpointProofBundle,
  type InitialCheckpointProofBundleBlock,
  type InitialCheckpointProofBundleLimits,
  type VerifiedInitialCheckpointProofBundle,
} from './vendor/ledger/initial-checkpoint-proof-bundle';
export {
  InitialCheckpointProofBuildError,
  buildInitialCheckpointProof,
  planInitialCheckpointProofMembership,
  combineInitialCheckpointProofSources,
  type BuildInitialCheckpointProofInput,
  type BuiltInitialCheckpointProof,
  type InitialCheckpointProofBuildFailureCode,
  type InitialCheckpointProofBuildInputField,
  type InitialCheckpointProofMissingBlock,
  type InitialCheckpointProofSource,
} from './vendor/ledger/initial-checkpoint-proof-builder';
export { authoritySinceAfter } from './vendor/ledger/checkpoint-body';
export { InitialCheckpointProofRejectedError } from './vendor/ledger/initial-checkpoint-proof-rejection';
export { rebirthWithdrawalDigest } from './vendor/ledger/rebirth-membership';
export {
  rebirthCheckpointVoteOf,
  type RebirthCheckpointVote,
  type RebirthConflict,
  type RebirthMembershipDecision,
  type RebirthMembershipPlan,
} from './vendor/ledger/rebirth-membership-plan';
export {
  RebirthSigningFileError,
  createRebirthSignatureFile,
  parseRebirthSignatureFile,
  type RebirthSignatureFile,
} from './vendor/ledger/rebirth-signing';
export {
  REBIRTH_RELEASE_ASSETS,
  RebirthAnnouncementError,
  assertRebirthAnnouncementSignatures,
  createRebirthAnnouncement,
  parseRebirthAnnouncement,
  rebirthAnnouncementDigest,
  verifyRebirthAnnouncementContent,
  type RebirthAnnouncement,
  type RebirthAnnouncementContent,
} from './vendor/ledger/rebirth-announcement';
export {
  LEDGER_CHECKPOINT_CERTIFICATE_KEY_PREFIX,
  createCheckpointStore,
  type CheckpointConflictEvidence,
  type CheckpointStore,
  type CheckpointStorage,
  type CheckpointControlStorage,
  type CheckpointControlResetStorage,
} from './vendor/ledger/checkpoint-store';
export { createCheckpointVoteLockStore } from './vendor/ledger/checkpoint-vote-lock-store';
export {
  LEDGER_TRUST_ROOT_MISMATCH,
  LedgerTrustRootMismatchError,
  isLedgerChainGeneration,
  isLedgerNetworkLabel,
  ledgerManifestBlocks,
  type LedgerTrustRoot,
} from './vendor/ledger/ledger-manifest';
export {
  LEDGER_RESYNC_REQUIRED_CODES,
  createLedgerLocalResetPendingStore,
  ledgerResyncRequiredCodeOf,
  type LedgerResyncRequiredCode,
} from './vendor/ledger/ledger-resync-required';
export {
  LedgerCheckpointBootstrapError,
  type LedgerCheckpointBootstrapOutcome,
} from './vendor/ledger/checkpoint-bootstrap';
export { type LedgerCheckpointRebaseOutcome } from './vendor/ledger/checkpoint-rebase';
export { encodeCheckpointBody, checkpointBodyCid } from './vendor/ledger/checkpoint-body';
export { checkpointQuorum, encodeCheckpointCertificate } from './vendor/ledger/checkpoint';
export { type AdmissionMiner } from './vendor/ledger/ledger-admission-miner';
export { searchAdmissionNonceBatch } from './vendor/ledger/ledger-admission.worker';
export {
  admissionBaseDigest,
  admissionWorkDigest,
  hasLeadingZeroBits,
} from './vendor/ledger/ledger-entry-admission';
export { type LedgerCheckpoint, type SignerSignature } from './vendor/ledger/events';
export { chainIdFromLedgerAddress, type ChainId } from './vendor/ledger/chain-identity';
export {
  LIBP2P_CHECKPOINT_SYNC_FACTORIES,
  checkpointBootstrapGenesisOf,
  createLedgerStack,
  type LedgerStack,
  type LedgerStackCheckpointBootstrap,
  type LedgerStackFactories,
} from './vendor/bootstrap/ledger-stack';
export {
  LedgerLocalResetError,
  clearLedgerEntryBlockstore,
  resetLocalLedger,
  type LedgerLocalResetReport,
} from './vendor/bootstrap/ledger-local-reset';
export { ledgerSigningDigest } from './vendor/ledger/ledger-signing';
export { cidOfBytes, encodeDerivedState, encodeSignerSet } from './vendor/ledger/state-codec';
export {
  emptyDerivedState,
  type ApplierRegistry,
  type DerivedState,
} from './vendor/ledger/derived-state';
export { genesisEconomyConfigWithGovernance } from './vendor/economy/config';

export {
  buildNodeOptions,
  type NodeConfigInput,
  type Open4wdServices,
} from './vendor/peer-discovery/node-config';
export { libp2pPrivateKeyFromSeed } from './vendor/peer-discovery/identity';
export { resolveBootstrapNodes } from './vendor/peer-discovery/bootstrap';

export { buildSignedMessage, verifySignedPayload } from './vendor/key-manager/signed-payload';
export {
  peerIdToPublicKey,
  publicKeyToPeerId,
  verifyMessage as ed25519Verify,
  deriveKeyPair,
  signMessage,
} from './vendor/key-manager/ed25519';

export { isExactLedgerEvent } from './vendor/ledger/ledger-event-schema';

// 契約測試用：事件內簽章的 digest 與 start-grid 證明建構。
export { signingDigest } from './vendor/ledger/serialize';
export {
  buildStartGridProof,
  createGridCommitment,
  gridLockedContextDigest,
} from './vendor/matchmaking/start-grid';
