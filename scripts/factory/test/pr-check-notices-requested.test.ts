// Check notices on a head with several Draft runs. Under a check request
// (issue 34), a workflow whose push run (the cheap stage) and requested run
// (the heavy jobs) report through one gate job is green on a head only when
// the requested checks passed on it. A run that failed on its own is told at
// once, even while a newer run of the head is pending (issue 73).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { factoryPaths } from '../log.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { draftChecksGreen, prCheckNotices } from '../pr-check-notices.ts';
import { FACTORY, PRODUCT } from '../project.ts';
import type { CheckRequestSettings } from '../project-types.ts';
import type { Runner } from '../runner.ts';

const owner = '3c1f0a52-7d4e-4b8a-9e61-0f2d5c7a8b90';
const head = 'c'.repeat(40);
const branch = 'backend-a/issue-61-20261223-0900';
const number = 61;
const subject = `${PRODUCT.repo}#${number}`;
const label: CheckRequestSettings = {
  kind: 'label',
  label: 'run-heavy',
  checks: ['Heavy suite'],
  alsoRequired: ['Draft checks'],
};

interface Job {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  steps?: { name: string; conclusion: string | null }[];
}
const job = (name: string, conclusion = 'success'): Job => ({
  name,
  status: 'completed',
  conclusion,
});

interface Run {
  id: number;
  attempt?: number;
  event?: 'pull_request' | 'workflow_dispatch';
  status?: string;
  conclusion: string | null;
  jobs: Job[];
  totalCount?: number;
  /** The run's head repository and branch, when not the pull request's own. */
  repo?: string;
  branch?: string;
}

/** A push's run: the gate passed, the heavy jobs skipped. */
const cheap = (id: number, heavy = 'Heavy suite'): Run => ({
  id,
  conclusion: 'success',
  jobs: [job('Draft inputs'), job('Draft checks'), job(heavy, 'skipped')],
});
/** The requested run: the gate after the heavy jobs. */
const requested = (
  id: number,
  conclusion = 'success',
  event: Run['event'] = 'pull_request',
): Run => ({
  id,
  event,
  conclusion,
  jobs: [
    job('Draft inputs'),
    job('Heavy suite', conclusion),
    job('Draft checks', conclusion),
  ],
});

