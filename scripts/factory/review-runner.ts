import { lstatSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  accountExclusion,
  accountOf,
  inactiveCapacityRoles,
  mergeAccounts,
  readAccounts,
  type Accounts,
  type Entry,
  type Routes,
} from './capacity.ts';
import { issueCommentsRest } from './collectors/github.ts';
import type { SeenLimit } from './limit-resume.ts';
import { LockBusyError } from './lock.ts';
import { sharedRoot, type Paths } from './log.ts';
import { Router } from './router.ts';
import { current, record, type Draft } from './state.ts';
import { readUsageHistory } from './usage.ts';
import { PRODUCT, REVIEW_ROLES, TASK_PROJECT } from './project.ts';
import { earlierVerdicts } from './review-findings.ts';
import { reviewerLogin } from './review-gates-owed.ts';
import { reviewPrompt } from './review-prompt.ts';
import {
  readDispatch,
  writeDispatch,
  type DispatchSource,
} from './review-dispatch.ts';
import {
  currentProofPlan,
  getReviewPull,
  MAX_REVIEWS_PER_ROLE,
  occupiesSlot,
  readReviews,
  REVIEW_LABEL,
  REVIEW_VERDICT_GRACE,
  reviewTarget,
  reviewsEnabled,
  sameHeadRepo,
  SHA,
  UUID,
  withReviews,
  WORKSPACE,
  type ReviewRequest,
} from './review-request.ts';
import { json, type Runner } from './runner.ts';
import { ensureScratchRoot } from './scratch.ts';
import { readSeatState, readStoppedRoles } from './seat-state.ts';
import { readUsage, type UsageReadings } from './usage.ts';

interface Agent {
  id: string;
  status: string;
  workspaceId?: string;
  labels?: Record<string, string>;
}

interface Workspace {
  workspaceId: string;
  cwd: string;
}

interface Deps {
  paths: Paths;
  run: Runner;
  now: () => Date;
  scratch: string;
  mode: 'dry' | 'on';
  routes: Routes;
  accounts: Accounts;
  usage: UsageReadings;
  inactiveRoles?: ReadonlySet<string>;
  /** The tick's router (router.ts); without one, the pass makes its own from the factory home. */
  router?: Router;
  /** Who runs this pass: the recycle pass unless it is the review job's. */
  source?: DispatchSource;
  /** Return at once when another pass or a request holds the review state. */
  skipIfBusy?: boolean;
  out: (line: string) => void;
  /** A request that will get no verdict: whoever waits for it is told. */
  lost?: (review: ReviewRequest) => void;
}

const TURN_GRACE = 15 * 60_000;
/** How long a session has to stay between turns to count as ended. */
const SETTLED_FOR = 10 * 60_000;
/** How often a session that stays unreconcilable is named again. */
const TROUBLE_REPEAT = 60 * 60_000;
const LAUNCH_ATTEMPTS = 3;
const START_RETRY = 5 * 60_000;

const occupant = (agent: Agent, review: ReviewRequest) =>
  agent.labels?.team === TASK_PROJECT.team &&
  agent.labels?.role === REVIEW_ROLES[review.reviewer].label &&
  agent.labels?.[REVIEW_LABEL] === review.id &&
  agent.workspaceId === review.workspace &&
  UUID.test(agent.id);

const workspaces = (run: Runner) =>
  json<Workspace[]>(run, 'paseo', [
    'workspace',
    'ls',
    '--background',
    '--json',
  ]);

