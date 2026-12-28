// crewmill workspace-sweep (owner, 2026-12-09):
// once a day, archive finished Paseo workspaces of the configured project and
// judge registered product worktrees, including ones outside the usual roots.
//
// Same safety shape as sweep.ts:
//   - the first pass is dry and logs what it would archive or remove;
//   - with FACTORY_WORKSPACE_SWEEP=on, a pass archives or removes only what the
//     previous pass (within 48 h) listed with the exact same fingerprint;
//   - if a previously listed item was used again before arming, the sweep stays
//     dry (held) until a person removes workspace-sweep.json;
//   - `workspace-sweep.off` in the factory home stops the pass;
//   - unreadable evidence stops the whole pass without changing anything;
//   - never passes `--force` to `paseo workspace archive` or `git worktree remove`;
//   - any non-local workspace with a worktree on disk must also pass every
//     worktree safety guard (since `paseo workspace archive` removes a clean
//     worktree automatically);
//   - sends one summary line to the lead only when something was actually removed.
//
// Later additions:
//   - workspaces on one worktree are judged and archived together, as a group;
//   - an orphaned process tree left in a finished group's worktree (every
//     process this user's, working in the worktree, its chain ending at
//     launchd, and the whole tree serving only that worktree) is listed on one
//     pass and stopped with SIGTERM on a later armed pass;
//   - a locked worktree whose workspaces are all finished, and which every
//     other guard would let go, is told to the lead once per lock reason;
//   - one pass at a time: the CLI holds workspace-sweep.lock;
//   - a quick lane: a group whose every agent is archived and whose worktree
//     HEAD is the head of a merged or closed pull request, or inside it, is
//     judged on every hourly tick with a 1 h unchanged window, and archived by
//     the next quick pass (45 min or more later) if unchanged, once the sweep
//     has armed;
//   - a HEAD inside a merged or closed pull request (an ancestor of its final
//     head, which GitHub keeps as refs/pull/<n>/head) counts as safe, like
//     its head;
//   - the finished workspaces still waiting, with why, for `crewmill status`.
//   - on an installation set to `standalone`, a pass of its own over that
//     runtime's records instead (workspace-sweep-standalone.ts).
import { waitingReason } from './workspace-reason.ts';
import {
  DAY,
  lockEnd,
  protectedWorktree,
  keepReason,
  keepProblem,
  unlockCommand,
  noticeTime,
  outsideBatch,
  type WorktreeNotice,
} from './worktree-policy.ts';
import { hostOf, LOCAL_HOST } from './runtime/runtime.ts';

