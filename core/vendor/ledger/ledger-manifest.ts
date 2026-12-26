/**
 * 帳本 OrbitDB manifest 的本機自算：Open4WD 帳本的 access manifest 內容固定，database manifest 的內容由
 * 部署的信任根（創世治理簽署者、網路標籤、世代、來源檢查點證明的 commitment）決定；兩個塊與帳本位址
 * 可以不靠任何對等節點在本機算出。
 *
 * - access manifest：`{ type, version, write, admission }`，由 ledger-access-controller 在以名稱建立帳本
 *   時寫入，以 exact address 開庫時逐欄比對。
 * - database manifest：`{ name, type, accessController, meta }`，與 @orbitdb/core 4.0.0 的 manifest-store
 *   以名稱建立資料庫並傳入 meta 時寫入的內容相同。
 * - meta：`{ v, governanceSigners, networkLabel, chainGeneration, rebirthCommitment }`
 *   （{@link ledgerTrustRootMeta}）。信任根任一欄不同，位址就不同；名單與世代相同而來源檢查點證明不同
 *   的兩條鏈，位址也不同。
 *
 * 兩者都以 dag-cbor 編碼、sha256 雜湊，CID 以 base58btc 字串表示；帳本位址為 `/orbitdb/<database CID>`。
 * OrbitDB 升級或開庫時傳入的參數改變而使以名稱建立的位址不同時，ledger-manifest.spec 會失敗。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58btc } from 'multiformats/bases/base58';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';

/** OrbitDB 註冊 Open4WD ledger access controller 使用的型別名稱。 */
export const OPEN4WD_LEDGER_ACCESS_TYPE = 'open4wd-ledger';
/** Access manifest 宣告 canonical admission scheme 的型別名稱。 */
export const OPEN4WD_LEDGER_ADMISSION_TYPE = 'open4wd-ledger-admission-v1';
/** Access manifest 的版本。 */
export const OPEN4WD_LEDGER_ACCESS_VERSION = 1;
/** 固定的公開寫入政策；每筆仍須通過 identity 驗證與 admission。 */
export const OPEN4WD_LEDGER_WRITE_POLICY = Object.freeze(['*'] as const);
/** 帳本資料庫名稱；只在明確 genesis（以名稱建立）時使用。 */
export const LEDGER_DATABASE_NAME = 'open4wd-ledger';
/** 帳本資料庫的 OrbitDB 型別。 */
export const LEDGER_DATABASE_TYPE = 'events';

/** database manifest 的 meta 版本。 */
export const LEDGER_TRUST_ROOT_META_VERSION = 1;
/** 來源檢查點證明 commitment 的格式：64 個小寫十六進位字元。 */
export const LEDGER_REBIRTH_COMMITMENT_PATTERN = /^[0-9a-f]{64}$/u;
/** 網路標籤的格式：小寫英數開頭，其後為小寫英數或連字號，全長 1 到 32 字元。 */
export const LEDGER_NETWORK_LABEL_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u;
/** 簽署者字串的格式：一個以上的可見 ASCII 字元（0x21 到 0x7e），不含空白與控制字元。 */
export const LEDGER_TRUST_ROOT_SIGNER_PATTERN = /^[\x21-\x7e]+$/u;
/** 要求的帳本位址或開出的帳本 meta 與本機信任根不符時的錯誤代碼。 */
export const LEDGER_TRUST_ROOT_MISMATCH = 'ledger-trust-root-mismatch';

const SHA2_256_CODE = 0x12;

/** 決定帳本位址的部署信任根。 */
export interface LedgerTrustRoot {
  /** 創世治理簽署者的 PeerId；順序與重複不影響位址。鏈重生時是新鏈的目標簽署者。 */
  readonly governanceSigners: readonly string[];
  /** 網路標籤，格式見 {@link LEDGER_NETWORK_LABEL_PATTERN}。 */
  readonly networkLabel: string;
  /** 鏈的世代：創世為 1，每次鏈重生加 1。 */
  readonly chainGeneration: number;
  /**
   * 這條鏈起算所用的來源檢查點證明的 commitment，格式見 {@link LEDGER_REBIRTH_COMMITMENT_PATTERN}。
   * 世代 1 必為 null，世代 2 以上必有值。
   */
  readonly rebirthCommitment: string | null;
}

