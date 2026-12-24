/**
 * 准入事件日誌（admission outbox）：本機寫入的事件在提交前先記下事件內容，提交成功後保留到被
 * 檢查點涵蓋。紀錄以鏈為範圍、不分 Orbit 身分；每次嘗試都以目前身分與 heads 重新封存條目，所以
 * 紀錄不存條目 bytes，只存事件的 dag-cbor 編碼與最近一次開始提交的條目 CID。
 *
 * 狀態與名額：
 * - pending：待送出（含先前暫時失敗者）；submitting：最近一次嘗試已開始提交、結果未記下。兩者合計
 *   受 LEDGER_ADMISSION_OUTBOX_MAX_ENTRIES／MAX_BYTES 限制。
 * - committed-awaiting-coverage：已提交、尚未被檢查點涵蓋；另受 AWAITING_COVERAGE 上限限制，
 *   滿載時拒絕新的寫入。條目成為孤兒或已不在本機時，由寫入器依涵蓋依據（最新已採納檢查點狀態的
 *   去重集合）判定：事件鍵在集合內（已被套用）就移除，事件已低於 fold 可套用的年齡下限就轉
 *   permanent（event-expired），其餘以同一事件重新建立。
 * - permanent：永久失敗，不計名額，只保留最近 LEDGER_ADMISSION_OUTBOX_PERMANENT_RETAINED 筆供診斷。
 * 名額在新增紀錄與 permanent 紀錄重新送出（回到 pending）時檢查，待送出與待涵蓋兩種名額都要放得下；
 * permanent 紀錄回到待涵蓋時檢查待涵蓋名額，以及待送出加待涵蓋的合計不超過兩種名額的和；其他狀態
 * 轉換不受名額限制，所以已提交的寫入一定記得下來。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import { Protocol } from '@open4wd/system-constants';
import { parseCanonicalCidString } from './content-cid';
import { SerialTaskQueue } from './serial-task-queue';

/** 事件日誌紀錄的狀態。 */
export type LedgerOutboxState =
  'pending' | 'submitting' | 'committed-awaiting-coverage' | 'permanent';

/** 一筆本機寫入事件的日誌紀錄。 */
export interface LedgerAdmissionOutboxRecord {
  /** 事件 dag-cbor 編碼的 SHA-256（十六進位）；同一事件跨次嘗試不變。 */
  readonly id: string;
  /** 事件內容的 dag-cbor 編碼。 */
  readonly eventBytes: Uint8Array;
  /** eventBytes 的位元組數，名額計算使用。 */
  readonly byteSize: number;
  /** 首次記下（或以同一事件重新建立）的時間（毫秒）；待送出保留期由此起算。 */
  readonly createdAt: number;
  /** 最近一次狀態變更的時間（毫秒）；永久失敗紀錄依此保留最近的幾筆。 */
  readonly updatedAt: number;
  readonly state: LedgerOutboxState;
  /** 已開始提交的次數。 */
  readonly attempts: number;
  /** 最近一次開始提交（或已提交）的條目 CID；從未開始提交時為 null。 */
  readonly entryCid: string | null;
  /** 最近一次失敗的原因碼；永久失敗必填。 */
  readonly rejectionCode: string | null;
}

/**
 * 狀態轉換時可更新的欄位；state 與 updatedAt 必填。createdAt 只在以同一事件重新建立已提交過的紀錄
 * （轉回待送出）時重設：待送出保留期自重新建立起算。
 */
export type LedgerAdmissionOutboxPatch = Pick<LedgerAdmissionOutboxRecord, 'state' | 'updatedAt'> &
  Partial<
    Pick<LedgerAdmissionOutboxRecord, 'attempts' | 'createdAt' | 'entryCid' | 'rejectionCode'>
  >;

