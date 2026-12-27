import { PRODUCT } from './project.ts';
import { taskStore } from './task-store/index.ts';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Runner } from './runner.ts';
import { installationHomes } from './checkout-place.ts';
import { enabledProjects, projectHome, readRegistry } from './projects.ts';
import {
  overlapsLocation,
  parseWorktrees,
  type WorktreeEntry,
} from './worktree-evidence.ts';

export const DAY = 86400000;

export function installationCheckouts(
  home: string,
  root: string,
  programRoot: (checkout: string) => string,
) {
  const protectedPaths = new Set<string>();
  for (const installation of new Set([
    root,
    ...installationHomes(home, existsSync),
  ])) {
    const registry = readRegistry(installation);
    const homes = [
      installation,
      ...(registry
        ? enabledProjects(registry).map((entry) =>
            projectHome(installation, entry),
          )
        : []),
    ];
    for (const folder of homes) {
      protectedPaths.add(folder);
      protectedPaths.add(join(folder, 'app'));
      const checkout = join(folder, 'product');
      protectedPaths.add(checkout);
      try {
        statSync(checkout);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        continue;
      }
      protectedPaths.add(programRoot(checkout));
    }
  }
  return [...protectedPaths];
}

/** The command, doctor and both runtimes read the same effective operating settings. */
export function keepProblem(extra: readonly string[] | undefined) {
  for (const paths of [PRODUCT.worktreeKeep, extra]) {
    if (paths === undefined) continue;
    if (
      !Array.isArray(paths) ||
      paths.some(
        (path) =>
          typeof path !== 'string' || !isAbsolute(path) || path.includes('\0'),
      )
    )
      return 'invalid local.worktreeKeep: expected a list of absolute paths';
  }
  return null;
}

export function keepReason(path: string, extra?: readonly string[]) {
  const fault = keepProblem(extra);
  if (fault) return fault;
  const kept = PRODUCT.worktreeKeep?.find((folder) =>
    overlapsLocation(folder, path),
  );
  if (kept) return 'protected by local.worktreeKeep ' + JSON.stringify(kept);
  const checkout = extra?.find((folder) => overlapsLocation(folder, path));
  if (checkout) return 'overlaps protected folder ' + JSON.stringify(checkout);
  return null;
}

export function protectedWorktree(path: string, entries: WorktreeEntry[]) {
  return entries.some(
    (other) =>
      other.path !== path &&
      isAbsolute(other.path) &&
      overlapsLocation(path, other.path),
  );
}

function validDate(date: string) {
  return (
    /^\d{4}-\d\d-\d\d$/.test(date) &&
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().startsWith(date)
  );
}

export function lockEnd(
  reason: string,
  now: Date,
  repo: string,
  run: Runner,
): string | null {
  const date = /^until (\d{4}-\d\d-\d\d)$/.exec(reason)?.[1];
  if (date && validDate(date))
    return now.getTime() >= Date.parse(date) + DAY ? 'date passed' : null;
  const issue = /^issue #([1-9]\d*)$/.exec(reason)?.[1];
  if (!issue) return 'no end';
  const state = taskStore(run, { repo }).inspect(issue);
  return state.kind === 'closed' ? 'issue closed' : null;
}

export function changeWorktreeLock(
  run: Runner,
  repo: string,
  args: string[],
  out: (line: string) => void,
) {
  const [verb, path, kind, value] = args;
  const issue = kind === 'issue' && value && /^[1-9]\d*$/.test(value);
  const date = kind === 'until' && value && validDate(value);
  if (
    !path ||
    !isAbsolute(path) ||
    !(
      (verb === 'unlock' && args.length === 2) ||
      (verb === 'lock' && args.length === 4 && (issue || date))
    )
  ) {
    out(
      'usage: crewmill workspace-sweep lock <absolute-path> issue <number> | until <YYYY-MM-DD>, or unlock <absolute-path>',
    );
    return 2;
  }
  const git = (...parts: string[]) =>
    run('git', ['-C', repo, 'worktree', ...parts]);
  const list = git('list', '--porcelain', '-z');
  if (list.code !== 0 || list.signal) {
    out('git worktree list failed (Git 2.36+ required): ' + list.stderr.trim());
    return 1;
  }
  const tree = parseWorktrees(list.stdout).find(
    (entry) => !entry.main && !entry.bare && entry.path === path,
  );
  if (!tree) {
    out('expected a registered linked worktree');
    return 1;
  }
  const reason = issue ? `issue #${value}` : `until ${value}`;
  const result = git(
    verb,
    ...(verb === 'lock' ? ['--reason', reason] : []),
    '--',
    path,
  );
  if (result.code !== 0 || result.signal) {
    out(`git worktree ${verb} failed: ${result.stderr.trim()}`);
    return 1;
  }
  out(`${verb}ed ${JSON.stringify(path)}`);
  return 0;
}

export interface WorktreeNotice {
  at: number;
  head: string;
  branch: string | null;
}

/** Only a notice successfully delivered for this checkout can start its wait. */
export function noticeTime(
  notice: WorktreeNotice | undefined,
  entry: WorktreeEntry,
  now: number,
) {
  if (
    !notice ||
    notice.branch !== (entry.branch ?? null) ||
    notice.head !== entry.head ||
    !Number.isSafeInteger(notice.at) ||
    notice.at <= 0 ||
    notice.at > now
  )
    return null;
  return notice.at;
}

export function outsideBatch(
  paths: string[],
  after = '',
  listed: string[] = [],
) {
  const limit = 32;
  const selected = paths
    .filter((path) => path > after)
    .sort()
    .slice(0, limit);
  const batch = new Set([
    ...selected,
    ...(Array.isArray(listed) ? listed.slice(0, limit) : []),
  ]);
  return {
    scanAfter: selected.length === limit ? selected.at(-1)! : '',
    deferred: new Set(paths.filter((path) => !batch.has(path))),
  };
}

/** POSIX shell argument for a path in an operator notice. */
export function unlockCommand(path: string) {
  const quoted = "'" + path.replaceAll("'", "'\\''") + "'";
  return `crewmill workspace-sweep unlock ${quoted}`;
}
