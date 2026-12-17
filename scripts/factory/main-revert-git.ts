// Build the inverse of one squash landing in a disposable checkout.
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { PRODUCT } from './project.ts';
import type { Runner } from './runner.ts';
import { ensureScratchRoot } from './scratch.ts';

const REMOTE = `https://github.com/${PRODUCT.repo}.git`;
const SHA = /^[0-9a-f]{40}$/;

export function pushRevert(
  run: Runner,
  scratch: string,
  sha: string,
  branch: string,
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
  const git = (...args: string[]) => {
    const result = run('git', [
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
      ...args,
    ]);
    if (result.code !== 0) throw new Error('revert git command failed');
    return result.stdout;
  };
  try {
    git('init', '--quiet', '--template=');
    git(
      'fetch',
      '--quiet',
      '--no-tags',
      '--depth=2',
      REMOTE,
      `refs/heads/${PRODUCT.base}`,
    );
    if (git('rev-parse', 'FETCH_HEAD').trim() !== sha) return null;
    const parents = git('show', '-s', '--format=%P', sha).trim();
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
      if (
        git('show', '-s', '--format=%P', head).trim() !== sha ||
        git('rev-parse', `${head}^{tree}`).trim() !== tree
      )
        throw new Error('existing revert branch does not match the landing');
      return { head, paths };
    }
    git('checkout', '--quiet', '--detach', sha);
    git('revert', '--no-commit', sha);
    if (git('write-tree').trim() !== tree)
      throw new Error('revert tree differs from the parent');
    git('commit', '--no-verify', '-m', `Revert main landing ${sha}`);
    const head = git('rev-parse', 'HEAD').trim();
    git('push', '--quiet', REMOTE, `${head}:${ref}`);
    return { head, paths };
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}
