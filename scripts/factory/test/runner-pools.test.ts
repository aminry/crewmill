// Runner pools (issue 3, rule 7): a pull request's CI job queued past its
// pool's limit while every runner of the shared pool is busy gets one
// capacity line for its owner.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { emptyState, type FactoryState, type SubjectState } from '../fold.ts';
import { factoryPaths } from '../log.ts';
import type { Roster } from '../product.ts';
import { PRODUCT_REPO } from '../project.ts';
import { REVIEW_ROLLOUT } from '../review-request.ts';
import {
  headPoolWaits,
  POOL_CACHE_MS,
  POOL_HEADS_PER_PASS,
  poolLimitMs,
  poolWaitText,
  runnerPoolWatch,
  type PoolLimits,
} from '../runner-pools.ts';
import type { RunResult, Runner } from '../runner.ts';
import { current, record as recordEvent } from '../state.ts';
import { lineKey, notifyRoutes } from '../watch-notify.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';

const MINUTE = 60_000;
const NOW = new Date('2026-12-24T10:00:00Z');
const sha = (digit: string) => digit.repeat(40);
const HEAD = sha('a');
const LIMITS: PoolLimits = { defaultMin: 30, byLabel: {} };
const POOL = ['self-hosted', 'shop-fleet-light'];

const ok = (value: unknown): RunResult => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});
const notFound: RunResult = {
  code: 1,
  stdout: '',
  stderr: 'gh: Not Found (HTTP 404)',
};

/** Recorded shape of `GET /repos/{repo}/actions/runs?head_sha=...`. */
const runsOf = (head: string, status = 'in_progress') => ({
  total_count: 1,
  workflow_runs: [{ id: 7001, head_sha: head, status, event: 'pull_request' }],
});

/** Recorded shape of `GET /repos/{repo}/actions/runs/{id}/jobs?filter=latest`. */
const jobsOf = (queuedAt: string, labels: string[] = POOL) => ({
  total_count: 2,
  jobs: [
    {
      id: 9001,
      name: 'Classify changed paths',
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-24T09:00:00Z',
      runner_id: 3,
      runner_name: 'hosted-1',
      labels: ['ubuntu-24.04'],
    },
    {
      id: 9002,
      name: 'checks-web',
      status: 'queued',
      conclusion: null,
      created_at: queuedAt,
      runner_id: null,
      runner_name: null,
      labels,
    },
  ],
});

/** Recorded shape of `GET /repos/{repo}/actions/runners`: one runner of the pool per entry. */
const runnersOf = (busy: boolean[], labels: string[] = POOL) => ({
  total_count: busy.length,
  runners: busy.map((one, i) => ({
    id: i + 1,
    name: `shop-ci-${i + 1}`,
    os: 'Linux',
    status: 'online',
    busy: one,
    labels: labels.map((name, n) => ({ id: n + 1, name, type: 'custom' })),
  })),
});

/** A fake gh: each API path's reply, and every call it saw. */
function github(replies: Record<string, RunResult>) {
  const calls: string[] = [];
  const run: Runner = (command, args) => {
    const path = command === 'gh' && args[0] === 'api' ? (args[1] ?? '') : '';
    calls.push(path);
    return replies[path] ?? notFound;
  };
  return { run, calls };
}

const runsPath = (head = HEAD) =>
  `repos/${PRODUCT_REPO}/actions/runs?head_sha=${head}&per_page=100`;
const jobsPath = `repos/${PRODUCT_REPO}/actions/runs/7001/jobs?filter=latest&per_page=100`;
const runnersPath = `repos/${PRODUCT_REPO}/actions/runners?per_page=100`;

/** GitHub with one run of HEAD whose job has waited since `queuedAt`, on a pool of runners `busy`. */
const waiting = (
  queuedAt: string,
  busy: boolean[],
  labels: string[] = POOL,
  runnerLabels: string[] = labels,
) =>
  github({
    [runsPath()]: ok(runsOf(HEAD)),
    [jobsPath]: ok(jobsOf(queuedAt, labels)),
    [runnersPath]: ok(runnersOf(busy, runnerLabels)),
  });

