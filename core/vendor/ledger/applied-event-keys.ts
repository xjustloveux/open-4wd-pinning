/**
 * fold 事件去重集合（LEDGER-R-124）。
 *
 * 鍵＝事件鍵（ledgerEventKey：事件 dag-cbor 編碼的 SHA-256）的前 LEDGER_FOLD_EVENT_KEY_BYTES
 * bytes，以十六進位字串保存。集合只記 canonical fold 接受（accepted）的事件。重複事件的時戳相同
 * （時戳在鍵的原像內），所以查詢沿事件時戳走一條固定路徑即可。
 *
 * 記憶體結構是不可變的分層樹：分桶（LEDGER_FOLD_EVENT_KEY_BUCKET_MS）→ 秒 → 毫秒（同一時戳的
 * 一組鍵）→ 依鍵的十六進位字元逐位分支的前綴樹。前綴樹的葉至多 TRIE_LEAF_MAX 個鍵，超過即依下一個
 * 字元分支；分支只在插入時發生，所以樹形只由鍵集合決定。記入一筆只複製路徑上的節點：桶內至多 600
 * 秒、每秒至多 1,000 個毫秒、前綴樹每層至多 16 個子節點、葉至多 TRIE_LEAF_MAX 個鍵，所以成本不隨
 * 單一桶或單一時戳的鍵數線性增長；刻意挑選鍵前綴也只能加深前綴樹，每加深一層要多算 16 倍的事件。
 * 逐出與修剪都以整個毫秒節點為單位移除，不必逐鍵掃描。
 *
 * 判定只依集合內容、狀態的 derivedAt、以及容量逐出後記下的 evictedThrough，與插入順序和分層方式
 * 無關。編碼與分層無關：每個分桶編成一段依鍵位元組排序的紀錄，桶表交給 dag-cbor 的 canonical
 * 鍵排序，同一集合只有一種位元組表示。
 *
 * 單簽事件的年齡下限：時戳 < max(derivedAt − W, evictedThrough + 1) 時不套用。時戳低於這個下限
 * 的多簽事件照常交給規則簿，但不查也不記集合；時戳在下限以上的多簽事件照常去重並記入。因此
 * 集合內每個鍵的時戳都不低於它被記入當下的下限，見 recordAppliedEventKey。
 */
import type { Timestamp } from '@open4wd/interfaces';
import { Protocol } from '@open4wd/system-constants';
import { lowercaseHex } from '../encoding/bytes';
import { ledgerEventKey } from './ledger-reserved-control';

const {
  LEDGER_FOLD_EVENT_DEDUP_WINDOW_MS: WINDOW_MS,
  LEDGER_FOLD_EVENT_KEY_BYTES: KEY_BYTES,
  LEDGER_FOLD_EVENT_KEY_BUCKET_MS: BUCKET_MS,
  LEDGER_FOLD_EVENT_KEYS_MAX: KEYS_MAX,
} = Protocol.ledger;

/** 編碼中每筆紀錄的位元組數：鍵加 4 bytes 桶內時戳位移（大端序）。 */
const RECORD_BYTES = KEY_BYTES + 4;
/** 分層結構的第二層寬度（秒）；只影響記憶體結構，不影響編碼與判定。 */
const SECOND_MS = 1_000;
/** 前綴樹的葉最多容納的鍵數；超過即依下一個十六進位字元分支。只影響記憶體結構。 */
const TRIE_LEAF_MAX = 32;
const KEY_HEX_PATTERN = new RegExp(`^[0-9a-f]{${KEY_BYTES * 2}}$`);
const BUCKET_KEY_PATTERN = /^(0|[1-9][0-9]*)$/;

/** 前綴樹：葉是至多 TRIE_LEAF_MAX 個鍵的集合，分支節點依下一個十六進位字元指向子樹。 */
export type AppliedEventKeyTrie = ReadonlySet<string> | AppliedEventKeyTrieBranch;

