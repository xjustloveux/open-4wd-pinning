/**
 * 服務進入點在真實行程裡的行為——以與映像相同的方式（node 直接執行 tsx 的 cli）啟動
 * `app/main.ts`。涵蓋建立資料目錄之前就結束的設定錯誤（含世代與 GENESIS_TIMESTAMP、來源檢查點
 * 證明兩項設定的對應，以及來源檢查點證明 bundle 的錯誤）、資料目錄留有另一條帳本的條目或無法判定
 * 屬於哪一條帳本時不寫入任何資料、必須重新同步時的結束碼、Cluster 在服務啟動時尚未就緒的情形（服務
 * 行程連到本機的 Cluster／Kubo HTTP 替身）、第一次配額帳重建期間 metrics 的回應，以及鏈重生後的
 * 帳本（世代 2）以來源檢查點證明為起算點經簽章鏈啟動。
 *
 * 斷言失敗時，各服務行程的標準輸出與標準錯誤（以及行程是否已經結束、HTTP 替身最近收到的請求）附在
 * 失敗訊息後面；等待服務輸出的地方在行程先結束時立即失敗並報出結束碼。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { multiaddr } from '@multiformats/multiaddr';
import { ed25519 } from '@noble/curves/ed25519.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSignedMessage,
  chainIdFromLedgerAddress,
  createLedgerLocalResetPendingStore,
  ledgerManifestBlocks,
  libp2pPrivateKeyFromSeed,
  Protocol,
  publicKeyToPeerId,
  workCidOf,
  type CID,
  type PeerId,
} from '../core';
import {
  checkpointStorageDirectory,
  createLevelCheckpointStorage,
  startLedgerNode,
  type CheckpointAdoption,
  type LedgerNode,
} from '../node';
import {
  appendTestEvent,
  directoryDigest,
  finalizeTestCheckpoint,
  peerIdForLabel,
  rebornLedgerFixture,
  removeTestDataDirs,
  seedFor,
  testNodeConfig,
  testTrustRoot,
  type RebornLedgerFixture,
} from '../node/ledger-node.test-support';
import { createTestScratchDir } from '../scripts/test-scratch.test-support';
import { startPinningHttpStub, type PinningHttpStub } from './pinning-http.test-support';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const SIGNER = '12D3KooWmainSpecGov';
const ADDRESS = ledgerManifestBlocks({
  governanceSigners: [SIGNER],
  networkLabel: 'open4wd-test',
  chainGeneration: 1,
  rebirthCommitment: null,
}).address;

const scratchDirs: string[] = [];
afterEach(() => {
  while (scratchDirs.length > 0)
    rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  removeTestDataDirs();
});

/** 一個服務行程到目前為止的輸出。 */
interface ServiceOutputText {
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * 執行一段斷言；失敗時把各服務行程的輸出附在失敗訊息後面再丟出。
 *
 * @param outputs 取得要附上的輸出：名稱對應該行程的輸出，或一段補充文字。
 * @param body 要執行的斷言。
 * @returns `body` 的回傳值。
 */
async function withOutputOnFailure<T>(
  outputs: () => Record<string, ServiceOutputText | string>,
  body: () => T | Promise<T>,
): Promise<T> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof Error) {
      const sections = Object.entries(outputs()).map(([name, output]) =>
        typeof output === 'string'
          ? `===== ${name} =====\n${output}`
          : `===== ${name} stdout =====\n${output.stdout}\n===== ${name} stderr =====\n${output.stderr}`,
      );
      error.message = `${error.message}\n\n${sections.join('\n')}`;
    }
    throw error;
  }
}

interface ServiceRun extends ServiceOutputText {
  readonly code: number | null;
  readonly dataDir: string;
}

interface ServiceOptions {
  /** 服務啟動前先在資料目錄做的準備。 */
  readonly prepare?: (dataDir: string) => Promise<void>;
  /** 回 true 時不等行程自己結束，直接終止它；code 為 null。 */
  readonly stopWhen?: (dataDir: string, stdout: string) => boolean;
  /** 沿用既有的資料目錄；省略時用一個尚不存在的位置。 */
  readonly dataDir?: string;
}

/**
 * 由 tsx 的 cli 與它啟動的服務行程各自預先載入：不是由測試行程直接啟動的那一個（服務行程）經
 * tsx 轉送的 IPC 訊息回報自己的 pid。
 */
const REPORT_SERVICE_PID = `--import=data:text/javascript,${encodeURIComponent(
  `if (process.ppid !== ${process.pid}) process.send?.({ servicePid: process.pid });`,
)}`;

/** 以 tsx 的 cli 啟動的服務行程；`child` 是 cli。 */
interface SpawnedService {
  readonly child: ChildProcess;
  stdout(): string;
  stderr(): string;
  /** cli 與服務行程都結束、輸出都讀完時解析為 cli 的結束碼。 */
  readonly closed: Promise<number | null>;
  /** 要求服務行程結束；等候結束以 `closed` 為準。 */
  terminate(): Promise<void>;
}

/** 啟動服務行程；設定只來自環境變數。 */
function spawnService(env: NodeJS.ProcessEnv): SpawnedService {
  const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'app/main.ts'], {
    cwd: repoRoot,
    env: { ...env, NODE_OPTIONS: REPORT_SERVICE_PID },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stdout = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    stdout += chunk;
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code));
  });
  const servicePid = new Promise<number>((resolve) => {
    child.on('message', (message) => resolve((message as { servicePid: number }).servicePid));
  });
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    closed,
    terminate: async () => {
      if (process.platform !== 'win32') {
        // cli 把訊號轉給服務行程，並在服務行程結束後才結束。
        child.kill();
        return;
      }
      // Windows 沒有可轉送的訊號：終止 cli 時，服務行程由系統隨後終止，`close` 事件不代表它持有的
      // 檔案已經關閉。這裡終止服務行程本身，cli 在它完全結束之後才結束。
      let timer: NodeJS.Timeout | undefined;
      const unreported = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('服務行程在 30 秒內沒有回報 pid，無法要求它結束')),
          30_000,
        );
      });
      const pid = await Promise.race([servicePid, closed.then(() => null), unreported]).finally(
        () => clearTimeout(timer),
      );
      if (pid === null || child.exitCode !== null) return;
      try {
        process.kill(pid);
      } catch (error) {
        // 服務行程已自行結束。
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    },
  };
}

/** 以一組設定啟動服務行程並等它結束；設定只來自環境變數。 */
async function runService(
  overrides: Record<string, string | undefined>,
  options: ServiceOptions = {},
): Promise<ServiceRun> {
  const scratch = createTestScratchDir('o4wd-pinning-main');
  scratchDirs.push(scratch);
  const dataDir = options.dataDir ?? join(scratch, 'data');
  await options.prepare?.(dataDir);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    SystemRoot: process.env['SystemRoot'],
    CONFIG_PATH: join(scratch, 'no-config.yaml'),
    DATA_DIR: dataDir,
    // 只聽本機由系統配發的埠；沒有設定 bootstrap，不對外連線。
    LISTEN_WS: '/ip4/127.0.0.1/tcp/0/ws',
    PORT: '0',
    RELAY_ENABLE: 'false',
    LEDGER_DB_ADDRESS: ADDRESS,
    GENESIS_TIMESTAMP: '1785168000000',
    GOVERNANCE_SIGNERS: SIGNER,
    LEDGER_NETWORK_LABEL: 'open4wd-test',
    LEDGER_CHAIN_GENERATION: '1',
    ...overrides,
  };
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];
  const service = spawnService(env);
  let stopped = false;
  let termination: Promise<void> | undefined;
  const watch =
    options.stopWhen === undefined
      ? null
      : setInterval(() => {
          if (stopped || !options.stopWhen!(dataDir, service.stdout())) return;
          stopped = true;
          termination = service.terminate();
        }, 50);
  try {
    const code = await service.closed;
    await termination;
    return {
      code: stopped ? null : code,
      stdout: service.stdout(),
      stderr: service.stderr(),
      dataDir,
    };
  } finally {
    if (watch !== null) clearInterval(watch);
  }
}

