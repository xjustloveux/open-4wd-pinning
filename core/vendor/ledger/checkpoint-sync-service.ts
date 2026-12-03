/**
 * 檢查點同步協定的回應端。
 *
 * 回應的資料只來自本機檢查點庫中已採納的鏈（control 的 latest 沿 previous 往回）、本機條目
 * 儲存與本機檢查點切面的成員；已保存而尚未採納的本體、待定稿的候選都不在回應範圍。衝突隔離期間
 * 不回答任何請求。回應端只讀不寫，查詢不經過採納佇列。
 *
 * 防護：每來源每窗口的請求數與回應位元組預算、所有來源合計的每窗口請求數、請求與回應的位元組
 * 上限、同時處理的 stream 數、stream 時限；無法解讀的請求直接中止 stream。entries 請求要走訪一次
 * 本機的切面，除了計入上述請求數，另有更緊的每來源與合計上限。這些都是本機防護，不參與共識。
 */
import { Protocol } from '@open4wd/system-constants';
import type { CID } from '@open4wd/interfaces';
import {
  LEDGER_SYNC_HEAD_MAX_BYTES,
  LEDGER_SYNC_PEER_STATES_MAX,
  LEDGER_SYNC_PEER_WINDOW_MS,
  LEDGER_SYNC_STREAM_TIMEOUT_MS,
  SyncTaskPool,
  type SyncStream,
} from './bounded-sync';
import { encodeCheckpointCertificate } from './checkpoint';
import { encodeCheckpointBody } from './checkpoint-body';
import {
  checkpointSyncProtocolId,
  decodeCheckpointSyncRequest,
  encodeCheckpointSyncResponse,
  readCheckpointSyncFrame,
  writeCheckpointSyncFrame,
  type CheckpointSyncChainItem,
  type CheckpointSyncErrorCode,
  type CheckpointSyncRequest,
  type CheckpointSyncResponse,
} from './checkpoint-sync-protocol';
import { canonicalEntryHash } from './bounded-storage';
import { LEDGER_CHECKPOINT_HISTORY_MAX, type CheckpointStore } from './checkpoint-store';
import type { LedgerCheckpoint } from './events';
import { cidOfBytes } from './state-codec';

/** 檢查點切面的一個成員：條目 hash、因果 parents 與時鐘。 */
export interface CheckpointSyncCutMember {
  readonly hash: string;
  readonly next: readonly string[];
  readonly time: number;
}

/** 本機檢查點切面的唯讀快照。 */
export interface CheckpointSyncCutView {
  /** 切面所依檢查點的 heads（條目 hash）；null 表示切面由創世起算。 */
  readonly boundary: readonly string[] | null;
  /** 切面的全部成員，含邊界條目；順序不拘。 */
  readonly members: readonly CheckpointSyncCutMember[];
}

/** 回應端讀取的本機資料；只用到讀取方法。 */
export interface CheckpointSyncSource {
  /** 本機檢查點庫。 */
  readonly checkpoints: Pick<
    CheckpointStore,
    'getConflict' | 'getEvictionBoundary' | 'load' | 'loadCertificate'
  >;
  /** 本機條目儲存：依條目 hash 取 bytes，沒有時回 undefined。 */
  readonly entries: { get(hash: string): Promise<Uint8Array | undefined> };
  /**
   * 本機已保存的 signer set 塊：依內容 CID 取 bytes，沒有時回 undefined。只讀本機已有的內容；
   * 回應端只對簽署者集合更換的一代讀它。
   */
  readonly signerSets: { get(cid: CID): Promise<Uint8Array | undefined> };
  /**
   * 本機檢查點切面目前的快照；切面尚未就緒時回 undefined。只有 entries 請求讀它；省略或回
   * undefined 時 entries 請求一律回 unavailable。
   */
  readonly cut?: () => CheckpointSyncCutView | undefined;
}

