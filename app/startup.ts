/**
 * 服務啟動與停機的決策——由設定組出帳本信任根與帳本節點設定，並把啟動失敗與執行中必須停機的
 * 情況轉成給操作者的訊息與行程結束碼。進入點（`main.ts`）只負責把它們接到真實的行程。
 *
 * 啟動前的判定順序：設定載入 → 帳本位址與信任根的核對 → 來源檢查點證明 bundle 的讀入與核對（只在
 * 世代大於 1 時）→ 資料目錄的判定。前三步只看設定與 bundle 檔，不讀取資料目錄的內容，也不建立任何
 * 儲存、不建任何連線。
 *
 * 結束碼：1 一般失敗（含無法判定資料目錄屬於哪一條帳本）、3 設定錯誤（缺必填設定或設定不合法、
 * 信任根算不出位址、信任根與帳本位址不符、世代與來源檢查點證明不對應、來源檢查點證明的 bundle
 * 讀不到、驗不過或與設定不符、資料目錄留有另一條帳本的資料）、4 本機帳本資料必須清空後重新同步。
 */
import { ConfigError, type AppConfig } from '../config/load';
import type { LedgerTrustRoot } from '../core';
import {
  assertLedgerAddressMatchesTrustRoot,
  describeLedgerStartFailure,
  describeResyncRequired,
  EXIT_CONFIG_INVALID,
  EXIT_FAILURE,
  loadInitialCheckpointBundle,
  startLedgerSyncSupervisor,
  type LedgerNode,
  type LedgerNodeConfig,
  type LedgerSyncFatal,
  type LedgerSyncSupervisor,
  type LoadedInitialCheckpointBundle,
  type NodePrivateKey,
  type ReadInitialCheckpointBundleOptions,
} from '../node';

/** 給操作者的失敗說明。 */
export interface ServiceFailure {
  /** 行程結束碼。 */
  readonly exitCode: number;
  /** 一行說明。 */
  readonly message: string;
  /** 沒有固定分類的失敗附上原始錯誤（含堆疊），供除錯；有固定分類的失敗沒有這一欄。 */
  readonly detail?: unknown;
}

/**
 * 由設定組出帳本信任根，並確認設定的帳本位址就是由它算出的位址。
 *
 * @param config 已載入的服務設定。
 * @returns 治理簽署者（去除重複）、網路標籤與世代。
 * @throws LedgerTrustRootConfigError 信任根算不出位址，或設定的位址與算出的不同。
 */
export function ledgerTrustRootOf(config: AppConfig): LedgerTrustRoot {
  const trustRoot: LedgerTrustRoot = {
    governanceSigners: [...new Set(config.governanceSigners)],
    networkLabel: config.ledgerNetworkLabel,
    chainGeneration: config.ledgerChainGeneration,
  };
  assertLedgerAddressMatchesTrustRoot(config.ledgerDbAddress, trustRoot);
  return trustRoot;
}

/**
 * 世代大於 1 的設定：讀入來源檢查點證明的 bundle 並核對它與設定相符；世代 1 的設定沒有 bundle，
 * 不讀任何檔案。只讀 bundle 檔，不讀寫資料目錄。
 *
 * @param config 已載入的服務設定。
 * @param trustRoot {@link ledgerTrustRootOf} 的結果。
 * @param options 讀檔的替換點。
 * @returns 驗過的描述與區塊；設定沒有 bundle 路徑時為 null。
 * @throws LedgerInitialCheckpointBundleError bundle 讀不到、驗不過，或 commitment、目標簽署者、來源
 *   帳本位址任何一項與設定不符時。
 */
export async function initialCheckpointBundleOf(
  config: AppConfig,
  trustRoot: LedgerTrustRoot,
  options?: ReadInitialCheckpointBundleOptions,
): Promise<LoadedInitialCheckpointBundle | null> {
  if (
    config.ledgerInitialCheckpointBundlePath === undefined ||
    config.ledgerInitialCheckpointProofCommitment === undefined
  )
    return null;
  return loadInitialCheckpointBundle(
    {
      path: config.ledgerInitialCheckpointBundlePath,
      commitment: config.ledgerInitialCheckpointProofCommitment,
      trustRoot,
    },
    options,
  );
}

/**
 * 由設定組出帳本節點的設定。
 *
 * @param config 已載入的服務設定。
 * @param privateKey 節點身分。
 * @param trustRoot {@link ledgerTrustRootOf} 的結果。
 * @param initialCheckpoint {@link initialCheckpointBundleOf} 的結果。
 * @returns 帳本節點設定；全新資料以簽章鏈啟動，沒有來源時不開帳本。帶 bundle 時設定帶來源檢查點
 *   證明的描述與區塊、不帶 genesisTimestamp；不帶時相反。
 */
