/**
 * 由衝突的檢查點、投票簽章與收到的簽章檔推算鏈重生的名單變更：組出重複簽署的證據、剩餘名單、
 * 目標名單與待簽內容，並列出還缺哪些簽章。只經呼叫端給的讀取端取資料；結果由來源檢查點證明的
 * 全驗把關，本檔不取代那一次驗證。
 */
import { bytesToHex } from '@noble/hashes/utils.js';
import type { CID, PeerId, Signature } from '@open4wd/interfaces';
import { encodeCheckpointBody } from './checkpoint-body';
import { checkpointQuorum } from './checkpoint';
import type {
  LedgerCheckpoint,
  LedgerCheckpointProposalEvent,
  LedgerCheckpointSignatureEvent,
} from './events';
import { InitialCheckpointProofRejectedError } from './initial-checkpoint-proof-rejection';
import { ledgerSigningDigest } from './ledger-signing';
import {
  assertRebirthMembership,
  rebirthMembershipDigest,
  rebirthRemainingOf,
  rebirthWithdrawalDigest,
  ruleBasedRebirthRemaining,
  verifyRebirthStatement,
  type RebirthCheckpointReference,
  type RebirthEquivocationEvidence,
  type RebirthMembership,
  type RebirthMembershipContext,
  type RebirthReleaseTrigger,
  type RebirthSignedStatement,
} from './rebirth-membership';
import {
  createRebirthMembershipRequest,
  createRebirthWithdrawalRequest,
  rebirthStatementFromFile,
  type RebirthMembershipRequest,
  type RebirthSignatureKind,
  type RebirthWithdrawalRequest,
} from './rebirth-signing';
import { cidOfBytes } from './state-codec';

/** 憑證以外、對某個檢查點本體的一份投票簽章。 */
export interface RebirthCheckpointVote extends RebirthSignedStatement {
  readonly checkpointCid: CID;
}

/** 一組衝突：接在同一個 previous 之後的兩個以上不同本體，次序不拘。 */
export interface RebirthConflict {
  readonly checkpointCids: readonly CID[];
}

/** 兩種模式共同的決定內容；簽章檔為已由 JSON 解出的值，次序不拘。 */
interface RebirthDecisionBase {
  readonly conflicts: readonly RebirthConflict[];
  /**
   * 衝突本體的投票簽章，由 {@link rebirthCheckpointVoteOf} 轉出。只用來找出憑證以外的重複簽署；
   * 簽章無效、簽署者不在任，或指向其他本體的投票不採計。
   */
  readonly votes: readonly RebirthCheckpointVote[];
  /** 退出聲明的簽章檔。 */
  readonly withdrawals: readonly unknown[];
}

/** 營運者決定的名單變更。 */
export type RebirthMembershipDecision =
  | (RebirthDecisionBase & {
      readonly mode: 'rule-based';
      /** 增員，次序不拘。 */
      readonly additions: readonly PeerId[];
      /** 背書的簽章檔。 */
      readonly endorsements: readonly unknown[];
      /** 接受的簽章檔。 */
      readonly acceptances: readonly unknown[];
    })
  | (RebirthDecisionBase & {
      readonly mode: 'release-decided';
      /** 目標名單，次序不拘。 */
      readonly targetGovernanceSigners: readonly PeerId[];
    });

/** 還缺的簽章。 */
export interface RebirthPendingSignatures {
  /** 還差幾份背書才達剩餘名單的法定數。 */
  readonly endorsementsNeeded: number;
  /** 剩餘名單中沒有交背書的成員。 */
  readonly unendorsed: readonly PeerId[];
  /** 沒有交接受簽章的增員。 */
  readonly unaccepted: readonly PeerId[];
}

