/**
 * 已有檢查點（或已以創世為起點）的節點，以本機最新已採納的一代為起點，重新啟動到對等節點較新的
 * 一代：節點落後而無法經一般的採納路徑追上時（缺條目、檢查點切面已到容量上限）使用。
 *
 * 做法：向對等節點取本機最新一代之後的各代並以簽章鏈驗證（起算點是本機最新一代之後生效的簽署者
 * 集合，不回到創世），取最新一代的狀態塊並檢查，取它的邊界條目；這些都取得之後才動本機資料——
 * 寫下「重新啟動進行中」紀錄、清掉本機全部條目、把新的各代與邊界條目落到本機並把 latest 改為
 * 最新一代，最後移除紀錄。檢查點庫原有的各代都保留。查詢結果不交給檢查點採納流程。
 *
 * 時限與以簽章鏈啟動共用同一套（checkpoint-bootstrap）：連續一段時間沒有進展就失敗，另有不論進展
 * 的總時限；來源回報額度用完時等一個額度窗口再查詢，不計入沒有進展的時限。
 *
 * 中斷後的收斂：「重新啟動進行中」紀錄記著目標那一代。紀錄還在時，下一次呼叫一定重跑——本機 latest
 * 已是目標就只移除紀錄；否則重新查詢，來源仍有較新的一代就照常完成，來源沒有較新的一代就向來源
 * 取回本機 latest 的邊界條目（條目已被清掉，沒有它們開不了庫）。在紀錄寫入之前失敗，本機資料沒有
 * 任何改變。
 *
 * 本機已提交、尚未被任何檢查點涵蓋的條目會隨清除而消失，本模組不重建它們；待送出紀錄不在條目
 * 儲存，不受影響。
 */
import type { CID, PeerId } from '@open4wd/interfaces';
import type { ChainId } from './chain-identity';
import { isCanonicalContentCid } from './checkpoint-chain';
import {
  LEDGER_CHECKPOINT_BOOTSTRAP_CHAIN_TOO_LONG,
  LEDGER_CHECKPOINT_BOOTSTRAP_CONFLICTING_CHAINS,
  LEDGER_CHECKPOINT_BOOTSTRAP_NO_SOURCE,
  LEDGER_CHECKPOINT_BOOTSTRAP_UNAVAILABLE,
  LedgerCheckpointBootstrapError,
  fetchCheckpointTipMaterial,
  startCheckpointBootstrapDeadline,
  trackCheckpointChainReach,
} from './checkpoint-bootstrap';
import {
  CheckpointBootstrapError,
  persistCheckpointBootstrap,
  type CheckpointBootstrapInput,
} from './checkpoint-bootstrap-store';
import {
  LEDGER_CHECKPOINT_HISTORY_MAX,
  type CheckpointStorage,
  type CheckpointStore,
} from './checkpoint-store';
import type {
  CheckpointSyncClient,
  CheckpointSyncQueryBase,
  CheckpointSyncQueryReport,
} from './checkpoint-sync-client';
import type { CheckpointSyncMarkerStore } from './checkpoint-sync-marker';
import type { LedgerCheckpoint } from './events';
import type { BlockAccess } from './orbit-log';
import {
  LEDGER_DERIVED_STATE_MAX_BYTES,
  LEDGER_SIGNER_SET_MAX_BYTES,
  decodeDerivedState,
  decodeSignerSet,
} from './state-codec';

/** 「重新啟動進行中」紀錄在 checkpoint control storage 的鍵前綴；完整鍵為 `<前綴>:<chainId>`。 */
export const LEDGER_CHECKPOINT_REBASE_PENDING_KEY_PREFIX =
  '__ledger_checkpoint_rebase_pending_v1__';

/** 「重新啟動進行中」紀錄內容損毀錯誤的固定代碼。 */
export const LEDGER_CHECKPOINT_REBASE_PENDING_CORRUPT = 'ledger-checkpoint-rebase-pending-corrupt';

/** 儲存的紀錄不是合法的檢查點 CID 時拋出；讀取不自動覆寫。 */
export class LedgerCheckpointRebasePendingCorruptError extends Error {
  /** 固定代碼，見 {@link LEDGER_CHECKPOINT_REBASE_PENDING_CORRUPT}。 */
  readonly code = LEDGER_CHECKPOINT_REBASE_PENDING_CORRUPT;