/** 前綴樹的分支節點。 */
export interface AppliedEventKeyTrieBranch {
  /** 下一個十六進位字元 → 子樹。不含空子樹。 */
  readonly children: ReadonlyMap<string, AppliedEventKeyTrie>;
}

/** 同一事件時戳的一組鍵。 */
export interface AppliedEventKeyInstant {
  /** 這組鍵的數量。 */
  readonly size: number;
  /** 這組鍵的前綴樹。 */
  readonly keys: AppliedEventKeyTrie;
}

/** 同一秒內的各組鍵。 */
export interface AppliedEventKeySecond {
  /** 這一秒內的鍵數。 */
  readonly size: number;
  /** 事件時戳 → 該時戳的一組鍵。不含空節點。 */
  readonly instants: ReadonlyMap<Timestamp, AppliedEventKeyInstant>;
}

/** 一個分桶內的各秒。 */
export interface AppliedEventKeyBucket {
  /** 這個分桶內的鍵數。 */
  readonly size: number;
  /** 秒起點 → 這一秒的鍵。不含空節點。 */
  readonly seconds: ReadonlyMap<Timestamp, AppliedEventKeySecond>;
}

/** canonical fold 已接受事件的去重集合（記憶體視圖；隨檢查點序列化）。 */
export interface AppliedEventKeySet {
  /** 桶起點（事件時戳向下取整到分桶寬度的倍數）→ 分桶。不含空桶。 */
  readonly buckets: ReadonlyMap<Timestamp, AppliedEventKeyBucket>;
  /** 全部鍵數。由 buckets 決定，不另行序列化。 */
  readonly size: number;
  /**
   * 容量逐出後的年齡下限：時戳 ≤ 此值的單簽事件不套用。從未逐出、或檢查點成形時已落在
   * derivedAt − W 之前（不再有作用）時為 null。
   */
  readonly evictedThrough: Timestamp | null;
}

/** 檢查點狀態內去重集合的 dag-cbor 形狀。 */
export interface AppliedEventKeySetWire {
  readonly buckets: Record<string, Uint8Array>;
  readonly evictedThrough: Timestamp | null;
}

/** 空的去重集合。 */
export function emptyAppliedEventKeys(): AppliedEventKeySet {
  return { buckets: new Map(), size: 0, evictedThrough: null };
}

/**
 * 事件的 fold 去重鍵：事件鍵的前 LEDGER_FOLD_EVENT_KEY_BYTES bytes（十六進位）。事件無法以
 * dag-cbor 編碼時回 null。
 */
export function appliedEventKeyOf(event: unknown): string | null {
  const full = ledgerEventKey(event);
  return full === null ? null : full.slice(0, KEY_BYTES * 2);
}

/** 由完整事件鍵（64 字元十六進位，例如准入事件日誌的紀錄 id）取出 fold 去重鍵。 */
export function appliedEventKeyFromEventKey(eventKey: string): string {
  return eventKey.slice(0, KEY_BYTES * 2);
}

function bucketStartOf(timestamp: Timestamp): Timestamp {
  return timestamp - (timestamp % BUCKET_MS);
}

function secondStartOf(timestamp: Timestamp): Timestamp {
  return timestamp - (timestamp % SECOND_MS);
}

function isTrieLeaf(trie: AppliedEventKeyTrie): trie is ReadonlySet<string> {
  return trie instanceof Set;
}

function trieHas(trie: AppliedEventKeyTrie, key: string): boolean {
  let node = trie;
  for (let depth = 0; !isTrieLeaf(node); depth++) {
    const child = node.children.get(key[depth]!);
    if (child === undefined) return false;
    node = child;
  }
  return node.has(key);
}

