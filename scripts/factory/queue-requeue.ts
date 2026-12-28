import { expired } from './repository-boundary.ts';
// All retry causes share a reservation per pull request and head.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import {
  hitItsLimit,
  isNoVerdict,
  isRollUp,
  lostRunner,
  mayHaveHitItsLimit,
  ROLL_UPS,
} from './ci-jobs.ts';
import { rateProblem } from './github-reads.ts';
import type { FactoryState } from './fold.ts';
import { jobLog } from './job-log.ts';
import { ensureRoot, type Paths } from './log.ts';
import {
  areasForChangedFile,
  areasForTestFile,
  isIgnoredChangedPath,
  type TestAreas,
} from './main-health-areas.ts';
import {
  advanceWatermark,
  ANNOUNCE_WITHIN_MIN,
  closedSince,
  issueComments,
  MERGE_BOT,
  queueEntryOf,
  queueSince,
  type IssueComment,
} from './mergify-landed.ts';
import {
  notifyDequeue,
  repeatedlyDequeued,
  type QueueNotify,
} from './mergify-notice.ts';
import { MAIN_HEALTH, PRODUCT } from './project.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import { hasPendingQueueCommand, submitQueueCommand } from './queue-command.ts';
import { namedByTitle } from './queue-members.ts';
import { failingTests } from './red-report.ts';
import { json, type Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';
import {
  isHeldPull,
  pullHeldByDecision,
  pullLinkedIssues,
} from './task-idle.ts';
import { issuesNamedBy } from './task-runner.ts';
import { ownerRolesOf } from './watch-notify.ts';

const REPO = PRODUCT.repo;
const OWNER = PRODUCT.owner;
const queueEngine = productQueueEngine();

const REPORTS_PER_PASS = 5;
const MAX_LOGS_PER_DRAFT = 10;
const TESTS_SHOWN = 20;
const REMEMBERED_DRAFTS = 300;
const REMEMBERED_HEADS = 500;
const COMMIT_LIMIT = 250;
const PR_FILES_LIMIT = 3000;
const COMPARE_FILES_LIMIT = 300;
/** Batch drafts may be bisected before Mergify dequeues the remaining member. */
const BATCH_SETTLE_MIN = 6 * 60;

const SHA = /^[0-9a-f]{40}$(?![\s\S])/;
const MERGE_PR = /^Merge of PR ([1-9]\d*)$/;
const PLAIN_NAME = /^[\w./:()[\]#,'+ >-]{1,160}$/;
const SAFE_JOB = /^[A-Za-z0-9][\w .:/()[\],+%-]{0,159}$(?![\s\S])/;
const WITHHELD = '(a test name withheld: see the run)';
const BLAMED_REASONS = new Set([
  'CHECKS_FAILED',
  'BATCH_MAX_FAILURE_RESOLUTION_ATTEMPTS',
]);
const HOLD_LABELS = new Set([
  'hold',
  'do-not-queue',
  PRODUCT.labels.blocked,
  'queued',
]);

const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const areaRequeueMarker = (draft: number) =>
  `<!-- factory-area-requeue #${draft} -->`;
export const areaRequeueHeadMarker = (head: string) =>
  `<!-- factory-area-requeue-head ${head} -->`;

export interface ClosedDraft {
  number: number;
  title?: string;
  state?: string;
  created_at?: string;
  updated_at?: string;
  closed_at: string | null;
  merged_at: string | null;
  user?: { login?: string } | null;
  head: { ref: string; sha: string };
  base: { ref: string; sha?: string };
}

export interface SpineCommit {
  sha: string;
  author?: { login?: string } | null;
  commit?: { message?: string };
  parents: { sha: string }[];
}

export interface SpineMember {
  number: number;
  mergeSha: string;
  baseSha: string;
  headSha: string;
}

export interface SpineVerification {
  ok: boolean;
  reason?: string;
  members: SpineMember[];
}

/**
 * Verify a closed Mergify queue draft's first-parent merge spine from
 * `draft.head.sha` down to `draft.base.sha`. Only a bot-authored unbroken chain
 * of `Merge of PR <N>` commits with at least two members qualifies as a stacked
 * queue draft.
 */
export function verifyMergifySpine(
  draft: ClosedDraft,
  commits: readonly SpineCommit[],
  expectedState: 'open' | 'closed' = 'closed',
): SpineVerification {
  if (
    (draft.state !== undefined && draft.state !== expectedState) ||
    draft.merged_at !== null ||
    !queueEngine.isDraft({
      branch: draft.head?.ref,
      author: draft.user?.login,
    }) ||
    draft.base?.ref !== PRODUCT.base ||
    !SHA.test(draft.head.sha) ||
    !SHA.test(draft.base.sha ?? '')
  )
    return { ok: false, reason: 'not-closed-queue-draft', members: [] };
  if (!commits.length || commits.length >= COMMIT_LIMIT)
    return { ok: false, reason: 'commit-list-incomplete', members: [] };

  const bySha = new Map<string, SpineCommit>();
  for (const commit of commits) {
    if (typeof commit?.sha === 'string' && SHA.test(commit.sha))
      bySha.set(commit.sha, commit);
  }

  if (!bySha.has(draft.head.sha))
    return { ok: false, reason: 'spine-broken', members: [] };

  const spine: SpineMember[] = [];
  const seenShas = new Set<string>();
  const seenPrs = new Set<number>();
  let cursor = draft.head.sha;
  // Every commit in `base..head` is in `bySha` (since commits.length < 250), so
  // the first parent outside `bySha` is on `main` (either `draft.base.sha` or
  // an ancestor if `main` moved while the draft was open).
  while (cursor !== draft.base.sha && bySha.has(cursor)) {
    if (seenShas.has(cursor))
      return { ok: false, reason: 'spine-cycle', members: [] };
    seenShas.add(cursor);
    const commit = bySha.get(cursor)!;
    if (commit.author?.login !== MERGE_BOT)
      return { ok: false, reason: 'spine-not-bot', members: [] };
    if (
      !Array.isArray(commit.parents) ||
      commit.parents.length !== 2 ||
      !SHA.test(commit.parents[0]?.sha ?? '') ||
      !SHA.test(commit.parents[1]?.sha ?? '')
    )
      return { ok: false, reason: 'spine-not-merge', members: [] };
    const firstLine = (commit.commit?.message ?? '').split(/\r?\n/, 1)[0] ?? '';
    const match = MERGE_PR.exec(firstLine.trim());
    const number = match ? Number(match[1]) : 0;
    if (!positiveId(number) || seenPrs.has(number))
      return { ok: false, reason: 'spine-invalid-pr', members: [] };
    seenPrs.add(number);
    spine.push({
      number,
      mergeSha: commit.sha,
      baseSha: commit.parents[0]!.sha,
      headSha: commit.parents[1]!.sha,
    });
    cursor = commit.parents[0]!.sha;
  }
  spine.reverse();
  if (spine.length < 2)
    return { ok: false, reason: 'not-stacked', members: spine };
  return { ok: true, members: spine };
}

export interface DraftRunInfo {
  id: number;
  path?: string;
  status?: string;
  conclusion?: string | null;
  created_at?: string;
  run_attempt?: number;
}

export interface DraftJob {
  runner_name?: string | null;
  id: number;
  name: string;
  status?: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  steps?: { name: string; status?: string; conclusion: string | null }[];
}

export interface FailingTestEntry {
  raw: string;
  file: string;
}

interface LostJob {
  name: string;
  runner: string;
  reason: 'runner lost' | 'hit its time limit' | 'no verdict';
}

export type DraftRunFailure =
  | { kind: 'lost'; runId: number; losses: LostJob[]; jobs: string[] }
  | { kind: 'pending' }
  | { kind: 'green' }
  | { kind: 'not-test-only'; reason: string; jobs: string[] }
  | {
      kind: 'tests';
      runId: number;
      jobs: string[];
      tests: FailingTestEntry[];
    };

/**
 * Classify a queue draft's CI workflow run. Returns `tests` only when the run
 * completed with root failures, every failed own-job step is a declared test
 * step whose job log was read and parsed into failing tests, and no check-level,
 * timeout, runner-loss, or unread job failure occurred.
 */
export function classifyDraftRunFailures(
  runInfo: DraftRunInfo | null,
  jobs: readonly DraftJob[] | null,
  readLog: (jobId: number) => { code: number; stdout: string },
  hitLimit: (jobId: number) => boolean | null,
  config?: {
    checkSteps?: readonly string[];
    testSteps?: readonly string[];
  },
): DraftRunFailure {
  if (!runInfo) return { kind: 'green' };
  if (runInfo.status !== 'completed') return { kind: 'pending' };
  if (runInfo.conclusion === 'success') return { kind: 'green' };
  if (
    runInfo.conclusion !== 'failure' &&
    runInfo.conclusion !== 'cancelled' &&
    runInfo.conclusion !== 'timed_out'
  )
    return {
      kind: 'not-test-only',
      reason: `run ended with ${runInfo.conclusion ?? 'unknown'}`,
      jobs: [],
    };
  if (!jobs)
    return {
      kind: 'not-test-only',
      reason: 'jobs could not be read',
      jobs: [],
    };

  // A later pending job takes precedence over every terminal classification.
  if (
    jobs.some(
      (job) =>
        job &&
        ((job.status !== undefined && job.status !== 'completed') ||
          job.conclusion === null),
    )
  )
    return { kind: 'pending' };
  const possibleLimits: DraftJob[] = [];
  const plain = (value: unknown): value is string =>
    typeof value === 'string' &&
    PLAIN_NAME.test(value) &&
    !/mergify/i.test(value) &&
    !/[\r\n]/.test(value);
  // Roll-up patterns match the original producer name before display sanitization.
  const producers: string[] = [];
  const losses: LostJob[] = [];
  const reportLoss = (job: DraftJob, reason: LostJob['reason']) => {
    producers.push(job.name);
    losses.push({
      name: plain(job.name) ? job.name : '(job name withheld: see the run)',
      runner: plain(job.runner_name) ? job.runner_name : '(runner unknown)',
      reason,
    });
  };
  const failed: (DraftJob & { steps: NonNullable<DraftJob['steps']> })[] = [];
  for (const job of jobs) {
    const reject = (reason: string): DraftRunFailure => ({
      kind: 'not-test-only',
      reason,
      jobs: [job?.name ?? 'unknown'],
    });
    if (!job || typeof job.name !== 'string' || !job.name)
      return reject('job unreadable');
    if (job.conclusion === 'success' || job.conclusion === 'skipped') continue;
    if (
      !positiveId(job.id) ||
      !Array.isArray(job.steps) ||
      job.steps.some(
        (step) =>
          !step ||
          typeof step.name !== 'string' ||
          typeof step.status !== 'string' ||
          step.conclusion === undefined,
      )
    )
      return reject('unreadable job');
    const failedStep = job.steps.some((step) => step.conclusion === 'failure');
    if (job.conclusion === 'cancelled') {
      if (failedStep) return reject('failed step in cancelled job');
      if (mayHaveHitItsLimit(job.started_at, job.completed_at))
        possibleLimits.push(job);
      continue;
    }
    if (job.conclusion !== 'failure' && job.conclusion !== 'timed_out')
      return reject('unclassified job');
    if (
      job.steps.some(
        (step) =>
          step.conclusion === 'failure' &&
          config?.checkSteps?.includes(step.name),
      )
    )
      return reject('check step failed in ' + job.name);
    if (
      job.conclusion === 'failure' &&
      job.status !== 'completed' &&
      !failedStep
    )
      return reject('incomplete failure record');
    if (job.conclusion === 'timed_out' && failedStep)
      return reject('failed step before timeout');
    if (isRollUp(job.name) && job.conclusion === 'timed_out')
      return reject('timed-out roll-up job');
    if (job.conclusion === 'timed_out') reportLoss(job, 'hit its time limit');
    else if (!isRollUp(job.name) && isNoVerdict(job.name))
      reportLoss(job, 'no verdict');
    else failed.push({ ...job, steps: job.steps });
  }
  const ownFailed = failed.filter((job) => !isRollUp(job.name));
  const rollUpFailed = failed.filter((job) => isRollUp(job.name));
  const testSteps = config?.testSteps ?? [];
  const cancelledNames = jobs
    .filter((job) => job.conclusion === 'cancelled')
    .map((job) => job.name);

  for (const job of rollUpFailed) {
    if (
      lostRunner({
        status: job.status ?? 'completed',
        steps: job.steps.map((step) => ({
          name: step.name,
          status: step.status ?? 'completed',
          conclusion: step.conclusion,
        })),
      })
    )
      return {
        kind: 'not-test-only',
        reason: `runner lost in ${job.name}`,
        jobs: [job.name],
      };
  }

  let failedTests = false;
  for (const job of ownFailed) {
    const steps = job.steps;
    if (
      lostRunner({
        status: job.status ?? 'completed',
        steps: steps.map((step) => ({
          ...step,
          status: step.status ?? 'completed',
        })),
      })
    ) {
      if (steps.some((step) => step.conclusion === 'failure'))
        return {
          kind: 'not-test-only',
          reason: 'failed step before runner loss',
          jobs: [job.name],
        };
      reportLoss(job, 'runner lost');
    } else failedTests = true;
  }
  // Consult annotations only after validating the complete job list and checks.
  for (const job of possibleLimits) {
    const limit = hitLimit(job.id);
    if (limit === null || (limit && isRollUp(job.name)))
      return {
        kind: 'not-test-only',
        reason:
          limit === null
            ? `timeout status unread for ${job.name}`
            : 'timed-out roll-up job',
        jobs: [job.name],
      };
    if (limit) reportLoss(job, 'hit its time limit');
  }
  // A cancelled producer may explain a failed roll-up in a failed run
  // only once its timeout annotation has been verified.
  for (const job of rollUpFailed) {
    const reports = ROLL_UPS[job.name]!;
    const propagated =
      ownFailed.some((failure) => reports.test(failure.name)) ||
      producers.some((name) => reports.test(name)) ||
      (runInfo.conclusion === 'cancelled' &&
        cancelledNames.some((name) => reports.test(name)));
    if (!propagated)
      return {
        kind: 'not-test-only',
        reason: `check job ${job.name} failed without a matching failed test job`,
        jobs: [job.name],
      };
  }
  if (losses.length) {
    if (failedTests)
      return {
        kind: 'not-test-only',
        reason:
          'mixed failures including a job that ' +
          (losses.find((loss) => loss.reason === 'hit its time limit')
            ?.reason ?? losses[0]!.reason),
        jobs: failed.map((job) => job.name),
      };
    return {
      kind: 'lost',
      runId: runInfo.id,
      losses,
      jobs: losses.map((loss) => loss.name),
    };
  }
  if (!ownFailed.length)
    return runInfo.conclusion === 'cancelled'
      ? { kind: 'green' }
      : { kind: 'not-test-only', reason: 'no failed test job', jobs: [] };
  if (ownFailed.length > MAX_LOGS_PER_DRAFT)
    return {
      kind: 'not-test-only',
      reason: 'too many failed jobs',
      jobs: ownFailed.map((job) => job.name),
    };
  const seenTests = new Set<string>();
  const tests: FailingTestEntry[] = [];
  for (const job of ownFailed) {
    const failedSteps = job.steps.filter(
      (step) => step.conclusion === 'failure',
    );
    if (!failedSteps.length)
      return {
        kind: 'not-test-only',
        reason: `no failed step recorded in ${job.name}`,
        jobs: [job.name],
      };

    // Job logs can include failures from earlier, successful steps. Require
    // reviewed test-step prefixes even when only one step failed.
    if (
      !failedSteps.every(
        (step) =>
          typeof step.name === 'string' &&
          testSteps.some((prefix) => step.name.startsWith(prefix)),
      )
    )
      return {
        kind: 'not-test-only',
        reason: `failed step outside configured test steps in ${job.name}`,
        jobs: [job.name],
      };
    const log = readLog(job.id);
    if (log.code !== 0)
      return {
        kind: 'not-test-only',
        reason: `unread job log for ${job.name}`,
        jobs: [job.name],
      };
    const parsed = failingTests(log.stdout);
    if (!parsed.length)
      return {
        kind: 'not-test-only',
        reason: `no failing tests parsed from ${job.name}`,
        jobs: [job.name],
      };
    for (const raw of parsed) {
      if (seenTests.has(raw)) continue;
      seenTests.add(raw);
      tests.push({ raw, file: raw.split(' > ', 1)[0]! });
    }
  }

  return {
    kind: 'tests',
    runId: runInfo.id,
    jobs: ownFailed.map((job) => job.name),
    tests,
  };
}

export interface DraftMemberInput {
  number: number;
  head: string;
  /** Complete changed paths for this member in the draft, or null when unreadable. */
  files: readonly string[] | null;
}

export interface MemberDecision {
  member: number;
  head: string;
  role: 'checked' | 'ahead';
  action: 'requeue' | 'skip';
  reason: string;
  failingTests: FailingTestEntry[];
  failingAreas: string[];
  mappedMembers: number[];
}

/**
 * Pure area-attribution decision for every member of a failed stacked queue
 * draft. Requeues a member only when every failing test maps via `test-areas`
 * to areas touched by another member of the draft, this member touches none of
 * those areas, and every changed path on this member maps to a declared area
 * or a declared `ignorePaths` glob.
 */
export function decideStackedDraftMembers({
  map,
  members,
  checked,
  failure,
}: {
  map: TestAreas | null;
  members: readonly DraftMemberInput[];
  checked: ReadonlySet<number>;
  failure: DraftRunFailure;
}): MemberDecision[] {
  const skipAll = (
    reason: string,
    failingTests: FailingTestEntry[] = [],
    failingAreas: string[] = [],
  ): MemberDecision[] =>
    members.map((member) => ({
      member: member.number,
      head: member.head,
      role: checked.has(member.number) ? 'checked' : 'ahead',
      action: 'skip',
      reason,
      failingTests,
      failingAreas,
      mappedMembers: [],
    }));

  if (members.length < 2) return skipAll('not-stacked');
  if (failure.kind !== 'tests')
    return skipAll(
      failure.kind === 'not-test-only'
        ? `not-test-only: ${failure.reason}`
        : failure.kind,
    );
  if (!map) return skipAll('test-areas-unavailable', failure.tests);

  const mappedTests: { test: FailingTestEntry; areas: string[] }[] = [];
  const allFailingAreas = new Set<string>();
  const allFailingFiles = new Set<string>();
  for (const test of failure.tests) {
    const areas = areasForTestFile(map, test.file, { includePauseOnly: false });
    if (!areas)
      return skipAll(
        `unmapped-test: ${test.file}`,
        failure.tests,
        [...allFailingAreas].sort(),
      );
    mappedTests.push({ test, areas });
    allFailingFiles.add(test.file);
    for (const area of areas) allFailingAreas.add(area);
  }
  const failingAreas = [...allFailingAreas].sort();

  // Precompute each member's areas in both modes:
  // - candidate: conservative union (explicit testFiles + glob matches), with
  //   any unmapped path outside `ignorePaths` failing closed
  // - other: exact test-areas precedence (explicit testFiles else glob matches)
  const memberInfo = new Map<
    number,
    {
      valid: boolean;
      files: Set<string>;
      candidateAreas: Set<string>;
      otherAreas: Set<string>;
      unmappedPaths: string[];
    }
  >();
  for (const member of members) {
    if (!member.files) {
      memberInfo.set(member.number, {
        valid: false,
        files: new Set(),
        candidateAreas: new Set(),
        otherAreas: new Set(),
        unmappedPaths: [],
      });
      continue;
    }
    const files = new Set<string>();
    const candidateAreas = new Set<string>();
    const otherAreas = new Set<string>();
    const unmappedPaths: string[] = [];
    let valid = true;
    for (const file of member.files) {
      const declared = areasForChangedFile(map, file, { unionTestFiles: true });
      const own = areasForChangedFile(map, file, {
        unionTestFiles: true,
        includePauseOnly: false,
      });
      const blame = areasForChangedFile(map, file, {
        unionTestFiles: false,
        includePauseOnly: false,
      });
      if (!declared || !own || !blame) {
        valid = false;
        break;
      }
      files.add(file);
      for (const area of own) candidateAreas.add(area);
      for (const area of blame) otherAreas.add(area);
      // Pause-only areas still take precedence over ignorePaths so a candidate
      // editing a pause-only test file fails closed rather than being ignored.
      if (
        !own.length &&
        (declared.length > 0 || !isIgnoredChangedPath(map, file))
      )
        unmappedPaths.push(file);
    }
    unmappedPaths.sort();
    memberInfo.set(member.number, {
      valid,
      files,
      candidateAreas,
      otherAreas,
      unmappedPaths,
    });
  }

  return members.map((member) => {
    const role = checked.has(member.number) ? 'checked' : 'ahead';
    const info = memberInfo.get(member.number)!;
    if (!member.files)
      return {
        member: member.number,
        head: member.head,
        role,
        action: 'skip',
        reason: 'member-files-unavailable',
        failingTests: failure.tests,
        failingAreas,
        mappedMembers: [],
      };
    if (!info.valid)
      return {
        member: member.number,
        head: member.head,
        role,
        action: 'skip',
        reason: 'invalid-member-path',
        failingTests: failure.tests,
        failingAreas,
        mappedMembers: [],
      };

    const touchedFiles = [...allFailingFiles].filter((file) =>
      info.files.has(file),
    );
    const touchedAreas = failingAreas.filter((area) =>
      info.candidateAreas.has(area),
    );
    if (touchedFiles.length || touchedAreas.length)
      return {
        member: member.number,
        head: member.head,
        role,
        action: 'skip',
        reason: touchedAreas.length
          ? `touches-failing-area: ${touchedAreas.join(', ')}`
          : `touches-failing-test: ${touchedFiles.join(', ')}`,
        failingTests: failure.tests,
        failingAreas,
        mappedMembers: [],
      };

    if (info.unmappedPaths.length) {
      const shown = info.unmappedPaths.slice(0, 3);
      const more = info.unmappedPaths.length - shown.length;
      const detail =
        more > 0 ? `${shown.join(', ')} (+${more} more)` : shown.join(', ');
      return {
        member: member.number,
        head: member.head,
        role,
        action: 'skip',
        reason: `unmapped-member-path: ${detail}`,
        failingTests: failure.tests,
        failingAreas,
        mappedMembers: [],
      };
    }

    const mappedMembers = new Set<number>();
    for (const { test, areas } of mappedTests) {
      const blamed = members.filter((other) => {
        if (other.number === member.number) return false;
        const otherInfo = memberInfo.get(other.number)!;
        if (!otherInfo.valid) return false;
        return (
          otherInfo.files.has(test.file) ||
          areas.some((area) => otherInfo.otherAreas.has(area))
        );
      });
      if (!blamed.length)
        return {
          member: member.number,
          head: member.head,
          role,
          action: 'skip',
          reason: `no-other-member-touches-area: ${areas.join(', ')}`,
          failingTests: failure.tests,
          failingAreas,
          mappedMembers: [],
        };
      for (const other of blamed) mappedMembers.add(other.number);
    }

    return {
      member: member.number,
      head: member.head,
      role,
      action: 'requeue',
      reason: 'other-member-test-areas',
      failingTests: failure.tests,
      failingAreas,
      mappedMembers: [...mappedMembers].sort((a, b) => a - b),
    };
  });
}

const numbered = (numbers: readonly number[]) =>
  numbers
    .map((one) => `#${one}`)
    .join(', ')
    .replace(/, (#\d+)$/, ' and $1');

function sanitizeTestLine(test: FailingTestEntry): string {
  if (PLAIN_NAME.test(test.raw) && !/mergify/i.test(test.raw)) return test.raw;
  if (PLAIN_NAME.test(test.file) && !/mergify/i.test(test.file))
    return `${test.file} (test title withheld: see the run)`;
  return WITHHELD;
}

/** One explanatory comment posted on the PR before `@mergifyio requeue`. */
export function formatRequeueComment({
  draft,
  runId,
  tests,
  areas,
  mappedMembers,
  head,
  repo = REPO,
}: {
  draft: number;
  runId: number;
  tests: readonly FailingTestEntry[];
  areas: readonly string[];
  mappedMembers: readonly number[];
  head: string;
  repo?: string;
}): string {
  const unique = [...new Set(tests.map(sanitizeTestLine))];
  const shown = unique.slice(0, TESTS_SHOWN);
  const more = unique.length - shown.length;
  const membersText = numbered(mappedMembers);
  const memberLabel =
    mappedMembers.length === 1 ? 'Mapped member' : 'Mapped members';
  return [
    `Requeuing this pull request once after stacked queue draft #${draft} failed only on test areas touched by ${membersText} and untouched by this pull request.`,
    '',
    `- Run: https://github.com/${repo}/actions/runs/${runId}`,
    `- ${memberLabel}: ${membersText}`,
    `- Failing areas: ${areas.map((area) => `\`${area}\``).join(', ')}`,
    '- Failing tests:',
    '```',
    ...shown,
    ...(more > 0 ? [`... (+${more} more)`] : []),
    '```',
    '',
    areaRequeueMarker(draft),
    areaRequeueHeadMarker(head),
  ].join('\n');
}

function timedJobs(losses: LostJob[]) {
  return losses
    .filter(
      (loss) =>
        loss.reason === 'hit its time limit' && SAFE_JOB.test(loss.name),
    )
    .map((loss) => loss.name);
}

interface PendingNotice {
  receipts: string[];
  repeated: boolean;
  jobs: string[];
}

interface HeldRetry {
  queuedAt: string;
  phase: 'dequeue' | 'queue' | 'confirmed' | 'warned';
  previous?: { draft: number; at: number; queuedAt?: string };
}

interface RequeueRecord {
  held?: HeldRetry;
  runnerOnly?: boolean;
  knownFlake?: boolean;
  draft: number;
  runId: number;
  at: number;
  posted: boolean;
  lost?: boolean;
  limits?: string[];
  secondRun?: number;
  pendingNotice?: PendingNotice;
}

interface RequeueState {
  done: number[];
  requeued: Record<string, RequeueRecord>;
  watermark: number;
}

const statePath = (root: string) => join(root, 'queue-requeue.json');

function readState(file: string, cut?: string): RequeueState {
  if (expired(file, cut)) return { done: [], requeued: {}, watermark: 0 };
  try {
    const read = JSON.parse(
      readFileSync(file, 'utf8'),
    ) as Partial<RequeueState>;
    const done = Array.isArray(read.done) ? read.done.filter(positiveId) : [];
    const requeued: Record<string, RequeueRecord> = {};
    for (const [key, entry] of Object.entries(read.requeued ?? {})) {
      if (
        /^[1-9]\d*:[0-9a-f]{40}$/.test(key) &&
        ((positiveId(entry?.draft) && positiveId(entry?.runId)) ||
          (entry?.knownFlake === true &&
            entry.draft === 0 &&
            entry.runId === 0)) &&
        Number.isFinite(entry?.at) &&
        typeof entry?.posted === 'boolean'
      ) {
        const pending = entry.pendingNotice;
        const validPending =
          pending &&
          Array.isArray(pending.receipts) &&
          pending.receipts.every((role) => typeof role === 'string') &&
          typeof pending.repeated === 'boolean' &&
          Array.isArray(pending.jobs) &&
          pending.jobs.every((job) => typeof job === 'string')
            ? {
                receipts: [...pending.receipts],
                repeated: pending.repeated,
                jobs: pending.jobs.map((name) =>
                  SAFE_JOB.test(name)
                    ? name
                    : '(job name withheld: see the run)',
                ),
              }
            : undefined;
        requeued[key] = {
          ...(entry.held &&
          Number.isFinite(Date.parse(entry.held.queuedAt)) &&
          ['dequeue', 'queue', 'confirmed', 'warned'].includes(entry.held.phase)
            ? { held: entry.held }
            : {}),
          runnerOnly: entry.runnerOnly === true,
          ...(entry.knownFlake === true ? { knownFlake: true } : {}),
          draft: entry.draft,
          runId: entry.runId,
          at: entry.at,
          posted: entry.posted,
          lost: entry.lost === true,
          limits: Array.isArray(entry.limits)
            ? entry.limits.filter(
                (name) => typeof name === 'string' && SAFE_JOB.test(name),
              )
            : [],
          secondRun: positiveId(entry.secondRun) ? entry.secondRun : undefined,
          ...(validPending ? { pendingNotice: validPending } : {}),
        };
      }
    }
    return {
      done,
      requeued,
      watermark: Number.isFinite(read.watermark) ? Number(read.watermark) : 0,
    };
  } catch {
    return { done: [], requeued: {}, watermark: 0 };
  }
}

function saveState(file: string, state: RequeueState) {
  const done = [...new Set(state.done)].slice(-REMEMBERED_DRAFTS);
  const requeued = Object.fromEntries(
    Object.entries(state.requeued).slice(-REMEMBERED_HEADS),
  );
  writePrivate(
    file,
    JSON.stringify({ done, requeued, watermark: state.watermark }),
  );
}

// Match the exact queue entry. A later removal on the same head still belongs
// to the ordinary drop reporter.
export function runnerLossDrops(
  root: string,
  member: number,
  head?: string,
  cut?: string,
) {
  return new Set(
    Object.entries(readState(statePath(root), cut).requeued)
      .filter(([key]) =>
        head ? key === `${member}:${head}` : key.startsWith(member + ':'),
      )
      .flatMap(([, record]) => [
        record.held?.phase === 'warned' ? undefined : record.held?.queuedAt,
        record.held?.previous?.queuedAt,
      ])
      .filter((at): at is string => typeof at === 'string'),
  );
}

export function draftReserved(
  root: string,
  member: number,
  head: string,
  draft: number,
  cut?: string,
) {
  if (!positiveId(draft)) return false;
  const reservation = readState(statePath(root), cut).requeued[
    `${member}:${head}`
  ];
  return (
    (reservation?.draft === draft && reservation.held?.phase !== 'warned') ||
    reservation?.held?.previous?.draft === draft
  );
}

/** The red hook supplies only a member and head. Reserve under the same
 * queue command lock as area and lost-job retries, before posting anything. */
export function queueKnownFlake(
  {
    paths,
    run,
    now,
    state,
  }: Pick<StackedRequeueDeps, 'paths' | 'run' | 'now' | 'state'>,
  member: number,
  head: string,
): boolean {
  const file = statePath(paths.root);
  const key = `${member}:${head}`;
  if (existsSync(join(paths.root, 'mergify-landed.off'))) return false;
  return (
    submitQueueCommand({ paths, run }, member, head, 'queue', undefined, {
      reserveCheckedHead: () => {
        const saved = readState(file, state.boundary?.recorded);
        const subject = state.subjects[`pr:${member}`];
        const issues = new Set(subject ? issuesNamedBy(subject) : []);
        if (
          saved.requeued[key] ||
          pullHeldByDecision(REPO, member, issues, state)
        )
          return false;
        // No draft/run identifiers in this hook's queue event.
        saved.requeued[key] = {
          knownFlake: true,
          draft: 0,
          runId: 0,
          posted: false,
          at: now.getTime(),
        };
        saveState(file, saved);
        return true;
      },
    }) !== null
  );
}

interface MemberPull {
  body?: string;
  number?: number;
  state?: string;
  draft?: boolean;
  changed_files?: number;
  labels?: { name: string }[];
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } };
  base?: { ref?: string };
}