/** database manifest 的 meta 內容。 */
export interface LedgerTrustRootMeta {
  readonly v: typeof LEDGER_TRUST_ROOT_META_VERSION;
  /** 去重後依字串的位元組序遞增排列。 */
  readonly governanceSigners: readonly string[];
  readonly networkLabel: string;
  readonly chainGeneration: number;
  readonly rebirthCommitment: string | null;
}

/**
 * 要求的帳本位址不是由本機信任根算出的位址，或開出的帳本 meta 與本機信任根不同（包含沒有 meta）時
 * 拋出。
 */
export class LedgerTrustRootMismatchError extends Error {
  readonly code = LEDGER_TRUST_ROOT_MISMATCH;
  constructor() {
    super('ledger address or manifest meta does not match the local trust root');
    this.name = 'LedgerTrustRootMismatchError';
  }
}

/**
 * 判斷字串是否為合格的網路標籤。
 *
 * @param value 候選值。
 * @returns 合格時為 true。
 */
export function isLedgerNetworkLabel(value: unknown): value is string {
  return typeof value === 'string' && LEDGER_NETWORK_LABEL_PATTERN.test(value);
}

/**
 * 判斷數值是否為合格的世代（正的安全整數）。
 *
 * @param value 候選值。
 * @returns 合格時為 true。
 */
export function isLedgerChainGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/**
 * 判斷值是否為合格的簽署者字串（格式見 {@link LEDGER_TRUST_ROOT_SIGNER_PATTERN}）。
 *
 * @param value 候選值。
 * @returns 合格時為 true。
 */
export function isLedgerTrustRootSigner(value: unknown): value is string {
  return typeof value === 'string' && LEDGER_TRUST_ROOT_SIGNER_PATTERN.test(value);
}

/**
 * 判斷 rebirthCommitment 與世代是否相配：世代 1 必為 null；世代 2 以上必為合格式的 commitment。
 *
 * @param value 候選值。
 * @param chainGeneration 合格的世代。
 * @returns 相配時為 true。
 */
export function isLedgerRebirthCommitmentFor(
  value: unknown,
  chainGeneration: number,
): value is string | null {
  return chainGeneration === 1
    ? value === null
    : typeof value === 'string' && LEDGER_REBIRTH_COMMITMENT_PATTERN.test(value);
}

/**
 * 由信任根算出 database manifest 的 meta：簽署者去重後依字串的位元組序遞增排列，其餘欄位原樣。
 * 簽署者只接受可見 ASCII 字元，所以字串的預設排序（UTF-16 code unit 序）就是位元組序。
 *
 * @param trustRoot 部署的信任根。
 * @returns meta 內容。
 * @throws {TypeError} 簽署者不是可見 ASCII 字串、網路標籤不合格式、世代不是正的安全整數，或
 *   rebirthCommitment 與世代不相配（見 {@link isLedgerRebirthCommitmentFor}）時。
 */
export function ledgerTrustRootMeta(trustRoot: LedgerTrustRoot): LedgerTrustRootMeta {
  const signers: unknown = trustRoot.governanceSigners;
  if (!Array.isArray(signers) || !signers.every(isLedgerTrustRootSigner))
    throw new TypeError('invalid ledger trust root governance signers');
  if (!isLedgerNetworkLabel(trustRoot.networkLabel))
    throw new TypeError('invalid ledger trust root network label');
  if (!isLedgerChainGeneration(trustRoot.chainGeneration))
    throw new TypeError('invalid ledger trust root chain generation');
  if (!isLedgerRebirthCommitmentFor(trustRoot.rebirthCommitment, trustRoot.chainGeneration))
    throw new TypeError('invalid ledger trust root rebirth commitment');
  return Object.freeze({
    v: LEDGER_TRUST_ROOT_META_VERSION,
    governanceSigners: Object.freeze([...new Set(signers as string[])].sort()),
    networkLabel: trustRoot.networkLabel,
    chainGeneration: trustRoot.chainGeneration,
    rebirthCommitment: trustRoot.rebirthCommitment,
  });
}

