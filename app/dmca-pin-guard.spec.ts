/**
 * DMCA 下架與 pin 流程的組合時序：真的 DMCA 服務（level 案卷 store）、真的下架執行器與配額帳，加上
 * Cluster pinset 的記憶體模型與可控的 PinExecutor。不開 HTTP 伺服器。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DMCA_TAKEN_DOWN, runPinFlow, type PinExecutor, type PinFlowDeps } from '../api';
import { emptyDerivedState } from '../core';
import {
  createDmcaLifecycleExecutor,
  DMCA_RESTORE_RETRY_BASE_MS,
  createDmcaService,
  createNoticeStore,
  DmcaCounterNotEligibleError,
  DmcaInvalidReasonError,
  DmcaInvalidTransitionError,
  DmcaTakedownSet,
  type DmcaService,
  type InfringingContentItem,
  type NoticeStore,
  type SubmitCounterResult,
} from '../dmca';
import {
  createCapturingMailer,
  resourcesOf,
  TEST_OBSERVATION,
  validCounter,
  validNotice,
  type CapturingMailer,
} from '../dmca/dmca.test-support';
import { createUnfinishedPins, type KuboClient, type PinMeta } from '../pinning';
import { createClusterModel, type ClusterModel } from '../pinning/cluster-model.test-support';
import { kuboBlockNotFoundError } from '../pinning/kubo-not-found.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import type { QuotaLedger } from '../pinning';
import { canonicalTestCid } from '../scripts/cid-spellings.test-support';

const SIZE = 2048;
const NOW = 1_700_000_000_000;
const UPLOADER = 'uploader-peer-sample';
const OTHER = 'other-peer-sample';
const blockOf = (cid: string): string => `block:${cid}`;

const openStores: { store: NoticeStore; dir: string }[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (openStores.length > 0) {
    const entry = openStores.pop();
    if (entry === undefined) continue;
    await entry.store.close();
    await rm(entry.dir, { recursive: true, force: true });
  }
});

/** 可停住 preparePin 的 PinExecutor 替身；每件作品的內容 CID 與作品 CID 相同。 */
interface ControlledExecutor extends PinExecutor {
  readonly prepareCalls: string[];
  holdPrepare(): { readonly started: Promise<void>; release(): void };
}

function controlledExecutor(): ControlledExecutor {
  const prepareCalls: string[] = [];
  let hold: { markStarted: () => void; gate: Promise<void> } | undefined;
  return {
    prepareCalls,
    async preparePin({ cid, onContent }) {
      prepareCalls.push(cid);
      onContent(cid);
      const current = hold;
      hold = undefined;
      if (current !== undefined) {
        current.markStarted();
        await current.gate;
      }
      return {
        logicalSizeBytes: SIZE,
        blocks: [{ cid: blockOf(cid), sizeBytes: SIZE }],
        content: cid,
      };
    },
    async unpin() {
      throw new Error('pin 流程不呼叫 PinExecutor.unpin');
    },
    holdPrepare() {
      let markStarted!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      hold = { markStarted, gate };
      return { started, release };
    },
  };
}

/** Kubo 替身：只供恢復量測讀取以 {@link contentCid} 登錄的 raw 區塊。 */
function restoreKubo(stored: ReadonlyMap<string, Uint8Array>): KuboClient {
  return {
    async blockPut(): Promise<never> {
      throw new Error('not used');
    },
    async hasBlock(cid) {
      return stored.has(cid);
    },
    async blockGet(cid) {
      const bytes = stored.get(cid);
      if (bytes === undefined) throw kuboBlockNotFoundError(cid);
      return bytes;
    },
    async stats() {
      return { repoSizeBytes: 0, availableBytes: 0 };
    },
  };
}

type StoreMethod = Exclude<keyof NoticeStore, 'close'>;

/** 停住的一次呼叫。 */
interface Gate {
  /** 這次呼叫開始（停住）時 resolve。 */
  readonly started: Promise<void>;
  /** 讓這次呼叫繼續。 */
  release(): void;
}

function gate(): Gate & { markStarted(): void; readonly opened: Promise<void> } {
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { started, markStarted, opened, release };
}

/** 讓目前排定的 microtask 全部執行完畢。 */
const flushMicrotasks = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** 案卷 store 的呼叫控制：停住下一次呼叫、等待下一次呼叫完成、統計呼叫次數，並追蹤進行中的呼叫。 */
interface StoreControl {
  track<T>(method: StoreMethod, run: () => Promise<T>): Promise<T>;
  holdNext(method: StoreMethod): Gate;
  nextReturn(method: StoreMethod): Promise<void>;
  callCount(method: StoreMethod): number;
  /** 反覆讓 microtask 跑完並等待進行中的 store 呼叫，直到沒有進行中的 store 呼叫。 */
  quiesce(): Promise<void>;
}

function storeControl(): StoreControl {
  const counts = new Map<StoreMethod, number>();
  const holds = new Map<StoreMethod, ReturnType<typeof gate>>();
  const returnWaiters = new Map<StoreMethod, (() => void)[]>();
  const inflight = new Set<Promise<unknown>>();
  return {
    async track(method, run) {
      counts.set(method, (counts.get(method) ?? 0) + 1);
      const hold = holds.get(method);
      if (hold !== undefined) {
        holds.delete(method);
        hold.markStarted();
        await hold.opened;
      }
      const pending = run();
      inflight.add(pending);
      try {
        return await pending;
      } finally {
        inflight.delete(pending);
        const waiters = returnWaiters.get(method) ?? [];
        returnWaiters.delete(method);
        for (const resolve of waiters) resolve();
      }
    },
    holdNext(method) {
      const next = gate();
      holds.set(method, next);
      return { started: next.started, release: next.release };
    },
    nextReturn(method) {
      return new Promise((resolve) => {
        returnWaiters.set(method, [...(returnWaiters.get(method) ?? []), resolve]);
      });
    },
    callCount(method) {
      return counts.get(method) ?? 0;
    },
    async quiesce() {
      for (;;) {
        await flushMicrotasks();
        if (inflight.size === 0) return;
        await Promise.allSettled([...inflight]);
      }
    },
  };
}