/** 依 depth 位置的字元把一組鍵分成子樹；子樹仍超過葉上限時再往下分。 */
function trieFromKeys(keys: Iterable<string>, depth: number): AppliedEventKeyTrie {
  const all = [...keys];
  if (all.length <= TRIE_LEAF_MAX || depth >= KEY_BYTES * 2) return new Set(all);
  const groups = new Map<string, string[]>();
  for (const key of all) {
    const group = groups.get(key[depth]!);
    if (group === undefined) groups.set(key[depth]!, [key]);
    else group.push(key);
  }
  const children = new Map<string, AppliedEventKeyTrie>();
  for (const [char, group] of groups) children.set(char, trieFromKeys(group, depth + 1));
  return { children };
}

/** 插入一個不在樹內的鍵，只複製路徑上的節點。 */
function trieWith(trie: AppliedEventKeyTrie, key: string, depth: number): AppliedEventKeyTrie {
  if (isTrieLeaf(trie)) {
    const keys = new Set(trie);
    keys.add(key);
    return keys.size <= TRIE_LEAF_MAX ? keys : trieFromKeys(keys, depth);
  }
  const char = key[depth]!;
  const child = trie.children.get(char);
  const children = new Map(trie.children);
  children.set(char, child === undefined ? new Set([key]) : trieWith(child, key, depth + 1));
  return { children };
}

function* trieKeys(trie: AppliedEventKeyTrie): Generator<string> {
  if (isTrieLeaf(trie)) yield* trie;
  else for (const child of trie.children.values()) yield* trieKeys(child);
}

function validTimestamp(timestamp: Timestamp): boolean {
  return Number.isSafeInteger(timestamp) && timestamp >= 0;
}

/** 去重鍵是否在集合內；timestamp 為事件時戳，決定查詢路徑。 */
export function appliedEventKeysHas(
  set: AppliedEventKeySet,
  key: string,
  timestamp: Timestamp,
): boolean {
  if (!validTimestamp(timestamp)) return false;
  const instant = set.buckets
    .get(bucketStartOf(timestamp))
    ?.seconds.get(secondStartOf(timestamp))
    ?.instants.get(timestamp);
  return instant !== undefined && trieHas(instant.keys, key);
}

/**
 * 單簽事件可套用的最小時戳：max(derivedAt − W, evictedThrough + 1)。時戳等於此值的事件照常套用，
 * 小於此值的不套用。時戳低於此值的多簽事件照常套用，但不查也不記去重集合。
 */
export function appliedEventAgeFloor(derivedAt: Timestamp, set: AppliedEventKeySet): Timestamp {
  const windowFloor = derivedAt - WINDOW_MS;
  return set.evictedThrough === null ? windowFloor : Math.max(windowFloor, set.evictedThrough + 1);
}

function minKey(map: ReadonlyMap<Timestamp, unknown>): Timestamp {
  let min = Infinity;
  for (const key of map.keys()) if (key < min) min = key;
  return min;
}

/** 移除 bucket 內最舊的一組鍵（同一時戳）；回傳新分桶（全空時為 null）、該時戳與移除數。 */
function withoutOldestInstant(bucket: AppliedEventKeyBucket): {
  readonly bucket: AppliedEventKeyBucket | null;
  readonly timestamp: Timestamp;
  readonly removed: number;
} {
  const secondStart = minKey(bucket.seconds);
  const second = bucket.seconds.get(secondStart)!;
  const timestamp = minKey(second.instants);
  const removed = second.instants.get(timestamp)!.size;
  const seconds = new Map(bucket.seconds);
  if (second.size === removed) seconds.delete(secondStart);
  else {
    const instants = new Map(second.instants);
    instants.delete(timestamp);
    seconds.set(secondStart, { size: second.size - removed, instants });
  }
  return {
    bucket: seconds.size === 0 ? null : { size: bucket.size - removed, seconds },
    timestamp,
    removed,
  };
}

