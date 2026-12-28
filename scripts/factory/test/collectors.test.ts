import { input as statusInput } from './status-fixture.ts';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  collect,
  type Collector,
  difference,
  HEARTBEAT_MS,
} from '../collect.ts';
import {
  closedSessions,
  heavyRoot,
  paseo,
  pendingHeartbeats,
  sessionCounts,
  slots,
} from '../collectors/local.ts';
import { plan } from '../collectors/plan.ts';
import { emptyState, foldLines } from '../fold.ts';
import * as passkey from '../passkey.ts';
import { HEARTBEAT_MAX_MIN, watchLines } from '../resets/watch.ts';
import { FACTORY_PATHS, PRODUCT_REPO, PROJECT } from '../project.ts';
import {
  MAX_REVIEWS_PER_ROLE,
  REVIEW_LABEL,
  REVIEW_ROLLOUT,
  reviewsEnabled,
} from '../review-request.ts';
import { readStoppedRoles, saveSeatState } from '../seat-state.ts';
import { STALE_AFTER } from '../dashboard/src/model.ts';
import { Store } from '../dashboard/src/store.ts';
import { claimCollectStart, extendCollectStart } from '../projects.ts';
import { readCollectSchedule } from '../collect-schedule.ts';
import { statusLines } from '../status.ts';
import { factoryPaths, type Paths } from '../log.ts';
import type { Runner } from '../runner.ts';
import { noteCommand, tickMetrics } from '../tick-metrics.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { writeInstallationSettings } from '../runtime/settings.ts';
import { MAX_TEXT } from '../schema.ts';
import { TASK_LABEL } from '../task-runner.ts';
import { agentRows } from '../dashboard/src/views.ts';
import { current } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const sha = (digit: string) => digit.repeat(40);
const none: Runner = () => ({
  code: 1,
  stdout: '',
  stderr: 'no tool in tests',
});

let paths: Paths;
let home: string;
let clock: number;
beforeEach(() => {
  home = testTempDir('shop-collect-');
  paths = factoryPaths({ FACTORY_HOME: home });
  clock = Date.parse('2026-12-01T14:00:00Z');
});
const pass = (
  collectors: Collector[],
  run: Runner = none,
  env: NodeJS.ProcessEnv = {},
) =>
  collect(collectors, {
    paths,
    run,
    env,
    now: () => new Date((clock += 60_000)),
  });

test('collector timing reports distinguish direct GitHub and delegated calls', () => {
  const [report] = pass([
    {
      name: 'profile',
      collect({ run }) {
        run('gh', ['api', 'rate_limit']);
        run('git', ['status']);
        return { observations: [], calls: 3 };
      },
    },
  ]);
  expect(report).toMatchObject({
    calls: 5,
    githubCommands: 1,
    delegatedCalls: 3,
  });
  expect(report.elapsedMs).toBeGreaterThanOrEqual(0);
});

test('tick metrics count successful slurped API pages and identify unexpanded calls', () => {
  const before = tickMetrics();
  noteCommand('gh', ['api', 'rate_limit'], { code: 0, stdout: '{}' });
  noteCommand('gh', ['api', 'repos/acme/shop/pulls', '--paginate', '--slurp'], {
    code: 0,
    stdout: '[[],[],[]]',
  });
  noteCommand(
    'gh',
    ['api', 'repos/acme/shop/pulls', '--paginate', '--jq', '.[]'],
    { code: 0, stdout: '[{},{}]' },
  );
  noteCommand('gh', ['pr', 'view', '1'], { code: 0, stdout: '{}' });
  const after = tickMetrics();
  expect(after.githubCommands - before.githubCommands).toBe(4);
  expect(after.githubApiPages - before.githubApiPages).toBe(4);
  expect(after.githubUnexpanded - before.githubUnexpanded).toBe(2);
});

describe('the difference a collector writes', () => {
  const state = emptyState();
  foldLines(state, [
    JSON.stringify({
      v: 1,
      ts: '2026-12-01T10:00:00Z',
      by: 'platform:b1b75648',
      op: 'set',
      subject: 'pr:1',
      state: 'ready',
      fields: { mine: 1 },
    }),
    JSON.stringify({
      v: 1,
      ts: '2026-12-01T10:00:01Z',
      by: 'rm:ce9fc68e',
      op: 'set',
      subject: 'pr:1',
      eta: '2026-12-01T12:00:00Z',
    }),
  ]);
  const subject = state.subjects['pr:1'];

  test('nothing new, or only a state it does not own, is no event', () => {
    expect(
      difference(
        { subject: 'pr:1', state: 'review', fields: { mine: 1 } },
        subject,
        'github',
      ),
    ).toBeNull();
    expect(
      difference(
        { subject: 'pr:1', state: 'draft', initialOnly: true },
        subject,
        'github',
      ),
    ).toBeNull();
    // A person's ETA stands over an estimate.
    expect(
      difference(
        { subject: 'pr:1', eta: '2026-12-01T13:00:00Z' },
        subject,
        'github',
      ),
    ).toBeNull();
  });

  test('only what changed, with null removing a field', () => {
    expect(
      difference(
        {
          subject: 'pr:1',
          state: 'landed',
          title: 'T',
          fields: { mine: 1, gone: null, labels: ['a'] },
          links: ['run:1'],
        },
        subject,
        'github',
      ),
    ).toEqual({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:1',
      state: 'landed',
      title: 'T',
      fields: { labels: ['a'] },
      links: ['run:1'],
    });
    expect(
      difference(
        { subject: 'pr:1', fields: { mine: null } },
        subject,
        'github',
      ),
    ).toMatchObject({ fields: { mine: null } });
  });
});

