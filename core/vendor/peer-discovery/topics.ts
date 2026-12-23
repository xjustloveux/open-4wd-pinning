/**
 * GossipSub topics 與 payload admission。房間文字聊天走 DataChannel；賽中溝通只走
 * participant 原簽章圖示訊息，UGC 目錄由 ledger 推導、不走 gossip。
 * 發現層訊息為 ephemeral（牆鐘時間、不入帳本、不參與共識推導）。
 */
import type { PeerId } from '@open4wd/interfaces';
import { Network, Protocol } from '@open4wd/system-constants';
import type { ChainId } from '../ledger';
import { chainIdFromLedgerAddress } from '../ledger';
import { parseRoomId, type RoomId } from '../room-identity';
import { isSignalingScope, normalizeSignalMessage } from '../signaling-service/signal-envelope';
import {
  isEmbeddedSigned,
  isHostLeftClosePayload,
  isRoomClosePayload,
  isRoomHostAckPayload,
  isRoomSuccessionRosterPayload,
  type EmbeddedSigned,
  type RoomHostAckPayload,
  type RoomSuccessionRosterPayload,
} from './room-succession';

/** 已由 TopicNamespace allowlist 建立或驗證的 GossipSub topic。 */
export type Topic = string & { readonly __open4wdTopic: unique symbol };

/**
 * 單一 chain 的 GossipSub wire namespace。
 * grammar：/open4wd/<full-canonical-CID>/topic/v1[/scope]。
 */
export interface TopicNamespace {
  readonly chainId: ChainId;
  readonly rooms: Topic;
  signaling(scope: string): Topic;
  isAllowed(topic: string): topic is Topic;
  isValidPayload(topic: Topic, payload: unknown): boolean;
}

/** 為單一 chain 建立封閉的 rooms 與 signaling topic namespace。 */
export function createTopicNamespace(chainId: ChainId): TopicNamespace {
  const root = `/open4wd/${chainId}`;
  const rooms = `${root}/rooms/v1` as Topic;
  const signalingPrefix = `${root}/signaling/v1/`;
  const signalingScope = (topic: string): string | null =>
    topic.startsWith(signalingPrefix)
      ? validSignalingScope(topic.slice(signalingPrefix.length))
      : null;
  const namespace: TopicNamespace = {
    chainId,
    rooms,
    signaling(scope) {
      if (!isSignalingScope(scope)) throw new RangeError(`invalid signaling scope: ${scope}`);
      return `${signalingPrefix}${scope}` as Topic;
    },
    isAllowed(topic): topic is Topic {
      return topic === rooms || signalingScope(topic) !== null;
    },
    isValidPayload(topic, payload) {
      if (!hasBoundedShape(payload)) return false;
      if (topic === rooms) return isRoomPayload(payload);
      const scope = signalingScope(topic);
      return scope !== null && isSignalingPayload(scope, payload);
    },
  };
  return Object.freeze(namespace);
}

/** 從 OrbitDB ledger address 推導 chain-bound GossipSub namespace。 */
export function topicNamespaceFromLedgerAddress(ledgerAddress: string): TopicNamespace {
  return createTopicNamespace(chainIdFromLedgerAddress(ledgerAddress));
}

/**
 * 繼任者附在公告中的繼任證明：前任簽署的繼任名冊、自己在名冊上排在前任之後的順位，以及選填的
 * 前任簽署關房。
 */
export interface RoomSuccessionClaim {
  predecessor: PeerId;
  predecessorEpoch: number;
  roster: EmbeddedSigned<RoomSuccessionRosterPayload>;
  /** 從 1 起算：在名冊中排在前任之後第幾位（循環序）。 */
  rank: number;
  /** 前任簽署、原因為 host-left 的關房。 */
  predecessorClose?: EmbeddedSigned<RoomClosePayload>;
  /**
   * 選填：前任之前的繼任系譜，由遠到近，1 至 ROOM_SUCCESSION_LINEAGE_MAX 代。每一代是那一代的繼任者
   * 接手時所憑的前任、前任世代、前任簽署的名冊與順位；最後一代的繼任者是本證明的前任。
   */
  lineage?: RoomSuccessionLink[];
}

