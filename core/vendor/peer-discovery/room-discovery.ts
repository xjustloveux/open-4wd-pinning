/**
 * 房間發現表 — 由 rooms topic 的公告、關房、成員租約與離開訊息維護公開房間與成員名單。
 * 訊息須先過 TopicSubscriber 驗簽（簽章／時戳／nonce），本表再做歸屬與狀態規則：
 * - 公告者必須是房主本人；每間房記錄房主世代與該世代公告及關房所載的最大移出序號。同一房主、同一
 *   世代的公告是刷新。換成另一位房主只經由兩種公告：附繼任證明的公告，以及下一條的房主恢復。繼任
 *   證明須有前任簽署的名冊與名冊上的順位；附前任簽署的關房時，名冊的移出序號不小於關房所載。本表
 *   記載前任時，另須前任已不在（本表沒有前任的有效公告，或附前任簽署的關房）、名冊的移出序號不小於
 *   本表記錄，且較前順位都沒有寫給前任的有效租約。
 * - 公告過期、被關或被取代時轉為墓碑並保留一段時間；保留期間沒有繼任證明的他人公告不被接受。
 *   墓碑本人、目前繼任項目的前任本人或繼任者墓碑記載的前任本人（限本表沒有目前項目）在同一世代
 *   送出比他最後已知時戳新的公告時，恢復為房主並撤銷以他為前任的繼任。
 * - 同一身分在本表至多關聯一間房（房主公告或成員租約）：公告與租約的簽署時戳較新者取代較舊者，
 *   時戳相同時房號較小者為準；被取代的房主紀錄轉為墓碑，被取代的成員租約發出離開事件。離開與
 *   關房訊息的時戳只在同一房號內作用：時戳不晚於它的同房號公告與租約不被接受。
 * - 每間房未經佐證的成員租約有名額上限，滿額時取代最早收錄者；名冊成員與已佐證的租約不計入。
 * - 房間與墓碑的總數各有上限，滿額時優先保留已佐證者；額滿移出的房間轉為墓碑。沒有關聯的身分
 *   時戳紀錄另有筆數上限，有關聯的身分紀錄隨房間項目、墓碑與租約名額的上限而有界。各上限的淘汰
 *   對象由排序索引選出。
 * - 公告與成員租約的到期時間＝簽署時戳與「收到時間＋容差」兩者較早者，再加生效 ttl；新舊比較與
 *   身分唯一性比較使用簽署時戳。
 * 讀取函式依建構時給的牆鐘只回傳未到期的公告與成員租約；呼叫端每 30s `sweepExpired` 釋放到期項
 * 並發出離開事件。全部 ephemeral、不入帳本。
 */
