/**
 * `pnpm ledger:rebirth-proof`：來源檢查點證明 bundle 的產生與離線驗證。bundle 的格式、解析、組裝、
 * 描述的推算與輸出由 vendored 模組提供；本檔是命令列與來源目錄的接線。
 *
 * - `--verify <bundle>`：讀入 bundle 並離線驗完整份內容，印出描述的 commitment 與區塊數。
 * - `--proof <json> --blocks-dir <dir> --output <bundle>`：由描述與區塊目錄（每塊一個
 *   `<CID>.block` 檔）收集驗證時讀到的區塊，寫出 bundle。
 * - `--source-data-dir <dir> --cut <CID> --minimum-timestamp <ms> --output <bundle>
 *   [--descriptor-out <json>] [--extra-source <dir>]…`：由來源鏈的 pinning 資料目錄（停機後的副本）
 *   推算描述並收齊區塊，寫出 bundle，另可把描述寫成 JSON。來源帳本位址與創世簽署者取自來源鏈的
 *   設定（環境變數與 CONFIG_PATH 指向的 yaml，與服務相同的載入方式）。pinning 資料目錄是第一個
 *   來源，`--extra-source` 依給定順序排在後面；額外來源可以是另一份 pinning 資料目錄、治理簽署工具
 *   資料目錄或區塊目錄，由目錄內容辨識。加 `--membership <json>` 時變更治理名單：衝突與投票取自各
 *   pinning 資料目錄，`--signature <json>`（可重複）帶入收到的簽章檔；沒有這個參數時沿用切點狀態的
 *   治理簽署者。
 * - 同一組來源參數，以 `--withdrawal-request-out <json>`、`--membership-request-out <json>`（至少一項）
 *   取代 `--output`，並必須帶 `--membership`：推算名單變更，寫出退出聲明的待簽檔，以及背書與接受共用
 *   的待簽檔，不產生 bundle。
 *
 * 參數開頭的 `--`（`pnpm ledger:rebirth-proof -- …` 原樣傳入的分隔符）一律略過。
 *
 * 輸出檔已存在時不覆寫。bundle 檔整份讀成一個字串：位元組數超過執行環境單一字串的長度上限時不讀檔；
 * 產生時 bundle 也先組成一個字串，長度超過同一個上限時不寫出檔案。由資料目錄產生的模式把兩個輸出檔
 * 都寫成同目錄的暫存檔之後才放到最終路徑；指令正常結束時，任何一步失敗都不留下輸出檔（見
 * {@link publishOutputs}）。
 *
 * 參數不合法時以 {@link InitialCheckpointProofCliError}（代碼 usage、結束碼 2）結束。前兩種模式其餘
 * 失敗的結束碼都是 1；由資料目錄產生的模式以 {@link InitialCheckpointProofCliError} 回報固定代碼，
 * 結束碼見 {@link REBIRTH_PROOF_EXIT}。
 */
