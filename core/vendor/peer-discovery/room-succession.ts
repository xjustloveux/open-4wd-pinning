/**
 * 房主繼任與合併的共用型別與判定：Gossip 內嵌簽章（nonce 與簽章以 base64url 字串承載）、關房訊息、房主
 * 簽署的繼任名冊、成員簽署的房主承認、繼任系譜，以及兩位並存房主的合併方向與分岔起點。發現表與房間協議
 * 共用本檔。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import type { PeerId, Signature, SignedPayload } from '@open4wd/interfaces';
import { Protocol } from '@open4wd/system-constants';
import { lowercaseHex } from '../encoding/bytes';
import { verifySignedPayload } from '../key-manager/signed-payload';
import { parseRoomId, type RoomId } from '../room-identity';

/**
 * Gossip payload 內嵌的簽章 envelope：欄位與 SignedPayload 相同，nonce 與簽章以正規、不補位的
 * base64url 字串表示。
 */
export interface EmbeddedSigned<T> {
  payload: T;
  /** 毫秒 epoch。 */
  timestamp: number;
  signer: PeerId;
  /** 16 位元組 nonce 的 base64url。 */
  nonce: string;
  /** 64 位元組 Ed25519 簽章的 base64url。 */
  signature: string;
}

/**
 * 一位房主的一次接任：身分、房主世代與憑據。憑據是他接任所憑的前任名冊的內容摘要（rosterDigest）：同一身分在同一
 * 世代先後兩次憑不同的名冊接任時，憑據不同；兩次憑同一份名冊時三者都相同，本模組視為同一次接任。世代 0 以房號辨認，
 * 沒有憑據；世代大於 0 而來源沒有記載憑據時為 undefined。
 */
export interface HostInstance {
  readonly host: PeerId;
  readonly epoch: number;
  readonly basis: string | undefined;
}

/** 房主簽署的繼任名冊；名單每次變動都重簽，序號在同一房號與同一次接任內嚴格遞增。 */
export interface RoomSuccessionRosterPayload {
  type: 'room-succession-roster';
  roomId: RoomId;
  /** 名冊簽署者，也就是簽署當時的房主。 */
  hostPeerId: PeerId;
  /** 簽署當時的房主世代：建房為 0，每次繼任加 1。 */
  hostEpoch: number;
  /** 簽署者這一次接任的憑據（HostInstance）；世代 0 省略。 */
  hostBasis?: string;
  /** 名冊序號：同一次接任內嚴格遞增。 */
  rosterSeq: number;
  /**
   * 移出序號：簽署者的同一次接任內從 0 起算；房主踢人、開賽前取消缺席成員，以及送出離開訊息的成員移出
   * 名單時各加 1，其餘名單變動不變。名冊序號較大的名冊，移出序號不小於序號較小者。
   */
  exclusionSeq: number;
  /** 參賽者依進房順序排列，含房主。 */
  members: PeerId[];
}

/** 參賽者入房後簽給房主的承認：簽署者是指定房主世代房內的成員。 */
export interface RoomHostAckPayload {
  type: 'room-host-ack';
  roomId: RoomId;
  /** 簽署承認的成員。 */
  peerId: PeerId;
  /** 承認的房主；不是簽署者本人。 */
  hostPeerId: PeerId;
  hostEpoch: number;
  /** 承認的房主那一次接任的憑據（HostInstance）；世代 0 省略。 */
  hostBasis?: string;
}

/** 一間房保存與一次轉交的房主承認份數上限。 */
export const ROOM_HOST_ACKS_MAX = 64;

/** URL 安全的 base64 字母表。 */
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** 以正規、不補位的 base64url 編碼位元組。 */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = '';
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const block = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    out +=
      BASE64URL_ALPHABET[(block >>> 18) & 63]! +
      BASE64URL_ALPHABET[(block >>> 12) & 63]! +
      BASE64URL_ALPHABET[(block >>> 6) & 63]! +
      BASE64URL_ALPHABET[block & 63]!;
  }
  const rest = bytes.length - index;
  if (rest === 1) {
    const block = bytes[index]! << 16;
    out += BASE64URL_ALPHABET[(block >>> 18) & 63]! + BASE64URL_ALPHABET[(block >>> 12) & 63]!;
  } else if (rest === 2) {
    const block = (bytes[index]! << 16) | (bytes[index + 1]! << 8);
    out +=
      BASE64URL_ALPHABET[(block >>> 18) & 63]! +
      BASE64URL_ALPHABET[(block >>> 12) & 63]! +
      BASE64URL_ALPHABET[(block >>> 6) & 63]!;
  }
  return out;
}

