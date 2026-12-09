import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PeerId } from '../core';
import { cleanupAll, confirmedNotice, dmcaTestCid, makeService } from './dmca.test-support';
import { dmcaOpenApiDocument } from './openapi';
import {
  aggregateResourceAvailability,
  DMCA_RESTORE_RETRY_BASE_MS,
  DMCA_RESTORE_RETRY_MAX_MS,
  DMCA_RESTORE_RETRY_MIN_DELAY_MS,
  DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS,
  dmcaRestoreRetryDelayMs,
  dmcaRestoreTimerDelayMs,
  resourceAvailabilityOf,
  shouldLogRepeatedRestoreFailure,
} from './resource-state';
import { mountDmcaRoutes } from './routes';
import type { DmcaService } from './service';
import { createDmcaInboxCrypto } from './signed-inbox';
import type { DmcaCidResourceStatus } from './types';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupAll();
});

describe('資源狀態的彙總', () => {
  it.each([
    [['withdrawn', 'restored'], 'withdrawn'],
    [['withdrawn', 'restoring', 'absent'], 'withdrawn'],
    [['restoring', 'restored', 'absent'], 'restoring'],
    [['restoring'], 'restoring'],
    [['restored', 'restored'], 'available'],
    [['absent', 'unrestorable'], 'missing'],
    [['unrestorable'], 'missing'],
    [['restored', 'absent'], 'partial'],
    [['restored', 'unrestorable'], 'partial'],
  ] as const)('%j → %s', (statuses, expected) => {
    expect(aggregateResourceAvailability(statuses as readonly DmcaCidResourceStatus[])).toBe(
      expected,
    );
  });

  it('案卷沒有資源狀態時不彙總；案卷缺某個 CID 的記錄時該 CID 視為 withdrawn', () => {
    expect(resourceAvailabilityOf({ affectedCIDs: ['cid-a'] })).toBeUndefined();
    expect(
      resourceAvailabilityOf({
        affectedCIDs: ['cid-a', 'cid-b'],
        resourceByCid: {
          'cid-a': {
            status: 'restored',
            updatedAt: 1,
            statusChangedAt: 1,
            restoreAttempts: 1,
            outcome: 'repinned',
          },
        },
      }),
    ).toBe('withdrawn');
  });
});

describe('恢復重試的退避間隔', () => {
  it('自起始值每次加倍，達上限後維持上限', () => {
    expect(DMCA_RESTORE_RETRY_BASE_MS).toBe(30_000);
    expect(DMCA_RESTORE_RETRY_MAX_MS).toBe(3_600_000);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 100].map(dmcaRestoreRetryDelayMs)).toEqual([
      30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000,
      3_600_000,
    ]);
  });

  it('計時器的等待時間夾在最短等待時間與上限之間', () => {
    const now = 1_000_000_000;
    expect(DMCA_RESTORE_RETRY_MIN_DELAY_MS).toBeGreaterThan(0);
    expect(dmcaRestoreTimerDelayMs(now - 5_000, now)).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    expect(dmcaRestoreTimerDelayMs(now, now)).toBe(DMCA_RESTORE_RETRY_MIN_DELAY_MS);
    expect(dmcaRestoreTimerDelayMs(now + DMCA_RESTORE_RETRY_BASE_MS, now)).toBe(
      DMCA_RESTORE_RETRY_BASE_MS,
    );
    expect(dmcaRestoreTimerDelayMs(now + 30 * 24 * 3_600_000, now)).toBe(DMCA_RESTORE_RETRY_MAX_MS);
  });

  it('同一原因連續失敗只在第一次與每隔固定次數記錄', () => {
    const logged = Array.from(
      { length: DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS * 2 },
      (_, index) => index + 1,
    ).filter(shouldLogRepeatedRestoreFailure);
    expect(logged).toEqual([
      1,
      DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS,
      DMCA_RESTORE_RETRY_SUMMARY_EVERY_ATTEMPTS * 2,
    ]);
  });
});

/** 以擷取的處理器直接呼叫公開狀態查詢，不開 HTTP 連線。 */
async function publicStatus(
  svc: DmcaService,
  id: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let handler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined;
  mountDmcaRoutes(
    {
      on: (_event, listener) => {
        handler = listener;
      },
    },
    svc,
    createDmcaInboxCrypto({
      providerId: 'sample-provider-peer' as PeerId,
      now: () => Date.now(),
      randomNonce: () => randomBytes(16),
      sign: () => Promise.resolve(new Uint8Array(64)),
    }),
    'sample-admin-token',
  );
  let status = 0;
  let text = '';
  const finished = new Promise<void>((resolve) => {
    const res = {
      headersSent: false,
      writeHead(code: number) {
        status = code;
        this.headersSent = true;
        return this;
      },
      end(chunk: string) {
        text = chunk;
        resolve();
      },
    };
    const req = {
      method: 'GET',
      url: `/api/dmca/notice/${id}`,
      headers: {},
      socket: { remoteAddress: '203.0.113.9' },
    };
    handler!(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  });
  await finished;
  return { status, body: JSON.parse(text) as Record<string, unknown> };
}

describe('公開狀態查詢的資源可用性', () => {
  it('下架期間為 withdrawn；恢復後依各 CID 的結果彙總', async () => {
    const { svc, executor, clock } = await makeService();
    const kept = dmcaTestCid('public view kept');
    const gone = dmcaTestCid('public view gone');
    const id = await confirmedNotice(svc, [kept, gone]);
    expect((await publicStatus(svc, id)).body).toEqual({
      id,
      type: 'notice',
      status: 'taken_down',
      resourceAvailability: 'withdrawn',
    });

    executor.missingCids.add(gone);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await svc.adminDecide(id, 'restore', '反通知期滿');
    expect((await publicStatus(svc, id)).body).toEqual({
      id,
      type: 'notice',
      status: 'restored_after_counter',
      resourceAvailability: 'restoring',
    });
    await svc.retryDueRestores(clock.now());
    const view = await publicStatus(svc, id);
    expect(view.status).toBe(200);
    expect(view.body).toEqual({
      id,
      type: 'notice',
      status: 'restored_after_counter',
      resourceAvailability: 'partial',
    });
  });
});

describe('OpenAPI 的資源狀態', () => {
  it('列出彙總與單一 CID 的全部值，收件匣明細、摘要與公開狀態都引用它們', () => {
    const schemas = dmcaOpenApiDocument().components.schemas;
    expect(schemas.ResourceAvailability.enum).toEqual([
      'withdrawn',
      'restoring',
      'available',
      'partial',
      'missing',
    ]);
    expect(schemas.CidResourceStatus.enum).toEqual([
      'withdrawn',
      'restoring',
      'restored',
      'absent',
      'unrestorable',
    ]);
    expect(schemas.ProviderDmcaInboxEntry.required).toContain('resourceByCid');
    expect(schemas.ProviderDmcaInboxEntry.properties.resourceByCid.additionalProperties).toEqual({
      $ref: '#/components/schemas/CidResourceStatus',
    });
    expect(schemas.ProviderDmcaInboxSummary.properties.resourceAvailability.$ref).toBe(
      '#/components/schemas/ResourceAvailability',
    );
    expect(
      Object.keys(schemas.ProviderDmcaInboxSummary.properties.resourceCounts.properties),
    ).toEqual(schemas.CidResourceStatus.enum);
    expect(schemas.PublicNoticeStatus.properties.resourceAvailability.$ref).toBe(
      '#/components/schemas/ResourceAvailability',
    );
  });
});
