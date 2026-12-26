/**
 * 多位請求者的保存、取消、整件取消與 DMCA 下架、解除、巡檢、reconcile 隨機交錯，對照參考模型：真的
 * pin／unpin 流程、DMCA 服務與執行器、reconcile 與配額帳，加上記憶體的案卷 store、Cluster 與 Kubo。
 * 每一次 Cluster 與案卷的讀寫之間讓出數個 event loop 輪次，輪次數由種子決定。
 *
 * 參考模型只有一個請求者集合：保存回 200 加入，取消回 200 移除、回 403 表示當時不在集合裡，整件取消回
 * 200 清空，回 504 的可能生效也可能沒有，其餘操作不改變集合。同一位請求者的兩次取消重疊時可以都回
 * 200。作品退役的期間集合可能被 reconcile 清空，取消退役之後的保存一律留下。作品在下架期間時集合記在
 * 案卷裡。每一輪結束後取消退役、取消沒有完成的 pin、解除全部案件並等恢復完成，Cluster 的請求者與配額帳
 * 必須等於依某個與先後順序相容的次序執行後的集合；下架期間區塊被 GC 移除的作品恢復結果為 absent，它的
 * 請求者不在集合裡。每一輪結束時配額帳可用、沒有停在恢復中的案件，入帳的作品區塊齊全並受 Kubo pin 保護。
 *
 * Cluster 收下 pin 之後過數個輪次 Kubo 才完成 pin；GC 隨時可能執行，移除 Kubo 沒有 pin 的區塊。服務隨時
 * 可能停止並重新啟動：停止時進行中的操作沒有回應，已送出的寫入照常生效，配額帳與登記由 Cluster 重建。
 * Cluster 讀取也會出錯的輪次最後再保存或取消一次，回應與請求者集合必須等於參考模型的結果，而且
 * 配額帳與 Cluster 一致。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runPinFlow } from '../api';
import { runUnpinFlow } from '../api/unpin-flow';
import { emptyDerivedState } from '../core';
import {
  createDmcaLifecycleExecutor,
  createDmcaService,
  DmcaTakedownSet,
  pinsOf,
  type NoticeRecord,
  type NoticeStore,
} from '../dmca';
import { createCapturingMailer, TEST_OBSERVATION, validNotice } from '../dmca/dmca.test-support';
import {
  ClusterClientError,
  createUnfinishedPins,
  QuotaLedger,
  type PinMeta,
  type PinRecord,
} from '../pinning';
import { isSubsetMetadata, storedRecordOf } from '../pinning/cluster-model.test-support';
import { availableQuotaLedger } from '../pinning/quota.test-support';
import { reconcileCheckpoint } from '../subscriber';
import { fakeCheckpoint, fakeCtx } from '../subscriber/reconcile.test-support';
import {
  contentBytes,
  contentDagOf,
  createKuboRepoModel,
  sourceOf,
  workOf,
} from '../subscriber/work.test-support';
import { createPinExecutor } from './pin-wiring';
import { createQuotaAccounting } from './quota-accounting';

const WORK = workOf(1, contentDagOf(contentBytes(512)));
const LIMITS = { perSignerMaxPins: 1, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 };
const SIGNERS = ['A', 'B', 'C'];
const HOUR = 60 * 60_000;
const SEEDS = 200;
const LANES = 3;
const OPERATIONS_PER_LANE = 3;

/**
 * `occupy` 讓請求者的個人配額被別的作品用滿，`vacate` 騰出；`gc` 移除 Kubo 沒有 pin 的區塊；`retire`
 * 讓作品退役，`reinstate` 取消退役；`cleared` 是退役期間 reconcile 對參考模型的影響，由 `retire` 產生；
 * `restart` 停止服務並重新啟動。
 */
type Kind =
  | 'restart'
  | 'retire'
  | 'reinstate'
  | 'cleared'
  | 'pin'
  | 'unpin'
  | 'whole'
  | 'takedown'
  | 'lift'
  | 'sweep'
  | 'reconcile'
  | 'occupy'
  | 'vacate'
  | 'gc'
  | 'rebuild';
const KINDS = [
  ...['pin', 'pin', 'pin', 'pin', 'unpin', 'unpin', 'unpin', 'whole'],
  ...['takedown', 'takedown', 'lift', 'lift', 'sweep', 'reconcile', 'occupy', 'vacate'],
] as Kind[];

