/**
 * 由來源鏈的資料推算來源檢查點證明的描述並收齊驗證會讀到的區塊（純函式，只經呼叫端給的讀取埠
 * 讀資料）。
 *
 * 由操作者指定的只有切點、最小來源時間，以及來源帳本位址與決定它的四個欄位（創世簽署者、網路標籤、
 * 世代、來源鏈自己的證明 commitment，取自來源鏈的設定），以及要變更名單時的決定內容
 * （{@link RebirthMembershipDecision}）；其餘欄位都由資料推算。沒有給決定內容時，名單沿用切點狀態的
 * 治理簽署者（carried）。結果一律經 {@link createInitialCheckpointProofBundle} 全驗之後才交回，
 * 所以讀取埠與本函式都不需被信任。
 */
import type { CID, PeerId, Timestamp } from '@open4wd/interfaces';
import { chainIdFromLedgerAddress } from './chain-identity';
import { LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES, decodeCheckpointCertificate } from './checkpoint';
import { decodeCheckpointBody } from './checkpoint-body';
import {
  isCanonicalDagCborCid,
  isCanonicalSignerList,
  nextChainAuthority,
  verifyChainCertificate,
} from './checkpoint-chain';
import { LEDGER_CONTENT_BLOCK_MAX_BYTES, cidMatchesBytes } from './content-cid';
import type { DerivedState } from './derived-state';
import type { LedgerCheckpoint } from './events';
import {
  INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS,
  INITIAL_CHECKPOINT_PROOF_VERSION,
  initialCheckpointProofCommitment,
  type InitialCheckpointProof,
} from './initial-checkpoint-proof';
import {
  createInitialCheckpointProofBundle,
  type InitialCheckpointProofBundle,
} from './initial-checkpoint-proof-bundle';
import {
  isLedgerChainGeneration,
  isLedgerNetworkLabel,
  isLedgerRebirthCommitmentFor,
} from './ledger-manifest';
import {
  applyRebirthMembership,
  type RebirthCheckpointReference,
  type RebirthMembership,
} from './rebirth-membership';
import {
  RebirthConflictError,
  assembleRebirthExclusions,
  planRebirthMembership,
  type RebirthChainPoint,
  type RebirthEvidenceReader,
  type RebirthMembershipDecision,
  type RebirthMembershipPlan,
} from './rebirth-membership-plan';
import { RebirthSigningFileError } from './rebirth-signing';
import {
  LEDGER_COLD_PARTITION_MAX_BYTES,
  LEDGER_DERIVED_STATE_MAX_BYTES,
  LEDGER_SIGNER_SET_MAX_BYTES,
  cidOfBytes,
  decodeDerivedState,
  decodeSignerSet,
  encodeDerivedState,
  encodeSignerSet,
} from './state-codec';

/**
 * 來源鏈資料的唯讀讀取埠。四者在資料不存在時回 null；讀取本身失敗時拋出的錯誤原樣往外傳。
 *
 * 讀取埠自己負責等待的時限：本函式不設時限，讀取埠不回應時就一直等。maxBytes 是該類區塊的大小
 * 上限，讀取埠宜在讀入整塊之前就拒絕更大的資料。
 *
 * 讀取埠只認各方法指定的 CIDv1 canonical 寫法：本體、憑證與內容塊為 canonical base32，log head
 * 條目為 canonical base58btc；收到同一個 CID 的其他寫法時視同沒有、回 null。
 *
 * 本體、內容塊與條目交回後，本函式比對內容與 CID、檢查大小上限，不符就記為缺塊，同一個 CID 只讀
 * 一次；所以有多個來源時，每個來源要先自行比對，不符就換下一個來源，否則後面來源的正確副本讀不到。
 * 憑證以本體 CID 查，內容無法以 CID 比對；本函式以 usable 判斷交回的憑證能不能用，不能用就記為
 * 缺 certificate。有多個來源時同樣要先以 usable 篩選，不能用就換下一個來源。
 * {@link combineInitialCheckpointProofSources} 依上述方式串接多個來源。
 */