/**
 * 繼任系譜上的一代：前任、前任世代、前任簽署的繼任名冊、繼任者在名冊上排在前任之後的順位，以及那一代
 * 的繼任證明附帶的前任關房（選填）。
 */
export interface RoomSuccessionLink {
  predecessor: PeerId;
  predecessorEpoch: number;
  roster: EmbeddedSigned<RoomSuccessionRosterPayload>;
  /** 從 1 起算：繼任者在名冊中排在前任之後第幾位（循環序）。 */
  rank: number;
  /** 前任簽署、原因為 host-left 的關房。 */
  predecessorClose?: EmbeddedSigned<RoomClosePayload>;
}

/** 繼任證明附帶的系譜代數上限。 */
export const ROOM_SUCCESSION_LINEAGE_MAX = 4;

/** 一則公告附帶的房主承認份數上限：同一名冊上房主以外的成員數。 */
export const ROOM_ANNOUNCE_ACKS_MAX = Protocol.matchmaking.PLAYERS_PER_RACE_MAX - 1;

/** 房間公告（房主每 30s 重發覆蓋 ttl；startsAt／ttl＝牆鐘毫秒） */
export interface RoomAnnouncePayload {
  type: 'room-announce';
  /** canonical 房間 instance 身分。 */
  roomId: RoomId;
  hostPeerId: PeerId;
  /** 房主世代：建房為 0，每次繼任加 1；大於 0 時必附繼任證明。 */
  hostEpoch: number;
  /** 房主已簽好並以房間狀態廣播的繼任名冊中最大的移出序號。 */
  exclusionSeq: number;
  /** 繼任證明；只出現在世代大於 0 的公告。 */
  succession?: RoomSuccessionClaim;
  /**
   * 選填：房主最新的已簽繼任名冊。簽署者與名冊上的房主都是公告的房主，房號與房主世代與公告相同，
   * 移出序號等於公告的移出序號。
   */
  roster?: EmbeddedSigned<RoomSuccessionRosterPayload>;
  /**
   * 選填：1 至 ROOM_ANNOUNCE_ACKS_MAX 份房主承認。每一份由成員本人簽署、房號與公告相同，承認的房主世代是
   * 公告者本人或公告繼任系譜上的一位前任。
   */
  acks?: EmbeddedSigned<RoomHostAckPayload>[];
  signalingEndpoint: string | null;
  gossipSignaling: boolean;
  clientVersion: string;
  trackId: string;
  playerCount: number;
  maxPlayers: number;
  visibility: 'public' | 'private';
  quickMatchEnabled: boolean;
  participantPasswordRequired: boolean;
  state: 'waiting' | 'preloading' | 'racing' | 'settling' | 'closed';
  ratingAnchorX1000: number;
  startsAt: number;
  ttl: number;
}

/** 房主明示撤銷公開房間租約的 ephemeral 訊息。 */
export interface RoomClosePayload {
  type: 'room-close';
  roomId: RoomId;
  /**
   * host-left：房主卸任，房內其他參賽者依繼任名冊接手。room-closed：房內沒有其他參賽者，房主關閉房間，
   * 沒有人接手。host-yielded：兩位並存房主合併，房主讓位給 yieldedTo 所載的房主。
   */
  reason: 'race-over' | 'host-left' | 'host-yielded' | 'room-closed' | 'expired';
  /** 關閉的房主世代。 */
  hostEpoch: number;
  /** 關房時房主已簽好並以房間狀態廣播的繼任名冊中最大的移出序號。 */
  exclusionSeq: number;
  /** 讓位對象的房主與世代，不是簽署者本人；原因為 host-yielded 時必附，其餘原因不附。 */
  yieldedTo?: { hostPeerId: PeerId; hostEpoch: number };
}