function readDraftCommits(run: Runner, draft: number): SpineCommit[] | null {
  try {
    const pages = json<SpineCommit[][]>(run, 'gh', [
      'api',
      `repos/${REPO}/pulls/${draft}/commits?per_page=100`,
      '--paginate',
      '--slurp',
    ]);
    return Array.isArray(pages) ? pages.flat() : null;
  } catch {
    return null;
  }
}

function readDraftRun(
  run: Runner,
  sha: string,
): { runInfo: DraftRunInfo | null; jobs: DraftJob[] | null } | null {
  let runs: DraftRunInfo[];
  try {
    const body = json<{ workflow_runs?: DraftRunInfo[] }>(run, 'gh', [
      'api',
      `repos/${REPO}/actions/runs?head_sha=${sha}&per_page=30`,
    ]);
    runs = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
  } catch {
    return null;
  }
  const ci = runs
    .filter((row) => row.path === `.github/workflows/${PRODUCT.workflows.ci}`)
    .sort(
      (a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? ''),
    )[0];
  if (!ci) return { runInfo: null, jobs: null };
  if (!positiveId(ci.id)) return null;
  if (ci.status !== 'completed' || ci.conclusion === 'success')
    return { runInfo: ci, jobs: null };

  const attempt = positiveId(ci.run_attempt) ? ci.run_attempt : undefined;
  const basePath = attempt
    ? `repos/${REPO}/actions/runs/${ci.id}/attempts/${attempt}/jobs?per_page=100`
    : `repos/${REPO}/actions/runs/${ci.id}/jobs?filter=latest&per_page=100`;
  const all: DraftJob[] = [];
  for (let page = 1; page <= 5; page++) {
    let response: { total_count?: unknown; jobs?: DraftJob[] };
    try {
      response = json<{ total_count?: unknown; jobs?: DraftJob[] }>(run, 'gh', [
        'api',
        `${basePath}&page=${page}`,
      ]);
    } catch {
      return { runInfo: ci, jobs: null };
    }
    if (!Array.isArray(response?.jobs)) return { runInfo: ci, jobs: null };
    all.push(...response.jobs);
    if (
      typeof response.total_count === 'number' &&
      all.length >= response.total_count
    ) {
      return {
        runInfo: ci,
        jobs: all.length === response.total_count ? all : null,
      };
    }
    if (response.jobs.length < 100) return { runInfo: ci, jobs: null };
  }
  return { runInfo: ci, jobs: null };
}

