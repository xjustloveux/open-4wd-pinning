/**
 * reconcile 排程器的單元測試——計時器由測試注入，reconcile 的執行結果由測試決定，不依賴真實
 * 時間。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  RECONCILE_RETRY_BASE_MS,
  RECONCILE_RETRY_MAX_MS,
  createCheckpointReconciler,
  reconcileRetryDelayMs,
  type ReconcileAttemptOutcome,
} from './checkpoint-reconciler';

interface Adoption {
  readonly cid: string;
}
const adoption = (cid: string): Adoption => ({ cid });

/** 由測試觸發的計時器：記下每次排定的間隔，可逐一觸發或檢查是否已取消。 */
function manualTimers(): {
  schedule: (run: () => void, delayMs: number) => () => void;
  delays: number[];
  pending: () => number;
  fire: () => void;
} {
  const delays: number[] = [];
  const timers: { run: () => void; cancelled: boolean; fired: boolean }[] = [];
  const live = (): typeof timers => timers.filter((timer) => !timer.cancelled && !timer.fired);
  return {
    schedule: (run, delayMs) => {
      delays.push(delayMs);
      const timer = { run, cancelled: false, fired: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    delays,
    pending: () => live().length,
    fire: () => {
      const timer = live()[0];
      if (timer === undefined) throw new Error('no pending timer');
      timer.fired = true;
      timer.run();
    },
  };
}

/** 依序回放每一次執行的結果：true 完成、false 未完成、Error 丟出。 */
function scripted(results: (boolean | Error)[]): {
  reconcile: (adoption: Adoption) => Promise<boolean>;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    reconcile: async ({ cid }) => {
      calls.push(cid);
      const result = results.shift();
      if (result === undefined) throw new Error(`unexpected reconcile of ${cid}`);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

/** 等排程器把目前能做的事做完（執行中的那一次結束）。 */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

describe('reconcileRetryDelayMs', () => {
  it('由基準間隔起每次加倍，不超過上限', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((attempts) => reconcileRetryDelayMs(attempts, 2, 60))).toEqual(
      [2, 4, 8, 16, 32, 60, 60],
    );
    expect(reconcileRetryDelayMs(0, 2, 60)).toBe(2);
  });

  it('預設由 2 秒起，上限 60 秒', () => {
    expect(RECONCILE_RETRY_BASE_MS).toBe(2_000);
    expect(RECONCILE_RETRY_MAX_MS).toBe(60_000);
  });
});

describe('createCheckpointReconciler', () => {
  it('完成的一代只執行一次，不排重試；同一代再通知時略過', async () => {
    const timers = manualTimers();
    const script = scripted([true]);
    const outcomes: ReconcileAttemptOutcome<Adoption>[] = [];
    const reconciler = createCheckpointReconciler({
      reconcile: script.reconcile,
      schedule: timers.schedule,
      onOutcome: (outcome) => outcomes.push(outcome),
    });
    reconciler.notify(adoption('a'));
    await reconciler.idle();
    reconciler.notify(adoption('a'));
    await reconciler.idle();
    expect(script.calls).toEqual(['a']);
    expect(timers.delays).toEqual([]);
    expect(outcomes).toEqual([{ kind: 'completed', adoption: { cid: 'a' }, attempts: 1 }]);
  });

  it('未完成或丟出例外時依退避間隔對同一代重試，完成後停止；完成前不算已處理', async () => {
    const timers = manualTimers();
    const failure = new Error('cluster is not ready');
    const script = scripted([failure, false, false, true]);
    const outcomes: ReconcileAttemptOutcome<Adoption>[] = [];
    const reconciler = createCheckpointReconciler({
      reconcile: script.reconcile,
      schedule: timers.schedule,
      retryBaseMs: 10,
      retryMaxMs: 25,
      onOutcome: (outcome) => outcomes.push(outcome),
    });
    let idle = false;
    reconciler.notify(adoption('a'));
    void reconciler.idle().then(() => {
      idle = true;
    });
    await settle();
    expect(script.calls).toEqual(['a']);
    expect(timers.delays).toEqual([10]);
    expect(outcomes).toEqual([
      { kind: 'retry-scheduled', adoption: { cid: 'a' }, attempts: 1, delayMs: 10, error: failure },
    ]);
    // 等重試期間同一代再通知：不另外排一次，也不提早執行。
    reconciler.notify(adoption('a'));
    await settle();
    expect(script.calls).toEqual(['a']);
    expect(timers.pending()).toBe(1);
    expect(idle).toBe(false);

    timers.fire();
    await settle();
    timers.fire();
    await settle();
    expect(timers.delays).toEqual([10, 20, 25]);
    expect(outcomes[1]).toEqual({
      kind: 'retry-scheduled',
      adoption: { cid: 'a' },
      attempts: 2,
      delayMs: 20,
    });
    expect(idle).toBe(false);
    timers.fire();
    await reconciler.idle();
    expect(script.calls).toEqual(['a', 'a', 'a', 'a']);
    expect(timers.pending()).toBe(0);
    expect(outcomes.at(-1)).toEqual({ kind: 'completed', adoption: { cid: 'a' }, attempts: 4 });
  });

  it('等重試時收到更新的一代：取消等待、立即處理新的一代，舊的一代不重試；間隔從基準值重新起算', async () => {
    const timers = manualTimers();
    const script = scripted([false, false, false, true]);
    const outcomes: ReconcileAttemptOutcome<Adoption>[] = [];
    const reconciler = createCheckpointReconciler({
      reconcile: script.reconcile,
      schedule: timers.schedule,
      retryBaseMs: 10,
      retryMaxMs: 1_000,
      onOutcome: (outcome) => outcomes.push(outcome),
    });
    reconciler.notify(adoption('a'));
    await settle();
    timers.fire();
    await settle();
    expect(timers.delays).toEqual([10, 20]);
    reconciler.notify(adoption('b'));
    await settle();
    expect(script.calls).toEqual(['a', 'a', 'b']);
    // a 的重試已取消；b 的第一次重試回到基準間隔。
    expect(timers.pending()).toBe(1);
    expect(timers.delays).toEqual([10, 20, 10]);
    expect(outcomes.map(({ kind, adoption: { cid } }) => `${kind}:${cid}`)).toEqual([
      'retry-scheduled:a',
      'retry-scheduled:a',
      'superseded:a',
      'retry-scheduled:b',
    ]);
    timers.fire();
    await reconciler.idle();
    expect(script.calls).toEqual(['a', 'a', 'b', 'b']);
  });

  it('執行中收到的各代依到達順序各執行一次；未完成而後面還有更新的一代時不重試', async () => {
    const timers = manualTimers();
    let release: (completed: boolean) => void = () => undefined;
    const calls: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const reconciler = createCheckpointReconciler<Adoption>({
      schedule: timers.schedule,
      reconcile: async ({ cid }) => {
        calls.push(cid);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const completed =
          cid === 'a' ? await new Promise<boolean>((resolve) => (release = resolve)) : cid === 'c';
        inFlight -= 1;
        return completed;
      },
    });
    reconciler.notify(adoption('a'));
    await settle();
    // a 還在執行：b、c 排在後面，重複的通知不重複排入。
    reconciler.notify(adoption('b'));
    reconciler.notify(adoption('c'));
    reconciler.notify(adoption('b'));
    reconciler.notify(adoption('a'));
    await settle();
    expect(calls).toEqual(['a']);
    release(false);
    await reconciler.idle();
    expect(calls).toEqual(['a', 'b', 'c']);
    expect(maxInFlight).toBe(1);
    expect(timers.delays).toEqual([]);
  });

  it('停止時取消排定的重試，之後的通知不執行', async () => {
    const timers = manualTimers();
    const script = scripted([false]);
    const reconciler = createCheckpointReconciler({
      reconcile: script.reconcile,
      schedule: timers.schedule,
    });
    reconciler.notify(adoption('a'));
    await settle();
    expect(timers.pending()).toBe(1);
    await reconciler.stop();
    expect(timers.pending()).toBe(0);
    reconciler.notify(adoption('b'));
    await reconciler.idle();
    expect(script.calls).toEqual(['a']);
  });

  it('停止時等執行中的那一次結束；它未完成也不排重試，排在後面的各代不執行', async () => {
    const timers = manualTimers();
    let release: (completed: boolean) => void = () => undefined;
    const calls: string[] = [];
    const reconciler = createCheckpointReconciler<Adoption>({
      schedule: timers.schedule,
      reconcile: ({ cid }) => {
        calls.push(cid);
        return new Promise<boolean>((resolve) => (release = resolve));
      },
    });
    reconciler.notify(adoption('a'));
    reconciler.notify(adoption('b'));
    await settle();
    let stopped = false;
    const stopping = reconciler.stop().then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(false);
    release(false);
    await stopping;
    expect(calls).toEqual(['a']);
    expect(timers.delays).toEqual([]);
  });

  it('停止時唯一的一代還在執行：它結束後不排重試，也不發出結果通知', async () => {
    const timers = manualTimers();
    let release: (completed: boolean) => void = () => undefined;
    const outcomes: ReconcileAttemptOutcome<Adoption>[] = [];
    const reconciler = createCheckpointReconciler<Adoption>({
      schedule: timers.schedule,
      reconcile: () => new Promise<boolean>((resolve) => (release = resolve)),
      onOutcome: (outcome) => outcomes.push(outcome),
    });
    reconciler.notify(adoption('a'));
    await settle();
    const stopping = reconciler.stop();
    release(false);
    await stopping;
    expect(timers.delays).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  it('記錄用的通知丟出例外不影響排程', async () => {
    const timers = manualTimers();
    const script = scripted([false, true]);
    const reconciler = createCheckpointReconciler({
      reconcile: script.reconcile,
      schedule: timers.schedule,
      onOutcome: () => {
        throw new Error('logger failure');
      },
    });
    reconciler.notify(adoption('a'));
    await settle();
    timers.fire();
    await reconciler.idle();
    expect(script.calls).toEqual(['a', 'a']);
  });

  it.each([
    { title: '完成', completes: true },
    { title: '未完成', completes: false },
  ])(
    '一次執行（$title）結束後的各個 microtask 時點收到新的一代：新的一代都會執行，之後轉為閒置',
    async ({ completes }) => {
      for (let depth = 0; depth <= 8; depth += 1) {
        const calls: string[] = [];
        const timers = manualTimers();
        const outcomes: string[] = [];
        const reconciler = createCheckpointReconciler<Adoption>({
          schedule: timers.schedule,
          onOutcome: (outcome) => outcomes.push(`${outcome.kind}:${outcome.adoption.cid}`),
          reconcile: async ({ cid }) => {
            calls.push(cid);
            if (cid !== 'a') return true;
            // 這一次執行回傳之後第 depth 個 microtask 送達下一代。
            let remaining = depth;
            const step = (): void => {
              if (remaining === 0) reconciler.notify(adoption('b'));
              else {
                remaining -= 1;
                queueMicrotask(step);
              }
            };
            queueMicrotask(step);
            return completes;
          },
        });
        reconciler.notify(adoption('a'));
        // 先讓下一代送達，再等排程器轉為閒置。
        await settle();
        await reconciler.idle();
        expect(calls, `depth ${depth}`).toEqual(['a', 'b']);
        expect(outcomes.at(-1), `depth ${depth}`).toBe('completed:b');
        expect(
          outcomes.filter((entry) => entry.endsWith(':a')),
          `depth ${depth}`,
        ).toEqual(
          completes
            ? ['completed:a']
            : // 排定重試後才被取代時多一筆取代的通知。
              outcomes.includes('retry-scheduled:a')
              ? ['retry-scheduled:a', 'superseded:a']
              : ['superseded:a'],
        );
        expect(timers.pending(), `depth ${depth}`).toBe(0);
      }
    },
  );

  it('到期的重試執行中收到更新的一代：等這一次結束才換代，取代只通知一次', async () => {
    const timers = manualTimers();
    const outcomes: string[] = [];
    const calls: string[] = [];
    const gates: ((completed: boolean) => void)[] = [];
    const reconciler = createCheckpointReconciler<Adoption>({
      schedule: timers.schedule,
      onOutcome: (outcome) => outcomes.push(`${outcome.kind}:${outcome.adoption.cid}`),
      reconcile: ({ cid }) => {
        calls.push(cid);
        return new Promise((resolve) => gates.push(resolve));
      },
    });
    reconciler.notify(adoption('a'));
    gates.shift()!(false);
    await settle();
    expect(outcomes).toEqual(['retry-scheduled:a']);
    timers.fire();
    await settle();
    expect(calls).toEqual(['a', 'a']);
    // 重試執行中送達下一代：這時沒有排定的重試可以取消，也還沒有結果。
    reconciler.notify(adoption('b'));
    await settle();
    expect(outcomes).toEqual(['retry-scheduled:a']);
    expect(calls).toEqual(['a', 'a']);
    // 同一代在執行中再通知一次仍然略過。
    reconciler.notify(adoption('a'));
    gates.shift()!(false);
    await settle();
    expect(outcomes).toEqual(['retry-scheduled:a', 'superseded:a']);
    gates.shift()!(true);
    await reconciler.idle();
    expect(calls).toEqual(['a', 'a', 'b']);
    expect(outcomes).toEqual(['retry-scheduled:a', 'superseded:a', 'completed:b']);
  });

  it('另一代在處理時，最近一次完成的那一代再被通知會排在後面再執行一次', async () => {
    const timers = manualTimers();
    const calls: string[] = [];
    const gates: ((completed: boolean) => void)[] = [];
    const reconciler = createCheckpointReconciler<Adoption>({
      schedule: timers.schedule,
      reconcile: ({ cid }) => {
        calls.push(cid);
        return new Promise((resolve) => gates.push(resolve));
      },
    });
    reconciler.notify(adoption('a'));
    gates.shift()!(true);
    await reconciler.idle();
    reconciler.notify(adoption('b'));
    await settle();
    reconciler.notify(adoption('a'));
    gates.shift()!(true);
    await settle();
    gates.shift()!(true);
    await reconciler.idle();
    expect(calls).toEqual(['a', 'b', 'a']);

    // 另一代在等重試時也一樣。
    reconciler.notify(adoption('c'));
    await settle();
    gates.shift()!(false);
    await settle();
    expect(timers.pending()).toBe(1);
    reconciler.notify(adoption('a'));
    await settle();
    expect(timers.pending()).toBe(0);
    gates.shift()!(true);
    await reconciler.idle();
    expect(calls).toEqual(['a', 'b', 'a', 'c', 'a']);
  });

  it('預設的重試計時器不阻止行程結束', async () => {
    const unref = vi.fn();
    const cleared: unknown[] = [];
    const timer = { unref };
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((() => timer) as unknown as typeof setTimeout);
    const clearTimeoutSpy = vi
      .spyOn(globalThis, 'clearTimeout')
      .mockImplementation((handle) => void cleared.push(handle));
    try {
      const reconciler = createCheckpointReconciler<Adoption>({ reconcile: async () => false });
      reconciler.notify(adoption('a'));
      await settle();
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(setTimeoutSpy.mock.calls[0]![1]).toBe(RECONCILE_RETRY_BASE_MS);
      expect(unref).toHaveBeenCalledTimes(1);
      await reconciler.stop();
      expect(cleared).toEqual([timer]);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it('沒有注入計時器時以真實計時器重試', async () => {
    const script = scripted([false, true]);
    const reconciler = createCheckpointReconciler({
      reconcile: script.reconcile,
      retryBaseMs: 1,
      retryMaxMs: 1,
    });
    reconciler.notify(adoption('a'));
    await reconciler.idle();
    expect(script.calls).toEqual(['a', 'a']);
  });
});