function fixture(settings: CheckRequestSettings | null = label) {
  const began = new Date(Date.now() - 120000).toISOString();
  const stateFile = join(testTempDir('pr-check-requested-'), 'notices.json');
  const runs: Run[] = [];
  const notices: string[] = [];
  /** The live owner sessions, and what a delivery to the owner returns. */
  const owners = new Set([owner]);
  const sleepers = new Map<string, { role: string; issue: string | null }>();
  const reloads: (boolean | undefined)[] = [];
  const listing = { omitted: 0 };
  const delivery: { result: boolean | 'absent' } = { result: true };
  let annotationReads = 0;
  const log = { text: '', code: 0, reads: 0 };

  const run = vi.fn<Runner>((command, args) => {
    expect(command).toBe('gh');
    const path = args[1]!;
    const answer = (value: unknown) => ({
      stdout: JSON.stringify(value),
      stderr: '',
      code: 0,
    });
    if (path === 'rate_limit') return answer({ resources: {} });
    if (path.startsWith(`repos/${FACTORY.repo}/pulls?state=open&`))
      return answer([]);
    const at = path.slice(`repos/${PRODUCT.repo}/`.length);
    if (at === 'actions/jobs/541') return answer(runs[0]!.jobs[0]);
    if (at === 'actions/jobs/541/logs') {
      log.reads++;
      return { code: log.code, stderr: '', stdout: log.text };
    }
    if (at.startsWith('check-runs/541/annotations')) {
      if (log.text || log.code)
        return answer([
          {
            annotation_level: 'failure',
            message: 'Process completed with exit code 1.',
          },
        ]);
      if (annotationReads++ === 0) throw new Error('temporary failure');
      return answer([
        { annotation_level: 'failure', message: 'Out of memory' },
      ]);
    }
    if (at.startsWith('commits?sha=')) {
      const query = new URLSearchParams(at.split('?')[1]);
      expect(query.get('sha')).toBe(PRODUCT.base);
      expect(query.get('until')).toBe(began);
      return answer([
        { sha: 'c'.repeat(40), commit: { committer: { date: began } } },
      ]);
    }
    if (at === 'pulls/' + number + '/files?per_page=100')
      return answer([{ filename: 'src/one.ts' }]);
    if (at === 'pulls/' + number + '/commits?per_page=100')
      return answer([{ sha: head }]);
    const pull = {
      number,
      state: 'open',
      draft: true,
      mergeable: true,
      title: 'A draft',
      body: `<!-- factory-owner: ${owner} -->`,
      labels: [],
      base: {
        sha: 'b'.repeat(40),
        ref: PRODUCT.base,
        repo: { full_name: PRODUCT.repo },
      },
      head: { sha: head, ref: branch, repo: { full_name: PRODUCT.repo } },
    };
    if (at.startsWith('pulls?state=open&')) return answer([pull]);
    if (at === `pulls/${number}`) return answer(pull);
    if (at.startsWith(`commits/${head}/check-runs?`))
      return answer({ check_runs: [] });
    if (at.startsWith('actions/workflows/draft-checks.yml/runs?')) {
      const query = Object.fromEntries(new URLSearchParams(at.split('?')[1]));
      if (!query.head_sha) return answer({ workflow_runs: [] });
      expect(query).toMatchObject({ branch, head_sha: head });
      const listed = runs
        .filter((one) => (one.event ?? 'pull_request') === query.event)
        .map((one) => ({
          id: one.id,
          path: '.github/workflows/draft-checks.yml',
          created_at: began,
          run_started_at: new Date(Date.parse(began) + 45000).toISOString(),
          run_attempt: one.attempt ?? 1,
          event: one.event ?? 'pull_request',
          status: one.status ?? 'completed',
          conclusion: one.status === 'in_progress' ? null : one.conclusion,
          head_sha: head,
          head_branch: one.branch ?? branch,
          head_repository: { full_name: one.repo ?? PRODUCT.repo },
          pull_requests:
            (one.event ?? 'pull_request') === 'pull_request'
              ? [{ number }]
              : [],
        }));
      return answer({
        workflow_runs: listed,
        total_count: listed.length + listing.omitted,
      });
    }
    const jobs =
      /^actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?per_page=100$/.exec(at);
    const found =
      jobs &&
      runs.find(
        (one) =>
          one.id === Number(jobs[1]) && (one.attempt ?? 1) === Number(jobs[2]),
      );
    if (found)
      return answer({
        jobs: found.jobs,
        total_count: found.totalCount ?? found.jobs.length,
      });
    throw new Error(`unexpected call ${path}`);
  });
  const tick = (paths?: ReturnType<typeof factoryPaths>) =>
    prCheckNotices({
      paths,
      run,
      stateFile,
      owners,
      sleepers,
      notify: (to, text, reload) => {
        reloads.push(reload);
        expect(to).toBe(owner);
        if (delivery.result === true) notices.push(text);
        return delivery.result;
      },
      out: () => {},
      checkRequest: settings,
    });
  const green = (file = stateFile) =>
    draftChecksGreen(
      run,
      file,
      { number, headRefOid: head, headRefName: branch },
      settings,
    );
  const jobReads = (id: number, attempt = 1) =>
    run.mock.calls.filter(([, args]) =>
      args[1]?.endsWith(
        `/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`,
      ),
    ).length;
  const recorded = () =>
    (
      JSON.parse(readFileSync(stateFile, 'utf8')) as Record<
        string,
        { unrequested?: string[] }
      >
    )[subject]?.unrequested;
  const runsQueries = (event: string) =>
    run.mock.calls.filter(
      ([, args]) =>
        args[1]?.includes('/actions/workflows/') &&
        args[1].includes(`event=${event}`),
    ).length;
  const fresh = () => join(testTempDir('pr-check-requested-'), 'none.json');
  return {
    runs,
    notices,
    log,
    owners,
    sleepers,
    reloads,
    listing,
    delivery,
    tick,
    green,
    jobReads,
    evidenceRoot: () => factoryPaths({ FACTORY_HOME: stateFile + '.home' }),
    runsQueries,
    fresh,
    recorded,
    stateFile,
  };
}

const notice = (result: 'green' | 'red', id: number, failed = '') =>
  `Draft checks ${result} for ${subject} at ${head}.${failed} https://github.com/${PRODUCT.repo}/actions/runs/${id}`;

