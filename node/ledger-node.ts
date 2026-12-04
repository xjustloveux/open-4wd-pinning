/**
 * headless ledger replica 節點組裝——本機 storage → libp2p → bitswap → vendored 的 Ledger 連線流程
 * （`createLedgerStack`）→ Open4wdLedger。連線順序、以簽章鏈啟動、檢查點同步協定的回應端、落後時
 * 分頁補條目、同步監看與重新啟動到較新一代都由 vendored 連線流程執行；本檔只提供 Node 端的建構點。
 *
 * Node 端建構點：
 * - 網路 IPFS：不用 vendored `createLedgerIpfs`——該工廠動態 import 的 `helia`／`@helia/libp2p`
 *   進入點都靜態轉出 `@libp2p/webrtc`，Node 端載入即 require 原生模組 `node-datachannel`（本專案
 *   政策性拒建）。`orbit-log.ts` 對 `LedgerIpfs` 的依賴是結構型別，故在 Node 端手建結構相容實作：
 *   內容 blockstore 用本機 `FsBlockstore` 疊標準 bitswap（`@helia/bitswap` 的 `withBitswap` 施加在
 *   只提供 bitswap 建構所需欄位的 helia 形宿主物件上），條目 blockstore 用另一個本機 `FsBlockstore`。
 * - `blockstore.get` 回傳 `AsyncIterable<Uint8Array>`：`@orbitdb/core` 的 IPFSBlockStorage 以
 *   `for await (chunk of ipfs.blockstore.get(cid))` 消費。本機命中直接轉遞逐塊序列，未命中則經
 *   bitswap 向已連線／可探索到的 peer 取回單塊、回填本地後吐出。
 * - checkpoint control storage：每條鏈一個 Level 目錄；投票鎖定紀錄與各種起點紀錄借用同一個儲存。
 * - admission outbox：行程內記憶體；miner：同執行緒分批計算。
 * - 檢查點同步協定兩端：走本節點的 libp2p 連線。
 *
 * 鏈重生後的帳本：呼叫端交來來源檢查點證明的描述與已離線驗過的區塊。區塊在 bitswap 啟動之後、
 * 第一次開帳本之前逐塊寫入內容 blockstore，由 bitswap 供應給連線的節點；全部寫完後交來的 Map 被
 * 清空，節點不留著區塊。描述同時交給連線流程與帳本；之後每一次連線（含重新啟動到較新一代）的
 * 證明驗證都讀內容 blockstore。以簽章鏈啟動的設定在這種帳本不帶起算點——起算點由連線流程取自驗過
 * 的切點狀態。
 *
 * 生命週期：內容 blockstore、datastore、libp2p 與 bitswap 屬於節點，跨帳本世代存續；每個世代只擁有
 * 自己的條目 blockstore、Orbit log、checkpoint control storage 與 admission outbox。收攤順序：
 * ledger → 世代（stack.shutdown）→ bitswap → libp2p → 內容 blockstore／datastore。libp2p 關閉時
 * 會把 peer store 變更 flush 回 datastore，故 datastore 必須晚於 libp2p 才關。
 *
 * 檢查點採納通知：檢查點庫的 `setLatest` 是本機最新檢查點唯一的寫入點——遠端定稿公告的採納、
 * 以簽章鏈啟動，以及重新啟動到較新一代都經過它。帳本世代開啟期間（重新啟動到較新一代時含上一個
 * 世代關閉途中）的採納在帳本開啟成功後才交給監聽器，並以帳本當時的最新檢查點補通知一次。交付
 * 規則見 `checkpoint-adoption-feed.ts`。
 *
 * 啟動前的設定核對（見 `ledger-trust-root.ts`），都在建立任何儲存、建任何連線之前：
 * - 帶位址啟動時，位址必須是由信任根算出的位址。
 * - 信任根的世代與來源檢查點證明必須對應（世代大於 1 帶證明，世代 1 不帶）；不對應就不啟動，也
 *   不檢視資料目錄。
 *
 * 啟動失敗的判定（見 `ledger-data-diagnosis.ts`）：
 * - 帶位址啟動時，建立任何儲存之前先判定資料目錄是否留有另一條帳本的條目；有的話直接失敗，資料
 *   目錄的檔案維持原狀。資料目錄的檢查點庫只有設定的這條帳本時這一步不檢視條目，改由開啟失敗後
 *   的檢查補上——那時儲存已經開過。這一步需要檢視條目而檢視做不完時，同樣在建立任何儲存之前
 *   失敗，回報無法判定資料目錄屬於哪一條帳本。
 * - datastore 的鎖被另一個行程持有時回報資料目錄被占用。
 */
