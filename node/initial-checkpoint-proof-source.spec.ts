import { pbkdf2 } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClassicLevel } from 'classic-level';
import { base32 } from 'multiformats/bases/base32';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LEDGER_CONTENT_BLOCK_MAX_BYTES,
  buildInitialCheckpointProof,
  chainIdFromLedgerAddress,
  combineInitialCheckpointProofSources,
  type ChainId,
  type CID,
  type InitialCheckpointProofSource,
} from '../core';
import {
  base32Padded,
  base32UpperCaseAfterPrefix,
  base36Spelling,
  base58WithCharOutsideAlphabet,
} from '../scripts/cid-spellings.test-support';
import { makeInitialCheckpointProofBundleFixture } from '../scripts/initial-checkpoint-proof-bundle.test-support';
import { createTestScratchDir } from '../scripts/test-scratch.test-support';
import { checkpointStorageDirectory } from './checkpoint-storage';
import {
  InitialCheckpointProofSourceError,
  detectInitialCheckpointProofSourceKind,
  openExtraInitialCheckpointProofSource,
  openPinningDataDirSource,
  withInitialCheckpointProofReadTimeout,
  type OpenedInitialCheckpointProofSource,
} from './initial-checkpoint-proof-source';
import {
  classifyProofBlocks,
  writeBlocksDir,
  writePinningDataDir,
  writeSignerDataDir,
} from './initial-checkpoint-proof-source.test-support';
import { isLevelLockedError } from './ledger-data-diagnosis';
import { directoryDigest } from './ledger-node.test-support';