describe('collect runs', () => {
  afterEach(() => vi.restoreAllMocks());

  const steady: Collector = {
    name: 'steady',
    collect: () => ({
      observations: [
        { subject: 'slot:1', state: 'free', title: 'Heavy slot 1' },
      ],
    }),
  };

  test('a heartbeat when health changes and every 5 minutes, not every run', () => {
    pass([steady]);
    const first = current(paths).log_lines;
    expect(first).toBe(2);
    pass([steady]);
    expect(current(paths).log_lines).toBe(first);
    clock += HEARTBEAT_MS;
    pass([steady]);
    expect(current(paths).log_lines).toBe(first + 1);
  });

  test('a quiet collector never reads stale to the watcher or the dashboard between its heartbeats', () => {
    // The log contains no signed owner events. Keep registry reads off Git so
    // repeated state reads test heartbeat timing without subprocess latency.
    vi.spyOn(passkey, 'loadOwnerKeysFromGit').mockReturnValue({
      keys: [],
      fetched: false,
    });

    // Passes every 2 minutes, like the launchd job; a reader looks just before each.
    let at = Date.parse('2026-12-01T14:00:00Z');
    let oldest = 0;
    for (let index = 0; index < 60; index += 1) {
      const beat = current(paths).collectors.steady?.ts;
      if (beat) oldest = Math.max(oldest, at - Date.parse(beat));
      collect([steady], { paths, run: none, env: {}, now: () => new Date(at) });
      at += 2 * 60_000;
    }
    expect(oldest).toBeGreaterThan(0);
    expect(oldest).toBeLessThanOrEqual(HEARTBEAT_MS + 2 * 60_000);
    expect(oldest).toBeLessThan(HEARTBEAT_MAX_MIN * 60_000);
    expect(oldest).toBeLessThan(STALE_AFTER);
  });

  test('a paced observation stays current until its expected tick window, and a missed due run goes stale', () => {
    const started = clock;
    const observed = started + 30_000;
    // A recent interactive run would ordinarily suppress the next heartbeat.
    collect([steady], {
      paths,
      run: none,
      now: () => new Date(started - 60_000),
    });
    expect(claimCollectStart(home, {}, () => started)).toBe(started);
    collect([steady], {
      paths,
      run: none,
      now: () => new Date(observed),
      forceHeartbeat: true,
    });
    extendCollectStart(home, {}, started, 270, [home]);
    const schedule = readCollectSchedule(home)!;
    expect(schedule.next - started).toBe(607500);
    const state = current(paths);
    const actual = state.collectors.steady!.ts;
    expect(Date.parse(actual)).toBe(observed);
    let at = started + 720_000;
    const watch = (
      collectTickCeilingMs: () => number | undefined = () => undefined,
    ) =>
      watchLines(
        state,
        new Date(at),
        undefined,
        undefined,
        false,
        null,
        collectTickCeilingMs,
        undefined,
        readCollectSchedule(home),
      );
    const status = () =>
      statusLines({
        state,
        now: new Date(at),
        collectSchedule: readCollectSchedule(home),
        watch: [],
        capacity: [],
        cost: null,
        costAt: null,
        factoryMerge: null,
      })[0];
    const dashboard = new Store({
      statePath: paths.state,
      logPath: paths.log,
      timeZone: 'UTC',
      now: () => at,
    });
    dashboard.refresh();
    let ceilingChecks = 0;
    expect(
      watch(() => {
        ceilingChecks += 1;
        return undefined;
      }).some((line) => line.includes('collector-stale collector:steady')),
    ).toBe(false);
    expect(ceilingChecks).toBe(0);
    expect(status()).toContain('collectors fresh');
    expect(status()).toContain('log folded 12 min ago');
    expect(status()).toContain('paced: steady 12 min ago');
    expect(dashboard.model?.freshness.stale).toEqual([]);
    expect(dashboard.model?.freshness.snapshotStale).toBe(false);
    expect(dashboard.model?.freshness.generatedAt).toBe(state.generated_at);
    expect(dashboard.model?.freshness.pacedAt).toBe(actual);
    expect(dashboard.views?.fresh).toEqual({
      late: false,
      text: 'collection 12 min old',
    });

    // A new reservation with no observation cannot postpone this deadline.
    expect(claimCollectStart(home, {}, () => at)).toBe(at);
    at = schedule.next + 300_001;
    dashboard.refresh();
    expect(readCollectSchedule(home)).toEqual(schedule);
    expect(watch()).toContain(
      'ACTION collector-stale collector:steady stale 14',
    );
    // A live tick below its ceiling holds the alert as a NOTE.
    const held = watch(() => 30 * 60_000);
    expect(held).toContain('NOTE collector-stale collector:steady held 14');
    expect(held).not.toContain(
      'ACTION collector-stale collector:steady stale 14',
    );
    expect(watch(() => 14 * 60_000)).toContain(
      'ACTION collector-stale collector:steady stale 14',
    );
    expect(status()).toContain('stale: steady');
    expect(dashboard.model?.freshness.stale).toEqual([
      { name: 'steady', ts: actual, error: null },
    ]);
    expect(dashboard.model?.freshness.snapshotStale).toBe(true);
    expect(current(paths).collectors.steady!.ts).toBe(actual);

    // Even a newer completed reservation cannot make the old heartbeat fresh.
    extendCollectStart(home, {}, started + 720_000, 270, [home]);
    dashboard.refresh();
    expect(readCollectSchedule(home)!.started).toBe(started + 720_000);
    expect(watch()).toContain(
      'ACTION collector-stale collector:steady stale 14',
    );
    expect(status()).toContain('stale: steady');
    expect(dashboard.model?.freshness.stale).toEqual([
      { name: 'steady', ts: actual, error: null },
    ]);
  });

  test('a collector that throws is reported, and the others still write', () => {
    const broken: Collector = {
      name: 'broken',
      collect: () => {
        throw new Error('gh: could not resolve host');
      },
    };
    const reports = pass([broken, steady]);
    expect(reports.map((report) => [report.name, report.ok])).toEqual([
      ['broken', false],
      ['steady', true],
    ]);
    const state = current(paths);
    expect(state.collectors.broken).toMatchObject({
      ok: false,
      error: 'gh: could not resolve host',
    });
    expect(state.subjects['slot:1'].state).toBe('free');
  });

  test('an invalid observation is reported, not written, and the rest are', () => {
    const leaky: Collector = {
      name: 'leaky',
      collect: () => ({
        observations: [
          {
            subject: 'slot:1',
            state: 'held',
            fields: { command: ['Bearer', 'abcdefghijklmnop1234'].join(' ') },
          },
          { subject: 'slot:2', state: 'free' },
        ],
      }),
    };
    const [report] = pass([leaky]);
    expect(report).toMatchObject({ ok: false, events: 1 });
    expect(report.error).toMatch(/slot:1: .*bearer/);
    expect(current(paths).subjects['slot:1']).toBeUndefined();
  });

  test('state.json is written after every run', () => {
    pass([steady]);
    // The clock is read at the start, at the append and at the snapshot.
    expect(current(paths).generated_at).toBe('2026-12-01T14:03:00Z');
  });
});