interface Harness {
  readonly cluster: ClusterModel;
  readonly quota: QuotaLedger;
  readonly takedowns: DmcaTakedownSet;
  readonly svc: DmcaService;
  readonly store: NoticeStore;
  readonly mail: CapturingMailer;
  readonly executor: ControlledExecutor;
  readonly deps: PinFlowDeps;
  /** 提交並確認一張列出 `cids` 的通知（確認即下架），回傳案號；下架結果以案件狀態判斷。 */
  takedown(cids: readonly string[]): Promise<string>;
  /** 提交一張列出 `cids` 的通知，回傳案號與它的確認 token。 */
  submit(cids: readonly string[]): Promise<{ noticeId: string; token: string }>;
  /** 標籤對應的 raw CID，並把它的位元組放進本機 Kubo 替身，供恢復量測。 */
  contentCid(label: string): string;
  /** 讓案卷 store 的 put 失敗一次：略過接下來的 `skip` 次 put（預設 0）之後的那一次。 */
  failNextPut(skip?: number): void;
  /** 以指定 signer 送一筆 pin。 */
  pin(signer: string, cid: string, category?: string): ReturnType<typeof runPinFlow>;
  /** 在 Cluster 與配額帳放一筆既有的 API pin。 */
  seedPin(signer: string, cid: string): void;
  /** Cluster 與配額帳都沒有這個 CID，且沒有進行中的保留。 */
  expectGone(cid: string): void;
  /** 案卷 store 的呼叫控制。 */
  readonly storeCalls: Omit<StoreControl, 'track'>;
  /** 讓已開始的操作走到下一個不屬於案卷 store 的等待點（案件佇列或被停住的替身）。 */
  quiesce(): Promise<void>;
  /** 把已下架案件的反通知等待期設成已到期，讓自動恢復可以執行。 */
  markRestoreEligible(noticeId: string): Promise<void>;
  /**
   * 恢復重試排程器的一輪（計時器回呼執行的同一個處理），以 `at`（預設 NOW）為處理時刻；解除法律
   * 阻擋後各 CID 的 re-pin 在這裡進行。
   */
  round(at?: number): Promise<void>;
  /** 對 `noticeId` 提交反通知：`signed` 為 true 時以上傳者簽章提交，為 false 時提交待人工身分審查的反通知。 */
  counter(noticeId: string, cids: readonly string[], signed: boolean): Promise<SubmitCounterResult>;
}

async function harness(
  shared?: Pick<Harness, 'cluster' | 'quota' | 'store' | 'mail'>,
): Promise<Harness> {
  let baseStore: NoticeStore;
  if (shared === undefined) {
    const dir = await mkdtemp(join(tmpdir(), 'dmca-pin-guard-'));
    baseStore = createNoticeStore(join(dir, 'dmca-notices'));
    openStores.push({ store: baseStore, dir });
  } else {
    baseStore = shared.store;
  }
  let putFailureAt: number | undefined;
  const control = storeControl();
  const store: NoticeStore = {
    create: (record) => control.track('create', () => baseStore.create(record)),
    put: (record) =>
      control.track('put', async () => {
        if (putFailureAt !== undefined) {
          if (putFailureAt === 0) {
            putFailureAt = undefined;
            throw new Error('stub store write unavailable');
          }
          putFailureAt -= 1;
        }
        await baseStore.put(record);
      }),
    get: (id) => control.track('get', () => baseStore.get(id)),
    delete: (id) => control.track('delete', () => baseStore.delete(id)),
    list: (filter) => control.track('list', () => baseStore.list(filter)),
    noticesWithPin: (cid) => control.track('noticesWithPin', () => baseStore.noticesWithPin(cid)),
    noticesForUploaderDesc: (uploader, before, limit) =>
      control.track('noticesForUploaderDesc', () =>
        baseStore.noticesForUploaderDesc(uploader, before, limit),
      ),
    findByConfirmToken: (token) =>
      control.track('findByConfirmToken', () => baseStore.findByConfirmToken(token)),
    findPendingByEmail: (email) =>
      control.track('findPendingByEmail', () => baseStore.findPendingByEmail(email)),
    countNotRestoredTakedowns: (signer) =>
      control.track('countNotRestoredTakedowns', () => baseStore.countNotRestoredTakedowns(signer)),
    close: () => baseStore.close(),
  };
  const cluster = shared?.cluster ?? createClusterModel();
  const quota =
    shared?.quota ??
    availableQuotaLedger({ perSignerMaxPins: 100, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 });
  const mail = shared?.mail ?? createCapturingMailer();
  const takedowns = new DmcaTakedownSet();
  const storedBlocks = new Map<string, Uint8Array>();
  const unfinished = createUnfinishedPins({ cluster, quota });
  const svc = createDmcaService({
    store,
    mailer: mail,
    executor: createDmcaLifecycleExecutor({
      unfinished,
      cluster,
      kubo: restoreKubo(storedBlocks),
      quota,
      currentState: emptyDerivedState,
    }),
    clock: { now: () => NOW },
    takedowns,
    isBlacklisted: () => false,
    isRetired: () => false,
    agentEmail: 'agent@example.org',
  });
  const executor = controlledExecutor();
  const deps: PinFlowDeps = {
    quota,
    cluster,
    kubo: { hasBlock: async () => true },
    denyList: { isBlacklisted: () => false, isRetired: () => false },
    takedowns,
    pinExecutor: executor,
    unfinished,
    pinTimeoutMs: 5_000,
  };
  let emailSeq = 0;
  const submit = async (cids: readonly string[]): Promise<{ noticeId: string; token: string }> => {
    emailSeq += 1;
    const notice = validNotice(`claimant${emailSeq}@example.org`);
    notice.infringingContent = cids.map((cid): InfringingContentItem => ({
      type: 'part',
      cid,
      url: `https://example.org/part/${cid}`,
      description: 'listed content',
    }));
    const { noticeId } = await svc.submitNotice(notice, TEST_OBSERVATION);
    return { noticeId, token: mail.lastConfirmToken() };
  };
  return {
    cluster,
    quota,
    takedowns,
    svc,
    store,
    mail,
    executor,
    deps,
    async takedown(cids) {
      const { noticeId, token } = await submit(cids);
      // 確認時的下架失敗留給測試以案件狀態判斷。
      await svc.confirmEmail(token).catch(() => undefined);
      return noticeId;
    },
    submit,
    contentCid(label) {
      const cid = canonicalTestCid(label);
      storedBlocks.set(cid, new TextEncoder().encode(label));
      return cid;
    },
    failNextPut(skip = 0) {
      putFailureAt = skip;
    },
    pin(signer, cid, category = 'part') {
      return runPinFlow(deps, { signer, cid, category, sizeHintBytes: SIZE });
    },
    seedPin(signer, cid) {
      const meta: PinMeta = {
        category: 'part',
        signers: [signer],
        source: 'api',
        logicalSizeBytes: SIZE,
      };
      cluster.pins.set(cid, { cid, meta });
      quota.recordPin({ cid, meta }, [{ cid: blockOf(cid), sizeBytes: SIZE }]);
    },
    expectGone(cid) {
      expect(cluster.pins.has(cid)).toBe(false);
      expect(quota.snapshot().totalPins).toBe(0);
      expect(quota.hasRootBlock(cid, blockOf(cid))).toBe(false);
      const probe = quota.reserve({ cid, logicalSizeBytes: 1, physicalSizeBytes: 1 });
      expect(probe.allowed).toBe(true);
      if (probe.allowed) quota.release(probe.reservationId);
    },
    storeCalls: control,
    quiesce: () => control.quiesce(),
    async markRestoreEligible(noticeId) {
      const record = await baseStore.get(noticeId);
      if (record === undefined) throw new Error(`notice not stored: ${noticeId}`);
      record.restorationEligibleAt = NOW - 2;
      record.waitingPeriodEndDate = NOW - 1;
      await baseStore.put(record);
    },
    round(at = NOW) {
      return svc.retryDueRestores(at);
    },
    counter(noticeId, cids, signed) {
      const counter = validCounter(noticeId, cids);
      return svc.submitCounter(
        signed
          ? {
              mode: 'signed-uploader',
              signed: {
                payload: counter,
                timestamp: NOW,
                nonceHex: '00'.repeat(16),
                signer: UPLOADER,
                signatureHex: '00'.repeat(64),
              },
            }
          : { mode: 'manual-review', payload: counter },
        signed ? UPLOADER : undefined,
      );
    },
  };
}

