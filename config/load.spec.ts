import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAllDocuments, parse as parseYaml } from 'yaml';
import { createTestScratchDir } from '../scripts/test-scratch.test-support';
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

// 可以解析的 PeerId；BOOTSTRAP 與中繼位址的案例共用。
const VALID_PEER_ID = '12D3KooWC87yskaHPGP2GqKvE7uvmFSvyDM93gNtcPMDH92ZW5xf';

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
    // 世代大於 1 的設定不帶 genesis_timestamp，另帶來源檢查點證明的兩項設定。
    const rebirthDir = createTestScratchDir('o4wd-pinning-config');
    scratchDirs.push(rebirthDir);
    const rebirthYamlPath = join(rebirthDir, 'config.yaml');
    writeFileSync(
      rebirthYamlPath,
      [
        'ledger_db_address: /orbitdb/zY',
        YAML_SIGNERS,
        'ledger_network_label: open4wd-test',
        'ledger_chain_generation: 2',
        'ledger_initial_checkpoint_bundle_path: ./bundle.json',
        `ledger_initial_checkpoint_proof_commitment: "${'a'.repeat(64)}"`,
      ].join('\n'),
      'utf8',
    );
    const fromEnv = loadConfig(
      { LEDGER_NETWORK_LABEL: 'open4wd-env', LEDGER_CHAIN_GENERATION: '3' },
      rebirthYamlPath,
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
      noticeStore: join('data', 'dmca-notices'),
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

  it('案卷儲存預設在資料目錄下；DMCA_NOTICE_STORE 或 yaml dmca.notice_store 可另指位置，指向檔案時以設定錯誤拒絕', () => {
    expect(loadConfig({ ...minimalEnv, DATA_DIR: 'chains/a' }).dmca.noticeStore).toBe(
      join('chains', 'a', 'dmca-notices'),
    );
    const yamlPath = writeYaml(
      ['ledger_db_address: /orbitdb/zY', 'dmca:', '  notice_store: shared/notices'].join('\n'),
    );
    expect(loadConfig({}, yamlPath).dmca.noticeStore).toBe('shared/notices');
    expect(loadConfig({ DMCA_NOTICE_STORE: 'other/notices' }, yamlPath).dmca.noticeStore).toBe(
      'other/notices',
    );
    expect(() => loadConfig({ ...minimalEnv, DMCA_NOTICE_STORE: yamlPath })).toThrow(
      /DMCA_NOTICE_STORE 不合法/u,
    );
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

describe('loadConfig：範本與部署檔列出的寫法', () => {
  it('config.example.yaml 的值全部通過驗證', () => {
    const config = loadConfig(minimalEnv, join(import.meta.dirname, 'config.example.yaml'));
    expect(config.port).toBe(8000);
    expect(config.listenWs).toEqual(['/ip4/0.0.0.0/tcp/4001/ws']);
    expect(config.bootstrap).toEqual([]);
    expect(config.clusterApiUrl).toBe('http://127.0.0.1:9094');
    expect(config.kuboApiUrl).toBe('http://127.0.0.1:5001');
    expect(config.metrics.port).toBe(9464);
  });

  // 範本裡與 Cluster、Kubo 連線及 metrics listener 有關、且有具體值的環境變數。
  const TEMPLATE_ENV_NAME = /^(METRICS_|CLUSTER_API_URL$|KUBO_API_URL$)/u;
  const deployFile = (...segments: string[]): string =>
    readFileSync(join(import.meta.dirname, '..', 'deploy', ...segments), 'utf8');

  /** Docker Compose 範本 app 服務以 NAME=value 寫出的環境變數。 */
  const composeAppEnv = (): Record<string, string> => {
    const compose = parseYaml(deployFile('docker', 'docker-compose.yml')) as {
      services: { app: { environment: string[] } };
    };
    return Object.fromEntries(
      compose.services.app.environment
        .filter((entry) => entry.includes('='))
        .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)])
        .filter(([name]) => TEMPLATE_ENV_NAME.test(name!)),
    );
  };

  /** Kubernetes 範本 app 容器帶 value 的環境變數。 */
  const k8sAppEnv = (): Record<string, string> => {
    const deployment = parseAllDocuments(deployFile('k8s', 'deployment.yaml'))
      .map((document) => document.toJS() as Record<string, unknown>)
      .find((document) => document['kind'] === 'Deployment') as {
      spec: {
        template: {
          spec: { containers: { name: string; env: { name: string; value?: unknown }[] }[] };
        };
      };
    };
    const app = deployment.spec.template.spec.containers.find(({ name }) => name === 'app')!;
    return Object.fromEntries(
      app.env
        .filter((entry) => typeof entry.value === 'string' && TEMPLATE_ENV_NAME.test(entry.name))
        .map((entry) => [entry.name, entry.value as string]),
    );
  };

  it('Docker Compose 範本 app 服務的 Cluster、Kubo 網址與 metrics 設定通過驗證', () => {
    const templateEnv = composeAppEnv();
    expect(Object.keys(templateEnv).sort()).toEqual(['CLUSTER_API_URL', 'KUBO_API_URL']);
    const config = loadConfig({ ...minimalEnv, ...templateEnv });
    expect(config.clusterApiUrl).toBe(templateEnv['CLUSTER_API_URL']);
    expect(config.kuboApiUrl).toBe(templateEnv['KUBO_API_URL']);
  });

  it('Kubernetes 範本 app 容器的 metrics 設定通過驗證', () => {
    const templateEnv = k8sAppEnv();
    expect(Object.keys(templateEnv).sort()).toEqual([
      'METRICS_ENABLE',
      'METRICS_HOST',
      'METRICS_PORT',
    ]);
    const config = loadConfig({ ...minimalEnv, ...templateEnv });
    expect(config.metrics).toEqual({
      enabled: templateEnv['METRICS_ENABLE'] === 'true',
      host: templateEnv['METRICS_HOST'],
      port: Number(templateEnv['METRICS_PORT']),
    });
  });
});