describe('this Mac', () => {
  test('slots: the root is the machine`s, whatever TMPDIR holds', () => {
    const asked: string[] = [];
    const named: Runner = (command, args) => {
      asked.push([command, ...args].join(' '));
      return { code: 0, stdout: '/var/folders/x/T/\n', stderr: '' };
    };
    // A Mac's launchd, on any host.
    const mac = { TMPDIR: '/role/tmp', FACTORY_SCHEDULER: 'launchd' };
    expect(heavyRoot(mac, named)).toBe(
      `/var/folders/x/T/${FACTORY_PATHS.heavySlots}`,
    );
    expect(asked).toEqual(['getconf DARWIN_USER_TEMP_DIR']);
    const unknown: Runner = () => ({ code: 2, stdout: '', stderr: '' });
    expect(heavyRoot(mac, unknown)).toBe(`/tmp/${FACTORY_PATHS.heavySlots}`);
    expect(heavyRoot({ FACTORY_HEAVY_ROOT: '/pool' }, unknown)).toBe('/pool');
  });

  test('slots: on Linux the root is in /tmp, and macOS is not asked', () => {
    const asked: string[] = [];
    const linux: Runner = (command, args) => {
      asked.push([command, ...args].join(' '));
      return { code: 0, stdout: '/var/folders/x/T/\n', stderr: '' };
    };
    expect(
      heavyRoot({ TMPDIR: '/role/tmp', FACTORY_SCHEDULER: 'systemd' }, linux),
    ).toBe(`/tmp/${FACTORY_PATHS.heavySlots}`);
    expect(asked).toEqual([]);
  });

  test('slots: held by a live pid with its command, free otherwise', () => {
    const root = join(home, 'heavy');
    mkdirSync(join(root, 'slot-1'), { recursive: true });
    writeFileSync(join(root, 'slot-1', 'pid'), String(process.pid));
    mkdirSync(join(root, 'slot-2'), { recursive: true });
    writeFileSync(join(root, 'slot-2', 'pid'), '999999');
    const run: Runner = () => ({
      code: 0,
      stdout: 'pnpm pr:check\n',
      stderr: '',
    });
    pass([slots], run, { FACTORY_HEAVY_ROOT: root });
    const state = current(paths);
    expect(state.subjects['slot:1']).toMatchObject({
      state: 'held',
      fields: { pid: process.pid, command: 'pnpm pr:check' },
    });
    expect(state.subjects['slot:2'].state).toBe('free');
    // With no FACTORY_HEAVY_SLOTS it counts the slots heavy.sh hands out.
    expect(state.subjects['slot:3']).toBeUndefined();
  });

  // The count went from three back to two (issue 2572): the third slot stayed
  // in the state, free for ever, so the dashboard counted three and the watch
  // saw a free slot while both real ones were held.
  test('slots: one the Mac no longer has leaves the state', () => {
    const env = { FACTORY_HEAVY_ROOT: join(home, 'heavy') };
    pass([slots], none, { ...env, FACTORY_HEAVY_SLOTS: '3' });
    expect(Object.keys(current(paths).subjects)).toEqual([
      'slot:1',
      'slot:2',
      'slot:3',
    ]);
    pass([slots], none, env);
    expect(Object.keys(current(paths).subjects)).toEqual(['slot:1', 'slot:2']);
    expect(current(paths).subjects['slot:1'].fields.slots).toBe(2);
    pass([slots], none, { ...env, FACTORY_HEAVY_SLOTS: '3' });
    expect(current(paths).subjects['slot:3']?.state).toBe('free');
  });

  // The rule that drops a slot sits in the fold every subject goes through.
  const held = (by: string, subject: string, fields?: object) =>
    JSON.stringify({
      v: 1,
      ts: '2026-12-01T10:00:00Z',
      by,
      op: 'set',
      subject,
      title: subject,
      fields,
    });

  test('slots: a count drops slots only, whatever else carries a higher number', () => {
    const state = emptyState();
    const others = ['pr:2838', 'issue:2572', 'deploy:5', 'gate:7'];
    foldLines(state, [
      ...others.map((subject) => held('collector:github', subject)),
      held('collector:slots', 'slot:3'),
      held('collector:slots', 'slot:1', { slots: 2 }),
    ]);
    expect(Object.keys(state.subjects).sort()).toEqual(
      [...others, 'slot:1'].sort(),
    );
  });

  test('slots: an agent’s event drops none, whatever count it names', () => {
    const state = emptyState();
    foldLines(state, [
      held('collector:slots', 'slot:2'),
      held('platform:b1b75648', 'slot:1', { slots: 1 }),
    ]);
    expect(Object.keys(state.subjects).sort()).toEqual(['slot:1', 'slot:2']);
  });

  test('agents: the roster through Paseo', () => {
    const brief = join(home, 'roster.md');
    writeFileSync(
      brief,
      [
        '## Roster',
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        '| Lead | db9944b3-7b3c-404d-b1b3-86c34cd21375 | Claude |',
        '| Platform | 37ef5542-77b1-4679-adf9-d2c736527a03 | Claude |',
        '| Design | aeb2d5df-b71b-4cd0-9502-0251148c5e86 | Claude |',
      ].join('\n'),
    );
    process.env.FACTORY_HOME = dirname(brief);
    const run: Runner = () => ({
      code: 0,
      stdout: JSON.stringify([
        {
          id: 'db9944b3-7b3c-404d-b1b3-86c34cd21375',
          name: 'lead',
          status: 'idle',
        },
        {
          id: '37ef5542-77b1-4679-adf9-d2c736527a03',
          name: 'platform',
          status: 'running',
        },
      ]),
      stderr: '',
    });
    pass([paseo], run);
    const state = current(paths);
    expect(state.subjects['agent:lead'].state).toBe('idle');
    expect(state.subjects['agent:platform']).toMatchObject({
      state: 'working',
      fields: { agent: '37ef5542-77b1-4679-adf9-d2c736527a03' },
    });
    expect(state.subjects['agent:design']).toMatchObject({
      state: 'gone',
      fields: { status: 'missing' },
    });
  });
});

