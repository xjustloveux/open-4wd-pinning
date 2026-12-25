/**
 * 帳本節點對測共用的建構工具：零工作量 admission scheme、確定性金鑰、@libp2p/memory 傳輸的節點
 * 設定、共用的可調時鐘、最小合法事件與單一簽署者的檢查點定稿。暫存資料目錄由呼叫端在測試結束時
 * 以 {@link removeTestDataDirs} 清除。
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { memory } from '@libp2p/memory';
import {
  createBlockAccess,
  ledgerManifestBlocks,
  libp2pPrivateKeyFromSeed,
  Protocol,
  publicKeyToPeerId,
  type ApplierRegistry,
  serializeInitialCheckpointProofBundle,
  type BlockAccess,
  type CID,
  type DerivedState,
  type InitialCheckpointProof,
  type LedgerTrustRoot,
  type Open4wdLedgerOptions,
  type PeerId,
} from '../core';
import { makeInitialCheckpointProofBundleFixture } from '../scripts/initial-checkpoint-proof-bundle.test-support';
import { createTestScratchDir } from '../scripts/test-scratch.test-support';
import type { LedgerNode, LedgerNodeCheckpointBootstrap, LedgerNodeConfig } from './ledger-node';

/**
 * 零工作量 admission scheme（baseBits/maxExtraBits＝0 ⇒ requiredBits 恆 0）：PoW 立即完成。
 * 同一帳本的節點須傳同值；省略的節點以 Admission v1 驗證，拒收對方的條目。
 */
export const TEST_ADMISSION_SCHEME: NonNullable<LedgerNodeConfig['admissionScheme']> = {
  version: 1,
  baseBits: 0,
  sizeUnitBytes: Protocol.ledger.LEDGER_ADMISSION_SIZE_UNIT_BYTES,
  maxExtraBits: 0,
  nonceBytes: Protocol.ledger.LEDGER_ADMISSION_NONCE_BYTES,
};

/** 測試帳本的網路標籤。 */
export const TEST_NETWORK_LABEL = 'open4wd-test';

/** 世代大於 1 的測試信任根省略 commitment 時使用的值。 */
export const TEST_REBIRTH_COMMITMENT = 'ab'.repeat(32);

/** 縮短的以簽章鏈啟動時限：找不到來源的案例不必等協定預設的時限。 */
export const TEST_CHECKPOINT_BOOTSTRAP: LedgerNodeCheckpointBootstrap = {
  timeoutMs: 4_000,
  maxMs: 20_000,
  retryMs: 200,
};

const HOUR_MS = 3_600_000;

/** 多個節點共用的可調時鐘；檢查點的間隔條件以它推進。 */
export interface TestClock {
  now(): number;
  advanceHours(hours: number): void;
}

/**
 * 建立以目前時間為起點的共用時鐘。
 *
 * @returns 可推進的時鐘。
 */
export function createTestClock(): TestClock {
  let offset = 0;
  return {
    now: () => Date.now() + offset,
    advanceHours: (hours) => {
      offset += hours * HOUR_MS;
    },
  };
}

/**
 * 由 label 推導 32 位元組種子：整個 label 的 FNV-1a 雜湊逐位元組展開，不同 label 得到不同金鑰。
 *
 * @param label 節點標籤。
 * @returns 確定性種子。
 */
export function seedFor(label: string): Uint8Array {
  const seed = new Uint8Array(32);
  let hash = 0x811c9dc5;
  for (let i = 0; i < label.length; i++) {
    hash = Math.imul(hash ^ label.charCodeAt(i), 0x01000193) >>> 0;
  }
  for (let i = 0; i < seed.length; i++) {
    hash = Math.imul(hash ^ (hash >>> 13), 0x01000193) >>> 0;
    seed[i] = hash & 0xff;
  }
  return seed;
}

/**
 * 由 label 推導節點的 PeerId。
 *
 * @param label 節點標籤。
 * @returns 該節點金鑰對應的 PeerId。
 */
export async function peerIdForLabel(label: string): Promise<PeerId> {
  const privateKey = await libp2pPrivateKeyFromSeed(seedFor(label));
  return publicKeyToPeerId(privateKey.publicKey.raw);
}

/**
 * 測試帳本的信任根。
 *
 * @param signers 治理簽署者。
 * @param overrides 覆寫網路標籤、世代或 commitment；省略 commitment 時世代 1 為 null，其餘為固定值。
 * @returns 信任根。
 */
export function testTrustRoot(
  signers: readonly PeerId[],
  overrides: Partial<Omit<LedgerTrustRoot, 'governanceSigners'>> = {},
): LedgerTrustRoot {
  const chainGeneration = overrides.chainGeneration ?? 1;
  return {
    governanceSigners: [...signers],
    networkLabel: overrides.networkLabel ?? TEST_NETWORK_LABEL,
    chainGeneration,
    rebirthCommitment:
      overrides.rebirthCommitment ?? (chainGeneration === 1 ? null : TEST_REBIRTH_COMMITMENT),
  };
}

