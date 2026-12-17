/**
 * GossipSub 簽章收發 glue — 發送＝簽章封裝後上 topic、接收＝額度、格式與驗簽（簽章／時戳
 * ±30s／nonce 防重放）全過才交 handler；畸形訊息靜默丟棄。
 * wire 編碼＝dag-cbor（SignedPayload 含 Uint8Array 欄位，JSON 無法無損往返；
 * dag-cbor 為本專案既有 canonical 序列化）。pubsub 介面比照 libp2p services.pubsub
 * 事件面（接線期直接餵入）；trustedPeers＝呼叫端維護的活引用（大廳＝已連線
 * peers、房間＝成員白名單）。
 *
 * 收訊順序：topic 與 handler → 大小 → 來源正規化 → 每來源額度 → 該類別的全域原始額度 → 解碼
 * → 格式 → 來源等於簽署者 → handler 的驗章前判定 → 該類別的全域驗章額度 → 驗章 → 重放檢查 →
 * 收錄 nonce → handler。每來源額度以底層 gossipsub 驗證過的發布者為鍵，來源送到已訂閱 topic
 * 且通過大小檢查的每一則訊息不論內容是否有效都計入，超過時在解碼與驗章之前丟棄。來源等於簽署者
 * 一步把發布者的 libp2p PeerId 換成同一把 Ed25519 公鑰的 app 層 PeerId 再與 envelope 的 signer
 * 比對；換不出 app 層 PeerId 的來源（其他金鑰型別、格式不合、公鑰不可作為身分、非正規寫法）
 * 丟棄。驗章前判定
 * 沒有任何 handler 接收的訊息不驗章、不計入驗章額度。每來源額度與全域額度都依 topic 類別分開：
 * rooms topic 一份、所有 scope 的 signaling topic 合計一份。每來源額度在 rooms 為
 * TOPIC_RATE_MAX_PER_WINDOW、在 signaling 為 SIGNALING_TOPIC_RATE_MAX_PER_WINDOW，兩類的窗口相同；
 * 全域額度兩份的上限與窗口相同。signaling topic 上寄給其他節點的訊息同樣計入發布者的每來源額度與
 * 全域原始額度，在驗章前判定一步丟棄、不驗章。
 */
import * as dagCbor from '@ipld/dag-cbor';
import type { PeerId, SignedPayload } from '@open4wd/interfaces';
import { Network, Protocol } from '@open4wd/system-constants';
import { verifyP2PMessageAuthenticity } from '../security';
import { appPeerIdFromLibp2pPeerId } from './identity';
import { TopicRateLimiter } from './rate-limiter';
import { GossipGlobalAdmission, SourceNonceRegistry } from './source-admission';
import type { Topic, TopicNamespace } from './topics';

/** libp2p pubsub 服務的最小面（接線期以真實例餵入、測試以假件） */
export interface PubSubLike {
  /** @param topic 要加入的正式 topic。 */
  subscribe(topic: string): void;
  /** @param topic 要離開的正式 topic。 */
  unsubscribe?(topic: string): void;
  /**
   * @returns pubsub 服務啟動中時為 true；libp2p gossipsub 提供此方法，停止時清空全部訂閱，未啟動時
   *   unsubscribe 拋錯。
   */
  isStarted?(): boolean;
  /**
   * @param topic 目的 topic。
   * @param data dag-cbor bytes。
   * @param sourceHint 記憶體測試 adapter 用的來源提示；真實 libp2p 會忽略並自行驗證來源。
   * @returns 發送完成或 void。
   */
  publish(topic: string, data: Uint8Array, sourceHint?: PeerId): void | Promise<unknown>;
  /**
   * @param topic 正式 topic。
   * @returns 目前已知訂閱該 topic 的遠端 peers；libp2p gossipsub 提供此方法。
   */
  getSubscribers?(topic: string): readonly unknown[];
  /** @param type 固定為 message。 @param listener 訊息 listener。 */
  addEventListener(
    type: 'message',
    listener: (event: { detail: PubSubMessageDetail }) => void,
  ): void;
  /** @param type 固定為 message。 @param listener 原先註冊的 listener。 */
  removeEventListener?(
    type: 'message',
    listener: (event: { detail: PubSubMessageDetail }) => void,
  ): void;
}

