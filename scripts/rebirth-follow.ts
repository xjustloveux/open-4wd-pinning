/**
 * deploy workflow 的自動跟隨：由 repository variables 記載的帳本出發，依主專案 Release 上的鏈重生公告
 * 逐代走到最新的帳本，把部署要用的設定寫進 GITHUB_OUTPUT。repository variables 是每次部署的信任起點，
 * 本指令不寫回。
 *
 * 公告取自主專案的全部 Release 與規格專案的鏡像 Release，草稿除外；同一條來源帳本的公告依證明的
 * commitment 去重。每一代依序：公告的來源欄位與目前帳本相同、公告的建置來源證明由主專案的發布 workflow
 * 簽出、bundle 的 SHA-256 與大小與公告相同而且建置來源證明同樣合格、bundle 離線全驗、公告的每一項與由
 * 證明重算的值相同、公告簽章收齊；模式為 release-decided 時，另需證明的 commitment 列在 `REBIRTH_CONFIRMED_COMMITMENTS`。
 *
 * 選填的 `REBIRTH_RELEASE_TAG` 指定跟到哪一個 Release 的公告為止；同一條來源帳本有多份 commitment
 * 不同的公告時，沿指定標籤所在的那一支走，其餘列入摘要。沒有指定標籤而遇到這種情形時停止。
 *
 * 任何一項核對不符都以結束碼 1 與固定代碼停止，不寫任何輸出；摘要列出停在哪一代與原因。同一個 commitment
 * 有幾份公告時依序試，採用第一份通過的；試過而不通過的各份列入摘要。
 *
 * 選填的 `REBIRTH_FOLLOW` 是 `on`（未設定時相同）或 `off`。`off` 時不讀取任何 Release，輸出就是起點的設定，
 * bundle 的三項為空；起點的世代大於 1 時由營運者自備 bundle 檔。
 */
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  InitialCheckpointProofRejectedError,
  REBIRTH_RELEASE_ASSETS,
  RebirthAnnouncementError,
  assertRebirthAnnouncementSignatures,
  parseRebirthAnnouncement,
  verifyRebirthAnnouncementContent,
  type RebirthAnnouncement,
  type RebirthAnnouncementContent,
} from '../core';
import {
  DOWNLOAD_DIGEST_MISMATCH,
  DownloadError,
  downloadBounded,
  downloadVerified,
  type DownloadFetch,
} from './initial-checkpoint-bundle-download';

/** 發布公告的主專案。 */
export const REBIRTH_MAIN_REPOSITORY = 'xjustloveux/open-4wd';
/** 鏡像公告的規格專案；鏡像 Release 的標籤是主專案的標籤加上前綴。 */
export const REBIRTH_MIRROR_REPOSITORY = 'xjustloveux/open-4wd-specs';
const MIRROR_TAG_PREFIX = 'rebirth-';
/** 簽出建置來源證明的發布 workflow。 */
const SIGNER_WORKFLOW = `${REBIRTH_MAIN_REPOSITORY}/.github/workflows/rebirth-release.yml`;

const ANNOUNCEMENT_MAX_BYTES = 1024 * 1024;
const RELEASE_PAGE_SIZE = 100;
const RELEASE_PAGE_MAX_BYTES = 64 * 1024 * 1024;