describe('live sessions', () => {
  test('Agents agrees with a standalone listing, including two sessions in one seat', () => {
    const env = { FACTORY_HOME: home, FACTORY_INSTALLATION_HOME: home };
    writeInstallationSettings(home, { runtime: 'standalone' }, env);
    const runtime = createStandaloneRuntime({ home, env, run: none });
    for (const role of ['lead', 'platform', 'platform']) {
      runtime.start({
        role,
        labels: { team: PROJECT.team, role, [TASK_LABEL]: '42' },
        entry: { provider: 'claude', model: 'claude-sonnet-4-6' },
        workspace: { folder: home },
        prompt: 'Read the issue',
      });
    }
    const listing = runtime.list();
    expect(listing).toHaveLength(3);
    pass([paseo], none, env);
    const rows = agentRows(Object.values(current(paths).subjects));
    expect(
      current(paths).subjects['agent:lead'].fields.host_slots,
    ).toMatchObject([{ name: 'local', used: 3 }]);
    expect(rows.every((row) => row.host === 'local')).toBe(true);
    expect(rows).toHaveLength(listing.length);
    for (const session of listing) {
      expect(rows.find((row) => row.id === session.id)).toMatchObject({
        role: session.labels?.role,
        status: session.status,
        task: '#42',
        provider: 'claude',
        model: 'claude-sonnet-4-6',
        account: 'claude',
        createdAt: session.createdAt,
        cost: session.cost,
      });
    }
  });

  const session = (
    id: string,
    role: string,
    status: string,
    cwd: string,
    team = PROJECT.team,
  ) => ({ id, name: role, status, cwd, labels: { team, role } });
  const HOME = '/fixture/alex';

  test('an idle runner alert goes through the listing and collector to status', () => {
    const id = '12345678-1111-4222-8333-444444444444';
    const agent = {
      ...session(id, 'backend-a', 'idle', HOME),
      host: 'build',
      unreachable: true,
    };
    pass([paseo], (_, args) => ({
      code: 0,
      stdout: args[0] === 'schedule' ? '[]' : JSON.stringify([agent]),
      stderr: '',
    }));
    const state = current(paths);
    expect(
      state.subjects['agent:backend-a']?.fields.session_details,
    ).toMatchObject([{ id, host: 'build', unreachable: true }]);
    expect(statusLines(statusInput({ state }))).toContain(
      `  backend-a ${id} (idle, held by unreachable host) on build`,
    );
  });

  test('invalid listing metadata cannot drop the session IDs or expose rejected values', () => {
    const id = '12345678-1111-4222-8333-444444444444';
    const second = '23456789-1111-4222-8333-444444444444';
    const huge = 'x'.repeat(MAX_TEXT + 1);
    const listed = [
      {
        ...session(id, 'platform', huge, HOME),
        provider: {},
        model: huge,
        createdAt: [],
        cost: '0',
      },
      {
        ...session(second, 'platform', 'idle', HOME),
        provider: '-----BEGIN OPENSSH PRIVATE KEY-----',
        model: 'safe',
        createdAt: huge,
      },
    ];
    const run: Runner = (_cmd, args) => ({
      code: 0,
      stdout: args[0] === 'schedule' ? '[]' : JSON.stringify(listed),
      stderr: '',
    });
    pass([paseo], run);
    const fields = current(paths).subjects['agent:platform'].fields;
    expect(fields.listed_sessions).toEqual([id, second]);
    expect(fields.session_details).toMatchObject([
      {
        id,
        status: 'unknown',
        provider: null,
        model: null,
        createdAt: null,
        cost: null,
      },
      {
        id: second,
        status: 'idle',
        provider: null,
        model: 'safe',
        createdAt: null,
      },
    ]);
  });

  test('counts per factory role, never a closed session, another team, or an unknown role', () => {
    const counts = sessionCounts(
      [
        session('a1', 'backend-a', 'idle', '~/wt/one'),
        session('a2', 'backend-a', 'running', '/fixture/alex/wt/one'),
        session('a3', 'backend-a', 'closed', '~/wt/one'),
        session('b1', 'release-manager', 'running', '~/repo'),
        session('b2', 'reviewer', 'idle', '~/repo'),
        session('b3', 'security', 'idle', '~/repo'),
        session('c1', 'backend-b', 'idle', '~/wt/two', 'other-team'),
        session('c2', 'lead', 'idle', '~/repo'),
        session('c3', 'constructor', 'idle', '~/repo'),
      ],
      HOME,
    );
    expect(Object.fromEntries(counts.roles)).toEqual({
      'backend-a': 2,
      rm: 1,
      g5: 1,
      g6: 1,
    });
    // The reviewers and the RM share one folder: only builders are counted by worktree.
    expect(Object.fromEntries(counts.worktrees)).toEqual({
      '/fixture/alex/wt/one': 2,
    });
  });

  // The fixture's live G5 reviews fill MAX_REVIEWS_PER_ROLE; `overCapReview`
  // adds one more.
  const overCap = `ACTION duplicate-session agent:g5 reviews ${MAX_REVIEWS_PER_ROLE + 1}`;
  test.each([
    { scenario: 'at cap', expected: '', rollout: true },
    {
      scenario: 'over cap',
      overCapReview: true,
      expected: overCap,
      rollout: true,
    },
    {
      scenario: 'while the finished review still has time to retire',
      overCapReview: true,
      finishedReviewAge: 11,
      expected: '',
      rollout: true,
    },
    {
      scenario: 'when retirement is overdue',
      overCapReview: true,
      finishedReviewAge: 12,
      expected: overCap,
      rollout: true,
    },
    {
      scenario: 'standing seat left live after seat stop',
      standingSeat: true,
      expected: 'ACTION duplicate-session agent:g5 standing 1',
      rollout: true,
    },
    {
      scenario: 'before rollout',
      expected: `ACTION duplicate-session agent:g5 sessions ${MAX_REVIEWS_PER_ROLE}`,
      rollout: false,
    },
  ])(
    'watch reports reviewer sessions $scenario',
    ({ overCapReview, finishedReviewAge, standingSeat, expected, rollout }) => {
      const id = (n: number) =>
        `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      const at = new Date(clock).toISOString();
      process.env.FACTORY_HOME = home;
      writeFileSync(
        join(home, 'roster.md'),
        [
          '## Roster',
          '| Role | Agent ID | Model |',
          '| --- | --- | --- |',
          `| Lead | ${id(1)} | Claude |`,
          `| Backend A | ${id(4)} | Claude |`,
          // Cutover can leave no assigned seat for a reviewer.
          ...(overCapReview ? [] : [`| G5 reviewer | ${id(2)} | Claude |`]),
          `| G6 security reviewer | ${id(3)} | Claude |`,
        ].join('\n'),
      );
      if (rollout) {
        writeFileSync(join(home, REVIEW_ROLLOUT), '');
        saveSeatState(home, [
          {
            role: 'qualityReviewer',
            action: 'stop',
            at,
            reason: 'review cutover',
          },
        ]);
      }
      // One live G5 review has lost its label, one is still being recorded,
      // and one has both sources of identity; labelled ones fill the rest of
      // the cap.
      writeFileSync(
        join(home, 'review-sessions.json'),
        JSON.stringify(
          [20, 22].map((n) => ({
            id: id(n + 10),
            repo: PRODUCT_REPO,
            number: n,
            reviewer: 'g5',
            proofPlan: false,
            head: sha('a'),
            requestedAt: at,
            attempts: 1,
            status: 'active',
            agent: id(n),
            ...(n === 20 && finishedReviewAge !== undefined
              ? {
                  status: 'finished',
                  // The collector advances the fixture clock by a minute.
                  finishedAt: new Date(
                    clock + (1 - finishedReviewAge) * 60_000,
                  ).toISOString(),
                }
              : {}),
          })),
        ),
      );
      const reviewer = (
        n: number,
        role: string,
        labelled: boolean,
        status = 'running',
      ) => {
        const agent = session(id(n), role, status, '~/repo');
        return labelled
          ? {
              ...agent,
              labels: { ...agent.labels, [REVIEW_LABEL]: id(n + 10) },
            }
          : agent;
      };
      const agents = [
        reviewer(20, 'reviewer', false),
        reviewer(21, 'reviewer', true),
        reviewer(22, 'reviewer', true),
        reviewer(23, 'reviewer', true, 'closed'),
        ...Array.from({ length: MAX_REVIEWS_PER_ROLE - 3 }, (_, n) =>
          reviewer(50 + n, 'reviewer', true),
        ),
        ...(overCapReview ? [reviewer(24, 'reviewer', true)] : []),
        ...(standingSeat ? [reviewer(2, 'reviewer', false)] : []),
        reviewer(25, 'security', true),
        reviewer(26, 'security', true),
        reviewer(27, 'security', true),
        session(id(4), 'backend-a', 'idle', '~/wt/one'),
        session(id(5), 'backend-a', 'running', '~/wt/one'),
      ];
      const run: Runner = (_, args) => ({
        code: 0,
        stdout: JSON.stringify(args[0] === 'ls' ? agents : []),
        stderr: '',
      });

      expect(pass([paseo], run)).toMatchObject([{ ok: true }]);
      expect(
        watchLines(
          current(paths),
          new Date(clock),
          undefined,
          readStoppedRoles(home),
          reviewsEnabled(paths),
        )
          .filter((line) => line.startsWith('ACTION duplicate-session '))
          .sort(),
      ).toEqual([
        'ACTION duplicate-session agent:backend-a cwd 2',
        'ACTION duplicate-session agent:backend-a sessions 2',
        ...(expected ? [expected] : []),
        ...(rollout ? [] : ['ACTION duplicate-session agent:g6 sessions 3']),
      ]);
    },
  );

  test('watchLines respects raised and per-role review session limits for duplicate-session alerts', () => {
    writeFileSync(join(home, REVIEW_ROLLOUT), '');
    const id = (n: number) =>
      `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const reviewAgent = (n: number, role: 'reviewer' | 'security') => ({
      ...session(id(n), role, 'running', `/tmp/review-${n}`),
      labels: {
        team: PROJECT.team,
        role,
        [REVIEW_LABEL]: id(n + 100),
      },
    });
    const agents = [
      ...Array.from({ length: 9 }, (_, n) => reviewAgent(1 + n, 'reviewer')),
      ...Array.from({ length: 9 }, (_, n) => reviewAgent(20 + n, 'security')),
    ];
    const run: Runner = (_, args) => ({
      code: 0,
      stdout: JSON.stringify(args[0] === 'ls' ? agents : []),
      stderr: '',
    });
    expect(pass([paseo], run)).toMatchObject([{ ok: true }]);
    // With G5 limit 10 and G6 limit 8, 9 G5 sessions are allowed while 9 G6 sessions alert.
    expect(
      watchLines(
        current(paths),
        new Date(clock),
        undefined,
        new Set(),
        true,
        null,
        undefined,
        { g5: 10, g6: 8 },
      ).filter((line) => line.startsWith('ACTION duplicate-session ')),
    ).toEqual(['ACTION duplicate-session agent:g6 reviews 9']);
  });

  test('one worktree spelled two ways (a symlink) is one worktree, as the spawn refusal sees it', () => {
    const real = join(home, 'wt-real');
    const link = join(home, 'wt-link');
    mkdirSync(real);
    symlinkSync(real, link);
    const counts = sessionCounts(
      [
        session('a1', 'backend-a', 'idle', real),
        session('a2', 'backend-b', 'running', link),
      ],
      HOME,
    );
    expect(Object.fromEntries(counts.worktrees)).toEqual({
      [realpathSync(real)]: 2,
    });
  });

  test('the paseo collector writes both counts on the roster agent', () => {
    const brief = join(home, 'roster.md');
    writeFileSync(
      brief,
      [
        '## Roster',
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        '| Lead | db9944b3-7b3c-404d-b1b3-86c34cd21375 | Claude |',
        '| Backend A | 50a2dabd-d06a-47e0-9cee-68e42993bc4a | Claude |',
        '| Release manager | 0264a44d-94b9-45d5-81e8-ebcfdd71c0d5 | Claude |',
      ].join('\n'),
    );
    process.env.FACTORY_HOME = dirname(brief);
    const run: Runner = () => ({
      code: 0,
      stdout: JSON.stringify([
        {
          ...session(
            '50a2dabd-d06a-47e0-9cee-68e42993bc4a',
            'backend-a',
            'idle',
            `${homedir()}/wt/one`,
          ),
          backgroundWork: { count: 2 },
          updatedAt: '2026-12-13T12:59:59.000Z',
        },
        session(
          '594c2da2-0000-4000-8000-000000000000',
          'backend-a',
          'running',
          '~/wt/one',
        ),
        session(
          '0264a44d-94b9-45d5-81e8-ebcfdd71c0d5',
          'release-manager',
          'running',
          '~/repo',
        ),
      ]),
      stderr: '',
    });
    pass([paseo], run);
    const state = current(paths);
    expect(state.subjects['agent:backend-a'].fields).toMatchObject({
      sessions: 2,
      cwd_sessions: 2,
      // The session's own background tasks (`paseo ls`: backgroundWork.count).
      background: 2,
      // The last activity, floored to the hour (a claim holds while it is in the TTL).
      active_at: '2026-12-13T12:00:00.000Z',
    });
    // A listing with no count is none.
    expect(state.subjects['agent:rm'].fields).toMatchObject({
      sessions: 1,
      background: 0,
    });
    // Not a builder: no worktree count (a null field is dropped).
    expect(state.subjects['agent:rm'].fields.cwd_sessions ?? null).toBeNull();
  });

  test('pendingHeartbeats counts active agent schedules by unique prefix or full UUID', () => {
    const ids = [
      '37ef5542-77b1-4679-adf9-d2c736527a03',
      'db9944b3-7b3c-404d-b1b3-86c34cd21375',
      'abcdef01-0000-4000-8000-000000000001',
      'abcdef02-0000-4000-8000-000000000002',
    ];
    const run: Runner = (_cmd, args) => {
      expect(args).toEqual(['schedule', 'ls', '--all', '--json']);
      return {
        code: 0,
        stdout: JSON.stringify([
          { status: 'active', target: 'agent:37ef554' },
          {
            status: 'active',
            target: 'agent:37ef5542-77b1-4679-adf9-d2c736527a03',
          },
          { status: 'completed', target: 'agent:37ef554' },
          { status: 'paused', target: 'agent:db9944b' },
          { status: 'active', target: 'new-agent:37ef554' },
          { status: 'active', target: 'agent:37ef' },
          // Ambiguous prefix matching both abcdef01 and abcdef02: ignored.
          { status: 'active', target: 'agent:abcdef0' },
          // Unambiguous 8-char prefix: counted.
          { status: 'active', target: 'agent:abcdef01' },
        ]),
        stderr: '',
      };
    };
    const counts = pendingHeartbeats(run, ids);
    expect(counts.get(ids[0]!)).toBe(2);
    expect(counts.get(ids[1]!)).toBeUndefined();
    expect(counts.get(ids[2]!)).toBe(1);
    expect(counts.get(ids[3]!)).toBeUndefined();

    // Command failure or malformed output returns empty map without throwing.
    expect(pendingHeartbeats(none, ids).size).toBe(0);
    expect(
      pendingHeartbeats(
        () => ({ code: 0, stdout: 'not-json', stderr: '' }),
        ids,
      ).size,
    ).toBe(0);
    expect(
      pendingHeartbeats(() => ({ code: 0, stdout: '{}', stderr: '' }), ids)
        .size,
    ).toBe(0);
  });

  test('the paseo collector marks a second session gone once its row and session are (issue 4838)', () => {
    const id = '50a2dabd-d06a-47e0-9cee-68e42993bc4a';
    const brief = join(home, 'roster.md');
    const roster = (...rows: string[]) =>
      writeFileSync(
        brief,
        [
          '## Roster',
          '| Role | Agent ID | Model |',
          '| --- | --- | --- |',
          '| Lead | db9944b3-7b3c-404d-b1b3-86c34cd21375 | Claude |',
          ...rows,
        ].join('\n'),
      );
    process.env.FACTORY_HOME = dirname(brief);
    let listed = [session(id, 'backend-a-2', 'running', '~/wt/two')];
    const run: Runner = () => ({
      code: 0,
      stdout: JSON.stringify(listed),
      stderr: '',
    });
    const seen = () => {
      pass([paseo], run);
      return current(paths).subjects['agent:backend-a-2']?.state;
    };
    roster(`| Backend A 2 | ${id} | Claude |`);
    expect(seen()).toBe('working');
    // A roster that lost the row of a live session says nothing about it.
    roster();
    expect(seen()).toBe('working');
    listed = [];
    expect(seen()).toBe('gone');
  });

  test('the paseo collector records every closed session Paseo still lists, roster or not (issue 4967)', () => {
    const brief = join(home, 'roster.md');
    writeFileSync(
      brief,
      [
        '## Roster',
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        '| Platform | 37ef5542-77b1-4679-adf9-d2c736527a03 | Claude |',
      ].join('\n'),
    );
    process.env.FACTORY_HOME = dirname(brief);
    const ROSTERED = '37ef5542-77b1-4679-adf9-d2c736527a03';
    const SECOND = 'b1c94814-1111-4222-8333-444444444444';
    const OTHER_TEAM = 'c3d7be5d-1111-4222-8333-444444444444';
    const lead = '12345678-1111-4222-8333-444444444444';
    let listed = [
      {
        ...session(lead, 'lead', 'idle', '~/wt/lead'),
        provider: 'codex/model-a',
        cost: 1.25,
        createdAt: '2026-12-01T13:00:00Z',
      },
      session(ROSTERED, 'platform', 'closed', '~/wt/platform'),
      session(SECOND, 'backend-a-2', 'closed', '~/wt/a2'),
      session(OTHER_TEAM, 'backend-d', 'closed', '~/wt/d', 'other-team'),
      session('not-a-session-id', 'backend-a', 'closed', '~/wt/a'),
    ];
    const run: Runner = (_cmd, args) => ({
      code: 0,
      stdout: args[0] === 'schedule' ? '[]' : JSON.stringify(listed),
      stderr: '',
    });
    pass([paseo], run);
    const first = '2026-12-01T14:01:00.000Z';
    let state = current(paths);
    expect(state.subjects['agent:lead'].fields.listed_sessions).toEqual([lead]);
    expect(state.subjects['agent:lead'].fields.session_details).toEqual([
      {
        id: lead,
        provider: 'codex',
        model: 'model-a',
        status: 'idle',
        cost: 1.25,
        createdAt: '2026-12-01T13:00:00Z',
        task: null,
      },
    ]);
    expect(state.subjects['agent:platform'].fields.listed_sessions).toEqual([
      ROSTERED,
    ]);
    expect(state.subjects['agent:platform'].fields.closed_sessions).toEqual([
      { id: ROSTERED, since: first },
    ]);
    expect(state.subjects['agent:backend-a-2'].fields.closed_sessions).toEqual([
      { id: SECOND, since: first },
    ]);
    expect(state.subjects['agent:backend-d']).toBeUndefined();
    expect(state.subjects['agent:backend-a']).toBeUndefined();
    // A later pass keeps when each was first seen closed.
    pass([paseo], run);
    expect(
      current(paths).subjects['agent:backend-a-2'].fields.closed_sessions,
    ).toEqual([{ id: SECOND, since: first }]);
    expect(
      current(paths).subjects['agent:backend-a-2'].fields.session_details,
    ).toMatchObject([{ id: SECOND }]);
    // Once archived (no longer listed), the role's record clears.
    listed = [session(ROSTERED, 'platform', 'idle', '~/wt/platform')];
    pass([paseo], run);
    state = current(paths);
    expect(
      state.subjects['agent:backend-a-2'].fields.session_details,
    ).toBeUndefined();
    expect(
      state.subjects['agent:backend-a-2'].fields.listed_sessions,
    ).toBeUndefined();
    expect(
      state.subjects['agent:backend-a-2'].fields.closed_sessions,
    ).toBeUndefined();
    expect(
      state.subjects['agent:platform'].fields.closed_sessions,
    ).toBeUndefined();
  });

  test("a closed roster session's list entry starts from its closed_since (issue 4967)", () => {
    const id = '37ef5542-77b1-4679-adf9-d2c736527a03';
    const other = 'b1c94814-1111-4222-8333-444444444444';
    const fields: Record<string, Record<string, unknown>> = {
      platform: {
        agent: id,
        status: 'closed',
        closed_since: '2026-12-01T09:00:00.000Z',
      },
    };
    const now = new Date('2026-12-01T14:00:00Z');
    expect(
      closedSessions(
        [
          session(id, 'platform', 'closed', '~/wt/platform'),
          session(other, 'platform', 'closed', '~/wt/platform'),
        ],
        (role) => fields[role],
        [],
        now,
      ).get('platform'),
    ).toEqual([
      { id, since: '2026-12-01T09:00:00.000Z' },
      { id: other, since: now.toISOString() },
    ]);
  });

  test('the paseo collector writes pending active heartbeat counts on roster agents', () => {
    const brief = join(home, 'roster.md');
    writeFileSync(
      brief,
      [
        '## Roster',
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        '| Lead | db9944b3-7b3c-404d-b1b3-86c34cd21375 | Claude |',
        '| Platform | 37ef5542-77b1-4679-adf9-d2c736527a03 | Claude |',
        '| Design | aeb2d5df-b71b-4cd0-9502-0251148c5e86 | Claude |',
      ].join('\n'),
    );
    process.env.FACTORY_HOME = dirname(brief);
    let platformStatus = 'closed';
    const run: Runner = (_cmd, args) => {
      if (args[0] === 'schedule')
        return {
          code: 0,
          stdout: JSON.stringify([
            { status: 'active', target: 'agent:37ef554' },
            { status: 'completed', target: 'agent:aeb2d5d' },
          ]),
          stderr: '',
        };
      return {
        code: 0,
        stdout: JSON.stringify([
          session(
            '37ef5542-77b1-4679-adf9-d2c736527a03',
            'platform',
            platformStatus,
            '~/wt/platform',
          ),
          session(
            'aeb2d5df-b71b-4cd0-9502-0251148c5e86',
            'design',
            'closed',
            '~/wt/design',
          ),
        ]),
        stderr: '',
      };
    };
    pass([paseo], run);
    const state = current(paths);
    expect(state.subjects['agent:platform'].fields).toMatchObject({
      status: 'closed',
      closed_since: '2026-12-01T14:01:00.000Z',
      heartbeats: 1,
    });
    expect(state.subjects['agent:design'].fields).toMatchObject({
      status: 'closed',
      heartbeats: 0,
    });
    pass([paseo], run);
    expect(current(paths).subjects['agent:platform'].fields.closed_since).toBe(
      '2026-12-01T14:01:00.000Z',
    );
    platformStatus = 'idle';
    pass([paseo], run);
    expect(
      current(paths).subjects['agent:platform'].fields.closed_since,
    ).toBeUndefined();
    platformStatus = 'closed';
    const secondClose = new Date(clock + 60_000).toISOString();
    pass([paseo], run);
    expect(current(paths).subjects['agent:platform'].fields.closed_since).toBe(
      secondClose,
    );
  });

  test('the paseo collector records an active reviewer from the roster', () => {
    const brief = join(home, 'roster.md');
    writeFileSync(
      brief,
      [
        '## Roster',
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        '| Lead | db9944b3-7b3c-404d-b1b3-86c34cd21375 | Claude |',
        '| G5 reviewer | 1d8d4041-907b-4870-b6a2-093221b76c74 | Claude Sonnet 5.5 |',
      ].join('\n'),
    );
    process.env.FACTORY_HOME = dirname(brief);
    const run: Runner = (_cmd, args) => {
      if (args[0] === 'schedule') return { code: 0, stdout: '[]', stderr: '' };
      return {
        code: 0,
        stdout: JSON.stringify([
          session(
            '1d8d4041-907b-4870-b6a2-093221b76c74',
            'reviewer',
            'idle',
            '~/repo',
          ),
        ]),
        stderr: '',
      };
    };
    pass([paseo], run);
    const state = current(paths);
    expect(state.subjects['agent:g5']).toMatchObject({
      state: 'idle',
      fields: {
        agent: '1d8d4041-907b-4870-b6a2-093221b76c74',
        status: 'idle',
        sessions: 1,
      },
    });
    expect(state.subjects['agent:g5'].fields.cwd_sessions ?? null).toBeNull();
  });
});

