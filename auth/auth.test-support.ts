/**
 * 測試專用簽章輔助——僅供 auth 目錄下的 *.spec.ts 使用，不是對外 API（不從 index.ts 匯出）。
 *
 * 金鑰生成與原始 Ed25519 簽章以 @noble/curves 進行；待簽訊息（nonce／payload／signer／timestamp 的
 * dag-cbor 編碼）以 vendored 的 buildSignedMessage 組裝。
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import type { PeerId } from '../core';
import { Protocol, buildSignedMessage, publicKeyToPeerId } from '../core';
import type { PinPayload, UnpinPayload } from './signed-request';

export interface TestSigner {
  readonly peerId: PeerId;
  readonly privateKey: Uint8Array;
}

export interface SignedBody {
  readonly payload: PinPayload | UnpinPayload;
  readonly timestamp: number;
  readonly nonce: Uint8Array;
  readonly signer: PeerId;
  readonly signature: Uint8Array;
}

/** 以固定 seed 決定性衍生一把測試用 Ed25519 金鑰；同一 seed 恆回同一身分，方便測試斷言重現。 */
export async function makeSigner(seed: number): Promise<TestSigner> {
  const privateKey = new Uint8Array(32).fill(seed);
  const publicKey = ed25519.getPublicKey(privateKey);
  return { peerId: publicKeyToPeerId(publicKey), privateKey };
}

/**
 * 簽出一筆 pin／unpin 請求 body（欄位已是結構化型別，不是 wire bytes）。
 *
 * @param signer 簽署者（makeSigner 產物）。
 * @param payload pin 或 unpin payload。
 * @param timestamp 簽章時戳（ms epoch）。
 * @param reuseNonce 指定既有 nonce bytes（用於重現「不同 signer 共用同一 nonce」的情境）；
 *   省略則隨機產生。
 */
export async function signPinBody(
  signer: TestSigner,
  payload: PinPayload | UnpinPayload,
  timestamp: number,
  reuseNonce?: Uint8Array,
): Promise<SignedBody> {
  const nonce =
    reuseNonce ?? crypto.getRandomValues(new Uint8Array(Protocol.security.P2P_MESSAGE_NONCE_BYTES));
  const message = buildSignedMessage(payload, timestamp, nonce, signer.peerId);
  const signature = ed25519.sign(message, signer.privateKey);
  return { payload, timestamp, nonce, signer: signer.peerId, signature };
}