/** 回應端的各項上限；未指定者取協定常數。測試可縮小，正式組裝不指定。 */
export interface CheckpointSyncLimits {
  /** chain 一頁最多幾代。 */
  readonly chainPageMaxItems: number;
  /** 單一請求框的位元組上限。 */
  readonly requestMaxBytes: number;
  /** 單一回應框的位元組上限。 */
  readonly responseMaxBytes: number;
  /** 單一來源每窗口受理的請求數。 */
  readonly peerMaxRequestsPerWindow: number;
  /** 單一來源每窗口送出的回應位元組數。 */
  readonly peerMaxBytesPerWindow: number;
  /** 所有來源合計每窗口受理的請求數。 */
  readonly globalMaxRequestsPerWindow: number;
  /** entries 一頁最多幾筆條目。 */
  readonly entriesPageMaxItems: number;
  /** 單一來源每窗口受理的 entries 請求數（同時計入 peerMaxRequestsPerWindow）。 */
  readonly peerMaxEntriesRequestsPerWindow: number;
  /** 所有來源合計每窗口受理的 entries 請求數（同時計入 globalMaxRequestsPerWindow）。 */
  readonly globalMaxEntriesRequestsPerWindow: number;
  /** 每來源預算與合計預算的窗口長度。 */
  readonly peerWindowMs: number;
  /** 同時追蹤預算的來源數。 */
  readonly peerStatesMax: number;
  /** 同時處理的 stream 數。 */
  readonly streamMax: number;
  /** 單一 stream 從開啟到回應寫完的時限。 */
  readonly streamTimeoutMs: number;
}

// 以函式提供：預設值在建立回應端時才讀取，載入本模組不需要同步層的常數已就緒。
const defaultLimits = (): CheckpointSyncLimits => ({
  chainPageMaxItems: Protocol.ledger.CHECKPOINT_SYNC_CHAIN_PAGE_MAX_ITEMS,
  requestMaxBytes: Protocol.ledger.CHECKPOINT_SYNC_REQUEST_MAX_BYTES,
  responseMaxBytes: Protocol.ledger.CHECKPOINT_SYNC_RESPONSE_MAX_BYTES,
  peerMaxRequestsPerWindow: Protocol.ledger.CHECKPOINT_SYNC_PEER_MAX_REQUESTS_PER_WINDOW,
  peerMaxBytesPerWindow: Protocol.ledger.CHECKPOINT_SYNC_PEER_MAX_BYTES_PER_WINDOW,
  globalMaxRequestsPerWindow: Protocol.ledger.CHECKPOINT_SYNC_GLOBAL_MAX_REQUESTS_PER_WINDOW,
  entriesPageMaxItems: Protocol.ledger.CHECKPOINT_SYNC_ENTRIES_PAGE_MAX_ITEMS,
  peerMaxEntriesRequestsPerWindow:
    Protocol.ledger.CHECKPOINT_SYNC_PEER_MAX_ENTRIES_REQUESTS_PER_WINDOW,
  globalMaxEntriesRequestsPerWindow:
    Protocol.ledger.CHECKPOINT_SYNC_GLOBAL_MAX_ENTRIES_REQUESTS_PER_WINDOW,
  peerWindowMs: LEDGER_SYNC_PEER_WINDOW_MS,
  peerStatesMax: LEDGER_SYNC_PEER_STATES_MAX,
  streamMax: Protocol.ledger.CHECKPOINT_SYNC_STREAM_MAX,
  streamTimeoutMs: LEDGER_SYNC_STREAM_TIMEOUT_MS,
});

interface PeerBudget {
  requests: number;
  /** 其中的 entries 請求數。 */
  entries: number;
  bytes: number;
  windowStart: number;
  lastSeen: number;
}

/**
 * 固定窗口的請求數與回應位元組預算：每來源各一份，另有所有來源合計的請求數；entries 請求在
 * 兩者之內各有一個更緊的上限。追蹤的來源數有上限，滿時淘汰最久沒有請求的來源。
 */
