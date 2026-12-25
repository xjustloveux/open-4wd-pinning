/**
 * `pnpm ledger:resync -- --confirm "resync <chainId>"`：清空資料目錄內的本機帳本資料；下一次啟動
 * 服務時向對等節點查詢，以簽章鏈由最新檢查點重新啟動。服務回報 ledger-resync-required 而停止，或
 * 要放棄本機帳本資料重新跟上網路時使用。
 *
 * 讀取與服務相同的設定（環境變數與 CONFIG_PATH 指向的 yaml）取得資料目錄、帳本位址與信任根。
 * 這是破壞性操作：沒有 --confirm 或內容不是逐字的 `resync <chainId>` 時只印出將清除的範圍與
 * 需要的確認字串，不動任何資料。服務必須先停止。資料目錄不存在時以設定不合法結束，不建立目錄。
 *
 * 只清設定的這條帳本的檢查點庫。資料目錄留有其他帳本的檢查點庫時（同一個資料目錄先前跟過另一條
 * 帳本），指令列出它們的路徑，不清除；`checkpoints` 列不出內容時說明原因，其餘照常執行。
 */
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config/load';
import { chainIdFromLedgerAddress, LedgerLocalResetError } from '../core';
import {
  assertLedgerAddressMatchesTrustRoot,
  checkpointStorageDirectory,
  describeTrustRootConfigError,
  LedgerTrustRootConfigError,
  isLevelLockedError,
  ledgerTrustRootOfSettings,
  otherLedgerCheckpointDirectories,
  readLocalLedgerSnapshot,
  resetNodeLedgerData,
} from '../node';

/** 指令的結束碼。 */
export const RESYNC_EXIT = {
  success: 0,
  /** 清空途中失敗；「清空進行中」紀錄留著，重跑即可。 */
  failed: 1,
  /** 參數不合法，或缺少逐字確認。 */
  unconfirmed: 2,
  /** 設定不合法，或設定的資料目錄不存在。 */
  config: 3,
} as const;

/** 指令的輸入輸出。 */
export interface LedgerResyncIo {
  readonly env: NodeJS.ProcessEnv;
  readonly argv: readonly string[];
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 檢查點庫開不起來時給操作者的說明：區分鎖被另一個行程持有與其他原因。
 *
 * @param error 開啟檢查點庫時收到的錯誤。
 * @param directory 設定的帳本的檢查點庫目錄。
 * @returns 一句說明與可行的下一步；兩種情形都沒有清除任何資料。
 */
function describeStoreOpenFailure(error: unknown, directory: string): string {
  const reason = error instanceof Error ? error.message : String(error);
  return isLevelLockedError(error)
    ? `檢查點庫的鎖被另一個行程持有（服務仍在執行時會持有它）。先停止服務再執行；沒有清除任何資料：${reason}`
    : `原因不是被另一個行程持有，停止服務也無法排除：${reason}。本指令要先開啟設定的帳本的檢查點庫才能清空，無法代為處理開不起來的檢查點庫；沒有清除任何資料。下一步：確認服務已停止，檢查檢查點庫的目錄 ${directory} 與它所在的儲存空間（存取權限、剩餘空間、檔案系統是否回報錯誤），排除後重跑本指令`;
}

function parseConfirm(argv: readonly string[]): { ok: true; confirm?: string } | { ok: false } {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  if (args.length === 0) return { ok: true };
  if (args.length !== 2 || args[0] !== '--confirm') return { ok: false };
  return { ok: true, confirm: args[1]! };
}

/**
 * 執行重新同步指令。
 *
 * @param io 環境變數、參數與輸出。
 * @returns 結束碼，見 {@link RESYNC_EXIT}。
 */
export async function runLedgerResync(io: LedgerResyncIo): Promise<number> {
  const parsed = parseConfirm(io.argv);
  if (!parsed.ok) {
    io.stderr('usage: pnpm ledger:resync -- --confirm "resync <chainId>"');
    return RESYNC_EXIT.unconfirmed;
  }
  let dataDir: string;
  let ledgerAddress: string;
  try {
    const config = loadConfig(io.env, io.env['CONFIG_PATH'] ?? 'config/config.yaml');
    assertLedgerAddressMatchesTrustRoot(config.ledgerDbAddress, ledgerTrustRootOfSettings(config));
    dataDir = resolve(config.dataDir);
    ledgerAddress = config.ledgerDbAddress;
  } catch (error) {
    io.stderr(
      `設定不合法：${
        error instanceof LedgerTrustRootConfigError
          ? describeTrustRootConfigError(error)
          : describeError(error)
      }`,
    );
    return RESYNC_EXIT.config;
  }
  if (!(await isDirectory(dataDir))) {
    io.stderr(
      `設定不合法：資料目錄不存在（${dataDir}）。確認 DATA_DIR 或 yaml data_dir 指向服務的資料目錄；沒有清除任何資料`,
    );
    return RESYNC_EXIT.config;
  }
  const chainId = chainIdFromLedgerAddress(ledgerAddress);
  const expected = `resync ${chainId}`;
  const storeDirectory = checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId);

