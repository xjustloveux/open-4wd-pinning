import { generateKeyPair, privateKeyToProtobuf } from '@libp2p/crypto/keys';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { publicKeyToPeerId, serializeInitialCheckpointProofBundle } from '../core';
import { InitialCheckpointBundleFileError } from '../node';
import { makeInitialCheckpointProofBundleFixture } from './initial-checkpoint-proof-bundle.test-support';
import { createTestScratchDir } from './test-scratch.test-support';
import { parseGenesisConfig } from './ledger-genesis-config';

// 本檔建立過的暫存目錄，afterEach 清除。
const createdRoots: string[] = [];
afterEach(async () => {
  while (createdRoots.length > 0)
    await rm(createdRoots.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

async function validEnv(): Promise<NodeJS.ProcessEnv> {
  const identity = await generateKeyPair('Ed25519');
  const signer = await generateKeyPair('Ed25519');
  return {
    GENESIS_DATA_DIR: 'genesis-data',
    GENESIS_RECEIPT_PATH: 'genesis-receipt.json',
    GENESIS_LISTEN: '/ip4/127.0.0.1/tcp/4001/ws',
    GOVERNANCE_SIGNERS: publicKeyToPeerId(signer.publicKey.raw),
    LEDGER_NETWORK_LABEL: 'open4wd-test',
    LEDGER_CHAIN_GENERATION: '1',
    BOOTSTRAP_PEER_PRIVKEY: Buffer.from(privateKeyToProtobuf(identity)).toString('base64'),
    GENESIS_RELEASE_COMMIT: '0123456789abcdef0123456789abcdef01234567',
    DATA_DIR: 'replica-data',
  };
}

describe('parseGenesisConfig', () => {
  it('接受持久 identity、listen、N=1 signer 與 immutable release commit', async () => {
    const config = await parseGenesisConfig(await validEnv(), []);
    expect(config.listen).toEqual(['/ip4/127.0.0.1/tcp/4001/ws']);
    expect(config.governanceSigners.size).toBe(1);
    expect(config.networkLabel).toBe('open4wd-test');
    expect(config.chainGeneration).toBe(1);
    expect(config.releaseCommit).toBe('0123456789abcdef0123456789abcdef01234567');
  });

  it.each([
    ['GENESIS_DATA_DIR', ''],
    ['GENESIS_RECEIPT_PATH', ''],
    ['GENESIS_LISTEN', ''],
    ['GOVERNANCE_SIGNERS', ''],
    ['LEDGER_NETWORK_LABEL', ''],
    ['LEDGER_NETWORK_LABEL', 'Open4WD'],
    ['LEDGER_CHAIN_GENERATION', ''],
    ['LEDGER_CHAIN_GENERATION', '0'],
    ['LEDGER_CHAIN_GENERATION', '1.5'],
    ['LEDGER_CHAIN_GENERATION', '2abc'],
    ['BOOTSTRAP_PEER_PRIVKEY', ''],
    ['GENESIS_RELEASE_COMMIT', 'master'],
  ])('%s 缺失或無效時 fail closed', async (key, value) => {
    const env = await validEnv();
    env[key] = value;
    await expect(parseGenesisConfig(env, [])).rejects.toThrow();
  });

  it('拒絕 N=2、duplicate／invalid signer 與 genesis/replica 目錄碰撞', async () => {
    const env = await validEnv();
    const second = await generateKeyPair('Ed25519');
    env['GOVERNANCE_SIGNERS'] += `,${publicKeyToPeerId(second.publicKey.raw)}`;
    await expect(parseGenesisConfig(env, [])).rejects.toThrow(/1 or at least 3/);

    const duplicate = await validEnv();
    duplicate['GOVERNANCE_SIGNERS'] += `,${duplicate['GOVERNANCE_SIGNERS']}`;
    await expect(parseGenesisConfig(duplicate, [])).rejects.toThrow(/duplicate/);

    const invalid = await validEnv();
    invalid['GOVERNANCE_SIGNERS'] = 'not-a-peer-id';
    await expect(parseGenesisConfig(invalid, [])).rejects.toThrow(/PeerId/);

    const collision = await validEnv();
    collision['DATA_DIR'] = collision['GENESIS_DATA_DIR'];
    await expect(parseGenesisConfig(collision, [])).rejects.toThrow(/distinct/);
  });

  it('命令列參數的網路標籤與世代優先於環境變數', async () => {
    const env = await validEnv();
    env['LEDGER_NETWORK_LABEL'] = 'open4wd-env';
    // 環境變數的世代單獨使用時會被一般創世拒絕；參數的值蓋過它。
    env['LEDGER_CHAIN_GENERATION'] = '7';
    await expect(parseGenesisConfig(env, [])).rejects.toThrow(/must be 1 for an ordinary genesis/u);
    const config = await parseGenesisConfig(env, [
      '--network-label',
      'open4wd-arg',
      '--chain-generation',
      '1',
    ]);
    expect(config.networkLabel).toBe('open4wd-arg');
    expect(config.chainGeneration).toBe(1);
  });

  it('一般創世的世代必須是 1', async () => {
    const env = await validEnv();
    env['LEDGER_CHAIN_GENERATION'] = '2';
    await expect(parseGenesisConfig(env, [])).rejects.toThrow(/must be 1 for an ordinary genesis/u);
  });

  it('載入且完整離線驗證 rebirth bundle，並要求目標治理 signer 完全一致', async () => {
    const { bundle, proof } = await makeInitialCheckpointProofBundleFixture();
    const root = await mkdtemp(join(tmpdir(), 'o4wd-rebirth-config-'));
    createdRoots.push(root);
    const bundlePath = join(root, 'proof-bundle.json');
    await writeFile(bundlePath, serializeInitialCheckpointProofBundle(bundle));
    const env = await validEnv();
    env['GOVERNANCE_SIGNERS'] = proof.targetGovernanceSigners.join(',');
    env['GENESIS_INITIAL_CHECKPOINT_BUNDLE_PATH'] = bundlePath;
    // 鏈重生的世代與網路標籤由證明決定。
    for (const generation of ['1', '3']) {
      env['LEDGER_CHAIN_GENERATION'] = generation;
      await expect(parseGenesisConfig(env, [])).rejects.toThrow(
        /LEDGER_CHAIN_GENERATION must be 2, the target chain generation of the rebirth proof/u,
      );
    }
    env['LEDGER_CHAIN_GENERATION'] = '2';
    await expect(parseGenesisConfig(env, ['--network-label', 'open4wd-elsewhere'])).rejects.toThrow(
      /LEDGER_NETWORK_LABEL must be open4wd-test, the source network label of the rebirth proof/u,
    );

    const config = await parseGenesisConfig(env, []);
    expect(config.initialCheckpointProof?.commitment).toBe(proof.commitment);
    expect(config.initialCheckpointProofBlocks?.size).toBe(bundle.blocks.length);
    expect(config.chainGeneration).toBe(2);

    const mismatch = await validEnv();
    mismatch['LEDGER_CHAIN_GENERATION'] = '2';
    mismatch['GENESIS_INITIAL_CHECKPOINT_BUNDLE_PATH'] = bundlePath;
    await expect(parseGenesisConfig(mismatch, [])).rejects.toThrow(/governance signer/u);
  });

  it('rebirth bundle 檔的位元組數超過上限時不讀檔，以固定訊息拒絕；讀不到的檔案帶系統代碼', async () => {
    const { bundle, proof } = await makeInitialCheckpointProofBundleFixture();
    const root = createTestScratchDir('o4wd-rebirth-config');
    createdRoots.push(root);
    const bundlePath = join(root, 'proof-bundle.json');
    const text = serializeInitialCheckpointProofBundle(bundle);
    await writeFile(bundlePath, text);
    const env = await validEnv();
    env['GOVERNANCE_SIGNERS'] = proof.targetGovernanceSigners.join(',');
    env['LEDGER_CHAIN_GENERATION'] = '2';
    env['GENESIS_INITIAL_CHECKPOINT_BUNDLE_PATH'] = bundlePath;
    let reads = 0;
    const readTextFile = async (): Promise<string> => {
      reads += 1;
      return text;
    };
    const size = Buffer.byteLength(text, 'utf8');

    const tooLarge = await parseGenesisConfig(env, [], {
      maxFileBytes: size - 1,
      readTextFile,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(tooLarge).toBeInstanceOf(InitialCheckpointBundleFileError);
    expect(tooLarge).toMatchObject({
      reason: 'file-too-large',
      message:
        'initial checkpoint proof bundle file exceeds the maximum string length of this runtime',
    });
    expect(reads).toBe(0);

    const config = await parseGenesisConfig(env, [], { maxFileBytes: size, readTextFile });
    expect(config.initialCheckpointProof?.commitment).toBe(proof.commitment);
    expect(reads).toBe(1);

    env['GENESIS_INITIAL_CHECKPOINT_BUNDLE_PATH'] = join(root, 'absent-bundle.json');
    await expect(parseGenesisConfig(env, [])).rejects.toMatchObject({
      reason: 'file-unreadable',
      systemCode: 'ENOENT',
    });
  });
});
