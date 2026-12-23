/**
 * 房間發現表 — 由 rooms topic 的公告、關房、成員租約與離開訊息維護公開房間與成員名單。
 * 訊息須先過 TopicSubscriber 驗簽（簽章／時戳／nonce），本表再做歸屬與狀態規則：
 * - 公告者必須是房主本人。每間房至多一筆在位項目，其他房主線的公告者存為候選；在位項目只在本人簽署
 *   關房（離房、關閉、讓位）、公告到期，或本人在另一房有較新紀錄時離開。同一房主、同一世代的公告是刷新。
 *   在位期間只有兩種公告取代他：附他簽署的離房關房、通過前任判準的繼任公告，以及本機追蹤的房主世代
 *   （trackHost）的公告。
 * - 繼任證明須有前任簽署的名冊與名冊上的順位；附前任簽署的關房時，名冊的移出序號不小於關房所載。前任
 *   判準：表內的在位項目、墓碑或追蹤紀錄是系譜上某一代的前任時，這一代名冊的移出序號不小於紀錄所載，而且
 *   較前順位都沒有寫給他的有效租約。
 * - 離開的房主轉為墓碑並保留一段時間；保留期間沒有繼任證明的他人公告不被接受。離開後一個房主重公告間隔
 *   內，只有他本人（時戳晚於他最後已知的簽署時戳）、他讓位時指定的房主，以及系譜上有他的繼任者成為在位
 *   項目；到時其餘候選依 settlementOrder 選出一位。
 * - 候選在有在位項目時依相對於在位者的分岔起點（forkRootOf）分格，一格一份，無關者捨棄；沒有在位項目時
 *   依公告者身分分格。沒有任何紀錄的房間，附繼任證明的公告先列為候選，自第一次收到起滿一個房主重公告間隔
 *   選出。候選由 hostCandidates 讀取，不出現在大廳清單的讀取函式，也不發出事件。
 * - 同一身分在本表至多關聯一間房（房主公告或成員租約）：公告與租約的簽署時戳較新者取代較舊者，
 *   時戳相同時房號較小者為準；被取代的房主紀錄轉為墓碑，被取代的成員租約發出離開事件。離開與
 *   關房訊息的時戳只在同一房號內作用：時戳不晚於它的同房號公告與租約不被接受。
 * - 每間房未經佐證的成員租約有名額上限，滿額時取代最早收錄者；名冊成員與已佐證的租約不計入。
 * - 房間與墓碑的總數各有上限，滿額時優先保留已佐證者；額滿移出的房間轉為墓碑。沒有關聯的身分
 *   時戳紀錄另有筆數上限，有關聯的身分紀錄隨房間項目、墓碑、租約名額與候選的上限而有界。這些
 *   上限的淘汰對象由排序索引選出；候選超過份數上限時逐份比較，捨棄簽署時戳最舊者。
 * - 公告與成員租約的到期時間＝簽署時戳與「收到時間＋容差」兩者較早者，再加生效 ttl；新舊比較與
 *   身分唯一性比較使用簽署時戳。
 * 讀取函式依建構時給的牆鐘只回傳未到期的公告與成員租約；呼叫端每 30s `sweepExpired` 釋放到期項
 * 並發出離開事件。全部 ephemeral、不入帳本。
 */
import type { PeerId, SignedPayload, Unsubscribe } from '@open4wd/interfaces';
import { Protocol } from '@open4wd/system-constants';
import type { RoomId } from '../room-identity';
import { HostAckStore, hostAckScope, type HostAckScope } from './host-ack-store';
import {
  ancestorIndex,
  announcedAcksValid,
  announcedBasis,
  announcedGenerations,
  claimSignaturesValid,
  forkRootOf,
  instanceOf,
  mergeOutcome,
  predecessorInstanceOf,
  sameInstance,
  successorAt,
  verifyEmbeddedHostAck,
  verifyEmbeddedSigned,
  type HostLineage,
  type LineageGeneration,
  type MergeSide,
  type RoomHostAckPayload,
  type RoomSuccessionRosterPayload,
} from './room-succession';
import type {
  RoomAnnouncePayload,
  RoomClosePayload,
  RoomPresenceLeftPayload,
  RoomPresencePayload,
  RoomSuccessionClaim,
  RoomTopicPayload,
} from './topics';

/** 已通過 TopicSubscriber 驗簽、可進入公開房間表的公告。 */
export type RoomAnnouncement = SignedPayload<RoomAnnouncePayload>;

/** 從公開房間租約推導、可安全顯示的玩家所在狀態。 */
export interface PublicRoomPresence {
  state: 'public-room' | 'racing';
  roomId: RoomId;
  trackId: string;
}

/** 發現表目前接受且未到期的房主公告摘要。 */
export interface RoomHostSummary {
  readonly hostPeerId: PeerId;
  readonly hostEpoch: number;
  /** 最後一則被接受的公告的簽署時戳。 */
  readonly announcedAt: number;
  /** 本機牆鐘：最後一則公告被接受的時間。 */
  readonly receivedAt: number;
  /** 繼任項目記載的前任與前任世代；不是經繼任證明接受的項目時為 null。 */
  readonly predecessor: { readonly peerId: PeerId; readonly hostEpoch: number } | null;
  /**
   * 繼任項目的系譜上每一代的前任與前任世代，由近到遠，第一位等於 predecessor；不是經繼任證明接受的
   * 項目時為空陣列。
   */
  readonly ancestors?: readonly { readonly peerId: PeerId; readonly hostEpoch: number }[];
}

/** 房間頻道紀錄的送達路徑：rooms topic（Gossip）或 signaling 伺服器的定向轉送。 */
export type RoomRecordPath = 'gossip' | 'signaling';

/** 一個房主世代的公告在發現表的收件紀錄。 */
export interface RoomAnnounceReceipt {
  /** 本機牆鐘：該房主世代最後一則公告被接受的時間。 */
  receivedAt: number;
  /** 該房主世代被接受的公告中，有經 rooms topic 收到的。 */
  viaGossip: boolean;
  /** 該房主世代被接受的公告中，有經 signaling 伺服器轉送收到的。 */
  viaSignaling: boolean;
}

/** 一個房主世代在發現表的簽章公告與成員租約。 */
export interface RoomHostRecords {
  readonly announcement: RoomAnnouncement;
  readonly leases: readonly SignedPayload<RoomPresencePayload>[];
}

/** 一間房的一位房主候選：在位項目，或證明已驗過而不在位的公告者。 */
export interface RoomHostCandidate {
  readonly hostPeerId: PeerId;
  readonly hostEpoch: number;
  /** 房主世代與其系譜。 */
  readonly lineage: HostLineage;
  /** 為本表的在位項目。 */
  readonly incumbent: boolean;
  /** 相對於在位項目的分岔起點（forkRootOf）；本身是在位項目，或這間房沒有在位項目時為 null。 */
  readonly forkRoot: string | null;
  readonly announcement: RoomAnnouncement;
}

