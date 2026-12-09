import { base58btc } from 'multiformats/bases/base58';
import { CID } from 'multiformats/cid';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalTestCid,
  cidV0Spelling,
  equivalentCidSpellings,
  unusableCidStrings,
} from '../scripts/cid-spellings.test-support';
import {
  cleanupAll,
  dmcaTestCid,
  makeService,
  TEST_OBSERVATION,
  validCounter,
  validNotice,
  type MadeService,
} from './dmca.test-support';
import { DmcaInvalidCounterNoticeError, DmcaInvalidNoticeError } from './service';
import type { DMCACounterNoticeV1, DMCANotice } from './types';

afterEach(async () => {
  await cleanupAll();
});

type Mutation = (notice: Record<string, unknown>) => unknown;

/** 以淺層副本改寫 validNotice 的一個欄位。 */
const withField =
  (key: string, value: unknown): Mutation =>
  (notice) => ({ ...notice, [key]: value });

/** 刪掉 validNotice 的一個欄位。 */
const withoutField =
  (key: string): Mutation =>
  (notice) =>
    Object.fromEntries(Object.entries(notice).filter(([name]) => name !== key));

/** 改寫 copyrightedWork 的內容。 */
const withWork =
  (change: (work: Record<string, unknown>) => unknown): Mutation =>
  (notice) => ({
    ...notice,
    copyrightedWork: change({ ...(notice['copyrightedWork'] as Record<string, unknown>) }),
  });

/** 改寫 infringingContent 第一項的內容。 */
const withItem =
  (change: (item: Record<string, unknown>) => unknown): Mutation =>
  (notice) => ({
    ...notice,
    infringingContent: [
      change({ ...(notice['infringingContent'] as Record<string, unknown>[])[0]! }),
    ],
  });

/** n 項 CID 互不相同的 infringingContent。 */
const items = (count: number) =>
  Array.from({ length: count }, (_, index) => {
    const cid = dmcaTestCid(`item ${index}`);
    return { type: 'part', cid, url: `https://example.org/part/${cid}`, description: 'item' };
  });

const REQUIRED_KEYS = [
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
] as const;

