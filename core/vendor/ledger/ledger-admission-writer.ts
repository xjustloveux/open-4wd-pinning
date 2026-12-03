import { Protocol } from '@open4wd/system-constants';
import type { LedgerAdmissionActivity, LedgerAdmissionPhase } from '@open4wd/interfaces';
import type { PreparedCommitResult, PreparedLedgerEntry } from './bounded-events-database';
import {
  LEDGER_ADMISSION_V1,
  LedgerAdmissionPermanentError,
  sealLedgerEntry,
  validateCanonicalLedgerEntryBytes,
  type LedgerAdmissionScheme,
  type LedgerOrbitBaseEntry,
  type SealedLedgerEntry,
} from './ledger-entry-admission';
import type { LedgerAdmissionOutbox, LedgerAdmissionOutboxRecord } from './ledger-admission-outbox';
import type { AdmissionMiner } from './ledger-admission-miner';
import { LedgerEntryProtectionRegistry } from './ledger-entry-protection';
import {
  isCheckpointAnnouncementValue,
  isCheckpointControlEventValue,
  ledgerEventKey,
} from './ledger-reserved-control';

export type { LedgerAdmissionActivity, LedgerAdmissionPhase } from '@open4wd/interfaces';

/** Writer 在 enqueue、cancel、retry 與終止邊界的穩定錯誤碼。 */
export type LedgerAdmissionWriterCode =
  | 'queue-full'
  | 'outbox-full'
  | 'retry-pending'
  | 'permanent-reject'
  | 'cancelled'
  | 'closed'
  /** 不保留紀錄的寫入提交失敗：沒有任何紀錄留下，原因在 cause，由呼叫端自行重試。 */
  | 'not-retained';

/** 單筆寫入的選項。 */
export interface LedgerAdmissionWriteOptions {
  /**
   * 設為 false 時這筆寫入不經過 outbox：提交失敗（含切面容量拒絕）不留任何紀錄、不由寫入器重送，
   * 也不受 outbox 筆數與位元組上限阻擋；錯誤以 `not-retained`（原因在 cause）或 `permanent-reject`
   * 回給呼叫端。給重試由帳本層自行驅動的檢查點控制事件使用（issue 001563）；封存後、提交前中斷時
   * 這筆寫入就此消失，呼叫端必須能重新產生它。預設 true。
   */
  readonly retainOnFailure?: boolean;
}

/** 帶可供 UI/恢復流程分流 code 的 writer error。 */
export class LedgerAdmissionWriterError extends Error {
  constructor(
    readonly code: LedgerAdmissionWriterCode,
    options?: ErrorOptions,
  ) {
    super(`ledger Admission writer: ${code}`, options);
    this.name = 'LedgerAdmissionWriterError';
  }
}

/** Prepare/commit entry 並管理暫時 protection owner 的 database 介面。 */
export interface PreparedLedgerDatabase {
  prepare(value: unknown): Promise<PreparedLedgerEntry>;
  commitPrepared(bytes: Uint8Array, cid: string): Promise<PreparedCommitResult>;
  releasePrepared(owner: string): Promise<void>;
}

type SealEntry = (
  baseEntry: LedgerOrbitBaseEntry,
  nonce: Uint8Array,
  scheme: LedgerAdmissionScheme,
) => Promise<SealedLedgerEntry>;

/** 建立可靠 admission writer 的身分、outbox、miner 與保護依賴。 */
export interface LedgerAdmissionWriterOptions {
  readonly identity: string;
  readonly database: PreparedLedgerDatabase;
  readonly outbox: LedgerAdmissionOutbox;
  readonly miner: AdmissionMiner;
  readonly protection: LedgerEntryProtectionRegistry;
  readonly admissionScheme?: LedgerAdmissionScheme;
  readonly now?: () => number;
  /** startup 已在建立有界儲存前還原這些持久 owner。 */
  readonly restoredOutboxCids?: readonly string[];
  /** 單元測試 seam；production 一律使用 sealLedgerEntry。 */
  readonly sealEntry?: SealEntry;
  /**
   * 本執行期 Orbit identity 的 publicKey，也就是自己條目的 `clock.id`（LEDGER-R-107：clock id 等於
   * entry.key 等於 identity.publicKey）。省略時不重新建立任何孤兒。
   */
  readonly writerKey?: string;
  /** 條目目前在切面中的狀態；孤兒重新建立前以它確認條目仍是孤兒、替代條目尚未有效。 */
  readonly entryStatus?: (hash: string) => LedgerEntryCutStatus;
}

