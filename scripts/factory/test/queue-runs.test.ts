import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { Context } from '../collect.ts';
import { emptyState } from '../fold.ts';
import { factoryPaths } from '../log.ts';
import { FACTORY_PATHS } from '../project.ts';
import {
  classifyCancelledQueueAttempt,
  queueRuns,
  readQueueRuns,
  rootFailures,
} from '../queue-runs.ts';

const now = new Date('2026-12-10T13:30:00Z');
const jobPath = /\/actions\/runs\/2\/attempts\/\d+\/jobs\?per_page=100$/;

function setup() {
  const root = testTempDir('queue-runs-');
  const calls: string[] = [];
  const rate = { limit: 5000, remaining: 4550 };
  const runs = [
    ['mergify/merge-queue/aaa', 'failure'],
    ['mergify/merge-queue/bbb', 'cancelled'],
    ['mergify/merge-queue/ccc', 'success'],
    ['frontend-a/change', 'failure'],
  ];
  const api: { total_count?: unknown; workflow_runs: unknown[] } = {
    total_count: 101,
    workflow_runs: runs.map(([head_branch, conclusion], index) => ({
      id: index + 1,
      run_attempt: 1,
      head_branch,
      conclusion,
      updated_at: '2026-12-10T13:00:00Z',
    })),
  };
  const jobs = {
    total_count: 2,
    jobs: [
      { name: 'checks-web', conclusion: 'success' },
      { name: 'Local stack browser tests', conclusion: 'cancelled' },
    ],
  };
  const context: Context = {
    now,
    paths: factoryPaths({ FACTORY_HOME: root }),
    state: emptyState(),
    env: {},
    run: (_, [, target]) => {
      calls.push(target);
      let body: unknown = api;
      if (target === 'rate_limit') body = { resources: { core: rate } };
      if (jobPath.test(target)) body = jobs;
      return { code: 0, stdout: JSON.stringify(body), stderr: '' };
    },
  };
  return { root, context, calls, rate, api, jobs };
}

