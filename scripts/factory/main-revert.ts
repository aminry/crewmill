// The main-push watch's fallback. Every GitHub write targets a reviewable PR.
import { foreignHead, ownerReadable } from './pr-owner-markers.ts';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hitItsLimit,
  isNoVerdict,
  isRollUp,
  lostRunner,
  mayHaveHitItsLimit,
} from './ci-jobs.ts';
import { rateProblem } from './github-reads.ts';
import { jobLog } from './job-log.ts';
import { withLock } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import { issueComments, landingOwner, namedBuilder } from './mergify-landed.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import { pushRevert } from './main-revert-git.ts';
import { failingTests, matchFlake, type FlakyIssue } from './red-report.ts';
import { guardedPaths, needsG6 } from './project-input.ts';
import {
  FACTORY,
  GITHUB_ACTIONS_APP_ID,
  ownerMarker,
  ownerOf,
  PRODUCT,
  REVIEW_POLICY,
  TASK_PROJECT,
} from './project.ts';
import { isQueueCommand, submitQueueCommand } from './queue-command.ts';
import { taskStore } from './task-store/index.ts';
import {
  productPolicyGates,
  REVIEW_GATE_FILE_LIMIT,
  type CompiledReviewPolicy,
} from './review-policy.ts';
import { json, type Runner } from './runner.ts';
import type { MainPushFailure } from './watch-operations.ts';

const WAIT_MS = 15 * 60_000;
export const SAFETY_REVERT_WAIT_MINUTES = 60;
const SHA = /^[0-9a-f]{40}$/;
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const LABELS = [PRODUCT.labels.trainPriority, PRODUCT.labels.noTask];
const MAX_JOBS = 10;
const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

interface Pull {
  number: number;
  title: string;
  body: string | null;
  state: string;
  draft: boolean;
  head: { ref: string; sha: string; repo?: { full_name: string } };
  base: { ref: string };
  labels: { name: string }[];
  user?: { login: string };
  updated_at?: string;
  merged_at?: string | null;
  merged_by?: { login: string };
  merge_commit_sha?: string;
}

/**
 * How the queue engine accounts for a merged pull request. It asks with
 * `inspect`, since an engine may tell its own landing only from GitHub's
 * record of the queue (`github`), not from who merged it.
 */
function landedStatus(run: Runner, landing: Pull) {
  return productQueueEngine(run).status(
    {
      repo: PRODUCT.repo,
      number: landing.number,
      merged: Boolean(landing.merged_at),
      mergedBy: landing.merged_by?.login ?? null,
      mergeCommitSha: landing.merge_commit_sha ?? null,
      mergedAt: landing.merged_at ?? null,
    },
    { inspect: true },
  );
}

interface State {
  since: number;
  ownerTold?: boolean;
  head?: string;
  opened?: number;
  g6?: boolean;
  culpritCommented?: boolean;
  conflictTold?: boolean;
  reviewersTold?: string[];
  queued?: boolean;
  diagnosis?: Exclude<Diagnosis, 'unclassified'>;
}

export interface AttributedLanding {
  runId: number;
  sha: string;
  pull: number;
  /** When attribution was verified and the 60-minute window started. */
  since: number;
  /** When the failing full safety-net run was created (ms since epoch). */
  redAt?: number;
  /** Short labels of the failing tests attributed to this landing. */
  tests: string[];
}

export interface SafetyRevertDeps {
  paths: Paths;
  scratch: string;
  now: Date;
  landing: AttributedLanding;
  run: Runner;
  /** Whether a later green full run has already covered this landing. */
  passedLater: boolean;
  /** The role of a pull request's owner session (sessionOwner in mergify-landed.ts). */
  owner: (number: number, pull: object) => string | null;
  notify: Notify;
  /** Optional overrides for tests. */
  push?: typeof pushRevert;
  isGuarded?: (paths: string[]) => boolean;
}

export interface SafetyRevertResult {
  done: boolean;
  lines: string[];
}

type Notify = (
  role: string,
  message: string,
  session?: string,
) => boolean | 'absent';

interface Deps {
  paths: Paths;
  scratch: string;
  now: Date;
  failure: MainPushFailure;
  run: Runner;
  /** The role of a pull request's owner session (sessionOwner in mergify-landed.ts). */
  owner: (number: number, pull: object) => string | null;
  notify: Notify;
}

