/**
 * 服務設定載入——三層解析：預設值 → yaml（選填檔）→ 環境變數，後者覆蓋前者。
 *
 * 一般數值欄位形制比照 signaling 的 readInt：非數值／零／負值一律退回「下一層」（yaml 有效值，
 * 否則預設）；兩個埠（`PORT`、`METRICS_PORT`）例外，見下方；`DMCA_ENABLE` 採嚴格字串比對（恰為 "true" 才啟用，避免 "1"／"yes" 之類被誤判
 * 成開啟這個涉及個資與法務流程的模組）。`LEDGER_DB_ADDRESS` 為必填——帳本 replica peer 沒有
 * 帳本位址就無從決定要複寫哪一條鏈，缺席即硬錯、不允許以隱性預設起動。位址的 wire 格式
 * （`/orbitdb/<CIDv1-base58btc>`）正確性不在本層驗證：服務在取得任何資源之前核對它是否就是由
 * 信任根算出的位址，格式不合的位址在那一步被拒。本層只保證「有值」。
 *
 * 帳本信任根是 `GOVERNANCE_SIGNERS`、`LEDGER_NETWORK_LABEL`、`LEDGER_CHAIN_GENERATION` 與世代大於 1 時的
 * `LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT`：帳本位址由它們算出，前三項不論世代都必填，缺任何一項都
 * 無法核對 `LEDGER_DB_ADDRESS`。明示的不合法值不退回下一層。
 *
 * 世代決定另外三個設定的必填與禁填：世代 1 時 `GENESIS_TIMESTAMP` 必填，
 * `LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH` 與 `LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT` 不得設定；世代
 * 大於 1 時 `GENESIS_TIMESTAMP` 不得設定，另外兩個必填。三個設定各自以環境變數或 yaml 鍵任一有值即算
 * 已設定：環境變數為空字串或全為空白、yaml 鍵不存在或為 null、空字串時算未設定，yaml 的其餘值（含只有
 * 空白的字串與不是字串的值）都算已設定。兩者都有值時取環境變數。bundle 路徑本層只確認有值，不讀取
 * 檔案；commitment 必須是 64 個小寫十六進位字元，yaml 內寫成加引號的字串。
 *
 * 空字串或全為空白的環境變數視為未設定，由 yaml 或預設值決定——部署範本可以把選填變數留空。
 * 例外是「有設定就算數」的五個變數：`CORS_ALLOWED_ORIGINS` 設成空字串代表空的 allowlist；
 * `DMCA_ENABLE`、`DMCA_ADMIN_DOCS_ENABLE`、`DMCA_TRUST_CLOUDFLARE_ACCESS_IDENTITY` 與
 * `METRICS_ENABLE` 只要有設定就不讀 yaml，值恰為 "true" 才開啟。
 *
 * 設定不合法時一律丟出 {@link ConfigError}，訊息點名變數；服務以設定錯誤的結束碼結束。
 *
 * 服務只有 WebSocket 與 circuit relay 兩種傳輸。`LISTEN_WS` 的每一項必須是
 * `/ip4|ip6/<位址>/tcp/<埠>/ws`、單獨的 `/p2p-circuit`，或一個中繼的直接位址之後接 `/p2p-circuit`；
 * 服務本身監聽明文 WebSocket，TLS 由 ingress 或反向代理終止。`BOOTSTRAP` 的每一項必須是直接位址，或
 * 一個中繼的直接位址之後接 `/p2p-circuit/p2p/<PeerId>`。直接位址是主機（`/ip4`、`/ip6`、`/dns`、
 * `/dns4`、`/dns6`）、可省略的 `/tcp/<埠>`、`/ws`、`/wss` 或 `/tls/ws`（可帶 `/sni/<名稱>`）與
 * `/p2p/<PeerId>`；每個 PeerId 都必須可以解析。寫法以 multiaddr 解析的結果為準，`/ipfs/<PeerId>` 與
 * `/p2p/<PeerId>` 相同，結尾的斜線不影響。`DATA_DIR` 指向的路徑已存在時必須是目錄，尚不存在時它最近的
 * 既有上層必須是目錄；`DMCA_NOTICE_STORE`（案卷儲存，未設定時為資料目錄下的 `dmca-notices`）的規則相同。`CLUSTER_API_URL` 與 `KUBO_API_URL` 必須是 http 或 https 網址，不帶帳號、密碼、query
 * 或 fragment。這幾項在本層驗證，服務不必等到建立儲存或開始監聽才發現。
 *
 * `PORT` 與 `METRICS_PORT` 只接受由數字組成、0 到 65535 的值。yaml 依檔案中的原始寫法判定：只由
 * 數字組成的十進位寫法（例如 `8000`）或加引號的純數字字串（例如 `"8000"`）才接受，`0x1F90`、`0o17`、
 * `1e3`、`8000.0`、`-0` 這類寫法即使 YAML 會讀成數值也拒絕，與環境變數的規則一致；經別名或 YAML 1.1
 * 合併鍵 `<<` 帶進來的值同樣依原始寫法判定，取不到原始寫法時拒絕。其他值以設定錯誤拒絕、不退回下一層；
 * yaml 鍵留空、寫成空字串或引號內只有空白時視為未設定，與環境變數為空字串或全為空白時相同。0 表示由
 * 系統配發一個空埠，實際的埠見啟動記錄的「api 就緒」或「private metrics 就緒」一行。啟用 metrics 時，
 * `METRICS_PORT` 與 `PORT` 不得是同一個非 0 的埠。
 *
 * yaml 鍵採 snake_case（對齊部署文件的設定範例）；env 覆蓋鍵採 UPPER_SNAKE（對齊部署 env 表）。
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr, type Component } from '@multiformats/multiaddr';
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, type Document } from 'yaml';
import type { ApiConfig, DesignatedAgentRegistration, ProviderPolicyUrls } from '../api';
import { isLedgerChainGeneration, isLedgerNetworkLabel } from '../core';

/** 設定缺項或不合法；訊息點名變數與合法的值。 */
export class ConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConfigError';
  }
}