test('a cheap run green with the requested run not yet there is not green, and the head stays watched', () => {
  const { runs, notices, tick, green, jobReads, fresh } = fixture();
  runs.push(cheap(100));
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  // The cheap run's jobs are read once, then remembered for this head.
  expect(jobReads(100)).toBe(1);
  expect(green()).toBe(false);
  expect(green(fresh())).toBe(false);

  // The requested run starts: still not green, still watched.
  runs.push({ ...requested(101), status: 'in_progress' });
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  expect(green(fresh())).toBe(false);
});

test('the requested run green sends one green notice, and the head reads green', () => {
  const { runs, notices, tick, green, fresh } = fixture();
  runs.push(cheap(100));
  expect(tick()).toBe(true);
  runs.push(requested(101));
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('green', 101)]);
  expect(green()).toBe(true);
  expect(green(fresh())).toBe(true);

  // A later label change's cheap run on the same head leaves it green.
  runs.push(cheap(102));
  expect(green(fresh())).toBe(true);
});

const cancelled = (id: number): Run => ({
  id,
  conclusion: 'cancelled',
  jobs: [],
});
const skipped = (id: number): Run => ({ id, conclusion: 'skipped', jobs: [] });

function storeCancellation(stateFile: string) {
  writeFileSync(
    stateFile,
    JSON.stringify({
      [subject]: {
        owner,
        head,
        result: 'red',
        unrequested: ['102/1'],
        workflow: { runId: 101, attempt: 1, failedJobs: [], pending: [] },
      },
    }),
  );
}

test.each([false, true])(
  'a light success supersedes a cancellation and exposes the full green (stored red %s)',
  (stored) => {
    const { runs, tick, notices, green, stateFile, jobReads } = fixture();
    runs.push(requested(100), cancelled(101), cheap(102), skipped(103));
    if (stored) storeCancellation(stateFile);
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    expect(notices).toEqual([notice('green', 100)]);
    expect(green()).toBe(true);
    expect(jobReads(101)).toBe(0);
  },
);

test.each(['missing', 'rerun', 'pending'])(
  'a stored red still holds an older green when the replacement history is %s',
  (reason) => {
    const { runs, tick, notices, stateFile } = fixture();
    runs.push(requested(100), cheap(102));
    if (reason !== 'missing')
      runs.push({ ...cancelled(101), attempt: reason === 'rerun' ? 2 : 1 });
    if (reason === 'pending') runs.push(pendingRun(103));
    storeCancellation(stateFile);
    expect(tick()).toBe(true);
    expect(notices).toEqual([]);
  },
);

test('an early required failure remains red when a light successor cancels that attempt', () => {
  const { runs, tick, notices, stateFile } = fixture();
  const active = pendingRun(101, 'in_progress');
  active.jobs.push(job('Heavy suite', 'failure'));
  runs.push(requested(100), active);
  expect(tick()).toBe(true);
  expect(notices[0]).toContain('Failed in Heavy suite.');
  Object.assign(active, cancelled(101), { status: 'completed' });
  runs.push(cheap(102));
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(1);
  expect(JSON.parse(readFileSync(stateFile, 'utf8'))[subject].result).toBe(
    'red',
  );
});

test.each([true, false])(
  'a reminder reloads only a sleeping owner (asleep %s)',
  (asleep) => {
    const { sleepers, runs, tick, reloads } = fixture();
    if (asleep) {
      sleepers.set(owner, { role: 'backend-a', issue: '61' });
    }
    runs.push(cancelled(100), cheap(101));
    expect(tick()).toBe(true);
    expect(reloads).toEqual([asleep ? true : undefined]);
  },
);

test('a truncated listing can hide a full result and withholds the reminder', () => {
  const { runs, tick, notices, listing } = fixture();
  listing.omitted = 1;
  runs.push(cancelled(100), cheap(101));
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
});

test('a pending retry notice comes first and the same cancelled attempt waits for the retry to start', () => {
  const { runs, tick, notices, stateFile } = fixture();
  const saveRetry = (waitUntil: number, cancelNoticePending: boolean) =>
    writeFileSync(
      stateFile,
      JSON.stringify({
        [subject]: {
          owner,
          head,
          retry: { runId: 100, attempt: 1, waitUntil, cancelNoticePending },
        },
      }),
    );
  runs.push(cancelled(100), cheap(101));
  saveRetry(Date.now() + 60000, true);
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    expect.stringContaining('reran cancelled Draft checks'),
  ]);
  saveRetry(0, false);
  expect(tick()).toBe(true);
  expect(notices[1]).toContain('request-checks');
});