describe('a head waiting on a runner pool', () => {
  test('a job past its limit on a pool with every runner busy is a capacity wait', () => {
    const gh = waiting('2026-12-24T09:17:00Z', [true, true]);
    const waits = headPoolWaits(gh.run, PRODUCT_REPO, HEAD, NOW, LIMITS);
    expect(waits).toEqual([
      {
        runId: 7001,
        jobId: 9002,
        job: 'checks-web',
        labels: POOL,
        waitedMs: 43 * MINUTE,
        total: 2,
        free: 0,
      },
    ]);
    expect(poolWaitText(waits![0]!)).toBe(
      'waiting 43 min on runner pool self-hosted,shop-fleet-light: 0 of 2 runners free',
    );
    // A user's repository has no organisation runners: the 404 is no failure.
    expect(gh.calls).toEqual([
      runsPath(),
      jobsPath,
      runnersPath,
      'orgs/acme/actions/runners?per_page=100',
    ]);
  });

  test.each<[string, ReturnType<typeof waiting>]>([
    [
      'a free runner of the pool',
      waiting('2026-12-24T09:17:00Z', [true, false]),
    ],
    [
      'no runner that carries its labels (queued-no-runner reports it)',
      waiting('2026-12-24T09:17:00Z', [true], POOL, ['self-hosted', 'other']),
    ],
    [
      'a GitHub-hosted label',
      waiting('2026-12-24T09:17:00Z', [true], ['ubuntu-24.04']),
    ],
  ])('is no capacity wait with %s', (_, gh) => {
    expect(headPoolWaits(gh.run, PRODUCT_REPO, HEAD, NOW, LIMITS)).toEqual([]);
  });

  test("refused organisation runners leave the repository's, and say the pool may be larger", () => {
    const gh = github({
      [runsPath()]: ok(runsOf(HEAD)),
      [jobsPath]: ok(jobsOf('2026-12-24T09:17:00Z')),
      [runnersPath]: ok(runnersOf([true])),
      'orgs/acme/actions/runners?per_page=100': {
        code: 1,
        stdout: '',
        stderr: 'gh: Resource not accessible by integration (HTTP 403)',
      },
    });
    const waits = headPoolWaits(gh.run, PRODUCT_REPO, HEAD, NOW, LIMITS);
    expect(waits).toMatchObject([{ total: 1, free: 0, orgUnreadable: true }]);
    expect(poolWaitText(waits![0]!)).toBe(
      "waiting 43 min on runner pool self-hosted,shop-fleet-light: 0 of 1 runner free (the organisation's runners could not be read)",
    );
    expect(
      runnerPoolWatch({
        run: gh.run,
        repo: PRODUCT_REPO,
        state: stateOf([{ number: 5 }]),
        now: NOW,
        limits: LIMITS,
        headSince: () => new Date(NOW.getTime() - 45 * MINUTE).toISOString(),
      }).lines,
    ).toEqual([
      `ACTION runner-pool-wait pr:5 ${HEAD}:self-hosted,shop-fleet-light 43 free:0/1 job:9002 org-runners:unreadable`,
    ]);
  });

  test('a job under its limit reads no runners', () => {
    const gh = waiting('2026-12-24T09:31:00Z', [true, true]);
    expect(headPoolWaits(gh.run, PRODUCT_REPO, HEAD, NOW, LIMITS)).toEqual([]);
    expect(gh.calls).toEqual([runsPath(), jobsPath]);
  });

  test('a finished run reads no jobs', () => {
    const gh = github({ [runsPath()]: ok(runsOf(HEAD, 'completed')) });
    expect(headPoolWaits(gh.run, PRODUCT_REPO, HEAD, NOW, LIMITS)).toEqual([]);
    expect(gh.calls).toEqual([runsPath()]);
  });

  test('a read that fails is no fact, not an empty pool', () => {
    const gh = github({ [runsPath()]: ok(runsOf(HEAD)) });
    expect(headPoolWaits(gh.run, PRODUCT_REPO, HEAD, NOW, LIMITS)).toBeNull();
  });

  test("a pool's own limit by one of its labels wins, and 0 never tells", () => {
    const limits: PoolLimits = {
      defaultMin: 30,
      byLabel: { 'shop-fleet-light': 10, 'shop-fleet-train': 0 },
    };
    expect(poolLimitMs(['self-hosted', 'Shop-Fleet-Light'], limits)).toBe(
      10 * MINUTE,
    );
    expect(poolLimitMs(['self-hosted'], limits)).toBe(30 * MINUTE);
    expect(poolLimitMs(['self-hosted', 'shop-fleet-train'], limits)).toBeNull();
    expect(poolLimitMs(['self-hosted'], { defaultMin: 0, byLabel: {} })).toBe(
      null,
    );
  });
});

