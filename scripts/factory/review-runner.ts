import { sessionDiagnosis } from './doctor-sessions.ts';
import { providerExit, recoverExit } from './provider-exit.ts';
import {
  PRODUCT_DIR,
  programDirectory,
  productWorktreeRepository,
} from './product.ts';
import { currentHandovers } from './sweep.ts';
import { names } from './scratch-tree.ts';
import { folderForms, occupies } from './runner-folders.ts';
import { finishedReview } from './sweep-reviews.ts';
import { commitEnvironment } from './commit-identity.ts';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { paseoProjectIdAt } from './local-settings.ts';
import type { FactoryState } from './fold.ts';
import {
  accountExclusion,
  accountOf,
  inactiveCapacityRoles,
  mergeAccounts,
  refreshAccounts,
  readAccounts,
  readCleared,
  type Accounts,
  type Entry,
  type Routes,
} from './capacity.ts';
import { issueCommentsRest } from './github-reads.ts';
import {
  sessionQuota,
  thirdPartySession,
  type SeenLimit,
} from './limit-resume.ts';
import { LockBusyError, withLock, type LockOptions } from './lock.ts';
import { STEP_LIMIT, untimedSteps, type PassSteps } from './pass-watchdog.ts';
import { ensureRoot, sharedRoot, type Paths } from './log.ts';
import { nextReset, Router } from './router.ts';
import { sessionHosts, type SessionDestination } from './review-hosts.ts';
import { currentProviders } from './runtime-providers.ts';
import { current, record, type Draft } from './state.ts';
import { readUsageHistory } from './usage.ts';
import {
  FACTORY,
  GATES,
  isBuilderRole,
  PRODUCT,
  REVIEW_ROLES,
  REVIEW_SESSION_LIMITS,
  COMMIT_IDENTITY,
  TASK_PROJECT,
  withRoleReminders,
} from './project.ts';
import type { ReviewSessionSettings } from './project-types.ts';
import {
  earlierVerdicts,
  gateVerdicts,
  parseFindings,
} from './review-findings.ts';
import { reviewerLogin } from './review-gates-owed.ts';
import { reviewPrompt } from './review-prompt.ts';
import { fetchedDeltaReader, type OwnDeltaReader } from './review-delta.ts';
import { decideScope, type ReviewScope } from './review-scope.ts';
import { tierOfDelta } from './review-tier-read.ts';
import type { StoredTier } from './review-tier.ts';
import {
  pullUrgency,
  readDispatch,
  startOrder,
  writeDispatch,
  type Dispatch,
  type DispatchSource,
  type InstallationCapWait,
} from './review-dispatch.ts';
import { defaultContextDirs, type ContextDirs } from './context.ts';
import { sessionCostReader, type SessionCostResult } from './tokens.ts';
import {
  compactLoadedReviews,
  forkHead,
  failedAsksAgain,
  getReviewPull,
  occupiesSlot,
  OTHER_PROJECT_PULL,
  otherProjectPull,
  readReviews,
  requestTier,
  REVIEW_COST_RETRY_MS,
  REVIEW_START_ATTEMPTS,
  REVIEW_START_GIVE_UP_MS,
  REVIEW_LABEL,
  REVIEW_LOCK_WAIT,
  REVIEW_VERDICT_GRACE,
  reviewRequestMarkers,
  reviewTarget,
  reviewsEnabled,
  reviewableHead,
  SHA,
  UUID,
  withReviews,
  WORKSPACE,
  type ReviewRequest,
  type Reviewer,
} from './review-request.ts';
import {
  installationCounts,
  projectCapsOf,
  readPendingLaunches,
  recordPendingLaunch,
  withInstallationLaunchLock,
  type PendingLaunch,
  type ProjectCaps,
} from './session-caps.ts';
import {
  hostOf,
  LOCAL_HOST,
  RuntimeError,
  runtimeFor,
  sessionNotFound,
  type AgentRuntime,
  type SessionDetail,
  type SessionSpec,
} from './runtime/index.ts';
import type { Runner } from './runner.ts';
import { sendBehavior } from './send.ts';
import { retiredFolder } from './review-cleanup.ts';
import { ensureScratchRoot } from './scratch.ts';
import { readSeatState, readStoppedRoles } from './seat-state.ts';
import { readUsage, type UsageReadings } from './usage.ts';

interface Agent {
  provider?: string;
  model?: string;
  updatedAt?: string | null;
  host?: string;
  id: string;
  status: string;
  workspaceId?: string | null;
  labels?: Record<string, string>;
}

interface Workspace {
  host?: string;
  workspaceId: string;
  cwd: string;
}

interface Deps {
  paths: Paths;
  run: Runner;
  runtime?: AgentRuntime;
  /** The handovers and protected checkout locations used by this installation. */
  reviewProgram?: string;
  now: () => Date;
  scratch: string;
  mode: 'dry' | 'on';
  routes: Routes;
  accounts: Accounts;
  /** Lazy when the pass began with no request waiting to start. */
  retryLimits?: () => SeenLimit[];
  usage: UsageReadings;
  inactiveRoles?: ReadonlySet<string>;
  /** The fold the caller already read; the pass reads it once otherwise. */
  state?: FactoryState;
  /** The tick's router (router.ts); without one, the pass makes its own from the factory home. */
  router?: Router;
  /** Reuse the enclosing recycle pass's read. The review job reads its own. */
  waiting?: ReadonlySet<string>;
  /** Who runs this pass: the recycle pass unless it is the review job's. */
  source?: DispatchSource;
  /** Return at once when another pass or a request holds the review state. */
  skipIfBusy?: boolean;
  out: (line: string) => void;
  /** A request that will get no verdict: whoever waits for it is told. */
  lost?: (review: ReviewRequest) => void;
  /** The steps a supervised pass reports (pass-watchdog.ts); untimed without. */
  steps?: PassSteps;
  /** Per-role review session limits; defaults to the project's operating settings. */
  reviewLimits?: Pick<ReviewSessionSettings, 'g5' | 'g6'>;
  /** The installation's session cap and sibling projects (session-caps.ts). */
  projectCaps?: ProjectCaps;
  /** Lock options for `installation-launch.lock` (tests shorten the bounded wait). */
  launchLockOptions?: LockOptions;
  /** How a delta review reads the change since the approved head; with git in the scratch root when absent. */
  ownDelta?: OwnDeltaReader;
  /** Where Paseo's agent records and provider transcripts are; defaults to the installation's. */
  dirs?: ContextDirs;
}

const TURN_GRACE = 15 * 60_000;
/** How long a session has to stay between turns to count as ended. */
const SETTLED_FOR = 10 * 60_000;
/** How often a session that stays unreconcilable is named again. */
const TROUBLE_REPEAT = 60 * 60_000;
/** How long the standalone supervisor stays down before a pass says so. */
const SUPERVISOR_DOWN_GRACE = 2 * 60_000;
const LAUNCH_ATTEMPTS = REVIEW_START_ATTEMPTS;
const START_RETRY = 5 * 60_000;

/** The first line of why a start failed, bounded, for the job's log. */
const startError = (error: unknown) =>
  (error instanceof Error ? error.message : String(error))
    .split('\n')[0]!
    .slice(0, 200);

/** What a review session reads when its verdict was refused for naming a project. */
export const REWORD_PROMPT =
  'Your verdict was not posted: it named a project, and the factory\'s repository is public. Reword the verdict file so it names no project, its repository or a check name that holds one (say "a project" or "the first registered project"), keep every finding, and run the same crewmill verdict command again. Then end the turn.';

/** Ask the session once to reword its refused verdict; false when the message did not go. */
function askToReword(runtime: AgentRuntime, agent: string) {
  return runtime.send(
    agent,
    REWORD_PROMPT,
    // From the job, with no agent sender, Paseo takes `steer` (send.ts).
    sendBehavior(process.env),
  ).delivered;
}

export const reviewOccupant = (agent: Agent, review: ReviewRequest) =>
  agent.labels?.team === TASK_PROJECT.team &&
  agent.labels?.role === REVIEW_ROLES[review.reviewer].label &&
  agent.labels?.[REVIEW_LABEL] === review.id &&
  agent.workspaceId === review.workspace &&
  UUID.test(agent.id);

/** The installation's runtime: Paseo, or the standalone runtime. */
const reviewRuntime = (
  deps: Pick<Deps, 'run' | 'runtime'> & Partial<Pick<Deps, 'paths'>>,
): AgentRuntime =>
  runtimeFor(deps.run, {
    runtime: deps.runtime,
    ...(deps.paths ? { root: sharedRoot(deps.paths) } : {}),
  });

