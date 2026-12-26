/**
 * 部署範本的一次性下載：主服務啟動之前，依 SHA-256 與大小取回來源檢查點證明的 bundle 檔。
 *
 * 讀四個環境變數：`LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL`（https 網址）、
 * `LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256`（64 個小寫十六進位字元）、
 * `LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES`（位元組數）與輸出路徑
 * `LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH`。前三項都沒有值時不下載，以 0 結束（世代 1 的部署沒有
 * bundle）；只設定一部分時以用法錯誤結束。內容與 SHA-256、大小都相符才寫到輸出路徑；服務啟動時再以
 * commitment 驗整份內容。
 *
 * 結束碼：0 完成或不需要下載，1 下載失敗或內容不符，2 設定不合法。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 內容與公布的 SHA-256 或大小不符的固定代碼。 */
export const DOWNLOAD_DIGEST_MISMATCH = 'initial-checkpoint-bundle-digest-mismatch';
/** 取不到內容的固定代碼。 */
export const DOWNLOAD_FAILED = 'initial-checkpoint-bundle-download-failed';
/** 設定不合法的固定代碼。 */
export const DOWNLOAD_SETTINGS_INVALID = 'initial-checkpoint-bundle-settings-invalid';

/** 整份下載的時限（毫秒）。 */
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/** 下載失敗；code 為固定代碼。 */
export class DownloadError extends Error {
  constructor(
    readonly code: typeof DOWNLOAD_DIGEST_MISMATCH | typeof DOWNLOAD_FAILED,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${detail}`, options);
    this.name = 'DownloadError';
  }
}

/** 公布的內容指紋。 */
export interface ContentFingerprint {
  readonly sha256: string;
  readonly byteLength: number;
}

/** 下載使用的 fetch。 */
export type DownloadFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * 下載一份內容，讀到的位元組數超過 maxBytes 時中止。
 *
 * @param url https 網址。
 * @param maxBytes 位元組數上限。
 * @param fetchFn 下載使用的 fetch。
 * @param headers 請求標頭。
 * @returns 內容；超過上限時為 null。
 * @throws DownloadError 連不上、狀態不是 200，或中途斷線時。
 */
export async function downloadBounded(
  url: string,
  maxBytes: number,
  fetchFn: DownloadFetch,
  headers: Record<string, string> = {},
): Promise<Uint8Array | null> {
  try {
    const response = await fetchFn(url, {
      headers,
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    if (response.body === null) throw new Error('empty response');
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new Uint8Array(Buffer.concat(chunks));
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch (cause) {
    throw new DownloadError(DOWNLOAD_FAILED, `${url} could not be downloaded`, { cause });
  }
}

/**
 * 下載一份內容並核對它的大小與 SHA-256。
 *
 * @param url https 網址。
 * @param expected 公布的指紋。
 * @param fetchFn 下載使用的 fetch。
 * @returns 與指紋相符的內容。
 * @throws DownloadError 取不到內容，或內容與指紋不符時。
 */
export async function downloadVerified(
  url: string,
  expected: ContentFingerprint,
  fetchFn: DownloadFetch,
): Promise<Uint8Array> {
  const bytes = await downloadBounded(url, expected.byteLength, fetchFn);
  if (
    bytes === null ||
    bytes.byteLength !== expected.byteLength ||
    createHash('sha256').update(bytes).digest('hex') !== expected.sha256
  )
    throw new DownloadError(
      DOWNLOAD_DIGEST_MISMATCH,
      `${url} does not match the published SHA-256 and size`,
    );
  return bytes;
}

/** 指令的輸入輸出。 */
export interface BundleDownloadIo {
  readonly env: NodeJS.ProcessEnv;
  readonly fetch: DownloadFetch;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

/**
 * 執行一次性下載。
 *
 * @param io 環境變數、fetch 與輸出。
 * @returns 結束碼：0 完成或不需要下載，1 下載失敗或內容不符，2 設定不合法。
 */
export async function runInitialCheckpointBundleDownload(io: BundleDownloadIo): Promise<number> {
  const read = (name: string): string =>
    (io.env[`LEDGER_INITIAL_CHECKPOINT_BUNDLE_${name}`] ?? '').trim();
  const url = read('URL');
  const sha256 = read('SHA256');
  const byteLength = read('BYTES');
  const path = read('PATH');
  if (url === '' && sha256 === '' && byteLength === '') {
    io.stdout('no initial checkpoint bundle is configured; nothing to download');
    return 0;
  }
  if (
    !URL.canParse(url) ||
    new URL(url).protocol !== 'https:' ||
    !/^[0-9a-f]{64}$/u.test(sha256) ||
    !/^[1-9]\d*$/u.test(byteLength) ||
    !Number.isSafeInteger(Number(byteLength)) ||
    path === ''
  ) {
    io.stderr(
      `${DOWNLOAD_SETTINGS_INVALID}: LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL (https), _SHA256, _BYTES and _PATH must all be set`,
    );
    return 2;
  }
  const target = resolve(path);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const bytes = await downloadVerified(url, { sha256, byteLength: Number(byteLength) }, io.fetch);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o644 });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
  io.stdout(`initial checkpoint bundle downloaded and matched: ${target} (${byteLength} bytes)`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  void runInitialCheckpointBundleDownload({
    env: process.env,
    fetch,
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  }).then((code) => {
    process.exitCode = code;
  });
