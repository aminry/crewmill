import { ID, projectCheckout, readRegistry } from './projects.ts';
import { realRunner } from './runner.ts';
// What the workspace sweeps read of git worktrees and the processes using
// them, shared by the Paseo sweep (workspace-sweep.ts) and the standalone
// runtime's (workspace-sweep-standalone.ts): `git worktree list`, `lsof`, the
// unchanged-window walk and path comparisons that see through links.
import { existsSync, readdirSync, realpathSync, type Stats } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import type { Runner } from './runner.ts';

// Removal itself can invoke git status to check for local changes.
export const cleanupGit = ['--no-optional-locks', '-c', 'core.fsmonitor=false'];
export const cleanupStatus = (
  cwd?: string,
  untracked: 'all' | 'normal' = 'all',
) => [
  ...cleanupGit,
  ...(cwd ? ['-C', cwd] : []),
  'status',
  '--porcelain=v1',
  '--untracked-files=' + untracked,
];

export type ExpectedWorktree =
  | 'missing'
  | { head: string; branch: string | null; guestReportedHead?: string };

export function worktreeIdentity(
  listing: string,
  repository: string,
  path: string,
): ExpectedWorktree {
  const entries = parseWorktrees(listing);
  if (entries[0]?.path !== repository) throw Error('unknown repository');
  const entry = entries.find((one) => one.path === path);
  if (!entry || entry.prunable) return 'missing';
  if (
    entry.main ||
    entry.bare ||
    !entry.head ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.head)
  )
    throw Error('invalid worktree registration');
  return { head: entry.head, branch: entry.branch ?? null };
}

export const PASS_EVERY_MS = 24 * 60 * 60_000;
export const AGENT_IDLE_MS = 24 * 60 * 60_000;
export const WORKTREE_UNCHANGED_MS = 48 * 60 * 60_000;
export const LISTING_GOOD_MS = 48 * 60 * 60_000;

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  locked: boolean;
  /** The reason given to `git worktree lock --reason`, when there is one. */
  lockReason?: string;
  bare: boolean;
  prunable: boolean;
  main: boolean;
}

/** One process as `lsof -F pRucfn` shows it. */
export interface ProcessInfo {
  pid: number;
  ppid: number | null;
  uid: number | null;
  command: string;
  cwd?: string;
}

export interface OpenFile {
  pid: number;
  path: string;
}

export const under = (path: string, folder: string) =>
  folder === '/'
    ? path.startsWith('/')
    : path === folder || path.startsWith(`${folder}/`);

export const strictlyUnder = (path: string, folder: string) =>
  folder === '/'
    ? path.startsWith('/') && path !== '/'
    : path !== folder && path.startsWith(`${folder}/`);

export const overlaps = (a: string, b: string) => under(a, b) || under(b, a);

/** The path with its links resolved, as far as it still exists. */
export function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
}

/** The path as written, and with each of its ancestors resolved in turn. */
export function forms(path: string): string[] {
  const all = [path];
  for (let at = path; ; at = dirname(at)) {
    all.push(join(real(at), relative(at, path)));
    if (dirname(at) === at) return [...new Set(all)];
  }
}

export function sameLocation(a: string, b: string): boolean {
  const af = forms(a);
  const bf = forms(b);
  return af.some((one) => bf.includes(one));
}

export function overlapsLocation(a: string, b: string): boolean {
  const af = forms(a);
  const bf = forms(b);
  return af.some((one) => bf.some((two) => overlaps(one, two)));
}

