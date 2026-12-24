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
  nextRestoreAttemptAt,
  resourceAvailabilityOf,
  resourceByCidOf,
  shouldLogRepeatedRestoreFailure,
  uploadersOf,
} from './resource-state';
import { mountDmcaRoutes } from './routes';
import type { DmcaService } from './service';
import { createDmcaInboxCrypto } from './signed-inbox';
import type { DmcaCidResourceStatus, DmcaWithdrawnPin, NoticeRecord } from './types';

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

  /** 一筆作品 pin。 */
  const pin = (
    cid: string,
    status: DmcaCidResourceStatus,
    moments: { at?: number; nextAttemptAt?: number; uploader?: string } = {},
  ): DmcaWithdrawnPin => {
    const { at = 1, nextAttemptAt, uploader } = moments;
    return {
      cid,
      ...(uploader === undefined ? {} : { uploader }),
      resource: {
        status,
        updatedAt: at,
        statusChangedAt: at,
        restoreAttempts: at,
        ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
      },
    };
  };
  const record = (
    status: NoticeRecord['status'],
    pinsByContent: NoticeRecord['pinsByContent'],
  ) => ({
    affectedCIDs: ['content-a', 'content-b'],
    status,
    legalStateChangedAt: 7,
    ...(pinsByContent === undefined ? {} : { pinsByContent }),
  });

  it('案卷沒有資源狀態時不彙總；沒有 pin 的內容在解除法律阻擋前為 withdrawn、之後為 unrestorable', () => {
    expect(resourceAvailabilityOf(record('received', undefined))).toBeUndefined();
    expect(resourceByCidOf(record('received', undefined))).toEqual({});
    const pins = { 'content-a': [pin('work-1', 'restored')], 'content-b': [] };
    expect(resourceAvailabilityOf(record('taken_down', pins))).toBe('withdrawn');
    expect(resourceAvailabilityOf(record('restored_after_counter', pins))).toBe('partial');
    expect(resourceByCidOf(record('restored_after_counter', pins))['content-b']).toMatchObject({
      status: 'unrestorable',
      outcome: 'pin-metadata-missing',
      updatedAt: 7,
    });
    // 時刻取案卷的處理時刻；沒有處理時刻時取法律狀態改變的時刻。
    for (const status of ['taken_down', 'restored_after_counter'] as const) {
      const processed = { ...record(status, pins), processedAt: 5 };
      expect(resourceByCidOf(processed)['content-b']).toMatchObject({
        updatedAt: 5,
        statusChangedAt: 5,
      });
    }
  });

  it('同一內容的多筆 pin：案件可用性逐筆彙總，內容狀態依固定順序取一個', () => {
    const pins = {
      'content-a': [
        pin('work-1', 'absent', { at: 9 }),
        pin('work-2', 'restored', { at: 2 }),
        pin('work-3', 'unrestorable'),
      ],
      'content-b': [
        pin('work-4', 'restoring', { at: 3, nextAttemptAt: 80 }),
        pin('work-5', 'restoring', { nextAttemptAt: 50 }),
      ],
    };
    const lifted = record('restored_after_counter', pins);
    expect(resourceAvailabilityOf(lifted)).toBe('restoring');
    expect(resourceByCidOf(lifted)).toMatchObject({
      'content-a': { status: 'restored', updatedAt: 9, statusChangedAt: 9, restoreAttempts: 9 },
      'content-b': { status: 'restoring', nextAttemptAt: 50, updatedAt: 3 },
    });
    expect(nextRestoreAttemptAt(lifted)).toBe(50);
    expect(
      resourceAvailabilityOf({
        ...lifted,
        pinsByContent: { ...pins, 'content-b': [pin('work-4', 'restored')] },
      }),
    ).toBe('partial');
  });

  it('上傳者依案卷順序列出且不重複，沒有擁有者的 pin 不計', () => {
    expect(
      uploadersOf(
        record('taken_down', {
          'content-a': [
            pin('work-1', 'withdrawn', { uploader: 'alice' }),
            pin('work-2', 'withdrawn', { uploader: 'bob' }),
            pin('work-3', 'withdrawn'),
          ],
          'content-b': [pin('work-4', 'withdrawn', { uploader: 'alice' })],
        }),
      ),
    ).toEqual(['alice', 'bob']);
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
