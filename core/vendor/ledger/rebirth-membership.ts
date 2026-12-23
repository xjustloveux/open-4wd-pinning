/**
 * 鏈重生的名單變更：描述中的型別與形狀、退出聲明與名單變更兩種簽署內容的 digest、模式與目標名單的規則，
 * 以及把目標名單套用到切點狀態（純函式，不取區塊）。重複簽署證據的區塊驗證見 initial-checkpoint-proof。
 *
 * 基準名單 B 是切點狀態的治理簽署者。E 為證據證明重複簽署的成員，W 為簽了退出聲明的成員，E 與 W
 * 沒有共同成員；剩餘名單 R＝B−E−W。三種模式：
 * - `carried`：名單不變。
 * - `rule-based`：R 至少 q(R) 位背書，目標＝R∪增員，每位增員各有一份接受簽章。
 * - `release-decided`：目標由發布的描述指定；trigger 記錄 R 的狀況。
 *
 * 簽章以 128 個小寫十六進位字元表示，描述因此只含 JSON 可表示的值。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import type { CID, PeerId, Signature } from '@open4wd/interfaces';
import { hasExactCanonicalKeys } from '../encoding/canonical-object';
import { peerIdToPublicKey, verifyMessage } from '../key-manager/ed25519';
import type { ChainId } from './chain-identity';
import {
  LEDGER_CHECKPOINT_MAX_SIGNER_SET,
  LEDGER_CHECKPOINT_MIN_SIGNER_SET,
  canFinalizeSignerSet,
  checkpointQuorum,
} from './checkpoint';
import { isCanonicalSignerList } from './checkpoint-chain';
import { isCanonicalContentCid } from './content-cid';
import type { DerivedState } from './derived-state';
import { InitialCheckpointProofRejectedError } from './initial-checkpoint-proof-rejection';

/** 退出聲明的簽署域。 */
export const REBIRTH_WITHDRAWAL_DOMAIN = 'open4wd.rebirth-withdrawal.v1';
/** 背書與接受共用的簽署域。 */
export const REBIRTH_MEMBERSHIP_DOMAIN = 'open4wd.rebirth-membership.v1';
/** 描述內 Ed25519 簽章的格式：64 個位元組寫成 128 個小寫十六進位字元。 */
export const REBIRTH_SIGNATURE_PATTERN = /^[0-9a-f]{128}$/u;

/** 一位簽署者的一份簽章。 */
export interface RebirthSignedStatement {
  readonly signer: PeerId;
  /** 格式見 {@link REBIRTH_SIGNATURE_PATTERN}。 */
  readonly sig: string;
}

/** 一代檢查點的本體與憑證。 */
export interface RebirthCheckpointReference {
  readonly checkpointCid: CID;
  readonly certificateCid: CID;
}

/** 證據的一側：一個達法定數的檢查點，加上憑證以外對同一本體的簽章。 */
export interface RebirthEvidenceCheckpoint extends RebirthCheckpointReference {
  /** 依 signer 嚴格升冪；只列被證明重複簽署而不在這份憑證內的成員。 */
  readonly supplementary: readonly RebirthSignedStatement[];
}

/** 重複簽署的證據：接在同一個 previous 之後、都達法定數的兩個不同本體。 */
export interface RebirthEquivocationEvidence {
  /** 被證明重複簽署的成員，嚴格升冪、非空；在兩側都有有效簽章。 */
  readonly accused: readonly PeerId[];
  /** 兩個本體共同的 previous；由創世起算時為 null。 */
  readonly previousCheckpointCid: CID | null;
  /**
   * 由創世或描述的某一跳以任期跳躍走到 previous 的各跳，末項為 previous；previous 是創世或描述的
   * 某一跳時為空。
   */
  readonly path: readonly RebirthCheckpointReference[];
  /** 依 checkpointCid 嚴格升冪的兩側。 */
  readonly conflicting: readonly [RebirthEvidenceCheckpoint, RebirthEvidenceCheckpoint];
}