const REMEMBERED = 20;

function readStates(file: string): Record<string, State> {
  try {
    const states = JSON.parse(readFileSync(file, 'utf8')) as Record<
      string,
      State
    >;
    return Object.fromEntries(
      Object.entries(states).filter(([, state]) =>
        Number.isFinite(state?.since),
      ),
    );
  } catch {
    // Give the builder a full response window if state was lost.
    return {};
  }
}

type Read = <T>(path: string) => T;
type Diagnosis =
  'regression' | 'infrastructure' | 'known-flake' | 'unclassified';

export function classify(
  read: Read,
  run: Runner,
  failure: Pick<MainPushFailure, 'conclusion' | 'databaseId'>,
): Diagnosis {
  if (failure.conclusion === 'startup_failure') return 'infrastructure';
  const { jobs, total_count: total } = read<{
    total_count: number;
    jobs: {
      id: number;
      status: string;
      name: string;
      conclusion: string;
      started_at: string | null;
      completed_at: string | null;
      steps: Parameters<typeof lostRunner>[0]['steps'];
    }[];
  }>(`actions/runs/${failure.databaseId}/jobs?filter=latest&per_page=100`);
  if (jobs.length !== total) return 'unclassified';
  const tests = new Set<string>();
  const failed = jobs.filter(
    (job) =>
      !isNoVerdict(job.name) &&
      !isRollUp(job.name) &&
      ['failure', 'startup_failure', 'timed_out', 'cancelled'].includes(
        job.conclusion,
      ),
  );
  if (!failed.length || failed.length > MAX_JOBS) return 'unclassified';
  let actionable = false;
  for (const job of failed) {
    if (!isNumber(job.id) || !Array.isArray(job.steps)) return 'unclassified';
    if (job.conclusion === 'cancelled') {
      if (!mayHaveHitItsLimit(job.started_at, job.completed_at)) continue;
      if (!hitItsLimit(run, PRODUCT.repo, job.id)) continue;
    }
    if (job.conclusion === 'startup_failure' || lostRunner(job))
      return 'infrastructure';
    if (job.conclusion !== 'failure') return 'unclassified';
    if (!job.steps.length) return 'unclassified';
    const log = jobLog(run, PRODUCT.repo, job.id);
    if (log.code !== 0) return 'unclassified';
    actionable = true;
    for (const name of failingTests(log.stdout)) tests.add(name);
  }
  if (!actionable) return 'unclassified';
  if (tests.size) {
    const issues: FlakyIssue[] = taskStore(run, { repo: PRODUCT.repo })
      .list({
        state: 'open',
        label: PRODUCT.labels.flaky,
        direction: 'desc',
        limit: 101,
      })
      .map((task) => ({
        number: Number(task.id),
        title: task.title,
        body: task.body ?? '',
      }));
    if (issues.length >= 101) return 'unclassified';
    // One known flaky test in a mixed failure is enough to withhold a revert.
    if ([...tests].some((test) => matchFlake([test], issues) !== null))
      return 'known-flake';
  }
  return 'regression';
}