export interface InitialCheckpointProofSource {
  /** 檢查點本體的 canonical bytes；讀取埠只以本體 CID 的 canonical base32 字串對應內容。 */
  readCheckpointBody(checkpointCid: CID, maxBytes: number): Promise<Uint8Array | null>;
  /**
   * 檢查點憑證的 canonical bytes；讀取埠只以該代本體 CID 的 canonical base32 字串對應。usable
   * 由本函式給出，判斷一份憑證能不能用：不超過 maxBytes、可解碼、指向所查的本體，而且以當代簽署者
   * 驗過簽章（當代簽署者無從得知，或本體的 signer set 不是當代簽署者時不驗簽章，見
   * {@link buildInitialCheckpointProof}）。讀取埠手上有多份副本時，可交回第一份 usable 為 true 的
   * 副本；交回不能用的副本時，本函式視同沒有。
   */
  readCheckpointCertificate(
    checkpointCid: CID,
    maxBytes: number,
    usable: (bytes: Uint8Array) => boolean,
  ): Promise<Uint8Array | null>;
  /**
   * 內容塊：切點狀態、signer set、cold 分區。讀取埠只以該塊 CID 的 canonical base32 字串對應
   * 內容，其他寫法視同沒有；只對應 CIDv1，不限 codec。
   */
  readContentBlock(cid: CID, maxBytes: number): Promise<Uint8Array | null>;
  /**
   * 切點 log head 的條目。讀取埠只以條目 hash 的 canonical base58btc 字串對應內容，其他寫法視同
   * 沒有；只對應 CIDv1，不限 codec。
   */
  readEntryBlock(cid: CID, maxBytes: number): Promise<Uint8Array | null>;
}

/** 推算描述的輸入。 */
export interface BuildInitialCheckpointProofInput {
  readonly sourceLedgerAddress: string;
  /**
   * 來源鏈的創世簽署者：人數 1 或 3～64、每位都是有效的 PeerId、去重且字串嚴格升冪（即
   * isCanonicalSignerList）；必須與第一跳的 signer set 相同。
   */
  readonly sourceGenesisSigners: readonly PeerId[];
  /** 來源鏈的網路標籤。 */
  readonly sourceNetworkLabel: string;
  /** 來源鏈的世代。 */
  readonly sourceChainGeneration: number;
  /** 來源鏈由重生而來時，它所用證明的 commitment；來源世代為 1 時為 null。 */
  readonly sourceRebirthCommitment: string | null;
  /** 切點檢查點本體的 CID。 */
  readonly checkpointCid: CID;
  /** 最小來源時間；不得晚於切點的 timestamp。 */
  readonly sourceMinimumCheckpointTimestamp: Timestamp;
  /** 要變更的名單；省略時沿用切點狀態的治理簽署者。 */
  readonly membership?: RebirthMembershipDecision;
  readonly source: InitialCheckpointProofSource;
}

/** 推算的結果：描述與全驗過的 bundle（bundle 內的描述就是同一份）。 */
export interface BuiltInitialCheckpointProof {
  readonly proof: InitialCheckpointProof;
  readonly bundle: InitialCheckpointProofBundle;
}

/** 推算失敗的固定代碼。 */
export type InitialCheckpointProofBuildFailureCode =
  /** 輸入欄位不合格；不合格的欄位在 field。 */
  | 'invalid-input'
  /**
   * 由切點回走超過 INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS 跳還沒有走到第一段任期，或加上各份證據的
   * 路徑後超過這個跳數。
   */
  | 'too-many-checkpoints'
  /** 回走時某個 CID 的內容相符卻不是合格的檢查點本體。 */
  | 'chain-broken'
  /**
   * 有區塊讀不到，或讀到的內容與 CID 不符、超過該類大小上限；憑證讀不到或讀到的不能用（見
   * {@link InitialCheckpointProofSource.readCheckpointCertificate} 的 usable）也算缺，但本體的
   * signer set 不是在任簽署者的那一跳除外（見 {@link buildInitialCheckpointProof}）。已知缺的列在
   * missing。切點狀態讀不到時，它引用的 cold 分區無從得知，不在列表內。
   */
  | 'blocks-missing'
  /** 第一跳的 signer set 與給的創世簽署者不同；先於缺塊列表丟出。 */
  | 'genesis-signers-mismatch'
  /** 最小來源時間晚於切點的 timestamp。 */
  | 'minimum-after-cut'
  /**
   * 切點狀態、第一跳 signer set，或證據路徑上某一代的下一代 signer set，內容相符卻無法解碼；先於缺塊
   * 列表丟出。
   */
  | 'invalid-block'
  /** 給的衝突組不出重複簽署的證據；原始錯誤在 cause。 */
  | 'conflict-invalid'
  /** 名單內容不符規則；原因在 cause 的 reason。 */
  | 'membership-invalid'
  /** 某一份簽章檔不合格、簽的是另一份內容，或簽署者不能簽這個用途；代碼在 cause 的 code。 */
  | 'signature-rejected'
  /** 背書不足法定數，或有增員沒有交接受簽章；名單、待簽檔與還缺的簽章在 plan。 */
  | 'signatures-missing'
  /** 收齊之後的全驗不過；原始錯誤在 cause。 */
  | 'verification-failed';

