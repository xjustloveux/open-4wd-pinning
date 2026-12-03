import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, toApiConfig } from './load';

// 每個 yaml fixture 落在獨立暫存目錄，測後清掉——不污染工作區、不同案例之間互不干擾。
const scratchDirs: string[] = [];
afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

// yaml 案例共用的必填信任根；個別案例在 contents 內以同名鍵覆寫時由該案例自行組檔。
const YAML_TRUST_ROOT = [
  'genesis_timestamp: 1785168000000',
  'ledger_network_label: open4wd-test',
  'ledger_chain_generation: 1',
].join('\n');
const YAML_SIGNERS = 'governance_signers: ["12D3KooWyamlDefaultGov"]';

function writeYaml(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'o4wd-pinning-config-'));
  scratchDirs.push(dir);
  const path = join(dir, 'config.yaml');
  const signers = contents.includes('governance_signers:') ? '' : `${YAML_SIGNERS}\n`;
  writeFileSync(path, `${YAML_TRUST_ROOT}\n${signers}${contents}`, 'utf8');
  return path;
}

// 帳本位址、genesis time 與信任根三項都是必填；其餘案例由這個最小 env 起手。
const minimalEnv: NodeJS.ProcessEnv = {
  LEDGER_DB_ADDRESS: '/orbitdb/zPlaceholder',
  GENESIS_TIMESTAMP: '1785168000000',
  GOVERNANCE_SIGNERS: '12D3KooWminimalGov',
  LEDGER_NETWORK_LABEL: 'open4wd-test',
  LEDGER_CHAIN_GENERATION: '1',
};

describe('loadConfig：預設值全形', () => {
  it('只給必填 ledger trust roots 時，其餘全部取預設值', () => {
    const config = loadConfig(minimalEnv);

    expect(config.port).toBe(8000);
    expect(config.dataDir).toBe('./data');
    expect(config.ledgerDbAddress).toBe('/orbitdb/zPlaceholder');
    expect(config.genesisTimestamp).toBe(1785168000000);
    expect(config.listenWs).toEqual(['/ip4/0.0.0.0/tcp/4001/ws']);
    expect(config.bootstrap).toEqual([]);
    expect(config.relayEnabled).toBe(true);
    expect(config.governanceSigners).toEqual(['12D3KooWminimalGov']);
    expect(config.ledgerNetworkLabel).toBe('open4wd-test');
    expect(config.ledgerChainGeneration).toBe(1);
    expect(config.clusterApiUrl).toBe('http://127.0.0.1:9094');
    expect(config.kuboApiUrl).toBe('http://127.0.0.1:5001');
    expect(config.auth.authorizedSigners).toEqual([]);
    expect(config.auth.reputationThreshold).toBeUndefined();
    expect(config.quotas).toEqual({
      perSignerMaxPins: 10000,
      perSignerMaxSizeGb: 50,
      globalMaxSizeTb: 0.0625,
    });
    expect(config.rateLimit).toEqual({ capacity: 20, refillPerSec: 1 });
    expect(config.signerRateLimit).toEqual({ capacity: 20, refillPerSec: 1 });
    expect(config.provider).toEqual({
      ugcReadEnabled: true,
      ugcWriteEnabled: true,
      transparencyEnabled: true,
      designatedAgentRegistration: 'not-declared',
      policies: {},
    });
    expect(config.dmca.enable).toBe(false);
    expect(config.dmca.adminDocsEnabled).toBe(false);
    expect(config.dmca.adminToken).toBeUndefined();
    expect(config.dmca.adminOperatorId).toBe('self-hosted-admin');
    expect(config.dmca.trustCloudflareAccessIdentity).toBe(false);
    expect(config.dmca.smtpUrl).toBeUndefined();
    expect(config.dmca.agentEmail).toBeUndefined();
    expect(config.metrics).toEqual({ enabled: false, host: '127.0.0.1', port: 9464 });
  });
});

