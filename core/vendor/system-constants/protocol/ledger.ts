/**
 * protocol/ledger — 鏈與多簽常數（跨 peer 共識必須一致）
 */
export { ARBITRATION_WEIGHT_X100_TABLE } from './arbitration-weight-table';

// ── 每回合 consensus anchor ──
/** 定義無法取得外部時間錨時，共識時間槽位的固定毫秒寬度。 */
export const CONSENSUS_ANCHOR_FALLBACK_SLOT_MS = 2_000;
/** 定義蒐集共識時間錨證據允許等待的最長毫秒數。 */
export const CONSENSUS_ANCHOR_COLLECTION_TIMEOUT_MS = 12_000;

/**
 * 公共 ledger OrbitDB 位址＝鏈身分（build 注入；信任根＝client 內建位址＋genesis signer set）
 * 空值＝鏈尚未建立（genesis 時產生、隨 client major 出貨）
 */
export const LEDGER_DB_ADDRESS = '';

// ── 仲裁 ──
/** 定義每次爭議仲裁抽選的評審節點數。 */
export const ARBITRATION_PANEL_SIZE = 7;
/** 定義仲裁裁定成立所需的最低有效票數。 */
export const ARBITRATION_QUORUM_VOTES = 4; // 有效票（pass+reject、棄權不計）
/** 加權 pass 必須嚴格超過此整數百分比；等於門檻仍為 reject。 */
export const ARBITRATION_PASS_THRESHOLD_PCT = 60;
/** 限制仲裁評審不足或無效時可重新抽選的次數。 */
export const ARBITRATION_REDRAW_MAX = 1;
/** 定義案件成立後延遲抽選仲裁評審的小時數。 */
export const ARBITRATION_DRAW_DELAY_HOURS = 24;
/** 定義仲裁評審可提交有效投票的小時窗口。 */
export const ARBITRATION_VOTE_WINDOW_HOURS = 72; // 待 playtest 校準
/** 定義未進入裁決的檢舉在多少天後失效。 */
export const REPORT_EXPIRE_DAYS = 90;
/** 限制單一檢舉者可同時維持的未結案件數。 */
export const REPORT_OPEN_MAX_PER_REPORTER = 3;
/** 限制單一上傳者可同時維持的待審資產數。 */
export const UPLOAD_PENDING_MAX_PER_UPLOADER = 3;
/** 定義待審違規累積至暫停上傳所需的次數。 */
export const UPLOAD_PENDING_SUSPEND_STRIKES = 3;
/** 定義計算待審違規次數的 rolling 窗天數；窗內次數低於門檻時恢復上傳。 */
export const UPLOAD_PENDING_SUSPEND_DAYS = 30;
/** 定義節點累積至全域封鎖名單所需的有效違規次數。 */
export const GLOBAL_PEER_BLACKLIST_STRIKES = 3;

// ── 信譽（protocol 常數、非治理 config——累積型 derive 消費值不得進 config）──
/** 限制玩家每天可由賽事結果增加的最高聲譽。 */
export const REPUTATION_MATCH_GAIN_DAILY_MAX = 10; // 待 playtest 校準
/** 定義新建立身分開始使用的聲譽值。 */
export const REPUTATION_INITIAL = 500;
/** 定義聲譽計算允許保存的最低值。 */
export const REPUTATION_MIN = 0;
/** 定義聲譽計算允許保存的最高值。 */
export const REPUTATION_MAX = 1000;
/** 定義新身分適用額外聲譽保護的天數。 */
export const NEWCOMER_PROTECTION_DAYS = 7;
/** 定義新人保護期間聲譽不會跌破的下限。 */
export const NEWCOMER_REPUTATION_FLOOR = 400;
/** 定義判定惡意檢舉者時允許的最高成立率百分比。 */
export const MALICIOUS_REPORTER_ACCURACY_MAX_PCT = 30; // pct 整數、整數交叉相乘評估
/** 定義評估檢舉準確率前所需的最少已裁決樣本數。 */
export const MALICIOUS_REPORTER_SAMPLE_MIN = 10;
/** 定義惡意檢舉前科保護的 rolling 窗天數。 */
export const MALICIOUS_REPORTER_COOLDOWN_DAYS = 30;

// ── 經濟衙生讀模型 ──
/** 月流水保留當月＋前 11 個 UTC 月；變更會影響 checkpoint 共識狀態。 */
export const ECONOMY_MONTHLY_FLOW_RETENTION_MONTHS = 12;

