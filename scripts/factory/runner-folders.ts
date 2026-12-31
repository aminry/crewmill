import { RECOVERY_HOLD, savedState } from './container-recovery.ts';
import { REVIEW_FOLDER } from './runtime/runtime.ts';
import {
  inspectReview,
  type ReviewClone,
  type ReviewReading,
} from './runner-review.ts';
import { reservedSession, markedSession } from './scratch-root.ts';
import {
  containerPolicy,
  retireContainers,
  pendingRemoval,
  removeGuestDirectory,
  registration as readRegistration,
  registrationPath,
  inspectGit,
  checkIdle,
  stopForInspection,
  saveForInspection,
  withContainerFence,
} from './runner-container.ts';
import {
  writeFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { realRunner, type Runner } from './runner.ts';
import { names, walk, reviewDownloads } from './scratch-tree.ts';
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
  /** Only a completed inspection that found reviewer content may propose partial cleanup. */
  disposableDownloads?: true;
  reserved?: boolean;
  notes?: boolean;
  needsCompletion?: true;
  clones?: ReviewClone[];
}
export type Removal =
  | (Omit<FolderReading, 'keep'> & { downloadsOnly?: true })
  | {
      path: string;
      repository: string;
      expected: ExpectedWorktree;
      guestReportedHead?: string;
      publishedHead?: string;
    };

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
  containers = containerPolicy(home),
  runner: Runner = realRunner,
) {
  const env = {
    ...process.env,
    PATH: join(home, 'bin') + ':' + process.env.PATH,
    CREWMILL_RELAY_SOCKET: containers
      ? join(home, 'forward', 'relay.sock')
      : join(home, 'relay.sock'),
    CREWMILL_RELAY_TOKEN: token,
  };
  if (containers) {
    if (resolve(cwd) !== cwd || /[,:\r\n]/.test(cwd))
      throw Error('unsafe Git path');
    if (dirname(cwd) === root(home, 'worktrees')) {
      const data = readRegistration(home, cwd);
      if (!data) throw Error('unregistered private checkout');
      const main = join(home, 'checkouts', data.project);
      if (args.join(' ') === 'worktree list --porcelain')
        return {
          code: 0,
          stdout: 'worktree ' + main + '\n\n' + registeredTree(data),
          stderr: '',
        };
      if (
        args.join(' ') === 'rev-parse --path-format=absolute --git-common-dir'
      )
        return { code: 0, stdout: join(main, '.git') + '\n', stderr: '' };
      if (
        ![cleanupStatus().join(' '), 'rev-parse HEAD'].includes(args.join(' '))
      )
        throw Error('unsupported private Git inspection');
      let state;
      try {
        state = withContainerFence(home, cwd, () => {
          stopForInspection(home, cwd, runner);
          const archive = saveForInspection(home, cwd, runner);
          if (!archive) return;
          try {
            return savedState(archive);
          } finally {
            rmSync(archive, { recursive: true });
          }
        });
      } catch (error) {
        if (error instanceof Error && error.message === RECOVERY_HOLD)
          return { code: 1, stdout: '', stderr: RECOVERY_HOLD };
        throw error;
      }
      if (state) {
        return {
          code: 0,
          stdout:
            args[0] === 'rev-parse'
              ? state.head + '\n'
              : state.dirty
                ? 'dirty\n'
                : '',
          stderr: '',
        };
      }
      const checked = inspectGit(containers, cwd, args, runner);
      if (
        checked.stderr ||
        checked.signal ||
        typeof checked.stdout !== 'string'
      )
        throw Error('private checkout inspection failed');
      return checked;
    }
    if (
      dirname(cwd) !== root(home, 'checkouts') ||
      resolve(cwd) !== cwd ||
      !/^[a-zA-Z0-9_-]+$/.test(basename(cwd))
    )
      throw Error('outside trusted checkout');
  }
  const run = (args: string[]) =>
    runner('git', ['-C', cwd, ...args], { env, timeoutMs: 120000 });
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
        /[,:\r\n]/.test(path) ||
        resolve(path) !== path ||
        dirname(path) !== join(home, 'worktrees') ||
        existsSync(path) ||
        !/^refs\/(heads|remotes\/origin)\//.test(source)
      )
        throw Error('invalid private checkout');
      if (pendingRemoval(home, path))
        throw Error('container retirement pending');
      const file = registrationPath(home, path);
      if (existsSync(file)) throw Error('private checkout already registered');
      if (
        lstatSync(path, { throwIfNoEntry: false }) ||
        !/^[A-Za-z0-9_./-]+$/.test(branch)
      )
        throw Error('unsafe private branch or path');
      const base = run(['rev-parse', '--verify', source + '^{commit}']);
      if (base.code) return base;
      mkdirSync(rootDir, { recursive: true, mode: 0o700 });
      // Init a fresh directory exactly once. After registration no host
      // command opens its Git config, even when creation is retried.
      mkdirSync(path, { mode: 0o700 });
      let saved = false;
      try {
        const git = (...words: string[]) =>
          realRunner('git', ['-C', path, ...words], { env, timeoutMs: 120000 });
        for (const words of [
          ['init', '-q'],
          ['fetch', '--no-tags', cwd, source],
          ['remote', 'add', 'origin', 'crewmill::' + project],
          ['checkout', '-q', '--no-track', '-B', branch, 'FETCH_HEAD'],
        ]) {
          const answer = git(...words);
          if (answer.code) return answer;
        }
        writeFileSync(
          file,
          JSON.stringify({
            project,
            cwd: path,
            branch: 'refs/heads/' + branch,
            base: base.stdout.trim(),
          }),
          { flag: 'wx', mode: 0o600 },
        );
        saved = true;
        return { code: 0, stdout: '', stderr: '' };
      } finally {
        if (!saved) rmSync(path, { recursive: true, force: true });
      }
    }
    if (args.join(' ') === 'worktree list --porcelain') {
      const listing = run(args);
      if (!existsSync(rootDir) || listing.code) return listing;
      for (const name of readdirSync(rootDir)) {
        if (!name.endsWith('.json')) continue;
        try {
          const path = join(root(home, 'worktrees'), name.slice(0, -5));
          const data = readRegistration(home, path);
          if (data?.project === project && lstatSync(path).isDirectory())
            listing.stdout += '\n' + registeredTree(data);
        } catch {
          continue;
        }
      }
      return listing;
    }
  }
  if (containers && !['fetch', 'check-ref-format'].includes(args[0] ?? ''))
    throw Error('unsupported checkout command');
  return run(args);
}