import type { Check } from './setup/step.ts';
import { withLock } from './lock.ts';
import { PRODUCT } from './project.ts';
import { paseoWorktreesIn } from './local-settings.ts';
import {
  rmSync,
  mkdirSync,
  mkdtempSync,
  cpSync,
  chmodSync,
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import type { Roster } from './product.ts';
import { sharedRoot, type Paths } from './log.ts';
import { ROW } from './roster.ts';
import {
  RuntimeError,
  runtimeDaemonDown,
  runtimeFor,
  type AgentRuntime,
  type RuntimeSession,
  type RuntimeWorkspace,
} from './runtime/index.ts';
import type { Runner } from './runner.ts';
import { rootFault, SHARED } from './scratch.ts';
import {
  contentHash,
  privateBackupRoot,
  untrackedFiles,
  worktreeChecks,
  KEPT_CHANGES,
  STANDALONE_SWEEP_STATE,
  standaloneWorkspaceSweep,
} from './workspace-sweep-standalone.ts';
import {
  AGENT_IDLE_MS,
  forms,
  LISTING_GOOD_MS,
  overlaps,
  overlapsLocation,
  parseWorktrees,
  PASS_EVERY_MS,
  readOpenFiles,
  cleanupGit,
  cleanupStatus,
  real,
  sameLocation,
  strictlyUnder,
  under,
  walkWorktree,
  WORKTREE_UNCHANGED_MS,
  type OpenFile,
  type ProcessInfo,
  type WorktreeEntry,
} from './worktree-evidence.ts';

export {
  AGENT_IDLE_MS,
  LISTING_GOOD_MS,
  parseLsof,
  parseWorktrees,
  PASS_EVERY_MS,
  WORKTREE_UNCHANGED_MS,
} from './worktree-evidence.ts';

/** Quick passes run at most this often; the job ticks hourly. */
export const QUICK_EVERY_MS = 45 * 60_000;
/** The quick lane's unchanged window for a merged or closed pull request's worktree. */
export const QUICK_UNCHANGED_MS = 60 * 60_000;
/** A quick listing older than this counts for nothing. */
export const QUICK_LISTING_GOOD_MS = 3 * 60 * 60_000;

export const DEFAULT_REPO_SLUG = PRODUCT.repo;
export const DEFAULT_PROJECT = PRODUCT.paseoProject;
export const DEFAULT_PASEO_WORKTREES_REL = PRODUCT.paseoWorktrees;
/** What the real-folder guards protect when the folder is not configured. */
export const GUARDED_PASEO_WORKTREES_REL =
  PRODUCT.paseoWorktrees || PRODUCT.paseoWorktreeRoot;

/**
 * The project's Paseo worktree folder relative to the home folder: the
 * configured one, else the one Paseo lists the project's worktrees in
 * (local-settings.ts), else an absent folder. Only the slower daily lane
 * may act on registered trees in an unresolved Paseo folder.
 */
export function paseoWorktreesRel(
  run: WorkspaceSweepDeps['run'],
  home: string,
  configured = DEFAULT_PASEO_WORKTREES_REL,
  runtime?: AgentRuntime,
) {
  if (configured) return configured;
  let listed: unknown;
  try {
    listed = runtimeFor(run, { runtime })
      .workspace.list()
      .filter((one) => hostOf(one) === LOCAL_HOST);
  } catch {
    listed = undefined;
  }
  return (
    paseoWorktreesIn(
      listed,
      PRODUCT.paseoProject,
      home,
      PRODUCT.paseoWorktreeRoot,
    ) || join(PRODUCT.paseoWorktreeRoot, '.unresolved')
  );
}
export const DEFAULT_PRODUCT_CHECKOUT_REL = PRODUCT.checkout;

const WORKSPACE_ID = /^wks_[A-Za-z0-9_-]{1,64}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const SLUG_PART = /^[A-Za-z0-9_.-]+$/;
const ROSTER_ROLES: ReadonlySet<string> = new Set(Object.keys(ROW));

import type { Call as RunnerCall } from './runtime/standalone/ssh.ts';
export interface WorkspaceSweepDeps {
  early?: boolean;
  kept?: Map<string, string>;
  program?: string;
  remoteCall?: (name: string) => RunnerCall;
  /** Installation resolved by the doctor, even for a secondary project. */
  installationHome?: string;
  /** Available only to a confirmed repair. */
  approved?: () => WorkspaceSweepDeps;
  /** Doctor handles only untracked leftovers, never tracked or ignored data. */
  leftoversOnly?: boolean;
  paths: Paths;
  run: Runner;
  runtime?: AgentRuntime;
  now: () => Date;
  mode: 'off' | 'dry' | 'on';
  /** The factory scratch root (`FACTORY_SCRATCH`, ~/.cache/crewmill). */
  scratchRoot: string;
  /** Paseo's configured project worktree directory. */
  paseoWorktrees: string;
  /** The configured main product checkout. */
  productCheckout: string;
  /** The user's home folder. */
  home: string;
  /** A checkout or worktree of the product repo for `git worktree` commands. */
  repo: string;
  /** Installation folders and enabled checkout paths, in addition to local.worktreeKeep. */
  keepFolders?: readonly string[];
  /** Additional checkouts that must stay protected alongside repo. */
  protectedRepos?: readonly string[];
  /** GitHub owner/repo slug for merged/closed PR head checks. */
  repoSlug: string;
  roster: () => Roster | null;
  /** This process's own folder, which a trustworthy lsof must show. */
  cwd: string;
  uid: number;
  lstat: (path: string) => Stats;
  out: (
    line: string,
    keepReason?: string,
    runnerRemoval?: 'folder' | 'worktree',
  ) => void;
  quickOnly?: () => void;
  /** The full quick inventory for a daily report, even when the log says only what changed. */
  quickKept?: (reasons: Iterable<string>) => void;
  /** Sends one summary line to the lead when at least one item was removed. */
  tell: (message: string) => boolean;
}

export type WorkspaceSweepResult =
  'off' | 'waiting' | 'dry' | 'held' | 'swept' | 'refused';

interface PaseoWorkspace {
  workspaceId: string;
  project?: string;
  name?: string;
  isolation?: string;
  cwd: string;
  background?: boolean;
}

interface PaseoAgent {
  id: string;
  status: string;
  cwd?: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  workspaceId?: string | null;
}

/** One lane's listing: item key to fingerprint. */
interface QuickListing {
  at: string;
  workspaces: Record<string, string>;
  stops: Record<string, string>;
  /** What quick passes did since the last daily summary to the lead. */
  tally: { archived: number; stopped: number };
}

/** What the last pass left waiting: finished workspace ID to why it is still there. */
export interface WaitingSummary {
  at: string;
  workspaces: Record<string, string>;
}

interface State {
  lastPass?: string;
  listedWorkspaces?: Record<string, string>;
  listedWorktrees?: Record<string, string>;
  /** Stray processes the daily lane listed: pid to fingerprint. */
  listedStops?: Record<string, string>;
  listedAt?: string;
  held?: string[];
  armed?: boolean;
  quick?: QuickListing;
  /** Daily work done under pressure since the last regular summary. */
  deferredSummary?: { archived: number; removed: number; stopped: number };
  /** Locked worktrees already told to the lead: path to lock reason. */
  outsideNotices?: Record<string, WorktreeNotice>;
  outsideListed?: string[];
  scanAfter?: string;
  reportedLocks?: Record<string, string>;
  waiting?: WaitingSummary;
}
interface Evidence {
  workspaces: PaseoWorkspace[];
  agents: PaseoAgent[];
  nonArchivedAgents: PaseoAgent[];
  leadId: string;
  leadWorkspaceId: string | null;
  rosterIds: Set<string>;
  open: OpenFile[];
  processes: Map<number, ProcessInfo>;
  worktrees: WorktreeEntry[];
  prCache: Map<string, PrCheck>;
}

/** How long a lane waits, and whether it needs a merged or closed pull request head. */
interface Lane {
  /** Doctor only. A preview and its exact recheck may include untracked files. */
  doctor?: 'inspect' | 'backup';
  quick: boolean;
  unchangedMs: number;
  window: string;
}

const DAILY: Lane = {
  quick: false,
  unchangedMs: WORKTREE_UNCHANGED_MS,
  window: '48 h',
};
const QUICK: Lane = {
  quick: true,
  unchangedMs: QUICK_UNCHANGED_MS,
  window: '1 h',
};

/** A process left running in a finished worktree, to be stopped if still there next pass. */
interface Stray {
  pid: number;
  command: string;
  worktree: string;
  fingerprint: string;
}

/**
 * A merged or closed pull request is `inside` when HEAD is not its final head
 * but an ancestor of it: GitHub keeps `refs/pull/<n>/head` after the branch is
 * deleted, so every commit of HEAD is still on GitHub.
 */
type PrCheck =
  | { kind: 'merged'; number: number; inside?: boolean }
  | { kind: 'closed'; number: number; inside?: boolean }
  | { kind: 'open'; number: number }
  | { kind: 'none' }
  | { kind: 'error'; why?: string };

/** Kept: a detached HEAD that is on no origin branch and in no merged or closed pull request. */
export const KEEP_DETACHED =
  'detached HEAD is not on origin or a merged/closed PR';
/** Kept: a branch's HEAD that is on no origin branch and in no merged or closed pull request. */
export const KEEP_NO_PR = 'HEAD is not on origin or a merged/closed PR';
/** Waiting reasons only a person can settle, which `crewmill status` names one by one. */
export const REVIEW_REASONS: ReadonlyMap<string, string> = new Map([
  [KEEP_DETACHED, 'detached HEAD'],
  [KEEP_NO_PR, 'no pull request'],
]);

interface WorktreeCandidate {
  entry: WorktreeEntry;
  realPath: string;
  head: string;
  newest: number;
  reason: string;
  fingerprint: string;
}

/** Product workspaces judged together: every non-local workspace on one worktree, or one local workspace. */
interface Group {
  members: PaseoWorkspace[];
  cwd: string;
  local: boolean;
}

interface GroupCandidate {
  group: Group;
  reason: string;
  fingerprint: string;
  worktree?: WorktreeCandidate;
}

interface GroupKept {
  dirty?: boolean;
  keep: string;
  /** The member whose own state kept the group, when it was one member. */
  by?: string;
  /** Every member passed the agent checks: the group is finished but waits. */
  finished: boolean;
  lock?: { path: string; reason: string };
  strays?: Stray[];
}

type WorktreeVerdict =
  | { keep: string; dirty?: boolean; lockReason?: string; strays?: Stray[] }
  | WorktreeCandidate;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function validRepoSlug(slug: string): boolean {
  const parts = slug.split('/');
  if (parts.length !== 2) return false;
  return parts.every(
    (part) => SLUG_PART.test(part) && part !== '.' && part !== '..',
  );
}

/** Expand a leading `~` from Paseo's `ls` output into `home`. */
export function expandHome(raw: string, home: string): string {
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return join(home, raw.slice(2));
  return raw;
}

function protectedFolders(deps: WorkspaceSweepDeps): string[] {
  return [
    ...new Set([
      ...[
        deps.repo,
        deps.productCheckout,
        deps.paths.root,
        ...(deps.protectedRepos ?? []),
      ].flatMap((folder) => [folder, real(folder)]),
    ]),
  ];
}

function forbiddenRootPath(
  candidate: string,
  deps: WorkspaceSweepDeps,
  label: string,
  forbidPaseoParent: boolean,
): string | null {
  const homes = [...new Set([deps.home, real(deps.home)])];
  if (
    SHARED.includes(candidate) ||
    homes.some((home) => under(home, candidate))
  )
    return `${label} is a shared or home folder`;
  if (forbidPaseoParent) {
    const paseoParents = homes.map((home) => join(home, '.paseo', 'worktrees'));
    if (paseoParents.some((parent) => under(parent, candidate)))
      return `${label} holds all Paseo projects' worktrees`;
  }
  for (const folder of protectedFolders(deps)) {
    if (overlaps(candidate, folder))
      return `${label} overlaps a protected folder (${folder})`;
  }
  return null;
}

/** Validate both allowed worktree roots and repo slug; returns a refusal message or null. */
function checkRoots(deps: WorkspaceSweepDeps): string | null {
  const invalid = keepProblem(deps.keepFolders);
  if (invalid) return invalid;
  if (!validRepoSlug(deps.repoSlug))
    return `invalid repo slug (${deps.repoSlug})`;

  const scratchFault = rootFault(deps.scratchRoot, {
    uid: deps.uid,
    home: deps.home,
    repo: deps.repo,
  });
  if (scratchFault && scratchFault !== 'missing')
    return `${scratchFault} (${deps.scratchRoot})`;
  const scratchProtected =
    forbiddenRootPath(deps.scratchRoot, deps, 'the scratch root', false) ??
    (scratchFault === null
      ? forbiddenRootPath(
          real(deps.scratchRoot),
          deps,
          'the scratch root',
          false,
        )
      : null);
  if (scratchProtected) return `${scratchProtected} (${deps.scratchRoot})`;

  const paseoRoot = deps.paseoWorktrees;
  if (
    !isAbsolute(paseoRoot) ||
    normalize(paseoRoot) !== paseoRoot ||
    paseoRoot.endsWith('/')
  )
    return `paseo worktrees root is not a normal absolute path (${paseoRoot})`;
  const lexicalPaseo = forbiddenRootPath(
    paseoRoot,
    deps,
    'paseo worktrees root',
    true,
  );
  if (lexicalPaseo) return `${lexicalPaseo} (${paseoRoot})`;

  let stat: Stats | null = null;
  try {
    stat = deps.lstat(paseoRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      return `paseo worktrees root could not be read (${paseoRoot})`;
  }
  if (stat) {
    if (stat.isSymbolicLink())
      return `paseo worktrees root is a link (${paseoRoot})`;
    if (!stat.isDirectory())
      return `paseo worktrees root is not a folder (${paseoRoot})`;
    if (stat.uid !== deps.uid)
      return `paseo worktrees root is not this user's (${paseoRoot})`;
    if ((stat.mode & 0o022) !== 0)
      return `paseo worktrees root can be written by others (${paseoRoot})`;
    let resolvedPaseo: string;
    try {
      resolvedPaseo = realpathSync(paseoRoot);
    } catch {
      return `paseo worktrees root could not be read (${paseoRoot})`;
    }
    const realFault = forbiddenRootPath(
      resolvedPaseo,
      deps,
      'paseo worktrees root',
      true,
    );
    if (realFault) return `${realFault} (${paseoRoot})`;
    try {
      deps.lstat(join(paseoRoot, '.git'));
      return `paseo worktrees root holds a git checkout (${paseoRoot})`;
    } catch {
      // No .git directly inside the root.
    }
  }
  return null;
}

/** Gather all live Paseo, roster, lsof and git worktree evidence; fail-closed on any error. */
function gather(deps: WorkspaceSweepDeps, doctor = false): Evidence | string {
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: deps.installationHome ?? sharedRoot(deps.paths),
  });
  let rawWorkspaces: RuntimeWorkspace[];
  try {
    rawWorkspaces = runtime.workspace.list();
  } catch (error) {
    // A daemon that is not running skips the tick (factory-main.ts).
    if (runtimeDaemonDown(error)) throw error;
    if (error instanceof RuntimeError && error.reason === 'unreadable-entry')
      return 'the workspace list had an unreadable entry';
    return 'the workspace list could not be read';
  }
  if (!rawWorkspaces.length) return 'the workspace list could not be read';
  const workspaces: PaseoWorkspace[] = [];
  for (const item of rawWorkspaces) {
    if (hostOf(item) !== LOCAL_HOST) continue;
    if (typeof item.id !== 'string' || typeof item.cwd !== 'string')
      return 'the workspace list had an unreadable entry';
    workspaces.push({
      workspaceId: item.id,
      project: item.project,
      name: item.name,
      isolation: item.isolation,
      cwd: item.cwd,
      background: item.background,
    });
  }

  let rawAgents: RuntimeSession[];
  try {
    rawAgents = runtime.list({ global: true, includeArchived: true });
  } catch (error) {
    if (runtimeDaemonDown(error)) throw error;
    return 'the session list could not be read';
  }
  if (!rawAgents.length) return 'the session list could not be read';
  const agents: PaseoAgent[] = [];
  for (const item of rawAgents) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.status !== 'string'
    )
      return 'the session list had an unreadable entry';
    const labels: Record<string, string> = {};
    if (isRecord(item.labels)) {
      for (const [key, value] of Object.entries(item.labels))
        if (typeof value === 'string') labels[key] = value;
    }
    agents.push({
      id: item.id,
      status: item.status,
      cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : null,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
      lastUserMessageAt:
        typeof item.lastUserMessageAt === 'string'
          ? item.lastUserMessageAt
          : null,
      archivedAt: typeof item.archivedAt === 'string' ? item.archivedAt : null,
      labels,
      workspaceId:
        typeof item.workspaceId === 'string' ? item.workspaceId : null,
    });
  }
  const nonArchivedAgents = agents.filter((one) => !one.archivedAt);
  if (!nonArchivedAgents.length) return 'the session list had no live sessions';

  const roster = deps.roster();
  if (!roster || !roster.lead) return 'the roster could not be read';
  const leadId = roster.lead;
  const rosterIds = new Set<string>(
    Object.values(roster).filter((id): id is string => Boolean(id)),
  );
  const leadAgent = agents.find((one) => one.id === leadId);
  if (!leadAgent) return 'the lead session was not found in Paseo';
  const leadWorkspaceId = leadAgent.workspaceId ?? null;

  const git = deps.run('git', [
    '-C',
    deps.repo,
    'worktree',
    'list',
    '--porcelain',
    ...(doctor ? [] : ['-z']),
  ]);
  if (git.code !== 0 || git.signal)
    return 'the git worktrees could not be read (workspace-sweep requires Git 2.36+ for -z)';
  const worktrees = parseWorktrees(git.stdout);
  if (
    !worktrees.length ||
    worktrees.some((one) => !isAbsolute(one.path)) ||
    new Set(worktrees.map((one) => one.path)).size !== worktrees.length
  )
    return 'the git worktrees could not be read';

  return {
    workspaces,
    agents,
    nonArchivedAgents,
    leadId,
    leadWorkspaceId,
    rosterIds,
    open: [],
    processes: new Map(),
    worktrees,
    prCache: new Map(),
  };
}

/** Read every open file with its process; fail-closed when lsof cannot be trusted. */
function readOpen(deps: WorkspaceSweepDeps, evidence: Evidence): string | null {
  const read = readOpenFiles(deps.run, deps.cwd);
  if (typeof read === 'string') return read;
  evidence.open = read.open;
  evidence.processes = read.processes;
  return null;
}

/** Sessions, roster and worktrees, then every open file. */
function gatherAll(
  deps: WorkspaceSweepDeps,
  doctor = false,
): Evidence | string {
  const evidence = gather(deps, doctor);
  if (typeof evidence === 'string') return evidence;
  return readOpen(deps, evidence) ?? evidence;
}

function isProductWorkspace(
  ws: PaseoWorkspace,
  deps: WorkspaceSweepDeps,
): boolean {
  if (ws.project !== DEFAULT_PROJECT) return false;
  const cwdForms = forms(expandHome(ws.cwd, deps.home));
  const checkoutForms = forms(deps.productCheckout);
  const paseoForms = forms(deps.paseoWorktrees);
  return cwdForms.some(
    (cwd) =>
      checkoutForms.some((root) => under(cwd, root)) ||
      paseoForms.some((root) => under(cwd, root)),
  );
}

function agentLastActiveMs(agent: PaseoAgent): number | null {
  const raw = [agent.updatedAt, agent.createdAt, agent.lastUserMessageAt];
  let newest = 0;
  for (const value of raw) {
    if (!value) continue;
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    if (parsed > newest) newest = parsed;
  }
  return newest > 0 ? newest : null;
}

/** True when `realPath` is strictly inside one of the two allowed worktree roots and overlaps no protected path. */
function inAllowedWorktreeRoot(
  deps: WorkspaceSweepDeps,
  realPath: string,
): boolean {
  const homes = [...new Set([deps.home, real(deps.home)])];
  if (homes.some((home) => under(home, realPath))) return false;
  for (const folder of protectedFolders(deps)) {
    if (overlaps(realPath, folder)) return false;
  }
  for (const root of [deps.scratchRoot, deps.paseoWorktrees]) {
    try {
      const stat = deps.lstat(root);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (strictlyUnder(realPath, realpathSync(root))) return true;
    } catch {
      // Missing root cannot contain a worktree.
    }
  }
  return false;
}