// ── 帳本檢查點 ──
/** 定義正常情況建立帳本 checkpoint 的小時間隔。 */
export const LEDGER_CHECKPOINT_INTERVAL_HOURS = 24;
/** 定義距上一檢查點的條目數達此值時可提前建立檢查點。 */
export const LEDGER_CHECKPOINT_EARLY_ENTRY_COUNT = 6_000;
/**
 * 定義距上一檢查點的條目位元組數（各條目編碼後長度的合計）達此值時可提前建立檢查點（64 MiB）。與切面
 * 位元組業務上限的比例等於筆數門檻與筆數業務上限的比例（三分之二）；兩個門檻任一達到即可。
 */
export const LEDGER_CHECKPOINT_EARLY_BYTE_COUNT = 64 * 1024 * 1024;
/**
 * 本機帳本條目儲存的位元組配額（128 MiB）。不可淘汰的條目有兩部分：切面內的條目加上離開切面後還不可
 * 淘汰的條目，合計不超過切面硬上限；其餘是待涵蓋紀錄指向的自有孤兒，不超過配額與硬上限的差。
 */
export const LEDGER_BLOCKSTORE_MAX_BYTES = 128 * 1024 * 1024;
/**
 * 本機帳本條目儲存的筆數配額。比切面的筆數硬上限多 2,000 筆，放得下待涵蓋紀錄指向的自有孤兒
 * （至多 1,056 筆：待涵蓋名額 1,024 筆，加上轉為待涵蓋時不檢查名額的待送出紀錄 32 筆）。
 */
export const LEDGER_BLOCKSTORE_MAX_ENTRIES = 12_000;
/**
 * 檢查點切面的硬上限（筆數）：切面內的條目加上離開切面後還不可淘汰的條目超過此值時，任何批次都拒絕。
 * 本機容量規則，不參與共識，但各節點應使用相同的值。
 */
export const LEDGER_CUT_HARD_ENTRY_LIMIT = 10_000;
/**
 * 檢查點切面的業務上限（筆數）：切面條目數超過此值後只收檢查點控制事件的保留批次。本機容量規則，不
 * 參與共識，但各節點應使用相同的值。
 */
export const LEDGER_CUT_BUSINESS_ENTRY_LIMIT = 9_000;
/**
 * 檢查點切面的硬上限（位元組，112 MiB）：切面內的條目加上離開切面後還不可淘汰的條目，編碼後長度的
 * 合計超過此值時，任何批次都拒絕；計量與本機條目儲存相同。比條目儲存的 128 MiB 配額少
 * 16 MiB，留給待涵蓋紀錄指向的自有孤兒（事件合計至多 10 MiB、至多 1,056 筆，都是待涵蓋與待送出兩種
 * 名額的和；每筆的條目外層另計）。
 */
export const LEDGER_CUT_HARD_BYTE_LIMIT = 112 * 1024 * 1024;
/**
 * 檢查點切面的業務上限（位元組，96 MiB）：切面位元組數超過此值後只收檢查點控制事件的保留批次。與硬
 * 上限相差 16 MiB，放得下 64 筆單塊上限（256 KiB）的條目。與筆數的業務上限並行，任一個超過即算超過。
 */
export const LEDGER_CUT_BUSINESS_BYTE_LIMIT = 96 * 1024 * 1024;
/** 定義提前建立檢查點前距上一檢查點至少要經過的分鐘數。 */
export const LEDGER_CHECKPOINT_MIN_INTERVAL_MINUTES = 60;
/** 定義檢查點多簽每一輪的毫秒時限，逾時即進入下一輪並換提案者。 */
export const CHECKPOINT_ROUND_TIMEOUT_MS = 1_800_000;
/** 定義檢查點投票卡死持續多少小時後才允許人工釋放鎖定。 */
export const CHECKPOINT_LOCK_RELEASE_MIN_STALL_HOURS = 24;
/** 限制 deriveStateAt 單次推導（含 OrbitDB 與 IPFS 拉取）的毫秒總時限。 */
export const DERIVE_STATE_TIMEOUT_MS = 10_000;
/** 限制房間可接受的釘選 checkpoint 最長帳齡。 */
export const ROOM_PINNED_CHECKPOINT_MAX_AGE_HOURS = 72; // 初估

