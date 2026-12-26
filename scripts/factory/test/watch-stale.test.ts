// A collector that skipped its runs (the quota floor, 2026-12-08) leaves state
// that may be hours old: a queue draft that merged and closed still reads "ci",
// and the watch called it stalled (ci-tests, q3054 at 18:3xZ and q3059 at 18:45Z).
import { expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { emptyState, foldLines } from '../fold.ts';
import { G6_APPROVAL, PRODUCT } from '../project.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import type { ProjectFile, ReviewPolicy } from '../project-types.ts';
import { watchLines } from '../resets/watch.ts';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { standIn } from '../../testing/stand-in.ts';

const NOW = new Date('2026-12-08T19:00:00Z');
const ago = (minutes: number) =>
  `${new Date(NOW.getTime() - minutes * 60_000).toISOString().slice(0, 19)}Z`;

const draft = (n: number, state: string, since: string) =>
  JSON.stringify({
    v: 1,
    ts: since,
    by: 'collector:github',
    op: 'set',
    subject: `train:q${n}`,
    state,
    fields: { checking: [n], members: [n] },
  });
const beat = (ts: string, ok: boolean, name = 'github') =>
  JSON.stringify({
    v: 1,
    ts,
    by: `collector:${name}`,
    op: 'collect',
    subject: `collector:${name}`,
    fields: ok ? { ok } : { ok, error: 'gh REST has 954 of 5000 left' },
  });

const stateOf = (...lines: string[]) => {
  const state = emptyState();
  foldLines(state, lines);
  return state;
};
const watch = (...lines: string[]) => watchLines(stateOf(...lines), NOW);

const stalled = draft(3054, 'ci', ago(120));
const unmerged = draft(3055, 'green', ago(40));
const ALARMS = [
  'ACTION train-stalled train:q3054 pending 120',
  'ACTION train-green-unmerged train:q3055 green 40',
];

test('with a working collector, a stalled and an unmerged draft are alarms', () => {
  expect(watch(stalled, unmerged, beat(ago(1), true))).toEqual(ALARMS);
});

test('a collector that is failing makes them a note with the time it began', () => {
  const lines = watch(
    stalled,
    unmerged,
    beat(ago(50), true),
    beat(ago(25), false),
    beat(ago(20), false),
    beat(ago(1), false),
  );
  expect(lines).toEqual(['NOTE state-stale collector:github since 1835Z']);
});

test('a collector that works again brings the alarms back', () => {
  expect(
    watch(stalled, unmerged, beat(ago(35), false), beat(ago(1), true)),
  ).toEqual(ALARMS);
});

test('another collector failing does not hide them', () => {
  expect(watch(stalled, unmerged, beat(ago(1), false, 'actions'))).toEqual(
    ALARMS,
  );
});

test('a failure for 30 minutes is an alarm of its own, and the note stays', () => {
  expect(watch(stalled, beat(ago(29), false), beat(ago(1), false))).toEqual([
    'NOTE state-stale collector:github since 1831Z',
  ]);
  expect(watch(stalled, beat(ago(31), false), beat(ago(1), false))).toEqual([
    'NOTE state-stale collector:github since 1829Z',
    'ACTION collector-failing collector:github failing 31',
  ]);
});

test('a first failure starts the count, and a collector never seen says nothing', () => {
  expect(watch(stalled, beat(ago(1), false))).toEqual([
    'NOTE state-stale collector:github since 1859Z',
  ]);
  expect(watch(stalled)).toEqual([
    'ACTION train-stalled train:q3054 pending 120',
  ]);
});

test('a live collect tick delays stale heartbeat alerts without hiding a failing collector', () => {
  const collectors = [
    'actions',
    'history',
    'deploys',
    'backlog',
    'local',
    'plan',
    'escapes',
  ];
  const state = stateOf(
    beat(ago(35), false),
    beat(ago(16), false),
    ...collectors.map((name) => beat(ago(11), true, name)),
  );
  const expected = [
    'NOTE state-stale collector:github since 1825Z',
    'ACTION collector-failing collector:github failing 35',
  ];
  const watch = (fresh: boolean) =>
    watchLines(state, NOW, new Set(), new Set(), false, null, () =>
      fresh ? 30 * 60_000 : undefined,
    );
  // Each stale heartbeat the live tick holds is a NOTE, so it keeps any send
  // mark of its alert (watch-notify.ts) and wakes nobody.
  expect(watch(true)).toEqual([
    expected[0],
    'NOTE collector-stale collector:github held 16',
    ...collectors.map(
      (name) => `NOTE collector-stale collector:${name} held 11`,
    ),
    expected[1],
  ]);
  expect(watch(false)).toEqual([
    expected[0],
    'ACTION collector-stale collector:github stale 16',
    ...collectors.map(
      (name) => `ACTION collector-stale collector:${name} stale 11`,
    ),
    expected[1],
  ]);
});

test('a young collect tick cannot hide a collector past its heartbeat ceiling', () => {
  const state = stateOf(
    beat(ago(11), true, 'history'),
    beat(ago(30), true, 'actions'),
    beat(ago(45), false, 'deploys'),
  );
  expect(
    watchLines(
      state,
      NOW,
      new Set(),
      new Set(),
      false,
      null,
      () => 30 * 60_000,
    ),
  ).toEqual([
    'NOTE collector-stale collector:history held 11',
    'ACTION collector-stale collector:actions stale 30',
    'ACTION collector-stale collector:deploys stale 45',
  ]);
});

test('a named installation watches the root collect label from a secondary project', () => {
  const home = testTempDir('watch-installation-');
  const root = join(home, 'installation');
  const child = join(root, 'projects/secondary');
  exampleProjectCheckout(join(root, 'product'));
  exampleProjectCheckout(join(child, 'product'), (settings) => {
    (settings.product as Record<string, unknown>).repo = 'acme/secondary';
    settings.factoryJobPrefix = 'com.example.secondary.factory.';
  });
  writeFileSync(
    join(root, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'shop', repo: 'acme/shop', home: '.', enabled: true },
        {
          id: 'secondary',
          repo: 'acme/secondary',
          home: 'projects/secondary',
          enabled: true,
        },
      ],
    }),
  );
  const ts =
    new Date(Date.now() - 11 * 60_000 - 1000).toISOString().slice(0, 19) + 'Z';
  writeFileSync(join(child, 'events.jsonl'), beat(ts, true, 'history') + '\n');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const calls = join(home, 'launchctl.calls');
  standIn(
    join(bin, 'launchctl'),
    `#!/bin/sh\necho "$*" >> '${calls}'\nexit 1\n`,
  );
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      resolve(import.meta.dirname, '../factory.ts'),
      'watch',
      '--only',
      'collector-stale',
    ],
    {
      encoding: 'utf8',
      cwd: join(child, 'product'),
      env: {
        ...process.env,
        HOME: home,
        PATH: `${bin}:${process.env.PATH}`,
        FACTORY_HOME: child,
        FACTORY_INSTALLATION_HOME: root,
        FACTORY_SCHEDULER: 'launchd',
        FACTORY_INSTALLATION: 'review-proof',
        FACTORY_PRODUCT_DIR: join(child, 'product'),
        FACTORY_PROJECT_ID: 'secondary',
      },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(
    'ACTION collector-stale collector:history stale 11',
  );
  expect(readFileSync(calls, 'utf8').trim()).toBe(
    `print gui/${process.getuid!()}/io.github.crewmill-review-proof.collect`,
  );
});

