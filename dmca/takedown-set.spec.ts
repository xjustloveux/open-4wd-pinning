import { describe, expect, it } from 'vitest';
import { dmcaTestCid } from './dmca.test-support';
import { DmcaTakedownSet, isBlockingTakedown } from './takedown-set';
import type { DmcaNoticeStatus, DmcaRecordType, NoticeRecord } from './types';

const SHARED = dmcaTestCid('set shared');
const ONLY_A = dmcaTestCid('set only a');
const ONLY_B = dmcaTestCid('set only b');

function record(
  id: string,
  type: DmcaRecordType,
  status: DmcaNoticeStatus,
  affectedCIDs: string[],
): NoticeRecord {
  return { _id: id, type, status, affectedCIDs } as unknown as NoticeRecord;
}

describe('DmcaTakedownSet', () => {
  it('同一 CID 有兩張案件時，只在兩張都解除後才移出集合', () => {
    const set = new DmcaTakedownSet();
    set.block('notice-a', [SHARED, ONLY_A]);
    set.block('notice-b', [SHARED, ONLY_B]);
    expect(set.isBlockedByOthers('notice-a', SHARED)).toBe(true);
    expect(set.isBlockedByOthers('notice-a', ONLY_A)).toBe(false);

    set.unblock('notice-a', [SHARED, ONLY_A]);
    expect(set.isTakenDown(SHARED)).toBe(true);
    expect(set.isTakenDown(ONLY_A)).toBe(false);
    expect(set.isTakenDown(ONLY_B)).toBe(true);

    set.unblock('notice-b', [SHARED, ONLY_B]);
    expect(set.takenDownCids()).toEqual([]);
  });

  it('blockersOf 回傳目前擋住 CID 的全部案號，解除後移除；不在集合內時為空陣列', () => {
    const set = new DmcaTakedownSet();
    expect(set.blockersOf(SHARED)).toEqual([]);
    set.block('notice-a', [SHARED, ONLY_A]);
    set.block('notice-b', [SHARED]);
    expect([...set.blockersOf(SHARED)].sort()).toEqual(['notice-a', 'notice-b']);
    expect(set.blockersOf(ONLY_A)).toEqual(['notice-a']);
    expect(set.blockersOf(ONLY_B)).toEqual([]);

    // 回傳的是複本：改動它不影響集合。
    set.blockersOf(SHARED).push('notice-c');
    expect([...set.blockersOf(SHARED)].sort()).toEqual(['notice-a', 'notice-b']);

    set.unblock('notice-a', [SHARED, ONLY_A]);
    expect(set.blockersOf(SHARED)).toEqual(['notice-b']);
    expect(set.blockersOf(ONLY_A)).toEqual([]);
    set.unblock('notice-b', [SHARED]);
    expect(set.blockersOf(SHARED)).toEqual([]);
  });

  it('重複記同一張案件是無動作，解除一次即移出', () => {
    const set = new DmcaTakedownSet();
    set.block('notice-a', [ONLY_A]);
    set.block('notice-a', [ONLY_A]);
    set.unblock('notice-a', [ONLY_A]);
    expect(set.isTakenDown(ONLY_A)).toBe(false);
  });

  // 案件狀態 → 是否擋住 affectedCIDs 的對照表；重建集合依這張表採計。
  const table: readonly (readonly [DmcaRecordType, DmcaNoticeStatus, boolean])[] = [
    ['notice', 'pending-email-confirm', false],
    ['notice', 'received', true],
    ['notice', 'taken_down', true],
    ['notice', 'rejected_by_admin', false],
    ['notice', 'restored_after_counter', false],
    ['counter-notice', 'pending-identity-review', false],
    ['counter-notice', 'received', false],
    ['counter-notice', 'rejected_by_admin', false],
  ];

  it.each(table)('%s 狀態 %s 擋住 pin＝%s', (type, status, blocks) => {
    const cid = dmcaTestCid(`set table ${type} ${status}`);
    const rec = record('case-1', type, status, [cid]);
    expect(isBlockingTakedown(rec)).toBe(blocks);
    const set = new DmcaTakedownSet();
    set.replaceAll([rec]);
    expect(set.isTakenDown(cid)).toBe(blocks);
  });

  it('重建後集合只含案卷中擋住 pin 的 CID', () => {
    const set = new DmcaTakedownSet();
    set.block('notice-old', [ONLY_B]);
    set.replaceAll([
      record('notice-a', 'notice', 'taken_down', [SHARED]),
      record('notice-b', 'notice', 'restored_after_counter', [ONLY_B]),
    ]);
    expect(set.takenDownCids()).toEqual([SHARED]);
  });
});
