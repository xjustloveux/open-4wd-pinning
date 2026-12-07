/**
 * 檢查點之後條目的拉取：向對等節點逐頁取「對方檢查點切面內、本機還沒有的條目」，逐筆送進 log 的
 * 收件路徑。條目是否收下完全由 log 判定（准入、存取控制、簽章、切面與容量），本模組不寫入任何
 * 儲存，也不把取回的內容交給檢查點採納流程。
 *
 * 與 heads 交換的分工：heads 交換收到對方的極大元素後，向同一來源逐筆取本機缺的祖先，單一來源
 * 每個窗口可補的祖先筆數有限，單次走訪也有筆數上限；超過時整批不落盤。這時改由本模組由切面往前
 * 分頁補齊：每頁的條目依時鐘升冪，parent 都已在本機，不需要再取祖先。
 *
 * 一次只跑一輪。一輪依序詢問請求端列出的每個來源（至多一次查詢的來源數）：一個來源取到尾端
 * 之後仍詢問其餘來源，因為各來源的切面不一定相同；至少一個來源取到尾端、而且這一輪結束時沒有保留
 * 著等下一輪接著取的暫存（見下），才算完成。切面容量不足時立即結束，不換來源。背景拉取沒有取到尾端時依退避間隔重試，次數用完後停止，等下一次要求。停止時
 * 中止進行中的請求並撤除計時器。
 *
 * 本機 heads 數的上限：條目依（時鐘、hash）升冪逐筆送來，合併條目排在它合併的各筆之後，所以收到
 * 一半時「本機切面加上已收到的條目」的極大元素可能多於 heads 上限。這時收件路徑把條目放在記憶體
 * 暫存（可跨頁累積），等合併條目到了、極大元素回到上限以內才一次寫入；本機儲存的 heads 與請求帶的
 * 極大元素在這之前都不變。暫存只屬於一個來源：向它取條目結束時（取到尾端、失敗、中止或換來源）
 * 還沒寫入的條目一律丟棄，下一輪重新取；唯一的例外是來源回報額度用完（見下）。
 *
 * 來源回報額度用完時暫存裡還有條目：暫存不丟棄，這一輪到此結束（其餘來源這一輪不問，向別的來源
 * 取條目會換掉暫存），而且不算完成——即使排在前面的來源已取到尾端；下一輪先向同一個來源由上次的
 * 位置接著取，再問其餘來源。背景拉取因此等一段額度窗口後繼續，不會在還有暫存待接著取時結束。要等到
 * 合併條目才寫得進去的區段因此可以比一個額度窗口可取的頁數長。保留有三個條件與界線：這一次向它取
 * 條目至少取得了一頁（接著取的那一輪沒有取得新的一頁就又被限流時，暫存丟棄，照常問其餘來源）；
 * 暫存的本機筆數與位元組上限；以及同一個來源連續保留暫存而沒有任何條目寫入儲存的輪數（預設值見
 * {@link CHECKPOINT_ENTRIES_PULL_STAGED_ROUNDS_WITHOUT_WRITE_MAX}）——到這個輪數時暫存丟棄、這一輪
 * 照常問其餘來源，來源不記入拒絕名單，之後向它由頭取並重新計數；有條目寫入的一輪不計，之後重新
 * 起算。等待期間本機最新一代換了、那個來源已不在可詢問的名單上、背景拉取結束或拉取器停止時，保留的
 * 暫存丟棄；本機切面換過而暫存的條目接不上時，接著取的第一筆由收件路徑回報、暫存清空，下一輪由頭
 * 取。
 *
 * 來源回報額度用完時暫存是空的（取到的條目都已寫入或本機早已有）：只保留上一頁最後一筆的位置，
 * 下一輪先向同一個來源由這個位置接著取。位置之前的條目都已在本機，所以不受暫存的三個條件限制，
 * 也不佔住這一輪——其餘來源照常詢問，這一輪是否完成照常判定，已有別的來源留著位置時不覆蓋。
 * 本機最新一代換了、那個來源已不可詢問、它回報的一代與本機不同、背景拉取結束或拉取器停止時位置
 * 不再保留，下一次由頭取。
 *
 * 來源取到尾端而暫存仍沒有寫入時分兩種：來源給的條目自己的極大元素就多於 heads 上限（守規則的
 * 節點寫入儲存的 heads 不會多於上限），來源記入拒絕名單，繼續詢問其餘來源；否則是來源的條目與本機
 * 的 heads 合起來才超過，屬本機限制，這一輪以 local-limit 結束。暫存到達本機的筆數或位元組上限、
 * 本機沒能完成某一筆的驗證、暫存期間本機切面換過，都不是來源的問題，不記入拒絕名單。
 *
 * 來源回報額度用完的一輪不算失敗：等一段額度窗口後再拉（保留了暫存時接著取），不消耗重試次數。這種不計次的輪數在一次
 * 背景拉取中有上限（預設值見 {@link CHECKPOINT_ENTRIES_PULL_MAX_RATE_LIMITED_ROUNDS}），超過後
 * 照常消耗重試次數，所以一次背景拉取的總輪數不超過「上限＋1＋退避表的項數」。消耗重試次數的一輪結束
 * 時還保留著暫存的話，下一輪前等退避表的那一項與額度窗口中較長的一個。
 */
