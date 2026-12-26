/**
 * 檢查點待定稿索引：以最新已採納檢查點 CID 為錨（null 為創世），從帳本中的提案事件與投票事件
 * 推出每個本體的票。保留 previous 等於錨、由該輪指定提案者提出、簽章有效的全部提案；投票只收
 * 前代 signer set 成員對已保留本體的有效簽章。候選本體是保留提案的子集：每位提案者 canonical
 * 順序最前的本體，加上其他簽署者以其在此錨 canonical 順序第一張票投給的本體（升格）。每位簽署者
 * 只有一張第一票，而此錨的第一張有效票必為提案，所以候選數不超過 2N−1（N 為 signer set 大小）。
 * 套用規則全部確定性、不讀牆鐘：同一組條目依 canonical 順序套用，任何節點得到同一索引。索引是
 * 執行期資料，不進 DerivedState。
 * 本檔也定義檢查點 API 的結果型別與 CheckpointProtocolError。
 */
import type { CID, LedgerEvent, PeerId, Signature, Timestamp } from '@open4wd/interfaces';
import { peerIdToPublicKey, verifyMessage } from '../key-manager/ed25519';
import {
  LEDGER_CHECKPOINT_MAX_SIGNER_SET,
  canFinalizeSignerSet,
  checkpointQuorum,
} from './checkpoint';
import { checkpointBodyCid } from './checkpoint-body';
import {
  checkpointRoundOf,
  designatedCheckpointProposer,
  evaluateCheckpointVoting,
  selectCheckpointVoteTarget,
  type CheckpointTriggerReason,
  type CheckpointVoteRecord,
  type CheckpointVotingStatus,
} from './checkpoint-protocol';
import type { CheckpointVoteLock } from './checkpoint-vote-lock-store';
import type {
  LedgerCheckpoint,
  LedgerCheckpointProposalEvent,
  LedgerCheckpointSignatureEvent,
} from './events';
import { isExactLedgerEvent } from './ledger-event-schema';
import { ledgerSigningDigest } from './ledger-signing';
import { canonicalLedgerEntryOrder, type LogEntry } from './orbit-log';
import { verifyEventSignature } from './receive-validation';
import { cidOfBytes, encodeSignerSet } from './state-codec';

/** 三種檢查點控制事件：不進業務 fold、不推進共識時鐘、不通知業務訂閱者。 */
export const CHECKPOINT_CONTROL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'ledger-checkpoint-certificate',
  'ledger-checkpoint-proposal',
  'ledger-checkpoint-signature',
]);

/** 一票：投票者對本體的簽章、承載它的條目與該事件的 timestamp。 */
export interface CheckpointVote {
  readonly signature: Signature;
  readonly entryHash: string;
  readonly at: Timestamp;
}

/** 一個保留的提案本體（候選或尚未升格）；提案者的簽章算一票。 */
export interface CheckpointCandidate {
  readonly checkpointCid: CID;
  readonly checkpoint: LedgerCheckpoint;
  /** 首次收錄此本體的提案事件（可原樣轉送）。 */
  readonly proposal: LedgerCheckpointProposalEvent;
  readonly proposalEntryHash: string;
  readonly proposedAt: Timestamp;
  /** 投票者 → 票；Map 插入序即 fold 序。 */
  readonly votes: Map<PeerId, CheckpointVote>;
}