test('secondary project watch --all resolves the root installation watch job for collector:watch-job restart hold', () => {
  const home = testTempDir('watch-secondary-watch-job-');
  const root = join(home, 'root');
  const child = join(root, 'projects/secondary');
  mkdirSync(child, { recursive: true });
  exampleProjectCheckout(join(root, 'product'));
  exampleProjectCheckout(join(child, 'product'), (settings) => {
    (settings.product as Record<string, unknown>).repo = 'acme/secondary';
    settings.factoryJobPrefix = 'com.example.secondary.factory.';
  });
  writeFileSync(
    join(root, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'shop', repo: 'acme/shop', home: '.', enabled: true },
        {
          id: 'secondary',
          repo: 'acme/secondary',
          home: 'projects/secondary',
          enabled: true,
        },
      ],
    }),
  );
  const now = Date.now();
  const fresh = new Date(now - 60_000).toISOString().slice(0, 19) + 'Z';
  const stale = new Date(now - 35 * 60_000).toISOString().slice(0, 19) + 'Z';
  writeFileSync(
    join(child, 'events.jsonl'),
    [beat(fresh, true, 'github'), draft(3055, 'green', stale)].join('\n') +
      '\n',
  );
  writeFileSync(
    join(child, 'watch-job.json'),
    JSON.stringify({ at: stale, refused: [] }),
  );
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const calls = join(home, 'launchctl.calls');
  standIn(
    join(bin, 'launchctl'),
    `#!/bin/sh\necho "$*" >> '${calls}'\nprintf '\\tstate = not running\\n\\truns = 1\\n\\tlast exit code = 0\\n'\n`,
  );
  standIn(join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      resolve(import.meta.dirname, '../factory.ts'),
      'watch',
      '--all',
    ],
    {
      encoding: 'utf8',
      cwd: join(child, 'product'),
      env: {
        ...process.env,
        HOME: home,
        PATH: `${bin}:${process.env.PATH}`,
        FACTORY_HOME: child,
        FACTORY_INSTALLATION_HOME: root,
        FACTORY_SCHEDULER: 'launchd',
        FACTORY_INSTALLATION: 'review-proof',
        FACTORY_PRODUCT_DIR: join(child, 'product'),
        FACTORY_PROJECT_ID: 'secondary',
      },
    },
  );
  expect(result.stdout).toContain('ACTION train-green-unmerged train:q3055');
  expect(result.stdout).not.toContain('collector:watch-job');
  expect(readFileSync(calls, 'utf8')).toContain(
    `print gui/${process.getuid!()}/io.github.crewmill-review-proof.watch`,
  );
  expect(readFileSync(calls, 'utf8')).not.toContain(
    'com.example.secondary.factory.watch',
  );
});