  constructor() {
    super('ledger checkpoint rebase pending record is corrupt');
    this.name = 'LedgerCheckpointRebasePendingCorruptError';
  }
}

/**
 * 一條鏈的「重新啟動進行中」紀錄：本機條目可能已被清掉、而 latest 還沒有改到目標那一代。內容是
 * 目標那一代 CID 的 UTF-8；移除以改寫成單一 0x00 表示（control storage 的基本介面沒有刪除）。
 */
export interface LedgerCheckpointRebasePendingStore {
  /**
   * 目標那一代的 CID；沒有紀錄時為 null。
   *
   * @throws LedgerCheckpointRebasePendingCorruptError 儲存的內容損毀。
   */
  read(): Promise<CID | null>;
  /** 寫入（或改寫）目標那一代。 */
  set(target: CID): Promise<void>;
  /** 移除紀錄；沒有時不寫入。 */
  clear(): Promise<void>;
}

const REBASE_PENDING_CLEARED = 0x00;

/**
 * 建立一條鏈的「重新啟動進行中」紀錄。
 *
 * @param options.storage 該鏈的 checkpoint control storage。
 * @param options.chainId 該鏈的 chainId（鍵的一部分）。
 */
export function createLedgerCheckpointRebasePendingStore(options: {
  readonly storage: Pick<CheckpointStorage, 'get' | 'put'>;
  readonly chainId: ChainId;
}): LedgerCheckpointRebasePendingStore {
  const { storage } = options;
  const key = `${LEDGER_CHECKPOINT_REBASE_PENDING_KEY_PREFIX}:${options.chainId}`;
  const cleared = (bytes: Uint8Array | undefined): boolean =>
    bytes === undefined || (bytes.byteLength === 1 && bytes[0] === REBASE_PENDING_CLEARED);
  return {
    read: async () => {
      const bytes = await storage.get(key);
      if (bytes === undefined || cleared(bytes)) return null;
      let value: string;
      try {
        value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new LedgerCheckpointRebasePendingCorruptError();
      }
      if (!isCanonicalContentCid(value)) throw new LedgerCheckpointRebasePendingCorruptError();
      return value as CID;
    },
    set: async (target) => {
      if (!isCanonicalContentCid(target)) throw new TypeError('rebase target is not a content CID');
      await storage.put(key, new TextEncoder().encode(target));
    },
    clear: async () => {
      if (!cleared(await storage.get(key)))
        await storage.put(key, new Uint8Array([REBASE_PENDING_CLEARED]));
    },
  };
}

/** 本機用來與對等節點比對的起點。 */
export type LocalCheckpointSyncBase =
  /** 本機尚無檢查點。 */
  | { readonly kind: 'genesis' }
  /** 本機已採納的鏈、最新一代，以及最新一代之後生效的簽署者集合。 */
  | {
      readonly kind: 'checkpoint';
      readonly base: CheckpointSyncQueryBase;
      readonly latest: { readonly cid: CID; readonly checkpoint: LedgerCheckpoint };
    }
  /**
   * 讀不到比對所需的資料：chain＝沿 previous 往回讀不到某一代或超過代數上限；authority＝最新一代的
   * 狀態塊與簽署者集合塊都不在本機。
   */
  | { readonly kind: 'unavailable'; readonly reason: 'chain' | 'authority' };

// 讀本機塊的等待上限：塊在本機時立即讀到；不在本機時不為一次比對久等。
const LOCAL_BLOCK_READ_TIMEOUT_MS = 1_000;

/**
 * 讀出本機用來與對等節點比對的起點：本機已採納的鏈（由創世後第一代到最新一代）與最新一代之後
 * 生效的簽署者集合。簽署者集合先取最新一代狀態塊的治理簽署者，狀態塊不在本機時改取該代
 * next_signer_set_cid 所指的集合塊；兩者都去除重複後依字串升冪。
 *
 * @param checkpoints 本機檢查點庫。
 * @param blocks 本機內容儲存。
 */
