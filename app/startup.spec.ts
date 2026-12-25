import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, type AppConfig } from '../config/load';
import {
  LedgerCheckpointBootstrapError,
  ledgerManifestBlocks,
  type LedgerCheckpointRebaseOutcome,
  type LedgerSyncStatus,
  type PeerId,
} from '../core';
import {
  assertChainGenerationMatchesProof,
  LedgerDataOtherChainError,
  LedgerInitialCheckpointBundleError,
  LedgerTrustRootConfigError,
  type NodePrivateKey,
} from '../node';
import {
  peerIdForLabel,
  rebornLedgerFixture,
  testTrustRoot,
} from '../node/ledger-node.test-support';
import { createTestScratchDir } from '../scripts/test-scratch.test-support';
import {
  createSyncFatalHandler,
  describeStartFailure,
  describeSyncFatal,
  exitOnStartFailure,
  initialCheckpointBundleOf,
  ledgerNodeConfigOf,
  ledgerTrustRootOf,
  superviseLedgerSync,
} from './startup';

const SIGNERS = ['12D3KooWstartupGovB', '12D3KooWstartupGovA'];
const COMMITMENT = 'a'.repeat(64);

const scratchDirs: string[] = [];
afterEach(() => {
  while (scratchDirs.length > 0)
    rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

/** 世代 2 的設定：帶來源檢查點證明的兩項設定，不帶 GENESIS_TIMESTAMP。 */
function configFor(overrides: NodeJS.ProcessEnv = {}): AppConfig {
  const trustRoot = {
    governanceSigners: SIGNERS,
    networkLabel: 'open4wd-test',
    chainGeneration: 2,
    rebirthCommitment: COMMITMENT,
  };
  return loadConfig({
    LEDGER_DB_ADDRESS: ledgerManifestBlocks(trustRoot).address,
    LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: './startup-bundle.json',
    LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: COMMITMENT,
    GOVERNANCE_SIGNERS: [...SIGNERS, SIGNERS[0]].join(','),
    LEDGER_NETWORK_LABEL: 'open4wd-test',
    LEDGER_CHAIN_GENERATION: '2',
    DATA_DIR: './startup-data',
    LISTEN_WS: '/ip4/127.0.0.1/tcp/4999/ws',
    BOOTSTRAP:
      '/dns4/signer.example/tcp/443/wss/p2p/12D3KooWC87yskaHPGP2GqKvE7uvmFSvyDM93gNtcPMDH92ZW5xf',
    RELAY_ENABLE: 'false',
    ...overrides,
  });
}

/** 世代 1 的設定：帶 GENESIS_TIMESTAMP，不帶來源檢查點證明的兩項設定。 */
function generationOneConfig(): AppConfig {
  return loadConfig({
    LEDGER_DB_ADDRESS: ledgerManifestBlocks({
      governanceSigners: SIGNERS,
      networkLabel: 'open4wd-test',
      chainGeneration: 1,
      rebirthCommitment: null,
    }).address,
    GENESIS_TIMESTAMP: '1785168000000',
    GOVERNANCE_SIGNERS: SIGNERS.join(','),
    LEDGER_NETWORK_LABEL: 'open4wd-test',
    LEDGER_CHAIN_GENERATION: '1',
    DATA_DIR: './startup-data',
    LISTEN_WS: '/ip4/127.0.0.1/tcp/4999/ws',
    RELAY_ENABLE: 'false',
  });
}

/** 記錄停機流程對行程做了什麼。 */
function recordingDeps(): {
  events: string[];
  logged: unknown[][];
  deps: Parameters<typeof createSyncFatalHandler>[0];
} {
  const events: string[] = [];
  const logged: unknown[][] = [];
  return {
    events,
    logged,
    deps: {
      shutdown: async () => {
        events.push('shutdown');
      },
      exit: (code) => events.push(`exit ${code}`),
      log: (...args) => {
        events.push('log');
        logged.push(args);
      },
    },
  };
}

describe('ledgerTrustRootOf', () => {
  it('信任根取自設定的四個值，治理簽署者去除重複；世代 1 的 commitment 為 null', () => {
    expect(ledgerTrustRootOf(configFor())).toEqual({
      governanceSigners: SIGNERS,
      networkLabel: 'open4wd-test',
      chainGeneration: 2,
      rebirthCommitment: COMMITMENT,
    });
    expect(ledgerTrustRootOf(generationOneConfig()).rebirthCommitment).toBeNull();
  });

  it.each([
    ['治理簽署者', { GOVERNANCE_SIGNERS: '12D3KooWstartupOther' }],
    ['網路標籤', { LEDGER_NETWORK_LABEL: 'open4wd-other' }],
    ['世代', { LEDGER_CHAIN_GENERATION: '3' }],
    ['commitment', { LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: 'b'.repeat(64) }],
  ])('%s與帳本位址不符時以信任根設定錯誤拒絕', (_title, overrides) => {
    expect(() => ledgerTrustRootOf(configFor(overrides))).toThrow(LedgerTrustRootConfigError);
  });
});

describe('initialCheckpointBundleOf', () => {
  it('世代 1 的設定沒有 bundle：回 null，不讀任何檔案', async () => {
    const config = generationOneConfig();
    let reads = 0;
    const counted = async (): Promise<never> => {
      reads += 1;
      throw new Error('no file is expected to be read');
    };
    await expect(
      initialCheckpointBundleOf(config, ledgerTrustRootOf(config), {
        fileSize: counted,
        readTextFile: counted,
      }),
    ).resolves.toBeNull();
    expect(reads).toBe(0);
  });

  it('世代 2 的設定：讀入設定的 bundle 檔並與信任根核對，交回描述與區塊', async () => {
    const signer = await peerIdForLabel('startup-bundle');
    const reborn = await rebornLedgerFixture([signer]);
    const dir = createTestScratchDir('o4wd-startup');
    scratchDirs.push(dir);
    const path = join(dir, 'bundle.json');
    writeFileSync(path, reborn.bundleText, 'utf8');
    const config = configFor({
      LEDGER_DB_ADDRESS: reborn.address,
      GOVERNANCE_SIGNERS: signer,
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: path,
      LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: reborn.proof.commitment,
    });
    const trustRoot = ledgerTrustRootOf(config);
    const loaded = await initialCheckpointBundleOf(config, trustRoot);
    expect(loaded?.proof).toEqual(reborn.proof);
    expect([...(loaded?.blocks.keys() ?? [])].sort()).toEqual([...reborn.blockCids].sort());

    // 信任根的 commitment 不同時被拒：核對用的是交來的信任根。
    await expect(
      initialCheckpointBundleOf(config, { ...trustRoot, rebirthCommitment: COMMITMENT }),
    ).rejects.toMatchObject({ code: 'ledger-initial-checkpoint-commitment-mismatch' });
    // 設定的路徑讀不到時被拒：讀的是設定的路徑。
    const absent = configFor({
      LEDGER_DB_ADDRESS: reborn.address,
      GOVERNANCE_SIGNERS: signer,
      LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: join(dir, 'absent.json'),
      LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: reborn.proof.commitment,
    });
    await expect(initialCheckpointBundleOf(absent, trustRoot)).rejects.toMatchObject({
      code: 'ledger-initial-checkpoint-bundle-invalid',
      reason: 'file-unreadable',
    });
  });
});

describe('ledgerNodeConfigOf', () => {
  it('世代 1：信任根、帳本位址、網路設定與 genesisTimestamp 原樣交給帳本節點，不帶來源檢查點證明；全新資料沒有來源時不以創世開帳本', () => {
    const config = generationOneConfig();
    const trustRoot = ledgerTrustRootOf(config);
    const privateKey = {} as NodePrivateKey;
    const nodeConfig = ledgerNodeConfigOf(config, privateKey, trustRoot, null);
    expect(nodeConfig).toEqual({
      dataDir: './startup-data',
      privateKey,
      listen: ['/ip4/127.0.0.1/tcp/4999/ws'],
      bootstrap: [],
      relayEnabled: false,
      ledgerDbAddress: config.ledgerDbAddress,
      trustRoot: {
        governanceSigners: SIGNERS,
        networkLabel: 'open4wd-test',
        chainGeneration: 1,
        rebirthCommitment: null,
      },
      genesisTimestamp: 1785168000000,
    });
    expect(nodeConfig.privateKey).toBe(privateKey);
    expect(nodeConfig.checkpointBootstrap).toBeUndefined();
    expect('initialCheckpointProof' in nodeConfig).toBe(false);
    expect('initialCheckpointProofBlocks' in nodeConfig).toBe(false);
  });

  it('世代 2：帶驗過的描述與同一個區塊 Map，不帶 genesisTimestamp；不設定找不到來源時以創世開庫', async () => {
    const signer = await peerIdForLabel('startup-node-config');
    const reborn = await rebornLedgerFixture([signer]);
    const config = configFor({
      LEDGER_DB_ADDRESS: reborn.address,
      GOVERNANCE_SIGNERS: signer,
      LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: reborn.proof.commitment,
    });
    const trustRoot = ledgerTrustRootOf(config);
    const privateKey = {} as NodePrivateKey;
    const loaded = { proof: reborn.proof, blocks: reborn.blocks() };
    const nodeConfig = ledgerNodeConfigOf(config, privateKey, trustRoot, loaded);
    expect(nodeConfig).toEqual({
      dataDir: './startup-data',
      privateKey,
      listen: ['/ip4/127.0.0.1/tcp/4999/ws'],
      bootstrap: [
        '/dns4/signer.example/tcp/443/wss/p2p/12D3KooWC87yskaHPGP2GqKvE7uvmFSvyDM93gNtcPMDH92ZW5xf',
      ],
      relayEnabled: false,
      ledgerDbAddress: reborn.address,
      trustRoot: reborn.trustRoot,
      initialCheckpointProof: reborn.proof,
      initialCheckpointProofBlocks: loaded.blocks,
    });
    expect(nodeConfig.initialCheckpointProofBlocks).toBe(loaded.blocks);
    expect('genesisTimestamp' in nodeConfig).toBe(false);
    expect(nodeConfig.checkpointBootstrap).toBeUndefined();
  });
});

describe('describeStartFailure', () => {
  it('缺必填設定或設定不合法：結束碼 3，訊息點名變數，不附原始錯誤', () => {
    const failure = describeStartFailure(new ConfigError('GOVERNANCE_SIGNERS 為必填'));
    expect(failure).toEqual({ exitCode: 3, message: '設定錯誤——GOVERNANCE_SIGNERS 為必填' });
    expect('detail' in failure).toBe(false);
  });

  it('信任根與帳本位址不符、資料目錄留有另一條帳本的條目：結束碼 3', () => {
    let mismatch: unknown;
    try {
      ledgerTrustRootOf(configFor({ LEDGER_CHAIN_GENERATION: '3' }));
    } catch (error) {
      mismatch = error;
    }
    expect(describeStartFailure(mismatch)).toMatchObject({
      exitCode: 3,
      message: expect.stringContaining('ledger-trust-root-mismatch'),
    });
    expect(
      describeStartFailure(new LedgerDataOtherChainError('/orbitdb/a', '/orbitdb/b')).exitCode,
    ).toBe(3);
  });

  it.each([
    [
      2,
      false,
      '設定錯誤——ledger-chain-generation-proof-mismatch：信任根的世代為 2，世代大於 1 的帳本以來源檢查點證明為起算點，節點沒有拿到證明。檢查 LEDGER_CHAIN_GENERATION 與 LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH；這次啟動沒有建立任何儲存，資料目錄維持原狀',
    ],
    [
      1,
      true,
      '設定錯誤——ledger-chain-generation-proof-mismatch：信任根的世代為 1，世代 1 的帳本由一般創世開始，節點卻拿到了來源檢查點證明。檢查 LEDGER_CHAIN_GENERATION 與 LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH；這次啟動沒有建立任何儲存，資料目錄維持原狀',
    ],
  ])(
    '世代 %i 而帶證明為 %s（世代與來源檢查點證明不對應）：結束碼 3，一行訊息帶固定代碼與世代，不附原始錯誤',
    (chainGeneration, hasProof, message) => {
      let mismatch: unknown;
      try {
        assertChainGenerationMatchesProof(
          testTrustRoot(SIGNERS as PeerId[], { chainGeneration }),
          hasProof,
        );
      } catch (error) {
        mismatch = error;
      }
      const failure = describeStartFailure(mismatch);
      expect(failure).toEqual({ exitCode: 3, message });
      expect('detail' in failure).toBe(false);

      const { events, logged, deps } = recordingDeps();
      exitOnStartFailure(mismatch, deps);
      expect(events).toEqual(['log', 'exit 3']);
      expect(logged).toEqual([[`[pinning] 啟動失敗：${failure.message}`]]);
    },
  );

  it.each([
    'ledger-initial-checkpoint-bundle-invalid',
    'ledger-initial-checkpoint-commitment-mismatch',
    'ledger-initial-checkpoint-signers-mismatch',
    'ledger-initial-checkpoint-target-mismatch',
  ] as const)('來源檢查點證明 bundle 的錯誤 %s：結束碼 3，一行訊息，不附原始錯誤', (code) => {
    const error = new LedgerInitialCheckpointBundleError(code, `${code}：說明`, undefined, {
      cause: new Error('inner'),
    });
    const failure = describeStartFailure(error);
    expect(failure).toEqual({ exitCode: 3, message: `設定錯誤——${code}：說明` });
    expect('detail' in failure).toBe(false);

    const { events, logged, deps } = recordingDeps();
    exitOnStartFailure(error, deps);
    expect(events).toEqual(['log', 'exit 3']);
    expect(logged).toEqual([[`[pinning] 啟動失敗：設定錯誤——${code}：說明`]]);
  });

  it('必須重新同步：結束碼 4', () => {
    const failure = describeStartFailure(
      new Error('open failed', {
        cause: Object.assign(new Error('inner'), { code: 'ledger-local-reset-incomplete' }),
      }),
    );
    expect(failure.exitCode).toBe(4);
    expect(failure.message).toContain('ledger-resync-required（ledger-local-reset-incomplete）');
    expect('detail' in failure).toBe(false);
  });

  it('以簽章鏈啟動失敗：結束碼 1，不附原始錯誤', () => {
    const failure = describeStartFailure(
      new LedgerCheckpointBootstrapError('ledger-checkpoint-bootstrap-no-source', null),
    );
    expect(failure.exitCode).toBe(1);
    expect('detail' in failure).toBe(false);
  });

  it('其餘失敗：結束碼 1，附原始錯誤', () => {
    const error = new Error('unrelated');
    expect(describeStartFailure(error)).toEqual({
      exitCode: 1,
      message: '啟動失敗',
      detail: error,
    });
  });
});

describe('exitOnStartFailure', () => {
  it('設定錯誤只輸出一行訊息，再以結束碼 3 結束', () => {
    const { events, logged, deps } = recordingDeps();
    exitOnStartFailure(new ConfigError('LEDGER_NETWORK_LABEL 為必填'), deps);
    expect(events).toEqual(['log', 'exit 3']);
    expect(logged).toEqual([['[pinning] 啟動失敗：設定錯誤——LEDGER_NETWORK_LABEL 為必填']]);
  });

  it('沒有固定分類的失敗連同原始錯誤輸出，以結束碼 1 結束', () => {
    const { events, logged, deps } = recordingDeps();
    const error = new Error('unrelated');
    exitOnStartFailure(error, deps);
    expect(events).toEqual(['log', 'exit 1']);
    expect(logged).toEqual([['[pinning] 啟動失敗', error]]);
  });
});

describe('describeSyncFatal 與停機處理', () => {
  it('必須重新同步：結束碼 4，不附原始錯誤', () => {
    const failure = describeSyncFatal({ kind: 'resync-required', code: 'ledger-storage-poisoned' });
    expect(failure.exitCode).toBe(4);
    expect(failure.message).toContain('ledger-resync-required（ledger-storage-poisoned）');
    expect('detail' in failure).toBe(false);
  });

  it('重新啟動到較新一代後開不起來：有固定分類時用它的結束碼，否則結束碼 1；都附原始錯誤', () => {
    const plain = new Error('reopen failed');
    expect(describeSyncFatal({ kind: 'rebase-failed', error: plain })).toEqual({
      exitCode: 1,
      message: '帳本重新啟動到較新一代後無法開啟',
      detail: plain,
    });
    const classified = new LedgerDataOtherChainError('/orbitdb/a', '/orbitdb/b');
    expect(describeSyncFatal({ kind: 'rebase-failed', error: classified })).toMatchObject({
      exitCode: 3,
      detail: classified,
    });
  });

  it('停機處理先記錄原因、釋放資源，資源釋放完才以對應的結束碼結束行程', async () => {
    const { events, logged, deps } = recordingDeps();
    let released = (): void => undefined;
    const handler = createSyncFatalHandler({
      ...deps,
      shutdown: () =>
        new Promise<void>((resolve) => {
          events.push('shutdown');
          released = resolve;
        }),
    });
    handler({ kind: 'resync-required', code: 'ledger-storage-poisoned' });
    expect(events).toEqual(['log', 'shutdown']);
    expect(logged[0]![0]).toContain('[pinning] ledger-resync-required（ledger-storage-poisoned）');
    released();
    await expect.poll(() => events).toEqual(['log', 'shutdown', 'exit 4']);
  });

  it('重新啟動到較新一代後開不起來時以結束碼 1 結束，原始錯誤一併輸出', async () => {
    const { events, logged, deps } = recordingDeps();
    const error = new Error('reopen failed');
    createSyncFatalHandler(deps)({ kind: 'rebase-failed', error });
    await expect.poll(() => events).toEqual(['log', 'shutdown', 'exit 1']);
    expect(logged).toEqual([['[pinning] 帳本重新啟動到較新一代後無法開啟', error]]);
  });
});

describe('superviseLedgerSync', () => {
  const rebaseAdvised = {
    behind: { rebaseAdvised: true },
  } as unknown as LedgerSyncStatus;

  function fakeNode(overrides: {
    status?: LedgerSyncStatus;
    resync?: string | null;
    rebase?: () => Promise<LedgerCheckpointRebaseOutcome | null>;
  }) {
    const calls = { rebases: 0 };
    return {
      calls,
      node: {
        syncStatus: () => overrides.status,
        resyncRequired: () => overrides.resync ?? null,
        rebaseToNewerCheckpoint: () => {
          calls.rebases += 1;
          return (
            overrides.rebase?.() ??
            Promise.resolve({ kind: 'current' } as LedgerCheckpointRebaseOutcome)
          );
        },
      },
    };
  }

  it('重新啟動到較新一代完成後記錄結果並刷新快照一次；沒有停機', async () => {
    const { events, deps } = recordingDeps();
    const info: string[] = [];
    let refreshed = 0;
    const fake = fakeNode({ status: rebaseAdvised });
    const supervisor = superviseLedgerSync({
      node: fake.node,
      onRebased: () => {
        refreshed += 1;
      },
      exit: deps,
      info: (message) => info.push(message),
      intervalMs: 0,
    });
    await supervisor.tick();
    await supervisor.stop();
    expect(fake.calls.rebases).toBe(1);
    expect(refreshed).toBe(1);
    expect(info).toEqual(['[pinning] 帳本重新啟動到較新一代：current']);
    expect(events).toEqual([]);
  });

  it('依設定的輪詢間隔自行檢查，不需要手動觸發', async () => {
    const { deps } = recordingDeps();
    const fake = fakeNode({ status: rebaseAdvised });
    const supervisor = superviseLedgerSync({
      node: fake.node,
      onRebased: () => undefined,
      exit: deps,
      info: () => undefined,
      intervalMs: 5,
    });
    try {
      await expect.poll(() => fake.calls.rebases, { timeout: 5_000 }).toBe(1);
    } finally {
      await supervisor.stop();
    }
  });

  it('沒有較新一代可用（結果為 null）時記為 none，同樣刷新快照', async () => {
    const { deps } = recordingDeps();
    const info: string[] = [];
    let refreshed = 0;
    const supervisor = superviseLedgerSync({
      node: fakeNode({ status: rebaseAdvised, rebase: () => Promise.resolve(null) }).node,
      onRebased: () => {
        refreshed += 1;
      },
      exit: deps,
      info: (message) => info.push(message),
      intervalMs: 0,
    });
    await supervisor.tick();
    await supervisor.stop();
    expect(info).toEqual(['[pinning] 帳本重新啟動到較新一代：none']);
    expect(refreshed).toBe(1);
  });

  it('帳本回報必須重新同步：記錄原因、釋放資源後以結束碼 4 結束，不重新啟動也不刷新快照', async () => {
    const { events, logged, deps } = recordingDeps();
    let refreshed = 0;
    const fake = fakeNode({ status: rebaseAdvised, resync: 'ledger-storage-poisoned' });
    const supervisor = superviseLedgerSync({
      node: fake.node,
      onRebased: () => {
        refreshed += 1;
      },
      exit: deps,
      info: () => undefined,
      intervalMs: 0,
    });
    await supervisor.tick();
    await expect.poll(() => events).toEqual(['log', 'shutdown', 'exit 4']);
    expect(logged[0]![0]).toContain('ledger-resync-required（ledger-storage-poisoned）');
    expect(fake.calls.rebases).toBe(0);
    expect(refreshed).toBe(0);
  });

  it('重新啟動到較新一代後開不起來：以結束碼 1 結束，原始錯誤一併輸出', async () => {
    const { events, logged, deps } = recordingDeps();
    const error = new Error('reopen failed');
    const supervisor = superviseLedgerSync({
      node: fakeNode({ status: rebaseAdvised, rebase: () => Promise.reject(error) }).node,
      onRebased: () => undefined,
      exit: deps,
      info: () => undefined,
      intervalMs: 0,
    });
    await supervisor.tick();
    await expect.poll(() => events).toEqual(['log', 'shutdown', 'exit 1']);
    expect(logged[0]![1]).toBe(error);
  });
});