test('the heartbeat bound also respects a fractional ceiling to the second', () => {
  const state = stateOf(
    beat(ago(30 + 29 / 60), true, 'history'),
    beat(ago(30.5), true, 'actions'),
  );
  expect(
    watchLines(
      state,
      NOW,
      new Set(),
      new Set(),
      false,
      null,
      () => 30.5 * 60_000,
    ),
  ).toEqual([
    'NOTE collector-stale collector:history held 30',
    'ACTION collector-stale collector:actions stale 30',
  ]);
});

test('a secondary project resolves the legacy installation root job prefix', () => {
  const home = testTempDir('watch-legacy-installation-');
  const root = join(home, '.local/share/old-factory');
  const child = join(root, 'projects/secondary');
  exampleProjectCheckout(join(root, 'product'));
  exampleProjectCheckout(join(child, 'product'), (settings) => {
    (settings.product as Record<string, unknown>).repo = 'acme/secondary';
    settings.factoryJobPrefix = 'com.example.secondary.factory.';
  });
  const project = pathToFileURL(
    resolve(import.meta.dirname, '../project.ts'),
  ).href;
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `import { FACTORY_JOB_PREFIX, installationJobPrefix } from ${JSON.stringify(project)}; console.log(FACTORY_JOB_PREFIX); console.log(installationJobPrefix(process.env.FACTORY_INSTALLATION_HOME));`,
    ],
    {
      encoding: 'utf8',
      cwd: join(child, 'product'),
      env: {
        ...process.env,
        HOME: home,
        FACTORY_HOME: child,
        FACTORY_INSTALLATION_HOME: root,
        FACTORY_SCHEDULER: 'launchd',
        FACTORY_INSTALLATION: '',
        FACTORY_PRODUCT_DIR: join(child, 'product'),
        FACTORY_PROJECT_ID: 'secondary',
      },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split('\n')).toEqual([
    'com.example.secondary.factory.',
    'com.acme.old-factory-',
  ]);
});

test('what state does not hold about trains and pull requests is not held back', () => {
  const smoke = JSON.stringify({
    v: 1,
    ts: ago(30),
    by: 'collector:actions',
    op: 'set',
    subject: 'smoke:production',
    state: 'failed',
    fields: {},
  });
  expect(watch(smoke, beat(ago(5), false))).toContain(
    'ACTION smoke-red smoke:production failed 30',
  );
});

