import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { diffAudits, runAuditDiff } from './check-audit-diff.mjs';

/** 以 pnpm audit --json 的 advisories 形狀造一筆 advisory。 */
const advisory = (ghsa, severity, moduleName, overrides = {}) => ({
  github_advisory_id: ghsa,
  severity,
  module_name: moduleName,
  title: `${moduleName} ${severity} advisory`,
  patched_versions: '>=9.9.9',
  findings: [{ version: '1.0.0', paths: [`.>${moduleName}`] }],
  ...overrides,
});

const report = (...advisories) => ({
  actions: [],
  advisories: Object.fromEntries(advisories.map((entry, index) => [String(index + 1), entry])),
  metadata: { vulnerabilities: {} },
});

/** 建立暫存目錄，執行完畢後移除。 */
async function withTempDir(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('PR 只擋相對基線新增的 advisories：既有的與已修掉的都不算', () => {
  const base = report(
    advisory('GHSA-aaaa', 'high', 'undici'),
    advisory('GHSA-bbbb', 'critical', 'piscina'),
  );
  const head = report(
    advisory('GHSA-aaaa', 'high', 'undici'),
    advisory('GHSA-cccc', 'moderate', 'qs'),
  );

  const result = diffAudits(base, head, { level: 'moderate' });

  assert.deepEqual(
    result.added.map((entry) => entry.key),
    ['GHSA-cccc:qs'],
  );
  assert.deepEqual(
    result.preexisting.map((entry) => entry.key),
    ['GHSA-aaaa:undici'],
  );
  assert.deepEqual(
    result.resolved.map((entry) => entry.key),
    ['GHSA-bbbb:piscina'],
  );
});

test('低於門檻的新增 advisory 不計入（與 pnpm audit --audit-level 同一門檻）', () => {
  const result = diffAudits(report(), report(advisory('GHSA-low1', 'low', 'tmp')), {
    level: 'moderate',
  });

  assert.deepEqual(result.added, []);
});

test('同一 GHSA 影響另一個套件算新增；同一套件換到另一條路徑不算', () => {
  const base = report(advisory('GHSA-aaaa', 'high', 'undici'));
  const head = report(
    advisory('GHSA-aaaa', 'high', 'undici', {
      findings: [{ version: '8.9.0', paths: ['.>@libp2p/http>undici'] }],
    }),
    advisory('GHSA-aaaa', 'high', 'undici-fork'),
  );

  const result = diffAudits(base, head, { level: 'moderate' });

  assert.deepEqual(
    result.added.map((entry) => entry.key),
    ['GHSA-aaaa:undici-fork'],
  );
});

test('輸入不是 pnpm audit 報告時 fail closed', () => {
  assert.throws(() => diffAudits({}, report(), { level: 'moderate' }), /advisories/u);
  assert.throws(() => diffAudits(report(), null, { level: 'moderate' }), /advisories/u);
  assert.throws(() => diffAudits(report(), report(), { level: 'bogus' }), /level/u);
});

test('CLI：新增 advisory 回傳失敗並列出 GHSA 與套件，無新增回傳成功並報既有筆數', async () => {
  await withTempDir('open4wd-audit-diff-', async (dir) => {
    const basePath = join(dir, 'base.json');
    const headPath = join(dir, 'head.json');
    await writeFile(basePath, JSON.stringify(report(advisory('GHSA-aaaa', 'high', 'undici'))));
    await writeFile(
      headPath,
      JSON.stringify(
        report(advisory('GHSA-aaaa', 'high', 'undici'), advisory('GHSA-new1', 'high', 'zod')),
      ),
    );
    const logs = [];
    const errors = [];

    const failed = await runAuditDiff(
      ['--base', basePath, '--head', headPath, '--level', 'moderate'],
      { log: (line) => logs.push(line), error: (line) => errors.push(line) },
    );

    assert.equal(failed, 1);
    assert.match(errors.join('\n'), /GHSA-new1/u);
    assert.match(errors.join('\n'), /zod/u);
    assert.match(logs.join('\n'), /1 pre-existing/u);

    await writeFile(headPath, JSON.stringify(report(advisory('GHSA-aaaa', 'high', 'undici'))));
    const passed = await runAuditDiff(['--base', basePath, '--head', headPath], {
      log: (line) => logs.push(line),
      error: (line) => errors.push(line),
    });

    assert.equal(passed, 0);
  });
});

test('CLI：缺檔或非 JSON 一律失敗，登錄表錯誤訊息不算通過', async () => {
  await withTempDir('open4wd-audit-diff-bad-', async (dir) => {
    const headPath = join(dir, 'head.json');
    await writeFile(headPath, 'ERR_PNPM_AUDIT registry unreachable');
    const errors = [];

    const code = await runAuditDiff(['--base', join(dir, 'missing.json'), '--head', headPath], {
      log: () => undefined,
      error: (line) => errors.push(line),
    });

    assert.equal(code, 1);
    assert.match(errors.join('\n'), /missing\.json|unreadable|JSON/u);
  });
});