describe('loadConfig：env 覆蓋 yaml', () => {
  it('env 有值處以 env 為準；env 缺處退回 yaml；兩者皆缺退預設', () => {
    const yamlPath = writeYaml(
      [
        'port: 9001',
        'data_dir: /var/lib/pinning',
        'ledger_db_address: /orbitdb/zFromYaml',
        'relay_enabled: false',
        'cluster_api_url: http://cluster.yaml:9094',
        'auth:',
        '  authorized_signers: ["12D3KooWyaml"]',
        '  reputation_threshold: 700',
        'quotas:',
        '  per_signer_max_pins: 123',
        '  global_max_size_tb: 9',
        'rate_limit:',
        '  capacity: 50',
        'signer_rate_limit:',
        '  capacity: 7',
      ].join('\n'),
    );

    const config = loadConfig(
      {
        PORT: '9100',
        LEDGER_DB_ADDRESS: '/orbitdb/zFromEnv',
        AUTHORIZED_SIGNERS: '12D3KooWenvA, 12D3KooWenvB',
        QUOTA_PER_SIGNER_MAX_PINS: '456',
        SIGNER_RATE_LIMIT_REFILL_PER_SEC: '3',
      },
      yamlPath,
    );

    // env 覆蓋 yaml
    expect(config.port).toBe(9100);
    expect(config.ledgerDbAddress).toBe('/orbitdb/zFromEnv');
    expect(config.auth.authorizedSigners).toEqual(['12D3KooWenvA', '12D3KooWenvB']);
    expect(config.quotas.perSignerMaxPins).toBe(456);

    // env 缺、yaml 有 → 取 yaml
    expect(config.dataDir).toBe('/var/lib/pinning');
    expect(config.relayEnabled).toBe(false);
    expect(config.clusterApiUrl).toBe('http://cluster.yaml:9094');
    expect(config.auth.reputationThreshold).toBe(700);
    expect(config.quotas.globalMaxSizeTb).toBe(9);
    expect(config.rateLimit.capacity).toBe(50);
    expect(config.signerRateLimit).toEqual({ capacity: 7, refillPerSec: 3 });

    // env 與 yaml 皆缺 → 預設
    expect(config.kuboApiUrl).toBe('http://127.0.0.1:5001');
    expect(config.quotas.perSignerMaxSizeGb).toBe(50);
    expect(config.rateLimit.refillPerSec).toBe(1);
    expect(config.listenWs).toEqual(['/ip4/0.0.0.0/tcp/4001/ws']);
  });

  it('global quota 接受正數小數 TiB，讓小型部署保留 Kubo 與 volume headroom', () => {
    expect(
      loadConfig({ ...minimalEnv, QUOTA_GLOBAL_MAX_SIZE_TB: '0.0625' }).quotas.globalMaxSizeTb,
    ).toBe(0.0625);
  });

  it('yamlPath 指向不存在的檔案時靜默忽略、退回 env＋預設（main 可無條件帶預設路徑）', () => {
    const config = loadConfig(minimalEnv, join(tmpdir(), 'o4wd-does-not-exist-xyz', 'config.yaml'));
    expect(config.port).toBe(8000);
    expect(config.dataDir).toBe('./data');
  });
});

describe('loadConfig：治理 trust root（governance_signers）', () => {
  it('env GOVERNANCE_SIGNERS 逗號分隔、trim 後採用', () => {
    const config = loadConfig({
      ...minimalEnv,
      GOVERNANCE_SIGNERS: '12D3KooWgovA , 12D3KooWgovB ,12D3KooWgovC',
    });
    expect(config.governanceSigners).toEqual(['12D3KooWgovA', '12D3KooWgovB', '12D3KooWgovC']);
  });

  it('env 缺席時退回 yaml governance_signers；env 有值則覆蓋 yaml', () => {
    const yamlPath = writeYaml(
      ['ledger_db_address: /orbitdb/zY', 'governance_signers: ["12D3KooWyamlGov"]'].join('\n'),
    );
    expect(loadConfig({}, yamlPath).governanceSigners).toEqual(['12D3KooWyamlGov']);
    expect(
      loadConfig({ GOVERNANCE_SIGNERS: '12D3KooWenvGov' }, yamlPath).governanceSigners,
    ).toEqual(['12D3KooWenvGov']);
  });

  it('env 全為空白項時退回 yaml（不誤採空字串 signer）', () => {
    const yamlPath = writeYaml(
      ['ledger_db_address: /orbitdb/zY', 'governance_signers: ["12D3KooWyamlGov"]'].join('\n'),
    );
    expect(loadConfig({ GOVERNANCE_SIGNERS: ' , ,  ' }, yamlPath).governanceSigners).toEqual([
      '12D3KooWyamlGov',
    ]);
  });

  it('env 與 yaml 皆無簽署者時拒絕啟動設定', () => {
    const { GOVERNANCE_SIGNERS: _omitted, ...withoutSigners } = minimalEnv;
    void _omitted;
    expect(() => loadConfig(withoutSigners)).toThrow(/GOVERNANCE_SIGNERS/);
    expect(() => loadConfig({ ...minimalEnv, GOVERNANCE_SIGNERS: ' , ' })).toThrow(
      /GOVERNANCE_SIGNERS/,
    );
    const yamlPath = writeYaml(
      ['ledger_db_address: /orbitdb/zY', 'governance_signers: []'].join('\n'),
    );
    expect(() => loadConfig({}, yamlPath)).toThrow(/GOVERNANCE_SIGNERS/);
  });
});