/** 由發布的描述指定名單時，剩餘名單的狀況。 */
export type RebirthReleaseTrigger =
  /** 剩餘名單為空。 */
  | 'remaining-empty'
  /** 剩餘名單為 2 位，或基準至少 3 位而只剩 1 位。 */
  | 'remaining-invalid-size'
  /** 剩餘名單可以自行背書，目標名單由發布的描述指定。 */
  | 'declared';

/** 名單變更。 */
export type RebirthMembership =
  | { readonly mode: 'carried' }
  | {
      readonly mode: 'rule-based';
      readonly exclusions: readonly RebirthEquivocationEvidence[];
      /** 退出聲明，依 signer 嚴格升冪。 */
      readonly withdrawals: readonly RebirthSignedStatement[];
      /** 增員，嚴格升冪。 */
      readonly additions: readonly PeerId[];
      /** 剩餘名單的背書，依 signer 嚴格升冪。 */
      readonly endorsements: readonly RebirthSignedStatement[];
      /** 每位增員各一份，次序與 additions 相同。 */
      readonly acceptances: readonly RebirthSignedStatement[];
    }
  | {
      readonly mode: 'release-decided';
      readonly exclusions: readonly RebirthEquivocationEvidence[];
      /** 退出聲明，依 signer 嚴格升冪。 */
      readonly withdrawals: readonly RebirthSignedStatement[];
      readonly trigger: RebirthReleaseTrigger;
    };

/** 名單變更所屬的重生：簽署內容與規則共同使用的欄位。 */
export interface RebirthMembershipContext {
  readonly sourceChainId: ChainId;
  /** 切點本體的 CID。 */
  readonly checkpointCid: CID;
  readonly targetChainGeneration: number;
  readonly networkLabel: string;
  /** 基準名單，嚴格升冪。 */
  readonly baseSigners: readonly PeerId[];
  /** 目標名單，嚴格升冪。 */
  readonly targetGovernanceSigners: readonly PeerId[];
}

/** 對陣列的每個索引（含空位）判斷。 */
function everyIndex(value: unknown, accept: (item: unknown, index: number) => boolean): boolean {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1)
    if (!accept(value[index], index)) return false;
  return true;
}

function isRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    hasExactCanonicalKeys(value, keys)
  );
}

/**
 * 判斷值是否為 0..64 位有效 PeerId、字串嚴格升冪的陣列。
 *
 * @param value 候選值。
 * @returns 合格時為 true；空陣列也合格。
 */
export function isRebirthPeerList(value: unknown): value is readonly PeerId[] {
  return (
    Array.isArray(value) &&
    value.length <= LEDGER_CHECKPOINT_MAX_SIGNER_SET &&
    everyIndex(
      value,
      (peer, index) =>
        typeof peer === 'string' &&
        peerIdToPublicKey(peer as PeerId) !== null &&
        (index === 0 || (value[index - 1] as string) < peer),
    )
  );
}

/** 0..64 份簽章，signer 為有效 PeerId 且字串嚴格升冪。 */
function isStatementList(value: unknown): value is readonly RebirthSignedStatement[] {
  return (
    everyIndex(
      value,
      (item) =>
        isRecord(item, ['signer', 'sig']) &&
        typeof item['sig'] === 'string' &&
        REBIRTH_SIGNATURE_PATTERN.test(item['sig']),
    ) && isRebirthPeerList((value as { signer: unknown }[]).map(({ signer }) => signer))
  );
}

/**
 * 判斷值是否為本體 CID 互不相同的檢查點參照。
 *
 * @param value 候選值。
 * @returns 合格時為 true；空陣列也合格。
 */
export function isRebirthCheckpointReferenceList(
  value: unknown,
): value is readonly RebirthCheckpointReference[] {
  const seen = new Set<unknown>();
  return everyIndex(value, (item) => {
    if (
      !isRecord(item, ['checkpointCid', 'certificateCid']) ||
      !isCanonicalContentCid(item['checkpointCid']) ||
      !isCanonicalContentCid(item['certificateCid']) ||
      seen.has(item['checkpointCid'])
    )
      return false;
    seen.add(item['checkpointCid']);
    return true;
  });
}