/** invalid-input 時不合格的輸入欄位。 */
export type InitialCheckpointProofBuildInputField =
  | 'sourceLedgerAddress'
  | 'sourceGenesisSigners'
  | 'sourceNetworkLabel'
  | 'sourceChainGeneration'
  | 'sourceRebirthCommitment'
  | 'checkpointCid'
  | 'sourceMinimumCheckpointTimestamp';

/** 缺的區塊屬於哪一類。 */
export type InitialCheckpointProofMissingKind =
  'checkpoint' | 'certificate' | 'signer-set' | 'derived-state' | 'log-head' | 'cold-partition';

/** 缺的一塊；certificate 類的 cid 是該代本體的 CID（憑證以本體 CID 查）。 */
export interface InitialCheckpointProofMissingBlock {
  readonly kind: InitialCheckpointProofMissingKind;
  readonly cid: CID;
}

/**
 * 推算失敗；code 為固定代碼。blocks-missing 時 missing 依讀取順序列出已知缺的區塊；invalid-input
 * 時 field 是不合格的欄位（訊息只帶欄位名，不帶值）。
 */
export class InitialCheckpointProofBuildError extends Error {
  /** blocks-missing 時已知缺的區塊；其餘代碼為空。 */
  readonly missing: readonly InitialCheckpointProofMissingBlock[];
  /** invalid-input 時不合格的欄位；其餘代碼為 null。 */
  readonly field: InitialCheckpointProofBuildInputField | null;
  /** signatures-missing 時推算出的名單變更；其餘代碼為 null。 */
  readonly plan: RebirthMembershipPlan | null;

  constructor(
    readonly code: InitialCheckpointProofBuildFailureCode,
    details: {
      readonly missing?: readonly InitialCheckpointProofMissingBlock[];
      readonly field?: InitialCheckpointProofBuildInputField;
      readonly plan?: RebirthMembershipPlan;
    } = {},
    options?: ErrorOptions,
  ) {
    const missing = details.missing ?? [];
    const field = details.field ?? null;
    const detail =
      field !== null ? field : missing.map(({ kind, cid }) => `${kind} ${cid}`).join(', ');
    super(
      `initial checkpoint proof build failed: ${code}${detail === '' ? '' : `: ${detail}`}`,
      options,
    );
    this.name = 'InitialCheckpointProofBuildError';
    this.missing = missing;
    this.field = field;
    this.plan = details.plan ?? null;
  }
}

/** 各類區塊的大小上限，與驗證時取塊的上限相同。 */
const BLOCK_MAX_BYTES: Readonly<Record<InitialCheckpointProofMissingKind, number>> = {
  checkpoint: LEDGER_CONTENT_BLOCK_MAX_BYTES,
  certificate: LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES,
  'signer-set': LEDGER_SIGNER_SET_MAX_BYTES,
  'derived-state': LEDGER_DERIVED_STATE_MAX_BYTES,
  'log-head': LEDGER_CONTENT_BLOCK_MAX_BYTES,
  'cold-partition': LEDGER_COLD_PARTITION_MAX_BYTES,
};

/** 內容與 CID 相符而且不超過大小上限。 */
function acceptableBlock(cid: CID, bytes: Uint8Array, maxBytes: number): boolean {
  return bytes.byteLength <= maxBytes && cidMatchesBytes(cid, bytes);
}

/** 不超過大小上限、可解碼，而且指向這個本體的憑證；簽章不在此驗。 */
function acceptableCertificate(checkpointCid: CID, bytes: Uint8Array, maxBytes: number): boolean {
  if (bytes.byteLength > maxBytes) return false;
  try {
    return decodeCheckpointCertificate(bytes).checkpoint_cid === checkpointCid;
  } catch {
    return false;
  }
}

/**
 * 某一代憑證的 usable：先做形狀檢查，當代簽署者已知時再以 {@link verifyChainCertificate} 驗簽章
 * （含本體的 signer set 與當代簽署者相符、至少法定數份有效簽章）。
 */
