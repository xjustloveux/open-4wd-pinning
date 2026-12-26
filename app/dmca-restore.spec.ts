/**
 * DMCA 恢復：法律狀態與資源狀態分開。真的 DMCA 服務（level 案卷 store）、真的下架執行器與配額帳，
 * 加上 Cluster pinset 的記憶體模型、可控的 Kubo 替身與手動觸發的重試計時器。不開 HTTP 伺服器，
 * 時序以手動觸發的計時器、可控 promise 與替身控制，不依賴實際經過的時間。解除法律阻擋只寫案卷與
 * 集合，各 CID 的嘗試由排程器的一輪進行（測試以 `round()` 或觸發計時器驅動）。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runPinFlow, type PinExecutor, type PinFlowDeps } from '../api';
import { emptyDerivedState } from '../core';
import {
  createDmcaLifecycleExecutor,
  createDmcaService,
  createNoticeStore,
  DMCA_RESTORE_RETRY_BASE_MS,
  DMCA_RESTORE_RETRY_MAX_MS,
  DMCA_RESTORE_RETRY_MIN_DELAY_MS,
  DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS,
  DmcaTakedownSet,
  type DmcaCidResource,
  type DmcaRestoreTimer,
  type DmcaService,
  type InfringingContentItem,
  type NoticeStore,
} from '../dmca';
import {
  createCapturingMailer,
  resourcesOf,
  TEST_OBSERVATION,
  validNotice,
  withdrawnPinOf,
} from '../dmca/dmca.test-support';
import {
  createUnfinishedPins,
  KuboClientError,
  type KuboClient,
  type PinMeta,
  type PinRecord,
  type QuotaLedger,
} from '../pinning';
import { createClusterModel, type ClusterModel } from '../pinning/cluster-model.test-support';
import { kuboBlockNotFoundError } from '../pinning/kubo-not-found.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import { RequestTimeoutError } from '../pinning/request-timeout';
import { canonicalTestCid } from '../scripts/cid-spellings.test-support';

const NOW = 1_700_000_000_000;
const UPLOADER = 'uploader-peer-sample';
const OTHER = 'other-peer-sample';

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

/** 手動觸發的重試計時器：記下每次排程，測試以 {@link ManualTimer.fire} 觸發目前排定的那一個。 */
interface ManualTimer extends DmcaRestoreTimer {
  /** 每次排程的等待時間，依排程順序。 */
  readonly delays: number[];
  /** 目前排定、未觸發也未取消的那一個的等待時間。 */
  armedDelay(): number | undefined;
  /** 觸發目前排定的那一個，等這一輪重試處理完。 */
  fire(): Promise<void>;
}

function manualTimer(): ManualTimer {
  const delays: number[] = [];
  const entries: { callback: () => Promise<void>; delayMs: number; done: boolean }[] = [];
  const armed = () => entries.filter((entry) => !entry.done);
  return {
    delays,
    set(callback, delayMs) {
      delays.push(delayMs);
      const entry = { callback, delayMs, done: false };
      entries.push(entry);
      return entry;
    },
    clear(handle) {
      (handle as { done: boolean }).done = true;
    },
    armedDelay() {
      const pending = armed();
      expect(pending.length).toBeLessThanOrEqual(1);
      return pending[0]?.delayMs;
    },
    async fire() {
      const pending = armed();
      expect(pending).toHaveLength(1);
      pending[0]!.done = true;
      await pending[0]!.callback();
    },
  };
}

interface Harness {
  readonly cluster: ClusterModel;
  readonly quota: QuotaLedger;
  readonly takedowns: DmcaTakedownSet;
  readonly store: NoticeStore;
  readonly svc: DmcaService;
  readonly timer: ManualTimer;
  /** Kubo 替身每個 CID 的 blockGet 次數。 */
  readonly blockGets: Map<string, number>;
  now(): number;
  advance(ms: number): void;
  /**
   * 排程器的一輪：以目前時刻執行計時器回呼所做的同一個處理（{@link DmcaService.retryDueRestores}），
   * 不經計時器。
   */
  round(): Promise<void>;
  /** 該 CID 經 `quota.commit` 入帳的次數（恢復與一般 pin 流程都算）。 */
  commitsOf(cid: string): number;
  /** 標籤對應的 raw CID，並把它的位元組放進本機 Kubo 替身。 */
  content(label: string): string;
  /** 讓下一次對該 CID 的 blockGet 拋出指定錯誤。 */
  failNextBlockGet(cid: string, error: unknown): void;
  /** 讓下一次對該 CID 的 blockGet 停住：`reached` 在 blockGet 被呼叫時 resolve，`release` 放行。 */
  holdNextBlockGet(cid: string): { readonly reached: Promise<void>; release(): void };
  /** 從本機 Kubo 替身移除該 CID 的位元組（之後 Kubo 回報本機沒有）。 */
  drop(cid: string): void;
  /** 把該 CID 的位元組換成與 CID 不符的內容。 */
  corrupt(cid: string): void;
  /** 在 Cluster 與配額帳放一筆既有的 API pin。 */
  seedPin(signer: string, cid: string): void;
  /** 提交並確認一張列出 `cids` 的通知（確認即下架），回傳案號。 */
  takedown(cids: readonly string[]): Promise<string>;
  /** 把已下架案件的反通知等待期設成已到期。 */
  markRestoreEligible(noticeId: string): Promise<void>;
  /** 以指定 signer 經一般 pin 流程 pin 一個 CID。 */
  pin(signer: string, cid: string): ReturnType<typeof runPinFlow>;
  /** CID 在案卷中的資源狀態。 */
  resourceOf(noticeId: string, cid: string): Promise<DmcaCidResource | undefined>;
  /** 以同一份案卷、Cluster 與配額帳建立重新啟動的服務（新的集合與計時器）。 */
  restart(): Promise<Harness>;
}

async function harness(
  limits = { perSignerMaxPins: 100, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 },
  shared?: {
    readonly store: NoticeStore;
    readonly cluster: ClusterModel;
    readonly quota: QuotaLedger;
    readonly stored: Map<string, Uint8Array>;
    readonly clock: { value: number };
    readonly commitCalls: string[];
  },
): Promise<Harness> {
  let store: NoticeStore;
  if (shared === undefined) {
    const dir = await mkdtemp(join(tmpdir(), 'dmca-restore-'));
    store = createNoticeStore(join(dir, 'dmca-notices'));
    openStores.push({ store, dir });
  } else {
    store = shared.store;
  }
  const cluster = shared?.cluster ?? createClusterModel();
  const quota = shared?.quota ?? availableQuotaLedger(limits);
  const stored = shared?.stored ?? new Map<string, Uint8Array>();
  const clock = shared?.clock ?? { value: NOW };
  const commitCalls = shared?.commitCalls ?? [];
  if (shared === undefined) {
    const commit = quota.commit.bind(quota);
    quota.commit = (reservationId, record, blocks) => {
      commitCalls.push(record.cid);
      commit(reservationId, record, blocks);
    };
  }
  const blockFailures = new Map<string, unknown>();
  const blockGets = new Map<string, number>();
  const blockHolds = new Map<string, { reached: () => void; gate: Promise<void> }>();
  const kubo: KuboClient = {
    async blockPut(): Promise<never> {
      throw new Error('not used');
    },
    async hasBlock(cid) {
      return stored.has(cid);
    },
    async blockGet(cid) {
      blockGets.set(cid, (blockGets.get(cid) ?? 0) + 1);
      const hold = blockHolds.get(cid);
      if (hold !== undefined) {
        blockHolds.delete(cid);
        hold.reached();
        await hold.gate;
      }
      if (blockFailures.has(cid)) {
        const error = blockFailures.get(cid);
        blockFailures.delete(cid);
        throw error;
      }
      const bytes = stored.get(cid);
      if (bytes === undefined) throw kuboBlockNotFoundError(cid);
      return bytes;
    },
    async stats() {
      return { repoSizeBytes: 0, availableBytes: 0 };
    },
  };
  const takedowns = new DmcaTakedownSet();
  const timer = manualTimer();
  const mail = createCapturingMailer();
  const unfinished = createUnfinishedPins({ cluster, quota });
  const svc = createDmcaService({
    store,
    mailer: mail,
    executor: createDmcaLifecycleExecutor({
      unfinished,
      cluster,
      kubo,
      quota,
      currentState: emptyDerivedState,
    }),
    clock: { now: () => clock.value },
    takedowns,
    isBlacklisted: () => false,
    isRetired: () => false,
    agentEmail: 'agent@example.org',
    restoreTimer: timer,
  });
  const sizeOf = (cid: string): number => stored.get(cid)?.byteLength ?? 1;
  const pinExecutor: PinExecutor = {
    async preparePin({ cid, onContent }) {
      onContent(cid);
      return {
        logicalSizeBytes: sizeOf(cid),
        blocks: [{ cid, sizeBytes: sizeOf(cid) }],
        content: cid,
      };
    },
    async unpin() {
      throw new Error('not used');
    },
  };
  const deps: PinFlowDeps = {
    quota,
    cluster,
    kubo: { hasBlock: async () => true },
    denyList: { isBlacklisted: () => false, isRetired: () => false },
    takedowns,
    pinExecutor,
    unfinished,
    pinTimeoutMs: 5_000,
  };
  let emailSeq = 0;
  const h: Harness = {
    cluster,
    quota,
    takedowns,
    store,
    svc,
    timer,
    blockGets,
    now: () => clock.value,
    advance(ms) {
      clock.value += ms;
    },
    round() {
      return svc.retryDueRestores(clock.value);
    },
    commitsOf(cid) {
      return commitCalls.filter((committed) => committed === cid).length;
    },
    holdNextBlockGet(cid) {
      let reached!: () => void;
      let release!: () => void;
      const reachedPromise = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      blockHolds.set(cid, { reached, gate });
      return { reached: reachedPromise, release };
    },
    content(label) {
      const cid = canonicalTestCid(label);
      stored.set(cid, new TextEncoder().encode(label));
      return cid;
    },
    failNextBlockGet(cid, error) {
      blockFailures.set(cid, error);
    },
    drop(cid) {
      stored.delete(cid);
    },
    corrupt(cid) {
      stored.set(cid, new TextEncoder().encode(`different bytes for ${cid}`));
    },
    seedPin(signer, cid) {
      const meta: PinMeta = {
        category: 'part',
        signers: [signer],
        source: 'api',
        logicalSizeBytes: sizeOf(cid),
      };
      cluster.pins.set(cid, { cid, meta });
      quota.recordPin({ cid, meta }, [{ cid, sizeBytes: sizeOf(cid) }]);
    },
    async takedown(cids) {
      emailSeq += 1;
      const notice = validNotice(`claimant${String(emailSeq)}@example.org`);
      notice.infringingContent = cids.map((cid): InfringingContentItem => ({
        type: 'part',
        cid,
        url: `https://example.org/part/${cid}`,
        description: 'listed content',
      }));
      const { noticeId } = await svc.submitNotice(notice, TEST_OBSERVATION);
      // 確認時的下架失敗留給測試以案件狀態判斷。
      await svc.confirmEmail(mail.lastConfirmToken()).catch(() => undefined);
      return noticeId;
    },
    async markRestoreEligible(noticeId) {
      const record = await store.get(noticeId);
      if (record === undefined) throw new Error(`notice not stored: ${noticeId}`);
      record.restorationEligibleAt = clock.value - 2;
      record.waitingPeriodEndDate = clock.value - 1;
      await store.put(record);
    },
    pin(signer, cid) {
      return runPinFlow(deps, { signer, cid, category: 'part', sizeHintBytes: sizeOf(cid) });
    },
    async resourceOf(noticeId, cid) {
      return resourcesOf(await store.get(noticeId))[cid];
    },
    async restart() {
      const restarted = await harness(limits, {
        store,
        cluster,
        quota,
        stored,
        clock,
        commitCalls,
      });
      await restarted.svc.rebuildTakedowns();
      return restarted;
    },
  };
  return h;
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
  for (const cid of pinned) {
    expect(h.quota.hasPin(cid)).toBe(true);
    expect(h.quota.physicalSizeBytesFor(cid)).toBeGreaterThan(0);
  }
  for (const cid of blocked) {
    expect(h.quota.hasPin(cid)).toBe(false);
    const probe = h.quota.reserve({ cid, logicalSizeBytes: 1, physicalSizeBytes: 1 });
    expect(probe.allowed).toBe(true);
    if (probe.allowed) h.quota.release(probe.reservationId);
  }
}