/**
 * 由信任根算出帳本位址。
 *
 * @param trustRoot 信任根。
 * @returns 帳本位址。
 */
export function addressOf(trustRoot: LedgerTrustRoot): string {
  return ledgerManifestBlocks(trustRoot).address;
}

/** 一條鏈重生後的測試帳本：信任根、位址，以及它的來源檢查點證明。 */
export interface RebornLedgerFixture {
  /** 世代 2 的信任根：治理簽署者與 commitment 就是證明的目標簽署者與 commitment。 */
  readonly trustRoot: LedgerTrustRoot;
  /** 由信任根算出的帳本位址。 */
  readonly address: string;
  /** 來源檢查點證明的描述。 */
  readonly proof: InitialCheckpointProof;
  /** 證明的切點狀態。 */
  readonly state: DerivedState;
  /** bundle 檔的文字內容。 */
  readonly bundleText: string;
  /** 證明區塊的 CID。 */
  readonly blockCids: readonly CID[];
  /** 取一份新的區塊 Map；帳本節點寫入內容儲存後會把交來的 Map 清空，所以每個節點各取一份。 */
  blocks(): Map<CID, Uint8Array>;
}

/**
 * 建立一條鏈重生後的測試帳本（世代 2）。
 *
 * @param signers 新鏈的治理簽署者。
 * @param state 改寫切點狀態；省略時各域皆空。
 * @param extraHeadPaddingBytes 來源檢查點另外帶的 log head 的填充長度，用來做出較大的 bundle。
 * @returns 信任根、位址與來源檢查點證明。
 */
export async function rebornLedgerFixture(
  signers: readonly PeerId[],
  state?: (base: DerivedState) => DerivedState,
  extraHeadPaddingBytes?: readonly number[],
): Promise<RebornLedgerFixture> {
  const fixture = await makeInitialCheckpointProofBundleFixture({
    targetSigners: signers,
    ...(state === undefined ? {} : { state }),
    ...(extraHeadPaddingBytes === undefined ? {} : { extraHeadPaddingBytes }),
  });
  const trustRoot = testTrustRoot(signers, {
    networkLabel: fixture.proof.sourceNetworkLabel,
    chainGeneration: fixture.proof.targetChainGeneration,
    rebirthCommitment: fixture.proof.commitment,
  });
  return {
    trustRoot,
    address: addressOf(trustRoot),
    proof: fixture.proof,
    state: fixture.state,
    bundleText: serializeInitialCheckpointProofBundle(fixture.bundle),
    blockCids: [...fixture.blocks.keys()],
    blocks: () => new Map(fixture.blocks),
  };
}

const createdDataDirs: string[] = [];

/**
 * 建立一個暫存資料目錄並登記待清除。
 *
 * @param label 目錄名稱中的節點標籤。
 * @returns 目錄路徑。
 */
export function createTestDataDir(label: string): string {
  const path = createTestScratchDir(`o4wd-ledger-${label}`);
  createdDataDirs.push(path);
  return path;
}