/** 條目相對於檢查點切面的狀態：在 S 或已涵蓋為 live，孤兒為 orphan，其餘（含尚未提交）為 unknown。 */
export type LedgerEntryCutStatus = 'live' | 'orphan' | 'unknown';

/** 交給寫入器重新建立的孤兒條目（取自 orbit-log 的孤兒通知）。 */
export interface OrphanedLedgerEntry {
  readonly hash: string;
  readonly value: unknown;
  readonly clock: { readonly id: string };
}

interface Intent {
  readonly value: unknown;
  readonly resolve: (hash: string) => void;
  readonly reject: (error: unknown) => void;
  /** 不經過 outbox 的寫入（{@link LedgerAdmissionWriteOptions.retainOnFailure} 為 false）。 */
  readonly volatile?: boolean;
  /** 自己已提交、之後成為孤兒的條目：以同一事件重新建立。 */
  readonly orphan?: { readonly hash: string; readonly eventKey: string | null };
}

/** 同一寫入意圖被切面拒絕（stale-parent）後最多重新建立的次數；超過就停在 retry-pending。 */
export const LEDGER_ADMISSION_MAX_REBUILDS = 3;

const STALE_PARENT = 'stale-parent';

const PERMANENT_CODES = new Set([
  'entry-too-large',
  'non-canonical-entry',
  'cid-mismatch',
  'invalid-entry-shape',
  'invalid-proof-shape',
  'insufficient-work',
  // 誠實寫入端以 S 的時鐘最大值加 1 建立條目；本機提交得到時鐘不符代表程式錯誤，同一組 bytes 永遠無效。
  'clock-mismatch',
]);