/** `git log` of main as the plan collector reads it, oldest first here. */
const main = (...commits: [string, string, string][]): Runner => {
  const log = commits
    .map(
      ([digit, at, subject]) =>
        `${sha(digit)}\t${Date.parse(at) / 1000}\t${subject}`,
    )
    .reverse()
    .join('\n');
  return (command, args) =>
    command === 'git' && args[0] === 'log'
      ? { code: 0, stdout: log, stderr: '' }
      : none(command, args);
};
const landedPr = (
  number: number,
  ts: string,
  fields: Record<string, unknown>,
  title?: string,
) =>
  `${JSON.stringify({ v: 1, ts, by: 'collector:github', op: 'set', subject: `pr:${number}`, state: 'landed', title, fields })}\n`;
const append = (text: string) => writeFileSync(paths.log, text, { flag: 'a' });
const subject = (id: string) => current(paths).subjects[`task:${id}`];

describe('the plan: the union of what landed', () => {
  // The real rows of 2026-12-04: 2b-E3-04 and 2b-E4-15 read `next`.
  const real = () => {
    pass([plan], main());
    append(
      landedPr(1553, '2026-12-01T14:10:00Z', {
        blockCriteria: ['2b-E3-04.AC1'],
      }) +
        landedPr(1651, '2026-12-01T14:10:01Z', {
          linkCriteria: ['2b-E4-15.AC2'],
        }),
    );
  };

  test('a task is done when its landed pull requests name every criterion between them', () => {
    real();
    pass([plan], main());
    expect(subject('2b-E3-04').state).toBe('next');
    expect(subject('2b-E4-15').state).toBe('next');
    append(
      landedPr(1557, '2026-12-01T14:20:00Z', {
        blockCriteria: ['2b-E3-04.AC2'],
      }) +
        landedPr(1673, '2026-12-01T14:21:00Z', {
          linkCriteria: ['2b-E4-15.AC1', '2b-E4-15.AC3'],
        }) +
        landedPr(1716, '2026-12-01T14:22:00Z', {
          linkCriteria: ['2b-E3-04.AC2'],
        }),
    );
    pass(
      [plan],
      main(
        ['a', '2026-12-01T09:00:00Z', 'Hand Train 290: #1553, #1633'],
        ['b', '2026-12-01T10:00:00Z', 'Hand Train 294: #1557, #1653, #1659'],
        ['c', '2026-12-01T11:00:00Z', 'Hand Train 310: #1508, #1716'],
      ),
    );
    // Done when the union completed (#1557 on main), not at the later landing.
    expect(subject('2b-E3-04')).toMatchObject({
      state: 'done',
      fields: {
        pr: 1557,
        done_at: '2026-12-01T10:00:00Z',
        proved_by: [1553, 1557, 1716],
      },
    });
    expect(subject('2b-E4-15')).toMatchObject({
      state: 'done',
      fields: { pr: 1673, proved_by: [1651, 1673] },
    });
  });

  test('one criterion short stays `next`, and a pull request that has not landed adds nothing', () => {
    real();
    append(
      `${JSON.stringify({ v: 1, ts: '2026-12-01T14:15:00Z', by: 'collector:github', op: 'set', subject: 'pr:1557', state: 'review', fields: { linkCriteria: ['2b-E3-04.AC2'] } })}\n`,
    );
    pass([plan], main());
    expect(subject('2b-E3-04').state).toBe('next');
  });

  test('a task someone reopened is not marked done again by the same landings', () => {
    real();
    append(
      landedPr(1557, '2026-12-01T14:20:00Z', {
        blockCriteria: ['2b-E3-04.AC2'],
      }),
    );
    pass([plan], main());
    append(
      `${JSON.stringify({ v: 1, ts: '2026-12-01T14:30:00Z', by: 'collector:history', op: 'set', subject: 'task:2b-E3-04', state: 'next', fields: { done_at: null } })}\n`,
    );
    pass([plan], main());
    expect(subject('2b-E3-04').state).toBe('next');
    // A new landing for it is new proof.
    append(
      landedPr(1900, '2026-12-01T14:40:00Z', {
        linkCriteria: ['2b-E3-04.AC2'],
      }),
    );
    pass([plan], main());
    expect(subject('2b-E3-04')).toMatchObject({
      state: 'done',
      fields: { proved_by: [1553, 1557, 1900] },
    });
  });

  const trains: [string, string, string][] = [
    ['a', '2026-12-01T09:00:00Z', 'Hand Train 290: #1553, #1633'],
    ['b', '2026-12-01T10:00:00Z', 'Train 294: #1557, #1653'],
  ];
  const both = () => {
    real();
    append(
      landedPr(1557, '2026-12-01T14:20:00Z', {
        blockCriteria: ['2b-E3-04.AC2'],
      }),
    );
    pass([plan], main(...trains));
    expect(subject('2b-E3-04').state).toBe('done');
  };

  test("a reverted train on main takes its pull requests' criteria back, and a re-landing gives them again", () => {
    both();
    const reverted = main(...trains, [
      'c',
      '2026-12-01T11:00:00Z',
      'Revert "Train 294: #1557, #1653 (#1660)" (#1901)',
    ]);
    pass([plan], reverted);
    expect(subject('2b-E3-04').state).toBe('next');
    expect(subject('2b-E3-04').fields).toMatchObject({ reverted: true });
    expect(subject('2b-E3-04').fields.done_at ?? null).toBeNull();
    expect(subject('2b-E3-04').fields.proved_by ?? null).toBeNull();
    append(
      landedPr(1910, '2026-12-01T15:00:00Z', {
        linkCriteria: ['2b-E3-04.AC2'],
      }),
    );
    pass([plan], reverted);
    expect(subject('2b-E3-04')).toMatchObject({
      state: 'done',
      fields: { proved_by: [1553, 1910] },
    });
    expect(subject('2b-E3-04').fields.reverted ?? null).toBeNull();
  });

  test("a revert that landed through a train is read from the reverting pull request's title", () => {
    both();
    append(
      landedPr(
        1901,
        '2026-12-01T15:00:00Z',
        {},
        'Revert "Train 294: #1557, #1653 (#1660)"',
      ),
    );
    pass(
      [plan],
      main(...trains, ['c', '2026-12-01T11:00:00Z', 'Train 300: #1901']),
    );
    expect(subject('2b-E3-04').state).toBe('next');
  });

  test('a revert of the revert restores the landing', () => {
    both();
    pass(
      [plan],
      main(
        ...trains,
        ['c', '2026-12-01T11:00:00Z', 'Revert "Train 294: #1557, #1653"'],
        [
          'd',
          '2026-12-01T12:00:00Z',
          'Revert "Revert "Train 294: #1557, #1653""',
        ],
      ),
    );
    expect(subject('2b-E3-04').state).toBe('done');
  });

  test('when main cannot be read, nothing is marked', () => {
    real();
    append(
      landedPr(1557, '2026-12-01T14:20:00Z', {
        blockCriteria: ['2b-E3-04.AC2'],
      }),
    );
    const [report] = pass([plan], none);
    expect(report.ok).toBe(false);
    expect(subject('2b-E3-04').state).toBe('next');
  });
});