const INVALID_NOTICES: readonly (readonly [string, Mutation])[] = [
  ['頂層是陣列', (notice) => [notice]],
  ['頂層是 null', () => null],
  ['頂層是字串', () => 'notice'],
  ['頂層不是 plain object', (notice) => Object.assign(new Map(), notice)],
  ...REQUIRED_KEYS.map((key) => [`缺少 ${key}`, withoutField(key)] as const),
  ['多出未定義的鍵', withField('unexpected', 'value')],
  ['自帶 ipAddress', withField('ipAddress', '198.51.100.1')],
  ['自帶 userAgent', withField('userAgent', 'client-agent')],
  ['claimantName 為空', withField('claimantName', '')],
  ['claimantName 有前後空白', withField('claimantName', ' Claimant Person')],
  ['claimantName 超過 200 字', withField('claimantName', 'n'.repeat(201))],
  ['claimantName 不是字串', withField('claimantName', 42)],
  ['claimantEmail 不是 email 形狀', withField('claimantEmail', 'claimant.example.org')],
  ['claimantEmail 網域沒有點', withField('claimantEmail', 'claimant@example')],
  ['claimantEmail 含空白', withField('claimantEmail', 'claimant name@example.org')],
  ['claimantEmail 尾端夾空白與多餘字元', withField('claimantEmail', 'a@example.org x')],
  ['claimantEmail 開頭夾多餘字元與空白', withField('claimantEmail', 'x a@example.org')],
  ['claimantEmail 尾端多出 @ 段', withField('claimantEmail', 'a@example.org@x')],
  ['claimantEmail 開頭多出 @ 段', withField('claimantEmail', 'x@a@example.org')],
  ['claimantEmail 超過 320 字', withField('claimantEmail', `${'a'.repeat(309)}@example.org`)],
  ['claimantPhone 超過 100 字', withField('claimantPhone', '1'.repeat(101))],
  ['claimantAddress 超過 2000 字', withField('claimantAddress', 'a'.repeat(2001))],
  ['claimantOrganization 超過 200 字', withField('claimantOrganization', 'o'.repeat(201))],
  ['claimantOrganization 為空', withField('claimantOrganization', '')],
  ['agentName 超過 200 字', withField('agentName', 'a'.repeat(201))],
  ['agentRelationship 超過 500 字', withField('agentRelationship', 'r'.repeat(501))],
  ['isAuthorizedAgent 是字串', withField('isAuthorizedAgent', 'false')],
  ['isAuthorizedAgent 是 0', withField('isAuthorizedAgent', 0)],
  [
    'isAuthorizedAgent 是字串而代理人兩欄齊全',
    (notice) => ({
      ...notice,
      isAuthorizedAgent: 'true',
      agentName: 'Agent Person',
      agentRelationship: 'Counsel',
    }),
  ],
  ['isAuthorizedAgent 為 true 而缺代理人兩欄', withField('isAuthorizedAgent', true)],
  [
    'isAuthorizedAgent 為 true 而缺 agentRelationship',
    (notice) => ({ ...notice, isAuthorizedAgent: true, agentName: 'Agent Person' }),
  ],
  [
    'isAuthorizedAgent 為 true 而缺 agentName',
    (notice) => ({ ...notice, isAuthorizedAgent: true, agentRelationship: 'Counsel' }),
  ],
  ['copyrightedWork 不是物件', withField('copyrightedWork', 'work')],
  ['copyrightedWork 是陣列', (notice) => ({ ...notice, copyrightedWork: [] })],
  ['copyrightedWork 不是 plain object', withWork((work) => Object.assign(new Map(), work))],
  ['copyrightedWork 多出鍵', withWork((work) => ({ ...work, extra: 'x' }))],
  [
    'copyrightedWork 缺 title',
    withWork(({ title, ...rest }) => {
      void title;
      return rest;
    }),
  ],
  ['copyrightedWork.title 超過 500 字', withWork((work) => ({ ...work, title: 't'.repeat(501) }))],
  ['copyrightedWork.type 不在枚舉內', withWork((work) => ({ ...work, type: 'painting' }))],
  [
    'copyrightedWork.descriptionOfWork 超過 4000 字',
    withWork((work) => ({ ...work, descriptionOfWork: 'd'.repeat(4001) })),
  ],
  [
    'copyrightedWork.registrationNumber 超過 200 字',
    withWork((work) => ({ ...work, registrationNumber: 'r'.repeat(201) })),
  ],
  [
    'copyrightedWork.dateOfFirstPublication 超過 32 字',
    withWork((work) => ({ ...work, dateOfFirstPublication: '2'.repeat(33) })),
  ],
  ['infringingContent 不是陣列', withField('infringingContent', { type: 'part' })],
  ['infringingContent 為空陣列', withField('infringingContent', [])],
  ['infringingContent 超過 100 項', withField('infringingContent', items(101))],
  ['infringingContent 的項目不是物件', withField('infringingContent', ['item'])],
  ['infringingContent 的項目不是 plain object', withItem((item) => Object.assign(new Map(), item))],
  ['infringingContent 的項目多出鍵', withItem((item) => ({ ...item, extra: 'x' }))],
  [
    'infringingContent 的項目缺 description',
    withItem(({ description, ...rest }) => {
      void description;
      return rest;
    }),
  ],
  ['infringingContent.type 不在枚舉內', withItem((item) => ({ ...item, type: 'model' }))],
  [
    'infringingContent.url 不是 http(s)',
    withItem((item) => ({ ...item, url: 'ftp://example.org/part' })),
  ],
  ['infringingContent.url 無法解析', withItem((item) => ({ ...item, url: 'not a url' }))],
  [
    'infringingContent.url 超過 2048 字',
    withItem((item) => ({ ...item, url: `https://example.org/${'p'.repeat(2029)}` })),
  ],
  [
    'infringingContent.creatorPeerId 超過 128 字',
    withItem((item) => ({ ...item, creatorPeerId: 'p'.repeat(129) })),
  ],
  [
    'infringingContent.description 超過 4000 字',
    withItem((item) => ({ ...item, description: 'd'.repeat(4001) })),
  ],
  ['goodFaithStatement 不是 true', withField('goodFaithStatement', false)],
  ['perjuryStatement 不是 true', withField('perjuryStatement', 'true')],
  ['signature 超過 200 字', withField('signature', 's'.repeat(201))],
  ['signatureDate 超過 32 字', withField('signatureDate', '2'.repeat(33))],
  ['submittedAt 為負數', withField('submittedAt', -1)],
  ['submittedAt 不是整數', withField('submittedAt', 1.5)],
  ['submittedAt 超過安全整數', withField('submittedAt', Number.MAX_SAFE_INTEGER + 1)],
  ['submittedAt 是字串', withField('submittedAt', '1700000000000')],
];

