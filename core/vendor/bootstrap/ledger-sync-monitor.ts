/**
 * 連線之後的同步監看：定期（以及應要求）向對等節點查詢最新檢查點並與本機比對，把結果整理成對外的
 * 同步狀態（LedgerSyncStatus）。
 *
 * 監看只產生狀態與兩種要求，不直接改動帳本：
 * - 來源有本機鏈之後的有效各代時，記為落後，並要求既有的條目同步補條目：呼叫端收到持有來源最新
 *   一代的節點清單，接到條目拉取與一次 heads 交換。之後的採納完全由帳本既有的路徑進行；查詢到的
 *   檢查點不交給檢查點採納流程。
 * - 寬限時間過後本機仍沒有採納到來源的最新一代時，判定原因並標示「建議重新啟動到較新一代」；是否
 *   執行由上層決定。距上一次重新啟動未滿最短間隔時不建議。
 *
 * 來源給出與本機互斥而驗得過的鏈、或兩條互斥的鏈時，記為互斥。來源的鏈驗不過時，請求端已把它記入
 * 拒絕名單，這裡的狀態不變。每一次比對只跑一輪（single-flight）；停止時中止進行中的查詢並撤除計時器。
 *
 * 對外狀態只在一次比對有了結論之後才更新：來源給出本機之後的各代時，先重讀本機最新一代（查詢期間
 * 本機可能已採納了其中幾代，或自己定稿了同一代），依重讀的結果算出還落後幾代，再一次寫入狀態。
 * 重讀完成之前，status() 回的仍是這次比對之前的狀態。
 *
 * 一次比對不一定有結論：讀不到本機的起點、沒有可用的來源、查詢或比對途中失敗、來源給出本機之後的
 * 各代而查詢後重讀本機沒有成功，或監看已停止時，這一次沒有結論——對外狀態裡的落後與互斥可能只是
 * 先前留下的。需要「這一次比對確認過」才能動作的呼叫端用 recheck()，沒有結論時它回 null。
 */
import { Protocol } from '@open4wd/system-constants';
import type {
  CID,
  LedgerSyncBehindReason,
  LedgerSyncQueryOutcome,
  LedgerSyncStatus,
  PeerId,
} from '@open4wd/interfaces';
import { CHECKPOINT_SYNC_LOCAL_SOURCE } from '../ledger';
import type {
  CheckpointSyncClient,
  CheckpointSyncQueryReport,
  LocalCheckpointSyncBase,
} from '../ledger';

const HOUR_MS = 3_600_000;

/** {@link createLedgerSyncMonitor} 的選項。 */
export interface LedgerSyncMonitorOptions {
  /** 檢查點同步協定的請求端。 */
  readonly client: Pick<CheckpointSyncClient, 'query' | 'queryFrom'>;
  /** 讀出本機用來比對的起點（本機已採納的鏈與最新一代之後生效的簽署者集合）。 */
  readBase(): Promise<LocalCheckpointSyncBase>;
  /** 創世簽署者（字串升冪）：本機尚無檢查點時，來源第一代由它簽署。 */
  readonly genesisAuthority: readonly PeerId[];
  /**
   * 發現來源較新時呼叫：要求既有的條目同步補條目。sources 是已知持有來源最新一代的節點。每次
   * 比對出落後各呼叫一次。不得拋出。
   */
  requestCatchUp(sources: readonly string[]): void;
  /** 寬限時間過後仍未追上時判定原因。 */
  diagnose(): Promise<LedgerSyncBehindReason>;
  /** 連線當下的狀態：同步中標記與啟動時的來源旗標。 */
  readonly initial?: {
    readonly trustedBase?: CID | null;
    readonly singleSource?: boolean;
    readonly stale?: boolean;
    readonly unresolved?: boolean;
  };
  /** 上一次重新啟動到較新一代的時間；沒有時為 null。 */
  lastRebaseAt?(): number | null;
  /** 本機時鐘；省略時為 Date.now。 */
  readonly now?: () => number;
  /** 兩次定期比對的間隔；省略時取協定常數。 */
  readonly intervalMs?: number;
  /** 發現落後後等一般同步追上的寬限時間；省略時取協定常數。 */
  readonly graceMs?: number;
  /** 距上一次重新啟動未滿這段時間時不建議再重新啟動；省略時取協定常數。 */
  readonly rebaseMinIntervalMs?: number;
  /** 已知最新一代距本機時鐘超過多久時帶過時旗標；省略時取協定常數。 */
  readonly staleAfterMs?: number;
}