describe('loadConfig：帳本信任根的網路標籤與世代', () => {
  const without = (key: string): NodeJS.ProcessEnv =>
    Object.fromEntries(Object.entries(minimalEnv).filter(([name]) => name !== key));

  it('env 值優先於 yaml 對應鍵', () => {
    const yamlPath = writeYaml('ledger_db_address: /orbitdb/zY');
    const fromYaml = loadConfig({}, yamlPath);
    expect(fromYaml.ledgerNetworkLabel).toBe('open4wd-test');
    expect(fromYaml.ledgerChainGeneration).toBe(1);
    const fromEnv = loadConfig(
      { LEDGER_NETWORK_LABEL: 'open4wd-env', LEDGER_CHAIN_GENERATION: '3' },
      yamlPath,
    );
    expect(fromEnv.ledgerNetworkLabel).toBe('open4wd-env');
    expect(fromEnv.ledgerChainGeneration).toBe(3);
  });

  it('缺網路標籤或世代時拒絕啟動設定', () => {
    expect(() => loadConfig(without('LEDGER_NETWORK_LABEL'))).toThrow(/LEDGER_NETWORK_LABEL/);
    expect(() => loadConfig(without('LEDGER_CHAIN_GENERATION'))).toThrow(/LEDGER_CHAIN_GENERATION/);
  });

  it.each(['Open4WD', '-leading-hyphen', 'has space', 'a'.repeat(33), 'under_score'])(
    '拒絕不合格式的網路標籤 %s',
    (value) => {
      expect(() => loadConfig({ ...minimalEnv, LEDGER_NETWORK_LABEL: value })).toThrow(
        /LEDGER_NETWORK_LABEL/,
      );
    },
  );

  it.each(['0', '-1', '1.5', '2abc', '9007199254740992'])(
    '拒絕不是正安全整數的世代 %s，且不退回 yaml',
    (value) => {
      const yamlPath = writeYaml('ledger_db_address: /orbitdb/zY');
      expect(() => loadConfig({ LEDGER_CHAIN_GENERATION: value }, yamlPath)).toThrow(
        /LEDGER_CHAIN_GENERATION/,
      );
    },
  );

  it('yaml 的世代必須是整數數值', () => {
    const dir = mkdtempSync(join(tmpdir(), 'o4wd-pinning-config-'));
    scratchDirs.push(dir);
    const path = join(dir, 'config.yaml');
    writeFileSync(
      path,
      [
        'genesis_timestamp: 1785168000000',
        'ledger_db_address: /orbitdb/zY',
        YAML_SIGNERS,
        'ledger_network_label: open4wd-test',
        'ledger_chain_generation: 1.5',
      ].join('\n'),
      'utf8',
    );
    expect(() => loadConfig({}, path)).toThrow(/LEDGER_CHAIN_GENERATION/);
  });
});

describe('loadConfig：DMCA_ENABLE 嚴格比對 "true"', () => {
  it('env DMCA_ENABLE 恰為字串 "true" 才啟用', () => {
    expect(
      loadConfig({ ...minimalEnv, DMCA_ENABLE: 'true', DMCA_ADMIN_TOKEN: 'secret-token' }).dmca
        .enable,
    ).toBe(true);
    expect(loadConfig({ ...minimalEnv, DMCA_ENABLE: '1' }).dmca.enable).toBe(false);
    expect(loadConfig({ ...minimalEnv, DMCA_ENABLE: 'TRUE' }).dmca.enable).toBe(false);
    expect(loadConfig({ ...minimalEnv, DMCA_ENABLE: 'yes' }).dmca.enable).toBe(false);
    expect(loadConfig({ ...minimalEnv, DMCA_ENABLE: '' }).dmca.enable).toBe(false);
  });

  it('DMCA 附屬欄位（token／smtp／agent）以 env 帶入', () => {
    const config = loadConfig({
      ...minimalEnv,
      DMCA_ENABLE: 'true',
      DMCA_ADMIN_TOKEN: 'secret-token',
      DMCA_ADMIN_DOCS_ENABLE: 'true',
      SMTP_URL: 'smtp://user:pass@mail.example.org:587',
      DMCA_AGENT_EMAIL: 'dmca@example.org',
    });
    expect(config.dmca).toEqual({
      enable: true,
      adminDocsEnabled: true,
      adminToken: 'secret-token',
      adminOperatorId: 'self-hosted-admin',
      trustCloudflareAccessIdentity: false,
      smtpUrl: 'smtp://user:pass@mail.example.org:587',
      agentEmail: 'dmca@example.org',
      deliveryRetryBaseMs: 60_000,
      deliveryRetryMaxMs: 86_400_000,
      businessDayHolidays: [],
    });
  });

  it('DMCA delivery retry 可由 env 設定，無效值退回安全預設', () => {
    expect(
      loadConfig({
        ...minimalEnv,
        DMCA_DELIVERY_RETRY_BASE_MS: '2500',
        DMCA_DELIVERY_RETRY_MAX_MS: '9000',
      }).dmca,
    ).toMatchObject({ deliveryRetryBaseMs: 2500, deliveryRetryMaxMs: 9000 });
    expect(
      loadConfig({
        ...minimalEnv,
        DMCA_DELIVERY_RETRY_BASE_MS: '0',
        DMCA_DELIVERY_RETRY_MAX_MS: 'invalid',
      }).dmca,
    ).toMatchObject({ deliveryRetryBaseMs: 60_000, deliveryRetryMaxMs: 86_400_000 });
  });

  it('DMCA 工作日可明示排除假日', () => {
    expect(
      loadConfig({
        ...minimalEnv,
        DMCA_BUSINESS_DAY_HOLIDAYS: '2026-12-25, 2027-01-01',
      }).dmca.businessDayHolidays,
    ).toEqual(['2026-12-25', '2027-01-01']);
  });

  it('env DMCA_ENABLE 缺席時退回 yaml 的布林值', () => {
    const yamlPath = writeYaml(
      [
        'ledger_db_address: /orbitdb/zY',
        'dmca:',
        '  enable: true',
        '  admin_token: secret-token',
      ].join('\n'),
    );
    expect(loadConfig({}, yamlPath).dmca.enable).toBe(true);
    // env 明確 "false" 覆蓋 yaml 的 true
    expect(loadConfig({ DMCA_ENABLE: 'false' }, yamlPath).dmca.enable).toBe(false);
  });

  it('DMCA 啟用但未設定 DMCA_ADMIN_TOKEN 時拒絕啟動', () => {
    expect(() => loadConfig({ ...minimalEnv, DMCA_ENABLE: 'true' })).toThrow(/DMCA_ADMIN_TOKEN/);
  });

  it('DMCA_ADMIN_DOCS_ENABLE 僅接受嚴格字串 true，預設保持關閉', () => {
    expect(
      loadConfig({ ...minimalEnv, DMCA_ADMIN_DOCS_ENABLE: 'true' }).dmca.adminDocsEnabled,
    ).toBe(true);
    expect(
      loadConfig({ ...minimalEnv, DMCA_ADMIN_DOCS_ENABLE: 'TRUE' }).dmca.adminDocsEnabled,
    ).toBe(false);
  });
});

