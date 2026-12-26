/**
 * 固定窗計數，純函式：呼叫端負責保存與取回每個來源的窗狀態。管理 API 的限流另用 token bucket
 * （見 `api/rate-limit.ts`）。
 */
export interface RateWindow {
  readonly count: number;
  readonly windowStart: number;
}

/** 回報固定時間窗對象是否仍在請求配額內。 */
export interface RateResult {
  readonly allowed: boolean;
  readonly window: RateWindow;
}

/** 對單一不受信任對象套用有界固定時間窗限流政策。 */
export function checkFixedWindowRate(
  window: RateWindow | undefined,
  now: number,
  limit: number,
  windowMs: number,
): RateResult {
  if (window === undefined || now - window.windowStart > windowMs)
    return { allowed: true, window: { count: 1, windowStart: now } };
  if (window.count >= limit) return { allowed: false, window };
  return { allowed: true, window: { count: window.count + 1, windowStart: window.windowStart } };
}
