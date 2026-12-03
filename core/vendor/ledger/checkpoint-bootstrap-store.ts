/**
 * 以簽章鏈信任某一代檢查點為起點時，把已驗證的檢查點鏈與最新一代的邊界條目落到本機。
 *
 * 落盤順序固定：各代本體與憑證（由舊到新）→ 更換後的簽署者集合塊 → 邊界條目 → 同步中標記 →
 * latest。latest 是最後一步，也是唯一讓節點之後以這條鏈啟動的一步；在它之前中斷，本機的 latest
 * 仍未設定，已寫入的本體、憑證、集合塊與條目都是內容定址的資料，以同一份或更長的鏈重跑一次即
 * 收斂。檢查點庫必須保存整條鏈的每一代：之後採納新的檢查點時會沿鏈往回讀，缺任何一代都無法
 * 採納。更換簽署者集合的各代，更換後的集合塊存進內容儲存：節點之後回答別人的鏈查詢時要附上它。
 *
 * 已有檢查點的節點以本機最新一代為起點換到較新的一代時（base 不為 null），鏈只含本機最新一代
 * 之後的各代，其餘相同：本機原有的各代留在檢查點庫，latest 由本機原本的一代改為最新一代。
 *
 * 本模組不驗證簽章鏈（輸入必須已通過 checkpoint-chain 的驗證），也不驗證條目內容：條目的准入、
 * 存取控制與簽章由 writeBoundaryEntries 指向的寫入方負責。
 */
import type { CID } from '@open4wd/interfaces';
import { canonicalEntryBlockHash } from './bounded-storage';
import { checkpointBodyCid } from './checkpoint-body';
import type { VerifiedCheckpoint } from './checkpoint-chain';
import type { CheckpointStore } from './checkpoint-store';
import type { CheckpointSyncMarkerStore } from './checkpoint-sync-marker';
import { cidOfBytes } from './state-codec';

/** 落盤被拒的固定代碼。 */
export const CHECKPOINT_BOOTSTRAP_REJECTED = 'checkpoint-bootstrap-rejected';

/** 落盤被拒的原因。 */
export type CheckpointBootstrapRejectReason =
  /**
   * 鏈是空的、不是由起點（創世，或指定的本機一代）起算的連續各代，某一代的 CID、憑證與本體不符，
   * 或更換簽署者集合的一代沒有帶 CID 相符的更換後集合。
   */
  | 'invalid-chain'
  /** 邊界條目與最新一代的 log_head_cids 不是逐筆對應。 */
  | 'boundary-mismatch'
  /** 本機的 latest 既不是起點那一代，也不是鏈的最新一代。 */
  | 'already-initialized'
  /** 本機檢查點庫在衝突隔離中。 */
  | 'conflict-quarantine';

/** 輸入或本機狀態不允許落盤；拋出時還沒有寫入任何東西。 */
export class CheckpointBootstrapError extends Error {
  /** 固定代碼，見 {@link CHECKPOINT_BOOTSTRAP_REJECTED}。 */
  readonly code = CHECKPOINT_BOOTSTRAP_REJECTED;

  constructor(/** 被拒的原因。 */ readonly reason: CheckpointBootstrapRejectReason) {
    super(`checkpoint bootstrap rejected: ${reason}`);
    this.name = 'CheckpointBootstrapError';
  }
}

/** {@link persistCheckpointBootstrap} 的輸入。 */
export interface CheckpointBootstrapInput {
  /** 本機檢查點庫。 */
  readonly checkpoints: Pick<
    CheckpointStore,
    'save' | 'saveCertificate' | 'getEvictionBoundary' | 'getConflict' | 'getRevision' | 'setLatest'
  >;
  /** 本機的同步中標記。 */
  readonly marker: Pick<CheckpointSyncMarkerStore, 'set'>;
  /**
   * 本節點採納檢查點的方式。full-refold 時寫入同步中標記（之後第一次以全量重算採納成功時清除）；
   * quorum-follow 的節點不重算，標記對它沒有意義，不寫入也不更動。
   */
  readonly adoptionMode: 'full-refold' | 'quorum-follow';
  /**
   * 鏈的起點：null（省略）表示由創世起算，本機必須尚無 latest；給定本機最新已採納的一代時，鏈
   * 由它的下一代起算，本機的 latest 必須就是它。
   */
  readonly base?: CID | null;
  /**
   * 已驗證的鏈：由起點後第一代到最新一代，由舊到新。更換簽署者集合的一代（本體的
   * next_signer_set_cid 與 signer_set_cid 不同）必須帶更換後集合的 bytes。
   */
  readonly chain: readonly (Pick<VerifiedCheckpoint, 'cid' | 'checkpoint' | 'certificate'> & {
    readonly nextSignerSet?: Uint8Array;
  })[];
  /**
   * 本機內容儲存：存入一個簽署者集合塊並 pin。cid 已與 bytes 比對；同一塊重複存入不得改變內容
   * （重跑時會以相同的輸入再呼叫）。
   */
  readonly signerSets: { save(cid: CID, bytes: Uint8Array): Promise<void> };
  /** 最新一代 log_head_cids 所指的條目 bytes，與 log_head_cids 逐筆對應。 */
  readonly boundaryEntries: readonly Uint8Array[];
  /**
   * 驗證並寫入邊界條目。必須讓每一筆經過與本機既有邊界條目相同的驗證（canonical validator、
   * access controller、條目簽章），而且全部通過才寫入；任何一筆不合格時拋出，不留下任何條目。
   * 正式組裝以「帶著這些條目、以 heads 為邊界開 log」實作。重跑時會以相同的輸入再呼叫一次。
   */
  readonly writeBoundaryEntries: (
    heads: readonly string[],
    entries: readonly Uint8Array[],
  ) => Promise<void>;
}