/** The collected state: open drafts of HEAD with these checks. */
function stateOf(
  pulls: { number: number; head?: string; ci?: string; state?: string }[],
): FactoryState {
  const state = emptyState();
  for (const {
    number,
    head = HEAD,
    ci = 'pending',
    state: s = 'draft',
  } of pulls)
    state.subjects[`pr:${number}`] = {
      kind: 'pr',
      id: String(number),
      title: null,
      state: s,
      since: null,
      updated: NOW.toISOString(),
      sha: head,
      role: null,
      eta: null,
      eta_by: null,
      fields: { ci, draft: true, owner_role: 'platform' },
      links: [],
      notes: 0,
    } satisfies SubjectState;
  return state;
}

describe('the capacity line (rule 7)', () => {
  const seenFor = (minutes: number) => (): string =>
    new Date(NOW.getTime() - minutes * MINUTE).toISOString();

  test('a pending head the mover has seen past the limit gets one line per pool', () => {
    const gh = waiting('2026-12-24T09:17:00Z', [true, true]);
    const result = runnerPoolWatch({
      run: gh.run,
      repo: PRODUCT_REPO,
      state: stateOf([{ number: 5 }]),
      now: NOW,
      limits: LIMITS,
      headSince: seenFor(45),
    });
    expect(result).toEqual({
      lines: [
        `ACTION runner-pool-wait pr:5 ${HEAD}:self-hosted,shop-fleet-light 43 free:0/2 job:9002`,
      ],
      incomplete: false,
    });
    expect(lineKey(result.lines[0]!)).toBe(
      `runner-pool-wait pr:5 ${HEAD}:self-hosted,shop-fleet-light`,
    );
  });

  test.each<[string, Parameters<typeof stateOf>[0], number]>([
    ['a head seen for less than the smallest limit', [{ number: 5 }], 20],
    ['checks that are not pending', [{ number: 5, ci: 'success' }], 45],
    ['a landed pull request', [{ number: 5, state: 'landed' }], 45],
  ])('reads nothing for %s', (_, pulls, minutes) => {
    const gh = waiting('2026-12-24T09:17:00Z', [true, true]);
    expect(
      runnerPoolWatch({
        run: gh.run,
        repo: PRODUCT_REPO,
        state: stateOf(pulls),
        now: NOW,
        limits: LIMITS,
        headSince: seenFor(minutes),
      }).lines,
    ).toEqual([]);
    expect(gh.calls).toEqual([]);
  });

  test('a head and the runners are read again only after the cache time', () => {
    const root = testTempDir('runner-pools-');
    const gh = waiting('2026-12-24T09:17:00Z', [true, true]);
    const pass = (now: Date) =>
      runnerPoolWatch({
        run: gh.run,
        repo: PRODUCT_REPO,
        state: stateOf([{ number: 5 }]),
        now,
        limits: LIMITS,
        headSince: seenFor(45),
        root,
      });
    expect(pass(NOW).lines).toHaveLength(1);
    const first = gh.calls.length;
    // Within the cache time the wait still grows, from the recorded job.
    expect(pass(new Date(NOW.getTime() + 2 * MINUTE)).lines).toEqual([
      `ACTION runner-pool-wait pr:5 ${HEAD}:self-hosted,shop-fleet-light 45 free:0/2 job:9002`,
    ]);
    expect(gh.calls).toHaveLength(first);
    pass(new Date(NOW.getTime() + POOL_CACHE_MS));
    expect(gh.calls.length).toBeGreaterThan(first);
  });

  test('at most a few heads are read in one pass, and the rest are put off', () => {
    const numbers = Array.from(
      { length: POOL_HEADS_PER_PASS + 1 },
      (_, i) => i + 1,
    );
    const heads = numbers.map((n) => sha(String(n)));
    const gh = github(
      Object.fromEntries(
        heads.map((head) => [
          runsPath(head),
          ok({ total_count: 0, workflow_runs: [] }),
        ]),
      ),
    );
    const result = runnerPoolWatch({
      run: gh.run,
      repo: PRODUCT_REPO,
      state: stateOf(numbers.map((number, i) => ({ number, head: heads[i] }))),
      now: NOW,
      limits: LIMITS,
      headSince: seenFor(45),
    });
    expect(gh.calls).toEqual(heads.slice(0, POOL_HEADS_PER_PASS).map(runsPath));
    expect(result).toEqual({ lines: [], incomplete: true });
  });

  test('goes once to the live owner, and not to the lead', () => {
    const home = testTempDir('runner-pools-notify-');
    const OWNER = '37ef5542-77b1-4679-adf9-d2c736527a03';
    const LEAD = 'db9944b3-7b3c-404d-b1b3-86c34cd21375';
    const roster = { lead: LEAD, platform: OWNER } as Roster;
    const line = `ACTION runner-pool-wait pr:5 ${HEAD}:self-hosted,shop-fleet-light 43 free:0/2 job:9002`;
    const sends: string[][] = [];
    const paseo: Runner = (_, args) => {
      if (args[0] === 'ls')
        return ok([
          { id: LEAD, labels: { team: 'shop' } },
          { id: OWNER, labels: { team: 'shop', role: 'platform' } },
        ]);
      sends.push(args);
      return ok('');
    };
    const notify = (owners: (keyof Roster)[], text = line) =>
      notifyRoutes([text], {
        run: paseo,
        now: NOW,
        stateFile: join(home, 'watch-notified.json'),
        jobFile: join(home, 'watch-job.json'),
        roster,
        ownerRoles: () => owners,
        out: () => {},
      });
    notify(['platform']);
    // The wait grows: the same head and pool, said once.
    notify(['platform'], line.replace(' 43 ', ' 45 '));
    expect(sends).toHaveLength(1);
    expect(sends[0]![1]).toBe(OWNER);
    expect(sends[0]!.join(' ')).toContain(
      `#5's CI job 9002 at ${HEAD.slice(0, 9)} has waited 43 min for a runner of the shared pool self-hosted,shop-fleet-light: 0 of 2 runners free. The wait is the pool's, not your change's`,
    );
    // The organisation's runners could not be read: said so, once more for
    // another head.
    notify(
      ['platform'],
      `${line.replace(`pr:5 ${HEAD}`, `pr:7 ${HEAD}`)} org-runners:unreadable`,
    );
    expect(sends).toHaveLength(2);
    expect(sends[1]!.join(' ')).toContain(
      "0 of 2 runners free (the organisation's runners could not be read). The wait is the pool's",
    );
    // No live builder owns it: the lead does not hear of a capacity wait.
    notify([], line.replace('pr:5 ', 'pr:6 '));
    expect(sends).toHaveLength(2);
  });
});

