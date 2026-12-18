/**
 * libp2p 節點組態 — 傳輸（WebRTC／WebRTC-Direct／WS／Circuit Relay）＋yamux＋noise
 * ＋identify（含 identify-push）＋自訂協議 Kademlia DHT＋GossipSub（含 rooms topic score 參數與
 * appSpecificScore 信譽掛點）。組態建構為純函式（工廠皆延遲建構、可測）；
 * `createNode` 於 runtime 呼叫。
 */
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { bootstrap } from '@libp2p/bootstrap';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { gossipsub, type GossipsubOpts } from '@libp2p/gossipsub';
import { createPeerScoreParams, createTopicScoreParams } from '@libp2p/gossipsub/score';
import { identify, identifyPush } from '@libp2p/identify';
import { kadDHT, type KadDHTInit } from '@libp2p/kad-dht';
import { ping } from '@libp2p/ping';
import { webSockets } from '@libp2p/websockets';
import { createLibp2p, type Libp2pOptions } from 'libp2p';
import { Network } from '@open4wd/system-constants';
import type { DeploymentStage } from '../deployment/deployment-stage';
import { denyDevelopmentDial } from './development-connection-gater';
import type { Libp2pPrivateKey } from './identity';
import type { TopicNamespace } from './topics';

/** 本網路專用 DHT 協議名（非本協議節點對發現無用） */
export const KAD_PROTOCOL = '/open4wd/kad/1.0.0';

/**
 * 每條連線同時外送的 ping 串流上限。DHT 的存活探測（ping 服務）與 libp2p 連線監看共用同一個 ping
 * 協定，上限沿用套件預設的 1 時兩者同時探測，後開的一條會被拒；連線監看把被拒視為探測失敗而中止
 * 整條連線。取 2 讓兩者各有一條，也等於對端預設接受的 ping 串流數，不會被對端拒絕。
 */
export const PING_MAX_OUTBOUND_STREAMS = 2;

/**
 * libp2p 連線監看單次 ping 的逾時（毫秒），設為逾時的最短值與最長值。連線監看每 10 秒對每條連線送一次
 * ping，逾時即中止整條連線。瀏覽器主執行緒卡頓期間收不到也回不了 ping：卡頓 S 秒時，對端在卡頓期間
 * 送出的 ping 最長等 S 秒加一次往返才得到回應，超過逾時就由對端中止連線。開賽前後實測卡頓 1.5 至 7.6
 * 秒，取約兩倍的 15 秒。
 *
 * 逾時由同一個節點的所有連線共用（libp2p AdaptiveTimeout）：套件預設的逾時是近期 ping 耗時平均的 1.2
 * 倍、介於最短 5 秒與最長 60 秒之間，一次逾時以耗時的 2 倍計入平均，一條失聯的連線會把其他連線下一次
 * ping 的逾時拉長，最長到 60 秒（只設最短值 15 秒時，node-config.ping.spec 的情境中超過 18 秒）。最短
 * 與最長都設為 15 秒時逾時固定：一條連線停止回應後，下一次 ping 在 10 秒內送出，送出後 15 秒逾時，
 * 共 25 秒內中止。卡頓短於監看間隔時，同一條連線同時最多一個監看 ping 等候回應，加上 DHT 的存活探測
 * 不超過 PING_MAX_OUTBOUND_STREAMS。
 */
export const CONNECTION_MONITOR_PING_TIMEOUT_MS = 15_000;

/** 將專案 DHT authority 明示映射到 libp2p adapter，避免依賴套件預設值漂移。 */
export function open4wdDhtOptions(): KadDHTInit {
  return {
    protocol: KAD_PROTOCOL,
    clientMode: false,
    querySelfInterval: Network.peerDiscovery.DHT_QUERY_SELF_INTERVAL_MS,
  };
}

/** 將專案 GossipSub mesh 與原生三層 score thresholds 映射到 adapter。 */
export function open4wdGossipsubOptions(): Pick<
  GossipsubOpts,
  'D' | 'heartbeatInterval' | 'scoreThresholds'
> {
  return {
    D: Network.peerDiscovery.GOSSIPSUB_MESH_DEGREE,
    heartbeatInterval: Network.peerDiscovery.GOSSIPSUB_HEARTBEAT_INTERVAL_MS,
    scoreThresholds: {
      gossipThreshold: Network.peerDiscovery.GOSSIPSUB_SCORE_GOSSIP_THRESHOLD,
      publishThreshold: Network.peerDiscovery.GOSSIPSUB_SCORE_PUBLISH_THRESHOLD,
      graylistThreshold: Network.peerDiscovery.GOSSIPSUB_SCORE_GRAYLIST_THRESHOLD,
    },
  };
}

