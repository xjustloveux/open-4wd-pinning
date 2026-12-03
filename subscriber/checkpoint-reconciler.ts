/**
 * 檢查點採納後 reconcile 的排程——把「每一代通知一次」的採納通知轉成「每一代 reconcile 到完成
 * 為止」：一次 reconcile 沒有完成時依退避間隔重試，直到完成或有更新的一代取代。
 *
 * 規則：
 * - 同一時間只執行一次 reconcile；執行中收到的通知排在後面，依到達順序各至少執行一次。
 * - 一次執行丟出例外，或回報沒有完成，都算未完成。未完成時若已有更新的一代在等，放棄這一代、
 *   接著處理下一代；否則等一段退避間隔後對同一代再執行一次。等待中收到更新的一代時立即改處理
 *   新的一代，不等間隔到期。
 * - 退避間隔由基準值起每次加倍，到上限為止；換到另一代時從基準值重新起算。
 * - 一代在 reconcile 完成後才記為已處理。cid 與「處理中的一代」或「等待中的任何一代」相同的通知
 *   略過，所以同一代不會同時排進兩次；沒有任何一代在處理或等待時，cid 與「最近一次完成的一代」
 *   相同的通知也略過。有別的一代在處理或等待時，最近一次完成的那一代再被通知會排在後面再執行
 *   一次：通知的到達順序決定最後鏡射的是哪一代。
 * - 停止後不執行也不排程；停止時等執行中的那一次結束，還沒處理的各代一併放棄。
 *
 * reconcile 以 Cluster 的持久現況為準，對同一代重複執行不改變配額帳，所以重試不會重複計入。
 */

/** 第一次重試前的等待；取以簽章鏈啟動時對等節點尚未就緒的重新查詢間隔。 */
export const RECONCILE_RETRY_BASE_MS = 2_000;
/** 重試間隔的上限；取服務讀取同步監看狀態的間隔，持續失敗時每個間隔至多重試一次。 */
export const RECONCILE_RETRY_MAX_MS = 60_000;

/**
 * 第 n 次未完成之後的等待毫秒數。
 *
 * @param attempts 同一代已經執行而未完成的次數（至少 1）。
 * @param baseMs 基準間隔。
 * @param maxMs 間隔上限。
 * @returns 基準間隔每次加倍，不超過上限。
 */
export function reconcileRetryDelayMs(attempts: number, baseMs: number, maxMs: number): number {
  return Math.min(baseMs * 2 ** Math.max(0, attempts - 1), maxMs);
}

/** 一次 reconcile 執行的結果通知。 */
export type ReconcileAttemptOutcome<A> =
  /** 完成。 */
  | { readonly kind: 'completed'; readonly adoption: A; readonly attempts: number }
  /** 未完成，已排定下一次重試。 */
  | {
      readonly kind: 'retry-scheduled';
      readonly adoption: A;
      readonly attempts: number;
      readonly delayMs: number;
      readonly error?: unknown;
    }
  /** 未完成，而且已有更新的一代在等：放棄這一代。 */
  | {
      readonly kind: 'superseded';
      readonly adoption: A;
      readonly attempts: number;
      readonly error?: unknown;
    };

/** {@link createCheckpointReconciler} 的選項。 */
export interface CheckpointReconcilerOptions<A extends { readonly cid: string }> {
  /** 對一代執行 reconcile；回傳是否完成。丟出例外視為未完成。 */
  readonly reconcile: (adoption: A) => Promise<boolean>;
  /** 每次執行結束後通知（供記錄）；它丟出的例外不影響排程。 */
  readonly onOutcome?: (outcome: ReconcileAttemptOutcome<A>) => void;
  /** 基準間隔；省略時為 {@link RECONCILE_RETRY_BASE_MS}。 */
  readonly retryBaseMs?: number;
  /** 間隔上限；省略時為 {@link RECONCILE_RETRY_MAX_MS}。 */
  readonly retryMaxMs?: number;
  /** 排定一次延後執行並回傳取消函式；省略時用 setTimeout，計時器不阻止行程結束。 */
  readonly schedule?: (run: () => void, delayMs: number) => () => void;
}