/**
 * 判斷帳本的 meta 是否與預期的逐欄相同：一般物件、恰好五個自有欄位，簽署者逐項相同且順序相同。
 * 只看自有欄位（含 Symbol 鍵與不可列舉的欄位）；prototype 不是 Object.prototype 或 null 的值一律
 * 不算相同。簽署者由預期的一側逐項比對，所以有空位的陣列不算相同。
 *
 * @param value 開出的帳本 meta。
 * @param expected 由本機信任根算出的 meta。
 * @returns 逐欄相同時為 true。
 */
export function ledgerTrustRootMetaMatches(value: unknown, expected: LedgerTrustRootMeta): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const record = value as Record<string, unknown>;
  if (
    Reflect.ownKeys(record).length !== 5 ||
    !['v', 'governanceSigners', 'networkLabel', 'chainGeneration', 'rebirthCommitment'].every(
      (key) => Object.hasOwn(record, key),
    )
  )
    return false;
  const signers = record['governanceSigners'];
  return (
    record['v'] === expected.v &&
    record['networkLabel'] === expected.networkLabel &&
    record['chainGeneration'] === expected.chainGeneration &&
    record['rebirthCommitment'] === expected.rebirthCommitment &&
    Array.isArray(signers) &&
    signers.length === expected.governanceSigners.length &&
    expected.governanceSigners.every((signer, index) => signer === signers[index])
  );
}

/** 一個 manifest 塊：CID 的 base58btc 字串與 canonical bytes。 */
export interface LedgerManifestBlock {
  readonly hash: string;
  readonly bytes: Uint8Array;
}

/** 帳本的兩個 manifest 塊與由它們決定的帳本位址。 */
export interface LedgerManifestBlocks {
  readonly access: LedgerManifestBlock;
  readonly database: LedgerManifestBlock;
  /** `/orbitdb/<database 的 hash>`。 */
  readonly address: string;
}

function encode(value: unknown): LedgerManifestBlock {
  const bytes = dagCbor.encode(value);
  const cid = CID.createV1(dagCbor.code, Digest.create(SHA2_256_CODE, sha256(bytes)));
  return { hash: cid.toString(base58btc), bytes };
}

/**
 * 編碼 access manifest。
 *
 * @returns access manifest 的塊。
 */
export function encodeLedgerAccessManifest(): LedgerManifestBlock {
  return encode({
    type: OPEN4WD_LEDGER_ACCESS_TYPE,
    version: OPEN4WD_LEDGER_ACCESS_VERSION,
    write: OPEN4WD_LEDGER_WRITE_POLICY,
    admission: OPEN4WD_LEDGER_ADMISSION_TYPE,
  });
}

/**
 * 在本機算出帳本的兩個 manifest 塊與帳本位址。
 *
 * @param trustRoot 部署的信任根；決定 database manifest 的 meta。
 * @returns 兩個塊與帳本位址。
 * @throws {TypeError} 信任根不合格時（見 {@link ledgerTrustRootMeta}）。
 */
export function ledgerManifestBlocks(trustRoot: LedgerTrustRoot): LedgerManifestBlocks {
  const meta = ledgerTrustRootMeta(trustRoot);
  const access = encodeLedgerAccessManifest();
  const database = encode({
    name: LEDGER_DATABASE_NAME,
    type: LEDGER_DATABASE_TYPE,
    accessController: `/${OPEN4WD_LEDGER_ACCESS_TYPE}/${access.hash}`,
    meta,
  });
  return { access, database, address: `/orbitdb/${database.hash}` };
}
