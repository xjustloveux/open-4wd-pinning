import { ClassicLevel } from 'classic-level';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, link } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cidOfBytes,
  createInitialCheckpointProofBundle,
  parseInitialCheckpointProofBundle,
  serializeInitialCheckpointProofBundle,
  type InitialCheckpointProof,
} from '../core';
import { chainIdFromLedgerAddress } from '../core';
import { InitialCheckpointBundleFileError } from '../node';
import {
  classifyProofBlocks,
  writePinningDataDir,
} from '../node/initial-checkpoint-proof-source.test-support';
import {
  BUNDLE_OUTPUT_TOO_LARGE,
  InitialCheckpointProofCliError,
  REBIRTH_PROOF_EXIT,
  exitCodeOf,
  runInitialCheckpointProofBundleCli,
  type InitialCheckpointProofBundleCliIo,
} from './initial-checkpoint-proof-bundle';
import { createTestScratchDir } from './test-scratch.test-support';
import {
  entryBlock,
  makeInitialCheckpointProofBundleFixture as fixture,
  makeInitialCheckpointProofFixture as proofFixture,
  type InitialCheckpointProofBundleFixtureOptions,
} from './initial-checkpoint-proof-bundle.test-support';

describe('initial checkpoint proof bundle', () => {
  it('records exactly the blocks used by full offline proof verification', async () => {
    const { proof, blocks } = await fixture();
    const bundle = await createInitialCheckpointProofBundle(proof, {
      get: (cid) => Promise.resolve(blocks.get(cid) ?? null),
    });
    const parsed = await parseInitialCheckpointProofBundle(
      JSON.parse(serializeInitialCheckpointProofBundle(bundle)),
    );

    expect(parsed.proof).toEqual(proof);
    expect([...parsed.blocks.keys()].sort()).toEqual([...blocks.keys()].sort());
  });

  it('rejects missing, altered, duplicate, and unreferenced packaged blocks', async () => {
    const { proof, blocks } = await fixture();
    const bundle = await createInitialCheckpointProofBundle(proof, {
      get: (cid) => Promise.resolve(blocks.get(cid) ?? null),
    });
    const missing = { ...bundle, blocks: bundle.blocks.slice(1) };
    await expect(parseInitialCheckpointProofBundle(missing)).rejects.toThrow(/missing/u);

    const altered = {
      ...bundle,
      blocks: bundle.blocks.map((block, index) =>
        index === 0 ? { ...block, bytesBase64: Buffer.from('altered').toString('base64') } : block,
      ),
    };
    await expect(parseInitialCheckpointProofBundle(altered)).rejects.toThrow(/CID/u);

    const duplicate = { ...bundle, blocks: [...bundle.blocks, bundle.blocks[0]!] };
    await expect(parseInitialCheckpointProofBundle(duplicate)).rejects.toThrow(/duplicate/u);

    const extra = entryBlock('not-referenced');
    const unreferenced = {
      ...bundle,
      blocks: [
        ...bundle.blocks,
        { cid: extra.cid, bytesBase64: Buffer.from(extra.bytes).toString('base64') },
      ],
    };
    await expect(parseInitialCheckpointProofBundle(unreferenced)).rejects.toThrow(/unreferenced/u);
  });
});

