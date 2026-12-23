/**
 * 鏈重生公告：隨 client major Release 發布的 JSON，列出來源鏈、新鏈、名單變更的模式、來源檢查點證明的
 * bundle 指紋，以及 pinning 的設定值。除典禮時間與簽章外，公告的內容都由證明與 bundle 決定；核對端由證明
 * 重算這些內容再逐項比對。
 *
 * 簽章涵蓋公告去掉 signatures 的全部欄位。role 只標示簽署者以哪個身分簽，不在簽署內容內：
 * `source` 為剩餘名單的成員，`target` 為新鏈的治理簽署者；同一位成員可以兩個身分各列一份。
 */
import { sha256 } from '@noble/hashes/sha2.js';
import type { PeerId, Timestamp } from '@open4wd/interfaces';
import { lowercaseHex } from '../encoding/bytes';
import { hasExactCanonicalKeys } from '../encoding/canonical-object';
import { checkpointQuorum } from './checkpoint';
import { isCanonicalSignerList } from './checkpoint-chain';
import type { InitialCheckpointProof } from './initial-checkpoint-proof';
import { parseInitialCheckpointProofBundle } from './initial-checkpoint-proof-bundle';
import {
  LEDGER_REBIRTH_COMMITMENT_PATTERN,
  isLedgerChainGeneration,
  isLedgerNetworkLabel,
  ledgerManifestBlocks,
} from './ledger-manifest';
import {
  REBIRTH_SIGNATURE_PATTERN,
  isRebirthPeerList,
  rebirthExclusionsOf,
  rebirthRemainingOf,
  rebirthStatementDigest,
  verifyRebirthStatement,
  type RebirthMembership,
  type RebirthSignedStatement,
} from './rebirth-membership';
import {
  parseRebirthSignatureFile,
  rebirthStatementFromFile,
  type RebirthSignatureKind,
} from './rebirth-signing';
import { decodeDerivedState } from './state-codec';

/** 公告的格式版本。 */
export const REBIRTH_ANNOUNCEMENT_VERSION = 1;
/** 公告簽章的簽署域。 */
export const REBIRTH_ANNOUNCEMENT_DOMAIN = 'open4wd.rebirth-announcement.v1';
/** Release 上三份檔案的固定檔名。 */
export const REBIRTH_RELEASE_ASSETS = Object.freeze({
  announcement: 'rebirth-announcement.json',
  bundle: 'initial-checkpoint-bundle.json',
  proof: 'initial-checkpoint-proof.json',
} as const);

/** 公告簽章的身分：剩餘名單的成員，或新鏈的治理簽署者。 */
export type RebirthAnnouncementRole = 'source' | 'target';

/** 公告的一份簽章。 */
export interface RebirthAnnouncementSignature extends RebirthSignedStatement {
  readonly role: RebirthAnnouncementRole;
}

/** 鏈重生公告。 */
export interface RebirthAnnouncement {
  readonly version: typeof REBIRTH_ANNOUNCEMENT_VERSION;
  readonly networkLabel: string;
  readonly source: {
    readonly ledgerAddress: string;
    readonly chainGeneration: number;
    readonly genesisSigners: readonly PeerId[];
    readonly rebirthCommitment: string | null;
  };
  readonly target: {
    readonly ledgerAddress: string;
    readonly chainGeneration: number;
    readonly governanceSigners: readonly PeerId[];
    readonly proofCommitment: string;
  };
  readonly membershipMode: RebirthMembership['mode'];
  readonly bundle: {
    readonly assetName: string;
    readonly sha256: string;
    readonly byteLength: number;
  };
  /** 新鏈建立典禮的時間，只作紀錄；等於部署值的 genesisTimestamp。 */
  readonly ceremonyTimestamp: Timestamp;
  /** pinning 服務跟到新鏈所需的設定值，鍵為環境變數名稱。 */
  readonly pinningSettings: {
    readonly LEDGER_DB_ADDRESS: string;
    readonly GOVERNANCE_SIGNERS: string;
    readonly LEDGER_NETWORK_LABEL: string;
    readonly LEDGER_CHAIN_GENERATION: string;
    readonly LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: string;
  };
  /** 依 signer 再依 role 嚴格升冪。 */
  readonly signatures: readonly RebirthAnnouncementSignature[];
}