/** 推算出的名單變更。 */
export interface RebirthMembershipPlan {
  /** 切點狀態的治理簽署者，字串嚴格升冪。 */
  readonly baseSigners: readonly PeerId[];
  /** 證據證明重複簽署的成員，字串嚴格升冪。 */
  readonly excluded: readonly PeerId[];
  readonly withdrawn: readonly PeerId[];
  readonly remaining: readonly PeerId[];
  /** 剩餘名單的狀況；不是 declared 時只能用 release-decided。 */
  readonly condition: RebirthReleaseTrigger;
  readonly targetGovernanceSigners: readonly PeerId[];
  readonly withdrawalRequest: RebirthWithdrawalRequest;
  /** 背書與接受的待簽檔；release-decided 或名單內容不符規則時為 null。 */
  readonly membershipRequest: RebirthMembershipRequest | null;
  /** 名單內容不符規則時的原因；相符時為 null。 */
  readonly rejection: InitialCheckpointProofRejectedError | null;
  /** 還缺的簽章；簽章收齊或名單內容不符規則時為 null。 */
  readonly pending: RebirthPendingSignatures | null;
  /** 可寫進描述的名單變更；名單內容不符規則或簽章沒有收齊時為 null。 */
  readonly membership: RebirthMembership | null;
}

/** 來源鏈的一代之後在任的簽署者。 */
export interface RebirthChainPoint {
  readonly authority: readonly PeerId[];
}

/** 組證據時的讀取端；資料讀不到時回 null，由讀取端自行記帳。 */
export interface RebirthEvidenceReader {
  checkpoint(checkpointCid: CID): Promise<LedgerCheckpoint | null>;
  /** 以 authority 驗過的憑證：它的 CID 與簽署者。 */
  certificate(
    checkpointCid: CID,
    body: LedgerCheckpoint,
    authority: readonly PeerId[],
  ): Promise<{ readonly certificateCid: CID; readonly signers: readonly PeerId[] } | null>;
  /** 本體的下一代 signer set。 */
  nextAuthority(body: LedgerCheckpoint): Promise<readonly PeerId[] | null>;
}

/** 組證據失敗的固定代碼。 */
export type RebirthConflictFailureCode =
  /** 不是兩個以上不同本體，或本體的 previous 不同。 */
  | 'conflict-invalid'
  /** 描述的跳數加上證據路徑的跳數超過上限。 */
  | 'too-many-checkpoints';

/** 給的衝突組不出重複簽署的證據。 */
export class RebirthConflictError extends Error {
  constructor(
    /** 固定代碼。 */
    readonly code: RebirthConflictFailureCode,
    message: string,
  ) {
    super(message);
    this.name = 'RebirthConflictError';
  }
}

/** 組證據的輸入。 */
export interface RebirthEvidenceInput {
  readonly sourceLedgerAddress: string;
  readonly conflicts: readonly RebirthConflict[];
  readonly votes: readonly RebirthCheckpointVote[];
  readonly baseSigners: readonly PeerId[];
  /** 創世與描述的各跳，以本體 CID 為鍵（創世為 null）。 */
  readonly points: ReadonlyMap<CID | null, RebirthChainPoint>;
  /** 全部證據路徑的跳數合計至多幾跳。 */
  readonly maxPathJumps: number;
  readonly reader: RebirthEvidenceReader;
}

const ascending = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const sortedUnique = <T extends string>(values: Iterable<T>): T[] =>
  [...new Set(values)].sort(ascending);

/**
 * 由檢查點的提案或投票事件取出投票簽章。
 *
 * @param event 提案事件（提案者的簽章算一票）或投票事件。
 * @returns 本體 CID、簽署者與簽章。
 */
export function rebirthCheckpointVoteOf(
  event:
    | Pick<LedgerCheckpointProposalEvent, 'type' | 'peerId' | 'checkpoint' | 'checkpointSignature'>
    | Pick<
        LedgerCheckpointSignatureEvent,
        'type' | 'peerId' | 'checkpointCid' | 'checkpointSignature'
      >,
): RebirthCheckpointVote {
  const signature: Signature = event.checkpointSignature;
  return {
    checkpointCid:
      event.type === 'ledger-checkpoint-proposal'
        ? cidOfBytes(encodeCheckpointBody(event.checkpoint))
        : event.checkpointCid,
    signer: event.peerId,
    sig: bytesToHex(signature),
  };
}