/** 斷言提交被拒、沒有入庫也沒有寄信。 */
async function expectRejected(service: MadeService, raw: unknown, label: string): Promise<void> {
  await expect(service.svc.submitNotice(raw, TEST_OBSERVATION), label).rejects.toBeInstanceOf(
    DmcaInvalidNoticeError,
  );
  expect(await service.store.list(), label).toEqual([]);
  expect(service.mail.log, label).toEqual([]);
}

/** 只列出一個 CID 的通知。 */
function noticeWithCid(cid: string): DMCANotice {
  const notice = validNotice();
  notice.infringingContent = [
    { type: 'part', cid, url: 'https://example.org/part/listed', description: 'infringing part' },
  ];
  return notice;
}

describe('DMCA 通知的收件驗證', () => {
  it('validNotice 本身可受理，存放的內容加上伺服器觀測值', async () => {
    const { svc, store } = await makeService();
    const notice = validNotice();
    const { noticeId } = await svc.submitNotice(notice, TEST_OBSERVATION);
    expect((await store.get(noticeId))?.payload).toEqual({ ...notice, ...TEST_OBSERVATION });
  });

  it.each(INVALID_NOTICES)(
    '%s：拋 DmcaInvalidNoticeError，不入庫、不寄信',
    async (label, mutate) => {
      const service = await makeService();
      await expectRejected(
        service,
        mutate(validNotice() as unknown as Record<string, unknown>),
        label,
      );
    },
  );

  it('各欄位等於上限、可選欄位齊全且有代理人時受理', async () => {
    const { svc, store } = await makeService();
    const notice: DMCANotice = {
      claimantName: 'n'.repeat(200),
      claimantEmail: `${'a'.repeat(308)}@example.org`,
      claimantPhone: '1'.repeat(100),
      claimantAddress: 'a'.repeat(2000),
      claimantOrganization: 'o'.repeat(200),
      isAuthorizedAgent: true,
      agentName: 'a'.repeat(200),
      agentRelationship: 'r'.repeat(500),
      copyrightedWork: {
        title: 't'.repeat(500),
        type: 'music',
        registrationNumber: 'r'.repeat(200),
        descriptionOfWork: 'd'.repeat(4000),
        dateOfFirstPublication: '2'.repeat(32),
      },
      infringingContent: [
        {
          type: 'creator-profile',
          cid: dmcaTestCid('upper bound'),
          url: `http://example.org/${'p'.repeat(2029)}`,
          creatorPeerId: 'p'.repeat(128),
          description: 'd'.repeat(4000),
        },
        ...items(99).map((item) => ({ ...item, type: 'audio' as const })),
      ],
      goodFaithStatement: true,
      perjuryStatement: true,
      signature: 's'.repeat(200),
      signatureDate: '2'.repeat(32),
      submittedAt: 0,
    };
    expect(notice.claimantEmail).toHaveLength(320);
    expect(notice.infringingContent[0]!.url).toHaveLength(2048);
    const { noticeId } = await svc.submitNotice(notice, {});
    expect((await store.get(noticeId))?.payload).toEqual(notice);
  });
});

