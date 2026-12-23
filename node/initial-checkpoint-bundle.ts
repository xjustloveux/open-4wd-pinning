/**
 * 來源檢查點證明 bundle 的讀檔與啟動前核對——鏈重生後的帳本（信任根的世代大於 1）以證明的起始狀態
 * 為創世狀態：切點狀態套用描述記載的名單變更之後的狀態。服務在建立任何儲存、建任何連線之前讀入
 * bundle 並依序核對四項，任何一項不過即以固定代碼回報：
 *
 * 1. 讀檔並離線驗完整份內容（外層與每一塊的形狀、每一塊的 CID、描述與 commitment、來源位址與它的四個
 *    來源欄位、來源簽章鏈與切點、名單變更與起始狀態、沒有未被引用的塊）——
 *    `ledger-initial-checkpoint-bundle-invalid`，另帶原因代碼。
 * 2. bundle 描述的 commitment 與信任根的 commitment 相同——
 *    `ledger-initial-checkpoint-commitment-mismatch`。
 * 3. 描述的目標簽署者與信任根的治理簽署者去除重複並排序後逐項相同——
 *    `ledger-initial-checkpoint-signers-mismatch`。
 * 4. 描述的目標世代與來源網路標籤等於信任根的世代與網路標籤——
 *    `ledger-initial-checkpoint-target-mismatch`。
 *
 * 本檔只讀 bundle 檔，不讀寫資料目錄。通過後交回的區塊由呼叫端交給帳本節點，在開帳本之前寫入本機
 * 內容儲存。
 *
 * 檔案整份讀成一個字串再解 JSON：位元組數超過執行環境單一字串的長度上限時不讀檔，以原因代碼
 * `file-too-large` 回報。bundle 的區塊以 base64 存放，所以區塊位元組合計接近格式上限的檔案會超過
 * 這個長度。檔案讀不到時另帶讀檔錯誤的系統代碼（例如 ENOENT、EACCES）；訊息不帶路徑與檔案內容。
 */
import { constants as bufferConstants } from 'node:buffer';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED,
  LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH,
  assertInitialCheckpointProofTargetsTrustRoot,
  ledgerInitialCheckpointFailureCodeOf,
  parseInitialCheckpointProofBundle,
  type CID,
  type InitialCheckpointProof,
  type LedgerTrustRoot,
} from '../core';

/** bundle 檔讀不到或驗不過時的固定代碼。 */
export const LEDGER_INITIAL_CHECKPOINT_BUNDLE_INVALID = 'ledger-initial-checkpoint-bundle-invalid';
/** bundle 描述的 commitment 與設定的 commitment 不同時的固定代碼。 */
export const LEDGER_INITIAL_CHECKPOINT_COMMITMENT_MISMATCH =
  'ledger-initial-checkpoint-commitment-mismatch';
/** bundle 描述的目標世代或來源網路標籤與信任根不同時的固定代碼。 */
export const LEDGER_INITIAL_CHECKPOINT_TARGET_MISMATCH =
  'ledger-initial-checkpoint-target-mismatch';

/** bundle 核對不過的固定代碼。 */
export type LedgerInitialCheckpointBundleCode =
  | typeof LEDGER_INITIAL_CHECKPOINT_BUNDLE_INVALID
  | typeof LEDGER_INITIAL_CHECKPOINT_COMMITMENT_MISMATCH
  | typeof LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH
  | typeof LEDGER_INITIAL_CHECKPOINT_TARGET_MISMATCH;

/** `ledger-initial-checkpoint-bundle-invalid` 的原因代碼；不含路徑與檔案內容。 */
export type InitialCheckpointBundleInvalidReason =
  /** 檔案不存在或讀取失敗。 */
  | 'file-unreadable'
  /** 檔案位元組數超過單一字串的長度上限，沒有讀入。 */
  | 'file-too-large'
  /** 內容不是 JSON。 */
  | 'not-json'
  /** 形狀、上限、某一塊的 CID、描述、來源簽章鏈或切點不合格，或含有驗證時沒有讀到的區塊。 */
  | 'verification-failed';

