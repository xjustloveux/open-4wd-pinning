/**
 * 檢查點多簽協定的純函式：輪次起點與輪次、各輪指定提案者、觸發條件、
 * 投票卡死判定、投票對象選擇、人工釋放鎖定的確認字串。
 * 全部不讀牆鐘、不做 I/O；同一輸入在任何節點得到同一輸出。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import { Protocol } from '@open4wd/system-constants';
import type { CID, PeerId, Timestamp } from '@open4wd/interfaces';
import { chainIdFromLedgerAddress } from './chain-identity';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const PROPOSER_DOMAIN = 'open4wd-checkpoint-proposer-v1';

/** 計算輪次起點所需的輸入。 */
export interface CheckpointRoundAnchorInput {
  /** 目前最新已採納檢查點；null 代表尚無檢查點（創世）。 */
  readonly previousCheckpoint: { readonly timestamp: Timestamp } | null;
  /** 目前 authority 狀態的 derivedAt，只在 previousCheckpoint 為 null 時使用。 */
  readonly authorityDerivedAt: Timestamp;
}

/** 輪次起點：有前一檢查點時取其 timestamp，否則取 authority 狀態的 derivedAt。 */
export function checkpointRoundAnchor(input: CheckpointRoundAnchorInput): Timestamp {
  return input.previousCheckpoint === null
    ? input.authorityDerivedAt
    : input.previousCheckpoint.timestamp;
}

/**
 * 時間 t 所在的輪次：floor((t − anchor) / CHECKPOINT_ROUND_TIMEOUT_MS)。
 * t 早於 anchor 或任一輸入不是安全整數時回傳 null（無效）。
 */
export function checkpointRoundOf(t: Timestamp, anchor: Timestamp): number | null {
  if (!Number.isSafeInteger(t) || !Number.isSafeInteger(anchor) || t < anchor) return null;
  return Math.floor((t - anchor) / Protocol.ledger.CHECKPOINT_ROUND_TIMEOUT_MS);
}

/** 決定指定提案者所需的輸入。 */
export interface DesignatedCheckpointProposerInput {
  /** canonical `/orbitdb/<CID>` 帳本位址，由此推出 chainId。 */
  readonly ledgerAddress: string;
  /** 前一檢查點本體 CID；創世為 null。 */
  readonly previousCheckpointCid: CID | null;
  /** 前代 signer set；函式內依 signer set 塊的 canonical 序（字串升冪）排序並去重。 */
  readonly signers: Iterable<PeerId>;
  /** 非負整數輪次。 */
  readonly round: number;
}

/**
 * 指定提案者：H 為 sha256(dag-cbor({ domain, chainId, previous })) 前 8 bytes 的大端 uint64，
 * 回傳 canonical 序的 signers[(H + round) mod N]。
 * 空 signer set 或輪次不是非負安全整數時拋 RangeError；帳本位址無效時拋 TypeError。
 */
export function designatedCheckpointProposer(input: DesignatedCheckpointProposerInput): PeerId {
  if (!Number.isSafeInteger(input.round) || input.round < 0)
    throw new RangeError('checkpoint round must be a non-negative safe integer');
  const chainId = chainIdFromLedgerAddress(input.ledgerAddress);
  const ordered = [...new Set(input.signers)].sort();
  if (ordered.length === 0) throw new RangeError('checkpoint signer set is empty');
  const digest = sha256(
    dagCbor.encode({
      domain: PROPOSER_DOMAIN,
      chainId,
      previous: input.previousCheckpointCid,
    }),
  );
  let seed = 0n;
  for (const byte of digest.subarray(0, 8)) seed = (seed << 8n) | BigInt(byte);
  const index = Number((seed + BigInt(input.round)) % BigInt(ordered.length));
  return ordered[index]!;
}

/** 觸發條件的成立原因。 */
export type CheckpointTriggerReason = 'genesis' | 'interval' | 'entry-count' | 'entry-bytes';

/** 判定觸發條件所需的輸入。 */
export interface CheckpointTriggerInput {
  /** 前一檢查點 timestamp；創世為 null。 */
  readonly previousTimestamp: Timestamp | null;
  /** 本體 timestamp。 */
  readonly timestamp: Timestamp;
  /** 前一檢查點 heads 之後到本體 heads 的條目數（含無法解碼與控制事件）。 */
  readonly entryCount: number;
  /** 同一範圍各條目編碼後的位元組數合計；由條目 CID 決定。 */
  readonly entryBytes: number;
}

