/**
 * `pnpm ledger:rebirth-proof` 的名單變更：由帶衝突紀錄與投票條目的 pinning 資料目錄推算、寫出待簽檔、
 * 收簽章檔並產生 bundle。
 */
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as dagCbor from '@ipld/dag-cbor';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  chainIdFromLedgerAddress,
  checkpointQuorum,
  cidOfBytes,
  createCheckpointStore,
  createRebirthSignatureFile,
  encodeSignerSet,
  isExactLedgerEvent,
  ledgerSigningDigest,
  rebirthWithdrawalDigest,
  type CID,
  type InitialCheckpointProof,
  type PeerId,
  type RebirthSignatureFile,
  type Signature,
} from '../core';
import {
  checkpointStorageDirectory,
  createLevelCheckpointStorage,
  openPinningDataDirSource,
} from '../node';
import {
  classifyProofBlocks,
  writePinningDataDir,
} from '../node/initial-checkpoint-proof-source.test-support';
import { runInitialCheckpointProofBundleCli } from './initial-checkpoint-proof-bundle';
import type { SignerFixtureKey } from './initial-checkpoint-proof-bundle.test-support';
import {
  REBIRTH_INPUT_FILE_MAX_BYTES,
  collectRebirthConflictMaterial,
} from './rebirth-membership-input';
import { makeConflictedChain, type ConflictedChain } from './rebirth-membership.test-support';
import { createTestScratchDir } from './test-scratch.test-support';

