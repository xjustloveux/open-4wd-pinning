/** 部署流程的自動跟隨：以記憶體內的 Release 清單離線執行。 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  REBIRTH_RELEASE_ASSETS,
  createRebirthAnnouncement,
  rebirthAnnouncementDigest,
  serializeInitialCheckpointProofBundle,
  type BuiltInitialCheckpointProof,
  type RebirthAnnouncement,
} from '../core';
import {
  makeInitialCheckpointProofBundleFixture,
  newLedgerFixtureKey,
  signerKeysOf,
  type SignerFixtureKey,
} from './initial-checkpoint-proof-bundle.test-support';
import {
  REBIRTH_MAIN_REPOSITORY,
  REBIRTH_MIRROR_REPOSITORY,
  listGitHubReleases,
  runRebirthFollow,
  verifyGitHubAttestation,
  type RebirthRelease,
} from './rebirth-follow';
import {
  buildReleaseDecidedProof,
  buildRuleBasedProof,
  makeConflictedChain,
  type ConflictedChain,
} from './rebirth-membership.test-support';

const TIMESTAMP = '1785168000000';
const signersOf = (keys: readonly SignerFixtureKey[]) => keys.map(({ signer }) => signer);
const newKeys = async (count: number): Promise<SignerFixtureKey[]> =>
  signerKeysOf(await Promise.all(Array.from({ length: count }, () => newLedgerFixtureKey())));

/** 一次重生的三份資料：證明、bundle 檔與簽署完成的公告。 */
interface Rebirth {
  readonly proof: BuiltInitialCheckpointProof['proof'];
  readonly bundleBytes: Uint8Array;
  readonly announcement: RebirthAnnouncement;
}

interface AnnouncementSigners {
  readonly source: readonly SignerFixtureKey[];
  readonly target: readonly SignerFixtureKey[];
}

async function signAnnouncement(
  unsigned: RebirthAnnouncement,
  signers: AnnouncementSigners,
): Promise<RebirthAnnouncement> {
  const digest = rebirthAnnouncementDigest(unsigned);
  const signatures = await Promise.all(
    (['source', 'target'] as const).flatMap((role) =>
      signers[role].map(async ({ key, signer }) => ({
        signer,
        role,
        sig: Buffer.from(await key.sign(digest)).toString('hex'),
      })),
    ),
  );
  signatures.sort((left, right) =>
    `${left.signer} ${left.role}` < `${right.signer} ${right.role}` ? -1 : 1,
  );
  return { ...unsigned, signatures };
}

async function rebirthOf(
  { proof, bundle }: Pick<BuiltInitialCheckpointProof, 'proof' | 'bundle'>,
  signers: AnnouncementSigners,
): Promise<Rebirth> {
  const bundleBytes = new TextEncoder().encode(serializeInitialCheckpointProofBundle(bundle));
  const unsigned = createRebirthAnnouncement(proof, bundleBytes, 1_800_000_100_000);
  return { proof, bundleBytes, announcement: await signAnnouncement(unsigned, signers) };
}

/** 一個 Release；兩份內容可各自替換。 */
interface Published {
  readonly repository?: string;
  readonly tag: string;
  readonly draft?: boolean;
  readonly announcement: unknown;
  readonly bundleBytes?: Uint8Array;
}

const publish = (tag: string, { announcement, bundleBytes }: Rebirth): Published => ({
  tag,
  announcement,
  bundleBytes,
});

let secondKeys: SignerFixtureKey[];
let thirdKeys: SignerFixtureKey[];
let toSecond: Rebirth;
let toThird: Rebirth;
/** 與 toSecond 同一來源、目標名單不同的重生。 */
let otherSecond: Rebirth;
let releaseDecided: Rebirth;
let conflicted: ConflictedChain;
let ruleBased: Rebirth;
let startEnv: Record<string, string>;

beforeAll(async () => {
  const firstKeys = await newKeys(1);
  secondKeys = await newKeys(3);
  thirdKeys = await newKeys(3);
  const first = await makeInitialCheckpointProofBundleFixture({
    sourceKeys: firstKeys.map(({ key }) => key),
    targetSigners: signersOf(secondKeys),
  });
  toSecond = await rebirthOf(first, { source: secondKeys, target: secondKeys });
  toThird = await rebirthOf(
    await makeInitialCheckpointProofBundleFixture({
      sourceKeys: secondKeys.map(({ key }) => key),
      sourceChainGeneration: 2,
      sourceRebirthCommitment: first.proof.commitment,
      targetSigners: signersOf(thirdKeys),
    }),
    { source: thirdKeys, target: thirdKeys },
  );
  otherSecond = await rebirthOf(
    await makeInitialCheckpointProofBundleFixture({
      sourceKeys: firstKeys.map(({ key }) => key),
      targetSigners: signersOf(thirdKeys),
    }),
    { source: thirdKeys, target: thirdKeys },
  );
  releaseDecided = await rebirthOf(
    await buildReleaseDecidedProof({ fixture: first }, signersOf(thirdKeys)),
    { source: [], target: thirdKeys },
  );
  conflicted = await makeConflictedChain();
  const remaining = [...conflicted.keys.slice(0, 2), ...conflicted.keys.slice(5)];
  ruleBased = await rebirthOf(await buildRuleBasedProof(conflicted), {
    source: remaining,
    target: [...remaining, conflicted.added],
  });
  startEnv = envOf(first.proof);
});

