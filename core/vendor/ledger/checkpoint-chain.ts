/**
 * 檢查點簽章鏈的逐代驗證（純函式、不做 I/O、不讀牆鐘）。
 *
 * 兩層：
 * - 單一步驟：{@link linkCheckpointBody} 把本體接到前一代（previous 連續、timestamp 遞增、
 *   authority_since 相符）；{@link jumpCheckpointBody} 把本體接到它的任期起點（authority_since 指向
 *   已信任的一代、timestamp 較晚）；{@link verifyChainCertificate} 以當代 authority 驗憑證；
 *   {@link nextChainAuthority} 由下一代 signer set 推進 authority。一般的鏈驗證用第一步接本體，鏈重生
 *   的來源證明用第二步，後兩步共用。
 * - {@link verifyCheckpointChain}：對一段連續的本體與憑證 bytes 逐代驗證，另驗輪次、最短間隔、
 *   提案者與 next_signer_set_cid，並以代數與位元組上限約束輸入；任何一代不合格即整段拒絕。
 */
import { Protocol } from '@open4wd/system-constants';
import type { CID, PeerId, Timestamp } from '@open4wd/interfaces';
import { peerIdToPublicKey } from '../key-manager/ed25519';
import {
  LEDGER_CHECKPOINT_MAX_SIGNER_SET,
  canFinalizeSignerSet,
  decodeCheckpointCertificate,
  verifyCheckpointCertificate,
} from './checkpoint';
import { authoritySinceAfter, decodeCheckpointBody } from './checkpoint-body';
import { checkpointRoundOf } from './checkpoint-protocol';
import { isCanonicalDagCborCid } from './content-cid';
import type { LedgerCheckpoint, LedgerCheckpointCertificate } from './events';
import { cidOfBytes, decodeSignerSet, encodeSignerSet } from './state-codec';

export { isCanonicalDagCborCid } from './content-cid';

const MINUTE_MS = 60_000;

/** 值是否為可作 authority 的簽署者清單：大小為 1 或 3..64、皆為有效 PeerId、字串嚴格升冪。 */
export function isCanonicalSignerList(value: unknown): value is readonly PeerId[] {
  if (
    !Array.isArray(value) ||
    !canFinalizeSignerSet(value.length) ||
    value.length > LEDGER_CHECKPOINT_MAX_SIGNER_SET
  )
    return false;
  return value.every(
    (signer, index) =>
      typeof signer === 'string' &&
      peerIdToPublicKey(signer as PeerId) !== null &&
      (index === 0 || value[index - 1] < signer),
  );
}

/** 鏈驗證的拒絕原因。 */
export type CheckpointChainRejectCode =
  /** 輸入的型別或上限參數不合格。 */
  | 'invalid-input'
  /** 起算點不合格：authority 不是合法簽署者清單，或起算的一代、創世起點不合格。 */
  | 'invalid-anchor'
  /** 代數超過呼叫端給的上限。 */
  | 'too-many-generations'
  /** 本體、憑證與 signer set 的位元組總數超過呼叫端給的上限。 */
  | 'too-many-bytes'
  /** 本體無法解碼：超過位元組上限、形狀不合格或不是 canonical 編碼。 */
  | 'invalid-body'
  /** previous_checkpoint_cid 沒有接到前一代（含不是從起算點的下一代開始、重複與順序顛倒）。 */
  | 'not-contiguous'
  /** timestamp 沒有比前一代大。 */
  | 'timestamp-not-increasing'
  /**
   * authority_since 不合格：逐代驗證時不等於由前一代推出的值，任期跳躍時不等於已信任那一代的 CID
   * （由創世起跳時不是 null）。
   */
  | 'hop-span-link-invalid'
  /** 與前一代的間隔不足 LEDGER_CHECKPOINT_MIN_INTERVAL_MINUTES。 */
  | 'interval-too-short'
  /** round 不等於由 timestamp 與輪次起點推出的輪次。 */
  | 'round-mismatch'
  /** 提案者不屬於當代 authority。 */
  | 'proposer-not-authorized'
  /** 憑證無法解碼：超過位元組上限、形狀不合格或不是 canonical 編碼。 */
  | 'invalid-certificate'
  /** 憑證的 checkpoint_cid 不是這一代的本體。 */
  | 'certificate-mismatch'
  /** 憑證沒有以當代 authority 驗過：signer set 不符、簽章不足法定數、簽署者不屬於集合或簽章無效。 */
  | 'invalid-signatures'
  /** 簽署者集合更換的一代沒有附下一代集合。 */
  | 'missing-next-signer-set'
  /** 附上的下一代集合無法解碼、不合格，或與本體的 next_signer_set_cid 不符。 */
  | 'invalid-next-signer-set';