/**
 * Whether a runtime's workspace folder is this one. The standalone runtime
 * keeps a folder's real path, so a scratch root reached through a link
 * still matches; the root is resolved, not the folder, which may be gone by
 * the time its review is retired.
 */
function sameFolder(listed: string, folder: string): boolean {
  if (listed === folder) return true;
  try {
    return listed === join(realpathSync(dirname(folder)), basename(folder));
  } catch {
    return false;
  }
}

function reviewFolder(
  workspace: Workspace,
  review: ReviewRequest,
  scratch: string,
) {
  if (hostOf(workspace) !== hostOf(review)) return false;
  const name = `review-${review.id}`;
  // A runner's absolute path must never be resolved on the installation.
  return review.host
    ? basename(workspace.cwd) === name
    : sameFolder(workspace.cwd, join(scratch, name));
}

const workspaces = (runtime: AgentRuntime): Workspace[] =>
  runtime.workspace
    .list()
    .flatMap((one) =>
      typeof one.id === 'string' && typeof one.cwd === 'string'
        ? [{ workspaceId: one.id, cwd: one.cwd, host: one.host }]
        : [],
    );

/**
 * The Paseo project a review workspace opens in: the configured one, else the
 * one Paseo project whose folder is the checkout (local-settings.ts), else ''
 * and no workspace opens.
 */
export function reviewProjectId(
  run: Runner,
  configured: string,
  checkout: string,
  runtime?: AgentRuntime,
) {
  if (configured) return configured;
  return paseoProjectIdAt(runtimeFor(run, { runtime }).projects(), checkout);
}

/** What a review session starts with: the gate's entry, the review's labels and environment, and its prompt. */
export function reviewSessionSpec({
  review,
  role,
  entry,
  title,
  workspace,
  scratch,
  home,
  prompt,
}: {
  review: Pick<ReviewRequest, 'id' | 'reviewer' | 'host'>;
  role: string;
  entry: Entry;
  title: string;
  workspace: string;
  scratch: string;
  home: string;
  prompt: string;
}): SessionSpec {
  return {
    role,
    title,
    entry,
    ...(review.host ? { host: review.host } : {}),
    workspace,
    labels: {
      team: TASK_PROJECT.team,
      role,
      [REVIEW_LABEL]: review.id,
    },
    env: {
      ...commitEnvironment(COMMIT_IDENTITY),
      FACTORY_AGENT_ROLE: review.reviewer,
      FACTORY_SCRATCH: scratch,
      FACTORY_HOME: home,
      ...(process.env.FACTORY_PROJECT_ID
        ? { FACTORY_PROJECT_ID: process.env.FACTORY_PROJECT_ID }
        : {}),
    },
    prompt,
  };
}