const TAKEN_DOWN = { status: 403, body: { error: DMCA_TAKEN_DOWN } };

describe('內容 CID 在 DMCA 下架期間時不受理 pin', () => {
  it('下架後原上傳者與其他 signer 的 pin 都被拒，不分 category，不送出 Cluster pin', async () => {
    const h = await harness();
    const cid = canonicalTestCid('guard after takedown');
    h.seedPin(UPLOADER, cid);
    await h.takedown([cid]);
    const pinCallsBefore = h.cluster.pinCalls.length;

    expect(await h.pin(UPLOADER, cid)).toEqual(TAKEN_DOWN);
    expect(await h.pin(OTHER, cid, 'track')).toEqual(TAKEN_DOWN);
    expect(h.cluster.pinCalls.length).toBe(pinCallsBefore);
    h.expectGone(cid);
  });

  it.each(['on-send', 'on-resolve'] as const)(
    '重送停在 cluster.pin 時下架（Cluster 處理順序 %s）：Cluster 與配額帳都沒有該 CID',
    async (applyPin) => {
      const h = await harness();
      const cid = canonicalTestCid(`guard resend ${applyPin}`);
      h.seedPin(UPLOADER, cid);
      const held = h.cluster.holdPin(cid, applyPin);
      const pending = h.pin(UPLOADER, cid);
      await held.sent;

      // 下架的取消與重送的寫入依序處理同一筆記錄：重送的 Cluster 請求結束之後才輪到取消。
      const takingDown = h.takedown([cid]);
      await vi.waitFor(() => expect(h.takedowns.isTakenDown(cid)).toBe(true));
      held.release();

      expect(await pending).toEqual(TAKEN_DOWN);
      expect((await h.svc.getNotice(await takingDown))?.status).toBe('taken_down');
      h.expectGone(cid);
    },
  );

  it.each(['on-send', 'on-resolve'] as const)(
    '首次 pin（Cluster 沒有該 CID）停在 cluster.pin 時下架（順序 %s）：下架完成且最終沒有該 CID',
    async (applyPin) => {
      const h = await harness();
      const cid = canonicalTestCid(`guard first pin ${applyPin}`);
      const held = h.cluster.holdPin(cid, applyPin);
      const pending = h.pin(OTHER, cid);
      await held.sent;

      const takingDown = h.takedown([cid]);
      await vi.waitFor(() => expect(h.takedowns.isTakenDown(cid)).toBe(true));
      held.release();

      expect(await pending).toEqual(TAKEN_DOWN);
      expect((await h.svc.getNotice(await takingDown))?.status).toBe('taken_down');
      expect(h.takedowns.isTakenDown(cid)).toBe(true);
      h.expectGone(cid);
    },
  );

  it('下架發生在既有記錄查詢期間（保留之前）：pin 被拒且最終沒有該 CID', async () => {
    const h = await harness();
    const cid = canonicalTestCid('guard during lookup');
    h.seedPin(UPLOADER, cid);
    let markLookup!: () => void;
    let releaseLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      markLookup = resolve;
    });
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const deps: PinFlowDeps = {
      ...h.deps,
      cluster: {
        ...h.cluster,
        async get(target) {
          const record = await h.cluster.get(target);
          markLookup();
          await lookupGate;
          return record;
        },
      },
    };
    const pending = runPinFlow(deps, {
      signer: UPLOADER,
      cid,
      category: 'part',
      sizeHintBytes: SIZE,
    });
    await lookupStarted;
    await h.takedown([cid]);
    releaseLookup();

    expect(await pending).toEqual(TAKEN_DOWN);
    h.expectGone(cid);
  });

  it('下架發生在保留之後、preparePin 期間：pin 被拒且最終沒有該 CID', async () => {
    const h = await harness();
    const cid = canonicalTestCid('guard during prepare');
    h.seedPin(UPLOADER, cid);
    const held = h.executor.holdPrepare();
    const pending = h.pin(UPLOADER, cid);
    await held.started;
    await h.takedown([cid]);
    held.release();

    expect(await pending).toEqual(TAKEN_DOWN);
    h.expectGone(cid);
  });

  it('重啟後由案卷重建集合，仍然拒絕 pin', async () => {
    const first = await harness();
    const cid = canonicalTestCid('guard after restart');
    first.seedPin(UPLOADER, cid);
    await first.takedown([cid]);

    const restarted = await harness(first);
    expect(restarted.takedowns.isTakenDown(cid)).toBe(false);
    await restarted.svc.rebuildTakedowns();
    expect(await restarted.pin(UPLOADER, cid)).toEqual(TAKEN_DOWN);
    expect(restarted.cluster.pinCalls).toEqual([]);
  });
});

