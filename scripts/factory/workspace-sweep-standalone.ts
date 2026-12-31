import { relayBusy } from './relay/in-flight.ts';
import { CommitProof } from './sweep-checkout.ts';
import { sweepReviews } from './sweep-reviews.ts';
import { FACTORY, PRODUCT_REPO } from './project.ts';
// crewmill workspace-sweep on the standalone runtime (issue 199).
//
// The standalone runtime removes a builder's worktree with `git worktree
// remove` when its last session is archived and the worktree is clean. What it
// keeps stays on disk with no job to clean it up later:
//   - a worktree with uncommitted changes (the session says why in `workspaceKept`);
//   - a hard-stopped task's worktree, archived with `keepWorkspace` for the
//     session that takes the task over, when no session ever does;
//   - a workspace record whose folder is gone.
// This pass reads the runtime's own records (`workspaces/`, `sessions/` in the
// installation home) with the safety shape of the Paseo sweep
// (workspace-sweep.ts):
//   - the first pass is dry and logs what it would archive or remove;
//   - with FACTORY_WORKSPACE_SWEEP=on, a pass acts only on what the previous
//     pass (within 48 h) listed with the exact same fingerprint;
//   - if a listed item was used again before arming, the sweep stays dry
//     (held) until a person removes workspace-sweep-standalone.json;
//   - `workspace-sweep.off` in the factory home stops the pass;
//   - unreadable evidence stops the whole pass without changing anything;
//   - a workspace that any live session works in, directly or from a local
//     workspace of its own inside the worktree (a task taken over), is never
//     touched;
//   - a worktree goes only when it is clean, through the runtime's own
//     archive (`git worktree remove`, never `--force`), so its branch keeps
//     its commits; a dirty one is told to the lead once, and goes only once
//     its changes are committed or the owner releases it
//     (`crewmill workspace-sweep release <workspace>`), and then its changes
//     are saved under `kept-changes/` in the installation home first;
//   - one summary line to the lead only when something was removed or archived.
import { keepReason, keepProblem } from './worktree-policy.ts';
import {
  projectCheckout,
  projectHome,
  readRegistry,
  registryPath,
} from './projects.ts';
import { holds } from './workspace-holds.ts';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  realpathSync,
  renameSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { withLock } from './lock.ts';
import type { Check } from './setup/step.ts';

import { sharedRoot } from './log.ts';
import { hostOf, LOCAL_HOST } from './runtime/runtime.ts';
import { loadProjectSnapshot } from './project-file.ts';
import { programDirectory } from './product.ts';
import { currentHandovers } from './sweep.ts';
import type { sshHost } from './runtime/standalone/ssh.ts';
import {
  remoteCandidates,
  type RemoteCandidate,
} from './remote-workspace-sweep.ts';
import { settleLeftWorkspace } from './runtime/standalone/archive.ts';
import {
  createSessionStore,
  type SessionRecord,
  type SessionStore,
} from './runtime/standalone/store.ts';
import {
  createWorkspaceStore,
  worktreeRoot,
  type WorkspaceRecord,
  type WorkspaceStore,
} from './runtime/standalone/workspaces.ts';
import type {
  WaitingSummary,
  WorkspaceSweepDeps,
  WorkspaceSweepResult,
} from './workspace-sweep.ts';
import {
  forms,
  LISTING_GOOD_MS,
  overlaps,
  parseWorktrees,
  cleanupGit,
  cleanupStatus,
  publication,
  reportedHead,
  type ExpectedWorktree,
  PASS_EVERY_MS,
  readOpenFiles,
  real,
  sameLocation,
  strictlyUnder,
  under,
  walkWorktree,
  WORKTREE_UNCHANGED_MS,
  type OpenFile,
  type WorktreeEntry,
} from './worktree-evidence.ts';

/** This pass's state, beside the Paseo sweep's `workspace-sweep.json`. */
export const STANDALONE_SWEEP_STATE = 'workspace-sweep-standalone.json';
/** Where a released worktree's uncommitted changes are saved, in the installation home. */
export const KEPT_CHANGES = 'kept-changes';
/**
 * A workspace used this recently waits: a hard-stopped task is resumed in its
 * worktree within 48 hours of its archive (TASK_RESUME_WINDOW_MS in recycle.ts),
 * and a record just made may be about to get its session.
 */
export const RECENT_MS = 48 * 60 * 60_000;

const COMMIT_SHA = /^[0-9a-f]{40}$/;
/**
 * Git in a worktree, read-only where it can be: `--no-optional-locks` keeps
 * a read from refreshing the index, and no configured `core.fsmonitor`
 * command of the repository's choosing runs.
 */
const originEvidence = (head: string) => [
  '--no-replace-objects',
  'for-each-ref',
  '--format=%(objectname)',
  '--contains',
  head,
  '--',
  'refs/remotes/origin',
];

const gitIn = (path: string, ...args: string[]) => [
  ...cleanupGit,
  '-C',
  path,
  ...args,
];

/**
 * The uncommitted changes as a patch `git apply` takes, written by git itself
 * to `file`, so its bytes are never decoded: git's own diff, never a
 * configured external diff or text conversion, which would run a command of
 * the repository's choosing and write something else, and in the default
 * format whatever the user's or the repository's settings say
 * (`diff.noprefix`, `diff.mnemonicPrefix`, `color.diff`).
 */
const patchTo = (path: string, file: string) =>
  gitIn(
    path,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--binary',
    `--output=${file}`,
    'HEAD',
  );

/** Where `dirtyState` reads a patch: a private folder of the installation home, gone after the read. */
const READ_FOLDER = '.workspace-sweep-read-';

/** A read takes seconds: an older read folder is one a stopped pass left behind. */
const READ_LEFT_MS = 60 * 60_000;

/**
 * Remove the read folders a stopped pass left behind. The sweep's lock is the
 * factory home's, and several project homes can share one installation home,
 * so only a folder older than any read is removed, never one in use.
 */
function clearReadFolders(deps: WorkspaceSweepDeps) {
  const home = homeOf(deps);
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(READ_FOLDER)) continue;
    const folder = join(home, name);
    try {
      const stat = deps.lstat(folder);
      if (
        stat.isDirectory() &&
        // Making the patch file in it moves the folder's modification time.
        Date.now() - stat.mtimeMs > READ_LEFT_MS
      )
        rmSync(folder, { recursive: true, force: true });
    } catch {
      // Gone already, or another pass's.
    }
  }
}
const WINDOW = '48 h';

interface Release {
  at: string;
  /** The uncommitted changes the owner released (`dirtyState`). */
  fingerprint: string;
}

interface State {
  deferredSummary?: { archived: number; removed: number };
  lastPass?: string;
  /** Group key (its workspace ID) to fingerprint. */
  listed?: Record<string, string>;
  remote?: Record<string, string>;
  listedAt?: string;
  held?: string[];
  armed?: boolean;
  /** Dirty worktrees told to the lead: workspace ID to the changes told. */
  reportedDirty?: Record<string, string>;
  /** Dirty worktrees the owner released: workspace ID to the changes released. */
  released?: Record<string, Release>;
  waiting?: WaitingSummary;
}

interface Ownership {
  holdDirs: string[];
  sessionStore: SessionStore;
  workspaceStore: WorkspaceStore;
  /** The workspace records not yet archived. */
  records: WorkspaceRecord[];
  sessions: SessionRecord[];
  leadId: string;
  rosterIds: Set<string>;
}

interface Evidence extends Ownership {
  /** Each worktree record's repository's worktrees; null when the repository is gone. */
  worktrees: Map<string, WorktreeEntry[] | null>;
  open: OpenFile[];
}

/**
 * Workspace records judged together: a worktree record with every local
 * record inside its folder (a replacement's, or a resumed task's), which the
 * runtime settles together, or one local record on any other folder.
 */
interface Group {
  key: string;
  anchor: WorkspaceRecord;
  members: WorkspaceRecord[];
}

interface Dirty {
  count: number;
  fingerprint: string;
  /** The hash of the patch's bytes. */
  patch: string;
  /** Each untracked file's relative path to the hash of its bytes (a link's target). */
  untracked: Record<string, string>;
}