function certificateUsability(
  ledgerAddress: string,
  authority: readonly PeerId[] | null,
  checkpointCid: CID,
  checkpoint: LedgerCheckpoint,
  maxBytes: number,
): (bytes: Uint8Array) => boolean {
  return (bytes) => {
    if (!(bytes instanceof Uint8Array) || !acceptableCertificate(checkpointCid, bytes, maxBytes))
      return false;
    if (authority === null) return true;
    try {
      verifyChainCertificate(ledgerAddress, authority, checkpointCid, checkpoint, bytes);
      return true;
    } catch {
      return false;
    }
  };
}

/**
 * 依序串接多個讀取埠：每一次讀取依序問各來源，交回第一份合格的資料，都沒有時回 null。本體、內容
 * 塊與條目要內容與 CID 相符、不超過 maxBytes；憑證要不超過 maxBytes、可解碼、指向所查的本體，
 * 而且呼叫端給的 usable 為 true（{@link buildInitialCheckpointProof} 在當代簽署者已知時以它驗
 * 簽章），所以排在前面的來源交回簽章不對的憑證時，照樣問後面的來源。某個來源拋出錯誤時原樣往外傳，
 * 這一次讀取就此結束，其後的來源不會被問到。
 *
 * @param sources 依優先順序排列的讀取埠。
 * @returns 串接後的讀取埠。
 */
export function combineInitialCheckpointProofSources(
  sources: readonly InitialCheckpointProofSource[],
): InitialCheckpointProofSource {
  const firstAccepted = async (
    read: (source: InitialCheckpointProofSource) => Promise<Uint8Array | null>,
    accept: (bytes: Uint8Array) => boolean,
  ): Promise<Uint8Array | null> => {
    for (const source of sources) {
      const bytes = await read(source);
      if (bytes !== null && accept(bytes)) return bytes;
    }
    return null;
  };
  return {
    readCheckpointBody: (cid, maxBytes) =>
      firstAccepted(
        (source) => source.readCheckpointBody(cid, maxBytes),
        (bytes) => acceptableBlock(cid, bytes, maxBytes),
      ),
    readCheckpointCertificate: (cid, maxBytes, usable) =>
      firstAccepted(
        (source) => source.readCheckpointCertificate(cid, maxBytes, usable),
        (bytes) => acceptableCertificate(cid, bytes, maxBytes) && usable(bytes),
      ),
    readContentBlock: (cid, maxBytes) =>
      firstAccepted(
        (source) => source.readContentBlock(cid, maxBytes),
        (bytes) => acceptableBlock(cid, bytes, maxBytes),
      ),
    readEntryBlock: (cid, maxBytes) =>
      firstAccepted(
        (source) => source.readEntryBlock(cid, maxBytes),
        (bytes) => acceptableBlock(cid, bytes, maxBytes),
      ),
  };
}

/**
 * 單一 CID 的讀取與記帳：讀到、內容相符而且不超過該類上限就收下，否則記為缺的；同一個 CID 只讀
 * 一次。
 */
class BlockCollector {
  /** 讀到而且內容相符的區塊。 */
  readonly blocks = new Map<CID, Uint8Array>();
  /** 缺的區塊，依讀取順序。 */
  readonly missing: InitialCheckpointProofMissingBlock[] = [];
  /** 已讀過的 CID（不論讀到與否）。 */
  private readonly seen = new Set<CID>();

  async read(
    kind: InitialCheckpointProofMissingKind,
    cid: CID,
    reader: (cid: CID, maxBytes: number) => Promise<Uint8Array | null>,
  ): Promise<Uint8Array | null> {
    if (this.seen.has(cid)) return this.blocks.get(cid) ?? null;
    this.seen.add(cid);
    const maxBytes = BLOCK_MAX_BYTES[kind];
    const bytes = await reader(cid, maxBytes);
    if (bytes === null || !acceptableBlock(cid, bytes, maxBytes)) {
      this.missing.push({ kind, cid });
      return null;
    }
    this.blocks.set(cid, bytes);
    return bytes;
  }
}

/** 由下一代 signer set 的 bytes 得出下一代簽署者；沒有 bytes 或不合格時回 null。 */
function nextAuthorityOrNull(nextSignerBytes: Uint8Array | null): readonly PeerId[] | null {
  if (nextSignerBytes === null) return null;
  try {
    return nextChainAuthority(nextSignerBytes);
  } catch {
    return null;
  }
}

function decodeOrReject<T>(code: InitialCheckpointProofBuildFailureCode, decode: () => T): T {
  try {
    return decode();
  } catch (cause) {
    throw new InitialCheckpointProofBuildError(code, {}, { cause });
  }
}