/** bundle 檔讀不成文字：檔案讀不到，或位元組數超過單一字串的長度上限。 */
export class InitialCheckpointBundleFileError extends Error {
  constructor(
    /** 原因代碼。 */
    readonly reason: 'file-unreadable' | 'file-too-large',
    /** 讀檔錯誤的系統代碼；錯誤沒有帶，或原因是 `file-too-large` 時為 undefined。 */
    readonly systemCode?: string,
    options?: ErrorOptions,
  ) {
    super(
      reason === 'file-too-large'
        ? 'initial checkpoint proof bundle file exceeds the maximum string length of this runtime'
        : `initial checkpoint proof bundle file is unreadable${
            systemCode === undefined ? '' : ` (${systemCode})`
          }`,
      options,
    );
    this.name = 'InitialCheckpointBundleFileError';
  }
}

/** 讀檔的替換點。 */
export interface ReadInitialCheckpointBundleOptions {
  /** 取檔案位元組數；預設 node:fs 的 stat。 */
  readonly fileSize?: (path: string) => Promise<number>;
  /** 讀檔為文字；預設 node:fs 的 readFile（UTF-8）。 */
  readonly readTextFile?: (path: string) => Promise<string>;
  /** 檔案位元組數的上限；預設為執行環境單一字串的長度上限。 */
  readonly maxFileBytes?: number;
}