const pinCallsOf = (h: Harness, cid: string): number =>
  h.cluster.pinCalls.filter((called) => called === cid).length;

/** 一種暫時錯誤：在恢復前安排，回傳排除它的動作。 */
interface TransientCase {
  readonly label: string;
  readonly reason: string;
  arrange(h: Harness, cid: string): () => void;
}

const TRANSIENT_CASES: readonly TransientCase[] = [
  {
    label: 'Kubo 逾時',
    reason: 'content-check-failed',
    arrange(h, cid) {
      h.failNextBlockGet(cid, new RequestTimeoutError('kubo', 'POST /api/v0/block/get', 30_000));
      return () => undefined;
    },
  },
  {
    label: 'Kubo 回 500（不是本機沒有）',
    reason: 'content-check-failed',
    arrange(h, cid) {
      h.failNextBlockGet(
        cid,
        new KuboClientError(
          '/api/v0/block/get',
          500,
          JSON.stringify({ Message: 'sample datastore failure', Code: 0, Type: 'error' }),
        ),
      );
      return () => undefined;
    },
  },
  {
    label: 'Kubo 網路錯誤',
    reason: 'content-check-failed',
    arrange(h, cid) {
      h.failNextBlockGet(cid, new TypeError('fetch failed'));
      return () => undefined;
    },
  },
  {
    label: 'Cluster 查詢 pin 記錄失敗',
    reason: 'pin-record-check-failed',
    arrange(h, cid) {
      h.cluster.failGet(cid);
      return () => undefined;
    },
  },
  {
    label: 'Cluster pin 回 500',
    reason: 'pin-failed',
    arrange(h, cid) {
      h.cluster.failPin(cid, 500);
      return () => undefined;
    },
  },
  {
    label: '配額拒絕（signer 件數已滿）',
    reason: 'quota-rejected',
    arrange(h) {
      const fillers = [h.content('restore filler one'), h.content('restore filler two')];
      for (const filler of fillers) h.seedPin(UPLOADER, filler);
      return () => {
        h.cluster.pins.delete(fillers[0]!);
        h.quota.recordUnpin(fillers[0]!);
      };
    },
  },
];

const HOLD_EVIDENCE = {
  proceeding: 'us-federal-court',
  reference: 'Example Studio v. Sample Uploader',
  receivedAt: NOW - 10,
} as const;

/** 自動恢復待重試期間，案件變成不符合自動恢復條件的一種情形。 */
interface AutoLiftNoLongerEligibleCase {
  readonly label: string;
  apply(h: Harness, noticeId: string): Promise<void>;
  /** 到期那一輪之後的案卷。 */
  expectRecord(record: Awaited<ReturnType<NoticeStore['get']>>): void;
}

const AUTO_LIFT_NO_LONGER_ELIGIBLE: readonly AutoLiftNoLongerEligibleCase[] = [
  {
    label: '營運者 hold',
    async apply(h, noticeId) {
      await h.svc.adminDecide(noticeId, 'hold', '訴訟程序', 'operator', HOLD_EVIDENCE);
    },
    expectRecord(record) {
      expect(record?.status).toBe('taken_down');
      expect(record?.decisionLog.map((entry) => entry.action)).not.toContain('restore');
    },
  },
  {
    label: '案卷被移除',
    async apply(h, noticeId) {
      await h.store.delete(noticeId);
    },
    expectRecord(record) {
      expect(record).toBeUndefined();
    },
  },
];

describe('恢復：法律狀態解除不受 Kubo 與 Cluster 暫時錯誤影響', () => {
  for (const trigger of ['自動恢復', '營運者 restore'] as const) {
    it.each(TRANSIENT_CASES)(
      `${trigger} 遇到 $label：法律狀態與集合已解除、CID 恢復中，重試成功後已恢復`,
      async (testCase) => {
        const h = await harness({ perSignerMaxPins: 2, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 });
        const cid = h.content(`transient ${trigger} ${testCase.label}`);
        h.seedPin(UPLOADER, cid);
        const noticeId = await h.takedown([cid]);
        expect(await h.store.countNotRestoredTakedowns(UPLOADER)).toBe(1);
        const heal = testCase.arrange(h, cid);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        if (trigger === '自動恢復') {
          await h.markRestoreEligible(noticeId);
          await h.svc.sweepCounterRestores(h.now());
        } else {
          const decided = await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
          expect(decided.status).toBe('restored_after_counter');
        }
        // 解除法律阻擋時不做 re-pin：各 CID 恢復中、立即到期，由排程器的下一輪嘗試。
        expect(await h.resourceOf(noticeId, cid)).toEqual({
          status: 'restoring',
          updatedAt: h.now(),
          statusChangedAt: h.now(),
          restoreAttempts: 0,
          nextAttemptAt: h.now(),
          retryReason: 'not-attempted',
        });
        expect(h.blockGets.get(cid)).toBeUndefined();
        await h.round();

        const record = await h.store.get(noticeId);
        expect(record?.status).toBe('restored_after_counter');
        expect(record?.decisionLog.at(-1)?.action).toBe('restore');
        expect(h.takedowns.isTakenDown(cid)).toBe(false);
        expect(await h.store.countNotRestoredTakedowns(UPLOADER)).toBe(0);
        expect(resourcesOf(record)[cid]).toEqual({
          status: 'restoring',
          updatedAt: h.now(),
          statusChangedAt: h.now(),
          restoreAttempts: 1,
          nextAttemptAt: h.now() + DMCA_RESTORE_RETRY_BASE_MS,
          retryReason: testCase.reason,
        });
        expect((await h.svc.adminGet(noticeId))?.resourceAvailability).toBe('restoring');
        expect(h.cluster.pins.has(cid)).toBe(false);
        expect(warn).toHaveBeenCalledTimes(1);
        await expectConsistent(h);

        heal();
        h.advance(DMCA_RESTORE_RETRY_BASE_MS);
        await h.round();
        expect(await h.resourceOf(noticeId, cid)).toMatchObject({
          status: 'restored',
          outcome: 'repinned',
          restoreAttempts: 2,
        });
        expect((await h.svc.adminGet(noticeId))?.resourceAvailability).toBe('available');
        expect(h.cluster.pins.get(cid)?.meta).toMatchObject({ signers: [UPLOADER], source: 'api' });
        expect(pinCallsOf(h, cid)).toBe(testCase.reason === 'pin-failed' ? 2 : 1);
        expect(h.commitsOf(cid)).toBe(1);
        expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
        await expectConsistent(h);
      },
    );
  }

  it('營運者 restore 的回應在法律狀態存檔後回傳：各 CID 恢復中、未嘗試，Kubo 與 Cluster 都還沒被呼叫', async () => {
    const h = await harness();
    const cid = h.content('operator response restoring');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    await h.svc.startRestoreRetries();
    const held = h.holdNextBlockGet(cid);

    const decided = await h.svc.adminDecide(noticeId, 'restore', '明顯誤判');
    expect(decided.status).toBe('restored_after_counter');
    expect(resourcesOf(decided)).toEqual({
      [cid]: {
        status: 'restoring',
        updatedAt: h.now(),
        statusChangedAt: h.now(),
        restoreAttempts: 0,
        nextAttemptAt: h.now(),
        retryReason: 'not-attempted',
      },
    });
    const detail = await h.svc.adminGet(noticeId);
    expect(detail?.resourceAvailability).toBe('restoring');
    expect(h.blockGets.get(cid)).toBeUndefined();
    expect(h.cluster.pinCalls).toEqual([]);
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);

    // 排程器那一輪停在 Kubo 時，營運者端已拿到回應；放行後那一輪完成 re-pin。
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    const round = h.timer.fire();
    await held.reached;
    expect((await h.resourceOf(noticeId, cid))?.status).toBe('restoring');
    held.release();
    await round;
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
      restoreAttempts: 1,
    });
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    expect(h.timer.armedDelay()).toBeUndefined();
    await expectConsistent(h);
  });

  it('自動恢復先解除全部到期案件的法律狀態，不等任何 CID 的嘗試；之後由排程器逐案嘗試', async () => {
    const h = await harness();
    const first = h.content('auto lift first');
    const second = h.content('auto lift second');
    h.seedPin(UPLOADER, first);
    h.seedPin(UPLOADER, second);
    const a = await h.takedown([first]);
    const b = await h.takedown([second]);
    await h.markRestoreEligible(a);
    await h.markRestoreEligible(b);
    await h.svc.startRestoreRetries();
    const held = h.holdNextBlockGet(first);

    await h.svc.sweepCounterRestores(h.now());
    for (const [noticeId, cid] of [
      [a, first],
      [b, second],
    ] as const) {
      expect((await h.store.get(noticeId))?.status).toBe('restored_after_counter');
      expect(await h.resourceOf(noticeId, cid)).toMatchObject({
        status: 'restoring',
        retryReason: 'not-attempted',
      });
      expect(h.takedowns.isTakenDown(cid)).toBe(false);
    }
    expect(h.blockGets.size).toBe(0);
    expect(await h.store.countNotRestoredTakedowns(UPLOADER)).toBe(0);

    h.advance(h.timer.armedDelay()!);
    const round = h.timer.fire();
    await held.reached;
    held.release();
    await round;
    expect(await h.resourceOf(a, first)).toMatchObject({ status: 'restored', outcome: 'repinned' });
    expect(await h.resourceOf(b, second)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
    });
    expect(h.commitsOf(first)).toBe(1);
    expect(h.commitsOf(second)).toBe(1);
    await expectConsistent(h);
  });

  it('自動恢復的法律狀態存檔失敗：依退避間隔由計時器再解除，不等下一次每日巡檢；記錄不重複', async () => {
    const h = await harness();
    const cid = h.content('auto lift save failure');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    await h.markRestoreEligible(noticeId);
    await h.svc.startRestoreRetries();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const put = h.store.put.bind(h.store);
    let failingPuts = 2;
    h.store.put = async (record) => {
      if (failingPuts > 0) {
        failingPuts -= 1;
        throw new Error('notice store unavailable');
      }
      await put(record);
    };

    await h.svc.sweepCounterRestores(h.now());
    expect((await h.store.get(noticeId))?.status).toBe('taken_down');
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS);
    expect(await h.svc.nextRestoreRetryAt()).toBe(h.now() + DMCA_RESTORE_RETRY_BASE_MS);
    expect(warn).toHaveBeenCalledTimes(1);

    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.timer.fire();
    expect((await h.store.get(noticeId))?.status).toBe('taken_down');
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS * 2);
    expect(warn).toHaveBeenCalledTimes(1);

    h.advance(DMCA_RESTORE_RETRY_BASE_MS * 2);
    await h.timer.fire();
    const record = await h.store.get(noticeId);
    expect(record?.status).toBe('restored_after_counter');
    expect(record?.decisionLog.at(-1)).toMatchObject({
      action: 'restore',
      operatorId: 'system:auto-restore',
    });
    // 解除的同一輪就對 CID 進行第一次嘗試。
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
      restoreAttempts: 1,
    });
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
    // 解除時排的那一輪照常觸發，沒有到期的工作。
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect(h.timer.armedDelay()).toBeUndefined();
    expect(Math.min(...h.timer.delays)).toBeGreaterThanOrEqual(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    await expectConsistent(h);
  });
});