function isInScopeWorktree(
  deps: WorkspaceSweepDeps,
  entry: WorktreeEntry,
): { realPath: string } | null {
  if (entry.main || entry.bare) return null;
  if (keepReason(entry.path, deps.keepFolders)) return null;
  if (!isAbsolute(entry.path)) return null;
  try {
    const stat = deps.lstat(entry.path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    if (stat.uid !== deps.uid) return null;
    const resolved = realpathSync(entry.path);
    if (inAllowedWorktreeRoot(deps, resolved)) return { realPath: resolved };
    if (
      forbiddenRootPath(resolved, deps, 'worktree', true) ||
      [deps.scratchRoot, deps.paseoWorktrees].some((root) =>
        overlapsLocation(root, resolved),
      )
    )
      return null;
    return { realPath: resolved };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const resolved = real(entry.path);
      return inAllowedWorktreeRoot(deps, resolved)
        ? { realPath: resolved }
        : null;
    }
    return null;
  }
}

/**
 * Whether `head` is an ancestor of pull request `number`'s final head
 * `prHead`, fetching `refs/pull/<number>/head` (no ref or FETCH_HEAD written)
 * only when that commit is not here yet.
 */
function insidePrHead(
  deps: WorkspaceSweepDeps,
  head: string,
  number: number,
  prHead: string,
): 'yes' | 'no' | 'error' {
  const have = () => {
    const found = deps.run('git', [
      '-C',
      deps.repo,
      'cat-file',
      '-e',
      `${prHead}^{commit}`,
    ]);
    return found.code === 0 && !found.signal;
  };
  if (!have()) {
    // Objects only: no ref (`--refmap=` skips the configured fetch refspecs,
    // which would otherwise update a matching remote-tracking ref), no
    // FETCH_HEAD, no submodule, no maintenance run in the checkout, and no
    // credential prompt for a job with no one to answer.
    const fetch = deps.run(
      'git',
      [
        '-C',
        deps.repo,
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-write-fetch-head',
        '--no-recurse-submodules',
        '--no-auto-maintenance',
        '--refmap=',
        'origin',
        `refs/pull/${String(number)}/head`,
      ],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    );
    if (fetch.code !== 0 || fetch.signal || !have()) return 'error';
  }
  const ancestor = deps.run('git', [
    '-C',
    deps.repo,
    'merge-base',
    '--is-ancestor',
    head,
    prHead,
  ]);
  if (ancestor.signal) return 'error';
  if (ancestor.code === 0) return 'yes';
  if (ancestor.code === 1) return 'no';
  return 'error';
}

/**
 * The pull request HEAD is the final head of, else the merged or closed one
 * HEAD is inside: GitHub lists every pull request that holds a commit, not
 * only the one it heads.
 */
function checkHeadPr(
  deps: WorkspaceSweepDeps,
  evidence: Pick<Evidence, 'prCache'>,
  head: string,
  exactOnly = false,
): PrCheck {
  const cached = evidence.prCache.get(head);
  if (cached) return cached;
  const done = (result: PrCheck) => {
    evidence.prCache.set(head, result);
    return result;
  };
  const run = deps.run('gh', [
    'api',
    `repos/${deps.repoSlug}/commits/${head}/pulls?per_page=100`,
  ]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    return done({ kind: 'error' });
  }
  if (run.code !== 0 || !Array.isArray(parsed)) return done({ kind: 'error' });
  let merged: number | null = null;
  let closed: number | null = null;
  const holding: { kind: 'merged' | 'closed'; number: number; sha: string }[] =
    [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    const prHead = isRecord(item.head) ? item.head.sha : undefined;
    const number =
      typeof item.number === 'number' && Number.isSafeInteger(item.number)
        ? item.number
        : 0;
    const kind =
      typeof item.merged_at === 'string' && item.merged_at.length > 0
        ? 'merged'
        : 'closed';
    if (prHead !== head) {
      if (
        item.state === 'closed' &&
        number > 0 &&
        typeof prHead === 'string' &&
        COMMIT_SHA.test(prHead)
      )
        holding.push({ kind, number, sha: prHead });
      continue;
    }
    if (item.state === 'open') return done({ kind: 'open', number });
    if (item.state === 'closed') {
      if (kind === 'merged') merged = merged ?? number;
      else closed = closed ?? number;
    }
  }
  if (merged !== null) return done({ kind: 'merged', number: merged });
  if (closed !== null) return done({ kind: 'closed', number: closed });

  // Doctor previews must neither fetch refs nor accept an ancestor as proof of landing.
  if (exactOnly) return done({ kind: 'none' });

  // A merged pull request first; one whose head cannot be read keeps HEAD.
  holding.sort(
    (a, b) => Number(a.kind === 'closed') - Number(b.kind === 'closed'),
  );
  let unreadable: (typeof holding)[number] | null = null;
  for (const one of holding) {
    const inside = insidePrHead(deps, head, one.number, one.sha);
    if (inside === 'yes')
      return done({ kind: one.kind, number: one.number, inside: true });
    if (inside === 'error') unreadable = unreadable ?? one;
  }
  if (unreadable)
    return done({
      kind: 'error',
      why: `the head of ${unreadable.kind} PR #${String(unreadable.number)} could not be read`,
    });
  return done({ kind: 'none' });
}

const prPlace = (pr: {
  kind: 'merged' | 'closed';
  number: number;
  inside?: boolean;
}) => `HEAD ${pr.inside ? 'inside' : 'of'} ${pr.kind} PR #${String(pr.number)}`;

/** What a worktree judgement may leave out: the group's own workspaces and agents. */
interface WorktreeExclude {
  workspaceIds: Set<string>;
  agentIds: Set<string>;
  /** A finished group's worktree: orphaned process trees in it are strays, not users. */
  allowStrays: boolean;
}

/**
 * The processes holding files under the worktree, when every one of them is
 * a stray: this user's, working in the worktree, with every ancestor up to
 * launchd (pid 1) also this user's and working in the worktree, and with the
 * whole tree under that launchd child serving only this worktree: every
 * descendant this user's and working in it, and none holding a file in
 * another registered worktree. A process started from a terminal, an editor
 * or a live session has an ancestor working elsewhere, and a shared daemon
 * born here (a tmux server, a helper for several worktrees) has a descendant
 * or a file elsewhere, so neither is ever a stray. Null when any holder is
 * not a stray.
 */
function strayHolders(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  holders: Set<number>,
  wtForms: string[],
  worktree: string,
): Stray[] | null {
  const inside = (path: string | undefined) =>
    path !== undefined && wtForms.some((wt) => under(path, wt));
  const children = new Map<number, number[]>();
  for (const one of evidence.processes.values())
    if (one.ppid !== null)
      children.set(one.ppid, [...(children.get(one.ppid) ?? []), one.pid]);
  const files = new Map<number, string[]>();
  for (const file of evidence.open)
    files.set(file.pid, [...(files.get(file.pid) ?? []), file.path]);
  const otherRoots = evidence.worktrees
    .filter((entry) => !entry.bare && !sameLocation(entry.path, worktree))
    .flatMap((entry) => forms(entry.path))
    .concat((deps.protectedRepos ?? []).flatMap(forms));
  const elsewhere = (path: string) =>
    !inside(path) && otherRoots.some((root) => under(path, root));
  // The whole tree under a launchd child serves only this worktree.
  const servesHere = (root: number): boolean => {
    const seen = new Set<number>();
    const stack = [root];
    while (stack.length) {
      const pid = stack.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      const one = evidence.processes.get(pid);
      if (!one || one.uid !== deps.uid || !inside(one.cwd)) return false;
      if ((files.get(pid) ?? []).some(elsewhere)) return false;
      stack.push(...(children.get(pid) ?? []));
    }
    return true;
  };
  const stray = (pid: number): boolean => {
    const seen = new Set<number>();
    for (let at = pid; ;) {
      if (seen.has(at)) return false;
      seen.add(at);
      const one = evidence.processes.get(at);
      if (!one || one.uid !== deps.uid || !inside(one.cwd)) return false;
      if (one.ppid === 1) return servesHere(at);
      if (one.ppid === null || one.ppid < 1) return false;
      at = one.ppid;
    }
  };
  const pids = [...holders].sort((a, b) => a - b);
  if (!pids.every(stray)) return null;
  // The start time tells a reused pid apart from the process that was listed.
  const ps = deps.run('ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')]);
  if (ps.code !== 0 || ps.signal) return null;
  const started = new Map<number, string>();
  for (const line of ps.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (match) started.set(Number(match[1]), match[2]!);
  }
  const found: Stray[] = [];
  for (const pid of pids) {
    const one = evidence.processes.get(pid)!;
    const start = started.get(pid);
    if (!start) return null;
    found.push({
      pid,
      command: one.command,
      worktree,
      fingerprint: JSON.stringify([pid, one.ppid, one.command, one.cwd, start]),
    });
  }
  return found;
}

