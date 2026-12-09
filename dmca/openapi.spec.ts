import { afterEach, describe, expect, it } from 'vitest';
import { DMCA_CID_INPUT_MAX_CHARS } from './cid';
import { cleanupAll, makeService, TEST_OBSERVATION, validNotice } from './dmca.test-support';
import * as Limits from './limits';
import { dmcaOpenApiDocument } from './openapi';
import {
  COPYRIGHTED_WORK_TYPES,
  INFRINGING_CONTENT_TYPES,
  type CopyrightedWork,
  type DMCANotice,
  type InfringingContentItem,
} from './types';

afterEach(async () => {
  await cleanupAll();
});

/** 型別上每個鍵是必填或可選。 */
type KeyPresence<T> = {
  [K in keyof T]-?: Partial<Pick<T, K>> extends Pick<T, K> ? 'optional' : 'required';
};

/** 通知表單的鍵（ipAddress 與 userAgent 由伺服器填入，不在表單上）。 */
const NOTICE_KEYS: Omit<KeyPresence<DMCANotice>, 'ipAddress' | 'userAgent'> = {
  claimantName: 'required',
  claimantEmail: 'required',
  claimantPhone: 'required',
  claimantAddress: 'required',
  claimantOrganization: 'optional',
  isAuthorizedAgent: 'required',
  agentName: 'optional',
  agentRelationship: 'optional',
  copyrightedWork: 'required',
  infringingContent: 'required',
  goodFaithStatement: 'required',
  perjuryStatement: 'required',
  signature: 'required',
  signatureDate: 'required',
  submittedAt: 'required',
};
const WORK_KEYS: KeyPresence<CopyrightedWork> = {
  title: 'required',
  type: 'required',
  registrationNumber: 'optional',
  descriptionOfWork: 'required',
  dateOfFirstPublication: 'optional',
};
const ITEM_KEYS: KeyPresence<InfringingContentItem> = {
  type: 'required',
  cid: 'required',
  url: 'required',
  creatorPeerId: 'optional',
  description: 'required',
};

/** schema 的寬鬆檢視，供逐欄比對。 */
interface LooseSchema {
  readonly additionalProperties?: boolean;
  readonly required?: readonly string[];
  readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

function requiredKeys(keys: Readonly<Record<string, 'required' | 'optional'>>): string[] {
  return Object.entries(keys)
    .filter(([, presence]) => presence === 'required')
    .map(([key]) => key);
}

function noticeSchemas() {
  const notice = dmcaOpenApiDocument().components.schemas.DMCANotice as unknown as LooseSchema;
  const work = notice.properties['copyrightedWork'] as unknown as LooseSchema;
  const items = notice.properties['infringingContent'] as { readonly items: unknown };
  return { notice, work, item: items.items as LooseSchema };
}

describe('DMCA OpenAPI document', () => {
  it('描述受保護管理面、Bearer token、分頁、詳情與 409 狀態轉移', () => {
    const document = dmcaOpenApiDocument();
    expect(document.openapi).toBe('3.1.0');
    expect(document.components.securitySchemes.adminBearer).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    expect(document.paths['/api/dmca/admin/notices'].get.security).toEqual([{ adminBearer: [] }]);
    expect(document.paths['/api/dmca/admin/notices/{id}'].get).toBeDefined();
    expect(
      document.paths['/api/dmca/admin/notice/{id}/decision'].post.responses['409'],
    ).toBeDefined();
  });

  it('notice 收件描述服務自動 pin 內容的 422 與 pin 記錄無法查詢的 503', () => {
    const responses = dmcaOpenApiDocument().paths['/api/dmca/notice'].post.responses;
    expect(responses['422'].description).toContain('service_managed_content');
    expect(responses['503'].description).toContain('content_check_unavailable');
  });

  it('描述唯一的 authenticated signed inbox 契約，且不宣稱集中營運 provider', () => {
    const document = dmcaOpenApiDocument();
    expect(document.paths['/api/dmca/inbox'].post.requestBody).toBeDefined();
    expect(document.paths['/api/dmca/inbox'].post.responses['200']).toBeDefined();
    expect(document.info.description).not.toContain('集中營運部署');
    expect(JSON.stringify(document.paths['/api/dmca/inbox'])).not.toMatch(
      /claimantEmail|uploaderEmail|claimantAddress|uploaderAddress/,
    );
  });

  it('反通知 schema 明列兩種提交模式、完整法律欄位並拒絕未知鍵', () => {
    const document = dmcaOpenApiDocument();
    const request = document.paths['/api/dmca/counter-notice'].post.requestBody;
    expect(request).toBeDefined();
    const serialized = JSON.stringify({ request, schemas: document.components.schemas });
    expect(serialized).toContain('signed-uploader');
    expect(serialized).toContain('manual-review');
    expect(serialized).toContain('goodFaithMistakeOrMisidentification');
    expect(serialized).toContain('federalDistrict');
    expect(serialized).toContain('acceptsServiceFromClaimant');
    expect(serialized).not.toContain('uploaderPeerId');
    expect(serialized).toContain('additionalProperties');
  });

  it('反通知與通知的 400 描述列出 invalid_body 與 invalid_json', () => {
    const document = dmcaOpenApiDocument();
    for (const path of ['/api/dmca/notice', '/api/dmca/counter-notice'] as const) {
      const description = document.paths[path].post.responses['400'].description;
      expect(description, path).toContain('invalid_body');
      expect(description, path).toContain('invalid_json');
    }
  });
});

describe('DMCANotice schema', () => {
  it('必填鍵與可選鍵和通知型別一致，三層都不接受未定義的鍵', () => {
    const { notice, work, item } = noticeSchemas();
    for (const [label, schema, keys] of [
      ['notice', notice, NOTICE_KEYS],
      ['copyrightedWork', work, WORK_KEYS],
      ['infringingContent', item, ITEM_KEYS],
    ] as const) {
      expect(schema.additionalProperties, label).toBe(false);
      expect([...schema.required!].sort(), label).toEqual(requiredKeys(keys).sort());
      expect(Object.keys(schema.properties).sort(), label).toEqual(Object.keys(keys).sort());
    }
    expect(notice.required).toEqual(
      expect.not.arrayContaining(['claimantOrganization', 'agentName', 'agentRelationship']),
    );
    expect(notice.properties).not.toHaveProperty('ipAddress');
    expect(notice.properties).not.toHaveProperty('userAgent');
  });

  it('各文字欄位的上限等於收件驗證的上限常數與預期數值', () => {
    const { notice, work, item } = noticeSchemas();
    const expected: readonly (readonly [LooseSchema, string, number, number])[] = [
      [notice, 'claimantName', Limits.PERSON_NAME_MAX_CHARS, 200],
      [notice, 'claimantEmail', Limits.EMAIL_MAX_CHARS, 320],
      [notice, 'claimantPhone', Limits.PHONE_MAX_CHARS, 100],
      [notice, 'claimantAddress', Limits.POSTAL_ADDRESS_MAX_CHARS, 2000],
      [notice, 'claimantOrganization', Limits.PERSON_NAME_MAX_CHARS, 200],
      [notice, 'agentName', Limits.PERSON_NAME_MAX_CHARS, 200],
      [notice, 'agentRelationship', Limits.AGENT_RELATIONSHIP_MAX_CHARS, 500],
      [notice, 'signature', Limits.SIGNATURE_MAX_CHARS, 200],
      [notice, 'signatureDate', Limits.SIGNATURE_DATE_MAX_CHARS, 32],
      [work, 'title', Limits.WORK_TITLE_MAX_CHARS, 500],
      [work, 'registrationNumber', Limits.WORK_REGISTRATION_NUMBER_MAX_CHARS, 200],
      [work, 'descriptionOfWork', Limits.WORK_DESCRIPTION_MAX_CHARS, 4000],
      [work, 'dateOfFirstPublication', Limits.WORK_PUBLICATION_DATE_MAX_CHARS, 32],
      [item, 'url', Limits.CONTENT_URL_MAX_CHARS, 2048],
      [item, 'creatorPeerId', Limits.CREATOR_PEER_ID_MAX_CHARS, 128],
      [item, 'description', Limits.CONTENT_DESCRIPTION_MAX_CHARS, 4000],
    ];
    for (const [schema, key, constant, value] of expected) {
      expect(constant, key).toBe(value);
      expect(schema.properties[key], key).toMatchObject({
        type: 'string',
        minLength: 1,
        maxLength: value,
      });
    }
    expect(notice.properties['infringingContent']).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: Limits.CONTENT_ITEMS_MAX,
    });
    expect(Limits.CONTENT_ITEMS_MAX).toBe(100);
  });

