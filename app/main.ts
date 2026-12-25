/**
 * pinning service 進入點（`pnpm start`）——把 config／identity／ledger-node／pinning 客戶端／
 * 配額／授權／reconcile 訂閱／管理 API（＋選配 DMCA）組成一個可長駐的服務。
 *
 * 組裝順序（資源取得序）＝config → 信任根與帳本位址核對 → 來源檢查點證明 bundle 的讀入與核對
 * （世代大於 1 時）→ identity → ledger-node（內含 stores／libp2p／ledger／ipfs；全新資料以簽章鏈啟動）
 * → pinning 客戶端（lazy、不預先連線）→ private metrics listener（選配）→ 量測 Cluster roots 並重建
 * block 引用配額帳（重建不出來
 * 時帳不可用，恢復動作依退避間隔再重建，reconcile 的每一次嘗試開始前也重建）→ DMCA（選配）→
 * subscriber 訂閱 onCheckpointAdopted（reconcile 未完成時重試）→ api server。收攤（SIGINT／SIGTERM）
 * 逆序執行。
 *
 * 設定錯誤都在建立資料目錄、開任何埠之前發現：設定載入（含 LISTEN_WS、BOOTSTRAP、DATA_DIR、
 * CLUSTER_API_URL 與 KUBO_API_URL 的驗證，以及世代與 GENESIS_TIMESTAMP、來源檢查點證明兩項設定的
 * 對應）→ 信任根與帳本位址核對 → 來源檢查點證明 bundle 的讀入與核對 → 節點身分。四步只讀取設定與
 * bundle 檔，不讀取資料目錄的內容。
 *
 * 兩條跨模組接線：
 * ①`authDeps.reputationOf`＝讀節點自身 derive 的最新 DerivedState 的 reputation.scores（查無＝
 *   undefined＝不授權）。DerivedState 快照以各域皆空的狀態起手（供讀取信譽分數、黑名單與作品紀錄，
 *   三者在這份起手值裡都是空的），啟動時的背景刷新、帳本事件（onEvent）與檢查點採納都會刷新它——api 的
 *   授權判定是同步介面，只能讀這份就近快照，無法對每個請求即時非同步重算（見 reputationOf 說明）。
 * ②`DenyList.countNotRestoredTakedowns`＝DMCA 啟用時接 NoticeStore 同名方法、關閉時省略（恆 0）。
 *   api 的 `authDeps.isRepeatInfringer` 是同步介面，DMCA 判定卻是非同步（讀 level），故以一份
 *   同步可讀的 repeat-infringer 集橋接：啟動時預熱、每日掃描時刷新（見 refreshRepeatInfringers）。
 * ③DMCA 下架期間的內容 CID 集合（DmcaTakedownSet）：DMCA 服務在下架、恢復與拒絕時維護，啟動時在任何
 *   掃描、reconcile 與 api 收件之前由案卷 store 重建；api 的 `/pin` 與 UGC 讀取、reconcile 的 pin 與
 *   清理都讀這一份。DMCA 關閉時集合恆空。接線見 dmca-takedown-wiring.ts。
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadConfig, toApiConfig } from '../config/load';
import { createApiServer, type ApiDeps, type StatsBody } from '../api';
import { emptyDerivedState, publicKeyToPeerId, type DerivedState, type PeerId } from '../core';
import {
  createDmcaService,
  createDmcaInboxCrypto,
  createDmcaLifecycleExecutor,
  createNodemailerMailer,
  createNoticeStore,
  type DmcaService,
  type DmcaTakedownSet,
  mountDmcaRoutes,
  type Mailer,
  type MountableServer,
  type NoticeStore,
  uploadersOf,
} from '../dmca';
import { loadIdentity, startLedgerNode } from '../node';
import {
  createNoopMetrics,
  createPrometheusMetrics,
  startMetricsServer,
  type PinningMetrics,
} from '../metrics';
import { createClusterClient, createKuboClient, QuotaLedger, type KuboClient } from '../pinning';
import { DenyList, type DenyListDeps } from '../subscriber';
import { restoreRetryControlsOf, startDmcaSweepSchedule } from './dmca-sweep-wiring';
import { startWithDmcaTakedowns } from './dmca-takedown-wiring';
import { createPinExecutor, instrumentClusterClient } from './pin-wiring';
import {
  startCheckpointFollowers,
  startQuotaAccounting,
  type ServiceOutput,
} from './service-wiring';
import {
  exitOnStartFailure,
  initialCheckpointBundleOf,
  ledgerNodeConfigOf,
  ledgerTrustRootOf,
  type ServiceExitDeps,
} from './startup';

const SERVICE_VERSION = process.env['npm_package_version'] ?? '0.0.0';
const DAILY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

const processExit: Pick<ServiceExitDeps, 'exit' | 'log'> = {
  exit: (code) => process.exit(code),
  log: (message, detail) =>
    detail === undefined ? console.error(message) : console.error(message, detail),
};

/** 服務記錄的輸出處：一般記錄寫到標準輸出，警告寫到標準錯誤。 */
const serviceOutput: ServiceOutput = {
  info: (message) => console.log(message),
  warn: (message, detail) =>
    detail === undefined ? console.warn(message) : console.warn(message, detail),
};