describe('ledger:rebirth-proof 命令列', () => {
  const scratchDirs: string[] = [];
  afterEach(() => {
    while (scratchDirs.length > 0)
      rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  });
  const scratch = (): string => {
    const dir = createTestScratchDir('o4wd-rebirth-proof');
    scratchDirs.push(dir);
    return dir;
  };

  /** 執行命令列並收集輸出。 */
  async function run(
    argv: readonly string[],
    read?: Parameters<typeof runInitialCheckpointProofBundleCli>[1]['read'],
  ): Promise<string[]> {
    const lines: string[] = [];
    await runInitialCheckpointProofBundleCli(argv, {
      stdout: (line) => lines.push(line),
      ...(read === undefined ? {} : { read }),
    });
    return lines;
  }

  it('由描述與區塊目錄產生 bundle，--verify 印出同一個 commitment 與區塊數；輸出檔已存在時不覆寫', async () => {
    const { proof, blocks } = await fixture();
    const dir = scratch();
    const blocksDir = join(dir, 'blocks');
    mkdirSync(blocksDir);
    for (const [cid, bytes] of blocks) writeFileSync(join(blocksDir, `${cid}.block`), bytes);
    const proofPath = join(dir, 'proof.json');
    writeFileSync(proofPath, JSON.stringify(proof), 'utf8');
    const output = join(dir, 'bundle.json');

    const args = ['--proof', proofPath, '--blocks-dir', blocksDir, '--output', output];
    // 開頭的 `--`（pnpm 原樣傳入的分隔符）略過。
    expect(await run(['--', ...args])).toEqual([
      `Initial checkpoint proof bundle created and verified: ${proof.commitment} (${blocks.size} blocks)`,
    ]);
    expect(await run(['--verify', output])).toEqual([
      `Initial checkpoint proof bundle verified: ${proof.commitment} (${blocks.size} blocks)`,
    ]);
    expect(await run(['--', '--verify', output])).toEqual([
      `Initial checkpoint proof bundle verified: ${proof.commitment} (${blocks.size} blocks)`,
    ]);
    // 產出的檔案就是 vendored 模組輸出的文字。
    const parsed = await parseInitialCheckpointProofBundle(
      JSON.parse(readFileSync(output, 'utf8')),
    );
    expect(parsed.proof).toEqual(proof);

    const before = readFileSync(output, 'utf8');
    await expect(run(args)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(output, 'utf8')).toBe(before);
  });

  it('產生的 bundle 寫成文字時超過字串長度上限：以固定訊息結束，不寫出輸出檔；其他失敗原樣交出', async () => {
    const { proof, blocks } = await fixture();
    const dir = scratch();
    const blocksDir = join(dir, 'blocks');
    mkdirSync(blocksDir);
    for (const [cid, bytes] of blocks) writeFileSync(join(blocksDir, `${cid}.block`), bytes);
    const proofPath = join(dir, 'proof.json');
    writeFileSync(proofPath, JSON.stringify(proof), 'utf8');
    const output = join(dir, 'bundle.json');
    const args = ['--proof', proofPath, '--blocks-dir', blocksDir, '--output', output];
    const lines: string[] = [];
    const runWith = (failure: Error): Promise<void> =>
      runInitialCheckpointProofBundleCli(args, {
        stdout: (line) => lines.push(line),
        serialize: () => {
          throw failure;
        },
      });

    const tooLong = await runWith(new RangeError('Invalid string length')).then(
      () => null,
      (error: unknown) => error,
    );
    expect(tooLong).toBeInstanceOf(Error);
    expect(tooLong).not.toBeInstanceOf(RangeError);
    expect((tooLong as Error).message).toBe(BUNDLE_OUTPUT_TOO_LARGE);
    expect(BUNDLE_OUTPUT_TOO_LARGE).toBe(
      'initial checkpoint proof bundle output exceeds the maximum string length of this runtime',
    );
    expect(existsSync(output)).toBe(false);

    const other = new Error('serializer failed');
    await expect(runWith(other)).rejects.toBe(other);
    expect(existsSync(output)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('--verify 的檔案位元組數超過上限時不讀檔，以固定訊息結束；等於上限時照常驗證', async () => {
    const { bundle, proof } = await fixture();
    const text = serializeInitialCheckpointProofBundle(bundle);
    const path = join(scratch(), 'bundle.json');
    writeFileSync(path, text, 'utf8');
    const size = Buffer.byteLength(text, 'utf8');
    let reads = 0;
    const readTextFile = async (): Promise<string> => {
      reads += 1;
      return text;
    };

    const failure = await run(['--verify', path], { maxFileBytes: size - 1, readTextFile }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(InitialCheckpointBundleFileError);
    expect((failure as Error).message).toBe(
      'initial checkpoint proof bundle file exceeds the maximum string length of this runtime',
    );
    expect(reads).toBe(0);

    expect(await run(['--verify', path], { maxFileBytes: size, readTextFile })).toEqual([
      `Initial checkpoint proof bundle verified: ${proof.commitment} (${bundle.blocks.length} blocks)`,
    ]);
    expect(reads).toBe(1);
  });

  it('--verify 的檔案不存在時回報讀不到與系統代碼', async () => {
    await expect(run(['--verify', join(scratch(), 'absent.json')])).rejects.toMatchObject({
      reason: 'file-unreadable',
      systemCode: 'ENOENT',
    });
  });

  it.each([
    [[]],
    [['--']],
    [['--', '--', '--verify', 'b.json']],
    [['--verify']],
    [['--proof', 'p.json', '--blocks-dir', 'blocks']],
    [['--proof', 'p.json', '--proof', 'q.json', '--blocks-dir', 'b', '--output', 'o']],
    [['--unknown', 'x', '--blocks-dir', 'b', '--output', 'o']],
  ])('參數 %j 不合法時印出用法，不寫任何檔案', async (argv) => {
    const dir = scratch();
    await expect(run(argv)).rejects.toMatchObject({
      code: 'usage',
      exitCode: 2,
      message:
        '--verify <bundle> OR --proof <json> --blocks-dir <dir> --output <bundle> OR --source-data-dir <dir> --cut <CID> --minimum-timestamp <ms> --output <bundle> [--descriptor-out <json>] [--extra-source <dir>]... [--membership <json>] [--signature <json>]... OR --source-data-dir <dir> --cut <CID> --minimum-timestamp <ms> --membership <json> [--withdrawal-request-out <json>] [--membership-request-out <json>] [--extra-source <dir>]... [--signature <json>]...',
    });
    expect(existsSync(join(dir, 'o'))).toBe(false);
  });
});

describe('ledger:rebirth-proof 由資料目錄產生', () => {
  const scratchDirs: string[] = [];
  afterEach(() => {
    while (scratchDirs.length > 0)
      rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  });

  /**
   * 來源帳本位址由信任根算出的單代 fixture（不先驗證，切點狀態可改成驗不過的內容），寫成 pinning
   * 資料目錄，並附上來源鏈的設定。
   */
  async function prepare(
    options: InitialCheckpointProofBundleFixtureOptions & {
      readonly omitColdAndHeads?: boolean;
    } = {},
  ) {
    const dir = createTestScratchDir('o4wd-rebirth-proof-data');
    scratchDirs.push(dir);
    const { omitColdAndHeads = false, ...fixtureOptions } = options;
    const fixtureValue = await proofFixture(fixtureOptions);
    const signers = fixtureValue.proof.sourceGenesisSigners;
    const classified = classifyProofBlocks(fixtureValue.proof, fixtureValue.blocks);
    const chainId = chainIdFromLedgerAddress(fixtureValue.proof.sourceLedgerAddress);
    const dataDir = join(dir, 'data-copy');
    await writePinningDataDir(dataDir, chainId, {
      bodies: new Map([classified.body]),
      certificates: new Map([[classified.body[0], classified.certificate]]),
      ledgerBlocks: classified.content,
      ...(omitColdAndHeads ? {} : { entryBlocks: classified.heads }),
    });
    const { sourceNetworkLabel, sourceChainGeneration, sourceRebirthCommitment } =
      fixtureValue.proof;
    const env: NodeJS.ProcessEnv = {
      CONFIG_PATH: join(dir, 'no-config.yaml'),
      DATA_DIR: join(dir, 'service-data'),
      LEDGER_DB_ADDRESS: fixtureValue.proof.sourceLedgerAddress,
      GOVERNANCE_SIGNERS: signers.join(','),
      LEDGER_NETWORK_LABEL: sourceNetworkLabel,
      LEDGER_CHAIN_GENERATION: String(sourceChainGeneration),
      ...(sourceRebirthCommitment === null
        ? {}
        : {
            LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: sourceRebirthCommitment,
            LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: join(dir, 'source-bundle.json'),
          }),
      ...(sourceChainGeneration === 1 ? { GENESIS_TIMESTAMP: '1785168000000' } : {}),
    };
    return { dir, dataDir, env, chainId, classified, signers, fixture: fixtureValue };
  }

  /** 由資料目錄產生的必填參數；其餘參數接在後面。 */
  const dataDirArgs = (
    sourceDataDir: string,
    source: { readonly proof: InitialCheckpointProof },
    output: string,
    ...rest: string[]
  ): string[] => [
    '--source-data-dir',
    sourceDataDir,
    '--cut',
    source.proof.checkpointCid,
    '--minimum-timestamp',
    String(source.proof.sourceMinimumCheckpointTimestamp),
    '--output',
    output,
    ...rest,
  ];

  /** 目錄內本次留下的暫存檔（`.<檔名>.<UUID>.tmp`）。 */
  const temporaryFilesIn = (directory: string): string[] =>
    readdirSync(directory).filter((name) => name.endsWith('.tmp'));

  async function run(
    argv: readonly string[],
    env: NodeJS.ProcessEnv,
    overrides: Partial<InitialCheckpointProofBundleCliIo> = {},
  ): Promise<{ stdout: string[]; stderr: string[]; error: unknown }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const error = await runInitialCheckpointProofBundleCli(argv, {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      env,
      ...overrides,
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    return { stdout, stderr, error };
  }

  it('寫出 bundle 與描述 JSON，描述與 fixture 逐欄相同、--verify 通過；再跑一次時輸出檔已存在，以 output-exists 結束且不覆寫', async () => {
    const { dir, dataDir, env, fixture: source } = await prepare();
    const output = join(dir, 'bundle.json');
    const descriptor = join(dir, 'proof.json');
    const args = [
      '--source-data-dir',
      dataDir,
      '--cut',
      source.proof.checkpointCid,
      '--minimum-timestamp',
      String(source.proof.sourceMinimumCheckpointTimestamp),
      '--output',
      output,
      '--descriptor-out',
      descriptor,
    ];
    const first = await run(args, env);
    expect(first.error).toBeNull();
    expect(first.stdout).toEqual([
      `Source ledger: ${source.proof.sourceLedgerAddress} (chain generation 1, 1 genesis signers)`,
      `Checkpoint chain: 1 hops, cut ${source.proof.checkpointCid} at ${source.proof.sourceCheckpointTimestamp}`,
      'Membership: carried',
      `Target governance signers: ${source.proof.targetGovernanceSigners.join(',')} (chain generation 2)`,
      `Initial checkpoint proof bundle created and verified: ${source.proof.commitment} (${source.blocks.size} blocks)`,
      `Descriptor: ${descriptor}`,
    ]);
    expect(JSON.parse(readFileSync(descriptor, 'utf8'))).toEqual(source.proof);
    // 放好之後暫存檔都已刪除。
    expect(temporaryFilesIn(dir)).toEqual([]);
    const verified = await run(['--verify', output], env);
    expect(verified.stdout).toEqual([
      `Initial checkpoint proof bundle verified: ${source.proof.commitment} (${source.blocks.size} blocks)`,
    ]);

    const bundleBefore = readFileSync(output, 'utf8');
    const again = await run(args, env);
    expect(again.error).toMatchObject({ code: 'output-exists', exitCode: 8 });
    expect(readFileSync(output, 'utf8')).toBe(bundleBefore);
  });

  it('來源是世代 2 的帳本：以設定的 commitment 算出來源位址，產生目標世代 3 的描述', async () => {
    const { dir, dataDir, env, fixture: source } = await prepare({ sourceChainGeneration: 2 });
    const output = join(dir, 'bundle.json');
    const descriptor = join(dir, 'proof.json');
    const result = await run(
      dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
      env,
    );
    expect(result.error).toBeNull();
    expect(result.stdout[0]).toBe(
      `Source ledger: ${source.proof.sourceLedgerAddress} (chain generation 2, 1 genesis signers)`,
    );
    expect(JSON.parse(readFileSync(descriptor, 'utf8'))).toEqual(source.proof);
    expect(source.proof.targetChainGeneration).toBe(3);

    const other = await run(dataDirArgs(dataDir, source, join(dir, 'other.json')), {
      ...env,
      LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: 'ef'.repeat(32),
    });
    expect(other.error).toMatchObject({ exitCode: 3 });
  });

  it('缺塊時逐行印出缺的 kind 與 CID，以 blocks-missing 結束，不寫出輸出檔', async () => {
    const {
      dir,
      dataDir,
      env,
      classified,
      fixture: source,
    } = await prepare({
      omitColdAndHeads: true,
    });
    const output = join(dir, 'bundle.json');
    const result = await run(
      [
        '--source-data-dir',
        dataDir,
        '--cut',
        source.proof.checkpointCid,
        '--minimum-timestamp',
        '0',
        '--output',
        output,
      ],
      env,
    );
    expect(result.error).toMatchObject({ code: 'blocks-missing', exitCode: 6 });
    expect(result.stderr).toEqual(
      [...classified.heads.keys()].map((cid) => `missing log-head ${cid}`),
    );
    expect(existsSync(output)).toBe(false);
  });

  it.each([
    ['來源鏈設定不合法', 'config-invalid', 3],
    ['來源資料目錄不存在', 'source-missing', 4],
    ['檢查點庫的鎖被持有', 'source-locked', 4],
    ['最小時間晚於切點', 'minimum-after-cut', 5],
    ['切點 CID 不合格', 'invalid-input', 5],
    ['來源資料目錄就是設定的服務資料目錄', 'source-is-service-data-dir', 2],
  ])('%s：以 %s 結束（結束碼 %i），不寫出輸出檔', async (title, code, exitCode) => {
    const { dir, dataDir, env, chainId, fixture: source } = await prepare();
    const output = join(dir, 'bundle.json');
    let sourceDataDir = dataDir;
    let cut: string = source.proof.checkpointCid;
    let minimum = String(source.proof.sourceMinimumCheckpointTimestamp);
    let runEnv = env;
    let holder: ClassicLevel | null = null;
    if (title === '來源鏈設定不合法') runEnv = { ...env, GOVERNANCE_SIGNERS: undefined };
    if (title === '來源資料目錄不存在') sourceDataDir = join(dir, 'absent');
    if (title === '最小時間晚於切點') minimum = String(source.proof.sourceCheckpointTimestamp + 1);
    if (title === '切點 CID 不合格') cut = 'not-a-cid';
    if (title === '來源資料目錄就是設定的服務資料目錄') runEnv = { ...env, DATA_DIR: dataDir };
    if (title === '檢查點庫的鎖被持有') {
      holder = new ClassicLevel(join(dataDir, 'checkpoints', chainId));
      await holder.open();
    }
    try {
      const result = await run(
        [
          '--source-data-dir',
          sourceDataDir,
          '--cut',
          cut,
          '--minimum-timestamp',
          minimum,
          '--output',
          output,
        ],
        runEnv,
      );
      expect(result.error).toBeInstanceOf(InitialCheckpointProofCliError);
      expect(result.error).toMatchObject({ code, exitCode });
      expect(exitCodeOf(result.error)).toBe(exitCode);
      expect(existsSync(output)).toBe(false);
    } finally {
      await holder?.close();
    }
  });

  it('結束碼表：成功 0；前兩種模式的其他失敗與非命令列錯誤為 1', () => {
    expect(REBIRTH_PROOF_EXIT).toEqual({
      success: 0,
      failed: 1,
      usage: 2,
      config: 3,
      source: 4,
      rejected: 5,
      blocksMissing: 6,
      verificationFailed: 7,
      outputExists: 8,
      signaturesMissing: 9,
    });
    expect(exitCodeOf(new Error('other'))).toBe(1);
  });

  it.each([
    [['--source-data-dir', 'd', '--cut', 'c', '--minimum-timestamp', '-1', '--output', 'o']],
    [
      [
        '--source-data-dir',
        'd',
        '--cut',
        'c',
        '--minimum-timestamp',
        '1',
        '--output',
        'o',
        '--descriptor-out',
        'o',
      ],
    ],
    [['--source-data-dir', 'd', '--cut', 'c', '--output', 'o']],
    [
      [
        '--source-data-dir',
        'd',
        '--source-data-dir',
        'e',
        '--cut',
        'c',
        '--minimum-timestamp',
        '1',
        '--output',
        'o',
      ],
    ],
    [
      [
        '--source-data-dir',
        'd',
        '--cut',
        'c',
        '--minimum-timestamp',
        '1',
        '--output',
        'o',
        '--extra-source',
      ],
    ],
  ])('由資料目錄產生的參數 %j 不合法時以 usage 結束', async (argv) => {
    const result = await run(argv, {});
    expect(result.error).toMatchObject({ code: 'usage', exitCode: 2 });
  });

  it('區塊目錄作為額外來源時補上缺的 log head', async () => {
    const {
      dir,
      dataDir,
      env,
      classified,
      fixture: source,
    } = await prepare({
      omitColdAndHeads: true,
    });
    const blocksDir = join(dir, 'blocks');
    mkdirSync(blocksDir);
    for (const [cid, bytes] of classified.heads)
      writeFileSync(join(blocksDir, `${cid}.block`), bytes);
    const output = join(dir, 'bundle.json');
    const result = await run(
      [
        '--source-data-dir',
        dataDir,
        '--cut',
        source.proof.checkpointCid,
        '--minimum-timestamp',
        String(source.proof.sourceMinimumCheckpointTimestamp),
        '--output',
        output,
        '--extra-source',
        blocksDir,
      ],
      env,
    );
    expect(result.error).toBeNull();
    expect(result.stdout).toContain(
      `Initial checkpoint proof bundle created and verified: ${source.proof.commitment} (${source.blocks.size} blocks)`,
    );
  });

  it('參數開頭帶 `--` 時照常產生，`-- --verify` 也照常驗證', async () => {
    const { dir, dataDir, env, fixture: source } = await prepare();
    const output = join(dir, 'bundle.json');
    const created = await run(['--', ...dataDirArgs(dataDir, source, output)], env);
    expect(created.error).toBeNull();
    expect(created.stdout).toContain(
      `Initial checkpoint proof bundle created and verified: ${source.proof.commitment} (${source.blocks.size} blocks)`,
    );
    const verified = await run(['--', '--verify', output], env);
    expect(verified.error).toBeNull();
    expect(verified.stdout).toEqual([
      `Initial checkpoint proof bundle verified: ${source.proof.commitment} (${source.blocks.size} blocks)`,
    ]);
  });

  it('設定的創世簽署者有多位、亂序且重複時，去除重複並排序後產生；描述的創世簽署者為升冪', async () => {
    const {
      dir,
      dataDir,
      env,
      signers,
      fixture: source,
    } = await prepare({
      sourceSignerCount: 3,
    });
    expect(signers).toHaveLength(3);
    const output = join(dir, 'bundle.json');
    const descriptor = join(dir, 'proof.json');
    const shuffled = [signers[2]!, signers[0]!, signers[1]!, signers[0]!].join(',');
    const result = await run(dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor), {
      ...env,
      GOVERNANCE_SIGNERS: shuffled,
    });
    expect(result.error).toBeNull();
    expect(result.stdout[0]).toBe(
      `Source ledger: ${source.proof.sourceLedgerAddress} (chain generation 1, 3 genesis signers)`,
    );
    const written = JSON.parse(readFileSync(descriptor, 'utf8')) as InitialCheckpointProof;
    expect(written.sourceGenesisSigners).toEqual([...signers].sort());
    expect(written).toEqual(source.proof);
  });

  it('收齊之後全驗不過：以 verification-failed 結束（結束碼 7），不寫出輸出檔', async () => {
    // 切點狀態記載的上一代與本體的 previous 不符：推算收得齊區塊，全驗時才失敗。
    const lineage = cidOfBytes(new TextEncoder().encode('unrelated checkpoint'));
    const {
      dir,
      dataDir,
      env,
      fixture: source,
    } = await prepare({
      state: (base) => ({ ...base, fromCheckpoint: lineage }),
    });
    const output = join(dir, 'bundle.json');
    const descriptor = join(dir, 'proof.json');
    const result = await run(
      dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
      env,
    );
    expect(result.error).toBeInstanceOf(InitialCheckpointProofCliError);
    expect(result.error).toMatchObject({ code: 'verification-failed', exitCode: 7 });
    expect(exitCodeOf(result.error)).toBe(REBIRTH_PROOF_EXIT.verificationFailed);
    expect(existsSync(output)).toBe(false);
    expect(existsSync(descriptor)).toBe(false);
    expect(temporaryFilesIn(dir)).toEqual([]);
  });

  describe('來源資料目錄與設定的 DATA_DIR 指向同一個目錄時拒絕', () => {
    /** 以 DATA_DIR 與 --source-data-dir 執行，預期 source-is-service-data-dir 且不寫出輸出檔。 */
    async function expectRejected(
      prepared: Awaited<ReturnType<typeof prepare>>,
      serviceDataDir: string,
      sourceDataDir: string,
    ): Promise<void> {
      const output = join(prepared.dir, 'bundle.json');
      const result = await run(dataDirArgs(sourceDataDir, prepared.fixture, output), {
        ...prepared.env,
        DATA_DIR: serviceDataDir,
      });
      expect(result.error).toMatchObject({ code: 'source-is-service-data-dir', exitCode: 2 });
      expect(existsSync(output)).toBe(false);
    }

    it('尾端加分隔符、相對路徑', async () => {
      const prepared = await prepare();
      await expectRejected(prepared, prepared.dataDir, `${prepared.dataDir}/`);
      await expectRejected(prepared, `${prepared.dataDir}/`, prepared.dataDir);
      await expectRejected(prepared, prepared.dataDir, relative(process.cwd(), prepared.dataDir));
    });

    it('經目錄連結指向同一目錄（來源一側、DATA_DIR 一側）', async () => {
      const prepared = await prepare();
      const linked = join(prepared.dir, 'linked-data');
      // Windows 以 junction 建立（不需要額外權限）；其他平台的 type 參數不起作用，建立的是符號連結。
      symlinkSync(prepared.dataDir, linked, 'junction');
      await expectRejected(prepared, prepared.dataDir, linked);
      await expectRejected(prepared, linked, prepared.dataDir);
    });

    it('大小寫不同（只在大小寫不敏感的檔案系統上執行）', async (context) => {
      const prepared = await prepare();
      const name = basename(prepared.dataDir);
      const swapped = join(dirname(prepared.dataDir), name.toUpperCase());
      // 換了大小寫的路徑也存在，代表檔案系統不分大小寫。
      if (swapped === prepared.dataDir || !existsSync(swapped)) {
        context.skip();
        return;
      }
      await expectRejected(prepared, prepared.dataDir, swapped);
      await expectRejected(prepared, swapped, prepared.dataDir);
    });

    it('不同目錄照常執行；設定的 DATA_DIR 不存在時也照常執行', async () => {
      const prepared = await prepare();
      const serviceDataDir = join(prepared.dir, 'service-data');
      mkdirSync(serviceDataDir);
      for (const dataDir of [serviceDataDir, join(prepared.dir, 'absent-service-data')]) {
        const output = join(prepared.dir, `${basename(dataDir)}.bundle.json`);
        const result = await run(dataDirArgs(prepared.dataDir, prepared.fixture, output), {
          ...prepared.env,
          DATA_DIR: dataDir,
        });
        expect(result.error).toBeNull();
        expect(existsSync(output)).toBe(true);
      }
    });

    it('--source-data-dir 的上層是檔案時比較 resolve 的結果，再以 source-missing 結束', async () => {
      const prepared = await prepare();
      const file = join(prepared.dir, 'plain-file');
      writeFileSync(file, 'not a directory', 'utf8');
      const output = join(prepared.dir, 'bundle.json');
      const result = await run(
        dataDirArgs(join(file, 'data'), prepared.fixture, output),
        prepared.env,
      );
      expect(result.error).toMatchObject({ code: 'source-missing', exitCode: 4 });
      expect(existsSync(output)).toBe(false);
    });

    /** 解析 DATA_DIR（與它底下的路徑）時丟出指定系統代碼的 realpath；其餘路徑照常解析。 */
    const realpathDenying =
      (denied: string, code: string) =>
      (path: string): string => {
        if (path === denied || path.startsWith(`${denied}${sep}`))
          throw Object.assign(new Error(`${code}: realpath '${path}'`), { code });
        return realpathSync.native(path);
      };

    // ENOTDIR 在 Windows 上通常回報成 ENOENT，所以也以替換的 realpath 確認。
    it.each(['ENOTDIR', 'EPERM', 'EACCES'])(
      'realpath 解析設定的 DATA_DIR 時遇到 %s：比較 resolve 的結果，不同目錄照常執行，同一路徑仍拒絕',
      async (code) => {
        const prepared = await prepare();
        const serviceDataDir = join(prepared.dir, 'service-data');
        mkdirSync(serviceDataDir);
        const output = join(prepared.dir, 'bundle.json');
        const allowed = await run(
          dataDirArgs(prepared.dataDir, prepared.fixture, output),
          { ...prepared.env, DATA_DIR: serviceDataDir },
          { realpath: realpathDenying(serviceDataDir, code) },
        );
        expect(allowed.error).toBeNull();
        expect(existsSync(output)).toBe(true);

        const rejected = await run(
          dataDirArgs(prepared.dataDir, prepared.fixture, join(prepared.dir, 'other.json')),
          { ...prepared.env, DATA_DIR: prepared.dataDir },
          { realpath: realpathDenying(prepared.dataDir, code) },
        );
        expect(rejected.error).toMatchObject({ code: 'source-is-service-data-dir', exitCode: 2 });
        expect(existsSync(join(prepared.dir, 'other.json'))).toBe(false);
      },
    );

    it('realpath 的其他錯誤原樣交出（結束碼 1），不寫出輸出檔', async () => {
      const prepared = await prepare();
      const serviceDataDir = join(prepared.dir, 'service-data');
      mkdirSync(serviceDataDir);
      const output = join(prepared.dir, 'bundle.json');
      const result = await run(
        dataDirArgs(prepared.dataDir, prepared.fixture, output),
        { ...prepared.env, DATA_DIR: serviceDataDir },
        { realpath: realpathDenying(serviceDataDir, 'EIO') },
      );
      expect(result.error).toMatchObject({ code: 'EIO' });
      expect(exitCodeOf(result.error)).toBe(1);
      expect(existsSync(output)).toBe(false);
    });
  });

  describe('--output 與 --descriptor-out 指向同一個檔案時以 usage 結束', () => {
    async function expectUsage(
      prepared: Awaited<ReturnType<typeof prepare>>,
      output: string,
      descriptor: string,
    ): Promise<void> {
      const result = await run(
        dataDirArgs(prepared.dataDir, prepared.fixture, output, '--descriptor-out', descriptor),
        prepared.env,
      );
      expect(result.error).toMatchObject({ code: 'usage', exitCode: 2 });
      expect(readdirSync(dirname(output)).filter((name) => /bundle/iu.test(name))).toEqual([]);
    }

    it('經目錄連結指向同一個檔案（檔案還不存在）', async () => {
      const prepared = await prepare();
      const outputs = join(prepared.dir, 'outputs');
      mkdirSync(outputs);
      const linked = join(prepared.dir, 'linked-outputs');
      symlinkSync(outputs, linked, 'junction');
      await expectUsage(prepared, join(outputs, 'bundle.json'), join(linked, 'bundle.json'));
      await expectUsage(prepared, join(linked, 'bundle.json'), join(outputs, 'bundle.json'));
    });

    it('上層目錄的實際路徑一邊帶尾端分隔符、一邊不帶時仍是同一個檔案', async () => {
      const prepared = await prepare();
      const outputs = join(prepared.dir, 'outputs');
      mkdirSync(outputs);
      const linked = join(prepared.dir, 'linked-outputs');
      symlinkSync(outputs, linked, 'junction');
      // 以替換的 realpath 讓 outputs 的實際路徑帶尾端分隔符（如同根目錄），經連結解析時則不帶。
      const trailing = (path: string): string =>
        path === outputs ? `${realpathSync.native(path)}${sep}` : realpathSync.native(path);
      const result = await run(
        dataDirArgs(
          prepared.dataDir,
          prepared.fixture,
          join(outputs, 'bundle.json'),
          '--descriptor-out',
          join(linked, 'bundle.json'),
        ),
        prepared.env,
        { realpath: trailing },
      );
      expect(result.error).toMatchObject({ code: 'usage', exitCode: 2 });
      expect(readdirSync(outputs)).toEqual([]);
    });

    it('經目錄連結指向同一個檔案（檔案已存在）：既有檔不變', async () => {
      const prepared = await prepare();
      const outputs = join(prepared.dir, 'outputs');
      mkdirSync(outputs);
      const linked = join(prepared.dir, 'linked-outputs');
      symlinkSync(outputs, linked, 'junction');
      writeFileSync(join(outputs, 'bundle.json'), 'kept', 'utf8');
      const result = await run(
        dataDirArgs(
          prepared.dataDir,
          prepared.fixture,
          join(outputs, 'bundle.json'),
          '--descriptor-out',
          join(linked, 'bundle.json'),
        ),
        prepared.env,
      );
      expect(result.error).toMatchObject({ code: 'usage', exitCode: 2 });
      expect(readdirSync(outputs)).toEqual(['bundle.json']);
      expect(readFileSync(join(outputs, 'bundle.json'), 'utf8')).toBe('kept');
    });

    it('兩個已存在的檔案路徑寫法不同、檔案本身的實際路徑相同：既有檔不變', async () => {
      const prepared = await prepare();
      const outputs = join(prepared.dir, 'outputs');
      mkdirSync(outputs);
      const output = join(outputs, 'bundle.json');
      const alias = join(outputs, 'alias.json');
      writeFileSync(output, 'kept', 'utf8');
      writeFileSync(alias, 'alias', 'utf8');
      // 以替換的 realpath 讓 alias.json 解析成 bundle.json 的實際路徑（如同檔案層的連結），上層目錄照常解析。
      const sameFile = (path: string): string =>
        realpathSync.native(path === resolve(alias) ? output : path);
      const result = await run(
        dataDirArgs(prepared.dataDir, prepared.fixture, output, '--descriptor-out', alias),
        prepared.env,
        { realpath: sameFile },
      );
      expect(result.error).toMatchObject({ code: 'usage', exitCode: 2 });
      expect(readdirSync(outputs).sort()).toEqual(['alias.json', 'bundle.json']);
      expect(readFileSync(output, 'utf8')).toBe('kept');
      expect(readFileSync(alias, 'utf8')).toBe('alias');
    });

    it('上層目錄的實際路徑是根目錄、一邊檔案已存在一邊不存在時仍是同一個檔案', async () => {
      const prepared = await prepare();
      const [outputs, other] = ['outputs', 'other'].map((name) => join(prepared.dir, name));
      for (const directory of [outputs!, other!]) mkdirSync(directory);
      const existing = join(outputs!, 'bundle.json');
      const absent = join(other!, 'bundle.json');
      writeFileSync(existing, 'kept', 'utf8');
      // 以替換的 realpath 讓 other 的實際路徑是根目錄、既有檔的實際路徑是根目錄下的 bundle.json。
      // 根目錄以平台分隔符表示（POSIX 上為 `/`），兩個平台都比較同一組字串。
      const rooted = (path: string): string => {
        if (path === resolve(existing)) return `${sep}bundle.json`;
        if (path === resolve(other!)) return sep;
        return realpathSync.native(path);
      };
      for (const [output, descriptor] of [
        [existing, absent],
        [absent, existing],
      ] as const) {
        const result = await run(
          dataDirArgs(prepared.dataDir, prepared.fixture, output, '--descriptor-out', descriptor),
          prepared.env,
          { realpath: rooted },
        );
        expect(result.error).toMatchObject({ code: 'usage', exitCode: 2 });
        expect(readdirSync(outputs!)).toEqual(['bundle.json']);
        expect(readFileSync(existing, 'utf8')).toBe('kept');
        expect(readdirSync(other!)).toEqual([]);
      }
    });

    it('不同目錄裡的同名檔案照常執行', async () => {
      const prepared = await prepare();
      const [first, second] = ['first', 'second'].map((name) => join(prepared.dir, name));
      for (const directory of [first!, second!]) mkdirSync(directory);
      const output = join(first!, 'bundle.json');
      const descriptor = join(second!, 'bundle.json');
      const result = await run(
        dataDirArgs(prepared.dataDir, prepared.fixture, output, '--descriptor-out', descriptor),
        prepared.env,
      );
      expect(result.error).toBeNull();
      expect(JSON.parse(readFileSync(descriptor, 'utf8'))).toEqual(prepared.fixture.proof);
      expect(existsSync(output)).toBe(true);
    });

    it('檔名只差大小寫：不以 usage 結束；檔案系統不分大小寫時放置時以 output-exists 結束並撤回 bundle，區分大小寫時兩個檔都寫出', async () => {
      const prepared = await prepare();
      const outputs = join(prepared.dir, 'outputs');
      mkdirSync(outputs);
      // 檔案系統分不分大小寫，以實際建一個檔、再用換過大小寫的名稱查詢來判斷。
      const probe = join(prepared.dir, 'case-probe');
      writeFileSync(probe, '', 'utf8');
      let caseInsensitive = true;
      try {
        lstatSync(join(prepared.dir, 'CASE-PROBE'));
      } catch {
        caseInsensitive = false;
      }
      rmSync(probe);
      const output = join(outputs, 'bundle.json');
      const descriptor = join(outputs, 'BUNDLE.json');
      const result = await run(
        dataDirArgs(prepared.dataDir, prepared.fixture, output, '--descriptor-out', descriptor),
        prepared.env,
      );
      if (caseInsensitive) {
        expect(result.error).toMatchObject({ code: 'output-exists', exitCode: 8 });
        expect(readdirSync(outputs)).toEqual([]);
      } else {
        expect(result.error).toBeNull();
        expect(readdirSync(outputs).sort()).toEqual(['BUNDLE.json', 'bundle.json']);
      }
    });

    it('不同檔案照常執行', async () => {
      const prepared = await prepare();
      const output = join(prepared.dir, 'bundle.json');
      const descriptor = join(prepared.dir, 'bundle.proof.json');
      const result = await run(
        dataDirArgs(prepared.dataDir, prepared.fixture, output, '--descriptor-out', descriptor),
        prepared.env,
      );
      expect(result.error).toBeNull();
      expect(existsSync(output) && existsSync(descriptor)).toBe(true);
    });
  });

  describe('失敗時不留下任何輸出檔', () => {
    it('描述 JSON 的上層目錄不存在：寫檔錯誤原樣交出（結束碼 1），bundle 不寫出', async () => {
      const { dir, dataDir, env, fixture: source } = await prepare();
      const output = join(dir, 'bundle.json');
      const descriptor = join(dir, 'absent-parent', 'proof.json');
      const result = await run(
        dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
        env,
      );
      expect(result.error).toMatchObject({ code: 'ENOENT' });
      expect(exitCodeOf(result.error)).toBe(1);
      expect(existsSync(output)).toBe(false);
      expect(temporaryFilesIn(dir)).toEqual([]);
      expect(result.stdout).toEqual([]);
    });

    it('realpath 解析輸出檔時遇到其他錯誤（EIO）：錯誤原樣交出（結束碼 1），兩個輸出檔都不寫出', async () => {
      const { dir, dataDir, env, fixture: source } = await prepare();
      const outputs = join(dir, 'outputs');
      mkdirSync(outputs);
      const output = join(outputs, 'bundle.json');
      const descriptor = join(outputs, 'proof.json');
      const failing = (path: string): string => {
        if (path === resolve(output))
          throw Object.assign(new Error(`EIO: realpath '${path}'`), { code: 'EIO' });
        return realpathSync.native(path);
      };
      const result = await run(
        dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
        env,
        { realpath: failing },
      );
      expect(result.error).toMatchObject({ code: 'EIO' });
      expect(result.error).not.toBeInstanceOf(InitialCheckpointProofCliError);
      expect(exitCodeOf(result.error)).toBe(1);
      expect(readdirSync(outputs)).toEqual([]);
      expect(result.stdout).toEqual([]);
    });

    it('描述 JSON 已存在：以 output-exists 結束（結束碼 8），bundle 不寫出，既有檔不變', async () => {
      const { dir, dataDir, env, fixture: source } = await prepare();
      const output = join(dir, 'bundle.json');
      const descriptor = join(dir, 'proof.json');
      writeFileSync(descriptor, 'kept', 'utf8');
      const result = await run(
        dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
        env,
      );
      expect(result.error).toMatchObject({ code: 'output-exists', exitCode: 8 });
      expect(existsSync(output)).toBe(false);
      expect(readFileSync(descriptor, 'utf8')).toBe('kept');
      expect(temporaryFilesIn(dir)).toEqual([]);
    });

    it('預查之後才出現的描述 JSON：放置時以 output-exists 結束，已放好的 bundle 撤回，既有檔不變', async () => {
      const { dir, dataDir, env, fixture: source } = await prepare();
      const output = join(dir, 'bundle.json');
      const descriptor = join(dir, 'proof.json');
      const stdout: string[] = [];
      const error = await runInitialCheckpointProofBundleCli(
        dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
        {
          stdout: (line) => stdout.push(line),
          env,
          // 寫成文字是推算之後、寫檔之前的最後一步：在這裡放進描述 JSON，模擬預查之後才出現的檔案。
          serialize: (bundle) => {
            writeFileSync(descriptor, 'appeared', 'utf8');
            return serializeInitialCheckpointProofBundle(bundle);
          },
        },
      ).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ code: 'output-exists', exitCode: 8 });
      expect(existsSync(output)).toBe(false);
      expect(readFileSync(descriptor, 'utf8')).toBe('appeared');
      expect(temporaryFilesIn(dir)).toEqual([]);
      expect(stdout).toEqual([]);
    });

    it('預查之後才出現的 bundle 檔：以 output-exists 結束，既有檔不變，描述 JSON 不寫出', async () => {
      const { dir, dataDir, env, fixture: source } = await prepare();
      const output = join(dir, 'bundle.json');
      const descriptor = join(dir, 'proof.json');
      const error = await runInitialCheckpointProofBundleCli(
        dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
        {
          stdout: () => undefined,
          env,
          serialize: (bundle) => {
            writeFileSync(output, 'appeared', 'utf8');
            return serializeInitialCheckpointProofBundle(bundle);
          },
        },
      ).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ code: 'output-exists', exitCode: 8 });
      expect(readFileSync(output, 'utf8')).toBe('appeared');
      expect(existsSync(descriptor)).toBe(false);
      expect(temporaryFilesIn(dir)).toEqual([]);
    });

    it('已放好的 bundle 在撤回前被換成另一個檔案：不刪除那個檔案，照常回報錯誤', async () => {
      const { dir, dataDir, env, fixture: source } = await prepare();
      const output = join(dir, 'bundle.json');
      const descriptor = join(dir, 'proof.json');
      // 第 1 次照常建立硬連結；第 2 次（描述 JSON）放置前把 bundle 換成另一個檔案，再回報目標已存在。
      // 原檔移到旁邊保留，新檔才不會沿用同一個 inode。
      let calls = 0;
      const result = await run(
        dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
        env,
        {
          link: async (existingPath, newPath) => {
            calls += 1;
            if (calls === 1) return link(existingPath, newPath);
            renameSync(output, join(dir, 'moved-bundle.json'));
            writeFileSync(output, 'replaced', 'utf8');
            throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
          },
        },
      );
      expect(calls).toBe(2);
      expect(result.error).toMatchObject({ code: 'output-exists', exitCode: 8 });
      expect(readFileSync(output, 'utf8')).toBe('replaced');
      expect(existsSync(descriptor)).toBe(false);
      expect(temporaryFilesIn(dir)).toEqual([]);
    });

    it('已放好的 bundle 在撤回前已被刪除：照常回報放置時的錯誤', async () => {
      const { dir, dataDir, env, fixture: source } = await prepare();
      const output = join(dir, 'bundle.json');
      const descriptor = join(dir, 'proof.json');
      // 第 1 次照常建立硬連結；第 2 次（描述 JSON）放置前刪掉 bundle，再回報目標已存在。
      let calls = 0;
      const result = await run(
        dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
        env,
        {
          link: async (existingPath, newPath) => {
            calls += 1;
            if (calls === 1) return link(existingPath, newPath);
            rmSync(output);
            throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
          },
        },
      );
      expect(calls).toBe(2);
      expect(result.error).toMatchObject({ code: 'output-exists', exitCode: 8 });
      expect(existsSync(output)).toBe(false);
      expect(existsSync(descriptor)).toBe(false);
      expect(temporaryFilesIn(dir)).toEqual([]);
    });
  });

  describe('不能建立硬連結時以不覆寫的複製放置', () => {
    const linkFailing =
      (code: string, before?: (newPath: string) => void) =>
      async (_existingPath: string, newPath: string): Promise<void> => {
        before?.(newPath);
        throw Object.assign(new Error(`${code}: link '${newPath}'`), { code });
      };

    it.each(['EPERM', 'EISDIR', 'ENOTSUP'])(
      'link 失敗（%s）：複製寫出兩個檔案，不留暫存檔',
      async (code) => {
        const { dir, dataDir, env, fixture: source } = await prepare();
        const output = join(dir, 'bundle.json');
        const descriptor = join(dir, 'proof.json');
        const result = await run(
          dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
          env,
          { link: linkFailing(code) },
        );
        expect(result.error).toBeNull();
        expect(JSON.parse(readFileSync(descriptor, 'utf8'))).toEqual(source.proof);
        const verified = await run(['--verify', output], env);
        expect(verified.stdout).toEqual([
          `Initial checkpoint proof bundle verified: ${source.proof.commitment} (${source.blocks.size} blocks)`,
        ]);
        expect(temporaryFilesIn(dir)).toEqual([]);
      },
    );

    it('放置時目標已存在：以 output-exists 結束，既有檔不變，描述 JSON 不寫出', async () => {
      const { dir, dataDir, env, fixture: source } = await prepare();
      const output = join(dir, 'bundle.json');
      const descriptor = join(dir, 'proof.json');
      // link 失敗前目標已在：複製時才遇到既有檔案。
      const result = await run(
        dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
        env,
        {
          link: linkFailing('EPERM', (newPath) => {
            if (newPath === output) writeFileSync(output, 'existing', 'utf8');
          }),
        },
      );
      expect(result.error).toMatchObject({ code: 'output-exists', exitCode: 8 });
      expect(readFileSync(output, 'utf8')).toBe('existing');
      expect(existsSync(descriptor)).toBe(false);
      expect(temporaryFilesIn(dir)).toEqual([]);
    });

    // Windows 上複製到目錄或指向不存在位置的 junction 時回報 EPERM，其他平台回報 EEXIST。
    it.each([
      ['目錄', (target: string) => mkdirSync(target)],
      [
        '指向不存在位置的連結',
        (target: string) => symlinkSync(join(dirname(target), 'absent-target'), target, 'junction'),
      ],
    ] as const)(
      '放置前描述 JSON 的位置出現%s：以 output-exists 結束，該項目不動，已複製的 bundle 撤回',
      async (_kind, occupy) => {
        const { dir, dataDir, env, fixture: source } = await prepare();
        const output = join(dir, 'bundle.json');
        const descriptor = join(dir, 'proof.json');
        const result = await run(
          dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
          env,
          {
            link: linkFailing('EPERM', (newPath) => {
              if (newPath === descriptor) occupy(descriptor);
            }),
          },
        );
        expect(result.error).toMatchObject({ code: 'output-exists', exitCode: 8 });
        expect(lstatSync(descriptor).isFile()).toBe(false);
        expect(existsSync(join(dir, 'absent-target'))).toBe(false);
        expect(existsSync(output)).toBe(false);
        expect(temporaryFilesIn(dir)).toEqual([]);
      },
    );

    it('複製描述 JSON 時遇到權限錯誤、目標位置沒有東西：錯誤原樣交出（結束碼 1），已複製的 bundle 撤回', async () => {
      const { dir, dataDir, env, fixture: source } = await prepare();
      const output = join(dir, 'bundle.json');
      const descriptor = join(dir, 'proof.json');
      const copied: string[] = [];
      const result = await run(
        dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
        env,
        {
          link: linkFailing('EPERM'),
          copyFile: async (from, to, mode) => {
            copied.push(to);
            if (to === descriptor)
              throw Object.assign(new Error(`EPERM: copyfile '${to}'`), { code: 'EPERM' });
            await copyFile(from, to, mode);
          },
        },
      );
      expect(copied).toEqual([output, descriptor]);
      expect(result.error).toMatchObject({ code: 'EPERM' });
      expect(result.error).not.toBeInstanceOf(InitialCheckpointProofCliError);
      expect(exitCodeOf(result.error)).toBe(1);
      expect(existsSync(output)).toBe(false);
      expect(existsSync(descriptor)).toBe(false);
      expect(temporaryFilesIn(dir)).toEqual([]);
      expect(result.stdout).toEqual([]);
    });

    it('預查之後才出現的描述 JSON：以 output-exists 結束，已複製的 bundle 撤回，既有檔不變', async () => {
      const { dir, dataDir, env, fixture: source } = await prepare();
      const output = join(dir, 'bundle.json');
      const descriptor = join(dir, 'proof.json');
      const result = await run(
        dataDirArgs(dataDir, source, output, '--descriptor-out', descriptor),
        env,
        {
          link: linkFailing('EPERM'),
          serialize: (bundle) => {
            writeFileSync(descriptor, 'appeared', 'utf8');
            return serializeInitialCheckpointProofBundle(bundle);
          },
        },
      );
      expect(result.error).toMatchObject({ code: 'output-exists', exitCode: 8 });
      expect(existsSync(output)).toBe(false);
      expect(readFileSync(descriptor, 'utf8')).toBe('appeared');
      expect(temporaryFilesIn(dir)).toEqual([]);
      expect(result.stdout).toEqual([]);
    });
  });
});
