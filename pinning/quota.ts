/**
 * 配額彙算——per-signer 件數／logical 上限以 Cluster pin metadata 的 logicalSizeBytes 重建；
 * global physical 上限以所有 Cluster roots 的完整 DAG 逐 block 實量與引用索引為權威，共用 block
 * 只計一次。pin metadata 只帶 logicalSizeBytes 一個大小欄位。
 * 一筆 pin 計入它的每一位請求者各一件與完整的 logical 用量，physical 只計一次；沒有請求者的 auto pin
 * （`source:'auto'`）只計入 global 用量。
 *
 * 上限單位換算採二進位（Gb＝GiB＝1024^3 bytes、Tb＝TiB＝1024^4 bytes）——與本檔測試
 * （quota.spec.ts）用 `1024 ** 3`／`1024 ** 4` 字面量表達上限的寫法一致。
 *
 * `admit` 是純檢查；對外 pin pipeline 使用 `reserve` 保留並行請求的最壞情況額度，實量
 * `recheck` 後在 cluster 成功時 `commit`，其餘路徑 `release`。引用索引是記憶體衍生狀態，不另建
 * 持久化資料庫。已入帳的內容變動（入帳、移除、重建完成）之後，每筆進行中保留的增量依變動後的
 * 內容重算。
 *
 * 帳一建立就是不可用的：新 reservation 一律拒絕，直到一次重建完成才轉為可用，所以沒有接上重建的
 * 帳不會以空的內容收件。
 *
 * 重建：`beginRebuild()` 開始一次重建，呼叫端列出 Cluster roots、從 Kubo 量測每個完整 DAG 後以
 * `completeRebuild(...)` 把整本已入帳的內容換成量得的結果；任一項量不出來時 `abortRebuild(...)`。
 * 從開始到完成之前帳不可用：新 reservation 一律拒絕，unpin 仍可進行。重建可以重複執行，每次
 * 完成都以量得的結果取代已入帳的內容，所以同一筆 pin 不會計入兩次。重建進行中入帳或移除的 root
 * 在完成時以它們為準：期間移除的 root 不因為列表較早取得而被加回，期間入帳的 root 保留，期間變更的
 * 請求者以變更後的為準。
 *
 * 同一 CID 的 Cluster 記錄變更（讀記錄、寫 Cluster、更新配額帳）以 {@link QuotaLedger.lockCid} 依序
 * 進行。
 */
import type { PinningQuotaReason } from '../core';
import { pinContentOf, type PinRecord } from './cluster-client';

/** 設定每位簽署者與全域實體儲存的配額上限。 */
export interface QuotaLimits {
  perSignerMaxPins: number;
  perSignerMaxSizeGb: number;
  globalMaxSizeTb: number;
}

/** 表示配額准入結果與穩定拒絕原因。 */
export interface QuotaVerdict {
  allowed: boolean;
  reason?: PinningQuotaReason;
}

/** 表示成功建立的配額保留或其拒絕原因。 */
export type QuotaReservation =
  | { readonly allowed: true; readonly reservationId: string }
  | { readonly allowed: false; readonly reason: NonNullable<QuotaVerdict['reason']> };

/** 描述配額准入所需的 CID、簽署者與容量量測。 */
export interface QuotaAdmission {
  cid: string;
  /** 提案計入個人配額的 signer；省略時只計 global。 */
  signers?: readonly string[];
  logicalSizeBytes: number;
  physicalSizeBytes: number;
  /** 完整 DAG 的逐 block 實量；有值時為 global physical quota 的權威輸入。 */
  blocks?: readonly QuotaBlockMeasurement[];
}

/** 記錄完整 DAG 中單一區塊的實際大小。 */
export interface QuotaBlockMeasurement {
  readonly cid: string;
  readonly sizeBytes: number;
}

/**
 * 計算配額提案的 physicalSizeBytes：完整 DAG 逐塊實量依 CID 去重後加總。結果只取決於 DAG 本身，
 * 與 Kubo 事先已持有哪些塊無關。
 */
export function dagPhysicalSizeBytes(blocks: readonly QuotaBlockMeasurement[]): number {
  const sizeByCid = new Map<string, number>();
  for (const block of blocks) sizeByCid.set(block.cid, block.sizeBytes);
  let total = 0;
  for (const sizeBytes of sizeByCid.values()) total += sizeBytes;
  return total;
}