/** waitForRoom 的可測試單次計時器埠。 */
export interface RoomDiscoveryWaitTimers {
  setTimeout(handler: () => void, milliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** 發現表各容量上限的覆寫；省略的欄位採正式常數。 */
export interface RoomDiscoveryLimits {
  /** 房間項目總數上限。 */
  readonly roomsMax?: number;
  /** 墓碑總數上限。 */
  readonly tombstonesMax?: number;
  /** 沒有任何關聯的身分時戳紀錄的筆數上限。 */
  readonly identityMarksMax?: number;
}

const DEFAULT_WAIT_TIMERS: RoomDiscoveryWaitTimers = {
  setTimeout: (handler, milliseconds) => globalThis.setTimeout(handler, milliseconds),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

/** 一筆成員租約與本表對它的觀察。 */
interface LeaseRecord {
  signed: SignedPayload<RoomPresencePayload>;
  /** 本機牆鐘：這筆租約（或過期後重新出現）首次收錄的時間。 */
  admittedAt: number;
  /** 本機牆鐘：到期時間。 */
  expiresAt: number;
  /** 本機已與該成員建立房間連線，或該成員就是本機身分。 */
  corroborated: boolean;
}

/** 已接受的繼任證明摘要。 */
interface SuccessionRecord {
  /** 公告附帶的繼任證明原文（含系譜）。 */
  readonly claim: RoomSuccessionClaim;
  /** 繼任證明的系譜與證明本身，由遠到近；最後一代是這份證明。 */
  readonly generations: readonly LineageGeneration[];
  /** 繼任名冊的成員。 */
  readonly members: readonly PeerId[];
}

/** 房間項目與墓碑共用的房主世代紀錄。 */
interface HostRecord {
  readonly hostPeerId: PeerId;
  readonly hostEpoch: number;
  /**
   * 該房主在這個世代的最大移出序號：本表接受的公告與關房、以這個房主世代為前任的繼任名冊所載的最大值。
   */
  exclusionSeq: number;
  /** 該房主在這個世代最後一則公告的簽署時戳。 */
  lastHostAnnounceAt: number;
  /** 該房主在這個世代的公告被本表接受的時間與送達路徑。 */
  readonly announceReceipt: RoomAnnounceReceipt;
  readonly leases: Map<PeerId, LeaseRecord>;
  succession: SuccessionRecord | null;
  corroborated: boolean;
}

/** 目前有效或尚未清理的房間項目。 */
interface RoomEntry extends HostRecord {
  announcement: RoomAnnouncement;
  /** 本機牆鐘：目前公告的到期時間。 */
  expiresAt: number;
  /** 本機牆鐘：目前公告被接受的時間。 */
  receivedAt: number;
  /** 寫入房間表的順序。 */
  seq: number;
}

/** 過期、關閉或被取代的房主紀錄。 */
interface RoomTombstone extends HostRecord {
  /** 該房主在這個世代最後一則公告、關房或取代紀錄的簽署時戳。 */
  lastHostTimestamp: number;
  /** 本表收下的該房主在這個世代簽署時戳最大的一則關房；沒有時為 null。 */
  close: SignedPayload<RoomClosePayload> | null;
  /** 本機牆鐘：離開之後，其他候選參加選出的時間。 */
  readonly settleAt: number;
  /** 本機牆鐘：保留到此時間為止。 */
  retainedUntil: number;
  /** 寫入墓碑表的順序。 */
  seq: number;
}

/** 本機追蹤的房主世代。 */
interface TrackedHost {
  readonly hostPeerId: PeerId;
  readonly hostEpoch: number;
  /** 追蹤的房主離開後的紀錄；沒有離開紀錄時為 null。 */
  record: RoomTombstone | null;
}

/** 一間房的候選。 */
interface CandidateRoom {
  /** 本機牆鐘：沒有在位項目時，全部候選參加選出的時間。 */
  settleAt: number;
  /** 有在位項目時依相對於在位者的分岔起點、沒有時依公告者身分分格，一格一份。 */
  readonly byKey: Map<string, RoomEntry>;
}

/** 一個身分簽署的同房號離開或關房訊息。 */
interface DepartureMark {
  /** 該房號離開或關房訊息的最大簽署時戳。 */
  timestamp: number;
  /** 本機牆鐘：最後一次更新的時間。 */
  touchedAt: number;
}

/** 一個身分的公告與租約時戳高水位、同房號的離開紀錄與目前關聯的房間。 */
interface IdentityMark {
  /** 本表收到此身分簽署的公告與成員租約中的最大時戳與其房號；尚未收到時為 null。 */
  latest: { readonly timestamp: number; readonly roomId: RoomId } | null;
  /** 依房號記錄此身分簽署的離開與關房訊息。 */
  readonly departures: Map<RoomId, DepartureMark>;
  /** 此身分目前的房主公告、成員租約或墓碑紀錄所在房號。 */
  activeRoomId: RoomId | null;
  corroborated: boolean;
  /** 本機牆鐘：最後一次更新的時間。 */
  touchedAt: number;
  /** 寫入身分紀錄的順序。 */
  seq: number;
  /** 最近一次整理時此身分在目前關聯的房號有房主項目、成員租約、離開紀錄或候選。 */
  associated: boolean;
}

/** 房間索引節點：房號、寫入時的項目與排序鍵。 */
interface RoomIndexNode {
  readonly roomId: RoomId;
  readonly entry: RoomEntry;
  readonly key: number;
}

/** 墓碑索引節點。 */
interface TombstoneIndexNode {
  readonly roomId: RoomId;
  readonly tombstone: RoomTombstone;
}

/** 身分紀錄索引節點。 */
interface IdentityIndexNode {
  readonly peerId: PeerId;
  readonly mark: IdentityMark;
}

/** 索引節點數超過有效項目數兩倍加此值時重建索引。 */
const INDEX_REBUILD_SLACK = 64;

/** 驗證房主歸屬並維護有 TTL 的公開房間、墓碑與成員 presence 表。 */
export class RoomDiscoveryTable {
  /** 每個 RoomId 目前被接受的房主與其成員租約。 */
  private readonly rooms = new Map<RoomId, RoomEntry>();
  /** 每個 RoomId 最近一位離開的房主紀錄。 */
  private readonly tombstones = new Map<RoomId, RoomTombstone>();
  /** 每位房主目前持有墓碑的房號。 */
  private readonly tombstoneByHost = new Map<PeerId, RoomId>();
  /** 每個身分的時戳高水位；Map 順序即最近更新順序。 */
  private readonly identities = new Map<PeerId, IdentityMark>();
  /** 房間清單變更 listeners。 */
  private readonly listeners = new Set<(rooms: readonly RoomAnnouncement[]) => void>();
  /** 依房間分組的 peer 加入 listeners。 */
  private readonly joinedListeners = new Map<RoomId, Set<(peer: PeerId) => void>>();
  /** 依房間分組的 peer 離開 listeners。 */
  private readonly leftListeners = new Map<RoomId, Set<(peer: PeerId) => void>>();
  /** 房間項目總數上限。 */
  private readonly roomsMax: number;
  /** 墓碑總數上限。 */
  private readonly tombstonesMax: number;
  /** 沒有關聯的身分時戳紀錄筆數上限。 */
  private readonly identityMarksMax: number;
  /** 未佐證的房間項目依公告簽署時戳、房號排序。 */
  private readonly roomEvictionOrder = new MinHeap<RoomIndexNode>(
    (a, b) => a.key < b.key || (a.key === b.key && a.roomId < b.roomId),
  );
  /** 房間項目依到期時間、寫入順序排序。 */
  private readonly roomExpiries = new MinHeap<RoomIndexNode>(
    (a, b) => a.key < b.key || (a.key === b.key && a.entry.seq < b.entry.seq),
  );
  /** 未佐證的墓碑依保留期限、寫入順序排序。 */
  private readonly tombstoneEvictionOrder = new MinHeap<TombstoneIndexNode>(tombstoneBefore);
  /** 已佐證的墓碑依保留期限、寫入順序排序。 */
  private readonly corroboratedTombstoneEvictionOrder = new MinHeap<TombstoneIndexNode>(
    tombstoneBefore,
  );
  /** 沒有關聯、未佐證的身分紀錄依寫入順序排序。 */
  private readonly identityEvictionOrder = new MinHeap<IdentityIndexNode>(identityBefore);
  /** 沒有關聯、已佐證的身分紀錄依寫入順序排序。 */
  private readonly corroboratedIdentityEvictionOrder = new MinHeap<IdentityIndexNode>(
    identityBefore,
  );
  /** 房主或租約紀錄有變動、關聯狀態待整理的身分。 */
  private readonly associationDirty = new Set<PeerId>();
  /** 已整理為沒有關聯的身分紀錄筆數。 */
  private unassociatedCount = 0;
  /** 處理中的訊息寫入的身分紀錄；沒有寫入時為 null。 */
  private writtenIdentity: PeerId | null = null;
  /** 房間項目、墓碑與身分紀錄的寫入序號。 */
  private sequence = 0;
  /**
   * 本機開啟中的房間（openPendingLeases 的次數）。只有這些房間暫存寫給本表還沒有紀錄的房主世代的成員
   * 租約。
   */
  private readonly pendingLeaseRooms = new Map<RoomId, number>();
  /**
   * 各房間暫存的成員租約，依收到先後排列；每位成員只留最新的一筆。該房主世代的公告寫入本表時依序套用。
   */
  private readonly pendingLeases = new Map<
    RoomId,
    { readonly signed: SignedPayload<RoomPresencePayload>; readonly receivedAt: number }[]
  >();

  /** 各房間不在位的公告者；候選的租約、收件紀錄與佐證記在候選上。 */
  private readonly candidates = new Map<RoomId, CandidateRoom>();
  /** 有候選的房間中最早要處理的一間的計時器；沒有設定時為 null。 */
  private candidateTimer: { readonly handle: unknown; readonly dueAt: number } | null = null;
  /** 在位項目剛離開而有候選的房間；目前的訊息處理完畢時選出在位項目。 */
  private readonly unsettledRooms = new Set<RoomId>();
  /** 各房間簽章已驗證的房主承認。 */
  private readonly acks = new Map<RoomId, HostAckStore>();
  /** 本機追蹤的房主世代（trackHost）；一間房至多一位。 */
  private readonly tracked = new Map<RoomId, TrackedHost>();
  /** 各房間等候候選出現的 listeners。 */
  private readonly candidateWaiters = new Map<RoomId, Set<() => void>>();
  /** stop 之後為 true：不設定計時器。 */
  private stopped = false;

  constructor(
    /** 牆鐘（毫秒）。 */
    private readonly now: () => number = () => Date.now(),
    limits: RoomDiscoveryLimits = {},
    /**
     * 本表擁有者的身分；繼任公告的順位資格檢查不看它本人寫給前任的租約（見 predecessorAdmits）。省略時
     * 每位排在前面的成員都檢查。
     */
    private readonly localPeerId: PeerId | null = null,
    /** 在位項目到期與候選選出時間的單次計時器。 */
    private readonly candidateTimers: RoomDiscoveryWaitTimers = DEFAULT_WAIT_TIMERS,
  ) {
    this.roomsMax = limits.roomsMax ?? ROOM_DISCOVERY_ROOMS_MAX;
    this.tombstonesMax = limits.tombstonesMax ?? ROOM_TOMBSTONES_MAX;
    this.identityMarksMax = limits.identityMarksMax ?? ROOM_IDENTITY_MARKS_MAX;
  }

  /** 停止候選的計時器；之後只在收到訊息與 sweepExpired 時選出在位項目。 */
  stop(): void {
    this.stopped = true;
    if (this.candidateTimer !== null) this.candidateTimers.clearTimeout(this.candidateTimer.handle);
    this.candidateTimer = null;
  }

  /** 目前保存的身分時戳紀錄筆數（診斷用）。 */
  get identityMarkCount(): number {
    return this.identities.size;
  }

  /**
   * 已驗簽訊息入口（TopicSubscriber handler 直接接）；歸屬或規則不符＝靜默忽略。公告與成員租約的
   * 時戳早於表內同一房主同一世代的公告或同一成員租約時忽略，時戳相同時以後到的覆蓋。訊息寫入了
   * 身分紀錄時，處理完畢後依筆數上限整理沒有關聯的身分紀錄。via 是訊息的送達路徑：公告被接受時記在
   * 該房主世代的收件紀錄上（announceReceipt）；省略時（本機寫入、房間連線轉送）只更新收件時間。
   */
  handleMessage(message: SignedPayload<RoomTopicPayload>, via?: RoomRecordPath): void {
    const now = this.now();
    switch (message.payload.type) {
      case 'room-announce': {
        const roomId = message.payload.roomId;
        this.handleAnnounce(message as RoomAnnouncement, now);
        const receipt = this.recordOfAnnouncement(message as RoomAnnouncement)?.announceReceipt;
        if (receipt !== undefined && via === 'gossip') receipt.viaGossip = true;
        if (receipt !== undefined && via === 'signaling') receipt.viaSignaling = true;
        this.settleRoom(roomId, now);
        break;
      }
      case 'room-presence':
        this.handlePresence(message as SignedPayload<RoomPresencePayload>, now);
        break;
      case 'room-presence-left':
        this.handlePresenceLeft(message as SignedPayload<RoomPresenceLeftPayload>, now);
        break;
      case 'room-close':
        this.handleClose(message as SignedPayload<RoomClosePayload>, now);
        break;
    }
    this.settleUnsettledRooms(now);
    const written = this.writtenIdentity;
    if (written === null) return;
    this.writtenIdentity = null;
    this.trimIdentities(written);
  }

  /**
   * 記錄本機已與指定房間的某個節點建立房間連線，或該節點就是本機身分。被記錄的房主使房間項目與
   * 墓碑成為已佐證，被記錄的成員租約不計入名額；佐證保留到該筆紀錄被移除為止。
   */
  noteCorroborated(roomId: RoomId, peerId: PeerId): void {
    const tombstone = this.tombstones.get(roomId);
    for (const record of this.allRecordsOf(roomId)) {
      if (record.hostPeerId === peerId && !record.corroborated) {
        record.corroborated = true;
        if (record === tombstone)
          this.corroboratedTombstoneEvictionOrder.push({
            roomId,
            tombstone: record as RoomTombstone,
          });
      }
      const lease = record.leases.get(peerId);
      if (lease !== undefined) lease.corroborated = true;
    }
    const mark = this.identities.get(peerId);
    if (mark !== undefined && !mark.corroborated) {
      mark.corroborated = true;
      if (!mark.associated) this.corroboratedIdentityEvictionOrder.push({ peerId, mark });
    }
  }

  /**
   * 到期清理（牆鐘；到期時間 < now＝過期）；回傳轉為墓碑的房號。過期房間的成員租約與過期的成員
   * 租約逐位發出離開事件；超過保留期的墓碑、身分的離開紀錄與沒有關聯的身分時戳紀錄一併移除。到期的
   * 候選移除，選出時間已到的房間選出在位項目，沒有房主紀錄的房間的承認移除。
   */
  sweepExpired(now: number): RoomId[] {
    const expired: RoomId[] = [];
    for (const [roomId, entry] of this.rooms) if (!isLive(entry, now)) expired.push(roomId);
    for (const roomId of expired) this.entryToTombstone(roomId, this.rooms.get(roomId)!, null, now);

    let presenceChanged = false;
    for (const [roomId, entry] of this.rooms)
      for (const [peerId, lease] of entry.leases) {
        if (isLive(lease, now)) continue;
        this.deleteLease(entry, peerId);
        presenceChanged = true;
        this.notifyLeft(roomId, peerId);
      }
    for (const [roomId, tombstone] of this.tombstones) {
      if (tombstone.retainedUntil < now) {
        this.deleteTombstone(roomId);
        continue;
      }
      for (const [peerId, lease] of tombstone.leases)
        if (!isLive(lease, now)) this.deleteLease(tombstone, peerId);
    }
    for (const roomId of [...this.candidates.keys()]) this.settleRoom(roomId, now);
    this.unsettledRooms.clear();
    for (const roomId of this.acks.keys()) if (!this.hasRoomData(roomId)) this.acks.delete(roomId);
    this.flushAssociations();
    for (const [peerId, mark] of this.identities) {
      for (const [roomId, departure] of mark.departures)
        if (now - departure.touchedAt > ROOM_IDENTITY_MARK_RETENTION_MS)
          mark.departures.delete(roomId);
      if (!mark.associated && now - mark.touchedAt > ROOM_IDENTITY_MARK_RETENTION_MS)
        this.deleteIdentity(peerId, mark);
    }
    if (expired.length > 0 || presenceChanged) this.notify();
    return expired;
  }

  /** 去重後、未到期的即時清單（Map 鍵＝房號、天然去重） */
  listActiveRooms(): RoomAnnouncement[] {
    const now = this.now();
    return [...this.rooms.values()]
      .filter((entry) => isLive(entry, now))
      .map((entry) => entry.announcement);
  }

  /** 取得指定房間目前房主最近一次通過驗證的公告；不存在或已到期時回傳空值。 */
  getRoom(roomId: RoomId): RoomAnnouncement | null {
    const entry = this.rooms.get(roomId);
    return entry !== undefined && isLive(entry, this.now()) ? entry.announcement : null;
  }

  /**
   * 指定房間未到期的房主候選：在位項目在前，其後依選出順序列出不在位的公告者。沒有在位項目而有候選時，讀取
   * 大廳清單的函式不列出這間房，這裡列出。
   */
  hostCandidates(roomId: RoomId): RoomHostCandidate[] {
    const now = this.now();
    const room = this.rooms.get(roomId);
    const entry = room !== undefined && isLive(room, now) ? room : undefined;
    return [...(entry === undefined ? [] : [entry]), ...this.orderedCandidates(roomId, now)].map(
      (record) => ({
        hostPeerId: record.hostPeerId,
        hostEpoch: record.hostEpoch,
        lineage: lineageOf(record),
        incumbent: record === entry,
        forkRoot:
          entry === undefined || record === entry
            ? null
            : forkRootOf(lineageOf(entry), lineageOf(record)),
        announcement: record.announcement,
      }),
    );
  }

  /** 本表有這間房未到期的在位項目或候選。 */
  roomKnown(roomId: RoomId): boolean {
    return this.hostCandidates(roomId).length > 0;
  }

  /**
   * 追蹤本機連著的房主世代：他的公告有效而且通過前任判準時就是在位項目，不等候選出時間，也不看其他在位項目。
   * 他離開後的紀錄（租約、關房、移出序號與繼任證明）在追蹤期間保留，不因其他房主的墓碑移除。同一間房再次追蹤
   * 時取代前一位；回傳的函式解除這一次追蹤。
   */
  trackHost(roomId: RoomId, hostPeerId: PeerId, hostEpoch: number): Unsubscribe {
    const now = this.now();
    const line = { host: hostPeerId, epoch: hostEpoch };
    const tracked: TrackedHost = {
      hostPeerId,
      hostEpoch,
      record: this.departedRecords(roomId, now).find((record) => isHostOf(record, line)) ?? null,
    };
    this.releaseTracked(roomId);
    this.tracked.set(roomId, tracked);
    this.settleRoom(roomId, now);
    return () => {
      if (this.tracked.get(roomId) === tracked) this.releaseTracked(roomId);
    };
  }

  /** 移除一間房的追蹤紀錄。 */
  private releaseTracked(roomId: RoomId): void {
    const record = this.tracked.get(roomId)?.record ?? null;
    this.tracked.delete(roomId);
    if (record !== null) this.markRecordDirty(record);
  }

  /** 等待指定房間出現未到期的房主候選，回傳排在最前的候選的公告；逾時時回傳空值。 */
  waitForRoom(
    roomId: RoomId,
    timeoutMs: number,
    timers: RoomDiscoveryWaitTimers = DEFAULT_WAIT_TIMERS,
  ): Promise<RoomAnnouncement | null> {
    const first = (): RoomAnnouncement | null =>
      this.hostCandidates(roomId)[0]?.announcement ?? null;
    const existing = first();
    if (existing !== null) return Promise.resolve(existing);
    return new Promise((resolve) => {
      let settled = false;
      let timer: unknown = undefined;
      let unsubscribe: Unsubscribe = () => undefined;
      const settle = (room: RoomAnnouncement | null): void => {
        if (settled) return;
        settled = true;
        unsubscribe();
        timers.clearTimeout(timer);
        resolve(room);
      };
      const check = (): void => {
        const room = first();
        if (room !== null) settle(room);
      };
      const waiters = this.candidateWaiters.get(roomId) ?? new Set();
      this.candidateWaiters.set(roomId, waiters);
      waiters.add(check);
      unsubscribe = () => {
        waiters.delete(check);
        if (waiters.size === 0 && this.candidateWaiters.get(roomId) === waiters)
          this.candidateWaiters.delete(roomId);
      };
      timer = timers.setTimeout(() => settle(null), Math.max(0, timeoutMs));
      check();
    });
  }

  /** 列出房間公告與寫給目前房主世代的成員租約都未到期的節點識別穩定快照（房主居首）。 */
  peerIds(roomId: RoomId): PeerId[] {
    const room = this.getRoom(roomId);
    if (room === null) return [];
    const now = this.now();
    const members = [...(this.rooms.get(roomId)?.leases ?? [])]
      .filter(([, lease]) => isLive(lease, now))
      .map(([peerId]) => peerId);
    return [room.payload.hostPeerId, ...members];
  }

  /** 僅由已接受公開房間公告推導且保障隱私的 presence。 */
  publicPresenceOf(peerId: PeerId): PublicRoomPresence | null {
    const candidates = this.listActiveRooms()
      .filter(
        (announcement) =>
          announcement.payload.visibility === 'public' &&
          announcement.payload.state !== 'closed' &&
          this.peerIds(announcement.payload.roomId).includes(peerId),
      )
      .sort(
        (left, right) =>
          right.timestamp - left.timestamp ||
          left.payload.roomId.localeCompare(right.payload.roomId),
      );
    const announcement = candidates[0];
    if (announcement === undefined) return null;
    return {
      state: announcement.payload.state === 'waiting' ? 'public-room' : 'racing',
      roomId: announcement.payload.roomId,
      trackId: announcement.payload.trackId,
    };
  }

  /** 指定房間目前被接受且未到期的房主公告摘要；不存在或已到期時回傳空值。 */
  hostSummary(roomId: RoomId): RoomHostSummary | null {
    const entry = this.rooms.get(roomId);
    if (entry === undefined || !isLive(entry, this.now())) return null;
    return {
      hostPeerId: entry.hostPeerId,
      hostEpoch: entry.hostEpoch,
      announcedAt: entry.announcement.timestamp,
      receivedAt: entry.receivedAt,
      predecessor: predecessorOf(entry),
      ancestors: (entry.succession?.generations ?? [])
        .map((generation) => ({
          peerId: generation.predecessor,
          hostEpoch: generation.predecessorEpoch,
        }))
        .reverse(),
    };
  }

  /**
   * 指定房主世代在本表的在位項目、墓碑、追蹤紀錄或候選所記載的繼任證明（含系譜）；本表沒有該房主世代的
   * 紀錄，或紀錄沒有繼任證明時回傳空值。
   */
  hostSuccession(
    roomId: RoomId,
    hostPeerId: PeerId,
    hostEpoch: number,
  ): RoomSuccessionClaim | null {
    return (
      this.hostRecordFor(roomId, hostPeerId, hostEpoch, this.now())?.record.succession?.claim ??
      null
    );
  }

  /** 指定房間目前被接受且未到期的房主公告附帶的繼任名冊；沒有附帶或已到期時回傳空值。 */
  hostRoster(roomId: RoomId): SignedPayload<RoomSuccessionRosterPayload> | null {
    const entry = this.rooms.get(roomId);
    if (entry === undefined || !isLive(entry, this.now())) return null;
    const roster = entry.announcement.payload.roster;
    return roster === undefined ? null : verifyEmbeddedSigned(roster);
  }

  /**
   * 寫給指定房主世代、未到期的成員租約身分；該房主世代在本表沒有在位項目、墓碑、追蹤紀錄與
   * 候選時回傳空值。
   */
  liveLeaseHolders(roomId: RoomId, hostPeerId: PeerId, hostEpoch: number): PeerId[] | null {
    const now = this.now();
    const target = this.hostRecordFor(roomId, hostPeerId, hostEpoch, now);
    if (target === null) return null;
    return [...target.record.leases]
      .filter(([, lease]) => isLive(lease, now))
      .map(([peerId]) => peerId);
  }

  /**
   * 指定房主世代在本表未到期的在位項目或候選所收下的簽章公告，以及指定成員寫給該房主世代、未到期的簽章
   * 成員租約（依指定順序，沒有租約的成員略過）；兩者都沒有或已到期時回傳空值。
   */
  hostRecords(
    roomId: RoomId,
    hostPeerId: PeerId,
    hostEpoch: number,
    members: readonly PeerId[],
  ): RoomHostRecords | null {
    const now = this.now();
    const incumbent = this.rooms.get(roomId);
    const entry =
      incumbent !== undefined && isHostOf(incumbent, { host: hostPeerId, epoch: hostEpoch })
        ? incumbent
        : this.candidateOf(roomId, hostPeerId, hostEpoch);
    if (entry === undefined || !isLive(entry, now)) return null;
    const leases = members.flatMap((peerId) => {
      const lease = entry.leases.get(peerId);
      return lease !== undefined && isLive(lease, now) ? [lease.signed] : [];
    });
    return { announcement: entry.announcement, leases };
  }

  /**
   * 保留期內的墓碑或追蹤紀錄記載指定房主世代時，該房主本人在這個世代簽署、本表收下的時戳最大的一則關房；
   * 沒有該房主世代的離開紀錄或沒有收下關房時回傳空值。
   */
  hostClose(
    roomId: RoomId,
    hostPeerId: PeerId,
    hostEpoch: number,
  ): SignedPayload<RoomClosePayload> | null {
    const line = { host: hostPeerId, epoch: hostEpoch };
    return (
      this.departedRecords(roomId, this.now()).find((record) => isHostOf(record, line))?.close ??
      null
    );
  }

  /**
   * 指定房主世代的公告收件紀錄（在位項目、墓碑、追蹤紀錄或候選，已到期的項目也算）；本表沒有該房主世代的
   * 紀錄時回傳空值。回傳複本。
   */
  announceReceipt(
    roomId: RoomId,
    hostPeerId: PeerId,
    hostEpoch: number,
  ): Readonly<RoomAnnounceReceipt> | null {
    const target = this.hostRecordFor(roomId, hostPeerId, hostEpoch, this.now());
    return target === null ? null : { ...target.record.announceReceipt };
  }

  /** 本表收到指定身分簽署的公告與成員租約中時戳最大的一筆；沒有紀錄時回傳空值。 */
  latestRecordOf(peerId: PeerId): { readonly roomId: RoomId; readonly timestamp: number } | null {
    return this.identities.get(peerId)?.latest ?? null;
  }

  /**
   * 訂閱成員租約出現的節點（表內沒有該成員寫給目前房主世代的租約、租約已過期，或入房嘗試識別
   * 改變；以及房主紀錄成為在位項目時已有的未到期租約），並回傳解除監聽函式。
   */
  onPeerJoined(roomId: RoomId, handler: (peer: PeerId) => void): Unsubscribe {
    const listeners = this.joinedListeners.get(roomId) ?? new Set();
    listeners.add(handler);
    this.joinedListeners.set(roomId, listeners);
    return () => listeners.delete(handler);
  }

  /** 訂閱在位項目的成員租約被移除（離開、過期、關房、換房主、被取代）的節點，並回傳解除監聽函式。 */
  onPeerLeft(roomId: RoomId, handler: (peer: PeerId) => void): Unsubscribe {
    const listeners = this.leftListeners.get(roomId) ?? new Set();
    listeners.add(handler);
    this.leftListeners.set(roomId, listeners);
    return () => listeners.delete(handler);
  }

  /** 訂閱房間公告表快照變更，並立即提供目前可見房間。 */
  subscribeRooms(handler: (rooms: readonly RoomAnnouncement[]) => void): Unsubscribe {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  /**
   * 公告：收到時已過到期時間的公告不處理。歸屬、附帶名冊（簽署者與名冊上的房主都是公告的房主，房號、房主
   * 世代與公告相同，移出序號等於公告所載，簽章有效；任一項不符時整則公告拒收）、附帶的房主承認
   * （announcedAcksValid；任一份不符時整則公告拒收）與身分唯一性之後，交給 placeAnnounce 判斷。公告列為在位
   * 項目或候選時，附帶的承認交給 noteAnnouncedAcks。
   */
  private handleAnnounce(announcement: RoomAnnouncement, now: number): void {
    const { payload } = announcement;
    const host = payload.hostPeerId;
    const roomId = payload.roomId;
    if (announcement.signer !== host) return;
    if (!isLive({ expiresAt: expiryOf(announcement, now) }, now)) return;
    const roster = payload.roster;
    if (
      roster !== undefined &&
      (roster.signer !== host ||
        roster.payload.hostPeerId !== host ||
        roster.payload.roomId !== roomId ||
        roster.payload.hostEpoch !== payload.hostEpoch ||
        roster.payload.hostBasis !== announcedBasis(payload) ||
        roster.payload.exclusionSeq !== payload.exclusionSeq ||
        verifyEmbeddedSigned(roster) === null)
    )
      return;
    if (!announcedAcksValid(announcement)) return;
    if (!this.claimIdentity(host, roomId, announcement.timestamp, now)) return;
    this.placeAnnounce(announcement, now);
    if (this.recordOfAnnouncement(announcement) === undefined) return;
    this.noteAnnouncedAcks(announcement);
  }

  /** 以這則公告為最新公告的在位項目或候選。 */
  private recordOfAnnouncement(announcement: RoomAnnouncement): RoomEntry | undefined {
    const roomId = announcement.payload.roomId;
    const entry = this.rooms.get(roomId);
    return entry?.announcement === announcement
      ? entry
      : [...(this.candidates.get(roomId)?.byKey.values() ?? [])].find(
          (candidate) => candidate.announcement === announcement,
        );
  }

  /**
   * 一則歸屬與身分唯一性已檢查的公告，依序判斷：
   * 1. 在位項目本人、同一世代：刷新，時戳倒退時忽略；出自他另一次接任（instanceOf）時改記這一次的系譜與移出序號。
   * 2. 本機追蹤的房主世代：通過前任判準時成為在位項目，有效的在位項目轉為候選（adoptTracked）。
   * 3. 有有效的在位項目：公告的系譜在「以在位者為前任」的那一代附前任關房、而且通過前任判準時取代在位項目；
   *    其餘與在位者的房主線有分岔起點（forkRootOf）的公告存為候選，無關的公告忽略。
   * 4. 沒有有效的在位項目：見 placeWithoutIncumbent。
   * 系譜結構與簽章不符，以及繼任名冊舊於表內前任紀錄（outdated）的公告在 2 至 4 都不收。
   */
  private placeAnnounce(announcement: RoomAnnouncement, now: number): void {
    const { hostPeerId: host, hostEpoch, roomId } = announcement.payload;
    const current = this.rooms.get(roomId);
    if (current?.hostPeerId === host && current.hostEpoch === hostEpoch) {
      if (announcement.timestamp < current.announcement.timestamp) return;
      if (!this.keepsInstance(announcement, current, now)) return;
      current.announcement = announcement;
      current.expiresAt = expiryOf(announcement, now);
      current.receivedAt = now;
      current.announceReceipt.receivedAt = now;
      current.lastHostAnnounceAt = announcement.timestamp;
      current.exclusionSeq = Math.max(current.exclusionSeq, announcement.payload.exclusionSeq);
      this.indexEntry(roomId, current);
      this.notify();
      return;
    }
    if (current !== undefined && !isLive(current, now)) {
      this.entryToTombstone(roomId, current, null, now);
      this.notify();
    }
    this.pruneCandidates(roomId, now);
    const generations = proofOf(announcement);
    if (generations === null) return;
    const line: HostLineage = { host, epoch: hostEpoch, generations };
    if (this.outdated(roomId, line, now)) return;
    if (!this.returnsLater(roomId, line, announcement.timestamp, now)) return;
    const tracked = this.tracked.get(roomId);
    if (tracked?.hostPeerId === host && tracked.hostEpoch === hostEpoch) {
      const record = this.recordFrom(announcement, line, now);
      if (
        this.admitted(roomId, line, now, true) &&
        proofSigned(announcement) &&
        this.adoptIncumbent(roomId, record, now)
      )
        return;
    }
    const entry = this.rooms.get(roomId);
    if (entry === undefined) {
      this.placeWithoutIncumbent(announcement, line, now);
      return;
    }
    const known = lineageOf(entry);
    const next = ancestorIndex(known, generations);
    if (
      next >= 0 &&
      generations[next]!.close !== undefined &&
      this.admitted(roomId, line, now, true)
    ) {
      if (proofSigned(announcement))
        this.adoptIncumbent(roomId, this.recordFrom(announcement, line, now), now);
      return;
    }
    const root = forkRootOf(known, line);
    if (root === null || !proofSigned(announcement)) return;
    this.holdCandidate(roomId, root, this.recordFrom(announcement, line, now), now);
  }

  /**
   * 在位項目本人、同一世代的公告可以刷新 current。出自同一次接任時沿用 current 的系譜；出自另一次接任時須通過系譜
   * 結構與簽章檢查，而且繼任名冊不舊於表內前任紀錄，current 改記這一次的系譜與移出序號，候選重新分格。
   */
  private keepsInstance(announcement: RoomAnnouncement, current: RoomEntry, now: number): boolean {
    const { payload } = announcement;
    const { hostPeerId: host, hostEpoch: epoch, roomId, succession, exclusionSeq } = payload;
    const known = instanceOf(lineageOf(current));
    if (succession === undefined || announcedBasis(payload) === known.basis) return true;
    const generations = proofOf(announcement);
    if (generations === null || !proofSigned(announcement)) return false;
    if (this.outdated(roomId, { host, epoch, generations }, now)) return false;
    current.succession = successionRecord(
      succession,
      this.datedGenerations(roomId, generations, now),
    );
    current.exclusionSeq = exclusionSeq;
    this.regroupCandidates(roomId, now);
    return true;
  }

  /**
   * 沒有有效的在位項目時的公告。離開者取保留中的墓碑，沒有墓碑時取本機追蹤的房主離開後另存的紀錄：
   * - 沒有離開者的紀錄：沒有繼任證明而這間房沒有候選的公告成為在位項目，其餘存為候選。
   * - 離開者讓位時指定的房主世代、離開者本人（時戳晚於他最後已知的簽署時戳）：成為在位項目。
   * - 離開者系譜上的祖先：存為候選。
   * - 其餘附證明的公告：與離開者的房主線沒有分岔起點，或表內紀錄是其系譜上的前任而不符前任判準時不收；離開者
   *   在其系譜上時成為在位項目，其餘存為候選。沒有證明的公告不收。
   */
  private placeWithoutIncumbent(
    announcement: RoomAnnouncement,
    line: HostLineage,
    now: number,
  ): void {
    const { payload } = announcement;
    const roomId = payload.roomId;
    const leaver = this.leaverOf(roomId, now);
    const record = (): RoomEntry => this.recordFrom(announcement, line, now);
    if (leaver === undefined) {
      if (payload.succession === undefined && !this.candidates.has(roomId))
        this.adoptIncumbent(roomId, record(), now);
      else if (proofSigned(announcement)) this.holdCandidate(roomId, line.host, record(), now);
      return;
    }
    const known = lineageOf(leaver);
    if (isHostOf(leaver.close?.payload.yieldedTo, line) || isHostOf(leaver, line)) {
      if (proofSigned(announcement)) this.adoptIncumbent(roomId, record(), now);
      return;
    }
    if (ancestorIndex(line, known.generations) < 0) {
      if (payload.succession === undefined || forkRootOf(known, line) === null) return;
      if (!this.admitted(roomId, line, now, false)) return;
    }
    if (!proofSigned(announcement)) return;
    if (ancestorIndex(known, line.generations) >= 0) this.adoptIncumbent(roomId, record(), now);
    else this.holdCandidate(roomId, line.host, record(), now);
  }

  /**
   * 公告時戳晚於本表對這位房主世代最後已知的簽署時戳：保留中的紀錄是他本人時取該紀錄的最後時戳；他是表內
   * 紀錄系譜上的祖先時取那一代的最後時戳。
   */
  private returnsLater(roomId: RoomId, line: HostLineage, timestamp: number, now: number): boolean {
    for (const record of this.departedRecords(roomId, now))
      if (isHostOf(record, line) && timestamp <= record.lastHostTimestamp) return false;
    for (const record of this.recordsOf(roomId, now)) {
      const generations = lineageOf(record).generations;
      const index = ancestorIndex(line, generations);
      if (index >= 0 && timestamp <= generations[index]!.lastTimestamp) return false;
    }
    return true;
  }

  /**
   * 前任判準：表內的在位項目、墓碑與追蹤紀錄中，是這條房主線系譜上某一代前任的每一筆都容許這一代的繼任者接手
   * （predecessorAdmits）。strict 為 true 時，有效的在位項目是前任時這一代須附前任關房。
   */
  private admitted(roomId: RoomId, line: HostLineage, now: number, strict: boolean): boolean {
    const entry = this.rooms.get(roomId);
    return this.recordsOf(roomId, now).every((record) => {
      const index = ancestorIndex(lineageOf(record), line.generations);
      return (
        index < 0 ||
        this.predecessorAdmits(record, line.generations[index]!, strict && record === entry, now)
      );
    });
  }

  /** 這條房主線系譜上某一代的名冊移出序號小於表內該前任本人的紀錄：前任在簽署這份名冊之後移出過參賽者。 */
  private outdated(roomId: RoomId, line: HostLineage, now: number): boolean {
    return this.recordsOf(roomId, now).some((record) => {
      const generation = line.generations[ancestorIndex(lineageOf(record), line.generations)];
      return generation !== undefined && generation.exclusionSeq < record.exclusionSeq;
    });
  }

  /** 這間房的墓碑，以及本機追蹤的房主離開後另存的紀錄（與墓碑相同時只列一次）。 */
  private departedRecords(roomId: RoomId, now: number): RoomTombstone[] {
    const tombstone = this.liveTombstone(roomId, now);
    const tracked = this.tracked.get(roomId)?.record ?? null;
    return [
      ...(tombstone === undefined ? [] : [tombstone]),
      ...(tracked === null || tracked === tombstone ? [] : [tracked]),
    ];
  }

  /** 最近離開的房主紀錄：墓碑，沒有墓碑時為本機追蹤的房主離開後另存的紀錄。 */
  private leaverOf(roomId: RoomId, now: number): RoomTombstone | undefined {
    return this.departedRecords(roomId, now)[0];
  }

  /** 這間房的在位項目、墓碑與追蹤紀錄。 */
  private recordsOf(roomId: RoomId, now: number): HostRecord[] {
    const entry = this.rooms.get(roomId);
    return [...(entry === undefined ? [] : [entry]), ...this.departedRecords(roomId, now)];
  }

  /**
   * 由公告建立房主紀錄。同一房主世代的候選或離開紀錄的租約、收件紀錄與佐證沿用；系譜各代前任的最後時戳見
   * datedGenerations；移出序號取公告，以及同一次接任的沿用紀錄與表內系譜上他簽署的名冊所載的最大值。
   */
  private recordFrom(announcement: RoomAnnouncement, line: HostLineage, now: number): RoomEntry {
    const { payload } = announcement;
    const roomId = payload.roomId;
    const records = this.recordsOf(roomId, now);
    const previous =
      this.candidateOf(roomId, line.host, line.epoch) ??
      this.departedRecords(roomId, now).find((record) => isHostOf(record, line));
    const known = records.flatMap((record) => lineageOf(record).generations);
    const own = instanceOf(line);
    const succession =
      payload.succession === undefined
        ? (previous?.succession ?? null)
        : successionRecord(
            payload.succession,
            this.datedGenerations(roomId, line.generations, now),
          );
    return {
      announcement,
      expiresAt: expiryOf(announcement, now),
      receivedAt: now,
      seq: 0,
      hostPeerId: line.host,
      hostEpoch: line.epoch,
      exclusionSeq: Math.max(
        payload.exclusionSeq,
        previous !== undefined && sameInstance(instanceOf(lineageOf(previous)), own)
          ? previous.exclusionSeq
          : 0,
        ...known
          .filter((generation) => sameInstance(predecessorInstanceOf(generation), own))
          .map((generation) => generation.exclusionSeq),
      ),
      lastHostAnnounceAt: announcement.timestamp,
      announceReceipt: {
        receivedAt: now,
        viaGossip: previous?.announceReceipt.viaGossip ?? false,
        viaSignaling: previous?.announceReceipt.viaSignaling ?? false,
      },
      leases: previous?.leases ?? new Map<PeerId, LeaseRecord>(),
      succession,
      corroborated: previous?.corroborated ?? false,
    };
  }

  /**
   * 系譜各代，前任的最後已知簽署時戳取附帶關房、該前任本人離開後的紀錄，以及表內其他系譜上同一代所記的最大值。
   * 前任本人是有效的在位項目時，他的公告不列入：他沒有離開。
   */
  private datedGenerations(
    roomId: RoomId,
    generations: readonly LineageGeneration[],
    now: number,
  ): LineageGeneration[] {
    const known = this.recordsOf(roomId, now).flatMap((record) => lineageOf(record).generations);
    const departed = this.departedRecords(roomId, now);
    return generations.map((generation) => {
      const { predecessor: host, predecessorEpoch: epoch } = generation;
      return {
        ...generation,
        lastTimestamp: Math.max(
          generation.lastTimestamp,
          ...departed
            .filter((record) => isHostOf(record, { host, epoch }))
            .map((record) => record.lastHostTimestamp),
          ...known
            .filter((other) => other.predecessor === host && other.predecessorEpoch === epoch)
            .map((other) => other.lastTimestamp),
        ),
      };
    });
  }

  /** 指定房主世代的候選。 */
  private candidateOf(roomId: RoomId, host: PeerId, epoch: number): RoomEntry | undefined {
    return [...(this.candidates.get(roomId)?.byKey.values() ?? [])].find(
      (candidate) => candidate.hostPeerId === host && candidate.hostEpoch === epoch,
    );
  }

  /**
   * 存為候選。同一身分只留一份，取代他較早的候選。格子已有其他身分的有效候選時，這份公告勝過他（outranks）才
   * 替換。這間房沒有在位項目而第一次有候選時起算選出時間。
   */
  private holdCandidate(roomId: RoomId, key: string, record: RoomEntry, now: number): void {
    this.pruneCandidates(roomId, now);
    const room = this.candidates.get(roomId) ?? {
      settleAt: this.leaverOf(roomId, now)?.settleAt ?? now + ROOM_REANNOUNCE_INTERVAL_MS,
      byKey: new Map<string, RoomEntry>(),
    };
    const occupant = room.byKey.get(key);
    if (occupant !== undefined && occupant.hostPeerId !== record.hostPeerId) {
      if (!this.outranks(roomId, record, occupant)) return;
      this.dropCandidate(roomId, occupant);
    }
    for (const own of [...room.byKey.values()])
      if (own.hostPeerId === record.hostPeerId) this.dropCandidate(roomId, own);
    this.candidates.set(roomId, room);
    room.byKey.set(key, record);
    this.markRecordDirty(record);
    this.trimCandidates(roomId, room);
    this.armCandidateTimer(roomId);
  }

  /** 依合併的判定（mergeOutcome）record 勝過 occupant；承認取承認表與兩份公告附帶的。 */
  private outranks(roomId: RoomId, record: RoomEntry, occupant: RoomEntry): boolean {
    const acks = [
      ...this.hostAcks(roomId),
      ...(record.announcement.payload.acks ?? []),
      ...(occupant.announcement.payload.acks ?? []),
    ];
    return mergeOutcome(sideOf(record), sideOf(occupant), acks) === 'a';
  }

  /**
   * 候選的份數上限：一間房 `ROOM_CANDIDATES_MAX` 份，全部房間合計等於房間項目總數上限。超過時捨棄這間房、
   * 全部房間中簽署時戳最舊的一份（相同時身分字串較大者）；合計超過時不捨棄本機開啟中的房間的候選。
   */
  private trimCandidates(roomId: RoomId, room: CandidateRoom): void {
    if (room.byKey.size > ROOM_CANDIDATES_MAX)
      this.dropCandidate(roomId, [...room.byKey.values()].sort(newerCandidate).at(-1)!);
    let total = 0;
    for (const { byKey } of this.candidates.values()) total += byKey.size;
    if (total <= this.roomsMax) return;
    let oldest: { readonly roomId: RoomId; readonly record: RoomEntry } | null = null;
    for (const [other, { byKey }] of this.candidates) {
      if (this.pendingLeaseRooms.has(other)) continue;
      for (const record of byKey.values())
        if (oldest === null || newerCandidate(oldest.record, record) < 0)
          oldest = { roomId: other, record };
    }
    if (oldest !== null) this.dropCandidate(oldest.roomId, oldest.record);
  }

  /** 移除一份候選。 */
  private dropCandidate(roomId: RoomId, record: RoomEntry): void {
    const room = this.candidates.get(roomId);
    if (room === undefined) return;
    for (const [key, candidate] of room.byKey) if (candidate === record) room.byKey.delete(key);
    this.markRecordDirty(record);
    if (room.byKey.size === 0) this.candidates.delete(roomId);
  }

  /** 移除一間房到期的候選，以及繼任名冊舊於表內前任紀錄的候選。 */
  private pruneCandidates(roomId: RoomId, now: number): void {
    for (const candidate of [...(this.candidates.get(roomId)?.byKey.values() ?? [])])
      if (!isLive(candidate, now) || this.outdated(roomId, lineageOf(candidate), now))
        this.dropCandidate(roomId, candidate);
  }

  /** 這間房未到期的候選，依選出順序（settlementOrder）。 */
  private orderedCandidates(roomId: RoomId, now: number): RoomEntry[] {
    return settlementOrder(
      [...(this.candidates.get(roomId)?.byKey.values() ?? [])].filter((candidate) =>
        isLive(candidate, now),
      ),
      this.hostAcks(roomId),
    );
  }

  /**
   * 重新分格：有在位項目時以在位者為準依分岔起點分格，同一格保留選出順序在前的一份，無關的候選捨棄；沒有
   * 在位項目時依公告者身分分格。
   */
  private regroupCandidates(roomId: RoomId, now: number): void {
    const room = this.candidates.get(roomId);
    if (room === undefined) return;
    const entry = this.rooms.get(roomId);
    const ordered = this.orderedCandidates(roomId, now);
    for (const candidate of room.byKey.values()) this.markRecordDirty(candidate);
    room.byKey.clear();
    for (const candidate of ordered) {
      const key =
        entry === undefined
          ? candidate.hostPeerId
          : isHostOf(entry, lineageOf(candidate))
            ? null
            : forkRootOf(lineageOf(entry), lineageOf(candidate));
      if (key !== null && !room.byKey.has(key)) room.byKey.set(key, candidate);
    }
    if (room.byKey.size === 0) this.candidates.delete(roomId);
    this.armCandidateTimer(roomId);
  }

  /**
   * 選出在位項目。本機追蹤的房主世代在候選中而且通過前任判準時成為在位項目，不看有沒有有效的在位項目。其餘
   * 只在沒有有效的在位項目時進行：選出時間之前只考慮離開者讓位時指定的房主世代與系譜上有離開者的候選，到時
   * 考慮全部候選；依 settlementOrder 的順序，第一位通過前任判準者成為在位項目。
   */
  private settleCandidates(roomId: RoomId, now: number): void {
    this.pruneCandidates(roomId, now);
    const tracked = this.tracked.get(roomId);
    const own =
      tracked === undefined
        ? undefined
        : this.candidateOf(roomId, tracked.hostPeerId, tracked.hostEpoch);
    if (
      own !== undefined &&
      this.admitted(roomId, lineageOf(own), now, true) &&
      this.adoptIncumbent(roomId, own, now)
    )
      return;
    const room = this.candidates.get(roomId);
    if (room === undefined || this.rooms.has(roomId)) return;
    const leaver = this.leaverOf(roomId, now);
    const yieldedTo = leaver?.close?.payload.yieldedTo;
    const continues = (candidate: RoomEntry): boolean =>
      leaver !== undefined &&
      (isHostOf(yieldedTo, lineageOf(candidate)) ||
        ancestorIndex(lineageOf(leaver), lineageOf(candidate).generations) >= 0);
    for (const candidate of this.orderedCandidates(roomId, now)) {
      if (now < room.settleAt && !continues(candidate)) continue;
      if (
        this.admitted(roomId, lineageOf(candidate), now, false) &&
        this.adoptIncumbent(roomId, candidate, now)
      )
        return;
    }
  }

  /**
   * 紀錄成為在位項目。系譜上記載的每一位前任的紀錄的移出序號取它與該代名冊、附帶關房所載三者的最大值，離開
   * 紀錄的最後時戳取它與附帶關房的較大者；系譜各代的最後時戳依 datedGenerations 更新。目前的在位項目是這條
   * 系譜上的前任時轉為墓碑，其餘轉為候選。未到期的租約發出加入事件，已到期者捨棄。候選以新的在位者重新分格。
   * 房間名額已滿時不處理，回傳 false。
   */
  private adoptIncumbent(roomId: RoomId, record: RoomEntry, now: number): boolean {
    if (!this.reserveRoomSlot(roomId, now)) return false;
    const { generations } = lineageOf(record);
    const generationAfter = (other: HostRecord): LineageGeneration | undefined =>
      generations[ancestorIndex(lineageOf(other), generations)];
    for (const other of this.recordsOf(roomId, now)) {
      const generation = generationAfter(other);
      if (generation === undefined) continue;
      other.exclusionSeq = Math.max(
        other.exclusionSeq,
        generation.exclusionSeq,
        generation.close?.payload.exclusionSeq ?? 0,
      );
    }
    for (const departed of this.departedRecords(roomId, now))
      departed.lastHostTimestamp = Math.max(
        departed.lastHostTimestamp,
        generationAfter(departed)?.close?.timestamp ?? Number.NEGATIVE_INFINITY,
      );
    this.dropCandidate(roomId, record);
    const entry = this.rooms.get(roomId);
    const next = entry === undefined ? undefined : generationAfter(entry);
    if (entry !== undefined && next !== undefined)
      this.entryToTombstone(roomId, entry, next.close?.timestamp ?? null, now);
    else if (entry !== undefined) {
      this.rooms.delete(roomId);
      for (const peerId of entry.leases.keys()) this.notifyLeft(roomId, peerId);
      const room = this.candidates.get(roomId) ?? { settleAt: now, byKey: new Map() };
      room.byKey.set(entry.hostPeerId, entry);
      this.candidates.set(roomId, room);
    }
    if (record.succession !== null)
      record.succession = successionRecord(
        record.succession.claim,
        this.datedGenerations(roomId, record.succession.generations, now),
      );
    if (this.tombstones.get(roomId)?.leases === record.leases) this.deleteTombstone(roomId);
    const tracked = this.tracked.get(roomId);
    if (tracked?.record?.leases === record.leases) tracked.record = null;
    for (const [peerId, lease] of record.leases)
      if (!isLive(lease, now)) this.deleteLease(record, peerId);
    this.putEntry(roomId, record);
    this.regroupCandidates(roomId, now);
    for (const peerId of record.leases.keys()) this.notifyJoined(roomId, peerId);
    this.notify();
    return true;
  }

  /** 選出一間房的在位項目，並套用暫存的成員租約、通知等候候選的呼叫端。 */
  private settleRoom(roomId: RoomId, now: number): void {
    const entry = this.rooms.get(roomId);
    if (entry !== undefined && !isLive(entry, now) && this.candidates.has(roomId)) {
      this.entryToTombstone(roomId, entry, null, now);
      this.notify();
    }
    this.unsettledRooms.delete(roomId);
    this.settleCandidates(roomId, now);
    this.applyPendingLeases(roomId, now);
    for (const check of [...(this.candidateWaiters.get(roomId) ?? [])]) check();
  }

  /** 選出在位項目剛離開的房間的在位項目。 */
  private settleUnsettledRooms(now: number): void {
    for (const roomId of [...this.unsettledRooms]) this.settleRoom(roomId, now);
  }

  /** 有候選的房間下一次要處理的時間：在位項目到期之後，或選出時間；沒有候選、選出時間已過時為 null。 */
  private candidateDueAt(roomId: RoomId, now: number): number | null {
    const room = this.candidates.get(roomId);
    if (room === undefined) return null;
    const entry = this.rooms.get(roomId);
    if (entry !== undefined) return entry.expiresAt + 1;
    return room.settleAt > now ? room.settleAt : null;
  }

  /** 計時器沒有設定，或晚於這間房下一次要處理的時間時，改設為這間房的時間。 */
  private armCandidateTimer(roomId: RoomId): void {
    const dueAt = this.candidateDueAt(roomId, this.now());
    if (dueAt === null || this.stopped) return;
    if (this.candidateTimer !== null) {
      if (this.candidateTimer.dueAt <= dueAt) return;
      this.candidateTimers.clearTimeout(this.candidateTimer.handle);
    }
    const handle = this.candidateTimers.setTimeout(
      () => {
        this.candidateTimer = null;
        const now = this.now();
        for (const due of [...this.candidates.keys()]) this.settleRoom(due, now);
        for (const due of this.candidates.keys()) this.armCandidateTimer(due);
      },
      Math.max(0, dueAt - this.now()),
    );
    this.candidateTimer = { handle, dueAt };
  }

  /** 本機手上這間房、簽章已驗證的房主承認。 */
  hostAcks(roomId: RoomId): readonly SignedPayload<RoomHostAckPayload>[] {
    return this.acks.get(roomId)?.list() ?? [];
  }

  /**
   * 寫入由房間連線取得、簽章已驗證的房主承認：簽署者是否在名冊上不影響寫入，上限與捨棄順序見 HostAckStore。
   * 表內沒有這間房的任何房主紀錄時不寫入。
   */
  noteHostAcks(roomId: RoomId, acks: readonly SignedPayload<RoomHostAckPayload>[]): void {
    this.storeAcks(roomId, acks, true);
  }

  /**
   * 寫入公告附帶的承認：對象的世代大於 0（合併判定只用到這些），而且簽署者在本表認定的房主線名冊上，或是表內任一
   * 房主紀錄那條線上的房主。
   */
  private noteAnnouncedAcks({ payload: { roomId, acks = [] } }: RoomAnnouncement): void {
    const { signers } = this.ackScopeOf(roomId);
    const candidates = [...(this.candidates.get(roomId)?.byKey.values() ?? [])];
    const claimants = new Set(
      candidates
        .map(lineageOf)
        .flatMap(({ host, generations }) => [
          host,
          ...generations.map(({ predecessor }) => predecessor),
        ]),
    );
    this.storeAcks(
      roomId,
      acks
        .filter(
          ({ signer, payload }) =>
            payload.hostEpoch > 0 && (signers.has(signer) || claimants.has(signer)),
        )
        .flatMap((ack) => verifyEmbeddedHostAck(ack) ?? []),
      false,
    );
  }

  /** 寫入這間房的承認；fromRoom 表示由房間連線取得。 */
  private storeAcks(
    roomId: RoomId,
    acks: readonly SignedPayload<RoomHostAckPayload>[],
    fromRoom: boolean,
  ): void {
    if (acks.length === 0 || !this.hasRoomData(roomId)) return;
    const store = this.acks.get(roomId) ?? new HostAckStore();
    this.acks.set(roomId, store);
    const scope = this.ackScopeOf(roomId);
    for (const ack of acks) if (ack.payload.roomId === roomId) store.add(ack, scope, fromRoom);
  }

  /**
   * 本表認定的房主線與其名冊成員：在位項目（含公告附帶的名冊）、墓碑與追蹤紀錄；沒有在位項目時加上全部候選。
   */
  private ackScopeOf(roomId: RoomId): HostAckScope {
    const entry = this.rooms.get(roomId);
    const known: HostRecord[] = this.recordsOf(roomId, this.now());
    if (entry === undefined) known.push(...(this.candidates.get(roomId)?.byKey.values() ?? []));
    return hostAckScope(
      known.map(lineageOf),
      entry?.announcement.payload.roster?.payload.members ?? [],
    );
  }

  /** 表內有這間房的在位項目、候選、墓碑或追蹤紀錄。 */
  private hasRoomData(roomId: RoomId): boolean {
    return (
      this.rooms.has(roomId) ||
      this.candidates.has(roomId) ||
      this.tombstones.has(roomId) ||
      this.tracked.has(roomId)
    );
  }

  /**
   * 前任判準：本表記載系譜上某一代前任本人的紀錄 record，是否容許這一代 generation 的繼任者接手——
   * 名冊移出序號不小於紀錄所載；附帶關房的時戳不早於紀錄最後一則公告；紀錄是未到期的在位項目或候選
   * （liveEntry）時須附帶關房；名冊上排在這一代繼任者前面的成員都沒有寫給紀錄的未到期租約（本表
   * 擁有者本人的租約不列入）。
   */
  private predecessorAdmits(
    record: HostRecord,
    generation: LineageGeneration,
    liveEntry: boolean,
    now: number,
  ): boolean {
    const close = generation.close;
    if (generation.exclusionSeq < record.exclusionSeq) return false;
    if (close !== undefined && close.timestamp < record.lastHostAnnounceAt) return false;
    if (liveEntry && close === undefined) return false;
    for (let rank = 1; rank < generation.rank; rank++) {
      const earlier = successorAt(generation.members, generation.predecessor, rank)!;
      if (earlier === this.localPeerId) continue;
      const lease = record.leases.get(earlier);
      if (lease !== undefined && isLive(lease, now)) return false;
    }
    return true;
  }

  /**
   * 成員租約：先套用跨房的身分唯一性，再套用房內名額。寫給墓碑、追蹤紀錄與候選世代的租約保存在
   * 該筆紀錄內，不發出事件。
   */
  private handlePresence(message: SignedPayload<RoomPresencePayload>, now: number): void {
    const { payload } = message;
    if (message.signer !== payload.peerId || payload.peerId === payload.hostPeerId) return;
    if (!this.claimIdentity(payload.peerId, payload.roomId, message.timestamp, now)) return;
    const target = this.hostRecordFor(payload.roomId, payload.hostPeerId, payload.hostEpoch, now);
    if (target === null) {
      this.holdPendingLease(message, now);
      return;
    }
    const { record, active } = target;
    const existing = record.leases.get(payload.peerId);
    if (existing !== undefined && message.timestamp < existing.signed.timestamp) return;
    const live = existing !== undefined && isLive(existing, now) ? existing : null;
    const corroborated = existing?.corroborated ?? false;
    if (live === null && !corroborated)
      this.reserveLeaseSlot(payload.roomId, record, active, payload.peerId, now);
    const joined =
      active &&
      (live === null || live.signed.payload.admissionAttempt !== payload.admissionAttempt);
    record.leases.set(payload.peerId, {
      signed: message,
      admittedAt: live?.admittedAt ?? now,
      expiresAt: expiryOf(message, now),
      corroborated,
    });
    this.associationDirty.add(payload.peerId);
    if (joined) this.notifyJoined(payload.roomId, payload.peerId);
  }

  /**
   * 本機開啟這間房期間，暫存寫給本表還沒有紀錄的房主世代的成員租約；回傳的函式結束這一次開啟，最後一次
   * 開啟結束時捨棄這間房的暫存。
   */
  openPendingLeases(roomId: RoomId): Unsubscribe {
    this.pendingLeaseRooms.set(roomId, (this.pendingLeaseRooms.get(roomId) ?? 0) + 1);
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      const count = (this.pendingLeaseRooms.get(roomId) ?? 1) - 1;
      if (count > 0) {
        this.pendingLeaseRooms.set(roomId, count);
        return;
      }
      this.pendingLeaseRooms.delete(roomId);
      this.pendingLeases.delete(roomId);
    };
  }

  /**
   * 暫存寫給本表還沒有紀錄的房主世代的租約，只收本機開啟中的房間：先捨棄這間房收到滿
   * `ROOM_PENDING_LEASE_WAIT_MS` 的暫存，以及同一成員時戳不晚於這一筆的暫存（有時戳更晚的暫存時這一筆
   * 不收）；這間房的筆數超過 `ROOM_PENDING_LEASES_MAX` 時捨棄這間房最早收到的一筆。
   */
  private holdPendingLease(message: SignedPayload<RoomPresencePayload>, now: number): void {
    const { roomId, peerId } = message.payload;
    if (!this.pendingLeaseRooms.has(roomId)) return;
    const held = this.prunePendingLeases(roomId, now);
    const index = held.findIndex((entry) => entry.signed.payload.peerId === peerId);
    if (index >= 0) {
      if (held[index]!.signed.timestamp > message.timestamp) return;
      held.splice(index, 1);
    }
    held.push({ signed: message, receivedAt: now });
    if (held.length > ROOM_PENDING_LEASES_MAX) held.shift();
    this.pendingLeases.set(roomId, held);
  }

  /** 捨棄這間房收到滿 `ROOM_PENDING_LEASE_WAIT_MS` 的暫存租約，回傳其餘暫存。 */
  private prunePendingLeases(
    roomId: RoomId,
    now: number,
  ): { readonly signed: SignedPayload<RoomPresencePayload>; readonly receivedAt: number }[] {
    const held = this.pendingLeases.get(roomId) ?? [];
    while (held.length > 0 && now - held[0]!.receivedAt >= ROOM_PENDING_LEASE_WAIT_MS) held.shift();
    if (held.length === 0) this.pendingLeases.delete(roomId);
    return held;
  }

  /**
   * 公告處理完之後，取出寫給該房號在位項目與候選的房主與世代的暫存租約，依收到先後以一般租約的規則寫入；
   * 其他暫存保留。
   */
  private applyPendingLeases(roomId: RoomId, now: number): void {
    const held = this.prunePendingLeases(roomId, now);
    const matching = held.filter(({ signed: { payload } }) =>
      this.hostRecordFor(roomId, payload.hostPeerId, payload.hostEpoch, now),
    );
    if (matching.length === 0) return;
    for (const pending of matching) held.splice(held.indexOf(pending), 1);
    if (held.length === 0) this.pendingLeases.delete(roomId);
    for (const pending of matching) this.handlePresence(pending.signed, now);
  }

  /**
   * 成員離開：移除該成員寫給訊息所指房主世代（在位項目、離開紀錄或候選）、時戳不晚於離開訊息的租約，移除的是
   * 目前項目的租約時發出離開事件；訊息本身記為該身分在此房號的離開紀錄。
   */
  private handlePresenceLeft(message: SignedPayload<RoomPresenceLeftPayload>, now: number): void {
    const { payload } = message;
    if (message.signer !== payload.peerId || payload.peerId === payload.hostPeerId) return;
    this.noteDeparture(payload.peerId, payload.roomId, message.timestamp, now);
    const target = this.hostRecordFor(payload.roomId, payload.hostPeerId, payload.hostEpoch, now);
    if (target === null) return;
    const existing = target.record.leases.get(payload.peerId);
    if (existing === undefined || message.timestamp < existing.signed.timestamp) return;
    this.deleteLease(target.record, payload.peerId);
    if (target.active) this.notifyLeft(payload.roomId, payload.peerId);
  }

  /**
   * 房主關房：目前項目的房主與世代等於簽署者與訊息世代、時戳不早於該房主最後公告時轉為墓碑並逐位
   * 發出離開事件；離開紀錄的房主與世代相符、時戳不早於其最後公告時更新它的最後時戳。兩種情況的移出
   * 序號都取紀錄與關房所載兩者較大者，離開紀錄記下時戳最大的一則關房。簽署者在同一世代的候選，公告時戳
   * 不晚於關房時移除。訊息本身記為簽署者在此房號的離開紀錄。讓位對象是簽署者本人的關房不處理。
   */
  private handleClose(message: SignedPayload<RoomClosePayload>, now: number): void {
    const { payload } = message;
    const signer = message.signer;
    if (payload.yieldedTo?.hostPeerId === signer) return;
    this.noteDeparture(signer, payload.roomId, message.timestamp, now);
    const candidate = this.candidateOf(payload.roomId, signer, payload.hostEpoch);
    if (candidate !== undefined && message.timestamp >= candidate.announcement.timestamp)
      this.dropCandidate(payload.roomId, candidate);
    const entry = this.rooms.get(payload.roomId);
    if (
      entry !== undefined &&
      entry.hostPeerId === signer &&
      entry.hostEpoch === payload.hostEpoch
    ) {
      if (message.timestamp < entry.lastHostAnnounceAt) return;
      entry.exclusionSeq = Math.max(entry.exclusionSeq, payload.exclusionSeq);
      this.entryToTombstone(payload.roomId, entry, message.timestamp, now);
      const closed = this.tombstones.get(payload.roomId);
      if (closed !== undefined) closed.close = message;
      this.notify();
      return;
    }
    const line = { host: signer, epoch: payload.hostEpoch };
    for (const departed of this.departedRecords(payload.roomId, now)) {
      if (!isHostOf(departed, line) || message.timestamp < departed.lastHostAnnounceAt) continue;
      departed.lastHostTimestamp = Math.max(departed.lastHostTimestamp, message.timestamp);
      departed.exclusionSeq = Math.max(departed.exclusionSeq, payload.exclusionSeq);
      if (departed.close === null || message.timestamp >= departed.close.timestamp)
        departed.close = message;
      if (this.candidates.has(payload.roomId)) this.unsettledRooms.add(payload.roomId);
    }
  }

  /** 租約寫給的房主世代在本表的紀錄：在位項目（active）、離開紀錄或候選；都不符時回傳 null。 */
  private hostRecordFor(
    roomId: RoomId,
    hostPeerId: PeerId,
    hostEpoch: number,
    now: number,
  ): { record: HostRecord; active: boolean } | null {
    const line = { host: hostPeerId, epoch: hostEpoch };
    const entry = this.rooms.get(roomId);
    if (entry !== undefined && isHostOf(entry, line)) return { record: entry, active: true };
    const record =
      this.departedRecords(roomId, now).find((departed) => isHostOf(departed, line)) ??
      this.candidateOf(roomId, hostPeerId, hostEpoch);
    return record === undefined ? null : { record, active: false };
  }

  /**
   * 為新的成員租約騰出名額：先移除該房已過期的租約，未佐證且不在名冊上的租約達上限時移除最早收錄
   * 的一筆。新租約本身是名冊成員時不受上限。
   */
  private reserveLeaseSlot(
    roomId: RoomId,
    record: HostRecord,
    active: boolean,
    peerId: PeerId,
    now: number,
  ): void {
    if (isRosterMember(record, peerId)) return;
    for (const [other, lease] of record.leases)
      if (other !== peerId && !isLive(lease, now)) {
        this.deleteLease(record, other);
        if (active) this.notifyLeft(roomId, other);
      }
    let counted = 0;
    let evicted: [PeerId, LeaseRecord] | null = null;
    for (const [other, lease] of record.leases) {
      if (other === peerId || lease.corroborated || isRosterMember(record, other)) continue;
      counted++;
      if (evicted === null || leaseOlder(lease, other, evicted[1], evicted[0]))
        evicted = [other, lease];
    }
    if (counted < ROOM_PRESENCE_MAX_PEERS || evicted === null) return;
    this.deleteLease(record, evicted[0]);
    if (active) this.notifyLeft(roomId, evicted[0]);
  }

  /**
   * 為尚未有項目的房號騰出房間名額：已到期的項目依寫入順序先轉為墓碑；之後額滿時把未佐證且公告
   * 簽署時戳最舊（相同時房號較小）的一間轉為墓碑，全部已佐證時回傳 false。
   */
  private reserveRoomSlot(roomId: RoomId, now: number): boolean {
    if (this.rooms.has(roomId)) return true;
    const expired = new Set<RoomEntry>();
    for (;;) {
      const node = this.roomExpiries.peek();
      if (node === undefined || node.key >= now) break;
      this.roomExpiries.pop();
      if (this.rooms.get(node.roomId) === node.entry && node.entry.expiresAt === node.key)
        expired.add(node.entry);
    }
    const ordered = [...expired].sort((a, b) => a.seq - b.seq);
    for (const entry of ordered)
      this.entryToTombstone(entry.announcement.payload.roomId, entry, null, now);
    if (this.rooms.size < this.roomsMax) return true;
    const evicted = peekValid(
      this.roomEvictionOrder,
      (node) =>
        this.rooms.get(node.roomId) === node.entry &&
        node.entry.announcement.timestamp === node.key &&
        !node.entry.corroborated,
    );
    if (evicted === undefined) {
      if (ordered.length > 0) this.notify();
      return false;
    }
    this.entryToTombstone(evicted.roomId, evicted.entry, null, now);
    return true;
  }

  /**
   * 同一身分至多一間房：此身分的公告或租約須比本表記錄的公告與租約最大時戳新（同一房號時可相同；
   * 不同房號時間相同以房號較小者為準），而且晚於此身分在同一房號的離開紀錄。接受時移除此身分在
   * 其他房號的關聯並記錄新的關聯；時戳早於新紀錄的離開紀錄一併移除。
   */
  private claimIdentity(peerId: PeerId, roomId: RoomId, timestamp: number, now: number): boolean {
    const mark = this.identities.get(peerId);
    if (mark !== undefined) {
      const departure = mark.departures.get(roomId);
      if (departure !== undefined && timestamp <= departure.timestamp) return false;
      const latest = mark.latest;
      const admitted =
        latest === null ||
        (roomId === latest.roomId
          ? timestamp >= latest.timestamp
          : timestamp > latest.timestamp ||
            (timestamp === latest.timestamp && roomId < latest.roomId));
      if (!admitted) return false;
      if (mark.activeRoomId !== null && mark.activeRoomId !== roomId)
        this.releaseAssociation(peerId, mark.activeRoomId, timestamp, now);
    }
    const departures = mark?.departures ?? new Map<RoomId, DepartureMark>();
    for (const [other, departure] of departures)
      if (departure.timestamp < timestamp) departures.delete(other);
    this.touchIdentity(peerId, {
      latest: { timestamp, roomId },
      departures,
      activeRoomId: roomId,
      corroborated: mark?.corroborated ?? false,
      touchedAt: now,
      seq: 0,
      associated: false,
    });
    return true;
  }

  /**
   * 記錄此身分在指定房號的離開或關房訊息，不改變公告與租約的時戳高水位與目前的關聯；時戳早於
   * 公告與租約最大時戳的訊息不記錄。
   */
  private noteDeparture(peerId: PeerId, roomId: RoomId, timestamp: number, now: number): void {
    const mark = this.identities.get(peerId);
    const latest = mark?.latest ?? null;
    if (latest !== null && timestamp < latest.timestamp) return;
    const departures = mark?.departures ?? new Map<RoomId, DepartureMark>();
    const previous = departures.get(roomId)?.timestamp ?? Number.NEGATIVE_INFINITY;
    departures.set(roomId, { timestamp: Math.max(previous, timestamp), touchedAt: now });
    this.touchIdentity(peerId, {
      latest,
      departures,
      activeRoomId: mark?.activeRoomId ?? null,
      corroborated: mark?.corroborated ?? false,
      touchedAt: now,
      seq: 0,
      associated: false,
    });
  }

  /** 寫入身分紀錄並移到最近更新位置；記下此身分供訊息處理完畢後的筆數整理。 */
  private touchIdentity(peerId: PeerId, mark: IdentityMark): void {
    const previous = this.identities.get(peerId);
    if (previous !== undefined) this.deleteIdentity(peerId, previous);
    mark.seq = ++this.sequence;
    mark.associated = this.hasAssociation(peerId, mark);
    this.identities.set(peerId, mark);
    if (!mark.associated) this.addUnassociated(peerId, mark);
    this.flushAssociations();
    this.writtenIdentity = peerId;
  }

  /**
   * 整理關聯後，沒有關聯的紀錄超過筆數上限時，依最近更新順序由舊到新淘汰超出的筆數，未佐證者
   * 優先；有關聯的紀錄與這則訊息寫入的紀錄不淘汰。
   */
  private trimIdentities(written: PeerId): void {
    this.flushAssociations();
    let excess = this.unassociatedCount - this.identityMarksMax;
    for (const heap of [this.identityEvictionOrder, this.corroboratedIdentityEvictionOrder])
      for (;;) {
        if (excess <= 0) return;
        const node = peekValid(
          heap,
          (candidate) =>
            this.identities.get(candidate.peerId) === candidate.mark &&
            !candidate.mark.associated &&
            candidate.mark.corroborated === (heap === this.corroboratedIdentityEvictionOrder),
        );
        if (node === undefined || node.peerId === written) break;
        heap.pop();
        this.deleteIdentity(node.peerId, node.mark);
        excess--;
      }
  }

  /** 移除身分紀錄並更新沒有關聯的筆數。 */
  private deleteIdentity(peerId: PeerId, mark: IdentityMark): void {
    this.identities.delete(peerId);
    if (!mark.associated) this.unassociatedCount--;
  }

  /** 計入一筆沒有關聯的身分紀錄並加入淘汰索引；索引節點過多時重建。 */
  private addUnassociated(peerId: PeerId, mark: IdentityMark): void {
    this.unassociatedCount++;
    const heap = mark.corroborated
      ? this.corroboratedIdentityEvictionOrder
      : this.identityEvictionOrder;
    heap.push({ peerId, mark });
    if (
      this.identityEvictionOrder.size + this.corroboratedIdentityEvictionOrder.size <=
      2 * this.identities.size + INDEX_REBUILD_SLACK
    )
      return;
    const uncorroborated: IdentityIndexNode[] = [];
    const corroborated: IdentityIndexNode[] = [];
    for (const [other, candidate] of this.identities)
      if (!candidate.associated)
        (candidate.corroborated ? corroborated : uncorroborated).push({
          peerId: other,
          mark: candidate,
        });
    this.identityEvictionOrder.reset(uncorroborated);
    this.corroboratedIdentityEvictionOrder.reset(corroborated);
  }

  /** 重新判斷房主或租約紀錄有變動的身分是否有關聯。 */
  private flushAssociations(): void {
    for (const peerId of this.associationDirty) {
      const mark = this.identities.get(peerId);
      if (mark === undefined) continue;
      const associated = this.hasAssociation(peerId, mark);
      if (associated === mark.associated) continue;
      mark.associated = associated;
      if (associated) this.unassociatedCount--;
      else this.addUnassociated(peerId, mark);
    }
    this.associationDirty.clear();
  }

  /** 標記房主紀錄的房主與全部租約成員待整理關聯。 */
  private markRecordDirty(record: HostRecord): void {
    this.associationDirty.add(record.hostPeerId);
    for (const peerId of record.leases.keys()) this.associationDirty.add(peerId);
  }

  /** 移除一筆成員租約並標記該成員待整理關聯。 */
  private deleteLease(record: HostRecord, peerId: PeerId): boolean {
    this.associationDirty.add(peerId);
    return record.leases.delete(peerId);
  }

  /** 寫入新的房間項目並加入索引。 */
  private putEntry(roomId: RoomId, entry: RoomEntry): void {
    entry.seq = ++this.sequence;
    this.rooms.set(roomId, entry);
    this.markRecordDirty(entry);
    this.indexEntry(roomId, entry);
  }

  /** 以項目目前的公告與到期時間加入索引；索引節點過多時重建。 */
  private indexEntry(roomId: RoomId, entry: RoomEntry): void {
    if (!entry.corroborated)
      this.roomEvictionOrder.push({ roomId, entry, key: entry.announcement.timestamp });
    this.roomExpiries.push({ roomId, entry, key: entry.expiresAt });
    const limit = 2 * this.rooms.size + INDEX_REBUILD_SLACK;
    if (this.roomEvictionOrder.size <= limit && this.roomExpiries.size <= limit) return;
    const evictions: RoomIndexNode[] = [];
    const expiries: RoomIndexNode[] = [];
    for (const [other, candidate] of this.rooms) {
      if (!candidate.corroborated)
        evictions.push({ roomId: other, entry: candidate, key: candidate.announcement.timestamp });
      expiries.push({ roomId: other, entry: candidate, key: candidate.expiresAt });
    }
    this.roomEvictionOrder.reset(evictions);
    this.roomExpiries.reset(expiries);
  }

  /** 一間房的在位項目、墓碑、追蹤紀錄與候選（不看保留期與到期時間）。 */
  private allRecordsOf(roomId: RoomId): HostRecord[] {
    const records = [
      this.rooms.get(roomId),
      this.tombstones.get(roomId),
      this.tracked.get(roomId)?.record ?? undefined,
      ...(this.candidates.get(roomId)?.byKey.values() ?? []),
    ];
    return [...new Set(records)].filter((record) => record !== undefined);
  }

  /** 此身分在目前關聯的房號有房主項目、成員租約、離開紀錄或候選。 */
  private hasAssociation(peerId: PeerId, mark: IdentityMark): boolean {
    if (mark.activeRoomId === null) return false;
    return this.allRecordsOf(mark.activeRoomId).some(
      (record) => record.hostPeerId === peerId || record.leases.has(peerId),
    );
  }

  /**
   * 此身分在另一房有較新的紀錄：房主項目視同房主簽署的關房轉為墓碑，成員租約移除並發出離開事件，
   * 離開紀錄內的租約移除、房主本人的時戳提高到較新紀錄的時戳，候選移除。
   */
  private releaseAssociation(peerId: PeerId, roomId: RoomId, timestamp: number, now: number): void {
    for (const candidate of [...(this.candidates.get(roomId)?.byKey.values() ?? [])])
      if (candidate.hostPeerId === peerId) this.dropCandidate(roomId, candidate);
      else this.deleteLease(candidate, peerId);
    const entry = this.rooms.get(roomId);
    if (entry !== undefined) {
      if (entry.hostPeerId === peerId) {
        this.entryToTombstone(roomId, entry, timestamp, now);
        this.notify();
      } else if (this.deleteLease(entry, peerId)) {
        this.notifyLeft(roomId, peerId);
      }
    }
    for (const departed of this.departedRecords(roomId, now))
      if (departed.hostPeerId === peerId)
        departed.lastHostTimestamp = Math.max(departed.lastHostTimestamp, timestamp);
      else this.deleteLease(departed, peerId);
  }

  /**
   * 房間項目轉為墓碑：每筆成員租約發出離開事件後移入墓碑；closedAt 為關房或取代紀錄的簽署時戳。
   * 墓碑從項目到期時間與本機牆鐘兩者較早的時間起保留；本機追蹤的房主的墓碑同時記在追蹤紀錄。這間房的候選
   * 依公告者身分重新分格，選出時間為一個房主重公告間隔之後。
   */
  private entryToTombstone(
    roomId: RoomId,
    entry: RoomEntry,
    closedAt: number | null,
    now: number,
  ): void {
    this.rooms.delete(roomId);
    this.markRecordDirty(entry);
    for (const peerId of entry.leases.keys()) this.notifyLeft(roomId, peerId);
    const tombstone: RoomTombstone = {
      hostPeerId: entry.hostPeerId,
      hostEpoch: entry.hostEpoch,
      exclusionSeq: entry.exclusionSeq,
      lastHostAnnounceAt: entry.lastHostAnnounceAt,
      lastHostTimestamp: Math.max(entry.lastHostAnnounceAt, closedAt ?? Number.NEGATIVE_INFINITY),
      announceReceipt: entry.announceReceipt,
      close: null,
      leases: entry.leases,
      succession: entry.succession,
      corroborated: entry.corroborated,
      settleAt: now + ROOM_REANNOUNCE_INTERVAL_MS,
      retainedUntil: Math.min(now, entry.expiresAt) + ROOM_TOMBSTONE_RETENTION_MS,
      seq: 0,
    };
    this.setTombstone(roomId, tombstone);
    const tracked = this.tracked.get(roomId);
    if (tracked !== undefined && isHostOf(tracked, lineageOf(entry))) tracked.record = tombstone;
    const candidates = this.candidates.get(roomId);
    if (candidates === undefined) return;
    candidates.settleAt = tombstone.settleAt;
    this.unsettledRooms.add(roomId);
    this.regroupCandidates(roomId, now);
  }

  /**
   * 寫入墓碑：同一房號只留最新一筆，同一房主只留最新一間的墓碑；總數超過上限時淘汰保留期限最早
   * 者（相同時最早寫入者），未佐證者優先。
   */
  private setTombstone(roomId: RoomId, tombstone: RoomTombstone): void {
    this.deleteTombstone(roomId);
    const previousRoom = this.tombstoneByHost.get(tombstone.hostPeerId);
    if (previousRoom !== undefined) this.deleteTombstone(previousRoom);
    tombstone.seq = ++this.sequence;
    this.tombstones.set(roomId, tombstone);
    this.tombstoneByHost.set(tombstone.hostPeerId, roomId);
    this.markRecordDirty(tombstone);
    (tombstone.corroborated
      ? this.corroboratedTombstoneEvictionOrder
      : this.tombstoneEvictionOrder
    ).push({
      roomId,
      tombstone,
    });
    this.compactTombstoneIndex();
    if (this.tombstones.size <= this.tombstonesMax) return;
    for (const heap of [this.tombstoneEvictionOrder, this.corroboratedTombstoneEvictionOrder]) {
      const evicted = peekValid(
        heap,
        (node) =>
          this.tombstones.get(node.roomId) === node.tombstone &&
          node.tombstone.corroborated === (heap === this.corroboratedTombstoneEvictionOrder),
      );
      if (evicted === undefined) continue;
      this.deleteTombstone(evicted.roomId);
      return;
    }
  }

  /** 墓碑索引節點超過墓碑數兩倍加寬限時依目前的墓碑重建。 */
  private compactTombstoneIndex(): void {
    if (
      this.tombstoneEvictionOrder.size + this.corroboratedTombstoneEvictionOrder.size <=
      2 * this.tombstones.size + INDEX_REBUILD_SLACK
    )
      return;
    const uncorroborated: TombstoneIndexNode[] = [];
    const corroborated: TombstoneIndexNode[] = [];
    for (const [roomId, tombstone] of this.tombstones)
      (tombstone.corroborated ? corroborated : uncorroborated).push({ roomId, tombstone });
    this.tombstoneEvictionOrder.reset(uncorroborated);
    this.corroboratedTombstoneEvictionOrder.reset(corroborated);
  }

  /** 移除指定房號的墓碑與房主索引。 */
  private deleteTombstone(roomId: RoomId): void {
    const tombstone = this.tombstones.get(roomId);
    if (tombstone === undefined) return;
    this.tombstones.delete(roomId);
    this.markRecordDirty(tombstone);
    if (this.tombstoneByHost.get(tombstone.hostPeerId) === roomId)
      this.tombstoneByHost.delete(tombstone.hostPeerId);
  }

  /** 取得在保留期內的墓碑；超過保留期的就地移除。 */
  private liveTombstone(roomId: RoomId, now: number): RoomTombstone | undefined {
    const tombstone = this.tombstones.get(roomId);
    if (tombstone === undefined || tombstone.retainedUntil >= now) return tombstone;
    this.deleteTombstone(roomId);
    return undefined;
  }

  /** 以新的去重房間快照通知所有清單訂閱者；沒有訂閱者時不建立快照。 */
  private notify(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.listActiveRooms();
    for (const listener of this.listeners) listener(snapshot);
  }

  /** 通知指定房間某個成員租約出現或換了入房嘗試識別。 */
  private notifyJoined(roomId: RoomId, peer: PeerId): void {
    for (const listener of this.joinedListeners.get(roomId) ?? []) listener(peer);
  }

  /** 通知指定房間某個成員租約被移除。 */
  private notifyLeft(roomId: RoomId, peer: PeerId): void {
    for (const listener of this.leftListeners.get(roomId) ?? []) listener(peer);
  }
}

/** 候選依簽署時戳由新到舊排序，相同時身分字串較小者在前。 */
function newerCandidate(a: RoomEntry, b: RoomEntry): number {
  return (
    b.announcement.timestamp - a.announcement.timestamp || (a.hostPeerId < b.hostPeerId ? -1 : 1)
  );
}

/**
 * 同一間房候選的選出順序：依 mergeOutcome 沒有敗給其他候選者在前，其次依 newerCandidate 排序。順序只取決於
 * 這些候選與承認的內容。
 */
function settlementOrder(
  candidates: readonly RoomEntry[],
  acks: readonly SignedPayload<RoomHostAckPayload>[],
): RoomEntry[] {
  const beaten = new Set(
    candidates.filter((own) =>
      candidates.some(
        (other) => other !== own && mergeOutcome(sideOf(own), sideOf(other), acks) === 'b',
      ),
    ),
  );
  return [...candidates].sort(
    (a, b) => Number(beaten.has(a)) - Number(beaten.has(b)) || newerCandidate(a, b),
  );
}

/** 合併判定中的一方：這份紀錄的房主線與最近一則公告的簽署時戳。 */
function sideOf(record: RoomEntry): MergeSide {
  return { lineage: lineageOf(record), announcedAt: record.announcement.timestamp };
}

/** 由繼任證明與其系譜建立繼任紀錄。 */
function successionRecord(
  claim: RoomSuccessionClaim,
  generations: readonly LineageGeneration[],
): SuccessionRecord {
  return { claim, generations, members: [...claim.roster.payload.members] };
}

/** 公告附帶的繼任證明由遠到近的每一代；沒有附帶時為空陣列，結構不符時為 null。不驗簽章。 */
function proofOf(announcement: RoomAnnouncement): readonly LineageGeneration[] | null {
  return announcement.payload.succession === undefined ? [] : announcedGenerations(announcement);
}

/** 公告附帶的繼任證明內嵌的簽章都有效；沒有附帶時為 true。 */
function proofSigned({ payload }: RoomAnnouncement): boolean {
  return payload.succession === undefined || claimSignaturesValid(payload.succession);
}

/** 記載的房主世代與房主線的房主相同；沒有記載時為 false。 */
function isHostOf(
  record:
    | { readonly hostPeerId: PeerId; readonly hostEpoch: number }
    | { readonly host: PeerId; readonly epoch: number }
    | undefined,
  line: { readonly host: PeerId; readonly epoch: number },
): boolean {
  if (record === undefined) return false;
  return 'host' in record
    ? record.host === line.host && record.epoch === line.epoch
    : record.hostPeerId === line.host && record.hostEpoch === line.epoch;
}

/** 紀錄的房主世代與其系譜。 */
function lineageOf(record: HostRecord): HostLineage {
  return {
    host: record.hostPeerId,
    epoch: record.hostEpoch,
    generations: record.succession?.generations ?? [],
  };
}

/** 繼任紀錄記載的直接前任與其世代；不是經繼任證明接受的紀錄時為 null。 */
function predecessorOf(
  record: HostRecord,
): { readonly peerId: PeerId; readonly hostEpoch: number } | null {
  const own = record.succession?.generations.at(-1);
  return own === undefined ? null : { peerId: own.predecessor, hostEpoch: own.predecessorEpoch };
}

/** 成員在此房主世代的繼任名冊上。 */
function isRosterMember(record: HostRecord, peerId: PeerId): boolean {
  return record.succession?.members.includes(peerId) ?? false;
}

/** 租約 a 比 b 更早收錄；收錄時間相同時依簽署時戳，再依身分字串。 */
function leaseOlder(a: LeaseRecord, aPeer: PeerId, b: LeaseRecord, bPeer: PeerId): boolean {
  if (a.admittedAt !== b.admittedAt) return a.admittedAt < b.admittedAt;
  if (a.signed.timestamp !== b.signed.timestamp) return a.signed.timestamp < b.signed.timestamp;
  return aPeer < bPeer;
}

/**
 * 公告或成員租約的到期時間：簽署時戳與「收到時間＋未來時戳容差」兩者較早者，加上自報 ttl 與生效
 * 上限兩者較小者。
 */
function expiryOf(
  signed: { readonly timestamp: number; readonly payload: { readonly ttl: number } },
  receivedAt: number,
): number {
  return (
    Math.min(signed.timestamp, receivedAt + ROOM_FUTURE_TIMESTAMP_TOLERANCE_MS) +
    Math.min(signed.payload.ttl, ROOM_TTL_MAX_MS)
  );
}

/** 項目或成員租約在 now 有效：到期時間不早於 now。 */
function isLive(record: { readonly expiresAt: number }, now: number): boolean {
  return record.expiresAt >= now;
}

/** 墓碑索引的順序：保留期限較早者在前，相同時寫入較早者在前。 */
function tombstoneBefore(a: TombstoneIndexNode, b: TombstoneIndexNode): boolean {
  return (
    a.tombstone.retainedUntil < b.tombstone.retainedUntil ||
    (a.tombstone.retainedUntil === b.tombstone.retainedUntil && a.tombstone.seq < b.tombstone.seq)
  );
}

/** 身分紀錄索引的順序：寫入較早者在前。 */
function identityBefore(a: IdentityIndexNode, b: IdentityIndexNode): boolean {
  return a.mark.seq < b.mark.seq;
}

/** 取出堆頂第一個有效的節點而不移除它；途中無效的節點直接捨棄。 */
function peekValid<T>(heap: MinHeap<T>, valid: (node: T) => boolean): T | undefined {
  for (let node = heap.peek(); node !== undefined; node = heap.peek()) {
    if (valid(node)) return node;
    heap.pop();
  }
  return undefined;
}

/** 以比較函式排序的二元最小堆。 */
class MinHeap<T> {
  /** 依陣列位置表示的完全二元樹。 */
  private readonly items: T[] = [];

  constructor(
    /** a 排在 b 之前。 */
    private readonly before: (a: T, b: T) => boolean,
  ) {}

  /** 目前的節點數。 */
  get size(): number {
    return this.items.length;
  }

  /** 加入一個節點。 */
  push(item: T): void {
    this.items.push(item);
    this.siftUp(this.items.length - 1);
  }

  /** 堆頂節點；空堆時回傳 undefined。 */
  peek(): T | undefined {
    return this.items[0];
  }

  /** 移除並回傳堆頂節點；空堆時回傳 undefined。 */
  pop(): T | undefined {
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0 && last !== undefined) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  /** 以指定節點集合取代目前內容。 */
  reset(items: readonly T[]): void {
    this.items.length = 0;
    for (const item of items) this.push(item);
  }

  /** 把指定位置的節點往上移到父節點不排在它之後為止。 */
  private siftUp(start: number): void {
    const items = this.items;
    let index = start;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!this.before(items[index]!, items[parent]!)) return;
      [items[index], items[parent]] = [items[parent]!, items[index]!];
      index = parent;
    }
  }

  /** 把指定位置的節點往下移到子節點都不排在它之前為止。 */
  private siftDown(start: number): void {
    const items = this.items;
    let index = start;
    for (;;) {
      const left = 2 * index + 1;
      const right = left + 1;
      let first = index;
      if (left < items.length && this.before(items[left]!, items[first]!)) first = left;
      if (right < items.length && this.before(items[right]!, items[first]!)) first = right;
      if (first === index) return;
      [items[index], items[first]] = [items[first]!, items[index]!];
      index = first;
    }
  }
}

/** 房主端週期重公告的間隔（每 30s 重新公告覆蓋 ttl、同間隔掃過期） */
export const ROOM_REANNOUNCE_INTERVAL_MS = 30_000;

/** 公告／presence lease：涵蓋一分鐘級背景節流再保留一次喚醒與網路延遲餘裕。 */
export const ROOM_PRESENCE_LEASE_TTL_MS = 4 * ROOM_REANNOUNCE_INTERVAL_MS;

/** 自報 ttl 的生效上限，等於公告與成員租約的租約時間。 */
export const ROOM_TTL_MAX_MS = ROOM_PRESENCE_LEASE_TTL_MS;

/** 每間房未佐證、不在繼任名冊上的成員租約名額。 */
export const ROOM_PRESENCE_MAX_PEERS = 64;

/** 計算公告與成員租約的到期時間時，簽署時戳計入的部分最多超過收到時間的毫秒數。 */
export const ROOM_FUTURE_TIMESTAMP_TOLERANCE_MS = 5_000;

/** 墓碑保留時間涵蓋的房主重公告間隔數。 */
const ROOM_TOMBSTONE_RETENTION_REANNOUNCE_INTERVALS = 10;

/** 墓碑自公告到期或被關、被取代起的保留時間：房主重公告間隔的固定倍數。 */
export const ROOM_TOMBSTONE_RETENTION_MS =
  ROOM_TOMBSTONE_RETENTION_REANNOUNCE_INTERVALS * ROOM_REANNOUNCE_INTERVAL_MS;

/**
 * 沒有任何關聯的身分時戳紀錄，與身分依房號的離開紀錄，各自最後更新起的保留時間：收件時戳容許
 * 範圍加一個租約時間。
 */
export const ROOM_IDENTITY_MARK_RETENTION_MS =
  Protocol.security.P2P_MESSAGE_TIMESTAMP_TOLERANCE_SEC * 1000 + ROOM_PRESENCE_LEASE_TTL_MS;

/** 房間項目總數上限。 */
export const ROOM_DISCOVERY_ROOMS_MAX = 8192;

/** 墓碑總數上限。 */
export const ROOM_TOMBSTONES_MAX = 16_384;

/** 沒有任何關聯的身分時戳紀錄筆數上限。 */
export const ROOM_IDENTITY_MARKS_MAX = 4096;

/**
 * 寫給本表還沒有紀錄的房主世代的成員租約，暫存等候該房主公告的時間：房主每個重公告間隔至少公告一次，
 * 一個間隔內沒有等到公告的租約捨棄。
 */
export const ROOM_PENDING_LEASE_WAIT_MS = ROOM_REANNOUNCE_INTERVAL_MS;

/** 一間房候選的份數上限：一間房未佐證、不在繼任名冊上的成員租約名額。 */
export const ROOM_CANDIDATES_MAX = ROOM_PRESENCE_MAX_PEERS;

/**
 * 每間房暫存租約的筆數上限：一間房未佐證、不在繼任名冊上的成員租約名額（`ROOM_PRESENCE_MAX_PEERS`）。
 * 只有本機開啟中的房間暫存，其他房間的租約不佔名額；超過時捨棄這間房最早收到的一筆。
 */
export const ROOM_PENDING_LEASES_MAX = ROOM_PRESENCE_MAX_PEERS;
