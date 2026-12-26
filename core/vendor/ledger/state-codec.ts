/**
 * DerivedState 決定性序列化（記憶體 Map/Set 視圖 ↔ dag-cbor 塊）——Map→plain
 * Record（dag-cbor canonical 鍵排序＝插入序無關）、Set→字典序排序陣列（陣列序
 * dag-cbor 不管、必須自排）、bigint 原樣；解碼側⭐bigint 歸一（安全範圍整數
 * dag-cbor 解回 number——貨幣欄位逐一還原，同 event-codec 坑）。塊身分＝
 * CIDv1(dag-cbor, sha2-256)，內容定址＝跨 peer 重算比對的完整性錨。
 */
import * as dagCbor from '@ipld/dag-cbor';
import type { CID, PeerId, Timestamp } from '@open4wd/interfaces';
import { Protocol } from '@open4wd/system-constants';
import { peerIdToPublicKey } from '../key-manager/ed25519';
import { isEconomyConfigShape, validateEconomyConfig, type EconomyConfig } from '../economy/config';
import { decodeAppliedEventKeys, encodeAppliedEventKeys } from './applied-event-keys';
import { cidOfDagCborBytes } from './content-cid';
import { isEventOrderKey, isEventOrderTimestamp } from './event-order-mark';
import type { ColdPartitionKey } from './derive-utils';
import type {
  ArbitrationCaseRecord,
  ArbitrationVoteRecord,
  ColdMatchPartition,
  CreatorRatingMilestone,
  DerivedState,
  ForkLineage,
  MatchRecord,
  MonthlyEconomyFlow,
  UgcRatingStat,
  UgcRecord,
  UgcSponsorStat,
  UgcUsageStat,
} from './derived-state';
import { isArbitrationDrawId } from './derived-state';
import { FORK_LINEAGE_MAX_ANCESTORS } from '../ugc-fork/config';
import { asBigInt, reviveFingerprint } from '../ugc-fork/fingerprint-wire';
import { validateUgcPresentationMetadata } from '../ugc-fork/presentation';
import type { MatchEconomySettlement } from './events';
import { cachedPeerIdCheck, isWorkCidOf } from './work-root';

/** Governance signer-set content block 的 canonical byte 上限。 */
export const LEDGER_SIGNER_SET_MAX_BYTES = 16 * 1024;
/** 完整 derived-state checkpoint block 的 canonical byte 上限。 */
export const LEDGER_DERIVED_STATE_MAX_BYTES = 16 * 1024 * 1024;
/** 單一 cold match partition block 的 canonical byte 上限。 */
export const LEDGER_COLD_PARTITION_MAX_BYTES = 8 * 1024 * 1024;

/** dag-cbor bytes 的 CIDv1（字串形＝專案 CID brand） */
export function cidOfBytes(bytes: Uint8Array): CID {
  return cidOfDagCborBytes(bytes);
}

// ── 泛型轉換 ──

function mapToRecord<V, W = V>(
  source: ReadonlyMap<string, V>,
  mapValue?: (value: V) => W,
): Record<string, W> {
  const record: Record<string, W> = {};
  for (const [key, value] of source)
    record[key] = mapValue === undefined ? (value as unknown as W) : mapValue(value);
  return record;
}

function recordToMap<V, W = V, K extends string = string>(
  source: Record<string, V>,
  mapValue?: (value: V, key: string) => W,
): Map<K, W> {
  const map = new Map<K, W>();
  for (const [key, value] of Object.entries(source))
    map.set(key as K, mapValue === undefined ? (value as unknown as W) : mapValue(value, key));
  return map;
}

function setToSortedArray(source: ReadonlySet<string>): string[] {
  return [...source].sort();
}

// ── MatchRecord 與 wire 互轉 ──

function settlementFromWire(wire: Record<string, unknown>): MatchEconomySettlement {
  const shares = (list: unknown): Record<string, unknown>[] =>
    (list as Record<string, unknown>[]).map((share) => ({
      ...share,
      amount: asBigInt(share['amount']),
    }));
  return {
    ...(wire as unknown as MatchEconomySettlement),
    matchPrizes: shares(wire['matchPrizes']) as unknown as MatchEconomySettlement['matchPrizes'],
    royalties: shares(wire['royalties']) as unknown as MatchEconomySettlement['royalties'],
  };
}

function matchRecordToWire(record: MatchRecord): Record<string, unknown> {
  return {
    ...record,
    loadouts: mapToRecord(record.loadouts),
    clientVersions: mapToRecord(record.clientVersions),
  };
}

