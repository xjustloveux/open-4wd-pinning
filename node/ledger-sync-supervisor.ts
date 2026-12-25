/**
 * 帳本同步的上層決策——vendored 連線流程的同步監看只回報狀態；本模組定期讀取它並做兩件事：
 * - 同步監看建議重新啟動到較新一代時，關閉目前的帳本世代並以本機最新一代為起點重新啟動；
 *   兩次重新啟動之間至少相隔一段最短間隔，不論上一次的結果。
 * - 帳本回報本機資料必須清空後重新同步時通知呼叫端停機；不清空任何資料。
 *
 * 另提供啟動失敗的分類：把信任根設定錯誤（含世代與來源檢查點證明不對應）、來源檢查點證明 bundle
 * 的錯誤、以來源檢查點證明為起算點失敗、資料目錄留有另一條帳本的資料、無法判定資料目錄屬於哪一條
 * 帳本、資料目錄被占用、必須重新同步與以簽章鏈啟動失敗轉成給操作者的訊息與行程結束碼。
 */
import {
  Protocol,
  LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED,
  LEDGER_INITIAL_CHECKPOINT_PROOF_UNAVAILABLE,
  LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH,
  LEDGER_INITIAL_CHECKPOINT_SOURCE_SAME_LEDGER,
  LEDGER_INITIAL_CHECKPOINT_TRUST_ROOT_COMMITMENT_MISMATCH,
  LEDGER_TRUST_ROOT_MISMATCH,
  InitialCheckpointProofRejectedError,
  LedgerCheckpointBootstrapError,
  ledgerInitialCheckpointFailureCodeOf,
  ledgerResyncRequiredCodeOf,
  type LedgerCheckpointRebaseOutcome,
} from '../core';
import type { LedgerNode } from './ledger-node';
import {
  LEDGER_DATA_PART_LABELS,
  LedgerDataDirInUseError,
  LedgerDataOtherChainError,
  LedgerDataUndeterminedError,
} from './ledger-data-diagnosis';
import {
  LEDGER_INITIAL_CHECKPOINT_TARGET_MISMATCH,
  LedgerInitialCheckpointBundleError,
} from './initial-checkpoint-bundle';
import { describeTrustRootConfigError, LedgerTrustRootConfigError } from './ledger-trust-root';

/** 一般啟動或執行失敗的行程結束碼。 */
export const EXIT_FAILURE = 1;
/**
 * 設定錯誤的行程結束碼：缺必填設定或設定不合法、信任根與帳本位址不符、信任根算不出位址、信任根
 * 的世代與來源檢查點證明不對應、來源檢查點證明的 bundle 讀不到、驗不過或與設定不符，以及資料目錄
 * 留有另一條帳本的資料。
 */
export const EXIT_CONFIG_INVALID = 3;
/** 本機帳本資料必須清空後重新同步的行程結束碼。 */
export const EXIT_LEDGER_RESYNC_REQUIRED = 4;

/** 同步監看的預設輪詢間隔。 */
export const LEDGER_SYNC_SUPERVISOR_INTERVAL_MS = 60_000;

/** 兩次重新啟動到較新一代之間的最短間隔。 */
export const REBASE_ATTEMPT_MIN_INTERVAL_MS =
  Protocol.ledger.CHECKPOINT_SYNC_REBASE_MIN_INTERVAL_MS;

/** 必須停機的原因。 */
export type LedgerSyncFatal =
  /** 帳本回報本機資料要清空後重新同步才能恢復。 */
  | { readonly kind: 'resync-required'; readonly code: string }
  /** 重新啟動到較新一代後帳本開不起來。 */
  | { readonly kind: 'rebase-failed'; readonly error: unknown };

/** {@link startLedgerSyncSupervisor} 的選項。 */
export interface LedgerSyncSupervisorOptions {
  readonly node: Pick<LedgerNode, 'syncStatus' | 'resyncRequired' | 'rebaseToNewerCheckpoint'>;
  /** 輪詢間隔；省略時為 {@link LEDGER_SYNC_SUPERVISOR_INTERVAL_MS}。0 表示不排程，只由 tick 驅動。 */
  readonly intervalMs?: number;
  /** 兩次重新啟動之間的最短間隔；省略時為 {@link REBASE_ATTEMPT_MIN_INTERVAL_MS}。 */
  readonly rebaseMinIntervalMs?: number;
  /** 本機時鐘；省略時為 Date.now。 */
  readonly now?: () => number;
  /** 一次重新啟動完成（含沒有較新一代）時通知。 */
  readonly onRebase?: (outcome: LedgerCheckpointRebaseOutcome | null) => void;
  /** 必須停機時通知；只通知一次，通知後停止輪詢。 */
  readonly onFatal: (fatal: LedgerSyncFatal) => void;
}

