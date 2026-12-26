/**
 * 檢查點切面（LEDGER-R-045，D-20261124-04）。切面集合 S＝最新已採納檢查點 K 的 heads，加上
 * 「每一個 parent 都在 S、且時鐘恰等於 parent 最大值加 1」的條目，反覆擴張到不再增加；K 沒有
 * heads（尚無檢查點或首個檢查點）時 S 從創世起算，沒有 parent 且時鐘為 1 的條目是根。S 只由
 * DAG 與 K 決定，不看 index、到達順序或是否重啟。開庫重建、邊界推進、遠端 join 與本機提交
 * 都以本檔的同一個判定函式 {@link judgeLedgerEntryAgainstCut} 判斷條目是否在切面內。
 */

import { Protocol } from '@open4wd/system-constants';

/** 切面內一筆條目所需的最小資料：因果 parents、Lamport 時鐘與編碼後的位元組數。 */
export interface LedgerCutNode {
  readonly next: readonly string[];
  readonly time: number;
  /** 條目 canonical bytes 的長度；與本機條目儲存的配額計量相同。 */
  readonly bytes: number;
}

/** 切面的位元組上限：硬上限與不大於它的業務上限。 */
export interface LedgerCutByteLimits {
  readonly hard: number;
  readonly business: number;
}

/** 正式的切面位元組上限。 */
export const LEDGER_CUT_BYTE_LIMITS: LedgerCutByteLimits = Object.freeze({
  hard: Protocol.ledger.LEDGER_CUT_HARD_BYTE_LIMIT,
  business: Protocol.ledger.LEDGER_CUT_BUSINESS_BYTE_LIMIT,
});

/** 已不在 S、但條目儲存還不可淘汰的條目筆數與位元組數。 */
export interface LedgerCutRetained {
  readonly entries: number;
  readonly bytes: number;
}

const NOTHING_RETAINED: LedgerCutRetained = Object.freeze({ entries: 0, bytes: 0 });

/** 切面違規代碼；前兩項由 join 與本機提交使用，後兩項由邊界推進與區間走訪使用。 */
export type LedgerCutViolationCode =
  /** 有 parent 不在 S（parent 是孤兒、已被涵蓋或本機沒有）。 */
  | 'stale-parent'
  /** 時鐘不等於 parent 最大值加 1（沒有 parent 時不等於 1）。 */
  | 'clock-mismatch'
  /** 候選檢查點的 heads 不在目前的 S 內，屬無效檢查點。 */
  | 'checkpoint-outside-cut'
  /** 區間走訪碰到既不在 S、也不在已涵蓋範圍內的條目。 */
  | 'traversal-outside-cut';

/** 條目或走訪違反檢查點切面。 */
export class LedgerCutViolationError extends Error {
  /**
   * @param code 違規代碼。
   * @param hash 違規的條目 hash。
   */
  constructor(
    readonly code: LedgerCutViolationCode,
    readonly hash: string,
  ) {
    super(`ledger entry violates the checkpoint cut (${code}): ${hash}`);
    this.name = 'LedgerCutViolationError';
  }
}

/** 切面容量錯誤的固定代碼。 */
export const LEDGER_CUT_FULL = 'cut-full';

/**
 * 容量錯誤所在的區段：`business` 表示加入後筆數或位元組數會超過業務上限，而這一批不屬保留批次；
 * `reserved` 表示加入後筆數或位元組數（連同離開 S 後還不可淘汰的條目）會超過硬上限，保留批次也放
 * 不下。
 */
export type LedgerCutCapacityZone = 'business' | 'reserved';

/** S 已達本機上限而拒絕新條目（LEDGER-R-045、LEDGER-R-110）；整批不落盤，S 縮小後同一批可以再送。 */
export class LedgerCutCapacityError extends RangeError {
  readonly code = LEDGER_CUT_FULL;
  /** @param zone 超過的是業務上限（business）還是硬上限（reserved）。 */
  constructor(readonly zone: LedgerCutCapacityZone) {
    super(`ledger checkpoint cut exceeds local limit (${zone})`);
    this.name = 'LedgerCutCapacityError';
  }
}