test('a ready pull request waiting for a slot is held back too', () => {
  // States the scheduler sets, so state is built directly.
  const withPr = (
    state: string,
    fields: Record<string, unknown>,
    ok: boolean,
  ) => {
    const built = stateOf(beat(ago(1), ok));
    built.subjects['pr:2001'] = {
      kind: 'pr',
      state,
      since: ago(60),
      fields,
    } as never;
    built.subjects['slot:1'] = {
      kind: 'slot',
      state: 'free',
      since: ago(60),
      fields: {},
    } as never;
    return watchLines(built, NOW);
  };
  expect(withPr('ready', {}, true)).toEqual([
    'ACTION pr-waiting pr:2001 ready 60',
  ]);
  expect(withPr('blocked', { blockedBy: 'slots' }, true)).toEqual([
    'ACTION pr-blocked pr:2001 blocked 60',
  ]);
  for (const [state, fields] of [
    ['ready', {}],
    ['blocked', { blockedBy: 'slots' }],
  ] as const)
    expect(withPr(state, fields, false)).toEqual([
      'NOTE state-stale collector:github since 1859Z',
    ]);
});

test('a priority pull request waits at most 20 minutes for a slot (issue 505, item 8)', () => {
  const head = 'a'.repeat(40);
  const lines = (
    labels: string[],
    minutes: number,
    state: 'ready' | 'review',
  ) => {
    const built = stateOf(beat(ago(1), true));
    built.subjects['pr:2001'] = {
      kind: 'pr',
      state,
      sha: head,
      since: ago(minutes),
      fields:
        state === 'review'
          ? { draft: false, reviewReadyAt: ago(minutes), labels }
          : { labels },
    } as never;
    built.subjects['slot:1'] = {
      kind: 'slot',
      state: 'free',
      since: ago(60),
      fields: {},
    } as never;
    return watchLines(built, NOW);
  };
  for (const label of [
    PRODUCT.labels.trainPriority,
    PRODUCT.labels.queuePriority!,
    PRODUCT.labels.releaseCritical,
  ]) {
    expect(lines([label], 19, 'ready')).toEqual([]);
    expect(lines([label], 20, 'ready')).toEqual([
      'ACTION pr-waiting pr:2001 ready 20',
    ]);
    expect(lines([label], 20, 'review')).toEqual([
      `ACTION review-ready pr:2001 g5:${head} 20`,
    ]);
    // The review fallback itself stays at two hours: the review requester
    // asks a priority head's review-ready line once green past 20 minutes.
    expect(lines([label], 21, 'review')).toEqual([
      `ACTION review-ready pr:2001 g5:${head} 21`,
    ]);
  }
  // A plain one keeps its limits: 30 minutes for a slot, two hours for a review.
  expect(lines([], 29, 'ready')).toEqual([]);
  expect(lines([], 30, 'ready')).toEqual([
    'ACTION pr-waiting pr:2001 ready 30',
  ]);
  expect(lines([], 120, 'review')).toEqual([
    `ACTION review-ready pr:2001 g5:${head} 120`,
  ]);
});

test('the failing alarm begins at exactly 30 minutes', () => {
  const at = (minutes: number) =>
    watch(beat(ago(minutes), false), beat(ago(1), false));
  expect(at(29)).toEqual(['NOTE state-stale collector:github since 1831Z']);
  expect(at(30)).toContain(
    'ACTION collector-failing collector:github failing 30',
  );
});

// A state.json written before `since` existed folds from its snapshot with no
// `since` on the collector (G5 on factory#19): the watch must still run.
test('a snapshot from before `since` neither throws nor hides the incidents', () => {
  const smoke = JSON.stringify({
    v: 1,
    ts: ago(30),
    by: 'collector:actions',
    op: 'set',
    subject: 'smoke:production',
    state: 'failed',
    fields: {},
  });
  for (const since of [undefined, '', 'not a time']) {
    const old = stateOf(stalled, smoke, beat(ago(1), false));
    old.collectors.github = {
      ts: ago(1),
      ok: false,
      error: 'gh REST has 954 of 5000 left',
      since,
    } as never;
    expect(watchLines(old, NOW)).toEqual([
      'ACTION smoke-red smoke:production failed 30',
      'NOTE state-stale collector:github since 1859Z',
    ]);
  }
  // The next heartbeat of the same ok keeps the time it had, or starts from its own.
  const old = stateOf(beat(ago(40), false));
  delete old.collectors.github!.since;
  foldLines(old, [beat(ago(1), false)]);
  expect(old.collectors.github!.since).toBe(ago(40));
});

