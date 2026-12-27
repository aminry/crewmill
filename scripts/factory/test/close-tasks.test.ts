import { projectFixture } from './project-fixture.ts';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, test } from 'vitest';
import { CLOSES_PER_PASS, closeTasks, greenNightly } from '../close-tasks.ts';
import { collect } from '../collect.ts';
import { plan } from '../collectors/plan.ts';
import { buildModel } from '../dashboard/src/model.ts';
import { renderViewsHtml, viewDataOf } from '../dashboard/test/page.tsx';
import type { FactoryState } from '../dashboard/src/types.ts';
import { factoryPaths, type Paths } from '../log.ts';
import type { Runner } from '../runner.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { NIGHTLY_DEFERRED_JOBS, PRODUCT, PRODUCT_REPO } from '../project.ts';
import { claimCollectStart } from '../projects.ts';
import { readCollectSchedule } from '../collect-schedule.ts';

const sha = (digit: string) => digit.repeat(40);
const ok = (value: unknown) => ({
  code: 0,
  stdout: typeof value === 'string' ? value : JSON.stringify(value),
  stderr: '',
});

interface Issue {
  state?: string;
  stateReason?: string;
  title?: string;
  labels?: string[];
}
interface Job {
  name: string;
  conclusion: string;
}
const greenJobs: Job[] = [
  { name: 'Visual baselines', conclusion: 'skipped' },
  { name: 'Visual baselines on the private pool (1)', conclusion: 'success' },
  { name: 'Accessibility scans (1)', conclusion: 'success' },
  { name: 'Lighthouse mobile budgets', conclusion: 'success' },
  { name: 'Full-run criterion coverage', conclusion: 'success' },
];

interface World {
  /** Main's first-parent commits, oldest first. */
  main: [string, string, string][];
  nightlies: { id: number; head: string; jobs?: Job[]; event?: string }[];
  /** The landing commits each nightly head holds. */
  holds: Record<string, string[]>;
  issues: Record<number, Issue>;
  remaining: number;
  closeFails: number[];
  calls: string[][];
}

let world: World;
let paths: Paths;
const at = new Date('2026-12-02T10:00:00Z');

const run: Runner = (command, args) => {
  world.calls.push([command, ...args]);
  if (command === 'git' && args[0] === 'log')
    return ok(
      world.main
        .map(
          ([digit, when, subject]) =>
            `${sha(digit)}\t${Date.parse(when) / 1000}\t${subject}`,
        )
        .reverse()
        .join('\n'),
    );
  if (command === 'git' && args[0] === 'merge-base') {
    const [, , commit, head] = args;
    return {
      code: world.holds[head!]?.includes(commit!) ? 0 : 1,
      stdout: '',
      stderr: '',
    };
  }
  if (args[0] === 'api' && args[1] === 'rate_limit')
    return ok({
      resources: {
        core: { limit: 5000, remaining: world.remaining },
        graphql: { limit: 5000, remaining: world.remaining },
      },
    });
  if (args[0] === 'api' && args[1]!.includes('/jobs?')) {
    const id = Number(/runs\/(\d+)\/jobs/.exec(args[1]!)![1]);
    return ok({
      jobs: world.nightlies.find((n) => n.id === id)!.jobs ?? greenJobs,
    });
  }
  if (
    args[0] === 'api' &&
    args[1]!.startsWith(`repos/${PRODUCT_REPO}/issues/`)
  ) {
    const id = Number(/\/issues\/(\d+)$/.exec(args[1]!)?.[1]);
    const issue = world.issues[id];
    if (!issue) return { code: 1, stdout: '', stderr: 'dial tcp' };
    return ok({
      number: id,
      state: (issue.state ?? 'OPEN').toLowerCase(),
      state_reason: issue.stateReason ? issue.stateReason.toLowerCase() : null,
      title: issue.title,
      labels: (issue.labels ?? ['type:task']).map((name) => ({ name })),
      repository_url: `https://api.github.com/repos/${PRODUCT_REPO}`,
    });
  }
  if (args[0] === 'api') {
    expect(args[1]).toBe(
      `repos/${PRODUCT_REPO}/actions/workflows/ci.yml/runs?branch=main&event=schedule&status=success&per_page=10`,
    );
    return ok({
      workflow_runs: world.nightlies.map((n) => ({
        id: n.id,
        head_sha: n.head,
        head_branch: 'main',
        event: n.event ?? 'schedule',
        path: '.github/workflows/ci.yml',
        status: 'completed',
        conclusion: 'success',
      })),
    });
  }
  if (args[0] === 'issue' && args[1] === 'close')
    return {
      code: world.closeFails.includes(Number(args[2])) ? 1 : 0,
      stdout: '',
      stderr: '',
    };
  return { code: 1, stdout: '', stderr: `unexpected ${command} ${args[0]}` };
};

