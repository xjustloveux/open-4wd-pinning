/**
 * DMCA 通知與反通知表單的欄位上限（字元數或項目數）與請求本體上限，以及上傳者收件匣的分頁、
 * 請求大小與限流數值。收件驗證、路由與 OpenAPI 文件共用這些值。
 *
 * 欄位上限與本體上限的關係：每個文字欄位都寫滿、每個字以 UTF-8 的 3 位元組計（CID 欄位只收 ASCII，
 * 以 1 位元組計），內容項目數取上限時，整份通知或反通知請求（含 signed-uploader 的簽章外層）的
 * JSON 不超過 {@link FORM_REQUEST_MAX_BYTES}。
 *
 * 表單欄位、項目數與請求本體的上限取自與 DMCA 頁共用的 `DMCA_FORM_LIMITS`。
 */
import { DMCA_FORM_LIMITS } from '../core';

/** 通知、反通知與管理端點請求本體的位元組上限。 */
export const FORM_REQUEST_MAX_BYTES = DMCA_FORM_LIMITS.requestMaxBytes;

/** 姓名、組織名、代理人姓名。 */
export const PERSON_NAME_MAX_CHARS = DMCA_FORM_LIMITS.personNameMaxChars;
/** 電子郵件位址。 */
export const EMAIL_MAX_CHARS = DMCA_FORM_LIMITS.emailMaxChars;
/** 電話。 */
export const PHONE_MAX_CHARS = DMCA_FORM_LIMITS.phoneMaxChars;
/** 郵寄地址。 */
export const POSTAL_ADDRESS_MAX_CHARS = DMCA_FORM_LIMITS.postalAddressMaxChars;
/** 簽名。 */
export const SIGNATURE_MAX_CHARS = DMCA_FORM_LIMITS.signatureMaxChars;
/** 簽署日期。 */
export const SIGNATURE_DATE_MAX_CHARS = DMCA_FORM_LIMITS.signatureDateMaxChars;
/** 內容項目的網址。 */
export const CONTENT_URL_MAX_CHARS = DMCA_FORM_LIMITS.contentUrlMaxChars;
/** 內容項目的說明。 */
export const CONTENT_DESCRIPTION_MAX_CHARS = DMCA_FORM_LIMITS.contentDescriptionMaxChars;
/** 一張通知或反通知列出的內容項目數。 */
export const CONTENT_ITEMS_MAX = DMCA_FORM_LIMITS.contentItemsMax;

/** 通知：代理人與權利人的關係。 */
export const AGENT_RELATIONSHIP_MAX_CHARS = DMCA_FORM_LIMITS.agentRelationshipMaxChars;
/** 通知：作品名稱。 */
export const WORK_TITLE_MAX_CHARS = DMCA_FORM_LIMITS.workTitleMaxChars;
/** 通知：作品說明。 */
export const WORK_DESCRIPTION_MAX_CHARS = DMCA_FORM_LIMITS.workDescriptionMaxChars;
/** 通知：著作權登記號。 */
export const WORK_REGISTRATION_NUMBER_MAX_CHARS = DMCA_FORM_LIMITS.workRegistrationNumberMaxChars;
/** 通知：作品首次發表日期。 */
export const WORK_PUBLICATION_DATE_MAX_CHARS = DMCA_FORM_LIMITS.workPublicationDateMaxChars;
/** 通知：表單自填的創作者 PeerId（不被採信，只限長度）。 */
export const CREATOR_PEER_ID_MAX_CHARS = DMCA_FORM_LIMITS.creatorPeerIdMaxChars;

/** 反通知：原通知案號。 */
export const ORIGINAL_NOTICE_ID_MAX_CHARS = DMCA_FORM_LIMITS.originalNoticeIdMaxChars;
/** 反通知：聯邦地區法院。 */
export const FEDERAL_DISTRICT_MAX_CHARS = DMCA_FORM_LIMITS.federalDistrictMaxChars;

/** 收件匣清單每頁的摘要數；非最後一頁恰為這個數。 */
export const INBOX_PAGE_ENTRIES = 100;
/** 收件匣清單與明細請求本體的位元組上限。 */
export const INBOX_REQUEST_MAX_BYTES = 4_096;
/** 收件匣清單與明細合計，每個連線位址每分鐘的請求數。 */
export const INBOX_REQUESTS_PER_MIN = 30;