export async function readLocalCheckpointSyncBase(
  checkpoints: Pick<CheckpointStore, 'getEvictionBoundary' | 'load'>,
  blocks: Pick<BlockAccess, 'get'>,
): Promise<LocalCheckpointSyncBase> {
  const latest = await checkpoints.getEvictionBoundary();
  if (latest === null) return { kind: 'genesis' };
  const chain: CID[] = [latest.cid];
  let previous = latest.checkpoint.previous_checkpoint_cid;
  while (previous !== null) {
    if (chain.length >= LEDGER_CHECKPOINT_HISTORY_MAX || chain.includes(previous))
      return { kind: 'unavailable', reason: 'chain' };
    const body = await checkpoints.load(previous);
    if (body === null) return { kind: 'unavailable', reason: 'chain' };
    chain.push(previous);
    previous = body.previous_checkpoint_cid;
  }
  chain.reverse();
  let authority: PeerId[] | null = null;
  const stateBytes = await blocks.get(
    latest.checkpoint.derived_state_cid,
    LOCAL_BLOCK_READ_TIMEOUT_MS,
    LEDGER_DERIVED_STATE_MAX_BYTES,
  );
  if (stateBytes !== null)
    try {
      authority = [...decodeDerivedState(stateBytes).economyConfig.governanceSigners];
    } catch {
      authority = null;
    }
  if (authority === null) {
    const setBytes = await blocks.get(
      latest.checkpoint.next_signer_set_cid,
      LOCAL_BLOCK_READ_TIMEOUT_MS,
      LEDGER_SIGNER_SET_MAX_BYTES,
    );
    if (setBytes !== null)
      try {
        authority = [...decodeSignerSet(setBytes)];
      } catch {
        authority = null;
      }
  }
  if (authority === null || authority.length === 0)
    return { kind: 'unavailable', reason: 'authority' };
  return {
    kind: 'checkpoint',
    base: {
      chain,
      timestamp: latest.checkpoint.timestamp,
      authority: [...new Set(authority)].sort(),
    },
    latest,
  };
}

/** 重新啟動的結果。 */
export type LedgerCheckpointRebaseOutcome =
  /** 已換到較新的一代：條目已清、新的各代與邊界條目已落到本機、latest 為新的一代。 */
  | {
      readonly kind: 'rebased';
      /** 原本的最新一代；原本尚無檢查點時為 null。 */
      readonly from: CID | null;
      /** 新的最新一代。 */
      readonly latest: CID;
      /** 這次新增的代數。 */
      readonly generations: number;
      readonly flags: {
        /** 為這條鏈作證的來源少於兩個。 */
        readonly singleSource: boolean;
        /** 新的最新一代距本機時鐘超過可接受的帳齡。 */
        readonly stale: boolean;
        /** 有來源回報了不在這條鏈上的檢查點，而這次無法取得它的鏈來判定。 */
        readonly unresolved: boolean;
      };
      readonly report: CheckpointSyncQueryReport;
    }
  /** 來源沒有比本機新的一代，也沒有進行中的紀錄：本機資料沒有任何改變。 */
  | { readonly kind: 'current'; readonly report: CheckpointSyncQueryReport }
  /** 先前中斷的重新啟動已把 latest 改到目標：這次只移除紀錄。 */
  | { readonly kind: 'completed'; readonly latest: CID }
  /**
   * 先前中斷的重新啟動清掉了條目，而來源已沒有比本機新的一代：取回了本機 latest 的邊界條目，
   * latest 不變。本機尚無檢查點時 latest 為 null（沒有邊界條目要取回）。
   */
  | { readonly kind: 'restored'; readonly latest: CID | null };

