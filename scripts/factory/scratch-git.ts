// A disposable bare repository in the scratch root that fetches exact commits
// from GitHub and runs git on their objects alone: nothing is checked out, no
// hook, user or system configuration applies, and nothing of a pull request
// runs. The merge job's clean-merge proof (review-clean-merge.ts) and the
// delta review's own change (review-delta.ts) read commits through it.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

/** A git command's exit code, null when it was ended or failed to run, and its output. */
export interface GitResult {
  code: number | null;
  stdout: string;
}

export type ScratchGit = (...args: string[]) => GitResult;

/** Whether `repository` is an `owner/name` that cannot leave GitHub's namespace. */
export const validRepository = (repository: string) =>
  REPOSITORY.test(repository) &&
  !repository.split('/').some((part) => part === '.' || part === '..');

export const validScratch = (scratch: string) =>
  !!scratch && isAbsolute(scratch) && !scratch.includes('\0');

export interface ScratchRepositoryOptions {
  /** The scratch root the repository is made in, and git's TMPDIR. */
  scratch: string;
  /** The repository folder's name before its random suffix. */
  prefix: string;
  /** How long every git command together may take. */
  timeoutMs: number;
  /** The most output one command may give. */
  maxBuffer?: number;
  /** Where to fetch from; GitHub's URL of `repository` when absent (tests point it at a local bare repository). */
  url?: string;
}

/**
 * Run `use` with git in a new bare repository whose `origin` is `repository`,
 * and remove the repository after. `fetch` fetches exact commits without their
 * blobs, which later commands read on demand. Throws for an invalid repository
 * or scratch root, and when the repository cannot be made.
 */
export function withScratchRepository<T>(
  repository: string,
  options: ScratchRepositoryOptions,
  use: (git: ScratchGit, fetch: (...commits: string[]) => boolean) => T,
): T {
  if (!validRepository(repository)) throw new Error('Invalid repository');
  if (!validScratch(options.scratch)) throw new Error('Invalid scratch root');
  let directory: string | undefined;
  try {
    directory = mkdtempSync(join(options.scratch, options.prefix));
    const env: NodeJS.ProcessEnv = {
      ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
      TMPDIR: options.scratch,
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
    const deadline = Date.now() + options.timeoutMs;
    const cwd = directory;
    const git: ScratchGit = (...args) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { code: null, stdout: '' };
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
          cwd,
          env,
          encoding: 'utf8',
          timeout: remaining,
          maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      return {
        code: result.error || result.signal ? null : result.status,
        stdout: result.stdout ?? '',
      };
    };
    if (
      git('init', '--bare', '--quiet', '--template=').code !== 0 ||
      git(
        'remote',
        'add',
        'origin',
        options.url ?? `https://github.com/${repository}.git`,
      ).code !== 0
    )
      throw new Error('The scratch repository could not be made');
    const fetch = (...commits: string[]) =>
      git(
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-recurse-submodules',
        '--filter=blob:none',
        'origin',
        ...new Set(commits),
      ).code === 0;
    return use(git, fetch);
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}