/** 彙整目前 Pinning 配額帳本與接收能力。 */
export interface QuotaSnapshot {
  totalPins: number;
  totalLogicalSizeBytes: number;
  physicalSizeBytes: number;
  globalMaxSizeBytes: number;
  acceptingPins: boolean;
}

interface SignerUsage {
  pins: number;
  logicalSizeBytes: number;
}

/** 已入帳的單筆 pin——記住實際算進哪些 signer，供 recordUnpin 精確扣回。 */
interface LedgeredPin {
  /** pin 保存的內容 CID（見 {@link pinContentOf}）。 */
  content: string;
  signers: readonly string[];
  logicalSizeBytes: number;
  blocks: readonly QuotaBlockMeasurement[];
}

/** 一組已依 CID 去重的區塊合計的位元組數。 */
function blocksSizeBytes(blocks: readonly QuotaBlockMeasurement[]): number {
  return blocks.reduce((sum, block) => sum + block.sizeBytes, 0);
}

/** 兩組 signer 是否相同，不計順序與重複。 */
function sameSigners(left: readonly string[] = [], right: readonly string[] = []): boolean {
  const expected = new Set(left);
  return expected.size === new Set(right).size && right.every((signer) => expected.has(signer));
}

interface BlockReference {
  readonly sizeBytes: number;
  readonly roots: Set<string>;
}

/**
 * 重建進行中一個 root 的最後一次變動：入帳時的內容，或 null 表示已移除。沒有 `blocks` 時以重建量得的
 * 區塊入帳。
 */
type RebuildChange = {
  readonly record: PinRecord;
  readonly blocks?: readonly QuotaBlockMeasurement[];
} | null;

interface RebuildSession {
  readonly id: number;
  readonly changes: Map<string, RebuildChange>;
}

interface ReservationEntry {
  readonly input: QuotaAdmission;
  /** 提案的每位 signer 增加的件數與 logical 用量。 */
  signerDeltas: ReadonlyMap<string, SignerUsage>;
  physicalDelta: number;
}

/** 以唯一區塊引用與並行保留維護 Pinning 配額帳本。 */
export class QuotaLedger {
  /** 每位簽署者允許的最大 logical 位元組數。 */
  private readonly perSignerMaxSizeBytes: number;
  /** 所有唯一區塊合計允許的最大實體位元組數。 */
  private readonly globalMaxSizeBytes: number;
  /** 依簽署者索引已提交的 pin 件數與 logical 用量。 */
  private bySigner = new Map<string, SignerUsage>();
  /** 依根 CID 索引已提交的 pin 帳目。 */
  private byCid = new Map<string, LedgeredPin>();
  /** 依區塊 CID 索引其大小與引用該區塊的根 CID。 */
  private blocksByCid = new Map<string, BlockReference>();
  /** 依保留識別索引尚未提交的最壞情況配額。 */
  private readonly reservations = new Map<string, ReservationEntry>();
  /** 防止同一根 CID 同時建立多筆配額保留。 */
  private readonly reservationByCid = new Map<string, string>();
  /** 產生行程內唯一且可診斷的配額保留識別。 */
  private nextReservationId = 1;
  /** 記錄所有已提交根 CID 的 logical 位元組總和。 */
  private totalLogicalSizeBytes = 0;
  /** 記錄所有唯一已引用區塊的實體位元組總和。 */
  private physicalSizeBytes = 0;
  /** 帳是否可用：已入帳的內容來自一次完成的重建時為 true；建立時為 false。 */
  private accountingAvailable = false;
  /** 進行中的重建；沒有重建時為 null。 */
  private rebuild: RebuildSession | null = null;
  /** 下一次重建的識別。 */
  private nextRebuildId = 1;
  /** 每個 CID 目前排在最後的記錄變更；沒有進行中的變更時沒有項目。 */
  private readonly cidLocks = new Map<string, Promise<void>>();

  constructor(private readonly limits: QuotaLimits) {
    this.perSignerMaxSizeBytes = limits.perSignerMaxSizeGb * 1024 ** 3;
    this.globalMaxSizeBytes = limits.globalMaxSizeTb * 1024 ** 4;
  }