/** 公告核對不過的固定代碼。 */
export type RebirthAnnouncementFailureCode =
  /** 公告不是恰有規定欄位的合格形狀。 */
  | 'announcement-shape-invalid'
  /** bundle 檔不是 JSON，或離線全驗不過；原始錯誤在 cause。 */
  | 'announcement-bundle-invalid'
  /** 公告的 bundle 檔名、SHA-256 或大小與 bundle 檔不同。 */
  | 'announcement-bundle-mismatch'
  /** 公告的來源欄位或網路標籤與證明不同。 */
  | 'announcement-source-mismatch'
  /** 公告的 commitment 與證明不同。 */
  | 'announcement-commitment-mismatch'
  /** 公告的新鏈位址、世代或簽署者與證明不同。 */
  | 'announcement-target-mismatch'
  /** 公告標示的模式與證明不同。 */
  | 'announcement-membership-mode-mismatch'
  /** pinningSettings 與由證明重算的值不同。 */
  | 'announcement-settings-mismatch'
  /** 有一份簽章無效，或簽署者不具它標示的身分。 */
  | 'announcement-signature-invalid'
  /** 簽章份數不足。 */
  | 'announcement-signature-insufficient';

/** 公告核對不過。 */
export class RebirthAnnouncementError extends Error {
  constructor(
    /** 固定代碼。 */
    readonly code: RebirthAnnouncementFailureCode,
    options?: ErrorOptions,
  ) {
    super(`rebirth announcement rejected: ${code}`, options);
    this.name = 'RebirthAnnouncementError';
  }
}

const HEX_64 = /^[0-9a-f]{64}$/u;
const SETTING_KEYS = [
  'LEDGER_DB_ADDRESS',
  'GOVERNANCE_SIGNERS',
  'LEDGER_NETWORK_LABEL',
  'LEDGER_CHAIN_GENERATION',
  'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT',
] as const;

function record(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && hasExactCanonicalKeys(value, keys)
    ? (value as Record<string, unknown>)
    : null;
}

const isCommitment = (value: unknown): boolean =>
  typeof value === 'string' && LEDGER_REBIRTH_COMMITMENT_PATTERN.test(value);

const signatureKey = ({ signer, role }: RebirthAnnouncementSignature): string =>
  `${signer} ${role}`;

function isSignatureList(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  let previous = '';
  for (const entry of value as readonly unknown[]) {
    const item = record(entry, ['signer', 'role', 'sig']);
    if (
      item === null ||
      !isRebirthPeerList([item['signer']]) ||
      (item['role'] !== 'source' && item['role'] !== 'target') ||
      typeof item['sig'] !== 'string' ||
      !REBIRTH_SIGNATURE_PATTERN.test(item['sig'])
    )
      return false;
    const key = signatureKey(item as unknown as RebirthAnnouncementSignature);
    if (key <= previous) return false;
    previous = key;
  }
  return true;
}

/**
 * 解析公告的形狀；內容與簽章由 {@link verifyRebirthAnnouncement} 核對。
 *
 * @param value 已由 JSON 解出的值。
 * @returns 同一個值。
 * @throws {RebirthAnnouncementError} 形狀不合格時。
 */
