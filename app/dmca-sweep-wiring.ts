/**
 * 服務進入點裡 DMCA 巡檢與恢復重試的接線：啟動時的順序、交付重試與每日巡檢的計時器，以及關閉。
 *
 * - 啟動：預熱 repeat-infringer 集 → 執行一次 DMCA 巡檢 → 由案卷排程恢復重試（排程失敗時記警告，
 *   下一次每日巡檢後再排程）→ 啟動交付重試與每日巡檢的計時器。
 * - 每日巡檢：DMCA 巡檢 → 由案卷重新排程恢復重試（失敗時記警告）→ 刷新 repeat-infringer 集。
 * - 關閉：停止兩個計時器與恢復重試。
 */
import type { DmcaService } from '../dmca';

/** 巡檢與恢復重試用到的 DMCA 接線。 */
export interface DmcaSweepScheduling {
  /** 一次 DMCA 巡檢；不拋出。 */
  runSweep(): Promise<void>;
  runDeliverySweep(): Promise<void>;
  startRestoreRetries(): Promise<void>;
  stopRestoreRetries(): void;
}

/**
 * 把 DMCA 服務的恢復重試啟動與停止對到 {@link DmcaSweepScheduling} 的同名方法。
 *
 * @param service DMCA 服務。
 * @returns 呼叫服務同名方法的啟動與停止。
 */
export function restoreRetryControlsOf(
  service: Pick<DmcaService, 'startRestoreRetries' | 'stopRestoreRetries'>,
): Pick<DmcaSweepScheduling, 'startRestoreRetries' | 'stopRestoreRetries'> {
  return {
    startRestoreRetries: () => service.startRestoreRetries(),
    stopRestoreRetries: () => {
      service.stopRestoreRetries();
    },
  };
}

/** 週期計時器；回呼回傳的 promise 不會 reject。 */
export interface DmcaSweepIntervals {
  set(callback: () => Promise<void>, intervalMs: number): unknown;
  clear(handle: unknown): void;
}

/** 以 `setInterval` 實作的週期計時器。 */
export const SYSTEM_SWEEP_INTERVALS: DmcaSweepIntervals = {
  set(callback, intervalMs) {
    return setInterval(() => {
      void callback();
    }, intervalMs);
  },
  clear(handle) {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

/** {@link startDmcaSweepSchedule} 的參數。 */
export interface DmcaSweepSchedule {
  readonly dmca: DmcaSweepScheduling;
  /** 刷新同步可讀的 repeat-infringer 集；不拋出。 */
  refreshRepeatInfringers(): Promise<void>;
  /** 交付重試的週期（ms）。 */
  readonly deliveryRetryIntervalMs: number;
  /** 每日巡檢的週期（ms）。 */
  readonly dailySweepIntervalMs: number;
  /** 登記關閉時執行的步驟。 */
  registerShutdown(step: () => Promise<void>): void;
  /** 省略時用 `setInterval`。 */
  readonly intervals?: DmcaSweepIntervals;
}

const RESTORE_SCHEDULE_FAILED = '[pinning] DMCA 恢復重試排程失敗，下一次每日掃描後再排程';

/**
 * 依序執行啟動階段，再啟動交付重試與每日巡檢的計時器，並登記關閉步驟。
 *
 * @param schedule DMCA 接線、刷新函式、週期與關閉登記。
 */
export async function startDmcaSweepSchedule(schedule: DmcaSweepSchedule): Promise<void> {
  const { dmca } = schedule;
  const intervals = schedule.intervals ?? SYSTEM_SWEEP_INTERVALS;
  const scheduleRestoreRetries = async (): Promise<void> => {
    try {
      await dmca.startRestoreRetries();
    } catch (error) {
      console.warn(RESTORE_SCHEDULE_FAILED, error);
    }
  };

  await schedule.refreshRepeatInfringers();
  await dmca.runSweep();
  await scheduleRestoreRetries();

  const deliveryTimer = intervals.set(async () => {
    try {
      await dmca.runDeliverySweep();
    } catch {
      console.warn('[pinning] DMCA claimant delivery retry sweep failed');
    }
  }, schedule.deliveryRetryIntervalMs);
  const dailyTimer = intervals.set(async () => {
    await dmca.runSweep();
    await scheduleRestoreRetries();
    await schedule.refreshRepeatInfringers();
  }, schedule.dailySweepIntervalMs);
  schedule.registerShutdown(() => {
    intervals.clear(deliveryTimer);
    intervals.clear(dailyTimer);
    dmca.stopRestoreRetries();
    return Promise.resolve();
  });
}