/** 定義由預設值、YAML 與環境組成的已驗證服務設定。 */
export interface AppConfig {
  readonly port: number;
  /**
   * 瀏覽器可跨來源呼叫管理 API 的明示 origin allowlist。空集＝fail-closed；每個值皆已正規化
   * 為 scheme + host (+ 非預設 port)，不含 path/query/fragment/credentials。
   */
  readonly corsAllowedOrigins: readonly string[];
  readonly dataDir: string;
  /** 帳本 OrbitDB 位址（必填）；本層僅保證有值，格式在服務核對信任根算出的位址時一併確認。 */
  readonly ledgerDbAddress: string;
  /** libp2p 監聽位址；每一項都是 /ip4|ip6/…/tcp/<埠>/ws 或 circuit relay 的監聽位址。 */
  readonly listenWs: readonly string[];
  /** 啟動時連線的節點；每一項都是節點的 WebSocket 位址，或經一個中繼的 /p2p-circuit 位址。 */
  readonly bootstrap: readonly string[];
  readonly relayEnabled: boolean;
  /**
   * 治理 trust root——創世治理簽署者（PeerId 清單，必填、至少一個）：寫入 ledger genesis，並與
   * 網路標籤、世代、來源檢查點證明的 commitment 一起決定帳本位址。本層與帳本節點都不驗證 PeerId 的格式：名單以字串參與位址的
   * 計算，任何一個字元不同都會算出另一個位址，由位址核對擋下。
   */
  readonly governanceSigners: readonly string[];
  /** 帳本信任根的網路標籤（必填）；小寫英數開頭，其後為小寫英數或連字號，全長 1 到 32 字元。 */
  readonly ledgerNetworkLabel: string;
  /**
   * 帳本信任根的世代（必填正整數）：創世為 1，每次鏈重生加 1。世代 1 的設定帶 `genesisTimestamp`；
   * 世代大於 1 的設定帶來源檢查點證明的 bundle 路徑與 commitment。
   */
  readonly ledgerChainGeneration: number;
  /** 一般創世 public receipt 的單次 UTC 毫秒值；世代 1 時有值，世代大於 1 時為 undefined。 */
  readonly genesisTimestamp?: number;
  /**
   * 來源檢查點證明的 version-1 self-contained bundle 檔路徑；世代大於 1 時有值，世代 1 時為
   * undefined。相對路徑以服務行程的工作目錄為基準。
   */
  readonly ledgerInitialCheckpointBundlePath?: string;
  /**
   * 來源檢查點證明的 commitment（64 個小寫十六進位字元，取自 rebirth receipt），是帳本信任根的一部分；
   * 世代大於 1 時有值，世代 1 時為 undefined。
   */
  readonly ledgerInitialCheckpointProofCommitment?: string;
  readonly clusterApiUrl: string;
  readonly kuboApiUrl: string;
  readonly auth: {
    readonly authorizedSigners: readonly string[];
    /** 未設定＝停用信譽授權模式（只認白名單）。 */
    readonly reputationThreshold?: number;
  };
  readonly quotas: {
    readonly perSignerMaxPins: number;
    readonly perSignerMaxSizeGb: number;
    readonly globalMaxSizeTb: number;
  };
  readonly rateLimit: {
    readonly capacity: number;
    readonly refillPerSec: number;
  };
  readonly signerRateLimit: {
    readonly capacity: number;
    readonly refillPerSec: number;
  };
  readonly provider: {
    readonly ugcReadEnabled: boolean;
    readonly ugcWriteEnabled: boolean;
    readonly transparencyEnabled: boolean;
    readonly designatedAgentRegistration: DesignatedAgentRegistration;
    readonly policies: ProviderPolicyUrls;
  };
  readonly metrics: {
    readonly enabled: boolean;
    readonly host: string;
    readonly port: number;
  };
  readonly dmca: {
    readonly enable: boolean;
    /** 案卷儲存的目錄；案卷不屬於任何一條帳本，資料目錄依帳本分開時把它放在共用的位置。 */
    readonly noticeStore: string;
    /** Self-host Swagger UI；預設關閉，OpenAPI JSON 不受此開關影響。 */
    readonly adminDocsEnabled: boolean;
    readonly adminToken?: string;
    /** 管理裁決稽核紀錄使用的部署端操作者標籤；不可由 request body 提供。 */
    readonly adminOperatorId: string;
    /** 僅在 origin 封閉於 Cloudflare Tunnel/Access 時啟用，否則 header 可被 client 偽造。 */
    readonly trustCloudflareAccessIdentity: boolean;
    readonly smtpUrl?: string;
    readonly agentEmail?: string;
    readonly deliveryRetryBaseMs: number;
    readonly deliveryRetryMaxMs: number;
    readonly businessDayHolidays: readonly string[];
  };
}

const DEFAULT_PORT = 8000;
const DEFAULT_DATA_DIR = './data';
const DEFAULT_LISTEN_WS: readonly string[] = ['/ip4/0.0.0.0/tcp/4001/ws'];
const DEFAULT_CLUSTER_API_URL = 'http://127.0.0.1:9094';
const DEFAULT_KUBO_API_URL = 'http://127.0.0.1:5001';
const DEFAULT_PER_SIGNER_MAX_PINS = 10000;
const DEFAULT_PER_SIGNER_MAX_SIZE_GB = 50;
// 公版直接啟動範本的容量關係：64 GiB app quota < 80 GB Kubo StorageMax < 100 Gi PVC。
// 營運者可整組放大或縮小，但必須保留 repo metadata／GC 的 headroom。
const DEFAULT_GLOBAL_MAX_SIZE_TB = 0.0625;
const DEFAULT_RATE_LIMIT_CAPACITY = 20;
const DEFAULT_RATE_LIMIT_REFILL_PER_SEC = 1;
const DEFAULT_SIGNER_RATE_LIMIT_CAPACITY = 20;
const DEFAULT_SIGNER_RATE_LIMIT_REFILL_PER_SEC = 1;
const DEFAULT_METRICS_HOST = '127.0.0.1';
const DEFAULT_METRICS_PORT = 9464;
const DEFAULT_DMCA_DELIVERY_RETRY_BASE_MS = 60_000;
const DEFAULT_DMCA_DELIVERY_RETRY_MAX_MS = 86_400_000;

