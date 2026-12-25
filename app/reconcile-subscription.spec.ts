/**
 * 採納通知到 reconcile 的接線——以替身帳本節點與記錄式 Cluster 驗證：每一代 reconcile 到完成
 * 為止、未完成時重試、重試不重複計入配額、嘗試前的準備沒有完成時照常執行而算未完成、準備丟出
 * 例外時不呼叫 Cluster、每次嘗試的記錄，以及停止後不執行。計時器由測試注入。
 */
import { describe, expect, it } from 'vitest';
import type { DerivedState } from '../core';
import type { CheckpointAdoption } from '../node';
import {
  fakeCheckpoint,
  fakeCtx,
  fakeState,
  type FakeCtx,
} from '../subscriber/reconcile.test-support';
import { errorShapeOf, subscribeCheckpointReconcile } from './reconcile-subscription';

/** 由測試觸發的計時器。 */
function manualTimers(): {
  schedule: (run: () => void, delayMs: number) => () => void;
  delays: number[];
  pending: () => number;
  fire: () => void;
} {
  const delays: number[] = [];
  let timers: { run: () => void }[] = [];
  return {
    schedule: (run, delayMs) => {
      delays.push(delayMs);
      const timer = { run };
      timers.push(timer);
      return () => {
        timers = timers.filter((candidate) => candidate !== timer);
      };
    },
    delays,
    pending: () => timers.length,
    fire: () => {
      const timer = timers.shift();
      if (timer === undefined) throw new Error('no pending timer');
      timer.run();
    },
  };
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 150; turn += 1) await Promise.resolve();
};

interface Harness {
  readonly ctx: FakeCtx;
  readonly timers: ReturnType<typeof manualTimers>;
  /** 依輸出順序的每一行記錄；警告以 `warn: ` 開頭。 */
  readonly logs: string[];
  /** 隨警告附上的原始錯誤。 */
  readonly details: unknown[];
  /**
   * 之後每一次嘗試前的準備依序回放：字串表示那一次準備沒有完成與原因，Error 表示準備丟出例外，
   * 用完後都完成。
   */
  readonly prepares: (Error | string | null)[];
  readonly states: DerivedState[];
  readonly reconciled: string[];
  readonly subscription: ReturnType<typeof subscribeCheckpointReconcile>;
  /** 送出一次採納通知。 */
  adopt(adoption: CheckpointAdoption): void;
  /** 目前註冊的監聽器數。 */
  listeners(): number;
  /** 之後讀取帳本狀態時依序回放；用完後回最後一個狀態。 */
  readonly stateReads: (DerivedState | Error)[];
}

function harness(ctx: FakeCtx, initial: DerivedState): Harness {
  const timers = manualTimers();
  const logs: string[] = [];
  const details: unknown[] = [];
  const prepares: (Error | string | null)[] = [];
  const states: DerivedState[] = [];
  const reconciled: string[] = [];
  const stateReads: (DerivedState | Error)[] = [];
  let last = initial;
  const listeners = new Set<(adoption: CheckpointAdoption) => void>();
  const subscription = subscribeCheckpointReconcile({
    node: {
      onCheckpointAdopted: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      ledger: {
        getDerivedState: async () => {
          const next = stateReads.shift();
          if (next instanceof Error) throw next;
          if (next !== undefined) last = next;
          return last;
        },
      },
    },
    ctx,
    prepare: async () => {
      const next = prepares.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    },
    onState: (state) => states.push(state),
    onReconciled: (adoption) => reconciled.push(adoption.cid),
    log: {
      info: (message) => void logs.push(message),
      warn: (message, detail) => {
        logs.push(`warn: ${message}`);
        if (detail !== undefined) details.push(detail);
      },
    },
    retry: { schedule: timers.schedule, retryBaseMs: 10, retryMaxMs: 40 },
  });
  return {
    ctx,
    timers,
    logs,
    details,
    prepares,
    states,
    reconciled,
    subscription,
    stateReads,
    listeners: () => listeners.size,
    adopt: (adoption) => {
      for (const listener of listeners) listener(adoption);
    },
  };
}

const adoptionOf = (checkpoint: ReturnType<typeof fakeCheckpoint>['checkpoint']) =>
  ({ cid: checkpoint.cid, checkpoint }) as unknown as CheckpointAdoption;

