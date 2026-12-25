/**
 * 部署信任根的啟動前核對——帳本位址由治理簽署者、網路標籤、世代與來源檢查點證明的 commitment 四個
 * 設定值算出（世代 1 的帳本沒有 commitment）；服務在開任何儲存、建任何連線之前先確認設定的位址就是
 * 算出的位址，不符時以設定錯誤回報。世代與來源檢查點證明一一對應：世代大於 1 的帳本以來源檢查點
 * 證明的起始狀態為創世狀態，世代 1 的帳本沒有證明；節點拿到的兩者不對應時同樣在這個階段以設定錯誤
 * 回報。
 */
import { ledgerManifestBlocks, type LedgerTrustRoot } from '../core';

/** 決定帳本位址的設定值；服務設定（AppConfig）的同名欄位。 */
export interface LedgerTrustRootSettings {
  readonly governanceSigners: readonly string[];
  readonly ledgerNetworkLabel: string;
  readonly ledgerChainGeneration: number;
  /** 來源檢查點證明的 commitment；世代 1 的設定沒有這一項。 */
  readonly ledgerInitialCheckpointProofCommitment?: string;
}

/**
 * 由設定值組出信任根。
 *
 * @param settings 決定帳本位址的設定值。
 * @returns 治理簽署者（去除重複，次序同設定）、網路標籤、世代與 commitment；設定沒有 commitment 時
 *   為 null。
 */
export function ledgerTrustRootOfSettings(settings: LedgerTrustRootSettings): LedgerTrustRoot {
  return {
    governanceSigners: [...new Set(settings.governanceSigners)],
    networkLabel: settings.ledgerNetworkLabel,
    chainGeneration: settings.ledgerChainGeneration,
    rebirthCommitment: settings.ledgerInitialCheckpointProofCommitment ?? null,
  };
}

/** 信任根算不出帳本位址（簽署者、網路標籤、世代或 commitment 不合格式）時的固定代碼。 */
export const LEDGER_ADDRESS_UNCOMPUTABLE = 'ledger-address-uncomputable';
/** 設定的帳本位址不是由信任根算出的位址時的固定代碼。 */
export const LEDGER_ADDRESS_TRUST_ROOT_MISMATCH = 'ledger-trust-root-mismatch';
/** 信任根的世代與來源檢查點證明不對應時的固定代碼。 */
export const LEDGER_CHAIN_GENERATION_PROOF_MISMATCH = 'ledger-chain-generation-proof-mismatch';

/** 信任根設定錯誤：算不出位址、設定的位址與算出的不同，或世代與來源檢查點證明不對應。 */
export class LedgerTrustRootConfigError extends Error {
  constructor(
    /** 固定代碼。 */
    readonly code:
      | typeof LEDGER_ADDRESS_UNCOMPUTABLE
      | typeof LEDGER_ADDRESS_TRUST_ROOT_MISMATCH
      | typeof LEDGER_CHAIN_GENERATION_PROOF_MISMATCH,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'LedgerTrustRootConfigError';
  }
}

/**
 * 由信任根算出帳本位址。
 *
 * @param trustRoot 部署的信任根。
 * @returns `/orbitdb/<CIDv1-base58btc>` 位址。
 * @throws LedgerTrustRootConfigError 信任根不合格式而算不出位址時。
 */
export function ledgerAddressOfTrustRoot(trustRoot: LedgerTrustRoot): string {
  try {
    return ledgerManifestBlocks(trustRoot).address;
  } catch (cause) {
    throw new LedgerTrustRootConfigError(
      LEDGER_ADDRESS_UNCOMPUTABLE,
      `${LEDGER_ADDRESS_UNCOMPUTABLE}：信任根算不出帳本位址（${
        cause instanceof Error ? cause.message : String(cause)
      }）`,
      { cause },
    );
  }
}

/**
 * 確認設定的帳本位址就是由信任根算出的位址。
 *
 * @param ledgerAddress 設定的帳本位址。
 * @param trustRoot 部署的信任根。
 * @throws LedgerTrustRootConfigError 算不出位址，或兩者不同時。
 */
export function assertLedgerAddressMatchesTrustRoot(
  ledgerAddress: string,
  trustRoot: LedgerTrustRoot,
): void {
  const expected = ledgerAddressOfTrustRoot(trustRoot);
  if (expected !== ledgerAddress)
    throw new LedgerTrustRootConfigError(
      LEDGER_ADDRESS_TRUST_ROOT_MISMATCH,
      `${LEDGER_ADDRESS_TRUST_ROOT_MISMATCH}：帳本位址（${ledgerAddress}）不是由信任根算出的位址（${expected}）`,
    );
}

/**
 * 確認信任根的世代與來源檢查點證明對應：世代大於 1 的帳本必須帶證明，世代 1 的帳本不得帶證明。
 * 服務的設定經設定載入核對後一定對應；這裡擋下的是其他呼叫端交來的不對應組合。
 *
 * @param trustRoot 部署的信任根。
 * @param hasInitialCheckpointProof 呼叫端是否提供了來源檢查點證明。
 * @throws LedgerTrustRootConfigError 世代大於 1 而沒有證明，或世代 1 而帶了證明時。
 */
export function assertChainGenerationMatchesProof(
  trustRoot: LedgerTrustRoot,
  hasInitialCheckpointProof: boolean,
): void {
  if (trustRoot.chainGeneration > 1 === hasInitialCheckpointProof) return;
  throw new LedgerTrustRootConfigError(
    LEDGER_CHAIN_GENERATION_PROOF_MISMATCH,
    `${LEDGER_CHAIN_GENERATION_PROOF_MISMATCH}：信任根的世代為 ${trustRoot.chainGeneration}，${
      hasInitialCheckpointProof
        ? '世代 1 的帳本由一般創世開始，節點卻拿到了來源檢查點證明'
        : '世代大於 1 的帳本以來源檢查點證明為起算點，節點沒有拿到證明'
    }`,
  );
}

const TRUST_ROOT_SETTINGS =
  'GOVERNANCE_SIGNERS、LEDGER_NETWORK_LABEL、LEDGER_CHAIN_GENERATION、LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT';

/** 每個代碼對應要檢查的服務設定。 */
const SETTINGS_BY_CODE: Readonly<Record<LedgerTrustRootConfigError['code'], string>> = {
  [LEDGER_ADDRESS_UNCOMPUTABLE]: TRUST_ROOT_SETTINGS,
  [LEDGER_ADDRESS_TRUST_ROOT_MISMATCH]: `LEDGER_DB_ADDRESS 與 ${TRUST_ROOT_SETTINGS}`,
  [LEDGER_CHAIN_GENERATION_PROOF_MISMATCH]:
    'LEDGER_CHAIN_GENERATION 與 LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH',
};

/**
 * 給操作者的信任根設定錯誤說明：錯誤訊息只寫不一致的值，這裡附上服務設定的變數名。供信任根來自
 * 服務設定的呼叫端使用。
 *
 * @param error 信任根設定錯誤。
 * @returns 錯誤訊息與要檢查的設定。
 */
export function describeTrustRootConfigError(error: LedgerTrustRootConfigError): string {
  return `${error.message}。檢查 ${SETTINGS_BY_CODE[error.code]}`;
}
