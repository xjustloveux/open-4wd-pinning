/**
 * PR 端的依賴稽核門檻：比對 base 分支與 PR 的 `pnpm audit --json`，只有 PR 新引入的 advisories
 * （嚴重度 ≥ 門檻）才讓 job 失敗；基線本來就有的只列出不擋，由每週排程整份把關。
 * 鍵＝GHSA id＋套件名：同一 GHSA 換到另一條依賴路徑不算新增，影響到另一個套件才算。
 */
import console from 'node:console';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const SEVERITY_RANK = Object.freeze({ low: 0, moderate: 1, high: 2, critical: 3 });

/** 取 advisories 表並檢查形狀；不是 pnpm audit 報告就 fail closed。 */
function advisoriesOf(report, label) {
  const table = report?.advisories;
  if (table === null || typeof table !== 'object' || Array.isArray(table)) {
    throw new Error(`${label} is not a pnpm audit report (missing advisories object)`);
  }
  return Object.values(table);
}

/** 依門檻整理成 key → 摘要；低於門檻的 advisory 不進表。 */
function indexBySeverity(report, label, level) {
  const threshold = SEVERITY_RANK[level];
  const entries = new Map();
  for (const entry of advisoriesOf(report, label)) {
    const rank = SEVERITY_RANK[entry?.severity];
    if (rank === undefined || rank < threshold) continue;
    const ghsa = entry.github_advisory_id ?? `id-${entry.id}`;
    const moduleName = entry.module_name ?? 'unknown';
    entries.set(`${ghsa}:${moduleName}`, {
      key: `${ghsa}:${moduleName}`,
      ghsa,
      moduleName,
      severity: entry.severity,
      title: entry.title ?? '',
      patchedVersions: entry.patched_versions ?? '',
    });
  }
  return entries;
}

/**
 * 比對兩份 pnpm audit 報告。
 *
 * @param {unknown} base 基線分支的報告。
 * @param {unknown} head PR 分支的報告。
 * @param {{ level: 'low' | 'moderate' | 'high' | 'critical' }} options 嚴重度門檻。
 * @returns {{ added: object[]; preexisting: object[]; resolved: object[] }} 新增／既有／已修掉。
 */
export function diffAudits(base, head, options) {
  if (SEVERITY_RANK[options?.level] === undefined) {
    throw new Error(`unknown audit level: ${String(options?.level)}`);
  }
  const baseIndex = indexBySeverity(base, 'base report', options.level);
  const headIndex = indexBySeverity(head, 'head report', options.level);
  const sortByKey = (a, b) => a.key.localeCompare(b.key, 'en');
  return {
    added: [...headIndex.values()].filter((entry) => !baseIndex.has(entry.key)).sort(sortByKey),
    preexisting: [...headIndex.values()]
      .filter((entry) => baseIndex.has(entry.key))
      .sort(sortByKey),
    resolved: [...baseIndex.values()].filter((entry) => !headIndex.has(entry.key)).sort(sortByKey),
  };
}

/** 解析 `--base <file> --head <file> [--level moderate]`。 */
function parseArguments(argv) {
  const options = { base: '', head: '', level: 'moderate' };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === '--base' || flag === '--head' || flag === '--level') {
      if (value === undefined) throw new Error(`${flag} needs a value`);
      options[flag.slice(2)] = value;
      index += 1;
    } else {
      throw new Error(`unknown argument: ${flag}`);
    }
  }
  if (options.base === '' || options.head === '') throw new Error('--base and --head are required');
  return options;
}

/** 讀檔並解析 JSON；缺檔或非 JSON（例如登錄表錯誤訊息）都視為失敗。 */
async function readReport(path, label) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new Error(`${label} unreadable: ${path} (${error.message})`, { cause: error });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not JSON: ${path}`);
  }
}

const describe = (entry) =>
  `${entry.severity} ${entry.ghsa} ${entry.moduleName}${entry.patchedVersions ? ` (patched ${entry.patchedVersions})` : ''}`;

/**
 * CLI 主體；回傳 exit code 讓測試可直接斷言。
 *
 * @param {string[]} argv 參數。
 * @param {{ log: (line: string) => void; error: (line: string) => void }} io 輸出。
 * @returns {Promise<number>} 0＝無新增，1＝有新增或輸入無效。
 */
export async function runAuditDiff(argv, io) {
  try {
    const options = parseArguments(argv);
    const [base, head] = await Promise.all([
      readReport(options.base, 'base report'),
      readReport(options.head, 'head report'),
    ]);
    const result = diffAudits(base, head, { level: options.level });
    io.log(
      `audit diff (≥ ${options.level}): ${result.added.length} new, ${result.preexisting.length} pre-existing, ${result.resolved.length} resolved by this change`,
    );
    for (const entry of result.resolved) io.log(`  resolved: ${describe(entry)}`);
    for (const entry of result.preexisting)
      io.log(`  pre-existing (not blocking): ${describe(entry)}`);
    if (result.added.length === 0) return 0;
    io.error('This change introduces advisories that the base branch does not have:');
    for (const entry of result.added)
      io.error(`  - ${describe(entry)}${entry.title ? `: ${entry.title}` : ''}`);
    return 1;
  } catch (error) {
    io.error(`audit diff failed: ${error.message}`);
    return 1;
  }
}

// 直接以 node 執行時才跑 CLI；Windows 反斜線路徑也能對上 import.meta.url
const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  process.exitCode = await runAuditDiff(process.argv.slice(2), {
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  });
}
