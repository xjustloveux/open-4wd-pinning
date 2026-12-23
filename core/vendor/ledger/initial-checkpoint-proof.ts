/**
 * 來源檢查點證明：鏈重生的新鏈以來源鏈的一個檢查點（切點）為起算點，描述列出來源、切點、
 * 名單變更與目標，驗證端逐塊驗過之後得到新鏈的起始狀態。
 *
 * 驗證分兩段：{@link parseInitialCheckpointProof} 只看描述（形狀、commitment、來源位址與世代），
 * {@link verifyInitialCheckpointProof} 另取區塊，驗簽章鏈、切點狀態、名單變更與起始狀態。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import type { CID, PeerId, Timestamp } from '@open4wd/interfaces';
import { lowercaseHex } from '../encoding/bytes';
import { hasExactCanonicalKeys } from '../encoding/canonical-object';
import { chainIdFromLedgerAddress, type ChainId } from './chain-identity';
import { LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES } from './checkpoint';
import { decodeCheckpointBody } from './checkpoint-body';
import {
  CheckpointChainError,
  isCanonicalContentCid as exactContentCid,
  isCanonicalSignerList as canonicalSignerList,
  jumpCheckpointBody,
  nextChainAuthority,
  verifyChainCertificate,
  type CheckpointChainRejectCode,
  type CheckpointJumpOrigin,
} from './checkpoint-chain';
import { LEDGER_CONTENT_BLOCK_MAX_BYTES, cidOfDagCborBytes, cidMatchesBytes } from './content-cid';
import type { DerivedState } from './derived-state';
import type { LedgerCheckpoint } from './events';
import { InitialCheckpointProofRejectedError } from './initial-checkpoint-proof-rejection';
import {
  LEDGER_REBIRTH_COMMITMENT_PATTERN,
  isLedgerChainGeneration,
  isLedgerNetworkLabel,
  ledgerManifestBlocks,
  ledgerTrustRootMeta,
  type LedgerTrustRoot,
} from './ledger-manifest';
import { ledgerSigningDigest } from './ledger-signing';
import type { BlockAccess } from './orbit-log';
import {
  applyRebirthMembership,
  assertRebirthMembership,
  isRebirthCheckpointReferenceList,
  isRebirthMembershipShape,
  rebirthExclusionsOf,
  verifyRebirthStatement,
  type RebirthCheckpointReference,
  type RebirthEquivocationEvidence,
  type RebirthEvidenceCheckpoint,
  type RebirthMembership,
} from './rebirth-membership';
import {
  LEDGER_COLD_PARTITION_MAX_BYTES,
  LEDGER_DERIVED_STATE_MAX_BYTES,
  LEDGER_SIGNER_SET_MAX_BYTES,
  decodeColdPartition,
  decodeDerivedState,
  decodeSignerSet,
  encodeColdPartition,
  encodeDerivedState,
  encodeSignerSet,
} from './state-codec';

/** Rebirth proof 單次取塊上限；來源可為本機封裝或 pinning network。 */
export const INITIAL_CHECKPOINT_PROOF_FETCH_TIMEOUT_MS = 30_000;
/**
 * 描述的跳數與全部證據路徑的跳數合計至多幾跳，使啟動時要驗的簽章與要取的區塊有上限。這個上限的描述
 * 產生 bundle 所需的區塊數另有上界不變式，見 initial-checkpoint-proof-bundle 的
 * INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_CHAIN_BLOCKS。
 */
export const INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS = 1_024;
/** 描述的格式版本。 */
export const INITIAL_CHECKPOINT_PROOF_VERSION = 1;
const COMMITMENT_DOMAIN = 'open4wd.initial-checkpoint-proof.v1';
const PROOF_KEYS = [
  'version',
  'sourceLedgerAddress',
  'sourceChainId',
  'sourceNetworkLabel',
  'sourceChainGeneration',
  'sourceGenesisSigners',
  'sourceRebirthCommitment',
  'hops',
  'checkpointCid',
  'derivedStateCid',
  'signerSetCid',
  'sourceCheckpointTimestamp',
  'sourceMinimumCheckpointTimestamp',
  'sourceConfigEpoch',
  'membership',
  'targetChainGeneration',
  'targetGovernanceSigners',
  'initialStateCid',
  'commitment',
] as const;

