/** 遠端 checkpoint announcement 的獨立有界驗證佇列；不得占用 ledger fold queue。 */
export const CHECKPOINT_ADOPTION_MAX_PENDING = 64;
export const CHECKPOINT_ADOPTION_MAX_PENDING_BYTES = 256 * 1024;
export const CHECKPOINT_ADOPTION_MAX_MESSAGE_BYTES = 8 * 1024;
export const CHECKPOINT_ADOPTION_MAX_CONCURRENCY = 2;
export const CHECKPOINT_ADOPTION_MAX_RETRIES = 1;
export const CHECKPOINT_ADOPTION_NEGATIVE_CACHE_MAX = 256;
/** 未落盤的公告在佇列中（等待中加處理中）同時至多幾則；落盤的公告不計入。 */
export const CHECKPOINT_ADOPTION_MAX_UNSTORED = 16;
/** 同一條目寫入者同時至多幾則未落盤的公告在佇列中。 */
export const CHECKPOINT_ADOPTION_MAX_UNSTORED_PER_WRITER = 1;
/** 未落盤的公告以可重試的結果離開佇列後，同一公告鍵不再以未落盤方式入列的毫秒數。 */
export const CHECKPOINT_ADOPTION_UNSTORED_COOLDOWN_MS = 30_000;
/** 冷卻表的筆數上限；滿了淘汰最舊的一筆。 */
export const CHECKPOINT_ADOPTION_UNSTORED_COOLDOWN_MAX = 256;
/**
 * 優先道的筆數上限（等待中加處理中）；與 CHECKPOINT_ADOPTION_MAX_PENDING 分開計算。優先道只收入列時
 * 本機已有本體的公告，滿了改排一般道。
 */
export const CHECKPOINT_ADOPTION_PRIORITY_MAX_PENDING = 8;
/** 優先道同時處理的公告數；與 CHECKPOINT_ADOPTION_MAX_CONCURRENCY 分開計算。 */
export const CHECKPOINT_ADOPTION_PRIORITY_MAX_CONCURRENCY = 1;

/** 遠端 checkpoint 驗證後的終態或一次性重試裁決。 */
export type CheckpointAdoptionVerdict = 'accepted' | 'rejected' | 'permanent-invalid' | 'retry';

/** 佇列的選填觀察點；由佇列的擁有者提供，拋出的例外會被忽略。 */
export interface CheckpointAdoptionQueueObserver {
  /**
   * 一筆離開佇列（佇列不會再自行處理它）時呼叫一次。unresolved 為 true 表示離開時仍是可重試的
   * 結果（落盤的公告重試用盡，未落盤的公告不重試）：既未採納，也沒有列入 negative cache。stop 中止
   * 或清掉的項目不算 unresolved。unstored 為 true 表示這一筆離開時仍算未落盤的公告。
   */
  onSettled?(key: string, unresolved: boolean, unstored: boolean): void;
}

/**
 * 對單一 announcement 執行完整 adoption 驗證的 handler。priority 為 true 表示這一筆排在優先道：
 * 入列時 isPriority 對它回 true，且優先道當時有空位。
 */
export type CheckpointAdoptionHandler<T> = (
  value: T,
  signal: AbortSignal,
  priority: boolean,
) => Promise<CheckpointAdoptionVerdict>;

interface Pending<T> {
  key: string;
  value: T;
  bytes: number;
  attempt: number;
  /** 這一筆排在優先道。 */
  priority: boolean;
}

/**
 * 與 fold queue 隔離、具 byte/count/concurrency 上限的 checkpoint 驗證佇列。分一般道與優先道：兩道
 * 各有自己的筆數上限與並行上限，共用公告鍵去重、negative cache、未落盤的名額與冷卻、重試規則。
 * 優先道的項目不計入一般道的筆數與等待中的位元組。
 */