/** 對一次已結束的服務行程執行斷言；失敗時附上它的輸出。 */
const checkRun = (run: ServiceRun, body: () => void | Promise<void>): Promise<void> =>
  withOutputOnFailure(() => ({ service: run }), body);

describe('服務進入點的結束碼', () => {
  it.each(['GOVERNANCE_SIGNERS', 'LEDGER_NETWORK_LABEL', 'LEDGER_CHAIN_GENERATION'])(
    '缺 %s：結束碼 3，訊息點名變數、沒有堆疊，資料目錄不建立',
    async (name) => {
      const run = await runService({ [name]: undefined });
      await checkRun(run, () => {
        expect(run.stderr).toContain(`[pinning] 啟動失敗：設定錯誤——${name} 為必填`);
        expect(run.stderr).not.toMatch(/^\s+at /mu);
        expect(run.code).toBe(3);
        expect(existsSync(run.dataDir)).toBe(false);
      });
    },
    60_000,
  );

  it('帳本位址不是由信任根算出的位址：讀取節點身分之前就以結束碼 3 結束，資料目錄不建立', async () => {
    const run = await runService({
      LEDGER_NETWORK_LABEL: 'open4wd-other',
      // 不是合法的身分金鑰：服務若先讀身分會以別的原因失敗。
      BOOTSTRAP_PEER_PRIVKEY: 'not-a-protobuf-private-key',
    });
    await checkRun(run, () => {
      expect(run.stderr).toContain('[pinning] 啟動失敗：設定錯誤——ledger-trust-root-mismatch');
      expect(run.stderr).not.toMatch(/^\s+at /mu);
      expect(run.code).toBe(3);
      expect(existsSync(run.dataDir)).toBe(false);
    });
  }, 60_000);

  it('非預設網路標籤的信任根與它算出的位址通過核對：服務以同一組信任根開始建立帳本節點的儲存', async () => {
    const address = ledgerManifestBlocks({
      governanceSigners: [SIGNER],
      networkLabel: 'open4wd-other',
      chainGeneration: 1,
      rebirthCommitment: null,
    }).address;
    // 帳本節點拿到的信任根若與設定不同，會在建立任何儲存之前以設定錯誤結束。
    const run = await runService(
      { LEDGER_DB_ADDRESS: address, LEDGER_NETWORK_LABEL: 'open4wd-other' },
      { stopWhen: (dataDir) => existsSync(join(dataDir, 'datastore')) },
    );
    await checkRun(run, () => {
      expect(run.stderr).not.toContain('設定錯誤');
      expect(run.code).toBeNull();
      expect(existsSync(join(run.dataDir, 'datastore'))).toBe(true);
    });
  }, 90_000);

  it('資料目錄留有清空進行中的紀錄：結束碼 4，訊息帶 ledger-resync-required 與代碼，紀錄不清除', async () => {
    const chainId = chainIdFromLedgerAddress(ADDRESS);
    const pending = async (dataDir: string, write: boolean): Promise<boolean> => {
      const control = await createLevelCheckpointStorage(
        checkpointStorageDirectory(join(dataDir, 'checkpoints'), chainId),
      );
      try {
        const store = createLedgerLocalResetPendingStore({ storage: control, chainId });
        if (write) await store.set();
        return await store.read();
      } finally {
        await control.close?.();
      }
    };
    const run = await runService(
      {},
      { prepare: async (dataDir) => void (await pending(dataDir, true)) },
    );
    await checkRun(run, async () => {
      expect(run.stderr).toContain(
        '[pinning] 啟動失敗：ledger-resync-required（ledger-local-reset-incomplete）',
      );
      expect(run.stderr).not.toMatch(/^\s+at /mu);
      expect(run.code).toBe(4);
      expect(await pending(run.dataDir, false)).toBe(true);
    });
  }, 60_000);

  // 不是私鑰的 base64；內容帶有可辨識的字樣，用來確認訊息沒有回顯它。
  const NOT_A_KEY = Buffer.from('not-a-key-PRIVATE-MARKER').toString('base64');

  it.each([
    [
      'BOOTSTRAP_PEER_PRIVKEY',
      { BOOTSTRAP_PEER_PRIVKEY: NOT_A_KEY },
      'BOOTSTRAP_PEER_PRIVKEY 不合法',
    ],
    ['LISTEN_WS', { LISTEN_WS: 'not-a-multiaddr' }, 'LISTEN_WS 的第 1 項不合法'],
    ['BOOTSTRAP', { BOOTSTRAP: 'not-a-multiaddr' }, 'BOOTSTRAP 的第 1 項不合法'],
    [
      'CLUSTER_API_URL（帶帳號與密碼）',
      { CLUSTER_API_URL: 'http://operator:PRIVATE-MARKER@127.0.0.1:9094' },
      'CLUSTER_API_URL 不合法：網址不可帶帳號或密碼',
    ],
    [
      'KUBO_API_URL（帶帳號與密碼）',
      { KUBO_API_URL: 'http://operator:PRIVATE-MARKER@127.0.0.1:5001' },
      'KUBO_API_URL 不合法：網址不可帶帳號或密碼',
    ],
    [
      'CLUSTER_API_URL（不是 http 或 https 網址）',
      { CLUSTER_API_URL: 'cluster-PRIVATE-MARKER:9094' },
      'CLUSTER_API_URL 不合法：必須是 http 或 https 網址',
    ],
  ])(
    '%s 不合法：結束碼 3，一行訊息點名變數、沒有堆疊也不含變數內容，資料目錄不建立',
    async (_name, overrides, expected) => {
      const run = await runService(overrides);
      await checkRun(run, () => {
        expect(run.stderr).toContain(`[pinning] 啟動失敗：設定錯誤——${expected}`);
        expect(run.stderr).not.toMatch(/^\s+at /mu);
        expect(run.stderr.trim().split('\n')).toHaveLength(1);
        for (const value of Object.values(overrides)) expect(run.stderr).not.toContain(value);
        expect(run.stderr).not.toContain('PRIVATE-MARKER');
        expect(run.stdout).not.toContain('PRIVATE-MARKER');
        expect(run.code).toBe(3);
        expect(existsSync(run.dataDir)).toBe(false);
      });
    },
    60_000,
  );

  it('DATA_DIR 指向檔案：結束碼 3，一行訊息點名變數、沒有堆疊，那個檔案原封不動', async () => {
    const run = await runService(
      {},
      { prepare: async (dataDir) => writeFileSync(dataDir, 'occupied') },
    );
    await checkRun(run, () => {
      expect(run.stderr).toContain('[pinning] 啟動失敗：設定錯誤——DATA_DIR 不合法');
      expect(run.stderr).not.toMatch(/^\s+at /mu);
      expect(run.stderr.trim().split('\n')).toHaveLength(1);
      expect(run.code).toBe(3);
      expect(statSync(run.dataDir).isFile()).toBe(true);
    });
  }, 60_000);

  it('條目儲存列舉不完而無法判定資料目錄屬於哪一條帳本：結束碼 1，失敗只有一行訊息，說明原因與資料目錄未被改動、不指向重新同步，資料目錄逐檔不變', async () => {
    let before: Record<string, string> = {};
    const run = await runService(
      {},
      {
        prepare: async (dataDir) => {
          // 條目儲存裡有一個檔名不是 CID 的檔：逐筆檢視條目時列舉會失敗。
          const shard = join(dataDir, 'entry-blocks', 'ZZ');
          mkdirSync(shard, { recursive: true });
          writeFileSync(join(shard, 'garbage!!.data'), 'x');
          before = directoryDigest(dataDir);
        },
      },
    );
    await checkRun(run, () => {
      expect(run.stderr).toContain(
        '[pinning] 啟動失敗：ledger-data-undetermined：無法判定資料目錄',
      );
      expect(run.stderr).toContain('屬於哪一條帳本');
      expect(run.stderr).toContain('Unable to decode multibase string');
      expect(run.stderr).toContain('這次啟動沒有改動資料目錄');
      expect(run.stderr).not.toContain('ledger:resync');
      expect(run.stderr).not.toContain('設定錯誤');
      expect(run.stderr).not.toMatch(/^\s+at /mu);
      // 節點身分在帳本節點之前載入：除了沒有設定身分金鑰的提示，只有失敗的那一行。
      expect(run.stderr.trim().split('\n')).toHaveLength(2);
      expect(run.code).toBe(1);
      expect(directoryDigest(run.dataDir)).toEqual(before);
    });
  }, 60_000);

  it('資料目錄留有另一條帳本的條目：結束碼 3，資料目錄逐檔不變；把設定指回資料目錄所屬的帳本後服務照常開啟帳本', async () => {
    // 先在行程內讓一個資料目錄成為一條帳本的 replica：定稿端定稿一代，replica 以簽章鏈
    // 啟動並複寫其後的條目。
    const formerSigner = await peerIdForLabel('main-former');
    const formerRoot = testTrustRoot([formerSigner]);
    // 條目以正式的 admission 規則寫入：服務行程開啟時用同一套規則驗證既有條目。
    const withServiceAdmission = async (
      ...args: Parameters<typeof testNodeConfig>
    ): Promise<Parameters<typeof startLedgerNode>[0]> => {
      const config = { ...(await testNodeConfig(...args)).config };
      delete config.admissionScheme;
      return config;
    };
    const finalizer = await startLedgerNode(
      await withServiceAdmission('main-former', { trustRoot: formerRoot }),
    );
    const scratch = createTestScratchDir('o4wd-pinning-main');
    scratchDirs.push(scratch);
    const dataDir = join(scratch, 'data');
    let formerAddress: string;
    try {
      formerAddress = finalizer.ledger.ledgerAddress;
      await appendTestEvent(finalizer, formerSigner, 'covered by the checkpoint');
      await finalizeTestCheckpoint(finalizer);
      const replica = await startLedgerNode(
        await withServiceAdmission('main-replica', {
          trustRoot: formerRoot,
          ledgerDbAddress: formerAddress,
          dial: [finalizer],
          dataDir,
        }),
      );
      await replica.close();
    } finally {
      await finalizer.close();
    }
    const before = directoryDigest(dataDir);
    expect(Object.keys(before).some((name) => name.startsWith('entry-blocks/'))).toBe(true);

    // 設定指向另一條帳本（預設的測試信任根）。
    const wrong = await runService({}, { dataDir });
    await checkRun(wrong, () => {
      expect(wrong.stderr).toContain('[pinning] 啟動失敗：設定錯誤——ledger-data-other-chain');
      expect(wrong.stderr).toContain(formerAddress);
      expect(wrong.stderr).toContain(ADDRESS);
      expect(wrong.stderr).toContain('ledger:resync');
      expect(wrong.stderr).not.toMatch(/^\s+at /mu);
      expect(wrong.code).toBe(3);
      expect(directoryDigest(dataDir)).toEqual(before);
    });

    // 把設定指回資料目錄所屬的帳本：服務照本機現況開啟帳本。
    const reverted = await runService(
      { LEDGER_DB_ADDRESS: formerAddress, GOVERNANCE_SIGNERS: formerSigner },
      { dataDir, stopWhen: (_dataDir, stdout) => stdout.includes('[pinning] ledger 就緒') },
    );
    await checkRun(reverted, () => {
      expect(reverted.stderr).not.toContain('設定錯誤');
      expect(reverted.stdout).toContain(
        `[pinning] ledger 就緒（address=${formerAddress} start=local`,
      );
      expect(reverted.code).toBeNull();
    });
  }, 180_000);
});

