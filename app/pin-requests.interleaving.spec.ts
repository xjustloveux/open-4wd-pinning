/**
 * 多位請求者的保存、取消、整件取消與 DMCA 下架、解除、巡檢、reconcile 隨機交錯，對照參考模型：真的
 * pin／unpin 流程、DMCA 服務與執行器、reconcile 與配額帳，加上記憶體的案卷 store、Cluster 與 Kubo。
 * 每一次 Cluster 與案卷的讀寫之間讓出數個 event loop 輪次，輪次數由種子決定。
 *
 * 參考模型只有一個請求者集合：保存回 200 加入，取消回 200 移除、回 403 表示當時不在集合裡，整件取消回
 * 200 清空，回 504 的可能生效也可能沒有，其餘操作不改變集合。同一位請求者的兩次取消重疊時可以都回 200。作品在下架期間時集合記在案卷裡。每一輪
 * 結束後解除全部案件並等恢復完成，Cluster 的請求者與配額帳必須等於依某個與先後順序相容的次序執行後的
 * 集合。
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
import { ClusterClientError, type PinMeta, type PinRecord } from '../pinning';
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

const WORK = workOf(1, contentDagOf(contentBytes(512)));
const LIMITS = { perSignerMaxPins: 1, perSignerMaxSizeGb: 1, globalMaxSizeTb: 1 };
const SIGNERS = ['A', 'B', 'C'];
const HOUR = 60 * 60_000;
const SEEDS = 150;
const LANES = 3;
const OPERATIONS_PER_LANE = 3;

/** `occupy` 讓請求者的個人配額被別的作品用滿，`vacate` 騰出。 */
type Kind =
  'pin' | 'unpin' | 'whole' | 'takedown' | 'lift' | 'sweep' | 'reconcile' | 'occupy' | 'vacate';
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

/** 執行一輪交錯；回傳與參考模型不符的描述，相符時為 undefined。 */
async function runSeed(seed: number, withFaults: boolean): Promise<string | undefined> {
  const random = randomOf(seed * 7919);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const pause = async (): Promise<void> => {
    for (let turns = Math.floor(random() * 5); turns > 0; turns -= 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  let faults = withFaults;
  const pins = new Map<string, PinRecord>();
  /** 對 Cluster 的一次寫入；有故障時可能在生效之前或之後回錯誤。 */
  const write = async (method: string, apply: () => void): Promise<void> => {
    const chance = faults ? random() : 1;
    const failure = new ClusterClientError(method, '/pins', 500, 'model failure');
    await pause();
    if (chance < 0.1) throw failure;
    apply();
    await pause();
    if (chance < 0.2) throw failure;
  };
  const read = async <T>(value: () => T): Promise<T> => {
    await pause();
    const result = structuredClone(value());
    await pause();
    return result;
  };
  const cluster = {
    pin: (cid: string, meta: PinMeta) =>
      write('POST', () => pins.set(cid, { cid, meta: structuredClone(meta) })),
    unpin: (cid: string) =>
      write('DELETE', () => {
        if (!pins.delete(cid)) throw new ClusterClientError('DELETE', '/pins', 404, 'not pinned');
      }),
    get: (cid: string) => read(() => pins.get(cid)),
    async *list() {
      yield* await read(() => [...pins.values()]);
    },
    peers: async () => 1,
  };
  const kubo = createKuboRepoModel();
  const quota = availableQuotaLedger(LIMITS);
  const takedowns = new DmcaTakedownSet();
  const mail = createCapturingMailer();
  let now = 1_700_000_000_000;
  const service = createDmcaService({
    store: memoryStore(pause),
    mailer: mail,
    executor: createDmcaLifecycleExecutor({
      cluster,
      kubo,
      quota,
      currentState: emptyDerivedState,
    }),
    clock: { now: () => now },
    takedowns,
    agentEmail: 'agent@example.org',
  });
  const deps = {
    quota,
    cluster,
    takedowns,
    heldRequests: service,
    denyList: { isBlacklisted: () => false },
    pinTimeoutMs: 60_000,
    pinExecutor: createPinExecutor({
      cluster,
      kubo,
      blocks: sourceOf(WORK),
      currentState: emptyDerivedState,
    }),
  };

  const cases: string[] = [];
  const takeDown = async (): Promise<void> => {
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
    const record = await service.getNotice(noticeId);
    if (record?.status === 'taken_down') {
      await service.adminDecide(noticeId, 'restore', 'restore').catch(() => undefined);
    }
    await service.retryDueRestores((now += HOUR));
  };
  const reconcile = async (): Promise<void> => {
    const { checkpoint, state } = fakeCheckpoint();
    const { blocks } = fakeCtx();
    const beforeTakedownUnpin = (record: PinRecord) => service.recordWithdrawnPin(record);
    await reconcileCheckpoint(
      { cluster, kubo, blocks, quota, takedowns, beforeTakedownUnpin },
      checkpoint,
      state,
    );
  };

  let moment = 0;
  const operations: Operation[] = [];
  const perform = async (kind: Kind, signer: string): Promise<void> => {
    const operation: Operation = {
      kind,
      signer,
      start: (moment += 1),
      end: Number.POSITIVE_INFINITY,
      status: 200,
    };
    operations.push(operation);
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
    else await reconcile();
    if (operation.status !== 504) operation.end = moment += 1;
  };

  await Promise.all(
    Array.from({ length: LANES }, async () => {
      for (let count = 0; count < OPERATIONS_PER_LANE; count += 1) {
        await pause();
        await perform(pick(KINDS), pick(SIGNERS));
      }
    }),
  );
  faults = false;
  // 回 504 的操作在背景結束：取得變更權時它們的寫入已處理完，之後是案卷的更新。
  await vi.waitFor(() => expect(quota.hasReservation(WORK.root)).toBe(false));
  (await quota.lockCid(WORK.root))();
  await vi.waitFor(() =>
    expect(SIGNERS.some((signer) => service.isCancelling(WORK.root, signer))).toBe(false),
  );
  await service.sweepTakedowns(now);
  for (const noticeId of cases) await lift(noticeId);
  for (const signer of SIGNERS) quota.recordUnpin(`other-${signer}`);
  for (let round = 0; round < 2; round += 1) await service.retryDueRestores((now += HOUR));

  const record = pins.get(WORK.root);
  const final = [...(record?.meta.signers ?? [])].sort().join('');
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
    isExplained(operations, final) ? '' : 'requesters',
    (record !== undefined) === (final !== '') ? '' : 'record',
    // Cluster 回錯誤之後取消或寫回也失敗時，配額帳與 Cluster 由下一次重建對齊。
    withFaults || (charged === final && quota.hasPin(WORK.root) === (final !== '')) ? '' : 'ledger',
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
  it.each([
    ['Cluster 正常', false],
    ['Cluster 寫入隨機回錯誤', true],
  ])(
    '%s：請求者集合與參考模型相符',
    async (_label, withFaults) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const mismatches: string[] = [];
      for (let seed = 1; seed <= SEEDS; seed += 1) {
        const mismatch = await runSeed(seed, withFaults);
        if (mismatch !== undefined) mismatches.push(mismatch);
      }
      expect(mismatches).toEqual([]);
    },
    60_000,
  );
});
