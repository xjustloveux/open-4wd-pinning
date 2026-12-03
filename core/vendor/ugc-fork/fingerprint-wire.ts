/**
 * PhysicsFingerprint wire 歸一（dag-cbor 解碼值 → 記憶體 bigint 形）：dag-cbor 把安全範圍
 * bigint 解回 number，量化欄位依單位後綴規約還原（含 bigint 陣列如 com_um）；非量化欄
 * （slotCount／torqueRatio_pct／configuredOutputW 等）保持 number。帳本事件解碼與 checkpoint
 * 還原共用同一規約，fork 差異計算與指紋比對才拿到同型值。
 */

/** 整數量化欄位命名規約：這些單位後綴＝bigint（ugc-fork 指紋 mg/μm/mm 系） */
const QUANTIZED_SUFFIXES = ['_mg', '_um', '_um2', '_um3', '_mm', '_mm2'];

/** 欄位名是否屬量化欄位（後綴命名規約） */
export function isQuantizedFingerprintKey(key: string): boolean {
  return QUANTIZED_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

/** dag-cbor 解回的整數可能是 number（安全範圍）或 bigint（超範圍）——歸一 bigint；非整數丟例外 */
export function asBigInt(value: unknown): bigint {
  return typeof value === 'bigint' ? value : BigInt(value as number);
}

/**
 * 寬鬆版：只把安全整數 number 轉 bigint，其餘原值保留（不丟例外）。帳本事件解碼層只做
 * 表示法歸一，畸形值留給 schema／fork 檢查判拒。
 */
export function asBigIntIfSafeInteger(value: unknown): unknown {
  return typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value;
}

/**
 * fingerprint 解碼歸一：量化欄位（單值或陣列）逐元素套 `toBigInt`，其餘欄位原樣。
 * 預設 `asBigInt`（checkpoint 還原：非整數直接丟例外＝整塊判壞）。
 */
export function reviveFingerprint(
  wire: Record<string, unknown>,
  toBigInt: (value: unknown) => unknown = asBigInt,
): Record<string, unknown> {
  const revived: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(wire)) {
    if (isQuantizedFingerprintKey(key))
      revived[key] = Array.isArray(value) ? value.map((item) => toBigInt(item)) : toBigInt(value);
    else revived[key] = value;
  }
  return revived;
}
