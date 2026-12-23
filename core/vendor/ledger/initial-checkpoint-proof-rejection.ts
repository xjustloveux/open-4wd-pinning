/**
 * 來源檢查點證明驗不過時的固定原因與錯誤型別；拋出本型別時，呼叫端以 reason 分辨，不比對錯誤訊息。
 */
import type { CheckpointChainRejectCode } from './checkpoint-chain';

/** 描述自身、名單變更與起始狀態的檢查不過時的固定原因。 */
export type InitialCheckpointProofRejectReason =
  /** 描述不是恰有規定欄位的合格形狀。 */
  | 'shape-invalid'
  /** commitment 不等於由其餘欄位重算的值。 */
  | 'commitment-mismatch'
  /** 來源帳本位址不等於由來源的創世簽署者、網路標籤、世代與 commitment 算出的位址。 */
  | 'source-address-unbound'
  /** 目標世代不是來源世代加 1。 */
  | 'generation-not-successor'
  /** 描述的目標世代或來源網路標籤與本鏈的信任根不同。 */
  | 'trust-root-target-mismatch'
  /** 重複簽署的證據不合格。 */
  | 'exclusion-evidence-invalid'
  /** 退出聲明不合格，或簽署者同時被證據證明重複簽署。 */
  | 'withdrawal-invalid'
  /** 名單變更的模式或觸發條件與剩餘名單不符，或 carried 以外的模式目標名單等於基準名單。 */
  | 'membership-mode-invalid'
  /** 剩餘簽署者的背書不足法定數，或其中有不合格的一份。 */
  | 'addition-endorsement-insufficient'
  /** 新增成員的接受簽章沒有恰好每位一份，或其中有不合格的一份。 */
  | 'acceptance-missing'
  /** 目標名單與名單變更的結果不符。 */
  | 'target-membership-mismatch'
  /** initialStateCid 不等於套用名單變更後的狀態的 CID。 */
  | 'initial-state-mismatch';

/** 來源檢查點證明驗不過；reason 為固定原因，來源簽章鏈的檢查不過時沿用鏈層的代碼。 */
export class InitialCheckpointProofRejectedError extends Error {
  constructor(
    /** 固定原因。 */
    readonly reason: InitialCheckpointProofRejectReason | CheckpointChainRejectCode,
    message = `initial checkpoint proof rejected: ${reason}`,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'InitialCheckpointProofRejectedError';
  }
}