/**
 * 觸發條件：previous 為 null 時為 genesis；距前一檢查點 ≥ LEDGER_CHECKPOINT_INTERVAL_HOURS
 * 為 interval；距前一檢查點 ≥ LEDGER_CHECKPOINT_MIN_INTERVAL_MINUTES 時，條目數
 * ≥ LEDGER_CHECKPOINT_EARLY_ENTRY_COUNT 為 entry-count，條目數未達而位元組數
 * ≥ LEDGER_CHECKPOINT_EARLY_BYTE_COUNT 為 entry-bytes；其餘（含輸入無效）回傳 null。
 */
export function checkpointTriggerSatisfied(
  input: CheckpointTriggerInput,
): CheckpointTriggerReason | null {
  if (!Number.isSafeInteger(input.timestamp)) return null;
  if (input.previousTimestamp === null) return 'genesis';
  if (!Number.isSafeInteger(input.entryCount) || input.entryCount < 0) return null;
  if (!Number.isSafeInteger(input.entryBytes) || input.entryBytes < 0) return null;
  const elapsed = input.timestamp - input.previousTimestamp;
  if (!Number.isSafeInteger(elapsed) || elapsed < 0) return null;
  if (elapsed >= Protocol.ledger.LEDGER_CHECKPOINT_INTERVAL_HOURS * HOUR_MS) return 'interval';
  if (elapsed < Protocol.ledger.LEDGER_CHECKPOINT_MIN_INTERVAL_MINUTES * MINUTE_MS) return null;
  if (input.entryCount >= Protocol.ledger.LEDGER_CHECKPOINT_EARLY_ENTRY_COUNT) return 'entry-count';
  if (input.entryBytes >= Protocol.ledger.LEDGER_CHECKPOINT_EARLY_BYTE_COUNT) return 'entry-bytes';
  return null;
}

/** 一個本體與其目前票數，供投票對象選擇使用。 */
export interface CheckpointVoteTally {
  readonly checkpointCid: CID;
  readonly votes: number;
}

/**
 * 投票對象：得票最多者，同票取本體 CID 字串較小者；`exclude` 指定的本體不列入。
 * 沒有可選本體時回傳 null。
 */
export function selectCheckpointVoteTarget(
  candidates: readonly CheckpointVoteTally[],
  options: { readonly exclude?: CID } = {},
): CID | null {
  let best: CheckpointVoteTally | null = null;
  for (const candidate of candidates) {
    if (candidate.checkpointCid === options.exclude) continue;
    if (
      best === null ||
      candidate.votes > best.votes ||
      (candidate.votes === best.votes && candidate.checkpointCid < best.checkpointCid)
    )
      best = candidate;
  }
  return best?.checkpointCid ?? null;
}

/** 一筆投票紀錄（提案者簽章也算一票），依帳本 fold 順序排列。 */
export interface CheckpointVoteRecord {
  readonly checkpointCid: CID;
  readonly signer: PeerId;
  /** 投票事件的 timestamp。 */
  readonly at: Timestamp;
}

/** 判定投票狀態所需的輸入。 */
export interface CheckpointVotingInput {
  /** 各本體目前已收到的投票者；非 signers 成員會被忽略。 */
  readonly votesByCandidate: ReadonlyMap<CID, ReadonlySet<PeerId>>;
  /** 前代 signer set。 */
  readonly signers: ReadonlySet<PeerId>;
  /** 法定票數 Q。 */
  readonly quorum: number;
  /**
   * 依 fold 順序排列的投票紀錄；重播結果（限 signers 成員）必須與 votesByCandidate 相同，
   * 否則拋 RangeError。
   */
  readonly voteTimes: readonly CheckpointVoteRecord[];
}

/** 投票狀態。 */
export interface CheckpointVotingStatus {
  /** 已達 Q 的本體（多個時依投票對象規則取一個）；沒有則為 null。 */
  readonly finalizable: CID | null;
  /** 依投票對象規則選出的領先本體；沒有本體時為 null。 */
  readonly leading: CID | null;
  /** 無本體達 Q，且 max(votes) + 尚未投票的 signer 數 < Q。 */
  readonly stalled: boolean;
  /** 卡死時為使條件最近一次成立的那筆投票的 at；未卡死為 null。 */
  readonly stallSince: Timestamp | null;
}

interface VotingSnapshot {
  readonly finalizable: CID | null;
  readonly leading: CID | null;
  readonly stalled: boolean;
}

