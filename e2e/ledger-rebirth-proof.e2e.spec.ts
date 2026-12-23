/**
 * in-process e2e：由真實帳本節點的資料目錄產生來源檢查點證明 bundle，並以它建立與啟動新鏈。
 *
 * 世代 1：治理簽署者 A 的節點與 B 的節點以 @libp2p/memory 互連，兩端具備同一組測試 reducer（只在
 * 本檔使用）：`retire` 在狀態裡放一場完賽時間落在多季以前的比賽，下一次定稿時成為 cold 分區；
 * `unretire` 把治理簽署者換成 B；`renew` 讓 totalBurned 加一。A 定稿兩代（第二代把下一代簽署者換成
 * B），B 定稿第三代。兩個節點停機後複製 A 的資料目錄，對副本執行 `ledger:rebirth-proof` 由資料目錄
 * 產生的模式，接著：
 * 1. `--verify` 通過；
 * 2. 以 one-shot `ledger:genesis` 的設定解析與建立流程帶 bundle 建立世代 2 的帳本；
 * 3. 以服務載入 bundle 的同一個函式核對 bundle 與 commitment，啟動世代 2 的第一個節點（沒有來源、
 *    明示以切點狀態起步），確認起算狀態就是切點狀態，並定稿新鏈的首個檢查點。
 *
 * 另外在副本上驗三個情境：隔離中的檢查點庫以衝突證據的共同 previous 為切點；刪掉 entry-blocks 時回報
 * 缺的 log head，再由區塊目錄補齊；ledger-blocks 沒有 cold 分區時由治理簽署工具資料目錄補齊。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateKeyToProtobuf } from '@libp2p/crypto/keys';
import { NextToLast } from 'blockstore-fs/sharding';
import { CID as MultiformatsCID } from 'multiformats/cid';
import { afterEach, describe, expect, it } from 'vitest';
import {
  chainIdFromLedgerAddress,
  createBlockAccess,
  createCheckpointStore,
  cidOfBytes,
  encodeSignerSet,
  libp2pPrivateKeyFromSeed,
  parseInitialCheckpointProofBundle,
  verifyInitialCheckpointProof,
  type ApplierRegistry,
  type BlockAccess,
  type CID,
  type DerivedState,
  type InitialCheckpointProof,
  type Open4wdLedgerOptions,
  type PeerId,
} from '../core';
import {
  checkpointStorageDirectory,
  createLevelCheckpointStorage,
  loadInitialCheckpointBundle,
  openPinningDataDirSource,
  startLedgerNode,
  type LedgerNode,
} from '../node';
import { writeSignerDataDir } from '../node/initial-checkpoint-proof-source.test-support';
import {
  addressOf,
  appendTestEvent,
  createTestClock,
  finalizeTestCheckpoint,
  peerIdForLabel,
  removeTestDataDirs,
  seedFor,
  testNodeConfig,
  testTrustRoot,
  TEST_NETWORK_LABEL,
  type TestNodeOptions,
} from '../node/ledger-node.test-support';
import { runInitialCheckpointProofBundleCli } from '../scripts/initial-checkpoint-proof-bundle';
import { runLedgerGenesis } from '../scripts/ledger-genesis';
import { parseGenesisConfig } from '../scripts/ledger-genesis-config';
import { createTestScratchDir } from '../scripts/test-scratch.test-support';

const nodes: LedgerNode[] = [];
const scratchDirs: string[] = [];
afterEach(async () => {
  while (nodes.length > 0) await nodes.pop()!.close();
  removeTestDataDirs();
  while (scratchDirs.length > 0)
    rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

async function start(
  label: string,
  options: TestNodeOptions,
): Promise<{ node: LedgerNode; dataDir: string }> {
  const { config } = await testNodeConfig(label, options);
  const node = await startLedgerNode(config);
  nodes.push(node);
  return { node, dataDir: config.dataDir };
}

/** 關閉一個節點並自待清單移除。 */
async function stop(node: LedgerNode): Promise<void> {
  nodes.splice(nodes.indexOf(node), 1);
  await node.close();
}

/** 一場完賽時間落在多季以前的比賽：下一次定稿時被分進 cold 分區。 */
const COLD_MATCH_FINISHED_AT = 1_600_000_000_000;

