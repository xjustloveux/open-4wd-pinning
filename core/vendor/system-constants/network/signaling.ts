/**
 * network/signaling — 連線握手常數（非共識）
 */

export const HANDSHAKE_TIMEOUT_MS = 30_000;
export const TURN_TOKEN_TTL_SEC = 300; // signaling 發放、coturn 以 shared secret 驗證
export const TURN_TOKEN_RESPONSE_MAX_BYTES = 32 * 1024;
// 快速配對的房主在線查詢（signaling POST /presence）：一次查詢的房間數上限（等於伺服器上限）、
// 等候回應的逾時、回應 byte 上限，以及同一間房的查詢結果沿用多久。
export const PRESENCE_QUERY_MAX_ROOMS = 16;
export const PRESENCE_QUERY_TIMEOUT_MS = 1_500;
export const PRESENCE_RESPONSE_MAX_BYTES = 4_096;
export const PRESENCE_QUERY_REFRESH_MS = 5_000;
export const RETRY_MAX = 3;
export const RETRY_BACKOFF_MS = Object.freeze([1000, 2000, 4000]) as readonly number[];
// 房間在線狀態留在 Gossip 期間，signaling 斷線後重新連線的等候級數；超過級數時沿用最後一級。
export const ROOM_RECONNECT_BACKOFF_MS = Object.freeze([
  1000, 2000, 4000, 8000, 16_000, 30_000,
]) as readonly number[];
// 重新連線等候的抖動比例：實際等候在該級 ×（1 − 比例）到該級之間均勻取值。
export const ROOM_RECONNECT_JITTER_RATIO = 0.5;