describe('loadConfig：provider capability 與 DMCA 正交', () => {
  it('UGC read/write 可獨立停用，不受 DMCA_ENABLE 影響', () => {
    const config = loadConfig({
      ...minimalEnv,
      PROVIDER_UGC_READ_ENABLE: 'false',
      PROVIDER_UGC_WRITE_ENABLE: 'true',
      PROVIDER_TRANSPARENCY_ENABLE: 'false',
      DMCA_DESIGNATED_AGENT_REGISTRATION: 'registered',
    });

    expect(config.provider).toEqual({
      ugcReadEnabled: false,
      ugcWriteEnabled: true,
      transparencyEnabled: false,
      designatedAgentRegistration: 'registered',
      policies: {},
    });
    expect(config.dmca.enable).toBe(false);
  });

  it('拒絕未知的指定代理人登記聲明', () => {
    expect(() =>
      loadConfig({ ...minimalEnv, DMCA_DESIGNATED_AGENT_REGISTRATION: 'probably' }),
    ).toThrow(/DMCA_DESIGNATED_AGENT_REGISTRATION/);
  });

  it('從 env 與 yaml 載入可選的公開政策 URL，且 env 優先', () => {
    const yamlPath = writeYaml(
      [
        'ledger_db_address: /orbitdb/zFromYaml',
        'provider:',
        '  policies:',
        '    ugc: https://pin.example/yaml/ugc',
        '    legal: https://pin.example/yaml/legal',
        '    privacy: https://pin.example/yaml/privacy',
        '    retention: https://pin.example/yaml/retention',
      ].join('\n'),
    );

    expect(
      loadConfig({ PROVIDER_POLICY_LEGAL_URL: 'https://pin.example/env/legal' }, yamlPath).provider
        .policies,
    ).toEqual({
      ugc: 'https://pin.example/yaml/ugc',
      legal: 'https://pin.example/env/legal',
      privacy: 'https://pin.example/yaml/privacy',
      retention: 'https://pin.example/yaml/retention',
    });
  });

  it.each([
    'http://pin.example/legal',
    'https://user:pass@pin.example/legal',
    'https://pin.example/legal?token=secret',
    'https://pin.example/legal#section',
  ])('拒絕不安全的 provider policy URL：%s', (legal) => {
    expect(() => loadConfig({ ...minimalEnv, PROVIDER_POLICY_LEGAL_URL: legal })).toThrow(
      /PROVIDER_POLICY_LEGAL_URL/,
    );
  });

  it('拒絕 provider policies 的未知鍵', () => {
    const yamlPath = writeYaml(
      [
        'ledger_db_address: /orbitdb/zFromYaml',
        'provider:',
        '  policies:',
        '    terms: https://pin.example/terms',
      ].join('\n'),
    );
    expect(() => loadConfig({}, yamlPath)).toThrow(/provider\.policies/);
  });
});

describe('loadConfig：private metrics 預設關閉', () => {
  it('只有 METRICS_ENABLE=true 才開啟，listener host/port 可由部署覆寫', () => {
    const config = loadConfig({
      ...minimalEnv,
      METRICS_ENABLE: 'true',
      METRICS_HOST: '0.0.0.0',
      METRICS_PORT: '9555',
    });
    expect(config.metrics).toEqual({ enabled: true, host: '0.0.0.0', port: 9555 });
    expect(loadConfig({ ...minimalEnv, METRICS_ENABLE: 'TRUE' }).metrics.enabled).toBe(false);
  });
});

describe('loadConfig：quota 非法值退預設（形制比照 signaling readInt）', () => {
  it('非數值／零／負值一律退回預設', () => {
    const config = loadConfig({
      ...minimalEnv,
      QUOTA_PER_SIGNER_MAX_PINS: 'abc',
      QUOTA_PER_SIGNER_MAX_SIZE_GB: '0',
      QUOTA_GLOBAL_MAX_SIZE_TB: '-5',
    });
    expect(config.quotas).toEqual({
      perSignerMaxPins: 10000,
      perSignerMaxSizeGb: 50,
      globalMaxSizeTb: 0.0625,
    });
  });

  it('合法數值正常採用', () => {
    const config = loadConfig({
      ...minimalEnv,
      QUOTA_PER_SIGNER_MAX_PINS: '25',
      RATE_LIMIT_CAPACITY: '7',
      RATE_LIMIT_REFILL_PER_SEC: '3',
      PORT: 'not-a-number',
    });
    expect(config.quotas.perSignerMaxPins).toBe(25);
    expect(config.rateLimit).toEqual({ capacity: 7, refillPerSec: 3 });
    // PORT 非法 → 退預設
    expect(config.port).toBe(8000);
  });
});