describe('through the real watch tick on the example project', () => {
  const LEAD = 'db9944b3-7b3c-404d-b1b3-86c34cd21375';
  const PLATFORM = '37ef5542-77b1-4679-adf9-d2c736527a03';

  test("a draft whose job waits on a full pool tells its live owner once, and the pool's limit is the project's", () => {
    const root = testTempDir('runner-pools-cli-');
    const product = join(root, 'product');
    const config = parse(defaultProjectYaml()) as {
      project: { team: string };
      ops: { scheduled: unknown[]; watchProbes: unknown[] };
      checks?: Record<string, unknown>;
      notices?: Record<string, unknown>;
    };
    config.ops = { scheduled: [], watchProbes: [] };
    config.checks = {
      ...config.checks,
      request: { kind: 'label', label: 'run-heavy', checks: ['checks-web'] },
    };
    config.notices = {
      ...config.notices,
      runnerPoolWaitMin: 60,
      runnerPoolWaitMinByLabel: { 'shop-fleet-light': 20 },
    };
    projectFixture(product, stringify(config));
    writeFileSync(
      join(root, 'roster.md'),
      `## Roster\n| Role | Agent ID | Model |\n| --- | --- | --- |\n| Lead | ${LEAD} | Claude |\n| Platform | ${PLATFORM} | Claude |\n`,
    );
    writeFileSync(join(root, REVIEW_ROLLOUT), '');
    const home = factoryPaths({ FACTORY_HOME: root });
    const now = Date.now();
    const iso = (minutesAgo: number) =>
      new Date(now - minutesAgo * MINUTE).toISOString();
    // What the GitHub collector saw: a builder's draft with checks running.
    recordEvent(
      home,
      () => ({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:5',
        state: 'draft',
        sha: HEAD,
        fields: {
          labels: [],
          draft: true,
          foreign_head: false,
          branch: 'platform/issue-5',
          owner: PLATFORM,
          owner_role: 'platform',
          ci: 'pending',
        },
      }),
      { now: () => new Date(now - 40 * MINUTE) },
    );
    recordEvent(
      home,
      () => ({
        by: 'platform:37ef5542',
        op: 'set',
        subject: 'pr:5',
        fields: { checks_requested_head: HEAD, checks_requested_at: iso(40) },
      }),
      { now: () => new Date(now - 40 * MINUTE) },
    );
    recordEvent(
      home,
      () => ({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:5',
        fields: { checksReadAt: now - MINUTE, requestedChecks: 'pending' },
      }),
      { now: () => new Date(now - MINUTE) },
    );
    expect(current(home).subjects['pr:5']!.fields.checks_requested_head).toBe(
      HEAD,
    );
    // The mover first saw the head 40 minutes ago.
    writeFileSync(
      join(root, 'pr-mover.json'),
      JSON.stringify({
        v: 1,
        prs: {
          5: {
            head: HEAD,
            headSince: iso(40),
            state: 'working',
            since: iso(40),
            owner: PLATFORM,
            actions: [],
          },
        },
        passes: [],
        hours: {},
      }),
    );
    const replies: Record<string, unknown> = {
      [`repos/${PRODUCT_REPO}/actions/runs?head_sha=${HEAD}&per_page=100`]:
        runsOf(HEAD, 'queued'),
      [`repos/${PRODUCT_REPO}/actions/runs/7001/jobs?filter=latest&per_page=100`]:
        { total_count: 1, jobs: jobsOf(iso(25)).jobs.slice(1) },
      [`repos/${PRODUCT_REPO}/actions/runners?per_page=100`]: runnersOf([
        true,
        true,
      ]),
    };
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const calls = join(root, 'gh-calls.log');
    standIn(
      join(bin, 'gh'),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const path = args[0] === 'api' ? args.find((arg, i) => i > 0 && !arg.startsWith('-')) ?? '' : '';
fs.appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n');
const reply = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const replies = ${JSON.stringify(replies)};
if (path === 'rate_limit') reply({ resources: { core: { limit: 5000, remaining: 5000 }, graphql: { limit: 5000, remaining: 5000 } } });
if (Object.hasOwn(replies, path)) reply(replies[path]);
process.stderr.write('gh: Not Found (HTTP 404)');
process.exit(1);
`,
    );
    const sends = join(root, 'paseo-sends.log');
    standIn(
      join(bin, 'paseo'),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'ls') {
  process.stdout.write(JSON.stringify([
    { id: ${JSON.stringify(LEAD)}, labels: { team: ${JSON.stringify(config.project.team)} } },
    { id: ${JSON.stringify(PLATFORM)}, labels: { team: ${JSON.stringify(config.project.team)}, role: 'platform' } },
  ]));
} else if (args[0] === 'send') {
  fs.appendFileSync(${JSON.stringify(sends)}, args[1] + ' ' + args[2] + '\\n');
}
`,
    );
    const tick = () =>
      spawnSync(
        process.execPath,
        [
          '--experimental-strip-types',
          join(import.meta.dirname, '..', 'factory.ts'),
          'watch',
          '--push',
          '--notify',
          '--only',
          'routed',
        ],
        {
          encoding: 'utf8',
          env: {
            PATH: bin + delimiter + process.env.PATH,
            HOME: root,
            TMPDIR: process.env.TMPDIR,
            VITEST: '1',
            FACTORY_HOME: root,
            FACTORY_DATA: root,
            FACTORY_PRODUCT_DIR: product,
          },
          timeout: 90_000,
        },
      );
    const read = (name: string) => {
      try {
        return readFileSync(join(root, name), 'utf8');
      } catch {
        return '';
      }
    };
    // Other probes of the fixture have no main to read; this one still runs.
    tick();
    tick();
    expect(read('paseo-sends.log')).not.toContain('request-checks');
    const told = read('paseo-sends.log')
      .trim()
      .split('\n')
      .filter((line) => line.includes('runner'));
    // The job has waited 25 minutes: past its pool's own 20, under the 60 of any pool.
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(PLATFORM);
    expect(told[0]).toContain(
      "has waited 25 min for a runner of the shared pool self-hosted,shop-fleet-light: 0 of 2 runners free. The wait is the pool's, not your change's",
    );
    expect(told[0]).not.toContain(LEAD);
    // The second tick reused the head's jobs and the runners it had read.
    const reads = read('gh-calls.log')
      .split('\n')
      .filter((line) => line.includes('/actions/runs/7001/jobs'));
    expect(reads).toHaveLength(1);
  }, 180_000);
});
