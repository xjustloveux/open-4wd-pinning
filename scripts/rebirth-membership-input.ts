/**
 * `pnpm ledger:rebirth-proof` 的名單變更輸入與輸出：讀入決定檔與簽章檔、由來源目錄收集衝突與投票，
 * 以及把推算結果寫成給操作者的文字。名單規則與簽章的核對由 vendored 模組進行。
 *
 * 決定檔是下列兩種 JSON 之一，欄位以外的鍵一律不接受；`conflicts` 可省略，每一項是同一組衝突的
 * 檢查點 CID，與檢查點庫記錄的衝突合併使用：
 *
 * - `{"mode":"rule-based","additions":["<PeerId>"],"conflicts":[["<CID>","<CID>"]]}`
 * - `{"mode":"release-decided","targetGovernanceSigners":["<PeerId>"],"conflicts":[]}`
 */
import { readFile, stat } from 'node:fs/promises';
import {
  parseRebirthSignatureFile,
  type CID,
  type PeerId,
  type RebirthCheckpointVote,
  type RebirthConflict,
  type RebirthMembershipDecision,
  type RebirthMembershipPlan,
  type RebirthSignatureFile,
} from '../core';
import type { RebirthConflictReader } from '../node';

/** 決定檔與簽章檔的位元組數上限。 */
export const REBIRTH_INPUT_FILE_MAX_BYTES = 1024 * 1024;

/** 決定檔或簽章檔的固定代碼。 */
export type RebirthMembershipInputErrorCode =
  /** 決定檔讀不到、超過上限、不是 JSON，或形狀不合格。 */
  | 'membership-file-invalid'
  /** 簽章檔讀不到、超過上限、不是 JSON、形狀不合格，或用途不屬於這種決定。 */
  | 'signature-file-invalid';

/** 決定檔或簽章檔不合格；path 是出錯的檔案。 */
export class RebirthMembershipInputError extends Error {
  constructor(
    readonly code: RebirthMembershipInputErrorCode,
    readonly path: string,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`${detail}: ${path}`, options);
    this.name = 'RebirthMembershipInputError';
  }
}

/** 決定檔的內容。 */
export type RebirthMembershipFile =
  | {
      readonly mode: 'rule-based';
      readonly additions: readonly PeerId[];
      readonly conflicts: readonly RebirthConflict[];
    }
  | {
      readonly mode: 'release-decided';
      readonly targetGovernanceSigners: readonly PeerId[];
      readonly conflicts: readonly RebirthConflict[];
    };