describe('loadConfig：PORT 與 METRICS_PORT 只接受由數字組成、0 到 65535 的值', () => {
  const PORTS = [
    ['PORT', 'port', (config: ReturnType<typeof loadConfig>) => config.port, 8000],
    [
      'METRICS_PORT',
      'metrics.port',
      (config: ReturnType<typeof loadConfig>) => config.metrics.port,
      9464,
    ],
  ] as const;
  const yamlFor = (yamlKey: string, value: string): string =>
    writeYaml(
      [
        'ledger_db_address: /orbitdb/zY',
        yamlKey === 'port' ? `port: ${value}` : `metrics:\n  port: ${value}`,
      ].join('\n'),
    );
  const failureOf = (env: NodeJS.ProcessEnv, yamlPath?: string): unknown => {
    try {
      loadConfig(env, yamlPath);
    } catch (error) {
      return error;
    }
    return null;
  };

  it.each(PORTS)('%s：未設定時用預設值', (name, _yamlKey, read, fallback) => {
    expect(read(loadConfig(minimalEnv))).toBe(fallback);
    expect(read(loadConfig({ ...minimalEnv, [name]: '  ' }))).toBe(fallback);
  });

  it.each(PORTS)('%s：0 表示由系統配發，環境變數與 yaml 都接受', (name, yamlKey, read) => {
    expect(read(loadConfig({ ...minimalEnv, [name]: '0' }))).toBe(0);
    expect(read(loadConfig({ ...minimalEnv, [name]: '00' }))).toBe(0);
    expect(read(loadConfig({}, yamlFor(yamlKey, '0')))).toBe(0);
    expect(read(loadConfig({}, yamlFor(yamlKey, '"0"')))).toBe(0);
  });

  it.each(PORTS)('%s：上下界與前導零都接受；環境變數優先於 yaml', (name, yamlKey, read) => {
    expect(read(loadConfig({ ...minimalEnv, [name]: '1' }))).toBe(1);
    expect(read(loadConfig({ ...minimalEnv, [name]: '65535' }))).toBe(65535);
    expect(read(loadConfig({ ...minimalEnv, [name]: '08000' }))).toBe(8000);
    expect(read(loadConfig({ ...minimalEnv, [name]: ' 9100 ' }))).toBe(9100);
    const fixed = yamlFor(yamlKey, '9200');
    expect(read(loadConfig({}, fixed))).toBe(9200);
    expect(read(loadConfig({}, yamlFor(yamlKey, '"9300"')))).toBe(9300);
    expect(read(loadConfig({ [name]: '9100' }, fixed))).toBe(9100);
    expect(read(loadConfig({ [name]: '0' }, fixed))).toBe(0);
  });

  it.each(
    PORTS.flatMap(([name, yamlKey]) =>
      [
        '-1',
        '-0',
        'abc',
        '8000abc',
        '1e3',
        '0x1f90',
        '65536',
        '99999999999999999999',
        '80.5',
        '+80',
        '80 00',
      ].map((value) => [name, yamlKey, value] as const),
    ),
  )(
    '%s=%s（環境變數）：以設定錯誤拒絕、不退回 yaml，訊息點名變數、不回顯內容',
    (name, yamlKey, value) => {
      const failure = failureOf({ [name]: value }, yamlFor(yamlKey, '9200'));
      expect(failure).toBeInstanceOf(ConfigError);
      const { message } = failure as ConfigError;
      expect(message).toBe(
        `${name} 不合法：必須是由數字組成、0 到 65535 的整數，0 表示由系統配發一個空埠（設定 env 或 yaml ${yamlKey}）`,
      );
      expect(message).not.toContain(value);
    },
  );

  it.each(
    PORTS.flatMap(([name, yamlKey]) =>
      [
        '-5',
        '65536',
        '80.5',
        'true',
        '"abc"',
        '"8000abc"',
        '[8000]',
        '0x1F90',
        '0o17',
        '1e3',
        '8000.0',
        '-0',
        '+8000',
        '.inf',
        '"0x50"',
      ].map((value) => [name, yamlKey, value] as const),
    ),
  )('%s：yaml %s 寫成 %s 時以設定錯誤拒絕、不退回預設', (name, yamlKey, value) => {
    const failure = failureOf({}, yamlFor(yamlKey, value));
    expect(failure).toBeInstanceOf(ConfigError);
    expect((failure as ConfigError).message).toBe(
      `${name} 不合法：必須是由數字組成、0 到 65535 的整數，0 表示由系統配發一個空埠（設定 env 或 yaml ${yamlKey}）`,
    );
  });

  it.each(
    PORTS.flatMap(([name, yamlKey, read]) =>
      [
        ['8000', 8000],
        ['"8000"', 8000],
        ["'8000'", 8000],
        ['0', 0],
        ['8000 # 註解', 8000],
      ].map(([value, expected]) => [name, yamlKey, String(value), expected, read] as const),
    ),
  )('%s：yaml %s 寫成十進位整數或純數字字串 %s 時採用', (_name, yamlKey, value, expected, read) => {
    expect(read(loadConfig({}, yamlFor(yamlKey, value)))).toBe(expected);
  });

  it.each(PORTS)(
    '%s：yaml 寫成空字串、留空或引號內只有空白時視為未設定，用預設值',
    (_name, yamlKey, read, fallback) => {
      expect(read(loadConfig({}, yamlFor(yamlKey, '""')))).toBe(fallback);
      expect(read(loadConfig({}, yamlFor(yamlKey, '')))).toBe(fallback);
      expect(read(loadConfig({}, yamlFor(yamlKey, '"  "')))).toBe(fallback);
      expect(read(loadConfig({}, yamlFor(yamlKey, "' '")))).toBe(fallback);
    },
  );

  it.each(PORTS)('%s：yaml 引號內的純數字前後有空白時去除空白後採用', (_name, yamlKey, read) => {
    expect(read(loadConfig({}, yamlFor(yamlKey, '" 8000 "')))).toBe(8000);
  });

  it('METRICS_PORT：metrics 整個區段是別名時，依被引用區段中 port 的原始寫法判定', () => {
    const withSectionAlias = (port: string): string =>
      writeYaml(
        [
          'ledger_db_address: /orbitdb/zY',
          'shared_metrics: &m',
          '  enabled: true',
          '  host: 0.0.0.0',
          `  port: ${port}`,
          'metrics: *m',
        ].join('\n'),
      );
    const config = loadConfig({}, withSectionAlias('9999'));
    expect(config.metrics).toEqual({ enabled: true, host: '0.0.0.0', port: 9999 });
    expect(failureOf({}, withSectionAlias('0x270F'))).toBeInstanceOf(ConfigError);
  });

  it('PORT：頂層 port 經別名引用時依被引用的原始寫法判定', () => {
    const withAlias = (port: string): string =>
      writeYaml(['ledger_db_address: /orbitdb/zY', `shared: &p ${port}`, 'port: *p'].join('\n'));
    expect(loadConfig({}, withAlias('9101')).port).toBe(9101);
    expect(failureOf({}, withAlias('0x238D'))).toBeInstanceOf(ConfigError);
  });

  describe('YAML 1.1 的合併鍵 <<', () => {
    // %YAML 指令必須在檔案開頭，所以這組案例自行組出整份檔案。
    const writeYaml11 = (...lines: string[]): string => {
      const dir = mkdtempSync(join(tmpdir(), 'o4wd-pinning-config-'));
      scratchDirs.push(dir);
      const path = join(dir, 'config.yaml');
      writeFileSync(
        path,
        [
          '%YAML 1.1',
          '---',
          YAML_TRUST_ROOT,
          YAML_SIGNERS,
          'ledger_db_address: /orbitdb/zY',
          ...lines,
        ].join('\n'),
        'utf8',
      );
      return path;
    };
    const metricsMerged = (port: string): string =>
      writeYaml11('shared: &m', `  port: ${port}`, 'metrics:', '  <<: *m', '  host: 0.0.0.0');

    it('metrics.port 由合併鍵帶進來時採用合法的十進位寫法，其他欄位一併合併', () => {
      const config = loadConfig({}, metricsMerged('9999'));
      expect(config.metrics.port).toBe(9999);
      expect(config.metrics.host).toBe('0.0.0.0');
    });

    it('metrics.port 由合併鍵帶進來的 0x 寫法以設定錯誤拒絕', () => {
      const failure = failureOf({}, metricsMerged('0x270F'));
      expect(failure).toBeInstanceOf(ConfigError);
      expect((failure as ConfigError).message).toContain('METRICS_PORT 不合法');
    });

    it('頂層 port 由合併鍵帶進來時同樣依原始寫法判定', () => {
      const topMerged = (port: string): string =>
        writeYaml11('shared: &p', `  port: ${port}`, '<<: *p');
      expect(loadConfig({}, topMerged('9102')).port).toBe(9102);
      expect(failureOf({}, topMerged('0x238E'))).toBeInstanceOf(ConfigError);
    });

    it('明寫的鍵優先於合併進來的鍵；合併鍵是序列時較前的 map 優先', () => {
      expect(
        loadConfig(
          {},
          writeYaml11('shared: &m', '  port: 0x270F', 'metrics:', '  <<: *m', '  port: 9200'),
        ).metrics.port,
      ).toBe(9200);
      expect(
        loadConfig(
          {},
          writeYaml11(
            'first: &a',
            '  port: 9300',
            'second: &b',
            '  port: 0x270F',
            'metrics:',
            '  <<: [*a, *b]',
          ),
        ).metrics.port,
      ).toBe(9300);
    });

    it('巢狀合併：被合併的 map 本身的合併鍵帶進來的值同樣依原始寫法判定', () => {
      const nested = (port: string): string =>
        writeYaml11(
          'inner: &i',
          `  port: ${port}`,
          'middle: &m',
          '  <<: *i',
          '  host: 0.0.0.0',
          'metrics:',
          '  <<: *m',
        );
      expect(loadConfig({}, nested('9501')).metrics.port).toBe(9501);
      expect((failureOf({}, nested('0x270F')) as ConfigError).message).toContain(
        'METRICS_PORT 不合法',
      );
    });

    it('路徑的每一步分開走訪：上一步經合併走過的 map，下一步經合併再次查到時照樣採用', () => {
      // 找 metrics 時經頂層的 <<: [*a, *b] 走過 base；找 port 時 metrics 的 <<: *a 再次查到 base。
      const crossStep = (port: string): string =>
        writeYaml11(
          'base: &a',
          `  port: ${port}`,
          'holder: &b',
          '  metrics:',
          '    <<: *a',
          'port: 9000',
          '<<: [*a, *b]',
        );
      expect(loadConfig({}, crossStep('9502')).metrics.port).toBe(9502);
      expect((failureOf({}, crossStep('0x270F')) as ConfigError).message).toContain(
        'METRICS_PORT 不合法',
      );
    });

    it('鍵本身是別名時，依別名解析後的鍵名查找', () => {
      const aliasKey = (port: string): string =>
        writeYaml11('key_name: &k port', 'metrics:', `  *k : ${port}`);
      expect(loadConfig({}, aliasKey('9503')).metrics.port).toBe(9503);
      expect((failureOf({}, aliasKey('0x270F')) as ConfigError).message).toContain(
        'METRICS_PORT 不合法',
      );
    });

    it('合併進來的值取不到對應的原始寫法時以設定錯誤拒絕，不當成未設定', () => {
      // 帶 !!str 標籤的 << 在 YAML 1.1 仍會合併，但它不是合併鍵節點，取不到合併進來的純量寫法。
      const failure = failureOf(
        {},
        writeYaml11('shared: &m', '  port: 9999', 'metrics:', '  !!str <<: *m'),
      );
      expect(failure).toBeInstanceOf(ConfigError);
      expect((failure as ConfigError).message).toContain('METRICS_PORT 不合法');
    });
  });

  it.each(PORTS)('%s：yaml 以錨點引用數值時依被引用的原始寫法判定', (_name, yamlKey, read) => {
    const withAnchor = (anchored: string): string =>
      writeYaml(
        [
          'ledger_db_address: /orbitdb/zY',
          `anchored_port: &anchored ${anchored}`,
          yamlKey === 'port' ? 'port: *anchored' : 'metrics:\n  port: *anchored',
        ].join('\n'),
      );
    expect(read(loadConfig({}, withAnchor('9400')))).toBe(9400);
    expect(failureOf({}, withAnchor('0x24B8'))).toBeInstanceOf(ConfigError);
  });
});

