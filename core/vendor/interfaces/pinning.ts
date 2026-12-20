/**
 * PinningProvider — pinning 節點的可替換抽象（社群／自架；玩家設定頁可自選）
 */
import type { CID, Result, Timestamp } from './shared';

/** 已驗證公開 pin API 接受的封閉詞彙。 */
export const PIN_REQUEST_CATEGORIES = ['part', 'track'] as const;

/** HTTP 507 pinning 回應送出的完整封閉詞彙。 */
export const PINNING_QUOTA_REASONS = [
  'signer-pins',
  'signer-size',
  'global-size',
  'in-flight',
  'reservation-exceeded',
  'accounting-unavailable',
] as const;

/** provider root-scoped UGC block API 的路徑樣板；`{rootCid}`、`{blockCid}` 各佔一個路徑 segment。 */
export const PINNING_UGC_BLOCK_PATH_TEMPLATE = '/api/ugc/{rootCid}/blocks/{blockCid}';

/**
 * provider DMCA 下架通知與反通知表單的欄位上限、內容項目數與請求本體位元組上限。
 * 文字欄位的長度以 UTF-16 碼元計（JavaScript 字串的 `length`），量的是去除前後空白後的值。
 * provider 收件驗證與 DMCA 頁都以這組值為上限。
 */
export const DMCA_FORM_LIMITS = {
  /** 通知與反通知請求本體的位元組上限。 */
  requestMaxBytes: 262_144,
  /** 姓名、組織名、代理人姓名。 */
  personNameMaxChars: 200,
  /** 電子郵件位址。 */
  emailMaxChars: 320,
  /** 電話。 */
  phoneMaxChars: 100,
  /** 郵寄地址。 */
  postalAddressMaxChars: 2000,
  /** 簽名。 */
  signatureMaxChars: 200,
  /** 簽署日期。 */
  signatureDateMaxChars: 32,
  /** 內容項目的網址。 */
  contentUrlMaxChars: 2048,
  /** 內容項目的說明。 */
  contentDescriptionMaxChars: 1000,
  /** 一張通知或反通知列出的內容項目數。 */
  contentItemsMax: 20,
  /** 通知：代理人與權利人的關係。 */
  agentRelationshipMaxChars: 500,
  /** 通知：作品名稱。 */
  workTitleMaxChars: 500,
  /** 通知：作品說明。 */
  workDescriptionMaxChars: 4000,
  /** 通知：著作權登記號。 */
  workRegistrationNumberMaxChars: 200,
  /** 通知：作品首次發表日期。 */
  workPublicationDateMaxChars: 32,
  /** 通知：表單自填的創作者 PeerId。 */
  creatorPeerIdMaxChars: 128,
  /** 反通知：原通知案號。 */
  originalNoticeIdMaxChars: 128,
  /** 反通知：聯邦地區法院。 */
  federalDistrictMaxChars: 500,
} as const;

/** provider 宣告 UGC 讀取 CORS 模式的封閉詞彙。 */
export const PINNING_UGC_READ_CORS_MODES = ['operator-allowlist'] as const;

/** provider 宣告的 UGC 讀取 CORS 模式。 */
export type PinningUgcReadCorsMode = (typeof PINNING_UGC_READ_CORS_MODES)[number];

/** 已驗證公開 pin API 接受的 UGC 根分類。 */
export type PinRequestCategory = (typeof PIN_REQUEST_CATEGORIES)[number];

/** pinning 服務回傳的機器可讀額度拒絕。 */
export type PinningQuotaReason = (typeof PINNING_QUOTA_REASONS)[number];

