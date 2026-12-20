import * as dagCbor from '@ipld/dag-cbor';
import * as dagPb from '@ipld/dag-pb';
import * as raw from 'multiformats/codecs/raw';
import { varint } from 'multiformats';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { describe, expect, it } from 'vitest';
import type { BlockAccess } from '../core';
import { KuboClientError, type KuboClient } from '../pinning';
import { RequestTimeoutError } from '../pinning/request-timeout';
import { kuboBlockNotFoundError } from '../pinning/kubo-not-found.test-support';
import { hasCompleteDag, measureCompleteDag, transferDag } from './dag-transfer';

async function dagCborCid(bytes: Uint8Array): Promise<string> {
  return CID.createV1(dagCbor.code, await sha256.digest(bytes)).toString();
}

async function rawCid(bytes: Uint8Array): Promise<string> {
  return CID.createV1(raw.code, await sha256.digest(bytes)).toString();
}

async function dagPbCid(bytes: Uint8Array): Promise<string> {
  return CID.createV1(dagPb.code, await sha256.digest(bytes)).toString();
}

function unixFsFileData(size: number): Uint8Array {
  const encoded = new Uint8Array(varint.encodingLength(size));
  varint.encodeTo(size, encoded);
  return new Uint8Array([8, 2, 24, ...encoded, 32, ...encoded]);
}

