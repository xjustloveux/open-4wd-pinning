/**
 * peer-discovery — 節點發現：libp2p 節點組態／身分橋接／DHT provider 查找／
 * Circuit Relay 保留／GossipSub 簽章收發／房間發現表／topic 限流／Peer Scoring／
 * GossipSub signaling fallback／bootstrap 清單。
 */
export { libp2pPrivateKeyFromSeed, type Libp2pPrivateKey } from './identity';
export {
  KAD_PROTOCOL,
  buildNodeOptions,
  createNode,
  type NodeConfigInput,
  type Open4wdServices,
  type TransportFactory,
} from './node-config';
export {
  TrackProviderHelper,
  findPeerAddresses,
  type ContentRoutingLike,
  type PeerRoutingLike,
} from './dht';
export {
  DIRECT_LOSS_REDIAL_BASE_MS,
  DIRECT_LOSS_REDIAL_MAX_MS,
  DIRECT_LOSS_STABLE_MS,
  DIRECT_LOSS_UNAVAILABLE_AFTER_MS,
  directLossRedialDelayMs,
  makeDirectLossRecovery,
  makeExplicitRelayReservationNode,
  reserveRelaySlot,
  type DirectLossRecovery,
  type DirectLossRecoveryNode,
  type DirectLossRecoveryOptions,
  type ExplicitRelayTransportNode,
  type RelayRecoveryNode,
} from './relay';
export {
  GossipsubSignalingProvider,
  createGossipsubSignalingProvider,
  type SignalRelayPayload,
} from './gossipsub-signaling';
export {
  createTopicNamespace,
  topicNamespaceFromLedgerAddress,
  type RoomAnnouncePayload,
  type RoomClosePayload,
  type RoomTopicPayload,
  type Topic,
  type TopicNamespace,
} from './topics';
export { TopicRateLimiter } from './rate-limiter';
export {
  ROOM_REANNOUNCE_INTERVAL_MS,
  ROOM_PRESENCE_LEASE_TTL_MS,
  ROOM_PRESENCE_MAX_PEERS,
  ROOM_TTL_MAX_MS,
  ROOM_PENDING_LEASE_WAIT_MS,
  ROOM_PENDING_LEASES_MAX,
  RoomDiscoveryTable,
  type RoomAnnouncement,
  type PublicRoomPresence,
} from './room-discovery';
export {
  GossipRoomPresence,
  type GossipRoomPresenceInput,
  type RoomPresenceTimers,
} from './room-presence';
export {
  NoTopicSubscribersError,
  TopicSubscriber,
  type PayloadSigner,
  type PubSubLike,
  type PubSubMessageDetail,
  type PubSubMessageSource,
  type TopicSubscriberOptions,
  type TopicSubscriptionOptions,
} from './topic-subscriber';
export {
  APP_SCORE_BLACKLISTED,
  APP_SCORE_HIGH_REPUTATION_BONUS,
  APP_SCORE_HIGH_REPUTATION_MIN,
  APP_SCORE_LOW_REPUTATION_MAX,
  APP_SCORE_LOW_REPUTATION_PENALTY,
  AppPeerScore,
  type ModerationView,
  type ReputationView,
} from './peer-score';
export { resolveBootstrapNodes, type BootstrapCandidateOptions } from './bootstrap';