export class CheckpointAdoptionQueue<T> {
  /** 對單一 announcement 執行完整 adoption 驗證的 handler。 */
  readonly #handler: CheckpointAdoptionHandler<T>;
  /** 入列時判定這一筆是否符合優先道的條件。 */
  readonly #isPriority: (value: T) => boolean;
  /** 項目離開佇列時的觀察點。 */
  readonly #observer: CheckpointAdoptionQueueObserver;
  /** stop 時取消所有 active handlers 的共用 controller。 */
  readonly #abortController = new AbortController();
  /** 一般道尚未進入 handler 的 FIFO announcements。 */
  readonly #pending: Pending<T>[] = [];
  /** 優先道尚未進入 handler 的 FIFO announcements。 */
  readonly #priorityPending: Pending<T>[] = [];
  /** Active 或 pending keys，用來抑制同時重複驗證。 */
  readonly #keys = new Set<string>();
  /** 有界保存永久無效 keys，避免重複消耗驗證資源。 */
  readonly #negative = new Map<string, true>();
  /** 讀取目前時間（毫秒）；只用於冷卻。 */
  readonly #now: () => number;
  /** 佇列中（等待中加處理中）仍算未落盤的公告：公告鍵對條目寫入者。 */
  readonly #unstored = new Map<string, string>();
  /** 各條目寫入者目前在佇列中的未落盤公告數。 */
  readonly #unstoredPerWriter = new Map<string, number>();
  /** 冷卻表：公告鍵對冷卻開始的時間，依加入順序排列。 */
  readonly #cooldown = new Map<string, number>();
  /** Queue 完全 idle 時需要解除的 drain waiters。 */
  readonly #drainWaiters = new Set<() => void>();
  /** 一般道等待中項目的總 message bytes；優先道的項目不計入。 */
  #pendingBytes = 0;
  /** 一般道目前正在執行的 handler 數。 */
  #active = 0;
  /** 優先道目前正在執行的 handler 數。 */
  #priorityActive = 0;
  /** Stop 後阻止 enqueue 與 retry。 */
  #stopped = false;

  constructor(
    handler: CheckpointAdoptionHandler<T>,
    observer: CheckpointAdoptionQueueObserver = {},
    now: () => number = Date.now,
    isPriority: (value: T) => boolean = () => false,
  ) {
    this.#handler = handler;
    this.#observer = observer;
    this.#now = now;
    this.#isPriority = isPriority;
  }

  /**
   * 在項目數與位元組預算允許時排入 checkpoint 採用工作，回傳是否成功接納。unstoredWriter 有值表示
   * 這是未落盤的公告，值為條目寫入者：另受未落盤名額、每寫入者上限與冷卻約束，得到可重試的結果時
   * 不在佇列內重試。落盤的公告（省略 unstoredWriter）不受這三項約束；同一公告鍵已以未落盤方式在
   * 佇列中時，落盤的公告到達會把那一筆改算落盤。isPriority 對這一筆回 true 且優先道有空位時排進
   * 優先道，否則排進一般道並受一般道的筆數與位元組上限約束。
   */
  enqueue(key: string, value: T, bytes: number, unstoredWriter?: string): boolean {
    if (unstoredWriter === undefined) this.#releaseUnstored(key);
    else if (
      this.#unstored.size >= CHECKPOINT_ADOPTION_MAX_UNSTORED ||
      (this.#unstoredPerWriter.get(unstoredWriter) ?? 0) >=
        CHECKPOINT_ADOPTION_MAX_UNSTORED_PER_WRITER ||
      this.#coolingDown(key)
    )
      return false;
    if (
      this.#stopped ||
      this.#keys.has(key) ||
      this.#negative.has(key) ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > CHECKPOINT_ADOPTION_MAX_MESSAGE_BYTES
    )
      return false;
    const priority = this.#isPriority(value) && this.#priorityHasRoom();
    if (
      !priority &&
      (this.#pending.length + this.#active >= CHECKPOINT_ADOPTION_MAX_PENDING ||
        this.#pendingBytes + bytes > CHECKPOINT_ADOPTION_MAX_PENDING_BYTES)
    )
      return false;
    this.#keys.add(key);
    if (unstoredWriter !== undefined) {
      this.#unstored.set(key, unstoredWriter);
      this.#unstoredPerWriter.set(
        unstoredWriter,
        (this.#unstoredPerWriter.get(unstoredWriter) ?? 0) + 1,
      );
    }
    if (priority) this.#priorityPending.push({ key, value, bytes, attempt: 0, priority });
    else {
      this.#pending.push({ key, value, bytes, attempt: 0, priority });
      this.#pendingBytes += bytes;
    }
    this.#pump();
    return true;
  }

  /** 優先道（等待中加處理中）是否還有空位。 */
  #priorityHasRoom(): boolean {
    return (
      this.#priorityPending.length + this.#priorityActive < CHECKPOINT_ADOPTION_PRIORITY_MAX_PENDING
    );
  }

  /** 兩道都沒有等待中或處理中的項目。 */
  #idle(): boolean {
    return (
      this.#pending.length === 0 &&
      this.#active === 0 &&
      this.#priorityPending.length === 0 &&
      this.#priorityActive === 0
    );
  }