  /** 帳是否可用；不可用時新 reservation 一律拒絕。 */
  isAccountingAvailable(): boolean {
    return this.accountingAvailable;
  }

  /**
   * 開始一次重建：帳轉為不可用，並開始記下期間入帳與移除的 root。
   *
   * @returns 這次重建的識別，交給 {@link completeRebuild} 或 {@link abortRebuild}。先前還沒結束
   *   的重建由這一次取代。
   */
  beginRebuild(): number {
    const id = this.nextRebuildId;
    this.nextRebuildId += 1;
    this.accountingAvailable = false;
    this.rebuild = { id, changes: new Map() };
    return id;
  }

  /**
   * 以量得的結果完成一次重建：已入帳的內容整本換成 `entries`，帳轉為可用。重建進行中移除的 root
   * 不採用 `entries` 裡的同名項目；進行中入帳的 root 以入帳時的內容為準。進行中的保留留著，增量依
   * 換帳後的內容重算。
   *
   * @param id {@link beginRebuild} 回傳的識別。
   * @param entries Cluster 的每一筆 pin 與它完整 DAG 的逐 block 實量。
   * @returns 已換成量得的結果時為 true；`id` 不是進行中的重建時為 false，帳不變。
   * @throws 量得的結果互相矛盾（同一個 block 有兩種大小）時拋出；帳的內容不變並維持不可用。
   */
  completeRebuild(
    id: number,
    entries: Iterable<{
      readonly record: PinRecord;
      readonly blocks: readonly QuotaBlockMeasurement[];
    }>,
  ): boolean {
    const session = this.rebuild;
    if (session === null || session.id !== id) return false;
    this.rebuild = null;
    const next = new QuotaLedger(this.limits);
    const measured = new Map<string, readonly QuotaBlockMeasurement[]>();
    for (const { record, blocks } of entries) {
      measured.set(record.cid, blocks);
      if (!session.changes.has(record.cid)) next.recordPin(record, blocks);
    }
    for (const [cid, change] of session.changes) {
      if (change !== null) next.recordPin(change.record, change.blocks ?? measured.get(cid));
    }
    this.bySigner = next.bySigner;
    this.byCid = next.byCid;
    this.blocksByCid = next.blocksByCid;
    this.totalLogicalSizeBytes = next.totalLogicalSizeBytes;
    this.physicalSizeBytes = next.physicalSizeBytes;
    this.accountingAvailable = true;
    this.recomputeReservations();
    return true;
  }

  /**
   * 放棄一次重建；帳維持不可用，內容不變。
   *
   * @param id {@link beginRebuild} 回傳的識別；不是進行中的重建時不做任何事。
   */
  abortRebuild(id: number): void {
    if (this.rebuild?.id === id) this.rebuild = null;
  }

  /**
   * 驗證區塊量測並合併同一 CID 的重複項目；沒有逐 block 實量時以 `unmeasuredSizeBytes` 代表整個
   * root 的單一區塊。
   */
  private normalizedBlocks(
    rootCid: string,
    unmeasuredSizeBytes: number,
    blocks?: readonly QuotaBlockMeasurement[],
  ): readonly QuotaBlockMeasurement[] {
    const source = blocks ?? [{ cid: `unmeasured:${rootCid}`, sizeBytes: unmeasuredSizeBytes }];
    const byBlock = new Map<string, number>();
    for (const block of source) {
      if (block.cid.length === 0 || !Number.isSafeInteger(block.sizeBytes) || block.sizeBytes < 0) {
        throw new Error(`invalid quota block measurement: ${block.cid}`);
      }
      const prior = byBlock.get(block.cid);
      if (prior !== undefined && prior !== block.sizeBytes) {
        throw new Error(`conflicting quota block size: ${block.cid}`);
      }
      byBlock.set(block.cid, block.sizeBytes);
    }
    return [...byBlock].map(([cid, sizeBytes]) => ({ cid, sizeBytes }));
  }