class CheckpointSyncPeerBudgets {
  /** 來源至目前窗口的預算。 */
  private readonly peers = new Map<string, PeerBudget>();
  /** 目前合計窗口已受理的請求數。 */
  private globalRequests = 0;
  /** 目前合計窗口已受理的 entries 請求數。 */
  private globalEntries = 0;
  /** 目前合計窗口的起始時間。 */
  private globalWindowStart: number;

  constructor(
    /** 本機時鐘，只用於窗口。 */
    private readonly now: () => number,
    /** 窗口長度、每來源上限、合計上限與追蹤的來源數上限。 */
    private readonly limits: CheckpointSyncLimits,
  ) {
    this.globalWindowStart = now();
  }

  /**
   * 記一次請求；合計或這個來源在目前窗口的請求數已到上限時回 false。先看合計：合計已滿時不建立
   * 也不更動這個來源的預算；來源自己的額度已滿時不計入合計。
   */
  admitRequest(peer: string): boolean {
    const at = this.now();
    if (at - this.globalWindowStart > this.limits.peerWindowMs) {
      this.globalRequests = 0;
      this.globalEntries = 0;
      this.globalWindowStart = at;
    }
    if (this.globalRequests + 1 > this.limits.globalMaxRequestsPerWindow) return false;
    let budget = this.peers.get(peer);
    if (budget === undefined || at - budget.windowStart > this.limits.peerWindowMs) {
      if (budget === undefined && this.peers.size >= this.limits.peerStatesMax) this.evictOldest();
      budget = { requests: 0, entries: 0, bytes: 0, windowStart: at, lastSeen: at };
      this.peers.set(peer, budget);
    }
    budget.lastSeen = at;
    if (budget.requests + 1 > this.limits.peerMaxRequestsPerWindow) return false;
    budget.requests++;
    this.globalRequests++;
    return true;
  }

  /**
   * 記一次 entries 請求；必須接在同一個請求的 {@link admitRequest} 通過之後呼叫（窗口已由它
   * 更新）。合計或這個來源在目前窗口的 entries 請求數已到上限時回 false；先看合計，合計已滿時
   * 不佔這個來源的 entries 額度。
   */
  admitEntries(peer: string): boolean {
    const budget = this.peers.get(peer);
    if (budget === undefined) return false;
    if (this.globalEntries + 1 > this.limits.globalMaxEntriesRequestsPerWindow) return false;
    if (budget.entries + 1 > this.limits.peerMaxEntriesRequestsPerWindow) return false;
    budget.entries++;
    this.globalEntries++;
    return true;
  }

  /** 記一筆回應的位元組數；超過這個來源在目前窗口的位元組預算時回 false、不記。 */
  admitResponse(peer: string, bytes: number): boolean {
    const budget = this.peers.get(peer);
    if (budget === undefined || budget.bytes + bytes > this.limits.peerMaxBytesPerWindow)
      return false;
    budget.bytes += bytes;
    return true;
  }

  /** 移除最久沒有請求的來源。 */
  private evictOldest(): void {
    let oldest: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [peer, budget] of this.peers)
      if (budget.lastSeen < oldestAt) {
        oldest = peer;
        oldestAt = budget.lastSeen;
      }
    if (oldest !== undefined) this.peers.delete(oldest);
  }
}

/** 回應端判定無法回答時拋出，帶固定代碼。 */
class CheckpointSyncRefusal extends Error {
  constructor(readonly code: CheckpointSyncErrorCode) {
    super(`checkpoint sync refused: ${code}`);
  }
}

/** 已採納的鏈：由第一代到最新一代的 CID，以及各 CID 的位置。 */
interface AdoptedChain {
  readonly tip: CID;
  readonly cids: CID[];
  readonly positions: Map<CID, number>;
}