// ── env 取值 helpers ──

/** 環境變數的有效字串值（trim 後非空）；未設定或純空白回 undefined。 */
function envStr(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  return value !== undefined && value.trim() !== '' ? value.trim() : undefined;
}

/** 逗號分隔清單；未設定或全為空白回 undefined，讓上層退回 yaml／預設。 */
function envList(env: NodeJS.ProcessEnv, key: string): string[] | undefined {
  const value = envStr(env, key);
  if (value === undefined) return undefined;
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  return items.length > 0 ? items : undefined;
}

/**
 * CORS allowlist 與一般清單不同：部署端若明示空值，代表刻意關閉跨來源，不可退回 yaml 中可能
 * 過期的允許項目。因此只要 env key 存在就回陣列（空白＝空陣列）；key 缺席才回 undefined。
 */
function envCorsOrigins(env: NodeJS.ProcessEnv): string[] | undefined {
  const value = env['CORS_ALLOWED_ORIGINS'];
  if (value === undefined) return undefined;
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/** true/false 明確字串；其餘（含未設定、無法辨識）回 undefined，讓上層退回 yaml／預設。 */
function envBool(env: NodeJS.ProcessEnv, key: string): boolean | undefined {
  const value = envStr(env, key);
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

/** 比照 signaling readInt：非數值／零／負值退回 fallback。 */
function readInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 正有限數（允許小數）：全域 TiB quota 需要能表達小於 1 TiB 的小型部署。 */
function readPositiveNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 選填正整數：env 有效值優先，否則退回 base（可為 undefined＝該模式停用）。 */
function readOptionalInt(value: string | undefined, base: number | undefined): number | undefined {
  if (value === undefined) return base;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : base;
}

/**
 * Ledger genesis time is a consensus trust root, not an ordinary tunable integer.  An explicit
 * malformed env value must not silently fall back to YAML, and strings such as `123abc` must not
 * be accepted by parseInt.  Required when the chain generation is 1.
 */
function readGenesisTimestamp(envValue: string | undefined, yamlValue: unknown): number {
  const raw = envValue ?? yamlValue;
  const parsed =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^[1-9]\d*$/u.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0)
    throw new ConfigError(
      'GENESIS_TIMESTAMP 為必填正整數：LEDGER_CHAIN_GENERATION 為 1 時必須與一般創世 public receipt 的 genesisTimestamp 完全一致',
    );
  return parsed;
}

/** 網路標籤是帳本位址的一部分：缺值或不合格式都拒絕，不退回下一層。 */
function readNetworkLabel(envValue: string | undefined, yamlValue: unknown): string {
  const raw = envValue ?? (typeof yamlValue === 'string' ? yamlValue.trim() : yamlValue);
  if (!isLedgerNetworkLabel(raw))
    throw new ConfigError(
      'LEDGER_NETWORK_LABEL 為必填：小寫英數開頭，其後為小寫英數或連字號，全長 1 到 32 字元（設定 env 或 yaml ledger_network_label）',
    );
  return raw;
}

/** 世代是帳本位址的一部分：缺值或不是正安全整數都拒絕，不退回下一層。 */
function readChainGeneration(envValue: string | undefined, yamlValue: unknown): number {
  const raw = envValue ?? yamlValue;
  const parsed =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^[1-9]\d*$/u.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (!isLedgerChainGeneration(parsed))
    throw new ConfigError(
      'LEDGER_CHAIN_GENERATION 為必填正整數：創世為 1，每次鏈重生加 1（設定 env 或 yaml ledger_chain_generation）',
    );
  return parsed;
}

/**
 * 環境變數或 yaml 鍵任一有值即算已設定。環境變數為空字串或全為空白、yaml 鍵不存在或為 null、空字串
 * 時算未設定；yaml 的其餘值都算已設定。
 *
 * @param envValue 環境變數的有效字串值；未設定或全為空白時為 undefined。
 * @param yamlValue yaml 鍵的值；鍵不存在時為 undefined。
 * @returns 兩者任一有值時為 true。
 */
function isConfigured(envValue: string | undefined, yamlValue: unknown): boolean {
  return (
    envValue !== undefined || (yamlValue !== undefined && yamlValue !== null && yamlValue !== '')
  );
}

/**
 * 世代大於 1 時必填的字串設定：環境變數有值時取它，否則取 yaml 的字串（去除前後空白）。
 *
 * @param name 環境變數名。
 * @param yamlKey 對應的 yaml 鍵。
 * @param envValue 環境變數的有效字串值。
 * @param yamlValue yaml 鍵的值。
 * @returns 去除前後空白後的非空字串。
 * @throws ConfigError 兩者都沒有值，或採用的 yaml 值不是字串、只有空白時。
 */
function readRebirthString(
  name: string,
  yamlKey: string,
  envValue: string | undefined,
  yamlValue: unknown,
): string {
  if (!isConfigured(envValue, yamlValue))
    throw new ConfigError(
      `${name} 為必填：LEDGER_CHAIN_GENERATION 大於 1 時，服務以來源檢查點證明為起算點啟動（設定 env 或 yaml ${yamlKey}）`,
    );
  if (envValue !== undefined) return envValue;
  if (typeof yamlValue !== 'string' || yamlValue.trim() === '')
    throw new ConfigError(
      `${name} 不合法：yaml ${yamlKey} 必須是加引號的非空字串（設定 env 或 yaml ${yamlKey}）`,
    );
  return yamlValue.trim();
}

const PROOF_COMMITMENT = /^[0-9a-f]{64}$/u;

/** 與世代對應的三個設定。 */
interface GenerationBoundSettings {
  readonly genesisTimestamp?: number;
  readonly ledgerInitialCheckpointBundlePath?: string;
  readonly ledgerInitialCheckpointProofCommitment?: string;
}

/**
 * 依世代核對 `GENESIS_TIMESTAMP`、`LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH` 與
 * `LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT` 的必填與禁填，並讀出該世代使用的值。
 *
 * @param chainGeneration 已驗證的世代。
 * @param env 環境變數。
 * @param root yaml 的頂層內容。
 * @returns 世代 1 時只有 genesisTimestamp；世代大於 1 時只有 bundle 路徑與 commitment。
 * @throws ConfigError 該世代必填的設定沒有值或不合法，或該世代不得設定的設定有值時；訊息點名變數，
 *   不回顯內容。
 */
function readGenerationBoundSettings(
  chainGeneration: number,
  env: NodeJS.ProcessEnv,
  root: Record<string, unknown>,
): GenerationBoundSettings {
  const timestampEnv = envStr(env, 'GENESIS_TIMESTAMP');
  const timestampYaml = root['genesis_timestamp'];
  const bundleEnv = envStr(env, 'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH');
  const bundleYaml = root['ledger_initial_checkpoint_bundle_path'];
  const commitmentEnv = envStr(env, 'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT');
  const commitmentYaml = root['ledger_initial_checkpoint_proof_commitment'];
  if (chainGeneration === 1) {
    const genesisTimestamp = readGenesisTimestamp(timestampEnv, timestampYaml);
    for (const [name, yamlKey, configured] of [
      [
        'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH',
        'ledger_initial_checkpoint_bundle_path',
        isConfigured(bundleEnv, bundleYaml),
      ],
      [
        'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT',
        'ledger_initial_checkpoint_proof_commitment',
        isConfigured(commitmentEnv, commitmentYaml),
      ],
    ] as const)
      if (configured)
        throw new ConfigError(
          `${name} 不得設定：LEDGER_CHAIN_GENERATION 為 1 的帳本由一般創世開始，沒有來源檢查點證明（移除 env 與 yaml ${yamlKey}）`,
        );
    return { genesisTimestamp };
  }
  if (isConfigured(timestampEnv, timestampYaml))
    throw new ConfigError(
      'GENESIS_TIMESTAMP 不得設定：LEDGER_CHAIN_GENERATION 大於 1 的帳本以來源檢查點證明的切點狀態為創世狀態（移除 env 與 yaml genesis_timestamp）',
    );
  const ledgerInitialCheckpointBundlePath = readRebirthString(
    'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH',
    'ledger_initial_checkpoint_bundle_path',
    bundleEnv,
    bundleYaml,
  );
  const ledgerInitialCheckpointProofCommitment = readRebirthString(
    'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT',
    'ledger_initial_checkpoint_proof_commitment',
    commitmentEnv,
    commitmentYaml,
  );
  if (!PROOF_COMMITMENT.test(ledgerInitialCheckpointProofCommitment))
    throw new ConfigError(
      'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT 不合法：必須是 64 個小寫十六進位字元，逐字取自 rebirth receipt 的 initialCheckpointProof.commitment（設定 env 或 yaml ledger_initial_checkpoint_proof_commitment）',
    );
  return { ledgerInitialCheckpointBundlePath, ledgerInitialCheckpointProofCommitment };
}

/**
 * 驗證 multiaddr 清單；訊息只指出第幾項，不回顯內容。
 *
 * @param name 環境變數名。
 * @param yamlKey 對應的 yaml 鍵。
 * @param values 待驗證的清單。
 * @param accepts 判斷一個已解析位址的元件是否符合這個變數的用途。
 * @param requirement 給操作者的格式說明。
 * @returns 原清單。
 * @throws ConfigError 任何一項不是合法 multiaddr 或不符用途。
 */
function readMultiaddrList(
  name: string,
  yamlKey: string,
  values: readonly string[],
  accepts: (components: readonly Component[]) => boolean,
  requirement: string,
): string[] {
  values.forEach((value, index) => {
    let components: Component[] | null;
    try {
      components = multiaddr(value).getComponents();
    } catch {
      components = null;
    }
    if (components === null || components.length === 0 || !accepts(components))
      throw new ConfigError(
        `${name} 的第 ${index + 1} 項不合法：${requirement}（設定 env 或 yaml ${yamlKey}）`,
      );
  });
  return [...values];
}

/** 直接位址的元件名稱：主機、可省略的 TCP 埠、WebSocket（明文或 TLS）與節點身分。 */
const DIRECT_PEER_ADDRESS =
  /^(?:ip4|ip6|dns|dns4|dns6)(?:\/tcp)?\/(?:ws|wss|tls(?:\/sni)?\/ws)\/p2p$/u;

/** 位址以可解析的 `/p2p/<PeerId>` 結尾時為 true。 */
function endsWithPeerId(components: readonly Component[]): boolean {
  const last = components.at(-1);
  if (last?.name !== 'p2p' || last.value === undefined) return false;
  try {
    peerIdFromString(last.value);
    return true;
  } catch {
    return false;
  }
}

/**
 * 服務以 WebSocket 直接撥得出去的節點位址：主機（`/ip4`、`/ip6`、`/dns`、`/dns4`、`/dns6`）、可省略的
 * `/tcp/<埠>`、`/ws`、`/wss` 或 `/tls/ws`（可帶 `/sni/<名稱>`），以可解析的 `/p2p/<PeerId>` 結尾。
 *
 * @param components 已解析的位址元件。
 * @returns 符合時為 true。
 */
function isDirectPeerAddress(components: readonly Component[]): boolean {
  return (
    DIRECT_PEER_ADDRESS.test(components.map((component) => component.name).join('/')) &&
    endsWithPeerId(components)
  );
}

/**
 * `BOOTSTRAP` 一項的條件：直接位址，或經中繼的位址——中繼的直接位址之後接
 * `/p2p-circuit/p2p/<PeerId>`，結尾的 PeerId 同樣可以解析。
 *
 * @param components 已解析的位址元件。
 * @returns 符合時為 true。
 */
function isBootstrapAddress(components: readonly Component[]): boolean {
  if (components.at(-2)?.name !== 'p2p-circuit') return isDirectPeerAddress(components);
  return endsWithPeerId(components) && isDirectPeerAddress(components.slice(0, -2));
}

/**
 * `LISTEN_WS` 一項的條件：`/ip4|ip6/<位址>/tcp/<埠>/ws`、單獨的 `/p2p-circuit`，或一個中繼的直接
 * 位址（見 {@link isDirectPeerAddress}）之後接 `/p2p-circuit`。
 *
 * @param components 已解析的位址元件。
 * @returns 符合時為 true。
 */
function isListenAddress(components: readonly Component[]): boolean {
  const names = components.map((component) => component.name);
  if (
    names.length === 3 &&
    (names[0] === 'ip4' || names[0] === 'ip6') &&
    names[1] === 'tcp' &&
    names[2] === 'ws'
  )
    return true;
  if (names.at(-1) !== 'p2p-circuit') return false;
  const relay = components.slice(0, -1);
  return relay.length === 0 || isDirectPeerAddress(relay);
}

/**
 * 驗證設定的位置可以作為目錄使用；不建立任何東西。
 *
 * @param name 環境變數名稱。
 * @param yamlKey 對應的 yaml 鍵。
 * @param directory 設定的目錄。
 * @returns 原值。
 * @throws ConfigError 路徑已存在而不是目錄，或它最近的既有上層不是目錄。
 */
function readDirectory(name: string, yamlKey: string, directory: string): string {
  let path = resolve(directory);
  for (;;) {
    let isDirectory: boolean | null;
    try {
      isDirectory = statSync(path).isDirectory();
    } catch {
      isDirectory = null;
    }
    if (isDirectory === false)
      throw new ConfigError(
        `${name} 不合法：指向的路徑或它的上層已存在而且不是目錄；它必須是目錄，或是一個尚不存在、可以建立的位置（設定 env 或 yaml ${yamlKey}）`,
      );
    const parent = dirname(path);
    if (isDirectory === true || parent === path) return directory;
    path = parent;
  }
}

/**
 * 驗證 Cluster 或 Kubo 的 API 網址；訊息只點名變數，不回顯內容。
 *
 * @param name 環境變數名。
 * @param yamlKey 對應的 yaml 鍵。
 * @param value 待驗證的網址。
 * @returns 原值。
 * @throws ConfigError 不是合法的 http／https 網址，或網址帶有帳號、密碼、query 或 fragment。
 */
function readApiUrl(name: string, yamlKey: string, value: string): string {
  let url: URL | null;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:'))
    throw new ConfigError(
      `${name} 不合法：必須是 http 或 https 網址，例如 http://127.0.0.1:9094（設定 env 或 yaml ${yamlKey}）`,
    );
  if (url.username !== '' || url.password !== '')
    throw new ConfigError(
      `${name} 不合法：網址不可帶帳號或密碼；服務不使用網址裡的認證資訊（設定 env 或 yaml ${yamlKey}）`,
    );
  if (/[?#]/u.test(value))
    throw new ConfigError(
      `${name} 不合法：網址不可帶 query 或 fragment；服務在網址之後接上 API 路徑（設定 env 或 yaml ${yamlKey}）`,
    );
  return value;
}

const PORT_DIGITS = /^\d+$/u;
const MAX_PORT = 65_535;

/**
 * 解析一個埠的值。
 *
 * @param value 環境變數的字串，或 yaml 的值（數值純量以它在檔案中的原始寫法傳入，見
 *   {@link YamlSource.literal}）。
 * @returns 去除前後空白後只由數字組成、0 到 65535 的值；其他值與不是字串的值為 undefined。
 */
function parsePort(value: unknown): number | undefined {
  if (typeof value !== 'string' || !PORT_DIGITS.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed <= MAX_PORT ? parsed : undefined;
}

/**
 * 讀取一個監聽埠：環境變數有值時取它，否則取 yaml，兩者都未設定時用預設值。yaml 鍵不存在、為
 * null、空字串或只有空白的字串時算未設定，與環境變數為空字串或全為空白時相同。採用的值不合法時拒絕，
 * 不退回下一層。0 表示由系統配發一個空埠，實際的埠見啟動記錄。
 *
 * @param name 環境變數名。
 * @param yamlKey 對應的 yaml 鍵。
 * @param envValue 環境變數的有效字串值。
 * @param yamlValue yaml 鍵的值（見 {@link YamlSource.literal}）。
 * @param fallback 兩者都未設定時的預設埠。
 * @returns 0 到 65535 的整數。
 * @throws ConfigError 採用的值不是由數字組成、0 到 65535 的整數；訊息不回顯內容。
 */
function readPort(
  name: string,
  yamlKey: string,
  envValue: string | undefined,
  yamlValue: unknown,
  fallback: number,
): number {
  const yamlPort = typeof yamlValue === 'string' && yamlValue.trim() === '' ? undefined : yamlValue;
  if (!isConfigured(envValue, yamlPort)) return fallback;
  const port = parsePort(envValue ?? yamlPort);
  if (port === undefined)
    throw new ConfigError(
      `${name} 不合法：必須是由數字組成、0 到 65535 的整數，0 表示由系統配發一個空埠（設定 env 或 yaml ${yamlKey}）`,
    );
  return port;
}

// ── yaml 取值 helpers ──

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function yamlStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function yamlPosInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function yamlBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function yamlStrList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim());
  return items;
}

function normalizeCorsAllowedOrigins(values: readonly string[]): string[] {
  const normalized = new Set<string>();
  for (const value of values) {
    if (value === '*') {
      throw new ConfigError('CORS_ALLOWED_ORIGINS 不允許 wildcard "*"；必須逐一列出可信 origin');
    }

    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new ConfigError('CORS_ALLOWED_ORIGINS 含無效 origin');
    }

    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username !== '' ||
      url.password !== '' ||
      (url.pathname !== '' && url.pathname !== '/') ||
      url.search !== '' ||
      url.hash !== '' ||
      url.origin === 'null'
    ) {
      throw new ConfigError(
        'CORS_ALLOWED_ORIGINS 只接受 scheme + host (+ port)，不可含 credentials/path/query/fragment',
      );
    }
    normalized.add(url.origin);
  }
  return [...normalized];
}

