/**
 * 來源檢查點證明的 self-contained bundle：描述加上驗證會讀到的全部區塊，供沒有來源鏈
 * 資料的節點離線驗證，並把區塊放進本機內容儲存。驗證會讀到的區塊為：各跳與各證據路徑的本體、憑證與
 * signer set；切點的狀態、log head 與 cold 分區；證據兩側的本體與憑證；套用名單變更後的起始狀態。
 *
 * 外層是 JSON 物件，恰有三個鍵：`version`（1）、`proof`（描述）、`blocks`（陣列，每項恰有 `cid` 與
 * `bytesBase64` 兩個字串）。base64 為標準字母表、帶補位，而且必須是該位元組序列唯一的編碼。區塊數
 * 至多 {@link INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BLOCKS}，區塊位元組合計至多
 * {@link INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BYTES}。
 *
 * 本檔不讀檔案、不碰網路；讀檔與寫入內容儲存由呼叫端負責。
 */
import type { CID } from '@open4wd/interfaces';
import { compareCanonicalText, hasExactCanonicalKeys } from '../encoding/canonical-object';
import { LEDGER_CHECKPOINT_MAX_SIGNER_SET } from './checkpoint';
import { LEDGER_CHECKPOINT_MAX_HEADS } from './checkpoint-body';
import { cidMatchesBytes } from './content-cid';
import {
  INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS,
  parseInitialCheckpointProof,
  verifyInitialCheckpointProof,
  type InitialCheckpointProof,
} from './initial-checkpoint-proof';
import type { BlockAccess } from './orbit-log';

/** bundle 的區塊數上限。 */
export const INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BLOCKS = 4_096;
/** bundle 內區塊位元組合計的上限。 */
export const INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BYTES = 512 * 1024 * 1024;
/** bundle 的格式版本。 */
export const INITIAL_CHECKPOINT_PROOF_BUNDLE_VERSION = 1;

/**
 * hops 與全部證據路徑合計 N 跳的描述通過驗證時，bundle 中 cold 分區以外的區塊數上界：
 * - 每一跳的本體與憑證各一塊，至多 2N 塊。
 * - signer set 至多 N + 1 塊：來源創世的集合，加上每一跳的下一代集合。每一跳自己的集合必須與起跳點
 *   之後在任的集合相同而且都是 canonical 編碼，所以已算在內。
 * - 切點狀態與套用名單變更後的起始狀態，至多兩塊。
 * - 切點的 log head 至多 LEDGER_CHECKPOINT_MAX_HEADS 塊；其他各代的 log head 不讀。
 * - 每份證據兩側的本體與憑證，至多四塊；各份證據的被指控者互不重疊而且都屬於基準名單，所以至多
 *   LEDGER_CHECKPOINT_MAX_SIGNER_SET 份。
 *
 * 合計 3N + 3 + LEDGER_CHECKPOINT_MAX_HEADS + 4 × LEDGER_CHECKPOINT_MAX_SIGNER_SET。cold 分區的塊數等於
 * 切點狀態裡的分區數，程式沒有對分區數設上限（只受切點狀態的位元組上限約束），所以不在這個上界內。
 *
 * @param jumps 合計跳數 N。
 * @returns 區塊數上界。
 */
export function initialCheckpointProofBundleChainBlockBound(jumps: number): number {
  return 3 * jumps + 3 + LEDGER_CHECKPOINT_MAX_HEADS + 4 * LEDGER_CHECKPOINT_MAX_SIGNER_SET;
}

/** 合計跳數達 INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS 的描述，bundle 中 cold 分區以外的區塊數上界。 */
export const INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_CHAIN_BLOCKS =
  initialCheckpointProofBundleChainBlockBound(INITIAL_CHECKPOINT_PROOF_MAX_CHECKPOINTS);

/**
 * 鏈與證據的區塊數達上界時（跳數最多、每一跳都更換 signer set、切點 log head 滿額、證據份數最多），
 * 區塊數上限還留給 cold 分區的塊數；這時 cold 分區多於這個數，bundle 就以區塊數被拒。
 */
