import { describe, expect, it, vi } from 'vitest';
import { generateKeyPair, privateKeyToProtobuf } from '@libp2p/crypto/keys';
import { Buffer } from 'node:buffer';
import { ConfigError } from '../config/load';
import { loadIdentity } from './identity';

/** 訊息不得帶出變數內容的任何片段：每一段連續 6 個字元都不在訊息裡。 */
function expectNoFragmentOf(value: string, message: string): void {
  for (let start = 0; start + 6 <= value.length; start += 1)
    expect(message).not.toContain(value.slice(start, start + 6));
}

describe('loadIdentity', () => {
  it('未設 BOOTSTRAP_PEER_PRIVKEY 時回隨機臨時身分，兩次呼叫不同並發出警告', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const a = await loadIdentity({});
      const b = await loadIdentity({});
      expect(a.publicKey.raw).not.toEqual(b.publicKey.raw);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['', '   ', '\t\n'])(
    'BOOTSTRAP_PEER_PRIVKEY 是空字串或只有空白（%j）時視為未設定：回隨機臨時身分並發出警告',
    async (value) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const identity = await loadIdentity({ BOOTSTRAP_PEER_PRIVKEY: value });
        expect(identity.type).toBe('Ed25519');
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('BOOTSTRAP_PEER_PRIVKEY 前後有空白時照樣還原', async () => {
    const original = await generateKeyPair('Ed25519');
    const base64 = Buffer.from(privateKeyToProtobuf(original)).toString('base64');
    const restored = await loadIdentity({ BOOTSTRAP_PEER_PRIVKEY: `  ${base64}\n` });
    expect(restored.publicKey.raw).toEqual(original.publicKey.raw);
  });

  it('BOOTSTRAP_PEER_PRIVKEY＝protobuf 私鑰 base64 時還原出同一 publicKey', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const original = await generateKeyPair('Ed25519');
      const base64 = Buffer.from(privateKeyToProtobuf(original)).toString('base64');
      const restored = await loadIdentity({ BOOTSTRAP_PEER_PRIVKEY: base64 });
      expect(restored.publicKey.raw).toEqual(original.publicKey.raw);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['不是 base64 編碼的私鑰', 'zzzz-this-is-no-valid-key-zzzz'],
    ['base64 解得開但不是私鑰', Buffer.from('not-a-key-PRIVATE-MARKER').toString('base64')],
  ])(
    'BOOTSTRAP_PEER_PRIVKEY %s：以設定錯誤拒絕，訊息點名變數而不含變數內容的任何片段',
    async (_title, value) => {
      const failure = await loadIdentity({ BOOTSTRAP_PEER_PRIVKEY: value }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ConfigError);
      const error = failure as ConfigError;
      expect(error.message).toContain('BOOTSTRAP_PEER_PRIVKEY 不合法');
      expect(error.message).not.toContain(value);
      expect(error.message).not.toContain('PRIVATE-MARKER');
      expectNoFragmentOf(value, error.message);
      expect(error.cause).toBeUndefined();
    },
  );

  it('BOOTSTRAP_PEER_PRIVKEY 是其他類型的私鑰時同樣以設定錯誤拒絕', async () => {
    const other = await generateKeyPair('secp256k1');
    const base64 = Buffer.from(privateKeyToProtobuf(other)).toString('base64');
    const failure = await loadIdentity({ BOOTSTRAP_PEER_PRIVKEY: base64 }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ConfigError);
    expect((failure as ConfigError).message).not.toContain(base64);
    expectNoFragmentOf(base64, (failure as ConfigError).message);
  });
});