/** 新鏈 genesis 取得來源信任所需的完整、ceremony-locked 證明描述。 */
export interface InitialCheckpointProof {
  readonly version: typeof INITIAL_CHECKPOINT_PROOF_VERSION;
  /**
   * 來源帳本位址；必須等於由 sourceGenesisSigners、sourceNetworkLabel、sourceChainGeneration 與
   * sourceRebirthCommitment 算出的位址。
   */
  readonly sourceLedgerAddress: string;
  readonly sourceChainId: ChainId;
  /** 來源鏈的網路標籤；新鏈沿用同一個標籤。 */
  readonly sourceNetworkLabel: string;
  readonly sourceChainGeneration: number;
  readonly sourceGenesisSigners: readonly PeerId[];
  /** 來源鏈本身由重生而來時，它所用證明的 commitment；來源世代為 1 時為 null。 */
  readonly sourceRebirthCommitment: string | null;
  /**
   * 由來源創世到切點的任期跳躍，由舊到新；每一跳的 authority_since 指向前一跳（第一跳為 null），
   * 末項必須等於 checkpointCid。
   */
  readonly hops: readonly RebirthCheckpointReference[];
  /** 切點本體的 CID。 */
  readonly checkpointCid: CID;
  /** 切點狀態的 CID，等於切點本體的 derived_state_cid。 */
  readonly derivedStateCid: CID;
  /** 切點實際簽署 authority 的 canonical signer-set CID。 */
  readonly signerSetCid: CID;
  readonly sourceCheckpointTimestamp: Timestamp;
  /** Ceremony 明示的防回退下界；切點不得更舊。 */
  readonly sourceMinimumCheckpointTimestamp: Timestamp;
  /** 切點狀態的經濟設定 epoch。 */
  readonly sourceConfigEpoch: number;
  /** 由切點狀態的治理簽署者到目標名單的變更。 */
  readonly membership: RebirthMembership;
  /** 新鏈的世代，等於來源世代加 1。 */
  readonly targetChainGeneration: number;
  /** 新鏈起始的治理簽署者；deployment governanceSigners 必須同值。 */
  readonly targetGovernanceSigners: readonly PeerId[];
  /** 套用名單變更後的起始狀態的 CID；名單不變時等於 derivedStateCid。 */
  readonly initialStateCid: CID;
  /** 對其餘欄位做 domain-separated canonical DAG-CBOR SHA-256。 */
  readonly commitment: string;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

function rejectShape(message: string): never {
  throw new InitialCheckpointProofRejectedError('shape-invalid', message);
}

/** 描述的跳數與全部證據路徑的跳數合計。 */
function jumpCountOf(proof: Pick<InitialCheckpointProof, 'hops' | 'membership'>): number {
  return rebirthExclusionsOf(proof.membership).reduce(
    (total, { path }) => total + path.length,
    proof.hops.length,
  );
}

function assertProofShape(value: InitialCheckpointProof): void {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !hasExactCanonicalKeys(value, PROOF_KEYS) ||
    value.version !== INITIAL_CHECKPOINT_PROOF_VERSION ||
    typeof value.sourceLedgerAddress !== 'string' ||
    typeof value.sourceChainId !== 'string' ||
    !isLedgerNetworkLabel(value.sourceNetworkLabel) ||
    !isLedgerChainGeneration(value.sourceChainGeneration) ||
    !canonicalSignerList(value.sourceGenesisSigners) ||
    !(
      value.sourceRebirthCommitment === null ||
      (typeof value.sourceRebirthCommitment === 'string' &&
        LEDGER_REBIRTH_COMMITMENT_PATTERN.test(value.sourceRebirthCommitment))
    ) ||
    !isLedgerChainGeneration(value.targetChainGeneration) ||
    !canonicalSignerList(value.targetGovernanceSigners) ||
    !isRebirthCheckpointReferenceList(value.hops) ||
    !isRebirthMembershipShape(value.membership) ||
    jumpCountOf(value) > INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS ||
    !exactContentCid(value.checkpointCid) ||
    value.hops.at(-1)?.checkpointCid !== value.checkpointCid ||
    !exactContentCid(value.initialStateCid) ||
    !exactContentCid(value.derivedStateCid) ||
    !exactContentCid(value.signerSetCid) ||
    !Number.isSafeInteger(value.sourceCheckpointTimestamp) ||
    value.sourceCheckpointTimestamp < 0 ||
    !Number.isSafeInteger(value.sourceMinimumCheckpointTimestamp) ||
    value.sourceMinimumCheckpointTimestamp < 0 ||
    !Number.isSafeInteger(value.sourceConfigEpoch) ||
    value.sourceConfigEpoch < 1 ||
    typeof value.commitment !== 'string' ||
    !LEDGER_REBIRTH_COMMITMENT_PATTERN.test(value.commitment)
  )
    rejectShape('invalid initial checkpoint proof shape');
  let sourceChainId: ChainId;
  try {
    sourceChainId = chainIdFromLedgerAddress(value.sourceLedgerAddress);
  } catch {
    rejectShape('invalid initial checkpoint proof source ledger');
  }
  if (sourceChainId !== value.sourceChainId)
    rejectShape('initial checkpoint proof source chain identity mismatch');
}

