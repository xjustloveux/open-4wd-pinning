/**
 * 帳本節點的事件准入對測：以本 repo 的節點設定組裝兩個節點，一筆仲裁簽證事件經寫入端的存取控制
 * 寫入、再由另一個節點複寫；簽證簽章不符的同型事件在寫入端被拒。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBlockAccess,
  deriveKeyPair,
  publicKeyToPeerId,
  signingDigest,
  signMessage,
  type PeerId,
  type Signature,
} from '../core';
import { startLedgerNode, type LedgerNode } from './ledger-node';
import {
  headsOf,
  peerIdForLabel,
  removeTestDataDirs,
  seedFor,
  testNodeConfig,
  testTrustRoot,
} from './ledger-node.test-support';

const nodes: LedgerNode[] = [];
afterEach(async () => {
  while (nodes.length > 0) await nodes.pop()!.close();
  removeTestDataDirs();
});

async function start(...args: Parameters<typeof testNodeConfig>): Promise<LedgerNode> {
  const node = await startLedgerNode((await testNodeConfig(...args)).config);
  nodes.push(node);
  return node;
}

type ArbitrationAttestInput = Parameters<LedgerNode['ledger']['appendEvent']>[0] & {
  readonly type: 'arbitration-attest';
  readonly reportEventId: string;
  readonly attester: PeerId;
  readonly result: 'pass' | 'reject' | 'no-quorum';
  readonly passRatioX100: number;
  readonly attestation: Signature;
};

/**
 * 由節點標籤的金鑰簽一筆上傳期仲裁簽證：簽章對象是案件 id、由它推出的標的、結果與通過比例。
 */
async function arbitrationAttest(
  node: LedgerNode,
  label: string,
  signedResult: 'pass' | 'reject',
): Promise<ArbitrationAttestInput> {
  const keys = deriveKeyPair(seedFor(label));
  const attester = publicKeyToPeerId(keys.publicKey);
  expect(attester).toBe(await peerIdForLabel(label));
  const cid = String(
    await createBlockAccess(node.ipfs).putDagCbor(new TextEncoder().encode('attested upload')),
  );
  const reportEventId = `upload:${cid}`;
  const attestation = signMessage(
    keys.privateKey,
    signingDigest({
      type: 'arbitration-result-attest',
      reportEventId,
      target: cid,
      result: signedResult,
      passRatioX100: 100,
    }),
  );
  return {
    type: 'arbitration-attest',
    reportEventId,
    attester,
    result: 'pass',
    passRatioX100: 100,
    attestation,
  };
}

describe('startLedgerNode：仲裁簽證事件的准入', () => {
  it('簽證簽章相符的 arbitration-attest 由寫入端接受，並複寫到另一個節點', async () => {
    const signer = await peerIdForLabel('attest-a');
    const trustRoot = testTrustRoot([signer]);
    const a = await start('attest-a', { trustRoot });
    const b = await start('attest-b', {
      trustRoot,
      ledgerDbAddress: a.ledger.ledgerAddress,
      dial: [a],
    });

    const result = await a.ledger.appendEvent(await arbitrationAttest(a, 'attest-a', 'pass'));

    expect(result.ok).toBe(true);
    const expected = await headsOf(a);
    expect(expected).toHaveLength(1);
    await expect.poll(() => headsOf(b), { timeout: 20_000 }).toEqual(expected);
  }, 40_000);

  it('簽證簽章對象與事件結果不符的 arbitration-attest 在寫入端被拒，log 沒有新條目', async () => {
    const signer = await peerIdForLabel('attest-bad');
    const a = await start('attest-bad', { trustRoot: testTrustRoot([signer]) });

    const result = await a.ledger.appendEvent(await arbitrationAttest(a, 'attest-bad', 'reject'));

    expect(result.ok).toBe(false);
    expect(await headsOf(a)).toEqual([]);
  }, 40_000);
});