describe('loadConfig：LEDGER_DB_ADDRESS 缺＝硬錯', () => {
  it('env 與 yaml 皆無 ledger address 時拋錯（帳本 peer 無位址不可啟動）', () => {
    expect(() => loadConfig({})).toThrow(/LEDGER_DB_ADDRESS/);
  });

  it('空字串／純空白同樣視為缺席而拋錯', () => {
    expect(() => loadConfig({ LEDGER_DB_ADDRESS: '' })).toThrow(/LEDGER_DB_ADDRESS/);
    expect(() => loadConfig({ LEDGER_DB_ADDRESS: '   ' })).toThrow(/LEDGER_DB_ADDRESS/);
  });

  it('僅 yaml 提供 ledger address 亦可（env 缺席不算硬錯）', () => {
    const yamlPath = writeYaml('ledger_db_address: /orbitdb/zOnlyYaml');
    expect(loadConfig({}, yamlPath).ledgerDbAddress).toBe('/orbitdb/zOnlyYaml');
  });
});

describe('loadConfig：GENESIS_TIMESTAMP 是 ledger trust root', () => {
  it('env 與 yaml 皆無時拒絕啟動設定', () => {
    expect(() => loadConfig({ LEDGER_DB_ADDRESS: '/orbitdb/zMissingTime' })).toThrow(
      /GENESIS_TIMESTAMP/,
    );
  });

  it('缺值的訊息指明取自一般創世 public receipt 的 genesisTimestamp', () => {
    expect(() => loadConfig({ LEDGER_DB_ADDRESS: '/orbitdb/zMissingTime' })).toThrow(
      '必須與一般創世 public receipt 的 genesisTimestamp 完全一致',
    );
  });

  it.each(['0', '-1', '1.5', '123abc', '9007199254740992'])(
    '拒絕不合法或不安全的 env 值 %s，且不退回 yaml',
    (value) => {
      const yamlPath = writeYaml('ledger_db_address: /orbitdb/zYamlTime');
      expect(() => loadConfig({ GENESIS_TIMESTAMP: value }, yamlPath)).toThrow(/GENESIS_TIMESTAMP/);
    },
  );

  it('env 缺席時採用 public receipt 對應的 yaml 值', () => {
    const yamlPath = writeYaml('ledger_db_address: /orbitdb/zYamlTime');
    expect(loadConfig({}, yamlPath).genesisTimestamp).toBe(1785168000000);
  });
});

describe('loadConfig：CORS_ALLOWED_ORIGINS 明示 allowlist', () => {
  it('預設為空清單，跨來源能力 fail-closed', () => {
    const config = loadConfig(minimalEnv);
    expect(config.corsAllowedOrigins).toEqual([]);
  });

  it('env 逗號清單覆蓋 yaml，並正規化 scheme、host、預設 port 與重複項', () => {
    const yamlPath = writeYaml(
      ['ledger_db_address: /orbitdb/zY', 'cors_allowed_origins: ["https://yaml.example"]'].join(
        '\n',
      ),
    );
    const config = loadConfig(
      {
        CORS_ALLOWED_ORIGINS:
          'HTTPS://PLAY.OPEN4WD.ORG:443, https://play.open4wd.org, http://localhost:4200',
      },
      yamlPath,
    );
    expect(config.corsAllowedOrigins).toEqual([
      'https://play.open4wd.org',
      'http://localhost:4200',
    ]);
  });

  it('明示空 env 不退回 yaml，而是關閉 CORS', () => {
    const yamlPath = writeYaml(
      ['ledger_db_address: /orbitdb/zY', 'cors_allowed_origins: ["https://yaml.example"]'].join(
        '\n',
      ),
    );
    const config = loadConfig({ CORS_ALLOWED_ORIGINS: ' , ' }, yamlPath);
    expect(config.corsAllowedOrigins).toEqual([]);
  });

  it.each([
    '*',
    'https://user:secret@example.org',
    'https://example.org/path',
    'https://example.org/?query=1',
    'https://example.org/#fragment',
    'ftp://example.org',
  ])('拒絕不安全或非 origin 值：%s', (value) => {
    expect(() => loadConfig({ ...minimalEnv, CORS_ALLOWED_ORIGINS: value })).toThrow(
      /CORS_ALLOWED_ORIGINS/,
    );
  });

  it('錯誤訊息不回顯 credentials 等 origin 以外的敏感內容', () => {
    expect(() =>
      loadConfig({
        ...minimalEnv,
        CORS_ALLOWED_ORIGINS: 'https://private-user:secret-pass@example.org',
      }),
    ).toThrowError(
      expect.objectContaining({
        message: expect.not.stringContaining('secret-pass'),
      }),
    );
  });

  it('toApiConfig 將正規化 allowlist 實際傳入 API 組裝設定', () => {
    const config = loadConfig({
      ...minimalEnv,
      CORS_ALLOWED_ORIGINS: 'https://play.open4wd.org',
    });
    expect(toApiConfig(config).corsAllowedOrigins).toEqual(['https://play.open4wd.org']);
  });
});

