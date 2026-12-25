/**
 * 服務進入點裡與配額帳、帳本採納有關的接線——啟動時的配額帳重建與其後的恢復動作，以及「檢查點
 * 採納 → reconcile」與帳本同步監督兩個長駐步驟的組裝與收攤註冊。抽成函式是為了讓進入點實際使用
 * 的接線可以直接測試。
 *
 * 配額帳的可用與否：帳一建立是不可用的，啟動時重建一次，成功後才收件。重建不出來時帳維持不可用，
 * 新的 pin 一律被配額檢查拒絕；unpin 不經配額檢查，照常送往 Cluster。帳不可用的期間有兩處會再
 * 重建，任一處成功後帳轉為可用，管理 API 的 pin 不需要其他動作就恢復：
 *
 * - 恢復動作：與檢查點無關，依退避間隔（基準值起每次加倍、到上限為止）重建，成功即停；收攤時
 *   停止。本機還沒有任何檢查點的服務靠它恢復。
 * - reconcile 的每一次嘗試開始前：重建成功時這一次嘗試照常進行；重建不出來時這一次嘗試仍然執行
 *   （unpin 照常，新的 pin 被配額檢查擋下並記為警告），算未完成，依退避間隔重試。
 *
 * 兩處共用同一個重建入口，重疊時只進行一次重建。
 *
 * 沒有完成的 pin 另由背景依退避間隔取消（{@link startUnfinishedPinRetry}）；每次重建也先取消一次。
 */
import type { DerivedState } from '../core';
import type { CheckpointAdoption, LedgerSyncSupervisor } from '../node';
import type { ClusterClient, KuboClient, UnfinishedPins } from '../pinning';
import {
  RECONCILE_RETRY_BASE_MS,
  RECONCILE_RETRY_MAX_MS,
  reconcileRetryDelayMs,
  type ReconcileCtx,
  type ReconcileReport,
} from '../subscriber';
import {
  createQuotaAccounting,
  type QuotaAccounting,
  type QuotaRebuildFailureReason,
  type QuotaRebuildResult,
  type RebuildableQuota,
} from './quota-accounting';
import {
  errorShapeOf,
  subscribeCheckpointReconcile,
  type ReconcileSubscription,
  type ReconcileSubscriptionOptions,
} from './reconcile-subscription';
import { superviseLedgerSync, type LedgerSyncSupervision, type ServiceExitDeps } from './startup';

/** 服務記錄的輸出處。 */
export interface ServiceOutput {
  /** 一般記錄。 */
  info(message: string): void;
  /** 警告；`detail` 是原始錯誤。 */
  warn(message: string, detail?: unknown): void;
}