/** 解碼正規、不補位且恰好 length 位元組的 base64url；任何其他表示回傳 null。 */
export function base64UrlToBytes(value: unknown, length: number): Uint8Array | null {
  if (typeof value !== 'string' || value.length !== Math.ceil((length * 4) / 3)) return null;
  const bytes = new Uint8Array(length);
  let buffer = 0;
  let bits = 0;
  let written = 0;
  for (const character of value) {
    const digit = BASE64URL_ALPHABET.indexOf(character);
    if (digit < 0) return null;
    buffer = ((buffer << 6) | digit) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (written >= length) return null;
      bytes[written++] = (buffer >>> bits) & 0xff;
    }
  }
  if (written !== length) return null;
  return bytesToBase64Url(bytes) === value ? bytes : null;
}

/** 字串長度介於 1 與上限之間。 */
function isBoundedString(value: unknown, maxChars: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars;
}

/** 合法的節點身分字串。 */
function isPeerId(value: unknown): value is PeerId {
  return isBoundedString(value, Protocol.security.P2P_MESSAGE_SIGNER_MAX_CHARS);
}

/** 非負安全整數。 */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 純物件（非陣列、非 null）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 物件恰好只有指定的鍵。 */
function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return (
    own.length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

/** 接任的憑據：世代 0 沒有，世代大於 0 時為小寫十六進位的 SHA-256 摘要。 */
export function isHostBasis(value: unknown, hostEpoch: number): value is string | undefined {
  return hostEpoch === 0
    ? value === undefined
    : typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/** 有憑據時帶 hostBasis 欄位的物件；沒有時為空物件。 */
export function hostBasisField(basis: string | undefined): { hostBasis?: string } {
  return basis === undefined ? {} : { hostBasis: basis };
}

/** 封閉 schema 中憑據欄位的鍵：物件帶有 hostBasis 時才列入，內容由 isHostBasis 檢查。 */
function hostBasisKey(value: Record<string, unknown>): readonly string[] {
  return 'hostBasis' in value ? ['hostBasis'] : [];
}

/** 繼任名冊 payload 的封閉 schema：名單 1 至每場人數上限位、不重複且含簽署的房主。 */
export function isRoomSuccessionRosterPayload(
  value: unknown,
): value is RoomSuccessionRosterPayload {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      'type',
      'roomId',
      'hostPeerId',
      'hostEpoch',
      'rosterSeq',
      'exclusionSeq',
      'members',
      ...hostBasisKey(value),
    ]) ||
    value['type'] !== 'room-succession-roster' ||
    parseRoomId(value['roomId']) === null ||
    !isPeerId(value['hostPeerId']) ||
    !isNonNegativeInteger(value['hostEpoch']) ||
    !isHostBasis(value['hostBasis'], value['hostEpoch']) ||
    !isNonNegativeInteger(value['rosterSeq']) ||
    !isNonNegativeInteger(value['exclusionSeq'])
  )
    return false;
  const members = value['members'];
  return (
    Array.isArray(members) &&
    members.length >= 1 &&
    members.length <= Protocol.matchmaking.PLAYERS_PER_RACE_MAX &&
    members.every(isPeerId) &&
    new Set(members).size === members.length &&
    members.includes(value['hostPeerId'])
  );
}

/** 房主承認 payload 的封閉 schema：成員與房主是不同的身分。 */
export function isRoomHostAckPayload(value: unknown): value is RoomHostAckPayload {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      'type',
      'roomId',
      'peerId',
      'hostPeerId',
      'hostEpoch',
      ...hostBasisKey(value),
    ]) &&
    value['type'] === 'room-host-ack' &&
    parseRoomId(value['roomId']) !== null &&
    isPeerId(value['peerId']) &&
    isPeerId(value['hostPeerId']) &&
    value['peerId'] !== value['hostPeerId'] &&
    isNonNegativeInteger(value['hostEpoch']) &&
    isHostBasis(value['hostBasis'], value['hostEpoch'])
  );
}

/** 讓位對象的封閉 schema：房主身分與房主世代。 */
function isYieldTarget(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['hostPeerId', 'hostEpoch']) &&
    isPeerId(value['hostPeerId']) &&
    isNonNegativeInteger(value['hostEpoch'])
  );
}

/**
 * 關房 payload 的封閉 schema：房號、原因、房主世代與移出序號；原因為 host-yielded 時必附讓位對象，其餘
 * 原因不附。
 */
export function isRoomClosePayload(value: unknown): value is RoomClosePayload {
  if (!isRecord(value)) return false;
  const yielded = value['reason'] === 'host-yielded';
  return (
    hasExactKeys(value, [
      'type',
      'roomId',
      'reason',
      'hostEpoch',
      'exclusionSeq',
      ...(yielded ? ['yieldedTo'] : []),
    ]) &&
    value['type'] === 'room-close' &&
    parseRoomId(value['roomId']) !== null &&
    (yielded
      ? isYieldTarget(value['yieldedTo'])
      : ['race-over', 'host-left', 'room-closed', 'expired'].includes(String(value['reason']))) &&
    isNonNegativeInteger(value['hostEpoch']) &&
    isNonNegativeInteger(value['exclusionSeq'])
  );
}

