/**
 * 服務進入點的接線——以替身帳本節點與可量測的 Cluster／Kubo 替身，走進入點實際使用的組裝
 * （`startQuotaAccounting`、`startCheckpointFollowers`）：Cluster 在啟動時尚未就緒的情形、配額帳
 * 的恢復動作、配額帳不可用時 reconcile 的行為與記帳、記錄的去向，以及收攤步驟的註冊。計時器由
 * 測試注入。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DerivedState } from '../core';
import type { LedgerCheckpointRebaseOutcome, LedgerSyncStatus } from '../core';
import type { CheckpointAdoption } from '../node';
import { createClusterClient, createUnfinishedPins, QuotaLedger, type PinRecord } from '../pinning';
import { RequestTimeoutError } from '../pinning/request-timeout';
import { stalledFetch } from '../pinning/stalled-fetch.test-support';
import { RECONCILE_RETRY_BASE_MS, RECONCILE_RETRY_MAX_MS } from '../subscriber';
import { fakeCheckpoint } from '../subscriber/reconcile.test-support';
import { measurablePinning, type MeasurablePinning } from './app.test-support';
import { createQuotaAccounting } from './quota-accounting';
import {
  startCheckpointFollowers,
  startQuotaAccounting,
  startQuotaRecovery,
  startUnfinishedPinRetry,
  type CheckpointFollowersOptions,
} from './service-wiring';

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 80; turn += 1) await Promise.resolve();
};

const adoptionOf = (checkpoint: ReturnType<typeof fakeCheckpoint>['checkpoint']) =>
  ({ cid: checkpoint.cid, checkpoint }) as unknown as CheckpointAdoption;

/** 由測試觸發的計時器。 */
function manualTimers() {
  const delays: number[] = [];
  let timers: (() => void)[] = [];
  return {
    delays,
    schedule: (run: () => void, delayMs: number) => {
      delays.push(delayMs);
      timers.push(run);
      return () => {
        timers = timers.filter((timer) => timer !== run);
      };
    },
    pending: () => timers.length,
    fire: () => {
      const timer = timers.shift();
      if (timer === undefined) throw new Error('no pending timer');
      timer();
    },
  };
}

const REBUILT = (pins: number): string =>
  `[pinning] 配額 block 引用帳已自 Cluster/Kubo 重建（${pins} 筆 pin）`;

/** 與進入點相同的組裝：配額帳剛建立（不可用），先重建一次，再啟動兩個長駐步驟。 */
async function service(options: {
  state: DerivedState;
  clusterReady: boolean;
  pinning?: MeasurablePinning;
  syncStatus?: () => LedgerSyncStatus | undefined;
  syncIntervalMs?: number;
}) {
  const pinning = options.pinning ?? measurablePinning({ rebuiltQuota: false });
  pinning.cluster.ready = options.clusterReady;
  const info: string[] = [];
  const warn: string[] = [];
  const warnDetails: unknown[] = [];
  const output = {
    info: (message: string) => void info.push(message),
    warn: (message: string, detail?: unknown) => {
      warn.push(message);
      if (detail !== undefined) warnDetails.push(detail);
    },
  };
  const recoveryTimers = manualTimers();
  const reconcileTimers = manualTimers();
  const listeners = new Set<(adoption: CheckpointAdoption) => void>();
  const shutdownSteps: (() => Promise<void>)[] = [];
  const calls = { syncStatus: 0, rebases: 0, rebased: 0, exits: [] as number[] };
  const reconciled: string[] = [];
  const states: DerivedState[] = [];
  const registerShutdown = (step: () => Promise<void>) => void shutdownSteps.push(step);

  const { accounting, recovery } = await startQuotaAccounting({
    cluster: pinning.cluster,
    kubo: pinning.ctx.kubo,
    quota: pinning.ctx.quota,
    unfinished: pinning.ctx.unfinished,
    registerShutdown,
    output,
    recordRebuild: () => undefined,
    retry: { retryBaseMs: 10, retryMaxMs: 40, schedule: recoveryTimers.schedule },
  });
  const listedAtStartup = pinning.cluster.listed;
  const node: CheckpointFollowersOptions['node'] = {
    onCheckpointAdopted: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    ledger: { getDerivedState: async () => options.state },
    syncStatus: () => {
      calls.syncStatus += 1;
      return options.syncStatus?.();
    },
    resyncRequired: () => null,
    rebaseToNewerCheckpoint: async () => {
      calls.rebases += 1;
      return { kind: 'current' } as LedgerCheckpointRebaseOutcome;
    },
  };
  const followers = startCheckpointFollowers({
    node,
    ctx: pinning.ctx,
    accounting,
    onState: (state) => states.push(state),
    onReconciled: (adoption) => reconciled.push(adoption.cid),
    onRebased: () => {
      calls.rebased += 1;
    },
    exit: {
      shutdown: async () => undefined,
      exit: (code) => void calls.exits.push(code),
      log: () => undefined,
    },
    registerShutdown,
    output,
    retry: { retryBaseMs: 10, retryMaxMs: 40, schedule: reconcileTimers.schedule },
    syncIntervalMs: options.syncIntervalMs ?? 0,
  });
  return {
    pinning,
    quota: pinning.ctx.quota,
    unfinished: pinning.ctx.unfinished,
    followers,
    recovery,
    listedAtStartup,
    info,
    warn,
    warnDetails,
    recoveryTimers,
    reconcileTimers,
    calls,
    reconciled,
    states,
    shutdownSteps,
    listeners: () => listeners.size,
    adopt: (adoption: CheckpointAdoption) => {
      for (const listener of listeners) listener(adoption);
    },
    /** 依註冊的相反順序執行收攤步驟。 */
    shutdown: async () => {
      for (const step of [...shutdownSteps].reverse()) await step();
    },
  };
}