describe('loadConfig：設定不合法時丟出 ConfigError', () => {
  it.each([
    ['LEDGER_DB_ADDRESS', {}],
    ['GENESIS_TIMESTAMP', { GENESIS_TIMESTAMP: 'yesterday' }],
    ['GOVERNANCE_SIGNERS', { GOVERNANCE_SIGNERS: ' ' }],
    ['LEDGER_NETWORK_LABEL', { LEDGER_NETWORK_LABEL: 'Not A Label' }],
    ['LEDGER_CHAIN_GENERATION', { LEDGER_CHAIN_GENERATION: '0' }],
    ['CORS_ALLOWED_ORIGINS', { CORS_ALLOWED_ORIGINS: '*' }],
    ['CORS_ALLOWED_ORIGINS', { CORS_ALLOWED_ORIGINS: 'not a url' }],
    ['CORS_ALLOWED_ORIGINS', { CORS_ALLOWED_ORIGINS: 'https://pin.example/path' }],
    ['PROVIDER_POLICY_LEGAL_URL', { PROVIDER_POLICY_LEGAL_URL: 'not a url' }],
    ['DMCA_ADMIN_TOKEN', { DMCA_ENABLE: 'true' }],
    ['DMCA_DESIGNATED_AGENT_REGISTRATION', { DMCA_DESIGNATED_AGENT_REGISTRATION: 'maybe' }],
    ['PROVIDER_POLICY_UGC_URL', { PROVIDER_POLICY_UGC_URL: 'http://pin.example/ugc' }],
  ])('%s 的錯誤點名這個變數', (name, overrides) => {
    const env = name === 'LEDGER_DB_ADDRESS' ? overrides : { ...minimalEnv, ...overrides };
    let thrown: unknown;
    try {
      loadConfig(env);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as ConfigError).name).toBe('ConfigError');
    expect((thrown as ConfigError).message).toContain(name);
  });
});

describe('loadConfig：LISTEN_WS 與 BOOTSTRAP 是 multiaddr 清單', () => {
  const PEER = '/p2p/12D3KooWExampleBootstrapPeer';

  it('合法的清單原樣採用；env 逗號分隔，yaml 為陣列', () => {
    const fromEnv = loadConfig({
      ...minimalEnv,
      LISTEN_WS: '/ip4/127.0.0.1/tcp/0/ws, /dns4/pin.example/tcp/443/wss',
      BOOTSTRAP: `/dns4/a.example/tcp/443/wss${PEER},/ip4/10.0.0.2/tcp/4001/ws${PEER}`,
    });
    expect(fromEnv.listenWs).toEqual(['/ip4/127.0.0.1/tcp/0/ws', '/dns4/pin.example/tcp/443/wss']);
    expect(fromEnv.bootstrap).toEqual([
      `/dns4/a.example/tcp/443/wss${PEER}`,
      `/ip4/10.0.0.2/tcp/4001/ws${PEER}`,
    ]);
    const yamlPath = writeYaml(
      [
        'ledger_db_address: /orbitdb/zY',
        `listen_ws: ["${PEER}/p2p-circuit"]`,
        `bootstrap: ["/ip4/10.0.0.3/tcp/4001/ws${PEER}"]`,
      ].join('\n'),
    );
    const fromYaml = loadConfig({}, yamlPath);
    expect(fromYaml.listenWs).toEqual([`${PEER}/p2p-circuit`]);
    expect(fromYaml.bootstrap).toEqual([`/ip4/10.0.0.3/tcp/4001/ws${PEER}`]);
  });

  it.each([
    ['LISTEN_WS', 'not-a-multiaddr', 1],
    ['LISTEN_WS', '/ip4/0.0.0.0/tcp/4001/ws,/ip4/999.0.0.1/tcp/1/ws', 2],
    // 合法的 multiaddr，但服務沒有對應的傳輸可以監聽。
    ['LISTEN_WS', '/ip4/10.9.8.7/tcp/4001', 1],
    ['LISTEN_WS', '/', 1],
    ['BOOTSTRAP', 'not-a-multiaddr', 1],
    ['BOOTSTRAP', `/dns4/a.example/tcp/443/wss${PEER},/dns4/b.example/tcp/443/wss`, 2],
    ['BOOTSTRAP', `${PEER}/p2p-circuit`, 1],
  ])('%s=%s：以設定錯誤拒絕，訊息點名變數與第幾項、不回顯內容', (name, value, position) => {
    let thrown: unknown;
    try {
      loadConfig({ ...minimalEnv, [name]: value });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    const message = (thrown as ConfigError).message;
    expect(message).toContain(`${name} 的第 ${position} 項不合法`);
    const rejected = value.split(',')[position - 1]!;
    if (rejected.length > 1) expect(message).not.toContain(rejected);
  });

  it('yaml 的清單同樣驗證，訊息指出 yaml 鍵', () => {
    const yamlPath = writeYaml(
      ['ledger_db_address: /orbitdb/zY', 'bootstrap: ["/dns4/a.example/tcp/443/wss"]'].join('\n'),
    );
    expect(() => loadConfig({}, yamlPath)).toThrow(/BOOTSTRAP 的第 1 項不合法.*yaml bootstrap/u);
    const listenYaml = writeYaml(
      ['ledger_db_address: /orbitdb/zY', 'listen_ws: ["tcp://0.0.0.0:4001"]'].join('\n'),
    );
    expect(() => loadConfig({}, listenYaml)).toThrow(/LISTEN_WS 的第 1 項不合法.*yaml listen_ws/u);
  });
});

describe('loadConfig：DATA_DIR 必須能作為目錄', () => {
  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), 'o4wd-pinning-config-'));
    scratchDirs.push(dir);
    return dir;
  }

  it('既有的目錄，以及尚不存在的位置（含上層也不存在）都接受，而且不建立任何東西', () => {
    const dir = scratch();
    expect(loadConfig({ ...minimalEnv, DATA_DIR: dir }).dataDir).toBe(dir);
    const nested = join(dir, 'not-yet', 'data');
    expect(loadConfig({ ...minimalEnv, DATA_DIR: nested }).dataDir).toBe(nested);
    expect(existsSync(join(dir, 'not-yet'))).toBe(false);
  });

  it.each([
    ['指向一個檔案', (file: string) => file],
    ['上層是一個檔案', (file: string) => join(file, 'data')],
  ])('%s：以設定錯誤拒絕，訊息點名變數', (_title, dataDirOf) => {
    const file = join(scratch(), 'occupied');
    writeFileSync(file, 'x');
    let thrown: unknown;
    try {
      loadConfig({ ...minimalEnv, DATA_DIR: dataDirOf(file) });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as ConfigError).message).toContain('DATA_DIR 不合法');
  });

  it('yaml data_dir 指向檔案時同樣拒絕', () => {
    const file = join(scratch(), 'occupied');
    writeFileSync(file, 'x');
    const yamlPath = writeYaml(
      ['ledger_db_address: /orbitdb/zY', `data_dir: ${JSON.stringify(file)}`].join('\n'),
    );
    expect(() => loadConfig({}, yamlPath)).toThrow(ConfigError);
  });
});

