/** 延後載入的程式模組：共用一次成功載入，失敗以固定錯誤鍵回報，下一次呼叫重新載入。 */

/** 延後載入的模組取得失敗時的錯誤訊息，同時是玩家文案的 i18n 鍵。 */
export const MODULE_LOAD_FAILED = 'errors.runtime.module-load-failed';

/** 延後載入的模組取得失敗的固定代碼：供只帶代碼的介面辨識，重新載入頁面後可以再試。 */
export const MODULE_LOAD_FAILURE_CODE = 'module-load-failed';

/** 延後載入的模組取得失敗；`cause` 保留載入器拋出的原因。 */
export class ModuleLoadError extends Error {
  /** 只顯示代碼的介面使用的固定代碼。 */
  readonly code = MODULE_LOAD_FAILURE_CODE;

  constructor(cause: unknown) {
    super(MODULE_LOAD_FAILED, { cause });
    this.name = 'ModuleLoadError';
  }
}

/**
 * 包裝一個動態載入函式：同時的呼叫共用同一次載入，成功結果留用；失敗時以 {@link ModuleLoadError}
 * 拒絕並清掉紀錄，下一次呼叫會再次執行 `load`。
 *
 * 瀏覽器會在同一份文件內記住失敗的模組網址，因此面向玩家的重試入口是重新載入頁面。
 */
export function lazyModule<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    if (pending !== null) return pending;
    const attempt = Promise.resolve()
      .then(load)
      .catch((cause: unknown) => {
        pending = null;
        throw cause instanceof ModuleLoadError ? cause : new ModuleLoadError(cause);
      });
    pending = attempt;
    return attempt;
  };
}