  let snapshot;
  try {
    snapshot = await readLocalLedgerSnapshot(dataDir, chainId);
  } catch (error) {
    io.stderr(`無法開啟資料目錄的檢查點庫；${describeStoreOpenFailure(error, storeDirectory)}`);
    return RESYNC_EXIT.failed;
  }
  io.stdout(`資料目錄：${dataDir}`);
  io.stdout(`帳本位址：${ledgerAddress}`);
  if (!snapshot.hasCheckpointStore) io.stdout('資料目錄沒有這條鏈的檢查點庫。');
  else if (!snapshot.readable) io.stdout('檢查點庫無法讀取；清空後由對等節點重新取得。');
  else io.stdout(`目前的最新檢查點：${snapshot.latestCheckpoint ?? '（尚無）'}`);
  if (snapshot.resetPending) io.stdout('先前的清空沒有完成；這次會從頭再清一遍。');
  io.stdout(
    '將清除：條目區塊、entry-integrity、檢查點庫（control、各代本體與憑證、衝突證據、同步中標記與起點紀錄）。',
  );
  io.stdout('不會動：內容區塊、datastore、Orbit keystore、固定 Orbit id、投票鎖定紀錄。');
  try {
    const others = await otherLedgerCheckpointDirectories(dataDir, chainId);
    if (others.length > 0) {
      io.stdout('資料目錄另有其他帳本的檢查點庫，本指令不清除：');
      for (const name of others) io.stdout(`  ${join(dataDir, 'checkpoints', name)}`);
    }
  } catch (error) {
    io.stdout(
      `列不出 ${join(dataDir, 'checkpoints')} 的內容（${describeError(error)}）；資料目錄若另有其他帳本的檢查點庫，本指令不清除，也沒有列出它們。`,
    );
  }

  if (parsed.confirm !== expected) {
    io.stderr(`沒有清除任何資料：需要逐字確認 --confirm "${expected}"`);
    return RESYNC_EXIT.unconfirmed;
  }

  try {
    const report = await resetNodeLedgerData(dataDir, chainId);
    io.stdout(
      `已清空本機帳本資料：條目 ${report.entries} 筆、檢查點庫 ${report.checkpointKeys} 個鍵；保留 ${report.preservedKeys} 個鍵${
        report.unknownKeys === 0 ? '' : `，另有 ${report.unknownKeys} 個不認得的鍵沒有動`
      }。重新啟動服務即以簽章鏈同步。`,
    );
    return RESYNC_EXIT.success;
  } catch (error) {
    if (error instanceof LedgerLocalResetError) {
      io.stderr(
        `清空在 ${error.stage} 階段失敗：${
          error.cause instanceof Error ? error.cause.message : String(error.cause)
        }。資料目錄留有清空進行中的紀錄，服務會拒絕開庫；排除原因後重跑本指令即可完成。`,
      );
      return RESYNC_EXIT.failed;
    }
    io.stderr(`無法清空；${describeStoreOpenFailure(error, storeDirectory)}`);
    return RESYNC_EXIT.failed;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  runLedgerResync({
    env: process.env,
    argv: process.argv.slice(2),
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`ledger-resync: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = RESYNC_EXIT.failed;
    },
  );
}
