/**
 * 帳本檢查點（≠回合 consensus anchor）純邏輯：治理 signer set quorum、hot/cold 分桶、
 * 檢查點憑證的驗證、裁剪、canonical 編解碼與公告鍵。本體 shape 見 checkpoint-body；
 * 觸發與輪次見 checkpoint-protocol；OrbitDB／IPFS 接線在儲存層（checkpoint-store／ipfs-node）。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import { base32 } from 'multiformats/bases/base32';
import { CID as MultiformatsCID } from 'multiformats/cid';
import type { CID, PeerId, Timestamp } from '@open4wd/interfaces';
import { lowercaseHex } from '../encoding/bytes';
import { peerIdToPublicKey, verifyMessage } from '../key-manager/ed25519';
import { currentHotPartitions, partitionKeyOf, type ColdPartitionKey } from './derive-utils';
import type { MatchRecord } from './derived-state';
import type { LedgerCheckpoint, LedgerCheckpointCertificate, SignerSignature } from './events';
import { ledgerSigningDigest } from './ledger-signing';
import { cidOfBytes, encodeSignerSet } from './state-codec';

/** 社群治理 signer set 下限；另允許初期單一真治理者，N=2 明確非法。 */
export const LEDGER_CHECKPOINT_MIN_SIGNER_SET = 3;
export const LEDGER_CHECKPOINT_MAX_SIGNER_SET = 64;
/** 單一 canonical 檢查點憑證 block 的 byte 上限。 */
export const LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES = 16 * 1024;

const ED25519_SIGNATURE_BYTES = 64;
const CERTIFICATE_KEYS = ['checkpoint_cid', 'signatures'].sort().join('\0');
const SIGNER_SIGNATURE_KEYS = ['sig', 'signer'].join('\0');

/** 治理 quorum＝floor(2N/3)+1（賽內 ⌊N/2⌋+1 是另一機制、各管各） */
export function checkpointQuorum(signerSetSize: number): number {
  return Math.floor((2 * signerSetSize) / 3) + 1;
}

/** 判斷 signer set 大小是否足以形成 checkpoint quorum。 */
export function canFinalizeSignerSet(signerSetSize: number): boolean {
  return signerSetSize === 1 || signerSetSize >= LEDGER_CHECKPOINT_MIN_SIGNER_SET;
}

/**
 * hot/cold 分桶（純函數；在 proposer 階段以 consensusNow 呼叫——apply 階段一律入
 * hot、不查時間）。桶鍵＝finishedAt 的 UTC quarter；落在近 hotMatchQuarters 個
 * quarter 內留 hot，其餘依 quarter 進 cold 桶（後續合併既有 partition、序列化為
 * 獨立 CID 屬 checkpoint-store 儲存層）。
 */
export function bucketMatchesForCold(
  recentMatches: ReadonlyMap<string, MatchRecord>,
  now: Timestamp,
  hotMatchQuarters: number,
): {
  hot: ReadonlyMap<string, MatchRecord>;
  cold: ReadonlyMap<ColdPartitionKey, ReadonlyMap<string, MatchRecord>>;
} {
  const hotKeys = new Set<ColdPartitionKey>(currentHotPartitions(now, hotMatchQuarters));
  const hot = new Map<string, MatchRecord>();
  const cold = new Map<ColdPartitionKey, Map<string, MatchRecord>>();
  for (const [matchId, record] of recentMatches) {
    const key = partitionKeyOf(record.finishedAt);
    if (hotKeys.has(key)) {
      hot.set(matchId, record);
      continue;
    }
    const bucket = cold.get(key) ?? new Map<string, MatchRecord>();
    bucket.set(matchId, record);
    cold.set(key, bucket);
  }
  return { hot, cold };
}

function compareSigners(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isSignerSignature(value: unknown): value is SignerSignature {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    Object.keys(item).sort().join('\0') === SIGNER_SIGNATURE_KEYS &&
    typeof item['signer'] === 'string' &&
    item['sig'] instanceof Uint8Array &&
    item['sig'].byteLength === ED25519_SIGNATURE_BYTES
  );
}

/** signatures 為 {signer, sig} 陣列、signer 依字串嚴格升冪（因此不重複）、1..64 筆。 */
function isOrderedSignatureList(value: unknown): value is SignerSignature[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= LEDGER_CHECKPOINT_MAX_SIGNER_SET &&
    value.every(isSignerSignature) &&
    value.every(
      (item, index) => index === 0 || compareSigners(value[index - 1]!.signer, item.signer) < 0,
    )
  );
}

/**
 * 檢查點憑證驗證：signer set 大小為 1 或 3..64，本體的 signer_set_size、quorum、signer_set_cid
 * 與 signer set 相符；signatures 依 signer 嚴格升冪、每個 signer 屬 signer set、每份簽章對
 * ledgerSigningDigest(ledgerAddress, 本體) 有效，且份數至少 quorum。任一不符即整份拒絕。
 */
