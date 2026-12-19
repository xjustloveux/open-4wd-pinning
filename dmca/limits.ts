/**
 * DMCA 通知與反通知表單的欄位上限（字元數或項目數）與請求本體上限，以及上傳者收件匣的分頁、
 * 請求大小與限流數值。收件驗證、路由與 OpenAPI 文件共用這些值。
 *
 * 欄位上限與本體上限的關係：每個文字欄位都寫滿、每個字以 UTF-8 的 3 位元組計（CID 欄位只收 ASCII，
 * 以 1 位元組計），內容項目數取上限時，整份通知或反通知請求（含 signed-uploader 的簽章外層）的
 * JSON 不超過 {@link FORM_REQUEST_MAX_BYTES}。
 */

/** 通知、反通知與管理端點請求本體的位元組上限。 */
export const FORM_REQUEST_MAX_BYTES = 262_144;

/** 姓名、組織名、代理人姓名。 */
export const PERSON_NAME_MAX_CHARS = 200;
/** email。 */
export const EMAIL_MAX_CHARS = 320;
/** 電話。 */
export const PHONE_MAX_CHARS = 100;
/** 郵寄地址。 */
export const POSTAL_ADDRESS_MAX_CHARS = 2000;
/** 簽名。 */
export const SIGNATURE_MAX_CHARS = 200;
/** 簽署日期。 */
export const SIGNATURE_DATE_MAX_CHARS = 32;
/** 內容項目的網址。 */
export const CONTENT_URL_MAX_CHARS = 2048;
/** 內容項目的說明。 */
export const CONTENT_DESCRIPTION_MAX_CHARS = 1000;
/** 一張通知或反通知列出的內容項目數。 */
export const CONTENT_ITEMS_MAX = 20;

/** 通知：代理人與權利人的關係。 */
export const AGENT_RELATIONSHIP_MAX_CHARS = 500;
/** 通知：作品名稱。 */
export const WORK_TITLE_MAX_CHARS = 500;
/** 通知：作品說明。 */
export const WORK_DESCRIPTION_MAX_CHARS = 4000;
/** 通知：著作權登記號。 */
export const WORK_REGISTRATION_NUMBER_MAX_CHARS = 200;
/** 通知：作品首次發表日期。 */
export const WORK_PUBLICATION_DATE_MAX_CHARS = 32;
/** 通知：表單自填的創作者 PeerId（不被採信，只限長度）。 */
export const CREATOR_PEER_ID_MAX_CHARS = 128;

/** 反通知：原通知案號。 */
export const ORIGINAL_NOTICE_ID_MAX_CHARS = 128;
/** 反通知：聯邦地區法院。 */
export const FEDERAL_DISTRICT_MAX_CHARS = 500;

/** 收件匣清單每頁的摘要數；非最後一頁恰為這個數。 */
export const INBOX_PAGE_ENTRIES = 100;
/** 收件匣清單與明細請求本體的位元組上限。 */
export const INBOX_REQUEST_MAX_BYTES = 4_096;
/** 收件匣清單與明細合計，每個連線位址每分鐘的請求數。 */
export const INBOX_REQUESTS_PER_MIN = 30;
