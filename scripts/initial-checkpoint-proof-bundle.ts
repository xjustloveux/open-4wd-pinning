/**
 * `pnpm ledger:rebirth-proof`：來源檢查點證明 bundle 的產生與離線驗證。bundle 的格式、解析、組裝與
 * 輸出由 vendored 模組提供；本檔只有命令列。
 *
 * - `--verify <bundle>`：讀入 bundle 並離線驗完整份內容，印出描述的 commitment 與區塊數。
 * - `--proof <json> --blocks-dir <dir> --output <bundle>`：由描述與區塊目錄（每塊一個
 *   `<CID>.block` 檔）收集驗證時讀到的區塊，寫出 bundle；輸出檔已存在時不覆寫。
 *
 * bundle 檔整份讀成一個字串：位元組數超過執行環境單一字串的長度上限時不讀檔，以一行訊息結束。
 * 產生時 bundle 也先組成一個字串：長度超過同一個上限時不寫出檔案，以一行訊息結束。
 * 任何失敗的結束碼都是 1。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createInitialCheckpointProofBundle,
  parseInitialCheckpointProofBundle,
  serializeInitialCheckpointProofBundle,
} from '../core';
import { readInitialCheckpointBundleText, type ReadInitialCheckpointBundleOptions } from '../node';

const USAGE = 'usage: --verify <bundle> OR --proof <json> --blocks-dir <dir> --output <bundle>';

/** 命令列的輸出與讀檔替換點。 */
export interface InitialCheckpointProofBundleCliIo {
  /** 輸出一行結果。 */
  readonly stdout: (line: string) => void;
  /** 讀 bundle 檔的替換點；省略時讀真實檔案。 */
  readonly read?: ReadInitialCheckpointBundleOptions;
  /** 把 bundle 寫成文字的替換點；省略時用 vendored 的輸出函式。 */
  readonly serialize?: typeof serializeInitialCheckpointProofBundle;
}

/** 產生的 bundle 寫成文字時超過執行環境單一字串的長度上限。 */
export const BUNDLE_OUTPUT_TOO_LARGE =
  'initial checkpoint proof bundle output exceeds the maximum string length of this runtime';

/**
 * 執行命令列。
 *
 * @param argv 命令列參數（不含直譯器與腳本路徑）。
 * @param io 輸出與讀檔替換點。
 * @throws 參數不合法、檔案讀不到或超過長度上限、內容不是 JSON、驗證不過、產生的 bundle 寫成文字時
 *   超過長度上限，或輸出檔已存在時。
 */
export async function runInitialCheckpointProofBundleCli(
  argv: readonly string[],
  io: InitialCheckpointProofBundleCliIo,
): Promise<void> {
  if (argv.length === 2 && argv[0] === '--verify') {
    const verified = await parseInitialCheckpointProofBundle(
      JSON.parse(await readInitialCheckpointBundleText(argv[1]!, io.read)),
    );
    io.stdout(
      `Initial checkpoint proof bundle verified: ${verified.proof.commitment} (${verified.blocks.size} blocks)`,
    );
    return;
  }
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
      throw new Error(USAGE);
    args.set(name, argument);
  }
  const proofPath = args.get('--proof');
  const blocksDir = args.get('--blocks-dir');
  const outputPath = args.get('--output');
  if (proofPath === undefined || blocksDir === undefined || outputPath === undefined)
    throw new Error(USAGE);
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
  let text: string;
  try {
    text = (io.serialize ?? serializeInitialCheckpointProofBundle)(bundle);
  } catch (cause) {
    // 執行環境組不出超過長度上限的字串時丟 RangeError；其餘失敗原樣交出。
    if (cause instanceof RangeError) throw new Error(BUNDLE_OUTPUT_TOO_LARGE, { cause });
    throw cause;
  }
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
  }).catch((error) => {
    console.error(
      `initial-checkpoint-proof-bundle: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
