/**
 * 重新同步指令對真實資料目錄的行為：一個節點以簽章鏈啟動後關閉，指令在缺少逐字確認時不動資料，
 * 確認後清空本機帳本資料；清空後的節點重新啟動時再次以簽章鏈啟動。
 */
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as dagCbor from '@ipld/dag-cbor';
import { ClassicLevel } from 'classic-level';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { afterEach, describe, expect, it } from 'vitest';
import {
  chainIdFromLedgerAddress,
  createLedgerLocalResetPendingStore,
  ledgerEntryIntegrityPath,
  ledgerResyncRequiredCodeOf,
} from '../core';
import {
  checkpointStorageDirectory,
  createLevelCheckpointStorage,
  describeLedgerStartFailure,
  EXIT_LEDGER_RESYNC_REQUIRED,
  readLocalLedgerSnapshot,
  startLedgerNode,
  type LedgerNode,
} from '../node';
import {
  addressOf,
  appendTestEvent,
  createTestDataDir,
  directoryDigest,
  finalizeTestCheckpoint,
  peerIdForLabel,
  rebornLedgerFixture,
  removeTestDataDirs,
  testNodeConfig,
  testTrustRoot,
  TEST_NETWORK_LABEL,
  type RebornLedgerFixture,
} from '../node/ledger-node.test-support';
import { createEntryBlockstore, orbitDbDirectory } from '../node/stores';
import { RESYNC_EXIT, runLedgerResync } from './ledger-resync';

const nodes: LedgerNode[] = [];
afterEach(async () => {
  while (nodes.length > 0) await nodes.pop()!.close();
  removeTestDataDirs();
});