function registeredTree(
  data: NonNullable<ReturnType<typeof readRegistration>>,
) {
  return (
    'worktree ' +
    data.cwd +
    '\nHEAD ' +
    data.base +
    '\nbranch ' +
    data.branch +
    '\n\n'
  );
}

// Resolve even nonexistent suffixes. A runtime can remember a now absent
// working folder below a linked parent, including /tmp on macOS.
export function folderForms(path: string): string[] {
  const answers = new Set([path]);
  for (let at = path; ; at = dirname(at)) {
    try {
      answers.add(join(realpathSync(at), path.slice(at.length)));
    } catch (error) {
      if (
        !['ENOENT', 'ENOTDIR'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        throw error;
    }
    if (dirname(at) === at) return [...answers];
  }
}
export function occupies(one: string, path: string) {
  return one === path || one.startsWith(path + '/');
}

function inUse(home: string, active: string[], path: string) {
  if (!active.length) return false;
  const roots = folderForms(path);
  return active.some(
    (one) =>
      one === home ||
      roots.some((root) => occupies(one, root)) ||
      folderForms(one).some((form) =>
        roots.some((root) => occupies(form, root)),
      ),
  );
}

function openPaths(run: Runner, cwd = process.cwd()) {
  const files = run('lsof', ['-n', '-P', '-Fn']);
  const open = files.stdout
    .split('\n')
    .filter((line) => line.startsWith('n/'))
    .map((line) => line.slice(1));
  if (
    files.signal ||
    files.stderr.startsWith('Error:') ||
    !folderForms(cwd).some((path) => open.includes(path))
  )
    return undefined;
  return (path: string) => {
    const roots = folderForms(path);
    return open.some(
      (file) =>
        roots.some((root) => occupies(file, root)) ||
        (file.includes(basename(path)) &&
          folderForms(file).some((form) =>
            roots.some((root) => occupies(form, root)),
          )),
    );
  };
}

// Several full checkouts in one folder can need more than 30 seconds at the
// sweep's low disk priority. A shorter limit keeps such a folder on every pass.
const FULL_REVIEW_MS = 120_000;

export function inspectFolders(
  home: string,
  active: string[],
  run: Runner = realRunner,
  only?: string | string[],
  scratch = root(home, 'scratch'),
  cwd = process.cwd(),
  listing?: 'shortlist' | { started: number },
  fullReviewDeadline?: number,
) {
  const trees = only ? [] : folders(root(home, 'worktrees'));
  const scratchFolders =
    typeof only === 'string' ? [only] : (only ?? folders(scratch));
  if (!scratchFolders.length) return { scratch: [], worktrees: trees };
  const ps = run('ps', ['-axww', '-o', 'command=']);
  const open = openPaths(run, cwd);
  // Only a full local review runs outside the runner queue. Use its remaining
  // time for Git as well, since a background status can exceed five seconds.
  // Scratch shares the runner queue with starts. Bound the whole batch,
  // including traversal of the remaining folders after a slow clone.
  const until =
    fullReviewDeadline === undefined
      ? Date.now() + 8000
      : Math.min(fullReviewDeadline, Date.now() + FULL_REVIEW_MS);
  function inspect(path: string): FolderReading {
    const hold = (keep: string) => ({ path, newest: 0, keep });
    if (inUse(home, active, path)) return hold('a turn is running');
    if (
      dirname(path) !== scratch ||
      !lstatSync(path, { throwIfNoEntry: false })?.isDirectory()
    )
      return hold('unsafe scratch path');
    if (lstatSync(path).uid !== process.getuid?.())
      return hold('another user owns it');
    if (ps.code !== 0 || ps.signal || !open)
      return hold('process evidence unavailable');
    if (open(path)) return hold('a process has it open');
    if (names(ps.stdout, basename(path)))
      return hold('a running command names it');
    const review = REVIEW_FOLDER.test(basename(path));
    if (Date.now() >= until) return hold('scratch listing time exhausted');
    const scan = () => {
      const reading: ReviewReading = { clones: [] };
      const tree = walk(
        { lstat: lstatSync },
        scratch,
        path,
        Infinity,
        review
          ? (dir) =>
              inspectReview(
                home,
                dir,
                reading,
                until,
                listing === 'shortlist',
                fullReviewDeadline === undefined ? 5000 : FULL_REVIEW_MS,
                path,
              )
          : undefined,
        review,
        until,
        review,
        review,
        review ? listing : undefined,
      );
      return { tree, reading };
    };
    let result = scan();
    // Retry one vanished entry from the root. Discard partial clone evidence.
    // Never skip the missing path in place or retry past the batch deadline.
    if (
      review &&
      'keep' in result.tree &&
      result.tree.vanished &&
      Date.now() < until
    )
      result = scan();
    const { tree, reading } = result;
    const { clones } = reading;
    clones.sort((a, b) =>
      a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0,
    );
    if ('keep' in tree) {
      const stopped = hold(tree.keep);
      return review && tree.disposableDownloads
        ? { ...stopped, disposableDownloads: true }
        : stopped;
    }
    // The installation has the session history. A runner cannot release a
    // marker with missing or inconsistent ownership information by itself.
    if (reservedSession(path)) {
      if (!markedSession(path) || !/^s-[a-zA-Z0-9_-]{14}$/.test(basename(path)))
        return hold('reserved for a session');
      return { path, newest: tree.newest, reserved: true };
    }
    return {
      path,
      newest: tree.newest,
      ...(listing || tree.needsCompletion || reading.needsCompletion
        ? { needsCompletion: true as const }
        : {}),
      ...(clones.length
        ? { clones, ...('loose' in tree ? { notes: true } : {}) }
        : {}),
    };
  }
  function folders(dir: string) {
    return existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true })
          .filter((one) => one.isDirectory())
          .map((one) => join(dir, one.name))
      : [];
  }
  if (listing === 'shortlist') {
    const reached: FolderReading[] = [];
    for (const path of scratchFolders) {
      if (Date.now() >= until) break;
      const item = inspect(path);
      // Retry the interrupted checkout with a fresh slice. Always advance
      // past one that consumed a whole slice on its own.
      if (reached.length && item.keep && Date.now() >= until) break;
      reached.push(item);
    }
    return { scratch: reached, worktrees: trees };
  }
  return {
    scratch: scratchFolders.map(inspect),
    worktrees: trees,
  };
}

