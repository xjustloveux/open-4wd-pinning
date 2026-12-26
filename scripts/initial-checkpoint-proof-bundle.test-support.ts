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
  ledgerManifestBlocks,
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

/** 產生一把測試簽署者的隨機 Ed25519 金鑰。 */
export const newLedgerFixtureKey = () => generateKeyPair('Ed25519');

/** 測試簽署者的 Ed25519 金鑰。 */
export type LedgerFixtureKey = Awaited<ReturnType<typeof newLedgerFixtureKey>>;

/** {@link makeInitialCheckpointProofBundleFixture} 的選項。 */
export interface InitialCheckpointProofBundleFixtureOptions {
  /**
   * 切點狀態的治理簽署者，也是新鏈的目標簽署者；'source' 表示沿用來源簽署者。省略時為一把隨機金鑰
   * 的 PeerId。
   */
  readonly targetSigners?: readonly PeerId[] | 'source';
  /** 改寫切點狀態（治理簽署者與 config epoch 在這之後填入）；省略時各域皆空。 */
  readonly state?: (base: DerivedState) => DerivedState;
  /** 來源帳本的網路標籤；省略時為 open4wd-test。 */
  readonly sourceNetworkLabel?: string;
  /** 來源帳本的世代；省略時為 1。大於 1 時來源的 commitment 為 sourceRebirthCommitment。 */
  readonly sourceChainGeneration?: number;
  /** 來源帳本的 commitment；只在來源世代大於 1 時使用，省略時為固定值。 */
  readonly sourceRebirthCommitment?: string;
  /** 來源簽署者的人數（1 或 3 以上）；省略時為 1。每一位都簽憑證。 */
  readonly sourceSignerCount?: number;
  /** 來源簽署者的金鑰；給了時取代 sourceSignerCount 產生的隨機金鑰。 */
  readonly sourceKeys?: readonly LedgerFixtureKey[];
  /** 來源檢查點另外帶的 log head：每一項是一塊的填充長度（位元組），用來做出較大的 bundle。 */
  readonly extraHeadPaddingBytes?: readonly number[];
}

/** {@link makeInitialCheckpointProofFixture} 的結果。 */
export interface InitialCheckpointProofFixture {
  readonly proof: InitialCheckpointProof;
  readonly blocks: Map<CID, Uint8Array>;
  readonly state: DerivedState;
  /** 切點檢查點的本體。 */
  readonly body: LedgerCheckpoint;
  /** 來源簽署者的金鑰，依 PeerId 字串升冪。 */
  readonly sourceKeys: readonly SignerFixtureKey[];
}

/** 簽署者的金鑰與它的 PeerId。 */
export interface SignerFixtureKey {
  readonly key: LedgerFixtureKey;
  readonly signer: PeerId;
}

/**
 * 依 PeerId 字串升冪排列的簽署者金鑰。
 *
 * @param keys 金鑰。
 * @returns 金鑰與 PeerId。
 */
export const signerKeysOf = (keys: readonly LedgerFixtureKey[]): SignerFixtureKey[] =>
  keys
    .map((key) => ({ key, signer: publicKeyToPeerId(key.publicKey.raw) }))
    .sort((left, right) => (left.signer < right.signer ? -1 : 1));

/**
 * 建立單代來源檢查點鏈的鏈重生證明描述與區塊，不做驗證：本體由來源簽署者簽出憑證，成形後的治理
 * 集合為目標簽署者，名單沒有變更（carried）。blocks 恰好是完整驗證會讀到的塊。切點狀態可改成驗不過
 * 的內容，用來測全驗失敗。
 *
 * @param options 目標簽署者、切點狀態、來源簽署者與來源帳本的信任根欄位。
 * @returns 描述、區塊與切點狀態。
 */
export async function makeInitialCheckpointProofFixture(
  options: InitialCheckpointProofBundleFixtureOptions = {},
): Promise<InitialCheckpointProofFixture> {
  const signed = signerKeysOf(
    options.sourceKeys ??
      (await Promise.all(
        Array.from({ length: options.sourceSignerCount ?? 1 }, () => newLedgerFixtureKey()),
      )),
  );
  const sourceSigners = signed.map(({ signer }) => signer);
  const sourceSigner = sourceSigners[0]!;
  const targetSigners = [
    ...new Set(
      options.targetSigners === 'source'
        ? sourceSigners
        : (options.targetSigners ?? [
            publicKeyToPeerId((await newLedgerFixtureKey()).publicKey.raw),
          ]),
    ),
  ].sort();
  const head = entryBlock('bundle-source-head');
  const sourceNetworkLabel = options.sourceNetworkLabel ?? 'open4wd-test';
  const sourceChainGeneration = options.sourceChainGeneration ?? 1;
  const sourceRebirthCommitment =
    sourceChainGeneration === 1 ? null : (options.sourceRebirthCommitment ?? 'cd'.repeat(32));
  const sourceLedgerAddress = ledgerManifestBlocks({
    governanceSigners: sourceSigners,
    networkLabel: sourceNetworkLabel,
    chainGeneration: sourceChainGeneration,
    rebirthCommitment: sourceRebirthCommitment,
  }).address;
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
    authority_since: null,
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
    sourceNetworkLabel,
    sourceChainGeneration,
    sourceGenesisSigners: sourceSigners,
    sourceRebirthCommitment,
    hops: [{ checkpointCid, certificateCid }],
    checkpointCid,
    derivedStateCid: stateCid,
    signerSetCid,
    sourceCheckpointTimestamp: body.timestamp,
    sourceMinimumCheckpointTimestamp: body.timestamp,
    sourceConfigEpoch: 4,
    membership: { mode: 'carried' },
    targetChainGeneration: sourceChainGeneration + 1,
    targetGovernanceSigners: targetSigners,
    initialStateCid: stateCid,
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
  return { proof, blocks, state, body, sourceKeys: signed };
}

/**
 * 建立單代來源檢查點鏈的鏈重生證明（見 {@link makeInitialCheckpointProofFixture}），並以完整驗證
 * 組成 bundle。
 *
 * @param options 目標簽署者、切點狀態、來源簽署者與來源帳本的信任根欄位。
 * @returns 描述、bundle、區塊與切點狀態。
 */
export async function makeInitialCheckpointProofBundleFixture(
  options: InitialCheckpointProofBundleFixtureOptions = {},
): Promise<InitialCheckpointProofFixture & { readonly bundle: InitialCheckpointProofBundle }> {
  const fixture = await makeInitialCheckpointProofFixture(options);
  const bundle = await createInitialCheckpointProofBundle(fixture.proof, {
    get: (cid) => Promise.resolve(fixture.blocks.get(cid) ?? null),
  });
  return { ...fixture, bundle };
}