/** 依欄位順序找出第一個不合格的輸入欄位；都合格時回 null。 */
function invalidInputField(
  input: BuildInitialCheckpointProofInput,
): InitialCheckpointProofBuildInputField | null {
  try {
    chainIdFromLedgerAddress(input.sourceLedgerAddress);
  } catch {
    return 'sourceLedgerAddress';
  }
  if (!isCanonicalSignerList(input.sourceGenesisSigners)) return 'sourceGenesisSigners';
  if (!isLedgerNetworkLabel(input.sourceNetworkLabel)) return 'sourceNetworkLabel';
  if (!isLedgerChainGeneration(input.sourceChainGeneration)) return 'sourceChainGeneration';
  if (!isLedgerRebirthCommitmentFor(input.sourceRebirthCommitment, input.sourceChainGeneration))
    return 'sourceRebirthCommitment';
  if (!isCanonicalDagCborCid(input.checkpointCid)) return 'checkpointCid';
  if (
    !Number.isSafeInteger(input.sourceMinimumCheckpointTimestamp) ||
    input.sourceMinimumCheckpointTimestamp < 0
  )
    return 'sourceMinimumCheckpointTimestamp';
  return null;
}

/**
 * 由切點沿 authority_since 回走到第一段任期，每段任期只讀一代：切點，以及較早各段任期的最後一代。
 * 讀不到或內容不符的本體記為缺的並停止回走；切點讀到後立即比對最小來源時間。
 *
 * @returns 由新到舊的各跳；最後一項的 authority_since 為 null 時代表走到了第一段任期。
 */
async function walkBack(
  input: BuildInitialCheckpointProofInput,
  collector: BlockCollector,
): Promise<{ readonly cid: CID; readonly body: LedgerCheckpoint }[]> {
  const jumps: { readonly cid: CID; readonly body: LedgerCheckpoint }[] = [];
  let cursor: CID | null = input.checkpointCid;
  while (cursor !== null) {
    if (jumps.length === INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS)
      throw new InitialCheckpointProofBuildError('too-many-checkpoints');
    const cid: CID = cursor;
    const bytes = await collector.read('checkpoint', cid, (key, maxBytes) =>
      input.source.readCheckpointBody(key, maxBytes),
    );
    if (bytes === null) break;
    const body = decodeOrReject('chain-broken', () => decodeCheckpointBody(cid, bytes));
    if (jumps.length === 0 && input.sourceMinimumCheckpointTimestamp > body.timestamp)
      throw new InitialCheckpointProofBuildError('minimum-after-cut');
    jumps.push({ cid, body });
    cursor = body.authority_since;
  }
  return jumps;
}

/** 由來源鏈收齊的資料：各跳、切點與切點狀態。 */
interface CollectedSourceChain {
  readonly collector: BlockCollector;
  /** 由舊到新的各跳。 */
  readonly hops: readonly RebirthCheckpointReference[];
  /** 創世與各跳之後在任的簽署者，以本體 CID 為鍵（創世為 null）。 */
  readonly points: ReadonlyMap<CID | null, RebirthChainPoint>;
  readonly cut: { readonly cid: CID; readonly body: LedgerCheckpoint };
  readonly state: DerivedState;
}

/**
 * 收齊沿用名單時驗證會讀到的全部區塊。
 *
 * 描述的 hops 由切點沿 authority_since 回走得出：較早各段任期的最後一代，加上切點；其他各代不讀取。
 * 憑證 CID 由讀到的憑證 bytes 算出。來源帳本位址與決定它的四個欄位是否相符由全驗回報
 * （verification-failed）。
 *
 * 每一跳的憑證在收下之前先以在任簽署者驗簽章：第一跳用 sourceGenesisSigners，之後每一跳用前一跳本體
 * 的 next_signer_set_cid 所指的集合。驗不過的憑證視同沒有，記為缺 certificate。在任簽署者無從得知
 * 時（回走沒有到第一段任期，或前一跳的下一代 signer set 缺塊、不合格），該跳憑證只做形狀檢查；這些
 * 情形下推算會以 blocks-missing 或 verification-failed 失敗。
 *
 * 某一跳本體的 signer_set_cid 不等於在任簽署者的 signer set CID 時，本體本身沒有接上前一跳的簽署者，
 * 任何憑證都過不了全驗；這一跳的憑證只做形狀檢查，讀不到或不合格也不記為缺 certificate。其餘區塊
 * 都收齊時由全驗以 verification-failed 回報，原因是 signer set 沒有接上來源簽署者（憑證讀不到時，
 * 描述以本體 CID 填在憑證 CID 的位置，全驗在取憑證之前就先拒絕）；第一跳的情形由創世簽署者比對以
 * genesis-signers-mismatch 回報，第一跳 signer set 讀不到時則只列缺 signer-set。
 *
 * 能讀的都讀過之後才回報缺塊，所以缺塊列表涵蓋這一次能得知的全部缺塊，但有三個限度：回走在缺的
 * 本體處停止，更早各跳的區塊不在列表內；切點狀態讀不到時，它引用的 cold 分區無從得知，也不在列表
 * 內；切點狀態或第一跳 signer set 無法解碼、創世簽署者不符時，這些錯誤先丟出，看不到缺塊列表。
 *
 * @param input 來源帳本位址與決定它的欄位、切點、最小來源時間與讀取埠。
 * @returns 收齊的資料。
 * @throws {InitialCheckpointProofBuildError} 輸入或資料不合格，或有區塊讀不到時。
 */