/** 一個錨的待定稿索引。 */
export interface CheckpointVotingIndex {
  readonly ledgerAddress: string;
  /** 最新已採納檢查點 CID；創世為 null。 */
  readonly anchor: CID | null;
  /** 輪次起點（checkpointRoundAnchor）。 */
  readonly roundAnchor: Timestamp;
  /** 前代 signer set，canonical 序（字串升冪、不重複）。 */
  readonly signers: readonly PeerId[];
  readonly signerSet: ReadonlySet<PeerId>;
  /** signer set 塊 CID；集合大小不合法（不是 1 也不在 3..64）時為 null，此時不收錄任何提案。 */
  readonly signerSetCid: CID | null;
  readonly quorum: number;
  /** 由錨推出的 authority_since；提案本體的值與它不同時不收錄。 */
  readonly authoritySince: CID | null;
  /** 本體 CID → 保留的提案（含尚未升格者）與其全部的票；Map 插入序即 fold 首見序。 */
  readonly proposals: Map<CID, CheckpointCandidate>;
  /**
   * 候選本體（proposals 的子集，與 proposals 共用物件）；Map 插入序即成為候選的 fold 序。
   * 覆核順序、投票對象、可定稿、卡死與對外檢視只看候選。
   */
  readonly candidates: Map<CID, CheckpointCandidate>;
  /** 提案者 → 其 canonical 順序最前的本體 CID。 */
  readonly firstProposalBySigner: Map<PeerId, CID>;
  /**
   * 投票者 → 其簽過的本體 CID（fold 序，含提案者自己的提案與投給非候選本體的票）；第一個元素
   * 即該簽署者在此錨的第一張票，長度大於 1 即重複簽署證據。
   */
  readonly votesBySigner: Map<PeerId, CID[]>;
  /** 依 fold 序的投票紀錄（含投給非候選本體者），卡死起點重播時只取候選本體的紀錄。 */
  readonly voteRecords: CheckpointVoteRecord[];
}

/** 建立空索引所需的錨定資訊。 */
export interface CheckpointVotingIndexInit {
  readonly ledgerAddress: string;
  readonly anchor: CID | null;
  readonly roundAnchor: Timestamp;
  readonly signers: Iterable<PeerId>;
  /** 由錨推出的 authority_since（checkpoint-body 的 authoritySinceAfter）。 */
  readonly authoritySince: CID | null;
}

/** 單簽事件的 base 簽章驗證；省略時以 verifyEventSignature 對帳本位址驗。 */
export type CheckpointBaseSignatureVerifier = (event: LedgerEvent) => boolean;

/** 建立某個錨的空索引。 */
export function createCheckpointVotingIndex(
  init: CheckpointVotingIndexInit,
): CheckpointVotingIndex {
  const signers = [...new Set(init.signers)].sort();
  const signerSet = new Set(signers);
  const valid =
    canFinalizeSignerSet(signers.length) && signers.length <= LEDGER_CHECKPOINT_MAX_SIGNER_SET;
  return {
    ledgerAddress: init.ledgerAddress,
    anchor: init.anchor,
    roundAnchor: init.roundAnchor,
    signers,
    signerSet,
    signerSetCid: valid ? cidOfBytes(encodeSignerSet(signerSet)) : null,
    quorum: checkpointQuorum(signers.length),
    authoritySince: init.authoritySince,
    proposals: new Map(),
    candidates: new Map(),
    firstProposalBySigner: new Map(),
    votesBySigner: new Map(),
    voteRecords: [],
  };
}

function verifyCheckpointSignature(
  ledgerAddress: string,
  signer: PeerId,
  checkpoint: LedgerCheckpoint,
  signature: Signature,
): boolean {
  const publicKey = peerIdToPublicKey(signer);
  if (publicKey === null) return false;
  try {
    return verifyMessage(publicKey, ledgerSigningDigest(ledgerAddress, checkpoint), signature);
  } catch {
    return false;
  }
}

function recordVote(
  index: CheckpointVotingIndex,
  candidate: CheckpointCandidate,
  signer: PeerId,
  vote: CheckpointVote,
): void {
  candidate.votes.set(signer, vote);
  const voted = index.votesBySigner.get(signer) ?? [];
  if (!voted.includes(candidate.checkpointCid)) voted.push(candidate.checkpointCid);
  index.votesBySigner.set(signer, voted);
  index.voteRecords.push({ checkpointCid: candidate.checkpointCid, signer, at: vote.at });
}