/** 來源位址由描述的四個來源欄位算出；目標世代為來源世代加 1。 */
function assertSourceBinding(proof: InitialCheckpointProof): void {
  let address: string | null;
  try {
    address = ledgerManifestBlocks({
      governanceSigners: proof.sourceGenesisSigners,
      networkLabel: proof.sourceNetworkLabel,
      chainGeneration: proof.sourceChainGeneration,
      rebirthCommitment: proof.sourceRebirthCommitment,
    }).address;
  } catch {
    // 來源世代與 sourceRebirthCommitment 不相配，算不出位址。
    address = null;
  }
  if (address !== proof.sourceLedgerAddress)
    throw new InitialCheckpointProofRejectedError('source-address-unbound');
  if (proof.targetChainGeneration !== proof.sourceChainGeneration + 1)
    throw new InitialCheckpointProofRejectedError('generation-not-successor');
}

/** 計算 proof 的 domain-separated commitment；輸入不得包含 commitment 欄。 */
export function initialCheckpointProofCommitment(
  proof: Omit<InitialCheckpointProof, 'commitment'>,
): string {
  const encoded = dagCbor.encode({ domain: COMMITMENT_DOMAIN, proof });
  const bytes = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  return lowercaseHex(sha256(bytes));
}

/**
 * 將 deployment／CLI JSON 解析為嚴格 proof descriptor；此步只驗 descriptor、不取塊：形狀、commitment、
 * 來源位址與來源欄位相符、目標世代為來源世代加 1。
 *
 * @param value 已由 JSON 解出的值。
 * @returns 同一個值。
 * @throws {InitialCheckpointProofRejectedError} 任何一項不符時；reason 為固定原因。
 */
export function parseInitialCheckpointProof(value: unknown): InitialCheckpointProof {
  assertProofShape(value as InitialCheckpointProof);
  const proof = value as InitialCheckpointProof;
  const { commitment: _commitment, ...core } = proof;
  void _commitment;
  if (initialCheckpointProofCommitment(core) !== proof.commitment)
    throw new InitialCheckpointProofRejectedError(
      'commitment-mismatch',
      'initial checkpoint proof commitment mismatch',
    );
  assertSourceBinding(proof);
  return proof;
}

/**
 * 區塊存取在等待上限內交不出證明引用的某一塊：沒有交回、讀取失敗，或交回的內容與 CID 不符。同一份
 * 描述之後再取可能取得到，所以與「區塊都取得而驗不過」分開。
 */
export class InitialCheckpointProofBlockUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'InitialCheckpointProofBlockUnavailableError';
  }
}

async function requireBlock(
  blocks: Pick<BlockAccess, 'get'>,
  cid: CID,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  let bytes: Uint8Array | null;
  try {
    bytes = await blocks.get(cid, INITIAL_CHECKPOINT_PROOF_FETCH_TIMEOUT_MS, maxBytes);
  } catch (cause) {
    throw new InitialCheckpointProofBlockUnavailableError(
      `initial checkpoint proof ${label} block missing`,
      { cause },
    );
  }
  if (bytes === null)
    throw new InitialCheckpointProofBlockUnavailableError(
      `initial checkpoint proof ${label} block missing`,
    );
  if (!cidMatchesBytes(cid, bytes))
    throw new InitialCheckpointProofBlockUnavailableError(
      `initial checkpoint proof ${label} CID mismatch`,
    );
  return bytes;
}

/** 鏈層檢查不過時改拋來源證明自己的錯誤，reason 沿用鏈層代碼；解碼錯誤原樣往外拋。 */
const CHAIN_REJECTION_MESSAGES: Partial<Record<CheckpointChainRejectCode, string>> = {
  'hop-span-link-invalid': 'initial checkpoint proof hop does not start at the previous hop',
  'timestamp-not-increasing': 'initial checkpoint proof checkpoint timestamp is not increasing',
  'certificate-mismatch': 'initial checkpoint proof signature or signer quorum is invalid',
  'invalid-signatures': 'initial checkpoint proof signature or signer quorum is invalid',
  'invalid-next-signer-set': 'initial checkpoint proof next signer set is not canonical',
  'invalid-anchor': 'initial checkpoint proof next governance authority is invalid',
};