/** Exported for its test; `configured` is the project file's or installation's ID. */
export function openWorkspace(
  deps: Pick<Deps, 'run' | 'runtime'> & Partial<Pick<Deps, 'paths'>>,
  cwd: string,
  title: string,
  configured = PRODUCT.paseoProjectId,
  host = LOCAL_HOST,
): string | undefined {
  if (host === LOCAL_HOST) {
    try {
      mkdirSync(cwd, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const dir = lstatSync(cwd);
    if (!dir.isDirectory() || dir.uid !== process.getuid!() || dir.mode & 0o077)
      return;
  }
  const matches = (path: string) =>
    host === LOCAL_HOST ? sameFolder(path, cwd) : path === cwd;
  const runtime = reviewRuntime(deps);
  const known = workspaces(runtime).filter(
    (one) => hostOf(one) === host && matches(one.cwd),
  );
  if (known.length > 1)
    throw new Error('More than one review workspace uses the same folder');
  // A new Paseo workspace opens in a Paseo project; the standalone runtime's
  // is the folder alone.
  const project =
    !known[0] && runtime.kind === 'paseo'
      ? reviewProjectId(
          deps.run,
          configured,
          join(homedir(), PRODUCT.checkout),
          runtime,
        )
      : undefined;
  if (project === '') return;
  const workspace = known[0]
    ? { id: known[0].workspaceId, cwd: known[0].cwd }
    : runtime.workspace.create({
        isolation: 'local',
        path: cwd,
        ...(host === LOCAL_HOST ? {} : { host }),
        ...(project ? { project } : {}),
        title,
      });
  return workspace.id &&
    WORKSPACE.test(workspace.id) &&
    workspace.cwd &&
    matches(workspace.cwd)
    ? workspace.id
    : undefined;
}

const listAgents = (runtime: AgentRuntime): Agent[] => {
  const listed = runtime.list();
  if (!Array.isArray(listed))
    throw new Error('Unreadable review session listing');
  return listed as Agent[];
};

/**
 * Whether starting a review is blocked by the installation's total session cap.
 * When builders alone fill the cap with zero review sessions running anywhere
 * in the installation, one review is allowed to start so waiting builders can
 * receive verdicts and finish instead of deadlocking (issue 367).
 */
function installationBlocked(
  agents: readonly Agent[],
  rows: readonly ReviewRequest[],
  caps: ProjectCaps,
  pendingLaunches: readonly PendingLaunch[] = [],
  archivedIds: ReadonlySet<string> = new Set(),
): InstallationCapWait | null {
  if (caps.installation === undefined) return null;
  const counts = installationCounts(
    agents,
    rows,
    TASK_PROJECT.team,
    isBuilderRole,
    GATES,
    caps.siblings,
    pendingLaunches,
    archivedIds,
  );
  if (counts.total >= caps.installation && counts.totalReviews > 0)
    return { limit: caps.installation, running: counts.total };
  return null;
}

/**
 * What a start did with its row: `launched` took a review slot, `stale` marked
 * a superseded request without launching, `refused` gave up another project's
 * pull request without launching (`otherProjectPull`), `held` put the row back for the next
 * pass (the account has no room or the cap listing could not be read), `busy`
 * put it back because `installation-launch.lock` was busy past its bounded
 * wait, `lock-error` put it back because `installation-launch.lock` could not
 * be taken, `capped` put it back because the installation session cap is full,
 * `unconfirmed` left it for reconciliation.
 */
type StartOutcome =
  | {
      outcome:
        | 'launched'
        | 'stale'
        | 'refused'
        | 'held'
        | 'busy'
        | 'lock-error'
        | 'unconfirmed';
    }
  | { outcome: 'capped'; wait: InstallationCapWait };

interface ReviewCapGuard {
  check: (startingId: string) => InstallationCapWait | 'unreadable' | null;
  recordLaunch: (agentId: string | undefined, role: string) => void;
}

/**
 * Re-read one review row under `review-sessions.lock`, apply a targeted update
 * and keep the caller's copy in sync, so slow GitHub and Paseo calls never
 * hold the queue lock or overwrite concurrent requests and verdicts.
 */
type EditReview = <T>(
  review: ReviewRequest,
  action: (current: ReviewRequest, save: () => void) => T,
) => T;

/**
 * The tier a review records as its session starts, matching the scope it was
 * just given: a delta review's is its delta's own (`tierOfDelta`), and a full
 * review's the whole pull request's. Otherwise the tier recorded when it was
 * asked stands (or its absence: a start reads no files for a row the overdue
 * pass made without a tier), unless it was judged on a delta this review does
 * not review, which is replaced by the whole pull request's.
 */
function startTier(
  deps: Deps,
  review: ReviewRequest,
  pull: ReturnType<typeof getReviewPull>,
  scope: ReviewScope,
  change: Parameters<typeof tierOfDelta>[1] | undefined,
): StoredTier | undefined {
  const labels = (pull.labels ?? []).flatMap(({ name }) =>
    name ? [name] : [],
  );
  const asked = review.tier;
  if (scope.kind === 'delta') {
    const own = change
      ? tierOfDelta(review.repo, change, scope.from, review.head, labels)
      : undefined;
    if (own) return own;
    if (!asked || asked.from === undefined || asked.from === scope.from)
      return asked;
  } else if (!asked || asked.from === undefined) return asked;
  return requestTier(
    deps.paths,
    deps.run,
    review.repo,
    review.number,
    review.head,
    labels,
  );
}

function startReview(
  deps: Deps,
  review: ReviewRequest,
  entry: Entry,
  edit: EditReview,
  capGuard?: ReviewCapGuard,
  placement?: SessionDestination,
): StartOutcome {
  // A proof plan gets no review of its own in one-review mode (review-cap.ts):
  // a request left from before is retired without a session.
  if (review.proofPlan) {
    edit(review, (current, save) => {
      delete current.retryAt;
      current.status = 'stale';
      save();
    });
    return { outcome: 'stale' };
  }
  const pull = getReviewPull(deps.run, review);
  const head = pull.head?.sha;
  if (
    pull.state === 'closed' ||
    !reviewableHead(review.repo, pull) ||
    (head && SHA.test(head) && head !== review.head)
  ) {
    edit(review, (current, save) => {
      delete current.retryAt;
      current.status = 'stale';
      save();
    });
    return { outcome: 'stale' };
  }
  if (pull.state !== 'open' || head !== review.head)
    throw new Error('Unreadable review head');
  // Another project's pull request in the shared factory repository: its own
  // desk serves it, and asking again here would fail the same way.
  if (otherProjectPull(review.repo, pull)) {
    edit(review, (current, save) => {
      delete current.retryAt;
      current.status = 'failed';
      current.unstarted = 'other-project';
      current.finishedAt = deps.now().toISOString();
      save();
    });
    deps.out(
      `REVIEW ACTION: did not start ${review.reviewer} ${reviewTarget(review)} at ${review.head}: ${OTHER_PROJECT_PULL}`,
    );
    return { outcome: 'refused' };
  }

  const comments = issueCommentsRest(deps.run, review.number, review.repo);
  const earlier = earlierVerdicts(comments, review, reviewerLogin(review.repo));
  const root = ensureScratchRoot(deps.scratch, {
    uid: process.getuid!(),
    home: homedir(),
  });
  if ('refused' in root)
    throw new Error('The review scratch root could not be opened');
  // One reader for the scope and the prompt, which reads its diff.
  const delta = deps.ownDelta ?? fetchedDeltaReader({ scratch: root.root });
  // Decided again now, from the verdicts as they stand when the session
  // starts: the scope recorded when it was asked may be missing or older.
  const scope = decideScope(
    review,
    pull,
    comments,
    reviewerLogin(review.repo),
    {
      fork: forkHead(review.repo, pull),
      delta,
    },
  );
  const change =
    scope.kind === 'delta' && pull.base?.sha
      ? delta(review.repo, {
          from: scope.from,
          head: review.head,
          base: pull.base.sha,
        })
      : undefined;
  const own = change && !('problem' in change) ? change : undefined;
  const prompt = reviewPrompt(deps.run, review, pull, earlier, scope, own);
  const tier = startTier(deps, review, pull, scope, own);
  const round = earlier.length + 1;
  const host = placement?.slot.name ?? LOCAL_HOST;
  const scratch = placement?.scratch ?? root.root;
  const cwd = join(scratch, `review-${review.id}`);
  const title = `${TASK_PROJECT.prefix.toUpperCase()} ${review.reviewer.toUpperCase()} ${reviewTarget(review)}`;

  // A cap check can put a review with a workspace back on the queue.
  // Keep the old ID until its record has been retired. An active user
  // makes archive refuse, so a retry cannot orphan a live workspace.
  if (review.workspace && hostOf(review) !== host) {
    const runtime = reviewRuntime(deps);
    const prior = workspaces(runtime).find(
      (one) => one.workspaceId === review.workspace,
    );
    if (prior) {
      if (!reviewFolder(prior, review, deps.scratch))
        throw Error('Unexpected prior review folder');
      runtime.workspace.archive(prior.workspaceId);
    }
  }
  edit(review, (current, save) => {
    delete current.retryAt;
    current.round = round;
    current.scope = scope;
    if (tier) current.tier = tier;
    else delete current.tier;
    if (hostOf(current) !== host) delete current.workspace;
    if (host === LOCAL_HOST) delete current.host;
    else current.host = host;
    current.status = 'starting';
    current.attempts += 1;
    current.startedAt = deps.now().toISOString();
    // It got past every read: the failures before it were not in a row.
    delete current.startFailures;
    delete current.failingSince;
    save();
  });
  const workspace =
    review.workspace ?? openWorkspace(deps, cwd, title, undefined, host);
  if (!workspace) throw new Error('The review workspace could not be opened');
  edit(review, (current, save) => {
    current.workspace = workspace;
    save();
  });
  const latest = getReviewPull(deps.run, review);
  if (
    latest.state === 'closed' ||
    !reviewableHead(review.repo, latest) ||
    (latest.head?.sha && latest.head.sha !== review.head)
  ) {
    edit(review, (current, save) => {
      current.status = 'stale';
      save();
    });
    return { outcome: 'stale' };
  }
  if (latest.state !== 'open' || latest.head?.sha !== review.head)
    return { outcome: 'unconfirmed' };
  const rollbackStart = () =>
    edit(review, (current, save) => {
      current.status = 'queued';
      current.attempts -= 1;
      delete current.startedAt;
      save();
    });
  const role = REVIEW_ROLES[review.reviewer].label;
  if (
    accountExclusion(
      accountOf(entry.provider, entry.model),
      role,
      deps.now(),
      inactiveCapacityRoles(readStoppedRoles(deps.paths.root), true),
    )
  ) {
    rollbackStart();
    return { outcome: 'held' };
  }
  const launchAgent = (): StartOutcome => {
    let agent: string | undefined;
    try {
      agent = reviewRuntime(deps).start(
        reviewSessionSpec({
          review,
          role,
          entry,
          title,
          workspace,
          scratch: cwd,
          home: deps.paths.root,
          prompt:
            review.repo === PRODUCT.repo
              ? withRoleReminders(prompt, role, deps.now())
              : prompt,
        }),
      ).id;
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
      // A start refused before running asked for nothing: the row goes back
      // to the queue as a failed start, with no unconfirmed launch to hold.
      if (error.reason !== 'command-failed') {
        rollbackStart();
        throw error;
      }
      agent = undefined;
    }
    // If the response was lost, the next pass adopts the agent by its unique label and workspace.
    if (!agent || !UUID.test(agent)) {
      capGuard?.recordLaunch(undefined, role);
      return { outcome: 'unconfirmed' };
    }
    capGuard?.recordLaunch(agent, role);
    edit(review, (current, save) => {
      current.agent = agent;
      current.status = 'active';
      save();
    });
    deps.out(
      `review started: ${review.reviewer} ${reviewTarget(review)} at ${review.head}`,
    );
    return { outcome: 'launched' };
  };
  if (!capGuard) return launchAgent();
  // Lock order: review-dispatch.lock -> installation-launch.lock -> review-sessions.lock.
  // Serialize the fresh Paseo listing, cap check, `paseo run`, pending-launch
  // record, and active-row save across concurrent jobs and sibling projects
  // without holding the lock across GitHub reads or workspace creation.
  let enteredLaunchLock = false;
  let completedOutcome: StartOutcome | undefined;
  try {
    return (deps.steps ?? untimedSteps).during(
      'installation launch lock',
      STEP_LIMIT,
      () =>
        withInstallationLaunchLock(
          deps.paths,
          () => {
            enteredLaunchLock = true;
            const blocked = capGuard.check(review.id);
            if (blocked) {
              rollbackStart();
              return blocked === 'unreadable'
                ? { outcome: 'held' }
                : { outcome: 'capped', wait: blocked };
            }
            completedOutcome = launchAgent();
            return completedOutcome;
          },
          deps.launchLockOptions,
        ),
    );
  } catch (error) {
    if (completedOutcome?.outcome === 'launched') {
      deps.out(
        `REVIEW ACTION: launched ${review.reviewer} ${reviewTarget(review)}, but releasing installation launch lock failed`,
      );
      return completedOutcome;
    }
    if (!enteredLaunchLock) {
      rollbackStart();
      if (error instanceof LockBusyError) {
        deps.out(
          `busy: installation launch lock is held; deferring ${review.reviewer} ${reviewTarget(review)}`,
        );
        return { outcome: 'busy' };
      }
      deps.out(
        `REVIEW ACTION: could not take installation launch lock before starting ${review.reviewer} ${reviewTarget(review)}`,
      );
      return { outcome: 'lock-error' };
    }
    throw error;
  }
}

/**
 * What the runtime says of a review's session that its listing does not show:
 * `archived`, `missing` (it answered that it has no such session, as after a
 * daemon restart lost it), or undefined (it holds the session, or holds
 * another under that ID). A read that fails throws, so the pass tries again.
 */
function unlistedSession(
  runtime: AgentRuntime,
  id: string,
): 'archived' | 'missing' | undefined {
  let inspected: SessionDetail;
  try {
    inspected = runtime.inspect(id);
  } catch (error) {
    if (sessionNotFound(error)) return 'missing';
    throw error;
  }
  return inspected.id === id && inspected.archived === true
    ? 'archived'
    : undefined;
}

/**
 * The verdict a review's session posted on GitHub: the one its row recorded
 * with the comment's ID, or else the reviewer's comment on the review's head
 * that ends with this request's marker. `crewmill verdict` saves the word
 * before it posts and the comment's ID after, so a session lost in between
 * may have posted one it never recorded; a row with no word posted none.
 */
function postedVerdict(
  deps: Pick<Deps, 'run'>,
  review: ReviewRequest,
): ReviewRequest['verdict'] | undefined {
  if (!review.verdict) return undefined;
  if (review.verdict.id !== undefined) return review.verdict;
  const markers = reviewRequestMarkers(review.id);
  const comments = issueCommentsRest(deps.run, review.number, review.repo);
  const posted = gateVerdicts(comments, review, FACTORY.reviewerLogin)
    .filter(
      (verdict) =>
        verdict.head === review.head &&
        verdict.id !== undefined &&
        Number.isSafeInteger(verdict.id) &&
        verdict.id > 0 &&
        markers.some((marker) => verdict.body.trimEnd().endsWith(marker)),
    )
    .at(-1);
  if (!posted) return undefined;
  const findings = parseFindings(posted.body);
  return {
    word: posted.word,
    id: posted.id!,
    ...(findings ? { findings } : {}),
  };
}

export function measuredReviewCost(
  review: ReviewRequest,
  detail: SessionDetail,
  now: string,
) {
  const amount = detail.cost;
  if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0)
    return {
      amount,
      at: now,
      model: detail.model ?? 'unknown',
      created: detail.createdAt ?? review.startedAt ?? now,
    };
  return undefined;
}

const reviewUsageDirs = (deps: Pick<Deps, 'paths' | 'dirs'>): ContextDirs =>
  deps.dirs ?? {
    ...defaultContextDirs(),
    standaloneHome: sharedRoot(deps.paths),
  };

/**
 * Resolve a review session's cost: runtime-reported dollars first, then the
 * session's local transcript, rollout, conversation database, or standalone
 * record (needed for non-Claude Paseo providers and flushing/force-stopped
 * turns where `inspect` reports 0 or omits usage).
 */
export function resolveReviewCost(
  review: ReviewRequest,
  detail: SessionDetail | undefined,
  now: string,
  readSessionCost: (id: string, createdMs?: number) => SessionCostResult,
):
  | { cost: NonNullable<ReviewRequest['cost']>; missing?: undefined }
  | { cost?: undefined; missing: { reason: string; retryable: boolean } } {
  const measured = detail ? measuredReviewCost(review, detail, now) : undefined;
  if (measured) return { cost: measured };
  if (!review.agent)
    return { missing: { reason: 'no-agent', retryable: false } };
  const createdMs = Date.parse(detail?.createdAt ?? review.startedAt ?? '');
  const reading = readSessionCost(
    review.agent,
    Number.isFinite(createdMs) ? createdMs : undefined,
  );
  if (reading.status === 'ok')
    return {
      cost: {
        amount: reading.amount,
        at: now,
        model: detail?.model ?? reading.model ?? 'unknown',
        created:
          detail?.createdAt ?? reading.created ?? review.startedAt ?? now,
        ...(reading.estimated ? { estimated: true as const } : {}),
        ...(reading.unpriced ? { unpricedRequests: reading.unpriced } : {}),
      },
    };
  return { missing: { reason: reading.reason, retryable: reading.retryable } };
}

function retireReview(
  deps: Deps,
  review: ReviewRequest,
  agent: Agent | undefined,
  listed: Agent[],
  edit: EditReview,
  readSessionCost: (id: string, createdMs?: number) => SessionCostResult,
) {
  if (review.archivedAt) return;
  const time = deps.now();
  const now = time.toISOString();
  const force =
    agent?.status === 'running' &&
    review.status === 'finished' &&
    time.getTime() >=
      Date.parse(review.finishedAt ?? '') + REVIEW_VERDICT_GRACE;
  if (
    agent &&
    !force &&
    agent.status !== 'idle' &&
    agent.status !== 'closed' &&
    agent.status !== 'error'
  )
    return;
  const workspace = review.workspace;
  const runtime = reviewRuntime(deps);
  let known: Workspace | undefined;
  if (workspace) {
    if (
      listed.some(
        (one) => one.workspaceId === workspace && one.id !== review.agent,
      )
    )
      return;
    known = workspaces(runtime).find((one) => one.workspaceId === workspace);
    if (known && !reviewFolder(known, review, deps.scratch)) return;
  }
  const quotaRetry =
    review.quotaStop && review.status === 'active' && !review.verdict;
  // A session the runtime no longer has needs no archive, though its retained
  // transcript on disk may still hold its cost.
  let inspected: SessionDetail | undefined;
  if (review.agent) {
    try {
      inspected = runtime.inspect(review.agent);
    } catch (error) {
      if (!sessionNotFound(error) || agent) throw error;
    }
  }
  const deferForCost = () => {
    if (!review.costRetrySince) {
      edit(review, (current, save) => {
        if (current.cost || current.costRetrySince || current.archivedAt)
          return;
        current.costRetrySince = now;
        save();
      });
    }
  };
  let costMissing: string | undefined;
  if (review.agent && inspected) {
    if (
      inspected.id !== review.agent ||
      typeof inspected.archived !== 'boolean'
    )
      return;
    if (!inspected.archived && !agent) return;
    const withinRetry =
      review.status === 'finished' &&
      (!review.costRetrySince ||
        time.getTime() - Date.parse(review.costRetrySince) <
          REVIEW_COST_RETRY_MS);
    const measured =
      !review.cost && !quotaRetry
        ? measuredReviewCost(review, inspected, now)
        : undefined;
    let archived = inspected.archived;
    // When force-stopping a still-running finished review without a runtime
    // cost yet, archive first and read the transcript/final cost on the next
    // pass so in-flight work is not cut short by a partial reading.
    if (force && !archived && !review.cost && !measured && !quotaRetry) {
      if (!written(() => runtime.archive(review.agent!, { force: true })))
        return;
      archived = true;
      if (review.status === 'finished' && withinRetry) {
        deferForCost();
        return;
      }
    }
    const resolved =
      !review.cost && !quotaRetry
        ? measured
          ? { cost: measured, missing: undefined }
          : resolveReviewCost(review, inspected, now, readSessionCost)
        : undefined;
    if (resolved?.cost) {
      edit(review, (current, save) => {
        if (current.cost) return;
        current.cost = resolved.cost;
        delete current.costRetrySince;
        delete current.costMissing;
        save();
      });
    } else if (resolved?.missing && review.status === 'finished') {
      costMissing = resolved.missing.reason;
    }
    if (!archived && !written(() => runtime.archive(review.agent!, { force })))
      return;
    // The session is now archived and out of installation session caps; defer
    // only workspace archive and archivedAt within the bounded retry window
    // while a flushing transcript or finishing turn settles.
    if (
      !review.cost &&
      review.status === 'finished' &&
      resolved?.missing?.retryable &&
      withinRetry
    ) {
      deferForCost();
      return;
    }
  } else if (review.agent && !inspected && !review.cost && !quotaRetry) {
    const resolved = resolveReviewCost(review, undefined, now, readSessionCost);
    if (resolved.cost) {
      edit(review, (current, save) => {
        if (current.cost) return;
        current.cost = resolved.cost;
        delete current.costRetrySince;
        delete current.costMissing;
        save();
      });
    } else if (review.status === 'finished') {
      costMissing = resolved.missing.reason;
    }
  }
  if (known && !written(() => runtime.workspace.archive(known.workspaceId)))
    return;
  let loggedMissing: string | undefined;
  edit(review, (current, save) => {
    if (current.archivedAt) return;
    // A quota refusal did no review work. Archive first, then release the
    // slot and reuse the request in one write, even on a later archive retry.
    if (current.quotaStop && current.status === 'active' && !current.verdict) {
      current.status = 'queued';
      current.quotaRetried = true;
      current.attempts = Math.max(0, current.attempts - 1);
      delete current.quotaStop;
      delete current.agent;
      delete current.startedAt;
      delete current.workspace;
      delete current.host;
      delete current.settledAt;
      delete current.cost;
      delete current.costRetrySince;
      delete current.costMissing;
      delete current.round;
      delete current.publicTextRefusedAt;
      delete current.rewordAskedAt;
    } else {
      delete current.costRetrySince;
      if (!current.cost && costMissing) {
        current.costMissing = costMissing;
        loggedMissing = costMissing;
      }
      current.archivedAt = now;
    }
    save();
  });
  if (loggedMissing)
    deps.out(
      `REVIEW: archived ${review.reviewer} ${reviewTarget(review)} without cost (${loggedMissing})`,
    );
}

function recordReviewStop(deps: Deps, stop: SeenLimit) {
  const root = sharedRoot(deps.paths);
  const now = deps.now();
  // Recycle shares the account map with builders. The dedicated review
  // pass may have skipped the session scan when it began with an empty queue.
  const seen = [stop, ...(deps.retryLimits?.() ?? [])];
  const saved = refreshAccounts(root, seen, now);
  const merged = mergeAccounts(deps.accounts, seen, now, readCleared(root));
  Object.assign(deps.accounts, saved, merged);
}

function reviewStop(
  runtime: AgentRuntime,
  agent: Agent,
  review: ReviewRequest,
  now: Date,
) {
  if (
    (agent.status !== 'idle' &&
      agent.status !== 'error' &&
      agent.status !== 'closed') ||
    !thirdPartySession(agent)
  )
    return null;
  const seen = new Date(agent.updatedAt ?? review.startedAt ?? now);
  if (
    !Number.isFinite(seen.getTime()) ||
    seen > now ||
    seen.getTime() < Date.parse(review.startedAt ?? '')
  )
    return null;
  const stop = sessionQuota(runtime, agent, seen);
  if (
    !stop ||
    stop.seen > now ||
    stop.seen.getTime() < Date.parse(review.startedAt ?? '')
  )
    return null;
  const fresh = runtime.list().find((one) => one.id === agent.id);
  return fresh &&
    fresh.status === agent.status &&
    fresh.provider === agent.provider &&
    fresh.model === agent.model &&
    fresh.updatedAt === agent.updatedAt &&
    reviewOccupant(fresh, review)
    ? stop
    : null;
}

// The dispatch lock serializes both runners. A verdict can still arrive
// during the head check or log read, so reread the queue before acting.
function resumeReviewer(
  deps: Deps,
  runtime: AgentRuntime,
  review: ReviewRequest,
  agent: Agent,
  queueLock?: LockOptions,
) {
  const exit = providerExit(agent);
  if (!exit || !review.workspace) return;
  const fresh = runtime.list();
  const same = fresh.find((one) => one.id === agent.id);
  if (
    !same ||
    same.updatedAt !== agent.updatedAt ||
    !reviewOccupant(same, review) ||
    providerExit(same)?.at !== exit.at ||
    fresh.some(
      (peer) =>
        peer.id !== agent.id &&
        !peer.archivedAt &&
        peer.labels?.[REVIEW_LABEL] === review.id,
    )
  )
    return;
  const plan = sessionDiagnosis(
    {
      runtime,
      paths: deps.paths,
      run: deps.run,
      now: deps.now,
      program: deps.reviewProgram ?? programDirectory() ?? '',
      env: process.env,
      userHome: homedir(),
      installation: { scratch: deps.scratch, roots: [], checkout: '' },
    },
    same,
    'provider-exit',
    fresh,
  );
  if (plan?.action !== 'resume') return;
  const stillActive = (current: ReviewRequest) =>
    current.status === 'active' &&
    !current.verdict &&
    current.agent === agent.id &&
    current.head === review.head &&
    current.workspace === review.workspace;
  const outcome = recoverExit(
    deps.paths,
    runtime,
    agent.id,
    review.reviewer,
    exit,
    plan.prompt,
    (line) => deps.out('REVIEW: ' + reviewTarget(review) + ' ' + line),
    review.id,
    () =>
      withReviews(
        deps.paths,
        (queue, save) => {
          const current = queue.find((one) => one.id === review.id);
          if (!current || !stillActive(current)) return false;
          if (current.settledAt) {
            delete current.settledAt;
            save();
          }
          return true;
        },
        queueLock,
      ),
  );
  // A receipt only proves we claimed delivery. If the same error stays
  // visible, let normal settlement free the slot even after a job crash.
  if (outcome === 'resumed' || outcome === 'changed') return 'keep';
  if (outcome === 'exhausted') return 'exhausted';
}

/** Whether a runtime write was made; a refused one is tried again on the next pass. */
function written(write: () => void): boolean {
  try {
    write();
    return true;
  } catch (error) {
    if (error instanceof RuntimeError) return false;
    throw error;
  }
}

export function tickReviews(deps: Deps) {
  if (!reviewsEnabled(deps.paths)) return;
  if (deps.mode === 'dry') {
    deps.out('dry: review sessions are driven by the next live recycle pass');
    return;
  }
  const steps = deps.steps ?? untimedSteps;
  const step = <T>(name: string, body: () => T) =>
    steps.during(name, STEP_LIMIT, body);
  // The router is made only when a review is to start: it reads the usage
  // history and the fold.
  let folded = deps.state;
  const fold = () => (folded ??= current(deps.paths));
  let made = deps.router;
  const router = () =>
    (made ??= step(
      'read routes',
      () =>
        new Router({
          routes: deps.routes,
          accounts: deps.accounts,
          usage: deps.usage,
          history: readUsageHistory(sharedRoot(deps.paths), deps.now()),
          now: deps.now(),
          inactiveRoles: deps.inactiveRoles,
          state: fold(),
          providers: () =>
            currentProviders(
              reviewRuntime(deps),
              sharedRoot(deps.paths),
              deps.now(),
            ),
        }),
    ));
  // The urgency of the due reviews comes from the same fold as the router's,
  // read once a pass; an unreadable fold leaves them in asked order, since
  // the order is only a preference.
  const urgency = (row: ReviewRequest) => {
    try {
      return pullUrgency(fold(), row);
    } catch {
      return 0;
    }
  };
  /** The `route:` events of the reviews started, written once the dispatch pass finishes. */
  const routed: Draft[] = [];
  const queueLock = deps.skipIfBusy ? { timeoutMs: 0 } : undefined;
  const editReview: EditReview = (review, action) =>
    step(`save review ${review.id}`, () =>
      withReviews(
        deps.paths,
        (rows, save) => {
          const current = rows.find((one) => one.id === review.id);
          if (!current) throw new Error('Review request disappeared');
          const result = action(current, save);
          for (const key of Object.keys(review) as (keyof ReviewRequest)[]) {
            if (!(key in current)) delete review[key];
          }
          Object.assign(review, current);
          return result;
        },
        queueLock,
      ),
    );
  const retired: ReviewRequest[] = [];
  let costReader: ReturnType<typeof sessionCostReader> | undefined;
  const readSessionCost = (id: string, createdMs?: number) =>
    (costReader ??= sessionCostReader(
      reviewUsageDirs(deps),
      TASK_PROJECT.team,
    ))(id, createdMs);

  let entered = false;
  const dispatchPass = () => {
    entered = true;
    try {
      let compactFailed = false;
      const rows = step('read review queue', () =>
        withReviews(
          deps.paths,
          (stored, save) => {
            try {
              compactLoadedReviews(deps.paths, stored, save, deps.now());
            } catch {
              compactFailed = true;
            }
            return stored;
          },
          queueLock,
        ),
      );
      /** Passes are seconds apart: trouble with one review is not said by each. */
      const trouble = (review: ReviewRequest, line: string) => {
        const now = deps.now();
        if (
          now.getTime() - Date.parse(review.troubleLoggedAt ?? '') <
          TROUBLE_REPEAT
        )
          return;
        editReview(review, (current, save) => {
          current.troubleLoggedAt = now.toISOString();
          save();
        });
        deps.out(line);
      };
      const source = deps.source ?? 'recycle';
      // Recorded only when the pass gets through: one that cannot list the
      // sessions must not read as a working dispatcher in `crewmill status`.
      const dispatch = {
        ...step('read dispatch', () => readDispatch(deps.paths)),
        [source]: deps.now().toISOString(),
      };
      if (compactFailed) {
        const now = deps.now();
        if (
          !(
            now.getTime() - Date.parse(dispatch.compactTroubleLoggedAt ?? '') <
            TROUBLE_REPEAT
          )
        ) {
          dispatch.compactTroubleLoggedAt = now.toISOString();
          deps.out('REVIEW ACTION: could not compact review session archive');
        }
      }
      const baseDispatch = (): Pick<
        Dispatch,
        | 'job'
        | 'recycle'
        | 'compactTroubleLoggedAt'
        | 'supervisorTroubleLoggedAt'
      > => ({
        ...(dispatch.job ? { job: dispatch.job } : {}),
        ...(dispatch.recycle ? { recycle: dispatch.recycle } : {}),
        ...(dispatch.compactTroubleLoggedAt
          ? { compactTroubleLoggedAt: dispatch.compactTroubleLoggedAt }
          : {}),
        ...(dispatch.supervisorTroubleLoggedAt
          ? { supervisorTroubleLoggedAt: dispatch.supervisorTroubleLoggedAt }
          : {}),
      });
      if (rows.every((row) => row.archivedAt)) {
        writeDispatch(deps.paths, { ...baseDispatch(), noRoom: [] });
        return;
      }
      const runtime = reviewRuntime(deps);
      const listed = listAgents(runtime);

      let pending: ReadonlySet<string>;
      try {
        pending =
          deps.waiting ??
          new Set(runtime.pendingRequests().map((row) => row.agentId));
      } catch {
        deps.out(
          'REVIEW ACTION: pending requests unreadable. Keeping review sessions.',
        );
        return;
      }
      /** Whoever waits for a request that will get no verdict is told, once: as the pass makes it `failed`. */
      const tellLost = (review: ReviewRequest) => {
        try {
          step(`tell about review ${review.id}`, () => deps.lost?.(review));
        } catch {
          deps.out(
            `REVIEW ACTION: could not tell the builder about ${review.reviewer} ${reviewTarget(review)}`,
          );
        }
      };
      const wasFailed = new Set(
        rows.filter((row) => row.status === 'failed').map((row) => row.id),
      );
      const retiredAgents = new Set<string>();
      /** Rows a lost session's posted verdict settled: whoever waits is told of it as of a lost one. */
      const settledLost = new Set<string>();
      try {
        for (const review of rows) {
          if (review.archivedAt || review.status === 'queued') continue;
          step(`reconcile review ${review.id}`, () => {
            const matches = listed.filter((agent) =>
              reviewOccupant(agent, review),
            );
            if (
              matches.length > 1 ||
              (review.agent &&
                matches.length === 1 &&
                matches[0]?.id !== review.agent)
            ) {
              trouble(
                review,
                `REVIEW ACTION: ambiguous session for ${reviewTarget(review)} ${review.reviewer} at ${review.head}`,
              );
              return;
            }
            const agent = matches[0];
            try {
              let retire = ['finished', 'stale', 'failed'].includes(
                review.status,
              );
              if (review.status === 'starting') {
                if (agent) {
                  editReview(review, (current, save) => {
                    if (current.status !== 'starting') return;
                    current.agent = agent.id;
                    current.status = 'active';
                    save();
                  });
                } else {
                  if (
                    deps.now().getTime() - Date.parse(review.startedAt ?? '') <
                    TURN_GRACE
                  )
                    return;
                  const known = workspaces(runtime).find((one) =>
                    reviewFolder(one, review, deps.scratch),
                  );
                  const putBack = editReview(review, (current, save) => {
                    if (current.status !== 'starting') return undefined;
                    if (known && WORKSPACE.test(known.workspaceId))
                      current.workspace = known.workspaceId;
                    current.status =
                      current.attempts < LAUNCH_ATTEMPTS ? 'queued' : 'failed';
                    if (current.status === 'failed') {
                      current.finishedAt = deps.now().toISOString();
                      current.unstarted = 'start-failed';
                    }
                    save();
                    return current.status;
                  });
                  retire = putBack === 'failed';
                  if (putBack)
                    deps.out(
                      `REVIEW ACTION: no session appeared for ${review.reviewer} ${reviewTarget(review)} at ${review.head} within ${TURN_GRACE / 60_000} min of launch ${review.attempts} of ${LAUNCH_ATTEMPTS}${
                        retire ? '; gave up' : '; launching again'
                      }`,
                    );
                }
              }
              // An ended turn can still hold a dialog. Restart the quiet
              // interval only on the first clear reading after it disappears.
              if (!retire && pending.has(review.agent ?? agent?.id ?? '')) {
                if (review.settledAt)
                  editReview(review, (current, save) => {
                    delete current.settledAt;
                    save();
                  });
                return;
              }
              // What the runtime says of a session its listing no longer
              // shows. A missing one counts as settled, so a review fails only
              // once every pass for SETTLED_FOR found it missing: a runtime
              // that answers so for a moment does not lose a live review.
              const unlisted =
                review.status === 'active' && !agent && review.agent
                  ? unlistedSession(runtime, review.agent)
                  : undefined;
              const missing = unlisted === 'missing';
              if (review.status === 'active' && !review.verdict) {
                let repeated = false;
                if (!review.quotaStop && agent && agent.id === review.agent) {
                  const stop = reviewStop(runtime, agent, review, deps.now());
                  if (stop) {
                    recordReviewStop(deps, stop);
                    const now = deps.now();
                    editReview(review, (current, save) => {
                      if (
                        current.status !== 'active' ||
                        current.agent !== agent.id ||
                        current.verdict
                      )
                        return;
                      // An assistant answer is not a trusted provider event.
                      // Grant one free retry per request, even across restarts.
                      if (current.quotaRetried) {
                        current.status = 'failed';
                        repeated = true;
                        current.finishedAt = now.toISOString();
                      } else current.quotaStop = true;
                      save();
                    });
                  }
                }
                if (review.quotaStop || repeated) {
                  const id = review.agent;

                  if (repeated)
                    deps.out(
                      `REVIEW ACTION: ${review.reviewer} ${reviewTarget(review)} hit quota again after its free retry; request it again`,
                    );
                  retireReview(
                    deps,
                    review,
                    agent,
                    listed,
                    editReview,
                    readSessionCost,
                  );
                  if (id && (!review.agent || review.archivedAt))
                    retiredAgents.add(id);
                  if (review.archivedAt) retired.push(review);
                  if (review.quotaStop)
                    trouble(
                      review,
                      `REVIEW ACTION: could not archive ${review.reviewer} ${reviewTarget(review)} after a quota stop; retrying next pass`,
                    );
                  return;
                }
              }
              let exhausted = false;
              if (
                review.status === 'active' &&
                agent?.status === 'error' &&
                !review.verdict &&
                agent.id === review.agent &&
                runtime.kind === 'paseo'
              ) {
                const result = resumeReviewer(
                  deps,
                  runtime,
                  review,
                  agent,
                  queueLock,
                );
                if (result === 'keep') return;
                exhausted = result === 'exhausted';
              }
              const settled =
                agent?.status === 'idle' ||
                agent?.status === 'closed' ||
                agent?.status === 'error' ||
                missing;
              // A settled session may only be between turns, waiting for work of its
              // own: it has ended when it stays so. An archived one has ended.
              // An unlisted one the runtime still answers for is not settled,
              // so a gone session's ten minutes start again.
              if (
                review.status === 'active' &&
                (agent || (review.agent && unlisted !== 'archived'))
              ) {
                if (settled && !review.settledAt) {
                  editReview(review, (current, save) => {
                    if (current.status !== 'active' || current.settledAt)
                      return;
                    current.settledAt = deps.now().toISOString();
                    save();
                  });
                } else if (!settled && review.settledAt) {
                  editReview(review, (current, save) => {
                    if (current.status !== 'active' || !current.settledAt)
                      return;
                    delete current.settledAt;
                    save();
                  });
                }
              }
              const past = (since: string | undefined, span: number) =>
                deps.now().getTime() - Date.parse(since ?? '') >= span;
              const ended =
                review.status === 'active' &&
                settled &&
                (exhausted ||
                  (past(review.startedAt, TURN_GRACE) &&
                    past(review.settledAt, SETTLED_FOR)));
              // A verdict the public-text guard refused (it named a project)
              // gets one request to reword it before the review counts as lost.
              // The row is claimed before the message goes, so a pass that
              // fails after sending never sends it twice.
              if (
                ended &&
                agent?.status === 'idle' &&
                review.publicTextRefusedAt &&
                !review.rewordAskedAt &&
                editReview(review, (current, save) => {
                  if (current.status !== 'active' || current.rewordAskedAt)
                    return false;
                  current.rewordAskedAt = deps.now().toISOString();
                  delete current.settledAt;
                  save();
                  return true;
                }) &&
                askToReword(runtime, agent.id)
              ) {
                deps.out(
                  `REVIEW: asked ${review.reviewer} ${reviewTarget(review)} to reword a verdict that named a project`,
                );
                return;
              }
              // A session the runtime lost may have posted its verdict before
              // it went: that comment stands, so the row settles from it, and
              // the review fails only when it posted none.
              if (ended && missing) {
                const read = postedVerdict(deps, review);
                const outcome = editReview(review, (current, save) => {
                  if (current.status !== 'active') return undefined;
                  // A comment ID recorded since the read counts as well.
                  const posted =
                    read ??
                    (current.verdict?.id !== undefined
                      ? current.verdict
                      : undefined);
                  current.ended = 'agent-lost';
                  current.finishedAt = deps.now().toISOString();
                  if (posted) current.verdict = posted;
                  // A product G6 approval adds its label after the comment,
                  // so its row asks again, as for any session that failed.
                  current.status =
                    posted && !failedAsksAgain(current) ? 'finished' : 'failed';
                  save();
                  return { status: current.status, posted };
                });
                if (outcome) {
                  retire = true;
                  const { posted } = outcome;
                  if (outcome.status === 'finished') settledLost.add(review.id);
                  deps.out(
                    `REVIEW ACTION: ${review.reviewer} ${reviewTarget(review)} lost its session ${
                      posted
                        ? `after posting ${posted.word} at ${review.head} (comment ${posted.id}); ${
                            outcome.status === 'finished'
                              ? 'the verdict stands'
                              : 'check its labels or request it again'
                          }`
                        : `without a verdict at ${review.head} (the agent runtime has no session ${review.agent}); request it again`
                    }`,
                  );
                }
              } else if (ended || unlisted === 'archived') {
                const markedFailed = editReview(review, (current, save) => {
                  if (current.status !== 'active') return false;
                  current.status = 'failed';
                  current.finishedAt = deps.now().toISOString();
                  save();
                  return true;
                });
                if (markedFailed) {
                  retire = true;
                  deps.out(
                    `REVIEW ACTION: ${review.reviewer} ${reviewTarget(review)} ended without a verdict; request it again`,
                  );
                }
              }
              if (retire) {
                retireReview(
                  deps,
                  review,
                  agent,
                  listed,
                  editReview,
                  readSessionCost,
                );
                if (review.archivedAt) retired.push(review);
                if (review.archivedAt && review.agent)
                  retiredAgents.add(review.agent);
              }
            } catch (error) {
              if (deps.skipIfBusy && error instanceof LockBusyError)
                throw error;
              trouble(
                review,
                `REVIEW ACTION: could not reconcile ${review.reviewer} ${reviewTarget(review)}`,
              );
            }
          });
        }
      } finally {
        for (const review of rows)
          if (
            (review.status === 'failed' && !wasFailed.has(review.id)) ||
            settledLost.has(review.id)
          )
            tellLost(review);
      }

      // A runtime whose turns its own supervisor runs (the standalone one):
      // with that down, every review session waits for a turn that never
      // comes, still listed as `running` and holding its slot, so the pass
      // says so and starts none until it runs again.
      const supervisor = runtime.supervisor?.();
      const waitingOnSupervisor =
        supervisor && !supervisor.alive
          ? rows.filter(
              (row) =>
                !row.archivedAt &&
                (row.status === 'queued' ||
                  row.status === 'starting' ||
                  row.status === 'active') &&
                !row.proofPlan,
            )
          : [];
      // Since when the passes have found it down, kept while it stays down.
      let supervisorDown: string | undefined;
      if (waitingOnSupervisor.length) {
        const now = deps.now();
        supervisorDown = dispatch.supervisorDown ?? now.toISOString();
        // A supervisor launchd is restarting (a new app release) is down for
        // seconds: only one that stays down is trouble.
        if (
          now.getTime() - Date.parse(supervisorDown) >= SUPERVISOR_DOWN_GRACE &&
          !(
            now.getTime() -
              Date.parse(dispatch.supervisorTroubleLoggedAt ?? '') <
            TROUBLE_REPEAT
          )
        ) {
          dispatch.supervisorTroubleLoggedAt = now.toISOString();
          const queued = waitingOnSupervisor.filter(
            (row) => row.status === 'queued',
          ).length;
          const sessions = waitingOnSupervisor.length - queued;
          deps.out(
            `REVIEW ACTION: the standalone supervisor is not running (${supervisor!.detail}), first found down at ${supervisorDown}: ${sessions} review session(s) wait for a turn and ${queued} queued review(s) wait to start, and none starts until it runs (agents/install.sh on; its log is agents.log)`,
          );
        }
      }

      const reviewLimits = deps.reviewLimits ?? REVIEW_SESSION_LIMITS;
      const caps = deps.projectCaps ?? projectCapsOf(process.env);
      let liveListed = listed.filter((agent) => !retiredAgents.has(agent.id));
      const pendingLaunches = () =>
        caps.installation !== undefined
          ? readPendingLaunches(deps.paths, deps.now().getTime())
          : [];
      // Re-list Paseo immediately before each launch when an installation cap
      // is configured, failing closed if the listing cannot be read, and record
      // each launch under `installation-launch.lock` so Paseo listing lag
      // cannot cause overshoot across sibling projects.
      const capGuard: ReviewCapGuard | undefined =
        caps.installation !== undefined
          ? {
              check: (startingId) => {
                let fresh: Agent[];
                try {
                  fresh = listAgents(runtime);
                } catch {
                  deps.out(
                    `REVIEW ACTION: could not check installation session cap before starting review ${startingId}`,
                  );
                  return 'unreadable';
                }
                liveListed = fresh.filter(
                  (agent) => !retiredAgents.has(agent.id),
                );
                const stored = withReviews(
                  deps.paths,
                  (currentRows) => currentRows,
                  queueLock,
                );
                return installationBlocked(
                  liveListed,
                  stored.filter((one) => one.id !== startingId),
                  caps,
                  pendingLaunches(),
                  retiredAgents,
                );
              },
              recordLaunch: (agentId, role) => {
                try {
                  const now = deps.now();
                  recordPendingLaunch(
                    deps.paths,
                    {
                      ...(agentId ? { id: agentId } : {}),
                      kind: 'review',
                      team: TASK_PROJECT.team,
                      role,
                      at: now.toISOString(),
                    },
                    liveListed,
                    now.getTime(),
                  );
                } catch {
                  // The session has already started; keep going with Paseo's listing.
                }
              },
            }
          : undefined;

      const noRoom: Reviewer[] = [];
      const resets: Partial<Record<Reviewer, string>> = {};
      const noHost: Reviewer[] = [];
      let placement: ReturnType<typeof sessionHosts>;
      // The roles whose queued reviews wait on a full set of slots, so the
      // queued-review notice reads the wait as this pass saw it.
      const full: Reviewer[] = [];
      const atInstallationCap: Reviewer[] = [];
      let installationCap: InstallationCapWait | undefined;
      let launchLockUnavailable = false;
      for (const reviewer of ['g5', 'g6'] as const) {
        if (launchLockUnavailable || supervisorDown) break;
        const currentRows = step('read review queue', () =>
          withReviews(deps.paths, (stored) => stored, queueLock),
        );
        const remaining =
          reviewLimits[reviewer] -
          currentRows.filter(
            (row) => row.reviewer === reviewer && occupiesSlot(row),
          ).length;
        const queued = currentRows.filter(
          (row) => row.reviewer === reviewer && row.status === 'queued',
        );
        if (!queued.length) continue;
        if (remaining <= 0) {
          full.push(reviewer);
          continue;
        }
        const preBlocked = installationBlocked(
          liveListed,
          currentRows,
          caps,
          pendingLaunches(),
          retiredAgents,
        );
        if (preBlocked) {
          atInstallationCap.push(reviewer);
          installationCap = preBlocked;
          continue;
        }
        const label = REVIEW_ROLES[reviewer].label;
        placement ??= sessionHosts(
          runtime,
          liveListed,
          sharedRoot(deps.paths),
          deps.now(),
        );
        const pickRole = () =>
          router().route(label, 0, undefined, placement?.accepts);
        const waitForRoom = (choice: ReturnType<typeof pickRole>) => {
          // Route once without host capacity to distinguish a quota wait.
          const capacity =
            placement &&
            router().route(label, 0, undefined, placement.supports);
          const blocked = capacity?.entry && capacity.room ? noHost : noRoom;
          if (blocked === noRoom) {
            const until = nextReset((capacity ?? choice)?.candidates ?? []);
            if (until) resets[reviewer] = until;
          }
          if (!blocked.includes(reviewer)) blocked.push(reviewer);
        };
        const pick = pickRole();
        if (!pick?.entry || !pick.room) {
          waitForRoom(pick);
          continue;
        }
        const due = startOrder(
          queued.filter(
            (row) => !(Date.parse(row.retryAt ?? '') > deps.now().getTime()),
          ),
          urgency,
        );
        // A superseded request is marked stale without launching, so it must not
        // use up one of the `remaining` launches: keep picking until that many
        // reviews have started or the due rows run out.
        let slots = remaining;
        for (const review of due) {
          if (slots <= 0) break;
          const loopBlocked = installationBlocked(
            liveListed,
            currentRows,
            caps,
            pendingLaunches(),
            retiredAgents,
          );
          if (loopBlocked) {
            atInstallationCap.push(reviewer);
            installationCap = loopBlocked;
            break;
          }
          let failed = false;
          try {
            // The account's exclusion is the same for every row behind this one.
            // Each launch takes its own route: the one before it moved the
            // role's choice and its account's share of headroom.
            let route = pickRole();
            let destination: SessionDestination | undefined;
            // A failed greeting removes at least one host for this pass.
            // Reroute this same head while another account can still run it.
            while (placement && route?.entry && route.room) {
              destination = placement.place(route.entry.provider);
              if (destination) break;
              route = pickRole();
            }
            if (!route?.entry || !route.room) {
              waitForRoom(route);
              break;
            }
            const started = step(`start review ${review.id}`, () =>
              startReview(
                deps,
                review,
                route.entry,
                editReview,
                capGuard,
                destination,
              ),
            );
            if (
              destination &&
              (started.outcome === 'launched' ||
                started.outcome === 'unconfirmed')
            )
              destination.slot.free--;
            if (started.outcome === 'held') break;
            if (
              started.outcome === 'busy' ||
              started.outcome === 'lock-error'
            ) {
              launchLockUnavailable = true;
              break;
            }
            if (started.outcome === 'capped') {
              atInstallationCap.push(reviewer);
              installationCap = started.wait;
              break;
            }
            if (started.outcome === 'refused') tellLost(review);
            if (started.outcome === 'launched')
              routed.push(router().started(label, route, 'collector:reviews'));
          } catch (error) {
            if (deps.skipIfBusy && error instanceof LockBusyError) throw error;
            failed = true;
            // Only a start that never began: a 'starting' row counted its
            // launch and is reconciled above. A start that keeps failing is
            // given up once it has failed LAUNCH_ATTEMPTS times over more
            // than an hour, however it fails, so a shared outage only delays it.
            const now = deps.now();
            const ended =
              review.status === 'queued' &&
              editReview(review, (current, save) => {
                if (current.status !== 'queued') return false;
                current.startFailures = (current.startFailures ?? 0) + 1;
                current.failingSince ??= now.toISOString();
                if (
                  current.startFailures < LAUNCH_ATTEMPTS ||
                  now.getTime() - Date.parse(current.failingSince) <
                    REVIEW_START_GIVE_UP_MS
                ) {
                  current.retryAt = new Date(
                    now.getTime() + START_RETRY,
                  ).toISOString();
                } else {
                  delete current.retryAt;
                  current.status = 'failed';
                  current.unstarted = 'start-failed';
                  current.finishedAt = now.toISOString();
                }
                save();
                return current.status === 'failed';
              });
            deps.out(
              `REVIEW ACTION: could not start ${reviewer} ${reviewTarget(review)} at ${review.head} (${startError(error)})${
                ended
                  ? `; gave up after ${review.startFailures} failed starts since ${review.failingSince}`
                  : ''
              }`,
            );
            if (ended) tellLost(review);
          }
          // A start that began, or that failed on a read, uses one of the
          // launches (a failing GitHub or Paseo call is not retried for every row
          // in one pass); a superseded row used none.
          if (failed || occupiesSlot(review)) slots -= 1;
        }
        if (slots <= 0 && due.some((review) => review.status === 'queued'))
          full.push(reviewer);
      }
      step('save dispatch', () =>
        writeDispatch(deps.paths, {
          ...baseDispatch(),
          noRoom,
          ...(Object.keys(resets).length ? { resets } : {}),
          ...(noHost.length ? { noHost } : {}),
          ...(full.length ? { full } : {}),
          ...(atInstallationCap.length && installationCap
            ? { atInstallationCap, installationCap }
            : {}),
          ...(supervisorDown ? { supervisorDown } : {}),
        }),
      );
    } catch (error) {
      if (deps.skipIfBusy && error instanceof LockBusyError) {
        deps.out('busy: review queue lock is held; skipped dispatch pass');
        return;
      }
      throw error;
    }
  };
  ensureRoot(deps.paths);
  try {
    withLock(
      join(deps.paths.root, 'review-dispatch.lock'),
      dispatchPass,
      deps.skipIfBusy ? { timeoutMs: 0 } : { timeoutMs: REVIEW_LOCK_WAIT },
    );
  } catch (error) {
    if (entered || !deps.skipIfBusy || !(error instanceof LockBusyError))
      throw error;
  } finally {
    const cleanupUntil = Date.now() + 90_000;
    for (const [index, review] of retired.entries()) {
      if (Date.now() >= cleanupUntil) {
        deps.out(
          `review cleanup time exhausted: deferred ${retired.length - index} to the hourly sweep`,
        );
        break;
      }
      retiredFolder(
        {
          home: sharedRoot(deps.paths),
          root: deps.scratch,
          run: deps.run,
          out: deps.out,
          active: [],
          check: {
            uid: process.getuid!(),
            home: homedir(),
            repo: productWorktreeRepository(),
            protectedRepos: [PRODUCT_DIR],
          },
          authorize: (name, host) => {
            const program = deps.reviewProgram ?? programDirectory();
            if (!program) return false;
            const runtime = reviewRuntime(deps);
            const formsOf = (cwd: string) => (host ? [cwd] : folderForms(cwd));
            const path = host
              ? join(runtime.reviewHost?.(host)?.scratch ?? '', name)
              : join(deps.scratch, name);
            if (!path.startsWith('/')) return false;
            const roots = formsOf(path);
            const owns = (entry: { cwd?: string; host?: string }) =>
              hostOf(entry) === (host ?? LOCAL_HOST) &&
              !!entry.cwd &&
              formsOf(entry.cwd).some((cwd) =>
                roots.some((root) => occupies(cwd, root)),
              );
            const latest = readReviews(deps.paths).filter(
              (one) => one.id === review.id,
            );
            if (
              latest.length !== 1 ||
              !finishedReview(latest[0]!, host) ||
              latest[0]?.agent !== review.agent ||
              latest[0]?.workspace !== review.workspace ||
              latest[0]?.head !== review.head ||
              latest[0]?.verdict?.id !== review.verdict?.id
            )
              return false;
            return (
              !names(currentHandovers(program, deps.paths.root), name) &&
              !runtime
                .list({ global: true, requireReadable: true })
                .some(
                  (one) =>
                    one.status !== 'closed' &&
                    (owns(one) ||
                      (!!review.workspace &&
                        one.workspaceId === review.workspace &&
                        hostOf(one) === (host ?? LOCAL_HOST))),
                ) &&
              !workspaces(runtime).some(owns)
            );
          },
          repositories: new Set([review.repo.toLowerCase()]),
          reviewHost: (name) => reviewRuntime(deps).reviewHost?.(name),
        },
        review,
        cleanupUntil,
      );
    }
    for (const draft of routed)
      try {
        step('record route', () =>
          record(deps.paths, () => draft, { now: deps.now }),
        );
      } catch {
        // The review has started: a lost route event only shortens its
        // role's hold on the account.
        deps.out(
          `REVIEW ACTION: could not record the route of ${draft.subject}`,
        );
      }
  }
}

/**
 * The review job's pass (recycle/reviews-tick.sh): dispatch only, so a freed
 * slot is used within the job's interval. It reads the account limits and
 * writes none; the recycle pass keeps them, and dispatches when this is down.
 */
export function dispatchReviews(
  deps: Omit<
    Deps,
    | 'mode'
    | 'accounts'
    | 'usage'
    | 'inactiveRoles'
    | 'source'
    | 'skipIfBusy'
    | 'retryLimits'
  > & { seenLimits: () => SeenLimit[] },
) {
  const steps = deps.steps ?? untimedSteps;
  const step = <T>(name: string, body: () => T) =>
    steps.during(name, STEP_LIMIT, body);
  if (!step('read review switch', () => reviewsEnabled(deps.paths))) return;
  if (!step('read seat state', () => readSeatState(deps.paths.root))) {
    deps.out('DOUBT: private factory seat state must be initialized');
    return;
  }
  // Reading every session's limits costs too much for a pass with no request.
  const waiting = step('read review queue', () =>
    readReviews(deps.paths).some((row) => row.status === 'queued'),
  );
  const now = deps.now();
  const shared = sharedRoot(deps.paths);
  let limits: SeenLimit[] | undefined;
  const readLimits = () =>
    (limits ??= step('read session limits', () => deps.seenLimits()));
  tickReviews({
    ...deps,
    mode: 'on',
    source: 'job',
    skipIfBusy: true,
    retryLimits: readLimits,
    accounts: step('read accounts', () =>
      mergeAccounts(
        readAccounts(shared),
        waiting ? readLimits() : [],
        now,
        readCleared(shared),
      ),
    ),
    usage: step('read usage', () => readUsage(shared, now)),
    inactiveRoles: step('read stopped roles', () =>
      inactiveCapacityRoles(readStoppedRoles(deps.paths.root), true),
    ),
  });
}