import type { CID } from '@open4wd/interfaces';
import { LEDGER_SYNC_PEER_WINDOW_MS } from './bounded-sync';
import type { DiscardedPulledEntries, PulledLedgerEntryResult } from './bounded-events-database';
import type { CheckpointSyncClient } from './checkpoint-sync-client';
import type { CheckpointSyncEntriesCursor } from './checkpoint-sync-protocol';

/** 單一來源一輪最多取幾頁的預設值；切面上限一萬筆、每頁至多 512 筆時約 20 頁。 */
export const CHECKPOINT_ENTRIES_PULL_MAX_PAGES_PER_SOURCE = 64;

/**
 * 一次背景拉取中，因來源額度用完而不消耗重試次數的輪數上限。切面上限一萬筆、每頁至多 512 筆時
 * 約 20 頁；單一來源每個窗口受理 8 個條目請求，約需 3 個窗口，取其兩倍多一點作為餘裕。
 */
export const CHECKPOINT_ENTRIES_PULL_MAX_RATE_LIMITED_ROUNDS = 8;

/**
 * 同一個來源連續幾輪「被限流時暫存裡還有條目、而這一輪沒有任何條目寫入儲存」就不再保留暫存：到
 * 這個輪數的那一輪丟棄暫存、照常問其餘來源；有條目寫入的一輪不計。整段都要等到最後才寫得進去的
 * 區段因此要在沒有任何條目寫入的連續三輪之內取到尾端。每一輪可取的量由來源每個窗口的條目請求數
 * 與回應位元組預算決定；來源的額度另被其他請求用掉時每一輪取得較少，區段可能在第三輪仍沒有取到
 * 尾端，暫存丟棄。
 */
export const CHECKPOINT_ENTRIES_PULL_STAGED_ROUNDS_WITHOUT_WRITE_MAX = 3;

/** {@link createCheckpointEntriesPuller} 的選項。 */
export interface CheckpointEntriesPullerOptions {
  /** 檢查點同步協定的請求端：取條目的一頁、列出可詢問的來源、記入拒絕名單。 */
  readonly client: Pick<CheckpointSyncClient, 'fetchEntries' | 'candidates' | 'markRejected'>;
  /** 本機最新已採納的一代（log 的邊界所依的那一代）；尚無檢查點時為 null。 */
  latestCheckpoint(): Promise<CID | null>;
  /** 本機 log：目前切面的極大元素、逐筆取回條目的收件路徑，以及丟棄它的記憶體暫存。 */
  readonly log: {
    heads(): Promise<string[]>;
    joinPulledEntry(bytes: Uint8Array, source: string): Promise<PulledLedgerEntryResult>;
    discardPulledEntries(): Promise<DiscardedPulledEntries>;
  };
  /** 背景拉取沒有取到尾端時的重試退避（毫秒）：第 n 次重試前等第 n 項，用完後不再重試。 */
  readonly retryDelaysMs: readonly number[];
  /** 單一來源一輪最多取幾頁；省略時為 {@link CHECKPOINT_ENTRIES_PULL_MAX_PAGES_PER_SOURCE}。 */
  readonly maxPagesPerSource?: number;
  /** 來源額度用完的一輪之後等多久再拉；省略時為回應端每來源額度的窗口長度。 */
  readonly rateLimitedDelayMs?: number;
  /**
   * 一次背景拉取中不消耗重試次數的輪數上限；省略時為
   * {@link CHECKPOINT_ENTRIES_PULL_MAX_RATE_LIMITED_ROUNDS}。
   */
  readonly maxRateLimitedRounds?: number;
  /**
   * 同一個來源連續保留暫存而沒有寫入的輪數上限；省略時為
   * {@link CHECKPOINT_ENTRIES_PULL_STAGED_ROUNDS_WITHOUT_WRITE_MAX}。
   */
  readonly maxStagedRoundsWithoutWrite?: number;
}