describe('恢復：確定不在、內容不合格與無法自動恢復是終態', () => {
  it('Kubo 明確回報本機沒有：確定不在，之後不排程重試', async () => {
    const h = await harness();
    const cid = h.content('restore not found locally');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    h.drop(cid);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toEqual({
      status: 'absent',
      updatedAt: h.now(),
      statusChangedAt: h.now(),
      restoreAttempts: 1,
      outcome: 'not-found-locally',
    });
    expect((await h.svc.adminGet(noticeId))?.resourceAvailability).toBe('missing');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();

    const reads = h.blockGets.get(cid);
    h.advance(DMCA_RESTORE_RETRY_MAX_MS);
    await h.svc.retryDueRestores(h.now());
    expect(h.blockGets.get(cid)).toBe(reads);
    expect(h.cluster.pinCalls).toEqual([]);
    await expectConsistent(h);
  });

  it('內容與 CID 不符：確定不在（內容不合格），之後不排程重試', async () => {
    const h = await harness();
    const cid = h.content('restore invalid content');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    h.corrupt(cid);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'absent',
      outcome: 'invalid-content',
    });
    expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
    expect(h.cluster.pinCalls).toEqual([]);
    await expectConsistent(h);
  });

  it('下架時沒有留下 pin 記錄：無法自動恢復，不查 Kubo 與 Cluster、之後不排程重試', async () => {
    const h = await harness();
    const cid = h.content('restore without pin record');
    const noticeId = await h.takedown([cid]);
    expect((await h.store.get(noticeId))?.pinsByContent).toEqual({ [cid]: [] });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'unrestorable',
      outcome: 'pin-metadata-missing',
    });
    expect(h.blockGets.get(cid)).toBeUndefined();
    expect(h.cluster.pinCalls).toEqual([]);
    expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    await expectConsistent(h);
  });
});

describe('恢復：多 CID 混合', () => {
  it('已恢復、恢復中、確定不在、無法自動恢復各一筆：彙總與各 CID 狀態正確，重試只處理恢復中的', async () => {
    const h = await harness();
    const restored = h.content('mixed restored');
    const pending = h.content('mixed pending');
    const absent = h.content('mixed absent');
    const unrecorded = h.content('mixed unrecorded');
    for (const cid of [restored, pending, absent]) h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([restored, pending, absent, unrecorded]);
    h.failNextBlockGet(pending, new RequestTimeoutError('kubo', 'POST /api/v0/block/get', 30_000));
    h.drop(absent);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();
    const statuses = async () =>
      Object.fromEntries(
        Object.entries(resourcesOf(await h.store.get(noticeId))).map(([cid, r]) => [cid, r.status]),
      );
    expect(await statuses()).toEqual({
      [restored]: 'restored',
      [pending]: 'restoring',
      [absent]: 'absent',
      [unrecorded]: 'unrestorable',
    });
    expect((await h.svc.adminGet(noticeId))?.resourceAvailability).toBe('restoring');
    const entry = await h.svc.uploaderInboxNotice(UPLOADER, noticeId);
    expect(entry).toMatchObject({
      noticeId,
      affectedCIDs: [restored, pending, absent],
      legalStatus: 'restored_after_counter',
      resourceAvailability: 'restoring',
    });
    // 沒有上傳者記錄的 CID 不出現在收件匣。
    expect(entry?.resourceByCid).toEqual({
      [restored]: 'restored',
      [pending]: 'restoring',
      [absent]: 'absent',
    });
    const page = await h.svc.uploaderInboxPage(UPLOADER, null);
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({
      noticeId,
      resourceAvailability: 'restoring',
      cidCount: 3,
      resourceCounts: { withdrawn: 0, restoring: 1, restored: 1, absent: 1, unrestorable: 0 },
    });
    expect(await h.svc.nextRestoreRetryAt()).toBe(h.now() + DMCA_RESTORE_RETRY_BASE_MS);
    await expectConsistent(h);

    const readsBefore = new Map(h.blockGets);
    // 下一次嘗試時刻之前的重試不處理任何 CID。
    await h.svc.retryDueRestores(h.now() + DMCA_RESTORE_RETRY_BASE_MS - 1);
    expect(h.blockGets).toEqual(readsBefore);
    expect((await h.resourceOf(noticeId, pending))?.restoreAttempts).toBe(1);
    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.svc.retryDueRestores(h.now());
    expect(h.blockGets.get(pending)).toBe((readsBefore.get(pending) ?? 0) + 1);
    for (const cid of [restored, absent, unrecorded]) {
      expect(h.blockGets.get(cid)).toBe(readsBefore.get(cid));
    }
    expect(await statuses()).toEqual({
      [restored]: 'restored',
      [pending]: 'restored',
      [absent]: 'absent',
      [unrecorded]: 'unrestorable',
    });
    expect((await h.svc.adminGet(noticeId))?.resourceAvailability).toBe('partial');
    expect((await h.svc.uploaderInboxNotice(UPLOADER, noticeId))?.resourceAvailability).toBe(
      'partial',
    );
    expect((await h.svc.uploaderInboxPage(UPLOADER, null)).entries[0]).toMatchObject({
      resourceAvailability: 'partial',
      resourceCounts: { withdrawn: 0, restoring: 0, restored: 2, absent: 1, unrestorable: 0 },
    });
    expect(pinCallsOf(h, restored)).toBe(1);
    expect(pinCallsOf(h, pending)).toBe(1);
    await expectConsistent(h);
  });
});

