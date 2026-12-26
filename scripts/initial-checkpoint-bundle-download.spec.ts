import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  downloadBounded,
  runInitialCheckpointBundleDownload,
  type DownloadFetch,
} from './initial-checkpoint-bundle-download';
import { createTestScratchDir } from './test-scratch.test-support';

// 只有 rename 換成可替換的包裝；沒有替換時照原樣執行。
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, rename: vi.fn(original.rename) };
});

const scratchDirs: string[] = [];
afterEach(() => {
  while (scratchDirs.length > 0)
    rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

const CONTENT = new TextEncoder().encode('{"bundle":true}');
const settingsOf = (dir: string): Record<string, string> => ({
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: 'https://example.org/bundle.json',
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256: createHash('sha256').update(CONTENT).digest('hex'),
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: String(CONTENT.byteLength),
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: join(dir, 'bundle', 'initial-checkpoint-bundle.json'),
});

async function download(
  overrides: Record<string, string> = {},
  fetchFn: DownloadFetch = async () => new Response(CONTENT),
) {
  const dir = createTestScratchDir('o4wd-bundle-download');
  scratchDirs.push(dir);
  const env = { ...settingsOf(dir), ...overrides };
  const stdout: string[] = [];
  const stderr: string[] = [];
  const requested: string[] = [];
  const code = await runInitialCheckpointBundleDownload({
    env,
    fetch: (url, init) => {
      requested.push(url);
      return fetchFn(url, init);
    },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { dir, code, stdout, stderr, requested, target: join(dir, 'bundle') };
}

describe('initial checkpoint bundle 的一次性下載', () => {
  it('內容與 SHA-256、大小相符：寫到輸出路徑，以 0 結束，目錄內沒有其他檔案', async () => {
    const result = await download();
    expect(result.stderr).toEqual([]);
    expect(result.code).toBe(0);
    expect(readdirSync(result.target)).toEqual(['initial-checkpoint-bundle.json']);
    expect(
      new Uint8Array(readFileSync(join(result.target, 'initial-checkpoint-bundle.json'))),
    ).toEqual(CONTENT);
  });

  it('網址、SHA-256 與大小都沒有值：不連線，以 0 結束', async () => {
    const result = await download({
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: '',
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256: '',
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: ' ',
    });
    expect(result.code).toBe(0);
    expect(result.requested).toEqual([]);
    expect(existsSync(result.target)).toBe(false);
  });

  it.each<[string, DownloadFetch]>([
    ['同樣大小而內容不同', async () => new Response(new TextEncoder().encode('{"bundle":null}'))],
    ['內容較短', async () => new Response(CONTENT.slice(1))],
    ['內容較長', async () => new Response(new Uint8Array([...CONTENT, 10]))],
  ])('%s：以 digest-mismatch 結束（結束碼 1），不寫檔', async (_title, fetchFn) => {
    const result = await download({}, fetchFn);
    expect(result.code).toBe(1);
    expect(result.stderr[0]).toContain('initial-checkpoint-bundle-digest-mismatch');
    expect(existsSync(result.target)).toBe(false);
  });

  it('大小與公布的不同而 SHA-256 相符：以 digest-mismatch 結束', async () => {
    const result = await download({
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: String(CONTENT.byteLength + 1),
    });
    expect(result.code).toBe(1);
    expect(result.stderr[0]).toContain('initial-checkpoint-bundle-digest-mismatch');
  });

  it.each<[string, DownloadFetch]>([
    ['狀態不是 200', async () => new Response('missing', { status: 404 })],
    ['沒有本體', async () => new Response(null)],
    ['連不上', async () => Promise.reject(new TypeError('fetch failed'))],
  ])('%s：以 download-failed 結束（結束碼 1），不寫檔', async (_title, fetchFn) => {
    const result = await download({}, fetchFn);
    expect(result.code).toBe(1);
    expect(result.stderr[0]).toContain('initial-checkpoint-bundle-download-failed');
    expect(existsSync(result.target)).toBe(false);
  });

  it.each([
    ['URL', ''],
    ['URL', 'http://example.org/bundle.json'],
    ['URL', 'not a url'],
    ['SHA256', ''],
    ['SHA256', 'A'.repeat(64)],
    ['BYTES', ''],
    ['BYTES', '0'],
    ['BYTES', '1e3'],
    ['BYTES', '9'.repeat(20)],
    ['PATH', ''],
  ])('%s 是 %j：以設定不合法結束（結束碼 2），不連線', async (name, value) => {
    const result = await download({ [`LEDGER_INITIAL_CHECKPOINT_BUNDLE_${name}`]: value });
    expect(result.code).toBe(2);
    expect(result.stderr[0]).toContain('initial-checkpoint-bundle-settings-invalid');
    expect(result.requested).toEqual([]);
  });

  it('下載的請求帶逾時用的 AbortSignal 與指定的標頭', async () => {
    const inits: RequestInit[] = [];
    await downloadBounded(
      'https://example.org/a',
      CONTENT.byteLength,
      async (_url, init) => {
        inits.push(init);
        return new Response(CONTENT);
      },
      { accept: 'text/plain' },
    );
    expect(inits).toHaveLength(1);
    expect(inits[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(inits[0]!.headers).toEqual({ accept: 'text/plain' });
  });

  /** 執行一次下載，輸出到 dir 內既有的位置。 */
  async function downloadInto(dir: string) {
    const stderr: string[] = [];
    const code = await runInitialCheckpointBundleDownload({
      env: settingsOf(dir),
      fetch: async () => new Response(CONTENT),
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
    });
    return { code, stderr };
  }
  const scratch = (): { dir: string; target: string } => {
    const dir = createTestScratchDir('o4wd-bundle-download');
    scratchDirs.push(dir);
    return { dir, target: join(dir, 'bundle', 'initial-checkpoint-bundle.json') };
  };

  it('輸出路徑是既有的非空目錄：以 1 結束，目錄內容不變，同目錄沒有暫存檔', async () => {
    const { dir, target } = scratch();
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'kept.txt'), 'kept');
    const result = await downloadInto(dir);
    expect(result.code).toBe(1);
    expect(result.stderr).toHaveLength(1);
    expect(readdirSync(join(dir, 'bundle'))).toEqual(['initial-checkpoint-bundle.json']);
    expect(readdirSync(target)).toEqual(['kept.txt']);
  });

  it('輸出路徑已有舊內容：完整內容先寫到同目錄的暫存檔，再以 rename 取代；rename 失敗時舊內容不變', async () => {
    const { dir, target } = scratch();
    mkdirSync(join(dir, 'bundle'));
    writeFileSync(target, 'old');
    const seen: { from: string; to: string; staged: Uint8Array; current: string }[] = [];
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      seen.push({
        from: String(from),
        to: String(to),
        staged: new Uint8Array(readFileSync(from as string)),
        current: readFileSync(target, 'utf8'),
      });
      throw new Error('rename failed');
    });
    const failed = await downloadInto(dir);
    expect(failed).toEqual({ code: 1, stderr: ['rename failed'] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ to: target, staged: CONTENT, current: 'old' });
    expect(dirname(seen[0]!.from)).toBe(dirname(target));
    expect(readFileSync(target, 'utf8')).toBe('old');
    expect(readdirSync(join(dir, 'bundle'))).toEqual(['initial-checkpoint-bundle.json']);

    expect((await downloadInto(dir)).code).toBe(0);
    expect(new Uint8Array(readFileSync(target))).toEqual(CONTENT);
  });

  it('讀到的位元組數超過上限時停止讀取並交回 null；等於上限時交回內容', async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = async (): Promise<Response> =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => {
            pulls += 1;
            if (pulls > 20) controller.close();
            else controller.enqueue(CONTENT);
          },
          cancel: () => {
            cancelled = true;
          },
        }),
      );
    const limit = CONTENT.byteLength;
    expect(await downloadBounded('https://example.org/a', limit, stream)).toBeNull();
    expect(cancelled).toBe(true);
    expect(
      await downloadBounded('https://example.org/a', limit, async () => new Response(CONTENT)),
    ).toEqual(CONTENT);
  });
});