function chainStep<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (error instanceof CheckpointChainError)
      throw new InitialCheckpointProofRejectedError(
        error.code,
        CHAIN_REJECTION_MESSAGES[error.code] ?? error.message,
        { cause: error },
      );
    throw error;
  }
}

function sameSigners(left: ReadonlySet<PeerId>, right: readonly PeerId[]): boolean {
  const canonical = [...left].sort();
  return (
    canonical.length === right.length && canonical.every((value, index) => value === right[index])
  );
}

/** 已信任的一代（或創世）：任期跳躍的起點，加上下一代在任的 authority。 */
interface VerifiedChainPoint extends CheckpointJumpOrigin {
  readonly authority: readonly PeerId[];
}

function requireCheckpointBytes(
  blocks: Pick<BlockAccess, 'get'>,
  checkpointCid: CID,
): Promise<Uint8Array> {
  return requireBlock(blocks, checkpointCid, LEDGER_CONTENT_BLOCK_MAX_BYTES, 'checkpoint');
}

/**
 * 由已信任的一代跳到 reference：本體的 authority_since 指向 origin、timestamp 較晚、signer set 等於
 * origin 之後在任的 authority，憑證以該 authority 驗過法定數；下一代 authority 由本體的
 * next_signer_set_cid 推進（該 signer set 塊必須 canonical 且大小為 1 或 3..64）。
 */
async function verifyJump(
  ledgerAddress: string,
  blocks: Pick<BlockAccess, 'get'>,
  origin: VerifiedChainPoint,
  reference: RebirthCheckpointReference,
): Promise<{ readonly checkpoint: LedgerCheckpoint; readonly point: VerifiedChainPoint }> {
  const { checkpointCid, certificateCid } = reference;
  const checkpointBytes = await requireCheckpointBytes(blocks, checkpointCid);
  const checkpoint = chainStep(() => jumpCheckpointBody(origin, checkpointCid, checkpointBytes));

  const signerBytes = await requireBlock(
    blocks,
    checkpoint.signer_set_cid,
    LEDGER_SIGNER_SET_MAX_BYTES,
    'signer set',
  );
  const signerSet = decodeSignerSet(signerBytes);
  if (
    !sameBytes(signerBytes, encodeSignerSet(signerSet)) ||
    !sameSigners(signerSet, origin.authority)
  )
    throw new Error('initial checkpoint proof signer set is not anchored to source authority');

  const certificateBytes = await requireBlock(
    blocks,
    certificateCid,
    LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES,
    'certificate',
  );
  chainStep(() =>
    verifyChainCertificate(
      ledgerAddress,
      origin.authority,
      checkpointCid,
      checkpoint,
      certificateBytes,
    ),
  );

  const nextSignerBytes = await requireBlock(
    blocks,
    checkpoint.next_signer_set_cid,
    LEDGER_SIGNER_SET_MAX_BYTES,
    'next signer set',
  );
  const authority = chainStep(() => nextChainAuthority(nextSignerBytes));
  return {
    checkpoint,
    point: { cid: checkpointCid, timestamp: checkpoint.timestamp, authority },
  };
}

/**
 * 證據的一側：本體接在 previous 之後、憑證以 previous 之後在任的 authority 驗過法定數，每位被指控者
 * 在憑證內或補充簽章中有對這個本體的有效簽章。補充簽章只收被指控而不在憑證內的成員。
 */
async function assertEvidenceSide(
  ledgerAddress: string,
  blocks: Pick<BlockAccess, 'get'>,
  previous: VerifiedChainPoint,
  accused: readonly PeerId[],
  side: RebirthEvidenceCheckpoint,
): Promise<void> {
  const body = decodeCheckpointBody(
    side.checkpointCid,
    await requireCheckpointBytes(blocks, side.checkpointCid),
  );
  if (body.previous_checkpoint_cid !== previous.cid)
    throw new Error('evidence checkpoint does not follow the shared previous checkpoint');
  const certificate = verifyChainCertificate(
    ledgerAddress,
    previous.authority,
    side.checkpointCid,
    body,
    await requireBlock(
      blocks,
      side.certificateCid,
      LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES,
      'certificate',
    ),
  );
  const signed = new Set(certificate.signatures.map(({ signer }) => signer));
  const digest = ledgerSigningDigest(ledgerAddress, body);
  for (const statement of side.supplementary) {
    if (
      signed.has(statement.signer) ||
      !accused.includes(statement.signer) ||
      !verifyRebirthStatement(statement, digest)
    )
      throw new Error('evidence supplementary signature is invalid');
    signed.add(statement.signer);
  }
  if (!accused.every((signer) => signed.has(signer)))
    throw new Error('evidence does not show an accused signature on both checkpoints');
}

