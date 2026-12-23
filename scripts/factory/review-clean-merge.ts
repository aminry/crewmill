import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

function unproven(reason: string): string {
  return `no clean-merge proof (${reason})`;
}

export interface CleanMergeHeads {
  approved: string;
  head: string;
  main: string;
}

// Git returns stdout only for commands that exited successfully.
export type Git = (...args: string[]) => string | undefined;

/** The file names and before/after modes of a Git diff, without object IDs. */
function fileModes(git: Git, base: string, head: string) {
  const raw = git(
    'diff',
    '--raw',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    base,
    head,
    '--',
  );
  if (!raw?.endsWith('\0') || raw.includes('\uFFFD')) return undefined;
  const entries = raw.slice(0, -1).split('\0');
  const modes: string[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    const mode = /^:(\d{6} \d{6}) [0-9a-f]+ [0-9a-f]+ [ADMT]$/.exec(
      entries[i]!,
    );
    const name = entries[i + 1];
    if (!mode || !name) return undefined;
    modes.push(JSON.stringify([name, mode[1]]));
  }
  return modes.sort().join('\n');
}

/** Reproduce each merge on the approved head's first-parent path and compare file modes. */
export function cleanMergeProblem(
  git: Git,
  { approved, head, main }: CleanMergeHeads,
): string | undefined {
  if (![approved, head, main].every((sha) => SHA.test(sha)))
    return unproven('invalid commit ID');
  if (approved === head) return undefined;
  const commits = git(
    'log',
    '--first-parent',
    '--format=%H %P %T',
    `${approved}..${head}`,
    '--',
  );
  if (!commits?.trim())
    return unproven('approved head is outside the merge history');
  const mainLine = git('rev-list', '--first-parent', main, '--');
  if (!mainLine?.trim()) return unproven('main history could not be verified');
  const mainCommits = new Set(mainLine.trim().split('\n'));
  let next = head;
  for (const line of commits.trim().split('\n')) {
    const [commit, first, second, tree, extra] = line.split(' ');
    if (
      commit !== next ||
      extra !== undefined ||
      !first ||
      !second ||
      !tree ||
      ![first, second, tree].every((sha) => SHA.test(sha))
    )
      return unproven('history contains a commit other than a merge of main');
    if (!mainCommits.has(second))
      return unproven('merge parent is outside main');
    const merged = git('merge-tree', '--write-tree', first, second)?.trim();
    if (merged !== tree)
      return unproven('Git could not reproduce a conflict-free merge tree');
    next = first;
  }
  if (next !== approved)
    return unproven('approved head is outside the merge history');

  const oldBase = git('merge-base', '--all', main, approved)?.trim();
  const newBase = git('merge-base', '--all', main, head)?.trim();
  if (!oldBase || !newBase || !SHA.test(oldBase) || !SHA.test(newBase))
    return unproven('merge base could not be verified');
  const before = fileModes(git, oldBase, approved);
  const after = fileModes(git, newBase, head);
  if (before === undefined || after === undefined)
    return unproven('file modes could not be read');
  if (before !== after) return unproven('file modes differ');
  return undefined;
}

/** Fetch immutable objects in a disposable bare repository. No PR files are checked out. */
export function verifyCleanMerge(
  repository: string,
  heads: CleanMergeHeads,
  { scratch }: { scratch: string },
): string | undefined {
  if (
    !REPOSITORY.test(repository) ||
    repository.split('/').some((part) => part === '.' || part === '..') ||
    ![heads.approved, heads.head, heads.main].every((sha) => SHA.test(sha))
  )
    return unproven('invalid repository or commit ID');
  if (!scratch || !isAbsolute(scratch) || scratch.includes('\0'))
    return unproven('invalid scratch root');
  let directory: string | undefined;
  try {
    directory = mkdtempSync(join(scratch, 'review-clean-merge-'));
    const url = `https://github.com/${repository}.git`;
    const env: NodeJS.ProcessEnv = {
      ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
      TMPDIR: scratch,
      GIT_ATTR_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      ...(process.env.GH_TOKEN !== undefined
        ? { GH_TOKEN: process.env.GH_TOKEN }
        : {}),
      ...(process.env.HOME !== undefined ? { HOME: process.env.HOME } : {}),
      ...(process.env.XDG_CONFIG_HOME !== undefined
        ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
        : {}),
      ...(process.env.GH_CONFIG_DIR !== undefined
        ? { GH_CONFIG_DIR: process.env.GH_CONFIG_DIR }
        : {}),
    };
    const deadline = Date.now() + 90_000;
    const git: Git = (...args) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return undefined;
      const result = spawnSync(
        'git',
        [
          '--no-replace-objects',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'http.followRedirects=false',
          '-c',
          'credential.helper=!gh auth git-credential',
          ...args,
        ],
        {
          cwd: directory,
          env,
          encoding: 'utf8',
          timeout: remaining,
          maxBuffer: 4 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      return result.status === 0 && !result.signal ? result.stdout : undefined;
    };
    if (
      git('init', '--bare', '--quiet', '--template=') === undefined ||
      git('remote', 'add', 'origin', url) === undefined ||
      git(
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-recurse-submodules',
        '--filter=blob:none',
        'origin',
        ...new Set([heads.approved, heads.head, heads.main]),
      ) === undefined
    )
      return unproven('could not fetch the reviewed commits');
    return cleanMergeProblem(git, heads);
  } catch {
    return unproven('could not verify the reviewed commits');
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}