function matchRecordFromWire(wire: Record<string, unknown>): MatchRecord {
  return {
    ...(wire as unknown as MatchRecord),
    loadouts: recordToMap(wire['loadouts'] as Record<string, never>),
    clientVersions: recordToMap(wire['clientVersions'] as Record<string, never>),
    settlement: settlementFromWire(wire['settlement'] as Record<string, unknown>),
    economyOutcome: {
      ...(wire['economyOutcome'] as MatchRecord['economyOutcome']),
      mintedTotal: asBigInt((wire['economyOutcome'] as Record<string, unknown>)['mintedTotal']),
    },
  };
}

// ── UgcRecord ↔ wire（metadata.fingerprint bigint 復原：共用 ugc-fork/fingerprint-wire 規約） ──

/** 退役順序標記的欄位集合（嚴格解碼：多欄或缺欄都拒絕）。 */
const RETIREMENT_ORDER_MARK_FIELDS = ['at', 'eventKey'];

/** 退役順序標記：null，或恰含非負安全整數時戳 at 與事件鍵 eventKey 的紀錄。欄位缺漏（undefined）不接受。 */
function isRetirementOrderMark(value: unknown): boolean {
  if (value === null) return true;
  return (
    isWireRecord(value) &&
    hasExactFields(value, RETIREMENT_ORDER_MARK_FIELDS) &&
    isEventOrderTimestamp(value['at']) &&
    isEventOrderKey(value['eventKey'])
  );
}

function ugcRecordFromWire(
  wire: Record<string, unknown>,
  key: string,
  isAuthor: ReturnType<typeof cachedPeerIdCheck>,
): UgcRecord {
  if (wire['cid'] !== key) throw new TypeError('ugc record key does not match its cid');
  if (!isWorkCidOf(wire['cid'], wire['author'], wire['content'], isAuthor))
    throw new TypeError('ugc record cid does not match its author and content');
  if (!validateUgcPresentationMetadata(wire['presentation']))
    throw new TypeError('ugc record presentation is missing or invalid');
  if (
    typeof wire['presentationRevision'] !== 'number' ||
    !Number.isSafeInteger(wire['presentationRevision']) ||
    wire['presentationRevision'] < 0
  )
    throw new TypeError('ugc record presentationRevision is missing or invalid');
  if (
    typeof wire['presentationUpdatedAt'] !== 'number' ||
    !Number.isSafeInteger(wire['presentationUpdatedAt']) ||
    wire['presentationUpdatedAt'] < 0
  )
    throw new TypeError('ugc record presentationUpdatedAt is missing or invalid');
  if (!isRetirementOrderMark(wire['retirementOrderMark']))
    throw new TypeError('ugc record retirementOrderMark is missing or invalid');
  const metadata = wire['metadata'] as Record<string, unknown> | undefined;
  const fingerprint = metadata?.['fingerprint'] as Record<string, unknown> | undefined;
  return {
    ...wire,
    ...(metadata !== undefined && fingerprint !== undefined
      ? { metadata: { ...metadata, fingerprint: reviveFingerprint(fingerprint) } }
      : {}),
  } as unknown as UgcRecord;
}

// ── UgcSponsorStat 與 wire 互轉 ──

function sponsorStatFromWire(wire: Record<string, unknown>): UgcSponsorStat {
  return {
    ...(wire as unknown as UgcSponsorStat),
    sponsoredTotalMinor: asBigInt(wire['sponsoredTotalMinor']),
  };
}

// ── UgcUsageStat 與 wire 互轉 ──

function usageStatToWire(stat: UgcUsageStat): Record<string, unknown> {
  return {
    ...stat,
    uniqueUsers: setToSortedArray(stat.uniqueUsers),
    lastRoyaltyAtByPlayer: mapToRecord(stat.lastRoyaltyAtByPlayer),
  };
}

function usageStatFromWire(wire: Record<string, unknown>): UgcUsageStat {
  return {
    ...(wire as unknown as UgcUsageStat),
    uniqueUsers: new Set(wire['uniqueUsers'] as PeerId[]),
    lastRoyaltyAtByPlayer: recordToMap(
      wire['lastRoyaltyAtByPlayer'] as Record<string, Timestamp>,
    ) as ReadonlyMap<PeerId, Timestamp>,
    totalRoyaltyMinted: asBigInt(wire['totalRoyaltyMinted']),
  };
}

// ── UgcRatingStat 與 wire 互轉（評分時序守門的共識欄位：形狀不合時解碼失敗） ──

function isWireRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 現票條目的欄位集合（嚴格解碼：多欄或缺欄都拒絕）。 */
const RATING_VOTE_FIELDS = ['eventKey', 'ratedAt', 'score', 'weightX100'];
/** 撤回紀錄的欄位集合（嚴格解碼：多欄或缺欄都拒絕）。 */
const RATING_REVOCATION_FIELDS = ['eventKey', 'revokedAt'];

function hasExactFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === fields.length && keys.every((key, index) => key === fields[index]);
}

/**
 * 解碼一筆評分統計：現票與撤回紀錄的條目各自恰含固定欄位，都要帶非負安全整數時戳與事件鍵
 * （LEDGER_FOLD_EVENT_KEY_BYTES bytes 的小寫十六進位），同一評分者不得同時出現在現票與撤回紀錄；
 * 評分值欄位 computedRatingX100 恰在 voteCount ≥ 1 時存在。
 */
function ugcRatingStatFromWire(wireStat: Record<string, never>): UgcRatingStat {
  const votes: unknown = wireStat['explicitVotes'];
  const revocations: unknown = wireStat['revocations'];
  if (!isWireRecord(votes) || !isWireRecord(revocations))
    throw new TypeError('ugc rating stat votes or revocations are missing');
  for (const vote of Object.values(votes))
    if (
      !isWireRecord(vote) ||
      !hasExactFields(vote, RATING_VOTE_FIELDS) ||
      !isEventOrderTimestamp(vote['ratedAt']) ||
      !isEventOrderKey(vote['eventKey'])
    )
      throw new TypeError('ugc rating vote order mark is invalid');
  for (const [rater, revocation] of Object.entries(revocations))
    if (
      Object.hasOwn(votes, rater) ||
      !isWireRecord(revocation) ||
      !hasExactFields(revocation, RATING_REVOCATION_FIELDS) ||
      !isEventOrderTimestamp(revocation['revokedAt']) ||
      !isEventOrderKey(revocation['eventKey'])
    )
      throw new TypeError('ugc rating revocation is invalid');
  if (Object.hasOwn(wireStat, 'computedRatingX100') !== wireStat['voteCount'] > 0)
    throw new TypeError('ugc rating value presence does not match vote count');
  return {
    ...(wireStat as unknown as UgcRatingStat),
    explicitVotes: recordToMap(wireStat['explicitVotes']),
    revocations: recordToMap(wireStat['revocations']),
    weightedSumX10000: asBigInt(wireStat['weightedSumX10000']),
    totalWeightX100: asBigInt(wireStat['totalWeightX100']),
  };
}

// ── 相似審查對照表與 wire 互轉 ──

/** 解碼相似審查對照表：每件作品的宣告清單為非空、不重複、不含作品自身的字串陣列，順序照原樣保留。 */
function similarityPendingFromWire(wire: unknown): ReadonlyMap<CID, readonly CID[]> {
  if (!isWireRecord(wire)) throw new TypeError('derived state similarityPending is invalid');
  for (const [cid, declared] of Object.entries(wire))
    if (
      !Array.isArray(declared) ||
      declared.length === 0 ||
      declared.some((match) => typeof match !== 'string' || match === cid) ||
      new Set(declared).size !== declared.length
    )
      throw new TypeError('derived state similarityPending is invalid');
  return recordToMap(wire as Record<string, readonly CID[]>);
}

// ── 仲裁案件階段紀錄與 wire 互轉（共識欄位：形狀不合時解碼失敗） ──

/** 各階段的欄位集合（嚴格解碼：多欄或缺欄都拒絕）。 */
const AWAITING_DRAW_FIELDS = ['openedAt', 'phase'];
const VOTING_FIELDS = [
  'drawId',
  'drawnAt',
  'excluded',
  'openedAt',
  'panel',
  'phase',
  'round',
  'votes',
];
const CONCLUDED_FIELDS = ['concludedAt', 'drawId', 'passRatioX100', 'phase', 'result'];
/** 一張票的欄位集合（嚴格解碼：多欄或缺欄都拒絕）。 */
const ARBITRATION_VOTE_FIELDS = ['eventKey', 'vote', 'votedAt'];

/** 投票權重的值域：權重表的兩端。 */
const ARBITRATION_WEIGHT_X100_MIN = Protocol.ledger.ARBITRATION_WEIGHT_X100_TABLE[0]!;
const ARBITRATION_WEIGHT_X100_MAX = Protocol.ledger.ARBITRATION_WEIGHT_X100_TABLE.at(-1)!;

