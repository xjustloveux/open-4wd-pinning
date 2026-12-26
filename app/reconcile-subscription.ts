/**
 * 檢查點採納通知到 reconcile 的接線——訂閱帳本節點的採納通知，對每一代讀出 derive 後的狀態並
 * 把它鏡射到 Cluster。reconcile 沒有完成時由排程器重試（見 `subscriber/checkpoint-reconciler.ts`）。
 *
 * 一次 reconcile 算完成的條件：嘗試前的準備完成、讀得出帳本狀態、reconcile 沒有丟出例外，而且
 * 回報裡沒有任何警告（每一筆 pin 與 unpin 都成功）。以下情形都算未完成而會重試：嘗試前的準備
 * 沒有完成（例如配額帳還重建不出來）、帳本狀態暫時讀不出來、Cluster 或 Kubo 尚未就緒、內容塊暫時
 * 取不到、配額拒絕，以及個別 unpin 失敗。
 *
 * 嘗試前的準備沒有完成時，這一次 reconcile 照常執行：unpin 照常進行，新的 pin 由配額檢查逐筆擋下
 * 並記為警告，這一次算未完成。
 *
 * 記錄：每一次嘗試輸出一行摘要——完成時一行；未完成時一行，帶這一代的 cid、第幾次、警告筆數
 * 與下一次重試的間隔，reconcile 有回報時另帶這一次已執行的 pin 與 unpin 筆數。未完成的原因另外輸出，但只輸出與同一代上一次嘗試不同的部分：準備沒有完成
 * 的原因在與上一次不同時輸出一行，每一筆警告在它沒有出現在上一次嘗試時輸出一行，丟出的例外在
 * 訊息與上一次不同時輸出一行。例外的原始錯誤（含堆疊）只在它的類別或丟出的位置與上一次不同時
 * 附上。原因持續不變時，每次重試只有那一行摘要。
 *
 * 因 DMCA 下架期間或治理黑名單而沒有 pin 的自動 pin 內容（report.skipped）不使這一代未完成；每一筆在它沒有出現在
 * 同一代上一次嘗試時輸出一行警告。
 */
import type { DerivedState } from '../core';
import type { CheckpointAdoption, LedgerNode } from '../node';
import {
  createCheckpointReconciler,
  reconcileCheckpoint,
  type AdoptedCheckpoint,
  type CheckpointReconcilerOptions,
  type ReconcileCtx,
  type ReconcileReport,
  type ReconcileSkip,
  type ReconcileWarning,
} from '../subscriber';

/** 記錄的輸出處。 */
export interface ReconcileLog {
  /** 一般記錄：完成的摘要。 */
  info(message: string): void;
  /** 未完成的摘要與原因；`detail` 是丟出的原始錯誤。 */
  warn(message: string, detail?: unknown): void;
}

/** {@link subscribeCheckpointReconcile} 的選項。 */
export interface ReconcileSubscriptionOptions {
  /** 帳本節點：採納通知的來源，以及 derive 後狀態的讀取處。 */
  readonly node: Pick<LedgerNode, 'onCheckpointAdopted'> & {
    readonly ledger: Pick<LedgerNode['ledger'], 'getDerivedState'>;
  };
  /** reconcile 用到的 Cluster、Kubo、區塊與配額。 */
  readonly ctx: ReconcileCtx;
  /**
   * 每一次嘗試開始前執行。準備完成時回 null；沒有完成時回原因，這一次嘗試照常執行但算未完成。
   * 丟出例外時這一次嘗試到此為止，不讀帳本狀態也不呼叫 Cluster。
   */
  readonly prepare?: () => Promise<string | null>;
  /** 每次讀出帳本狀態後通知（不論這一次 reconcile 是否完成）。 */
  readonly onState?: (state: DerivedState) => void;
  /** 一代 reconcile 完成後通知。 */
  readonly onReconciled?: (adoption: CheckpointAdoption, report: ReconcileReport) => void;
  /** 記錄的輸出處；省略時不輸出。 */
  readonly log?: ReconcileLog;
  /** 重試的基準間隔、上限與計時器；省略時用排程器的預設值。 */
  readonly retry?: Pick<
    CheckpointReconcilerOptions<CheckpointAdoption>,
    'retryBaseMs' | 'retryMaxMs' | 'schedule'
  >;
}