function snapshotVoting(
  votes: ReadonlyMap<CID, ReadonlySet<PeerId>>,
  signers: ReadonlySet<PeerId>,
  quorum: number,
): VotingSnapshot {
  const tallies: CheckpointVoteTally[] = [];
  const voted = new Set<PeerId>();
  for (const [checkpointCid, voters] of votes) {
    let count = 0;
    for (const voter of voters) {
      if (!signers.has(voter)) continue;
      count++;
      voted.add(voter);
    }
    if (count > 0) tallies.push({ checkpointCid, votes: count });
  }
  const leading = selectCheckpointVoteTarget(tallies);
  const finalizable = selectCheckpointVoteTarget(tallies.filter(({ votes }) => votes >= quorum));
  const maxVotes = tallies.reduce((max, { votes }) => Math.max(max, votes), 0);
  const unvoted = signers.size - voted.size;
  return {
    finalizable,
    leading,
    stalled: finalizable === null && maxVotes + unvoted < quorum,
  };
}

function sameMemberVotes(
  left: ReadonlyMap<CID, ReadonlySet<PeerId>>,
  right: ReadonlyMap<CID, ReadonlySet<PeerId>>,
  signers: ReadonlySet<PeerId>,
): boolean {
  const members = (votes: ReadonlyMap<CID, ReadonlySet<PeerId>>) => {
    const out = new Set<string>();
    for (const [checkpointCid, voters] of votes)
      for (const voter of voters) if (signers.has(voter)) out.add(`${checkpointCid}\0${voter}`);
    return out;
  };
  const a = members(left);
  const b = members(right);
  return a.size === b.size && [...a].every((key) => b.has(key));
}

/**
 * 投票狀態判定。以 votesByCandidate 決定目前狀態；stallSince 由 voteTimes 依序重播，
 * 取卡死條件由不成立轉為成立、且之後持續成立的那筆投票的 at。
 * quorum 不是正安全整數時拋 RangeError。
 */
export function evaluateCheckpointVoting(input: CheckpointVotingInput): CheckpointVotingStatus {
  if (!Number.isSafeInteger(input.quorum) || input.quorum < 1)
    throw new RangeError('checkpoint quorum must be a positive safe integer');
  const replay = new Map<CID, Set<PeerId>>();
  let stallSince: Timestamp | null = null;
  for (const record of input.voteTimes) {
    if (!input.signers.has(record.signer)) continue;
    const voters = replay.get(record.checkpointCid) ?? new Set<PeerId>();
    if (voters.has(record.signer)) continue;
    voters.add(record.signer);
    replay.set(record.checkpointCid, voters);
    const stalled = snapshotVoting(replay, input.signers, input.quorum).stalled;
    if (!stalled) stallSince = null;
    else if (stallSince === null) stallSince = record.at;
  }
  if (!sameMemberVotes(replay, input.votesByCandidate, input.signers))
    throw new RangeError('checkpoint vote records do not match candidate votes');
  const current = snapshotVoting(input.votesByCandidate, input.signers, input.quorum);
  return {
    finalizable: current.finalizable,
    leading: current.leading,
    stalled: current.stalled,
    stallSince: current.stalled ? stallSince : null,
  };
}

/** 卡死是否已持續 CHECKPOINT_LOCK_RELEASE_MIN_STALL_HOURS 以上；未卡死（null）一律為 false。 */
export function checkpointLockReleaseStallElapsed(input: {
  readonly stallSince: Timestamp | null;
  readonly now: Timestamp;
}): boolean {
  if (input.stallSince === null) return false;
  return (
    input.now - input.stallSince >=
    Protocol.ledger.CHECKPOINT_LOCK_RELEASE_MIN_STALL_HOURS * HOUR_MS
  );
}

/** 人工釋放鎖定的對象。 */
export interface CheckpointLockReleaseRequest {
  /** 鎖定所屬的前一檢查點；創世為 null。 */
  readonly previousCheckpointCid: CID | null;
  /** 目前鎖定的本體。 */
  readonly fromCheckpointCid: CID;
  /** 釋放後改投的本體。 */
  readonly toCheckpointCid: CID;
}

/** 人工釋放鎖定時操作者必須逐字輸入的確認字串。 */
export function checkpointLockReleaseConfirmation(request: CheckpointLockReleaseRequest): string {
  return `release-checkpoint-lock ${request.previousCheckpointCid ?? 'genesis'} ${request.fromCheckpointCid} -> ${request.toCheckpointCid}`;
}