/** Read all open PRs, with a bounded budget. A truncated listing cannot prove absence. */
function openPulls(read: Read): Pull[] {
  const pulls: Pull[] = [];
  for (let page = 1; page <= 5; page++) {
    const batch = read<Pull[]>(
      `pulls?state=open&base=${PRODUCT.base}&per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch)) break;
    pulls.push(...batch);
    if (batch.length < 100) return pulls;
  }
  throw new Error('open pulls incomplete');
}

function addresses(pull: Pull, landing: Pull, sha: string): boolean {
  // A fork cannot enter this queue or stop a revert by mentioning the SHA.
  if (pull.head?.repo?.full_name !== PRODUCT.repo) return false;
  const mentions = `${pull.title}\n${pull.body ?? ''}`;
  return (
    new RegExp(`#${landing.number}(?![0-9])`).test(mentions) ||
    pull.title === `Revert "${landing.title}"` ||
    [...mentions.matchAll(/\b[0-9a-f]{7,40}\b/gi)].some(([ref]) =>
      sha.startsWith(ref.toLowerCase()),
    )
  );
}

function stillRed(read: Read, failure: MainPushFailure): boolean {
  const latest = read<{
    workflow_runs: {
      id: number;
      head_sha: string;
      status: string;
      conclusion: string;
      updated_at: string;
    }[];
  }>(
    `actions/workflows/${PRODUCT.workflows.ci}/runs?branch=${PRODUCT.base}&event=push&per_page=1`,
  ).workflow_runs[0];
  return (
    latest?.id === failure.databaseId &&
    latest.head_sha === failure.headSha &&
    latest.updated_at === failure.updatedAt &&
    latest.status === 'completed' &&
    latest.conclusion === failure.conclusion &&
    read<{ object?: { sha?: string } }>(`git/ref/heads/${PRODUCT.base}`).object
      ?.sha === failure.headSha
  );
}

function greenChecks(read: Read, head: string) {
  const checks = read<{
    check_runs: {
      name: string;
      head_sha: string;
      status: string;
      conclusion: string;
      app: { id: number };
    }[];
  }>(`commits/${head}/check-runs?filter=latest&per_page=100`).check_runs;
  return (name: string, app = GITHUB_ACTIONS_APP_ID) =>
    checks.some(
      (check) =>
        check.name === name &&
        check.app?.id === app &&
        check.head_sha === head &&
        check.status === 'completed' &&
        check.conclusion === 'success',
    );
}

/**
 * Who the revert of a red landing is for (issue 342). `tell` is this
 * project's builder that owns the landing (landingOwner), told of the
 * incident. `branch` names the revert's branch: a builder the landing names,
 * even another project's. `markers` are the revert draft's owner lines: the
 * owner's role and this project, or none for another project's landing, so
 * that no seat of this project owns a revert of work it never did. A fork's
 * landing (foreignHead) names no owner anyone can trust, so the lead, who asked
 * its reviews, is told and owns its revert like a builder owns its own.
 */
export function revertOwner(
  landing: {
    body?: string | null;
    head?: { ref?: string; repo?: { full_name?: string } | null } | null;
  },
  recorded: string | null,
): { tell: string | null; branch: string | null; markers: string[] } {
  const tell = foreignHead(landing, PRODUCT.repo)
    ? 'lead'
    : landingOwner(landing, recorded);
  return {
    tell,
    branch: tell ?? namedBuilder(landing),
    markers: tell
      ? [ownerMarker('role', tell), ownerMarker('project', TASK_PROJECT.team)]
      : [],
  };
}

type DriveOutcome =
  | 'waiting'
  | 'queued'
  | 'addressed'
  | 'prior-revert'
  | 'closed'
  | 'cannot-revert';

const safeBodyLine = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/[<>]/g, '')
    .slice(0, 160);

function isRevertLanding(landing: Pull): boolean {
  const revertMarkerPrefixes = ['factory', TASK_PROJECT.prefix].map(
    (prefix) => `<!-- ${prefix}-main-revert: `,
  );
  return Boolean(
    landing.body
      ?.split('\n')
      .some((line) =>
        revertMarkerPrefixes.some(
          (prefix) =>
            line.startsWith(prefix) &&
            /^[a-f0-9]{40} -->$/.test(line.slice(prefix.length)),
        ),
      ),
  );
}

/**
 * Whether the paths reverted by an automatic revert PR require G6 under the
 * active review policy (or legacy `guardedPaths` when no explicit policy is set).
 */
export function revertPathsGuarded(
  paths: string[],
  policy: CompiledReviewPolicy = REVIEW_POLICY,
  checkGuarded: (files: string[], head?: string) => boolean = guardedPaths,
): boolean {
  if (!policy.hasExplicitPolicy) return checkGuarded(paths);
  if (paths.length === 0) return false;
  if (PRODUCT.repo.toLowerCase() === FACTORY.repo.toLowerCase())
    return policy.gatesForPaths(paths).includes('g6');
  return productPolicyGates(
    policy,
    paths,
    policy.guardedPathsFloor && paths.length >= REVIEW_GATE_FILE_LIMIT,
    undefined,
    checkGuarded,
  ).includes('g6');
}