/**
 * 驗一份重複簽署的證據：被指控者都在基準名單與 previous 之後在任的 authority 內；previous 是創世、
 * 描述的某一跳，或由它們以 path 逐跳走到的一代；兩側本體不同，而且各自合格。
 *
 * @param points 創世與描述的各跳，以 CID 為鍵（創世為 null）。
 */
async function assertEquivocationEvidence(
  ledgerAddress: string,
  blocks: Pick<BlockAccess, 'get'>,
  points: ReadonlyMap<CID | null, VerifiedChainPoint>,
  baseSigners: readonly PeerId[],
  evidence: RebirthEquivocationEvidence,
): Promise<void> {
  const { accused, previousCheckpointCid, path, conflicting } = evidence;
  let previous = points.get(previousCheckpointCid);
  if (path.length > 0) {
    if (previous !== undefined || path.at(-1)!.checkpointCid !== previousCheckpointCid)
      throw new Error('evidence path does not end at an unverified shared previous checkpoint');
    const first = path[0]!.checkpointCid;
    const firstBody = decodeCheckpointBody(first, await requireCheckpointBytes(blocks, first));
    previous = points.get(firstBody.authority_since);
    for (const reference of path) {
      if (previous === undefined)
        throw new Error('evidence path does not start at a verified checkpoint');
      previous = (await verifyJump(ledgerAddress, blocks, previous, reference)).point;
    }
  }
  if (previous === undefined)
    throw new Error('evidence shared previous checkpoint is not verified');
  const { authority } = previous;
  if (!accused.every((signer) => baseSigners.includes(signer) && authority.includes(signer)))
    throw new Error('evidence accuses a peer outside the base or acting signer set');
  if (conflicting[0].checkpointCid >= conflicting[1].checkpointCid)
    throw new Error('evidence checkpoints are not two distinct ordered checkpoints');
  for (const side of conflicting)
    await assertEvidenceSide(ledgerAddress, blocks, previous, accused, side);
}

/**
 * 驗全部證據並交回被證明重複簽署的成員；各份證據的被指控者互不重疊。缺塊的錯誤原樣往外拋，其餘
 * 錯誤改拋 exclusion-evidence-invalid，原始錯誤在 cause。
 */
async function verifiedExclusions(
  proof: InitialCheckpointProof,
  blocks: Pick<BlockAccess, 'get'>,
  points: ReadonlyMap<CID | null, VerifiedChainPoint>,
  baseSigners: readonly PeerId[],
): Promise<ReadonlySet<PeerId>> {
  const excluded = new Set<PeerId>();
  for (const evidence of rebirthExclusionsOf(proof.membership)) {
    try {
      if (evidence.accused.some((signer) => excluded.has(signer)))
        throw new Error('evidence accuses a peer already covered by another evidence');
      await assertEquivocationEvidence(
        proof.sourceLedgerAddress,
        blocks,
        points,
        baseSigners,
        evidence,
      );
    } catch (cause) {
      if (cause instanceof InitialCheckpointProofBlockUnavailableError) throw cause;
      throw new InitialCheckpointProofRejectedError('exclusion-evidence-invalid', undefined, {
        cause,
      });
    }
    for (const signer of evidence.accused) excluded.add(signer);
  }
  return excluded;
}

/**
 * 驗來源檢查點證明並交回新鏈的起始狀態，依序為：
 * 1. 描述自身（{@link parseInitialCheckpointProof}）。
 * 2. 由來源創世沿 hops 逐跳驗到切點，中間各代不讀取。
 * 3. 切點狀態：canonical、fromCheckpoint 與治理簽署者和切點本體相符、log heads 與 cold 分區齊全，
 *    時間不早於 ceremony 下限，epoch 與描述相符。
 * 4. 名單變更：重複簽署的證據、退出聲明、模式、背書、接受與目標名單。
 * 5. 套用名單變更後的狀態與 initialStateCid 相符，而且這個區塊取得到。
 *
 * 成功回傳的 state 才可作新鏈 genesis，失敗不得 fallback 至 ordinary empty genesis。
 *
 * @param proof 描述。
 * @param blocks 取證明區塊的區塊存取。
 * @returns 套用名單變更後的起始狀態；名單不變時就是切點狀態。
 * @throws {InitialCheckpointProofBlockUnavailableError} 有區塊取不到時。
 * @throws {Error} 任何一項驗不過時；有固定原因的檢查拋 InitialCheckpointProofRejectedError。
 */
