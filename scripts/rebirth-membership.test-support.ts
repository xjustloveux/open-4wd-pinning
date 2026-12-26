/**
 * 名單變更測試共用：切點之後有兩個互斥檢查點的來源鏈，以及由記憶體內的區塊產生帶名單變更的來源
 * 檢查點證明。只供 *.spec.ts 使用。
 */
import * as dagCbor from '@ipld/dag-cbor';
import {
  authoritySinceAfter,
  buildInitialCheckpointProof,
  checkpointQuorum,
  cidOfBytes,
  createRebirthSignatureFile,
  encodeCheckpointBody,
  encodeCheckpointCertificate,
  ledgerSigningDigest,
  planInitialCheckpointProofMembership,
  type BuiltInitialCheckpointProof,
  type CID,
  type LedgerCheckpoint,
  type RebirthMembershipDecision,
  type RebirthSignatureFile,
  type Signature,
} from '../core';
import {
  makeInitialCheckpointProofFixture,
  newLedgerFixtureKey,
  signerKeysOf,
  type InitialCheckpointProofFixture,
  type SignerFixtureKey,
} from './initial-checkpoint-proof-bundle.test-support';

/** 切點之後的一個檢查點。 */
export interface ConflictingCheckpoint {
  readonly body: LedgerCheckpoint;
  readonly cid: CID;
}

/** 一條 7 位簽署者的來源鏈：切點之後有兩個互斥的檢查點，各有 5 位簽署者的憑證。 */
export interface ConflictedChain {
  readonly fixture: InitialCheckpointProofFixture;
  /** 來源簽署者；第一側的憑證由前 5 位簽署，第二側由後 5 位簽署，第 3 到 5 位兩側都有。 */
  readonly keys: readonly SignerFixtureKey[];
  /** 增員的金鑰。 */
  readonly added: SignerFixtureKey;
  readonly sides: readonly ConflictingCheckpoint[];
  /** 兩側的本體，鍵為本體 CID。 */
  readonly bodies: ReadonlyMap<CID, Uint8Array>;
  /** 兩側的憑證，鍵為本體 CID。 */
  readonly certificates: ReadonlyMap<CID, Uint8Array>;
}

/**
 * 造切點之後有兩個互斥檢查點的來源鏈。
 *
 * @returns 來源鏈、金鑰與兩側的區塊。
 */
export async function makeConflictedChain(): Promise<ConflictedChain> {
  const sourceKeys = await Promise.all(Array.from({ length: 7 }, () => newLedgerFixtureKey()));
  const fixture = await makeInitialCheckpointProofFixture({ sourceKeys, targetSigners: 'source' });
  const keys = fixture.sourceKeys;
  const cut = { cid: fixture.proof.checkpointCid, checkpoint: fixture.body };
  const bodies = new Map<CID, Uint8Array>();
  const certificates = new Map<CID, Uint8Array>();
  const sides: ConflictingCheckpoint[] = [];
  for (const [index, certified] of [keys.slice(0, 5), keys.slice(2)].entries()) {
    const body: LedgerCheckpoint = {
      ...fixture.body,
      timestamp: fixture.body.timestamp + 60 * 60_000,
      derived_state_cid: cidOfBytes(dagCbor.encode({ conflicting: index })),
      previous_checkpoint_cid: cut.cid,
      signer_set_size: keys.length,
      quorum: checkpointQuorum(keys.length),
      authority_since: authoritySinceAfter(cut),
    };
    const bytes = encodeCheckpointBody(body);
    const cid = cidOfBytes(bytes);
    const digest = ledgerSigningDigest(fixture.proof.sourceLedgerAddress, body);
    bodies.set(cid, bytes);
    certificates.set(
      cid,
      encodeCheckpointCertificate({
        checkpoint_cid: cid,
        signatures: await Promise.all(
          certified.map(async ({ key, signer }) => ({
            signer,
            sig: (await key.sign(digest)) as Signature,
          })),
        ),
      }),
    );
    sides.push({ body, cid });
  }
  const added = signerKeysOf([await newLedgerFixtureKey()])[0]!;
  return { fixture, keys, added, sides, bodies, certificates };
}