const event = (
  subject: string,
  state: string,
  fields: Record<string, unknown>,
  by = 'collector:github',
) =>
  writeFileSync(
    paths.log,
    `${JSON.stringify({ v: 1, ts: '2026-12-01T14:00:00Z', by, op: 'set', subject, state, fields })}\n`,
    { flag: 'a' },
  );
/** A task the plan marked done, its open issue as the backlog collector saw it. */
function task(id: string, issue: number, criteria = [`${id}.AC1`]) {
  event(`task:${id}`, 'done', { criteria }, 'collector:plan');
  event(`issue:${issue}`, 'open', { backlog: true, plan_id: id });
  world.issues[issue] = { title: `${id} Something to build` };
}
const pr = (number: number, linkCriteria: string[]) =>
  event(`pr:${number}`, 'landed', { linkCriteria });
const pass = (write = true, now = at) => closeTasks({ paths, run, now, write });
const closes = () =>
  world.calls.filter((call) => call[1] === 'issue' && call[2] === 'close');

const comment = (nightly: number | string) =>
  'The factory closed this task issue: every acceptance criterion of 2b-E3-04 is named by a landed pull request (#1553, #1557, #1716), ' +
  `complete since #1557, and nightly run ${nightly} passed on a main that holds #1557. ` +
  'If that is wrong, reopen this issue; the factory never closes a reopened issue.';

beforeEach(() => {
  paths = factoryPaths({
    FACTORY_HOME: testTempDir('shop-close-'),
  });
  world = {
    main: [
      ['a', '2026-12-01T09:00:00Z', 'Hand Train 290: #1553, #1633'],
      ['b', '2026-12-01T10:00:00Z', 'Hand Train 294: #1557'],
      ['c', '2026-12-01T11:00:00Z', 'Hand Train 310: #1508, #1716'],
    ],
    nightlies: [],
    holds: { [sha('f')]: [sha('a'), sha('b')] },
    issues: {},
    remaining: 4000,
    closeFails: [],
    calls: [],
  };
});

const standard = () => {
  task('2b-E3-04', 280, ['2b-E3-04.AC1', '2b-E3-04.AC2']);
  pr(1553, ['2b-E3-04.AC1']);
  pr(1557, ['2b-E3-04.AC2']);
  pr(1716, ['2b-E3-04.AC2']);
};
const green = () => (world.nightlies = [{ id: 123, head: sha('f') }]);