/**
 * GossipSub 已驗證的訊息來源：libp2p PeerId 物件，`toString()` 給出 multihash base58btc 表示。
 */
export interface PubSubMessageSource {
  /** @returns libp2p PeerId 的字串表示。 */
  toString(): string;
}

/** PubSub message event 的 admission 所需最小欄位。 */
export interface PubSubMessageDetail {
  topic: string;
  data: Uint8Array;
  from: PubSubMessageSource;
}

/** 簽章器最小面（Open4wdKeyManager.signPayload 直接符合） */
export interface PayloadSigner {
  /** @param payload 要簽章的 payload。 @returns 含時戳、nonce、signer 與簽章的 envelope。 */
  signPayload<T>(payload: T): Promise<SignedPayload<T>>;
}

/**
 * 發布失敗且該 topic 沒有任何已知遠端訂閱者。附帶已簽好的 envelope，呼叫端可照常寫入本機
 * optimistic copy，並等之後的定期發布送達新訂閱者。
 */
export class NoTopicSubscribersError<T = unknown> extends Error {
  /**
   * @param topic 發布目標 topic。
   * @param signed 已簽章、沒有送達任何遠端 peer 的 envelope。
   * @param cause pubsub 原始錯誤。
   */
  constructor(
    readonly topic: string,
    readonly signed: SignedPayload<T>,
    cause: unknown,
  ) {
    super('gossip topic has no subscribers', { cause });
    this.name = 'NoTopicSubscribersError';
  }
}

/** 覆寫 per-source 額度容量的測試／部署選項。 */
export interface TopicSubscriberOptions {
  /** 測試／特殊部署覆寫；省略採正式常數。 */
  rateWindowMs?: number;
  /** rooms topic 每來源每窗口上限；測試／特殊部署覆寫，省略採正式常數。 */
  roomsRateMaxPerWindow?: number;
  /** 所有 scope 的 signaling topic 合計的每來源每窗口上限；測試／特殊部署覆寫，省略採正式常數。 */
  signalingRateMaxPerWindow?: number;
  /** 每一類 topic 各自同時追蹤的來源計數上限。 */
  rateMaxCounters?: number;
}

/** 單一 handler 訂閱 topic 時的選項。 */
export interface TopicSubscriptionOptions<T> {
  /**
   * 驗章前以已通過格式檢查、來源等於簽署者的 payload 判定此 handler 是否接收；省略時一律接收，
   * 判定拋出例外時視為不接收，例外不傳出收訊流程。topic 上沒有任何 handler 接收的訊息不驗章、
   * 不計入驗章額度；驗章通過的訊息只交給判定接收的 handler。同一函式每次 subscribe 各算一筆。
   */
  readonly acceptsBeforeVerification?: (payload: T) => boolean;
}

/** GossipSub 的 topic allowlist、schema、簽章、重放與限流 admission boundary。 */
export class TopicSubscriber {
  /** 按 authenticated transport source 分隔的 replay nonce registry。 */
  private readonly nonceRegistry: SourceNonceRegistry;
  /** rooms topic 解碼前按底層驗證過的來源計的訊息配額。 */
  private readonly roomsRateLimiter: TopicRateLimiter;
  /** 所有 scope 的 signaling topic 合計、解碼前按底層驗證過的來源計的訊息配額。 */
  private readonly signalingRateLimiter: TopicRateLimiter;
  /** rooms topic 所有來源合計的 bytes/messages/verification 配額。 */
  private readonly roomsAdmission: GossipGlobalAdmission;
  /** 所有 scope 的 signaling topic 所有來源合計的 bytes/messages/verification 配額。 */
  private readonly signalingAdmission: GossipGlobalAdmission;
  /** 每個正式 topic 已註冊的訂閱；每次 subscribe 各佔一筆。 */
  private readonly handlers = new Map<Topic, Set<HandlerEntry>>();
  /** 經 signaling 伺服器直送的 rooms topic 紀錄，按簽署者分隔的 replay nonce registry。 */
  private readonly directNonceRegistry: SourceNonceRegistry;
  /** 經 signaling 伺服器直送的 rooms topic 紀錄按簽署者計的訊息配額（與 rooms topic 同一上限）。 */
  private readonly directRateLimiter: TopicRateLimiter;