/**
 * 由錯誤與其 cause 鏈找出切面容量錯誤；寫入器會把提交失敗的原因包在 cause 裡。
 *
 * @param error 任意錯誤。
 * @returns 找到的容量錯誤；鏈上沒有時回 null。
 */
export function ledgerCutCapacityErrorOf(error: unknown): LedgerCutCapacityError | null {
  const visited = new Set<unknown>();
  let current = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    if (current instanceof LedgerCutCapacityError) return current;
    visited.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** 涵蓋範圍還原時發現時鐘違規的錯誤代碼；開庫失敗，既有本機資料不遷移（D-20261124-04）。 */
export const LEDGER_COVERED_CLOCK_MISMATCH = 'covered-clock-mismatch';

/** 涵蓋範圍（K 及其祖先）內的條目時鐘不符合規則，本機帳本資料不可信，開庫失敗。 */
export class LedgerCoveredRangeIntegrityError extends Error {
  readonly code = LEDGER_COVERED_CLOCK_MISMATCH;
  /** @param hash 時鐘違規的條目 hash。 */
  constructor(readonly hash: string) {
    super(`checkpoint-covered entry has an invalid clock during restart: ${hash}`);
    this.name = 'LedgerCoveredRangeIntegrityError';
  }
}

/** 條目對切面的判定結果。 */
export type LedgerCutVerdict =
  { readonly ok: true } | { readonly ok: false; readonly code: 'stale-parent' | 'clock-mismatch' };

/**
 * 判定一筆條目是否可加入 S。順序固定：先看 parent 是否都在 S，再看時鐘。
 *
 * @param entry 條目的 parents 與時鐘。
 * @param parentTime parent 在 S（或同批已判定有效的暫存條目）內時回它的時鐘，否則回 undefined。
 * @param fromGenesis S 是否從創世起算；否則沒有 parent 的條目不在切面內。
 * @returns 有效，或違規代碼。
 */
export function judgeLedgerEntryAgainstCut(
  entry: { readonly next: readonly string[]; readonly clock: { readonly time: number } },
  parentTime: (hash: string) => number | undefined,
  fromGenesis: boolean,
): LedgerCutVerdict {
  if (entry.next.length === 0) {
    if (!fromGenesis) return { ok: false, code: 'stale-parent' };
    return entry.clock.time === 1 ? { ok: true } : { ok: false, code: 'clock-mismatch' };
  }
  let maximum = 0;
  for (const parent of entry.next) {
    const time = parentTime(parent);
    if (time === undefined) return { ok: false, code: 'stale-parent' };
    if (time > maximum) maximum = time;
  }
  return entry.clock.time === maximum + 1 ? { ok: true } : { ok: false, code: 'clock-mismatch' };
}

/** 切面目前狀態的唯讀檢視；join、寫入器與測試共用。 */
export interface LedgerCutReader {
  /** K 的 heads（canonical）；null 表示 S 從創世起算。 */
  readonly boundary: readonly string[] | null;
  /** S 的條目數。 */
  readonly size: number;
  has(hash: string): boolean;
  /** S 內條目的時鐘；不在 S 回 undefined。 */
  timeOf(hash: string): number | undefined;
  isOrphan(hash: string): boolean;
  /** 目前的孤兒 hash：本機已有、但不在 S 也不在已涵蓋範圍的條目。 */
  orphans(): string[];
  /** S 的全部成員 hash。 */
  memberHashes(): string[];
  /** 以目前的 S 判定條目；staged 供同一批暫存中已判定有效的條目提供時鐘。 */
  judge(
    entry: { readonly next: readonly string[]; readonly clock: { readonly time: number } },
    staged?: (hash: string) => number | undefined,
  ): LedgerCutVerdict;
  /** S 的極大元素（沒有被其他 S 成員引用為 parent 的條目），附 parents；heads 應等於它。 */
  maximal(): { hash: string; next: readonly string[] }[];
  /**
   * S 再加 entries 筆、合計 bytes 位元組後的容量判定。連同離開 S 後還不可淘汰的條目
   * （{@link LedgerCut.trackRetained}），筆數或位元組數任一個超過硬上限時拋
   * {@link LedgerCutCapacityError}（reserved）；都未超過硬上限、但 S 的筆數或位元組數任一個超過業務上限
   * 時，只有 reserved 回 true 的批次（保留批次）可以通過，其餘拋 business。reserved 只在需要時才呼叫；
   * 省略時視為不是保留批次。S 內條目不可淘汰。
   */
  assertCapacity(entries: number, bytes: number, reserved?: () => boolean): void;
}

/** 可變的切面狀態；由 orbit-log 持有，提交與推進邊界時更新。 */
export class LedgerCut implements LedgerCutReader {
  /** S 的成員：hash → parents 與時鐘。 */
  private readonly members = new Map<string, LedgerCutNode>();
  /** S 的極大元素（沒有被其他成員引用為 parent），隨 admit 增量維護。 */
  private readonly maximalSet = new Set<string>();
  /** 孤兒：本機已有、但不在 S 也不在已涵蓋範圍的條目。 */
  private readonly orphanSet: Set<string>;
  /** S 全部成員的位元組數合計，隨 admit 增量維護。 */
  private memberBytes = 0;
  /** 離開 S 後還不可淘汰的條目合計；推進邊界與複本沿用同一個來源。 */
  private retained: () => LedgerCutRetained = () => NOTHING_RETAINED;

  /**
   * @param boundary K 的 heads；null 表示從創世起算。
   * @param limit S 的筆數硬上限。
   * @param businessLimit S 的筆數業務上限，不大於硬上限。
   * @param byteLimits S 的位元組硬上限與業務上限。
   * @param orphans 初始孤兒。
   */
  private constructor(
    readonly boundary: readonly string[] | null,
    /** S 的筆數硬上限；S 內條目不可淘汰，超過即拒絕。開庫重建與邊界推進只看硬上限。 */
    private readonly limit: number,
    /** S 的筆數業務上限；join 與本機提交超過它之後只收保留批次。 */
    private readonly businessLimit: number,
    /** S 的位元組上限；與筆數上限並行，任一個超過即算超過。 */
    private readonly byteLimits: LedgerCutByteLimits,
    orphans: Iterable<string>,
  ) {
    const valid = (hard: number, business: number): boolean =>
      Number.isSafeInteger(hard) &&
      Number.isSafeInteger(business) &&
      business >= 0 &&
      business <= hard;
    if (!valid(limit, businessLimit) || !valid(byteLimits.hard, byteLimits.business))
      throw new RangeError('invalid ledger checkpoint cut limits');
    this.orphanSet = new Set(orphans);
  }

  /**
   * 由本機條目求 S（從 K heads 出發的閉包）。entries 必須包含 K heads 本身。
   *
   * @param boundary K 的 heads；null 或空陣列表示從創世起算。
   * @param entries 本機已驗證的條目（hash → parents、時鐘與位元組數）。
   * @param limit S 的筆數硬上限；求 S 時只以硬上限為界。
   * @param businessLimit S 的筆數業務上限；省略時等於硬上限（筆數沒有保留區）。
   * @param byteLimits S 的位元組上限；省略時為正式值 {@link LEDGER_CUT_BYTE_LIMITS}。
   * @returns 切面，與未被選入 S 的條目 hash（呼叫端再扣除已涵蓋的條目得到孤兒）。
   * @throws Error K 的 head 不在 entries 內；RangeError S 超過硬上限，或上限不合法。
   */
  static compute(
    boundary: readonly string[] | null,
    entries: ReadonlyMap<string, LedgerCutNode>,
    limit: number,
    businessLimit: number = limit,
    byteLimits: LedgerCutByteLimits = LEDGER_CUT_BYTE_LIMITS,
  ): { cut: LedgerCut; unselected: string[] } {
    const heads = boundary === null || boundary.length === 0 ? null : [...boundary];
    const cut = new LedgerCut(heads, limit, businessLimit, byteLimits, []);
    const children = new Map<string, string[]>();
    for (const [hash, node] of entries)
      for (const parent of node.next) {
        const values = children.get(parent) ?? [];
        values.push(hash);
        children.set(parent, values);
      }
    const pending: string[] = [];
    if (heads === null) {
      for (const [hash, node] of entries)
        if (node.next.length === 0 && cut.judge({ next: [], clock: { time: node.time } }).ok) {
          cut.admit(hash, node);
          pending.push(hash);
        }
    } else
      for (const head of heads) {
        const node = entries.get(head);
        if (node === undefined) throw new Error('checkpoint frontier is unavailable for the cut');
        if (cut.has(head)) continue;
        cut.admit(head, node);
        pending.push(head);
      }
    while (pending.length > 0) {
      const hash = pending.pop()!;
      for (const child of children.get(hash) ?? []) {
        if (cut.has(child)) continue;
        const node = entries.get(child)!;
        // 每個 parent 都已選中才有效（judge 對未選中的 parent 回 stale-parent，其他 parent 選中時
        // 會再判定一次）；時鐘不符的條目不入 S，它的後代也就永遠不會入 S。
        if (!cut.judge({ next: node.next, clock: { time: node.time } }).ok) continue;
        cut.admit(child, node);
        pending.push(child);
      }
    }
    const unselected = [...entries.keys()].filter((hash) => !cut.has(hash));
    return { cut, unselected };
  }

  get size(): number {
    return this.members.size;
  }

  /** S 的位元組數：全部成員編碼後長度的合計。 */
  get byteSize(): number {
    return this.memberBytes;
  }

  /**
   * 設定離開 S 後還不可淘汰的條目合計的來源；{@link assertCapacity} 的硬上限把它與 S 一起計算。
   *
   * @param source 每次判定時讀取的目前合計；不得包含 S 的成員。
   */
  trackRetained(source: () => LedgerCutRetained): void {
    this.retained = source;
  }

  /** S 內條目編碼後的位元組數；不在 S 回 undefined。 */
  bytesOf(hash: string): number | undefined {
    return this.members.get(hash)?.bytes;
  }

  /** 條目是否在 S。 */
  has(hash: string): boolean {
    return this.members.has(hash);
  }

  /** S 內條目的時鐘；不在 S 回 undefined。 */
  timeOf(hash: string): number | undefined {
    return this.members.get(hash)?.time;
  }

  /** 條目是否為孤兒。 */
  isOrphan(hash: string): boolean {
    return this.orphanSet.has(hash);
  }

  /** 目前的孤兒 hash。 */
  orphans(): string[] {
    return [...this.orphanSet];
  }

  /** S 的全部成員 hash。 */
  memberHashes(): string[] {
    return [...this.members.keys()];
  }

  /** S 的全部成員與各自的 parents、時鐘（複本）。 */
  memberNodes(): { hash: string; next: string[]; time: number }[] {
    return [...this.members].map(([hash, node]) => ({
      hash,
      next: [...node.next],
      time: node.time,
    }));
  }

  /** 以目前的 S 判定條目；staged 供同一批暫存中已判定有效的條目提供時鐘。 */
  judge(
    entry: { readonly next: readonly string[]; readonly clock: { readonly time: number } },
    staged?: (hash: string) => number | undefined,
  ): LedgerCutVerdict {
    return judgeLedgerEntryAgainstCut(
      entry,
      (hash) => this.members.get(hash)?.time ?? staged?.(hash),
      this.boundary === null,
    );
  }

  /** S 的極大元素（依 hash 字串排序），附 parents。 */
  maximal(): { hash: string; next: readonly string[] }[] {
    return [...this.maximalSet]
      .sort()
      .map((hash) => ({ hash, next: this.members.get(hash)!.next }));
  }

  /**
   * join 與本機提交的容量判定：硬上限一律適用、連同離開 S 後還不可淘汰的條目計算；業務上限只計 S、
   * 只放行保留批次。筆數與位元組數並行。
   */
  assertCapacity(entries: number, bytes: number, reserved?: () => boolean): void {
    const retained = this.retained();
    this.assertHardLimit(entries + retained.entries, bytes + retained.bytes);
    if (
      (this.members.size + entries > this.businessLimit ||
        this.memberBytes + bytes > this.byteLimits.business) &&
      reserved?.() !== true
    )
      throw new LedgerCutCapacityError('business');
  }

  /** S 再加 entries 筆、合計 bytes 位元組後，任一個超過硬上限時拋出。 */
  private assertHardLimit(entries: number, bytes: number): void {
    if (this.members.size + entries > this.limit || this.memberBytes + bytes > this.byteLimits.hard)
      throw new LedgerCutCapacityError('reserved');
  }

  /**
   * 把已判定有效的條目加入 S；呼叫端須先以 {@link judge} 判定。
   *
   * @param hash 條目 hash。
   * @param node parents、時鐘與位元組數。
   * @throws RangeError S 超過硬上限。業務上限不在這裡判定：條目是否佔用保留區已由 join 的
   *   {@link assertCapacity} 決定，開庫重建與邊界推進則只以硬上限為界。
   */
  admit(hash: string, node: LedgerCutNode): void {
    if (this.members.has(hash)) return;
    this.assertHardLimit(1, node.bytes);
    this.members.set(hash, { next: [...node.next], time: node.time, bytes: node.bytes });
    this.memberBytes += node.bytes;
    this.orphanSet.delete(hash);
    for (const parent of node.next) this.maximalSet.delete(parent);
    this.maximalSet.add(hash);
  }

  /** 記錄一筆不在 S 的本機條目為孤兒。 */
  markOrphan(hash: string): void {
    if (!this.members.has(hash)) this.orphanSet.add(hash);
  }

  /**
   * 推進到新檢查點 K'：S' 為從 K' heads 在 S 內求的閉包。呼叫端須先確認 K' 的 heads 都在
   * 目前的 S（不在就是無效檢查點，以 checkpoint-outside-cut 拒絕）。S 的成員已經滿足時鐘規則。
   *
   * @param nextBoundary K' 的 heads（canonical、非空、都在目前的 S）。
   * @returns 新切面，與從 S 中掉出、不在 S' 的條目 hash（呼叫端再扣除新涵蓋的條目得到新孤兒）。
   * @throws Error K' 的 head 不在目前的 S。
   */
  restrict(nextBoundary: readonly string[]): { cut: LedgerCut; dropped: string[] } {
    const entries = new Map(this.members);
    const { cut, unselected } = LedgerCut.compute(
      nextBoundary,
      entries,
      this.limit,
      this.businessLimit,
      this.byteLimits,
    );
    for (const orphan of this.orphanSet) cut.orphanSet.add(orphan);
    cut.retained = this.retained;
    return { cut, dropped: unselected };
  }

  /** 完整複本，供 rollback 還原。 */
  clone(): LedgerCut {
    const copy = new LedgerCut(
      this.boundary,
      this.limit,
      this.businessLimit,
      this.byteLimits,
      this.orphanSet,
    );
    for (const [hash, node] of this.members) copy.members.set(hash, node);
    copy.memberBytes = this.memberBytes;
    copy.retained = this.retained;
    for (const hash of this.maximalSet) copy.maximalSet.add(hash);
    return copy;
  }
}