const scratchDirs: string[] = [];
const opened: OpenedInitialCheckpointProofSource[] = [];
afterEach(async () => {
  while (opened.length > 0) await opened.pop()!.close();
  while (scratchDirs.length > 0)
    rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

const scratch = (): string => {
  const dir = createTestScratchDir('o4wd-proof-source');
  scratchDirs.push(dir);
  return dir;
};

const track = (source: OpenedInitialCheckpointProofSource): OpenedInitialCheckpointProofSource => {
  opened.push(source);
  return source;
};

/** LevelDB 開庫時可能更新或新增的檔案：鎖、執行紀錄、版本檔、日誌與資料檔。 */
const LEVEL_BOOKKEEPING = /^(LOCK|LOG|LOG\.old|CURRENT|MANIFEST-\d+|\d+\.log|\d+\.ldb)$/u;

/** 兩次目錄摘要之間新增、刪除或內容改變的路徑。 */
function changedPaths(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((path) => before[path] !== after[path])
    .sort();
}

/** 單代 fixture 與它的資料目錄排法。 */
async function fixtureWithDataDir(contents: 'full' | 'without-content' = 'full') {
  const fixture = await makeInitialCheckpointProofBundleFixture();
  const classified = classifyProofBlocks(fixture.proof, fixture.blocks);
  const chainId = chainIdFromLedgerAddress(fixture.proof.sourceLedgerAddress);
  const dataDir = join(scratch(), 'data');
  await writePinningDataDir(dataDir, chainId, {
    bodies: new Map([classified.body]),
    certificates: new Map([[classified.body[0], classified.certificate]]),
    ...(contents === 'full'
      ? { ledgerBlocks: classified.content, entryBlocks: classified.heads }
      : {}),
  });
  return { fixture, classified, chainId, dataDir };
}

const buildFrom = (
  fixture: Awaited<ReturnType<typeof makeInitialCheckpointProofBundleFixture>>,
  sources: readonly OpenedInitialCheckpointProofSource[],
) =>
  buildInitialCheckpointProof({
    sourceLedgerAddress: fixture.proof.sourceLedgerAddress,
    sourceGenesisSigners: fixture.proof.sourceGenesisSigners,
    sourceNetworkLabel: fixture.proof.sourceNetworkLabel,
    sourceChainGeneration: fixture.proof.sourceChainGeneration,
    sourceRebirthCommitment: fixture.proof.sourceRebirthCommitment,
    checkpointCid: fixture.proof.checkpointCid,
    sourceMinimumCheckpointTimestamp: fixture.proof.sourceMinimumCheckpointTimestamp,
    source: combineInitialCheckpointProofSources(sources.map(({ source }) => source)),
  });

describe('pinning 資料目錄的讀取器', () => {
  it('由檢查點庫、ledger-blocks 與 entry-blocks 推算出與 fixture 相同的描述；blockstore 目錄不變，檢查點庫只有 LevelDB 的開庫檔案變動', async () => {
    const { fixture, chainId, dataDir } = await fixtureWithDataDir();
    const before = directoryDigest(dataDir);
    const source = track(await openPinningDataDirSource(dataDir, chainId));
    expect(source.kind).toBe('pinning-data-dir');
    const { proof, bundle } = await buildFrom(fixture, [source]);
    await opened.pop()!.close();

    expect(proof).toEqual(fixture.proof);
    expect(bundle.blocks.map(({ cid }) => cid).sort()).toEqual([...fixture.blocks.keys()].sort());
    const changed = changedPaths(before, directoryDigest(dataDir));
    const storePrefix = `checkpoints/${chainId}/`;
    for (const path of changed) {
      expect(path.startsWith(storePrefix), path).toBe(true);
      expect(path.slice(storePrefix.length), path).toMatch(LEVEL_BOOKKEEPING);
    }
  });

  it('檢查點庫的本體與 CID 不符時改讀 ledger-blocks 的本體', async () => {
    const { fixture, classified, chainId } = await fixtureWithDataDir();
    const dataDir = join(scratch(), 'data');
    await writePinningDataDir(dataDir, chainId, {
      bodies: new Map([[classified.body[0], new Uint8Array([1, 2, 3])]]),
      certificates: new Map([[classified.body[0], classified.certificate]]),
      ledgerBlocks: new Map([...classified.content, classified.body]),
      entryBlocks: classified.heads,
    });
    const source = track(await openPinningDataDirSource(dataDir, chainId));
    expect((await buildFrom(fixture, [source])).proof).toEqual(fixture.proof);
  });

  it('超過上限的檔案與 Level 值不交回，等於上限時交回', async () => {
    const { classified, chainId, dataDir } = await fixtureWithDataDir();
    const source = track(await openPinningDataDirSource(dataDir, chainId)).source;
    const [contentCid, contentBytes] = [...classified.content][0]!;
    const [headCid, headBytes] = [...classified.heads][0]!;
    const [bodyCid, bodyBytes] = classified.body;
    expect(await source.readContentBlock(contentCid, contentBytes.byteLength - 1)).toBeNull();
    expect(await source.readContentBlock(contentCid, contentBytes.byteLength)).toEqual(
      contentBytes,
    );
    expect(await source.readEntryBlock(headCid, headBytes.byteLength - 1)).toBeNull();
    expect(await source.readEntryBlock(headCid, headBytes.byteLength)).toEqual(headBytes);
    expect(
      await source.readCheckpointCertificate(
        bodyCid,
        classified.certificate.byteLength - 1,
        () => true,
      ),
    ).toBeNull();
    expect(
      await source.readCheckpointCertificate(
        bodyCid,
        classified.certificate.byteLength,
        () => true,
      ),
    ).toEqual(classified.certificate);
    // 檢查點庫的值超過上限、ledger-blocks 沒有這個本體：視同沒有。
    expect(await source.readCheckpointBody(bodyCid, bodyBytes.byteLength - 1)).toBeNull();
    expect(await source.readCheckpointBody(bodyCid, bodyBytes.byteLength)).toEqual(bodyBytes);
  });

  it('資料目錄不存在、沒有這條鏈的檢查點庫時以具名錯誤失敗，不建立任何目錄', async () => {
    const { chainId } = await fixtureWithDataDir();
    const root = scratch();
    await expect(openPinningDataDirSource(join(root, 'absent'), chainId)).rejects.toMatchObject({
      name: 'InitialCheckpointProofSourceError',
      code: 'source-missing',
    });
    const empty = join(root, 'empty');
    mkdirSync(empty);
    await expect(openPinningDataDirSource(empty, chainId)).rejects.toMatchObject({
      code: 'checkpoint-store-missing',
    });
    expect(directoryDigest(root)).toEqual({ 'empty/': '' });
  });

  it('檢查點庫的鎖被另一個開啟者持有時以 source-locked 失敗', async () => {
    const { chainId, dataDir } = await fixtureWithDataDir();
    const holder = new ClassicLevel(
      checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId),
    );
    await holder.open();
    try {
      const failure = await openPinningDataDirSource(dataDir, chainId).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(InitialCheckpointProofSourceError);
      expect(failure).toMatchObject({ code: 'source-locked' });
    } finally {
      await holder.close();
    }
  });
});

describe('額外來源', () => {
  it('治理簽署工具資料目錄（Level、鍵是 CID 字串）補上 pinning 資料目錄沒有的內容塊與 log head', async () => {
    const { fixture, classified, chainId, dataDir } = await fixtureWithDataDir('without-content');
    const signerDir = join(scratch(), 'signer');
    await writeSignerDataDir(signerDir, classified.content, classified.heads);
    expect(await detectInitialCheckpointProofSourceKind(signerDir)).toBe('signer-data-dir');

    const primary = track(await openPinningDataDirSource(dataDir, chainId));
    await expect(buildFrom(fixture, [primary])).rejects.toMatchObject({ code: 'blocks-missing' });
    const extra = track(await openExtraInitialCheckpointProofSource(signerDir, chainId));
    expect(extra.kind).toBe('signer-data-dir');
    expect((await buildFrom(fixture, [primary, extra])).proof).toEqual(fixture.proof);
  });

  it('區塊目錄（每塊一個 <CID>.block）補上缺的區塊，目錄內容不變', async () => {
    const { fixture, classified, chainId, dataDir } = await fixtureWithDataDir('without-content');
    const blocksDir = join(scratch(), 'blocks');
    writeBlocksDir(blocksDir, new Map([...classified.content, ...classified.heads]));
    const before = directoryDigest(blocksDir);
    const extra = track(await openExtraInitialCheckpointProofSource(blocksDir, chainId));
    expect(extra.kind).toBe('blocks-dir');
    const primary = track(await openPinningDataDirSource(dataDir, chainId));
    expect((await buildFrom(fixture, [primary, extra])).proof).toEqual(fixture.proof);
    expect(directoryDigest(blocksDir)).toEqual(before);
  });

  it('另一份 pinning 資料目錄沒有這條鏈的檢查點庫時只讀區塊', async () => {
    const { fixture, classified, chainId, dataDir } = await fixtureWithDataDir('without-content');
    const otherDir = join(scratch(), 'other');
    await writePinningDataDir(otherDir, chainId, {
      ledgerBlocks: classified.content,
      entryBlocks: classified.heads,
    });
    const extra = track(await openExtraInitialCheckpointProofSource(otherDir, chainId));
    expect(extra.kind).toBe('pinning-data-dir');
    const primary = track(await openPinningDataDirSource(dataDir, chainId));
    expect((await buildFrom(fixture, [primary, extra])).proof).toEqual(fixture.proof);
  });

  it('無法辨識排法、同時符合兩種資料目錄或不存在時以具名錯誤失敗', async () => {
    const { chainId } = await fixtureWithDataDir();
    const root = scratch();
    const plain = join(root, 'plain');
    mkdirSync(plain);
    writeFileSync(join(plain, 'notes.txt'), 'not a block');
    const both = join(root, 'both');
    mkdirSync(join(both, 'content-blocks'), { recursive: true });
    mkdirSync(join(both, 'ledger-blocks'));
    for (const directory of [plain, both, join(root, 'empty-dir-absent')])
      await expect(
        openExtraInitialCheckpointProofSource(directory, chainId),
      ).rejects.toBeInstanceOf(InitialCheckpointProofSourceError);
    await expect(detectInitialCheckpointProofSourceKind(plain)).rejects.toMatchObject({
      code: 'source-unrecognized',
    });
    await expect(detectInitialCheckpointProofSourceKind(both)).rejects.toMatchObject({
      code: 'source-unrecognized',
    });
    await expect(
      detectInitialCheckpointProofSourceKind(join(root, 'empty-dir-absent')),
    ).rejects.toMatchObject({ code: 'source-missing' });
  });

  it('治理簽署工具資料目錄的 Level 鎖被持有時以 source-locked 失敗', async () => {
    const { classified, chainId } = await fixtureWithDataDir();
    const signerDir = join(scratch(), 'signer');
    await writeSignerDataDir(signerDir, classified.content);
    const holder = new ClassicLevel(join(signerDir, 'entry-blocks'));
    await holder.open();
    try {
      await expect(openExtraInitialCheckpointProofSource(signerDir, chainId)).rejects.toMatchObject(
        { code: 'source-locked' },
      );
    } finally {
      await holder.close();
    }
  });
});

describe('CID 字串的 canonical 寫法', () => {
  /** base32 內容 CID 的非 canonical 寫法。 */
  const base32Spellings = (cid: CID): readonly (readonly [string, string])[] => [
    ['大寫 base32', base32UpperCaseAfterPrefix(cid)],
    ['補 = 的 base32', base32Padded(cid)],
    ['base36', base36Spelling(cid)],
    ['前後空白', ` ${cid} `],
  ];
  /** base58btc log head 的非 canonical 寫法。 */
  const base58Spellings = (cid: CID): readonly (readonly [string, string])[] => [
    ['base58btc 夾字母表以外的字元', base58WithCharOutsideAlphabet(cid)],
    ['base36', base36Spelling(cid)],
    ['前後空白', ` ${cid} `],
  ];

  /** 三種排法的讀取器，內容塊與 log head 都齊全。 */
  async function openAllKinds() {
    const { classified, chainId, dataDir } = await fixtureWithDataDir();
    const signerDir = join(scratch(), 'signer');
    await writeSignerDataDir(signerDir, classified.content, classified.heads);
    const blocksDir = join(scratch(), 'blocks');
    writeBlocksDir(blocksDir, new Map([...classified.content, ...classified.heads]));
    const sources = [
      track(await openPinningDataDirSource(dataDir, chainId)),
      track(await openExtraInitialCheckpointProofSource(signerDir, chainId)),
      track(await openExtraInitialCheckpointProofSource(blocksDir, chainId)),
    ];
    return { classified, sources };
  }

  it('三種排法的內容塊方法以 canonical base32 字串讀得到內容塊，其他寫法視同沒有', async () => {
    const { classified, sources } = await openAllKinds();
    const [contentCid, contentBytes] = [...classified.content][0]!;
    for (const { kind, source } of sources) {
      expect(
        await source.readContentBlock(contentCid, LEDGER_CONTENT_BLOCK_MAX_BYTES),
        kind,
      ).toEqual(contentBytes);
      for (const [label, spelling] of base32Spellings(contentCid))
        expect(
          await source.readContentBlock(spelling as CID, LEDGER_CONTENT_BLOCK_MAX_BYTES),
          `${kind} ${label}`,
        ).toBeNull();
    }
  });

  it('三種排法的條目方法以 canonical base58btc 字串讀得到 log head，其他寫法視同沒有', async () => {
    const { classified, sources } = await openAllKinds();
    const [headCid, headBytes] = [...classified.heads][0]!;
    for (const { kind, source } of sources) {
      expect(await source.readEntryBlock(headCid, LEDGER_CONTENT_BLOCK_MAX_BYTES), kind).toEqual(
        headBytes,
      );
      for (const [label, spelling] of base58Spellings(headCid))
        expect(
          await source.readEntryBlock(spelling as CID, LEDGER_CONTENT_BLOCK_MAX_BYTES),
          `${kind} ${label}`,
        ).toBeNull();
    }
  });

  it('內容塊方法以條目 hash 查、條目方法以內容 CID 查時都回 null', async () => {
    const { classified, sources } = await openAllKinds();
    const [contentCid] = [...classified.content][0]!;
    const [headCid] = [...classified.heads][0]!;
    for (const { kind, source } of sources) {
      expect(
        await source.readContentBlock(headCid, LEDGER_CONTENT_BLOCK_MAX_BYTES),
        kind,
      ).toBeNull();
      expect(
        await source.readEntryBlock(contentCid, LEDGER_CONTENT_BLOCK_MAX_BYTES),
        kind,
      ).toBeNull();
    }
  });

  it('內容塊以 canonical base58btc、條目以 canonical base32 查詢時都回 null', async () => {
    const { classified, sources } = await openAllKinds();
    const [contentCid] = [...classified.content][0]!;
    const [headCid] = [...classified.heads][0]!;
    const contentAsBase58 = MultiformatsCID.parse(contentCid).toString(base58btc) as CID;
    const headAsBase32 = MultiformatsCID.parse(headCid, base58btc).toString(base32) as CID;
    for (const { kind, source } of sources) {
      expect(
        await source.readContentBlock(contentAsBase58, LEDGER_CONTENT_BLOCK_MAX_BYTES),
        kind,
      ).toBeNull();
      expect(
        await source.readEntryBlock(headAsBase32, LEDGER_CONTENT_BLOCK_MAX_BYTES),
        kind,
      ).toBeNull();
    }
  });

  it('檢查點庫以非 canonical 鍵存放的本體與憑證，以同一寫法查詢時視同沒有', async () => {
    const { classified, chainId } = await fixtureWithDataDir();
    const [bodyCid, bodyBytes] = classified.body;
    const upper = base32UpperCaseAfterPrefix(bodyCid) as CID;
    const dataDir = join(scratch(), 'data');
    await writePinningDataDir(dataDir, chainId, {
      bodies: new Map([[upper, bodyBytes]]),
      certificates: new Map([[upper, classified.certificate]]),
    });
    const source = track(await openPinningDataDirSource(dataDir, chainId)).source;
    expect(await source.readCheckpointBody(upper, LEDGER_CONTENT_BLOCK_MAX_BYTES)).toBeNull();
    expect(
      await source.readCheckpointCertificate(upper, LEDGER_CONTENT_BLOCK_MAX_BYTES, () => true),
    ).toBeNull();
  });

  it('CIDv0 的 Qm 字串在三種排法的兩個方法都回 null', async () => {
    const { chainId } = await fixtureWithDataDir();
    const bytes = new TextEncoder().encode('cid v0 block');
    const cidV0 = MultiformatsCID.createV0(
      Digest.create(0x12, nobleSha256(bytes)),
    ).toString() as CID;
    expect(cidV0.startsWith('Qm')).toBe(true);
    const signerDir = join(scratch(), 'signer');
    await writeSignerDataDir(signerDir, new Map([[cidV0, bytes]]), new Map([[cidV0, bytes]]));
    const blocksDir = join(scratch(), 'blocks');
    writeBlocksDir(blocksDir, new Map([[cidV0, bytes]]));
    const pinningDir = join(scratch(), 'pinning');
    await writePinningDataDir(pinningDir, chainId, {
      ledgerBlocks: new Map([[cidV0, bytes]]),
      entryBlocks: new Map([[cidV0, bytes]]),
    });
    for (const directory of [signerDir, blocksDir, pinningDir]) {
      const { kind, source } = track(
        await openExtraInitialCheckpointProofSource(directory, chainId),
      );
      expect(await source.readContentBlock(cidV0, LEDGER_CONTENT_BLOCK_MAX_BYTES), kind).toBeNull();
      expect(await source.readEntryBlock(cidV0, LEDGER_CONTENT_BLOCK_MAX_BYTES), kind).toBeNull();
    }
  });

  it('治理簽署工具資料目錄與區塊目錄的本體方法只以 canonical base32 字串讀取', async () => {
    const { classified, chainId } = await fixtureWithDataDir();
    const [bodyCid, bodyBytes] = classified.body;
    const v0Bytes = new TextEncoder().encode('cid v0 checkpoint body');
    const cidV0 = MultiformatsCID.createV0(
      Digest.create(0x12, nobleSha256(v0Bytes)),
    ).toString() as CID;
    const signerDir = join(scratch(), 'signer');
    await writeSignerDataDir(
      signerDir,
      new Map([
        [bodyCid, bodyBytes],
        [cidV0, v0Bytes],
      ]),
    );
    const blocksDir = join(scratch(), 'blocks');
    writeBlocksDir(
      blocksDir,
      new Map([
        [bodyCid, bodyBytes],
        [cidV0, v0Bytes],
      ]),
    );
    const bodyAsBase58 = MultiformatsCID.parse(bodyCid).toString(base58btc);
    const spellings: readonly (readonly [string, string])[] = [
      ['canonical base58btc', bodyAsBase58],
      ['b 之後大寫', base32UpperCaseAfterPrefix(bodyCid)],
      ['整串大寫', bodyCid.toUpperCase()],
      ['CIDv0', cidV0],
    ];
    for (const directory of [signerDir, blocksDir]) {
      const { kind, source } = track(
        await openExtraInitialCheckpointProofSource(directory, chainId),
      );
      expect(
        await source.readCheckpointBody(bodyCid, LEDGER_CONTENT_BLOCK_MAX_BYTES),
        kind,
      ).toEqual(bodyBytes);
      for (const [label, spelling] of spellings)
        expect(
          await source.readCheckpointBody(spelling as CID, LEDGER_CONTENT_BLOCK_MAX_BYTES),
          `${kind} ${label}`,
        ).toBeNull();
    }
  });

  it('pinning 資料目錄的本體與憑證只以 canonical 字串讀取', async () => {
    const { classified, chainId, dataDir } = await fixtureWithDataDir();
    const source = track(await openPinningDataDirSource(dataDir, chainId)).source;
    const [bodyCid, bodyBytes] = classified.body;
    expect(await source.readCheckpointBody(bodyCid, LEDGER_CONTENT_BLOCK_MAX_BYTES)).toEqual(
      bodyBytes,
    );
    const bodyAsBase58 = MultiformatsCID.parse(bodyCid).toString(base58btc);
    for (const [label, spelling] of [
      ...base32Spellings(bodyCid),
      ['canonical base58btc', bodyAsBase58] as const,
    ]) {
      expect(
        await source.readCheckpointBody(spelling as CID, LEDGER_CONTENT_BLOCK_MAX_BYTES),
        label,
      ).toBeNull();
      expect(
        await source.readCheckpointCertificate(
          spelling as CID,
          LEDGER_CONTENT_BLOCK_MAX_BYTES,
          () => true,
        ),
        label,
      ).toBeNull();
    }
  });
});

describe('讀取時限', () => {
  it('四個方法讀取超過時限時都拋 read-timeout；時限內完成的讀取照常交回', async () => {
    const never = new Promise<Uint8Array | null>(() => undefined);
    const bytes = new Uint8Array([7]);
    const cid = 'bafyreigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi' as CID;
    const reads: readonly (readonly [string, (source: InitialCheckpointProofSource) => unknown])[] =
      [
        ['readCheckpointBody', (source) => source.readCheckpointBody(cid, 1)],
        [
          'readCheckpointCertificate',
          (source) => source.readCheckpointCertificate(cid, 1, () => true),
        ],
        ['readContentBlock', (source) => source.readContentBlock(cid, 1)],
        ['readEntryBlock', (source) => source.readEntryBlock(cid, 1)],
      ];
    const slow = withInitialCheckpointProofReadTimeout(
      {
        readCheckpointBody: () => never,
        readCheckpointCertificate: () => never,
        readContentBlock: () => never,
        readEntryBlock: () => never,
      },
      20,
      'slow-source',
    );
    const fast = withInitialCheckpointProofReadTimeout(
      {
        readCheckpointBody: () => Promise.resolve(bytes),
        readCheckpointCertificate: () => Promise.resolve(bytes),
        readContentBlock: () => Promise.resolve(bytes),
        readEntryBlock: () => Promise.resolve(bytes),
      },
      20,
      'fast-source',
    );
    for (const [name, read] of reads) {
      await expect(read(slow), name).rejects.toMatchObject({
        name: 'InitialCheckpointProofSourceError',
        code: 'read-timeout',
        path: 'slow-source',
      });
      await expect(read(fast), name).resolves.toBe(bytes);
    }
  });

  /**
   * libuv 執行緒池的執行緒數，依 libuv 讀 `UV_THREADPOOL_SIZE` 的方式：未設定時為預設的 4；有設定時
   * 取開頭的十進位數字（與 C 的 atoi 相同，沒有數字時為 0），0 當成 1，超過 1024 當成 1024。
   */
  function threadPoolSize(): number {
    const configured = process.env['UV_THREADPOOL_SIZE'];
    if (configured === undefined) return 4;
    const parsed = Number.parseInt(configured.trim(), 10);
    if (Number.isNaN(parsed) || parsed === 0) return 1;
    // libuv 以無號整數存放，負值會變成極大的數，再被上限截成 1024。
    if (parsed < 0) return 1024;
    return Math.min(parsed, 1024);
  }

  /**
   * 在 libuv 執行緒池的佇列一直排著 CPU 工作時執行 work：檔案系統呼叫與 LevelDB 開庫都排在這些工作
   * 之後，開庫要等前面的工作做完才開始，時限先到。工作做完一件就補一件，直到 work 的結果出來為止；
   * 交回前等所有工作做完。
   */
  async function whileThreadPoolBusy<T>(work: () => Promise<T>): Promise<T> {
    let saturating = true;
    const busy: Promise<void>[] = [];
    const occupy = (): Promise<void> =>
      new Promise<void>((done) => {
        pbkdf2('o4wd', 'threadpool', 50_000, 64, 'sha512', () => done());
      }).then(() => (saturating ? occupy() : undefined));
    for (let index = 0; index < threadPoolSize() * 4; index += 1) busy.push(occupy());
    try {
      return await work();
    } finally {
      saturating = false;
      await Promise.all(busy);
    }
  }

  /** 以 1 ms 的時限開啟 pinning 資料目錄；成功時交回 null，失敗時交回錯誤。 */
  const openWithTinyTimeout = (dataDir: string, chainId: ChainId) =>
    openPinningDataDirSource(dataDir, chainId, { timeoutMs: 1 }).then(
      (source) => {
        track(source);
        return null;
      },
      (error: unknown) => error,
    );

  it('開庫超過時限時拋 read-timeout；之後開庫完成時隨即關閉，不留著鎖', async () => {
    const { chainId, dataDir } = await fixtureWithDataDir();
    const storeDirectory = checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId);
    const outcome = await whileThreadPoolBusy(() => openWithTinyTimeout(dataDir, chainId));
    expect(outcome).toBeInstanceOf(InitialCheckpointProofSourceError);
    expect(outcome).toMatchObject({ code: 'read-timeout', path: storeDirectory });

    // 逾時的那次開庫在背景完成並關閉之後，同一個目錄可以再開。
    await vi.waitFor(
      async () => {
        const reopened = new ClassicLevel(storeDirectory, { createIfMissing: false });
        await reopened.open();
        await reopened.close();
      },
      { timeout: 3_000, interval: 50 },
    );
  });

  it('檢查點庫目錄是空的而開庫逾時：背景再開庫時同樣不建立缺少的庫，目錄內不出現 LevelDB 檔案', async () => {
    const { chainId } = await fixtureWithDataDir();
    const dataDir = join(scratch(), 'empty-store');
    const storeDirectory = checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId);
    mkdirSync(storeDirectory, { recursive: true });
    const outcome = await whileThreadPoolBusy(() => openWithTinyTimeout(dataDir, chainId));
    expect(outcome).toMatchObject({ code: 'read-timeout', path: storeDirectory });
    // 背景再開的那次結束並放開鎖之前，以不建立缺少的庫的方式重開都會得到鎖的錯誤。
    await vi.waitFor(
      async () => {
        const probe = new ClassicLevel(storeDirectory);
        try {
          await probe.open({ createIfMissing: false });
        } catch (error) {
          if (isLevelLockedError(error)) throw error;
          return;
        }
        await probe.close();
      },
      { timeout: 3_000, interval: 20 },
    );
    // LevelDB 開庫失敗時也會留下 LOCK 與 LOG；不得出現的是建立新庫才有的版本檔、MANIFEST 與資料檔。
    expect(
      readdirSync(storeDirectory).filter((name) =>
        /^(CURRENT|MANIFEST-\d+|\d+\.(log|ldb))$/u.test(name),
      ),
    ).toEqual([]);
    // 下次開庫照樣回報開不起來，而不是開到一個空庫。
    await expect(openPinningDataDirSource(dataDir, chainId)).rejects.toMatchObject({
      code: 'source-open-failed',
    });
  });
});
