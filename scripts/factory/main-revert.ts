// The main-push watch's fallback. Every GitHub write targets a reviewable PR.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hitItsLimit,
  isNoVerdict,
  isRollUp,
  lostRunner,
  mayHaveHitItsLimit,
} from './ci-jobs.ts';
import { rateProblem } from './collectors/github.ts';
import { jobLog } from './job-log.ts';
import { withLock } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import { issueComments, landingOwner, MERGE_BOT } from './mergify-landed.ts';
import { pushRevert } from './main-revert-git.ts';
import { failingTests, matchFlake, type FlakyIssue } from './red-report.ts';
import { guardedPaths, needsG6 } from './project-input.ts';
import {
  FACTORY,
  GITHUB_ACTIONS_APP_ID,
  ownerMarker,
  ownerOf,
  PRODUCT,
  TASK_PROJECT,
} from './project.ts';
import { isQueueCommand, submitQueueCommand } from './queue-command.ts';
import { json, type Runner } from './runner.ts';
import type { MainPushFailure } from './watch-operations.ts';

const WAIT_MS = 15 * 60_000;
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
  merged_at?: string | null;
  merged_by?: { login: string };
  merge_commit_sha?: string;
}

interface State {
  since: number;
  ownerTold?: boolean;
  head?: string;
  opened?: number;
  g6?: boolean;
  reviewersTold?: string[];
  queued?: boolean;
  diagnosis?: Exclude<Diagnosis, 'unclassified'>;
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
  owner: (number: number) => string | null;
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

function classify(
  read: Read,
  run: Runner,
  failure: MainPushFailure,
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
    const inputs = [
      'issue',
      'list',
      '--repo',
      PRODUCT.repo,
      '--label',
      PRODUCT.labels.flaky,
      '--state',
      'open',
      '--limit',
      '101',
      '--json',
      'number,title,body',
    ];
    const issues = json<FlakyIssue[]>(run, 'gh', inputs);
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
  const landing = read<Pull>(`pulls/${linked.number}`);
  if (
    landing.number !== linked.number ||
    landing.merged_by?.login !== MERGE_BOT ||
    landing.merge_commit_sha !== sha ||
    !landing.merged_at ||
    landing.base?.ref !== PRODUCT.base
  )
    return;

  const role = landingOwner(landing, deps.owner(landing.number));
  const owner = ownerOf(landing.body);
  if (!seen) save();
  if (role && !state.ownerTold) {
    const told = notify(
      role,
      `INCIDENT: ${PRODUCT.name} main push CI run ${id} failed on Mergify landing #${landing.number} at ${sha}. Investigate and open a fix or revert that names this commit within 15 minutes.`,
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
  const revertMarkerPrefixes = ['factory', TASK_PROJECT.prefix].map(
    (prefix) => `<!-- ${prefix}-main-revert: `,
  );
  if (
    landing.body
      ?.split('\n')
      .some((line) =>
        revertMarkerPrefixes.some(
          (prefix) =>
            line.startsWith(prefix) &&
            /^[a-f0-9]{40} -->$/.test(line.slice(prefix.length)),
        ),
      )
  ) {
    say('revert-landing');
    return;
  }
  if (!elapsed || rateProblem(run) || !stillRed(read, failure)) return;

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
  if (open.some((pull) => !ours(pull) && addresses(pull, landing, sha))) return;
  if (!revert) {
    if (state.opened) return;
    const after = read<Pull[]>(
      `pulls?state=all&head=${PRODUCT.owner}:${branch}&base=${PRODUCT.base}&per_page=1`,
    );
    if (!Array.isArray(after) || after.length) return; // Includes a prior closed revert.
    const inverse = pushRevert(run, deps.scratch, sha, branch);
    if (
      !inverse ||
      !stillRed(read, failure) ||
      openPulls(read).some((pull) => addresses(pull, landing, sha))
    )
      return;
    state.head = inverse.head;
    state.g6 =
      needsG6(landing.labels.map((label) => label.name)) ||
      guardedPaths(inverse.paths);
    save();
    const title = landing.title.replace(/\p{Cc}/gu, ' ').slice(0, 240);
    const body = [
      ownerMarker('role', role),
      marker,
      '',
      `Reverts ${PRODUCT.repo}#${landing.number}`,
      `Main push CI run ${id} stayed red on ${sha} for 15 minutes. The revert restores the landing commit's parent tree.`,
      '',
      'No-task: Mechanical rollback of the landing listed above.',
    ].join('\n');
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
      body,
      ...[...LABELS, ...(state.g6 ? [PRODUCT.labels.needsG6] : [])].flatMap(
        (label) => ['--label', label],
      ),
    );
    revert = openPulls(read).find(ours);
    if (!revert) throw new Error('draft creation unconfirmed');
  }

  if (!isNumber(revert.number) || !SHA.test(revert.head.sha)) return;
  state.opened = revert.number;
  save();
  say(`opened-pr:${revert.number}`);
  if (revert.labels.some(({ name }) => name === 'hold')) return;
  if (revert.labels.some(({ name }) => name === 'queued')) {
    state.queued = true;
    save();
    return;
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
    return;
  }
  const green = greenChecks(read, revert.head.sha);
  if (!green('Draft checks') || !green('Draft criterion coverage')) return;
  const reviewed = green(PRODUCT.reviewGates.name, PRODUCT.reviewGates.appId);
  if (!reviewed) {
    for (const reviewer of state.g6 ? ['g5', 'g6'] : ['g5']) {
      if (state.reviewersTold?.includes(reviewer)) continue;
      if (
        notify(
          reviewer,
          `Please review ${PRODUCT.name} #${revert.number} at ${revert.head.sha}, the mechanical revert of landing #${landing.number} at ${sha} after main CI run ${id} failed.`,
        ) === true
      ) {
        state.reviewersTold = [...(state.reviewersTold ?? []), reviewer];
        save();
      }
    }
    return;
  }
  const fresh = read<Pull>(`pulls/${revert.number}`);
  if (
    !ours(fresh) ||
    fresh.state !== 'open' ||
    fresh.labels.some(({ name }) => name === 'hold' || name === 'queued')
  )
    return;
  if (
    state.g6 &&
    !fresh.labels.some(({ name }) => name === PRODUCT.labels.needsG6)
  )
    return;
  if (fresh.draft) {
    write('pr', 'ready', String(fresh.number));
    return;
  }
  if (!green('Pre-queue checks')) return;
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
