import type { PeerId, SignedPayload, Unsubscribe } from '@open4wd/interfaces';
import {
  RoomDiscoveryTable,
  ROOM_PRESENCE_LEASE_TTL_MS,
  ROOM_REANNOUNCE_INTERVAL_MS,
} from './room-discovery';
import type { RoomTopicPayload } from './topics';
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
  readonly hostDetails?: {
    readonly signalingEndpoint: string | null;
    readonly clientVersion: string;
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
 * announcement 決定。週期與回前景刷新發布失敗時不拋出，由下一次刷新重送。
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

  /** 使用 open 工廠建立，確保首次租約失敗時能完整釋放訂閱與計時器。 */
  private constructor(
    /** room、身分、subscriber 與可選 host 公告來源。 */
    private readonly input: GossipRoomPresenceInput,
  ) {
    this.timers = input.timers ?? DEFAULT_TIMERS;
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

  /** 開啟房間 presence topic、發布本機公告並開始追蹤遠端成員。 */
  static async open(input: GossipRoomPresenceInput): Promise<GossipRoomPresence> {
    const presence = new GossipRoomPresence(input);
    try {
      await presence.refresh(true);
      return presence;
    } catch (error) {
      presence.closed = true;
      presence.timers.clearInterval(presence.interval);
      presence.unsubscribeVisibility();
      presence.unsubscribePageHide();
      presence.unsubscribe();
      throw error;
    }
  }

  get peers(): readonly PeerId[] {
    return this.input.table.peerIds(this.input.roomId);
  }

  /** 訂閱新成員加入目前房間的事件並回傳解除監聽函式。 */
  onPeerJoined(handler: (peer: PeerId) => void): Unsubscribe {
    return this.input.table.onPeerJoined(this.input.roomId, handler);
  }

  /** 訂閱成員離開或 presence 過期事件並回傳解除監聽函式。 */
  onPeerLeft(handler: (peer: PeerId) => void): Unsubscribe {
    return this.input.table.onPeerLeft(this.input.roomId, handler);
  }

  /** 停止公告、解除 topic 訂閱並清除目前房間的成員狀態。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.timers.clearInterval(this.interval);
    this.unsubscribeVisibility();
    this.unsubscribePageHide();
    try {
      // 之前的刷新發布失敗時，離開或關房訊息照常送出。
      await this.pending.catch(() => undefined);
      const payload: RoomTopicPayload =
        this.input.hostDetails === undefined
          ? {
              type: 'room-presence-left',
              roomId: this.input.roomId,
              peerId: this.input.localPeerId,
              hostPeerId: this.input.hostPeerId,
            }
          : {
              type: 'room-close',
              roomId: this.input.roomId,
              reason: 'host-left',
            };
      this.input.table.handleMessage(await this.publishOrKeepLocal(payload));
    } finally {
      this.unsubscribe();
    }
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
        this.input.table.handleMessage(
          await this.publishOrKeepLocal({
            type: 'room-presence-left',
            roomId: this.input.roomId,
            peerId: this.input.localPeerId,
            hostPeerId: this.input.hostPeerId,
          }),
        );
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
        const payload: RoomTopicPayload =
          host === undefined
            ? {
                type: 'room-presence',
                roomId: this.input.roomId,
                peerId: this.input.localPeerId,
                hostPeerId: this.input.hostPeerId,
                ttl: ROOM_PRESENCE_LEASE_TTL_MS,
              }
            : {
                type: 'room-announce',
                roomId: this.input.roomId,
                hostPeerId: this.input.hostPeerId,
                signalingEndpoint: host.signalingEndpoint,
                gossipSignaling: true,
                clientVersion: host.clientVersion,
                ...host.snapshot(),
                startsAt: (this.input.now ?? Date.now)(),
                ttl: ROOM_PRESENCE_LEASE_TTL_MS,
              };
        this.input.table.handleMessage(await this.publishOrKeepLocal(payload));
      });
    return this.pending;
  }
}
