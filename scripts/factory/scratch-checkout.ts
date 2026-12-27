import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupGit } from './worktree-evidence.ts';
import type { Runner } from './runner.ts';

// Cached tracking refs alone cannot prove a push. Check each local tip against
// the server's current heads and tags, including detached HEAD and stashes.
export function checkoutHold(folder: string, run: Runner): string | null {
  const git = (...args: string[]) => {
    const result = run(
      'git',
      [
        '--no-replace-objects',
        ...cleanupGit,
        '-c',
        'core.hooksPath=/dev/null',
        '-C',
        folder,
        ...args,
      ],
      {
        timeoutMs: 15000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_NO_LAZY_FETCH: '1',
        },
      },
    );
    return result.code === 0 ? result.stdout.trim() : null;
  };
  if (!lstatSync(join(folder, '.git')).isDirectory()) return 'linked worktree';
  if (
    git(
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored=matching',
      '--ignore-submodules=none',
    ) !== ''
  )
    return 'dirty or untracked files, or unreadable checkout';
  if (git('stash', 'list') !== '') return 'stash or unreadable stash';
  if (git('worktree', 'list', '--porcelain')?.split('worktree ').length !== 2)
    return 'linked worktrees';
  const origin = git('remote', 'get-url', 'origin');
  if (
    !origin ||
    !/^(https:\/\/github\.com\/|git@github\.com:)[\w.-]+\/[\w.-]+$/.test(origin)
  )
    return 'unverified GitHub origin';
  const tips = git('ls-remote', '--refs', 'origin');
  const refs = git('for-each-ref', '--format=%(objectname)');
  const head = git('rev-parse', '--verify', 'HEAD');
  if (!tips || refs === null || !head) return 'cannot verify published commits';
  const published = new Set(
    tips.split('\n').map((line) => line.split('\t')[0]),
  );
  const local = new Set([head, ...refs.split('\n').filter(Boolean)]);
  for (const tip of published) if (tip) local.delete(tip);
  if (!local.size) return null;
  // A shallow checkout may not know every advertised tip. Only a locally
  // present, freshly verified published tip can cover an older local commit.
  const known = git('rev-list', '--no-walk', '--all');
  if (!known) return 'cannot verify published commits';
  const present = known.split('\n').filter((tip) => published.has(tip));
  if (
    !present.length ||
    git('rev-list', '--max-count=1', ...local, '--not', ...present) !== ''
  )
    return 'unpushed commit';
  return null;
}