test('a recovered cancellation receipt never exposes an older failure', () => {
  const { runs, tick, notices } = fixture();
  runs.push(requested(100, 'failure'), cancelled(101));
  expect(tick()).toBe(true);
  runs.push(cheap(102));
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    notice('red', 101, ' GitHub gave no recognized failed job.'),
  ]);
});

test('a light success after cancellation without a full result tells the owner how to ask again', () => {
  const { runs, tick, notices, green } = fixture();
  runs.push(cancelled(100), cheap(101));
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    expect.stringContaining(
      'Requested checks did not finish. Run crewmill-task request-checks pr:61',
    ),
  ]);
  expect(green()).toBe(false);
  runs.push(requested(102));
  expect(tick()).toBe(true);
  expect(notices[1]).toBe(notice('green', 102));
});

test('only skipped runs after a cancellation leave it decisive', () => {
  const { runs, tick, notices } = fixture();
  runs.push(requested(100), cancelled(101), skipped(102));
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    notice('red', 101, ' GitHub gave no recognized failed job.'),
  ]);
});

test('a newer failure still beats the full green behind a cancellation', () => {
  const { runs, tick, notices, green } = fixture();
  runs.push(
    requested(100),
    cancelled(101),
    requested(102, 'failure'),
    cheap(103),
  );
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('red', 102, ' Failed in Draft checks.')]);
  expect(green()).toBe(false);
});

test('a failed prerequisite and skipped gates send one red notice on repeated reads', () => {
  const { runs, notices, tick } = fixture();
  runs.push({
    ...requested(101, 'failure'),
    jobs: [
      job('Draft inputs', 'failure'),
      job('Heavy suite', 'skipped'),
      job('Draft checks', 'skipped'),
    ],
  });
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('red', 101, ' Failed in Draft inputs.')]);
});

test('the requested run red sends a red notice', () => {
  const { runs, notices, tick, green, fresh } = fixture();
  runs.push(cheap(100));
  expect(tick()).toBe(true);
  runs.push(requested(101, 'failure'));
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('red', 101, ' Failed in Draft checks.')]);
  expect(green()).toBe(false);
  expect(green(fresh())).toBe(false);
});

test('a cheap run red sends its red notice at once', () => {
  const { runs, notices, tick } = fixture();
  runs.push({
    ...cheap(100),
    conclusion: 'failure',
    jobs: [job('Draft inputs', 'failure'), job('Heavy suite', 'skipped')],
  });
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('red', 100, ' Failed in Draft inputs.')]);
});

test('a requested check from a called workflow skipped on the push run is not green', () => {
  const { runs, notices, tick, green, fresh } = fixture({
    ...label,
    checks: ['Heavy / Heavy suite'],
  });
  runs.push(cheap(100, 'Heavy'));
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  runs.push({
    id: 101,
    conclusion: 'success',
    jobs: [
      job('Draft inputs'),
      job('Heavy / Heavy suite'),
      job('Draft checks'),
    ],
  });
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('green', 101)]);
  expect(green(fresh())).toBe(true);
});

test('a request that dispatches the Draft workflow counts its dispatch run of the head', () => {
  const { runs, notices, tick, green, fresh, runsQueries } = fixture({
    kind: 'dispatch',
    workflow: 'draft-checks.yml',
    checks: ['Heavy suite'],
  });
  runs.push(cheap(100));
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  // A dispatch run of another repository's head or another branch is not
  // this pull request's.
  runs.push(
    { ...requested(98, 'success', 'workflow_dispatch'), repo: 'other/fork' },
    { ...requested(99, 'success', 'workflow_dispatch'), branch: 'other' },
  );
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  expect(green(fresh())).toBe(false);
  runs.push(requested(101, 'success', 'workflow_dispatch'));
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('green', 101)]);
  expect(green(fresh())).toBe(true);
  expect(runsQueries('workflow_dispatch')).toBeGreaterThan(0);
});

