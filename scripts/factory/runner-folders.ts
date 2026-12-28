import { commitRemoval } from './session-removal.ts';
import { scratchSignature } from './scratch-signature.ts';
import { checkoutHold, historyProof } from './sweep-checkout.ts';
import { reservedSession, markedSession } from './scratch-root.ts';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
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
  signature?: string;
  keep?: string;
}
export type Removal =
  | { path: string; newest: number; session?: string; signature?: string }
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
) {
  const env = {
    ...process.env,
    PATH: join(home, 'bin') + ':' + process.env.PATH,
    CREWMILL_RELAY_SOCKET: join(home, 'relay.sock'),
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
  session?: string,
) {
  const scratch = root(home, 'scratch');
  const trees = root(home, 'worktrees');
  if (session && !/^(session|review|s)-[0-9a-zA-Z_-]+$/.test(session))
    throw Error('invalid scratch name');
  const scratchFolders = only
    ? [only]
    : session
      ? lstatSync(join(scratch, session), { throwIfNoEntry: false })
        ? [join(scratch, session)]
        : []
      : folders(scratch);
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
    // Keep the existing nested checkout check even for a session whose
    // supervisor is between turns and therefore absent from the process list.
    if (session) {
      if (session !== basename(path)) return hold('another session');
      if (!lstatSync(join(path, '.factory-session'), { throwIfNoEntry: false }))
        return hold('missing session marker');
      if (!markedSession(path)) return hold('reserved for a session');
      const until = Date.now() + 30_000;
      const before = scratchSignature(path, until);
      const proof = historyProof(run, until);
      const tree = walk(
        { lstat: lstatSync },
        scratch,
        path,
        Infinity,
        (folder) =>
          checkoutHold(folder, run, undefined, proof, until) ?? undefined,
        true,
        until,
      );
      if ('keep' in tree) return hold(tree.keep);
      if (before !== scratchSignature(path, until))
        return hold('folder changed during inspection');
      return { path, newest: tree.newest, signature: before };
    }
    const tree = walk({ lstat: lstatSync }, scratch, path, Infinity);
    if ('keep' in tree) return hold(tree.keep);
    // The installation's existing two-pass logic still protects review
    // workspaces. A valid review marker is refreshed on every new turn.
    if (
      reservedSession(path) &&
      !(basename(path).startsWith('review-') && markedSession(path))
    )
      return hold('reserved for a session');
    return { path, newest: tree.newest };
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
  finish: (path: string, commit: () => void) => void = (_path, commit) =>
    commit(),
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
    if (
      item.session &&
      !/^(session|review|s)-[a-zA-Z0-9_-]+$/.test(item.session)
    )
      throw Error('invalid scratch name');
    const entry = inspectFolders(home, active, run, path, item.session)
      .scratch[0];
    if (
      !entry ||
      entry.keep ||
      entry.newest !== item.newest ||
      (item.session && (!item.signature || entry.signature !== item.signature))
    )
      throw Error('scratch changed or in use');
    finish(path, () => {
      const final = lstatSync(path);
      if (
        found.dev !== final.dev ||
        found.ino !== final.ino ||
        !final.isDirectory() ||
        final.uid !== process.getuid?.()
      )
        throw Error('scratch replaced');
      if (item.session && !markedSession(path))
        throw Error('invalid session marker');
      if (item.session) {
        if (scratchSignature(path, Date.now() + 5000) !== item.signature)
          throw Error('scratch changed while finishing');
        commitRemoval(dirname(path), item.session, final.dev + ':' + final.ino);
      } else rmSync(path, { recursive: true });
    });
  } else {
    if (
      !('repository' in item) ||
      resolve(item.repository) !== item.repository ||
      dirname(item.repository) !== root(home, 'checkouts') ||
      !lstatSync(item.repository).isDirectory()
    )
      throw Error('invalid repository');
    if (inUse(home, active, path)) throw Error('worktree in use');
    const registration = () => {
      const listing = workspaceGit(home, item.repository, [
        'worktree',
        'list',
        '--porcelain',
      ]);
      if (listing.code) throw Error('unknown repository');
      return {
        current: worktreeIdentity(listing.stdout, item.repository, path),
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
        const forgotten = workspaceGit(home, item.repository, [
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
      common.stdout.trim() !== join(item.repository, '.git') ||
      !lstatSync(join(item.repository, '.git')).isDirectory()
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
    const removed = workspaceGit(home, item.repository, [
      ...cleanupGit,
      'worktree',
      'remove',
      '--',
      path,
    ]);
    if (removed.code) throw Error('git refused worktree removal');
  }
  return { removed: true };
}