export const INITIAL_CHECKPOINT_PROOF_BUNDLE_COLD_PARTITION_BLOCK_BUDGET =
  INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BLOCKS - INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_CHAIN_BLOCKS;

// 不變式：最長的鏈本身必須放得進 bundle 的區塊數上限；任何一邊的常數改動違反時，載入本模組即失敗。
if (INITIAL_CHECKPOINT_PROOF_BUNDLE_COLD_PARTITION_BLOCK_BUDGET < 0)
  throw new Error(
    'initial checkpoint proof bundle block limit is below the block bound of the longest chain',
  );

const BUNDLE_KEYS = ['version', 'proof', 'blocks'] as const;
const BLOCK_KEYS = ['cid', 'bytesBase64'] as const;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_PAD = 0x3d;
/** 字元碼對 6 位元值；不在字母表內的字元碼為 -1。 */
const BASE64_VALUES = ((): Int8Array => {
  const values = new Int8Array(128).fill(-1);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1)
    values[BASE64_ALPHABET.charCodeAt(index)] = index;
  return values;
})();

/** bundle 的一塊：CID 與內容的 base64。 */
export interface InitialCheckpointProofBundleBlock {
  readonly cid: CID;
  readonly bytesBase64: string;
}

/** bundle 的 JSON 形狀；blocks 恰為驗證描述時讀到的那些區塊。 */
export interface InitialCheckpointProofBundle {
  readonly version: typeof INITIAL_CHECKPOINT_PROOF_BUNDLE_VERSION;
  readonly proof: InitialCheckpointProof;
  readonly blocks: readonly InitialCheckpointProofBundleBlock[];
}

/**
 * 解析時套用的上限。每個欄位各自判定：值是有限數而且不高於格式上限時採用，否則（省略、不是數字、
 * NaN、正負無限大，或高於格式上限）取格式上限。0、負數與非整數都是有限數，照樣採用；區塊數上限為 0
 * 或負數時每一份 bundle 都以區塊數被拒，位元組上限為 0 或負數時每一份帶區塊的 bundle 都以位元組數被拒。
 */
export interface InitialCheckpointProofBundleLimits {
  /** 區塊數上限；格式上限為 {@link INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BLOCKS}。 */
  readonly maxBlocks?: number;
  /** 區塊位元組合計的上限；格式上限為 {@link INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BYTES}。 */
  readonly maxBytes?: number;
}

/** 已通過描述、各塊 CID 與完整來源檢查點鏈驗證的 bundle 內容。 */
export interface VerifiedInitialCheckpointProofBundle {
  readonly proof: InitialCheckpointProof;
  readonly blocks: ReadonlyMap<CID, Uint8Array>;
}

/** 給的值是有限數而且不高於格式上限時採用它，否則取格式上限。 */
function limitWithin(value: unknown, formatLimit: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value <= formatLimit
    ? value
    : formatLimit;
}

/**
 * 解析時實際套用的上限，判定方式見 {@link InitialCheckpointProofBundleLimits}。
 *
 * @param limits 呼叫端給的上限。
 * @returns 區塊數與位元組合計的上限；兩者都是不高於格式上限的有限數。
 */
export function effectiveInitialCheckpointProofBundleLimits(
  limits: InitialCheckpointProofBundleLimits,
): Required<InitialCheckpointProofBundleLimits> {
  return {
    maxBlocks: limitWithin(limits.maxBlocks, INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BLOCKS),
    maxBytes: limitWithin(limits.maxBytes, INITIAL_CHECKPOINT_PROOF_BUNDLE_MAX_BYTES),
  };
}

function base64ValueAt(text: string, index: number): number {
  const code = text.charCodeAt(index);
  const value = code < 128 ? BASE64_VALUES[code]! : -1;
  if (value < 0) throw new TypeError('initial checkpoint proof bundle block base64 is invalid');
  return value;
}

/**
 * 解標準字母表、帶補位的 base64；只接受該位元組序列唯一的編碼（長度為 4 的倍數、補位只在結尾、
 * 補位前用不到的位元為 0）。
 */