function readPull(run: Runner, number: number): MemberPull | null {
  try {
    const pull = json<MemberPull>(run, 'gh', [
      'api',
      `repos/${REPO}/pulls/${number}`,
    ]);
    return pull?.number === number ? pull : null;
  } catch {
    return null;
  }
}

interface GitHubFileEntry {
  filename?: unknown;
  previous_filename?: unknown;
}

function extractFiles(entries: readonly GitHubFileEntry[]): string[] | null {
  const files: string[] = [];
  for (const entry of entries) {
    if (typeof entry?.filename !== 'string') return null;
    files.push(entry.filename);
    if (entry.previous_filename !== undefined) {
      if (typeof entry.previous_filename !== 'string') return null;
      files.push(entry.previous_filename);
    }
  }
  return [...new Set(files)];
}

function readMemberFiles(
  run: Runner,
  spine: SpineMember,
  pull: MemberPull | null,
): string[] | null {
  // When the PR is still at the exact head merged into the draft, read its
  // complete paginated files list (up to 3,000 files).
  if (
    pull &&
    pull.base?.ref === PRODUCT.base &&
    pull.head?.repo?.full_name === REPO &&
    pull.head?.sha === spine.headSha &&
    typeof pull.changed_files === 'number' &&
    pull.changed_files < PR_FILES_LIMIT
  ) {
    try {
      const pages = json<GitHubFileEntry[][]>(run, 'gh', [
        'api',
        `repos/${REPO}/pulls/${spine.number}/files?per_page=100`,
        '--paginate',
        '--slurp',
      ]);
      const flat = Array.isArray(pages) ? pages.flat() : null;
      if (!flat || flat.length !== pull.changed_files) return null;
      return extractFiles(flat);
    } catch {
      return null;
    }
  }
  // If another member was pushed since the draft closed, compare the draft's
  // own merge commit against its first parent (fail closed at GitHub's 300 cap).
  try {
    const compared = json<{ files?: GitHubFileEntry[] }>(run, 'gh', [
      'api',
      `repos/${REPO}/compare/${spine.baseSha}...${spine.mergeSha}`,
    ]);
    if (
      !Array.isArray(compared?.files) ||
      compared.files.length >= COMPARE_FILES_LIMIT
    )
      return null;
    return extractFiles(compared.files);
  } catch {
    return null;
  }
}