import { randomUUID } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { copyFile, link, lstat, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config/load';
import {
  InitialCheckpointProofBuildError,
  InitialCheckpointProofRejectedError,
  RebirthSigningFileError,
  buildInitialCheckpointProof,
  chainIdFromLedgerAddress,
  combineInitialCheckpointProofSources,
  createInitialCheckpointProofBundle,
  parseInitialCheckpointProofBundle,
  planInitialCheckpointProofMembership,
  serializeInitialCheckpointProofBundle,
  type BuiltInitialCheckpointProof,
  type CheckpointConflictEvidence,
  type InitialCheckpointProofBundle,
  type CID,
  type LedgerTrustRoot,
  type PeerId,
  type RebirthMembershipPlan,
} from '../core';
import {
  InitialCheckpointProofSourceError,
  assertLedgerAddressMatchesTrustRoot,
  ledgerTrustRootOfSettings,
  openExtraInitialCheckpointProofSource,
  openPinningDataDirSource,
  readInitialCheckpointBundleText,
  type OpenedInitialCheckpointProofSource,
  type ReadInitialCheckpointBundleOptions,
} from '../node';
import {
  RebirthMembershipInputError,
  collectRebirthConflictMaterial,
  describePendingSignatures,
  describeRebirthPlan,
  readRebirthMembershipFile,
  readRebirthSignatureFiles,
  rebirthMembershipDecisionOf,
} from './rebirth-membership-input';

/** 用法；印出時前面帶代碼 `usage: `。 */
const USAGE =
  '--verify <bundle> OR --proof <json> --blocks-dir <dir> --output <bundle> OR --source-data-dir <dir> --cut <CID> --minimum-timestamp <ms> --output <bundle> [--descriptor-out <json>] [--extra-source <dir>]... [--membership <json>] [--signature <json>]... OR --source-data-dir <dir> --cut <CID> --minimum-timestamp <ms> --membership <json> [--withdrawal-request-out <json>] [--membership-request-out <json>] [--extra-source <dir>]... [--signature <json>]...';

/** 由資料目錄產生的模式的結束碼。 */
export const REBIRTH_PROOF_EXIT = {
  success: 0,
  /** 其他失敗（例如寫檔失敗、bundle 寫成文字時超過字串長度上限）。 */
  failed: 1,
  /** 參數、決定檔或簽章檔不合法，或來源資料目錄就是設定的服務資料目錄。 */
  usage: 2,
  /** 來源鏈的設定不合法。 */
  config: 3,
  /** 來源目錄不存在、無法辨識、鎖被持有、開不起來、讀取失敗或逾時。 */
  source: 4,
  /**
   * 推算拒絕輸入或資料（輸入不合格、代數超過上限、鏈斷裂、最小時間晚於切點、區塊無法解碼、創世簽署者
   * 不符、衝突不合格、名單變更不合規則、簽章被拒）。
   */
  rejected: 5,
  /** 有區塊讀不到；缺塊列表逐行印出。 */
  blocksMissing: 6,
  /** 收齊之後全驗不過。 */
  verificationFailed: 7,
  /** 輸出檔已存在。 */
  outputExists: 8,
  /** 名單變更的背書或接受簽章沒有收齊；還缺的簽章逐行印出，不寫任何檔案。 */
  signaturesMissing: 9,
} as const;

/** 由資料目錄產生的模式的失敗：code 為固定代碼，exitCode 見 {@link REBIRTH_PROOF_EXIT}。 */
export class InitialCheckpointProofCliError extends Error {
  constructor(
    readonly code: string,
    readonly exitCode: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'InitialCheckpointProofCliError';
  }
}

/** 命令列的輸出與替換點。 */
export interface InitialCheckpointProofBundleCliIo {
  /** 輸出一行結果。 */
  readonly stdout: (line: string) => void;
  /** 輸出一行診斷（缺塊列表）；省略時不輸出。 */
  readonly stderr?: (line: string) => void;
  /** 讀取來源鏈設定的環境變數；省略時用行程的環境變數。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 讀 bundle 檔的替換點；省略時讀真實檔案。 */
  readonly read?: ReadInitialCheckpointBundleOptions;
  /** 把 bundle 寫成文字的替換點；省略時用 vendored 的輸出函式。 */
  readonly serialize?: typeof serializeInitialCheckpointProofBundle;
  /** 來源目錄每次讀取與開庫的時限（毫秒）；省略時用讀取器的預設值。 */
  readonly sourceTimeoutMs?: number;
  /** 解析實際路徑的替換點；省略時用 `realpathSync.native`。 */
  readonly realpath?: (path: string) => string;
  /** 以硬連結放置輸出檔的替換點；省略時用 `fs.promises.link`。 */
  readonly link?: LinkFile;
  /** 不能建立硬連結時以複製放置輸出檔的替換點；省略時用 `fs.promises.copyFile`。 */
  readonly copyFile?: CopyFile;
}

/** 解析實際路徑的函式。 */
type Realpath = (path: string) => string;

/** 建立硬連結的函式。 */
type LinkFile = (existingPath: string, newPath: string) => Promise<void>;

/** 複製檔案的函式（`mode` 同 `fs.promises.copyFile`）。 */
type CopyFile = (source: string, destination: string, mode: number) => Promise<void>;

/** 產生的 bundle 寫成文字時超過執行環境單一字串的長度上限。 */
export const BUNDLE_OUTPUT_TOO_LARGE =
  'initial checkpoint proof bundle output exceeds the maximum string length of this runtime';

/**
 * 命令列失敗時行程的結束碼。
 *
 * @param error 命令列拋出的錯誤。
 * @returns 由資料目錄產生的模式的固定結束碼；其餘失敗為 1。
 */
export function exitCodeOf(error: unknown): number {
  return error instanceof InitialCheckpointProofCliError
    ? error.exitCode
    : REBIRTH_PROOF_EXIT.failed;
}

const usageError = (): InitialCheckpointProofCliError =>
  new InitialCheckpointProofCliError('usage', REBIRTH_PROOF_EXIT.usage, USAGE);

/** 把 bundle 寫成文字；執行環境組不出超過長度上限的字串時改丟固定訊息，其餘失敗原樣交出。 */
function serializeBundle(
  bundle: InitialCheckpointProofBundle,
  io: InitialCheckpointProofBundleCliIo,
): string {
  try {
    return (io.serialize ?? serializeInitialCheckpointProofBundle)(bundle);
  } catch (cause) {
    if (cause instanceof RangeError) throw new Error(BUNDLE_OUTPUT_TOO_LARGE, { cause });
    throw cause;
  }
}

/** 由資料目錄產生的模式的參數。 */
interface DataDirArgs {
  readonly sourceDataDir: string;
  readonly cut: string;
  readonly minimumTimestamp: number;
  readonly extraSources: readonly string[];
  /** 決定檔；沒有時沿用切點狀態的治理簽署者。 */
  readonly membership: string | null;
  readonly signatures: readonly string[];
  readonly outputs:
    | { readonly kind: 'bundle'; readonly bundle: string; readonly descriptor: string | null }
    | {
        readonly kind: 'requests';
        readonly withdrawal: string | null;
        readonly membership: string | null;
      };
}

function parseDataDirArgs(argv: readonly string[], realpath: Realpath): DataDirArgs {
  const single = new Map<string, string>();
  const extraSources: string[] = [];
  const signatures: string[] = [];
  const names = [
    '--source-data-dir',
    '--cut',
    '--minimum-timestamp',
    '--output',
    '--descriptor-out',
    '--membership',
    '--withdrawal-request-out',
    '--membership-request-out',
  ];
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const argument = argv[index + 1];
    if (name === undefined || argument === undefined) throw usageError();
    if (name === '--extra-source') extraSources.push(argument);
    else if (name === '--signature') signatures.push(argument);
    else if (names.includes(name) && !single.has(name)) single.set(name, argument);
    else throw usageError();
  }
  const sourceDataDir = single.get('--source-data-dir');
  const cut = single.get('--cut');
  const minimum = single.get('--minimum-timestamp');
  if (sourceDataDir === undefined || cut === undefined || minimum === undefined) throw usageError();
  const minimumTimestamp = /^\d+$/u.test(minimum) ? Number(minimum) : Number.NaN;
  if (!Number.isSafeInteger(minimumTimestamp)) throw usageError();
  const membership = single.get('--membership') ?? null;
  if (membership === null && signatures.length > 0) throw usageError();
  const shared = { sourceDataDir, cut, minimumTimestamp, extraSources, membership, signatures };
  const output = single.get('--output');
  const descriptor = single.get('--descriptor-out') ?? null;
  const withdrawalRequest = single.get('--withdrawal-request-out') ?? null;
  const membershipRequest = single.get('--membership-request-out') ?? null;
  const requested = withdrawalRequest !== null || membershipRequest !== null;
  const pair = output === undefined ? [withdrawalRequest, membershipRequest] : [output, descriptor];
  if (pair[0] !== null && pair[1] !== null && isSameOutputFile(pair[0]!, pair[1]!, realpath))
    throw usageError();
  if (output !== undefined) {
    if (requested) throw usageError();
    return { ...shared, outputs: { kind: 'bundle', bundle: output, descriptor } };
  }
  if (!requested || membership === null || descriptor !== null) throw usageError();
  return {
    ...shared,
    outputs: { kind: 'requests', withdrawal: withdrawalRequest, membership: membershipRequest },
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

const outputExistsError = (path: string, cause?: unknown): InitialCheckpointProofCliError =>
  new InitialCheckpointProofCliError(
    'output-exists',
    REBIRTH_PROOF_EXIT.outputExists,
    `output file already exists: ${path}`,
    cause === undefined ? undefined : { cause },
  );

/**
 * realpath 遇到這些錯誤時以 `resolve` 的結果比較：路徑或它的上層不存在、上層不是目錄，或沒有讀取
 * 上層的權限（例如服務帳號專用的資料目錄）。
 */
const REALPATH_UNAVAILABLE = new Set(['ENOENT', 'ENOTDIR', 'EPERM', 'EACCES']);

/**
 * 把一個路徑解析成實際的路徑：讀得到時以 realpath 解開符號連結與 junction，並取得檔案系統記錄的
 * 大小寫；遇到 {@link REALPATH_UNAVAILABLE} 的錯誤時為 `resolve` 的結果。
 */
function canonicalPath(path: string, realpath: Realpath): string {
  const resolved = resolve(path);
  try {
    return realpath(resolved);
  } catch (error) {
    if (REALPATH_UNAVAILABLE.has((error as NodeJS.ErrnoException).code ?? '')) return resolved;
    throw error;
  }
}

/** 去掉路徑尾端的分隔符（根目錄的實際路徑可能帶尾端分隔符，也可能不帶）。 */
const withoutTrailingSeparator = (path: string): string => path.replace(/[\\/]+$/u, '');

/**
 * 輸出檔的實際路徑：檔案讀得到時同 {@link canonicalPath}；否則為上層目錄的實際路徑（去掉尾端分隔符）
 * 接上分隔符與檔名。
 */
function canonicalFilePath(path: string, realpath: Realpath): string {
  const resolved = resolve(path);
  try {
    return realpath(resolved);
  } catch (error) {
    if (!REALPATH_UNAVAILABLE.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
  const directory = withoutTrailingSeparator(canonicalPath(dirname(resolved), realpath));
  return `${directory}${sep}${basename(resolved)}`;
}

/**
 * 兩個輸出路徑是否指向同一個檔案：兩者的實際路徑（{@link canonicalFilePath}）逐字相同。只差大小寫等
 * 由路徑判斷不出的同一檔案，由放置時的 output-exists 確認。
 */
function isSameOutputFile(left: string, right: string, realpath: Realpath): boolean {
  return canonicalFilePath(left, realpath) === canonicalFilePath(right, realpath);
}

/** 刪除本次建立的檔案；檔案已不存在時略過，刪除失敗也不蓋過呼叫端要交出的錯誤。 */
async function removeOwnFile(path: string): Promise<void> {
  await unlink(path).catch(() => undefined);
}

/** 放好的輸出檔與它的識別（dev 與 ino）。 */
interface PlacedFile {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * 複製到已被占用的目標時，部分平台回報的不是 EEXIST 而是這些代碼（例如 Windows 上目標是目錄或指向
 * 不存在位置的連結時為 EPERM）；目標位置確實有東西時才視為目標已存在。
 */
const COPY_TARGET_OCCUPIED = new Set(['EPERM', 'EISDIR']);

/** 路徑上是否有任何項目（檔案、目錄或連結，連結不跟隨）；查不到時視為沒有。 */
async function occupied(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/**
 * 把暫存檔放到最終路徑，不覆寫既有檔案：以硬連結建立最終路徑（目標已存在時失敗），再刪除暫存檔。
 * 硬連結因 EEXIST 以外的原因建立不成（例如檔案系統不支援硬連結、沒有權限）時，以
 * `COPYFILE_EXCL` 複製到最終路徑（目標已存在時失敗），再刪除暫存檔。目標位置已有檔案、目錄或連結時
 * 兩種方式都以 output-exists 結束，不動那個項目。複製的其他失敗（例如目標位置沒有東西時的權限錯誤）
 * 原樣交出。
 *
 * @returns 放好的檔案與它的識別，供撤回時確認路徑上仍是同一個檔案。
 * @throws InitialCheckpointProofCliError 目標已存在（output-exists）。
 */
async function placeFile(
  temporary: string,
  path: string,
  place: { readonly link: LinkFile; readonly copyFile: CopyFile },
): Promise<PlacedFile> {
  // 硬連結與暫存檔是同一個檔案，放置前先記下暫存檔的識別。
  const own = await stat(temporary, { bigint: true });
  try {
    await place.link(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw outputExistsError(path, error);
    try {
      await place.copyFile(temporary, path, constants.COPYFILE_EXCL);
    } catch (copyError) {
      const code = (copyError as NodeJS.ErrnoException).code ?? '';
      if (code === 'EEXIST' || (COPY_TARGET_OCCUPIED.has(code) && (await occupied(path))))
        throw outputExistsError(path, copyError);
      throw copyError;
    }
    const copied = await stat(path, { bigint: true });
    await removeOwnFile(temporary);
    return { path, dev: copied.dev, ino: copied.ino };
  }
  await removeOwnFile(temporary);
  return { path, dev: own.dev, ino: own.ino };
}

/** 撤回放好的輸出檔：路徑上仍是放置時的那個檔案（dev 與 ino 相同）才刪除。 */
async function withdrawPlacedFile(placed: PlacedFile): Promise<void> {
  const current = await stat(placed.path, { bigint: true }).catch(() => null);
  if (current !== null && current.dev === placed.dev && current.ino === placed.ino)
    await removeOwnFile(placed.path);
}

/**
 * 寫出由資料目錄產生的模式的輸出檔：每個檔案先以 `wx` 寫成同目錄的暫存檔，全部寫好之後再逐一放到
 * 最終路徑（{@link placeFile}）。任何一步失敗時刪除本次建立的暫存檔，撤回已放好的輸出檔
 * （{@link withdrawPlacedFile}），再交出錯誤，所以失敗時不留下任何輸出檔；既有檔案一律不覆寫、
 * 不刪除。
 *
 * @param files 依序放置的最終路徑與內容。
 * @param place 建立硬連結與複製檔案的函式。
 * @throws InitialCheckpointProofCliError 某個最終路徑已存在（output-exists）；寫檔失敗等其他錯誤原樣交出。
 */
async function publishOutputs(
  files: readonly { readonly path: string; readonly text: string }[],
  place: { readonly link: LinkFile; readonly copyFile: CopyFile },
): Promise<void> {
  const temporaries: string[] = [];
  const placed: PlacedFile[] = [];
  try {
    for (const { path, text } of files) {
      // 寫到一半失敗時暫存檔同樣要刪，所以寫之前先記下；`wx` 遇到同名既有檔案時不算本次建立。
      const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
      temporaries.push(temporary);
      try {
        await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') temporaries.pop();
        throw error;
      }
    }
    for (const [index, { path }] of files.entries())
      placed.push(await placeFile(temporaries[index]!, path, place));
  } catch (error) {
    for (const temporary of temporaries) await removeOwnFile(temporary);
    for (const file of placed) await withdrawPlacedFile(file);
    throw error;
  }
}

/** 推算失敗的代碼對應的結束碼。 */
function exitCodeOfBuildFailure(error: InitialCheckpointProofBuildError): number {
  if (error.code === 'blocks-missing') return REBIRTH_PROOF_EXIT.blocksMissing;
  if (error.code === 'verification-failed') return REBIRTH_PROOF_EXIT.verificationFailed;
  if (error.code === 'signatures-missing') return REBIRTH_PROOF_EXIT.signaturesMissing;
  return REBIRTH_PROOF_EXIT.rejected;
}

/**
 * 推算失敗的訊息：cause 是帶固定原因的錯誤（名單變更不合規則、簽章被拒或來源鏈驗不過）時附上原因。
 */
function buildFailureMessage(error: InitialCheckpointProofBuildError): string {
  const { cause } = error;
  const reason =
    cause instanceof InitialCheckpointProofRejectedError
      ? cause.reason
      : cause instanceof RebirthSigningFileError
        ? cause.code
        : null;
  return reason === null ? error.message : `${error.message} (${reason})`;
}

/** 讀取器、輸入檔與推算的錯誤以命令列的固定代碼丟出；其餘錯誤原樣交出。 */
function cliErrorOf(error: unknown): unknown {
  if (error instanceof RebirthMembershipInputError)
    return new InitialCheckpointProofCliError(error.code, REBIRTH_PROOF_EXIT.usage, error.message, {
      cause: error,
    });
  if (error instanceof InitialCheckpointProofSourceError)
    return new InitialCheckpointProofCliError(
      error.code,
      REBIRTH_PROOF_EXIT.source,
      error.message,
      {
        cause: error,
      },
    );
  if (error instanceof InitialCheckpointProofBuildError)
    return new InitialCheckpointProofCliError(
      error.code,
      exitCodeOfBuildFailure(error),
      buildFailureMessage(error),
      {
        cause: error,
      },
    );
  return error;
}

/**
 * 讀來源鏈的設定：帳本位址與它的信任根（治理簽署者在設定裡可含重複、可不排序；這裡去除重複並字串
 * 升冪），以及設定的服務資料目錄（`resolve` 後的路徑）。
 */
function loadSourceConfig(env: NodeJS.ProcessEnv): {
  readonly ledgerAddress: string;
  readonly trustRoot: LedgerTrustRoot;
  readonly dataDir: string;
} {
  try {
    const config = loadConfig(env, env['CONFIG_PATH'] ?? 'config/config.yaml');
    const trustRoot = ledgerTrustRootOfSettings(config);
    assertLedgerAddressMatchesTrustRoot(config.ledgerDbAddress, trustRoot);
    return {
      ledgerAddress: config.ledgerDbAddress,
      trustRoot: { ...trustRoot, governanceSigners: [...trustRoot.governanceSigners].sort() },
      dataDir: resolve(config.dataDir),
    };
  } catch (error) {
    throw new InitialCheckpointProofCliError(
      'config-invalid',
      REBIRTH_PROOF_EXIT.config,
      `source chain config is invalid: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** 由資料目錄產生的模式。 */
async function runFromDataDir(
  argv: readonly string[],
  io: InitialCheckpointProofBundleCliIo,
): Promise<void> {
  const realpath = io.realpath ?? realpathSync.native;
  const args = parseDataDirArgs(argv, realpath);
  const config = loadSourceConfig(io.env ?? process.env);
  const sourceDataDir = resolve(args.sourceDataDir);
  // 兩邊都解開連結並取得實際大小寫後比較；任一邊不存在或讀不到權限時比較 resolve 的結果。
  if (canonicalPath(sourceDataDir, realpath) === canonicalPath(config.dataDir, realpath))
    throw new InitialCheckpointProofCliError(
      'source-is-service-data-dir',
      REBIRTH_PROOF_EXIT.usage,
      'the source data directory is the configured service data directory; stop the service, copy the directory, and point --source-data-dir at the copy',
    );
  const resolved = (path: string | null): string | null => (path === null ? null : resolve(path));
  const { outputs } = args;
  const [firstOut, secondOut] =
    outputs.kind === 'bundle'
      ? [resolved(outputs.bundle), resolved(outputs.descriptor)]
      : [resolved(outputs.withdrawal), resolved(outputs.membership)];
  // 推算之前先查一次；放置時再以不覆寫的方式確認。
  for (const path of [firstOut, secondOut])
    if (path !== null && (await exists(path))) throw outputExistsError(path);

  const chainId = chainIdFromLedgerAddress(config.ledgerAddress);
  const options = io.sourceTimeoutMs === undefined ? {} : { timeoutMs: io.sourceTimeoutMs };
  const opened: OpenedInitialCheckpointProofSource[] = [];
  let built: BuiltInitialCheckpointProof | null = null;
  let plan: RebirthMembershipPlan | null = null;
  let unusedConflict: CheckpointConflictEvidence | null = null;
  try {
    // 決定檔與簽章檔在開啟來源目錄之前讀入。
    const file =
      args.membership === null ? null : await readRebirthMembershipFile(resolve(args.membership));
    const signatures =
      file === null
        ? []
        : await readRebirthSignatureFiles(
            args.signatures.map((path) => resolve(path)),
            file.mode,
          );
    try {
      opened.push(await openPinningDataDirSource(sourceDataDir, chainId, options));
      for (const extra of args.extraSources)
        opened.push(await openExtraInitialCheckpointProofSource(resolve(extra), chainId, options));
      const input = {
        sourceLedgerAddress: config.ledgerAddress,
        sourceGenesisSigners: config.trustRoot.governanceSigners as readonly PeerId[],
        sourceNetworkLabel: config.trustRoot.networkLabel,
        sourceChainGeneration: config.trustRoot.chainGeneration,
        sourceRebirthCommitment: config.trustRoot.rebirthCommitment,
        checkpointCid: args.cut as CID,
        sourceMinimumCheckpointTimestamp: args.minimumTimestamp,
        source: combineInitialCheckpointProofSources(opened.map(({ source }) => source)),
      };
      const readers = opened.flatMap(({ conflicts }) => conflicts ?? []);
      if (file === null) {
        built = await buildInitialCheckpointProof(input);
        for (const reader of readers) unusedConflict ??= await reader.readConflict();
      } else {
        const membership = rebirthMembershipDecisionOf(
          file,
          await collectRebirthConflictMaterial(readers, file.conflicts),
          signatures,
        );
        if (outputs.kind === 'bundle')
          built = await buildInitialCheckpointProof({ ...input, membership });
        else plan = await planInitialCheckpointProofMembership({ ...input, membership });
      }
    } finally {
      for (const source of opened.reverse()) await source.close();
    }
  } catch (error) {
    if (error instanceof InitialCheckpointProofBuildError) {
      for (const { kind, cid } of error.missing) io.stderr?.(`missing ${kind} ${cid}`);
      for (const line of describePendingSignatures(error.plan)) io.stderr?.(line);
    }
    throw cliErrorOf(error);
  }

  const place = { link: io.link ?? link, copyFile: io.copyFile ?? copyFile };
  const jsonFile = (path: string | null, value: unknown): { path: string; text: string }[] =>
    path === null ? [] : [{ path, text: `${JSON.stringify(value, null, 2)}\n` }];
  if (plan !== null) {
    for (const line of describeRebirthPlan(plan)) io.stdout(line);
    if (secondOut !== null && plan.membershipRequest === null)
      throw new InitialCheckpointProofCliError(
        'membership-invalid',
        REBIRTH_PROOF_EXIT.rejected,
        plan.rejection === null
          ? 'a release-decided membership has no membership request'
          : `the membership does not satisfy the rules (${plan.rejection.reason})`,
      );
    await publishOutputs(
      [
        ...jsonFile(firstOut, plan.withdrawalRequest),
        ...jsonFile(secondOut, plan.membershipRequest),
      ],
      place,
    );
    if (firstOut !== null) io.stdout(`Withdrawal request: ${firstOut}`);
    if (secondOut !== null) io.stdout(`Membership request: ${secondOut}`);
    for (const line of describePendingSignatures(plan)) io.stdout(line);
    return;
  }

  const { proof, bundle } = built!;
  await publishOutputs(
    [{ path: firstOut!, text: serializeBundle(bundle, io) }, ...jsonFile(secondOut, proof)],
    place,
  );
  if (unusedConflict !== null)
    io.stderr?.(
      `the checkpoint store records conflicting checkpoints after ${unusedConflict.previousCheckpointCid ?? 'genesis'}: ${unusedConflict.candidateCids.join(', ')}; the proof carries the governance signers of the cut unchanged, pass --membership to change them`,
    );
  io.stdout(
    `Source ledger: ${proof.sourceLedgerAddress} (chain generation ${proof.sourceChainGeneration}, ${proof.sourceGenesisSigners.length} genesis signers)`,
  );
  io.stdout(
    `Checkpoint chain: ${proof.hops.length} hops, cut ${proof.checkpointCid} at ${proof.sourceCheckpointTimestamp}`,
  );
  io.stdout(`Membership: ${proof.membership.mode}`);
  io.stdout(
    `Target governance signers: ${proof.targetGovernanceSigners.join(',')} (chain generation ${proof.targetChainGeneration})`,
  );
  io.stdout(
    `Initial checkpoint proof bundle created and verified: ${proof.commitment} (${bundle.blocks.length} blocks)`,
  );
  if (secondOut !== null) io.stdout(`Descriptor: ${secondOut}`);
}

/**
 * 執行命令列。
 *
 * @param rawArgv 命令列參數（不含直譯器與腳本路徑）；開頭的 `--` 略過。
 * @param io 輸出與替換點。
 * @throws 前兩種模式：參數不合法、檔案讀不到或超過長度上限、內容不是 JSON、驗證不過、產生的 bundle
 *   寫成文字時超過長度上限，或輸出檔已存在時。由資料目錄產生的模式：
 *   {@link InitialCheckpointProofCliError}（參數、設定、來源目錄、推算與輸出檔已存在），以及寫檔失敗
 *   等其他錯誤。
 */
export async function runInitialCheckpointProofBundleCli(
  rawArgv: readonly string[],
  io: InitialCheckpointProofBundleCliIo,
): Promise<void> {
  const argv = rawArgv[0] === '--' ? rawArgv.slice(1) : rawArgv;
  if (argv.length === 2 && argv[0] === '--verify') {
    const verified = await parseInitialCheckpointProofBundle(
      JSON.parse(await readInitialCheckpointBundleText(argv[1]!, io.read)),
    );
    io.stdout(
      `Initial checkpoint proof bundle verified: ${verified.proof.commitment} (${verified.blocks.size} blocks)`,
    );
    return;
  }
  if (argv.includes('--source-data-dir')) return runFromDataDir(argv, io);
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const argument = argv[index + 1];
    if (
      name === undefined ||
      !['--proof', '--blocks-dir', '--output'].includes(name) ||
      argument === undefined ||
      args.has(name)
    )
      throw usageError();
    args.set(name, argument);
  }
  const proofPath = args.get('--proof');
  const blocksDir = args.get('--blocks-dir');
  const outputPath = args.get('--output');
  if (proofPath === undefined || blocksDir === undefined || outputPath === undefined)
    throw usageError();
  const proof = JSON.parse(await readFile(resolve(proofPath), 'utf8'));
  const bundle = await createInitialCheckpointProofBundle(proof, {
    get: async (cid) => {
      try {
        return await readFile(join(resolve(blocksDir), `${cid}.block`));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
  });
  const text = serializeBundle(bundle, io);
  await writeFile(resolve(outputPath), text, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o644,
  });
  io.stdout(
    `Initial checkpoint proof bundle created and verified: ${bundle.proof.commitment} (${bundle.blocks.length} blocks)`,
  );
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  runInitialCheckpointProofBundleCli(process.argv.slice(2), {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  }).catch((error) => {
    const code = error instanceof InitialCheckpointProofCliError ? `${error.code}: ` : '';
    console.error(
      `initial-checkpoint-proof-bundle: ${code}${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = exitCodeOf(error);
  });
}