/** DMCA 開了卻沒設 SMTP 時的 fail-closed mailer：讓確認信失敗、反通知交付進入重試。 */
function loggingNoopMailer(): Mailer {
  return {
    async send() {
      throw new Error('mailer-unavailable');
    },
  };
}

interface DmcaWiring {
  /** /api/dmca/* 的委派處理器（單一 dispatcher）。 */
  readonly dmcaHandler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  /** DenyList repeat-infringer 判定的計數來源（接 NoticeStore 同名方法）。 */
  readonly countNotRestoredTakedowns: (signer: string) => Promise<number>;
  /** repeat-infringer 集刷新時列舉候選 signer 用（provider pin metadata）。 */
  readonly noticeStore: NoticeStore;
  /** 由案卷 store 重建下架期間的內容 CID 集合。 */
  rebuildTakedowns(): Promise<void>;
  /** 把 reconcile 在下架期間發現的 pin 補進案卷。 */
  readonly recordWithdrawnPin: DmcaService['recordWithdrawnPin'];
  /** 案卷裡等待放回的請求；管理 API 的 `/unpin` 取消它們，`/pin` 查詢進行中的取消。 */
  readonly heldRequests: Pick<DmcaService, 'holdsRequest' | 'beginCancellation' | 'isCancelling'>;
  /**
   * 定期掃描：重試未完成的下架，並把 Cluster 上保存已下架內容的 pin 補進案卷後取消；重試反通知轉交；
   * 反通知的恢復時點已到且沒有訴訟 hold 的案件解除法律阻擋，各筆 pin 的恢復由恢復重試的排程器進行；
   * 清除 72h 未確認 Notice。
   */
  runSweep(): Promise<void>;
  runDeliverySweep(): Promise<void>;
  /** 依案卷排程恢復中 CID 的重試計時器。 */
  startRestoreRetries(): Promise<void>;
  /** 停止恢復重試的計時器。 */
  stopRestoreRetries(): void;
}

/** DMCA 模組接線（僅在 DMCA_ENABLE 時建立）；不含 repeat-infringer 集刷新——那需要 denyList，
 *  留給 main 在 denyList 建好後負責，避免與本函式互相引用成環。 */