function reviewGatesGreen(run: Runner, head: string): boolean {
  const { name, appId } = PRODUCT.reviewGates;
  try {
    const body = json<{
      check_runs?: {
        id?: unknown;
        name?: unknown;
        head_sha?: unknown;
        status?: unknown;
        conclusion?: unknown;
        app?: { id?: unknown } | null;
      }[];
    }>(run, 'gh', [
      'api',
      `repos/${REPO}/commits/${head}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest&per_page=100`,
    ]);
    const gate = (body.check_runs ?? [])
      .filter(
        (check) =>
          positiveId(check?.id) &&
          check.name === name &&
          check.app?.id === appId,
      )
      .sort((a, b) => Number(b.id) - Number(a.id))[0];
    return (
      gate?.head_sha === head &&
      gate.status === 'completed' &&
      gate.conclusion === 'success'
    );
  } catch {
    return false;
  }
}

function blamedEntry(
  comments: readonly IssueComment[],
): { left: number; code: string } | null {
  const entry = comments
    .filter((comment) => comment.author === MERGE_BOT)
    .map((comment) => queueEntryOf(comment.body))
    .filter((one) => one)
    .at(-1);
  if (entry?.state !== 'dequeued') return null;
  const code = entry.dequeue_reason?.code;
  if (typeof code !== 'string' || !BLAMED_REASONS.has(code)) return null;
  const left = Date.parse(String(entry.left_at));
  return Number.isFinite(left) ? { left, code } : null;
}