/** 執行中的服務行程。 */
interface RunningService {
  stdout(): string;
  stderr(): string;
  /** 行程已經結束時的說明（結束碼與訊號）；還在執行時為 null。 */
  ended(): string | null;
  /** 終止行程並等它結束。 */
  stop(): Promise<void>;
}

/** 啟動服務行程但不等它結束；設定只來自環境變數。 */
function startService(env: NodeJS.ProcessEnv): RunningService {
  const { child, stdout, stderr, closed, terminate } = spawnService(env);
  return {
    stdout,
    stderr,
    ended: () =>
      child.exitCode === null && child.signalCode === null
        ? null
        : `exitCode=${child.exitCode} signalCode=${child.signalCode}`,
    stop: async () => {
      await terminate();
      await closed;
    },
  };
}

const countOf = (text: string, fragment: string): number => text.split(fragment).length - 1;

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** 以一把測試金鑰簽出管理 API 的 pin 請求 body。 */
function signedPinBody(privateKey: Uint8Array, cid: string): string {
  const signer = publicKeyToPeerId(ed25519.getPublicKey(privateKey));
  const payload = { type: 'pinning-pin', cid, category: 'part', sizeHintBytes: 1024 } as const;
  const timestamp = Date.now();
  const nonce = crypto.getRandomValues(new Uint8Array(Protocol.security.P2P_MESSAGE_NONCE_BYTES));
  const signature = ed25519.sign(buildSignedMessage(payload, timestamp, nonce, signer), privateKey);
  return JSON.stringify({
    payload,
    timestamp,
    nonceHex: bytesToHex(nonce),
    signer,
    signatureHex: bytesToHex(signature),
  });
}

// ── 以下各組共用：行程內的定稿端、服務行程與它的 HTTP 替身 ──
const services: RunningService[] = [];
const stubs: PinningHttpStub[] = [];
let finalizer: LedgerNode | null = null;
afterEach(async () => {
  while (services.length > 0) await services.pop()!.stop();
  while (stubs.length > 0) await stubs.pop()!.close();
  await finalizer?.close();
  finalizer = null;
});