import { join } from 'node:path';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { withBitswap } from '@helia/bitswap';
import { Protocol } from '../core';
import {
  LEDGER_TRUST_ROOT_MISMATCH,
  LedgerCheckpointBootstrapError,
  checkpointBootstrapGenesisOf,
  cidMatchesBytes,
  createBlockAccess,
  createCheckpointStore,
  createCheckpointVoteLockStore,
  createLedgerStack,
  emptyDerivedState,
  genesisEconomyConfigWithGovernance,
  ledgerInitialCheckpointFailureCodeOf,
  ledgerResyncRequiredCodeOf,
  LEDGER_CONTENT_BLOCK_MAX_BYTES,
  LIBP2P_CHECKPOINT_SYNC_FACTORIES,
  openOrbitEventLog,
  Open4wdLedger,
  publicKeyToPeerId,
  type CheckpointStore,
  type CID as ContentCid,
  type ApplierRegistry,
  type BlockAccess,
  type LedgerCheckpointBootstrapOutcome,
  type LedgerCheckpointRebaseOutcome,
  type LedgerIpfs,
  type LedgerStackCheckpointBootstrap,
  type LedgerStackFactories,
  type LedgerSyncStatus,
  type LedgerTrustRoot,
  type InitialCheckpointProof,
  type Open4wdLedgerOptions,
  type PeerId,
  type Signature,
} from '../core';
import { createAppLibp2p, type AppPrivateKey } from './libp2p-node';
import { createNodeStores, datastoreDirectory, type NodeStores } from './stores';
import { checkpointStorageDirectory, createLevelCheckpointStorage } from './checkpoint-storage';
import {
  createCheckpointAdoptionFeed,
  holdAdoptionsDuring,
  type CheckpointAdoption,
  type CheckpointAdoptionListener,
  type Unsub,
} from './checkpoint-adoption-feed';
import {
  findEntryOfOtherLedger,
  findOtherLedgerBeforeOpen,
  isLevelDirectoryLocked,
  LedgerDataDirInUseError,
  LedgerDataOtherChainError,
  LedgerDataUndeterminedError,
} from './ledger-data-diagnosis';
import {
  assertChainGenerationMatchesProof,
  assertLedgerAddressMatchesTrustRoot,
  LedgerTrustRootConfigError,
} from './ledger-trust-root';
import { InlineAdmissionMiner } from './admission-miner';

type Libp2pInstance = Awaited<ReturnType<typeof createAppLibp2p>>;
type LedgerSigner = Open4wdLedgerOptions['signer'];

export type { CheckpointAdoption, Unsub } from './checkpoint-adoption-feed';
type LedgerIpfsPins = LedgerIpfs['pins'];
type ContentStorage = Parameters<typeof createLedgerStack>[0]['contentStorage'];

/** Admission outbox 與 scheme 型別借道 openOrbitEventLog 參數萃取——vendor 未經 barrel 匯出。 */
type AdmissionOutbox = Parameters<typeof openOrbitEventLog>[0]['admission']['outbox'];
type AdmissionOutboxRecord = Parameters<AdmissionOutbox['put']>[0];
type AdmissionScheme = NonNullable<Parameters<typeof openOrbitEventLog>[0]['admission']['scheme']>;

type AppLibp2pExtraTransports = NonNullable<
  Parameters<typeof createAppLibp2p>[0]['extraTransports']
>;

/** 以簽章鏈啟動的調整；正式服務全部省略。 */
export interface LedgerNodeCheckpointBootstrap {
  /**
   * 時限內找不到任何可用來源時是否改以創世開庫。只給自己就能建立這條鏈的節點使用；pinning 服務
   * 省略——全新資料啟動而沒有來源回答時不開庫。
   */
  readonly allowGenesisWithoutSource?: boolean;
  /** 測試用：啟動連續多久沒有進展就失敗。 */
  readonly timeoutMs?: number;
  /** 測試用：一次啟動不論進展的總時限。 */
  readonly maxMs?: number;
  /** 測試用：重新查詢的間隔。 */
  readonly retryMs?: number;
  /** 測試用：同步監看的間隔與寬限時間。 */
  readonly monitor?: LedgerStackCheckpointBootstrap['monitor'];
}