/** 事件日誌的列舉、寫入、更新與移除契約；所有操作只看目前這條鏈的紀錄。 */
export interface LedgerAdmissionOutbox {
  /** 目前鏈的全部紀錄，依 createdAt、再依 id 排序。 */
  list(): Promise<readonly LedgerAdmissionOutboxRecord[]>;
  /** 新增或覆寫紀錄；新增時檢查名額，並在同一次寫入內淘汰超出保留數的永久失敗紀錄。 */
  put(record: LedgerAdmissionOutboxRecord): Promise<void>;
  /** 更新既有紀錄的狀態欄位；不存在時拒絕。 */
  update(id: string, patch: LedgerAdmissionOutboxPatch): Promise<void>;
  remove(id: string): Promise<void>;
  close(): Promise<void>;
}

/** 名額不足時拋出；code 區分待送出名額與待涵蓋名額。 */
export class LedgerAdmissionOutboxQuotaError extends Error {
  constructor(
    readonly code: 'outbox-pending-full' | 'outbox-awaiting-coverage-full',
    message: string,
  ) {
    super(message);
    this.name = 'LedgerAdmissionOutboxQuotaError';
  }
}

/** 持久事件日誌含有目前版本無法辨識格式的紀錄時的錯誤碼。 */
export const LEDGER_ADMISSION_OUTBOX_UNSUPPORTED_FORMAT = 'admission-outbox-unsupported-format';

/**
 * 持久事件日誌含有欄位組合不是目前格式的紀錄（例如改版前留下的舊格式列）。上線前不做遷移
 * （runtime_phase pre_launch）；「清空本機帳本」保留事件日誌，所以訊息指出要清除的本機資料。
 */
export class LedgerAdmissionOutboxFormatError extends Error {
  readonly code = LEDGER_ADMISSION_OUTBOX_UNSUPPORTED_FORMAT;
  constructor() {
    super(
      `ledger Admission outbox holds a record in an unsupported format (${LEDGER_ADMISSION_OUTBOX_UNSUPPORTED_FORMAT}); ` +
        "clear this site's local data in the browser, or delete the admission-outbox directory " +
        'of the governance signer data directory',
    );
    this.name = 'LedgerAdmissionOutboxFormatError';
  }
}

const RECORD_KEYS = Object.freeze([
  'attempts',
  'byteSize',
  'createdAt',
  'entryCid',
  'eventBytes',
  'id',
  'rejectionCode',
  'state',
  'updatedAt',
]);
const STATES = new Set<LedgerOutboxState>([
  'pending',
  'submitting',
  'committed-awaiting-coverage',
  'permanent',
]);
const RECORD_ID = /^[0-9a-f]{64}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value).sort();
  return (
    keys.length === RECORD_KEYS.length && keys.every((key, index) => key === RECORD_KEYS[index])
  );
}

function isCanonicalEntryCid(value: string): boolean {
  return parseCanonicalCidString(value, 'base58btc') !== null;
}