describe('loadConfig：CLUSTER_API_URL 與 KUBO_API_URL', () => {
  const NAMES = [
    ['CLUSTER_API_URL', 'cluster_api_url', 'clusterApiUrl'],
    ['KUBO_API_URL', 'kubo_api_url', 'kuboApiUrl'],
  ] as const;
  const failureOf = (env: NodeJS.ProcessEnv, yamlPath?: string): unknown => {
    try {
      loadConfig(env, yamlPath);
    } catch (error) {
      return error;
    }
    return null;
  };

  it.each(NAMES)('%s：http 與 https 網址原樣採用（含埠與路徑）', (name, _yamlKey, field) => {
    for (const value of ['http://cluster:9094', 'https://pin.example.org:8443/base/'])
      expect(loadConfig({ ...minimalEnv, [name]: value })[field]).toBe(value);
  });

  it.each(NAMES)(
    '%s 帶帳號或密碼：以設定錯誤拒絕，訊息點名變數與 yaml 鍵、不回顯網址的任何部分',
    (name, yamlKey) => {
      for (const value of [
        'http://operator:SECRET-MARKER@cluster-host-marker:9094',
        'http://operator-marker@cluster-host-marker:9094',
        'https://:SECRET-MARKER@cluster-host-marker/',
      ]) {
        const failure = failureOf({ ...minimalEnv, [name]: value });
        expect(failure, value).toBeInstanceOf(ConfigError);
        const { message } = failure as ConfigError;
        expect(message).toBe(
          `${name} 不合法：網址不可帶帳號或密碼；服務不使用網址裡的認證資訊（設定 env 或 yaml ${yamlKey}）`,
        );
        expect(message).not.toMatch(/SECRET-MARKER|operator|cluster-host-marker/u);
      }
    },
  );

  it.each(NAMES)(
    '%s 不是 http 或 https 網址：以設定錯誤拒絕，訊息點名變數、不回顯內容',
    (name, yamlKey) => {
      for (const value of [
        'cluster-host-marker:9094',
        'not a url marker',
        'ftp://cluster-host-marker/',
        'file:///cluster-host-marker',
        '//cluster-host-marker:9094',
      ]) {
        const failure = failureOf({ ...minimalEnv, [name]: value });
        expect(failure, value).toBeInstanceOf(ConfigError);
        const { message } = failure as ConfigError;
        expect(message).toBe(
          `${name} 不合法：必須是 http 或 https 網址，例如 http://127.0.0.1:9094（設定 env 或 yaml ${yamlKey}）`,
        );
        expect(message).not.toContain('marker');
      }
    },
  );

  it.each(NAMES)('yaml 的 %s 同樣驗證；環境變數有值時以它為準', (name, yamlKey, field) => {
    const yamlPath = writeYaml(
      ['ledger_db_address: /orbitdb/zY', `${yamlKey}: "http://user:pw@yaml-host:1"`].join('\n'),
    );
    const failure = failureOf({}, yamlPath);
    expect(failure).toBeInstanceOf(ConfigError);
    expect((failure as ConfigError).message).toContain(`${name} 不合法：網址不可帶帳號或密碼`);
    expect(loadConfig({ [name]: 'http://env-host:2' }, yamlPath)[field]).toBe('http://env-host:2');
  });
});