// ── 檢查點同步協定（本機防護，不參與共識）──
/** 限制檢查點同步協定 chain 回應一頁最多攜帶的檢查點代數。 */
export const CHECKPOINT_SYNC_CHAIN_PAGE_MAX_ITEMS = 64;
/** 限制檢查點同步協定單一請求框的位元組數。 */
export const CHECKPOINT_SYNC_REQUEST_MAX_BYTES = 8_192;
/** 限制檢查點同步協定單一回應框的位元組數；chain 與 boundary 超過時分頁。 */
export const CHECKPOINT_SYNC_RESPONSE_MAX_BYTES = 1_048_576;
/** 限制回應端對單一來源每個窗口受理的檢查點同步請求數（latest、chain、boundary 合計）。 */
export const CHECKPOINT_SYNC_PEER_MAX_REQUESTS_PER_WINDOW = 30;
/** 限制回應端對單一來源每個窗口送出的檢查點同步回應位元組數。 */
export const CHECKPOINT_SYNC_PEER_MAX_BYTES_PER_WINDOW = 4_194_304;
/** 限制回應端同時處理的檢查點同步 stream 數。 */
export const CHECKPOINT_SYNC_STREAM_MAX = 8;
/**
 * 限制回應端每個窗口受理的檢查點同步請求總數（所有來源合計）；取單一來源上限的 16 倍，與 heads
 * 交換的全來源訊息數上限對單一來源上限的比例相同。
 */
export const CHECKPOINT_SYNC_GLOBAL_MAX_REQUESTS_PER_WINDOW = 480;
/** 限制請求端一次查詢最新檢查點時詢問的來源數。 */
export const CHECKPOINT_SYNC_QUERY_PEERS = 3;
/** 限制請求端對單一檢查點同步請求等待回應的毫秒數。 */
export const CHECKPOINT_SYNC_QUERY_TIMEOUT_MS = 10_000;
/** 定義請求端兩次查詢最新檢查點之間的毫秒間隔。 */
export const CHECKPOINT_SYNC_REQUERY_INTERVAL_MS = 300_000;
/** 定義回應無法採用的來源多少毫秒內不再詢問。 */
export const CHECKPOINT_SYNC_NEGATIVE_RETENTION_MS = 600_000;
/** 限制請求端同時記住的不再詢問來源數。 */
export const CHECKPOINT_SYNC_NEGATIVE_MAX = 256;
/**
 * 限制節點以簽章鏈啟動（或重新啟動到較新一代）時，連續多少毫秒沒有進展就失敗。進展指新的一頁鏈
 * 通過驗證、第一次取得某一代的狀態塊、或某一代邊界條目已取得的筆數增加（重複取得同一份內容
 * 不算）；等待來源的額度窗口過去不計入。與回應端每來源預算的窗口等長。
 */
export const CHECKPOINT_SYNC_BOOTSTRAP_TIMEOUT_MS = 60_000;
/**
 * 限制一次以簽章鏈啟動（或重新啟動到較新一代）由查詢來源到落盤前的總毫秒數，不論有沒有進展。
 * 單一來源每個窗口（60 秒）受理 30 個請求、送出 4 MiB；各代本體都帶 64 個 heads、4 位簽署者時
 * 一個窗口 15 頁（每頁 64 代）。實測（只把等窗口的時間縮短；最新一代的 64 筆邊界條目每筆 884
 * 位元組）：7,000 代由單一來源取完用了 8 個窗口，即要等 7 個窗口（7 分鐘）；同規格下請求端保留
 * 上限（CHECKPOINT_SYNC_RETAINED_CHAIN_MAX_BYTES）容納 7,743 代；實測 7,680 代與 7,743 代都用了
 * 9 個窗口，即要等 8 個窗口（8 分鐘）。取 15 分鐘。超過保留上限的鏈，成敗另看未保留的部分
 * 取不取得完：見該常數。
 */
export const CHECKPOINT_SYNC_BOOTSTRAP_MAX_MS = 900_000;
/**
 * 限制請求端一次查詢中等待單一來源回應的總毫秒數（latest 與 chain 各頁合計）；用完後換下一個
 * 來源，已驗的頁保留。取沒有進展的時限除以一次查詢詢問的來源數：前面的來源都用完時，最後一個
 * 來源仍在時限內輪到。
 */