// 框內除了各筆 bytes 以外的編碼開銷估計值：整體的鍵與長度欄位，以及每一筆的長度前綴與鍵
// （一筆最多三個欄位：本體、憑證與下一代簽署者集合）。
const RESPONSE_ENVELOPE_BYTES = 256;
const RESPONSE_ITEM_OVERHEAD_BYTES = 64;

/** {@link createCheckpointSyncResponder} 的選項。 */
export interface CheckpointSyncResponderOptions {
  readonly source: CheckpointSyncSource;
  /** 本機時鐘，只用於每來源預算的窗口。 */
  readonly now?: () => number;
  readonly limits?: Partial<CheckpointSyncLimits>;
}

/** 與傳輸無關的回應端：一個請求 bytes 對一個回應 bytes。 */
export interface CheckpointSyncResponder {
  /**
   * 處理來源 peer 的一個請求。回傳回應框的內容；請求無法解讀或超過位元組上限時回 null，
   * 呼叫端應直接中止 stream。對任何輸入都不拋例外。每次呼叫（含無法解讀者）計一次請求；entries
   * 請求另計入 entries 的額度。
   */
  respond(peer: string, request: Uint8Array): Promise<Uint8Array | null>;
}

/** 建立回應端。 */
export function createCheckpointSyncResponder(
  options: CheckpointSyncResponderOptions,
): CheckpointSyncResponder {
  const { source } = options;
  const limits: CheckpointSyncLimits = { ...defaultLimits(), ...options.limits };
  const budgets = new CheckpointSyncPeerBudgets(options.now ?? Date.now, limits);
  let adopted: AdoptedChain | null = null;

  /** 最新已採納的一代；衝突隔離中拋 unavailable，尚無檢查點時回 null。 */
  const adoptedLatest = async (): Promise<{ cid: CID; checkpoint: LedgerCheckpoint } | null> => {
    if ((await source.checkpoints.getConflict()) !== null)
      throw new CheckpointSyncRefusal('unavailable');
    return source.checkpoints.getEvictionBoundary();
  };

  /** 由 latest 沿 previous 往回走出已採納的鏈；latest 只前進一代時在既有結果後面追加。 */
  const adoptedChain = async (latest: {
    cid: CID;
    checkpoint: LedgerCheckpoint;
  }): Promise<AdoptedChain> => {
    if (adopted?.tip === latest.cid) return adopted;
    if (adopted !== null && latest.checkpoint.previous_checkpoint_cid === adopted.tip) {
      const cids = [...adopted.cids, latest.cid];
      const positions = new Map(adopted.positions).set(latest.cid, cids.length - 1);
      return (adopted = { tip: latest.cid, cids, positions });
    }
    const reversed: CID[] = [latest.cid];
    const seen = new Set<CID>(reversed);
    let previous = latest.checkpoint.previous_checkpoint_cid;
    while (previous !== null) {
      if (seen.has(previous) || reversed.length >= LEDGER_CHECKPOINT_HISTORY_MAX)
        throw new CheckpointSyncRefusal('unavailable');
      const body = await source.checkpoints.load(previous);
      if (body === null) throw new CheckpointSyncRefusal('unavailable');
      reversed.push(previous);
      seen.add(previous);
      previous = body.previous_checkpoint_cid;
    }
    const cids = reversed.reverse();
    return (adopted = {
      tip: latest.cid,
      cids,
      positions: new Map(cids.map((cid, index) => [cid, index])),
    });
  };

  /** 讀出一代的本體與憑證；任一不在檢查點庫時拋 unavailable。 */
  const chainItem = async (
    cid: CID,
    known?: LedgerCheckpoint,
  ): Promise<{ checkpoint: LedgerCheckpoint; item: CheckpointSyncChainItem }> => {
    const checkpoint = known ?? (await source.checkpoints.load(cid));
    const certificate = await source.checkpoints.loadCertificate(cid);
    if (checkpoint === null || certificate === null) throw new CheckpointSyncRefusal('unavailable');
    return {
      checkpoint,
      item: {
        body: encodeCheckpointBody(checkpoint),
        certificate: encodeCheckpointCertificate(certificate),
      },
    };
  };

  /**
   * 這一代更換簽署者集合時，讀出本機保存的下一代集合 bytes；沒有更換時回 undefined。本機沒有
   * 這一塊或 CID 與本體不符時拋 unavailable：不回缺少這個欄位的頁。位元組上限由回應的編碼檢查。
   */
  const nextSignerSetOf = async (checkpoint: LedgerCheckpoint): Promise<Uint8Array | undefined> => {
    if (checkpoint.next_signer_set_cid === checkpoint.signer_set_cid) return undefined;
    const bytes = await source.signerSets.get(checkpoint.next_signer_set_cid);
    if (bytes === undefined || cidOfBytes(bytes) !== checkpoint.next_signer_set_cid)
      throw new CheckpointSyncRefusal('unavailable');
    return bytes;
  };

  /**
   * 切面內請求端還沒有的條目，依（時鐘、條目 hash 字串）升冪：扣掉邊界條目、請求端回報的極大
   * 元素中本機切面認得的條目，以及它們在切面內的祖先。切面未就緒、或它的邊界不是 latest 的
   * heads（檢查點庫與 log 的邊界正在換代）時拋 unavailable。
   */
  const missingEntries = (
    latest: { checkpoint: LedgerCheckpoint } | null,
    have: readonly string[],
  ): CheckpointSyncCutMember[] => {
    const view = source.cut?.();
    if (view === undefined) throw new CheckpointSyncRefusal('unavailable');
    const heads = (latest?.checkpoint.log_head_cids ?? []).map(canonicalEntryHash);
    const boundary = view.boundary ?? [];
    if (boundary.length !== heads.length || !heads.every((head) => boundary.includes(head)))
      throw new CheckpointSyncRefusal('unavailable');
    const members = new Map(view.members.map((member) => [member.hash, member]));
    const excluded = new Set<string>(boundary);
    const pending = have.filter((hash) => members.has(hash));
    while (pending.length > 0) {
      const hash = pending.pop()!;
      if (excluded.has(hash)) continue;
      excluded.add(hash);
      for (const parent of members.get(hash)!.next) if (members.has(parent)) pending.push(parent);
    }
    return view.members
      .filter(({ hash }) => !excluded.has(hash))
      .sort((left, right) =>
        left.time !== right.time
          ? left.time - right.time
          : left.hash < right.hash
            ? -1
            : left.hash > right.hash
              ? 1
              : 0,
      );
  };

  const answer = async (request: CheckpointSyncRequest): Promise<CheckpointSyncResponse> => {
    const latest = await adoptedLatest();
    switch (request.kind) {
      case 'latest': {
        if (latest === null) return { kind: 'latest', latest: null };
        return {
          kind: 'latest',
          latest: { cid: latest.cid, ...(await chainItem(latest.cid, latest.checkpoint)).item },
        };
      }
      case 'chain': {
        if (latest === null) {
          if (request.after !== null) throw new CheckpointSyncRefusal('unknown-checkpoint');
          return { kind: 'chain', items: [], latest: null };
        }
        const chain = await adoptedChain(latest);
        const afterPosition = request.after === null ? -1 : chain.positions.get(request.after);
        if (afterPosition === undefined) throw new CheckpointSyncRefusal('unknown-checkpoint');
        const end = Math.min(
          chain.cids.length,
          afterPosition + 1 + Math.min(request.limit, limits.chainPageMaxItems),
        );
        const items: CheckpointSyncChainItem[] = [];
        let size = RESPONSE_ENVELOPE_BYTES;
        for (let position = afterPosition + 1; position < end; position++) {
          const { checkpoint, item } = await chainItem(chain.cids[position]!);
          const nextSignerSet = await nextSignerSetOf(checkpoint);
          size +=
            item.body.byteLength +
            item.certificate.byteLength +
            (nextSignerSet === undefined ? 0 : nextSignerSet.byteLength) +
            RESPONSE_ITEM_OVERHEAD_BYTES;
          if (size > limits.responseMaxBytes) break;
          items.push(nextSignerSet === undefined ? item : { ...item, nextSignerSet });
        }
        if (items.length === 0 && afterPosition + 1 < end)
          throw new CheckpointSyncRefusal('unavailable');
        return { kind: 'chain', items, latest: latest.cid };
      }
      case 'boundary': {
        if (latest === null || request.checkpoint !== latest.cid)
          throw new CheckpointSyncRefusal('not-latest');
        const heads = latest.checkpoint.log_head_cids;
        const entries: Uint8Array[] = [];
        let size = RESPONSE_ENVELOPE_BYTES;
        for (let position = request.offset; position < heads.length; position++) {
          const entry = await source.entries.get(heads[position]!);
          if (
            !(entry instanceof Uint8Array) ||
            entry.byteLength === 0 ||
            entry.byteLength > LEDGER_SYNC_HEAD_MAX_BYTES
          )
            throw new CheckpointSyncRefusal('unavailable');
          size += entry.byteLength + RESPONSE_ITEM_OVERHEAD_BYTES;
          if (size > limits.responseMaxBytes) break;
          entries.push(entry);
        }
        if (entries.length === 0 && request.offset < heads.length)
          throw new CheckpointSyncRefusal('unavailable');
        return { kind: 'boundary', checkpoint: latest.cid, total: heads.length, entries };
      }
      case 'entries': {
        const anchor = latest?.cid ?? null;
        if (request.checkpoint !== anchor) throw new CheckpointSyncRefusal('anchor-mismatch');
        const { after } = request;
        const remaining = missingEntries(latest, request.have).filter(
          ({ time, hash }) =>
            after === null || time > after.time || (time === after.time && hash > after.hash),
        );
        const pageMax = Math.min(request.limit, limits.entriesPageMaxItems);
        const entries: Uint8Array[] = [];
        let size = RESPONSE_ENVELOPE_BYTES;
        for (const { hash } of remaining) {
          if (entries.length >= pageMax) break;
          const entry = await source.entries.get(hash);
          if (
            !(entry instanceof Uint8Array) ||
            entry.byteLength === 0 ||
            entry.byteLength > LEDGER_SYNC_HEAD_MAX_BYTES
          )
            throw new CheckpointSyncRefusal('unavailable');
          size += entry.byteLength + RESPONSE_ITEM_OVERHEAD_BYTES;
          if (size > limits.responseMaxBytes) break;
          entries.push(entry);
        }
        if (entries.length === 0 && remaining.length > 0)
          throw new CheckpointSyncRefusal('unavailable');
        return {
          kind: 'entries',
          checkpoint: anchor,
          entries,
          done: entries.length === remaining.length,
        };
      }
    }
  };

  const refusal = (code: CheckpointSyncErrorCode): Uint8Array =>
    encodeCheckpointSyncResponse({ kind: 'error', code });

  const respond = async (peer: string, requestBytes: Uint8Array): Promise<Uint8Array | null> => {
    const admitted = budgets.admitRequest(peer);
    if (
      !(requestBytes instanceof Uint8Array) ||
      requestBytes.byteLength === 0 ||
      requestBytes.byteLength > limits.requestMaxBytes
    )
      return null;
    if (!admitted) return refusal('rate-limited');
    const request = decodeCheckpointSyncRequest(requestBytes);
    if (request === null) return null;
    if (request.kind === 'entries' && !budgets.admitEntries(peer)) return refusal('rate-limited');
    let response: Uint8Array;
    try {
      response = encodeCheckpointSyncResponse(await answer(request), limits.responseMaxBytes);
    } catch (error) {
      return refusal(error instanceof CheckpointSyncRefusal ? error.code : 'unavailable');
    }
    return budgets.admitResponse(peer, response.byteLength) ? response : refusal('rate-limited');
  };

  return { respond };
}