function driveRevert(
  deps: Pick<Deps, 'paths' | 'scratch' | 'now' | 'run' | 'notify'>,
  read: Read,
  write: (...args: string[]) => void,
  state: State,
  save: () => void,
  say: (reason: string) => void,
  context: {
    landing: Pull;
    sha: string;
    role: string;
    elapsed: boolean;
    requireHead: boolean;
    stillRed: () => boolean;
    checkMergedFix?: () => boolean;
    body: (marker: string) => string;
    reviewMessage: (revertNumber: number, revertHead: string) => string;
    commentCulprit?: (revertNumber: number) => string;
    push?: typeof pushRevert;
    isGuarded?: (paths: string[]) => boolean;
  },
): DriveOutcome {
  const { run, notify } = deps;
  const { landing, sha, role, elapsed } = context;
  if (!elapsed || rateProblem(run) || !context.stillRed()) return 'waiting';

  const revertMarkerPrefixes = ['factory', TASK_PROJECT.prefix].map(
    (prefix) => `<!-- ${prefix}-main-revert: `,
  );
  const marker = `<!-- factory-main-revert: ${sha} -->`;
  const branch = `${role}/revert-main-${sha}`;
  const ours = (pull: Pull) =>
    pull.head?.repo?.full_name === PRODUCT.repo &&
    pull.head.ref === branch &&
    pull.head.sha === state.head &&
    pull.user?.login === FACTORY.reviewerLogin &&
    revertMarkerPrefixes.some((prefix) =>
      pull.body?.split('\n').includes(`${prefix}${sha} -->`),
    );
  const open = openPulls(read);
  let revert = open.find(ours);
  if (open.some((pull) => !ours(pull) && addresses(pull, landing, sha)))
    return revert || state.opened ? 'waiting' : 'addressed';
  if (context.checkMergedFix?.()) return 'addressed';
  if (!revert) {
    if (state.opened) return 'closed';
    const after = read<Pull[]>(
      `pulls?state=all&head=${PRODUCT.owner}:${branch}&base=${PRODUCT.base}&per_page=1`,
    );
    if (!Array.isArray(after) || after.length) return 'prior-revert'; // Includes a prior closed revert.
    const inverse = (context.push ?? pushRevert)(
      run,
      deps.scratch,
      sha,
      branch,
      { requireHead: context.requireHead },
    );
    if (!inverse) return context.requireHead ? 'waiting' : 'cannot-revert';
    if (
      !context.stillRed() ||
      openPulls(read).some((pull) => addresses(pull, landing, sha)) ||
      context.checkMergedFix?.()
    )
      return 'addressed';
    state.head = inverse.head;
    const isGuarded =
      context.isGuarded ??
      ((paths: string[]) => revertPathsGuarded(paths, REVIEW_POLICY));
    state.g6 =
      needsG6(landing.labels.map((label) => label.name)) ||
      isGuarded(inverse.paths);
    save();
    const title = landing.title.replace(/\p{Cc}/gu, ' ').slice(0, 240);
    write(
      'pr',
      'create',
      '--draft',
      '--base',
      PRODUCT.base,
      '--head',
      branch,
      '--title',
      `Revert "${title}"`,
      '--body',
      context.body(marker),
      ...[...LABELS, ...(state.g6 ? [PRODUCT.labels.needsG6] : [])].flatMap(
        (label) => ['--label', label],
      ),
    );
    revert = openPulls(read).find(ours);
    if (!revert) throw new Error('draft creation unconfirmed');
  }

  if (!isNumber(revert.number) || !SHA.test(revert.head.sha)) return 'waiting';
  state.opened = revert.number;
  save();
  say(`opened-pr:${revert.number}`);

  if (context.commentCulprit && !state.culpritCommented) {
    const culpritMarker = `<!-- factory-main-revert-culprit: ${sha} -->`;
    const comments = issueComments(run, landing.number);
    if (
      comments?.some(
        (comment) =>
          comment.author === FACTORY.reviewerLogin &&
          comment.body.includes(culpritMarker),
      )
    ) {
      state.culpritCommented = true;
      save();
    } else if (comments) {
      const posted = run('gh', [
        'api',
        '--method',
        'POST',
        `repos/${PRODUCT.repo}/issues/${landing.number}/comments`,
        '-f',
        `body=${context.commentCulprit(revert.number)}`,
      ]);
      if (posted.code === 0) {
        state.culpritCommented = true;
        save();
      }
    }
  }

  if (revert.labels.some(({ name }) => name === 'hold')) return 'waiting';
  if (revert.labels.some(({ name }) => name === 'queued')) {
    state.queued = true;
    save();
    return 'queued';
  }
  const missing = [
    ...LABELS,
    ...(state.g6 ? [PRODUCT.labels.needsG6] : []),
  ].filter((label) => !revert.labels.some(({ name }) => name === label));
  if (missing.length) {
    write(
      'pr',
      'edit',
      String(revert.number),
      ...missing.flatMap((label) => ['--add-label', label]),
    );
    return 'waiting';
  }
  const green = greenChecks(read, revert.head.sha);
  if (!green('Draft checks') || !green('Draft criterion coverage'))
    return 'waiting';
  const reviewed = green(PRODUCT.reviewGates.name, PRODUCT.reviewGates.appId);
  if (!reviewed) {
    for (const reviewer of state.g6 ? ['g5', 'g6'] : ['g5']) {
      if (state.reviewersTold?.includes(reviewer)) continue;
      if (
        notify(
          reviewer,
          context.reviewMessage(revert.number, revert.head.sha),
        ) === true
      ) {
        state.reviewersTold = [...(state.reviewersTold ?? []), reviewer];
        save();
      }
    }
    return 'waiting';
  }
  const fresh = read<Pull>(`pulls/${revert.number}`);
  if (
    !ours(fresh) ||
    fresh.state !== 'open' ||
    fresh.labels.some(({ name }) => name === 'hold' || name === 'queued')
  )
    return 'waiting';
  if (
    state.g6 &&
    !fresh.labels.some(({ name }) => name === PRODUCT.labels.needsG6)
  )
    return 'waiting';
  if (fresh.draft) {
    write('pr', 'ready', String(fresh.number));
    return 'waiting';
  }
  if (!green('Pre-queue checks')) return 'waiting';
  const comments = issueComments(run, fresh.number);
  if (!comments) throw new Error('queue comments unreadable');
  if (
    !comments.some(
      (comment) =>
        comment.author === FACTORY.reviewerLogin &&
        isQueueCommand(comment.body),
    )
  )
    submitQueueCommand(deps, fresh.number, fresh.head.sha, 'queue');
  state.queued = true;
  save();
  return 'queued';
}