  /**
   * 將一筆已成功的 pin 依實際區塊引用寫入配額帳本，之後進行中的保留依寫入後的帳重算增量。同一 cid
   * 取代舊帳時只在寫入完成後重算一次。
   */
  recordPin(rec: PinRecord, measuredBlocks?: readonly QuotaBlockMeasurement[]): void {
    // 冪等：同一 cid 重複 pin（例如 reconcile 重跑）先扣回舊帳再記新帳，同一筆只計一次。
    this.removeEntry(rec.cid);
    this.rebuild?.changes.set(
      rec.cid,
      measuredBlocks === undefined ? { record: rec } : { record: rec, blocks: measuredBlocks },
    );

    const logicalSizeBytes = rec.meta.logicalSizeBytes ?? 0;
    const signers = [...new Set(rec.meta.signers ?? [])];
    const blocks = this.normalizedBlocks(rec.cid, logicalSizeBytes, measuredBlocks);

    this.byCid.set(rec.cid, { content: pinContentOf(rec), signers, logicalSizeBytes, blocks });
    this.totalLogicalSizeBytes += logicalSizeBytes;
    for (const block of blocks) {
      const existingBlock = this.blocksByCid.get(block.cid);
      if (existingBlock !== undefined) {
        if (existingBlock.sizeBytes !== block.sizeBytes) {
          throw new Error(`conflicting quota block size: ${block.cid}`);
        }
        existingBlock.roots.add(rec.cid);
      } else {
        this.blocksByCid.set(block.cid, {
          sizeBytes: block.sizeBytes,
          roots: new Set([rec.cid]),
        });
        this.physicalSizeBytes += block.sizeBytes;
      }
    }
    for (const signer of signers) {
      const usage = this.bySigner.get(signer) ?? { pins: 0, logicalSizeBytes: 0 };
      usage.pins += 1;
      usage.logicalSizeBytes += logicalSizeBytes;
      this.bySigner.set(signer, usage);
    }
    this.recomputeReservations();
  }

  /**
   * 把一筆已入帳的 pin 換成 Cluster 記錄目前的請求者與 metadata，區塊沿用入帳時的量測。沒有入帳的
   * CID 不入帳；重建進行中時記下這筆記錄，完成時以它的請求者入帳。
   *
   * @param record 寫進 Cluster 之後的 pin 記錄。
   */
  updateRecord(record: PinRecord): void {
    const entry = this.byCid.get(record.cid);
    if (entry !== undefined) this.recordPin(record, entry.blocks);
    else this.rebuild?.changes.set(record.cid, { record });
  }

  /**
   * 等候並取得一個 CID 的記錄變更權：取得到釋放之間，其他取得同一 CID 的呼叫依先後排隊。
   *
   * @param cid 要變更 Cluster 記錄的 CID。
   * @returns 釋放函式；重複呼叫只釋放一次。
   */
  async lockCid(cid: string): Promise<() => void> {
    const previous = this.cidLocks.get(cid);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.cidLocks.set(cid, current);
    await previous;
    return () => {
      release();
      if (this.cidLocks.get(cid) === current) this.cidLocks.delete(cid);
    };
  }

  /**
   * 從帳本移除一筆 pin，並釋放沒有其他根引用的區塊。進行中的保留以移除後的帳重算增量，所以
   * 這次釋出、之後提交時會重新計入的額度留在要用到它的保留裡。
   */
  recordUnpin(cid: string): void {
    this.rebuild?.changes.set(cid, null);
    if (!this.removeEntry(cid)) return; // 冪等：unpin 沒帳過的 cid 是 no-op
    this.recomputeReservations();
  }

  /** 每筆進行中的保留依目前已入帳的內容重算增量。 */
  private recomputeReservations(): void {
    for (const reservation of this.reservations.values()) {
      Object.assign(reservation, this.reservationDeltas(reservation.input));
    }
  }

  /**
   * 從已入帳的內容移除一個 root，不更動重建記錄與保留。
   *
   * @returns 呼叫前這個 root 已入帳時為 true。
   */
  private removeEntry(cid: string): boolean {
    const entry = this.byCid.get(cid);
    if (entry === undefined) return false;
    this.byCid.delete(cid);
    this.totalLogicalSizeBytes -= entry.logicalSizeBytes;
    for (const block of entry.blocks) {
      const reference = this.blocksByCid.get(block.cid);
      if (reference === undefined) continue;
      reference.roots.delete(cid);
      if (reference.roots.size === 0) {
        this.blocksByCid.delete(block.cid);
        this.physicalSizeBytes -= reference.sizeBytes;
      }
    }

    for (const signer of entry.signers) {
      const usage = this.bySigner.get(signer);
      if (usage === undefined) continue;
      usage.pins -= 1;
      usage.logicalSizeBytes -= entry.logicalSizeBytes;
      if (usage.pins <= 0) this.bySigner.delete(signer);
    }
    return true;
  }

