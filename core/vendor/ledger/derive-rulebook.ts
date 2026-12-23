/**
 * 鏈錨定 derive 規則簿。
 *
 * 規則 epoch 只能由已編譯進 client 的 entry CID 邊界推進：錨點本身仍套舊規則，
 * 成功 fold 後才切換 epoch，所以下一筆 accepted entry 才開始使用新規則。
 *
 * 狀態所記的 epoch 不在規則簿內（例如較舊的 client 取得了較新檢查點的狀態）時，這個 client 無法
 * 折疊其後的任何條目：一律以 {@link LedgerRuleEpochUnknownError} 回報，不當成單筆條目不被接受。
 */
import type { CID, LedgerEvent, Timestamp } from '@open4wd/interfaces';
import { applyEvent, type ApplierRegistry, type DerivedState } from './derived-state';

/** 成形步驟讀取的檢查點本體欄位。 */
export interface CheckpointFormingBody {
  readonly timestamp: Timestamp;
  readonly previousCheckpointCid: CID | null;
  /** 依本體的 canonical 順序 */
  readonly logHeadCids: readonly CID[];
}

/**
 * 檢查點狀態成形時對折疊後狀態執行的步驟。純函式：只讀傳入的狀態與本體欄位；提案、覆核與全量重算
 * 採納以同樣的輸入得到逐位相同的狀態。
 */
export type CheckpointFormingStep = (
  state: DerivedState,
  body: CheckpointFormingBody,
) => DerivedState;

/** 一段由 entry CID 錨點啟用的 derive logic 與 reducer registry。 */
export interface DeriveEra {
  readonly id: string;
  readonly deriveLogicVersion: number;
  readonly activation: { readonly afterEntryCid: string } | null;
  readonly registry: ApplierRegistry;
  /** 狀態守門：回 false 的條目不被接受，狀態不變、事件鍵不記入去重集合；省略時全部交給 reducer。 */
  readonly statefulGuard?: (state: DerivedState, event: LedgerEvent) => boolean;
  /** 檢查點成形步驟；沒有成形工作的規則簿回傳原狀態。 */
  readonly formCheckpoint: CheckpointFormingStep;
}

/** 由 genesis 起依序排列、編譯進 client 的 derive eras。 */
export interface DeriveRulebook {
  readonly genesisEraId: string;
  readonly eras: readonly DeriveEra[];
}

/** 狀態所記的規則 epoch 不在本機規則簿內的固定代碼。 */
export const LEDGER_RULE_EPOCH_UNKNOWN = 'ledger-rule-epoch-unknown';

/**
 * 狀態所記的規則 epoch 不在本機規則簿內：這個 client 不認得該狀態之後使用的規則，不能折疊。重試或
 * 等待不會恢復，出口是換成認得這個 epoch 的 client。
 */
export class LedgerRuleEpochUnknownError extends Error {
  /** 固定代碼，見 {@link LEDGER_RULE_EPOCH_UNKNOWN}。 */
  readonly code = LEDGER_RULE_EPOCH_UNKNOWN;

  constructor(
    /** 狀態所記的 epoch。 */ readonly epoch: string,
    /** 本機規則簿內的 epoch，依規則簿順序。 */ readonly known: readonly string[],
  ) {
    super(`unknown derive rule epoch: ${epoch}`);
    this.name = 'LedgerRuleEpochUnknownError';
  }
}

/**
 * 確認 epoch 在已知的 epoch 之內。
 *
 * @param epoch 狀態所記的 epoch。
 * @param known 本機認得的 epoch。
 * @throws LedgerRuleEpochUnknownError epoch 不在 known 內。
 */
export function assertKnownRuleEpoch(epoch: string, known: readonly string[]): void {
  if (!known.includes(epoch)) throw new LedgerRuleEpochUnknownError(epoch, [...known]);
}

/** Stateful guard 是否接受 entry，以及相應的下一個 derived state。 */
export interface LedgerEntryFoldResult {
  readonly accepted: boolean;
  readonly state: DerivedState;
}