  /**
   * 建立 GossipSub admission boundary。
   *
   * @param pubsub libp2p pubsub 服務。
   * @param signer 本機 payload 簽章器。
   * @param trustedPeers 接收端允許的 signer 活引用集合。
   * @param now 本機牆鐘毫秒提供者。
   * @param options 可選的限流上限覆寫。
   */
  constructor(
    /** 真實或測試 pubsub 服務的最小事件與發布介面。 */
    private readonly pubsub: PubSubLike,
    /** 為出向 payload 產生 canonical SignedPayload 的本機 signer。 */
    private readonly signer: PayloadSigner,
    /** 允許接收的 signer 活集合；陌生 signaling provider 可提供驗章型集合。 */
    private readonly trustedPeers: ReadonlySet<PeerId>,
    readonly topics: TopicNamespace,
    /** 驗證訊息時效與 admission 窗口使用的牆鐘。 */
    private readonly now: () => number = Date.now,
    options: TopicSubscriberOptions = {},
  ) {
    this.nonceRegistry = new SourceNonceRegistry(
      now,
      Network.peerDiscovery.GOSSIP_SOURCE_STATES_MAX,
      Network.peerDiscovery.GOSSIP_NONCES_PER_SOURCE_MAX,
    );
    const rateWindowMs = options.rateWindowMs ?? Network.peerDiscovery.TOPIC_RATE_WINDOW_MS;
    const rateMaxCounters =
      options.rateMaxCounters ?? Network.peerDiscovery.TOPIC_RATE_COUNTERS_MAX;
    this.roomsRateLimiter = new TopicRateLimiter(
      now,
      rateWindowMs,
      options.roomsRateMaxPerWindow ?? Network.peerDiscovery.TOPIC_RATE_MAX_PER_WINDOW,
      rateMaxCounters,
    );
    this.signalingRateLimiter = new TopicRateLimiter(
      now,
      rateWindowMs,
      options.signalingRateMaxPerWindow ??
        Network.peerDiscovery.SIGNALING_TOPIC_RATE_MAX_PER_WINDOW,
      rateMaxCounters,
    );
    this.directNonceRegistry = new SourceNonceRegistry(
      now,
      Network.peerDiscovery.GOSSIP_SOURCE_STATES_MAX,
      Network.peerDiscovery.GOSSIP_NONCES_PER_SOURCE_MAX,
    );
    this.directRateLimiter = new TopicRateLimiter(
      now,
      rateWindowMs,
      options.roomsRateMaxPerWindow ?? Network.peerDiscovery.TOPIC_RATE_MAX_PER_WINDOW,
      rateMaxCounters,
    );
    this.roomsAdmission = createGlobalAdmission(now);
    this.signalingAdmission = createGlobalAdmission(now);
    this.pubsub.addEventListener('message', this.handleEvent);
  }

  /**
   * 訂閱正式 topic；handler 只收完整通過 admission、且驗章前判定接收的訊息。
   *
   * @param topic rooms、matchmaking 或 scoped signaling 正式 topic。
   * @param handler 接收已驗簽且已收錄 nonce 的訊息。
   * @param options 選填的驗章前判定。
   * @returns 解除 listener 與 topic 訂閱的函式。
   * @throws topic 不在 allowlist 時拋出 RangeError。
   */
  subscribe<T>(
    topic: string,
    handler: (message: SignedPayload<T>) => void,
    options: TopicSubscriptionOptions<T> = {},
  ): () => void {
    if (!this.topics.isAllowed(topic)) throw new RangeError(`unsupported gossip topic: ${topic}`);
    const existing = this.handlers.get(topic) ?? new Set<HandlerEntry>();
    if (existing.size === 0) this.pubsub.subscribe(topic);
    const entry: HandlerEntry = {
      handler: handler as (message: SignedPayload<unknown>) => void,
      accepts: options.acceptsBeforeVerification as ((payload: unknown) => boolean) | undefined,
    };
    existing.add(entry);
    this.handlers.set(topic, existing);
    return () => {
      const current = this.handlers.get(topic);
      if (current === undefined) return;
      current.delete(entry);
      if (current.size > 0) return;
      this.handlers.delete(topic);
      // 已停止的 pubsub 在停止時清空了全部訂閱：取消訂閱已完成，不呼叫。其餘錯誤照常拋出。
      if (this.pubsub.isStarted?.() === false) return;
      this.pubsub.unsubscribe?.(topic);
    };
  }

