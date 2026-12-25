import { expect } from 'vitest';
import { ruleConformance } from '../scripts/rule-conformance';
import type { QuotaAdmission, QuotaBlockMeasurement, QuotaLedger, QuotaReservation } from './quota';
import { availableQuotaLedger } from './quota.test-support';

const GIB = 1024 ** 3;
const GLOBAL_MAX_BYTES = 3 * GIB;

/** 每個情境各用一本全新的配額帳：signer 至多 2 筆、1 GiB，provider 全域 3 GiB。 */
const freshLedger = (): QuotaLedger =>
  availableQuotaLedger({
    perSignerMaxPins: 2,
    perSignerMaxSizeGb: 1,
    globalMaxSizeTb: 3 / 1024,
  });

let ledger = freshLedger();
const reserve = (input: QuotaAdmission): QuotaReservation => ledger.reserve(input);

/** 一筆配額保留的輸入；`signer` 為 undefined 時是不計 signer 配額的保留。 */
function admission(
  cid: string,
  signer: string | undefined,
  logicalSizeBytes: number,
  physicalSizeBytes: number,
  blocks?: readonly QuotaBlockMeasurement[],
): QuotaAdmission {
  return {
    cid,
    ...(signer === undefined ? {} : { signers: [signer] }),
    logicalSizeBytes,
    physicalSizeBytes,
    ...(blocks === undefined ? {} : { blocks }),
  };
}

ruleConformance({
  ruleId: 'VERSION-R-001',
  layer: 'service',
  contract: 'version-r-001-service',
  boundary: reserve,
  verify: async ({ invoke }) => {
    // signer 的 pin 數：恰好等於上限時受理，再多一筆即拒。
    expect(await invoke(admission('pins-1', 'signer-a', 1, 1))).toMatchObject({ allowed: true });
    expect(await invoke(admission('pins-2', 'signer-a', 1, 1))).toMatchObject({ allowed: true });
    expect(await invoke(admission('pins-3', 'signer-a', 1, 1))).toEqual({
      allowed: false,
      reason: 'signer-pins',
    });

    // signer 的 logical 容量：超過上限 1 byte 即拒，恰好等於上限時受理。
    expect(await invoke(admission('size-over', 'signer-b', GIB + 1, 1))).toEqual({
      allowed: false,
      reason: 'signer-size',
    });
    expect(await invoke(admission('size-at', 'signer-b', GIB, 1))).toMatchObject({
      allowed: true,
    });

    // provider 全域容量：前面受理的三筆保留共占 3 bytes；超過全域上限 1 byte 即拒，恰好等於時受理。
    const remaining = GLOBAL_MAX_BYTES - 3;
    expect(await invoke(admission('global-over', undefined, 1, remaining + 1))).toEqual({
      allowed: false,
      reason: 'global-size',
    });
    expect(await invoke(admission('global-at', undefined, 1, remaining))).toMatchObject({
      allowed: true,
    });

    // 兩個 root 共用 block 時，共用部分只計一次：root-a 入帳 2.5 GiB（共用 2 GiB＋自有 0.5 GiB），
    // root-b 同樣 2.5 GiB 而只多 0.5 GiB 唯一 block，合計恰為全域上限 3 GiB。
    ledger = freshLedger();
    const shared = { cid: 'block-shared', sizeBytes: 2 * GIB };
    ledger.recordPin(
      { cid: 'root-a', meta: { category: 'part', source: 'auto', logicalSizeBytes: 2.5 * GIB } },
      [shared, { cid: 'block-a', sizeBytes: 0.5 * GIB }],
    );
    const rootB = [shared, { cid: 'block-b', sizeBytes: 0.5 * GIB }];
    expect(await invoke(admission('root-b', undefined, 2.5 * GIB, 2.5 * GIB, rootB))).toMatchObject(
      { allowed: true },
    );
    // 再多 1 byte 唯一 block 即超過全域上限。
    const rootC = [shared, { cid: 'block-c', sizeBytes: 1 }];
    expect(await invoke(admission('root-c', undefined, 2 * GIB + 1, 2 * GIB + 1, rootC))).toEqual({
      allowed: false,
      reason: 'global-size',
    });
  },
});
