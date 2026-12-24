/**
 * IPFS Cluster pinset 的記憶體模型，供時序測試使用（僅供 *.spec.ts 與其他測試輔助）。
 *
 * - `pin` 是以 cid 為主鍵的 upsert；`unpin` 對不在 pinset 的 CID 拋 HTTP 404 的 ClusterClientError，
 *   與 Cluster 的 `DELETE /pins/{cid}` 回應一致。
 * - `holdPin(cid)` 讓下一次對該 CID 的 pin 停住，直到測試呼叫 `release()`。`applyPin` 決定 Cluster
 *   何時把這次 pin 寫進 pinset：`on-send` 在請求送出時（之後的 unpin 會移除它），`on-resolve` 在
 *   回應時（期間的 unpin 先處理、pin 後處理）。
 * - `failUnpin(cid, status)` 讓下一次對該 CID 的 unpin 以指定狀態碼失敗。
 * - `holdUnpin(cid)` 讓下一次對該 CID 的 unpin 在請求送出後停住，直到測試呼叫 `release()`；
 *   Cluster 在回應時才處理這次 unpin。
 * - `failGet(cid)` 讓下一次對該 CID 的 get 拋出例外，模擬 Cluster 暫時無法查詢。
 * - `failList()` 讓下一次 list 拋出例外，模擬 Cluster 暫時無法列出 pinset。
 */
import { ClusterClientError, type PinMeta, type PinRecord } from './cluster-client';

/** 停住的一次 pin。 */
export interface HeldPin {
  /** pin 請求送出時 resolve。 */
  readonly sent: Promise<void>;
  /** 讓這次 pin 回應成功。 */
  release(): void;
}

export interface ClusterModel {
  readonly pins: Map<string, PinRecord>;
  readonly pinCalls: string[];
  readonly unpinCalls: string[];
  pin(cid: string, meta: PinMeta, signal?: AbortSignal): Promise<void>;
  unpin(cid: string, signal?: AbortSignal): Promise<void>;
  get(cid: string, signal?: AbortSignal): Promise<PinRecord | undefined>;
  list(signal?: AbortSignal): AsyncIterable<PinRecord>;
  peers(signal?: AbortSignal): Promise<number>;
  holdPin(cid: string, applyPin: 'on-send' | 'on-resolve'): HeldPin;
  holdUnpin(cid: string): HeldPin;
  failUnpin(cid: string, status: number): void;
  failGet(cid: string): void;
  failList(): void;
  /** 讓下一次對這個 CID 的 pin 以指定的狀態碼失敗。 */
  failPin(cid: string, status: number): void;
}

function heldGate(): {
  readonly sent: Promise<void>;
  markSent(): void;
  gate: Promise<void>;
  release(): void;
} {
  let markSent!: () => void;
  let release!: () => void;
  const sent = new Promise<void>((resolve) => {
    markSent = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { sent, markSent, gate, release };
}

export function createClusterModel(): ClusterModel {
  const pins = new Map<string, PinRecord>();
  const pinCalls: string[] = [];
  const unpinCalls: string[] = [];
  const held = new Map<
    string,
    { applyPin: 'on-send' | 'on-resolve'; markSent: () => void; gate: Promise<void> }
  >();
  const failures = new Map<string, number>();
  const heldUnpins = new Map<string, ReturnType<typeof heldGate>>();
  const failingGets = new Set<string>();
  const pinFailures = new Map<string, number>();
  let failingList = false;

  return {
    pins,
    pinCalls,
    unpinCalls,
    async pin(cid, meta) {
      pinCalls.push(cid);
      const failure = pinFailures.get(cid);
      if (failure !== undefined) {
        pinFailures.delete(cid);
        throw new ClusterClientError('POST', `/pins/${cid}`, failure, 'model failure');
      }
      const hold = held.get(cid);
      if (hold === undefined) {
        pins.set(cid, { cid, meta });
        return;
      }
      held.delete(cid);
      if (hold.applyPin === 'on-send') pins.set(cid, { cid, meta });
      hold.markSent();
      await hold.gate;
      if (hold.applyPin === 'on-resolve') pins.set(cid, { cid, meta });
    },
    async unpin(cid) {
      unpinCalls.push(cid);
      const hold = heldUnpins.get(cid);
      if (hold !== undefined) {
        heldUnpins.delete(cid);
        hold.markSent();
        await hold.gate;
      }
      const status = failures.get(cid);
      if (status !== undefined) {
        failures.delete(cid);
        throw new ClusterClientError('DELETE', `/pins/${cid}`, status, 'model failure');
      }
      if (!pins.delete(cid)) {
        throw new ClusterClientError(
          'DELETE',
          `/pins/${cid}`,
          404,
          '{"code":404,"message":"pin is not part of the pinset"}',
        );
      }
    },
    async get(cid) {
      if (failingGets.delete(cid)) throw new Error('model lookup unavailable');
      return pins.get(cid);
    },
    async *list() {
      if (failingList) {
        failingList = false;
        throw new Error('model listing unavailable');
      }
      for (const record of [...pins.values()]) yield record;
    },
    async peers() {
      return 1;
    },
    holdPin(cid, applyPin) {
      const { sent, markSent, gate, release } = heldGate();
      held.set(cid, { applyPin, markSent, gate });
      return { sent, release };
    },
    holdUnpin(cid) {
      const hold = heldGate();
      heldUnpins.set(cid, hold);
      return { sent: hold.sent, release: hold.release };
    },
    failUnpin(cid, status) {
      failures.set(cid, status);
    },
    failGet(cid) {
      failingGets.add(cid);
    },
    failList() {
      failingList = true;
    },
    failPin(cid, status) {
      pinFailures.set(cid, status);
    },
  };
}