describe('恢復重試的排程', () => {
  it('同一原因連續失敗：間隔自起始值加倍到上限，記錄只在第一次與原因改變時輸出', async () => {
    const h = await harness();
    const cid = h.content('retry backoff');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.startRestoreRetries();
    expect(h.timer.armedDelay()).toBeUndefined();

    h.failNextBlockGet(cid, new TypeError('fetch failed'));
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    // 解除之後立即到期：計時器以最短等待時間排程第一次嘗試。
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS);

    const expectedDelays = [
      DMCA_RESTORE_RETRY_BASE_MS * 2,
      DMCA_RESTORE_RETRY_BASE_MS * 4,
      DMCA_RESTORE_RETRY_BASE_MS * 8,
      DMCA_RESTORE_RETRY_BASE_MS * 16,
      DMCA_RESTORE_RETRY_BASE_MS * 32,
      DMCA_RESTORE_RETRY_BASE_MS * 64,
      DMCA_RESTORE_RETRY_MAX_MS,
      DMCA_RESTORE_RETRY_MAX_MS,
    ];
    for (const delay of expectedDelays) {
      h.advance(h.timer.armedDelay()!);
      h.failNextBlockGet(cid, new TypeError('fetch failed'));
      await h.timer.fire();
      expect(h.timer.armedDelay()).toBe(delay);
    }
    expect(Math.max(...h.timer.delays)).toBe(DMCA_RESTORE_RETRY_MAX_MS);
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'content-check-failed',
      restoreAttempts: expectedDelays.length + 1,
    });
    expect(warn).toHaveBeenCalledTimes(1);

    h.advance(h.timer.armedDelay()!);
    h.cluster.failPin(cid, 500);
    await h.timer.fire();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({ retryReason: 'pin-failed' });

    h.advance(h.timer.armedDelay()!);
    await h.timer.fire();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({ status: 'restored' });
    expect(h.timer.armedDelay()).toBeUndefined();
    await expectConsistent(h);
  });

  it('重新啟動後由案卷排程恢復中的 CID：到期即重試，未到期依剩餘時間排程', async () => {
    const first = await harness();
    const cid = first.content('retry after restart');
    first.seedPin(UPLOADER, cid);
    const noticeId = await first.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    first.failNextBlockGet(cid, new TypeError('fetch failed'));
    await first.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await first.round();
    first.svc.stopRestoreRetries();

    first.advance(DMCA_RESTORE_RETRY_BASE_MS / 3);
    const restarted = await first.restart();
    expect(restarted.takedowns.isTakenDown(cid)).toBe(false);
    await restarted.svc.startRestoreRetries();
    expect(restarted.timer.armedDelay()).toBe(
      DMCA_RESTORE_RETRY_BASE_MS - DMCA_RESTORE_RETRY_BASE_MS / 3,
    );

    restarted.advance(restarted.timer.armedDelay()!);
    await restarted.timer.fire();
    expect(await restarted.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      restoreAttempts: 2,
    });
    expect(restarted.timer.armedDelay()).toBeUndefined();
    await expectConsistent(restarted);

    const late = await harness();
    const lateCid = late.content('retry overdue after restart');
    late.seedPin(UPLOADER, lateCid);
    const lateNotice = await late.takedown([lateCid]);
    late.failNextBlockGet(lateCid, new TypeError('fetch failed'));
    await late.svc.adminDecide(lateNotice, 'restore', '反通知期滿');
    await late.round();
    late.advance(DMCA_RESTORE_RETRY_MAX_MS);
    const lateRestarted = await late.restart();
    await lateRestarted.svc.startRestoreRetries();
    // 已到期的 CID 以最短等待時間排程。
    expect(lateRestarted.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
  });

  it('系統時間回撥使下一次嘗試時刻遠在未來：計時器等待時間不超過上限，到時由案卷重新排程', async () => {
    const h = await harness();
    const cid = h.content('retry after clock moved back');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.failNextBlockGet(cid, new TypeError('fetch failed'));
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();
    const dueAt = (await h.resourceOf(noticeId, cid))?.nextAttemptAt;
    expect(dueAt).toBe(h.now() + DMCA_RESTORE_RETRY_BASE_MS);

    h.advance(-30 * 24 * 60 * 60_000);
    await h.svc.startRestoreRetries();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MAX_MS);
    const reads = h.blockGets.get(cid);
    h.advance(DMCA_RESTORE_RETRY_MAX_MS);
    await h.timer.fire();
    // 還沒到下一次嘗試時刻：不嘗試，再以上限排程。
    expect(h.blockGets.get(cid)).toBe(reads);
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MAX_MS);
    expect(Math.max(...h.timer.delays)).toBe(DMCA_RESTORE_RETRY_MAX_MS);
  });

  it('已排較晚的一輪時出現較早到期的 CID：改排到較早的時刻，只保留一個計時器', async () => {
    const h = await harness();
    const late = h.content('timer later case');
    const early = h.content('timer earlier case');
    h.seedPin(UPLOADER, late);
    h.seedPin(UPLOADER, early);
    const lateNotice = await h.takedown([late]);
    const earlyNotice = await h.takedown([early]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.failNextBlockGet(late, new TypeError('fetch failed'));
    await h.svc.adminDecide(lateNotice, 'restore', '反通知期滿');
    await h.round();
    const record = (await h.store.get(lateNotice))!;
    withdrawnPinOf(record, late)!.resource.nextAttemptAt = h.now() + DMCA_RESTORE_RETRY_MAX_MS;
    await h.store.put(record);
    await h.svc.startRestoreRetries();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MAX_MS);

    await h.svc.adminDecide(earlyNotice, 'restore', '反通知期滿');
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    expect(h.timer.delays).toEqual([DMCA_RESTORE_RETRY_MAX_MS, DMCA_RESTORE_RETRY_MIN_DELAY_MS]);

    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect(await h.resourceOf(earlyNotice, early)).toMatchObject({ status: 'restored' });
    expect(await h.resourceOf(lateNotice, late)).toMatchObject({ status: 'restoring' });
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MAX_MS - DMCA_RESTORE_RETRY_MIN_DELAY_MS);
  });

  it('計時器那一輪讀取案卷失敗：依退避間隔重新排程，記錄不重複，讀取恢復後照常處理', async () => {
    const h = await harness();
    const cid = h.content('retry round read failure');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.startRestoreRetries();
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    const list = h.store.list.bind(h.store);
    let failingLists = 2;
    h.store.list = async (query) => {
      if (failingLists > 0) {
        failingLists -= 1;
        throw new Error('notice store unavailable');
      }
      return list(query);
    };

    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS);
    expect(warn).toHaveBeenCalledTimes(1);
    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.timer.fire();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS * 2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(h.cluster.pinCalls).toEqual([]);

    h.advance(DMCA_RESTORE_RETRY_BASE_MS * 2);
    await h.timer.fire();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
    });
    expect(h.timer.armedDelay()).toBeUndefined();
    expect(h.commitsOf(cid)).toBe(1);
    await expectConsistent(h);
  });

  it('資源狀態存檔持續失敗：依退避間隔延後、不以更早的時刻重排，不重複嘗試與記錄；存檔恢復後一併寫入', async () => {
    const h = await harness();
    const cid = h.content('retry resource save failure');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.startRestoreRetries();
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    const put = h.store.put.bind(h.store);
    let failingPuts = 3;
    h.store.put = async (record) => {
      if (failingPuts > 0) {
        failingPuts -= 1;
        throw new Error('notice store unavailable');
      }
      await put(record);
    };

    const expectedDelays = [
      DMCA_RESTORE_RETRY_BASE_MS,
      DMCA_RESTORE_RETRY_BASE_MS * 2,
      DMCA_RESTORE_RETRY_BASE_MS * 4,
    ];
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    for (const delay of expectedDelays) {
      await h.timer.fire();
      expect(h.timer.armedDelay()).toBe(delay);
      expect(await h.svc.nextRestoreRetryAt()).toBe(h.now() + delay);
      // 案卷仍是嘗試前的狀態；記憶體中的結果是已恢復，不重複嘗試。
      expect(await h.resourceOf(noticeId, cid)).toMatchObject({ retryReason: 'not-attempted' });
      expect(pinCallsOf(h, cid)).toBe(1);
      h.advance(delay);
    }
    expect(warn).toHaveBeenCalledTimes(1);

    await h.timer.fire();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
      restoreAttempts: 1,
    });
    expect(h.timer.armedDelay()).toBeUndefined();
    expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
    expect(Math.min(...h.timer.delays)).toBeGreaterThanOrEqual(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    await expectConsistent(h);
  });

  it('同一原因長時間連續失敗：每隔固定次數記一行摘要', async () => {
    const h = await harness();
    const cid = h.content('retry summary log');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    for (let attempt = 1; attempt <= DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS * 2; attempt += 1) {
      h.failNextBlockGet(cid, new TypeError('fetch failed'));
      await h.round();
      h.advance(DMCA_RESTORE_RETRY_MAX_MS);
    }
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      restoreAttempts: DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS * 2,
      retryReason: 'content-check-failed',
    });
    // 第一次失敗一行，之後每 DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS 次一行。
    expect(warn).toHaveBeenCalledTimes(3);
    expect(String(warn.mock.calls[1]?.[0])).toContain(
      `attempts=${String(DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS)}`,
    );
  });

  it('同一案件中只處理已到期的 CID，計時器對準最早到期的那一個', async () => {
    const h = await harness();
    const early = h.content('due early');
    const late = h.content('due late');
    h.seedPin(UPLOADER, early);
    h.seedPin(UPLOADER, late);
    const noticeId = await h.takedown([early, late]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.failNextBlockGet(early, new TypeError('fetch failed'));
    h.failNextBlockGet(late, new TypeError('fetch failed'));
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();
    // 案卷中兩筆的下一次嘗試時刻不同。
    const record = (await h.store.get(noticeId))!;
    withdrawnPinOf(record, late)!.resource.nextAttemptAt = h.now() + DMCA_RESTORE_RETRY_MAX_MS;
    await h.store.put(record);
    await h.svc.startRestoreRetries();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS);

    const lateReads = h.blockGets.get(late);
    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.timer.fire();
    expect(await h.resourceOf(noticeId, early)).toMatchObject({ status: 'restored' });
    expect(await h.resourceOf(noticeId, late)).toMatchObject({
      status: 'restoring',
      restoreAttempts: 1,
    });
    expect(h.blockGets.get(late)).toBe(lateReads);
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MAX_MS - DMCA_RESTORE_RETRY_BASE_MS);
  });

  it('一輪進行中又解除另一張案件的法律阻擋：不另開一輪並行，本輪結束後再排一輪處理它', async () => {
    const h = await harness();
    const first = h.content('no overlap first case');
    const second = h.content('no overlap second case');
    h.seedPin(UPLOADER, first);
    h.seedPin(UPLOADER, second);
    const firstNotice = await h.takedown([first]);
    const secondNotice = await h.takedown([second]);
    await h.svc.startRestoreRetries();
    const held = h.holdNextBlockGet(first);
    await h.svc.adminDecide(firstNotice, 'restore', '反通知期滿');
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    const round = h.timer.fire();
    await held.reached;

    await h.svc.adminDecide(secondNotice, 'restore', '反通知期滿');
    expect(h.timer.armedDelay()).toBeUndefined();

    held.release();
    await round;
    expect(await h.resourceOf(firstNotice, first)).toMatchObject({ status: 'restored' });
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect(await h.resourceOf(secondNotice, second)).toMatchObject({ status: 'restored' });
    expect(h.timer.armedDelay()).toBeUndefined();
    await expectConsistent(h);
  });

  it('一輪進行中要求的時刻在這一輪讀取案卷失敗時保留：下一輪依兩者中較早者排程', async () => {
    const h = await harness();
    const first = h.content('requested kept first case');
    const second = h.content('requested kept second case');
    h.seedPin(UPLOADER, first);
    h.seedPin(UPLOADER, second);
    const firstNotice = await h.takedown([first]);
    const secondNotice = await h.takedown([second]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.startRestoreRetries();
    const held = h.holdNextBlockGet(first);
    await h.svc.adminDecide(firstNotice, 'restore', '反通知期滿');
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    const round = h.timer.fire();
    await held.reached;

    await h.svc.adminDecide(secondNotice, 'restore', '反通知期滿');
    const list = h.store.list.bind(h.store);
    h.store.list = () => Promise.reject(new Error('notice store unavailable'));
    held.release();
    await round;
    h.store.list = list;

    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect(await h.resourceOf(secondNotice, second)).toMatchObject({ status: 'restored' });
  });

  it('一輪進行中先後要求一早一晚兩個時刻：這一輪結束後依較早者排程', async () => {
    const h = await harness();
    const first = h.content('earliest request first case');
    const second = h.content('earliest request second case');
    h.seedPin(UPLOADER, first);
    h.seedPin(UPLOADER, second);
    const firstNotice = await h.takedown([first]);
    const secondNotice = await h.takedown([second]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.startRestoreRetries();
    const held = h.holdNextBlockGet(first);
    h.cluster.failPin(first, 500);
    await h.svc.adminDecide(firstNotice, 'restore', '反通知期滿');
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    const round = h.timer.fire();
    await held.reached;

    // 較早的要求：解除第二張案件的法律阻擋，對準當下。
    await h.svc.adminDecide(secondNotice, 'restore', '反通知期滿');
    const list = h.store.list.bind(h.store);
    h.store.list = () => Promise.reject(new Error('notice store unavailable'));
    // 較晚的要求：第一張案件的 CID pin 失敗，依退避間隔對準 30 秒後。
    held.release();
    await round;
    h.store.list = list;

    expect(await h.resourceOf(firstNotice, first)).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-failed',
      nextAttemptAt: h.now() + DMCA_RESTORE_RETRY_BASE_MS,
    });
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
  });

  it('下一次嘗試時刻從這次嘗試結束時起算退避間隔', async () => {
    const h = await harness();
    const cid = h.content('backoff from attempt end');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const attemptMs = 7_000;
    h.cluster.pin = (target) => {
      h.advance(attemptMs);
      return Promise.reject(new RequestTimeoutError('cluster', `POST /pins/${target}`, attemptMs));
    };

    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    const startedAt = h.now();
    await h.round();

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-failed',
      nextAttemptAt: startedAt + attemptMs + DMCA_RESTORE_RETRY_BASE_MS,
    });
  });

  it('停止之後不排程', async () => {
    const h = await harness();
    const cid = h.content('retry stopped');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.startRestoreRetries();
    h.failNextBlockGet(cid, new TypeError('fetch failed'));
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS);
    h.svc.stopRestoreRetries();
    expect(h.timer.armedDelay()).toBeUndefined();
  });

  it('一輪進行中停止：進行中的那一個 CID 完成，之後不開始新的 CID 與案件，也不排程', async () => {
    const h = await harness();
    const first = h.content('stop during round first');
    const second = h.content('stop during round second');
    const other = h.content('stop during round other case');
    for (const cid of [first, second, other]) h.seedPin(UPLOADER, cid);
    const otherNotice = await h.takedown([other]);
    h.advance(1);
    // 較晚受理的案件在一輪中先處理。
    const noticeId = await h.takedown([first, second]);
    await h.svc.startRestoreRetries();
    await h.svc.adminDecide(otherNotice, 'restore', '反通知期滿');
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    const held = h.holdNextBlockGet(first);

    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    const round = h.timer.fire();
    await held.reached;
    h.svc.stopRestoreRetries();
    held.release();
    await round;

    expect(await h.resourceOf(noticeId, first)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
    });
    for (const [id, cid] of [
      [noticeId, second],
      [otherNotice, other],
    ] as const) {
      expect(await h.resourceOf(id, cid)).toMatchObject({
        status: 'restoring',
        restoreAttempts: 0,
        retryReason: 'not-attempted',
      });
      expect(h.blockGets.get(cid)).toBeUndefined();
      expect(pinCallsOf(h, cid)).toBe(0);
    }
    expect(h.timer.armedDelay()).toBeUndefined();
    expect(h.commitsOf(first)).toBe(1);
    await expectConsistent(h);

    // 再次啟動後照常處理其餘 CID。
    await h.svc.startRestoreRetries();
    h.advance(h.timer.armedDelay()!);
    await h.timer.fire();
    expect(await h.resourceOf(noticeId, second)).toMatchObject({ status: 'restored' });
    expect(await h.resourceOf(otherNotice, other)).toMatchObject({ status: 'restored' });
    expect(h.commitsOf(second)).toBe(1);
    expect(h.commitsOf(other)).toBe(1);
    await expectConsistent(h);
  });

  it('已排較早的一輪時出現較晚的時刻：不改排，第一次嘗試在最短等待後進行', async () => {
    const h = await harness();
    const restored = h.content('timer keeps earlier operator restore');
    const pending = h.content('timer keeps earlier auto lift');
    h.seedPin(UPLOADER, restored);
    h.seedPin(UPLOADER, pending);
    const restoredNotice = await h.takedown([restored]);
    const pendingNotice = await h.takedown([pending]);
    await h.markRestoreEligible(pendingNotice);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.startRestoreRetries();
    await h.svc.adminDecide(restoredNotice, 'restore', '明顯誤判');
    expect(h.timer.delays).toEqual([DMCA_RESTORE_RETRY_MIN_DELAY_MS]);

    // 另一案的自動恢復存檔失敗：它的重試時刻在退避間隔之後，比已排的那一輪晚。
    const put = h.store.put.bind(h.store);
    let failingPuts = 1;
    h.store.put = async (record) => {
      if (record._id === pendingNotice && failingPuts > 0) {
        failingPuts -= 1;
        throw new Error('notice store unavailable');
      }
      await put(record);
    };
    await h.svc.sweepCounterRestores(h.now());
    expect((await h.store.get(pendingNotice))?.status).toBe('taken_down');
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    expect(h.timer.delays).toEqual([DMCA_RESTORE_RETRY_MIN_DELAY_MS]);

    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect(await h.resourceOf(restoredNotice, restored)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
      restoreAttempts: 1,
    });
    expect((await h.store.get(pendingNotice))?.status).toBe('taken_down');
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS - DMCA_RESTORE_RETRY_MIN_DELAY_MS);

    h.advance(DMCA_RESTORE_RETRY_BASE_MS - DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect((await h.store.get(pendingNotice))?.status).toBe('restored_after_counter');
    expect(await h.resourceOf(pendingNotice, pending)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
      restoreAttempts: 1,
    });
    expect(h.commitsOf(restored)).toBe(1);
    expect(h.commitsOf(pending)).toBe(1);
    await expectConsistent(h);
  });

  it.each(AUTO_LIFT_NO_LONGER_ELIGIBLE)(
    '自動恢復的法律狀態存檔失敗後 $label：到期那一輪移除待重試記錄，之後不排程',
    async (testCase) => {
      const h = await harness();
      const cid = h.content(`auto lift pending then ${testCase.label}`);
      h.seedPin(UPLOADER, cid);
      const noticeId = await h.takedown([cid]);
      await h.markRestoreEligible(noticeId);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await h.svc.startRestoreRetries();
      const put = h.store.put.bind(h.store);
      let failingPuts = 1;
      h.store.put = async (record) => {
        if (failingPuts > 0) {
          failingPuts -= 1;
          throw new Error('notice store unavailable');
        }
        await put(record);
      };
      await h.svc.sweepCounterRestores(h.now());
      expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS);

      await testCase.apply(h, noticeId);
      const list = h.store.list.bind(h.store);
      let lists = 0;
      h.store.list = async (query) => {
        lists += 1;
        return list(query);
      };

      h.advance(DMCA_RESTORE_RETRY_BASE_MS);
      await h.timer.fire();
      expect(lists).toBe(2);
      expect(h.timer.armedDelay()).toBeUndefined();
      expect(h.timer.delays).toEqual([DMCA_RESTORE_RETRY_BASE_MS]);
      expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
      expect(h.takedowns.isTakenDown(cid)).toBe(true);
      expect(pinCallsOf(h, cid)).toBe(0);
      testCase.expectRecord(await h.store.get(noticeId));
    },
  );

  it('自動恢復待重試的一輪進行中停止：進行中的案件照常完成，其餘待重試的案件不解除法律狀態，也不排程', async () => {
    const h = await harness();
    const first = h.content('stop during auto lift retry first');
    const second = h.content('stop during auto lift retry second');
    h.seedPin(UPLOADER, first);
    h.seedPin(UPLOADER, second);
    const firstNotice = await h.takedown([first]);
    const secondNotice = await h.takedown([second]);
    await h.markRestoreEligible(firstNotice);
    await h.markRestoreEligible(secondNotice);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.startRestoreRetries();
    const put = h.store.put.bind(h.store);
    let failingPuts = 2;
    h.store.put = async (record) => {
      if (failingPuts > 0) {
        failingPuts -= 1;
        throw new Error('notice store unavailable');
      }
      await put(record);
    };
    await h.svc.sweepCounterRestores(h.now());
    expect((await h.store.get(firstNotice))?.status).toBe('taken_down');
    expect((await h.store.get(secondNotice))?.status).toBe('taken_down');
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS);

    // 這一輪讀取的第一張案卷停住，停止之後才放行。
    const get = h.store.get.bind(h.store);
    let heldId: string | undefined;
    let reached!: () => void;
    let release!: () => void;
    const reachedHold = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.store.get = async (id) => {
      if (heldId === undefined) {
        heldId = id;
        reached();
        await gate;
      }
      return get(id);
    };
    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    const round = h.timer.fire();
    await reachedHold;
    h.svc.stopRestoreRetries();
    release();
    await round;

    expect([firstNotice, secondNotice]).toContain(heldId);
    const [heldCid, remainingNotice, remainingCid] =
      heldId === firstNotice ? [first, secondNotice, second] : [second, firstNotice, first];
    const held = await h.store.get(heldId!);
    expect(held?.status).toBe('restored_after_counter');
    expect(resourcesOf(held)[heldCid]).toMatchObject({
      status: 'restoring',
      restoreAttempts: 0,
      retryReason: 'not-attempted',
    });
    expect(h.takedowns.isTakenDown(heldCid)).toBe(false);
    const remaining = await h.store.get(remainingNotice);
    expect(remaining?.status).toBe('taken_down');
    expect(remaining?.decisionLog.map((entry) => entry.action)).not.toContain('restore');
    expect(h.takedowns.isTakenDown(remainingCid)).toBe(true);
    expect(h.cluster.pinCalls).toEqual([]);
    expect(h.timer.armedDelay()).toBeUndefined();
    await expectConsistent(h);

    // 再次啟動後照常解除其餘案件並恢復兩個 CID。
    await h.svc.startRestoreRetries();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect((await h.store.get(remainingNotice))?.status).toBe('restored_after_counter');
    expect(await h.resourceOf(heldId!, heldCid)).toMatchObject({ status: 'restored' });
    expect(await h.resourceOf(remainingNotice, remainingCid)).toMatchObject({
      status: 'restored',
    });
    expect(h.commitsOf(first)).toBe(1);
    expect(h.commitsOf(second)).toBe(1);
    await expectConsistent(h);
  });

  it('案卷讀取連續失敗後恢復，之後再失敗：間隔從起始值重新開始', async () => {
    const h = await harness();
    const cid = h.content('retry read failure resets');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.startRestoreRetries();
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    const list = h.store.list.bind(h.store);
    let failingLists = 2;
    h.store.list = async (query) => {
      if (failingLists > 0) {
        failingLists -= 1;
        throw new Error('notice store unavailable');
      }
      return list(query);
    };

    h.advance(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    await h.timer.fire();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS);
    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.timer.fire();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS * 2);

    // 讀取恢復：這一輪照常嘗試，CID 仍恢復中，依它的下一次嘗試時刻排程。
    h.advance(DMCA_RESTORE_RETRY_BASE_MS * 2);
    h.failNextBlockGet(cid, new TypeError('fetch failed'));
    await h.timer.fire();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      restoreAttempts: 1,
      retryReason: 'content-check-failed',
    });
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS);

    failingLists = 1;
    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.timer.fire();
    expect(h.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS);

    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.timer.fire();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
      restoreAttempts: 2,
    });
    expect(h.timer.armedDelay()).toBeUndefined();
    expect(h.commitsOf(cid)).toBe(1);
    await expectConsistent(h);
  });
});

