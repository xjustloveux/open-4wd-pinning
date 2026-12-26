import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InitialCheckpointProofRejectedError,
  LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED,
  LEDGER_INITIAL_CHECKPOINT_TRUST_ROOT_COMMITMENT_MISMATCH,
  LEDGER_RESYNC_REQUIRED_CODES,
  LedgerCheckpointBootstrapError,
  LedgerInitialCheckpointError,
  LedgerTrustRootMismatchError,
  type LedgerCheckpointRebaseOutcome,
  type LedgerSyncStatus,
} from '../core';
import {
  describeLedgerStartFailure,
  describeResyncRequired,
  EXIT_CONFIG_INVALID,
  EXIT_FAILURE,
  EXIT_LEDGER_RESYNC_REQUIRED,
  LEDGER_SYNC_SUPERVISOR_INTERVAL_MS,
  REBASE_ATTEMPT_MIN_INTERVAL_MS,
  startLedgerSyncSupervisor,
  type LedgerSyncFatal,
} from './ledger-sync-supervisor';
import {
  LedgerDataDirInUseError,
  LedgerDataOtherChainError,
  LedgerDataUndeterminedError,
} from './ledger-data-diagnosis';
import { LedgerTrustRootConfigError } from './ledger-trust-root';

const behind = (rebaseAdvised: boolean): LedgerSyncStatus =>
  ({
    trustedBase: null,
    singleSource: false,
    stale: false,
    unresolved: false,
    behind: {
      generations: 2,
      remoteLatest: 'bafy-remote',
      since: 1,
      authority: [],
      reason: rebaseAdvised ? 'entries-unavailable' : null,
      rebaseAdvised,
    },
    conflict: null,
    lastQuery: null,
  }) as unknown as LedgerSyncStatus;

interface FakeNode {
  status: LedgerSyncStatus | undefined;
  resync: string | null;
  rebases: number;
  clock: number;
  rebaseResult: () => Promise<LedgerCheckpointRebaseOutcome | null>;
}

function supervise(fake: FakeNode) {
  const fatals: LedgerSyncFatal[] = [];
  const rebased: (LedgerCheckpointRebaseOutcome | null)[] = [];
  const supervisor = startLedgerSyncSupervisor({
    node: {
      syncStatus: () => fake.status,
      resyncRequired: () => fake.resync,
      rebaseToNewerCheckpoint: () => {
        fake.rebases += 1;
        return fake.rebaseResult();
      },
    },
    intervalMs: 0,
    now: () => fake.clock,
    onRebase: (outcome) => rebased.push(outcome),
    onFatal: (fatal) => fatals.push(fatal),
  });
  return { supervisor, fatals, rebased };
}

const fakeNode = (overrides: Partial<FakeNode> = {}): FakeNode => ({
  status: undefined,
  resync: null,
  rebases: 0,
  clock: 1_000_000,
  rebaseResult: () => Promise.resolve({ kind: 'current' } as LedgerCheckpointRebaseOutcome),
  ...overrides,
});

