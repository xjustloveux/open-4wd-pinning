import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUnfinishedPins, type PinMeta, type UnfinishedPins } from '../pinning';
import { createClusterModel, type ClusterModel } from '../pinning/cluster-model.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import type { QuotaLedger } from '../pinning';
import { canonicalTestCid } from '../scripts/cid-spellings.test-support';
import { createStubTakedowns, type StubTakedowns } from './api.test-support';
import { DMCA_TAKEN_DOWN, runPinFlow, type PinFlowDeps, type PinFlowRequest } from './pin-flow';
import type { PinExecutor } from './server';
import { canCancel, runUnpinFlow } from './unpin-flow';

const SIZE = 1024;
const SIGNER = 'signer-sample-a';
const OTHER = 'signer-sample-b';
const blockOf = (cid: string): string => `block:${cid}`;
/** 替身中一件作品的內容 CID。 */
const contentOf = (cid: string): string => `content:${cid}`;

interface Fixture {
  readonly unfinished: UnfinishedPins;
  readonly cluster: ClusterModel;
  readonly quota: QuotaLedger;
  readonly takedowns: StubTakedowns;
  readonly blacklist: Set<string>;
  readonly retired: Set<string>;
  /** Kubo 本機沒有的區塊。 */
  readonly missing: Set<string>;
  readonly prepareCalls: string[];
  /** 內容 CID 判定通過、開始寫入區塊的 CID。 */
  readonly storedCalls: string[];
  readonly reserveCalls: string[];
  readonly deps: PinFlowDeps;
}

function fixture(): Fixture {
  const cluster = createClusterModel();
  const quota = availableQuotaLedger({
    perSignerMaxPins: 10,
    perSignerMaxSizeGb: 1,
    globalMaxSizeTb: 1,
  });
  const takedowns = createStubTakedowns();
  const blacklist = new Set<string>();
  const retired = new Set<string>();
  const missing = new Set<string>();
  const prepareCalls: string[] = [];
  const storedCalls: string[] = [];
  const reserveCalls: string[] = [];
  const pinExecutor: PinExecutor = {
    async preparePin({ cid, onContent }) {
      prepareCalls.push(cid);
      onContent(contentOf(cid));
      storedCalls.push(cid);
      return {
        logicalSizeBytes: SIZE,
        blocks: [{ cid: blockOf(cid), sizeBytes: SIZE }],
        content: contentOf(cid),
      };
    },
    async unpin() {
      throw new Error('pin 流程不呼叫 PinExecutor.unpin');
    },
  };
  const unfinished = createUnfinishedPins({ cluster, quota });
  const deps: PinFlowDeps = {
    quota: {
      admit: (input) => quota.admit(input),
      reserve: (input) => {
        reserveCalls.push(input.cid);
        return quota.reserve(input);
      },
      recheck: (id, input) => quota.recheck(id, input),
      release: (id) => quota.release(id),
      commit: (id, rec, blocks) => quota.commit(id, rec, blocks),
      recordPin: (rec, blocks) => quota.recordPin(rec, blocks),
      recordUnpin: (cid) => quota.recordUnpin(cid),
      updateRecord: (record) => quota.updateRecord(record),
      lockCid: (cid) => quota.lockCid(cid),
      hasPin: (cid) => quota.hasPin(cid),
      hasReservation: (cid) => quota.hasReservation(cid),
      hasRootBlock: (root, block) => quota.hasRootBlock(root, block),
      contentOf: (cid) => quota.contentOf(cid),
    },
    cluster,
    kubo: { hasBlock: async (cid) => !missing.has(cid) },
    denyList: {
      isBlacklisted: (cid) => blacklist.has(cid),
      isRetired: (cid) => retired.has(cid),
    },
    takedowns,
    pinExecutor,
    unfinished,
    pinTimeoutMs: 5_000,
  };
  return {
    unfinished,
    cluster,
    quota,
    takedowns,
    blacklist,
    retired,
    missing,
    prepareCalls,
    storedCalls,
    reserveCalls,
    deps,
  };
}

const request = (cid: string, signer = SIGNER, category = 'part'): PinFlowRequest => ({
  signer,
  cid,
  category,
  sizeHintBytes: SIZE,
});

const TAKEN_DOWN = { status: 403, body: { error: DMCA_TAKEN_DOWN } };
const WORK_RETIRED_RESULT = { status: 503, body: { error: 'WORK_RETIRED' } };
const BLACKLISTED_RESULT = { status: 403, body: { error: 'BLACKLISTED' } };

function seed(f: Fixture, cid: string, signer = SIGNER): void {
  const meta: PinMeta = {
    category: 'part',
    signers: [signer],
    source: 'api',
    logicalSizeBytes: SIZE,
  };
  f.cluster.pins.set(cid, { cid, meta });
  f.quota.recordPin({ cid, meta }, [{ cid: blockOf(cid), sizeBytes: SIZE }]);
}