test('a request whose checks another workflow runs leaves the Draft checks notice as before', () => {
  const { runs, notices, tick, green, fresh, runsQueries } = fixture({
    kind: 'dispatch',
    workflow: 'heavy.yml',
    checks: ['Heavy suite'],
  });
  runs.push({ id: 100, conclusion: 'success', jobs: [job('Draft checks')] });
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('green', 100)]);
  expect(green(fresh())).toBe(true);
  expect(runsQueries('workflow_dispatch')).toBe(0);
});

test('a project without a check request has the cheap run green at once', () => {
  const { runs, notices, tick, green, fresh, runsQueries } = fixture(null);
  runs.push(cheap(100));
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('green', 100)]);
  expect(green()).toBe(true);
  expect(green(fresh())).toBe(true);
  expect(runsQueries('workflow_dispatch')).toBe(0);
});

test('a rerun of a passed-over run is read again, and the record keeps only the listed runs', () => {
  const { runs, notices, tick, jobReads, recorded } = fixture();
  runs.push(cheap(100));
  expect(tick()).toBe(true);
  expect(recorded()).toEqual(['100/1']);

  // A rerun is a new attempt of the same run: its jobs are read once more.
  runs.splice(0, 1, { ...cheap(100), attempt: 2 });
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(jobReads(100, 2)).toBe(1);
  expect(recorded()).toEqual(['100/2']);

  // A run no longer listed for the head leaves the record.
  runs.splice(0, 1, { ...requested(101), status: 'in_progress' });
  expect(tick()).toBe(true);
  expect(recorded()).toBeUndefined();
  expect(notices).toEqual([]);
});

test.each([
  ['the bare name', 'Heavy suite', ['Heavy suite (1)', 'Heavy suite (2)']],
  [
    'its name template',
    'Heavy suite ${{ matrix.shard }} of ${{ matrix.total }}',
    ['Heavy suite 1 of 2', 'Heavy suite 2 of 2'],
  ],
  [
    'an expression with braces in it',
    "Heavy suite ${{ format('{0}', matrix.shard) }}",
    ['Heavy suite 1', 'Heavy suite 2'],
  ],
  [
    'a template whose expression may be empty',
    'Heavy suite${{ matrix.suffix }}',
    ['Heavy suite'],
  ],
  [
    'the bare name of a called workflow caller',
    'Heavy',
    ['Heavy (1) / suite', 'Heavy (2) / suite'],
  ],
  [
    'the name template of a called workflow caller',
    'Heavy (${{ matrix.shard }})',
    ['Heavy (1) / suite', 'Heavy (2) / suite'],
  ],
])(
  'a skipped matrix job listed under %s on the push run is not green',
  (_, skipped, checks) => {
    const { runs, notices, tick, green, fresh } = fixture({ ...label, checks });
    runs.push(cheap(100, skipped));
    expect(tick()).toBe(true);
    expect(notices).toEqual([]);
    expect(green(fresh())).toBe(false);
    runs.push({
      id: 101,
      conclusion: 'success',
      jobs: [
        job('Draft inputs'),
        ...checks.map((name) => job(name)),
        job('Draft checks'),
      ],
    });
    expect(tick()).toBe(true);
    expect(notices).toEqual([notice('green', 101)]);
    expect(green(fresh())).toBe(true);
  },
);

test('a job that only resembles a requested check leaves it to another workflow', () => {
  // Not skipped, or a template whose literal parts differ: neither stands for
  // the requested check, so the push run's gate is the head's green.
  const { runs, notices, tick } = fixture({
    ...label,
    checks: ['Heavy suite (1)', 'Heavy suite 1 of 2'],
  });
  runs.push({
    id: 100,
    conclusion: 'success',
    jobs: [
      job('Heavy suite'),
      job('Heavy run ${{ matrix.shard }} of ${{ matrix.total }}', 'skipped'),
      job('Draft checks'),
    ],
  });
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('green', 100)]);
});

const stillRunning = (id: number, requested = false) =>
  ` Run ${id} on this head is still running, and its green${requested ? ' with the requested checks' : ''} or a different failure will be reported.`;
/** A run of the head GitHub has not finished: queued or in progress. */
const pendingRun = (id: number, status = 'queued'): Run => ({
  id,
  status,
  conclusion: null,
  jobs: [],
});