function decodeCanonicalBase64(value: unknown): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0)
    throw new TypeError('initial checkpoint proof bundle block base64 is invalid');
  const padding =
    value.charCodeAt(value.length - 1) !== BASE64_PAD
      ? 0
      : value.charCodeAt(value.length - 2) !== BASE64_PAD
        ? 1
        : 2;
  const bytes = new Uint8Array((value.length / 4) * 3 - padding);
  const fullGroups = value.length / 4 - (padding === 0 ? 0 : 1);
  let offset = 0;
  for (let group = 0; group < fullGroups; group += 1) {
    const at = group * 4;
    const bits =
      (base64ValueAt(value, at) << 18) |
      (base64ValueAt(value, at + 1) << 12) |
      (base64ValueAt(value, at + 2) << 6) |
      base64ValueAt(value, at + 3);
    bytes[offset] = bits >> 16;
    bytes[offset + 1] = (bits >> 8) & 0xff;
    bytes[offset + 2] = bits & 0xff;
    offset += 3;
  }
  if (padding > 0) {
    const at = fullGroups * 4;
    const first = base64ValueAt(value, at);
    const second = base64ValueAt(value, at + 1);
    bytes[offset] = (first << 2) | (second >> 4);
    if (padding === 2) {
      if ((second & 0x0f) !== 0)
        throw new TypeError('initial checkpoint proof bundle block base64 is not canonical');
    } else {
      const third = base64ValueAt(value, at + 2);
      if ((third & 0x03) !== 0)
        throw new TypeError('initial checkpoint proof bundle block base64 is not canonical');
      bytes[offset + 1] = ((second & 0x0f) << 4) | (third >> 2);
    }
  }
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  // 分段組字串：每段的位元組數是 3 的倍數，段與段之間不需要補位。
  const segment = 3 * 8_192;
  for (let start = 0; start < bytes.byteLength; start += segment) {
    const end = Math.min(start + segment, bytes.byteLength);
    let text = '';
    for (let index = start; index < end; index += 3) {
      const first = bytes[index]!;
      const second = index + 1 < end ? bytes[index + 1]! : 0;
      const third = index + 2 < end ? bytes[index + 2]! : 0;
      text += BASE64_ALPHABET[first >> 2]!;
      text += BASE64_ALPHABET[((first & 0x03) << 4) | (second >> 4)]!;
      text += index + 1 < end ? BASE64_ALPHABET[((second & 0x0f) << 2) | (third >> 6)]! : '=';
      text += index + 2 < end ? BASE64_ALPHABET[third & 0x3f]! : '=';
    }
    parts.push(text);
  }
  return parts.join('');
}

/**
 * 解析並離線驗完整份 bundle：外層與每一塊的形狀、區塊數與位元組合計的上限、每一塊的內容與 CID 相符、
 * 描述與 commitment、來源簽章鏈與切點；驗證描述時沒有被讀到的區塊視為不合格。驗證時每一塊另受該類
 * 區塊的大小上限約束，與連線時經區塊存取讀取的上限相同。
 *
 * @param value 已由 JSON 解出的值。
 * @param limits 解析時套用的上限；省略時套用格式上限。
 * @returns 驗過的描述與區塊（以 bundle 內的 CID 字串為鍵）。
 * @throws {TypeError | RangeError | Error} 形狀、上限、CID 或驗證任何一項不過時。
 */