/** 設定帳本 replica 的持久儲存、網路、准入與檢查點信任。 */
export interface LedgerNodeConfig {
  /** 內容區塊／條目區塊／datastore／checkpoint 庫／Orbit 目錄的根目錄；各自落地獨立子目錄。 */
  readonly dataDir: string;
  readonly privateKey: AppPrivateKey;
  readonly listen: readonly string[];
  readonly bootstrap: readonly string[];
  readonly relayEnabled: boolean;
  /**
   * 部署的信任根（治理簽署者、網路標籤、世代）。一般創世時簽署者同時是創世狀態的治理簽署者；
   * 鏈重生時是新鏈的目標簽署者。帳本位址由它算出。
   */
  readonly trustRoot: LedgerTrustRoot;
  /**
   * 既有 `/orbitdb/<CIDv1-base58btc>` 位址；必須等於由 trustRoot 算出的位址。省略＝以名稱建立
   * 帳本（創世 one-shot 與測試使用），產出的位址同樣由 trustRoot 決定。
   */
  readonly ledgerDbAddress?: string;
  /** 以簽章鏈啟動的調整。 */
  readonly checkpointBootstrap?: LedgerNodeCheckpointBootstrap;
  /** 測試注入 @libp2p/memory 等額外傳輸。 */
  readonly extraTransports?: AppLibp2pExtraTransports;
  /** 測試／受控 bring-up seam：bitswap 已就緒、帳本尚未開啟時建立必要連線。 */
  readonly beforeLedgerOpen?: (libp2p: Libp2pInstance) => Promise<void>;
  /** 測試專用低難度 admission scheme seam；production 省略＝固定 Admission v1。同一帳本的
   *  節點須傳入同值，否則收件端 fallback 到 v1 會拒收對方以低難度 scheme 挖出的條目。 */
  readonly admissionScheme?: AdmissionScheme;
  readonly now?: () => number;
  readonly deferRetryDelaysMs?: readonly number[];
  readonly checkpointStartupScanTimeoutMs?: number;
  /** 測試 seam：模擬 checkpoint 產生端具備 replica 未載入的業務域 reducer。production 省略。 */
  readonly registry?: ApplierRegistry;
  /** ordinary genesis receipt 的全網一致毫秒值；帶來源檢查點證明時不使用。 */
  readonly genesisTimestamp?: number;
  /**
   * 來源檢查點證明的描述；信任根的世代大於 1 時必須提供，世代 1 時不得提供。提供時創世狀態與
   * 簽章鏈驗證的起算點都取自驗過的切點狀態。
   */
  readonly initialCheckpointProof?: InitialCheckpointProof;
  /**
   * 已離線驗過的證明區塊（鍵為 CID 字串）；與描述一起提供。第一次開帳本之前逐塊寫入內容
   * blockstore；全部寫完後這個 Map 被清空，寫入失敗時不清空。本機已有同一塊時內容不變；內容
   * blockstore 仍留有這些區塊時，同一個資料目錄的後續啟動可以交來空的 Map，區塊不在時開帳本以
   * `ledger-initial-checkpoint-proof-unavailable` 失敗。
   */
  readonly initialCheckpointProofBlocks?: Map<ContentCid, Uint8Array>;
}

/** 提供執行中帳本、網路、傳輸與檢查點觀測邊界。 */
export interface LedgerNode {
  readonly ledger: Open4wdLedger;
  readonly libp2p: Libp2pInstance;
  /** 目前帳本世代的網路 IPFS；重新啟動到較新一代後是新世代的實例。 */
  readonly ipfs: LedgerIpfs;
  /** Pin ingestion 專用：可走 Bitswap 取塊，但不把 UGC 回填到對外供應的 ledger blockstore。 */
  readonly transferBlocks: Pick<BlockAccess, 'get'>;
  /**
   * 橋接本節點最新檢查點的變動（遠端定稿公告的採納、以簽章鏈啟動、重新啟動到較新一代皆算）。
   * 通知只在帳本已開啟時送達：世代開啟期間的採納等帳本開啟成功後才交付，開啟失敗則不交付。
   * 每個監聽器在註冊後的下一個 microtask 收到本節點目前的最新檢查點（尚無檢查點時沒有這一步），
   * 之後每一代各收到一次；監聽器之間互不影響。
   */
  onCheckpointAdopted(cb: CheckpointAdoptionListener): Unsub;
  /** 最近一次開啟如何決定帳本的起點；以名稱建立帳本時為 null。 */
  checkpointBootstrap(): LedgerCheckpointBootstrapOutcome | null;
  /** 相對於對等節點的同步狀態。 */
  syncStatus(): LedgerSyncStatus | undefined;
  /** 目前的失敗屬於「本機帳本資料要清空後重新同步」時的固定代碼；否則為 null。 */
  resyncRequired(): string | null;
  /**
   * 關閉目前的帳本世代，以本機最新一代為起點重新啟動到對等節點較新的一代，再重新開啟帳本。
   * 本機條目會被清掉、檢查點庫保留。
   *
   * @returns 這次重新啟動的結果；那次連線沒有執行重新啟動時為 null。
   * @throws 重新開啟帳本失敗時；此時帳本維持關閉，呼叫端應停止服務。
   */
  rebaseToNewerCheckpoint(): Promise<LedgerCheckpointRebaseOutcome | null>;
  close(): Promise<void>;
}

function derivePeerIdentity(privateKey: AppPrivateKey): { peerId: PeerId; signer: LedgerSigner } {
  const peerId = publicKeyToPeerId(privateKey.publicKey.raw);
  return {
    peerId,
    signer: {
      getPeerId: () => peerId,
      sign: async (message) => (await privateKey.sign(message)) as Signature,
    },
  };
}