/** 同步監看。 */
export interface LedgerSyncMonitor {
  /** 目前的同步狀態（不做任何 I/O）。 */
  status(): LedgerSyncStatus;
  /** 立即比對一次並回傳比對後的狀態；已有一輪進行中時回同一輪的結果。已停止時回目前狀態。 */
  check(): Promise<LedgerSyncStatus>;
  /**
   * 立即比對一次（已有一輪進行中時共用同一輪）：這一次有結論時回比對後的狀態，沒有結論時回 null
   * （見檔頭）。對外狀態的更新與 check() 相同。
   */
  recheck(): Promise<LedgerSyncStatus | null>;
  /** 開始定期比對：立即比對一次，之後每隔一段間隔一次。已開始或已停止時不做事。 */
  start(): void;
  /** 本機最新已採納的一代可能已前進：重讀本機最新一代並更新落後狀態；不向來源查詢。 */
  noteLocalAdvance(): Promise<void>;
  /** 同步中標記已清除。 */
  noteTrustedBaseCleared(): void;
  /** 中止進行中的查詢、撤除計時器並等進行中的一輪結束；可重複呼叫。 */
  stop(): Promise<void>;
}

type Behind = NonNullable<LedgerSyncStatus['behind']>;

/** 一輪比對的結果：比對後的狀態，以及這一次有沒有結論。 */
interface RoundResult {
  readonly status: LedgerSyncStatus;
  readonly conclusive: boolean;
}