/** repository variables 記載的世代 1 起點。 */
const envOf = (proof: Rebirth['proof']): Record<string, string> => ({
  LEDGER_DB_ADDRESS: proof.sourceLedgerAddress,
  GOVERNANCE_SIGNERS: proof.sourceGenesisSigners.join(','),
  LEDGER_NETWORK_LABEL: proof.sourceNetworkLabel,
  LEDGER_CHAIN_GENERATION: '1',
  GENESIS_TIMESTAMP: TIMESTAMP,
  LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: '',
});

/** 起點前移到某次重生之後的帳本。 */
const envAfter = ({ announcement }: Rebirth): Record<string, string> => ({
  ...announcement.pinningSettings,
  GENESIS_TIMESTAMP: '',
});

const assetUrl = ({ repository = REBIRTH_MAIN_REPOSITORY, tag }: Published, name: string): string =>
  `https://github.com/${repository}/releases/download/${tag}/${name}`;

/** 執行指令；世界只有 releases 列出的 Release。 */
async function follow(
  releases: readonly Published[],
  env: Record<string, string> = {},
  overrides: {
    readonly start?: Record<string, string>;
    /** 沒有建置來源證明的資產。 */
    readonly unattested?: string;
    readonly unlisted?: string;
  } = {},
) {
  const files = new Map<string, Uint8Array>();
  const attested: string[] = [];
  const requests: string[] = [];
  const listing = releases.map((release): RebirthRelease & { repository: string } => {
    const assets = new Map<string, string>();
    const put = (name: string, bytes: Uint8Array): void => {
      assets.set(name, assetUrl(release, name));
      files.set(assetUrl(release, name), bytes);
    };
    const { announcement, bundleBytes } = release;
    if (announcement !== undefined)
      put(
        REBIRTH_RELEASE_ASSETS.announcement,
        new TextEncoder().encode(
          typeof announcement === 'string' ? announcement : JSON.stringify(announcement),
        ),
      );
    if (bundleBytes !== undefined) put(REBIRTH_RELEASE_ASSETS.bundle, bundleBytes);
    return {
      repository: release.repository ?? REBIRTH_MAIN_REPOSITORY,
      tag: release.tag,
      draft: release.draft ?? false,
      assets,
    };
  });
  let output = '';
  let summary = '';
  const stderr: string[] = [];
  const code = await runRebirthFollow({
    env: { ...(overrides.start ?? startEnv), ...env },
    sources: {
      listReleases: async (repository) => {
        requests.push(repository);
        if (repository === overrides.unlisted) throw new Error('HTTP 503');
        return listing.filter((release) => release.repository === repository);
      },
      fetch: async (url) => {
        requests.push(url);
        const bytes = files.get(url);
        return bytes === undefined
          ? new Response('missing', { status: 404 })
          : new Response(new Uint8Array(bytes));
      },
      verifyAttestation: async (assetName) => {
        if (assetName === overrides.unattested) throw new Error('no attestation');
        attested.push(assetName);
      },
    },
    output: (text) => (output += text),
    summary: (text) => (summary += text),
    stderr: (line) => stderr.push(line),
  });
  return {
    code,
    output,
    summary,
    stderr,
    attested,
    requests,
    settings: Object.fromEntries(
      output
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    ),
  };
}

/** 停止時不寫任何輸出，摘要與 stderr 帶固定代碼。 */
function expectStopped(result: Awaited<ReturnType<typeof follow>>, code: string): void {
  expect(result.stderr.join('\n')).toContain(`${code}: `);
  expect(result.code).toBe(1);
  expect(result.output).toBe('');
  expect(result.summary).toContain(`stopped: ${code}: `);
  expect(result.summary).toContain('nothing was applied');
}

const settingsAfter = (rebirth: Rebirth, tag: string): Record<string, string> => ({
  ...rebirth.announcement.pinningSettings,
  GENESIS_TIMESTAMP: '',
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: assetUrl(
    { tag, announcement: null },
    REBIRTH_RELEASE_ASSETS.bundle,
  ),
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256: rebirth.announcement.bundle.sha256,
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: String(rebirth.announcement.bundle.byteLength),
});