const scratchDirs: string[] = [];
afterEach(() => {
  while (scratchDirs.length > 0)
    rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

const hex = (value: Uint8Array): string => Buffer.from(value).toString('hex');
const signersOf = (keys: readonly SignerFixtureKey[]): PeerId[] => keys.map(({ signer }) => signer);

let chain: ConflictedChain;
beforeAll(async () => {
  chain = await makeConflictedChain();
});

/** 一個帳本條目：payload.value 是投票事件。 */
function voteEntry(value: unknown, id = chain.fixture.proof.sourceLedgerAddress): Uint8Array {
  return dagCbor.encode({ id, payload: { op: 'PUT', key: null, value } });
}

/** 對一側本體的投票事件：提案者以提案事件，其餘以投票事件。 */
async function voteEvent(
  voter: SignerFixtureKey,
  side: ConflictedChain['sides'][number],
  type: 'ledger-checkpoint-proposal' | 'ledger-checkpoint-signature',
): Promise<Record<string, unknown>> {
  const checkpointSignature = await voter.key.sign(
    ledgerSigningDigest(chain.fixture.proof.sourceLedgerAddress, side.body),
  );
  return {
    type,
    timestamp: side.body.timestamp,
    peerId: voter.signer,
    signature: new Uint8Array(64),
    checkpointSignature,
    ...(type === 'ledger-checkpoint-proposal'
      ? { checkpoint: side.body }
      : { checkpointCid: side.cid }),
  };
}

/**
 * 寫出來源鏈的 pinning 資料目錄副本與設定。
 *
 * @param entries 額外的 entry-blocks 條目。
 * @param recorded 檢查點庫是否記錄衝突。
 */
async function prepare(entries: readonly Uint8Array[] = [], recorded = true) {
  const { fixture, keys, sides } = chain;
  const dir = createTestScratchDir('o4wd-rebirth-membership');
  scratchDirs.push(dir);
  const classified = classifyProofBlocks(fixture.proof, fixture.blocks);
  const chainId = chainIdFromLedgerAddress(fixture.proof.sourceLedgerAddress);
  const dataDir = join(dir, 'data-copy');
  const signerSetBytes = encodeSignerSet(new Set(signersOf(keys)));
  const orbitCid = (bytes: Uint8Array): CID => cidOfBytes(bytes);
  await writePinningDataDir(dataDir, chainId, {
    bodies: new Map([classified.body, ...chain.bodies]),
    certificates: new Map([[classified.body[0], classified.certificate], ...chain.certificates]),
    ledgerBlocks: new Map([...classified.content, [cidOfBytes(signerSetBytes), signerSetBytes]]),
    entryBlocks: new Map([
      ...classified.heads,
      ...entries.map((bytes): [CID, Uint8Array] => [orbitCid(bytes), bytes]),
    ]),
  });
  if (recorded) {
    const storage = await createLevelCheckpointStorage(
      checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId),
    );
    const store = await createCheckpointStore({ storage, chainId });
    await store.recordConflict(
      {
        previousCheckpointCid: fixture.proof.checkpointCid,
        candidateCids: sides.map(({ cid }) => cid),
        verifiedSignerSets: sides.map(({ cid }) => ({
          checkpointCid: cid,
          signerSetCid: cidOfBytes(signerSetBytes),
          signers: signersOf(keys),
        })),
        equivocatedSigners: signersOf(keys.slice(2, 5)),
      },
      await store.getRevision(),
    );
    await store.close();
  }
  const env: NodeJS.ProcessEnv = {
    CONFIG_PATH: join(dir, 'no-config.yaml'),
    DATA_DIR: join(dir, 'service-data'),
    LEDGER_DB_ADDRESS: fixture.proof.sourceLedgerAddress,
    GOVERNANCE_SIGNERS: signersOf(keys).join(','),
    LEDGER_NETWORK_LABEL: fixture.proof.sourceNetworkLabel,
    LEDGER_CHAIN_GENERATION: '1',
    GENESIS_TIMESTAMP: '1785168000000',
  };
  const write = (name: string, value: unknown): string => {
    const path = join(dir, name);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
    return path;
  };
  const run = async (
    ...args: string[]
  ): Promise<{ stdout: string[]; stderr: string[]; error: unknown }> => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const error = await runInitialCheckpointProofBundleCli(
      [
        '--source-data-dir',
        dataDir,
        '--cut',
        fixture.proof.checkpointCid,
        '--minimum-timestamp',
        '0',
        ...args,
      ],
      { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env },
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    return { stdout, stderr, error };
  };
  /** 由待簽檔的 digest 簽出簽章檔並寫檔，回傳 `--signature` 參數。 */
  const sign = async (
    kind: RebirthSignatureFile['kind'],
    signerKeys: readonly SignerFixtureKey[],
    digestOf: (signer: PeerId) => Uint8Array,
  ): Promise<string[]> => {
    const args: string[] = [];
    for (const { key, signer } of signerKeys) {
      const digest = digestOf(signer);
      const signature = (await key.sign(digest)) as Signature;
      args.push(
        '--signature',
        write(
          `${kind}-${signer}.json`,
          createRebirthSignatureFile(kind, digest, signer, signature),
        ),
      );
    }
    return args;
  };
  return { dir, dataDir, env, run, write, sign, output: join(dir, 'bundle.json') };
}

const digestIn = (path: string): Uint8Array =>
  Buffer.from((JSON.parse(readFileSync(path, 'utf8')) as { digest: string }).digest, 'hex');

describe('ledger:rebirth-proof 的名單變更', () => {
  it('由衝突紀錄與投票推算排除名單、寫出待簽檔，收齊背書與接受後產生通過全驗的 rule-based 證明', async () => {
    const { keys, added, sides } = chain;
    // 第一位的憑證只在第一側；它對第二側的投票在 entry-blocks。
    const { dir, run, write, sign, output } = await prepare([
      voteEntry(await voteEvent(keys[0]!, sides[1]!, 'ledger-checkpoint-signature')),
    ]);
    const membership = write('membership.json', { mode: 'rule-based', additions: [added.signer] });
    const request = join(dir, 'membership-request.json');
    const withdrawalRequest = join(dir, 'withdrawal-request.json');
    const planned = await run(
      '--membership',
      membership,
      '--membership-request-out',
      request,
      '--withdrawal-request-out',
      withdrawalRequest,
    );
    const excluded = signersOf([keys[0]!, ...keys.slice(2, 5)]);
    const remaining = [keys[1]!, keys[5]!, keys[6]!];
    const target = [...signersOf(remaining), added.signer].sort();
    expect(planned.error).toBeNull();
    expect(planned.stdout).toEqual([
      `Base governance signers: ${signersOf(keys).join(',')}`,
      `Excluded signers: ${excluded.join(',')}`,
      'Withdrawn signers: none',
      `Remaining signers: ${signersOf(remaining).join(',')} (declared)`,
      `Target governance signers: ${target.join(',')}`,
      `Membership digest: ${hex(digestIn(request))}`,
      `Withdrawal request: ${withdrawalRequest}`,
      `Membership request: ${request}`,
      `missing endorsements: ${checkpointQuorum(3)} more from ${signersOf(remaining).join(',')}`,
      `missing acceptances: ${added.signer}`,
    ]);
    expect(JSON.parse(readFileSync(withdrawalRequest, 'utf8'))).toMatchObject({
      version: 1,
      kind: 'withdrawal-request',
    });
    expect(JSON.parse(readFileSync(request, 'utf8'))).toMatchObject({
      version: 1,
      kind: 'membership-request',
    });

    const digest = digestIn(request);
    const endorsements = await sign('endorsement', remaining, () => digest);
    const acceptance = await sign('acceptance', [added], () => digest);
    const descriptor = join(dir, 'proof.json');
    const built = await run(
      '--membership',
      membership,
      ...endorsements,
      ...acceptance,
      '--output',
      output,
      '--descriptor-out',
      descriptor,
    );
    expect(built.error).toBeNull();
    expect(built.stdout).toContain('Membership: rule-based');
    expect(built.stderr).toEqual([]);
    const proof = JSON.parse(readFileSync(descriptor, 'utf8')) as InitialCheckpointProof;
    expect(proof.targetGovernanceSigners).toEqual(target);
    expect(proof.membership).toMatchObject({ mode: 'rule-based', additions: [added.signer] });
    const lines: string[] = [];
    await runInitialCheckpointProofBundleCli(['--verify', output], {
      stdout: (line) => lines.push(line),
    });
    expect(lines[0]).toContain(proof.commitment);
  });

  it('只採計這條帳本、schema 合格且指向衝突檢查點的提案與投票', async () => {
    const { keys, sides } = chain;
    const vote = await voteEvent(keys[0]!, sides[1]!, 'ledger-checkpoint-signature');
    const planOf = async (entries: readonly Uint8Array[]): Promise<string | undefined> => {
      const { dir, run, write } = await prepare(entries);
      const { stdout } = await run(
        '--membership',
        write('membership.json', { mode: 'rule-based', additions: [] }),
        '--withdrawal-request-out',
        join(dir, 'request.json'),
      );
      return stdout.find((line) => line.startsWith('Excluded signers: '));
    };
    const certifiedTwice = signersOf(keys.slice(2, 5));
    const withFirst = [keys[0]!.signer, ...certifiedTwice];
    expect(
      await planOf([
        voteEntry(vote, '/orbitdb/other'),
        voteEntry({ ...vote, extra: 1 }),
        voteEntry({ ...vote, type: 'ledger-checkpoint-other' }),
        voteEntry(null),
        dagCbor.encode(null),
        new TextEncoder().encode('not a block of the ledger'),
      ]),
    ).toBe(`Excluded signers: ${certifiedTwice.join(',')}`);
    expect(
      await planOf([voteEntry(await voteEvent(keys[0]!, sides[1]!, 'ledger-checkpoint-proposal'))]),
    ).toBe(`Excluded signers: ${withFirst.join(',')}`);
  });

  it('資料目錄的投票讀取只交回指定檢查點的提案與投票；沒有條目儲存時為空，沒有檢查點庫時衝突為 null', async () => {
    const { keys, sides, fixture } = chain;
    const chainId = chainIdFromLedgerAddress(fixture.proof.sourceLedgerAddress);
    const other = {
      type: 'slot-purchase',
      timestamp: 1,
      peerId: keys[0]!.signer,
      signature: new Uint8Array(64),
      payer: keys[0]!.signer,
      amount: 1,
      newSlotIndex: 1,
    };
    expect(isExactLedgerEvent(other)).toBe(true);
    const { dir, dataDir } = await prepare([
      voteEntry(await voteEvent(keys[0]!, sides[0]!, 'ledger-checkpoint-proposal')),
      voteEntry(await voteEvent(keys[1]!, sides[1]!, 'ledger-checkpoint-signature')),
      voteEntry(other),
    ]);
    const reader = await openPinningDataDirSource(dataDir, chainId);
    try {
      expect(await reader.conflicts!.readVotes(new Set([sides[1]!.cid]))).toMatchObject([
        { checkpointCid: sides[1]!.cid, signer: keys[1]!.signer },
      ]);
    } finally {
      await reader.close();
    }

    const empty = join(dir, 'empty-data');
    await writePinningDataDir(empty, chainId, { ledgerBlocks: new Map() });
    const blocksOnly = await openPinningDataDirSource(empty, chainId, {}, false);
    try {
      expect(await blocksOnly.conflicts!.readVotes(new Set([sides[1]!.cid]))).toEqual([]);
      expect(await blocksOnly.conflicts!.readConflict()).toBeNull();
      expect(readdirSync(empty)).toEqual(['ledger-blocks']);
    } finally {
      await blocksOnly.close();
    }
  });

  it('各來源都沒有衝突：不讀投票', async () => {
    let read = 0;
    const material = await collectRebirthConflictMaterial(
      [
        {
          readConflict: async () => null,
          readVotes: async () => {
            read += 1;
            return [];
          },
        },
      ],
      [],
    );
    expect(material).toEqual({ conflicts: [], votes: [] });
    expect(read).toBe(0);
  });

  it('簽章沒有收齊：以 signatures-missing 結束（結束碼 9），逐行印出還缺的簽章，不寫任何檔案', async () => {
    const { keys, added } = chain;
    const { dir, run, write, sign, output } = await prepare();
    const membership = write('membership.json', { mode: 'rule-based', additions: [added.signer] });
    const request = join(dir, 'request.json');
    await run('--membership', membership, '--membership-request-out', request);
    const remaining = [keys[0]!, keys[1]!, keys[5]!, keys[6]!];
    const digest = digestIn(request);
    const one = await sign('endorsement', [keys[1]!], () => digest);
    const before = readdirSync(dir).sort();
    const missing = await run('--membership', membership, ...one, '--output', output);
    expect(missing.error).toMatchObject({ code: 'signatures-missing', exitCode: 9 });
    expect(missing.stderr).toEqual([
      `missing endorsements: ${checkpointQuorum(4) - 1} more from ${signersOf([keys[0]!, keys[5]!, keys[6]!]).join(',')}`,
      `missing acceptances: ${added.signer}`,
    ]);
    expect(readdirSync(dir).sort()).toEqual(before);

    const endorsed = await run(
      '--membership',
      membership,
      ...(await sign('endorsement', remaining, () => digest)),
      '--output',
      output,
    );
    expect(endorsed.error).toMatchObject({ code: 'signatures-missing', exitCode: 9 });
    expect(endorsed.stderr).toEqual([`missing acceptances: ${added.signer}`]);
    const accepted = await run(
      '--membership',
      membership,
      ...(await sign('acceptance', [added], () => digest)),
      '--output',
      output,
    );
    expect(accepted.error).toMatchObject({ code: 'signatures-missing', exitCode: 9 });
    expect(accepted.stderr).toEqual([
      `missing endorsements: ${checkpointQuorum(4)} more from ${signersOf(remaining).join(',')}`,
    ]);
    expect(existsSync(output)).toBe(false);
  });

  it('簽章檔簽的是另一份內容：以 signature-rejected 結束並附上原因，不寫任何檔案', async () => {
    const { keys, added } = chain;
    const { run, write, sign, output } = await prepare();
    const other = await sign('endorsement', [keys[1]!], () => new Uint8Array(32).fill(7));
    const result = await run(
      '--membership',
      write('membership.json', { mode: 'rule-based', additions: [added.signer] }),
      ...other,
      '--output',
      output,
    );
    expect(result.error).toMatchObject({ code: 'signature-rejected', exitCode: 5 });
    expect((result.error as Error).message).toContain('(signature-digest-mismatch)');
    expect(existsSync(output)).toBe(false);
  });

  it('輸出檔或待簽檔已存在：以 output-exists 結束且不覆寫', async () => {
    const { dir, run, write, output } = await prepare();
    const membership = write('membership.json', { mode: 'rule-based', additions: [] });
    writeFileSync(output, 'kept', 'utf8');
    const request = join(dir, 'request.json');
    for (const args of [
      ['--output', output],
      ['--withdrawal-request-out', output],
      ['--withdrawal-request-out', request, '--membership-request-out', output],
    ])
      expect((await run('--membership', membership, ...args)).error).toMatchObject({
        code: 'output-exists',
        exitCode: 8,
      });
    expect(readFileSync(output, 'utf8')).toBe('kept');
    expect(existsSync(request)).toBe(false);
  });

  it('release-decided：以退出聲明與目標名單產生證明；它沒有背書與接受的待簽檔', async () => {
    const { keys, added, sides } = chain;
    // 檢查點庫沒有衝突紀錄，衝突由決定檔指定。
    const { dir, run, write, sign, output } = await prepare([], false);
    const target = [keys[0]!.signer, keys[5]!.signer, added.signer].sort();
    const membership = write('membership.json', {
      mode: 'release-decided',
      targetGovernanceSigners: target,
      conflicts: [sides.map(({ cid }) => cid)],
    });
    const withdrawalRequest = join(dir, 'withdrawal-request.json');
    const membershipRequest = join(dir, 'membership-request.json');
    const refused = await run(
      '--membership',
      membership,
      '--withdrawal-request-out',
      withdrawalRequest,
      '--membership-request-out',
      membershipRequest,
    );
    expect(refused.error).toMatchObject({
      code: 'membership-invalid',
      exitCode: 5,
      message: 'a release-decided membership has no membership request',
    });
    expect(existsSync(withdrawalRequest)).toBe(false);
    expect(existsSync(membershipRequest)).toBe(false);

    const planned = await run(
      '--membership',
      membership,
      '--withdrawal-request-out',
      withdrawalRequest,
    );
    expect(planned.error).toBeNull();
    const { context } = JSON.parse(readFileSync(withdrawalRequest, 'utf8')) as {
      context: Parameters<typeof rebirthWithdrawalDigest>[0];
    };
    const withdrawal = await sign('withdrawal', [keys[1]!], (signer) =>
      rebirthWithdrawalDigest(context, signer),
    );
    const descriptor = join(dir, 'proof.json');
    const built = await run(
      '--membership',
      membership,
      ...withdrawal,
      '--output',
      output,
      '--descriptor-out',
      descriptor,
    );
    expect(built.error).toBeNull();
    const proof = JSON.parse(readFileSync(descriptor, 'utf8')) as InitialCheckpointProof;
    expect(proof.targetGovernanceSigners).toEqual(target);
    expect(proof.membership).toMatchObject({
      mode: 'release-decided',
      exclusions: [{ accused: signersOf(keys.slice(2, 5)) }],
      withdrawals: [{ signer: keys[1]!.signer }],
    });
  });

  it('名單變更不合規則：以 membership-invalid 結束並附上原因，不寫待簽檔', async () => {
    const { keys } = chain;
    const { dir, run, write, output } = await prepare();
    const membership = write('membership.json', {
      mode: 'rule-based',
      additions: [keys[0]!.signer],
    });
    const request = join(dir, 'request.json');
    const planned = await run('--membership', membership, '--membership-request-out', request);
    expect(planned.error).toMatchObject({ code: 'membership-invalid', exitCode: 5 });
    expect((planned.error as Error).message).toContain('(target-membership-mismatch)');
    expect(existsSync(request)).toBe(false);
    const built = await run('--membership', membership, '--output', output);
    expect(built.error).toMatchObject({ code: 'membership-invalid', exitCode: 5 });
    expect((built.error as Error).message).toContain('(target-membership-mismatch)');
  });

  it('沒有 --membership 而檢查點庫有衝突紀錄：照常產生沿用名單的證明，並提示衝突', async () => {
    const { run, output } = await prepare();
    const result = await run('--output', output);
    expect(result.error).toBeNull();
    expect(result.stdout).toContain('Membership: carried');
    expect(result.stderr).toEqual([
      expect.stringContaining('the checkpoint store records conflicting checkpoints'),
    ]);
    const quiet = await prepare([], false);
    expect(await quiet.run('--output', quiet.output)).toMatchObject({ error: null, stderr: [] });
  });

  it.each<[string, unknown]>([
    ['不是 JSON', '{'],
    ['是陣列', []],
    ['是 null', null],
    ['mode 不認得', { mode: 'carried', targetGovernanceSigners: [] }],
    ['缺名單', { mode: 'rule-based' }],
    ['名單含非字串', { mode: 'rule-based', additions: [1] }],
    ['名單屬於另一種模式', { mode: 'release-decided', additions: [] }],
    ['多出的鍵', { mode: 'rule-based', additions: [], note: '' }],
    ['conflicts 不是陣列', { mode: 'rule-based', additions: [], conflicts: 'x' }],
    ['conflicts 的項目不是字串陣列', { mode: 'rule-based', additions: [], conflicts: [[1]] }],
    [
      '超過大小上限',
      ' '.repeat(REBIRTH_INPUT_FILE_MAX_BYTES) + '{"mode":"rule-based","additions":[]}',
    ],
  ])('決定檔%s：以 membership-file-invalid 結束（結束碼 2）', async (_title, value) => {
    const { run, write, output } = await prepare([], false);
    const result = await run('--membership', write('membership.json', value), '--output', output);
    expect(result.error).toMatchObject({ code: 'membership-file-invalid', exitCode: 2 });
    expect(existsSync(output)).toBe(false);
  });

  it('簽章檔讀不到、形狀不合格，或用途不屬於這種決定：以 signature-file-invalid 結束（結束碼 2）', async () => {
    const { keys } = chain;
    const { dir, run, write, sign, output } = await prepare([], false);
    const ruleBased = write('rule.json', { mode: 'rule-based', additions: [] });
    const decided = write('decided.json', {
      mode: 'release-decided',
      targetGovernanceSigners: [keys[0]!.signer],
    });
    const digest = new Uint8Array(32);
    const cases: [string, string[]][] = [
      [ruleBased, ['--signature', join(dir, 'absent.json')]],
      [ruleBased, ['--signature', write('shape.json', { version: 1 })]],
      [ruleBased, await sign('announcement-target', [keys[0]!], () => digest)],
      [decided, await sign('endorsement', [keys[0]!], () => digest)],
    ];
    for (const [membership, signature] of cases)
      expect(
        (await run('--membership', membership, ...signature, '--output', output)).error,
      ).toMatchObject({ code: 'signature-file-invalid', exitCode: 2 });
  });

  it.each([
    [['--output', 'o', '--signature', 's']],
    [['--membership', 'm']],
    [['--withdrawal-request-out', 'w']],
    [['--membership', 'm', '--output', 'o', '--withdrawal-request-out', 'w']],
    [['--membership', 'm', '--withdrawal-request-out', 'w', '--descriptor-out', 'd']],
    [['--membership', 'm', '--withdrawal-request-out', 'w', '--membership-request-out', 'w']],
  ])('參數組合 %j 以 usage 結束', async (args) => {
    const error = await runInitialCheckpointProofBundleCli(
      ['--source-data-dir', 'd', '--cut', 'c', '--minimum-timestamp', '1', ...args],
      { stdout: () => undefined, env: {} },
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ code: 'usage', exitCode: 2 });
  });
});
