import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import type { CID, PeerId, Timestamp } from '@open4wd/interfaces';
import { lowercaseHex } from '../encoding/bytes';
import { chainIdFromLedgerAddress, type ChainId } from './chain-identity';
import { LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES } from './checkpoint';
import {
  CheckpointChainError,
  isCanonicalContentCid as exactContentCid,
  isCanonicalSignerList as canonicalSignerList,
  linkCheckpointBody,
  nextChainAuthority,
  verifyChainCertificate,
  type CheckpointChainRejectCode,
} from './checkpoint-chain';
import { LEDGER_CONTENT_BLOCK_MAX_BYTES, cidOfDagCborBytes, cidMatchesBytes } from './content-cid';
import type { DerivedState } from './derived-state';
import type { LedgerCheckpoint } from './events';
import type { BlockAccess } from './orbit-log';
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
/** 防止惡意 deployment config 以無界 checkpoint chain 佔用啟動時間。 */
export const INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS = 256;
const COMMITMENT_DOMAIN = 'open4wd.initial-checkpoint-proof.v1';
const PROOF_KEYS = [
  'version',
  'sourceLedgerAddress',
  'sourceChainId',
  'sourceGenesisSigners',
  'targetGovernanceSigners',
  'checkpointChainCids',
  'checkpointCertificateCids',
  'checkpointCid',
  'initialStateCid',
  'derivedStateCid',
  'signerSetCid',
  'sourceCheckpointTimestamp',
  'sourceMinimumCheckpointTimestamp',
  'sourceConfigEpoch',
  'commitment',
] as const;

/** 新鏈 genesis 取得來源信任所需的完整、ceremony-locked 證明描述。 */
export interface InitialCheckpointProof {
  readonly version: 1;
  readonly sourceLedgerAddress: string;
  readonly sourceChainId: ChainId;
  readonly sourceGenesisSigners: readonly PeerId[];
  /** 核准 state 內的新鏈起始治理 authority；deployment governanceSigners 必須同值。 */
  readonly targetGovernanceSigners: readonly PeerId[];
  /** 從來源 genesis 後首個 checkpoint 到核准切點，末項必須等於 checkpointCid。 */
  readonly checkpointChainCids: readonly CID[];
  /** 與 checkpointChainCids 逐項對應的憑證 block CID（canonical 憑證 bytes）。 */
  readonly checkpointCertificateCids: readonly CID[];
  readonly checkpointCid: CID;
  /** 兩欄必須與核准 checkpoint.derived_state_cid 三方全等。 */
  readonly initialStateCid: CID;
  readonly derivedStateCid: CID;
  /** 核准 checkpoint 實際簽署 authority 的 canonical signer-set CID。 */
  readonly signerSetCid: CID;
  readonly sourceCheckpointTimestamp: Timestamp;
  /** Ceremony 明示的防回退下界；核准 checkpoint 不得更舊。 */
  readonly sourceMinimumCheckpointTimestamp: Timestamp;
  readonly sourceConfigEpoch: number;
  /** 對其餘欄位做 domain-separated canonical DAG-CBOR SHA-256。 */
  readonly commitment: string;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

function assertProofShape(value: InitialCheckpointProof): void {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).sort().join('\0') !== [...PROOF_KEYS].sort().join('\0') ||
    value.version !== 1 ||
    typeof value.sourceLedgerAddress !== 'string' ||
    typeof value.sourceChainId !== 'string' ||
    !canonicalSignerList(value.sourceGenesisSigners) ||
    !canonicalSignerList(value.targetGovernanceSigners) ||
    !Array.isArray(value.checkpointChainCids) ||
    value.checkpointChainCids.length === 0 ||
    value.checkpointChainCids.length > INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS ||
    value.checkpointChainCids.some((cid) => !exactContentCid(cid)) ||
    new Set(value.checkpointChainCids).size !== value.checkpointChainCids.length ||
    !exactContentCid(value.checkpointCid) ||
    value.checkpointChainCids.at(-1) !== value.checkpointCid ||
    !Array.isArray(value.checkpointCertificateCids) ||
    value.checkpointCertificateCids.length !== value.checkpointChainCids.length ||
    value.checkpointCertificateCids.some((cid) => !exactContentCid(cid)) ||
    !exactContentCid(value.initialStateCid) ||
    !exactContentCid(value.derivedStateCid) ||
    !exactContentCid(value.signerSetCid) ||
    !Number.isSafeInteger(value.sourceCheckpointTimestamp) ||
    value.sourceCheckpointTimestamp < 0 ||
    !Number.isSafeInteger(value.sourceMinimumCheckpointTimestamp) ||
    value.sourceMinimumCheckpointTimestamp < 0 ||
    !Number.isSafeInteger(value.sourceConfigEpoch) ||
    value.sourceConfigEpoch < 1 ||
    !/^[0-9a-f]{64}$/.test(value.commitment)
  )
    throw new TypeError('invalid initial checkpoint proof shape');
  let sourceChainId: ChainId;
  try {
    sourceChainId = chainIdFromLedgerAddress(value.sourceLedgerAddress);
  } catch {
    throw new TypeError('invalid initial checkpoint proof source ledger');
  }
  if (sourceChainId !== value.sourceChainId)
    throw new TypeError('initial checkpoint proof source chain identity mismatch');
}

