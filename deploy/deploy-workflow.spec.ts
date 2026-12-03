import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Protocol } from '../core';
import { LEDGER_SYNC_SUPERVISOR_INTERVAL_MS, REBASE_ATTEMPT_MIN_INTERVAL_MS } from '../node';
import { ERROR_BODY_MAX_CHARS } from '../pinning';
import { RECONCILE_RETRY_BASE_MS, RECONCILE_RETRY_MAX_MS } from '../subscriber';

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
    expect(workflow).toContain("os.environ['GENESIS_TIMESTAMP'], 'GENESIS_TIMESTAMP'");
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
      "'REPLACE_LEDGER_NETWORK_LABEL': os.environ['LEDGER_NETWORK_LABEL'],",
    );
    expect(workflow).toContain(
      "'REPLACE_LEDGER_CHAIN_GENERATION': os.environ['LEDGER_CHAIN_GENERATION'],",
    );
    // 算出的位址必須等於設定的位址：渲染前以 repo 自帶的指令核對。
    expect(workflow).toContain('pnpm --silent ledger:address');
    expect(workflow).toContain('LEDGER_DB_ADDRESS does not match the ledger trust root');
  });

  it('requires, validates and renders the bootstrap sources', () => {
    // 兩個步驟都由 repository variable 取值；缺值時在渲染前就停下。
    expect(workflow.match(/^\s+BOOTSTRAP: \$\{\{ vars\.BOOTSTRAP \}\}$/gmu)).toHaveLength(2);
    expect(workflow).toMatch(/^\s+: "\$\{BOOTSTRAP:\?\}"$/mu);
    expect(workflow).toContain(
      "require(rf'{multiaddr}(?:,{multiaddr})*', os.environ['BOOTSTRAP'], 'BOOTSTRAP')",
    );
    expect(workflow).toContain("'REPLACE_BOOTSTRAP': os.environ['BOOTSTRAP'],");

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
      [...workflow.matchAll(/^\s+'(REPLACE_[A-Z_]+)': /gmu)].map((match) => match[1]),
    );
    const carried = new Set(manifest.match(/REPLACE_[A-Z_]+/gu));
    expect(carried.has('REPLACE_BOOTSTRAP')).toBe(true);
    for (const placeholder of carried) expect(rendered.has(placeholder), placeholder).toBe(true);
  });
});

describe('deployment templates carry the ledger trust root', () => {
  it('Kubernetes manifest passes the three trust-root settings to the app container', () => {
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
    expect(exampleText).toContain('世代大於1時服務在建立資料目錄之前以結束碼3');
    expect(exampleText).toContain('ledger-chain-generation-unsupported');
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
      'ledger-chain-generation-unsupported',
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
    expect(text).toContain(
      '服務不支援在鏈重生後的帳本上啟動：`LEDGER_CHAIN_GENERATION`大於1時服務拒絕啟動',
    );
    expect(text).toContain(
      '`LEDGER_CHAIN_GENERATION`大於1：訊息帶`ledger-chain-generation-unsupported`',
    );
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
