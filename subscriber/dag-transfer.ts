/**
 * DAG 搬遷：從帳本自己的 blocks port 讀出以 CID 為根的內容，依 CID codec 將 raw 視為 leaf、
 * 對 dag-cbor 遞迴走訪 links，再逐塊灌進 kubo。kubo 已有某塊只略過該塊的 block/put，仍會
 * 從可信 source 讀取並遍歷 links，不能把 parent exists 誤當成完整子樹。checkpoint 訂閱與
 * 授權 pin API 共用這個搬遷邏輯；cluster pin 前 kubo 必須已有完整內容。
 *
 * 根區塊解得出作品根（`decodeWorkRoot`）時，DAG 是一件作品：根區塊加上它的 `content` 所指的 GLB
 * 內容 DAG，內容以 UGC 內容 profile 驗證。其餘 dag-cbor 根是帳本內容，raw 與 dag-pb 根是 GLB 內容。
 */
import * as dagCbor from '@ipld/dag-cbor';
import * as dagPb from '@ipld/dag-pb';
import * as raw from 'multiformats/codecs/raw';
import { varint } from 'multiformats';
import { CID as MultiformatsCID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import {
  decodeWorkRoot,
  isCanonicalDagCborCid,
  isUgcContentCid,
  Protocol,
  type BlockAccess,
  type WorkRoot,
} from '../core';
import { isKuboBlockNotFoundError, type KuboClient } from '../pinning';

/** 單塊向帳本 blocks port 要塊的逾時（ms）——量級比照帳本內部慣用的 block fetch 逾時，
 * 讓單一過慢的鄰居不會拖住整個搬遷；非跨模組硬性同步的常數，各自獨立調整不影響正確性。 */
const BLOCK_FETCH_TIMEOUT_MS = 10_000;

/** kubo block/put 的 `cid-codec` 查參值。 */
const DAG_CBOR_CID_CODEC = 'dag-cbor';
const DAG_PB_CID_CODEC = 'dag-pb';
const RAW_CID_CODEC = 'raw';
const { UGC_CHUNK_BYTES, UGC_LOGICAL_MAX_BYTES, UGC_MAX_UNIXFS_LINKS } = Protocol.ugc;

/** 表示 DAG 走訪超出已設定的大小、深度或區塊限制。 */
export class DagTransferLimitError extends Error {}

/** 表示要求搬運的不是一件合格的作品，或它與帳本紀錄不一致。 */
export class InvalidWorkError extends Error {}

/** 區塊的 bytes 與 CID 相符，但內容不符合它在 DAG 中的角色。 */
class InvalidDagBlockError extends Error {
  constructor(
    readonly reason: 'non-canonical' | 'unsupported-codec',
    message: string,
  ) {
    super(`transferDag：${message}`);
  }
}

/** BlockAccess.get 的 CID 參數型別——以型別推導取得，避免為此擴充 core barrel 的匯出面。 */
type BlockCid = Parameters<BlockAccess['get']>[0];
/** 定義 DAG 搬遷只需使用的可信區塊讀取連接埠。 */
export type DagBlockSource = Pick<BlockAccess, 'get'>;

/**
 * 遞迴走訪一個已解碼的 dag-cbor 值，把其中所有 CID link（`CID.asCID` 判定非 null 者）
 * 收集進 out。命中 link 的節點不繼續往下鑽（link 本身沒有子欄位可走）；Uint8Array（例如
 * 簽章欄位）也不當成一般物件遞迴，避免逐 byte 誤走訪二進位內容。
 */
export interface DagTransferLimits {
  readonly maxBytes: number;
  readonly maxBlocks: number;
  readonly maxDepth: number;
  readonly maxLinksPerBlock: number;
  readonly maxIpldNesting: number;
}

/** 提供內容 DAG 搬遷與完整性量測的保守預設上限。 */
export const DEFAULT_DAG_TRANSFER_LIMITS: DagTransferLimits = {
  maxBytes: 2 * 1024 ** 3,
  maxBlocks: 4096,
  maxDepth: 128,
  maxLinksPerBlock: 1024,
  maxIpldNesting: 64,
};

function resolvedLimits(overrides: Partial<DagTransferLimits> | undefined): DagTransferLimits {
  return { ...DEFAULT_DAG_TRANSFER_LIMITS, ...overrides };
}

function collectLinks(value: unknown, maxLinks: number, maxNesting: number): MultiformatsCID[] {
  const out: MultiformatsCID[] = [];
  const stack: { value: unknown; nesting: number }[] = [{ value, nesting: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    const link = MultiformatsCID.asCID(current.value);
    if (link !== null) {
      out.push(link);
      if (out.length > maxLinks) {
        throw new DagTransferLimitError('transferDag：超過 maxLinksPerBlock');
      }
      continue;
    }
    const isContainer =
      Array.isArray(current.value) ||
      (current.value !== null &&
        typeof current.value === 'object' &&
        !(current.value instanceof Uint8Array));
    if (!isContainer) continue;
    if (current.nesting > maxNesting) {
      throw new DagTransferLimitError('transferDag：超過 maxIpldNesting');
    }
    const children = Array.isArray(current.value)
      ? current.value
      : Object.values(current.value as Record<string, unknown>);
    for (const child of children) stack.push({ value: child, nesting: current.nesting + 1 });
  }
  return out;
}

interface UnixFsFilePlan {
  readonly links: readonly { cid: MultiformatsCID; sizeBytes: number }[];
  readonly logicalSizeBytes: number;
}

function readVarint(bytes: Uint8Array, offset: number): readonly [number, number] {
  const [value, length] = varint.decode(bytes.subarray(offset));
  if (!Number.isSafeInteger(value) || length <= 0) throw new Error('invalid UnixFS varint');
  return [value, offset + length];
}

/** 將一組 UnixFS 檔案節點的內容編碼成 UGC 內容 profile 的標準位元組。 */
function encodeUnixFsFile(plan: UnixFsFilePlan): Uint8Array {
  const varintBytes = (value: number): Uint8Array =>
    varint.encodeTo(value, new Uint8Array(varint.encodingLength(value)));
  const data = [0x08, 0x02, 0x18, ...varintBytes(plan.logicalSizeBytes)];
  for (const { sizeBytes } of plan.links) data.push(0x20, ...varintBytes(sizeBytes));
  return dagPb.encode({
    Data: new Uint8Array(data),
    Links: plan.links.map(({ cid, sizeBytes }) => ({ Hash: cid, Name: '', Tsize: sizeBytes })),
  });
}

/**
 * 解碼 UGC 內容 profile 的 UnixFS 檔案節點：至少兩個 sha2-256 的 raw 子塊，最後一塊以外都是
 * `UGC_CHUNK_BYTES`，同一個 CID 宣告的大小一致，且節點位元組等於標準編碼。
 *
 * @throws 節點不符合 profile。
 */
function canonicalUnixFsFile(nodeBytes: Uint8Array): UnixFsFilePlan {
  const node = dagPb.decode(nodeBytes);
  if (node.Data === undefined) throw new Error('missing UnixFS data');
  const plan = unixFsFilePlan(node.Data, node);
  const sizes = new Map<string, number>();
  for (const [index, { cid, sizeBytes }] of plan.links.entries()) {
    const isLast = index === plan.links.length - 1;
    if (isLast ? sizeBytes === 0 : sizeBytes !== UGC_CHUNK_BYTES)
      throw new Error('non-canonical UnixFS chunk size');
    const key = cid.toString();
    if ((sizes.get(key) ?? sizeBytes) !== sizeBytes)
      throw new Error('inconsistent UnixFS chunk size');
    sizes.set(key, sizeBytes);
  }
  if (Buffer.compare(encodeUnixFsFile(plan), nodeBytes) !== 0)
    throw new Error('non-canonical UnixFS encoding');
  return plan;
}

/** Decodes the deliberately small canonical UnixFS Data subset without accepting metadata fields. */
function unixFsFilePlan(bytes: Uint8Array, node: dagPb.PBNode): UnixFsFilePlan {
  let offset = 0;
  let type: number | undefined;
  let fileSize: number | undefined;
  const blockSizes: number[] = [];
  while (offset < bytes.byteLength) {
    const [tag, afterTag] = readVarint(bytes, offset);
    offset = afterTag;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) {
      if (type !== undefined) throw new Error('duplicate UnixFS type');
      [type, offset] = readVarint(bytes, offset);
      continue;
    }
    if (field === 3 && wire === 0) {
      if (fileSize !== undefined) throw new Error('duplicate UnixFS filesize');
      [fileSize, offset] = readVarint(bytes, offset);
      continue;
    }
    if (field === 4 && wire === 0) {
      let size: number;
      [size, offset] = readVarint(bytes, offset);
      blockSizes.push(size);
      continue;
    }
    if (field === 4 && wire === 2) {
      const [length, dataStart] = readVarint(bytes, offset);
      const end = dataStart + length;
      if (end > bytes.byteLength) throw new Error('truncated UnixFS blocksizes');
      offset = dataStart;
      while (offset < end) {
        let size: number;
        [size, offset] = readVarint(bytes, offset);
        blockSizes.push(size);
      }
      continue;
    }
    throw new Error('non-canonical UnixFS metadata');
  }
  if (
    type !== 2 ||
    fileSize === undefined ||
    fileSize > UGC_LOGICAL_MAX_BYTES ||
    node.Links.length < 2 ||
    node.Links.length > UGC_MAX_UNIXFS_LINKS ||
    blockSizes.length !== node.Links.length ||
    blockSizes.some((size) => size < 0 || size > UGC_CHUNK_BYTES) ||
    blockSizes.reduce((sum, size) => sum + size, 0) !== fileSize
  )
    throw new Error('non-canonical UnixFS file');
  const links = node.Links.map((link, index) => {
    const sizeBytes = blockSizes[index]!;
    if (
      link.Hash.code !== raw.code ||
      !isUgcContentCid(link.Hash.toString()) ||
      (link.Name !== undefined && link.Name !== '') ||
      (link.Tsize !== undefined && link.Tsize !== sizeBytes)
    )
      throw new Error('non-canonical UnixFS link');
    return { cid: link.Hash, sizeBytes };
  });
  return { links, logicalSizeBytes: fileSize };
}

/**
 * 區塊在 DAG 中的角色：`root` 是要求走訪的根；`ledger` 是帳本 DAG 的子塊；`content` 是作品根
 * 指向的內容根；`leaf` 是 UnixFS 檔案的 raw 子塊。
 */
type DagBlockRole = 'root' | 'ledger' | 'content' | 'leaf';

/** 等待走訪的一個區塊。 */
interface DagStep {
  readonly cid: string;
  readonly depth: number;
  readonly role: DagBlockRole;
  readonly expectedSize?: number;
}

/** 一個區塊判定合格後得到的資訊。 */
interface DagBlockInspection {
  readonly children: readonly DagStep[];
  readonly logicalContentBytes?: number;
  readonly work?: WorkRoot;
}

function unsupportedCodec(cid: MultiformatsCID): InvalidDagBlockError {
  return new InvalidDagBlockError('unsupported-codec', `不支援的 CID codec：${cid.code}`);
}

/** 判定 GLB 內容的根：raw 單塊，或標準 UnixFS 檔案節點。 */
function inspectContentRoot(
  depth: number,
  cid: MultiformatsCID,
  bytes: Uint8Array,
): DagBlockInspection {
  if (cid.code === raw.code) {
    if (bytes.byteLength > UGC_CHUNK_BYTES)
      throw new DagTransferLimitError('transferDag：raw UGC 超過 canonical chunk');
    return { children: [], logicalContentBytes: bytes.byteLength };
  }
  if (cid.code !== dagPb.code) throw unsupportedCodec(cid);
  if (bytes.byteLength > UGC_CHUNK_BYTES)
    throw new InvalidDagBlockError('non-canonical', '非 canonical UnixFS 節點大小');
  let plan: UnixFsFilePlan;
  try {
    plan = canonicalUnixFsFile(bytes);
  } catch {
    throw new InvalidDagBlockError('non-canonical', '非 canonical UnixFS 節點');
  }
  return {
    children: plan.links.map((link) => ({
      cid: link.cid.toString(),
      depth: depth + 1,
      role: 'leaf',
      expectedSize: link.sizeBytes,
    })),
    logicalContentBytes: plan.logicalSizeBytes,
  };
}

/**
 * 依角色判定一個 bytes 已與 CID 相符的區塊，並列出它的子塊。
 *
 * @throws InvalidDagBlockError 區塊不符合它的角色。
 * @throws DagTransferLimitError 區塊超過大小、連結數或巢狀上限。
 */
function inspectBlock(
  step: DagStep,
  cid: MultiformatsCID,
  bytes: Uint8Array,
  limits: DagTransferLimits,
): DagBlockInspection {
  const { depth, role } = step;
  if (role === 'leaf') {
    if (bytes.byteLength !== step.expectedSize)
      throw new InvalidDagBlockError('non-canonical', 'UnixFS child size 不符');
    return { children: [] };
  }
  if (role === 'content') return inspectContentRoot(depth, cid, bytes);
  if (role === 'root') {
    if (cid.code !== dagCbor.code) return inspectContentRoot(depth, cid, bytes);
    const work = decodeWorkRoot(bytes);
    if (work !== null) {
      return { children: [{ cid: work.content, depth: depth + 1, role: 'content' }], work };
    }
  }
  if (cid.code === raw.code) return { children: [] };
  if (cid.code !== dagCbor.code) throw unsupportedCodec(cid);
  let value: unknown;
  try {
    value = dagCbor.decode(bytes);
  } catch {
    throw new InvalidDagBlockError('non-canonical', 'dag-cbor 無法解碼');
  }
  return {
    children: collectLinks(value, limits.maxLinksPerBlock, limits.maxIpldNesting).map((link) => ({
      cid: link.toString(),
      depth: depth + 1,
      role: 'ledger',
    })),
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new Error('transferDag aborted');
}

/** 彙整一次完整 DAG 搬遷的 logical 與新增實體用量。 */
export interface TransferDagResult {
  blockCount: number;
  logicalDagBytes: number;
  newPhysicalBytes: number;
  blocks: readonly DagBlockMeasurement[];
  logicalContentBytes?: number;
  /** 根區塊是作品根時，它的作者與內容 CID。 */
  work?: WorkRoot;
  complete: true;
}

/** 記錄 DAG 中單一已驗證區塊的 CID 與位元組大小。 */
export interface DagBlockMeasurement {
  readonly cid: string;
  readonly sizeBytes: number;
}

async function bytesMatchCid(cid: MultiformatsCID, bytes: Uint8Array): Promise<boolean> {
  if (cid.version !== 1 || cid.multihash.code !== sha256.code) return false;
  const digest = await sha256.digest(bytes);
  return MultiformatsCID.createV1(cid.code, digest).equals(cid);
}

/** 彙整 Kubo 內既有完整 DAG 的量測結果。 */
export interface CompleteDagMeasurement {
  readonly blockCount: number;
  readonly logicalDagBytes: number;
  readonly blocks: readonly DagBlockMeasurement[];
  readonly logicalContentBytes?: number;
  /** 根區塊是作品根時，它的作者與內容 CID。 */
  readonly work?: WorkRoot;
}

/** {@link measureCompleteDag} 判定內容不合格的原因。 */
export type InvalidDagReason =
  'invalid-cid' | 'limit-exceeded' | 'hash-mismatch' | 'non-canonical' | 'unsupported-codec';

/**
 * {@link measureCompleteDag} 的結果：
 * - `complete`：每一塊都在本機 Kubo、雜湊相符且符合內容規範。
 * - `absent`：至少有一塊經 Kubo 明確回報不在本機（見 `isKuboBlockNotFoundError`）；`cid` 是第一個
 *   讀不到的區塊。
 * - `invalid`：讀到的內容不合格；`cid` 是判定不合格的區塊。
 */
export type DagMeasurementResult =
  | { readonly kind: 'complete'; readonly measurement: CompleteDagMeasurement }
  | { readonly kind: 'absent'; readonly cid: string }
  | { readonly kind: 'invalid'; readonly cid: string; readonly reason: InvalidDagReason };

/**
 * 從本機 Kubo 量測以 `root` 為根的 DAG，區分完整、有塊確定不在本機、內容不合格三種結果。Kubo 的
 * 其他錯誤（其他非 2xx、逾時、網路錯誤）與呼叫端中止不屬於這三種，原樣拋出，由呼叫端決定是否重試。
 *
 * @param opts.root DAG 的根 CID。
 * @param opts.kubo 提供 `blockGet` 的 Kubo 客戶端。
 * @param opts.limits 覆寫的走訪上限。
 * @param opts.signal 呼叫端的中止信號。
 * @returns 三種結果之一。
 * @throws Kubo 客戶端沒有 `blockGet`、Kubo 回報「不在本機」以外的錯誤，或 `signal` 已中止。
 */
export async function measureCompleteDag(opts: {
  root: string;
  kubo: KuboClient;
  limits?: Partial<DagTransferLimits>;
  signal?: AbortSignal;
}): Promise<DagMeasurementResult> {
  const blockGet = opts.kubo.blockGet?.bind(opts.kubo);
  if (blockGet === undefined) throw new Error('measureCompleteDag：Kubo 客戶端沒有 blockGet');
  const limits = resolvedLimits(opts.limits);
  const invalid = (cid: string, reason: InvalidDagReason): DagMeasurementResult => ({
    kind: 'invalid',
    cid,
    reason,
  });
  const visited = new Set<string>();
  const queue: DagStep[] = [{ cid: opts.root, depth: 0, role: 'root' }];
  let logicalDagBytes = 0;
  let logicalContentBytes: number | undefined;
  let work: WorkRoot | undefined;
  const measuredBlocks: DagBlockMeasurement[] = [];

  while (queue.length > 0) {
    if (opts.signal?.aborted === true) throw opts.signal.reason;
    const next = queue.shift();
    if (next === undefined || visited.has(next.cid)) continue;
    const { cid: value, depth } = next;
    if (depth > limits.maxDepth || visited.size >= limits.maxBlocks) {
      return invalid(value, 'limit-exceeded');
    }
    visited.add(value);

    let cid: MultiformatsCID;
    try {
      cid = MultiformatsCID.parse(value);
    } catch {
      return invalid(value, 'invalid-cid');
    }
    let bytes: Uint8Array;
    try {
      bytes = await blockGet(value, opts.signal);
    } catch (error) {
      if (isKuboBlockNotFoundError(error)) return { kind: 'absent', cid: value };
      throw error;
    }
    logicalDagBytes += bytes.byteLength;
    if (logicalDagBytes > limits.maxBytes) return invalid(value, 'limit-exceeded');
    if (!(await bytesMatchCid(cid, bytes))) return invalid(value, 'hash-mismatch');
    measuredBlocks.push({ cid: value, sizeBytes: bytes.byteLength });
    let inspection: DagBlockInspection;
    try {
      inspection = inspectBlock(next, cid, bytes, limits);
    } catch (error) {
      if (error instanceof DagTransferLimitError) return invalid(value, 'limit-exceeded');
      if (error instanceof InvalidDagBlockError) return invalid(value, error.reason);
      throw error;
    }
    logicalContentBytes ??= inspection.logicalContentBytes;
    work ??= inspection.work;
    queue.push(...inspection.children);
  }

  return {
    kind: 'complete',
    measurement: {
      blockCount: visited.size,
      logicalDagBytes,
      blocks: measuredBlocks,
      ...(logicalContentBytes === undefined ? {} : { logicalContentBytes }),
      ...(work === undefined ? {} : { work }),
    },
  };
}

/**
 * 判斷 Kubo 是否已持有完整且符合內容規範的指定 DAG。
 *
 * @returns 完整時為 true；有塊確定不在本機或內容不合格時為 false。
 * @throws 與 {@link measureCompleteDag} 相同。
 */
export async function hasCompleteDag(opts: {
  root: string;
  kubo: KuboClient;
  limits?: Partial<DagTransferLimits>;
  signal?: AbortSignal;
}): Promise<boolean> {
  return (await measureCompleteDag(opts)).kind === 'complete';
}

/** 要求 {@link transferDag} 搬運的根是一件作品。 */
export interface RequiredWork {
  /** 帳本對這個作品 CID 的紀錄；帳本沒有紀錄時省略。 */
  readonly record?: { readonly author: string; readonly content: string };
  /**
   * 根區塊判定為合格的作品根之後、任何區塊寫入 kubo 之前，以作品的內容 CID 呼叫一次；拋出的錯誤原樣
   * 傳出，搬運隨之停止。
   */
  readonly onContent?: (content: string) => void;
}

/**
 * 自 `root` 起 BFS 走訪 codec-aware DAG（帳本 blocks port 讀取），逐塊灌進 kubo。每一塊先比對 CID
 * 並依角色判定（見 {@link DagBlockRole}），合格才寫入 kubo。
 *
 * `work` 有值時根必須是作品根：根 CID 是 dag-cbor 的標準 CID，根區塊解得出作者與內容，有帳本紀錄時
 * 兩者與紀錄相同，內容符合 UGC 內容 profile；任一項不成立時以 {@link InvalidWorkError} 拒絕。
 *
 * 每次灌入後把 kubo 回傳的 CID 與請求的 CID 做恆等斷言：兩者不一致代表 kubo 端算出來的
 * 雜湊與帳本端不同，寧可直接拋錯，也不要默默把內容存進一個錯的 CID 底下。抓不到某個 CID
 * （帳本 blocks port 逾時或缺塊）同樣直接拋錯——呼叫端（reconcile）負責把單筆失敗收斂成
 * 警告，這裡不吞任何錯誤。
 */
export async function transferDag(opts: {
  root: string;
  blocks: DagBlockSource;
  kubo: KuboClient;
  limits?: Partial<DagTransferLimits>;
  work?: RequiredWork;
  signal?: AbortSignal;
}): Promise<TransferDagResult> {
  const { root, blocks, kubo } = opts;
  const limits = resolvedLimits(opts.limits);
  if (opts.work !== undefined && !isCanonicalDagCborCid(root)) {
    throw new InvalidWorkError(`transferDag：不是作品 CID：${root}`);
  }
  const visited = new Set<string>();
  const queue: DagStep[] = [{ cid: root, depth: 0, role: 'root' }];
  let blockCount = 0;
  let logicalDagBytes = 0;
  let newPhysicalBytes = 0;
  let logicalContentBytes: number | undefined;
  let work: WorkRoot | undefined;
  const measuredBlocks: DagBlockMeasurement[] = [];

  while (queue.length > 0) {
    throwIfAborted(opts.signal);
    const next = queue.shift();
    if (next === undefined || visited.has(next.cid)) continue;
    const { cid, depth, role } = next;
    if (depth > limits.maxDepth) throw new DagTransferLimitError('transferDag：超過 maxDepth');
    if (blockCount >= limits.maxBlocks) {
      throw new DagTransferLimitError('transferDag：超過 maxBlocks');
    }
    visited.add(cid);

    const bytes = await blocks.get(cid as BlockCid, BLOCK_FETCH_TIMEOUT_MS);
    throwIfAborted(opts.signal);
    if (bytes === null) {
      throw new Error(`transferDag：帳本 blocks port 抓不到區塊（逾時或缺塊）：${cid}`);
    }

    if (logicalDagBytes + bytes.byteLength > limits.maxBytes) {
      throw new DagTransferLimitError('transferDag：超過 maxBytes');
    }

    let parsedCid: MultiformatsCID;
    try {
      parsedCid = MultiformatsCID.parse(cid);
    } catch {
      throw new Error(`transferDag：無效 CID：${cid}`);
    }
    if (!(await bytesMatchCid(parsedCid, bytes))) {
      throw new Error(`transferDag：區塊 bytes 與 CID 不符：${cid}`);
    }
    measuredBlocks.push({ cid, sizeBytes: bytes.byteLength });
    const cidCodec =
      parsedCid.code === raw.code
        ? RAW_CID_CODEC
        : parsedCid.code === dagCbor.code
          ? DAG_CBOR_CID_CODEC
          : parsedCid.code === dagPb.code
            ? DAG_PB_CID_CODEC
            : undefined;
    if (cidCodec === undefined) throw unsupportedCodec(parsedCid);

    let inspection: DagBlockInspection;
    try {
      inspection = inspectBlock(next, parsedCid, bytes, limits);
    } catch (error) {
      if (opts.work !== undefined && error instanceof InvalidDagBlockError) {
        throw new InvalidWorkError(error.message, { cause: error });
      }
      throw error;
    }
    if (role === 'root' && opts.work !== undefined) {
      const { content } = requireRecordedWork(root, inspection.work, opts.work);
      opts.work.onContent?.(content);
    }
    logicalContentBytes ??= inspection.logicalContentBytes;
    work ??= inspection.work;
    queue.push(...inspection.children);

    blockCount += 1;
    logicalDagBytes += bytes.byteLength;

    if (!(await kubo.hasBlock(cid, opts.signal))) {
      throwIfAborted(opts.signal);
      const putCid = await kubo.blockPut(bytes, cidCodec, opts.signal);
      throwIfAborted(opts.signal);
      if (putCid !== cid) {
        throw new Error(`transferDag：kubo 回傳 CID 與預期不符（預期 ${cid}、實得 ${putCid}）`);
      }
      newPhysicalBytes += bytes.byteLength;
    }
  }

  return {
    blockCount,
    logicalDagBytes,
    newPhysicalBytes,
    blocks: measuredBlocks,
    ...(logicalContentBytes === undefined ? {} : { logicalContentBytes }),
    ...(work === undefined ? {} : { work }),
    complete: true,
  };
}

/** 根區塊必須是作品根；有帳本紀錄時作者與內容都要與紀錄相同。 */
function requireRecordedWork(
  root: string,
  work: WorkRoot | undefined,
  { record }: RequiredWork,
): WorkRoot {
  if (work === undefined) throw new InvalidWorkError(`transferDag：不是作品根區塊：${root}`);
  if (record !== undefined && (record.author !== work.author || record.content !== work.content)) {
    throw new InvalidWorkError(`transferDag：作品與帳本紀錄不一致：${root}`);
  }
  return work;
}