/** 一輪中單一來源的結果。 */
export type CheckpointEntriesPullSourceResult =
  /** 取到來源切面的尾端。 */
  | 'complete'
  /** 本機切面容量不足，條目沒有收下。 */
  | 'capacity'
  /** 來源最新已採納的一代與本機不同。 */
  | 'anchor-mismatch'
  /** 來源沒有回應或傳輸失敗。 */
  | 'unreachable'
  /** 來源回報暫時無法回答。 */
  | 'unavailable'
  /** 來源回報這個窗口的額度已用完。 */
  | 'rate-limited'
  /** 回應無法解讀、與請求不符，或條目順序不是升冪；來源已在拒絕名單上。 */
  | 'rejected'
  /** 來源給的條目沒有通過收件驗證；來源已記入拒絕名單。 */
  | 'invalid-entry'
  /** 條目被拒時本機最新已採納的一代已經不是發出請求時的那一代；不歸咎來源。 */
  | 'anchor-changed'
  /** 到達單一來源一輪的頁數上限仍未到尾端。 */
  | 'page-limit'
  /** 本機收件路徑失敗（儲存失敗或 log 已關閉）；不歸咎來源。 */
  | 'failed'
  /**
   * 記憶體暫存到達本機的筆數或位元組上限，或來源取到尾端後它的條目與本機的 heads 合起來仍多於
   * heads 上限；暫存的條目沒有寫入。不歸咎來源。
   */
  | 'local-limit'
  /**
   * 來源取到尾端，它給的條目自己的極大元素仍多於 heads 上限；暫存的條目沒有寫入，來源已記入拒絕
   * 名單。
   */
  | 'unmerged'
  /** 暫存期間本機切面換過，暫存的條目已接不上；暫存已丟棄。不歸咎來源。 */
  | 'staging-stale'
  /** 本機沒能完成條目的驗證（驗證途中失敗，不是驗出不合格）；不歸咎來源。 */
  | 'unverified';

/** 一輪拉取的結果。 */
export interface CheckpointEntriesPullReport {
  /**
   * complete：至少一個來源取到尾端（其餘來源的結果見 sources），而且沒有保留著等下一輪接著取的
   * 暫存；capacity：本機切面容量不足；anchor-mismatch：詢問到的來源都與本機不在同一代；
   * incomplete：沒有來源取到尾端，或有來源被限流而保留著暫存、等下一輪接著取；no-source：
   * 沒有可詢問的來源；local-limit：記憶體暫存到達本機上限，或來源取到尾端後它的條目與本機的
   * heads 合起來仍多於 heads 上限；stopped：已停止。
   */
  readonly outcome:
    | 'complete'
    | 'capacity'
    | 'anchor-mismatch'
    | 'incomplete'
    | 'no-source'
    | 'local-limit'
    | 'stopped';
  /** 這一輪寫入儲存並進入切面的條目數；仍在暫存就被丟棄的不計。 */
  readonly committed: number;
  /** 依詢問順序，各來源的結果。 */
  readonly sources: readonly {
    readonly peer: string;
    readonly result: CheckpointEntriesPullSourceResult;
  }[];
}

