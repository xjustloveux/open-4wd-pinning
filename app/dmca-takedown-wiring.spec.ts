import { describe, expect, it } from 'vitest';
import type { DmcaTakedownSet, NoticeRecord } from '../dmca';
import { canonicalTestCid } from '../scripts/cid-spellings.test-support';
import { startWithDmcaTakedowns, type TakedownRebuildingDmca } from './dmca-takedown-wiring';

const CID = canonicalTestCid('wiring taken down');

interface Built {
  readonly dmca?: TakedownRebuildingDmca;
  readonly builtWith: DmcaTakedownSet;
}

/** 以集合建立的 DMCA 替身：重建時把一張下架中的案卷放進集合。 */
function dmcaRebuildingInto(
  takedowns: DmcaTakedownSet,
  calls: string[],
  rebuild?: () => Promise<void>,
): TakedownRebuildingDmca {
  return {
    async rebuildTakedowns() {
      calls.push('rebuild');
      if (rebuild !== undefined) {
        await rebuild();
        return;
      }
      takedowns.replaceAll([
        {
          _id: 'notice-sample',
          type: 'notice',
          status: 'taken_down',
          affectedCIDs: [CID],
        } as unknown as NoticeRecord,
      ]);
    },
  };
}

function recordingStartup(options: {
  dmcaEnabled: boolean;
  rebuild?: () => Promise<void>;
  sweeps?: () => Promise<void>;
}) {
  const calls: string[] = [];
  const seen: { followers?: DmcaTakedownSet; api?: DmcaTakedownSet; apiSawCid?: boolean } = {};
  const startup = {
    build: (takedowns: DmcaTakedownSet): Built => {
      calls.push('build');
      return options.dmcaEnabled
        ? { dmca: dmcaRebuildingInto(takedowns, calls, options.rebuild), builtWith: takedowns }
        : { builtWith: takedowns };
    },
    startDmcaSweeps: async (): Promise<void> => {
      calls.push('sweeps');
      await options.sweeps?.();
    },
    startCheckpointFollowers: (_built: Built, takedowns: DmcaTakedownSet): void => {
      calls.push('followers');
      seen.followers = takedowns;
    },
    startApi: async (_built: Built, takedowns: DmcaTakedownSet): Promise<void> => {
      calls.push('api');
      seen.api = takedowns;
      seen.apiSawCid = takedowns.isTakenDown(CID);
    },
  };
  return { calls, seen, startup };
}

describe('startWithDmcaTakedowns', () => {
  it('DMCA 啟用：重建排在 DMCA 巡檢、checkpoint 追蹤與 API 之前', async () => {
    const r = recordingStartup({ dmcaEnabled: true });
    await startWithDmcaTakedowns(r.startup);
    expect(r.calls).toEqual(['build', 'rebuild', 'sweeps', 'followers', 'api']);
    expect(r.seen.apiSawCid).toBe(true);
  });

  it('DMCA 預熱與巡檢完成之後才啟動 checkpoint 追蹤與 API', async () => {
    let markStarted!: () => void;
    let finishSweeps!: () => void;
    const sweepsStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const sweepsDone = new Promise<void>((resolve) => {
      finishSweeps = resolve;
    });
    const r = recordingStartup({
      dmcaEnabled: true,
      sweeps: async () => {
        markStarted();
        await sweepsDone;
      },
    });
    const starting = startWithDmcaTakedowns(r.startup);
    await sweepsStarted;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(r.calls).toEqual(['build', 'rebuild', 'sweeps']);

    finishSweeps();
    await starting;
    expect(r.calls).toEqual(['build', 'rebuild', 'sweeps', 'followers', 'api']);
  });

  it('DMCA 服務、checkpoint 追蹤與 API 拿到同一份集合', async () => {
    const r = recordingStartup({ dmcaEnabled: true });
    const { built, takedowns } = await startWithDmcaTakedowns(r.startup);
    expect(built.builtWith).toBe(takedowns);
    expect(r.seen.followers).toBe(takedowns);
    expect(r.seen.api).toBe(takedowns);
    expect(takedowns.isTakenDown(CID)).toBe(true);
  });

  it('讀不出案卷時拋出，巡檢、checkpoint 追蹤與 API 都不啟動', async () => {
    const r = recordingStartup({
      dmcaEnabled: true,
      rebuild: () => Promise.reject(new Error('stub notice store unreadable')),
    });
    await expect(startWithDmcaTakedowns(r.startup)).rejects.toThrow('stub notice store unreadable');
    expect(r.calls).toEqual(['build', 'rebuild']);
  });

  it('DMCA 關閉：不重建、不巡檢，checkpoint 追蹤與 API 拿到同一份空集合', async () => {
    const r = recordingStartup({ dmcaEnabled: false });
    const { takedowns } = await startWithDmcaTakedowns(r.startup);
    expect(r.calls).toEqual(['build', 'followers', 'api']);
    expect(r.seen.followers).toBe(takedowns);
    expect(r.seen.api).toBe(takedowns);
    expect(takedowns.takenDownCids()).toEqual([]);
  });
});