  /** 計算一筆提案相對於已提交狀態的保守配額增量。 */
  private reservationDeltas(input: QuotaAdmission): Omit<ReservationEntry, 'input'> {
    const existing = this.byCid.get(input.cid);
    return {
      // A replacement is not allowed to free committed capacity until it commits. This keeps
      // reservations conservative even when the declared replacement is smaller than the old pin.
      signerDeltas: new Map(
        (input.signers ?? []).map((signer) => {
          const recorded = existing?.signers.includes(signer) ? existing : undefined;
          const logicalSizeBytes = Math.max(
            0,
            input.logicalSizeBytes - (recorded?.logicalSizeBytes ?? 0),
          );
          return [signer, { pins: recorded === undefined ? 1 : 0, logicalSizeBytes }];
        }),
      ),
      physicalDelta:
        input.blocks === undefined
          ? Math.max(
              0,
              input.physicalSizeBytes -
                (existing === undefined ? 0 : blocksSizeBytes(existing.blocks)),
            )
          : this.normalizedBlocks(input.cid, input.physicalSizeBytes, input.blocks).reduce(
              (sum, block) => sum + (this.blocksByCid.has(block.cid) ? 0 : block.sizeBytes),
              0,
            ),
    };
  }

  /** 將既有保留一併納入後裁定新的配額提案。 */
  private verdictWithReservations(
    input: QuotaAdmission,
    excludeReservationId?: string,
  ): QuotaVerdict {
    const others = [...this.reservations]
      .filter(([id]) => id !== excludeReservationId)
      .map(([, reservation]) => reservation);
    const proposal = this.reservationDeltas(input);
    for (const [signer, delta] of proposal.signerDeltas) {
      let { pins, logicalSizeBytes } = delta;
      for (const usage of [
        this.bySigner.get(signer),
        ...others.map((reservation) => reservation.signerDeltas.get(signer)),
      ]) {
        pins += usage?.pins ?? 0;
        logicalSizeBytes += usage?.logicalSizeBytes ?? 0;
      }
      if (pins > this.limits.perSignerMaxPins) return { allowed: false, reason: 'signer-pins' };
      if (logicalSizeBytes > this.perSignerMaxSizeBytes) {
        return { allowed: false, reason: 'signer-size' };
      }
    }
    const physicalBytesAfter = others.reduce(
      (sum, reservation) => sum + reservation.physicalDelta,
      this.physicalSizeBytes + proposal.physicalDelta,
    );
    if (physicalBytesAfter > this.globalMaxSizeBytes) {
      return { allowed: false, reason: 'global-size' };
    }
    return { allowed: true };
  }

  /** 在不改變狀態下預覽目前配額是否允許提案。 */
  admit(input: QuotaAdmission): QuotaVerdict {
    if (!this.accountingAvailable) return { allowed: false, reason: 'accounting-unavailable' };
    if (this.reservationByCid.has(input.cid)) return { allowed: false, reason: 'in-flight' };
    return this.verdictWithReservations(input);
  }

  /** 為並行 pin 流程保留提案的最壞情況配額。 */
  reserve(input: QuotaAdmission): QuotaReservation {
    if (!this.accountingAvailable) return { allowed: false, reason: 'accounting-unavailable' };
    if (this.reservationByCid.has(input.cid)) return { allowed: false, reason: 'in-flight' };
    const verdict = this.verdictWithReservations(input);
    if (!verdict.allowed) return { allowed: false, reason: verdict.reason ?? 'global-size' };
    const reservationId = `quota-${this.nextReservationId}`;
    this.nextReservationId += 1;
    this.reservations.set(reservationId, { input, ...this.reservationDeltas(input) });
    this.reservationByCid.set(input.cid, reservationId);
    return { allowed: true, reservationId };
  }