/** 非房主成員定期證明仍在公開房間的短效租約。 */
export interface RoomPresencePayload {
  type: 'room-presence';
  roomId: RoomId;
  peerId: PeerId;
  hostPeerId: PeerId;
  /** 租約寫給的房主世代。 */
  hostEpoch: number;
  /** 每次開啟成員在線狀態與每次敲門各自產生的識別；定期刷新沿用同一個值。 */
  admissionAttempt: string;
  ttl: number;
}

/** 非房主成員主動離開時立即撤銷 presence 的訊息。 */
export interface RoomPresenceLeftPayload {
  type: 'room-presence-left';
  roomId: RoomId;
  peerId: PeerId;
  hostPeerId: PeerId;
  /** 撤銷的租約所寫給的房主世代。 */
  hostEpoch: number;
}

/** rooms topic 唯一允許的公告、關閉與成員 presence 訊息聯集。 */
export type RoomTopicPayload =
  RoomAnnouncePayload | RoomClosePayload | RoomPresencePayload | RoomPresenceLeftPayload;

/** 入房嘗試識別的隨機位元組數。 */
export const ROOM_ADMISSION_ATTEMPT_BYTES = 16;

/** 入房嘗試識別的固定字元數：隨機位元組數的正規、不補位 base64url 長度。 */
export const ROOM_ADMISSION_ATTEMPT_CHARS = Math.ceil((ROOM_ADMISSION_ATTEMPT_BYTES * 8) / 6);

/**
 * 入房嘗試識別的字元集：base64url 字元；16 位元組編碼的末字元只帶 2 個資料位元，其餘 4 個位元
 * 為零。
 */
const ROOM_ADMISSION_ATTEMPT_PATTERN = /^[A-Za-z0-9_-]*[AQgw]$/u;

/** 入房嘗試識別是固定字元數、正規且不補位的 base64url 字串。 */
function isAdmissionAttempt(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === ROOM_ADMISSION_ATTEMPT_CHARS &&
    ROOM_ADMISSION_ATTEMPT_PATTERN.test(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxChars: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars;
}

function isSafeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value);
}

/** 非負安全整數。 */
function isNonNegativeInteger(value: unknown): value is number {
  return isSafeNumber(value) && value >= 0;
}

function hasBoundedShape(root: unknown): boolean {
  let entries = 0;
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > Network.peerDiscovery.GOSSIP_PAYLOAD_MAX_DEPTH) return false;
    const value = current.value;
    if (typeof value === 'string') {
      if (
        new TextEncoder().encode(value).byteLength > Network.peerDiscovery.GOSSIP_STRING_MAX_BYTES
      )
        return false;
      continue;
    }
    if (
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      continue;
    if (typeof value !== 'object' || value instanceof Uint8Array) return false;
    const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
    entries += children.length;
    if (entries > Network.peerDiscovery.GOSSIP_PAYLOAD_MAX_ENTRIES) return false;
    for (const child of children) stack.push({ value: child, depth: current.depth + 1 });
  }
  return true;
}

function isPeerId(value: unknown): value is PeerId {
  return isBoundedString(value, Protocol.security.P2P_MESSAGE_SIGNER_MAX_CHARS);
}

/** 繼任順位：1 以上、小於每場人數上限的整數。 */
function isSuccessionRank(value: unknown): boolean {
  return isSafeNumber(value) && value >= 1 && value < Protocol.matchmaking.PLAYERS_PER_RACE_MAX;
}

/**
 * 繼任系譜一代與繼任證明共用的欄位：前任、前任世代、名冊與順位四個必填欄位，選填的前任關房（原因須為
 * host-left），以及 extra 列出的選填欄位；沒有其他欄位。
 */