function causeCode(cause: unknown): string | null {
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return null;
  const code = (cause as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

function isPermanentFailure(cause: unknown): boolean {
  const code = causeCode(cause);
  return (
    cause instanceof LedgerAdmissionPermanentError || (code !== null && PERMANENT_CODES.has(code))
  );
}

function isStaleParent(cause: unknown): boolean {
  return causeCode(cause) === STALE_PARENT;
}

function immutableActivity(
  phase: LedgerAdmissionPhase,
  queued: number,
  startedAt: number | null,
  cid: string | null,
  canCancel: boolean,
  code: string | null,
): LedgerAdmissionActivity {
  return Object.freeze({ phase, queued, startedAt, cid, canCancel, code });
}

/** 將 intent 依序 prepare、mine、seal、持久化並提交的可靠寫入狀態機。 */
export class LedgerAdmissionWriter {
  /** 此 writer 可恢復與提交的 Orbit identity。 */
  readonly #identity: string;
  /** 提供 prepare 與 atomic commit 的 bounded database。 */
  readonly #database: PreparedLedgerDatabase;
  /** 在 broadcast 前持久化完整 sealed entry 的 outbox。 */
  readonly #outbox: LedgerAdmissionOutbox;
  /** 可取消的 admission work 執行器。 */
  readonly #miner: AdmissionMiner;
  /** 防止 prepared/outbox parents 被 LRU eviction 的 registry。 */
  readonly #protection: LedgerEntryProtectionRegistry;
  /** Seal 與 reload 驗證共用的 admission scheme。 */
  readonly #scheme: LedgerAdmissionScheme;
  /** Activity timestamps 與 outbox createdAt 使用的本地時鐘。 */
  readonly #now: () => number;
  /** Production seal function 或測試 seam。 */
  readonly #sealEntry: SealEntry;
  /** Admission activity observers；個別例外不影響 writer。 */
  readonly #observers = new Set<(activity: LedgerAdmissionActivity) => void>();
  /** 尚未開始 prepare 的 FIFO write intents。 */
  readonly #queue: Intent[] = [];
  /** 此 writer 已恢復或建立、目前持有 protection 的 outbox CIDs。 */
  readonly #ownedOutboxCids = new Set<string>();
  /** 對 UI 公布的 immutable admission activity。 */
  #activity = immutableActivity('idle', 0, null, null, false, null);
  /** Drain loop 是否已取得 writer 執行權。 */
  #active = false;
  /** 目前 drain loop，供 close 等待完整 settle。 */
  #drainPromise: Promise<void> | null = null;
  /** Close 後拒絕新 intents 並終止 loop。 */
  #closed = false;
  /** 取消目前 prepare/mine 工作的 controller。 */
  #currentController: AbortController | null = null;
  /** 目前 database prepare protection owner。 */
  #currentPreparedOwner: string | null = null;
  /** 目前 sealed/submitting entry CID。 */
  #currentCid: string | null = null;
  /** Commit/broadcast 已開始，取消只能轉 uncertain 而不能宣稱未送出。 */
  #submissionStarted = false;
  /** 使用者在 submission 後要求取消的記錄。 */
  #submissionCancelled = false;
  /** 已到 permanent-reject 或 retry-pending 的終態 CID。 */
  #terminalCid: string | null = null;
  /** 目前處理中的是不經過 outbox 的寫入；取消時沒有紀錄可標記。 */
  #currentVolatile = false;
  /** Startup durable outbox recovery 是否正在執行。 */
  #recovering = false;
  /** 自己條目的 clock id；undefined 表示不重新建立孤兒。 */
  readonly #writerKey: string | undefined;
  /** 條目在切面中的狀態查詢；未提供時視為 unknown。 */
  readonly #entryStatus: (hash: string) => LedgerEntryCutStatus;
  /** 已排入重新建立的孤兒 CID（記憶體去重；同一孤兒可能被通知多次）。 */
  readonly #seenOrphans = new Set<string>();
  /** 事件摘要 → 本執行期為它重新建立的最新條目 CID；替代條目仍有效或待送出時不再重建。 */
  readonly #rebuiltEvents = new Map<string, string>();

  constructor(options: LedgerAdmissionWriterOptions) {
    if (typeof options.identity !== 'string' || options.identity.length === 0)
      throw new TypeError('invalid ledger Admission writer identity');
    this.#identity = options.identity;
    this.#database = options.database;
    this.#outbox = options.outbox;
    this.#miner = options.miner;
    this.#protection = options.protection;
    this.#scheme = options.admissionScheme ?? LEDGER_ADMISSION_V1;
    this.#now = options.now ?? Date.now;
    this.#sealEntry = options.sealEntry ?? sealLedgerEntry;
    for (const cid of options.restoredOutboxCids ?? []) this.#ownedOutboxCids.add(cid);
    this.#writerKey = options.writerKey;
    this.#entryStatus = options.entryStatus ?? (() => 'unknown');
  }

  /** 訂閱 admission 寫入器的活動狀態，並回傳可解除監聽的函式。 */
  subscribe(handler: (activity: LedgerAdmissionActivity) => void): () => void {
    this.#observers.add(handler);
    try {
      handler(this.#activity);
    } catch {
      // Observer isolation is part of the writer contract.
    }
    return () => this.#observers.delete(handler);
  }

  /** 更新 immutable activity 並隔離通知所有 observers。 */
  #transition(
    phase: LedgerAdmissionPhase,
    options: {
      startedAt?: number | null;
      cid?: string | null;
      canCancel?: boolean;
      code?: string | null;
    } = {},
  ): void {
    this.#activity = immutableActivity(
      phase,
      this.#queue.length,
      options.startedAt === undefined ? this.#activity.startedAt : options.startedAt,
      options.cid === undefined ? this.#activity.cid : options.cid,
      options.canCancel ?? false,
      options.code === undefined ? null : options.code,
    );
    for (const observer of [...this.#observers])
      try {
        observer(this.#activity);
      } catch {
        // A UI observer must not affect durable writer state.
      }
  }

  /** 準備、保護並提交新的帳本事件，成功時回傳其內容識別碼。 */
  add(value: unknown, options: LedgerAdmissionWriteOptions = {}): Promise<string> {
    if (this.#closed) return Promise.reject(new LedgerAdmissionWriterError('closed'));
    const occupied = (this.#active ? 1 : 0) + this.#queue.length;
    if (occupied >= Protocol.ledger.LEDGER_ADMISSION_INTENT_QUEUE_MAX)
      return Promise.reject(new LedgerAdmissionWriterError('queue-full'));
    const promise = new Promise<string>((resolve, reject) => {
      this.#queue.push({ value, resolve, reject, volatile: options.retainOnFailure === false });
    });
    if (this.#active)
      this.#transition(this.#activity.phase, {
        startedAt: this.#activity.startedAt,
        cid: this.#activity.cid,
        canCancel: this.#activity.canCancel,
        code: this.#activity.code,
      });
    this.#startDrain();
    return promise;
  }

  /** Single-flight 啟動 FIFO intent drain loop。 */
  #startDrain(): void {
    if (this.#active) return;
    this.#active = true;
    this.#drainPromise = (async () => {
      while (this.#queue.length > 0) {
        const intent = this.#queue.shift()!;
        try {
          if (intent.orphan !== undefined && !this.#orphanStillNeedsRebuild(intent.orphan))
            continue;
          const hash =
            intent.volatile === true
              ? await this.#processVolatile(intent.value)
              : await this.#process(intent.value, intent.orphan !== undefined);
          if (intent.orphan?.eventKey != null)
            this.#rebuiltEvents.set(intent.orphan.eventKey, hash);
          intent.resolve(hash);
        } catch (cause) {
          intent.reject(cause);
        }
        if (this.#closed) break;
      }
      this.#active = false;
      this.#drainPromise = null;
      if (!['retry-pending', 'permanent-reject', 'uncertain'].includes(this.#activity.phase))
        this.#transition('idle', { startedAt: null, cid: null, canCancel: false });
    })();
  }

  /** 啟動前檢查 outbox 紀錄是否仍可恢復，並重建需要保護的暫存資料。 */
  async #preflightOutbox(): Promise<void> {
    const records = await this.#outbox.list(this.#identity);
    const bytes = records.reduce((sum, record) => sum + record.byteSize, 0);
    if (
      records.length >= Protocol.ledger.LEDGER_ADMISSION_OUTBOX_MAX_ENTRIES ||
      bytes >= Protocol.ledger.LEDGER_ADMISSION_OUTBOX_MAX_BYTES
    )
      throw new LedgerAdmissionWriterError('outbox-full');
  }

  /** 釋放目前已準備事件占用的保護標記與暫存資源。 */
  async #releasePrepared(): Promise<void> {
    const owner = this.#currentPreparedOwner;
    if (owner === null) return;
    this.#currentPreparedOwner = null;
    await this.#database.releasePrepared(owner);
  }

  /**
   * 接收 orbit-log 的孤兒通知：只把自己（clock id 等於本執行期 writerKey）已提交、之後成為孤兒的
   * 條目以同一事件排入重新建立；別人的孤兒不理會。同一孤兒 CID 只排一次。
   * 檢查點控制事件（提案、投票、定稿公告）的條目不重新建立（LEDGER-R-109）：它們的寫入本來就不經
   * outbox，同一錨下由帳本層重送；錨已更換時舊條目不再有作用。
   * 呼叫端只能交來「本執行期由 S 轉成孤兒」的條目（邊界推進、rollback 或提交當下的重判），不能交
   * 開庫重建得到的孤兒：那些可能是祖先已隔代淘汰、無法證明已涵蓋的舊條目，重建會重複套用。
   */
  rebuildOrphans(entries: readonly OrphanedLedgerEntry[]): void {
    if (this.#closed || this.#writerKey === undefined) return;
    let queued = false;
    for (const entry of entries) {
      if (entry.clock.id !== this.#writerKey || this.#seenOrphans.has(entry.hash)) continue;
      if (isCheckpointControlEventValue(entry.value) || isCheckpointAnnouncementValue(entry.value))
        continue;
      this.#seenOrphans.add(entry.hash);
      this.#queue.push({
        value: entry.value,
        resolve: () => undefined,
        reject: () => undefined,
        orphan: { hash: entry.hash, eventKey: ledgerEventKey(entry.value) },
      });
      queued = true;
    }
    if (queued) this.#startDrain();
  }

  /** 輪到孤兒重新建立時再確認一次：條目仍是孤兒，且同一事件沒有仍有效或待送出的替代條目。 */
  #orphanStillNeedsRebuild(orphan: { readonly hash: string; readonly eventKey: string | null }) {
    if (this.#entryStatus(orphan.hash) !== 'orphan') return false;
    if (orphan.eventKey === null) return true;
    const replacement = this.#rebuiltEvents.get(orphan.eventKey);
    return (
      replacement === undefined ||
      replacement === orphan.hash ||
      this.#entryStatus(replacement) === 'orphan'
    );
  }

  /** 完成單筆事件的編碼、工作量證明與提交，成功時回傳內容識別碼。 */
  async #process(value: unknown, rebuildOfCommitted = false): Promise<string> {
    const startedAt = this.#now();
    const controller = new AbortController();
    this.#currentController = controller;
    this.#currentPreparedOwner = null;
    this.#currentCid = null;
    this.#submissionStarted = false;
    this.#submissionCancelled = false;
    this.#terminalCid = null;
    try {
      await this.#preflightOutbox();
      this.#transition('preparing', { startedAt, cid: null, canCancel: true });
      const prepared = await this.#database.prepare(value);
      this.#currentPreparedOwner = prepared.protectionOwner;
      if (controller.signal.aborted) throw new LedgerAdmissionWriterError('cancelled');

      this.#transition('mining', { startedAt, cid: null, canCancel: true });
      const nonce = await this.#miner.mine(
        { baseDigest: prepared.baseDigest, requiredBits: prepared.requiredBits },
        controller.signal,
      );
      if (controller.signal.aborted) throw new LedgerAdmissionWriterError('cancelled');

      this.#transition('sealing', { startedAt, cid: null, canCancel: true });
      const sealed = await this.#sealEntry(prepared.baseEntry, nonce, this.#scheme);
      this.#currentCid = sealed.cid;
      const record: LedgerAdmissionOutboxRecord = {
        cid: sealed.cid,
        identity: this.#identity,
        entryBytes: sealed.bytes,
        parentHashes: sealed.parentHashes,
        createdAt: this.#now(),
        byteSize: sealed.bytes.byteLength,
        state: 'sealed',
        // 孤兒重新建立的事件早已送出過；不能在重開時因事件 timestamp 已舊而被判 timestamp-expired。
        broadcastAttempted: rebuildOfCommitted,
        rejectionCode: null,
      };
      await this.#outbox.put(record);

      const prepareOwner = prepared.protectionOwner;
      const outboxOwner = `outbox:${sealed.cid}`;
      this.#protection.transfer(prepareOwner, outboxOwner);
      this.#currentPreparedOwner = null;
      this.#ownedOutboxCids.add(sealed.cid);
      if (controller.signal.aborted) {
        await this.#outbox.remove(sealed.cid);
        this.#releaseOutboxOwner(sealed.cid);
        throw new LedgerAdmissionWriterError('cancelled');
      }
      const hash = await this.#submitRecord(record, startedAt);
      if (hash === null) throw new Error('ledger Admission writer dropped an intent record');
      return hash;
    } catch (cause) {
      if (controller.signal.aborted && !this.#submissionStarted)
        throw new LedgerAdmissionWriterError('cancelled', { cause });
      throw cause;
    } finally {
      await this.#releasePrepared();
      this.#currentController = null;
      this.#currentPreparedOwner = null;
      this.#currentCid = null;
      this.#submissionStarted = false;
      this.#submissionCancelled = false;
    }
  }

  /**
   * 不經過 outbox 的寫入：prepare、mine、seal 後直接提交，parents 由 prepare 的保護持有到提交結束。
   * 被切面拒絕（stale-parent）時與一般寫入一樣以同一事件重新建立，最多
   * LEDGER_ADMISSION_MAX_REBUILDS 次；其餘失敗不留紀錄，直接回給呼叫端。
   */
  async #processVolatile(value: unknown): Promise<string> {
    const startedAt = this.#now();
    const controller = new AbortController();
    this.#currentController = controller;
    this.#currentPreparedOwner = null;
    this.#currentCid = null;
    this.#submissionStarted = false;
    this.#submissionCancelled = false;
    this.#terminalCid = null;
    this.#currentVolatile = true;
    const assertNotAborted = (): void => {
      if (controller.signal.aborted) throw new LedgerAdmissionWriterError('cancelled');
    };
    try {
      for (let rebuilds = 0; ; rebuilds += 1) {
        this.#transition('preparing', { startedAt, cid: null, canCancel: true });
        const prepared = await this.#database.prepare(value);
        this.#currentPreparedOwner = prepared.protectionOwner;
        assertNotAborted();
        this.#transition('mining', { startedAt, cid: null, canCancel: true });
        const nonce = await this.#miner.mine(
          { baseDigest: prepared.baseDigest, requiredBits: prepared.requiredBits },
          controller.signal,
        );
        assertNotAborted();
        this.#transition('sealing', { startedAt, cid: null, canCancel: true });
        const sealed = await this.#sealEntry(prepared.baseEntry, nonce, this.#scheme);
        this.#currentCid = sealed.cid;
        assertNotAborted();
        this.#submissionStarted = true;
        this.#transition('submitting', { startedAt, cid: sealed.cid, canCancel: false });
        try {
          const result = await this.#database.commitPrepared(sealed.bytes, sealed.cid);
          if (result.hash !== sealed.cid)
            throw new Error('prepared commit returned a different CID');
          return sealed.cid;
        } catch (cause) {
          if (
            isStaleParent(cause) &&
            rebuilds < LEDGER_ADMISSION_MAX_REBUILDS &&
            !controller.signal.aborted &&
            !this.#closed
          ) {
            await this.#releasePrepared();
            this.#currentCid = null;
            this.#submissionStarted = false;
            continue;
          }
          throw new LedgerAdmissionWriterError(
            isPermanentFailure(cause) ? 'permanent-reject' : 'not-retained',
            { cause },
          );
        }
      }
    } catch (cause) {
      if (controller.signal.aborted && !this.#submissionStarted)
        throw new LedgerAdmissionWriterError('cancelled', { cause });
      throw cause;
    } finally {
      await this.#releasePrepared();
      this.#currentController = null;
      this.#currentPreparedOwner = null;
      this.#currentCid = null;
      this.#submissionStarted = false;
      this.#submissionCancelled = false;
      this.#currentVolatile = false;
    }
  }

  /** 在 outbox row 移除或永久終止後釋放對應 protection owner。 */
  #releaseOutboxOwner(cid: string): void {
    this.#protection.release(`outbox:${cid}`);
    this.#ownedOutboxCids.delete(cid);
    if (this.#terminalCid === cid) this.#terminalCid = null;
  }

  /** 將暫時失敗的 outbox 紀錄標記為待重試，保存原因後中止本次流程。 */
  async #markRetryPending(record: LedgerAdmissionOutboxRecord, cause: unknown): Promise<never> {
    let retryCause = cause;
    try {
      await this.#outbox.update(record.cid, {
        state: 'retry-pending',
        broadcastAttempted: true,
        rejectionCode: null,
      });
    } catch (updateFailure) {
      retryCause = new AggregateError(
        [cause, updateFailure],
        'outbox retry state persistence failed',
      );
    }
    this.#terminalCid = record.cid;
    this.#transition(this.#submissionCancelled ? 'uncertain' : 'retry-pending', {
      cid: record.cid,
      canCancel: true,
      code: causeCode(cause),
    });
    throw new LedgerAdmissionWriterError('retry-pending', { cause: retryCause });
  }

  /** 將不可恢復的 outbox 紀錄標記為永久失敗，保存診斷後中止本次流程。 */
  async #markPermanent(record: LedgerAdmissionOutboxRecord, cause: unknown): Promise<never> {
    const code = causeCode(cause) ?? 'permanent-reject';
    try {
      await this.#outbox.update(record.cid, {
        state: 'permanent-reject',
        broadcastAttempted: true,
        rejectionCode: code,
      });
    } catch (updateFailure) {
      return this.#markRetryPending(record, updateFailure);
    }
    this.#releaseOutboxOwner(record.cid);
    this.#terminalCid = record.cid;
    this.#transition('permanent-reject', {
      cid: record.cid,
      canCancel: true,
      code,
    });
    throw new LedgerAdmissionWriterError('permanent-reject', { cause });
  }

  /**
   * 提交 outbox 紀錄，並依結果清除、重新建立、重試或標記永久失敗。
   * 被切面拒絕（stale-parent）時，以同一事件、目前 heads 重新建立條目（重付准入工作量），新紀錄先
   * 持久化、舊紀錄後刪，再提交新紀錄；每個意圖最多重新建立 LEDGER_ADMISSION_MAX_REBUILDS 次，
   * 用完仍被拒就停在 retry-pending（code 為 stale-parent）。`dropIfStale` 只給 recover 處理同一事件
   * 的多筆紀錄：被拒的紀錄直接移除、回 null，由同組的其他紀錄承接事件。
   */
  async #submitRecord(
    record: LedgerAdmissionOutboxRecord,
    startedAt: number,
    dropIfStale = false,
  ): Promise<string | null> {
    this.#submissionStarted = true;
    let current = record;
    let rebuilds = 0;
    for (;;) {
      try {
        await this.#outbox.update(current.cid, {
          state: 'submitting',
          broadcastAttempted: true,
          rejectionCode: null,
        });
        if (!this.#submissionCancelled)
          this.#transition('submitting', {
            startedAt,
            cid: current.cid,
            canCancel: true,
          });
        const result = await this.#database.commitPrepared(current.entryBytes, current.cid);
        if (result.hash !== current.cid)
          throw new Error('prepared commit returned a different CID');
        await this.#outbox.remove(current.cid);
        this.#releaseOutboxOwner(current.cid);
        this.#terminalCid = null;
        this.#transition('idle', { startedAt: null, cid: null, canCancel: false });
        return current.cid;
      } catch (cause) {
        if (!isStaleParent(cause)) {
          if (isPermanentFailure(cause)) return this.#markPermanent(current, cause);
          return this.#markRetryPending(current, cause);
        }
        if (dropIfStale) {
          await this.#outbox.remove(current.cid);
          this.#releaseOutboxOwner(current.cid);
          return null;
        }
        if (rebuilds >= LEDGER_ADMISSION_MAX_REBUILDS || this.#submissionCancelled || this.#closed)
          return this.#markRetryPending(current, cause);
        try {
          current = await this.#rebuildRecord(current, startedAt);
        } catch (rebuildFailure) {
          if (isPermanentFailure(rebuildFailure))
            return this.#markPermanent(current, rebuildFailure);
          return this.#markRetryPending(current, rebuildFailure);
        }
        rebuilds += 1;
      }
    }
  }

  /**
   * 以舊紀錄的事件（entryBytes 解出的 payload.value，業務簽章與 timestamp 不變）在目前 heads 上重新
   * prepare、mine、seal。新紀錄先寫入 outbox，再刪舊紀錄：任一步之間崩潰時，outbox 至多同時有新舊
   * 兩筆同一事件的紀錄，由 recover 依事件分組收斂成一筆。
   */
  async #rebuildRecord(
    record: LedgerAdmissionOutboxRecord,
    startedAt: number,
  ): Promise<LedgerAdmissionOutboxRecord> {
    const controller = this.#currentController;
    const aborted = (): boolean => controller?.signal.aborted === true || this.#closed;
    const validated = await validateCanonicalLedgerEntryBytes(
      record.entryBytes,
      record.cid,
      this.#scheme,
    );
    const value = validated.entry.payload.value;
    this.#transition('preparing', { startedAt, cid: record.cid, canCancel: true });
    const prepared = await this.#database.prepare(value);
    this.#currentPreparedOwner = prepared.protectionOwner;
    if (aborted()) throw new LedgerAdmissionWriterError('cancelled');
    this.#transition('mining', { startedAt, cid: record.cid, canCancel: true });
    const nonce = await this.#miner.mine(
      { baseDigest: prepared.baseDigest, requiredBits: prepared.requiredBits },
      controller?.signal ?? new AbortController().signal,
    );
    if (aborted()) throw new LedgerAdmissionWriterError('cancelled');
    this.#transition('sealing', { startedAt, cid: record.cid, canCancel: true });
    const sealed = await this.#sealEntry(prepared.baseEntry, nonce, this.#scheme);
    if (aborted()) throw new LedgerAdmissionWriterError('cancelled');
    const rebuilt: LedgerAdmissionOutboxRecord = {
      cid: sealed.cid,
      identity: this.#identity,
      entryBytes: sealed.bytes,
      parentHashes: sealed.parentHashes,
      createdAt: this.#now(),
      byteSize: sealed.bytes.byteLength,
      state: 'sealed',
      broadcastAttempted: true,
      rejectionCode: null,
    };
    await this.#outbox.put(rebuilt);
    this.#protection.transfer(prepared.protectionOwner, `outbox:${sealed.cid}`);
    this.#currentPreparedOwner = null;
    this.#ownedOutboxCids.add(sealed.cid);
    this.#currentCid = sealed.cid;
    // 條目內容與舊紀錄完全相同（parents 與時鐘都沒變）時，put 已覆寫同一筆紀錄，不能再刪。
    if (sealed.cid !== record.cid) {
      await this.#outbox.remove(record.cid);
      this.#releaseOutboxOwner(record.cid);
    }
    const eventKey = ledgerEventKey(value);
    if (eventKey !== null) this.#rebuiltEvents.set(eventKey, sealed.cid);
    // 舊紀錄已刪：之後的取消由 cancelCurrent 把新紀錄標成 retry-pending，提交照常進行（uncertain）。
    return rebuilt;
  }

  /** 從持久 outbox 恢復未完成的 admission 工作，避免重新建立相同事件。 */
  async recover(): Promise<void> {
    if (this.#closed) throw new LedgerAdmissionWriterError('closed');
    if (this.#active || this.#recovering) throw new Error('ledger Admission writer is busy');
    this.#recovering = true;
    try {
      const records = await this.#outbox.list(this.#identity);
      const retryable: LedgerAdmissionOutboxRecord[] = [];
      const eventKeys = new Map<string, string | null>();
      const toleranceMs = Protocol.security.P2P_MESSAGE_TIMESTAMP_TOLERANCE_SEC * 1000;
      for (const record of records) {
        if (record.state === 'permanent-reject') continue;
        const validated = await validateCanonicalLedgerEntryBytes(
          record.entryBytes,
          record.cid,
          this.#scheme,
        );
        const event = validated.entry.payload.value as { timestamp?: unknown };
        if (
          !record.broadcastAttempted &&
          (typeof event?.timestamp !== 'number' ||
            !Number.isSafeInteger(event.timestamp) ||
            Math.abs(this.#now() - event.timestamp) > toleranceMs)
        ) {
          await this.#outbox.update(record.cid, {
            state: 'permanent-reject',
            broadcastAttempted: false,
            rejectionCode: 'timestamp-expired',
          });
          this.#releaseOutboxOwner(record.cid);
          this.#terminalCid = record.cid;
          this.#transition('permanent-reject', {
            startedAt: record.createdAt,
            cid: record.cid,
            canCancel: true,
            code: 'timestamp-expired',
          });
          continue;
        }
        retryable.push(record);
        eventKeys.set(record.cid, ledgerEventKey(validated.entry.payload.value));
      }
      const missingOwners = retryable.filter((record) => !this.#ownedOutboxCids.has(record.cid));
      this.#protection.restoreOutbox(missingOwners);
      for (const record of missingOwners) this.#ownedOutboxCids.add(record.cid);
      // 重新建立時「新紀錄先寫、舊紀錄後刪」，崩潰後同一事件可能有兩筆紀錄。依事件分組，新紀錄
      // （createdAt 較晚者）先送：成功後同組其餘紀錄直接移除不送；被切面拒絕而同組還有後備紀錄時，
      // 移除這筆、改送下一筆，只有最後一筆會重新建立。如此同一事件只會留下一筆有效條目。
      const groups = new Map<string, LedgerAdmissionOutboxRecord[]>();
      for (const record of retryable) {
        const key = eventKeys.get(record.cid) ?? `cid:${record.cid}`;
        const group = groups.get(key);
        if (group === undefined) groups.set(key, [record]);
        else group.push(record);
      }
      for (const group of groups.values()) {
        const ordered = [...group].reverse();
        for (const [index, record] of ordered.entries()) {
          const remaining = ordered.slice(index + 1);
          const outcome = await this.#recoverRecord(record, remaining.length > 0);
          if (outcome === 'committed') {
            for (const duplicate of remaining) {
              await this.#outbox.remove(duplicate.cid);
              this.#releaseOutboxOwner(duplicate.cid);
            }
            break;
          }
          if (outcome === 'retry-pending') break;
        }
      }
    } finally {
      this.#recovering = false;
    }
  }

  /** recover 內提交單筆紀錄；回傳結果供同事件分組決定是否改送下一筆。 */
  async #recoverRecord(
    record: LedgerAdmissionOutboxRecord,
    hasFallback: boolean,
  ): Promise<'committed' | 'dropped' | 'retry-pending' | 'permanent-reject'> {
    this.#currentCid = record.cid;
    this.#currentController = new AbortController();
    this.#submissionStarted = true;
    this.#submissionCancelled = false;
    try {
      const hash = await this.#submitRecord(record, this.#now(), hasFallback);
      return hash === null ? 'dropped' : 'committed';
    } catch (cause) {
      if (
        !(cause instanceof LedgerAdmissionWriterError) ||
        (cause.code !== 'retry-pending' && cause.code !== 'permanent-reject')
      )
        throw cause;
      return cause.code;
    } finally {
      await this.#releasePrepared();
      this.#currentController = null;
      this.#currentCid = null;
      this.#submissionStarted = false;
      this.#submissionCancelled = false;
    }
  }

  /** 中止目前 admission 工作，並保留可在稍後安全重試的 outbox 狀態。 */
  async cancelCurrent(): Promise<void> {
    if (this.#terminalCid !== null) {
      const cid = this.#terminalCid;
      if (this.#activity.phase === 'permanent-reject') {
        await this.#outbox.remove(cid);
        this.#releaseOutboxOwner(cid);
        this.#terminalCid = null;
        this.#transition('idle', { startedAt: null, cid: null, canCancel: false });
      } else {
        await this.#outbox.update(cid, {
          state: 'retry-pending',
          broadcastAttempted: true,
          rejectionCode: null,
        });
        this.#transition('uncertain', { cid, canCancel: true, code: null });
      }
      return;
    }
    if (this.#currentController === null) return;
    if (this.#currentVolatile) {
      // 沒有 outbox 紀錄可標記：提交開始前中止，開始後結果照常回給呼叫端。
      this.#currentController.abort();
      return;
    }
    this.#submissionCancelled = this.#submissionStarted;
    this.#currentController.abort();
    if (this.#submissionStarted && this.#currentCid !== null) {
      await this.#outbox.update(this.#currentCid, {
        state: 'retry-pending',
        broadcastAttempted: true,
        rejectionCode: null,
      });
      this.#transition('uncertain', {
        cid: this.#currentCid,
        canCancel: true,
        code: null,
      });
    }
  }

  /** 停止目前帳本或儲存元件並釋放監聽、連線與背景工作。 */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#currentController?.abort();
    while (this.#queue.length > 0)
      this.#queue.shift()!.reject(new LedgerAdmissionWriterError('closed'));
    await this.#drainPromise;
    this.#transition('idle', { startedAt: null, cid: null, canCancel: false });
    this.#observers.clear();
  }
}
