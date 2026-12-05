import * as dagCbor from '@ipld/dag-cbor';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { base32 } from 'multiformats/bases/base32';
import { base58btc } from 'multiformats/bases/base58';
import { CID as MultiformatsCID } from 'multiformats/cid';
import {
  chainIdFromLedgerAddress,
  checkpointQuorum,
  cidOfBytes,
  createInitialCheckpointProofBundle,
  emptyDerivedState,
  encodeCheckpointBody,
  encodeCheckpointCertificate,
  encodeDerivedState,
  encodeSignerSet,
  initialCheckpointProofCommitment,
  ledgerSigningDigest,
  publicKeyToPeerId,
  type CID,
  type DerivedState,
  type InitialCheckpointProof,
  type InitialCheckpointProofBundle,
  type LedgerCheckpoint,
  type PeerId,
  type Signature,
} from '../core';

const toBytes = (value: unknown): Uint8Array => {
  const encoded = dagCbor.encode(value);
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
};

/**
 * 一個 Orbit 條目形狀的塊：CID 以 base58btc 表示，可當作 log head 與來源帳本位址。paddingBytes 讓
 * 這一塊多帶一段指定長度的內容。
 */
export const entryBlock = (label: string, paddingBytes = 0): { cid: CID; bytes: Uint8Array } => {
  const bytes = toBytes(
    paddingBytes === 0 ? { label } : { label, padding: new Uint8Array(paddingBytes).fill(0x5a) },
  );
  const cid = MultiformatsCID.parse(cidOfBytes(bytes), base32).toString(base58btc) as CID;
  return { cid, bytes };
};

/** {@link makeInitialCheckpointProofBundleFixture} 的選項。 */
export interface InitialCheckpointProofBundleFixtureOptions {
  /** 新鏈的目標簽署者；省略時為一把隨機金鑰的 PeerId。 */
  readonly targetSigners?: readonly PeerId[];
  /** 改寫切點狀態（治理簽署者與 config epoch 在這之後填入）；省略時各域皆空。 */
  readonly state?: (base: DerivedState) => DerivedState;
  /** 來源帳本位址；省略時為一個由固定標籤算出的位址。 */
  readonly sourceLedgerAddress?: string;
  /**
   * 由來源簽署者（字串升冪）算出來源帳本位址（例如由信任根算出）；給了時優先於
   * sourceLedgerAddress。
   */
  readonly sourceLedgerAddressOf?: (sourceSigners: readonly PeerId[]) => string;
  /** 來源簽署者的人數（1 或 3 以上）；省略時為 1。每一位都簽憑證。 */
  readonly sourceSignerCount?: number;
  /** 來源檢查點另外帶的 log head：每一項是一塊的填充長度（位元組），用來做出較大的 bundle。 */
  readonly extraHeadPaddingBytes?: readonly number[];
}

/** {@link makeInitialCheckpointProofFixture} 的結果。 */
export interface InitialCheckpointProofFixture {
  readonly proof: InitialCheckpointProof;
  readonly blocks: Map<CID, Uint8Array>;
  readonly state: DerivedState;
}

/**
 * 建立單代來源檢查點鏈的鏈重生證明描述與區塊，不做驗證：本體由來源簽署者簽出憑證，成形後的治理
 * 集合為目標簽署者。blocks 恰好是完整驗證會讀到的塊。切點狀態可改成驗不過的內容，用來測全驗失敗。
 *
 * @param options 目標簽署者、切點狀態、來源簽署者人數與來源帳本位址。
 * @returns 描述、區塊與切點狀態。
 */
