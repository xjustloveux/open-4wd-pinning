import { describe, expect, it } from 'vitest';
import { DMCA_CID_INPUT_MAX_CHARS } from './cid';
import * as Limits from './limits';
import { COPYRIGHTED_WORK_TYPES, INFRINGING_CONTENT_TYPES } from './types';

/** UTF-8 編碼為 3 位元組的字元寫滿 `chars` 個。 */
const wide = (chars: number): string => '一'.repeat(chars);
const longest = (values: readonly string[]): string =>
  values.reduce((a, b) => (b.length > a.length ? b : a));
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** 每個文字欄位都寫滿、內容項目數取上限的通知。 */
function worstCaseNotice() {
  return {
    claimantName: wide(Limits.PERSON_NAME_MAX_CHARS),
    claimantEmail: wide(Limits.EMAIL_MAX_CHARS),
    claimantPhone: wide(Limits.PHONE_MAX_CHARS),
    claimantAddress: wide(Limits.POSTAL_ADDRESS_MAX_CHARS),
    claimantOrganization: wide(Limits.PERSON_NAME_MAX_CHARS),
    isAuthorizedAgent: false,
    agentName: wide(Limits.PERSON_NAME_MAX_CHARS),
    agentRelationship: wide(Limits.AGENT_RELATIONSHIP_MAX_CHARS),
    copyrightedWork: {
      title: wide(Limits.WORK_TITLE_MAX_CHARS),
      type: longest(COPYRIGHTED_WORK_TYPES),
      descriptionOfWork: wide(Limits.WORK_DESCRIPTION_MAX_CHARS),
      registrationNumber: wide(Limits.WORK_REGISTRATION_NUMBER_MAX_CHARS),
      dateOfFirstPublication: wide(Limits.WORK_PUBLICATION_DATE_MAX_CHARS),
    },
    infringingContent: Array.from({ length: Limits.CONTENT_ITEMS_MAX }, () => ({
      type: longest(INFRINGING_CONTENT_TYPES),
      cid: 'b'.repeat(DMCA_CID_INPUT_MAX_CHARS),
      url: wide(Limits.CONTENT_URL_MAX_CHARS),
      description: wide(Limits.CONTENT_DESCRIPTION_MAX_CHARS),
      creatorPeerId: wide(Limits.CREATOR_PEER_ID_MAX_CHARS),
    })),
    goodFaithStatement: true,
    perjuryStatement: true,
    signature: wide(Limits.SIGNATURE_MAX_CHARS),
    signatureDate: wide(Limits.SIGNATURE_DATE_MAX_CHARS),
    submittedAt: Number.MAX_SAFE_INTEGER,
  };
}

/** 每個文字欄位都寫滿、內容項目數取上限的反通知。 */
function worstCaseCounter() {
  return {
    schemaVersion: 1,
    uploaderName: wide(Limits.PERSON_NAME_MAX_CHARS),
    uploaderEmail: wide(Limits.EMAIL_MAX_CHARS),
    uploaderPhone: wide(Limits.PHONE_MAX_CHARS),
    uploaderAddress: wide(Limits.POSTAL_ADDRESS_MAX_CHARS),
    originalNoticeId: wide(Limits.ORIGINAL_NOTICE_ID_MAX_CHARS),
    takenDownContent: Array.from({ length: Limits.CONTENT_ITEMS_MAX }, () => ({
      cid: 'b'.repeat(DMCA_CID_INPUT_MAX_CHARS),
      url: wide(Limits.CONTENT_URL_MAX_CHARS),
      description: wide(Limits.CONTENT_DESCRIPTION_MAX_CHARS),
    })),
    goodFaithMistakeOrMisidentification: true,
    perjuryStatement: true,
    federalDistrict: wide(Limits.FEDERAL_DISTRICT_MAX_CHARS),
    acceptsServiceFromClaimant: true,
    signature: wide(Limits.SIGNATURE_MAX_CHARS),
    signatureDate: wide(Limits.SIGNATURE_DATE_MAX_CHARS),
    submittedAt: Number.MAX_SAFE_INTEGER,
  };
}

describe('DMCA 表單欄位上限與請求本體上限', () => {
  it('每個欄位以每字 3 位元組寫滿、項目數取上限的通知 JSON 不超過本體上限', () => {
    expect(jsonBytes(worstCaseNotice())).toBeLessThanOrEqual(Limits.FORM_REQUEST_MAX_BYTES);
  });

  it('同樣寫滿的反通知，以 manual-review 或 signed-uploader 外層送出時都不超過本體上限', () => {
    const payload = worstCaseCounter();
    expect(jsonBytes({ mode: 'manual-review', payload })).toBeLessThanOrEqual(
      Limits.FORM_REQUEST_MAX_BYTES,
    );
    expect(
      jsonBytes({
        mode: 'signed-uploader',
        signed: {
          payload,
          timestamp: Number.MAX_SAFE_INTEGER,
          nonceHex: '0'.repeat(32),
          signer: wide(Limits.CREATOR_PEER_ID_MAX_CHARS),
          signatureHex: '0'.repeat(128),
        },
      }),
    ).toBeLessThanOrEqual(Limits.FORM_REQUEST_MAX_BYTES);
  });
});