describe('DMCA 下架執行：CID 不在 pinset 時視為已取消', () => {
  it('多 CID 通知第一次部分成功、重試時已取消的 CID 回 404：下架完成', async () => {
    const h = await harness();
    const done = canonicalTestCid('takedown partial done');
    const failing = canonicalTestCid('takedown partial failing');
    h.seedPin(UPLOADER, done);
    h.seedPin(UPLOADER, failing);
    h.cluster.failUnpin(failing, 500);

    const noticeId = await h.takedown([done, failing]);
    expect((await h.svc.getNotice(noticeId))?.status).toBe('received');
    expect(h.cluster.pins.has(done)).toBe(false);

    await h.svc.sweepTakedowns(1_700_000_000_000);
    expect((await h.svc.getNotice(noticeId))?.status).toBe('taken_down');
    expect(h.cluster.pins.size).toBe(0);
    expect(h.quota.snapshot().totalPins).toBe(0);
  });

  it('通知的 CID 從未 pin 過：下架完成、案件進入下架狀態、集合含該 CID', async () => {
    const h = await harness();
    const cid = canonicalTestCid('takedown never pinned');
    const noticeId = await h.takedown([cid]);
    expect((await h.svc.getNotice(noticeId))?.status).toBe('taken_down');
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
  });

  it('Cluster 回 500 時案件維持 received，由下架重試接手', async () => {
    const h = await harness();
    const cid = canonicalTestCid('takedown server error');
    h.seedPin(UPLOADER, cid);
    h.cluster.failUnpin(cid, 500);
    const noticeId = await h.takedown([cid]);
    expect((await h.svc.getNotice(noticeId))?.status).toBe('received');
    expect(h.takedowns.isTakenDown(cid)).toBe(true);

    h.cluster.failUnpin(cid, 500);
    await h.svc.sweepTakedowns(1_700_000_000_000);
    expect((await h.svc.getNotice(noticeId))?.status).toBe('received');
    expect(h.cluster.pins.has(cid)).toBe(true);
  });

  it('下架重試取消已下架案件中 Cluster 仍持有的 CID，並同步配額帳', async () => {
    const h = await harness();
    const cid = canonicalTestCid('takedown residual');
    const noticeId = await h.takedown([cid]);
    expect((await h.svc.getNotice(noticeId))?.status).toBe('taken_down');
    h.seedPin(UPLOADER, cid);

    await h.svc.sweepTakedowns(1_700_000_000_000);
    h.expectGone(cid);
  });
});

/** 執行期集合與由案卷重建的集合相同。 */
async function expectSetMatchesStore(h: Harness): Promise<void> {
  const rebuilt = new DmcaTakedownSet();
  rebuilt.replaceAll(await h.store.list());
  expect(rebuilt.takenDownCids().sort()).toEqual(h.takedowns.takenDownCids().sort());
}

/** 集合內的 CID 都不在 Cluster。 */
function expectBlockedAbsent(h: Harness): void {
  for (const cid of h.takedowns.takenDownCids()) expect(h.cluster.pins.has(cid)).toBe(false);
}

async function statusOf(h: Harness, noticeId: string): Promise<string | undefined> {
  return (await h.svc.getNotice(noticeId))?.status;
}

/**
 * 案卷、執行期集合、由案卷重建的集合、Cluster 與配額帳五者一致：執行期集合等於由案卷重建的集合；
 * 集合內的 CID 不在 Cluster、不在配額帳、沒有進行中的保留；配額帳恰好記著 Cluster 上的 CID。
 */
async function expectConsistent(h: Harness): Promise<void> {
  const rebuilt = new DmcaTakedownSet();
  rebuilt.replaceAll(await h.store.list());
  const blocked = h.takedowns.takenDownCids().sort();
  expect(rebuilt.takenDownCids().sort()).toEqual(blocked);
  const pinned = [...h.cluster.pins.keys()].sort();
  expect(pinned.filter((cid) => blocked.includes(cid))).toEqual([]);
  expect(h.quota.snapshot().totalPins).toBe(pinned.length);
  for (const cid of pinned) expect(h.quota.physicalSizeBytesFor(cid)).toBeGreaterThan(0);
  for (const cid of blocked) {
    expect(h.quota.physicalSizeBytesFor(cid)).toBe(0);
    const probe = h.quota.reserve({ cid, logicalSizeBytes: 1, physicalSizeBytes: 1 });
    expect(probe.allowed).toBe(true);
    if (probe.allowed) h.quota.release(probe.reservationId);
  }
}

