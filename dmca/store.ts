/**
 * NoticeStore：dmca-notices 的儲存層，後端＝節點本地 classic-level（app-pvc）。
 * 選 level 而非帳本/blockstore 的理由：申訴人個資絕不能進 content-addressed 對外供應面，
 * 且需要真刪除（72h 未確認清除）與歸檔抹除（保留 publicView、抹聯絡個資）——append-only
 * 儲存無法滿足這兩件事。notice 與 counter-notice 共用同一個 keyspace（key＝_id，沒有前綴），用
 * record.type 分辨；_id 是 ULID，鍵序即案號字串序。資料量天生低（法律案件、非高頻使用者資料），
 * 查詢以鍵序走訪＋記憶體過濾實作；`/unpin` 與 `/pin` 的授權判定使用的兩種查詢——依作品 CID 取案卷
 * （{@link NoticeStore.noticesWithPin}）與重複侵權計數（{@link NoticeStore.countNotRestoredTakedowns}）
 * ——以記憶體索引直接取。
 */
import { ClassicLevel } from 'classic-level';
import { pinsOf, uploadersOf } from './resource-state';
import {
  isNoticePayload,
  type DMCACounterNoticeV1,
  type DMCANotice,
  type DmcaNoticeStatus,
  type NoticeRecord,
} from './types';

// 已結案（狀態不會再變動）的集合；歸檔抹除只對這些狀態的舊案生效——仍在流程中的案件
// （pending-email-confirm／received）不能被抹，否則會截斷還在進行中的法律程序。
const CLOSED_STATUSES: ReadonlySet<DmcaNoticeStatus> = new Set([
  'taken_down',
  'rejected_by_admin',
  'restored_after_counter',
]);

const REDACTED = '[已抹除]';

/** 持久保存私人 DMCA 案件紀錄並執行有界保留操作。 */
export interface NoticeStore {
  /** 新增一筆全新案卷（notice 或 counter-notice）。 */
  create(record: NoticeRecord): Promise<void>;
  /** 覆寫既有案卷（狀態轉移、欄位更新皆走這個）。 */
  put(record: NoticeRecord): Promise<void>;
  get(id: string): Promise<NoticeRecord | undefined>;
  delete(id: string): Promise<void>;
  list(filter?: { status?: DmcaNoticeStatus }): Promise<NoticeRecord[]>;
  /**
   * 記有這個作品 CID 的 pin 的案卷。第一次完整走訪案卷之後，只讀取符合的案卷。
   *
   * @param cid 作品 CID。
   */
  noticesWithPin(cid: string): Promise<NoticeRecord[]>;
  /**
   * 依案號字串倒序走訪，取出至多 `limit` 張記有該上傳者作品 pin 的 notice（反通知與沒有該上傳者
   * pin 的案件略過）。
   *
   * @param uploader 上傳者 PeerId。
   * @param before 只取案號字串小於它的案件；null 時從最新的開始。
   * @param limit 取出的上限（至少 1）。
   */
  noticesForUploaderDesc(
    uploader: string,
    before: string | null,
    limit: number,
  ): Promise<NoticeRecord[]>;
  findByConfirmToken(token: string): Promise<NoticeRecord | undefined>;
  /** 供「同信箱冷卻」使用：該 email 是否已有一筆待確認（pending-email-confirm）案卷。 */
  findPendingByEmail(email: string): Promise<NoticeRecord | undefined>;
  /**
   * repeat-infringer 計數：記有該 signer 作品 pin、status 為 taken_down 的 notice 數，包括剛寫入完成的
   * 案卷。第一次完整走訪案卷之後不讀取儲存。
   *
   * @param signer 上傳者 PeerId。
   */
  countNotRestoredTakedowns(signer: string): Promise<number>;
  close(): Promise<void>;
}

function emailOf(payload: DMCANotice | DMCACounterNoticeV1): string {
  return isNoticePayload(payload) ? payload.claimantEmail : payload.uploaderEmail;
}

/**
 * notice 是否到歸檔抹除的時候：已結案，且 `processedAt` 早於 `before`。
 *
 * @param notice 原始 notice；反通知依它所反通知的 notice 判定。
 * @param before 抹除的時間界線。
 */
export function isRedactionDue(notice: NoticeRecord, before: number): boolean {
  return (
    CLOSED_STATUSES.has(notice.status) &&
    notice.processedAt !== undefined &&
    notice.processedAt < before
  );
}