  it('enum 與通知型別的常數一致', () => {
    const { work, item } = noticeSchemas();
    expect(work.properties['type']!['enum']).toEqual(COPYRIGHTED_WORK_TYPES);
    expect(work.properties['type']!['enum']).toEqual([
      'character',
      'design',
      'name',
      'logo',
      'music',
      'other',
    ]);
    expect(item.properties['type']!['enum']).toEqual(INFRINGING_CONTENT_TYPES);
    expect(item.properties['type']!['enum']).toEqual(['part', 'track', 'audio', 'creator-profile']);
  });

  it('cid 的長度上限以去除前後空白後的字元數寫在說明中，原始字串不設 maxLength', () => {
    const document = dmcaOpenApiDocument();
    const { item } = noticeSchemas();
    const counterItem = (
      document.components.schemas.CounterNoticePayloadV1.properties.takenDownContent
        .items as unknown as LooseSchema
    ).properties['cid']!;
    expect(DMCA_CID_INPUT_MAX_CHARS).toBe(2049);
    for (const cid of [item.properties['cid']!, counterItem]) {
      expect(cid).toMatchObject({ type: 'string', minLength: 1 });
      expect(cid).not.toHaveProperty('maxLength');
      expect(cid['description']).toContain('去除前後空白後，長度須為 1 至 2049 字元');
    }
  });

  it('claimantEmail 以 pattern 描述形狀，判定與收件驗證一致', async () => {
    const { notice } = noticeSchemas();
    const email = notice.properties['claimantEmail']!;
    expect(email).not.toHaveProperty('format');
    const pattern = new RegExp(email['pattern'] as string, 'u');
    const samples = [
      'claimant@example.org',
      'ä@example.org',
      'a.b+c@mail.example.org',
      'claimant@example',
      'claimant.example.org',
      'claimant name@example.org',
      'a@example.org x',
      'x a@example.org',
      'a@example.org@x',
      'a@@example.org',
    ];
    for (const sample of samples) {
      const service = await makeService();
      const accepted = await service.svc.submitNotice(validNotice(sample), TEST_OBSERVATION).then(
        () => true,
        () => false,
      );
      expect(pattern.test(sample), sample).toBe(accepted);
    }
    expect(pattern.test('claimant@example.org')).toBe(true);
    expect(pattern.test('a@example.org x')).toBe(false);
  });
});