function inOtherQueueDraft(
  state: FactoryState,
  member: number,
  draft: number,
): boolean {
  const train = state.subjects[`pr:${member}`]?.fields.train;
  return (
    typeof train === 'string' &&
    train !== `q${draft}` &&
    ['open', 'ci', 'red', 'green'].includes(
      state.subjects[`train:${train}`]?.state ?? '',
    )
  );
}

function alreadyRequeuedByComments(
  comments: readonly IssueComment[],
  head: string,
  left: number,
): boolean {
  const headMarker = areaRequeueHeadMarker(head);
  return comments.some(({ author, body, at }) => {
    if (author !== OWNER) return false;
    if (body.split('\n').some((line) => line.trim() === headMarker))
      return true;
    const verb = queueEngine.parseCommand?.(body);
    return (verb === 'queue' || verb === 'requeue') && Date.parse(at) >= left;
  });
}

export interface PlannedRequeue {
  losses?: LostJob[];
  draft: number;
  draftClosedAt: number;
  dequeuedAt: number;
  runId: number;
  member: number;
  head: string;
  tests: FailingTestEntry[];
  areas: string[];
  mappedMembers: number[];
  comment: string;
  repeated: boolean;
  jobs: string[];
}

export interface StackedRequeuePlan {
  heldSince?: number;
  repeats?: { key: string; runId: number; limits: string[] }[];
  actions: PlannedRequeue[];
  doneDrafts: number[];
  leftDraftClosedAt: number[];
  lines: string[];
  failed: boolean;
  skipped: boolean;
}

export interface StackedRequeueResult {
  lines: string[];
  failed: boolean;
  /** Draft and member pairs whose dequeue is already handled by the factory. */
  requeuedKeys: Set<string>;
}

export interface StackedRequeueDeps {
  paths: Paths;
  run: Runner;
  now: Date;
  write: boolean;
  state: FactoryState;
  /** Inspect losses even in projects without area attribution. */
  allowLostJobs?: boolean;
  /** Absent when the project declares no `ops.testAreas` hook. */
  readAreas?: () => TestAreas | null;
  /** Optional fallback if a suppressed dequeue notice's requeue write fails. */
  notify?: QueueNotify;
  /** Override mainHealth step settings in tests. */
  stepConfig?: {
    checkSteps?: readonly string[];
    testSteps?: readonly string[];
  };
}

/**
 * Inspect closed queue drafts and decide which dequeued members qualify
 * for a one-time requeue. Purely read-only on GitHub and disk so it can run
 * before `readRedReport` without holding back a guilty member's dequeue report.
 */
