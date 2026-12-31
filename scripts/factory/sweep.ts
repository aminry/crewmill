import {
  reservedSession,
  markedSession,
  sessionReservations,
} from './scratch-root.ts';
// crewmill sweep (the lead, 2026-12-04, after the factory Mac's disk reached
// 99%; the owner, 2026-12-06: only what our agents provably made): in daily rotations,
// delete unused scratch folders in the factory scratch root (scratch.ts,
// the shared parent of a session's `FACTORY_SCRATCH`), and nowhere else. The root must carry its marker file; a
// folder goes only when it is a real folder of this user directly in the
// root, nothing in it changed for 24 hours, the first four hex of no live
// session's ID are in its name, no process has it open or names it, no live
// session works in it, no current handover names it and it holds no unproven
// checkout or mounted volume. Being in the
// root is what makes a folder ours. Anything that cannot be read keeps the
// folder, and evidence that cannot be read stops the whole pass.
//
// Finish a dry rotation and its full recheck. If a listed folder was
// used again the sweep stays dry until a person removes scratch-sweep.json.
// Once armed each folder still needs its own unchanged day-old listing.
// After 48 hours off, start with a new listing. `scratch-sweep.off` in the factory home stops it.
//
// `legacyList` is the read-only look at the old agent folders in /private/tmp
// (the sweep never touches them): count, size and name groups, for a person's
// one-time decision.
import { createHash } from 'node:crypto';
import { largestKept } from './sweep-size.ts';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { TASK_PROJECT } from './project.ts';
import type { Roster } from './product.ts';
import { agentRecords } from './context.ts';
import { sharedRoot, type Paths } from './log.ts';
import {
  runtimeDaemonDown,
  runtimeFor,
  type RuntimeSession,
  type AgentRuntime,
} from './runtime/index.ts';
import type { Runner } from './runner.ts';
import { rootFault } from './scratch.ts';
import { HANDOVER_DIR, SEAT_STATE, missingHandover } from './seat-state.ts';

export const PASS_EVERY_MS = 24 * 60 * 60_000;
export const UNCHANGED_MS = 24 * 60 * 60_000;
export const LISTING_GOOD_MS = 48 * 60 * 60_000;
/** The names the old agent folders in /private/tmp have; only `legacyList` reads them. */
const LEGACY_ROLES = [/^backend-[ab]-/, /^frontend-/, /^rm\d/];
const legacyName = (name: string) =>
  name.startsWith(TASK_PROJECT.prefix + '-') ||
  LEGACY_ROLES.some((pattern) => pattern.test(name));

import { drainReviews, ReviewStoreChanged } from './review-cleanup.ts';
import { ReviewChanges, sweepReviews } from './sweep-reviews.ts';
import { FACTORY, PRODUCT_REPO } from './project.ts';
import {
  CHECKOUTS_PER_TICK,
  CommitProof,
  checkoutProblem,
} from './sweep-checkout.ts';

import { abandonedProject, LOCAL_RUN_PREFIX } from './contract-directory.ts';
import { DEFAULT_REVIEW_FOLDER_RETENTION_DAYS } from './project-operations.ts';
import type { ProjectFile } from './project-types.ts';

export interface SweepDeps {
  unavailable?: readonly string[];
  scratchSweep?: readonly (NonNullable<ProjectFile['scratchSweep']> & {
    repo: string;
  })[];
  /** Days after archive and last change before a finished review folder is removed without content checks (default 7; 0 switches it off). */
  reviewFolderRetentionDays?: number;
  /** Per-project-home overrides for `reviewFolderRetentionDays`, keyed by resolved home path. */
  reviewFolderRetentionByHome?: Readonly<Record<string, number>>;
  early?: boolean;
  projects?: readonly { home: string; repo: string }[];
  paths: Paths;
  run: Runner;
  /** A smaller admission cap for constrained hosts and rotation tests. */
  checkoutLimit?: number;
  runtime?: AgentRuntime;
  now: () => Date;
  mode: 'off' | 'dry' | 'on';
  /** The scratch root (scratch.ts) whose direct children are looked at. */
  root: string;
  /** The user's home folder: never a scratch root. */
  home: string;
  /** A checkout of the repository, for its registered worktrees. */
  repo: string;
  /** Other checkouts the sweep must protect. */
  protectedRepos?: readonly string[];
  /** The program folder: its handover files. */
  program: string;
  roster: () => Roster | null;
  /** ~/.paseo/agents. */
  agentsDir: string;
  /** This process's own folder, which a trustworthy lsof must show. */
  cwd: string;
  uid: number;
  /** lstat, for the device each entry is on. */
  lstat: (path: string) => Stats;
  out: (line: string) => void;
  /** Only a completed rotation slice contributes to the disk and retention history. */
  onComplete?: () => void;
}

export type SweepResult =
  'off' | 'waiting' | 'dry' | 'held' | 'swept' | 'refused';

interface State {
  /** Keep prior age restrictions effective even across outages or a disabled sweep. */
  ruleOwners?: string[];
  lastPass?: string;
  /** The folders the last pass listed, with the newest change in each. */
  listed?: Record<string, number>;
  listedAt?: string;
  /** Listed folders that were used again: the sweep stays dry. */
  held?: string[];
  armed?: boolean;
  /** Local negative evidence can only hold a checkout, never clear it. */
  refusal?: Record<string, { signature: string; reason: string }>;
  /** A complete first rotation is required before the verifying one. */
  baseline?: boolean;
  verifying?: boolean;
  /** Unvisited children in this daily rotation. */
  queue?: string[];
  tick?: string;
  /** Hourly slices must not inherit the age of the first slice. */
  listedSince?: Record<string, string>;
}

interface Evidence {
  reservation: ReturnType<typeof sessionReservations>;
  runtime: AgentRuntime;
  /** 4 hex of every live session: agent IDs and provider session IDs. */
  ids: string[];
  /** Where every live session works. */
  workdirs: string[];
  open: string[];
  commands: string;
  worktrees: string[];
  handovers: string;
}