function isIntegerWithin(value: unknown, min: number, max: number): boolean {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

const HOUR_MS = 3600 * 1000;
const DRAW_DELAY_MS = Protocol.ledger.ARBITRATION_DRAW_DELAY_HOURS * HOUR_MS;
const VOTE_WINDOW_MS = Protocol.ledger.ARBITRATION_VOTE_WINDOW_HOURS * HOUR_MS;

/**
 * 各結案結果的通過比例範圍，與計票相同：比例為 0–100 的整數、向下取整；pass 的比例不低於門檻，
 * reject 的比例不高於門檻，流局記下實際比例。
 */
function isConclusionOutcome(result: unknown, passRatioX100: unknown): boolean {
  const threshold = Protocol.ledger.ARBITRATION_PASS_THRESHOLD_PCT;
  if (result === 'pass') return isIntegerWithin(passRatioX100, threshold, 100);
  if (result === 'reject') return isIntegerWithin(passRatioX100, 0, threshold);
  return result === 'no-quorum' && isIntegerWithin(passRatioX100, 0, 100);
}

function isArbitrationVoteWire(value: unknown): boolean {
  return (
    isWireRecord(value) &&
    hasExactFields(value, ARBITRATION_VOTE_FIELDS) &&
    (value['vote'] === 'pass' || value['vote'] === 'reject' || value['vote'] === 'abstain') &&
    isEventOrderTimestamp(value['votedAt']) &&
    isEventOrderKey(value['eventKey'])
  );
}

/** 已排除者清單：字串升冪、不重複、沒有本輪面板成員，人數不超過先前各輪的面板人數合計。 */
function isExcludedWire(value: unknown, panel: Record<string, unknown>, round: number): boolean {
  return (
    Array.isArray(value) &&
    value.length <= round * Protocol.ledger.ARBITRATION_PANEL_SIZE &&
    value.every(
      (peer, index) =>
        typeof peer === 'string' &&
        (index === 0 || value[index - 1] < peer) &&
        !Object.hasOwn(panel, peer),
    )
  );
}

/**
 * 投票中紀錄：抽籤時戳不早於登記後的抽籤延遲加先前各輪的投票窗；面板恰為固定人數、權重在值域內，
 * 每張票屬於面板成員。
 */
function isVotingWire(wire: Record<string, unknown>): boolean {
  const { openedAt, round, drawnAt, panel, votes } = wire;
  return (
    hasExactFields(wire, VOTING_FIELDS) &&
    isEventOrderTimestamp(openedAt) &&
    isIntegerWithin(round, 0, Protocol.ledger.ARBITRATION_REDRAW_MAX) &&
    isArbitrationDrawId(wire['drawId']) &&
    isEventOrderTimestamp(drawnAt) &&
    (drawnAt as number) >=
      (openedAt as number) + DRAW_DELAY_MS + (round as number) * VOTE_WINDOW_MS &&
    isWireRecord(panel) &&
    Object.keys(panel).length === Protocol.ledger.ARBITRATION_PANEL_SIZE &&
    Object.values(panel).every((weight) =>
      isIntegerWithin(weight, ARBITRATION_WEIGHT_X100_MIN, ARBITRATION_WEIGHT_X100_MAX),
    ) &&
    isWireRecord(votes) &&
    Object.entries(votes).every(
      ([arbiter, vote]) => Object.hasOwn(panel, arbiter) && isArbitrationVoteWire(vote),
    ) &&
    isExcludedWire(wire['excluded'], panel, round as number)
  );
}

function isConcludedWire(wire: Record<string, unknown>): boolean {
  return (
    hasExactFields(wire, CONCLUDED_FIELDS) &&
    isArbitrationDrawId(wire['drawId']) &&
    isEventOrderTimestamp(wire['concludedAt']) &&
    isConclusionOutcome(wire['result'], wire['passRatioX100'])
  );
}

function arbitrationCaseToWire(record: ArbitrationCaseRecord): Record<string, unknown> {
  if (record.phase !== 'voting') return { ...record };
  return {
    ...record,
    panel: mapToRecord(record.panel),
    votes: mapToRecord(record.votes),
    excluded: setToSortedArray(record.excluded),
  };
}

/** 解碼一個案件的階段紀錄：欄位集合恰為該階段的欄位，各欄型別與值域與成形步驟寫入時相同。 */
function arbitrationCaseFromWire(wire: unknown): ArbitrationCaseRecord {
  if (isWireRecord(wire)) {
    if (
      wire['phase'] === 'awaiting-draw' &&
      hasExactFields(wire, AWAITING_DRAW_FIELDS) &&
      isEventOrderTimestamp(wire['openedAt'])
    )
      return wire as ArbitrationCaseRecord;
    if (wire['phase'] === 'concluded' && isConcludedWire(wire))
      return wire as ArbitrationCaseRecord;
    if (wire['phase'] === 'voting' && isVotingWire(wire))
      return {
        ...(wire as Extract<ArbitrationCaseRecord, { phase: 'voting' }>),
        panel: recordToMap<number, number, PeerId>(wire['panel'] as Record<string, number>),
        votes: recordToMap<ArbitrationVoteRecord, ArbitrationVoteRecord, PeerId>(
          wire['votes'] as Record<string, ArbitrationVoteRecord>,
        ),
        excluded: new Set(wire['excluded'] as PeerId[]),
      };
  }
  throw new TypeError('derived state arbitration case is invalid');
}

/** 解碼案件階段對照表：caseId → 階段紀錄。 */
function arbitrationCasesFromWire(wire: unknown): ReadonlyMap<string, ArbitrationCaseRecord> {
  if (!isWireRecord(wire)) throw new TypeError('derived state arbitrationCases is invalid');
  return recordToMap(wire, arbitrationCaseFromWire);
}

function monthlyEconomyFlowFromWire(wire: Record<string, unknown>): MonthlyEconomyFlow {
  return {
    mintedMinor: asBigInt(wire['mintedMinor']),
    burnedMinor: asBigInt(wire['burnedMinor']),
  };
}

function paymentIntentSetFromWire(value: unknown): ReadonlySet<string> {
  if (
    !Array.isArray(value) ||
    value.some((digest) => typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) ||
    new Set(value).size !== value.length
  )
    throw new TypeError('derived state processedPaymentIntents is invalid');
  return new Set(value);
}

// ── DerivedState 與 wire 互轉 ──

/** DerivedState → dag-cbor bytes（決定性：同狀態不同插入序＝同 bytes 同 CID） */
export function encodeDerivedState(state: DerivedState): Uint8Array {
  const wire = {
    economy: {
      ...state.economy,
      balances: mapToRecord(state.economy.balances),
      uploadCounts: mapToRecord(state.economy.uploadCounts),
      firstUploadDebtUsed: setToSortedArray(state.economy.firstUploadDebtUsed),
      recentMatchCombos: mapToRecord(state.economy.recentMatchCombos),
      recentPrizedMatches: mapToRecord(state.economy.recentPrizedMatches),
      monthlyFlowsByMonth: mapToRecord(state.economy.monthlyFlowsByMonth, (peers) =>
        mapToRecord(peers),
      ),
      lifetimeRoyaltyMintedByPeer: mapToRecord(state.economy.lifetimeRoyaltyMintedByPeer),
      processedPaymentIntents: setToSortedArray(state.economy.processedPaymentIntents),
    },
    ugc: {
      ugcRecords: mapToRecord(state.ugc.ugcRecords),
      forkLineage: mapToRecord(state.ugc.forkLineage),
      ugcUsageStats: mapToRecord(state.ugc.ugcUsageStats, usageStatToWire),
      ugcSponsorStats: mapToRecord(state.ugc.ugcSponsorStats),
      similarityPending: mapToRecord(state.ugc.similarityPending),
    },
    moderation: {
      blacklist: setToSortedArray(state.moderation.blacklist),
      peerBlacklist: setToSortedArray(state.moderation.peerBlacklist),
      pendingReports: mapToRecord(state.moderation.pendingReports),
      reportsByReporter: mapToRecord(state.moderation.reportsByReporter, (inner) =>
        mapToRecord(inner),
      ),
      reportAccuracy: mapToRecord(state.moderation.reportAccuracy),
      arbitrationResults: mapToRecord(state.moderation.arbitrationResults),
      arbitrationCases: mapToRecord(state.moderation.arbitrationCases, arbitrationCaseToWire),
      convictionsByOffender: mapToRecord(state.moderation.convictionsByOffender),
      uploadPendingConvictions: mapToRecord(state.moderation.uploadPendingConvictions),
    },
    reputation: {
      scores: mapToRecord(state.reputation.scores),
      history: mapToRecord(state.reputation.history),
      lastMaliciousReporterAt: mapToRecord(state.reputation.lastMaliciousReporterAt),
      recentMatchGains: mapToRecord(state.reputation.recentMatchGains),
      registeredAt: mapToRecord(state.reputation.registeredAt),
      matchCount: mapToRecord(state.reputation.matchCount),
      ugcCount: mapToRecord(state.reputation.ugcCount),
      ugcMilestonesAwarded: mapToRecord(state.reputation.ugcMilestonesAwarded),
    },
    ratings: {
      ugcRatings: mapToRecord(state.ratings.ugcRatings, (stat) => ({
        ...stat,
        explicitVotes: mapToRecord(stat.explicitVotes),
        revocations: mapToRecord(stat.revocations),
      })),
      creatorMilestones: mapToRecord(state.ratings.creatorMilestones, (milestone) => ({
        ...milestone,
        awardedCids: setToSortedArray(milestone.awardedCids),
      })),
    },
    match: {
      recentMatches: mapToRecord(state.match.recentMatches, matchRecordToWire),
      settledMatchIds: setToSortedArray(state.match.settledMatchIds),
      trueSkillRatings: mapToRecord(state.match.trueSkillRatings),
      playerSlotCounts: mapToRecord(state.match.playerSlotCounts),
      disconnectCounts: mapToRecord(state.match.disconnectCounts),
      processedDisconnectEffects: setToSortedArray(state.match.processedDisconnectEffects),
    },
    assetVersion: {
      minSupportedByType: mapToRecord(state.assetVersion.minSupportedByType),
      versionStatusByCid: mapToRecord(state.assetVersion.versionStatusByCid),
      successorEdges: mapToRecord(state.assetVersion.successorEdges),
      lineageNodeByCid: mapToRecord(state.assetVersion.lineageNodeByCid),
    },
    deriveRuleEpoch: state.deriveRuleEpoch,
    // 全 number/string/巢狀 plain（無 bigint）——dag-cbor canonical 鍵排序保決定性
    economyConfig: state.economyConfig,
    lastEventAt: mapToRecord(state.lastEventAt),
    coldMatchPartitions: mapToRecord(state.coldMatchPartitions),
    derivedAt: state.derivedAt,
    // 桶表交給 dag-cbor canonical 鍵排序、桶內依鍵排序＝與插入順序無關
    appliedEventKeys: encodeAppliedEventKeys(state.appliedEventKeys),
    fromCheckpoint: state.fromCheckpoint,
    eventsAppliedSinceCheckpoint: state.eventsAppliedSinceCheckpoint,
  };
  const encoded = dagCbor.encode(wire);
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}

/** 外形層血緣的欄位集合（嚴格解碼：多欄或缺欄都拒絕）。 */
const FORK_LINEAGE_FIELDS = ['ancestors', 'origin', 'unpaid'];

function isCidList(value: unknown): value is readonly CID[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * 解碼一件衍生作品的外形層血緣，形狀與 fold 寫入時相同：來源層不超過上限、各層互不重複且祖先層不含作品
 * 自身；作品自成第 0 層時至少有一個祖先層；unpaid 是 origin、ancestors 依序的子集，不含作品自身。
 */
function forkLineageFromWire(wire: unknown, key: string): ForkLineage {
  if (isWireRecord(wire) && hasExactFields(wire, FORK_LINEAGE_FIELDS)) {
    const { origin, ancestors, unpaid } = wire;
    if (typeof origin === 'string' && isCidList(ancestors) && isCidList(unpaid)) {
      const sources = origin === key ? ancestors : [origin as CID, ...ancestors];
      const marked = sources.filter((layer) => unpaid.includes(layer));
      if (
        sources.length > 0 &&
        ancestors.length <= FORK_LINEAGE_MAX_ANCESTORS &&
        new Set([key, ...sources]).size === sources.length + 1 &&
        marked.length === unpaid.length &&
        marked.every((layer, index) => layer === unpaid[index])
      )
        return { origin: origin as CID, ancestors, unpaid };
    }
  }
  throw new TypeError('derived state forkLineage is invalid');
}

/** dag-cbor bytes → DerivedState（塊來源以 CID 內容定址擔保完整性） */
export function decodeDerivedState(bytes: Uint8Array): DerivedState {
  if (bytes.byteLength > LEDGER_DERIVED_STATE_MAX_BYTES)
    throw new RangeError('derived state block too large');
  const wire = dagCbor.decode(bytes) as Record<string, Record<string, never>>;
  const economy = wire['economy'] as Record<string, unknown>;
  const ugc = wire['ugc'] as Record<string, unknown>;
  const moderation = wire['moderation'] as Record<string, unknown>;
  const reputation = wire['reputation'] as Record<string, unknown>;
  const ratings = wire['ratings'] as Record<string, unknown>;
  const match = wire['match'] as Record<string, unknown>;
  const assetVersion = wire['assetVersion'] as Record<string, unknown>;
  const deriveRuleEpoch = wire['deriveRuleEpoch'];
  if (
    typeof deriveRuleEpoch !== 'string' ||
    String(deriveRuleEpoch).length === 0 ||
    new TextEncoder().encode(deriveRuleEpoch).byteLength > 256
  )
    throw new TypeError('derived state deriveRuleEpoch is invalid');
  // 經濟設定與各帳號最後事件時間是編碼端固定寫出的欄位，缺少任一個的狀態塊不接受。
  if (!isWireRecord(wire['economyConfig']) || !isWireRecord(wire['lastEventAt']))
    throw new TypeError('derived state is missing required fields');
  const economyConfig = wire['economyConfig'] as unknown as EconomyConfig;
  // 治理簽署者名單有重複的狀態塊不接受；名單的順序沿用產生端（創世與設定更新都不要求排序）。
  const signers: unknown = economyConfig.governanceSigners;
  if (Array.isArray(signers) && new Set(signers).size !== signers.length)
    throw new TypeError('derived state governance signers contain duplicates');
  if (!isEconomyConfigShape(economyConfig) || !validateEconomyConfig(economyConfig))
    throw new TypeError('derived state economyConfig is invalid');
  const record = (value: unknown): Record<string, never> => value as Record<string, never>;
  // PeerId 判定要做曲線點運算；同一次解碼中相同的作者字串共用一次結果
  const isAuthor = cachedPeerIdCheck();
  return {
    economy: {
      balances: recordToMap(record(economy['balances']), asBigInt) as ReadonlyMap<PeerId, bigint>,
      totalMinted: asBigInt(economy['totalMinted']),
      totalBurned: asBigInt(economy['totalBurned']),
      monthMinted: asBigInt(economy['monthMinted']),
      monthStartTimestamp: economy['monthStartTimestamp'] as Timestamp,
      uploadCounts: recordToMap(record(economy['uploadCounts'])),
      firstUploadDebtUsed: new Set(economy['firstUploadDebtUsed'] as PeerId[]),
      recentMatchCombos: recordToMap(record(economy['recentMatchCombos'])),
      recentPrizedMatches: recordToMap(record(economy['recentPrizedMatches'])),
      monthlyFlowsByMonth: recordToMap(
        record(economy['monthlyFlowsByMonth']),
        (peers: Record<string, never>) =>
          recordToMap(peers, monthlyEconomyFlowFromWire) as ReadonlyMap<PeerId, MonthlyEconomyFlow>,
      ),
      lifetimeRoyaltyMintedByPeer: recordToMap(
        record(economy['lifetimeRoyaltyMintedByPeer']),
        asBigInt,
      ) as ReadonlyMap<PeerId, bigint>,
      processedPaymentIntents: paymentIntentSetFromWire(economy['processedPaymentIntents']),
    },
    ugc: {
      ugcRecords: recordToMap(record(ugc['ugcRecords']), (wire, key) =>
        ugcRecordFromWire(wire, key, isAuthor),
      ),
      forkLineage: recordToMap(record(ugc['forkLineage']), forkLineageFromWire),
      ugcUsageStats: recordToMap(record(ugc['ugcUsageStats']), usageStatFromWire),
      ugcSponsorStats: recordToMap(record(ugc['ugcSponsorStats']), sponsorStatFromWire),
      similarityPending: similarityPendingFromWire(ugc['similarityPending']),
    },
    moderation: {
      blacklist: new Set(moderation['blacklist'] as CID[]),
      peerBlacklist: new Set(moderation['peerBlacklist'] as PeerId[]),
      pendingReports: recordToMap(record(moderation['pendingReports'])),
      reportsByReporter: recordToMap(record(moderation['reportsByReporter']), (inner) =>
        recordToMap(inner),
      ),
      reportAccuracy: recordToMap(record(moderation['reportAccuracy'])),
      arbitrationResults: recordToMap(record(moderation['arbitrationResults'])),
      arbitrationCases: arbitrationCasesFromWire(moderation['arbitrationCases']),
      convictionsByOffender: recordToMap(record(moderation['convictionsByOffender'] ?? {})),
      uploadPendingConvictions: recordToMap(record(moderation['uploadPendingConvictions'] ?? {})),
    },
    reputation: {
      scores: recordToMap(record(reputation['scores'])),
      history: recordToMap(record(reputation['history'])),
      lastMaliciousReporterAt: recordToMap(record(reputation['lastMaliciousReporterAt'])),
      recentMatchGains: recordToMap(record(reputation['recentMatchGains'])),
      registeredAt: recordToMap(record(reputation['registeredAt'])),
      matchCount: recordToMap(record(reputation['matchCount'])),
      ugcCount: recordToMap(record(reputation['ugcCount'])),
      ugcMilestonesAwarded: recordToMap(record(reputation['ugcMilestonesAwarded'] ?? {})),
    },
    ratings: {
      ugcRatings: recordToMap(record(ratings['ugcRatings']), ugcRatingStatFromWire),
      creatorMilestones: recordToMap(
        record(ratings['creatorMilestones']),
        (wireMilestone: Record<string, never>) => ({
          ...(wireMilestone as unknown as CreatorRatingMilestone),
          awardedCids: new Set(wireMilestone['awardedCids'] as readonly CID[]),
        }),
      ),
    },
    match: {
      recentMatches: recordToMap(record(match['recentMatches']), matchRecordFromWire),
      // 持久去重集為權威欄（encode 端恆為 recentMatches 超集）；缺欄＝空集，不由 hot 窗推播種
      settledMatchIds: new Set((match['settledMatchIds'] as string[] | undefined) ?? []),
      trueSkillRatings: recordToMap(record(match['trueSkillRatings'])),
      playerSlotCounts: recordToMap(record(match['playerSlotCounts'])),
      disconnectCounts: recordToMap(record(match['disconnectCounts'] ?? {})),
      processedDisconnectEffects: new Set(
        (match['processedDisconnectEffects'] as string[] | undefined) ?? [],
      ),
    },
    assetVersion: {
      minSupportedByType: recordToMap(record(assetVersion['minSupportedByType'])),
      versionStatusByCid: recordToMap(record(assetVersion['versionStatusByCid'])),
      successorEdges: recordToMap(record(assetVersion['successorEdges'])),
      lineageNodeByCid: recordToMap(record(assetVersion['lineageNodeByCid'])),
    },
    deriveRuleEpoch,
    economyConfig,
    lastEventAt: recordToMap(record(wire['lastEventAt'])) as ReadonlyMap<PeerId, Timestamp>,
    coldMatchPartitions: recordToMap(record(wire['coldMatchPartitions'])) as ReadonlyMap<
      ColdPartitionKey,
      CID
    >,
    derivedAt: wire['derivedAt'] as unknown as Timestamp,
    // 共識欄位：缺欄或形狀不合時解碼失敗
    appliedEventKeys: decodeAppliedEventKeys(wire['appliedEventKeys']),
    fromCheckpoint: wire['fromCheckpoint'] as unknown as CID | null,
    eventsAppliedSinceCheckpoint: wire['eventsAppliedSinceCheckpoint'] as unknown as number,
  };
}

// ── Cold partition／signer set 塊 ──

/** 將 「partition」 轉換為 Uint8Array，供帳本流程顯示或傳輸。 */
export function encodeColdPartition(partition: ColdMatchPartition): Uint8Array {
  const encoded = dagCbor.encode({
    partitionKey: partition.partitionKey,
    matchRecords: mapToRecord(partition.matchRecords, matchRecordToWire),
  });
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}

/** 驗證大小與 schema 後解碼 canonical cold match partition。 */
export function decodeColdPartition(bytes: Uint8Array): ColdMatchPartition {
  if (bytes.byteLength > LEDGER_COLD_PARTITION_MAX_BYTES)
    throw new RangeError('cold partition block too large');
  const wire = dagCbor.decode(bytes) as Record<string, unknown>;
  return {
    partitionKey: wire['partitionKey'] as ColdPartitionKey,
    matchRecords: recordToMap(wire['matchRecords'] as Record<string, never>, matchRecordFromWire),
  };
}

/** 治理 signer set 塊（字典序排序＝決定性 CID） */
export function encodeSignerSet(signers: ReadonlySet<PeerId>): Uint8Array {
  const encoded = dagCbor.encode(setToSortedArray(signers));
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}

/** 驗證 canonical encoding、排序、唯一性與大小後解碼 signer set。 */
export function decodeSignerSet(bytes: Uint8Array): ReadonlySet<PeerId> {
  if (bytes.byteLength > LEDGER_SIGNER_SET_MAX_BYTES)
    throw new RangeError('signer set block too large');
  const decoded: unknown = dagCbor.decode(bytes);
  if (
    !Array.isArray(decoded) ||
    (decoded.length !== 1 && decoded.length < 3) ||
    decoded.length > 64
  )
    throw new Error('invalid signer set shape');
  const signers: PeerId[] = [];
  let previous: string | null = null;
  for (const value of decoded) {
    if (typeof value !== 'string' || peerIdToPublicKey(value as PeerId) === null)
      throw new Error('invalid signer set PeerId');
    if (previous !== null && previous >= value)
      throw new Error('signer set must be unique and canonically sorted');
    previous = value;
    signers.push(value as PeerId);
  }
  const canonical = encodeSignerSet(new Set(signers));
  if (
    canonical.byteLength !== bytes.byteLength ||
    !canonical.every((byte, index) => byte === bytes[index])
  )
    throw new Error('signer set block is not canonical');
  return new Set(signers);
}
