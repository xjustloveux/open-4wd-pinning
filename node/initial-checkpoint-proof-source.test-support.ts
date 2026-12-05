/**
 * 產生來源檢查點證明的讀取器測試共用：依各種目錄排法寫出測試資料，以及單代證明 fixture 的區塊
 * 分類。只供 *.spec.ts 使用；目錄由呼叫端建立在 repo 內的測試暫存目錄並在測試結束時清除。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FsBlockstore } from 'blockstore-fs';
import { ClassicLevel } from 'classic-level';
import { CID as MultiformatsCID } from 'multiformats/cid';
import {
  LEDGER_CHECKPOINT_CERTIFICATE_KEY_PREFIX,
  type ChainId,
  type CID,
  type InitialCheckpointProof,
} from '../core';
import { checkpointStorageDirectory } from './checkpoint-storage';

/** 單代證明的區塊依讀取位置分類。 */
export interface ClassifiedProofBlocks {
  /** 檢查點本體：CID 與 bytes。 */
  readonly body: readonly [CID, Uint8Array];
  /** 憑證 bytes（以本體 CID 查）。 */
  readonly certificate: Uint8Array;
  /** 內容塊：signer set、下一代 signer set、切點狀態與 cold 分區。 */
  readonly content: ReadonlyMap<CID, Uint8Array>;
  /** log head 條目（base58btc CID）。 */
  readonly heads: ReadonlyMap<CID, Uint8Array>;
}

/**
 * 把單代證明 fixture 的區塊依讀取位置分類。
 *
 * @param proof 描述。
 * @param blocks 驗證會讀到的全部區塊。
 * @returns 分類後的區塊。
 */
export function classifyProofBlocks(
  proof: InitialCheckpointProof,
  blocks: ReadonlyMap<CID, Uint8Array>,
): ClassifiedProofBlocks {
  const bodyCid = proof.checkpointChainCids[0]!;
  const certificateCid = proof.checkpointCertificateCids[0]!;
  const content = new Map<CID, Uint8Array>();
  const heads = new Map<CID, Uint8Array>();
  for (const [cid, bytes] of blocks) {
    if (cid === bodyCid || cid === certificateCid) continue;
    (cid.startsWith('z') ? heads : content).set(cid, bytes);
  }
  return {
    body: [bodyCid, blocks.get(bodyCid)!],
    certificate: blocks.get(certificateCid)!,
    content,
    heads,
  };
}

/** 以 blockstore-fs 的預設排法寫入一組區塊。 */
async function writeFsBlocks(
  directory: string,
  blocks: ReadonlyMap<CID, Uint8Array>,
): Promise<void> {
  const store = new FsBlockstore(directory);
  await store.open();
  try {
    for (const [cid, bytes] of blocks) await store.put(MultiformatsCID.parse(cid), bytes);
  } finally {
    await store.close();
  }
}

/** 寫入一個 Level 目錄的鍵值。 */
async function writeLevel(path: string, entries: ReadonlyMap<string, Uint8Array>): Promise<void> {
  const database = new ClassicLevel<string, Uint8Array>(path, { valueEncoding: 'view' });
  await database.open();
  try {
    for (const [key, value] of entries) await database.put(key, value);
  } finally {
    await database.close();
  }
}

/** {@link writePinningDataDir} 的內容；省略的部分不建立對應的目錄。 */
export interface PinningDataDirContents {
  /** 檢查點庫的本體（鍵＝本體 CID）。 */
  readonly bodies?: ReadonlyMap<CID, Uint8Array>;
  /** 檢查點庫的憑證（鍵＝本體 CID）。 */
  readonly certificates?: ReadonlyMap<CID, Uint8Array>;
  /** `ledger-blocks/` 的區塊。 */
  readonly ledgerBlocks?: ReadonlyMap<CID, Uint8Array>;
  /** `entry-blocks/` 的區塊。 */
  readonly entryBlocks?: ReadonlyMap<CID, Uint8Array>;
}

/**
 * 依 pinning 資料目錄的排法寫出測試資料。
 *
 * @param dataDir 資料目錄。
 * @param chainId 帳本 chainId。
 * @param contents 各部分的內容。
 */
export async function writePinningDataDir(
  dataDir: string,
  chainId: ChainId,
  contents: PinningDataDirContents,
): Promise<void> {
  mkdirSync(dataDir, { recursive: true });
  if (contents.bodies !== undefined || contents.certificates !== undefined) {
    const directory = checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId);
    mkdirSync(directory, { recursive: true });
    await writeLevel(
      directory,
      new Map<string, Uint8Array>([
        ...(contents.bodies ?? new Map<CID, Uint8Array>()),
        ...[...(contents.certificates ?? new Map<CID, Uint8Array>())].map(
          ([cid, bytes]): [string, Uint8Array] => [
            `${LEDGER_CHECKPOINT_CERTIFICATE_KEY_PREFIX}${cid}`,
            bytes,
          ],
        ),
      ]),
    );
  }
  if (contents.ledgerBlocks !== undefined)
    await writeFsBlocks(join(dataDir, 'ledger-blocks'), contents.ledgerBlocks);
  if (contents.entryBlocks !== undefined)
    await writeFsBlocks(join(dataDir, 'entry-blocks'), contents.entryBlocks);
}

/**
 * 依治理簽署工具資料目錄的排法寫出測試資料：Level，鍵是 CID 物件的預設字串寫法（CIDv1 為 base32）。
 *
 * @param directory 資料目錄。
 * @param contentBlocks `content-blocks/` 的區塊。
 * @param entryBlocks `entry-blocks/` 的區塊。
 */
export async function writeSignerDataDir(
  directory: string,
  contentBlocks: ReadonlyMap<CID, Uint8Array>,
  entryBlocks: ReadonlyMap<CID, Uint8Array> = new Map(),
): Promise<void> {
  const keyed = (blocks: ReadonlyMap<CID, Uint8Array>): Map<string, Uint8Array> =>
    new Map([...blocks].map(([cid, bytes]) => [MultiformatsCID.parse(cid).toString(), bytes]));
  for (const [name, blocks] of [
    ['content-blocks', contentBlocks],
    ['entry-blocks', entryBlocks],
  ] as const) {
    const path = join(directory, name);
    mkdirSync(path, { recursive: true });
    await writeLevel(path, keyed(blocks));
  }
}

/**
 * 依區塊目錄的排法寫出測試資料：每塊一個 `<CID>.block` 檔。
 *
 * @param directory 區塊目錄。
 * @param blocks 區塊。
 */
export function writeBlocksDir(directory: string, blocks: ReadonlyMap<CID, Uint8Array>): void {
  mkdirSync(directory, { recursive: true });
  for (const [cid, bytes] of blocks) writeFileSync(join(directory, `${cid}.block`), bytes);
}