/**
 * 記入一筆被接受事件的鍵；已在集合內時原樣回傳。超過容量時依時戳由舊到新逐出：每次移除時戳
 * 最小的一整組（同一時戳的鍵一併移除），直到不超過容量，並把 evictedThrough 提高到被移除者的
 * 時戳。
 *
 * fold 只記入時戳不低於當下年齡下限 max(derivedAt − W, evictedThrough + 1) 的鍵，而下限只增不減，
 * 所以每次被逐出的時戳都大於先前的 evictedThrough；取 max 只是防禦（例如直接組出的集合）。
 * 新記入的鍵本身最舊時也會被逐出：事件已套用一次；它的時戳不低於記入時的下限，逐出後下限提高到
 * 該時戳，同一事件之後再出現時，單簽事件由年齡下限擋下，多簽事件因低於下限而只交給各自的領域閘。
 *
 * @param capacity 容量上限；省略時用 LEDGER_FOLD_EVENT_KEYS_MAX。
 * @throws RangeError timestamp 不是非負安全整數。
 */
export function recordAppliedEventKey(
  set: AppliedEventKeySet,
  key: string,
  timestamp: Timestamp,
  capacity: number = KEYS_MAX,
): AppliedEventKeySet {
  if (!validTimestamp(timestamp))
    throw new RangeError('applied event timestamp must be a non-negative safe integer');
  if (appliedEventKeysHas(set, key, timestamp)) return set;
  const bucketStart = bucketStartOf(timestamp);
  const secondStart = secondStartOf(timestamp);
  const bucket = set.buckets.get(bucketStart);
  const second = bucket?.seconds.get(secondStart);
  const instant = second?.instants.get(timestamp);
  const keys = instant === undefined ? new Set([key]) : trieWith(instant.keys, key, 0);
  const instants = new Map(second?.instants ?? []);
  instants.set(timestamp, { size: (instant?.size ?? 0) + 1, keys });
  const seconds = new Map(bucket?.seconds ?? []);
  seconds.set(secondStart, { size: (second?.size ?? 0) + 1, instants });
  const buckets = new Map(set.buckets);
  buckets.set(bucketStart, { size: (bucket?.size ?? 0) + 1, seconds });
  let size = set.size + 1;
  let evictedThrough = set.evictedThrough;
  while (size > capacity && buckets.size > 0) {
    const oldestStart = minKey(buckets);
    const evicted = withoutOldestInstant(buckets.get(oldestStart)!);
    if (evicted.bucket === null) buckets.delete(oldestStart);
    else buckets.set(oldestStart, evicted.bucket);
    size -= evicted.removed;
    evictedThrough =
      evictedThrough === null ? evicted.timestamp : Math.max(evictedThrough, evicted.timestamp);
  }
  return { buckets, size, evictedThrough };
}

/** 依序列出集合內的 [鍵, 事件時戳]（順序依分層結構，不保證排序）。 */
export function* appliedEventKeyEntries(
  set: AppliedEventKeySet,
): Generator<readonly [string, Timestamp]> {
  for (const bucket of set.buckets.values())
    for (const second of bucket.seconds.values())
      for (const [timestamp, instant] of second.instants)
        for (const key of trieKeys(instant.keys)) yield [key, timestamp];
}

/**
 * 由 [鍵, 事件時戳] 一次建出集合（建構期可變、完成後不再修改）；同一鍵出現兩次時只算一次。
 * 不做容量逐出，呼叫端負責確認筆數。
 *
 * @throws RangeError 有時戳不是非負安全整數。
 */