describe('transferDag', () => {
  it('搬運 CIDv1(raw) UGC leaf 時保留 raw codec，不嘗試 DAG-CBOR 解碼', async () => {
    const bytes = new TextEncoder().encode('opaque glb bytes');
    const cid = await rawCid(bytes);
    const codecs: string[] = [];
    const blocks: BlockAccess = {
      async get(requested) {
        return String(requested) === cid ? bytes : null;
      },
      async putDagCbor(): Promise<never> {
        throw new Error('transferDag test must not write through BlockAccess');
      },
      async putRaw(): Promise<never> {
        throw new Error('transferDag test must not write through BlockAccess');
      },
      async pin(): Promise<never> {
        throw new Error('transferDag test must not pin through BlockAccess');
      },
    };
    const kubo: KuboClient = {
      async blockPut(value, codec) {
        codecs.push(codec);
        return codec === 'raw' ? rawCid(value) : dagCborCid(value);
      },
      async hasBlock() {
        return false;
      },
      async stats() {
        return { repoSizeBytes: 0, availableBytes: 0 };
      },
    };

    await expect(transferDag({ root: cid, blocks, kubo })).resolves.toEqual({
      blockCount: 1,
      logicalDagBytes: bytes.byteLength,
      logicalContentBytes: bytes.byteLength,
      newPhysicalBytes: bytes.byteLength,
      blocks: [{ cid, sizeBytes: bytes.byteLength }],
      complete: true,
    });
    expect(codecs).toEqual(['raw']);
  });

  it('搬運 canonical dag-pb UnixFS root 與 raw child，並量出完整 GLB 邏輯大小', async () => {
    const childBytes = new Uint8Array([1, 2, 3, 4]);
    const childCid = await rawCid(childBytes);
    const rootBytes = dagPb.encode({
      Data: unixFsFileData(childBytes.byteLength),
      Links: [{ Hash: CID.parse(childCid), Name: '', Tsize: childBytes.byteLength }],
    });
    const rootCid = await dagPbCid(rootBytes);
    const source = new Map<string, Uint8Array>([
      [rootCid, rootBytes],
      [childCid, childBytes],
    ]);
    const codecs: string[] = [];
    const blocks: BlockAccess = {
      async get(cid) {
        return source.get(String(cid)) ?? null;
      },
      async putDagCbor(): Promise<never> {
        throw new Error('unexpected write');
      },
      async putRaw(): Promise<never> {
        throw new Error('unexpected write');
      },
      async pin(): Promise<never> {
        throw new Error('unexpected pin');
      },
    };
    const kubo: KuboClient = {
      async blockPut(bytes, codec) {
        codecs.push(codec);
        return codec === 'dag-pb' ? dagPbCid(bytes) : rawCid(bytes);
      },
      async hasBlock() {
        return false;
      },
      async stats() {
        return { repoSizeBytes: 0, availableBytes: 0 };
      },
    };

    const result = await transferDag({ root: rootCid, blocks, kubo });
    expect(result.logicalContentBytes).toBe(childBytes.byteLength);
    expect(result.blockCount).toBe(2);
    expect(codecs).toEqual(['dag-pb', 'raw']);
  });

  it('parent 已在 Kubo 時仍遍歷 links、補齊 child，並分開回報 logical 與新增 physical bytes', async () => {
    const childBytes = dagCbor.encode({ value: 'child' });
    const childCid = await dagCborCid(childBytes);
    const parentBytes = dagCbor.encode({ child: CID.parse(childCid) });
    const parentCid = await dagCborCid(parentBytes);
    const source = new Map<string, Uint8Array>([
      [parentCid, parentBytes],
      [childCid, childBytes],
    ]);
    const reads: string[] = [];
    const stored = new Set([parentCid]);
    const blocks: BlockAccess = {
      async get(cid) {
        reads.push(String(cid));
        return source.get(String(cid)) ?? null;
      },
      async putDagCbor(): Promise<never> {
        throw new Error('transferDag test must not write through BlockAccess');
      },
      async putRaw(): Promise<never> {
        throw new Error('transferDag test must not write through BlockAccess');
      },
      async pin(): Promise<never> {
        throw new Error('transferDag test must not pin through BlockAccess');
      },
    };
    const kubo: KuboClient = {
      async blockPut(bytes) {
        const cid = await dagCborCid(bytes);
        stored.add(cid);
        return cid;
      },
      async hasBlock(cid) {
        return stored.has(cid);
      },
      async stats() {
        return { repoSizeBytes: 0, availableBytes: 0 };
      },
    };

    const result = await transferDag({ root: parentCid, blocks, kubo });

    expect(reads).toEqual([parentCid, childCid]);
    expect(stored.has(childCid)).toBe(true);
    expect(result).toEqual({
      blockCount: 2,
      logicalDagBytes: parentBytes.byteLength + childBytes.byteLength,
      newPhysicalBytes: childBytes.byteLength,
      blocks: [
        { cid: parentCid, sizeBytes: parentBytes.byteLength },
        { cid: childCid, sizeBytes: childBytes.byteLength },
      ],
      complete: true,
    });
  });

  it('在寫入 Kubo 前以 signed maxBytes 硬擋低報內容', async () => {
    const bytes = new TextEncoder().encode('larger than declared');
    const cid = await rawCid(bytes);
    let writes = 0;
    const blocks = blockSource(new Map([[cid, bytes]]));
    const kubo = kuboSink(() => {
      writes += 1;
    });

    await expect(
      transferDag({ root: cid, blocks, kubo, limits: { maxBytes: bytes.byteLength - 1 } }),
    ).rejects.toThrow(/maxBytes/);
    expect(writes).toBe(0);
  });

  it('限制 DAG graph depth 與單塊 fan-out', async () => {
    const childBytes = dagCbor.encode({ value: 'child' });
    const childCid = await dagCborCid(childBytes);
    const parentBytes = dagCbor.encode({ a: CID.parse(childCid), b: CID.parse(childCid) });
    const parentCid = await dagCborCid(parentBytes);
    const blocks = blockSource(
      new Map<string, Uint8Array>([
        [parentCid, parentBytes],
        [childCid, childBytes],
      ]),
    );

    await expect(
      transferDag({ root: parentCid, blocks, kubo: kuboSink(), limits: { maxDepth: 0 } }),
    ).rejects.toThrow(/maxDepth/);
    await expect(
      transferDag({
        root: parentCid,
        blocks,
        kubo: kuboSink(),
        limits: { maxLinksPerBlock: 1 },
      }),
    ).rejects.toThrow(/maxLinksPerBlock/);
  });

  it('限制 decoded IPLD nesting，並在 AbortSignal 已取消時不讀取來源', async () => {
    let nested: unknown = 'leaf';
    for (let i = 0; i < 8; i += 1) nested = { nested };
    const bytes = dagCbor.encode(nested);
    const cid = await dagCborCid(bytes);
    let reads = 0;
    const blocks = blockSource(new Map([[cid, bytes]]), () => {
      reads += 1;
    });
    await expect(
      transferDag({ root: cid, blocks, kubo: kuboSink(), limits: { maxIpldNesting: 3 } }),
    ).rejects.toThrow(/maxIpldNesting/);

    const controller = new AbortController();
    controller.abort();
    await expect(
      transferDag({ root: cid, blocks, kubo: kuboSink(), signal: controller.signal }),
    ).rejects.toThrow(/aborted/);
    expect(reads).toBe(1);
  });

  it('來源區塊的 bytes 與 CID 不符：拒絕並點名該 CID，不寫入 Kubo', async () => {
    const bytes = new TextEncoder().encode('declared bytes');
    const cid = await rawCid(bytes);
    let writes = 0;
    const blocks = blockSource(new Map([[cid, new TextEncoder().encode('different bytes')]]));
    const kubo = kuboSink(() => {
      writes += 1;
    });

    await expect(transferDag({ root: cid, blocks, kubo })).rejects.toThrow(
      `transferDag：區塊 bytes 與 CID 不符：${cid}`,
    );
    expect(writes).toBe(0);
  });

  it('CID 的 codec 為 json（raw、dag-pb、dag-cbor 之外）：拒絕並點名 codec，不寫入 Kubo', async () => {
    const bytes = new TextEncoder().encode('{"sample":true}');
    const cid = CID.createV1(0x0200, await sha256.digest(bytes)).toString();
    let writes = 0;
    const blocks = blockSource(new Map([[cid, bytes]]));
    const kubo = kuboSink(() => {
      writes += 1;
    });

    await expect(transferDag({ root: cid, blocks, kubo })).rejects.toThrow(
      'transferDag：不支援的 CID codec：512',
    );
    expect(writes).toBe(0);
  });
});