/** 純記憶體 pin 記帳——本地 blockstore 沒有真 Helia 的 GC 行程，pin/isPinned 只需忠實記帳。 */
function createLocalPinTracker(): LedgerIpfsPins {
  const pinned = new Set<string>();
  return {
    // 介面要求 AsyncIterable（真 Helia 逐塊回報 pin 進度）；本地記帳一次到位、無漸進
    // 進度可報，刻意回空序列（同主 repo 測試替身對 pins.add 的既有寫法）。
    // eslint-disable-next-line require-yield
    add: async function* (cid) {
      pinned.add(String(cid));
    },
    isPinned: async (cid) => pinned.has(String(cid)),
  };
}

type LedgerIpfsBlockstore = LedgerIpfs['blockstore'];
type NodeBlockstore = NodeStores['blockstore'];
type FindProvidersOptions = Parameters<Libp2pInstance['contentRouting']['findProviders']>[1];

/**
 * `@helia/bitswap` 的 `withBitswap` 期望一個 helia 形宿主（正常由 `createHeliaLight` 供給，
 * 但那條路 Node 端會靜態拉入 webrtc）。本介面只宣告 bitswap 建構＋mixin 生命週期實際會讀
 * ／呼叫的最小面：block broker 的登錄由宿主收集，塊面（`retrieve`／`announce`）由本檔另
 * 建的 networked blockstore 直接驅動。
 */
interface LedgerBitswapBroker {
  readonly name: string;
  retrieve(cid: CID, options?: { signal?: AbortSignal }): Promise<Uint8Array>;
  announce(cid: CID, options?: { signal?: AbortSignal }): Promise<void>;
  stop?(): Promise<void>;
}
interface LedgerBitswapMixin {
  readonly name: string;
  start(host: unknown): Promise<void>;
}

/**
 * 把本機 blockstore＋本節點 libp2p 包成 `withBitswap` 能施作的宿主，驅動其 mixin 起 bitswap
 * broker 並擷取之。bitswap 服務塊給 peer 時直接讀 `blockstore`；抓塊時對已連線 peer 廣播
 * wantlist（`routing.findProviders` 僅供額外探索，故轉遞 libp2p content routing 即可）；
 * sha256 塊 bitswap 內建 hasher，`getHasher` 只是非 sha256 code 的保險。
 */
async function startLedgerBitswap(
  libp2p: Libp2pInstance,
  blockstore: NodeBlockstore,
): Promise<{ broker: LedgerBitswapBroker; stop: () => Promise<void> }> {
  let captured: LedgerBitswapBroker | undefined;
  const host = {
    blockstore,
    libp2p,
    peerId: libp2p.peerId,
    logger: libp2p.logger,
    metrics: libp2p.metrics,
    routing: {
      findProviders: (cid: CID, options?: FindProvidersOptions) =>
        libp2p.contentRouting.findProviders(cid, options),
    },
    getHasher: async (code: number) => {
      if (code === sha256.code) return sha256;
      throw new Error(`unsupported multihash code for ledger bitswap: ${code}`);
    },
    status: 'stopped' as string,
    mixins: [] as LedgerBitswapMixin[],
    blockBrokers: [] as LedgerBitswapBroker[],
    addMixin(mixin: LedgerBitswapMixin): void {
      this.mixins.push(mixin);
    },
    hasBlockBroker(name: string): boolean {
      return this.blockBrokers.some((broker) => broker.name === name);
    },
    addBlockBroker(broker: LedgerBitswapBroker): void {
      this.blockBrokers.push(broker);
      captured = broker;
    },
  };
  const stopBrokers = async (): Promise<void> => {
    host.status = 'stopping';
    let failure: unknown;
    for (const registered of host.blockBrokers) {
      try {
        await registered.stop?.();
      } catch (error) {
        failure ??= error;
      }
    }
    host.status = 'stopped';
    if (failure !== undefined) throw failure;
  };
  withBitswap(host as unknown as Parameters<typeof withBitswap>[0]);
  // withBitswap 只掛一個 mixin；其 start 會於 status==='starting' 時建構＋啟動 broker 並登錄。
  host.status = 'starting';
  try {
    for (const mixin of host.mixins) await mixin.start(host);
  } catch (error) {
    try {
      await stopBrokers();
    } catch {
      // 保留起動失敗本身的原因，清理錯誤不覆蓋。
    }
    throw error;
  }
  host.status = 'started';
  if (captured === undefined) {
    await stopBrokers();
    throw new Error('ledger bitswap broker was not registered');
  }
  return { broker: captured, stop: stopBrokers };
}

/**
 * OrbitDB IPFSBlockStorage 以 `for await (chunk of ipfs.blockstore.get(cid))` 消費，故 get
 * 必須回 AsyncIterable：本機命中直接轉遞 `FsBlockstore` 的逐塊序列；未命中則經 bitswap 取
 * 回單塊、回填本地快取後吐出；取不到即空序列（呼叫端據以 defer／視為缺塊，不拋錯）。put
 * 落地後對 bitswap 宣告新塊，讓有待決 wantlist 的 peer 得到服務。
 */