interface Kept {
  keep: string;
  /** Every session is archived: the group waits only for its guards. */
  finished: boolean;
  /** Uncommitted changes are all that keep a finished worktree. */
  dirty?: Dirty;
}

interface Candidate {
  group: Group;
  /** `remove` a clean worktree; `release` save a released one's changes, then remove it; `archive` a record whose folder stays or is gone. */
  kind: 'remove' | 'release' | 'archive';
  reason: string;
  fingerprint: string;
  worktree?: {
    path: string;
    repository: string;
    /** The `HEAD` the guards read. */
    head: string;
    dirty?: Dirty;
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const inside = (path: string, folder: string) =>
  path === folder || path.startsWith(`${folder}/`);

const label = (record: WorkspaceRecord) =>
  JSON.stringify(record.title ?? record.cwd);

const hash = (...parts: (string | Buffer)[]) => {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part).update('\0');
  return digest.digest('hex');
};

/** The hash of a file's own bytes, or of a link's target; it throws on anything else. */
export function contentHash(path: string): string {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink())
    return hash('link', readlinkSync(path, { encoding: 'buffer' }));
  if (stat.isFile()) return hash('file', readFileSync(path));
  throw new Error(`${path} is not a file`);
}

/** The installation home: the runtime's records and worktrees live there. */
const homeOf = (deps: WorkspaceSweepDeps) =>
  deps.installationHome ?? sharedRoot(deps.paths);

// The owner may trust this path across workspaces. A sibling process
// must not be able to redirect a verified backup into a shared or linked root.
export function privateBackupRoot(deps: WorkspaceSweepDeps): string {
  const root = join(homeOf(deps), KEPT_CHANGES);
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = deps.lstat(root);
  if (
    !stat.isDirectory() ||
    stat.uid !== deps.uid ||
    (stat.mode & 0o022) !== 0 ||
    realpathSync(root) !== join(realpathSync(dirname(root)), KEPT_CHANGES)
  )
    throw new Error('unsafe backup directory');
  chmodSync(root, 0o700);
  return root;
}

const statePath = (deps: WorkspaceSweepDeps) =>
  join(deps.paths.root, STANDALONE_SWEEP_STATE);

function protectedFolders(deps: WorkspaceSweepDeps): string[] {
  return [
    ...new Set(
      [deps.repo, deps.productCheckout, ...(deps.protectedRepos ?? [])].flatMap(
        (folder) => [folder, real(folder)],
      ),
    ),
  ];
}

/** The runtime's worktree folder must be this user's own real folder; a refusal or null. */
function checkRoot(deps: WorkspaceSweepDeps): string | null {
  const bad = keepProblem(deps.keepFolders);
  if (bad) return bad;
  const root = worktreeRoot(homeOf(deps));
  if (!isAbsolute(root) || normalize(root) !== root)
    return `the worktree folder is not a normal absolute path (${root})`;
  let stat: Stats;
  try {
    stat = deps.lstat(root);
  } catch (error) {
    // No worktree on disk: records whose folders are gone are still judged.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return `the worktree folder could not be read (${root})`;
  }
  if (stat.isSymbolicLink()) return `the worktree folder is a link (${root})`;
  if (!stat.isDirectory())
    return `the worktree folder is not a folder (${root})`;
  if (stat.uid !== deps.uid)
    return `the worktree folder is not this user's (${root})`;
  if ((stat.mode & 0o022) !== 0)
    return `the worktree folder can be written by others (${root})`;
  const resolved = real(root);
  const homes = [...new Set([deps.home, real(deps.home)])];
  if (homes.some((home) => under(home, resolved)))
    return `the worktree folder holds the home folder (${root})`;
  for (const folder of protectedFolders(deps))
    if (overlaps(resolved, folder))
      return `the worktree folder overlaps a protected folder (${folder})`;
  return null;
}

/** Refresh users and holds without opening any runner paths on this machine. */
function readOwnership(
  deps: WorkspaceSweepDeps,
  runner?: ReturnType<typeof sshHost>,
): Ownership | string {
  const home = homeOf(deps);
  // Recycle writes per project, but the installation sweeps all worktrees.
  const homes = new Set([home, deps.paths.root]);
  try {
    const registry = readRegistry(home);
    if (registry) {
      for (const entry of registry.projects)
        homes.add(projectHome(home, entry));
    } else if (existsSync(registryPath(home))) {
      return 'the project registry could not be read';
    }
  } catch {
    return 'the project registry could not be read';
  }
  const sessionStore = createSessionStore({ home, now: deps.now });
  const workspaceStore = createWorkspaceStore({
    home,
    remote: (name) => (name === runner?.name ? runner : undefined),
    run: deps.run,
    now: deps.now,
  });
  let records: WorkspaceRecord[];
  try {
    // A runner may have a second alias. Include other runners' records
    // and sessions when checking for a conflicting owner.
    records = workspaceStore
      .list()
      .filter((one) => (hostOf(one) !== LOCAL_HOST) === Boolean(runner));
  } catch {
    return 'a workspace record could not be read';
  }
  const sessions: SessionRecord[] = [];
  try {
    for (const id of sessionStore.ids()) {
      const session = sessionStore.read(id);
      sessions.push(session);
    }
  } catch {
    return 'a session record could not be read';
  }
  const roster = deps.roster();
  if (!roster || !roster.lead) return 'the roster could not be read';
  const leadId = roster.lead;
  if (!sessions.some((one) => one.id === leadId))
    return 'the lead session was not found among the standalone sessions';
  const rosterIds = new Set<string>(
    Object.values(roster).filter((id): id is string => Boolean(id)),
  );
  return {
    holdDirs: Array.from(homes, (root) => join(root, holds)),
    sessionStore,
    workspaceStore,
    records,
    sessions: sessions.filter(
      (one) => (hostOf(one) !== LOCAL_HOST) === Boolean(runner),
    ),
    leadId,
    rosterIds,
  };
}

/** Every local record, session, worktree and open file, or a reason to refuse. */
function gather(deps: WorkspaceSweepDeps): Evidence | string {
  const ownership = readOwnership(deps);
  if (typeof ownership === 'string') return ownership;
  const { records } = ownership;
  const worktrees = new Map<string, WorktreeEntry[] | null>();
  for (const record of records) {
    if (record.isolation !== 'worktree') continue;
    const repository = record.repository;
    if (!repository || !isAbsolute(repository))
      return `workspace record ${record.id} names no repository`;
    if (worktrees.has(repository)) continue;
    if (!existsSync(repository)) {
      worktrees.set(repository, null);
      continue;
    }
    const listed = deps.run('git', [
      '-C',
      repository,
      'worktree',
      'list',
      '--porcelain',
    ]);
    const entries = parseWorktrees(listed.stdout);
    if (listed.code !== 0 || listed.signal || !entries.length)
      return `the git worktrees of ${repository} could not be read`;
    worktrees.set(repository, entries);
  }
  const read = readOpenFiles(deps.run, deps.cwd);
  if (typeof read === 'string') return read;
  return {
    ...ownership,
    worktrees,
    open: read.open,
  };
}

/** Each worktree record with the local records inside it, then every other local record alone. */
function groupRecords(evidence: Ownership): Group[] {
  const groups: Group[] = evidence.records
    .filter((record) => record.isolation === 'worktree')
    .map((record) => ({ key: record.id, anchor: record, members: [record] }));
  for (const record of evidence.records) {
    if (record.isolation !== 'local') continue;
    // Only a worktree takes in the records inside it; a local record on a
    // parent folder stays alone, as the runtime settles it alone.
    const home = groups.find(
      (group) =>
        group.anchor.isolation === 'worktree' &&
        inside(record.cwd, group.anchor.cwd),
    );
    if (home) home.members.push(record);
    else groups.push({ key: record.id, anchor: record, members: [record] });
  }
  return groups;
}

/**
 * The uncommitted changes of a worktree: none, what they are, or why they
 * could not be read. They are read as bytes (git's patch in a private folder
 * of the installation home, each untracked file's content), so any edit to
 * them, in any encoding, changes the fingerprint.
 */
