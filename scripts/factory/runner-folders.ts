import { containerPolicy, retireContainers } from './runner-container.ts';
import {
  readFileSync,
  writeFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { realRunner, type Runner } from './runner.ts';
import { names, walk } from './scratch-tree.ts';
import {
  cleanupGit,
  cleanupStatus,
  worktreeIdentity,
  type ExpectedWorktree,
} from './worktree-evidence.ts';

export interface FolderReading {
  path: string;
  newest: number;
  keep?: string;
}
export type Removal =
  | { path: string; newest: number }
  | { path: string; repository: string; expected: ExpectedWorktree };

function root(home: string, name: string) {
  const path = join(home, name);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    throw Error('linked root');
  return path;
}

// Fetch is the only command given a grant. Neither the URL nor the
// worktree config carries a credential into a turn.
export function workspaceGit(
  home: string,
  cwd: string,
  args: string[],
  token?: string,
  containers = !!containerPolicy(home),
) {
  const env = {
    ...process.env,
    PATH: join(home, 'bin') + ':' + process.env.PATH,
    CREWMILL_RELAY_SOCKET: containers
      ? join(home, 'forward', 'relay.sock')
      : join(home, 'relay.sock'),
    CREWMILL_RELAY_TOKEN: token,
  };
  const run = (args: string[]) =>
    realRunner('git', ['-C', cwd, ...args], { env, timeoutMs: 120000 });
  if (token) {
    const project = basename(cwd);
    if (
      !/^[a-zA-Z0-9_-]+$/.test(project) ||
      dirname(cwd) !== root(home, 'checkouts')
    )
      throw Error('invalid checkout');
    const origin = 'crewmill::' + project;
    mkdirSync(root(home, 'worktrees'), { recursive: true, mode: 0o700 });
    if (!existsSync(join(cwd, '.git'))) {
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const init = run(['init', '-q']);
      if (init.code) return init;
    }
    const remotes = run(['remote']);
    if (remotes.code) return remotes;
    if (!remotes.stdout.split('\n').includes('origin')) {
      const added = run(['remote', 'add', 'origin', origin]);
      if (added.code) return added;
    }
    const url = run(['remote', 'get-url', 'origin']);
    if (url.code || url.stdout.trim() !== origin)
      throw Error('unexpected checkout origin');
  }
  if (
    containers &&
    dirname(cwd) === join(home, 'checkouts') &&
    args[0] === 'worktree'
  ) {
    const rootDir = root(home, 'private');
    const project = basename(cwd);
    if (args[1] === 'add') {
      const path = args.at(-2)!;
      const branch = args[2] === '-b' ? args[3]! : args.at(-1)!;
      const source = args[2] === '-b' ? args.at(-1)! : 'refs/heads/' + branch;
      if (
        !/^[a-zA-Z0-9_-]+$/.test(project) ||
        resolve(path) !== path ||
        dirname(path) !== join(home, 'worktrees') ||
        existsSync(path) ||
        !/^refs\/(heads|remotes\/origin)\//.test(source)
      )
        throw Error('invalid private checkout');
      const parent = join(rootDir, basename(path));
      const checkout = join(parent, 'checkout');
      for (const one of [parent, checkout, join(checkout, '.git')])
        if (lstatSync(one, { throwIfNoEntry: false })?.isSymbolicLink())
          throw Error('linked private checkout');
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (
        existsSync(join(parent, 'project')) &&
        readFileSync(join(parent, 'project'), 'utf8') !== project
      )
        throw Error('different private project');
      writeFileSync(join(parent, 'project'), project);
      const init = run(['init', '-q', checkout]);
      if (init.code) return init;
      const git = (words: string[]) =>
        realRunner('git', ['-C', checkout, ...words], {
          env,
          timeoutMs: 120000,
        });
      const fetch = git(['fetch', '--no-tags', cwd, source + ':' + source]);
      if (fetch.code) return fetch;
      const remotes = git(['remote']);
      if (remotes.code) return remotes;
      if (!remotes.stdout.split('\n').includes('origin')) {
        const add = git(['remote', 'add', 'origin', 'crewmill::' + project]);
        if (add.code) return add;
      }
      return git(args);
    }
    if (args.join(' ') === 'worktree list --porcelain' && existsSync(rootDir)) {
      const listing = run(args);
      for (const slug of readdirSync(rootDir)) {
        const parent = join(rootDir, slug);
        if (
          !existsSync(join(parent, 'project')) ||
          readFileSync(join(parent, 'project'), 'utf8') !== project
        )
          continue;
        const one = realRunner(
          'git',
          ['-C', join(parent, 'checkout'), ...args],
          { env },
        );
        if (one.code) return one;
        const linked = one.stdout.indexOf('\n\n');
        if (linked >= 0) listing.stdout += one.stdout.slice(linked + 2);
      }
      return listing;
    }
  }
  return run(args);
}

function inUse(home: string, active: string[], path: string) {
  return active.some(
    (one) => one === home || one === path || one.startsWith(path + '/'),
  );
}

function openPaths(run: Runner) {
  const files = run('lsof', ['-n', '-P', '-Fn']);
  const open = files.stdout
    .split('\n')
    .filter((line) => line.startsWith('n/'))
    .map((line) => line.slice(1));
  if (
    files.signal ||
    files.stderr.startsWith('Error:') ||
    !open.includes(process.cwd())
  )
    return undefined;
  return (path: string) =>
    open.some((file) => file === path || file.startsWith(path + '/'));
}

export function inspectFolders(
  home: string,
  active: string[],
  run: Runner = realRunner,
  only?: string,
) {
  const scratch = root(home, 'scratch');
  const trees = root(home, 'worktrees');
  const scratchFolders = only ? [only] : folders(scratch);
  if (!scratchFolders.length) return { scratch: [], worktrees: folders(trees) };
  const ps = run('ps', ['-axww', '-o', 'command=']);
  const open = openPaths(run);
  function inspect(path: string): FolderReading {
    const hold = (keep: string) => ({ path, newest: 0, keep });
    if (inUse(home, active, path)) return hold('a turn is running');
    if (lstatSync(path).uid !== process.getuid?.())
      return hold('another user owns it');
    if (ps.code || !open) return hold('process evidence unavailable');
    if (open(path)) return hold('a process has it open');
    if (names(ps.stdout, basename(path)))
      return hold('a running command names it');
    const tree = walk({ lstat: lstatSync }, scratch, path, Infinity);
    return 'keep' in tree ? hold(tree.keep) : { path, newest: tree.newest };
  }
  function folders(dir: string) {
    return existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true })
          .filter((one) => one.isDirectory())
          .map((one) => join(dir, one.name))
      : [];
  }
  return { scratch: scratchFolders.map(inspect), worktrees: folders(trees) };
}