export function parseRebirthAnnouncement(value: unknown): RebirthAnnouncement {
  const file = record(value, [
    'version',
    'networkLabel',
    'source',
    'target',
    'membershipMode',
    'bundle',
    'ceremonyTimestamp',
    'pinningSettings',
    'signatures',
  ]);
  const source = record(file?.['source'], [
    'ledgerAddress',
    'chainGeneration',
    'genesisSigners',
    'rebirthCommitment',
  ]);
  const target = record(file?.['target'], [
    'ledgerAddress',
    'chainGeneration',
    'governanceSigners',
    'proofCommitment',
  ]);
  const bundle = record(file?.['bundle'], ['assetName', 'sha256', 'byteLength']);
  const settings = record(file?.['pinningSettings'], SETTING_KEYS);
  if (
    file?.['version'] !== REBIRTH_ANNOUNCEMENT_VERSION ||
    !isLedgerNetworkLabel(file['networkLabel']) ||
    source === null ||
    typeof source['ledgerAddress'] !== 'string' ||
    !isLedgerChainGeneration(source['chainGeneration']) ||
    !isCanonicalSignerList(source['genesisSigners']) ||
    !(source['rebirthCommitment'] === null || isCommitment(source['rebirthCommitment'])) ||
    target === null ||
    typeof target['ledgerAddress'] !== 'string' ||
    !isLedgerChainGeneration(target['chainGeneration']) ||
    !isCanonicalSignerList(target['governanceSigners']) ||
    !isCommitment(target['proofCommitment']) ||
    !['carried', 'rule-based', 'release-decided'].includes(file['membershipMode'] as string) ||
    bundle === null ||
    typeof bundle['assetName'] !== 'string' ||
    typeof bundle['sha256'] !== 'string' ||
    !HEX_64.test(bundle['sha256']) ||
    !Number.isSafeInteger(bundle['byteLength']) ||
    (bundle['byteLength'] as number) < 1 ||
    !Number.isSafeInteger(file['ceremonyTimestamp']) ||
    (file['ceremonyTimestamp'] as number) < 1 ||
    settings === null ||
    !SETTING_KEYS.every((key) => typeof settings[key] === 'string') ||
    !isSignatureList(file['signatures'])
  )
    throw new RebirthAnnouncementError('announcement-shape-invalid');
  return value as RebirthAnnouncement;
}

/**
 * 由證明與 bundle 檔算出公告的全部內容，簽章為空。
 *
 * @param proof 來源檢查點證明的描述。
 * @param bundleBytes bundle 檔的位元組。
 * @param ceremonyTimestamp 典禮時間。
 * @returns 未簽署的公告。
 */
export function createRebirthAnnouncement(
  proof: InitialCheckpointProof,
  bundleBytes: Uint8Array,
  ceremonyTimestamp: Timestamp,
): RebirthAnnouncement {
  const governanceSigners = [...proof.targetGovernanceSigners];
  const { address } = ledgerManifestBlocks({
    governanceSigners,
    networkLabel: proof.sourceNetworkLabel,
    chainGeneration: proof.targetChainGeneration,
    rebirthCommitment: proof.commitment,
  });
  return {
    version: REBIRTH_ANNOUNCEMENT_VERSION,
    networkLabel: proof.sourceNetworkLabel,
    source: {
      ledgerAddress: proof.sourceLedgerAddress,
      chainGeneration: proof.sourceChainGeneration,
      genesisSigners: [...proof.sourceGenesisSigners],
      rebirthCommitment: proof.sourceRebirthCommitment,
    },
    target: {
      ledgerAddress: address,
      chainGeneration: proof.targetChainGeneration,
      governanceSigners,
      proofCommitment: proof.commitment,
    },
    membershipMode: proof.membership.mode,
    bundle: {
      assetName: REBIRTH_RELEASE_ASSETS.bundle,
      sha256: lowercaseHex(sha256(bundleBytes)),
      byteLength: bundleBytes.byteLength,
    },
    ceremonyTimestamp,
    pinningSettings: {
      LEDGER_DB_ADDRESS: address,
      GOVERNANCE_SIGNERS: governanceSigners.join(','),
      LEDGER_NETWORK_LABEL: proof.sourceNetworkLabel,
      LEDGER_CHAIN_GENERATION: String(proof.targetChainGeneration),
      LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: proof.commitment,
    },
    signatures: [],
  };
}