function judgeWorktree(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  entry: WorktreeEntry,
  realPath: string,
  lane: Lane,
  exclude?: WorktreeExclude,
): WorktreeVerdict {
  if (protectedWorktree(entry.path, evidence.worktrees))
    return { keep: 'overlaps a protected checkout or another worktree' };
  const outside = !inAllowedWorktreeRoot(deps, realPath);
  if (outside) {
    if (lane.quick || lane.doctor) return { keep: 'outside daily sweep roots' };
    if (
      evidence.nonArchivedAgents.some(
        (agent) =>
          !agent.cwd &&
          !evidence.workspaces.some(
            (ws) => ws.workspaceId === agent.workspaceId,
          ),
      )
    )
      return { keep: 'a live session could not be placed' };
    if (
      exclude &&
      evidence.nonArchivedAgents.some((agent) =>
        exclude?.agentIds.has(agent.id),
      )
    )
      return { keep: 'used by a live session' };
    if (entry.path !== realPath)
      return { keep: 'worktree path has a linked ancestor' };

    lane = { ...lane, unchangedMs: 7 * DAY, window: '7 days' };
  }
  if (entry.locked) {
    // Worth telling the lead only when the lock is the one thing left: every
    // other guard, strays included, would let it go.
    const rest = judgeWorktree(
      deps,
      evidence,
      { ...entry, locked: false },
      realPath,
      lane,
      exclude && { ...exclude, allowStrays: false },
    );
    return 'keep' in rest
      ? { keep: 'worktree is locked' }
      : { keep: 'worktree is locked', lockReason: entry.lockReason ?? '' };
  }
  if (entry.prunable || !existsSync(entry.path))
    return { keep: 'worktree path is missing or prunable' };

  const workspaceCwds = evidence.workspaces
    .filter((ws) => !exclude?.workspaceIds.has(ws.workspaceId))
    .flatMap((ws) => forms(expandHome(ws.cwd, deps.home)));
  if (
    workspaceCwds.some((cwd) => overlapsLocation(cwd, entry.path)) ||
    workspaceCwds.some((cwd) => overlapsLocation(cwd, realPath))
  )
    return { keep: 'used by a live workspace' };

  const sessionCwds = evidence.nonArchivedAgents
    .filter((agent) => !exclude?.agentIds.has(agent.id))
    .flatMap((agent) =>
      agent.cwd ? forms(expandHome(agent.cwd, deps.home)) : [],
    );
  if (
    sessionCwds.some((cwd) => overlapsLocation(cwd, entry.path)) ||
    sessionCwds.some((cwd) => overlapsLocation(cwd, realPath))
  )
    return { keep: 'used by a live session' };

  const wtForms = [...new Set([...forms(entry.path), ...forms(realPath)])];
  const holders = new Set(
    evidence.open
      .filter((file) => wtForms.some((wt) => under(file.path, wt)))
      .map((file) => file.pid),
  );
  let strays: Stray[] = [];
  if (holders.size) {
    const found = exclude?.allowStrays
      ? strayHolders(deps, evidence, holders, wtForms, entry.path)
      : null;
    if (!found) return { keep: 'a process has it open' };
    strays = found;
  }
  if (!entry.head || !COMMIT_SHA.test(entry.head))
    return { keep: 'HEAD could not be read' };

  // The quick lane is only for a HEAD in a merged or closed pull request.
  let quickPr: PrCheck | null = null;
  if (lane.quick) {
    quickPr = checkHeadPr(deps, evidence, entry.head, !!lane.doctor);
    if (quickPr.kind === 'error')
      return { keep: quickPr.why ?? 'PR status could not be checked' };
    if (quickPr.kind !== 'merged' && quickPr.kind !== 'closed')
      return { keep: 'HEAD is not in a merged or closed PR' };
  }

  // `--no-optional-locks` keeps the read-only check from refreshing `.git/index`
  // or racing with a concurrent git command.
  const status = deps.run('git', [
    ...cleanupStatus(entry.path, 'normal'),
    ...(outside ? ['--ignored=matching'] : []),
  ]);
  if (status.code !== 0 || status.signal)
    return { keep: 'git status could not be read' };
  if (status.stdout.trim().length > 0 && lane.doctor !== 'backup')
    return { keep: 'has uncommitted or untracked changes', dirty: true };

  const gitDirRun = deps.run('git', [
    '-C',
    entry.path,
    'rev-parse',
    '--git-dir',
  ]);
  const rawGitDir = gitDirRun.stdout.trim();
  if (gitDirRun.code !== 0 || gitDirRun.signal || !rawGitDir)
    return { keep: 'git dir could not be read' };
  const gitDir = isAbsolute(rawGitDir)
    ? rawGitDir
    : join(entry.path, rawGitDir);

  if (outside) {
    // A manually moved directory may now be another repository. Confirm the
    // registration points back here before even considering Git's removal.
    const backlink = join(gitDir, 'gitdir');
    try {
      if (
        realpathSync(readFileSync(backlink, 'utf8').replace(/\n$/, '')) !==
        join(realPath, '.git')
      )
        return { keep: 'worktree registration changed' };
    } catch {
      return { keep: 'worktree registration could not be proven' };
    }
  }

  const cutoff = deps.now().getTime() - lane.unchangedMs;
  const walked = walkWorktree(
    deps.lstat,
    realPath,
    gitDir,
    cutoff,
    lane.window,
  );
  if ('keep' in walked) return walked;

  let reason: string;
  const unchanged = `clean, unchanged ${lane.window}+`;
  if (quickPr?.kind === 'merged' || quickPr?.kind === 'closed') {
    reason = `${unchanged}, ${prPlace(quickPr)}`;
  } else {
    const remote = deps.run('git', [
      '-C',
      deps.repo,
      'branch',
      '-r',
      '--contains',
      entry.head,
    ]);
    if (remote.code !== 0 || remote.signal)
      return { keep: 'remote branches could not be read' };
    const onOrigin = remote.stdout
      .split('\n')
      .map((line) => line.trim())
      .some((line) => /^origin\/(?!HEAD\b)/.test(line));
    if (onOrigin) {
      reason = `${unchanged}, HEAD on origin`;
    } else {
      const pr = checkHeadPr(deps, evidence, entry.head);
      if (pr.kind === 'merged' || pr.kind === 'closed')
        reason = `${unchanged}, ${prPlace(pr)}`;
      else if (pr.kind === 'open')
        return { keep: `HEAD belongs to open PR #${String(pr.number)}` };
      else if (pr.kind === 'error')
        return { keep: pr.why ?? 'PR status could not be checked' };
      else return { keep: entry.branch ? KEEP_NO_PR : KEEP_DETACHED };
    }
  }

  // Everything else says finished: only the strays still hold it.
  if (strays.length)
    return { keep: 'a process left running in it has it open', strays };

  return {
    entry,
    realPath,
    head: entry.head,
    newest: walked.newest,
    reason,
    fingerprint: outside
      ? JSON.stringify([entry.head, entry.branch, walked.newest])
      : `${entry.head}:${String(walked.newest)}`,
  };
}