/** 讓 Cluster 的每一次呼叫都失敗，直到 `restore()`。 */
function clusterDown(ctx: FakeCtx): { restore: () => void } {
  const { pin, list } = ctx.cluster;
  const down = async (): Promise<never> => {
    throw new Error('cluster api is not ready');
  };
  ctx.cluster.pin = down;
  ctx.cluster.list = () => {
    throw new Error('cluster api is not ready');
  };
  return {
    restore: () => {
      ctx.cluster.pin = pin;
      ctx.cluster.list = list;
    },
  };
}

describe('subscribeCheckpointReconcile', () => {
  it('採納的一代 pin 三件套並通知完成一次；狀態交給 onState', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx(), cp.state);
    h.adopt(adoptionOf(cp.checkpoint));
    await h.subscription.idle();
    expect(h.ctx.cluster.pinned.map(({ cid }) => cid)).toEqual([
      cp.checkpoint.cid,
      cp.checkpoint.derived_state_cid,
      cp.checkpoint.signer_set_cid,
    ]);
    expect(h.reconciled).toEqual([cp.checkpoint.cid]);
    expect(h.states).toEqual([cp.state]);
    expect(h.timers.delays).toEqual([]);
    expect(h.logs).toEqual([
      `[pinning] reconcile 完成 checkpoint=${cp.checkpoint.cid}（第 1 次）pinned=3 unpinned=0`,
    ]);
    expect(h.details).toEqual([]);
  });

  it('Cluster 尚未就緒時啟動：reconcile 依退避間隔重試，Cluster 就緒後完成；配額與只執行一次時相同', async () => {
    const cp = fakeCheckpoint({ coldParts: { '2026-Q1': 'cidQ1' } });
    const reference = fakeCtx();
    const once = harness(reference, cp.state);
    once.adopt(adoptionOf(cp.checkpoint));
    await once.subscription.idle();

    const h = harness(fakeCtx(), cp.state);
    const cluster = clusterDown(h.ctx);
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    expect(h.reconciled).toEqual([]);
    expect(h.timers.delays).toEqual([10]);
    h.timers.fire();
    await settle();
    h.timers.fire();
    await settle();
    expect(h.timers.delays).toEqual([10, 20, 40]);
    expect(h.ctx.cluster.pinned).toEqual([]);
    expect(h.ctx.quota.snapshot().totalPins).toBe(0);

    cluster.restore();
    h.timers.fire();
    await h.subscription.idle();
    expect(h.reconciled).toEqual([cp.checkpoint.cid]);
    expect(h.timers.pending()).toBe(0);
    // 每個 CID 只 pin 一次，配額帳與沒有失敗過的一次執行逐欄相同。
    expect(h.ctx.cluster.pinned.map(({ cid }) => cid)).toEqual(
      reference.cluster.pinned.map(({ cid }) => cid),
    );
    expect(h.ctx.quota.snapshot()).toEqual(reference.quota.snapshot());
    expect(h.logs.filter((line) => line.includes('ms 後重試'))).toHaveLength(3);
    expect(h.logs.at(-1)).toBe(
      `[pinning] reconcile 完成 checkpoint=${cp.checkpoint.cid}（第 4 次）pinned=4 unpinned=0`,
    );
  });

  it('原因持續不變時每次未完成的嘗試只輸出一行摘要：警告的明細只在第一次輸出', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx(), cp.state);
    clusterDown(h.ctx);
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    const cid = cp.checkpoint.cid;
    const first = [...h.logs];
    expect(first[0]).toBe(
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 1 次）執行失敗 warnings=0，10 ms 後重試`,
    );
    expect(first).toHaveLength(2);
    expect(first[1]).toBe(
      `warn: [pinning] reconcile 執行失敗 checkpoint=${cid}：cluster api is not ready`,
    );
    expect(h.details).toHaveLength(1);

    h.timers.fire();
    await settle();
    h.timers.fire();
    await settle();
    expect(h.logs.slice(first.length)).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 2 次）執行失敗 warnings=0，20 ms 後重試`,
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 3 次）執行失敗 warnings=0，40 ms 後重試`,
    ]);
    expect(h.details).toHaveLength(1);
    await h.subscription.stop();
  });

  it('警告與上一次嘗試不同時只輸出新出現的那幾筆；換成另一種失敗時輸出新的原因', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx(), cp.state);
    const cid = cp.checkpoint.cid;
    const pin = h.ctx.cluster.pin;
    let failing = new Map<string, string>([[cp.checkpoint.derived_state_cid, 'pin refused']]);
    h.ctx.cluster.pin = async (target, meta) => {
      const message = failing.get(target);
      if (message !== undefined) throw new Error(message);
      return pin(target, meta);
    };
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 1 次）pinned=2 unpinned=0 warnings=1，10 ms 後重試`,
      `warn: [pinning] reconcile 警告 checkpoint=${cid} pin ${cp.checkpoint.derived_state_cid}：pin refused`,
    ]);

    // 同一筆警告再出現、另一筆是新的：只輸出新的那一筆。
    failing = new Map([
      [cp.checkpoint.derived_state_cid, 'pin refused'],
      [cp.checkpoint.signer_set_cid, 'pin refused'],
    ]);
    h.logs.length = 0;
    h.timers.fire();
    await settle();
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 2 次）pinned=1 unpinned=0 warnings=2，20 ms 後重試`,
      `warn: [pinning] reconcile 警告 checkpoint=${cid} pin ${cp.checkpoint.signer_set_cid}：pin refused`,
    ]);

    // 同一個 CID 的訊息變了：視為新的警告。
    failing = new Map([[cp.checkpoint.signer_set_cid, 'pin refused again']]);
    h.logs.length = 0;
    h.timers.fire();
    await settle();
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 3 次）pinned=2 unpinned=0 warnings=1，40 ms 後重試`,
      `warn: [pinning] reconcile 警告 checkpoint=${cid} pin ${cp.checkpoint.signer_set_cid}：pin refused again`,
    ]);

    // 改成讀不出帳本狀態，再回到先前的警告：兩次的原因都與各自的上一次不同，各輸出一次。
    h.stateReads.push(new Error('ledger is not readable yet'));
    h.logs.length = 0;
    h.timers.fire();
    await settle();
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 4 次）執行失敗 warnings=0，40 ms 後重試`,
      `warn: [pinning] reconcile 執行失敗 checkpoint=${cid}：ledger is not readable yet`,
    ]);
    h.logs.length = 0;
    h.timers.fire();
    await settle();
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 5 次）pinned=2 unpinned=0 warnings=1，40 ms 後重試`,
      `warn: [pinning] reconcile 警告 checkpoint=${cid} pin ${cp.checkpoint.signer_set_cid}：pin refused again`,
    ]);

    failing = new Map();
    h.logs.length = 0;
    h.timers.fire();
    await h.subscription.idle();
    expect(h.logs).toEqual([
      `[pinning] reconcile 完成 checkpoint=${cid}（第 6 次）pinned=3 unpinned=0`,
    ]);
  });

  it('一代完成之後再被處理而又未完成：先前輸出過的警告照樣再輸出', async () => {
    const first = fakeCheckpoint({ cid: 'cidCheckpointOne' });
    const second = fakeCheckpoint({ cid: 'cidCheckpointTwo' });
    const h = harness(fakeCtx(), first.state);
    const pin = h.ctx.cluster.pin;
    let refuse = true;
    h.ctx.cluster.pin = async (cid, meta) => {
      if (refuse && cid === first.checkpoint.cid) throw new Error('pin refused');
      return pin(cid, meta);
    };
    const warning = `warn: [pinning] reconcile 警告 checkpoint=${first.checkpoint.cid} pin ${first.checkpoint.cid}：pin refused`;
    h.adopt(adoptionOf(first.checkpoint));
    await settle();
    expect(h.logs).toContain(warning);
    refuse = false;
    h.timers.fire();
    await h.subscription.idle();
    h.adopt(adoptionOf(second.checkpoint));
    await h.subscription.idle();
    expect(h.reconciled).toEqual([first.checkpoint.cid, second.checkpoint.cid]);

    refuse = true;
    h.logs.length = 0;
    h.adopt(adoptionOf(first.checkpoint));
    await settle();
    expect(h.logs).toContain(warning);
    await h.subscription.stop();
  });

  it('換到另一代後，與上一代相同的警告照樣輸出', async () => {
    const first = fakeCheckpoint({ cid: 'cidCheckpointOne' });
    const second = fakeCheckpoint({ cid: 'cidCheckpointTwo' });
    const h = harness(fakeCtx(), first.state);
    h.ctx.cluster.pin = async () => {
      throw new Error('pin refused');
    };
    h.adopt(adoptionOf(first.checkpoint));
    await settle();
    h.logs.length = 0;
    h.adopt(adoptionOf(second.checkpoint));
    await settle();
    const shared = first.checkpoint.derived_state_cid;
    expect(second.checkpoint.derived_state_cid).toBe(shared);
    expect(h.logs).toContain(
      `warn: [pinning] reconcile 警告 checkpoint=${second.checkpoint.cid} pin ${shared}：pin refused`,
    );
    await h.subscription.stop();
  });

  it('嘗試前的準備丟出例外：這一次算未完成，不讀帳本狀態也不呼叫 Cluster；準備完成後照常完成', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx(), cp.state);
    const failure = new Error('quota accounting is not rebuilt');
    h.prepares.push(failure, failure);
    let listed = 0;
    const list = h.ctx.cluster.list;
    h.ctx.cluster.list = () => {
      listed += 1;
      return list();
    };
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    h.timers.fire();
    await settle();
    expect(h.states).toEqual([]);
    expect(h.ctx.cluster.pinned).toEqual([]);
    expect(listed).toBe(0);
    expect(h.reconciled).toEqual([]);
    expect(h.timers.delays).toEqual([10, 20]);
    const cid = cp.checkpoint.cid;
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 1 次）執行失敗 warnings=0，10 ms 後重試`,
      `warn: [pinning] reconcile 執行失敗 checkpoint=${cid}：quota accounting is not rebuilt`,
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 2 次）執行失敗 warnings=0，20 ms 後重試`,
    ]);
    expect(h.details).toEqual([failure]);

    h.timers.fire();
    await h.subscription.idle();
    expect(h.reconciled).toEqual([cid]);
    expect(h.ctx.cluster.pinned).toHaveLength(3);
  });

  it('嘗試前的準備沒有完成而配額帳不可用：照常執行——unpin 進行、每一筆 pin 被配額檢查擋下，算未完成；準備完成後補上 pin', async () => {
    const cp = fakeCheckpoint({ blacklist: ['cidBad'] });
    const h = harness(fakeCtx(), cp.state);
    // 配額帳不可用，與準備沒有完成時的實際狀態相同。
    h.ctx.quota.abortRebuild(h.ctx.quota.beginRebuild());
    h.prepares.push('quota accounting is not rebuilt', 'quota accounting is not rebuilt');
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    const cid = cp.checkpoint.cid;
    expect(h.states).toEqual([cp.state]);
    expect(h.ctx.cluster.pinned).toEqual([]);
    expect(h.ctx.cluster.unpinned).toEqual(['cidBad']);
    expect(h.reconciled).toEqual([]);
    const rejected = (target: string) =>
      `warn: [pinning] reconcile 警告 checkpoint=${cid} pin ${target}：quota admission rejected: accounting-unavailable`;
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 1 次）pinned=0 unpinned=1 warnings=3，10 ms 後重試`,
      `warn: [pinning] reconcile 準備未完成 checkpoint=${cid}：quota accounting is not rebuilt`,
      rejected(cid),
      rejected(cp.checkpoint.derived_state_cid),
      rejected(cp.checkpoint.signer_set_cid),
    ]);
    expect(h.details).toEqual([]);

    // 原因不變：第二次只有一行摘要；已經 unpin 的不在 Cluster 現況裡，不重複 unpin。
    h.logs.length = 0;
    h.timers.fire();
    await settle();
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 2 次）pinned=0 unpinned=0 warnings=3，20 ms 後重試`,
    ]);
    expect(h.ctx.cluster.unpinned).toEqual(['cidBad']);

    // 準備完成（配額帳恢復可用）：這一次完成。
    h.ctx.quota.completeRebuild(h.ctx.quota.beginRebuild(), []);
    h.logs.length = 0;
    h.timers.fire();
    await h.subscription.idle();
    expect(h.logs).toEqual([
      `[pinning] reconcile 完成 checkpoint=${cid}（第 3 次）pinned=3 unpinned=0`,
    ]);
    expect(h.reconciled).toEqual([cid]);
    expect(h.ctx.quota.snapshot().totalPins).toBe(3);
  });

  it('嘗試前的準備沒有完成而 reconcile 沒有任何警告：仍算未完成，不通知完成；原因改變時再輸出一次', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx(), cp.state);
    h.prepares.push('first reason', 'first reason', 'second reason');
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    h.timers.fire();
    await settle();
    h.timers.fire();
    await settle();
    const cid = cp.checkpoint.cid;
    expect(h.reconciled).toEqual([]);
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 1 次）pinned=3 unpinned=0 warnings=0，10 ms 後重試`,
      `warn: [pinning] reconcile 準備未完成 checkpoint=${cid}：first reason`,
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 2 次）pinned=3 unpinned=0 warnings=0，20 ms 後重試`,
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 3 次）pinned=3 unpinned=0 warnings=0，40 ms 後重試`,
      `warn: [pinning] reconcile 準備未完成 checkpoint=${cid}：second reason`,
    ]);
    h.timers.fire();
    await h.subscription.idle();
    expect(h.reconciled).toEqual([cid]);
    // 重複執行不重複計入配額。
    expect(h.ctx.quota.snapshot().totalPins).toBe(3);
  });

  it('準備沒有完成之後 reconcile 又丟出例外：兩個原因都輸出；換到另一代後同一個準備原因照樣輸出', async () => {
    const first = fakeCheckpoint({ cid: 'cidCheckpointOne' });
    const second = fakeCheckpoint({ cid: 'cidCheckpointTwo' });
    const h = harness(fakeCtx(), first.state);
    h.prepares.push('not rebuilt', 'not rebuilt');
    h.stateReads.push(new Error('ledger is not readable yet'));
    h.adopt(adoptionOf(first.checkpoint));
    await settle();
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${first.checkpoint.cid}（第 1 次）執行失敗 warnings=0，10 ms 後重試`,
      `warn: [pinning] reconcile 準備未完成 checkpoint=${first.checkpoint.cid}：not rebuilt`,
      `warn: [pinning] reconcile 執行失敗 checkpoint=${first.checkpoint.cid}：ledger is not readable yet`,
    ]);
    h.logs.length = 0;
    h.adopt(adoptionOf(second.checkpoint));
    await settle();
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 放棄重試 checkpoint=${first.checkpoint.cid}（第 1 次）：已有更新的一代，改處理新的一代`,
      `warn: [pinning] reconcile 未完成 checkpoint=${second.checkpoint.cid}（第 1 次）pinned=3 unpinned=0 warnings=0，10 ms 後重試`,
      `warn: [pinning] reconcile 準備未完成 checkpoint=${second.checkpoint.cid}：not rebuilt`,
    ]);
    await h.subscription.stop();
  });

  it('已輸出的原因以最近一次嘗試為準：第二次才出現的警告在第三次不重複輸出', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx(), cp.state);
    const cid = cp.checkpoint.cid;
    const pin = h.ctx.cluster.pin;
    let failing = new Set<string>([cp.checkpoint.derived_state_cid]);
    h.ctx.cluster.pin = async (target, meta) => {
      if (failing.has(target)) throw new Error('pin refused');
      return pin(target, meta);
    };
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    failing = new Set<string>([cp.checkpoint.derived_state_cid, cp.checkpoint.signer_set_cid]);
    h.timers.fire();
    await settle();
    h.logs.length = 0;
    h.timers.fire();
    await settle();
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 3 次）pinned=1 unpinned=0 warnings=2，40 ms 後重試`,
    ]);
    await h.subscription.stop();
  });

  it('換到另一代後，與上一代訊息相同的例外照樣輸出並附原始錯誤', async () => {
    const first = fakeCheckpoint({ cid: 'cidCheckpointOne' });
    const second = fakeCheckpoint({ cid: 'cidCheckpointTwo' });
    const h = harness(fakeCtx(), first.state);
    clusterDown(h.ctx);
    h.adopt(adoptionOf(first.checkpoint));
    await settle();
    expect(h.details).toHaveLength(1);
    h.logs.length = 0;
    h.adopt(adoptionOf(second.checkpoint));
    await settle();
    expect(h.logs).toContain(
      `warn: [pinning] reconcile 執行失敗 checkpoint=${second.checkpoint.cid}：cluster api is not ready`,
    );
    expect(h.details).toHaveLength(2);
    await h.subscription.stop();
  });

  it('例外的訊息每次不同而丟出的位置相同：每次輸出一行訊息，原始錯誤只在第一次附上；換成另一種例外時再附一次', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx(), cp.state);
    const cid = cp.checkpoint.cid;
    let round = 0;
    let other: Error | null = null;
    h.ctx.cluster.list = () => {
      round += 1;
      if (other !== null) throw other;
      throw new Error(`cluster api is not ready (request ${round})`);
    };
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    h.timers.fire();
    await settle();
    h.timers.fire();
    await settle();
    expect(h.logs.filter((line) => line.includes('執行失敗 checkpoint='))).toEqual([
      `warn: [pinning] reconcile 執行失敗 checkpoint=${cid}：cluster api is not ready (request 1)`,
      `warn: [pinning] reconcile 執行失敗 checkpoint=${cid}：cluster api is not ready (request 2)`,
      `warn: [pinning] reconcile 執行失敗 checkpoint=${cid}：cluster api is not ready (request 3)`,
    ]);
    expect(h.details).toHaveLength(1);
    expect((h.details[0] as Error).message).toBe('cluster api is not ready (request 1)');

    other = new TypeError('fetch failed');
    h.timers.fire();
    await settle();
    expect(h.details).toEqual([expect.anything(), other]);
    // 類別相同而建立的位置不同：再附一次。
    const elsewhere = new TypeError('fetch failed elsewhere');
    other = elsewhere;
    h.timers.fire();
    await settle();
    expect(h.details).toHaveLength(3);
    expect(h.details[2]).toBe(elsewhere);
    // 不是 Error 的值以它的型別辨識：同一種型別只附第一次。
    other = null;
    h.ctx.cluster.list = () => {
      round += 1;
      throw `refused ${round}`;
    };
    h.timers.fire();
    await settle();
    h.timers.fire();
    await settle();
    expect(h.details).toHaveLength(4);
    expect(h.details[3]).toBe('refused 6');
    expect(h.logs.at(-1)).toBe(`warn: [pinning] reconcile 執行失敗 checkpoint=${cid}：refused 7`);
    await h.subscription.stop();
  });

  it('帳本狀態暫時讀不出來：不呼叫 Cluster，重試後完成', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx(), cp.state);
    h.stateReads.push(new Error('ledger is not readable yet'));
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    expect(h.states).toEqual([]);
    expect(h.ctx.cluster.pinned).toEqual([]);
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cp.checkpoint.cid}（第 1 次）執行失敗 warnings=0，10 ms 後重試`,
      `warn: [pinning] reconcile 執行失敗 checkpoint=${cp.checkpoint.cid}：ledger is not readable yet`,
    ]);
    h.timers.fire();
    await h.subscription.idle();
    expect(h.reconciled).toEqual([cp.checkpoint.cid]);
  });

  it('單筆 pin 失敗（內容塊暫時取不到或 Cluster 拒絕）：這一代不算完成，重試時補上，已成功的項目不重複計入配額', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx(), cp.state);
    const pin = h.ctx.cluster.pin;
    let failures = 1;
    h.ctx.cluster.pin = async (cid, meta) => {
      if (cid === cp.checkpoint.derived_state_cid && failures > 0) {
        failures -= 1;
        throw new Error('pin failed once');
      }
      return pin(cid, meta);
    };
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    expect(h.reconciled).toEqual([]);
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cp.checkpoint.cid}（第 1 次）pinned=2 unpinned=0 warnings=1，10 ms 後重試`,
      `warn: [pinning] reconcile 警告 checkpoint=${cp.checkpoint.cid} pin ${cp.checkpoint.derived_state_cid}：pin failed once`,
    ]);
    const partial = h.ctx.quota.snapshot();
    expect(partial.totalPins).toBe(2);

    h.timers.fire();
    await h.subscription.idle();
    expect(h.reconciled).toEqual([cp.checkpoint.cid]);
    const complete = h.ctx.quota.snapshot();
    expect(complete.totalPins).toBe(3);
    const reference = fakeCtx();
    const once = harness(reference, cp.state);
    once.adopt(adoptionOf(cp.checkpoint));
    await once.subscription.idle();
    expect(complete).toEqual(reference.quota.snapshot());
  });

  it('單筆 unpin 失敗同樣算未完成，重試時補上；未完成的摘要帶這一次已執行的 pin 與 unpin 筆數', async () => {
    const orphan = 'cidOrphan';
    const other = 'cidOrphanTwo';
    const cp = fakeCheckpoint();
    const ctx = fakeCtx({
      initialPins: [
        { cid: orphan, meta: { category: 'cold-partition', source: 'auto' } },
        { cid: other, meta: { category: 'cold-partition', source: 'auto' } },
      ],
    });
    const unpin = ctx.cluster.unpin;
    let failures = 1;
    ctx.cluster.unpin = async (cid) => {
      if (cid === orphan && failures > 0) {
        failures -= 1;
        throw new Error('unpin failed once');
      }
      return unpin(cid);
    };
    const h = harness(ctx, cp.state);
    h.adopt(adoptionOf(cp.checkpoint));
    // 這一次嘗試多一筆 unpin；多等一輪，讓排程器在觸發重試前已結束這一次嘗試。
    await settle();
    await settle();
    expect(h.reconciled).toEqual([]);
    expect(h.ctx.cluster.unpinned).not.toContain(orphan);
    expect(h.ctx.cluster.unpinned).toEqual([other]);
    expect(h.logs[0]).toBe(
      `warn: [pinning] reconcile 未完成 checkpoint=${cp.checkpoint.cid}（第 1 次）pinned=3 unpinned=1 warnings=1，10 ms 後重試`,
    );
    h.timers.fire();
    await h.subscription.idle();
    expect(h.ctx.cluster.unpinned).toContain(orphan);
    expect(h.reconciled).toEqual([cp.checkpoint.cid]);
  });

  it('重試期間有更新的一代：改處理新的一代，舊的一代不重試', async () => {
    const first = fakeCheckpoint({ cid: 'cidCheckpointOne' });
    const second = fakeCheckpoint({ cid: 'cidCheckpointTwo' });
    const h = harness(fakeCtx(), first.state);
    const cluster = clusterDown(h.ctx);
    h.adopt(adoptionOf(first.checkpoint));
    await settle();
    expect(h.timers.pending()).toBe(1);
    cluster.restore();
    h.adopt(adoptionOf(second.checkpoint));
    await h.subscription.idle();
    expect(h.timers.pending()).toBe(0);
    expect(h.reconciled).toEqual([second.checkpoint.cid]);
    expect(h.ctx.cluster.pinned.map(({ cid }) => cid)).not.toContain(first.checkpoint.cid);
    // 第一代最後一次嘗試的摘要已經輸出過：被取代時另外一行，不重複那一次的摘要。
    expect(h.logs.filter((line) => line.includes(`checkpoint=${first.checkpoint.cid}`))).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${first.checkpoint.cid}（第 1 次）執行失敗 warnings=0，10 ms 後重試`,
      `warn: [pinning] reconcile 執行失敗 checkpoint=${first.checkpoint.cid}：cluster api is not ready`,
      `warn: [pinning] reconcile 放棄重試 checkpoint=${first.checkpoint.cid}（第 1 次）：已有更新的一代，改處理新的一代`,
    ]);
  });

  it('執行中收到更新的一代而這一次未完成：摘要註明改處理新的一代，原因照樣輸出', async () => {
    const first = fakeCheckpoint({ cid: 'cidCheckpointOne' });
    const second = fakeCheckpoint({ cid: 'cidCheckpointTwo' });
    const h = harness(fakeCtx(), first.state);
    const pin = h.ctx.cluster.pin;
    let failures = 1;
    h.ctx.cluster.pin = async (cid, meta) => {
      if (failures > 0) {
        failures -= 1;
        // 第一代執行中送達第二代。
        h.adopt(adoptionOf(second.checkpoint));
        throw new Error('pin refused');
      }
      return pin(cid, meta);
    };
    h.adopt(adoptionOf(first.checkpoint));
    await h.subscription.idle();
    expect(h.timers.delays).toEqual([]);
    expect(h.logs.slice(0, 2)).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${first.checkpoint.cid}（第 1 次）pinned=2 unpinned=0 warnings=1，已有更新的一代，改處理新的一代`,
      `warn: [pinning] reconcile 警告 checkpoint=${first.checkpoint.cid} pin ${first.checkpoint.cid}：pin refused`,
    ]);
    expect(h.reconciled).toEqual([second.checkpoint.cid]);
  });

  it('接連兩代各 reconcile 一次；上一代的冷分區不在新狀態內時由 Cluster 現況辨識並 unpin', async () => {
    const first = fakeCheckpoint({ cid: 'cidCheckpointOne', coldParts: { q1: 'cidQ1' } });
    const second = fakeCheckpoint({ cid: 'cidCheckpointTwo', coldParts: { h1: 'cidH1' } });
    const h = harness(fakeCtx(), first.state);
    h.adopt(adoptionOf(first.checkpoint));
    await h.subscription.idle();
    h.stateReads.push(second.state);
    h.adopt(adoptionOf(second.checkpoint));
    await h.subscription.idle();
    expect(h.states).toEqual([first.state, second.state]);
    expect(h.reconciled).toEqual([first.checkpoint.cid, second.checkpoint.cid]);
    expect(h.ctx.cluster.unpinned).toContain(
      first.state.coldMatchPartitions.get('q1' as never) as unknown as string,
    );
  });

  it('停止：退訂採納通知、取消排定的重試，之後不執行', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx(), fakeState());
    const cluster = clusterDown(h.ctx);
    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    expect(h.timers.pending()).toBe(1);
    expect(h.listeners()).toBe(1);
    await h.subscription.stop();
    expect(h.listeners()).toBe(0);
    expect(h.timers.pending()).toBe(0);
    cluster.restore();
    await settle();
    expect(h.ctx.cluster.pinned).toEqual([]);
    expect(h.reconciled).toEqual([]);
  });
});

