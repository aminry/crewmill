import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupGit } from './worktree-evidence.ts';
import type { Runner } from './runner.ts';

// Cached tracking refs alone cannot prove a push. Check each local tip against
// the server's current heads and tags, including detached HEAD and stashes.
export function checkoutHold(folder: string, run: Runner): string | null {
  const dir = join(folder, '.git');
  const stat = (file: string) =>
    lstatSync(join(dir, file), { throwIfNoEntry: false });
  if (!lstatSync(dir).isDirectory()) return 'linked worktree';
  if (
    [
      'commondir',
      'modules',
      'worktrees',
      'rebase-apply',
      'rebase-merge',
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'index.lock',
      'BISECT_LOG',
      'sequencer',
      'refs/bisect',
      'info/grafts',
      'objects/info/alternates',
      'objects/info/http-alternates',
    ].some((file) => stat(file)) ||
    lstatSync(join(folder, '.gitmodules'), { throwIfNoEntry: false })
  )
    return 'unsupported checkout layout';
  const config = stat('config');
  if (!config?.isFile() || config.nlink !== 1 || config.size > 65536)
    return 'untrusted repository configuration';

  // Read literal values only. Git must not discover the checkout while
  // reading its configuration or contacting the publishing server.
  const git = (...args: string[]) => {
    const reply = run('git', args, {
      cwd: '/',
      timeoutMs: 15000,
      env: {
        PATH: process.env.PATH,
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: 'https',
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_LAZY_FETCH: '1',
      },
    });
    return !reply.signal && reply.code === 0 ? reply.stdout.trim() : null;
  };
  const read = (file: string) =>
    git(
      'config',
      '--no-includes',
      '--file',
      join(dir, file),
      '--null',
      '--list',
    );
  const layout = stat('config.worktree');
  if (layout) {
    if (!layout.isFile() || layout.nlink !== 1 || layout.size > 4096)
      return 'untrusted worktree configuration';
    const raw = read('config.worktree');
    if (
      !raw?.endsWith('\0') ||
      raw
        .slice(0, -1)
        .split('\0')
        .some(
          (line) => !/^core\.sparsecheckout(cone)?\n(true|false)$/.test(line),
        )
    )
      return 'untrusted worktree configuration';
  }
  const settings = read('config');
  if (!settings?.endsWith('\0')) return 'untrusted repository configuration';
  let origin = '';
  for (const line of settings.slice(0, -1).split('\0')) {
    const [key, value, ...extra] = line.split('\n');
    if (!key || value === undefined || extra.length)
      return 'untrusted repository configuration';
    if (key === 'remote.origin.url') {
      if (
        origin ||
        !/^(https:\/\/github\.com\/|git@github\.com:)[\w.-]+\/[\w.-]+$/.test(
          value,
        )
      )
        return 'unverified GitHub origin';
      origin = value.replace('git@github.com:', 'https://github.com/');
    } else if (
      !/^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|sparsecheckout|sparsecheckoutcone)|extensions\.(worktreeconfig|objectformat)|remote\.origin\.(fetch|tagopt|promisor|partialclonefilter)|branch\.[^\n]+\.(remote|merge)|user\.(name|email)|commit\.gpgsign)$/.test(
        key,
      ) ||
      (key === 'core.bare' && value !== 'false')
    )
      return 'untrusted repository configuration';
  }
  if (!origin) return 'unverified GitHub origin';
  const localGit = (...args: string[]) =>
    git(
      '--no-replace-objects',
      ...cleanupGit,
      '-c',
      'core.hooksPath=/dev/null',
      '--git-dir=' + dir,
      '--work-tree=' + folder,
      ...args,
    );
  // An index gitlink can launch a child Git in an unchecked repository
  // without any .gitmodules file. A deleted gitlink still occurs in HEAD.
  const indexed = localGit('ls-files', '--stage', '-z');
  const committed = localGit('ls-tree', '-r', '-z', 'HEAD');
  if (indexed === null || committed === null)
    return 'unreadable gitlink evidence';
  if (
    [indexed, committed].some((entries) =>
      entries.split('\0').some((entry) => entry.startsWith('160000 ')),
    )
  )
    return 'contains a gitlink';
  if (
    localGit(
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored=matching',
      '--ignore-submodules=all',
    ) !== ''
  )
    return 'dirty or untracked files, or unreadable checkout';
  if (localGit('stash', 'list') !== '') return 'stash or unreadable stash';
  if (
    localGit('worktree', 'list', '--porcelain')?.split('worktree ').length !== 2
  )
    return 'linked worktrees';
  const flags = localGit('ls-files', '-v', '-z');
  if (
    flags === null ||
    flags.split('\0').some((line) => line && !line.startsWith('H ')) ||
    localGit('for-each-ref', 'refs/replace') !== ''
  )
    return 'uncertain index or replacement refs';
  const tips = git('ls-remote', '--refs', origin);
  const refs = localGit('for-each-ref', '--format=%(objectname)');
  const head = localGit('rev-parse', '--verify', 'HEAD');
  if (!tips || refs === null || !head) return 'cannot verify published commits';
  const published = new Set(
    tips.split('\n').map((line) => line.split('\t')[0]),
  );
  const local = new Set([head, ...refs.split('\n').filter(Boolean)]);
  for (const tip of published) if (tip) local.delete(tip);

  // A shallow checkout may not know every advertised tip. Only a locally
  // present, freshly verified published tip can cover an older local commit.
  const known = localGit('rev-list', '--no-walk', '--all');
  if (!known) return 'cannot verify published commits';
  const present = known.split('\n').filter((tip) => published.has(tip));
  if (
    !present.length ||
    localGit(
      'rev-list',
      '--max-count=1',
      '--all',
      '--reflog',
      'HEAD',
      ...local,
      '--not',
      ...present,
    ) !== ''
  )
    return 'unpushed commit';
  return null;
}
