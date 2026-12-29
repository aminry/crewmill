import { gitEnvironment } from './project-bootstrap.ts';
import { checkRange } from '../ci/check-commit-identities.ts';
import { commitEnvironment } from './commit-identity.ts';
// Build the inverse of one squash landing in a disposable checkout.
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { PRODUCT, COMMIT_IDENTITY } from './project.ts';
import type { Runner } from './runner.ts';
import { ensureScratchRoot } from './scratch.ts';

const REMOTE = `https://github.com/${PRODUCT.repo}.git`;
/** The subject of a factory main-red revert; `revert-lane.ts` reads it. */
export const MAIN_REVERT_SUBJECT = 'Revert main landing';
const SHA = /^[0-9a-f]{40}$/;
// Match main-safety-github.ts's 201-commit history window plus parent slack.
const HISTORY_DEPTH = 205;

export interface PushRevertOptions {
  /**
   * When true (default, push reds), revert only when `sha` is still the base
   * branch tip. When false (main-safety attribution), revert `sha` on top of
   * the current base branch tip when `sha` is in its first-parent history and
   * the inverse applies cleanly without being a no-op.
   */
  requireHead?: boolean;
}

export function pushRevert(
  run: Runner,
  scratch: string,
  sha: string,
  branch: string,
  { requireHead = true }: PushRevertOptions = {},
): { head: string; paths: string[] } | null {
  if (
    !SHA.test(sha) ||
    !/^[a-z][a-z0-9-]*\/revert-main-[0-9a-f]{40}$/.test(branch)
  )
    throw new Error('invalid revert target');

  const checked = ensureScratchRoot(scratch, {
    uid: process.getuid!(),
    home: homedir(),
    repo: resolve(import.meta.dirname, '../..'),
  });
  if ('refused' in checked) throw new Error(checked.refused);
  const checkout = mkdtempSync(join(checked.root, 'main-revert-'));
  const identity = COMMIT_IDENTITY ?? {
    name: 'Factory Branch Updater',
    email: 'factory@users.noreply.github.com',
  };
  const jobEnv = {
    ...gitEnvironment(),
    GIT_TERMINAL_PROMPT: '0',
    ...commitEnvironment(identity, '/dev/null'),
  };
  const runGit = (...args: string[]) =>
    run(
      'git',
      [
        '-C',
        checkout,
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'push.followTags=false',
        // Argument-only runners also need the job identity.
        '-c',
        'user.name=' + identity.name,
        '-c',
        'user.email=' + identity.email,
        ...args,
      ],
      { env: jobEnv },
    );
  const git = (...args: string[]) => {
    const result = runGit(...args);
    if (result.code !== 0) throw new Error('revert git command failed');
    return result.stdout;
  };
  try {
    git('init', '--quiet', '--template=');
    git(
      'fetch',
      '--quiet',
      '--no-tags',
      `--depth=${requireHead ? 2 : HISTORY_DEPTH}`,
      REMOTE,
      `refs/heads/${PRODUCT.base}`,
    );
    const baseHead = git('rev-parse', 'FETCH_HEAD').trim();
    const firstParents = requireHead
      ? [baseHead]
      : git('rev-list', '--first-parent', baseHead).trim().split('\n');
    const shaIndex = firstParents.indexOf(sha);
    if (requireHead ? baseHead !== sha : shaIndex < 0) return null;
    const parents = git('show', '-s', '--format=%P', sha).trim();
    if (!requireHead && !parents && shaIndex === firstParents.length - 1)
      return null;
    if (!SHA.test(parents)) throw new Error('landing is not a squash commit');
    const tree = git('rev-parse', `${parents}^{tree}`).trim();
    const paths = git('diff', '--name-only', '--no-renames', '-z', parents, sha)
      .split('\0')
      .filter(Boolean);
    if (!paths.length) throw new Error('landing has no changes');
    const ref = `refs/heads/${branch}`;
    const existing = git('ls-remote', '--refs', REMOTE, ref);
    if (existing) {
      git('fetch', '--quiet', '--no-tags', '--depth=2', REMOTE, ref);
      const head = git('rev-parse', 'FETCH_HEAD').trim();
      const headParent = git('show', '-s', '--format=%P', head).trim();
      const headTree = git('rev-parse', `${head}^{tree}`).trim();
      if (requireHead) {
        if (headParent !== sha || headTree !== tree)
          throw new Error('existing revert branch does not match the landing');
        return { head, paths };
      }
      const parentIndex = firstParents.indexOf(headParent);
      if (!SHA.test(headParent) || parentIndex < 0 || parentIndex > shaIndex)
        throw new Error('existing revert branch does not match the landing');
      const headParentTree = git('rev-parse', `${headParent}^{tree}`).trim();
      if (headTree === headParentTree)
        throw new Error('existing revert branch does not match the landing');
      if (headParent === sha) {
        if (headTree !== tree)
          throw new Error('existing revert branch does not match the landing');
        return { head, paths };
      }
      git('checkout', '--quiet', '--detach', headParent);
      if (
        runGit('revert', '--no-commit', sha).code !== 0 ||
        git('write-tree').trim() !== headTree
      )
        throw new Error('existing revert branch does not match the landing');
      return { head, paths };
    }
    git('checkout', '--quiet', '--detach', baseHead);
    if (runGit('revert', '--no-commit', sha).code !== 0) {
      if (!requireHead) return null;
      throw new Error('revert git command failed');
    }
    const newTree = git('write-tree').trim();
    if (requireHead) {
      if (newTree !== tree)
        throw new Error('revert tree differs from the parent');
    } else if (newTree === git('rev-parse', `${baseHead}^{tree}`).trim()) {
      return null;
    }
    git('commit', '--no-verify', '-m', `${MAIN_REVERT_SUBJECT} ${sha}`);
    const head = git('rev-parse', 'HEAD').trim();
    if (checkRange([baseHead], head, checkout).length)
      throw new Error('revert commit identity refused');
    git('push', '--no-verify', '--quiet', REMOTE, `${head}:${ref}`);
    return { head, paths };
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}
