/**
 * app 接線測試共用的 pinning 替身——Cluster 可以切換成尚未就緒，Kubo 保留放進去的區塊並可讀回，
 * 所以配額帳的重建（列出 Cluster 的 pin 再從 Kubo 量測完整 DAG）在測試裡走的是實際的程式路徑。
 * 區塊內容沿用 `subscriber/reconcile.test-support.ts` 的假 DAG。僅供 *.spec.ts 使用。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import {
  createUnfinishedPins,
  QuotaLedger,
  type ClusterClient,
  type KuboClient,
  type PinMeta,
  type PinRecord,
  type UnfinishedPins,
} from '../pinning';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import { kuboBlockNotFoundError } from '../pinning/kubo-not-found.test-support';
import type { ReconcileCtx } from '../subscriber';
import { fakeCtx, fakeDenyList } from '../subscriber/reconcile.test-support';

/** 可切換就緒狀態的 Cluster 替身。 */
export interface SwitchableCluster extends ClusterClient {
  get(cid: string): Promise<PinRecord | undefined>;
  /** false 時每一次呼叫都失敗。 */
  ready: boolean;
  /** 尚未就緒時被呼叫的次數。 */
  refused: number;
  /** 成功列出現況的次數。 */
  listed: number;
  /** 目前的 pin 集合。 */
  current(): PinRecord[];
}

/** {@link measurablePinning} 的回傳值。 */
export interface MeasurablePinning {
  readonly ctx: ReconcileCtx & {
    readonly quota: QuotaLedger;
    readonly kubo: KuboClient;
    readonly unfinished: UnfinishedPins;
  };
  readonly cluster: SwitchableCluster;
  /** 讓 Kubo 忘記一個區塊，之後讀不回來。 */
  dropBlock(cid: string): void;
}

/**
 * 建立一組可量測的 pinning 替身。
 *
 * @param options rebuiltQuota 為 false 時配額帳維持剛建立的狀態（不可用），與服務進入點相同；省略時
 *   配額帳已完成一次空重建，可以直接收件。
 * @returns reconcile 的連接埠、Cluster 替身與 Kubo 的區塊操作。
 */
export function measurablePinning(options: { rebuiltQuota?: boolean } = {}): MeasurablePinning {
  const snapshot = new Map<string, PinRecord>();
  const assertReady = (): void => {
    if (cluster.ready) return;
    cluster.refused += 1;
    throw new Error('cluster api is not ready');
  };
  const cluster: SwitchableCluster = {
    ready: true,
    refused: 0,
    listed: 0,
    current: () => [...snapshot.values()],
    async pin(cid: string, meta: PinMeta) {
      assertReady();
      snapshot.set(cid, { cid, meta });
    },
    async unpin(cid: string) {
      assertReady();
      snapshot.delete(cid);
    },
    async get(cid: string) {
      assertReady();
      return snapshot.get(cid);
    },
    async isPinned(cid: string) {
      assertReady();
      return snapshot.has(cid);
    },
    async *list() {
      assertReady();
      cluster.listed += 1;
      for (const record of [...snapshot.values()]) yield record;
    },
    async peers() {
      return 1;
    },
  };

  const stored = new Map<string, Uint8Array>();
  const kubo: KuboClient = {
    async blockPut(bytes: Uint8Array, codec: string) {
      const code = codec === 'raw' ? 0x55 : dagCbor.code;
      const cid = CID.createV1(code, Digest.create(0x12, sha256(bytes))).toString();
      stored.set(cid, bytes);
      return cid;
    },
    async hasBlock(cid: string) {
      return stored.has(cid);
    },
    async blockGet(cid: string) {
      const bytes = stored.get(cid);
      if (bytes === undefined) throw kuboBlockNotFoundError(cid);
      return bytes;
    },
    async stats() {
      return { repoSizeBytes: 0, availableBytes: 0 };
    },
  };

  const limits = { perSignerMaxPins: 100, perSignerMaxSizeGb: 100, globalMaxSizeTb: 100 };
  const quota =
    options.rebuiltQuota === false ? new QuotaLedger(limits) : availableQuotaLedger(limits);
  return {
    ctx: {
      cluster,
      kubo,
      blocks: fakeCtx().blocks,
      quota,
      takedowns: fakeCtx().takedowns,
      denyList: fakeDenyList,
      unfinished: createUnfinishedPins({ cluster, quota }),
    },
    cluster,
    dropBlock: (cid) => void stored.delete(cid),
  };
}