const cidsOf = (records: { cid: string }[]): string[] => records.map(({ cid }) => cid).sort();

/** 以同一組 Cluster／Kubo 從頭重建一本配額帳，作為記帳的對照。 */
async function rebuiltFrom(pinning: MeasurablePinning): Promise<QuotaLedger> {
  const quota = new QuotaLedger({
    perSignerMaxPins: 100,
    perSignerMaxSizeGb: 100,
    globalMaxSizeTb: 100,
  });
  const result = await createQuotaAccounting({
    cluster: pinning.cluster,
    kubo: pinning.ctx.kubo,
    quota,
    unfinished: createUnfinishedPins({ cluster: pinning.cluster, quota }),
  }).rebuild();
  expect(result.ok).toBe(true);
  return quota;
}

/** 在 Cluster 與 Kubo 放進一筆管理 API 的 pin（單一區塊）。 */
async function seedApiPin(pinning: MeasurablePinning, label: string): Promise<PinRecord> {
  const bytes = new TextEncoder().encode(label);
  const cid = await pinning.ctx.kubo.blockPut(bytes, 'raw');
  const record: PinRecord = {
    cid,
    meta: {
      category: 'part',
      source: 'api',
      signers: ['signer-1'],
      logicalSizeBytes: bytes.length,
    },
  };
  const ready = pinning.cluster.ready;
  pinning.cluster.ready = true;
  await pinning.cluster.pin(cid, record.meta as Parameters<typeof pinning.cluster.pin>[1]);
  pinning.cluster.ready = ready;
  return record;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('startQuotaAccounting', () => {
  it('重建成功：回傳時重建已經結束，記一行載入的筆數，帳可用，不啟動恢復動作', async () => {
    const pinning = measurablePinning({ rebuiltQuota: false });
    await seedApiPin(pinning, 'existing pin');
    expect(pinning.ctx.quota.isAccountingAvailable()).toBe(false);
    const s = await service({ state: fakeCheckpoint().state, clusterReady: true, pinning });
    expect(s.listedAtStartup).toBe(1);
    expect(s.quota.isAccountingAvailable()).toBe(true);
    expect(s.quota.snapshot()).toMatchObject({ totalPins: 1, acceptingPins: true });
    expect(s.info).toEqual([REBUILT(1)]);
    expect(s.warn).toEqual([]);
    expect(s.recovery).toBeNull();
    expect(s.recoveryTimers.pending()).toBe(0);
    // 只有兩個長駐步驟的收攤。
    expect(s.shutdownSteps).toHaveLength(2);
    await s.shutdown();
  });

  it('重建不出來：不丟出例外，警告一次並附原始錯誤，說明新的 pin 不收、unpin 照常與之後的重建；帳不可用，恢復動作排定在基準間隔之後', async () => {
    const s = await service({ state: fakeCheckpoint().state, clusterReady: false });
    expect(s.quota.isAccountingAvailable()).toBe(false);
    expect(s.quota.snapshot().acceptingPins).toBe(false);
    expect(s.info).toEqual([]);
    expect(s.warn).toHaveLength(1);
    expect(s.warn[0]).toBe(
      '[pinning] 啟動時無法完整重建配額 block 引用帳——新的 pin 一律不收；unpin 不經配額檢查，照常送往 Cluster。服務會再重建：間隔由 0.01 秒起每次加倍、上限 0.04 秒，檢查點 reconcile 的每一次嘗試開始前也會重建；任一次成功後新的 pin 恢復收件',
    );
    expect(s.warnDetails).toHaveLength(1);
    expect(String(s.warnDetails[0])).toContain('cluster api is not ready');
    expect(s.recovery).not.toBeNull();
    expect(s.recoveryTimers.delays).toEqual([10]);
    expect(s.recoveryTimers.pending()).toBe(1);
    // 恢復動作的收攤排在兩個長駐步驟之前註冊。
    expect(s.shutdownSteps).toHaveLength(3);
    await s.shutdown();
    expect(s.recoveryTimers.pending()).toBe(0);
  });

  it('每一次重建的結果分類交給 recordRebuild：啟動時與恢復動作觸發的都算，成功記為 success', async () => {
    const pinning = measurablePinning({ rebuiltQuota: false });
    await seedApiPin(pinning, 'existing pin');
    pinning.cluster.ready = false;
    const outcomes: string[] = [];
    const timers = manualTimers();
    const { recovery } = await startQuotaAccounting({
      cluster: pinning.cluster,
      kubo: pinning.ctx.kubo,
      quota: pinning.ctx.quota,
      unfinished: pinning.ctx.unfinished,
      registerShutdown: () => undefined,
      output: { info: () => undefined, warn: () => undefined },
      recordRebuild: (outcome) => void outcomes.push(outcome),
      retry: { retryBaseMs: 10, retryMaxMs: 40, schedule: timers.schedule },
    });
    expect(outcomes).toEqual(['cluster_list']);
    timers.fire();
    await settle();
    expect(outcomes).toEqual(['cluster_list', 'cluster_list']);
    pinning.cluster.ready = true;
    timers.fire();
    await recovery!.finished();
    expect(outcomes).toEqual(['cluster_list', 'cluster_list', 'success']);
  });

  it('預設的間隔是 2 秒起、上限 60 秒，寫進啟動時的警告', async () => {
    const pinning = measurablePinning({ rebuiltQuota: false });
    pinning.cluster.ready = false;
    const warn: string[] = [];
    const steps: (() => Promise<void>)[] = [];
    vi.useFakeTimers();
    const { recovery } = await startQuotaAccounting({
      cluster: pinning.cluster,
      kubo: pinning.ctx.kubo,
      quota: pinning.ctx.quota,
      unfinished: pinning.ctx.unfinished,
      registerShutdown: (step) => void steps.push(step),
      output: { info: () => undefined, warn: (message) => void warn.push(message) },
      recordRebuild: () => undefined,
    });
    expect([RECONCILE_RETRY_BASE_MS, RECONCILE_RETRY_MAX_MS]).toEqual([2_000, 60_000]);
    expect(warn[0]).toContain('間隔由 2 秒起每次加倍、上限 60 秒');
    // 預設的計時器：到基準間隔才重建第一次。
    const refusedAtStartup = pinning.cluster.refused;
    await vi.advanceTimersByTimeAsync(1_999);
    expect(pinning.cluster.refused).toBe(refusedAtStartup);
    await vi.advanceTimersByTimeAsync(1);
    expect(pinning.cluster.refused).toBe(refusedAtStartup + 1);
    // 第二次在 4 秒之後。
    await vi.advanceTimersByTimeAsync(3_999);
    expect(pinning.cluster.refused).toBe(refusedAtStartup + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pinning.cluster.refused).toBe(refusedAtStartup + 2);
    await recovery!.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('預設的計時器不阻止行程結束；停止時計時器被清掉', async () => {
    const pinning = measurablePinning({ rebuiltQuota: false });
    pinning.cluster.ready = false;
    const scheduled = vi.spyOn(globalThis, 'setTimeout');
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const { recovery } = await startQuotaAccounting({
        cluster: pinning.cluster,
        kubo: pinning.ctx.kubo,
        quota: pinning.ctx.quota,
        unfinished: pinning.ctx.unfinished,
        registerShutdown: () => undefined,
        output: { info: () => undefined, warn: () => undefined },
        recordRebuild: () => undefined,
      });
      const index = scheduled.mock.calls.findIndex(([, delayMs]) => delayMs === 2_000);
      expect(index).toBeGreaterThanOrEqual(0);
      const timer = scheduled.mock.results[index]!.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
      await recovery!.stop();
      expect(cleared.mock.calls.some(([handle]) => handle === timer)).toBe(true);
    } finally {
      scheduled.mockRestore();
      cleared.mockRestore();
    }
  });
});

describe('startUnfinishedPinRetry', () => {
  const META = { category: 'part', source: 'api', unconfirmed: true } as const;

  async function started() {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pinning = measurablePinning();
    const { cluster } = pinning;
    const { unfinished } = pinning.ctx;
    for (const cid of ['first', 'second']) await cluster.pin(cid, META);
    const timers = manualTimers();
    const warn: string[] = [];
    const steps: (() => Promise<void>)[] = [];
    startUnfinishedPinRetry({
      unfinished,
      registerShutdown: (step) => void steps.push(step),
      output: { info: () => undefined, warn: (message) => void warn.push(message) },
      retry: { retryBaseMs: 10, retryMaxMs: 40, schedule: timers.schedule },
    });
    const pinned = () => cluster.current().map(({ cid }) => cid);
    return { cluster, unfinished, timers, warn, steps, pinned };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('登記之前不排定；失敗時依退避間隔重試到全部取消，下一次登記從基準值重新開始', async () => {
    const s = await started();
    expect(s.timers.pending()).toBe(0);
    s.cluster.ready = false;
    s.unfinished.track('first');
    expect(s.timers.pending()).toBe(1);
    for (let round = 0; round < 3; round += 1) {
      s.timers.fire();
      await settle();
    }
    expect(s.timers.delays).toEqual([10, 20, 40, 40]);
    expect(s.warn).toEqual(Array(3).fill('[pinning] 1 筆沒有完成的 pin 等待取消，依退避間隔重試'));
    s.cluster.ready = true;
    s.timers.fire();
    await settle();
    expect(s.pinned()).toEqual(['second']);
    expect(s.timers.pending()).toBe(0);

    s.unfinished.track('second');
    expect(s.timers.delays.at(-1)).toBe(10);
    s.timers.fire();
    await settle();
    expect(s.pinned()).toEqual([]);
  });

  it('一輪進行期間的登記：這一輪結束後再排定一輪', async () => {
    const s = await started();
    const get = s.cluster.get.bind(s.cluster);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    vi.spyOn(s.cluster, 'get').mockImplementationOnce(async (cid) => {
      await gate;
      return get(cid);
    });
    s.unfinished.track('first');
    s.timers.fire();
    await settle();
    s.unfinished.track('second');
    expect(s.timers.pending()).toBe(0);
    open();
    await settle();
    if (s.pinned().length > 0) {
      s.timers.fire();
      await settle();
    }
    expect(s.pinned()).toEqual([]);
  });

  it('一輪回報全部取消之後、結束處理之前的登記：再排定一輪', async () => {
    const timers = manualTimers();
    let notify!: () => void;
    startUnfinishedPinRetry({
      unfinished: {
        onTracked: (listener) => {
          notify = listener;
        },
        retry: async () => {
          await Promise.resolve();
          notify();
          return 0;
        },
      },
      registerShutdown: () => undefined,
      output: { info: () => undefined, warn: () => undefined },
      retry: { retryBaseMs: 10, retryMaxMs: 40, schedule: timers.schedule },
    });
    notify();
    timers.fire();
    await settle();
    expect(timers.pending()).toBe(1);
  });

  it('收攤：取消排定的一輪，之後的登記不排定', async () => {
    const s = await started();
    s.unfinished.track('first');
    expect(s.steps).toHaveLength(1);
    await s.steps[0]!();
    expect(s.timers.pending()).toBe(0);
    s.unfinished.track('second');
    expect(s.timers.pending()).toBe(0);
  });
});

describe('Cluster 不回應時的啟動與收攤', () => {
  it('啟動時的配額帳重建在 Cluster 的請求時限後結束：不丟出例外，警告附上時限錯誤，帳不可用', async () => {
    const stalled = stalledFetch('no-response');
    const pinning = measurablePinning({ rebuiltQuota: false });
    const warnDetails: unknown[] = [];
    const timers = manualTimers();
    const { recovery } = await startQuotaAccounting({
      cluster: createClusterClient('http://cluster.test', stalled.fetch, { listIdleMs: 80 }),
      kubo: pinning.ctx.kubo,
      quota: pinning.ctx.quota,
      unfinished: pinning.ctx.unfinished,
      registerShutdown: () => undefined,
      output: {
        info: () => undefined,
        warn: (_message, detail) => void warnDetails.push(detail),
      },
      recordRebuild: () => undefined,
      retry: { retryBaseMs: 10, retryMaxMs: 40, schedule: timers.schedule },
    });
    expect(warnDetails).toHaveLength(1);
    expect(warnDetails[0]).toBeInstanceOf(RequestTimeoutError);
    expect(pinning.ctx.quota.isAccountingAvailable()).toBe(false);
    expect(stalled.calls[0]?.signal?.aborted).toBe(true);
    await recovery!.stop();
  });

  it('收攤等待進行中的重建：Cluster 不回應時，重建於請求時限後結束，收攤隨之完成', async () => {
    const stalled = stalledFetch('no-response');
    const pinning = measurablePinning({ rebuiltQuota: false });
    const timers = manualTimers();
    const { recovery } = await startQuotaAccounting({
      cluster: createClusterClient('http://cluster.test', stalled.fetch, { listIdleMs: 80 }),
      kubo: pinning.ctx.kubo,
      quota: pinning.ctx.quota,
      unfinished: pinning.ctx.unfinished,
      registerShutdown: () => undefined,
      output: { info: () => undefined, warn: () => undefined },
      recordRebuild: () => undefined,
      retry: { retryBaseMs: 10, retryMaxMs: 40, schedule: timers.schedule },
    });
    timers.fire();
    await vi.waitUntil(() => stalled.calls.length === 2);
    await expect(recovery!.stop()).resolves.toBeUndefined();
    expect(timers.pending()).toBe(0);
    expect(stalled.calls[1]?.signal?.aborted).toBe(true);
  });
});

describe('配額帳的恢復動作', () => {
  it('本機沒有任何檢查點、Cluster 啟動時尚未就緒：依退避間隔重建，Cluster 就緒後的下一次成功，新的 pin 恢復收件，之後沒有排定下一次', async () => {
    const pinning = measurablePinning({ rebuiltQuota: false });
    const existing = await seedApiPin(pinning, 'existing pin');
    const s = await service({ state: fakeCheckpoint().state, clusterReady: false, pinning });
    const admission = { cid: 'next', signers: ['s'], logicalSizeBytes: 1, physicalSizeBytes: 1 };
    for (let round = 0; round < 4; round += 1) {
      s.recoveryTimers.fire();
      await settle();
    }
    // 沒有採納通知：reconcile 沒有任何嘗試，Cluster 的列表只由恢復動作要求。
    expect(s.reconcileTimers.delays).toEqual([]);
    expect(s.states).toEqual([]);
    expect(s.recoveryTimers.delays).toEqual([10, 20, 40, 40, 40]);
    expect(s.quota.reserve(admission)).toEqual({
      allowed: false,
      reason: 'accounting-unavailable',
    });
    // 原因與啟動時相同：每次只有一行摘要，不附原始錯誤。
    expect(s.warn.slice(1)).toEqual([
      '[pinning] 配額帳重建未完成（第 2 次），20 ms 後重試',
      '[pinning] 配額帳重建未完成（第 3 次），40 ms 後重試',
      '[pinning] 配額帳重建未完成（第 4 次），40 ms 後重試',
      '[pinning] 配額帳重建未完成（第 5 次），40 ms 後重試',
    ]);
    expect(s.warnDetails).toHaveLength(1);
    expect(s.info).toEqual([]);

    s.pinning.cluster.ready = true;
    s.recoveryTimers.fire();
    await s.recovery!.finished();
    expect(s.info).toEqual([REBUILT(1)]);
    expect(s.quota.isAccountingAvailable()).toBe(true);
    expect(s.quota.snapshot()).toMatchObject({ totalPins: 1, acceptingPins: true });
    expect(s.quota.hasRootBlock(existing.cid, existing.cid)).toBe(true);
    expect(s.quota.reserve(admission).allowed).toBe(true);
    expect(s.recoveryTimers.pending()).toBe(0);
    expect(s.recoveryTimers.delays).toHaveLength(5);
    expect(s.pinning.cluster.listed).toBe(1);
    await s.shutdown();
  });

  it('原因的訊息改變時輸出一行；原始錯誤只在類別或丟出的位置改變時附上', async () => {
    const info: string[] = [];
    const warn: unknown[][] = [];
    const timers = manualTimers();
    // 三個 Error 在同一個位置建立：類別與位置相同，只有訊息不同。
    const [startupError, second, third] = [1, 2, 2].map(
      (request) => new Error(`cluster GET /pins: request ${request}`),
    );
    const typed = new TypeError('fetch failed');
    const results = [
      { ok: false as const, error: second },
      { ok: false as const, error: third },
      { ok: false as const, error: typed },
      { ok: false as const, error: 'refused' },
      { ok: true as const, rebuiltPins: 0 },
    ];
    const recovery = startQuotaRecovery({
      accounting: { ensureAvailable: async () => results.shift()! },
      output: {
        info: (message) => void info.push(message),
        warn: (...args) => void warn.push(args),
      },
      startupError,
      retry: { retryBaseMs: 10, retryMaxMs: 40, schedule: timers.schedule },
    });
    for (let round = 0; round < 4; round += 1) {
      timers.fire();
      await settle();
    }
    expect(warn).toEqual([
      ['[pinning] 配額帳重建未完成（第 2 次），20 ms 後重試'],
      ['[pinning] 配額帳重建失敗：cluster GET /pins: request 2'],
      ['[pinning] 配額帳重建未完成（第 3 次），40 ms 後重試'],
      ['[pinning] 配額帳重建未完成（第 4 次），40 ms 後重試'],
      ['[pinning] 配額帳重建失敗：fetch failed', typed],
      ['[pinning] 配額帳重建未完成（第 5 次），40 ms 後重試'],
      ['[pinning] 配額帳重建失敗：refused', 'refused'],
    ]);
    timers.fire();
    await recovery.finished();
    // 重建完成的那一行由重建入口輸出，恢復動作自己不輸出。
    expect(info).toEqual([]);
    expect(warn).toHaveLength(7);
    expect(timers.pending()).toBe(0);
  });

  it('原因換成另一種例外之後，同一種例外再出現而訊息不同：只輸出訊息，原始錯誤只在換成那一種時附上', async () => {
    const warn: unknown[][] = [];
    const timers = manualTimers();
    // 兩個 TypeError 在同一個位置建立：類別與位置相同，與啟動時的 Error 不同。
    const [firstTyped, secondTyped] = ['a', 'b'].map(
      (request) => new TypeError(`fetch failed ${request}`),
    );
    const results = [
      { ok: false as const, error: firstTyped },
      { ok: false as const, error: secondTyped },
      { ok: true as const, rebuiltPins: 0 },
    ];
    const recovery = startQuotaRecovery({
      accounting: { ensureAvailable: async () => results.shift()! },
      output: { info: () => undefined, warn: (...args) => void warn.push(args) },
      startupError: new Error('cluster api is not ready'),
      retry: { retryBaseMs: 10, retryMaxMs: 40, schedule: timers.schedule },
    });
    for (let round = 0; round < 2; round += 1) {
      timers.fire();
      await settle();
    }
    expect(warn).toEqual([
      ['[pinning] 配額帳重建未完成（第 2 次），20 ms 後重試'],
      ['[pinning] 配額帳重建失敗：fetch failed a', firstTyped],
      ['[pinning] 配額帳重建未完成（第 3 次），40 ms 後重試'],
      ['[pinning] 配額帳重建失敗：fetch failed b'],
    ]);
    timers.fire();
    await recovery.finished();
  });

  it('重建入口丟出例外：視同這一次沒有完成，照常排定下一次', async () => {
    const warn: string[] = [];
    const timers = manualTimers();
    let calls = 0;
    const recovery = startQuotaRecovery({
      accounting: {
        ensureAvailable: async () => {
          calls += 1;
          if (calls === 1) throw new Error('rebuild entry failed');
          return { ok: true, rebuiltPins: 0 };
        },
      },
      output: { info: () => undefined, warn: (message) => void warn.push(message) },
      startupError: new Error('cluster api is not ready'),
      retry: { retryBaseMs: 10, retryMaxMs: 40, schedule: timers.schedule },
    });
    timers.fire();
    await settle();
    expect(warn).toEqual([
      '[pinning] 配額帳重建未完成（第 2 次），20 ms 後重試',
      '[pinning] 配額帳重建失敗：rebuild entry failed',
    ]);
    expect(timers.delays).toEqual([10, 20]);
    timers.fire();
    await recovery.finished();
    expect(calls).toBe(2);
    expect(timers.pending()).toBe(0);
  });

  it('帳已由別處恢復可用：下一次到期時不重建、不輸出，直接結束', async () => {
    const s = await service({ state: fakeCheckpoint().state, clusterReady: false });
    s.pinning.cluster.ready = true;
    s.quota.completeRebuild(s.quota.beginRebuild(), []);
    const listed = s.pinning.cluster.listed;
    s.recoveryTimers.fire();
    await s.recovery!.finished();
    expect(s.pinning.cluster.listed).toBe(listed);
    expect(s.info).toEqual([]);
    expect(s.warn).toHaveLength(1);
    expect(s.recoveryTimers.pending()).toBe(0);
    await s.shutdown();
  });

  it('收攤：取消排定的下一次；進行中的那一次結束後不輸出也沒有排定下一次', async () => {
    const s = await service({ state: fakeCheckpoint().state, clusterReady: false });
    // 讓進行中的那一次停在 Cluster 的列表上。
    let release: (() => void) | null = null;
    const list = s.pinning.cluster.list.bind(s.pinning.cluster);
    s.pinning.cluster.list = async function* () {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      yield* list();
    };
    s.recoveryTimers.fire();
    await settle();
    expect(release).not.toBeNull();
    let stopped = false;
    const stopping = s.shutdownSteps[0]!().then(() => {
      stopped = true;
    });
    await settle();
    // 收攤等進行中的那一次結束。
    expect(stopped).toBe(false);
    release!();
    await stopping;
    expect(s.warn).toHaveLength(1);
    expect(s.recoveryTimers.pending()).toBe(0);
    expect(s.recoveryTimers.delays).toEqual([10]);
    await s.recovery!.finished();

    // 還沒到期就收攤：排定的那一次被取消。
    const t = await service({ state: fakeCheckpoint().state, clusterReady: false });
    expect(t.recoveryTimers.pending()).toBe(1);
    const refused = t.pinning.cluster.refused;
    await t.recovery!.stop();
    expect(t.recoveryTimers.pending()).toBe(0);
    await settle();
    expect(t.pinning.cluster.refused).toBe(refused);
  });

  it('恢復動作與 reconcile 的嘗試同時要求重建：只進行一次，重建完成的一行只輸出一次', async () => {
    const cp = fakeCheckpoint();
    const s = await service({ state: cp.state, clusterReady: false });
    s.pinning.cluster.ready = true;
    // 同一輪裡先觸發恢復動作，再送採納通知：reconcile 的嘗試開始前要求重建時，恢復動作的那一次還在進行。
    s.recoveryTimers.fire();
    s.adopt(adoptionOf(cp.checkpoint));
    await s.followers.reconcile.idle();
    await s.recovery!.finished();
    // 列表一次由重建讀取，一次由 reconcile 讀取。
    expect(s.pinning.cluster.listed).toBe(2);
    expect(s.info).toEqual([
      REBUILT(0),
      `[pinning] reconcile 完成 checkpoint=${cp.checkpoint.cid}（第 1 次）pinned=3 unpinned=0`,
    ]);
    expect(s.warn).toHaveLength(1);
    expect(s.quota.snapshot()).toEqual((await rebuiltFrom(s.pinning)).snapshot());
    await s.shutdown();
  });
});

describe('startCheckpointFollowers', () => {
  it('啟動時 Cluster 尚未就緒：reconcile 的每一次嘗試照常執行而算未完成，Cluster 就緒後的那一次先重建再完成；Cluster 現況與配額都和一次成功相同', async () => {
    const cp = fakeCheckpoint({ coldParts: { '2026-Q1': 'cidQ1' } });
    const reference = await service({ state: cp.state, clusterReady: true });
    reference.adopt(adoptionOf(cp.checkpoint));
    await reference.followers.reconcile.idle();
    expect(reference.reconciled).toEqual([cp.checkpoint.cid]);
    expect(reference.reconcileTimers.delays).toEqual([]);
    expect(cidsOf(reference.pinning.cluster.current())).toEqual(
      [
        cp.checkpoint.cid,
        cp.checkpoint.derived_state_cid,
        cp.checkpoint.signer_set_cid,
        ...cp.state.coldMatchPartitions.values(),
      ].sort(),
    );

    const s = await service({ state: cp.state, clusterReady: false });
    s.adopt(adoptionOf(cp.checkpoint));
    await settle();
    s.reconcileTimers.fire();
    await settle();
    s.reconcileTimers.fire();
    await settle();
    // 三次嘗試都讀了帳本狀態、執行了 reconcile；Cluster 沒有任何 pin，帳維持不可用。
    expect(s.reconcileTimers.delays).toEqual([10, 20, 40]);
    expect(s.states).toHaveLength(3);
    expect(s.reconciled).toEqual([]);
    expect(s.pinning.cluster.current()).toEqual([]);
    expect(s.quota.isAccountingAvailable()).toBe(false);
    const cid = cp.checkpoint.cid;
    expect(s.warn.slice(1)).toEqual([
      `[pinning] reconcile 未完成 checkpoint=${cid}（第 1 次）執行失敗 warnings=0，10 ms 後重試`,
      `[pinning] reconcile 準備未完成 checkpoint=${cid}：配額帳尚未重建：cluster api is not ready`,
      `[pinning] reconcile 執行失敗 checkpoint=${cid}：cluster api is not ready`,
      `[pinning] reconcile 未完成 checkpoint=${cid}（第 2 次）執行失敗 warnings=0，20 ms 後重試`,
      `[pinning] reconcile 未完成 checkpoint=${cid}（第 3 次）執行失敗 warnings=0，40 ms 後重試`,
    ]);
    // 啟動時的警告與第一次嘗試的執行失敗各附一個原始錯誤。
    expect(s.warnDetails).toHaveLength(2);
    expect(s.info).toEqual([]);

    s.pinning.cluster.ready = true;
    s.reconcileTimers.fire();
    await s.followers.reconcile.idle();
    expect(s.reconciled).toEqual([cid]);
    expect(s.reconcileTimers.pending()).toBe(0);
    expect(s.info).toEqual([
      REBUILT(0),
      `[pinning] reconcile 完成 checkpoint=${cid}（第 4 次）pinned=4 unpinned=0`,
    ]);
    expect(s.pinning.cluster.current()).toEqual(reference.pinning.cluster.current());
    expect(s.quota.snapshot()).toEqual(reference.quota.snapshot());
    expect(s.quota.snapshot()).toMatchObject({ totalPins: 4, acceptingPins: true });
    // 恢復動作下一次到期時帳已可用：直接結束。
    s.recoveryTimers.fire();
    await s.recovery!.finished();
    expect(s.info).toHaveLength(2);
    await s.shutdown();
  });

  it('配額帳重建不出來而 Cluster 可用：reconcile 照常 unpin 黑名單與過期冷分區，新的 pin 被配額檢查擋下；之後重建的配額等於 Cluster 現況', async () => {
    const pinning = measurablePinning({ rebuiltQuota: false });
    const kept = await seedApiPin(pinning, 'kept api pin');
    const banned = await seedApiPin(pinning, 'blacklisted api pin');
    const stale = await seedApiPin(pinning, 'stale cold partition');
    pinning.cluster.ready = true;
    await pinning.cluster.pin(stale.cid, {
      category: 'cold-partition',
      source: 'auto',
      logicalSizeBytes: 20,
    });
    const cp = fakeCheckpoint({ blacklist: [banned.cid] });
    // Kubo 暫時讀不回一筆既有 pin 的區塊：Cluster 列得出來，但配額帳量不出來。
    const blockGet = pinning.ctx.kubo.blockGet!.bind(pinning.ctx.kubo);
    let unreadable = true;
    pinning.ctx.kubo.blockGet = async (cid) => {
      if (unreadable && cid === kept.cid) throw new Error('kubo block is not readable yet');
      return blockGet(cid);
    };
    const s = await service({ state: cp.state, clusterReady: true, pinning });
    expect(s.quota.isAccountingAvailable()).toBe(false);

    s.adopt(adoptionOf(cp.checkpoint));
    await settle();
    const cid = cp.checkpoint.cid;
    expect(cidsOf(s.pinning.cluster.current())).toEqual([kept.cid]);
    expect(s.reconciled).toEqual([]);
    expect(s.quota.isAccountingAvailable()).toBe(false);
    // 帳不可用時 unpin 沒有帳可扣：內容維持空的。
    expect(s.quota.snapshot()).toMatchObject({ totalPins: 0, physicalSizeBytes: 0 });
    const rejected = (target: string) =>
      `[pinning] reconcile 警告 checkpoint=${cid} pin ${target}：quota admission rejected: accounting-unavailable`;
    expect(s.warn.slice(1)).toEqual([
      `[pinning] reconcile 未完成 checkpoint=${cid}（第 1 次）pinned=0 unpinned=2 warnings=3，10 ms 後重試`,
      `[pinning] reconcile 準備未完成 checkpoint=${cid}：配額帳尚未重建：pinned DAG could not be read from Kubo: ${kept.cid}`,
      rejected(cid),
      rejected(cp.checkpoint.derived_state_cid),
      rejected(cp.checkpoint.signer_set_cid),
    ]);

    unreadable = false;
    s.reconcileTimers.fire();
    await s.followers.reconcile.idle();
    expect(s.info).toEqual([
      REBUILT(1),
      `[pinning] reconcile 完成 checkpoint=${cid}（第 2 次）pinned=3 unpinned=0`,
    ]);
    expect(cidsOf(s.pinning.cluster.current())).toEqual(
      [kept.cid, cid, cp.checkpoint.derived_state_cid, cp.checkpoint.signer_set_cid].sort(),
    );
    expect(s.quota.snapshot()).toEqual((await rebuiltFrom(s.pinning)).snapshot());
    expect(s.quota.snapshot().totalPins).toBe(4);
    expect(s.quota.hasRootBlock(banned.cid, banned.cid)).toBe(false);
    expect(s.quota.hasRootBlock(stale.cid, stale.cid)).toBe(false);
    await s.shutdown();
  });

  it('恢復動作的重建已取得列表時 reconcile unpin 了其中一筆：完成後這一筆不在配額裡，配額等於 Cluster 現況', async () => {
    const pinning = measurablePinning({ rebuiltQuota: false });
    const kept = await seedApiPin(pinning, 'kept api pin');
    const banned = await seedApiPin(pinning, 'blacklisted api pin');
    const cp = fakeCheckpoint({ blacklist: [banned.cid] });
    const s = await service({ state: cp.state, clusterReady: false, pinning });
    s.pinning.cluster.ready = true;
    // 恢復動作的重建列出 Cluster 之後停在第一筆的量測上。
    const blockGet = pinning.ctx.kubo.blockGet!.bind(pinning.ctx.kubo);
    let release: (() => void) | null = null;
    let gated = true;
    pinning.ctx.kubo.blockGet = async (cid) => {
      if (gated) {
        gated = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return blockGet(cid);
    };
    s.recoveryTimers.fire();
    await settle();
    expect(release).not.toBeNull();
    expect(s.pinning.cluster.listed).toBe(1);

    // 另一個時間點的 unpin：這一筆在重建取得的列表裡。
    await s.pinning.cluster.unpin(banned.cid);
    s.quota.recordUnpin(banned.cid);
    release!();
    await s.recovery!.finished();
    expect(s.info).toEqual([REBUILT(2)]);
    expect(s.quota.snapshot().totalPins).toBe(1);
    expect(s.quota.hasRootBlock(kept.cid, kept.cid)).toBe(true);
    expect(s.quota.hasRootBlock(banned.cid, banned.cid)).toBe(false);
    expect(s.quota.snapshot()).toEqual((await rebuiltFrom(s.pinning)).snapshot());

    s.adopt(adoptionOf(cp.checkpoint));
    await s.followers.reconcile.idle();
    expect(s.quota.snapshot()).toEqual((await rebuiltFrom(s.pinning)).snapshot());
    expect(s.quota.snapshot().totalPins).toBe(4);
    await s.shutdown();
  });

  it('reconcile 進行中恢復動作開始重建：reconcile 的 unpin 記入這一次重建，完成後配額等於 Cluster 現況', async () => {
    const pinning = measurablePinning({ rebuiltQuota: false });
    const kept = await seedApiPin(pinning, 'kept api pin');
    const banned = await seedApiPin(pinning, 'blacklisted api pin');
    const cp = fakeCheckpoint({ blacklist: [banned.cid] });
    // 啟動時與 reconcile 嘗試前的重建都量不出來。
    const blockGet = pinning.ctx.kubo.blockGet!.bind(pinning.ctx.kubo);
    let unreadable = true;
    pinning.ctx.kubo.blockGet = async (cid) => {
      if (unreadable) throw new Error('kubo block is not readable yet');
      return blockGet(cid);
    };
    const s = await service({ state: cp.state, clusterReady: true, pinning });
    // reconcile 的 unpin 送到 Cluster 時恢復動作開始重建並取得列表（這一筆還在列表裡）。
    const unpin = s.pinning.cluster.unpin.bind(s.pinning.cluster);
    let recoveryStarted = false;
    s.pinning.cluster.unpin = async (cid) => {
      if (!recoveryStarted) {
        recoveryStarted = true;
        unreadable = false;
        const listed = s.pinning.cluster.listed;
        s.recoveryTimers.fire();
        await expect.poll(() => s.pinning.cluster.listed).toBe(listed + 1);
      }
      return unpin(cid);
    };
    s.adopt(adoptionOf(cp.checkpoint));
    await s.recovery!.finished();
    await settle();
    expect(recoveryStarted).toBe(true);
    expect(cidsOf(s.pinning.cluster.current())).toEqual([kept.cid]);
    expect(s.quota.isAccountingAvailable()).toBe(true);
    expect(s.quota.hasRootBlock(banned.cid, banned.cid)).toBe(false);
    expect(s.quota.snapshot()).toEqual((await rebuiltFrom(s.pinning)).snapshot());
    expect(s.quota.snapshot().totalPins).toBe(1);

    s.reconcileTimers.fire();
    await s.followers.reconcile.idle();
    expect(s.reconciled).toEqual([cp.checkpoint.cid]);
    expect(s.quota.snapshot()).toEqual((await rebuiltFrom(s.pinning)).snapshot());
    await s.shutdown();
  });

  it('Cluster 已有先前的 pin、啟動時尚未就緒：就緒後重建載入它們，再 reconcile 的結果和一次成功相同', async () => {
    const cp = fakeCheckpoint();
    const reference = await service({ state: cp.state, clusterReady: true });
    reference.adopt(adoptionOf(cp.checkpoint));
    await reference.followers.reconcile.idle();

    // 同一組 Cluster／Kubo 上重新起一次服務：配額帳是剛建立的。
    const first = await service({ state: cp.state, clusterReady: true });
    first.adopt(adoptionOf(cp.checkpoint));
    await first.followers.reconcile.idle();
    await first.shutdown();
    const restartedQuota = new QuotaLedger({
      perSignerMaxPins: 100,
      perSignerMaxSizeGb: 100,
      globalMaxSizeTb: 100,
    });
    const s = await service({
      state: cp.state,
      clusterReady: false,
      pinning: { ...first.pinning, ctx: { ...first.pinning.ctx, quota: restartedQuota } },
    });
    s.adopt(adoptionOf(cp.checkpoint));
    await settle();
    expect(restartedQuota.snapshot().totalPins).toBe(0);
    s.pinning.cluster.ready = true;
    s.reconcileTimers.fire();
    await s.followers.reconcile.idle();
    expect(s.info[0]).toBe(REBUILT(3));
    expect(restartedQuota.snapshot()).toEqual(reference.quota.snapshot());
    expect(cidsOf(s.pinning.cluster.current())).toEqual(
      cidsOf(reference.pinning.cluster.current()),
    );
    await s.shutdown();
  });

  it('帳可用時每一次嘗試不重建：Cluster 的列表只由 reconcile 讀取', async () => {
    const cp = fakeCheckpoint();
    const s = await service({ state: cp.state, clusterReady: true });
    expect(s.listedAtStartup).toBe(1);
    s.adopt(adoptionOf(cp.checkpoint));
    await s.followers.reconcile.idle();
    expect(s.pinning.cluster.listed).toBe(s.listedAtStartup + 1);
    expect(s.info).toEqual([
      REBUILT(0),
      `[pinning] reconcile 完成 checkpoint=${cp.checkpoint.cid}（第 1 次）pinned=3 unpinned=0`,
    ]);
    expect(s.warn).toEqual([]);
    await s.shutdown();
  });

  it('註冊兩個收攤步驟：執行後退訂採納通知、取消排定的重試，同步監督停止檢查', async () => {
    vi.useFakeTimers();
    const cp = fakeCheckpoint();
    const s = await service({ state: cp.state, clusterReady: false, syncIntervalMs: 5 });
    // 第一個是恢復動作的收攤，其後依序是 reconcile 的訂閱與同步監督。
    expect(s.shutdownSteps).toHaveLength(3);
    expect(s.listeners()).toBe(1);
    s.adopt(adoptionOf(cp.checkpoint));
    await settle();
    expect(s.reconcileTimers.pending()).toBe(1);
    // 同步監督依設定的間隔自行檢查。
    await vi.advanceTimersByTimeAsync(12);
    expect(s.calls.syncStatus).toBe(2);

    await s.shutdownSteps[2]!();
    expect(s.listeners()).toBe(1);
    expect(s.reconcileTimers.pending()).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(s.calls.syncStatus).toBe(2);

    await s.shutdownSteps[1]!();
    expect(s.listeners()).toBe(0);
    expect(s.reconcileTimers.pending()).toBe(0);
    await s.shutdownSteps[0]!();
    s.pinning.cluster.ready = true;
    await settle();
    expect(s.pinning.cluster.current()).toEqual([]);
    expect(s.reconciled).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('同步監督的結果記到一般記錄並刷新快照；輪詢間隔為 0 時不自行檢查', async () => {
    vi.useFakeTimers();
    const cp = fakeCheckpoint();
    const s = await service({
      state: cp.state,
      clusterReady: true,
      syncStatus: () => ({ behind: { rebaseAdvised: true } }) as unknown as LedgerSyncStatus,
    });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.calls.syncStatus).toBe(0);
    await s.followers.sync.tick();
    expect(s.calls.rebases).toBe(1);
    expect(s.calls.rebased).toBe(1);
    expect(s.info).toContain('[pinning] 帳本重新啟動到較新一代：current');
    expect(s.calls.exits).toEqual([]);
    await s.shutdown();
  });
});
