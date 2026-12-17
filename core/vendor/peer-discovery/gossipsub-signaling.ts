/**
 * GossipSub signaling fallback（純 P2P）——SignalMessage 以 SignedPayload 封包，
 * 在 canonical scope topic 廣播並由收端依 target 過濾。取捨是以部分頻寬換取
 * 零 signaling 基礎設施；房間 presence／發現則由 room topic 的簽章租約處理。
 *
 * 送出：offer 與 answer 立即以 signal-v1 送出。ICE candidate 依「對象＋ICE ufrag」分組合併：一組收進
 * 第一筆尚未送出的候選後，等候 GOSSIP_ICE_BATCH_DELAYS_MS 中該組已送則數那一項的毫秒數，再把累積的
 * 候選以 signal-candidates-v1 送出；每則至多 GOSSIP_ICE_CANDIDATES_PER_MESSAGE_MAX 筆、候選字串合計至多
 * GOSSIP_ICE_BATCH_BYTES_MAX 位元組，超過時分成多則。每組送出的合併候選則數至多
 * GOSSIP_ICE_BATCH_MESSAGES_MAX，額度用完後同組的候選丟棄。合併候選在同一對象進行中的 offer／answer
 * 發布結束後才發布。candidate 字串為空的候選（ICE 收集結束通知）不送出。
 * ufrag 以 iceCandidateUfrag 讀取：取候選的 usernameFragment，沒有時取候選字串中「ufrag」欄位的值。
 * 兩者都沒有時，以對象加上「這個工作階段送出 offer 或 answer 的累計次數」分組：每送出一則描述，之後到的
 * ufrag 不明候選另成新組，已建立的組照常送完。
 * 各組彼此獨立，送出描述不影響其他組；組保留到工作階段關閉，或在下述情形被移除。已保留
 * GOSSIP_ICE_BATCH_GROUPS_MAX 組、又要建立新組時，先移除建立最早、已沒有待送候選的一組；同一 ufrag 的組
 * 被移除後再收到候選時另成新組，則數從 0 起算。所有組都有待送候選時，新組的候選丟棄。工作階段關閉時
 * 所有未送的候選丟棄、計時器全部取消。
 *
 * 收訊：signal-candidates-v1 驗章一次後逐筆以 ice-candidate 交給 handler，每筆的 nonce 為訊息 nonce
 * 加上「:序號」。
 */
import type {
  PeerId,
  Result,
  SignalMessage,
  SignalingProvider,
  SignalingSession,
  SignedPayload,
} from '@open4wd/interfaces';
import { err, ok } from '@open4wd/interfaces';
import { Network } from '@open4wd/system-constants';
import { TopicSubscriber, type PayloadSigner, type PubSubLike } from './topic-subscriber';
import type { Topic, TopicNamespace } from './topics';
import {
  iceCandidateUfrag,
  isSignalingScope,
  normalizeSignalMessage,
} from '../signaling-service/signal-envelope';

/** 合併候選訊息中的一筆 ICE candidate；四個欄位都必填，沒有值時為 null。 */
export interface GossipIceCandidateEntry {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
  usernameFragment: string | null;
}

/** canonical scope topic 上的 signaling 封包：offer／answer，或同一對象的合併 ICE candidate。 */
export type SignalRelayPayload =
  | {
      type: 'signal-v1';
      scope: string;
      target: PeerId;
      message: Extract<SignalMessage, { type: 'sdp-offer' | 'sdp-answer' }>;
    }
  | {
      type: 'signal-candidates-v1';
      scope: string;
      target: PeerId;
      candidates: GossipIceCandidateEntry[];
    };

/** 一筆等候合併送出的候選與送出結果的回報函式。 */
interface PendingCandidate {
  readonly entry: GossipIceCandidateEntry;
  readonly bytes: number;
  readonly resolve: (result: Result<void>) => void;
}