/** 執行中的訂閱。 */
export interface ReconcileSubscription {
  /** 沒有執行中的 reconcile、沒有等待中的一代，也沒有排定的重試時 resolve。 */
  idle(): Promise<void>;
  /** 退訂採納通知，取消排定的重試，並等執行中的 reconcile 結束。 */
  stop(): Promise<void>;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const warningKey = (warning: ReconcileWarning): string =>
  JSON.stringify([warning.operation, warning.cid, warning.message]);

const skipKey = (skip: ReconcileSkip): string =>
  JSON.stringify([skip.reason, skip.cid, skip.category]);

/**
 * 一個例外的類別與丟出的位置，用來判斷兩次失敗是不是同一種。
 *
 * @param error 丟出的值。
 * @returns Error 的名稱加上堆疊的各個呼叫位置（不含訊息行）；不是 Error 時為它的型別。
 */
export const errorShapeOf = (error: unknown): string => {
  if (!(error instanceof Error)) return typeof error;
  const frames = (error.stack ?? '').split('\n').filter((line) => /^\s+at /u.test(line));
  return [error.name, ...frames].join('\n');
};

/** 同一代上一次未完成的嘗試留下的原因，用來判斷這一次有哪些是新的。 */
interface ReportedCauses {
  readonly cid: string;
  readonly unprepared: string | null;
  readonly warnings: ReadonlySet<string>;
  readonly skipped: ReadonlySet<string>;
  readonly error: string | null;
  readonly errorShape: string | null;
}

/** 剛結束的那一次嘗試留給結果通知的內容。 */
interface AttemptNotes {
  /** 準備沒有完成的原因；準備完成時為 null。 */
  unprepared: string | null;
  /** reconcile 的回報；丟出例外而沒有回報時為 null。 */
  report: ReconcileReport | null;
}

/**
 * 訂閱檢查點採納通知並對每一代 reconcile 到完成為止。
 *
 * @param options 帳本節點、reconcile 的連接埠與通知。
 * @returns 可等待與停止的訂閱。
 */
export function subscribeCheckpointReconcile(
  options: ReconcileSubscriptionOptions,
): ReconcileSubscription {
  const log = options.log;
  /** 剛結束的那一次嘗試留下的內容，由結果通知取走。 */
  let attempt: AttemptNotes = { unprepared: null, report: null };
  let reported: ReportedCauses | null = null;

  const reportSkipped = (cid: string, skipped: readonly ReconcileSkip[]): Set<string> => {
    const previous = reported?.cid === cid ? reported : null;
    for (const skip of skipped) {
      if (previous?.skipped.has(skipKey(skip))) continue;
      const refused = skip.reason === 'blacklisted' ? '治理黑名單上' : 'DMCA 下架期間';
      log?.warn(
        `[pinning] reconcile 略過 checkpoint=${cid} pin ${skip.cid}（${skip.category}）：${refused}的 CID 不 pin`,
      );
    }
    return new Set(skipped.map(skipKey));
  };

  const reportCauses = (
    cid: string,
    unprepared: string | null,
    warnings: readonly ReconcileWarning[],
    skipped: readonly ReconcileSkip[],
    error?: unknown,
  ) => {
    const skippedKeys = reportSkipped(cid, skipped);
    const previous = reported?.cid === cid ? reported : null;
    if (unprepared !== null && unprepared !== previous?.unprepared)
      log?.warn(`[pinning] reconcile 準備未完成 checkpoint=${cid}：${unprepared}`);
    for (const warning of warnings) {
      if (previous?.warnings.has(warningKey(warning))) continue;
      log?.warn(
        `[pinning] reconcile 警告 checkpoint=${cid} ${warning.operation} ${warning.cid}：${warning.message}`,
      );
    }
    const errorMessage = error === undefined ? null : messageOf(error);
    const errorShape = error === undefined ? null : errorShapeOf(error);
    if (errorMessage !== null && errorMessage !== previous?.error) {
      const line = `[pinning] reconcile 執行失敗 checkpoint=${cid}：${errorMessage}`;
      if (errorShape === previous?.errorShape) log?.warn(line);
      else log?.warn(line, error);
    }
    reported = {
      cid,
      unprepared,
      warnings: new Set(warnings.map(warningKey)),
      skipped: skippedKeys,
      error: errorMessage,
      errorShape,
    };
  };

  const reconciler = createCheckpointReconciler<CheckpointAdoption>({
    ...options.retry,
    reconcile: async (adoption) => {
      attempt = { unprepared: null, report: null };
      const unprepared = (await options.prepare?.()) ?? null;
      attempt.unprepared = unprepared;
      const state = await options.node.ledger.getDerivedState();
      options.onState?.(state);
      const checkpoint: AdoptedCheckpoint = { ...adoption.checkpoint, cid: adoption.cid };
      const report = await reconcileCheckpoint(options.ctx, checkpoint, state);
      attempt.report = report;
      if (unprepared !== null || report.warnings.length > 0) return false;
      options.onReconciled?.(adoption, report);
      return true;
    },
    onOutcome: (outcome) => {
      const { unprepared, report } = attempt;
      attempt = { unprepared: null, report: null };
      const { cid } = outcome.adoption;
      const head = `checkpoint=${cid}（第 ${outcome.attempts} 次）`;
      if (outcome.kind === 'completed') {
        log?.info(
          `[pinning] reconcile 完成 ${head}pinned=${report?.pinned.length ?? 0} unpinned=${report?.unpinned.length ?? 0}`,
        );
        reportSkipped(cid, report?.skipped ?? []);
        reported = null;
        return;
      }
      const failed = 'error' in outcome;
      if (outcome.kind === 'superseded' && report === null && !failed) {
        // 這一代在等重試時被更新的一代取代：它最後一次嘗試的摘要已經輸出過。
        log?.warn(`[pinning] reconcile 放棄重試 ${head}：已有更新的一代，改處理新的一代`);
        return;
      }
      const warnings = report?.warnings ?? [];
      const next =
        outcome.kind === 'retry-scheduled'
          ? `${outcome.delayMs} ms 後重試`
          : '已有更新的一代，改處理新的一代';
      const counts =
        report === null ? '' : `pinned=${report.pinned.length} unpinned=${report.unpinned.length} `;
      log?.warn(
        `[pinning] reconcile 未完成 ${head}${failed ? '執行失敗 ' : ''}${counts}warnings=${warnings.length}，${next}`,
      );
      reportCauses(
        cid,
        unprepared,
        warnings,
        report?.skipped ?? [],
        failed ? outcome.error : undefined,
      );
    },
  });
  const unsubscribe = options.node.onCheckpointAdopted((adoption) => reconciler.notify(adoption));
  return {
    idle: () => reconciler.idle(),
    stop: async () => {
      unsubscribe();
      await reconciler.stop();
    },
  };
}