/** 停止跟隨的固定代碼。 */
export type RebirthFollowErrorCode =
  /** repository variables 記載的起點不合格。 */
  | 'follow-settings-invalid'
  /** Release 清單或資產取不到。 */
  | 'follow-release-unavailable'
  /** 某個 Release 的公告不是合格的公告。 */
  | 'follow-announcement-invalid'
  /** 同一條來源帳本有多份 commitment 不同的公告。 */
  | 'follow-conflicting-announcements'
  /** 指定標籤的公告不在由起點出發的路徑上，或沒有這個標籤的公告。 */
  | 'follow-tag-not-on-path'
  /** 公告的來源欄位與目前帳本不同。 */
  | 'follow-source-mismatch'
  /** 公告或 bundle 沒有主專案發布 workflow 的建置來源證明。 */
  | 'follow-attestation-invalid'
  /** bundle 的 SHA-256 或大小與公告不同。 */
  | 'follow-asset-digest-mismatch'
  /** bundle 全驗不過，或公告與證明的內容不同；括號內為原因。 */
  | 'follow-proof-invalid'
  /** 公告的設定值與由證明重算的值不同。 */
  | 'follow-settings-mismatch'
  /** 公告有無效的簽章，或份數不足；括號內為原因。 */
  | 'follow-announcement-signature-insufficient'
  /** release-decided 的證明沒有列在確認清單。 */
  | 'follow-release-decided-requires-confirmation'
  /** 起點的世代大於 1，而沒有任何 Release 提供它的 bundle。 */
  | 'follow-bundle-not-found';