describe('rebirth-follow：跟隨', () => {
  it('沒有這條帳本的公告：輸出起點的設定，bundle 三項為空', async () => {
    const result = await follow([
      publish('v9.0.0', toThird),
      { tag: 'v1.2.0', announcement: undefined },
    ]);
    expect(result.stderr).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.settings).toEqual({
      ...startEnv,
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: '',
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256: '',
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: '',
    });
    expect(result.summary).toContain('deploying generation 1 after 0 hops');
  });

  it('由世代 1 逐代跟到世代 3，每一代的公告與 bundle 都核對建置來源證明', async () => {
    const result = await follow([publish('v3.0.0', toThird), publish('v2.0.0', toSecond)]);
    expect(result.stderr).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.settings).toEqual(settingsAfter(toThird, 'v3.0.0'));
    expect(result.attested).toEqual([
      REBIRTH_RELEASE_ASSETS.announcement,
      REBIRTH_RELEASE_ASSETS.bundle,
      REBIRTH_RELEASE_ASSETS.announcement,
      REBIRTH_RELEASE_ASSETS.bundle,
    ]);
    expect(result.summary).toContain('deploying generation 3 after 2 hops');
  });

  it('同一份公告在主專案與鏡像都有：視為同一次重生，bundle 取自主專案', async () => {
    const result = await follow([
      { ...publish('rebirth-v2.0.0', toSecond), repository: REBIRTH_MIRROR_REPOSITORY },
      publish('v2.0.0', toSecond),
    ]);
    expect(result.settings).toEqual(settingsAfter(toSecond, 'v2.0.0'));
  });

  it('主專案沒有的公告由鏡像取得；鏡像與主專案的 commitment 不同時停止', async () => {
    const mirrored = {
      ...publish('rebirth-v2.0.0', toSecond),
      repository: REBIRTH_MIRROR_REPOSITORY,
    };
    const result = await follow([mirrored]);
    expect(result.settings['LEDGER_CHAIN_GENERATION']).toBe('2');
    expect(result.settings['LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL']).toBe(
      assetUrl(mirrored, REBIRTH_RELEASE_ASSETS.bundle),
    );
    expect((await follow([mirrored], { REBIRTH_RELEASE_TAG: 'v2.0.0' })).code).toBe(0);
    expectStopped(
      await follow([mirrored, publish('v2.0.0', otherSecond)]),
      'follow-conflicting-announcements',
    );
  });

  it('同一個 commitment 的公告有一份不合格時，採用通過的那一份', async () => {
    const result = await follow([
      {
        ...publish('v2.0.0', toSecond),
        announcement: { ...toSecond.announcement, signatures: [] },
      },
      { ...publish('rebirth-v2.0.0', toSecond), repository: REBIRTH_MIRROR_REPOSITORY },
    ]);
    expect(result.code).toBe(0);
    expect(result.settings['LEDGER_CHAIN_GENERATION']).toBe('2');
    expect(result.summary.split('\n').filter((line) => line.includes('was not accepted'))).toEqual([
      `- the announcement of ${REBIRTH_MAIN_REPOSITORY} v2.0.0 was not accepted (follow-announcement-signature-insufficient); using ${REBIRTH_MIRROR_REPOSITORY} rebirth-v2.0.0`,
    ]);
  });

  it('起點的 bundle 有一份取不到時，採用通過的那一份並把取不到的列入摘要', async () => {
    const mirrored = {
      ...publish('rebirth-v2.0.0', toSecond),
      repository: REBIRTH_MIRROR_REPOSITORY,
    };
    const result = await follow(
      [{ ...publish('v2.0.0', toSecond), bundleBytes: undefined }, mirrored],
      {},
      { start: envAfter(toSecond) },
    );
    expect(result.settings['LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL']).toBe(
      assetUrl(mirrored, REBIRTH_RELEASE_ASSETS.bundle),
    );
    expect(result.summary).toContain(
      `the announcement of ${REBIRTH_MAIN_REPOSITORY} v2.0.0 was not accepted (follow-release-unavailable)`,
    );
  });

  it('草稿 Release，以及規格專案標籤不是 rebirth- 開頭的 Release，它們的公告不採用', async () => {
    for (const release of [
      { ...publish('v2.0.0', toSecond), draft: true },
      { ...publish('v2.0.0', toSecond), repository: REBIRTH_MIRROR_REPOSITORY },
    ]) {
      const result = await follow([release]);
      expect(result.settings['LEDGER_CHAIN_GENERATION']).toBe('1');
    }
  });

  it('起點已是世代 2：沒有新公告時以它的公告取得 bundle；找不到時停止', async () => {
    const start = envAfter(toSecond);
    const result = await follow([publish('v2.0.0', toSecond)], {}, { start });
    expect(result.settings).toEqual(settingsAfter(toSecond, 'v2.0.0'));
    expectStopped(await follow([], {}, { start }), 'follow-bundle-not-found');
    expectStopped(
      await follow([{ ...publish('v2.0.0', toSecond), bundleBytes: undefined }], {}, { start }),
      'follow-release-unavailable',
    );
  });

  it('起點世代 2 往前跟到世代 3：輸出世代 3 的 bundle；GOVERNANCE_SIGNERS 的次序與重複不影響比對', async () => {
    const start = envAfter(toSecond);
    const signers = start['GOVERNANCE_SIGNERS']!.split(',').reverse();
    const result = await follow(
      [publish('v2.0.0', toSecond), publish('v3.0.0', toThird)],
      { GOVERNANCE_SIGNERS: [...signers, signers[0]].join(',') },
      { start },
    );
    expect(result.stderr).toEqual([]);
    expect(result.settings).toEqual(settingsAfter(toThird, 'v3.0.0'));
  });

  it('起點的 bundle 只取自 commitment 相同的公告，內容以 commitment 核對，不核對建置來源證明', async () => {
    const result = await follow(
      [publish('v3.0.0', otherSecond), publish('v2.0.0', toSecond)],
      {},
      { start: envAfter(toSecond), unattested: REBIRTH_RELEASE_ASSETS.bundle },
    );
    expect(result.stderr).toEqual([]);
    expect(result.settings).toEqual(settingsAfter(toSecond, 'v2.0.0'));
  });

  it('rule-based 的重生：公告由剩餘名單與增員簽署時跟到新帳本', async () => {
    const start = envOf(conflicted.fixture.proof);
    const result = await follow([publish('v2.0.0', ruleBased)], {}, { start });
    expect(result.stderr).toEqual([]);
    expect(result.settings).toEqual(settingsAfter(ruleBased, 'v2.0.0'));
  });
});