const PROVIDER_POLICY_KEYS = ['ugc', 'legal', 'privacy', 'retention'] as const;

function loadProviderPolicies(
  env: NodeJS.ProcessEnv,
  providerYaml: Record<string, unknown>,
): ProviderPolicyUrls {
  const policiesYaml = asRecord(providerYaml['policies']);
  const unknownKey = Object.keys(policiesYaml).find(
    (key) => !PROVIDER_POLICY_KEYS.includes(key as (typeof PROVIDER_POLICY_KEYS)[number]),
  );
  if (unknownKey !== undefined) {
    throw new ConfigError(`provider.policies 含未知鍵：${unknownKey}`);
  }

  const policies: Record<string, string> = {};
  for (const key of PROVIDER_POLICY_KEYS) {
    const envName = `PROVIDER_POLICY_${key.toUpperCase()}_URL`;
    const value = envStr(env, envName) ?? yamlStr(policiesYaml[key]);
    if (value === undefined) continue;

    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new ConfigError(`${envName} 必須是有效 HTTPS URL`);
    }
    if (
      value.length > 2_048 ||
      url.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      throw new ConfigError(`${envName} 只接受不含 credentials/query/fragment 的 HTTPS URL`);
    }
    policies[key] = url.toString();
  }
  return policies;
}