function createBitswapLedgerBlockstore(
  blockstore: NodeBlockstore,
  broker: LedgerBitswapBroker,
): LedgerIpfsBlockstore {
  const requireCid = (cid: unknown): CID => {
    const parsed = CID.asCID(cid);
    if (parsed === null) throw new TypeError('ledger blockstore requires a CID key');
    return parsed;
  };
  async function* streamBlock(
    cid: unknown,
    options?: { signal?: AbortSignal },
  ): AsyncGenerator<Uint8Array> {
    const parsed = requireCid(cid);
    if (await blockstore.has(parsed, options)) {
      yield* blockstore.get(parsed, options);
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = await broker.retrieve(parsed, options);
    } catch {
      return; // 缺塊或取用失敗＝空序列（呼叫端 defer／視為缺塊）。
    }
    try {
      await blockstore.put(parsed, bytes);
    } catch {
      // 回填本地快取是最佳努力；已取得的塊仍然有效，快取失敗不得讓本次讀取落空。
    }
    yield bytes;
  }
  return {
    put: async (cid, bytes) => {
      const parsed = requireCid(cid);
      const result = await blockstore.put(parsed, bytes);
      try {
        await broker.announce(parsed);
      } catch {
        // 通知 bitswap 有新塊是最佳努力，不得讓本地寫入落空。
      }
      return result;
    },
    get: (cid, options) => streamBlock(cid, options),
    delete: async (cid) => blockstore.delete(requireCid(cid)),
  };
}

function createNonCachingBlockReader(
  blockstore: NodeBlockstore,
  broker: LedgerBitswapBroker,
): Pick<BlockAccess, 'get'> {
  return {
    get: async (cid, timeoutMs, maxBytes = LEDGER_CONTENT_BLOCK_MAX_BYTES) => {
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 0 ||
        maxBytes > LEDGER_CONTENT_BLOCK_MAX_BYTES
      ) {
        return null;
      }
      const parsed = CID.parse(cid);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let bytes: Uint8Array;
        if (await blockstore.has(parsed, { signal: controller.signal })) {
          const chunks: Uint8Array[] = [];
          let total = 0;
          for await (const chunk of blockstore.get(parsed, { signal: controller.signal })) {
            total += chunk.byteLength;
            if (total > maxBytes) {
              controller.abort();
              return null;
            }
            chunks.push(chunk);
          }
          bytes = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
        } else {
          bytes = await broker.retrieve(parsed, { signal: controller.signal });
        }
        return bytes.byteLength <= maxBytes && cidMatchesBytes(cid, bytes) ? bytes : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Admission outbox 的行程內實作：只緩衝「已挖出 PoW、尚未確認寫入 OrbitDB」的條目，
 * 供 writer 在單次提交失敗時重試；行程重啟遺失只造成該筆重新挖礦，帳本本身的持久
 * 真相（OrbitDB log ＋ checkpoint 永留庫，皆已落磁碟）不受影響，故不需要跨重啟持久化。
 * Map 上的讀取／判斷／寫入在單一 microtask 內同步完成（呼叫之間沒有 await），與
 * LedgerAdmissionWriter 本身逐筆序列化呼叫的既有紀律相疊，不需要額外的佇列鎖。
 */
function createMemoryAdmissionOutbox(): AdmissionOutbox {
  const records = new Map<string, AdmissionOutboxRecord>();
  let closed = false;
  const assertOpen = (): void => {
    if (closed) throw new Error('ledger admission outbox is closed');
  };
  return {
    list: async (identity) => {
      assertOpen();
      return [...records.values()]
        .filter((record) => record.identity === identity)
        .sort(
          (left, right) => left.createdAt - right.createdAt || left.cid.localeCompare(right.cid),
        );
    },
    put: async (record) => {
      assertOpen();
      const existing = records.get(record.cid);
      const nextCount = records.size + (existing === undefined ? 1 : 0);
      const nextBytes =
        [...records.values()].reduce((sum, value) => sum + value.byteSize, 0) -
        (existing?.byteSize ?? 0) +
        record.byteSize;
      if (nextCount > Protocol.ledger.LEDGER_ADMISSION_OUTBOX_MAX_ENTRIES)
        throw new Error('ledger admission outbox entry quota exceeded');
      if (nextBytes > Protocol.ledger.LEDGER_ADMISSION_OUTBOX_MAX_BYTES)
        throw new Error('ledger admission outbox byte quota exceeded');
      records.set(record.cid, record);
    },
    update: async (cid, patch) => {
      assertOpen();
      const existing = records.get(cid);
      if (existing === undefined) throw new Error('ledger admission outbox record not found');
      records.set(cid, { ...existing, ...patch });
    },
    remove: async (cid) => {
      assertOpen();
      records.delete(cid);
    },
    close: async () => {
      closed = true;
      records.clear();
    },
  };
}

/**
 * 包一層 setLatest：durable pointer 落地即視為「檢查點已採納」——遠端定稿公告的採納、以簽章鏈
 * 啟動的落盤與重新啟動到較新一代都收斂於此，屆時其引用的內容塊皆已在呼叫端取得。load 失敗僅吞錯，
 * 不得回頭讓已完成的 durable pointer 提交失敗。
 */
function withCheckpointAdoptionNotifications(
  store: CheckpointStore,
  notify: (adoption: CheckpointAdoption) => void,
): CheckpointStore {
  return {
    ...store,
    setLatest: async (cid, expectedRevision) => {
      const revision = await store.setLatest(cid, expectedRevision);
      try {
        const checkpoint = await store.load(cid);
        if (checkpoint !== null) notify({ cid, checkpoint });
      } catch {
        // 旁路通知；不得讓觀察失敗回頭破壞已完成的 durable pointer 提交。
      }
      return revision;
    },
  };
}

/** 依序執行收攤步驟，全部跑完後回報第一個失敗。 */
async function runTeardown(steps: readonly (() => Promise<unknown>)[]): Promise<void> {
  let failure: unknown;
  let failed = false;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      if (!failed) failure = error;
      failed = true;
    }
  }
  if (failed) throw failure;
}