export function verifyCheckpointCertificate(
  body: LedgerCheckpoint,
  signatures: readonly SignerSignature[],
  signerSet: ReadonlySet<PeerId>,
  ledgerAddress: string,
): boolean {
  if (!canFinalizeSignerSet(signerSet.size) || signerSet.size > LEDGER_CHECKPOINT_MAX_SIGNER_SET)
    return false;
  if (
    body.signer_set_size !== signerSet.size ||
    body.quorum !== checkpointQuorum(signerSet.size) ||
    body.signer_set_cid !== cidOfBytes(encodeSignerSet(signerSet))
  )
    return false;
  if (!isOrderedSignatureList(signatures) || signatures.length < body.quorum) return false;
  let digest: Uint8Array;
  try {
    digest = ledgerSigningDigest(ledgerAddress, body);
  } catch {
    return false;
  }
  return signatures.every(({ signer, sig }) => {
    if (!signerSet.has(signer)) return false;
    const publicKey = peerIdToPublicKey(signer);
    return publicKey !== null && verifyMessage(publicKey, digest, sig);
  });
}

/** 裁剪憑證：依 signer 升冪取前 quorum 份；本體 CID 不變。 */
export function trimCheckpointCertificate(
  certificate: LedgerCheckpointCertificate,
  quorum: number,
): LedgerCheckpointCertificate {
  return {
    checkpoint_cid: certificate.checkpoint_cid,
    signatures: [...certificate.signatures]
      .sort((left, right) => compareSigners(left.signer, right.signer))
      .slice(0, quorum),
  };
}

function isContentCid(value: unknown): value is CID {
  if (typeof value !== 'string' || !value.startsWith('b')) return false;
  try {
    const cid = MultiformatsCID.parse(value);
    return (
      cid.version === 1 &&
      cid.code === dagCbor.code &&
      cid.multihash.code === 0x12 &&
      cid.multihash.size === 32 &&
      cid.toString(base32) === value
    );
  } catch {
    return false;
  }
}

function isCertificateShape(value: unknown): value is LedgerCheckpointCertificate {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const certificate = value as Record<string, unknown>;
  return (
    Object.keys(certificate).sort().join('\0') === CERTIFICATE_KEYS &&
    isContentCid(certificate['checkpoint_cid']) &&
    isOrderedSignatureList(certificate['signatures']) &&
    certificate['signatures'].every(({ signer }) => peerIdToPublicKey(signer) !== null)
  );
}

/**
 * 憑證的 canonical dag-cbor bytes：checkpoint_cid 為 canonical 內容 CID、signatures 依 signer
 * 嚴格升冪且 1..64 份；超過 LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES 拋錯。
 */
export function encodeCheckpointCertificate(certificate: LedgerCheckpointCertificate): Uint8Array {
  if (!isCertificateShape(certificate)) throw new Error('invalid checkpoint certificate shape');
  const encoded = dagCbor.encode({
    checkpoint_cid: certificate.checkpoint_cid,
    signatures: certificate.signatures.map(({ signer, sig }) => ({ signer, sig })),
  });
  const bytes = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  if (bytes.byteLength > LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES)
    throw new RangeError('checkpoint certificate too large');
  return bytes;
}

/** 解碼不可信的憑證 bytes：byte 上限、形狀與 canonical 編碼任一不符拋錯。 */
export function decodeCheckpointCertificate(bytes: Uint8Array): LedgerCheckpointCertificate {
  if (bytes.byteLength > LEDGER_CHECKPOINT_CERTIFICATE_MAX_BYTES)
    throw new RangeError('checkpoint certificate too large');
  const decoded: unknown = dagCbor.decode(bytes);
  if (!isCertificateShape(decoded)) throw new Error('invalid checkpoint certificate shape');
  const canonical = encodeCheckpointCertificate(decoded);
  if (
    canonical.byteLength !== bytes.byteLength ||
    !canonical.every((byte, index) => byte === bytes[index])
  )
    throw new Error('checkpoint certificate is not canonical');
  return decoded;
}

/**
 * 公告鍵：`${checkpointCid}#${hex(sha256(dagCbor(signatures)))}`。同一本體配不同簽章組合得到
 * 不同的鍵，採納佇列的去重與永久無效快取以此為鍵，壞簽章的公告不會連帶封鎖同一本體。
 * signatures 無法以 dag-cbor 編碼時回 null。
 */
export function checkpointAnnouncementKey(checkpointCid: CID, signatures: unknown): string | null {
  try {
    const encoded = dagCbor.encode(signatures);
    return `${checkpointCid}#${lowercaseHex(sha256(encoded))}`;
  } catch {
    return null;
  }
}