describe('DMCA 表單 CID 的正規化', () => {
  const canonical = dmcaTestCid('normalized');

  it.each(equivalentCidSpellings(canonical))(
    '通知的 cid 以 %s 寫成時存放 canonical base32',
    async (_label, spelling) => {
      const { svc, store } = await makeService();
      const { noticeId } = await svc.submitNotice(noticeWithCid(spelling), TEST_OBSERVATION);
      const record = await store.get(noticeId);
      expect(record?.affectedCIDs).toEqual([canonical]);
      expect(record?.publicView.cidsAffected).toEqual([canonical]);
      expect((record?.payload as DMCANotice).infringingContent[0]!.cid).toBe(canonical);
    },
  );

  it('CIDv0（Qm…）轉成 CIDv1 dag-pb 的 bafybei… 字串', async () => {
    const dagPb = canonicalTestCid('dag-pb root', 'dag-pb');
    const cidV0 = cidV0Spelling(dagPb);
    expect(cidV0.startsWith('Qm')).toBe(true);
    expect(dagPb.startsWith('bafybei')).toBe(true);
    for (const spelling of [cidV0, ` ${cidV0} `, `z${cidV0}`]) {
      const { svc, store } = await makeService();
      const { noticeId } = await svc.submitNotice(noticeWithCid(spelling), TEST_OBSERVATION);
      expect((await store.get(noticeId))?.affectedCIDs, spelling).toEqual([dagPb]);
    }
  });

  it.each([
    ...unusableCidStrings(canonical),
    ['無法解析的字串', 'not-a-cid'],
    ['未知 multibase 前綴', `x${canonical.slice(1)}`],
    ['Q 開頭但不是 CIDv0', `Q${'1'.repeat(45)}`],
    ['不是字串', 42],
  ] as const)('通知的 cid 為%s時拒收，不入庫、不寄信', async (label, cid) => {
    const service = await makeService();
    await expectRejected(service, noticeWithCid(cid as string), label);
  });

  it('同一張通知的 cid 正規化後重複時拒收', async () => {
    const service = await makeService();
    const notice = validNotice();
    notice.infringingContent = [canonical, base58btcSpelling(canonical)].map((cid) => ({
      type: 'part',
      cid,
      url: 'https://example.org/part/listed',
      description: 'infringing part',
    }));
    await expectRejected(service, notice, 'duplicate');
  });

  it('下架、公開檢視、上傳者與 pin metadata 的鍵、恢復與收件匣都用正規化後的值', async () => {
    const { svc, store, executor, mail, clock } = await makeService();
    executor.uploaderPeerIds.set(canonical, 'uploader-peer');
    executor.pinMetadataByCid.set(canonical, {
      category: 'part',
      signer: 'uploader-peer',
      source: 'api',
      logicalSizeBytes: 10,
      physicalSizeBytes: 10,
    });
    const askedRestore: string[] = [];
    const restore = executor.restore.bind(executor);
    executor.restore = async (cid, metadata, isBlockedByOthers) => {
      askedRestore.push(cid);
      return restore(cid, metadata, isBlockedByOthers);
    };
    const { noticeId } = await svc.submitNotice(
      noticeWithCid(` ${base58btcSpelling(canonical)} `),
      TEST_OBSERVATION,
    );
    await svc.confirmEmail(mail.lastConfirmToken());

    const record = await store.get(noticeId);
    expect(executor.unpinned).toEqual([canonical]);
    expect(record?.uploaderByCid).toEqual({ [canonical]: 'uploader-peer' });
    expect(Object.keys(record?.pinMetadataByCid ?? {})).toEqual([canonical]);
    expect(record?.publicView.cidsAffected).toEqual([canonical]);
    expect(Object.keys(record?.resourceByCid ?? {})).toEqual([canonical]);
    const entry = await svc.uploaderInboxNotice('uploader-peer', noticeId);
    expect(entry?.affectedCIDs).toEqual([canonical]);
    expect(entry?.resourceByCid).toEqual({ [canonical]: 'withdrawn' });

    await svc.adminDecide(noticeId, 'restore', 'notice withdrawn');
    await svc.retryDueRestores(clock.now());
    expect(askedRestore).toEqual([canonical]);
    expect(executor.repinned).toEqual([canonical]);
  });
});

