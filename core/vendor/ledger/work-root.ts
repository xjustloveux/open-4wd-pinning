/**
 * 作品根區塊與作品 CID。作品根是恰有 `author`、`format`、`content` 三欄的 dag-cbor map：`author` 為
 * 上傳者 PeerId 字串，`format` 固定為 `UGC_WORK_ROOT_FORMAT`，`content` 為 GLB 內容根的 CID link。
 * 作品 CID＝該區塊的 CIDv1(dag-cbor, sha2-256)，由作者與內容 CID 決定。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { CID as MultiformatsCID } from 'multiformats/cid';
import type { CID, PeerId } from '@open4wd/interfaces';
import { Protocol } from '@open4wd/system-constants';
import { isCanonicalPeerId } from '../key-manager/ed25519';
import { cidOfDagCborBytes, parseCanonicalCidString, sha256V1CidWithCodec } from './content-cid';

const RAW_CODE = 0x55;
const DAG_PB_CODE = 0x70;
const isContentRoot = sha256V1CidWithCodec(RAW_CODE, DAG_PB_CODE);

/** 作品根的兩個變動欄位；`format` 是固定值，不列入。 */
export interface WorkRoot {
  /** 上傳者 PeerId。 */
  readonly author: PeerId;
  /** GLB 內容根的 CID。 */
  readonly content: CID;
}

/**
 * 值是否為內容 CID：CIDv1、raw 或 dag-pb、sha2-256（32 bytes），以標準 base32 字串表示。
 *
 * @param value 不可信的值。
 * @returns 合格時為 true。
 */
export function isUgcContentCid(value: unknown): value is CID {
  return parseCanonicalCidString(value, 'base32', isContentRoot) !== null;
}

function encodeFields(author: PeerId, content: CID): Uint8Array {
  return dagCbor.encode({
    author,
    format: Protocol.ugc.UGC_WORK_ROOT_FORMAT,
    content: MultiformatsCID.parse(content),
  });
}

/**
 * 編碼作品根區塊。
 *
 * @param root 作者與內容 CID。
 * @returns canonical dag-cbor 位元組。
 * @throws TypeError 作者不是 canonical PeerId，或內容 CID 不符 {@link isUgcContentCid}。
 */
export function encodeWorkRoot(root: WorkRoot): Uint8Array {
  if (!isCanonicalPeerId(root.author) || !isUgcContentCid(root.content))
    throw new TypeError('invalid work root');
  return encodeFields(root.author, root.content);
}

/**
 * 解碼作品根區塊。解出的作者與內容 CID 重新編碼後必須與輸入逐位元組相同。
 *
 * @param bytes 不可信的區塊位元組。
 * @returns 作者與內容 CID；不是標準作品根時為 null。
 */
export function decodeWorkRoot(bytes: Uint8Array): WorkRoot | null {
  let value: { author?: unknown; content?: unknown } | null;
  try {
    value = dagCbor.decode(bytes);
  } catch {
    return null;
  }
  const author = value?.author;
  const content = MultiformatsCID.asCID(value?.content)?.toString();
  if (!isCanonicalPeerId(author) || !isUgcContentCid(content)) return null;
  const canonical = encodeFields(author, content);
  return canonical.byteLength === bytes.byteLength &&
    canonical.every((byte, index) => byte === bytes[index])
    ? { author, content }
    : null;
}

/**
 * 由作者與內容 CID 算出作品 CID。
 *
 * @param root 作者與內容 CID。
 * @returns 作品根區塊的 CIDv1(dag-cbor, sha2-256)，標準 base32 字串。
 * @throws TypeError 見 {@link encodeWorkRoot}。
 */
export function workCidOf(root: WorkRoot): CID {
  return cidOfDagCborBytes(encodeWorkRoot(root));
}

/**
 * 建立依值記住結果的 PeerId 判定；每個值的結果與 `isCanonicalPeerId` 相同。
 *
 * @returns 只在呼叫端持有期間保留結果的判定函式。
 */
export function cachedPeerIdCheck(): (value: unknown) => value is PeerId {
  const known = new Map<unknown, boolean>();
  return (value): value is PeerId => {
    let canonical = known.get(value);
    if (canonical === undefined) {
      canonical = isCanonicalPeerId(value);
      known.set(value, canonical);
    }
    return canonical;
  };
}

/**
 * 三個值是否一致：作者為 canonical PeerId、內容符合 {@link isUgcContentCid}，且由兩者重算出的作品 CID
 * 與 `cid` 逐字相同。只讀參數，不拋錯。
 *
 * @param cid 宣稱的作品 CID。
 * @param author 宣稱的作者。
 * @param content 宣稱的內容 CID。
 * @param isAuthor 作者的判定；省略時為 `isCanonicalPeerId`。解碼大量紀錄時傳入 {@link cachedPeerIdCheck}
 *   的結果，讓同一個作者只驗一次。
 * @returns 一致時為 true。
 */
export function isWorkCidOf(
  cid: unknown,
  author: unknown,
  content: unknown,
  isAuthor: (value: unknown) => value is PeerId = isCanonicalPeerId,
): cid is CID {
  return (
    isAuthor(author) &&
    isUgcContentCid(content) &&
    cid === cidOfDagCborBytes(encodeFields(author, content))
  );
}