describe('恢復中時 CID 經一般 pin 放回', () => {
  it('重試輪到時 Cluster 已有他人的 pin 記錄：把保存的請求者併入該記錄，配額帳是一筆', async () => {
    const h = await harness();
    const cid = h.content('restoring then pinned');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.failNextBlockGet(cid, new TypeError('fetch failed'));
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();

    expect(await h.pin(OTHER, cid)).toEqual({ status: 200, body: { ok: true, cid } });
    expect(h.cluster.pins.get(cid)?.meta.signers).toEqual([OTHER]);

    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.svc.retryDueRestores(h.now());
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
    });
    expect(h.cluster.pins.get(cid)?.meta.signers).toEqual([UPLOADER, OTHER]);
    expect(h.quota.snapshot().totalPins).toBe(1);
    await expectConsistent(h);
  });

  it('他人的 /pin 在恢復嘗試量測期間完成：保留之後再查到 pin 記錄，把保存的請求者併入', async () => {
    const h = await harness();
    const cid = h.content('other pin during measurement');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    const held = h.holdNextBlockGet(cid);

    const round = h.round();
    await held.reached;
    expect(await h.pin(OTHER, cid)).toEqual({ status: 200, body: { ok: true, cid } });
    held.release();
    await round;

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
    });
    expect(h.cluster.pins.get(cid)?.meta).toMatchObject({
      signers: [UPLOADER, OTHER],
      source: 'api',
    });
    expect(pinCallsOf(h, cid)).toBe(2);
    expect(h.quota.snapshot().totalPins).toBe(1);
    await expectConsistent(h);
  });

  it('他人的 /pin 在恢復嘗試保留配額之後才到：回 in-flight 被拒；恢復以保存的請求者完成並入帳一次', async () => {
    const h = await harness();
    const cid = h.content('other pin after reservation');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    const held = h.cluster.holdPin(cid, 'on-resolve');

    const round = h.round();
    await held.sent;
    expect(await h.pin(OTHER, cid)).toEqual({
      status: 507,
      body: { error: 'QUOTA_EXCEEDED', reason: 'in-flight' },
    });
    held.release();
    await round;

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
    });
    expect(h.cluster.pins.get(cid)?.meta).toMatchObject({ signers: [UPLOADER], source: 'api' });
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    // 兩者都結束之後，他人的 /pin 依一般規則處理：加入同一筆記錄的請求者集合。
    expect(await h.pin(OTHER, cid)).toEqual({ status: 200, body: { ok: true, cid } });
    expect(h.cluster.pins.get(cid)?.meta.signers).toEqual([UPLOADER, OTHER]);
    expect(h.quota.snapshot().totalPins).toBe(1);
    await expectConsistent(h);
  });
});