/** 檢查點之後條目的拉取器。 */
export interface CheckpointEntriesPuller {
  /** 立即拉一輪並回傳結果；已有一輪進行中時回同一輪的結果。不排重試。 */
  pull(): Promise<CheckpointEntriesPullReport>;
  /**
   * 要求背景拉取：沒有進行中的一輪、也沒有排定的重試時開始一輪；沒有取到尾端時依退避間隔重試。
   * 已停止時不做任何事。
   */
  request(): void;
  /** 等背景拉取與它排定的重試全部結束。 */
  idle(): Promise<void>;
  /** 中止進行中的請求、撤除計時器並等進行中的一輪結束；可重複呼叫。 */
  stop(): Promise<void>;
}

const STOPPED: CheckpointEntriesPullReport = { outcome: 'stopped', committed: 0, sources: [] };

/** 向一個來源取條目的位置：上一頁最後一筆（null 表示由頭取），以及暫存裡是否還有條目。 */
interface PullProgress {
  readonly after: CheckpointSyncEntriesCursor | null;
  readonly staged: boolean;
}

/** 向一個來源取了幾頁之後的結果。 */
interface PulledPages {
  readonly result: CheckpointEntriesPullSourceResult;
  /** 寫入儲存的筆數。 */
  readonly committed: number;
  /** 這一次取得的頁數。 */
  readonly pages: number;
  /** 結束時的位置。 */
  readonly progress: PullProgress;
}