export async function verifyInitialCheckpointProof(
  proof: InitialCheckpointProof,
  blocks: Pick<BlockAccess, 'get'>,
): Promise<DerivedState> {
  proof = parseInitialCheckpointProof(proof);

  let point: VerifiedChainPoint = {
    cid: null,
    timestamp: null,
    authority: proof.sourceGenesisSigners,
  };
  const points = new Map<CID | null, VerifiedChainPoint>([[null, point]]);
  let cut: LedgerCheckpoint | null = null;
  for (const reference of proof.hops) {
    const jump = await verifyJump(proof.sourceLedgerAddress, blocks, point, reference);
    point = jump.point;
    points.set(reference.checkpointCid, point);
    cut = jump.checkpoint;
  }
  // 形狀閘已確保 hops 非空而且末項就是切點。
  const target = cut!;

  const stateBytes = await requireBlock(
    blocks,
    target.derived_state_cid,
    LEDGER_DERIVED_STATE_MAX_BYTES,
    'derived state',
  );
  const targetState = decodeDerivedState(stateBytes);
  if (!sameBytes(stateBytes, encodeDerivedState(targetState)))
    throw new Error('initial checkpoint proof derived state is not canonical');
  if (targetState.fromCheckpoint !== target.previous_checkpoint_cid)
    throw new Error('initial checkpoint proof derived state checkpoint lineage mismatch');
  if (
    cidOfDagCborBytes(encodeSignerSet(new Set(targetState.economyConfig.governanceSigners))) !==
    target.next_signer_set_cid
  )
    throw new Error('initial checkpoint proof next signer set does not match the target state');
  for (const headCid of target.log_head_cids)
    await requireBlock(blocks, headCid, LEDGER_CONTENT_BLOCK_MAX_BYTES, 'log head');
  for (const [partitionKey, partitionCid] of targetState.coldMatchPartitions) {
    const partitionBytes = await requireBlock(
      blocks,
      partitionCid,
      LEDGER_COLD_PARTITION_MAX_BYTES,
      'cold partition',
    );
    const partition = decodeColdPartition(partitionBytes);
    if (
      partition.partitionKey !== partitionKey ||
      !sameBytes(partitionBytes, encodeColdPartition(partition))
    )
      throw new Error('initial checkpoint proof cold partition is not canonical');
  }

  if (
    proof.derivedStateCid !== target.derived_state_cid ||
    proof.signerSetCid !== target.signer_set_cid ||
    proof.sourceCheckpointTimestamp !== target.timestamp ||
    target.timestamp < proof.sourceMinimumCheckpointTimestamp ||
    targetState.economyConfig.epoch !== proof.sourceConfigEpoch
  )
    throw new Error('initial checkpoint proof target mismatch or rollback below ceremony minimum');

  // 切點狀態的治理簽署者與切點的 next signer set 相符，所以基準名單就是切點之後在任的 authority。
  const baseSigners = point.authority;
  assertRebirthMembership(
    proof.membership,
    await verifiedExclusions(proof, blocks, points, baseSigners),
    {
      sourceChainId: proof.sourceChainId,
      checkpointCid: proof.checkpointCid,
      targetChainGeneration: proof.targetChainGeneration,
      networkLabel: proof.sourceNetworkLabel,
      baseSigners,
      targetGovernanceSigners: proof.targetGovernanceSigners,
    },
  );

  const initialState = applyRebirthMembership(
    targetState,
    proof.membership,
    proof.targetGovernanceSigners,
  );
  if (cidOfDagCborBytes(encodeDerivedState(initialState)) !== proof.initialStateCid)
    throw new InitialCheckpointProofRejectedError('initial-state-mismatch');
  await requireBlock(
    blocks,
    proof.initialStateCid,
    LEDGER_DERIVED_STATE_MAX_BYTES,
    'initial state',
  );
  return initialState;
}

/** 描述的目標簽署者與信任根的治理簽署者不是逐項相同。 */
export const LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH =
  'ledger-initial-checkpoint-signers-mismatch';
/** 描述的 commitment 不等於信任根的 rebirthCommitment。 */
export const LEDGER_INITIAL_CHECKPOINT_TRUST_ROOT_COMMITMENT_MISMATCH =
  'ledger-initial-checkpoint-trust-root-commitment-mismatch';
/** 描述的來源帳本位址就是本鏈的帳本位址。 */
export const LEDGER_INITIAL_CHECKPOINT_SOURCE_SAME_LEDGER =
  'ledger-initial-checkpoint-source-same-ledger';