/**
 * 公告的簽署內容：去掉 signatures 的全部欄位。
 *
 * @param announcement 公告。
 * @returns 要簽署的 32 個位元組。
 */
export function rebirthAnnouncementDigest(announcement: RebirthAnnouncement): Uint8Array {
  const { signatures: _signatures, ...payload } = announcement;
  void _signatures;
  return rebirthStatementDigest(REBIRTH_ANNOUNCEMENT_DOMAIN, payload);
}

/** 兩個只含 JSON 值的物件，鍵相同時內容是否相同（陣列依次序比對）。 */
function sameFields(left: object, right: object): boolean {
  return Object.entries(left).every(
    ([key, value]) =>
      JSON.stringify(value) === JSON.stringify((right as Record<string, unknown>)[key]),
  );
}

/** 內容核對過的公告。 */
export interface RebirthAnnouncementContent {
  readonly announcement: RebirthAnnouncement;
  readonly proof: InitialCheckpointProof;
  /** 基準名單扣除排除與退出的成員。 */
  readonly remainingSigners: readonly PeerId[];
}

/**
 * 離線全驗 bundle，並把公告的每一項與由證明重算的值比對；不驗簽章。
 *
 * @param value 已由 JSON 解出的公告。
 * @param bundleBytes bundle 檔的位元組。
 * @returns 公告、驗過的描述與剩餘名單。
 * @throws {RebirthAnnouncementError} 任何一項不符時；code 為固定代碼。
 */
export async function verifyRebirthAnnouncementContent(
  value: unknown,
  bundleBytes: Uint8Array,
): Promise<RebirthAnnouncementContent> {
  const announcement = parseRebirthAnnouncement(value);
  let verified: Awaited<ReturnType<typeof parseInitialCheckpointProofBundle>>;
  try {
    verified = await parseInitialCheckpointProofBundle(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bundleBytes)),
    );
  } catch (cause) {
    throw new RebirthAnnouncementError('announcement-bundle-invalid', { cause });
  }
  const { proof, blocks } = verified;
  const expected = createRebirthAnnouncement(proof, bundleBytes, announcement.ceremonyTimestamp);
  const checks: readonly (readonly [boolean, RebirthAnnouncementFailureCode])[] = [
    [sameFields(announcement.bundle, expected.bundle), 'announcement-bundle-mismatch'],
    [
      announcement.networkLabel === expected.networkLabel &&
        sameFields(announcement.source, expected.source),
      'announcement-source-mismatch',
    ],
    [
      announcement.target.proofCommitment === expected.target.proofCommitment,
      'announcement-commitment-mismatch',
    ],
    [sameFields(announcement.target, expected.target), 'announcement-target-mismatch'],
    [
      announcement.membershipMode === expected.membershipMode,
      'announcement-membership-mode-mismatch',
    ],
    [
      sameFields(announcement.pinningSettings, expected.pinningSettings),
      'announcement-settings-mismatch',
    ],
  ];
  for (const [matches, code] of checks) if (!matches) throw new RebirthAnnouncementError(code);

  // bundle 全驗過，所以切點狀態的區塊必定在內，證據的被指控者也都驗過。
  const cutState = decodeDerivedState(blocks.get(proof.derivedStateCid)!);
  const baseSigners = [...new Set<PeerId>(cutState.economyConfig.governanceSigners)].sort();
  const { membership } = proof;
  const { signers: remainingSigners } = rebirthRemainingOf(baseSigners, [
    ...rebirthExclusionsOf(membership).flatMap(({ accused }) => accused),
    ...(membership.mode === 'carried' ? [] : membership.withdrawals.map(({ signer }) => signer)),
  ]);
  return { announcement, proof, remainingSigners };
}

