/**
 * vendored 同步的上游來源：同步內容一律取自上游 HEAD 提交內的 git 物件，與該提交雜湊一起交給同步端；
 * 同步範圍內的上游工作區檔必須與已提交內容相同。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** 在指定目錄執行一個 git 子命令並回傳標準輸出的原始位元組。 */
export type GitRunner = (args: readonly string[], cwd: string) => Promise<Buffer>;

/** MANIFEST `upstreamCommit` 的格式：40 個小寫十六進位字元。 */
export const UPSTREAM_COMMIT_PATTERN = /^[0-9a-f]{40}$/u;

const execFileAsync = promisify(execFile);

/** 以本機 `git` 執行檔執行子命令。 */
export const runGit: GitRunner = async (args, cwd) =>
  (
    await execFileAsync('git', [...args], {
      cwd,
      encoding: 'buffer',
      maxBuffer: 64 * 1024 * 1024,
    })
  ).stdout;

/** 讀取已提交上游內容所需的輸入。 */
export interface CommittedUpstreamOptions {
  /** git 子命令的工作目錄，位於上游工作區內。 */
  readonly cwd: string;
  /** 同步範圍內的上游路徑，相對於 `cwd`。 */
  readonly paths: readonly string[];
  /** git 執行方式；預設為本機 `git`。 */
  readonly git?: GitRunner;
}

/** 上游 HEAD 的提交雜湊，以及該提交內每個同步路徑的 blob 內容。 */
export interface CommittedUpstream {
  readonly commit: string;
  /** 鍵是 {@link CommittedUpstreamOptions.paths} 的原字串。 */
  readonly files: ReadonlyMap<string, Buffer>;
}

const commitPath = (path: string): string =>
  path.startsWith('./') || path.startsWith('../') ? path : `./${path}`;

/**
 * 確認同步範圍內的上游工作區檔與已提交內容相同，取得上游 HEAD 的提交雜湊，並逐檔讀出該提交內的
 * blob 位元組。內容只取自 git 物件，不讀工作區檔。
 *
 * 範圍內有修改、未追蹤或被忽略的檔案時拋出錯誤並列出 git 回報的路徑；HEAD 不是 40 字元小寫
 * 十六進位、或提交內缺少某個路徑時同樣拋出錯誤。
 *
 * @param options 上游工作目錄、同步範圍與 git 執行方式。
 * @returns 提交雜湊與各路徑的 blob 內容。
 */
export async function readCommittedUpstream(
  options: CommittedUpstreamOptions,
): Promise<CommittedUpstream> {
  const git = options.git ?? runGit;
  const status = (
    await git(
      [
        'status',
        '--porcelain=v1',
        '--untracked-files=all',
        '--ignored=matching',
        '--',
        ...options.paths,
      ],
      options.cwd,
    )
  ).toString('utf8');
  const changed = status
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line !== '');
  if (changed.length > 0) {
    throw new Error(
      `上游同步範圍有未提交的內容：${changed.join(', ')}；同步只接受已提交的上游，中止同步且未寫入任何檔案`,
    );
  }
  const commit = (await git(['rev-parse', 'HEAD'], options.cwd)).toString('utf8').trim();
  if (!UPSTREAM_COMMIT_PATTERN.test(commit)) {
    throw new Error(`上游 HEAD 不是 40 字元十六進位提交雜湊：${commit}；中止同步且未寫入任何檔案`);
  }
  const files = new Map<string, Buffer>();
  for (const path of options.paths) {
    try {
      files.set(
        path,
        await git(['cat-file', 'blob', `${commit}:${commitPath(path)}`], options.cwd),
      );
    } catch {
      throw new Error(`上游提交 ${commit} 內讀不到 ${path}；中止同步且未寫入任何檔案`);
    }
  }
  return { commit, files };
}