/** 單代步驟在鏈層檢查不過時拋出；解碼失敗仍拋解碼函式自己的錯誤。 */
export class CheckpointChainError extends Error {
  constructor(readonly code: CheckpointChainRejectCode) {
    super(`checkpoint chain rejected: ${code}`);
    this.name = 'CheckpointChainError';
  }
}

/** 逐代步驟的位置：前一代的 CID 與 timestamp，以及由前一代推出的 authority_since；沒有前一代時都是 null。 */
export interface CheckpointChainCursor {
  readonly previousCheckpointCid: CID | null;
  readonly previousTimestamp: Timestamp | null;
  /** 這一代的 authority_since 必須等於它（見 checkpoint-body 的 authoritySinceAfter）。 */
  readonly authoritySince: CID | null;
}

/**
 * 逐代接上本體：解碼本體（位元組上限、CID、形狀、canonical），再驗 previous 等於前一代的 CID、
 * timestamp 比前一代大、authority_since 等於由前一代推出的值。解碼失敗拋解碼函式的錯誤；鏈層檢查
 * 不過拋 {@link CheckpointChainError}。
 */
export function linkCheckpointBody(
  cursor: CheckpointChainCursor,
  checkpointCid: CID,
  bodyBytes: Uint8Array,
): LedgerCheckpoint {
  const checkpoint = decodeCheckpointBody(checkpointCid, bodyBytes);
  if (checkpoint.previous_checkpoint_cid !== cursor.previousCheckpointCid)
    throw new CheckpointChainError('not-contiguous');
  if (cursor.previousTimestamp !== null && checkpoint.timestamp <= cursor.previousTimestamp)
    throw new CheckpointChainError('timestamp-not-increasing');
  if (checkpoint.authority_since !== cursor.authoritySince)
    throw new CheckpointChainError('hop-span-link-invalid');
  return checkpoint;
}

/** 任期跳躍的起點：已信任的一代；cid 與 timestamp 為 null 時由創世起跳。 */
export interface CheckpointJumpOrigin {
  readonly cid: CID | null;
  readonly timestamp: Timestamp | null;
}

/**
 * 以任期跳躍接上本體：解碼本體，再驗 authority_since 等於起點的 CID、timestamp 比起點大。中間各代
 * 不讀取；本體的簽章由起點之後在任的 authority 以 {@link verifyChainCertificate} 驗，等於該 authority
 * 的法定數簽下「由起點之後到這一代都由它在任」。
 *
 * @param origin 已信任的一代。
 * @param checkpointCid 本體的 CID。
 * @param bodyBytes 本體的 bytes。
 * @returns 解碼後的本體。
 * @throws {CheckpointChainError} 任期起點或 timestamp 不符時；解碼失敗拋解碼函式的錯誤。
 */
export function jumpCheckpointBody(
  origin: CheckpointJumpOrigin,
  checkpointCid: CID,
  bodyBytes: Uint8Array,
): LedgerCheckpoint {
  const checkpoint = decodeCheckpointBody(checkpointCid, bodyBytes);
  if (checkpoint.authority_since !== origin.cid)
    throw new CheckpointChainError('hop-span-link-invalid');
  if (origin.timestamp !== null && checkpoint.timestamp <= origin.timestamp)
    throw new CheckpointChainError('timestamp-not-increasing');
  return checkpoint;
}