describe('the plan', () => {
  test('seeds every task once, and marks one done when a landed block names all its criteria', () => {
    pass([plan], main());
    let state = current(paths);
    const tasks = Object.values(state.subjects).filter(
      (subject) => subject.kind === 'task',
    );
    // The example project's plan (docs/plans/example.json) has four tasks.
    expect(tasks).toHaveLength(4);
    const task = tasks.find(
      (item) => (item.fields.criteria as string[]).length >= 2,
    )!;
    expect(task.state).toBe('next');
    expect(task.fields.epic_title).toEqual(expect.any(String));
    expect(task.fields.epic_title).not.toBe('');
    // The wave is what the example project's planId.taskWave captures.
    expect(tasks.map((item) => item.fields.wave).sort()).toEqual([
      '0',
      '2a',
      '2b',
      '2b',
    ]);
    const criteria = task.fields.criteria as string[];

    // A claim is never undone by the seed.
    writeFileSync(
      paths.log,
      `${JSON.stringify({ v: 1, ts: '2026-12-01T14:10:00Z', by: 'platform:b1b75648', op: 'set', subject: `task:${task.id}`, state: 'claimed' })}\n` +
        // A landed PR whose block names only some of the criteria proves nothing.
        `${JSON.stringify({ v: 1, ts: '2026-12-01T14:11:00Z', by: 'collector:github', op: 'set', subject: 'pr:7', state: 'landed', fields: { blockCriteria: criteria.slice(0, 1) } })}\n`,
      { flag: 'a' },
    );
    pass([plan], main());
    expect(current(paths).subjects[`task:${task.id}`].state).toBe('claimed');

    writeFileSync(
      paths.log,
      `${JSON.stringify({ v: 1, ts: '2026-12-01T14:12:00Z', by: 'collector:github', op: 'set', subject: 'pr:8', state: 'landed', fields: { blockCriteria: criteria } })}\n`,
      { flag: 'a' },
    );
    pass([plan], main());
    state = current(paths);
    expect(state.subjects[`task:${task.id}`]).toMatchObject({
      state: 'done',
      fields: { pr: 8, done_at: '2026-12-01T14:12:00Z' },
    });
    expect(
      state.subjects[`wave:${task.fields.wave as string}`].fields.tasks_done,
    ).toBe(1);
  });

  test("the paseo collector keeps when an agent's usage limit resets", () => {
    const brief = join(home, 'roster.md');
    writeFileSync(
      brief,
      [
        '## Roster',
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        '| Lead | db9944b3-7b3c-404d-b1b3-86c34cd21375 | Claude |',
        '| Backend A | 50a2dabd-d06a-47e0-9cee-68e42993bc4a | Claude |',
      ].join('\n'),
    );
    process.env.FACTORY_HOME = dirname(brief);
    const records = join(home, 'paseo', 'agents', 'wt');
    mkdirSync(records, { recursive: true });
    const fail = (lastError: string) =>
      writeFileSync(
        join(records, '50a2dabd-d06a-47e0-9cee-68e42993bc4a.json'),
        JSON.stringify({
          lastError,
          attentionTimestamp: '2026-12-08T10:48:00Z',
        }),
      );
    let status = 'error';
    const run: Runner = () => ({
      code: 0,
      stdout: JSON.stringify([
        {
          id: '50a2dabd-d06a-47e0-9cee-68e42993bc4a',
          name: 'SHOP Backend A',
          status,
          labels: { team: PROJECT.team, role: 'backend-a' },
        },
      ]),
      stderr: '',
    });
    const limit = () => {
      pass([paseo], run, { PASEO_HOME: join(home, 'paseo') });
      return current(paths).subjects['agent:backend-a'].fields.limit_reset;
    };
    fail("You've hit your 5-hour limit · resets 5:30am (America/Los_Angeles)");
    expect(limit()).toBe('2026-12-08T13:30:00.000Z');
    fail('Claude stopped unexpectedly (exit code 143).');
    expect(limit()).toBeUndefined();
    fail("You've hit your 5-hour limit · resets 5:30am (America/Los_Angeles)");
    limit();
    status = 'running';
    expect(limit()).toBeUndefined();
  });
});