async function collectSourceChain(
  input: BuildInitialCheckpointProofInput,
): Promise<CollectedSourceChain> {
  const field = invalidInputField(input);
  if (field !== null) throw new InitialCheckpointProofBuildError('invalid-input', { field });
  const collector = new BlockCollector();
  const jumps = (await walkBack(input, collector)).reverse();
  const readContentBlock = (cid: CID, maxBytes: number): Promise<Uint8Array | null> =>
    input.source.readContentBlock(cid, maxBytes);
  const readEntryBlock = (cid: CID, maxBytes: number): Promise<Uint8Array | null> =>
    input.source.readEntryBlock(cid, maxBytes);

  const hops: RebirthCheckpointReference[] = [];
  // 在任簽署者：回走到了第一段任期時，第一跳取創世簽署者，之後每一跳取前一跳的下一代 signer set；
  // 無從得知時為 null（回走沒有到第一段任期、前一跳的下一代 signer set 缺或不合格）。
  let authority: readonly PeerId[] | null =
    jumps[0]?.body.authority_since === null ? input.sourceGenesisSigners : null;
  const points = new Map<CID | null, RebirthChainPoint>([
    [null, { authority: input.sourceGenesisSigners }],
  ]);
  for (const { cid, body } of jumps) {
    // 本體的 signer set 不是在任簽署者時，任何憑證都過不了全驗；這一跳的憑證不列為缺，由全驗或
    // 第一跳的創世簽署者比對回報。
    const anchored =
      authority === null || body.signer_set_cid === cidOfBytes(encodeSignerSet(new Set(authority)));
    const usable = certificateUsability(
      input.sourceLedgerAddress,
      anchored ? authority : null,
      cid,
      body,
      BLOCK_MAX_BYTES.certificate,
    );
    const certificate = await input.source.readCheckpointCertificate(
      cid,
      BLOCK_MAX_BYTES.certificate,
      usable,
    );
    let certificateCid = cid;
    if (certificate === null || !usable(certificate)) {
      if (anchored) collector.missing.push({ kind: 'certificate', cid });
    } else {
      certificateCid = cidOfBytes(certificate);
      collector.blocks.set(certificateCid, certificate);
    }
    hops.push({ checkpointCid: cid, certificateCid });
    await collector.read('signer-set', body.signer_set_cid, readContentBlock);
    const nextSignerBytes = await collector.read(
      'signer-set',
      body.next_signer_set_cid,
      readContentBlock,
    );
    authority = nextAuthorityOrNull(nextSignerBytes);
    if (authority !== null) points.set(cid, { authority });
  }

  // 切點讀不到時 jumps 為空；只要讀到切點，就算更早的本體缺了也照樣讀切點的狀態與條目。
  const cut = jumps.at(-1);
  let state: DerivedState | null = null;
  if (cut !== undefined) {
    const stateBytes = await collector.read(
      'derived-state',
      cut.body.derived_state_cid,
      readContentBlock,
    );
    for (const headCid of cut.body.log_head_cids)
      await collector.read('log-head', headCid, readEntryBlock);
    if (stateBytes !== null) {
      state = decodeOrReject('invalid-block', () => decodeDerivedState(stateBytes));
      for (const partitionCid of state.coldMatchPartitions.values())
        await collector.read('cold-partition', partitionCid, readContentBlock);
    }
  }
  const genesis = jumps[0];
  const genesisSignerBytes =
    genesis?.body.authority_since === null
      ? collector.blocks.get(genesis.body.signer_set_cid)
      : undefined;
  if (genesisSignerBytes !== undefined) {
    const genesisSigners = [
      ...decodeOrReject('invalid-block', () => decodeSignerSet(genesisSignerBytes)),
    ].sort();
    if (genesisSigners.join('\0') !== input.sourceGenesisSigners.join('\0'))
      throw new InitialCheckpointProofBuildError('genesis-signers-mismatch');
  }
  // 讀不到切點、切點狀態或任何一跳的本體時，缺的那一塊必定已在列表內。
  if (collector.missing.length > 0)
    throw new InitialCheckpointProofBuildError('blocks-missing', { missing: collector.missing });
  return { collector, hops, points, cut: cut!, state: state! };
}