/** 建立 Open4WD libp2p node 所需的身分、bootstrap 與 chain topic 設定。 */
export interface NodeConfigInput {
  privateKey: Libp2pPrivateKey;
  bootstrapList: readonly string[];
  /** 已配置 ledger 時提供；動態 genesis 在 open 前尚無 chain topic score。 */
  topics?: TopicNamespace;
  /** 信譽／黑名單加權（AppPeerScore.appSpecificScore 綁定；缺＝恆 0） */
  appSpecificScore?: (peerId: string) => number;
  /**
   * 建置時部署值的發行階段。只有 development 會覆寫撥號閘，放行本機迴路（127.0.0.1、::1）的不加密
   * WebSocket，供連本機開發服務；其他階段或省略時沿用 libp2p 預設閘。
   */
  deploymentStage?: DeploymentStage;
}

/** 可延遲注入 buildNodeOptions 的單一 libp2p transport factory。 */
export type TransportFactory = NonNullable<Libp2pOptions['transports']>[number];

/** 本節點服務面（型別以工廠回推——kad-dht 對兄弟服務 ping 的需求由此證明） */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- ServiceMap 約束需要型別字面量的隱式 index signature、interface 不具備
export type Open4wdServices = {
  identify: ReturnType<ReturnType<typeof identify>>;
  identifyPush: ReturnType<ReturnType<typeof identifyPush>>;
  ping: ReturnType<ReturnType<typeof ping>>;
  dht: ReturnType<ReturnType<typeof kadDHT>>;
  pubsub: ReturnType<ReturnType<typeof gossipsub>>;
};

/** 純函式組裝正式的 transport、加密、DHT、pubsub 與 scoring 選項。 */
export function buildNodeOptions(
  input: NodeConfigInput & { transports: TransportFactory[] },
): Libp2pOptions<Open4wdServices> {
  return {
    privateKey: input.privateKey,
    // Generic /p2p-circuit listener會自動搜尋並向任何 HOP peer reservation；
    // relay 必須等直接連線需求出現後，才由 app-shell 對明示 multiaddr 建立 explicit listener。
    addresses: { listen: ['/webrtc'] },
    transports: input.transports,
    // 簽署工具與瀏覽器共用這份設定；卡頓的一端回不了 ping 時，由沒有卡頓的對端判定逾時。
    connectionMonitor: {
      pingTimeout: {
        minTimeout: CONNECTION_MONITOR_PING_TIMEOUT_MS,
        maxTimeout: CONNECTION_MONITOR_PING_TIMEOUT_MS,
      },
    },
    streamMuxers: [yamux()],
    connectionEncrypters: [noise()],
    services: {
      identify: identify(),
      // 協定可能在連線之後才登記（開帳本時才登記 bitswap）。identify 只在連線建立時執行；沒有推送時，
      // 既有連線的對端要到重新連線才得知，期間不會向本節點要內容塊。推送只送給同樣支援推送協定的對端。
      identifyPush: identifyPush(),
      // kad-dht 硬性依賴的兄弟服務（peer 存活探測）；外送上限見 PING_MAX_OUTBOUND_STREAMS。
      ping: ping({ maxOutboundStreams: PING_MAX_OUTBOUND_STREAMS }),
      dht: kadDHT(open4wdDhtOptions()),
      pubsub: gossipsub({
        ...open4wdGossipsubOptions(),
        emitSelf: false,
        allowPublishToZeroTopicPeers: false,
        scoreParams: createPeerScoreParams({
          topics:
            input.topics === undefined
              ? {}
              : {
                  [input.topics.rooms]: createTopicScoreParams({
                    topicWeight: 0.5,
                    timeInMeshWeight: 1,
                    timeInMeshQuantum: 1000,
                    timeInMeshCap: 3600,
                    firstMessageDeliveriesWeight: 1,
                    firstMessageDeliveriesDecay: 0.5,
                    firstMessageDeliveriesCap: 100,
                  }),
                },
          appSpecificWeight: 1,
          appSpecificScore: input.appSpecificScore ?? (() => 0),
          // 同 IP 大量 peer 是 Sybil 訊號；gossipsub 也硬性要求此權重 <= 0。
          IPColocationFactorWeight: -5,
          behaviourPenaltyWeight: -10,
          behaviourPenaltyDecay: 0.5,
        }),
      }),
    },
    // 玩家選定的 bootstrap 集合為空＝不掛發現器（bootstrap() 拒空清單）
    ...(input.bootstrapList.length > 0
      ? { peerDiscovery: [bootstrap({ list: [...input.bootstrapList] })] }
      : {}),
    ...(input.deploymentStage === 'development'
      ? { connectionGater: { denyDialMultiaddr: denyDevelopmentDial } }
      : {}),
  };
}

/**
 * 建立並啟動 libp2p 節點（runtime 專用；測試面止於 buildNodeOptions）。
 * `@libp2p/webrtc` 動態載入——其 Node 端入口於模組載入即 require `node-datachannel`
 * 原生模組（供應鏈立場已拒建）；瀏覽器動態載入走 browser 條件、測試 bundle 不執行此路徑。
 */
export async function createNode(
  input: NodeConfigInput,
): ReturnType<typeof createLibp2p<Open4wdServices>> {
  const { webRTC, webRTCDirect } = await import('@libp2p/webrtc');
  return createLibp2p(
    buildNodeOptions({
      ...input,
      transports: [webRTC(), webRTCDirect(), webSockets(), circuitRelayTransport()],
    }),
  );
}