function autoRevert(deps: Deps, say: (reason: string) => void): void {
  const { failure, now, run, notify } = deps;
  const { headSha: sha, databaseId: id } = failure;
  const read: Read = (path) =>
    json(run, 'gh', ['api', `repos/${PRODUCT.repo}/${path}`]);
  const write = (...args: string[]) => {
    if (run('gh', [...args, '--repo', PRODUCT.repo]).code !== 0)
      throw new Error('GitHub write unconfirmed');
  };
  const file = join(deps.paths.root, 'main-revert.json');
  const key = `${sha} ${id} ${failure.updatedAt}`;
  const states = readStates(file);
  const seen = states[key];
  const state = seen ?? { since: now.getTime() };
  const save = () => {
    delete states[key];
    states[key] = state;
    const temp = `${file}.new`;
    writeFileSync(
      temp,
      JSON.stringify(
        Object.fromEntries(Object.entries(states).slice(-REMEMBERED)),
      ),
      { mode: 0o600 },
    );
    renameSync(temp, file);
  };
  if (state.queued || (state.ownerTold && !failure.latest)) return;
  const linked = read<Pull[]>(`commits/${sha}/pulls`).find(
    (pull) =>
      pull.merge_commit_sha === sha &&
      pull.merged_at &&
      pull.base?.ref === PRODUCT.base,
  );
  if (!isNumber(linked?.number)) return;
  // A fork names no owner here (ownerReadable).
  const landing = ownerReadable(
    read<Pull>(`pulls/${linked.number}`),
    PRODUCT.repo,
  );
  const landed = landedStatus(run, landing);
  if (
    landing.number !== linked.number ||
    !(landed.kind === 'landed' && landed.byEngine) ||
    landing.merge_commit_sha !== sha ||
    !landing.merged_at ||
    landing.base?.ref !== PRODUCT.base
  )
    return;

  const {
    tell: ownerRole,
    branch: role,
    markers: ownerLines,
  } = revertOwner(landing, deps.owner(landing.number, landing));
  const owner = ownerOf(landing.body);
  if (!seen) save();
  if (ownerRole && !state.ownerTold) {
    const told = notify(
      ownerRole,
      `INCIDENT: ${PRODUCT.name} main push CI run ${id} failed on merge queue landing #${landing.number} at ${sha}. Investigate and open a fix or revert that names this commit within 15 minutes.`,
      owner && ID.test(owner) ? owner : undefined,
    );
    if (told === true) {
      state.ownerTold = true;
      save();
    }
  }
  if (!failure.latest) return;
  const elapsed = now.getTime() - state.since >= WAIT_MS;
  // Inspect the first report and read the log again before opening, in case an
  // issue has since been filed for a flaky test. A confirmed exclusion sticks.
  if (
    !state.diagnosis ||
    (elapsed && state.diagnosis === 'regression' && !state.head)
  ) {
    const diagnosis = classify(read, run, failure);
    if (diagnosis === 'unclassified') {
      say(diagnosis);
      return;
    }
    state.diagnosis = diagnosis;
    save();
  }
  const diagnosis = state.diagnosis;
  if (diagnosis !== 'regression') {
    say(diagnosis);
    return;
  }
  if (!role) {
    say('no-landing-owner');
    return;
  }
  if (isRevertLanding(landing)) {
    say('revert-landing');
    return;
  }
  driveRevert(deps, read, write, state, save, say, {
    landing,
    sha,
    role,
    elapsed,
    requireHead: true,
    stillRed: () => stillRed(read, failure),
    body: (marker) =>
      [
        ...ownerLines,
        marker,
        '',
        `Reverts ${PRODUCT.repo}#${landing.number}`,
        `Main push CI run ${id} stayed red on ${sha} for 15 minutes. The revert restores the landing commit's parent tree.`,
        '',
        'No-task: Mechanical rollback of the landing listed above.',
      ].join('\n'),
    reviewMessage: (revertNumber, revertHead) =>
      `Please review ${PRODUCT.name} #${revertNumber} at ${revertHead}, the mechanical revert of landing #${landing.number} at ${sha} after main CI run ${id} failed.`,
  });
}