function pathExistsNoFollow(deps: WorkspaceSweepDeps, path: string): boolean {
  try {
    deps.lstat(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

interface MemberVerdict {
  reason: string;
  mine: PaseoAgent[];
  allArchived: boolean;
}

/** One workspace's own sessions: the hard guards and whether every agent is done. */
function judgeMember(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  ws: PaseoWorkspace,
): { keep: string } | MemberVerdict {
  if (!WORKSPACE_ID.test(ws.workspaceId))
    return { keep: 'invalid workspace ID' };
  const expandedCwd = expandHome(ws.cwd, deps.home);
  const mine = evidence.agents.filter(
    (agent) =>
      agent.workspaceId === ws.workspaceId ||
      (!agent.workspaceId &&
        agent.cwd !== undefined &&
        sameLocation(expandHome(agent.cwd, deps.home), expandedCwd)),
  );

  // Hard never guards: owner brainstorm, lead workspace, any current roster seat.
  if (mine.some((agent) => agent.labels?.purpose === 'owner-brainstorm'))
    return { keep: 'label purpose=owner-brainstorm' };
  if (
    ws.workspaceId === evidence.leadWorkspaceId ||
    mine.some((agent) => agent.id === evidence.leadId) ||
    mine.some((agent) => !agent.archivedAt && agent.labels?.role === 'lead')
  )
    return { keep: "the lead's workspace" };
  if (mine.some((agent) => evidence.rosterIds.has(agent.id)))
    return { keep: 'holds a roster agent' };

  const nonArchived = mine.filter((agent) => !agent.archivedAt);
  if (nonArchived.length === 0)
    return { reason: 'no non-archived agent', mine, allArchived: true };
  const active = nonArchived.find((agent) => agent.status !== 'closed');
  if (active) return { keep: `has a ${active.status || 'live'} agent` };
  if (nonArchived.some((agent) => ROSTER_ROLES.has(agent.labels?.role ?? '')))
    return { keep: 'closed agent has a roster role label' };
  const nowMs = deps.now().getTime();
  for (const agent of nonArchived) {
    const last = agentLastActiveMs(agent);
    if (last === null || last > nowMs || nowMs - last < AGENT_IDLE_MS)
      return { keep: 'closed agent active within 24 h' };
  }
  return {
    reason: 'every agent archived or closed for 24 h+',
    mine,
    allArchived: false,
  };
}

/**
 * Product workspaces in the order Paseo lists them, with every non-local
 * workspace whose folder is one registered worktree, or inside it, in one
 * group: Paseo keeps a worktree while any active workspace is on it, so they
 * are finished, and archived, together. A group's folder is that worktree, or
 * the workspace's own folder when it is in no registered worktree.
 */
function groupWorkspaces(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  daily = false,
): Group[] {
  const groups: Group[] = [];
  for (const ws of evidence.workspaces) {
    if (
      !isProductWorkspace(ws, deps) &&
      !(
        daily &&
        ws.project === DEFAULT_PROJECT &&
        ws.isolation !== 'local' &&
        evidence.worktrees.some(
          (entry) =>
            !entry.main &&
            !entry.bare &&
            under(real(expandHome(ws.cwd, deps.home)), real(entry.path)),
        )
      )
    )
      continue;
    const cwd = expandHome(ws.cwd, deps.home);
    if (ws.isolation === 'local') {
      groups.push({ members: [ws], cwd, local: true });
      continue;
    }
    const anchor =
      evidence.worktrees.find(
        (entry) => !entry.main && !entry.bare && sameLocation(entry.path, cwd),
      )?.path ??
      evidence.worktrees.find(
        (entry) =>
          !entry.main &&
          !entry.bare &&
          forms(cwd).some((one) =>
            forms(entry.path).some((root) => strictlyUnder(one, root)),
          ),
      )?.path ??
      cwd;
    // Only records in the same worktree join; a record on a parent folder
    // stays alone and keeps every worktree under it, as before.
    const same = groups.find(
      (group) => !group.local && sameLocation(group.cwd, anchor),
    );
    if (same) same.members.push(ws);
    else groups.push({ members: [ws], cwd: anchor, local: false });
  }
  return groups;
}

const groupKey = (group: Group) =>
  group.members
    .map((ws) => ws.workspaceId)
    .sort()
    .join(',');

/** The group's registered worktree entry, when its folder is a git worktree. */
function groupEntry(
  evidence: Evidence,
  group: Group,
): WorktreeEntry | undefined {
  return evidence.worktrees.find((entry) =>
    sameLocation(entry.path, group.cwd),
  );
}

/**
 * The quick lane's cheap test: every agent of every member archived, and the
 * worktree an unlocked registered one whose HEAD is the head of, or inside, a
 * merged or closed pull request. Needs no open-file evidence.
 */
function quickEligible(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  group: Group,
): boolean {
  if (group.local) return false;
  for (const ws of group.members) {
    const verdict = judgeMember(deps, evidence, ws);
    if ('keep' in verdict || !verdict.allArchived) return false;
  }
  const entry = groupEntry(evidence, group);
  if (!entry || entry.locked || !entry.head || !COMMIT_SHA.test(entry.head))
    return false;
  const scoped = isInScopeWorktree(deps, entry);
  if (!scoped || !inAllowedWorktreeRoot(deps, scoped.realPath)) return false;
  const pr = checkHeadPr(deps, evidence, entry.head);
  return pr.kind === 'merged' || pr.kind === 'closed';
}

function judgeGroup(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  group: Group,
  lane: Lane,
): GroupKept | GroupCandidate {
  const members: [PaseoWorkspace, MemberVerdict][] = [];
  for (const ws of group.members) {
    const verdict = judgeMember(deps, evidence, ws);
    if ('keep' in verdict)
      return { keep: verdict.keep, by: ws.workspaceId, finished: false };
    members.push([ws, verdict]);
  }
  if (lane.quick && !members.every(([, verdict]) => verdict.allArchived))
    return { keep: 'not every agent is archived', finished: true };
  const reasons = [...new Set(members.map(([, verdict]) => verdict.reason))];
  const reason =
    reasons.length === 1
      ? reasons[0]!
      : 'every agent archived or closed for 24 h+';

  // `paseo workspace archive` (even without --force) removes a clean worktree on
  // disk, so any non-local workspace (including omitted isolation, fail-closed)
  // must pass every worktree safety guard and include its worktree fingerprint.
  let worktree: WorktreeCandidate | undefined;
  if (!group.local) {
    const kept = keepReason(group.cwd, deps.keepFolders);
    if (kept) return { keep: kept, finished: true };
    const matchedEntry = groupEntry(evidence, group);
    const hasPath =
      matchedEntry !== undefined || pathExistsNoFollow(deps, group.cwd);
    if (hasPath) {
      if (!matchedEntry)
        return {
          keep: 'workspace worktree is not registered in git',
          finished: true,
        };
      const scoped = isInScopeWorktree(deps, matchedEntry);
      if (!scoped)
        return {
          keep: 'workspace worktree is outside allowed roots',
          finished: true,
        };
      const wtVerdict = judgeWorktree(
        deps,
        evidence,
        matchedEntry,
        scoped.realPath,
        lane,
        {
          workspaceIds: new Set(group.members.map((ws) => ws.workspaceId)),
          agentIds: new Set(
            members.flatMap(([, verdict]) =>
              verdict.mine.map((agent) => agent.id),
            ),
          ),
          allowStrays: inAllowedWorktreeRoot(deps, scoped.realPath),
        },
      );
      if ('keep' in wtVerdict)
        return {
          keep: wtVerdict.keep,
          ...(wtVerdict.dirty ? { dirty: true } : {}),
          finished: true,
          ...(wtVerdict.lockReason !== undefined
            ? {
                lock: { path: matchedEntry.path, reason: wtVerdict.lockReason },
              }
            : {}),
          ...(wtVerdict.strays ? { strays: wtVerdict.strays } : {}),
        };
      worktree = wtVerdict;
    } else if (
      evidence.open.some((file) =>
        forms(group.cwd).some((cwd) => under(file.path, cwd)),
      )
    ) {
      return { keep: 'a process has its worktree open', finished: true };
    }
  }

  // One member's fingerprint is the one the sweep has always used, so a
  // listing made before groups still counts.
  const prints = members
    .map(([ws, verdict]) =>
      JSON.stringify({
        cwd: real(expandHome(ws.cwd, deps.home)),
        worktree: worktree?.fingerprint ?? null,
        agents: verdict.mine
          .map((agent) => [
            agent.id,
            agent.status,
            agent.archivedAt ?? null,
            agent.updatedAt ?? null,
            agent.labels?.role ?? null,
            agent.labels?.purpose ?? null,
          ])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      }),
    )
    .sort();
  const fingerprint =
    prints.length === 1
      ? prints[0]!
      : JSON.stringify([groupKey(group), prints]);
  return {
    group,
    reason: worktree ? `${reason}; ${worktree.reason}` : reason,
    fingerprint,
    worktree,
  };
}

function beforeRemoveWorktree(
  deps: WorkspaceSweepDeps,
  candidate: WorktreeCandidate,
): string | null {
  const rootProblem = checkRoots(deps);
  if (rootProblem) return rootProblem;
  try {
    const stat = deps.lstat(candidate.entry.path);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      return `${JSON.stringify(candidate.entry.path)} is no longer a real folder`;
    if (stat.uid !== deps.uid)
      return `${JSON.stringify(candidate.entry.path)} is no longer this user's`;
    const resolved = realpathSync(candidate.entry.path);
    if (
      resolved !== candidate.realPath ||
      !isInScopeWorktree(deps, candidate.entry)
    )
      return `${JSON.stringify(candidate.entry.path)} is outside the allowed worktree roots`;
  } catch {
    return `${JSON.stringify(candidate.entry.path)} could not be read`;
  }
  return null;
}

const wsLabel = (ws: PaseoWorkspace) => JSON.stringify(ws.name ?? ws.cwd);

/** A record of strings from state, or an empty one when it is anything else. */
function strings(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

interface Tally {
  archived: number;
  removed: number;
  stopped: number;
  archivedIds: Set<string>;
}

const newTally = (): Tally => ({
  archived: 0,
  removed: 0,
  stopped: 0,
  archivedIds: new Set(),
});

const count = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : 0;

/** The quick lane's state, or null when there is none or it cannot be read. */
function readQuick(state: State): QuickListing | null {
  const quick: unknown = state.quick;
  if (!isRecord(quick) || typeof quick.at !== 'string') return null;
  const tally = isRecord(quick.tally) ? quick.tally : {};
  return {
    at: quick.at,
    workspaces: strings(quick.workspaces),
    stops: strings(quick.stops),
    tally: { archived: count(tally.archived), stopped: count(tally.stopped) },
  };
}

/** The state file and how a pass replaces it. */
interface Ctx {
  state: State;
  save: (next: State) => void;
  now: Date;
}

/** What one lane's judging of the groups found. */
interface Judged {
  candidates: GroupCandidate[];
  stops: { group: Group; strays: Stray[] }[];
  locks: { path: string; reason: string; names: string[] }[];
  kept: Map<string, string>;
  /** Finished workspaces of the judged groups, with why each still waits. */
  waiting: Map<string, string>;
}

export { waitingReason } from './workspace-reason.ts';

function judgeGroups(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  groups: Group[],
  lane: Lane,
  logKept: (ws: PaseoWorkspace, reason: string) => void,
): Judged {
  const judged: Judged = {
    candidates: [],
    stops: [],
    locks: [],
    kept: new Map(),
    waiting: new Map(),
  };
  for (const group of groups) {
    const verdict = judgeGroup(deps, evidence, group, lane);
    if (!('keep' in verdict)) {
      judged.candidates.push(verdict);
      continue;
    }
    for (const ws of group.members) {
      const reason =
        verdict.by && verdict.by !== ws.workspaceId
          ? `shares its worktree with ${verdict.by}: ${verdict.keep}`
          : verdict.keep;
      judged.kept.set(ws.workspaceId, reason);
      if (verdict.finished)
        judged.waiting.set(ws.workspaceId, waitingReason(verdict.keep));
      logKept(ws, reason);
    }
    if (verdict.lock)
      judged.locks.push({
        ...verdict.lock,
        names: group.members.map(wsLabel),
      });
    if (verdict.strays?.length)
      judged.stops.push({ group, strays: verdict.strays });
  }
  return judged;
}

/** Tell the lead once about each locked worktree of a finished group; forget unlocked ones. */
function reportLocks(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  ctx: Ctx,
  locks: Judged['locks'],
): Record<string, string> {
  const told = strings(ctx.state.reportedLocks);
  for (const path of Object.keys(told)) {
    const entry = evidence.worktrees.find((one) => one.path === path);
    if (!entry?.locked || told[path] !== (entry.lockReason ?? ''))
      delete told[path];
  }
  const fresh = [];
  for (const lock of new Map(locks.map((lock) => [lock.path, lock])).values()) {
    if (told[lock.path] === lock.reason) continue;
    const end = lockEnd(lock.reason, ctx.now, deps.repoSlug, deps.run);
    if (end) fresh.push({ ...lock, end });
    else
      deps.out(
        'kept lock: end pending or unreadable ' + JSON.stringify(lock.path),
      );
  }
  if (!fresh.length) return told;
  const text = fresh
    .map((lock) => {
      const who = lock.names.length
        ? 'every agent of ' + lock.names.join(', ') + ' is finished'
        : 'otherwise eligible';
      const how =
        lock.end === 'no end'
          ? ' To set an end, unlock it first and then use crewmill workspace-sweep lock.'
          : '';
      return `${JSON.stringify(lock.path)} is locked (${lock.reason ? JSON.stringify(lock.reason) : 'no reason given'}); ${who}; ${lock.end}. If nothing needs it, run ${unlockCommand(lock.path)}.${how}`;
    })
    .join(' ');
  const sent = deps.tell('workspace-sweep: ' + text);
  for (const lock of fresh) {
    deps.out(
      `${sent ? 'told the lead' : 'could not tell the lead'}: worktree ${JSON.stringify(lock.path)} is locked (${JSON.stringify(lock.reason)})`,
    );
    if (sent) told[lock.path] = lock.reason;
  }
  return told;
}

/** Re-judge a listed group on fresh evidence and archive every member, as one unit. */
function archiveGroup(
  deps: WorkspaceSweepDeps,
  again: Evidence,
  againGroups: Group[],
  one: GroupCandidate,
  lane: Lane,
  tally: Tally,
): 'archived' | 'kept' | 'refused' {
  const key = groupKey(one.group);
  const live = againGroups.find((group) => groupKey(group) === key);
  if (!live) {
    // Gone entirely: archived by someone else. Otherwise its group changed.
    const present = new Set(again.workspaces.map((ws) => ws.workspaceId));
    for (const ws of one.group.members)
      if (present.has(ws.workspaceId))
        deps.out(
          `kept workspace after all ${ws.workspaceId}: its group changed during pass`,
        );
    return 'kept';
  }
  const verdict = judgeGroup(deps, again, live, lane);
  if ('keep' in verdict) {
    for (const ws of one.group.members)
      deps.out(`kept workspace after all ${ws.workspaceId}: ${verdict.keep}`);
    return 'kept';
  }
  if (verdict.fingerprint !== one.fingerprint) {
    for (const ws of one.group.members)
      deps.out(
        `kept workspace after all ${ws.workspaceId}: changed during pass`,
      );
    return 'kept';
  }
  if (verdict.worktree) {
    const unsafe = beforeRemoveWorktree(deps, verdict.worktree);
    if (unsafe) {
      deps.out(`REFUSED: ${unsafe}; nothing more was removed`);
      return 'refused';
    }
  }
  // Paseo removes the worktree with the last record on it, so the members
  // are archived one after another with no new look at the worktree between.
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: deps.installationHome ?? sharedRoot(deps.paths),
  });
  for (const ws of live.members) {
    try {
      runtime.workspace.archive(ws.workspaceId);
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
      deps.out(
        `could not archive workspace ${ws.workspaceId}: ${error.signal ? `stopped by ${error.signal}` : `exit ${String(error.code ?? 1)}`}`,
      );
      continue;
    }
    tally.archived += 1;
    tally.archivedIds.add(ws.workspaceId);
    deps.out(
      `archived workspace ${ws.workspaceId} (${wsLabel(ws)}): ${one.reason}`,
    );
  }
  return 'archived';
}

/** Re-judge a group whose strays were listed and stop each one still the same process. */
function stopStrays(
  deps: WorkspaceSweepDeps,
  again: Evidence,
  againGroups: Group[],
  stop: { group: Group; strays: Stray[] },
  listed: Record<string, string>,
  lane: Lane,
  tally: Tally,
): void {
  const due = stop.strays.filter(
    (one) => listed[String(one.pid)] === one.fingerprint,
  );
  if (!due.length) return;
  const key = groupKey(stop.group);
  const live = againGroups.find((group) => groupKey(group) === key);
  const verdict = live ? judgeGroup(deps, again, live, lane) : null;
  const still = verdict && 'keep' in verdict ? (verdict.strays ?? []) : [];
  for (const one of due) {
    const same = still.find((other) => other.fingerprint === one.fingerprint);
    if (!same) {
      deps.out(
        `did not stop process ${String(one.pid)} (${JSON.stringify(one.command)}) in ${JSON.stringify(one.worktree)}: ${verdict && 'keep' in verdict && !verdict.strays ? verdict.keep : 'it changed during pass'}`,
      );
      continue;
    }
    const res = deps.run('kill', ['-TERM', String(one.pid)]);
    if (res.code === 0 && !res.signal) {
      tally.stopped += 1;
      deps.out(
        `stopped process ${String(one.pid)} (${JSON.stringify(one.command)}) in ${JSON.stringify(one.worktree)}: left running in a finished worktree`,
      );
    } else {
      deps.out(
        `could not stop process ${String(one.pid)} (${JSON.stringify(one.command)}): exit ${String(res.code)}`,
      );
    }
  }
}

const stopListing = (stops: Judged['stops']) =>
  Object.fromEntries(
    stops.flatMap(({ strays }) =>
      strays.map((one) => [String(one.pid), one.fingerprint]),
    ),
  );

const logWouldStop = (deps: WorkspaceSweepDeps, stops: Judged['stops']) => {
  for (const { strays } of stops)
    for (const one of strays)
      deps.out(
        `would stop process ${String(one.pid)} (${JSON.stringify(one.command)}) in ${JSON.stringify(one.worktree)}: left running in a finished worktree`,
      );
};

/**
 * The finished workspaces still there, with why: from this lane's judging,
 * and for the other lane's groups what that lane said last.
 */
function waitingNow(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  ctx: Ctx,
  groups: Group[],
  judgedGroups: Set<Group>,
  judged: Judged,
  listedAs: string,
  otherLane: string,
): WaitingSummary {
  const before = strings(ctx.state.waiting?.workspaces);
  const now: Record<string, string> = {};
  for (const group of groups) {
    if (judgedGroups.has(group)) {
      for (const ws of group.members) {
        const reason = judged.waiting.get(ws.workspaceId);
        if (reason) now[ws.workspaceId] = reason;
      }
      continue;
    }
    if (
      group.members.every((ws) => !('keep' in judgeMember(deps, evidence, ws)))
    )
      for (const ws of group.members)
        now[ws.workspaceId] =
          before[ws.workspaceId] ?? `waiting for the ${otherLane}`;
  }
  for (const one of judged.candidates)
    for (const ws of one.group.members) now[ws.workspaceId] = listedAs;
  return { at: ctx.now.toISOString(), workspaces: now };
}

/** The daily lane: every group not in the quick lane, and every worktree without a workspace. */
function dailyPass(deps: WorkspaceSweepDeps, ctx: Ctx): WorkspaceSweepResult {
  const { state, now } = ctx;
  const evidence = gatherAll(deps);
  if (typeof evidence === 'string') {
    deps.out(`REFUSED: ${evidence}; nothing was removed`);
    return 'refused';
  }

  // Visit a bounded slice of new paths. Always revisit the previous listing
  // so the next day can act on exactly the same outside candidates.
  const outside = evidence.worktrees.filter(
    (entry) =>
      !entry.main &&
      !entry.bare &&
      isAbsolute(entry.path) &&
      !inAllowedWorktreeRoot(deps, real(entry.path)),
  );
  const { scanAfter, deferred } = outsideBatch(
    outside.map((entry) => entry.path),
    state.scanAfter,
    state.outsideListed,
  );
  const allGroups = groupWorkspaces(deps, evidence, true);
  const groups = allGroups.filter((group) => !deferred.has(group.cwd));
  const quickGroups = new Set(
    groups.filter((group) => quickEligible(deps, evidence, group)),
  );
  const dailyGroups = groups.filter((group) => !quickGroups.has(group));
  const judged = judgeGroups(deps, evidence, dailyGroups, DAILY, (ws, why) =>
    deps.out(`kept workspace ${ws.workspaceId} (${wsLabel(ws)}): ${why}`, why),
  );
  if (deps.kept)
    for (const group of dailyGroups) {
      const reason = judged.kept.get(group.members[0]!.workspaceId);
      if (reason && !group.local) deps.kept.set(group.cwd, reason);
    }
  for (const group of quickGroups)
    for (const ws of group.members)
      deps.out(
        `left to the quick lane: workspace ${ws.workspaceId} (${wsLabel(ws)}): every agent archived, HEAD in a merged or closed PR`,
      );

  const previous = state.outsideNotices ?? {};
  const notices: Record<string, WorktreeNotice> = {};
  for (const path of deferred)
    if (previous[path]) notices[path] = previous[path];
  const eligibleOutside = (one: WorktreeCandidate) => {
    if (inAllowedWorktreeRoot(deps, one.realPath)) return true;
    const path = one.entry.path;
    const saved = previous[path];
    if (saved && noticeTime(saved, one.entry, now.getTime()) !== null) {
      notices[path] = saved;
      return true;
    }
    const label = JSON.stringify(one.entry.branch ?? one.head);
    if (
      !deps.tell(
        `workspace-sweep: listed ${JSON.stringify(path)} (${label}) outside the usual roots. Kept for at least 24 h. Set local.worktreeKeep to keep it.`,
      )
    ) {
      deps.out('kept: could not notify lead ' + JSON.stringify(path));
      return false;
    }
    notices[path] = {
      at: deps.now().getTime(),
      head: one.head,
      branch: one.entry.branch ?? null,
    };
    ctx.save({ ...ctx.state, outsideNotices: { ...previous, ...notices } });
    return true;
  };
  const wtFound: WorktreeCandidate[] = [];
  const wsFound = judged.candidates.filter(
    (one) => !one.worktree || eligibleOutside(one.worktree),
  );
  const wtKept = new Map<string, string>();
  for (const entry of evidence.worktrees) {
    if (deferred.has(entry.path)) {
      deps.out('deferred to a later daily batch ' + JSON.stringify(entry.path));
      continue;
    }
    const kept = keepReason(entry.path, deps.keepFolders);
    if (kept) {
      deps.kept?.set(entry.path, kept);
      deps.out('kept worktree ' + JSON.stringify(entry.path) + ': ' + kept);
      continue;
    }
    const scoped = isInScopeWorktree(deps, entry);
    if (!scoped) {
      if (!entry.main && !entry.bare)
        deps.out(
          'kept protected or unreadable worktree ' + JSON.stringify(entry.path),
        );
      continue;
    }
    const verdict = judgeWorktree(
      deps,
      evidence,
      entry,
      scoped.realPath,
      DAILY,
    );
    if ('keep' in verdict) {
      if (verdict.lockReason !== undefined)
        judged.locks.push({
          path: entry.path,
          reason: verdict.lockReason,
          names: [],
        });
      deps.kept?.set(scoped.realPath, verdict.keep);
      wtKept.set(scoped.realPath, verdict.keep);
      deps.out(
        `kept worktree ${JSON.stringify(entry.path)} (${(entry.head ?? 'unknown').slice(0, 9)}): ${verdict.keep}`,
        verdict.keep,
      );
    } else if (eligibleOutside(verdict)) wtFound.push(verdict);
  }

  const reportedLocks = reportLocks(deps, evidence, ctx, judged.locks);
  // Kept at once, so a pass refused further on does not tell them again.
  if (
    JSON.stringify(reportedLocks) !==
    JSON.stringify(strings(state.reportedLocks))
  )
    ctx.save({ ...ctx.state, reportedLocks });

  const wsFingerprints = new Map(
    wsFound.flatMap((one) =>
      one.group.members.map((ws) => [ws.workspaceId, one.fingerprint]),
    ),
  );
  const wtFingerprints = new Map(
    wtFound.map((one) => [one.realPath, one.fingerprint]),
  );
  const activeWsIds = new Set(
    evidence.workspaces.map((one) => one.workspaceId),
  );
  const quickWsIds = new Set(
    [...quickGroups].flatMap((group) =>
      group.members.map((ws) => ws.workspaceId),
    ),
  );

  const listingAge = state.listedAt
    ? now.getTime() - Date.parse(state.listedAt)
    : Number.NaN;
  const listingFresh =
    Number.isFinite(listingAge) &&
    listingAge >= 0 &&
    listingAge <= LISTING_GOOD_MS;
  const listedWorkspaces = listingFresh ? state.listedWorkspaces : undefined;
  const listedWorktrees = listingFresh ? state.listedWorktrees : undefined;
  const listedStops = listingFresh ? strings(state.listedStops) : {};
  const hasFreshListing =
    listingFresh &&
    (listedWorkspaces !== undefined || listedWorktrees !== undefined);

  // Deferral skips only this comparison. Only protection can withdraw an
  // existing hold. A local workspace archives a record, so it still needs
  // its own use check even when the checkout itself is protected.
  const protectedPath = (path: string) =>
    keepReason(path, deps.keepFolders) !== null;
  const protectedIds = new Set<string>();
  const deferredIds = new Set<string>();
  for (const group of allGroups) {
    if (group.local) continue;
    const kept = protectedPath(group.cwd);
    for (const member of group.members) {
      if (kept) protectedIds.add(member.workspaceId);
      if (deferred.has(group.cwd)) deferredIds.add(member.workspaceId);
    }
  }
  const usedWorkspaces = Object.entries(listedWorkspaces ?? {})
    .filter(
      ([id, was]) =>
        activeWsIds.has(id) &&
        !protectedIds.has(id) &&
        !deferredIds.has(id) &&
        !quickWsIds.has(id) &&
        wsFingerprints.get(id) !== was,
    )
    .map(([id]) => `workspace:${id}`);
  const usedWorktrees = Object.entries(listedWorktrees ?? {})
    .filter(
      ([path, was]) =>
        existsSync(path) &&
        !deferred.has(path) &&
        !protectedPath(path) &&
        wtFingerprints.get(path) !== was,
    )
    .map(([path]) => `worktree:${path}`);
  const used = [...usedWorkspaces, ...usedWorktrees];
  const previousHolds = Array.isArray(state.held)
    ? state.held.filter((id) => {
        if (typeof id !== 'string') return true;
        if (id.startsWith('workspace:'))
          return !protectedIds.has(id.slice('workspace:'.length));
        if (id.startsWith('worktree:'))
          return !protectedPath(id.slice('worktree:'.length));
        return true;
      })
    : [];
  const held = previousHolds.length ? previousHolds : used;
  // An early inspection during the first dry day must compare against the
  // original listing. Replacing it would either shorten or restart that day.
  const observing =
    !state.armed && hasFreshListing && listingAge < PASS_EVERY_MS;
  const armed =
    deps.mode === 'on' &&
    (state.armed === true || (hasFreshListing && !observing && !held.length));

  const logWouldWs = (one: GroupCandidate) => {
    if (one.worktree)
      deps.kept?.set(one.worktree.realPath, 'awaiting another listing');
    for (const ws of one.group.members)
      deps.out(
        `would archive workspace ${ws.workspaceId} (${wsLabel(ws)}): ${one.reason}`,
      );
  };
  const logWouldWt = (one: WorktreeCandidate) => {
    deps.kept?.set(one.realPath, 'awaiting another listing');
    deps.out(
      `would remove worktree ${JSON.stringify(one.entry.path)} (${one.head.slice(0, 9)}): ${one.reason}`,
    );
  };
  const makeListing = (
    workspaces: GroupCandidate[],
    worktrees: WorktreeCandidate[],
    stops: Judged['stops'],
  ) => ({
    outsideListed: [
      ...worktrees,
      ...workspaces.flatMap((one) => (one.worktree ? [one.worktree] : [])),
    ]
      .filter((one) => notices[one.entry.path])
      .map((one) => one.entry.path),
    listedWorkspaces: Object.fromEntries(
      workspaces.flatMap((one) =>
        one.group.members.map((ws) => [ws.workspaceId, one.fingerprint]),
      ),
    ),
    listedWorktrees: Object.fromEntries(
      worktrees.map((one) => [one.realPath, one.fingerprint]),
    ),
    listedStops: stopListing(stops),
    listedAt: now.toISOString(),
  });
  const waiting = (listedAs: string) =>
    waitingNow(
      deps,
      evidence,
      ctx,
      groups,
      new Set(dailyGroups),
      judged,
      listedAs,
      'quick pass',
    );
  // What the daily lane does not own stays as the quick lane left it.
  const keepQuick = {
    deferredSummary: state.deferredSummary,
    ...(readQuick(state) ? { quick: readQuick(state)! } : {}),
    scanAfter,
    outsideNotices: notices,
    reportedLocks,
  };

  if (!armed) {
    for (const one of wsFound) logWouldWs(one);
    logWouldStop(deps, judged.stops);
    for (const one of wtFound) logWouldWt(one);
    deps.out(
      `dry: ${wsFound.length} workspace groups to archive, ${wtFound.length} worktrees to remove`,
    );
    if (!state.armed) {
      for (const item of used) {
        const reason = item.startsWith('workspace:')
          ? (judged.kept.get(item.slice('workspace:'.length)) ?? 'changed')
          : (wtKept.get(item.slice('worktree:'.length)) ?? 'changed');
        deps.out(`used again since it was listed: ${item} (${reason})`);
      }
    }
    if (held.length)
      deps.out(
        `held: ${held.length} listed items were used again, so nothing is removed; remove workspace-sweep.json for another dry day`,
      );
    ctx.save({
      ...keepQuick,
      ...(observing
        ? {
            lastPass: state.lastPass,
            listedAt: state.listedAt,
            listedWorkspaces: state.listedWorkspaces,
            listedWorktrees: state.listedWorktrees,
            listedStops: state.listedStops,
            outsideListed: state.outsideListed,
          }
        : {
            lastPass: now.toISOString(),
            ...makeListing(wsFound, wtFound, judged.stops),
          }),
      held,
      waiting: waiting('listed for the next daily pass'),
    });
    return held.length ? 'held' : 'dry';
  }

  // Re-gather right before archiving or removing: scans take a while.
  const again = gatherAll(deps);
  if (typeof again === 'string') {
    deps.out(`REFUSED: ${again}; nothing was removed`);
    return 'refused';
  }
  const rootAgain = checkRoots(deps);
  if (rootAgain) {
    deps.out(`REFUSED: ${rootAgain}; nothing was removed`);
    return 'refused';
  }
  const againGroups = groupWorkspaces(deps, again, true);

  const ready = (one: WorktreeCandidate) => {
    if (inAllowedWorktreeRoot(deps, one.realPath)) return true;
    const at = noticeTime(notices[one.entry.path], one.entry, now.getTime());
    return at !== null && now.getTime() - at >= DAY;
  };
  const dueWs = wsFound.filter(
    (one) =>
      (!one.worktree || ready(one.worktree)) &&
      one.group.members.every(
        (ws) => listedWorkspaces?.[ws.workspaceId] === one.fingerprint,
      ),
  );
  const nextWs = wsFound.filter((one) => !dueWs.includes(one));
  const dueWt = wtFound.filter(
    (one) => ready(one) && listedWorktrees?.[one.realPath] === one.fingerprint,
  );
  const nextWt = wtFound.filter((one) => !dueWt.includes(one));
  const nextStops = judged.stops
    .map(({ group, strays }) => ({
      group,
      strays: strays.filter(
        (one) => listedStops[String(one.pid)] !== one.fingerprint,
      ),
    }))
    .filter(({ strays }) => strays.length);

  for (const one of nextWs) logWouldWs(one);
  logWouldStop(deps, nextStops);
  for (const one of nextWt) logWouldWt(one);

  const tally = newTally();
  const quick = readQuick(state);
  const summary = (stoppedEarly: boolean) => {
    const archived = tally.archived + count(state.deferredSummary?.archived);
    const stopped = tally.stopped + count(state.deferredSummary?.stopped);
    const removed = tally.removed + count(state.deferredSummary?.removed);
    // Quick passes add to their own tally every hour. Carry early daily
    // actions separately so neither source is counted twice or lost.
    const counts = deps.early
      ? {
          deferredSummary: { archived, stopped, removed },
          quick: quick ?? undefined,
        }
      : {
          deferredSummary: undefined,
          quick: quick
            ? { ...quick, tally: { archived: 0, stopped: 0 } }
            : undefined,
        };
    const totalArchived = archived + (quick?.tally.archived ?? 0);
    const totalStopped = stopped + (quick?.tally.stopped ?? 0);
    if (!deps.early && (totalArchived || removed || totalStopped))
      deps.tell(
        `workspace-sweep: archived ${totalArchived} workspaces, removed ${removed} worktrees${totalStopped ? `, stopped ${totalStopped} processes` : ''}${stoppedEarly ? ' (stopped early; see workspace-sweep.log)' : ' (see workspace-sweep.log)'}`,
      );
    if (stoppedEarly && (totalArchived || removed || totalStopped))
      ctx.save({ ...ctx.state, ...counts });
    return counts;
  };

  // A seven-day candidate can be the last tree of a slow batch. Refresh
  // global evidence for that deletion, including removal by workspace archive.
  const refresh = (wt: WorktreeCandidate | undefined) => {
    if (!wt || inAllowedWorktreeRoot(deps, wt.realPath)) return again;
    const current = gatherAll(deps);
    if (typeof current === 'string')
      deps.out('REFUSED: ' + current + '; nothing more was removed');
    return current;
  };
  for (const one of dueWs) {
    const live = refresh(one.worktree);
    if (typeof live === 'string') {
      summary(true);
      return 'refused';
    }
    const liveGroups =
      live === again ? againGroups : groupWorkspaces(deps, live, true);
    const done = archiveGroup(deps, live, liveGroups, one, DAILY, tally);
    if (done === 'refused') {
      summary(true);
      return 'refused';
    }
  }
  for (const stop of judged.stops)
    stopStrays(deps, again, againGroups, stop, listedStops, DAILY, tally);

  for (const one of dueWt) {
    const current = refresh(one);
    if (typeof current === 'string') {
      summary(true);
      return 'refused';
    }
    const liveEntry = current.worktrees.find(
      (entry) => isInScopeWorktree(deps, entry)?.realPath === one.realPath,
    );
    if (!liveEntry) continue;
    const unsafe = beforeRemoveWorktree(deps, one);
    if (unsafe) {
      deps.out(`REFUSED: ${unsafe}; nothing more was removed`);
      summary(true);
      return 'refused';
    }
    const verdict = judgeWorktree(
      deps,
      current,
      liveEntry,
      one.realPath,
      DAILY,
    );
    if ('keep' in verdict) {
      deps.out(
        `kept worktree after all ${JSON.stringify(one.entry.path)}: ${verdict.keep}`,
        verdict.keep,
      );
      continue;
    }
    if (verdict.fingerprint !== one.fingerprint) {
      deps.out(
        `kept worktree after all ${JSON.stringify(one.entry.path)}: changed during pass`,
      );
      continue;
    }
    const res = deps.run('git', [
      '-C',
      deps.repo,
      ...cleanupGit,
      'worktree',
      'remove',
      '--',
      one.entry.path,
    ]);
    if (res.code === 0 && !res.signal) {
      tally.removed += 1;
      deps.out(
        `removed worktree ${JSON.stringify(one.entry.path)} (${one.head.slice(0, 9)}): ${one.reason}`,
      );
    } else {
      deps.out(
        `could not remove worktree ${JSON.stringify(one.entry.path)}: exit ${String(res.code)}`,
      );
    }
  }

  deps.out(
    `swept: archived ${tally.archived} workspaces, removed ${tally.removed} worktrees, stopped ${tally.stopped} processes`,
  );
  const counts = summary(false);
  const left = waiting('listed for the next daily pass');
  for (const id of tally.archivedIds) delete left.workspaces[id];
  ctx.save({
    scanAfter,
    outsideNotices: notices,
    reportedLocks,
    ...counts,
    lastPass: now.toISOString(),
    ...makeListing(nextWs, nextWt, nextStops),
    armed: true,
    waiting: left,
  });
  return 'swept';
}

/**
 * The quick lane, on every tick: groups whose every agent is archived and
 * whose worktree HEAD is the head of, or inside, a merged or closed pull
 * request. It touches no daily-lane state, acts only once the daily lane has
 * armed, and tells the lead nothing: the daily summary counts what it did.
 */
function quickPass(
  deps: WorkspaceSweepDeps,
  ctx: Ctx,
  dailyDue: boolean,
): WorkspaceSweepResult {
  const { state, now } = ctx;
  const evidence = gather(deps);
  if (typeof evidence === 'string') {
    deps.out(`REFUSED: ${evidence}; the quick pass removed nothing`);
    return 'refused';
  }
  const before = readQuick(state);
  const tally = before?.tally ?? { archived: 0, stopped: 0 };
  const groups = groupWorkspaces(deps, evidence);
  const quickGroups = groups.filter((group) =>
    quickEligible(deps, evidence, group),
  );
  const saveQuick = (
    listing: {
      workspaces: Record<string, string>;
      stops: Record<string, string>;
    },
    judged: Judged,
    nextTally: QuickListing['tally'],
    archivedIds: Set<string>,
  ) => {
    const waiting = waitingNow(
      deps,
      evidence,
      ctx,
      groups,
      new Set(quickGroups),
      judged,
      'listed for the next quick pass',
      'daily pass',
    );
    // Only the daily pass can reassess groups outside the quick lane.
    const quickKeys = new Set(groups.map(groupKey));
    const dailyOutside = groupWorkspaces(deps, evidence, true).filter(
      (group) => !quickKeys.has(groupKey(group)),
    );
    const dailyWaiting = strings(state.waiting?.workspaces);
    for (const group of dailyOutside)
      for (const member of group.members) {
        const reason = dailyWaiting[member.workspaceId];
        if (reason) waiting.workspaces[member.workspaceId] = reason;
      }
    for (const id of archivedIds) delete waiting.workspaces[id];
    ctx.save({
      ...state,
      quick: { at: now.toISOString(), ...listing, tally: nextTally },
      waiting,
    });
  };
  const none: Judged = {
    candidates: [],
    stops: [],
    locks: [],
    kept: new Map(),
    waiting: new Map(),
  };
  if (!quickGroups.length) {
    saveQuick({ workspaces: {}, stops: {} }, none, tally, new Set());
    return 'dry';
  }
  const openProblem = readOpen(deps, evidence);
  if (openProblem) {
    deps.out(`REFUSED: ${openProblem}; the quick pass removed nothing`);
    return 'refused';
  }

  // Log a kept quick group only when its reason changed, not every hour.
  const said = strings(state.waiting?.workspaces);
  const judged = judgeGroups(deps, evidence, quickGroups, QUICK, (ws, why) => {
    if (said[ws.workspaceId] !== why)
      deps.out(
        `kept workspace ${ws.workspaceId} (${wsLabel(ws)}) in the quick lane: ${why}`,
      );
  });

  if (deps.kept)
    for (const group of quickGroups) {
      const reason = judged.kept.get(group.members[0]!.workspaceId);
      if (!group.local)
        deps.kept.set(group.cwd, reason ?? 'awaiting the quick pass');
    }
  if (dailyDue) deps.quickKept?.(judged.kept.values());

  const age = before ? now.getTime() - Date.parse(before.at) : Number.NaN;
  const fresh =
    Number.isFinite(age) &&
    age >= QUICK_EVERY_MS &&
    age <= QUICK_LISTING_GOOD_MS;
  const listedWs = fresh ? before!.workspaces : {};
  const listedStops = fresh ? before!.stops : {};
  const armed = deps.mode === 'on' && state.armed === true;
  const due = armed
    ? judged.candidates.filter((one) =>
        one.group.members.every(
          (ws) => listedWs[ws.workspaceId] === one.fingerprint,
        ),
      )
    : [];
  const dueStops = armed
    ? judged.stops.filter(({ strays }) =>
        strays.some((one) => listedStops[String(one.pid)] === one.fingerprint),
      )
    : [];
  const next = judged.candidates.filter((one) => !due.includes(one));
  const nextStops = judged.stops
    .map(({ group, strays }) => ({
      group,
      strays: strays.filter(
        (one) => !armed || listedStops[String(one.pid)] !== one.fingerprint,
      ),
    }))
    .filter(({ strays }) => strays.length);
  for (const one of next)
    for (const ws of one.group.members)
      if (before?.workspaces[ws.workspaceId] !== one.fingerprint)
        deps.out(
          `would archive workspace ${ws.workspaceId} (${wsLabel(ws)}) in the quick lane: ${one.reason}`,
        );
  for (const { strays } of nextStops)
    for (const one of strays)
      if (before?.stops[String(one.pid)] !== one.fingerprint)
        deps.out(
          `would stop process ${String(one.pid)} (${JSON.stringify(one.command)}) in ${JSON.stringify(one.worktree)}: left running in a finished worktree`,
        );
  const listing = {
    workspaces: Object.fromEntries(
      next.flatMap((one) =>
        one.group.members.map((ws) => [ws.workspaceId, one.fingerprint]),
      ),
    ),
    stops: stopListing(nextStops),
  };
  if (!due.length && !dueStops.length) {
    saveQuick(listing, judged, tally, new Set());
    return 'dry';
  }

  const again = gatherAll(deps);
  if (typeof again === 'string') {
    deps.out(`REFUSED: ${again}; the quick pass removed nothing`);
    return 'refused';
  }
  const rootAgain = checkRoots(deps);
  if (rootAgain) {
    deps.out(`REFUSED: ${rootAgain}; the quick pass removed nothing`);
    return 'refused';
  }
  const againGroups = groupWorkspaces(deps, again);
  const done = newTally();
  let refused = false;
  for (const one of due) {
    if (
      archiveGroup(deps, again, againGroups, one, QUICK, done) === 'refused'
    ) {
      refused = true;
      break;
    }
  }
  if (!refused)
    for (const stop of dueStops)
      stopStrays(deps, again, againGroups, stop, listedStops, QUICK, done);
  deps.out(
    `quick: archived ${done.archived} workspaces, stopped ${done.stopped} processes`,
  );
  saveQuick(
    listing,
    judged,
    {
      archived: tally.archived + done.archived,
      stopped: tally.stopped + done.stopped,
    },
    done.archivedIds,
  );
  return refused ? 'refused' : 'swept';
}

export function workspaceSweep(deps: WorkspaceSweepDeps): WorkspaceSweepResult {
  if (deps.mode === 'off') return 'off';
  const invalid = keepProblem(deps.keepFolders);
  if (invalid) {
    deps.out('REFUSED: ' + invalid);
    return 'refused';
  }
  // The standalone runtime's own records have a pass of their own, with the
  // same two-pass, fingerprinted, dry-first rules (workspace-sweep-standalone.ts).
  if (
    runtimeFor(deps.run, {
      runtime: deps.runtime,
      root: deps.installationHome ?? sharedRoot(deps.paths),
    }).kind === 'standalone'
  )
    return standaloneWorkspaceSweep(deps);
  const file = join(deps.paths.root, 'workspace-sweep.json');
  let state: State = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(parsed)) {
      deps.out('REFUSED: workspace-sweep.json could not be read');
      return 'refused';
    }
    state = parsed as State;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      deps.out('REFUSED: workspace-sweep.json could not be read');
      return 'refused';
    }
  }
  const now = deps.now();
  const due = (at: unknown, every: number) =>
    !(typeof at === 'string' && at && now.getTime() - Date.parse(at) < every);
  const dailyDue = deps.early || due(state.lastPass, PASS_EVERY_MS);
  const quickDue = due(readQuick(state)?.at, QUICK_EVERY_MS);
  if (!dailyDue && !quickDue) return 'waiting';
  const ctx: Ctx = {
    state,
    now,
    save: (next: State) => {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, {
        mode: 0o600,
      });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
      ctx.state = next;
    },
  };
  if (existsSync(join(deps.paths.root, 'workspace-sweep.off'))) {
    if (dailyDue)
      deps.out('off: workspace-sweep.off is there; nothing was looked at');
    const quick = readQuick(state);
    ctx.save({
      ...state,
      ...(dailyDue ? { lastPass: now.toISOString() } : {}),
      quick: {
        at: now.toISOString(),
        workspaces: {},
        stops: {},
        tally: quick?.tally ?? { archived: 0, stopped: 0 },
      },
    });
    return 'off';
  }
  const rootProblem = checkRoots(deps);
  if (rootProblem) {
    deps.out(`REFUSED: ${rootProblem}; nothing was looked at`);
    return 'refused';
  }
  let result: WorkspaceSweepResult = 'waiting';
  if (!dailyDue) deps.quickOnly?.();
  if (dailyDue) {
    result = dailyPass(deps, ctx);
    if (result === 'refused') return result;
  }
  if (quickDue || dailyDue) {
    const quick = quickPass(deps, ctx, dailyDue);
    if (quick === 'refused') return quick;
    if (!dailyDue) result = quick;
  }
  return result;
}

