/**
 * 帳本本機重試的退避表：ingest recovery、啟動掃描、定稿公告重送與准入事件日誌重送
 * 共用。第 n 次失敗後等第 n 項，用完後固定取最後一項，不設總次數上限；各用途各自計數。本機排程
 * 政策，不參與共識，也不影響折疊結果。
 */
export const LEDGER_RECOVERY_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 5_000, 30_000, 120_000, 300_000,
];

/** 第 failedAttempts 次失敗（從 1 起算）之後、下一次重試前要等待的毫秒數。 */
export function recoveryRetryDelayMs(failedAttempts: number): number {
  const index = Math.min(failedAttempts, LEDGER_RECOVERY_RETRY_DELAYS_MS.length) - 1;
  return LEDGER_RECOVERY_RETRY_DELAYS_MS[Math.max(index, 0)]!;
}