/**
 * 某個身分可以簽公告的成員。
 *
 * @param content 內容核對過的公告。
 * @param role 身分。
 * @returns 剩餘名單或新鏈的治理簽署者。
 */
export function rebirthAnnouncementSigners(
  content: RebirthAnnouncementContent,
  role: RebirthAnnouncementRole,
): readonly PeerId[] {
  return role === 'source' ? content.remainingSigners : content.proof.targetGovernanceSigners;
}

/**
 * 驗公告的簽章：每一份都有效而且簽署者具它標示的身分；新鏈的每一位治理簽署者都以 `target` 簽過；
 * carried 與 rule-based 另需剩餘名單的法定數份 `source`。
 *
 * @param content 內容核對過的公告。
 * @throws {RebirthAnnouncementError} 有無效的簽章或份數不足時。
 */
export function assertRebirthAnnouncementSignatures(content: RebirthAnnouncementContent): void {
  const { announcement, proof, remainingSigners } = content;
  const digest = rebirthAnnouncementDigest(announcement);
  if (
    announcement.signatures.some(
      (signature) =>
        !rebirthAnnouncementSigners(content, signature.role).includes(signature.signer) ||
        !verifyRebirthStatement(signature, digest),
    )
  )
    throw new RebirthAnnouncementError('announcement-signature-invalid');
  const countOf = (role: RebirthAnnouncementRole): number =>
    announcement.signatures.filter((signature) => signature.role === role).length;
  if (
    countOf('target') < proof.targetGovernanceSigners.length ||
    (proof.membership.mode !== 'release-decided' &&
      countOf('source') < checkpointQuorum(remainingSigners.length))
  )
    throw new RebirthAnnouncementError('announcement-signature-insufficient');
}

/**
 * 核對整份公告：內容與簽章。
 *
 * @param value 已由 JSON 解出的公告。
 * @param bundleBytes bundle 檔的位元組。
 * @returns 公告、驗過的描述與剩餘名單。
 * @throws {RebirthAnnouncementError} 任何一項不符時；code 為固定代碼。
 */
export async function verifyRebirthAnnouncement(
  value: unknown,
  bundleBytes: Uint8Array,
): Promise<RebirthAnnouncementContent> {
  const content = await verifyRebirthAnnouncementContent(value, bundleBytes);
  assertRebirthAnnouncementSignatures(content);
  return content;
}

const ROLE_OF_KIND: Readonly<Partial<Record<RebirthSignatureKind, RebirthAnnouncementRole>>> = {
  'announcement-source': 'source',
  'announcement-target': 'target',
};

/**
 * 把簽署工具輸出的簽章檔併入公告；同一位簽署者同一身分只留一份，次序為公告的規定次序。份數是否足夠
 * 由 {@link assertRebirthAnnouncementSignatures} 驗。
 *
 * @param content 內容核對過的公告。
 * @param files 已由 JSON 解出的簽章檔。
 * @returns 帶簽章的公告。
 * @throws {RebirthSigningFileError} 某一份簽章檔不合格、簽的是另一份內容，或簽署者不具該身分時。
 */
export function withRebirthAnnouncementSignatures(
  content: RebirthAnnouncementContent,
  files: readonly unknown[],
): RebirthAnnouncement {
  const digest = rebirthAnnouncementDigest(content.announcement);
  const signatures = new Map(
    content.announcement.signatures.map((signature) => [signatureKey(signature), signature]),
  );
  for (const value of files) {
    const { kind } = parseRebirthSignatureFile(value);
    const role = ROLE_OF_KIND[kind] ?? 'target';
    const signature: RebirthAnnouncementSignature = {
      ...rebirthStatementFromFile(
        value,
        `announcement-${role}`,
        rebirthAnnouncementSigners(content, role),
        () => digest,
      ),
      role,
    };
    signatures.set(signatureKey(signature), signature);
  }
  return {
    ...content.announcement,
    signatures: [...signatures]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([, signature]) => signature),
  };
}
