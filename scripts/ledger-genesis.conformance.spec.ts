import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { ledgerManifestBlocks, libp2pPrivateKeyFromSeed, type PeerId } from '../core';
import type { GenesisConfig } from './ledger-genesis-config';
import { runLedgerGenesis } from './ledger-genesis';
import { ruleConformance } from './rule-conformance';

async function genesisConfig(root: string): Promise<GenesisConfig> {
  const privateKey = await libp2pPrivateKeyFromSeed(new Uint8Array(32).fill(11));
  return {
    dataDir: join(root, 'data'),
    receiptPath: join(root, 'receipt.json'),
    listen: ['/memory/genesis-conformance'],
    bootstrap: [],
    governanceSigners: new Set(['12D3KooWGenesisSigner'] as PeerId[]),
    networkLabel: 'open4wd-test',
    chainGeneration: 1,
    privateKey,
    releaseCommit: '0123456789abcdef0123456789abcdef01234567',
  };
}

ruleConformance({
  ruleId: 'LEDGER-R-090',
  layer: 'service',
  contract: 'ledger-r-090-service',
  boundary: runLedgerGenesis,
  verify: async ({ invoke }) => {
    const root = await mkdtemp(join(tmpdir(), 'o4wd-genesis-conformance-'));
    try {
      const input = await genesisConfig(root);
      const trustRoot = {
        governanceSigners: [...input.governanceSigners],
        networkLabel: input.networkLabel,
        chainGeneration: input.chainGeneration,
        rebirthCommitment: null,
      };
      const address = ledgerManifestBlocks(trustRoot).address;
      const close = vi.fn(() => Promise.resolve());
      const startNode = vi
        .fn()
        .mockResolvedValueOnce({ ledger: { ledgerAddress: address }, close })
        .mockResolvedValueOnce({ ledger: { ledgerAddress: address }, close });
      const receipt = await invoke(input, {
        startNode,
        now: () => new Date('2026-08-11T00:00:00.000Z'),
      });
      expect(startNode).toHaveBeenCalledTimes(2);
      expect(startNode.mock.calls[0]?.[0].ledgerDbAddress).toBeUndefined();
      expect(startNode.mock.calls[0]?.[0].trustRoot).toEqual(trustRoot);
      expect(startNode.mock.calls[1]?.[0].ledgerDbAddress).toBe(address);
      expect(close).toHaveBeenCalledTimes(2);
      expect(receipt.ledgerAddress).toBe(address);
      expect(receipt.networkLabel).toBe('open4wd-test');
      expect(receipt.chainGeneration).toBe(1);
    } finally {
      // 暫存目錄只供這一次驗證使用。
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
});