/** {@link rebaseLedgerToNewerCheckpoint} 的輸入。 */
export interface LedgerCheckpointRebaseInput {
  /** 檢查點同步協定的請求端。 */
  readonly client: Pick<
    CheckpointSyncClient,
    'query' | 'queryFrom' | 'fetchBoundary' | 'candidates'
  >;
  /** 本機內容儲存：讀本機塊、取狀態塊、存入並 pin 簽署者集合塊與狀態塊。 */
  readonly blocks: Pick<BlockAccess, 'get' | 'putDagCbor' | 'pin'>;
  /** 本機檢查點庫。 */
  readonly checkpoints: CheckpointBootstrapInput['checkpoints'] & Pick<CheckpointStore, 'load'>;
  /** 本機的同步中標記。 */
  readonly marker: Pick<CheckpointSyncMarkerStore, 'set'>;
  /** 本機的「重新啟動進行中」紀錄。 */
  readonly pending: LedgerCheckpointRebasePendingStore;
  /** 本節點採納檢查點的方式；決定是否寫入同步中標記。 */
  readonly adoptionMode: CheckpointBootstrapInput['adoptionMode'];
  /** 清掉本機條目儲存的全部條目；可重複呼叫。呼叫時不得有開著的 log。 */
  clearEntries(): Promise<void>;
  /** 驗證並寫入邊界條目；見 {@link CheckpointBootstrapInput.writeBoundaryEntries}。 */
  readonly writeBoundaryEntries: CheckpointBootstrapInput['writeBoundaryEntries'];
  /** 本機規則簿內的規則 epoch；提供時，新的一代狀態所記的 epoch 不在其中就失敗、不改本機資料。 */
  readonly ruleEpochs?: readonly string[];
  /** 連續多久沒有進展就失敗；省略時取協定常數。 */
  readonly timeoutMs?: number;
  /** 不論進展的總時限；省略時取協定常數。 */
  readonly maxMs?: number;
  /** 重新查詢的間隔；省略時取協定常數。 */
  readonly retryMs?: number;
  /** 來源回報額度用完後等多久再查詢；省略時為回應端每來源額度的窗口長度。 */
  readonly rateLimitWaitMs?: number;
  /** 呼叫端的取消；中止時以它的 reason 拒絕。 */
  readonly signal?: AbortSignal;
}

/**
 * 以本機最新已採納的一代為起點，重新啟動到對等節點較新的一代。必須在開 log 之前呼叫。
 *
 * @returns 見 {@link LedgerCheckpointRebaseOutcome}。
 * @throws LedgerCheckpointBootstrapError 找不到來源、來源互斥、本機讀不到比對所需的資料、狀態塊
 * 或邊界條目取不到、其後各代超過請求端保留上限而一個額度窗口取不完（都可重試，互斥除外）、
 * 狀態塊不合格。除非先前已有進行中的紀錄，拋出時本機
 * 資料沒有任何改變。
 * @throws LedgerRuleEpochUnknownError 新的一代狀態所記的規則 epoch 不在 ruleEpochs 內。
 * @throws CheckpointBootstrapError 本機在衝突隔離中，或途中 latest 被改成別的一代。儲存失敗、
 * 邊界條目被寫入方拒絕與呼叫端取消時原樣拋出原始錯誤；此時紀錄已寫入，下一次呼叫重跑。
 */