function setupDmca(params: {
  readonly noticeStorePath: string;
  readonly smtpUrl: string | undefined;
  readonly agentEmail: string | undefined;
  readonly adminToken: string | undefined;
  readonly adminOperatorId: string;
  readonly trustCloudflareAccessIdentity: boolean;
  readonly adminDocsEnabled: boolean;
  readonly deliveryRetryBaseMs: number;
  readonly deliveryRetryMaxMs: number;
  readonly businessDayHolidays: readonly string[];
  readonly metrics: PinningMetrics;
  readonly cluster: ReturnType<typeof createClusterClient>;
  readonly kubo: KuboClient;
  readonly quota: QuotaLedger;
  readonly takedowns: DmcaTakedownSet;
  /** 目前的帳本狀態；通知列出作品 CID 時由作品紀錄換算內容 CID。 */
  readonly currentState: () => DerivedState;
  readonly providerId: PeerId;
  readonly signProviderMessage: (message: Uint8Array) => Promise<Uint8Array>;
  readonly registerShutdown: (step: () => Promise<void>) => void;
}): DmcaWiring {
  if (params.adminToken === undefined) {
    throw new Error('DMCA 啟用時 DMCA_ADMIN_TOKEN 為必填（config 驗證不變量遭破壞）');
  }
  const noticeStore = createNoticeStore(params.noticeStorePath);
  params.registerShutdown(() => noticeStore.close());

  const mailer: Mailer =
    params.smtpUrl !== undefined ? createNodemailerMailer(params.smtpUrl) : loggingNoopMailer();
  if (params.smtpUrl === undefined)
    console.warn(
      '[pinning] DMCA 已啟用但未設定 SMTP_URL——申訴人收不到信箱確認信，DMCA 流程無法完成；請設定 SMTP_URL',
    );

  const agentEmail = params.agentEmail ?? '';
  if (agentEmail === '')
    console.warn('[pinning] DMCA 已啟用但未設定 DMCA_AGENT_EMAIL——到案通知無收件人');

  const executor = createDmcaLifecycleExecutor({
    cluster: params.cluster,
    kubo: params.kubo,
    quota: params.quota,
    currentState: params.currentState,
  });

  const service = createDmcaService({
    store: noticeStore,
    mailer,
    executor,
    clock: { now: () => Date.now() },
    takedowns: params.takedowns,
    agentEmail,
    counterDeliveryRetryBaseMs: params.deliveryRetryBaseMs,
    counterDeliveryRetryMaxMs: params.deliveryRetryMaxMs,
    businessDayHolidays: params.businessDayHolidays,
    recordCounterDelivery: (outcome) => params.metrics.recordDmcaDelivery(outcome),
  });

  // 單一 dispatcher：以假 MountableServer 擷取 dmca 的 request 處理器，但不把它掛成第二個
  // 'request' listener——改由 api server 對 /api/dmca/* 前綴委派給它（見 api ApiDeps.dmcaHandler）。
  let capturedHandler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined;
  const captureServer: MountableServer = {
    on: (_event, listener) => {
      capturedHandler = listener;
    },
  };
  mountDmcaRoutes(
    captureServer,
    service,
    createDmcaInboxCrypto({
      providerId: params.providerId,
      now: () => Date.now(),
      randomNonce: () => randomBytes(16),
      sign: params.signProviderMessage,
    }),
    params.adminToken,
    params.adminOperatorId,
    params.trustCloudflareAccessIdentity,
    params.adminDocsEnabled,
  );
  if (capturedHandler === undefined)
    throw new Error('mountDmcaRoutes 未註冊 request 處理器（無法建立 dmca dispatcher）');
  const dmcaHandler = capturedHandler;

  const runSweep = async (): Promise<void> => {
    const now = Date.now();
    const startedAt = Date.now();
    let failed = false;
    try {
      await service.sweepTakedowns(now);
    } catch (error) {
      failed = true;
      console.warn('[pinning] DMCA 自動 takedown 重試掃描失敗', error);
    }
    try {
      await service.sweepCounterDeliveries(now);
    } catch {
      failed = true;
      console.warn('[pinning] DMCA claimant delivery retry sweep failed');
    }
    try {
      await service.sweepCounterRestores(now);
    } catch (error) {
      failed = true;
      console.warn('[pinning] DMCA 自動 restore 掃描失敗', error);
    }
    try {
      await service.purgeUnconfirmed(now);
    } catch (error) {
      failed = true;
      console.warn('[pinning] DMCA 未確認案清除失敗', error);
    }
    params.metrics.recordDmcaSweep(failed ? 'error' : 'success', Date.now() - startedAt);
  };

  return {
    dmcaHandler,
    countNotRestoredTakedowns: (signer) => noticeStore.countNotRestoredTakedowns(signer),
    noticeStore,
    rebuildTakedowns: () => service.rebuildTakedowns(),
    recordWithdrawnPin: (record) => service.recordWithdrawnPin(record),
    heldRequests: service,
    runSweep,
    runDeliverySweep: () => service.sweepCounterDeliveries(Date.now()),
    ...restoreRetryControlsOf(service),
  };
}

