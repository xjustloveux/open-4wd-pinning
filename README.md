# open-4wd-pinning

[![CI](https://github.com/xjustloveux/open-4wd-pinning/actions/workflows/cicd.yml/badge.svg?branch=master)](https://github.com/xjustloveux/open-4wd-pinning/actions/workflows/cicd.yml)

Open4WD 的 pinning 節點公版 Template。節點可依營運者政策保存帳本、檢查點、cold match
partitions 與 UGC，並可選擇提供 bootstrap、受控 UGC pin/unpin、DMCA 與透明度能力。

> 本專案仍在開發中；Open4WD 主遊戲尚未正式公開。本 repo 先提供可審查、可自行部署的
> 服務模板，不代表官方營運中的節點。

公版 repo 本體不部署、不持有 secrets，也不指定或預選任何 pinning endpoint。營運者 fork
必須自行決定容量、公開能力、法遵責任與可用性政策。

## 快速開始

前置需求：Node.js 24、pnpm 11、Docker Compose 與 OpenSSL。

```sh
git clone <本 repo 或你的 fork>
cd open-4wd-pinning
pnpm install --frozen-lockfile
cp config/config.example.yaml config/config.yaml
openssl rand -hex 32
```

編輯 `config/config.yaml`，至少填入一般創世 receipt 的 `ledger_db_address`、`genesis_timestamp`、
`governance_signers`、`ledger_network_label` 與 `ledger_chain_generation`，並讓 `bootstrap`
指向已在線的治理簽署工具或其他已同步的節點（鏈重生後的帳本、世代大於 1 時要填的設定不同，見
「帳本信任根與上線順序」的對應表）；將 OpenSSL 輸出安全地設為 `CLUSTER_SECRET`，再啟動：

```sh
docker compose -f deploy/docker/docker-compose.yml up -d
pnpm exec tsx scripts/smoke.ts http://127.0.0.1:8000
```

本機 smoke 驗 `GET /stats` 與非空 `node_id`。正式部署另跑嚴格閘：

```sh
pnpm exec tsx scripts/smoke.ts --strict https://pin.example.org
```

嚴格模式另要求 `ipfs_cluster_peers >= 1` 與 `available_space_bytes > 0`。

## 操作與部署權威

根 README 只保留最短成功路徑；完整設定值、genesis／rebirth、DMCA、備份、Kubernetes
workflow 與營運責任，以
[open-4wd-specs 部署資訊](https://github.com/xjustloveux/open-4wd-specs/blob/master/%E9%83%A8%E7%BD%B2%E8%B3%87%E8%A8%8A/open-4wd-pinning.md)
為規格權威。repo 內就地手冊與範本：

- [容量量測與 sizing](deploy/sizing/README.md)
- [私有監控 overlay](deploy/monitoring/README.md)
- [Docker Compose](deploy/docker/docker-compose.yml)
- [Kubernetes manifests](deploy/k8s/)
- [設定樣本](config/config.example.yaml)
- [DMCA OpenAPI 產生器](dmca/openapi.ts)；runtime 契約由 `GET /api/dmca/openapi.json` 提供

公版 Kubo 預設只使用明示 Peering，不加入 public DHT。若營運者改開 public routing，
generic block 供應會旁路 root-scoped UGC policy；必須重新量測容量並揭露隱私、法遵與
內容供應邊界。所有環境變數與預設值以 Specs 上述權威為準，不在根 README 複製第二份表。

## 帳本信任根與上線順序

帳本位址由信任根算出：`GOVERNANCE_SIGNERS`（治理簽署者）、`LEDGER_NETWORK_LABEL`（網路標籤）、
`LEDGER_CHAIN_GENERATION`（世代；創世為 1），世代大於 1 時另加
`LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT`（來源檢查點證明的 commitment）。前三項與
`LEDGER_DB_ADDRESS` 不論世代都是必填，`LEDGER_DB_ADDRESS` 必須就是由信任根算出的位址。這些環境變數
設成空字串或全為空白時視為未設定，由 `config.yaml` 的對應鍵決定。

世代決定另外三個設定的必填與禁填：

| `LEDGER_CHAIN_GENERATION` | `GENESIS_TIMESTAMP` | `LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH` | `LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT` |
| ------------------------- | ------------------- | --------------------------------------- | -------------------------------------------- |
| 1                         | 必填                | 不得設定                                | 不得設定                                     |
| 大於 1                    | 不得設定            | 必填                                    | 必填                                         |

三個設定各自以環境變數或 `config.yaml` 的對應鍵（`genesis_timestamp`、
`ledger_initial_checkpoint_bundle_path`、`ledger_initial_checkpoint_proof_commitment`）任一有值即算
已設定；環境變數為空字串或全為空白、yaml 鍵不存在或為 null、空字串時算未設定。兩處都有值時取
環境變數。

鏈重生（世代大於 1）：`pnpm ledger:genesis` 以來源檢查點證明建立鏈重生後的帳本，服務以同一份
證明的起始狀態為起算點經簽章鏈啟動；起始狀態是切點狀態，證明記載名單變更時為套用變更之後的狀態。`LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH` 指向
`pnpm ledger:rebirth-proof` 產出的 bundle 檔（相對路徑以服務行程的工作目錄為基準，檔案不含秘密），
`LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT` 逐字填 rebirth receipt 的
`initialCheckpointProof.commitment`（64 個小寫十六進位字元；寫在 yaml 時加引號）。服務每次啟動都讀
這個檔案：離線驗完整份內容，核對它的 commitment、目標簽署者、目標世代與網路標籤，再把區塊寫入資料
目錄的內容儲存並供應給連線的節點，所以 bundle 檔要以唯讀掛載之類的方式一直留在服務讀得到的位置。
服務設定的 `GENESIS_TIMESTAMP` 是一般創世的時間；鏈重生的 receipt 也有 `genesisTimestamp`
一欄，它記的是 ceremony 的時間，不適用於服務設定。

下列設定錯誤都在建立資料目錄、開始監聽任何埠之前被發現，服務以結束碼 3 結束，輸出一行點名變數的
訊息：

- 上述四個必填項缺任何一項或格式不合，或 `LEDGER_DB_ADDRESS` 不是由信任根算出的位址。
- 世代與 `GENESIS_TIMESTAMP`、`LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH`、
  `LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT` 的對應不符（該世代必填的沒有值，或該世代不得設定的
  有值），或 commitment 不是 64 個小寫十六進位字元。
- `LEDGER_CHAIN_GENERATION` 大於 1 時的 bundle 錯誤，訊息各帶固定代碼：bundle 檔讀不到或驗不過
  （`ledger-initial-checkpoint-bundle-invalid`，括號內另有原因代碼）、bundle 的 commitment 與設定的
  不同（`ledger-initial-checkpoint-commitment-mismatch`）、bundle 的目標簽署者與 `GOVERNANCE_SIGNERS`
  去除重複並排序後不是逐項相同（`ledger-initial-checkpoint-signers-mismatch`）、bundle 的目標世代或
  來源網路標籤與設定的不同（`ledger-initial-checkpoint-target-mismatch`）。位址與信任根不符時先回報
  位址不符。這幾項判定不檢視資料目錄，資料目錄已有內容時逐檔維持原狀。
- `PORT` 或 `METRICS_PORT` 不是由數字組成、0 到 65535 的值（0 表示由系統配發一個空埠，實際的埠見
  啟動記錄的 `api 就緒`、`private metrics 就緒` 一行）。
- `LISTEN_WS` 有任何一項不是下列寫法之一：`/ip4` 或 `/ip6` 位址接 `/tcp/<埠>/ws`（服務本身監聽明文
  WebSocket，TLS 由 ingress 或反向代理終止）；單獨的 `/p2p-circuit`；或一個中繼的直接位址之後接
  `/p2p-circuit`。
- `BOOTSTRAP` 有任何一項不是直接位址，也不是一個中繼的直接位址之後接 `/p2p-circuit/p2p/<PeerId>`。
  直接位址依序為主機（`/ip4`、`/ip6`、`/dns`、`/dns4` 或 `/dns6`）、可省略的 `/tcp/<埠>`、`/ws`、`/wss`
  或 `/tls/ws`（`/tls` 之後可帶 `/sni/<名稱>`）、`/p2p/<PeerId>`，例如
  `/dns4/<域名>/tcp/443/wss/p2p/<PeerId>`；每個 PeerId 都必須可以解析。Kubernetes deploy workflow 對
  `BOOTSTRAP` 只核對字元，位址結構與 PeerId 以服務啟動時的這項驗證為準。
- `BOOTSTRAP_PEER_PRIVKEY` 有設定而不是 Ed25519 私鑰的 protobuf base64（與 kubo `Identity.PrivKey`
  相同的格式）；訊息不含變數的內容。
- `DATA_DIR` 或 `DMCA_NOTICE_STORE`（案卷儲存，未設定時為資料目錄下的 `dmca-notices`）指向的路徑或
  它的上層已存在而且不是目錄。
- `CLUSTER_API_URL` 或 `KUBO_API_URL` 不是 http 或 https 網址，或網址帶有帳號、密碼（服務不使用
  網址裡的認證資訊）、query 或 fragment（服務在網址之後接上 API 路徑）；訊息不含變數的內容。

印出位址的指令只讀同名的環境變數或參數（`--governance-signers`、`--network-label`、
`--chain-generation`，世代大於 1 時另加 `--rebirth-commitment` 或
`LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT`），不讀 `config.yaml`。它不檢查簽署者名單是否完整，名單
是空的也照樣印出位址；服務則拒絕空的名單。

```sh
GOVERNANCE_SIGNERS=<PeerId,...> LEDGER_NETWORK_LABEL=<label> LEDGER_CHAIN_GENERATION=1 \
  pnpm --silent ledger:address
```

新網路的上線順序：

1. **建立帳本**：`pnpm ledger:genesis` 是一次性 ceremony，不由一般 service 自動建立。它以
   信任根建立帳本、核對產出的位址等於算出的位址，並輸出 public receipt（含 `ledgerAddress`、
   `governanceSigners`、`networkLabel`、`chainGeneration`、`genesisMode`、`genesisTimestamp`）。
   指令檢查世代：一般創世必須是 1，鏈重生必須是來源檢查點證明的目標世代（來源鏈的世代加 1）。鏈重生的
   簽署者為新鏈的目標簽署者，網路標籤沿用來源鏈，指令核對兩者與來源檢查點證明一致。執行前先依 Specs §3.4 準備專用資料目錄、穩定 identity、治理 signer set、release commit 與外部
   receipt 路徑。帳本 manifest 由信任根在各節點本機算出，ceremony 用的節點在輸出 receipt 後即可
   關閉。
2. **治理簽署工具以創世起步**：把一般創世 receipt 的值填進部署設定，啟動治理簽署工具並讓它以
   創世為起點；它之後定稿檢查點。
3. **pinning 服務以簽章鏈啟動**：服務設定填一般創世 receipt（`genesisMode` 為 `ordinary`、世代 1）
   的值。`BOOTSTRAP`（`config.yaml` 的 `bootstrap`）指向已在線的治理簽署工具或其他已同步的節點，
   每個 multiaddr 以 `/p2p/<PeerId>` 結尾。Kubernetes 的 deploy workflow
   把它列為必填的 repository variable；Docker Compose 把 shell 或 `.env` 裡的同名變數傳進 app
   容器。資料目錄沒有檢查點也沒有起點紀錄時，服務在開帳本前向已連線的節點查詢：來源有檢查點時
   驗證簽章鏈後由最新檢查點啟動，再補齊其後的條目；回答的來源都還沒有檢查點時以創世為起點開
   帳本。找不到任何來源時服務不開帳本並以結束碼 1 結束，不改以創世開帳本；待來源在線後重新啟動
   即可。啟動後服務也回答其他節點的檢查點同步查詢。同步監看每 5 分鐘與對等節點比對一次最新
   檢查點，服務每 60 秒讀一次監看的狀態；發現落後 10 分鐘後仍未追上時，服務以本機最新一代為起點
   重新啟動到較新的一代，兩次之間至少相隔 30 分鐘。pinning 服務只採納與 pin，不提案、不投票。

鏈重生後新鏈的上線順序與上面三步相同，差別在各步使用的值：

1. **建立帳本**：帶 `GENESIS_INITIAL_CHECKPOINT_BUNDLE_PATH` 執行 `pnpm ledger:genesis`，保存
   rebirth receipt（`genesisMode` 為 `rebirth`，另有 `initialCheckpointProof`）。
2. **治理簽署工具以證明的起始狀態起步**：部署設定填 rebirth receipt 的值與同一份 bundle。
3. **pinning 服務以簽章鏈啟動**：先以 `pnpm ledger:rebirth-proof -- --verify <bundle.json>` 驗一次
   bundle，印出的 commitment 要等於 rebirth receipt 的 `initialCheckpointProof.commitment`。服務設定
   填 rebirth receipt 的 `ledgerAddress`、`governanceSigners`、`networkLabel`、`chainGeneration`，
   `LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT` 填 receipt 的 proof commitment，
   `LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH` 填 bundle 檔的路徑，不設定 `GENESIS_TIMESTAMP`；資料目錄
   使用不含其他帳本條目的目錄。起點的決定與世代 1 相同：來源有檢查點時由新鏈的最新檢查點啟動；
   回答的來源都還沒有檢查點時以證明的起始狀態開帳本（啟動記錄的 `start=` 為 `genesis`）；找不到
   任何來源時不開帳本並以結束碼 1 結束。bundle 的區塊不因屬於證明而被 pin 到 Cluster；自動 pin 的
   對象仍是本機最新檢查點的那幾塊。`pnpm ledger:resync` 套用同一套設定規則，不讀 bundle 檔。

世代大於 1 時的部署範本：

- **bundle 檔在主容器啟動之前下載並核對**：一次性的下載依網址、SHA-256 與大小取回 bundle 檔，不符或
  取不到時失敗，app 不啟動；服務啟動時再以 commitment 驗整份內容。Kubernetes 由 initContainer 下載到
  `emptyDir`，三項由 deploy workflow 填入；Docker Compose 的範例是
  [`deploy/docker/compose.initial-checkpoint-bundle.example.yml`](deploy/docker/compose.initial-checkpoint-bundle.example.yml)，
  三項由營運者填入。以自備的 volume 提供 bundle 檔的 Kubernetes 範例是
  [`deploy/k8s/overlays/initial-checkpoint-bundle-example`](deploy/k8s/overlays/initial-checkpoint-bundle-example/bundle.patch.yaml)，
  檔案要讓容器帳號（uid 10001）讀得到。
- **資料目錄依帳本分開**：Kubernetes 範本的 `DATA_DIR` 是 `/app/data/chains/<chainId>`（`<chainId>` 是
  帳本位址的最後一段），世代 1 也一樣；鏈重生後的帳本由自己的子目錄啟動，來源帳本的子目錄留在同一個
  volume。Docker Compose 的 bundle 範例也這樣分。DMCA 案卷不屬於任何一條帳本，範本以
  `DMCA_NOTICE_STORE` 放在共用的 `/app/data/dmca-notices`；`pnpm dmca:export` 讀同名的環境變數。
- **deploy workflow 的 repository variables 依世代設定**：`LEDGER_CHAIN_GENERATION` 為 1 時設定
  `GENESIS_TIMESTAMP`，不設定 commitment；大於 1 時設定 `LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT`，
  不設定 `GENESIS_TIMESTAMP`。對應不符，或 commitment 不是 64 個小寫十六進位字元時，流程在套用到叢集
  之前中止。
- **記憶體**：服務啟動時把 bundle 檔整份讀入並驗證，app 要留 bundle 檔大小數倍的記憶體餘裕；量測
  數字與做法見 [`deploy/sizing/README.md`](deploy/sizing/README.md)。

本機最新檢查點每變動一次（遠端定稿公告的採納，或以簽章鏈啟動、重新啟動到較新一代取得的最新
一代；一次跨過多代時只對最新一代），服務把該代的檢查點本體、derived state 與 signer set（以及
cold partitions）pin 到 Cluster；每次啟動也對本機最新的一代做一次。這一步沒有完成時（Cluster 或
Kubo 尚未就緒、內容塊暫時取不到、帳本狀態暫時讀不出來、配額帳還重建不出來，或任何一筆 pin、
unpin 失敗）服務會重試：間隔由 2 秒起每次加倍、上限 60 秒，直到完成或有更新的一代；沒有次數
上限，原因持續存在時（例如配額已滿）每 60 秒重試一次並留下記錄。

配額帳是服務啟動時由 Cluster 的 pin 列表與 Kubo 的完整 DAG 量測重建的；Cluster 或 Kubo 在服務
啟動時尚未就緒而重建不出來時，服務照常啟動，但新的 pin 一律不收（管理 API 的 pin 請求被拒，
`/stats` 的 `accepting_pins` 為 `false`）；unpin 不經配額檢查，照常送往 Cluster。配額帳還沒有恢復
的期間，服務在兩個時機再重建：一是與檢查點無關的恢復動作，間隔由 2 秒起每次加倍、上限 60 秒，
成功即停；二是上述這一步的每一次嘗試開始前。任一次重建成功後配額帳恢復，管理 API 的 pin 也隨之
恢復，不需要檢查點也不需要重新啟動服務。重建每次都以當時量得的結果取代整本配額帳，不會重複
計入。配額帳還重建不出來的那幾次嘗試照常執行：黑名單、retired 與過期冷分區的 unpin 照常進行，
新的 pin 在搬運內容之前被配額檢查逐筆擋下並記為警告，該次算沒有完成。

記錄：每一次完成輸出一行；每一次沒有完成輸出一行摘要，帶該代檢查點的 CID、第幾次、警告筆數，
以及下一次重試的間隔（已有更新的一代時註明改處理新的一代）。沒有完成的原因（配額帳尚未重建、
各筆 pin、unpin 的警告或執行失敗的錯誤）只在與同一代上一次不同時輸出，原因不變時每次重試只有
那一行摘要；執行失敗的原始錯誤（含堆疊）只在錯誤的類別或丟出的位置與上一次不同時附上。恢復動作
的記錄相同：每一次沒有完成輸出一行摘要，帶第幾次與下一次的間隔，原因只在與上一次不同時輸出。
每完成一次配額帳重建輸出一行，帶載入的 pin 筆數。Cluster 與 Kubo 的非 2xx 回應本體只留開頭 300
字元進記錄。

配額帳持續重建不出來時的處理。只要有一筆 pin 量不出來，整次重建就不採用，新的 pin 持續不收，直到
原因排除：

1. **確認現象**：`/stats` 的 `accepting_pins` 為 `false`。啟用 metrics 時，gauge
   `open4wd_pinning_quota_accounting_available` 是最近一次結束的重建是否完成（完成為 1，沒有完成為
   0），counter `open4wd_pinning_quota_rebuilds_total{outcome=...}` 依結果累加。公版告警
   `Open4wdPinningQuotaAccountingUnavailable` 在 gauge 為 0、10 分鐘內至少 3 次 scrape，並持續 10
   分鐘時觸發（[`deploy/monitoring/alerts.yml`](deploy/monitoring/alerts.yml)）；它只看最近一次的結果，
   與重建多久跑一次無關。metrics listener 在服務啟動時的第一次重建開始之前就開始監聽，第一次重建
   結束之前 gauge 為 0，這段期間的樣本同樣計入這條告警的條件。Kubo 讀不到時 `/metrics` 回 503；
   這段期間這條告警沒有樣本，以 Prometheus 的 scrape 狀態（`up`）另行監看。
2. **由 `outcome` 或記錄中的錯誤訊息判斷原因**（錯誤訊息出現在啟動時警告所附的錯誤、恢復動作的
   「配額帳重建失敗：」一行，或 reconcile 沒有完成時輸出的原因）：
   - `cluster_list`：Cluster 的 pin 列表列不出來；檢查 Cluster 是否就緒。
   - `dag_unreadable`：`pinned DAG could not be read from Kubo: <根 CID>`，Kubo 暫時讀不到；原錯誤在
     錯誤物件的 `cause`，記錄何時附上錯誤物件見上一段。檢查 Kubo 是否就緒。
   - `dag_absent`：`pinned DAG is incomplete in Kubo: <根 CID> (block not found: <區塊 CID>)`，這筆
     pin 的 DAG 有塊不在本機 Kubo。
   - `dag_invalid`：`pinned DAG content is invalid in Kubo: <根 CID> (<原因>: <區塊 CID>)`，本機讀到的
     內容不合格。原因是 `hash-mismatch` 有兩種情形：區塊的 CID 不是 CIDv1 或雜湊不是 sha2-256（服務
     只以 CIDv1／sha2-256 核對區塊內容），或本機存的區塊與它的 CID 不符。原因是 `non-canonical` 時，
     點名的區塊與 CID 相符，但形狀不合格，例如內容不是標準的 UnixFS 形狀。
   - `quota_rejected`：配額帳拒絕這次量得的結果（區塊量測不合格，或同一個區塊量得兩種大小），錯誤
     訊息以 `invalid quota block measurement` 或 `conflicting quota block size` 開頭並帶區塊 CID。下一次
     重建照常進行；持續出現時依第 3 步 `hash-mismatch` 的方式檢查該區塊。
   - `superseded`：這一次被另一次重建取代，下一次重建照常進行，不需處理。
3. **處理點名的那一筆 pin**（下列 Kubo／IPFS Cluster 指令的選項與行為以各自的官方文件為準；Docker
   Compose 的 Kubo 指令以 `docker compose exec kubo` 開頭，Cluster 指令以
   `docker compose exec cluster ipfs-cluster-ctl --host /ip4/127.0.0.1/tcp/9094` 開頭）：
   - 先看 Cluster 怎麼記錄這筆 pin：`ipfs-cluster-ctl status <根 CID>`；狀態為錯誤時可依 IPFS Cluster
     文件以 `ipfs-cluster-ctl recover <根 CID>` 要求重新 pin。
   - `dag_absent`：還有其他節點保有完整內容時，讓 Kubo 取回整個 DAG，例如 `ipfs refs -r <根 CID>`，
     並依 Kubo 文件加上 `--timeout` 全域選項限制等待時間。公版 Kubo 的 `Routing.Type` 預設為 `none`，
     這時只能從已連線的節點（例如設定的 Peering）取回。
   - `dag_invalid`、原因是 `hash-mismatch`：CID 不是 CIDv1 或雜湊不是 sha2-256 時，本機區塊本身沒有
     問題，下面的 repo 檢查不會找到錯誤，這筆內容依本服務的規則量不出來，處理方式同最後一項（移除
     這筆 pin）。CID 是 CIDv1／sha2-256 時，依 Kubo 文件以 `ipfs repo verify` 檢查 repo（這個指令只
     檢查、不刪除資料）；確認是該區塊損壞時，只處理這一塊：依 Kubo 文件以 `ipfs block rm <區塊 CID>`
     刪除後重新取回（`recover` 或 `refs -r`）。
   - 內容取不回、或原因是 `hash-mismatch` 以外的內容不合格：由 Cluster 移除這一筆 pin，例如
     `ipfs-cluster-ctl pin rm <根 CID>`。多個 peer 的叢集會從整個叢集移除這筆 pin，移除後本節點也不
     提供這份內容。這筆 pin 若屬於本機最新一代檢查點（檢查點本體、derived state、signer set 或冷分區），
     下一次 reconcile 會再嘗試 pin 它。
4. **確認恢復**：服務自行重建（間隔上限 60 秒），不需要重新啟動。下一次重建成功時記錄輸出載入的
   筆數一行，gauge 變成 1，全域配額未滿時 `accepting_pins` 回到 `true`；告警在 gauge 變成 1 之後依
   `keep_firing_for` 再持續 5 分鐘後解除。一次重建只點名第一筆量不出來的 pin；若接著點名另一筆，對
   那一筆重複第 3 步。

### 部署流程自動跟隨鏈重生

deploy workflow 在渲染範本之前執行 `scripts/rebirth-follow.ts`：由 repository variables 記載的帳本出發，
依主專案 Release 上的鏈重生公告逐代走到最新的帳本，把那一條帳本的設定與 bundle 的網址、SHA-256、大小
填進範本。沒有這條帳本的公告時照 repository variables 部署；起點的世代大於 1 時，另由記載同一
commitment 的公告取得 bundle。repository variables 是每次部署的信任起點，流程不寫回；走過的各代與
部署的帳本列在工作摘要。

公告檔是 Release 的 `rebirth-announcement.json`，bundle 檔是同一個 Release 的
`initial-checkpoint-bundle.json`。來源是 `xjustloveux/open-4wd` 的全部 Release，以及規格專案
`xjustloveux/open-4wd-specs` 標籤為 `rebirth-<主專案標籤>` 的鏡像。跟隨開啟時，每次部署都讀取這兩個
repository 的 Release 清單，世代 1 也一樣；任一份清單取不到時流程停止。同一條來源帳本、commitment 相同的
公告視為同一次重生：依主專案、鏡像的次序試，採用第一份通過的，試過而不通過的各份與代碼列入摘要。
每一代依序核對：

1. 公告的來源帳本位址、創世簽署者、網路標籤、世代與 commitment 等於目前的帳本。
2. 公告有主專案發布 workflow 簽出的建置來源證明（`gh attestation verify`）。
3. bundle 的 SHA-256 與大小等於公告記載的值。
4. bundle 有主專案發布 workflow 簽出的建置來源證明。
5. bundle 的內容離線全驗通過，公告除典禮時間以外的每一項（包含給 pinning 的設定值）等於由證明重算的值。
6. 公告的簽章收齊：全部目標簽署者；目標名單不是由發布決定時，另需剩餘的來源簽署者達法定數。
7. 目標名單由發布決定時，commitment 列在 `REBIRTH_CONFIRMED_COMMITMENTS`。

三個選填的 repository variable：

- `REBIRTH_FOLLOW`：`on` 或 `off`，未設定時等於 `on`，其他值是設定錯誤。`off` 時這次部署不讀取 Release，
  照 repository variables 記載的帳本部署，工作摘要寫明「本次部署未跟隨鏈重生公告」，下面兩個變數不使用。
  世代大於 1 時由營運者自備 bundle 檔：在 `deploy/k8s/kustomization.yaml` 的 `patches` 加入
  [`overlays/initial-checkpoint-bundle-example/bundle.patch.yaml`](deploy/k8s/overlays/initial-checkpoint-bundle-example/bundle.patch.yaml)；
  沒有加入時流程在套用到叢集之前中止。服務啟動時照常以 commitment 全驗這個檔案。
- `REBIRTH_RELEASE_TAG`：只跟到這個主專案標籤的公告所到的帳本。同一條來源帳本有兩份以上 commitment
  不同的公告時流程停止，由營運者以它指定要跟的那一支，其餘列入摘要。
- `REBIRTH_CONFIRMED_COMMITMENTS`：逗號分隔的 commitment。目標名單由發布決定（`release-decided`）的
  重生，營運者審閱公告並把它的 commitment 列在這裡之後流程才跟過去；指定標籤不算確認。

任何一步不符時步驟以非零結束，後面的渲染與套用都不執行，摘要列出停在哪一代與代碼：

| 代碼                                           | 情況                                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `follow-settings-invalid`                      | repository variables 記載的起點不合格，或 `REBIRTH_FOLLOW` 不是 `on` 或 `off`                                       |
| `follow-release-unavailable`                   | Release 清單或資產取不到                                                                                            |
| `follow-announcement-invalid`                  | 某個 Release 的公告檔不是合格的公告                                                                                 |
| `follow-conflicting-announcements`             | 同一條來源帳本，或指定的標籤，有兩份以上 commitment 不同的公告                                                      |
| `follow-tag-not-on-path`                       | 沒有指定標籤的公告，或它不在由起點出發的路徑上                                                                      |
| `follow-source-mismatch`                       | 公告的來源欄位與目前的帳本不同                                                                                      |
| `follow-attestation-invalid`                   | 公告或 bundle 沒有主專案發布 workflow 的建置來源證明                                                                |
| `follow-asset-digest-mismatch`                 | bundle 的 SHA-256 或大小與公告不同                                                                                  |
| `follow-proof-invalid`                         | bundle 驗不過，或公告與證明的內容不同；括號內為原因                                                                 |
| `follow-settings-mismatch`                     | 公告的設定值與由證明重算的值不同                                                                                    |
| `follow-announcement-signature-insufficient`   | 公告有無效的簽章，或份數不足；括號內為原因                                                                          |
| `follow-release-decided-requires-confirmation` | 目標名單由發布決定，而 commitment 沒有列在 `REBIRTH_CONFIRMED_COMMITMENTS`                                          |
| `follow-bundle-not-found`                      | 起點的世代大於 1，而沒有 Release 提供它的 bundle；自己發布重生的網路把 `REBIRTH_FOLLOW` 設為 `off` 並自備 bundle 檔 |

### 結束碼

| 結束碼 | 情況                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1      | 一般失敗：以簽章鏈啟動找不到來源、以來源檢查點證明為起算點失敗（`ledger-initial-checkpoint-proof-unavailable`：開帳本時內容儲存交不出證明引用的某一塊，可重試；`ledger-initial-checkpoint-proof-rejected`：區塊都取得而證明驗不過，重新啟動結果相同）、資料目錄被另一個行程占用（`ledger-data-dir-in-use`）、無法判定資料目錄屬於哪一條帳本（`ledger-data-undetermined`），或其他啟動與執行失敗                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 3      | 設定錯誤：缺必填設定或設定不合法（含世代與 `GENESIS_TIMESTAMP`、來源檢查點證明兩項設定的對應不符）、信任根不合格式而算不出位址（`ledger-address-uncomputable`）、帳本位址不是由信任根算出的位址（`ledger-trust-root-mismatch`）、來源檢查點證明的 bundle 讀不到或驗不過（`ledger-initial-checkpoint-bundle-invalid`）、bundle 的 commitment 與設定的不同（`ledger-initial-checkpoint-commitment-mismatch`）、bundle 的目標簽署者與 `GOVERNANCE_SIGNERS` 不同（`ledger-initial-checkpoint-signers-mismatch`）、bundle 的目標世代或來源網路標籤與設定的不同（`ledger-initial-checkpoint-target-mismatch`）、來源檢查點證明的 commitment 與信任根記載的不同（`ledger-initial-checkpoint-trust-root-commitment-mismatch`）、來源檢查點證明的來源帳本就是這條帳本（`ledger-initial-checkpoint-source-same-ledger`）、帳本節點拿到的世代與來源檢查點證明不對應（`ledger-chain-generation-proof-mismatch`；設定經設定載入核對後一定對應）、資料目錄留有另一條帳本的條目（`ledger-data-other-chain`） |
| 4      | 本機帳本資料必須清空後重新同步（`ledger-resync-required`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

資料目錄留有另一條帳本的條目時（例如同一個資料目錄改指向另一個 `LEDGER_DB_ADDRESS`），服務不清除
任何資料。判定分兩個時機，訊息會說明是哪一個：

- **建立任何儲存之前**：資料目錄還沒有設定的帳本的檢查點庫（`checkpoints/<chainId>`），或留有
  其他帳本的檢查點庫時，服務先逐筆檢視條目儲存。找到另一條帳本的條目就直接結束，這次啟動沒有
  在資料目錄建立或改動任何檔案；把設定改回資料目錄所屬的帳本即可照常啟動。不論有沒有來源在線，結果
  相同。
- **開啟帳本失敗之後**：資料目錄的檢查點庫只有設定的這條帳本時，服務不在啟動前檢視條目（正常
  重新啟動不必付這個成本）。這種資料目錄若被放進另一條帳本的條目而開不起來，服務在失敗後才
  檢視條目並回報；這時資料目錄的儲存已經開啟過。

判定只看條目儲存裡是否有一筆記載了另一個合法帳本位址的條目；沒有條目的資料目錄不會被判定為另
一條帳本。確認設定無誤後，以下一節的指令清空本機帳本資料再啟動。

建立任何儲存之前的判定做不完時，服務無法判定資料目錄屬於哪一條帳本：檢查點庫（資料目錄的
`checkpoints`）不是目錄、讀不到路徑狀態或列不出內容，或需要檢視條目時條目儲存（資料目錄的
`entry-blocks`）開不起來或列舉失敗。它在建立任何儲存之前以結束碼 1 結束，訊息帶
`ledger-data-undetermined`、讀不完的是哪一處與原因，這次啟動沒有改動資料目錄。訊息不指向重新同步
指令：資料目錄可能屬於另一條帳本，先排除訊息所指的那一處讀不出來的原因再啟動。

### 必須重新同步時

帳本回報本機資料必須清空後重新同步時，服務記錄 `ledger-resync-required（<代碼>）` 並以結束碼
4 結束；它不會自行清除任何資料。Docker Compose 與 Kubernetes 會重新啟動容器；重新啟動的服務
同樣不清除資料，帳本再次回報這個情況時同樣以結束碼 4 結束。處理方式是手動執行重新同步指令；
服務行程持有資料目錄時指令會失敗且不動資料，所以先停止服務：

```sh
pnpm ledger:resync -- --confirm "resync <chainId>"
```

指令讀取與服務相同的設定（環境變數與 `CONFIG_PATH` 指向的 yaml），清除資料目錄內的條目區塊、
entry-integrity 與設定的帳本的檢查點庫；內容區塊、datastore、Orbit keystore、固定 Orbit id 與
投票鎖定紀錄不動。這是破壞性操作：沒有 `--confirm` 或內容不是逐字的 `resync <chainId>` 時，指令只
列出將清除的範圍與需要的確認字串，不動任何資料；不帶參數執行一次即可看到確認字串。設定的資料
目錄不存在時指令以結束碼 3 結束，不建立目錄。完成後重新啟動服務，即以簽章鏈重新同步。

資料目錄留有其他帳本的檢查點庫時（先前跟過另一條帳本），指令列出它們的路徑，不清除。留著它們
不影響服務運作，但服務每次啟動都會在開帳本前把條目儲存檢視一遍；確認用不到之後可以自行移除
那些目錄。

檢查點庫開不起來時指令以結束碼 1 結束，不動任何資料，訊息區分兩種情形：鎖被另一個行程持有
（先停止服務再執行），以及其他原因（例如檢查點庫損毀；停止服務無法排除，指令也無法代為清空）。
後一種情形訊息會列出檢查點庫的目錄：確認服務已停止，檢查該目錄與它所在的儲存空間（存取權限、
剩餘空間、檔案系統是否回報錯誤），排除後重跑指令。

映像內沒有可用的 `pnpm`，維運指令以 node 直接執行 tsx 的 cli。Docker Compose：

```sh
docker compose -f deploy/docker/docker-compose.yml stop app
docker compose -f deploy/docker/docker-compose.yml run --rm app \
  node node_modules/tsx/dist/cli.mjs scripts/ledger-resync.ts --confirm "resync <chainId>"
docker compose -f deploy/docker/docker-compose.yml up -d app
```

Kubernetes 範本的 app 容器與資料 volume 綁在同一個 Deployment，所以讓 app 容器暫時改執行這個
指令，看到「已清空本機帳本資料」後再還原。指令結束後容器會被重新啟動並再執行一次；對已清空的
資料重複執行不會清掉其他東西。

```sh
kubectl patch deployment open4wd-pinning --type=json -p '[{"op":"add","path":"/spec/template/spec/containers/0/command","value":["node","node_modules/tsx/dist/cli.mjs","scripts/ledger-resync.ts","--confirm","resync <chainId>"]}]'
kubectl logs deployment/open4wd-pinning -c app
kubectl patch deployment open4wd-pinning --type=json -p '[{"op":"remove","path":"/spec/template/spec/containers/0/command"}]'
```

這個做法的風險與退路：

- 第一個 patch 之後到還原之前，app 容器只執行重新同步指令，服務停擺；忘記還原時會一直停擺。
- 加上去的 `command` 不在 `kubectl apply` 記錄的上一次套用內容裡，之後再 `kubectl apply`（包括
  deploy workflow）不會把它移除；一定要以上面第三行的 patch 明確移除。
- 還原後確認 `command` 已經不在：下面的指令應該沒有輸出。

  ```sh
  kubectl get deployment open4wd-pinning -o jsonpath='{.spec.template.spec.containers[0].command}'
  ```

- 第一個 patch 之後沒有對這個 Deployment 做過其他變更時，也可以用
  `kubectl rollout undo deployment/open4wd-pinning` 回到 patch 之前的 pod 設定。

印位址的指令在映像內的寫法相同；它不讀 `config.yaml`，容器沒有信任根的環境變數時以參數提供
（世代大於 1 時另加 `--rebirth-commitment <commitment>`）：

```sh
docker compose -f deploy/docker/docker-compose.yml run --rm --no-deps app \
  node node_modules/tsx/dist/cli.mjs scripts/print-ledger-address.ts \
  --governance-signers <PeerId,...> --network-label <label> --chain-generation <n>
kubectl exec deployment/open4wd-pinning -c app -- \
  node node_modules/tsx/dist/cli.mjs scripts/print-ledger-address.ts
```

### 由來源鏈的資料目錄產生 bundle

鏈重生的 bundle 由來源鏈一份 pinning 資料目錄的副本產生：指令由操作者指定的切點往回走過更換簽署者
的各代直到創世名單，推算描述的其餘欄位，收齊驗證會讀到的區塊，離線全驗之後寫出 bundle。

```sh
pnpm ledger:rebirth-proof -- --source-data-dir <副本目錄> --cut <切點檢查點 CID> \
  --minimum-timestamp <最小來源時間 ms> --output <bundle.json> \
  [--descriptor-out <proof.json>] [--extra-source <目錄>]... \
  [--membership <決定檔.json>] [--signature <簽章檔.json>]...
```

| 參數                       | 說明                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------ |
| `--source-data-dir`        | 來源鏈 pinning 資料目錄的副本；必須有來源帳本的檢查點庫 `checkpoints/<chainId>`            |
| `--cut`                    | 切點檢查點本體的 CID                                                                       |
| `--minimum-timestamp`      | 最小來源時間（毫秒，必填，可為 0）；不得晚於切點的 timestamp                               |
| `--output`                 | bundle 的輸出路徑；檔案已存在時不覆寫                                                      |
| `--descriptor-out`         | 另把描述寫成 JSON 供公告審閱（選用）；檔案已存在時不覆寫                                   |
| `--extra-source`           | 額外的唯讀來源（選用、可重複），依給定順序排在資料目錄之後；資料目錄缺的區塊由這些來源補足 |
| `--membership`             | 治理名單變更的決定檔（選用）；沒有時新鏈沿用切點狀態的治理簽署者                           |
| `--signature`              | 收到的一份簽章檔（可重複，需 `--membership`）                                              |
| `--withdrawal-request-out` | 寫出退出聲明的待簽檔（取代 `--output`，需 `--membership`）；檔案已存在時不覆寫             |
| `--membership-request-out` | 寫出背書與接受共用的待簽檔（取代 `--output`，需 `--membership`）；檔案已存在時不覆寫       |

來源帳本位址、創世簽署者、世代與 commitment 取自來源鏈的設定，讀法與服務相同（環境變數與
`CONFIG_PATH` 指向的 yaml，`LEDGER_DB_ADDRESS` 必須是由信任根算出的位址）：以來源鏈部署時的設定執行
指令。新鏈的目標簽署者印在輸出裡供核對。

變更治理名單時以決定檔指定模式，是下列兩種 JSON 之一：

```json
{ "mode": "rule-based", "additions": ["<PeerId>"], "conflicts": [["<CID>", "<CID>"]] }
```

```json
{ "mode": "release-decided", "targetGovernanceSigners": ["<PeerId>"] }
```

`rule-based` 的目標名單由規則推算：切點狀態的治理簽署者，減去在互斥的檢查點兩邊都簽署的成員與聲明
退出的成員，加上 `additions`；名單變更需要剩餘簽署者達法定數的背書，每位新成員另簽接受。
`release-decided` 直接列出目標名單，由發布決定。互斥的檢查點取自各 pinning 資料目錄的檢查點庫，選填的
`conflicts` 可另外指定；對這些檢查點的投票取自各 pinning 資料目錄的條目儲存。沒有給 `--membership` 而
資料目錄記錄了衝突時，指令在 stderr 提示一行，照樣沿用切點狀態的名單。

收集簽章的順序：

1. 有成員要退出時，以 `--withdrawal-request-out` 寫出待簽檔，收回各退出成員的簽章檔。
2. `rule-based` 時，以 `--membership-request-out` 寫出待簽檔（有退出成員時同時以 `--signature` 帶入
   退出聲明），收回剩餘簽署者的背書與新成員的接受。
3. 帶同一份決定檔與全部簽章檔，以 `--output` 產生 bundle。背書或接受還沒收齊時，指令逐行印出還缺哪些
   簽章並以結束碼 9 結束，不寫任何檔案。

額外來源依目錄內容辨識排法：

- 另一份 pinning 資料目錄（有 `ledger-blocks/` 或 `checkpoints/`）：讀法與主要來源相同；沒有這條鏈
  的檢查點庫時只讀區塊。
- 治理簽署工具的資料目錄（有 `content-blocks/`）：讀 `content-blocks/` 與 `entry-blocks/` 兩個 Level 庫。
- 區塊目錄：每塊一個 `<CID>.block` 檔，與 `--proof … --blocks-dir` 模式相同的排法。

步驟：

1. 停止來源鏈的服務（或治理簽署工具），把資料目錄整份複製到別處。LevelDB 沒有唯讀模式，開庫會
   更新目錄內的 `LOG`、`CURRENT`、`MANIFEST-*` 等檔案，所以指令只對副本執行；`--source-data-dir`
   與設定的 `DATA_DIR` 是同一個目錄時指令拒絕執行。比較前兩邊都解開符號連結與 junction，並取得
   檔案系統記錄的大小寫，所以尾端斜線、相對路徑、大小寫不同（大小寫不敏感的檔案系統）或經連結
   指向同一目錄都算同一個；不存在、或執行指令的帳號讀不到的一邊（例如服務帳號專用的資料目錄），
   以絕對路徑參與比較。額外來源同樣使用停機後的副本。
2. 要封存的資料目錄不得先執行 `pnpm ledger:resync`：它會清掉檢查點庫與條目區塊。
3. 衝突隔離中的資料目錄照常讀得到各代本體與憑證，切點通常取衝突證據裡的共同 previous。
4. 執行指令。成功時印出來源帳本、切點與走過的更換簽署者的代數、名單變更的模式、目標簽署者、commitment
   與區塊數；把 bundle 與描述
   交給新鏈的 ceremony，也就是上面鏈重生的上線順序第 1 步的 `pnpm ledger:genesis`。

每次讀取與開庫都有 30 秒的時限。檔案先比對大小，超過該類區塊的上限就不讀入。帶固定代碼的失敗印出
`initial-checkpoint-proof-bundle: <代碼>: <訊息>`，結束碼 1 的失敗印出 `initial-checkpoint-proof-bundle: <訊息>`，
結束碼見下表；指令以失敗結束時不留下輸出檔。
兩個輸出檔都先寫成同目錄的暫存檔（`.<檔名>.<UUID>.tmp`），全部寫好之後才放到最終路徑：以硬連結
放置，不能建立硬連結時（例如檔案系統不支援硬連結）以複製放置，兩種方式都在目標位置已有檔案、目錄
或連結時以 `output-exists` 結束，不覆寫、不刪除那個項目。任何一步失敗都刪除這次建立的暫存檔，並撤回
已放好、路徑上仍是同一個檔案的輸出檔，既有檔案不動。行程被中斷時目錄內可能留下
`.<檔名>.<UUID>.tmp`，可直接刪除。

`--output` 與 `--descriptor-out` 指向同一個檔案時以 `usage` 結束。檔案存在時比較兩者的實際路徑
（解開符號連結與 junction，取得檔案系統記錄的大小寫）；不存在時比較上層目錄的實際路徑（去掉尾端
分隔符）接上檔名，兩邊逐字相同才算同一個檔案。檔案還不存在且檔名只差大小寫等由路徑判斷不出的
情形照常執行，由放置時的不覆寫機制把關：在不分大小寫的檔案系統上，第二個檔放置時以 `output-exists`
結束，已放好的輸出檔撤回、不留暫存檔；在區分大小寫的檔案系統上兩個檔都寫出。

| 結束碼 | 代碼                                                                                                                                                                                      |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2      | `usage`（參數不合法）、`source-is-service-data-dir`、`membership-file-invalid`（決定檔不合格）、`signature-file-invalid`（簽章檔不合格）                                                  |
| 3      | `config-invalid`（來源鏈的設定不合法）                                                                                                                                                    |
| 4      | `source-missing`、`checkpoint-store-missing`、`source-unrecognized`、`source-locked`（服務仍在執行）、`source-open-failed`、`read-failed`、`read-timeout`                                 |
| 5      | `invalid-input`、`too-many-checkpoints`、`chain-broken`、`minimum-after-cut`、`invalid-block`、`genesis-signers-mismatch`、`conflict-invalid`、`membership-invalid`、`signature-rejected` |
| 6      | `blocks-missing`：每個缺的區塊印一行 `missing <kind> <CID>`；以 `--extra-source` 加入有這些區塊的目錄後重跑                                                                               |
| 7      | `verification-failed`（收齊之後全驗不過）                                                                                                                                                 |
| 8      | `output-exists`                                                                                                                                                                           |
| 9      | `signatures-missing`：還缺的背書與接受逐行印出，不寫任何檔案                                                                                                                              |
| 1      | 其他失敗（例如寫檔失敗）                                                                                                                                                                  |

`--verify` 與 `--proof … --blocks-dir` 模式參數不合法時同樣以結束碼 2 結束，其餘失敗為 1。

## 作品的 pin 與讀取

一件作品以作品 CID 識別。作品 CID 是作品根區塊（dag-cbor）的 CID；根區塊帶作者與內容 CID，內容是
GLB 的 UnixFS 根：1 MiB 以內為 raw 單塊，較大的檔案為 dag-pb 根加 raw 子塊。

- **`POST /pin`**：`cid` 填作品 CID。服務取得作品根區塊與內容的每一塊，逐塊核對 CID，再以作品 CID
  對 Cluster 送出一筆遞迴 pin。CID 不是作品根、內容不是標準的 UnixFS 形狀，或作者、內容與帳本對這個
  作品 CID 的紀錄不同時，回 422 `{ "error": "INVALID_WORK" }`，不 pin 也不入帳；帳本沒有紀錄時不比對
  紀錄。raw 單塊超過 1 MiB、DAG 超過 `sizeHintBytes` 或走訪上限時回 413；dag-pb 根宣告的檔案超過內容
  上限（80 MiB）時回 422。取不到區塊、或來源給的位元組與 CID 不符時回 504。
- **確認 pin 完成**：Cluster 回報已 pin、全部區塊確認都在本機之後才入帳並回 200；一次請求在 120 秒內
  沒有完成時回 504，請求者可以重送。檢查點 reconcile 的自動 pin 與 DMCA 恢復同樣確認，每筆至多等 120
  秒。同一件作品的變更依序進行：等待確認期間送到的取消與下架，在確認結束後處理。
- **所連的 Cluster peer 必須保存每一筆 pin**：確認讀的是 `CLUSTER_API_URL` 所連那個 peer 的本機狀態，
  區塊讀的是同一節點的 Kubo。公版範本的 `replication_factor_min`／`replication_factor_max` 為 `-1`，每個
  peer 都保存全部的 pin。複本數設為較小的值時，分配到別的 peer、本機狀態為 `remote` 的 pin 確認不了，
  `POST /pin` 回 504。
- **沒有完成的 pin**：新的 pin 在確認期間的 metadata `unconfirmed` 為 `true`，確認之後寫入 `false`；讀取時
  只有值為 `true` 的算沒有完成。沒有通過確認時取消這筆 pin；取消失敗的由服務在背景依 2 秒起加倍、上限
  60 秒的間隔重試。服務在確認期間停止時，下一次啟動的配額帳重建找出 `unconfirmed` 為
  `true` 的 pin 並取消。其他的 pin 都通過過確認，服務不因區塊讀不到而取消它。
- **退役的作品**：節點帳本記作品為退役時，`POST /pin` 回 503 `{ "error": "WORK_RETIRED" }`，不寫入
  Cluster、不入帳；取消退役的事件到達節點之後，重送即可保存。
- **請求者各記一筆**：一件作品在 Cluster 是一筆 pin，metadata 的 `signers` 依加入先後列出請求保存它的
  signer。已入帳的作品由另一位 signer 送出 `POST /pin` 時，服務以這件作品既有的大小做配額檢查，把這位
  signer 加入 `signers`，不重新取得內容；作品大於這次簽章的 `sizeHintBytes` 時回 413，個人配額不足時回
  507。Cluster 沒有回報這筆 pin 已完成時，照新的 pin 取得內容並等待確認。同一位 signer 重送時照完整流程
  重新核對內容。
- **取消保存**：請求者送出 `POST /unpin` 取消自己那一筆；還有其他請求者，或這個 CID 有系統自動保存
  （`source` 為 `auto`）時，pin 維持。兩者都沒有時取消 Cluster 的 pin。`signers` 與 DMCA 案卷裡等待放回的
  請求者都沒有這位 signer 時回 403 `{ "error": "NOT_AUTHORIZED" }`。`AUTHORIZED_SIGNERS` 列出的 signer
  取消整件。退役、黑名單與 DMCA 下架也取消整件。取消可能在 `POST /unpin` 回 504 之後才在背景生效；
  請求者重送時，取消已生效回 403 `NOT_AUTHORIZED`，請求還在時再次取消、成功回 200。
- **取消的範圍**：取消 Cluster 的 pin 時只送出該作品 CID。兩件作品的內容相同時各有
  自己的 pin，取消其中一筆之後，另一筆 pin 涵蓋整份內容。沒有任何 pin 涵蓋的區塊在營運者執行 Kubo GC
  （`ipfs repo gc`）時移除；公版範本不啟用自動 GC。GC 在沒有進行中的 pin（`/pin` 請求、檢查點
  reconcile 的自動 pin 與 DMCA 恢復）時執行：進行中的 `POST /pin` 的區塊被移除時回 504，重送時重新取得
  內容；DMCA 下架期間與恢復中的作品沒有 pin，區塊被移除後恢復結果為 `absent`。
- **配額**：每件作品以作品根區塊加內容全部區塊的位元組數計入每位請求者各自的件數與容量，重複的區塊計一次；
  請求者取消後退回自己的那一份。全域用量以所有 pin 涵蓋的區塊聯集計算，作品之間共用的區塊計一次。
- **`GET /api/ugc/<作品 CID>/blocks/<區塊 CID>`**：供應該作品的根區塊與內容區塊。以內容 CID 為根時回
  404，除非這個 CID 自己有一筆已入帳的 pin。Kubo 回報區塊不在本機時回 404，其他 Kubo 錯誤回 503
  `{ "error": "BLOCK_UNAVAILABLE" }`，可以重試。
- **Cluster metadata**：API pin 的 `content` 欄位記錄作品的內容 CID，`signers` 欄位記錄請求者。metadata 以
  query string 送往 Cluster REST API，一件作品能記錄的請求者人數受 Cluster 的 `max_header_bytes` 限制；
  公版範本以 `CLUSTER_RESTAPI_MAXHEADERBYTES` 設為 1 MiB。超過時 Cluster 拒絕寫入，`POST /pin` 回 504，
  既有的請求者與 pin 維持。

### DMCA 下架

- **判定單位是內容 CID**：一份通知下架它列出的每份內容；保存同一份內容的作品 pin 全部取消，案卷
  逐筆記下作品 CID、上傳者（`signers` 的第一位）與含全部請求者的 metadata。通知可以填內容 CID 或作品 CID；作品 CID 依序由 Cluster 的 pin
  記錄、帳本的作品紀錄、本機 Kubo 的作品根區塊換成內容 CID，換不出時回 422
  `{ "error": "content_unresolved" }`。
- **下架期間**：保存該內容的作品，`POST /pin` 回 403 `{ "error": "DMCA_TAKEN_DOWN" }`，
  `GET /api/ugc/…` 回 404；reconcile 與每日巡檢把 Cluster 上出現的同內容 pin 補進案卷並取消。
  請求者在下架期間與恢復完成之前可以用 `POST /unpin` 取消自己那一筆：案卷移除他並存檔後回 200，恢復時不
  放回他。`AUTHORIZED_SIGNERS` 列出的 signer 取消時，案卷裡這件作品的請求者全部移除，不恢復。
- **恢復**：案卷記下的作品 pin 逐筆重新 pin，保留各自的 metadata。同一筆的請求者依各自的配額分別放回：有
  一位放得下即恢復保存，放不下的列在案卷的 `waiting`，依退避間隔再試。Cluster 已有該作品的記錄
  並回報已 pin、記錄已入帳並帶大小與內容 CID 時，以記錄的大小檢查配額後加入，不需本機有內容。某一筆沒有
  完成時依退避間隔重試，不影響其他筆。`GET /api/dmca/admin/notices/:id` 的 `pinsByContent` 列出每筆
  作品 pin 的狀態，`resourceByCid` 列出每份內容的狀態。
- **反通知**：對案件每一份內容都有作品 pin 的上傳者以簽章提出即受理；期滿後案件的全部作品一起恢復。
- 治理黑名單以作品 CID 判定，只取消該作品的 pin。

## 架構

- `app/`：服務進入點，以及啟動、停機、配額帳重建與「檢查點採納 → reconcile」的接線。
- `api/`、`auth/`：管理 API、provider descriptor、限流，以及簽章驗證與授權。
- `node/`：libp2p 節點、帳本 replica 的組裝與本機儲存、節點身分、信任根與位址的核對、同步監督。
- `subscriber/`、`pinning/`：檢查點 reconcile、DAG 搬運與拒服務名單；Kubo／Cluster 客戶端與配額帳。
- `dmca/`、`metrics/`、`config/`：DMCA notice 模組、私有 metrics listener、設定載入與設定樣本。
- `core/`：由主專案同步的 vendored 程式（`core/vendor/`）與它的匯出入口。
- `deploy/`：Docker、Kubernetes、sizing 與 monitoring 範本。
- `scripts/`：smoke、genesis、rebirth proof、部署的自動跟隨與 bundle 下載、帳本位址計算、重新同步、
  DMCA export、vendor 與品質 gates。

`core/vendor/` 由主專案同步並以 `MANIFEST.json` 鎖定 closure 與 SHA-256；不要手改。
本機同步後先執行 `pnpm check:vendor:local`，需要完整 release gate 時再執行
`pnpm check:vendor`。

## 驗證

```sh
pnpm test
pnpm test:scripts
pnpm test:integration
pnpm e2e
pnpm check:vendor:local
pnpm check:comments:self-test
pnpm check:comments
```

integration 在本機沒有 Docker 時可 skip；官方 CI 會對真 Kubo／Cluster 執行。公版
deploy workflow 只接受營運者 fork 手動 opt-in，不是 CI、build 或 image publish 的依賴。

## Open4WD 生態

- [主遊戲](https://github.com/xjustloveux/open-4wd)
- [規格與部署權威](https://github.com/xjustloveux/open-4wd-specs)
- [Signaling Template](https://github.com/xjustloveux/open-4wd-signaling)
- [TURN Template](https://github.com/xjustloveux/open-4wd-turn)

## 貢獻、安全與授權

一般貢獻請使用 GitHub Issue／Pull Request；安全弱點請依
[Open4WD Security Reporting](https://github.com/xjustloveux/open-4wd-specs/blob/master/%E8%B3%87%E5%AE%89%E8%A6%8F%E7%AF%84.md#101-reporting)
私下回報，不要公開揭露細節。

[MIT](LICENSE)

改寫自第三方 MIT 授權專案的程式碼，其原始版權與許可聲明見
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