export const CHECKPOINT_SYNC_SOURCE_BUDGET_MS = 20_000;
/** 定義以簽章鏈啟動時，找不到可用來源或取不到邊界條目後，隔多少毫秒重新查詢。 */
export const CHECKPOINT_SYNC_BOOTSTRAP_RETRY_MS = 2_000;
/** 限制檢查點同步協定 entries 回應一頁最多攜帶的條目數；另受單一回應框的位元組上限約束。 */
export const CHECKPOINT_SYNC_ENTRIES_PAGE_MAX_ITEMS = 512;
/**
 * 限制回應端對單一來源每個窗口受理的 entries 請求數。entries 請求同時計入每來源的請求數上限
 * （CHECKPOINT_SYNC_PEER_MAX_REQUESTS_PER_WINDOW）；這是其中更緊的一層，因為每個 entries 請求要
 * 走訪一次回應端的檢查點切面。
 */
export const CHECKPOINT_SYNC_PEER_MAX_ENTRIES_REQUESTS_PER_WINDOW = 8;
/**
 * 限制回應端每個窗口受理的 entries 請求總數（所有來源合計）；取單一來源上限的 8 倍。entries 請求
 * 同時計入所有來源合計的請求數上限（CHECKPOINT_SYNC_GLOBAL_MAX_REQUESTS_PER_WINDOW）。
 */
export const CHECKPOINT_SYNC_GLOBAL_MAX_ENTRIES_REQUESTS_PER_WINDOW = 64;
/**
 * 限制請求端跨查詢保留的已驗證檢查點鏈的位元組數（各代本體、憑證與更換後簽署者集合的編碼長度
 * 合計）。到上限後不再保留更後面的各代：已保留的前段照常沿用，其後各代每次查詢重新取得，所以
 * 未保留的部分要在一次查詢內取完。各代本體都帶 64 個 heads、4 位簽署者時每代 4,333 位元組，
 * 上限容納 7,743 代；這個長度以內的鏈不需要重取。更長的鏈，未保留的部分連同邊界條目
 * 排得進來源的一個額度窗口才取得完，不保證：最新一代的 64 筆邊界條目每筆 884 位元組時，實測
 * 8,640 代（135 頁）與 10,000 代（157 頁）都在第 11 個窗口以
 * ledger-checkpoint-bootstrap-chain-too-long 失敗，不等到總時限。
 */
export const CHECKPOINT_SYNC_RETAINED_CHAIN_MAX_BYTES = 33_554_432;
/**
 * 定義節點發現對等節點有本機鏈之後的有效檢查點後，等多少毫秒讓一般的同步與採納追上；期滿仍未
 * 追上才判定為追不上並回報原因。取重新查詢間隔的兩倍，期間至少再比對一次。
 */
export const CHECKPOINT_SYNC_BEHIND_GRACE_MS = 600_000;
/**
 * 限制節點距上一次實際「以本機最新檢查點為起點重新啟動到較新一代」未滿多少毫秒時，不建議再重新
 * 啟動，避免在來源之間反覆重新啟動。
 */
export const CHECKPOINT_SYNC_REBASE_MIN_INTERVAL_MS = 1_800_000;

// ── 帳本 Admission v1（entry-bound proof of work）──
/** 標識帳本 admission 工作量證明格式的目前版本。 */
export const LEDGER_ADMISSION_VERSION = 1;
/** 定義帳本事件 admission 必須滿足的基礎工作量位元數。 */
export const LEDGER_ADMISSION_BASE_BITS = 18;
/** 定義事件大小每增加多少位元組會提高 admission 難度。 */
export const LEDGER_ADMISSION_SIZE_UNIT_BYTES = 4096;
/** 限制事件大小可額外增加的 admission 難度位元數。 */
export const LEDGER_ADMISSION_MAX_EXTRA_BITS = 4;
/** 定義 admission 工作量證明 nonce 的固定位元組長度。 */
export const LEDGER_ADMISSION_NONCE_BYTES = 8;
/** 定義單筆 admission 計算允許占用的最長毫秒數。 */
export const LEDGER_ADMISSION_WORK_TIMEOUT_MS = 30_000;
/** 限制尚待處理的 admission 寫入意圖數量。 */
export const LEDGER_ADMISSION_INTENT_QUEUE_MAX = 8;
/** 限制准入事件日誌中待送出（pending、submitting）紀錄的筆數。 */
export const LEDGER_ADMISSION_OUTBOX_MAX_ENTRIES = 32;
/** 限制准入事件日誌中待送出（pending、submitting）紀錄的事件位元組數合計。 */
export const LEDGER_ADMISSION_OUTBOX_MAX_BYTES = 2 * 1024 * 1024;
/**
 * 限制准入事件日誌中已提交、尚未被檢查點涵蓋（committed-awaiting-coverage）紀錄的筆數；滿載時
 * 拒絕新的寫入。取 1,024：檢查點間隔 24 小時內每小時約 42 筆自有寫入仍放得下，遠小於切面業務
 * 上限 9,000；本機只存事件內容，滿載時約數 MiB。
 */
