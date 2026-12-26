/**
 * `pnpm ledger:address`：由信任根（治理簽署者、網路標籤、世代、來源檢查點證明的 commitment）算出帳本
 * 位址，供填入 LEDGER_DB_ADDRESS。四個值取自參數（--governance-signers、--network-label、
 * --chain-generation、--rebirth-commitment），沒有給的參數退回對應設定的環境變數
 * （GOVERNANCE_SIGNERS、LEDGER_NETWORK_LABEL、LEDGER_CHAIN_GENERATION、
 * LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT）。世代 1 的帳本沒有 commitment，空值視為沒有。
 *
 * 成功時 stdout 只有位址一行、結束碼 0。參數不合法時在 stderr 回報 argument-invalid；缺網路標籤或
 * 世代、世代大於 1 而缺 commitment，或信任根不合格式而算不出位址時在 stderr 回報
 * ledger-address-uncomputable；兩者都不印位址並以非零結束。簽署者的順序與重複不影響位址；本指令不檢查
 * 簽署者集合是否完整，名單是空的也照樣算出並印出位址。
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ledgerManifestBlocks } from '../core';

/** 參數不合法的固定代碼。 */
export const ARGUMENT_INVALID = 'argument-invalid';
/** 算不出位址的固定代碼。 */
export const LEDGER_ADDRESS_UNCOMPUTABLE = 'ledger-address-uncomputable';

const FLAGS = [
  '--governance-signers',
  '--network-label',
  '--chain-generation',
  '--rebirth-commitment',
] as const;
type Flag = (typeof FLAGS)[number];

/** 指令的輸入輸出。 */
export interface PrintLedgerAddressIo {
  readonly env: NodeJS.ProcessEnv;
  readonly argv: readonly string[];
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

function parseArgs(argv: readonly string[]): Map<Flag, string> | null {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  const values = new Map<Flag, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index] as Flag;
    const value = args[index + 1];
    if (!FLAGS.includes(name) || value === undefined || values.has(name)) return null;
    values.set(name, value);
  }
  return values;
}

/**
 * 執行印位址指令。
 *
 * @param io 環境變數、參數與輸出。
 * @returns 結束碼：0 成功，1 算不出位址，2 參數不合法。
 */
export function runPrintLedgerAddress(io: PrintLedgerAddressIo): number {
  const args = parseArgs(io.argv);
  if (args === null) {
    io.stderr(
      `${ARGUMENT_INVALID}: usage: --governance-signers <a,b,...> --network-label <label> --chain-generation <n> --rebirth-commitment <64 lowercase hex>`,
    );
    return 2;
  }
  const signersValue = args.get('--governance-signers') ?? io.env['GOVERNANCE_SIGNERS'];
  const networkLabel = (args.get('--network-label') ?? io.env['LEDGER_NETWORK_LABEL'])?.trim();
  const generationValue = (
    args.get('--chain-generation') ?? io.env['LEDGER_CHAIN_GENERATION']
  )?.trim();
  const commitmentValue = (
    args.get('--rebirth-commitment') ?? io.env['LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT']
  )?.trim();
  const rebirthCommitment =
    commitmentValue === undefined || commitmentValue === '' ? null : commitmentValue;
  const chainGeneration = /^[1-9]\d*$/u.test(generationValue ?? '')
    ? Number(generationValue)
    : Number.NaN;
  const missing = [
    networkLabel === undefined || networkLabel === '' ? 'LEDGER_NETWORK_LABEL' : null,
    generationValue === undefined || generationValue === '' ? 'LEDGER_CHAIN_GENERATION' : null,
    chainGeneration > 1 && rebirthCommitment === null
      ? 'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT'
      : null,
  ].filter((name) => name !== null);
  if (missing.length > 0) {
    io.stderr(`${LEDGER_ADDRESS_UNCOMPUTABLE}: missing ${missing.join(', ')}`);
    return 1;
  }
  const governanceSigners = (signersValue ?? '')
    .split(',')
    .map((signer) => signer.trim())
    .filter((signer) => signer !== '');
  try {
    io.stdout(
      ledgerManifestBlocks({
        governanceSigners,
        networkLabel: networkLabel!,
        chainGeneration,
        rebirthCommitment,
      }).address,
    );
    return 0;
  } catch (error) {
    io.stderr(
      `${LEDGER_ADDRESS_UNCOMPUTABLE}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  process.exitCode = runPrintLedgerAddress({
    env: process.env,
    argv: process.argv.slice(2),
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  });
}