/** previous 之後在任的簽署者，加上由描述的某一跳走到 previous 的路徑。 */
interface ConflictOrigin {
  readonly authority: readonly PeerId[];
  readonly path: readonly RebirthCheckpointReference[];
}

/** 由 previous 沿 authority_since 回走到創世或描述的某一跳，再由舊到新逐跳驗憑證。讀不到時回 null。 */
async function originOf(
  input: RebirthEvidenceInput,
  previousCheckpointCid: CID | null,
): Promise<ConflictOrigin | null> {
  const { points, reader } = input;
  const jumps: { readonly checkpointCid: CID; readonly body: LedgerCheckpoint }[] = [];
  let cursor = previousCheckpointCid;
  let point = points.get(cursor);
  while (point === undefined) {
    if (jumps.length === input.maxPathJumps)
      throw new RebirthConflictError(
        'too-many-checkpoints',
        'rebirth evidence paths exceed the checkpoint limit',
      );
    // 創世必定在 points 內，所以沒有對應的 cursor 不是 null。
    const checkpointCid = cursor!;
    const body = await reader.checkpoint(checkpointCid);
    if (body === null) return null;
    jumps.unshift({ checkpointCid, body });
    cursor = body.authority_since;
    point = points.get(cursor);
  }
  let { authority } = point;
  const path: RebirthCheckpointReference[] = [];
  for (const { checkpointCid, body } of jumps) {
    const certificate = await reader.certificate(checkpointCid, body, authority);
    const next = await reader.nextAuthority(body);
    if (certificate === null || next === null) return null;
    path.push({ checkpointCid, certificateCid: certificate.certificateCid });
    authority = next;
  }
  return { authority, path };
}

/** 衝突的一側：憑證與對這個本體的全部有效簽章。 */
interface ConflictSide extends RebirthCheckpointReference {
  readonly certified: ReadonlySet<PeerId>;
  /** 憑證以外的有效投票，以簽署者為鍵。 */
  readonly votes: ReadonlyMap<PeerId, RebirthSignedStatement>;
}

async function sideOf(
  input: RebirthEvidenceInput,
  authority: readonly PeerId[],
  checkpointCid: CID,
  body: LedgerCheckpoint,
): Promise<ConflictSide | null> {
  const certificate = await input.reader.certificate(checkpointCid, body, authority);
  if (certificate === null) return null;
  const certified = new Set(certificate.signers);
  const digest = ledgerSigningDigest(input.sourceLedgerAddress, body);
  const votes = new Map<PeerId, RebirthSignedStatement>();
  for (const vote of input.votes) {
    const statement: RebirthSignedStatement = { signer: vote.signer, sig: vote.sig };
    if (
      vote.checkpointCid === checkpointCid &&
      !certified.has(vote.signer) &&
      verifyRebirthStatement(statement, digest)
    )
      votes.set(vote.signer, statement);
  }
  return { checkpointCid, certificateCid: certificate.certificateCid, certified, votes };
}

const signedBy = (side: ConflictSide, signer: PeerId): boolean =>
  side.certified.has(signer) || side.votes.has(signer);

/** 證據的一側：只附被指控而不在憑證內的成員的投票。 */
const evidenceSide = (
  side: ConflictSide,
  accused: readonly PeerId[],
): RebirthEquivocationEvidence['conflicting'][number] => ({
  checkpointCid: side.checkpointCid,
  certificateCid: side.certificateCid,
  supplementary: accused.flatMap((signer) => side.votes.get(signer) ?? []),
});

