/**
 * 子目錄存在判定遇到「路徑的上層本身是檔案」的情形。各平台對這種路徑回報的錯誤碼不同（Linux 為
 * ENOTDIR），這裡以替身讓讀取路徑狀態回報指定的錯誤碼，在任何平台上都驗得到同一個分支。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { directoryExists } from './directory-exists';

const { statFailure } = vi.hoisted(() => ({
  statFailure: { current: undefined as NodeJS.ErrnoException | undefined },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) =>
      statFailure.current === undefined
        ? actual.stat(...args)
        : Promise.reject(statFailure.current),
  };
});

afterEach(() => {
  statFailure.current = undefined;
});

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: stat failed`), { code });
}

describe('directoryExists：讀取路徑狀態回報的錯誤碼', () => {
  it('ENOTDIR（上層是檔案）時原樣拋出，不當成路徑不存在', async () => {
    const failure = errnoError('ENOTDIR');
    statFailure.current = failure;
    await expect(directoryExists('/data/checkpoints/chain')).rejects.toBe(failure);
  });

  it('ENOENT 時回 false', async () => {
    statFailure.current = errnoError('ENOENT');
    await expect(directoryExists('/data/checkpoints/chain')).resolves.toBe(false);
  });
});
