/**
 * 服務進入點使用的 Cluster 客戶端包裝與 PinExecutor。抽成函式是為了讓進入點實際使用的接線可以
 * 直接測試：呼叫端帶來的 AbortSignal 一路交給 Cluster／Kubo 客戶端，管理 API 的 pin 或 unpin
 * 逾時時，對 Cluster 與 Kubo 的請求隨之中止。
 */
import { PinInvalidWorkError, PinResourceLimitError, type PinExecutor } from '../api';
import type { CID, DerivedState } from '../core';
import type { ClusterMetricOperation, PinningMetrics } from '../metrics';
import type { createClusterClient, KuboClient } from '../pinning';
import {
  DagTransferLimitError,
  DEFAULT_DAG_TRANSFER_LIMITS,
  InvalidWorkError,
  transferDag,
} from '../subscriber';

/** 進入點使用的 Cluster 客戶端型別（`get` 為必要方法）。 */
export type ServiceClusterClient = ReturnType<typeof createClusterClient>;

/**
 * 以操作耗時與成敗的 metrics 包住 Cluster 客戶端；每個方法的 signal 原樣交給底層客戶端。
 *
 * @param client 底層 Cluster 客戶端。
 * @param metrics 記錄 Cluster 操作的 metrics。
 * @returns 介面與 `client` 相同的包裝。
 */
export function instrumentClusterClient(
  client: ServiceClusterClient,
  metrics: PinningMetrics,
): ServiceClusterClient {
  const observe = async <T>(
    operation: ClusterMetricOperation,
    run: () => Promise<T>,
  ): Promise<T> => {
    const startedAt = Date.now();
    try {
      const value = await run();
      metrics.recordCluster(operation, 'success', Date.now() - startedAt);
      return value;
    } catch (error) {
      metrics.recordCluster(operation, 'error', Date.now() - startedAt);
      throw error;
    }
  };
  return {
    pin: (cid, meta, signal) => observe('pin', () => client.pin(cid, meta, signal)),
    unpin: (cid, signal) => observe('unpin', () => client.unpin(cid, signal)),
    get: (cid, signal) => observe('get', () => client.get(cid, signal)),
    isPinned: (cid, signal) => observe('get', () => client.isPinned(cid, signal)),
    async *list(signal) {
      const startedAt = Date.now();
      try {
        for await (const record of client.list(signal)) yield record;
        metrics.recordCluster('list', 'success', Date.now() - startedAt);
      } catch (error) {
        metrics.recordCluster('list', 'error', Date.now() - startedAt);
        throw error;
      }
    },
    peers: (signal) => observe('peers', () => client.peers(signal)),
  };
}

/**
 * 建立管理 API 使用的 PinExecutor：preparePin 把一件作品的完整 DAG 自帳本區塊來源搬進 Kubo 並逐塊
 * 實量，配額複查之後由 API server 執行 `cluster.pin`；unpin 直接送往 Cluster。兩者都把 signal 交給
 * Cluster／Kubo 客戶端。
 *
 * @param deps Cluster 客戶端、Kubo 客戶端、帳本區塊來源，以及取得目前帳本狀態的函式。每次
 *   preparePin 以作品 CID 讀當時狀態的 `ugc.ugcRecords`。
 * @returns PinExecutor。
 */
export function createPinExecutor(deps: {
  readonly cluster: Pick<ServiceClusterClient, 'unpin'>;
  readonly kubo: KuboClient;
  readonly blocks: Parameters<typeof transferDag>[0]['blocks'];
  readonly currentState: () => Pick<DerivedState, 'ugc'>;
}): PinExecutor {
  const throwIfAborted = (signal: AbortSignal): void => {
    if (signal.aborted) throw new Error('pin executor aborted');
  };
  return {
    async preparePin({ cid, sizeHintBytes, signal, onContent }) {
      throwIfAborted(signal);
      try {
        const record = deps.currentState().ugc.ugcRecords.get(cid as CID);
        const {
          logicalDagBytes,
          blocks: measuredBlocks,
          work,
        } = await transferDag({
          root: cid,
          blocks: deps.blocks,
          kubo: deps.kubo,
          work: { onContent, ...(record === undefined ? {} : { record }) },
          limits: {
            maxBytes: Math.min(sizeHintBytes, DEFAULT_DAG_TRANSFER_LIMITS.maxBytes),
          },
          signal,
        });
        if (work === undefined) throw new Error('transferDag 沒有回傳作品');
        return {
          logicalSizeBytes: logicalDagBytes,
          blocks: measuredBlocks,
          content: work.content,
        };
      } catch (error) {
        if (error instanceof InvalidWorkError) {
          throw new PinInvalidWorkError(error.message);
        }
        if (error instanceof DagTransferLimitError) {
          throw new PinResourceLimitError(error.message);
        }
        throw error;
      }
    },
    async unpin({ cid, signal }) {
      throwIfAborted(signal);
      await deps.cluster.unpin(cid, signal);
    },
  };
}