describe('loadConfig：PORT', () => {
  it('0 表示由系統配發：環境變數與 yaml 都接受，不退回預設', () => {
    expect(loadConfig({ ...minimalEnv, PORT: '0' }).port).toBe(0);
    expect(loadConfig({ ...minimalEnv, PORT: '00' }).port).toBe(0);
    const zero = writeYaml(['ledger_db_address: /orbitdb/zY', 'port: 0'].join('\n'));
    expect(loadConfig({}, zero).port).toBe(0);
    // 環境變數優先於 yaml，兩個方向都是。
    expect(loadConfig({ PORT: '9100' }, zero).port).toBe(9100);
    const fixed = writeYaml(['ledger_db_address: /orbitdb/zY', 'port: 9200'].join('\n'));
    expect(loadConfig({ PORT: '0' }, fixed).port).toBe(0);
  });

  it('負值與非數值退回下一層：yaml 有值用 yaml，否則用預設 8000', () => {
    const fixed = writeYaml(['ledger_db_address: /orbitdb/zY', 'port: 9200'].join('\n'));
    for (const value of ['-1', 'abc', '-0']) {
      expect(loadConfig({ ...minimalEnv, PORT: value }).port, value).toBe(8000);
      expect(loadConfig({ PORT: value }, fixed).port, value).toBe(9200);
    }
    const negative = writeYaml(['ledger_db_address: /orbitdb/zY', 'port: -5'].join('\n'));
    expect(loadConfig({}, negative).port).toBe(8000);
    const text = writeYaml(['ledger_db_address: /orbitdb/zY', 'port: "0"'].join('\n'));
    expect(loadConfig({}, text).port).toBe(8000);
  });
});

describe('loadConfig：空字串的環境變數', () => {
  it('空字串或全為空白視為未設定：必填項由 yaml 決定，選填項取 yaml 或預設', () => {
    const yamlPath = writeYaml(
      [
        'ledger_db_address: /orbitdb/zY',
        'port: 9100',
        'bootstrap: ["/dns4/a.example/tcp/443/wss/p2p/12D3KooWExampleBootstrapPeer"]',
      ].join('\n'),
    );
    const config = loadConfig(
      {
        LEDGER_DB_ADDRESS: '',
        GENESIS_TIMESTAMP: ' ',
        GOVERNANCE_SIGNERS: '',
        LEDGER_NETWORK_LABEL: '  ',
        LEDGER_CHAIN_GENERATION: '',
        PORT: '',
        BOOTSTRAP: '',
        REPUTATION_THRESHOLD: '',
        DATA_DIR: ' ',
      },
      yamlPath,
    );
    expect(config.ledgerDbAddress).toBe('/orbitdb/zY');
    expect(config.genesisTimestamp).toBe(1785168000000);
    expect(config.governanceSigners).toEqual(['12D3KooWyamlDefaultGov']);
    expect(config.ledgerNetworkLabel).toBe('open4wd-test');
    expect(config.ledgerChainGeneration).toBe(1);
    expect(config.port).toBe(9100);
    expect(config.bootstrap).toEqual([
      '/dns4/a.example/tcp/443/wss/p2p/12D3KooWExampleBootstrapPeer',
    ]);
    expect(config.auth.reputationThreshold).toBeUndefined();
    expect(config.dataDir).toBe('./data');
  });

  it('必填項的環境變數是空字串、yaml 也沒有時照缺項拒絕', () => {
    for (const name of [
      'LEDGER_DB_ADDRESS',
      'GENESIS_TIMESTAMP',
      'GOVERNANCE_SIGNERS',
      'LEDGER_NETWORK_LABEL',
      'LEDGER_CHAIN_GENERATION',
    ])
      expect(() => loadConfig({ ...minimalEnv, [name]: '' })).toThrow(new RegExp(name, 'u'));
  });

  it('五個「有設定就算數」的變數設成空字串時不讀 yaml', () => {
    const yamlPath = writeYaml(
      [
        'ledger_db_address: /orbitdb/zY',
        'cors_allowed_origins: ["https://play.example.org"]',
        'metrics:',
        '  enabled: true',
        'dmca:',
        '  enable: true',
        '  admin_token: yaml-token',
        '  admin_docs_enabled: true',
        '  trust_cloudflare_access_identity: true',
      ].join('\n'),
    );
    const fromYaml = loadConfig({}, yamlPath);
    expect(fromYaml.corsAllowedOrigins).toEqual(['https://play.example.org']);
    expect([
      fromYaml.metrics.enabled,
      fromYaml.dmca.enable,
      fromYaml.dmca.adminDocsEnabled,
      fromYaml.dmca.trustCloudflareAccessIdentity,
    ]).toEqual([true, true, true, true]);
    const emptied = loadConfig(
      {
        CORS_ALLOWED_ORIGINS: '',
        METRICS_ENABLE: '',
        DMCA_ENABLE: '',
        DMCA_ADMIN_DOCS_ENABLE: '',
        DMCA_TRUST_CLOUDFLARE_ACCESS_IDENTITY: '',
      },
      yamlPath,
    );
    expect(emptied.corsAllowedOrigins).toEqual([]);
    expect([
      emptied.metrics.enabled,
      emptied.dmca.enable,
      emptied.dmca.adminDocsEnabled,
      emptied.dmca.trustCloudflareAccessIdentity,
    ]).toEqual([false, false, false, false]);
  });
});