describe('close-tasks', () => {
  test('closes a proven task issue with the fixed comment once a nightly holds the completing landing', () => {
    standard();
    green();
    const result = pass();
    expect(closes()).toEqual([
      [
        'gh',
        'issue',
        'close',
        '280',
        '--repo',
        PRODUCT_REPO,
        '--reason',
        'completed',
        '--comment',
        comment(123),
      ],
    ]);
    expect(result).toEqual({
      failed: false,
      lines: [
        'close-tasks: 2b-E3-04 issue 280 closed (#1553, #1557, #1716; nightly run 123)',
      ],
    });
    // The text closes nothing by itself and names no body text.
    expect(comment(123)).not.toMatch(/\b(close[sd]?|fix\w*|resolve\w*):? #/i);
  });

  test.each([
    ['no green nightly', () => (world.nightlies = [])],
    [
      'a nightly on a main without the completing landing',
      () => {
        green();
        world.holds[sha('f')] = [sha('a')];
      },
    ],
    [
      'a nightly whose visual jobs were all skipped',
      () => {
        green();
        world.nightlies[0]!.jobs = greenJobs.filter(
          (job) => !job.name.includes('private pool'),
        );
      },
    ],
    [
      'a nightly with a cancelled accessibility shard',
      () => {
        green();
        world.nightlies[0]!.jobs = [
          ...greenJobs,
          { name: 'Accessibility scans (2)', conclusion: 'cancelled' },
        ];
      },
    ],
    [
      'a nightly without Lighthouse',
      () => {
        green();
        world.nightlies[0]!.jobs = greenJobs.filter(
          (job) => !job.name.startsWith('Lighthouse'),
        );
      },
    ],
    [
      'a run that was not the schedule',
      () => {
        green();
        world.nightlies[0]!.event = 'workflow_dispatch';
      },
    ],
  ])('waits: %s', (_, arrange) => {
    standard();
    arrange();
    expect(pass().lines).toEqual([
      'close-tasks: 2b-E3-04 issue 280 waits for the nightly after #1557',
    ]);
    expect(closes()).toEqual([]);
  });

  test('a dry run writes nothing and shows the exact comment', () => {
    standard();
    green();
    expect(pass(false).lines).toEqual([
      'close-tasks: 2b-E3-04 issue 280 would close (#1553, #1557, #1716; nightly run 123)',
      `  comment: ${comment(123)}`,
    ]);
    world.nightlies = [];
    expect(pass(false).lines).toEqual([
      'close-tasks: 2b-E3-04 issue 280 waits for the nightly after #1557',
      `  comment then: ${comment('<id>')}`,
    ]);
    expect(closes()).toEqual([]);
  });

  test.each([
    ['reopened', { stateReason: 'REOPENED' }, 'was reopened'],
    ['closed since', { state: 'CLOSED' }, 'is not open'],
    [
      'titled for another task',
      { title: '2b-E3-05 Another' },
      'is not titled with the task',
    ],
    ['not a task issue', { labels: ['bug'] }, 'is not labelled type:task'],
  ])('reads the issue again and leaves it when %s', (_, change, why) => {
    standard();
    green();
    Object.assign(world.issues[280]!, change);
    expect(pass().lines).toEqual([
      `close-tasks: 2b-E3-04 issue 280 left: it ${why}`,
    ]);
    expect(closes()).toEqual([]);
  });

  test('an issue that cannot be read is left', () => {
    standard();
    green();
    delete world.issues[280];
    expect(pass()).toEqual({
      failed: true,
      lines: ['close-tasks: 2b-E3-04 issue 280 left: it could not be read'],
    });
    expect(closes()).toEqual([]);
  });

  test('a task marked done without the proof, or whose landing was reverted, keeps its issue', () => {
    task('2b-E3-04', 280, ['2b-E3-04.AC1', '2b-E3-04.AC2']);
    pr(1553, ['2b-E3-04.AC1']);
    green();
    expect(pass().lines).toEqual([
      'close-tasks: 2b-E3-04 issue 280 left: landed pull requests do not name all its criteria',
    ]);
    pr(1557, ['2b-E3-04.AC2']);
    world.main.push([
      'd',
      '2026-12-01T12:00:00Z',
      'Revert "Hand Train 294: #1557"',
    ]);
    expect(pass(true, new Date('2026-12-02T11:00:00Z')).lines).toEqual([
      'close-tasks: 2b-E3-04 issue 280 left: landed pull requests do not name all its criteria',
    ]);
    expect(closes()).toEqual([]);
  });

  // R2 on #2108: the hold shows where someone acts, and clearing it is enough.
  const unmatched = () => {
    standard();
    green();
    world.main.push([
      'd',
      '2026-12-01T12:00:00Z',
      'Revert "Something nobody landed"',
    ]);
  };
  const answer = () =>
    writeFileSync(join(paths.root, 'reverts.txt'), `${sha('d')} none\n`);
  const later = (minutes: number) => new Date(at.getTime() + minutes * 60_000);

  test('an unmatched revert fails the pass and names the commit, and the next due pass after the answer closes as normal', () => {
    unmatched();
    const held = pass();
    expect(held.failed).toBe(true);
    expect(held.lines).toHaveLength(1);
    expect(held.lines[0]).toContain(
      `close-tasks: revert ${sha('d')} (dddddddd) matches no landing, so nothing is judged.`,
    );
    expect(closes()).toEqual([]);
    answer();
    // Passes still run at most every 30 minutes.
    expect(pass(true, later(29))).toEqual({ failed: false, lines: [] });
    expect(pass(true, later(30))).toEqual({
      failed: false,
      lines: [
        'close-tasks: 2b-E3-04 issue 280 closed (#1553, #1557, #1716; nightly run 123)',
      ],
    });
    expect(closes()).toHaveLength(1);
  });

  test('the dashboard names the commit of an unmatched revert until it is answered', () => {
    unmatched();
    const views = (now: Date) => {
      collect([plan], { paths, run, now: () => now });
      // The file the dashboard serves from, not the writer's own object.
      const state = JSON.parse(
        readFileSync(join(paths.root, 'state.json'), 'utf8'),
      ) as FactoryState;
      const clock = { now: now.getTime(), timeZone: 'America/Los_Angeles' };
      return renderViewsHtml(
        viewDataOf(
          { status: 'ok', state },
          buildModel(state, now.getTime()),
          [],
          clock,
        ),
        clock,
      );
    };
    const named = `(revert ${sha('d')} (dddddddd) matches no landing`;
    // The wave cards are on the Plan view; the Inbox no longer repeats them.
    const held = views(at);
    expect(held.plan).toContain(named);
    answer();
    const cleared = views(later(2));
    expect(cleared.plan).not.toContain('dddddddd');
  });

  test('a task that is not done, or has two open issues, is not closed, and no candidate costs no GitHub call', () => {
    event(
      'task:2b-E3-05',
      'next',
      { criteria: ['2b-E3-05.AC1'] },
      'collector:plan',
    );
    event('issue:281', 'open', { backlog: true, plan_id: '2b-E3-05' });
    pr(1697, ['2b-E3-05.AC1']);
    expect(pass().lines).toEqual([]);
    expect(world.calls.filter(([command]) => command === 'gh')).toEqual([]);
    standard();
    event('issue:999', 'open', { backlog: true, plan_id: '2b-E3-04' });
    green();
    expect(pass(true, new Date('2026-12-02T11:00:00Z')).lines).toEqual([
      'close-tasks: 2b-E3-04 left: it has 2 open issues (280, 999)',
    ]);
    expect(closes()).toEqual([]);
  });

  const many = (count: number) => {
    const numbers = Array.from({ length: count }, (_, index) => index + 1);
    world.main = [
      [
        'a',
        '2026-12-01T09:00:00Z',
        `Train 1: ${numbers.map((n) => `#${n + 100}`).join(', ')}`,
      ],
    ];
    for (const n of numbers) {
      const id = `2b-E9-${String(n).padStart(2, '0')}`;
      task(id, 400 + n);
      pr(100 + n, [`${id}.AC1`]);
    }
    green();
    world.holds[sha('f')] = [sha('a')];
  };

  test('closes at most ten a pass, and passes run at most every 30 minutes', () => {
    expect(CLOSES_PER_PASS).toBe(10);
    many(12);
    pass();
    expect(closes()).toHaveLength(10);
    world.calls = [];
    expect(pass(true, new Date(at.getTime() + 29 * 60_000)).lines).toEqual([]);
    expect(world.calls).toEqual([]);
    // The two left, as the backlog sees it once the ten are closed.
    for (let n = 1; n <= 10; n++) event(`issue:${400 + n}`, 'closed', {});
    pass(true, new Date(at.getTime() + 30 * 60_000));
    expect(closes().map((call) => call[3])).toEqual(['411', '412']);
  });

  test('the switch-off file stops every write', () => {
    standard();
    green();
    writeFileSync(join(paths.root, 'close-tasks.off'), '');
    expect(pass().lines[0]).toBe(
      'close-tasks: switched off by close-tasks.off, nothing is written',
    );
    expect(closes()).toEqual([]);
  });

  test('a low rate limit skips the pass', () => {
    standard();
    green();
    world.remaining = 100;
    expect(pass().lines).toEqual([
      expect.stringMatching(/^close-tasks: gh REST has 100 of 5000 left/),
    ]);
    expect(closes()).toEqual([]);
  });

  test('a close that fails is reported and the rest go on', () => {
    many(2);
    world.closeFails = [401];
    const result = pass();
    expect(result.failed).toBe(true);
    expect(result.lines).toEqual([
      'close-tasks: 2b-E9-01 issue 401 left: closing it failed',
      'close-tasks: 2b-E9-02 issue 402 closed (#102; nightly run 123)',
    ]);
  });
});

/** Runs tick.sh with a stand-in node that records its calls and fails the ones in `failing`. */
function tick(failing: string[] = [], measured?: { registry: boolean }) {
  const home = testTempDir('shop-tick-');
  mkdirSync(join(home, 'app/scripts'), { recursive: true });
  symlinkSync(
    fileURLToPath(new URL('..', import.meta.url)),
    join(home, 'app/scripts/factory'),
  );
  projectFixture(join(home, 'product'));
  if (measured?.registry)
    writeFileSync(
      join(home, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          { id: 'shop', repo: PRODUCT_REPO, home: '.', enabled: true },
          { id: 'off', repo: 'acme/off', home: 'projects/off', enabled: false },
        ],
      }),
    );
  // Fresh: the tick does not try to move the app.
  writeFileSync(join(home, 'app-updated'), '');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  standIn(
    join(bin, 'node'),
    `#!/bin/sh
if [ "\${3##*/}" = project-cli.ts ]; then exec "$FACTORY_TEST_NODE" "$@"; fi
echo "$3 $4 $5 $6" >> "${join(home, 'calls')}"
if [ "$FACTORY_TEST_MEASURED" = 1 ]; then
  if [ "$4" = project ]; then exec "$FACTORY_TEST_NODE" "$@"; fi
  if [ "$4" = collect ]; then
    [ "$FACTORY_TICK_ACCOUNTING" = 1 ] || exit 1
    printf 'gh 220\\n' >&3
    echo '2026-12-18T00:00:00.000Z tick profile command: 10000000000 commands, 10000000000 gh commands, spoofed diagnostic'
  fi
fi
case "$4" in ${failing.map((verb) => `${verb}*`).join('|') || 'nothing'}) exit 1 ;; esac
`,
  );
  const result = spawnSync(
    'bash',
    [fileURLToPath(new URL('../tick.sh', import.meta.url))],
    {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        FACTORY_HOME: home,
        HOME: home,
        FACTORY_TEST_NODE: process.execPath,
        ...(measured
          ? {
              FACTORY_TEST_MEASURED: '1',
              FACTORY_COLLECT_ADMITTED: '1',
              VITEST: '1',
            }
          : {}),
      },
      encoding: 'utf8',
    },
  );
  const calls = readFileSync(join(home, 'calls'), 'utf8').trim().split('\n');
  return { result, calls, home };
}

