import { expect } from 'vitest';
import { ruleConformance } from '../scripts/rule-conformance';
import { dmcaTestCid } from './dmca.test-support';
import { inboxEntryOf, inboxSummaryOf } from './inbox-view';
import { aggregateResourceAvailability, resourceAvailabilityOf } from './resource-state';
import type { DmcaCidResourceStatus, DmcaResourceAvailability, NoticeRecord } from './types';

ruleConformance({
  ruleId: 'UGC-R-009',
  layer: 'service',
  contract: 'ugc-r-009-service',
  boundary: aggregateResourceAvailability,
  verify: async ({ invoke }) => {
    const cases: readonly (readonly [DmcaCidResourceStatus[], DmcaResourceAvailability])[] = [
      [['withdrawn', 'restoring', 'restored'], 'withdrawn'],
      [['restoring', 'restored', 'absent'], 'restoring'],
      [['restored', 'restored'], 'available'],
      [['absent', 'unrestorable'], 'missing'],
      [['restored', 'absent'], 'partial'],
      [['restored', 'unrestorable'], 'partial'],
    ];
    for (const [statuses, expected] of cases) {
      expect(await invoke(statuses)).toBe(expected);
    }

    // 案卷沒有資源狀態時沒有可用性。
    expect(
      resourceAvailabilityOf({
        affectedCIDs: [dmcaTestCid('conformance no resource')],
        status: 'received',
        legalStateChangedAt: 1,
      }),
    ).toBe(undefined);

    // 收件匣只以該上傳者的內容彙總：別人的內容為 withdrawn 時，案件是 withdrawn、上傳者看到 available。
    const mine = dmcaTestCid('conformance inbox mine');
    const theirs = dmcaTestCid('conformance inbox theirs');
    const resource = (status: DmcaCidResourceStatus) => ({
      status,
      updatedAt: 10,
      statusChangedAt: 10,
      restoreAttempts: 0,
    });
    const record = {
      _id: '01J00000000000000000000001',
      type: 'notice',
      status: 'restored_after_counter',
      affectedCIDs: [mine, theirs],
      pinsByContent: {
        [mine]: [{ cid: mine, uploader: 'uploader-sample', resource: resource('restored') }],
        [theirs]: [{ cid: theirs, uploader: 'other-sample', resource: resource('withdrawn') }],
      },
      createdAt: 1,
      legalStateChangedAt: 5,
    } as unknown as NoticeRecord;
    expect(resourceAvailabilityOf(record)).toBe('withdrawn');
    expect(inboxSummaryOf(record, 'uploader-sample')?.resourceAvailability).toBe('available');
    expect(inboxEntryOf(record, 'uploader-sample')?.resourceAvailability).toBe('available');
    expect(inboxEntryOf(record, 'other-sample')?.resourceAvailability).toBe('withdrawn');
  },
});