describe('rebirth-follow：REBIRTH_RELEASE_TAG', () => {
  it('停在標籤的公告所到的世代', async () => {
    const releases = [publish('v2.0.0', toSecond), publish('v3.0.0', toThird)];
    const result = await follow(releases, { REBIRTH_RELEASE_TAG: 'v2.0.0' });
    expect(result.settings).toEqual(settingsAfter(toSecond, 'v2.0.0'));
    const last = await follow(releases, { REBIRTH_RELEASE_TAG: 'v3.0.0' });
    expect(last.settings).toEqual(settingsAfter(toThird, 'v3.0.0'));
  });

  it('起點就是標籤的公告所到的帳本：不往前走', async () => {
    const result = await follow(
      [publish('v2.0.0', toSecond), publish('v3.0.0', toThird)],
      { REBIRTH_RELEASE_TAG: 'v2.0.0' },
      { start: envAfter(toSecond) },
    );
    expect(result.settings).toEqual(settingsAfter(toSecond, 'v2.0.0'));
  });

  it('同一來源有兩份公告時沿標籤的那一支走，另一支列入摘要', async () => {
    const releases = [
      publish('v2.0.0', otherSecond),
      publish('v3.0.0', toSecond),
      publish('v4.0.0', toThird),
    ];
    const result = await follow(releases, { REBIRTH_RELEASE_TAG: 'v4.0.0' });
    expect(result.settings).toEqual(settingsAfter(toThird, 'v4.0.0'));
    expect(result.summary).toContain(`not following ${otherSecond.proof.commitment}`);
  });

  it.each([
    ['沒有這個標籤的公告', 'v8.0.0', () => startEnv],
    ['標籤的公告屬於另一條帳本', 'v2.0.0', () => envOf(conflicted.fixture.proof)],
    ['起點已越過標籤', 'v2.0.0', () => envAfter(toThird)],
  ])('%s：以 follow-tag-not-on-path 停止', async (_title, tag, startOf) => {
    expectStopped(
      await follow(
        [publish('v2.0.0', toSecond), publish('v3.0.0', toThird)],
        { REBIRTH_RELEASE_TAG: tag },
        { start: startOf() },
      ),
      'follow-tag-not-on-path',
    );
  });

  it.each<[string, () => Partial<RebirthAnnouncement['source']>]>([
    ['帳本位址', () => ({ ledgerAddress: startEnv['LEDGER_DB_ADDRESS']!.replace(/.$/u, 'x') })],
    ['commitment', () => ({ rebirthCommitment: 'a'.repeat(64) })],
  ])(
    '標籤的公告記載的來源%s與前一代的公告不同：以 follow-tag-not-on-path 停止',
    async (_title, patch) => {
      const announcement = {
        ...toThird.announcement,
        source: { ...toThird.announcement.source, ...patch() },
      };
      expectStopped(
        await follow(
          [publish('v2.0.0', toSecond), { ...publish('v3.0.0', toThird), announcement }],
          { REBIRTH_RELEASE_TAG: 'v3.0.0' },
        ),
        'follow-tag-not-on-path',
      );
    },
  );

  it('公告的來源互相指向而走不到起點：以 follow-tag-not-on-path 停止', async () => {
    const { target } = toThird.announcement;
    const announcement = {
      ...toSecond.announcement,
      source: {
        ...toSecond.announcement.source,
        ledgerAddress: target.ledgerAddress,
        rebirthCommitment: target.proofCommitment,
      },
    };
    expectStopped(
      await follow([{ ...publish('v2.0.0', toSecond), announcement }, publish('v3.0.0', toThird)], {
        REBIRTH_RELEASE_TAG: 'v3.0.0',
      }),
      'follow-tag-not-on-path',
    );
  });

  it('同一個標籤在主專案與鏡像的 commitment 不同：以 follow-conflicting-announcements 停止', async () => {
    expectStopped(
      await follow(
        [
          publish('v2.0.0', toSecond),
          { ...publish('rebirth-v2.0.0', otherSecond), repository: REBIRTH_MIRROR_REPOSITORY },
        ],
        { REBIRTH_RELEASE_TAG: 'v2.0.0' },
      ),
      'follow-conflicting-announcements',
    );
  });
});

