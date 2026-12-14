/**
 * libp2p 身分橋接 — 以 key-manager 的 Ed25519 seed 確定性派生 libp2p PrivateKey：
 * 同一把鑰匙、兩種表示（app 層 PeerId＝'z'＋base58(0xed01‖pub)、libp2p PeerId＝
 * multihash base58btc）。不另生身分、不落盤；型別經 Libp2pOptions 萃取（@libp2p/interface
 * 非直接依賴、不得直 import）。libp2p PeerId 的字串表示可換回同一把公鑰的 app 層 PeerId。
 */
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { peerIdFromPublicKey, peerIdFromString } from '@libp2p/peer-id';
import type { PeerId } from '@open4wd/interfaces';
import type { Libp2pOptions } from 'libp2p';
import { isAcceptablePublicKey, publicKeyToPeerId } from '../key-manager/ed25519';

/** 從 libp2p node 選項萃取、避免額外直接依賴的私鑰型別。 */
export type Libp2pPrivateKey = NonNullable<Libp2pOptions['privateKey']>;

/** 從應用程式 Ed25519 seed 確定性建立同一身分的 libp2p 私鑰。 */
export async function libp2pPrivateKeyFromSeed(seed: Uint8Array): Promise<Libp2pPrivateKey> {
  return generateKeyPairFromSeed('Ed25519', seed);
}

/**
 * libp2p PeerId 的字串表示換成同一把 Ed25519 公鑰的 app 層 PeerId。只接受正規寫法：字串必須
 * 等於 libp2p 由其公鑰編出的 PeerId 字串（identity multihash、base58btc）。
 *
 * @param libp2pPeerId libp2p PeerId 的字串表示（`toString()` 的結果）。
 * @returns app 層 PeerId；字串無法解析為 libp2p PeerId、金鑰型別不是 Ed25519、寫法不是正規寫法
 *   （例如 protobuf 欄位順序不同、未知或重複欄位、非最短 varint、CID 形式），或公鑰不可作為身分（全零、
 *   小階、非正規點編碼）時回傳 null。
 */
export function appPeerIdFromLibp2pPeerId(libp2pPeerId: string): PeerId | null {
  let parsed: ReturnType<typeof peerIdFromString>;
  try {
    parsed = peerIdFromString(libp2pPeerId);
  } catch {
    return null;
  }
  if (parsed.type !== 'Ed25519') return null;
  if (peerIdFromPublicKey(parsed.publicKey).toString() !== libp2pPeerId) return null;
  const publicKey = parsed.publicKey.raw;
  return isAcceptablePublicKey(publicKey) ? publicKeyToPeerId(publicKey) : null;
}