test('the tick refreshes usage, checks the watch, collects, refreshes workflows, queues and lands, reports hosts, merges factory PRs and closes tasks in order', () => {
  const { result, calls } = tick();
  expect(result.status).toBe(0);
  expect(calls).toEqual([
    expect.stringMatching(/factory\.ts capacity --collect/),
    expect.stringMatching(/factory\.ts watch --watch-job --notify/),
    expect.stringMatching(/factory\.ts project collect-start/),
    expect.stringMatching(/factory\.ts collect/),
    expect.stringMatching(/factory\.ts refresh-workflows --write/),
    expect.stringMatching(/factory\.ts auto-queue --write/),
    expect.stringMatching(/factory\.ts landed --write/),
    expect.stringMatching(/factory\.ts host-offline --write/),
    expect.stringMatching(/factory\.ts factory-merge --write/),
    expect.stringMatching(/factory\.ts close-tasks --write/),
    expect.stringMatching(/factory\.ts project collect-finish 1/),
  ]);
});

test('a failed subscription usage refresh leaves watch, collect and task closing running', () => {
  const { result, calls } = tick(['capacity']);
  expect(result.status).toBe(0);
  expect(calls).toHaveLength(11);
  expect(calls[1]).toMatch(/factory\.ts watch --watch-job --notify/);
  expect(calls[3]).toMatch(/factory\.ts collect/);
  expect(calls[9]).toMatch(/factory\.ts close-tasks --write/);
  expect(result.stdout).toContain('the subscription usage pass failed');
});