/** 卸任的關房：原因為 host-left 的關房 payload。 */
export function isHostLeftClosePayload(value: unknown): value is RoomClosePayload {
  return isRoomClosePayload(value) && value.reason === 'host-left';
}

/** 內嵌簽章 envelope 的封閉 schema；payload 由呼叫端提供的判斷式檢查。 */
export function isEmbeddedSigned<T>(
  value: unknown,
  isPayload: (payload: unknown) => payload is T,
): value is EmbeddedSigned<T> {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['payload', 'timestamp', 'signer', 'nonce', 'signature']) &&
    isPayload(value['payload']) &&
    isNonNegativeInteger(value['timestamp']) &&
    isPeerId(value['signer']) &&
    base64UrlToBytes(value['nonce'], Protocol.security.P2P_MESSAGE_NONCE_BYTES) !== null &&
    base64UrlToBytes(value['signature'], Protocol.security.ED25519_SIGNATURE_BYTES) !== null
  );
}

/** 將已簽 envelope 轉為可放進 Gossip payload 的內嵌形式，不重新簽署。 */
export function embedSigned<T>(signed: SignedPayload<T>): EmbeddedSigned<T> {
  return {
    payload: signed.payload,
    timestamp: signed.timestamp,
    signer: signed.signer,
    nonce: bytesToBase64Url(signed.nonce),
    signature: bytesToBase64Url(signed.signature),
  };
}

/**
 * 還原內嵌簽章並驗證簽章（不檢查時效、不收錄 nonce）；編碼不正規或簽章不符回傳 null。
 */
export function verifyEmbeddedSigned<T>(embedded: EmbeddedSigned<T>): SignedPayload<T> | null {
  const nonce = base64UrlToBytes(embedded.nonce, Protocol.security.P2P_MESSAGE_NONCE_BYTES);
  const signature = base64UrlToBytes(embedded.signature, Protocol.security.ED25519_SIGNATURE_BYTES);
  if (nonce === null || signature === null) return null;
  const signed: SignedPayload<T> = {
    payload: embedded.payload,
    timestamp: embedded.timestamp,
    nonce,
    signer: embedded.signer,
    signature: signature as Signature,
  };
  try {
    return verifySignedPayload(signed) ? signed : null;
  } catch {
    return null;
  }
}

/** 名冊內容摘要：payload 的 dag-cbor 編碼取 SHA-256，以小寫十六進位表示。 */
export function rosterDigest(payload: RoomSuccessionRosterPayload): string {
  const encoded = dagCbor.encode(payload);
  return lowercaseHex(
    sha256(new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength)),
  );
}

/**
 * 名冊上排在 predecessor 之後第 rank 位的成員（循環序，rank 從 1 起算）；predecessor 不在名冊或
 * rank 不在 1 到名冊人數減一之間時回傳 null。
 */
export function successorAt(
  members: readonly PeerId[],
  predecessor: PeerId,
  rank: number,
): PeerId | null {
  const start = members.indexOf(predecessor);
  if (start < 0 || !Number.isSafeInteger(rank) || rank < 1 || rank >= members.length) return null;
  return members[(start + rank) % members.length] ?? null;
}

/** 繼任系譜上的一代的摘要。 */
export interface LineageGeneration {
  readonly predecessor: PeerId;
  readonly predecessorEpoch: number;
  /** 前任那一次接任的憑據，取自他簽署的名冊；世代 0 為 undefined。 */
  readonly predecessorBasis: string | undefined;
  /** 這一代的繼任者：下一代的前任；最後一代為紀錄的房主。 */
  readonly successor: PeerId;
  readonly rosterSeq: number;
  readonly exclusionSeq: number;
  /** 這份名冊的內容摘要，也是繼任者這一次接任的憑據。 */
  readonly rosterDigest: string;
  /** 前任簽署這份名冊的時戳。 */
  readonly rosterTimestamp: number;
  readonly rank: number;
  /** 前任簽署的名冊成員（依名冊順序）。 */
  readonly members: readonly PeerId[];
  /** 這一代附帶的前任關房。 */
  readonly close: EmbeddedSigned<RoomClosePayload> | undefined;
  /**
   * 這一代前任最後已知的簽署時戳：附帶關房的時戳；發現表接受繼任公告時再取表內記載前任本人的紀錄，以及表內
   * 其他紀錄系譜上同一位前任同一世代的這個值，取最大者。都沒有時為負無限大。
   */
  readonly lastTimestamp: number;
}

