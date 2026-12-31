import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { validRepository } from './scratch-git.ts';

export function githubRepo(url: string) {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(
      url,
    );
  return match && validRepository(match[1]!)
    ? match[1]!.toLowerCase()
    : undefined;
}

export const MISSING_INDEX = 'missing Git index';

export function indexProblem(metadata: string) {
  const index = lstatSync(join(metadata, 'index'), { throwIfNoEntry: false });
  if (!index) return MISSING_INDEX;
  if (!index.isFile()) return 'invalid Git index';
}

export function metadataProblem(
  metadata: string,
  options?: { allowWorktrees?: boolean },
) {
  for (const path of [
    ...(options?.allowWorktrees ? [] : ['worktrees']),
    'modules',
    'rebase-apply',
    'rebase-merge',
    'MERGE_HEAD',
    'REBASE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'index.lock',
    'BISECT_LOG',
    'BISECT_START',
    'sequencer',
    'refs/bisect',
    'refs/rewritten',
    'info/grafts',
    'objects/info/alternates',
  ])
    if (lstatSync(join(metadata, path), { throwIfNoEntry: false }))
      return 'linked worktree or unfinished git operation';
}

export function checkoutChanges(
  git: (...args: string[]) => string,
  review = false,
) {
  if (
    git('for-each-ref', 'refs/stash', 'refs/replace') ||
    git('worktree', 'list', '--porcelain', '-z').split('worktree ').length !==
      2 ||
    git('ls-files', '-v', '-z')
      .split('\0')
      .some((line) => line && !line.startsWith('H ')) ||
    git(
      'status',
      '--porcelain=v1',
      '-z',
      ...(review
        ? ['--untracked-files=no']
        : ['--untracked-files=all', '--ignored']),
      '--ignore-submodules=none',
    )
  )
    return 'checkout has unsaved files, stash or uncertain state';
}