export async function makeInitialCheckpointProofFixture(
  options: InitialCheckpointProofBundleFixtureOptions = {},
): Promise<InitialCheckpointProofFixture> {
  const sourceKeys = await Promise.all(
    Array.from({ length: options.sourceSignerCount ?? 1 }, () => generateKeyPair('Ed25519')),
  );
  const signed = sourceKeys
    .map((key) => ({ key, signer: publicKeyToPeerId(key.publicKey.raw) }))
    .sort((left, right) => (left.signer < right.signer ? -1 : 1));
  const sourceSigners = signed.map(({ signer }) => signer);
  const sourceSigner = sourceSigners[0]!;
  const targetSigners = [
    ...new Set(
      options.targetSigners ?? [
        publicKeyToPeerId((await generateKeyPair('Ed25519')).publicKey.raw),
      ],
    ),
  ].sort();
  const head = entryBlock('bundle-source-head');
  const sourceLedgerAddress =
    options.sourceLedgerAddressOf?.(sourceSigners) ??
    options.sourceLedgerAddress ??
    `/orbitdb/${head.cid}`;
  // 檢查點本體的 log heads 依 CID bytes 嚴格升冪。
  const cidBytes = (cid: CID): Uint8Array => MultiformatsCID.parse(cid, base58btc).bytes;
  const heads = [
    head,
    ...(options.extraHeadPaddingBytes ?? []).map((size, index) =>
      entryBlock(`bundle-source-extra-head-${index}`, size),
    ),
  ].sort((left, right) => Buffer.compare(cidBytes(left.cid), cidBytes(right.cid)));
  const base = (options.state ?? ((value) => value))(emptyDerivedState());
  const state: DerivedState = {
    ...base,
    economyConfig: {
      ...base.economyConfig,
      epoch: 4,
      governanceSigners: targetSigners,
    },
  };
  const stateBytes = encodeDerivedState(state);
  const stateCid = cidOfBytes(stateBytes);
  const signerBytes = encodeSignerSet(new Set(sourceSigners));
  const signerSetCid = cidOfBytes(signerBytes);
  const nextSignerBytes = encodeSignerSet(new Set(targetSigners));
  const nextSignerSetCid = cidOfBytes(nextSignerBytes);
  const body: LedgerCheckpoint = {
    checkpoint_version: 1,
    timestamp: 1_800_000_000_000,
    round: 0,
    log_head_cids: heads.map(({ cid }) => cid),
    derived_state_cid: stateCid,
    previous_checkpoint_cid: null,
    signer_set_cid: signerSetCid,
    signer_set_size: sourceSigners.length,
    quorum: checkpointQuorum(sourceSigners.length),
    proposer: sourceSigner,
    next_signer_set_cid: nextSignerSetCid,
  };
  const checkpointBytes = encodeCheckpointBody(body);
  const checkpointCid = cidOfBytes(checkpointBytes);
  const certificateBytes = encodeCheckpointCertificate({
    checkpoint_cid: checkpointCid,
    signatures: await Promise.all(
      signed.map(async ({ key, signer }) => ({
        signer,
        sig: (await key.sign(ledgerSigningDigest(sourceLedgerAddress, body))) as Signature,
      })),
    ),
  });
  const certificateCid = cidOfBytes(certificateBytes);
  const core: Omit<InitialCheckpointProof, 'commitment'> = {
    version: 1,
    sourceLedgerAddress,
    sourceChainId: chainIdFromLedgerAddress(sourceLedgerAddress),
    sourceGenesisSigners: sourceSigners,
    targetGovernanceSigners: targetSigners,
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
    ...heads.map(({ cid, bytes }): [CID, Uint8Array] => [cid, bytes]),
    [stateCid, stateBytes],
    [signerSetCid, signerBytes],
    [nextSignerSetCid, nextSignerBytes],
    [checkpointCid, checkpointBytes],
    [certificateCid, certificateBytes],
  ]);
  return { proof, blocks, state };
}

/**
 * 建立單代來源檢查點鏈的鏈重生證明（見 {@link makeInitialCheckpointProofFixture}），並以完整驗證
 * 組成 bundle。
 *
 * @param options 目標簽署者、切點狀態、來源簽署者人數與來源帳本位址。
 * @returns 描述、bundle、區塊與切點狀態。
 */
export async function makeInitialCheckpointProofBundleFixture(
  options: InitialCheckpointProofBundleFixtureOptions = {},
): Promise<{
  proof: InitialCheckpointProof;
  bundle: InitialCheckpointProofBundle;
  blocks: Map<CID, Uint8Array>;
  state: DerivedState;
}> {
  const { proof, blocks, state } = await makeInitialCheckpointProofFixture(options);
  const bundle = await createInitialCheckpointProofBundle(proof, {
    get: (cid) => Promise.resolve(blocks.get(cid) ?? null),
  });
  return { proof, bundle, blocks, state };
}