/**
 * 在行程內啟動一個以 ws 監聽的定稿端，作為服務行程以簽章鏈啟動的來源。給 rebornOf 時它是一條
 * 鏈重生後的帳本（世代 2）的第一個節點：沒有任何來源，明示以證明的切點狀態起步。
 */
async function startFinalizer(
  scratch: string,
  label: string,
  rebornOf?: (signer: PeerId) => Promise<RebornLedgerFixture>,
) {
  const privateKey = await libp2pPrivateKeyFromSeed(seedFor(label));
  const signer = publicKeyToPeerId(privateKey.publicKey.raw);
  const reborn = rebornOf === undefined ? null : await rebornOf(signer);
  const node = await startLedgerNode({
    dataDir: join(scratch, 'finalizer'),
    privateKey,
    listen: ['/ip4/127.0.0.1/tcp/0/ws'],
    bootstrap: [],
    relayEnabled: false,
    ...(reborn === null
      ? { trustRoot: testTrustRoot([signer]), genesisTimestamp: 1785168000000 }
      : {
          trustRoot: reborn.trustRoot,
          ledgerDbAddress: reborn.address,
          initialCheckpointProof: reborn.proof,
          initialCheckpointProofBlocks: reborn.blocks(),
          checkpointBootstrap: {
            allowGenesisWithoutSource: true,
            timeoutMs: 600,
            maxMs: 2_000,
            retryMs: 100,
          },
        }),
  });
  finalizer = node;
  const listening = node.libp2p
    .getMultiaddrs()
    .map(String)
    .find((address) => address.includes('/ws'))!;
  const bootstrap = listening.includes('/p2p/') ? listening : `${listening}/p2p/${signer}`;
  return { node, signer, bootstrap, reborn };
}

