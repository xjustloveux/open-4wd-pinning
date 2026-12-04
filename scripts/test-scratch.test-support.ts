/**
 * 測試用的暫存目錄：一律建在 repo 內的 `tmp/test-scratch/`（已列入 .gitignore），不寫系統暫存目錄，
 * 也不寫家目錄。目錄由呼叫端在測試結束時清除。僅供 *.spec.ts 與 *.test-support.ts 使用。
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scratchRoot = fileURLToPath(new URL('../tmp/test-scratch/', import.meta.url));

/**
 * 建立一個名稱不重複的暫存目錄。
 *
 * @param label 目錄名稱的前綴。
 * @returns 目錄的絕對路徑。
 */
export function createTestScratchDir(label: string): string {
  mkdirSync(scratchRoot, { recursive: true });
  return mkdtempSync(join(scratchRoot, `${label}-`));
}
