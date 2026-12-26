/**
 * Helia pin datastore 中的區塊引用紀錄。每個區塊一筆，內容是持有這個區塊的成員集合，引用數等於成員數；
 * Helia 的 GC 與刪除檢查以紀錄是否存在決定保留。作品快取以 pin 根為成員，帳本以固定的識別為成員，兩者
 * 各自加入與移除自己，任一方持有的區塊都保留。
 */
import * as dagCbor from '@ipld/dag-cbor';
import type { HeliaInit } from 'helia';
import { base36 } from 'multiformats/bases/base36';
import { equals } from 'multiformats/bytes';
import type { CID } from 'multiformats/cid';
import type { OriginStorageLock } from '../pwa-offline/origin-storage-lock';

type Blockstore = NonNullable<HeliaInit['blockstore']>;
type Datastore = NonNullable<HeliaInit['datastore']>;
type DatastoreKey = Parameters<Datastore['get']>[0];

/** Helia 記錄單一區塊引用的鍵前綴；其後為 multihash 的 base36 字串。 */
export const PINNED_BLOCK_PREFIX = '/pinned-block/';

/** 帳本在引用紀錄中的成員；不是 CID 的位元組，不等於任何 pin 根。 */
const LEDGER_OWNER = new TextEncoder().encode('open4wd/ledger');

/** Helia 的區塊引用紀錄：引用數與成員。 */
interface PinnedBlock {
  readonly pinCount: number;
  readonly pinnedBy: readonly Uint8Array[];
}

/** 以字串指定 datastore 的鍵；IDBDatastore 只以 `toString()` 使用鍵。 */
export const datastoreKeyOf = (name: string): DatastoreKey =>
  ({ toString: () => name }) as DatastoreKey;

/** 一個區塊的引用紀錄鍵；位元組相同的區塊共用同一筆，不分 codec。 */
export const pinnedBlockKeyOf = (cid: CID): DatastoreKey =>
  datastoreKeyOf(`${PINNED_BLOCK_PREFIX}${base36.encode(cid.multihash.bytes)}`);

/** 引用紀錄的成員。 */
export const ownersIn = (value: Uint8Array): readonly Uint8Array[] =>
  dagCbor.decode<PinnedBlock>(value).pinnedBy;

/** 以指定的成員編碼引用紀錄。 */
export const encodeOwners = (pinnedBy: readonly Uint8Array[]): Uint8Array =>
  dagCbor.encode({ pinCount: pinnedBy.length, pinnedBy });

/** 把一個成員加入引用紀錄；已是成員時不寫入。呼叫端須把同一份 datastore 的更新序列化。 */
export async function includeOwner(
  datastore: Pick<Datastore, 'has' | 'get' | 'put'>,
  key: DatastoreKey,
  owner: Uint8Array,
): Promise<void> {
  const owners = (await datastore.has(key)) ? ownersIn(await datastore.get(key)) : [];
  if (owners.some((member) => equals(member, owner))) return;
  await datastore.put(key, encodeOwners([...owners, owner]));
}

/** 帳本的 pin 操作；兩者都只看帳本自己的成員，不看作品快取的引用。 */
export interface LedgerPins {
  /** 帳本是否持有這個區塊。 */
  isPinned(cid: CID): Promise<boolean>;
  /**
   * 帳本加入這個區塊的引用。只持有這一個區塊：帳本的區塊以字串記錄其他 CID，沒有 link。
   *
   * @throws 區塊不在本機時拒絕，不寫入引用紀錄。
   */
  hold(cid: CID): Promise<void>;
}

/**
 * 建立帳本的 pin 操作。
 *
 * @param options 與作品快取共用的 blockstore、pin datastore 與 origin lock；檢查區塊與更新引用紀錄在同一次
 *   持鎖期間完成，與快取的 pin、取消與 GC 依序執行。
 */
export function ledgerPins(options: {
  readonly blockstore: Pick<Blockstore, 'has'>;
  readonly datastore: Pick<Datastore, 'has' | 'get' | 'put'>;
  readonly lock: OriginStorageLock;
}): LedgerPins {
  const { blockstore, datastore, lock } = options;
  return {
    async isPinned(cid) {
      const key = pinnedBlockKeyOf(cid);
      return (
        (await datastore.has(key)) &&
        ownersIn(await datastore.get(key)).some((member) => equals(member, LEDGER_OWNER))
      );
    },
    hold: (cid) =>
      lock.runExclusive(async () => {
        if (!(await blockstore.has(cid)))
          throw new Error(`ledger.pin.block-unavailable:${cid.toString()}`);
        await includeOwner(datastore, pinnedBlockKeyOf(cid), LEDGER_OWNER);
      }),
  };
}