/** 回應端使用的 libp2p 子集。 */
export interface CheckpointSyncLibp2p {
  handle(
    protocol: string,
    handler: (stream: SyncStream, connection: { remotePeer: unknown }) => void,
  ): Promise<void>;
  unhandle(protocol: string): Promise<void>;
}

/** {@link startCheckpointSyncService} 的選項。 */
export interface CheckpointSyncServiceOptions extends CheckpointSyncResponderOptions {
  readonly libp2p: CheckpointSyncLibp2p;
  /** canonical `/orbitdb/<CID>` 帳本位址；決定協定名稱。 */
  readonly ledgerAddress: string;
  /** 單一 stream 處理失敗（無法解讀的請求、逾時、傳輸錯誤）時通知；不影響其他 stream。 */
  readonly onError?: (error: unknown) => void;
}

/** 已註冊的回應端。 */
export interface CheckpointSyncService {
  /** 註冊的協定名稱。 */
  readonly protocol: string;
  /** 撤除協定、中止進行中的 stream 並等它們結束；可重複呼叫。 */
  stop(): Promise<void>;
}

/**
 * 在 libp2p 上註冊檢查點同步協定的回應端。每條 stream 讀一個請求框、寫一個回應框後關閉；
 * 同時處理的 stream 數到上限時新的 stream 立即中止；無法解讀的請求、空框、超過上限的框與
 * 逾時都中止 stream、不寫回應。
 */