describe('Cluster 上與本案相符而未入帳的 pin：確定不在時取消', () => {
  /**
   * 下架一個 CID 並解除法律阻擋，第一次嘗試的 cluster.pin 寫入後回錯誤、取消也失敗：CID 恢復中（pin-failed），
   * Cluster 上留下與本案相符、未入帳的 pin。之後從本機 Kubo 移除內容。
   */
  async function unrecordedPinThenAbsent(label: string) {
    const h = await harness();
    const cid = h.content(label);
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pin = h.cluster.pin.bind(h.cluster);
    let failAfterApply = true;
    h.cluster.pin = async (target, meta) => {
      await pin(target, meta);
      if (failAfterApply && target === cid) {
        failAfterApply = false;
        h.cluster.failUnpin(cid, 500);
        throw new RequestTimeoutError('cluster', `POST /pins/${target}`, 30_000);
      }
    };
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-failed',
      restoreAttempts: 1,
    });
    expect(h.cluster.pins.has(cid)).toBe(true);
    expect(h.quota.hasPin(cid)).toBe(false);
    h.drop(cid);
    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    return { h, cid, noticeId, warn };
  }

  it('取消成功：該 pin 從 Cluster 移除，判定確定不在', async () => {
    const { h, cid, noticeId } = await unrecordedPinThenAbsent('cancel unrecorded ok');

    await h.round();

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'absent',
      outcome: 'not-found-locally',
      restoreAttempts: 2,
    });
    expect(h.cluster.pins.has(cid)).toBe(false);
    // 下架、第一次嘗試失敗的取消、這一輪的取消。
    expect(h.cluster.unpinCalls.filter((target) => target === cid)).toHaveLength(3);
    expect(h.quota.hasPin(cid)).toBe(false);
    expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
    await expectConsistent(h);
  });

  it('量測期間同一 signer 的 /pin 完成入帳：不取消，判定已恢復，Cluster 與配額帳都保有該 CID', async () => {
    const { h, cid, noticeId } = await unrecordedPinThenAbsent('cancel skipped after api pin');
    const unpinsBefore = h.cluster.unpinCalls.length;
    const held = h.holdNextBlockGet(cid);
    const round = h.round();
    await held.reached;

    const pinned = await h.pin(UPLOADER, cid);
    expect(pinned.status).toBe(200);
    expect(h.quota.hasPin(cid)).toBe(true);
    held.release();
    await round;

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'already-pinned',
    });
    expect(h.cluster.unpinCalls).toHaveLength(unpinsBefore);
    expect(h.cluster.pins.has(cid)).toBe(true);
    expect(h.quota.hasPin(cid)).toBe(true);
    expect(h.quota.hasReservation(cid)).toBe(false);
    await expectConsistent(h);
  });

  it('/pin 的 cluster.pin 已送出尚未回應：恢復嘗試不取消、維持恢復中；/pin 完成後下一次嘗試判定已恢復', async () => {
    const h = await harness();
    const cid = h.content('cancel skipped during api pin');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    h.drop(cid);
    const unpinsBefore = h.cluster.unpinCalls.length;
    const heldPin = h.cluster.holdPin(cid, 'on-send');
    const pinning = h.pin(UPLOADER, cid);
    await heldPin.sent;
    expect(h.cluster.pins.has(cid)).toBe(true);
    expect(h.quota.hasPin(cid)).toBe(false);

    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'quota-rejected',
    });
    expect(h.cluster.unpinCalls).toHaveLength(unpinsBefore);

    heldPin.release();
    expect((await pinning).status).toBe(200);
    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'already-pinned',
    });
    expect(h.cluster.pins.has(cid)).toBe(true);
    expect(h.quota.hasPin(cid)).toBe(true);
    await expectConsistent(h);
  });

  it('取消時 pin 記錄已不在 Cluster：不送 unpin，判定確定不在', async () => {
    const { h, cid, noticeId } = await unrecordedPinThenAbsent('cancel skipped record gone');
    const unpinsBefore = h.cluster.unpinCalls.length;
    const held = h.holdNextBlockGet(cid);
    const round = h.round();
    await held.reached;
    h.cluster.pins.delete(cid);
    held.release();
    await round;

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({ status: 'absent' });
    expect(h.cluster.unpinCalls).toHaveLength(unpinsBefore);
    expect(h.quota.hasReservation(cid)).toBe(false);
  });

  it('取消前重新查 pin 記錄失敗：不取消，維持恢復中（pin-record-check-failed）', async () => {
    const { h, cid, noticeId } = await unrecordedPinThenAbsent('cancel recheck fails');
    const unpinsBefore = h.cluster.unpinCalls.length;
    const held = h.holdNextBlockGet(cid);
    const round = h.round();
    await held.reached;
    h.cluster.failGet(cid);
    held.release();
    await round;

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-record-check-failed',
    });
    expect(h.cluster.unpinCalls).toHaveLength(unpinsBefore);
    expect(h.quota.hasReservation(cid)).toBe(false);
  });

  it('配額帳重建進行中取消成功：重建結束後帳上沒有這個 CID', async () => {
    const { h, cid, noticeId } = await unrecordedPinThenAbsent('cancel during rebuild');
    const heldUnpin = h.cluster.holdUnpin(cid);
    const round = h.round();
    await heldUnpin.sent;
    const rebuildId = h.quota.beginRebuild();
    const listed: PinRecord[] = [];
    for await (const record of h.cluster.list()) listed.push(record);
    expect(listed.some((record) => record.cid === cid)).toBe(true);
    heldUnpin.release();
    await round;

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({ status: 'absent' });
    expect(
      h.quota.completeRebuild(
        rebuildId,
        listed.map((record) => ({
          record,
          blocks: [{ cid: record.cid, sizeBytes: 1 }],
        })),
      ),
    ).toBe(true);
    expect(h.cluster.pins.has(cid)).toBe(false);
    expect(h.quota.hasPin(cid)).toBe(false);
  });

  it('provider 實體用量超過全域上限時取消成功，判定確定不在', async () => {
    const { h, cid, noticeId } = await unrecordedPinThenAbsent('cancel over global limit');
    const other = h.content('fills the provider');
    h.quota.recordPin(
      { cid: other, meta: { category: 'part', signers: ['someone'], source: 'api' } },
      [{ cid: other, sizeBytes: 1024 ** 5 }],
    );
    expect(h.quota.reserve({ cid, logicalSizeBytes: 0, physicalSizeBytes: 0 })).toEqual({
      allowed: false,
      reason: 'global-size',
    });

    await h.round();

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({ status: 'absent' });
    expect(h.cluster.pins.has(cid)).toBe(false);
    expect(h.quota.hasReservation(cid)).toBe(false);
  });

  it('沒有未入帳的 pin 時確定不在：不送 Cluster unpin', async () => {
    const h = await harness();
    const cid = h.content('absent without unrecorded pin');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unpinsAfterTakedown = h.cluster.unpinCalls.length;
    h.drop(cid);

    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({ status: 'absent' });
    expect(h.cluster.unpinCalls).toHaveLength(unpinsAfterTakedown);
  });

  it('取消失敗：維持恢復中（pin-cancel-failed）並排下一次嘗試；重試時取消成功才判定確定不在', async () => {
    const { h, cid, noticeId } = await unrecordedPinThenAbsent('cancel unrecorded fails once');
    h.cluster.failUnpin(cid, 500);

    await h.round();

    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-cancel-failed',
      restoreAttempts: 2,
      nextAttemptAt: h.now() + DMCA_RESTORE_RETRY_BASE_MS * 2,
    });
    expect(h.cluster.pins.has(cid)).toBe(true);
    expect(await h.svc.nextRestoreRetryAt()).toBe(h.now() + DMCA_RESTORE_RETRY_BASE_MS * 2);

    h.advance(DMCA_RESTORE_RETRY_BASE_MS * 2);
    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'absent',
      outcome: 'not-found-locally',
      restoreAttempts: 3,
    });
    expect(h.cluster.pins.has(cid)).toBe(false);
    await expectConsistent(h);
  });

  it('內容不合格而取消失敗：同樣維持恢復中，取消成功後判定確定不在（內容不合格）', async () => {
    const { h, cid, noticeId } = await unrecordedPinThenAbsent('cancel unrecorded invalid');
    h.corrupt(cid);
    h.cluster.failUnpin(cid, 500);

    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-cancel-failed',
    });

    h.advance(DMCA_RESTORE_RETRY_BASE_MS * 2);
    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'absent',
      outcome: 'invalid-content',
    });
    expect(h.cluster.pins.has(cid)).toBe(false);
  });

  it('取消一直失敗：計時器的間隔依嘗試次數加倍到上限，記錄只在第一次與原因改變時輸出', async () => {
    const { h, cid, noticeId, warn } = await unrecordedPinThenAbsent(
      'cancel unrecorded keeps failing',
    );
    await h.svc.startRestoreRetries();
    const logsBefore = warn.mock.calls.length;
    const expectedDelays = [
      DMCA_RESTORE_RETRY_BASE_MS * 2,
      DMCA_RESTORE_RETRY_BASE_MS * 4,
      DMCA_RESTORE_RETRY_BASE_MS * 8,
      DMCA_RESTORE_RETRY_BASE_MS * 16,
      DMCA_RESTORE_RETRY_BASE_MS * 32,
      DMCA_RESTORE_RETRY_BASE_MS * 64,
      DMCA_RESTORE_RETRY_MAX_MS,
      DMCA_RESTORE_RETRY_MAX_MS,
    ];
    for (const delay of expectedDelays) {
      h.advance(h.timer.armedDelay()!);
      h.cluster.failUnpin(cid, 500);
      await h.timer.fire();
      expect(h.timer.armedDelay()).toBe(delay);
    }
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-cancel-failed',
      restoreAttempts: expectedDelays.length + 1,
    });
    expect(warn.mock.calls.length - logsBefore).toBe(1);
    expect(h.cluster.pins.has(cid)).toBe(true);
  });

  it('取消失敗後重新啟動：由案卷接續重試原因與次數，取消成功後判定確定不在', async () => {
    const { h, cid, noticeId } = await unrecordedPinThenAbsent('cancel unrecorded restart');
    h.cluster.failUnpin(cid, 500);
    await h.round();
    const saved = await h.resourceOf(noticeId, cid);
    expect(saved).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-cancel-failed',
      restoreAttempts: 2,
    });

    const restarted = await h.restart();
    expect(await restarted.resourceOf(noticeId, cid)).toEqual(saved);
    await restarted.svc.startRestoreRetries();
    expect(restarted.timer.armedDelay()).toBe(DMCA_RESTORE_RETRY_BASE_MS * 2);
    restarted.advance(DMCA_RESTORE_RETRY_BASE_MS * 2);
    await restarted.timer.fire();

    expect(await restarted.resourceOf(noticeId, cid)).toMatchObject({
      status: 'absent',
      outcome: 'not-found-locally',
      restoreAttempts: 3,
    });
    expect(restarted.cluster.pins.has(cid)).toBe(false);
  });
});