/** 區塊存取在等待上限內交不出證明引用的某一塊。可重試。 */
export const LEDGER_INITIAL_CHECKPOINT_PROOF_UNAVAILABLE =
  'ledger-initial-checkpoint-proof-unavailable';
/** 描述不合格，或區塊都取得而驗不過。不可重試。 */
export const LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED = 'ledger-initial-checkpoint-proof-rejected';

/** 以來源檢查點證明為起算點失敗的固定代碼。 */
export type LedgerInitialCheckpointFailureCode =
  | typeof LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH
  | typeof LEDGER_INITIAL_CHECKPOINT_TRUST_ROOT_COMMITMENT_MISMATCH
  | typeof LEDGER_INITIAL_CHECKPOINT_SOURCE_SAME_LEDGER
  | typeof LEDGER_INITIAL_CHECKPOINT_PROOF_UNAVAILABLE
  | typeof LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED;

/**
 * 以來源檢查點證明為起算點失敗；拋出時呼叫端不得查詢對等節點、不得開庫。驗證明的失敗把原始錯誤
 * 留在 cause。
 */
export class LedgerInitialCheckpointError extends Error {
  /** 同一份描述之後再試一次是否可能成功。 */
  readonly retryable: boolean;

  constructor(
    /** 固定代碼。 */
    readonly code: LedgerInitialCheckpointFailureCode,
    options?: ErrorOptions,
  ) {
    super(`ledger initial checkpoint proof failed: ${code}`, options);
    this.name = 'LedgerInitialCheckpointError';
    this.retryable = code === LEDGER_INITIAL_CHECKPOINT_PROOF_UNAVAILABLE;
  }
}

const LEDGER_INITIAL_CHECKPOINT_FAILURE_CODES: readonly LedgerInitialCheckpointFailureCode[] = [
  LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH,
  LEDGER_INITIAL_CHECKPOINT_TRUST_ROOT_COMMITMENT_MISMATCH,
  LEDGER_INITIAL_CHECKPOINT_SOURCE_SAME_LEDGER,
  LEDGER_INITIAL_CHECKPOINT_PROOF_UNAVAILABLE,
  LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED,
];

/**
 * 由錯誤與其 cause 鏈找出「以來源檢查點證明為起算點失敗」的固定代碼；上層據此分辨可重試與不可重試，
 * 不比對錯誤訊息。
 *
 * @param error 任意值。
 * @returns 鏈上最外層的那一個代碼；鏈上沒有時回 null。
 */
export function ledgerInitialCheckpointFailureCodeOf(
  error: unknown,
): LedgerInitialCheckpointFailureCode | null {
  const visited = new Set<unknown>();
  let current = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    const code = (current as { code?: unknown }).code;
    if ((LEDGER_INITIAL_CHECKPOINT_FAILURE_CODES as readonly unknown[]).includes(code))
      return code as LedgerInitialCheckpointFailureCode;
    visited.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** 合格描述的最大巢狀層數：描述 → membership → exclusions → 證據 → conflicting → 一側 → supplementary → 簽章。 */
const PROOF_MAX_DEPTH = 8;

function frozenCopy(value: unknown, depth: number): unknown {
  if (typeof value !== 'object' || value === null || depth === 0) return value;
  return Object.freeze(
    Array.isArray(value)
      ? Array.from(value as unknown[], (item) => frozenCopy(item, depth - 1))
      : Object.fromEntries(
          Object.entries(value).map(([key, field]) => [key, frozenCopy(field, depth - 1)]),
        ),
  );
}

/**
 * 取描述的一份不可變拷貝：物件與陣列逐層複製並凍結，深度到合格描述的最大巢狀層數為止。合格的描述
 * 只有物件、陣列、字串、數字與 null，所以拷貝之後呼叫端改寫自己的物件不影響這一份。不是物件的值
 * （含 null）原樣交回；更深的內容原樣留在拷貝裡，由之後的檢查拒絕。
 *
 * @param proof 呼叫端給的描述。
 * @returns 凍結的拷貝。
 */
export function snapshotInitialCheckpointProof(
  proof: InitialCheckpointProof,
): InitialCheckpointProof {
  return frozenCopy(proof, PROOF_MAX_DEPTH) as InitialCheckpointProof;
}

/**
 * 候選描述的 commitment 是否與已驗過的描述相同。候選的其餘欄位不被檢查；呼叫端之後一律使用已驗過的
 * 那一份。
 *
 * @param candidate 候選描述；不是物件時不算相同。
 * @param verified 已通過驗證的描述；不是物件時不算相同。
 * @returns 兩者都是物件而且 commitment 相同時為 true。
 */
export function initialCheckpointProofMatches(
  candidate: unknown,
  verified: InitialCheckpointProof,
): boolean {
  const reference: unknown = verified;
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof reference === 'object' &&
    reference !== null &&
    (candidate as { commitment?: unknown }).commitment ===
      (reference as { commitment?: unknown }).commitment
  );
}