/** 建立拉取器。 */
export function createCheckpointEntriesPuller(
  options: CheckpointEntriesPullerOptions,
): CheckpointEntriesPuller {
  const { client, log } = options;
  const maxPages = options.maxPagesPerSource ?? CHECKPOINT_ENTRIES_PULL_MAX_PAGES_PER_SOURCE;
  const rateLimitedDelayMs = options.rateLimitedDelayMs ?? LEDGER_SYNC_PEER_WINDOW_MS;
  const maxRateLimitedRounds =
    options.maxRateLimitedRounds ?? CHECKPOINT_ENTRIES_PULL_MAX_RATE_LIMITED_ROUNDS;
  const maxStagedRoundsWithoutWrite =
    options.maxStagedRoundsWithoutWrite ?? CHECKPOINT_ENTRIES_PULL_STAGED_ROUNDS_WITHOUT_WRITE_MAX;
  const controller = new AbortController();
  let stopped = false;
  let running: Promise<CheckpointEntriesPullReport> | null = null;
  /** 背景拉取（含等待中的重試）；沒有時為 null。 */
  let background: Promise<void> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeRetry: (() => void) | null = null;

  /**
   * 保留著暫存（或暫存是空的、只保留位置）、等額度窗口過去後要接著取的來源：當時的本機最新一代、
   * 上一頁最後一筆的位置，以及至今連續幾輪保留暫存而沒有寫入。沒有時為 null。
   */
  let resume: {
    readonly peer: string;
    readonly checkpoint: CID | null;
    readonly progress: PullProgress;
    readonly roundsWithoutWrite: number;
  } | null = null;

  /** 丟棄暫存；丟棄失敗時當作暫存是空的。 */
  const discardStaging = (): Promise<DiscardedPulledEntries> =>
    log.discardPulledEntries().catch(() => ({ staged: 0, exceedsHeadsLimit: false }));

  /** 放棄接著取：丟棄保留的暫存。沒有保留時不做事。 */
  const dropResume = async (): Promise<void> => {
    if (resume === null) return;
    resume = null;
    await discardStaging();
  };

  /**
   * 向一個來源取條目，結束時丟棄仍在暫存的條目——來源回報額度用完、這一次至少取得一頁而暫存裡還有
   * 條目時例外：暫存保留（retained），下一輪由上次的位置接著取；連續保留而沒有寫入的輪數到上限時
   * 不再保留。取到尾端而暫存仍沒有寫入時，依被丟棄的條目自己是否已超過 heads 上限決定歸咎來源或
   * 回報本機限制。
   */
  const pullFrom = async (
    peer: string,
    checkpoint: CID | null,
  ): Promise<{
    result: CheckpointEntriesPullSourceResult;
    committed: number;
    retained: boolean;
  }> => {
    const resumed =
      resume !== null && resume.peer === peer && resume.checkpoint === checkpoint ? resume : null;
    // 只取走自己的位置：別的來源只留了位置（沒有暫存）時，向這個來源取條目不改動它。
    if (resumed !== null) resume = null;
    let pulled: PulledPages;
    try {
      pulled = await pullPages(
        peer,
        checkpoint,
        resumed?.progress ?? { after: null, staged: false },
      );
    } catch (cause) {
      await discardStaging();
      throw cause;
    }
    const { result, committed } = pulled;
    if (result === 'rate-limited' && pulled.pages > 0 && pulled.progress.staged) {
      // 這一輪有條目寫入時重新起算；一直沒有寫入的來源不能無限期佔住暫存。
      const roundsWithoutWrite = committed > 0 ? 0 : (resumed?.roundsWithoutWrite ?? 0) + 1;
      if (roundsWithoutWrite < maxStagedRoundsWithoutWrite) {
        resume = { peer, checkpoint, progress: pulled.progress, roundsWithoutWrite };
        return { result, committed, retained: true };
      }
    }
    // 被限流而沒有暫存：位置之前的條目都已在本機，只保留位置，下一輪由這裡接著取；不佔住這一輪，
    // 其餘來源照常詢問。已有別的來源留著位置時不覆蓋。
    if (
      result === 'rate-limited' &&
      !pulled.progress.staged &&
      pulled.progress.after !== null &&
      resume === null
    )
      resume = { peer, checkpoint, progress: pulled.progress, roundsWithoutWrite: 0 };
    const discarded = await discardStaging();
    if (result !== 'complete' || discarded.staged === 0)
      return { result, committed, retained: false };
    if (!discarded.exceedsHeadsLimit) return { result: 'local-limit', committed, retained: false };
    client.markRejected(peer);
    return { result: 'unmerged', committed, retained: false };
  };

  /**
   * 由 start 的位置向一個來源逐頁取到尾端或遇到停止條件；回傳結果、寫入儲存的筆數、取得的頁數與
   * 結束時的位置。
   */
  const pullPages = async (
    peer: string,
    checkpoint: CID | null,
    start: PullProgress,
  ): Promise<PulledPages> => {
    let committed = 0;
    let pages = 0;
    let { after, staged } = start;
    const ended = (result: CheckpointEntriesPullSourceResult): PulledPages => ({
      result,
      committed,
      pages,
      progress: { after, staged },
    });
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const page = await client.fetchEntries({
        peer,
        checkpoint,
        have: await log.heads(),
        after,
        signal: controller.signal,
      });
      if (!page.ok) return ended(page.reason);
      pages += 1;
      for (const bytes of page.entries) {
        let joined: PulledLedgerEntryResult;
        try {
          joined = await log.joinPulledEntry(bytes, peer);
        } catch {
          return ended('failed');
        }
        if (!('hash' in joined)) {
          if (joined.outcome === 'capacity') return ended('capacity');
          // 本機的限制或本機沒能驗完：與來源給的內容是否合格無關。
          if (joined.outcome === 'local-limit') return ended('local-limit');
          if (joined.outcome === 'unverified') return ended('unverified');
          if (joined.outcome === 'stale') return ended('staging-stale');
          // 本機在取這一頁之後採納了新的一代時，舊切面的條目本來就會被拒，不是來源的問題。
          if ((await options.latestCheckpoint()) !== checkpoint) return ended('anchor-changed');
          client.markRejected(peer);
          return ended('invalid-entry');
        }
        // 條目必須依（時鐘、hash 字串）嚴格升冪，游標才會前進、一輪才會結束。
        if (
          after !== null &&
          (joined.time < after.time || (joined.time === after.time && joined.hash <= after.hash))
        ) {
          client.markRejected(peer);
          return ended('rejected');
        }
        after = { time: joined.time, hash: joined.hash };
        // 寫入時暫存連同這一筆一起寫入；本機已有的條目不改變暫存。
        if (joined.outcome === 'committed') {
          committed += joined.written;
          staged = false;
        } else if (joined.outcome === 'staged') staged = true;
      }
      if (page.done) return ended('complete');
    }
    return ended('page-limit');
  };

  const round = async (): Promise<CheckpointEntriesPullReport> => {
    const sources: { peer: string; result: CheckpointEntriesPullSourceResult }[] = [];
    let committed = 0;
    try {
      const checkpoint = await options.latestCheckpoint();
      let peers = await client.candidates();
      if (resume !== null) {
        const awaited = resume.peer;
        // 本機最新一代換了，或那個來源已不可詢問：上次的位置不再適用。
        if (resume.checkpoint !== checkpoint || !peers.includes(awaited)) await dropResume();
        else peers = [awaited, ...peers.filter((peer) => peer !== awaited)];
      }
      if (peers.length === 0) return { outcome: 'no-source', committed, sources };
      for (const peer of peers) {
        controller.signal.throwIfAborted();
        const pulled = await pullFrom(peer, checkpoint);
        committed += pulled.committed;
        sources.push({ peer, result: pulled.result });
        // 暫存留著等額度窗口過去：這一輪不再問其餘來源（向別的來源取條目會換掉暫存）。
        if (pulled.retained) break;
        if (pulled.result === 'capacity') return { outcome: 'capacity', committed, sources };
        if (pulled.result === 'local-limit') return { outcome: 'local-limit', committed, sources };
        // 本機的切面已換或收件路徑失敗：換來源也不會有不同的結果。
        if (
          pulled.result === 'anchor-changed' ||
          pulled.result === 'staging-stale' ||
          pulled.result === 'failed'
        )
          break;
      }
      // 還有保留的暫存等下一輪接著取：即使已有來源取到尾端，這一輪也不算完成。只保留位置的不影響。
      const outcome =
        resume?.progress.staged === true
          ? 'incomplete'
          : sources.some(({ result }) => result === 'complete')
            ? 'complete'
            : sources.every(({ result }) => result === 'anchor-mismatch')
              ? 'anchor-mismatch'
              : 'incomplete';
      return { outcome, committed, sources };
    } catch (cause) {
      if (stopped) return { outcome: 'stopped', committed, sources };
      throw cause;
    }
  };

  const pull = (): Promise<CheckpointEntriesPullReport> => {
    if (stopped) return Promise.resolve(STOPPED);
    if (running !== null) return running;
    const current = round().finally(() => {
      if (running === current) running = null;
    });
    running = current;
    return current;
  };

  /** 等一段重試間隔；停止時提前結束。 */
  const pause = (delayMs: number): Promise<void> =>
    new Promise<void>((resolve) => {
      wakeRetry = resolve;
      retryTimer = setTimeout(resolve, delayMs);
    }).finally(() => {
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      wakeRetry = null;
    });

  const runBackground = async (): Promise<void> => {
    try {
      await retryRounds();
    } finally {
      // 背景拉取結束後沒有下一輪會接著取：保留的暫存不留下。
      await dropResume();
    }
  };

  const retryRounds = async (): Promise<void> => {
    let rateLimitedRounds = 0;
    for (let attempt = 0; !stopped;) {
      let report: CheckpointEntriesPullReport;
      try {
        report = await pull();
      } catch {
        // 一輪意外失敗（列不出來源、讀不到本機最新一代）：比照沒有取到尾端，依退避重試。
        report = { outcome: 'incomplete', committed: 0, sources: [] };
      }
      if (report.outcome !== 'incomplete' && report.outcome !== 'no-source') return;
      // 有來源額度用完：等額度窗口過去再拉，不算一次失敗；不計次的輪數有上限。
      if (
        rateLimitedRounds < maxRateLimitedRounds &&
        report.sources.some(({ result }) => result === 'rate-limited')
      ) {
        rateLimitedRounds += 1;
        await pause(rateLimitedDelayMs);
        continue;
      }
      const delay = options.retryDelaysMs[attempt];
      if (delay === undefined) return;
      attempt += 1;
      // 還保留著暫存：額度窗口過去之前接著取只會再被限流、暫存跟著丟棄，所以等待不短於窗口。
      await pause(resume?.progress.staged === true ? Math.max(delay, rateLimitedDelayMs) : delay);
    }
  };

  return {
    pull,
    request: () => {
      if (stopped || background !== null) return;
      const current = runBackground().finally(() => {
        if (background === current) background = null;
      });
      background = current;
    },
    idle: async () => {
      while (background !== null) await background;
    },
    stop: async () => {
      stopped = true;
      controller.abort(new Error('checkpoint entries pull stopped'));
      wakeRetry?.();
      await Promise.allSettled([running, background].filter((task) => task !== null));
      await dropResume();
    },
  };
}