function applyProposal(
  index: CheckpointVotingIndex,
  event: LedgerCheckpointProposalEvent,
  entryHash: string,
): boolean {
  const checkpoint = event.checkpoint;
  if (
    index.signerSetCid === null ||
    event.peerId !== checkpoint.proposer ||
    !index.signerSet.has(checkpoint.proposer) ||
    checkpoint.previous_checkpoint_cid !== index.anchor ||
    checkpoint.signer_set_cid !== index.signerSetCid ||
    checkpoint.signer_set_size !== index.signers.length ||
    checkpoint.quorum !== index.quorum ||
    checkpoint.authority_since !== index.authoritySince
  )
    return false;
  const round = checkpointRoundOf(checkpoint.timestamp, index.roundAnchor);
  if (
    round === null ||
    round !== checkpoint.round ||
    designatedCheckpointProposer({
      ledgerAddress: index.ledgerAddress,
      previousCheckpointCid: index.anchor,
      signers: index.signers,
      round,
    }) !== checkpoint.proposer
  )
    return false;
  if (
    !verifyCheckpointSignature(
      index.ledgerAddress,
      checkpoint.proposer,
      checkpoint,
      event.checkpointSignature,
    )
  )
    return false;
  let checkpointCid: CID;
  try {
    checkpointCid = checkpointBodyCid(checkpoint);
  } catch {
    return false;
  }
  const vote: CheckpointVote = {
    signature: event.checkpointSignature,
    entryHash,
    at: event.timestamp,
  };
  // 同一本體已保留時提案者的票必已在其中（本體 CID 決定 proposer），再次提案冪等。
  if (index.proposals.has(checkpointCid)) return false;
  const candidate: CheckpointCandidate = {
    checkpointCid,
    checkpoint,
    proposal: event,
    proposalEntryHash: entryHash,
    proposedAt: event.timestamp,
    votes: new Map(),
  };
  index.proposals.set(checkpointCid, candidate);
  // 提案者 canonical 順序最前的本體是候選；之後的本體保留但不是候選，提案者的第二份簽章記為
  // 重複簽署證據。提案者自己的票只綁在第一個本體，不使其他本體升格。
  if (!index.firstProposalBySigner.has(checkpoint.proposer)) {
    index.firstProposalBySigner.set(checkpoint.proposer, checkpointCid);
    index.candidates.set(checkpointCid, candidate);
  }
  recordVote(index, candidate, checkpoint.proposer, vote);
  return true;
}

function applySignature(
  index: CheckpointVotingIndex,
  event: LedgerCheckpointSignatureEvent,
  entryHash: string,
): boolean {
  if (!index.signerSet.has(event.peerId)) return false;
  const candidate = index.proposals.get(event.checkpointCid);
  if (candidate === undefined || candidate.votes.has(event.peerId)) return false;
  if (
    !verifyCheckpointSignature(
      index.ledgerAddress,
      event.peerId,
      candidate.checkpoint,
      event.checkpointSignature,
    )
  )
    return false;
  // 升格：簽署者在此錨的第一張票投給非候選本體時，該本體成為候選，之前已收的票一併計入。
  // 提案者的票已在自己的本體中（上方的重複票檢查），所以這裡的投票者必為其他簽署者。
  if (!index.votesBySigner.has(event.peerId))
    index.candidates.set(candidate.checkpointCid, candidate);
  recordVote(index, candidate, event.peerId, {
    signature: event.checkpointSignature,
    entryHash,
    at: event.timestamp,
  });
  return true;
}

/**
 * 套用一筆事件到索引（原地更新），回傳索引是否改變。不是提案或投票事件、schema 不符、
 * base 單簽無效或不符收錄條件時不改變。呼叫端必須依 canonical 順序套用。
 */
export function applyCheckpointVotingEvent(
  index: CheckpointVotingIndex,
  event: LedgerEvent,
  entryHash: string,
  verifyBaseSignature: CheckpointBaseSignatureVerifier = (candidate) =>
    verifyEventSignature(candidate, index.ledgerAddress),
): boolean {
  if (event.type !== 'ledger-checkpoint-proposal' && event.type !== 'ledger-checkpoint-signature')
    return false;
  if (!isExactLedgerEvent(event) || !verifyBaseSignature(event)) return false;
  return event.type === 'ledger-checkpoint-proposal'
    ? applyProposal(index, event as unknown as LedgerCheckpointProposalEvent, entryHash)
    : applySignature(index, event as unknown as LedgerCheckpointSignatureEvent, entryHash);
}

/** 一筆已解碼的條目。 */
export interface CheckpointVotingEntry {
  readonly entry: LogEntry;
  readonly event: LedgerEvent;
}