export async function rebaseLedgerToNewerCheckpoint(
  input: LedgerCheckpointRebaseInput,
): Promise<LedgerCheckpointRebaseOutcome> {
  const { client, blocks, checkpoints, pending } = input;
  input.signal?.throwIfAborted();
  if ((await checkpoints.getConflict()) !== null)
    throw new CheckpointBootstrapError('conflict-quarantine');
  const pendingTarget = await pending.read();
  const local = await checkpoints.getEvictionBoundary();
  if (pendingTarget !== null && local?.cid === pendingTarget) {
    await pending.clear();
    return { kind: 'completed', latest: pendingTarget };
  }
  const localBase = await readLocalCheckpointSyncBase(checkpoints, blocks);
  if (localBase.kind === 'unavailable')
    throw new LedgerCheckpointBootstrapError(LEDGER_CHECKPOINT_BOOTSTRAP_UNAVAILABLE, null);

  const deadline = startCheckpointBootstrapDeadline(input);
  const { signal } = deadline;
  const pause = (): Promise<void> => deadline.pause();
  let report: CheckpointSyncQueryReport | null = null;
  /** 來源已給出可用的結果（之後的失敗是取不到狀態塊或邊界條目，不是找不到來源）。 */
  let answered = false;
  const reach = trackCheckpointChainReach(deadline);
  try {
    for (;;) {
      const watch = reach.watch();
      const querying = {
        signal,
        onProgress: watch.onProgress,
        onRetentionExceeded: watch.onRetentionExceeded,
        onSupplierRateLimited: watch.onSupplierRateLimited,
      };
      const result =
        localBase.kind === 'genesis'
          ? await client.query(querying)
          : await client.queryFrom(localBase.base, querying);
      report = result.report;
      if (result.kind === 'conflicting-chains')
        throw new LedgerCheckpointBootstrapError(
          LEDGER_CHECKPOINT_BOOTSTRAP_CONFLICTING_CHAINS,
          report,
          { previous: result.previous, candidates: result.candidates, sources: result.sources },
        );
      if (result.kind === 'no-source') {
        // 超過保留上限的部分連續兩個窗口都沒有取完、也沒有任何新的一代：之後的窗口只會重取同一段。
        if (watch.chainVerdict() === 'out-of-reach')
          throw new LedgerCheckpointBootstrapError(
            LEDGER_CHECKPOINT_BOOTSTRAP_CHAIN_TOO_LONG,
            report,
          );
        // 有來源額度用完：等窗口過去再查詢，這段等待不算沒有進展。
        if (report.rateLimited.length > 0) await deadline.waitForRateLimit();
        else await pause();
        continue;
      }
      answered = true;

      if (result.kind !== 'chain') {
        // 來源沒有比本機新的一代。沒有進行中的紀錄：本機資料完好，不必做任何事。
        if (pendingTarget === null) return { kind: 'current', report };
        // 條目已被先前中斷的重新啟動清掉：取回本機 latest 的邊界條目，否則開不了庫。
        if (local === null) {
          await pending.clear();
          return { kind: 'restored', latest: null };
        }
        let restored: readonly Uint8Array[] | null = null;
        for (const peer of await client.candidates()) {
          const boundary = await client.fetchBoundary({
            peer,
            checkpoint: local,
            signal,
          });
          if (boundary.ok) {
            restored = boundary.entries;
            break;
          }
        }
        if (restored === null) {
          await pause();
          continue;
        }
        await input.clearEntries();
        await input.writeBoundaryEntries(local.checkpoint.log_head_cids, restored);
        await pending.clear();
        return { kind: 'restored', latest: local.cid };
      }

      const tip = result.latest;
      const material = await fetchCheckpointTipMaterial({
        client,
        blocks,
        result,
        deadline,
        ...(input.ruleEpochs === undefined ? {} : { ruleEpochs: input.ruleEpochs }),
      });
      if ('retry' in material) {
        // 重新取得同一段之後，同一個窗口已沒有額度取邊界條目，連續兩個窗口都如此：之後也會是同樣的
        // 經過。
        const verdict = watch.boundaryVerdict(material.rateLimited);
        if (verdict === 'out-of-reach')
          throw new LedgerCheckpointBootstrapError(
            LEDGER_CHECKPOINT_BOOTSTRAP_CHAIN_TOO_LONG,
            report,
          );
        // 第一次符合：等窗口過去，下一次查詢由完整的額度開始，才分得出是不是每個窗口都如此。
        if (verdict === 'suspected') await deadline.waitForRateLimit();
        else if (material.retry === 'pause') await pause();
        continue;
      }
      const { boundaryEntries } = material;

      // 需要的東西都已取得並檢查過，才開始改動本機資料。紀錄先寫：之後任何一步中斷，下一次都重跑。
      signal.throwIfAborted();
      await pending.set(tip.cid);
      await input.clearEntries();
      await blocks.pin(await blocks.putDagCbor(material.signerSet));
      await blocks.pin(tip.checkpoint.derived_state_cid);
      await persistCheckpointBootstrap({
        checkpoints,
        marker: input.marker,
        adoptionMode: input.adoptionMode,
        base: local?.cid ?? null,
        chain: result.chain,
        boundaryEntries,
        writeBoundaryEntries: input.writeBoundaryEntries,
        signerSets: {
          save: async (cid, bytes) => {
            if ((await blocks.putDagCbor(bytes)) !== cid)
              throw new Error('signer set block CID mismatch');
            await blocks.pin(cid);
          },
        },
      });
      await pending.clear();
      return {
        kind: 'rebased',
        from: local?.cid ?? null,
        latest: tip.cid,
        generations: result.chain.length,
        flags: {
          singleSource: result.flags.singleSource,
          stale: result.flags.stale,
          unresolved: report.unresolved.length > 0,
        },
        report,
      };
    }
  } catch (cause) {
    if (cause !== deadline.expired) throw cause;
    throw new LedgerCheckpointBootstrapError(
      answered ? LEDGER_CHECKPOINT_BOOTSTRAP_UNAVAILABLE : LEDGER_CHECKPOINT_BOOTSTRAP_NO_SOURCE,
      report,
    );
  } finally {
    deadline.dispose();
  }
}