/**
 * payload 可取代手上的名冊 held：手上沒有名冊；held 屬於別的房號或別的房主；或屬於同一位房主，而 payload 的房主世代
 * 較大，或世代相同而出自另一次接任，或同一次接任中名冊序號較大且移出序號不較小。簽署者是不是目前的房主由呼叫端
 * 檢查。
 */
export function replacesRoster(
  payload: RoomSuccessionRosterPayload,
  held: RoomSuccessionRosterPayload | undefined,
): boolean {
  return (
    held === undefined ||
    held.roomId !== payload.roomId ||
    held.hostPeerId !== payload.hostPeerId ||
    held.hostEpoch < payload.hostEpoch ||
    (held.hostEpoch === payload.hostEpoch &&
      (held.hostBasis !== payload.hostBasis ||
        (payload.rosterSeq > held.rosterSeq && payload.exclusionSeq >= held.exclusionSeq)))
  );
}

/** 一位房主世代與其系譜（由遠到近，最後一代的繼任者是這位房主）。 */
export interface HostLineage {
  readonly host: PeerId;
  readonly epoch: number;
  readonly generations: readonly LineageGeneration[];
}

/** 房主線的房主這一次接任；沒有系譜時憑據為 undefined。 */
export function instanceOf({ host, epoch, generations }: HostLineage): HostInstance {
  return { host, epoch, basis: generations.at(-1)?.rosterDigest };
}

/** 這一代前任的那一次接任。 */
export function predecessorInstanceOf(generation: LineageGeneration): HostInstance {
  const { predecessor: host, predecessorEpoch: epoch, predecessorBasis: basis } = generation;
  return { host, epoch, basis };
}

/** 同一次接任：身分與世代相同，而且憑據相同；任一方沒有記載憑據時只比身分與世代。 */
export function sameInstance(a: HostInstance, b: HostInstance): boolean {
  return (
    a.host === b.host &&
    a.epoch === b.epoch &&
    (a.basis === b.basis || a.basis === undefined || b.basis === undefined)
  );
}

/**
 * 繼任公告附帶的證明（含系譜）由遠到近的每一代；公告者就是前任、公告世代不是前任世代加 1，或系譜結構
 * 不符（見 lineageGenerations）時為 null。不驗簽章。
 */
export function announcedGenerations({
  payload,
  signer,
}: SignedPayload<RoomAnnouncePayload>): LineageGeneration[] | null {
  const claim = payload.succession!;
  if (claim.predecessor === signer || payload.hostEpoch !== claim.predecessorEpoch + 1) return null;
  return lineageGenerations(claim, signer, payload.roomId);
}

/**
 * 繼任證明（含系譜）由遠到近的每一代：每一代的名冊由該代前任簽署、名冊上的房主是前任、房號相同、
 * 名冊世代等於前任世代，前任世代逐代加 1，名冊所載的接任憑據等於上一代名冊的摘要，繼任者是名冊上排在
 * 前任之後第 rank 位（最後一代的繼任者是 host）；附帶的前任關房由該代前任簽署、原因為 host-left、
 * 房號與世代相同，所載移出序號不大於名冊所載。任一代不符時回傳 null。不驗簽章。每一代前任最後已知的
 * 簽署時戳取附帶關房的時戳，沒有時為負無限大。
 */
export function lineageGenerations(
  claim: RoomSuccessionClaim,
  host: PeerId,
  roomId: RoomId,
): LineageGeneration[] | null {
  const links: readonly RoomSuccessionLink[] = [...(claim.lineage ?? []), claim];
  const generations: LineageGeneration[] = [];
  for (let index = 0; index < links.length; index++) {
    const link = links[index]!;
    const next = links[index + 1];
    const successor = next === undefined ? host : next.predecessor;
    const roster = link.roster;
    const close = link.predecessorClose;
    if (
      roster.signer !== link.predecessor ||
      roster.payload.hostPeerId !== link.predecessor ||
      roster.payload.roomId !== roomId ||
      roster.payload.hostEpoch !== link.predecessorEpoch ||
      (next !== undefined && next.predecessorEpoch !== link.predecessorEpoch + 1) ||
      (index > 0 && roster.payload.hostBasis !== generations[index - 1]!.rosterDigest) ||
      successorAt(roster.payload.members, link.predecessor, link.rank) !== successor
    )
      return null;
    if (
      close !== undefined &&
      (close.signer !== link.predecessor ||
        close.payload.reason !== 'host-left' ||
        close.payload.roomId !== roomId ||
        close.payload.hostEpoch !== link.predecessorEpoch ||
        roster.payload.exclusionSeq < close.payload.exclusionSeq)
    )
      return null;
    generations.push({
      predecessor: link.predecessor,
      predecessorEpoch: link.predecessorEpoch,
      predecessorBasis: roster.payload.hostBasis,
      successor,
      rosterSeq: roster.payload.rosterSeq,
      exclusionSeq: roster.payload.exclusionSeq,
      rosterDigest: rosterDigest(roster.payload),
      rosterTimestamp: roster.timestamp,
      rank: link.rank,
      members: roster.payload.members,
      close,
      lastTimestamp: close?.timestamp ?? Number.NEGATIVE_INFINITY,
    });
  }
  return generations;
}