export function appliedEventKeysFromEntries(
  entries: Iterable<readonly [string, Timestamp]>,
  evictedThrough: Timestamp | null = null,
): AppliedEventKeySet {
  interface MutableSecond {
    size: number;
    instants: Map<Timestamp, Set<string>>;
  }
  interface MutableBucket {
    size: number;
    seconds: Map<Timestamp, MutableSecond>;
  }
  const grouped = new Map<Timestamp, MutableBucket>();
  let size = 0;
  for (const [key, timestamp] of entries) {
    if (!validTimestamp(timestamp))
      throw new RangeError('applied event timestamp must be a non-negative safe integer');
    const bucketStart = bucketStartOf(timestamp);
    const secondStart = secondStartOf(timestamp);
    let bucket = grouped.get(bucketStart);
    if (bucket === undefined) grouped.set(bucketStart, (bucket = { size: 0, seconds: new Map() }));
    let second = bucket.seconds.get(secondStart);
    if (second === undefined)
      bucket.seconds.set(secondStart, (second = { size: 0, instants: new Map() }));
    let keys = second.instants.get(timestamp);
    if (keys === undefined) second.instants.set(timestamp, (keys = new Set()));
    if (keys.has(key)) continue;
    keys.add(key);
    second.size++;
    bucket.size++;
    size++;
  }
  const buckets = new Map<Timestamp, AppliedEventKeyBucket>();
  for (const [bucketStart, bucket] of grouped) {
    const seconds = new Map<Timestamp, AppliedEventKeySecond>();
    for (const [secondStart, second] of bucket.seconds) {
      const instants = new Map<Timestamp, AppliedEventKeyInstant>();
      for (const [timestamp, keys] of second.instants)
        instants.set(timestamp, { size: keys.size, keys: trieFromKeys(keys, 0) });
      seconds.set(secondStart, { size: second.size, instants });
    }
    buckets.set(bucketStart, { size: bucket.size, seconds });
  }
  return { buckets, size, evictedThrough };
}

/** 只保留時戳 ≥ cutoff 的鍵；整層都在界線以上的節點原樣沿用，沒有移除任何鍵時回傳原分桶。 */
function pruneBucket(
  bucket: AppliedEventKeyBucket,
  cutoff: Timestamp,
): AppliedEventKeyBucket | null {
  const seconds = new Map<Timestamp, AppliedEventKeySecond>();
  let size = 0;
  for (const [secondStart, second] of bucket.seconds) {
    if (secondStart + SECOND_MS <= cutoff) continue;
    if (secondStart >= cutoff) {
      seconds.set(secondStart, second);
      size += second.size;
      continue;
    }
    const instants = new Map<Timestamp, AppliedEventKeyInstant>();
    let secondSize = 0;
    for (const [timestamp, instant] of second.instants)
      if (timestamp >= cutoff) {
        instants.set(timestamp, instant);
        secondSize += instant.size;
      }
    if (secondSize > 0) {
      seconds.set(secondStart, { size: secondSize, instants });
      size += secondSize;
    }
  }
  if (size === 0) return null;
  return size === bucket.size ? bucket : { size, seconds };
}

/**
 * 檢查點成形時的修剪（提案端與覆核端同式）：移除時戳 < derivedAt − W 的鍵；evictedThrough 已
 * 小於該界線時清為 null。兩者都不改變判定：被移除的鍵與被清掉的下限所能擋下的單簽事件，年齡下限
 * 本來就擋下；時戳低於下限的多簽事件本來就不查集合。沒有可修剪的內容時原樣回傳。
 */
export function pruneAppliedEventKeys(
  set: AppliedEventKeySet,
  derivedAt: Timestamp,
): AppliedEventKeySet {
  const cutoff = derivedAt - WINDOW_MS;
  const evictedThrough =
    set.evictedThrough !== null && set.evictedThrough < cutoff ? null : set.evictedThrough;
  let changed = evictedThrough !== set.evictedThrough;
  const buckets = new Map<Timestamp, AppliedEventKeyBucket>();
  let size = 0;
  for (const [start, bucket] of set.buckets) {
    if (start + BUCKET_MS <= cutoff) {
      changed = true;
      continue;
    }
    const kept = start >= cutoff ? bucket : pruneBucket(bucket, cutoff);
    if (kept !== bucket) changed = true;
    if (kept !== null) {
      buckets.set(start, kept);
      size += kept.size;
    }
  }
  return changed ? { buckets, size, evictedThrough } : set;
}