/** 檢查點 reconcile 的排程器。 */
export interface CheckpointReconciler<A> {
  /** 收到一代的採納通知。 */
  notify(adoption: A): void;
  /** 沒有執行中的 reconcile、沒有等待中的一代，也沒有排定的重試時 resolve。 */
  idle(): Promise<void>;
  /** 停止：取消排定的重試，等執行中的那一次結束。 */
  stop(): Promise<void>;
}

const defaultSchedule = (run: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/**
 * 建立檢查點 reconcile 的排程器。
 *
 * @param options reconcile 的執行函式、退避間隔與計時器。
 * @returns 尚未收到任何通知的排程器。
 */
export function createCheckpointReconciler<A extends { readonly cid: string }>(
  options: CheckpointReconcilerOptions<A>,
): CheckpointReconciler<A> {
  const baseMs = options.retryBaseMs ?? RECONCILE_RETRY_BASE_MS;
  const maxMs = options.retryMaxMs ?? RECONCILE_RETRY_MAX_MS;
  const schedule = options.schedule ?? defaultSchedule;
  const waiting: A[] = [];
  /** 處理中的一代：執行中，或未完成而在等重試。 */
  let current: A | null = null;
  let attempts = 0;
  let completedCid: string | null = null;
  let cancelRetry: (() => void) | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;
  let idleWaiters: (() => void)[] = [];

  const report = (outcome: ReconcileAttemptOutcome<A>): void => {
    try {
      options.onOutcome?.(outcome);
    } catch {
      // 記錄是旁路，不影響排程。
    }
  };
  const settleIdle = (): void => {
    if (running !== null || current !== null || waiting.length > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const drain = async (): Promise<void> => {
    while (!stopped) {
      if (current === null) {
        const next = waiting.shift();
        if (next === undefined) return;
        current = next;
        attempts = 0;
      }
      const adoption = current;
      attempts += 1;
      let completed = false;
      let failure: { readonly error: unknown } | null = null;
      try {
        completed = await options.reconcile(adoption);
      } catch (error) {
        failure = { error };
      }
      if (stopped) return;
      if (completed) {
        completedCid = adoption.cid;
        current = null;
        report({ kind: 'completed', adoption, attempts });
        continue;
      }
      const detail = failure === null ? {} : { error: failure.error };
      if (waiting.length > 0) {
        current = null;
        report({ kind: 'superseded', adoption, attempts, ...detail });
        continue;
      }
      const delayMs = reconcileRetryDelayMs(attempts, baseMs, maxMs);
      cancelRetry = schedule(() => {
        cancelRetry = null;
        pump();
      }, delayMs);
      report({ kind: 'retry-scheduled', adoption, attempts, delayMs, ...detail });
      return;
    }
  };
  function pump(): void {
    if (running !== null || stopped) return;
    const run = drain().finally(() => {
      running = null;
      // 這一輪結束到這裡之間收到的通知還在等：接著處理，不留到下一次通知。
      if (waiting.length > 0) pump();
      else settleIdle();
    });
    running = run;
  }

  return {
    notify: (adoption) => {
      if (stopped) return;
      if (adoption.cid === current?.cid) return;
      if (waiting.some(({ cid }) => cid === adoption.cid)) return;
      if (current === null && waiting.length === 0 && adoption.cid === completedCid) return;
      waiting.push(adoption);
      if (cancelRetry !== null) {
        // 等重試的那一代被更新的一代取代：不等間隔到期。
        cancelRetry();
        cancelRetry = null;
        const superseded = current;
        current = null;
        if (superseded !== null) report({ kind: 'superseded', adoption: superseded, attempts });
      }
      pump();
    },
    idle: () =>
      new Promise((resolve) => {
        idleWaiters.push(resolve);
        settleIdle();
      }),
    stop: async () => {
      stopped = true;
      cancelRetry?.();
      cancelRetry = null;
      await running;
      // 停止後沒有任何一代還會被處理。
      current = null;
      waiting.length = 0;
      settleIdle();
    },
  };
}