/** 解析後的 yaml 設定檔。 */
interface YamlSource {
  /** 頂層 record。 */
  readonly root: Record<string, unknown>;
  /**
   * 取得指定路徑的 yaml 值；數值純量回傳它在檔案中的原始寫法（字串），例如 `0x1F90` 回傳
   * `"0x1F90"` 而不是 8080，讓埠的驗證只看寫法本身。路徑會穿過別名與 YAML 1.1 的合併鍵 `<<`。
   * `root` 在該位置沒有值時回傳 undefined 或 null；有值而取不到對應的純量寫法時回傳
   * {@link UNREADABLE_LITERAL}，埠的驗證把它當成已設定而不合法的值。其他值與 `root` 內的值相同。
   */
  readonly literal: (path: readonly string[]) => unknown;
}

/** `root` 在該位置有值，卻取不到對應純量在檔案中的寫法。 */
const UNREADABLE_LITERAL: unique symbol = Symbol('unreadable yaml literal');

const EMPTY_YAML: YamlSource = { root: {}, literal: () => undefined };

/**
 * 依 yaml 的合併語意，在一個 map 節點中找出鍵對應的值節點：明寫的鍵優先；沒有時依序查合併鍵帶進來
 * 的 map（合併鍵的值是序列時，序列中較前的 map 優先），被合併的 map 本身的合併鍵一併查。
 *
 * @param doc 所屬文件，用來解析別名。
 * @param node 要查的節點；別名先解析。
 * @param key 鍵。
 * @param visited 已查過的 map，避免別名形成循環時重複走訪。
 * @returns 值節點；不是 map 或找不到時為 undefined。
 */