function openWorkspace(
  deps: Deps,
  cwd: string,
  title: string,
): string | undefined {
  try {
    mkdirSync(cwd, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const dir = lstatSync(cwd);
  if (!dir.isDirectory() || dir.uid !== process.getuid!() || dir.mode & 0o077)
    return;
  const known = workspaces(deps.run).filter((one) => one.cwd === cwd);
  if (known.length > 1)
    throw new Error('More than one review workspace uses the same folder');
  const workspace =
    known[0] ??
    json<Workspace>(deps.run, 'paseo', [
      'workspace',
      'create',
      '--isolation',
      'local',
      '--path',
      cwd,
      '--project',
      PRODUCT.paseoProjectId,
      '--title',
      title,
      '--json',
    ]);
  return WORKSPACE.test(workspace.workspaceId) && workspace.cwd === cwd
    ? workspace.workspaceId
    : undefined;
}

/**
 * What a start did with its row: `launched` took a review slot, `stale` marked
 * a superseded request without launching, `held` put the row back for the next
 * pass (the account has no room), `unconfirmed` left it for reconciliation.
 * The caller counts slots from the row itself, so only `held` changes its loop.
 */
type StartOutcome = 'launched' | 'stale' | 'held' | 'unconfirmed';

function startReview(
  deps: Deps,
  review: ReviewRequest,
  entry: Entry,
  save: () => void,
): StartOutcome {
  const pull = getReviewPull(deps.run, review);
  const head = pull.head?.sha;
  if (
    pull.state === 'closed' ||
    !sameHeadRepo(review.repo, pull) ||
    !currentProofPlan(review, pull) ||
    (head && SHA.test(head) && head !== review.head)
  ) {
    review.status = 'stale';
    save();
    return 'stale';
  }
  if (pull.state !== 'open' || head !== review.head)
    throw new Error('Unreadable review head');

  const earlier = earlierVerdicts(
    issueCommentsRest(deps.run, review.number, review.repo),
    review,
    reviewerLogin(review.repo),
  );
  const prompt = reviewPrompt(deps.run, review, pull, earlier);
  review.round = earlier.length + 1;
  const root = ensureScratchRoot(deps.scratch, {
    uid: process.getuid!(),
    home: homedir(),
  });
  if ('refused' in root)
    throw new Error('The review scratch root could not be opened');
  const cwd = join(root.root, `review-${review.id}`);
  const title = `${TASK_PROJECT.prefix.toUpperCase()} ${review.reviewer.toUpperCase()} ${reviewTarget(review)}${review.proofPlan ? ' proof plan' : ''}`;

  review.status = 'starting';
  review.attempts += 1;
  review.startedAt = deps.now().toISOString();
  save();
  const workspace = review.workspace ?? openWorkspace(deps, cwd, title);
  if (!workspace) throw new Error('The review workspace could not be opened');
  review.workspace = workspace;
  save();
  const latest = getReviewPull(deps.run, review);
  if (
    latest.state === 'closed' ||
    !sameHeadRepo(review.repo, latest) ||
    !currentProofPlan(review, latest) ||
    (latest.head?.sha && latest.head.sha !== review.head)
  ) {
    review.status = 'stale';
    save();
    return 'stale';
  }
  if (latest.state !== 'open' || latest.head?.sha !== review.head)
    return 'unconfirmed';
  const role = REVIEW_ROLES[review.reviewer].label;
  if (
    accountExclusion(
      accountOf(entry.provider, entry.model),
      role,
      deps.now(),
      inactiveCapacityRoles(readStoppedRoles(deps.paths.root), true),
    )
  ) {
    review.status = 'queued';
    review.attempts -= 1;
    delete review.startedAt;
    save();
    return 'held';
  }
  const env = { ...process.env };
  delete env.PASEO_AGENT_ID;
  const started = deps.run(
    'paseo',
    [
      'run',
      '--no-wait',
      '--title',
      title,
      '--provider',
      `${entry.provider}/${entry.model}`,
      '--thinking',
      entry.thinking,
      '--mode',
      entry.mode,
      '--workspace',
      workspace,
      '--label',
      `team=${TASK_PROJECT.team}`,
      '--label',
      `role=${role}`,
      '--label',
      `${REVIEW_LABEL}=${review.id}`,
      '--env',
      `FACTORY_AGENT_ROLE=${review.reviewer}`,
      '--env',
      `FACTORY_SCRATCH=${root.root}`,
      '--env',
      `FACTORY_HOME=${deps.paths.root}`,
      ...(process.env.FACTORY_PROJECT_ID
        ? ['--env', `FACTORY_PROJECT_ID=${process.env.FACTORY_PROJECT_ID}`]
        : []),
      '--json',
      prompt,
    ],
    { env },
  );
  // If the response was lost, the next pass adopts the agent by its unique label and workspace.
  if (started.code !== 0) return 'unconfirmed';
  const result = JSON.parse(started.stdout) as {
    id?: string;
    agentId?: string;
    Id?: string;
  };
  const agent = result.agentId ?? result.id ?? result.Id;
  if (!agent || !UUID.test(agent)) return 'unconfirmed';
  review.agent = agent;
  review.status = 'active';
  save();
  deps.out(
    `review started: ${review.reviewer} ${reviewTarget(review)} at ${review.head}`,
  );
  return 'launched';
}

interface InspectedReview {
  Id?: string;
  Archived?: boolean;
  CreatedAt?: string;
  Model?: string;
  LastUsage?: { CostUsd?: number };
}

function retireReview(
  deps: Deps,
  review: ReviewRequest,
  agent: Agent | undefined,
  listed: Agent[],
  save: () => void,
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
  let known: Workspace | undefined;
  if (workspace) {
    if (
      listed.some(
        (one) => one.workspaceId === workspace && one.id !== review.agent,
      )
    )
      return;
    known = workspaces(deps.run).find((one) => one.workspaceId === workspace);
    if (known && known.cwd !== join(deps.scratch, `review-${review.id}`))
      return;
  }
  if (review.agent) {
    const inspected = json<InspectedReview>(deps.run, 'paseo', [
      'inspect',
      review.agent,
      '--json',
    ]);
    if (
      inspected.Id !== review.agent ||
      typeof inspected.Archived !== 'boolean'
    )
      return;
    if (!inspected.Archived && !agent) return;
    const amount = inspected.LastUsage?.CostUsd;
    if (
      !review.cost &&
      typeof amount === 'number' &&
      Number.isFinite(amount) &&
      amount > 0
    ) {
      review.cost = {
        amount,
        at: now,
        model: inspected.Model ?? 'unknown',
        created: inspected.CreatedAt ?? review.startedAt ?? now,
      };
      save();
    }
    if (
      !inspected.Archived &&
      deps.run('paseo', [
        'archive',
        review.agent,
        ...(force ? ['--force'] : []),
      ]).code !== 0
    )
      return;
  }
  if (
    known &&
    deps.run('paseo', ['workspace', 'archive', known.workspaceId]).code !== 0
  )
    return;
  review.archivedAt = now;
  save();
}

export function tickReviews(deps: Deps) {
  if (!reviewsEnabled(deps.paths)) return;
  if (deps.mode === 'dry') {
    deps.out('dry: review sessions are driven by the next live recycle pass');
    return;
  }
  // The router is made only when a review is to start: it reads the usage
  // history and the fold.
  let made = deps.router;
  const router = () =>
    (made ??= new Router({
      routes: deps.routes,
      accounts: deps.accounts,
      usage: deps.usage,
      history: readUsageHistory(sharedRoot(deps.paths), deps.now()),
      now: deps.now(),
      inactiveRoles: deps.inactiveRoles,
      state: current(deps.paths),
    }));
  /** The `route:` events of the reviews started, written once the review state is let go. */
  const routed: Draft[] = [];
  const dispatchPass = (rows: ReviewRequest[], save: () => void) => {
    /** Passes are seconds apart: trouble with one review is not said by each. */
    const trouble = (review: ReviewRequest, line: string) => {
      const now = deps.now();
      if (
        now.getTime() - Date.parse(review.troubleLoggedAt ?? '') <
        TROUBLE_REPEAT
      )
        return;
      deps.out(line);
      review.troubleLoggedAt = now.toISOString();
      save();
    };
    const source = deps.source ?? 'recycle';
    // Recorded only when the pass gets through: one that cannot list the
    // sessions must not read as a working dispatcher in `crewmill status`.
    const dispatch = {
      ...readDispatch(deps.paths),
      [source]: deps.now().toISOString(),
    };
    if (rows.every((row) => row.archivedAt)) {
      writeDispatch(deps.paths, { ...dispatch, noRoom: [] });
      return;
    }
    const listed = json<Agent[]>(deps.run, 'paseo', [
      'ls',
      '--json',
      '--background',
    ]);
    if (!Array.isArray(listed))
      throw new Error('Unreadable review session listing');
    const failed = new Set(rows.filter((row) => row.status === 'failed'));
    for (const review of rows) {
      if (review.archivedAt || review.status === 'queued') continue;
      const matches = listed.filter((agent) => occupant(agent, review));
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
        continue;
      }
      const agent = matches[0];
      try {
        if (review.status === 'starting') {
          if (agent) {
            review.agent = agent.id;
            review.status = 'active';
          } else {
            if (
              deps.now().getTime() - Date.parse(review.startedAt ?? '') <
              TURN_GRACE
            )
              continue;
            const known = workspaces(deps.run).find(
              (one) => one.cwd === join(deps.scratch, `review-${review.id}`),
            );
            if (known && WORKSPACE.test(known.workspaceId))
              review.workspace = known.workspaceId;
            review.status =
              review.attempts < LAUNCH_ATTEMPTS ? 'queued' : 'failed';
          }
          save();
        }
        const settled =
          agent?.status === 'idle' ||
          agent?.status === 'closed' ||
          agent?.status === 'error';
        // A settled session may only be between turns, waiting for work of its
        // own: it has ended when it stays so. An archived one has ended.
        if (review.status === 'active' && agent) {
          if (settled && !review.settledAt) {
            review.settledAt = deps.now().toISOString();
            save();
          } else if (!settled && review.settledAt) {
            delete review.settledAt;
            save();
          }
        }
        const past = (since: string | undefined, span: number) =>
          deps.now().getTime() - Date.parse(since ?? '') >= span;
        const archived = () => {
          if (agent || !review.agent) return false;
          const inspected = json<InspectedReview>(deps.run, 'paseo', [
            'inspect',
            review.agent,
            '--json',
          ]);
          return inspected.Id === review.agent && inspected.Archived === true;
        };
        if (
          review.status === 'active' &&
          ((settled &&
            past(review.startedAt, TURN_GRACE) &&
            past(review.settledAt, SETTLED_FOR)) ||
            archived())
        ) {
          review.status = 'failed';
          save();
          deps.out(
            `REVIEW ACTION: ${review.reviewer} ${reviewTarget(review)} ended without a verdict; request it again`,
          );
        }
        if (['finished', 'stale', 'failed'].includes(review.status))
          retireReview(deps, review, agent, listed, save);
      } catch {
        trouble(
          review,
          `REVIEW ACTION: could not reconcile ${review.reviewer} ${reviewTarget(review)}`,
        );
      }
    }

    for (const review of rows) {
      if (review.status !== 'failed' || failed.has(review)) continue;
      try {
        deps.lost?.(review);
      } catch {
        deps.out(
          `REVIEW ACTION: could not tell the builder about ${review.reviewer} ${reviewTarget(review)}`,
        );
      }
    }

    const noRoom: ('g5' | 'g6')[] = [];
    for (const reviewer of ['g5', 'g6'] as const) {
      const remaining =
        MAX_REVIEWS_PER_ROLE -
        rows.filter((row) => row.reviewer === reviewer && occupiesSlot(row))
          .length;
      const queued = rows.filter(
        (row) => row.reviewer === reviewer && row.status === 'queued',
      );
      if (remaining <= 0 || !queued.length) continue;
      const label = REVIEW_ROLES[reviewer].label;
      const pick = router().route(label);
      if (!pick?.entry || !pick.room) {
        noRoom.push(reviewer);
        continue;
      }
      const due = queued.filter(
        (row) => !(Date.parse(row.retryAt ?? '') > deps.now().getTime()),
      );
      // A superseded request is marked stale without launching, so it must not
      // use up one of the `remaining` launches: keep picking until that many
      // reviews have started or the due rows run out.
      let slots = remaining;
      for (const review of due) {
        if (slots <= 0) break;
        delete review.retryAt;
        let failed = false;
        try {
          // The account's exclusion is the same for every row behind this one.
          // Each launch takes its own route: the one before it moved the
          // role's choice and its account's share of headroom.
          const route = router().route(label);
          if (!route?.entry || !route.room) break;
          const outcome = startReview(deps, review, route.entry, save);
          if (outcome === 'held') break;
          if (outcome === 'launched')
            routed.push(router().started(label, route, 'collector:reviews'));
        } catch {
          failed = true;
          // Only a start that never began: a 'starting' row is reconciled above.
          if (review.status === 'queued') {
            review.retryAt = new Date(
              deps.now().getTime() + START_RETRY,
            ).toISOString();
            save();
          }
          deps.out(
            `REVIEW ACTION: could not start ${reviewer} ${reviewTarget(review)} at ${review.head}`,
          );
        }
        // A start that began, or that failed on a read, uses one of the
        // launches (a failing GitHub or Paseo call is not retried for every row
        // in one pass); a superseded row used none.
        if (failed || occupiesSlot(review)) slots -= 1;
      }
    }
    writeDispatch(deps.paths, { ...dispatch, noRoom });
  };
  try {
    withReviews(
      deps.paths,
      dispatchPass,
      deps.skipIfBusy ? { timeoutMs: 0 } : undefined,
    );
  } catch (error) {
    if (!deps.skipIfBusy || !(error instanceof LockBusyError)) throw error;
  } finally {
    for (const draft of routed)
      try {
        record(deps.paths, () => draft, { now: deps.now });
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
    'mode' | 'accounts' | 'usage' | 'inactiveRoles' | 'source' | 'skipIfBusy'
  > & { seenLimits: () => SeenLimit[] },
) {
  if (!reviewsEnabled(deps.paths)) return;
  if (!readSeatState(deps.paths.root)) {
    deps.out('DOUBT: private factory seat state must be initialized');
    return;
  }
  // Reading every session's limits costs too much for a pass with no request.
  const waiting = readReviews(deps.paths).some(
    (row) => row.status === 'queued',
  );
  const now = deps.now();
  const shared = sharedRoot(deps.paths);
  tickReviews({
    ...deps,
    mode: 'on',
    source: 'job',
    skipIfBusy: true,
    accounts: mergeAccounts(
      readAccounts(shared),
      waiting ? deps.seenLimits() : [],
      now,
    ),
    usage: readUsage(shared, now),
    inactiveRoles: inactiveCapacityRoles(
      readStoppedRoles(deps.paths.root),
      true,
    ),
  });
}