/** 同一對象、同一 ICE ufrag 的合併候選狀態。 */
interface CandidateGroup {
  readonly target: PeerId;
  readonly pending: PendingCandidate[];
  /** 這一組已送出（含發布中）的合併候選則數。 */
  sent: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface GossipSessionState {
  readonly localPeerId: PeerId;
  readonly scope: string;
  readonly topic: Topic;
  readonly handlers: Set<
    (from: PeerId, message: SignalMessage, meta: { readonly nonce: string }) => void
  >;
  readonly seen: Set<string>;
  readonly seenOrder: string[];
  /** 依「對象＋ICE ufrag」分組的合併候選狀態；插入順序即建立先後。 */
  readonly candidateGroups: Map<string, CandidateGroup>;
  /** 每個對象進行中的 offer／answer 發布。 */
  readonly descriptionsInFlight: Map<PeerId, Promise<unknown>>;
  /** 這個工作階段送出 offer 或 answer 的累計次數；ufrag 不明的候選以它分組。 */
  descriptionCount: number;
  open: boolean;
}

/** 以 canonical GossipSub scope topic 提供純 P2P signaling fallback。 */
export class GossipsubSignalingProvider implements SignalingProvider {
  readonly providerId = 'gossipsub';
  readonly providerName = 'GossipSub';
  readonly priority: number;

  /** 防止 pubsub 尚未可用時開出無法送達的 session。 */
  private readonly isReady: () => boolean;
  constructor(
    /** 負責 topic schema、簽章、限流與 nonce admission 的收發器。 */
    private readonly subscriber: TopicSubscriber,
    options: { priority?: number; isReady?: () => boolean } = {},
  ) {
    this.priority = options.priority ?? 2;
    this.isReady = options.isReady ?? (() => true);
  }

  /** 建立指定房間的 GossipSub 信令工作階段，隔離 topic、訂閱與關閉生命週期。 */
  async openSession(input: {
    readonly localPeerId: PeerId;
    readonly scope: string;
  }): Promise<Result<SignalingSession>> {
    if (!isSignalingScope(input.scope)) return err(new Error('GossipSub scope 無效'));
    if (!this.isReady()) return err(new Error('GossipSub 尚未就緒'));
    const topic = this.subscriber.topics.signaling(input.scope);
    const state: GossipSessionState = {
      localPeerId: input.localPeerId,
      scope: input.scope,
      topic,
      handlers: new Set(),
      seen: new Set(),
      seenOrder: [],
      candidateGroups: new Map(),
      descriptionsInFlight: new Map(),
      descriptionCount: 0,
      open: true,
    };
    const unsubscribe = this.subscriber.subscribe<SignalRelayPayload>(
      topic,
      (signed) => this.dispatch(state, signed),
      { acceptsBeforeVerification: (payload) => isAddressedTo(state, payload) },
    );
    return ok({
      providerId: this.providerId,
      scope: input.scope,
      send: async (target, message) => {
        if (!state.open) return err(new Error('GossipSub session 已關閉'));
        if (message.type === 'ice-candidate')
          return this.enqueueCandidate(state, target, message.candidate);
        if (message.type === 'room-record')
          return err(new Error('房間頻道紀錄由 rooms topic 傳送，GossipSub signaling 不承載'));
        state.descriptionCount += 1;
        const publishing = this.publish(state, {
          type: 'signal-v1',
          scope: input.scope,
          target,
          message,
        });
        state.descriptionsInFlight.set(target, publishing);
        const result = await publishing;
        if (state.descriptionsInFlight.get(target) === publishing)
          state.descriptionsInFlight.delete(target);
        return result;
      },
      onMessage: (handler) => {
        state.handlers.add(handler);
        return () => state.handlers.delete(handler);
      },
      close: () => {
        state.open = false;
        state.handlers.clear();
        for (const group of state.candidateGroups.values()) dropGroup(group);
        state.candidateGroups.clear();
        state.descriptionsInFlight.clear();
        unsubscribe();
        return Promise.resolve();
      },
    });
  }

  /** 簽章並發布一則信令封包。 */
  private async publish(
    state: GossipSessionState,
    payload: SignalRelayPayload,
  ): Promise<Result<void>> {
    try {
      await this.subscriber.publishSigned<SignalRelayPayload>(state.topic, payload);
      return ok(undefined);
    } catch (error) {
      return err(new Error(`gossip 發送失敗: ${String(error)}`));
    }
  }