/** 由錨定資訊與條目建立索引：條目先依 canonical 順序排列再逐筆套用，與到達順序無關。 */
export function buildCheckpointVotingIndex(
  init: CheckpointVotingIndexInit,
  entries: readonly CheckpointVotingEntry[],
  verifyBaseSignature?: CheckpointBaseSignatureVerifier,
): CheckpointVotingIndex {
  const index = createCheckpointVotingIndex(init);
  const ordered = [...entries].sort((left, right) =>
    canonicalLedgerEntryOrder(left.entry, right.entry),
  );
  for (const { entry, event } of ordered)
    applyCheckpointVotingEvent(index, event, entry.hash, verifyBaseSignature);
  return index;
}

/** 本體目前的票數（只計 signer set 成員）。 */
function memberVoteCount(index: CheckpointVotingIndex, candidate: CheckpointCandidate): number {
  let count = 0;
  for (const signer of candidate.votes.keys()) if (index.signerSet.has(signer)) count++;
  return count;
}

/** 各候選本體的票數，依票數降序、同票本體 CID 升序。 */
export function checkpointCandidateTallies(
  index: CheckpointVotingIndex,
): { checkpointCid: CID; votes: number }[] {
  return [...index.candidates.values()]
    .map((candidate) => ({
      checkpointCid: candidate.checkpointCid,
      votes: memberVoteCount(index, candidate),
    }))
    .sort((left, right) =>
      right.votes !== left.votes
        ? right.votes - left.votes
        : left.checkpointCid < right.checkpointCid
          ? -1
          : left.checkpointCid > right.checkpointCid
            ? 1
            : 0,
    );
}

/** 候選本體的投票狀態（可定稿本體、領先本體、卡死與卡死起點）；非候選本體的票不計。 */
export function checkpointVotingStatus(index: CheckpointVotingIndex): CheckpointVotingStatus {
  const votesByCandidate = new Map<CID, ReadonlySet<PeerId>>();
  for (const candidate of index.candidates.values())
    votesByCandidate.set(candidate.checkpointCid, new Set(candidate.votes.keys()));
  return evaluateCheckpointVoting({
    votesByCandidate,
    signers: index.signerSet,
    quorum: Math.max(index.quorum, 1),
    voteTimes: index.voteRecords.filter((record) => index.candidates.has(record.checkpointCid)),
  });
}

/** 全網一致的投票對象：得票最多的候選本體（同票取 CID 較小者）。沒有候選時為 null。 */
export function checkpointVoteTarget(index: CheckpointVotingIndex): CID | null {
  return selectCheckpointVoteTarget(checkpointCandidateTallies(index));
}

/** 對同一錨投過兩個以上本體（含非候選本體）的 signer（canonical 序）。 */
export function checkpointEquivocators(index: CheckpointVotingIndex): PeerId[] {
  return [...index.votesBySigner]
    .filter(([, voted]) => voted.length > 1)
    .map(([signer]) => signer)
    .sort();
}

// ── API 結果型別與錯誤 ──

/** 檢查點協定錯誤的分類。 */
export type CheckpointProtocolErrorCode =
  | 'reconciliation-pending'
  | 'conflict'
  | 'ingest-failure'
  | 'lock-store-unavailable'
  | 'state-unavailable'
  | 'not-signer'
  | 'not-designated'
  | 'trigger-not-met'
  | 'invalid-checkpoint'
  | 'locked'
  | 'self-equivocation'
  | 'unknown-checkpoint'
  | 'stale-previous'
  | 'below-quorum'
  | 'recompute-mismatch'
  | 'not-stalled'
  | 'stall-too-short'
  | 'release-not-allowed'
  | 'confirmation-mismatch';

/** 檢查點 API 回報的協定錯誤；code 供簽署工具分支處理。 */
export class CheckpointProtocolError extends Error {
  constructor(
    readonly code: CheckpointProtocolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CheckpointProtocolError';
  }
}

/** proposeCheckpoint 的結果。 */
export interface CheckpointProposeOutcome {
  /** 新提出（proposed）或表內既有（existing：已鎖定時為得票最多者，否則為所投本體）的本體 CID。 */
  readonly checkpointCid: CID;
  readonly kind: 'proposed' | 'existing';
  /** 本次呼叫是否寫入了本節點的一票（提案或投票事件）。 */
  readonly voted: boolean;
  /** quorum 為 1 時本次直接定稿的檢查點 CID；其餘為 null。 */
  readonly finalizedCid: CID | null;
}

/** signCheckpoint 的結果。 */
export interface CheckpointSignOutcome {
  readonly checkpointCid: CID;
  readonly kind: 'signed' | 'already-signed';
}