describe('rebirth-follow：REBIRTH_FOLLOW', () => {
  const OFF_NOTE = '本次部署未跟隨鏈重生公告';
  const releases = () => [publish('v2.0.0', toSecond), publish('v3.0.0', toThird)];

  it.each<[string, () => Record<string, string>]>([
    ['世代 1', () => startEnv],
    ['世代 2', () => envAfter(toSecond)],
  ])(
    'off、起點%s：不讀取 Release，輸出等於起點，bundle 三項為空，摘要寫明沒有跟隨',
    async (_title, startOf) => {
      const start = startOf();
      const result = await follow(
        releases(),
        { REBIRTH_FOLLOW: 'off', REBIRTH_RELEASE_TAG: 'v3.0.0' },
        { start, unlisted: REBIRTH_MAIN_REPOSITORY },
      );
      expect(result.stderr).toEqual([]);
      expect(result.code).toBe(0);
      expect(result.requests).toEqual([]);
      expect(result.settings).toEqual({
        ...start,
        LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: '',
        LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256: '',
        LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: '',
      });
      expect(result.summary).toContain(OFF_NOTE);
    },
  );

  it.each<Record<string, string>>([{}, { REBIRTH_FOLLOW: '' }, { REBIRTH_FOLLOW: 'on' }])(
    '%j：跟隨到最新的帳本，兩份 Release 清單都讀取，任一份讀不到時停止',
    async (env) => {
      const result = await follow(releases(), env);
      expect(result.settings).toEqual(settingsAfter(toThird, 'v3.0.0'));
      expect(result.requests.filter((request) => !request.startsWith('https:'))).toEqual([
        REBIRTH_MAIN_REPOSITORY,
        REBIRTH_MIRROR_REPOSITORY,
      ]);
      expect(result.summary).not.toContain(OFF_NOTE);
      for (const unlisted of [REBIRTH_MAIN_REPOSITORY, REBIRTH_MIRROR_REPOSITORY])
        expectStopped(await follow([], env, { unlisted }), 'follow-release-unavailable');
    },
  );

  it.each(['false', 'OFF', ' off', '0'])(
    '%j 不是 on 或 off：以 follow-settings-invalid 停止，不讀取 Release',
    async (value) => {
      const result = await follow(releases(), { REBIRTH_FOLLOW: value });
      expectStopped(result, 'follow-settings-invalid');
      expect(result.requests).toEqual([]);
    },
  );

  it('off 而起點不合格：以 follow-settings-invalid 停止', async () => {
    expectStopped(
      await follow([], { REBIRTH_FOLLOW: 'off', LEDGER_CHAIN_GENERATION: '2' }),
      'follow-settings-invalid',
    );
  });
});

describe('rebirth-follow：release-decided', () => {
  it('commitment 列在確認清單時跟到新帳本', async () => {
    const result = await follow([publish('v2.0.0', releaseDecided)], {
      REBIRTH_CONFIRMED_COMMITMENTS: `${'0'.repeat(64)}, ${releaseDecided.proof.commitment}`,
    });
    expect(result.stderr).toEqual([]);
    expect(result.settings).toEqual(settingsAfter(releaseDecided, 'v2.0.0'));
  });

  it('沒有確認，或只填了標籤：以 follow-release-decided-requires-confirmation 停止', async () => {
    for (const env of [{ REBIRTH_RELEASE_TAG: '' }, { REBIRTH_RELEASE_TAG: 'v2.0.0' }]) {
      const result = await follow([publish('v2.0.0', releaseDecided)], env);
      expectStopped(result, 'follow-release-decided-requires-confirmation');
      expect(result.summary).toContain(releaseDecided.proof.commitment);
    }
  });
});