/**
 * 解碼憑證，驗它指向這一代的本體，並以當代 authority 驗簽章（至少法定數份、每位簽署者
 * 屬於該集合、本體記錄的 signer set 與該集合相符）。解碼失敗拋解碼函式的錯誤。
 */
export function verifyChainCertificate(
  ledgerAddress: string,
  authority: readonly PeerId[],
  checkpointCid: CID,
  checkpoint: LedgerCheckpoint,
  certificateBytes: Uint8Array,
): LedgerCheckpointCertificate {
  const certificate = decodeCheckpointCertificate(certificateBytes);
  if (certificate.checkpoint_cid !== checkpointCid)
    throw new CheckpointChainError('certificate-mismatch');
  if (
    !verifyCheckpointCertificate(
      checkpoint,
      certificate.signatures,
      new Set(authority),
      ledgerAddress,
    )
  )
    throw new CheckpointChainError('invalid-signatures');
  return certificate;
}

/**
 * 由下一代 signer set 的 bytes 得出下一代 authority（canonical 編碼、大小為 1 或 3..64）。
 * 解碼失敗拋解碼函式的錯誤。不比對 CID，由呼叫端依自己取得 bytes 的方式負責。
 */
export function nextChainAuthority(nextSignerSetBytes: Uint8Array): readonly PeerId[] {
  const nextSignerSet = decodeSignerSet(nextSignerSetBytes);
  const canonical = encodeSignerSet(nextSignerSet);
  if (
    canonical.byteLength !== nextSignerSetBytes.byteLength ||
    !canonical.every((byte, index) => byte === nextSignerSetBytes[index])
  )
    throw new CheckpointChainError('invalid-next-signer-set');
  const authority = [...nextSignerSet].sort();
  // 下一代 authority 就是下一段的起算點，所以用起算點不合格的代碼。
  if (!isCanonicalSignerList(authority)) throw new CheckpointChainError('invalid-anchor');
  return authority;
}

/** 鏈上的一代：未驗證的本體與憑證 bytes。 */
export interface CheckpointChainLink {
  /** 本體的 canonical bytes；檢查點 CID 由它算出。 */
  readonly body: Uint8Array;
  /** 憑證的 canonical bytes。 */
  readonly certificate: Uint8Array;
  /**
   * 本體 next_signer_set_cid 所指 signer set 的 bytes。next_signer_set_cid 與 signer_set_cid
   * 相同（集合沒有更換）時可省略；不同時必須提供。提供時一律比對 CID。
   */
  readonly nextSignerSet?: Uint8Array;
}

/** 起算點：驗第一代所用的 authority 與它必須接上的前一代。 */
export interface CheckpointChainAnchor {
  /** 驗下一代憑證的 authority（創世簽署者，或已信任那一代的 next signer set 成員）。 */
  readonly authority: readonly PeerId[];
  /** 已信任的前一代；null 表示由創世起算，下一代的 previous 必須為 null。 */
  readonly previous: {
    readonly cid: CID;
    readonly timestamp: Timestamp;
    /** 下一代的 authority_since（由已信任的這一代以 checkpoint-body 的 authoritySinceAfter 推出）。 */
    readonly nextAuthoritySince: CID | null;
  } | null;
  /** 由創世起算時的輪次起點（創世狀態的 derivedAt）；previous 為 null 時必填，否則不使用。 */
  readonly genesisDerivedAt?: Timestamp;
}

/** 單次驗證的輸入上限（本機防護）。 */
export interface CheckpointChainLimits {
  /** 一次最多驗幾代。 */
  readonly maxGenerations: number;
  /** 各代本體、憑證與 signer set bytes 的總數上限。 */
  readonly maxBytes: number;
}

