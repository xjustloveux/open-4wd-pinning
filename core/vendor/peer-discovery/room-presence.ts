import type { PeerId, SignedPayload, Unsubscribe } from '@open4wd/interfaces';
import {
  RoomDiscoveryTable,
  ROOM_PRESENCE_LEASE_TTL_MS,
  ROOM_REANNOUNCE_INTERVAL_MS,
} from './room-discovery';
import {
  bytesToBase64Url,
  embedSigned,
  type RoomHostAckPayload,
  type RoomSuccessionRosterPayload,
} from './room-succession';
import {
  ROOM_ADMISSION_ATTEMPT_BYTES,
  type RoomClosePayload,
  type RoomPresenceLeftPayload,
  type RoomSuccessionClaim,
  type RoomTopicPayload,
} from './topics';
import { NoTopicSubscribersError, type TopicSubscriber } from './topic-subscriber';
import type { RoomId } from '../room-identity';

/** GossipRoomPresence 的可測試週期計時器埠。 */
export interface RoomPresenceTimers {
  setInterval(handler: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

/** 啟動 host 公告或 joiner presence 租約所需的完整 context。 */
export interface GossipRoomPresenceInput {
  readonly subscriber: Pick<TopicSubscriber, 'subscribe' | 'publishSigned' | 'topics'>;
  readonly table: RoomDiscoveryTable;
  readonly roomId: RoomId;
  readonly localPeerId: PeerId;
  readonly hostPeerId: PeerId;
  /** 公告的房主世代，或成員租約寫給的房主世代。 */
  readonly hostEpoch: number;
  /** 成員租約的入房嘗試識別；省略時開啟時產生一個新的識別。房主不使用。 */
  readonly admissionAttempt?: string;
  readonly hostDetails?: {
    readonly signalingEndpoint: string | null;
    readonly clientVersion: string;
    /** 每次公告與關房時取得目前的移出序號；省略時為 0。 */
    readonly exclusionSeq?: () => number;
    /** 繼任者在這個世代的每則公告都附上的繼任證明；世代為 0 時省略。 */
    readonly succession?: RoomSuccessionClaim;
    /**
     * 每次公告時取得房主最新的已簽繼任名冊；沒有時回傳 null。名冊的移出序號等於公告的移出序號時，
     * 公告附上這份名冊。
     */
    readonly roster?: () => SignedPayload<RoomSuccessionRosterPayload> | null;
    /** 每次公告時取得附帶的房主承認；空陣列或省略時不附。 */
    readonly acks?: () => readonly SignedPayload<RoomHostAckPayload>[];
    readonly snapshot: () => Pick<
      Extract<RoomTopicPayload, { type: 'room-announce' }>,
      | 'trackId'
      | 'playerCount'
      | 'maxPlayers'
      | 'visibility'
      | 'quickMatchEnabled'
      | 'participantPasswordRequired'
      | 'state'
      | 'ratingAnchorX1000'
    >;
  };
  readonly now?: () => number;
  readonly timers?: RoomPresenceTimers;
  readonly onVisibilityChange?: (handler: (visible: boolean) => void) => Unsubscribe;
  /** 頁面離開的通知來源；省略＝不監聽。 */
  readonly onPageHide?: (handler: () => void) => Unsubscribe;
}

const DEFAULT_TIMERS: RoomPresenceTimers = {
  setInterval: (handler, milliseconds) => globalThis.setInterval(handler, milliseconds),
  clearInterval: (handle) =>
    globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
};

/** 產生新的入房嘗試識別：16 個隨機位元組的正規、不補位 base64url。 */
export function createAdmissionAttempt(
  random: (length: number) => Uint8Array = (length) =>
    globalThis.crypto.getRandomValues(new Uint8Array(length)),
): string {
  return bytesToBase64Url(random(ROOM_ADMISSION_ATTEMPT_BYTES));
}

function onBrowserVisibilityChange(handler: (visible: boolean) => void): Unsubscribe {
  if (typeof document === 'undefined') return () => undefined;
  const listener = (): void => handler(document.visibilityState === 'visible');
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

/**
 * 房間 joiner 的 Gossip presence 租約。建立時立即發布、週期計時器每次觸發都刷新（30 秒間隔）、
 * 回前景時距上一次刷新滿 30 秒才補刷新（成員離開頁面後到下一次刷新之前的回前景不受此限），關閉時發布
 * signed leave，成員離開頁面時也發布；房主身分與排序一律由已驗簽的 RoomDiscoveryTable
 * announcement 決定。公告與租約都帶房主世代；成員租約沿用同一個入房嘗試識別，敲門時換成新的識別。
 * 本機發布的房主公告與成員租約在本機發現表記為已佐證。週期與回前景刷新發布失敗時不拋出，由下一次
 * 刷新重送；連續失敗的起點由 failingSince 回報。
 */
export class GossipRoomPresence {
  /** 管理週期刷新工作的計時器實作。 */
  private readonly timers: RoomPresenceTimers;
  /** 解除 rooms topic 接收訂閱的回呼。 */
  private readonly unsubscribe: Unsubscribe;
  /** 解除瀏覽器前景狀態監聽的回呼。 */
  private readonly unsubscribeVisibility: Unsubscribe;
  /** 解除頁面離開監聽的回呼。 */
  private readonly unsubscribePageHide: Unsubscribe;
  /** 週期重發租約的 interval handle。 */
  private readonly interval: unknown;
  /** 序列化中的發布尾端，避免 refresh 彼此越序。 */
  private pending: Promise<void> = Promise.resolve();
  /** 回前景刷新可再次送出租約的最早時間（上一次刷新時間＋30 秒）。 */
  private nextRefreshAt = Number.NEGATIVE_INFINITY;
  /** 關閉後阻止任何新發布的生命週期旗標。 */
  private closed = false;
  /** 第一次 close 的結果；重複呼叫回傳同一份。 */
  private closing: Promise<
    SignedPayload<RoomClosePayload> | SignedPayload<RoomPresenceLeftPayload>
  > | null = null;
  /** 成員租約目前的入房嘗試識別；`knock` 換成新的識別。 */
  private admissionAttempt: string;
  /** 目前這一連串公告或租約發布失敗中第一次失敗的時間；最近一次發布成功時為 null。 */
  private publishFailingSince: number | null = null;

  /** 使用 open 工廠建立，確保首次租約失敗時能完整釋放訂閱與計時器。 */
  private constructor(
    /** room、身分、subscriber 與可選 host 公告來源。 */
    private readonly input: GossipRoomPresenceInput,
  ) {
    this.timers = input.timers ?? DEFAULT_TIMERS;
    this.admissionAttempt = input.admissionAttempt ?? createAdmissionAttempt();
    this.unsubscribe = input.subscriber.subscribe<RoomTopicPayload>(
      input.subscriber.topics.rooms,
      (message) => input.table.handleMessage(message),
    );
    this.interval = this.timers.setInterval(() => {
      this.refresh(true).catch(() => undefined);
    }, ROOM_REANNOUNCE_INTERVAL_MS);
    this.unsubscribeVisibility = (input.onVisibilityChange ?? onBrowserVisibilityChange)(
      (visible) => {
        if (visible) this.refresh().catch(() => undefined);
      },
    );
    this.unsubscribePageHide =
      input.onPageHide?.(() => {
        this.announceDeparture().catch(() => undefined);
      }) ?? ((): void => undefined);
  }

  /**
   * 開啟房間 presence topic、發布本機公告並開始追蹤遠端成員。首次發布失敗時逐項釋放計時器與各項監聽，
   * 每一項各自執行，開啟以首次發布的錯誤失敗。
   */
  static async open(input: GossipRoomPresenceInput): Promise<GossipRoomPresence> {
    const presence = new GossipRoomPresence(input);
    try {
      await presence.refresh(true);
      return presence;
    } catch (error) {
      presence.closed = true;
      const releases: readonly (() => void)[] = [
        () => presence.timers.clearInterval(presence.interval),
        presence.unsubscribeVisibility,
        presence.unsubscribePageHide,
        presence.unsubscribe,
      ];
      for (const release of releases) {
        try {
          release();
        } catch {
          // 釋放的錯誤不取代首次發布的錯誤。
        }
      }
      throw error;
    }
  }

  get peers(): readonly PeerId[] {
    return this.input.table.peerIds(this.input.roomId);
  }

  /**
   * 公告或租約的發布（開啟、週期刷新、回前景刷新、房主立即重發與敲門）連續失敗時，這一連串失敗中第一次失敗的時間；
   * 最近一次發布成功時為 null。發布拋出錯誤算失敗；rooms topic 沒有遠端訂閱者算成功。
   */
  failingSince(): number | null {
    return this.publishFailingSince;
  }

  /** 訂閱新成員加入目前房間的事件並回傳解除監聽函式。 */
  onPeerJoined(handler: (peer: PeerId) => void): Unsubscribe {
    return this.input.table.onPeerJoined(this.input.roomId, handler);
  }

  /** 訂閱成員離開或 presence 過期事件並回傳解除監聽函式。 */
  onPeerLeft(handler: (peer: PeerId) => void): Unsubscribe {
    return this.input.table.onPeerLeft(this.input.roomId, handler);
  }

  /**
   * 停止公告、解除 topic 訂閱並清除目前房間的成員狀態；回傳已簽的關房（房主）或離開（成員）
   * envelope。房主的關房原因取 reason（省略時為 host-left），原因為 host-yielded 時必附讓位對象；成員不看這
   * 兩個參數。重複呼叫回傳第一次
   * 呼叫的結果。
   */
  close(
    reason: 'host-left' | 'room-closed' | 'host-yielded' = 'host-left',
    yieldedTo?: RoomClosePayload['yieldedTo'],
  ): Promise<SignedPayload<RoomClosePayload> | SignedPayload<RoomPresenceLeftPayload>> {
    if (this.closing !== null) return this.closing;
    this.closed = true;
    this.timers.clearInterval(this.interval);
    this.unsubscribeVisibility();
    this.unsubscribePageHide();
    this.closing = (async () => {
      try {
        // 之前的刷新發布失敗時，離開或關房訊息照常送出。
        await this.pending.catch(() => undefined);
        const payload: RoomClosePayload | RoomPresenceLeftPayload =
          this.input.hostDetails === undefined
            ? this.leftPayload()
            : {
                type: 'room-close',
                roomId: this.input.roomId,
                reason,
                hostEpoch: this.input.hostEpoch,
                exclusionSeq: this.input.hostDetails.exclusionSeq?.() ?? 0,
                ...(yieldedTo === undefined ? {} : { yieldedTo }),
              };
        const signed = await this.publishOrKeepLocal(payload);
        this.input.table.handleMessage(signed);
        return signed as SignedPayload<RoomClosePayload> | SignedPayload<RoomPresenceLeftPayload>;
      } finally {
        this.unsubscribe();
      }
    })();
    return this.closing;
  }

  /**
   * 成員以新的入房嘗試識別立即重發租約（敲門），之後的刷新沿用新的識別；房主或已關閉時不發布。
   * 發布排在進行中的刷新之後，失敗時拋出，由下一次刷新重送。
   */
  knock(): Promise<void> {
    if (this.closed || this.input.hostDetails !== undefined) return Promise.resolve();
    this.admissionAttempt = createAdmissionAttempt();
    return this.refresh(true);
  }

  /**
   * 房主立即重發一次公告，不等週期計時器；成員或已關閉時不發布。發布排在進行中的刷新之後，失敗時
   * 拋出，由下一次刷新重送。
   */
  reannounce(): Promise<void> {
    if (this.closed || this.input.hostDetails === undefined) return Promise.resolve();
    return this.refresh(true);
  }

  /** 停止公告與刷新並解除 topic 訂閱，不發布關房或離開訊息。重複呼叫或關閉後呼叫不做任何事。 */
  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.timers.clearInterval(this.interval);
    this.unsubscribeVisibility();
    this.unsubscribePageHide();
    this.unsubscribe();
  }

  /** 成員撤銷寫給目前房主世代的租約。 */
  private leftPayload(): RoomPresenceLeftPayload {
    return {
      type: 'room-presence-left',
      roomId: this.input.roomId,
      peerId: this.input.localPeerId,
      hostPeerId: this.input.hostPeerId,
      hostEpoch: this.input.hostEpoch,
    };
  }

  /**
   * 頁面離開時由成員發布 signed leave，租約週期與訂閱保留：到下一次刷新之前的回前景立即重新發布
   * 租約，週期計時器也照常刷新。房主不發布任何訊息。發布排在進行中的刷新之後。
   */
  private announceDeparture(): Promise<void> {
    if (this.closed || this.input.hostDetails !== undefined) return Promise.resolve();
    this.nextRefreshAt = Number.NEGATIVE_INFINITY;
    this.pending = this.pending
      .catch(() => undefined)
      .then(async () => {
        if (this.closed) return;
        this.input.table.handleMessage(await this.publishOrKeepLocal(this.leftPayload()));
      });
    return this.pending;
  }

  /**
   * 發布 payload 並回傳已簽 envelope，由呼叫端寫入 discovery table。rooms topic 沒有遠端訂閱者時
   * 回傳未送出的同一份 envelope：公告與租約由下一次定期刷新送達之後的訂閱者；關房與離開訊息
   * 不會送出，只更新本機的 discovery table。
   */
  private async publishOrKeepLocal(
    payload: RoomTopicPayload,
  ): Promise<SignedPayload<RoomTopicPayload>> {
    try {
      return await this.input.subscriber.publishSigned<RoomTopicPayload>(
        this.input.subscriber.topics.rooms,
        payload,
      );
    } catch (error) {
      if (error instanceof NoTopicSubscribersError)
        return error.signed as SignedPayload<RoomTopicPayload>;
      throw error;
    }
  }

  /**
   * 依角色發布新租約並將本機 optimistic copy 送入 discovery table。
   * @param force 為 true 時一律發布（週期計時器與首次開啟）；false 時距上一次刷新未滿 30 秒即不發布，
   *   回傳目前的發布尾端（回前景）。
   */
  private refresh(force = false): Promise<void> {
    if (this.closed) return this.pending;
    const requestedAt = (this.input.now ?? Date.now)();
    if (!force && requestedAt < this.nextRefreshAt) return this.pending;
    this.nextRefreshAt = requestedAt + ROOM_REANNOUNCE_INTERVAL_MS;
    this.pending = this.pending
      .catch(() => undefined)
      .then(async () => {
        if (this.closed) return;
        const host = this.input.hostDetails;
        const exclusionSeq = host?.exclusionSeq?.() ?? 0;
        const roster = host?.roster?.() ?? null;
        const acks = host?.acks?.() ?? [];
        const payload: RoomTopicPayload =
          host === undefined
            ? {
                type: 'room-presence',
                roomId: this.input.roomId,
                peerId: this.input.localPeerId,
                hostPeerId: this.input.hostPeerId,
                hostEpoch: this.input.hostEpoch,
                admissionAttempt: this.admissionAttempt,
                ttl: ROOM_PRESENCE_LEASE_TTL_MS,
              }
            : {
                type: 'room-announce',
                roomId: this.input.roomId,
                hostPeerId: this.input.hostPeerId,
                hostEpoch: this.input.hostEpoch,
                exclusionSeq,
                ...(host.succession === undefined ? {} : { succession: host.succession }),
                ...(roster === null || roster.payload.exclusionSeq !== exclusionSeq
                  ? {}
                  : { roster: embedSigned(roster) }),
                ...(acks.length === 0 ? {} : { acks: acks.map((ack) => embedSigned(ack)) }),
                signalingEndpoint: host.signalingEndpoint,
                gossipSignaling: true,
                clientVersion: host.clientVersion,
                ...host.snapshot(),
                startsAt: (this.input.now ?? Date.now)(),
                ttl: ROOM_PRESENCE_LEASE_TTL_MS,
              };
        let published: SignedPayload<RoomTopicPayload>;
        try {
          published = await this.publishOrKeepLocal(payload);
        } catch (error) {
          this.publishFailingSince ??= (this.input.now ?? Date.now)();
          throw error;
        }
        this.publishFailingSince = null;
        this.input.table.handleMessage(published);
        this.input.table.noteCorroborated(this.input.roomId, this.input.localPeerId);
      });
    return this.pending;
  }
}