  /** 把一筆候選放進所屬的合併組；回傳的結果在這筆候選所在的訊息發布結束或丟棄時決定。 */
  private enqueueCandidate(
    state: GossipSessionState,
    target: PeerId,
    candidate: RTCIceCandidateInit,
  ): Promise<Result<void>> {
    const entry = toCandidateEntry(candidate);
    if (entry === null) return Promise.resolve(err(new Error('ICE candidate 格式無效')));
    if (entry.candidate === '') return Promise.resolve(ok(undefined));
    if (!normalizeSignalMessage({ type: 'ice-candidate', candidate: entry }).ok)
      return Promise.resolve(err(new Error('ICE candidate 格式無效')));
    const ufrag = iceCandidateUfrag(entry);
    const key = JSON.stringify(
      ufrag === null ? [target, null, state.descriptionCount] : [target, ufrag],
    );
    let group = state.candidateGroups.get(key);
    if (group === undefined) {
      if (
        state.candidateGroups.size >= Network.peerDiscovery.GOSSIP_ICE_BATCH_GROUPS_MAX &&
        !evictIdleGroup(state)
      )
        return Promise.resolve(err(new Error('ICE candidate 合併狀態已滿')));
      group = { target, pending: [], sent: 0, timer: null };
      state.candidateGroups.set(key, group);
    }
    if (group.sent >= Network.peerDiscovery.GOSSIP_ICE_BATCH_MESSAGES_MAX)
      return Promise.resolve(err(new Error('ICE candidate 合併則數已達上限')));
    const owner = group;
    return new Promise((resolve) => {
      owner.pending.push({ entry, bytes: candidateBytes(entry), resolve });
      if (owner.timer !== null) return;
      const delays = Network.peerDiscovery.GOSSIP_ICE_BATCH_DELAYS_MS;
      const delay = delays[Math.min(owner.sent, delays.length - 1)] ?? 0;
      owner.timer = setTimeout(() => this.flush(state, owner), delay);
    });
  }

  /** 送出一組累積的候選：依筆數與位元組上限分則，超過該組則數額度的部分丟棄。 */
  private flush(state: GossipSessionState, group: CandidateGroup): void {
    group.timer = null;
    const pending = group.pending.splice(0);
    for (const chunk of splitCandidates(pending)) {
      if (!state.open || group.sent >= Network.peerDiscovery.GOSSIP_ICE_BATCH_MESSAGES_MAX) {
        for (const item of chunk) item.resolve(err(new Error('ICE candidate 未送出')));
        continue;
      }
      group.sent += 1;
      void this.publishCandidates(state, group.target, chunk);
    }
  }

  /** 等同一對象進行中的 offer／answer 發布結束後，發布一則合併候選並回報每一筆的結果。 */
  private async publishCandidates(
    state: GossipSessionState,
    target: PeerId,
    chunk: readonly PendingCandidate[],
  ): Promise<void> {
    await state.descriptionsInFlight.get(target);
    const result = state.open
      ? await this.publish(state, {
          type: 'signal-candidates-v1',
          scope: state.scope,
          target,
          candidates: chunk.map((item) => item.entry),
        })
      : err(new Error('GossipSub session 已關閉'));
    for (const item of chunk) item.resolve(result);
  }