/** 執行中的同步監督。 */
export interface LedgerSyncSupervisor {
  /** 立即檢查一次；已有一輪進行中時共用同一輪。 */
  tick(): Promise<void>;
  /** 撤除計時器並等進行中的一輪結束。 */
  stop(): Promise<void>;
}

/**
 * 開始定期檢查帳本的同步狀態。
 *
 * @param options 帳本節點、輪詢間隔與通知。
 * @returns 可手動觸發與停止的監督。
 */
export function startLedgerSyncSupervisor(
  options: LedgerSyncSupervisorOptions,
): LedgerSyncSupervisor {
  const intervalMs = options.intervalMs ?? LEDGER_SYNC_SUPERVISOR_INTERVAL_MS;
  const rebaseMinIntervalMs = options.rebaseMinIntervalMs ?? REBASE_ATTEMPT_MIN_INTERVAL_MS;
  const now = options.now ?? Date.now;
  let lastRebaseAttemptAt: number | null = null;
  let stopped = false;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const halt = (fatal: LedgerSyncFatal): void => {
    stopped = true;
    if (timer !== null) clearInterval(timer);
    timer = null;
    options.onFatal(fatal);
  };

  const round = async (): Promise<void> => {
    if (stopped) return;
    const code = options.node.resyncRequired();
    if (code !== null) {
      halt({ kind: 'resync-required', code });
      return;
    }
    if (options.node.syncStatus()?.behind?.rebaseAdvised !== true) return;
    if (lastRebaseAttemptAt !== null && now() - lastRebaseAttemptAt < rebaseMinIntervalMs) return;
    lastRebaseAttemptAt = now();
    try {
      // 先執行再通知：沒有設定 onRebase 時照樣重新啟動。
      const outcome = await options.node.rebaseToNewerCheckpoint();
      options.onRebase?.(outcome);
    } catch (error) {
      const resync = ledgerResyncRequiredCodeOf(error);
      halt(
        resync === null
          ? { kind: 'rebase-failed', error }
          : { kind: 'resync-required', code: resync },
      );
    }
  };

  const tick = (): Promise<void> => {
    running ??= round().finally(() => {
      running = null;
    });
    return running;
  };

  if (intervalMs > 0) {
    timer = setInterval(() => void tick(), intervalMs);
    timer.unref?.();
  }
  return {
    tick,
    stop: async () => {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
      await running;
    },
  };
}

/** 啟動失敗的分類結果。 */
export interface LedgerStartFailure {
  /** 行程結束碼。 */
  readonly exitCode: number;
  /** 給操作者的說明。 */
  readonly message: string;
}

const codeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;

/** 錯誤的 cause 鏈上有沒有「證明的目標世代或網路標籤與信任根不同」的拒絕。 */
function isTrustRootTargetMismatch(error: unknown): boolean {
  const visited = new Set<unknown>();
  for (let at = error; at instanceof Error && !visited.has(at); at = at.cause) {
    if (at instanceof InitialCheckpointProofRejectedError)
      return at.reason === 'trust-root-target-mismatch';
    visited.add(at);
  }
  return false;
}

/**
 * 把帳本啟動（或執行中重新開啟）的失敗轉成給操作者的說明與行程結束碼。
 *
 * @param error 啟動失敗時收到的錯誤。
 * @returns 可辨識的失敗回說明與結束碼；其餘回 null，由呼叫端照一般失敗處理。
 */