/**
 * 描述與信任根的比對：不取任何區塊。描述必須是物件；目標簽署者必須與信任根的治理簽署者（去除重複後
 * 依字串的位元組序遞增）逐項相同；來源帳本位址不得是由信任根算出的本鏈位址；commitment 必須等於
 * 信任根的 rebirthCommitment；目標世代與來源網路標籤必須等於信任根的世代與網路標籤。
 *
 * @param proof 來源檢查點證明的描述。
 * @param trustRoot 本鏈的信任根。
 * @throws {LedgerInitialCheckpointError} 任何一項不符時。
 * @throws {TypeError} 信任根不合格而算不出位址時。
 */
export function assertInitialCheckpointProofTargetsTrustRoot(
  proof: InitialCheckpointProof,
  trustRoot: LedgerTrustRoot,
): void {
  const descriptor: unknown = proof;
  if (typeof descriptor !== 'object' || descriptor === null || Array.isArray(descriptor))
    throw new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED, {
      cause: new InitialCheckpointProofRejectedError(
        'shape-invalid',
        'invalid initial checkpoint proof shape',
      ),
    });
  const {
    governanceSigners: expected,
    networkLabel,
    chainGeneration,
    rebirthCommitment,
  } = ledgerTrustRootMeta(trustRoot);
  const target: unknown = proof.targetGovernanceSigners;
  if (
    !Array.isArray(target) ||
    target.length !== expected.length ||
    expected.some((signer, index) => signer !== target[index])
  )
    throw new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH);
  if (proof.sourceLedgerAddress === ledgerManifestBlocks(trustRoot).address)
    throw new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_SOURCE_SAME_LEDGER);
  if (proof.commitment !== rebirthCommitment)
    throw new LedgerInitialCheckpointError(
      LEDGER_INITIAL_CHECKPOINT_TRUST_ROOT_COMMITMENT_MISMATCH,
    );
  if (proof.targetChainGeneration !== chainGeneration || proof.sourceNetworkLabel !== networkLabel)
    throw new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED, {
      cause: new InitialCheckpointProofRejectedError('trust-root-target-mismatch'),
    });
}

/**
 * 驗過的起始狀態（套用名單變更之後）與信任根的比對：狀態的治理簽署者去除重複並依字串的位元組序遞增
 * 排列後，必須與信任根的治理簽署者逐項相同。
 *
 * @param state 驗過的起始狀態。
 * @param trustRoot 本鏈的信任根。
 * @throws {LedgerInitialCheckpointError} 簽署者不同時。
 */
export function assertInitialCheckpointStateTargetsTrustRoot(
  state: DerivedState,
  trustRoot: LedgerTrustRoot,
): void {
  const expected = ledgerTrustRootMeta(trustRoot).governanceSigners;
  const actual = [...new Set<string>(state.economyConfig.governanceSigners)].sort();
  if (
    actual.length !== expected.length ||
    expected.some((signer, index) => signer !== actual[index])
  )
    throw new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH);
}

/**
 * 驗來源檢查點證明並交回新鏈的起始狀態，失敗時分成兩種固定代碼：區塊交不出來（可重試），以及描述不合格
 * 或區塊都取得而驗不過（不可重試）。
 *
 * @param proof 來源檢查點證明的描述。
 * @param blocks 取證明區塊的區塊存取。
 * @returns 驗過的起始狀態（套用名單變更之後）。
 * @throws {LedgerInitialCheckpointError} 驗不過或區塊取不到時；原始錯誤在 cause。
 */
export async function resolveInitialCheckpointState(
  proof: InitialCheckpointProof,
  blocks: Pick<BlockAccess, 'get'>,
): Promise<DerivedState> {
  try {
    return await verifyInitialCheckpointProof(proof, blocks);
  } catch (cause) {
    throw new LedgerInitialCheckpointError(
      cause instanceof InitialCheckpointProofBlockUnavailableError
        ? LEDGER_INITIAL_CHECKPOINT_PROOF_UNAVAILABLE
        : LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED,
      { cause },
    );
  }
}