/** 繼任證明內嵌的名冊、前任關房與系譜上每一代名冊、前任關房的簽章都有效。 */
export function claimSignaturesValid(claim: RoomSuccessionClaim): boolean {
  return [...(claim.lineage ?? []), claim].every(
    (link) =>
      verifyEmbeddedSigned(link.roster) !== null &&
      (link.predecessorClose === undefined || verifyEmbeddedSigned(link.predecessorClose) !== null),
  );
}

/**
 * 房主線 ancestor 的房主這一次接任（sameInstance）在系譜 generations 上作為前任的那一代的索引；不在系譜上時回傳
 * -1。
 */
export function ancestorIndex(
  ancestor: HostLineage,
  generations: readonly LineageGeneration[],
): number {
  return instanceIndex(instanceOf(ancestor), generations);
}

/** 一次接任在系譜上作為前任的那一代的索引；不在系譜上時回傳 -1。 */
function instanceIndex(instance: HostInstance, generations: readonly LineageGeneration[]): number {
  return generations.findIndex((generation) =>
    sameInstance(predecessorInstanceOf(generation), instance),
  );
}

/**
 * 兩條線的分歧：分歧點是兩條線上世代最大的共同接任（sameInstance），a、b 是兩方由分歧點接出的一代；一方以分歧點為
 * 目前房主時該方為 undefined。沒有共同的接任，或兩方的目前房主是同一身分同一世代時為 null。
 */
interface Divergence {
  readonly pivot: HostInstance;
  readonly a: LineageGeneration | undefined;
  readonly b: LineageGeneration | undefined;
}

/** 兩條線的分歧，見 Divergence。 */
function divergenceOf(a: HostLineage, b: HostLineage): Divergence | null {
  if (a.host === b.host && a.epoch === b.epoch) return null;
  const hostB = instanceOf(b);
  for (const pivot of [instanceOf(a), ...a.generations.map(predecessorInstanceOf).reverse()]) {
    const stepB = b.generations[instanceIndex(pivot, b.generations)];
    if (stepB === undefined && !sameInstance(hostB, pivot)) continue;
    return { pivot, a: a.generations[instanceIndex(pivot, a.generations)], b: stepB };
  }
  return null;
}

/**
 * 同一前任世代的兩份繼任證明：名冊序號較大者勝；序號相同而名冊相同時順位較小者勝；序號相同而
 * 名冊不同時名冊摘要字典序較小者勝。
 */
export function succeeds(
  candidate: Pick<LineageGeneration, 'rosterSeq' | 'rosterDigest' | 'rank'>,
  current: Pick<LineageGeneration, 'rosterSeq' | 'rosterDigest' | 'rank'>,
): boolean {
  if (candidate.rosterSeq !== current.rosterSeq) return candidate.rosterSeq > current.rosterSeq;
  if (candidate.rosterDigest === current.rosterDigest) return candidate.rank < current.rank;
  return candidate.rosterDigest < current.rosterDigest;
}

/** 一份簽章已驗證、簽署者等於 peerId 的房主承認。 */
export type VerifiedHostAck = Pick<SignedPayload<RoomHostAckPayload>, 'payload' | 'timestamp'>;

/** 還原並驗證內嵌的房主承認：簽署者等於 peerId 且簽章有效；不符時為 null。 */
export function verifyEmbeddedHostAck(
  ack: EmbeddedSigned<RoomHostAckPayload>,
): SignedPayload<RoomHostAckPayload> | null {
  return ack.signer === ack.payload.peerId ? verifyEmbeddedSigned(ack) : null;
}

/** 公告者這一次接任的憑據：繼任證明的名冊摘要；沒有附證明時為 undefined。 */
export function announcedBasis({ succession }: RoomAnnouncePayload): string | undefined {
  return succession === undefined ? undefined : rosterDigest(succession.roster.payload);
}

/**
 * 公告附帶的房主承認全部有效：每一份的房號與公告相同、簽署者等於 peerId、承認的對象是公告者本人或
 * 公告繼任證明（含系譜）上的一位前任的那一次接任，而且簽章有效。沒有附帶承認時為 true。
 */
export function announcedAcksValid({ payload }: SignedPayload<RoomAnnouncePayload>): boolean {
  const acks = payload.acks ?? [];
  if (acks.length === 0) return true;
  const claim = payload.succession;
  const hosts = new Set([hostKey(payload.hostPeerId, payload.hostEpoch, announcedBasis(payload))]);
  for (const link of claim === undefined ? [] : [...(claim.lineage ?? []), claim])
    hosts.add(hostKey(link.predecessor, link.predecessorEpoch, link.roster.payload.hostBasis));
  return (
    acks.every(
      ({ payload: ack }) =>
        ack.roomId === payload.roomId &&
        hosts.has(hostKey(ack.hostPeerId, ack.hostEpoch, ack.hostBasis)),
    ) && acks.every((ack) => verifyEmbeddedHostAck(ack) !== null)
  );
}