async function main(): Promise<void> {
  const config = loadConfig(process.env, process.env['CONFIG_PATH'] ?? 'config/config.yaml');
  const metrics = config.metrics.enabled ? createPrometheusMetrics() : createNoopMetrics();

  const shutdownSteps: (() => Promise<void>)[] = [];
  const registerShutdown = (step: () => Promise<void>): void => {
    shutdownSteps.push(step);
  };
  const runShutdown = async (): Promise<void> => {
    for (const step of [...shutdownSteps].reverse()) {
      try {
        await step();
      } catch (error) {
        console.error('[pinning] 收攤步驟失敗（繼續其餘步驟）', error);
      }
    }
  };

  try {
    // ── 帳本信任根（治理簽署者、網路標籤、世代）──
    // 帳本位址由信任根算出；設定的位址不是算出的位址時在取得任何資源之前就停下。世代 1 的帳本，
    // 治理簽署者同時寫入 genesis，作為檢查點採納的起始授權 signer set。
    const trustRoot = ledgerTrustRootOf(config);

    // ── 來源檢查點證明（世代大於 1）──
    // 讀入 bundle、離線驗完整份內容，並核對 commitment、目標簽署者與來源帳本位址；只讀 bundle 檔。
    // 世代大於 1 的帳本，起始授權 signer set 是驗過的切點狀態的治理簽署者。
    const initialCheckpoint = await initialCheckpointBundleOf(config, trustRoot);

    // ── identity ──
    const privateKey = await loadIdentity(process.env);
    const selfPeerId = publicKeyToPeerId(privateKey.publicKey.raw);
    console.log(`[pinning] identity 就緒（peerId=${selfPeerId}）`);

    // ── ledger node（stores／libp2p／ledger／ipfs 皆在內部組裝）──
    // 資料目錄沒有檢查點也沒有起點紀錄時，開庫前向對等節點查詢並以簽章鏈啟動；沒有來源回答時
    // 不開庫、啟動失敗。
    const node = await startLedgerNode(
      ledgerNodeConfigOf(config, privateKey, trustRoot, initialCheckpoint),
    );
    registerShutdown(() => node.close());
    const start = node.checkpointBootstrap();
    console.log(
      `[pinning] ledger 就緒（address=${node.ledger.ledgerAddress || config.ledgerDbAddress} start=${
        start === null
          ? 'none'
          : start.kind === 'checkpoint'
            ? `checkpoint:${start.latest}`
            : start.kind
      }）`,
    );

    // ── pinning 客戶端（lazy：建構不連線，實際呼叫時才打 HTTP）──
    const cluster = instrumentClusterClient(createClusterClient(config.clusterApiUrl), metrics);
    const kubo = createKuboClient(config.kuboApiUrl);
    const blocks = node.transferBlocks;

    const quota = new QuotaLedger(config.quotas);

    // metrics 採 pull-time 容量採集：每次 scrape 同步讀 Kubo repo 與 quota snapshot，避免只有
    // /stats 被呼叫時 gauges 才刷新。Kubo 不可讀時 listener 回 503，Prometheus up=0，不輸出
    // 可能過時的容量值。listener 在配額帳的第一次重建之前開始監聽：重建進行中配額帳可用的
    // gauge 為 0。
    if (config.metrics.enabled) {
      const metricsServer = startMetricsServer(
        { host: config.metrics.host, port: config.metrics.port },
        metrics,
        async () => {
          const kuboStats = await kubo.stats();
          const quotaSnapshot = quota.snapshot();
          metrics.setCapacity({
            repoSizeBytes: kuboStats.repoSizeBytes,
            storageMaxBytes:
              kuboStats.storageMaxBytes ?? kuboStats.repoSizeBytes + kuboStats.availableBytes,
            quotaGlobalUsedBytes: quotaSnapshot.physicalSizeBytes,
            quotaGlobalLimitBytes: quotaSnapshot.globalMaxSizeBytes,
          });
        },
      );
      registerShutdown(() => metricsServer.close());
      const metricsPort = await metricsServer.ready;
      console.log(
        `[pinning] private metrics 就緒（host=${config.metrics.host} port=${metricsPort}）`,
      );
    }

    // ── 配額帳：以 Cluster roots＋Kubo 完整 DAG 重建逐 block 引用索引。帳一建立是不可用的，
    // 重建成功後才收件；任一項不可量測時新 pin fail-closed，unpin／DMCA takedown 不經配額檢查、
    // 照常送往 Cluster，避免以不完整帳本超額收件。帳不可用的期間恢復動作依退避間隔再重建，
    // reconcile 的每一次嘗試開始前也重建（見 service-wiring.ts）。 ──
    const { accounting: quotaAccounting } = await startQuotaAccounting({
      cluster,
      kubo,
      quota,
      registerShutdown,
      output: serviceOutput,
      recordRebuild: (outcome) => metrics.recordQuotaRebuild(outcome),
    });

    // ── 最新 DerivedState 快照（reputation／blacklist／作品紀錄的讀取來源）──
    // 先以各域皆空的狀態起手，避免啟動阻塞在 getDerivedState()；下方啟動時的背景刷新、帳本事件與
    // 檢查點採納會把它換成帳本的實值。這份快照供讀取信譽分數、黑名單與作品紀錄，起手值的這三項都是
    // 空的。
    let latestDerivedState: DerivedState = emptyDerivedState();
    let refreshInFlight = false;
    let refreshQueued = false;
    const refreshDerivedState = (): void => {
      refreshQueued = true;
      if (refreshInFlight) return;
      refreshInFlight = true;
      void (async () => {
        try {
          while (refreshQueued) {
            refreshQueued = false;
            latestDerivedState = await node.ledger.getDerivedState();
          }
        } catch {
          // 讀取失敗（例如收攤競態）保留最後一份良好快照，不覆寫成殘缺值。
        } finally {
          refreshInFlight = false;
        }
      })();
    };

    // ── repeat-infringer 同步橋：api 授權是同步介面，DMCA 判定是非同步，故維護一份同步可讀集 ──
    const repeatInfringers = new Set<string>();
    const isRepeatInfringer = (signer: string): boolean => repeatInfringers.has(signer);
    const refreshRepeatInfringers = async (
      dmca: DmcaWiring | undefined,
      denyList: DenyList,
    ): Promise<void> => {
      if (dmca === undefined) return;
      try {
        const notices = await dmca.noticeStore.list();
        const candidates = new Set<string>();
        for (const record of notices) {
          if (record.type !== 'notice') continue;
          for (const signer of uploadersOf(record)) candidates.add(signer);
        }
        const next = new Set<string>();
        // denyList.isRepeatInfringer 封裝了 3 振門檻——用它當權威判定，本處不另硬編門檻值。
        for (const signer of candidates)
          if (await denyList.isRepeatInfringer(signer)) next.add(signer);
        repeatInfringers.clear();
        for (const signer of next) repeatInfringers.add(signer);
      } catch (error) {
        console.warn('[pinning] repeat-infringer 集刷新失敗（保留上一份）', error);
      }
    };

    // ── 授權接線 ──
    const reputationOf = (signer: string): number | undefined =>
      latestDerivedState.reputation.scores.get(signer as PeerId);

    // ── 真 PinExecutor（只準備完整 DAG；實量 quota 複查後由 API server 執行 cluster.pin）──
    const pinExecutor = createPinExecutor({
      cluster,
      kubo,
      blocks,
      currentState: () => latestDerivedState,
    });

    // ── /stats（cluster／kubo 未就緒時各欄位優雅退 0，不 crash）──
    // 起算時刻在 checkpoint 追蹤啟動前記下。
    let startedAt = Date.now();
    let lastSyncTimestamp = 0;
    const stats = async (): Promise<StatsBody> => {
      let clusterPeers = 0;
      try {
        clusterPeers = await cluster.peers();
      } catch {
        // cluster 未就緒——維持 0。
      }
      let availableSpaceBytes = 0;
      try {
        availableSpaceBytes = (await kubo.stats()).availableBytes;
      } catch {
        // kubo 未就緒——維持 0。
      }
      const quotaSnapshot = quota.snapshot();
      return {
        node_id: selfPeerId,
        version: SERVICE_VERSION,
        uptime: Math.floor((Date.now() - startedAt) / 1000),
        total_pinned_count: quotaSnapshot.totalPins,
        total_size_bytes: quotaSnapshot.totalLogicalSizeBytes,
        available_space_bytes: availableSpaceBytes,
        ipfs_cluster_peers: clusterPeers,
        last_sync_timestamp: lastSyncTimestamp,
        accepting_pins: quotaSnapshot.acceptingPins,
        quota_used_bytes: quotaSnapshot.physicalSizeBytes,
        quota_limit_bytes: quotaSnapshot.globalMaxSizeBytes,
      };
    };

    // ── DMCA 下架期間的內容 CID 集合：建立一份交給 DMCA、reconcile 與 api；DMCA 啟用時在任何掃描、
    // reconcile 與 api 收件之前由案卷重建，讀不出案卷時啟動失敗（見 dmca-takedown-wiring.ts）──
    await startWithDmcaTakedowns({
      build: (takedowns) => {
        // ── DMCA（選配）——無 denyList 依賴，故可直接建立（不成環）──
        const dmca: DmcaWiring | undefined = config.dmca.enable
          ? setupDmca({
              noticeStorePath: config.dmca.noticeStore,
              smtpUrl: config.dmca.smtpUrl,
              agentEmail: config.dmca.agentEmail,
              adminToken: config.dmca.adminToken,
              adminOperatorId: config.dmca.adminOperatorId,
              trustCloudflareAccessIdentity: config.dmca.trustCloudflareAccessIdentity,
              adminDocsEnabled: config.dmca.adminDocsEnabled,
              deliveryRetryBaseMs: config.dmca.deliveryRetryBaseMs,
              deliveryRetryMaxMs: config.dmca.deliveryRetryMaxMs,
              businessDayHolidays: config.dmca.businessDayHolidays,
              metrics,
              cluster,
              kubo,
              quota,
              takedowns,
              currentState: () => latestDerivedState,
              providerId: selfPeerId,
              signProviderMessage: (message) => Promise.resolve(privateKey.sign(message)),
              registerShutdown,
            })
          : undefined;

        // ── 拒服務名單（CID 黑名單＋repeat-infringer）──
        const denyListDeps: DenyListDeps =
          dmca !== undefined
            ? {
                currentState: () => latestDerivedState,
                countNotRestoredTakedowns: (signer) => dmca.countNotRestoredTakedowns(signer),
              }
            : { currentState: () => latestDerivedState };
        return { dmca, denyList: new DenyList(denyListDeps) };
      },

      // 啟動預熱 repeat-infringer 集、巡檢、恢復重試排程與每日巡檢（見 dmca-sweep-wiring.ts）。
      startDmcaSweeps: ({ dmca, denyList }) =>
        startDmcaSweepSchedule({
          dmca,
          refreshRepeatInfringers: () => refreshRepeatInfringers(dmca, denyList),
          deliveryRetryIntervalMs: config.dmca.deliveryRetryBaseMs,
          dailySweepIntervalMs: DAILY_SWEEP_INTERVAL_MS,
          registerShutdown,
        }),

      startCheckpointFollowers: ({ dmca }, takedowns) => {
        startedAt = Date.now();

        // ── 訂閱：帳本事件刷新 DerivedState 快照；檢查點採納觸發 reconcile ──
        const unsubEvents = node.ledger.onEvent(refreshDerivedState);
        registerShutdown(() => {
          unsubEvents();
          return Promise.resolve();
        });

        // 節點在註冊時補交目前的最新檢查點，所以每次啟動都對最新一代 reconcile 一次。reconcile 沒有
        // 完成時（配額帳還重建不出來、帳本狀態暫時讀不出來、Cluster 或 Kubo 尚未就緒、內容塊暫時
        // 取不到，或任何一筆 pin、unpin 失敗）依退避間隔重試，直到完成或有更新的一代；它以 Cluster 的
        // 持久現況為準，對同一代重複執行不改變配額帳。配額帳還重建不出來的那幾次照常執行 unpin，
        // 新的 pin 由配額檢查擋下。
        // 帳本同步監督：建議重新啟動到較新一代時執行；必須重新同步時停機，不清除資料。
        startCheckpointFollowers({
          node,
          ctx: {
            cluster,
            kubo,
            blocks,
            quota,
            takedowns,
            ...(dmca === undefined ? {} : { beforeTakedownUnpin: dmca.recordWithdrawnPin }),
          },
          accounting: quotaAccounting,
          onState: (state) => {
            latestDerivedState = state;
          },
          onReconciled: () => {
            lastSyncTimestamp = Date.now();
          },
          onRebased: refreshDerivedState,
          exit: { ...processExit, shutdown: runShutdown },
          registerShutdown,
          output: serviceOutput,
        });

        // 啟動即拉一次實值 DerivedState（不阻塞：single-flight 背景刷新）。
        refreshDerivedState();
      },

      startApi: async ({ dmca, denyList }, takedowns) => {
        // ── 管理 API server ──
        const apiConfig = toApiConfig(config);
        const deps: ApiDeps = {
          config: apiConfig,
          quota,
          cluster,
          kubo,
          denyList,
          takedowns,
          authDeps: { reputationOf, isRepeatInfringer },
          stats,
          providerId: selfPeerId,
          pinExecutor,
          metrics,
          ...(dmca !== undefined
            ? {
                dmcaHandler: dmca.dmcaHandler,
                heldRequests: dmca.heldRequests,
                dmcaAdminDocsEnabled: config.dmca.adminDocsEnabled,
              }
            : {}),
        };
        const apiServer = createApiServer(deps);
        registerShutdown(() => apiServer.close());
        const port = await apiServer.ready;
        console.log(`[pinning] api 就緒（port=${port}）`);
      },
    });

    // ── 收攤訊號 ──
    let shuttingDown = false;
    const shutdownAndExit = (signal: string): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[pinning] 收到 ${signal}，開始逆序收攤`);
      void runShutdown().then(() => {
        console.log('[pinning] 收攤完成，程序結束');
        process.exit(0);
      });
    };
    process.on('SIGINT', () => shutdownAndExit('SIGINT'));
    process.on('SIGTERM', () => shutdownAndExit('SIGTERM'));
  } catch (error) {
    await runShutdown();
    throw error;
  }
}

main().catch((error: unknown) => exitOnStartFailure(error, processExit));
