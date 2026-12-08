/**
 * 資料目錄內子目錄是否存在的判定。只有路徑不存在時回 false；路徑存在但不是目錄、或讀取路徑狀態
 * 以其他原因失敗時拋錯，讓呼叫端把這種情形當成無法判定，而不是當成「還沒有這份資料」。
 */
import { stat } from 'node:fs/promises';

/**
 * 判斷路徑是否為既有目錄。
 *
 * @param path 要檢查的路徑。
 * @returns 路徑是目錄時為 true；路徑不存在時為 false。
 * @throws 路徑存在但不是目錄，或讀取路徑狀態以「不存在」以外的原因失敗時。
 */
export async function directoryExists(path: string): Promise<boolean> {
  let isDirectory: boolean;
  try {
    isDirectory = (await stat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
    throw error;
  }
  if (!isDirectory) throw new Error(`${path} 存在但不是目錄`);
  return true;
}