/** 一次接任的鍵：房主世代，有憑據時附憑據。 */
export function hostKey(host: PeerId, epoch: number, basis?: string): string {
  return `${epoch}:${host}${basis === undefined ? '' : `:${basis}`}`;
}

/** 房主線上每一位房主的那一次接任，由遠到近，最後一位是目前房主。 */
export function instancesOf(line: HostLineage): HostInstance[] {
  return [...line.generations.map(predecessorInstanceOf), instanceOf(line)];
}

/** 合併判定的一方：房主線與這位房主最近一則公告的簽署時戳。 */
export interface MergeSide {
  readonly lineage: HostLineage;
  readonly announcedAt: number;
}

/** 兩位並存房主的合併方向：勝方，或兩方都不讓。 */
export type MergeOutcome = 'a' | 'b' | 'unrelated';

/**
 * 主張一條線的身分：分歧點之後的每一位房主；這條線以分歧點為目前房主時是他本人。epoch 是分歧點的世代。
 */
function claimantsOf({ host, generations }: HostLineage, epoch: number): ReadonlySet<PeerId> {
  return new Set([
    host,
    ...generations
      .filter(({ predecessorEpoch }) => predecessorEpoch > epoch)
      .map(({ predecessor }) => predecessor),
  ]);
}

/** 承認的對象是 line 上世代大於 epoch 的房主的那一次接任：身分、世代與憑據都相同。 */
function acknowledgesAfter(
  { payload }: VerifiedHostAck,
  line: HostLineage,
  epoch: number,
): boolean {
  return (
    payload.hostEpoch > epoch &&
    instancesOf(line).some(
      ({ host, epoch: at, basis }) =>
        host === payload.hostPeerId && at === payload.hostEpoch && basis === payload.hostBasis,
    )
  );
}

/** 每位身分對 line 上世代大於 epoch 的房主簽過的承認中最晚的簽署時戳；沒有簽過的身分不在其中。 */
function joinedAfter(
  line: HostLineage,
  epoch: number,
  acks: readonly VerifiedHostAck[],
): ReadonlyMap<PeerId, number> {
  const joined = new Map<PeerId, number>();
  for (const ack of acks) {
    const { peerId } = ack.payload;
    if (acknowledgesAfter(ack, line, epoch))
      joined.set(peerId, Math.max(joined.get(peerId) ?? 0, ack.timestamp));
  }
  return joined;
}

/** 一條線在分歧點那一代的根據：名冊序號、名冊摘要與名冊上的順位。 */
type Standing = Pick<LineageGeneration, 'rosterSeq' | 'rosterDigest' | 'rank'>;

/**
 * line 在分歧點 epoch 那一代 step 的根據：目前房主須能由分歧點的名冊，經線上房主各自簽署的名冊逐步交接而得；取世代
 * 最小、由分歧點的名冊直接接到的一位房主的順位。接不到時為 null。每一步由名冊的簽署者交給名冊上的一位後來的房主，
 * 接手者在取得這份名冊之後進過對方那條線（heldBeforeJoining）時這一步不成立。
 */
function standingOf(
  line: HostLineage,
  step: LineageGeneration,
  epoch: number,
  rivalSeq: number,
  joined: ReadonlyMap<PeerId, number>,
): Standing | null {
  const hands = (generation: LineageGeneration, host: PeerId): boolean =>
    generation.members.includes(host) &&
    !heldBeforeJoining(generation, joined.get(host), generation === step ? rivalSeq : null);
  const reachable = [line.host];
  for (const generation of [...line.generations].reverse())
    if (generation.predecessorEpoch > epoch && reachable.some((host) => hands(generation, host)))
      reachable.unshift(generation.predecessor);
  const entry = reachable.find((host) => hands(step, host));
  if (entry === undefined) return null;
  const { members, rosterSeq, rosterDigest: digest } = step;
  const rank = successionRank(members, step.predecessor, entry);
  return { rosterSeq, rosterDigest: digest, rank };
}

/**
 * 名冊 generation 依序號或時戳是否不晚於名冊上一位成員的承認。joinedAt 是他簽過、對象與對方線上在分歧點之後的房主
 * 身分、世代、憑據都相同的承認（joinedAfter）中最晚的簽署時戳；沒有時為 undefined，回傳 false。憑同一份名冊先後接任
 * 兩次時憑據相同，給任何一次的承認都計入。有 joinedAt 時，下列任一項成立即為 true：
 * - generation 由分歧點交出，名冊序號不大於對方接任所憑的分歧點名冊的序號 rivalSeq。兩份的簽署者與憑據相同，憑
 *   rivalSeq 那份名冊的接任都在它簽署之後。其餘各代的 rivalSeq 為 null。
 * - 名冊的簽署時戳不晚於 joinedAt。
 */