/**
 * The finished workspaces the last pass left waiting, for `crewmill status`:
 * the Paseo sweep's or the standalone runtime's, whichever passed last.
 */
export function readWorkspaceSweepWaiting(root: string): {
  at: string;
  count: number;
  reasons: [string, number][];
  /** The workspaces kept for a reason only a person can settle, by its label. */
  review: [string, string[]][];
} | null {
  const read = (file: string) => {
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(join(root, file), 'utf8'),
      );
      if (!isRecord(parsed) || !isRecord(parsed.waiting)) return null;
      const { at } = parsed.waiting;
      if (typeof at !== 'string' || !Number.isFinite(Date.parse(at)))
        return null;
      return { at, all: Object.entries(strings(parsed.waiting.workspaces)) };
    } catch {
      return null;
    }
  };
  const newest = [
    read('workspace-sweep.json'),
    read(STANDALONE_SWEEP_STATE),
  ].reduce<ReturnType<typeof read>>(
    (best, one) =>
      one && (!best || Date.parse(one.at) > Date.parse(best.at)) ? one : best,
    null,
  );
  if (!newest) return null;
  const reasons = new Map<string, number>();
  const review = new Map<string, string[]>();
  for (const [id, reason] of newest.all) {
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    const label = REVIEW_REASONS.get(reason);
    if (label) review.set(label, [...(review.get(label) ?? []), id]);
  }
  return {
    at: newest.at,
    count: newest.all.length,
    reasons: [...reasons].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    ),
    review: [...REVIEW_REASONS.values()]
      .filter((label) => review.has(label))
      .map((label) => [label, review.get(label)!.sort()]),
  };
}