async function resync(
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runLedgerResync({
    env,
    argv,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

/** 目錄樹內的檔案數；目錄不存在時為 0。 */
function fileCount(directory: string): number {
  if (!existsSync(directory)) return 0;
  return readdirSync(directory, { withFileTypes: true, recursive: true }).filter((entry) =>
    entry.isFile(),
  ).length;
}

/** 一個已關閉的 Level 目錄內的鍵數；給 record 時先寫入這個鍵。 */
async function levelKeyCount(directory: string, record?: string): Promise<number> {
  const database = new ClassicLevel(directory);
  await database.open();
  try {
    if (record !== undefined) await database.put(record, 'left by an interrupted write');
    return (await database.keys().all()).length;
  } finally {
    await database.close();
  }
}

/** 在條目儲存放進一個區塊，回傳它的 CID。 */
async function putEntryBlock(dataDir: string): Promise<CID> {
  const bytes = dagCbor.encode({ note: 'kept when the reset does not start' });
  const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
  const entries = createEntryBlockstore(dataDir);
  await entries.open();
  try {
    await entries.put(cid, bytes);
  } finally {
    await entries.close();
  }
  return cid;
}

const serviceEnv = (dataDir: string, signer: string, address: string): NodeJS.ProcessEnv => ({
  // 指向不存在的 yaml：設定只來自這份環境變數。
  CONFIG_PATH: join(dataDir, 'no-config.yaml'),
  DATA_DIR: dataDir,
  LEDGER_DB_ADDRESS: address,
  GENESIS_TIMESTAMP: '1785168000000',
  GOVERNANCE_SIGNERS: signer,
  LEDGER_NETWORK_LABEL: TEST_NETWORK_LABEL,
  LEDGER_CHAIN_GENERATION: '1',
});

describe('runLedgerResync', () => {
  it('缺少或不符的逐字確認不動資料；確認後清空，節點之後重新以簽章鏈啟動', async () => {
    const signer = await peerIdForLabel('resync-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await startLedgerNode(
      (await testNodeConfig('resync-finalizer', { trustRoot })).config,
    );
    nodes.push(finalizer);
    const address = finalizer.ledger.ledgerAddress;
    await appendTestEvent(finalizer, signer);
    const first = await finalizeTestCheckpoint(finalizer);

    const followerDir = createTestDataDir('resync-follower');
    const followerSetup = await testNodeConfig('resync-follower', {
      trustRoot,
      ledgerDbAddress: address,
      dial: [finalizer],
      dataDir: followerDir,
    });
    const follower = await startLedgerNode(followerSetup.config);
    expect(follower.checkpointBootstrap()).toMatchObject({ kind: 'checkpoint', latest: first });

    const env = serviceEnv(followerDir, signer, address);
    const chainId = chainIdFromLedgerAddress(address);

    // 服務仍在執行：檢查點庫被持有，指令失敗且不動資料。
    const whileRunning = await resync(env, ['--confirm', `resync ${chainId}`]);
    expect(whileRunning.code).toBe(RESYNC_EXIT.failed);
    expect(whileRunning.stderr).toContain('先停止服務');
    await follower.close();

    const unconfirmed = await resync(env, []);
    expect(unconfirmed.code).toBe(RESYNC_EXIT.unconfirmed);
    expect(unconfirmed.stdout).toContain(`目前的最新檢查點：${first}`);
    expect(unconfirmed.stderr).toContain(`--confirm "resync ${chainId}"`);
    const wrong = await resync(env, ['--confirm', 'resync']);
    expect(wrong.code).toBe(RESYNC_EXIT.unconfirmed);
    const badArgs = await resync(env, ['--yes']);
    expect(badArgs.code).toBe(RESYNC_EXIT.unconfirmed);
    // 確認字串之後還有多餘的參數：不當成確認。
    const trailing = await resync(env, ['--confirm', `resync ${chainId}`, 'now']);
    expect(trailing.code).toBe(RESYNC_EXIT.unconfirmed);
    expect(trailing.stderr).toContain('usage');
    expect((await readLocalLedgerSnapshot(followerDir, chainId)).latestCheckpoint).toBe(first);
    const entryBlocks = join(followerDir, 'entry-blocks');
    // 節點開事件日誌與清空流程共用同一個 Orbit 根目錄，entry-integrity 落在其下。
    const entryIntegrity = ledgerEntryIntegrityPath(orbitDbDirectory(followerDir));
    expect(resolve(entryIntegrity)).toBe(resolve(followerDir, 'orbitdb', 'entry-integrity'));
    const entriesBefore = fileCount(entryBlocks);
    expect(entriesBefore).toBeGreaterThan(0);
    // entry-integrity 留有一筆紀錄。
    expect(await levelKeyCount(entryIntegrity, 'pending-record')).toBe(1);

    const done = await resync(env, ['--', '--confirm', `resync ${chainId}`]);
    expect(done.stderr).toBe('');
    expect(done.code).toBe(RESYNC_EXIT.success);
    expect(done.stdout).toContain(`已清空本機帳本資料：條目 ${entriesBefore} 筆`);
    expect(fileCount(entryBlocks)).toBe(0);
    expect(await levelKeyCount(entryIntegrity)).toBe(0);
    expect(await readLocalLedgerSnapshot(followerDir, chainId)).toMatchObject({
      latestCheckpoint: null,
      resetPending: false,
    });
    // 內容區塊與 datastore 留著。
    expect(existsSync(join(followerDir, 'ledger-blocks'))).toBe(true);
    expect(existsSync(join(followerDir, 'datastore'))).toBe(true);

    // 清空後沒有起點：重新啟動時向來源查詢，再次以簽章鏈啟動（本機仍有起點時會是 local）。
    const restarted = await startLedgerNode(followerSetup.config);
    nodes.push(restarted);
    expect(restarted.checkpointBootstrap()).toMatchObject({ kind: 'checkpoint', latest: first });
  }, 90_000);

  it('本機帳本資料必須重新同步時節點拒絕開庫且不清除資料；執行指令後可重新啟動', async () => {
    const signer = await peerIdForLabel('halt-finalizer');
    const trustRoot = testTrustRoot([signer]);
    const finalizer = await startLedgerNode(
      (await testNodeConfig('halt-finalizer', { trustRoot })).config,
    );
    nodes.push(finalizer);
    const address = finalizer.ledger.ledgerAddress;
    const chainId = chainIdFromLedgerAddress(address);
    await appendTestEvent(finalizer, signer);
    const first = await finalizeTestCheckpoint(finalizer);

    const followerDir = createTestDataDir('halt-follower');
    const setup = await testNodeConfig('halt-follower', {
      trustRoot,
      ledgerDbAddress: address,
      dial: [finalizer],
      dataDir: followerDir,
    });
    await (await startLedgerNode(setup.config)).close();

    // 在資料目錄留下「清空進行中」紀錄：本機帳本資料不能當成可信的起點。
    const control = await createLevelCheckpointStorage(
      checkpointStorageDirectory(join(followerDir, 'checkpoints'), chainId),
    );
    await createLedgerLocalResetPendingStore({ storage: control, chainId }).set();
    await control.close?.();

    const failure = await startLedgerNode(setup.config).then(
      () => null,
      (error: unknown) => error,
    );
    expect(ledgerResyncRequiredCodeOf(failure)).toBe('ledger-local-reset-incomplete');
    const described = describeLedgerStartFailure(failure);
    expect(described?.exitCode).toBe(EXIT_LEDGER_RESYNC_REQUIRED);
    expect(described?.message).toContain('ledger-resync-required（ledger-local-reset-incomplete）');
    // 節點沒有自行清除：檢查點庫與紀錄都還在。
    expect(await readLocalLedgerSnapshot(followerDir, chainId)).toMatchObject({
      latestCheckpoint: first,
      resetPending: true,
    });

    const done = await resync(serviceEnv(followerDir, signer, address), [
      '--confirm',
      `resync ${chainId}`,
    ]);
    expect(done.code).toBe(RESYNC_EXIT.success);
    expect(done.stdout).toContain('先前的清空沒有完成');
    const restarted = await startLedgerNode(setup.config);
    nodes.push(restarted);
    expect(restarted.checkpointBootstrap()).toMatchObject({ kind: 'checkpoint', latest: first });
  }, 90_000);

  it('設定的帳本位址與信任根不符時以設定錯誤結束，不碰資料目錄', async () => {
    const signer = await peerIdForLabel('resync-config');
    const dataDir = createTestDataDir('resync-config');
    const env = {
      ...serviceEnv(dataDir, signer, addressOf(testTrustRoot([signer]))),
      LEDGER_NETWORK_LABEL: 'open4wd-other',
    };
    const result = await resync(env, ['--confirm', 'resync anything']);
    expect(result.code).toBe(RESYNC_EXIT.config);
    expect(result.stderr).toContain('ledger-trust-root-mismatch');
    expect(existsSync(join(dataDir, 'checkpoints'))).toBe(false);
  });

  it('資料目錄不存在時以設定錯誤結束，不建立目錄；確認字串正確也一樣', async () => {
    const signer = await peerIdForLabel('resync-missing');
    const address = addressOf(testTrustRoot([signer]));
    const dataDir = join(createTestDataDir('resync-missing'), 'not-created');
    for (const argv of [[], ['--confirm', `resync ${chainIdFromLedgerAddress(address)}`]]) {
      const result = await resync(serviceEnv(dataDir, signer, address), argv);
      expect(result.code).toBe(RESYNC_EXIT.config);
      expect(result.stderr).toContain('資料目錄不存在');
      expect(result.stdout).toBe('');
      expect(existsSync(dataDir)).toBe(false);
    }
  });

  it('資料目錄沒有條目儲存與 Orbit 目錄時，確認後的清空不建立它們', async () => {
    const signer = await peerIdForLabel('resync-bare');
    const dataDir = createTestDataDir('resync-bare');
    const address = addressOf(testTrustRoot([signer]));
    const result = await resync(serviceEnv(dataDir, signer, address), [
      '--confirm',
      `resync ${chainIdFromLedgerAddress(address)}`,
    ]);
    expect(result.code).toBe(RESYNC_EXIT.success);
    expect(result.stdout).toContain('條目 0 筆');
    expect(existsSync(join(dataDir, 'entry-blocks'))).toBe(false);
    expect(existsSync(join(dataDir, 'orbitdb'))).toBe(false);
  });

  it('資料目錄還沒有這條鏈時，未確認的執行不建立任何儲存', async () => {
    const signer = await peerIdForLabel('resync-empty');
    const dataDir = createTestDataDir('resync-empty');
    const address = addressOf(testTrustRoot([signer]));
    const result = await resync(serviceEnv(dataDir, signer, address), []);
    expect(result.code).toBe(RESYNC_EXIT.unconfirmed);
    expect(result.stdout).toContain('資料目錄沒有這條鏈的檢查點庫');
    expect(existsSync(join(dataDir, 'checkpoints'))).toBe(false);
  });

  it('資料目錄以相對片段寫成時，輸出與清空都使用解析後的絕對路徑', async () => {
    const signer = await peerIdForLabel('resync-relative');
    const dataDir = createTestDataDir('resync-relative');
    const address = addressOf(testTrustRoot([signer]));
    mkdirSync(join(dataDir, 'sub'));
    const result = await resync(serviceEnv(`${dataDir}/sub/..`, signer, address), []);
    expect(result.code).toBe(RESYNC_EXIT.unconfirmed);
    expect(result.stdout.split('\n')[0]).toBe(`資料目錄：${dataDir}`);
  });

  it('資料目錄指向檔案時以設定錯誤結束，訊息點名 DATA_DIR，檔案原封不動', async () => {
    const signer = await peerIdForLabel('resync-file');
    const address = addressOf(testTrustRoot([signer]));
    const file = join(createTestDataDir('resync-file'), 'occupied');
    writeFileSync(file, 'x');
    const result = await resync(serviceEnv(file, signer, address), [
      '--confirm',
      `resync ${chainIdFromLedgerAddress(address)}`,
    ]);
    expect(result.code).toBe(RESYNC_EXIT.config);
    expect(result.stderr).toContain('DATA_DIR 不合法');
    expect(statSync(file).isFile()).toBe(true);
  });

  it('資料目錄留有其他帳本的檢查點庫：列出它們的路徑，確認後也不清除；沒有時不列', async () => {
    const signer = await peerIdForLabel('resync-others');
    const dataDir = createTestDataDir('resync-others');
    const address = addressOf(testTrustRoot([signer]));
    const chainId = chainIdFromLedgerAddress(address);
    const confirm = ['--confirm', `resync ${chainId}`];

    const alone = await resync(serviceEnv(dataDir, signer, address), confirm);
    expect(alone.code).toBe(RESYNC_EXIT.success);
    expect(alone.stdout).not.toContain('其他帳本');

    const otherChains = [
      chainIdFromLedgerAddress(addressOf(testTrustRoot([await peerIdForLabel('resync-other-a')]))),
      chainIdFromLedgerAddress(addressOf(testTrustRoot([await peerIdForLabel('resync-other-b')]))),
    ].sort();
    const otherDirectories = otherChains.map((name) => join(dataDir, 'checkpoints', name));
    for (const directory of otherDirectories)
      expect(await levelKeyCount(directory, 'record of another ledger')).toBe(1);
    // 位址尚未得知時的暫存目錄不是另一條帳本。
    mkdirSync(join(dataDir, 'checkpoints', 'unbound'));

    for (const argv of [[], confirm]) {
      const result = await resync(serviceEnv(dataDir, signer, address), argv);
      const lines = result.stdout.split('\n');
      const heading = lines.indexOf('資料目錄另有其他帳本的檢查點庫，本指令不清除：');
      expect(heading).toBeGreaterThan(-1);
      expect(lines.slice(heading + 1, heading + 3)).toEqual(
        otherDirectories.map((directory) => `  ${directory}`),
      );
      expect(result.stdout).not.toContain('unbound');
    }
    for (const directory of otherDirectories) expect(await levelKeyCount(directory)).toBe(1);
  });

  it('檢查點庫的鎖被另一個行程持有：指出要先停止服務，不動資料', async () => {
    const signer = await peerIdForLabel('resync-locked');
    const dataDir = createTestDataDir('resync-locked');
    const address = addressOf(testTrustRoot([signer]));
    const chainId = chainIdFromLedgerAddress(address);
    const holder = new ClassicLevel(
      checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId),
    );
    await holder.open();
    try {
      const result = await resync(serviceEnv(dataDir, signer, address), [
        '--confirm',
        `resync ${chainId}`,
      ]);
      expect(result.code).toBe(RESYNC_EXIT.failed);
      expect(result.stderr).toContain('檢查點庫的鎖被另一個行程持有');
      expect(result.stderr).toContain('先停止服務再執行');
      expect(result.stderr).toContain('沒有清除任何資料');
    } finally {
      await holder.close();
    }
  });

  it('檢查點庫因其他原因開不起來：說明原因不是被占用，不要求停止服務，不動資料', async () => {
    const signer = await peerIdForLabel('resync-broken');
    const dataDir = createTestDataDir('resync-broken');
    const address = addressOf(testTrustRoot([signer]));
    const chainId = chainIdFromLedgerAddress(address);
    const directory = checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId);
    expect(await levelKeyCount(directory, 'record')).toBe(1);
    for (const name of readdirSync(directory))
      if (name === 'CURRENT' || name.startsWith('MANIFEST'))
        writeFileSync(join(directory, name), 'not a manifest');
    const result = await resync(serviceEnv(dataDir, signer, address), [
      '--confirm',
      `resync ${chainId}`,
    ]);
    expect(result.code).toBe(RESYNC_EXIT.failed);
    expect(result.stderr).toContain('無法開啟資料目錄的檢查點庫');
    expect(result.stderr).toContain('原因不是被另一個行程持有');
    expect(result.stderr).not.toContain('先停止服務再執行');
    expect(result.stderr).toContain('沒有清除任何資料');
    // 訊息給出下一步：指令不能代為處理，操作者要先排除檢查點庫目錄的問題再重跑。
    expect(result.stderr).toContain('無法代為處理開不起來的檢查點庫');
    expect(result.stderr).toContain(`下一步：確認服務已停止，檢查檢查點庫的目錄 ${directory}`);
    expect(result.stderr).toContain('排除後重跑本指令');
    expect(result.stderr).not.toMatch(/刪除|移除/u);
  });

  it('預覽之後檢查點庫才開不起來：同樣說明原因與下一步，不留下清空進行中的紀錄', async () => {
    const signer = await peerIdForLabel('resync-late');
    const dataDir = createTestDataDir('resync-late');
    const address = addressOf(testTrustRoot([signer]));
    const chainId = chainIdFromLedgerAddress(address);
    const directory = checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId);
    expect(await levelKeyCount(directory, 'record')).toBe(1);
    const entryCid = await putEntryBlock(dataDir);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runLedgerResync({
      env: serviceEnv(dataDir, signer, address),
      argv: ['--confirm', `resync ${chainId}`],
      stdout: (line) => {
        stdout.push(line);
        // 預覽讀完檢查點庫之後、清空開始之前，檢查點庫變得開不起來。
        if (line.startsWith('將清除'))
          for (const name of readdirSync(directory))
            if (name === 'CURRENT' || name.startsWith('MANIFEST'))
              writeFileSync(join(directory, name), 'not a manifest');
      },
      stderr: (line) => stderr.push(line),
    });
    expect(stdout.some((line) => line.startsWith('將清除'))).toBe(true);
    expect(code).toBe(RESYNC_EXIT.failed);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain('無法清空；原因不是被另一個行程持有');
    expect(stderr[0]).toContain('沒有清除任何資料');
    expect(stderr[0]).toContain(`下一步：確認服務已停止，檢查檢查點庫的目錄 ${directory}`);
    expect(stderr[0]).not.toContain('清空在');
    // 清空沒有開始：條目儲存裡的區塊還在。
    const entries = createEntryBlockstore(dataDir);
    await entries.open();
    try {
      expect(await entries.has(entryCid)).toBe(true);
    } finally {
      await entries.close();
    }
  });
});

