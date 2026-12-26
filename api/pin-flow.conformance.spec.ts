import { expect } from 'vitest';
import { createClusterModel } from '../pinning/cluster-model.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import { canonicalTestCid } from '../scripts/cid-spellings.test-support';
import { ruleConformance } from '../scripts/rule-conformance';
import { createStubTakedowns } from './api.test-support';
import { DMCA_TAKEN_DOWN, runPinFlow, type PinFlowDeps } from './pin-flow';
import type { QuotaPort } from './server';

const SIZE = 1024;
/** 替身中一件作品的內容 CID。 */
const contentOf = (cid: string): string => `content:${cid}`;
const TAKEN_DOWN = { status: 403, body: { error: DMCA_TAKEN_DOWN } };

function fixture() {
  const cluster = createClusterModel();
  const ledger = availableQuotaLedger({
    perSignerMaxPins: 10,
    perSignerMaxSizeGb: 1,
    globalMaxSizeTb: 1,
  });
  const takedowns = createStubTakedowns();
  const blacklist = new Set<string>();
  // 依呼叫順序記下配額提交與下架期間的查詢。
  const calls: string[] = [];
  const quota: QuotaPort = {
    admit: (input) => ledger.admit(input),
    reserve: (input) => ledger.reserve(input),
    recheck: (id, input) => ledger.recheck(id, input),
    release: (id) => ledger.release(id),
    commit: (id, rec, blocks) => {
      calls.push(`commit:${rec.cid}`);
      ledger.commit(id, rec, blocks);
    },
    recordPin: (rec, blocks) => ledger.recordPin(rec, blocks),
    recordUnpin: (cid) => ledger.recordUnpin(cid),
    updateRecord: (record) => ledger.updateRecord(record),
    lockCid: (cid) => ledger.lockCid(cid),
    hasPin: (cid) => ledger.hasPin(cid),
    hasReservation: (cid) => ledger.hasReservation(cid),
    hasRootBlock: (root, block) => ledger.hasRootBlock(root, block),
    contentOf: (cid) => ledger.contentOf(cid),
  };
  const deps: PinFlowDeps = {
    quota,
    cluster,
    kubo: { hasBlock: async () => true },
    denyList: { isBlacklisted: (cid) => blacklist.has(cid), isRetired: () => false },
    takedowns: {
      isTakenDown: (cid) => {
        calls.push(`takedown-check:${cid}`);
        return takedowns.isTakenDown(cid);
      },
    },
    pinExecutor: {
      async preparePin({ cid, onContent }) {
        onContent(contentOf(cid));
        return {
          logicalSizeBytes: SIZE,
          blocks: [{ cid: `block:${cid}`, sizeBytes: SIZE }],
          content: contentOf(cid),
        };
      },
      async unpin() {
        throw new Error('pin 流程不呼叫 PinExecutor.unpin');
      },
    },
    unfinished: { track: () => undefined },
    pinTimeoutMs: 5_000,
  };
  return { cluster, ledger, takedowns, blacklist, calls, deps };
}

ruleConformance({
  ruleId: 'UGC-R-008',
  layer: 'service',
  contract: 'ugc-r-008-service',
  boundary: runPinFlow,
  verify: async ({ invoke }) => {
    // 內容在下架期間的作品：不同 signer 與 category 都回 DMCA_TAKEN_DOWN，Cluster 與配額帳都沒有這筆。
    const listed = fixture();
    const listedCid = canonicalTestCid('conformance taken down');
    listed.takedowns.cids.add(contentOf(listedCid));
    for (const [signer, category] of [
      ['signer-sample-a', 'part'],
      ['signer-sample-b', 'track'],
    ] as const) {
      expect(
        await invoke(listed.deps, { signer, cid: listedCid, category, sizeHintBytes: SIZE }),
      ).toEqual(TAKEN_DOWN);
    }
    expect(listed.cluster.pinCalls).toEqual([]);
    expect(listed.ledger.snapshot().totalPins).toBe(0);

    // 仲裁黑名單的檢查排在前面：同時在兩者時回 BLACKLISTED，不查下架期間。
    const both = fixture();
    const bothCid = canonicalTestCid('conformance blacklisted and taken down');
    both.takedowns.cids.add(contentOf(bothCid));
    both.blacklist.add(bothCid);
    expect(
      await invoke(both.deps, {
        signer: 'signer-sample-a',
        cid: bothCid,
        category: 'part',
        sizeHintBytes: SIZE,
      }),
    ).toEqual({ status: 403, body: { error: 'BLACKLISTED' } });
    expect(both.calls).toEqual([]);

    // cluster.pin 完成時內容已進入下架期間：複查命中，配額提交一次都沒有發生，Cluster 上的 pin 已取消。
    const recheck = fixture();
    const recheckCid = canonicalTestCid('conformance recheck');
    const held = recheck.cluster.holdPin(recheckCid, 'on-resolve');
    const pending = invoke(recheck.deps, {
      signer: 'signer-sample-a',
      cid: recheckCid,
      category: 'part',
      sizeHintBytes: SIZE,
    });
    await held.sent;
    recheck.takedowns.cids.add(contentOf(recheckCid));
    held.release();
    expect(await pending).toEqual(TAKEN_DOWN);
    expect(recheck.calls.at(-1)).toBe(`takedown-check:${contentOf(recheckCid)}`);
    expect(recheck.calls).not.toContain(`commit:${recheckCid}`);
    expect(recheck.cluster.pinCalls).toEqual([recheckCid]);
    expect(recheck.cluster.pins.has(recheckCid)).toBe(false);
    expect(recheck.ledger.hasPin(recheckCid)).toBe(false);

    // 每次查詢都未命中：讀出內容時、內容準備完成後、取得記錄變更權後、pin 確認後各查一次，最後提交配額。
    const plain = fixture();
    const plainCid = canonicalTestCid('conformance recheck miss');
    expect(
      await invoke(plain.deps, {
        signer: 'signer-sample-a',
        cid: plainCid,
        category: 'part',
        sizeHintBytes: SIZE,
      }),
    ).toEqual({ status: 200, body: { ok: true, cid: plainCid } });
    const check = `takedown-check:${contentOf(plainCid)}`;
    expect(plain.calls).toEqual([check, check, check, check, `commit:${plainCid}`]);
  },
});