export function describeLedgerStartFailure(error: unknown): LedgerStartFailure | null {
  if (error instanceof LedgerTrustRootConfigError)
    return {
      exitCode: EXIT_CONFIG_INVALID,
      message: `設定錯誤——${describeTrustRootConfigError(error)}；這次啟動沒有建立任何儲存，資料目錄維持原狀`,
    };
  if (codeOf(error) === LEDGER_TRUST_ROOT_MISMATCH)
    return {
      exitCode: EXIT_CONFIG_INVALID,
      message: `設定錯誤——${LEDGER_TRUST_ROOT_MISMATCH}：帳本位址或帳本 manifest 與 GOVERNANCE_SIGNERS、LEDGER_NETWORK_LABEL、LEDGER_CHAIN_GENERATION、LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT 不符`,
    };
  if (error instanceof LedgerInitialCheckpointBundleError)
    return { exitCode: EXIT_CONFIG_INVALID, message: `設定錯誤——${error.message}` };
  if (error instanceof LedgerDataOtherChainError)
    return {
      exitCode: EXIT_CONFIG_INVALID,
      message: `設定錯誤——${error.message}。${
        error.detectedBeforeOpen
          ? '判定在建立任何儲存之前完成，這次啟動沒有寫入資料目錄'
          : '判定在開啟帳本失敗之後，這次啟動已開啟過資料目錄的儲存'
      }。確認 DATA_DIR 與 LEDGER_DB_ADDRESS 指向同一條帳本；要讓這個資料目錄改跟設定的帳本，停止服務後執行 ledger:resync（需要 --confirm）清空本機帳本資料，再重新啟動服務以簽章鏈同步`,
    };
  if (error instanceof LedgerDataUndeterminedError)
    return {
      exitCode: EXIT_FAILURE,
      message: `${error.message}。判定在建立任何儲存之前中止，這次啟動沒有改動資料目錄。排除${LEDGER_DATA_PART_LABELS[error.unreadable]}讀不出來的原因後再重新啟動`,
    };
  if (error instanceof LedgerDataDirInUseError)
    return {
      exitCode: EXIT_FAILURE,
      message: `${error.message}。確認沒有另一個服務行程或 ledger:resync 正在使用它，再重新啟動`,
    };
  const resync = ledgerResyncRequiredCodeOf(error);
  if (resync !== null) return describeResyncRequired(resync);
  const initialCheckpoint = ledgerInitialCheckpointFailureCodeOf(error);
  if (initialCheckpoint === LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH)
    return {
      exitCode: EXIT_CONFIG_INVALID,
      message: `設定錯誤——${initialCheckpoint}：來源檢查點證明的目標簽署者或切點狀態的治理簽署者與 GOVERNANCE_SIGNERS 去除重複並排序後不是逐項相同；帳本未開啟`,
    };
  if (initialCheckpoint === LEDGER_INITIAL_CHECKPOINT_SOURCE_SAME_LEDGER)
    return {
      exitCode: EXIT_CONFIG_INVALID,
      message: `設定錯誤——${initialCheckpoint}：來源檢查點證明的來源帳本位址與 LEDGER_DB_ADDRESS 相同；帳本未開啟`,
    };
  if (initialCheckpoint === LEDGER_INITIAL_CHECKPOINT_TRUST_ROOT_COMMITMENT_MISMATCH)
    return {
      exitCode: EXIT_CONFIG_INVALID,
      message: `設定錯誤——${initialCheckpoint}：來源檢查點證明的 commitment 與 LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT 不同；帳本未開啟`,
    };
  if (isTrustRootTargetMismatch(error))
    return {
      exitCode: EXIT_CONFIG_INVALID,
      message: `設定錯誤——${LEDGER_INITIAL_CHECKPOINT_TARGET_MISMATCH}：來源檢查點證明的目標世代或網路標籤與 LEDGER_CHAIN_GENERATION、LEDGER_NETWORK_LABEL 不同；帳本未開啟`,
    };
  if (initialCheckpoint === LEDGER_INITIAL_CHECKPOINT_PROOF_UNAVAILABLE)
    return {
      exitCode: EXIT_FAILURE,
      message: `以來源檢查點證明為起算點失敗（${initialCheckpoint}，可重試）——帳本未開啟。開帳本時內容儲存（資料目錄的 ledger-blocks）交不出證明引用的某一塊；確認它所在的儲存空間可以讀寫，再重新啟動`,
    };
  if (initialCheckpoint === LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED)
    return {
      exitCode: EXIT_FAILURE,
      message: `以來源檢查點證明為起算點失敗（${initialCheckpoint}）——帳本未開啟。證明引用的區塊都取得了，而證明沒有通過驗證；同一份 bundle 與同一批區塊再驗一次結果相同，重新啟動不會恢復`,
    };
  if (error instanceof LedgerCheckpointBootstrapError)
    return {
      exitCode: EXIT_FAILURE,
      message: `以簽章鏈啟動失敗（${error.code}${error.retryable ? '，可重試' : ''}）——帳本未開啟。確認治理簽署工具或其他已同步的節點在線，且 BOOTSTRAP 指向可連線的節點${
        error.clockSuspected ? '；並檢查本機時鐘' : ''
      }`,
    };
  return null;
}

/**
 * 「本機帳本資料必須清空後重新同步」的說明與結束碼。
 *
 * @param code vendored 帳本回報的固定代碼。
 * @returns 給操作者的說明與結束碼。
 */
export function describeResyncRequired(code: string): LedgerStartFailure {
  return {
    exitCode: EXIT_LEDGER_RESYNC_REQUIRED,
    message: `ledger-resync-required（${code}）——本機帳本資料必須清空後重新同步，服務停止且沒有清除任何資料。停止服務後執行 ledger:resync（需要 --confirm），再重新啟動服務以簽章鏈同步`,
  };
}