describe('startLedgerSyncSupervisor', () => {
  it('沒有落後、或落後而尚未建議重新啟動時不動帳本', async () => {
    const fake = fakeNode();
    const { supervisor, fatals } = supervise(fake);
    await supervisor.tick();
    fake.status = behind(false);
    await supervisor.tick();
    expect(fake.rebases).toBe(0);
    expect(fatals).toEqual([]);
    await supervisor.stop();
  });

  it('同步監看建議重新啟動時執行一次並回報結果', async () => {
    const outcome = { kind: 'rebased' } as LedgerCheckpointRebaseOutcome;
    const fake = fakeNode({ status: behind(true), rebaseResult: () => Promise.resolve(outcome) });
    const { supervisor, fatals, rebased } = supervise(fake);
    await supervisor.tick();
    expect(fake.rebases).toBe(1);
    expect(rebased).toEqual([outcome]);
    expect(fatals).toEqual([]);
    await supervisor.stop();
  });

  it('一次重新啟動之後，滿最短間隔才會再執行下一次', async () => {
    const fake = fakeNode({ status: behind(true) });
    const { supervisor, rebased } = supervise(fake);
    await supervisor.tick();
    await supervisor.tick();
    fake.clock += REBASE_ATTEMPT_MIN_INTERVAL_MS - 1;
    await supervisor.tick();
    expect(fake.rebases).toBe(1);
    fake.clock += 1;
    await supervisor.tick();
    expect(fake.rebases).toBe(2);
    expect(rebased).toHaveLength(2);
    await supervisor.stop();
  });

  it('帳本回報必須重新同步時通知停機一次，不重新啟動，之後的檢查都略過', async () => {
    const fake = fakeNode({ status: behind(true), resync: 'ledger-storage-poisoned' });
    const { supervisor, fatals } = supervise(fake);
    await supervisor.tick();
    await supervisor.tick();
    expect(fatals).toEqual([{ kind: 'resync-required', code: 'ledger-storage-poisoned' }]);
    expect(fake.rebases).toBe(0);
    await supervisor.stop();
  });

  it('重新啟動後帳本開不起來時通知停機；失敗帶有必須重新同步的代碼時照該代碼回報', async () => {
    const failure = new Error('reopen failed');
    const plain = supervise(
      fakeNode({ status: behind(true), rebaseResult: () => Promise.reject(failure) }),
    );
    await plain.supervisor.tick();
    expect(plain.fatals).toEqual([{ kind: 'rebase-failed', error: failure }]);

    const coded = supervise(
      fakeNode({
        status: behind(true),
        rebaseResult: () =>
          Promise.reject(
            new Error('open failed', {
              cause: Object.assign(new Error('missing'), {
                code: 'checkpoint-boundary-entry-missing',
              }),
            }),
          ),
      }),
    );
    await coded.supervisor.tick();
    expect(coded.fatals).toEqual([
      { kind: 'resync-required', code: 'checkpoint-boundary-entry-missing' },
    ]);
  });

  it('停止後的檢查都略過', async () => {
    const fake = fakeNode({ status: behind(true) });
    const { supervisor } = supervise(fake);
    await supervisor.stop();
    await supervisor.tick();
    expect(fake.rebases).toBe(0);
  });

  it('一輪還在進行時再要求檢查，共用同一輪，不另起一次重新啟動', async () => {
    let release = (): void => undefined;
    const fake = fakeNode({
      status: behind(true),
      rebaseResult: () =>
        new Promise((resolve) => {
          release = () => resolve({ kind: 'current' } as LedgerCheckpointRebaseOutcome);
        }),
    });
    const supervisor = startLedgerSyncSupervisor({
      node: {
        syncStatus: () => fake.status,
        resyncRequired: () => fake.resync,
        rebaseToNewerCheckpoint: () => {
          fake.rebases += 1;
          return fake.rebaseResult();
        },
      },
      intervalMs: 0,
      // 間隔限制關掉：第二次檢查若另起一輪就會再重新啟動一次。
      rebaseMinIntervalMs: 0,
      onFatal: () => undefined,
    });
    const first = supervisor.tick();
    const second = supervisor.tick();
    expect(second).toBe(first);
    release();
    await first;
    expect(fake.rebases).toBe(1);
    await supervisor.stop();
  });
});

