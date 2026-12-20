import { expect } from 'vitest';
import { ruleConformance } from '../scripts/rule-conformance';
import { dmcaTestCid } from './dmca.test-support';
import { DmcaTakedownSet } from './takedown-set';
import type { DmcaNoticeStatus, DmcaRecordType, NoticeRecord } from './types';

function record(
  id: string,
  type: DmcaRecordType,
  status: DmcaNoticeStatus,
  affectedCIDs: string[],
): NoticeRecord {
  return { _id: id, type, status, affectedCIDs } as unknown as NoticeRecord;
}

const set = new DmcaTakedownSet();
const rebuild: (records: Iterable<NoticeRecord>) => void = set.replaceAll.bind(set);

ruleConformance({
  ruleId: 'UGC-R-007',
  layer: 'service',
  contract: 'ugc-r-007-service',
  boundary: rebuild,
  verify: async ({ invoke }) => {
    const cases: readonly (readonly [DmcaRecordType, DmcaNoticeStatus, boolean])[] = [
      ['notice', 'pending-email-confirm', false],
      ['notice', 'received', true],
      ['notice', 'taken_down', true],
      ['notice', 'rejected_by_admin', false],
      ['notice', 'restored_after_counter', false],
      ['counter-notice', 'pending-identity-review', false],
      ['counter-notice', 'received', false],
      ['counter-notice', 'rejected_by_admin', false],
    ];
    const records = cases.map(([type, status], index) =>
      record(`case-${index}`, type, status, [
        dmcaTestCid(`conformance ${type} ${status} first`),
        dmcaTestCid(`conformance ${type} ${status} second`),
      ]),
    );
    await invoke(records);

    for (const [index, [, , blocks]] of cases.entries()) {
      for (const cid of records[index]?.affectedCIDs ?? []) {
        expect(set.isTakenDown(cid)).toBe(blocks);
      }
    }
    expect(set.takenDownCids()).toHaveLength(4);
  },
});