/** canonical base32 字串的 base58btc 寫法。 */
function base58btcSpelling(cid: string): string {
  return CID.parse(cid).toString(base58btc);
}

describe('DMCA 反通知 CID 的正規化', () => {
  const canonical = dmcaTestCid('counter normalized');

  /** 已下架、上傳者為 uploader-peer 的原通知。 */
  async function takenDownNotice() {
    const service = await makeService();
    service.executor.uploaderPeerIds.set(canonical, 'uploader-peer');
    const { noticeId } = await service.svc.submitNotice(noticeWithCid(canonical), TEST_OBSERVATION);
    await service.svc.confirmEmail(service.mail.lastConfirmToken());
    return { ...service, noticeId };
  }

  /** takenDownContent 只有一項、cid 為指定寫法的反通知。 */
  const counterWithCids = (noticeId: string, cids: readonly string[]): DMCACounterNoticeV1 => ({
    ...validCounter(noticeId, []),
    takenDownContent: cids.map((cid) => ({
      cid,
      url: 'https://example.org/part/listed',
      description: 'my content',
    })),
  });

  it.each(equivalentCidSpellings(canonical))(
    '人工覆核模式的 cid 以 %s 寫成時存放 canonical base32',
    async (_label, spelling) => {
      const { svc, store, noticeId } = await takenDownNotice();
      const { counterNoticeId } = await svc.submitCounter({
        mode: 'manual-review',
        payload: counterWithCids(noticeId, [spelling]),
      });
      const payload = (await store.get(counterNoticeId))?.payload as DMCACounterNoticeV1;
      expect(payload.takenDownContent.map(({ cid }) => cid)).toEqual([canonical]);
    },
  );

  it('簽章模式的 cid 存放 canonical base32，寄給原申訴人的信件內容也用它', async () => {
    const { svc, store, mail, noticeId } = await takenDownNotice();
    const spelling = base58btcSpelling(canonical);
    // 簽章由路由驗證；service 收到的 signer 是路由驗過的簽署者。
    const { counterNoticeId } = await svc.submitCounter(
      {
        mode: 'signed-uploader',
        signed: {
          payload: counterWithCids(noticeId, [spelling]),
          timestamp: Date.now(),
          nonceHex: '00'.repeat(16),
          signer: 'uploader-peer',
          signatureHex: '00'.repeat(64),
        },
      },
      'uploader-peer',
    );
    const record = await store.get(counterNoticeId);
    expect(record?.counterIdentityStatus).toBe('verified-uploader-signature');
    expect((record?.payload as DMCACounterNoticeV1).takenDownContent.map(({ cid }) => cid)).toEqual(
      [canonical],
    );
    const delivered = mail.log.find(({ subject }) => subject === 'DMCA counter-notice received');
    expect(delivered?.text).toContain(`CID: ${canonical}`);
    expect(delivered?.text).not.toContain(spelling);
  });

  it.each([...unusableCidStrings(canonical), ['無法解析的字串', 'not-a-cid']] as const)(
    '反通知的 cid 為%s時拒收',
    async (label, cid) => {
      const { svc, store, noticeId } = await takenDownNotice();
      const before = await store.list();
      await expect(
        svc.submitCounter({ mode: 'manual-review', payload: counterWithCids(noticeId, [cid]) }),
        label,
      ).rejects.toBeInstanceOf(DmcaInvalidCounterNoticeError);
      expect(await store.list()).toEqual(before);
    },
  );

  it('同一張反通知的 cid 正規化後重複時拒收', async () => {
    const { svc, noticeId } = await takenDownNotice();
    await expect(
      svc.submitCounter({
        mode: 'manual-review',
        payload: counterWithCids(noticeId, [canonical, base58btcSpelling(canonical)]),
      }),
    ).rejects.toBeInstanceOf(DmcaInvalidCounterNoticeError);
  });
});