function hasSuccessionLinkFields(
  value: Record<string, unknown>,
  extra: readonly string[],
): boolean {
  const keys = Object.keys(value);
  const allowed = [
    'predecessor',
    'predecessorEpoch',
    'roster',
    'rank',
    'predecessorClose',
    ...extra,
  ];
  const optional = ['predecessorClose', ...extra].filter((key) => value[key] !== undefined);
  return (
    keys.every((key) => allowed.includes(key)) &&
    keys.length === 4 + optional.length &&
    isPeerId(value['predecessor']) &&
    isNonNegativeInteger(value['predecessorEpoch']) &&
    isSuccessionRank(value['rank']) &&
    isEmbeddedSigned(value['roster'], isRoomSuccessionRosterPayload) &&
    (value['predecessorClose'] === undefined ||
      isEmbeddedSigned(value['predecessorClose'], isHostLeftClosePayload))
  );
}

/** 繼任系譜一代的封閉 schema：前任、前任世代、名冊、順位與選填的前任關房。 */
function isSuccessionLink(value: unknown): value is RoomSuccessionLink {
  return isRecord(value) && hasSuccessionLinkFields(value, []);
}

/**
 * 繼任證明的封閉 schema；附帶的前任關房原因須為 host-left，附帶的系譜為 1 至
 * ROOM_SUCCESSION_LINEAGE_MAX 代。簽章、房號與世代的綁定由發現表驗證。
 */
function isSuccessionClaim(value: unknown): value is RoomSuccessionClaim {
  if (!isRecord(value)) return false;
  const lineage = value['lineage'];
  return (
    hasSuccessionLinkFields(value, ['lineage']) &&
    (lineage === undefined ||
      (Array.isArray(lineage) &&
        lineage.length >= 1 &&
        lineage.length <= ROOM_SUCCESSION_LINEAGE_MAX &&
        lineage.every(isSuccessionLink)))
  );
}

/** 公告附帶的房主承認：1 至 ROOM_ANNOUNCE_ACKS_MAX 份內嵌簽章的承認。 */
function isAnnouncedAcks(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= ROOM_ANNOUNCE_ACKS_MAX &&
    value.every((ack) => isEmbeddedSigned(ack, isRoomHostAckPayload))
  );
}

/** 房間公告允許的欄位。 */
const ROOM_ANNOUNCE_KEYS: ReadonlySet<string> = new Set<keyof RoomAnnouncePayload>([
  'type',
  'roomId',
  'hostPeerId',
  'hostEpoch',
  'exclusionSeq',
  'succession',
  'roster',
  'acks',
  'signalingEndpoint',
  'gossipSignaling',
  'clientVersion',
  'trackId',
  'playerCount',
  'maxPlayers',
  'visibility',
  'quickMatchEnabled',
  'participantPasswordRequired',
  'state',
  'ratingAnchorX1000',
  'startsAt',
  'ttl',
]);