function heldBeforeJoining(
  { rosterSeq, rosterTimestamp }: LineageGeneration,
  joinedAt: number | undefined,
  rivalSeq: number | null,
): boolean {
  if (joinedAt === undefined) return false;
  return rosterTimestamp <= joinedAt || (rivalSeq !== null && rosterSeq <= rivalSeq);
}

/** successor 在名冊上排在 predecessor 之後的第幾位（循環序）。 */
function successionRank(
  members: readonly PeerId[],
  predecessor: PeerId,
  successor: PeerId,
): number {
  const distance = members.indexOf(successor) - members.indexOf(predecessor);
  return (distance + members.length) % members.length;
}

/**
 * 目前房主在接任所憑的名冊之後進過對方那條線時，為最後一次的承認簽署時戳；其餘為負無限大。joined 為對方那條線的承認
 * （joinedAfter），epoch 是分歧點的世代，rivalSeq 是對方接任所憑的分歧點名冊序號。
 */
function joinedAfterTakeover(
  { host, generations }: HostLineage,
  epoch: number,
  rivalSeq: number,
  joined: ReadonlyMap<PeerId, number>,
): number {
  const last = generations.at(-1)!;
  const joinedAt = joined.get(host);
  return heldBeforeJoining(last, joinedAt, last.predecessorEpoch === epoch ? rivalSeq : null)
    ? joinedAt!
    : Number.NEGATIVE_INFINITY;
}

/**
 * 兩位並存房主誰讓誰。輸入相同時對調兩方得到相同的勝方。acks 是同一房號、簽章已驗證的房主承認。依序：
 * 1. 找分歧點（divergenceOf）：兩條線上世代最大的共同接任。沒有時為 unrelated。以下「進過對方那條線」指簽過
 *    承認、對象的身分、世代與憑據和對方在分歧點之後的一位房主相同；憑同一份名冊先後接任兩次時，兩次的承認都算。
 * 2. 一方以分歧點為目前房主：他沒有進過對方那條線，而且公告時戳晚於對方那一代所記他最後已知的簽署時戳時由他勝，
 *    其餘由對方勝。
 * 3. 兩方都由分歧點接出：各自計算在分歧點那一代的根據（standingOf）。接手者進過對方那條線時，不晚於最後一次的
 *    名冊（heldBeforeJoining）不能使他接任，其餘名冊照常；憑不同名冊的另一次接任收過的承認不列入。只有一方有根據時
 *    由他勝；都沒有時，目前房主本人沒有在接任所憑的名冊之後進過對方那條線的一方勝，兩位都進過時承認較晚的一方輸。
 * 4. 分歧點的承認：兩方憑他簽署的不同名冊接任，而他只進過其中一方那條線時，由那一方勝。
 * 5. 其餘依同一前任世代的競爭規則（succeeds）比較兩方的根據；沒有根據，或兩方的根據是同一位房主時，比較兩方在
 *    那一代的繼任者。
 */
export function mergeOutcome(
  a: MergeSide,
  b: MergeSide,
  acks: readonly VerifiedHostAck[],
): MergeOutcome {
  const divergence = divergenceOf(a.lineage, b.lineage);
  if (divergence === null) return 'unrelated';
  const { pivot, a: stepA, b: stepB } = divergence;
  const joinedA = joinedAfter(a.lineage, pivot.epoch, acks);
  const joinedB = joinedAfter(b.lineage, pivot.epoch, acks);
  if (stepA === undefined)
    return !joinedB.has(pivot.host) && a.announcedAt > stepB!.lastTimestamp ? 'a' : 'b';
  if (stepB === undefined)
    return !joinedA.has(pivot.host) && b.announcedAt > stepA.lastTimestamp ? 'b' : 'a';
  const standingA = standingOf(a.lineage, stepA, pivot.epoch, stepB.rosterSeq, joinedB);
  const standingB = standingOf(b.lineage, stepB, pivot.epoch, stepA.rosterSeq, joinedA);
  if ((standingA === null) !== (standingB === null)) return standingB === null ? 'a' : 'b';
  if (standingA === null) {
    const leftA = joinedAfterTakeover(a.lineage, pivot.epoch, stepB.rosterSeq, joinedB);
    const leftB = joinedAfterTakeover(b.lineage, pivot.epoch, stepA.rosterSeq, joinedA);
    if (leftA !== leftB) return leftA < leftB ? 'a' : 'b';
  }
  if (
    stepA.rosterDigest !== stepB.rosterDigest &&
    joinedA.has(pivot.host) !== joinedB.has(pivot.host)
  )
    return joinedA.has(pivot.host) ? 'a' : 'b';
  // 名冊不同時 succeeds 不比較順位，順位相等只在同一份名冊上代表同一位房主。
  const same = standingA?.rank === standingB?.rank;
  return succeeds(same ? stepA : standingA!, same ? stepB : standingB!) ? 'a' : 'b';
}