  /**
   * 依序執行大小、來源正規化、該類別的每來源額度、該類別的全域原始額度、解碼、schema、來源綁定、
   * 驗章前判定、該類別的全域驗章額度、驗簽與 replay admission。
   */
  private readonly handleEvent = (event: { detail: PubSubMessageDetail }): void => {
    const topic = event.detail.topic;
    if (!this.topics.isAllowed(topic)) return;
    const handlers = this.handlers.get(topic);
    if (handlers === undefined || handlers.size === 0) return;
    if (event.detail.data.byteLength > Network.peerDiscovery.GOSSIP_MESSAGE_MAX_BYTES) return;
    const source = normalizeSource(event.detail.from);
    if (source === null) return;
    const isRooms = topic === this.topics.rooms;
    const rateLimiter = isRooms ? this.roomsRateLimiter : this.signalingRateLimiter;
    if (!rateLimiter.shouldAccept(source, topic)) return;
    const admission = isRooms ? this.roomsAdmission : this.signalingAdmission;
    if (!admission.admitRaw(event.detail.data.byteLength)) return;
    let decoded: unknown;
    try {
      decoded = dagCbor.decode(event.detail.data);
    } catch {
      return; // 畸形編碼＝丟棄
    }
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return;
    const signed = decoded as SignedPayload<unknown>;
    if (!this.topics.isValidPayload(topic, signed.payload)) return;
    if (appPeerIdFromLibp2pPeerId(source) !== signed.signer) return;
    const accepted = [...handlers].filter((entry) => acceptsPayload(entry, signed.payload));
    if (accepted.length === 0) return;
    if (!admission.admitVerification()) return;
    const verified = verifyP2PMessageAuthenticity(signed, this.trustedPeers, this.now);
    if (!verified.ok) return;
    if (this.nonceRegistry.has(source, signed.nonce)) return;
    // nonce 只在驗簽通過後收錄。
    if (!this.nonceRegistry.commit(source, signed.nonce, signed.timestamp)) return;
    for (const entry of accepted) entry.handler(signed);
  };

  /**
   * 經其他連線轉送的已簽訊息：依序檢查 topic、格式、編碼大小上限與驗章（簽章與時戳範圍），與收訊相同；
   * 每來源額度、全域額度與重放檢查由轉送的連線自己的收件額度承擔，這裡不計入也不收錄 nonce。
   *
   * @returns 全部通過時回傳同一則訊息；任一項不符時為 null。
   */
  verifyRelayed<T>(topic: string, signed: SignedPayload<unknown>): SignedPayload<T> | null {
    if (!this.topics.isAllowed(topic)) return null;
    if (typeof signed !== 'object' || signed === null) return null;
    if (!this.topics.isValidPayload(topic, signed.payload)) return null;
    let encoded: Uint8Array;
    try {
      encoded = dagCbor.encode(signed);
    } catch {
      return null;
    }
    if (encoded.byteLength > Network.peerDiscovery.GOSSIP_MESSAGE_MAX_BYTES) return null;
    if (!verifyP2PMessageAuthenticity(signed, this.trustedPeers, this.now).ok) return null;
    return signed as SignedPayload<T>;
  }

  /**
   * 經 signaling 伺服器直送的 rooms topic 紀錄：送出者必須是簽署者本人；依序套用每位簽署者的 rooms topic
   * 額度、`verifyRelayed` 的格式、大小、時效與簽章檢核，以及每位簽署者的 replay nonce 收錄。任一項不
   * 通過回傳 null；nonce 只在驗簽通過後收錄。
   *
   * @param topic 必須是 rooms topic。
   * @param from signaling 伺服器以註冊證明綁定的送出者。
   * @param signed 未驗證的簽章紀錄。
   */
  admitDirect<T>(
    topic: string,
    from: PeerId,
    signed: SignedPayload<unknown>,
  ): SignedPayload<T> | null {
    if (topic !== this.topics.rooms || signed.signer !== from) return null;
    if (!this.directRateLimiter.shouldAccept(from, topic)) return null;
    const verified = this.verifyRelayed<T>(topic, signed);
    if (verified === null || this.directNonceRegistry.has(from, verified.nonce)) return null;
    return this.directNonceRegistry.commit(from, verified.nonce, verified.timestamp)
      ? verified
      : null;
  }