export function ledgerNodeConfigOf(
  config: AppConfig,
  privateKey: NodePrivateKey,
  trustRoot: LedgerTrustRoot,
  initialCheckpoint: LoadedInitialCheckpointBundle | null,
): LedgerNodeConfig {
  return {
    dataDir: config.dataDir,
    privateKey,
    listen: config.listenWs,
    bootstrap: config.bootstrap,
    relayEnabled: config.relayEnabled,
    ledgerDbAddress: config.ledgerDbAddress,
    trustRoot,
    ...(initialCheckpoint === null
      ? { genesisTimestamp: config.genesisTimestamp }
      : {
          initialCheckpointProof: initialCheckpoint.proof,
          initialCheckpointProofBlocks: initialCheckpoint.blocks,
        }),
  };
}

/**
 * 把啟動失敗轉成說明與結束碼。
 *
 * @param error 啟動時收到的錯誤。
 * @returns 設定錯誤與帳本的固定分類不附原始錯誤；其餘為一般失敗並附原始錯誤。
 */
export function describeStartFailure(error: unknown): ServiceFailure {
  if (error instanceof ConfigError)
    return { exitCode: EXIT_CONFIG_INVALID, message: `設定錯誤——${error.message}` };
  return (
    describeLedgerStartFailure(error) ?? {
      exitCode: EXIT_FAILURE,
      message: '啟動失敗',
      detail: error,
    }
  );
}

/**
 * 把執行中必須停機的情況轉成說明與結束碼。
 *
 * @param fatal 同步監督回報的停機原因。
 * @returns 必須重新同步時為其固定說明；重新啟動到較新一代後開不起來時附原始錯誤。
 */
export function describeSyncFatal(fatal: LedgerSyncFatal): ServiceFailure {
  if (fatal.kind === 'resync-required') return describeResyncRequired(fatal.code);
  return {
    ...(describeLedgerStartFailure(fatal.error) ?? {
      exitCode: EXIT_FAILURE,
      message: '帳本重新啟動到較新一代後無法開啟',
    }),
    detail: fatal.error,
  };
}

/** 停機流程用到的行程操作。 */
export interface ServiceExitDeps {
  /** 逆序釋放已取得的資源。 */
  readonly shutdown: () => Promise<void>;
  /** 結束行程。 */
  readonly exit: (code: number) => void;
  /** 輸出錯誤訊息。 */
  readonly log: (message: string, detail?: unknown) => void;
}

function logFailure(
  failure: ServiceFailure,
  prefix: string,
  deps: Pick<ServiceExitDeps, 'log'>,
): void {
  const line = `[pinning] ${prefix}${failure.message}`;
  if (failure.detail === undefined) deps.log(line);
  else deps.log(line, failure.detail);
}

/**
 * 建立同步監督的停機處理：記錄原因、釋放資源，再以對應的結束碼結束行程。
 *
 * @param deps 行程操作。
 * @returns 交給同步監督的 onFatal。
 */
export function createSyncFatalHandler(deps: ServiceExitDeps): (fatal: LedgerSyncFatal) => void {
  return (fatal) => {
    const failure = describeSyncFatal(fatal);
    logFailure(failure, '', deps);
    void deps.shutdown().then(() => deps.exit(failure.exitCode));
  };
}

/** {@link superviseLedgerSync} 的選項。 */
export interface LedgerSyncSupervision {
  /** 帳本節點。 */
  readonly node: Pick<LedgerNode, 'syncStatus' | 'resyncRequired' | 'rebaseToNewerCheckpoint'>;
  /** 一次重新啟動到較新一代完成後呼叫，供刷新由帳本 derive 的快照。 */
  readonly onRebased: () => void;
  /** 停機用的行程操作。 */
  readonly exit: ServiceExitDeps;
  /** 記錄重新啟動的結果；省略時輸出到 console。 */
  readonly info?: (message: string) => void;
  /** 輪詢間隔；省略時用同步監督的預設值，0 表示只由手動檢查驅動。 */
  readonly intervalMs?: number;
}

/**
 * 把同步監督接到服務：重新啟動到較新一代完成後記錄結果並刷新快照；必須停機時記錄原因、釋放
 * 資源，再以對應的結束碼結束行程。
 *
 * @param options 帳本節點、刷新動作與行程操作。
 * @returns 執行中的同步監督。
 */
export function superviseLedgerSync(options: LedgerSyncSupervision): LedgerSyncSupervisor {
  const info = options.info ?? ((message: string) => console.log(message));
  return startLedgerSyncSupervisor({
    node: options.node,
    ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
    onRebase: (outcome) => {
      info(`[pinning] 帳本重新啟動到較新一代：${outcome?.kind ?? 'none'}`);
      options.onRebased();
    },
    onFatal: createSyncFatalHandler(options.exit),
  });
}

/**
 * 啟動失敗的收尾：記錄原因，再以對應的結束碼結束行程。已取得的資源由呼叫端先行釋放。
 *
 * @param error 啟動時收到的錯誤。
 * @param deps 行程操作。
 */
export function exitOnStartFailure(
  error: unknown,
  deps: Pick<ServiceExitDeps, 'exit' | 'log'>,
): void {
  const failure = describeStartFailure(error);
  logFailure(failure, failure.detail === undefined ? '啟動失敗：' : '', deps);
  deps.exit(failure.exitCode);
}