/** Parse `git worktree list --porcelain` into entries; the first is the main checkout. */
export function parseWorktrees(stdout: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  const finish = () => {
    if (current) entries.push(current);
    current = null;
  };
  // -z preserves the exact registered path (including trailing whitespace)
  // and lock reason, without git's quoting or newline escapes.
  const nul = stdout.includes('\0');
  for (const raw of stdout.split(nul ? '\0' : '\n')) {
    const line = nul ? raw : raw.trimEnd();
    if (!line) {
      finish();
      continue;
    }
    if (line.startsWith('worktree ')) {
      finish();
      current = {
        path: line.slice('worktree '.length),
        locked: false,
        bare: false,
        prunable: false,
        main: entries.length === 0,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length);
    else if (line.startsWith('branch '))
      current.branch = line.slice('branch '.length);
    else if (line === 'locked') current.locked = true;
    else if (line.startsWith('locked ')) {
      current.locked = true;
      current.lockReason = line.slice('locked '.length);
    } else if (line === 'bare') current.bare = true;
    else if (line === 'prunable' || line.startsWith('prunable '))
      current.prunable = true;
  }
  finish();
  return entries;
}

/**
 * Parse `lsof -n -P -F pRucfn`: a `p` line starts each process (then its
 * parent `R`, user ID `u` and command `c`), an `f` line each file of it, and
 * an `n` line names that file. Only absolute names are kept.
 */
export function parseLsof(stdout: string): {
  open: OpenFile[];
  processes: Map<number, ProcessInfo>;
} {
  const open: OpenFile[] = [];
  const processes = new Map<number, ProcessInfo>();
  let current: ProcessInfo | undefined;
  let fd = '';
  const number = (text: string) =>
    /^\d+$/.test(text) ? Number(text) : Number.NaN;
  for (const line of stdout.split('\n')) {
    const value = line.slice(1);
    switch (line[0]) {
      case 'p': {
        const pid = number(value);
        current = Number.isSafeInteger(pid)
          ? { pid, ppid: null, uid: null, command: '' }
          : undefined;
        if (current) processes.set(pid, current);
        fd = '';
        break;
      }
      case 'R':
        if (current && Number.isSafeInteger(number(value)))
          current.ppid = number(value);
        break;
      case 'u':
        if (current && Number.isSafeInteger(number(value)))
          current.uid = number(value);
        break;
      case 'c':
        if (current) current.command = value;
        break;
      case 'f':
        fd = value;
        break;
      case 'n':
        if (!value.startsWith('/')) break;
        // A name before any process line has no owner: pid 0, never a stray.
        open.push({ pid: current?.pid ?? 0, path: value });
        if (current && fd === 'cwd') current.cwd = value;
        break;
    }
  }
  return { open, processes };
}

/**
 * Read every open file with its process (`lsof`); a reason to refuse when lsof
 * cannot be trusted: it was stopped, it failed, or it does not show this
 * process's own folder (`cwd`).
 */
export function readOpenFiles(
  run: Runner,
  cwd: string,
): { open: OpenFile[]; processes: Map<number, ProcessInfo> } | string {
  const lsof = run('lsof', ['-n', '-P', '-FpRucfn']);
  const parsed = parseLsof(lsof.stdout);
  if (
    lsof.signal ||
    lsof.stderr.startsWith('Error:') ||
    !parsed.open.some((file) => file.path === cwd)
  )
    return 'the open files could not be read';
  return parsed;
}

/**
 * Walks a worktree and its gitdir without following links; returns the newest
 * mtime/ctime or a reason to keep it. Skips recursing inside `node_modules`
 * (checking the folder itself and `.modules.yaml` so installs are seen without
 * stating tens of thousands of nested files).
 */
export function walkWorktree(
  lstat: (path: string) => Stats,
  wtPath: string,
  gitDir: string,
  cutoff: number,
  window: string,
): { keep: string } | { newest: number } {
  const recent = { keep: `changed in the last ${window}` };
  let newest = 0;
  try {
    const rootStat = lstat(wtPath);
    const device = rootStat.dev;
    const stack = [wtPath];
    while (stack.length) {
      const current = stack.pop()!;
      const stat = lstat(current);
      if (stat.dev !== device) return { keep: 'holds a mounted volume' };
      const changed = Math.max(stat.mtimeMs, stat.ctimeMs);
      if (changed >= cutoff) return recent;
      if (changed > newest) newest = changed;
      if (stat.isDirectory()) {
        if (current !== wtPath && basename(current) === 'node_modules') {
          const modulesYaml = join(current, '.modules.yaml');
          if (existsSync(modulesYaml)) {
            const mStat = lstat(modulesYaml);
            const mChanged = Math.max(mStat.mtimeMs, mStat.ctimeMs);
            if (mChanged >= cutoff) return recent;
            if (mChanged > newest) newest = mChanged;
          }
          continue;
        }
        for (const name of readdirSync(current))
          stack.push(join(current, name));
      }
    }
    const gitStat = lstat(gitDir);
    const gitChanged = Math.max(gitStat.mtimeMs, gitStat.ctimeMs);
    if (gitChanged >= cutoff) return recent;
    if (gitChanged > newest) newest = gitChanged;
    for (const name of ['HEAD', 'index', 'ORIG_HEAD', join('logs', 'HEAD')]) {
      const file = join(gitDir, name);
      if (!existsSync(file)) continue;
      const fStat = lstat(file);
      const fChanged = Math.max(fStat.mtimeMs, fStat.ctimeMs);
      if (fChanged >= cutoff) return recent;
      if (fChanged > newest) newest = fChanged;
    }
  } catch {
    return { keep: 'something in it could not be read' };
  }
  return { newest };
}

/** Guest output can only veto a removal. The installation reads its own
 * project's remote without using any path, Git setting or grant from the guest. */
export function reportedHead(result: {
  code: number;
  stdout: string;
  stderr: string;
}) {
  if (result.code && result.stderr === 'container recovery quarantined')
    throw Error(result.stderr);
  if (
    result.code !== 0 ||
    result.stderr !== '' ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(result.stdout)
  )
    throw Error('unreadable guest HEAD');
  return result.stdout.trim();
}

export function publication(
  home: string,
  repository: string,
  expected: ExpectedWorktree,
  guestReportedHead: string,
  run: Runner = realRunner,
) {
  if (
    expected === 'missing' ||
    !expected.branch?.startsWith('refs/heads/') ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(guestReportedHead)
  )
    throw Error('invalid private head');
  const project = basename(repository);
  if (!ID.test(project)) throw Error('invalid private project');
  const registry = readRegistry(home);
  const registered = registry?.projects.find((one) => one.id === project);
  const checkout = registered
    ? projectCheckout(home, registered)
    : project === 'factory' && !registry
      ? join(home, 'product')
      : undefined;
  if (
    !checkout ||
    run('git', ['check-ref-format', expected.branch], { timeoutMs: 5000 }).code
  )
    throw Error('invalid private registration');
  const result = run(
    'git',
    ['-C', checkout, 'ls-remote', '--refs', 'origin', expected.branch],
    { timeoutMs: 30000 },
  );
  if (
    result.code !== 0 ||
    result.stderr !== '' ||
    result.stdout !== guestReportedHead + '\t' + expected.branch + '\n'
  )
    throw Error('branch head not confirmed upstream');
  return { guestReportedHead, publishedHead: result.stdout.split('\t')[0]! };
}