interface Operation {
  readonly kind: Kind;
  readonly signer: string;
  readonly start: number;
  /** 完成的時刻；回 504 的可能在回應之後才生效，為無限大。 */
  end: number;
  status: number;
}

/** 以種子決定的 0–1 亂數（mulberry32）。 */
function randomOf(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** 這次取消進行的期間，是否有另一次會移除同一位請求者的取消。 */
function overlapsCancellation(operation: Operation, operations: readonly Operation[]): boolean {
  return operations.some(
    (other) =>
      other !== operation &&
      (other.kind === 'whole' || (other.kind === 'unpin' && other.signer === operation.signer)) &&
      other.start < operation.end &&
      operation.start < other.end,
  );
}

/** 參考模型中，一次操作之後可能的請求者集合；結果與目前的集合矛盾時為空。 */
function outcomesOf(
  operation: Operation,
  requesters: string,
  operations: readonly Operation[],
): string[] {
  const { kind, signer, status } = operation;
  const has = requesters.includes(signer);
  const without = requesters.replace(signer, '');
  if (kind === 'pin') {
    const joined = [...without, signer].sort().join('');
    if (status === 200) return [joined];
    return status === 504 ? [requesters, joined] : [requesters];
  }
  if (kind === 'unpin') {
    if (status === 200) {
      return has || overlapsCancellation(operation, operations) ? [without] : [];
    }
    if (status === 403) return has ? [] : [requesters];
    return [requesters, without];
  }
  if (kind === 'whole') return status === 200 ? [''] : [requesters, ''];
  if (kind === 'cleared') return [requesters, ''];
  return [requesters];
}

/** 是否有一個與各操作先後順序相容的次序，讓參考模型得到 `final`。 */
function isExplained(operations: readonly Operation[], final: string): boolean {
  const seen = new Set<string>();
  const search = (done: number, requesters: string): boolean => {
    if (done === (1 << operations.length) - 1) return requesters === final;
    const key = `${done}|${requesters}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const pending = operations.flatMap((operation, index) =>
      done & (1 << index) ? [] : [{ operation, index }],
    );
    const firstEnd = Math.min(...pending.map(({ operation }) => operation.end));
    return pending
      .filter(({ operation }) => operation.start < firstEnd)
      .some(({ operation, index }) =>
        outcomesOf(operation, requesters, operations).some((next) =>
          search(done | (1 << index), next),
        ),
      );
  };
  return search(0, '');
}

/** 每次讀寫前後呼叫 `pause` 的記憶體案卷 store；讀出與存入的都是複本。 */
function memoryStore(pause: () => Promise<void>): NoticeStore {
  const records = new Map<string, NoticeRecord>();
  const all = () => [...records.values()].map((record) => structuredClone(record));
  const put = async (record: NoticeRecord): Promise<void> => {
    await pause();
    records.set(record._id, structuredClone(record));
    await pause();
  };
  return {
    create: put,
    put,
    async get(id) {
      await pause();
      const record = structuredClone(records.get(id));
      await pause();
      return record;
    },
    async list(filter) {
      await pause();
      const listed = all().filter(
        ({ status }) => filter?.status === undefined || status === filter.status,
      );
      await pause();
      return listed;
    },
    async noticesWithPin(cid) {
      await pause();
      const found = all().filter((record) => pinsOf(record).some((pin) => pin.cid === cid));
      await pause();
      return found;
    },
    delete: async (id) => void records.delete(id),
    noticesForUploaderDesc: async () => [],
    findByConfirmToken: async (token) => all().find((record) => record.confirmToken === token),
    findPendingByEmail: async () => undefined,
    countNotRestoredTakedowns: async () => 0,
    close: async () => undefined,
  };
}

/** 等待 Cluster 完成 pin 的兩次查詢之間只讓出一個輪次，時鐘照等待的時間前進。 */
const clock = vi.hoisted(() => ({ skippedMs: 0 }));
vi.mock('node:timers/promises', () => ({
  setTimeout: async (ms: number, _value: unknown, options?: { signal?: AbortSignal }) => {
    clock.skippedMs += ms;
    await new Promise((resolve) => setImmediate(resolve));
    options?.signal?.throwIfAborted();
  },
}));

/**
 * 一輪交錯的條件：Cluster 寫入隨機回錯誤（`faults`），讀取也隨機回錯誤（`reads`）；隨機執行 GC 與配額帳
 * 重建；隨機退役與取消退役；隨機停止並重新啟動；Cluster 把鍵值都已存在的 metadata 視為沒有變更
 * （`subset`）。
 */
interface Conditions {
  readonly faults?: boolean;
  readonly reads?: boolean;
  readonly gc?: boolean;
  readonly retirement?: boolean;
  readonly restarts?: boolean;
  readonly subset?: boolean;
}

/** 服務的一次執行；停止之後它送往外部的呼叫沒有回應。 */
class ServiceRun {
  private stopped = false;
  private end!: () => void;
  readonly ended = new Promise<void>((resolve) => {
    this.end = resolve;
  });

  stop(): void {
    this.stopped = true;
    this.end();
  }

  /** 包裝一個對外呼叫：停止之後不送出，停止之前送出的照常生效而收不到回應。 */
  during<A extends unknown[], R>(call: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    const never = (): Promise<never> => new Promise(() => undefined);
    return async (...args) => {
      if (this.stopped) return never();
      try {
        const result = await call(...args);
        return this.stopped ? await never() : result;
      } catch (error) {
        if (this.stopped) return never();
        throw error;
      }
    };
  }
}

/** 執行一輪交錯；回傳與參考模型不符的描述，相符時為 undefined。 */
async function runSeed(seed: number, conditions: Conditions): Promise<string | undefined> {
  const { reads = false, gc = false, retirement = false } = conditions;
  const { restarts = false, subset = false } = conditions;
  const kinds: readonly Kind[] = [
    ...KINDS,
    ...(gc ? (['gc', 'gc', 'gc', 'rebuild', 'rebuild'] as const) : []),
    ...(retirement
      ? (['retire', 'retire', 'reinstate', 'reinstate', 'reconcile', 'reconcile'] as const)
      : []),
    ...(restarts ? (['restart', 'restart'] as const) : []),
  ];
  const random = randomOf(seed * 7919);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const pause = async (): Promise<void> => {
    for (let turns = Math.floor(random() * 5); turns > 0; turns -= 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  let faults = conditions.faults ?? false;
  const pins = new Map<string, PinRecord>();
  /** 寫入回錯誤之後連線中斷，下一次讀取失敗。 */
  let disconnected = false;
  /** 對 Cluster 的一次寫入；有故障時可能在生效之前或之後回錯誤。 */
  const write = async (method: string, apply: () => void): Promise<void> => {
    const chance = faults ? random() : 1;
    const fail = (): never => {
      disconnected = reads && random() < 0.5;
      throw new ClusterClientError(method, '/pins', 500, 'model failure');
    };
    await pause();
    if (chance < 0.1) fail();
    apply();
    await pause();
    if (chance < 0.2) fail();
  };
  const read = async <T>(value: () => T): Promise<T> => {
    await pause();
    if (faults && reads && (disconnected || random() < 0.05)) {
      disconnected = false;
      throw new Error('model read failure');
    }
    const result = structuredClone(value());
    await pause();
    return result;
  };
  const kubo = createKuboRepoModel();
  const isComplete = (cid: string): boolean =>
    cid === WORK.root
      ? [...WORK.blocks.keys()].every((block) => kubo.stored.has(block))
      : kubo.stored.has(cid);
  /** Kubo 已完成遞迴 pin 的根，GC 只保護它們可達的區塊。 */
  const kuboPinned = new Set<string>();
  /** Cluster 收下 pin 之後，過數個輪次才由 Kubo 完成；屆時缺區塊就停在沒有 pin 的狀態。 */
  const track = async (cid: string): Promise<void> => {
    await pause();
    await pause();
    if (pins.has(cid) && isComplete(cid)) kuboPinned.add(cid);
  };
  const clusterOf = (run: ServiceRun) => {
    const list = run.during(() => read(() => [...pins.values()]));
    return {
      pin: run.during((cid: string, meta: PinMeta) =>
        write('POST', () => {
          if (!subset || !isSubsetMetadata(pins.get(cid), meta)) {
            pins.set(cid, structuredClone(storedRecordOf(cid, meta)));
          }
          void track(cid);
        }),
      ),
      unpin: run.during((cid: string) =>
        write('DELETE', () => {
          kuboPinned.delete(cid);
          if (!pins.delete(cid)) throw new ClusterClientError('DELETE', '/pins', 404, 'not pinned');
        }),
      ),
      get: run.during((cid: string) => read(() => pins.get(cid))),
      isPinned: run.during((cid: string) => read(() => kuboPinned.has(cid))),
      async *list() {
        yield* await list();
      },
      peers: async () => 1,
    };
  };
  let retired = false;
  const denyList = { isBlacklisted: () => false, isRetired: () => retired };
  const mail = createCapturingMailer();
  let now = 1_700_000_000_000;
  const notices = memoryStore(pause);
  /** 啟動服務；Cluster、Kubo 與案卷沿用，其餘狀態是新的。 */
  const boot = (quota: QuotaLedger) => {
    const run = new ServiceRun();
    const cluster = clusterOf(run);
    const unfinished = createUnfinishedPins({ cluster, quota });
    const takedowns = new DmcaTakedownSet();
    const store: NoticeStore = {
      ...notices,
      create: run.during(notices.create),
      put: run.during(notices.put),
      get: run.during(notices.get),
      list: run.during(notices.list),
      noticesWithPin: run.during(notices.noticesWithPin),
    };
    const service = createDmcaService({
      store,
      mailer: mail,
      executor: createDmcaLifecycleExecutor({
        cluster,
        kubo,
        quota,
        currentState: emptyDerivedState,
        unfinished,
      }),
      clock: { now: () => now },
      takedowns,
      ...denyList,
      agentEmail: 'agent@example.org',
    });
    return {
      run,
      accounting: createQuotaAccounting({ cluster, kubo, quota, unfinished }),
      service,
      /** 下架集合由案卷重建完成；完成之前不受理請求。 */
      ready: service.rebuildTakedowns(),
      deps: {
        quota,
        cluster,
        kubo,
        takedowns,
        heldRequests: service,
        denyList,
        unfinished,
        // 缺區塊的 pin 等到時限才失敗；GC 的輪次用短時限。
        pinTimeoutMs: gc ? 100 : 60_000,
        pinExecutor: createPinExecutor({
          cluster,
          kubo,
          blocks: sourceOf(WORK),
          currentState: emptyDerivedState,
        }),
      },
    };
  };
  let live = boot(availableQuotaLedger(LIMITS));

  const cases: string[] = [];
  const takeDown = async (): Promise<void> => {
    const { service } = live;
    const notice = validNotice(`claimant-${cases.length}@example.org`);
    notice.infringingContent = [
      { type: 'part', cid: WORK.content, url: 'https://example.org/part', description: 'listed' },
    ];
    const { noticeId } = await service.submitNotice(notice, TEST_OBSERVATION);
    const token = mail.lastConfirmToken();
    cases.push(noticeId);
    await service.confirmEmail(token);
  };
  const lift = async (noticeId: string | undefined): Promise<void> => {
    if (noticeId === undefined) return;
    const { service } = live;
    const record = await service.getNotice(noticeId);
    if (record?.status === 'taken_down') {
      await service.adminDecide(noticeId, 'restore', 'restore').catch(() => undefined);
    }
    await service.retryDueRestores((now += HOUR));
  };
  const reconcile = async (): Promise<void> => {
    const { checkpoint, state } = fakeCheckpoint({ retired: retired ? [WORK.root] : [] });
    const { blocks } = fakeCtx();
    const { service, deps } = live;
    const beforeTakedownUnpin = (record: PinRecord) => service.recordWithdrawnPin(record);
    await reconcileCheckpoint({ ...deps, blocks, beforeTakedownUnpin }, checkpoint, state);
  };
  const restart = async (): Promise<void> => {
    live.run.stop();
    live = boot(new QuotaLedger(LIMITS));
    const { run, ready, accounting } = live;
    await Promise.race([ready.then(() => accounting.rebuild()), run.ended]);
  };

  let moment = 0;
  const operations: Operation[] = [];
  /** 目前這段退役期間對參考模型的影響；退役前已在途中的保存可能在一次清空之後才完成，所以有兩次。 */
  let clearances: Operation[] = [];
  const retire = (): void => {
    if (retired) return;
    retired = true;
    clearances = [1, 2].map(() => ({
      kind: 'cleared',
      signer: '',
      start: (moment += 1),
      end: Number.POSITIVE_INFINITY,
      status: 200,
    }));
    operations.push(...clearances);
  };
  const reinstate = (): void => {
    retired = false;
    for (const clearance of clearances) clearance.end = moment += 1;
    clearances = [];
  };
  const perform = async (kind: Kind, signer: string): Promise<Operation> => {
    const operation: Operation = {
      kind,
      signer,
      start: (moment += 1),
      end: Number.POSITIVE_INFINITY,
      status: 200,
    };
    operations.push(operation);
    if (kind === 'restart') await restart();
    else {
      const { run, ready } = live;
      let answered = false;
      const work = ready
        .then(() => act(operation))
        .then(
          () => {
            answered = true;
          },
          (error: unknown) => {
            if (!reads) throw error;
          },
        );
      await Promise.race([work, run.ended]);
      // 沒有回應，或因為讀取出錯而失敗：可能生效也可能沒有。
      if (!answered) operation.status = 504;
    }
    if (operation.status !== 504) operation.end = moment += 1;
    return operation;
  };
  const act = async (operation: Operation): Promise<void> => {
    const { kind, signer } = operation;
    const { deps, service, accounting } = live;
    const { quota } = deps;
    if (kind === 'pin') {
      const { status } = await runPinFlow(deps, {
        signer,
        cid: WORK.root,
        category: 'part',
        sizeHintBytes: WORK.totalBytes,
      });
      operation.status = status;
    } else if (kind === 'unpin' || kind === 'whole') {
      const whole = kind === 'whole';
      const { status } = await runUnpinFlow(deps, { signer, cid: WORK.root, whole });
      operation.status = status;
    } else if (kind === 'takedown') await takeDown().catch(() => undefined);
    else if (kind === 'lift') await lift(pick(cases.length === 0 ? [undefined] : cases));
    else if (kind === 'sweep') await service.sweepTakedowns(now);
    else if (kind === 'occupy') {
      const meta: PinMeta = {
        category: 'part',
        signers: [signer],
        source: 'api',
        logicalSizeBytes: 1,
      };
      quota.recordPin({ cid: `other-${signer}`, meta });
    } else if (kind === 'vacate') quota.recordUnpin(`other-${signer}`);
    else if (kind === 'gc') kubo.gc(kuboPinned);
    else if (kind === 'rebuild') await accounting.rebuild();
    else if (kind === 'retire') retire();
    else if (kind === 'reinstate') reinstate();
    else await reconcile();
  };

  await Promise.all(
    Array.from({ length: LANES }, async () => {
      for (let count = 0; count < OPERATIONS_PER_LANE; count += 1) {
        await pause();
        await perform(pick(kinds), pick(SIGNERS));
      }
    }),
  );
  faults = false;
  reinstate();
  const { deps, service, accounting } = live;
  const { quota, unfinished } = deps;
  if (restarts) {
    // 停止之前送出的寫入都生效之後，配額帳依 Cluster 再重建一次。
    for (let writes = 0; writes < 12; writes += 1) await pause();
    await accounting.rebuild();
  }
  // 回 504 的操作在背景結束：取得變更權時它們的寫入已處理完，之後是案卷的更新。
  await vi.waitFor(() => expect(quota.hasReservation(WORK.root)).toBe(false));
  (await quota.lockCid(WORK.root))();
  await vi.waitFor(() =>
    expect(SIGNERS.some((signer) => service.isCancelling(WORK.root, signer))).toBe(false),
  );
  await accounting.ensureAvailable();
  expect(await unfinished.retry()).toBe(0);
  await service.sweepTakedowns(now);
  for (const noticeId of cases) await lift(noticeId);
  for (const signer of SIGNERS) quota.recordUnpin(`other-${signer}`);
  for (let round = 0; round < 2; round += 1) await service.retryDueRestores((now += HOUR));
  // 配額帳不可用時恢復嘗試照常取消缺區塊的 pin，之後的重建因此能完成。
  await accounting.ensureAvailable();
  for (let round = 0; round < 2; round += 1) await service.retryDueRestores((now += HOUR));

  const requestersOf = (record: PinRecord | undefined): string =>
    [...(record?.meta.signers ?? [])].sort().join('');
  const settled = (await Promise.all(cases.map((id) => service.getNotice(id)))).flatMap((notice) =>
    pinsOf(notice!),
  );
  /** 下架期間內容被 GC 移除、恢復結果為 absent 的請求者。 */
  const lost = settled.flatMap(({ resource, metadata }) =>
    resource.status === 'absent' ? (metadata?.signers ?? []) : [],
  );
  const kept = requestersOf(pins.get(WORK.root));
  /** 加回一部分沒有恢復的請求者之後，與參考模型相符。 */
  const explained = [...Array(1 << SIGNERS.length).keys()].some((mask) => {
    const added = SIGNERS.filter((_, index) => mask & (1 << index));
    if (added.some((signer) => !lost.includes(signer) || kept.includes(signer))) return false;
    return isExplained(operations, [...kept, ...added].sort().join(''));
  });
  /** 最後一次請求之後應有的請求者集合與回應。 */
  let expected = kept;
  let answered = true;
  if (reads) {
    const last = await perform(pick(['pin', 'unpin']), pick(SIGNERS));
    const had = kept.includes(last.signer);
    if (last.kind === 'unpin') expected = kept.replace(last.signer, '');
    else if (!had) expected = [...kept, last.signer].sort().join('');
    answered = last.status === (last.kind === 'unpin' && !had ? 403 : 200);
  }
  const record = pins.get(WORK.root);
  const final = requestersOf(record);
  const charged = SIGNERS.filter(
    (signer) =>
      quota.admit({
        cid: 'probe',
        signers: [signer],
        logicalSizeBytes: 1,
        physicalSizeBytes: 1,
      }).reason === 'signer-pins',
  ).join('');
  const problems = [
    answered && final === expected ? '' : 'last-request',
    explained ? '' : 'requesters',
    (record !== undefined) === (final !== '') ? '' : 'record',
    quota.isAccountingAvailable() ? '' : 'accounting',
    settled.some(({ resource }) => resource.status === 'restoring') ? 'restoring' : '',
    quota.hasPin(WORK.root) && !(isComplete(WORK.root) && kuboPinned.has(WORK.root))
      ? 'booked-incomplete'
      : '',
    charged === final && quota.hasPin(WORK.root) === (final !== '') ? '' : 'ledger',
  ].filter((problem) => problem !== '');
  if (problems.length === 0) return undefined;
  const steps = operations.map(
    ({ kind, signer, status, start, end }) => `${kind}${signer}:${status}[${start},${end}]`,
  );
  return `seed ${seed} ${problems.join('+')} final=${final} charged=${charged} ${steps.join(' ')}`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('保存、取消與 DMCA 的隨機交錯', () => {
  it.each<[string, Conditions]>([
    ['Cluster 正常', {}],
    ['Cluster 寫入隨機回錯誤', { faults: true }],
    ['隨時可能執行 GC 與配額帳重建', { gc: true }],
    ['隨時可能退役與取消退役', { retirement: true }],
    ['寫入隨機回錯誤，且隨時可能執行 GC 與配額帳重建', { faults: true, gc: true }],
    [
      '寫入隨機回錯誤，且隨時可能執行 GC、退役與取消退役',
      { faults: true, gc: true, retirement: true },
    ],
    ['讀寫都隨機回錯誤', { faults: true, reads: true }],
    [
      '讀寫都隨機回錯誤，Cluster 略過鍵值都已存在的寫入',
      { faults: true, reads: true, subset: true },
    ],
    ['讀寫都隨機回錯誤，且隨時可能執行 GC 與配額帳重建', { faults: true, reads: true, gc: true }],
    ['隨時可能停止並重新啟動', { restarts: true }],
    ['隨時可能停止並重新啟動，Cluster 略過鍵值都已存在的寫入', { restarts: true, subset: true }],
    [
      '以上全部同時發生',
      { faults: true, reads: true, gc: true, retirement: true, restarts: true, subset: true },
    ],
  ])(
    '%s：請求者集合與參考模型相符',
    async (_label, conditions) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const now = performance.now.bind(performance);
      vi.spyOn(performance, 'now').mockImplementation(() => now() + clock.skippedMs);
      const mismatches: string[] = [];
      for (let seed = 1; seed <= SEEDS; seed += 1) {
        const mismatch = await runSeed(seed, conditions);
        if (mismatch !== undefined) mismatches.push(mismatch);
      }
      expect(mismatches).toEqual([]);
    },
    60_000,
  );
});