export async function startCheckpointSyncService(
  options: CheckpointSyncServiceOptions,
): Promise<CheckpointSyncService> {
  const limits: CheckpointSyncLimits = { ...defaultLimits(), ...options.limits };
  const responder = createCheckpointSyncResponder(options);
  const protocol = checkpointSyncProtocolId(options.ledgerAddress);
  const pool = new SyncTaskPool(limits.streamMax);
  const activeStreams = new Set<SyncStream>();
  const reportError = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // 通知端的錯誤不影響回應端。
    }
  };

  /** 在時限內完成 work；逾時中止 stream。 */
  const withDeadline = async (stream: SyncStream, work: () => Promise<void>): Promise<void> => {
    activeStreams.add(stream);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('checkpoint sync stream timed out');
        stream.abort?.(error);
        reject(error);
      }, limits.streamTimeoutMs);
    });
    try {
      await Promise.race([work(), deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      activeStreams.delete(stream);
    }
  };

  const handleStream = (stream: SyncStream, connection: { remotePeer: unknown }): void => {
    const peer = String(connection.remotePeer);
    const accepted = pool.tryRun(async () => {
      try {
        await withDeadline(stream, async () => {
          const request = await readCheckpointSyncFrame(stream, limits.requestMaxBytes);
          const response = await responder.respond(peer, request);
          if (response === null) throw new Error('checkpoint sync request is malformed');
          await writeCheckpointSyncFrame(stream, response);
          await stream.close();
        });
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        stream.abort?.(error);
        throw error;
      }
    }, reportError);
    if (!accepted) stream.abort?.(new Error('checkpoint sync concurrency limit exceeded'));
  };

  await options.libp2p.handle(protocol, handleStream);
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    const errors: unknown[] = [];
    try {
      await options.libp2p.unhandle(protocol);
    } catch (error) {
      errors.push(error);
    }
    const reason = new Error('checkpoint sync stopped');
    for (const stream of [...activeStreams]) {
      try {
        if (stream.abort !== undefined) stream.abort(reason);
        else await stream.close();
      } catch (error) {
        errors.push(error);
      }
    }
    await pool.drain();
    if (errors.length > 0) throw new AggregateError(errors, 'checkpoint sync stop failed');
  };
  return { protocol, stop };
}
