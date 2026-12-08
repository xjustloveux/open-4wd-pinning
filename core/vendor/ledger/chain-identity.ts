import { isCidV1, requireCanonicalCidString } from './content-cid';

declare const CHAIN_ID_BRAND: unique symbol;

/** OrbitDB 帳本位址中的 canonical 完整 CID segment。 */
export type ChainId = string & { readonly [CHAIN_ID_BRAND]: true };

/** 從 canonical `/orbitdb/<CIDv1-base58btc>` 位址推導唯一 chain identity。 */
export function chainIdFromLedgerAddress(ledgerAddress: string): ChainId {
  const match = /^\/orbitdb\/([^/]+)$/.exec(ledgerAddress);
  if (match === null || !match[1]!.startsWith('z'))
    throw new TypeError('invalid canonical ledger address');
  try {
    requireCanonicalCidString(match[1], 'base58btc', isCidV1);
  } catch (cause) {
    // cause 為 multiformats 的解析錯誤，或可解析但版本或寫法不符時的 NonCanonicalCidStringError。
    throw new TypeError('invalid canonical ledger address', { cause });
  }
  return match[1] as ChainId;
}

/** 在不縮短 chain identity 的情況下建立確定性可變儲存 namespace。 */
export function chainStorageName(base: string, chainId: ChainId): string {
  if (base.trim().length === 0 || base.includes(':'))
    throw new TypeError('invalid chain storage base');
  return `${base}:${chainId}`;
}