describe('Cluster 上與本案相符而未入帳的 pin：補入帳', () => {
  it('cluster.pin 回錯誤但已寫入、取消也失敗：下一次嘗試以保存的請求者補量測並入帳，入帳恰好一次', async () => {
    const h = await harness();
    const cid = h.content('pin error but applied');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pin = h.cluster.pin.bind(h.cluster);
    let failAfterApply = true;
    h.cluster.pin = async (target, meta) => {
      await pin(target, meta);
      if (failAfterApply && target === cid) {
        failAfterApply = false;
        h.cluster.failUnpin(cid, 500);
        throw new RequestTimeoutError('cluster', `POST /pins/${target}`, 30_000);
      }
    };

    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'pin-failed',
    });
    expect(h.cluster.pins.has(cid)).toBe(true);
    expect(h.quota.hasPin(cid)).toBe(false);

    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
      restoreAttempts: 2,
    });
    expect(pinCallsOf(h, cid)).toBe(2);
    expect(h.commitsOf(cid)).toBe(1);
    expect(h.quota.hasPin(cid)).toBe(true);
    expect(h.cluster.pins.get(cid)?.meta).toMatchObject({ signers: [UPLOADER], source: 'api' });
    expect(h.cluster.pins.get(cid)?.meta.unconfirmed).toBeUndefined();
    await expectConsistent(h);
  });

  it('補入帳時配額保留被拒：維持恢復中並重試，保留通過後入帳', async () => {
    const h = await harness({ perSignerMaxPins: 1, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 });
    const cid = h.content('unrecorded pin quota rejected');
    h.seedPin(UPLOADER, cid);
    const noticeId = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // 本服務的恢復嘗試留下、未入帳的 pin。
    const saved = withdrawnPinOf(await h.store.get(noticeId), cid)?.metadata;
    expect(saved).toBeDefined();
    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    h.cluster.pins.set(cid, { cid, meta: { ...saved! } });
    const filler = h.content('unrecorded pin quota filler');
    h.seedPin(UPLOADER, filler);

    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'quota-rejected',
    });
    expect(h.quota.hasPin(cid)).toBe(false);

    h.cluster.pins.delete(filler);
    h.quota.recordUnpin(filler);
    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.round();
    expect(await h.resourceOf(noticeId, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
    });
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    await expectConsistent(h);
  });

  it('複查命中後取消 pin 失敗而留下的 pin：另一張案件恢復時補入帳，原案件重試時判定已恢復', async () => {
    const h = await harness();
    const cid = h.content('cancel failure leaves pin');
    h.seedPin(UPLOADER, cid);
    const original = h.cluster.pins.get(cid)!;
    const a = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.adminDecide(a, 'restore', '反通知期滿');
    const held = h.cluster.holdPin(cid, 'on-resolve');
    const round = h.round();
    await held.sent;

    // A 的 pin 停住時 B 下架同一 CID；之後 A 複查命中而取消失敗，B 的取消排在它之後。
    const takingDown = h.takedown([cid]);
    await vi.waitFor(() => expect(h.takedowns.isTakenDown(cid)).toBe(true));
    h.cluster.failUnpin(cid, 500);
    held.release();
    await round;
    const b = await takingDown;
    expect((await h.store.get(b))?.status).toBe('taken_down');
    expect(withdrawnPinOf(await h.store.get(b), cid)?.metadata).toEqual(
      withdrawnPinOf(await h.store.get(a), cid)?.metadata,
    );
    // 兩次取消都結束之後，Cluster 上有這筆 pin。
    h.cluster.pins.set(cid, original);
    expect(await h.resourceOf(a, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'blocked-by-other-notice',
    });
    expect(h.cluster.pins.has(cid)).toBe(true);
    expect(h.quota.hasPin(cid)).toBe(false);
    expect(h.commitsOf(cid)).toBe(0);

    await h.svc.adminDecide(b, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(b, cid)).toMatchObject({ status: 'restored', outcome: 'repinned' });
    expect(h.quota.hasPin(cid)).toBe(true);
    expect(h.commitsOf(cid)).toBe(1);

    h.advance(DMCA_RESTORE_RETRY_MAX_MS);
    await h.round();
    expect(await h.resourceOf(a, cid)).toMatchObject({
      status: 'restored',
      outcome: 'already-pinned',
    });
    // A 被擋住的那一次，與 B 恢復時重新寫入並確認的一次。
    expect(pinCallsOf(h, cid)).toBe(2);
    expect(h.commitsOf(cid)).toBe(1);
    expect(h.cluster.pins.get(cid)?.meta).toMatchObject({ signers: [UPLOADER], source: 'api' });
    await expectConsistent(h);
  });
});

describe('pin 記錄的交接與判定順序', () => {
  it('沒有 pin 記錄且同時被其他案件擋住：判定無法自動恢復，不等其他案件、不查 Kubo 與 Cluster', async () => {
    const h = await harness();
    const cid = h.content('no record and blocked');
    const a = await h.takedown([cid]);
    const b = await h.takedown([cid]);
    expect(withdrawnPinOf(await h.store.get(a), cid)).toBeUndefined();
    expect(withdrawnPinOf(await h.store.get(b), cid)).toBeUndefined();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await h.svc.adminDecide(a, 'restore', '反通知期滿');
    await h.round();
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    expect(await h.resourceOf(a, cid)).toMatchObject({
      status: 'unrestorable',
      outcome: 'pin-metadata-missing',
    });
    expect(h.blockGets.get(cid)).toBeUndefined();
    expect(h.cluster.pinCalls).toEqual([]);
    expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
    await expectConsistent(h);
  });

  it('交接來源有擋住該 CID 的案件與該 CID 恢復中的案件且 metadata 不同：取擋住它的案件', async () => {
    const h = await harness();
    const cid = h.content('handover two sources');
    h.seedPin(UPLOADER, cid);
    const restoring = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.failNextBlockGet(cid, new TypeError('fetch failed'));
    await h.svc.adminDecide(restoring, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(restoring, cid)).toMatchObject({ status: 'restoring' });

    const blocking = await h.takedown([cid]);
    // 擋住該 CID 的案件保存的記錄與恢復中的案件不同。
    const blocker = (await h.store.get(blocking))!;
    const metadata = {
      category: 'track',
      signers: [OTHER],
      source: 'api',
      logicalSizeBytes: 1,
    } as const;
    Object.assign(withdrawnPinOf(blocker, cid)!, { metadata, uploader: OTHER });
    await h.store.put(blocker);

    const latest = await h.takedown([cid]);
    expect(withdrawnPinOf(await h.store.get(latest), cid)).toMatchObject({
      metadata,
      uploader: OTHER,
    });
    expect(withdrawnPinOf(await h.store.get(restoring), cid)?.metadata).toMatchObject({
      signers: [UPLOADER],
    });
  });

  it('下架重試時案件已保存自己的 pin 記錄：不以其他案件的記錄覆寫', async () => {
    const h = await harness();
    const cid = h.content('takedown retry keeps own record');
    h.seedPin(UPLOADER, cid);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // 這張案件的下架停在 taken_down 狀態的存檔失敗：已保存自己的記錄、pin 已取消，案件維持 received。
    const put = h.store.put.bind(h.store);
    let failTakenDownPut = true;
    h.store.put = async (record) => {
      if (failTakenDownPut && record.status === 'taken_down') {
        failTakenDownPut = false;
        throw new Error('notice store unavailable');
      }
      await put(record);
    };
    const own = await h.takedown([cid]);
    expect((await h.store.get(own))?.status).toBe('received');
    const saved = withdrawnPinOf(await h.store.get(own), cid)?.metadata;
    expect(saved).toMatchObject({ signers: [UPLOADER], category: 'part' });
    expect(h.cluster.pins.has(cid)).toBe(false);

    // 另一張擋住同一 CID 的案件保存了不同的記錄。
    const other = await h.takedown([cid]);
    const otherRecord = (await h.store.get(other))!;
    Object.assign(withdrawnPinOf(otherRecord, cid)!, {
      metadata: { category: 'track', signers: [OTHER], source: 'api', logicalSizeBytes: 1 },
      uploader: OTHER,
    });
    await h.store.put(otherRecord);

    await h.svc.sweepTakedowns(h.now());
    const retried = await h.store.get(own);
    expect(retried?.status).toBe('taken_down');
    expect(withdrawnPinOf(retried, cid)).toMatchObject({ metadata: saved, uploader: UPLOADER });
    await expectConsistent(h);
  });
});