  /**
   * 為一個 CID 登記一筆增量全為 0 的保留，只做同一 CID 的互斥：帳可用、該 CID 沒有進行中的保留時
   * 成功，不計任何用量、不做容量判定。持有期間 {@link reserve} 與 {@link hasReservation} 對同一 CID
   * 的判定與一般保留相同；以 {@link release} 釋放。
   */
  holdCid(cid: string): QuotaReservation {
    if (!this.accountingAvailable) return { allowed: false, reason: 'accounting-unavailable' };
    if (this.reservationByCid.has(cid)) return { allowed: false, reason: 'in-flight' };
    const reservationId = `quota-${this.nextReservationId}`;
    this.nextReservationId += 1;
    this.reservations.set(reservationId, {
      input: { cid, logicalSizeBytes: 0, physicalSizeBytes: 0 },
      signerDeltas: new Map(),
      physicalDelta: 0,
    });
    this.reservationByCid.set(cid, reservationId);
    return { allowed: true, reservationId };
  }

  /** 以實際量測重新檢查既有保留是否仍在原始上限內。 */
  recheck(reservationId: string, input: QuotaAdmission): QuotaVerdict {
    const reservation = this.reservations.get(reservationId);
    if (
      reservation === undefined ||
      reservation.input.cid !== input.cid ||
      !sameSigners(reservation.input.signers, input.signers) ||
      input.logicalSizeBytes > reservation.input.logicalSizeBytes ||
      input.physicalSizeBytes > reservation.input.physicalSizeBytes
    ) {
      return { allowed: false, reason: 'reservation-exceeded' };
    }
    return this.verdictWithReservations(input, reservationId);
  }

  /** 釋放未提交或失敗 pin 流程所持有的配額。 */
  release(reservationId: string): void {
    const reservation = this.reservations.get(reservationId);
    if (reservation === undefined) return;
    this.reservations.delete(reservationId);
    this.reservationByCid.delete(reservation.input.cid);
  }

  /** 將成功 pin 的保留轉成正式配額帳目。 */
  commit(
    reservationId: string,
    record: PinRecord,
    blocks?: readonly QuotaBlockMeasurement[],
  ): void {
    const reservation = this.reservations.get(reservationId);
    if (reservation === undefined || reservation.input.cid !== record.cid) {
      throw new Error('quota reservation does not match committed pin');
    }
    this.release(reservationId);
    this.recordPin(record, blocks);
  }

  /** 回傳含未提交保留影響的目前配額快照。 */
  snapshot(): QuotaSnapshot {
    let reservedPhysicalBytes = 0;
    for (const reservation of this.reservations.values()) {
      reservedPhysicalBytes += reservation.physicalDelta;
    }
    return {
      totalPins: this.byCid.size,
      totalLogicalSizeBytes: this.totalLogicalSizeBytes,
      physicalSizeBytes: this.physicalSizeBytes,
      globalMaxSizeBytes: this.globalMaxSizeBytes,
      acceptingPins:
        this.accountingAvailable &&
        this.physicalSizeBytes + reservedPhysicalBytes < this.globalMaxSizeBytes,
    };
  }

  /** 指定根 CID 是否已入帳。 */
  hasPin(cid: string): boolean {
    return this.byCid.has(cid);
  }

  /** 指定根 CID 入帳的 pin 所保存的內容 CID；沒有入帳時為 undefined。 */
  contentOf(cid: string): string | undefined {
    return this.byCid.get(cid)?.content;
  }

  /** 已入帳、保存指定內容 CID 的全部根 CID。 */
  rootsOfContent(content: string): string[] {
    return [...this.byCid].filter(([, entry]) => entry.content === content).map(([cid]) => cid);
  }

  /** 指定根 CID 是否有進行中的保留。 */
  hasReservation(cid: string): boolean {
    return this.reservationByCid.has(cid);
  }

  /** 查詢指定根 CID 入帳的逐 block 實量合計；沒有入帳時為 0。 */
  physicalSizeBytesFor(cid: string): number {
    const entry = this.byCid.get(cid);
    return entry === undefined ? 0 : blocksSizeBytes(entry.blocks);
  }

  /** Root context 是供應授權的一部分；共享 child 只在指定 root 仍入帳且 traversal 含它時成立。 */
  hasRootBlock(rootCid: string, blockCid: string): boolean {
    return this.byCid.get(rootCid)?.blocks.some((block) => block.cid === blockCid) ?? false;
  }
}