  /**
   * topic 上是否有遠端訂閱者；pubsub 不提供訂閱者清單時回傳 null。
   *
   * @param topic allowlist 內的正式 topic。
   */
  hasRemoteSubscribers(topic: string): boolean | null {
    const subscribers = this.pubsub.getSubscribers?.(topic);
    return subscribers === undefined ? null : subscribers.length > 0;
  }

  /**
   * 簽章、編碼並發布 payload；出向也套用同一 allowlist/schema/bytes 上限。
   *
   * @param topic allowlist 內的正式 topic。
   * @param payload 符合 topic schema 的 payload。
   * @returns pubsub 發送完成後 resolve。
   * @throws topic、payload 或編碼大小不符合 admission 時拋出 RangeError。
   */
  async publish<T>(topic: string, payload: T): Promise<void> {
    await this.publishSigned(topic, payload);
  }

  /**
   * 簽章、編碼並發布 payload，並回傳出向 envelope 供本機 optimistic delivery 使用。
   *
   * @param topic 正式 allowlist topic。
   * @param payload 符合 topic schema 的 payload。
   * @returns pubsub 發送完成後的簽章 envelope。
   * @throws topic、payload、sender 綁定或編碼大小不符合 admission 時拋出 RangeError。
   * @throws pubsub 發布失敗且 topic 沒有任何已知遠端訂閱者時拋出 NoTopicSubscribersError；
   *   其他發布失敗原樣拋出。
   */
  async publishSigned<T>(topic: string, payload: T): Promise<SignedPayload<T>> {
    if (!this.topics.isAllowed(topic)) throw new RangeError(`unsupported gossip topic: ${topic}`);
    if (!this.topics.isValidPayload(topic, payload)) throw new RangeError('invalid gossip payload');
    const signed = await this.signer.signPayload(payload);
    if (!this.topics.isValidPayload(topic, payload))
      throw new RangeError('gossip payload identity mismatch');
    const encoded = dagCbor.encode(signed);
    if (encoded.byteLength > Network.peerDiscovery.GOSSIP_MESSAGE_MAX_BYTES)
      throw new RangeError('gossip message exceeds byte limit');
    try {
      // cborg 的 Buffer 快路徑輸出跨 realm 不被下游位元組驗證認可——零拷貝重包本 realm 視圖
      await this.pubsub.publish(
        topic as Topic,
        new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength),
        signed.signer,
      );
    } catch (error) {
      // 零訂閱者以 pubsub 回報的訂閱者清單判定，與 pubsub 錯誤的類別或訊息文字無關。
      if (this.pubsub.getSubscribers?.(topic).length === 0)
        throw new NoTopicSubscribersError(topic, signed, error);
      throw error;
    }
    return signed;
  }
}

/** 單次 subscribe 的 handler 與其驗章前判定。 */
interface HandlerEntry {
  readonly handler: (message: SignedPayload<unknown>) => void;
  readonly accepts: ((payload: unknown) => boolean) | undefined;
}

/** 訂閱沒有驗章前判定時接收；判定拋出例外時視為不接收。 */
function acceptsPayload(entry: HandlerEntry, payload: unknown): boolean {
  if (entry.accepts === undefined) return true;
  try {
    return entry.accepts(payload);
  } catch {
    return false;
  }
}

/** 以正式常數建立一份 topic 類別的全域額度。 */
function createGlobalAdmission(now: () => number): GossipGlobalAdmission {
  return new GossipGlobalAdmission(
    now,
    Network.peerDiscovery.GOSSIP_GLOBAL_WINDOW_MS,
    Network.peerDiscovery.GOSSIP_GLOBAL_RAW_BYTES_MAX,
    Network.peerDiscovery.GOSSIP_GLOBAL_RAW_MESSAGES_MAX,
    Network.peerDiscovery.GOSSIP_GLOBAL_VERIFICATIONS_MAX,
  );
}

/**
 * 發布者的 libp2p PeerId 字串表示，作為每來源額度與重放紀錄的鍵；無法取得、不是字串或長度不合時回傳
 * null。
 */
function normalizeSource(source: PubSubMessageSource): PeerId | null {
  let value: unknown;
  try {
    value = source.toString();
  } catch {
    return null;
  }
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > Protocol.security.P2P_MESSAGE_SIGNER_MAX_CHARS)
    return null;
  return value as PeerId;
}