/** 由記憶體內的區塊產生證明的來源。 */
export interface MemoryProofSource {
  readonly fixture: InitialCheckpointProofFixture;
  readonly bodies?: ReadonlyMap<CID, Uint8Array>;
  readonly certificates?: ReadonlyMap<CID, Uint8Array>;
}

function builderInputOf({ fixture, bodies, certificates }: MemoryProofSource) {
  const { proof, blocks } = fixture;
  const hop = proof.hops[0]!;
  const read = async (cid: CID): Promise<Uint8Array | null> => blocks.get(cid) ?? null;
  return {
    sourceLedgerAddress: proof.sourceLedgerAddress,
    sourceGenesisSigners: proof.sourceGenesisSigners,
    sourceNetworkLabel: proof.sourceNetworkLabel,
    sourceChainGeneration: proof.sourceChainGeneration,
    sourceRebirthCommitment: proof.sourceRebirthCommitment,
    checkpointCid: proof.checkpointCid,
    sourceMinimumCheckpointTimestamp: proof.sourceMinimumCheckpointTimestamp,
    source: {
      readCheckpointBody: async (cid: CID) => bodies?.get(cid) ?? (await read(cid)),
      readCheckpointCertificate: async (cid: CID) =>
        certificates?.get(cid) ?? (cid === hop.checkpointCid ? read(hop.certificateCid) : null),
      readContentBlock: read,
      readEntryBlock: read,
    },
  };
}

/** 每把金鑰對 digest 簽一份簽章檔。 */
async function rebirthSignatureFilesOf(
  kind: RebirthSignatureFile['kind'],
  keys: readonly SignerFixtureKey[],
  digest: Uint8Array,
): Promise<RebirthSignatureFile[]> {
  return Promise.all(
    keys.map(async ({ key, signer }) =>
      createRebirthSignatureFile(kind, digest, signer, (await key.sign(digest)) as Signature),
    ),
  );
}

/**
 * 產生 rule-based 的證明：排除在兩側都簽署的成員並加入增員，背書與接受都收齊。
 *
 * @param chain 帶衝突的來源鏈。
 * @returns 描述與 bundle。
 */
export async function buildRuleBasedProof(
  chain: ConflictedChain,
): Promise<BuiltInitialCheckpointProof> {
  const input = builderInputOf(chain);
  const decision: Extract<RebirthMembershipDecision, { mode: 'rule-based' }> = {
    mode: 'rule-based',
    conflicts: [{ checkpointCids: chain.sides.map(({ cid }) => cid) }],
    votes: [],
    withdrawals: [],
    additions: [chain.added.signer],
    endorsements: [],
    acceptances: [],
  };
  const plan = await planInitialCheckpointProofMembership({ ...input, membership: decision });
  const digest = Buffer.from(plan.membershipRequest!.digest, 'hex');
  const remaining = chain.keys.filter(({ signer }) => plan.remaining.includes(signer));
  return buildInitialCheckpointProof({
    ...input,
    membership: {
      ...decision,
      endorsements: await rebirthSignatureFilesOf('endorsement', remaining, digest),
      acceptances: await rebirthSignatureFilesOf('acceptance', [chain.added], digest),
    },
  });
}

/**
 * 產生 release-decided 的證明。
 *
 * @param source 來源鏈。
 * @param targetGovernanceSigners 目標名單。
 * @returns 描述與 bundle。
 */
export function buildReleaseDecidedProof(
  source: MemoryProofSource,
  targetGovernanceSigners: Extract<
    RebirthMembershipDecision,
    { mode: 'release-decided' }
  >['targetGovernanceSigners'],
): Promise<BuiltInitialCheckpointProof> {
  return buildInitialCheckpointProof({
    ...builderInputOf(source),
    membership: {
      mode: 'release-decided',
      conflicts: [],
      votes: [],
      withdrawals: [],
      targetGovernanceSigners,
    },
  });
}