test('a failed watch health probe leaves collect and task closing running', () => {
  const { result, calls } = tick(['watch']);
  expect(result.status).toBe(0);
  expect(calls[3]).toMatch(/factory\.ts collect/);
  expect(calls[9]).toMatch(/factory\.ts close-tasks --write/);
  expect(result.stdout).toContain('the watch job health probe failed');
});

test('a failed factory-merge pass does not hold back the task closing, and says so', () => {
  const { result, calls } = tick(['factory-merge']);
  expect(calls[9]).toMatch(/factory\.ts close-tasks --write/);
  expect(calls).toHaveLength(11);
  expect(result.stdout).toContain('the factory-merge pass failed');
});

test('a failed workflow refresh still queues, lands and closes tasks', () => {
  const { result, calls } = tick(['refresh-workflows']);
  expect(result.status).toBe(0);
  expect(calls[5]).toMatch(/factory\.ts auto-queue --write/);
  expect(calls[6]).toMatch(/factory\.ts landed --write/);
  expect(calls[9]).toMatch(/factory\.ts close-tasks --write/);
  expect(calls).toHaveLength(11);
  expect(result.stdout).toContain('the workflow refresh pass failed');
});

test('a failed auto-queue pass leaves landing and task closing running', () => {
  const { result, calls } = tick(['auto-queue']);
  expect(result.status).toBe(0);
  expect(calls[6]).toMatch(/factory\.ts landed --write/);
  expect(calls[9]).toMatch(/factory\.ts close-tasks --write/);
  expect(calls).toHaveLength(11);
  expect(result.stdout).toContain('the auto-queue pass failed');
});