/** 退避間隔與計時器；省略的項目用 reconcile 重試的預設值。 */
export interface RetryTiming {
  /** 基準間隔。 */
  readonly retryBaseMs?: number;
  /** 間隔上限。 */
  readonly retryMaxMs?: number;
  /** 排定一次延後執行並回傳取消函式；省略時用 setTimeout，計時器不阻止行程結束。 */
  readonly schedule?: (run: () => void, delayMs: number) => () => void;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const secondsOf = (ms: number): string => `${ms / 1000} 秒`;

const defaultSchedule = (run: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/** 執行中的恢復動作。 */
export interface QuotaRecovery {
  /** 恢復動作結束（帳已可用，或已停止）時 resolve。 */
  finished(): Promise<void>;
  /** 停止：取消排定的下一次重建，等進行中的那一次結束。 */
  stop(): Promise<void>;
}

/** {@link startQuotaRecovery} 的選項。 */
export interface QuotaRecoveryOptions {
  /** 配額帳的重建入口。 */
  readonly accounting: Pick<QuotaAccounting, 'ensureAvailable'>;
  /** 記錄的輸出處。 */
  readonly output: ServiceOutput;
  /** 啟動時那一次重建的失敗；之後的失敗與它相同時不重複輸出原因。 */
  readonly startupError: unknown;
  /** 退避間隔與計時器。 */
  readonly retry?: RetryTiming;
}

/**
 * 啟動配額帳的恢復動作：帳不可用的期間依退避間隔重建，帳轉為可用（不論由誰重建）即停。
 *
 * 記錄：每一次沒有完成輸出一行摘要，帶第幾次與下一次的間隔；原因只在訊息與上一次不同時輸出一行，
 * 原始錯誤（含堆疊）只在它的類別或丟出的位置與上一次不同時附上。次數把啟動時那一次算作第 1 次。
 *
 * @param options 重建入口、輸出處、啟動時的失敗與退避間隔。
 * @returns 已排定第一次重建的恢復動作。
 */
export function startQuotaRecovery(options: QuotaRecoveryOptions): QuotaRecovery {
  const { output } = options;
  const baseMs = options.retry?.retryBaseMs ?? RECONCILE_RETRY_BASE_MS;
  const maxMs = options.retry?.retryMaxMs ?? RECONCILE_RETRY_MAX_MS;
  const schedule = options.retry?.schedule ?? defaultSchedule;
  /** 已經失敗的次數；啟動時那一次算第 1 次。 */
  let failures = 1;
  let lastMessage = messageOf(options.startupError);
  let lastShape = errorShapeOf(options.startupError);
  let cancel: (() => void) | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;
  let done = false;
  let waiters: (() => void)[] = [];

  const finish = (): void => {
    done = true;
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve();
  };
  const arm = (): void => {
    cancel = schedule(
      () => {
        cancel = null;
        if (stopped) return;
        running = attempt().finally(() => {
          running = null;
        });
      },
      reconcileRetryDelayMs(failures, baseMs, maxMs),
    );
  };
  /** 重建入口丟出例外時視同這一次重建沒有完成。 */
  const ensureAvailable = async (): Promise<QuotaRebuildResult> => {
    try {
      return await options.accounting.ensureAvailable();
    } catch (error) {
      return { ok: false, error };
    }
  };
  const attempt = async (): Promise<void> => {
    const result = await ensureAvailable();
    if (stopped) return;
    if (result.ok) {
      finish();
      return;
    }
    failures += 1;
    const delayMs = reconcileRetryDelayMs(failures, baseMs, maxMs);
    output.warn(`[pinning] 配額帳重建未完成（第 ${failures} 次），${delayMs} ms 後重試`);
    const message = messageOf(result.error);
    const shape = errorShapeOf(result.error);
    if (message !== lastMessage) {
      const line = `[pinning] 配額帳重建失敗：${message}`;
      if (shape === lastShape) output.warn(line);
      else output.warn(line, result.error);
    }
    lastMessage = message;
    lastShape = shape;
    arm();
  };

  arm();
  return {
    finished: () =>
      new Promise((resolve) => {
        if (done) resolve();
        else waiters.push(resolve);
      }),
    stop: async () => {
      stopped = true;
      cancel?.();
      cancel = null;
      await running;
      finish();
    },
  };
}

/** {@link startUnfinishedPinRetry} 的選項。 */
export interface UnfinishedPinRetryOptions {
  /** 沒有完成的 pin 的登記與取消。 */
  readonly unfinished: Pick<UnfinishedPins, 'onTracked' | 'retry'>;
  /** 註冊一個收攤步驟；收攤時依註冊的相反順序執行。 */
  readonly registerShutdown: (step: () => Promise<void>) => void;
  /** 記錄的輸出處。 */
  readonly output: ServiceOutput;
  /** 退避間隔與計時器；省略時用預設值。 */
  readonly retry?: RetryTiming;
}

/**
 * 啟動沒有完成的 pin 的背景取消：有登記時依退避間隔（基準值起每次加倍、到上限為止）重試，全部取消後
 * 停止，下一次登記時從基準值重新開始；收攤時停止。取消不看配額帳是否可用。
 *
 * @param options 登記、收攤註冊、輸出處與退避間隔。
 */
export function startUnfinishedPinRetry(options: UnfinishedPinRetryOptions): void {
  const baseMs = options.retry?.retryBaseMs ?? RECONCILE_RETRY_BASE_MS;
  const maxMs = options.retry?.retryMaxMs ?? RECONCILE_RETRY_MAX_MS;
  const schedule = options.retry?.schedule ?? defaultSchedule;
  /** 連續沒有全部取消的輪數。 */
  let rounds = 0;
  /** 這一輪進行期間有新的登記，這一輪可能沒有處理到它。 */
  let trackedWhileRunning = false;
  let cancel: (() => void) | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;

  const arm = (): void => {
    if (stopped || cancel !== null || running !== null) return;
    cancel = schedule(
      () => {
        cancel = null;
        trackedWhileRunning = false;
        running = options.unfinished.retry().then((left) => {
          running = null;
          rounds = left === 0 ? 0 : rounds + 1;
          if (left > 0) {
            options.output.warn(`[pinning] ${left} 筆沒有完成的 pin 等待取消，依退避間隔重試`);
          }
          if (left > 0 || trackedWhileRunning) arm();
        });
      },
      reconcileRetryDelayMs(rounds + 1, baseMs, maxMs),
    );
  };

  options.unfinished.onTracked(() => {
    trackedWhileRunning = running !== null;
    arm();
  });
  options.registerShutdown(async () => {
    stopped = true;
    cancel?.();
    cancel = null;
    await running;
  });
}

/** {@link startQuotaAccounting} 的選項。 */
export interface QuotaAccountingStartOptions {
  /** Cluster 客戶端；重建時列出它的每一筆 pin。 */
  readonly cluster: Pick<ClusterClient, 'list'>;
  /** Kubo 客戶端；重建時量測每一筆 pin 的完整 DAG。 */
  readonly kubo: KuboClient;
  /** 配額帳。 */
  readonly quota: RebuildableQuota;
  /** 沒有完成的 pin 的登記與取消。 */
  readonly unfinished: Pick<UnfinishedPins, 'track' | 'retry'>;
  /** 註冊一個收攤步驟；收攤時依註冊的相反順序執行。 */
  readonly registerShutdown: (step: () => Promise<void>) => void;
  /** 記錄的輸出處。 */
  readonly output: ServiceOutput;
  /**
   * 每一次重建結束後呼叫一次，帶結果：完成為 `success`，沒有完成為原因分類；不論是哪一處觸發的。
   */
  readonly recordRebuild: (outcome: 'success' | QuotaRebuildFailureReason) => void;
  /** 恢復動作的退避間隔與計時器；省略時用預設值。 */
  readonly retry?: RetryTiming;
}

/** {@link startQuotaAccounting} 的回傳值。 */
export interface QuotaAccountingStart {
  /** 配額帳的重建入口，交給 {@link startCheckpointFollowers}。 */
  readonly accounting: QuotaAccounting;
  /** 啟動時重建不出來而啟動的恢復動作；啟動時重建成功則為 null。 */
  readonly recovery: QuotaRecovery | null;
}

/**
 * 啟動時重建配額帳一次並記錄結果。重建不出來時不丟出例外：帳維持不可用，輸出一則警告，並啟動
 * 恢復動作（收攤時停止）。每完成一次重建輸出一行載入的筆數，不論是哪一處觸發的。
 *
 * @param options Cluster、Kubo、配額帳、收攤註冊與輸出處。
 * @returns 啟動時那一次重建結束後回傳重建入口與恢復動作。
 */
export async function startQuotaAccounting(
  options: QuotaAccountingStartOptions,
): Promise<QuotaAccountingStart> {
  const { output } = options;
  const accounting = createQuotaAccounting({
    cluster: options.cluster,
    kubo: options.kubo,
    quota: options.quota,
    unfinished: options.unfinished,
    onRebuilt: (pins) => {
      output.info(`[pinning] 配額 block 引用帳已自 Cluster/Kubo 重建（${pins} 筆 pin）`);
      options.recordRebuild('success');
    },
    onRebuildFailed: (reason) => options.recordRebuild(reason),
  });
  const result = await accounting.rebuild();
  if (result.ok) return { accounting, recovery: null };
  const baseMs = options.retry?.retryBaseMs ?? RECONCILE_RETRY_BASE_MS;
  const maxMs = options.retry?.retryMaxMs ?? RECONCILE_RETRY_MAX_MS;
  output.warn(
    `[pinning] 啟動時無法完整重建配額 block 引用帳——新的 pin 一律不收；unpin 不經配額檢查，照常送往 Cluster。服務會再重建：間隔由 ${secondsOf(baseMs)}起每次加倍、上限 ${secondsOf(maxMs)}，檢查點 reconcile 的每一次嘗試開始前也會重建；任一次成功後新的 pin 恢復收件`,
    result.error,
  );
  const recovery = startQuotaRecovery({
    accounting,
    output,
    startupError: result.error,
    ...(options.retry === undefined ? {} : { retry: options.retry }),
  });
  options.registerShutdown(() => recovery.stop());
  return { accounting, recovery };
}

/** {@link startCheckpointFollowers} 的選項。 */
export interface CheckpointFollowersOptions {
  /** 帳本節點。 */
  readonly node: ReconcileSubscriptionOptions['node'] & LedgerSyncSupervision['node'];
  /** reconcile 用到的 Cluster、Kubo、區塊與配額。 */
  readonly ctx: ReconcileCtx;
  /** 配額帳的重建入口；reconcile 的每一次嘗試開始前經它確認帳可用。 */
  readonly accounting: Pick<QuotaAccounting, 'ensureAvailable'>;
  /** 每次讀出帳本狀態後通知。 */
  readonly onState: (state: DerivedState) => void;
  /** 一代 reconcile 完成後通知。 */
  readonly onReconciled: (adoption: CheckpointAdoption, report: ReconcileReport) => void;
  /** 一次重新啟動到較新一代完成後呼叫。 */
  readonly onRebased: () => void;
  /** 同步監督要求停機時用的行程操作。 */
  readonly exit: ServiceExitDeps;
  /** 註冊一個收攤步驟；收攤時依註冊的相反順序執行。 */
  readonly registerShutdown: (step: () => Promise<void>) => void;
  /** 記錄的輸出處。 */
  readonly output: ServiceOutput;
  /** reconcile 重試的間隔與計時器；省略時用預設值。 */
  readonly retry?: ReconcileSubscriptionOptions['retry'];
  /** 同步監督的輪詢間隔；省略時用預設值。 */
  readonly syncIntervalMs?: number;
}

/** 執行中的兩個長駐步驟。 */
export interface CheckpointFollowers {
  readonly reconcile: ReconcileSubscription;
  readonly sync: LedgerSyncSupervisor;
}

/**
 * 啟動「檢查點採納 → reconcile」的訂閱與帳本同步監督，並各註冊一個收攤步驟。
 *
 * @param options 帳本節點、reconcile 的連接埠、配額帳、通知與行程操作。
 * @returns 執行中的訂閱與同步監督。
 */
export function startCheckpointFollowers(options: CheckpointFollowersOptions): CheckpointFollowers {
  const { output } = options;
  const reconcile = subscribeCheckpointReconcile({
    node: options.node,
    ctx: options.ctx,
    prepare: async () => {
      const result = await options.accounting.ensureAvailable();
      return result.ok ? null : `配額帳尚未重建：${messageOf(result.error)}`;
    },
    onState: options.onState,
    onReconciled: options.onReconciled,
    log: output,
    ...(options.retry === undefined ? {} : { retry: options.retry }),
  });
  options.registerShutdown(() => reconcile.stop());

  const sync = superviseLedgerSync({
    node: options.node,
    onRebased: options.onRebased,
    exit: options.exit,
    info: (message) => output.info(message),
    ...(options.syncIntervalMs === undefined ? {} : { intervalMs: options.syncIntervalMs }),
  });
  options.registerShutdown(() => sync.stop());
  return { reconcile, sync };
}