/** A doctor pass can only relax the clean-status guard, for the exact
 * untracked contents the owner saw and the factory successfully saved. */
export function workspaceChecks(deps: WorkspaceSweepDeps): Check[] {
  const invalid = keepProblem(deps.keepFolders);
  if (invalid) throw new Error(invalid);
  if (deps.runtime?.kind === 'standalone')
    return worktreeChecks(deps, (head) => {
      const pr = checkHeadPr(deps, { prCache: new Map() }, head, true);
      return pr.kind === 'merged' && !pr.inside;
    });
  const inspect = (deps: WorkspaceSweepDeps) => {
    const unsafe = checkRoots(deps);
    if (unsafe) throw new Error(unsafe);
    const evidence = gatherAll(deps, true);
    if (typeof evidence === 'string') throw new Error(evidence);
    return { evidence, groups: groupWorkspaces(deps, evidence) };
  };
  const lane: Lane = { ...QUICK, doctor: 'backup' };
  const { evidence, groups } = inspect(deps);
  const checks: Check[] = [];
  for (const group of groups) {
    if (group.local) continue;
    const normal = judgeGroup(deps, evidence, group, {
      ...QUICK,
      doctor: 'inspect',
    });
    if (!('keep' in normal) || !normal.finished) continue;
    const id = group.members[0]!.workspaceId;
    const check: Check = {
      name: `workspace ${id}`,
      ok: false,
      lines: [normal.keep],
    };
    checks.push(check);
    if (!normal.dirty) continue;
    const plan = judgeGroup(deps, evidence, group, lane);
    if ('keep' in plan || !plan.worktree) continue;
    const { head, entry } = plan.worktree;
    const eligible = (listing: Evidence, deps: WorkspaceSweepDeps) => {
      const pr = checkHeadPr(deps, listing, head, true);
      if (pr.kind !== 'merged' || pr.inside) return;
      const status = deps.run('git', [
        ...cleanupStatus(entry.path),
        '--ignored',
      ]);
      const lines = status.stdout.split('\n').filter(Boolean);
      if (
        status.code !== 0 ||
        status.signal ||
        !lines.length ||
        !lines.every((line) => line.startsWith('?? '))
      )
        return;
      const files = untrackedFiles(deps, entry.path);
      if (typeof files === 'string' || files.length !== lines.length) return;
      try {
        return files.map((file) => ({
          file,
          digest: contentHash(join(entry.path, file)),
        }));
      } catch {
        // A nested repository, special file or name that vanished is local to this check.
        return;
      }
    };
    const snapshot = eligible(evidence, deps);
    if (!snapshot) continue;
    check.repair = {
      access: 'owner-only',
      preview: `Back up ${snapshot.length} untracked files under ${KEPT_CHANGES}/ and archive ${group.members.map((ws) => ws.workspaceId).join(', ')} at ${head}`,
      async apply() {
        withLock(join(deps.paths.root, 'workspace-sweep.lock'), () => {
          const liveDeps = deps.approved?.() ?? deps;
          const verify = () => {
            const fresh = inspect(liveDeps);
            const live = fresh.groups.find(
              (one) => groupKey(one) === groupKey(group),
            );
            const verdict =
              live && judgeGroup(liveDeps, fresh.evidence, live, lane);
            if (
              !verdict ||
              'keep' in verdict ||
              verdict.fingerprint !== plan.fingerprint ||
              verdict.worktree?.entry.path !== entry.path ||
              JSON.stringify(eligible(fresh.evidence, liveDeps)) !==
                JSON.stringify(snapshot)
            )
              throw new Error('workspace changed after preview');
            return fresh;
          };
          verify();
          const root = privateBackupRoot(deps);
          const folder = mkdtempSync(join(root, 'doctor-'));
          let fresh;
          try {
            chmodSync(folder, 0o700);
            for (const { file, digest } of snapshot) {
              const dest = join(folder, 'untracked', file);
              mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
              cpSync(join(entry.path, file), dest, {
                verbatimSymlinks: true,
                force: false,
                errorOnExist: true,
              });
              if (contentHash(dest) !== digest)
                throw new Error('backup verification failed');
            }
            writeFileSync(
              join(folder, 'kept.json'),
              JSON.stringify({
                head,
                workspace: id,
                worktree: entry.path,
                files: snapshot,
              }),
              { flag: 'wx', mode: 0o600 },
            );
            fresh = verify();
          } catch (error) {
            rmSync(folder, { recursive: true, force: true });
            throw error;
          }
          // Keep the verified backup even for a partially completed archive.
          const tally = newTally();
          archiveGroup(
            liveDeps,
            fresh.evidence,
            fresh.groups,
            plan,
            lane,
            tally,
          );
          if (tally.archived !== group.members.length)
            throw new Error(`archive incomplete, backup in ${folder}`);
        });
      },
    };
  }
  return checks;
}