/**
 * other 相對於 reference 的分岔起點鍵；沒有關係時為 null。分歧點以他的那一次接任（hostKey）辨認。
 * - other 以分歧點（divergenceOf）為目前房主：分歧點。
 * - 兩方憑分歧點簽署的不同名冊接任：分歧點。
 * - 其餘：分歧點的下一個世代與 other 在那一代的繼任者。
 */
export function forkRootOf(reference: HostLineage, other: HostLineage): string | null {
  const divergence = divergenceOf(reference, other);
  if (divergence === null) return null;
  const { pivot, a, b } = divergence;
  if (b === undefined) return `ancestor:${hostKey(pivot.host, pivot.epoch, pivot.basis)}`;
  return a !== undefined && a.rosterDigest !== b.rosterDigest
    ? `roster:${hostKey(pivot.host, pivot.epoch, pivot.basis)}`
    : `successor:${hostKey(b.successor, pivot.epoch + 1, b.rosterDigest)}`;
}

/**
 * other 相對於 reference 的對手鍵，合併的冷卻與先後以它計算；沒有關係時為 null。兩方憑分歧點簽署的不同名冊接任、
 * 而 other 在那一代的繼任者在 known 內時，為分岔起點加上那位繼任者；其餘為分岔起點（forkRootOf）。
 */
export function mergeRivalKeyOf(
  reference: HostLineage,
  other: HostLineage,
  known: ReadonlySet<PeerId>,
): string | null {
  const root = forkRootOf(reference, other);
  const { a, b } = divergenceOf(reference, other) ?? {};
  return a !== undefined &&
    b !== undefined &&
    a.rosterDigest !== b.rosterDigest &&
    known.has(b.successor)
    ? `${root}:${b.successor}`
    : root;
}

/**
 * 簽章公告宣告的房主線與簽署時戳；附繼任證明時逐代檢查結構與簽章，任一項不符、或世代大於 0 而沒有附證明時為
 * null。公告本身的簽章由呼叫端驗證。
 */
export function announcedSide(announcement: SignedPayload<RoomAnnouncePayload>): MergeSide | null {
  const { payload, signer, timestamp } = announcement;
  const claim = payload.succession;
  const generations = claim === undefined ? [] : announcedGenerations(announcement);
  if (payload.hostPeerId !== signer || generations === null) return null;
  if (claim === undefined ? payload.hostEpoch !== 0 : !claimSignaturesValid(claim)) return null;
  return {
    lineage: { host: signer, epoch: payload.hostEpoch, generations },
    announcedAt: timestamp,
  };
}

/**
 * 對本方有用的房主承認：對手的主張人（claimantsOf）與分歧點的房主承認過本方在分歧點之後的房主（mergeOutcome 第 2 至
 * 第 4 步）。每位對手每位簽署者取簽署時戳最晚的一份，對手本人的在前，其餘由晚到早；先依 rivals 的順序各取一份，
 * 再各取下一份，至多 limit 份。
 */
export function usefulAcks(
  own: HostLineage,
  rivals: readonly HostLineage[],
  acks: readonly SignedPayload<RoomHostAckPayload>[],
  limit: number,
): SignedPayload<RoomHostAckPayload>[] {
  const perRival = rivals.map((rival) => {
    const pivot = divergenceOf(own, rival)?.pivot;
    if (pivot === undefined) return [];
    const claimants = claimantsOf(rival, pivot.epoch);
    const latest = new Map<PeerId, SignedPayload<RoomHostAckPayload>>();
    for (const ack of acks) {
      const { peerId } = ack.payload;
      if (!claimants.has(peerId) && peerId !== pivot.host) continue;
      if (!acknowledgesAfter(ack, own, pivot.epoch)) continue;
      if ((latest.get(peerId)?.timestamp ?? Number.NEGATIVE_INFINITY) < ack.timestamp)
        latest.set(peerId, ack);
    }
    return [...latest.values()].sort(
      (a, b) =>
        Number(b.signer === rival.host) - Number(a.signer === rival.host) ||
        b.timestamp - a.timestamp,
    );
  });
  const rounds = Math.max(0, ...perRival.map((found) => found.length));
  const ordered = Array.from({ length: rounds }, (_, round) =>
    perRival.flatMap((found) => found.slice(round, round + 1)),
  ).flat();
  return [...new Set(ordered)].slice(0, limit);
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