/** 清除本模組建立的全部暫存資料目錄；節點必須已關閉。 */
export function removeTestDataDirs(): void {
  let failure: unknown;
  let failed = false;
  while (createdDataDirs.length > 0) {
    try {
      rmSync(createdDataDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      // 其餘目錄照樣清除，最後回報第一個失敗。
      if (!failed) failure = error;
      failed = true;
    }
  }
  if (failed) throw failure;
}

/**
 * 目錄樹的逐檔摘要：每個檔案的相對路徑對應內容的 SHA-256，空目錄以結尾的斜線記錄。兩次摘要相等
 * 表示檔案清單與每個檔案的內容都相同。
 *
 * @param root 目錄。
 * @returns 相對路徑（以 `/` 分隔，依字串排序）到雜湊的對照。
 */
export function directoryDigest(root: string): Record<string, string> {
  const digest: Record<string, string> = {};
  const entries = readdirSync(root, { withFileTypes: true, recursive: true });
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name);
    const name = relative(root, path).replaceAll('\\', '/');
    if (entry.isDirectory()) digest[`${name}/`] = '';
    else digest[name] = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  return Object.fromEntries(Object.entries(digest).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** {@link testNodeConfig} 的選項。 */
export interface TestNodeOptions {
  /** 帳本的信任根。 */
  readonly trustRoot: LedgerTrustRoot;
  /** 既有帳本位址；省略＝以名稱建立帳本。 */
  readonly ledgerDbAddress?: string;
  /** 帳本開啟前先連線的節點（以簽章鏈啟動時的來源）。 */
  readonly dial?: readonly LedgerNode[];
  /** 共用時鐘。 */
  readonly clock?: TestClock;
  /** 只有這個節點具備的 reducer。 */
  readonly registry?: ApplierRegistry;
  /** 以簽章鏈啟動的調整；省略時用縮短的時限。 */
  readonly checkpointBootstrap?: LedgerNodeCheckpointBootstrap;
  /** 沿用既有資料目錄（重新啟動同一個節點）。 */
  readonly dataDir?: string;
  /** 鏈重生後的帳本：帶它的來源檢查點證明與一份新的區塊。 */
  readonly reborn?: RebornLedgerFixture;
}

/** 節點設定與它的 PeerId。 */
export interface TestNodeSetup {
  readonly config: LedgerNodeConfig;
  readonly peerId: PeerId;
}

/**
 * 建立以 @libp2p/memory 傳輸互連的節點設定。@libp2p/memory 位址不被 bootstrap discovery 的位址
 * matcher 收錄，連線由 dial 選項（帳本開啟前）或測試顯式 dial 建立。
 *
 * @param label 節點標籤（決定金鑰、監聽位址與資料目錄名）。
 * @param options 信任根、帳本位址與其餘調整。
 * @returns 節點設定與 PeerId。
 */
export async function testNodeConfig(
  label: string,
  options: TestNodeOptions,
): Promise<TestNodeSetup> {
  const privateKey = await libp2pPrivateKeyFromSeed(seedFor(label));
  const peerId = publicKeyToPeerId(privateKey.publicKey.raw);
  const dial = options.dial ?? [];
  const clock = options.clock;
  const config: LedgerNodeConfig = {
    dataDir: options.dataDir ?? createTestDataDir(label),
    privateKey,
    listen: [`/memory/o4wd-ledger-${label}`],
    bootstrap: [],
    relayEnabled: false,
    trustRoot: options.trustRoot,
    extraTransports: [memory()],
    admissionScheme: TEST_ADMISSION_SCHEME,
    checkpointStartupScanTimeoutMs: 500,
    checkpointBootstrap: options.checkpointBootstrap ?? TEST_CHECKPOINT_BOOTSTRAP,
    ...(clock === undefined ? {} : { now: () => clock.now() }),
    ...(options.ledgerDbAddress === undefined ? {} : { ledgerDbAddress: options.ledgerDbAddress }),
    ...(options.registry === undefined ? {} : { registry: options.registry }),
    ...(options.reborn === undefined
      ? {}
      : {
          initialCheckpointProof: options.reborn.proof,
          initialCheckpointProofBlocks: options.reborn.blocks(),
        }),
    ...(dial.length === 0
      ? {}
      : {
          beforeLedgerOpen: async (libp2p) => {
            for (const peer of dial)
              await libp2p.dial(peer.libp2p.getMultiaddrs()[0]!, {
                signal: AbortSignal.timeout(10_000),
              });
          },
        }),
  };
  return { config, peerId };
}

type LedgerEventBase = Parameters<NonNullable<Open4wdLedgerOptions['validateIncoming']>>[0];
type ContentCid = Awaited<ReturnType<BlockAccess['putDagCbor']>>;

/** `ugc-maintenance`：型別目錄中欄位最少的單簽事件（payer 須等於簽署者、burnAmount 允許 0n）。 */
interface TestUgcMaintenanceEvent extends LedgerEventBase {
  readonly type: 'ugc-maintenance';
  readonly cid: ContentCid;
  readonly payer: PeerId;
  readonly burnAmount: bigint;
  readonly reason: 'retire' | 'renew' | 'unretire';
}

/**
 * 以節點自己的身分附加一筆最小合法事件。
 *
 * @param node 寫入的節點。
 * @param peerId 該節點的 PeerId。
 * @param payload 讓各筆事件內容不同的文字。
 */
export async function appendTestEvent(
  node: LedgerNode,
  peerId: PeerId,
  payload = 'ledger test payload',
): Promise<void> {
  const blocks = createBlockAccess(node.ipfs);
  const cid = await blocks.putDagCbor(new TextEncoder().encode(payload));
  const result = await node.ledger.appendEvent<TestUgcMaintenanceEvent>({
    type: 'ugc-maintenance',
    cid,
    payer: peerId,
    burnAmount: 0n,
    reason: 'renew',
  });
  if (!result.ok) throw result.error;
}

/**
 * 節點目前的 log heads（排序後）；用來比對兩個節點是否複寫到同一個 frontier。
 *
 * @param node 帳本節點。
 * @returns 排序後的 heads。
 */
export async function headsOf(node: LedgerNode): Promise<string[]> {
  return [...(await node.ledger.getLatestLogHeads())].sort();
}

/**
 * 以單一治理簽署者定稿一個檢查點（quorum 為 1，提案即定稿）。啟動期的檢查點對帳尚未完成時提案
 * 會被擋下，故重試到成功或逾時。
 *
 * @param node 治理簽署者所在的節點。
 * @param timeoutMs 重試的總時限。
 * @returns 定稿的檢查點 CID。
 */
export async function finalizeTestCheckpoint(node: LedgerNode, timeoutMs = 20_000): Promise<CID> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = new Error('proposeCheckpoint did not finalize');
  while (Date.now() < deadline) {
    const proposed = await node.ledger.proposeCheckpoint();
    if (proposed.ok && proposed.value.finalizedCid !== null) return proposed.value.finalizedCid;
    lastError = proposed.ok ? lastError : proposed.error;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw lastError;
}
