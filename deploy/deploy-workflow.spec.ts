import { spawnSync } from 'node:child_process';
import { cpSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml, parseAllDocuments } from 'yaml';
import { loadConfig } from '../config/load';
import { Protocol } from '../core';
import { LEDGER_SYNC_SUPERVISOR_INTERVAL_MS, REBASE_ATTEMPT_MIN_INTERVAL_MS } from '../node';
import { ERROR_BODY_MAX_CHARS } from '../pinning';
import { RECONCILE_RETRY_BASE_MS, RECONCILE_RETRY_MAX_MS } from '../subscriber';
import { createTestScratchDir } from '../scripts/test-scratch.test-support';

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const workflow = read('../.github/workflows/deploy.yml');
const manifest = read('./k8s/deployment.yaml');
const compose = read('./docker/docker-compose.yml');
const configExample = read('../config/config.example.yaml');
const readme = read('../README.md');

describe('operator deploy workflow', () => {
  it('is dispatch-only, opt-in gated and SHA-pinned', () => {
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).not.toMatch(/^\s*push:/mu);
    expect(workflow).toContain("vars.DEPLOY_ENABLED == 'true'");
    for (const use of workflow.matchAll(/uses:\s*([^\s#]+)/gu))
      expect(use[1]).toMatch(/@[0-9a-f]{40}$/u);
  });

  it('fails closed, renders every public placeholder, uses Kubernetes secrets and rolls back', () => {
    for (const key of [
      'KUBE_CONFIG',
      'CLUSTER_SECRET',
      'LEDGER_DB_ADDRESS',
      'GENESIS_TIMESTAMP',
      'GOVERNANCE_SIGNERS',
      'LEDGER_NETWORK_LABEL',
      'LEDGER_CHAIN_GENERATION',
      'AUTHORIZED_SIGNERS',
      'DOMAIN',
    ])
      expect(workflow).toContain(key);
    expect(workflow).toContain('kubectl create secret generic open4wd-pinning-secrets');
    expect(workflow).toContain('invalid CORS_ALLOWED_ORIGINS');
    expect(workflow).toContain("os.environ['LEDGER_DB_ADDRESS'], 'LEDGER_DB_ADDRESS'");
    expect(workflow).toContain("genesis_timestamp, 'GENESIS_TIMESTAMP')");
    expect(workflow).toContain('CLUSTER_SECRET must contain at least 32 characters');
    expect(workflow).toContain('kubectl wait --for=condition=Ready certificate/open4wd-pinning');
    expect(workflow).toContain('scripts/smoke.ts --strict');
    expect(workflow).toContain('waiting for ingress propagation');
    expect(workflow).toContain('kubectl rollout undo deployment/open4wd-pinning');
  });

  it('requires, validates and renders the ledger trust root', () => {
    expect(workflow).toContain('"${LEDGER_NETWORK_LABEL:?}" "${LEDGER_CHAIN_GENERATION:?}"');
    expect(workflow).toContain(
      "require(r'[a-z0-9][a-z0-9-]{0,31}', os.environ['LEDGER_NETWORK_LABEL'], 'LEDGER_NETWORK_LABEL')",
    );
    expect(workflow).toContain(
      "require(r'[1-9][0-9]{0,15}', os.environ['LEDGER_CHAIN_GENERATION'], 'LEDGER_CHAIN_GENERATION')",
    );
    expect(workflow).toContain(
      "('REPLACE_LEDGER_NETWORK_LABEL', 'LEDGER_NETWORK_LABEL', os.environ['LEDGER_NETWORK_LABEL']),",
    );
    expect(workflow).toContain(
      "('REPLACE_LEDGER_CHAIN_GENERATION', 'LEDGER_CHAIN_GENERATION', os.environ['LEDGER_CHAIN_GENERATION']),",
    );
    // 算出的位址必須等於設定的位址：渲染前以 repo 自帶的指令核對。
    expect(workflow).toContain('pnpm --silent ledger:address');
    expect(workflow).toContain('LEDGER_DB_ADDRESS does not match the ledger trust root');
  });

  it('requires, validates and renders the bootstrap sources', () => {
    // fail-closed 與渲染兩個步驟都由 repository variable 取值；缺值時在渲染前就停下。
    expect(workflow.match(/^\s+BOOTSTRAP: \$\{\{ vars\.BOOTSTRAP \}\}$/gmu)).toHaveLength(2);
    expect(workflow).toMatch(/^\s+: "\$\{BOOTSTRAP:\?\}"$/mu);
    expect(workflow).toContain(
      "require(rf'{multiaddr}(?:,{multiaddr})*', os.environ['BOOTSTRAP'], 'BOOTSTRAP')",
    );
    expect(workflow).toContain("('REPLACE_BOOTSTRAP', 'BOOTSTRAP', os.environ['BOOTSTRAP']),");

    const multiaddr = workflow.match(/^\s+multiaddr = r'([^']+)'$/mu)?.[1];
    expect(multiaddr).toBeDefined();
    const accepted = new RegExp(`^${multiaddr}(?:,${multiaddr})*$`, 'u');
    for (const value of [
      '/dns4/signer.example.org/tcp/443/wss/p2p/12D3KooWExampleA',
      '/ip4/10.0.0.1/tcp/4001/ws/p2p/12D3KooWExampleA,/dns4/b.example.org/tcp/443/wss/p2p/12D3KooWExampleB',
      '/ip6/2001:db8::1/tcp/4001/ws/p2p/12D3KooWExampleA',
    ])
      expect(accepted.test(value), value).toBe(true);
    for (const value of [
      '',
      '/dns4/signer.example.org/tcp/443/wss',
      'dns4/signer.example.org/tcp/443/wss/p2p/12D3KooWExampleA',
      '/p2p/12D3KooWExampleA',
      '/dns4/a.example.org/tcp/443/wss/p2p/12D3KooWExampleA,',
      '/dns4/a.example.org/tcp/443/wss/p2p/12D3KooWExampleA, /dns4/b.example.org/tcp/443/wss/p2p/12D3KooWExampleB',
      "/dns4/a.example.org'/tcp/443/wss/p2p/12D3KooWExampleA",
      '/dns4/a.example.org/tcp/443/wss/p2p/12D3KooWExampleA\n            - name: INJECTED',
    ])
      expect(accepted.test(value), JSON.stringify(value)).toBe(false);
  });

  it('renders every placeholder the Kubernetes manifests carry', () => {
    const rendered = new Set(
      [...workflow.matchAll(/^\s+\('(REPLACE_[A-Z0-9_]+)', '[A-Z0-9_]+', /gmu)].map(
        (match) => match[1],
      ),
    );
    const carried = new Set(manifest.match(/REPLACE_[A-Z0-9_]+/gu));
    expect(carried.has('REPLACE_BOOTSTRAP')).toBe(true);
    for (const placeholder of carried) expect(rendered.has(placeholder), placeholder).toBe(true);
  });
});

describe('deployment templates carry the ledger trust root', () => {
  it('Kubernetes manifest passes the trust-root settings every generation requires to the app container', () => {
    expect(manifest).toMatch(/- name: GOVERNANCE_SIGNERS\n\s+value: REPLACE_GOVERNANCE_SIGNERS\n/u);
    expect(manifest).toMatch(
      /- name: LEDGER_NETWORK_LABEL\n\s+value: REPLACE_LEDGER_NETWORK_LABEL\n/u,
    );
    expect(manifest).toMatch(
      /- name: LEDGER_CHAIN_GENERATION\n\s+value: 'REPLACE_LEDGER_CHAIN_GENERATION'\n/u,
    );
  });

  it('Kubernetes manifest passes the bootstrap sources to the app container', () => {
    const appContainer = manifest.slice(
      manifest.indexOf('        - name: app'),
      manifest.indexOf('        - name: kubo'),
    );
    expect(appContainer).toMatch(/- name: BOOTSTRAP\n\s+value: 'REPLACE_BOOTSTRAP'\n/u);
  });

  it('templates describe the address command as reading environment variables or flags', () => {
    for (const template of [manifest, configExample]) {
      expect(template).toContain('pnpm --silent ledger:address');
      expect(template).toMatch(
        /GOVERNANCE_SIGNERS=\S+ LEDGER_NETWORK_LABEL=\S+ LEDGER_CHAIN_GENERATION=\S+ pnpm/u,
      );
      expect(template.replace(/\s+|^\s*# /gmu, '')).toMatch(
        /世代大於1時另加LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT：/u,
      );
    }
    expect(manifest).toContain('不讀 config.yaml');
    expect(configExample).toContain('該指令不讀本檔');
  });

  it('Docker Compose forwards the trust-root and bootstrap environment overrides', () => {
    for (const key of [
      'GOVERNANCE_SIGNERS',
      'LEDGER_NETWORK_LABEL',
      'LEDGER_CHAIN_GENERATION',
      'BOOTSTRAP',
    ])
      expect(compose).toMatch(new RegExp(`^\\s+- ${key}$`, 'mu'));
  });

  it('templates refer only to README sections and files that exist', () => {
    const headings = [...readme.matchAll(/^#{2,3} (.+)$/gmu)].map((match) => match[1]);
    const templates = [manifest, compose, read('./k8s/pvc.yaml')];
    const references = templates.flatMap((template) =>
      [...template.matchAll(/README「([^」]+)」/gu)].map((match) => match[1]),
    );
    expect(references.length).toBeGreaterThan(0);
    for (const reference of references) expect(headings).toContain(reference);
    expect(manifest).toContain('deploy/sizing/README.md');
    expect(read('./sizing/README.md').length).toBeGreaterThan(0);
  });

  it('config example documents every required ledger setting', () => {
    for (const key of [
      'ledger_db_address',
      'genesis_timestamp',
      'governance_signers',
      'ledger_network_label',
      'ledger_chain_generation',
    ])
      expect(configExample).toMatch(new RegExp(`^${key}:`, 'mu'));
    for (const env of ['LEDGER_NETWORK_LABEL', 'LEDGER_CHAIN_GENERATION', 'GOVERNANCE_SIGNERS'])
      expect(configExample).toContain(`env: ${env}`);
    expect(configExample).toMatch(/^bootstrap:/mu);
    const exampleText = configExample.replace(/\s+|^# /gmu, '');
    expect(exampleText).toContain(
      '世代1時genesis_timestamp必填、下面兩項來源檢查點證明的設定不得設定；世代大於1時相反',
    );
    expect(exampleText).toContain('對應不符時服務在建立資料目錄之前以結束碼3（設定錯誤）結束');
    for (const [key, env] of [
      ['ledger_initial_checkpoint_bundle_path', 'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH'],
      ['ledger_initial_checkpoint_proof_commitment', 'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT'],
    ]) {
      // 範例預設是世代 1 的設定：這兩個鍵以註解列出，不是生效的設定。
      expect(configExample).toMatch(new RegExp(`^# ${key}: `, 'mu'));
      expect(configExample).not.toMatch(new RegExp(`^${key}:`, 'mu'));
      expect(configExample).toContain(`env: ${env}`);
    }
    expect(exampleText).toContain('ledger-initial-checkpoint-commitment-mismatch');
    expect(exampleText).toContain(
      '並加上引號（看起來像數字的值，例如全由數字組成或數字之間夾一個e的值，不加引號會被讀成數字而被拒絕）',
    );
    expect(exampleText).toContain(
      '鏈重生（genesisMode為rebirth）的receipt也有genesisTimestamp一欄，它記的是ceremony的時間，不適用於本欄',
    );
    expect(configExample).toContain('env: BOOTSTRAP，');
    expect(configExample).toContain('/p2p/<PeerId>');
  });

  it('README states the bring-up order and the manual resync command', () => {
    const section = readme.slice(readme.indexOf('## 帳本信任根與上線順序'));
    const order = ['pnpm ledger:genesis', '治理簽署工具以創世起步', '以簽章鏈啟動'].map((marker) =>
      section.indexOf(marker),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(readme).toContain('pnpm --silent ledger:address');
    expect(readme).toContain('pnpm ledger:resync -- --confirm "resync <chainId>"');
    expect(readme).toContain('ledger-resync-required');
    for (const key of ['LEDGER_NETWORK_LABEL', 'LEDGER_CHAIN_GENERATION', 'GOVERNANCE_SIGNERS'])
      expect(readme).toContain(key);
    expect(section).toContain('`BOOTSTRAP`');
    expect(section).toContain('/p2p/<PeerId>');
  });

  it('README states the exit codes and how a container deployment behaves on resync-required', () => {
    const section = readme.slice(readme.indexOf('### 結束碼'), readme.indexOf('## 架構'));
    for (const row of [
      /^\| 1 +\| 一般失敗/mu,
      /^\| 3 +\| 設定錯誤/mu,
      /^\| 4 +\| 本機帳本資料必須清空/mu,
    ])
      expect(section).toMatch(row);
    for (const code of [
      'ledger-data-dir-in-use',
      'ledger-data-undetermined',
      'ledger-address-uncomputable',
      'ledger-trust-root-mismatch',
      'ledger-initial-checkpoint-bundle-invalid',
      'ledger-initial-checkpoint-commitment-mismatch',
      'ledger-initial-checkpoint-signers-mismatch',
      'ledger-initial-checkpoint-target-mismatch',
      'ledger-chain-generation-proof-mismatch',
      'ledger-data-other-chain',
    ])
      expect(section).toContain(code);
    expect(section).toContain('以結束碼\n4 結束');
    expect(section).toContain('會重新啟動容器');
    expect(section).toContain('不清除資料');
    const text = section.replace(/\s+/gu, '');
    // 另一條帳本：兩個判定時機都寫明這次啟動有沒有動到資料目錄。
    expect(text).toContain('這次啟動沒有在資料目錄建立或改動任何檔案');
    expect(text).toContain('這時資料目錄的儲存已經開啟過');
    // 重新同步指令留下其他帳本的檢查點庫，並區分檢查點庫開不起來的兩種原因。
    expect(text).toContain('指令列出它們的路徑，不清除');
    expect(text).toContain('鎖被另一個行程持有');
    // Kubernetes 暫改指令的退路；指令裡的 Deployment 名稱與容器位置要與範本一致。
    expect(section).toContain('"op":"remove","path":"/spec/template/spec/containers/0/command"');
    expect(section).toContain('kubectl rollout undo deployment/open4wd-pinning');
    expect(manifest).toMatch(/kind: Deployment\nmetadata:\n {2}name: open4wd-pinning\n/u);
    expect(manifest).toMatch(/containers:\n\s+- name: app\n/u);
  });

  it('README lists the configuration errors that end the service before it creates anything', () => {
    const section = readme.slice(
      readme.indexOf('## 帳本信任根與上線順序'),
      readme.indexOf('新網路的上線順序'),
    );
    expect(section).toContain('以結束碼 3 結束');
    for (const key of [
      'LISTEN_WS',
      'BOOTSTRAP',
      'BOOTSTRAP_PEER_PRIVKEY',
      'DATA_DIR',
      'CLUSTER_API_URL',
      'KUBO_API_URL',
    ])
      expect(section).toContain(`\`${key}\``);
    const text = section.replace(/\s+/gu, '');
    for (const key of [
      'GENESIS_TIMESTAMP',
      'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH',
      'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT',
    ])
      expect(section).toContain(`\`${key}\``);
    // 世代與三個設定的對應表：世代 1 與大於 1 各一列。
    expect(section).toMatch(/^\| 1 +\| 必填 +\| 不得設定 +\| 不得設定 +\|$/mu);
    expect(section).toMatch(/^\| 大於 1 +\| 不得設定 +\| 必填 +\| 必填 +\|$/mu);
    expect(text).toContain('服務以同一份證明的起始狀態為起算點經簽章鏈啟動');
    for (const code of [
      'ledger-initial-checkpoint-bundle-invalid',
      'ledger-initial-checkpoint-commitment-mismatch',
      'ledger-initial-checkpoint-signers-mismatch',
      'ledger-initial-checkpoint-target-mismatch',
    ])
      expect(section).toContain(`\`${code}\``);
    expect(text).toContain('這幾項判定不檢視資料目錄，資料目錄已有內容時逐檔維持原狀');
    expect(text).toContain(
      '鏈重生的receipt也有`genesisTimestamp`一欄，它記的是ceremony的時間，不適用於服務設定',
    );
    expect(text).toContain('位址與信任根不符時先回報位址不符');
    expect(text).toContain('名單是空的也照樣印出位址');
  });

  it('README states the sync and retry cadence with the values the service uses', () => {
    const text = readme
      .slice(readme.indexOf('新網路的上線順序'), readme.indexOf('### 結束碼'))
      .replace(/\s+/gu, '');
    expect(text).toContain(
      '同步監看每5分鐘與對等節點比對一次最新檢查點，服務每60秒讀一次監看的狀態；發現落後10分鐘後仍未追上時，服務以本機最新一代為起點重新啟動到較新的一代，兩次之間至少相隔30分鐘',
    );
    expect(Protocol.ledger.CHECKPOINT_SYNC_REQUERY_INTERVAL_MS).toBe(5 * 60_000);
    expect(Protocol.ledger.CHECKPOINT_SYNC_BEHIND_GRACE_MS).toBe(10 * 60_000);
    expect(LEDGER_SYNC_SUPERVISOR_INTERVAL_MS).toBe(60_000);
    expect(REBASE_ATTEMPT_MIN_INTERVAL_MS).toBe(30 * 60_000);
    expect(text).toContain('間隔由2秒起每次加倍、上限60秒');
    expect(text).toContain('沒有次數上限');
    // Cluster 尚未就緒時啟動：配額帳由恢復動作與每一次嘗試開始前的重建恢復，期間新的 pin 不收、
    // unpin 照常。
    expect(text).toContain(
      '一是與檢查點無關的恢復動作，間隔由2秒起每次加倍、上限60秒，成功即停；二是上述這一步的每一次嘗試開始前',
    );
    expect(text).toContain('不需要檢查點也不需要重新啟動服務');
    expect(text).toContain('unpin不經配額檢查，照常送往Cluster');
    expect(text).toContain('黑名單、retired與過期冷分區的unpin照常進行');
    expect(text).toContain('`accepting_pins`為`false`');
    expect(text).toContain('只留開頭300字元進記錄');
    expect(ERROR_BODY_MAX_CHARS).toBe(300);
    expect(text).toContain('原因不變時每次重試只有那一行摘要');
    expect([RECONCILE_RETRY_BASE_MS, RECONCILE_RETRY_MAX_MS]).toEqual([2_000, 60_000]);
  });
});

/** 系統上可用的 Python 3 指令；deploy workflow 的渲染步驟以 python3 執行同一段程式。 */
function pythonCommand(): string {
  for (const command of ['python3', 'python']) {
    const probe = spawnSync(command, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0 && /Python 3\./u.test(`${probe.stdout}${probe.stderr}`)) return command;
  }
  throw new Error('這組測試需要 Python 3（python3 或 python）來執行 deploy workflow 的渲染步驟');
}

/** deploy workflow 渲染步驟裡的那段 Python 程式（去掉 yaml 的縮排）。 */
function renderScript(): string {
  const body = /python3 - <<'PY'\n([\s\S]*?)\n {10}PY\n/u.exec(workflow)?.[1];
  if (body === undefined) throw new Error('deploy workflow 沒有渲染步驟的 Python 程式');
  return body.replace(/^ {10}/gmu, '');
}

const COMMITMENT = `${'0123456789abcdef'.repeat(4)}`;
const DIGITS_ONLY_COMMITMENT = '1'.repeat(64);

const BUNDLE_URL =
  'https://github.com/xjustloveux/open-4wd/releases/download/v2.0.0/initial-checkpoint-bundle.json';

/** fail-closed 與渲染步驟用到的環境變數：世代 1 的合法值。 */
const generationOneEnv: Record<string, string> = {
  IMAGE_OWNER: 'Example-Owner',
  IMAGE_TAG: 'v1.2.3',
  LEDGER_DB_ADDRESS: '/orbitdb/zdpuExampleLedgerAddress',
  GENESIS_TIMESTAMP: '1785168000000',
  GOVERNANCE_SIGNERS: '12D3KooWExampleA',
  LEDGER_NETWORK_LABEL: 'open4wd-test',
  LEDGER_CHAIN_GENERATION: '1',
  LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: '',
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: '',
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256: '',
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: '',
  BOOTSTRAP: '/dns4/signer.example.org/tcp/443/wss/p2p/12D3KooWExampleA',
  AUTHORIZED_SIGNERS: '12D3KooWExampleB',
  CORS_ALLOWED_ORIGINS: '',
  DOMAIN: 'pin.example.org',
  DMCA_ENABLE: 'false',
};

/** 世代大於 1 的合法值。 */
const rebirthEnv = (generation: string): Record<string, string> => ({
  ...generationOneEnv,
  LEDGER_CHAIN_GENERATION: generation,
  GENESIS_TIMESTAMP: '',
  LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: COMMITMENT,
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: BUNDLE_URL,
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256: 'd'.repeat(64),
  LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: '4096',
});

interface RenderResult {
  readonly status: number | null;
  readonly stderr: string;
  /** 渲染後的範本目錄。 */
  readonly root: string;
}

describe('deploy workflow 的渲染步驟依世代渲染設定', () => {
  const scratchDirs: string[] = [];
  afterEach(() => {
    while (scratchDirs.length > 0)
      rmSync(scratchDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  });

  /** 與 workflow 相同：把 deploy/k8s 複製到 checkout 之外，再執行渲染步驟的程式。 */
  function render(env: Record<string, string>): RenderResult {
    const scratch = createTestScratchDir('o4wd-deploy-render');
    scratchDirs.push(scratch);
    const root = join(scratch, 'open4wd-pinning-k8s');
    cpSync(fileURLToPath(new URL('./k8s', import.meta.url)), root, { recursive: true });
    const run = spawnSync(pythonCommand(), ['-'], {
      input: renderScript(),
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        SystemRoot: process.env['SystemRoot'],
        PYTHONUTF8: '1',
        RUNNER_TEMP: scratch,
        ...env,
      },
    });
    return { status: run.status, stderr: run.stderr, root };
  }

  /** 渲染後一個容器的環境變數：名稱對應 value（沒有 value 的項目略過）。 */
  function containerEnvOf(
    root: string,
    group: 'initContainers' | 'containers',
    container: string,
  ): Map<string, unknown> {
    const documents = parseAllDocuments(readFileSync(join(root, 'deployment.yaml'), 'utf8')).map(
      (document) => document.toJS() as Record<string, unknown>,
    );
    const deployment = documents.find((document) => document['kind'] === 'Deployment') as {
      spec: {
        template: {
          spec: Record<typeof group, { name: string; env: Record<string, unknown>[] }[]>;
        };
      };
    };
    const { env } = deployment.spec.template.spec[group].find(({ name }) => name === container)!;
    return new Map(
      env
        .filter((entry) => 'value' in entry)
        .map((entry) => [String(entry['name']), entry['value']]),
    );
  }

  const appEnvOf = (root: string): Map<string, unknown> =>
    containerEnvOf(root, 'containers', 'app');
  /** 渲染後一次性下載讀的網址、SHA-256 與大小。 */
  const downloadOf = (root: string): unknown[] => {
    const env = containerEnvOf(root, 'initContainers', 'initial-checkpoint-bundle');
    return ['URL', 'SHA256', 'BYTES'].map((name) =>
      env.get(`LEDGER_INITIAL_CHECKPOINT_BUNDLE_${name}`),
    );
  };

  /** 渲染後的範本目錄裡還留著佔位字串的 yaml 檔。 */
  function unrenderedFiles(root: string): string[] {
    return readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
      (name) =>
        name.endsWith('.yaml') && readFileSync(join(root, name), 'utf8').includes('REPLACE_'),
    );
  }

  it('世代 1：GENESIS_TIMESTAMP 渲染成設定的值，來源檢查點證明的各項渲染成空字串，沒有留下任何佔位字串', () => {
    const result = render(generationOneEnv);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const env = appEnvOf(result.root);
    expect(env.get('LEDGER_CHAIN_GENERATION')).toBe('1');
    expect(env.get('GENESIS_TIMESTAMP')).toBe('1785168000000');
    expect(env.get('LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH')).toBe('');
    expect(env.get('LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT')).toBe('');
    expect(downloadOf(result.root)).toEqual(['', '', '']);
    // 資料目錄依帳本分成子目錄，案卷在共用的位置。
    expect(env.get('DATA_DIR')).toBe('/app/data/chains/zdpuExampleLedgerAddress');
    expect(env.get('DMCA_NOTICE_STORE')).toBe('/app/data/dmca-notices');
    expect(unrenderedFiles(result.root)).toEqual([]);
    // 服務把空字串的環境變數當作未設定：渲染結果通過世代 1 的設定載入。
    const config = loadConfig({
      DATA_DIR: join(result.root, 'data'),
      ...Object.fromEntries(
        [...env].filter(
          ([name, value]) =>
            typeof value === 'string' && /^(LEDGER_|GENESIS_|GOVERNANCE_)/u.test(name),
        ),
      ),
    } as NodeJS.ProcessEnv);
    expect(config.genesisTimestamp).toBe(1785168000000);
    expect(config.ledgerInitialCheckpointBundlePath).toBeUndefined();
  });

  it.each(['2', '3', '9007199254740991'])(
    '世代 %s：GENESIS_TIMESTAMP 渲染成空字串，commitment 與下載的三項渲染成設定的值，沒有留下任何佔位字串',
    (generation) => {
      const result = render(rebirthEnv(generation));
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      const env = appEnvOf(result.root);
      expect(env.get('LEDGER_CHAIN_GENERATION')).toBe(generation);
      expect(env.get('GENESIS_TIMESTAMP')).toBe('');
      expect(env.get('LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH')).toBe(
        '/bundle/initial-checkpoint-bundle.json',
      );
      expect(env.get('LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT')).toBe(COMMITMENT);
      expect(downloadOf(result.root)).toEqual([BUNDLE_URL, 'd'.repeat(64), '4096']);
      expect(unrenderedFiles(result.root)).toEqual([]);
      // 渲染結果通過世代大於 1 的設定載入。
      const config = loadConfig({
        DATA_DIR: join(result.root, 'data'),
        ...Object.fromEntries(
          [...env].filter(
            ([name, value]) =>
              typeof value === 'string' && /^(LEDGER_|GENESIS_|GOVERNANCE_)/u.test(name),
          ),
        ),
      } as NodeJS.ProcessEnv);
      expect(config.genesisTimestamp).toBeUndefined();
      expect(config.ledgerInitialCheckpointProofCommitment).toBe(COMMITMENT);
    },
  );

  const withoutDownload = {
    ...rebirthEnv('2'),
    LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: '',
    LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256: '',
    LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: '',
  };

  it('REBIRTH_FOLLOW 為 off、世代 2：下載的三項為空時渲染成空字串，bundle 路徑與 commitment 照常渲染', () => {
    const result = render({ ...withoutDownload, REBIRTH_FOLLOW: 'off' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const env = appEnvOf(result.root);
    expect(env.get('LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH')).toBe(
      '/bundle/initial-checkpoint-bundle.json',
    );
    expect(env.get('LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT')).toBe(COMMITMENT);
    expect(downloadOf(result.root)).toEqual(['', '', '']);
    expect(unrenderedFiles(result.root)).toEqual([]);
  });

  it.each(['', 'on'])('REBIRTH_FOLLOW 為 %j、世代 2 而下載的三項為空：渲染步驟中止', (value) => {
    const result = render({ ...withoutDownload, REBIRTH_FOLLOW: value });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('invalid LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL');
  });

  it.each(['URL', 'SHA256', 'BYTES'])(
    'REBIRTH_FOLLOW 為 off、世代 2 而下載的 %s 有值：渲染步驟中止',
    (name) => {
      const result = render({
        ...withoutDownload,
        [`LEDGER_INITIAL_CHECKPOINT_BUNDLE_${name}`]: '1',
        REBIRTH_FOLLOW: 'off',
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('must not be set when REBIRTH_FOLLOW is off');
    },
  );

  it('全由數字組成的 commitment 渲染後仍是字串（範本裡的值加了引號）', () => {
    const result = render({
      ...rebirthEnv('2'),
      LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: DIGITS_ONLY_COMMITMENT,
    });
    expect(result.status).toBe(0);
    expect(appEnvOf(result.root).get('LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT')).toBe(
      DIGITS_ONLY_COMMITMENT,
    );
  });

  it.each([
    ...(
      [
        ['LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT', COMMITMENT],
        ['LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL', BUNDLE_URL],
        ['LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256', 'd'.repeat(64)],
        ['LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES', '4096'],
      ] as const
    ).map(([name, value]): [string, Record<string, string>, string] => [
      `世代 1 而 ${name} 有值`,
      { ...generationOneEnv, [name]: value },
      'must not be set when LEDGER_CHAIN_GENERATION is 1',
    ]),
    [
      '世代 1 而沒有 GENESIS_TIMESTAMP',
      { ...generationOneEnv, GENESIS_TIMESTAMP: '' },
      'invalid GENESIS_TIMESTAMP',
    ],
    [
      '世代 1 而 GENESIS_TIMESTAMP 不是正整數',
      { ...generationOneEnv, GENESIS_TIMESTAMP: '0' },
      'invalid GENESIS_TIMESTAMP',
    ],
    [
      '世代 2 而設定了 GENESIS_TIMESTAMP',
      { ...rebirthEnv('2'), GENESIS_TIMESTAMP: '1785168000000' },
      'GENESIS_TIMESTAMP must not be set when LEDGER_CHAIN_GENERATION is greater than 1',
    ],
    [
      '世代 2 而沒有 bundle 的 SHA-256',
      { ...rebirthEnv('2'), LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256: '' },
      'invalid LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256',
    ],
    [
      '世代 2 而 bundle 的大小是 0',
      { ...rebirthEnv('2'), LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES: '0' },
      'invalid LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES',
    ],
    [
      '帳本位址的最後一段含有斜線',
      { ...generationOneEnv, LEDGER_DB_ADDRESS: '/orbitdb/zdpuExample/other' },
      'invalid LEDGER_DB_ADDRESS',
    ],
    [
      '帳本位址的最後一段是上層目錄',
      { ...generationOneEnv, LEDGER_DB_ADDRESS: '/orbitdb/..' },
      'invalid LEDGER_DB_ADDRESS',
    ],
    [
      '世代 2 而沒有 commitment',
      { ...rebirthEnv('2'), LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: '' },
      'invalid LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT',
    ],
    [
      '世代 3 而設定了 GENESIS_TIMESTAMP',
      { ...rebirthEnv('3'), GENESIS_TIMESTAMP: '1785168000000' },
      'GENESIS_TIMESTAMP must not be set when LEDGER_CHAIN_GENERATION is greater than 1',
    ],
  ])('%s：渲染步驟中止並點名變數', (_title, env, expected) => {
    const result = render(env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(expected);
  });

  it.each([
    ['含大寫', `${'a'.repeat(63)}A`],
    ['少一個字元', 'a'.repeat(63)],
    ['多一個字元', 'a'.repeat(65)],
    ['含非十六進位字元', `${'a'.repeat(63)}g`],
    ['帶 0x 前綴', `0x${'a'.repeat(62)}`],
    ['結尾帶引號與另一個環境變數', `${'a'.repeat(64)}'\n            - name: INJECTED`],
  ])('世代 2 的 commitment %s：渲染步驟中止，訊息不含變數內容', (_title, value) => {
    const result = render({
      ...rebirthEnv('2'),
      LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: value,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('invalid LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT');
    expect(result.stderr).not.toContain(value);
  });

  it.each([
    ['是空字串', ''],
    ['不是 https', BUNDLE_URL.replace('https:', 'http:')],
    ['在另一個主機', BUNDLE_URL.replace('github.com', 'example.org')],
    ['屬於另一個 repository', BUNDLE_URL.replace('/open-4wd/', '/open-4wd-pinning/')],
    ['指向另一個檔名', BUNDLE_URL.replace('initial-checkpoint-bundle', 'other')],
    ['的標籤含有斜線', BUNDLE_URL.replace('v2.0.0', 'v2.0.0/x')],
    ['含單引號', BUNDLE_URL.replace('v2.0.0', "v2'.0.0")],
    [
      '含換行與另一個環境變數',
      `${BUNDLE_URL}'\n            - name: INJECTED\n              value: 'x`,
    ],
  ])('世代 2 的 bundle 網址%s：渲染步驟中止，訊息不含變數內容', (_title, value) => {
    const result = render({ ...rebirthEnv('2'), LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: value });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('invalid LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL');
    expect(result.stderr).not.toContain('INJECTED');
  });

  it('規格專案鏡像 Release 的 bundle 網址原樣渲染', () => {
    const value = BUNDLE_URL.replace('/open-4wd/', '/open-4wd-specs/').replace(
      'v2.0.0',
      'rebirth-v2.0.0',
    );
    const result = render({ ...rebirthEnv('2'), LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL: value });
    expect(result.status).toBe(0);
    expect(downloadOf(result.root)[0]).toBe(value);
  });

  // 格式檢查允許底線、會渲染進範本的變數：每一個都以能通過自己格式檢查的值試一次。
  it.each([
    [
      'LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL',
      BUNDLE_URL.replace('v2.0.0', 'REPLACE_WITH_DOMAIN'),
      rebirthEnv('2'),
    ],
    ['IMAGE_TAG', 'REPLACE_TAG', generationOneEnv],
    ['BOOTSTRAP', '/dns4/REPLACE_WITH_DOMAIN/tcp/443/wss/p2p/12D3KooWExampleA', generationOneEnv],
    ['CORS_ALLOWED_ORIGINS', 'https://REPLACE_X.example', generationOneEnv],
  ])(
    '%s 的值含有佔位字串的開頭 REPLACE_：渲染步驟中止並點名變數，不回顯值，不寫出部分渲染的範本',
    (name, value, base) => {
      const result = render({ ...base, [name]: value });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`invalid ${name}`);
      expect(result.stderr).not.toContain(value);
      // 中止發生在任何替換之前：範本原樣留著。
      expect(readFileSync(join(result.root, 'deployment.yaml'), 'utf8')).toBe(manifest);
    },
  );
});

/**
 * 可執行 deploy workflow 的 shell 步驟的 bash。Windows 上先試 Git for Windows 的 bash，再試 PATH 上的
 * bash；探測時確認傳入的環境變數在 bash 裡讀得到，讀不到的候選不採用。
 */
function bashCommand(): string {
  const candidates =
    process.platform === 'win32'
      ? [join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'), 'bash']
      : ['bash'];
  for (const command of candidates) {
    const probe = spawnSync(command, ['-c', 'printf %s "$O4WD_BASH_PROBE"'], {
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        SystemRoot: process.env['SystemRoot'],
        O4WD_BASH_PROBE: 'ok',
      },
    });
    if (probe.status === 0 && probe.stdout === 'ok') return command;
  }
  throw new Error('這組測試需要 bash 來執行 deploy workflow 的 fail-closed 步驟');
}

describe('deploy workflow 的 fail-closed 步驟以 bash 執行', () => {
  /** fail-closed 步驟的 shell 程式（去掉 yaml 的縮排）。 */
  function failClosedScript(): string {
    const step = workflow.slice(
      workflow.indexOf('- name: Fail closed on required settings'),
      workflow.indexOf('- name: Follow published ledger rebirths'),
    );
    const body = step.slice(step.indexOf('run: |\n') + 'run: |\n'.length);
    // 去掉下一個步驟之前、縮排較淺的 yaml 註解。
    return body.replace(/^ {6}#.*\n/gmu, '').replace(/^ {10}/gmu, '');
  }

  /** 以 GitHub Actions 的預設 bash 選項執行該步驟；pnpm 換成印出設定位址的函式。 */
  function runFailClosed(env: Record<string, string>): { status: number | null; stderr: string } {
    const run = spawnSync(bashCommand(), ['--noprofile', '--norc', '-e', '-o', 'pipefail'], {
      input: `pnpm() { printf '%s\\n' "$LEDGER_DB_ADDRESS"; }\n${failClosedScript()}`,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        SystemRoot: process.env['SystemRoot'],
        KUBE_CONFIG: 'kubeconfig',
        CLUSTER_SECRET: 'c'.repeat(32),
        DMCA_ADMIN_TOKEN: '',
        ...env,
      },
    });
    return { status: run.status, stderr: run.stderr };
  }

  it.each([
    ['世代 1', generationOneEnv],
    ['世代 2', rebirthEnv('2')],
  ])('%s 的合法設定：步驟通過', (_title, env) => {
    const result = runFailClosed(env);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it.each(['0', '01', '-1', 'abc', '1.0', ' 2'])(
    '世代 %j 不是不以 0 開頭的正整數：在分岔之前中止並點名 LEDGER_CHAIN_GENERATION',
    (generation) => {
      for (const env of [generationOneEnv, rebirthEnv('2')]) {
        const result = runFailClosed({ ...env, LEDGER_CHAIN_GENERATION: generation });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toBe('invalid LEDGER_CHAIN_GENERATION\n');
      }
    },
  );

  it('世代是空字串：中止並點名 LEDGER_CHAIN_GENERATION', () => {
    const result = runFailClosed({ ...rebirthEnv('2'), LEDGER_CHAIN_GENERATION: '' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('LEDGER_CHAIN_GENERATION');
    expect(result.stderr).not.toContain('LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT');
  });

  it.each([
    [
      '世代 1 而設定了 commitment',
      { ...generationOneEnv, LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: COMMITMENT },
      'must not be set when LEDGER_CHAIN_GENERATION is 1',
    ],
    [
      '世代 1 而沒有 GENESIS_TIMESTAMP',
      { ...generationOneEnv, GENESIS_TIMESTAMP: '' },
      'GENESIS_TIMESTAMP',
    ],
    [
      '世代 2 而設定了 GENESIS_TIMESTAMP',
      { ...rebirthEnv('2'), GENESIS_TIMESTAMP: '1785168000000' },
      'GENESIS_TIMESTAMP must not be set when LEDGER_CHAIN_GENERATION is greater than 1',
    ],
    [
      '世代 2 而沒有 commitment',
      { ...rebirthEnv('2'), LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT: '' },
      'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT',
    ],
  ])('%s：步驟中止並點名變數', (_title, env, expected) => {
    const result = runFailClosed(env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(expected);
  });
});

describe('deploy workflow 核對自備 bundle 的步驟以 bash 執行', () => {
  const script = (
    parseYaml(workflow) as { jobs: { deploy: { steps: { name?: string; run?: string }[] } } }
  ).jobs.deploy.steps.find(
    ({ name }) => name === 'Require an operator-provided bundle when not following',
  )!.run!;
  const withDownload = 'env:\n- name: LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL\n';
  const withVolume = 'env:\n- name: LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH\n';

  /**
   * 以 GitHub Actions 的預設 bash 選項執行該步驟；kubectl 換成印出 manifests 的函式，參數不是
   * kustomize 加渲染後的範本目錄時以 97 結束。
   */
  const run = (follow: string, generation: string, manifests: string, kubectlStatus = 0) =>
    spawnSync(bashCommand(), ['--noprofile', '--norc', '-e', '-o', 'pipefail'], {
      input: `kubectl() { [ "$1" = kustomize ] && [ "$2" = "$RUNNER_TEMP/open4wd-pinning-k8s" ] || return 97; printf '%s' "$O4WD_MANIFESTS"; return ${kubectlStatus}; }\n${script}`,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        SystemRoot: process.env['SystemRoot'],
        RUNNER_TEMP: '/runner-temp',
        O4WD_MANIFESTS: manifests,
        REBIRTH_FOLLOW: follow,
        LEDGER_CHAIN_GENERATION: generation,
      },
    });

  it('off、世代 2 而範本含下載用的設定：中止並指出要加入的 patch', () => {
    const result = run('off', '2', withDownload);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('deploy/k8s/kustomization.yaml');
  });

  it('off、世代 2 而範本組不出來：中止', () => {
    expect(run('off', '2', '', 1).status).not.toBe(0);
  });

  it.each([
    ['off', '2', withVolume],
    ['off', '1', withDownload],
    ['on', '2', withDownload],
    ['', '2', withDownload],
  ])('REBIRTH_FOLLOW=%j、世代 %s、範本 %j：通過', (follow, generation, manifests) => {
    const result = run(follow, generation, manifests);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('下載的網址只出現在下載用的 initContainer，範本其餘部分不含這個名稱', () => {
    const deployment = parseAllDocuments(manifest)
      .map((document) => document.toJS() as Record<string, unknown>)
      .find((document) => document['kind'] === 'Deployment') as {
      spec: { template: { spec: { initContainers: { name: string }[] } } };
    };
    const { initContainers, ...rest } = deployment.spec.template.spec;
    const holding = initContainers.filter((container) =>
      JSON.stringify(container).includes('LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL'),
    );
    expect(holding.map(({ name }) => name)).toEqual(['initial-checkpoint-bundle']);
    expect(JSON.stringify(rest)).not.toContain('LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL');
  });
});

describe('deploy workflow 與範本：世代大於 1 的設定與 bundle 的掛載', () => {
  it('fail-closed 步驟依世代要求變數：世代 1 要 GENESIS_TIMESTAMP 並禁止 commitment，其餘世代相反', () => {
    const step = workflow.slice(
      workflow.indexOf('- name: Fail closed on required settings'),
      workflow.indexOf('- name: Follow published ledger rebirths'),
    );
    // 不論世代都必填的那一行不含 GENESIS_TIMESTAMP。
    expect(step).toMatch(/^\s+: "\$\{LEDGER_DB_ADDRESS:\?\}" "\$\{GOVERNANCE_SIGNERS:\?\}"/mu);
    const branch =
      /if \[ "\$LEDGER_CHAIN_GENERATION" = '1' \]; then\n([\s\S]*?)\n\s+else\n([\s\S]*?)\n\s+fi\n/u.exec(
        step,
      );
    expect(branch).not.toBeNull();
    const [, generationOne, rebirth] = branch!;
    expect(generationOne).toContain(': "${GENESIS_TIMESTAMP:?}"');
    expect(generationOne).toContain(
      'if [ -n "$LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT" ]; then',
    );
    expect(generationOne).toContain('must not be set when LEDGER_CHAIN_GENERATION is 1');
    expect(generationOne).toContain('exit 1');
    expect(generationOne).not.toContain('LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT:?');
    expect(rebirth).toContain(': "${LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT:?}"');
    expect(rebirth).toContain('if [ -n "$GENESIS_TIMESTAMP" ]; then');
    expect(rebirth).toContain(
      'GENESIS_TIMESTAMP must not be set when LEDGER_CHAIN_GENERATION is greater than 1',
    );
    expect(rebirth).toContain('exit 1');
    expect(rebirth).not.toContain('GENESIS_TIMESTAMP:?');
    // 分岔排在位址核對之前。
    expect(step.indexOf("= '1' ]; then")).toBeLessThan(
      step.indexOf('pnpm --silent ledger:address'),
    );
  });

  interface WorkflowStep {
    readonly name?: string;
    readonly id?: string;
    readonly if?: string;
    readonly 'continue-on-error'?: unknown;
    readonly env?: Record<string, string>;
    readonly run?: string;
  }
  const parsedWorkflow = parseYaml(workflow) as {
    permissions: Record<string, string>;
    jobs: { deploy: { permissions?: unknown; steps: WorkflowStep[] } };
  };
  const { steps } = parsedWorkflow.jobs.deploy;
  const stepIndex = (name: string): number => steps.findIndex((step) => step.name === name);

  it('自動跟隨排在 fail-closed 之後、渲染與套用之前；失敗時後面的步驟不執行，權限只有 contents: read', () => {
    const order = [
      'Fail closed on required settings',
      'Follow published ledger rebirths',
      'Render manifests outside the checkout',
      'Require an operator-provided bundle when not following',
      'Apply to GKE',
      'Strict smoke or rollback',
    ].map(stepIndex);
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    // 帶條件或容許失敗的步驟會在前一步失敗之後繼續執行。
    for (const index of order) {
      expect(steps[index]!.if).toBeUndefined();
      expect(steps[index]!['continue-on-error']).toBeUndefined();
    }
    expect(parsedWorkflow.permissions).toEqual({ contents: 'read' });
    expect(parsedWorkflow.jobs.deploy.permissions).toBeUndefined();
    // 套用到叢集的指令只在跟隨之後的步驟。
    for (const step of steps.slice(0, order[2])) expect(step.run ?? '').not.toContain('kubectl');
    // 不寫回 repository variables。
    expect(workflow).not.toMatch(/gh (?:variable|api|secret)/u);
  });

  it('自動跟隨由 repository variables 取起點，渲染步驟的帳本設定全部取自它的輸出', () => {
    const follow = steps[stepIndex('Follow published ledger rebirths')]!;
    expect(follow.id).toBe('follow');
    expect(follow.run).toBe('pnpm exec tsx scripts/rebirth-follow.ts');
    const start = [
      'LEDGER_DB_ADDRESS',
      'GENESIS_TIMESTAMP',
      'GOVERNANCE_SIGNERS',
      'LEDGER_NETWORK_LABEL',
      'LEDGER_CHAIN_GENERATION',
      'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT',
    ];
    expect(follow.env).toEqual({
      GH_TOKEN: '${{ github.token }}',
      ...Object.fromEntries(
        [...start, 'REBIRTH_FOLLOW', 'REBIRTH_RELEASE_TAG', 'REBIRTH_CONFIRMED_COMMITMENTS'].map(
          (name) => [name, `\${{ vars.${name} }}`],
        ),
      ),
    });
    expect(steps[stepIndex('Render manifests outside the checkout')]!.env).toHaveProperty(
      'REBIRTH_FOLLOW',
      '${{ vars.REBIRTH_FOLLOW }}',
    );
    expect(steps[stepIndex('Require an operator-provided bundle when not following')]!.env).toEqual(
      {
        REBIRTH_FOLLOW: '${{ vars.REBIRTH_FOLLOW }}',
        LEDGER_CHAIN_GENERATION: '${{ steps.follow.outputs.LEDGER_CHAIN_GENERATION }}',
      },
    );
    const rendered = Object.fromEntries(
      Object.entries(steps[stepIndex('Render manifests outside the checkout')]!.env!).filter(
        ([name]) => /^(?:LEDGER_|GENESIS_|GOVERNANCE_)/u.test(name),
      ),
    );
    expect(rendered).toEqual(
      Object.fromEntries(
        [
          ...start,
          'LEDGER_INITIAL_CHECKPOINT_BUNDLE_URL',
          'LEDGER_INITIAL_CHECKPOINT_BUNDLE_SHA256',
          'LEDGER_INITIAL_CHECKPOINT_BUNDLE_BYTES',
        ].map((name) => [name, `\${{ steps.follow.outputs.${name} }}`]),
      ),
    );
  });

  it('Kubernetes 範本以 initContainer 下載 bundle 檔到 emptyDir，app 容器以唯讀掛載讀取', () => {
    const appContainer = manifest.slice(
      manifest.indexOf('        - name: app'),
      manifest.indexOf('        - name: kubo'),
    );
    for (const [name, placeholder] of [
      ['GENESIS_TIMESTAMP', 'REPLACE_WITH_GENESIS_TIMESTAMP'],
      ['LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH', 'REPLACE_LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH'],
      [
        'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT',
        'REPLACE_LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT',
      ],
    ])
      expect(appContainer).toMatch(
        new RegExp(`- name: ${name}\\n\\s+value: '${placeholder}'\\n`, 'u'),
      );
    const deployment = parseAllDocuments(manifest)
      .map((document) => document.toJS() as Record<string, unknown>)
      .find((document) => document['kind'] === 'Deployment') as {
      spec: {
        template: {
          spec: {
            volumes: { name: string }[];
            initContainers: Record<string, unknown>[];
            containers: Record<string, unknown>[];
          };
        };
      };
    };
    const { volumes, initContainers, containers } = deployment.spec.template.spec;
    expect(volumes.map(({ name }) => name).sort()).toEqual([
      'app-data',
      'cluster-data',
      'initial-checkpoint-bundle',
      'ipfs-data',
      'kubo-init',
    ]);
    expect(volumes).toContainEqual({ name: 'initial-checkpoint-bundle', emptyDir: {} });
    const app = containers.find((container) => container['name'] === 'app')!;
    expect(app['volumeMounts']).toEqual([
      { name: 'app-data', mountPath: '/app/data' },
      { name: 'initial-checkpoint-bundle', mountPath: '/bundle', readOnly: true },
    ]);
    // 下載與 app 使用同一個映像與同一組安全設定，寫到 workflow 渲染給 app 的那個路徑。
    expect(initContainers).toHaveLength(1);
    const [download] = initContainers;
    expect(download).toMatchObject({
      name: 'initial-checkpoint-bundle',
      image: app['image'],
      securityContext: app['securityContext'],
      command: [
        'node',
        'node_modules/tsx/dist/cli.mjs',
        'scripts/initial-checkpoint-bundle-download.ts',
      ],
      volumeMounts: [{ name: 'initial-checkpoint-bundle', mountPath: '/bundle' }],
    });
    expect(download!['env']).toContainEqual({
      name: 'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH',
      value: '/bundle/initial-checkpoint-bundle.json',
    });
    expect(workflow).toContain("bundle_path = '/bundle/initial-checkpoint-bundle.json'");
    expect(manifest).toContain('overlays/initial-checkpoint-bundle-example');
  });

  it('Kubernetes 的自備 bundle 範例：拿掉下載用的 initContainer、換成唯讀的 volume，不動容器與安全設定，也沒有佔位字串', () => {
    const kustomization = parseYaml(
      read('./k8s/overlays/initial-checkpoint-bundle-example/kustomization.yaml'),
    ) as { resources: string[]; patches: { path: string }[] };
    expect(kustomization.resources).toEqual(['../../deployment.yaml']);
    expect(kustomization.patches).toEqual([{ path: 'bundle.patch.yaml' }]);

    const text = read('./k8s/overlays/initial-checkpoint-bundle-example/bundle.patch.yaml');
    expect(text).toContain('EXAMPLE ONLY');
    // workflow 會渲染 deploy/k8s 底下每一個 yaml，留著佔位字串的檔案會讓渲染步驟中止。
    expect(text).not.toContain('REPLACE_');
    expect(text).toContain('uid 10001');
    // 唯讀掛載與 hostPath 不保證套用 fsGroup：說明要求檔案本身可讀。
    expect(text.replace(/\s+|^# /gmu, '')).toContain(
      '唯讀掛載與hostPathvolume不保證套用Deployment的fsGroup，放檔時就讓檔案本身可讀（例如擁有者是10001，或權限是所有人可讀的0444、0644），路徑上的每一層目錄也要讓10001進得去',
    );
    expect(text.replace(/\s+|^# /gmu, '')).toContain(
      'bundle不含秘密；服務只接受commitment與設定相同的bundle，檔案被換掉時服務無法啟動：掛載設成唯讀，來源只讓營運者寫入',
    );
    const patch = parseYaml(text) as {
      kind: string;
      metadata: { name: string };
      spec: { template: { spec: Record<string, unknown> } };
    };
    expect(patch.kind).toBe('Deployment');
    expect(patch.metadata.name).toBe('open4wd-pinning');
    expect(patch.spec.template.spec).toEqual({
      initContainers: [{ name: 'initial-checkpoint-bundle', $patch: 'delete' }],
      volumes: [
        {
          name: 'initial-checkpoint-bundle',
          emptyDir: null,
          persistentVolumeClaim: {
            claimName: 'open4wd-pinning-initial-checkpoint-bundle',
            readOnly: true,
          },
        },
      ],
    });
    // 範例說明裡的設定值指向掛載點底下的檔案。
    expect(text).toContain(
      'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH=/bundle/initial-checkpoint-bundle.json',
    );
  });

  it('Docker Compose 把依世代的變數列入可覆寫的白名單；基底檔沒有 bundle 的掛載，案卷儲存在固定位置', () => {
    for (const key of [
      'GENESIS_TIMESTAMP',
      'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH',
      'LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT',
    ])
      expect(compose).toMatch(new RegExp(`^\\s+- ${key}$`, 'mu'));
    const { services } = parseYaml(compose) as {
      services: { app: { volumes: string[]; environment: string[] } };
    };
    expect(services.app.environment).toContain('DMCA_NOTICE_STORE=/app/data/dmca-notices');
    expect(services.app.volumes).toEqual([
      'app-data:/app/data',
      '../../config/config.yaml:/app/config/config.yaml:ro',
    ]);
    expect(compose).toContain('compose.initial-checkpoint-bundle.example.yml');
  });

  it('Docker Compose 的 bundle 範例：一次性下載成功結束後才啟動 app，兩者共用一個 volume，app 以唯讀掛載', () => {
    const text = read('./docker/compose.initial-checkpoint-bundle.example.yml');
    expect(text).toContain('EXAMPLE ONLY');
    const example = parseYaml(text) as {
      services: Record<string, Record<string, unknown>>;
      volumes: Record<string, unknown>;
    };
    const base = parseYaml(compose) as { services: { app: { build: unknown } } };
    const path = 'LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH=/bundle/initial-checkpoint-bundle.json';
    expect(example.services).toEqual({
      'initial-checkpoint-bundle': {
        build: base.services.app.build,
        command: [
          'node',
          'node_modules/tsx/dist/cli.mjs',
          'scripts/initial-checkpoint-bundle-download.ts',
        ],
        environment: [
          ...['URL', 'SHA256', 'BYTES'].map(
            (name) =>
              `LEDGER_INITIAL_CHECKPOINT_BUNDLE_${name}=\${LEDGER_INITIAL_CHECKPOINT_BUNDLE_${name}:?}`,
          ),
          path,
        ],
        volumes: ['initial-checkpoint-bundle:/bundle'],
        restart: 'no',
      },
      app: {
        environment: ['DATA_DIR=/app/data/chains/${LEDGER_CHAIN_ID:?}', path],
        volumes: ['initial-checkpoint-bundle:/bundle:ro'],
        depends_on: {
          'initial-checkpoint-bundle': { condition: 'service_completed_successfully' },
        },
      },
    });
    expect(Object.keys(example.volumes)).toEqual(['initial-checkpoint-bundle']);
    // 具名 volume 沿用映像內掛載點的擁有者。
    expect(read('./docker/Dockerfile')).toContain('chown 10001:10001 /app/data /bundle');
  });

  it('文件寫明世代大於 1 的部署要留 bundle 檔大小數倍的記憶體，並指向兩個範例', () => {
    const sizing = read('./sizing/README.md').replace(/\s+/gu, '');
    expect(sizing).toContain('記憶體用量是bundle檔大小的數倍');
    expect(sizing).toContain('常駐記憶體峰值的增量約為檔案大小的3到5倍');
    expect(sizing).toContain('這不是完整服務行程的量測，更大的檔案也沒有量過');
    const section = readme.slice(readme.indexOf('世代大於 1 時的部署範本：'));
    expect(section).toContain('deploy/k8s/overlays/initial-checkpoint-bundle-example');
    expect(section).toContain('deploy/docker/compose.initial-checkpoint-bundle.example.yml');
    expect(section).toContain('deploy/sizing/README.md');
    expect(section.replace(/\s+/gu, '')).toContain('app要留bundle檔大小數倍的記憶體餘裕');
    // repository variables 與上線順序都寫明世代大於 1 時不設定 GENESIS_TIMESTAMP。
    expect(section.replace(/\s+/gu, '')).toContain(
      '大於1時設定`LEDGER_INITIAL_CHECKPOINT_PROOF_COMMITMENT`，不設定`GENESIS_TIMESTAMP`',
    );
    const rollout = readme.slice(readme.indexOf('鏈重生後新鏈的上線順序'));
    expect(rollout.replace(/\s+/gu, '')).toContain(
      '`LEDGER_INITIAL_CHECKPOINT_BUNDLE_PATH`填bundle檔的路徑，不設定`GENESIS_TIMESTAMP`；',
    );
  });

  it('README 列出自動跟隨的每一個停止代碼與三個選填變數', () => {
    const section = readme.slice(
      readme.indexOf('### 部署流程自動跟隨鏈重生'),
      readme.indexOf('### 結束碼'),
    );
    const codes = new Set(read('../scripts/rebirth-follow.ts').match(/(?<=\| ')follow-[a-z-]+/gu));
    expect(codes.size).toBe(13);
    for (const code of codes) expect(section).toContain(`\`${code}\``);
    expect(section).toContain('`REBIRTH_FOLLOW`');
    expect(section).toContain('`REBIRTH_RELEASE_TAG`');
    expect(section).toContain('`REBIRTH_CONFIRMED_COMMITMENTS`');
  });
});