describe('rebirth-follow：停止且不寫輸出', () => {
  it('同一來源有兩份 commitment 不同的公告', async () => {
    const result = await follow([publish('v2.0.0', toSecond), publish('v3.0.0', otherSecond)]);
    expectStopped(result, 'follow-conflicting-announcements');
    expect(result.summary).toContain(toSecond.proof.commitment);
    expect(result.summary).toContain(otherSecond.proof.commitment);
  });

  it('在第二代停止時，已走過的第一代也不輸出', async () => {
    const result = await follow([
      publish('v2.0.0', toSecond),
      {
        ...publish('v3.0.0', toThird),
        announcement: { ...toThird.announcement, signatures: [] },
      },
    ]);
    expectStopped(result, 'follow-announcement-signature-insufficient');
    expect(result.summary).toContain('generation 2: ');
  });

  it('公告少一份 target 簽章，或少到不足法定數的 source 簽章', async () => {
    const { signatures } = toSecond.announcement;
    const without = (role: string, count: number) => {
      const dropped = signatures.filter((signature) => signature.role === role).slice(0, count);
      return signatures.filter((signature) => !dropped.includes(signature));
    };
    for (const remaining of [without('target', 1), without('source', 2)]) {
      const result = await follow([
        {
          ...publish('v2.0.0', toSecond),
          announcement: { ...toSecond.announcement, signatures: remaining },
        },
      ]);
      expectStopped(result, 'follow-announcement-signature-insufficient');
    }
  });

  it('公告的簽署者屬於被排除的名單', async () => {
    const remaining = [...conflicted.keys.slice(0, 2), ...conflicted.keys.slice(5)];
    const announcement = await signAnnouncement(ruleBased.announcement, {
      source: [...remaining.slice(1), conflicted.keys[2]!],
      target: [...remaining, conflicted.added],
    });
    const result = await follow(
      [{ ...publish('v2.0.0', ruleBased), announcement }],
      {},
      {
        start: envOf(conflicted.fixture.proof),
      },
    );
    expectStopped(result, 'follow-announcement-signature-insufficient');
    expect(result.stderr[0]).toContain('(announcement-signature-invalid)');
  });

  it.each<[string, (source: RebirthAnnouncement['source']) => Partial<RebirthAnnouncement>]>([
    ['創世簽署者', (source) => ({ source: { ...source, genesisSigners: signersOf(thirdKeys) } })],
    ['世代', (source) => ({ source: { ...source, chainGeneration: 2 } })],
    ['commitment', (source) => ({ source: { ...source, rebirthCommitment: 'a'.repeat(64) } })],
    ['網路標籤', () => ({ networkLabel: 'other-network' })],
    ['目標世代', () => ({ target: { ...toSecond.announcement.target, chainGeneration: 3 } })],
  ])('公告的%s與起點不同：以 follow-source-mismatch 停止，不下載 bundle', async (_title, patch) => {
    const result = await follow([
      {
        tag: 'v2.0.0',
        announcement: { ...toSecond.announcement, ...patch(toSecond.announcement.source) },
      },
    ]);
    expectStopped(result, 'follow-source-mismatch');
    expect(result.attested).toEqual([]);
  });

  it('公告的創世簽署者與起點人數相同而人不同，或少一位：以 follow-source-mismatch 停止，不核對建置來源證明', async () => {
    const other = { ...toSecond.announcement.source, genesisSigners: [thirdKeys[0]!.signer] };
    const { source } = ruleBased.announcement;
    const shorter = { ...source, genesisSigners: source.genesisSigners.slice(0, -1) };
    for (const [rebirth, patched, start] of [
      [toSecond, other, startEnv],
      [ruleBased, shorter, envOf(conflicted.fixture.proof)],
    ] as const) {
      const announcement = { ...rebirth.announcement, source: patched };
      const result = await follow([{ ...publish('v2.0.0', rebirth), announcement }], {}, { start });
      expectStopped(result, 'follow-source-mismatch');
      expect(result.attested).toEqual([]);
    }
  });

  it('公告的來源欄位與起點相同，而 bundle 的證明來自另一條帳本：以 follow-source-mismatch 停止', async () => {
    const announcement = { ...ruleBased.announcement, source: toSecond.announcement.source };
    const result = await follow([{ ...publish('v2.0.0', ruleBased), announcement }]);
    expectStopped(result, 'follow-source-mismatch');
    expect(result.stderr[0]).toContain('(announcement-source-mismatch)');
  });

  it('Release 有公告而沒有 bundle：以 follow-release-unavailable 停止並點名標籤', async () => {
    const result = await follow([{ ...publish('v2.0.0', toSecond), bundleBytes: undefined }]);
    expectStopped(result, 'follow-release-unavailable');
    expect(result.stderr[0]).toContain(
      `the release v2.0.0 has no ${REBIRTH_RELEASE_ASSETS.bundle}`,
    );
  });

  it('同一個 commitment 的兩份公告都不通過：代碼取自主專案的那一份', async () => {
    const result = await follow([
      {
        ...publish('v2.0.0', toSecond),
        announcement: { ...toSecond.announcement, signatures: [] },
      },
      {
        ...publish('rebirth-v2.0.0', toSecond),
        repository: REBIRTH_MIRROR_REPOSITORY,
        bundleBytes: toThird.bundleBytes,
      },
    ]);
    expectStopped(result, 'follow-announcement-signature-insufficient');
  });

  it('bundle 的內容或大小與公告不同', async () => {
    const altered = new Uint8Array(toSecond.bundleBytes);
    altered[10] = altered[10]! ^ 1;
    for (const bundleBytes of [altered, toSecond.bundleBytes.slice(1), toThird.bundleBytes])
      expectStopped(
        await follow([{ ...publish('v2.0.0', toSecond), bundleBytes }]),
        'follow-asset-digest-mismatch',
      );
  });

  it('bundle 指紋相符而內容驗不過，或公告與證明不同：以 follow-proof-invalid 停止並附原因', async () => {
    const parsed = JSON.parse(new TextDecoder().decode(toSecond.bundleBytes)) as {
      proof: Record<string, unknown>;
    };
    const bundleBytes = new TextEncoder().encode(
      JSON.stringify({ ...parsed, proof: { ...parsed.proof, commitment: 'b'.repeat(64) } }),
    );
    const { bundle } = createRebirthAnnouncement(toSecond.proof, bundleBytes, 1);
    const invalid = await follow([
      { tag: 'v2.0.0', bundleBytes, announcement: { ...toSecond.announcement, bundle } },
    ]);
    expectStopped(invalid, 'follow-proof-invalid');
    expect(invalid.stderr[0]).toContain('(commitment-mismatch)');
    const target = { ...toSecond.announcement.target, proofCommitment: 'c'.repeat(64) };
    const other = await follow([
      { ...publish('v2.0.0', toSecond), announcement: { ...toSecond.announcement, target } },
    ]);
    expectStopped(other, 'follow-proof-invalid');
    expect(other.stderr[0]).toContain('(announcement-commitment-mismatch)');
  });

  it('公告的設定值與由證明重算的值不同', async () => {
    const pinningSettings = {
      ...toSecond.announcement.pinningSettings,
      GOVERNANCE_SIGNERS: signersOf(thirdKeys).join(','),
    };
    expectStopped(
      await follow([
        {
          ...publish('v2.0.0', toSecond),
          announcement: { ...toSecond.announcement, pinningSettings },
        },
      ]),
      'follow-settings-mismatch',
    );
  });

  it.each([REBIRTH_RELEASE_ASSETS.announcement, REBIRTH_RELEASE_ASSETS.bundle])(
    '%s 沒有建置來源證明：以 follow-attestation-invalid 停止',
    async (unattested) => {
      const result = await follow([publish('v2.0.0', toSecond)], {}, { unattested });
      expectStopped(result, 'follow-attestation-invalid');
      expect(result.stderr[0]).toContain(unattested);
    },
  );

  it('公告不是合格的公告，或超過大小上限', async () => {
    for (const announcement of ['{', { version: 1 }, ' '.repeat(1024 * 1024 + 1)])
      expectStopped(await follow([{ tag: 'v2.0.0', announcement }]), 'follow-announcement-invalid');
  });

  it.each([REBIRTH_MAIN_REPOSITORY, REBIRTH_MIRROR_REPOSITORY])(
    '%s 的 Release 清單取不到：以 follow-release-unavailable 停止',
    async (unlisted) => {
      expectStopped(await follow([], {}, { unlisted }), 'follow-release-unavailable');
    },
  );

  it.each([
    ['缺帳本位址', { LEDGER_DB_ADDRESS: '' }],
    ['缺治理簽署者', { GOVERNANCE_SIGNERS: ' , ' }],
    ['缺網路標籤', { LEDGER_NETWORK_LABEL: '' }],
    ['世代不是正整數', { LEDGER_CHAIN_GENERATION: '01' }],
    [
      '世代不是數字而有 commitment',
      {
        LEDGER_CHAIN_GENERATION: 'abc',
        LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: 'a'.repeat(64),
      },
    ],
    ['世代 1 而有 commitment', { LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: 'a'.repeat(64) }],
    ['世代 2 而沒有 commitment', { LEDGER_CHAIN_GENERATION: '2' }],
    ['設定值跨行', { GENESIS_TIMESTAMP: '1\nIMAGE_TAG=other' }],
  ])('起點不合格（%s）：以 follow-settings-invalid 停止', async (_title, env) => {
    expectStopped(await follow([], env), 'follow-settings-invalid');
  });
});

