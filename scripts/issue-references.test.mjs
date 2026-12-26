import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// `issue` 後接兩位以上的數字，或以 0 開頭、不是全零的六位數。前後的鄰接字元區分小數、色碼與雜湊片段。
const ISSUE_REFERENCE =
  /issues?[ #_:-]{0,2}\d{2,}|(?<![0-9A-Za-z.#])0(?!00000)\d{5}(?![0-9A-Za-z]|\.\d)/giu;

const EXCLUDED_DIRECTORIES = [
  // 主 repo 的逐位元組複本，內容由主 repo 的同一項檢查把關，只經 vendor:sync 更新。
  'core/vendor/',
  // 由 Graphify 產生的雜湊清單。
  'graphify-out/',
];

const findIssueReferences = (path, source) =>
  EXCLUDED_DIRECTORIES.some((directory) => path.startsWith(directory))
    ? []
    : source
        .split(/\r?\n/u)
        .flatMap((line, index) =>
          [...line.matchAll(ISSUE_REFERENCE)].map((match) => `${path}:${index + 1}: ${match[0]}`),
        );

test('issue references are found by registry number and ordinary values pass', () => {
  // 組字產生編號，讓本檔自身也通過檢查。
  const id = ['012', '345'].join('');
  assert.deepEqual(findIssueReferences('app/a.ts', `甲\n// ${id}（issue ${id}）`), [
    `app/a.ts:2: ${id}`,
    `app/a.ts:2: issue ${id}`,
  ]);
  for (const value of ['120000', '0.000001', '000000', `a3${id}f0`, `#${id}`, 'LEDGER-R-124'])
    assert.deepEqual(findIssueReferences('app/a.ts', value), [], value);
  assert.deepEqual(findIssueReferences('core/vendor/a.ts', `// issue ${id}`), []);
});

test('tracked files contain no maintainer issue numbers', () => {
  const listed = spawnSync('git', ['-C', ROOT, 'ls-files', '-z'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(listed.status, 0, listed.stderr);
  const files = listed.stdout.split('\0').filter((path) => path && existsSync(join(ROOT, path)));
  assert.ok(files.includes('package.json'));
  assert.deepEqual(
    files.flatMap((path) => findIssueReferences(path, readFileSync(join(ROOT, path), 'utf8'))),
    [],
  );
});
