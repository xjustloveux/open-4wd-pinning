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
import { ledgerManifestBlocks, ledgerTrustRootMeta, type LedgerTrustRoot } from './ledger-manifest';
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
/**
 * 描述的檢查點鏈至多幾代，避免 deployment config 以無界的鏈佔用啟動時間。這個上限的鏈產生 bundle
 * 所需的區塊數另有上界不變式，見 initial-checkpoint-proof-bundle 的
 * INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_CHAIN_BLOCKS。
 */
export const INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS = 1_024;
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

/** 描述的目標簽署者與信任根的治理簽署者不是逐項相同。 */
export const LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH =
  'ledger-initial-checkpoint-signers-mismatch';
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

/**
 * 取描述的一份不可變拷貝：頂層欄位與其中的陣列各複製一份並凍結。合格的描述只有字串、數字與字串
 * 陣列，所以拷貝之後呼叫端改寫自己的物件不影響這一份。不是物件的值（含 null）原樣交回，陣列複製後
 * 凍結；兩者都由之後的檢查拒絕。
 *
 * @param proof 呼叫端給的描述。
 * @returns 凍結的拷貝。
 */
export function snapshotInitialCheckpointProof(
  proof: InitialCheckpointProof,
): InitialCheckpointProof {
  const value: unknown = proof;
  if (typeof value !== 'object' || value === null) return proof;
  if (Array.isArray(value)) return Object.freeze([...value]) as unknown as InitialCheckpointProof;
  return Object.freeze(
    Object.fromEntries(
      Object.entries(value).map(([key, field]): [string, unknown] => [
        key,
        Array.isArray(field) ? Object.freeze([...(field as unknown[])]) : field,
      ]),
    ),
  ) as unknown as InitialCheckpointProof;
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
 * 依字串的位元組序遞增）逐項相同；來源帳本位址不得是由信任根算出的本鏈位址。
 *
 * @param proof 來源檢查點證明的描述。
 * @param trustRoot 本鏈的信任根。
 * @throws {LedgerInitialCheckpointError} 描述不是物件、簽署者不同或來源就是本鏈時。
 * @throws {TypeError} 信任根不合格而算不出位址時。
 */
export function assertInitialCheckpointProofTargetsTrustRoot(
  proof: InitialCheckpointProof,
  trustRoot: LedgerTrustRoot,
): void {
  const descriptor: unknown = proof;
  if (typeof descriptor !== 'object' || descriptor === null || Array.isArray(descriptor))
    throw new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED, {
      cause: new TypeError('invalid initial checkpoint proof shape'),
    });
  const expected = ledgerTrustRootMeta(trustRoot).governanceSigners;
  const target: unknown = proof.targetGovernanceSigners;
  if (
    !Array.isArray(target) ||
    target.length !== expected.length ||
    expected.some((signer, index) => signer !== target[index])
  )
    throw new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH);
  if (proof.sourceLedgerAddress === ledgerManifestBlocks(trustRoot).address)
    throw new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_SOURCE_SAME_LEDGER);
}

/**
 * 驗過的切點狀態與信任根的比對：狀態的治理簽署者去除重複並依字串的位元組序遞增排列後，必須與信任根
 * 的治理簽署者逐項相同。
 *
 * @param state 驗過的切點狀態。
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
 * 驗來源檢查點證明並交回切點狀態，失敗時分成兩種固定代碼：區塊交不出來（可重試），以及描述不合格
 * 或區塊都取得而驗不過（不可重試）。
 *
 * @param proof 來源檢查點證明的描述。
 * @param blocks 取證明區塊的區塊存取。
 * @returns 驗過的切點狀態。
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