test('review waiting starts on the ready head, ends on a verdict and waits through stale collector data', () => {
  const head = 'a'.repeat(40);
  const oldHead = 'b'.repeat(40);
  const state = stateOf(beat(ago(1), true));
  const ready = (fields: Record<string, unknown>) => {
    state.subjects['pr:2001'] = {
      kind: 'pr',
      state: 'review',
      sha: head,
      since: ago(160),
      fields: { draft: false, reviewReadyAt: ago(121), ...fields },
    } as never;
    return watchLines(state, NOW);
  };
  // Within the ten-minute grace nothing; after it the factory asks the
  // review itself (review-ready), and past two hours whatever the Self-check
  // says (review-waiting).
  expect(ready({ reviewReadyAt: ago(10) })).toEqual([]);
  expect(ready({ reviewReadyAt: ago(120) })).toEqual([
    `ACTION review-ready pr:2001 g5:${head} 120`,
  ]);
  expect(ready({ draft: true })).toEqual([]);
  expect(ready({ g5Head: oldHead, g5Verdict: 'APPROVE' })).toEqual([
    `ACTION review-waiting pr:2001 g5:${head} 121`,
  ]);
  expect(ready({ g5Head: head, g5Verdict: 'CHANGES' })).toEqual([]);
  expect(
    ready({ g5Head: head, g5Verdict: 'APPROVE', labels: ['needs-g6'] }),
  ).toEqual([`ACTION review-waiting pr:2001 g6:${head} 121`]);
  expect(
    ready({
      g5Head: head,
      g5Verdict: 'APPROVE',
      labels: ['needs-g6', 'g6-approved'],
      g6Head: head,
    }),
  ).toEqual([]);
  expect(ready({ labels: ['hold'] })).toEqual([]);
  foldLines(state, [beat(ago(0), false)]);
  expect(ready({})).toEqual(['NOTE state-stale collector:github since 1900Z']);
  // A review-ready head waits for fresh data too: it may have moved since.
  expect(ready({ reviewReadyAt: ago(30) })).toEqual([
    'NOTE state-stale collector:github since 1900Z',
  ]);
});

test('G6 is requested as soon as G5 approves a head that needs it, by label or by path, queued or not (issue 4152)', () => {
  const head = 'a'.repeat(40);
  const state = stateOf(beat(ago(1), true));
  const pull = (
    status: string,
    fields: Record<string, unknown>,
    since = ago(10),
  ) => {
    state.subjects['pr:2002'] = {
      kind: 'pr',
      state: status,
      sha: head,
      since,
      fields: { draft: false, g5Head: head, g5Verdict: 'APPROVE', ...fields },
    } as never;
    return watchLines(state, NOW);
  };
  const g6 = `ACTION review-waiting pr:2002 g6:${head} 10`;
  // A path trigger alone, minutes after the approval: no two-hour wait.
  expect(
    pull('review', { reviewGuarded: true, reviewReadyAt: ago(10) }),
  ).toEqual([g6]);
  // The label alone does the same.
  expect(
    pull('review', { labels: ['needs-g6'], reviewReadyAt: ago(10) }),
  ).toEqual([g6]);
  // A queued pull request has no review timer, and was skipped before.
  expect(pull('queued', { reviewGuarded: true, labels: ['queued'] })).toEqual([
    g6,
  ]);
  // Paths unread, or read and clear: nothing to ask for.
  expect(pull('queued', { reviewGuarded: null })).toEqual([]);
  expect(pull('queued', { reviewGuarded: false })).toEqual([]);
  // G6 already approved this head, a hold and a landed state.
  expect(
    pull('queued', {
      reviewGuarded: true,
      g6Head: head,
      labels: ['g6-approved'],
    }),
  ).toEqual([]);
  // G6 already answered CHANGES on this head: the builder's turn, no new request.
  expect(
    pull('review', {
      reviewGuarded: true,
      headReviews: [
        { head, reviewer: 'G6', word: 'CHANGES', at: ago(5), id: 9 },
      ],
    }),
  ).toEqual([]);
  expect(pull('queued', { reviewGuarded: true, labels: ['hold'] })).toEqual([]);
  // A draft G5 approved waits for auto-queue, which needs the gate green:
  // G6 is asked for now too, or it deadlocks.
  expect(
    pull('draft', { reviewGuarded: true, draft: true, reviewReadyAt: null }),
  ).toEqual([g6]);
  expect(pull('landed', { reviewGuarded: true })).toEqual([]);
  // G5 has not approved this head yet: the G5 request comes first.
  expect(
    pull('review', {
      reviewGuarded: true,
      g5Head: 'b'.repeat(40),
      reviewReadyAt: ago(10),
    }),
  ).toEqual([]);
  // Once overdue, G5 and G6 are both asked for, as before.
  expect(
    pull('review', {
      reviewGuarded: true,
      g5Head: undefined,
      g5Verdict: undefined,
      reviewReadyAt: ago(121),
    }),
  ).toEqual([
    `ACTION review-waiting pr:2002 g5:${head} 121`,
    `ACTION review-waiting pr:2002 g6:${head} 121`,
  ]);
});

