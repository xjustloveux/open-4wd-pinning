/**
 * 鏈重生離線簽署的往來檔案：產生工具輸出的待簽檔，以及簽署工具輸出的簽章檔。兩者都是 JSON，
 * 內容只有字串、數字與陣列；本檔不讀寫檔案。
 *
 * 簽署端由待簽檔的內容（退出聲明另加本人的 PeerId）重算 digest；簽章檔帶它所簽的 digest，收件端據此
 * 分辨「簽的是另一份內容」與「簽章無效」。
 */
import type { PeerId, Signature } from '@open4wd/interfaces';
import { lowercaseHex } from '../encoding/bytes';
import { hasExactCanonicalKeys } from '../encoding/canonical-object';
import { peerIdToPublicKey } from '../key-manager/ed25519';
import { isCanonicalSignerList } from './checkpoint-chain';
import { isCanonicalDagCborCid, isCidV1, parseCanonicalCidString } from './content-cid';
import { isLedgerChainGeneration, isLedgerNetworkLabel } from './ledger-manifest';
import {
  REBIRTH_SIGNATURE_PATTERN,
  isRebirthPeerList,
  rebirthMembershipDigest,
  rebirthWithdrawalDigest,
  ruleBasedRebirthRemaining,
  verifyRebirthStatement,
  type RebirthMembershipChange,
  type RebirthMembershipContext,
  type RebirthSignedStatement,
} from './rebirth-membership';

/** 待簽檔與簽章檔的格式版本。 */
export const REBIRTH_SIGNING_FILE_VERSION = 1;

const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

/** 簽章檔的用途。 */
export const REBIRTH_SIGNATURE_KINDS = Object.freeze([
  'withdrawal',
  'endorsement',
  'acceptance',
  'announcement-source',
  'announcement-target',
] as const);

/** 簽章檔的用途。 */
export type RebirthSignatureKind = (typeof REBIRTH_SIGNATURE_KINDS)[number];

/** 一位簽署者的簽章檔。 */
export interface RebirthSignatureFile extends RebirthSignedStatement {
  readonly version: typeof REBIRTH_SIGNING_FILE_VERSION;
  readonly kind: RebirthSignatureKind;
  /** 所簽的 32 個位元組，寫成 64 個小寫十六進位字元。 */
  readonly digest: string;
}

/** 退出聲明的待簽檔；基準名單與網路標籤供簽署端顯示與核對，不在簽署內容內。 */
export interface RebirthWithdrawalRequest {
  readonly version: typeof REBIRTH_SIGNING_FILE_VERSION;
  readonly kind: 'withdrawal-request';
  readonly context: Omit<RebirthMembershipContext, 'targetGovernanceSigners'>;
}

/** 背書與接受共用的待簽檔。 */
export interface RebirthMembershipRequest {
  readonly version: typeof REBIRTH_SIGNING_FILE_VERSION;
  readonly kind: 'membership-request';
  readonly context: RebirthMembershipContext;
  readonly change: RebirthMembershipChange;
  /** 由 context 與 change 算出的 digest，寫成 64 個小寫十六進位字元。 */
  readonly digest: string;
}

/** 待簽檔或簽章檔不合格的固定代碼。 */
export type RebirthSigningFileFailureCode =
  /** 不是恰有規定欄位的合格形狀。 */
  | 'request-shape-invalid'
  /** 待簽檔的 digest 不等於由內容重算的值。 */
  | 'request-digest-mismatch'
  /** 名單內容不符合 rule-based 的規則；原始錯誤在 cause。 */
  | 'request-membership-invalid'
  /** 簽章檔不是恰有規定欄位的合格形狀。 */
  | 'signature-shape-invalid'
  /** 簽章檔的用途與要收的用途不同。 */
  | 'signature-kind-mismatch'
  /** 簽章檔所簽的 digest 與決定內容不同。 */
  | 'signature-digest-mismatch'
  /** 簽署者不是這個用途可以簽的成員。 */
  | 'signature-signer-ineligible'
  /** 簽章對 digest 無效。 */
  | 'signature-invalid';

/** 待簽檔或簽章檔不合格。 */
export class RebirthSigningFileError extends Error {
  constructor(
    /** 固定代碼。 */
    readonly code: RebirthSigningFileFailureCode,
    options?: ErrorOptions,
  ) {
    super(`rebirth signing file rejected: ${code}`, options);
    this.name = 'RebirthSigningFileError';
  }
}

const CONTEXT_KEYS = [
  'sourceChainId',
  'checkpointCid',
  'targetChainGeneration',
  'networkLabel',
  'baseSigners',
] as const;