export function removeFolder(
  home: string,
  item: Removal,
  active: string[],
  run: Runner = realRunner,
  containers = !!containerPolicy(home),
) {
  const { path } = item;
  // Only direct children qualify. Check the roots and child again on
  // the runner, even if the installation saw a safe listing.
  if (lstatSync(home).isSymbolicLink()) throw Error('linked runner home');
  if (
    path !== resolve(path) ||
    !['scratch', 'worktrees'].some((name) => dirname(path) === root(home, name))
  )
    throw Error('unsafe removal path');

  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found && !found.isDirectory()) throw Error('unsafe removal path');
  if (dirname(path) === join(home, 'scratch')) {
    if (!found) throw Error('missing scratch path');
    if (!('newest' in item)) throw Error('missing scratch reading');
    const entry = inspectFolders(home, active, run, path).scratch[0];
    if (!entry || entry.keep || entry.newest !== item.newest)
      throw Error('scratch changed or in use');
    rmSync(path, { recursive: true });
  } else {
    if (
      !('repository' in item) ||
      resolve(item.repository) !== item.repository ||
      dirname(item.repository) !== root(home, 'checkouts') ||
      !lstatSync(item.repository).isDirectory()
    )
      throw Error('invalid repository');
    if (inUse(home, active, path)) throw Error('worktree in use');
    const repository = containers
      ? join(home, 'private', basename(path), 'checkout')
      : item.repository;
    if (
      containers &&
      readFileSync(join(dirname(repository), 'project'), 'utf8') !==
        basename(item.repository)
    )
      throw Error('foreign private checkout');
    const registration = () => {
      const listing = workspaceGit(home, repository, [
        'worktree',
        'list',
        '--porcelain',
      ]);
      if (listing.code) throw Error('unknown repository');
      return {
        current: worktreeIdentity(listing.stdout, repository, path),
        listing,
      };
    };
    if (!found) {
      const { current, listing } = registration();
      if (item.expected !== 'missing' || current !== 'missing')
        throw Error('worktree changed');
      // A previous remove may have committed but its reply was lost.
      // Verify the clone and forget only this registration, if still there.
      if (listing.stdout.split('\n').includes('worktree ' + path)) {
        const forgotten = workspaceGit(home, repository, [
          ...cleanupGit,
          'worktree',
          'remove',
          '--',
          path,
        ]);
        if (forgotten.code) throw Error('cannot forget missing worktree');
      }
      return { removed: true };
    }
    if (
      lstatSync(path).dev !== lstatSync(join(home, 'worktrees')).dev ||
      lstatSync(path).uid !== process.getuid?.()
    )
      throw Error('foreign worktree');
    if (!lstatSync(join(path, '.git')).isFile())
      throw Error('not a linked git worktree');
    const common = workspaceGit(home, path, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]);
    if (
      common.code ||
      common.stdout.trim() !== join(repository, '.git') ||
      !lstatSync(join(repository, '.git')).isDirectory()
    )
      throw Error('foreign worktree');
    const { current } = registration();
    if (
      current === 'missing' ||
      !item.expected ||
      item.expected === 'missing' ||
      current.branch !== item.expected.branch ||
      current.head !== item.expected.head
    )
      throw Error('worktree changed');
    const status = workspaceGit(home, path, cleanupStatus());
    if (status.code) throw Error('worktree unreadable');
    if (status.stdout) return { removed: false, dirty: true };
    const open = openPaths(run);
    if (!open || open(path)) throw Error('worktree open or unreadable');
    if (containers) {
      const pushed = workspaceGit(home, path, [
        'rev-parse',
        '--verify',
        'refs/remotes/origin/' + current.branch?.slice('refs/heads/'.length),
      ]);
      if (pushed.code || pushed.stdout.trim() !== current.head)
        return { removed: false, dirty: true };
      retireContainers(home, path);
    }
    const removed = workspaceGit(home, repository, [
      ...cleanupGit,
      'worktree',
      'remove',
      '--',
      path,
    ]);
    if (removed.code) throw Error('git refused worktree removal');
    if (containers)
      rmSync(dirname(repository), { recursive: true, force: true });
  }
  return { removed: true };
}