/** The blocks of a tree; a hard-linked file waits until every link is seen. */
import {
  names,
  walk,
  merge,
  emptySize,
  freed,
  type Tree,
  type Size,
} from './scratch-tree.ts';
export { freed, type Size } from './scratch-tree.ts';
const under = (path: string, folder: string) =>
  path === folder || path.startsWith(`${folder}/`);

/** The path with its links resolved, as far as it still exists. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
}

/**
 * The path as written, and with each of its ancestors resolved in turn: macOS
 * links /tmp to /private/tmp, and a link into a folder or inside one keeps it,
 * also when a path goes through both.
 */
export function forms(path: string): string[] {
  const all = [path];
  for (let at = path; ; at = dirname(at)) {
    all.push(join(real(at), relative(at, path)));
    if (dirname(at) === at) return all;
  }
}

/** What says a folder is in use, or why the pass must not run. */
export function currentHandovers(program: string, root: string) {
  // A role can leave the roster after initialization. The marker alone
  // requires private handovers, irrespective of today's allowed roles.
  const initialized = lstatSync(join(root, SEAT_STATE), {
    throwIfNoEntry: false,
  });
  if (
    initialized &&
    !lstatSync(join(root, HANDOVER_DIR), { throwIfNoEntry: false })
  )
    throw new Error(missingHandover);
  return (
    handoverText(join(program, HANDOVER_DIR)) +
    handoverText(join(root, HANDOVER_DIR), !initialized)
  );
}

function handoverText(folder: string, optional = false) {
  let stat: Stats;
  try {
    stat = lstatSync(folder);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT')
      return '';
    throw error;
  }
  if (!stat.isDirectory())
    throw new Error('expected a real handover directory');
  let text = '';
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.name.endsWith('.md') && !/history|archive/.test(entry.name)) {
      const path = join(folder, entry.name);
      if (!lstatSync(path).isFile())
        throw new Error('expected a regular handover file');
      text += `${readFileSync(path, 'utf8')}\n`;
    }
  }
  return text;
}

// Listing the archived history can take far longer than every other reading.
// A recheck within the same pass passes its first evidence as `known`: it keeps
// every session seen then, and lists only the current ones again. A session
// brought back from the archive is in that current list.
export function gather(deps: SweepDeps, known?: Evidence): Evidence | string {
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: sharedRoot(deps.paths),
  });
  let agents: RuntimeSession[];
  let reservation: Evidence['reservation'];
  try {
    agents = runtime.list({
      global: true,
      ...(known ? {} : { includeArchived: true }),
      requireReadable: true,
    });
    reservation =
      known?.reservation ??
      sessionReservations(
        agents.map((one) =>
          one.status !== 'closed' || one.released
            ? { ...one, archivedAt: null }
            : one,
        ),
        deps.now().getTime(),
      );
  } catch (error) {
    // A daemon that is not running skips the tick (factory-main.ts).
    if (runtimeDaemonDown(error)) throw error;
    return 'the session list could not be read';
  }
  // Archived history alone cannot establish that live sessions are visible.
  const running = agents.filter((one) => one.status !== 'closed');
  if (!running.length) return 'the session list could not be read';
  const roster = deps.roster();
  if (!roster) return 'the roster could not be read';
  const live = new Set<string>([
    ...running.map((one) => one.id),
    ...(Object.values(roster).filter(Boolean) as string[]),
  ]);
  const ids: string[] = [...(known?.ids ?? [])];
  let records;
  try {
    records =
      runtime.kind === 'standalone'
        ? []
        : agentRecords(deps.agentsDir, undefined, [...live]);
  } catch {
    return 'the Paseo session store could not be read';
  }
  for (const id of live) {
    // Scratch is named with as few as four of them: shop-<role>-<4 hex>.
    ids.push(id.slice(0, 4));
    const persistence = records.find((record) => record.id === id)
      ?.persistence as { sessionId?: unknown } | null | undefined;
    if (typeof persistence?.sessionId === 'string')
      ids.push(persistence.sessionId.slice(0, 4));
  }
  const lsof = deps.run('lsof', ['-n', '-P', '-Fn']);
  const open = lsof.stdout
    .split('\n')
    .filter((line) => line.startsWith('n/'))
    .map((line) => line.slice(1));
  // lsof exits 1 for harmless reasons; a run cut short says `Error:`.
  if (
    lsof.signal ||
    lsof.stderr.startsWith('Error:') ||
    !open.includes(deps.cwd)
  )
    return 'the open files could not be read';
  const processes = deps.run('ps', ['-axww', '-o', 'command=']);
  if (processes.code !== 0) return 'the process list could not be read';
  const git = deps.run('git', [
    '-C',
    deps.repo,
    'worktree',
    'list',
    '--porcelain',
  ]);
  if (git.code !== 0) return 'the git worktrees could not be read';
  let handovers: string;
  try {
    handovers = currentHandovers(deps.program, deps.paths.root);
  } catch (error) {
    if (error instanceof Error && error.message === missingHandover)
      return 'the handovers could not be read: ' + missingHandover;
    return 'the handovers could not be read';
  }
  return {
    runtime,
    reservation,
    ids,
    workdirs: [
      ...(known?.workdirs ?? []),
      ...running.flatMap((one) => (one.cwd ? forms(one.cwd) : [])),
    ],
    open,
    commands: processes.stdout,
    worktrees: git.stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length)),
    handovers,
  };
}

function inUseBySession(
  evidence: Evidence,
  { name, path }: Pick<Folder, 'name' | 'path'>,
) {
  if (evidence.ids.some((id) => name.toLowerCase().includes(id)))
    return { keep: 'a live session’s ID is in its name' };
  if (evidence.workdirs.some((folder) => under(folder, path)))
    return { keep: 'a live session works in it' };
  if (evidence.open.some((file) => under(file, path)))
    return { keep: 'a process has it open' };
  if (names(evidence.commands, name))
    return { keep: 'a running command names it' };
  if (evidence.worktrees.some((tree) => under(tree, path)))
    return { keep: 'holds a registered git worktree' };
  if (names(evidence.handovers, name))
    return { keep: 'a current handover names it' };
}