/**
 * 由各組衝突組出重複簽署的證據。每一組的本體兩兩比對；兩側的憑證與有效投票都有簽章、屬於基準名單，
 * 而且沒有被前面的證據涵蓋的成員，就是該份證據的被指控者；沒有這種成員的一對不產生證據。
 *
 * @param input 衝突、投票、基準名單、已驗過的各跳與讀取端。
 * @returns 各份證據；有資料讀不到時為 null。
 * @throws {RebirthConflictError} 某一組衝突不合格，或路徑跳數超過上限時。
 */
export async function assembleRebirthExclusions(
  input: RebirthEvidenceInput,
): Promise<readonly RebirthEquivocationEvidence[] | null> {
  const exclusions: RebirthEquivocationEvidence[] = [];
  const covered = new Set<PeerId>();
  let pathJumps = 0;
  let complete = true;
  for (const conflict of input.conflicts) {
    const cids = sortedUnique(conflict.checkpointCids);
    if (cids.length < 2)
      throw new RebirthConflictError(
        'conflict-invalid',
        'rebirth conflict needs at least two distinct checkpoints',
      );
    const bodies: { readonly cid: CID; readonly body: LedgerCheckpoint }[] = [];
    for (const cid of cids) {
      const body = await input.reader.checkpoint(cid);
      if (body !== null) bodies.push({ cid, body });
    }
    if (bodies.length < cids.length) {
      complete = false;
      continue;
    }
    const previousCheckpointCid = bodies[0]!.body.previous_checkpoint_cid;
    if (bodies.some(({ body }) => body.previous_checkpoint_cid !== previousCheckpointCid))
      throw new RebirthConflictError(
        'conflict-invalid',
        'rebirth conflict checkpoints do not share the previous checkpoint',
      );
    const origin = await originOf(input, previousCheckpointCid);
    if (origin === null) {
      complete = false;
      continue;
    }
    const sides: ConflictSide[] = [];
    for (const { cid, body } of bodies) {
      const side = await sideOf(input, origin.authority, cid, body);
      if (side !== null) sides.push(side);
    }
    if (sides.length < bodies.length) {
      complete = false;
      continue;
    }
    for (const [index, left] of sides.entries())
      for (const right of sides.slice(index + 1)) {
        const accused = origin.authority.filter(
          (signer) =>
            signedBy(left, signer) &&
            signedBy(right, signer) &&
            input.baseSigners.includes(signer) &&
            !covered.has(signer),
        );
        if (accused.length === 0) continue;
        pathJumps += origin.path.length;
        if (pathJumps > input.maxPathJumps)
          throw new RebirthConflictError(
            'too-many-checkpoints',
            'rebirth evidence paths exceed the checkpoint limit',
          );
        for (const signer of accused) covered.add(signer);
        exclusions.push({
          accused,
          previousCheckpointCid,
          path: origin.path,
          conflicting: [evidenceSide(left, accused), evidenceSide(right, accused)],
        });
      }
  }
  return complete ? exclusions : null;
}

/** 收一種用途的簽章檔；同一位簽署者的多份只留一份，結果依 signer 升冪。 */
function collectStatements(
  files: readonly unknown[],
  kind: RebirthSignatureKind,
  eligible: readonly PeerId[],
  digestOf: (signer: PeerId) => Uint8Array,
): RebirthSignedStatement[] {
  const statements = new Map<PeerId, RebirthSignedStatement>();
  for (const file of files) {
    const statement = rebirthStatementFromFile(file, kind, eligible, digestOf);
    statements.set(statement.signer, statement);
  }
  return [...statements.values()].sort((left, right) => ascending(left.signer, right.signer));
}

/** 規則檢查的結果；不符時交回錯誤，其餘錯誤原樣往外拋。 */
function rejectionOf(check: () => void): InitialCheckpointProofRejectedError | null {
  try {
    check();
    return null;
  } catch (error) {
    if (error instanceof InitialCheckpointProofRejectedError) return error;
    throw error;
  }
}

