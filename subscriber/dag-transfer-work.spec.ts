import * as dagCbor from '@ipld/dag-cbor';
import * as dagPb from '@ipld/dag-pb';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { describe, expect, it } from 'vitest';
import { Protocol } from '../core';
import {
  DagTransferLimitError,
  InvalidWorkError,
  measureCompleteDag,
  transferDag,
} from './dag-transfer';
import {
  authorOf,
  CHUNK,
  cidOf,
  contentBytes,
  contentDagOf,
  createKuboRepoModel,
  identityCidOf,
  sourceOf,
  unixFsNode,
  workOf,
  type DagFixture,
} from './work.test-support';

const single = contentDagOf(contentBytes(4_096));
const multi = contentDagOf(contentBytes(CHUNK + 17));
const repeated = contentDagOf(new Uint8Array(3 * CHUNK).fill(7));
const repeatedWithTail = contentDagOf(new Uint8Array(2 * CHUNK + 5).fill(7));

/** 以任意欄位值組出一個 dag-cbor 根，連同既有區塊。 */
function cborRoot(value: unknown, blocks: DagFixture['blocks'] = new Map()): DagFixture {
  const bytes = dagCbor.encode(value);
  const root = cidOf(bytes, dagCbor.code);
  return { root, blocks: new Map([[root, bytes], ...blocks]) };
}

/** 內容根換成指定的 dag-pb 節點。 */
function contentOfNode(node: Uint8Array, leaves: readonly Uint8Array[]): DagFixture {
  const root = cidOf(node, dagPb.code);
  return {
    root,
    blocks: new Map([
      [root, node],
      ...leaves.map((leaf): [string, Uint8Array] => [cidOf(leaf, raw.code), leaf]),
    ]),
  };
}