export async function parseInitialCheckpointProofBundle(
  value: unknown,
  limits: InitialCheckpointProofBundleLimits = {},
): Promise<VerifiedInitialCheckpointProofBundle> {
  const { maxBlocks, maxBytes } = effectiveInitialCheckpointProofBundleLimits(limits);
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !hasExactCanonicalKeys(value, BUNDLE_KEYS)
  )
    throw new TypeError('invalid initial checkpoint proof bundle shape');
  const wire = value as Record<string, unknown>;
  if (wire['version'] !== INITIAL_CHECKPOINT_PROOF_BUNDLE_VERSION || !Array.isArray(wire['blocks']))
    throw new TypeError('invalid initial checkpoint proof bundle version or blocks');
  if (wire['blocks'].length === 0 || wire['blocks'].length > maxBlocks)
    throw new RangeError('initial checkpoint proof bundle block count exceeds bounds');

  const proof = parseInitialCheckpointProof(wire['proof']);
  const blocks = new Map<CID, Uint8Array>();
  let totalBytes = 0;
  for (const entry of wire['blocks'] as unknown[]) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      Array.isArray(entry) ||
      !hasExactCanonicalKeys(entry, BLOCK_KEYS)
    )
      throw new TypeError('invalid initial checkpoint proof bundle block shape');
    const block = entry as Record<string, unknown>;
    const cid = block['cid'];
    if (typeof cid !== 'string')
      throw new TypeError('initial checkpoint proof bundle block CID is invalid');
    if (blocks.has(cid as CID))
      throw new Error('initial checkpoint proof bundle contains a duplicate CID');
    const bytes = decodeCanonicalBase64(block['bytesBase64']);
    if (!cidMatchesBytes(cid as CID, bytes))
      throw new Error('initial checkpoint proof bundle block CID mismatch');
    totalBytes += bytes.byteLength;
    if (totalBytes > maxBytes)
      throw new RangeError('initial checkpoint proof bundle byte size exceeds bounds');
    blocks.set(cid as CID, bytes);
  }

  const used = new Set<CID>();
  await verifyInitialCheckpointProof(proof, {
    get: (cid, _timeoutMs, maxBytes) => {
      used.add(cid);
      const bytes = blocks.get(cid);
      return Promise.resolve(
        bytes === undefined || (maxBytes !== undefined && bytes.byteLength > maxBytes)
          ? null
          : bytes,
      );
    },
  });
  if (used.size !== blocks.size)
    throw new Error('initial checkpoint proof bundle contains an unreferenced block');
  return { proof, blocks };
}

/**
 * 由來源的區塊讀取端收集驗證描述時實際讀到的區塊並組成 bundle；交回之前以
 * {@link parseInitialCheckpointProofBundle} 驗過一次，超過上限的 bundle 因此不會被交回。
 *
 * @param proofValue 描述（已由 JSON 解出的值）。
 * @param source 來源的區塊讀取端。
 * @param limits 解析時套用的上限；省略時套用格式上限。
 * @returns 區塊依 CID 字串的 code unit 順序排列的 bundle。
 * @throws {TypeError | RangeError | Error} 描述不合格、區塊取不到、驗證不過或超過上限時。
 */
export async function createInitialCheckpointProofBundle(
  proofValue: unknown,
  source: Pick<BlockAccess, 'get'>,
  limits: InitialCheckpointProofBundleLimits = {},
): Promise<InitialCheckpointProofBundle> {
  const proof = parseInitialCheckpointProof(proofValue);
  const captured = new Map<CID, Uint8Array>();
  await verifyInitialCheckpointProof(proof, {
    get: async (cid, timeoutMs, maxBytes) => {
      const bytes = await source.get(cid, timeoutMs, maxBytes);
      if (bytes !== null) captured.set(cid, bytes);
      return bytes;
    },
  });
  const blocks = [...captured]
    .sort(([left], [right]) => compareCanonicalText(left, right))
    .map(([cid, bytes]) => ({ cid, bytesBase64: encodeBase64(bytes) }));
  const bundle: InitialCheckpointProofBundle = {
    version: INITIAL_CHECKPOINT_PROOF_BUNDLE_VERSION,
    proof,
    blocks,
  };
  await parseInitialCheckpointProofBundle(bundle, limits);
  return bundle;
}

/**
 * 把 bundle 寫成 JSON 文字（兩格縮排、結尾換行），區塊依 CID 字串的 code unit 順序排列。
 *
 * @param bundle 要輸出的 bundle。
 * @returns JSON 文字。
 */
export function serializeInitialCheckpointProofBundle(
  bundle: InitialCheckpointProofBundle,
): string {
  return `${JSON.stringify(
    {
      version: INITIAL_CHECKPOINT_PROOF_BUNDLE_VERSION,
      proof: bundle.proof,
      blocks: [...bundle.blocks].sort((left, right) => compareCanonicalText(left.cid, right.cid)),
    },
    null,
    2,
  )}\n`;
}