function record(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && hasExactCanonicalKeys(value, keys)
    ? (value as Record<string, unknown>)
    : null;
}

/** 兩種待簽檔共有的欄位都合格。 */
function isSharedContext(context: Record<string, unknown>): boolean {
  return (
    parseCanonicalCidString(context['sourceChainId'], 'base58btc', isCidV1) !== null &&
    isCanonicalDagCborCid(context['checkpointCid']) &&
    isLedgerChainGeneration(context['targetChainGeneration']) &&
    context['targetChainGeneration'] > 1 &&
    isLedgerNetworkLabel(context['networkLabel']) &&
    isCanonicalSignerList(context['baseSigners'])
  );
}

/**
 * 由重生的欄位造退出聲明的待簽檔。
 *
 * @param context 所屬的重生；目標名單不寫入。
 * @returns 待簽檔。
 */
export function createRebirthWithdrawalRequest(
  context: Omit<RebirthMembershipContext, 'targetGovernanceSigners'>,
): RebirthWithdrawalRequest {
  return {
    version: REBIRTH_SIGNING_FILE_VERSION,
    kind: 'withdrawal-request',
    context: {
      sourceChainId: context.sourceChainId,
      checkpointCid: context.checkpointCid,
      targetChainGeneration: context.targetChainGeneration,
      networkLabel: context.networkLabel,
      baseSigners: [...context.baseSigners],
    },
  };
}

/**
 * 由名單變更造背書與接受共用的待簽檔。
 *
 * @param context 所屬的重生。
 * @param change 名單變更的內容。
 * @returns 帶 digest 的待簽檔。
 */
export function createRebirthMembershipRequest(
  context: RebirthMembershipContext,
  change: RebirthMembershipChange,
): RebirthMembershipRequest {
  return {
    version: REBIRTH_SIGNING_FILE_VERSION,
    kind: 'membership-request',
    context,
    change,
    digest: lowercaseHex(rebirthMembershipDigest(context, change)),
  };
}

/**
 * 解析退出聲明的待簽檔。
 *
 * @param value 已由 JSON 解出的值。
 * @returns 同一個值。
 * @throws {RebirthSigningFileError} 形狀不合格時。
 */
export function parseRebirthWithdrawalRequest(value: unknown): RebirthWithdrawalRequest {
  const file = record(value, ['version', 'kind', 'context']);
  const context = record(file?.['context'], CONTEXT_KEYS);
  if (
    file?.['version'] !== REBIRTH_SIGNING_FILE_VERSION ||
    file['kind'] !== 'withdrawal-request' ||
    context === null ||
    !isSharedContext(context)
  )
    throw new RebirthSigningFileError('request-shape-invalid');
  return value as RebirthWithdrawalRequest;
}

/**
 * 解析背書與接受共用的待簽檔：形狀、digest 由內容重算後相同，而且名單內容符合 rule-based 的規則。
 *
 * @param value 已由 JSON 解出的值。
 * @returns 同一個值。
 * @throws {RebirthSigningFileError} 任何一項不符時；code 為固定代碼。
 */
export function parseRebirthMembershipRequest(value: unknown): RebirthMembershipRequest {
  const file = record(value, ['version', 'kind', 'context', 'change', 'digest']);
  const context = record(file?.['context'], [...CONTEXT_KEYS, 'targetGovernanceSigners']);
  const change = record(file?.['change'], ['excluded', 'withdrawn', 'additions']);
  if (
    file?.['version'] !== REBIRTH_SIGNING_FILE_VERSION ||
    file['kind'] !== 'membership-request' ||
    context === null ||
    !isSharedContext(context) ||
    !isRebirthPeerList(context['targetGovernanceSigners']) ||
    change === null ||
    !isRebirthPeerList(change['excluded']) ||
    !isRebirthPeerList(change['withdrawn']) ||
    !isRebirthPeerList(change['additions'])
  )
    throw new RebirthSigningFileError('request-shape-invalid');
  const request = value as RebirthMembershipRequest;
  if (lowercaseHex(rebirthMembershipDigest(request.context, request.change)) !== request.digest)
    throw new RebirthSigningFileError('request-digest-mismatch');
  const { baseSigners } = request.context;
  const removed = [...request.change.excluded, ...request.change.withdrawn];
  if (
    new Set(removed).size !== removed.length ||
    !removed.every((signer) => baseSigners.includes(signer))
  )
    throw new RebirthSigningFileError('request-membership-invalid');
  try {
    ruleBasedRebirthRemaining(request.context, request.change);
  } catch (cause) {
    throw new RebirthSigningFileError('request-membership-invalid', { cause });
  }
  return request;
}

