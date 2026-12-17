import { generateKeyPair } from '@libp2p/crypto/keys';
import type { Libp2pOptions } from 'libp2p';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppLibp2p, type AppLibp2pOptions } from './libp2p-node';

const created = vi.hoisted(() => ({ options: [] as unknown[] }));

vi.mock('libp2p', () => ({
  createLibp2p: (options: unknown) => {
    created.options.push(options);
    return Promise.resolve({});
  },
}));

describe('createAppLibp2p', () => {
  beforeEach(() => {
    created.options.length = 0;
  });

  it.each([false, true])(
    '連線監看單次 ping 的逾時固定為 15 秒（relayEnabled 為 %s）',
    async (relayEnabled) => {
      await createAppLibp2p({
        privateKey: await generateKeyPair('Ed25519'),
        listen: [],
        bootstrap: [],
        relayEnabled,
        datastore: {} as AppLibp2pOptions['datastore'],
      });

      expect(created.options).toHaveLength(1);
      const options = created.options[0] as Libp2pOptions;
      expect(options.connectionMonitor?.enabled).not.toBe(false);
      expect(options.connectionMonitor?.pingTimeout).toEqual({
        minTimeout: 15_000,
        maxTimeout: 15_000,
      });
    },
  );
});