/**
 * 開啟帳本的失敗是否已有固定分類（信任根設定錯誤、以來源檢查點證明為起算點失敗、以簽章鏈啟動
 * 失敗、必須重新同步）。
 *
 * @param error 開啟帳本時收到的錯誤。
 * @returns 有固定分類時為 true。
 */
export function isClassifiedOpenFailure(error: unknown): boolean {
  return (
    error instanceof LedgerTrustRootConfigError ||
    error instanceof LedgerCheckpointBootstrapError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === LEDGER_TRUST_ROOT_MISMATCH) ||
    ledgerInitialCheckpointFailureCodeOf(error) !== null ||
    ledgerResyncRequiredCodeOf(error) !== null
  );
}

/**
 * 帶位址開啟帳本失敗、而失敗本身沒有固定分類時，檢查條目儲存是否留有另一條帳本的條目；有的話
 * 改以 {@link LedgerDataOtherChainError} 回報，原始失敗留在 cause。檢查本身失敗時回原始失敗。
 * 開帳本之前的判定沒有檢視條目的情形（資料目錄的檢查點庫只有設定的這條帳本）由這一步補上。
 *
 * @param error 開啟帳本時收到的錯誤。
 * @param target 資料目錄與設定的帳本位址；以名稱建立帳本時沒有位址。
 * @param find 在條目儲存裡找另一條帳本的條目。
 * @returns 要回報給呼叫端的錯誤。
 */
export async function diagnoseOpenFailure(
  error: unknown,
  target: Pick<LedgerNodeConfig, 'dataDir' | 'ledgerDbAddress'>,
  find: typeof findEntryOfOtherLedger = findEntryOfOtherLedger,
): Promise<unknown> {
  if (target.ledgerDbAddress === undefined) return error;
  if (isClassifiedOpenFailure(error)) return error;
  try {
    const found = await find(target.dataDir, target.ledgerDbAddress);
    return found === null
      ? error
      : new LedgerDataOtherChainError(target.ledgerDbAddress, found, { cause: error });
  } catch {
    return error;
  }
}