/** 這位請求者在配額帳上是否有用量：再放一件等於個人容量上限（1 GiB）的作品時放不下。 */
const isCharged = (f: Fixture, signer: string): boolean =>
  f.quota.admit({
    cid: 'probe',
    signers: [signer],
    logicalSizeBytes: 1024 ** 3,
    physicalSizeBytes: 1,
  }).reason === 'signer-size';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runPinFlow', () => {
  it('一般 CID 照常 pin 並入帳', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow plain');
    expect(await runPinFlow(f.deps, request(cid))).toEqual({
      status: 200,
      body: { ok: true, cid },
    });
    expect(f.cluster.pins.get(cid)?.meta).toMatchObject({ signers: [SIGNER], source: 'api' });
    expect(f.quota.hasRootBlock(cid, blockOf(cid))).toBe(true);
  });

  it('內容在 DMCA 下架期間：任何 signer、任何 category 都回 403 DMCA_TAKEN_DOWN，不寫入區塊、不 pin、釋放保留', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow taken down');
    f.takedowns.cids.add(contentOf(cid));
    for (const [signer, category] of [
      [SIGNER, 'part'],
      [OTHER, 'track'],
      [OTHER, 'audio'],
    ] as const) {
      expect(await runPinFlow(f.deps, request(cid, signer, category))).toEqual(TAKEN_DOWN);
    }
    expect(f.prepareCalls).toEqual([cid, cid, cid]);
    expect(f.storedCalls).toEqual([]);
    expect(f.cluster.pinCalls).toEqual([]);
    expect(f.quota.snapshot().totalPins).toBe(0);
    expect(f.quota.hasReservation(cid)).toBe(false);
  });

  it('既有 pin 記錄的內容在 DMCA 下架期間：本人與他人都回 DMCA_TAKEN_DOWN，不保留配額、不準備內容', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow taken down existing');
    f.cluster.pins.set(cid, {
      cid,
      meta: {
        category: 'part',
        signers: [SIGNER],
        source: 'api',
        logicalSizeBytes: SIZE,
        content: contentOf(cid),
      },
    });
    f.takedowns.cids.add(contentOf(cid));
    for (const signer of [SIGNER, OTHER]) {
      expect(await runPinFlow(f.deps, request(cid, signer))).toEqual(TAKEN_DOWN);
    }
    expect(f.reserveCalls).toEqual([]);
    expect(f.prepareCalls).toEqual([]);
  });

  describe('加入已保存的作品時等候變更權，取得後以 Cluster 當下的記錄判定', () => {
    const THIRD = 'signer-sample-c';

    /** 持有變更權時送出 SIGNER 的請求，執行 `change` 之後釋放。 */
    async function joinWhileHeld(
      cid: string,
      change: (f: Fixture, setSigners: (signers: string[]) => void) => void,
    ) {
      const f = fixture();
      const setSigners = (signers: string[]): void => {
        const meta: PinMeta = {
          category: 'part',
          signers,
          source: 'api',
          logicalSizeBytes: SIZE,
          content: contentOf(cid),
        };
        f.cluster.pins.set(cid, { cid, meta });
        f.quota.recordPin({ cid, meta }, [{ cid: blockOf(cid), sizeBytes: SIZE }]);
      };
      setSigners([OTHER]);
      const unlock = await f.quota.lockCid(cid);
      const joining = runPinFlow(f.deps, request(cid));
      await new Promise((resolve) => setImmediate(resolve));
      change(f, setSigners);
      unlock();
      return { f, result: await joining };
    }

    it('等候期間多了另一位請求者：兩位都留下', async () => {
      const cid = canonicalTestCid('flow join after change');
      const { f, result } = await joinWhileHeld(cid, (_f, setSigners) =>
        setSigners([OTHER, THIRD]),
      );
      expect(result.status).toBe(200);
      expect(f.cluster.pins.get(cid)?.meta.signers).toEqual([OTHER, THIRD, SIGNER]);
      expect(f.prepareCalls).toEqual([]);
    });

    it('等候期間自己已加入：回 200，不寫入 Cluster', async () => {
      const cid = canonicalTestCid('flow join already');
      const { f, result } = await joinWhileHeld(cid, (_f, setSigners) =>
        setSigners([OTHER, SIGNER]),
      );
      expect(result.status).toBe(200);
      expect(f.cluster.pinCalls).toEqual([]);
      expect(f.reserveCalls).toEqual([]);
    });

    it('等候期間內容進入下架期間：回 DMCA_TAKEN_DOWN，不寫入 Cluster', async () => {
      const cid = canonicalTestCid('flow join taken down');
      const { f, result } = await joinWhileHeld(cid, (held) =>
        held.takedowns.cids.add(contentOf(cid)),
      );
      expect(result).toEqual(TAKEN_DOWN);
      expect(f.cluster.pinCalls).toEqual([]);
      expect(f.reserveCalls).toEqual([]);
    });

    it.each([
      ['退役', 'retired', [OTHER], WORK_RETIRED_RESULT],
      ['退役，而自己已加入', 'retired', [OTHER, SIGNER], WORK_RETIRED_RESULT],
      ['進入 CID 黑名單', 'blacklist', [OTHER], BLACKLISTED_RESULT],
    ] as const)(
      '等候期間作品%s：回對應的拒絕，不寫入 Cluster、不保留配額，記錄不變',
      async (label, list, signers, expected) => {
        const cid = canonicalTestCid(`flow join refused ${label}`);
        const { f, result } = await joinWhileHeld(cid, (held, setSigners) => {
          setSigners([...signers]);
          held[list].add(cid);
        });
        expect(result).toEqual(expected);
        expect([f.cluster.pinCalls, f.reserveCalls, f.prepareCalls]).toEqual([[], [], []]);
        expect(f.cluster.pins.get(cid)?.meta.signers).toEqual(signers);
      },
    );

    it('查詢 Cluster 是否已 pin 的期間作品退役：回 WORK_RETIRED，不寫入 Cluster、不保留配額', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow join retired during pinned query');
      const meta: PinMeta = {
        category: 'part',
        signers: [OTHER],
        source: 'api',
        logicalSizeBytes: SIZE,
        content: contentOf(cid),
      };
      f.cluster.pins.set(cid, { cid, meta });
      f.quota.recordPin({ cid, meta }, [{ cid: blockOf(cid), sizeBytes: SIZE }]);
      f.cluster.isPinned = async () => {
        f.retired.add(cid);
        return true;
      };

      expect(await runPinFlow(f.deps, request(cid))).toEqual(WORK_RETIRED_RESULT);
      expect([f.cluster.pinCalls, f.reserveCalls]).toEqual([[], []]);
      expect(f.cluster.pins.get(cid)?.meta.signers).toEqual([OTHER]);
    });
  });

  describe('準備完成後等候變更權，取得後、寫入 Cluster 之前複查作品的狀態', () => {
    const REFUSALS = [
      ['退役', (f: Fixture, cid: string) => f.retired.add(cid), WORK_RETIRED_RESULT],
      ['進入 CID 黑名單', (f: Fixture, cid: string) => f.blacklist.add(cid), BLACKLISTED_RESULT],
      [
        '的內容進入下架期間',
        (f: Fixture, cid: string) => f.takedowns.cids.add(contentOf(cid)),
        TAKEN_DOWN,
      ],
    ] as const;

    it.each(REFUSALS)(
      '等候期間新作品%s：回對應的拒絕，不寫入 Cluster、不入帳，釋放保留與變更權',
      async (label, refuse, expected) => {
        const f = fixture();
        const cid = canonicalTestCid(`flow refused while waiting ${label}`);
        const unlock = await f.quota.lockCid(cid);
        const pending = runPinFlow(f.deps, request(cid));
        await vi.waitFor(() => expect(f.storedCalls).toEqual([cid]));
        refuse(f, cid);
        unlock();

        expect(await pending).toEqual(expected);
        expect([f.cluster.pinCalls, f.cluster.unpinCalls]).toEqual([[], []]);
        expect(f.quota.snapshot().totalPins).toBe(0);
        expect(f.quota.hasReservation(cid)).toBe(false);
        (await f.quota.lockCid(cid))();
      },
    );

    it.each(REFUSALS)(
      '重新準備自己已保存的作品之後它%s：回對應的拒絕，不寫入 Cluster，記錄與帳目不變',
      async (label, refuse, expected) => {
        const f = fixture();
        const cid = canonicalTestCid(`flow refused resend ${label}`);
        seed(f, cid);
        const before = structuredClone([f.cluster.pins.get(cid), f.quota.snapshot()]);
        const get = f.cluster.get.bind(f.cluster);
        // 準備完成之後的那一次查詢在持有變更權時進行。
        vi.spyOn(f.cluster, 'get').mockImplementation(async (target) => {
          const record = await get(target);
          if (f.storedCalls.length > 0) refuse(f, cid);
          return record;
        });

        expect(await runPinFlow(f.deps, request(cid))).toEqual(expected);
        expect([f.cluster.pinCalls, f.cluster.unpinCalls]).toEqual([[], []]);
        expect([f.cluster.pins.get(cid), f.quota.snapshot()]).toEqual(before);
        expect(f.quota.hasReservation(cid)).toBe(false);
        (await f.quota.lockCid(cid))();
      },
    );
  });

  it('準備內容期間開始下架：準備完成後的判定命中，不 pin、釋放保留', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow taken down while preparing');
    const pinExecutor: PinExecutor = {
      ...f.deps.pinExecutor,
      async preparePin(params) {
        const prepared = await f.deps.pinExecutor.preparePin(params);
        f.takedowns.cids.add(contentOf(cid));
        return prepared;
      },
    };
    expect(await runPinFlow({ ...f.deps, pinExecutor }, request(cid))).toEqual(TAKEN_DOWN);
    expect(f.cluster.pinCalls).toEqual([]);
    expect(f.quota.hasReservation(cid)).toBe(false);
  });

  it('同時在 CID 黑名單與 DMCA 下架期間時回 BLACKLISTED', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow both lists');
    f.takedowns.cids.add(contentOf(cid));
    f.blacklist.add(cid);
    expect(await runPinFlow(f.deps, request(cid))).toEqual({
      status: 403,
      body: { error: 'BLACKLISTED' },
    });
  });

  it.each(['沒有記錄', '已有另一位請求者的記錄'])(
    '帳本記作品為退役（%s）：回 503 WORK_RETIRED，不搬運、不寫 Cluster、不保留也不入帳；取消退役之後重送回 200',
    async (label) => {
      const f = fixture();
      const cid = canonicalTestCid('flow retired');
      if (label !== '沒有記錄') seed(f, cid, OTHER);
      const before = structuredClone([f.cluster.pins.get(cid), f.quota.snapshot()]);
      f.retired.add(cid);
      expect(await runPinFlow(f.deps, request(cid))).toEqual({
        status: 503,
        body: { error: 'WORK_RETIRED' },
      });
      expect([f.prepareCalls, f.cluster.pinCalls, f.reserveCalls]).toEqual([[], [], []]);
      expect([f.cluster.pins.get(cid), f.quota.snapshot()]).toEqual(before);
      f.retired.clear();
      expect((await runPinFlow(f.deps, request(cid))).status).toBe(200);
    },
  );

  it('同時在 CID 黑名單與退役時回 BLACKLISTED', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow blacklisted and retired');
    f.retired.add(cid);
    f.blacklist.add(cid);
    expect((await runPinFlow(f.deps, request(cid))).body).toEqual({ error: 'BLACKLISTED' });
  });

  it('cluster.pin 完成時 CID 已在下架期間：取消這次的 pin、不入帳、釋放保留', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow recheck');
    const held = f.cluster.holdPin(cid, 'on-resolve');
    const pending = runPinFlow(f.deps, request(cid));
    await held.sent;
    f.takedowns.cids.add(contentOf(cid));
    held.release();

    expect(await pending).toEqual(TAKEN_DOWN);
    expect(f.cluster.pins.has(cid)).toBe(false);
    expect(f.quota.snapshot().totalPins).toBe(0);
    const probe = f.quota.reserve({ cid, logicalSizeBytes: 1, physicalSizeBytes: 1 });
    expect(probe.allowed).toBe(true);
  });

  it.each([
    ['本人重送', SIGNER],
    ['他人加入', OTHER],
  ])(
    '既有記錄在 cluster.pin 完成時已在下架期間（%s）：記錄寫回原來的請求者，由下架流程取消',
    async (label, signer) => {
      const f = fixture();
      const cid = canonicalTestCid(`flow recheck existing ${label}`);
      seed(f, cid);
      const { meta } = f.cluster.pins.get(cid)!;
      const existing = { cid, meta: { ...meta, content: contentOf(cid) } };
      f.cluster.pins.set(cid, existing);
      const held = f.cluster.holdPin(cid, 'on-resolve');
      const pending = runPinFlow(f.deps, request(cid, signer));
      await held.sent;
      f.takedowns.cids.add(contentOf(cid));
      held.release();

      expect(await pending).toEqual(TAKEN_DOWN);
      expect(f.cluster.pins.get(cid)).toEqual(existing);
      expect(f.cluster.unpinCalls).toEqual([]);
      expect(f.quota.snapshot().totalPins).toBe(1);
      expect(f.quota.hasReservation(cid)).toBe(false);
    },
  );

  it('加入既有記錄後複查命中而寫回失敗：回 504 PIN_TIMEOUT，配額帳依 Cluster 的記錄', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow recheck put back fails');
    seed(f, cid);
    const { meta } = f.cluster.pins.get(cid)!;
    f.cluster.pins.set(cid, { cid, meta: { ...meta, content: contentOf(cid) } });
    const held = f.cluster.holdPin(cid, 'on-resolve');
    const pending = runPinFlow(f.deps, request(cid, OTHER));
    await held.sent;
    f.takedowns.cids.add(contentOf(cid));
    vi.spyOn(f.cluster, 'pin').mockRejectedValueOnce(new Error('cluster unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    held.release();

    expect(await pending).toEqual({ status: 504, body: { error: 'PIN_TIMEOUT' } });
    expect(f.cluster.pins.get(cid)?.meta.signers).toEqual([SIGNER, OTHER]);
    expect(isCharged(f, OTHER)).toBe(true);
    expect(f.quota.hasReservation(cid)).toBe(false);
  });

  it.each(['on-send', 'on-resolve'] as const)(
    '複查命中（Cluster 處理順序 %s）：quota.commit 一次都不被呼叫',
    async (applyPin) => {
      const f = fixture();
      const cid = canonicalTestCid(`flow recheck no commit ${applyPin}`);
      const commit = vi.fn(f.deps.quota.commit);
      const deps: PinFlowDeps = { ...f.deps, quota: { ...f.deps.quota, commit } };
      const held = f.cluster.holdPin(cid, applyPin);
      const pending = runPinFlow(deps, request(cid));
      await held.sent;
      f.takedowns.cids.add(contentOf(cid));
      held.release();

      expect(await pending).toEqual(TAKEN_DOWN);
      expect(commit).not.toHaveBeenCalled();
      expect(f.cluster.pins.has(cid)).toBe(false);
    },
  );

  it('複查未命中時 quota.commit 恰好呼叫一次', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow recheck clear commit');
    const commit = vi.fn(f.deps.quota.commit);
    const deps: PinFlowDeps = { ...f.deps, quota: { ...f.deps.quota, commit } };
    expect((await runPinFlow(deps, request(cid))).status).toBe(200);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('複查命中時 CID 不在 pinset：視為已取消，回 DMCA_TAKEN_DOWN', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow recheck absent');
    f.cluster.isPinned = async () => {
      f.takedowns.cids.add(contentOf(cid));
      f.cluster.pins.delete(cid);
      return true;
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await runPinFlow(f.deps, request(cid))).toEqual(TAKEN_DOWN);
    expect(warn).not.toHaveBeenCalled();
    expect(f.quota.snapshot().totalPins).toBe(0);
  });

  describe('逾時與 Cluster 失敗', () => {
    const PIN_TIMEOUT = { status: 504, body: { error: 'PIN_TIMEOUT' } };
    const shortTimeout = (f: Fixture): PinFlowDeps => ({ ...f.deps, pinTimeoutMs: 20 });
    const afterTimeout = async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    };

    it('逾時後才完成的 Cluster pin：先回 504；那次請求結束後取消，取消前同一 CID 的保留被拒，之後 Cluster 沒有記錄、配額帳不變', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow late pin');
      const held = f.cluster.holdPin(cid, 'on-resolve');
      const pending = runPinFlow(shortTimeout(f), request(cid));
      await held.sent;

      expect(await pending).toEqual(PIN_TIMEOUT);
      expect(f.cluster.unpinCalls).toEqual([]);
      expect(f.quota.reserve({ cid, logicalSizeBytes: 1, physicalSizeBytes: 1 })).toEqual({
        allowed: false,
        reason: 'in-flight',
      });
      held.release();

      await vi.waitFor(() => {
        expect(f.quota.reserve({ cid, logicalSizeBytes: 1, physicalSizeBytes: 1 }).allowed).toBe(
          true,
        );
      });
      expect(f.cluster.unpinCalls).toEqual([cid]);
      expect(f.cluster.pins.has(cid)).toBe(false);
      expect(f.quota.snapshot().totalPins).toBe(0);
    });

    it('同一 signer 重送已 pin 的 CID 時逾時：不取消，原記錄與配額帳保留', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow late repin');
      seed(f, cid);
      const held = f.cluster.holdPin(cid, 'on-resolve');
      const pending = runPinFlow(shortTimeout(f), request(cid));
      await held.sent;
      await afterTimeout();
      held.release();

      expect(await pending).toEqual(PIN_TIMEOUT);
      await vi.waitFor(() => expect(f.quota.hasReservation(cid)).toBe(false));
      expect(f.cluster.unpinCalls).toEqual([]);
      expect(f.cluster.pins.has(cid)).toBe(true);
      expect(f.quota.hasRootBlock(cid, blockOf(cid))).toBe(true);
    });

    it('同一 signer 的 Cluster 記錄不在配額帳時重送逾時：同樣不取消', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow late repin unbooked');
      f.cluster.pins.set(cid, {
        cid,
        meta: { category: 'part', signers: [SIGNER], source: 'api', logicalSizeBytes: SIZE },
      });
      const held = f.cluster.holdPin(cid, 'on-resolve');
      const pending = runPinFlow(shortTimeout(f), request(cid));
      await held.sent;
      await afterTimeout();
      held.release();

      expect(await pending).toEqual(PIN_TIMEOUT);
      await vi.waitFor(() => expect(f.quota.hasReservation(cid)).toBe(false));
      expect(f.cluster.unpinCalls).toEqual([]);
      expect(f.cluster.pins.has(cid)).toBe(true);
    });

    it('取消與配額帳重建重疊：重建依取消前的列表完成後，配額帳沒有這筆，別的 signer 照常 pin', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow late pin during rebuild');
      const held = f.cluster.holdPin(cid, 'on-resolve');
      const pending = runPinFlow(shortTimeout(f), request(cid));
      await held.sent;
      expect(await pending).toEqual(PIN_TIMEOUT);

      const rebuildId = f.quota.beginRebuild();
      const heldUnpin = f.cluster.holdUnpin(cid);
      held.release();
      await heldUnpin.sent;
      // 重建在取消之前列出 Cluster：晚到的 pin 在列表裡。
      const listed = [
        { record: f.cluster.pins.get(cid)!, blocks: [{ cid: blockOf(cid), sizeBytes: SIZE }] },
      ];
      heldUnpin.release();
      await vi.waitFor(() => expect(f.quota.hasReservation(cid)).toBe(false));
      expect(f.cluster.pins.has(cid)).toBe(false);

      expect(f.quota.completeRebuild(rebuildId, listed)).toBe(true);
      expect(f.quota.hasPin(cid)).toBe(false);
      expect((await runPinFlow(f.deps, request(cid, OTHER))).status).toBe(200);
    });

    it('等待 Cluster 完成 pin 期間，配額帳重建載入了這次寫入的記錄：逾時後取消並移除帳目', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow late pin booked meanwhile');
      f.cluster.delayPinning(cid);
      const held = f.cluster.holdPin(cid, 'on-send');
      const pending = runPinFlow(shortTimeout(f), request(cid));
      await held.sent;
      held.release();
      const blocks = [{ cid: blockOf(cid), sizeBytes: SIZE }];
      const listed = [{ record: f.cluster.pins.get(cid)!, blocks }];
      expect(f.quota.completeRebuild(f.quota.beginRebuild(), listed)).toBe(true);
      expect(f.quota.hasPin(cid)).toBe(true);

      expect(await pending).toEqual(PIN_TIMEOUT);
      await vi.waitFor(() => expect(f.quota.hasReservation(cid)).toBe(false));
      expect([f.cluster.pins.has(cid), f.quota.hasPin(cid)]).toEqual([false, false]);
    });

    it('Cluster 收下 pin 之後，回報已 pin 才回 200 並入帳', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow waits for pinned');
      f.cluster.delayPinning(cid);
      let result: unknown;
      const pending = runPinFlow(f.deps, request(cid)).then((value) => {
        result = value;
      });
      await vi.waitFor(() => expect(f.cluster.statusCalls.length).toBeGreaterThan(1), 3_000);
      expect([result, f.quota.hasPin(cid)]).toEqual([undefined, false]);
      f.cluster.finishPinning(cid);
      await pending;
      expect(result).toEqual({ status: 200, body: { ok: true, cid } });
      expect(f.quota.hasPin(cid)).toBe(true);
    });

    it('Cluster 在時限內沒有回報已 pin：回 504，取消這次的 pin、不入帳', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow never pinned');
      f.cluster.delayPinning(cid);
      expect(await runPinFlow(shortTimeout(f), request(cid))).toEqual(PIN_TIMEOUT);
      await vi.waitFor(() => expect(f.quota.hasReservation(cid)).toBe(false));
      expect([f.cluster.pins.has(cid), f.quota.hasPin(cid)]).toEqual([false, false]);
      (await f.quota.lockCid(cid))();
    });

    it('Cluster 回報已 pin 而 Kubo 缺區塊：回 504，取消這次的 pin、不入帳；內容補齊後重送回 200', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow missing block');
      f.missing.add(blockOf(cid));
      expect(await runPinFlow(f.deps, request(cid))).toEqual(PIN_TIMEOUT);
      await vi.waitFor(() => expect(f.quota.hasReservation(cid)).toBe(false));
      expect([f.cluster.pins.has(cid), f.quota.hasPin(cid)]).toEqual([false, false]);
      f.missing.clear();
      expect((await runPinFlow(f.deps, request(cid))).status).toBe(200);
    });

    it('逾時後的取消還沒結束時，別的 signer 對同一 CID 的請求回 507 in-flight', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow late pin other signer');
      const held = f.cluster.holdPin(cid, 'on-send');
      const pending = runPinFlow(shortTimeout(f), request(cid));
      await held.sent;

      expect(await pending).toEqual(PIN_TIMEOUT);
      expect(f.cluster.pins.has(cid)).toBe(true);
      expect(await runPinFlow(f.deps, request(cid, OTHER))).toEqual({
        status: 507,
        body: { error: 'QUOTA_EXCEEDED', reason: 'in-flight' },
      });
      held.release();
      await vi.waitFor(() => expect(f.quota.hasReservation(cid)).toBe(false));
      expect(f.cluster.pins.has(cid)).toBe(false);
    });

    it('Cluster pin 回錯誤：回 504，並對這次送出的 CID 取消', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow pin error');
      f.cluster.failPin(cid, 500);

      expect(await runPinFlow(f.deps, request(cid))).toEqual(PIN_TIMEOUT);
      await vi.waitFor(() => expect(f.cluster.unpinCalls).toEqual([cid]));
      expect(f.quota.snapshot().totalPins).toBe(0);
    });

    it('取消失敗：照樣回 504、記警告後釋放保留，配額帳不變；登記後重試取消', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow late pin cancel fails');
      const held = f.cluster.holdPin(cid, 'on-resolve');
      const pending = runPinFlow(shortTimeout(f), request(cid));
      await held.sent;
      f.cluster.failUnpin(cid, 500);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      expect(await pending).toEqual(PIN_TIMEOUT);
      held.release();

      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => {
        expect(f.quota.reserve({ cid, logicalSizeBytes: 1, physicalSizeBytes: 1 }).allowed).toBe(
          true,
        );
      });
      expect(f.cluster.pins.has(cid)).toBe(true);
      expect(f.quota.snapshot().totalPins).toBe(0);
      expect(f.unfinished.isTracked(cid)).toBe(true);
    });

    it('pin 還沒送出就逾時：不呼叫 Cluster pin 也不取消', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow timeout before pin');
      const deps: PinFlowDeps = {
        ...shortTimeout(f),
        pinExecutor: {
          preparePin: ({ signal }) =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(new Error('aborted')));
            }),
          unpin: async () => undefined,
        },
      };

      expect(await runPinFlow(deps, request(cid))).toEqual(PIN_TIMEOUT);
      expect(f.cluster.pinCalls).toEqual([]);
      expect(f.cluster.unpinCalls).toEqual([]);
    });

    it('等候記錄變更權時逾時：回 504 並釋放保留，取得變更權之後不送出 pin', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow timeout waiting for the record lock');
      const unlock = await f.quota.lockCid(cid);
      expect(await runPinFlow(shortTimeout(f), request(cid))).toEqual(PIN_TIMEOUT);
      unlock();
      await vi.waitFor(() => expect(f.quota.hasReservation(cid)).toBe(false));
      // 變更權也已釋放。
      (await f.quota.lockCid(cid))();
      expect(f.cluster.pinCalls).toEqual([]);
      expect(f.cluster.pins.has(cid)).toBe(false);
      expect(f.quota.snapshot().totalPins).toBe(0);
    });

    it('加入未記內容 CID 的系統自動保存時逾時而寫入已生效：配額帳依 Cluster 的記錄計入這位請求者', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow late join of an auto pin');
      const meta: PinMeta = { category: 'cold-partition', source: 'auto', logicalSizeBytes: SIZE };
      f.cluster.pins.set(cid, { cid, meta });
      f.quota.recordPin({ cid, meta }, [{ cid: blockOf(cid), sizeBytes: SIZE }]);
      const held = f.cluster.holdPin(cid, 'on-resolve');
      const pending = runPinFlow(shortTimeout(f), request(cid));
      await held.sent;
      expect(await pending).toEqual(PIN_TIMEOUT);
      held.release();
      await vi.waitFor(() => expect(f.quota.hasReservation(cid)).toBe(false));
      expect(f.cluster.pins.get(cid)?.meta).toMatchObject({ source: 'auto', signers: [SIGNER] });
      expect(isCharged(f, SIGNER)).toBe(true);
    });

    it('preparePin 在逾時的當下完成：回 504，不呼叫 Cluster pin 也不入帳', async () => {
      const f = fixture();
      const cid = canonicalTestCid('flow prepared at timeout');
      const deps: PinFlowDeps = {
        ...shortTimeout(f),
        pinExecutor: {
          preparePin: ({ signal }) =>
            new Promise((resolve) => {
              signal?.addEventListener('abort', () =>
                resolve({
                  logicalSizeBytes: SIZE,
                  blocks: [{ cid: blockOf(cid), sizeBytes: SIZE }],
                  content: `content:${cid}`,
                }),
              );
            }),
          unpin: async () => undefined,
        },
      };

      expect(await runPinFlow(deps, request(cid))).toEqual(PIN_TIMEOUT);
      await afterTimeout();
      expect(f.cluster.pinCalls).toEqual([]);
      expect(f.cluster.unpinCalls).toEqual([]);
      expect(f.quota.snapshot().totalPins).toBe(0);
      expect(f.quota.hasReservation(cid)).toBe(false);
    });
  });

  it('重新準備內容的期間另一位請求者取消：寫入依取得變更權之後的記錄，不放回他', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow requester left during prepare');
    const meta: PinMeta = {
      category: 'part',
      signers: [OTHER, SIGNER],
      source: 'api',
      logicalSizeBytes: SIZE,
      content: contentOf(cid),
    };
    const save = (signers: string[]): void => {
      const record = { cid, meta: { ...meta, signers } };
      f.cluster.pins.set(cid, record);
      f.quota.recordPin(record, [{ cid: blockOf(cid), sizeBytes: SIZE }]);
    };
    save([OTHER, SIGNER]);
    const { preparePin } = f.deps.pinExecutor;
    const pinExecutor: PinExecutor = {
      ...f.deps.pinExecutor,
      async preparePin(input) {
        const prepared = await preparePin(input);
        save([SIGNER]);
        return prepared;
      },
    };
    expect((await runPinFlow({ ...f.deps, pinExecutor }, request(cid))).status).toBe(200);
    expect(f.cluster.pins.get(cid)?.meta.signers).toEqual([SIGNER]);
    expect([isCharged(f, OTHER), isCharged(f, SIGNER)]).toEqual([false, true]);
  });

  it('既有記錄的 source 是 auto 且已有這位請求者：照重送處理，記錄維持 auto、category 與請求者', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow auto same signer');
    const meta: PinMeta = {
      category: 'checkpoint',
      signers: [SIGNER],
      source: 'auto',
      logicalSizeBytes: SIZE,
      content: contentOf(cid),
    };
    f.cluster.pins.set(cid, { cid, meta });
    expect(await runPinFlow(f.deps, request(cid))).toEqual({
      status: 200,
      body: { ok: true, cid },
    });
    expect(f.prepareCalls).toEqual([cid]);
    expect(f.cluster.pins.get(cid)?.meta).toEqual(meta);
    expect(f.quota.hasPin(cid)).toBe(true);
  });

  it.each([
    ['沒有內容 CID', (f: Fixture, cid: string) => seed(f, cid, OTHER)],
    [
      '沒有大小',
      (f: Fixture, cid: string) => {
        const meta: PinMeta = {
          category: 'part',
          signers: [OTHER],
          source: 'api',
          content: contentOf(cid),
        };
        f.cluster.pins.set(cid, { cid, meta });
        f.quota.recordPin({ cid, meta }, [{ cid: blockOf(cid), sizeBytes: SIZE }]);
      },
    ],
    [
      '沒有入帳',
      (f: Fixture, cid: string) => {
        seed(f, cid, OTHER);
        const { meta } = f.cluster.pins.get(cid)!;
        f.cluster.pins.set(cid, { cid, meta: { ...meta, content: contentOf(cid) } });
        f.quota.recordUnpin(cid);
      },
    ],
  ])('他人的既有記錄%s：以完整流程準備內容後加入請求者並入帳', async (label, arrange) => {
    const f = fixture();
    const cid = canonicalTestCid(`flow join incomplete ${label}`);
    arrange(f, cid);
    expect((await runPinFlow(f.deps, request(cid))).status).toBe(200);
    expect(f.prepareCalls).toEqual([cid]);
    expect(f.cluster.pins.get(cid)?.meta).toMatchObject({
      signers: [OTHER, SIGNER],
      logicalSizeBytes: SIZE,
      content: contentOf(cid),
    });
    expect(f.quota.hasPin(cid)).toBe(true);
  });

  describe('加入 Cluster 還沒完成 pin 的作品（服務重啟後由重建入帳）', () => {
    function recorded(label: string) {
      const f = fixture();
      const cid = canonicalTestCid(label);
      seed(f, cid, OTHER);
      const { meta } = f.cluster.pins.get(cid)!;
      f.cluster.pins.set(cid, { cid, meta: { ...meta, content: contentOf(cid) } });
      f.cluster.delayPinning(cid);
      return { f, cid };
    }

    it('等 Cluster 回報已 pin 之後才回 200 並計費', async () => {
      const { f, cid } = recorded('flow join waits for pinned');
      let result: unknown;
      const joining = runPinFlow(f.deps, request(cid)).then((value) => {
        result = value;
      });
      await vi.waitFor(() => expect(f.cluster.statusCalls.length).toBeGreaterThan(2), 3_000);
      expect(result).toBeUndefined();
      expect(f.cluster.pins.get(cid)?.meta.unconfirmed).toBeUndefined();
      f.cluster.finishPinning(cid);
      await joining;
      expect(result).toEqual({ status: 200, body: { ok: true, cid } });
      expect(f.cluster.pins.get(cid)?.meta.signers).toEqual([OTHER, SIGNER]);
      expect([isCharged(f, OTHER), isCharged(f, SIGNER)]).toEqual([true, true]);
    });

    it('時限內沒有完成：回 504，既有的記錄保留', async () => {
      const { f, cid } = recorded('flow join never pinned');
      expect(await runPinFlow({ ...f.deps, pinTimeoutMs: 20 }, request(cid))).toEqual({
        status: 504,
        body: { error: 'PIN_TIMEOUT' },
      });
      await vi.waitFor(() => expect(f.quota.hasReservation(cid)).toBe(false));
      expect(f.cluster.unpinCalls).toEqual([]);
      expect([f.cluster.pins.has(cid), f.quota.hasPin(cid)]).toEqual([true, true]);
    });
  });

  it('Cluster 的記錄帶等待確認的標記（沒有完成的 pin）：照新的 pin 處理，不沿用它的請求者', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow over an unfinished pin');
    const meta: PinMeta = { category: 'track', signers: [OTHER], source: 'api', unconfirmed: true };
    f.cluster.pins.set(cid, { cid, meta });
    expect((await runPinFlow(f.deps, request(cid))).status).toBe(200);
    expect(f.cluster.pins.get(cid)?.meta).toEqual({
      category: 'part',
      signers: [SIGNER],
      source: 'api',
      logicalSizeBytes: SIZE,
      content: contentOf(cid),
    });
    expect([isCharged(f, OTHER), isCharged(f, SIGNER)]).toEqual([false, true]);
  });

  it('查 Cluster 期間同一 CID 出現進行中的保留：記錄屬於別的 signer 時回 507 in-flight', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow reserved during get');
    f.cluster.pins.set(cid, {
      cid,
      meta: { category: 'part', signers: [OTHER], source: 'api', logicalSizeBytes: SIZE },
    });
    let openGet!: () => void;
    const getGate = new Promise<void>((resolve) => {
      openGet = resolve;
    });
    let getStarted!: () => void;
    const getCalled = new Promise<void>((resolve) => {
      getStarted = resolve;
    });
    const slowGetDeps: PinFlowDeps = {
      ...f.deps,
      cluster: {
        ...f.deps.cluster,
        get: async (target) => {
          const snapshot = await f.cluster.get(target);
          getStarted();
          await getGate;
          return snapshot;
        },
      },
    };
    const pending = runPinFlow(slowGetDeps, request(cid));
    await getCalled;
    expect(
      f.quota.reserve({ cid, signers: [OTHER], logicalSizeBytes: 1, physicalSizeBytes: 1 }).allowed,
    ).toBe(true);
    openGet();

    expect(await pending).toEqual({
      status: 507,
      body: { error: 'QUOTA_EXCEEDED', reason: 'in-flight' },
    });
  });

  it('查 Cluster 期間別的 signer 已入帳同一 CID：重讀記錄後加入他，回 200', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow booked during get');
    let openGet!: () => void;
    const getGate = new Promise<void>((resolve) => {
      openGet = resolve;
    });
    let getStarted!: () => void;
    const getCalled = new Promise<void>((resolve) => {
      getStarted = resolve;
    });
    const slowGetDeps: PinFlowDeps = {
      ...f.deps,
      cluster: {
        ...f.deps.cluster,
        get: async (target) => {
          const snapshot = await f.cluster.get(target);
          getStarted();
          await getGate;
          return snapshot;
        },
      },
    };
    const pending = runPinFlow(slowGetDeps, request(cid));
    await getCalled;
    expect((await runPinFlow(f.deps, request(cid, OTHER))).status).toBe(200);
    openGet();

    expect(await pending).toEqual({ status: 200, body: { ok: true, cid } });
    expect(f.prepareCalls).toEqual([cid]);
    expect(f.cluster.pins.get(cid)?.meta.signers).toEqual([OTHER, SIGNER]);
    expect([isCharged(f, OTHER), isCharged(f, SIGNER)]).toEqual([true, true]);
    expect(f.quota.hasReservation(cid)).toBe(false);
  });

  it('查 Cluster 期間入帳的作品內容在 DMCA 下架期間：以重讀的記錄判定，回 DMCA_TAKEN_DOWN', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow booked and taken down during get');
    seed(f, cid, OTHER);
    f.takedowns.cids.add(cid);
    vi.spyOn(f.cluster, 'get').mockResolvedValueOnce(undefined);
    expect(await runPinFlow(f.deps, request(cid))).toEqual(TAKEN_DOWN);
    expect([f.quota.hasPin(cid), f.reserveCalls]).toEqual([true, []]);
  });

  describe('取消在 Cluster 已生效而回錯誤、之後也讀不到記錄', () => {
    async function bookedOnly(label: string) {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const f = fixture();
      const cid = canonicalTestCid(label);
      seed(f, cid);
      const { cluster } = f;
      const deps = {
        ...f.deps,
        pinExecutor: {
          unpin: async ({ cid: target }: { readonly cid: string }) => {
            await cluster.unpin(target);
            cluster.failGet(target);
            throw new Error('connection reset');
          },
        },
      };
      const cancelling = { signer: SIGNER, cid, whole: false };
      expect((await runUnpinFlow(deps, cancelling)).status).toBe(504);
      (await f.quota.lockCid(cid))();
      expect([cluster.pins.has(cid), f.quota.hasPin(cid)]).toEqual([false, true]);
      return { f, cid, deps, cancelling };
    }

    it('下一次 /pin 移除帳目後照新的 pin 保存', async () => {
      const { f, cid } = await bookedOnly('flow booked only pin');
      expect((await runPinFlow(f.deps, request(cid, OTHER))).status).toBe(200);
      expect(f.cluster.pins.get(cid)?.meta.signers).toEqual([OTHER]);
      expect([isCharged(f, OTHER), isCharged(f, SIGNER)]).toEqual([true, false]);
    });

    it('下一次 /unpin 移除帳目，回 403；授權判定時同樣移除', async () => {
      const first = await bookedOnly('flow booked only unpin');
      expect((await runUnpinFlow(first.deps, first.cancelling)).status).toBe(403);
      expect(first.f.quota.hasPin(first.cid)).toBe(false);
      const second = await bookedOnly('flow booked only authorize');
      expect(await canCancel(second.deps, second.cid, SIGNER)).toBe(false);
      expect(second.f.quota.hasPin(second.cid)).toBe(false);
    });

    it('重讀期間有別的流程持有變更權：等它入帳之後加入', async () => {
      const { f, cid } = await bookedOnly('flow booked only waits');
      const unlock = await f.quota.lockCid(cid);
      const pending = runPinFlow(f.deps, request(cid));
      await new Promise((resolve) => setImmediate(resolve));
      expect([f.quota.hasPin(cid), f.reserveCalls]).toEqual([true, []]);
      f.quota.recordUnpin(cid);
      seed(f, cid, OTHER);
      const { meta } = f.cluster.pins.get(cid)!;
      f.cluster.pins.set(cid, { cid, meta: { ...meta, content: contentOf(cid) } });
      unlock();
      expect((await pending).status).toBe(200);
      expect(f.cluster.pins.get(cid)?.meta.signers).toEqual([OTHER, SIGNER]);
      expect([isCharged(f, OTHER), isCharged(f, SIGNER)]).toEqual([true, true]);
    });
  });

  describe('請求者的變更在 Cluster 已生效而回錯誤、之後也讀不到記錄', () => {
    const THIRD = 'signer-sample-c';

    /** `before` 已保存的作品，經 `change` 之後 Cluster 的記錄與配額帳的請求者不同。 */
    async function diverged(
      label: string,
      before: readonly string[],
      change: (deps: PinFlowDeps, cid: string) => Promise<{ readonly status: number }>,
    ) {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const f = fixture();
      const cid = canonicalTestCid(label);
      for (const signer of before) {
        expect((await runPinFlow(f.deps, request(cid, signer))).status).toBe(200);
      }
      const cluster = {
        ...f.cluster,
        pin: async (target: string, meta: PinMeta) => {
          await f.cluster.pin(target, meta);
          f.cluster.failGet(target);
          throw new Error('connection reset');
        },
      };
      expect((await change({ ...f.deps, cluster }, cid)).status).toBe(504);
      (await f.quota.lockCid(cid))();
      const charged = (): boolean[] => [SIGNER, OTHER, THIRD].map((s) => isCharged(f, s));
      return { f, cid, charged };
    }
    const cancelled = (label: string) =>
      diverged(label, [SIGNER, OTHER], (deps, cid) =>
        runUnpinFlow(deps, { signer: SIGNER, cid, whole: false }),
      );
    const joined = (label: string) =>
      diverged(label, [OTHER], (deps, cid) => runPinFlow(deps, request(cid)));

    it('多計一位：他再次 /unpin 回 403，帳目只剩記錄的請求者', async () => {
      const { f, cid, charged } = await cancelled('flow overcounted unpin');
      expect(f.cluster.pins.get(cid)?.meta.signers).toEqual([OTHER]);
      expect(charged()).toEqual([true, true, false]);
      expect(await canCancel(f.deps, cid, SIGNER)).toBe(false);
      expect(charged()).toEqual([false, true, false]);
    });

    it('少計一位：別人的 /unpin 回 403，帳目補上記錄的請求者', async () => {
      const { f, cid, charged } = await joined('flow undercounted unpin');
      expect(f.cluster.pins.get(cid)?.meta.signers).toEqual([OTHER, SIGNER]);
      expect(charged()).toEqual([false, true, false]);
      const refused = await runUnpinFlow(f.deps, { signer: THIRD, cid, whole: false });
      expect(refused.status).toBe(403);
      expect(charged()).toEqual([true, true, false]);
    });

    it.each([
      ['多計一位', cancelled, [false, true, false]],
      ['少計一位', joined, [true, true, false]],
    ] as const)('%s：下一次 /pin 即使被拒絕，帳目也已對齊', async (label, diverge, expected) => {
      const { f, cid, charged } = await diverge(`flow aligned by a refused pin ${label}`);
      const refused = await runPinFlow(f.deps, { ...request(cid, THIRD), sizeHintBytes: 1 });
      expect(refused.status).toBe(413);
      expect(charged()).toEqual(expected);
    });
  });

  it('重讀到等待確認的記錄：回 507 in-flight，不沿用它的請求者，不送 pin', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow reread finds unconfirmed');
    seed(f, cid, OTHER);
    const { meta } = f.cluster.pins.get(cid)!;
    const marked = { cid, meta: { ...meta, content: contentOf(cid), unconfirmed: true } };
    f.cluster.pins.set(cid, marked);
    expect(await runPinFlow(f.deps, request(cid))).toEqual({
      status: 507,
      body: { error: 'QUOTA_EXCEEDED', reason: 'in-flight' },
    });
    expect(f.cluster.pins.get(cid)).toEqual(marked);
    expect([f.prepareCalls, f.cluster.pinCalls]).toEqual([[], []]);
    expect([isCharged(f, SIGNER), f.quota.hasReservation(cid)]).toEqual([false, false]);
  });

  it('複查命中而 Cluster 取消失敗：回 504 PIN_TIMEOUT、配額帳沒有該 CID、記警告', async () => {
    const f = fixture();
    const cid = canonicalTestCid('flow recheck cancel fails');
    const held = f.cluster.holdPin(cid, 'on-send');
    const pending = runPinFlow(f.deps, request(cid));
    await held.sent;
    f.takedowns.cids.add(contentOf(cid));
    f.cluster.failUnpin(cid, 500);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    held.release();

    expect(await pending).toEqual({ status: 504, body: { error: 'PIN_TIMEOUT' } });
    expect(f.quota.snapshot().totalPins).toBe(0);
    expect(f.cluster.pins.has(cid)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await f.unfinished.retry()).toBe(0);
    expect(f.cluster.pins.has(cid)).toBe(false);
  });
});