function dirtyState(
  deps: WorkspaceSweepDeps,
  path: string,
  head: string,
): Dirty | null | string {
  const status = deps.run('git', [
    ...cleanupStatus(path),
    ...(deps.leftoversOnly ? ['--ignored'] : []),
  ]);
  if (status.code !== 0 || status.signal) return 'git status could not be read';
  const lines = status.stdout.split('\n').filter((line) => line.trim());
  if (!lines.length) return null;
  if (deps.leftoversOnly && !lines.every((line) => line.startsWith('?? ')))
    return 'has tracked or ignored changes';
  let folder: string | undefined;
  try {
    // An untracked-only status proves the tracked patch is empty. Preview
    // hashes that empty patch without asking git to create a temporary file.
    let patch = hash('');
    if (!deps.leftoversOnly) {
      folder = mkdtempSync(join(homeOf(deps), READ_FOLDER));
      chmodSync(folder, 0o700);
      const file = join(folder, 'changes.patch');
      const diff = deps.run('git', patchTo(path, file));
      if (diff.code !== 0 || diff.signal || !existsSync(file))
        return 'git diff could not be read';
      patch = hash(readFileSync(file));
    }
    const names = untrackedFiles(deps, path);
    if (typeof names === 'string') return names;
    if (deps.leftoversOnly && names.length !== lines.length)
      return 'untracked listing changed';
    const untracked: Record<string, string> = {};
    for (const rel of names)
      untracked[rel] = contentHash(join(path, ...rel.split('/')));
    return {
      count: lines.length,
      patch,
      untracked,
      fingerprint: hash(
        head,
        status.stdout,
        patch,
        ...Object.entries(untracked)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([rel, sum]) => `${rel}:${sum}`),
      ),
    };
  } catch {
    return 'the uncommitted changes could not be read';
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
}

/** The worktree's untracked files (not ignored ones), as relative paths inside it. */
export function untrackedFiles(
  deps: WorkspaceSweepDeps,
  path: string,
): string[] | string {
  const listed = deps.run(
    'git',
    gitIn(path, 'ls-files', '--others', '--exclude-standard', '-z'),
  );
  if (listed.code !== 0 || listed.signal)
    return 'the untracked files could not be read';
  const files = listed.stdout.split('\0').filter(Boolean);
  if (
    files.some(
      (rel) =>
        isAbsolute(rel) ||
        // A name that is not UTF-8 cannot be copied by its decoded name.
        rel.includes('\uFFFD') ||
        rel.split('/').some((part) => part === '..' || part === ''),
    )
  )
    return 'an untracked file name could not be read';
  return files;
}

/** The live sessions that keep a group: in one of its records, or in its worktree's folder. */
function liveUser(evidence: Ownership, group: Group): { keep: string } | null {
  const ids = new Set(group.members.map((record) => record.id));
  for (const one of evidence.sessions) {
    const inRecord = one.workspaceId !== undefined && ids.has(one.workspaceId);
    const inFolder =
      group.anchor.isolation === 'worktree' &&
      inside(one.cwd, group.anchor.cwd);
    if (!inRecord && !inFolder) continue;
    if (one.released) return { keep: 'kept for released session ' + one.id };
    // A stopping member is checked below. Also guard a CLI working in
    // this folder through a record outside the group.
    if (
      one.status === 'archived' &&
      (inRecord || evidence.sessionStore.activeTurn(one) === undefined)
    )
      continue;
    // A session in a local workspace of its own inside the worktree took
    // the task over: the worktree is left to it (archive.ts).
    const tookOver =
      group.anchor.isolation === 'worktree' &&
      inRecord &&
      one.workspaceId !== group.anchor.id;
    return {
      keep: tookOver
        ? `left to session ${one.id}, which took its task over`
        : `used by live session ${one.id}`,
    };
  }
  return null;
}

/** Whether a group's sessions let it go: every one archived, no turn stopping, no seat, none recent. */
function judgeSessions(
  deps: WorkspaceSweepDeps,
  evidence: Ownership,
  group: Group,
): { keep: string; finished: boolean } | { own: SessionRecord[] } {
  const live = liveUser(evidence, group);
  if (live) return { ...live, finished: false };
  const ids = new Set(group.members.map((record) => record.id));
  const own = evidence.sessions.filter(
    (one) =>
      (one.workspaceId !== undefined && ids.has(one.workspaceId)) ||
      (group.anchor.isolation === 'worktree' &&
        inside(one.cwd, group.anchor.cwd)),
  );
  const stopping = own.find(
    (one) => evidence.sessionStore.activeTurn(one) !== undefined,
  );
  if (stopping)
    return {
      keep: `a turn of session ${stopping.id} is still stopping`,
      finished: false,
    };
  // The advertised token is now dead, but an already admitted push can
  // outlive its turn. Delay publication checks until the relay settles.
  if (
    own.some(
      (one) => hostOf(one) !== LOCAL_HOST && relayBusy(homeOf(deps), one.id),
    )
  )
    return { keep: 'relay request still draining', finished: false };
  if (own.some((one) => one.labels.purpose === 'owner-brainstorm'))
    return { keep: 'label purpose=owner-brainstorm', finished: false };
  if (own.some((one) => one.id === evidence.leadId))
    return { keep: "the lead's workspace", finished: false };
  if (own.some((one) => evidence.rosterIds.has(one.id)))
    return { keep: 'holds a roster session', finished: false };
  const times = [
    ...group.members.map((record) => record.createdAt),
    ...own.flatMap((one) => [one.lastActivityAt, one.archivedAt ?? '']),
  ]
    .filter(Boolean)
    .map((at) => Date.parse(at));
  if (times.some((at) => !Number.isFinite(at)))
    return { keep: 'a record time could not be read', finished: true };
  const newest = Math.max(...times);
  if (deps.now().getTime() - newest < RECENT_MS)
    return {
      keep: own.some((one) => one.keepWorkspace)
        ? `archived with its workspace kept within ${WINDOW}: its task may still resume in it`
        : `used within ${WINDOW}`,
      finished: true,
    };
  return { own };
}

/** The group's worktree as git lists it, with the guards a removal needs; a reason to keep it. */
function worktreeGuards(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  anchor: WorkspaceRecord,
  stat: Stats,
): { keep: string } | { realPath: string; entry: WorktreeEntry } {
  const protectedBy = keepReason(anchor.cwd, deps.keepFolders);
  if (protectedBy) return { keep: protectedBy };
  if (stat.isSymbolicLink() || !stat.isDirectory())
    return { keep: 'its folder is not a real folder' };
  if (stat.uid !== deps.uid) return { keep: "its folder is not this user's" };
  let realPath: string;
  try {
    realPath = realpathSync(anchor.cwd);
  } catch {
    return { keep: 'its folder could not be read' };
  }
  if (!strictlyUnder(realPath, real(worktreeRoot(homeOf(deps)))))
    return { keep: "its folder is outside the runtime's worktree folder" };
  if (protectedFolders(deps).some((folder) => overlaps(realPath, folder)))
    return { keep: 'its folder overlaps a protected folder' };
  const entries = evidence.worktrees.get(anchor.repository!);
  if (entries === null) return { keep: 'its repository is gone' };
  const entry = entries?.find(
    (one) => !one.main && !one.bare && sameLocation(one.path, anchor.cwd),
  );
  if (!entry) return { keep: 'its folder is not registered in git' };
  if (entry.locked) return { keep: 'worktree is locked' };
  if (entry.prunable) return { keep: 'worktree is prunable' };
  const wtForms = [...new Set([...forms(entry.path), ...forms(realPath)])];
  if (evidence.open.some((file) => wtForms.some((wt) => under(file.path, wt))))
    return { keep: 'a process has it open' };
  if (!entry.head || !COMMIT_SHA.test(entry.head))
    return { keep: 'HEAD could not be read' };
  return { realPath, entry };
}