/** 切點狀態的治理簽署者，去除重複後字串升冪。 */
const baseSignersOf = (state: DerivedState): PeerId[] =>
  [...new Set<PeerId>(state.economyConfig.governanceSigners)].sort();

/** 以名單變更組出描述與 bundle 並全驗；變更名單時，套用後的起始狀態一併收進區塊表。 */
async function assembleVerifiedProof(
  input: BuildInitialCheckpointProofInput,
  { collector, hops, cut, state }: CollectedSourceChain,
  membership: RebirthMembership,
  targetGovernanceSigners: readonly PeerId[],
): Promise<BuiltInitialCheckpointProof> {
  let initialStateCid = cut.body.derived_state_cid;
  if (membership.mode !== 'carried') {
    const bytes = encodeDerivedState(
      applyRebirthMembership(state, membership, targetGovernanceSigners),
    );
    initialStateCid = cidOfBytes(bytes);
    collector.blocks.set(initialStateCid, bytes);
  }
  const core: Omit<InitialCheckpointProof, 'commitment'> = {
    version: INITIAL_CHECKPOINT_PROOF_VERSION,
    sourceLedgerAddress: input.sourceLedgerAddress,
    sourceChainId: chainIdFromLedgerAddress(input.sourceLedgerAddress),
    sourceNetworkLabel: input.sourceNetworkLabel,
    sourceChainGeneration: input.sourceChainGeneration,
    sourceGenesisSigners: [...input.sourceGenesisSigners],
    sourceRebirthCommitment: input.sourceRebirthCommitment,
    membership,
    targetChainGeneration: input.sourceChainGeneration + 1,
    targetGovernanceSigners: [...targetGovernanceSigners],
    hops,
    checkpointCid: cut.cid,
    initialStateCid,
    derivedStateCid: cut.body.derived_state_cid,
    signerSetCid: cut.body.signer_set_cid,
    sourceCheckpointTimestamp: cut.body.timestamp,
    sourceMinimumCheckpointTimestamp: input.sourceMinimumCheckpointTimestamp,
    sourceConfigEpoch: state.economyConfig.epoch,
  };
  const proof: InitialCheckpointProof = {
    ...core,
    commitment: initialCheckpointProofCommitment(core),
  };
  let bundle: InitialCheckpointProofBundle;
  try {
    bundle = await createInitialCheckpointProofBundle(proof, {
      get: (cid) => Promise.resolve(collector.blocks.get(cid) ?? null),
    });
  } catch (cause) {
    throw new InitialCheckpointProofBuildError('verification-failed', {}, { cause });
  }
  return { proof, bundle };
}

/** 組證據時的讀取端：讀到的區塊收進同一份區塊表，讀不到或不能用的記為缺的。 */
function evidenceReaderOf(
  input: BuildInitialCheckpointProofInput,
  collector: BlockCollector,
): RebirthEvidenceReader {
  return {
    checkpoint: async (checkpointCid) => {
      const bytes = await collector.read('checkpoint', checkpointCid, (cid, maxBytes) =>
        input.source.readCheckpointBody(cid, maxBytes),
      );
      return bytes === null
        ? null
        : decodeOrReject('chain-broken', () => decodeCheckpointBody(checkpointCid, bytes));
    },
    certificate: async (checkpointCid, body, authority) => {
      const maxBytes = BLOCK_MAX_BYTES.certificate;
      const usable = certificateUsability(
        input.sourceLedgerAddress,
        authority,
        checkpointCid,
        body,
        maxBytes,
      );
      const bytes = await input.source.readCheckpointCertificate(checkpointCid, maxBytes, usable);
      if (bytes === null || !usable(bytes)) {
        collector.missing.push({ kind: 'certificate', cid: checkpointCid });
        return null;
      }
      const certificateCid = cidOfBytes(bytes);
      collector.blocks.set(certificateCid, bytes);
      return {
        certificateCid,
        signers: decodeCheckpointCertificate(bytes).signatures.map(({ signer }) => signer),
      };
    },
    nextAuthority: async (body) => {
      const bytes = await collector.read('signer-set', body.next_signer_set_cid, (cid, maxBytes) =>
        input.source.readContentBlock(cid, maxBytes),
      );
      return bytes === null
        ? null
        : decodeOrReject('invalid-block', () => nextChainAuthority(bytes));
    },
  };
}