export function planStackedRequeues(
  deps: StackedRequeueDeps,
): StackedRequeuePlan {
  const { paths, run, now, state, readAreas } = deps;
  const empty = (
    lines: string[] = [],
    failed = false,
    skipped = true,
  ): StackedRequeuePlan => ({
    actions: [],
    doneDrafts: [],
    leftDraftClosedAt: [],
    lines,
    failed,
    skipped,
  });

  if (!readAreas && !deps.allowLostJobs) return empty();
  const lines: string[] = [];
  const say = (line: string) => lines.push(`requeue: ${line}`);
  const off = existsSync(join(paths.root, 'mergify-landed.off'));
  if (deps.write && off) {
    say('switched off by mergify-landed.off, nothing is written');
    return empty(lines, false, true);
  }
  let since: number | null;
  try {
    const limited = rateProblem(run);
    if (limited) {
      say(limited);
      return empty(lines, false, true);
    }
    since = queueSince(run);
  } catch (error) {
    say(`could not read the repository variables: ${(error as Error).message}`);
    return empty(lines, true, true);
  }
  if (since === null) return empty();

  const saved = readState(statePath(paths.root), state.boundary?.recorded);
  const readFloor = Math.max(
    since,
    saved.watermark,
    now.getTime() - BATCH_SETTLE_MIN * 60_000,
  );
  let closed: ClosedDraft[];
  try {
    closed = closedSince<ClosedDraft>(run, readFloor);
  } catch (error) {
    say(`could not read closed pull requests: ${(error as Error).message}`);
    return empty(lines, true, true);
  }

  const drafts = closed
    .filter(
      (pull) =>
        pull &&
        positiveId(pull.number) &&
        typeof pull.head?.ref === 'string' &&
        queueEngine.isDraft({
          branch: pull.head.ref,
          author: pull.user?.login,
        }) &&
        pull.merged_at === null &&
        pull.closed_at !== null &&
        Date.parse(pull.closed_at) >= since! &&
        !saved.done.includes(pull.number),
    )
    .sort((a, b) => Date.parse(a.closed_at!) - Date.parse(b.closed_at!));

  const actions: PlannedRequeue[] = [];
  const repeats: NonNullable<StackedRequeuePlan['repeats']> = [];
  const plannedHeads = new Set<string>();
  const doneDrafts: number[] = [];
  const leftDraftClosedAt: number[] = [];
  let failed = false;
  let inspected = 0;

  let cachedAreas: TestAreas | null | undefined;
  const loadAreas = () => {
    if (cachedAreas === undefined) {
      try {
        cachedAreas = readAreas?.() ?? null;
      } catch {
        cachedAreas = null;
      }
    }
    return cachedAreas;
  };
  const pullCache = new Map<number, MemberPull | null>();
  const getPull = (number: number) => {
    if (!pullCache.has(number)) pullCache.set(number, readPull(run, number));
    return pullCache.get(number)!;
  };
  const filesCache = new Map<string, string[] | null>();
  const getFiles = (spine: SpineMember) => {
    const key = `${spine.number}:${spine.mergeSha}`;
    if (!filesCache.has(key))
      filesCache.set(key, readMemberFiles(run, spine, getPull(spine.number)));
    return filesCache.get(key)!;
  };

  const stepConfig = deps.stepConfig ?? {
    checkSteps: MAIN_HEALTH?.checkSteps,
    testSteps: MAIN_HEALTH?.testSteps,
  };
  const time = now.getTime();

  for (const draft of drafts) {
    const closedAt = Date.parse(draft.closed_at!);
    if (inspected >= REPORTS_PER_PASS) {
      leftDraftClosedAt.push(closedAt);
      continue;
    }
    const label = `queue draft #${draft.number}`;
    const titled = namedByTitle(draft.title ?? '');
    const isBatch = titled.length > 1;
    if (
      time - closedAt >
      (isBatch ? BATCH_SETTLE_MIN : ANNOUNCE_WITHIN_MIN) * 60_000
    ) {
      doneDrafts.push(draft.number);
      continue;
    }

    const commits = readDraftCommits(run, draft.number);
    if (!commits) {
      failed = true;
      leftDraftClosedAt.push(closedAt);
      say(`${label} left: its commits could not be read`);
      continue;
    }
    const spine = verifyMergifySpine(draft, commits);
    if (
      !spine.ok &&
      (spine.reason !== 'not-stacked' || spine.members.length !== 1)
    ) {
      doneDrafts.push(draft.number);
      continue;
    }

    const checked = titled.filter((number) =>
      spine.members.some((member) => member.number === number),
    );
    if (!checked.length) {
      doneDrafts.push(draft.number);
      continue;
    }

    // Check candidate eligibility before reading CI runs, logs, or annotations
    // so only eligible members and possible repeat losses need run reads.
    let holding: number | null = null;
    let unreadable = false;
    const previousLosses: string[] = [];
    const candidates: {
      member: number;
      head: string;
      comments: IssueComment[];
      left: number;
    }[] = [];
    const created = Date.parse(draft.created_at ?? '');
    const checkedLater = (member: number) =>
      closed.some((other) => {
        const at = Date.parse(other.created_at ?? '');
        return (
          other.number !== draft.number &&
          queueEngine.isDraft({
            branch: other.head?.ref,
            author: other.user?.login,
          }) &&
          Number.isFinite(at) &&
          at > created &&
          at <= time &&
          namedByTitle(other.title ?? '').includes(member)
        );
      });

    for (const number of checked) {
      const pull = getPull(number);
      if (!pull) {
        unreadable = true;
        break;
      }
      if (pull.state !== 'open') continue;
      if (
        (pull.labels ?? []).some(({ name }) => name === 'queued') ||
        inOtherQueueDraft(state, number, draft.number)
      ) {
        holding = number;
        continue;
      }
      if (
        pullHeldByDecision(
          REPO,
          number,
          pullLinkedIssues(REPO, pull.body ?? '', pull.head?.ref ?? '', state),
          state,
        )
      )
        continue;
      const spineEntry = spine.members.find((one) => one.number === number)!;
      if (
        isHeldPull(REPO, pull.labels) ||
        pull.draft !== false ||
        pull.base?.ref !== PRODUCT.base ||
        pull.head?.repo?.full_name !== REPO ||
        pull.head?.sha !== spineEntry.headSha ||
        (pull.labels ?? []).some(({ name }) => HOLD_LABELS.has(name))
      )
        continue;

      const comments = issueComments(run, number);
      if (!comments) {
        unreadable = true;
        break;
      }
      const entry = blamedEntry(comments);
      if (
        !entry ||
        !Number.isFinite(created) ||
        entry.left < created ||
        time - entry.left > ANNOUNCE_WITHIN_MIN * 60_000
      )
        continue;
      if (checkedLater(number)) {
        say(`${label}: #${number} was checked by a later draft`);
        continue;
      }
      const head = spineEntry.headSha;
      const key = `${number}:${head}`;
      if (
        saved.requeued[key] ||
        plannedHeads.has(key) ||
        alreadyRequeuedByComments(comments, head, entry.left)
      ) {
        const prior = saved.requeued[key];
        if (
          prior?.posted &&
          prior.lost &&
          !prior.secondRun &&
          created >= Math.floor(prior.at / 1000) * 1000 &&
          prior.held?.previous?.draft !== draft.number &&
          prior.draft !== draft.number
        )
          previousLosses.push(key);
        say(
          `${label}: #${number} already used its requeue on ${head.slice(0, 12)}`,
        );
        continue;
      }
      let pendingCommand: boolean;
      try {
        pendingCommand = hasPendingQueueCommand(paths.root, number, head, {
          since: entry.left,
          commands: ['requeue'],
        });
      } catch {
        unreadable = true;
        break;
      }
      if (pendingCommand) {
        holding = number;
        continue;
      }
      if (!reviewGatesGreen(run, head)) {
        say(
          `${label}: #${number} has no green Review gates on ${head.slice(0, 12)}`,
        );
        continue;
      }
      candidates.push({ member: number, head, comments, left: entry.left });
    }

    if (unreadable) {
      failed = true;
      leftDraftClosedAt.push(closedAt);
      say(`${label} left: a member could not be read`);
      continue;
    }
    if (holding !== null) {
      leftDraftClosedAt.push(closedAt);
      continue;
    }
    if (!candidates.length && !previousLosses.length) {
      doneDrafts.push(draft.number);
      continue;
    }

    const runRead = readDraftRun(run, draft.head.sha);
    if (!runRead) {
      failed = true;
      leftDraftClosedAt.push(closedAt);
      say(`${label} left: its CI run could not be read`);
      continue;
    }
    const failure = classifyDraftRunFailures(
      runRead.runInfo,
      runRead.jobs,
      (jobId) => jobLog(run, REPO, jobId),
      (jobId) => hitItsLimit(run, REPO, jobId),
      stepConfig,
    );
    if (failure.kind === 'pending') {
      leftDraftClosedAt.push(closedAt);
      continue;
    }
    if (failure.kind === 'green') {
      doneDrafts.push(draft.number);
      continue;
    }
    inspected++;
    if (failure.kind === 'not-test-only') {
      say(`${label}: skipped (${failure.reason})`);
      doneDrafts.push(draft.number);
      continue;
    }

    if (failure.kind === 'lost') {
      for (const key of previousLosses)
        repeats.push({
          key,
          runId: failure.runId,
          limits: timedJobs(failure.losses),
        });
    } else if (!spine.ok) {
      doneDrafts.push(draft.number);
      continue;
    }
    if (!candidates.length) {
      doneDrafts.push(draft.number);
      continue;
    }
    const byMember = new Map<number, MemberDecision>();
    if (failure.kind === 'tests') {
      const map = loadAreas();
      if (!map) {
        say(`${label}: skipped (test-areas hook unavailable or malformed)`);
        doneDrafts.push(draft.number);
        continue;
      }

      const memberInputs: DraftMemberInput[] = spine.members.map((one) => ({
        number: one.number,
        head: one.headSha,
        files: getFiles(one),
      }));
      const decisions = decideStackedDraftMembers({
        map,
        members: memberInputs,
        checked: new Set(checked),
        failure,
      });
      for (const decision of decisions) byMember.set(decision.member, decision);
    }
    for (const candidate of candidates) {
      const decision = byMember.get(candidate.member);
      if (
        failure.kind === 'tests' &&
        (!decision || decision.action !== 'requeue')
      ) {
        say(
          `${label}: #${candidate.member} not requeued (${decision?.reason ?? 'skipped'})`,
        );
        continue;
      }
      const comment =
        failure.kind === 'lost'
          ? [
              `Requeuing #${candidate.member} once after queue draft #${draft.number} lost jobs.`,
              `https://github.com/${REPO}/actions/runs/${failure.runId}`,
              ...failure.losses
                .slice(0, TESTS_SHOWN)
                .map(
                  (loss) => `- ${loss.name} on ${loss.runner} (${loss.reason})`,
                ),
              '',
              ...(failure.losses.length > TESTS_SHOWN
                ? [`... (+${failure.losses.length - TESTS_SHOWN} more)`]
                : []),
              areaRequeueMarker(draft.number),
              areaRequeueHeadMarker(candidate.head),
            ].join('\n')
          : formatRequeueComment({
              draft: draft.number,
              runId: failure.runId,
              tests: decision!.failingTests,
              areas: decision!.failingAreas,
              mappedMembers: decision!.mappedMembers,
              head: candidate.head,
            });
      plannedHeads.add(`${candidate.member}:${candidate.head}`);
      actions.push({
        draft: draft.number,
        draftClosedAt: closedAt,
        dequeuedAt: candidate.left,
        runId: failure.runId,
        member: candidate.member,
        head: candidate.head,
        tests: decision?.failingTests ?? [],
        areas: decision?.failingAreas ?? [],
        mappedMembers: decision?.mappedMembers ?? [],
        comment,
        repeated: repeatedlyDequeued(
          candidate.comments,
          runnerLossDrops(
            paths.root,
            candidate.member,
            candidate.head,
            state.boundary?.recorded,
          ),
        ),
        jobs: failure.jobs,
        ...(failure.kind === 'lost' ? { losses: failure.losses } : {}),
      });
    }
    doneDrafts.push(draft.number);
  }

  return {
    actions,
    heldSince: deps.allowLostJobs ? since : undefined,
    repeats,
    doneDrafts,
    leftDraftClosedAt,
    lines,
    failed,
    skipped: false,
  };
}

function deliverPendingNotices(
  file: string,
  saved: RequeueState,
  deps: StackedRequeueDeps,
  say: (line: string) => void,
): boolean {
  if (!deps.notify) return false;
  let failed = false;
  const nowMs = deps.now.getTime();
  let dirty = false;
  for (const [key, entry] of Object.entries(saved.requeued)) {
    const pending = entry.pendingNotice;
    if (!pending) continue;
    if (!entry.held && nowMs - entry.at > ANNOUNCE_WITHIN_MIN * 60_000) {
      delete entry.pendingNotice;
      dirty = true;
      continue;
    }
    const member = Number(key.split(':', 1)[0]);
    if (!positiveId(member)) {
      delete entry.pendingNotice;
      dirty = true;
      continue;
    }
    const owners = ownerRolesOf(deps.state, `pr:${member}`);
    const jobs = [...new Set(pending.jobs)].slice(0, TESTS_SHOWN);
    const fallback = `The factory could not confirm an automatic requeue for #${member} after queue draft #${entry.draft} failed in ${jobs.join(', ')}. Run: https://github.com/${REPO}/actions/runs/${entry.runId}. Check the pull request before retrying.`;
    const missed = notifyDequeue(
      deps.notify,
      owners,
      pending.repeated,
      entry.secondRun
        ? [
            `#${member} lost jobs again at the same head. https://github.com/${REPO}/actions/runs/${entry.runId} and https://github.com/${REPO}/actions/runs/${entry.secondRun}.`,
            ...jobs.map(
              (name) =>
                `${name} hit its time limit twice. The change itself may hang.`,
            ),
          ].join(' ')
        : fallback,
      pending.receipts,
    );
    dirty = true;
    if (!missed.length) {
      delete entry.pendingNotice;
    } else {
      failed = true;
      say(
        `#${member}: could not tell ${missed.join(' and ')} about ${entry.secondRun ? 'repeated loss' : 'unconfirmed requeue'} after queue draft #${entry.draft}`,
      );
    }
  }
  if (dirty) saveState(file, saved);
  return failed;
}