/** 待定稿本體的一票（對外檢視）。 */
export interface PendingCheckpointVote {
  readonly signer: PeerId;
  readonly signature: Signature;
  readonly entryHash: string;
  readonly at: Timestamp;
}

/** 待定稿本體（對外檢視）。 */
export interface PendingCheckpointCandidate {
  readonly checkpointCid: CID;
  readonly checkpoint: LedgerCheckpoint;
  readonly proposal: LedgerCheckpointProposalEvent;
  readonly proposalEntryHash: string;
  readonly proposedAt: Timestamp;
  /** 依 signer 升冪。 */
  readonly votes: readonly PendingCheckpointVote[];
}

/** getPendingCheckpoints 的結果。 */
export interface PendingCheckpointView {
  readonly previousCheckpointCid: CID | null;
  /** canonical 序。 */
  readonly signerSet: readonly PeerId[];
  readonly quorum: number;
  /** 候選本體（不含尚未升格的提案），票數降序、同票本體 CID 升序。 */
  readonly candidates: readonly PendingCheckpointCandidate[];
  readonly finalizable: CID | null;
  /** 本節點對此錨的本機鎖定紀錄；沒有或未提供鎖定紀錄時為 null。 */
  readonly myLock: CheckpointVoteLock | null;
  /** 對此錨投過兩個以上本體的 signer。 */
  readonly equivocators: readonly PeerId[];
  /** 本節點在索引中對此錨投過兩個以上未釋放的本體。 */
  readonly selfEquivocation: boolean;
  readonly stall: { readonly stalled: boolean; readonly since: Timestamp | null };
}

/** getCheckpointRound 的結果。 */
export interface CheckpointRoundInfo {
  readonly previousCheckpointCid: CID | null;
  /** 目前輪次；本機時鐘早於輪次起點時為 null。 */
  readonly round: number | null;
  /** 目前輪次的指定提案者；round 為 null 時為 null。 */
  readonly proposer: PeerId | null;
  readonly roundStartsAt: Timestamp | null;
  readonly roundEndsAt: Timestamp | null;
  readonly trigger: {
    readonly satisfied: boolean;
    readonly reason: CheckpointTriggerReason | null;
    readonly entryCount: number;
    readonly entryBytes: number;
  };
}

/** releaseCheckpointVoteLock 的請求。 */
export interface CheckpointVoteLockReleaseInput {
  readonly previousCheckpointCid: CID | null;
  readonly fromCheckpointCid: CID;
  readonly toCheckpointCid: CID;
  /** 必須逐字等於 checkpointLockReleaseConfirmation 的輸出。 */
  readonly confirmation: string;
}

/** 待定稿索引改變的通知內容。 */
export interface CheckpointVotingChange {
  readonly previousCheckpointCid: CID | null;
  /** 保留、收票或升格的本體；索引整體重建時為 null。 */
  readonly checkpointCid: CID | null;
}

/** 索引的對外檢視（myLock 與 selfEquivocation 由呼叫端提供）。 */
export function pendingCheckpointView(
  index: CheckpointVotingIndex,
  mine: { readonly myLock: CheckpointVoteLock | null; readonly selfEquivocation: boolean },
): PendingCheckpointView {
  const status = checkpointVotingStatus(index);
  const candidates = checkpointCandidateTallies(index).map(({ checkpointCid }) => {
    const candidate = index.candidates.get(checkpointCid)!;
    return {
      checkpointCid,
      checkpoint: candidate.checkpoint,
      proposal: candidate.proposal,
      proposalEntryHash: candidate.proposalEntryHash,
      proposedAt: candidate.proposedAt,
      votes: [...candidate.votes]
        .map(([signer, vote]) => ({ signer, ...vote }))
        .sort((left, right) => (left.signer < right.signer ? -1 : 1)),
    };
  });
  return {
    previousCheckpointCid: index.anchor,
    signerSet: index.signers,
    quorum: index.quorum,
    candidates,
    finalizable: status.finalizable,
    myLock: mine.myLock,
    equivocators: checkpointEquivocators(index),
    selfEquivocation: mine.selfEquivocation,
    stall: { stalled: status.stalled, since: status.stallSince },
  };
}