/** 計算 proof 的 domain-separated commitment；輸入不得包含 commitment 欄。 */
export function initialCheckpointProofCommitment(
  proof: Omit<InitialCheckpointProof, 'commitment'>,
): string {
  const encoded = dagCbor.encode({ domain: COMMITMENT_DOMAIN, proof });
  const bytes = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  return lowercaseHex(sha256(bytes));
}

/** 將 deployment／CLI JSON 解析為嚴格 proof descriptor；此步只驗 descriptor、不取塊。 */
export function parseInitialCheckpointProof(value: unknown): InitialCheckpointProof {
  assertProofShape(value as InitialCheckpointProof);
  const proof = value as InitialCheckpointProof;
  const { commitment: _commitment, ...core } = proof;
  void _commitment;
  if (initialCheckpointProofCommitment(core) !== proof.commitment)
    throw new Error('initial checkpoint proof commitment mismatch');
  return proof;
}

async function requireBlock(
  blocks: Pick<BlockAccess, 'get'>,
  cid: CID,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  const bytes = await blocks.get(cid, INITIAL_CHECKPOINT_PROOF_FETCH_TIMEOUT_MS, maxBytes);
  if (bytes === null) throw new Error(`initial checkpoint proof ${label} block missing`);
  if (!cidMatchesBytes(cid, bytes))
    throw new Error(`initial checkpoint proof ${label} CID mismatch`);
  return bytes;
}

/** 鏈層檢查不過時改拋來源證明自己的訊息；解碼錯誤原樣往外拋。 */
const CHAIN_REJECTION_MESSAGES: Partial<Record<CheckpointChainRejectCode, string>> = {
  'not-contiguous': 'initial checkpoint proof checkpoint chain is not contiguous',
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
      throw new Error(CHAIN_REJECTION_MESSAGES[error.code] ?? error.message, { cause: error });
    throw error;
  }
}

function sameSigners(left: ReadonlySet<PeerId>, right: readonly PeerId[]): boolean {
  const canonical = [...left].sort();
  return (
    canonical.length === right.length && canonical.every((value, index) => value === right[index])
  );
}

/**
 * 逐代驗來源檢查點鏈：每代的憑證以當代 authority 驗（至少 quorum 份有效簽章）、previous 連續、
 * timestamp 嚴格遞增，authority 由本體的 next_signer_set_cid 推進（該 signer set 塊必須
 * canonical 且大小為 1 或至少 3）。只有最後一代取狀態塊，驗其 governanceSigners 與
 * next_signer_set_cid 相符、cold 分區與 log heads 齊全，再與 descriptor 的 target 比對；
 * 任一缺塊／非 canonical／回退即拒絕。成功回傳的 state 才可作新鏈 genesis，失敗不得
 * fallback 至 ordinary empty genesis。
 */
export async function verifyInitialCheckpointProof(
  proof: InitialCheckpointProof,
  blocks: Pick<BlockAccess, 'get'>,
): Promise<DerivedState> {
  proof = parseInitialCheckpointProof(proof);

  let authority: readonly PeerId[] = proof.sourceGenesisSigners;
  let previousCheckpointCid: CID | null = null;
  let previousTimestamp = -1;
  let target: LedgerCheckpoint | null = null;

  for (const [index, checkpointCid] of proof.checkpointChainCids.entries()) {
    const checkpointBytes = await requireBlock(
      blocks,
      checkpointCid,
      LEDGER_CONTENT_BLOCK_MAX_BYTES,
      'checkpoint',
    );
    const cursor = {
      previousCheckpointCid,
      previousTimestamp: previousCheckpointCid === null ? null : previousTimestamp,
    };
    const checkpoint = chainStep(() => linkCheckpointBody(cursor, checkpointCid, checkpointBytes));

    const signerBytes = await requireBlock(
      blocks,
      checkpoint.signer_set_cid,
      LEDGER_SIGNER_SET_MAX_BYTES,
      'signer set',
    );
    const signerSet = decodeSignerSet(signerBytes);
    if (!sameBytes(signerBytes, encodeSignerSet(signerSet)) || !sameSigners(signerSet, authority))
      throw new Error('initial checkpoint proof signer set is not anchored to source authority');

    const certificateBytes = await requireBlock(
      blocks,
      proof.checkpointCertificateCids[index]!,
      LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES,
      'certificate',
    );
    const currentAuthority = authority;
    chainStep(() =>
      verifyChainCertificate(
        proof.sourceLedgerAddress,
        currentAuthority,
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
    authority = chainStep(() => nextChainAuthority(nextSignerBytes));
    previousCheckpointCid = checkpointCid;
    previousTimestamp = checkpoint.timestamp;
    target = checkpoint;
  }

  if (target === null || previousCheckpointCid !== proof.checkpointCid)
    throw new Error('initial checkpoint proof target mismatch or rollback below ceremony minimum');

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
    proof.initialStateCid !== proof.derivedStateCid ||
    proof.derivedStateCid !== cidOfCanonicalState(targetState) ||
    target.signer_set_cid !== proof.signerSetCid ||
    previousTimestamp !== proof.sourceCheckpointTimestamp ||
    previousTimestamp < proof.sourceMinimumCheckpointTimestamp ||
    targetState.economyConfig.epoch !== proof.sourceConfigEpoch ||
    !sameSigners(
      new Set(targetState.economyConfig.governanceSigners),
      proof.targetGovernanceSigners,
    )
  )
    throw new Error('initial checkpoint proof target mismatch or rollback below ceremony minimum');
  return targetState;
}
function cidOfCanonicalState(state: DerivedState): CID {
  return cidOfDagCborBytes(encodeDerivedState(state));
}
