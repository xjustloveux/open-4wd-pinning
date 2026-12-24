/**
 * 作品與 Kubo repo 的測試輔助，僅供 *.spec.ts 使用（不從 index.ts 匯出）。
 *
 * - `contentDagOf` 依 UGC 內容 profile 把位元組切成 raw 單塊，或 dag-pb 根加 raw 子塊。
 * - `workOf` 在內容 DAG 上加作品根區塊。
 * - `createKuboRepoModel` 是 Kubo repo 的記憶體模型：區塊以 CID 為鍵存一份；`gc(roots)` 從每個遞迴
 *   pin 的根走 DAG 連結標記可達的區塊，移除其餘區塊。
 */
import * as dagCbor from '@ipld/dag-cbor';
import * as dagPb from '@ipld/dag-pb';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { varint } from 'multiformats';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import * as Digest from 'multiformats/hashes/digest';
import {
  emptyDerivedState,
  encodeWorkRoot,
  Protocol,
  publicKeyToPeerId,
  workCidOf,
  type CID as CidString,
  type DerivedState,
  type PeerId,
} from '../core';
import type { KuboClient } from '../pinning';
import { kuboBlockNotFoundError } from '../pinning/kubo-not-found.test-support';
import type { DagBlockSource } from './dag-transfer';

/** UGC 內容 profile 的區塊大小。 */
export const CHUNK = Protocol.ugc.UGC_CHUNK_BYTES;

/** 依 codec 算出一塊位元組的 CIDv1（sha2-256）。 */
export function cidOf(bytes: Uint8Array, codec: number): string {
  return CID.createV1(codec, Digest.create(0x12, sha256(bytes))).toString();
}

/** 一塊位元組的 CIDv1（raw、identity 雜湊）。 */
export function identityCidOf(bytes: Uint8Array): string {
  return CID.createV1(raw.code, Digest.create(0x00, bytes)).toString();
}

/** 指定長度、每個位元組由索引決定的內容。 */
export function contentBytes(length: number, salt = 0): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (index * 31 + 17 + salt) & 0xff);
}

/** 一組以 CID 為鍵的區塊與它的根。 */
export interface DagFixture {
  readonly root: string;
  readonly blocks: ReadonlyMap<string, Uint8Array>;
}

/** 組出一個 UnixFS 檔案節點；`links` 的 `size` 同時寫進 blocksizes 與 Tsize。 */
export function unixFsNode(
  links: readonly { readonly cid: string; readonly size: number }[],
): Uint8Array {
  const varintBytes = (value: number): Uint8Array =>
    varint.encodeTo(value, new Uint8Array(varint.encodingLength(value)));
  const total = links.reduce((sum, link) => sum + link.size, 0);
  return dagPb.encode({
    Data: new Uint8Array([
      8,
      2,
      24,
      ...varintBytes(total),
      ...links.flatMap((link) => [32, ...varintBytes(link.size)]),
    ]),
    Links: links.map((link) => ({ Hash: CID.parse(link.cid), Name: '', Tsize: link.size })),
  });
}

/** 把內容切成 UGC 內容 profile 的 DAG。 */
export function contentDagOf(bytes: Uint8Array): DagFixture {
  if (bytes.byteLength <= CHUNK) {
    const root = cidOf(bytes, raw.code);
    return { root, blocks: new Map([[root, bytes]]) };
  }
  const blocks = new Map<string, Uint8Array>();
  const links: { cid: string; size: number }[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    const chunk = bytes.slice(offset, offset + CHUNK);
    const cid = cidOf(chunk, raw.code);
    blocks.set(cid, chunk);
    links.push({ cid, size: chunk.byteLength });
  }
  const node = unixFsNode(links);
  const root = cidOf(node, dagPb.code);
  return { root, blocks: new Map([[root, node], ...blocks]) };
}

/** 由種子決定的作者 PeerId。 */
export function authorOf(seed: number): PeerId {
  return publicKeyToPeerId(ed25519.getPublicKey(new Uint8Array(32).fill(seed)));
}