/** 抹除聯絡個資與簽章之後的通知或反通知內容。 */
export function redactPayload(
  payload: DMCANotice | DMCACounterNoticeV1,
): DMCANotice | DMCACounterNoticeV1 {
  if (isNoticePayload(payload)) {
    payload.claimantName = REDACTED;
    payload.claimantEmail = REDACTED;
    payload.claimantPhone = REDACTED;
    payload.claimantAddress = REDACTED;
    if (payload.claimantOrganization !== undefined) payload.claimantOrganization = REDACTED;
    if (payload.agentName !== undefined) payload.agentName = REDACTED;
    payload.signature = REDACTED;
    payload.ipAddress = undefined;
    payload.userAgent = undefined;
    return payload;
  } else {
    return {
      ...payload,
      uploaderName: REDACTED,
      uploaderEmail: REDACTED,
      uploaderPhone: REDACTED,
      uploaderAddress: REDACTED,
      signature: REDACTED,
    };
  }
}

/** 在營運者選定的本機路徑開啟 Level 私人案件儲存。 */
export function createNoticeStore(location: string): NoticeStore {
  const db = new ClassicLevel<string, NoticeRecord>(location, { valueEncoding: 'json' });

  // 作品 CID → 記有它的 pin 的案號。寫入與走訪時加入；取用時重讀案卷，已刪除的案卷略過。
  const caseIdsByPin = new Map<string, Set<string>>();
  // 案號 → 計入重複侵權的上傳者；案卷不是 taken_down 的 notice 時為空。寫入成功之後更新，走訪時只補
  // 還沒有的案號。
  const countedUploaders = new Map<string, readonly string[]>();
  // 是否已完整走訪過一次，之前寫入的案卷都已加入兩份索引。
  let indexed = false;

  const countedUploadersOf = (record: NoticeRecord): readonly string[] =>
    record.type === 'notice' && record.status === 'taken_down' ? uploadersOf(record) : [];

  const indexPins = (record: NoticeRecord): void => {
    for (const { cid } of pinsOf(record)) {
      const caseIds = caseIdsByPin.get(cid);
      if (caseIds === undefined) caseIdsByPin.set(cid, new Set([record._id]));
      else caseIds.add(record._id);
    }
  };

  const write = async (record: NoticeRecord): Promise<void> => {
    indexPins(record);
    await db.put(record._id, record);
    countedUploaders.set(record._id, countedUploadersOf(record));
  };

  const all = async (): Promise<NoticeRecord[]> => {
    const records: NoticeRecord[] = [];
    for await (const [, value] of db.iterator()) {
      if (!indexed) {
        indexPins(value);
        if (!countedUploaders.has(value._id)) {
          countedUploaders.set(value._id, countedUploadersOf(value));
        }
      }
      records.push(value);
    }
    indexed = true;
    return records;
  };

  return {
    create: write,
    put: write,

    async noticesWithPin(cid) {
      if (!indexed) await all();
      const records = await Promise.all(
        [...(caseIdsByPin.get(cid) ?? [])].map((caseId) => db.get(caseId)),
      );
      return records.filter(
        (record): record is NoticeRecord =>
          record !== undefined && pinsOf(record).some((pin) => pin.cid === cid),
      );
    },

    async get(id) {
      return db.get(id);
    },

    async delete(id) {
      await db.del(id);
      countedUploaders.delete(id);
    },

    async list(filter) {
      const records = await all();
      const filtered =
        filter?.status === undefined ? records : records.filter((r) => r.status === filter.status);
      return filtered.sort((a, b) => b.createdAt - a.createdAt);
    },

    async noticesForUploaderDesc(uploader, before, limit) {
      const records: NoticeRecord[] = [];
      const range = before === null ? { reverse: true } : { reverse: true, lt: before };
      for await (const [, value] of db.iterator(range)) {
        if (value.type !== 'notice' || !uploadersOf(value).includes(uploader)) continue;
        records.push(value);
        if (records.length >= limit) break;
      }
      return records;
    },

    async findByConfirmToken(token) {
      const records = await all();
      return records.find((r) => r.confirmToken === token);
    },

    async findPendingByEmail(email) {
      const records = await all();
      return records.find(
        (r) => r.status === 'pending-email-confirm' && emailOf(r.payload) === email,
      );
    },

    async countNotRestoredTakedowns(signer) {
      if (!indexed) await all();
      return [...countedUploaders.values()].filter((uploaders) => uploaders.includes(signer))
        .length;
    },

    async close() {
      await db.close();
    },
  };
}