test('a partial page of jobs defers a required failure until the list is complete', () => {
  const { runs, notices, tick } = fixture();
  const active = pendingRun(101, 'in_progress');
  runs.push(active);
  active.jobs.push(job('Heavy suite', 'failure'));
  active.totalCount = 101;
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  delete active.totalCount;
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(1);
});

test('a cancelled required job waits for the run to finish', () => {
  const { runs, notices, tick } = fixture();
  const active = pendingRun(101, 'in_progress');
  runs.push(active);
  active.jobs.push(job('Heavy suite', 'cancelled'));
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
});

test('the first required failure wakes the owner once while other jobs run', () => {
  const { runs, notices, tick } = fixture();
  const active = pendingRun(101, 'in_progress');
  runs.push(active);
  active.jobs.push(job('Optional', 'failure'), {
    name: 'Draft checks',
    status: 'in_progress',
    conclusion: null,
  });
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  active.jobs.push({ ...job('Heavy suite', 'failure'), id: 123 });
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain('Failed in Heavy suite.');
  expect(notices[0]).toContain('Other jobs are still running');
  expect(notices[0]).toContain('/actions/runs/101/job/123');
  active.jobs[1] = job('Draft checks', 'failure');
  expect(tick()).toBe(true);
  active.status = 'completed';
  active.conclusion = 'failure';
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(1);
});

test('a draft slot refusal waits for the automatic retry while other jobs run', () => {
  const { runs, notices, tick } = fixture(null);
  const active = pendingRun(101, 'in_progress');
  runs.push(active);
  active.jobs.push(
    {
      ...job('Draft checks', 'failure'),
      steps: [{ name: 'Require a draft slot', conclusion: 'failure' }],
    },
    { name: 'Other', status: 'in_progress', conclusion: null },
  );
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
});

const finish = (run: Run, done: Run) => Object.assign(run, done);

test.each(['failure', 'timed_out'])(
  'an older run that ended in %s is told at once while a newer run is pending, and the newer green after it',
  (conclusion) => {
    const { runs, notices, tick, green, fresh } = fixture(null);
    runs.push(
      {
        id: 100,
        conclusion,
        jobs: [job('Draft inputs'), job('Draft checks', 'failure')],
      },
      pendingRun(101),
    );
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    expect(notices).toEqual([
      notice('red', 100, ` Failed in Draft checks.${stillRunning(101)}`),
    ]);
    expect(green()).toBe(false);
    expect(green(fresh())).toBe(false);

    runs[1]!.status = 'in_progress';
    expect(tick()).toBe(true);
    expect(notices).toHaveLength(1);

    finish(runs[1]!, {
      id: 101,
      status: 'completed',
      conclusion: 'success',
      jobs: [job('Draft inputs'), job('Draft checks')],
    });
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    expect(notices).toEqual([
      notice('red', 100, ` Failed in Draft checks.${stillRunning(101)}`),
      notice('green', 101),
    ]);
    expect(green()).toBe(true);
    expect(green(fresh())).toBe(true);
  },
);

test.each([
  ['its owner session is gone', 'gone'],
  ['the delivery to its owner is absent', 'absent'],
] as const)(
  'a head told red early reads green after the newer green when %s (issue 110)',
  (_case, how) => {
    const { runs, notices, owners, delivery, tick, green, fresh } =
      fixture(null);
    runs.push(
      {
        id: 100,
        conclusion: 'failure',
        jobs: [job('Draft checks', 'failure')],
      },
      pendingRun(101),
    );
    expect(tick()).toBe(true);
    expect(notices).toEqual([
      notice('red', 100, ` Failed in Draft checks.${stillRunning(101)}`),
    ]);
    expect(green()).toBe(false);

    // The owner ends before the newer run's green is told.
    if (how === 'gone') {
      owners.clear();
      owners.add('0'.repeat(8) + owner.slice(8));
    } else delivery.result = 'absent';
    finish(runs[1]!, {
      id: 101,
      status: 'completed',
      conclusion: 'success',
      jobs: [job('Draft checks')],
    });
    expect(tick()).toBe(true);
    expect(notices).toHaveLength(1);
    expect(green()).toBe(true);
    expect(green(fresh())).toBe(true);
  },
);

