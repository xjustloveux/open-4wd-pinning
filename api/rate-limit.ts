/**
 * token bucket 限流：純函式，每個限流對象的桶由呼叫端在外部 Map 保存與傳回。
 *
 * capacity 是瞬間突發的上限（例如使用者一次要 pin 好幾個 CID），耗盡後依 refillPerSec 線性補充。
 *
 * `checkRate` 不持有任何狀態；外部 Map 的條目由 `pruneRateWindows` 回收（閒置條目與硬上限逐出）。
 */

export interface TokenBucketConfig {
  /** 桶容量——允許的最大瞬間突發量（同時也是任何時刻 tokens 的上限）。 */
  readonly capacity: number;
  /** 每秒補充速率（tokens/sec）。 */
  readonly refillPerSec: number;
}

/** 記錄單一限流對象的剩餘權杖與最後補充時間。 */
export interface TokenBucketState {
  readonly tokens: number;
  readonly updatedAtMs: number;
}

/** 回傳限流裁定與呼叫端必須保存的更新狀態。 */
export interface RateResult {
  readonly allowed: boolean;
  readonly state: TokenBucketState;
}

/**
 * 判定這次請求是否放行，並回傳更新後的桶狀態（呼叫端負責存回外部 Map）。
 *
 * @param state 該來源目前的桶狀態；省略（首次見到這個來源）視為滿桶起算。
 * @param now 目前時間（ms epoch）——呼叫端注入，方便測試以固定值精確控制補充計算。
 * @param config 容量與補充速率。
 */
export function checkRate(
  state: TokenBucketState | undefined,
  now: number,
  config: TokenBucketConfig,
): RateResult {
  const previousTokens = state?.tokens ?? config.capacity;
  const previousAt = state?.updatedAtMs ?? now;
  // now 早於上次更新時，經過時間以 0 計，tokens 不倒扣。
  const elapsedSec = Math.max(0, (now - previousAt) / 1000);
  const refilled = Math.min(config.capacity, previousTokens + elapsedSec * config.refillPerSec);

  if (refilled < 1) {
    return { allowed: false, state: { tokens: refilled, updatedAtMs: now } };
  }
  return { allowed: true, state: { tokens: refilled - 1, updatedAtMs: now } };
}

/** `pruneRateWindows` 的條目數硬上限預設值。 */
const DEFAULT_MAX_RATE_WINDOW_ENTRIES = 10_000;

/**
 * 回收 `rateWindows` Map：清掉閒置夠久的條目，並在條目數超過硬上限時依 `updatedAtMs` 由舊到新逐出到
 * 上限為止。呼叫端（`api/server.ts`）在每次限流檢查、把這次請求的桶狀態存回 Map 之後呼叫。
 *
 * 閒置時限是 `capacity / refillPerSec` 秒，即空桶補滿所需的時間。閒置達到這段時間的桶補充後必為滿桶，
 * 與 `checkRate` 對沒有既存 state 的來源相同，清掉它不改變下一次的判定。`refillPerSec` 為 0 時閒置
 * 時限為無限大，條目只由硬上限逐出。
 *
 * @param rateWindows 限流對象對應的桶狀態；就地刪除條目。
 * @param now 目前時間（ms epoch）。
 * @param config 容量與補充速率。
 * @param maxEntries 硬上限；省略＝`DEFAULT_MAX_RATE_WINDOW_ENTRIES`。
 */
export function pruneRateWindows(
  rateWindows: Map<string, TokenBucketState>,
  now: number,
  config: TokenBucketConfig,
  maxEntries: number = DEFAULT_MAX_RATE_WINDOW_ENTRIES,
): void {
  const idleTtlMs = (config.capacity / config.refillPerSec) * 1000;
  for (const [ip, state] of rateWindows) {
    if (now - state.updatedAtMs >= idleTtlMs) rateWindows.delete(ip);
  }

  const excess = rateWindows.size - maxEntries;
  if (excess <= 0) return;
  const byAge = [...rateWindows.entries()].sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs);
  for (let i = 0; i < excess; i += 1) {
    const oldest = byAge[i];
    if (oldest !== undefined) rateWindows.delete(oldest[0]);
  }
}
