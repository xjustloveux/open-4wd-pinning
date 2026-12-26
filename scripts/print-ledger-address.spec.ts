import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ledgerManifestBlocks } from '../core';
import { runPrintLedgerAddress } from './print-ledger-address';

interface AddressVector {
  readonly name: string;
  readonly input: {
    readonly governanceSigners: readonly string[];
    readonly networkLabel: string;
    readonly chainGeneration: number;
    readonly rebirthCommitment: string | null;
  };
  readonly expected: {
    readonly accessManifestCid: string;
    readonly databaseManifestHex: string;
    readonly ledgerAddress: string;
  };
}

const vectorsUrl = new URL('./ledger-address.vectors.json', import.meta.url);
const vectorFile = JSON.parse(readFileSync(vectorsUrl, 'utf8')) as {
  readonly family: string;
  readonly vectors: readonly AddressVector[];
};

function run(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = {},
): { code: number; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = runPrintLedgerAddress({
    env,
    argv,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout, stderr };
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

describe('帳本位址對照向量', () => {
  it('向量檔含 16 筆 ledger/ledger-address 向量', () => {
    expect(vectorFile.family).toBe('ledger/ledger-address');
    expect(vectorFile.vectors).toHaveLength(16);
  });

  it('工作區有規格 repo 時，向量內容與規格 repo 的對照向量相同', () => {
    const upstream = new URL(
      '../../open-4wd-specs/conformance/ledger/ledger-address.vectors.json',
      import.meta.url,
    );
    if (!existsSync(upstream)) return;
    expect(vectorFile).toEqual(JSON.parse(readFileSync(upstream, 'utf8')));
  });

  it.each(vectorFile.vectors.map((vector) => [vector.name, vector] as const))(
    '%s：vendored 位址計算得到向量的 manifest 與位址',
    (_name, vector) => {
      const blocks = ledgerManifestBlocks(vector.input);
      expect(blocks.access.hash).toBe(vector.expected.accessManifestCid);
      expect(hex(blocks.database.bytes)).toBe(vector.expected.databaseManifestHex);
      expect(blocks.address).toBe(vector.expected.ledgerAddress);
    },
  );

  it.each(vectorFile.vectors.map((vector) => [vector.name, vector] as const))(
    '%s：指令以參數或環境變數取值，stdout 只印位址一行',
    (_name, vector) => {
      const signers = vector.input.governanceSigners.join(',');
      const generation = String(vector.input.chainGeneration);
      const commitment = vector.input.rebirthCommitment ?? '';
      const fromArgs = run([
        '--governance-signers',
        signers,
        '--network-label',
        vector.input.networkLabel,
        '--chain-generation',
        generation,
        '--rebirth-commitment',
        commitment,
      ]);
      expect(fromArgs).toEqual({
        code: 0,
        stdout: [vector.expected.ledgerAddress],
        stderr: [],
      });
      const fromEnv = run([], {
        GOVERNANCE_SIGNERS: signers,
        LEDGER_NETWORK_LABEL: vector.input.networkLabel,
        LEDGER_CHAIN_GENERATION: generation,
        LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: commitment,
      });
      expect(fromEnv).toEqual({ code: 0, stdout: [vector.expected.ledgerAddress], stderr: [] });
    },
  );
});

describe('runPrintLedgerAddress', () => {
  const env = {
    GOVERNANCE_SIGNERS: 'signer-a,signer-b,signer-c',
    LEDGER_NETWORK_LABEL: 'open4wd-test',
    LEDGER_CHAIN_GENERATION: '1',
  };

  it('參數優先於環境變數；pnpm 轉交參數時留下的 -- 可略過', () => {
    const expected = ledgerManifestBlocks({
      governanceSigners: ['signer-a', 'signer-b', 'signer-c'],
      networkLabel: 'open4wd-other',
      chainGeneration: 2,
      rebirthCommitment: 'a'.repeat(64),
    }).address;
    const argv = ['--', '--network-label', 'open4wd-other', '--chain-generation', '2'];
    expect(
      run([...argv, '--rebirth-commitment', 'a'.repeat(64)], {
        ...env,
        LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: 'b'.repeat(64),
      }),
    ).toEqual({ code: 0, stdout: [expected], stderr: [] });
  });

  it('世代大於 1 而沒有 commitment 時不印位址，stderr 點名缺的設定', () => {
    for (const value of [undefined, '', ' '])
      expect(
        run([], {
          ...env,
          LEDGER_CHAIN_GENERATION: '2',
          LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: value,
        }),
      ).toEqual({
        code: 1,
        stdout: [],
        stderr: ['ledger-address-uncomputable: missing LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT'],
      });
  });

  it.each([
    ['世代 1 帶 commitment', '1', 'a'.repeat(64)],
    ['commitment 少一個字元', '2', 'a'.repeat(63)],
    ['commitment 含大寫字母', '2', 'A'.repeat(64)],
  ])('%s：算不出位址', (_title, generation, commitment) => {
    const result = run([], {
      ...env,
      LEDGER_CHAIN_GENERATION: generation,
      LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: commitment,
    });
    expect(result).toEqual({
      code: 1,
      stdout: [],
      stderr: ['ledger-address-uncomputable: invalid ledger trust root rebirth commitment'],
    });
  });

  it('簽署者名單是空的也照樣算出位址', () => {
    const expected = ledgerManifestBlocks({
      governanceSigners: [],
      networkLabel: 'open4wd-test',
      chainGeneration: 1,
      rebirthCommitment: null,
    }).address;
    const { GOVERNANCE_SIGNERS: _unset, ...withoutSigners } = env;
    void _unset;
    expect(run([], withoutSigners)).toEqual({ code: 0, stdout: [expected], stderr: [] });
    expect(run(['--governance-signers', ' , '], env)).toEqual({
      code: 0,
      stdout: [expected],
      stderr: [],
    });
  });

  it.each([['LEDGER_NETWORK_LABEL'], ['LEDGER_CHAIN_GENERATION']] as const)(
    '缺 %s 時不印位址，stderr 回報算不出位址並以非零結束',
    (key) => {
      const result = run([], { ...env, [key]: '' });
      expect(result.code).not.toBe(0);
      expect(result.stdout).toEqual([]);
      expect(result.stderr.join('\n')).toMatch(
        new RegExp(`^ledger-address-uncomputable: missing ${key}$`, 'u'),
      );
    },
  );

  it.each([
    ['LEDGER_NETWORK_LABEL', 'Not A Label'],
    ['LEDGER_CHAIN_GENERATION', '0'],
    ['LEDGER_CHAIN_GENERATION', '1.5'],
    ['LEDGER_CHAIN_GENERATION', '2abc'],
    ['GOVERNANCE_SIGNERS', 'signer a,signer-b'],
  ] as const)('%s 為 %s 時算不出位址', (key, value) => {
    const result = run([], { ...env, [key]: value });
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr.join('\n')).toMatch(/^ledger-address-uncomputable: /u);
  });

  it.each([
    [['--unknown', 'value']],
    [['--network-label']],
    [['--network-label', 'a', '--network-label', 'b']],
    [['--network-label=open4wd-test']],
    [['stray']],
  ] as const)('不接受的參數 %j 以 argument-invalid 失敗', (argv) => {
    const result = run(argv, env);
    expect(result.code).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(result.stderr.join('\n')).toMatch(/^argument-invalid: /u);
  });
});