/** 由獨立選定 provider 實作的可替換 pinning 節點 contract。 */
export interface PinningProvider {
  /** 顯示給玩家的人工可讀 provider 標籤。 */
  readonly nodeName: string;
  /** 正規化管理 API base URL。 */
  readonly nodeUrl: string;
  /** 選擇來源；這是路由 provenance，絕非信任或法律標籤。 */
  readonly source: 'manual' | 'session' | 'community';
  /** provider 目前是否有 cluster peer 與可用 Kubo 容量。 */
  isAvailable(): Promise<boolean>;
  /** 回傳 provider 自有的正交能力宣告。 */
  getDescriptor(): Promise<Result<PinningProviderDescriptor>>;
  /** 驗證並提交完整 pin 請求。 */
  pin(request: PinRequest): Promise<Result<void>>;
  /** 驗證並移除指定 CID 的 pin。 */
  unpin(cid: CID): Promise<Result<void>>;
  /** 回傳嚴格解析的節點、容量、cluster 與同步統計。 */
  getStats(): Promise<Result<PinningStats>>;
  /** HTTP gateway URL（CDN-style fallback 取用內容） */
  getGatewayUrl(cid: CID): string;
}

/** provider 自有能力與宣告；client 絕不推斷法律 eligibility。 */
export interface PinningProviderDescriptor {
  readonly schemaVersion: 1;
  readonly providerId: string;
  readonly capabilities: {
    readonly ugcRead: {
      readonly enabled: boolean;
      /** provider 供應的 UGC 內容 profile；各值等於 client 支援的 canonical profile。 */
      readonly contentProfile: {
        readonly id: string;
        readonly rootCodecs: readonly string[];
        readonly multihash: string;
        readonly chunkBytes: number;
        readonly maxLogicalBytes: number;
        readonly maxBlocks: number;
      };
      /** provider 供應 UGC block 的讀取方式。 */
      readonly retrieval: {
        readonly rootScopedBlockApi: true;
        readonly pathTemplate: typeof PINNING_UGC_BLOCK_PATH_TEMPLATE;
        readonly carV1: boolean;
        readonly cors: PinningUgcReadCorsMode;
      };
    };
    readonly ugcWrite: {
      readonly enabled: boolean;
      readonly authorization: 'operator-policy';
    };
    readonly legalNotice: { readonly enabled: boolean };
    readonly counterNotice: { readonly enabled: boolean };
    readonly transparency: { readonly enabled: boolean };
  };
  readonly declarations: {
    readonly designatedAgentRegistration: 'not-declared' | 'registered';
    readonly safeHarborEligibility: 'not-asserted';
  };
  readonly policies: {
    readonly ugc?: string;
    readonly legal?: string;
    readonly privacy?: string;
    readonly retention?: string;
  };
}

/** pinning 節點管理 API 回傳的統計。 */
export interface PinningStats {
  /** 穩定節點識別碼，通常為 PeerId。 */
  readonly nodeId: string;
  /** pinning 服務軟體版本。 */
  readonly version: string;
  /** 節點目前 pinned 的 CID 數量。 */
  readonly totalPinnedCount: number;
  /** 歸屬目前 pin set 的總 bytes。 */
  readonly totalSizeBytes: number;
  /** provider 額度帳本目前是否准入另一個 pin。 */
  readonly acceptingPins: boolean;
  /** 歸屬 provider 全域額度的實體 bytes。 */
  readonly quotaUsedBytes: number;
  /** 已設定的 provider 全域額度 bytes。 */
  readonly quotaLimitBytes: number;
  /** Kubo repository 剩餘容量 bytes。 */
  readonly availableSpaceBytes: number;
  /** 此節點可見的 IPFS Cluster peer 數量。 */
  readonly ipfsClusterPeers: number;
  /** 服務運作秒數。 */
  readonly uptime: number;
  /** 最近帳本同步的 UNIX 毫秒時間戳。 */
  readonly lastSyncTimestamp: Timestamp;
}

/** 送至既有 pinning HTTP API 的請求欄位。 */
export interface PinRequest {
  /** 要保存的內容識別碼。 */
  readonly cid: CID;
  /** 與內容關聯的伺服器中繼資料分類。 */
  readonly category: PinRequestCategory;
  /** client 宣告且用於准入控制的 byte 估算。 */
  readonly sizeHintBytes: number;
}