/** 啟動持久帳本 replica 與其檢查點准入管線。 */
export async function startLedgerNode(cfg: LedgerNodeConfig): Promise<LedgerNode> {
  if (
    (cfg.initialCheckpointProof === undefined) !==
    (cfg.initialCheckpointProofBlocks === undefined)
  )
    throw new TypeError('initial checkpoint proof and verified blocks must be provided together');
  const trustRoot: LedgerTrustRoot = {
    governanceSigners: [...new Set(cfg.trustRoot.governanceSigners)].sort(),
    networkLabel: cfg.trustRoot.networkLabel,
    chainGeneration: cfg.trustRoot.chainGeneration,
  };
  // 位址與信任根不符時在開任何儲存、建任何連線之前就失敗。
  if (cfg.ledgerDbAddress !== undefined)
    assertLedgerAddressMatchesTrustRoot(cfg.ledgerDbAddress, trustRoot);
  // 世代與來源檢查點證明不對應時同樣在這裡失敗。這項判定只看設定、不讀資料目錄，排在檢視
  // 資料目錄之前：設定本身不能啟動時，不論資料目錄裡有什麼，回報的都是這一項。
  assertChainGenerationMatchesProof(trustRoot, cfg.initialCheckpointProof !== undefined);
  if (cfg.ledgerDbAddress !== undefined) {
    // 資料目錄留有另一條帳本的條目時同樣在這裡失敗：判定只讀取資料目錄，之後才建立儲存。
    // 判定需要檢視條目而檢視做不完時下不了結論，同樣在建立任何儲存之前失敗，資料目錄維持原狀。
    let found: string | null;
    try {
      found = await findOtherLedgerBeforeOpen(cfg.dataDir, cfg.ledgerDbAddress);
    } catch (error) {
      throw new LedgerDataUndeterminedError(cfg.dataDir, error);
    }
    if (found !== null) throw new LedgerDataOtherChainError(cfg.ledgerDbAddress, found);
  }

  const stores = createNodeStores(cfg.dataDir);
  await stores.blockstore.open();
  try {
    await stores.datastore.open();
  } catch (error) {
    try {
      await stores.blockstore.close();
    } catch {
      /* preserve the open failure */
    }
    if (await isLevelDirectoryLocked(datastoreDirectory(cfg.dataDir)))
      throw new LedgerDataDirInUseError(cfg.dataDir, { cause: error });
    throw error;
  }

  let libp2p: Libp2pInstance | null = null;
  let bitswap: Awaited<ReturnType<typeof startLedgerBitswap>> | null = null;
  const closeNetwork = (): Promise<void> =>
    runTeardown([
      async () => bitswap?.stop(),
      async () => libp2p?.stop(),
      () => stores.blockstore.close(),
      () => stores.datastore.close(),
    ]);
  try {
    libp2p = await createAppLibp2p({
      privateKey: cfg.privateKey,
      listen: cfg.listen,
      bootstrap: cfg.bootstrap,
      relayEnabled: cfg.relayEnabled,
      datastore: stores.datastore,
      extraTransports: cfg.extraTransports,
    });
    bitswap = await startLedgerBitswap(libp2p, stores.blockstore);
  } catch (error) {
    try {
      await closeNetwork();
    } catch {
      /* preserve the bring-up failure */
    }
    throw error;
  }
  const network = libp2p;
  const broker = bitswap.broker;
  const contentBlockstore = createBitswapLedgerBlockstore(stores.blockstore, broker);
  const pins = createLocalPinTracker();

  const identity = derivePeerIdentity(cfg.privateKey);
  const adoptions = createCheckpointAdoptionFeed();

  let currentIpfs: LedgerIpfs | null = null;
  const factories: LedgerStackFactories = {
    createLedgerIpfs: async () => {
      const entryBlockstore = stores.entryBlockstore;
      await entryBlockstore.open();
      let stopped = false;
      const ipfs: LedgerIpfs = {
        blockstore: contentBlockstore,
        entryBlockstore,
        pins,
        libp2p: network,
        // 世代只擁有條目 blockstore；bitswap、libp2p 與內容 blockstore 由節點在收攤時關閉。
        stop: async () => {
          if (stopped) return;
          stopped = true;
          await entryBlockstore.close();
        },
      };
      currentIpfs = ipfs;
      return ipfs;
    },
    createCheckpointControlStorage: (chainId) =>
      createLevelCheckpointStorage(
        checkpointStorageDirectory(join(cfg.dataDir, 'checkpoints'), chainId),
      ),
    createCheckpointStore: async (options) =>
      withCheckpointAdoptionNotifications(await createCheckpointStore(options), adoptions.note),
    openOrbitEventLog: (options) =>
      openOrbitEventLog({
        ...options,
        // 省略時 vendored 預設落在相對路徑（＝CWD）；明確落在各節點自己的 dataDir 下才不互撞。
        directory: join(cfg.dataDir, 'orbitdb'),
        admission: {
          ...options.admission,
          ...(cfg.admissionScheme === undefined ? {} : { scheme: cfg.admissionScheme }),
        },
      }),
    createBlockAccess,
    createVoteLockStore: createCheckpointVoteLockStore,
    createAdmissionOutbox: async () => createMemoryAdmissionOutbox(),
    createAdmissionMiner: () => new InlineAdmissionMiner(),
    ...LIBP2P_CHECKPOINT_SYNC_FACTORIES,
  };

  const genesisState =
    cfg.initialCheckpointProof === undefined
      ? emptyDerivedState(
          genesisEconomyConfigWithGovernance(
            trustRoot.governanceSigners as PeerId[],
            cfg.genesisTimestamp ?? 0,
          ),
        )
      : null;
  const stack = createLedgerStack({
    libp2p: network,
    contentStorage: {
      blockstore: stores.blockstore,
      datastore: stores.datastore,
    } as unknown as ContentStorage,
    ...(cfg.ledgerDbAddress === undefined ? {} : { ledgerAddress: cfg.ledgerDbAddress }),
    trustRoot,
    ...(cfg.initialCheckpointProof === undefined
      ? {}
      : { initialCheckpointProof: cfg.initialCheckpointProof }),
    // 帶來源檢查點證明時不給起算點：連線流程在每一次連線驗過證明後，取切點狀態作起算點。
    checkpointBootstrap: {
      ...(genesisState === null ? {} : { genesis: checkpointBootstrapGenesisOf(genesisState) }),
      adoptionMode: 'quorum-follow' as const,
      ...(cfg.now === undefined ? {} : { now: cfg.now }),
      ...cfg.checkpointBootstrap,
    },
    factories,
  });

  const ledger = new Open4wdLedger({
    connect: () => stack.connect(),
    signer: identity.signer,
    now: cfg.now,
    deferRetryDelaysMs: cfg.deferRetryDelaysMs,
    checkpointStartupScanTimeoutMs: cfg.checkpointStartupScanTimeoutMs,
    ...(cfg.initialCheckpointProof !== undefined
      ? { initialCheckpointProof: cfg.initialCheckpointProof }
      : // 部署 trust root 必須進入 genesis，才能隨 checkpoint state 鏈式推進。
        { genesisState: () => genesisState! }),
    registry: cfg.registry,
    // pinning replica 是輕量 follower：驗前一個已信任 state 的治理 quorum 後採納 checkpoint
    // 內的 canonical state；不要求本節點重載瀏覽器端全部遊戲 domain reducer。
    checkpointAdoptionMode: 'quorum-follow',
  });

  /** 關閉帳本與目前的世代；兩步都執行，回報第一個失敗。 */
  const closeGeneration = (): Promise<void> =>
    runTeardown([() => ledger.close(), () => stack.shutdown()]);

  /** 帳本開啟後的最新檢查點；沒有檢查點、讀取回報失敗或讀不出本體時為 null。 */
  const latestAdoption = async (): Promise<CheckpointAdoption | null> => {
    const latest = await ledger.getLatestCheckpoint();
    if (!latest.ok) return null;
    const checkpoint = await ledger.getCheckpoint(latest.value);
    return checkpoint === null ? null : { cid: latest.value, checkpoint };
  };

  /**
   * 開啟一個帳本世代。開啟期間的檢查點採納暫存，開啟成功後才交付，並以最新檢查點補通知一次。
   * 開啟失敗時暫存的採納不交付。
   */
  const openGeneration = async (): Promise<void> => {
    await holdAdoptionsDuring(adoptions, async () => {
      const opened = await ledger.open(identity.peerId);
      if (!opened.ok) throw opened.error;
    });
    await adoptions.completeOpening(latestAdoption);
  };

  try {
    if (cfg.initialCheckpointProofBlocks !== undefined) {
      // bitswap 已啟動、帳本尚未開啟：證明區塊寫入內容 blockstore 並向 bitswap 宣告。之後的連線
      // 都從內容 blockstore 讀它們，所以寫完即可放掉記憶體裡的這一份。
      for (const [cid, bytes] of cfg.initialCheckpointProofBlocks)
        await contentBlockstore.put(CID.parse(cid), bytes);
      cfg.initialCheckpointProofBlocks.clear();
    }
    await cfg.beforeLedgerOpen?.(network);
    // open() 失敗時 Open4wdLedger 已自行清掉 connect() 回傳的 log／checkpoints；世代的網路 IPFS
    // 與節點的網路資源不在 LedgerPorts 之內，由下方收攤。
    await openGeneration();
  } catch (error) {
    try {
      await runTeardown([closeGeneration, closeNetwork]);
    } catch {
      /* preserve the open failure */
    }
    throw await diagnoseOpenFailure(error, cfg);
  }

  let transition: Promise<unknown> = Promise.resolve();
  let closed = false;
  return {
    ledger,
    libp2p: network,
    get ipfs(): LedgerIpfs {
      if (currentIpfs === null) throw new Error('ledger generation is not connected');
      return currentIpfs;
    },
    transferBlocks: createNonCachingBlockReader(stores.blockstore, broker),
    onCheckpointAdopted: (cb) => adoptions.subscribe(cb),
    checkpointBootstrap: () => stack.lastCheckpointBootstrap(),
    syncStatus: () => stack.syncMonitor()?.status(),
    resyncRequired: () => ledger.getRecoveryStatus().resyncRequired ?? null,
    rebaseToNewerCheckpoint: () => {
      const run = transition.then(async () => {
        if (closed) throw new Error('ledger node is closed');
        stack.requestCheckpointRebase();
        // 上一個世代關閉途中的採納也暫存：等新的世代開啟成功後才交付。
        await holdAdoptionsDuring(adoptions, closeGeneration);
        await openGeneration();
        return stack.lastCheckpointRebase();
      });
      transition = run.catch(() => undefined);
      return run;
    },
    close: () => {
      const run = transition.then(async () => {
        if (closed) return;
        closed = true;
        await runTeardown([closeGeneration, closeNetwork]);
      });
      transition = run.catch(() => undefined);
      return run;
    },
  };
}