function isRoomPayload(payload: unknown): payload is RoomTopicPayload {
  if (!isRecord(payload) || parseRoomId(payload['roomId']) === null) return false;
  if (payload['type'] === 'room-close') return isRoomClosePayload(payload);
  if (payload['type'] === 'room-presence')
    return (
      isPeerId(payload['peerId']) &&
      isPeerId(payload['hostPeerId']) &&
      isNonNegativeInteger(payload['hostEpoch']) &&
      isAdmissionAttempt(payload['admissionAttempt']) &&
      isSafeNumber(payload['ttl']) &&
      payload['ttl'] > 0
    );
  if (payload['type'] === 'room-presence-left')
    return (
      isPeerId(payload['peerId']) &&
      isPeerId(payload['hostPeerId']) &&
      isNonNegativeInteger(payload['hostEpoch'])
    );
  if (payload['type'] !== 'room-announce') return false;
  return (
    Object.keys(payload).every((key) => ROOM_ANNOUNCE_KEYS.has(key)) &&
    isPeerId(payload['hostPeerId']) &&
    isNonNegativeInteger(payload['hostEpoch']) &&
    isNonNegativeInteger(payload['exclusionSeq']) &&
    (payload['hostEpoch'] === 0
      ? payload['succession'] === undefined
      : isSuccessionClaim(payload['succession'])) &&
    (payload['roster'] === undefined ||
      isEmbeddedSigned(payload['roster'], isRoomSuccessionRosterPayload)) &&
    (payload['acks'] === undefined || isAnnouncedAcks(payload['acks'])) &&
    (payload['signalingEndpoint'] === null ||
      (isBoundedString(
        payload['signalingEndpoint'],
        Network.peerDiscovery.GOSSIP_MULTIADDR_MAX_CHARS,
      ) &&
        /^wss?:\/\//.test(payload['signalingEndpoint']))) &&
    typeof payload['gossipSignaling'] === 'boolean' &&
    isBoundedString(payload['clientVersion'], 64) &&
    isBoundedString(payload['trackId'], Network.peerDiscovery.GOSSIP_RESOURCE_ID_MAX_CHARS) &&
    isSafeNumber(payload['playerCount']) &&
    payload['playerCount'] >= 0 &&
    isSafeNumber(payload['maxPlayers']) &&
    payload['maxPlayers'] >= Protocol.matchmaking.PLAYERS_PER_RACE_MIN &&
    payload['maxPlayers'] <= Protocol.matchmaking.PLAYERS_PER_RACE_MAX &&
    payload['playerCount'] <= payload['maxPlayers'] &&
    (payload['visibility'] === 'public' || payload['visibility'] === 'private') &&
    typeof payload['quickMatchEnabled'] === 'boolean' &&
    typeof payload['participantPasswordRequired'] === 'boolean' &&
    ['waiting', 'preloading', 'racing', 'settling', 'closed'].includes(String(payload['state'])) &&
    isSafeNumber(payload['ratingAnchorX1000']) &&
    payload['ratingAnchorX1000'] >= 0 &&
    isSafeNumber(payload['startsAt']) &&
    isSafeNumber(payload['ttl']) &&
    payload['ttl'] > 0
  );
}

/** offer 或 answer：通過信令訊息的格式檢查且種類是 sdp-offer 或 sdp-answer。 */
function isSdpSignalMessage(value: unknown): boolean {
  const normalized = normalizeSignalMessage(value);
  return (
    normalized.ok &&
    (normalized.value.type === 'sdp-offer' || normalized.value.type === 'sdp-answer')
  );
}

/** 合併候選的一筆：恰好有 candidate、sdpMid、sdpMLineIndex、usernameFragment 四個欄位。 */
const ICE_CANDIDATE_ENTRY_KEYS = ['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'];

/**
 * 合併候選：1 到 GOSSIP_ICE_CANDIDATES_PER_MESSAGE_MAX 筆，每筆恰好有四個欄位，且各自通過單筆 ICE
 * candidate 的格式檢查（candidate 為非空字串、長度與型別上限照單筆標準）。
 */
export function isIceCandidateBatch(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= Network.peerDiscovery.GOSSIP_ICE_CANDIDATES_PER_MESSAGE_MAX &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        Object.keys(entry).length === ICE_CANDIDATE_ENTRY_KEYS.length &&
        ICE_CANDIDATE_ENTRY_KEYS.every((key) => key in entry) &&
        normalizeSignalMessage({ type: 'ice-candidate', candidate: entry }).ok,
    )
  );
}

function validSignalingScope(scope: string): string | null {
  return isSignalingScope(scope) ? scope : null;
}

/**
 * signaling topic 的 payload：scope 與 topic 相同、收件者為 PeerId，種類為 signal-v1（offer 或 answer）
 * 或 signal-candidates-v1（合併候選）。
 */
function isSignalingPayload(scope: string, payload: unknown): boolean {
  if (!isRecord(payload) || payload['scope'] !== scope || !isPeerId(payload['target']))
    return false;
  if (payload['type'] === 'signal-v1') return isSdpSignalMessage(payload['message']);
  if (payload['type'] === 'signal-candidates-v1') return isIceCandidateBatch(payload['candidates']);
  return false;
}