async function readJson(path: string, code: RebirthMembershipInputErrorCode): Promise<unknown> {
  try {
    if ((await stat(path)).size > REBIRTH_INPUT_FILE_MAX_BYTES)
      throw new RangeError('file exceeds the size limit');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (cause) {
    throw new RebirthMembershipInputError(code, path, 'file is unreadable or not JSON', { cause });
  }
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/**
 * 讀入決定檔。
 *
 * @param path 決定檔的路徑。
 * @returns 決定內容；省略 conflicts 時為空。
 * @throws RebirthMembershipInputError 檔案讀不到、超過上限、不是 JSON，或形狀不合格。
 */
export async function readRebirthMembershipFile(path: string): Promise<RebirthMembershipFile> {
  const value = await readJson(path, 'membership-file-invalid');
  const invalid = (): RebirthMembershipInputError =>
    new RebirthMembershipInputError(
      'membership-file-invalid',
      path,
      'membership file must be {"mode":"rule-based","additions":[...]} or {"mode":"release-decided","targetGovernanceSigners":[...]}, with optional "conflicts":[[...]]',
    );
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid();
  const file = value as Record<string, unknown>;
  const { mode, conflicts = [] } = file;
  if (mode !== 'rule-based' && mode !== 'release-decided') throw invalid();
  const listKey = mode === 'rule-based' ? 'additions' : 'targetGovernanceSigners';
  const list = file[listKey];
  if (
    Object.keys(file).some((key) => !['mode', listKey, 'conflicts'].includes(key)) ||
    !isStringList(list) ||
    !Array.isArray(conflicts) ||
    !conflicts.every(isStringList)
  )
    throw invalid();
  const shared = {
    conflicts: conflicts.map((cids) => ({ checkpointCids: cids as CID[] })),
  };
  return mode === 'rule-based'
    ? { mode, additions: list as PeerId[], ...shared }
    : { mode, targetGovernanceSigners: list as PeerId[], ...shared };
}

/** 各種決定收取的簽章檔用途。 */
const SIGNATURE_KINDS = {
  'rule-based': ['withdrawal', 'endorsement', 'acceptance'],
  'release-decided': ['withdrawal'],
} as const;

/**
 * 讀入簽章檔；用途須屬於這種決定。
 *
 * @param paths 簽章檔的路徑。
 * @param mode 決定的模式。
 * @returns 各份簽章檔，次序與 paths 相同。
 * @throws RebirthMembershipInputError 檔案讀不到、不是 JSON、形狀不合格，或用途不屬於這種決定。
 */
export async function readRebirthSignatureFiles(
  paths: readonly string[],
  mode: RebirthMembershipFile['mode'],
): Promise<RebirthSignatureFile[]> {
  const kinds: readonly string[] = SIGNATURE_KINDS[mode];
  const files: RebirthSignatureFile[] = [];
  for (const path of paths) {
    const value = await readJson(path, 'signature-file-invalid');
    let file: RebirthSignatureFile;
    try {
      file = parseRebirthSignatureFile(value);
    } catch (cause) {
      throw new RebirthMembershipInputError(
        'signature-file-invalid',
        path,
        'signature file shape is invalid',
        { cause },
      );
    }
    if (!kinds.includes(file.kind))
      throw new RebirthMembershipInputError(
        'signature-file-invalid',
        path,
        `signature kind ${file.kind} is not collected for a ${mode} membership`,
      );
    files.push(file);
  }
  return files;
}

/** 由來源目錄收集到的衝突與投票。 */
export interface RebirthConflictMaterial {
  readonly conflicts: readonly RebirthConflict[];
  readonly votes: readonly RebirthCheckpointVote[];
}

/**
 * 由各來源目錄的檢查點庫收集衝突，再由它們的條目儲存收集對這些檢查點的投票。
 *
 * @param readers 各來源目錄的讀取。
 * @param declared 決定檔另外指定的衝突。
 * @returns 指定與記錄的衝突，以及投票。
 */
export async function collectRebirthConflictMaterial(
  readers: readonly RebirthConflictReader[],
  declared: readonly RebirthConflict[],
): Promise<RebirthConflictMaterial> {
  const conflicts = [...declared];
  for (const reader of readers) {
    const recorded = await reader.readConflict();
    if (recorded !== null) conflicts.push({ checkpointCids: recorded.candidateCids });
  }
  const cids = new Set(conflicts.flatMap(({ checkpointCids }) => checkpointCids));
  const votes: RebirthCheckpointVote[] = [];
  if (cids.size > 0) for (const reader of readers) votes.push(...(await reader.readVotes(cids)));
  return { conflicts, votes };
}

/**
 * 組出交給推算函式的決定。
 *
 * @param file 決定檔的內容。
 * @param material 收集到的衝突與投票。
 * @param signatures 簽章檔。
 * @returns 決定。
 */
export function rebirthMembershipDecisionOf(
  file: RebirthMembershipFile,
  material: RebirthConflictMaterial,
  signatures: readonly RebirthSignatureFile[],
): RebirthMembershipDecision {
  const ofKind = (kind: RebirthSignatureFile['kind']): RebirthSignatureFile[] =>
    signatures.filter((signature) => signature.kind === kind);
  const shared = { ...material, withdrawals: ofKind('withdrawal') };
  return file.mode === 'rule-based'
    ? {
        ...shared,
        mode: file.mode,
        additions: file.additions,
        endorsements: ofKind('endorsement'),
        acceptances: ofKind('acceptance'),
      }
    : { ...shared, mode: file.mode, targetGovernanceSigners: file.targetGovernanceSigners };
}

const listed = (signers: readonly PeerId[]): string =>
  signers.length === 0 ? 'none' : signers.join(',');

/**
 * 推算結果的摘要，每行一項。
 *
 * @param plan 推算出的名單變更。
 * @returns 各行文字。
 */
export function describeRebirthPlan(plan: RebirthMembershipPlan): string[] {
  return [
    `Base governance signers: ${listed(plan.baseSigners)}`,
    `Excluded signers: ${listed(plan.excluded)}`,
    `Withdrawn signers: ${listed(plan.withdrawn)}`,
    `Remaining signers: ${listed(plan.remaining)} (${plan.condition})`,
    `Target governance signers: ${listed(plan.targetGovernanceSigners)}`,
    ...(plan.membershipRequest === null
      ? []
      : [`Membership digest: ${plan.membershipRequest.digest}`]),
  ];
}

/**
 * 還缺的簽章，每行一項；收齊時為空。
 *
 * @param plan 推算出的名單變更。
 * @returns 各行文字。
 */
export function describePendingSignatures(plan: RebirthMembershipPlan | null): string[] {
  const pending = plan?.pending ?? null;
  if (pending === null) return [];
  return [
    ...(pending.endorsementsNeeded === 0
      ? []
      : [
          `missing endorsements: ${pending.endorsementsNeeded} more from ${listed(pending.unendorsed)}`,
        ]),
    ...(pending.unaccepted.length === 0
      ? []
      : [`missing acceptances: ${listed(pending.unaccepted)}`]),
  ];
}