test('the newer run red after a red told early sends no second red', () => {
  const { runs, notices, tick, jobReads } = fixture(null);
  runs.push(
    { id: 100, conclusion: 'failure', jobs: [job('Draft checks', 'failure')] },
    pendingRun(101),
  );
  expect(tick()).toBe(true);
  const red = notice(
    'red',
    100,
    ` Failed in Draft checks.${stillRunning(101)}`,
  );
  expect(notices).toEqual([red]);

  finish(runs[1]!, {
    id: 101,
    status: 'completed',
    conclusion: 'failure',
    jobs: [job('Draft checks', 'failure')],
  });
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([red]);
  // Its jobs are read once, for a refused draft slot, then not again.
  expect(jobReads(101)).toBe(1);
});

test('an older green waits for a newer pending run, as before', () => {
  const { runs, notices, tick, green, fresh, jobReads } = fixture(null);
  runs.push(
    { id: 100, conclusion: 'success', jobs: [job('Draft checks')] },
    pendingRun(101, 'in_progress'),
  );
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  expect(green(fresh())).toBe(false);
  // With no check request, a held green needs no read of its jobs.
  expect(jobReads(100)).toBe(0);

  finish(runs[1]!, {
    id: 101,
    status: 'completed',
    conclusion: 'success',
    jobs: [job('Draft checks')],
  });
  expect(tick()).toBe(true);
  expect(notices).toEqual([notice('green', 101)]);
});

test('the requested run red is told while a later push run is pending', () => {
  const { runs, notices, tick, green, fresh } = fixture();
  runs.push(cheap(100), requested(101, 'failure'), pendingRun(102));
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  const red = notice(
    'red',
    101,
    ` Failed in Draft checks.${stillRunning(102, true)}`,
  );
  expect(notices).toEqual([red]);

  // The push run's gate passes with the heavy jobs skipped: the requested
  // checks still failed on this head, so no green follows.
  finish(runs[2]!, { ...cheap(102), status: 'completed' });
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([red]);
  expect(green(fresh())).toBe(false);
});

test.each([
  [
    'cancelled, as a concurrency group leaves the run a newer one replaced',
    { conclusion: 'cancelled', jobs: [job('Draft checks', 'cancelled')] },
  ],
  [
    'refused a draft slot, which the newer run asks for again',
    {
      conclusion: 'failure',
      jobs: [
        job('Draft inputs'),
        {
          ...job('Draft checks', 'failure'),
          steps: [
            { name: 'Set up job', conclusion: 'success' },
            { name: 'Require a draft slot', conclusion: 'failure' },
          ],
        },
      ],
    },
  ],
])(
  'an older run %s waits for the newer pending run',
  (_, older: Omit<Run, 'id'>) => {
    const { runs, notices, tick } = fixture(null);
    runs.push({ id: 100, ...older }, pendingRun(101));
    // No rerun is asked for: the fixture refuses any other request.
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    expect(notices).toEqual([]);

    finish(runs[1]!, {
      id: 101,
      status: 'completed',
      conclusion: 'failure',
      jobs: [job('Draft checks', 'failure')],
    });
    expect(tick()).toBe(true);
    expect(notices).toEqual([notice('red', 101, ' Failed in Draft checks.')]);
  },
);

test('a pending run failing elsewhere reports its new cause once', () => {
  const { runs, notices, tick } = fixture(null);
  runs.push(
    { id: 100, conclusion: 'failure', jobs: [job('Draft checks', 'failure')] },
    pendingRun(101),
  );
  expect(tick()).toBe(true);
  finish(runs[1]!, {
    id: 101,
    status: 'completed',
    conclusion: 'failure',
    jobs: [job('Draft inputs', 'failure')],
  });
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    notice('red', 100, ` Failed in Draft checks.${stillRunning(101)}`),
    notice('red', 101, ' Failed in Draft inputs.'),
  ]);
});

test('a skipped run and an intervening cancellation leave only the newest decisive red', () => {
  const { runs, notices, tick, jobReads } = fixture(null);
  const failure = (id: number) => ({
    id,
    conclusion: 'failure',
    jobs: [job('Draft checks', 'failure')],
  });
  runs.push(failure(100));
  expect(tick()).toBe(true);
  runs.push(
    {
      id: 101,
      conclusion: 'cancelled',
      jobs: [job('Draft checks', 'cancelled')],
    },
    { id: 102, conclusion: 'skipped', jobs: [] },
    failure(103),
    failure(104),
  );
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    notice('red', 100, ' Failed in Draft checks.'),
    notice('red', 104, ' Failed in Draft checks.'),
  ]);
  expect(jobReads(101) + jobReads(102) + jobReads(103)).toBe(0);
});

