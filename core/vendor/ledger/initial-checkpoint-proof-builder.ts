/**
 * 由來源鏈的資料推算來源檢查點證明的描述並收齊驗證會讀到的區塊（純函式，只經呼叫端給的讀取埠
 * 讀資料）。
 *
 * 由操作者指定的只有切點、最小來源時間，以及來源帳本位址與來源創世簽署者（取自來源鏈的設定）；
 * 其餘欄位都由資料推算。結果一律經 {@link createInitialCheckpointProofBundle} 全驗之後才交回，
 * 所以讀取埠與本函式都不需被信任。
 */
import type { CID, PeerId, Timestamp } from '@open4wd/interfaces';
import { chainIdFromLedgerAddress } from './chain-identity';
import { LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES, decodeCheckpointCertificate } from './checkpoint';
import { decodeCheckpointBody } from './checkpoint-body';
import {
  isCanonicalContentCid,
  isCanonicalSignerList,
  nextChainAuthority,
  verifyChainCertificate,
} from './checkpoint-chain';
import { LEDGER_CONTENT_BLOCK_MAX_BYTES, cidMatchesBytes } from './content-cid';
import type { DerivedState } from './derived-state';
import type { LedgerCheckpoint } from './events';
import {
  INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS,
  initialCheckpointProofCommitment,
  type InitialCheckpointProof,
} from './initial-checkpoint-proof';
import {
  createInitialCheckpointProofBundle,
  type InitialCheckpointProofBundle,
} from './initial-checkpoint-proof-bundle';
import {
  LEDGER_COLD_PARTITION_MAX_BYTES,
  LEDGER_DERIVED_STATE_MAX_BYTES,
  LEDGER_SIGNER_SET_MAX_BYTES,
  cidOfBytes,
  decodeDerivedState,
  decodeSignerSet,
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
   * isCanonicalSignerList）；必須與第一代的 signer set 相同。
   */
  readonly sourceGenesisSigners: readonly PeerId[];
  /** 切點檢查點本體的 CID。 */
  readonly checkpointCid: CID;
  /** 最小來源時間；不得晚於切點的 timestamp。 */
  readonly sourceMinimumCheckpointTimestamp: Timestamp;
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
  /** 由切點回走超過 INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS 代仍未到第一代。 */
  | 'too-many-checkpoints'
  /** 回走時某個 CID 的內容相符卻不是合格的檢查點本體。 */
  | 'chain-broken'
  /**
   * 有區塊讀不到，或讀到的內容與 CID 不符、超過該類大小上限；憑證讀不到或讀到的不能用（見
   * {@link InitialCheckpointProofSource.readCheckpointCertificate} 的 usable）也算缺，但本體的
   * signer set 不是當代簽署者的那一代除外（見 {@link buildInitialCheckpointProof}）。已知缺的列在
   * missing。切點狀態讀不到時，它引用的 cold 分區無從得知，不在列表內。
   */
  | 'blocks-missing'
  /** 第一代的 signer set 與給的創世簽署者不同；先於缺塊列表丟出。 */
  | 'genesis-signers-mismatch'
  /** 最小來源時間晚於切點的 timestamp。 */
  | 'minimum-after-cut'
  /** 切點狀態或第一代 signer set 的內容相符卻無法解碼；先於缺塊列表丟出。 */
  | 'invalid-block'
  /** 收齊之後的全驗不過；原始錯誤在 cause。 */
  | 'verification-failed';

/** invalid-input 時不合格的輸入欄位。 */
export type InitialCheckpointProofBuildInputField =
  | 'sourceLedgerAddress'
  | 'sourceGenesisSigners'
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

  constructor(
    readonly code: InitialCheckpointProofBuildFailureCode,
    details: {
      readonly missing?: readonly InitialCheckpointProofMissingBlock[];
      readonly field?: InitialCheckpointProofBuildInputField;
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
  if (!isCanonicalContentCid(input.checkpointCid)) return 'checkpointCid';
  if (
    !Number.isSafeInteger(input.sourceMinimumCheckpointTimestamp) ||
    input.sourceMinimumCheckpointTimestamp < 0
  )
    return 'sourceMinimumCheckpointTimestamp';
  return null;
}

/**
 * 由切點沿 previous_checkpoint_cid 回走到第一代。讀不到或內容不符的本體記為缺的並停止回走；
 * 切點讀到後立即比對最小來源時間。
 *
 * @returns 由新到舊的各代；最後一項的 previous 為 null 時代表走到了第一代。
 */
async function walkBack(
  input: BuildInitialCheckpointProofInput,
  collector: BlockCollector,
): Promise<{ readonly cid: CID; readonly body: LedgerCheckpoint }[]> {
  const generations: { readonly cid: CID; readonly body: LedgerCheckpoint }[] = [];
  let cursor: CID | null = input.checkpointCid;
  while (cursor !== null) {
    if (generations.length === INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS)
      throw new InitialCheckpointProofBuildError('too-many-checkpoints');
    const cid: CID = cursor;
    const bytes = await collector.read('checkpoint', cid, (key, maxBytes) =>
      input.source.readCheckpointBody(key, maxBytes),
    );
    if (bytes === null) break;
    const body = decodeOrReject('chain-broken', () => decodeCheckpointBody(cid, bytes));
    if (generations.length === 0 && input.sourceMinimumCheckpointTimestamp > body.timestamp)
      throw new InitialCheckpointProofBuildError('minimum-after-cut');
    generations.push({ cid, body });
    cursor = body.previous_checkpoint_cid;
  }
  return generations;
}

/**
 * 由來源鏈資料推算來源檢查點證明的描述，收齊驗證會讀到的全部區塊，並經
 * {@link createInitialCheckpointProofBundle} 全驗後交回。
 *
 * 描述的目標簽署者取自切點狀態的治理簽署者（去除重複後字串升冪）；憑證 CID 由讀到的憑證 bytes 算出。
 *
 * 每一代的憑證在收下之前先以當代簽署者驗簽章：第一代用 sourceGenesisSigners，之後每代用前一代本體
 * 的 next_signer_set_cid 所指的集合。驗不過的憑證視同沒有，記為缺 certificate。當代簽署者無從得知
 * 時（回走沒有到第一代，或前一代的下一代 signer set 缺塊、不合格），該代憑證只做形狀檢查；這些
 * 情形下推算本來就會以 blocks-missing 或 verification-failed 失敗。
 *
 * 某一代本體的 signer_set_cid 不等於當代簽署者的 signer set CID 時，本體本身沒有接上上一代的簽署者，
 * 任何憑證都過不了全驗；這一代的憑證只做形狀檢查，讀不到或不合格也不記為缺 certificate。其餘區塊
 * 都收齊時由全驗以 verification-failed 回報（憑證讀到時原因是 signer set 沒有接上來源簽署者；讀不
 * 到時原因是描述的憑證數與代數不符）；第一代的情形由創世簽署者比對以 genesis-signers-mismatch 回報，
 * 第一代 signer set 讀不到時則只列缺 signer-set。
 *
 * 能讀的都讀過之後才回報缺塊，所以缺塊列表涵蓋這一次能得知的全部缺塊，但有三個限度：回走在缺的
 * 本體處停止，更早各代的區塊不在列表內；切點狀態讀不到時，它引用的 cold 分區無從得知，也不在列表
 * 內；切點狀態或第一代 signer set 無法解碼、創世簽署者不符時，這些錯誤先丟出，看不到缺塊列表。
 *
 * @param input 來源帳本位址、來源創世簽署者、切點、最小來源時間與讀取埠。
 * @returns 描述與 bundle。
 * @throws {InitialCheckpointProofBuildError} 推算或全驗失敗時。
 */
export async function buildInitialCheckpointProof(
  input: BuildInitialCheckpointProofInput,
): Promise<BuiltInitialCheckpointProof> {
  const field = invalidInputField(input);
  if (field !== null) throw new InitialCheckpointProofBuildError('invalid-input', { field });
  const collector = new BlockCollector();
  const generations = (await walkBack(input, collector)).reverse();
  const readContentBlock = (cid: CID, maxBytes: number): Promise<Uint8Array | null> =>
    input.source.readContentBlock(cid, maxBytes);
  const readEntryBlock = (cid: CID, maxBytes: number): Promise<Uint8Array | null> =>
    input.source.readEntryBlock(cid, maxBytes);

  const certificateCids: CID[] = [];
  // 當代簽署者：回走到了第一代時，第一代取創世簽署者，之後每代取前一代的下一代 signer set；
  // 無從得知時為 null（回走沒有到第一代、前一代的下一代 signer set 缺或不合格）。
  let authority: readonly PeerId[] | null =
    generations[0]?.body.previous_checkpoint_cid === null ? input.sourceGenesisSigners : null;
  for (const { cid, body } of generations) {
    // 本體的 signer set 不是當代簽署者時，任何憑證都過不了全驗；這一代的憑證不列為缺，由全驗或
    // 第一代的創世簽署者比對回報。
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
    if (certificate === null || !usable(certificate)) {
      if (anchored) collector.missing.push({ kind: 'certificate', cid });
    } else {
      const certificateCid = cidOfBytes(certificate);
      collector.blocks.set(certificateCid, certificate);
      certificateCids.push(certificateCid);
    }
    await collector.read('signer-set', body.signer_set_cid, readContentBlock);
    const nextSignerBytes = await collector.read(
      'signer-set',
      body.next_signer_set_cid,
      readContentBlock,
    );
    authority = nextAuthorityOrNull(nextSignerBytes);
  }

  // 切點讀不到時 generations 為空；只要讀到切點，就算更早的本體缺了也照樣讀切點的狀態與條目。
  const cut = generations.at(-1);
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
  const genesis = generations[0];
  const genesisSignerBytes =
    genesis?.body.previous_checkpoint_cid === null
      ? collector.blocks.get(genesis.body.signer_set_cid)
      : undefined;
  if (genesisSignerBytes !== undefined) {
    const genesisSigners = [
      ...decodeOrReject('invalid-block', () => decodeSignerSet(genesisSignerBytes)),
    ].sort();
    if (genesisSigners.join('\0') !== input.sourceGenesisSigners.join('\0'))
      throw new InitialCheckpointProofBuildError('genesis-signers-mismatch');
  }
  // 讀不到切點、切點狀態或任何一代的本體時，缺的那一塊必定已在列表內。
  if (collector.missing.length > 0)
    throw new InitialCheckpointProofBuildError('blocks-missing', { missing: collector.missing });
  const target = cut!;
  const targetState = state!;

  const sourceChainId = chainIdFromLedgerAddress(input.sourceLedgerAddress);
  const core: Omit<InitialCheckpointProof, 'commitment'> = {
    version: 1,
    sourceLedgerAddress: input.sourceLedgerAddress,
    sourceChainId,
    sourceGenesisSigners: [...input.sourceGenesisSigners],
    targetGovernanceSigners: [
      ...new Set<PeerId>(targetState.economyConfig.governanceSigners),
    ].sort(),
    checkpointChainCids: generations.map(({ cid }) => cid),
    checkpointCertificateCids: certificateCids,
    checkpointCid: target.cid,
    initialStateCid: target.body.derived_state_cid,
    derivedStateCid: target.body.derived_state_cid,
    signerSetCid: target.body.signer_set_cid,
    sourceCheckpointTimestamp: target.body.timestamp,
    sourceMinimumCheckpointTimestamp: input.sourceMinimumCheckpointTimestamp,
    sourceConfigEpoch: targetState.economyConfig.epoch,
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