/** 落盤結果。 */
export interface CheckpointBootstrapOutcome {
  /** 本機現在的 latest。 */
  readonly latest: CID;
  /** 呼叫前本機的 latest 是否已經是這一代（先前的落盤已完成）。 */
  readonly alreadyLatest: boolean;
}

function assertChain(chain: CheckpointBootstrapInput['chain'], base: CID | null): void {
  if (!Array.isArray(chain) || chain.length === 0)
    throw new CheckpointBootstrapError('invalid-chain');
  let previous: CID | null = base;
  for (const link of chain) {
    let cid: CID;
    try {
      cid = checkpointBodyCid(link.checkpoint);
    } catch {
      throw new CheckpointBootstrapError('invalid-chain');
    }
    if (
      cid !== link.cid ||
      link.checkpoint.previous_checkpoint_cid !== previous ||
      link.certificate.checkpoint_cid !== link.cid
    )
      throw new CheckpointBootstrapError('invalid-chain');
    const rotates = link.checkpoint.next_signer_set_cid !== link.checkpoint.signer_set_cid;
    const attached = link.nextSignerSet;
    if (
      attached === undefined
        ? rotates
        : !(attached instanceof Uint8Array) ||
          cidOfBytes(attached) !== link.checkpoint.next_signer_set_cid
    )
      throw new CheckpointBootstrapError('invalid-chain');
    previous = link.cid;
  }
}

function assertBoundary(heads: readonly string[], entries: readonly Uint8Array[]): void {
  if (!Array.isArray(entries) || entries.length !== heads.length)
    throw new CheckpointBootstrapError('boundary-mismatch');
  for (const [index, bytes] of entries.entries())
    if (
      !(bytes instanceof Uint8Array) ||
      canonicalEntryBlockHash(cidOfBytes(bytes)) !== heads[index]
    )
      throw new CheckpointBootstrapError('boundary-mismatch');
}

/**
 * 把已驗證的鏈與最新一代的邊界條目落到本機，最後把 latest 設為最新一代。
 *
 * 本機的 latest 必須是起點（由創世起算時為尚無 latest），或先前以同一條鏈落盤而已是最新一代。
 * 輸入或本機狀態不允許時拋 {@link CheckpointBootstrapError}，此時還沒有任何寫入；寫入途中的失敗
 * 原樣拋出，latest 維持原值，重跑即可。
 *
 * @throws CheckpointBootstrapError 輸入的鏈或邊界條目不合格、本機 latest 已是別的一代，或本機在
 * 衝突隔離中。
 * @throws TypeError adoptionMode 不是已知的兩種。
 */
export async function persistCheckpointBootstrap(
  input: CheckpointBootstrapInput,
): Promise<CheckpointBootstrapOutcome> {
  const { checkpoints, chain } = input;
  if (input.adoptionMode !== 'full-refold' && input.adoptionMode !== 'quorum-follow')
    throw new TypeError('unknown checkpoint adoption mode');
  const base = input.base ?? null;
  assertChain(chain, base);
  const tip = chain.at(-1)!;
  const heads = tip.checkpoint.log_head_cids;
  assertBoundary(heads, input.boundaryEntries);
  if ((await checkpoints.getConflict()) !== null)
    throw new CheckpointBootstrapError('conflict-quarantine');
  // revision 在檢查本機狀態之前讀：途中若有別的寫入者改了 control，最後的 latest 寫入會因
  // revision 不符而失敗，不會蓋掉對方的結果。
  const revision = await checkpoints.getRevision();
  const existing = await checkpoints.getEvictionBoundary();
  const existingCid = existing?.cid ?? null;
  if (existingCid !== base && existingCid !== tip.cid)
    throw new CheckpointBootstrapError('already-initialized');

  for (const link of chain) {
    await checkpoints.save(link.cid, link.checkpoint);
    await checkpoints.saveCertificate(link.cid, link.certificate);
  }
  for (const link of chain)
    if (link.checkpoint.next_signer_set_cid !== link.checkpoint.signer_set_cid)
      await input.signerSets.save(link.checkpoint.next_signer_set_cid, link.nextSignerSet!);
  await input.writeBoundaryEntries(heads, input.boundaryEntries);
  if (input.adoptionMode === 'full-refold') await input.marker.set(tip.cid);
  if (existingCid !== tip.cid) await checkpoints.setLatest(tip.cid, revision);
  return { latest: tip.cid, alreadyLatest: existingCid === tip.cid };
}