describe('runLedgerResync：鏈重生後的帳本（世代 2）', () => {
  /** 世代 2 的服務設定；bundle 路徑指向一個不存在的檔案。 */
  const rebornEnv = (dataDir: string, reborn: RebornLedgerFixture): NodeJS.ProcessEnv => ({
    CONFIG_PATH: join(dataDir, 'no-config.yaml'),
    DATA_DIR: dataDir,
    LEDGER_DB_ADDRESS: reborn.address,
    GOVERNANCE_SIGNERS: reborn.trustRoot.governanceSigners.join(','),
    LEDGER_NETWORK_LABEL: TEST_NETWORK_LABEL,
    LEDGER_CHAIN_GENERATION: '2',
    LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: join(dataDir, 'absent-bundle.json'),
    LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: reborn.proof.commitment,
  });

  it('bundle 檔不存在也能執行：確認後清空本機帳本資料，節點之後重新由新鏈的檢查點啟動', async () => {
    const signer = await peerIdForLabel('resync-reborn-signer');
    const reborn = await rebornLedgerFixture([signer]);
    const first = await startLedgerNode(
      (
        await testNodeConfig('resync-reborn-signer', {
          trustRoot: reborn.trustRoot,
          ledgerDbAddress: reborn.address,
          reborn,
          checkpointBootstrap: {
            allowGenesisWithoutSource: true,
            timeoutMs: 600,
            maxMs: 2_000,
            retryMs: 100,
          },
        })
      ).config,
    );
    nodes.push(first);
    await appendTestEvent(first, signer);
    const checkpoint = await finalizeTestCheckpoint(first);

    const followerDir = createTestDataDir('resync-reborn-follower');
    const followerSetup = async () =>
      (
        await testNodeConfig('resync-reborn-follower', {
          trustRoot: reborn.trustRoot,
          ledgerDbAddress: reborn.address,
          reborn,
          dial: [first],
          dataDir: followerDir,
        })
      ).config;
    const follower = await startLedgerNode(await followerSetup());
    expect(follower.checkpointBootstrap()).toMatchObject({
      kind: 'checkpoint',
      latest: checkpoint,
    });
    await follower.close();

    const env = rebornEnv(followerDir, reborn);
    expect(existsSync(env['LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH']!)).toBe(false);
    const chainId = chainIdFromLedgerAddress(reborn.address);
    const unconfirmed = await resync(env, []);
    expect(unconfirmed.code).toBe(RESYNC_EXIT.unconfirmed);
    expect(unconfirmed.stdout).toContain(`帳本位址：${reborn.address}`);
    expect(unconfirmed.stdout).toContain(`目前的最新檢查點：${checkpoint}`);
    const entryBlocks = join(followerDir, 'entry-blocks');
    expect(fileCount(entryBlocks)).toBeGreaterThan(0);

    const done = await resync(env, ['--confirm', `resync ${chainId}`]);
    expect(done.stderr).toBe('');
    expect(done.code).toBe(RESYNC_EXIT.success);
    expect(fileCount(entryBlocks)).toBe(0);
    expect(await readLocalLedgerSnapshot(followerDir, chainId)).toMatchObject({
      latestCheckpoint: null,
      resetPending: false,
    });
    // 內容區塊（含證明區塊）不在清除範圍內。
    expect(fileCount(join(followerDir, 'ledger-blocks'))).toBeGreaterThanOrEqual(
      reborn.blockCids.length,
    );

    const restarted = await startLedgerNode(await followerSetup());
    nodes.push(restarted);
    expect(restarted.checkpointBootstrap()).toMatchObject({
      kind: 'checkpoint',
      latest: checkpoint,
    });
  }, 90_000);

  it.each([
    [
      '設定了 GENESIS_TIMESTAMP',
      { GENESIS_TIMESTAMP: '1785168000000' },
      'GENESIS_TIMESTAMP 不得設定',
    ],
    [
      '沒有設定 bundle 路徑',
      { LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: undefined },
      'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH 為必填',
    ],
    [
      '沒有設定 commitment',
      { LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: '' },
      'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT 為必填',
    ],
    [
      'commitment 不是 64 個小寫十六進位字元',
      { LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: 'ABCDEF' },
      'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT 不合法',
    ],
  ])(
    '套用與服務相同的設定載入規則（%s）：以設定不合法結束，不建立也不改動資料目錄',
    async (_title, overrides, expected) => {
      const signer = await peerIdForLabel('resync-reborn-config');
      const reborn = await rebornLedgerFixture([signer]);
      const dataDir = createTestDataDir('resync-reborn-config');
      await putEntryBlock(dataDir);
      const before = directoryDigest(dataDir);
      const result = await resync({ ...rebornEnv(dataDir, reborn), ...overrides }, [
        '--confirm',
        `resync ${chainIdFromLedgerAddress(reborn.address)}`,
      ]);
      expect(result.code).toBe(RESYNC_EXIT.config);
      expect(result.stderr).toContain(`設定不合法：${expected}`);
      expect(result.stdout).toBe('');
      expect(directoryDigest(dataDir)).toEqual(before);
      expect(Object.keys(before).some((name) => name.startsWith('entry-blocks/'))).toBe(true);
    },
  );

  it('世代 1 的設定帶了來源檢查點證明的設定時同樣以設定不合法結束', async () => {
    const signer = await peerIdForLabel('resync-generation-one');
    const dataDir = createTestDataDir('resync-generation-one');
    const result = await resync(
      {
        ...serviceEnv(dataDir, signer, addressOf(testTrustRoot([signer]))),
        LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: join(dataDir, 'bundle.json'),
      },
      [],
    );
    expect(result.code).toBe(RESYNC_EXIT.config);
    expect(result.stderr).toContain('設定不合法：LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH 不得設定');
  });
});