  /**
   * enqueue 是否會只因一般道的容量（筆數或等待中的位元組上限）而拒絕這一筆。重複的鍵、已知無效、
   * 訊息過大或佇列已停止都不是容量問題，回 false。優先道滿了的項目改排一般道，所以被拒收時看的是
   * 一般道的容量。
   */
  lacksCapacityFor(key: string, bytes: number): boolean {
    if (
      this.#stopped ||
      this.#keys.has(key) ||
      this.#negative.has(key) ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > CHECKPOINT_ADOPTION_MAX_MESSAGE_BYTES
    )
      return false;
    return (
      this.#pending.length + this.#active >= CHECKPOINT_ADOPTION_MAX_PENDING ||
      this.#pendingBytes + bytes > CHECKPOINT_ADOPTION_MAX_PENDING_BYTES
    );
  }

  /**
   * durable scan 專用：容量滿時等待 drain 後續掃，不得把 overflow 當成已處理。掃描讀到的是落盤的
   * 公告：同一公告鍵仍以未落盤方式在佇列中時，那一筆改算落盤。
   */
  async enqueueWithBackpressure(key: string, value: T, bytes: number): Promise<boolean> {
    this.#releaseUnstored(key);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > CHECKPOINT_ADOPTION_MAX_MESSAGE_BYTES)
      return false;
    while (!this.#stopped) {
      if (this.#negative.has(key)) return false;
      if (this.#keys.has(key)) return true;
      if (this.enqueue(key, value, bytes)) return true;
      await this.drain();
    }
    return false;
  }

  /** 等待目前已排入的 checkpoint 採用工作全部完成。 */
  async drain(): Promise<void> {
    if (this.#idle()) return;
    await new Promise<void>((resolve) => this.#drainWaiters.add(resolve));
  }

  /** 停止接收新的 checkpoint 工作，並中止尚未開始的背景排程。 */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#abortController.abort();
    for (const item of [...this.#pending, ...this.#priorityPending]) this.#keys.delete(item.key);
    this.#pending.length = 0;
    this.#priorityPending.length = 0;
    this.#pendingBytes = 0;
    await this.drain();
  }

  /** 以 insertion-order LRU 保存永久無效 key。 */
  #rememberInvalid(key: string): void {
    this.#negative.delete(key);
    this.#negative.set(key, true);
    while (this.#negative.size > CHECKPOINT_ADOPTION_NEGATIVE_CACHE_MAX) {
      const oldest = this.#negative.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#negative.delete(oldest);
    }
  }

  /** 該鍵若仍算未落盤的公告，釋放它的未落盤名額與寫入者名額；回傳它原本是否算未落盤。 */
  #releaseUnstored(key: string): boolean {
    const writer = this.#unstored.get(key);
    if (writer === undefined) return false;
    this.#unstored.delete(key);
    const remaining = (this.#unstoredPerWriter.get(writer) ?? 0) - 1;
    if (remaining > 0) this.#unstoredPerWriter.set(writer, remaining);
    else this.#unstoredPerWriter.delete(writer);
    return true;
  }

  /** 該鍵是否仍在冷卻時間內；已到期的紀錄順手移除。 */
  #coolingDown(key: string): boolean {
    const since = this.#cooldown.get(key);
    if (since === undefined) return false;
    if (this.#now() - since < CHECKPOINT_ADOPTION_UNSTORED_COOLDOWN_MS) return true;
    this.#cooldown.delete(key);
    return false;
  }

  /**
   * 把該鍵記入冷卻表，超過上限時淘汰最舊的一筆。未落盤的公告入列前已通過冷卻檢查，到期的紀錄在
   * 那時移除，所以這裡的鍵不在表內，加入後排在最新。
   */
  #startCooldown(key: string): void {
    this.#cooldown.set(key, this.#now());
    while (this.#cooldown.size > CHECKPOINT_ADOPTION_UNSTORED_COOLDOWN_MAX) {
      const oldest = this.#cooldown.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#cooldown.delete(oldest);
    }
  }

  /** 在各道的 concurrency 內啟動下一批 handlers；優先道先啟動。 */
  #pump(): void {
    while (
      !this.#stopped &&
      this.#priorityActive < CHECKPOINT_ADOPTION_PRIORITY_MAX_CONCURRENCY &&
      this.#priorityPending.length > 0
    ) {
      const item = this.#priorityPending.shift()!;
      this.#priorityActive++;
      void this.#run(item);
    }
    while (
      !this.#stopped &&
      this.#active < CHECKPOINT_ADOPTION_MAX_CONCURRENCY &&
      this.#pending.length > 0
    ) {
      const item = this.#pending.shift()!;
      this.#pendingBytes -= item.bytes;
      this.#active++;
      void this.#run(item);
    }
    this.#resolveDrainIfIdle();
  }

  /** 執行單筆已排程工作，並在完成後釋放其併發與容量配額。 */
  async #run(item: Pending<T>): Promise<void> {
    let verdict: CheckpointAdoptionVerdict;
    try {
      verdict = await Promise.race([
        this.#handler(item.value, this.#abortController.signal, item.priority),
        new Promise<CheckpointAdoptionVerdict>((resolve) => {
          if (this.#abortController.signal.aborted) resolve('rejected');
          else
            this.#abortController.signal.addEventListener('abort', () => resolve('rejected'), {
              once: true,
            });
        }),
      ]);
    } catch {
      verdict = 'retry';
    }
    if (item.priority) this.#priorityActive--;
    else this.#active--;
    // 重試排回它所在的那一道。優先道的這一筆剛讓出自己的名額，一定排得回去；一般道沒有空位時與重試
    // 用盡相同。
    const roomForRetry =
      item.priority ||
      (this.#pending.length + this.#active < CHECKPOINT_ADOPTION_MAX_PENDING &&
        this.#pendingBytes + item.bytes <= CHECKPOINT_ADOPTION_MAX_PENDING_BYTES);
    if (
      verdict === 'retry' &&
      !this.#stopped &&
      !this.#unstored.has(item.key) &&
      item.attempt < CHECKPOINT_ADOPTION_MAX_RETRIES &&
      roomForRetry
    ) {
      if (item.priority) this.#priorityPending.push({ ...item, attempt: item.attempt + 1 });
      else {
        this.#pending.push({ ...item, attempt: item.attempt + 1 });
        this.#pendingBytes += item.bytes;
      }
    } else {
      this.#keys.delete(item.key);
      const unstored = this.#releaseUnstored(item.key);
      const unresolved = verdict === 'retry' && !this.#stopped;
      if (verdict === 'permanent-invalid') this.#rememberInvalid(item.key);
      if (unstored && unresolved) this.#startCooldown(item.key);
      try {
        this.#observer.onSettled?.(item.key, unresolved, unstored);
      } catch {
        // 觀察點的失敗不影響佇列。
      }
    }
    this.#pump();
  }

  /** Queue 完全 idle 時解除並清空所有 drain waiters。 */
  #resolveDrainIfIdle(): void {
    if (!this.#idle()) return;
    for (const resolve of this.#drainWaiters) resolve();
    this.#drainWaiters.clear();
  }
}