function requeueReason(action: PlannedRequeue) {
  if (action.losses) return `${action.losses.length} lost jobs`;
  return `areas: ${action.areas.join(', ')}; mapped: ${numbered(action.mappedMembers)}`;
}

// A second slot is available only for two proven runner losses. Keeping the
// earlier timestamp makes the window slide without resetting it on each tick.
const DAY_MS = 24 * 60 * 60_000;
const RECEIPT_WAIT_MS = 5 * 60_000;

function runnerLoss(sha: string, deps: StackedRequeueDeps) {
  const ci = readDraftRun(deps.run, sha);
  // The closed-draft classifier also accepts limits, cancellations and missing
  // verdicts. None may justify removing a member that Mergify still holds.
  if (
    !ci?.jobs ||
    ci.runInfo?.conclusion !== 'failure' ||
    ci.jobs.some(
      (job) =>
        !job ||
        job.status !== 'completed' ||
        !job.name ||
        !positiveId(job.id) ||
        !['success', 'skipped', 'failure'].includes(job.conclusion ?? ''),
    )
  )
    return null;
  const failure = classifyDraftRunFailures(
    ci.runInfo,
    ci.jobs,
    () => ({ code: 1, stdout: '' }),
    (id) => hitItsLimit(deps.run, REPO, id),
    deps.stepConfig ?? MAIN_HEALTH ?? undefined,
  );
  return failure.kind === 'lost' &&
    failure.losses.length &&
    failure.losses.every((loss) => loss.reason === 'runner lost')
    ? { id: failure.runId, attempt: ci.runInfo?.run_attempt }
    : null;
}

function availableRetry(
  prior: RequeueRecord | undefined,
  draft: number,
  now: number,
) {
  if (!prior) return true;
  if (
    !prior.runnerOnly ||
    !prior.posted ||
    prior.pendingNotice ||
    prior.draft === draft
  )
    return false;
  if (!prior.held) return !prior.secondRun;
  if (prior.held.phase !== 'confirmed' || prior.held.previous?.draft === draft)
    return false;
  return (
    !prior.secondRun ||
    (prior.held.previous && now - prior.held.previous.at >= DAY_MS)
  );
}

function eligibleForRetry(
  deps: StackedRequeueDeps,
  member: number,
  head: string,
  queued: boolean,
) {
  const pull = readPull(deps.run, member);
  return (
    pull?.state === 'open' &&
    pull.draft === false &&
    pull.head?.sha === head &&
    pull.base?.ref === PRODUCT.base &&
    pull.head.repo?.full_name === REPO &&
    Array.isArray(pull.labels) &&
    pull.labels.some((l) => l.name === 'queued') === queued &&
    !pull.labels.some((l) => HOLD_LABELS.has(l.name) && l.name !== 'queued') &&
    !isHeldPull(
      REPO,
      pull.labels.filter((l) => l.name !== 'queued'),
    ) &&
    !pullHeldByDecision(
      REPO,
      member,
      pullLinkedIssues(REPO, pull.body ?? '', pull.head.ref ?? '', deps.state),
      deps.state,
    ) &&
    reviewGatesGreen(deps.run, head)
  );
}

function liveDraft(run: Runner, number: number, sha: string, member: number) {
  const draft = json<ClosedDraft>(run, 'gh', [
    'api',
    `repos/${REPO}/pulls/${number}`,
  ]);
  const named = namedByTitle(draft.title ?? '');
  return draft.number === number &&
    draft.state === 'open' &&
    draft.head?.sha === sha &&
    draft.base?.ref === PRODUCT.base &&
    queueEngine.isDraft({
      branch: draft.head.ref,
      author: draft.user?.login,
    }) &&
    named.length === 1 &&
    named[0] === member
    ? draft
    : null;
}

function currentEntry(run: Runner, member: number) {
  const comments = issueComments(run, member);
  if (!comments) return null;
  for (const comment of [...comments].reverse()) {
    if (comment.author !== MERGE_BOT) continue;
    const entry = queueEntryOf(comment.body);
    if (entry !== undefined) return entry;
  }
  return null;
}

function stillDropped(
  run: Runner,
  member: number,
  queuedAt: string,
  left: number,
) {
  const status = currentEntry(run, member);
  return (
    status?.state === 'dequeued' &&
    status.queued_at === queuedAt &&
    Date.parse(String(status.left_at)) === left
  );
}

function stillQueued(run: Runner, member: number, queuedAt: string) {
  const status = currentEntry(run, member);
  return status?.state === 'queued' && status.queued_at === queuedAt;
}

// Command intent reaches disk first. After an ambiguous write, inspect the
// queue entry on a later pass. Never infer success from the old queued label.
function resumeHeld(
  deps: StackedRequeueDeps,
  saved: RequeueState,
  key: string,
  entry: RequeueRecord,
  say: (line: string) => void,
) {
  const held = entry.held!;
  const [number, head] = key.split(':') as [string, string];
  const member = Number(number);
  const file = statePath(deps.paths.root);
  const overdue = deps.now.getTime() - entry.at >= RECEIPT_WAIT_MS;
  try {
    const status = currentEntry(deps.run, member);
    if (
      status?.state === 'queued' &&
      Date.parse(String(status.queued_at)) > Date.parse(held.queuedAt) &&
      readPull(deps.run, member)?.head?.sha === head
    ) {
      held.phase = 'confirmed';
      entry.posted = true;
      saveState(file, saved);
      return;
    }
    const left = Date.parse(String(status?.left_at));
    if (
      held.phase === 'dequeue' &&
      status?.state === 'dequeued' &&
      status.queued_at === held.queuedAt &&
      left >= Math.floor(entry.at / 1000) * 1000 &&
      eligibleForRetry(deps, member, head, false)
    ) {
      const id = submitQueueCommand(
        { paths: deps.paths, run: deps.run },
        member,
        head,
        'requeue',
        undefined,
        {
          once: true,
          notifyOwner: false,
          supersedeQueueBefore: left,
          reserve: () => {
            const latest = readState(file, deps.state.boundary?.recorded);
            Object.assign(saved.requeued, latest.requeued);
            const fresh = saved.requeued[key];
            if (
              fresh?.draft !== entry.draft ||
              fresh.held?.phase !== 'dequeue' ||
              existsSync(join(deps.paths.root, 'mergify-landed.off')) ||
              !eligibleForRetry(deps, member, head, false) ||
              !stillDropped(deps.run, member, held.queuedAt, left)
            )
              return false;
            fresh.held.phase = 'queue';
            fresh.at = deps.now.getTime();
            saveState(file, saved);
            return true;
          },
        },
      );
      if (id !== null) {
        saved.requeued[key]!.posted = true;
        saveState(file, saved);
        say(
          `requeued #${member} at ${head.slice(0, 12)} after runner loss on queue draft #${entry.draft}`,
        );
        return;
      }
    }
    if (!overdue) return;
  } catch {
    // The next pass can confirm a lost receipt, but must never post again.
    if (!overdue) return;
  }
  const fresh = saved.requeued[key];
  if (
    !fresh?.held ||
    fresh.draft !== entry.draft ||
    fresh.held.phase === 'confirmed' ||
    fresh.held.phase === 'warned'
  )
    return;
  fresh.held.phase = 'warned';
  fresh.at = deps.now.getTime();
  fresh.pendingNotice = {
    repeated: false,
    receipts: [],
    jobs: ['runner loss'],
  };
  saveState(file, saved);
}

function markHeld(keys: Set<string>, key: string, record: RequeueRecord) {
  const member = key.split(':')[0];
  if (record.held?.phase !== 'warned') keys.add(`${record.draft}:${member}`);
  if (record.held?.previous)
    keys.add(`${record.held.previous.draft}:${member}`);
}