/** 在期限內完成時回傳結果；超過期限時以標示操作名稱的錯誤失敗。 */
async function withinDeadline<T>(pending: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label}沒有在 2000 ms 內完成`));
    }, 2_000);
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const HOLD_EVIDENCE = {
  proceeding: 'us-federal-court',
  reference: 'Example Studio v. Sample Uploader',
  receivedAt: NOW - 10,
} as const;

/** 反通知轉交給申訴人的信件。 */
function counterDeliveries(h: Harness): readonly { to: string; subject: string }[] {
  return h.mail.log.filter((mail) => mail.subject === 'DMCA counter-notice received');
}

describe('同一案件的操作依序執行', () => {
  it('下架的取消 pin 進行中營運者拒絕：拒絕在下架完成後才判斷，案件維持下架，集合、案卷、Cluster 一致', async () => {
    const h = await harness();
    const cid = canonicalTestCid('queue reject during unpin');
    h.seedPin(UPLOADER, cid);
    const held = h.cluster.holdUnpin(cid);
    const { noticeId, token } = await h.submit([cid]);
    const confirming = h.svc.confirmEmail(token);
    await held.sent;
    const rejecting = h.svc
      .adminDecide(noticeId, 'reject', '不成立')
      .catch((error: unknown) => error);
    await h.quiesce();
    held.release();

    await confirming;
    expect(await rejecting).toBeInstanceOf(DmcaInvalidTransitionError);
    expect(await statusOf(h, noticeId)).toBe('taken_down');
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    await expectSetMatchesStore(h);
    expectBlockedAbsent(h);
    expect(await h.pin(OTHER, cid)).toEqual(TAKEN_DOWN);
    h.expectGone(cid);
  });

  it('下架的取消 pin 進行中營運者恢復：恢復在下架完成後執行，集合解除，Cluster 與配額帳都有該 CID', async () => {
    const h = await harness();
    const cid = h.contentCid('queue restore during unpin');
    h.seedPin(UPLOADER, cid);
    const held = h.cluster.holdUnpin(cid);
    const { noticeId, token } = await h.submit([cid]);
    const confirming = h.svc.confirmEmail(token);
    await held.sent;
    const restoring = h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.quiesce();
    held.release();

    await confirming;
    expect((await restoring).status).toBe('restored_after_counter');
    expect(await statusOf(h, noticeId)).toBe('restored_after_counter');
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    await h.round();
    expect(h.cluster.pins.get(cid)?.meta).toMatchObject({ signers: [UPLOADER], source: 'api' });
    expect(h.quota.snapshot().totalPins).toBe(1);
    await expectSetMatchesStore(h);
  });

  it('信箱確認的下架進行中執行下架重試：重試重新讀取案卷後略過，取消 pin 只送一次', async () => {
    const h = await harness();
    const cid = canonicalTestCid('queue sweep during confirm');
    h.seedPin(UPLOADER, cid);
    const held = h.cluster.holdUnpin(cid);
    const { noticeId, token } = await h.submit([cid]);
    const confirming = h.svc.confirmEmail(token);
    await held.sent;
    // 巡檢先列出 received 案件再排入案件佇列：等列出完成、排入佇列之後才放行下架。
    const listed = h.storeCalls.nextReturn('list');
    const sweeping = h.svc.sweepTakedowns(NOW);
    await listed;
    await h.quiesce();
    held.release();
    await Promise.all([confirming, sweeping]);

    const record = await h.svc.getNotice(noticeId);
    expect(record?.status).toBe('taken_down');
    expect(record?.decisionLog.filter((entry) => entry.action === 'take_down')).toHaveLength(1);
    expect(h.cluster.unpinCalls).toEqual([cid]);
    expect(h.mail.sentTo.filter((to) => to === 'agent@example.org')).toHaveLength(1);
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    await expectSetMatchesStore(h);
    h.expectGone(cid);
    await expectConsistent(h);
  });
});

describe('案件佇列的放行與清理', () => {
  it('前一個操作結束時下一個仍在執行：之後到的操作等它完成才讀取案卷', async () => {
    const h = await harness();
    const cid = h.contentCid('queue tail still running');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    // 第一個操作（恢復）停在法律狀態存檔。
    const heldPut = h.storeCalls.holdNext('put');
    const first = h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await heldPut.started;
    const second = h.svc.adminDecide(noticeId, 'reject', '不成立').catch((error: unknown) => error);
    await h.quiesce();
    const secondRead = h.storeCalls.holdNext('get');
    heldPut.release();
    expect((await first).status).toBe('restored_after_counter');
    await withinDeadline(secondRead.started, '第二個操作讀取案卷');

    const readsWhileSecondRuns = h.storeCalls.callCount('get');
    const third = h.svc.adminDecide(noticeId, 'reject', '不成立').catch((error: unknown) => error);
    await h.quiesce();
    expect(h.storeCalls.callCount('get')).toBe(readsWhileSecondRuns);

    secondRead.release();
    expect(await withinDeadline(second, '第二個操作')).toBeInstanceOf(DmcaInvalidTransitionError);
    expect(await withinDeadline(third, '第三個操作')).toBeInstanceOf(DmcaInvalidTransitionError);
    expect(h.storeCalls.callCount('get')).toBe(readsWhileSecondRuns + 1);
    expect(await statusOf(h, noticeId)).toBe('restored_after_counter');
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    await h.round();
    expect(h.cluster.pins.has(cid)).toBe(true);
    await expectConsistent(h);
  }, 10_000);

  it('操作在案件佇列內拋錯後，同一案件的下一個操作照常執行', async () => {
    const h = await harness();
    const cid = h.contentCid('queue continues after error');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);

    const failing = h.svc.adminDecide(noticeId, 'restore', '   ');
    const next = h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await expect(failing).rejects.toBeInstanceOf(DmcaInvalidReasonError);
    expect((await withinDeadline(next, '拋錯之後的恢復')).status).toBe('restored_after_counter');

    expect(await statusOf(h, noticeId)).toBe('restored_after_counter');
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    await h.round();
    expect(h.cluster.pins.has(cid)).toBe(true);
    await expectConsistent(h);
  }, 10_000);

  it('恢復存檔失敗後，同時送出的下一次恢復照常執行並成功', async () => {
    const h = await harness();
    const cid = h.contentCid('queue continues after write error');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);

    h.failNextPut();
    const failing = h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    const next = h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await expect(failing).rejects.toThrow('stub store write unavailable');
    expect((await withinDeadline(next, '存檔失敗之後的恢復')).status).toBe(
      'restored_after_counter',
    );

    // 第一次恢復的法律狀態存檔失敗；第二次恢復之後，排程器那一輪 re-pin 一次。
    expect(h.cluster.pinCalls).toEqual([]);
    await h.round();
    expect(h.cluster.pinCalls).toEqual([cid]);
    expect(await statusOf(h, noticeId)).toBe('restored_after_counter');
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    expect(h.cluster.pins.has(cid)).toBe(true);
    await expectConsistent(h);
  }, 10_000);
});

describe('各進入點輪到時重新讀取案卷', () => {
  it('同一確認 token 同時確認兩次：第二次回 undefined，下架記錄與營運通知信各一筆', async () => {
    const h = await harness();
    const cid = canonicalTestCid('confirm twice');
    h.seedPin(UPLOADER, cid);
    const { noticeId, token } = await h.submit([cid]);

    // 兩次確認都在第一次確認重新讀取案卷之前以 token 找到案卷。
    const firstFound = h.storeCalls.nextReturn('findByConfirmToken');
    const firstRead = h.storeCalls.holdNext('get');
    const first = h.svc.confirmEmail(token);
    await firstFound;
    await firstRead.started;
    const secondFound = h.storeCalls.nextReturn('findByConfirmToken');
    const second = h.svc.confirmEmail(token);
    await secondFound;
    firstRead.release();

    expect((await first)?.status).toBe('taken_down');
    expect(await second).toBeUndefined();
    const record = await h.svc.getNotice(noticeId);
    expect(record?.status).toBe('taken_down');
    expect(record?.decisionLog.filter((entry) => entry.action === 'take_down')).toHaveLength(1);
    expect(h.mail.sentTo.filter((to) => to === 'agent@example.org')).toHaveLength(1);
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    h.expectGone(cid);
    await expectConsistent(h);
  });

  it('營運者 hold 存檔進行中時自動恢復輪到：不恢復，案件維持下架與 hold', async () => {
    const h = await harness();
    const cid = h.contentCid('hold write during auto restore');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    await h.markRestoreEligible(noticeId);

    const holdWrite = h.storeCalls.holdNext('put');
    const holding = h.svc.adminDecide(
      noticeId,
      'hold',
      '訴訟程序進行中',
      'operator-sample',
      HOLD_EVIDENCE,
    );
    await holdWrite.started;
    const listed = h.storeCalls.nextReturn('list');
    const sweeping = h.svc.sweepCounterRestores(NOW);
    await listed;
    await h.quiesce();
    holdWrite.release();
    await Promise.all([holding, sweeping]);

    const record = await h.svc.getNotice(noticeId);
    expect(record?.status).toBe('taken_down');
    expect(record?.litigationNoticedAt).toBe(NOW);
    expect(h.cluster.pinCalls).toEqual([]);
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    h.expectGone(cid);
    await expectConsistent(h);
  });

  it('下架進行中提交有上傳者簽章的反通知：下架完成後受理並寫入等待期，之後的拒絕不適用', async () => {
    const h = await harness();
    const cid = h.contentCid('counter during takedown');
    h.seedPin(UPLOADER, cid);
    const held = h.cluster.holdUnpin(cid);
    const { noticeId, token } = await h.submit([cid]);
    const confirming = h.svc.confirmEmail(token);
    await held.sent;
    const countering = h.counter(noticeId, [cid], true).catch((error: unknown) => error);
    const rejecting = h.svc
      .adminDecide(noticeId, 'reject', '不成立')
      .catch((error: unknown) => error);
    await h.quiesce();
    held.release();

    expect((await confirming)?.status).toBe('taken_down');
    const result = await countering;
    expect(result).toMatchObject({
      status: 'received',
      identityStatus: 'verified-uploader-signature',
    });
    expect(await rejecting).toBeInstanceOf(DmcaInvalidTransitionError);
    const original = await h.svc.getNotice(noticeId);
    expect(original?.status).toBe('taken_down');
    expect(original?.waitingPeriodEndDate).toBeGreaterThan(NOW);
    expect(original?.waitingPeriodEndDate).toBe(
      (result as SubmitCounterResult).waitingPeriodEndDate,
    );
    expect(original?.restorationEligibleAt).toBeGreaterThan(NOW);
    expect(counterDeliveries(h)).toHaveLength(1);
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    h.expectGone(cid);
    await expectConsistent(h);
  });

  it('原通知恢復進行中時營運者接受人工身分：回不適用，原案卷維持已恢復', async () => {
    const h = await harness();
    const cid = h.contentCid('identity accept during restore');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    const { counterNoticeId } = await h.counter(noticeId, [cid], false);

    // 恢復停在法律狀態存檔。
    const heldPut = h.storeCalls.holdNext('put');
    const restoring = h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await heldPut.started;
    const accepting = h.svc
      .adminIdentityDecide(counterNoticeId, 'accept', '身分已核對')
      .catch((error: unknown) => error);
    await h.quiesce();
    heldPut.release();

    expect((await restoring).status).toBe('restored_after_counter');
    await h.round();
    expect(await accepting).toBeInstanceOf(DmcaCounterNotEligibleError);
    const original = await h.svc.getNotice(noticeId);
    expect(original?.status).toBe('restored_after_counter');
    expect(original?.waitingPeriodEndDate).toBeUndefined();
    const counter = await h.svc.getNotice(counterNoticeId);
    expect(counter?.status).toBe('pending-identity-review');
    expect(counter?.counterIdentityStatus).toBe('pending-identity-review');
    expect(counterDeliveries(h)).toEqual([]);
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    expect(h.cluster.pins.has(cid)).toBe(true);
    await expectConsistent(h);
  });

  it('反通知交付寄送進行中時交付巡檢輪到：交付只發生一次，反通知記為已交付', async () => {
    const h = await harness();
    const cid = h.contentCid('delivery sweep during submit');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);

    const send = h.mail.holdNextSend();
    const countering = h.counter(noticeId, [cid], true);
    await send.started;
    const listed = h.storeCalls.nextReturn('list');
    const sweeping = h.svc.sweepCounterDeliveries(NOW);
    await listed;
    await h.quiesce();
    send.release();
    const { counterNoticeId } = await countering;
    await sweeping;

    expect(counterDeliveries(h)).toHaveLength(1);
    const counter = await h.svc.getNotice(counterNoticeId);
    expect(counter?.counterDeliveryStatus).toBe('delivered');
    expect(counter?.counterDeliveryAttemptCount).toBe(1);
    expect(await statusOf(h, noticeId)).toBe('taken_down');
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    h.expectGone(cid);
    await expectConsistent(h);
  });

  it('信箱確認時無法列出 Cluster 的 pin：案卷為 received、集合擋住且與重建一致；下架重試完成下架', async () => {
    const h = await harness();
    const cid = canonicalTestCid('confirm lookup unavailable');
    h.seedPin(UPLOADER, cid);
    const { noticeId, token } = await h.submit([cid]);

    h.cluster.failList();
    await expect(h.svc.confirmEmail(token)).rejects.toThrow('model listing unavailable');
    expect(await statusOf(h, noticeId)).toBe('received');
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    await expectSetMatchesStore(h);
    expect(await h.pin(OTHER, cid)).toEqual(TAKEN_DOWN);

    await h.svc.sweepTakedowns(NOW);
    expect(await statusOf(h, noticeId)).toBe('taken_down');
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    h.expectGone(cid);
    await expectConsistent(h);
  });
});

describe('解除阻擋排在案卷存檔成功之後', () => {
  it('營運者拒絕而存檔失敗：集合仍擋住，案卷維持 received', async () => {
    const h = await harness();
    const cid = canonicalTestCid('reject write fails');
    h.seedPin(UPLOADER, cid);
    h.cluster.failUnpin(cid, 500);
    const noticeId = await h.takedown([cid]);
    expect(await statusOf(h, noticeId)).toBe('received');

    h.failNextPut();
    await expect(h.svc.adminDecide(noticeId, 'reject', '不成立')).rejects.toThrow(
      'stub store write unavailable',
    );
    expect(await statusOf(h, noticeId)).toBe('received');
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    await expectSetMatchesStore(h);
    expect(await h.pin(OTHER, cid)).toEqual(TAKEN_DOWN);
  });

  it('恢復的法律狀態存檔失敗：不 re-pin，案卷維持下架、集合擋住、Cluster 與配額帳都沒有該 CID；之後重試恢復成功', async () => {
    const h = await harness();
    const cid = h.contentCid('restore write fails');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);

    h.failNextPut();
    await expect(h.svc.adminDecide(noticeId, 'restore', '反通知期滿')).rejects.toThrow(
      'stub store write unavailable',
    );
    expect(h.cluster.pinCalls).toEqual([]);
    expect(await statusOf(h, noticeId)).toBe('taken_down');
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    h.expectGone(cid);
    await expectSetMatchesStore(h);
    expectBlockedAbsent(h);

    const restored = await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    expect(restored.status).toBe('restored_after_counter');
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    await h.round();
    expect(resourcesOf(await h.svc.getNotice(noticeId))[cid]).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
    });
    expect(h.cluster.pins.has(cid)).toBe(true);
    expect(h.quota.snapshot().totalPins).toBe(1);
    await expectConsistent(h);
  });

  it('re-pin 之後資源狀態存檔失敗：法律狀態已解除、pin 保留；退避間隔之後以記憶體中的結果存檔，不重複 pin 與入帳', async () => {
    const h = await harness();
    const cid = h.contentCid('restore resource write fails');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);

    h.failNextPut(1);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const restored = await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    expect(restored.status).toBe('restored_after_counter');
    await h.round();
    expect(warn).toHaveBeenCalledTimes(1);
    const stored = await h.svc.getNotice(noticeId);
    expect(stored?.status).toBe('restored_after_counter');
    expect(resourcesOf(stored)[cid]).toMatchObject({
      status: 'restoring',
      retryReason: 'not-attempted',
    });
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    expect(h.cluster.pins.get(cid)?.meta).toMatchObject({ signers: [UPLOADER], source: 'api' });
    await expectConsistent(h);

    // 延後時刻之前的一輪不處理這張案件。
    expect(await h.svc.nextRestoreRetryAt()).toBe(NOW + DMCA_RESTORE_RETRY_BASE_MS);
    const puts = h.storeCalls.callCount('put');
    await h.round(NOW + DMCA_RESTORE_RETRY_BASE_MS - 1);
    expect(h.storeCalls.callCount('put')).toBe(puts);

    await h.round(NOW + DMCA_RESTORE_RETRY_BASE_MS);
    expect(resourcesOf(await h.svc.getNotice(noticeId))[cid]).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
      restoreAttempts: 1,
    });
    expect(h.cluster.pinCalls).toEqual([cid]);
    expect(h.quota.snapshot().totalPins).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
    await expectConsistent(h);
  });

  it('re-pin 之後資源狀態存檔失敗而重新啟動：重試判定已恢復，該 CID 的 pin 與入帳各一次', async () => {
    const h = await harness();
    const cid = h.contentCid('restore resource write fails then restart');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    const commit = vi.spyOn(h.quota, 'commit');
    const commitsOf = (target: string): number =>
      commit.mock.calls.filter(([, record]) => record.cid === target).length;

    h.failNextPut(1);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();
    expect(resourcesOf(await h.svc.getNotice(noticeId))[cid]).toMatchObject({
      retryReason: 'not-attempted',
    });

    const restarted = await harness(h);
    await restarted.svc.rebuildTakedowns();
    await restarted.round();
    expect(resourcesOf(await restarted.svc.getNotice(noticeId))[cid]?.status).toBe('restored');
    expect(h.cluster.pinCalls.filter((called) => called === cid)).toHaveLength(1);
    expect(commitsOf(cid)).toBe(1);
    await expectConsistent(restarted);
  });

  it('多 CID 恢復中途有一筆 Cluster 失敗：已 re-pin 的保留，失敗的恢復中；重試完成後兩筆都已恢復', async () => {
    const h = await harness();
    const first = h.contentCid('restore partial first');
    const second = h.contentCid('restore partial second');
    h.seedPin(UPLOADER, first);
    h.seedPin(UPLOADER, second);
    const noticeId = await h.takedown([first, second]);
    h.cluster.failPin(second, 500);

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const decided = await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    expect(decided.status).toBe('restored_after_counter');
    await h.round();
    const restored = (await h.svc.getNotice(noticeId))!;
    expect(resourcesOf(restored)[first]).toMatchObject({ status: 'restored' });
    expect(resourcesOf(restored)[second]).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-failed',
      restoreAttempts: 1,
    });
    expect((await h.svc.adminGet(noticeId))?.resourceAvailability).toBe('restoring');
    expect(h.takedowns.isTakenDown(first)).toBe(false);
    expect(h.takedowns.isTakenDown(second)).toBe(false);
    expect(h.cluster.pins.has(first)).toBe(true);
    expect(h.cluster.pins.has(second)).toBe(false);
    await expectConsistent(h);

    await h.round(NOW + DMCA_RESTORE_RETRY_BASE_MS);
    const record = await h.svc.getNotice(noticeId);
    expect(resourcesOf(record)[second]).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
      restoreAttempts: 2,
    });
    expect((await h.svc.adminGet(noticeId))?.resourceAvailability).toBe('available');
    expect(h.cluster.pinCalls.filter((cid) => cid === first)).toEqual([first]);
    expect(h.cluster.pinCalls.filter((cid) => cid === second)).toEqual([second, second]);
    await expectConsistent(h);
  });

  it('多 CID 全部 re-pin 之後資源狀態存檔失敗：pin 都保留，延後時刻到時兩筆以記憶體中的結果存檔、pin 次數不變', async () => {
    const h = await harness();
    const first = h.contentCid('restore all then write fails first');
    const second = h.contentCid('restore all then write fails second');
    h.seedPin(UPLOADER, first);
    h.seedPin(UPLOADER, second);
    const noticeId = await h.takedown([first, second]);

    h.failNextPut(1);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await h.svc.adminDecide(noticeId, 'restore', '反通知期滿')).status).toBe(
      'restored_after_counter',
    );
    await h.round();
    expect([...h.cluster.pinCalls].sort()).toEqual([first, second].sort());
    expect(h.quota.snapshot().totalPins).toBe(2);
    await expectConsistent(h);

    await h.round(NOW + DMCA_RESTORE_RETRY_BASE_MS);
    const record = await h.svc.getNotice(noticeId);
    expect(resourcesOf(record)[first]).toMatchObject({ outcome: 'repinned' });
    expect(resourcesOf(record)[second]).toMatchObject({ outcome: 'repinned' });
    expect(h.cluster.pinCalls).toHaveLength(2);
    expect(h.quota.snapshot().totalPins).toBe(2);
    await expectConsistent(h);
  });
});

describe('恢復與其他案件的下架交錯', () => {
  it.each(['on-send', 'on-resolve'] as const)(
    '恢復的 re-pin 期間另一張通知下架同一 CID（Cluster 處理順序 %s）：取消這次 re-pin、不入帳',
    async (applyPin) => {
      const h = await harness();
      const cid = h.contentCid(`restore overlap ${applyPin}`);
      h.seedPin(UPLOADER, cid);
      const first = await h.takedown([cid]);
      const held = h.cluster.holdPin(cid, applyPin);
      expect((await h.svc.adminDecide(first, 'restore', '反通知期滿')).status).toBe(
        'restored_after_counter',
      );
      const restoring = h.round();
      await held.sent;
      const takingDown = h.takedown([cid]);
      await vi.waitFor(() => expect(h.takedowns.isTakenDown(cid)).toBe(true));
      held.release();

      await restoring;
      expect(await statusOf(h, await takingDown)).toBe('taken_down');
      const restored = await h.svc.getNotice(first);
      expect(resourcesOf(restored)[cid]).toMatchObject({
        status: 'restoring',
        retryReason: 'blocked-by-other-notice',
      });
      expect(h.takedowns.isTakenDown(cid)).toBe(true);
      h.expectGone(cid);
      await expectSetMatchesStore(h);
      await expectConsistent(h);
    },
  );
});
