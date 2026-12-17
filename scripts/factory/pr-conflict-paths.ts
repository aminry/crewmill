import { mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { PRODUCT } from './project.ts';
import { checkoutGit, PRODUCT_DIR } from './project-bootstrap.ts';
import type { Runner } from './runner.ts';
import { defaultScratchRoot, ensureScratchRoot } from './scratch.ts';

const SHA = /^[0-9a-f]{40}$/;
const unsafePath = /[^a-zA-Z0-9_./-]/;

/** Test exact commits without checking out PR code or using the product's Git config. */
export function inspectDraftMerge(
  run: Runner,
  number: number,
  base: string,
  head: string,
  scratch = defaultScratchRoot(),
  productDir = PRODUCT_DIR,
): { state: 'clean' | 'conflicts' | 'unavailable'; paths: string[] } {
  const unavailable = { state: 'unavailable' as const, paths: [] as string[] };
  if (
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    !SHA.test(base) ||
    !SHA.test(head)
  )
    return unavailable;
  const checked = ensureScratchRoot(scratch, {
    uid: process.getuid!(),
    home: homedir(),
    repo: resolve(import.meta.dirname, '../..'),
  });
  if ('refused' in checked) return unavailable;
  const checkout = mkdtempSync(join(checked.root, 'pr-conflict-'));
  try {
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
      ),
      GIT_ATTR_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    // Reuse only the trusted checkout's object store, never its config or index.
    const objects = checkoutGit(
      productDir,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'objects',
    ).trim();
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
    const git = (...args: string[]) =>
      run(
        'git',
        [
          '--no-replace-objects',
          '-C',
          checkout,
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'credential.helper=!gh auth git-credential',
          ...args,
        ],
        { env, timeoutMs: 15_000 },
      );
    if (git('init', '--bare', '--quiet', '--template=').code !== 0)
      return unavailable;

    const hasBase = git('cat-file', '-e', base + '^{commit}').code === 0;
    if (!hasBase || git('cat-file', '-e', head + '^{commit}').code !== 0) {
      // Alternates make objects visible but give fetch no refs to negotiate from.
      const tip = hasBase
        ? base
        : checkoutGit(
            productDir,
            'rev-parse',
            '--verify',
            'HEAD^{commit}',
          ).trim();
      if (!SHA.test(tip)) return unavailable;
      if (
        git(
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-recurse-submodules',
          '--negotiation-tip',
          tip,
          `https://github.com/${PRODUCT.repo}.git`,
          `refs/heads/${PRODUCT.base}`,
          `refs/pull/${number}/head`,
        ).code !== 0
      )
        return unavailable;
    }
    const merge = git(
      'merge-tree',
      '--write-tree',
      '--name-only',
      '--no-messages',
      '-z',
      base,
      head,
    );
    const [tree, ...paths] = merge.stdout.split('\0');
    if (!tree || !SHA.test(tree.trim()) || merge.signal) return unavailable;
    if (merge.code === 0) return { state: 'clean', paths: [] };
    if (merge.code !== 1) return unavailable;
    const conflicts = paths
      .filter(
        (path) =>
          path.length <= 180 &&
          !unsafePath.test(path) &&
          !path
            .split('/')
            .some((part) => !part || part === '.' || part === '..'),
      )
      .slice(0, 10);
    return { state: 'conflicts', paths: conflicts };
  } catch {
    return unavailable;
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}

/** Look up paths for the exact commits GitHub observed. */
export function draftConflictPaths(
  ...args: Parameters<typeof inspectDraftMerge>
): string[] {
  return inspectDraftMerge(...args).paths;
}