function isTimestamp(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** 事件 bytes 的紀錄 id（SHA-256 十六進位）。 */
export function ledgerAdmissionOutboxRecordId(eventBytes: Uint8Array): string {
  return hex(sha256(eventBytes));
}

/** 把事件編成日誌格式；無法以 dag-cbor 編碼時拋錯。 */
export function encodeLedgerAdmissionEvent(value: unknown): {
  readonly id: string;
  readonly eventBytes: Uint8Array;
} {
  const eventBytes = dagCbor.encode(value);
  return { id: ledgerAdmissionOutboxRecordId(eventBytes), eventBytes };
}

/** 由日誌紀錄還原事件內容（與條目 payload 解出的值相同）。 */
export function decodeLedgerAdmissionEvent(record: LedgerAdmissionOutboxRecord): unknown {
  return dagCbor.decode(record.eventBytes);
}

/** 驗證紀錄 id 是事件摘要格式。 */
export function assertLedgerAdmissionOutboxId(value: string): void {
  if (typeof value !== 'string' || !RECORD_ID.test(value))
    throw new Error('invalid ledger Admission outbox record id');
}

/** 是否計入待送出名額的狀態。 */
export function isLedgerAdmissionOutboxActive(record: LedgerAdmissionOutboxRecord): boolean {
  return record.state === 'pending' || record.state === 'submitting';
}

/** 深拷 event bytes，隔離呼叫端修改。 */
export function cloneLedgerAdmissionOutboxRecord(
  record: LedgerAdmissionOutboxRecord,
): LedgerAdmissionOutboxRecord {
  return { ...record, eventBytes: Uint8Array.from(record.eventBytes) };
}

/** 每次寫入與重讀都驗證持久資料；損壞的紀錄直接拋錯，不修復也不丟棄。 */
export async function validateLedgerAdmissionOutboxRecord(
  value: unknown,
): Promise<LedgerAdmissionOutboxRecord> {
  if (!isRecord(value) || !exactKeys(value))
    throw new Error('invalid ledger Admission outbox record shape');
  const state = value['state'];
  const entryCid = value['entryCid'];
  const rejectionCode = value['rejectionCode'];
  const eventBytes = value['eventBytes'];
  if (
    typeof value['id'] !== 'string' ||
    !RECORD_ID.test(value['id']) ||
    !(eventBytes instanceof Uint8Array) ||
    eventBytes.byteLength === 0 ||
    value['byteSize'] !== eventBytes.byteLength ||
    !isTimestamp(value['createdAt']) ||
    !isTimestamp(value['updatedAt']) ||
    !isTimestamp(value['attempts']) ||
    typeof state !== 'string' ||
    !STATES.has(state as LedgerOutboxState) ||
    (entryCid !== null && (typeof entryCid !== 'string' || !isCanonicalEntryCid(entryCid))) ||
    (rejectionCode !== null && (typeof rejectionCode !== 'string' || rejectionCode.length === 0))
  )
    throw new Error('invalid ledger Admission outbox record fields');
  if (
    ((state === 'submitting' || state === 'committed-awaiting-coverage') && entryCid === null) ||
    (state === 'permanent' && rejectionCode === null)
  )
    throw new Error('invalid ledger Admission outbox record state');
  if (ledgerAdmissionOutboxRecordId(eventBytes) !== value['id'])
    throw new Error('ledger Admission outbox record id mismatch');
  try {
    // 必須是正規 dag-cbor：重新編碼要得到同一組 bytes，否則重送時的事件內容與紀錄不一致。
    const reencoded = dagCbor.encode(dagCbor.decode(eventBytes));
    if (ledgerAdmissionOutboxRecordId(reencoded) !== value['id']) throw new Error('non-canonical');
  } catch (cause) {
    throw new Error('invalid ledger Admission outbox event bytes', { cause });
  }
  return cloneLedgerAdmissionOutboxRecord(value as unknown as LedgerAdmissionOutboxRecord);
}

/**
 * 驗證自持久儲存讀出的紀錄：欄位組合不是目前格式時拋 {@link LedgerAdmissionOutboxFormatError}，
 * 其餘檢查同 {@link validateLedgerAdmissionOutboxRecord}。
 */
export function validateStoredLedgerAdmissionOutboxRecord(
  value: unknown,
): Promise<LedgerAdmissionOutboxRecord> {
  if (!isRecord(value) || !exactKeys(value))
    return Promise.reject(new LedgerAdmissionOutboxFormatError());
  return validateLedgerAdmissionOutboxRecord(value);
}

/** 各狀態的筆數與位元組數。 */
export interface LedgerAdmissionOutboxUsage {
  readonly activeCount: number;
  readonly activeBytes: number;
  readonly awaitingCount: number;
  readonly awaitingBytes: number;
  readonly permanentCount: number;
}

/** 統計目前紀錄的名額使用量。 */
export function ledgerAdmissionOutboxUsage(
  records: readonly LedgerAdmissionOutboxRecord[],
): LedgerAdmissionOutboxUsage {
  let activeCount = 0;
  let activeBytes = 0;
  let awaitingCount = 0;
  let awaitingBytes = 0;
  let permanentCount = 0;
  for (const record of records) {
    if (isLedgerAdmissionOutboxActive(record)) {
      activeCount += 1;
      activeBytes += record.byteSize;
    } else if (record.state === 'committed-awaiting-coverage') {
      awaitingCount += 1;
      awaitingBytes += record.byteSize;
    } else permanentCount += 1;
  }
  return { activeCount, activeBytes, awaitingCount, awaitingBytes, permanentCount };
}

/**
 * 新增一筆 byteSize 位元組的待送出紀錄會被哪個名額擋下；都放得下時回 null。待涵蓋名額滿時也拒絕
 * 新寫入：這筆寫入提交成功後要轉為待涵蓋。
 */
export function ledgerAdmissionOutboxQuotaFailure(
  usage: LedgerAdmissionOutboxUsage,
  byteSize: number,
): LedgerAdmissionOutboxQuotaError | null {
  const ledger = Protocol.ledger;
  if (usage.activeCount + 1 > ledger.LEDGER_ADMISSION_OUTBOX_MAX_ENTRIES)
    return new LedgerAdmissionOutboxQuotaError(
      'outbox-pending-full',
      'outbox entry quota exceeded',
    );
  if (usage.activeBytes + byteSize > ledger.LEDGER_ADMISSION_OUTBOX_MAX_BYTES)
    return new LedgerAdmissionOutboxQuotaError('outbox-pending-full', 'outbox byte quota exceeded');
  if (
    usage.awaitingCount >= ledger.LEDGER_ADMISSION_OUTBOX_AWAITING_COVERAGE_MAX_ENTRIES ||
    usage.awaitingBytes >= ledger.LEDGER_ADMISSION_OUTBOX_AWAITING_COVERAGE_MAX_BYTES
  )
    return new LedgerAdmissionOutboxQuotaError(
      'outbox-awaiting-coverage-full',
      'outbox awaiting-coverage quota exceeded',
    );
  return null;
}

/**
 * 再加入一筆 byteSize 位元組的待涵蓋紀錄是否會超過待涵蓋名額，或使待送出加待涵蓋的合計超過兩種名額的
 * 和（各以筆數與位元組計）。待送出紀錄轉為待涵蓋不檢查名額，所以待涵蓋紀錄的筆數與位元組以這個合計為
 * 上界；常數不變式依此計算條目儲存的餘裕。
 */
export function ledgerAdmissionAwaitingCoverageFull(
  usage: LedgerAdmissionOutboxUsage,
  byteSize: number,
): boolean {
  const {
    LEDGER_ADMISSION_OUTBOX_MAX_ENTRIES: activeEntries,
    LEDGER_ADMISSION_OUTBOX_MAX_BYTES: activeBytes,
    LEDGER_ADMISSION_OUTBOX_AWAITING_COVERAGE_MAX_ENTRIES: awaitingEntries,
    LEDGER_ADMISSION_OUTBOX_AWAITING_COVERAGE_MAX_BYTES: awaitingBytes,
  } = Protocol.ledger;
  const count = usage.awaitingCount + 1;
  const bytes = usage.awaitingBytes + byteSize;
  return (
    count > awaitingEntries ||
    bytes > awaitingBytes ||
    usage.activeCount + count > activeEntries + awaitingEntries ||
    usage.activeBytes + bytes > activeBytes + awaitingBytes
  );
}

/**
 * 計算一次寫入（新增、覆寫或狀態轉換）之後要一併刪除的紀錄 id：超出保留數的永久失敗紀錄，最舊者
 * 先刪。新增待送出紀錄時先檢查名額，不足就拋 LedgerAdmissionOutboxQuotaError；直接新增的待涵蓋
 * 紀錄同樣受待涵蓋名額限制。
 */
export function planLedgerAdmissionOutboxWrite(
  existing: readonly LedgerAdmissionOutboxRecord[],
  next: LedgerAdmissionOutboxRecord,
): readonly string[] {
  const others = existing.filter((record) => record.id !== next.id);
  if (others.length === existing.length) {
    const usage = ledgerAdmissionOutboxUsage(others);
    if (isLedgerAdmissionOutboxActive(next)) {
      const failure = ledgerAdmissionOutboxQuotaFailure(usage, next.byteSize);
      if (failure !== null) throw failure;
    } else if (
      next.state === 'committed-awaiting-coverage' &&
      ledgerAdmissionAwaitingCoverageFull(usage, next.byteSize)
    )
      throw new LedgerAdmissionOutboxQuotaError(
        'outbox-awaiting-coverage-full',
        'outbox awaiting-coverage quota exceeded',
      );
  }
  const permanent = [...others, next]
    .filter((record) => record.state === 'permanent')
    .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
  return permanent
    .slice(Protocol.ledger.LEDGER_ADMISSION_OUTBOX_PERMANENT_RETAINED)
    .map(({ id }) => id);
}

/** 依 createdAt、再依 id 排序。 */
export function sortLedgerAdmissionOutboxRecords(
  records: readonly LedgerAdmissionOutboxRecord[],
): LedgerAdmissionOutboxRecord[] {
  return [...records].sort(
    (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
  );
}

/** 以既有紀錄與 patch 組出更新後的紀錄並驗證。 */
export function patchLedgerAdmissionOutboxRecord(
  existing: LedgerAdmissionOutboxRecord,
  patch: LedgerAdmissionOutboxPatch,
): Promise<LedgerAdmissionOutboxRecord> {
  return validateLedgerAdmissionOutboxRecord({
    ...existing,
    state: patch.state,
    updatedAt: patch.updatedAt,
    createdAt: patch.createdAt ?? existing.createdAt,
    attempts: patch.attempts ?? existing.attempts,
    entryCid: patch.entryCid === undefined ? existing.entryCid : patch.entryCid,
    rejectionCode: patch.rejectionCode === undefined ? existing.rejectionCode : patch.rejectionCode,
  });
}

/**
 * 行程內記憶體的事件日誌，仍完整驗證並序列化操作。內容隨行程結束而消失，
 * 供測試與不需跨重啟保留待送事件的節點使用。
 */
export class MemoryLedgerAdmissionOutbox implements LedgerAdmissionOutbox {
  /** id 至紀錄的記憶體表。 */
  readonly #records = new Map<string, LedgerAdmissionOutboxRecord>();
  /** 序列化操作並在 close 後阻止新操作。 */
  readonly #queue = new SerialTaskQueue('ledger Admission outbox is closed');

  /** 寫入一筆紀錄並刪除計畫中要淘汰的紀錄；表內只存寫入時已驗證、外部拿不到參照的拷貝。 */
  #write(next: LedgerAdmissionOutboxRecord): void {
    const removals = planLedgerAdmissionOutboxWrite([...this.#records.values()], next);
    this.#records.set(next.id, cloneLedgerAdmissionOutboxRecord(next));
    for (const id of removals) this.#records.delete(id);
  }

  /** 列出全部紀錄的拷貝，依建立時間排序。 */
  list(): Promise<readonly LedgerAdmissionOutboxRecord[]> {
    return this.#queue.enqueue(async () =>
      sortLedgerAdmissionOutboxRecords(
        [...this.#records.values()].map(cloneLedgerAdmissionOutboxRecord),
      ),
    );
  }

  /** 新增或覆寫紀錄；新增時檢查名額。 */
  put(record: LedgerAdmissionOutboxRecord): Promise<void> {
    return this.#queue.enqueue(async () =>
      this.#write(await validateLedgerAdmissionOutboxRecord(record)),
    );
  }

  /** 更新既有紀錄的狀態欄位。 */
  update(id: string, patch: LedgerAdmissionOutboxPatch): Promise<void> {
    return this.#queue.enqueue(async () => {
      assertLedgerAdmissionOutboxId(id);
      const existing = this.#records.get(id);
      if (existing === undefined) throw new Error('ledger Admission outbox record not found');
      this.#write(await patchLedgerAdmissionOutboxRecord(existing, patch));
    });
  }

  /** 移除指定紀錄。 */
  remove(id: string): Promise<void> {
    return this.#queue.enqueue(async () => {
      assertLedgerAdmissionOutboxId(id);
      this.#records.delete(id);
    });
  }

  /** 停止接受新操作並等待既有操作結束。 */
  async close(): Promise<void> {
    await this.#queue.close();
  }
}