test('silencing the same pending cause does not silence a later description edit', () => {
  const { runs, notices, tick } = fixture(null);
  const failed = (id: number) => ({
    id,
    status: 'completed',
    conclusion: 'failure',
    jobs: [job('Draft checks', 'failure')],
  });
  runs.push(failed(100), pendingRun(101));
  expect(tick()).toBe(true);
  runs.push(pendingRun(102));
  finish(runs[1]!, failed(101));
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(1);
  finish(runs[2]!, failed(102));
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    notice('red', 100, ` Failed in Draft checks.${stillRunning(101)}`),
    notice('red', 102, ' Failed in Draft checks.'),
  ]);
});

test('a requested workflow job outside the built-in list uses the base at run start and retries just the evidence', () => {
  const { w, paths } = failedCustomJob();
  expect(w.tick(paths)).toBe(true);
  expect(w.notices[0]).toContain('red');
  expect(w.tick(paths)).toBe(true);
  expect(w.tick(paths)).toBe(true);
  expect(w.notices).toHaveLength(1);
  const ledger = readFileSync(join(paths.root, 'shared-checks.json'), 'utf8');
  expect(ledger).toContain('Heavy suite');
  const incidents = Object.values(JSON.parse(ledger).faults);
  expect(incidents).toEqual([
    expect.objectContaining({
      samples: [expect.objectContaining({ pr: number })],
    }),
  ]);
  expect(ledger).toContain('c'.repeat(40));
  expect(ledger).not.toContain('b'.repeat(40));
});

function failedCustomJob() {
  const w = fixture();
  const paths = w.evidenceRoot();
  mkdirSync(paths.root, { recursive: true });
  const red = requested(73, 'failure');
  red.attempt = 2;
  red.jobs = [
    {
      ...job('Heavy suite', 'failure'),
      id: 541,
      started_at: new Date(Date.now() - 60000).toISOString(),
      steps: [{ name: 'Compile', conclusion: 'failure' }],
    } as Job,
  ];
  w.runs.push(red);
  return { w, paths };
}
test.each([
  ['command not found', false],
  ['fail when disk full', false],
  ['TS2322 https://example.org/build.ts', false],
  ['PASS /work/app/app/test.js warns when disk full', false],
  ['could not resolve host', false],
  [' ✓ warns when disk full', false],
  ['PASS warns when disk full', false],
  ['FATAL ERROR: Reached heap limit Allocation failed', true],
  ['FAIL src/cart.test.ts', true],
  ['##[error]No space left on device', true],
  ['##[error]https://example.org/path/spec.js:7:4 error TS2322', false],
] as const)(
  'watcher selects only diagnostic log records for %s',
  (line, expected) => {
    const { w, paths } = failedCustomJob();
    w.delivery.result = 'absent';
    w.log.text = [
      '2026-12-30T05:21:01.151Z Included Software: https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md',
      '2026-12-30T05:21:02.151Z ' + line,
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    for (let attempt = 0; attempt < 6; attempt++) w.tick(paths);
    expect(w.log.reads).toBe(1);
    expect(w.notices).toHaveLength(0);
    const path = join(paths.root, 'shared-checks.json');
    const ledger = existsSync(path) ? readFileSync(path, 'utf8') : '';
    expect(ledger.includes('Heavy suite')).toBe(expected);
    expect(ledger).not.toContain('runner-images');
    w.delivery.result = true;
    expect(w.tick(paths)).toBe(true);
    expect(w.notices).toHaveLength(1);
    expect(w.log.reads).toBe(1);
  },
);
test('an unreadable log is tried three times even while the usual notice cannot reach the owner', () => {
  const { w, paths } = failedCustomJob();
  w.log.code = 1;
  w.delivery.result = 'absent';
  for (let attempt = 0; attempt < 8; attempt++) w.tick(paths);
  expect(w.log.reads).toBe(3);
  expect(w.notices).toHaveLength(0);
  expect(existsSync(join(paths.root, 'shared-checks.json'))).toBe(false);
});
