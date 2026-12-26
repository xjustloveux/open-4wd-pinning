import { CID_STRING_MAX_CHARS } from '../core';
import { DMCA_CID_INPUT_MAX_CHARS } from './cid';
import { INBOX_NOTICE_ID_PATTERN } from './inbox-view';
import {
  AGENT_RELATIONSHIP_MAX_CHARS,
  CONTENT_DESCRIPTION_MAX_CHARS,
  CONTENT_ITEMS_MAX,
  CONTENT_URL_MAX_CHARS,
  CREATOR_PEER_ID_MAX_CHARS,
  EMAIL_MAX_CHARS,
  FEDERAL_DISTRICT_MAX_CHARS,
  INBOX_PAGE_ENTRIES,
  INBOX_REQUEST_MAX_BYTES,
  INBOX_REQUESTS_PER_MIN,
  ORIGINAL_NOTICE_ID_MAX_CHARS,
  PERSON_NAME_MAX_CHARS,
  PHONE_MAX_CHARS,
  POSTAL_ADDRESS_MAX_CHARS,
  SIGNATURE_DATE_MAX_CHARS,
  SIGNATURE_MAX_CHARS,
  WORK_DESCRIPTION_MAX_CHARS,
  WORK_PUBLICATION_DATE_MAX_CHARS,
  WORK_REGISTRATION_NUMBER_MAX_CHARS,
  WORK_TITLE_MAX_CHARS,
} from './limits';
import { COPYRIGHTED_WORK_TYPES, INFRINGING_CONTENT_TYPES } from './types';

const ADMIN_SECURITY = [{ adminBearer: [] }] as const;

/** 表單上 CID 欄位的說明：收件時的正規化規則。 */
const FORM_CID_DESCRIPTION =
  `收件時正規化：去除前後空白後，長度須為 1 至 ${DMCA_CID_INPUT_MAX_CHARS} 字元，` +
  '接受任何可解析的 multibase 寫法與不帶前綴的 CIDv0（Qm…）；' +
  'CIDv0 轉成 CIDv1（codec 仍為 dag-pb）；存放與比對一律使用 CIDv1 的 canonical base32 字串' +
  `（至多 ${CID_STRING_MAX_CHARS} 字元）。含非 ASCII 字元、無法解析、正規化後超長，或同一張表單正規化後重複時回 400。`;

/**
 * 有界文字欄位：非空、不得有前後空白。收件驗證以 UTF-16 碼元計長度，JSON Schema 的 `maxLength`
 * 以字元計，兩者在 BMP 以外的字元上不同，所以在說明中寫明收件時的計法；`note` 是該欄另外的說明，
 * 放在計法之前。
 */
const boundedText = (maxLength: number, note = '') =>
  ({
    type: 'string',
    minLength: 1,
    maxLength,
    description: `${note}長度以 UTF-16 碼元計（BMP 以外的字元計 2），至多 ${maxLength}。`,
  }) as const;

/** 收件匣的案號與游標：ULID。 */
const NOTICE_ID_SCHEMA = { type: 'string', pattern: INBOX_NOTICE_ID_PATTERN.source } as const;

/** 收件匣請求與回應的簽章外層，`payload` 為指定的 schema。 */
const signedInboxEnvelope = (payloadRef: string) =>
  ({
    type: 'object',
    additionalProperties: false,
    required: ['payload', 'timestamp', 'nonceHex', 'signer', 'signatureHex'],
    properties: {
      payload: { $ref: payloadRef },
      timestamp: { type: 'integer' },
      nonceHex: { type: 'string', pattern: '^[0-9a-f]{32}$' },
      signer: { type: 'string' },
      signatureHex: { type: 'string', pattern: '^[0-9a-f]{128}$' },
    },
  }) as const;