function lookupYamlKey(doc: Document, node: unknown, key: string, visited: Set<unknown>): unknown {
  const target = isAlias(node) ? node.resolve(doc) : node;
  if (!isMap(target) || visited.has(target)) return undefined;
  visited.add(target);
  const mergeSources: unknown[] = [];
  let found: { value: unknown } | undefined;
  for (const pair of target.items) {
    const pairKey = isAlias(pair.key) ? pair.key.resolve(doc) : pair.key;
    if (!isScalar(pairKey)) continue;
    if (typeof pairKey.value === 'symbol' && pairKey.value.description === '<<') {
      const source = isAlias(pair.value) ? pair.value.resolve(doc) : pair.value;
      mergeSources.push(...(isSeq(source) ? source.items : [source]));
    } else if (pairKey.value === key) {
      found = { value: pair.value };
    }
  }
  if (found !== undefined) return found.value;
  for (const source of mergeSources) {
    const value = lookupYamlKey(doc, source, key, visited);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * 取得 toJS 結果中指定路徑的值。
 *
 * @param root 頂層 record。
 * @param path 鍵的路徑。
 * @returns 值；路徑中途不是物件或鍵不存在時為 undefined。
 */
function valueAtPath(root: Record<string, unknown>, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const key of path) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** 讀取 yaml 檔並解析；檔案不存在／無法解析／內容非物件一律視為空的設定檔（讓 main 可無條件帶一個
 *  預設設定路徑，操作者沒有建立檔案時照常以環境變數與預設值啟動）。 */
function loadYamlSource(yamlPath: string | undefined): YamlSource {
  if (yamlPath === undefined) return EMPTY_YAML;
  let raw: string;
  try {
    raw = readFileSync(yamlPath, 'utf8');
  } catch {
    return EMPTY_YAML;
  }
  let doc: Document;
  let root: Record<string, unknown>;
  try {
    const lineCounter = new LineCounter();
    doc = parseDocument(raw, { lineCounter });
    // 解析時的 warning（例如未知標籤）以 process warning 發出，只帶錯誤碼與位置、不帶設定檔原文，
    // 所以機密值不會出現在啟動輸出。
    for (const warning of doc.warnings) {
      const { line, col } = lineCounter.linePos(warning.pos[0]);
      process.emitWarning(`設定檔 YAML 警告 ${warning.code}：第 ${line} 行第 ${col} 欄`, {
        type: 'YAMLWarning',
        code: warning.code,
      });
    }
    if (doc.errors.length > 0) return EMPTY_YAML;
    root = asRecord(doc.toJS());
  } catch {
    return EMPTY_YAML;
  }
  if (Object.keys(root).length === 0) return EMPTY_YAML;
  return {
    root,
    literal: (path) => {
      const expected = valueAtPath(root, path);
      if (expected === undefined || expected === null) return expected;
      let node: unknown = doc.contents;
      const visited = new Set<unknown>();
      for (const key of path) {
        node = lookupYamlKey(doc, node, key, visited);
        visited.clear();
      }
      if (isAlias(node)) node = node.resolve(doc);
      if (isScalar(node) && Object.is(node.value, expected)) {
        if (typeof node.value !== 'number') return node.value;
        return typeof node.source === 'string' ? node.source : UNREADABLE_LITERAL;
      }
      return isScalar(node) || node === undefined ? UNREADABLE_LITERAL : expected;
    },
  };
}

/** 載入設定，並以環境值覆寫選用 YAML 與內建預設值。 */
export function loadConfig(env: NodeJS.ProcessEnv, yamlPath?: string): AppConfig {
  const yaml = loadYamlSource(yamlPath);
  const root = yaml.root;
  const authYaml = asRecord(root['auth']);
  const quotasYaml = asRecord(root['quotas']);
  const rateLimitYaml = asRecord(root['rate_limit']);
  const signerRateLimitYaml = asRecord(root['signer_rate_limit']);
  const dmcaYaml = asRecord(root['dmca']);
  const metricsYaml = asRecord(root['metrics']);
  const providerYaml = asRecord(root['provider']);

  const ledgerDbAddress = envStr(env, 'LEDGER_DB_ADDRESS') ?? yamlStr(root['ledger_db_address']);
  if (ledgerDbAddress === undefined) {
    throw new ConfigError(
      'LEDGER_DB_ADDRESS 為必填：帳本 replica peer 需要帳本位址才能決定複寫哪一條鏈（設定 env 或 yaml ledger_db_address）',
    );
  }
  const governanceSigners =
    envList(env, 'GOVERNANCE_SIGNERS') ?? yamlStrList(root['governance_signers']) ?? [];
  if (governanceSigners.length === 0) {
    throw new ConfigError(
      'GOVERNANCE_SIGNERS 為必填：帳本位址與檢查點採納都以治理簽署者為信任根（設定 env 或 yaml governance_signers）',
    );
  }
  const ledgerNetworkLabel = readNetworkLabel(
    envStr(env, 'LEDGER_NETWORK_LABEL'),
    root['ledger_network_label'],
  );
  const ledgerChainGeneration = readChainGeneration(
    envStr(env, 'LEDGER_CHAIN_GENERATION'),
    root['ledger_chain_generation'],
  );
  const generationBound = readGenerationBoundSettings(ledgerChainGeneration, env, root);

  const dmcaEnable =
    env['DMCA_ENABLE'] !== undefined
      ? env['DMCA_ENABLE'] === 'true'
      : (yamlBool(dmcaYaml['enable']) ?? false);
  const designatedAgentRegistration =
    envStr(env, 'DMCA_DESIGNATED_AGENT_REGISTRATION') ??
    yamlStr(dmcaYaml['designated_agent_registration']) ??
    'not-declared';
  if (!['not-declared', 'registered'].includes(designatedAgentRegistration)) {
    throw new ConfigError(
      'DMCA_DESIGNATED_AGENT_REGISTRATION 只接受 not-declared 或 registered；這是營運者聲明，不代表安全港資格',
    );
  }
  const dmcaAdminToken = envStr(env, 'DMCA_ADMIN_TOKEN') ?? yamlStr(dmcaYaml['admin_token']);
  if (dmcaEnable && dmcaAdminToken === undefined) {
    throw new ConfigError(
      'DMCA_ENABLE=true 時 DMCA_ADMIN_TOKEN 為必填；拒絕以不可操作或不明確的管理憑證啟動',
    );
  }

  const port = readPort('PORT', 'port', envStr(env, 'PORT'), yaml.literal(['port']), DEFAULT_PORT);
  const metrics = {
    enabled:
      env['METRICS_ENABLE'] !== undefined
        ? env['METRICS_ENABLE'] === 'true'
        : (yamlBool(metricsYaml['enabled']) ?? false),
    host: envStr(env, 'METRICS_HOST') ?? yamlStr(metricsYaml['host']) ?? DEFAULT_METRICS_HOST,
    port: readPort(
      'METRICS_PORT',
      'metrics.port',
      envStr(env, 'METRICS_PORT'),
      yaml.literal(['metrics', 'port']),
      DEFAULT_METRICS_PORT,
    ),
  };
  if (metrics.enabled && metrics.port !== 0 && metrics.port === port) {
    throw new ConfigError(
      `METRICS_PORT 與 PORT 都是 ${port}：啟用 metrics 時兩者必須不同（其中一個設為 0 時由系統配發）`,
    );
  }

  const dataDir = readDirectory(
    'DATA_DIR',
    'data_dir',
    envStr(env, 'DATA_DIR') ?? yamlStr(root['data_dir']) ?? DEFAULT_DATA_DIR,
  );

  return {
    port,
    corsAllowedOrigins: normalizeCorsAllowedOrigins(
      envCorsOrigins(env) ?? yamlStrList(root['cors_allowed_origins']) ?? [],
    ),
    dataDir,
    ledgerDbAddress,
    listenWs: readMultiaddrList(
      'LISTEN_WS',
      'listen_ws',
      envList(env, 'LISTEN_WS') ?? yamlStrList(root['listen_ws']) ?? DEFAULT_LISTEN_WS,
      isListenAddress,
      '每一項必須是 /ip4 或 /ip6 位址接 /tcp/<埠>/ws（例如 /ip4/0.0.0.0/tcp/4001/ws，TLS 由 ingress 或反向代理終止），或 circuit relay 的 /p2p-circuit（可接在一個中繼的 WebSocket 位址之後，例如 /dns4/<域名>/tcp/443/wss/p2p/<PeerId>/p2p-circuit）',
    ),
    bootstrap: readMultiaddrList(
      'BOOTSTRAP',
      'bootstrap',
      envList(env, 'BOOTSTRAP') ?? yamlStrList(root['bootstrap']) ?? [],
      isBootstrapAddress,
      '每一項必須是節點的 WebSocket 位址（例如 /dns4/<域名>/tcp/443/wss/p2p/<PeerId>），或一個中繼的這種位址之後接 /p2p-circuit/p2p/<PeerId>；每個 PeerId 都可以解析',
    ),
    relayEnabled: envBool(env, 'RELAY_ENABLE') ?? yamlBool(root['relay_enabled']) ?? true,
    governanceSigners,
    ledgerNetworkLabel,
    ledgerChainGeneration,
    ...generationBound,
    clusterApiUrl: readApiUrl(
      'CLUSTER_API_URL',
      'cluster_api_url',
      envStr(env, 'CLUSTER_API_URL') ?? yamlStr(root['cluster_api_url']) ?? DEFAULT_CLUSTER_API_URL,
    ),
    kuboApiUrl: readApiUrl(
      'KUBO_API_URL',
      'kubo_api_url',
      envStr(env, 'KUBO_API_URL') ?? yamlStr(root['kubo_api_url']) ?? DEFAULT_KUBO_API_URL,
    ),
    auth: {
      authorizedSigners:
        envList(env, 'AUTHORIZED_SIGNERS') ?? yamlStrList(authYaml['authorized_signers']) ?? [],
      reputationThreshold: readOptionalInt(
        envStr(env, 'REPUTATION_THRESHOLD'),
        yamlPosInt(authYaml['reputation_threshold']),
      ),
    },
    quotas: {
      perSignerMaxPins: readInt(
        envStr(env, 'QUOTA_PER_SIGNER_MAX_PINS'),
        yamlPosInt(quotasYaml['per_signer_max_pins']) ?? DEFAULT_PER_SIGNER_MAX_PINS,
      ),
      perSignerMaxSizeGb: readInt(
        envStr(env, 'QUOTA_PER_SIGNER_MAX_SIZE_GB'),
        yamlPosInt(quotasYaml['per_signer_max_size_gb']) ?? DEFAULT_PER_SIGNER_MAX_SIZE_GB,
      ),
      globalMaxSizeTb: readPositiveNumber(
        envStr(env, 'QUOTA_GLOBAL_MAX_SIZE_TB'),
        yamlPosInt(quotasYaml['global_max_size_tb']) ?? DEFAULT_GLOBAL_MAX_SIZE_TB,
      ),
    },
    rateLimit: {
      capacity: readInt(
        envStr(env, 'RATE_LIMIT_CAPACITY'),
        yamlPosInt(rateLimitYaml['capacity']) ?? DEFAULT_RATE_LIMIT_CAPACITY,
      ),
      refillPerSec: readInt(
        envStr(env, 'RATE_LIMIT_REFILL_PER_SEC'),
        yamlPosInt(rateLimitYaml['refill_per_sec']) ?? DEFAULT_RATE_LIMIT_REFILL_PER_SEC,
      ),
    },
    signerRateLimit: {
      capacity: readInt(
        envStr(env, 'SIGNER_RATE_LIMIT_CAPACITY'),
        yamlPosInt(signerRateLimitYaml['capacity']) ?? DEFAULT_SIGNER_RATE_LIMIT_CAPACITY,
      ),
      refillPerSec: readInt(
        envStr(env, 'SIGNER_RATE_LIMIT_REFILL_PER_SEC'),
        yamlPosInt(signerRateLimitYaml['refill_per_sec']) ??
          DEFAULT_SIGNER_RATE_LIMIT_REFILL_PER_SEC,
      ),
    },
    provider: {
      ugcReadEnabled:
        envBool(env, 'PROVIDER_UGC_READ_ENABLE') ??
        yamlBool(providerYaml['ugc_read_enabled']) ??
        true,
      ugcWriteEnabled:
        envBool(env, 'PROVIDER_UGC_WRITE_ENABLE') ??
        yamlBool(providerYaml['ugc_write_enabled']) ??
        true,
      transparencyEnabled:
        envBool(env, 'PROVIDER_TRANSPARENCY_ENABLE') ??
        yamlBool(providerYaml['transparency_enabled']) ??
        true,
      designatedAgentRegistration: designatedAgentRegistration as DesignatedAgentRegistration,
      policies: loadProviderPolicies(env, providerYaml),
    },
    metrics,
    dmca: {
      enable: dmcaEnable,
      noticeStore: readDirectory(
        'DMCA_NOTICE_STORE',
        'dmca.notice_store',
        envStr(env, 'DMCA_NOTICE_STORE') ??
          yamlStr(dmcaYaml['notice_store']) ??
          join(dataDir, 'dmca-notices'),
      ),
      adminDocsEnabled:
        env['DMCA_ADMIN_DOCS_ENABLE'] !== undefined
          ? env['DMCA_ADMIN_DOCS_ENABLE'] === 'true'
          : (yamlBool(dmcaYaml['admin_docs_enabled']) ?? false),
      adminToken: dmcaAdminToken,
      adminOperatorId:
        envStr(env, 'DMCA_ADMIN_OPERATOR_ID') ??
        yamlStr(dmcaYaml['admin_operator_id']) ??
        'self-hosted-admin',
      trustCloudflareAccessIdentity:
        env['DMCA_TRUST_CLOUDFLARE_ACCESS_IDENTITY'] !== undefined
          ? env['DMCA_TRUST_CLOUDFLARE_ACCESS_IDENTITY'] === 'true'
          : (yamlBool(dmcaYaml['trust_cloudflare_access_identity']) ?? false),
      smtpUrl: envStr(env, 'SMTP_URL') ?? yamlStr(dmcaYaml['smtp_url']),
      agentEmail: envStr(env, 'DMCA_AGENT_EMAIL') ?? yamlStr(dmcaYaml['agent_email']),
      deliveryRetryBaseMs: readInt(
        envStr(env, 'DMCA_DELIVERY_RETRY_BASE_MS'),
        yamlPosInt(dmcaYaml['delivery_retry_base_ms']) ?? DEFAULT_DMCA_DELIVERY_RETRY_BASE_MS,
      ),
      deliveryRetryMaxMs: readInt(
        envStr(env, 'DMCA_DELIVERY_RETRY_MAX_MS'),
        yamlPosInt(dmcaYaml['delivery_retry_max_ms']) ?? DEFAULT_DMCA_DELIVERY_RETRY_MAX_MS,
      ),
      businessDayHolidays:
        envList(env, 'DMCA_BUSINESS_DAY_HOLIDAYS') ??
        yamlStrList(dmcaYaml['business_day_holidays']) ??
        [],
    },
  };
}

/** 把服務層設定收斂為 API server 真正使用的欄位，避免啟動組裝漏傳 CORS allowlist。 */
export function toApiConfig(config: AppConfig): ApiConfig {
  return {
    port: config.port,
    corsAllowedOrigins: config.corsAllowedOrigins,
    auth: config.auth,
    rateLimit: config.rateLimit,
    signerRateLimit: config.signerRateLimit,
    provider: {
      ...config.provider,
      legalNoticeEnabled: config.dmca.enable,
      counterNoticeEnabled: config.dmca.enable,
      transparencyEnabled: config.dmca.enable && config.provider.transparencyEnabled,
    },
  };
}