function judge(
  deps: SweepDeps,
  evidence: Evidence,
  { root, path, name, minAgeHours }: Folder,
  inspect?: (directory: string) => string | undefined,
  notes = false,
  until = Date.now() + 60_000,
  strictReview = false,
): Tree {
  const held = inUseBySession(evidence, { name, path });
  if (held) return held;
  // Only the direct child can authorize disposable files outside a checkout.
  // Repeat this decision on remote retries and immediately before deletion.
  const cutoff = deps.now().getTime() - UNCHANGED_MS;
  if (root !== deps.root && inspect) {
    if (!abandonedProject(path, deps.uid, cutoff))
      return { keep: 'contract run active or its ownership unproved' };
    return walk(
      deps,
      root,
      path,
      cutoff,
      (dir) => {
        const meta = join(dir, '.git');
        if (
          !deps.lstat(meta).isDirectory() ||
          existsSync(join(meta, 'worktrees')) ||
          existsSync(join(meta, 'refs', 'stash'))
        )
          return 'linked or stashed contract checkout';
        return;
      },
      true,
    );
  }
  const age =
    minAgeHours === undefined ? UNCHANGED_MS : minAgeHours * 3_600_000;
  const tree = walk(
    deps,
    root,
    path,
    deps.now().getTime() - age,
    inspect,
    notes || minAgeHours !== undefined,
    until,
    minAgeHours !== undefined,
    strictReview,
  );
  if ('keep' in tree) return tree;
  try {
    if (root === deps.root && reservedSession(path)) {
      if (!markedSession(path)) return { keep: 'reserved for a session' };
      const keep = evidence.reservation(name, tree.newest);
      if (keep) return { keep };
    }
  } catch {
    return { keep: 'session marker unreadable' };
  }
  return tree;
}

interface Folder {
  minAgeHours?: number;
  origins?: Set<string>;
  root: string;
  path: string;
  name: string;
}

/** The scratch folders there are: real folders of this user directly in `root`. */
function folders(
  deps: SweepDeps,
  root: string,
  accept: (name: string) => boolean = () => true,
): Folder[] {
  return readdirSync(root)
    .filter(accept)
    .sort()
    .flatMap((name) => {
      const path = join(root, name);
      try {
        const found = deps.lstat(path);
        return found.isDirectory() && found.uid === deps.uid
          ? [{ root, path, name }]
          : [];
      } catch {
        return [];
      }
    });
}

/** What the root is checked against: the user, the home folder and this checkout. */
const rootCheck = (deps: SweepDeps) => ({
  uid: deps.uid,
  home: deps.home,
  repo: deps.repo,
  protectedRepos: deps.protectedRepos,
});

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
const mib = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

/** Free space of the disk that holds `root`, or null. */
function free(deps: SweepDeps, root: string): number | null {
  const result = deps.run('df', ['-k', root]);
  const row = result.stdout.trim().split('\n').at(-1)?.split(/\s+/);
  const blocks = Number(row?.[3]);
  return result.code === 0 && Number.isFinite(blocks) ? blocks * 1024 : null;
}

