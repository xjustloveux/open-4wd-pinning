import type { CID } from '@open4wd/interfaces';
import type { AssetVersionDerivedState, DerivedState } from '../ledger/derived-state';

/** 版本 concrete CID → 不變的首 CID 血緣節點；舊 checkpoint/未知 CID 以自身為節點。 */
export function resolveLineageNode(cid: CID, state: AssetVersionDerivedState): CID {
  return state.lineageNodeByCid.get(cid) ?? cid;
}

/** 已判抄的血緣節點：任一版本在仲裁黑名單內即是。 */
export function condemnedLineageNodes({
  moderation,
  assetVersion,
}: Pick<DerivedState, 'moderation' | 'assetVersion'>): ReadonlySet<CID> {
  return new Set([...moderation.blacklist].map((cid) => resolveLineageNode(cid, assetVersion)));
}

/**
 * 從 cid 沿版本後繼邊（successorEdges）走到沒有後繼的版本並回傳；沒有後繼時回傳 cid 本身。
 * 後繼邊成環時停在回到已走過版本之前的最後一個版本。
 */
export function latestVersionCid(cid: CID, state: AssetVersionDerivedState): CID {
  const visited = new Set<CID>([cid]);
  let current = cid;
  for (;;) {
    const next = state.successorEdges.get(current);
    if (next === undefined || visited.has(next)) return current;
    visited.add(next);
    current = next;
  }
}

/**
 * 把一場比賽用到的具體 CID 依血緣節點分組：每個節點的代表 CID 取通過 admits 的版本中字典序
 * 最小者，沒有版本通過的節點不列入。回傳血緣節點 → 代表 CID，迭代序為各節點的版本在 cids
 * 中首次通過 admits 的順序。結算與使用量寫入以此讓每個血緣節點每場只計一次；升版對應表為空時
 * 每個 CID 自成節點、代表即自身。
 */
export function lineageNodeRepresentatives(
  cids: Iterable<CID>,
  assetVersion: AssetVersionDerivedState,
  admits: (cid: CID) => boolean = () => true,
): ReadonlyMap<CID, CID> {
  const representatives = new Map<CID, CID>();
  for (const cid of cids) {
    if (!admits(cid)) continue;
    const node = resolveLineageNode(cid, assetVersion);
    const current = representatives.get(node);
    if (current === undefined || cid < current) representatives.set(node, cid);
  }
  return representatives;
}