type MatchRecord =
  DerivedState['match']['recentMatches'] extends ReadonlyMap<string, infer R> ? R : never;

function coldMatchRecord(winner: PeerId): MatchRecord {
  return {
    matchId: 'rebirth-proof-cold-match',
    ranking: [winner],
    rounds: [],
    loadouts: new Map(),
    matchRules: {} as MatchRecord['matchRules'],
    disconnects: [],
    startedAt: COLD_MATCH_FINISHED_AT - 60_000,
    finishedAt: COLD_MATCH_FINISHED_AT,
    settlement: { matchPrizes: [], royalties: [] } as unknown as MatchRecord['settlement'],
    economyOutcome: { status: 'not-eligible', mintedTotal: 0n },
    settledAt: COLD_MATCH_FINISHED_AT,
    clientVersions: new Map(),
  };
}

/** 本檔的測試 reducer：依 ugc-maintenance 的 reason 放入舊比賽、換治理簽署者，或讓 totalBurned 加一。 */
function rebirthRegistry(nextSigner: PeerId): ApplierRegistry {
  return {
    'ugc-maintenance': (state, event) => {
      const reason = (event as { reason?: string }).reason;
      if (reason === 'retire')
        return {
          ...state,
          match: {
            ...state.match,
            recentMatches: new Map([
              ...state.match.recentMatches,
              ['rebirth-proof-cold-match', coldMatchRecord(event.peerId)],
            ]),
          },
        };
      if (reason === 'unretire')
        return {
          ...state,
          economyConfig: { ...state.economyConfig, governanceSigners: [nextSigner] },
        };
      return {
        ...state,
        economy: { ...state.economy, totalBurned: state.economy.totalBurned + 1n },
      };
    },
  };
}

type LedgerEventBase = Parameters<NonNullable<Open4wdLedgerOptions['validateIncoming']>>[0];
type ContentCid = Awaited<ReturnType<BlockAccess['putDagCbor']>>;

interface UgcMaintenanceEvent extends LedgerEventBase {
  readonly type: 'ugc-maintenance';
  readonly cid: ContentCid;
  readonly payer: PeerId;
  readonly burnAmount: bigint;
  readonly reason: 'retire' | 'renew' | 'unretire';
}

/** 以節點自己的身分寫入一筆指定 reason 的 ugc-maintenance。 */
async function appendMaintenance(
  node: LedgerNode,
  peerId: PeerId,
  reason: UgcMaintenanceEvent['reason'],
  payload: string,
): Promise<void> {
  const cid = await createBlockAccess(node.ipfs).putDagCbor(new TextEncoder().encode(payload));
  const result = await node.ledger.appendEvent<UgcMaintenanceEvent>({
    type: 'ugc-maintenance',
    cid,
    payer: peerId,
    burnAmount: 0n,
    reason,
  });
  if (!result.ok) throw result.error;
}

async function latestOf(node: LedgerNode): Promise<string | null> {
  const latest = await node.ledger.getLatestCheckpoint();
  return latest.ok ? latest.value : null;
}

/** 執行命令列並收集輸出與錯誤。 */
async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string[]; stderr: string[]; error: unknown }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const error = await runInitialCheckpointProofBundleCli(argv, {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    env,
  }).then(
    () => null,
    (caught: unknown) => caught,
  );
  return { stdout, stderr, error };
}

/** blockstore-fs 預設排法下一塊的檔案路徑。 */
function fsBlockPath(blockstoreDir: string, cid: string): string {
  const { dir, file } = new NextToLast().encode(MultiformatsCID.parse(cid));
  return join(blockstoreDir, dir, file);
}

