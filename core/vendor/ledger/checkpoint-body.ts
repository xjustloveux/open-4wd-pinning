/**
 * 檢查點本體 shape 的單一來源：欄位清單、形狀閘、canonical 編碼與本體 CID。
 * 本體不含簽章，檢查點 CID 即本體 canonical dag-cbor bytes 的 CID；簽章另以憑證表示。
 */
import * as dagCbor from '@ipld/dag-cbor';
import { base32 } from 'multiformats/bases/base32';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import type { CID, PeerId } from '@open4wd/interfaces';
import { peerIdToPublicKey } from '../key-manager/ed25519';
import {
  LEDGER_CHECKPOINT_MAX_SIGNER_SET,
  canFinalizeSignerSet,
  checkpointQuorum,
} from './checkpoint';
import type { LedgerCheckpoint } from './events';
import { cidOfBytes } from './state-codec';

/** 本體的全部欄位；多一個或少一個都不是本體。 */
export const CHECKPOINT_BODY_KEYS = [
  'checkpoint_version',
  'timestamp',
  'round',
  'log_head_cids',
  'derived_state_cid',
  'previous_checkpoint_cid',
  'signer_set_cid',
  'signer_set_size',
  'quorum',
  'proposer',
  'next_signer_set_cid',
] as const;

/** 單一 canonical 本體 block 的 byte 上限。 */
export const LEDGER_CHECKPOINT_MAX_BYTES = 32 * 1024;
/** log_head_cids 的筆數上限。 */
export const LEDGER_CHECKPOINT_MAX_HEADS = 64;

const SORTED_BODY_KEYS = [...CHECKPOINT_BODY_KEYS].sort().join('\0');

function exactCid(value: unknown, base: 'entry' | 'content'): boolean {
  if (
    typeof value !== 'string' ||
    (base === 'entry' ? !value.startsWith('z') : !value.startsWith('b'))
  )
    return false;
  try {
    const cid =
      base === 'entry' ? MultiformatsCID.parse(value, base58btc) : MultiformatsCID.parse(value);
    return (
      cid.version === 1 &&
      cid.code === dagCbor.code &&
      cid.multihash.code === 0x12 &&
      cid.multihash.size === 32 &&
      cid.toString(base === 'entry' ? base58btc : base32) === value
    );
  } catch {
    return false;
  }
}

function compareEntryCids(left: string, right: string): number {
  const leftBytes = MultiformatsCID.parse(left, base58btc).bytes;
  const rightBytes = MultiformatsCID.parse(right, base58btc).bytes;
  const length = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index++) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) return difference;
  }
  return leftBytes.length - rightBytes.length;
}

function validHeads(value: unknown, previous: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const minimum = previous === null ? 0 : 1;
  return (
    value.length >= minimum &&
    value.length <= LEDGER_CHECKPOINT_MAX_HEADS &&
    value.every((cid) => exactCid(cid, 'entry')) &&
    value.every(
      (cid, index) =>
        index === 0 || compareEntryCids(value[index - 1] as string, cid as string) < 0,
    )
  );
}

/**
 * 本體形狀閘（digest、編碼與重算前的固定成本檢查）：欄位恰為 CHECKPOINT_BODY_KEYS、
 * checkpoint_version 為 1、timestamp 與 round 為非負安全整數、log_head_cids 依 CID bytes
 * 嚴格升冪（previous 為 null 時 0..64 筆，否則 1..64 筆）、各 CID 為 canonical 形、
 * signer set 大小為 1 或 3..64 且 quorum 等於 checkpointQuorum、proposer 為有效 PeerId。
 */
export function isCheckpointBodyShape(value: unknown): value is LedgerCheckpoint {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).sort().join('\0') !== SORTED_BODY_KEYS) return false;
  const size = body['signer_set_size'];
  const previous = body['previous_checkpoint_cid'];
  return (
    body['checkpoint_version'] === 1 &&
    Number.isSafeInteger(body['timestamp']) &&
    (body['timestamp'] as number) >= 0 &&
    Number.isSafeInteger(body['round']) &&
    (body['round'] as number) >= 0 &&
    (previous === null || exactCid(previous, 'content')) &&
    validHeads(body['log_head_cids'], previous) &&
    exactCid(body['derived_state_cid'], 'content') &&
    exactCid(body['signer_set_cid'], 'content') &&
    exactCid(body['next_signer_set_cid'], 'content') &&
    Number.isSafeInteger(size) &&
    canFinalizeSignerSet(size as number) &&
    (size as number) <= LEDGER_CHECKPOINT_MAX_SIGNER_SET &&
    body['quorum'] === checkpointQuorum(size as number) &&
    typeof body['proposer'] === 'string' &&
    peerIdToPublicKey(body['proposer'] as PeerId) !== null
  );
}

/** 本體的 canonical dag-cbor bytes；形狀不符或超過 LEDGER_CHECKPOINT_MAX_BYTES 時拋錯。 */
export function encodeCheckpointBody(body: LedgerCheckpoint): Uint8Array {
  if (!isCheckpointBodyShape(body)) throw new Error('invalid checkpoint shape');
  const encoded = dagCbor.encode(body);
  const bytes = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  if (bytes.byteLength > LEDGER_CHECKPOINT_MAX_BYTES)
    throw new RangeError('checkpoint block too large');
  return bytes;
}

/** 檢查點 CID：本體 canonical bytes 的 CID。 */
export function checkpointBodyCid(body: LedgerCheckpoint): CID {
  return cidOfBytes(encodeCheckpointBody(body));
}

/**
 * 解碼不可信的本體 block：先驗 byte 上限與 CID，再驗形狀與 canonical 編碼；任一不符拋錯。
 */
export function decodeCheckpointBody(cid: CID, bytes: Uint8Array): LedgerCheckpoint {
  if (bytes.byteLength > LEDGER_CHECKPOINT_MAX_BYTES)
    throw new RangeError('checkpoint block too large');
  if (cidOfBytes(bytes) !== cid) throw new Error('checkpoint CID mismatch');
  const decoded: unknown = dagCbor.decode(bytes);
  if (!isCheckpointBodyShape(decoded)) throw new Error('invalid checkpoint shape');
  const canonical = encodeCheckpointBody(decoded);
  if (
    canonical.byteLength !== bytes.byteLength ||
    !canonical.every((byte, index) => byte === bytes[index])
  )
    throw new Error('checkpoint block is not canonical');
  return decoded;
}