describe('queue CI run history', () => {
  test('records how many pull requests each failed draft checked, from the run title', () => {
    const { root, context, api, jobs } = setup();
    api.total_count = api.workflow_runs.length;
    jobs.jobs[0]!.conclusion = 'failure';
    const [failed, cancelled] = api.workflow_runs as Record<string, unknown>[];
    // As Mergify titles a batch draft and a single draft (the product issue 5104).
    // The real batch draft #2583's title.
    failed!.display_title =
      'merge queue: checking #2501 + #2505 + #2506 together on probe/civ2-queue (34d946b)';
    cancelled!.display_title =
      'merge queue: checking #5115 on main (7987468), stacked on #5112';

    queueRuns.collect(context);

    expect(readQueueRuns(root)?.runs).toEqual([
      { at: '2026-12-10T13:00:00Z', result: 'failed', checked: 3 },
      {
        at: '2026-12-10T13:00:00Z',
        result: 'failed',
        checkedAttempt: '2/1',
        checked: 1,
      },
    ]);
    expect(rootFailures(readQueueRuns(root)!.runs)).toEqual({
      failed: 2,
      batches: 1,
    });
  });

  test('drops a saved run whose member count is not a positive whole number', () => {
    const { root } = setup();
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'queue-runs.json'),
      JSON.stringify({
        version: 2,
        at: now.toISOString(),
        complete: true,
        runs: [
          { at: now.toISOString(), result: 'failed', checked: 0 },
          { at: now.toISOString(), result: 'failed', checked: 2 },
        ],
      }),
    );
    expect(readQueueRuns(root)).toEqual({
      version: 2,
      at: now.toISOString(),
      complete: false,
      runs: [{ at: now.toISOString(), result: 'failed', checked: 2 }],
    });
  });

  test('collects only Mergify CI failures and cancellations and caches partial results', () => {
    const { root, context, calls } = setup();
    expect(readQueueRuns(root)).toBeNull();
    queueRuns.collect(context);
    const endpoint = new URL(calls[1]!, 'https://api.github.com/');
    expect(endpoint.pathname).toMatch(/\/actions\/workflows\/ci\.yml\/runs$/);
    expect(Object.fromEntries(endpoint.searchParams)).toEqual({
      actor: 'mergify[bot]',
      event: 'pull_request',
      status: 'completed',
      created: '>=2026-12-10T05:30:00.000Z',
      per_page: '100',
    });
    expect(readQueueRuns(root)).toEqual({
      version: 2,
      at: now.toISOString(),
      complete: false,
      runs: [
        { at: '2026-12-10T13:00:00Z', result: 'failed' },
        {
          at: '2026-12-10T13:00:00Z',
          result: 'cancelled',
          checkedAttempt: '2/1',
        },
      ],
    });
    queueRuns.collect({ ...context, now: new Date('2026-12-10T13:38:00Z') });
    expect(calls).toHaveLength(3);
  });

  test.each([
    [91000000001, 'cancelled'],
    [91000000002, 'failed'],
  ])('replays GitHub queue CI run %i attempt 1 as %s', (id, expected) => {
    const { root, context, api } = setup();
    api.workflow_runs = [{ ...(api.workflow_runs[1] as object), id }];
    api.total_count = 1;
    const fixture = new URL(
      `./fixtures/queue-runs/${id}-attempt-1.json`,
      import.meta.url,
    );
    const run = context.run;
    queueRuns.collect({
      ...context,
      run: (command, args) =>
        args[1]?.endsWith(`/runs/${id}/attempts/1/jobs?per_page=100`)
          ? { code: 0, stdout: readFileSync(fixture, 'utf8'), stderr: '' }
          : run(command, args),
    });
    expect(readQueueRuns(root)).toMatchObject({
      complete: true,
      runs: [{ result: expected, checkedAttempt: `${id}/1` }],
    });
  });

  test.each([
    ['cancelled', 'skipped', 'success', 'cancelled'],
    ['cancelled', 'skipped', 'failure', 'failed'],
    ['success', 'skipped', 'cancelled', 'failed'],
    ['success', 'cancelled', 'success', 'cancelled'],
  ] as const)(
    'classifies placement %s, classification %s and watcher %s as %s',
    (placement, classification, watcher, expected) => {
      const { root, context, api, jobs, calls } = setup();
      api.workflow_runs = [api.workflow_runs[1]];
      api.total_count = 1;
      jobs.jobs = [
        completedJob('Prepare CI placement', placement),
        completedJob('Classify changed paths', classification),
        failedStep('CI result', "Report the run's result"),
        completedJob('train-watch', watcher),
      ];
      jobs.total_count = jobs.jobs.length;

      queueRuns.collect(context);

      expect(calls.at(-1)).toMatch(
        /\/runs\/2\/attempts\/1\/jobs\?per_page=100$/,
      );
      expect(readQueueRuns(root)).toMatchObject({
        complete: true,
        runs: [{ result: expected, checkedAttempt: '2/1' }],
      });
      expect(rootFailures(readQueueRuns(root)!.runs)).toEqual({
        failed: expected === 'failed' ? 1 : 0,
        batches: 0,
      });
    },
  );

  test('counts watcher-cancelled runs as failures when a job failed', () => {
    const { root, context, jobs, api } = setup();
    api.total_count = api.workflow_runs.length;
    jobs.jobs[0]!.conclusion = 'failure';

    queueRuns.collect(context);

    expect(readQueueRuns(root)).toMatchObject({
      complete: true,
      runs: [
        { at: '2026-12-10T13:00:00Z', result: 'failed' },
        { at: '2026-12-10T13:00:00Z', result: 'failed' },
      ],
    });
  });

  test('reuses checked outcomes but inspects a new attempt of the same run', () => {
    const { root, context, api, calls, jobs } = setup();
    queueRuns.collect(context);
    queueRuns.collect({ ...context, now: new Date('2026-12-10T13:40:00Z') });
    expect(calls.filter((target) => jobPath.test(target))).toHaveLength(1);

    const cancelled = api.workflow_runs[1] as { run_attempt: number };
    cancelled.run_attempt = 2;
    jobs.jobs[0]!.conclusion = 'failure';
    queueRuns.collect({ ...context, now: new Date('2026-12-10T13:50:00Z') });

    expect(calls.at(-1)).toMatch(/\/attempts\/2\/jobs/);
    expect(readQueueRuns(root)?.runs[1]?.result).toBe('failed');
  });

  test('reports unreadable attempts as unknown and retries', () => {
    const { root, context, api } = setup();
    api.total_count = api.workflow_runs.length;
    const healthy = context.run;
    queueRuns.collect({
      ...context,
      run: (command, args) =>
        jobPath.test(args[1]!)
          ? { code: 1, stdout: '', stderr: 'unavailable' }
          : healthy(command, args),
    });
    expect(readQueueRuns(root)).toMatchObject({
      complete: false,
      runs: [
        { result: 'failed' },
        { result: 'unknown', checkedAttempt: '2/1' },
      ],
    });

    queueRuns.collect({ ...context, now: new Date('2026-12-10T13:40:00Z') });
    expect(readQueueRuns(root)).toMatchObject({
      complete: true,
      runs: [{ result: 'failed' }, { result: 'cancelled' }],
    });
  });

  test('refuses a write to the default factory home under Vitest', () => {
    const { context, root } = setup();
    const defaultRoot = join(root, FACTORY_PATHS.home);
    mkdirSync(defaultRoot, { recursive: true });
    const paths = factoryPaths({ FACTORY_HOME: defaultRoot });
    vi.stubEnv('HOME', root);
    try {
      expect(() => queueRuns.collect({ ...context, paths })).toThrow(
        'refusing the real factory home',
      );
      expect(existsSync(join(defaultRoot, 'queue-runs.json'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('creates the cache and a fresh root with owner-only permissions', () => {
    const { context, root } = setup();
    const fresh = join(root, 'new');
    const paths = factoryPaths({ FACTORY_HOME: fresh });
    queueRuns.collect({ ...context, paths });
    expect(statSync(fresh).mode & 0o777).toBe(0o700);
    expect(statSync(join(fresh, 'queue-runs.json')).mode & 0o777).toBe(0o600);
  });

  test('keeps valid outcomes if some branches or rows are missing', () => {
    const { context, api, root } = setup();
    api.workflow_runs.push(null, {
      head_branch: null,
      updated_at: '2026-12-10T13:00:00Z',
      conclusion: 'failure',
    });
    api.total_count = api.workflow_runs.length;
    queueRuns.collect(context);
    expect(readQueueRuns(root)).toMatchObject({
      complete: false,
      runs: [
        { at: '2026-12-10T13:00:00Z', result: 'failed' },
        { at: '2026-12-10T13:00:00Z', result: 'cancelled' },
      ],
    });
  });

  test('reports a complete count when GitHub returns every run', () => {
    const { context, api, root } = setup();
    api.total_count = api.workflow_runs.length;
    queueRuns.collect(context);
    expect(readQueueRuns(root)).toMatchObject({ complete: true });
  });

  test.each([undefined, 1.5, -1, '4'])(
    'marks results partial when the reported total is %j',
    (total) => {
      const { context, api, root } = setup();
      api.total_count = total;
      queueRuns.collect(context);
      expect(readQueueRuns(root)).toMatchObject({ complete: false });
    },
  );

  test.each([null, {}, { workflow_runs: {} }])(
    'keeps the previous cache when GitHub returns %j',
    (malformed: unknown) => {
      const { context, root } = setup();
      queueRuns.collect(context);
      const before = readQueueRuns(root);
      const run = context.run;
      context.run = (command, args) =>
        args[1] === 'rate_limit'
          ? run(command, args)
          : { code: 0, stdout: JSON.stringify(malformed), stderr: '' };
      const result = queueRuns.collect({
        ...context,
        now: new Date('2026-12-10T14:00:00Z'),
      });
      expect(result.skipped).toContain('run list');
      expect(readQueueRuns(root)).toEqual(before);
    },
  );

  test('ignores corrupt cached rows and reports the retained counts as partial', () => {
    const { root } = setup();
    const valid = { at: now.toISOString(), result: 'cancelled' };
    writeFileSync(
      join(root, 'queue-runs.json'),
      JSON.stringify({
        version: 2,
        at: now.toISOString(),
        complete: true,
        runs: [
          { at: 'invalid timestamp', result: 'failed' },
          { at: now.toISOString(), result: 'invalid' },
          null,
          valid,
        ],
      }),
    );
    expect(readQueueRuns(root)).toEqual({
      version: 2,
      at: now.toISOString(),
      complete: false,
      runs: [valid],
    });
  });

  test('rechecks a legacy cached classification even within the refresh period', () => {
    const { context, root, calls } = setup();
    writeFileSync(
      join(root, 'queue-runs.json'),
      JSON.stringify({
        at: now.toISOString(),
        complete: true,
        runs: [
          { at: now.toISOString(), result: 'failed', checkedAttempt: '2/1' },
        ],
      }),
    );

    expect(readQueueRuns(root)).toBeNull();
    queueRuns.collect(context);

    expect(calls.filter((target) => jobPath.test(target))).toHaveLength(1);
    expect(readQueueRuns(root)?.runs[1]).toMatchObject({
      result: 'cancelled',
      checkedAttempt: '2/1',
    });
  });

  test('preserves the previous CI history if the shared rate limit is low', () => {
    const { context, root, calls, rate } = setup();
    queueRuns.collect(context);
    const before = readQueueRuns(root);
    rate.remaining = 100;
    const result = queueRuns.collect({
      ...context,
      now: new Date('2026-12-10T14:00:00Z'),
    });
    expect(result.skipped).toContain('REST');
    expect(calls).toHaveLength(4);
    expect(readQueueRuns(root)).toEqual(before);
  });
});

const completedJob = (name: string, conclusion: string) => ({
  name,
  conclusion,
});
const failedStep = (job: string, step: string) => ({
  ...completedJob(job, 'failure'),
  steps: [{ name: step, conclusion: 'failure' }],
});
const chromiumShard = 'Local stack browser tests (shard 3)';

describe('failures of summary jobs on cancelled CI attempts', () => {
  test.each([
    ['criterion-coverage', 'Require a report from every shard', chromiumShard],
    ['Local browser tests', 'Report the required browser check', chromiumShard],
    ['checks', 'Report the required checks', 'checks-web'],
    ['CI result', "Report the run's result", 'checks-web'],
  ])('keeps %s red when its producers succeeded', (job, step, producer) => {
    const jobs = [
      failedStep(job, step),
      completedJob(producer, 'success'),
      completedJob('train-watch', 'cancelled'),
    ];
    expect(
      classifyCancelledQueueAttempt({ total_count: jobs.length, jobs }),
    ).toBe('failed');
  });

  test.each(['Require the base coverage checker', 'Check acceptance criteria'])(
    'keeps criterion failure in %s even with a cancelled shard',
    (step) => {
      const jobs = [
        failedStep('criterion-coverage', step),
        completedJob(chromiumShard, 'cancelled'),
      ];
      expect(
        classifyCancelledQueueAttempt({ total_count: jobs.length, jobs }),
      ).toBe('failed');
    },
  );

  // The example project's product.browserReportJobs.
  test.each([
    ['Full-run criterion coverage', 'Require a report from every shard'],
    ['CI result', "Report the run's result"],
  ])(
    "reads %s as cancelled when a job of the project's browserReportJobs was cancelled, and only such a job",
    (job, step) => {
      const classify = (producer: string) => {
        const jobs = [
          failedStep(job, step),
          completedJob(chromiumShard, 'success'),
          completedJob(producer, 'cancelled'),
        ];
        return classifyCancelledQueueAttempt({
          total_count: jobs.length,
          jobs,
        });
      };
      for (const producer of [
        'Accessibility scans (2)',
        'Visual baselines on the private pool (1)',
        'Lighthouse mobile budgets',
      ])
        expect(classify(producer), producer).toBe('cancelled');
      expect(classify('Lighthouse desktop budgets')).toBe('failed');
    },
  );

  test('does not attribute a missing Chromium report to a cancelled WebKit shard', () => {
    const jobs = [
      failedStep('criterion-coverage', 'Require a report from every shard'),
      completedJob(chromiumShard, 'success'),
      completedJob('Local stack browser tests (webkit 1)', 'cancelled'),
    ];
    expect(
      classifyCancelledQueueAttempt({ total_count: jobs.length, jobs }),
    ).toBe('failed');
  });

  test('does not infer cancellation or root failure from missing job or step evidence', () => {
    const missingStep = completedJob('criterion-coverage', 'failure');
    const missingProducer = failedStep(
      'criterion-coverage',
      'Require a report from every shard',
    );
    const shard = completedJob(chromiumShard, 'cancelled');
    expect(
      classifyCancelledQueueAttempt({
        total_count: 2,
        jobs: [missingStep, shard],
      }),
    ).toBe('unknown');
    expect(
      classifyCancelledQueueAttempt({
        total_count: 1,
        jobs: [missingProducer],
      }),
    ).toBe('unknown');
    expect(
      classifyCancelledQueueAttempt({
        total_count: 3,
        jobs: [missingProducer, shard],
      }),
    ).toBe('unknown');
    expect(classifyCancelledQueueAttempt({ total_count: 1, jobs: [] })).toBe(
      'unknown',
    );
  });

  test('retains a proven shard failure even with a partial job page', () => {
    expect(
      classifyCancelledQueueAttempt({
        total_count: 100,
        jobs: [completedJob(chromiumShard, 'failure')],
      }),
    ).toBe('failed');
  });
});