describe('收件匣只含該上傳者的 CID', () => {
  it('兩位上傳者各有 CID 的案件：各自的 entry 只含自己的 CID，鍵集合完全相同', async () => {
    const h = await harness();
    const mine = h.content('inbox uploader cid');
    const theirs = h.content('inbox other uploader cid');
    h.seedPin(UPLOADER, mine);
    h.seedPin(OTHER, theirs);
    const noticeId = await h.takedown([mine, theirs]);

    for (const [peer, cid] of [
      [UPLOADER, mine],
      [OTHER, theirs],
    ] as const) {
      expect(await h.svc.uploaderInboxNotice(peer, noticeId)).toEqual({
        noticeId,
        affectedCIDs: [cid],
        legalStatus: 'taken_down',
        resourceAvailability: 'withdrawn',
        resourceByCid: { [cid]: 'withdrawn' },
        litigationHold: false,
        updatedAt: expect.any(Number),
      });
      expect((await h.svc.uploaderInboxPage(peer, null)).entries).toEqual([
        expect.objectContaining({ noticeId, cidCount: 1 }),
      ]);
    }

    await h.svc.adminDecide(noticeId, 'restore', '反通知期滿');
    await h.round();
    for (const [peer, cid] of [
      [UPLOADER, mine],
      [OTHER, theirs],
    ] as const) {
      expect(await h.svc.uploaderInboxNotice(peer, noticeId)).toEqual({
        noticeId,
        affectedCIDs: [cid],
        legalStatus: 'restored_after_counter',
        resourceAvailability: 'available',
        resourceByCid: { [cid]: 'restored' },
        litigationHold: false,
        updatedAt: expect.any(Number),
      });
      expect((await h.svc.uploaderInboxPage(peer, null)).entries).toEqual([
        expect.objectContaining({
          noticeId,
          cidCount: 1,
          resourceCounts: { withdrawn: 0, restoring: 0, restored: 1, absent: 0, unrestorable: 0 },
        }),
      ]);
    }
    await expectConsistent(h);
  });
});

describe('兩張通知共用 CID：pin 記錄交接，最終恰好 re-pin 一次', () => {
  /** 共用 CID 已由 A 下架、再由 B 下架；回傳兩張案號。 */
  const twoTakedowns = async (h: Harness, cid: string): Promise<{ a: string; b: string }> => {
    h.seedPin(UPLOADER, cid);
    const a = await h.takedown([cid]);
    const b = await h.takedown([cid]);
    return { a, b };
  };

  it('後下架的案件從擋住 CID 的案件取得上傳者與 pin metadata', async () => {
    const h = await harness();
    const cid = h.content('handover from blocker');
    const { a, b } = await twoTakedowns(h, cid);
    const pinA = withdrawnPinOf(await h.store.get(a), cid);
    const pinB = withdrawnPinOf(await h.store.get(b), cid);
    expect(pinB?.metadata).toEqual(pinA?.metadata);
    expect(pinB?.metadata).toMatchObject({ signers: [UPLOADER], source: 'api' });
    expect(pinB?.uploader).toBe(UPLOADER);
    expect(await h.store.countNotRestoredTakedowns(UPLOADER)).toBe(2);
  });

  it('A 先恢復：A 的 CID 恢復中（被 B 擋住）；B 恢復時 re-pin；A 重試時判定已恢復', async () => {
    const h = await harness();
    const cid = h.content('shared a first');
    const { a, b } = await twoTakedowns(h, cid);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await h.svc.adminDecide(a, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(a, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'blocked-by-other-notice',
    });
    expect(h.takedowns.isTakenDown(cid)).toBe(true);
    expect(h.blockGets.get(cid)).toBeUndefined();
    await expectConsistent(h);

    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.round();
    expect(await h.resourceOf(a, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'blocked-by-other-notice',
    });
    expect(h.cluster.pinCalls).toEqual([]);

    await h.svc.adminDecide(b, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(b, cid)).toMatchObject({ status: 'restored', outcome: 'repinned' });
    expect(h.cluster.pins.get(cid)?.meta).toMatchObject({ signers: [UPLOADER], source: 'api' });

    h.advance(DMCA_RESTORE_RETRY_MAX_MS);
    await h.svc.retryDueRestores(h.now());
    expect(await h.resourceOf(a, cid)).toMatchObject({
      status: 'restored',
      outcome: 'already-pinned',
    });
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
    await expectConsistent(h);
  });

  it('B 先恢復：B 的 CID 恢復中（被 A 擋住）；A 恢復時 re-pin；B 重試時判定已恢復', async () => {
    const h = await harness();
    const cid = h.content('shared b first');
    const { a, b } = await twoTakedowns(h, cid);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await h.svc.adminDecide(b, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(b, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'blocked-by-other-notice',
    });
    await h.svc.adminDecide(a, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(a, cid)).toMatchObject({ status: 'restored', outcome: 'repinned' });

    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.round();
    expect(await h.resourceOf(b, cid)).toMatchObject({
      status: 'restored',
      outcome: 'already-pinned',
    });
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    await expectConsistent(h);
  });

  it('同時到期：自動恢復解除兩張的法律狀態，排程器那一輪 CID 只 re-pin 一次，另一張判定已恢復', async () => {
    const h = await harness();
    const cid = h.content('shared both due');
    const { a, b } = await twoTakedowns(h, cid);
    await h.markRestoreEligible(a);
    await h.markRestoreEligible(b);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await h.svc.sweepCounterRestores(h.now());
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    expect(h.cluster.pinCalls).toEqual([]);
    await h.round();
    const states = [await h.resourceOf(a, cid), await h.resourceOf(b, cid)];
    expect(states.map((state) => state?.outcome).sort()).toEqual(['already-pinned', 'repinned']);
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    expect(await h.svc.nextRestoreRetryAt()).toBeUndefined();
    await expectConsistent(h);
  });

  it('兩張同時由營運者 restore：CID 只 re-pin 一次', async () => {
    const h = await harness();
    const cid = h.content('shared concurrent operators');
    const { a, b } = await twoTakedowns(h, cid);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await Promise.all([
      h.svc.adminDecide(a, 'restore', '反通知期滿'),
      h.svc.adminDecide(b, 'restore', '反通知期滿'),
    ]);
    await h.round();
    expect((await h.resourceOf(a, cid))?.status).toBe('restored');
    expect((await h.resourceOf(b, cid))?.status).toBe('restored');
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    await expectConsistent(h);
  });

  it('A 恢復中時 B 才下架：B 從恢復中的 A 取得 pin 記錄；A 不 re-pin；B 恢復時 re-pin，A 重試時判定已恢復', async () => {
    const h = await harness();
    const cid = h.content('shared a restoring then b');
    h.seedPin(UPLOADER, cid);
    const a = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.failNextBlockGet(cid, new TypeError('fetch failed'));
    await h.svc.adminDecide(a, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(a, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'content-check-failed',
    });

    const b = await h.takedown([cid]);
    const handedOver = withdrawnPinOf(await h.store.get(b), cid);
    expect(handedOver?.metadata).toEqual(withdrawnPinOf(await h.store.get(a), cid)?.metadata);
    expect(handedOver?.uploader).toBe(UPLOADER);
    expect(h.takedowns.isTakenDown(cid)).toBe(true);

    const reads = h.blockGets.get(cid);
    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.svc.retryDueRestores(h.now());
    expect(await h.resourceOf(a, cid)).toMatchObject({
      status: 'restoring',
      retryReason: 'blocked-by-other-notice',
    });
    expect(h.blockGets.get(cid)).toBe(reads);
    expect(h.cluster.pinCalls).toEqual([]);
    await expectConsistent(h);

    await h.svc.adminDecide(b, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(b, cid)).toMatchObject({ status: 'restored', outcome: 'repinned' });
    h.advance(DMCA_RESTORE_RETRY_MAX_MS);
    await h.svc.retryDueRestores(h.now());
    expect(await h.resourceOf(a, cid)).toMatchObject({
      status: 'restored',
      outcome: 'already-pinned',
    });
    expect(pinCallsOf(h, cid)).toBe(1);
    await expectConsistent(h);
  });

  it('同一 CID 的兩次嘗試依序進行：後一次在前一次的 re-pin 完成之後才查 Cluster，判定已恢復，pin 與入帳各一次', async () => {
    const h = await harness();
    const cid = h.content('shared attempts in sequence');
    h.seedPin(UPLOADER, cid);
    // older 先下架；newer 較晚受理，列出案卷時排在 older 之前。
    const older = await h.takedown([cid]);
    h.advance(1);
    const newer = await h.takedown([cid]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await h.svc.adminDecide(newer, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(newer, cid)).toMatchObject({
      retryReason: 'blocked-by-other-notice',
    });
    const newerDueAt = (await h.resourceOf(newer, cid))?.nextAttemptAt;
    expect(newerDueAt).toBe(h.now() + DMCA_RESTORE_RETRY_BASE_MS);

    // older 對該 CID 的嘗試停在 re-pin（此時 newer 未到期）。
    const held = h.cluster.holdPin(cid, 'on-resolve');
    await h.svc.adminDecide(older, 'restore', '反通知期滿');
    const olderAttempt = h.svc.retryDueRestores(h.now());
    await held.sent;
    const clusterGet = vi.spyOn(h.cluster, 'get');

    // newer 對同一 CID 的嘗試：讀到 newer 的案卷之後讓它走到下一個等待點。
    const get = h.store.get.bind(h.store);
    const readNewer = new Promise<void>((resolve) => {
      h.store.get = async (id) => {
        const record = await get(id);
        if (id === newer) resolve();
        return record;
      };
    });
    const newerAttempt = h.svc.retryDueRestores(newerDueAt!);
    await readNewer;
    for (let turn = 0; turn < 20; turn += 1) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    expect(clusterGet).not.toHaveBeenCalled();
    expect(h.commitsOf(cid)).toBe(0);

    held.release();
    await olderAttempt;
    await newerAttempt;
    expect(clusterGet).toHaveBeenCalledWith(cid);
    expect(await h.resourceOf(older, cid)).toMatchObject({
      status: 'restored',
      outcome: 'repinned',
    });
    expect(await h.resourceOf(newer, cid)).toMatchObject({
      status: 'restored',
      outcome: 'already-pinned',
    });
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    await expectConsistent(h);
  });

  it('擋住 CID 的案件恢復時沒有該 CID 的 pin 記錄：該案件判定無法自動恢復，恢復中的案件重試時以自己的 pin 記錄 re-pin', async () => {
    const h = await harness();
    const cid = h.content('shared blocker without record');
    const { a, b } = await twoTakedowns(h, cid);
    // B 保存的記錄沒有這個 CID。
    const recordB = (await h.store.get(b))!;
    recordB.pinsByContent = { [cid]: [] };
    await h.store.put(recordB);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await h.svc.adminDecide(a, 'restore', '反通知期滿');
    await h.round();
    expect(await h.resourceOf(a, cid)).toMatchObject({ retryReason: 'blocked-by-other-notice' });

    await h.svc.adminDecide(b, 'restore', '反通知期滿');
    await h.round();
    expect(h.takedowns.isTakenDown(cid)).toBe(false);
    expect(await h.resourceOf(b, cid)).toMatchObject({
      status: 'unrestorable',
      outcome: 'pin-metadata-missing',
    });
    expect(h.cluster.pinCalls).toEqual([]);

    h.advance(DMCA_RESTORE_RETRY_BASE_MS);
    await h.svc.retryDueRestores(h.now());
    expect(await h.resourceOf(a, cid)).toMatchObject({ status: 'restored', outcome: 'repinned' });
    expect(h.cluster.pins.get(cid)?.meta).toMatchObject({ signers: [UPLOADER], source: 'api' });
    expect(pinCallsOf(h, cid)).toBe(1);
    expect(h.commitsOf(cid)).toBe(1);
    await expectConsistent(h);
  });
});