describe('startLedgerSyncSupervisor：定期檢查', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const scheduled = (intervalMs?: number): { checks: () => number; stop: () => Promise<void> } => {
    let checks = 0;
    const supervisor = startLedgerSyncSupervisor({
      node: {
        syncStatus: () => undefined,
        resyncRequired: () => {
          checks += 1;
          return null;
        },
        rebaseToNewerCheckpoint: () => Promise.resolve(null),
      },
      ...(intervalMs === undefined ? {} : { intervalMs }),
      onFatal: () => undefined,
    });
    return { checks: () => checks, stop: () => supervisor.stop() };
  };

  it('預設每 60 秒檢查一次，兩次重新啟動之間至少 30 分鐘', async () => {
    expect(LEDGER_SYNC_SUPERVISOR_INTERVAL_MS).toBe(60_000);
    expect(REBASE_ATTEMPT_MIN_INTERVAL_MS).toBe(30 * 60_000);
    vi.useFakeTimers();
    const supervisor = scheduled();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(supervisor.checks()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(supervisor.checks()).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(supervisor.checks()).toBe(3);
    await supervisor.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(supervisor.checks()).toBe(3);
  });

  it('間隔為 0 時不排程，只由手動檢查驅動', async () => {
    vi.useFakeTimers();
    const supervisor = scheduled(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(supervisor.checks()).toBe(0);
    await supervisor.stop();
  });

  it('必須停機之後定期檢查停止', async () => {
    vi.useFakeTimers();
    let checks = 0;
    const fatals: LedgerSyncFatal[] = [];
    const supervisor = startLedgerSyncSupervisor({
      node: {
        syncStatus: () => undefined,
        resyncRequired: () => {
          checks += 1;
          return 'ledger-storage-poisoned';
        },
        rebaseToNewerCheckpoint: () => Promise.resolve(null),
      },
      onFatal: (fatal) => fatals.push(fatal),
    });
    await vi.advanceTimersByTimeAsync(LEDGER_SYNC_SUPERVISOR_INTERVAL_MS * 5);
    expect(checks).toBe(1);
    expect(fatals).toHaveLength(1);
    await supervisor.stop();
  });
});

describe('行程結束碼', () => {
  it('一般失敗 1、設定錯誤 3、必須重新同步 4', () => {
    expect([EXIT_FAILURE, EXIT_CONFIG_INVALID, EXIT_LEDGER_RESYNC_REQUIRED]).toEqual([1, 3, 4]);
  });
});

describe('describeLedgerStartFailure', () => {
  it('信任根與帳本位址不符是設定錯誤，訊息保留四個設定名稱', () => {
    const failure = describeLedgerStartFailure(
      new LedgerTrustRootConfigError(
        'ledger-trust-root-mismatch',
        'ledger-trust-root-mismatch：帳本位址（/orbitdb/a）不是由信任根算出的位址（/orbitdb/b）',
      ),
    );
    expect(failure?.exitCode).toBe(EXIT_CONFIG_INVALID);
    expect(failure?.message).toMatch(
      /設定錯誤.*ledger-trust-root-mismatch.*LEDGER_DB_ADDRESS.*GOVERNANCE_SIGNERS.*LEDGER_NETWORK_LABEL.*LEDGER_CHAIN_GENERATION.*LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT/u,
    );

    const vendored = describeLedgerStartFailure(new LedgerTrustRootMismatchError());
    expect(vendored?.exitCode).toBe(EXIT_CONFIG_INVALID);
    expect(vendored?.message).toMatch(
      /GOVERNANCE_SIGNERS.*LEDGER_NETWORK_LABEL.*LEDGER_CHAIN_GENERATION.*LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT/u,
    );
  });

  it('vendored 帳本定義了五個必須重新同步的代碼', () => {
    expect(LEDGER_RESYNC_REQUIRED_CODES).toHaveLength(5);
  });

  it.each([...LEDGER_RESYNC_REQUIRED_CODES])(
    '必須重新同步的代碼 %s：專用結束碼，訊息帶代碼與手動指令',
    (code) => {
      const failure = describeLedgerStartFailure(
        new Error('open failed', { cause: Object.assign(new Error('inner'), { code }) }),
      );
      expect(failure).toEqual(describeResyncRequired(code));
      expect(failure?.exitCode).toBe(EXIT_LEDGER_RESYNC_REQUIRED);
      expect(failure?.message).toContain(`ledger-resync-required（${code}）`);
      expect(failure?.message).toContain('ledger:resync（需要 --confirm）');
      expect(failure?.message).toContain('沒有清除任何資料');
    },
  );

  it('以簽章鏈啟動失敗：訊息帶固定代碼與是否可重試', () => {
    const failure = describeLedgerStartFailure(
      new LedgerCheckpointBootstrapError('ledger-checkpoint-bootstrap-no-source', null),
    );
    expect(failure?.exitCode).toBe(EXIT_FAILURE);
    expect(failure?.message).toMatch(/ledger-checkpoint-bootstrap-no-source，可重試/u);
    expect(failure?.message).toContain('帳本未開啟');
  });

  it('資料目錄留有另一條帳本的條目是設定錯誤，訊息帶兩個位址、指向重新同步指令，並說明這次啟動有沒有寫入資料目錄', () => {
    const before = describeLedgerStartFailure(
      new LedgerDataOtherChainError('/orbitdb/configured', '/orbitdb/found'),
    );
    expect(before?.exitCode).toBe(EXIT_CONFIG_INVALID);
    expect(before?.message).toContain('ledger-data-other-chain');
    expect(before?.message).toContain('/orbitdb/configured');
    expect(before?.message).toContain('/orbitdb/found');
    expect(before?.message).toContain('ledger:resync');
    expect(before?.message).toContain('這次啟動沒有寫入資料目錄');

    const after = describeLedgerStartFailure(
      new LedgerDataOtherChainError('/orbitdb/configured', '/orbitdb/found', {
        cause: new Error('ledger did not open'),
      }),
    );
    expect(after?.exitCode).toBe(EXIT_CONFIG_INVALID);
    expect(after?.message).toContain('ledger:resync');
    expect(after?.message).toContain('這次啟動已開啟過資料目錄的儲存');
    expect(after?.message).not.toContain('沒有寫入資料目錄');
  });

  it.each([
    ['entry-blocks', '條目儲存（資料目錄的 entry-blocks）', '檢查點庫'],
    ['checkpoints', '檢查點庫（資料目錄的 checkpoints）', '條目儲存'],
  ] as const)(
    '無法判定資料目錄屬於哪一條帳本而讀不完的是 %s：訊息與下一步都指向它',
    (unreadable, named, other) => {
      const failure = describeLedgerStartFailure(
        new LedgerDataUndeterminedError('/srv/pinning/data', unreadable, new Error('EACCES')),
      );
      expect(failure).toEqual({
        exitCode: EXIT_FAILURE,
        message: `ledger-data-undetermined：無法判定資料目錄 /srv/pinning/data 屬於哪一條帳本，${named}檢視不完（EACCES）。判定在建立任何儲存之前中止，這次啟動沒有改動資料目錄。排除${named}讀不出來的原因後再重新啟動`,
      });
      expect(failure?.message).not.toContain(other);
    },
  );

  it('資料目錄被另一個行程占用是一般失敗，訊息帶資料目錄', () => {
    const failure = describeLedgerStartFailure(new LedgerDataDirInUseError('/srv/pinning/data'));
    expect(failure?.exitCode).toBe(1);
    expect(failure?.message).toMatch(
      /ledger-data-dir-in-use.*\/srv\/pinning\/data.*被另一個行程占用/u,
    );
  });

  it('開帳本時證明的 commitment、目標世代或網路標籤與設定不同是設定錯誤', () => {
    const commitment = describeLedgerStartFailure(
      new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_TRUST_ROOT_COMMITMENT_MISMATCH),
    );
    expect(commitment?.exitCode).toBe(EXIT_CONFIG_INVALID);
    expect(commitment?.message).toContain('LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT');
    const rejectedAs = (reason: 'trust-root-target-mismatch' | 'commitment-mismatch') =>
      describeLedgerStartFailure(
        new LedgerInitialCheckpointError(LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED, {
          cause: new InitialCheckpointProofRejectedError(reason),
        }),
      );
    const target = rejectedAs('trust-root-target-mismatch');
    expect(target?.exitCode).toBe(EXIT_CONFIG_INVALID);
    expect(target?.message).toMatch(/LEDGER_CHAIN_GENERATION.*LEDGER_NETWORK_LABEL/u);
    expect(rejectedAs('commitment-mismatch')).toMatchObject({
      exitCode: EXIT_FAILURE,
      message: expect.stringContaining(LEDGER_INITIAL_CHECKPOINT_PROOF_REJECTED),
    });
  });

  it('cause 鏈成環的錯誤不分類', () => {
    const outer = new Error('outer');
    outer.cause = new Error('inner', { cause: outer });
    expect(describeLedgerStartFailure(outer)).toBeNull();
  });

  it('其餘錯誤不分類', () => {
    expect(describeLedgerStartFailure(new Error('unrelated'))).toBeNull();
  });
});