import type { PeerId, SignedPayload, Unsubscribe } from '@open4wd/interfaces';
import { Protocol } from '@open4wd/system-constants';
import type { RoomId } from '../room-identity';
import {
  rosterDigest,
  successorAt,
  verifyEmbeddedSigned,
  type RoomSuccessionRosterPayload,
} from './room-succession';
import type {
  RoomAnnouncePayload,
  RoomClosePayload,
  RoomPresenceLeftPayload,
  RoomPresencePayload,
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
  readonly predecessor: PeerId;
  readonly predecessorEpoch: number;
  readonly rosterSeq: number;
  /** 繼任名冊的移出序號。 */
  readonly exclusionSeq: number;
  readonly rosterDigest: string;
  readonly rank: number;
  readonly members: readonly PeerId[];
  /**
   * 接受時本表對前任該世代最後已知的簽署時戳：本表的前任紀錄、附帶關房，與本表同一前任世代另一位
   * 繼任者的紀錄（目前項目優先，其次墓碑）所記的這個值，三者的最大值；三者都沒有時為負無限大。
   */
  readonly predecessorLastTimestamp: number;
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
  readonly succession: SuccessionRecord | null;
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
  /** 本機牆鐘：保留到此時間為止。 */
  retainedUntil: number;
  /** 寫入墓碑表的順序。 */
  seq: number;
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
  /** 最近一次整理時此身分在目前關聯的房號有房主項目、成員租約或墓碑紀錄。 */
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
  /** 每個 RoomId 最近一位離開或被取代的房主紀錄。 */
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

  constructor(
    /** 牆鐘（毫秒）。 */
    private readonly now: () => number = () => Date.now(),
    limits: RoomDiscoveryLimits = {},
    /**
     * 本表擁有者的身分；繼任公告的順位資格檢查不看它本人寫給前任的租約（見 acceptSuccession）。省略時
     * 每位排在前面的成員都檢查。
     */
    private readonly localPeerId: PeerId | null = null,
  ) {
    this.roomsMax = limits.roomsMax ?? ROOM_DISCOVERY_ROOMS_MAX;
    this.tombstonesMax = limits.tombstonesMax ?? ROOM_TOMBSTONES_MAX;
    this.identityMarksMax = limits.identityMarksMax ?? ROOM_IDENTITY_MARKS_MAX;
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
        this.handleAnnounce(message as RoomAnnouncement, now);
        const entry = this.rooms.get(message.payload.roomId);
        if (entry?.announcement === message) {
          if (via === 'gossip') entry.announceReceipt.viaGossip = true;
          if (via === 'signaling') entry.announceReceipt.viaSignaling = true;
        }
        this.applyPendingLeases(message.payload.roomId, now);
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
    for (const record of [this.rooms.get(roomId), tombstone]) {
      if (record === undefined) continue;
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
   * 租約逐位發出離開事件；超過保留期的墓碑、身分的離開紀錄與沒有關聯的身分時戳紀錄一併移除。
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

  /** 等待指定房間出現有效公告，逾時或取消時回傳空值。 */
  waitForRoom(
    roomId: RoomId,
    timeoutMs: number,
    timers: RoomDiscoveryWaitTimers = DEFAULT_WAIT_TIMERS,
  ): Promise<RoomAnnouncement | null> {
    const existing = this.getRoom(roomId);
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
      unsubscribe = this.subscribeRooms(() => {
        const room = this.getRoom(roomId);
        if (room !== null) settle(room);
      });
      timer = timers.setTimeout(() => settle(null), Math.max(0, timeoutMs));
      const room = this.getRoom(roomId);
      if (room !== null) settle(room);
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
      predecessor:
        entry.succession === null
          ? null
          : { peerId: entry.succession.predecessor, hostEpoch: entry.succession.predecessorEpoch },
    };
  }

  /** 指定房間目前被接受且未到期的房主公告附帶的繼任名冊；沒有附帶或已到期時回傳空值。 */
  hostRoster(roomId: RoomId): SignedPayload<RoomSuccessionRosterPayload> | null {
    const entry = this.rooms.get(roomId);
    if (entry === undefined || !isLive(entry, this.now())) return null;
    const roster = entry.announcement.payload.roster;
    return roster === undefined ? null : verifyEmbeddedSigned(roster);
  }

  /**
   * 寫給指定房主世代、未到期的成員租約身分；該房主世代在本表沒有房間項目也沒有保留期內的墓碑時
   * 回傳空值。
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
   * 指定房主世代在本表目前有效的房間項目所收下的簽章公告，以及指定成員寫給該房主世代、未到期的簽章
   * 成員租約（依指定順序，沒有租約的成員略過）；目前項目不是該房主世代或已到期時回傳空值。
   */
  hostRecords(
    roomId: RoomId,
    hostPeerId: PeerId,
    hostEpoch: number,
    members: readonly PeerId[],
  ): RoomHostRecords | null {
    const now = this.now();
    const entry = this.rooms.get(roomId);
    if (
      entry === undefined ||
      !isLive(entry, now) ||
      entry.hostPeerId !== hostPeerId ||
      entry.hostEpoch !== hostEpoch
    )
      return null;
    const leases = members.flatMap((peerId) => {
      const lease = entry.leases.get(peerId);
      return lease !== undefined && isLive(lease, now) ? [lease.signed] : [];
    });
    return { announcement: entry.announcement, leases };
  }

  /**
   * 保留期內的墓碑記載指定房主世代時，該房主本人在這個世代簽署、本表收下的時戳最大的一則關房；墓碑
   * 不是該房主世代或沒有收下關房時回傳空值。
   */
  hostClose(
    roomId: RoomId,
    hostPeerId: PeerId,
    hostEpoch: number,
  ): SignedPayload<RoomClosePayload> | null {
    const tombstone = this.liveTombstone(roomId, this.now());
    if (
      tombstone === undefined ||
      tombstone.hostPeerId !== hostPeerId ||
      tombstone.hostEpoch !== hostEpoch
    )
      return null;
    return tombstone.close;
  }

  /**
   * 指定房主世代的公告收件紀錄（房間項目或保留期內的墓碑，已到期的項目也算）；本表沒有該房主世代的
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
   * 改變；以及恢復房主時沿用的墓碑內未到期租約），並回傳解除監聽函式。
   */
  onPeerJoined(roomId: RoomId, handler: (peer: PeerId) => void): Unsubscribe {
    const listeners = this.joinedListeners.get(roomId) ?? new Set();
    listeners.add(handler);
    this.joinedListeners.set(roomId, listeners);
    return () => listeners.delete(handler);
  }

  /** 訂閱成員租約被移除（離開、過期、關房、換房主、被取代）的節點，並回傳解除監聽函式。 */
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
   * 公告：歸屬、附帶名冊（簽署者與名冊上的房主都是公告的房主，房號、房主世代與公告相同，移出序號等於
   * 公告所載，簽章有效；任一項不符時整則公告拒收）、時效與身分唯一性之後，依刷新、墓碑本人回來、繼任
   * 前任本人回來（目前項目或繼任者的墓碑）、新房間、繼任證明的順序判斷。
   */
  private handleAnnounce(announcement: RoomAnnouncement, now: number): void {
    const { payload } = announcement;
    const host = payload.hostPeerId;
    const roomId = payload.roomId;
    if (announcement.signer !== host) return;
    const roster = payload.roster;
    if (
      roster !== undefined &&
      (roster.signer !== host ||
        roster.payload.hostPeerId !== host ||
        roster.payload.roomId !== roomId ||
        roster.payload.hostEpoch !== payload.hostEpoch ||
        roster.payload.exclusionSeq !== payload.exclusionSeq ||
        verifyEmbeddedSigned(roster) === null)
    )
      return;
    if (!this.claimIdentity(host, roomId, announcement.timestamp, now)) return;
    const entry = this.rooms.get(roomId);
    const tombstone = this.liveTombstone(roomId, now);

    if (entry !== undefined && entry.hostPeerId === host && entry.hostEpoch === payload.hostEpoch) {
      if (announcement.timestamp < entry.announcement.timestamp) return;
      entry.announcement = announcement;
      entry.expiresAt = expiryOf(announcement, now);
      entry.receivedAt = now;
      entry.announceReceipt.receivedAt = now;
      entry.lastHostAnnounceAt = announcement.timestamp;
      entry.exclusionSeq = Math.max(entry.exclusionSeq, payload.exclusionSeq);
      this.indexEntry(roomId, entry);
      this.notify();
      return;
    }
    if (
      tombstone !== undefined &&
      tombstone.hostPeerId === host &&
      tombstone.hostEpoch === payload.hostEpoch
    ) {
      if (announcement.timestamp <= tombstone.lastHostTimestamp) return;
      if (entry !== undefined && !succeededFrom(entry.succession, announcement)) return;
      this.restoreHost(roomId, announcement, tombstone, entry, now);
      return;
    }
    if (entry !== undefined && succeededFrom(entry.succession, announcement)) {
      this.restoreHost(roomId, announcement, null, entry, now);
      return;
    }
    if (
      entry === undefined &&
      tombstone !== undefined &&
      succeededFrom(tombstone.succession, announcement)
    ) {
      this.revokeSuccessorTombstone(roomId, announcement, tombstone, now);
      return;
    }
    if (payload.succession === undefined) {
      if (entry !== undefined || tombstone !== undefined) return;
      if (!this.reserveRoomSlot(roomId, now)) return;
      this.putEntry(roomId, newEntry(announcement, null, now));
      this.notify();
      return;
    }
    this.acceptSuccession(announcement, entry, tombstone, now);
  }

  /**
   * 繼任公告：先做不需驗章的結構（附帶的前任關房原因須為 host-left）、世代、移出序號、本表綁定、順位、
   * 前任離開、順位資格與競爭檢查，全部通過才驗內嵌簽章。順位資格＝名冊上排在繼任者前面的成員都沒有寫給前任的有效租約，本表擁有者
   * 本人的租約不列入；接受時本表的前任紀錄的移出序號取它與名冊、附帶關房所載三者的最大值，再把
   * 前任的有效項目轉為墓碑，或移除被取代的同世代繼任者。
   */
  private acceptSuccession(
    announcement: RoomAnnouncement,
    entry: RoomEntry | undefined,
    tombstone: RoomTombstone | undefined,
    now: number,
  ): void {
    const { payload } = announcement;
    const claim = payload.succession!;
    const signer = announcement.signer;
    const roomId = payload.roomId;
    const roster = claim.roster;
    const close = claim.predecessorClose;
    if (
      claim.predecessor === signer ||
      roster.signer !== claim.predecessor ||
      roster.payload.hostPeerId !== claim.predecessor ||
      roster.payload.roomId !== roomId
    )
      return;
    if (
      close !== undefined &&
      (close.signer !== claim.predecessor ||
        close.payload.reason !== 'host-left' ||
        close.payload.roomId !== roomId ||
        close.payload.hostEpoch !== claim.predecessorEpoch ||
        roster.payload.exclusionSeq < close.payload.exclusionSeq)
    )
      return;
    if (
      payload.hostEpoch !== claim.predecessorEpoch + 1 ||
      roster.payload.hostEpoch !== claim.predecessorEpoch
    )
      return;
    if (successorAt(roster.payload.members, claim.predecessor, claim.rank) !== signer) return;

    let predecessorRecord: HostRecord | null = null;
    let competitor: HostRecord | null = null;
    let earlierGeneration = false;
    for (const record of [entry, tombstone]) {
      if (record === undefined) continue;
      if (record.hostPeerId === claim.predecessor && record.hostEpoch === claim.predecessorEpoch) {
        predecessorRecord = record;
        continue;
      }
      if (
        record.hostEpoch === payload.hostEpoch &&
        record.succession?.predecessor === claim.predecessor &&
        record.succession.predecessorEpoch === claim.predecessorEpoch
      ) {
        competitor ??= record;
        continue;
      }
      if (record.hostEpoch >= claim.predecessorEpoch) return;
      earlierGeneration = true;
    }
    // 早於前任世代的紀錄只在本表同時記載前任本人時略過。
    if (earlierGeneration && predecessorRecord === null) return;
    if (predecessorRecord !== null) {
      if (roster.payload.exclusionSeq < predecessorRecord.exclusionSeq) return;
      if (close !== undefined && close.timestamp < predecessorRecord.lastHostAnnounceAt) return;
      if (predecessorRecord === entry && isLive(entry, now) && close === undefined) return;
      for (let rank = 1; rank < claim.rank; rank++) {
        const earlier = successorAt(roster.payload.members, claim.predecessor, rank)!;
        if (earlier === this.localPeerId) continue;
        const lease = predecessorRecord.leases.get(earlier);
        if (lease !== undefined && isLive(lease, now)) return;
      }
    }
    const digest = rosterDigest(roster.payload);
    const candidate = {
      rosterSeq: roster.payload.rosterSeq,
      rosterDigest: digest,
      rank: claim.rank,
    };
    if (competitor?.succession && !succeeds(candidate, competitor.succession)) return;
    if (verifyEmbeddedSigned(roster) === null) return;
    if (close !== undefined && verifyEmbeddedSigned(close) === null) return;
    if (!this.reserveRoomSlot(roomId, now)) return;

    const closedAt = close?.timestamp ?? Number.NEGATIVE_INFINITY;
    if (predecessorRecord !== null)
      predecessorRecord.exclusionSeq = Math.max(
        predecessorRecord.exclusionSeq,
        roster.payload.exclusionSeq,
        close?.payload.exclusionSeq ?? 0,
      );
    let recordLastTimestamp = Number.NEGATIVE_INFINITY;
    if (predecessorRecord !== null && predecessorRecord === tombstone) {
      tombstone.lastHostTimestamp = Math.max(tombstone.lastHostTimestamp, closedAt);
      recordLastTimestamp = tombstone.lastHostTimestamp;
    } else if (predecessorRecord !== null) {
      recordLastTimestamp = predecessorRecord.lastHostAnnounceAt;
    }
    const predecessorLastTimestamp = Math.max(
      recordLastTimestamp,
      closedAt,
      competitor?.succession?.predecessorLastTimestamp ?? Number.NEGATIVE_INFINITY,
    );
    if (entry !== undefined) {
      if (entry === predecessorRecord)
        this.entryToTombstone(roomId, entry, close?.timestamp ?? null, now);
      else this.dropEntry(roomId, entry);
    }
    this.putEntry(
      roomId,
      newEntry(
        announcement,
        {
          predecessor: claim.predecessor,
          predecessorEpoch: claim.predecessorEpoch,
          ...candidate,
          exclusionSeq: roster.payload.exclusionSeq,
          members: [...roster.payload.members],
          predecessorLastTimestamp,
        },
        now,
      ),
    );
    this.notify();
  }

  /**
   * 墓碑本人或繼任前任本人在同一世代回來：移除以他為前任的繼任項目並恢復房主。有墓碑時沿用墓碑
   * 的成員租約：未到期者發出加入事件，已到期者直接捨棄。移出序號取公告、墓碑與被移除的繼任項目的
   * 名冊三者所載的最大值。
   */
  private restoreHost(
    roomId: RoomId,
    announcement: RoomAnnouncement,
    tombstone: RoomTombstone | null,
    entry: RoomEntry | undefined,
    now: number,
  ): void {
    if (entry === undefined && !this.reserveRoomSlot(roomId, now)) return;
    if (entry !== undefined) this.dropEntry(roomId, entry);
    if (tombstone !== null) this.deleteTombstone(roomId);
    const leases = tombstone?.leases ?? new Map<PeerId, LeaseRecord>();
    for (const [peerId, lease] of leases)
      if (!isLive(lease, now)) {
        leases.delete(peerId);
        this.associationDirty.add(peerId);
      }
    this.putEntry(roomId, {
      announcement,
      expiresAt: expiryOf(announcement, now),
      receivedAt: now,
      seq: 0,
      hostPeerId: announcement.payload.hostPeerId,
      hostEpoch: announcement.payload.hostEpoch,
      exclusionSeq: Math.max(
        announcement.payload.exclusionSeq,
        tombstone?.exclusionSeq ?? 0,
        entry?.succession?.exclusionSeq ?? 0,
      ),
      lastHostAnnounceAt: announcement.timestamp,
      // 同一房主世代從墓碑恢復時沿用墓碑記下的送達路徑。
      announceReceipt: {
        receivedAt: now,
        viaGossip: tombstone?.announceReceipt.viaGossip ?? false,
        viaSignaling: tombstone?.announceReceipt.viaSignaling ?? false,
      },
      leases,
      succession: tombstone?.succession ?? null,
      corroborated: tombstone?.corroborated ?? false,
    });
    for (const peerId of leases.keys()) this.notifyJoined(roomId, peerId);
    this.notify();
  }

  /**
   * 繼任者的墓碑記載的前任本人在同一世代回來：移除該墓碑並恢復前任為房主。墓碑內寫給繼任者世代的
   * 成員租約不沿用，恢復的項目沒有成員租約、不帶繼任紀錄、未佐證；移出序號取公告與墓碑繼任紀錄
   * 兩者較大者。
   */
  private revokeSuccessorTombstone(
    roomId: RoomId,
    announcement: RoomAnnouncement,
    tombstone: RoomTombstone,
    now: number,
  ): void {
    if (!this.reserveRoomSlot(roomId, now)) return;
    this.deleteTombstone(roomId);
    const entry = newEntry(announcement, null, now);
    entry.exclusionSeq = Math.max(entry.exclusionSeq, tombstone.succession?.exclusionSeq ?? 0);
    this.putEntry(roomId, entry);
    this.notify();
  }

  /** 成員租約：先套用跨房的身分唯一性，再套用房內名額。寫給墓碑世代的租約保存在墓碑內。 */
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
   * 公告處理完之後，取出寫給該房號目前項目的房主與世代的暫存租約，依收到先後以一般租約的規則寫入；
   * 其他暫存保留。
   */
  private applyPendingLeases(roomId: RoomId, now: number): void {
    const held = this.prunePendingLeases(roomId, now);
    const entry = this.rooms.get(roomId);
    if (entry === undefined || held.length === 0) return;
    const matching = held.filter(
      (pending) =>
        pending.signed.payload.hostPeerId === entry.hostPeerId &&
        pending.signed.payload.hostEpoch === entry.hostEpoch,
    );
    if (matching.length === 0) return;
    for (const pending of matching) held.splice(held.indexOf(pending), 1);
    if (held.length === 0) this.pendingLeases.delete(roomId);
    for (const pending of matching) this.handlePresence(pending.signed, now);
  }

  /**
   * 成員離開：移除該成員寫給訊息所指房主世代（目前項目或墓碑）、時戳不晚於離開訊息的租約，移除的是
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
   * 發出離開事件；墓碑的房主與世代相符、時戳不早於其最後公告時更新墓碑的最後時戳。兩種情況的移出
   * 序號都取紀錄與關房所載兩者較大者，墓碑記下時戳最大的一則關房。訊息本身記為簽署者在此房號的離開
   * 紀錄。
   */
  private handleClose(message: SignedPayload<RoomClosePayload>, now: number): void {
    const { payload } = message;
    const signer = message.signer;
    this.noteDeparture(signer, payload.roomId, message.timestamp, now);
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
    const tombstone = this.liveTombstone(payload.roomId, now);
    if (
      tombstone !== undefined &&
      tombstone.hostPeerId === signer &&
      tombstone.hostEpoch === payload.hostEpoch &&
      message.timestamp >= tombstone.lastHostAnnounceAt
    ) {
      tombstone.lastHostTimestamp = Math.max(tombstone.lastHostTimestamp, message.timestamp);
      tombstone.exclusionSeq = Math.max(tombstone.exclusionSeq, payload.exclusionSeq);
      if (tombstone.close === null || message.timestamp >= tombstone.close.timestamp)
        tombstone.close = message;
    }
  }

  /** 租約寫給的房主世代在本表的紀錄：目前項目（active）或墓碑；都不符時回傳 null。 */
  private hostRecordFor(
    roomId: RoomId,
    hostPeerId: PeerId,
    hostEpoch: number,
    now: number,
  ): { record: HostRecord; active: boolean } | null {
    const entry = this.rooms.get(roomId);
    if (entry !== undefined && entry.hostPeerId === hostPeerId && entry.hostEpoch === hostEpoch)
      return { record: entry, active: true };
    const tombstone = this.liveTombstone(roomId, now);
    if (
      tombstone !== undefined &&
      tombstone.hostPeerId === hostPeerId &&
      tombstone.hostEpoch === hostEpoch
    )
      return { record: tombstone, active: false };
    return null;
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

  /** 此身分在目前關聯的房號有房主項目、成員租約或墓碑紀錄。 */
  private hasAssociation(peerId: PeerId, mark: IdentityMark): boolean {
    if (mark.activeRoomId === null) return false;
    for (const record of [
      this.rooms.get(mark.activeRoomId),
      this.tombstones.get(mark.activeRoomId),
    ])
      if (record !== undefined && (record.hostPeerId === peerId || record.leases.has(peerId)))
        return true;
    return false;
  }

  /**
   * 此身分在另一房有較新的紀錄：房主項目視同房主簽署的關房轉為墓碑，成員租約移除並發出離開事件，
   * 墓碑內的紀錄移除或標記為已被取代。
   */
  private releaseAssociation(peerId: PeerId, roomId: RoomId, timestamp: number, now: number): void {
    const entry = this.rooms.get(roomId);
    if (entry !== undefined) {
      if (entry.hostPeerId === peerId) {
        this.entryToTombstone(roomId, entry, timestamp, now);
        this.notify();
      } else if (this.deleteLease(entry, peerId)) {
        this.notifyLeft(roomId, peerId);
      }
    }
    const tombstone = this.tombstones.get(roomId);
    if (tombstone === undefined) return;
    if (tombstone.hostPeerId === peerId)
      tombstone.lastHostTimestamp = Math.max(tombstone.lastHostTimestamp, timestamp);
    else this.deleteLease(tombstone, peerId);
  }

  /**
   * 房間項目轉為墓碑：每筆成員租約發出離開事件後移入墓碑；closedAt 為關房或取代紀錄的簽署時戳。
   * 墓碑從項目到期時間與本機牆鐘兩者較早的時間起保留。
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
    this.setTombstone(roomId, {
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
      retainedUntil: Math.min(now, entry.expiresAt) + ROOM_TOMBSTONE_RETENTION_MS,
      seq: 0,
    });
  }

  /** 移除房間項目且不留墓碑，每筆成員租約發出離開事件。 */
  private dropEntry(roomId: RoomId, entry: RoomEntry): void {
    this.rooms.delete(roomId);
    this.markRecordDirty(entry);
    for (const peerId of entry.leases.keys()) this.notifyLeft(roomId, peerId);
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

/** 由已接受的公告建立沒有成員租約的房間項目。 */
function newEntry(
  announcement: RoomAnnouncement,
  succession: SuccessionRecord | null,
  receivedAt: number,
): RoomEntry {
  return {
    announcement,
    expiresAt: expiryOf(announcement, receivedAt),
    receivedAt,
    seq: 0,
    hostPeerId: announcement.payload.hostPeerId,
    hostEpoch: announcement.payload.hostEpoch,
    exclusionSeq: announcement.payload.exclusionSeq,
    lastHostAnnounceAt: announcement.timestamp,
    announceReceipt: { receivedAt, viaGossip: false, viaSignaling: false },
    leases: new Map(),
    succession,
    corroborated: false,
  };
}

/**
 * 繼任紀錄以公告者為前任、與公告同一世代，且公告的時戳晚於接受該繼任時前任最後已知的簽署時戳。
 */
function succeededFrom(
  succession: SuccessionRecord | null,
  announcement: RoomAnnouncement,
): boolean {
  return (
    succession !== null &&
    succession.predecessor === announcement.payload.hostPeerId &&
    succession.predecessorEpoch === announcement.payload.hostEpoch &&
    announcement.timestamp > succession.predecessorLastTimestamp
  );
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
 * 同一前任世代的兩份繼任證明：名冊序號較大者勝；序號相同而名冊相同時順位較小者勝；序號相同而
 * 名冊不同時名冊摘要字典序較小者勝。
 */
function succeeds(
  candidate: Pick<SuccessionRecord, 'rosterSeq' | 'rosterDigest' | 'rank'>,
  current: SuccessionRecord,
): boolean {
  if (candidate.rosterSeq !== current.rosterSeq) return candidate.rosterSeq > current.rosterSeq;
  if (candidate.rosterDigest === current.rosterDigest) return candidate.rank < current.rank;
  return candidate.rosterDigest < current.rosterDigest;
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

/**
 * 每間房暫存租約的筆數上限：一間房未佐證、不在繼任名冊上的成員租約名額（`ROOM_PRESENCE_MAX_PEERS`）。
 * 只有本機開啟中的房間暫存，其他房間的租約不佔名額；超過時捨棄這間房最早收到的一筆。
 */
export const ROOM_PENDING_LEASES_MAX = ROOM_PRESENCE_MAX_PEERS;