/** 通過驗證的一代。 */
export interface VerifiedCheckpoint {
  readonly cid: CID;
  readonly checkpoint: LedgerCheckpoint;
  readonly certificate: LedgerCheckpointCertificate;
}

/** 鏈驗證的結果；拒絕時 index 是第一個不合格的一代在 links 中的位置。 */
export type CheckpointChainVerdict =
  | {
      readonly ok: true;
      /** 由舊到新、與 links 逐項對應。 */
      readonly checkpoints: readonly VerifiedCheckpoint[];
      /** 接續驗下一段時使用的起算點；links 為空時等於輸入的起算點。 */
      readonly next: CheckpointChainAnchor;
    }
  | { readonly ok: false; readonly code: CheckpointChainRejectCode; readonly index: number };

/** {@link verifyCheckpointChain} 的輸入。 */
export interface VerifyCheckpointChainInput {
  /** canonical `/orbitdb/<CID>` 帳本位址；簽章涵蓋它。 */
  readonly ledgerAddress: string;
  readonly anchor: CheckpointChainAnchor;
  /** 由舊到新的連續各代。 */
  readonly links: readonly CheckpointChainLink[];
  readonly limits: CheckpointChainLimits;
}

const reject = (code: CheckpointChainRejectCode, index: number): CheckpointChainVerdict => ({
  ok: false,
  code,
  index,
});