/** 建立同步監看。 */
export function createLedgerSyncMonitor(options: LedgerSyncMonitorOptions): LedgerSyncMonitor {
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? Protocol.ledger.CHECKPOINT_SYNC_REQUERY_INTERVAL_MS;
  const graceMs = options.graceMs ?? Protocol.ledger.CHECKPOINT_SYNC_BEHIND_GRACE_MS;
  const rebaseMinIntervalMs =
    options.rebaseMinIntervalMs ?? Protocol.ledger.CHECKPOINT_SYNC_REBASE_MIN_INTERVAL_MS;
  const staleAfterMs =
    options.staleAfterMs ?? Protocol.ledger.ROOM_PINNED_CHECKPOINT_MAX_AGE_HOURS * HOUR_MS;
  const controller = new AbortController();
  let started = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<RoundResult> | null = null;

  let trustedBase: CID | null = options.initial?.trustedBase ?? null;
  let singleSource = options.initial?.singleSource ?? false;
  let stale = options.initial?.stale ?? false;
  let unresolved = options.initial?.unresolved ?? false;
  let behind: Behind | null = null;
  /** 落後時來源給的各代（本機最新一代之後，由舊到新）。 */
  let remoteChain: readonly CID[] = [];
  let conflict: LedgerSyncStatus['conflict'] = null;
  let lastQuery: LedgerSyncStatus['lastQuery'] = null;

  /** 目前的落後狀態；await 之後重讀用（期間可能已被別的工作更新）。 */
  const currentBehind = (): Behind | null => behind;

  const status = (): LedgerSyncStatus => ({
    trustedBase,
    singleSource,
    stale,
    unresolved,
    behind,
    conflict,
    lastQuery,
  });

  const record = (outcome: LedgerSyncQueryOutcome, report?: CheckpointSyncQueryReport): void => {
    lastQuery = {
      at: now(),
      outcome,
      asked: report?.asked.length ?? 0,
      unreachable: report?.unreachable.length ?? 0,
      rejected: report?.rejected.length ?? 0,
    };
  };

  /**
   * 來源那幾代（由舊到新）之中，本機已採納的鏈含到第幾代；一代都不含時為 -1。以整條本機鏈比對：
   * 本機已超過來源的最新一代時，最新一代不在那幾代之中，但那幾代都在本機的鏈上。
   */
  const adoptedThrough = (generations: readonly CID[], localChain: readonly CID[]): number => {
    const local = new Set(localChain);
    return generations.reduce(
      (last, generation, index) => (local.has(generation) ? index : last),
      -1,
    );
  };

  /** 依本機已採納的鏈在來源那幾代中的位置更新落後狀態；已採納到來源最新一代時解除。 */
  const reconcile = (localChain: readonly CID[]): void => {
    if (behind === null) return;
    const position = adoptedThrough(remoteChain, localChain);
    if (position < 0) return;
    const remaining = remoteChain.length - 1 - position;
    if (remaining === 0) {
      behind = null;
      remoteChain = [];
      return;
    }
    remoteChain = remoteChain.slice(position + 1);
    behind = { ...behind, generations: remaining };
  };

  /** 寬限時間已過仍落後：判定原因，並依最短間隔決定是否建議重新啟動。 */
  const settleGrace = async (): Promise<void> => {
    if (behind === null || now() - behind.since < graceMs) return;
    let reason = behind.reason;
    if (reason === null) {
      try {
        reason = await options.diagnose();
      } catch {
        reason = 'entries-unavailable';
      }
    }
    // 判定原因期間本機可能已經追上。
    const after = currentBehind();
    if (after === null) return;
    const lastRebaseAt = options.lastRebaseAt?.() ?? null;
    behind = {
      ...after,
      reason,
      rebaseAdvised: lastRebaseAt === null || now() - lastRebaseAt >= rebaseMinIntervalMs,
    };
  };

  const round = async (): Promise<RoundResult> => {
    let conclusive = false;
    try {
      const local = await options.readBase();
      if (local.kind === 'unavailable') {
        record('base-unavailable');
        await settleGrace();
        return { status: status(), conclusive };
      }
      const result =
        local.kind === 'genesis'
          ? await options.client.query({ signal: controller.signal })
          : await options.client.queryFrom(local.base, { signal: controller.signal });
      const { report } = result;
      if (result.kind === 'conflicting-chains') {
        record('conflicting-chains', report);
        conflict = {
          previous: result.previous,
          candidates: result.candidates,
          localInvolved: result.sources[0] === CHECKPOINT_SYNC_LOCAL_SOURCE,
        };
        conclusive = true;
      } else if (result.kind === 'no-source') {
        // 沒有可用的結果：既有的落後與互斥判斷都維持原樣。
        record('no-source', report);
      } else if (result.kind === 'chain') {
        // 查詢期間本機可能已採納了其中幾代：先重讀本機，再一次更新對外狀態。重讀沒有成功時以
        // 查詢前讀到的為準，但這一次不算有結論（本機可能已經前進）。
        let latest: LocalCheckpointSyncBase = local;
        try {
          const reread = await options.readBase();
          if (reread.kind !== 'unavailable') {
            latest = reread;
            conclusive = true;
          }
        } catch {
          latest = local;
        }
        const chain = result.chain.map(({ cid }) => cid);
        const adopted =
          latest.kind === 'checkpoint' ? adoptedThrough(chain, latest.base.chain) : -1;
        const remaining = chain.slice(adopted + 1);
        // 讀本機期間別的工作可能已更新落後狀態：起算時間與原因由現在的狀態接續。
        const previous = currentBehind();
        record('newer', report);
        conflict = null;
        singleSource = result.flags.singleSource;
        stale = result.flags.stale;
        unresolved = report.unresolved.length > 0;
        remoteChain = remaining;
        behind =
          remaining.length === 0
            ? null
            : {
                generations: remaining.length,
                remoteLatest: result.latest.cid,
                since: previous?.since ?? now(),
                authority:
                  latest.kind === 'genesis' ? [...options.genesisAuthority] : latest.base.authority,
                reason: previous?.reason ?? null,
                rebaseAdvised: false,
              };
        if (behind !== null) options.requestCatchUp(result.tipSources);
      } else {
        record(result.kind, report);
        conflict = null;
        behind = null;
        remoteChain = [];
        singleSource = result.flags.singleSource;
        unresolved = report.unresolved.length > 0;
        stale = local.kind === 'checkpoint' && now() - local.base.timestamp > staleAfterMs;
        conclusive = true;
      }
      await settleGrace();
    } catch {
      conclusive = false;
      if (!stopped) record('failed');
    }
    return { status: status(), conclusive };
  };

  const refreshLocal = async (): Promise<void> => {
    if (behind === null) return;
    try {
      const local = await options.readBase();
      if (local.kind === 'checkpoint') reconcile(local.base.chain);
    } catch {
      // 讀不到本機最新一代時維持原狀，等下一次比對。
    }
  };

  /** 跑一輪比對；已有一輪進行中時回同一輪。已停止時不比對，沒有結論。 */
  const compare = (): Promise<RoundResult> => {
    if (stopped) return Promise.resolve({ status: status(), conclusive: false });
    if (running !== null) return running;
    const current = round().finally(() => {
      if (running === current) running = null;
    });
    running = current;
    return current;
  };
  const check = async (): Promise<LedgerSyncStatus> => (await compare()).status;
  const recheck = async (): Promise<LedgerSyncStatus | null> => {
    const result = await compare();
    return result.conclusive ? result.status : null;
  };

  /** 排定下一次定期比對；落後而寬限時間未滿時，不晚於寬限期滿。 */
  const schedule = (): void => {
    if (stopped) return;
    const untilGrace =
      behind === null || behind.reason !== null
        ? intervalMs
        : Math.max(0, behind.since + graceMs - now());
    timer = setTimeout(
      () => {
        timer = null;
        void check().finally(schedule);
      },
      Math.min(intervalMs, untilGrace),
    );
  };

  return {
    status,
    check,
    recheck,
    start: () => {
      if (started || stopped) return;
      started = true;
      void check().finally(schedule);
    },
    noteLocalAdvance: refreshLocal,
    noteTrustedBaseCleared: () => {
      trustedBase = null;
    },
    stop: async () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      controller.abort(new Error('ledger sync monitor stopped'));
      await Promise.allSettled(running === null ? [] : [running]);
    },
  };
}
