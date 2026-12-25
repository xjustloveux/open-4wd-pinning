import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const read = (path: string): Promise<string> => readFile(new URL(path, import.meta.url), 'utf8');

/** Dockerfile 以 COPY 帶進映像的維運指令檔（相對 repo 根）。 */
function operatorScriptsOf(dockerfile: string): string[] {
  const line = dockerfile
    .split('\n')
    .find((candidate) => /^COPY .* \.\/scripts\/$/u.test(candidate));
  return (line ?? '').split(' ').filter((part) => part.startsWith('scripts/'));
}

/** Dockerfile 整個目錄帶進映像的頂層目錄名。 */
function copiedDirectoriesOf(dockerfile: string): string[] {
  return [...dockerfile.matchAll(/^COPY --chown=10001:10001 (\w+) \.\/\1$/gmu)].map(
    (match) => match[1]!,
  );
}

describe('provider-neutral deployment policy', () => {
  it('ships a minimal production-only image under a deterministic non-root identity', async () => {
    const [dockerfile, dockerignore, packageText, lockfile] = await Promise.all([
      read('./docker/Dockerfile'),
      read('../.dockerignore'),
      read('../package.json'),
      read('../pnpm-lock.yaml'),
    ]);
    const packageJson = JSON.parse(packageText) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const rootImporter = lockfile.slice(lockfile.indexOf('  .:'), lockfile.indexOf('\npackages:'));
    const dependencyBlock = rootImporter.slice(
      rootImporter.indexOf('    dependencies:'),
      rootImporter.indexOf('    devDependencies:'),
    );
    const developmentBlock = rootImporter.slice(rootImporter.indexOf('    devDependencies:'));

    expect(dockerfile).toContain('pnpm install --frozen-lockfile --prod');
    expect(dockerfile).not.toContain('--prod=false');
    expect(dockerfile).not.toContain('COPY . .');
    expect(dockerfile).toContain('open4wd');
    expect(dockerfile).toContain('10001');
    expect(dockerfile).toContain('USER 10001:10001');
    expect(operatorScriptsOf(dockerfile).sort()).toEqual([
      'scripts/dmca-export.ts',
      'scripts/initial-checkpoint-bundle-download.ts',
      'scripts/initial-checkpoint-proof-bundle.ts',
      'scripts/ledger-genesis-config.ts',
      'scripts/ledger-genesis-receipt.ts',
      'scripts/ledger-genesis.ts',
      'scripts/ledger-resync.ts',
      'scripts/print-ledger-address.ts',
      'scripts/rebirth-membership-input.ts',
    ]);
    expect(dockerignore).toContain('**/*.spec.ts');
    expect(dockerignore).toContain('**/*.test.ts');
    expect(dockerignore).toContain('**/*.test-support.ts');
    expect(packageJson.dependencies['tsx']).toBe('4.23.1');
    expect(packageJson.devDependencies['tsx']).toBeUndefined();
    expect(dependencyBlock).toMatch(/^\s{6}tsx:\s*$/m);
    expect(developmentBlock).not.toMatch(/^\s{6}tsx:\s*$/m);
  });

  it('ships every file the operator commands import, and nothing they need is docker-ignored', async () => {
    const [dockerfile, imageInputs] = await Promise.all([
      read('./docker/Dockerfile'),
      read('../scripts/image-build-inputs.mjs'),
    ]);
    const scripts = operatorScriptsOf(dockerfile);
    const directories = copiedDirectoriesOf(dockerfile);
    expect(directories).toEqual(expect.arrayContaining(['config', 'core', 'node', 'dmca']));
    let checked = 0;
    for (const script of scripts) {
      const source = await read(`../${script}`);
      const specifiers = [...source.matchAll(/from '(\.{1,2}\/[^']+)'/gu)].map(
        (match) => match[1]!,
      );
      checked += specifiers.length;
      for (const specifier of specifiers) {
        if (specifier.startsWith('./')) {
          // 同目錄的匯入必須也在 COPY 清單內。
          expect(scripts, `${script} imports ${specifier}`).toContain(
            `scripts/${specifier.slice(2)}.ts`,
          );
          expect(specifier).not.toMatch(/\.(?:spec|test|test-support)$/u);
        } else {
          // 其餘匯入必須落在整個帶進映像的目錄。
          expect(directories, `${script} imports ${specifier}`).toContain(
            specifier.slice(3).split('/')[0],
          );
        }
      }
      // 映像建置輸入清單與 COPY 清單一致：改動任何一個維運指令檔都會發布新映像。
      expect(imageInputs, script).toContain(`'${script}',`);
    }
    // 至少走過各入口對 core、node、config、dmca 與同目錄檔案的匯入。
    expect(checked).toBeGreaterThanOrEqual(10);
    expect(
      [...imageInputs.matchAll(/^ {2}'(scripts\/[^']+)',$/gmu)].map((match) => match[1]).sort(),
    ).toEqual([...scripts].sort());
  });

  it('documents container invocations that match the image entry form', async () => {
    const [dockerfile, readme, packageText] = await Promise.all([
      read('./docker/Dockerfile'),
      read('../README.md'),
      read('../package.json'),
    ]);
    const packageJson = JSON.parse(packageText) as { scripts: Record<string, string> };
    const runner = 'node node_modules/tsx/dist/cli.mjs';
    for (const [name, script] of [
      ['ledger:resync', 'scripts/ledger-resync.ts'],
      ['ledger:address', 'scripts/print-ledger-address.ts'],
    ] as const) {
      // README 的容器內寫法與 package.json 的指令指向同一個入口。
      expect(packageJson.scripts[name]).toBe(`tsx ${script}`);
      expect(operatorScriptsOf(dockerfile)).toContain(script);
      expect(readme).toContain(`${runner} ${script}`);
    }
    expect(readme).toContain(
      `run --rm app \\\n  ${runner} scripts/ledger-resync.ts --confirm "resync <chainId>"`,
    );
    expect(readme).toContain(
      '"value":["node","node_modules/tsx/dist/cli.mjs","scripts/ledger-resync.ts","--confirm","resync <chainId>"]',
    );
    // 容器內沒有可用的 pnpm：README 的容器指令不經 pnpm。
    for (const line of readme.split('\n'))
      if (/docker compose .* run |kubectl (?:exec|patch)/u.test(line))
        expect(line).not.toMatch(/pnpm|corepack/u);
  });

  it('starts the same entry as `pnpm start` without going through pnpm or corepack', async () => {
    const [dockerfile, packageText] = await Promise.all([
      read('./docker/Dockerfile'),
      read('../package.json'),
    ]);
    const packageJson = JSON.parse(packageText) as { scripts: Record<string, string> };
    // start script 形如 `tsx <entry>`；CMD 必須直接以 node 執行 tsx 的 cli 並指向同一入口：
    // corepack 的 pnpm 快取是 per-user，uid 10001 沒有 home 目錄，經 pnpm 起手會 EACCES 崩潰。
    const entry = (packageJson.scripts['start'] ?? '').replace(/^tsx\s+/u, '');
    expect(entry).not.toBe('');
    const cmd = dockerfile.match(/^CMD (\[.*\])$/mu)?.[1] ?? '[]';
    const argv = JSON.parse(cmd) as string[];
    expect(argv.slice(0, 3)).toEqual(['node', 'node_modules/tsx/dist/cli.mjs', entry]);
    expect(argv.some((part) => /pnpm|corepack/u.test(part))).toBe(false);
  });

  it('hardens the app container while preserving its writable PVC identity', async () => {
    const deployment = await read('./k8s/deployment.yaml');
    const appContainer = deployment.slice(
      deployment.indexOf('        - name: app'),
      deployment.indexOf('        - name: kubo'),
    );

    expect(deployment).toMatch(
      /securityContext:\s+fsGroup: 10001\s+fsGroupChangePolicy: OnRootMismatch/,
    );
    expect(appContainer).toMatch(/runAsNonRoot: true/);
    expect(appContainer).toMatch(/runAsUser: 10001/);
    expect(appContainer).toMatch(/runAsGroup: 10001/);
    expect(appContainer).toMatch(/allowPrivilegeEscalation: false/);
    expect(appContainer).toMatch(/capabilities:\s+drop:\s+- ALL/);
    expect(appContainer).toMatch(/seccompProfile:\s+type: RuntimeDefault/);
  });

  it('keeps base templates resource-neutral and ships opt-in sizing examples', async () => {
    const [compose, deployment, composeExample, kustomization, resourcePatch] = await Promise.all([
      read('./docker/docker-compose.yml'),
      read('./k8s/deployment.yaml'),
      read('./docker/compose.resources.example.yml'),
      read('./k8s/overlays/sizing-example/kustomization.yaml'),
      read('./k8s/overlays/sizing-example/resources.patch.yaml'),
    ]);

    expect(compose).not.toMatch(/^\s+(?:cpus|mem_limit):/m);
    expect(deployment).not.toMatch(/^\s+resources:/m);
    expect(composeExample).toContain('EXAMPLE ONLY');
    expect(kustomization).toContain('resources.patch.yaml');
    expect(resourcePatch).toContain('EXAMPLE ONLY');
  });

  it('defaults Kubo to explicit peering without public routing in Compose and Kubernetes', async () => {
    const [compose, composeInit, deployment] = await Promise.all([
      read('./docker/docker-compose.yml'),
      read('./docker/kubo-init.d/10-peering.sh'),
      read('./k8s/deployment.yaml'),
    ]);

    expect(compose).toContain('KUBO_ROUTING_TYPE=none');
    expect(deployment).toMatch(/name: KUBO_ROUTING_TYPE\s+value: none/);
    for (const init of [composeInit, deployment]) {
      expect(init).toContain('ipfs config Routing.Type "$KUBO_ROUTING_TYPE"');
      expect(init).toContain('ipfs bootstrap rm --all');
      expect(init).toContain('ipfs config --bool Gateway.NoFetch true');
      expect(init).toContain('ipfs config --json Swarm.ConnMgr.LowWater 16');
      expect(init).toContain('ipfs config --json Swarm.ConnMgr.HighWater 32');
    }
  });

  it('does not expose a generic Kubo gateway and keeps app Bitswap storage ledger-only', async () => {
    const [compose, ingress, service, stores] = await Promise.all([
      read('./docker/docker-compose.yml'),
      read('./k8s/ingress.yaml'),
      read('./k8s/service.yaml'),
      read('../node/stores.ts'),
    ]);

    expect(compose).not.toContain("'8080:8080'");
    expect(ingress).not.toMatch(/path:\s*\/ipfs/);
    expect(service).not.toMatch(/name:\s*gateway/);
    expect(stores).toContain("join(dataDir, 'ledger-blocks')");
    expect(stores).not.toContain("join(dataDir, 'blocks')");
  });

  it('sets the same overridable Kubo StorageMax in Compose and Kubernetes init paths', async () => {
    const [compose, composeInit, deployment] = await Promise.all([
      read('./docker/docker-compose.yml'),
      read('./docker/kubo-init.d/10-peering.sh'),
      read('./k8s/deployment.yaml'),
    ]);

    expect(compose).toContain('KUBO_STORAGE_MAX=${KUBO_STORAGE_MAX:-80GB}');
    expect(deployment).toMatch(/name: KUBO_STORAGE_MAX\s+value: 80GB/);
    for (const init of [composeInit, deployment]) {
      expect(init).toContain('KUBO_STORAGE_MAX="${KUBO_STORAGE_MAX:-80GB}"');
      expect(init).toContain('ipfs config Datastore.StorageMax "$KUBO_STORAGE_MAX"');
    }
  });

  it('sets the same Cluster REST header limit in Compose and Kubernetes', async () => {
    const [compose, deployment] = await Promise.all([
      read('./docker/docker-compose.yml'),
      read('./k8s/deployment.yaml'),
    ]);

    expect(compose).toContain('- CLUSTER_RESTAPI_MAXHEADERBYTES=1048576');
    expect(deployment).toMatch(/name: CLUSTER_RESTAPI_MAXHEADERBYTES\s+value: '1048576'/);
  });

  it('documents measurement and the scope of root-scoped policy under public routing', async () => {
    const sizing = await read('./sizing/README.md');
    expect(sizing).toMatch(/docker compose stats/i);
    expect(sizing).toMatch(/kubectl top pod/i);
    expect(sizing).toContain('root-scoped');
    expect(sizing).toContain('public DHT');
  });

  it('ships sustained capacity alerts with minimum scrape samples', async () => {
    const alerts = await read('./monitoring/alerts.yml');
    for (const alert of ['Open4wdPinningKuboStorageHigh', 'Open4wdPinningGlobalQuotaHigh']) {
      expect(alerts).toContain(`alert: ${alert}`);
    }
    const capacity = alerts.slice(alerts.indexOf('alert: Open4wdPinningKuboStorageHigh'));
    expect(capacity.match(/count_over_time/g)).toHaveLength(4);
    expect(capacity.match(/for: 10m/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('ships a critical quota accounting alert on the availability gauge being 0 for at least three scrapes over 10 minutes', async () => {
    const alerts = await read('./monitoring/alerts.yml');
    const start = alerts.indexOf('- alert: Open4wdPinningQuotaAccountingUnavailable');
    expect(start).toBeGreaterThanOrEqual(0);
    const next = alerts.indexOf('- alert:', start + 1);
    const rule = alerts.slice(start, next === -1 ? undefined : next);
    expect(rule).toMatch(
      /expr: >-\n {10}open4wd_pinning_quota_accounting_available == 0\n {10}and count_over_time\(open4wd_pinning_quota_accounting_available\[10m\]\) >= 3\n {8}for: 10m\n {8}keep_firing_for: 5m\n {8}labels:\n {10}severity: critical\n/u,
    );
  });
});