  /** 依 scope/target 過濾、去重後把已驗簽訊息送入 session handlers。 */
  private dispatch(session: GossipSessionState, signed: SignedPayload<SignalRelayPayload>): void {
    const payload = signed.payload;
    if (payload.type !== 'signal-v1' && payload.type !== 'signal-candidates-v1') return;
    const nonceHex = Array.from(signed.nonce, (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    );
    if (!isAddressedTo(session, payload)) return;
    const key = `${signed.signer} ${nonceHex}`;
    if (session.seen.has(key)) return;
    session.seen.add(key);
    session.seenOrder.push(key);
    if (session.seenOrder.length > 4096) {
      const oldest = session.seenOrder.shift();
      if (oldest !== undefined) session.seen.delete(oldest);
    }
    const deliveries: [SignalMessage, string][] =
      payload.type === 'signal-v1'
        ? [[payload.message, nonceHex]]
        : payload.candidates.map((candidate, index) => [
            { type: 'ice-candidate', candidate: { ...candidate } },
            `${nonceHex}:${index}`,
          ]);
    for (const [message, nonce] of deliveries)
      for (const handler of [...session.handlers]) handler(signed.signer, message, { nonce });
  }

  /** 判斷底層節點、topic 訂閱與最近錯誤是否仍允許建立信令工作階段。 */
  async isHealthy(): Promise<boolean> {
    return this.isReady();
  }
}

/** 工作階段開啟中，且封包的 scope 與收件對象都是此工作階段。 */
function isAddressedTo(session: GossipSessionState, payload: SignalRelayPayload): boolean {
  return session.open && payload.scope === session.scope && payload.target === session.localPeerId;
}

/** 讀出候選的四個欄位；candidate 不是字串時為 null。欄位可為類別實例的存取子。 */
function toCandidateEntry(candidate: RTCIceCandidateInit): GossipIceCandidateEntry | null {
  if (typeof candidate !== 'object' || candidate === null) return null;
  if (typeof candidate.candidate !== 'string') return null;
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid ?? null,
    sdpMLineIndex: candidate.sdpMLineIndex ?? null,
    usernameFragment: candidate.usernameFragment ?? null,
  };
}

/** 候選字串欄位的 UTF-8 位元組合計。 */
function candidateBytes(entry: GossipIceCandidateEntry): number {
  const encoder = new TextEncoder();
  return (
    encoder.encode(entry.candidate).byteLength +
    encoder.encode(entry.sdpMid ?? '').byteLength +
    encoder.encode(entry.usernameFragment ?? '').byteLength
  );
}

/** 依序分成多則：每則筆數與位元組合計都不超過上限；單筆一定自成或併入一則。 */
function splitCandidates(pending: readonly PendingCandidate[]): PendingCandidate[][] {
  const chunks: PendingCandidate[][] = [];
  let current: PendingCandidate[] = [];
  let bytes = 0;
  for (const item of pending) {
    if (
      current.length > 0 &&
      (current.length >= Network.peerDiscovery.GOSSIP_ICE_CANDIDATES_PER_MESSAGE_MAX ||
        bytes + item.bytes > Network.peerDiscovery.GOSSIP_ICE_BATCH_BYTES_MAX)
    ) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += item.bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** 取消一組的計時並以未送出回報它的未送候選。 */
function dropGroup(group: CandidateGroup): void {
  if (group.timer !== null) clearTimeout(group.timer);
  group.timer = null;
  for (const item of group.pending.splice(0)) item.resolve(err(new Error('ICE candidate 未送出')));
}

/** 移除建立最早、已沒有未送候選的一組；沒有這樣的組時回傳 false。 */
function evictIdleGroup(state: GossipSessionState): boolean {
  for (const [key, group] of state.candidateGroups)
    if (group.pending.length === 0) {
      state.candidateGroups.delete(key);
      return true;
    }
  return false;
}

/** 陌生玩家 signaling 用工廠：仍強制 PeerId 公鑰簽章／時戳／nonce，只不預設白名單。 */
export function createGossipsubSignalingProvider(
  pubsub: PubSubLike,
  signer: PayloadSigner,
  topics: TopicNamespace,
  now: () => number = Date.now,
): GossipsubSignalingProvider {
  const cryptographicTrust = {
    has: () => true,
    size: 0,
    [Symbol.iterator]: function* (): Iterator<PeerId> {
      // verifyP2PMessageAuthenticity 只查 has；PeerId 仍須能解出且驗過簽章。
    },
  } as unknown as ReadonlySet<PeerId>;
  return new GossipsubSignalingProvider(
    new TopicSubscriber(pubsub, signer, cryptographicTrust, topics, now),
  );
}