function autoSafetyRevert(
  deps: SafetyRevertDeps,
  say: (reason: string) => void,
): boolean {
  const { now, run, notify } = deps;
  const { sha, runId: id, pull: number, since, redAt, tests } = deps.landing;
  const read: Read = (path) =>
    json(run, 'gh', ['api', `repos/${PRODUCT.repo}/${path}`]);
  const write = (...args: string[]) => {
    if (run('gh', [...args, '--repo', PRODUCT.repo]).code !== 0)
      throw new Error('GitHub write unconfirmed');
  };
  const file = join(deps.paths.root, 'main-revert.json');
  const key = `safety ${sha} ${id}`;
  const states = readStates(file);
  const seen = states[key];
  const state = seen ?? { since };
  const save = () => {
    delete states[key];
    states[key] = state;
    const temp = `${file}.new`;
    writeFileSync(
      temp,
      JSON.stringify(
        Object.fromEntries(Object.entries(states).slice(-REMEMBERED)),
      ),
      { mode: 0o600 },
    );
    renameSync(temp, file);
  };
  if (state.queued || state.conflictTold) return true;
  if (deps.passedLater) {
    say('passed-later');
    return true;
  }
  if (!seen) save();
  const elapsed =
    now.getTime() - state.since >= SAFETY_REVERT_WAIT_MINUTES * 60_000;
  if (!elapsed) return false;

  const landing = ownerReadable(read<Pull>(`pulls/${number}`), PRODUCT.repo);
  const landed = landedStatus(run, landing);
  if (
    landing.number !== number ||
    !(landed.kind === 'landed' && landed.byEngine) ||
    landing.merge_commit_sha !== sha ||
    !landing.merged_at ||
    landing.base?.ref !== PRODUCT.base
  )
    return true;

  const { branch: role, markers: ownerLines } = revertOwner(
    landing,
    deps.owner(landing.number, landing),
  );
  if (!role) {
    say('no-landing-owner');
    return true;
  }
  if (isRevertLanding(landing)) {
    say('revert-landing');
    return true;
  }

  const landingMergedAt = Date.parse(landing.merged_at);
  // Only PRs merged after the failing full run started could have fixed the
  // reproduced regression; a stacked PR merged before the red run is already
  // included in the red commit.
  const mergedAfter = Math.max(
    landingMergedAt,
    redAt !== undefined && Number.isFinite(redAt) ? redAt : landingMergedAt,
  );
  const checkMergedFix = () => {
    for (let page = 1; page <= 5; page++) {
      const batch = read<Pull[]>(
        `pulls?state=closed&base=${PRODUCT.base}&sort=updated&direction=desc&per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch)) break;
      if (
        batch.some(
          (pull) =>
            pull.number !== landing.number &&
            Boolean(pull.merged_at) &&
            Date.parse(pull.merged_at!) > mergedAfter &&
            addresses(pull, landing, sha),
        )
      )
        return true;
      if (batch.length < 100) return false;
      const oldestUpdated = batch.at(-1)?.updated_at;
      if (oldestUpdated && Date.parse(oldestUpdated) <= mergedAfter)
        return false;
    }
    throw new Error('closed pulls incomplete');
  };

  const outcome = driveRevert(deps, read, write, state, save, say, {
    landing,
    sha,
    role,
    elapsed,
    requireHead: false,
    stillRed: () => !deps.passedLater,
    checkMergedFix,
    push: deps.push,
    isGuarded: deps.isGuarded,
    body: (marker) => {
      const safeTests = tests.map(safeBodyLine).filter(Boolean);
      return [
        ...ownerLines,
        marker,
        '',
        `Reverts ${PRODUCT.repo}#${landing.number}`,
        `Main full CI safety-net run ${id} traced a regression to ${sha} and no fix or revert opened within ${SAFETY_REVERT_WAIT_MINUTES} minutes.`,
        ...(safeTests.length
          ? ['', 'Attributed failing tests:', ...safeTests.map((t) => `- ${t}`)]
          : []),
        '',
        'No-task: Mechanical rollback of the landing listed above.',
      ].join('\n');
    },
    reviewMessage: (revertNumber, revertHead) =>
      `Please review ${PRODUCT.name} #${revertNumber} at ${revertHead}, the mechanical revert of landing #${landing.number} at ${sha} after main safety-net run ${id} traced a regression to it.`,
    commentCulprit: (revertNumber) =>
      [
        `<!-- factory-main-revert-culprit: ${sha} -->`,
        `Main full CI safety-net run [${id}](https://github.com/${PRODUCT.repo}/actions/runs/${id}) traced a regression to this landing (\`${sha.slice(0, 12)}\`).`,
        `Opened automatic revert #${revertNumber}.`,
      ].join('\n'),
  });

  if (outcome === 'addressed') {
    say('addressed');
    return true;
  }
  if (outcome === 'cannot-revert') {
    say('cannot-revert');
    if (
      notify(
        'lead',
        `INCIDENT: ${PRODUCT.name} main full CI safety-net run ${id} could not open an automatic revert for #${landing.number} at ${sha} (conflict or already reverted).`,
      ) === true
    ) {
      state.conflictTold = true;
      save();
      return true;
    }
    return false;
  }
  return (
    outcome === 'queued' || outcome === 'prior-revert' || outcome === 'closed'
  );
}