describe('verifyGitHubAttestation', () => {
  it('以主專案與發布 workflow 核對暫存檔裡的資產內容，結束後移除暫存檔', async () => {
    const bytes = new TextEncoder().encode('asset');
    const calls: { file: string; args: readonly string[]; content: Uint8Array }[] = [];
    const run = async (file: string, args: readonly string[]): Promise<void> => {
      calls.push({ file, args, content: new Uint8Array(readFileSync(args[2]!)) });
    };
    await verifyGitHubAttestation('asset.json', bytes, run);
    expect(calls).toHaveLength(1);
    const { file, args, content } = calls[0]!;
    expect(file).toBe('gh');
    expect(args).toEqual([
      'attestation',
      'verify',
      args[2],
      '--repo',
      'xjustloveux/open-4wd',
      '--signer-workflow',
      'xjustloveux/open-4wd/.github/workflows/rebirth-release.yml',
    ]);
    expect(basename(args[2]!)).toBe('asset.json');
    expect(content).toEqual(bytes);
    expect(existsSync(dirname(args[2]!))).toBe(false);
  });

  it('gh 以失敗結束時拒絕，並移除暫存檔', async () => {
    let path = '';
    await expect(
      verifyGitHubAttestation('asset.json', new Uint8Array(1), async (_file, args) => {
        path = args[2]!;
        throw new Error('exit 1');
      }),
    ).rejects.toThrow('exit 1');
    expect(existsSync(dirname(path))).toBe(false);
  });
});