/** 停止跟隨。 */
export class RebirthFollowError extends Error {
  constructor(
    readonly code: RebirthFollowErrorCode,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${detail}`, options);
    this.name = 'RebirthFollowError';
  }
}

/** 一個 Release 的標籤與資產下載網址。 */
export interface RebirthRelease {
  readonly tag: string;
  readonly draft: boolean;
  /** 資產檔名對應下載網址。 */
  readonly assets: ReadonlyMap<string, string>;
}

/** 對外部的取用；測試以離線資料替換。 */
export interface RebirthFollowSources {
  /** 列出一個 repository 的全部 Release。 */
  readonly listReleases: (repository: string) => Promise<readonly RebirthRelease[]>;
  readonly fetch: DownloadFetch;
  /** 核對一份資產的建置來源證明；不符時丟出錯誤。 */
  readonly verifyAttestation: (assetName: string, bytes: Uint8Array) => Promise<void>;
}

/** 目前走到的帳本。 */
export interface FollowedLedger {
  readonly ledgerAddress: string;
  /** 去除重複並字串升冪的治理簽署者。 */
  readonly governanceSigners: readonly string[];
  readonly networkLabel: string;
  readonly chainGeneration: number;
  readonly rebirthCommitment: string | null;
}

/** bundle 的下載位置與指紋。 */
export interface FollowedBundle {
  readonly url: string;
  readonly sha256: string;
  readonly byteLength: number;
}

/** 走過的一代。 */
export interface FollowedHop {
  readonly tag: string;
  readonly ledger: FollowedLedger;
  readonly membershipMode: RebirthAnnouncement['membershipMode'];
}

/** 跟隨的結果。 */
export interface RebirthFollowResult {
  readonly ledger: FollowedLedger;
  /** 世代大於 1 時的 bundle。 */
  readonly bundle: FollowedBundle | null;
  readonly hops: readonly FollowedHop[];
}

/** 跟隨的輸入。 */
export interface RebirthFollowInput {
  readonly start: FollowedLedger;
  /** 跟到哪一個 Release 標籤；null 表示跟到最新。 */
  readonly releaseTag: string | null;
  /** 已確認的 release-decided 證明的 commitment。 */
  readonly confirmedCommitments: ReadonlySet<string>;
  readonly sources: RebirthFollowSources;
  /** 每一則給摘要的說明。 */
  readonly note: (line: string) => void;
}

/** 某個 Release 上的一份公告。 */
interface PublishedAnnouncement {
  /** 主專案的標籤；鏡像已去掉前綴。 */
  readonly tag: string;
  /** 所在的 repository 與 Release 標籤，供摘要指出是哪一份。 */
  readonly release: string;
  readonly announcement: RebirthAnnouncement;
  readonly bytes: Uint8Array;
  readonly bundleUrl: string | undefined;
}

const sameList = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** 主專案與鏡像的全部公告，主專案在前。 */
async function collectAnnouncements(
  sources: RebirthFollowSources,
): Promise<PublishedAnnouncement[]> {
  const published: PublishedAnnouncement[] = [];
  for (const [repository, prefix] of [
    [REBIRTH_MAIN_REPOSITORY, ''],
    [REBIRTH_MIRROR_REPOSITORY, MIRROR_TAG_PREFIX],
  ] as const) {
    let releases: readonly RebirthRelease[];
    try {
      releases = await sources.listReleases(repository);
    } catch (cause) {
      throw new RebirthFollowError(
        'follow-release-unavailable',
        `releases of ${repository} could not be listed`,
        { cause },
      );
    }
    for (const release of releases) {
      const url = release.assets.get(REBIRTH_RELEASE_ASSETS.announcement);
      if (release.draft || url === undefined || !release.tag.startsWith(prefix)) continue;
      const tag = release.tag.slice(prefix.length);
      const bytes = await fetchAsset(() =>
        downloadBounded(url, ANNOUNCEMENT_MAX_BYTES, sources.fetch),
      );
      try {
        if (bytes === null) throw new Error('announcement exceeds the size limit');
        const announcement = parseRebirthAnnouncement(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
        );
        const bundleUrl = release.assets.get(REBIRTH_RELEASE_ASSETS.bundle);
        published.push({
          tag,
          release: `${repository} ${release.tag}`,
          announcement,
          bytes,
          bundleUrl,
        });
      } catch (cause) {
        throw new RebirthFollowError(
          'follow-announcement-invalid',
          `the announcement of ${repository} ${release.tag} is not a valid announcement`,
          { cause },
        );
      }
    }
  }
  return published;
}

/** 下載錯誤以停止代碼丟出。 */
async function fetchAsset<T>(download: () => Promise<T>): Promise<T> {
  try {
    return await download();
  } catch (error) {
    if (!(error instanceof DownloadError)) throw error;
    throw new RebirthFollowError(
      error.code === DOWNLOAD_DIGEST_MISMATCH
        ? 'follow-asset-digest-mismatch'
        : 'follow-release-unavailable',
      error.message,
      { cause: error },
    );
  }
}

const commitmentOf = ({ announcement }: PublishedAnnouncement): string =>
  announcement.target.proofCommitment;

/** 各公告的 commitment，去除重複並升冪。 */
const commitmentsOf = (published: readonly PublishedAnnouncement[]): string[] =>
  [...new Set(published.map(commitmentOf))].sort();

/**
 * 由指定標籤的公告沿來源往回走到起點，得出路徑上每一代的 commitment（由舊到新）。
 */
function pathToTag(
  published: readonly PublishedAnnouncement[],
  start: FollowedLedger,
  tag: string,
): string[] {
  const notOnPath = (): RebirthFollowError =>
    new RebirthFollowError(
      'follow-tag-not-on-path',
      `the announcement of ${tag} is not on a path from ${start.ledgerAddress}`,
    );
  const tagged = published.filter((entry) => entry.tag === tag);
  const [commitment, ...others] = commitmentsOf(tagged);
  if (commitment === undefined) throw notOnPath();
  if (others.length > 0)
    throw new RebirthFollowError(
      'follow-conflicting-announcements',
      `${tag} carries announcements of ${[commitment, ...others].join(', ')}`,
    );
  if (tagged.some(({ announcement }) => announcement.target.ledgerAddress === start.ledgerAddress))
    return [];
  const path: string[] = [];
  let cursor: string | null = commitment;
  while (cursor !== null && !path.includes(cursor)) {
    path.unshift(cursor);
    const current: string = cursor;
    const { source } = published.find((entry) => commitmentOf(entry) === current)!.announcement;
    if (source.ledgerAddress === start.ledgerAddress) return path;
    cursor =
      published.find(
        (entry) =>
          entry.announcement.target.ledgerAddress === source.ledgerAddress &&
          commitmentOf(entry) === source.rebirthCommitment,
      )?.announcement.target.proofCommitment ?? null;
  }
  throw notOnPath();
}

/** 公告核對的失敗以停止代碼丟出，括號內附原因。 */
function followErrorOf(error: unknown): unknown {
  if (!(error instanceof RebirthAnnouncementError)) return error;
  const { cause } = error;
  const reason = cause instanceof InitialCheckpointProofRejectedError ? cause.reason : error.code;
  const code: RebirthFollowErrorCode =
    error.code === 'announcement-settings-mismatch'
      ? 'follow-settings-mismatch'
      : error.code === 'announcement-source-mismatch'
        ? 'follow-source-mismatch'
        : error.code === 'announcement-signature-invalid' ||
            error.code === 'announcement-signature-insufficient'
          ? 'follow-announcement-signature-insufficient'
          : 'follow-proof-invalid';
  return new RebirthFollowError(code, `the announcement was not accepted (${reason})`, {
    cause: error,
  });
}

/** 下載公告指到的 bundle，核對指紋後離線全驗，並把公告與由證明重算的值比對。 */
async function verifyContent(
  { announcement, bundleUrl, tag }: PublishedAnnouncement,
  sources: RebirthFollowSources,
  attest: boolean,
): Promise<{ readonly content: RebirthAnnouncementContent; readonly bundle: FollowedBundle }> {
  if (bundleUrl === undefined)
    throw new RebirthFollowError(
      'follow-release-unavailable',
      `the release ${tag} has no ${REBIRTH_RELEASE_ASSETS.bundle}`,
    );
  const { sha256, byteLength } = announcement.bundle;
  const bytes = await fetchAsset(() =>
    downloadVerified(bundleUrl, { sha256, byteLength }, sources.fetch),
  );
  if (attest) await verifyAttestation(sources, REBIRTH_RELEASE_ASSETS.bundle, bytes, tag);
  try {
    const content = await verifyRebirthAnnouncementContent(announcement, bytes);
    return { content, bundle: { url: bundleUrl, sha256, byteLength } };
  } catch (error) {
    throw followErrorOf(error);
  }
}

async function verifyAttestation(
  sources: RebirthFollowSources,
  assetName: string,
  bytes: Uint8Array,
  tag: string,
): Promise<void> {
  try {
    await sources.verifyAttestation(assetName, bytes);
  } catch (cause) {
    throw new RebirthFollowError(
      'follow-attestation-invalid',
      `${assetName} of ${tag} has no provenance from ${SIGNER_WORKFLOW}`,
      { cause },
    );
  }
}

/** 核對一代的公告並回傳新的帳本。 */
async function followHop(
  current: FollowedLedger,
  published: PublishedAnnouncement,
  input: RebirthFollowInput,
): Promise<{ readonly hop: FollowedHop; readonly bundle: FollowedBundle }> {
  const { announcement, bytes, tag } = published;
  const { source, target } = announcement;
  if (
    !sameList(source.genesisSigners, current.governanceSigners) ||
    announcement.networkLabel !== current.networkLabel ||
    source.chainGeneration !== current.chainGeneration ||
    target.chainGeneration !== current.chainGeneration + 1 ||
    source.rebirthCommitment !== current.rebirthCommitment
  )
    throw new RebirthFollowError(
      'follow-source-mismatch',
      `the source fields of ${tag} differ from the settings of ${current.ledgerAddress}`,
    );
  await verifyAttestation(input.sources, REBIRTH_RELEASE_ASSETS.announcement, bytes, tag);
  const { content, bundle } = await verifyContent(published, input.sources, true);
  try {
    assertRebirthAnnouncementSignatures(content);
  } catch (error) {
    throw followErrorOf(error);
  }
  const { membershipMode } = announcement;
  if (
    membershipMode === 'release-decided' &&
    !input.confirmedCommitments.has(target.proofCommitment)
  )
    throw new RebirthFollowError(
      'follow-release-decided-requires-confirmation',
      `add ${target.proofCommitment} to REBIRTH_CONFIRMED_COMMITMENTS after reviewing ${tag}`,
    );
  return {
    hop: {
      tag,
      membershipMode,
      ledger: {
        ledgerAddress: target.ledgerAddress,
        governanceSigners: target.governanceSigners,
        networkLabel: announcement.networkLabel,
        chainGeneration: target.chainGeneration,
        rebirthCommitment: target.proofCommitment,
      },
    },
    bundle,
  };
}

/**
 * 依次序逐份試，回傳第一份通過的結果，並以 note 列出在它之前不通過的各份與代碼；都不通過時丟出第一份的
 * 錯誤。
 */
async function firstAccepted<T>(
  published: readonly PublishedAnnouncement[],
  note: RebirthFollowInput['note'],
  accept: (entry: PublishedAnnouncement) => Promise<T>,
): Promise<T> {
  const failures: { readonly release: string; readonly error: unknown }[] = [];
  for (const entry of published)
    try {
      const accepted = await accept(entry);
      for (const { release, error } of failures)
        note(
          `the announcement of ${release} was not accepted (${error instanceof RebirthFollowError ? error.code : String(error)}); using ${entry.release}`,
        );
      return accepted;
    } catch (error) {
      failures.push({ release: entry.release, error });
    }
  throw failures[0]!.error;
}

/**
 * 由起點逐代跟到最新（或指定標籤）的帳本。
 *
 * @param input 起點、標籤、確認清單與外部取用。
 * @returns 走到的帳本、它的 bundle 與走過的各代。
 * @throws RebirthFollowError 任何一步不符時；code 為固定代碼。
 */
export async function followRebirths(input: RebirthFollowInput): Promise<RebirthFollowResult> {
  const { start, releaseTag, sources, note } = input;
  const published = await collectAnnouncements(sources);
  const path = releaseTag === null ? null : pathToTag(published, start, releaseTag);
  const hops: FollowedHop[] = [];
  let ledger = start;
  let bundle: FollowedBundle | null = null;
  for (;;) {
    const candidates = published.filter(
      ({ announcement }) => announcement.source.ledgerAddress === ledger.ledgerAddress,
    );
    const commitments = commitmentsOf(candidates);
    const chosen = path === null ? commitments[0] : path[hops.length];
    if (chosen === undefined) break;
    const others = commitments.filter((commitment) => commitment !== chosen);
    if (others.length > 0) {
      if (path === null)
        throw new RebirthFollowError(
          'follow-conflicting-announcements',
          `generation ${ledger.chainGeneration} has announcements of ${commitments.join(', ')}; set REBIRTH_RELEASE_TAG to choose one`,
        );
      note(
        `generation ${ledger.chainGeneration}: following ${chosen}, not following ${others.join(', ')}`,
      );
    }
    const current = ledger;
    const accepted = await firstAccepted(
      candidates.filter((entry) => commitmentOf(entry) === chosen),
      note,
      (entry) => followHop(current, entry, input),
    );
    hops.push(accepted.hop);
    ({ ledger } = accepted.hop);
    ({ bundle } = accepted);
    note(
      `generation ${ledger.chainGeneration}: ${ledger.ledgerAddress} (${accepted.hop.tag}, ${accepted.hop.membershipMode})`,
    );
  }
  if (bundle === null && start.chainGeneration > 1) bundle = await bundleOfStart(input, published);
  return { ledger, bundle, hops };
}

/** 起點的世代大於 1 而沒有往前走時，由公告找它的 bundle；內容以起點的 commitment 核對。 */
async function bundleOfStart(
  { start, sources, note }: RebirthFollowInput,
  published: readonly PublishedAnnouncement[],
): Promise<FollowedBundle> {
  const candidates = published.filter((entry) => commitmentOf(entry) === start.rebirthCommitment);
  if (candidates.length === 0)
    throw new RebirthFollowError(
      'follow-bundle-not-found',
      `no release publishes the bundle of ${start.ledgerAddress}`,
    );
  return firstAccepted(candidates, note, async (entry) => {
    // 公告的 commitment 與證明不同時全驗不通過，所以通過的內容就是起點的證明。
    const { bundle } = await verifyContent(entry, sources, false);
    return bundle;
  });
}

const settingOf = (env: NodeJS.ProcessEnv, name: string): string => (env[name] ?? '').trim();

const listOf = (value: string): string[] =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');

/** repository variables 記載的起點。 */
function startOf(env: NodeJS.ProcessEnv): FollowedLedger {
  const ledgerAddress = settingOf(env, 'LEDGER_DB_ADDRESS');
  const governanceSigners = [...new Set(listOf(settingOf(env, 'GOVERNANCE_SIGNERS')))].sort();
  const networkLabel = settingOf(env, 'LEDGER_NETWORK_LABEL');
  const generation = settingOf(env, 'LEDGER_CHAIN_GENERATION');
  const commitment = settingOf(env, 'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT');
  const chainGeneration = /^[1-9]\d*$/u.test(generation) ? Number(generation) : Number.NaN;
  if (
    ledgerAddress === '' ||
    governanceSigners.length === 0 ||
    networkLabel === '' ||
    !Number.isSafeInteger(chainGeneration) ||
    (chainGeneration === 1) !== (commitment === '')
  )
    throw new RebirthFollowError(
      'follow-settings-invalid',
      'LEDGER_DB_ADDRESS, GOVERNANCE_SIGNERS, LEDGER_NETWORK_LABEL and LEDGER_CHAIN_GENERATION are required; LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT is set exactly when the generation is greater than 1',
    );
  return {
    ledgerAddress,
    governanceSigners,
    networkLabel,
    chainGeneration,
    rebirthCommitment: commitment === '' ? null : commitment,
  };
}

/** 不跟隨時寫進摘要的說明。 */
const FOLLOW_OFF_NOTE = '本次部署未跟隨鏈重生公告';

/** `REBIRTH_FOLLOW`：未設定或 `on` 為 true，`off` 為 false；其他值（含前後空白）不合格。 */
function followEnabled(env: NodeJS.ProcessEnv): boolean {
  const value = env['REBIRTH_FOLLOW'] ?? '';
  if (!['', 'on', 'off'].includes(value))
    throw new RebirthFollowError('follow-settings-invalid', 'REBIRTH_FOLLOW must be on or off');
  return value !== 'off';
}

/** 指令的輸入輸出。 */
export interface RebirthFollowIo {
  readonly env: NodeJS.ProcessEnv;
  readonly sources: RebirthFollowSources;
  /** 附加到 GITHUB_OUTPUT。 */
  readonly output: (text: string) => void;
  /** 附加到工作摘要。 */
  readonly summary: (text: string) => void;
  readonly stderr: (line: string) => void;
}

/**
 * 執行自動跟隨，把部署要用的設定寫進輸出。
 *
 * @param io 環境變數、外部取用與輸出。
 * @returns 結束碼：0 完成，1 停止。
 */
export async function runRebirthFollow(io: RebirthFollowIo): Promise<number> {
  const notes: string[] = [];
  try {
    const start = startOf(io.env);
    const tag = settingOf(io.env, 'REBIRTH_RELEASE_TAG');
    notes.push(`start: generation ${start.chainGeneration} ${start.ledgerAddress}`);
    const following = followEnabled(io.env);
    if (!following) notes.push(FOLLOW_OFF_NOTE);
    const { ledger, bundle, hops }: RebirthFollowResult = following
      ? await followRebirths({
          start,
          releaseTag: tag === '' ? null : tag,
          confirmedCommitments: new Set(listOf(settingOf(io.env, 'REBIRTH_CONFIRMED_COMMITMENTS'))),
          sources: io.sources,
          note: (line) => notes.push(line),
        })
      : { ledger: start, bundle: null, hops: [] };
    const settings: Readonly<Record<string, string>> = {
      LEDGER_DB_ADDRESS: ledger.ledgerAddress,
      GOVERNANCE_SIGNERS: ledger.governanceSigners.join(','),
      LEDGER_NETWORK_LABEL: ledger.networkLabel,
      LEDGER_CHAIN_GENERATION: String(ledger.chainGeneration),
      GENESIS_TIMESTAMP: ledger.chainGeneration === 1 ? settingOf(io.env, 'GENESIS_TIMESTAMP') : '',
      LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: ledger.rebirthCommitment ?? '',
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: bundle?.url ?? '',
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256: bundle?.sha256 ?? '',
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: bundle === null ? '' : String(bundle.byteLength),
    };
    // 每一項寫成一行；值帶換行時會寫出另一項，所以整份拒收。
    for (const [name, value] of Object.entries(settings))
      if (/[\r\n]/u.test(value))
        throw new RebirthFollowError('follow-settings-invalid', `${name} spans more than one line`);
    io.output(
      Object.entries(settings)
        .map(([name, value]) => `${name}=${value}\n`)
        .join(''),
    );
    notes.push(`deploying generation ${ledger.chainGeneration} after ${hops.length} hops`);
    io.summary(summaryOf(notes));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.summary(summaryOf([...notes, `stopped: ${message}; nothing was applied`]));
    io.stderr(message);
    return 1;
  }
}

const summaryOf = (notes: readonly string[]): string =>
  `### Ledger rebirth follow\n\n${notes.map((note) => `- ${note}\n`).join('')}`;

/**
 * 經 GitHub API 分頁列出全部 Release。
 *
 * @param repository `owner/name`。
 * @param fetchFn 取用 API 的 fetch。
 * @param token 取用 API 的權杖；空字串表示不帶。
 * @returns 各 Release 的標籤與資產。
 */
export async function listGitHubReleases(
  repository: string,
  fetchFn: DownloadFetch,
  token: string,
): Promise<RebirthRelease[]> {
  const releases: RebirthRelease[] = [];
  for (let page = 1; ; page += 1) {
    const bytes = await downloadBounded(
      `https://api.github.com/repos/${repository}/releases?per_page=${RELEASE_PAGE_SIZE}&page=${page}`,
      RELEASE_PAGE_MAX_BYTES,
      fetchFn,
      {
        accept: 'application/vnd.github+json',
        ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
      },
    );
    if (bytes === null) throw new Error('release list exceeds the size limit');
    const items = JSON.parse(new TextDecoder().decode(bytes)) as {
      tag_name: string;
      draft: boolean;
      assets: { name: string; browser_download_url: string }[];
    }[];
    for (const item of items)
      releases.push({
        tag: item.tag_name,
        draft: item.draft,
        assets: new Map(
          item.assets.map(({ name, browser_download_url }) => [name, browser_download_url]),
        ),
      });
    if (items.length < RELEASE_PAGE_SIZE) return releases;
  }
}

/**
 * 以 gh 核對一份資產的建置來源證明；資產先寫到暫存目錄，結束後移除。
 *
 * @param assetName 資產檔名。
 * @param bytes 資產內容。
 * @param run 執行一個程式；以非零結束時拒絕。
 */
export async function verifyGitHubAttestation(
  assetName: string,
  bytes: Uint8Array,
  run: (file: string, args: readonly string[]) => Promise<unknown> = promisify(execFile),
): Promise<void> {
  const directory = await mkdtemp(join(process.env['RUNNER_TEMP'] ?? tmpdir(), 'o4wd-follow-'));
  try {
    const path = join(directory, assetName);
    await writeFile(path, bytes);
    await run('gh', [
      'attestation',
      'verify',
      path,
      '--repo',
      REBIRTH_MAIN_REPOSITORY,
      '--signer-workflow',
      SIGNER_WORKFLOW,
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const appendTo = (name: string) => (text: string) => {
    const path = process.env[name];
    if (path === undefined || path === '') process.stdout.write(text);
    else appendFileSync(path, text, 'utf8');
  };
  void runRebirthFollow({
    env: process.env,
    sources: {
      listReleases: (repository) =>
        listGitHubReleases(repository, fetch, process.env['GH_TOKEN'] ?? ''),
      fetch,
      verifyAttestation: (assetName, bytes) => verifyGitHubAttestation(assetName, bytes),
    },
    output: appendTo('GITHUB_OUTPUT'),
    summary: appendTo('GITHUB_STEP_SUMMARY'),
    stderr: (line) => console.error(line),
  }).then((code) => {
    process.exitCode = code;
  });
}