function isEvidence(value: unknown): value is RebirthEquivocationEvidence {
  if (!isRecord(value, ['accused', 'previousCheckpointCid', 'path', 'conflicting'])) return false;
  const accused = value['accused'];
  const conflicting = value['conflicting'];
  return (
    isRebirthPeerList(accused) &&
    accused.length > 0 &&
    (value['previousCheckpointCid'] === null ||
      isCanonicalContentCid(value['previousCheckpointCid'])) &&
    isRebirthCheckpointReferenceList(value['path']) &&
    Array.isArray(conflicting) &&
    conflicting.length === 2 &&
    everyIndex(
      conflicting,
      (side) =>
        isRecord(side, ['checkpointCid', 'certificateCid', 'supplementary']) &&
        isCanonicalContentCid(side['checkpointCid']) &&
        isCanonicalContentCid(side['certificateCid']) &&
        isStatementList(side['supplementary']),
    )
  );
}

function isExclusionList(value: unknown): value is readonly RebirthEquivocationEvidence[] {
  return (
    Array.isArray(value) &&
    value.length <= LEDGER_CHECKPOINT_MAX_SIGNER_SET &&
    everyIndex(value, isEvidence)
  );
}

/**
 * 名單變更的形狀閘：模式與欄位、清單的升冪與長度、CID 與簽章的格式。規則與簽章的有效性不在此驗。
 *
 * @param value 候選值。
 * @returns 合格時為 true。
 */
export function isRebirthMembershipShape(value: unknown): value is RebirthMembership {
  if (typeof value !== 'object' || value === null) return false;
  switch ((value as { mode?: unknown }).mode) {
    case 'carried':
      return isRecord(value, ['mode']);
    case 'rule-based':
      return (
        isRecord(value, [
          'mode',
          'exclusions',
          'withdrawals',
          'additions',
          'endorsements',
          'acceptances',
        ]) &&
        isExclusionList(value['exclusions']) &&
        isStatementList(value['withdrawals']) &&
        isRebirthPeerList(value['additions']) &&
        isStatementList(value['endorsements']) &&
        isStatementList(value['acceptances'])
      );
    case 'release-decided':
      return (
        isRecord(value, ['mode', 'exclusions', 'withdrawals', 'trigger']) &&
        isExclusionList(value['exclusions']) &&
        isStatementList(value['withdrawals']) &&
        ['remaining-empty', 'remaining-invalid-size', 'declared'].includes(
          value['trigger'] as string,
        )
      );
    default:
      return false;
  }
}

/** 名單變更附的證據；carried 沒有證據。 */
export function rebirthExclusionsOf(
  membership: RebirthMembership,
): readonly RebirthEquivocationEvidence[] {
  return membership.mode === 'carried' ? [] : membership.exclusions;
}

/**
 * 鏈重生各種簽署內容共同的 digest：domain 與內容一起以 canonical DAG-CBOR 編碼後取 SHA-256。
 *
 * @param domain 簽署域。
 * @param payload 簽署內容；只含 DAG-CBOR 可表示的值。
 * @returns 要簽署的 32 個位元組。
 */
export function rebirthStatementDigest(domain: string, payload: unknown): Uint8Array {
  const encoded = dagCbor.encode({ domain, payload });
  return sha256(new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength));
}

/**
 * 退出聲明的簽署內容：來源鏈、切點、目標世代與退出者本人。
 *
 * @param context 所屬的重生。
 * @param signer 退出的成員。
 * @returns 要簽署的 32 個位元組。
 */
export function rebirthWithdrawalDigest(
  context: Pick<
    RebirthMembershipContext,
    'sourceChainId' | 'checkpointCid' | 'targetChainGeneration'
  >,
  signer: PeerId,
): Uint8Array {
  return rebirthStatementDigest(REBIRTH_WITHDRAWAL_DOMAIN, {
    sourceChainId: context.sourceChainId,
    checkpointCid: context.checkpointCid,
    targetChainGeneration: context.targetChainGeneration,
    signer,
  });
}

