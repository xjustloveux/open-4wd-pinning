import * as dagCbor from '@ipld/dag-cbor';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { base32 } from 'multiformats/bases/base32';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import {
  chainIdFromLedgerAddress,
  checkpointQuorum,
  cidOfBytes,
  emptyDerivedState,
  encodeCheckpointBody,
  encodeCheckpointCertificate,
  encodeDerivedState,
  encodeSignerSet,
  initialCheckpointProofCommitment,
  ledgerSigningDigest,
  publicKeyToPeerId,
  type CID,
  type InitialCheckpointProof,
  type LedgerCheckpoint,
  type Signature,
} from '../core';
import {
  createInitialCheckpointProofBundle,
  type InitialCheckpointProofBundle,
} from './initial-checkpoint-proof-bundle';

const toBytes = (value: unknown): Uint8Array => {
  const encoded = dagCbor.encode(value);
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
};

/** 一個 Orbit 條目形狀的塊：CID 以 base58btc 表示，可當作 log head 與來源帳本位址。 */
export const entryBlock = (label: string): { cid: CID; bytes: Uint8Array } => {
  const bytes = toBytes({ label });
  const cid = MultiformatsCID.parse(cidOfBytes(bytes), base32).toString(base58btc) as CID;
  return { cid, bytes };
};

/**
 * 建立單代來源檢查點鏈的鏈重生證明：本體由來源簽署者簽出憑證，成形後的治理集合為目標簽署者。
 * blocks 恰好是完整驗證會讀到的塊。
 */
export async function makeInitialCheckpointProofBundleFixture(): Promise<{
  proof: InitialCheckpointProof;
  bundle: InitialCheckpointProofBundle;
  blocks: Map<CID, Uint8Array>;
}> {
  const sourceKey = await generateKeyPair('Ed25519');
  const targetKey = await generateKeyPair('Ed25519');
  const sourceSigner = publicKeyToPeerId(sourceKey.publicKey.raw);
  const targetSigner = publicKeyToPeerId(targetKey.publicKey.raw);
  const head = entryBlock('bundle-source-head');
  const sourceLedgerAddress = `/orbitdb/${head.cid}`;
  const state = {
    ...emptyDerivedState(),
    economyConfig: {
      ...emptyDerivedState().economyConfig,
      epoch: 4,
      governanceSigners: [targetSigner],
    },
  };
  const stateBytes = encodeDerivedState(state);
  const stateCid = cidOfBytes(stateBytes);
  const signerBytes = encodeSignerSet(new Set([sourceSigner]));
  const signerSetCid = cidOfBytes(signerBytes);
  const nextSignerBytes = encodeSignerSet(new Set([targetSigner]));
  const nextSignerSetCid = cidOfBytes(nextSignerBytes);
  const body: LedgerCheckpoint = {
    checkpoint_version: 1,
    timestamp: 1_800_000_000_000,
    round: 0,
    log_head_cids: [head.cid],
    derived_state_cid: stateCid,
    previous_checkpoint_cid: null,
    signer_set_cid: signerSetCid,
    signer_set_size: 1,
    quorum: checkpointQuorum(1),
    proposer: sourceSigner,
    next_signer_set_cid: nextSignerSetCid,
  };
  const checkpointBytes = encodeCheckpointBody(body);
  const checkpointCid = cidOfBytes(checkpointBytes);
  const certificateBytes = encodeCheckpointCertificate({
    checkpoint_cid: checkpointCid,
    signatures: [
      {
        signer: sourceSigner,
        sig: (await sourceKey.sign(ledgerSigningDigest(sourceLedgerAddress, body))) as Signature,
      },
    ],
  });
  const certificateCid = cidOfBytes(certificateBytes);
  const core: Omit<InitialCheckpointProof, 'commitment'> = {
    version: 1,
    sourceLedgerAddress,
    sourceChainId: chainIdFromLedgerAddress(sourceLedgerAddress),
    sourceGenesisSigners: [sourceSigner],
    targetGovernanceSigners: [targetSigner],
    checkpointChainCids: [checkpointCid],
    checkpointCertificateCids: [certificateCid],
    checkpointCid,
    initialStateCid: stateCid,
    derivedStateCid: stateCid,
    signerSetCid,
    sourceCheckpointTimestamp: body.timestamp,
    sourceMinimumCheckpointTimestamp: body.timestamp,
    sourceConfigEpoch: 4,
  };
  const proof = { ...core, commitment: initialCheckpointProofCommitment(core) };
  const blocks = new Map<CID, Uint8Array>([
    [head.cid, head.bytes],
    [stateCid, stateBytes],
    [signerSetCid, signerBytes],
    [nextSignerSetCid, nextSignerBytes],
    [checkpointCid, checkpointBytes],
    [certificateCid, certificateBytes],
  ]);
  const bundle = await createInitialCheckpointProofBundle(proof, {
    get: (cid) => Promise.resolve(blocks.get(cid) ?? null),
  });
  return { proof, bundle, blocks };
}