export function mainSafetyRevert(deps: SafetyRevertDeps): SafetyRevertResult {
  const { runId: id, sha, pull, since } = deps.landing;
  if (
    !SHA.test(sha) ||
    !isNumber(id) ||
    !isNumber(pull) ||
    !Number.isFinite(since) ||
    existsSync(join(deps.paths.root, 'mergify-landed.off'))
  )
    return { done: false, lines: [] };
  const lines: string[] = [];
  const say = (reason: string) =>
    lines.push(`ACTION main-revert run:${id} ${reason} 0`);
  let done = false;
  try {
    ensureRoot(deps.paths);
    withLock(
      join(deps.paths.root, 'main-revert.lock'),
      () => {
        done = autoSafetyRevert(deps, say);
      },
      {
        timeoutMs: 0,
      },
    );
  } catch {
    say('unconfirmed');
  }
  return { done, lines };
}

export function mainRevert(deps: Deps): string[] {
  const id = deps.failure.databaseId;
  if (
    !SHA.test(deps.failure.headSha) ||
    !isNumber(id) ||
    !Number.isFinite(Date.parse(deps.failure.updatedAt)) ||
    existsSync(join(deps.paths.root, 'mergify-landed.off'))
  )
    return [];
  const lines: string[] = [];
  const say = (reason: string) =>
    lines.push(`ACTION main-revert run:${id} ${reason} 0`);
  try {
    ensureRoot(deps.paths);
    withLock(
      join(deps.paths.root, 'main-revert.lock'),
      () => autoRevert(deps, say),
      {
        timeoutMs: 0,
      },
    );
  } catch {
    say('unconfirmed');
  }
  return lines;
}