/** 背書與接受所簽的名單變更內容；三個名單都依字串嚴格升冪。 */
export interface RebirthMembershipChange {
  /** 證據證明重複簽署的成員。 */
  readonly excluded: readonly PeerId[];
  /** 簽了退出聲明的成員。 */
  readonly withdrawn: readonly PeerId[];
  readonly additions: readonly PeerId[];
}

/**
 * 背書與接受共同的簽署內容：所屬的重生、基準名單、排除、退出、增員與目標名單。
 *
 * @param context 所屬的重生。
 * @param change 名單變更的內容。
 * @returns 要簽署的 32 個位元組。
 */
export function rebirthMembershipDigest(
  context: RebirthMembershipContext,
  change: RebirthMembershipChange,
): Uint8Array {
  return rebirthStatementDigest(REBIRTH_MEMBERSHIP_DOMAIN, {
    sourceChainId: context.sourceChainId,
    checkpointCid: context.checkpointCid,
    targetChainGeneration: context.targetChainGeneration,
    networkLabel: context.networkLabel,
    baseSigners: [...context.baseSigners],
    excluded: [...change.excluded],
    withdrawn: [...change.withdrawn],
    additions: [...change.additions],
    targetGovernanceSigners: [...context.targetGovernanceSigners],
  });
}

/**
 * 以 signer 的公鑰驗描述內的一份簽章。
 *
 * @param statement 簽署者與簽章。
 * @param digest 簽署內容。
 * @returns 簽章格式合格而且對 digest 有效時為 true。
 */
