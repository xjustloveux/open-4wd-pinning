/**
 * Node 端內容儲存三件套——區塊（帳本 log 內容）／entry 區塊（OrbitDB oplog 條目）
 * ／datastore（OrbitDB 中繼資料）各自獨立目錄，供上層節點組裝時注入。建構時不
 * 開啟（open 生命週期交由使用端管理）。
 */
import { FsBlockstore } from 'blockstore-fs';
import { LevelDatastore } from 'datastore-level';
import { join } from 'node:path';

/** 集中帳本節點擁有的獨立區塊、條目與中繼資料儲存。 */
export interface NodeStores {
  readonly blockstore: FsBlockstore;
  readonly entryBlockstore: FsBlockstore;
  readonly datastore: LevelDatastore;
}

/**
 * 資料目錄下的 OrbitDB 儲存根目錄；開事件日誌與清空本機帳本資料都由這裡取得同一個位置。
 *
 * @param dataDir 服務的資料目錄。
 * @returns OrbitDB 儲存的根目錄。
 */
export function orbitDbDirectory(dataDir: string): string {
  return join(dataDir, 'orbitdb');
}

/**
 * 資料目錄下的 Orbit 條目 blockstore 目錄。
 *
 * @param dataDir 服務的資料目錄。
 * @returns 條目 blockstore 的目錄。
 */
export function entryBlockstoreDirectory(dataDir: string): string {
  return join(dataDir, 'entry-blocks');
}

/**
 * 資料目錄下的 datastore（Level）目錄。
 *
 * @param dataDir 服務的資料目錄。
 * @returns datastore 的目錄。
 */
export function datastoreDirectory(dataDir: string): string {
  return join(dataDir, 'datastore');
}

/**
 * 建立尚未開啟的 Orbit 條目 blockstore。只需要條目儲存的呼叫端用它，不必建立 datastore——Level
 * datastore 一建構就會開啟並持有目錄的鎖。
 *
 * @param dataDir 服務的資料目錄。
 * @returns 尚未開啟的條目 blockstore。
 */
export function createEntryBlockstore(dataDir: string): FsBlockstore {
  return new FsBlockstore(entryBlockstoreDirectory(dataDir));
}

/** 在設定的資料目錄下建立檔案系統儲存；blockstore 尚未開啟，由使用端管理 open 生命週期。 */
export function createNodeStores(dataDir: string): NodeStores {
  return {
    // 開發期 baseline 直接換成 ledger-only 目錄；不重開早期曾混入 UGC cache 的 blocks/。
    blockstore: new FsBlockstore(join(dataDir, 'ledger-blocks')),
    entryBlockstore: createEntryBlockstore(dataDir),
    datastore: new LevelDatastore(datastoreDirectory(dataDir)),
  };
}
