/**
 * 部署信任根與帳本位址的核對——帳本位址由治理簽署者、網路標籤與世代三個設定值算出；服務在開任何
 * 儲存、建任何連線之前先確認設定的位址就是算出的位址，不符時以設定錯誤回報。
 */
import { ledgerManifestBlocks, type LedgerTrustRoot } from '../core';

/** 信任根算不出帳本位址（簽署者、網路標籤或世代不合格式）時的固定代碼。 */
export const LEDGER_ADDRESS_UNCOMPUTABLE = 'ledger-address-uncomputable';
/** 設定的帳本位址不是由信任根算出的位址時的固定代碼。 */
export const LEDGER_ADDRESS_TRUST_ROOT_MISMATCH = 'ledger-trust-root-mismatch';

/** 信任根設定錯誤：算不出位址，或設定的位址與算出的不同。 */
export class LedgerTrustRootConfigError extends Error {
  constructor(
    /** 固定代碼。 */
    readonly code: typeof LEDGER_ADDRESS_UNCOMPUTABLE | typeof LEDGER_ADDRESS_TRUST_ROOT_MISMATCH,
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
 * @param trustRoot 治理簽署者、網路標籤與世代。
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
      }）；檢查 GOVERNANCE_SIGNERS、LEDGER_NETWORK_LABEL、LEDGER_CHAIN_GENERATION`,
      { cause },
    );
  }
}

/**
 * 確認設定的帳本位址就是由信任根算出的位址。
 *
 * @param ledgerAddress 設定的帳本位址。
 * @param trustRoot 治理簽署者、網路標籤與世代。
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
      `${LEDGER_ADDRESS_TRUST_ROOT_MISMATCH}：LEDGER_DB_ADDRESS（${ledgerAddress}）不是由 GOVERNANCE_SIGNERS、LEDGER_NETWORK_LABEL、LEDGER_CHAIN_GENERATION 算出的位址（${expected}）`,
    );
}