/** 一件作品：作品 CID、作者、內容 CID、全部區塊與它們的位元組總和。 */
export interface WorkFixture extends DagFixture {
  readonly author: PeerId;
  readonly content: string;
  readonly totalBytes: number;
}

/** 以作者種子與內容 DAG 組出一件作品。 */
export function workOf(authorSeed: number, content: DagFixture): WorkFixture {
  const author = authorOf(authorSeed);
  const fields = { author, content: content.root as CidString };
  const root: string = workCidOf(fields);
  const blocks = new Map([[root, encodeWorkRoot(fields)], ...content.blocks]);
  return {
    root,
    author,
    content: content.root,
    blocks,
    totalBytes: [...blocks.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0),
  };
}

/** 一份帳本狀態：作品紀錄只有 `author` 與 `content` 兩欄，其餘各域皆空。 */
export function stateWithRecords(
  records: ReadonlyMap<string, { readonly author: string; readonly content: string }>,
): DerivedState {
  const base = emptyDerivedState();
  return {
    ...base,
    ugc: {
      ...base.ugc,
      ugcRecords: records as unknown as DerivedState['ugc']['ugcRecords'],
    },
  };
}

/** 由多組區塊提供內容的區塊來源；沒有的 CID 回 null。 */
export function sourceOf(
  ...dags: readonly { readonly blocks: ReadonlyMap<string, Uint8Array> }[]
): DagBlockSource {
  const all = new Map(dags.flatMap((dag) => [...dag.blocks]));
  return { get: async (cid) => all.get(cid) ?? null };
}

/** Kubo repo 的記憶體模型。 */
export interface KuboRepoModel extends KuboClient {
  readonly stored: Map<string, Uint8Array>;
  blockGet(cid: string): Promise<Uint8Array>;
  /** 保留由任一個根可達的區塊，移除其餘區塊。 */
  gc(roots: Iterable<string>): void;
}

const CODECS: Readonly<Record<string, number>> = {
  raw: raw.code,
  'dag-pb': dagPb.code,
  'dag-cbor': dagCbor.code,
};

function linksOf(cid: string, bytes: Uint8Array): string[] {
  const { code } = CID.parse(cid);
  if (code === dagPb.code) return dagPb.decode(bytes).Links.map((link) => link.Hash.toString());
  if (code !== dagCbor.code) return [];
  const out: string[] = [];
  const visit = (value: unknown): void => {
    const link = CID.asCID(value);
    if (link !== null) out.push(link.toString());
    else if (value !== null && typeof value === 'object' && !(value instanceof Uint8Array))
      Object.values(value).forEach(visit);
  };
  visit(dagCbor.decode(bytes));
  return out;
}

/** 建立一個空的 Kubo repo 模型。 */
export function createKuboRepoModel(): KuboRepoModel {
  const stored = new Map<string, Uint8Array>();
  return {
    stored,
    async blockPut(bytes, codec) {
      const cid = cidOf(bytes, CODECS[codec]!);
      stored.set(cid, bytes);
      return cid;
    },
    async hasBlock(cid) {
      return stored.has(cid);
    },
    async blockGet(cid) {
      const bytes = stored.get(cid);
      if (bytes === undefined) throw kuboBlockNotFoundError(cid);
      return bytes;
    },
    async stats() {
      return { repoSizeBytes: 0, availableBytes: 0 };
    },
    gc(roots) {
      const reachable = new Set<string>();
      const pending = [...roots];
      for (let cid = pending.pop(); cid !== undefined; cid = pending.pop()) {
        const bytes = stored.get(cid);
        if (reachable.has(cid) || bytes === undefined) continue;
        reachable.add(cid);
        pending.push(...linksOf(cid, bytes));
      }
      for (const cid of [...stored.keys()]) if (!reachable.has(cid)) stored.delete(cid);
    },
  };
}