function validateRulebook(rulebook: DeriveRulebook): void {
  if (rulebook.eras.length === 0) throw new Error('derive rulebook must contain an era');
  const ids = new Set<string>();
  const anchors = new Set<string>();
  let genesisCount = 0;
  for (const era of rulebook.eras) {
    if (era.id.length === 0 || ids.has(era.id)) throw new Error('derive era id must be unique');
    ids.add(era.id);
    if (!Number.isSafeInteger(era.deriveLogicVersion) || era.deriveLogicVersion < 1)
      throw new Error('derive logic version must be a positive integer');
    if (era.activation === null) {
      genesisCount++;
      if (era.id !== rulebook.genesisEraId)
        throw new Error('only the genesis derive era may omit activation');
      continue;
    }
    if (era.activation.afterEntryCid.length === 0)
      throw new Error('derive era activation anchor must be non-empty');
    if (anchors.has(era.activation.afterEntryCid))
      throw new Error('derive era activation anchors must be unique');
    anchors.add(era.activation.afterEntryCid);
  }
  if (genesisCount !== 1 || rulebook.eras[0]?.id !== rulebook.genesisEraId)
    throw new Error('derive rulebook must start with exactly one genesis era');
}

/** 為尚無升級錨點的部署建立單一 genesis era rulebook。 */
export function singleEraRulebook(
  id: string,
  deriveLogicVersion: number,
  registry: ApplierRegistry,
  formCheckpoint: CheckpointFormingStep,
  statefulGuard?: DeriveEra['statefulGuard'],
): DeriveRulebook {
  const era: DeriveEra = { id, deriveLogicVersion, activation: null, registry, formCheckpoint };
  const rulebook: DeriveRulebook = {
    genesisEraId: id,
    eras: [statefulGuard === undefined ? era : { ...era, statefulGuard }],
  };
  validateRulebook(rulebook);
  return rulebook;
}

/** 狀態所記 epoch 在規則簿中的位置；不在規則簿內時拋 LedgerRuleEpochUnknownError。 */
function eraIndexOf(state: DerivedState, rulebook: DeriveRulebook): number {
  validateRulebook(rulebook);
  const eraIndex = rulebook.eras.findIndex((era) => era.id === state.deriveRuleEpoch);
  if (eraIndex < 0)
    throw new LedgerRuleEpochUnknownError(
      state.deriveRuleEpoch,
      rulebook.eras.map((era) => era.id),
    );
  return eraIndex;
}

/**
 * 以狀態所記 epoch 的 era 執行檢查點成形步驟。
 *
 * @param state 折疊完畢的狀態。
 * @param body 檢查點本體的三個欄位。
 * @param rulebook 規則簿。
 * @throws LedgerRuleEpochUnknownError 狀態所記的 epoch 不在規則簿內。
 */
export function formCheckpointState(
  state: DerivedState,
  body: CheckpointFormingBody,
  rulebook: DeriveRulebook,
): DerivedState {
  return rulebook.eras[eraIndexOf(state, rulebook)]!.formCheckpoint(state, body);
}

/**
 * 以目前 era guard/reducers fold entry，並在錨點後切換下一 era。
 *
 * @throws LedgerRuleEpochUnknownError 狀態所記的 epoch 不在規則簿內。
 */
export function applyLedgerEntry(
  state: DerivedState,
  event: LedgerEvent,
  entryCid: string,
  rulebook: DeriveRulebook,
): LedgerEntryFoldResult {
  const eraIndex = eraIndexOf(state, rulebook);
  const era = rulebook.eras[eraIndex]!;
  if (era.statefulGuard !== undefined && !era.statefulGuard(state, event))
    return { accepted: false, state };

  let nextState = applyEvent(state, event, era.registry, { entryCid });
  const nextEra = rulebook.eras[eraIndex + 1];
  if (nextEra?.activation?.afterEntryCid === entryCid)
    nextState = { ...nextState, deriveRuleEpoch: nextEra.id };
  return { accepted: true, state: nextState };
}
