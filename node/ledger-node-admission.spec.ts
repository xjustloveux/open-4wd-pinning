/**
 * 帳本節點的事件准入對測：以本 repo 的節點設定組裝兩個節點，一筆仲裁投票事件經寫入端的存取控制
 * 寫入、再由另一個節點複寫；型別不在准入清單或欄位格式不合的事件在寫入端被拒。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createBlockAccess, type PeerId } from '../core';
import { startLedgerNode, type LedgerNode } from './ledger-node';
import {
  headsOf,
  peerIdForLabel,
  removeTestDataDirs,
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

type ArbitrationVoteInput = Parameters<LedgerNode['ledger']['appendEvent']>[0] & {
  readonly type: 'arbitration-vote';
  readonly reportEventId: string;
  readonly drawId: string;
  readonly arbiter: PeerId;
  readonly vote: 'pass' | 'reject' | 'abstain';
};

/** 節點對一件上傳期案件的投票；案件 id 帶作品的 CID。 */
async function arbitrationVote(node: LedgerNode, arbiter: PeerId): Promise<ArbitrationVoteInput> {
  const cid = String(
    await createBlockAccess(node.ipfs).putDagCbor(new TextEncoder().encode('reviewed upload')),
  );
  return {
    type: 'arbitration-vote',
    reportEventId: `upload:${cid}`,
    drawId: 'ab'.repeat(32),
    arbiter,
    vote: 'pass',
  };
}

describe('startLedgerNode：仲裁事件的准入', () => {
  it('帶抽籤識別值的 arbitration-vote 由寫入端接受，並複寫到另一個節點', async () => {
    const signer = await peerIdForLabel('vote-a');
    const trustRoot = testTrustRoot([signer]);
    const a = await start('vote-a', { trustRoot });
    const b = await start('vote-b', {
      trustRoot,
      ledgerDbAddress: a.ledger.ledgerAddress,
      dial: [a],
    });

    const result = await a.ledger.appendEvent(await arbitrationVote(a, signer));

    expect(result.ok).toBe(true);
    const expected = await headsOf(a);
    expect(expected).toHaveLength(1);
    await expect.poll(() => headsOf(b), { timeout: 20_000 }).toEqual(expected);
  }, 40_000);

  it.each([
    ['型別為 arbitration-attest', { type: 'arbitration-attest' }],
    ['抽籤識別值含大寫字元', { drawId: 'AB'.repeat(32) }],
  ])(
    '%s 的事件在寫入端被拒，log 沒有新條目',
    async (_title, patch) => {
      const signer = await peerIdForLabel('vote-refused');
      const a = await start('vote-refused', { trustRoot: testTrustRoot([signer]) });

      const result = await a.ledger.appendEvent({
        ...(await arbitrationVote(a, signer)),
        ...patch,
      } as ArbitrationVoteInput);

      expect(result.ok).toBe(false);
      expect(await headsOf(a)).toEqual([]);
    },
    40_000,
  );
});