/** 讀檔錯誤的系統代碼：只接受大寫英文字母開頭、其後為大寫英數字或底線的字串，其餘當作沒有代碼。 */
function systemErrorCodeOf(cause: unknown): string | undefined {
  const code = (cause as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/u.test(code) ? code : undefined;
}

/**
 * 把 bundle 檔整份讀成文字。相對路徑以行程的工作目錄為基準。
 *
 * @param path bundle 檔的路徑。
 * @param options 讀檔的替換點。
 * @returns 檔案的文字內容。
 * @throws InitialCheckpointBundleFileError 檔案讀不到，或位元組數超過上限（此時沒有讀入）。
 */
export async function readInitialCheckpointBundleText(
  path: string,
  options: ReadInitialCheckpointBundleOptions = {},
): Promise<string> {
  const file = resolve(path);
  const fileSize = options.fileSize ?? (async (target: string) => (await stat(target)).size);
  const readTextFile = options.readTextFile ?? ((target: string) => readFile(target, 'utf8'));
  const maxFileBytes = options.maxFileBytes ?? bufferConstants.MAX_STRING_LENGTH;
  let size: number;
  try {
    size = await fileSize(file);
  } catch (cause) {
    throw new InitialCheckpointBundleFileError('file-unreadable', systemErrorCodeOf(cause), {
      cause,
    });
  }
  if (size > maxFileBytes) throw new InitialCheckpointBundleFileError('file-too-large');
  try {
    return await readTextFile(file);
  } catch (cause) {
    // 取得大小之後檔案變大：讀成字串時由執行環境以這個代碼拒絕。
    const code = systemErrorCodeOf(cause);
    throw code === 'ERR_STRING_TOO_LONG'
      ? new InitialCheckpointBundleFileError('file-too-large', undefined, { cause })
      : new InitialCheckpointBundleFileError('file-unreadable', code, { cause });
  }
}

/** bundle 的讀入或核對不過；服務以設定錯誤結束。 */
export class LedgerInitialCheckpointBundleError extends Error {
  constructor(
    /** 固定代碼。 */
    readonly code: LedgerInitialCheckpointBundleCode,
    message: string,
    /** 只有 `ledger-initial-checkpoint-bundle-invalid` 帶原因代碼。 */
    readonly reason?: InitialCheckpointBundleInvalidReason,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'LedgerInitialCheckpointBundleError';
  }
}

const UNTOUCHED = '這次啟動沒有建立任何儲存，資料目錄維持原狀';

function invalidBundle(
  reason: InitialCheckpointBundleInvalidReason,
  detail: string,
  cause?: unknown,
): LedgerInitialCheckpointBundleError {
  return new LedgerInitialCheckpointBundleError(
    LEDGER_INITIAL_CHECKPOINT_BUNDLE_INVALID,
    `${LEDGER_INITIAL_CHECKPOINT_BUNDLE_INVALID}（${reason}）：LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH 指向的來源檢查點證明 bundle ${detail}；${UNTOUCHED}`,
    reason,
    cause === undefined ? undefined : { cause },
  );
}

/** {@link loadInitialCheckpointBundle} 的輸入。 */
export interface InitialCheckpointBundleSource {
  /** bundle 檔的路徑；相對路徑以行程的工作目錄為基準。 */
  readonly path: string;
  /** 已通過位址核對的信任根；描述的 commitment、目標簽署者、目標世代與網路標籤都與它比對。 */
  readonly trustRoot: LedgerTrustRoot;
}

/** 通過四項核對的 bundle 內容。 */
export interface LoadedInitialCheckpointBundle {
  /** 驗過的描述。 */
  readonly proof: InitialCheckpointProof;
  /** 驗過的區塊（以 bundle 內的 CID 字串為鍵）；只由呼叫端持有的 Map。 */
  readonly blocks: Map<CID, Uint8Array>;
}

/**
 * 讀入 bundle 檔並依序核對四項（見檔頭）。
 *
 * @param source bundle 檔的路徑與信任根。
 * @param options 讀檔的替換點。
 * @returns 驗過的描述與區塊。
 * @throws LedgerInitialCheckpointBundleError 任何一項不過時；訊息點名設定變數，不帶路徑與檔案內容。
 * @throws TypeError 信任根不合格式而算不出位址時（呼叫端先核對位址即不會發生）。
 */
export async function loadInitialCheckpointBundle(
  source: InitialCheckpointBundleSource,
  options: ReadInitialCheckpointBundleOptions = {},
): Promise<LoadedInitialCheckpointBundle> {
  let text: string;
  try {
    text = await readInitialCheckpointBundleText(source.path, options);
  } catch (cause) {
    // 讀檔階段的任何失敗都歸到這個代碼；不是讀檔函式分類過的失敗時不帶系統代碼。
    const file = cause instanceof InitialCheckpointBundleFileError ? cause : undefined;
    throw file?.reason === 'file-too-large'
      ? invalidBundle('file-too-large', '位元組數超過執行環境單一字串的長度上限，沒有讀入', cause)
      : invalidBundle(
          'file-unreadable',
          `讀不到${file?.systemCode === undefined ? '' : `（${file.systemCode}）`}`,
          cause,
        );
  }
  let wire: unknown;
  try {
    wire = JSON.parse(text);
  } catch (cause) {
    throw invalidBundle('not-json', '不是 JSON', cause);
  }
  let verified: Awaited<ReturnType<typeof parseInitialCheckpointProofBundle>>;
  try {
    verified = await parseInitialCheckpointProofBundle(wire);
  } catch (cause) {
    throw invalidBundle(
      'verification-failed',
      `沒有通過離線驗證（${cause instanceof Error ? cause.message : String(cause)}）`,
      cause,
    );
  }
  if (verified.proof.commitment !== source.trustRoot.rebirthCommitment)
    throw new LedgerInitialCheckpointBundleError(
      LEDGER_INITIAL_CHECKPOINT_COMMITMENT_MISMATCH,
      `${LEDGER_INITIAL_CHECKPOINT_COMMITMENT_MISMATCH}：LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH 指向的 bundle 描述的 commitment（${verified.proof.commitment}）與 LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT（${source.trustRoot.rebirthCommitment}）不同；確認 bundle 是建立這條帳本時使用的那一份，commitment 逐字取自 rebirth receipt 的 initialCheckpointProof.commitment。${UNTOUCHED}`,
    );
  try {
    assertInitialCheckpointProofTargetsTrustRoot(verified.proof, source.trustRoot);
  } catch (cause) {
    const code = ledgerInitialCheckpointFailureCodeOf(cause);
    if (code === LEDGER_INITIAL_CHECKPOINT_SIGNERS_MISMATCH)
      throw new LedgerInitialCheckpointBundleError(
        code,
        `${code}：bundle 描述的 targetGovernanceSigners 與 GOVERNANCE_SIGNERS 去除重複並排序後不是逐項相同；${UNTOUCHED}`,
        undefined,
        { cause },
      );
    // 描述本身已在上面整份驗過，這裡的拒絕只剩目標世代或網路標籤與信任根不同。
    if (code === LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED)
      throw new LedgerInitialCheckpointBundleError(
        LEDGER_INITIAL_CHECKPOINT_TARGET_MISMATCH,
        `${LEDGER_INITIAL_CHECKPOINT_TARGET_MISMATCH}：bundle 描述的目標世代（${verified.proof.targetChainGeneration}）或網路標籤（${verified.proof.sourceNetworkLabel}）與 LEDGER_CHAIN_GENERATION（${source.trustRoot.chainGeneration}）、LEDGER_NETWORK_LABEL（${source.trustRoot.networkLabel}）不同。${UNTOUCHED}`,
        undefined,
        { cause },
      );
    // 其餘的失敗（信任根不合格式而算不出位址）不是 bundle 的錯誤，原樣交給呼叫端。
    throw cause;
  }
  return { proof: verified.proof, blocks: new Map(verified.blocks) };
}