describe('內容 DAG 的標準形', () => {
  it.each([
    ['1 MiB 加 17 bytes', multi, 'bafybeigm3nga2cn5kpgemolk2vluvvcciygf7szglr6k7gv5yycdbjsliu', 3],
    [
      '三個相同的 1 MiB 區塊',
      repeated,
      'bafybeihdndb4izktxzkwahg3pwgg4f3ijstijw4522czwyhfl4r4noyliq',
      2,
    ],
    [
      '兩個相同的 1 MiB 區塊加 5 bytes',
      repeatedWithTail,
      'bafybeid5sflihxsrti5xbnnl44ljp4sdt73bq6kvya33hs2aoqfyueifla',
      3,
    ],
  ])('%s：與 client 匯入器的固定 CID 相同，並可搬運', async (_label, dag, golden, blockCount) => {
    expect(dag.root).toBe(golden);
    const kubo = createKuboRepoModel();
    const result = await transferDag({ root: dag.root, blocks: sourceOf(dag), kubo });
    expect(result.blockCount).toBe(blockCount);
    expect(result.work).toBeUndefined();
    expect(new Set(kubo.stored.keys())).toEqual(new Set(dag.blocks.keys()));
  });

  const full = contentBytes(CHUNK);
  const tail = contentBytes(17, 1);
  const fullCid = cidOf(full, raw.code);
  const tailCid = cidOf(tail, raw.code);
  const standard = unixFsNode([
    { cid: fullCid, size: CHUNK },
    { cid: tailCid, size: 17 },
  ]);
  const decoded = dagPb.decode(standard);
  const empty = new Uint8Array();
  const overChunk = contentBytes(CHUNK + 1);
  const maxLinks = Array.from({ length: Protocol.ugc.UGC_MAX_UNIXFS_LINKS }, () => ({
    cid: fullCid,
    size: CHUNK,
  }));

  it('子塊數與內容總長都等於上限：搬運與量測都完成', async () => {
    const dag = contentOfNode(unixFsNode(maxLinks), [full]);
    const kubo = createKuboRepoModel();
    const expected = { blockCount: 2, logicalContentBytes: Protocol.ugc.UGC_LOGICAL_MAX_BYTES };
    await expect(
      transferDag({ root: dag.root, blocks: sourceOf(dag), kubo }),
    ).resolves.toMatchObject(expected);
    await expect(measureCompleteDag({ root: dag.root, kubo })).resolves.toMatchObject({
      kind: 'complete',
      measurement: expected,
    });
  });

  it('raw 內容剛好 1 MiB：搬運與量測都完成；多 1 byte 時搬運為 DagTransferLimitError，量測為 limit-exceeded', async () => {
    const kubo = createKuboRepoModel();
    const exact = contentDagOf(full);
    await expect(
      transferDag({ root: exact.root, blocks: sourceOf(exact), kubo }),
    ).resolves.toMatchObject({ blockCount: 1, logicalContentBytes: CHUNK });
    await expect(measureCompleteDag({ root: exact.root, kubo })).resolves.toMatchObject({
      kind: 'complete',
    });

    const root = cidOf(overChunk, raw.code);
    const over = { blocks: new Map([[root, overChunk]]) };
    await expect(transferDag({ root, blocks: sourceOf(over), kubo })).rejects.toBeInstanceOf(
      DagTransferLimitError,
    );
    kubo.stored.set(root, overChunk);
    await expect(measureCompleteDag({ root, kubo })).resolves.toEqual({
      kind: 'invalid',
      cid: root,
      reason: 'limit-exceeded',
    });
  });

  it.each<[string, Uint8Array, readonly Uint8Array[]]>([
    ['只有一個子塊', unixFsNode([{ cid: fullCid, size: CHUNK }]), [full]],
    [
      '第一塊不足 1 MiB',
      unixFsNode([
        { cid: tailCid, size: 17 },
        { cid: fullCid, size: CHUNK },
      ]),
      [full, tail],
    ],
    [
      '最後一塊是 0 bytes',
      unixFsNode([
        { cid: fullCid, size: CHUNK },
        { cid: cidOf(empty, raw.code), size: 0 },
      ]),
      [full, empty],
    ],
    [
      '連結省略 Name',
      dagPb.encode({
        Data: decoded.Data!,
        Links: decoded.Links.map(({ Hash, Tsize }) => ({ Hash, Tsize: Tsize! })),
      }),
      [full, tail],
    ],
    [
      '連結省略 Tsize',
      dagPb.encode({
        Data: decoded.Data!,
        Links: decoded.Links.map(({ Hash }) => ({ Hash, Name: '' })),
      }),
      [full, tail],
    ],
    [
      '同一個 CID 宣告兩種大小',
      unixFsNode([
        { cid: fullCid, size: CHUNK },
        { cid: fullCid, size: 17 },
      ]),
      [full],
    ],
    [
      'Data 的 filesize 排在 type 之前',
      dagPb.encode({
        Data: new Uint8Array([
          ...decoded.Data!.subarray(2, 6),
          ...decoded.Data!.subarray(0, 2),
          ...decoded.Data!.subarray(6),
        ]),
        Links: decoded.Links.map(({ Hash, Name, Tsize }) => ({ Hash, Name: Name!, Tsize: Tsize! })),
      }),
      [full, tail],
    ],
    [
      'filesize 比 blocksizes 的總和多 1',
      dagPb.encode({
        Data: decoded.Data!.map((byte, index) => (index === 3 ? byte + 1 : byte)),
        Links: decoded.Links.map(({ Hash, Name, Tsize }) => ({ Hash, Name: Name!, Tsize: Tsize! })),
      }),
      [full, tail],
    ],
    [
      '最後一塊是 1 MiB 加 1 byte',
      unixFsNode([
        { cid: fullCid, size: CHUNK },
        { cid: cidOf(overChunk, raw.code), size: CHUNK + 1 },
      ]),
      [full, overChunk],
    ],
    [
      '子塊的 codec 是 dag-pb',
      unixFsNode([
        { cid: fullCid, size: CHUNK },
        { cid: cidOf(standard, dagPb.code), size: standard.byteLength },
      ]),
      [full],
    ],
    [
      '子塊的雜湊是 identity',
      unixFsNode([
        { cid: fullCid, size: CHUNK },
        { cid: identityCidOf(tail), size: 17 },
      ]),
      [full],
    ],
    [
      '內容總長超過上限 1 byte',
      unixFsNode([...maxLinks, { cid: cidOf(contentBytes(1), raw.code), size: 1 }]),
      [full, contentBytes(1)],
    ],
  ])('%s：量測為 non-canonical，搬運失敗', async (_label, node, leaves) => {
    const dag = contentOfNode(node, leaves);
    const kubo = createKuboRepoModel();
    const error = await transferDag({ root: dag.root, blocks: sourceOf(dag), kubo }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toMatchObject({ message: 'transferDag：非 canonical UnixFS 節點' });
    expect(error).not.toBeInstanceOf(InvalidWorkError);
    expect(kubo.stored.size).toBe(0);
    for (const [cid, bytes] of dag.blocks) kubo.stored.set(cid, bytes);
    await expect(measureCompleteDag({ root: dag.root, kubo })).resolves.toEqual({
      kind: 'invalid',
      cid: dag.root,
      reason: 'non-canonical',
    });
  });
});

it('帳本 DAG 連到 raw 區塊：搬運與量測都完成', async () => {
  const ledger = cborRoot({ link: CID.parse(single.root) }, single.blocks);
  const kubo = createKuboRepoModel();
  await expect(
    transferDag({ root: ledger.root, blocks: sourceOf(ledger), kubo }),
  ).resolves.toMatchObject({ blockCount: 2 });
  await expect(measureCompleteDag({ root: ledger.root, kubo })).resolves.toMatchObject({
    kind: 'complete',
    measurement: { blockCount: 2 },
  });
});

it('Kubo 回傳的 CID 與寫入的區塊不同：搬運失敗', async () => {
  const kubo = { ...createKuboRepoModel(), blockPut: async () => multi.root };
  await expect(transferDag({ root: single.root, blocks: sourceOf(single), kubo })).rejects.toThrow(
    `transferDag：kubo 回傳 CID 與預期不符（預期 ${single.root}、實得 ${multi.root}）`,
  );
});

it('帳本 DAG 連到 dag-pb 區塊：量測為 unsupported-codec', async () => {
  const ledger = cborRoot({ link: CID.parse(multi.root) }, multi.blocks);
  const kubo = createKuboRepoModel();
  for (const [cid, bytes] of ledger.blocks) kubo.stored.set(cid, bytes);
  await expect(measureCompleteDag({ root: ledger.root, kubo })).resolves.toEqual({
    kind: 'invalid',
    cid: multi.root,
    reason: 'unsupported-codec',
  });
});

describe('以作品 CID 搬運', () => {
  it.each([single.root, multi.root])('CID 的 codec 不是 dag-cbor：不向來源取區塊', async (root) => {
    const requested: string[] = [];
    await expect(
      transferDag({
        root,
        blocks: {
          get: async (cid) => {
            requested.push(cid);
            return null;
          },
        },
        kubo: createKuboRepoModel(),
        work: {},
      }),
    ).rejects.toBeInstanceOf(InvalidWorkError);
    expect(requested).toEqual([]);
  });

  it.each([
    ['單塊內容', single, 2],
    ['多塊內容', multi, 4],
    ['含重複區塊的內容', repeated, 3],
  ])('%s：搬運作品根與內容，量測含作品根區塊', async (_label, content, blockCount) => {
    const work = workOf(1, content);
    const kubo = createKuboRepoModel();
    const result = await transferDag({
      root: work.root,
      blocks: sourceOf(work),
      kubo,
      work: { record: { author: work.author, content: work.content } },
    });
    expect(result).toMatchObject({
      blockCount,
      logicalDagBytes: work.totalBytes,
      newPhysicalBytes: work.totalBytes,
      work: { author: work.author, content: work.content },
      complete: true,
    });
    expect(new Set(kubo.stored.keys())).toEqual(new Set(work.blocks.keys()));

    const measured = await measureCompleteDag({ root: work.root, kubo });
    expect(measured).toMatchObject({
      kind: 'complete',
      measurement: {
        blockCount,
        logicalDagBytes: work.totalBytes,
        work: { author: work.author, content: work.content },
      },
    });
  });

  it('onContent 在寫入任何區塊之前以內容 CID 呼叫一次；拋出的錯誤原樣傳出，不寫入區塊', async () => {
    const work = workOf(1, multi);
    const kubo = createKuboRepoModel();
    const seen: [string, number][] = [];
    const onContent = (content: string): void => {
      seen.push([content, kubo.stored.size]);
    };
    await transferDag({ root: work.root, blocks: sourceOf(work), kubo, work: { onContent } });
    expect(seen).toEqual([[work.content, 0]]);

    const refusing = createKuboRepoModel();
    const refusal = new Error('refused');
    await expect(
      transferDag({
        root: work.root,
        blocks: sourceOf(work),
        kubo: refusing,
        work: {
          onContent: () => {
            throw refusal;
          },
        },
      }),
    ).rejects.toBe(refusal);
    expect(refusing.stored.size).toBe(0);
  });

  it('同一內容的第二件作品：只新增它的作品根區塊', async () => {
    const first = workOf(1, multi);
    const second = workOf(2, multi);
    const kubo = createKuboRepoModel();
    const blocks = sourceOf(first, second);
    await transferDag({ root: first.root, blocks, kubo, work: {} });
    const result = await transferDag({ root: second.root, blocks, kubo, work: {} });
    expect(second.root).not.toBe(first.root);
    expect(result.logicalDagBytes).toBe(second.totalBytes);
    expect(result.newPhysicalBytes).toBe(second.blocks.get(second.root)!.byteLength);
  });

  const good = workOf(1, multi);
  const author = authorOf(1);
  const contentLink = CID.parse(multi.root);
  const leafCid = [...multi.blocks.keys()][1]!;

  it.each<[string, DagFixture]>([
    ['內容 CID（dag-pb）', multi],
    ['內容 CID（raw）', single],
    ['帳本用的 dag-cbor 區塊', cborRoot({ kind: 'sample' })],
    ['format 不同', cborRoot({ author, content: contentLink, format: 'sample/1' }, multi.blocks)],
    [
      '多一個欄位',
      cborRoot({ author, content: contentLink, format: 'open4wd-work/1', extra: 1 }, multi.blocks),
    ],
    [
      'content 是字串',
      cborRoot({ author, content: multi.root, format: 'open4wd-work/1' }, multi.blocks),
    ],
  ])('要求作品而根是%s：InvalidWorkError，不寫入 Kubo', async (_label, dag) => {
    const kubo = createKuboRepoModel();
    await expect(
      transferDag({ root: dag.root, blocks: sourceOf(dag), kubo, work: {} }),
    ).rejects.toBeInstanceOf(InvalidWorkError);
    expect(kubo.stored.size).toBe(0);
  });

  it.each([
    ['author', { author: authorOf(2), content: good.content }],
    ['content', { author: good.author, content: single.root }],
  ])('帳本紀錄的 %s 與作品根不同：InvalidWorkError，不寫入 Kubo', async (_label, record) => {
    const kubo = createKuboRepoModel();
    await expect(
      transferDag({ root: good.root, blocks: sourceOf(good), kubo, work: { record } }),
    ).rejects.toBeInstanceOf(InvalidWorkError);
    expect(kubo.stored.size).toBe(0);
  });

  it.each([
    ['作品根', good.root],
    ['內容根', good.content],
    ['內容子塊', leafCid],
  ])('來源給的%s bytes 與 CID 不符：失敗並點名該 CID，該塊不寫入 Kubo', async (_label, cid) => {
    const other = workOf(2, multi);
    const blocks = new Map([...good.blocks, [cid, other.blocks.get(other.root)!]] as const);
    const kubo = createKuboRepoModel();
    await expect(
      transferDag({ root: good.root, blocks: sourceOf({ blocks }), kubo, work: {} }),
    ).rejects.toThrow(`transferDag：區塊 bytes 與 CID 不符：${cid}`);
    expect(kubo.stored.has(cid)).toBe(false);
  });

  it('內容不符合 profile：InvalidWorkError', async () => {
    const chunk = contentBytes(CHUNK);
    const node = unixFsNode([{ cid: cidOf(chunk, raw.code), size: CHUNK }]);
    const work = workOf(1, contentOfNode(node, [chunk]));
    await expect(
      transferDag({
        root: work.root,
        blocks: sourceOf(work),
        kubo: createKuboRepoModel(),
        work: {},
      }),
    ).rejects.toBeInstanceOf(InvalidWorkError);
  });

  it('子塊長度與宣告不同：InvalidWorkError', async () => {
    const full = contentBytes(CHUNK);
    const tail = contentBytes(17);
    const node = unixFsNode([
      { cid: cidOf(full, raw.code), size: CHUNK },
      { cid: cidOf(tail, raw.code), size: 18 },
    ]);
    const work = workOf(1, contentOfNode(node, [full, tail]));
    await expect(
      transferDag({
        root: work.root,
        blocks: sourceOf(work),
        kubo: createKuboRepoModel(),
        work: {},
      }),
    ).rejects.toBeInstanceOf(InvalidWorkError);
  });

  it('raw 內容超過一個區塊的大小：DagTransferLimitError', async () => {
    const bytes = contentBytes(CHUNK + 1);
    const root = cidOf(bytes, raw.code);
    const work = workOf(1, { root, blocks: new Map([[root, bytes]]) });
    await expect(
      transferDag({
        root: work.root,
        blocks: sourceOf(work),
        kubo: createKuboRepoModel(),
        work: {},
      }),
    ).rejects.toBeInstanceOf(DagTransferLimitError);
  });

  it('大小上限等於全部區塊的總和時完成，少 1 byte 時 DagTransferLimitError', async () => {
    const blocks = sourceOf(good);
    const run = (maxBytes: number) =>
      transferDag({
        root: good.root,
        blocks,
        kubo: createKuboRepoModel(),
        limits: { maxBytes },
        work: {},
      });
    await expect(run(good.totalBytes)).resolves.toMatchObject({ complete: true });
    await expect(run(good.totalBytes - 1)).rejects.toBeInstanceOf(DagTransferLimitError);
  });
});