/** 在期限內等到 promise 完成；逾期以點名事件的錯誤失敗，讓測試不必等到整體時限。 */
async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}沒有在 ${ms} ms 內發生`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 停住到收到的 signal 中止為止的 Kubo 請求；沒有收到 signal 時一直停住。 */
function stalledUntilAborted<T>(signal: AbortSignal | undefined): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

describe('Kubo 請求進行中呼叫端中止', () => {
  it('transferDag：hasBlock 停住時中止，signal 傳到 Kubo 並以中止原因失敗', async () => {
    const bytes = new TextEncoder().encode('raw leaf waiting on kubo');
    const cid = await rawCid(bytes);
    const received: (AbortSignal | undefined)[] = [];
    let reachHasBlock: () => void = () => undefined;
    const reachedHasBlock = new Promise<void>((resolve) => {
      reachHasBlock = resolve;
    });
    const kubo: KuboClient = {
      ...kuboSink(),
      hasBlock(_cid, signal) {
        received.push(signal);
        reachHasBlock();
        return stalledUntilAborted<boolean>(signal);
      },
    };
    const controller = new AbortController();
    const reason = new Error('caller aborted transfer');
    const transfer = transferDag({
      root: cid,
      blocks: blockSource(new Map([[cid, bytes]])),
      kubo,
      signal: controller.signal,
    });
    await reachedHasBlock;
    controller.abort(reason);
    await expect(within(transfer, 1_000, 'transferDag 結束')).rejects.toBe(reason);
    expect(received).toEqual([controller.signal]);
  });

  it('measureCompleteDag：blockGet 停住時中止，signal 傳到 Kubo，以中止原因拋出', async () => {
    const bytes = new TextEncoder().encode('raw leaf measured from kubo');
    const cid = await rawCid(bytes);
    const received: (AbortSignal | undefined)[] = [];
    let reachBlockGet: () => void = () => undefined;
    const reachedBlockGet = new Promise<void>((resolve) => {
      reachBlockGet = resolve;
    });
    const kubo: KuboClient = {
      ...kuboSink(),
      blockGet(_cid, signal) {
        received.push(signal);
        reachBlockGet();
        return stalledUntilAborted<Uint8Array>(signal);
      },
    };
    const controller = new AbortController();
    const measuring = measureCompleteDag({ root: cid, kubo, signal: controller.signal });
    await reachedBlockGet;
    const reason = new Error('caller aborted measurement');
    controller.abort(reason);
    await expect(within(measuring, 1_000, 'measureCompleteDag 結束')).rejects.toBe(reason);
    expect(received).toEqual([controller.signal]);
  });
});

function blockSource(
  source: Map<string, Uint8Array>,
  onRead: () => void = () => undefined,
): BlockAccess {
  return {
    async get(cid) {
      onRead();
      return source.get(String(cid)) ?? null;
    },
    async putDagCbor(): Promise<never> {
      throw new Error('test must not write through BlockAccess');
    },
    async putRaw(): Promise<never> {
      throw new Error('test must not write through BlockAccess');
    },
    async pin(): Promise<never> {
      throw new Error('test must not pin through BlockAccess');
    },
  };
}

function kuboSink(onWrite: () => void = () => undefined): KuboClient {
  return {
    async blockPut(bytes, codec) {
      onWrite();
      return codec === 'raw' ? rawCid(bytes) : dagCborCid(bytes);
    },
    async hasBlock() {
      return false;
    },
    async stats() {
      return { repoSizeBytes: 0, availableBytes: 0 };
    },
  };
}

describe('hasCompleteDag', () => {
  it('完整且 CID 相符的 raw UGC leaf 回 true', async () => {
    const bytes = new TextEncoder().encode('opaque raw leaf');
    const cid = await rawCid(bytes);
    const kubo: KuboClient = {
      async blockPut(): Promise<never> {
        throw new Error('completeness check must not write');
      },
      async hasBlock() {
        return true;
      },
      async blockGet(requested) {
        if (requested !== cid) throw kuboBlockNotFoundError(requested);
        return bytes;
      },
      async stats() {
        return { repoSizeBytes: 0, availableBytes: 0 };
      },
    };

    await expect(hasCompleteDag({ root: cid, kubo })).resolves.toBe(true);
  });

  it('完整 DAG 可重算 block count 與 logical bytes，Kubo 回報缺塊時為 absent 並點名該塊', async () => {
    const childBytes = dagCbor.encode({ value: 'child' });
    const childCid = await dagCborCid(childBytes);
    const parentBytes = dagCbor.encode({ child: CID.parse(childCid) });
    const parentCid = await dagCborCid(parentBytes);
    const stored = new Map<string, Uint8Array>([
      [parentCid, parentBytes],
      [childCid, childBytes],
    ]);
    const kubo: KuboClient = {
      async blockPut(): Promise<never> {
        throw new Error('measurement must not write');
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
    };

    await expect(measureCompleteDag({ root: parentCid, kubo })).resolves.toEqual({
      kind: 'complete',
      measurement: {
        blockCount: 2,
        logicalDagBytes: parentBytes.byteLength + childBytes.byteLength,
        blocks: [
          { cid: parentCid, sizeBytes: parentBytes.byteLength },
          { cid: childCid, sizeBytes: childBytes.byteLength },
        ],
      },
    });
    stored.delete(childCid);
    await expect(measureCompleteDag({ root: parentCid, kubo })).resolves.toEqual({
      kind: 'absent',
      cid: childCid,
    });
  });

  it('root block 存在但 dag-cbor child 缺少時回 false', async () => {
    const childBytes = dagCbor.encode({ value: 'child' });
    const childCid = await dagCborCid(childBytes);
    const parentBytes = dagCbor.encode({ child: CID.parse(childCid) });
    const parentCid = await dagCborCid(parentBytes);
    const stored = new Map<string, Uint8Array>([[parentCid, parentBytes]]);
    const kubo: KuboClient = {
      async blockPut(): Promise<never> {
        throw new Error('completeness check must not write');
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
    };

    await expect(hasCompleteDag({ root: parentCid, kubo })).resolves.toBe(false);
  });
});

describe('measureCompleteDag 的三種結果與暫時錯誤', () => {
  /** 只讀得到 `stored` 的 Kubo 替身；`failure` 不為 undefined 時每次 blockGet 都拋出它。 */
  const readOnlyKubo = (stored: Map<string, Uint8Array>, failure?: unknown): KuboClient => ({
    async blockPut(): Promise<never> {
      throw new Error('measurement must not write');
    },
    async hasBlock(cid) {
      return stored.has(cid);
    },
    async blockGet(cid) {
      if (failure !== undefined) throw failure;
      const bytes = stored.get(cid);
      if (bytes === undefined) throw kuboBlockNotFoundError(cid);
      return bytes;
    },
    async stats() {
      return { repoSizeBytes: 0, availableBytes: 0 };
    },
  });

  it('根區塊經 Kubo 回報不在本機：absent 並點名根區塊', async () => {
    const cid = await rawCid(new TextEncoder().encode('absent root'));
    await expect(measureCompleteDag({ root: cid, kubo: readOnlyKubo(new Map()) })).resolves.toEqual(
      { kind: 'absent', cid },
    );
  });

  it('位元組與 CID 不符：invalid（hash-mismatch）', async () => {
    const cid = await rawCid(new TextEncoder().encode('expected bytes'));
    const kubo = readOnlyKubo(new Map([[cid, new TextEncoder().encode('other bytes')]]));
    await expect(measureCompleteDag({ root: cid, kubo })).resolves.toEqual({
      kind: 'invalid',
      cid,
      reason: 'hash-mismatch',
    });
  });

  it('超過大小上限：invalid（limit-exceeded）', async () => {
    const bytes = new TextEncoder().encode('bytes over the limit');
    const cid = await rawCid(bytes);
    await expect(
      measureCompleteDag({
        root: cid,
        kubo: readOnlyKubo(new Map([[cid, bytes]])),
        limits: { maxBytes: 1 },
      }),
    ).resolves.toEqual({ kind: 'invalid', cid, reason: 'limit-exceeded' });
  });

  /** 一個 dag-cbor 父區塊連到一個 dag-cbor 子區塊。 */
  const parentWithChild = async (label: string) => {
    const childBytes = dagCbor.encode({ label: `${label} child` });
    const childCid = await dagCborCid(childBytes);
    const parentBytes = dagCbor.encode({ child: CID.parse(childCid) });
    const parentCid = await dagCborCid(parentBytes);
    const stored = new Map<string, Uint8Array>([
      [parentCid, parentBytes],
      [childCid, childBytes],
    ]);
    return { parentCid, childCid, kubo: readOnlyKubo(stored) };
  };

  it('上限內完整：complete，兩塊都量到', async () => {
    const { parentCid, childCid, kubo } = await parentWithChild('within limits');
    const result = await measureCompleteDag({ root: parentCid, kubo });
    expect(result.kind).toBe('complete');
    expect(result.kind === 'complete' ? result.measurement.blocks.map((b) => b.cid) : []).toEqual([
      parentCid,
      childCid,
    ]);
  });

  it('超過區塊數上限：invalid（limit-exceeded），點名超出的區塊', async () => {
    const { parentCid, childCid, kubo } = await parentWithChild('over max blocks');
    await expect(
      measureCompleteDag({ root: parentCid, kubo, limits: { maxBlocks: 1 } }),
    ).resolves.toEqual({ kind: 'invalid', cid: childCid, reason: 'limit-exceeded' });
  });

  it('超過深度上限：invalid（limit-exceeded），點名超出的區塊', async () => {
    const { parentCid, childCid, kubo } = await parentWithChild('over max depth');
    await expect(
      measureCompleteDag({ root: parentCid, kubo, limits: { maxDepth: 0 } }),
    ).resolves.toEqual({ kind: 'invalid', cid: childCid, reason: 'limit-exceeded' });
  });

  it('dag-pb 根區塊不是 canonical UnixFS 檔案（沒有 Data）：invalid（non-canonical）', async () => {
    const bytes = dagPb.encode({ Links: [] });
    const cid = await dagPbCid(bytes);
    await expect(
      measureCompleteDag({ root: cid, kubo: readOnlyKubo(new Map([[cid, bytes]])) }),
    ).resolves.toEqual({ kind: 'invalid', cid, reason: 'non-canonical' });
  });

  it('不支援的 codec（json）：invalid（unsupported-codec）', async () => {
    const bytes = new TextEncoder().encode('{"sample":true}');
    const cid = CID.createV1(0x0200, await sha256.digest(bytes)).toString();
    await expect(
      measureCompleteDag({ root: cid, kubo: readOnlyKubo(new Map([[cid, bytes]])) }),
    ).resolves.toEqual({ kind: 'invalid', cid, reason: 'unsupported-codec' });
  });

  it('根 CID 無法解析：invalid（invalid-cid），不讀 Kubo', async () => {
    await expect(
      measureCompleteDag({ root: 'not-a-cid', kubo: readOnlyKubo(new Map(), new Error('unused')) }),
    ).resolves.toEqual({ kind: 'invalid', cid: 'not-a-cid', reason: 'invalid-cid' });
  });

  it.each([
    [
      'Kubo 其他 500',
      new KuboClientError('/api/v0/block/get', 500, JSON.stringify({ Message: 'sample failure' })),
    ],
    ['Kubo 逾時', new RequestTimeoutError('kubo', 'POST /api/v0/block/get', 30_000)],
    ['網路錯誤', new TypeError('fetch failed')],
  ])('%s：原樣拋出', async (_label, failure) => {
    const cid = await rawCid(new TextEncoder().encode('transient read'));
    await expect(
      measureCompleteDag({ root: cid, kubo: readOnlyKubo(new Map(), failure) }),
    ).rejects.toBe(failure);
  });

  it('Kubo 客戶端沒有 blockGet：拋出', async () => {
    const cid = await rawCid(new TextEncoder().encode('no block get'));
    await expect(measureCompleteDag({ root: cid, kubo: kuboSink() })).rejects.toThrow('blockGet');
  });
});