export function removeFolder(
  home: string,
  item: Removal,
  active: string[],
  run: Runner = realRunner,
  containers = containerPolicy(home),
) {
  const remove = () => removeLocked(home, item, active, run, containers);
  // The wire strips exception text. Only a dedicated, fail-closed
  // removal result can carry a recovery refusal to the installation.
  try {
    return containers && 'repository' in item
      ? withContainerFence(home, item.path, remove)
      : remove();
  } catch (error) {
    if (error instanceof Error && error.message === RECOVERY_HOLD)
      return { removed: false, recoveryHold: true };
    throw error;
  }
}

function removeLocked(
  home: string,
  item: Removal,
  active: string[],
  run: Runner,
  containers: ReturnType<typeof containerPolicy>,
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
    if (item.downloadsOnly && !REVIEW_FOLDER.test(basename(path)))
      throw Error('expected review scratch');
    if (item.downloadsOnly) {
      pruneReviewDownloads(home, active, run, path);
      return { removed: true };
    }
    const entry = inspectFolders(home, active, run, path).scratch[0];
    if (
      !entry ||
      entry.keep ||
      entry.newest !== item.newest ||
      entry.needsCompletion !== item.needsCompletion ||
      !!entry.notes !== !!item.notes ||
      JSON.stringify(entry.clones) !== JSON.stringify(item.clones) ||
      !!entry.reserved !== !!item.reserved
    )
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
    if (containers && !/^[a-zA-Z0-9_-]+$/.test(basename(item.repository)))
      throw Error('invalid private project');
    const repository = item.repository;
    const git = (cwd: string, args: string[]) =>
      workspaceGit(
        home,
        cwd,
        args,
        undefined,
        containers,
        containers ? run : realRunner,
      );
    if (containers) {
      const data = readRegistration(home, path);
      if (data && data.project !== basename(repository))
        throw Error('foreign private checkout');
      const unregister = (saved?: string) => {
        retireContainers(home, path, run, saved);
        removeGuestDirectory(path);
        rmSync(registrationPath(home, path), { force: true });
        return { removed: true };
      };
      if (pendingRemoval(home, path)) {
        checkIdle(home, path);
        return unregister();
      }
      if (!found && item.expected === 'missing') {
        checkIdle(home, path);
        return unregister();
      }
      if (
        !found ||
        !data ||
        !item.expected ||
        item.expected === 'missing' ||
        item.expected.branch !== data.branch ||
        item.expected.head !== data.base
      )
        throw Error('worktree changed');
      checkIdle(home, path);
      // Even a stopped turn can have left a container running during an
      // interrupted cancellation. Fence it before inspecting guest files.
      stopForInspection(home, path, run);
      const open = openPaths(run);
      if (!open || open(path)) throw Error('worktree open or unreadable');
      const saved = saveForInspection(home, path, run);
      if (saved) {
        const state = savedState(saved);
        if (
          state.dirty ||
          state.branch !== 'ref: ' + data.branch ||
          state.head !== item.guestReportedHead ||
          state.head !== item.publishedHead
        ) {
          rmSync(saved, { recursive: true });
          return { removed: false, dirty: true };
        }
        return unregister(saved);
      }
      // The removal fence is already held here. Only a registered checkout
      // that has never had a session can reach this fallback.
      const status = inspectGit(containers, path, cleanupStatus(), run);
      const head = inspectGit(
        containers,
        path,
        ['rev-parse', '--verify', 'HEAD'],
        run,
      );
      const branch = inspectGit(
        containers,
        path,
        ['symbolic-ref', '-q', 'HEAD'],
        run,
      );
      if (
        status.code !== 0 ||
        head.code !== 0 ||
        branch.code !== 0 ||
        status.stdout !== '' ||
        status.stderr !== '' ||
        head.stderr !== '' ||
        branch.stderr !== '' ||
        status.signal ||
        head.signal ||
        branch.signal ||
        branch.stdout !== data.branch + '\n' ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(head.stdout) ||
        !item.guestReportedHead ||
        !item.publishedHead
      )
        return { removed: false, dirty: true };
      const observed = head.stdout.trim();
      if (
        item.guestReportedHead !== observed ||
        item.publishedHead !== observed
      )
        return { removed: false, dirty: true };
      return unregister();
    }
    const registration = () => {
      const listing = git(item.repository, ['worktree', 'list', '--porcelain']);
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
        const forgotten = git(item.repository, [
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
    const common = git(path, [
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
    const status = git(path, cleanupStatus());
    if (status.code) throw Error('worktree unreadable');
    if (status.stdout) return { removed: false, dirty: true };
    const open = openPaths(run);
    if (!open || open(path)) throw Error('worktree open or unreadable');
    const removed = git(item.repository, [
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

// Discover parents independently of download validation. A broken sibling
// cannot authorize or veto removal of a different checkout's dependencies.
function* reviewPackages(top: string, device: number, until: number) {
  const stack = [top];
  while (stack.length && Date.now() < until) {
    const parent = stack.pop()!;
    try {
      const dir = lstatSync(parent);
      if (
        !dir.isDirectory() ||
        dir.uid !== process.getuid?.() ||
        dir.dev !== device
      )
        continue;
      const entries = readdirSync(parent, { withFileTypes: true });
      if (entries.some((entry) => entry.name.toLowerCase() === '.git')) {
        yield { child: join(parent, 'node_modules'), checkout: true };
        continue;
      }
      if (parent === top)
        for (const name of reviewDownloads)
          yield { child: join(parent, name), checkout: false };
      for (const entry of entries) {
        if (Date.now() >= until) return;
        if (
          entry.isDirectory() &&
          !reviewDownloads.includes(entry.name.toLowerCase())
        )
          stack.push(join(parent, entry.name));
      }
    } catch {
      // A missing or unreadable directory supplies no candidate.
      continue;
    }
  }
}

function safeDownloadParent(
  home: string,
  scratch: string,
  top: string,
  child: string,
  checkout: boolean,
  until: number,
  gitTimeoutMs: number,
) {
  const parent = dirname(child);
  try {
    if (
      realpathSync(parent) !==
        join(realpathSync(scratch), relative(scratch, parent)) ||
      !readdirSync(parent).includes(basename(child))
    )
      return false;
    return checkout
      ? !inspectReview(
          home,
          parent,
          'dependencies',
          until,
          false,
          gitTimeoutMs,
          top,
        )
      : !lstatSync(join(parent, '.git'), { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

// This probe avoids redundant full inspections and process checks when
// pruning cannot proceed on a kept checkout. The pruning pass discovers
// candidates again and proves each one independently.
export function hasReviewDownloads(
  path: string,
  home?: string,
  scratch = dirname(path),
  deadline?: number,
) {
  const dir = lstatSync(path, { throwIfNoEntry: false });
  if (
    !dir?.isDirectory() ||
    dir.uid !== process.getuid?.() ||
    dir.dev !== lstatSync(scratch).dev ||
    reservedSession(path)
  )
    return false;
  const until =
    deadline === undefined
      ? Date.now() + 8000
      : Math.min(deadline, Date.now() + 30_000);
  const gitTimeoutMs = deadline === undefined ? 5000 : 30_000;
  for (const { child, checkout } of reviewPackages(path, dir.dev, until)) {
    if (Date.now() >= until) return false;
    const stat = lstatSync(child, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.uid !== dir.uid) continue;
    if (
      !home ||
      safeDownloadParent(
        home,
        scratch,
        path,
        child,
        checkout,
        until,
        gitTimeoutMs,
      )
    )
      return true;
  }
  return false;
}

// Only direct, reproducible directories in an idle review. A failed inspection
// never licenses dropping a checkout, even one hidden inside a download.
export function pruneReviewDownloads(
  home: string,
  active: string[],
  run: Runner,
  path: string,
  scratch = root(home, 'scratch'),
  cwd = process.cwd(),
  allowed: () => boolean = () => true,
  deadline?: number,
) {
  if (
    !REVIEW_FOLDER.test(basename(path)) ||
    dirname(path) !== resolve(scratch) ||
    inUse(home, active, path)
  )
    return;
  const dir = lstatSync(path, { throwIfNoEntry: false });
  if (
    !dir?.isDirectory() ||
    dir.uid !== process.getuid?.() ||
    dir.dev !== lstatSync(scratch).dev ||
    reservedSession(path)
  )
    return;
  function idle() {
    const ps = run('ps', ['-axww', '-o', 'command=']);
    return (
      ps.code === 0 &&
      !ps.signal &&
      !names(ps.stdout, basename(path)) &&
      openPaths(run, cwd)?.(path) === false
    );
  }
  const until =
    deadline === undefined
      ? Date.now() + 8000
      : Math.min(deadline, Date.now() + 30_000);
  const gitTimeoutMs = deadline === undefined ? 5000 : 30_000;
  let checked = false;
  for (const { child, checkout } of reviewPackages(path, dir.dev, until)) {
    if (Date.now() >= until) return;
    const stat = lstatSync(child, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.uid !== dir.uid) continue;
    const safeParent = () =>
      safeDownloadParent(
        home,
        scratch,
        path,
        child,
        checkout,
        until,
        gitTimeoutMs,
      );
    if (!safeParent()) continue;
    if (!checked) {
      if (!idle() || !allowed()) return;
      checked = true;
    }
    const inspect = () =>
      walk(
        { lstat: lstatSync },
        scratch,
        child,
        Infinity,
        undefined,
        false,
        until,
        false,
        checkout ? 'dependencies' : 'downloads',
      );
    const tree = inspect();
    if (Date.now() >= until) return;
    if ('keep' in tree) continue;
    const same = (target: string, prior: { ino: number }) => {
      const live = lstatSync(target, { throwIfNoEntry: false });
      return (
        live?.isDirectory() &&
        live.uid === dir.uid &&
        live.dev === dir.dev &&
        live.ino === prior.ino
      );
    };
    if (!same(path, dir) || !same(child, stat) || !allowed()) continue;
    if (!idle()) return;
    const again = inspect();
    if (
      'keep' in again ||
      tree.newest !== again.newest ||
      tree.size.own !== again.size.own ||
      !idle() ||
      !allowed() ||
      Date.now() >= until ||
      !same(path, dir) ||
      !same(child, stat) ||
      !safeParent()
    )
      continue;
    rmSync(child, { recursive: true });
  }
}