function hexToBytes(hex: string, target: Uint8Array, offset: number): void {
  for (let index = 0; index < KEY_BYTES; index++)
    target[offset + index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
}

/** 去重集合 → 檢查點狀態的 dag-cbor 形狀（與插入順序和分層方式無關）。 */
export function encodeAppliedEventKeys(set: AppliedEventKeySet): AppliedEventKeySetWire {
  const buckets: Record<string, Uint8Array> = {};
  for (const [start, bucket] of set.buckets) {
    const entries: [string, Timestamp][] = [];
    for (const second of bucket.seconds.values())
      for (const [timestamp, instant] of second.instants)
        for (const key of trieKeys(instant.keys)) entries.push([key, timestamp]);
    if (entries.length === 0) continue;
    entries.sort(([left], [right]) => (left < right ? -1 : 1));
    const bytes = new Uint8Array(entries.length * RECORD_BYTES);
    const view = new DataView(bytes.buffer);
    entries.forEach(([key, at], index) => {
      if (!KEY_HEX_PATTERN.test(key)) throw new TypeError('applied event key is not canonical hex');
      const offset = index * RECORD_BYTES;
      hexToBytes(key, bytes, offset);
      view.setUint32(offset + KEY_BYTES, at - start, false);
    });
    buckets[String(start)] = bytes;
  }
  return { buckets, evictedThrough: set.evictedThrough };
}

/**
 * 檢查點狀態的 dag-cbor 形狀 → 去重集合。缺欄、桶鍵不是分桶寬度倍數的十進位非負安全整數、空桶、
 * 紀錄長度不符、桶內鍵未嚴格遞增、位移超出桶寬、同一鍵出現兩次、總數超過上限、或 evictedThrough
 * 不是 null 也不是非負安全整數時拋 TypeError。
 */
export function decodeAppliedEventKeys(wire: unknown): AppliedEventKeySet {
  if (typeof wire !== 'object' || wire === null || Array.isArray(wire))
    throw new TypeError('derived state appliedEventKeys is missing or invalid');
  const record = wire as Record<string, unknown>;
  const evictedThrough = record['evictedThrough'];
  if (
    evictedThrough !== null &&
    (typeof evictedThrough !== 'number' || !validTimestamp(evictedThrough))
  )
    throw new TypeError('derived state appliedEventKeys.evictedThrough is invalid');
  const wireBuckets = record['buckets'];
  if (typeof wireBuckets !== 'object' || wireBuckets === null || Array.isArray(wireBuckets))
    throw new TypeError('derived state appliedEventKeys.buckets is missing or invalid');
  const entries: [string, Timestamp][] = [];
  const seen = new Set<string>();
  for (const [bucketKey, bytes] of Object.entries(wireBuckets as Record<string, unknown>)) {
    const start = Number(bucketKey);
    if (
      !BUCKET_KEY_PATTERN.test(bucketKey) ||
      !Number.isSafeInteger(start) ||
      start % BUCKET_MS !== 0 ||
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength === 0 ||
      bytes.byteLength % RECORD_BYTES !== 0
    )
      throw new TypeError('derived state appliedEventKeys bucket is invalid');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let previous: string | null = null;
    for (let offset = 0; offset < bytes.byteLength; offset += RECORD_BYTES) {
      const key = lowercaseHex(bytes.subarray(offset, offset + KEY_BYTES));
      const delta = view.getUint32(offset + KEY_BYTES, false);
      if (
        (previous !== null && previous >= key) ||
        delta >= BUCKET_MS ||
        !Number.isSafeInteger(start + delta) ||
        seen.has(key)
      )
        throw new TypeError('derived state appliedEventKeys bucket is not canonical');
      previous = key;
      seen.add(key);
      entries.push([key, start + delta]);
    }
    if (seen.size > KEYS_MAX)
      throw new TypeError('derived state appliedEventKeys exceeds capacity');
  }
  return appliedEventKeysFromEntries(entries, evictedThrough as Timestamp | null);
}