function isPositiveLimit(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isTimestamp(value: unknown): value is Timestamp {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isAnchor(value: unknown): value is CheckpointChainAnchor {
  if (typeof value !== 'object' || value === null) return false;
  const anchor = value as Record<string, unknown>;
  if (!isCanonicalSignerList(anchor['authority'])) return false;
  const previous = anchor['previous'];
  if (previous === null) return isTimestamp(anchor['genesisDerivedAt']);
  if (typeof previous !== 'object' || previous === undefined) return false;
  const trusted = previous as Record<string, unknown>;
  return (
    isCanonicalDagCborCid(trusted['cid']) &&
    isTimestamp(trusted['timestamp']) &&
    (trusted['nextAuthoritySince'] === null || isCanonicalDagCborCid(trusted['nextAuthoritySince']))
  );
}

function isLink(value: unknown): value is CheckpointChainLink {
  if (typeof value !== 'object' || value === null) return false;
  const link = value as Record<string, unknown>;
  return (
    link['body'] instanceof Uint8Array &&
    link['certificate'] instanceof Uint8Array &&
    (link['nextSignerSet'] === undefined || link['nextSignerSet'] instanceof Uint8Array)
  );
}

/** 執行會對不可信 bytes 拋錯的步驟，把拋出的錯誤轉成回傳值。 */
function attempt<T>(work: () => T): { readonly value: T } | { readonly error: unknown } {
  try {
    return { value: work() };
  } catch (error) {
    return { error };
  }
}

/**
 * 對一段連續的檢查點逐代驗證。第 k 代的憑證由第 k−1 代 next_signer_set_cid 所指集合的法定數
 * 簽署（第一代用起算點的 authority）；另驗本體形狀、previous 連續、timestamp 遞增、
 * authority_since 等於由前一代推出的值、相鄰兩代至少相隔 LEDGER_CHECKPOINT_MIN_INTERVAL_MINUTES
 * （previous 為 null 的第一代不受限）、round 等於由 timestamp 推出的輪次、提案者屬於當代 authority、
 * 附上的下一代集合與 next_signer_set_cid 相符。
 *
 * 代數與位元組上限在解碼任何一代之前檢查。任何一代不合格即整段拒絕，不回傳前面已通過的各代。
 * 對任何輸入都回傳結果，不拋例外。不檢查 timestamp 與本機時鐘的關係，也不取狀態塊。
 */
export function verifyCheckpointChain(input: VerifyCheckpointChainInput): CheckpointChainVerdict {
  try {
    return verifyChain(input);
  } catch {
    return reject('invalid-input', 0);
  }
}

function verifyChain(input: VerifyCheckpointChainInput): CheckpointChainVerdict {
  if (typeof input !== 'object' || input === null) return reject('invalid-input', 0);
  const { ledgerAddress, anchor, links, limits } = input;
  if (
    typeof ledgerAddress !== 'string' ||
    !Array.isArray(links) ||
    typeof limits !== 'object' ||
    limits === null ||
    !isPositiveLimit(limits.maxGenerations) ||
    !isPositiveLimit(limits.maxBytes)
  )
    return reject('invalid-input', 0);
  if (!isAnchor(anchor)) return reject('invalid-anchor', 0);
  if (links.length > limits.maxGenerations)
    return reject('too-many-generations', limits.maxGenerations);
  let totalBytes = 0;
  for (const [index, link] of links.entries()) {
    if (!isLink(link)) return reject('invalid-input', index);
    totalBytes +=
      link.body.byteLength + link.certificate.byteLength + (link.nextSignerSet?.byteLength ?? 0);
    if (totalBytes > limits.maxBytes) return reject('too-many-bytes', index);
  }

  const minimumIntervalMs = Protocol.ledger.LEDGER_CHECKPOINT_MIN_INTERVAL_MINUTES * MINUTE_MS;
  const checkpoints: VerifiedCheckpoint[] = [];
  let authority: readonly PeerId[] = anchor.authority;
  let previous = anchor.previous;
  for (const [index, link] of (links as readonly CheckpointChainLink[]).entries()) {
    const computedCid = attempt(() => cidOfBytes(link.body));
    if ('error' in computedCid) return reject('invalid-body', index);
    const cid = computedCid.value;
    const linked = attempt(() =>
      linkCheckpointBody(
        {
          previousCheckpointCid: previous?.cid ?? null,
          previousTimestamp: previous?.timestamp ?? null,
          authoritySince: previous?.nextAuthoritySince ?? null,
        },
        cid,
        link.body,
      ),
    );
    if ('error' in linked)
      return reject(
        linked.error instanceof CheckpointChainError ? linked.error.code : 'invalid-body',
        index,
      );
    const checkpoint = linked.value;
    if (previous !== null && checkpoint.timestamp - previous.timestamp < minimumIntervalMs)
      return reject('interval-too-short', index);
    const roundAnchor =
      previous === null ? (anchor.genesisDerivedAt as Timestamp) : previous.timestamp;
    if (checkpointRoundOf(checkpoint.timestamp, roundAnchor) !== checkpoint.round)
      return reject('round-mismatch', index);
    if (!authority.includes(checkpoint.proposer)) return reject('proposer-not-authorized', index);

    const verified = attempt(() =>
      verifyChainCertificate(ledgerAddress, authority, cid, checkpoint, link.certificate),
    );
    if ('error' in verified)
      return reject(
        verified.error instanceof CheckpointChainError
          ? verified.error.code
          : 'invalid-certificate',
        index,
      );

    if (link.nextSignerSet === undefined) {
      if (checkpoint.next_signer_set_cid !== checkpoint.signer_set_cid)
        return reject('missing-next-signer-set', index);
    } else {
      const nextSignerSet = link.nextSignerSet;
      const advanced = attempt(() => {
        if (cidOfBytes(nextSignerSet) !== checkpoint.next_signer_set_cid)
          throw new CheckpointChainError('invalid-next-signer-set');
        return nextChainAuthority(nextSignerSet);
      });
      if ('error' in advanced) return reject('invalid-next-signer-set', index);
      authority = advanced.value;
    }
    checkpoints.push({ cid, checkpoint, certificate: verified.value });
    previous = {
      cid,
      timestamp: checkpoint.timestamp,
      nextAuthoritySince: authoritySinceAfter({ cid, checkpoint }),
    };
  }
  if (checkpoints.length === 0) return { ok: true, checkpoints, next: anchor };
  return { ok: true, checkpoints, next: { authority, previous } };
}