function recoverHeldDrafts(
  deps: StackedRequeueDeps,
  saved: RequeueState,
  since: number,
  keys: Set<string>,
  say: (line: string) => void,
) {
  const { paths, run, state } = deps;
  const file = statePath(paths.root);
  const now = deps.now.getTime();
  for (const [key, record] of Object.entries(saved.requeued)) {
    if (!record.held) continue;
    if (record.held.phase === 'queue' || record.held.phase === 'dequeue')
      resumeHeld(deps, saved, key, record, say);
    // The timeout may have returned this very entry to ordinary reporting.
    markHeld(keys, key, saved.requeued[key]!);
  }

  let inspected = 0;
  for (const [subject, train] of Object.entries(state.subjects)) {
    const draft = Number(/^train:q([1-9]\d*)$/.exec(subject)?.[1]);
    const checking = train.fields.checking;
    const sha = train.fields.head;
    if (
      !positiveId(draft) ||
      train.state !== 'red' ||
      !Array.isArray(checking) ||
      checking.length !== 1 ||
      typeof sha !== 'string' ||
      !SHA.test(sha)
    )
      continue;
    const member = Number(checking[0]);
    if (!positiveId(member) || inOtherQueueDraft(state, member, draft))
      continue;
    if (inspected++ >= REPORTS_PER_PASS) break;
    try {
      const live = liveDraft(run, draft, sha, member);
      if (!live || !(Date.parse(live.created_at ?? '') >= since)) continue;
      const commits = readDraftCommits(run, draft);
      if (!commits) continue;
      const spine = verifyMergifySpine(live, commits, 'open');
      if (!spine.ok && spine.reason !== 'not-stacked') continue;
      const tip = spine.members.at(-1);
      if (tip?.number !== member) continue;
      const head = tip.headSha;
      const key = `${member}:${head}`;
      const prior = saved.requeued[key];
      if (!availableRetry(prior, draft, now)) continue;
      const failure = runnerLoss(sha, deps);
      if (
        !failure ||
        failure.id === prior?.runId ||
        failure.id === prior?.secondRun
      )
        continue;
      if (!eligibleForRetry(deps, member, head, true)) continue;
      const status = currentEntry(run, member);
      const queuedAt = status?.queued_at;
      if (
        status?.state !== 'queued' ||
        !queuedAt ||
        !(Date.parse(queuedAt) <= Date.parse(live.created_at!)) ||
        (prior && Date.parse(queuedAt) <= prior.at)
      )
        continue;
      const previous = prior?.held?.previous;
      if (previous && now - previous.at < DAY_MS && now - prior.at < DAY_MS) {
        prior.secondRun = failure.id;
        prior.pendingNotice = { repeated: true, receipts: [], jobs: [] };
        saveState(file, saved);
        continue;
      }
      withLock(join(paths.root, 'queue-commands.lock'), () => {
        const latest = readState(file, state.boundary?.recorded);
        Object.assign(saved.requeued, latest.requeued);
        const latestRun = runnerLoss(sha, deps);
        if (
          latestRun?.id !== failure.id ||
          latestRun.attempt !== failure.attempt ||
          saved.requeued[key]?.draft !== prior?.draft ||
          saved.requeued[key]?.at !== prior?.at ||
          hasPendingQueueCommand(paths.root, member, head, {
            since: Date.parse(queuedAt),
          }) ||
          !eligibleForRetry(deps, member, head, true) ||
          !stillQueued(run, member, queuedAt) ||
          !liveDraft(run, draft, sha, member) ||
          existsSync(join(paths.root, 'mergify-landed.off'))
        )
          return;
        saved.requeued[key] = {
          draft,
          runId: failure.id,
          at: now,
          posted: false,
          lost: true,
          runnerOnly: true,
          held: {
            phase: 'dequeue',
            queuedAt,
            ...(prior && now - prior.at < DAY_MS
              ? {
                  previous: {
                    draft: prior.draft,
                    at: prior.at,
                    queuedAt: prior.held?.queuedAt,
                  },
                }
              : {}),
          },
        };
        saveState(file, saved);
        keys.add(`${draft}:${member}`);
        const receipt = productQueueEngine(run).dequeue(
          { repo: REPO, number: member, head },
          'runner lost',
        );
        if (!receipt.ok) throw new Error('missing dequeue receipt');
      });
    } catch {
      say(`could not verify recovery of queue draft #${draft}`);
    }
  }
}

/**
 * Execute a previously planned stacked-draft requeue pass. Reserves each
 * `(member, head)` durably on disk inside `queue-commands.lock` before posting
 * the explanatory comment and `@mergifyio requeue`.
 */
export function applyStackedRequeues(
  deps: StackedRequeueDeps,
  plan: StackedRequeuePlan,
): StackedRequeueResult {
  const lines = [...plan.lines];
  let failed = plan.failed;
  const requeuedKeys = new Set<string>();
  const say = (line: string) => lines.push(`requeue: ${line}`);
  const write =
    deps.write && !existsSync(join(deps.paths.root, 'mergify-landed.off'));

  if (write) {
    const file = statePath(deps.paths.root);
    if (existsSync(file)) {
      const existing = readState(file, deps.state.boundary?.recorded);
      if (deliverPendingNotices(file, existing, deps, say)) failed = true;
    }
  }

  // Keep the hook from reporting a reserved member even when a rate limit
  // or an unreadable closed-draft list prevents new commands on this pass.
  if (plan.skipped) {
    if (write) {
      const saved = readState(
        statePath(deps.paths.root),
        deps.state.boundary?.recorded,
      );
      for (const [key, entry] of Object.entries(saved.requeued)) {
        if (entry.held) markHeld(requeuedKeys, key, entry);
      }
    }
    return { lines, failed, requeuedKeys };
  }

  if (!write) {
    for (const action of plan.actions)
      say(
        `would requeue #${action.member} at ${action.head.slice(0, 12)} after queue draft #${action.draft} (${requeueReason(action)})`,
      );
    return { lines, failed, requeuedKeys };
  }

  ensureRoot(deps.paths);
  const file = statePath(deps.paths.root);
  const saved = readState(file, deps.state.boundary?.recorded);
  const nowMs = deps.now.getTime();
  if (plan.heldSince !== undefined) {
    recoverHeldDrafts(deps, saved, plan.heldSince, requeuedKeys, say);
    if (deliverPendingNotices(file, saved, deps, say)) failed = true;
  }
  const incompleteDrafts = new Set<number>();
  const leftClosedAt = [...plan.leftDraftClosedAt];

  for (const repeat of plan.repeats ?? []) {
    const prior = saved.requeued[repeat.key];
    if (
      !prior?.posted ||
      !prior.lost ||
      prior.secondRun ||
      prior.runId === repeat.runId
    )
      continue;
    prior.secondRun = repeat.runId;
    prior.at = nowMs;
    prior.pendingNotice = {
      repeated: true,
      receipts: [],
      jobs: [
        ...new Set(
          repeat.limits.filter((name) => prior.limits?.includes(name)),
        ),
      ].slice(0, TESTS_SHOWN),
    };
    saveState(file, saved);
    if (deliverPendingNotices(file, saved, deps, say)) failed = true;
  }

  for (const action of plan.actions) {
    const key = `${action.member}:${action.head}`;
    if (saved.requeued[key]) {
      say(
        `#${action.member} already used its requeue on ${action.head.slice(0, 12)}`,
      );
      continue;
    }
    let reserved = false;
    try {
      const commentId = submitQueueCommand(
        { paths: deps.paths, run: deps.run },
        action.member,
        action.head,
        'requeue',
        action.comment,
        {
          notifyOwner: false,
          supersedeQueueBefore: action.dequeuedAt,
          reserve: (pull) => {
            // The hook may have claimed this head after planning but before
            // submitQueueCommand acquired queue-commands.lock.
            const latest = readState(file, deps.state.boundary?.recorded);
            Object.assign(saved.requeued, latest.requeued);
            if (
              saved.requeued[key] ||
              isHeldPull(REPO, pull.labels) ||
              pullHeldByDecision(
                REPO,
                action.member,
                pullLinkedIssues(
                  REPO,
                  pull.body ?? '',
                  pull.head?.ref ?? '',
                  deps.state,
                ),
                deps.state,
              ) ||
              (pull.labels ?? []).some(({ name }) => HOLD_LABELS.has(name))
            )
              return false;
            saved.requeued[key] = {
              draft: action.draft,
              runId: action.runId,
              at: nowMs,
              posted: false,
            };
            saveState(file, saved);
            reserved = true;
            return true;
          },
        },
      );
      if (commentId === null) {
        incompleteDrafts.add(action.draft);
        leftClosedAt.push(action.draftClosedAt);
        say(
          `#${action.member} at ${action.head.slice(0, 12)}: deferred (no longer eligible or command in flight)`,
        );
        continue;
      }
      saved.requeued[key] = {
        draft: action.draft,
        runId: action.runId,
        at: nowMs,
        posted: true,
        runnerOnly: action.losses?.every(
          (loss) => loss.reason === 'runner lost',
        ),
        ...(action.losses
          ? { lost: true, limits: timedJobs(action.losses) }
          : {}),
      };
      saveState(file, saved);
      requeuedKeys.add(`${action.draft}:${action.member}`);
      say(
        `requeued #${action.member} at ${action.head.slice(0, 12)} after queue draft #${action.draft} (${requeueReason(action)})`,
      );
    } catch {
      failed = true;
      incompleteDrafts.add(action.draft);
      leftClosedAt.push(action.draftClosedAt);
      say(
        `#${action.member} at ${action.head.slice(0, 12)}: could not confirm requeue after queue draft #${action.draft}`,
      );
      if (reserved) {
        const safeJobs = [...new Set(action.jobs)]
          .slice(0, TESTS_SHOWN)
          .map((name) =>
            SAFE_JOB.test(name) ? name : '(job name withheld: see the run)',
          );
        saved.requeued[key] = {
          draft: action.draft,
          runId: action.runId,
          at: nowMs,
          posted: false,
          pendingNotice: {
            receipts: [],
            repeated: action.repeated,
            jobs: safeJobs,
          },
        };
        saveState(file, saved);
        if (deliverPendingNotices(file, saved, deps, say)) failed = true;
      }
    }
  }

  for (const draft of plan.doneDrafts)
    if (!incompleteDrafts.has(draft)) saved.done.push(draft);
  saved.watermark = advanceWatermark(saved.watermark, deps.now, leftClosedAt);
  saveState(file, saved);
  return { lines, failed, requeuedKeys };
}

/** Convenience entry point for running plan + apply together. */
export function requeueStackedDrafts(
  deps: StackedRequeueDeps,
): StackedRequeueResult {
  return applyStackedRequeues(deps, planStackedRequeues(deps));
}