describe('loadConfig：PORT 與 METRICS_PORT', () => {
  it('啟用 metrics 且兩者是同一個非 0 的埠時以設定錯誤拒絕，訊息點名兩個變數', () => {
    const run = (): unknown =>
      loadConfig({ ...minimalEnv, METRICS_ENABLE: 'true', PORT: '9000', METRICS_PORT: '9000' });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow(/METRICS_PORT.*PORT/);
  });

  it('啟用 metrics 且兩者都是 0 時接受', () => {
    const config = loadConfig({
      ...minimalEnv,
      METRICS_ENABLE: 'true',
      PORT: '0',
      METRICS_PORT: '0',
    });
    expect(config.port).toBe(0);
    expect(config.metrics.port).toBe(0);
  });

  it('metrics 未啟用時兩者相同也接受', () => {
    const config = loadConfig({ ...minimalEnv, PORT: '9000', METRICS_PORT: '9000' });
    expect(config.metrics).toMatchObject({ enabled: false, port: 9000 });
  });

  it('兩者來自 yaml 時同樣檢查', () => {
    const yamlPath = writeYaml(
      [
        'ledger_db_address: /orbitdb/zY',
        'port: 9001',
        'metrics:',
        '  enabled: true',
        '  port: 9001',
      ].join('\n'),
    );
    expect(() => loadConfig({}, yamlPath)).toThrow(ConfigError);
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
    });
    expect(config.quotas.perSignerMaxPins).toBe(25);
    expect(config.rateLimit).toEqual({ capacity: 7, refillPerSec: 3 });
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

describe('loadConfig：yaml 解析時的 warning', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 載入設定並回傳發出的每一則 warning 文字。 */
  const warningsOf = (env: NodeJS.ProcessEnv, yamlPath: string): { messages: string[] } => {
    const emitted = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      loadConfig(env, yamlPath);
    } catch {
      // 這組測試只看 warning；設定本身是否可用由其他案例驗證。
    }
    return { messages: emitted.mock.calls.map(([warning]) => String(warning)) };
  };

  it('未知標籤的 warning 以 process warning 發出，帶錯誤碼與行列位置', () => {
    const body = 'ledger_db_address: /orbitdb/zY\ncustom_note: !unknown-tag kept';
    const emitted = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    expect(loadConfig({}, writeYaml(body)).ledgerDbAddress).toBe('/orbitdb/zY');
    // writeYaml 在本體之前放了信任根與 signer 設定。
    const line = YAML_TRUST_ROOT.split('\n').length + 3;
    expect(emitted.mock.calls).toEqual([
      [
        `設定檔 YAML 警告 TAG_RESOLVE_FAILED：第 ${line} 行第 14 欄`,
        { type: 'YAMLWarning', code: 'TAG_RESOLVE_FAILED' },
      ],
    ]);
  });

  it('觸發 warning 的那一行帶機密值時，輸出不含該值', () => {
    const { messages } = warningsOf(
      minimalEnv,
      writeYaml('dmca:\n  admin_token: !unknown-tag secret-token-on-warning-line'),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('TAG_RESOLVE_FAILED');
    expect(messages.join('\n')).not.toContain('secret-token-on-warning-line');
  });

  it('機密值的下一行在行首觸發 warning 時，輸出不含上一行的機密值', () => {
    const { messages } = warningsOf(
      minimalEnv,
      writeYaml(
        'dmca:\n  smtp_url: smtp://user:secret-password-above@mail.invalid\n  !unknown-tag note: x',
      ),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('TAG_RESOLVE_FAILED');
    expect(messages.join('\n')).not.toContain('secret-password-above');
  });

  it('warning 與解析錯誤並存：warning 照常發出，整份 yaml 不採用', () => {
    const emitted = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const config = loadConfig(
      minimalEnv,
      writeYaml('port: 9123\ncustom_note: !unknown-tag kept\nbroken: [unclosed'),
    );
    expect(emitted.mock.calls.map(([warning]) => String(warning))).toEqual([
      expect.stringContaining('TAG_RESOLVE_FAILED'),
    ]);
    expect(config.port).toBe(loadConfig(minimalEnv).port);
    expect(config.port).not.toBe(9123);
  });
});

describe('loadConfig：GENESIS_TIMESTAMP 是 ledger trust root', () => {
  it('env 與 yaml 皆無時拒絕啟動設定', () => {
    expect(() => loadConfig({ ...minimalEnv, GENESIS_TIMESTAMP: undefined })).toThrow(
      /GENESIS_TIMESTAMP/,
    );
  });

  it('缺值的訊息指明取自一般創世 public receipt 的 genesisTimestamp', () => {
    expect(() => loadConfig({ ...minimalEnv, GENESIS_TIMESTAMP: undefined })).toThrow(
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
  const PEER = `/p2p/${VALID_PEER_ID}`;
  const RELAY = `/dns4/relay.example/tcp/443/wss${PEER}`;

  it('合法的清單原樣採用；env 逗號分隔，yaml 為陣列', () => {
    const fromEnv = loadConfig({
      ...minimalEnv,
      LISTEN_WS: '/ip4/127.0.0.1/tcp/0/ws, /ip6/::/tcp/4001/ws',
      BOOTSTRAP: `/dns4/a.example/tcp/443/wss${PEER},/ip4/10.0.0.2/tcp/4001/ws${PEER}`,
    });
    expect(fromEnv.listenWs).toEqual(['/ip4/127.0.0.1/tcp/0/ws', '/ip6/::/tcp/4001/ws']);
    expect(fromEnv.bootstrap).toEqual([
      `/dns4/a.example/tcp/443/wss${PEER}`,
      `/ip4/10.0.0.2/tcp/4001/ws${PEER}`,
    ]);
    const yamlPath = writeYaml(
      [
        'ledger_db_address: /orbitdb/zY',
        `listen_ws: ["/ip4/0.0.0.0/tcp/4001/ws", "/p2p-circuit", "${RELAY}/p2p-circuit"]`,
        `bootstrap: ["/ip4/10.0.0.3/tcp/4001/ws${PEER}"]`,
      ].join('\n'),
    );
    const fromYaml = loadConfig({}, yamlPath);
    expect(fromYaml.listenWs).toEqual([
      '/ip4/0.0.0.0/tcp/4001/ws',
      '/p2p-circuit',
      `${RELAY}/p2p-circuit`,
    ]);
    expect(fromYaml.bootstrap).toEqual([`/ip4/10.0.0.3/tcp/4001/ws${PEER}`]);
  });

  it.each([
    // 部署文件與範本列出的寫法。
    `/dns4/pin.example.org/tcp/443/wss${PEER}`,
    `/ip4/10.0.0.1/tcp/4001/ws${PEER}`,
    `/dns6/pin.example.org/tcp/443/wss${PEER}`,
    `/dns4/pin.example.org/tcp/443/tls/ws${PEER}`,
    `${RELAY}/p2p-circuit/p2p/12D3KooWL6V8hJnMifFx4kPfDZBwJAg2PJ1U3drQ414MD9UmokBC`,
    // 同一個 PeerId 的 CID 寫法。
    '/dns4/pin.example.org/tcp/443/wss/p2p/bafzaajaiaejcaisdzfsbepqo2lkpaf5q7wct57anvzjsls6evn33hivhgfetd7ku',
    // WebSocket 傳輸能撥出的其他主機與 TLS 寫法。
    `/dns/pin.example.org/tcp/443/wss${PEER}`,
    `/ip6/2001:db8::1/tcp/4001/ws${PEER}`,
    `/dns4/pin.example.org/wss${PEER}`,
    `/ip4/10.0.0.1/tcp/443/tls/sni/pin.example.org/ws${PEER}`,
    // 以解析結果為準：/ipfs 是 /p2p 的別名，結尾斜線不影響。
    `/dns4/pin.example.org/tcp/443/wss/ipfs/${VALID_PEER_ID}`,
    `/dns4/pin.example.org/tcp/443/wss${PEER}/`,
  ])('BOOTSTRAP=%s：接受；接上 /p2p-circuit 可作為 LISTEN_WS 的中繼位址', (value) => {
    expect(loadConfig({ ...minimalEnv, BOOTSTRAP: value }).bootstrap).toEqual([value]);
    if (value.includes('/p2p-circuit')) return;
    const listen = `${value.replace(/\/$/u, '')}/p2p-circuit`;
    expect(loadConfig({ ...minimalEnv, LISTEN_WS: listen }).listenWs).toEqual([listen]);
  });

  it.each([
    ['LISTEN_WS', 'not-a-multiaddr', 1],
    ['LISTEN_WS', '/ip4/0.0.0.0/tcp/4001/ws,/ip4/999.0.0.1/tcp/1/ws', 2],
    // 合法的 multiaddr，但服務沒有對應的傳輸可以監聽。
    ['LISTEN_WS', '/ip4/10.9.8.7/tcp/4001', 1],
    ['LISTEN_WS', '/', 1],
    ['LISTEN_WS', '/unix/x/ws', 1],
    ['LISTEN_WS', '/ip4/0.0.0.0/udp/4001/ws', 1],
    ['LISTEN_WS', '/dns4/pin.example/tcp/443/ws', 1],
    // 服務本身監聽明文 WebSocket；TLS 由 ingress 或反向代理終止。
    ['LISTEN_WS', '/ip4/0.0.0.0/tcp/4001/wss', 1],
    ['LISTEN_WS', '/ip4/0.0.0.0/tcp/4001/tls/ws', 1],
    ['LISTEN_WS', `/ip4/0.0.0.0/tcp/4001/ws${PEER}`, 1],
    // 中繼位址必須帶得到中繼的傳輸與可解析的 PeerId。
    ['LISTEN_WS', `${PEER}/p2p-circuit`, 1],
    ['LISTEN_WS', `/ip4/10.0.0.1/tcp/4001${PEER}/p2p-circuit`, 1],
    ['LISTEN_WS', '/dns4/relay.example/tcp/443/wss/p2p/12D3KooWExampleRelayPeer/p2p-circuit', 1],
    ['LISTEN_WS', `${RELAY}/p2p-circuit${PEER}/p2p-circuit`, 1],
    ['LISTEN_WS', '/p2p-circuit/ws', 1],
    ['BOOTSTRAP', 'not-a-multiaddr', 1],
    ['BOOTSTRAP', `/dns4/a.example/tcp/443/wss${PEER},/dns4/b.example/tcp/443/wss`, 2],
    ['BOOTSTRAP', `${PEER}/p2p-circuit`, 1],
    ['BOOTSTRAP', '/dns4/a.example/tcp/443/wss/p2p/12D3KooWExampleBootstrapPeer', 1],
    ['BOOTSTRAP', '/dns4/a.example/tcp/443/wss/p2p/QmNotAPeerId', 1],
    // 驗的是最後一段 /p2p：中繼的 PeerId 可以解析、目標的 PeerId 不能解析。
    ['BOOTSTRAP', `${RELAY}/p2p-circuit/p2p/12D3KooWExampleBootstrapPeer`, 1],
    ['BOOTSTRAP', `/ip4/10.0.0.1/tcp/4001${PEER}`, 1],
    ['BOOTSTRAP', `/ip4/10.0.0.1/udp/4001/quic-v1${PEER}`, 1],
    ['BOOTSTRAP', PEER, 1],
    // 中繼位址的條件與 LISTEN_WS 相同：主機、WebSocket 傳輸與可解析的中繼 PeerId 都要有。
    ['BOOTSTRAP', `${PEER}/p2p-circuit${PEER}`, 1],
    ['BOOTSTRAP', `/p2p-circuit${PEER}`, 1],
    ['BOOTSTRAP', `/ip4/10.0.0.1/tcp/4001${PEER}/p2p-circuit${PEER}`, 1],
    ['BOOTSTRAP', `/dns4/a.example/tcp/443/wss/p2p-circuit${PEER}`, 1],
    ['BOOTSTRAP', `/dns4/a.example/tcp/443/wss/p2p/12D3KooWExampleRelayPeer/p2p-circuit${PEER}`, 1],
    ['BOOTSTRAP', `${RELAY}/p2p-circuit${PEER}/p2p-circuit${PEER}`, 1],
    ['BOOTSTRAP', `${RELAY}/p2p-circuit/webrtc${PEER}`, 1],
    // WebSocket 傳輸撥不出去的位址。
    ['BOOTSTRAP', `/ws${PEER}`, 1],
    ['BOOTSTRAP', `/unix/x/ws${PEER}`, 1],
    ['BOOTSTRAP', `/ip4/10.0.0.1/udp/4001/ws${PEER}`, 1],
    ['BOOTSTRAP', `${RELAY}${PEER}`, 1],
    ['BOOTSTRAP', `/dns4/a.example/tcp/443/tls${PEER}`, 1],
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

  it.each(NAMES)(
    '%s 帶 query 或 fragment：以設定錯誤拒絕，訊息點名變數與 yaml 鍵、不回顯內容',
    (name, yamlKey) => {
      for (const value of [
        'http://cluster-host-marker:9094/?token=marker',
        'http://cluster-host-marker:9094/?',
        'http://cluster-host-marker:9094#marker',
        'https://cluster-host-marker/base#',
      ]) {
        const failure = failureOf({ ...minimalEnv, [name]: value });
        expect(failure, value).toBeInstanceOf(ConfigError);
        const { message } = failure as ConfigError;
        expect(message).toBe(
          `${name} 不合法：網址不可帶 query 或 fragment；服務在網址之後接上 API 路徑（設定 env 或 yaml ${yamlKey}）`,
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

describe('loadConfig：空字串的環境變數', () => {
  it('空字串或全為空白視為未設定：必填項由 yaml 決定，選填項取 yaml 或預設', () => {
    const yamlPath = writeYaml(
      [
        'ledger_db_address: /orbitdb/zY',
        'port: 9100',
        `bootstrap: ["/dns4/a.example/tcp/443/wss/p2p/${VALID_PEER_ID}"]`,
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
    expect(config.bootstrap).toEqual([`/dns4/a.example/tcp/443/wss/p2p/${VALID_PEER_ID}`]);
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

describe('loadConfig：世代與 GENESIS_TIMESTAMP、來源檢查點證明兩項設定的對應', () => {
  const COMMITMENT = 'a'.repeat(64);
  const OTHER_COMMITMENT = `${'0123456789abcdef'.repeat(3)}0123456789abcdee`;
  const BUNDLE_ENV = 'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH';
  const COMMITMENT_ENV = 'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT';
  const BUNDLE_YAML = 'ledger_initial_checkpoint_bundle_path';
  const COMMITMENT_YAML = 'ledger_initial_checkpoint_proof_commitment';

  /** 世代 1 的完整環境變數（不含兩項來源檢查點證明設定）。 */
  const generationOneEnv: NodeJS.ProcessEnv = { ...minimalEnv };
  /** 世代 2 的信任根，不含 GENESIS_TIMESTAMP 與兩項來源檢查點證明設定。 */
  const rebirthRootEnv: NodeJS.ProcessEnv = {
    LEDGER_DB_ADDRESS: '/orbitdb/zPlaceholder',
    GOVERNANCE_SIGNERS: '12D3KooWminimalGov',
    LEDGER_NETWORK_LABEL: 'open4wd-test',
    LEDGER_CHAIN_GENERATION: '2',
  };
  /** 世代 2 的完整環境變數。 */
  const rebirthEnv: NodeJS.ProcessEnv = {
    ...rebirthRootEnv,
    [BUNDLE_ENV]: './proof/bundle.json',
    [COMMITMENT_ENV]: COMMITMENT,
  };

  /** 只含給定內容的 yaml 檔（不補任何預設鍵）。 */
  function yamlOf(...lines: string[]): string {
    const dir = createTestScratchDir('o4wd-pinning-config');
    scratchDirs.push(dir);
    const path = join(dir, 'config.yaml');
    writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
    return path;
  }

  /** 設定載入的失敗；沒有失敗時為 null。 */
  function failureOf(env: NodeJS.ProcessEnv, yamlPath?: string): unknown {
    try {
      loadConfig(env, yamlPath);
      return null;
    } catch (error) {
      return error;
    }
  }

  /** 斷言設定載入以 ConfigError 拒絕，訊息點名變數與原因。 */
  function expectRejected(
    env: NodeJS.ProcessEnv,
    yamlPath: string | undefined,
    name: string,
    reason: string,
  ): ConfigError {
    const failure = failureOf(env, yamlPath);
    expect(failure).toBeInstanceOf(ConfigError);
    expect((failure as ConfigError).message).toContain(`${name} ${reason}`);
    return failure as ConfigError;
  }

  // 「未設定」的寫法：環境變數為空字串或全為空白；yaml 鍵不存在、為 null 或空字串。
  const UNSET_ENV = [undefined, '', '   ', '\t'] as const;
  const unsetYamlLines = (key: string): (string | null)[] => [
    null,
    `${key}:`,
    `${key}: null`,
    `${key}: ~`,
    `${key}: ""`,
    `${key}: ''`,
  ];

  describe('世代 1', () => {
    it('帶 GENESIS_TIMESTAMP、兩項來源檢查點證明設定都未設定時通過，設定不帶 bundle 路徑與 commitment', () => {
      const config = loadConfig(generationOneEnv);
      expect(config.ledgerChainGeneration).toBe(1);
      expect(config.genesisTimestamp).toBe(1785168000000);
      expect(config.ledgerInitialCheckpointBundlePath).toBeUndefined();
      expect(config.ledgerInitialCheckpointProofCommitment).toBeUndefined();
      expect('ledgerInitialCheckpointBundlePath' in config).toBe(false);
      expect('ledgerInitialCheckpointProofCommitment' in config).toBe(false);
    });

    it.each([
      [BUNDLE_ENV, BUNDLE_YAML],
      [COMMITMENT_ENV, COMMITMENT_YAML],
    ])('%s 的每一種未設定寫法（env 與 yaml 的各種組合）都通過', (envName, yamlKey) => {
      for (const envValue of UNSET_ENV)
        for (const line of unsetYamlLines(yamlKey)) {
          const yamlPath = line === null ? undefined : yamlOf(line);
          const config = loadConfig({ ...generationOneEnv, [envName]: envValue }, yamlPath);
          expect(config.genesisTimestamp).toBe(1785168000000);
          expect(config.ledgerInitialCheckpointBundlePath).toBeUndefined();
          expect(config.ledgerInitialCheckpointProofCommitment).toBeUndefined();
        }
    });

    it.each([
      [BUNDLE_ENV, './proof/bundle.json'],
      [COMMITMENT_ENV, COMMITMENT],
      // 格式不合的值同樣算已設定。
      [COMMITMENT_ENV, 'not-a-commitment'],
    ])('環境變數 %s 有值時拒絕，訊息說明不得設定而且不含變數內容', (name, value) => {
      const failure = expectRejected(
        { ...generationOneEnv, [name]: value },
        undefined,
        name,
        '不得設定',
      );
      expect(failure.message).not.toContain(value);
    });

    it.each([
      [BUNDLE_ENV, `${BUNDLE_YAML}: ./proof/bundle.json`],
      [BUNDLE_ENV, `${BUNDLE_YAML}: "   "`],
      [BUNDLE_ENV, `${BUNDLE_YAML}: 7`],
      [BUNDLE_ENV, `${BUNDLE_YAML}: false`],
      [BUNDLE_ENV, `${BUNDLE_YAML}: []`],
      [COMMITMENT_ENV, `${COMMITMENT_YAML}: "${COMMITMENT}"`],
      [COMMITMENT_ENV, `${COMMITMENT_YAML}: " "`],
      [COMMITMENT_ENV, `${COMMITMENT_YAML}: 0`],
      [COMMITMENT_ENV, `${COMMITMENT_YAML}: false`],
      [COMMITMENT_ENV, `${COMMITMENT_YAML}: {}`],
    ])('%s 對應的 yaml 鍵寫成「%s」時算已設定而被拒絕', (name, line) => {
      expectRejected(generationOneEnv, yamlOf(line), name, '不得設定');
    });

    it.each(UNSET_ENV)(
      'GENESIS_TIMESTAMP 的環境變數為 %j、yaml 也沒有值時照必填拒絕',
      (envValue) => {
        for (const line of unsetYamlLines('genesis_timestamp'))
          expectRejected(
            { ...generationOneEnv, GENESIS_TIMESTAMP: envValue },
            line === null ? undefined : yamlOf(line),
            'GENESIS_TIMESTAMP',
            '為必填正整數',
          );
      },
    );

    it('GENESIS_TIMESTAMP 只寫在 yaml 時採用 yaml 的值', () => {
      const config = loadConfig(
        { ...generationOneEnv, GENESIS_TIMESTAMP: ' ' },
        yamlOf('genesis_timestamp: 1785168000001'),
      );
      expect(config.genesisTimestamp).toBe(1785168000001);
    });
  });

  describe.each(['2', '3', String(Number.MAX_SAFE_INTEGER)])('世代 %s', (generation) => {
    const rootEnv = { ...rebirthRootEnv, LEDGER_CHAIN_GENERATION: generation };
    const fullEnv = { ...rebirthEnv, LEDGER_CHAIN_GENERATION: generation };

    it('兩項來源檢查點證明設定都有值、GENESIS_TIMESTAMP 未設定時通過，設定不帶 genesisTimestamp', () => {
      const config = loadConfig(fullEnv);
      expect(config.ledgerChainGeneration).toBe(Number(generation));
      expect(config.ledgerInitialCheckpointBundlePath).toBe('./proof/bundle.json');
      expect(config.ledgerInitialCheckpointProofCommitment).toBe(COMMITMENT);
      expect(config.genesisTimestamp).toBeUndefined();
      expect('genesisTimestamp' in config).toBe(false);
    });

    it('GENESIS_TIMESTAMP 的每一種未設定寫法（env 與 yaml 的各種組合）都通過', () => {
      for (const envValue of UNSET_ENV)
        for (const line of unsetYamlLines('genesis_timestamp')) {
          const yamlPath = line === null ? undefined : yamlOf(line);
          const config = loadConfig({ ...fullEnv, GENESIS_TIMESTAMP: envValue }, yamlPath);
          expect(config.genesisTimestamp).toBeUndefined();
        }
    });

    it.each(['1785168000000', '0', 'yesterday'])(
      '環境變數 GENESIS_TIMESTAMP 為 %s 時拒絕，訊息說明不得設定',
      (value) => {
        expectRejected(
          { ...fullEnv, GENESIS_TIMESTAMP: value },
          undefined,
          'GENESIS_TIMESTAMP',
          '不得設定',
        );
      },
    );

    it.each([
      'genesis_timestamp: 1785168000000',
      'genesis_timestamp: "1785168000000"',
      'genesis_timestamp: 0',
      'genesis_timestamp: false',
      'genesis_timestamp: " "',
    ])('yaml 寫成「%s」時 GENESIS_TIMESTAMP 算已設定而被拒絕', (line) => {
      expectRejected(fullEnv, yamlOf(line), 'GENESIS_TIMESTAMP', '不得設定');
    });

    it.each([
      [BUNDLE_ENV, BUNDLE_YAML],
      [COMMITMENT_ENV, COMMITMENT_YAML],
    ])('%s 的每一種未設定寫法（env 與 yaml 的各種組合）都照必填拒絕', (envName, yamlKey) => {
      for (const envValue of UNSET_ENV)
        for (const line of unsetYamlLines(yamlKey))
          expectRejected(
            { ...fullEnv, [envName]: envValue },
            line === null ? undefined : yamlOf(line),
            envName,
            '為必填',
          );
    });

    it('兩項來源檢查點證明設定只寫在 yaml 時採用 yaml 的值，字串去除前後空白', () => {
      const config = loadConfig(
        rootEnv,
        yamlOf(
          `${BUNDLE_YAML}: "  ./from-yaml/bundle.json "`,
          `${COMMITMENT_YAML}: " ${COMMITMENT} "`,
        ),
      );
      expect(config.ledgerInitialCheckpointBundlePath).toBe('./from-yaml/bundle.json');
      expect(config.ledgerInitialCheckpointProofCommitment).toBe(COMMITMENT);
    });

    it('一項寫在環境變數、另一項寫在 yaml 時各取有值的那一處', () => {
      const config = loadConfig(
        { ...rootEnv, [BUNDLE_ENV]: '  /srv/proof/bundle.json  ' },
        yamlOf(`${COMMITMENT_YAML}: '${COMMITMENT}'`),
      );
      expect(config.ledgerInitialCheckpointBundlePath).toBe('/srv/proof/bundle.json');
      expect(config.ledgerInitialCheckpointProofCommitment).toBe(COMMITMENT);
    });

    it('環境變數與 yaml 都有值時取環境變數；環境變數為空白時取 yaml', () => {
      const yamlPath = yamlOf(
        `${BUNDLE_YAML}: ./from-yaml/bundle.json`,
        `${COMMITMENT_YAML}: "${OTHER_COMMITMENT}"`,
      );
      const fromEnv = loadConfig(fullEnv, yamlPath);
      expect(fromEnv.ledgerInitialCheckpointBundlePath).toBe('./proof/bundle.json');
      expect(fromEnv.ledgerInitialCheckpointProofCommitment).toBe(COMMITMENT);
      const fromYaml = loadConfig(
        { ...fullEnv, [BUNDLE_ENV]: ' ', [COMMITMENT_ENV]: '' },
        yamlPath,
      );
      expect(fromYaml.ledgerInitialCheckpointBundlePath).toBe('./from-yaml/bundle.json');
      expect(fromYaml.ledgerInitialCheckpointProofCommitment).toBe(OTHER_COMMITMENT);
    });

    it('bundle 路徑原樣保留：相對路徑不在設定載入時換算，也不檢查檔案是否存在', () => {
      const config = loadConfig({ ...fullEnv, [BUNDLE_ENV]: 'relative/absent-bundle.json' });
      expect(config.ledgerInitialCheckpointBundlePath).toBe('relative/absent-bundle.json');
    });

    it.each([
      ['少一個字元', 'a'.repeat(63)],
      ['多一個字元', 'a'.repeat(65)],
      ['含大寫', `${'a'.repeat(63)}A`],
      ['含非十六進位字元', `${'a'.repeat(63)}g`],
      ['帶 0x 前綴', `0x${'a'.repeat(62)}`],
      ['中間有空白', `${'a'.repeat(32)} ${'a'.repeat(31)}`],
      ['結尾多一行', `${'a'.repeat(64)}\n${'b'.repeat(64)}`],
    ])('commitment %s 時拒絕（環境變數與 yaml 都一樣），訊息不含變數內容', (_title, value) => {
      const fromEnv = expectRejected(
        { ...fullEnv, [COMMITMENT_ENV]: value },
        undefined,
        COMMITMENT_ENV,
        '不合法',
      );
      expect(fromEnv.message).toContain('64 個小寫十六進位字元');
      expect(fromEnv.message).not.toContain(value);
      const fromYaml = expectRejected(
        { ...fullEnv, [COMMITMENT_ENV]: undefined },
        yamlOf(`${COMMITMENT_YAML}: ${JSON.stringify(value)}`),
        COMMITMENT_ENV,
        '不合法',
      );
      expect(fromYaml.message).not.toContain(value);
    });

    it('環境變數的 commitment 格式不合時不退回 yaml 的合法值', () => {
      expectRejected(
        { ...fullEnv, [COMMITMENT_ENV]: 'not-a-commitment' },
        yamlOf(`${COMMITMENT_YAML}: "${COMMITMENT}"`),
        COMMITMENT_ENV,
        '不合法',
      );
    });

    it.each([
      // 全由數字組成而沒有加引號：yaml 把它讀成數字。
      [`${COMMITMENT_YAML}: ${'1'.repeat(64)}`],
      [`${COMMITMENT_YAML}: 1e3`],
      [`${COMMITMENT_YAML}: true`],
      [`${COMMITMENT_YAML}: ["${COMMITMENT}"]`],
      [`${COMMITMENT_YAML}: { value: "${COMMITMENT}" }`],
      [`${COMMITMENT_YAML}: "   "`],
    ])(
      'yaml 的 commitment 寫成「%s」（不是字串，或只有空白）時拒絕，訊息要求加引號的字串',
      (line) => {
        const failure = expectRejected(
          { ...fullEnv, [COMMITMENT_ENV]: undefined },
          yamlOf(line),
          COMMITMENT_ENV,
          '不合法',
        );
        expect(failure.message).toContain(`yaml ${COMMITMENT_YAML} 必須是加引號的非空字串`);
      },
    );

    it.each([
      [`${BUNDLE_YAML}: 7`],
      [`${BUNDLE_YAML}: true`],
      [`${BUNDLE_YAML}: [a.json]`],
      [`${BUNDLE_YAML}: "  "`],
    ])('yaml 的 bundle 路徑寫成「%s」（不是字串，或只有空白）時拒絕', (line) => {
      const failure = expectRejected(
        { ...fullEnv, [BUNDLE_ENV]: undefined },
        yamlOf(line),
        BUNDLE_ENV,
        '不合法',
      );
      expect(failure.message).toContain(`yaml ${BUNDLE_YAML} 必須是加引號的非空字串`);
    });

    it('環境變數有值時不讀 yaml 的同一項：yaml 那一項不是字串也照環境變數的值通過', () => {
      const config = loadConfig(
        fullEnv,
        yamlOf(`${BUNDLE_YAML}: 7`, `${COMMITMENT_YAML}: ${'1'.repeat(64)}`),
      );
      expect(config.ledgerInitialCheckpointBundlePath).toBe('./proof/bundle.json');
      expect(config.ledgerInitialCheckpointProofCommitment).toBe(COMMITMENT);
    });

    it('三項都不符時先回報 GENESIS_TIMESTAMP，其次 bundle 路徑，再其次 commitment', () => {
      expectRejected(
        { ...rootEnv, GENESIS_TIMESTAMP: '1785168000000' },
        undefined,
        'GENESIS_TIMESTAMP',
        '不得設定',
      );
      expectRejected(rootEnv, undefined, BUNDLE_ENV, '為必填');
      expectRejected({ ...rootEnv, [BUNDLE_ENV]: './b.json' }, undefined, COMMITMENT_ENV, '為必填');
    });
  });

  it('世代本身不合法時回報世代，不回報其餘三項', () => {
    expectRejected(
      { ...rebirthEnv, LEDGER_CHAIN_GENERATION: '0', GENESIS_TIMESTAMP: '1785168000000' },
      undefined,
      'LEDGER_CHAIN_GENERATION',
      '為必填正整數',
    );
  });

  it('世代寫在 yaml 時同樣決定三個設定的必填與禁填', () => {
    const env = { ...rebirthEnv, LEDGER_CHAIN_GENERATION: undefined };
    expect(loadConfig(env, yamlOf('ledger_chain_generation: 2')).genesisTimestamp).toBeUndefined();
    expectRejected(env, yamlOf('ledger_chain_generation: 1'), 'GENESIS_TIMESTAMP', '為必填正整數');
    expectRejected(
      { ...env, GENESIS_TIMESTAMP: '1785168000000' },
      yamlOf('ledger_chain_generation: 1'),
      BUNDLE_ENV,
      '不得設定',
    );
  });
});