/**
 * 由決定、證據與簽章檔推算名單變更。名單內容不符規則與簽章沒有收齊都寫在結果裡，不拋錯。
 *
 * @param decision 營運者決定的名單變更。
 * @param exclusions 由 {@link assembleRebirthExclusions} 組出的證據。
 * @param context 所屬的重生。
 * @returns 名單、待簽檔、還缺的簽章，以及收齊時的名單變更。
 * @throws {RebirthSigningFileError} 某一份簽章檔不合格、簽的是另一份內容，或簽署者不能簽這個用途時。
 */
export function planRebirthMembership(
  decision: RebirthMembershipDecision,
  exclusions: readonly RebirthEquivocationEvidence[],
  context: Omit<RebirthMembershipContext, 'targetGovernanceSigners'>,
): RebirthMembershipPlan {
  const { baseSigners } = context;
  const excluded = sortedUnique(exclusions.flatMap(({ accused }) => accused));
  const withdrawals = collectStatements(
    decision.withdrawals,
    'withdrawal',
    baseSigners.filter((signer) => !excluded.includes(signer)),
    (signer) => rebirthWithdrawalDigest(context, signer),
  );
  const withdrawn = withdrawals.map(({ signer }) => signer);
  const { signers: remaining, condition } = rebirthRemainingOf(baseSigners, [
    ...excluded,
    ...withdrawn,
  ]);
  const shared = {
    baseSigners,
    excluded,
    withdrawn,
    remaining,
    condition,
    withdrawalRequest: createRebirthWithdrawalRequest(context),
  };

  if (decision.mode === 'release-decided') {
    const targetGovernanceSigners = sortedUnique(decision.targetGovernanceSigners);
    const membership: RebirthMembership = {
      mode: 'release-decided',
      exclusions,
      withdrawals,
      trigger: condition,
    };
    const rejection = rejectionOf(() =>
      assertRebirthMembership(membership, new Set(excluded), {
        ...context,
        targetGovernanceSigners,
      }),
    );
    return {
      ...shared,
      targetGovernanceSigners,
      membershipRequest: null,
      rejection,
      pending: null,
      membership: rejection === null ? membership : null,
    };
  }

  const additions = sortedUnique(decision.additions);
  const targetGovernanceSigners = sortedUnique([...remaining, ...additions]);
  const fullContext: RebirthMembershipContext = { ...context, targetGovernanceSigners };
  const change = { excluded, withdrawn, additions };
  const rejection = rejectionOf(() => ruleBasedRebirthRemaining(fullContext, change));
  if (rejection !== null)
    return {
      ...shared,
      targetGovernanceSigners,
      membershipRequest: null,
      rejection,
      pending: null,
      membership: null,
    };
  const digest = rebirthMembershipDigest(fullContext, change);
  const endorsements = collectStatements(
    decision.endorsements,
    'endorsement',
    remaining,
    () => digest,
  );
  const acceptances = collectStatements(
    decision.acceptances,
    'acceptance',
    additions,
    () => digest,
  );
  const missingFrom = (
    signers: readonly PeerId[],
    statements: readonly RebirthSignedStatement[],
  ): PeerId[] => signers.filter((peer) => !statements.some(({ signer }) => signer === peer));
  const unaccepted = missingFrom(additions, acceptances);
  const endorsementsNeeded = Math.max(0, checkpointQuorum(remaining.length) - endorsements.length);
  const complete = endorsementsNeeded === 0 && unaccepted.length === 0;
  return {
    ...shared,
    targetGovernanceSigners,
    membershipRequest: createRebirthMembershipRequest(fullContext, change),
    rejection: null,
    pending: complete
      ? null
      : { endorsementsNeeded, unendorsed: missingFrom(remaining, endorsements), unaccepted },
    membership: complete
      ? { mode: 'rule-based', exclusions, withdrawals, additions, endorsements, acceptances }
      : null,
  };
}