describe('errorShapeOf', () => {
  it('不是 Error 的值以它的型別辨識：同型別相同、不同型別不同，與內容無關', () => {
    expect(errorShapeOf('refused 1')).toBe(errorShapeOf('refused 2'));
    expect(errorShapeOf(1)).toBe(errorShapeOf(2));
    expect(errorShapeOf('refused')).not.toBe(errorShapeOf(1));
    expect(errorShapeOf(undefined)).not.toBe(errorShapeOf(null));
  });

  it('Error 以類別加上丟出的位置辨識：同一個位置建立的不同類別不同，訊息不影響', () => {
    // 三個值在同一個位置建立。
    const [plain, typed, again] = (
      [
        [Error, 'first'],
        [TypeError, 'first'],
        [Error, 'second'],
      ] as const
    ).map(([Kind, message]) => new Kind(message));
    expect(errorShapeOf(plain)).not.toBe(errorShapeOf(typed));
    expect(errorShapeOf(again)).toBe(errorShapeOf(plain));
    expect(errorShapeOf(plain)).not.toBe(errorShapeOf('first'));
  });
});

describe('略過的自動 pin 內容', () => {
  it('在治理黑名單上的 CID：略過，記錄點名理由', async () => {
    const base = fakeCheckpoint();
    const { cid, signer_set_cid: listed } = base.checkpoint;
    const cp = fakeCheckpoint({ blacklist: [listed] });
    const h = harness(fakeCtx(), cp.state);
    h.adopt(adoptionOf(cp.checkpoint));
    await h.subscription.idle();
    expect(h.reconciled).toEqual([cid]);
    expect(h.logs).toContain(
      `warn: [pinning] reconcile 略過 checkpoint=${cid} pin ${listed}（signer-set）：治理黑名單上的 CID 不 pin`,
    );
  });

  it('略過的 CID 不使這一代未完成；同一代重試時只在第一次輸出略過的記錄', async () => {
    const cp = fakeCheckpoint();
    const ctx = fakeCtx({ takenDownCids: [cp.checkpoint.signer_set_cid] });
    const h = harness(ctx, cp.state);
    const cid = cp.checkpoint.cid;
    const skipLine = `warn: [pinning] reconcile 略過 checkpoint=${cid} pin ${cp.checkpoint.signer_set_cid}（signer-set）：DMCA 下架期間的 CID 不 pin`;
    const pin = h.ctx.cluster.pin;
    let refuse = true;
    h.ctx.cluster.pin = async (target, meta) => {
      if (refuse && target === cp.checkpoint.derived_state_cid) throw new Error('pin refused');
      return pin(target, meta);
    };

    h.adopt(adoptionOf(cp.checkpoint));
    await settle();
    expect(h.logs).toEqual([
      `warn: [pinning] reconcile 未完成 checkpoint=${cid}（第 1 次）pinned=1 unpinned=0 warnings=1，10 ms 後重試`,
      skipLine,
      `warn: [pinning] reconcile 警告 checkpoint=${cid} pin ${cp.checkpoint.derived_state_cid}：pin refused`,
    ]);

    refuse = false;
    h.logs.length = 0;
    h.timers.fire();
    await h.subscription.idle();
    expect(h.logs).toEqual([
      `[pinning] reconcile 完成 checkpoint=${cid}（第 2 次）pinned=2 unpinned=0`,
    ]);
    expect(h.reconciled).toEqual([cid]);
  });

  it('只有略過而沒有警告時這一代完成，並輸出略過的記錄', async () => {
    const cp = fakeCheckpoint();
    const h = harness(fakeCtx({ takenDownCids: [cp.checkpoint.cid] }), cp.state);
    h.adopt(adoptionOf(cp.checkpoint));
    await h.subscription.idle();
    expect(h.reconciled).toEqual([cp.checkpoint.cid]);
    expect(h.logs).toEqual([
      `[pinning] reconcile 完成 checkpoint=${cp.checkpoint.cid}（第 1 次）pinned=2 unpinned=0`,
      `warn: [pinning] reconcile 略過 checkpoint=${cp.checkpoint.cid} pin ${cp.checkpoint.cid}（checkpoint）：DMCA 下架期間的 CID 不 pin`,
    ]);
  });
});