/**
 * 可以對待簽檔簽某個用途的成員：退出為基準名單，背書為剩餘名單，接受為增員。
 *
 * @param kind 用途。
 * @param request 已解析的待簽檔。
 * @returns 可以簽的成員，字串嚴格升冪。
 */
export function rebirthRequestSigners(
  kind: 'withdrawal' | 'endorsement' | 'acceptance',
  request: RebirthWithdrawalRequest | RebirthMembershipRequest,
): readonly PeerId[] {
  if (kind === 'withdrawal' || request.kind === 'withdrawal-request')
    return request.context.baseSigners;
  return kind === 'acceptance'
    ? request.change.additions
    : ruleBasedRebirthRemaining(request.context, request.change);
}

/**
 * 某位成員對待簽檔要簽的 32 個位元組。
 *
 * @param request 已解析的待簽檔。
 * @param signer 簽署的成員。
 * @returns 退出聲明或名單變更的 digest。
 */
export function rebirthRequestDigest(
  request: RebirthWithdrawalRequest | RebirthMembershipRequest,
  signer: PeerId,
): Uint8Array {
  return request.kind === 'withdrawal-request'
    ? rebirthWithdrawalDigest(request.context, signer)
    : rebirthMembershipDigest(request.context, request.change);
}

/**
 * 造簽章檔。
 *
 * @param kind 用途。
 * @param digest 所簽的 32 個位元組。
 * @param signer 簽署者。
 * @param signature 簽章。
 * @returns 簽章檔。
 */
export function createRebirthSignatureFile(
  kind: RebirthSignatureKind,
  digest: Uint8Array,
  signer: PeerId,
  signature: Signature,
): RebirthSignatureFile {
  return {
    version: REBIRTH_SIGNING_FILE_VERSION,
    kind,
    digest: lowercaseHex(digest),
    signer,
    sig: lowercaseHex(signature),
  };
}

/**
 * 解析簽章檔的形狀；用途、digest 與簽章由 {@link rebirthStatementFromFile} 核對。
 *
 * @param value 已由 JSON 解出的值。
 * @returns 同一個值。
 * @throws {RebirthSigningFileError} 形狀不合格時。
 */
export function parseRebirthSignatureFile(value: unknown): RebirthSignatureFile {
  const file = record(value, ['version', 'kind', 'digest', 'signer', 'sig']);
  if (
    file?.['version'] !== REBIRTH_SIGNING_FILE_VERSION ||
    !(REBIRTH_SIGNATURE_KINDS as readonly unknown[]).includes(file['kind']) ||
    typeof file['digest'] !== 'string' ||
    !DIGEST_PATTERN.test(file['digest']) ||
    typeof file['signer'] !== 'string' ||
    peerIdToPublicKey(file['signer'] as PeerId) === null ||
    typeof file['sig'] !== 'string' ||
    !REBIRTH_SIGNATURE_PATTERN.test(file['sig'])
  )
    throw new RebirthSigningFileError('signature-shape-invalid');
  return value as RebirthSignatureFile;
}

/**
 * 由簽章檔取出一份簽章：用途相符、簽署者可以簽這個用途、所簽的 digest 就是決定內容的 digest，而且
 * 簽章有效。
 *
 * @param value 已由 JSON 解出的簽章檔。
 * @param kind 要收的用途。
 * @param eligible 可以簽這個用途的成員。
 * @param digestOf 由簽署者得出決定內容的 digest。
 * @returns 簽署者與簽章。
 * @throws {RebirthSigningFileError} 任何一項不符時；code 為固定代碼。
 */
export function rebirthStatementFromFile(
  value: unknown,
  kind: RebirthSignatureKind,
  eligible: readonly PeerId[],
  digestOf: (signer: PeerId) => Uint8Array,
): RebirthSignedStatement {
  const file = parseRebirthSignatureFile(value);
  if (file.kind !== kind) throw new RebirthSigningFileError('signature-kind-mismatch');
  if (!eligible.includes(file.signer))
    throw new RebirthSigningFileError('signature-signer-ineligible');
  const digest = digestOf(file.signer);
  if (file.digest !== lowercaseHex(digest))
    throw new RebirthSigningFileError('signature-digest-mismatch');
  const statement: RebirthSignedStatement = { signer: file.signer, sig: file.sig };
  if (!verifyRebirthStatement(statement, digest))
    throw new RebirthSigningFileError('signature-invalid');
  return statement;
}