export function verifyRebirthStatement(
  statement: RebirthSignedStatement,
  digest: Uint8Array,
): boolean {
  if (!REBIRTH_SIGNATURE_PATTERN.test(statement.sig)) return false;
  const publicKey = peerIdToPublicKey(statement.signer);
  return (
    publicKey !== null && verifyMessage(publicKey, digest, hexToBytes(statement.sig) as Signature)
  );
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** 剩餘名單可以自行背書時回 declared，其餘情形回對應的狀況。 */
function remainingCondition(baseSize: number, remainingSize: number): RebirthReleaseTrigger {
  if (remainingSize === 0) return 'remaining-empty';
  if (
    !canFinalizeSignerSet(remainingSize) ||
    (remainingSize === 1 && baseSize >= LEDGER_CHECKPOINT_MIN_SIGNER_SET)
  )
    return 'remaining-invalid-size';
  return 'declared';
}

/** 剩餘名單與它的狀況。 */
export interface RebirthRemaining {
  /** 基準名單扣除排除與退出的成員，字串嚴格升冪。 */
  readonly signers: readonly PeerId[];
  /** declared 代表剩餘名單可以自行背書。 */
  readonly condition: RebirthReleaseTrigger;
}

/**
 * 由基準名單扣除排除與退出的成員，得出剩餘名單與它的狀況。
 *
 * @param baseSigners 基準名單，嚴格升冪。
 * @param removed 排除與退出的成員。
 * @returns 剩餘名單與狀況。
 */
export function rebirthRemainingOf(
  baseSigners: readonly PeerId[],
  removed: Iterable<PeerId>,
): RebirthRemaining {
  const gone = new Set(removed);
  const signers = baseSigners.filter((signer) => !gone.has(signer));
  return { signers, condition: remainingCondition(baseSigners.length, signers.length) };
}

/**
 * 驗 rule-based 的名單內容（不含簽章）：目標與基準不同、剩餘名單可以自行背書、增員都不在基準名單內，
 * 而且目標恰為剩餘名單加上增員。
 *
 * @param context 所屬的重生。
 * @param change 名單變更的內容。
 * @returns 剩餘名單。
 * @throws {InitialCheckpointProofRejectedError} 任何一項不符時；reason 為對應的固定原因。
 */
export function ruleBasedRebirthRemaining(
  context: Pick<RebirthMembershipContext, 'baseSigners' | 'targetGovernanceSigners'>,
  change: RebirthMembershipChange,
): readonly PeerId[] {
  const { baseSigners, targetGovernanceSigners: target } = context;
  const { signers, condition } = rebirthRemainingOf(baseSigners, [
    ...change.excluded,
    ...change.withdrawn,
  ]);
  if (sameList(target, baseSigners) || condition !== 'declared')
    throw new InitialCheckpointProofRejectedError('membership-mode-invalid');
  if (
    change.additions.some((signer) => baseSigners.includes(signer)) ||
    !isCanonicalSignerList(target) ||
    !sameList(target, [...signers, ...change.additions].sort())
  )
    throw new InitialCheckpointProofRejectedError('target-membership-mismatch');
  return signers;
}

/**
 * 驗名單變更的規則：退出聲明、模式與剩餘名單相符、背書、接受與目標名單。證據的區塊由呼叫端先驗過，
 * 結果以 excluded 傳入。
 *
 * @param membership 形狀合格的名單變更。
 * @param excluded 證據證明重複簽署的成員。
 * @param context 所屬的重生。
 * @throws {InitialCheckpointProofRejectedError} 任何一項不符時；reason 為對應的固定原因。
 */
export function assertRebirthMembership(
  membership: RebirthMembership,
  excluded: ReadonlySet<PeerId>,
  context: RebirthMembershipContext,
): void {
  const base = new Set(context.baseSigners);
  const target = context.targetGovernanceSigners;
  if (membership.mode === 'carried') {
    if (!sameList(target, context.baseSigners))
      throw new InitialCheckpointProofRejectedError('target-membership-mismatch');
    return;
  }
  for (const withdrawal of membership.withdrawals)
    if (
      !base.has(withdrawal.signer) ||
      excluded.has(withdrawal.signer) ||
      !verifyRebirthStatement(withdrawal, rebirthWithdrawalDigest(context, withdrawal.signer))
    )
      throw new InitialCheckpointProofRejectedError('withdrawal-invalid');
  const withdrawn = membership.withdrawals.map(({ signer }) => signer);

  if (membership.mode === 'release-decided') {
    const removed = new Set<PeerId>([...excluded, ...withdrawn]);
    if (
      sameList(target, context.baseSigners) ||
      membership.trigger !== rebirthRemainingOf(context.baseSigners, removed).condition
    )
      throw new InitialCheckpointProofRejectedError('membership-mode-invalid');
    if (!isCanonicalSignerList(target) || target.some((signer) => removed.has(signer)))
      throw new InitialCheckpointProofRejectedError('target-membership-mismatch');
    return;
  }

  const { additions } = membership;
  const change: RebirthMembershipChange = { excluded: [...excluded].sort(), withdrawn, additions };
  const remaining = ruleBasedRebirthRemaining(context, change);
  const digest = rebirthMembershipDigest(context, change);
  const remainingSet = new Set(remaining);
  if (
    membership.endorsements.length < checkpointQuorum(remaining.length) ||
    membership.endorsements.some(
      (endorsement) =>
        !remainingSet.has(endorsement.signer) || !verifyRebirthStatement(endorsement, digest),
    )
  )
    throw new InitialCheckpointProofRejectedError('addition-endorsement-insufficient');
  if (
    !sameList(
      membership.acceptances.map(({ signer }) => signer),
      additions,
    ) ||
    membership.acceptances.some((acceptance) => !verifyRebirthStatement(acceptance, digest))
  )
    throw new InitialCheckpointProofRejectedError('acceptance-missing');
}

/**
 * 把名單變更套用到切點狀態：carried 原樣交回；其餘模式只把經濟設定的治理簽署者換成目標名單、epoch
 * 加 1，其他欄位不變。
 *
 * @param cutState 切點狀態。
 * @param membership 名單變更。
 * @param targetGovernanceSigners 目標名單。
 * @returns 新鏈的起始狀態。
 */
export function applyRebirthMembership(
  cutState: DerivedState,
  membership: RebirthMembership,
  targetGovernanceSigners: readonly PeerId[],
): DerivedState {
  if (membership.mode === 'carried') return cutState;
  return {
    ...cutState,
    economyConfig: {
      ...cutState.economyConfig,
      governanceSigners: [...targetGovernanceSigners],
      epoch: cutState.economyConfig.epoch + 1,
    },
  };
}