describe('listGitHubReleases', () => {
  it('一頁的內容超過 64 MiB：取消串流，跟隨以 follow-release-unavailable 停止', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = 0;
    let cancelled = false;
    const fetchPage = async (): Promise<Response> =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => {
            sent += 1;
            if (sent > 80) controller.close();
            else controller.enqueue(chunk);
          },
          cancel: () => {
            cancelled = true;
          },
        }),
      );
    let output = '';
    const stderr: string[] = [];
    const code = await runRebirthFollow({
      env: startEnv,
      sources: {
        listReleases: (repository) => listGitHubReleases(repository, fetchPage, ''),
        fetch: fetchPage,
        verifyAttestation: async () => undefined,
      },
      output: (text) => (output += text),
      summary: () => undefined,
      stderr: (line) => stderr.push(line),
    });
    expect(code).toBe(1);
    expect(output).toBe('');
    expect(stderr[0]).toContain('follow-release-unavailable: ');
    expect(cancelled).toBe(true);
    // 65 塊時超過上限；串流最多預先多讀一塊。
    expect(sent).toBeGreaterThanOrEqual(65);
    expect(sent).toBeLessThanOrEqual(66);
  });

  it('逐頁讀到不滿一頁為止，帶權杖', async () => {
    const releaseOf = (index: number) => ({
      tag_name: `v${index}.0.0`,
      draft: index === 0,
      assets: [{ name: 'a.json', browser_download_url: `https://example.org/${index}` }],
    });
    const requested: string[] = [];
    const headers: (HeadersInit | undefined)[] = [];
    const releases = await listGitHubReleases(
      REBIRTH_MAIN_REPOSITORY,
      async (url, init) => {
        requested.push(url);
        headers.push(init.headers);
        const count = requested.length === 1 ? 100 : 2;
        return new Response(
          JSON.stringify(Array.from({ length: count }, (_, index) => releaseOf(index))),
        );
      },
      'token',
    );
    expect(releases).toHaveLength(102);
    expect(releases[0]).toEqual({
      tag: 'v0.0.0',
      draft: true,
      assets: new Map([['a.json', 'https://example.org/0']]),
    });
    expect(requested.map((url) => new URL(url).searchParams.get('page'))).toEqual(['1', '2']);
    expect(headers[0]).toMatchObject({ authorization: 'Bearer token' });
  });

  it('權杖是空字串時請求不帶 authorization', async () => {
    let headers: HeadersInit | undefined;
    await listGitHubReleases(
      REBIRTH_MAIN_REPOSITORY,
      async (_url, init) => {
        ({ headers } = init);
        return new Response('[]');
      },
      '',
    );
    expect(headers).toEqual({ accept: 'application/vnd.github+json' });
  });
});
