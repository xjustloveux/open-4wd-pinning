/**
 * SignalingProvider — canonical scope WebRTC 握手的可替換 transport 抽象。
 */
import type { PeerId, Result, Unsubscribe } from './shared';

/** 單一 signaling 連線的訊息、成員事件與關閉契約。 */
export interface SignalingSession {
  readonly providerId: string;
  readonly scope: string;
  /** 精確 roster 僅 WSS 類 transport 提供；Gossip presence 由 discovery table 補足。 */
  readonly peers?: readonly PeerId[];
  send(target: PeerId, message: SignalMessage): Promise<Result<void>>;
  onMessage(
    handler: (from: PeerId, message: SignalMessage, meta: { readonly nonce: string }) => void,
  ): Unsubscribe;
  onPeerJoined?(handler: (peer: PeerId) => void): Unsubscribe;
  onPeerLeft?(handler: (peer: PeerId) => void): Unsubscribe;
  /** 傳輸層存活狀態；只有舊版或測試介面可以省略。 */
  isOpen?(): boolean;
  /** 非預期的傳輸層關閉；明確呼叫 close() 時不得觸發。 */
  onClose?(handler: () => void): Unsubscribe;
  close(): Promise<void>;
}

/** 依範圍與玩家身分建立 signaling session 的 provider 契約。 */
export interface SignalingProvider {
  readonly providerId: string;
  readonly priority: number;
  openSession(input: {
    readonly localPeerId: PeerId;
    readonly scope: string;
  }): Promise<Result<SignalingSession>>;
  isHealthy(): Promise<boolean>;
}

/**
 * 房間頻道的一則簽章紀錄（公告、租約、離開或關房），以 JSON 相容的內嵌簽章形狀傳送：nonce 與簽章是
 * 正規、不補位的 base64url。簽署者是送出這則 signaling 訊息的節點本身，房號等於 signaling 範圍的房號。
 */
export interface SignalRoomRecord {
  payload: { readonly roomId: string } & Readonly<Record<string, unknown>>;
  /** 毫秒 epoch。 */
  timestamp: number;
  signer: PeerId;
  /** 16 位元組 nonce 的 base64url。 */
  nonce: string;
  /** 64 位元組 Ed25519 簽章的 base64url。 */
  signature: string;
}

/** 點對點轉發的 signaling 訊息：WebRTC 握手 3 型與房間頻道紀錄（server wire 協議另有完整型別）。 */
export type SignalMessage =
  | { type: 'sdp-offer'; sdp: string }
  | { type: 'sdp-answer'; sdp: string }
  | { type: 'ice-candidate'; candidate: RTCIceCandidateInit }
  | { type: 'room-record'; record: SignalRoomRecord };

/** matchmaking 用來形成相容候選集合的玩家條件。 */
export interface MatchCriteria {
  trueSkillMu: number;
  trueSkillSigma: number;
}
