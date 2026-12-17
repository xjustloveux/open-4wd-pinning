/**
 * network/peer-discovery — 節點發現常數（非共識）
 */

export const BOOTSTRAP_DIAL_TIMEOUT_MS = 15_000;
export const DHT_QUERY_TIMEOUT_MS = 10_000;
export const DHT_QUERY_SELF_INTERVAL_MS = 600_000; // 10 分鐘
export const GOSSIPSUB_HEARTBEAT_INTERVAL_MS = 1000;
export const TOPIC_RATE_WINDOW_MS = 60_000; // 初估
/** rooms topic 每來源每窗口上限（初估）；信令 topic 另計，見 SIGNALING_TOPIC_RATE_MAX_PER_WINDOW。 */
export const TOPIC_RATE_MAX_PER_WINDOW = 30; // 初估
/**
 * 所有 scope 的信令 topic 合計的每來源每窗口上限：
 * (PLAYERS_PER_RACE_MAX − 1) × 對戰連線每通單側則數 × 4 = 7 × 9 × 4 = 252。
 *
 * 每通單側則數：
 * - 房間連線（繼任撥號）：1 則 offer 或 answer，加上一組（對象＋ICE ufrag）至多 GOSSIP_ICE_BATCH_MESSAGES_MAX
 *   則合併候選，共 5 則；兩個例外見 GOSSIP_ICE_BATCH_MESSAGES_MAX。
 * - 對戰連線（mesh）：MESH_OFFER_SEND_MAX＋GOSSIP_ICE_BATCH_MESSAGES_MAX＝5＋4＝9 則。撥號端在等候對端的
 *   20 秒內每 4 秒補送一次同一個 offer，受話端對每則重複的 offer 重送 answer，answer 則數不超過收到的
 *   offer 數；對端不在 WebSocket 名單時也照常經 Gossip 補送。
 *
 * 額度以同一個 60 秒窗口內「8 人房繼任、開賽失敗、再開一次」為準（次數是推導的假設，程式不限制）：
 * - 繼任：繼任者對其餘 7 位名冊成員各撥 3 通，共 21 通 × 5 則＝105 則。3 通依撥號來源計：依名冊撥號、倒數
 *   中重撥（SUCCESSION_COUNTDOWN_REDIAL_INTERVAL_MS）、撥號進行中收到加入事件時的取代撥號
 *   （HOST_DIAL_REPLACE_MIN_INTERVAL_MS）各一次。
 * - 對戰連線兩次：7 通 × 9 則 × 2＝126 則。
 * - 合計 231 則，在 252 之內留 21 則。
 * 超出這個上限的信令由收端丟棄，下列情形會超出：同一窗口內再加上成員房間連線中斷後的補撥（每位一通，
 * 35 則，合計 266 則）；對端都在最後一則 offer 才收到、開賽接連失敗而在一個窗口內開賽三次（合計 294 則）；
 * 倒數中重撥與取代撥號以間隔限制而非次數限制，同一位成員的撥號接連提早結束時通數可以更多。
 * 每通只有 host 候選時單側 2 則，同一額度容納 126 通。
 *
 * 相依常數：同一房其他 7 位各自用滿信令與 rooms topic 額度時，驗章數 7 ×（252＋30）＝1,974，不超過
 * GOSSIP_GLOBAL_VERIFICATIONS_MAX（2,048）與 GOSSIP_GLOBAL_RAW_MESSAGES_MAX（4,096）。收端另有每來源
 * GOSSIP_NONCES_PER_SOURCE_MAX 筆的重放紀錄（30 秒），與 rooms topic 共用；只有驗章通過、交給本機的訊息會
 * 收錄，寄給其他節點的信令在驗章前就丟棄、不收錄，所以這筆上限限制的是同一來源寄給同一收端的訊息數
 * （上面的情形對單一收端為 3 × 5＋2 × 9＝33 則），不影響這裡依發布者全部送出則數計的額度。
 */
export const SIGNALING_TOPIC_RATE_MAX_PER_WINDOW = 252;
/** 每一類 topic 各自的每來源計數表上限。 */
export const TOPIC_RATE_COUNTERS_MAX = 4096;
export const GOSSIP_SOURCE_STATES_MAX = 4096;
export const GOSSIP_NONCES_PER_SOURCE_MAX = 64;
export const GOSSIP_GLOBAL_WINDOW_MS = 60_000;
export const GOSSIP_GLOBAL_RAW_BYTES_MAX = 64 * 1024 * 1024;
export const GOSSIP_GLOBAL_RAW_MESSAGES_MAX = 4096;
export const GOSSIP_GLOBAL_VERIFICATIONS_MAX = 2048;
export const GOSSIP_MESSAGE_MAX_BYTES = 65_536;
/**
 * Gossip 信令合併 ICE 候選的等候時間：同一組（對象＋ICE ufrag）第 k 則合併訊息（從 0 起算）在收進第一筆
 * 候選後等候第 k 項的毫秒數再送出。第一項涵蓋 host 候選（開始後約 30 毫秒內到齊），之後各項逐步拉長，
 * 涵蓋較晚到的 srflx 與 relay 候選。
 */
export const GOSSIP_ICE_BATCH_DELAYS_MS = Object.freeze([50, 250, 1000, 2000]) as readonly number[];
/**
 * Gossip 信令每組（對象＋ICE ufrag）送出的合併候選則數上限，等於等候時間的項數。兩個例外：一、組被
 * 淘汰（GOSSIP_ICE_BATCH_GROUPS_MAX）後同一 ufrag 再收到候選時另成新組，則數從 0 起算；二、候選取不到
 * ufrag 時依「對象＋工作階段送出描述的累計次數」分組，每送出一則描述，之後的候選另成新組。
 */
export const GOSSIP_ICE_BATCH_MESSAGES_MAX = 4;
/** 一則合併候選訊息的候選筆數上限。 */
export const GOSSIP_ICE_CANDIDATES_PER_MESSAGE_MAX = 16;
/**
 * 一則合併候選訊息的候選字串位元組合計上限（UTF-8，含 candidate、sdpMid、usernameFragment）。單筆候選
 * 的欄位上限合計不超過 13_824 位元組，所以一則訊息編碼後低於 GOSSIP_MESSAGE_MAX_BYTES。
 */
export const GOSSIP_ICE_BATCH_BYTES_MAX = 32_768;
/** Gossip 信令每個工作階段同時保留的合併候選狀態筆數上限（每個合併組一筆）。 */
export const GOSSIP_ICE_BATCH_GROUPS_MAX = 128;
export const GOSSIP_PAYLOAD_MAX_DEPTH = 8;
export const GOSSIP_PAYLOAD_MAX_ENTRIES = 512;
export const GOSSIP_STRING_MAX_BYTES = 32_768;
export const GOSSIP_MULTIADDR_MAX_CHARS = 2048;
export const GOSSIP_RESOURCE_ID_MAX_CHARS = 512;
/** GossipSub mesh 的目標 peer 數，直接對應原生 `D`。 */
export const GOSSIPSUB_MESH_DEGREE = 6;
export const GOSSIPSUB_SCORE_GOSSIP_THRESHOLD = -10;
export const GOSSIPSUB_SCORE_PUBLISH_THRESHOLD = -50;
export const GOSSIPSUB_SCORE_GRAYLIST_THRESHOLD = -80;
