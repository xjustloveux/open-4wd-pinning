/**
 * 檢查點控制事件的保留批次判定（LEDGER-R-110；issue 001563）。切面 S 超過業務上限後，join 與
 * 本機提交只收「保留批次」：整批每一筆都是本代簽署者對目前錨寫的檢查點提案或投票事件，且 S 內
 * 沒有相同事件內容的條目。定稿公告與業務條目都不屬保留類別。
 *
 * log 層不讀帳本狀態：誰是本代簽署者、目前的錨是哪一個、哪些提案已被待定稿索引保留，由帳本層
 * 以 {@link LedgerReservedControlAuthority} 提供；沒有提供時沒有保留類別。本檔只有純函式，判定
 * 只決定條目是否可佔用保留區，不改變條目有效性、待定稿索引或檢查點有效性。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import type { CID, PeerId } from '@open4wd/interfaces';

const PROPOSAL_TYPE = 'ledger-checkpoint-proposal';
const SIGNATURE_TYPE = 'ledger-checkpoint-signature';
const ANNOUNCEMENT_TYPE = 'ledger-checkpoint-certificate';

/** 事件內容的確定性摘要（dag-cbor 編碼的 SHA-256，十六進位）；無法編碼時回 null。 */
export function ledgerEventKey(value: unknown): string | null {
  try {
    return Array.from(sha256(dagCbor.encode(value)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  } catch {
    return null;
  }
}

/** 帳本層提供給 log 層的保留類別判定依據；必須同步、唯讀。 */
export interface LedgerReservedControlAuthority {
  /**
   * 目前檢查點錨的 `log_head_cids`；尚無檢查點或錨沒有 heads 時為 null。與 log 的邊界不一致時
   * （定稿或採納途中），log 層視為沒有保留類別。
   */
  readonly anchorHeads: readonly string[] | null;
  /** 事件是否為本代簽署者對目前錨寫的檢查點提案，或投給已保留提案的投票。 */
  admits(event: unknown): boolean;
}

/** 建立判定依據所需的帳本狀態。 */
export interface LedgerReservedControlAuthorityInput {
  /** 目前檢查點錨的本體 CID；創世為 null。 */
  readonly anchor: CID | null;
  /** 錨的 `log_head_cids`；創世或空 heads 傳 null 或空陣列。 */
  readonly anchorHeads: readonly string[] | null;
  /** 錨的前代 signer set（本代簽署者）。 */
  readonly signers: Iterable<PeerId>;
  /** 待定稿索引是否已保留這個提案本體；每次判定即時查詢。 */
  readonly retainsProposal: (checkpointCid: CID) => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 由錨、本代簽署者與待定稿索引建立判定依據。事件的 base 單簽與提案簽章已由條目准入驗過，這裡只看
 * 成員資格與錨。
 *
 * @param input 帳本層目前的錨、簽署者名單與提案保留查詢。
 * @returns 可交給 log 的判定依據；簽署者名單在此複製，之後換錨或換名單要重新建立。
 */
export function createLedgerReservedControlAuthority(
  input: LedgerReservedControlAuthorityInput,
): LedgerReservedControlAuthority {
  const signers = new Set<string>(input.signers);
  const anchor = input.anchor;
  const anchorHeads =
    input.anchorHeads === null || input.anchorHeads.length === 0 ? null : [...input.anchorHeads];
  return {
    anchorHeads,
    admits: (event) => {
      if (!isRecord(event)) return false;
      const peerId = event['peerId'];
      if (typeof peerId !== 'string' || !signers.has(peerId)) return false;
      if (event['type'] === PROPOSAL_TYPE) {
        const checkpoint = event['checkpoint'];
        if (!isRecord(checkpoint) || !('previous_checkpoint_cid' in checkpoint)) return false;
        return checkpoint['previous_checkpoint_cid'] === anchor;
      }
      if (event['type'] === SIGNATURE_TYPE) {
        const checkpointCid = event['checkpointCid'];
        return typeof checkpointCid === 'string' && input.retainsProposal(checkpointCid as CID);
      }
      return false;
    },
  };
}

function sameHeadSet(left: readonly string[] | null, right: readonly string[] | null): boolean {
  const a = left === null ? [] : left;
  const b = right === null ? [] : right;
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return set.size === a.length && b.every((head) => set.has(head));
}

/** 整批判定時 log 層提供的本機狀態。 */
export interface ReservedControlBatchContext {
  /** 帳本層提供的判定依據；null 表示沒有保留類別。 */
  readonly authority: LedgerReservedControlAuthority | null;
  /** log 目前的邊界（最新已採納檢查點的 heads）；尚無邊界為 null。 */
  readonly boundary: readonly string[] | null;
  /** S 內是否已有相同事件鍵的條目。 */
  readonly hasEventKey: (eventKey: string) => boolean;
}

/**
 * 判定一批條目（本機提交的一筆，或遠端 join 的 head 加同批祖先）是否為保留批次。任何一項不符就
 * 回 false，由呼叫端套用一般的業務上限。
 *
 * @param events 批次中每一筆條目的事件內容。
 * @param context 判定依據、log 邊界與 S 內既有事件鍵的查詢。
 * @returns 整批每一筆都符合保留類別時為 true。
 */
export function isReservedControlBatch(
  events: readonly unknown[],
  context: ReservedControlBatchContext,
): boolean {
  const authority = context.authority;
  if (authority === null || events.length === 0) return false;
  if (!sameHeadSet(authority.anchorHeads, context.boundary)) return false;
  const batchKeys = new Set<string>();
  for (const event of events) {
    // 型別在這裡再把關一次：判定依據即使誤收，業務條目與定稿公告也進不了保留區。
    if (!isCheckpointControlEventValue(event)) return false;
    const key = ledgerEventKey(event);
    if (key === null || batchKeys.has(key) || context.hasEventKey(key)) return false;
    batchKeys.add(key);
    if (!authority.admits(event)) return false;
  }
  return true;
}

/** 事件是否為檢查點提案或投票（保留類別可能包含的兩種型別）。 */
export function isCheckpointControlEventValue(value: unknown): boolean {
  return isRecord(value) && (value['type'] === PROPOSAL_TYPE || value['type'] === SIGNATURE_TYPE);
}

/** 事件是否為定稿公告；不屬保留類別，log 層只在容量拒絕時用它挑出要交給帳本層的條目。 */
export function isCheckpointAnnouncementValue(value: unknown): boolean {
  return isRecord(value) && value['type'] === ANNOUNCEMENT_TYPE;
}