/** 啟動一個連到自己的 HTTP 替身的服務行程；管理 API 的埠由系統配發。 */
async function launch(options: {
  scratch: string;
  label: string;
  clusterReady: boolean;
  holdPinList?: boolean;
  source: Awaited<ReturnType<typeof startFinalizer>>;
  extraEnv?: NodeJS.ProcessEnv;
}) {
  const stub = await startPinningHttpStub({
    clusterReady: options.clusterReady,
    holdPinList: options.holdPinList ?? false,
  });
  stubs.push(stub);
  const service = startService({
    PATH: process.env['PATH'],
    SystemRoot: process.env['SystemRoot'],
    TEMP: process.env['TEMP'],
    TMP: process.env['TMP'],
    CONFIG_PATH: join(options.scratch, 'no-config.yaml'),
    DATA_DIR: join(options.scratch, options.label),
    LISTEN_WS: '/ip4/127.0.0.1/tcp/0/ws',
    RELAY_ENABLE: 'false',
    PORT: '0',
    METRICS_ENABLE: 'false',
    LEDGER_DB_ADDRESS: options.source.node.ledger.ledgerAddress,
    GENESIS_TIMESTAMP: '1785168000000',
    GOVERNANCE_SIGNERS: options.source.signer,
    LEDGER_NETWORK_LABEL: 'open4wd-test',
    LEDGER_CHAIN_GENERATION: '1',
    BOOTSTRAP: options.source.bootstrap,
    CLUSTER_API_URL: stub.url,
    KUBO_API_URL: stub.url,
    ...options.extraEnv,
  });
  services.push(service);
  const apiUrl = (path: string): string => {
    const port = /api 就緒（port=(\d+)）/u.exec(service.stdout())?.[1];
    return `http://127.0.0.1:${port}${path}`;
  };
  const stats = async (): Promise<Record<string, unknown>> =>
    (await (await fetch(apiUrl('/stats'))).json()) as Record<string, unknown>;
  /**
   * 等到條件成立。服務行程在條件成立之前結束時立即失敗並報出結束碼，不等到逾時。
   *
   * @param what 等待的事（用在失敗訊息）。
   * @param condition 回 true 表示成立。
   * @param timeoutMs 最長等待時間。
   */
  const waitFor = async (
    what: string,
    condition: () => boolean | Promise<boolean>,
    timeoutMs: number,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await condition()) return;
      const ended = service.ended();
      if (ended !== null)
        throw new Error(`服務行程 ${options.label} 在「${what}」之前結束（${ended}）`);
      if (Date.now() > deadline)
        throw new Error(`等待 ${options.label}「${what}」超過 ${timeoutMs} ms`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  /** 等到標準輸出出現一段文字。 */
  const waitForStdout = (text: string, timeoutMs = 90_000): Promise<void> =>
    waitFor(`標準輸出出現 ${text}`, () => service.stdout().includes(text), timeoutMs);
  const output = (): Record<string, ServiceOutputText | string> => ({
    [options.label]: { stdout: service.stdout(), stderr: service.stderr() },
    [`${options.label} 的行程狀態`]: service.ended() ?? '執行中',
    [`${options.label} 的 HTTP 替身最近的請求`]: stub.requests.join('\n'),
  });
  return { stub, service, apiUrl, stats, waitFor, waitForStdout, output };
}

const quotaOf = (stats: Record<string, unknown>) => ({
  total_pinned_count: stats['total_pinned_count'],
  total_size_bytes: stats['total_size_bytes'],
  quota_used_bytes: stats['quota_used_bytes'],
  accepting_pins: stats['accepting_pins'],
});

describe('服務進入點：Cluster 在啟動時尚未就緒', () => {
  it('本機已有檢查點：Cluster 就緒後配額帳重建一次、三件套被 pin，Cluster 現況與配額都和一開始就緒的服務相同；原因不變時每次重試只多一行摘要', async () => {
    // 定稿端定稿一代；服務行程以它為來源由簽章鏈啟動。
    const scratch = createTestScratchDir('o4wd-pinning-main');
    scratchDirs.push(scratch);
    const source = await startFinalizer(scratch, 'main-cluster-finalizer');
    await appendTestEvent(source.node, source.signer, 'covered by the checkpoint');
    const checkpointCid = String(await finalizeTestCheckpoint(source.node));
    const adoptions: CheckpointAdoption[] = [];
    source.node.onCheckpointAdopted((adoption) => adoptions.push(adoption));
    await expect.poll(() => adoptions.map(({ cid }) => cid)).toEqual([checkpointCid]);
    const bundle = [
      checkpointCid,
      adoptions[0]!.checkpoint.derived_state_cid,
      adoptions[0]!.checkpoint.signer_set_cid,
    ].sort();

    const reference = await launch({ scratch, label: 'reference', clusterReady: true, source });
    const late = await launch({ scratch, label: 'late', clusterReady: false, source });
    const done = `[pinning] reconcile 完成 checkpoint=${checkpointCid}`;
    const incomplete = `[pinning] reconcile 未完成 checkpoint=${checkpointCid}`;
    const rebuilt = '[pinning] 配額 block 引用帳已自 Cluster/Kubo 重建（0 筆 pin）';

    await withOutputOnFailure(
      () => ({ ...reference.output(), ...late.output() }),
      async () => {
        // 對照組：Cluster 一開始就緒，第一次嘗試就完成。
        await reference.waitForStdout('[pinning] api 就緒');
        await reference.waitForStdout(`${done}（第 1 次）pinned=3 unpinned=0`);
        expect(reference.service.stderr()).not.toContain('reconcile 未完成');
        expect(reference.service.stderr()).not.toContain('配額帳重建未完成');
        expect(reference.stub.pinnedCids()).toEqual(bundle);

        // Cluster 尚未就緒的服務照常啟動到 api 就緒；配額帳重建不出來，新 pin 停收。
        await late.waitForStdout('[pinning] api 就緒');
        expect(late.service.stderr()).toContain('啟動時無法完整重建配額 block 引用帳');
        expect(late.service.stderr()).toContain('間隔由 2 秒起每次加倍、上限 60 秒');
        expect((await late.stats())['accepting_pins']).toBe(false);
        // 等到至少三次嘗試都沒有完成，Cluster 才轉為就緒。
        await late.waitFor(
          '三次 reconcile 嘗試沒有完成',
          () => countOf(late.service.stderr(), incomplete) >= 3,
          60_000,
        );
        expect(late.stub.pinnedCids()).toEqual([]);
        expect(late.service.stdout()).not.toContain('reconcile 完成');
        expect(late.service.stdout()).not.toContain('已自 Cluster/Kubo 重建');
        const attemptsWhileDown = countOf(late.service.stderr(), incomplete);
        // 原因每一次都相同：各只在第一次輸出，之後每次嘗試只有一行摘要。
        expect(countOf(late.service.stderr(), 'reconcile 準備未完成 checkpoint=')).toBe(1);
        expect(late.service.stderr()).toContain('：配額帳尚未重建：cluster GET /pins');
        expect(countOf(late.service.stderr(), 'reconcile 執行失敗 checkpoint=')).toBe(1);
        // 恢復動作的原因與啟動時相同：只有摘要行。
        expect(countOf(late.service.stderr(), '[pinning] 配額帳重建失敗：')).toBe(0);
        expect(late.service.stderr()).toContain('[pinning] 配額帳重建未完成（第 2 次）');

        late.stub.clusterReady = true;
        await late.waitForStdout(done);
        // 恢復動作與 reconcile 的嘗試都會要求重建：只完成一次。
        expect(countOf(late.service.stdout(), rebuilt)).toBe(1);
        expect(countOf(late.service.stdout(), '已自 Cluster/Kubo 重建')).toBe(1);
        expect(countOf(late.service.stdout(), done)).toBe(1);
        expect(late.service.stdout()).toContain('pinned=3 unpinned=0');
        expect(countOf(late.service.stderr(), incomplete)).toBeGreaterThanOrEqual(
          attemptsWhileDown,
        );
        expect(late.stub.pinnedCids()).toEqual(bundle);
        expect(late.stub.pinnedCids()).toEqual(reference.stub.pinnedCids());
        const lateStats = quotaOf(await late.stats());
        expect(lateStats).toEqual(quotaOf(await reference.stats()));
        expect(lateStats).toMatchObject({ total_pinned_count: 3, accepting_pins: true });
        expect(Number(lateStats.quota_used_bytes)).toBeGreaterThan(0);
      },
    );
  }, 300_000);

  it('本機沒有任何檢查點：Cluster 就緒後服務自行重建配額帳，accepting_pins 轉為 true，管理 API 的 pin 請求通過配額檢查，不需要檢查點也不需要重新啟動', async () => {
    const scratch = createTestScratchDir('o4wd-pinning-main');
    scratchDirs.push(scratch);
    // 來源在線但還沒有任何檢查點：服務以創世為起點開帳本，沒有 reconcile 的嘗試。
    const source = await startFinalizer(scratch, 'main-nocheckpoint-finalizer');
    const requesterKey = new Uint8Array(32).fill(7);
    const requester = publicKeyToPeerId(ed25519.getPublicKey(requesterKey));
    const service = await launch({
      scratch,
      label: 'no-checkpoint',
      clusterReady: false,
      source,
      // 測試以輪詢 /stats 等待狀態：把每個來源位址的限流放寬到不會擋下這些請求。
      extraEnv: { AUTHORIZED_SIGNERS: requester, RATE_LIMIT_CAPACITY: '10000' },
    });
    // 本機與來源都沒有這個作品 CID 的區塊：通過配額檢查之後，請求在搬運內容時逾時。
    const absentCid = workCidOf({
      author: requester,
      content: 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy' as CID,
    });
    const pin = async (): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await fetch(service.apiUrl('/pin'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: signedPinBody(requesterKey, absentCid),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    await withOutputOnFailure(service.output, async () => {
      await service.waitForStdout('[pinning] api 就緒');
      expect(service.service.stdout()).toContain('start=genesis');
      expect(service.service.stderr()).toContain('啟動時無法完整重建配額 block 引用帳');
      expect((await service.stats())['accepting_pins']).toBe(false);
      // 恢復動作依 2 秒、4 秒的間隔各重建一次都沒有完成，下一次在 8 秒之後。
      await service.waitFor(
        '恢復動作的第 3 次沒有完成',
        () =>
          service.service
            .stderr()
            .includes('[pinning] 配額帳重建未完成（第 3 次），8000 ms 後重試'),
        60_000,
      );
      expect(service.service.stderr()).toContain(
        '[pinning] 配額帳重建未完成（第 2 次），4000 ms 後重試',
      );
      // 原因與啟動時相同：不重複輸出。
      expect(countOf(service.service.stderr(), '[pinning] 配額帳重建失敗：')).toBe(0);
      expect(service.stub.listed).toBe(0);

      // Cluster 就緒；配額帳在恢復動作的下一次重建之前仍不可用，pin 請求被配額檢查拒絕。
      service.stub.clusterReady = true;
      expect(await pin()).toEqual({
        status: 507,
        body: { error: 'QUOTA_EXCEEDED', reason: 'accounting-unavailable' },
      });

      // 不送任何檢查點、不重新啟動：服務自行恢復。
      await service.waitFor(
        'accepting_pins 轉為 true',
        async () => (await service.stats())['accepting_pins'] === true,
        60_000,
      );
      expect(service.stub.listed).toBe(1);
      expect(
        countOf(
          service.service.stdout(),
          '[pinning] 配額 block 引用帳已自 Cluster/Kubo 重建（0 筆 pin）',
        ),
      ).toBe(1);
      expect(service.service.stderr()).not.toContain('（第 4 次）');
      const accepted = await pin();
      // 通過配額檢查：內容取不到而逾時，不是配額拒絕。
      expect(accepted).toEqual({ status: 504, body: { error: 'PIN_TIMEOUT' } });
      expect(quotaOf(await service.stats())).toMatchObject({
        total_pinned_count: 0,
        accepting_pins: true,
      });
      // 全程沒有檢查點，也沒有 reconcile 的嘗試。
      expect(service.service.stdout()).not.toContain('reconcile');
      expect(service.service.stderr()).not.toContain('reconcile 未完成');
      expect(service.service.stdout()).not.toContain('checkpoint:');
    });
  }, 300_000);
});

describe('服務進入點：第一次配額帳重建期間的 metrics', () => {
  it('第一次重建還沒結束時 /metrics 回 200、配額帳可用的 gauge 為 0；重建完成後 gauge 為 1', async () => {
    const scratch = createTestScratchDir('o4wd-pinning-main');
    scratchDirs.push(scratch);
    const source = await startFinalizer(scratch, 'main-metrics-finalizer');
    // Cluster 就緒，但 pin 列表在測試放行之前不回應：第一次重建停在列 pin 的步驟。
    const service = await launch({
      scratch,
      label: 'metrics-during-rebuild',
      clusterReady: true,
      holdPinList: true,
      source,
      extraEnv: { METRICS_ENABLE: 'true', METRICS_PORT: '0' },
    });
    const gaugeLine = /^open4wd_pinning_quota_accounting_available (\d+)$/mu;
    const scrape = async (): Promise<{ status: number; available: string | undefined }> => {
      const port = /private metrics 就緒（host=[^ ]+ port=(\d+)）/u.exec(
        service.service.stdout(),
      )?.[1];
      const response = await fetch(`http://127.0.0.1:${port}/metrics`);
      return { status: response.status, available: gaugeLine.exec(await response.text())?.[1] };
    };

    await withOutputOnFailure(service.output, async () => {
      await service.waitForStdout('[pinning] private metrics 就緒', 150_000);
      // listener 開始監聽時第一次重建還沒有結束：沒有完成的記錄，也沒有啟動時重建失敗的警告。
      expect(service.service.stdout()).not.toContain('已自 Cluster/Kubo 重建');
      expect(service.service.stderr()).not.toContain('啟動時無法完整重建配額 block 引用帳');
      expect(await scrape()).toEqual({ status: 200, available: '0' });

      service.stub.releasePinList();
      await service.waitFor(
        '配額帳可用的 gauge 轉為 1',
        async () => (await scrape()).available === '1',
        60_000,
      );
      expect(
        countOf(
          service.service.stdout(),
          '[pinning] 配額 block 引用帳已自 Cluster/Kubo 重建（0 筆 pin）',
        ),
      ).toBe(1);
    });
  }, 300_000);
});

describe('服務進入點：DMCA 案卷儲存的位置', () => {
  it('DMCA_NOTICE_STORE 指到資料目錄以外：案卷儲存建立在那裡，資料目錄下沒有 dmca-notices', async () => {
    const scratch = createTestScratchDir('o4wd-pinning-main');
    scratchDirs.push(scratch);
    const source = await startFinalizer(scratch, 'main-dmca-finalizer');
    const noticeStore = join(scratch, 'shared', 'notices');
    const service = await launch({
      scratch,
      label: 'dmca-notice-store',
      clusterReady: true,
      source,
      extraEnv: {
        DMCA_ENABLE: 'true',
        DMCA_ADMIN_TOKEN: 'test-admin-token-'.padEnd(48, '0'),
        DMCA_NOTICE_STORE: noticeStore,
      },
    });
    await withOutputOnFailure(service.output, async () => {
      await service.waitForStdout('[pinning] api 就緒');
      expect(existsSync(join(noticeStore, 'CURRENT'))).toBe(true);
      const dataDir = join(scratch, 'dmca-notice-store');
      expect(readdirSync(dataDir)).toContain('entry-blocks');
      expect(existsSync(join(dataDir, 'dmca-notices'))).toBe(false);
    });
  }, 300_000);
});

/** 向系統要一個目前沒有被占用的本機埠。 */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port was assigned');
  return address.port;
}

/** 把 bundle 的文字寫成暫存目錄裡的檔案。 */
function writeBundle(scratch: string, name: string, text: string): string {
  const path = join(scratch, name);
  writeFileSync(path, text, 'utf8');
  return path;
}

/** 目錄樹內的檔案數；目錄不存在時為 0。 */
function fileCount(directory: string): number {
  if (!existsSync(directory)) return 0;
  return readdirSync(directory, { withFileTypes: true, recursive: true }).filter((entry) =>
    entry.isFile(),
  ).length;
}

/** 世代 2 的服務設定：帶來源檢查點證明的兩項設定，不帶 GENESIS_TIMESTAMP。 */
function rebornServiceEnv(
  reborn: RebornLedgerFixture,
  bundlePath: string,
): Record<string, string | undefined> {
  return {
    LEDGER_DB_ADDRESS: reborn.address,
    GOVERNANCE_SIGNERS: reborn.trustRoot.governanceSigners.join(','),
    LEDGER_CHAIN_GENERATION: '2',
    GENESIS_TIMESTAMP: undefined,
    LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: bundlePath,
    LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: reborn.proof.commitment,
  };
}

describe('服務進入點：世代與 GENESIS_TIMESTAMP、來源檢查點證明兩項設定的對應', () => {
  const generationTwoAddress = ledgerManifestBlocks({
    governanceSigners: [SIGNER],
    networkLabel: 'open4wd-test',
    chainGeneration: 2,
    rebirthCommitment: 'a'.repeat(64),
  }).address;
  const generationTwo = {
    LEDGER_DB_ADDRESS: generationTwoAddress,
    LEDGER_CHAIN_GENERATION: '2',
    GENESIS_TIMESTAMP: undefined,
    LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: './absent-bundle.json',
    LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: 'a'.repeat(64),
  };

  it.each([
    [
      '世代 2 而設定了 GENESIS_TIMESTAMP',
      { ...generationTwo, GENESIS_TIMESTAMP: '1785168000000' },
      'GENESIS_TIMESTAMP 不得設定',
    ],
    [
      '世代 2 而沒有設定 bundle 路徑',
      { ...generationTwo, LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: undefined },
      'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH 為必填',
    ],
    [
      '世代 2 而 commitment 是空白',
      { ...generationTwo, LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: '  ' },
      'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT 為必填',
    ],
    [
      '世代 2 而 commitment 不是 64 個小寫十六進位字元',
      { ...generationTwo, LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: 'A'.repeat(64) },
      'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT 不合法',
    ],
    [
      '世代 1 而設定了 bundle 路徑',
      { LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH: './absent-bundle.json' },
      'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH 不得設定',
    ],
    [
      '世代 1 而設定了 commitment',
      { LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: 'a'.repeat(64) },
      'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT 不得設定',
    ],
  ])(
    '%s：結束碼 3，一行訊息點名變數、沒有堆疊，資料目錄不建立',
    async (_title, overrides, expected) => {
      const run = await runService(overrides);
      await checkRun(run, () => {
        expect(run.stderr).toContain(`[pinning] 啟動失敗：設定錯誤——${expected}`);
        expect(run.stderr).not.toMatch(/^\s+at /mu);
        expect(run.stderr.trim().split('\n')).toHaveLength(1);
        expect(run.stdout).not.toContain('identity 就緒');
        expect(run.code).toBe(3);
        expect(existsSync(run.dataDir)).toBe(false);
      });
    },
    60_000,
  );

  it('世代 2、帳本位址不是由信任根算出的位址、bundle 檔也不存在：回報位址不符，不回報 bundle', async () => {
    const run = await runService({ ...generationTwo, LEDGER_DB_ADDRESS: ADDRESS });
    await checkRun(run, () => {
      expect(run.stderr).toContain('[pinning] 啟動失敗：設定錯誤——ledger-trust-root-mismatch');
      expect(run.stderr).not.toContain('ledger-initial-checkpoint');
      expect(run.stderr.trim().split('\n')).toHaveLength(1);
      expect(run.code).toBe(3);
      expect(existsSync(run.dataDir)).toBe(false);
    });
  }, 60_000);

  it('世代 2、設定相符而 bundle 檔不存在：讀取節點身分之前就以結束碼 3 結束，一行訊息帶固定代碼與原因，資料目錄不建立', async () => {
    const run = await runService({
      ...generationTwo,
      // 不是合法的身分金鑰：服務若先讀身分會以別的原因失敗。
      BOOTSTRAP_PEER_PRIVKEY: 'not-a-protobuf-private-key',
    });
    await checkRun(run, () => {
      expect(run.stderr).toContain(
        '[pinning] 啟動失敗：設定錯誤——ledger-initial-checkpoint-bundle-invalid（file-unreadable）：LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH 指向的來源檢查點證明 bundle 讀不到（ENOENT）；這次啟動沒有建立任何儲存，資料目錄維持原狀',
      );
      expect(run.stderr).not.toContain('absent-bundle');
      expect(run.stderr).not.toMatch(/^\s+at /mu);
      expect(run.stderr.trim().split('\n')).toHaveLength(1);
      expect(run.code).toBe(3);
      expect(existsSync(run.dataDir)).toBe(false);
    });
  }, 60_000);
});

describe('服務進入點：來源檢查點證明 bundle 的錯誤先於資料目錄的判定', () => {
  it('資料目錄留有另一條帳本的條目：四種 bundle 錯誤各以自己的固定代碼結束（結束碼 3），資料目錄逐檔不變；bundle 與設定相符時才回報另一條帳本', async () => {
    // 先在行程內讓一個資料目錄成為一條世代 1 帳本的 replica。
    const formerSigner = await peerIdForLabel('main-reborn-former');
    const formerRoot = testTrustRoot([formerSigner]);
    const withServiceAdmission = async (
      ...args: Parameters<typeof testNodeConfig>
    ): Promise<Parameters<typeof startLedgerNode>[0]> => {
      const config = { ...(await testNodeConfig(...args)).config };
      delete config.admissionScheme;
      return config;
    };
    const former = await startLedgerNode(
      await withServiceAdmission('main-reborn-former', { trustRoot: formerRoot }),
    );
    const scratch = createTestScratchDir('o4wd-pinning-main');
    scratchDirs.push(scratch);
    const dataDir = join(scratch, 'data');
    let formerAddress: string;
    try {
      formerAddress = former.ledger.ledgerAddress;
      await appendTestEvent(former, formerSigner, 'covered by the checkpoint');
      await finalizeTestCheckpoint(former);
      const replica = await startLedgerNode(
        await withServiceAdmission('main-reborn-replica', {
          trustRoot: formerRoot,
          ledgerDbAddress: formerAddress,
          dial: [former],
          dataDir,
        }),
      );
      await replica.close();
    } finally {
      await former.close();
    }
    const before = directoryDigest(dataDir);
    expect(Object.keys(before).some((name) => name.startsWith('entry-blocks/'))).toBe(true);

    // 新鏈（世代 2）的信任根與它的來源檢查點證明。
    const signer = await peerIdForLabel('main-reborn-codes');
    const other = await peerIdForLabel('main-reborn-codes-other');
    const reborn = await rebornLedgerFixture([signer]);
    const good = writeBundle(scratch, 'bundle.json', reborn.bundleText);
    const wire = JSON.parse(reborn.bundleText) as { blocks: unknown[] };
    const truncated = writeBundle(
      scratch,
      'bundle-missing-block.json',
      JSON.stringify({ ...wire, blocks: wire.blocks.slice(1) }),
    );
    const otherRoot = { ...reborn.trustRoot, governanceSigners: [other] };
    const laterRoot = { ...reborn.trustRoot, chainGeneration: 3 };

    const cases: [string, Record<string, string | undefined>][] = [
      [
        'ledger-initial-checkpoint-bundle-invalid（verification-failed）',
        rebornServiceEnv(reborn, truncated),
      ],
      [
        'ledger-initial-checkpoint-bundle-invalid（not-json）',
        rebornServiceEnv(reborn, writeBundle(scratch, 'bundle-not-json.json', '{"version":1,')),
      ],
      [
        'ledger-initial-checkpoint-commitment-mismatch',
        {
          ...rebornServiceEnv(reborn, good),
          LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: 'c'.repeat(64),
          LEDGER_DB_ADDRESS: ledgerManifestBlocks({
            ...reborn.trustRoot,
            rebirthCommitment: 'c'.repeat(64),
          }).address,
        },
      ],
      [
        'ledger-initial-checkpoint-signers-mismatch',
        {
          ...rebornServiceEnv(reborn, good),
          GOVERNANCE_SIGNERS: other,
          LEDGER_DB_ADDRESS: ledgerManifestBlocks(otherRoot).address,
        },
      ],
      [
        'ledger-initial-checkpoint-target-mismatch',
        {
          ...rebornServiceEnv(reborn, good),
          LEDGER_CHAIN_GENERATION: '3',
          LEDGER_DB_ADDRESS: ledgerManifestBlocks(laterRoot).address,
        },
      ],
    ];
    for (const [expected, overrides] of cases) {
      const run = await runService(overrides, { dataDir });
      await checkRun(run, () => {
        expect(run.stderr).toContain(`[pinning] 啟動失敗：設定錯誤——${expected}`);
        expect(run.stderr).not.toContain('ledger-data-other-chain');
        expect(run.stderr).not.toMatch(/^\s+at /mu);
        // bundle 的核對排在節點身分之前：失敗只有這一行。
        expect(run.stderr.trim().split('\n')).toHaveLength(1);
        expect(run.stdout).not.toContain('identity 就緒');
        expect(run.code).toBe(3);
        expect(directoryDigest(dataDir)).toEqual(before);
      });
    }

    // bundle 與設定相符：接著才是資料目錄的判定。
    const matching = await runService(rebornServiceEnv(reborn, good), { dataDir });
    await checkRun(matching, () => {
      expect(matching.stderr).toContain('[pinning] 啟動失敗：設定錯誤——ledger-data-other-chain');
      expect(matching.stderr).toContain(formerAddress);
      expect(matching.stderr).toContain(reborn.address);
      expect(matching.stderr).not.toContain('ledger-initial-checkpoint');
      expect(matching.stdout).toContain('identity 就緒');
      expect(matching.code).toBe(3);
      expect(directoryDigest(dataDir)).toEqual(before);
    });
  }, 300_000);
});

describe('服務進入點：鏈重生後的帳本（世代 2）以來源檢查點證明為起算點經簽章鏈啟動', () => {
  const REQUESTER_KEY = new Uint8Array(32).fill(21);
  const STRANGER_KEY = new Uint8Array(32).fill(22);
  const requester = publicKeyToPeerId(ed25519.getPublicKey(REQUESTER_KEY)) as PeerId;
  // 切點狀態的黑名單裡的一個 CID；任何節點都沒有它的內容。
  const BLOCKED_CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy' as CID;

  /** 切點狀態：requester 的信譽分數過門檻，黑名單有一個 CID，derivedAt 是固定值。 */
  const rebornOf = (signer: PeerId): Promise<RebornLedgerFixture> =>
    rebornLedgerFixture([signer], (base) => ({
      ...base,
      derivedAt: 1_700_000_000_000,
      reputation: { ...base.reputation, scores: new Map([[requester, 900]]) },
      moderation: { ...base.moderation, blacklist: new Set([BLOCKED_CID]) },
    }));

  it('首個檢查點之前服務讀到的是切點狀態；新鏈的首個檢查點被採納並自動 pin；晚加入的服務由該檢查點啟動；沒有 bundle 的節點經 bitswap 向服務取得全部證明區塊', async () => {
    const scratch = createTestScratchDir('o4wd-pinning-main');
    scratchDirs.push(scratch);
    const source = await startFinalizer(scratch, 'main-reborn-finalizer', rebornOf);
    const reborn = source.reborn!;
    const bundlePath = writeBundle(scratch, 'bundle.json', reborn.bundleText);
    const port = await freePort();
    const env = {
      ...rebornServiceEnv(reborn, bundlePath),
      // 只認信譽分數：白名單是空的。
      REPUTATION_THRESHOLD: '500',
      RATE_LIMIT_CAPACITY: '10000',
      SIGNER_RATE_LIMIT_CAPACITY: '10000',
    };
    const first = await launch({
      scratch,
      label: 'reborn-first',
      clusterReady: true,
      source,
      extraEnv: { ...env, LISTEN_WS: `/ip4/127.0.0.1/tcp/${port}/ws` },
    });
    const pin = async (key: Uint8Array): Promise<{ status: number; error: unknown }> => {
      const response = await fetch(first.apiUrl('/pin'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: signedPinBody(key, BLOCKED_CID),
      });
      const body = (await response.json()) as Record<string, unknown>;
      return { status: response.status, error: body['error'] };
    };

    await withOutputOnFailure(first.output, async () => {
      await first.waitForStdout('[pinning] api 就緒');
      // 來源在線、還沒有檢查點：以證明的切點狀態開庫。
      expect(first.service.stdout()).toContain(
        `[pinning] ledger 就緒（address=${reborn.address} start=genesis）`,
      );
      expect(first.service.stderr()).not.toContain('設定錯誤');
      expect(first.service.stdout()).not.toContain('reconcile');

      // 首個檢查點之前：信譽分數與黑名單都取自切點狀態。requester 只靠切點狀態裡的信譽分數通過
      // 授權，接著被切點狀態的黑名單擋下；沒有信譽分數的簽署者不通過授權。
      await first.waitFor(
        '授權讀到切點狀態的信譽分數',
        async () => (await pin(REQUESTER_KEY)).error === 'BLACKLISTED',
        30_000,
      );
      expect(await pin(REQUESTER_KEY)).toEqual({ status: 403, error: 'BLACKLISTED' });
      expect(await pin(STRANGER_KEY)).toEqual({ status: 403, error: 'NOT_AUTHORIZED' });
      expect(first.stub.pinnedCids()).toEqual([]);

      // 新鏈的首個檢查點：服務採納後自動 pin 三件套，證明區塊不因屬於證明而被 pin。
      await appendTestEvent(source.node, source.signer, 'first event of the new chain');
      const checkpointCid = String(await finalizeTestCheckpoint(source.node));
      const adoptions: CheckpointAdoption[] = [];
      source.node.onCheckpointAdopted((adoption) => adoptions.push(adoption));
      await expect.poll(() => adoptions.map(({ cid }) => cid)).toEqual([checkpointCid]);
      expect(adoptions[0]!.checkpoint.previous_checkpoint_cid).toBeNull();
      const triple = [
        checkpointCid,
        adoptions[0]!.checkpoint.derived_state_cid,
        adoptions[0]!.checkpoint.signer_set_cid,
      ].sort();
      await first.waitForStdout(
        `[pinning] reconcile 完成 checkpoint=${checkpointCid}（第 1 次）pinned=3 unpinned=0`,
      );
      expect(first.stub.pinnedCids()).toEqual(triple);
      expect(first.service.stderr()).not.toContain('reconcile 未完成');
      // 採納之後授權與黑名單照舊（檢查點的狀態承接切點狀態）。
      expect(await pin(REQUESTER_KEY)).toEqual({ status: 403, error: 'BLACKLISTED' });
      expect(await pin(STRANGER_KEY)).toEqual({ status: 403, error: 'NOT_AUTHORIZED' });

      // 晚加入的服務：全新資料目錄，由新鏈的最新檢查點啟動。
      const late = await launch({
        scratch,
        label: 'reborn-late',
        clusterReady: true,
        source,
        extraEnv: env,
      });
      await withOutputOnFailure(late.output, async () => {
        await late.waitForStdout('[pinning] api 就緒');
        expect(late.service.stdout()).toContain(
          `[pinning] ledger 就緒（address=${reborn.address} start=checkpoint:${checkpointCid}）`,
        );
        await late.waitForStdout(
          `[pinning] reconcile 完成 checkpoint=${checkpointCid}（第 1 次）pinned=3 unpinned=0`,
        );
        expect(late.stub.pinnedCids()).toEqual(triple);
      });
      await late.service.stop();

      // 沒有 bundle 的節點（另一條世代 1 帳本的節點）只連到第一個服務行程。定稿端與晚加入的服務
      // 都已關閉，持有證明區塊的只剩這個服務行程。
      await source.node.close();
      const fetcherSigner = await peerIdForLabel('main-reborn-fetcher');
      const fetcher = await startLedgerNode(
        (await testNodeConfig('main-reborn-fetcher', { trustRoot: testTrustRoot([fetcherSigner]) }))
          .config,
      );
      try {
        await fetcher.libp2p.dial(multiaddr(`/ip4/127.0.0.1/tcp/${port}/ws`), {
          signal: AbortSignal.timeout(20_000),
        });
        expect(fetcher.libp2p.getPeers()).toHaveLength(1);
        const expected = reborn.blocks();
        expect(expected.size).toBeGreaterThan(0);
        for (const [cid, bytes] of expected) {
          const fetched = await fetcher.transferBlocks.get(cid, 20_000);
          expect(fetched === null ? null : Buffer.from(fetched).equals(Buffer.from(bytes))).toBe(
            true,
          );
        }
      } finally {
        await fetcher.close();
      }
    });
  }, 300_000);

  it('時限內沒有任何來源回答：不開帳本，以結束碼 1 結束，一行訊息帶固定代碼；條目儲存沒有條目', async () => {
    const signer = await peerIdForLabel('main-reborn-nosource');
    const reborn = await rebornLedgerFixture([signer]);
    const scratch = createTestScratchDir('o4wd-pinning-main');
    scratchDirs.push(scratch);
    const bundlePath = writeBundle(scratch, 'bundle.json', reborn.bundleText);
    // 沒有設定 BOOTSTRAP：服務等到以簽章鏈啟動的時限後結束。
    const run = await runService(rebornServiceEnv(reborn, bundlePath));
    await checkRun(run, () => {
      expect(run.stderr).toContain(
        '[pinning] 啟動失敗：以簽章鏈啟動失敗（ledger-checkpoint-bootstrap-no-source，可重試）——帳本未開啟',
      );
      expect(run.stderr).not.toContain('設定錯誤');
      expect(run.stderr).not.toMatch(/^\s+at /mu);
      expect(run.stdout).not.toContain('ledger 就緒');
      expect(run.code).toBe(1);
      expect(fileCount(join(run.dataDir, 'entry-blocks'))).toBe(0);
      expect(existsSync(join(run.dataDir, 'orbitdb'))).toBe(false);
      // 證明區塊已寫入內容儲存。
      expect(fileCount(join(run.dataDir, 'ledger-blocks'))).toBeGreaterThanOrEqual(
        reborn.blockCids.length,
      );
    });
  }, 180_000);
});