export const LEDGER_ADMISSION_OUTBOX_AWAITING_COVERAGE_MAX_ENTRIES = 1_024;
/** 限制准入事件日誌中待涵蓋紀錄的事件位元組數合計；取待送出位元組上限的 4 倍。 */
export const LEDGER_ADMISSION_OUTBOX_AWAITING_COVERAGE_MAX_BYTES = 8 * 1024 * 1024;
/**
 * 准入事件日誌保留的永久失敗紀錄筆數：不計名額，只供診斷，超過時刪除最舊者。取 16：足以對照最近
 * 幾次失敗原因；每筆事件不超過條目上限 256 KiB，最壞約 4 MiB。
 */
export const LEDGER_ADMISSION_OUTBOX_PERMANENT_RETAINED = 16;
/** 待送出紀錄自首次記下起最長保留的毫秒數（7 天）；到期轉為永久失敗並通知。 */
export const LEDGER_ADMISSION_OUTBOX_RETRY_RETENTION_MS = 604_800_000;
/**
 * 涵蓋依據到位後把待涵蓋紀錄轉回待送出重新建立時，為使用者的新寫入保留的待送出筆數：轉回後的待送出
 * 筆數最多到 LEDGER_ADMISSION_OUTBOX_MAX_ENTRIES 減此值，其餘在之後的輪次接著轉回。取 8（上限的
 * 四分之一）：重建整批送不出去時，新的寫入仍記得下來。
 */
export const LEDGER_ADMISSION_OUTBOX_REBUILD_RESERVED_ENTRIES = 8;
/** 同上，保留的待送出位元組數；取待送出位元組上限的四分之一，與筆數同比例。 */
export const LEDGER_ADMISSION_OUTBOX_REBUILD_RESERVED_BYTES = 512 * 1024;

// ── fold 事件去重（LEDGER-R-124；參與共識）──
/**
 * fold 事件去重窗（8 天）：單簽事件的時戳早於「狀態 derivedAt 減此值」時不套用，檢查點成形時
 * 也以同一界線修剪去重鍵。必須大於准入事件日誌的待送出保留期，自有事件在日誌放棄重送之前都還在窗內。
 */
export const LEDGER_FOLD_EVENT_DEDUP_WINDOW_MS = 691_200_000;
/** fold 去重鍵的位元組長度：取事件鍵（事件 dag-cbor 編碼的 SHA-256）的前 16 bytes。 */
export const LEDGER_FOLD_EVENT_KEY_BYTES = 16;
/**
 * fold 去重鍵依事件時戳分桶的毫秒寬度（10 分鐘）。重複事件的時戳相同，查詢只看一個桶；每筆
 * 被接受的事件只複製外層桶表與所在的桶。檢查點狀態內最多 691,200,000 / 600,000 + 1 = 1,153 個桶。
 */
export const LEDGER_FOLD_EVENT_KEY_BUCKET_MS = 600_000;
/**
 * fold 去重鍵的筆數上限。檢查點狀態內每筆編成 20 bytes（16 bytes 鍵加 4 bytes 桶內時戳位移），
 * 每個桶另有至多 19 bytes 的桶鍵與長度標頭：200,000 筆加 1,153 個桶的上界為 4,021,907 bytes
 * 加欄位名（實測滿載編碼 4,019,653 bytes），在 4 MiB 之內，不超過派生狀態上限 16 MiB 的四分之一。
 * 超過時依時戳由舊到新逐出，並把
 * 單簽事件的年齡下限提高到被逐出者的時戳。
 */
export const LEDGER_FOLD_EVENT_KEYS_MAX = 200_000;