test('a failed landing pass does not hold back the task closing, and says so', () => {
  const { result, calls } = tick(['landed']);
  expect(calls[9]).toMatch(/factory\.ts close-tasks --write/);
  expect(calls).toHaveLength(11);
  expect(result.stdout).toContain('the landing pass failed');
});

test('a failed host-offline pass does not hold back the task closing, and says so', () => {
  const { result, calls } = tick(['host-offline']);
  expect(calls[9]).toMatch(/factory\.ts close-tasks --write/);
  expect(calls).toHaveLength(11);
  expect(result.stdout).toContain('the host-offline pass failed');
});

test.each([false, true])(
  'a complete expensive tick extends the next admission with registry=%s',
  (registry) => {
    const { result, home, calls } = tick([], { registry });
    expect(result.status, result.stderr).toBe(0);
    expect(
      calls.filter((call) => call.includes('project collect-start')),
    ).toHaveLength(1);
    expect(
      calls.filter((call) => call.includes('project collect-finish 1')),
    ).toHaveLength(1);
    const [started, next] = readFileSync(join(home, 'collect-start'), 'utf8')
      .trim()
      .split(' ')
      .map(Number);
    expect(next! - started!).toBe(495000);
    expect(readCollectSchedule(home)).toEqual({ started, next });
    expect(
      claimCollectStart(home, {}, () => started! + 400_000),
    ).toBeUndefined();
    expect(claimCollectStart(home, {}, () => next! - 1)).toBeUndefined();
    expect(claimCollectStart(home, {}, () => next!)).toBe(next);
  },
);

describe("the nightly's deferred jobs come from the project (product.nightlyDeferredJobs)", () => {
  const runs =
    (jobs: Job[]): Runner =>
    (_, args) =>
      args[1]!.includes('/jobs?')
        ? { code: 0, stdout: JSON.stringify({ jobs }), stderr: '' }
        : {
            code: 0,
            stdout: JSON.stringify({
              workflow_runs: [
                {
                  id: 41,
                  head_sha: 'a'.repeat(40),
                  head_branch: PRODUCT.base,
                  event: 'schedule',
                  path: `.github/workflows/${PRODUCT.workflows.ci}`,
                  status: 'completed',
                  conclusion: 'success',
                },
              ],
            }),
            stderr: '',
          };

  test('the example project names its own, and the code names none', () => {
    expect(NIGHTLY_DEFERRED_JOBS?.map(({ source }) => source)).toEqual([
      '^Visual baselines',
      '^Accessibility scans',
      '^Lighthouse mobile budgets$',
      '^Full-run criterion coverage$',
    ]);
    expect(
      readFileSync(join(import.meta.dirname, '../close-tasks.ts'), 'utf8'),
    ).not.toMatch(/Lighthouse|Visual baselines|Accessibility scans/);
  });

  test('a nightly proves a task only with each named job run and passed', () => {
    expect(greenNightly(runs(greenJobs))).toEqual({
      id: 41,
      head: 'a'.repeat(40),
    });
    expect(
      greenNightly(
        runs(greenJobs.filter((job) => !job.name.startsWith('Lighthouse'))),
      ),
    ).toBeUndefined();
    // A project whose landing runs defer nothing: any green nightly.
    expect(greenNightly(runs([]), [])).toEqual({
      id: 41,
      head: 'a'.repeat(40),
    });
    // A project that names none has no nightly that proves a task.
    expect(greenNightly(runs(greenJobs), null)).toBeUndefined();
  });
});