function judgeOwners(
  deps: WorkspaceSweepDeps,
  evidence: Ownership,
  group: Group,
) {
  // A rejected push can leave a clean local commit. Retain every
  // workspace on that worktree until the lead resolves the hold.
  if (
    group.members.some((one) =>
      evidence.holdDirs.some((dir) => {
        try {
          deps.lstat(join(dir, one.id));
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== 'ENOENT';
        }
      }),
    )
  )
    return { keep: 'held by recycle', finished: false };
  const sessions = judgeSessions(deps, evidence, group);
  if ('keep' in sessions) return sessions;
  // Both this host and a runner recheck the owner's keep before settling a record.
  const guarded = keepReason(group.anchor.cwd, deps.keepFolders);
  if (guarded) return { keep: guarded, finished: true };
  const print = (worktree: unknown) =>
    JSON.stringify({
      key: group.key,
      members: group.members.map((record) => [record.id, record.cwd]).sort(),
      worktree,
      sessions: sessions.own
        .map((one) => [
          one.id,
          one.status,
          one.archivedAt ?? null,
          one.lastActivityAt,
          one.keepWorkspace ? 'kept' : null,
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    });

  return { print, own: sessions.own };
}

function judgeGroup(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  group: Group,
  released: Record<string, Release>,
): Kept | Candidate {
  const owners = judgeOwners(deps, evidence, group);
  if ('keep' in owners) return owners;
  const { print } = owners;
  const { anchor } = group;
  let stat: Stats;
  try {
    stat = deps.lstat(anchor.cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      return { keep: 'its folder could not be read', finished: true };
    if (anchor.isolation === 'worktree') {
      // The runtime lets git forget a worktree whose folder is gone.
      const entries = evidence.worktrees.get(anchor.repository!);
      if (entries === null)
        return { keep: 'its repository is gone', finished: true };
      const entry = entries?.find((one) => sameLocation(one.path, anchor.cwd));
      if (entry && !entry.prunable)
        return { keep: 'git still lists its worktree', finished: true };
    }
    return {
      group,
      kind: 'archive',
      reason: 'every session archived 48 h+; its folder is gone',
      fingerprint: print('gone'),
    };
  }
  if (anchor.isolation === 'local')
    return {
      group,
      kind: 'archive',
      reason: 'every session archived 48 h+; the folder stays',
      fingerprint: print(null),
    };

  const guards = worktreeGuards(deps, evidence, anchor, stat);
  if ('keep' in guards) return { keep: guards.keep, finished: true };
  const { entry, realPath } = guards;
  const head = entry.head!;
  const dirty = dirtyState(deps, entry.path, head);
  if (typeof dirty === 'string') return { keep: dirty, finished: true };
  // A hard stop keeps the checkout for a successor. Expiry of the resume
  // window does not mean the builder managed to publish the last commit.
  if (owners.own.some((session) => session.keepWorkspace)) {
    const published = deps.run(
      'git',
      gitIn(entry.path, ...originEvidence(head)),
    );
    if (published.code !== 0 || published.signal || !published.stdout.trim())
      return {
        keep: 'the kept workspace HEAD could not be confirmed on origin',
        finished: true,
      };
  }
  const release = dirty ? released[anchor.id] : undefined;
  const changes = dirty
    ? `${dirty.count} uncommitted ${dirty.count === 1 ? 'change' : 'changes'}`
    : '';
  const gitDirRun = deps.run('git', [
    '-C',
    entry.path,
    'rev-parse',
    '--git-dir',
  ]);
  const rawGitDir = gitDirRun.stdout.trim();
  if (gitDirRun.code !== 0 || !rawGitDir)
    return { keep: 'git dir could not be read', finished: true };
  const gitDir = isAbsolute(rawGitDir)
    ? rawGitDir
    : join(entry.path, rawGitDir);
  const walked = walkWorktree(
    deps.lstat,
    realPath,
    gitDir,
    deps.now().getTime() - WORKTREE_UNCHANGED_MS,
    WINDOW,
  );
  if (dirty && release?.fingerprint !== dirty.fingerprint)
    return {
      keep: `has ${changes}${release ? ', changed since the owner released it' : ''}`,
      finished: true,
      // Told to the lead only when nothing else keeps it.
      ...('keep' in walked ? {} : { dirty }),
    };
  if ('keep' in walked) return { keep: walked.keep, finished: true };
  const branch = entry.branch?.replace(/^refs\/heads\//, '');
  return {
    group,
    kind: dirty ? 'release' : 'remove',
    reason: dirty
      ? `released by the owner with ${changes}, saved under ${KEPT_CHANGES}/ first; unchanged ${WINDOW}+`
      : `clean, unchanged ${WINDOW}+${branch ? `; branch ${branch} keeps its commits` : ''}`,
    fingerprint: print({
      head,
      branch: entry.branch ?? null,
      newest: walked.newest,
      dirty: dirty?.fingerprint ?? null,
    }),
    worktree: {
      path: entry.path,
      repository: anchor.repository!,
      head,
      ...(dirty ? { dirty } : {}),
    },
  };
}

interface Judged {
  candidates: Candidate[];
  kept: Map<string, string>;
  waiting: Map<string, string>;
  dirty: { group: Group; dirty: Dirty }[];
}

function judgeAll(
  deps: WorkspaceSweepDeps,
  evidence: Evidence,
  groups: Group[],
  released: Record<string, Release>,
): Judged {
  const judged: Judged = {
    candidates: [],
    kept: new Map(),
    waiting: new Map(),
    dirty: [],
  };
  for (const group of groups) {
    const verdict = judgeGroup(deps, evidence, group, released);
    if (!('keep' in verdict)) {
      judged.candidates.push(verdict);
      continue;
    }
    judged.kept.set(group.key, verdict.keep);
    if (verdict.finished) judged.waiting.set(group.key, verdict.keep);
    if (verdict.dirty) judged.dirty.push({ group, dirty: verdict.dirty });
    for (const record of group.members)
      deps.out(
        `kept workspace ${record.id} (${label(record)})${record === group.anchor ? '' : ` in the worktree of ${group.anchor.id}`}: ${verdict.keep}`,
        verdict.keep,
      );
  }
  return judged;
}

/** Tell the lead once about each finished worktree that only its uncommitted changes keep. */
function reportDirty(
  deps: WorkspaceSweepDeps,
  state: State,
  groups: Group[],
  judged: Judged,
): Record<string, string> {
  // What was told stays told while its workspace is there, whatever else
  // keeps it on a pass (an index refresh, a shell open in it), so the same
  // changes are told once.
  const told: Record<string, string> = {};
  const before = strings(state.reportedDirty);
  for (const group of groups)
    if (before[group.key] !== undefined) told[group.key] = before[group.key]!;
  const fresh = judged.dirty.filter(
    ({ group, dirty }) => told[group.key] !== dirty.fingerprint,
  );
  if (!fresh.length) return told;
  const text = fresh
    .map(
      ({ group, dirty }) =>
        `${JSON.stringify(group.anchor.cwd)} (${group.anchor.id}${group.anchor.branch ? `, branch ${group.anchor.branch}` : ''}) has ${dirty.count} uncommitted ${dirty.count === 1 ? 'change' : 'changes'}`,
    )
    .join('; ');
  const sent = deps.tell(
    `workspace-sweep: ${text}, and no live session works in it; commit or discard them, or with the owner's OK run crewmill workspace-sweep release <workspace>, and a later pass saves them under ${KEPT_CHANGES}/ in the installation home and removes the worktree`,
  );
  for (const { group, dirty } of fresh) {
    deps.out(
      `${sent ? 'told the lead' : 'could not tell the lead'}: worktree ${JSON.stringify(group.anchor.cwd)} (${group.anchor.id}) has ${dirty.count} uncommitted changes`,
    );
    if (sent) told[group.key] = dirty.fingerprint;
  }
  return told;
}

/**
 * Copy a released worktree's uncommitted changes into the installation home,
 * then prove the copy: the changes read again are still the ones the owner
 * released, the saved patch and every saved file hold their exact bytes, and
 * the patch reverses cleanly in the worktree. The folder, or why not; on any
 * doubt the worktree stays.
 */
function saveChanges(
  deps: WorkspaceSweepDeps,
  candidate: Candidate,
): { folder: string } | { failed: string } {
  const saved = copyChanges(deps, candidate);
  // A copy that is not proven is not kept: the worktree still holds the
  // changes, and a copy left on every failed try would pile up.
  if ('failed' in saved && saved.folder)
    rmSync(saved.folder, { recursive: true, force: true });
  return saved;
}

function copyChanges(
  deps: WorkspaceSweepDeps,
  candidate: Candidate,
): { folder: string } | { failed: string; folder?: string } {
  const { anchor } = candidate.group;
  const { path, head, dirty } = candidate.worktree!;
  const parent = join(homeOf(deps), KEPT_CHANGES);
  const stamp = deps.now().toISOString().replace(/[:.]/g, '');
  const folder = join(parent, `${anchor.id}-${stamp}`);
  const patch = join(folder, 'changes.patch');
  const copy = (rel: string) => join(folder, 'untracked', ...rel.split('/'));
  // Only a folder this call made is ever removed.
  let made = false;
  try {
    privateBackupRoot(deps);
    mkdirSync(folder, { mode: 0o700 });
    made = true;
    const diff = deps.run('git', patchTo(path, patch));
    if (diff.code !== 0 || diff.signal || !existsSync(patch))
      return { folder, failed: 'git diff could not be written' };
    chmodSync(patch, 0o600);
    const untracked = untrackedFiles(deps, path);
    if (typeof untracked === 'string') return { folder, failed: untracked };
    for (const rel of untracked) {
      mkdirSync(dirname(copy(rel)), { recursive: true, mode: 0o700 });
      cpSync(join(path, ...rel.split('/')), copy(rel), {
        verbatimSymlinks: true,
        errorOnExist: true,
        force: false,
      });
    }
    writeFileSync(
      join(folder, 'kept.json'),
      `${JSON.stringify(
        {
          workspace: anchor.id,
          worktree: path,
          repository: anchor.repository,
          branch: anchor.branch ?? null,
          head,
          savedAt: deps.now().toISOString(),
          patch: 'changes.patch',
          untracked,
        },
        null,
        2,
      )}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    // The copy is what the owner released, byte for byte.
    const again = dirtyState(deps, path, head);
    if (typeof again === 'string') return { folder, failed: again };
    if (!again || again.fingerprint !== dirty?.fingerprint)
      return { folder, failed: 'the changes changed while they were saved' };
    if (hash(readFileSync(patch)) !== again.patch)
      return { folder, failed: 'the saved patch is not the changes' };
    const saved = Object.keys(again.untracked);
    if (
      saved.length !== untracked.length ||
      saved.some((rel) => contentHash(copy(rel)) !== again.untracked[rel])
    )
      return {
        folder,
        failed: 'a saved untracked file is not the one in the worktree',
      };
    if (statSync(patch).size > 0) {
      const check = deps.run(
        'git',
        gitIn(path, 'apply', '--check', '--reverse', '--binary', patch),
      );
      if (check.code !== 0 || check.signal)
        return {
          folder,
          failed: 'the saved patch does not apply to the worktree',
        };
    }
  } catch (error) {
    return {
      ...(made ? { folder } : {}),
      failed: (error as Error).message,
    };
  }
  return { folder };
}

/** Right before a removal: the root and the folder are still what they were judged to be. */
function beforeRemove(
  deps: WorkspaceSweepDeps,
  candidate: Candidate,
): string | null {
  const rootProblem = checkRoot(deps);
  if (rootProblem) return rootProblem;
  const path = candidate.worktree!.path;
  const keep = keepReason(path, deps.keepFolders);
  if (keep) return keep;
  try {
    const stat = deps.lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      return `${JSON.stringify(path)} is no longer a real folder`;
    if (stat.uid !== deps.uid)
      return `${JSON.stringify(path)} is no longer this user's`;
    if (!strictlyUnder(realpathSync(path), real(worktreeRoot(homeOf(deps)))))
      return `${JSON.stringify(path)} is outside the runtime's worktree folder`;
  } catch {
    return `${JSON.stringify(path)} could not be read`;
  }
  return null;
}

interface Tally {
  removed: number;
  archived: number;
  done: Set<string>;
  /** Releases whose save could not be proven: they end, and the lead is told. */
  failed: { group: Group; why: string }[];
}

/** Re-judge a listed group on fresh evidence and settle it: 'refused' stops the pass. */
function settleGroup(
  deps: WorkspaceSweepDeps,
  again: Evidence,
  againGroups: Group[],
  listed: Candidate,
  released: Record<string, Release>,
  tally: Tally,
): 'done' | 'kept' | 'refused' {
  const live = againGroups.find((group) => group.key === listed.group.key);
  if (!live) {
    deps.out(
      `kept workspace after all ${listed.group.key}: its records changed during pass`,
    );
    return 'kept';
  }
  const verdict = judgeGroup(deps, again, live, released);
  if ('keep' in verdict) {
    deps.out(`kept workspace after all ${live.key}: ${verdict.keep}`);
    return 'kept';
  }
  if (
    verdict.fingerprint !== listed.fingerprint ||
    verdict.kind !== listed.kind
  ) {
    deps.out(`kept workspace after all ${live.key}: changed during pass`);
    return 'kept';
  }
  const { anchor } = live;
  if (verdict.worktree) {
    const unsafe = beforeRemove(deps, verdict);
    if (unsafe) {
      deps.out(`REFUSED: ${unsafe}; nothing more was removed`);
      return 'refused';
    }
  }
  if (verdict.kind === 'release') {
    const saved = saveChanges(deps, verdict);
    if ('failed' in saved) {
      deps.out(
        `kept worktree ${JSON.stringify(anchor.cwd)} (${anchor.id}): its changes could not be saved (${saved.failed}); the release ends`,
      );
      tally.failed.push({ group: live, why: saved.failed });
      return 'kept';
    }
    deps.out(
      `saved the uncommitted changes of ${JSON.stringify(anchor.cwd)} (${anchor.id}) in ${JSON.stringify(saved.folder)}`,
    );
    // The changes are saved, and the owner released them: only this removal
    // takes `--force` (once, so a locked worktree still stays).
    // A forced removal would also drop ignored files. Check the complete
    // snapshot after the byte-for-byte backup, immediately before git removal.
    if (deps.leftoversOnly) {
      // Before removal the original is intact. A refusal must not strand an
      // unusable backup or reserve its timestamp for a same-tick retry.
      let valid = false;
      try {
        if (beforeRemove(deps, verdict)) return 'kept';
        const tree = verdict.worktree!;
        const final = dirtyState(deps, tree.path, tree.head);
        valid =
          !!final &&
          typeof final !== 'string' &&
          final.fingerprint === tree.dirty?.fingerprint;
        if (!valid) return 'kept';
      } finally {
        if (!valid) rmSync(saved.folder, { recursive: true, force: true });
      }
    }
    const res = deps.run('git', [
      '-C',
      anchor.repository!,
      ...cleanupGit,
      'worktree',
      'remove',
      '--force',
      '--',
      verdict.worktree!.path,
    ]);
    if (res.code !== 0 || res.signal) {
      deps.out(
        `could not remove worktree ${JSON.stringify(anchor.cwd)} (${anchor.id}): ${res.signal ? `stopped by ${res.signal}` : `exit ${String(res.code)}`}`,
      );
      return 'kept';
    }
  }
  // The runtime's own archive settles the records, as the last session's
  // archive would have: the local records inside first, then the worktree.
  const order = [...live.members.filter((record) => record !== anchor), anchor];
  let outcome: { archived: boolean; reason?: string } = { archived: false };
  for (const record of order) {
    try {
      outcome = settleLeftWorkspace(
        again.sessionStore,
        again.workspaceStore,
        record.id,
      );
    } catch (error) {
      outcome = { archived: false, reason: (error as Error).message };
    }
    if (record !== anchor && !outcome.archived)
      deps.out(
        `could not archive workspace ${record.id} (${label(record)}): ${outcome.reason ?? 'kept'}`,
      );
  }
  if (!outcome.archived) {
    deps.out(
      `could not archive workspace ${anchor.id} (${label(anchor)}): ${outcome.reason ?? 'kept'}`,
    );
    return 'kept';
  }
  tally.done.add(live.key);
  if (verdict.worktree) {
    tally.removed += 1;
    deps.out(
      `removed worktree ${JSON.stringify(anchor.cwd)} (${anchor.id}): ${verdict.reason}`,
    );
  } else {
    tally.archived += 1;
    deps.out(
      `archived workspace ${anchor.id} (${label(anchor)}): ${verdict.reason}`,
    );
  }
  return 'done';
}

function readState(deps: WorkspaceSweepDeps): State | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath(deps), 'utf8'));
    return isRecord(parsed) ? (parsed as State) : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

function saveState(deps: WorkspaceSweepDeps, next: State) {
  const file = statePath(deps);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** The releases still standing: for a record still there and changes not yet saved. */
function liveReleases(state: State, evidence: Evidence) {
  const ids = new Set(evidence.records.map((record) => record.id));
  const released: Record<string, Release> = {};
  if (isRecord(state.released))
    for (const [id, one] of Object.entries(state.released))
      if (
        ids.has(id) &&
        isRecord(one) &&
        typeof one.at === 'string' &&
        typeof one.fingerprint === 'string'
      )
        released[id] = { at: one.at, fingerprint: one.fingerprint };
  return released;
}

const strings = (value: unknown): Record<string, string> =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : {};

function directChild(path: string, root: string) {
  return (
    typeof path === 'string' &&
    resolve(path) === path &&
    dirname(path) === root &&
    !/[\p{Cc}]/u.test(path)
  );
}

/** Retry runtime archives only after two matching readings of the records and runner. */
function retainedWorktrees(
  deps: WorkspaceSweepDeps,
  host: ReturnType<typeof sshHost>,
  paths: string[],
  reported: Set<string>,
): RemoteCandidate[] {
  function snapshot(): Ownership {
    const fresh = readOwnership(deps, host);
    if (typeof fresh === 'string') throw Error(fresh);
    return fresh;
  }
  function inspect(
    current: Ownership,
    group: Group,
    listed: string[],
  ): { keep: string } | { print: string; expected: ExpectedWorktree } {
    const { anchor, members } = group;
    const owners = judgeOwners(deps, current, group);
    if ('keep' in owners) return owners;
    if (
      members.some((one) => hostOf(one) !== host.name) ||
      current.records.some(
        (one) => !members.includes(one) && inside(one.cwd, anchor.cwd),
      )
    )
      return { keep: 'another workspace owns this path' };
    if (owners.own.some((one) => hostOf(one) !== host.name))
      return { keep: 'session and workspace hosts disagree' };
    const repository = anchor.repository;
    const root = join(host.scratch!, '..');
    if (
      !repository ||
      !directChild(repository, join(root, 'checkouts')) ||
      !directChild(anchor.cwd, join(root, 'worktrees'))
    )
      return { keep: 'outside runner workspace roots' };
    if (typeof anchor.branch !== 'string' || !anchor.branch.trim())
      return { keep: 'missing runner branch' };
    const listing = host.git(repository, ['worktree', 'list', '--porcelain']);
    const entries = parseWorktrees(listing.stdout);
    if (listing.code || entries[0]?.path !== repository)
      return { keep: 'runner repository unavailable' };
    const entry = entries.find((one) => one.path === anchor.cwd);
    if (entry?.locked) return { keep: 'runner worktree locked' };
    const identity = [host.name, anchor.cwd, repository, anchor.branch];
    // A lost removal reply leaves the record but no folder. The runner
    // verifies the repository and registration again when archiving.
    if (!listed.includes(anchor.cwd)) {
      if (entry && !entry.prunable)
        return { keep: 'git still lists its worktree' };
      return {
        print: owners.print([...identity, 'missing']),
        expected: 'missing',
      };
    }
    if (
      !entry ||
      entry.main ||
      entry.bare ||
      entry.prunable ||
      !entry.head ||
      !COMMIT_SHA.test(entry.head) ||
      entry.branch !== 'refs/heads/' + anchor.branch
    )
      return { keep: 'runner worktree registration changed or locked' };
    const status = host.git(anchor.cwd, cleanupStatus());
    if (
      host.containers &&
      status.code &&
      status.stderr === 'container recovery quarantined'
    ) {
      deps.tell(
        'workspace-sweep: container recovery quarantined for ' +
          anchor.id +
          '. Retain the stopped checkout and private scratch for lead inspection.',
      );
      return { keep: 'container recovery quarantined' };
    }
    if (status.code) return { keep: 'git status unavailable' };
    if (status.stdout) return { keep: 'uncommitted changes' };
    const expected = { head: entry.head, branch: entry.branch };
    if (host.containers) {
      const { guestReportedHead } = publication(
        homeOf(deps),
        repository,
        expected,
        reportedHead(host.git(anchor.cwd, ['rev-parse', 'HEAD'])),
        deps.run,
      );
      return {
        print: owners.print([...identity, entry.head, { guestReportedHead }]),
        expected: { ...expected, guestReportedHead },
      };
    }
    if (owners.own.some((session) => session.keepWorkspace)) {
      const published = host.git(anchor.cwd, [
        ...cleanupGit,
        ...originEvidence(entry.head),
      ]);
      if (published.code !== 0 || published.signal || !published.stdout.trim())
        return {
          keep: 'the kept workspace HEAD could not be confirmed on origin',
        };
    }
    return { print: owners.print([...identity, entry.head]), expected };
  }
  const initial = snapshot();
  const candidates: RemoteCandidate[] = [];
  for (const group of groupRecords(initial)) {
    const { anchor } = group;
    if (hostOf(anchor) !== host.name || anchor.isolation !== 'worktree')
      continue;
    reported.add(anchor.cwd);
    const key = JSON.stringify([host.name, anchor.cwd, anchor.id]);
    try {
      const reading = inspect(initial, group, paths);
      if ('keep' in reading) {
        deps.out('kept ' + key + ': ' + reading.keep, reading.keep);
        continue;
      }
      candidates.push({
        key,
        kind: 'worktree',
        print: reading.print,
        remove() {
          const folders = host.scratchEntries();
          const current = snapshot();
          const live = groupRecords(current).find(
            (one) => one.key === group.key,
          );
          if (!live || hostOf(live.anchor) !== host.name)
            return 'workspace changed';
          const checked = inspect(current, live, folders.worktrees);
          if ('keep' in checked) return checked.keep;
          if (checked.print !== reading.print) return 'workspace changed';
          const result = settleLeftWorkspace(
            current.sessionStore,
            current.workspaceStore,
            anchor.id,
            checked.expected,
          );
          if (!result.archived) return result.reason ?? 'archive refused';
          for (const member of live.members)
            if (member !== live.anchor)
              settleLeftWorkspace(
                current.sessionStore,
                current.workspaceStore,
                member.id,
              );
        },
      });
      deps.out('listed ' + key + ' for archive');
    } catch (error) {
      if (String(error).includes('container recovery quarantined'))
        deps.tell(
          'workspace-sweep: container recovery quarantined for ' +
            anchor.id +
            '. Retain the stopped checkout and private scratch.',
        );
      deps.out(
        'kept ' + key + ': runner inspection failed',
        'runner inspection failed',
      );
    }
  }
  return candidates;
}

// Every listed project can leave an idle session's work in the same runner
// scratch root, even when a project is now disabled. Read fresh at removal.
function installationHandovers(deps: WorkspaceSweepDeps) {
  if (!deps.program) throw Error('missing handover directory');
  const root = homeOf(deps);
  const registry = readRegistry(root);
  if (!registry && existsSync(registryPath(root)))
    throw Error('unreadable registry');
  const texts = [currentHandovers(deps.program, deps.paths.root)];
  for (const entry of registry?.projects ?? []) {
    const home = projectHome(root, entry);
    if (home === deps.paths.root) continue;
    const checkout = projectCheckout(root, entry);
    const { config } = loadProjectSnapshot(checkout);
    const program = programDirectory({}, checkout, config.product.programDir);
    if (!program) throw Error('missing project program');
    texts.push(currentHandovers(program, home));
  }
  return texts.join('\n');
}

/** The sweep's pass on an installation set to `standalone` (workspaceSweep dispatches here). */
export function standaloneWorkspaceSweep(
  deps: WorkspaceSweepDeps,
): WorkspaceSweepResult {
  const state = readState(deps);
  if (!state) {
    deps.out(`REFUSED: ${STANDALONE_SWEEP_STATE} could not be read`);
    return 'refused';
  }
  clearReadFolders(deps);
  const now = deps.now();
  const last = typeof state.lastPass === 'string' ? state.lastPass : '';
  if (!deps.early && last && now.getTime() - Date.parse(last) < PASS_EVERY_MS)
    return 'waiting';
  if (existsSync(join(deps.paths.root, 'workspace-sweep.off'))) {
    deps.out('off: workspace-sweep.off is there; nothing was looked at');
    saveState(deps, { ...state, lastPass: now.toISOString() });
    return 'off';
  }
  const rootProblem = checkRoot(deps);
  if (rootProblem) {
    deps.out(`REFUSED: ${rootProblem}; nothing was looked at`);
    return 'refused';
  }
  const evidence = gather(deps);
  if (typeof evidence === 'string') {
    deps.out(`REFUSED: ${evidence}; nothing was removed`);
    return 'refused';
  }
  const released = liveReleases(state, evidence);
  const groups = groupRecords(evidence);
  const judged = judgeAll(deps, evidence, groups, released);
  const reportedDirty = reportDirty(deps, state, groups, judged);
  // Kept at once, so a pass refused further on does not tell them again.
  saveState(deps, { ...state, reportedDirty, released });

  const prints = new Map(
    judged.candidates.map((one) => [one.group.key, one.fingerprint]),
  );
  const present = new Set(
    groups
      .filter((group) => !keepReason(group.anchor.cwd, deps.keepFolders))
      .map((group) => group.key),
  );
  if (deps.kept)
    for (const group of groups) {
      const reason = judged.kept.get(group.key);
      if (reason && group.anchor.cwd) deps.kept.set(group.anchor.cwd, reason);
    }
  const age = state.listedAt
    ? now.getTime() - Date.parse(state.listedAt)
    : Number.NaN;
  const fresh = Number.isFinite(age) && age >= 0 && age <= LISTING_GOOD_MS;
  const listed = fresh ? strings(state.listed) : {};
  const used = Object.entries(listed)
    .filter(([key, was]) => present.has(key) && prints.get(key) !== was)
    .map(([key]) => `workspace:${key}`);
  const held =
    Array.isArray(state.held) && state.held.length ? state.held : used;
  const observing =
    !state.armed && fresh && state.listed !== undefined && age < PASS_EVERY_MS;
  const armed =
    deps.mode === 'on' &&
    (state.armed === true ||
      (fresh && !observing && state.listed !== undefined && !held.length));

  const remote = remoteCandidates(
    homeOf(deps),
    evidence.sessionStore,
    evidence.workspaceStore,
    now,
    (line, reason) => {
      deps.out(line, reason);
      if (reason === 'container recovery quarantined')
        deps.tell(
          'workspace-sweep: ' +
            line +
            '. Retain the stopped checkout and private scratch for lead inspection.',
        );
    },
    deps.remoteCall,
    () => installationHandovers(deps),
    (host, paths, reported) => retainedWorktrees(deps, host, paths, reported),
    (folder, clones, notes, runner) => {
      const root = homeOf(deps);
      const registry = readRegistry(root);
      if (!registry && existsSync(registryPath(root)))
        throw Error('registry unavailable');
      const entries = registry?.projects ?? [];
      const homes = new Set([
        root,
        deps.paths.root,
        ...entries.map((entry) => projectHome(root, entry)),
      ]);
      const projects = new Set(
        [FACTORY.repo, PRODUCT_REPO, ...entries.map((entry) => entry.repo)].map(
          (repo) => repo.toLowerCase(),
        ),
      );
      const history = sweepReviews(homes, projects, deps.out);
      const state = history(folder);
      if (state !== 'verified' && (notes || state !== 'ordinary')) return false;
      for (const { repository } of clones ?? []) {
        if (!projects.has(repository)) return false;
      }
      return runner &&
        history(folder, undefined, { host: runner }) === 'verified'
        ? 'finished'
        : true;
    },
    new CommitProof(
      deps.run,
      join(homeOf(deps), 'runner-sweep-commits.json'),
      now.getTime(),
    ),
  );
  const prior = fresh ? strings(state.remote) : {};
  const would = (one: Candidate) => {
    if (one.worktree)
      deps.kept?.set(one.group.anchor.cwd, 'awaiting another listing');
    deps.out(
      one.worktree
        ? `would remove worktree ${JSON.stringify(one.group.anchor.cwd)} (${one.group.anchor.id}): ${one.reason}`
        : `would archive workspace ${one.group.anchor.id} (${label(one.group.anchor)}): ${one.reason}`,
    );
  };
  const listing = (candidates: Candidate[]) => ({
    listed: Object.fromEntries(
      candidates.map((one) => [one.group.key, one.fingerprint]),
    ),
    listedAt: now.toISOString(),
  });
  const waiting = (done: Set<string>): WaitingSummary => {
    const left: Record<string, string> = {};
    for (const group of groups) {
      if (done.has(group.key)) continue;
      const reason = judged.waiting.get(group.key);
      if (reason) for (const record of group.members) left[record.id] = reason;
    }
    for (const one of judged.candidates)
      if (!done.has(one.group.key))
        for (const record of one.group.members)
          left[record.id] = 'listed for the next daily pass';
    return { at: now.toISOString(), workspaces: left };
  };

  if (!armed) {
    for (const one of judged.candidates) would(one);
    deps.out(
      `dry: ${judged.candidates.filter((one) => one.worktree).length} worktrees to remove, ${judged.candidates.filter((one) => !one.worktree).length} workspace records to archive`,
    );
    if (!state.armed)
      for (const item of used)
        deps.out(
          `used again since it was listed: ${item} (${judged.kept.get(item.slice('workspace:'.length)) ?? 'changed'})`,
        );
    if (held.length)
      deps.out(
        `held: ${held.length} listed items were used again, so nothing is removed; remove ${STANDALONE_SWEEP_STATE} for another dry day`,
      );
    // Not `armed`: a pass that is not on arms again only after a listing.
    saveState(deps, {
      reportedDirty,
      released,
      deferredSummary: state.deferredSummary,
      ...(observing
        ? {
            lastPass: state.lastPass,
            listedAt: state.listedAt,
            listed: state.listed,
            remote: state.remote,
          }
        : {
            lastPass: now.toISOString(),
            ...listing(judged.candidates),
            remote: Object.fromEntries(
              remote.map((one) => [one.key, one.print]),
            ),
          }),
      held,
      waiting: waiting(new Set()),
    });
    return held.length ? 'held' : 'dry';
  }

  // Gather again right before acting: the scans take a while.
  const again = gather(deps);
  if (typeof again === 'string') {
    deps.out(`REFUSED: ${again}; nothing was removed`);
    return 'refused';
  }
  const rootAgain = checkRoot(deps);
  if (rootAgain) {
    deps.out(`REFUSED: ${rootAgain}; nothing was removed`);
    return 'refused';
  }
  const againGroups = groupRecords(again);
  const due = judged.candidates.filter(
    (one) => listed[one.group.key] === one.fingerprint,
  );
  const next = judged.candidates.filter((one) => !due.includes(one));
  for (const one of next) would(one);
  const tally: Tally = {
    removed: 0,
    archived: 0,
    done: new Set(),
    failed: [],
  };
  let refused = false;
  for (const one of due)
    if (
      settleGroup(deps, again, againGroups, one, released, tally) === 'refused'
    ) {
      refused = true;
      break;
    }
  const previous = state.deferredSummary;
  const removed =
    tally.removed +
    (previous && Number.isSafeInteger(previous.removed) ? previous.removed : 0);
  const archived =
    tally.archived +
    (previous && Number.isSafeInteger(previous.archived)
      ? previous.archived
      : 0);
  const deferredSummary = deps.early ? { removed, archived } : undefined;
  if (!deps.early && (removed || archived))
    deps.tell(
      `workspace-sweep: removed ${removed} standalone worktrees, archived ${archived} workspace records${refused ? ' (stopped early; see workspace-sweep.log)' : ' (see workspace-sweep.log)'}`,
    );
  const stillReleased = Object.fromEntries(
    Object.entries(released).filter(
      ([id]) =>
        !tally.done.has(id) &&
        !tally.failed.some(({ group }) => group.key === id),
    ),
  );
  if (refused && !tally.failed.length && (removed || archived))
    saveState(deps, {
      ...state,
      reportedDirty,
      released: stillReleased,
      deferredSummary,
    });
  if (tally.failed.length) {
    // The releases end now, before a refusal further on can return, so the
    // next tick neither saves them again nor tells the lead again. The sweep
    // ended them itself, so their groups leave the listing too: no one used
    // them, and a listing that still held them would hold the sweep.
    const settled = (key: string) =>
      tally.done.has(key) ||
      tally.failed.some(({ group }) => group.key === key);
    saveState(deps, {
      ...state,
      deferredSummary,
      reportedDirty,
      released: stillReleased,
      listed: Object.fromEntries(
        Object.entries(strings(state.listed)).filter(([key]) => !settled(key)),
      ),
    });
    deps.tell(
      `workspace-sweep: the released changes of ${tally.failed
        .map(
          ({ group, why }) =>
            `${JSON.stringify(group.anchor.cwd)} (${group.anchor.id}) could not be saved (${why})`,
        )
        .join(
          '; ',
        )}, so the worktree stays and its release ends; look at it, then release it again or commit or discard the changes`,
    );
  }
  if (refused) return 'refused';
  const pending: Record<string, string> = {};
  for (const one of remote) {
    if (one.finishedReview || prior[one.key] === one.print) {
      try {
        const reason = one.remove();
        if (!reason) {
          deps.out('removed ' + one.key, undefined, one.kind);
          continue;
        }
        if (reason.includes('container recovery quarantined'))
          deps.tell(
            'workspace-sweep: container recovery quarantined for ' +
              one.key +
              '. Retain the stopped checkout and private scratch.',
          );
        deps.out('kept ' + one.key + ': ' + reason, reason);
      } catch (error) {
        if (String(error).includes('container recovery quarantined'))
          deps.tell(
            'workspace-sweep: container recovery quarantined for ' +
              one.key +
              '. Retain the stopped checkout and private scratch.',
          );
        deps.out('kept ' + one.key + ' after recheck', 'changed after recheck');
      }
      // An intervening hold or failed inspection breaks the matching pair.
      continue;
    }
    pending[one.key] = one.print;
  }
  deps.out(
    `swept: removed ${tally.removed} worktrees, archived ${tally.archived} workspace records`,
  );
  saveState(deps, {
    deferredSummary,
    reportedDirty,
    released: stillReleased,
    lastPass: now.toISOString(),
    ...listing(next),
    remote: pending,
    armed: true,
    waiting: waiting(tally.done),
  });
  return 'swept';
}

/**
 * `crewmill workspace-sweep release <workspace>`, with the owner's OK: let the
 * sweep remove a finished worktree with uncommitted changes. It records the
 * changes as they are now; a later pass whose every other guard lets the
 * worktree go saves them under `kept-changes/` and removes it, and a change
 * after the release makes it lapse. Exit code: 0 recorded, 1 refused.
 */
export function releaseStandaloneWorktree(
  deps: WorkspaceSweepDeps,
  id: string,
): number {
  const refuse = (why: string) => {
    deps.out(`REFUSED: ${why}; nothing was released`);
    return 1;
  };
  if (!/^ws-[0-9a-f]{12}$/.test(id))
    return refuse(`${JSON.stringify(id)} is not a standalone workspace ID`);
  const state = readState(deps);
  if (!state) return refuse(`${STANDALONE_SWEEP_STATE} could not be read`);
  const rootProblem = checkRoot(deps);
  if (rootProblem) return refuse(rootProblem);
  const evidence = gather(deps);
  if (typeof evidence === 'string') return refuse(evidence);
  const group = groupRecords(evidence).find((one) => one.key === id);
  if (!group || group.anchor.isolation !== 'worktree')
    return refuse(`${id} is not a worktree workspace of this runtime`);
  const guarded = keepReason(group.anchor.cwd, deps.keepFolders);
  if (guarded) return refuse(guarded);
  const sessions = judgeSessions(deps, evidence, group);
  // Waiting out the resume window is the pass's to do; a live session or a
  // seat is not the owner's to release.
  if ('keep' in sessions && !sessions.finished) return refuse(sessions.keep);
  let stat: Stats;
  try {
    stat = deps.lstat(group.anchor.cwd);
  } catch {
    return refuse(`its folder ${JSON.stringify(group.anchor.cwd)} is gone`);
  }
  const guards = worktreeGuards(deps, evidence, group.anchor, stat);
  if ('keep' in guards) return refuse(guards.keep);
  const dirty = dirtyState(deps, guards.entry.path, guards.entry.head!);
  if (typeof dirty === 'string') return refuse(dirty);
  if (!dirty)
    return refuse(
      'it has no uncommitted changes: the sweep removes it once it is unchanged 48 h',
    );
  const released = {
    ...liveReleases(state, evidence),
    [id]: { at: deps.now().toISOString(), fingerprint: dirty.fingerprint },
  };
  saveState(deps, { ...state, released });
  deps.out(
    `released ${id}: the worktree ${JSON.stringify(group.anchor.cwd)} with ${dirty.count} uncommitted ${dirty.count === 1 ? 'change' : 'changes'}; once every other guard lets it go, a pass saves them under ${JSON.stringify(join(homeOf(deps), KEPT_CHANGES))} and removes it, and any change to them first makes this release lapse`,
  );
  return 0;
}

/** Use the sweep's evidence, byte-for-byte backup and final removal guards.
 * Approval authorizes exactly one snapshot, never a durable sweep release. */
export function worktreeChecks(
  base: WorkspaceSweepDeps,
  landed: (head: string) => boolean,
): Check[] {
  const deps = { ...base, leftoversOnly: true };
  const inspect = (deps: WorkspaceSweepDeps) => {
    const problem = checkRoot(deps);
    if (problem) throw new Error(problem);
    const evidence = gather(deps);
    if (typeof evidence === 'string') throw new Error(evidence);
    return { evidence, groups: groupRecords(evidence) };
  };
  const { evidence, groups } = inspect(deps);
  const checks: Check[] = [];
  for (const group of groups) {
    if (group.anchor.isolation !== 'worktree') continue;
    const result = judgeGroup(deps, evidence, group, {});
    if (!('keep' in result) || !result.finished) continue;
    const name = `workspace ${group.anchor.id}`;
    const check: Check = { name, ok: false, lines: [result.keep] };
    checks.push(check);
    const dirty = result.dirty;
    if (
      !dirty ||
      !Object.keys(dirty.untracked).length ||
      Object.keys(dirty.untracked).length !== dirty.count
    )
      continue;
    const released = {
      [group.anchor.id]: {
        at: deps.now().toISOString(),
        fingerprint: dirty.fingerprint,
      },
    };
    const candidate = judgeGroup(deps, evidence, group, released);
    if (
      'keep' in candidate ||
      candidate.kind !== 'release' ||
      !candidate.worktree
    )
      continue;
    const head = candidate.worktree.head;
    if (!landed(head)) {
      check.lines.push('No exact merged pull request head confirmed.');
      continue;
    }
    check.repair = {
      access: 'owner-only',
      preview: `Save ${dirty.count} untracked files under ${KEPT_CHANGES}/ and archive ${group.anchor.id} at ${head}`,
      async apply() {
        withLock(join(deps.paths.root, 'workspace-sweep.lock'), () => {
          const confirmed = {
            ...(deps.approved?.() ?? deps),
            leftoversOnly: true,
          };
          const fresh = inspect(confirmed);
          if (!landed(head))
            throw new Error('merged head could not be confirmed');
          const tally: Tally = {
            removed: 0,
            archived: 0,
            done: new Set(),
            failed: [],
          };
          if (
            settleGroup(
              confirmed,
              fresh.evidence,
              fresh.groups,
              candidate,
              released,
              tally,
            ) !== 'done'
          )
            throw new Error(
              'workspace changed or could not be saved and archived',
            );
        });
      },
    };
  }
  return checks;
}