/** 由決定內容推算名單變更；證據的區塊收進 collected 的區塊表。 */
async function planMembership(
  input: BuildInitialCheckpointProofInput,
  collected: CollectedSourceChain,
  decision: RebirthMembershipDecision,
): Promise<RebirthMembershipPlan> {
  const { collector, hops, points, cut, state } = collected;
  const baseSigners = baseSignersOf(state);
  try {
    const exclusions = await assembleRebirthExclusions({
      sourceLedgerAddress: input.sourceLedgerAddress,
      conflicts: decision.conflicts,
      votes: decision.votes,
      baseSigners,
      points,
      maxPathJumps: INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS - hops.length,
      reader: evidenceReaderOf(input, collector),
    });
    if (exclusions === null)
      throw new InitialCheckpointProofBuildError('blocks-missing', { missing: collector.missing });
    return planRebirthMembership(decision, exclusions, {
      sourceChainId: chainIdFromLedgerAddress(input.sourceLedgerAddress),
      checkpointCid: cut.cid,
      targetChainGeneration: input.sourceChainGeneration + 1,
      networkLabel: input.sourceNetworkLabel,
      baseSigners,
    });
  } catch (cause) {
    if (cause instanceof RebirthConflictError)
      throw new InitialCheckpointProofBuildError(cause.code, {}, { cause });
    if (cause instanceof RebirthSigningFileError)
      throw new InitialCheckpointProofBuildError('signature-rejected', {}, { cause });
    throw cause;
  }
}

/**
 * 推算名單變更並交回名單、待簽檔與還缺的簽章，供收集簽章時使用；不組出描述。來源鏈先以沿用名單全驗
 * 一次，所以交回的待簽檔都來自驗過的切點。
 *
 * @param input 與 {@link buildInitialCheckpointProof} 相同，另必須給決定內容。
 * @returns 名單變更；名單內容不符規則時 rejection 不為 null。
 * @throws {InitialCheckpointProofBuildError} 推算或來源鏈的全驗失敗，或某一份簽章檔被拒時。
 */
export async function planInitialCheckpointProofMembership(
  input: BuildInitialCheckpointProofInput & { readonly membership: RebirthMembershipDecision },
): Promise<RebirthMembershipPlan> {
  const collected = await collectSourceChain(input);
  await assembleVerifiedProof(
    input,
    collected,
    { mode: 'carried' },
    baseSignersOf(collected.state),
  );
  return planMembership(input, collected, input.membership);
}

/**
 * 由來源鏈資料推算來源檢查點證明的描述，收齊驗證會讀到的全部區塊，並經
 * {@link createInitialCheckpointProofBundle} 全驗後交回。
 *
 * 沒有給決定內容時目標簽署者取自切點狀態的治理簽署者。給了決定內容時，來源鏈先以沿用名單全驗一次，
 * 再由衝突與投票組出證據、核對簽章檔、算出目標名單與套用後的起始狀態；證據的區塊讀不到時同樣以
 * blocks-missing 回報。
 *
 * @param input 來源帳本位址與決定它的欄位、切點、最小來源時間、決定內容與讀取埠。
 * @returns 描述與 bundle。
 * @throws {InitialCheckpointProofBuildError} 推算或全驗失敗，或簽章沒有收齊時。
 */
export async function buildInitialCheckpointProof(
  input: BuildInitialCheckpointProofInput,
): Promise<BuiltInitialCheckpointProof> {
  const collected = await collectSourceChain(input);
  const carried = await assembleVerifiedProof(
    input,
    collected,
    { mode: 'carried' },
    baseSignersOf(collected.state),
  );
  if (input.membership === undefined) return carried;
  const plan = await planMembership(input, collected, input.membership);
  if (plan.rejection !== null)
    throw new InitialCheckpointProofBuildError('membership-invalid', {}, { cause: plan.rejection });
  if (plan.membership === null)
    throw new InitialCheckpointProofBuildError('signatures-missing', { plan });
  return assembleVerifiedProof(input, collected, plan.membership, plan.targetGovernanceSigners);
}