test('overdue watch and conflict alerts follow explicit review.policy and observed reviewGates', () => {
  const head = 'c'.repeat(40);
  const since = ago(10);
  const policyOf = (policy: ReviewPolicy) =>
    compiledReviewPolicy({
      g6Approval: G6_APPROVAL,
      roles: {
        g5: {
          label: 'reviewer',
          header: '### G5 review of #{number} at {head}',
        },
        g6: {
          label: 'security',
          header: 'g6-{verdict} {head}',
          verdicts: {
            APPROVE: 'approved',
            CHANGES: 'changes',
            WITHDRAWN: 'withdrawn',
          },
        },
      },
      exempt: [{ source: '^docs/', flags: '' }],
      scriptReadMarkdown: ['AGENTS.md', 'CLAUDE.md'],
      policy,
    } satisfies ProjectFile['review']);

  const freeze = policyOf({
    maxRounds: 2,
    default: ['g6'],
    classes: [
      {
        name: 'settings',
        paths: [{ source: '^\\.factory/[^/]+\\.ya?ml$', flags: '' }],
        gates: [],
      },
      {
        name: 'code',
        paths: [{ source: '^scripts/', flags: '' }],
        gates: ['g6'],
      },
    ],
  });
  const mixed = policyOf({
    maxRounds: 2,
    default: ['g5', 'g6'],
    classes: [
      { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
    ],
  });

  const runWatch = (
    policy: ReturnType<typeof compiledReviewPolicy>,
    fields: Record<string, unknown>,
  ) => {
    const state = stateOf(beat(ago(1), true));
    state.subjects['pr:2005'] = {
      kind: 'pr',
      state: 'review',
      sha: head,
      since,
      fields: { draft: false, reviewReadyAt: ago(125), ...fields },
    } as never;
    return watchLines(
      state,
      NOW,
      new Set(),
      new Set(),
      false,
      null,
      () => undefined,
      undefined,
      undefined,
      policy,
    );
  };

  // Settings/docs PR with empty observed reviewGates: no G5 or G6 overdue alert.
  expect(runWatch(freeze, { reviewGates: [], reviewGuarded: false })).toEqual(
    [],
  );
  // Code PR under G6-only policy: only G6 overdue alert, never G5.
  expect(
    runWatch(freeze, { reviewGates: ['g6'], reviewGuarded: true }),
  ).toEqual([`ACTION review-waiting pr:2005 g6:${head} 125`]);
  // G6-approved or empty-gate PR with a conflict emits pr-conflict even without G5.
  expect(
    runWatch(freeze, {
      reviewGates: [],
      reviewGuarded: false,
      queueBlockers: ['conflict'],
    }),
  ).toEqual([`ACTION pr-conflict pr:2005 ${head} 0`]);
  expect(
    runWatch(freeze, {
      reviewGates: ['g6'],
      reviewGuarded: true,
      g6Head: head,
      labels: [G6_APPROVAL],
      queueBlockers: ['conflict'],
    }),
  ).toEqual([`ACTION pr-conflict pr:2005 ${head} 0`]);
  // Two-gate policy with empty-gate class: docs PR emits no overdue review-waiting,
  // while default code PR emits both G5 and G6.
  expect(runWatch(mixed, { reviewGates: [], reviewGuarded: false })).toEqual(
    [],
  );
  expect(
    runWatch(mixed, { reviewGates: ['g5', 'g6'], reviewGuarded: true }),
  ).toEqual([
    `ACTION review-waiting pr:2005 g5:${head} 125`,
    `ACTION review-waiting pr:2005 g6:${head} 125`,
  ]);
});
