/**
 * 一間房的房主承認保存：發現表、房主端與成員端共用。以簽署者與承認的那一次接任為鍵；份數超過上限時依承認與本機
 * 房主線的關係決定捨棄的順序。
 */
import type { PeerId, SignedPayload } from '@open4wd/interfaces';
import {
  hostKey,
  instancesOf,
  ROOM_HOST_ACKS_MAX,
  type HostLineage,
  type RoomHostAckPayload,
} from './room-succession';
import { ROOM_SUCCESSION_LINEAGE_MAX } from './topics';

/** 每位簽署者保存的份數上限：一條房主線（系譜連同本代）的代數。 */
export const ROOM_HOST_ACKS_PER_SIGNER_MAX = ROOM_SUCCESSION_LINEAGE_MAX + 1;

/** 本機認定的房主線：份數超過上限時據以排出捨棄順序。 */
export interface HostAckScope {
  /** 線上任一代名冊的成員、各位房主與呼叫端指定的房內成員。 */
  readonly signers: ReadonlySet<PeerId>;
  /** 線上各位房主的那一次接任（hostKey）。 */
  readonly hosts: ReadonlySet<string>;
}

/** 這份承認的對象在 scope 的房主線上。 */
export function acknowledgesLine(
  { payload }: SignedPayload<RoomHostAckPayload>,
  { hosts }: Pick<HostAckScope, 'hosts'>,
): boolean {
  return hosts.has(hostKey(payload.hostPeerId, payload.hostEpoch, payload.hostBasis));
}

/** 保存的一份承認。 */
interface HeldAck {
  readonly ack: SignedPayload<RoomHostAckPayload>;
  /** 來自房間連線：簽署者交給本機，或由本機所在房間的房主收下後轉交；其餘來自公告附帶。 */
  readonly fromRoom: boolean;
}

/** 由本機認定的房主線與房內成員建立 HostAckScope。 */
export function hostAckScope(
  lines: readonly HostLineage[],
  members: Iterable<PeerId> = [],
): HostAckScope {
  const signers = new Set(members);
  const hosts = new Set<string>();
  for (const line of lines) {
    for (const { host, epoch, basis } of instancesOf(line)) hosts.add(hostKey(host, epoch, basis));
    signers.add(line.host);
    for (const { members: listed } of line.generations)
      for (const member of listed) signers.add(member);
  }
  return { signers, hosts };
}

/**
 * 一間房的房主承認：每位簽署者對每一次接任一份，每位簽署者至多 ROOM_HOST_ACKS_PER_SIGNER_MAX 份，合計至多
 * ROOM_HOST_ACKS_MAX 份。同一簽署者對其他接任的承認各自保存，不取代已保存的一份。
 */
export class HostAckStore {
  /** 鍵為簽署者與承認的那一次接任，依寫入順序排列。 */
  readonly #held = new Map<string, HeldAck>();

  /** held 為另一處保存、來自房間連線的承認，原樣帶入。 */
  constructor(held: readonly SignedPayload<RoomHostAckPayload>[] = []) {
    for (const ack of held) this.#held.set(HostAckStore.#keyOf(ack), { ack, fromRoom: true });
  }

  /**
   * 寫入一份已驗證的承認，回傳寫入後是否保存。手上同一簽署者對同一次接任的一份時戳較新或相同時沿用手上的一份，
   * 只在它來自公告而這一份來自房間連線時改記來源。簽署者是否在名冊上不影響寫入。寫入後超過上限時捨棄一份，先是
   * 這位簽署者的，再是全部的，順序見 #discard。
   */
  add(ack: SignedPayload<RoomHostAckPayload>, scope: HostAckScope, fromRoom = true): boolean {
    if (ack.signer !== ack.payload.peerId) return false;
    const key = HostAckStore.#keyOf(ack);
    const previous = this.#held.get(key);
    const newer = previous === undefined || previous.ack.timestamp < ack.timestamp;
    if (!newer && (previous.fromRoom || !fromRoom)) return false;
    this.#held.delete(key);
    this.#held.set(key, {
      ack: newer ? ack : previous.ack,
      fromRoom: fromRoom || previous?.fromRoom === true,
    });
    const own = [...this.#held.values()].filter((held) => held.ack.signer === ack.signer);
    if (own.length > ROOM_HOST_ACKS_PER_SIGNER_MAX) this.#discard(own, scope);
    if (this.#held.size > ROOM_HOST_ACKS_MAX) this.#discard([...this.#held.values()], scope);
    return this.#held.has(key);
  }

  /** 保存的全部承認，依寫入順序。 */
  list(): readonly SignedPayload<RoomHostAckPayload>[] {
    return [...this.#held.values()].map(({ ack }) => ack);
  }

  /**
   * 從 candidates 捨棄一份，依序：承認的對象不在線上的、來自公告的、簽署者不在 scope 內的、同一簽署者另有一份
   * 承認更大世代的、其餘的；同一類中捨棄最早寫入的。
   */
  #discard(candidates: readonly HeldAck[], scope: HostAckScope): void {
    const latest = new Map<PeerId, number>();
    for (const { ack } of candidates)
      latest.set(ack.signer, Math.max(latest.get(ack.signer) ?? 0, ack.payload.hostEpoch));
    const rank = ({ ack, fromRoom }: HeldAck): number => {
      if (!acknowledgesLine(ack, scope)) return 0;
      if (!fromRoom) return 1;
      if (!scope.signers.has(ack.signer)) return 2;
      return ack.payload.hostEpoch < latest.get(ack.signer)! ? 3 : 4;
    };
    const lowest = Math.min(...candidates.map(rank));
    this.#held.delete(HostAckStore.#keyOf(candidates.find((held) => rank(held) === lowest)!.ack));
  }

  /** 保存用的鍵：簽署者與承認的那一次接任。 */
  static #keyOf({ signer, payload }: SignedPayload<RoomHostAckPayload>): string {
    return `${signer}/${hostKey(payload.hostPeerId, payload.hostEpoch, payload.hostBasis)}`;
  }
}