/** 收件匣兩個端點共用的錯誤回應。 */
const INBOX_ERROR_RESPONSES = {
  '400': {
    description:
      'JSON 無法解析（{ error: "invalid_json" }），或驗章通過但 payload 的鍵集合、型別或案號格式不合（{ error: "invalid_body" }）',
  },
  '401': {
    description:
      '外層格式、簽章、時效（前後 5 分鐘）或 nonce 驗證失敗，或 payload 的 providerId 不是本 provider、subjectPeerId 不是簽署者（{ error: "invalid_signature" }）',
  },
  '413': {
    description: `請求本體超過 ${INBOX_REQUEST_MAX_BYTES} bytes（{ error: "payload_too_large" }）`,
  },
  '429': {
    description: `同一連線位址對兩個收件匣端點合計每分鐘超過 ${INBOX_REQUESTS_PER_MIN} 次（{ error: "rate_limited" }）；與 notice／counter-notice 的限流分開計算`,
  },
} as const;

/** 建立營運者 DMCA 端點的自架 OpenAPI 文件。 */
export function dmcaOpenApiDocument() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Open4WD DMCA API',
      version: '1.0.0',
      description:
        '獨立 provider 的公開申訴流程、PeerId 驗簽收件匣與受保護管理面。營運者自行負責部署層存取控制；管理 API 仍必須提供 Bearer DMCA_ADMIN_TOKEN。',
    },
    tags: [{ name: 'Public' }, { name: 'Admin' }],
    paths: {
      '/api/dmca/notice': {
        post: {
          tags: ['Public'],
          summary: '提交 notice',
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/DMCANotice' } },
            },
          },
          responses: {
            '200': { description: '受理' },
            '400': {
              description:
                '請求內容不合格（{ error: "invalid_body" }），或 JSON 無法解析（{ error: "invalid_json" }）；不入庫、不寄信',
            },
            '413': { description: 'payload 超過上限' },
            '422': {
              description:
                '列出的 CID 屬於服務自動 pin 的內容（檢查點本體、derived state、signer set、冷分區）（{ error: "service_managed_content" }），或不是內容 CID 且查不到對應的內容 CID（{ error: "content_unresolved" }）；不入庫、不寄信',
            },
            '429': { description: '速率限制' },
            '503': {
              description:
                '暫時無法完成內容檢查（{ error: "content_check_unavailable" }）；不入庫、不寄信，可稍後重送',
            },
          },
        },
      },
      '/api/dmca/notice/{id}': {
        get: {
          tags: ['Public'],
          summary: '確認信箱或查詢公開狀態',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'token', in: 'query', schema: { type: 'string' } },
          ],
          responses: {
            '200': {
              description: '狀態',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/PublicNoticeStatus' } },
              },
            },
            '404': { description: '不存在' },
          },
        },
      },
      '/api/dmca/counter-notice': {
        post: {
          tags: ['Public'],
          summary: '提交 counter-notice',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CounterNoticeSubmissionV1' },
              },
            },
          },
          responses: {
            '200': { description: '受理' },
            '400': {
              description:
                '請求內容不合格，或列出的 CID 不屬於原通知（{ error: "invalid_body" }），或 JSON 無法解析（{ error: "invalid_json" }）；不入庫、不寄信',
            },
            '401': {
              description:
                'signed-uploader 模式的簽章外層、簽章、時效或 nonce 驗證失敗（{ error: "invalid_signature" }）；不入庫、不寄信',
            },
            '404': { description: '原通知不存在（{ error: "not_found" }）；不入庫、不寄信' },
            '409': {
              description:
                '原通知不是已下架狀態，暫不受理反通知（{ error: "counter_not_eligible" }）；不入庫、不寄信',
            },
            '413': { description: 'payload 超過上限（{ error: "payload_too_large" }）' },
            '429': {
              description: '速率限制，與 notice 共用同一個每分鐘配額（{ error: "rate_limited" }）',
            },
          },
        },
      },
      '/api/dmca/inbox': {
        post: {
          tags: ['Public'],
          summary: '以上傳者 PeerId 簽章取得收件匣的一頁案件摘要',
          description: `列出有 CID 屬於簽署者的 notice，依案號（ULID）字串倒序，每頁 ${INBOX_PAGE_ENTRIES} 筆。before 為 null 時從最新的開始；before 為案號時只列案號小於它的案件（不含 before 本身）。不是最後一頁時恰為 ${INBOX_PAGE_ENTRIES} 筆，nextBefore 等於本頁最後一筆的案號；最後一頁 0 至 ${INBOX_PAGE_ENTRIES} 筆，nextBefore 為 null。`,
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SignedInboxPageRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'provider 簽章的一頁摘要；只計屬於簽署者的 CID，不含通知或反通知個資',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SignedInboxPageResponse' },
                },
              },
            },
            ...INBOX_ERROR_RESPONSES,
          },
        },
      },
      '/api/dmca/inbox/notice': {
        post: {
          tags: ['Public'],
          summary: '以上傳者 PeerId 簽章取得收件匣的單一案件明細',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SignedInboxNoticeRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'provider 簽章的案件明細；只含屬於簽署者的 CID，不含通知或反通知個資',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SignedInboxNoticeResponse' },
                },
              },
            },
            ...INBOX_ERROR_RESPONSES,
            '404': {
              description:
                '案件不存在、不是 notice，或沒有屬於簽署者的 CID；三者回應相同（{ error: "not_found" }）',
            },
          },
        },
      },
      '/api/dmca/transparency': {
        get: {
          tags: ['Public'],
          summary: '透明度摘要',
          responses: { '200': { description: '摘要' } },
        },
      },
      '/api/dmca/admin/notices': {
        get: {
          tags: ['Admin'],
          summary: '列出安全摘要',
          security: ADMIN_SECURITY,
          parameters: [
            { name: 'status', in: 'query', schema: { $ref: '#/components/schemas/Status' } },
            { name: 'cursor', in: 'query', schema: { type: 'string' } },
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
            },
          ],
          responses: {
            '200': { description: '分頁摘要' },
            '401': { description: '缺少 Token' },
            '403': { description: 'Token 錯誤' },
          },
        },
      },
      '/api/dmca/admin/notices/{id}': {
        get: {
          tags: ['Admin'],
          summary: '取得完整案卷 DTO（不含確認 token）',
          security: ADMIN_SECURITY,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '案卷' }, '404': { description: '不存在' } },
        },
      },
      '/api/dmca/admin/notice/{id}/decision': {
        post: {
          tags: ['Admin'],
          summary: '依狀態矩陣裁決；操作者由受信任部署設定注入',
          security: ADMIN_SECURITY,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['action', 'reason'],
                  properties: {
                    action: {
                      type: 'string',
                      enum: ['take_down', 'reject', 'restore', 'hold', 'release_hold'],
                    },
                    reason: { type: 'string', minLength: 1, maxLength: 2000 },
                    evidence: {
                      type: 'object',
                      additionalProperties: false,
                      description:
                        'action=hold 時必填；只接受美國聯邦法院或 Copyright Claims Board。',
                      required: ['proceeding', 'reference', 'receivedAt'],
                      properties: {
                        proceeding: {
                          type: 'string',
                          enum: ['us-federal-court', 'copyright-claims-board'],
                        },
                        reference: { type: 'string', minLength: 1, maxLength: 1000 },
                        receivedAt: { type: 'integer', minimum: 0 },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                '裁決後案卷。restore 在法律狀態轉為 restored_after_counter 並存檔後即成功，回應中 pinsByContent 的每一筆作品 pin 為 restoring；re-pin 由背景排程進行並自動重試，結果見管理端案卷的 pinsByContent（每筆作品 pin）與 resourceByCid（每份內容）',
            },
            '400': { description: '輸入錯誤' },
            '404': { description: '不存在' },
            '409': { description: '不允許的狀態轉移' },
          },
        },
      },
      '/api/dmca/admin/counter-notice/{id}/identity-decision': {
        post: {
          tags: ['Admin'],
          summary: '人工接受或拒絕待覆核的反通知身分',
          security: ADMIN_SECURITY,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['action', 'reason'],
                  properties: {
                    action: { type: 'string', enum: ['accept', 'reject'] },
                    reason: { type: 'string', minLength: 1, maxLength: 2000 },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: '覆核後案卷' },
            '400': { description: '輸入錯誤' },
            '404': { description: '不存在' },
            '409': { description: '不允許的狀態轉移' },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        adminBearer: { type: 'http', scheme: 'bearer', bearerFormat: 'DMCA_ADMIN_TOKEN' },
      },
      schemas: {
        DMCANotice: {
          type: 'object',
          additionalProperties: false,
          description:
            '文字欄位非空且不得有前後空白。isAuthorizedAgent 為 true 時 agentName 與 agentRelationship 必填。ipAddress 與 userAgent 由伺服器觀測後填入，請求內容帶這兩個欄位時回 400。',
          required: [
            'claimantName',
            'claimantEmail',
            'claimantPhone',
            'claimantAddress',
            'isAuthorizedAgent',
            'copyrightedWork',
            'infringingContent',
            'goodFaithStatement',
            'perjuryStatement',
            'signature',
            'signatureDate',
            'submittedAt',
          ],
          properties: {
            claimantName: boundedText(PERSON_NAME_MAX_CHARS),
            claimantEmail: {
              ...boundedText(
                EMAIL_MAX_CHARS,
                '收件時只檢查形狀：恰一個 @，兩側不含空白與 @，網域部分含 .。',
              ),
              pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$',
            },
            claimantPhone: boundedText(PHONE_MAX_CHARS),
            claimantAddress: boundedText(POSTAL_ADDRESS_MAX_CHARS),
            claimantOrganization: boundedText(PERSON_NAME_MAX_CHARS),
            isAuthorizedAgent: { type: 'boolean' },
            agentName: boundedText(PERSON_NAME_MAX_CHARS),
            agentRelationship: boundedText(AGENT_RELATIONSHIP_MAX_CHARS),
            copyrightedWork: {
              type: 'object',
              additionalProperties: false,
              required: ['title', 'type', 'descriptionOfWork'],
              properties: {
                title: boundedText(WORK_TITLE_MAX_CHARS),
                type: { type: 'string', enum: COPYRIGHTED_WORK_TYPES },
                registrationNumber: boundedText(WORK_REGISTRATION_NUMBER_MAX_CHARS),
                descriptionOfWork: boundedText(WORK_DESCRIPTION_MAX_CHARS),
                dateOfFirstPublication: boundedText(WORK_PUBLICATION_DATE_MAX_CHARS),
              },
            },
            infringingContent: {
              type: 'array',
              minItems: 1,
              maxItems: CONTENT_ITEMS_MAX,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['type', 'cid', 'url', 'description'],
                properties: {
                  type: { type: 'string', enum: INFRINGING_CONTENT_TYPES },
                  cid: {
                    type: 'string',
                    minLength: 1,
                    description: `內容 CID 或作品 CID；作品 CID 在成案時換成它的內容 CID，下架以內容 CID 判定，保存同一份內容的作品一起下架。換算後相同的內容在案件中只列一次。${FORM_CID_DESCRIPTION}`,
                  },
                  url: {
                    ...boundedText(CONTENT_URL_MAX_CHARS, 'http 或 https 網址。'),
                    format: 'uri',
                  },
                  creatorPeerId: boundedText(
                    CREATOR_PEER_ID_MAX_CHARS,
                    '表單自填，只限長度；下架時以 provider 自己的 pin metadata 為準。',
                  ),
                  description: boundedText(CONTENT_DESCRIPTION_MAX_CHARS),
                },
              },
            },
            goodFaithStatement: { const: true },
            perjuryStatement: { const: true },
            signature: boundedText(SIGNATURE_MAX_CHARS),
            signatureDate: boundedText(SIGNATURE_DATE_MAX_CHARS),
            submittedAt: { type: 'integer', minimum: 0 },
          },
        },
        CounterNoticePayloadV1: {
          type: 'object',
          additionalProperties: false,
          required: [
            'schemaVersion',
            'uploaderName',
            'uploaderEmail',
            'uploaderPhone',
            'uploaderAddress',
            'originalNoticeId',
            'takenDownContent',
            'goodFaithMistakeOrMisidentification',
            'perjuryStatement',
            'federalDistrict',
            'acceptsServiceFromClaimant',
            'signature',
            'signatureDate',
            'submittedAt',
          ],
          properties: {
            schemaVersion: { const: 1 },
            uploaderName: boundedText(PERSON_NAME_MAX_CHARS),
            uploaderEmail: boundedText(EMAIL_MAX_CHARS),
            uploaderPhone: boundedText(PHONE_MAX_CHARS),
            uploaderAddress: boundedText(POSTAL_ADDRESS_MAX_CHARS),
            originalNoticeId: boundedText(ORIGINAL_NOTICE_ID_MAX_CHARS),
            takenDownContent: {
              type: 'array',
              minItems: 1,
              maxItems: CONTENT_ITEMS_MAX,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['cid', 'url', 'description'],
                properties: {
                  cid: {
                    type: 'string',
                    minLength: 1,
                    description: `原通知列出的內容 CID。${FORM_CID_DESCRIPTION}簽章模式以收到的原始內容驗簽，通過後存放正規化後的值。`,
                  },
                  url: {
                    ...boundedText(CONTENT_URL_MAX_CHARS, 'http 或 https 網址。'),
                    format: 'uri',
                  },
                  description: boundedText(CONTENT_DESCRIPTION_MAX_CHARS),
                },
              },
            },
            goodFaithMistakeOrMisidentification: { const: true },
            perjuryStatement: { const: true },
            federalDistrict: boundedText(FEDERAL_DISTRICT_MAX_CHARS),
            acceptsServiceFromClaimant: { const: true },
            signature: boundedText(SIGNATURE_MAX_CHARS),
            signatureDate: boundedText(SIGNATURE_DATE_MAX_CHARS),
            submittedAt: { type: 'integer', minimum: 0 },
          },
        },
        SignedCounterNoticeV1: {
          type: 'object',
          additionalProperties: false,
          required: ['payload', 'timestamp', 'nonceHex', 'signer', 'signatureHex'],
          properties: {
            payload: { $ref: '#/components/schemas/CounterNoticePayloadV1' },
            timestamp: { type: 'integer', minimum: 0 },
            nonceHex: { type: 'string', pattern: '^[0-9a-f]{32}$' },
            signer: { type: 'string', minLength: 1 },
            signatureHex: { type: 'string', pattern: '^[0-9a-f]{128}$' },
          },
        },
        CounterNoticeSubmissionV1: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['mode', 'signed'],
              properties: {
                mode: { const: 'signed-uploader' },
                signed: { $ref: '#/components/schemas/SignedCounterNoticeV1' },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['mode', 'payload'],
              properties: {
                mode: { const: 'manual-review' },
                payload: { $ref: '#/components/schemas/CounterNoticePayloadV1' },
              },
            },
          ],
        },
        InboxPageRequestPayload: {
          type: 'object',
          additionalProperties: false,
          description: 'subjectPeerId 必須等於外層 signer；providerId 必須等於本 provider。',
          required: ['type', 'providerId', 'subjectPeerId', 'before'],
          properties: {
            type: { const: 'open4wd-provider-dmca-inbox-request' },
            providerId: { type: 'string' },
            subjectPeerId: { type: 'string' },
            before: {
              oneOf: [NOTICE_ID_SCHEMA, { type: 'null' }],
              description: '只列案號字串小於它的案件（不含它）；null 時從最新的開始',
            },
          },
        },
        InboxNoticeRequestPayload: {
          type: 'object',
          additionalProperties: false,
          description: 'subjectPeerId 必須等於外層 signer；providerId 必須等於本 provider。',
          required: ['type', 'providerId', 'subjectPeerId', 'noticeId'],
          properties: {
            type: { const: 'open4wd-provider-dmca-inbox-notice-request' },
            providerId: { type: 'string' },
            subjectPeerId: { type: 'string' },
            noticeId: NOTICE_ID_SCHEMA,
          },
        },
        InboxPagePayload: {
          type: 'object',
          additionalProperties: false,
          required: [
            'type',
            'providerId',
            'subjectPeerId',
            'generatedAt',
            'requestNonceHex',
            'before',
            'entries',
            'nextBefore',
          ],
          properties: {
            type: { const: 'open4wd-provider-dmca-inbox-page' },
            providerId: { type: 'string' },
            subjectPeerId: { type: 'string' },
            generatedAt: { type: 'integer' },
            requestNonceHex: {
              type: 'string',
              pattern: '^[0-9a-f]{32}$',
              description: '等於本次請求外層的 nonceHex',
            },
            before: {
              oneOf: [NOTICE_ID_SCHEMA, { type: 'null' }],
              description: '等於請求的 before',
            },
            entries: {
              type: 'array',
              maxItems: INBOX_PAGE_ENTRIES,
              items: { $ref: '#/components/schemas/ProviderDmcaInboxSummary' },
              description: '依案號字串倒序，案號都小於 before（before 不為 null 時）',
            },
            nextBefore: {
              oneOf: [NOTICE_ID_SCHEMA, { type: 'null' }],
              description: '不是最後一頁時為本頁最後一筆的案號；最後一頁為 null',
            },
          },
        },
        InboxNoticePayload: {
          type: 'object',
          additionalProperties: false,
          required: [
            'type',
            'providerId',
            'subjectPeerId',
            'generatedAt',
            'requestNonceHex',
            'entry',
          ],
          properties: {
            type: { const: 'open4wd-provider-dmca-inbox-notice' },
            providerId: { type: 'string' },
            subjectPeerId: { type: 'string' },
            generatedAt: { type: 'integer' },
            requestNonceHex: {
              type: 'string',
              pattern: '^[0-9a-f]{32}$',
              description: '等於本次請求外層的 nonceHex',
            },
            entry: { $ref: '#/components/schemas/ProviderDmcaInboxEntry' },
          },
        },
        SignedInboxPageRequest: signedInboxEnvelope('#/components/schemas/InboxPageRequestPayload'),
        SignedInboxNoticeRequest: signedInboxEnvelope(
          '#/components/schemas/InboxNoticeRequestPayload',
        ),
        SignedInboxPageResponse: signedInboxEnvelope('#/components/schemas/InboxPagePayload'),
        SignedInboxNoticeResponse: signedInboxEnvelope('#/components/schemas/InboxNoticePayload'),
        ResourceAvailability: {
          type: 'string',
          enum: ['withdrawn', 'restoring', 'available', 'partial', 'missing'],
          description:
            '由各項的資源狀態彙總（案件層級為每一筆作品 pin 與沒有任何 pin 的內容，收件匣為這位上傳者的各內容 CID），依序判定：有 withdrawn 為 withdrawn；有 restoring 為 restoring；全部 restored 為 available；沒有任何 restored 為 missing；其餘為 partial。',
        },
        CidResourceStatus: {
          type: 'string',
          enum: ['withdrawn', 'restoring', 'restored', 'absent', 'unrestorable'],
          description:
            'withdrawn：下架時已停止供應，案件處於下架狀態。restoring：法律阻擋已解除，re-pin 待完成並自動重試。restored：已恢復供應（re-pin 完成，或 Cluster 已有該 CID 的 pin 記錄）。absent：本機沒有完整內容或內容不合格，不由本 provider 恢復。unrestorable：案卷沒有留下完整的 pin metadata、保存它的請求全部取消，或作品在治理黑名單上，不自動恢復。',
        },
        PublicNoticeStatus: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'type', 'status'],
          properties: {
            id: { type: 'string' },
            type: { type: 'string', enum: ['notice', 'counter-notice'] },
            status: { $ref: '#/components/schemas/Status' },
            waitingPeriodEndDate: { type: 'integer' },
            resourceAvailability: {
              $ref: '#/components/schemas/ResourceAvailability',
              description: '只有已開始下架的 notice 帶這個欄位',
            },
          },
        },
        ProviderDmcaInboxSummary: {
          type: 'object',
          additionalProperties: false,
          required: [
            'noticeId',
            'legalStatus',
            'resourceAvailability',
            'cidCount',
            'resourceCounts',
            'litigationHold',
            'updatedAt',
          ],
          properties: {
            noticeId: NOTICE_ID_SCHEMA,
            legalStatus: { $ref: '#/components/schemas/Status' },
            resourceAvailability: {
              $ref: '#/components/schemas/ResourceAvailability',
              description: '由屬於這位上傳者的內容 CID 的資源狀態彙總',
            },
            cidCount: {
              type: 'integer',
              minimum: 1,
              maximum: CONTENT_ITEMS_MAX,
              description: '案件中這位上傳者有作品 pin 的內容 CID 數',
            },
            resourceCounts: {
              type: 'object',
              additionalProperties: false,
              required: ['withdrawn', 'restoring', 'restored', 'absent', 'unrestorable'],
              description:
                '這位上傳者的內容 CID 在各資源狀態的數量，狀態只由這位上傳者自己的 pin 算出；總和等於 cidCount',
              properties: {
                withdrawn: { type: 'integer', minimum: 0 },
                restoring: { type: 'integer', minimum: 0 },
                restored: { type: 'integer', minimum: 0 },
                absent: { type: 'integer', minimum: 0 },
                unrestorable: { type: 'integer', minimum: 0 },
              },
            },
            waitingPeriodEndDate: {
              type: 'integer',
              description: '反通知等待期的期限；沒有時省略',
            },
            litigationHold: { type: 'boolean' },
            updatedAt: { $ref: '#/components/schemas/InboxUpdatedAt' },
          },
        },
        ProviderDmcaInboxEntry: {
          type: 'object',
          additionalProperties: false,
          required: [
            'noticeId',
            'affectedCIDs',
            'legalStatus',
            'resourceAvailability',
            'resourceByCid',
            'litigationHold',
            'updatedAt',
          ],
          properties: {
            noticeId: NOTICE_ID_SCHEMA,
            affectedCIDs: {
              type: 'array',
              minItems: 1,
              maxItems: CONTENT_ITEMS_MAX,
              items: { type: 'string', minLength: 1, maxLength: CID_STRING_MAX_CHARS },
              description:
                '案件中這位上傳者有作品 pin 的內容 CID（CIDv1 canonical base32），依案件順序',
            },
            legalStatus: { $ref: '#/components/schemas/Status' },
            resourceAvailability: { $ref: '#/components/schemas/ResourceAvailability' },
            resourceByCid: {
              type: 'object',
              description: '鍵與 affectedCIDs 相同',
              additionalProperties: { $ref: '#/components/schemas/CidResourceStatus' },
            },
            waitingPeriodEndDate: {
              type: 'integer',
              description: '反通知等待期的期限；沒有時省略',
            },
            litigationHold: { type: 'boolean' },
            updatedAt: { $ref: '#/components/schemas/InboxUpdatedAt' },
          },
        },
        InboxUpdatedAt: {
          type: 'integer',
          description:
            '這位上傳者可見內容最後一次改變的時刻（Unix ms）：案件的法律狀態、訴訟保留或 waitingPeriodEndDate 改變的時刻，與這位上傳者各筆作品 pin 的資源狀態改變的時刻中最晚者；恢復嘗試之後資源狀態不變時不改變。',
        },
        Status: {
          type: 'string',
          enum: [
            'pending-email-confirm',
            'pending-identity-review',
            'received',
            'taken_down',
            'rejected_by_admin',
            'restored_after_counter',
          ],
        },
      },
    },
  } as const;
}