describe('e2e：由帳本節點的資料目錄產生來源檢查點證明，建立並啟動世代 2', () => {
  it('更換簽署者並帶 cold 分區的三代鏈：產生、--verify、one-shot genesis、世代 2 以切點狀態起步並定稿；另驗隔離、缺 log head 與缺 cold 分區三個情境', async () => {
    const scratch = createTestScratchDir('o4wd-rebirth-proof-e2e');
    scratchDirs.push(scratch);
    const clock = createTestClock();
    const signerA = await peerIdForLabel('rp-signer-a');
    const signerB = await peerIdForLabel('rp-signer-b');
    const trustRoot = testTrustRoot([signerA]);
    const registry = rebirthRegistry(signerB);

    // ── 世代 1：A 定稿兩代（第二代換成 B），B 定稿第三代 ──
    const a = await start('rp-signer-a', { trustRoot, clock, registry });
    const b = await start('rp-signer-b', {
      trustRoot,
      ledgerDbAddress: a.node.ledger.ledgerAddress,
      dial: [a.node],
      clock,
      registry,
    });
    const sourceAddress = a.node.ledger.ledgerAddress;
    await appendMaintenance(a.node, signerA, 'retire', 'a match finished quarters ago');
    const first = await finalizeTestCheckpoint(a.node);
    clock.advanceHours(25);
    await appendMaintenance(a.node, signerA, 'unretire', 'governance moves to B');
    const second = await finalizeTestCheckpoint(a.node);
    await expect.poll(() => latestOf(b.node), { timeout: 30_000 }).toBe(second);
    clock.advanceHours(25);
    await appendMaintenance(b.node, signerB, 'renew', 'first event under B');
    const third = await finalizeTestCheckpoint(b.node);
    await expect.poll(() => latestOf(a.node), { timeout: 30_000 }).toBe(third);

    // 停機後複製 A 的資料目錄；之後只讀副本。
    await stop(b.node);
    await stop(a.node);
    const copyOf = (name: string): string => {
      const target = join(scratch, name);
      cpSync(a.dataDir, target, { recursive: true });
      return target;
    };
    const copy = copyOf('source-copy');

    // 來源鏈的設定：與服務相同的 yaml 鍵；data_dir 指向服務使用的資料目錄（不是副本）。
    const configPath = join(scratch, 'source-config.yaml');
    writeFileSync(
      configPath,
      [
        `ledger_db_address: ${sourceAddress}`,
        'governance_signers:',
        `  - ${signerA}`,
        `ledger_network_label: ${TEST_NETWORK_LABEL}`,
        'ledger_chain_generation: 1',
        'genesis_timestamp: 1785168000000',
        `data_dir: ${JSON.stringify(a.dataDir)}`,
        '',
      ].join('\n'),
      'utf8',
    );
    const env: NodeJS.ProcessEnv = { CONFIG_PATH: configPath };
    const generate = (dataDir: string, cut: string, output: string, extra: string[] = []) =>
      runCli(
        [
          '--source-data-dir',
          dataDir,
          '--cut',
          cut,
          '--minimum-timestamp',
          '0',
          '--output',
          output,
          ...extra,
        ],
        env,
      );

    // ── 產生 bundle 與描述 ──
    const bundlePath = join(scratch, 'bundle.json');
    const descriptorPath = join(scratch, 'proof.json');
    const generated = await generate(copy, third, bundlePath, ['--descriptor-out', descriptorPath]);
    expect(generated.error).toBeNull();
    const proof = JSON.parse(readFileSync(descriptorPath, 'utf8')) as InitialCheckpointProof;
    expect(proof).toMatchObject({
      sourceLedgerAddress: sourceAddress,
      sourceGenesisSigners: [signerA],
      targetGovernanceSigners: [signerB],
      sourceNetworkLabel: TEST_NETWORK_LABEL,
      sourceChainGeneration: 1,
      sourceRebirthCommitment: null,
      checkpointCid: third,
      sourceMinimumCheckpointTimestamp: 0,
      membership: { mode: 'carried' },
      targetChainGeneration: 2,
    });
    // 更換簽署者的第二代與切點。
    expect(proof.hops.map(({ checkpointCid }) => checkpointCid)).toEqual([second, third]);
    expect(first).not.toBe(second);
    const verified = await parseInitialCheckpointProofBundle(
      JSON.parse(readFileSync(bundlePath, 'utf8')),
    );
    expect(verified.proof).toEqual(proof);
    const cutState = await verifyInitialCheckpointProof(proof, {
      get: (cid) => Promise.resolve(verified.blocks.get(cid) ?? null),
    });
    expect(cutState.economyConfig.governanceSigners).toEqual([signerB]);
    expect(cutState.economy.totalBurned).toBe(1n);
    const coldPartitions = [...cutState.coldMatchPartitions.values()];
    expect(coldPartitions).toHaveLength(1);
    const logHeads = [...verified.blocks.keys()].filter((cid) => cid.startsWith('z'));
    expect(logHeads.length).toBeGreaterThan(0);

    // 1. --verify 通過。
    expect((await runCli(['--verify', bundlePath], env)).stdout).toEqual([
      `Initial checkpoint proof bundle verified: ${proof.commitment} (${verified.blocks.size} blocks)`,
    ]);

    // 2. one-shot ledger:genesis：與命令列相同的設定解析（環境變數）與建立流程。
    const generationTwo = testTrustRoot([signerB], {
      chainGeneration: 2,
      rebirthCommitment: proof.commitment,
    });
    const genesisKey = await libp2pPrivateKeyFromSeed(seedFor('rp-genesis'));
    const genesisConfig = await parseGenesisConfig(
      {
        GENESIS_DATA_DIR: join(scratch, 'genesis-data'),
        GENESIS_RECEIPT_PATH: join(scratch, 'receipt.json'),
        GENESIS_LISTEN: '/ip4/127.0.0.1/tcp/0/ws',
        GOVERNANCE_SIGNERS: signerB,
        LEDGER_NETWORK_LABEL: TEST_NETWORK_LABEL,
        LEDGER_CHAIN_GENERATION: '2',
        GENESIS_INITIAL_CHECKPOINT_BUNDLE_PATH: bundlePath,
        GENESIS_RELEASE_COMMIT: '0123456789abcdef0123456789abcdef01234567',
        BOOTSTRAP_PEER_PRIVKEY: Buffer.from(privateKeyToProtobuf(genesisKey)).toString('base64'),
      },
      [],
    );
    const receipt = await runLedgerGenesis(genesisConfig);
    expect(receipt).toMatchObject({
      ledgerAddress: addressOf(generationTwo),
      genesisMode: 'rebirth',
      chainGeneration: 2,
      governanceSigners: [signerB],
      initialCheckpointProof: {
        commitment: proof.commitment,
        sourceLedgerAddress: sourceAddress,
        sourceCheckpointCid: third,
        initialStateCid: proof.initialStateCid,
      },
    });

    // 3. 世代 2 的第一個節點：bundle 經服務的載入函式核對 commitment 與信任根，以切點狀態起步。
    const loaded = await loadInitialCheckpointBundle({
      path: bundlePath,
      trustRoot: {
        ...generationTwo,
        rebirthCommitment: receipt.initialCheckpointProof!.commitment,
      },
    });
    const { config: rebornConfig } = await testNodeConfig('rp-signer-b', {
      trustRoot: generationTwo,
      ledgerDbAddress: receipt.ledgerAddress,
      clock,
      checkpointBootstrap: {
        allowGenesisWithoutSource: true,
        timeoutMs: 600,
        maxMs: 2_000,
        retryMs: 100,
      },
    });
    const reborn = await startLedgerNode({
      ...rebornConfig,
      initialCheckpointProof: loaded.proof,
      initialCheckpointProofBlocks: loaded.blocks,
    });
    nodes.push(reborn);
    expect(reborn.checkpointBootstrap()).toMatchObject({ kind: 'genesis' });
    const startState = await reborn.ledger.getDerivedState();
    expect(startState.economyConfig.governanceSigners).toEqual([signerB]);
    expect(startState.economy.totalBurned).toBe(1n);
    expect([...startState.coldMatchPartitions]).toEqual([...cutState.coldMatchPartitions]);
    clock.advanceHours(25);
    await appendTestEvent(reborn, signerB, 'first event of generation 2');
    const rebornFirst = await finalizeTestCheckpoint(reborn);
    expect(await latestOf(reborn)).toBe(rebornFirst);
    expect([...(await reborn.ledger.getDerivedState()).coldMatchPartitions]).toEqual([
      ...cutState.coldMatchPartitions,
    ]);
    await stop(reborn);

    // ── 隔離中的檢查點庫：以衝突證據的共同 previous 為切點 ──
    const quarantined = copyOf('quarantined-copy');
    const sourceChainId = chainIdFromLedgerAddress(sourceAddress);
    const chainDir = checkpointStorageDirectory(join(quarantined, 'checkpoints'), sourceChainId);
    const storage = await createLevelCheckpointStorage(chainDir);
    let commonPrevious: string | null;
    try {
      const store = await createCheckpointStore({ storage, chainId: sourceChainId });
      const signerSetCid = cidOfBytes(encodeSignerSet(new Set([signerB])));
      const sibling = cidOfBytes(encodeSignerSet(new Set([signerA])));
      await store.recordConflict(
        {
          previousCheckpointCid: second,
          candidateCids: [third, sibling],
          verifiedSignerSets: [
            { checkpointCid: third, signerSetCid, signers: [signerB] },
            { checkpointCid: sibling, signerSetCid, signers: [signerB] },
          ],
          equivocatedSigners: [signerB],
        },
        await store.getRevision(),
      );
      commonPrevious = (await store.getConflict())?.previousCheckpointCid ?? null;
    } finally {
      await storage.close?.();
    }
    expect(commonPrevious).toBe(second);
    const quarantinedRun = await generate(quarantined, commonPrevious!, join(scratch, 'q.json'));
    expect(quarantinedRun.error).toBeNull();
    const quarantinedProof = (
      await parseInitialCheckpointProofBundle(
        JSON.parse(readFileSync(join(scratch, 'q.json'), 'utf8')),
      )
    ).proof;
    expect(quarantinedProof).toMatchObject({
      hops: [{ checkpointCid: second }],
      checkpointCid: second,
      targetGovernanceSigners: [signerB],
    });

    // 同一個目錄讀得出衝突，也讀得出 B 對第三代的投票。
    const reader = await openPinningDataDirSource(quarantined, sourceChainId);
    try {
      expect((await reader.conflicts!.readConflict())?.previousCheckpointCid).toBe(second);
      const votes = await reader.conflicts!.readVotes(new Set([third as CID]));
      expect(new Set(votes.map(({ signer }) => signer))).toEqual(new Set([signerB]));
      expect(await reader.conflicts!.readVotes(new Set())).toEqual([]);
    } finally {
      await reader.close();
    }

    // ── 刪掉 entry-blocks：回報缺的 log head，再由區塊目錄補齊 ──
    const withoutEntries = copyOf('without-entries-copy');
    rmSync(join(withoutEntries, 'entry-blocks'), { recursive: true, force: true });
    const missingHeads = await generate(withoutEntries, third, join(scratch, 'e1.json'));
    expect(missingHeads.error).toMatchObject({ code: 'blocks-missing', exitCode: 6 });
    expect(missingHeads.stderr.sort()).toEqual(
      logHeads.map((cid) => `missing log-head ${cid}`).sort(),
    );
    expect(existsSync(join(scratch, 'e1.json'))).toBe(false);
    const headsDir = join(scratch, 'head-blocks');
    mkdirSync(headsDir);
    for (const cid of logHeads)
      writeFileSync(join(headsDir, `${cid}.block`), verified.blocks.get(cid as CID)!);
    const suppliedHeads = await generate(withoutEntries, third, join(scratch, 'e2.json'), [
      '--extra-source',
      headsDir,
    ]);
    expect(suppliedHeads.error).toBeNull();
    expect(suppliedHeads.stdout).toContain(
      `Initial checkpoint proof bundle created and verified: ${proof.commitment} (${verified.blocks.size} blocks)`,
    );

    // ── ledger-blocks 沒有 cold 分區：由治理簽署工具資料目錄補齊 ──
    const withoutCold = copyOf('without-cold-copy');
    const coldFile = fsBlockPath(join(withoutCold, 'ledger-blocks'), coldPartitions[0]!);
    expect(existsSync(coldFile)).toBe(true);
    rmSync(coldFile);
    const missingCold = await generate(withoutCold, third, join(scratch, 'c1.json'));
    expect(missingCold.error).toMatchObject({ code: 'blocks-missing', exitCode: 6 });
    expect(missingCold.stderr).toEqual([`missing cold-partition ${coldPartitions[0]}`]);
    const signerDir = join(scratch, 'signer-data');
    await writeSignerDataDir(
      signerDir,
      new Map([[coldPartitions[0]!, verified.blocks.get(coldPartitions[0]!)!]]),
    );
    const suppliedCold = await generate(withoutCold, third, join(scratch, 'c2.json'), [
      '--extra-source',
      signerDir,
    ]);
    expect(suppliedCold.error).toBeNull();
    expect(suppliedCold.stdout).toContain(
      `Initial checkpoint proof bundle created and verified: ${proof.commitment} (${verified.blocks.size} blocks)`,
    );
  }, 240_000);
});