export function sweep(deps: SweepDeps): SweepResult {
  if (deps.mode === 'off') return 'off';
  const file = join(deps.paths.root, 'scratch-sweep.json');
  let state: State = {};
  try {
    state = JSON.parse(readFileSync(file, 'utf8')) as State;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      deps.out('REFUSED: scratch-sweep.json could not be read');
      return 'refused';
    }
  }
  const missing = deps.unavailable?.filter((repo) =>
    state.ruleOwners?.includes(repo),
  );
  if (missing?.length) {
    deps.out(
      'held: cannot read previous scratch rules for ' + missing.join(', '),
    );
    return 'held';
  }
  const ruleOwners =
    deps.scratchSweep?.map((rule) => rule.repo) ?? state.ruleOwners;
  const save = (next: State) => {
    writeFileSync(
      `${file}.tmp`,
      `${JSON.stringify({ ...next, ruleOwners }, null, 2)}\n`,
      {
        mode: 0o600,
      },
    );
    renameSync(`${file}.tmp`, file);
  };
  const ownersChanged =
    JSON.stringify(ruleOwners ?? []) !== JSON.stringify(state.ruleOwners ?? []);
  const now = deps.now();
  // A listing survives its wait in the rotation. A two-day outage clears
  // all listings, including the old single-timestamp format.
  const elapsed =
    now.getTime() - Date.parse(state.tick ?? state.listedAt ?? '');
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > LISTING_GOOD_MS)
    state = { armed: state.armed, held: state.held };
  const continuing = !!state.queue?.length;
  // Between rotations a changed rule still needs a runtime-guarded state write.
  const betweenPasses = continuing
    ? elapsed < 55 * 60_000
    : !deps.early &&
      !!state.lastPass &&
      now.getTime() - Date.parse(state.lastPass) < PASS_EVERY_MS;
  const reviewPass =
    state.armed &&
    deps.mode === 'on' &&
    !state.held?.length &&
    (!continuing || elapsed >= 55 * 60_000);
  if (betweenPasses && !ownersChanged && !reviewPass) return 'waiting';
  if (existsSync(join(deps.paths.root, 'scratch-sweep.off'))) {
    deps.out('off: scratch-sweep.off is there; nothing was looked at');
    save({ lastPass: now.toISOString(), armed: state.armed, held: state.held });
    return 'off';
  }
  const fault = rootFault(deps.root, rootCheck(deps));
  if (fault === 'missing') {
    deps.out(`no scratch root yet (${deps.root}); nothing to look at`);
    return 'waiting';
  }
  if (fault) {
    deps.out(`REFUSED: ${fault} (${deps.root}); nothing was looked at`);
    return 'refused';
  }
  const evidence = gather(deps);
  if (typeof evidence === 'string') {
    deps.out(`REFUSED: ${evidence}; nothing was deleted`);
    return 'refused';
  }

  // A daemon outage must leave the previous good settings and listings intact.
  if (ownersChanged) save(state);
  const projects = new Set(
    [
      FACTORY.repo,
      PRODUCT_REPO,
      ...(deps.projects ?? []).map((one) => one.repo),
    ].map((repo) => repo.toLowerCase()),
  );
  for (const repo of [deps.repo, ...(deps.protectedRepos ?? [])])
    projects.add(repo);

  const homes = new Set([
    deps.paths.root,
    ...(deps.projects ?? []).map((p) => p.home),
  ]);
  let history: ReturnType<typeof sweepReviews> | undefined;
  let changes: ReviewChanges | undefined;
  const readReviews = () => {
    if (!history) {
      changes = new ReviewChanges(homes);
      history = sweepReviews(homes, projects, deps.out, changes);
    }
    return history;
  };

  if (reviewPass) {
    const defaultRetention =
      deps.reviewFolderRetentionDays ?? DEFAULT_REVIEW_FOLDER_RETENTION_DAYS;
    const retentionByHome = new Map<string, number>();
    for (const [home, days] of Object.entries(
      deps.reviewFolderRetentionByHome ?? {},
    )) {
      retentionByHome.set(resolve(home), days);
      retentionByHome.set(real(home), days);
    }
    const retentionDaysFor = (home: string) =>
      retentionByHome.get(real(home)) ??
      retentionByHome.get(resolve(home)) ??
      defaultRetention;
    const expiredLimit = (name: string) => {
      const record = readReviews().finished(name);
      if (!record) return;
      const days = retentionDaysFor(record.home);
      if (!Number.isSafeInteger(days) || days <= 0) return;
      const cutoff = now.getTime() - days * UNCHANGED_MS;
      if (record.archivedAt >= cutoff) return;
      return { days, cutoff };
    };
    const busyInEvidence = (name: string) => {
      const paths = forms(join(deps.root, name));
      const occupied = (one: string) =>
        paths.some((dir) => one === dir || one.startsWith(dir + '/'));
      if (
        evidence.open.some(
          (file) =>
            occupied(file) ||
            (file.includes(name) && forms(file).some(occupied)),
        )
      )
        return 'open file';
      if (names(evidence.commands, name)) return 'running command';
    };
    let unavailable = 0;
    const ready = (name: string) => {
      const lookup = readReviews();
      const state = lookup(name, undefined, {});
      if (state === 'unavailable' && lookup(name) !== 'live') unavailable++;
      const paths = forms(join(deps.root, name));
      const occupied = (one: string) =>
        paths.some((dir) => one === dir || one.startsWith(dir + '/'));
      return (
        state === 'verified' &&
        !names(evidence.handovers, name) &&
        !evidence.ids.some((id) =>
          name.toLowerCase().includes(id.toLowerCase()),
        ) &&
        !evidence.worktrees.some(occupied)
      );
    };
    try {
      drainReviews(
        {
          home: deps.paths.root,
          root: deps.root,
          check: rootCheck(deps),
          uid: deps.uid,
          lstat: deps.lstat,
          expiredLimit,
          busy: busyInEvidence,
          authorize: (name) => {
            const refuse = (why: string) => {
              deps.out('kept ' + name + ': ' + why);
              return false;
            };
            const off = () =>
              existsSync(join(deps.paths.root, 'scratch-sweep.off'));
            if (off()) return refuse('cleanup disabled');
            const fresh = gather(deps, evidence);
            if (typeof fresh === 'string') return refuse(fresh);
            const paths = forms(join(deps.root, name));
            const occupied = (one: string) =>
              paths.some((dir) => one === dir || one.startsWith(dir + '/'));
            if (names(fresh.handovers, name))
              return refuse('named in handover');
            if (
              fresh.ids.some((id) =>
                name.toLowerCase().includes(id.toLowerCase()),
              )
            )
              return refuse('session identifier in name');
            if (fresh.workdirs.some(occupied))
              return refuse('active session directory');
            if (fresh.worktrees.some(occupied))
              return refuse('registered worktree');
            if (
              fresh.open.some(
                (file) =>
                  occupied(file) ||
                  (file.includes(name) && forms(file).some(occupied)),
              )
            )
              return refuse('open file');
            if (names(fresh.commands, name)) return refuse('running command');
            let workspaces;
            try {
              workspaces = fresh.runtime.workspace.list();
            } catch {
              return refuse('workspace list unreadable');
            }
            if (
              workspaces.some(
                (w) =>
                  w.cwd &&
                  forms(w.cwd).some((cwd) =>
                    paths.some((path) => under(cwd, path)),
                  ),
              )
            )
              return refuse('workspace in use');
            if (history?.(name, undefined, {}) !== 'verified')
              return refuse('review no longer verified');
            const valid = changes?.current(name);
            if (valid === undefined) throw new ReviewStoreChanged();
            if (!valid) return refuse('review records changed or unreadable');
            return !off() || refuse('cleanup disabled');
          },
          cwd: deps.cwd,
          repositories: projects,
          run: deps.run,
          out: deps.out,
          active: [...evidence.workdirs, ...evidence.worktrees],
        },
        ready,
        betweenPasses ? 24 * 60_000 : 12 * 60_000,
      );
      if (unavailable)
        deps.out(
          `kept ${unavailable} review folders without a reliable completion record`,
        );
    } catch {
      deps.out('kept review folders: inspection unavailable');
    }
  }
  if (betweenPasses) return 'waiting';
  const started = Date.now();

  const found: (Folder & { newest: number; size: Size })[] = [];
  const kept = new Map<string, string>();
  const reasons = new Map<string, number>();
  const waiting = continuing ? new Set(state.queue) : undefined;
  const all: Folder[] = [];
  for (const one of folders(
    deps,
    deps.root,
    (name) => !waiting || waiting.has(name),
  )) {
    if (!one.name.startsWith(LOCAL_RUN_PREFIX)) {
      // A folder can match several patterns from the same project.
      for (const rule of deps.scratchSweep ?? []) {
        if (
          rule.patterns.some((pattern) =>
            one.name.startsWith(pattern.slice(0, -1)),
          )
        ) {
          one.minAgeHours = Math.max(one.minAgeHours ?? 0, rule.minAgeHours);
          (one.origins ??= new Set()).add(rule.repo);
        }
      }
      all.push(one);
      continue;
    }
    // Keep every log, and old unmarked runs. Only a marked suite's own
    // direct directory can be a candidate within a local run.
    try {
      for (const part of folders(deps, one.path, (name) =>
        /^p[0-9]+$/.test(name),
      ))
        all.push({ ...part, name: one.name });
    } catch {
      kept.set(one.path, 'unreadable local contract run');
    }
  }
  const proof = new CommitProof(
    deps.run,
    join(deps.paths.root, 'scratch-sweep-commits.json'),
    now.getTime(),
  );
  const reviews = all.some((one) => one.name.startsWith('review-'))
    ? readReviews()
    : () => undefined;
  const inspect = (folder: Folder, dir: string, limit = Date.now() + 60_000) =>
    checkoutProblem(
      deps.run,
      dir,
      deps.root,
      folder.origins ?? projects,
      proof,
      limit,
    );
  // Refusals only. Compare the complete tree, including ignored
  // files, index, refs, metadata, directory entries and affiliation. Never
  // reuse a success, a network failure, a process check or an API absence.
  const refusal = new Map<string, { signature: string; reason: string }>();
  const signature = (dir: string, limit: number) => {
    const hash = createHash('sha256');
    const tree = walk(
      {
        lstat: (path) => {
          const stat = deps.lstat(path);
          if (path === deps.root) return stat;
          hash.update(
            JSON.stringify([
              path,
              stat.mode,
              stat.size,
              stat.dev,
              stat.ino,
              stat.nlink,
              stat.mtimeMs,
              stat.ctimeMs,
              stat.uid,
            ]),
          );
          return stat;
        },
      },
      deps.root,
      dir,
      now.getTime() - UNCHANGED_MS,
      () => undefined,
      true,
      limit,
    );
    if (!('keep' in tree)) return hash.digest('hex');
  };
  const checkFirst = (folder: Folder, dir: string, limit: number) => {
    const prior = state.refusal?.[dir];
    if (
      prior &&
      typeof prior.signature === 'string' &&
      prior.signature.length === 64 &&
      prior.reason === 'checkout has unsaved files, stash or uncertain state' &&
      signature(dir, limit) === prior.signature
    ) {
      refusal.set(dir, prior);
      return prior.reason;
    }
    const reason = inspect(folder, dir, limit);
    if (reason === 'checkout has unsaved files, stash or uncertain state') {
      const current = signature(dir, limit);
      if (current) refusal.set(dir, { signature: current, reason });
    }
    return reason;
  };
  const pending: Folder[] = [];
  const newest = new Map<string, number>();
  const record = (folder: Folder, tree: Tree) => {
    if (tree.newest !== undefined) newest.set(folder.path, tree.newest);
    if ('keep' in tree) {
      kept.set(folder.path, tree.keep);
      reasons.set(tree.keep, (reasons.get(tree.keep) ?? 0) + 1);
    } else found.push({ ...folder, ...tree });
  };
  // Leave the untouched tail for the next hourly invocation. Each
  // continuation charges the same budget for old listings as for new ones.
  const queue: string[] = [];
  const cap = Math.min(
    CHECKOUTS_PER_TICK,
    Math.max(1, Math.floor(deps.checkoutLimit ?? CHECKOUTS_PER_TICK)),
  );
  let remaining = cap;
  // Give previous listings their second proof before spending any part of
  // this hour on first looks. The carried queue still drains in one rotation.
  all.sort(
    (a, b) =>
      Number(Object.hasOwn(state.listed ?? {}, b.path)) -
      Number(Object.hasOwn(state.listed ?? {}, a.path)),
  );

  let deadline = Infinity;
  const since = (path: string) => state.listedSince?.[path] ?? state.listedAt;
  const day = state.lastPass && continuing ? state.lastPass : now.toISOString();
  for (const folder of all) {
    // An early invocation must never borrow time from the listing of
    // another folder. Resume it at the end after the full 24 hours.
    const listedTime = Date.parse(since(folder.path) ?? '');
    if (
      state.listed?.[folder.path] !== undefined &&
      now.getTime() - listedTime < PASS_EVERY_MS
    ) {
      queue.push(folder.name);
      record(folder, { keep: 'listing still within dry day' });
      continue;
    }
    const review = reviews(folder.name);
    if (review === 'unavailable') {
      record(folder, { keep: 'review verdict or archive unavailable' });
      continue;
    }
    if (review === 'live') {
      record(folder, { keep: 'review has not finished and archived' });
      continue;
    }
    // A single candidate may consume a slice, but it cannot reserve the
    // head of the queue forever. Give a partially visited one one fresh try.
    const fresh = remaining === cap;
    let inFolder = 0;
    const until = Date.now() + 60_000;
    let needsRemote = false;
    const tree = judge(
      deps,
      evidence,
      folder,
      (dir) => {
        if (inFolder >= 32) return 'folder exceeds checkout budget';
        if (remaining <= 0 || Date.now() >= deadline) {
          if (fresh) return 'folder exceeds checkout budget';
          queue.push(folder.name);
          return 'checkout deferred to next pass';
        }
        if (remaining === cap) deadline = until;
        inFolder++;
        remaining--;
        let reason;
        try {
          reason = checkFirst(folder, dir, Math.min(until, deadline));
        } catch (error) {
          if (Date.now() >= Math.min(until, deadline))
            return 'folder exceeds time limit';
          throw error;
        }
        if (Date.now() >= until) return 'folder exceeds time limit';
        if (reason !== 'commit unconfirmed') return reason;
        // Collect every independent detached checkout before resolving the
        // single batch. One missing answer still keeps the whole folder.
        needsRemote = true;
        return;
      },
      review === 'verified' || review === 'pending',
      until,
      reviews(folder.name, undefined, {}) === 'verified',
    );
    if ('keep' in tree && tree.keep === 'folder exceeds time limit' && !fresh) {
      queue.push(folder.name);
      record(folder, { keep: 'checkout deferred to next pass' });
    } else if (!('keep' in tree) && (needsRemote || review === 'pending')) {
      // Spend pull aliases only on locally eligible folders in this slice.
      if (review === 'pending') reviews(folder.name, proof);
      pending.push(folder);
    } else record(folder, tree);
  }
  proof.resolve();
  proof.persist();
  for (const folder of pending) {
    const review = reviews(folder.name, proof);
    record(
      folder,
      review === 'pending'
        ? { keep: 'review unconfirmed' }
        : judge(
            deps,
            evidence,
            folder,
            (dir) => inspect(folder, dir),
            review === 'verified',
            undefined,
            reviews(folder.name, undefined, {}) === 'verified',
          ),
    );
  }
  for (const [path, reason] of kept)
    if (reason.startsWith('folder exceeds '))
      deps.out(`kept ${JSON.stringify(path)}: ${reason}`);
  for (const [reason, count] of reasons) deps.out(`kept ${count}: ${reason}`);

  const keyOf = (path: string) =>
    dirname(path) === deps.root ? basename(path) : basename(dirname(path));
  const carried = new Set(queue);
  if (waiting)
    for (const path of Object.keys(state.listed ?? {}))
      if (!waiting.has(keyOf(path))) carried.add(keyOf(path));
  const listed = Object.fromEntries(
    Object.entries(state.listed ?? {}).filter(([path]) => {
      const age = now.getTime() - Date.parse(since(path) ?? '');
      return age >= PASS_EVERY_MS && !carried.has(keyOf(path));
    }),
  );
  const used = Object.entries(listed)
    .filter(
      ([path, was]) =>
        existsSync(path) &&
        newest.get(path) !== was &&
        kept.get(path) !== 'commit unconfirmed' &&
        kept.get(path) !== 'review unconfirmed' &&
        kept.get(path) !== 'review verdict or archive unavailable',
    )
    .map(([path]) => path);
  const held = state.held?.length ? state.held : used;
  const verifying = continuing
    ? state.verifying === true
    : state.baseline === true;
  const armed =
    deps.mode === 'on' &&
    (state.armed === true || (verifying && !queue.length && !held.length));

  const list = (one: (typeof found)[number]) =>
    deps.out(
      `would delete ${JSON.stringify(one.path)} own ${mib(freed(one.size))}, last change ${new Date(one.newest).toISOString()}`,
    );
  const listing = (batch: typeof found) => {
    const queued = new Set(queue);
    const carry = Object.entries(state.listed ?? {}).filter(
      ([path]) => carried.has(keyOf(path)) && since(path),
    );
    return {
      queue,
      tick: now.toISOString(),
      refusal: Object.fromEntries([
        ...Object.entries(state.refusal ?? {}).filter(([dir]) => {
          const folder = relative(deps.root, dir).split('/')[0]!;
          return queued.has(folder) || (waiting && !waiting.has(folder));
        }),
        ...refusal,
      ]),
      baseline: state.baseline === true || !queue.length,
      verifying,
      listed: Object.fromEntries([
        ...carry,
        ...batch.map((one) => [one.path, one.newest]),
      ]),
      listedSince: Object.fromEntries([
        ...carry.map(([path]) => [path, since(path)!]),
        ...batch.map((one) => [one.path, now.toISOString()]),
      ]),
      listedAt: day,
    };
  };

  const report = () => {
    if (!kept.size) return;
    // Size the folders judged on this tick before work still in the queue.
    // A bounded partial answer is preferable to losing every size at timeout.
    const paths = [...kept.keys()].sort(
      (a, b) => Number(carried.has(keyOf(a))) - Number(carried.has(keyOf(b))),
    );
    const left = Math.min(
      30_000,
      Math.max(0, 170_000 - (Date.now() - started)),
    );
    if (left === 0) {
      deps.out('kept sizes unavailable: tick time budget spent');
      return;
    }
    largestKept(deps.root, kept, paths, left, deps.out);
  };

  if (!armed) {
    const total = emptySize();
    for (const one of found) merge(total, one.size);
    for (const one of found) list(one);
    deps.out(
      `dry: ${found.length} folders, about ${gib(freed(total))} in files that nothing else links to`,
    );
    if (!state.armed)
      for (const path of used)
        deps.out(
          `used again since it was listed: ${JSON.stringify(path)} (${kept.get(path) ?? 'changed'})`,
        );
    if (held.length)
      deps.out(
        `held: ${held.length} listed folders were used again, so nothing is deleted; remove scratch-sweep.json for another dry day`,
      );
    save({ lastPass: day, ...listing(found), held });
    for (const one of found)
      kept.set(one.path, held.length ? 'sweep held' : 'dry pass');
    report();
    deps.onComplete?.();
    return held.length ? 'held' : 'dry';
  }

  // Only what the pass before listed, unchanged; the rest waits a pass.
  const due = found.filter((one) => listed?.[one.path] === one.newest);
  const next = found.filter((one) => listed?.[one.path] !== one.newest);
  for (const one of next) {
    list(one);
    kept.set(one.path, 'awaiting another listing');
  }
  const root = deps.root;
  const before = free(deps, root);
  // Looked at again right before deleting: sizing takes a while.
  // Resolve pull evidence together. A due review also needs fresh
  // activity evidence and its own row checked after the final walk.
  const retirement = new CommitProof(deps.run);
  for (const one of due) reviews(one.name, retirement);
  retirement.resolve();
  const again = due.length ? gather(deps) : evidence;
  if (typeof again === 'string') {
    deps.out(`REFUSED: ${again}; nothing was deleted`);
    return 'refused';
  }
  const faulted = rootFault(deps.root, rootCheck(deps));
  if (faulted) {
    deps.out(`REFUSED: ${faulted} (${deps.root}); nothing was deleted`);
    return 'refused';
  }
  let deleted = 0;
  for (const one of due) {
    const review = reviews(one.name, retirement);
    if (review === 'pending' || review === 'live' || review === 'unavailable') {
      next.push(one);
      kept.set(one.path, 'review unconfirmed');
      continue;
    }
    const until = Date.now() + 60_000;
    const tree = judge(
      deps,
      again,
      one,
      (dir) => inspect(one, dir),
      review === 'verified',
      until,
      reviews(one.name, undefined, {}) === 'verified',
    );
    if ('keep' in tree) {
      kept.set(one.path, tree.keep);
      deps.out(`kept after all ${JSON.stringify(one.path)}: ${tree.keep}`);
      continue;
    }
    // The age-first walk predates every deferred Git call. Re-read all
    // metadata after the last one, including loose output and earlier clones.
    if (one.minAgeHours !== undefined) {
      const latest = walk(
        deps,
        one.root,
        one.path,
        deps.now().getTime() - one.minAgeHours * 3_600_000,
        () => undefined,
        true,
        until,
      );
      if ('keep' in latest || latest.newest !== tree.newest) {
        const reason =
          'keep' in latest ? latest.keep : 'changed during checkout inspection';
        kept.set(one.path, reason);
        deps.out(`kept after all ${JSON.stringify(one.path)}: ${reason}`);
        continue;
      }
    }
    if (review) {
      const final = gather(deps, again);
      const busy =
        typeof final === 'string' ? final : inUseBySession(final, one)?.keep;
      if (
        busy ||
        !changes?.current(one.name) ||
        reviews(one.name, retirement) !== review
      ) {
        next.push(one);
        kept.set(one.path, busy ?? 'review records changed');
        continue;
      }
    }
    // Only a real, unchanged child of the marked root can be removed.
    if (existsSync(join(deps.paths.root, 'scratch-sweep.off'))) {
      deps.out(
        'off: scratch-sweep.off appeared during the pass, stopping deletions',
      );
      return 'off';
    }
    const unsafe =
      one.root === deps.root
        ? beforeDelete(deps, one.path)
        : (beforeDelete(deps, one.root) ??
          beforeDelete(deps, one.path, one.root, false));
    if (unsafe) {
      deps.out(`REFUSED: ${unsafe}; nothing more was deleted`);
      return 'refused';
    }
    if (tree.newest !== one.newest) {
      kept.set(one.path, 'changed since listing');
      continue;
    }
    try {
      rmSync(one.path, { recursive: true, force: true });
      deleted += 1;
      deps.out(
        `deleted ${JSON.stringify(one.path)} own ${mib(freed(one.size))}`,
      );
    } catch (error) {
      kept.set(one.path, 'deletion failed');
      deps.out(
        `could not delete ${JSON.stringify(one.path)}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
  }
  save({ lastPass: day, ...listing(next), armed: true });
  const after = free(deps, root);
  report();
  deps.out(
    `swept: ${deleted} folders; free ${before === null ? 'unread' : gib(before)} before, ${after === null ? 'unread' : gib(after)} after${
      before === null || after === null ? '' : `, ${gib(after - before)} freed`
    }`,
  );
  deps.onComplete?.();
  return 'swept';
}

/**
 * Why a folder must not be deleted now, or null: the last look before `rmSync`.
 * `marked` is whether `root` must still be the marked scratch root; the legacy
 * folder of the one-time pass has no marker and is checked as a folder only.
 */
function beforeDelete(
  deps: SweepDeps,
  path: string,
  root = deps.root,
  marked = true,
): string | null {
  if (marked) {
    const fault = rootFault(root, rootCheck(deps));
    if (fault) return `${fault} (${root})`;
  }
  try {
    const found = deps.lstat(path);
    if (!found.isDirectory() || found.isSymbolicLink())
      return `${JSON.stringify(path)} is no longer a real folder`;
    if (found.uid !== deps.uid)
      return `${JSON.stringify(path)} is no longer this user’s`;
    if (dirname(realpathSync(path)) !== realpathSync(root))
      return `${JSON.stringify(path)} is not directly in ${root}`;
  } catch {
    return `${JSON.stringify(path)} could not be read`;
  }
  return null;
}

/** The bytes of a whole tree, links not followed, other volumes not entered. */
function measure(deps: SweepDeps, root: string, top: string) {
  const size = emptySize();
  let newest = 0;
  let unread = 0;
  const stack = [top];
  const device = deps.lstat(root).dev;
  while (stack.length) {
    const path = stack.pop()!;
    try {
      const found = deps.lstat(path);
      if (found.dev !== device) continue;
      newest = Math.max(newest, found.mtimeMs, found.ctimeMs);
      if (found.isDirectory()) {
        size.own += found.blocks * 512;
        for (const name of readdirSync(path)) stack.push(join(path, name));
      } else if (found.nlink < 2) size.own += found.blocks * 512;
      else {
        const key = `${found.dev}:${found.ino}`;
        const file = size.linked.get(key);
        if (file) file.seen += 1;
        else
          size.linked.set(key, {
            blocks: found.blocks,
            links: found.nlink,
            seen: 1,
          });
      }
    } catch {
      unread += 1;
    }
  }
  return { size, newest, unread };
}

/** `shop-platform-ops-3f2a` and `shop-platform-x` are one group: its first two dash parts. */
export const groupOf = (name: string) => name.split('-').slice(0, 2).join('-');

/**
 * What the old agent folders in `legacy` (/private/tmp) hold, for a person to
 * decide on once: count, size, name groups, and how many the sweep's own
 * guards would keep today. It reads and never deletes: nothing here removes,
 * moves or writes a file.
 */
export function legacyList(
  deps: SweepDeps,
  legacy: string,
): 'listed' | 'refused' {
  const evidence = gather(deps);
  if (typeof evidence === 'string') {
    deps.out(`REFUSED: ${evidence}; nothing was looked at`);
    return 'refused';
  }
  const all = folders(deps, legacy, legacyName);
  const total = emptySize();
  const groups = new Map<string, { count: number; size: Size }>();
  const ages = { fresh: 0, week: 0, older: 0 };
  const kept = new Map<string, number>();
  let eligible = 0;
  let unread = 0;
  const now = deps.now().getTime();
  for (const one of all) {
    const tree = measure(deps, legacy, one.path);
    unread += tree.unread;
    merge(total, tree.size);
    const group = groups.get(groupOf(one.name)) ?? {
      count: 0,
      size: emptySize(),
    };
    group.count += 1;
    merge(group.size, tree.size);
    groups.set(groupOf(one.name), group);
    const idle = now - tree.newest;
    if (idle < UNCHANGED_MS) ages.fresh += 1;
    else if (idle < 7 * UNCHANGED_MS) ages.week += 1;
    else ages.older += 1;
    const verdict = judge(deps, evidence, one);
    if ('keep' in verdict)
      kept.set(verdict.keep, (kept.get(verdict.keep) ?? 0) + 1);
    else eligible += 1;
  }
  // Loose files and links with an agent name: counted so the whole /private/tmp
  // picture is in one list, though the sweep never deletes a file or a link.
  const loose = new Map<string, { count: number; bytes: number }>();
  let looseFiles = 0;
  let looseBytes = 0;
  for (const name of readdirSync(legacy).sort()) {
    if (!legacyName(name)) continue;
    try {
      const found = deps.lstat(join(legacy, name));
      if (found.isDirectory() || found.uid !== deps.uid) continue;
      const bytes = found.isSymbolicLink() ? 0 : found.blocks * 512;
      const group = groupOf(name.replace(/\.[A-Za-z0-9]+$/, ''));
      const one = loose.get(group) ?? { count: 0, bytes: 0 };
      one.count += 1;
      one.bytes += bytes;
      loose.set(group, one);
      looseFiles += 1;
      looseBytes += bytes;
    } catch {
      unread += 1;
    }
  }
  deps.out(
    `legacy ${legacy}: ${all.length} folders of this user with an agent name, about ${gib(freed(total))} in files that nothing else links to${unread ? `; ${unread} entries could not be read` : ''}`,
  );
  deps.out(
    `last change: ${ages.fresh} within 24 h, ${ages.week} within 7 days, ${ages.older} older`,
  );
  for (const [group, one] of [...groups].sort(
    (a, b) => freed(b[1].size) - freed(a[1].size),
  ))
    deps.out(`group ${group}-*: ${one.count} folders, ${gib(freed(one.size))}`);
  for (const [reason, count] of kept)
    deps.out(`kept by a guard: ${count}: ${reason}`);
  deps.out(
    `loose files and links with an agent name (the sweep never deletes these): ${looseFiles}, ${mib(looseBytes)}`,
  );
  for (const [group, one] of [...loose]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 8))
    deps.out(`loose ${group}-*: ${one.count} files, ${mib(one.bytes)}`);
  deps.out(
    `${eligible} folders pass every guard of the sweep today; nothing was deleted, moved or changed`,
  );
  return 'listed';
}

/** The file that says the one-time legacy pass was run. */
export const legacyDonePath = (deps: SweepDeps) =>
  join(deps.paths.root, 'legacy-pass.done');

/**
 * The one-time pass over the old agent folders in `legacy` (/private/tmp), the
 * owner's OK of 2026-12-06: "delete them if they are not needed anymore".
 * Folders only, never loose files or links, of this user, named like the old
 * agent folders; every guard of the sweep is judged on each folder at this
 * moment, and again right before its delete, and each deletion is logged. It
 * runs once: the file `legacy-pass.done` in the factory home ends it for good
 * (a pass that is refused or cut short leaves no file, a finished one does).
 * The caller must have been given the explicit flag; this is never run by the
 * hourly job.
 */
export function legacyPass(
  deps: SweepDeps,
  legacy: string,
): 'swept' | 'refused' {
  const done = legacyDonePath(deps);
  if (existsSync(done)) {
    deps.out(
      `REFUSED: the legacy pass was already run (${done}); it runs once`,
    );
    return 'refused';
  }
  if (existsSync(join(deps.paths.root, 'scratch-sweep.off'))) {
    deps.out('REFUSED: scratch-sweep.off is there; nothing was looked at');
    return 'refused';
  }
  const evidence = gather(deps);
  if (typeof evidence === 'string') {
    deps.out(`REFUSED: ${evidence}; nothing was deleted`);
    return 'refused';
  }
  const found: (Folder & { newest: number; size: Size })[] = [];
  const reasons = new Map<string, number>();
  for (const folder of folders(deps, legacy, legacyName)) {
    const tree = judge(deps, evidence, folder);
    if ('keep' in tree)
      reasons.set(tree.keep, (reasons.get(tree.keep) ?? 0) + 1);
    else found.push({ ...folder, ...tree });
  }
  for (const [reason, count] of reasons) deps.out(`kept ${count}: ${reason}`);
  const before = free(deps, legacy);
  // Looked at again right before deleting: sizing takes a while.
  const again = gather(deps);
  if (typeof again === 'string') {
    deps.out(`REFUSED: ${again}; nothing was deleted`);
    return 'refused';
  }
  let deleted = 0;
  const total = emptySize();
  for (const one of found) {
    const tree = judge(deps, again, one);
    if ('keep' in tree) {
      deps.out(`kept after all ${JSON.stringify(one.path)}: ${tree.keep}`);
      continue;
    }
    const unsafe = beforeDelete(deps, one.path, legacy, false);
    if (unsafe) {
      deps.out(`REFUSED: ${unsafe}; nothing more was deleted`);
      return 'refused';
    }
    try {
      rmSync(one.path, { recursive: true, force: true });
      deleted += 1;
      merge(total, tree.size);
      deps.out(
        `deleted ${JSON.stringify(one.path)} own ${mib(freed(tree.size))}`,
      );
    } catch (error) {
      deps.out(
        `could not delete ${JSON.stringify(one.path)}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
  }
  const after = free(deps, legacy);
  deps.out(
    `legacy pass: ${deleted} of ${found.length} folders deleted, about ${gib(freed(total))} in own files; free ${before === null ? 'unread' : gib(before)} before, ${after === null ? 'unread' : gib(after)} after; the legacy pass is now off for good (${done})`,
  );
  mkdirSync(deps.paths.root, { recursive: true, mode: 0o700 });
  writeFileSync(
    done,
    `${JSON.stringify({ at: deps.now().toISOString(), deleted, listed: found.length })}\n`,
    { mode: 0o600 },
  );
  return 'swept';
}
