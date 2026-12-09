import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  restoreRetryControlsOf,
  startDmcaSweepSchedule,
  type DmcaSweepIntervals,
  type DmcaSweepScheduling,
} from './dmca-sweep-wiring';

const DELIVERY_MS = 60_000;
const DAILY_MS = 24 * 60 * 60_000;

afterEach(() => {
  vi.restoreAllMocks();
});

/** 手動觸發的週期計時器：記下每個週期的回呼，測試以週期長度觸發一次。 */
function manualIntervals(): DmcaSweepIntervals & {
  tick(intervalMs: number): Promise<void>;
  active(): number[];
} {
  const entries: { callback: () => Promise<void>; intervalMs: number; cleared: boolean }[] = [];
  return {
    set(callback, intervalMs) {
      const entry = { callback, intervalMs, cleared: false };
      entries.push(entry);
      return entry;
    },
    clear(handle) {
      (handle as { cleared: boolean }).cleared = true;
    },
    async tick(intervalMs) {
      const matching = entries.filter((entry) => !entry.cleared && entry.intervalMs === intervalMs);
      expect(matching).toHaveLength(1);
      await matching[0]!.callback();
    },
    active() {
      return entries.filter((entry) => !entry.cleared).map((entry) => entry.intervalMs);
    },
  };
}

function recordingDmca(calls: string[]): DmcaSweepScheduling & {
  failNextRestoreSchedule(): void;
  failNextDelivery(): void;
} {
  let failRestore = false;
  let failDelivery = false;
  return {
    async runSweep() {
      calls.push('sweep');
    },
    async runDeliverySweep() {
      calls.push('delivery');
      if (failDelivery) {
        failDelivery = false;
        throw new Error('stub delivery sweep failure');
      }
    },
    async startRestoreRetries() {
      calls.push('schedule-restores');
      if (failRestore) {
        failRestore = false;
        throw new Error('stub notice store unreadable');
      }
    },
    stopRestoreRetries() {
      calls.push('stop-restores');
    },
    failNextRestoreSchedule() {
      failRestore = true;
    },
    failNextDelivery() {
      failDelivery = true;
    },
  };
}

function setup() {
  const calls: string[] = [];
  const dmca = recordingDmca(calls);
  const intervals = manualIntervals();
  const shutdownSteps: (() => Promise<void>)[] = [];
  const start = () =>
    startDmcaSweepSchedule({
      dmca,
      refreshRepeatInfringers: async () => {
        calls.push('refresh');
      },
      deliveryRetryIntervalMs: DELIVERY_MS,
      dailySweepIntervalMs: DAILY_MS,
      registerShutdown: (step) => {
        shutdownSteps.push(step);
      },
      intervals,
    });
  return { calls, dmca, intervals, shutdownSteps, start };
}

describe('startDmcaSweepSchedule', () => {
  it('啟動：預熱 repeat-infringer 集、巡檢、由案卷排程恢復重試，之後才啟動兩個計時器', async () => {
    const s = setup();
    await s.start();
    expect(s.calls).toEqual(['refresh', 'sweep', 'schedule-restores']);
    expect(s.intervals.active().sort()).toEqual([DELIVERY_MS, DAILY_MS].sort());
    expect(s.shutdownSteps).toHaveLength(1);
  });

  it('啟動時恢復重試排程失敗：記警告後照常啟動計時器，每日巡檢時再排程', async () => {
    const s = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    s.dmca.failNextRestoreSchedule();
    await s.start();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(s.intervals.active()).toHaveLength(2);

    s.calls.length = 0;
    await s.intervals.tick(DAILY_MS);
    expect(s.calls).toEqual(['sweep', 'schedule-restores', 'refresh']);
  });

  it('每日巡檢：巡檢、重新排程恢復重試、刷新 repeat-infringer 集；排程失敗時仍刷新', async () => {
    const s = setup();
    await s.start();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    s.calls.length = 0;
    await s.intervals.tick(DAILY_MS);
    expect(s.calls).toEqual(['sweep', 'schedule-restores', 'refresh']);

    s.calls.length = 0;
    s.dmca.failNextRestoreSchedule();
    await s.intervals.tick(DAILY_MS);
    expect(s.calls).toEqual(['sweep', 'schedule-restores', 'refresh']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('交付重試的週期只執行交付巡檢；失敗時記警告、不拋出', async () => {
    const s = setup();
    await s.start();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    s.calls.length = 0;
    s.dmca.failNextDelivery();
    await s.intervals.tick(DELIVERY_MS);
    await s.intervals.tick(DELIVERY_MS);
    expect(s.calls).toEqual(['delivery', 'delivery']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('關閉：停止兩個計時器與恢復重試', async () => {
    const s = setup();
    await s.start();
    s.calls.length = 0;
    for (const step of s.shutdownSteps) await step();
    expect(s.intervals.active()).toEqual([]);
    expect(s.calls).toEqual(['stop-restores']);
  });
});

describe('restoreRetryControlsOf', () => {
  function recordingService(calls: string[]) {
    let resolveStart!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStart = resolve;
    });
    return {
      started,
      resolveStart,
      startRestoreRetries() {
        calls.push('service-start');
        return started;
      },
      stopRestoreRetries() {
        calls.push('service-stop');
      },
    };
  }

  it('啟動呼叫服務的啟動並回傳同一個 promise；停止呼叫服務的停止', async () => {
    const calls: string[] = [];
    const service = recordingService(calls);
    const controls = restoreRetryControlsOf(service);

    const starting = controls.startRestoreRetries();
    expect(calls).toEqual(['service-start']);
    let settled = false;
    void starting.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    service.resolveStart();
    await starting;
    expect(settled).toBe(true);

    controls.stopRestoreRetries();
    expect(calls).toEqual(['service-start', 'service-stop']);
  });

  it('接到巡檢排程：啟動時呼叫服務的啟動一次，關閉時呼叫服務的停止一次', async () => {
    const calls: string[] = [];
    const service = recordingService(calls);
    service.resolveStart();
    const shutdownSteps: (() => Promise<void>)[] = [];
    await startDmcaSweepSchedule({
      dmca: {
        runSweep: async () => {
          calls.push('sweep');
        },
        runDeliverySweep: async () => undefined,
        ...restoreRetryControlsOf(service),
      },
      refreshRepeatInfringers: async () => undefined,
      deliveryRetryIntervalMs: DELIVERY_MS,
      dailySweepIntervalMs: DAILY_MS,
      registerShutdown: (step) => {
        shutdownSteps.push(step);
      },
      intervals: manualIntervals(),
    });
    expect(calls).toEqual(['sweep', 'service-start']);

    for (const step of shutdownSteps) await step();
    expect(calls).toEqual(['sweep', 'service-start', 'service-stop']);
  });
});
