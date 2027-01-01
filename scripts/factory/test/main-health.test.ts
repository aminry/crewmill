import { signalWarnings } from '../main-health-state.ts';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { BUILDER_SEATS } from '../builders.ts';
import { issueFacts } from '../collectors/backlog.ts';
import {
  emptyState,
  foldLines,
  type FactoryState,
  type SubjectState,
} from '../fold.ts';
import {
  failedTests,
  healthGitHub,
  type HealthConfig,
  quarantineList,
  TESTS_MARKER,
} from '../main-health-github.ts';
import {
  engineOf,
  HEALTH_SUBJECT,
  issuesForCheck,
  issuesForTest,
  mainHealthAlerts,
  mainHealthDisabled,
  mainHealthLine,
  mainHealthTick,
  quarantineLines,
  readHealth,
  READS_PER_TICK,
  STANDING_MARKER,
  STANDING_TITLE,
  type FailedTest,
  type FullRun,
  type HealthGitHub,
  type OpenIssue,
  type Quarantined,
  type RunRecord,
  type SignalRecord,
  type SignalRun,
} from '../main-health.ts';
import { OPS_HOOKS, PRODUCT_CONFIG_COMMIT, PROJECT } from '../project.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';
import {
  areasForTestFile,
  isIgnoredChangedPath,
  parseTestAreas,
  pauseScope,
  scopeGap,
  readTestAreas,
} from '../main-health-areas.ts';
import {
  fullRunReader,
  READER_TICK_MS,
  READER_TIMEOUT_MS,
} from '../main-health-report.ts';
import { OpsHookRefusal, type runOpsHook } from '../ops-hook.ts';
import type { Runner, RunResult } from '../runner.ts';
import { stamp } from '../schema.ts';
import { current } from '../state.ts';
import { slotIssues, startsPaused, startsWhileRed } from '../task-runner.ts';
import { notifyRoutes } from '../watch-notify.ts';

const HOUR = 3_600_000;
const start = Date.parse('2026-12-16T00:00:00Z');
const iso = (at: number) => new Date(at).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, '0');
const labels = { mainRed: 'main-red', trainPriority: 'train-priority' };

const boards: FailedTest = {
  suite: 'e2e',
  file: 'apps/web/e2e/local/boards.spec.ts',
  project: 'local-webkit',
  title: 'boards › opens a board',
};
const share: FailedTest = {
  ...boards,
  file: 'apps/web/e2e/local/share.spec.ts',
  project: 'local-firefox',
  title: 'share › copies the link',
};
const budget = { job: 'checks-web', step: 'Check production bundle budgets' };
/** A failing test as the `MAIN_SAFETY_SPECS` line names it. */
const reportedOf = ({ title, ...spec }: FailedTest) => ({
  ...spec,
  test: title,
});
const six = Array.from({ length: 6 }, (_, i) => ({
  ...boards,
  title: `case ${i + 1}`,
}));

function harness() {
  const root = testTempDir('main-health-');
  const paths = {
    root,
    log: join(root, 'events.jsonl'),
    lock: join(root, 'events.lock'),
    state: join(root, 'state.json'),
  };
  let now = start;
  const runs = new Map<number, RunRecord>();
  const signals = new Map<number, SignalRecord>();
  const signalReads: number[] = [];
  let quarantine: Quarantined[] = [];
  const issues: OpenIssue[] = [];
  let standing: {
    number: number;
    open: boolean;
    body: string;
  } | null = null;
  const writes: string[] = [];
  const comments: string[] = [];
  let areas: ReturnType<typeof parseTestAreas> | undefined;
  const github: HealthGitHub = {
    runs: () =>
      [...runs.values()].map(
        ({ id, attempt, kind, sha, created, updated, conclusion }) => ({
          id,
          attempt,
          kind,
          sha,
          created,
          updated,
          conclusion,
        }),
      ),
    record: (run: FullRun) => runs.get(run.id)!,
    signals: () =>
      [...signals.values()].map(
        ({
          source,
          id,
          attempt,
          sha,
          created,
          updated,
          conclusion,
          draft,
        }) => ({
          source,
          id,
          attempt,
          sha,
          created,
          updated,
          conclusion,
          draft,
        }),
      ),
    signal: (run: SignalRun) => {
      signalReads.push(run.id);
      return signals.get(run.id)!;
    },
    quarantine: () => quarantine,
    openIssues: () => issues.map((issue) => ({ ...issue })),
    addLabels: (number, added) => {
      writes.push(`label #${number} +${added.join(',')}`);
      issues.find((issue) => issue.number === number)!.labels.push(...added);
      return true;
    },
    removeLabel: (number, label) => {
      writes.push(`label #${number} -${label}`);
      const issue = issues.find((one) => one.number === number)!;
      issue.labels = issue.labels.filter((one) => one !== label);
      return true;
    },
    findStanding: () => standing,
    createStanding: (body) => {
      writes.push('create standing');
      standing = { number: 900, open: true, body };
      return 900;
    },
    editStanding: (number, body, open) => {
      writes.push(`${open ? 'update' : 'close'} standing #${number}`);
      standing = { number, open, body };
      return true;
    },
    comment: (number, body) => {
      writes.push(`comment #${number}`);
      comments.push(body);
      return true;
    },
    runUrl: (id) => `https://github.com/o/r/actions/runs/${id}`,
  };
  /** A full run that finished `hours` after the start of the test's day. */
  const run = (id: number, hours: number, result: Partial<RunRecord> = {}) => {
    const created = start + hours * HOUR - 2 * HOUR;
    runs.set(id, {
      id,
      kind: 'safety net',
      sha: sha(id),
      created: iso(created),
      updated: iso(start + hours * HOUR),
      conclusion: result.verdict === 'red' ? 'failure' : 'success',
      verdict: 'green',
      tests: [],
      checks: [],
      ...result,
    });
  };
  const red = (
    id: number,
    hours: number,
    tests: FailedTest[] = [],
    more: Partial<RunRecord> = {},
  ) => run(id, hours, { verdict: 'red', tests, ...more });
  /** A main push run that started `hours` after the start of the day: red when it names tests. */
  const push = (
    id: number,
    hours: number,
    tests: FailedTest[] = [],
    more: Partial<SignalRecord> = {},
  ) =>
    signals.set(id, {
      source: 'push',
      id,
      attempt: 1,
      sha: sha(id),
      created: iso(start + hours * HOUR),
      updated: iso(start + hours * HOUR + HOUR / 2),
      conclusion: tests.length ? 'failure' : 'success',
      verdict: tests.length ? 'red' : 'green',
      tests,
      // The lane its tests ran in: failed when it names one, passed when green.
      ...(tests.length
        ? { failedJobs: ['Web tests'], passedJobs: ['Build'] }
        : { passedJobs: ['Build', 'Web tests'] }),
      ...more,
    });
  /** A failed queue draft of the pull requests `pulls`, changing `files`. */
  const draft = (
    id: number,
    hours: number,
    tests: FailedTest[],
    pulls: number[],
    files: string[] | null,
    more: Partial<SignalRecord> = {},
  ) =>
    signals.set(id, {
      source: 'queue',
      id,
      attempt: 1,
      sha: sha(id),
      created: iso(start + hours * HOUR),
      updated: iso(start + hours * HOUR + HOUR / 2),
      conclusion: 'failure',
      draft: id + 1000,
      verdict: 'red',
      tests,
      failedJobs: ['Web tests'],
      pulls: pulls.map((number) => ({ number })),
      files,
      ...more,
    });
  const tickWith = (hours: number, out: (line: string) => void) => {
    now = start + hours * HOUR;
    mainHealthTick({
      paths,
      now: new Date(now),
      github,
      labels,
      out,
      ...(areas === undefined ? {} : { readAreas: () => areas ?? null }),
    });
    return readHealth(root)!;
  };
  const tick = (hours: number) => tickWith(hours, () => {});
  const events = () =>
    existsSync(paths.log)
      ? readFileSync(paths.log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { fields: { paused: boolean } })
      : [];
  return {
    root,
    paths,
    runs,
    issues,
    writes,
    comments,
    github,
    run,
    red,
    push,
    draft,
    signals,
    signalReads,
    tick,
    tickWith,
    events,
    standing: () => standing,
    setQuarantine: (list: Quarantined[]) => (quarantine = list),
    setAreas: (map: ReturnType<typeof parseTestAreas>) => (areas = map),
  };
}

describe('what turns main health red', () => {
  test('the same test failing in full runs on two commits', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [boards]);
    expect(h.tick(4).status).toBe('green');

    h.red(3, 7, [boards, share]);
    const state = h.tick(8);
    expect(state.status).toBe('red');
    expect(state.reasons).toEqual([
      '1 test failed in full runs on 2 or more commits',
    ]);
    expect(state.failing.map((t) => [engineOf(t), t.title, t.runs])).toEqual([
      ['webkit', 'boards › opens a board', [2, 3]],
      ['firefox', 'share › copies the link', [3]],
    ]);
    expect(state.failing.map((t) => t.lastFailed)).toEqual([
      state.streak[1]!.created,
      state.streak[1]!.created,
    ]);
  });

  test('the same commit failing twice, or two different tests, is not red', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards], { sha: sha(2) });
    h.red(4, 9, [share]);
    expect(h.tick(10).status).toBe('green');
    expect(h.events().map((e) => e.fields.paused)).toEqual([false]);
  });

  test('one failed budget or coverage check', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [], { checks: [budget] });
    const state = h.tick(4);
    expect(state.status).toBe('red');
    expect(state.reasons).toEqual([
      'budget or coverage check failed: Check production bundle budgets',
    ]);
    expect(state.recorded).toBe(true);
    expect(state.pause?.scope).toBeNull();
  });

  test('five distinct non-quarantined tests can be contained, six pause starts without waiting for repetition', () => {
    const h = harness();
    h.run(1, 0);
    h.setQuarantine([{ file: share.file, expires: '2026-12-20' }]);
    h.red(2, 3, [...six.slice(0, 5), share]);
    h.red(3, 5, [...six.slice(0, 5), share]);
    expect(h.tick(6)).toMatchObject({ status: 'red', recorded: false });
    h.red(4, 7, six);
    const state = h.tick(8);
    expect(state.failing).toHaveLength(6);
    expect(state.recorded).toBe(true);
    expect(state.pause?.until).toBe(start + 10 * HOUR);
    const fresh = harness();
    fresh.run(1, 0);
    fresh.red(2, 3, six);
    expect(fresh.tick(4)).toMatchObject({ status: 'red', recorded: true });
  });

  test('four distinct active main-red quarantines plus two unquarantined failures pause only their mapped areas', () => {
    const h = harness();
    const map = readTestAreas(OPS_HOOKS.testAreas!, {
      product: PRODUCT_DIR,
      productCommit: PRODUCT_CONFIG_COMMIT,
    });
    h.setAreas(map);
    const quarantined = Array.from({ length: 4 }, (_, i) => ({
      ...share,
      title: `quarantined ${i}`,
    }));
    const active = quarantined.map(({ file, project, title }) => ({
      file,
      project,
      title,
      expires: '2026-12-20',
      reason: 'main-red',
    }));
    h.setQuarantine([
      ...active,
      { ...active[0]!, expires: '2026-12-21', issue: 99 }, // Same identity.
      { ...active[0]!, title: 'expired', expires: '2026-12-15' },
      { ...active[0]!, title: 'ordinary flake', reason: 'flaky' },
      { ...active[0]!, title: 'legacy', reason: undefined },
    ]);
    h.run(1, 0);
    h.red(2, 3, [boards, ...quarantined]);
    expect(h.tick(4).recorded).toBe(false);
    h.red(3, 5, [
      boards,
      { ...boards, title: 'second unquarantined failure' },
      ...quarantined,
    ]);
    const state = h.tick(6);
    expect(state).toMatchObject({
      status: 'red',
      recorded: true,
      pause: {
        count: 2,
        mainRedQuarantines: 4,
        scope: { affected: ['area:web', 'epic:sharing', 'epic:web'] },
      },
    });
    expect(state.failing).toHaveLength(2);
    expect(state.reasons).toContain(
      '6 distinct failures (2 unquarantined tests and 4 active main-red quarantines)',
    );
    expect(state.pause?.files).toEqual([boards.file, share.file].sort());
  });

  test('six active main-red quarantines cannot hide a broad breakage or renew its pause on green runs', () => {
    const h = harness();
    const active = six.map(({ file, project, title }) => ({
      file,
      project,
      title,
      expires: '2026-12-20',
      reason: 'main-red',
    }));
    h.run(1, 0);
    h.setQuarantine(active);
    h.red(2, 3, six, { whole: true, unreadJobs: [] });
    const state = h.tick(4);
    expect(state).toMatchObject({
      status: 'red',
      recorded: true,
      failing: [],
      pause: {
        count: 0,
        mainRedQuarantines: 6,
        until: start + 6 * HOUR,
        run: 2,
      },
    });
    h.run(3, 4.5);
    expect(h.tick(5)).toMatchObject({
      status: 'red',
      recorded: true,
      pause: { until: start + 6 * HOUR, run: 3 },
    });
    expect(h.tick(6)).toMatchObject({ status: 'red', recorded: false });
    expect(mainHealthAlerts(h.root, new Date(start + 6 * HOUR))[0]).toContain(
      '6 active main-red quarantines',
    );
    expect(h.tick(7).recorded).toBe(false);
    h.setQuarantine(active.slice(0, 5));
    h.run(4, 8);
    expect(h.tick(9)).toMatchObject({ status: 'green', recorded: false });
  });

  test('active main-red quarantines can pause before any full run is observed', () => {
    const h = harness();
    h.setQuarantine(
      six.map(({ file, project, title }) => ({
        file,
        project,
        title,
        expires: '2026-12-20',
        reason: 'main-red',
      })),
    );
    expect(h.tick(4)).toMatchObject({
      status: 'red',
      recorded: true,
      pause: { mainRedQuarantines: 6 },
    });
    expect(h.tick(6).recorded).toBe(false);
    expect(mainHealthAlerts(h.root, new Date(start + 6 * HOUR))[0]).toContain(
      'main-health-pause-lifted ref:main-health',
    );
    expect(mainHealthAlerts(h.root, new Date(start + 6 * HOUR))[0]).toContain(
      'no full run observed',
    );
  });

  test('a unit entry with and without the unit runner as its project counts once', () => {
    const h = harness();
    const unit = {
      file: 'apps/web/test/a.test.ts',
      title: 'a › adds',
      expires: '2026-12-20',
      reason: 'main-red',
    };
    h.setQuarantine([
      ...six.slice(0, 5).map(({ file, project, title }) => ({
        file,
        project,
        title,
        expires: '2026-12-20',
        reason: 'main-red',
      })),
      unit,
      { ...unit, project: 'vitest' },
      { ...unit, project: 'unit' },
    ]);
    expect(h.tick(4)).toMatchObject({
      status: 'red',
      pause: { mainRedQuarantines: 6 },
    });
  });

  test('24 hours without a green full run, with no new run at all', () => {
    const h = harness();
    h.run(1, 0);
    expect(h.tick(23).status).toBe('green');
    const state = h.tick(24.5);
    expect(state.status).toBe('red');
    expect(state.reasons).toEqual(['no green full run for 24 h or more']);
  });

  test('with no green run seen, the age of the oldest run counts', () => {
    const h = harness();
    h.red(1, 2, [boards]);
    expect(h.tick(3).status).toBe('unknown');
    expect(h.tick(25).status).toBe('red');
  });

  test('a skipped duplicate nightly is not a green run', () => {
    const h = harness();
    h.run(1, 0);
    h.run(2, 20, { kind: 'nightly', verdict: 'skip' });
    expect(h.tick(25).status).toBe('red');
  });
});

describe('main push runs and queue drafts name main-red tests (issue 19)', () => {
  const flake = (number: number, title: string): OpenIssue => ({
    number,
    title,
    body: '',
    labels: ['flaky'],
  });
  const exampleAreas = () =>
    readTestAreas(OPS_HOOKS.testAreas!, {
      product: PRODUCT_DIR,
      productCommit: PRODUCT_CONFIG_COMMIT,
    });

  test('a test that failed every try on a main push run is main red, named and routed, while no full run comes', () => {
    const h = harness();
    h.issues.push(flake(41, 'Flaky: boards.spec.ts opens a board'));
    // The last full run passed; the next one is held, so none is read.
    h.run(1, 0);
    h.push(10, 3, [boards]);
    const state = h.tick(4);
    expect(state.status).toBe('red');
    expect(state.reasons).toEqual([
      '1 test failed every try on a main push run',
    ]);
    expect(state.redSince).toBe(iso(start + 3 * HOUR));
    expect(state.failing).toEqual([
      {
        ...boards,
        runs: [10],
        lastFailed: iso(start + 3 * HOUR),
        issues: [41],
        evidence: [{ source: 'push', run: 10, attempt: 1, sha: sha(10) }],
      },
    ]);
    expect(h.writes).toEqual([
      'label #41 +main-red,train-priority',
      'create standing',
    ]);
    expect(h.standing()!.body).toContain(
      '| webkit | `apps/web/e2e/local/boards.spec.ts › boards › opens a board` | push [10](https://github.com/o/r/actions/runs/10) | #41 |',
    );
    // One test is within containment: starts go on.
    expect(state.recorded).toBe(false);
  });

  test('a later push run that passed the jobs it failed in clears it, and so does a later green full run', () => {
    const h = harness();
    h.issues.push(flake(41, 'Flaky: boards.spec.ts opens a board'));
    h.run(1, 0);
    h.push(10, 3, [boards]);
    expect(h.tick(4).status).toBe('red');
    // A green push run that skipped the job proves nothing: its tree was
    // tested before, or its change touched another lane.
    h.push(11, 5, [], { passedJobs: ['Build'] });
    expect(h.tick(6).status).toBe('red');
    h.push(12, 7);
    const state = h.tick(8);
    expect(state.status).toBe('green');
    expect(state.failing).toEqual([]);
    expect(state.lastClearingPush).toEqual({
      id: 12,
      sha: sha(12),
      at: iso(start + 7.5 * HOUR),
    });
    expect(h.writes.slice(2)).toEqual([
      'label #41 -main-red',
      'label #41 -train-priority',
      'close standing #900',
      'comment #900',
    ]);
    expect(h.comments).toEqual([
      'Cleared: main push run [12](https://github.com/o/r/actions/runs/12) passed the jobs the failing tests failed in, at 00000000.',
    ]);
    // A run whose tests failed in no job of their own is not cleared that way.
    const unknown = harness();
    unknown.run(1, 0);
    unknown.push(10, 3, [boards], { failedJobs: [] });
    unknown.push(11, 5);
    expect(unknown.tick(6).status).toBe('red');
    // A red push run that passed the job clears it too.
    const red = harness();
    red.run(1, 0);
    red.push(10, 3, [boards]);
    red.push(11, 5, [share], {
      failedJobs: ['Unit tests'],
      passedJobs: ['Web tests'],
    });
    expect(red.tick(6).failing.map(({ file }) => file)).toEqual([share.file]);

    const full = harness();
    full.run(1, 0);
    full.push(10, 3, [boards]);
    expect(full.tick(4).status).toBe('red');
    // A full run that started after the push run, and passed.
    full.run(2, 7);
    expect(full.tick(8).status).toBe('green');
    expect(full.comments).toEqual([
      'Cleared: full run [2](https://github.com/o/r/actions/runs/2) passed at 00000000.',
    ]);
    // A full run that started before it clears nothing.
    const early = harness();
    early.run(1, 0);
    early.push(10, 3, [boards]);
    early.run(2, 4);
    expect(early.tick(5).status).toBe('red');
  });

  test('a push run or draft counts for a day, and one before the newest green full run is not read', () => {
    const h = harness();
    h.run(1, 0);
    h.push(9, 1, [share]);
    h.run(2, 4);
    h.push(10, 3, [boards]);
    // Run 9 started before the green full run 2 did.
    expect(h.tick(5).failing.map(({ file }) => file)).toEqual([boards.file]);
    expect(h.signalReads).toEqual([10]);
    expect(h.tick(26).status).toBe('red');
    const later = h.tick(27.5);
    expect(later.status).toBe('green');
    expect(later.signals!.map(({ id }) => id)).toEqual([10]);
    expect(h.comments).toEqual([
      'Cleared: no run names an unquarantined failing test any more (a main push run or queue draft counts for 24 h).',
    ]);
    // A day later it is not kept either.
    expect(h.tick(29).signals).toEqual([]);
  });

  test('a full run held for a day with a push failure names the test', () => {
    const held = harness();
    held.run(1, 0);
    const before = held.tick(25);
    expect(before.reasons).toEqual(['no green full run for 24 h or more']);
    expect(before.failing).toEqual([]);
    expect(held.standing()!.body).toContain(
      'No failing test was read from these runs.',
    );

    const h = harness();
    h.run(1, 0);
    h.push(10, 20, [boards]);
    const state = h.tick(25);
    expect(state.reasons).toEqual([
      'no green full run for 24 h or more',
      '1 test failed every try on a main push run',
    ]);
    expect(state.failing.map(({ title }) => title)).toEqual([boards.title]);
    expect(h.standing()!.body).not.toContain('No failing test was read');
  });

  test('quarantine, an unread push run and the containment pause work as for full runs', () => {
    const h = harness();
    h.run(1, 0);
    h.setQuarantine([
      { file: boards.file, project: boards.project, expires: '2026-12-20' },
    ]);
    h.push(10, 3, [boards]);
    expect(h.tick(4).status).toBe('green');

    const unread = harness();
    unread.run(1, 0);
    unread.push(10, 3, [boards], { unread: true });
    expect(unread.tick(4).status).toBe('green');
    unread.signals.get(10)!.unread = false;
    expect(unread.tick(4.5).status).toBe('red');
    expect(unread.signalReads).toEqual([10, 10]);

    const severe = harness();
    severe.run(1, 0);
    severe.push(10, 3, six);
    const state = severe.tick(4);
    expect(state.recorded).toBe(true);
    expect(state.pause?.count).toBe(6);
  });

  test('runs that stay unread do not hold back a new one', () => {
    const h = harness();
    h.run(1, 0);
    for (let id = 10; id < 18; id++)
      h.push(id, id - 8, [boards], { unread: true });
    h.tick(10);
    expect(h.signalReads).toEqual([17, 16, 15, 14, 13, 12, 11, 10]);
    h.push(20, 1.5, [share]);
    const state = h.tick(10.5);
    expect(h.signalReads.slice(8)).toEqual([20, 17, 16, 15, 14, 13, 12, 11]);
    expect(state.failing.map(({ file }) => file)).toEqual([share.file]);
  });

  test('a red only the push runs named does not latch once they clear', () => {
    const h = harness();
    h.run(1, 0);
    h.push(10, 3, [boards]);
    expect(h.tick(4)).toMatchObject({ status: 'red', fullRed: false });
    h.push(11, 5);
    expect(h.tick(6).status).toBe('green');
    // More than five tests from push runs pause starts, and still do not latch.
    const six_ = harness();
    six_.run(1, 0);
    six_.push(10, 3, six);
    expect(six_.tick(4)).toMatchObject({
      status: 'red',
      fullRed: false,
      reasons: [
        '6 tests failed every try on a main push run',
        '6 distinct failures with those of main push runs and queue drafts (6 unquarantined tests)',
      ],
      recorded: true,
    });
    six_.push(11, 5);
    expect(six_.tick(6)).toMatchObject({
      status: 'green',
      failing: [],
      recorded: false,
    });
    // A full-run red still latches until a green full run.
    h.red(2, 8, [], { checks: [budget] });
    expect(h.tick(9)).toMatchObject({ status: 'red', fullRed: true });
    // A green push run does not clear what the full runs said.
    h.push(12, 10);
    expect(h.tick(11)).toMatchObject({
      status: 'red',
      reasons: [
        'budget or coverage check failed: Check production bundle budgets',
      ],
    });
  });

  test('one queue draft failure does not count; the drafts of two unrelated pull requests do', () => {
    const h = harness();
    h.setAreas(exampleAreas());
    h.run(1, 0);
    h.draft(20, 3, [boards], [101], ['services/api/a.ts']);
    expect(h.tick(4).status).toBe('green');
    h.draft(21, 4, [boards], [102, 103], ['src/sharing/b.ts', 'docs/notes.md']);
    const state = h.tick(5);
    expect(state.status).toBe('red');
    expect(state.reasons).toEqual([
      '1 test failed in the queue drafts of unrelated pull requests',
    ]);
    expect(state.failing).toEqual([
      expect.objectContaining({
        ...boards,
        runs: [20, 21],
        evidence: [
          { source: 'queue', run: 20, attempt: 1, draft: 1020, pulls: [101] },
          {
            source: 'queue',
            run: 21,
            attempt: 1,
            draft: 1021,
            pulls: [102, 103],
          },
        ],
      }),
    ]);
    expect(h.standing()!.body).toContain(
      'queue [20](https://github.com/o/r/actions/runs/20) draft #1020 of #101; [21](https://github.com/o/r/actions/runs/21) draft #1021 of #102, #103',
    );
  });

  test('two queue drafts that share a path, a pull request or the test area, or cannot be placed, do not count', () => {
    const second: [string, number[], string[] | null][] = [
      [
        'a shared changed path',
        [102],
        ['services/api/a.ts', 'src/sharing/b.ts'],
      ],
      ['the same pull request', [101], ['src/sharing/b.ts']],
      ["a path in the test's own area", [102], ['apps/web/src/board.ts']],
      ['the test file itself', [102], [boards.file]],
      ['a path no area maps', [102], ['tools/build.ts']],
      ['paths that could not be read whole', [102], null],
    ];
    for (const [why, pulls, files] of second) {
      const h = harness();
      h.setAreas(exampleAreas());
      h.run(1, 0);
      h.draft(20, 3, [boards], [101], ['services/api/a.ts']);
      h.draft(21, 4, [boards], pulls, files);
      expect({ why, status: h.tick(5).status }).toEqual({
        why,
        status: 'green',
      });
    }
    // Without an area map nothing proves the drafts unrelated to the test.
    const h = harness();
    h.run(1, 0);
    h.draft(20, 3, [boards], [101], ['services/api/a.ts']);
    h.draft(21, 4, [boards], [102], ['src/sharing/b.ts']);
    expect(h.tick(5).status).toBe('green');
    // A related pair counts once a third draft unrelated to them fails too.
    const three = harness();
    three.setAreas(exampleAreas());
    three.run(1, 0);
    three.draft(20, 3, [boards], [101], ['services/api/a.ts']);
    three.draft(21, 4, [boards], [102], ['services/api/a.ts']);
    three.draft(22, 5, [boards], [104], ['src/sharing/b.ts']);
    expect(three.tick(6).failing[0]!.runs).toEqual([20, 21, 22]);
  });
});

describe('a history longer than one tick reads', () => {
  test('is read to the last green run before anything is judged', () => {
    const h = harness();
    h.run(1, 100);
    for (let id = 2; id <= READS_PER_TICK + 5; id++)
      h.red(id, 100 + id / 100, [{ ...boards, title: `case ${id}` }]);
    const first = h.tick(101);
    expect([first.status, first.records.length]).toEqual([
      'unknown',
      READS_PER_TICK,
    ]);
    expect(h.writes).toEqual([]);
    expect(h.events()).toEqual([]);
    // The next watch tick goes on without waiting out the interval.
    const second = h.tick(101.01);
    expect(second.status).toBe('red');
    expect(second.recorded).toBe(true);
    expect(second.lastGreen?.id).toBe(1);
  });
});

describe('a run that cannot be read yet', () => {
  test('holds the judgement for two hours, then lets it go', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    h.run(4, 9);
    const read = h.github.record;
    h.github.record = (run) => (run.id === 4 ? null : read(run));
    // The newest green run is unreadable: the older reds must not latch.
    const held = h.tick(10);
    expect(held.status).toBe('unknown');
    expect(h.writes).toEqual([]);
    expect(h.events()).toEqual([]);
    // Readable again at the next poll: green at once, nothing was ever red.
    h.github.record = read;
    expect(h.tick(10.3).status).toBe('green');
    expect(h.writes).toEqual([]);

    // After two hours a run that stays unreadable no longer holds anything.
    const old = harness();
    old.run(1, 0);
    old.red(2, 3, [boards]);
    old.red(3, 9, [boards]);
    const readOld = old.github.record;
    old.github.record = (run) => (run.id === 3 ? null : readOld(run));
    expect(old.tick(10).status).toBe('unknown');
    expect(old.tick(11.5).status).toBe('green');
    old.red(4, 11.6, [boards]);
    expect(old.tick(12).status).toBe('red');
  });

  test('a run read without its log is judged on its jobs, then read again', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [], { checks: [budget], unread: true });
    let reads = 0;
    h.github.record = (run) => {
      reads++;
      const record = { ...h.runs.get(run.id)! };
      // The log is out on the first read of run 2 only; the run itself stays
      // as it is on GitHub, with the same `updated`.
      return run.id === 2 && reads > 2
        ? { ...record, tests: [boards], unread: undefined }
        : record;
    };
    // The budget step stands while the log is out: red at once.
    expect(h.tick(4).status).toBe('red');
    const first = reads;
    const state = h.tick(4.5);
    expect(reads).toBeGreaterThan(first);
    expect(state.streak[0]!.tests).toEqual([boards]);
    // Read in full, it is not read again.
    const done = reads;
    h.tick(5);
    expect(reads).toBe(done);
  });

  test('a run that is not marked unread is read once', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [boards]);
    let reads = 0;
    const read = h.github.record;
    h.github.record = (run) => (reads++, read(run));
    h.tick(4);
    const first = reads;
    h.tick(4.5);
    expect(reads).toBe(first);
  });

  test('names the unread jobs of an old partial record on the next tick', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [boards], { whole: false });
    h.tick(4);
    const stored = h.runs.get(2)!;
    h.runs.set(2, { ...stored, unreadJobs: ['shard 2'] });
    expect(h.tick(5).records.find(({ id }) => id === 2)?.unreadJobs).toEqual([
      'shard 2',
    ]);
  });

  test('a retrying run is read again and the final attempt replaces it', () => {
    const h = harness();
    h.run(1, 0);
    h.run(2, 3, {
      attempt: 1,
      verdict: 'skip',
      unread: true,
      infraJobs: ['shard 2'],
    });
    expect(h.tick(4).lastGreen?.id).toBe(1);
    h.run(2, 5, {
      attempt: 2,
      created: h.runs.get(2)!.created,
    });
    const state = h.tick(6);
    expect(state.lastGreen?.id).toBe(2);
    expect(state.records.find(({ id }) => id === 2)?.infraJobs).toBeUndefined();
  });

  test('a re-run whose jobs cannot be read holds the judgement', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 23, [], { checks: [budget] });
    expect(h.tick(23.5).status).toBe('red');
    // Run 2 is run again: its new attempt ended at 24.4 h and cannot be read.
    h.runs.get(2)!.updated = iso(start + 24.4 * HOUR);
    h.github.record = () => null;
    const held = h.tick(24.6);
    // Not judged on the record of the attempt before it.
    expect(held.reasons).not.toContain('no green full run for 24 h or more');
  });

  test('a known run that cannot be read again holds nothing', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 23, [], { checks: [budget], unread: true });
    expect(h.tick(23.5).reasons).toEqual([
      'budget or coverage check failed: Check production bundle budgets',
    ]);
    // Its re-read fails within the two hours: the earlier record stands, and
    // the judgement goes on, so the day without a green run is seen.
    h.github.record = () => null;
    expect(h.tick(24.5).reasons).toContain(
      'no green full run for 24 h or more',
    );
  });
});

describe('quarantined tests', () => {
  const entry = {
    file: boards.file,
    project: boards.project,
    title: 'opens a board',
    expires: '2026-12-20',
  };

  test('older unread nightlies cannot delay a green safety net when tracking streaks', () => {
    const h = harness();
    h.github.trackQuarantineStreaks = true;
    h.red(1, 1, [boards], { kind: 'nightly' });
    h.run(2, 2);
    const record = h.github.record;
    h.github.record = (run) => (run.id === 1 ? null : record(run));
    expect(h.tick(2.5).status).toBe('green');
  });

  test('reading older nightlies to the tick limit still judges the latest green run', () => {
    const h = harness();
    h.github.trackQuarantineStreaks = true;
    for (let id = 1; id <= READS_PER_TICK; id++)
      h.red(id, id / 100, [boards], { kind: 'nightly' });
    h.run(READS_PER_TICK + 1, 2);
    const state = h.tick(3);
    expect(state.records).toHaveLength(READS_PER_TICK);
    expect(state.status).toBe('green');
  });

  test('warns on occupied slots and consecutive failures of the same active nightly test', () => {
    const h = harness();
    h.github.trackQuarantineStreaks = true;
    h.github.quarantineBranch = 'ci/ledger';
    const options = {
      quarantineCap: 2,
      quarantineWarnAt: 1,
      quarantineFailureStreak: 2,
    };
    const now = new Date(start + 9 * HOUR);
    h.setQuarantine([entry, { ...entry, expires: '2026-12-15' }]);
    h.red(1, 1, [boards, boards], { kind: 'nightly' });
    h.run(2, 2);
    h.tick(3);
    expect(mainHealthAlerts(h.root, now, options)).toEqual([
      expect.stringContaining('quarantine-pressure ref:main-health high 1'),
    ]);
    h.red(3, 4, [boards], { kind: 'nightly' });
    expect(h.tick(5).quarantineBranch).toBe('ci/ledger');
    expect(mainHealthAlerts(h.root, now)).toEqual([]);
    expect(mainHealthAlerts(h.root, now, options)).toEqual([
      expect.stringContaining('1/2'),
      expect.stringMatching(
        /quarantine-streak test:[a-f0-9]+ failing 2 consecutive nightly failures for .*boards.spec.ts/,
      ),
    ]);
    expect(quarantineLines(h.root, now, options).join(' ')).toContain(
      '1/2 active on origin/ci/ledger',
    );
    expect(quarantineLines(h.root, now, options).join(' ')).toContain(
      'opens a board`: 2 consecutive nightly failures',
    );
    h.run(4, 6, { kind: 'nightly' });
    h.tick(7);
    expect(
      mainHealthAlerts(h.root, now, { quarantineFailureStreak: 2 }),
    ).toEqual([]);
    expect(
      mainHealthAlerts(h.root, new Date('2026-12-21'), options).join(' '),
    ).not.toContain('quarantine-pressure');
  });

  test('do not count towards red', () => {
    const h = harness();
    h.setQuarantine([entry]);
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    const state = h.tick(8);
    expect(state.status).toBe('green');
    expect(state.failing).toEqual([]);
  });

  test('stay quarantined while the list cannot be read', () => {
    const h = harness();
    h.setQuarantine([entry]);
    h.run(1, 0);
    h.tick(1);
    h.github.quarantine = () => null;
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    expect(h.tick(8).status).toBe('green');
  });

  test('are listed for the daily summary with their issue, owner and expiry (issue 4922)', () => {
    const h = harness();
    h.setQuarantine([
      { ...entry, issue: 4801, owner: 'frontend-a', expires: '2026-12-20' },
      {
        file: share.file,
        project: share.project,
        title: 'share › copies the link',
        issue: 4802,
        owner: 'frontend-b',
        expires: '2026-12-16',
      },
      { ...entry, title: 'opens a list', expires: '2026-12-15' },
    ]);
    h.run(1, 0);
    h.tick(8);
    expect(quarantineLines(h.root, new Date(start + 8 * HOUR))).toEqual([
      'Quarantine list: 3 tests, 2 expired or expiring within 24 h',
      '`local-webkit › apps/web/e2e/local/boards.spec.ts › opens a list`: no issue, owner none, expires 2026-12-15 EXPIRED: its failures count against main again',
      '`local-firefox › apps/web/e2e/local/share.spec.ts › share › copies the link`: issue #4802, owner frontend-b, expires 2026-12-16 EXPIRES WITHIN 24 H: land its fix or renew the entry',
      '`local-webkit › apps/web/e2e/local/boards.spec.ts › opens a board`: issue #4801, owner frontend-a, expires 2026-12-20',
    ]);
    // An entry that ends in more than 24 h is not flagged.
    expect(
      quarantineLines(h.root, new Date(start - HOUR)).find((line) =>
        line.includes('share.spec.ts'),
      ),
    ).toMatch(/expires 2026-12-16$/);
    h.setQuarantine([]);
    h.tick(9);
    expect(quarantineLines(h.root, new Date(start + 9 * HOUR))).toEqual([
      'Quarantine list: empty',
    ]);
  });

  test('count again after expiry, and on an engine that is not listed', () => {
    const h = harness();
    h.setQuarantine([{ ...entry, expires: '2026-12-15' }]);
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    expect(h.tick(8).status).toBe('red');

    const other = harness();
    other.setQuarantine([entry]);
    other.run(1, 0);
    const chromium = { ...boards, project: 'local-chromium' };
    other.red(2, 3, [chromium]);
    other.red(3, 7, [chromium]);
    expect(other.tick(8).status).toBe('red');
  });
});

describe('clearing', () => {
  function turnedRed() {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, six);
    h.red(3, 7, six);
    expect(h.tick(8).status).toBe('red');
    return h;
  }

  test('one green full run clears it', () => {
    const h = turnedRed();
    h.run(4, 12);
    const state = h.tick(13);
    expect(state.status).toBe('green');
    expect(state.reasons).toEqual([]);
    expect(state.redSince).toBeUndefined();
    expect(h.events().map((e) => e.fields.paused)).toEqual([true, false]);
  });

  test('a lost state file or removed settings do not leave starts paused', () => {
    const h = turnedRed();
    rmSync(join(h.root, 'main-health.json'));
    h.run(4, 12);
    h.tick(13);
    expect(h.events().map((e) => e.fields.paused)).toEqual([true, false]);

    const other = turnedRed();
    mainHealthDisabled(other.paths, new Date(start + 9 * HOUR));
    mainHealthDisabled(other.paths, new Date(start + 10 * HOUR));
    expect(other.events().map((e) => e.fields.paused)).toEqual([true, false]);
  });

  test('a green run that started before the red ones does not', () => {
    const h = turnedRed();
    // Dispatched at 0.5 h, finished at 9 h: main had not reached runs 2 and 3.
    h.run(4, 9, { created: iso(start + 0.5 * HOUR) });
    const state = h.tick(10);
    expect(state.status).toBe('red');
    expect(h.tick(11).status).toBe('red');
    // main has not been green since run 1: the age and the alert go on from it.
    expect(state.lastGreen?.id).toBe(1);
    expect(mainHealthLine(h.root, new Date(start + 11 * HOUR))).toContain(
      '11 h since the last green full run',
    );
  });

  test('a red run that failed only quarantined tests clears it', () => {
    const h = turnedRed();
    h.setQuarantine([
      { file: boards.file, project: boards.project, expires: '2026-12-20' },
    ]);
    h.red(4, 12, [boards], { whole: true });
    const state = h.tick(13);
    expect(state.status).toBe('green');
    expect(state.lastGreen?.id).toBe(4);
    expect(h.events().map((e) => e.fields.paused)).toEqual([true, false]);
  });

  test('a unit failure quarantined under the unit runner as its project explains its run', () => {
    // A unit failure from the marker line carries no project, while a list
    // may name the unit engine or its runner as the entry's project.
    const unit: FailedTest = {
      suite: 'web',
      file: 'apps/web/test/a.test.ts',
      title: 'a › adds',
    };
    for (const project of [undefined, 'vitest', 'unit']) {
      const h = turnedRed();
      h.setQuarantine([
        {
          file: unit.file,
          ...(project === undefined ? {} : { project }),
          title: unit.title,
          expires: '2026-12-20',
          reason: 'main-red',
        },
      ]);
      h.red(4, 12, [unit], { whole: true, unreadJobs: [] });
      const state = h.tick(13);
      expect([project, state.status, state.lastGreen?.id]).toEqual([
        project,
        'green',
        4,
      ]);
      expect(state.failing).toEqual([]);
    }
  });

  test('a unit-runner project matches only a test without a project', () => {
    // A browser test of the same file keeps its exact project.
    const browserCase: FailedTest = {
      ...boards,
      title: 'boards › opens a board',
    };
    for (const project of ['vitest', 'unit', 'local-firefox']) {
      const h = turnedRed();
      h.setQuarantine([
        { file: browserCase.file, project, expires: '2026-12-20' },
      ]);
      h.red(4, 12, [browserCase], { whole: true });
      expect([project, h.tick(13).status]).toEqual([project, 'red']);
    }
  });

  test('a run with an unquarantined test, a failed check, no name or an unread failure is not green', () => {
    for (const run of [
      { tests: [boards, share], whole: true },
      { tests: [boards], checks: [budget], whole: true },
      { tests: [], whole: true },
      // A failed job nobody listed: a build, a lint, a shard with no report.
      { tests: [boards], whole: false },
    ]) {
      const h = turnedRed();
      h.setQuarantine([
        { file: boards.file, project: boards.project, expires: '2026-12-20' },
      ]);
      h.red(4, 12, run.tests, { checks: run.checks ?? [], whole: run.whole });
      const state = h.tick(13);
      expect([run, state.status, state.lastGreen?.id]).toEqual([run, 'red', 1]);
    }
  });

  test('a re-run that turns the last red run green clears it', () => {
    const h = turnedRed();
    h.run(3, 9, { created: h.runs.get(3)!.created });
    expect(h.tick(10).status).toBe('green');
  });

  test('a re-run of an earlier red run leaves a later red in place', () => {
    const h = turnedRed();
    h.run(2, 9, { created: h.runs.get(2)!.created });
    expect(h.tick(10).status).toBe('red');
  });
});

describe('the standing issue and the red issues', () => {
  const flake = (number: number, title: string, body = ''): OpenIssue => ({
    number,
    title,
    body,
    labels: ['flaky'],
  });

  test('one issue records the streak, and each red issue is labelled', () => {
    const h = harness();
    h.issues.push(flake(41, 'Flaky: boards.spec.ts opens a board'));
    h.run(1, 0);
    h.red(2, 3, [boards, share]);
    h.red(3, 7, [boards]);
    h.tick(8);

    expect(h.writes).toEqual([
      'label #41 +main-red,train-priority',
      'create standing',
    ]);
    const body = h.standing()!.body;
    expect(body.startsWith(STANDING_MARKER)).toBe(true);
    expect(body).toContain(`- Red since: ${iso(start + HOUR)}`);
    expect(body).toContain(
      '- Last green full run: [1](https://github.com/o/r/actions/runs/1)',
    );
    expect(body).toContain('#41');
    expect(body).toContain('none yet: file a flaky or bug issue');
    expect(body).toContain('`apps/web/e2e/local/share.spec.ts › share');

    // Nothing new: no further writes, however long it stays red.
    h.tick(9);
    expect(h.writes).toHaveLength(2);

    h.red(4, 12, [boards]);
    h.tick(13);
    expect(h.writes.slice(2)).toEqual(['update standing #900']);
    expect(h.standing()!.body).toContain('actions/runs/4');
  });

  test('an issue filed during the streak is labelled within half an hour', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    h.tick(8);
    h.issues.push(flake(42, 'WebKit: boards move', 'See boards.spec.ts:12'));
    h.tick(8.75);
    expect(h.writes).toContain('label #42 +main-red,train-priority');
  });

  test('a clear closes it, comments and removes only the labels it added', () => {
    const h = harness();
    h.issues.push({
      ...flake(41, 'Flaky: boards.spec.ts'),
      labels: ['flaky', 'train-priority'],
    });
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    h.tick(8);
    h.writes.length = 0;

    h.run(4, 12);
    h.tick(13);
    expect(h.writes).toEqual([
      'label #41 -main-red',
      'close standing #900',
      'comment #900',
    ]);
    expect(h.issues[0]!.labels).toEqual(['flaky', 'train-priority']);

    // The next streak reopens the same issue.
    h.writes.length = 0;
    h.red(5, 15, [share]);
    h.red(6, 17, [share]);
    h.tick(18);
    expect(h.writes).toContain('update standing #900');
    expect(h.writes).not.toContain('create standing');
  });

  test('a failure older than two days of runs labels nothing', () => {
    const h = harness();
    h.issues.push(
      flake(41, 'Flaky: boards.spec.ts'),
      flake(43, 'Flaky: share.spec.ts'),
    );
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 60, [share]);
    h.tick(61);
    expect(h.writes).toEqual([
      'label #43 +main-red,train-priority',
      'create standing',
    ]);
    // The streak still records both, the latest failure first.
    expect(readHealth(h.root)!.failing.map(({ file }) => file)).toEqual([
      share.file,
      boards.file,
    ]);
  });

  test('a long streak keeps the body within what GitHub accepts', () => {
    const h = harness();
    h.run(1, 0);
    const tests = Array.from({ length: 40 }, (_, n) => ({
      ...boards,
      title: `case ${n} ${'long name '.repeat(30)}`,
    }));
    for (let id = 2; id < 40; id++) h.red(id, 1 + id / 10, tests);
    h.tick(6);
    const body = h.standing()!.body;
    expect(body.length).toBeLessThan(40_000);
    expect(body).toContain('and 35 earlier');
    expect(body).toContain('10 more are not shown.');
  });

  test('an unreadable lookup opens no second standing issue', () => {
    const h = harness();
    h.github.findStanding = () => undefined;
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    h.tick(8);
    expect(h.writes).toEqual([]);
  });

  test('a check name with brackets matches its own issue only', () => {
    const check = { job: 'Lighthouse (mobile', step: 'Budgets [all]' };
    expect(
      issuesForCheck(check, [
        flake(1, 'Budgets a is red'),
        flake(2, 'Budgets [all] is red'),
      ]),
    ).toEqual([2]);
  });

  test('a standing issue a person closed or deleted is opened or made again', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    h.tick(8);
    // Closed by a person while the body has not changed.
    const body = h.standing()!.body;
    h.github.editStanding(900, body, false);
    h.writes.length = 0;
    h.tick(9);
    expect(h.writes).toEqual(['update standing #900']);
    expect(h.standing()!.open).toBe(true);
    // Deleted: a new one is made, once.
    h.github.findStanding = () => null;
    h.writes.length = 0;
    h.tick(9.7);
    expect(h.writes).toEqual(['create standing']);
  });

  test('a lookup that fails says so and writes nothing', () => {
    const h = harness();
    const lines: string[] = [];
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    h.github.openIssues = () => null;
    h.tickWith(8, (line) => lines.push(line));
    expect(lines).toContain(
      'Main health could not read the issues; trying again later.',
    );
    expect(h.writes).toEqual([]);
  });

  test('a path in a trace or a link still names the file', () => {
    const contact = {
      suite: 'e2e',
      file: 'apps/web/e2e/local/contact.spec.ts',
      project: 'local-chromium',
      title: '',
    };
    const issues = [
      flake(
        1,
        'Fails at /workspace/runner/work/R/R/apps/web/e2e/local/contact.spec.ts:33:5',
      ),
      flake(
        2,
        'Flaky',
        'https://github.com/o/R/blob/main/apps/web/e2e/local/contact.spec.ts#L33',
      ),
      flake(
        3,
        'Flaky',
        'see /workspace/runner/work/R/R/apps/web/e2e/visual/contact.spec.ts:3',
      ),
    ];
    expect(issuesForTest(contact, [issues[0]!])).toEqual([1]);
    expect(issuesForTest(contact, [issues[1]!])).toEqual([2]);
    expect(issuesForTest(contact, [issues[2]!])).toEqual([]);
  });

  test('a path in an issue picks the file, the bare name every file', () => {
    const web = {
      suite: 'web',
      file: 'apps/web/src/editor/thumbnails.test.ts',
    };
    const worker = {
      suite: 'worker',
      file: 'apps/worker/test/thumbnails.test.ts',
    };
    const issues = [
      flake(1, 'Flaky: apps/worker/test/thumbnails.test.ts times out'),
      flake(2, 'Flaky: thumbnails.test.ts'),
      flake(3, 'Flaky', 'See src/editor/thumbnails.test.ts and a log'),
    ];
    expect(issuesForTest({ ...web, title: '' }, issues)).toEqual([2]);
    expect(issuesForTest({ ...worker, title: '' }, issues)).toEqual([1, 2]);
    expect(
      issuesForTest({ ...web, title: '' }, [issues[0]!, issues[2]!]),
    ).toEqual([3]);
    expect(
      issuesForTest({ ...worker, title: '' }, [issues[0]!, issues[2]!]),
    ).toEqual([1]);
  });

  describe('a write that fails is tried again', () => {
    function red(h: ReturnType<typeof harness>) {
      h.issues.push(flake(41, 'Flaky: boards.spec.ts'));
      h.run(1, 0);
      h.red(2, 3, [boards]);
      h.red(3, 7, [boards]);
    }

    test('a label that was not added is not recorded as added', () => {
      const h = harness();
      red(h);
      const added = h.github.addLabels;
      h.github.addLabels = () => false;
      const state = h.tick(8);
      expect(state.labelled).toEqual({});
      expect(state.synced).toBeUndefined();
      h.github.addLabels = added;
      const later = h.tick(8.5);
      expect(later.labelled).toEqual({ 41: ['main-red', 'train-priority'] });
      expect(later.synced).toBeDefined();
    });

    test('a label that stays on is taken off later, and a 404 is done', () => {
      const h = harness();
      red(h);
      h.tick(8);
      const removed = h.github.removeLabel;
      h.github.removeLabel = () => false;
      h.run(4, 12);
      const state = h.tick(13);
      expect(state.labelled[41]).toEqual(['main-red', 'train-priority']);
      // Not marked done for the clear: the old mark is for the red streak.
      expect(state.synced?.key.startsWith('["green"')).toBeFalsy();
      h.github.removeLabel = removed;
      expect(h.tick(13.5).labelled).toEqual({});
    });

    test('a standing issue that could not be made is made later, once', () => {
      const h = harness();
      red(h);
      const created = h.github.createStanding;
      h.github.createStanding = () => null;
      expect(h.tick(8).standing).toBeUndefined();
      h.github.createStanding = created;
      h.tick(8.5);
      h.tick(9);
      expect(h.writes.filter((w) => w === 'create standing')).toHaveLength(1);
    });

    test('a comment that fails leaves the issue closed and says nothing twice', () => {
      const h = harness();
      red(h);
      h.tick(8);
      h.run(4, 12);
      h.github.comment = () => false;
      h.tick(13);
      expect(h.standing()!.open).toBe(false);
      h.github.comment = (number) => {
        h.writes.push(`comment #${number}`);
        return true;
      };
      h.writes.length = 0;
      h.tick(14);
      expect(h.writes).toEqual([]);
      expect(h.standing()!.open).toBe(false);
    });
  });

  test('a row shows a few issues and counts the rest', () => {
    const h = harness();
    for (let n = 1; n <= 9; n++)
      h.issues.push(flake(n, 'Flaky: boards.spec.ts'));
    h.run(1, 0);
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    h.tick(8);
    expect(h.standing()!.body).toContain('#1, #2, #3, #4, #5 and 4 more');
  });

  test('a spec is matched by its whole file name, title first', () => {
    const issues = [
      flake(1, 'Flaky: team-boards.spec.ts'),
      flake(2, 'Flaky: something', 'in boards.spec.ts:4'),
    ];
    expect(issuesForTest(boards, issues)).toEqual([2]);
    expect(
      issuesForTest(boards, [...issues, flake(3, 'boards.spec.ts is red')]),
    ).toEqual([3]);
  });
});

describe('telling the lead and crewmill status', () => {
  test('an alert from 12 h without a green run, and the status line', () => {
    const h = harness();
    expect(mainHealthLine(h.root, new Date(start))).toBe(
      'Main health: unknown (not checked yet)',
    );
    h.run(1, 0);
    h.tick(1);
    expect(mainHealthAlerts(h.root, new Date(start + 11 * HOUR))).toEqual([]);
    expect(mainHealthAlerts(h.root, new Date(start + 12 * HOUR))).toEqual([
      'ACTION main-green-overdue workflow:ci stale 12 hours without a green full run on main',
    ]);
    expect(mainHealthLine(h.root, new Date(start + 12 * HOUR))).toBe(
      'Main health: green; 12 h since the last green full run; new product task starts are not paused',
    );

    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
    h.tick(30);
    expect(mainHealthAlerts(h.root, new Date(start + 30 * HOUR))).toEqual([
      'ACTION main-green-overdue workflow:ci stale 30 hours without a green full run on main; issue #900',
    ]);
    expect(mainHealthLine(h.root, new Date(start + 30 * HOUR))).toBe(
      'Main health: red; 30 h since the last green full run; new product task starts are not paused; issue #900',
    );
  });

  test('the lead hears it once, then every 24 h while it lasts', () => {
    const root = testTempDir('main-health-notify-');
    const lead = 'b7654321-b765-b765-b765-b76543217654';
    const sent: number[] = [];
    const at = (hours: number) =>
      notifyRoutes(
        [
          `ACTION main-green-overdue workflow:ci stale ${hours} hours without a green full run on main`,
        ],
        {
          run: (_command, args) => {
            if (args[0] === 'ls')
              return {
                code: 0,
                stdout: JSON.stringify([
                  {
                    id: lead,
                    status: 'idle',
                    labels: { team: PROJECT.team, role: 'lead' },
                  },
                ]),
                stderr: '',
              };
            sent.push(hours);
            return { code: 0, stdout: '', stderr: '' };
          },
          now: new Date(start + hours * HOUR),
          stateFile: join(root, 'notified.json'),
          jobFile: join(root, 'job.json'),
          roster: { lead } as never,
          out: () => {},
        },
      );
    for (const hours of [12, 13, 35, 36, 37, 60]) at(hours);
    expect(sent).toEqual([12, 36, 60]);
  });
});

describe('the kill switch', () => {
  test('main-health.off resumes starts and silences the alert', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 24, [], { checks: [budget] });
    h.tick(25);
    expect(current(h.paths).subjects[HEALTH_SUBJECT]?.fields.paused).toBe(true);
    writeFileSync(join(h.root, 'main-health.off'), '');
    h.tick(26);
    expect(current(h.paths).subjects[HEALTH_SUBJECT]?.fields.paused).toBe(
      false,
    );
    expect(mainHealthAlerts(h.root, new Date(start + 26 * HOUR))).toEqual([]);
    rmSync(join(h.root, 'main-health.off'));
    h.tick(26.5);
    expect(current(h.paths).subjects[HEALTH_SUBJECT]?.fields.paused).toBe(true);
  });
});

describe('the pause on new product tasks', () => {
  const seat = BUILDER_SEATS[0]!;
  function backlog(paused: boolean): FactoryState {
    const state = emptyState();
    const add = (number: number, names: string[]) => {
      const facts = issueFacts({
        number,
        title: `Task ${number}`,
        labels: [`role:${seat.label}`, ...names].map((name) => ({ name })),
      });
      state.subjects[facts.subject] = {
        kind: 'issue',
        id: String(number),
        title: facts.title,
        state: 'open',
        fields: facts.fields,
        links: [],
        since: iso(start),
        updated: iso(start),
        notes: 0,
        sha: null,
        role: null,
        eta: null,
        eta_by: null,
      } as SubjectState;
    };
    add(1, ['wave:alpha']);
    add(2, ['wave:alpha', 'bug']);
    add(3, ['wave:alpha', 'flaky']);
    add(4, ['wave:alpha', 'main-red']);
    add(5, ['wave:factory']);
    if (paused)
      state.subjects[HEALTH_SUBJECT] = {
        kind: 'ref',
        id: 'main-health',
        fields: { paused: true },
      } as unknown as SubjectState;
    return state;
  }
  const ids = (state: FactoryState) =>
    slotIssues(state, seat.role, new Date(start))
      .map(({ id }) => Number(id))
      .sort();

  test('the area map gives exact files precedence over patterns and refuses partial or invalid maps', () => {
    const map = readTestAreas(OPS_HOOKS.testAreas!, {
      product: PRODUCT_DIR,
      productCommit: PRODUCT_CONFIG_COMMIT,
    });
    expect(pauseScope(map, [share.file])?.affected).toEqual(['epic:sharing']);
    expect(pauseScope(map, [share.file, boards.file])?.affected).toEqual([
      'area:web',
      'epic:sharing',
      'epic:web',
    ]);
    expect(
      pauseScope(map, [boards.file, 'other/tests/unmapped.spec.ts']),
    ).toBeNull();
    expect(pauseScope(map, [], ['Service shard (2)'])?.affected).toEqual([
      'epic:service',
    ]);
    expect(
      pauseScope(map, [boards.file], ['Service shard (2)'])?.affected,
    ).toEqual(['area:web', 'epic:service', 'epic:web']);
    expect(pauseScope(map, [boards.file], ['Unmapped shard'])).toBeNull();
    // The log names what kept the pause whole.
    expect(scopeGap(map, [boards.file, 'other/tests/unmapped.spec.ts'])).toBe(
      'no area maps test file other/tests/unmapped.spec.ts',
    );
    expect(scopeGap(map, [boards.file], ['Unmapped shard'])).toBe(
      'no area maps unread job Unmapped shard',
    );
    expect(scopeGap(map, ['../bad.spec.ts'])).toBe(
      'a test file name is invalid',
    );
    expect(scopeGap(map, ['apps/ghp_' + 'a'.repeat(36) + '.spec.ts'])).toBe(
      'a test file name is invalid',
    );
    expect(scopeGap(map, [boards.file], ['bad\njob'])).toBe(
      'an unread job name is invalid',
    );
    expect(scopeGap(null, [boards.file])).toBe(
      'the test-areas hook output is unavailable or invalid',
    );
    const broad = parseTestAreas(
      JSON.stringify({
        version: 1,
        testFiles: {},
        areas: { all: { paths: ['**'], labels: ['epic:all'] } },
      }),
    );
    expect(pauseScope(broad, ['../bad.spec.ts'])).toBeNull();
    const legacy = parseTestAreas(
      JSON.stringify({
        version: 1,
        testFiles: map!.testFiles,
        areas: map!.areas,
      }),
    );
    expect(pauseScope(legacy, [boards.file])?.affected).toEqual([
      'area:web',
      'epic:web',
    ]);
    expect(pauseScope(legacy, [boards.file], ['Service shard (2)'])).toBeNull();
    for (const invalid of [
      { version: 2, testFiles: {}, areas: map?.areas },
      {
        version: 1,
        testFiles: { [boards.file]: ['missing'] },
        areas: map?.areas,
      },
      {
        version: 1,
        testFiles: {},
        areas: { bad: { paths: ['../**'], labels: ['epic:web'] } },
      },
      {
        version: 1,
        testFiles: {},
        areas: { bad: { paths: ['**'], labels: ['area:bad\nACTION'] } },
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        jobs: { 'Service shard (2)': ['missing'] },
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        jobs: { 'bad\nACTION': ['service'] },
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: null,
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: 'docs/**',
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['*'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['**'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['**/*'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['**/**'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['*/**'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['*/*'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['*.*'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['**/*.*'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['.*'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['?'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['../docs/**'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['/docs/**'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['docs//a.md'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: [''],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: ['docs/a\nACTION'],
      },
      {
        version: 1,
        testFiles: {},
        areas: map?.areas,
        ignorePaths: Array.from({ length: 101 }, (_, i) => `docs/file-${i}.md`),
      },
    ])
      expect(parseTestAreas(JSON.stringify(invalid))).toBeNull();

    expect(map?.ignorePaths).toEqual(['docs/**', '*.md']);
    expect(isIgnoredChangedPath(map!, 'docs/guide.md')).toBe(true);
    expect(isIgnoredChangedPath(map!, 'README.md')).toBe(true);
    expect(isIgnoredChangedPath(map!, 'package.json')).toBe(false);
    expect(isIgnoredChangedPath(map!, 'vite.config.ts')).toBe(false);
    expect(isIgnoredChangedPath(map!, '../docs/guide.md')).toBe(false);
    expect(isIgnoredChangedPath(map!, '/docs/guide.md')).toBe(false);
    expect(isIgnoredChangedPath(legacy!, 'docs/guide.md')).toBe(false);
    const emptyIgnore = parseTestAreas(
      JSON.stringify({
        version: 1,
        testFiles: map!.testFiles,
        ignorePaths: [],
        areas: map!.areas,
      }),
    );
    expect(emptyIgnore?.ignorePaths).toEqual([]);
    expect(isIgnoredChangedPath(emptyIgnore!, 'docs/guide.md')).toBe(false);
    // Defense in depth: catch-all patterns passed directly never match.
    expect(
      isIgnoredChangedPath(
        { ...map!, ignorePaths: ['*', '**', '**/*', '*.*'] },
        'package.json',
      ),
    ).toBe(false);
    // Failing test files and main-health pause scopes never consult ignorePaths.
    expect(areasForTestFile(map!, 'docs/check.spec.ts')).toBeNull();
    expect(pauseScope(map, ['docs/check.spec.ts'])).toBeNull();

    // Optional pauseOnly boolean on areas: main health reads it, while
    // includePauseOnly: false ignores pauseOnly areas and fails closed on
    // explicit testFiles entries naming a pauseOnly area.
    const withPauseOnly = parseTestAreas(
      JSON.stringify({
        version: 1,
        testFiles: {
          'tests/core.spec.ts': ['core'],
          'tests/smoke.spec.ts': ['billing', 'fallback'],
        },
        areas: {
          billing: { paths: ['src/billing/**'], labels: ['epic:billing'] },
          core: {
            paths: ['tests/core.spec.ts'],
            labels: ['epic:billing', 'epic:search'],
            pauseOnly: true,
          },
          fallback: {
            paths: ['src/**/*.test.ts'],
            labels: ['epic:web'],
            pauseOnly: true,
          },
          search: {
            paths: ['src/search/**'],
            labels: ['epic:search'],
            pauseOnly: false,
          },
        },
      }),
    );
    expect(withPauseOnly).not.toBeNull();
    expect(withPauseOnly?.areas.core?.pauseOnly).toBe(true);
    expect(withPauseOnly?.areas.search?.pauseOnly).toBe(false);
    expect(pauseScope(withPauseOnly, ['tests/core.spec.ts'])?.affected).toEqual(
      ['epic:billing', 'epic:search'],
    );
    expect(
      pauseScope(withPauseOnly, ['src/shell/nav.test.ts'])?.affected,
    ).toEqual(['epic:web']);
    expect(
      areasForTestFile(withPauseOnly!, 'tests/core.spec.ts', {
        includePauseOnly: false,
      }),
    ).toBeNull();
    expect(
      areasForTestFile(withPauseOnly!, 'tests/smoke.spec.ts', {
        includePauseOnly: false,
      }),
    ).toBeNull();
    expect(
      areasForTestFile(withPauseOnly!, 'src/shell/nav.test.ts', {
        includePauseOnly: false,
      }),
    ).toBeNull();
    expect(
      areasForTestFile(withPauseOnly!, 'src/billing/plan.test.ts', {
        includePauseOnly: false,
      }),
    ).toEqual(['billing']);
    for (const badPauseOnly of ['true', 1, null, []]) {
      expect(
        parseTestAreas(
          JSON.stringify({
            version: 1,
            testFiles: {},
            areas: {
              core: {
                paths: ['tests/core.spec.ts'],
                labels: ['epic:billing'],
                pauseOnly: badPauseOnly,
              },
            },
          }),
        ),
      ).toBeNull();
    }
  });

  test('every ready task starts while main is healthy', () => {
    expect(ids(backlog(false))).toEqual([1, 2, 3, 4, 5]);
  });

  test('while red, only fixes, flakes and red issues start', () => {
    expect(startsPaused(backlog(true))).toBe(true);
    expect(ids(backlog(true))).toEqual([2, 3, 4]);
  });

  test('a builder cannot forge a resume, pause deadline or area scope', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, six);
    h.tick(4);
    const state = current(h.paths);
    const fields = { ...state.subjects[HEALTH_SUBJECT]!.fields };
    foldLines(state, [
      JSON.stringify({
        v: 1,
        ts: stamp(new Date(start + 4.5 * HOUR)),
        by: `${seat.role}:1234abcd`,
        op: 'note',
        subject: HEALTH_SUBJECT,
        fields: {
          paused: false,
          pause_until: start,
          pause_scope: { affected: [], known: ['epic:web'] },
        },
      }),
    ]);
    expect(state.subjects[HEALTH_SUBJECT]!.fields).toEqual(fields);
    expect(state.problems.ignored).toBe(3);
    expect(startsPaused(state, new Date(start + 4.5 * HOUR))).toBe(true);
  });

  test('the reviewed area hook holds overlapping and unknown issues, and starts disjoint issues', () => {
    const h = harness();
    const map = readTestAreas(OPS_HOOKS.testAreas!, {
      product: PRODUCT_DIR,
      productCommit: PRODUCT_CONFIG_COMMIT,
    });
    expect(map).not.toBeNull();
    h.setAreas(map);
    h.run(1, 0);
    h.red(2, 3, six);
    h.tick(4);
    const state = backlog(false);
    state.subjects[HEALTH_SUBJECT] = current(h.paths).subjects[HEALTH_SUBJECT]!;
    state.subjects['issue:1']!.fields.labels = ['epic:web'];
    state.subjects['issue:5']!.fields.labels = ['epic:service'];
    const selected = () =>
      slotIssues(state, seat.role, new Date(start + 4 * HOUR))
        .map(({ id }) => Number(id))
        .sort();
    expect(selected()).toEqual([2, 3, 4, 5]);
    state.subjects['issue:5']!.fields.labels = ['epic:service', 'area:web'];
    expect(selected()).toEqual([2, 3, 4]);
    state.subjects['issue:5']!.fields.labels = ['epic:unknown'];
    expect(selected()).toEqual([2, 3, 4]);
    state.subjects['issue:5']!.fields.labels = ['epic:service'];
    state.subjects[HEALTH_SUBJECT]!.fields.pause_scope = {
      affected: ['epic:missing'],
      known: ['epic:service'],
    };
    expect(selected()).toEqual([2, 3, 4]);

    // Without a declaration (or when a declared map cannot be read), a
    // severe failure has no proven disjoint areas.
    const whole = harness();
    whole.run(1, 0);
    whole.red(2, 3, six);
    whole.tick(4);
    state.subjects[HEALTH_SUBJECT] = current(whole.paths).subjects[
      HEALTH_SUBJECT
    ]!;
    state.subjects['issue:5']!.fields.labels = ['epic:service'];
    expect(selected()).toEqual([2, 3, 4]);
    whole.setAreas(null);
    whole.tick(4.5);
    expect(readHealth(whole.root)?.pause?.scope).toBeNull();
  });

  test('an unread job is an area-scoped coverage gap even with all named tests quarantined', () => {
    const h = harness();
    const map = readTestAreas(OPS_HOOKS.testAreas!, {
      product: PRODUCT_DIR,
      productCommit: PRODUCT_CONFIG_COMMIT,
    });
    h.setAreas(map);
    h.run(1, 0);
    h.setQuarantine([{ file: boards.file, expires: '2026-12-20' }]);
    h.red(2, 3, [boards], { whole: false, unreadJobs: ['Service shard (2)'] });
    const health = h.tick(4);
    expect(health).toMatchObject({
      status: 'red',
      recorded: true,
      failing: [],
      checks: [],
      reasons: ['coverage gap: 1 unread job'],
    });
    expect(health.pause?.scope?.affected).toEqual(['epic:service']);
    expect(h.standing()?.body).toContain('`Service shard (2)`');
    const state = backlog(false);
    state.subjects[HEALTH_SUBJECT] = current(h.paths).subjects[HEALTH_SUBJECT]!;
    state.subjects['issue:1']!.fields.labels = ['epic:service'];
    state.subjects['issue:5']!.fields.labels = ['epic:web'];
    expect(
      slotIssues(state, seat.role, new Date(start + 4 * HOUR))
        .map(({ id }) => Number(id))
        .sort(),
    ).toEqual([2, 3, 4, 5]);

    // A second, unmapped gap expands the existing pause without renewing it.
    h.red(3, 4.5, [], { whole: false, unreadJobs: ['Unknown shard'] });
    expect(h.tick(5).pause).toMatchObject({
      scope: null,
      until: start + 6 * HOUR,
    });
    expect(h.tick(6).recorded).toBe(false);
    const alert = mainHealthAlerts(h.root, new Date(start + 6 * HOUR));
    expect(alert[0]).toContain('2 unread jobs');
    expect(alert[0]).not.toContain('Unknown shard');
  });

  test('a legacy partial run without its job list is an unmapped coverage gap', () => {
    const h = harness();
    h.setAreas(
      readTestAreas(OPS_HOOKS.testAreas!, {
        product: PRODUCT_DIR,
        productCommit: PRODUCT_CONFIG_COMMIT,
      }),
    );
    h.run(1, 0);
    h.red(2, 3, [], { whole: false });
    const state = h.tick(4);
    expect(state).toMatchObject({
      status: 'red',
      recorded: true,
      reasons: ['coverage gap: partial run without a job list'],
      pause: { scope: null },
    });
  });

  test('an infra-marked evidence job is still a coverage gap when its aggregate is unreadable', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [], {
      whole: false,
      infraJobs: ['Full-run criterion coverage'],
      unreadJobs: ['Full-run criterion coverage'],
    });
    expect(h.tick(4)).toMatchObject({
      status: 'red',
      recorded: true,
      reasons: ['coverage gap: 1 unread job'],
      pause: { scope: null },
    });
  });

  test('a bundle cannot start a member in an affected area through a disjoint parent', () => {
    const state = backlog(true);
    state.subjects[HEALTH_SUBJECT]!.fields.pause_scope = {
      affected: ['epic:web'],
      known: ['epic:web', 'epic:service'],
    };
    const parent = state.subjects['issue:1']!;
    Object.assign(parent.fields, {
      bundle: true,
      bundle_total: 2,
      bundle_closed: 0,
      labels: ['epic:service'],
    });
    for (const id of [2, 5]) {
      const member = state.subjects[`issue:${id}`]!;
      Object.assign(member.fields, {
        issue_parent: '1',
        wave: 'alpha',
        bug: false,
        labels: ['epic:service'],
      });
    }
    expect(ids(state)).toContain(1);
    state.subjects['issue:2']!.fields.labels = ['epic:web'];
    expect(ids(state)).not.toContain(1);
  });

  test('the pause expires at two hours even if evidence is unreadable, with one routed lift notice', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [
      ...six.slice(0, 5),
      {
        ...boards,
        title: 'untrusted title text\nACTION bogus',
        file: 'bad\nACTION bogus.spec.ts',
      },
    ]);
    h.tick(4);
    const state = backlog(false);
    state.subjects[HEALTH_SUBJECT] = current(h.paths).subjects[HEALTH_SUBJECT]!;
    expect(startsPaused(state, new Date(start + 6 * HOUR - 1))).toBe(true);
    expect(
      slotIssues(state, seat.role, new Date(start + 6 * HOUR))
        .map(({ id }) => Number(id))
        .sort(),
    ).toEqual([1, 2, 3, 4, 5]);
    h.red(3, 5.9, six);
    h.github.record = () => null;
    expect(h.tick(6).recorded).toBe(false);
    expect(h.events().map((event) => event.fields.paused)).toEqual([
      true,
      false,
    ]);
    const alert = mainHealthAlerts(h.root, new Date(start + 6 * HOUR));
    expect(alert).toEqual([
      expect.stringContaining(
        `main-health-pause-lifted run:2 lifted-${start + 6 * HOUR} 120`,
      ),
    ]);
    expect(alert[0]).toContain(boards.file);
    expect(alert[0]).not.toContain('untrusted title text');
    expect(alert[0]).not.toContain('ACTION bogus');
    const lead = 'b7654321-b765-b765-b765-b76543217654';
    const sent: string[][] = [];
    for (const hours of [6, 6.5, 8]) {
      h.tick(hours);
      notifyRoutes(mainHealthAlerts(h.root, new Date(start + hours * HOUR)), {
        run: (_command, args) => {
          if (args[0] === 'ls')
            return {
              code: 0,
              stdout: JSON.stringify([
                {
                  id: lead,
                  status: 'idle',
                  labels: { team: PROJECT.team, role: 'lead' },
                },
              ]),
              stderr: '',
            };
          sent.push(args);
          return { code: 0, stdout: '', stderr: '' };
        },
        now: new Date(start + hours * HOUR),
        stateFile: join(h.root, 'notified.json'),
        jobFile: join(h.root, 'job.json'),
        roster: { lead } as never,
        out: () => {},
      });
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]?.join(' ')).toContain(boards.file);
    expect(h.events().map((event) => event.fields.paused)).toEqual([
      true,
      false,
    ]);
  });

  describe('an open pull request no session owns', () => {
    function withPull(fields: Record<string, unknown>, issue = 1) {
      const state = backlog(true);
      state.subjects['pr:90'] = {
        kind: 'pr',
        id: '90',
        title: 'Work under way',
        state: 'draft',
        fields: {
          branch: `${seat.role}/issue-${issue}-work`,
          fixedIssues: [issue],
          ...fields,
        },
        links: [],
        since: iso(start),
        updated: iso(start),
        notes: 0,
        sha: null,
        role: null,
        eta: null,
        eta_by: null,
      } as SubjectState;
      return state;
    }

    test('lets its issue start while main is red', () => {
      expect(ids(withPull({}))).toEqual([1, 2, 3, 4]);
      expect(ids(backlog(true))).toEqual([2, 3, 4]);
      // It names another issue: this one stays paused.
      expect(ids(withPull({}, 3))).toEqual([2, 3, 4]);
    });

    test('is not one a fork, an owner, a hold or a non-builder branch makes', () => {
      for (const fields of [
        { foreign_head: true },
        { owner: 'a1b2c3d4' },
        { labels: ['hold'] },
        { branch: 'lead/issue-1-work' },
      ])
        expect([fields, ids(withPull(fields))]).toEqual([fields, [2, 3, 4]]);
    });
  });

  test("the project's test and CI waves are exempt", () => {
    const state = backlog(true);
    const task = state.subjects['issue:5']!;
    expect(startsWhileRed(state, task, ['factory'])).toBe(true);
    expect(startsWhileRed(state, task, [])).toBe(false);
    expect(startsWhileRed(state, state.subjects['issue:1']!, ['factory'])).toBe(
      false,
    );
  });
});

describe('GitHub evidence', () => {
  const project = {
    repo: 'o/r',
    base: 'main',
    workflow: 'ci.yml',
    checkout: '/nowhere',
    flakyLabels: ['flaky'],
    bugLabel: 'bug',
    mainRedLabel: 'main-red',
    standingLabels: ['role:lead'],
  };
  const config = {
    evidenceJob: 'Full-run criterion coverage',
    checkSteps: ['Check production bundle budgets'],
    testSteps: ['Run Web tests', 'Run local stack browser tests'],
    quarantineFile: '.factory/quarantine.json',
  };
  const ok = (stdout: unknown): RunResult => ({
    code: 0,
    stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
    stderr: '',
  });
  const full: FullRun = {
    id: 7,
    kind: 'release',
    sha: sha(7),
    created: iso(start),
    updated: iso(start + HOUR),
    conclusion: 'failure',
  };
  const reported = ({ title, ...spec }: FailedTest) => ({
    ...spec,
    test: title,
  });
  const log = [
    '2026-12-16T01:00:00.0000000Z ##[group]Run node',
    `2026-12-16T01:00:01.0000000Z ${TESTS_MARKER} ${JSON.stringify([reported(boards), { ...boards, file: '../../etc/passwd' }])}`,
  ].join('\n');

  function github(
    answers: (args: string[]) => RunResult | undefined,
    calls: string[][] = [],
  ) {
    const run: Runner = (command, args) => {
      calls.push([command, ...args]);
      return answers(args) ?? { code: 1, stdout: '', stderr: 'unexpected' };
    };
    return healthGitHub(run, project, config, new Date(start + 2 * HOUR));
  }

  const jobs = (list: object[]) => ok({ jobs: list, total_count: list.length });

  test('reads safety nets, nightlies and releases that finished', () => {
    const item = (id: number, event: string, display_title: string) => ({
      id,
      event,
      display_title,
      path: '.github/workflows/ci.yml',
      head_branch: 'main',
      head_sha: sha(id),
      status: 'completed',
      conclusion: 'success',
      created_at: iso(start),
      updated_at: iso(start),
    });
    const source = github((args) => {
      if (args[1]!.includes('event=schedule'))
        return ok({
          workflow_runs: [item(4, 'schedule', 'Nightly full CI')],
        });
      if (args[1]!.includes('event=workflow_dispatch'))
        return ok({
          workflow_runs: [
            item(1, 'workflow_dispatch', 'Main CI safety net'),
            item(2, 'workflow_dispatch', 'Full CI'),
            item(3, 'workflow_dispatch', 'Lean CI'),
            item(7, 'workflow_dispatch', 'Main red check'),
            {
              ...item(5, 'workflow_dispatch', 'Full CI'),
              conclusion: 'cancelled',
            },
            {
              ...item(6, 'workflow_dispatch', 'Full CI'),
              status: 'in_progress',
              conclusion: null,
            },
          ],
        });
    });
    expect(source.runs()!.map(({ id, kind }) => [id, kind])).toEqual([
      [1, 'safety net'],
      [2, 'release'],
      [4, 'nightly'],
    ]);
  });

  describe('a green release Full CI on a release branch or tag (process review 2026-12-22 pm, recommendation 3)', () => {
    const run = (
      id: number,
      head_branch: string,
      fields: Record<string, unknown> = {},
    ) => ({
      id,
      event: 'workflow_dispatch',
      display_title: 'Full CI',
      path: '.github/workflows/ci.yml',
      head_branch,
      head_sha: sha(id),
      status: 'completed',
      conclusion: 'success',
      created_at: iso(start),
      updated_at: iso(start),
      ...fields,
    });
    const lanes = ['checks', 'checks-real-stack (1)', 'checks-real-stack (2)'];
    const jobList = (names: string[], skipped: string[] = []) =>
      ok({
        total_count: names.length + skipped.length,
        jobs: [
          ...names.map((name) => ({ name, conclusion: 'success' })),
          ...skipped.map((name) => ({ name, conclusion: 'skipped' })),
        ],
      });
    /**
     * Main's safety net 1 on commit `net`, the release refs' runs, main's
     * first-parent history (ids, newest first) and each run's jobs.
     */
    const listed = (
      releases: object[] | null,
      history: number[],
      options: {
        net?: number;
        netConclusion?: string;
        jobs?: Record<number, RunResult>;
        /** More runs on main: [id, commit, conclusion]. */
        more?: [number, number, string][];
        calls?: string[][];
      } = {},
    ) =>
      github((args) => {
        if (args.includes('rev-list'))
          return ok(history.map((id) => sha(id)).join('\n') + '\n');
        const jobsOf = /actions\/runs\/(\d+)\/jobs/u.exec(args[1] ?? '');
        if (jobsOf) return options.jobs?.[Number(jobsOf[1])] ?? jobList(lanes);
        if (args[1]!.includes('event=schedule'))
          return ok({ workflow_runs: [] });
        if (args[1]!.includes('branch=main'))
          return ok({
            workflow_runs: [
              {
                ...run(1, 'main', {
                  display_title: 'Main CI safety net',
                  conclusion: options.netConclusion ?? 'success',
                }),
                head_sha: sha(options.net ?? 1),
              },
              ...(options.more ?? []).map(([id, commit, conclusion]) => ({
                ...run(id, 'main', {
                  display_title: 'Main CI safety net',
                  conclusion,
                }),
                head_sha: sha(commit),
              })),
            ],
          });
        if (args[1]!.includes('event=workflow_dispatch'))
          return releases === null
            ? { code: 1, stdout: '', stderr: 'unavailable' }
            : ok({ workflow_runs: releases });
      }, options.calls);

    test('counts as a green release run for its commit when that commit is on main, at or after the newest run, with every lane', () => {
      const calls: string[][] = [];
      const source = listed([run(51, 'release-25-rc3')], [51, 1], { calls });
      expect(
        source
          .runs()!
          .map(({ id, kind, conclusion }) => [id, kind, conclusion]),
      ).toEqual([
        [1, 'safety net', 'success'],
        [51, 'release', 'success'],
      ]);
      expect(
        calls.some(
          (call) =>
            call[0] === 'git' &&
            call.includes('--first-parent') &&
            call.includes('refs/remotes/origin/main'),
        ),
      ).toBe(true);
    });

    test('counts nothing for a commit that is not in main history', () => {
      const source = listed([run(52, 'release/25')], [1]);
      expect(source.runs()!.map(({ id }) => id)).toEqual([1]);
    });

    test('counts nothing for a release run that skipped a lane the safety net passed', () => {
      // A real release Full CI dispatch skipped checks-real-stack.
      const source = listed([run(55, 'release-25-rc3')], [55, 1], {
        jobs: { 55: jobList(['checks'], ['checks-real-stack']) },
      });
      expect(source.runs()!.map(({ id }) => id)).toEqual([1]);
    });

    test.each([
      ['the release run', 56],
      ['the safety net', 1],
    ])(
      'counts nothing when the job list of %s cannot be read whole',
      (_, id) => {
        const source = listed([run(56, 'release-25-rc3')], [56, 1], {
          jobs: {
            [id]: ok({
              total_count: 101,
              jobs: lanes.map((name) => ({ name, conclusion: 'success' })),
            }),
          },
        });
        expect(source.runs()!.map(({ id: one }) => one)).toEqual([1]);
      },
    );

    test('counts nothing on an older commit than a newer red safety net tested, though created later', () => {
      // Safety net 1 passed at commit 1; safety net 2 failed at 60; a release
      // run on 57, between them, passed after both.
      const source = listed([run(57, 'release-25-rc3')], [60, 57, 1], {
        more: [[2, 60, 'failure']],
      });
      expect(source.runs()!.map(({ id }) => id)).toEqual([1, 2]);
    });

    test('counts nothing with no green safety net to compare lanes with', () => {
      const source = listed([run(58, 'release-25-rc3')], [58, 1], {
        netConclusion: 'failure',
      });
      expect(source.runs()!.map(({ id }) => id)).toEqual([1]);
    });

    test.each([
      ['red', { conclusion: 'failure' }],
      ['cancelled', { conclusion: 'cancelled' }],
      ['still running', { status: 'in_progress', conclusion: null }],
      ['titled other than Full CI', { display_title: 'Release recheck' }],
    ])('counts nothing for a release run that is %s', (_, fields) => {
      const source = listed([run(53, 'release-25-rc3', fields)], [53, 1]);
      expect(source.runs()!.map(({ id }) => id)).toEqual([1]);
    });

    test('an unreadable release list still lists the runs on main', () => {
      const source = listed(null, [54, 1]);
      expect(source.runs()!.map(({ id }) => id)).toEqual([1]);
    });
  });

  const noReport = ok({ artifacts: [] });
  const report = ok({
    artifacts: [
      { name: 'full-run-test-report', expired: false, size_in_bytes: 500 },
    ],
  });

  test('the report names the browser tests, the log line the unit suites', () => {
    const unit = { suite: 'web', file: 'apps/web/test/a.test.ts' };
    const calls: string[][] = [];
    const source = github((args) => {
      if (args[1]!.includes('/runs/7/jobs'))
        return jobs([
          {
            id: 70,
            name: 'Full-run criterion coverage',
            conclusion: 'success',
          },
        ]);
      if (args[1]!.endsWith('/jobs/70/logs'))
        return ok(
          `${TESTS_MARKER} ${JSON.stringify([unit, { ...boards, test: 'from the log' }])}`,
        );
      if (args[1]!.includes('/runs/7/artifacts')) return report;
      if (args[0] === 'run' && args[1] === 'download') {
        const tests = [
          { ...boards, outcome: 'failed' },
          { ...share, outcome: 'flaky' },
          { ...boards, file: '../x.spec.ts', outcome: 'failed' },
        ];
        writeFileSync(
          join(args[args.indexOf('-D') + 1]!, 'full-run-tests.json'),
          JSON.stringify({ tests }),
        );
        return ok('');
      }
    }, calls);
    expect(source.record(full)!.tests).toEqual([
      { ...unit, title: '' },
      boards,
    ]);
    const download = calls.find((call) => call[2] === 'download')!;
    expect(existsSync(download.at(-1)!)).toBe(false);
  });

  test('a report that cannot be downloaded is tried again, then done without', () => {
    const answers = (args: string[]) => {
      if (args[1]!.includes('/jobs?'))
        return jobs([
          {
            id: 70,
            name: 'Full-run criterion coverage',
            conclusion: 'success',
          },
        ]);
      if (args[1]!.endsWith('/jobs/70/logs')) return ok(log);
      if (args[1]!.includes('/artifacts')) return report;
    };
    expect(github(answers).record(full)).toMatchObject({
      tests: [boards],
      unread: true,
      whole: false,
    });
    const later = github(answers).record({
      ...full,
      updated: iso(start - 30 * HOUR),
    })!;
    expect(later).toMatchObject({ tests: [boards] });
    expect(later.unread).toBeUndefined();
  });

  test('a failed run yields its tests and its failed check steps', () => {
    const source = github((args) => {
      if (args[1]!.includes('/runs/7/artifacts')) return noReport;
      if (args[1]!.includes('/runs/7/jobs'))
        return jobs([
          {
            id: 70,
            name: 'Full-run criterion coverage',
            conclusion: 'success',
          },
          {
            id: 71,
            name: 'checks-web',
            conclusion: 'failure',
            steps: [
              {
                name: 'Check production bundle budgets',
                conclusion: 'failure',
              },
              { name: 'Run Web tests', conclusion: 'failure' },
            ],
          },
        ]);
      if (args[1]!.endsWith('/jobs/70/logs')) return ok(log);
    });
    expect(source.record(full)).toEqual({
      ...full,
      verdict: 'red',
      tests: [boards],
      checks: [budget],
      whole: false,
      unreadJobs: ['checks-web', 'Full-run criterion coverage'],
    });
  });

  describe('whether every failure of a run was read', () => {
    const wholeLog = `${TESTS_MARKER} ${JSON.stringify([reported(boards)])}`;
    const suiteJob = {
      id: 71,
      name: 'checks-web',
      conclusion: 'failure',
      steps: [{ name: 'Run Web tests (shard 1 of 3)', conclusion: 'failure' }],
    };
    const evidence = {
      id: 70,
      name: 'Full-run criterion coverage',
      conclusion: 'success',
      run_attempt: 1,
    };
    function recorded(
      list: object[],
      text = wholeLog,
      settings: HealthConfig = config,
      artifact?: { size?: number; file?: string | null },
      run: FullRun = full,
    ) {
      const calls: string[][] = [];
      const source = healthGitHub(
        (command, args) => {
          calls.push([command, ...args]);
          if (args[1]!.includes('/runs/7/artifacts'))
            return artifact
              ? ok({
                  artifacts: [
                    {
                      name: 'full-run-test-report',
                      expired: false,
                      size_in_bytes: artifact.size ?? 500,
                    },
                  ],
                })
              : noReport;
          if (args[0] === 'run' && args[1] === 'download') {
            if (artifact?.file !== null)
              writeFileSync(
                join(args[args.indexOf('-D') + 1]!, 'full-run-tests.json'),
                artifact?.file ?? '',
              );
            return ok('');
          }
          if (args[1]!.includes('/runs/7/jobs')) return jobs(list);
          if (args[1]!.endsWith('/jobs/70/logs')) return ok(text);
          return { code: 1, stdout: '', stderr: 'unexpected' };
        },
        project,
        settings,
        new Date(start + 2 * HOUR),
      );
      return source.record(run)!;
    }
    const whole = (...args: Parameters<typeof recorded>) =>
      recorded(...args).whole;

    test('a failed test step, the marker and a passed evidence job', () => {
      expect(whole([evidence, suiteJob])).toBe(true);
    });

    test('not when a job outside the test steps failed', () => {
      const lint = {
        id: 72,
        name: 'checks-static',
        conclusion: 'failure',
        steps: [
          { name: 'Run ShellCheck and actionlint', conclusion: 'failure' },
        ],
      };
      expect(whole([evidence, suiteJob, lint])).toBe(false);
      expect(whole([evidence, { ...suiteJob, conclusion: 'cancelled' }])).toBe(
        false,
      );
      expect(whole([evidence, { ...suiteJob, steps: [] }])).toBe(false);
    });

    test('a failed roll-up job beside a failed job it reports adds no unread job', () => {
      const shard = {
        id: 73,
        name: 'Local stack browser tests (shard 11)',
        conclusion: 'failure',
        steps: [
          { name: 'Run local stack browser tests', conclusion: 'failure' },
        ],
      };
      const rollUp = {
        id: 74,
        name: 'Local browser tests',
        conclusion: 'failure',
        steps: [
          { name: 'Report the required browser check', conclusion: 'failure' },
        ],
      };
      expect(recorded([evidence, shard, rollUp])).toMatchObject({
        whole: true,
        unreadJobs: [],
      });
      // Failing alone it is unread; beside a cancelled shard, the shard is.
      expect(recorded([evidence, rollUp])).toMatchObject({
        whole: false,
        unreadJobs: ['Local browser tests'],
      });
      expect(
        recorded([evidence, { ...shard, conclusion: 'cancelled' }, rollUp]),
      ).toMatchObject({ whole: false, unreadJobs: [shard.name] });
      // Beside a failed job it does not report, or only another roll-up, or a
      // no-verdict job, it is unread.
      expect(recorded([evidence, suiteJob, rollUp])).toMatchObject({
        whole: false,
        unreadJobs: [rollUp.name],
      });
      const ciResult = { ...rollUp, id: 75, name: 'CI result' };
      expect(recorded([evidence, rollUp, ciResult]).unreadJobs).toEqual([
        rollUp.name,
        ciResult.name,
      ]);
      const advisory = {
        ...shard,
        id: 76,
        name: 'Local stack browser tests (advisory)',
      };
      expect(recorded([evidence, advisory, ciResult]).unreadJobs).toContain(
        ciResult.name,
      );
      // A cancelled, step-less or check-step roll-up is unread beside a
      // failed shard.
      for (const odd of [
        { ...rollUp, conclusion: 'cancelled' },
        { ...rollUp, steps: [] },
        {
          ...rollUp,
          steps: [
            { name: 'Check production bundle budgets', conclusion: 'failure' },
          ],
        },
      ])
        expect(recorded([evidence, shard, odd]).unreadJobs).toEqual([
          rollUp.name,
        ]);
    });

    test('not when the evidence job failed, or the list is not whole', () => {
      expect(whole([{ ...evidence, conclusion: 'failure' }, suiteJob])).toBe(
        false,
      );
      expect(whole([evidence, suiteJob], 'no marker here')).toBe(false);
      expect(whole([evidence, suiteJob], log)).toBe(false);
      // A test step that failed with no failed test: the marker has to say so
      // with an entry no spec matches, and the run is not whole.
      const runLevel = { suite: 'web', file: '<run-level failure>' };
      expect(
        whole(
          [evidence, suiteJob],
          `${TESTS_MARKER} ${JSON.stringify([reported(boards), runLevel])}`,
        ),
      ).toBe(false);
    });

    describe('and the report of the browser tests', () => {
      const failed = (extra: object[] = []) =>
        JSON.stringify({
          tests: [{ ...boards, outcome: 'failed' }, ...extra],
        });
      const list = [evidence, suiteJob];

      test('a whole report keeps it whole', () => {
        expect(whole(list, wholeLog, config, { file: failed() })).toBe(true);
      });

      test('not when an entry of it is dropped', () => {
        const dropped = { ...boards, project: 'nowhere', outcome: 'failed' };
        expect(whole(list, wholeLog, config, { file: failed([dropped]) })).toBe(
          false,
        );
      });

      test('not when it lists more than the factory keeps', () => {
        const many = Array.from({ length: 201 }, (_, n) => ({
          ...share,
          title: `case ${n}`,
          outcome: 'failed',
        }));
        expect(whole(list, wholeLog, config, { file: failed(many) })).toBe(
          false,
        );
      });

      test('not when it is too big to read, and the log line stands in', () => {
        const record = recorded(list, wholeLog, config, {
          file: failed(),
          size: 3_000_000,
        });
        expect([record.whole, record.tests]).toEqual([false, [boards]]);
      });

      test('not when it is there and cannot be read, and the log line stands in', () => {
        for (const file of ['not json', null]) {
          const record = recorded(list, wholeLog, config, { file });
          expect([record.whole, record.tests]).toEqual([false, [boards]]);
        }
      });
    });

    test('not when the project names no test steps', () => {
      const { testSteps, ...without } = config;
      expect(testSteps).toBeDefined();
      expect(
        whole([evidence, suiteJob], wholeLog, without as typeof config),
      ).toBe(false);
    });

    test('a prior-attempt evidence log cannot certify a legacy rerun', () => {
      const retried = [evidence, { ...suiteJob, run_attempt: 2 }];
      const record = recorded(retried);
      expect(record).toMatchObject({
        tests: [],
        whole: false,
        unreadJobs: [suiteJob.name, evidence.name],
      });
      expect(
        recorded(retried, wholeLog, config, {
          file: JSON.stringify({
            attempt: 2,
            tests: [{ ...boards, outcome: 'failed' }],
          }),
        }),
      ).toMatchObject({ tests: [boards], whole: false });
    });

    test('a prior-attempt legacy artifact cannot displace the current log failures', () => {
      const retried = [
        { ...evidence, run_attempt: 2 },
        { ...suiteJob, run_attempt: 2 },
      ];
      const currentLog = `${TESTS_MARKER} ${JSON.stringify([reported(share)])}`;
      const record = recorded(retried, currentLog, config, {
        file: JSON.stringify({
          attempt: 1,
          tests: [{ ...boards, outcome: 'failed' }],
        }),
      });
      expect(record).toMatchObject({
        tests: [share],
        whole: false,
        unread: true,
        unreadJobs: [suiteJob.name, evidence.name],
      });
    });

    test('a successful run can use a complete legacy report', () => {
      expect(
        recorded(
          [evidence],
          `${TESTS_MARKER} []`,
          config,
          { file: JSON.stringify({ tests: [] }) },
          { ...full, conclusion: 'success' },
        ),
      ).toMatchObject({ verdict: 'green' });
    });

    describe('a partial full-run report with infra markers', () => {
      const lost = {
        id: 72,
        name: 'shard 2',
        conclusion: 'failure',
        run_attempt: 1,
        steps: [{ name: 'Upload reports', conclusion: 'failure' }],
      };
      const unfinished = {
        id: 73,
        name: 'shard 3',
        conclusion: 'cancelled',
        run_attempt: 1,
      };
      const infra = { job: lost.name, step: 'Upload reports', attempt: 1 };
      const report = (overrides: Record<string, unknown> = {}) => ({
        file: JSON.stringify({
          runId: full.id,
          sha: full.sha,
          attempt: 1,
          tests: [{ ...boards, outcome: 'failed' }],
          partial: true,
          missingShards: [lost.name],
          infraJobs: [infra],
          retrying: false,
          ...overrides,
        }),
      });
      const list = [evidence, { ...suiteJob, run_attempt: 1 }, lost];
      function healthAfterReading(record: RunRecord) {
        const h = harness();
        h.run(1, 0);
        h.red(2, 3, [boards]);
        h.red(3, 7, [boards]);
        expect(h.tick(8).status).toBe('red');
        h.setQuarantine([
          { file: boards.file, project: boards.project, expires: '2026-12-20' },
        ]);
        h.runs.set(record.id, {
          ...record,
          created: iso(start + 10 * HOUR),
          updated: iso(start + 12 * HOUR),
        });
        const lines: string[] = [];
        const state = h.tickWith(13, (line) => lines.push(line));
        return { h, state, lines };
      }

      test('quarantined failures and only infra omissions clear health with starts open', () => {
        const record = recorded(list, wholeLog, config, report());
        expect(record).toMatchObject({
          verdict: 'red',
          tests: [boards],
          checks: [],
          whole: true,
          unreadJobs: [],
          infraJobs: [lost.name],
        });
        const { h, state, lines } = healthAfterReading(record);
        expect(state.status).toBe('green');
        expect(state.lastGreen?.id).toBe(full.id);
        expect(h.events().map((event) => event.fields.paused)).toEqual([false]);
        expect(mainHealthLine(h.root, new Date(start + 13 * HOUR))).toContain(
          'run 7: ignored as infra: `shard 2`',
        );
        expect(lines).toContain(
          'Main health is green. run 7: ignored as infra: `shard 2`.',
        );
        h.run(8, 14);
        h.tick(15);
        expect(
          mainHealthLine(h.root, new Date(start + 15 * HOUR)),
        ).not.toContain('ignored as infra');
      });

      test('one unmarked unread job is a coverage gap and pauses starts', () => {
        const record = recorded(
          [...list, unfinished],
          wholeLog,
          config,
          report({ missingShards: [lost.name, unfinished.name] }),
        );
        expect(record).toMatchObject({
          tests: [boards],
          whole: false,
          unreadJobs: [unfinished.name],
          infraJobs: [lost.name],
        });
        const { h, state } = healthAfterReading(record);
        expect(state.status).toBe('red');
        expect(h.events().map((event) => event.fields.paused)).toEqual([
          false,
          true,
        ]);
        expect(state.reasons).toContain('coverage gap: 1 unread job');
        expect(state.pause?.scope).toBeNull();
      });

      test('one unquarantined failure beside an infra job keeps health red and starts open', () => {
        const record = recorded(
          list,
          wholeLog,
          config,
          report({
            tests: [
              { ...boards, outcome: 'failed' },
              { ...share, outcome: 'failed' },
            ],
          }),
        );
        expect(record).toMatchObject({
          tests: [boards, share],
          whole: true,
          infraJobs: [lost.name],
        });
        const { h, state } = healthAfterReading(record);
        expect(state.status).toBe('red');
        expect(h.events().map((event) => event.fields.paused)).toEqual([false]);
      });

      test('a configured check is ignored only in a job marked infra', () => {
        const checkJob = {
          ...lost,
          id: 74,
          name: budget.job,
          steps: [{ name: budget.step, conclusion: 'failure' }],
        };
        const jobs = [
          evidence,
          { ...suiteJob, name: 'unit suite' },
          lost,
          checkJob,
        ];
        const missingShards = [lost.name, checkJob.name];
        expect(
          recorded(jobs, wholeLog, config, report({ missingShards })),
        ).toMatchObject({
          checks: [budget],
          whole: false,
          unreadJobs: [checkJob.name],
        });
        expect(
          recorded(
            jobs,
            wholeLog,
            config,
            report({
              missingShards,
              infraJobs: [
                infra,
                { job: checkJob.name, step: budget.step, attempt: 1 },
              ],
            }),
          ),
        ).toMatchObject({
          checks: [],
          whole: true,
          unreadJobs: [],
          infraJobs: [lost.name, checkJob.name],
        });
      });

      test('an ambiguous job name cannot explain an unread job', () => {
        const record = recorded(
          [...list, { ...lost, id: 75 }],
          wholeLog,
          config,
          report(),
        );
        expect(record).toMatchObject({
          whole: false,
          unreadJobs: [lost.name],
        });
        expect(record.infraJobs).toBeUndefined();
      });

      test('wrong-attempt and absent markers cannot explain a missing shard', () => {
        const retried = list.map((job) => ({ ...job, run_attempt: 2 }));
        for (const [jobs, artifact] of [
          [retried, report({ attempt: 2 })],
          [retried, report()],
          [list, report({ infraJobs: [] })],
          [list, report({ infraJobs: [{ ...infra, job: 'other job' }] })],
        ] as const) {
          const record = recorded([...jobs], wholeLog, config, artifact);
          expect(record.whole).toBe(false);
          expect(record.unreadJobs).toContain(lost.name);
          expect(record.infraJobs).toBeUndefined();
        }
      });

      test('an infra entry follows the latest attempt of its own job', () => {
        const jobs = [
          { ...evidence, run_attempt: 2 },
          { ...suiteJob, run_attempt: 2 },
          lost,
        ];
        expect(
          recorded(jobs, wholeLog, config, report({ attempt: 2 })),
        ).toMatchObject({
          whole: true,
          infraJobs: [lost.name],
          unreadJobs: [],
        });
        const passed = recorded(
          [
            ...jobs.slice(0, 2),
            { ...lost, run_attempt: 2, conclusion: 'success' },
          ],
          wholeLog,
          config,
          report({ attempt: 2, partial: false, missingShards: [] }),
        );
        expect(passed).toMatchObject({ whole: true, unreadJobs: [] });
        expect(passed.infraJobs).toBeUndefined();
      });

      test('a prior-attempt evidence log cannot certify a newer failed test job', () => {
        const record = recorded(
          [evidence, { ...suiteJob, run_attempt: 2 }, lost],
          wholeLog,
          config,
          report({ attempt: 2 }),
        );
        expect(record).toMatchObject({
          tests: [boards],
          whole: false,
          unreadJobs: [suiteJob.name, evidence.name],
          infraJobs: [lost.name],
        });
      });

      test('malformed or incomplete metadata cannot promote or skip the run', () => {
        for (const overrides of [
          { missingShards: undefined },
          { partial: false },
          { infraJobs: [{ ...infra, attempt: '1' }] },
          { infraJobs: [{ ...infra, job: 'shard 2\nother' }] },
          { retrying: 'true' },
          { retrying: true, missingShards: [] },
        ]) {
          const record = recorded(list, wholeLog, config, report(overrides));
          expect(record).toMatchObject({
            verdict: 'red',
            tests: [boards],
            whole: false,
          });
          expect(record.infraJobs).toBeUndefined();
        }
      });

      test('retrying skips a current-attempt run while its retry is pending', () => {
        const recent = {
          ...full,
          updated: iso(start + 2 * HOUR - 59 * 60_000),
        };
        expect(
          recorded(list, wholeLog, config, report({ retrying: true }), recent),
        ).toMatchObject({
          verdict: 'skip',
          unread: true,
          infraJobs: [lost.name],
        });
        expect(
          recorded(
            list,
            wholeLog,
            config,
            report({ retrying: true, attempt: 2 }),
            recent,
          ),
        ).toMatchObject({
          verdict: 'red',
          whole: false,
        });
      });

      test('a stuck retry marker expires after 60 minutes and its failures are read', () => {
        const within = {
          ...full,
          updated: iso(start + 2 * HOUR - 59 * 60_000),
        };
        expect(
          recorded(list, wholeLog, config, report({ retrying: true }), within),
        ).toMatchObject({
          verdict: 'skip',
          unread: true,
          infraJobs: [lost.name],
        });
        // `full.updated` is start + 1 h and `recorded()` runs at start + 2 h (exact 60 min).
        const record = recorded(
          list,
          wholeLog,
          config,
          report({ retrying: true }),
          full,
        );
        expect(record).toMatchObject({
          verdict: 'red',
          tests: [boards],
          whole: true,
          infraJobs: [lost.name],
        });
        expect(record.unread).toBeUndefined();
      });

      test('an attempt 2 in progress past 60 minutes keeps waiting in record()', () => {
        const expired = { ...full, attempt: 1, updated: iso(start) };
        const retryingJobs = [
          evidence,
          { ...suiteJob, run_attempt: 1 },
          {
            ...lost,
            run_attempt: 2,
            status: 'in_progress',
            conclusion: null,
          },
        ];
        expect(
          recorded(
            retryingJobs,
            wholeLog,
            config,
            report({ retrying: true }),
            expired,
          ),
        ).toMatchObject({
          verdict: 'skip',
          unread: true,
        });
        // A completed attempt 2 with a stale attempt-1 retrying report still fails closed.
        const finishedStale = [
          evidence,
          { ...suiteJob, run_attempt: 2 },
          {
            ...lost,
            run_attempt: 2,
            status: 'completed',
            conclusion: 'failure',
          },
        ];
        expect(
          recorded(
            finishedStale,
            wholeLog,
            config,
            report({ retrying: true }),
            { ...expired, attempt: 2 },
          ),
        ).toMatchObject({
          verdict: 'red',
          whole: false,
        });
      });

      describe('retrying runs across ticks with healthGitHub', () => {
        interface FakeRunState {
          id: number;
          event?: 'workflow_dispatch' | 'schedule';
          title?: string;
          sha: string;
          created: number;
          updated: number;
          status: string;
          conclusion: string | null;
          attempt: number;
          jobs: object[];
          jobsError?: boolean;
          artifactError?: boolean;
          budgetSkip?: boolean;
          log: string;
          artifact?: string;
        }

        function tickHarness() {
          const root = testTempDir('main-health-retry-');
          const paths = {
            root,
            log: join(root, 'events.jsonl'),
            lock: join(root, 'events.lock'),
            state: join(root, 'state.json'),
          };
          const runs = new Map<number, FakeRunState>();
          const jobReads: number[] = [];
          const runItem = (entry: FakeRunState) => ({
            id: entry.id,
            run_attempt: entry.attempt,
            event: entry.event ?? 'workflow_dispatch',
            display_title: entry.title ?? 'Main CI safety net',
            path: '.github/workflows/ci.yml',
            head_branch: 'main',
            head_sha: entry.sha,
            status: entry.status,
            conclusion: entry.conclusion,
            created_at: iso(entry.created),
            updated_at: iso(entry.updated),
          });
          const makeRun = (
            id: number,
            createdMs: number,
            updatedMs: number,
            overrides: Partial<FakeRunState> = {},
          ): FakeRunState => ({
            id,
            sha: sha(id),
            created: createdMs,
            updated: updatedMs,
            status: 'completed',
            conclusion: 'success',
            attempt: 1,
            jobs: [
              {
                id: id * 100,
                name: 'Full-run criterion coverage',
                conclusion: 'success',
                run_attempt: 1,
              },
            ],
            log: `${TESTS_MARKER} []`,
            ...overrides,
          });
          const retryingRun = (
            id: number,
            createdMs: number,
            updatedMs: number,
          ) =>
            makeRun(id, createdMs, updatedMs, {
              conclusion: 'failure',
              jobs: [
                {
                  id: id * 100,
                  name: 'Full-run criterion coverage',
                  conclusion: 'success',
                  run_attempt: 1,
                },
                {
                  id: id * 100 + 1,
                  name: 'browser shard 1',
                  conclusion: 'failure',
                  run_attempt: 1,
                  steps: [{ name: 'Run Web tests', conclusion: 'failure' }],
                },
                {
                  id: id * 100 + 2,
                  name: lost.name,
                  conclusion: 'failure',
                  run_attempt: 1,
                  steps: [{ name: 'Upload reports', conclusion: 'failure' }],
                },
              ],
              log: `${TESTS_MARKER} ${JSON.stringify([reported(boards)])}`,
              artifact: JSON.stringify({
                runId: id,
                sha: sha(id),
                attempt: 1,
                tests: [{ ...boards, outcome: 'failed' }],
                partial: true,
                missingShards: [lost.name],
                infraJobs: [infra],
                retrying: true,
              }),
            });
          const redRun = (id: number, createdMs: number, updatedMs: number) =>
            makeRun(id, createdMs, updatedMs, {
              conclusion: 'failure',
              jobs: [
                {
                  id: id * 100,
                  name: 'Full-run criterion coverage',
                  conclusion: 'success',
                  run_attempt: 1,
                },
                {
                  id: id * 100 + 1,
                  name: 'browser shard 1',
                  conclusion: 'failure',
                  run_attempt: 1,
                  steps: [{ name: 'Run Web tests', conclusion: 'failure' }],
                },
              ],
              log: `${TESTS_MARKER} ${JSON.stringify([reported(boards)])}`,
              artifact: JSON.stringify({
                runId: id,
                sha: sha(id),
                attempt: 1,
                tests: [{ ...boards, outcome: 'failed' }],
                partial: false,
                missingShards: [],
                infraJobs: [],
                retrying: false,
              }),
            });
          const sourceAt = (atMs: number) => {
            const now = new Date(atMs);
            const runner: Runner = (command, args) => {
              if (command === 'git' && args.includes('ls-tree')) return ok('');
              if (args[0] === 'issue') return ok([]);
              if (args.includes('POST') || args.includes('PATCH'))
                return ok({ number: 91 });
              const path = args[1] ?? '';
              if (path.includes('event=workflow_dispatch'))
                return ok({
                  workflow_runs: [...runs.values()]
                    .filter(
                      (one) =>
                        (one.event ?? 'workflow_dispatch') ===
                        'workflow_dispatch',
                    )
                    .map(runItem),
                });
              if (path.includes('event=schedule'))
                return ok({
                  workflow_runs: [...runs.values()]
                    .filter((one) => one.event === 'schedule')
                    .map(runItem),
                });
              const jobsMatch = path.match(/\/runs\/(\d+)\/jobs\?/);
              if (jobsMatch) {
                const id = Number(jobsMatch[1]);
                jobReads.push(id);
                const entry = runs.get(id);
                if (!entry || entry.jobsError)
                  return { code: 1, stdout: '', stderr: 'unavailable' };
                return jobs(entry.jobs);
              }
              const artifactsMatch = path.match(/\/runs\/(\d+)\/artifacts\?/);
              if (artifactsMatch) {
                const entry = runs.get(Number(artifactsMatch[1]));
                if (entry?.artifactError)
                  return { code: 1, stdout: '', stderr: 'unavailable' };
                return entry?.artifact
                  ? ok({
                      artifacts: [
                        {
                          name: 'full-run-test-report',
                          expired: false,
                          size_in_bytes: entry.artifact.length,
                        },
                      ],
                    })
                  : noReport;
              }
              if (args[0] === 'run' && args[1] === 'download') {
                const entry = runs.get(Number(args[2]));
                if (entry?.artifactError)
                  return { code: 1, stdout: '', stderr: 'unavailable' };
                writeFileSync(
                  join(args[args.indexOf('-D') + 1]!, 'full-run-tests.json'),
                  entry?.artifact ?? '',
                );
                return ok('');
              }
              const logMatch = path.match(/\/jobs\/(\d+)\/logs$/);
              if (logMatch) {
                const entry = runs.get(Math.floor(Number(logMatch[1]) / 100));
                return ok(entry?.log ?? '');
              }
              return {
                code: 1,
                stdout: '',
                stderr: `unexpected: ${args.join(' ')}`,
              };
            };
            return healthGitHub(runner, project, config, now, (id) =>
              runs.get(id)?.budgetSkip
                ? { verdict: 'budget', blocked: { quota: iso(start) } }
                : null,
            );
          };
          const tick = (atMs: number) => {
            const now = new Date(atMs);
            mainHealthTick({
              paths,
              now,
              github: sourceAt(atMs),
              labels,
              out: () => {},
            });
            return readHealth(root)!;
          };
          return {
            root,
            runs,
            jobReads,
            makeRun,
            retryingRun,
            redRun,
            sourceAt,
            tick,
          };
        }

        test('a newer eligible full run supersedes and drops a retrying run', () => {
          const h = tickHarness();
          h.runs.set(1, h.makeRun(1, start, start + HOUR));
          h.runs.set(7, h.retryingRun(7, start + 2 * HOUR, start + 3 * HOUR));
          // Before 60 min with no newer run: stays skipped and unread.
          const first = h.tick(start + 3 * HOUR + 30 * 60_000);
          expect(first.status).toBe('green');
          expect(first.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Newer eligible red run supersedes run 7 and drops it (no unread).
          h.runs.set(
            8,
            h.redRun(
              8,
              start + 3 * HOUR + 35 * 60_000,
              start + 3 * HOUR + 40 * 60_000,
            ),
          );
          const second = h.tick(start + 3 * HOUR + 45 * 60_000);
          expect(second.status).toBe('green');
          expect(second.failing).toHaveLength(1);
          expect(second.failing[0]!.runs).toEqual([8]);
          const dropped = second.records.find((r) => r.id === 7)!;
          expect(dropped.verdict).toBe('skip');
          expect(dropped.unread).toBeUndefined();
          // Past 60 min: run 7 is neither re-read nor turned red on timeout.
          h.jobReads.length = 0;
          const third = h.tick(start + 4 * HOUR + 30 * 60_000);
          expect(h.jobReads).not.toContain(7);
          expect(third.status).toBe('green');
          expect(third.failing[0]!.runs).toEqual([8]);
          // A newer green run also supersedes a retrying run cleanly.
          h.runs.set(
            9,
            h.retryingRun(9, start + 5 * HOUR, start + 5 * HOUR + 10 * 60_000),
          );
          h.tick(start + 5 * HOUR + 25 * 60_000);
          h.runs.set(
            10,
            h.makeRun(
              10,
              start + 5 * HOUR + 30 * 60_000,
              start + 5 * HOUR + 40 * 60_000,
            ),
          );
          const fourth = h.tick(start + 5 * HOUR + 45 * 60_000);
          expect(fourth.status).toBe('green');
          expect(fourth.lastGreen?.id).toBe(10);
          expect(fourth.streak).toEqual([]);
        });

        test('a newer skipped duplicate nightly or older late run does not drop a retrying run', () => {
          const h = tickHarness();
          h.runs.set(1, h.makeRun(1, start, start + HOUR));
          h.runs.set(2, h.redRun(2, start + HOUR, start + 2 * HOUR));
          h.runs.set(7, h.retryingRun(7, start + 2 * HOUR, start + 3 * HOUR));
          // Newer duplicate nightly whose evidence job skipped (verdict: 'skip').
          h.runs.set(
            8,
            h.makeRun(
              8,
              start + 3 * HOUR + 5 * 60_000,
              start + 3 * HOUR + 10 * 60_000,
              {
                event: 'schedule',
                title: 'Nightly full CI',
                jobs: [
                  {
                    id: 800,
                    name: 'Full-run criterion coverage',
                    conclusion: 'skipped',
                    run_attempt: 1,
                  },
                ],
              },
            ),
          );
          // Older run started before run 7 that finished late.
          h.runs.set(
            6,
            h.redRun(
              6,
              start + HOUR + 30 * 60_000,
              start + 3 * HOUR + 15 * 60_000,
            ),
          );
          const first = h.tick(start + 3 * HOUR + 30 * 60_000);
          expect(first.records.find((r) => r.id === 8)?.verdict).toBe('skip');
          expect(first.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // After 60 minutes (with run 8 cached as skip), run 7 falls back to attempt-1 red.
          const second = h.tick(start + 4 * HOUR + 5 * 60_000);
          expect(second.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'red',
            tests: [boards],
            whole: true,
          });
          expect(
            second.records.find((r) => r.id === 7)?.unread,
          ).toBeUndefined();
          expect(second.status).toBe('red');
        });

        test('an attempt 2 started inside the 60-minute window keeps waiting and replaces attempt 1 when finished', () => {
          const h = tickHarness();
          h.runs.set(1, h.makeRun(1, start, start + HOUR));
          h.runs.set(2, h.redRun(2, start + HOUR, start + 2 * HOUR));
          h.runs.set(7, h.retryingRun(7, start + 2 * HOUR, start + 3 * HOUR));
          // Tick 1 (30 min): retrying run stays skipped.
          const first = h.tick(start + 3 * HOUR + 30 * 60_000);
          expect(first.status).toBe('green');
          expect(first.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Attempt 2 starts inside the window and is still in progress past 60 min.
          h.runs.set(7, {
            ...h.runs.get(7)!,
            attempt: 2,
            status: 'in_progress',
            conclusion: null,
            updated: start + 3 * HOUR + 40 * 60_000,
          });
          const waiting = h.tick(start + 4 * HOUR + 20 * 60_000);
          expect(waiting.status).toBe('green');
          expect(waiting.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Attempt 2 finishes green and replaces the attempt-1 record.
          h.runs.set(
            7,
            h.makeRun(7, start + 2 * HOUR, start + 4 * HOUR + 40 * 60_000, {
              attempt: 2,
              jobs: [
                {
                  id: 700,
                  name: 'Full-run criterion coverage',
                  conclusion: 'success',
                  run_attempt: 2,
                },
              ],
              artifact: JSON.stringify({
                runId: 7,
                sha: sha(7),
                attempt: 2,
                tests: [],
                partial: false,
                missingShards: [],
                infraJobs: [],
                retrying: false,
              }),
            }),
          );
          const finished = h.tick(start + 4 * HOUR + 45 * 60_000);
          expect(finished.status).toBe('green');
          expect(finished.lastGreen?.id).toBe(7);
          expect(finished.records.find((r) => r.id === 7)).toMatchObject({
            attempt: 2,
            verdict: 'green',
          });
          expect(
            finished.records.find((r) => r.id === 7)?.infraJobs,
          ).toBeUndefined();
        });

        test('a 60-minute timeout falls back to attempt 1, and a later attempt 2 replaces it', () => {
          const h = tickHarness();
          h.runs.set(1, h.makeRun(1, start, start + HOUR));
          h.runs.set(2, h.redRun(2, start + HOUR, start + 2 * HOUR));
          h.runs.set(7, h.retryingRun(7, start + 2 * HOUR, start + 3 * HOUR));
          // At 59 minutes: still skipped, fail-closed.
          const before = h.tick(start + 3 * HOUR + 59 * 60_000);
          expect(before.status).toBe('green');
          expect(before.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // At 70 minutes (>= 60 min, no newer run, no attempt 2): falls back to attempt-1 red.
          const timedOut = h.tick(start + 4 * HOUR + 10 * 60_000);
          expect(timedOut.status).toBe('red');
          expect(timedOut.records.find((r) => r.id === 7)).toMatchObject({
            attempt: 1,
            verdict: 'red',
            tests: [boards],
            whole: true,
          });
          expect(
            timedOut.records.find((r) => r.id === 7)?.unread,
          ).toBeUndefined();
          // Later attempt 2 finishes green and replaces attempt-1 red.
          h.runs.set(
            7,
            h.makeRun(7, start + 2 * HOUR, start + 4 * HOUR + 30 * 60_000, {
              attempt: 2,
              jobs: [
                {
                  id: 700,
                  name: 'Full-run criterion coverage',
                  conclusion: 'success',
                  run_attempt: 2,
                },
              ],
              artifact: JSON.stringify({
                runId: 7,
                sha: sha(7),
                attempt: 2,
                tests: [],
                partial: false,
                missingShards: [],
                infraJobs: [],
                retrying: false,
              }),
            }),
          );
          const replaced = h.tick(start + 4 * HOUR + 35 * 60_000);
          expect(replaced.status).toBe('green');
          expect(replaced.lastGreen?.id).toBe(7);
          expect(replaced.records.find((r) => r.id === 7)).toMatchObject({
            attempt: 2,
            verdict: 'green',
          });
        });

        test('an unread newer run holds a retrying run instead of timing it out early', () => {
          const h = tickHarness();
          h.runs.set(1, h.makeRun(1, start, start + HOUR));
          h.runs.set(7, h.retryingRun(7, start + 2 * HOUR, start + 3 * HOUR));
          h.runs.set(
            8,
            h.redRun(
              8,
              start + 3 * HOUR + 50 * 60_000,
              start + 4 * HOUR + 5 * 60_000,
            ),
          );
          h.runs.get(8)!.jobsError = true;
          // At 75 min after run 7, run 8 is temporarily unreadable -> keep waiting.
          const held = h.tick(start + 4 * HOUR + 15 * 60_000);
          expect(held.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Once run 8 is readable, run 8 is judged and run 7 is dropped.
          h.runs.get(8)!.jobsError = false;
          const settled = h.tick(start + 4 * HOUR + 30 * 60_000);
          expect(settled.status).toBe('green');
          expect(settled.failing[0]!.runs).toEqual([8]);
          expect(settled.records.find((r) => r.id === 7)?.verdict).toBe('skip');
          expect(
            settled.records.find((r) => r.id === 7)?.unread,
          ).toBeUndefined();
        });

        test('an unsettled newer failed run with unread evidence does not drop an older retrying run', () => {
          const h = tickHarness();
          h.runs.set(1, h.makeRun(1, start, start + HOUR));
          h.runs.set(2, h.redRun(2, start + HOUR, start + 2 * HOUR));
          h.runs.set(7, h.retryingRun(7, start + 2 * HOUR, start + 3 * HOUR));
          // Newer failed run hits a transient artifact read error -> { verdict: 'red', unread: true }.
          h.runs.set(
            8,
            h.retryingRun(
              8,
              start + 3 * HOUR + 10 * 60_000,
              start + 3 * HOUR + 20 * 60_000,
            ),
          );
          h.runs.get(8)!.artifactError = true;
          const first = h.tick(start + 3 * HOUR + 30 * 60_000);
          expect(first.records.find((r) => r.id === 8)).toMatchObject({
            verdict: 'red',
            whole: false,
            unread: true,
          });
          // Unsettled run 8 must not permanently drop run 7.
          expect(first.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Once run 8's artifact is readable, it resolves to retrying/skip (or budget skip).
          h.runs.get(8)!.artifactError = false;
          h.runs.get(8)!.budgetSkip = true;
          const second = h.tick(start + 3 * HOUR + 45 * 60_000);
          expect(second.records.find((r) => r.id === 8)).toMatchObject({
            verdict: 'skip',
          });
          expect(second.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Past 60 minutes, run 7 still falls back to attempt-1 red because it was never dropped.
          const third = h.tick(start + 4 * HOUR + 10 * 60_000);
          expect(third.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'red',
            tests: [boards],
            whole: true,
          });
          expect(third.records.find((r) => r.id === 7)?.unread).toBeUndefined();
          expect(third.status).toBe('red');
        });

        test('standalone healthGitHub.runs() + record() drops a retrying run only after a settled non-skip newer verdict', () => {
          const h = tickHarness();
          h.runs.set(7, h.retryingRun(7, start + 2 * HOUR, start + 3 * HOUR));
          h.runs.set(
            8,
            h.redRun(
              8,
              start + 3 * HOUR + 10 * 60_000,
              start + 3 * HOUR + 20 * 60_000,
            ),
          );
          const source = h.sourceAt(start + 3 * HOUR + 30 * 60_000);
          const listed = source.runs()!;
          const run7 = listed.find((r) => r.id === 7)!;
          const run8 = listed.find((r) => r.id === 8)!;
          // Run 8 has not been recorded yet: must not drop run 7.
          expect(source.record(run7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Run 8 returns an unsettled { verdict: 'red', unread: true }: still must not drop run 7.
          h.runs.get(8)!.artifactError = true;
          expect(source.record(run8)).toMatchObject({
            verdict: 'red',
            unread: true,
          });
          expect(source.record(run7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Run 8 resolves to a budget skip: still must not drop run 7.
          h.runs.get(8)!.artifactError = false;
          h.runs.get(8)!.budgetSkip = true;
          expect(source.record(run8)).toMatchObject({ verdict: 'skip' });
          expect(source.record(run7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Run 8 resolves to a settled non-skip red verdict: now run 7 is dropped.
          h.runs.get(8)!.budgetSkip = false;
          expect(source.record(run8)).toMatchObject({ verdict: 'red' });
          const dropped = source.record(run7)!;
          expect(dropped.verdict).toBe('skip');
          expect(dropped.unread).toBeUndefined();
          // Calling runs() again resets cached verdicts on the same instance.
          source.runs();
          expect(source.record(run7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
        });

        test('a cancelled attempt 2 fails closed past 60 minutes while an active attempt 2 still waits', () => {
          const h = tickHarness();
          h.runs.set(1, h.makeRun(1, start, start + HOUR));
          h.runs.set(7, h.retryingRun(7, start + 2 * HOUR, start + 3 * HOUR));
          // Tick 1 (30 min): retrying attempt 1 stays skipped.
          const first = h.tick(start + 3 * HOUR + 30 * 60_000);
          expect(first.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Attempt 2 starts and is still running past 60 minutes -> re-checked via activeAttempts, keeps waiting.
          h.runs.set(7, {
            ...h.runs.get(7)!,
            attempt: 2,
            status: 'in_progress',
            conclusion: null,
            updated: start + 3 * HOUR + 40 * 60_000,
          });
          h.jobReads.length = 0;
          const waiting = h.tick(start + 4 * HOUR + 20 * 60_000);
          expect(h.jobReads).toContain(7);
          expect(waiting.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Attempt 2 is cancelled -> absent from listed and activeAttempts -> fails closed as red.
          h.runs.set(7, {
            ...h.runs.get(7)!,
            attempt: 2,
            status: 'completed',
            conclusion: 'cancelled',
            updated: start + 4 * HOUR + 25 * 60_000,
            jobs: [
              {
                id: 700,
                name: 'Full-run criterion coverage',
                conclusion: 'success',
                status: 'completed',
                run_attempt: 1,
              },
              {
                id: 701,
                name: 'browser shard 1',
                conclusion: 'failure',
                status: 'completed',
                run_attempt: 1,
                steps: [{ name: 'Run Web tests', conclusion: 'failure' }],
              },
              {
                id: 702,
                name: lost.name,
                conclusion: 'cancelled',
                status: 'completed',
                run_attempt: 2,
              },
            ],
          });
          const cancelled = h.tick(start + 4 * HOUR + 35 * 60_000);
          const failed = cancelled.records.find((r) => r.id === 7)!;
          expect(failed).toMatchObject({
            verdict: 'red',
            whole: false,
          });
          expect(failed.unreadJobs).toContain(lost.name);
          expect(failed.infraJobs).toBeUndefined();
          // Once settled as red, an absent cancelled run is not re-polled on subsequent ticks.
          h.jobReads.length = 0;
          h.tick(start + 4 * HOUR + 50 * 60_000);
          expect(h.jobReads).not.toContain(7);
        });

        test('absent retrying run clears unread on settled fallback and budget skip, and record() strips stale RunRecord fields', () => {
          const h = tickHarness();
          h.runs.set(1, h.makeRun(1, start, start + HOUR));
          h.runs.set(6, h.retryingRun(6, start + HOUR, start + 2 * HOUR));
          h.runs.set(7, h.retryingRun(7, start + 2 * HOUR, start + 3 * HOUR));
          // Tick 1: both retrying runs recorded with unread: true and infraJobs.
          h.tick(start + 3 * HOUR + 20 * 60_000);
          // Direct record() call with a RunRecord carrying stale unread/infraJobs must strip them.
          const directSource = h.sourceAt(start + 4 * HOUR + 10 * 60_000);
          h.runs.get(7)!.budgetSkip = true;
          const staleArg = {
            ...readHealth(h.root)!.records.find((r) => r.id === 7)!,
            unread: true,
            infraJobs: ['stale-job'],
          };
          const budgetResult = directSource.record(staleArg)!;
          expect(budgetResult.verdict).toBe('skip');
          expect(budgetResult.unread).toBeUndefined();
          expect(budgetResult.infraJobs).toEqual([lost.name]);
          // Absent run 7 resolves to budget skip past 60 min -> unread cleared, no infinite re-polling.
          h.runs.set(7, {
            ...h.runs.get(7)!,
            status: 'completed',
            conclusion: 'cancelled',
          });
          h.tick(start + 4 * HOUR + 10 * 60_000);
          const budgetSettled = readHealth(h.root)!.records.find(
            (r) => r.id === 7,
          )!;
          expect(budgetSettled.verdict).toBe('skip');
          expect(budgetSettled.unread).toBeUndefined();
          h.jobReads.length = 0;
          h.tick(start + 4 * HOUR + 25 * 60_000);
          expect(h.jobReads).not.toContain(7);
          // Absent run 8 cancelled before attempt-2 jobs exist falls back to settled red (unread undefined),
          // which then settles and supersedes older retrying run 6.
          const h2 = tickHarness();
          h2.runs.set(1, h2.makeRun(1, start, start + HOUR));
          h2.runs.set(
            6,
            h2.retryingRun(6, start + 2 * HOUR, start + 3 * HOUR + 25 * 60_000),
          );
          h2.runs.set(
            8,
            h2.retryingRun(
              8,
              start + 2 * HOUR + 10 * 60_000,
              start + 3 * HOUR + 5 * 60_000,
            ),
          );
          h2.tick(start + 3 * HOUR + 30 * 60_000);
          h2.runs.set(8, {
            ...h2.runs.get(8)!,
            status: 'completed',
            conclusion: 'cancelled',
          });
          const fallback = h2.tick(start + 4 * HOUR + 15 * 60_000);
          const settled8 = fallback.records.find((r) => r.id === 8)!;
          expect(settled8).toMatchObject({
            verdict: 'red',
            tests: [boards],
            whole: true,
          });
          expect(settled8.unread).toBeUndefined();
          // Next tick: settled red run 8 supersedes run 6 cleanly.
          const after = h2.tick(start + 4 * HOUR + 30 * 60_000);
          expect(after.records.find((r) => r.id === 6)?.verdict).toBe('skip');
          expect(after.records.find((r) => r.id === 6)?.unread).toBeUndefined();
        });

        test('a conclusion-success retrying run whose attempt 2 re-runs the evidence job waits while active and fails closed when cancelled', () => {
          const h = tickHarness();
          h.runs.set(1, h.makeRun(1, start, start + HOUR));
          h.runs.set(
            7,
            h.makeRun(7, start + 2 * HOUR, start + 3 * HOUR, {
              conclusion: 'success',
              jobs: [
                {
                  id: 700,
                  name: 'Full-run criterion coverage',
                  conclusion: 'success',
                  status: 'completed',
                  run_attempt: 1,
                },
                {
                  id: 702,
                  name: lost.name,
                  conclusion: 'failure',
                  status: 'completed',
                  run_attempt: 1,
                  steps: [{ name: 'Upload reports', conclusion: 'failure' }],
                },
              ],
              log: `${TESTS_MARKER} []`,
              artifact: JSON.stringify({
                runId: 7,
                sha: sha(7),
                attempt: 1,
                tests: [],
                partial: true,
                missingShards: [lost.name],
                infraJobs: [infra],
                retrying: true,
              }),
            }),
          );
          // Tick 1 (30 min): retrying success run stays skipped and unread.
          const first = h.tick(start + 3 * HOUR + 30 * 60_000);
          expect(first.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
            infraJobs: [lost.name],
          });
          // Attempt 2 starts and re-runs the evidence job (conclusion: null, status: in_progress).
          h.runs.set(7, {
            ...h.runs.get(7)!,
            attempt: 2,
            status: 'in_progress',
            conclusion: null,
            updated: start + 3 * HOUR + 40 * 60_000,
            jobs: [
              {
                id: 700,
                name: 'Full-run criterion coverage',
                conclusion: null,
                status: 'in_progress',
                run_attempt: 2,
              },
              {
                id: 702,
                name: lost.name,
                conclusion: null,
                status: 'in_progress',
                run_attempt: 2,
              },
            ],
          });
          // Past 60 min while attempt 2 is active: must keep waiting (not short-circuit to settled skip).
          const waiting = h.tick(start + 4 * HOUR + 20 * 60_000);
          expect(waiting.records.find((r) => r.id === 7)).toMatchObject({
            verdict: 'skip',
            unread: true,
          });
          // Direct record() call without attempt on FullRun also waits when evidence job is in progress.
          const direct = h.sourceAt(start + 4 * HOUR + 20 * 60_000).record({
            id: 7,
            kind: 'safety net',
            sha: sha(7),
            created: iso(start + 2 * HOUR),
            updated: iso(start + 3 * HOUR),
            conclusion: 'success',
          })!;
          expect(direct).toMatchObject({ verdict: 'skip', unread: true });
          // Attempt 2 is cancelled (evidence job cancelled on attempt 2): must fail closed as red.
          h.runs.set(7, {
            ...h.runs.get(7)!,
            attempt: 2,
            status: 'completed',
            conclusion: 'cancelled',
            updated: start + 4 * HOUR + 25 * 60_000,
            jobs: [
              {
                id: 700,
                name: 'Full-run criterion coverage',
                conclusion: 'cancelled',
                status: 'completed',
                run_attempt: 2,
              },
              {
                id: 702,
                name: lost.name,
                conclusion: 'cancelled',
                status: 'completed',
                run_attempt: 2,
              },
            ],
          });
          const cancelled = h.tick(start + 4 * HOUR + 35 * 60_000);
          const failed = cancelled.records.find((r) => r.id === 7)!;
          expect(failed).toMatchObject({
            verdict: 'red',
            whole: false,
          });
          expect(failed.unreadJobs).toContain('Full-run criterion coverage');
          expect(failed.unreadJobs).toContain(lost.name);
          expect(failed.infraJobs).toBeUndefined();
        });
      });

      test('successful partial reports must account for each missing shard', () => {
        const success = { ...full, conclusion: 'success' };
        const noFailures = `${TESTS_MARKER} []`;
        const jobs = [evidence, lost];
        const unmarked = recorded(
          jobs,
          noFailures,
          config,
          report({ tests: [], infraJobs: [] }),
          success,
        );
        expect(unmarked).toMatchObject({
          verdict: 'red',
          tests: [],
          whole: false,
          unreadJobs: [lost.name],
        });
        const marked = recorded(
          jobs,
          noFailures,
          config,
          report({ tests: [] }),
          success,
        );
        expect(marked).toMatchObject({
          verdict: 'green',
          infraJobs: [lost.name],
        });
      });

      test('a successful run with malformed evidence is not green', () => {
        const record = recorded(
          [evidence, lost],
          `${TESTS_MARKER} []`,
          config,
          report({ tests: [], missingShards: undefined }),
          { ...full, conclusion: 'success' },
        );
        expect(record).toMatchObject({ verdict: 'red', whole: false });
      });

      test('a successful run with a pending retry is skipped only within the wait', () => {
        const jobs = [evidence, lost];
        const artifact = report({ tests: [], retrying: true });
        const noFailures = `${TESTS_MARKER} []`;
        const success = { ...full, conclusion: 'success' };
        expect(
          recorded(jobs, noFailures, config, artifact, {
            ...success,
            updated: iso(start + 2 * HOUR - 59 * 60_000),
          }),
        ).toMatchObject({
          verdict: 'skip',
          unread: true,
        });
        const expired = recorded(jobs, noFailures, config, artifact, success);
        expect(expired).toMatchObject({ verdict: 'red', whole: true });
        expect(expired.unread).toBeUndefined();
      });

      test('a report for another run or SHA cannot exempt a missing shard', () => {
        for (const overrides of [{ runId: full.id + 1 }, { sha: sha(9) }]) {
          const record = recorded(list, wholeLog, config, report(overrides));
          expect(record).toMatchObject({
            verdict: 'red',
            tests: [boards],
            whole: false,
            unread: true,
          });
          expect(record.unreadJobs).toContain(lost.name);
          expect(record.infraJobs).toBeUndefined();
        }
      });

      test('an infra-marked evidence job must still provide complete aggregate evidence', () => {
        const jobs = [{ ...evidence, conclusion: 'failure' }, suiteJob, lost];
        const artifact = report({
          infraJobs: [
            infra,
            { job: evidence.name, step: 'Upload report', attempt: 1 },
          ],
        });
        expect(recorded(jobs, wholeLog, config, artifact)).toMatchObject({
          whole: true,
          infraJobs: [lost.name, evidence.name],
          unreadJobs: [],
        });
        const record = recorded(jobs, 'no marker here', config, artifact);
        expect(record).toMatchObject({
          tests: [boards],
          whole: false,
          infraJobs: [lost.name, evidence.name],
        });
        expect(record.unreadJobs).toContain(evidence.name);
      });

      test('a partial artifact still supplies tests when its evidence log is unavailable', () => {
        const record = recorded(
          [{ ...evidence, conclusion: 'skipped' }, ...list.slice(1)],
          wholeLog,
          config,
          report(),
        );
        expect(record).toMatchObject({
          tests: [boards],
          whole: false,
          infraJobs: [lost.name],
        });
        expect(record.unreadJobs).toContain(evidence.name);
      });
    });
  });

  test('a success is green only when the suites ran', () => {
    const verdict = (conclusion: string) =>
      github((args) => {
        if (args[1]!.includes('/jobs?'))
          return jobs([
            { id: 70, name: 'Full-run criterion coverage', conclusion },
          ]);
        if (args[1]!.includes('/artifacts')) return noReport;
      }).record({ ...full, conclusion: 'success' })!.verdict;
    expect(verdict('success')).toBe('green');
    expect(verdict('skipped')).toBe('skip');
  });

  test('a successful run with an unreadable report list or download is tried again', () => {
    for (const artifacts of [undefined, report]) {
      const source = github((args) => {
        if (args[1]!.includes('/jobs?'))
          return jobs([
            {
              id: 70,
              name: 'Full-run criterion coverage',
              conclusion: 'success',
            },
          ]);
        if (args[1]!.includes('/artifacts')) return artifacts;
      });
      expect(source.record({ ...full, conclusion: 'success' })).toBeNull();
    }
  });

  test('a successful run with a corrupt, oversized or dropped report cannot clear the streak', () => {
    for (const artifact of [
      { size: 500, text: 'not json' },
      { size: 3_000_000, text: '{}' },
      {
        size: 500,
        text: JSON.stringify({
          tests: [{ ...boards, file: '../bad.spec.ts', outcome: 'failed' }],
        }),
      },
    ]) {
      const source = github((args) => {
        if (args[1]!.includes('/jobs?'))
          return jobs([
            {
              id: 70,
              name: 'Full-run criterion coverage',
              conclusion: 'success',
            },
          ]);
        if (args[1]!.includes('/artifacts'))
          return ok({
            artifacts: [
              {
                name: 'full-run-test-report',
                expired: false,
                size_in_bytes: artifact.size,
              },
            ],
          });
        if (args[0] === 'run' && args[1] === 'download') {
          writeFileSync(
            join(args[args.indexOf('-D') + 1]!, 'full-run-tests.json'),
            artifact.text,
          );
          return ok('');
        }
        if (args[1]!.endsWith('/logs')) return ok(`${TESTS_MARKER} []`);
      });
      expect(source.record({ ...full, conclusion: 'success' })).toMatchObject({
        verdict: 'red',
        whole: false,
        unreadJobs: ['Full-run criterion coverage'],
      });
    }
  });

  test('an unreadable log is read again, then given up on', () => {
    const answers = (args: string[]) =>
      args[1]!.includes('/jobs?')
        ? jobs([
            {
              id: 70,
              name: 'Full-run criterion coverage',
              conclusion: 'success',
            },
          ])
        : undefined;
    expect(github(answers).record(full)).toMatchObject({
      verdict: 'red',
      tests: [],
      unread: true,
    });
    expect(
      github(answers).record({
        ...full,
        updated: iso(start - 30 * HOUR),
      }),
    ).toMatchObject({ verdict: 'red', tests: [] });
  });

  test('only a well-formed marker line is read', () => {
    expect(failedTests(log)).toEqual([boards]);
    const file = {
      suite: boards.suite,
      file: boards.file,
      project: boards.project,
    };
    expect(failedTests(`${TESTS_MARKER} ${JSON.stringify([file])}`)).toEqual([
      { ...boards, title: '' },
    ]);
    expect(failedTests(`${TESTS_MARKER} [oops`)).toBeNull();
    expect(failedTests('nothing')).toBeNull();
  });

  test('a failure of a suite the project declares is read and counts as a unit failure', () => {
    // The example project declares `web-isolated` under apps/web/src/.
    const own = {
      suite: 'web-isolated',
      file: 'apps/web/src/a.test.ts',
      test: 'renders',
    };
    const read = failedTests(`${TESTS_MARKER} ${JSON.stringify([own])}`);
    expect(read).toEqual([
      { suite: 'web-isolated', file: own.file, title: 'renders' },
    ]);
    expect(engineOf(read![0]!)).toBe('unit');
    // A file outside its root drops the entry.
    expect(
      failedTests(
        `${TESTS_MARKER} ${JSON.stringify([{ ...own, file: 'apps/worker/a.test.ts' }])}`,
      ),
    ).toEqual([]);
  });

  test('fetches the configured ledger and reads both git commands from its tracking ref', () => {
    const calls: string[][] = [];
    const entry = { file: boards.file, expires: '2026-12-20' };
    const ledger = { ...config, quarantineBranch: 'ci/ledger' };
    const reader = healthGitHub(
      (command, args) => {
        calls.push([command, ...args]);
        if (args.includes('fetch')) return ok('');
        if (args.includes('ls-tree')) return ok(config.quarantineFile);
        return ok(JSON.stringify({ tests: [entry] }));
      },
      project,
      ledger,
      new Date(start),
    );
    expect(reader.quarantine()).toEqual([entry]);
    const ref = 'refs/remotes/origin/ci/ledger';
    expect(calls).toEqual([
      expect.arrayContaining([
        'git',
        'fetch',
        'origin',
        '+refs/heads/ci/ledger:' + ref,
      ]),
      expect.arrayContaining(['ls-tree', ref]),
      expect.arrayContaining(['show', ref + ':' + config.quarantineFile]),
    ]);
    expect(
      healthGitHub(
        () => ({ code: 1, stdout: '', stderr: '' }),
        project,
        ledger,
        new Date(start),
      ).quarantine(),
    ).toBeNull();
  });

  test('the quarantine list comes from main, and may be absent', () => {
    const entry = { file: boards.file, expires: '2026-12-20', issue: 3 };
    const listed = (files: string, text: string) =>
      github((args) =>
        args.includes('ls-tree') ? ok(files) : ok(text),
      ).quarantine();
    expect(listed('', '')).toEqual([]);
    expect(
      listed('.factory/quarantine.json', JSON.stringify({ tests: [entry] })),
    ).toEqual([entry]);
    expect(listed('.factory/quarantine.json', '{}')).toBeNull();
    expect(quarantineList('{"tests":[{"file":"a"}]}')).toBeNull();
    // The issue and owner are shown, so only a number and a role are kept.
    expect(
      quarantineList(
        JSON.stringify({
          tests: [
            {
              file: 'a.spec.ts',
              expires: '2026-12-20',
              issue: 12,
              owner: 'frontend-a',
              added: '2026-12-14',
              reason: 'main-red',
            },
            {
              file: 'b.spec.ts',
              expires: '2026-12-20',
              issue: '12; rm',
              owner: 'Lead\nnow',
              reason: 'flaky',
            },
          ],
        }),
      ),
    ).toEqual([
      {
        file: 'a.spec.ts',
        expires: '2026-12-20',
        issue: 12,
        owner: 'frontend-a',
        reason: 'main-red',
      },
      { file: 'b.spec.ts', expires: '2026-12-20' },
    ]);
  });

  test('the quarantine list keeps main-red on a unit entry, with or without a project', () => {
    const unit = {
      file: 'apps/web/test/a.test.ts',
      title: 'a › adds',
      expires: '2026-12-20',
      reason: 'main-red',
    };
    expect(
      quarantineList(
        JSON.stringify({ tests: [unit, { ...unit, project: 'vitest' }] }),
      ),
    ).toEqual([unit, { ...unit, project: 'vitest' }]);
  });

  test('the standing issue is found by its title and marker', () => {
    const issue = (number: number, title: string, body: string) => ({
      number,
      title,
      body,
      state: 'CLOSED',
      labels: [{ name: 'main-red' }],
    });
    const source = github(() =>
      ok([
        issue(1, 'Flaky: boards', `${STANDING_MARKER}`),
        issue(2, STANDING_TITLE, 'someone else'),
        issue(3, STANDING_TITLE, `${STANDING_MARKER}\nbody`),
      ]),
    );
    expect(source.findStanding()).toEqual({
      number: 3,
      open: false,
      body: `${STANDING_MARKER}\nbody`,
    });
  });

  test('every page of the jobs of a run is read', () => {
    const filler = Array.from({ length: 100 }, (_, n) => ({
      id: 1000 + n,
      name: `shard ${n}`,
      conclusion: 'success',
    }));
    const pages: string[] = [];
    const source = github((args) => {
      if (args[1]!.includes('/runs/7/artifacts')) return noReport;
      if (!args[1]!.includes('/runs/7/jobs')) return undefined;
      const page = args[1]!.match(/&page=(\d+)/)![1]!;
      pages.push(page);
      return ok({
        total_count: 101,
        jobs:
          page === '1'
            ? filler
            : [
                {
                  id: 70,
                  name: 'Full-run criterion coverage',
                  conclusion: 'success',
                },
              ],
      });
    });
    expect(source.record({ ...full, conclusion: 'success' })!.verdict).toBe(
      'green',
    );
    expect(pages).toEqual(['1', '2']);
  });

  test('a label with a space is one argument of the issue lookup', () => {
    const calls: string[][] = [];
    const source = healthGitHub(
      (command, args) => {
        calls.push([command, ...args]);
        return ok([]);
      },
      { ...project, flakyLabels: ['type: flaky'] },
      config,
      new Date(start),
    );
    expect(source.openIssues()).toEqual([]);
    const call = calls.find((one) => one.includes('type: flaky'))!;
    expect(call[call.indexOf('--label') + 1]).toBe('type: flaky');
    expect(source.findStanding()).toBeNull();
    const standingCall = calls.find((one) => one.includes('main-red'))!;
    expect(standingCall[standingCall.indexOf('--state') + 1]).toBe('all');
    expect(standingCall[standingCall.indexOf('--limit') + 1]).toBe('100');
  });

  test('a run that failed only on the Actions budget or artifact quota says nothing of main (issue 4952)', () => {
    const answers = (args: string[]) => {
      if (args[1]!.includes('/runs/7/jobs'))
        return jobs([
          {
            id: 70,
            name: 'Full-run criterion coverage',
            conclusion: 'failure',
          },
        ]);
    };
    const judged: number[] = [];
    const source = (verdict: 'budget' | 'mixed' | null) =>
      healthGitHub(
        (_command, args) =>
          answers(args) ?? { code: 1, stdout: '', stderr: 'unexpected' },
        project,
        config,
        new Date(start + 2 * HOUR),
        (id) => {
          judged.push(id);
          return verdict && { verdict, blocked: { quota: iso(start) } };
        },
      );
    expect(source('budget').record(full)).toEqual({
      ...full,
      verdict: 'skip',
      tests: [],
      checks: [],
    });
    // A real failure beside it, or a verdict that cannot be read, is red.
    expect(source('mixed').record(full)!.verdict).toBe('red');
    expect(source(null).record(full)!.verdict).toBe('red');
    // A green run is not judged.
    source('budget').record({ ...full, conclusion: 'success' });
    expect(judged).toEqual([7, 7, 7]);
  });

  test('issue writes go to the project repository', () => {
    const calls: string[][] = [];
    const source = github(() => ok({ number: 12 }), calls);
    expect(source.createStanding('body')).toBe(12);
    source.addLabels(5, ['main-red', 'train-priority']);
    source.editStanding(12, 'new', false);
    expect(calls.map((call) => call.slice(1, 5).join(' '))).toEqual([
      'api -X POST repos/o/r/labels',
      'api --method POST repos/o/r/issues',
      'api --method POST repos/o/r/issues/5/labels',
      'api --method PATCH repos/o/r/issues/12',
    ]);
    expect(calls[1]).toContain('labels[]=role:lead');
    expect(calls[3]).toContain('state=closed');
  });
});

describe('GitHub evidence of main push runs and queue drafts (issue 19)', () => {
  const project = {
    repo: 'o/r',
    base: 'main',
    workflow: 'ci.yml',
    checkout: '/nowhere',
    flakyLabels: ['flaky'],
    bugLabel: 'bug',
    mainRedLabel: 'main-red',
    standingLabels: ['role:lead'],
    mergeQueue: { bot: 'queue-bot[bot]', branchPrefix: 'queue/draft/' },
  };
  const config: HealthConfig = {
    evidenceJob: 'Full-run criterion coverage',
    checkSteps: ['Check production bundle budgets'],
    testSteps: ['Run Web tests'],
    sources: {
      push: { evidenceJob: 'Push failure list' },
      queue: { evidenceJob: 'Queue failure list' },
    },
  };
  const now = start + 3 * HOUR;
  const ok = (stdout: unknown): RunResult => ({
    code: 0,
    stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
    stderr: '',
  });
  const unit = { suite: 'web', file: 'apps/web/test/a.test.ts' };
  const item = (
    id: number,
    conclusion: string | null,
    more: Record<string, unknown> = {},
  ) => ({
    id,
    run_attempt: 1,
    event: 'push',
    display_title: 'A landing',
    path: '.github/workflows/ci.yml',
    head_branch: 'main',
    head_sha: sha(id),
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
    created_at: iso(start + HOUR),
    updated_at: iso(start + 2 * HOUR),
    ...more,
  });
  const runOf = (id: number, more: Partial<SignalRun> = {}): SignalRun => ({
    source: 'push',
    id,
    attempt: 1,
    sha: sha(id),
    created: iso(start + HOUR),
    updated: iso(start + 2 * HOUR),
    conclusion: 'failure',
    ...more,
  });

  function github(
    answers: (args: string[]) => RunResult | undefined,
    calls: string[][] = [],
    settings: HealthConfig = config,
  ) {
    const run: Runner = (command, args) => {
      calls.push([command, ...args]);
      return answers(args) ?? { code: 1, stdout: '', stderr: 'unexpected' };
    };
    return healthGitHub(run, project, settings, new Date(now));
  }

  /** A failed run whose evidence job logs `logged`, with a report of `reported`. */
  const failedRun =
    (
      id: number,
      {
        logged,
        reported,
        job = 'Push failure list',
        jobAttempt = 1,
        logCode = 0,
      }: {
        logged: object[];
        reported?: object;
        job?: string;
        jobAttempt?: number;
        logCode?: number;
      },
    ) =>
    (args: string[]): RunResult | undefined => {
      if (args[1]?.includes(`/runs/${id}/jobs`))
        return ok({
          total_count: 2,
          jobs: [
            {
              id: 90,
              name: 'Web tests',
              conclusion: 'failure',
              run_attempt: 1,
            },
            {
              id: 91,
              name: job,
              conclusion: 'success',
              run_attempt: jobAttempt,
            },
          ],
        });
      if (args[1]?.endsWith('/jobs/91/logs'))
        return logCode
          ? { code: logCode, stdout: '', stderr: 'HTTP 502' }
          : ok(
              `2026-12-16T01:00:00Z ${TESTS_MARKER} ${JSON.stringify(logged)}`,
            );
      if (args[1]?.includes(`/runs/${id}/artifacts`))
        return ok({
          artifacts: reported
            ? [
                {
                  name: 'full-run-test-report',
                  expired: false,
                  size_in_bytes: 500,
                },
              ]
            : [],
        });
      if (args[0] === 'run' && args[1] === 'download' && reported) {
        writeFileSync(
          join(args[args.indexOf('-D') + 1]!, 'full-run-tests.json'),
          JSON.stringify(reported),
        );
        return ok('');
      }
      return undefined;
    };

  test('a project that declares no source reads nothing', () => {
    const calls: string[][] = [];
    const source = github(() => undefined, calls, {
      ...config,
      sources: {},
    });
    expect(source.signals!()).toEqual([]);
    expect(source.signal!(runOf(5))).toMatchObject({ verdict: 'skip' });
    expect(calls).toEqual([]);
  });

  test('lists finished main push runs and failed queue drafts of the bot', () => {
    const draft = (id: number, more: Record<string, unknown> = {}) =>
      item(id, 'failure', {
        event: 'pull_request',
        head_branch: `queue/draft/main/${id}`,
        head_repository: { full_name: 'o/r' },
        pull_requests: [
          {
            number: id + 1000,
            head: { ref: `queue/draft/main/${id}` },
            base: { ref: 'main' },
          },
        ],
        ...more,
      });
    const calls: string[][] = [];
    const source = github((args) => {
      if (args[1]!.includes('event=push'))
        return ok({
          workflow_runs: [
            item(1, 'success'),
            item(2, 'failure'),
            item(3, 'cancelled'),
            item(4, null),
            item(5, 'failure', { head_branch: 'other' }),
          ],
        });
      if (args[1]!.includes('status=failure'))
        return ok({
          workflow_runs: [
            draft(6),
            draft(7, { head_branch: 'feature/x' }),
            draft(8, { head_repository: { full_name: 'fork/r' } }),
            draft(9, { pull_requests: [] }),
          ],
        });
      // A project's CI can cancel the rest of a red draft.
      if (args[1]!.includes('status=cancelled'))
        return ok({ workflow_runs: [draft(10, { conclusion: 'cancelled' })] });
    }, calls);
    expect(
      source.signals!()!.map(({ source, id, conclusion, draft }) => [
        source,
        id,
        conclusion,
        draft,
      ]),
    ).toEqual([
      ['push', 1, 'success', undefined],
      ['push', 2, 'failure', undefined],
      ['queue', 6, 'failure', 1006],
      ['queue', 9, 'failure', undefined],
      ['queue', 10, 'cancelled', 1010],
    ]);
    const queued = calls.filter((call) => call[2]!.includes('pull_request'));
    expect(
      queued.map((call) => {
        const query = new URLSearchParams(call[2]!.split('?')[1]);
        return [query.get('actor'), query.get('status')];
      }),
    ).toEqual([
      ['queue-bot[bot]', 'failure'],
      ['queue-bot[bot]', 'cancelled'],
    ]);
    // A listing that cannot be read is not an empty one.
    expect(github(() => undefined).signals!()).toBeNull();
  });

  test('a push run names what failed every try: the log line and the report, not a pass on retry', () => {
    const source = github(
      failedRun(2, {
        logged: [unit, { ...boards, test: boards.title }],
        reported: {
          tests: [
            { ...share, outcome: 'failed' },
            { ...boards, outcome: 'flaky' },
          ],
        },
      }),
    );
    expect(source.signal!(runOf(2))).toMatchObject({
      source: 'push',
      verdict: 'red',
      tests: [{ ...unit, title: '' }, share],
    });
    // Without a report, the log line names them all.
    const logged = github(
      failedRun(2, { logged: [unit, { ...boards, test: boards.title }] }),
    );
    expect(logged.signal!(runOf(2))!.tests).toEqual([
      { ...unit, title: '' },
      boards,
    ]);
    // A passed push run reads only its jobs, to know which lanes passed.
    const calls: string[][] = [];
    expect(
      github(failedRun(3, { logged: [] }), calls).signal!(
        runOf(3, { conclusion: 'success' }),
      ),
    ).toMatchObject({
      verdict: 'green',
      tests: [],
      passedJobs: ['Push failure list'],
    });
    expect(calls.map((call) => call[2])).toEqual([
      'repos/o/r/actions/runs/3/jobs?filter=latest&per_page=100&page=1',
    ]);
    // A run the Actions budget stopped names nothing.
    const stopped = healthGitHub(
      (_, args) =>
        failedRun(2, { logged: [unit] })(args) ?? {
          code: 1,
          stdout: '',
          stderr: '',
        },
      project,
      config,
      new Date(now),
      () => ({ verdict: 'budget', blocked: { budget: iso(start) } }),
    );
    expect(stopped.signal!(runOf(2))).toMatchObject({
      verdict: 'skip',
      tests: [],
    });
    // The failed jobs of a red one, without its evidence job.
    expect(
      github(failedRun(2, { logged: [unit] })).signal!(runOf(2)),
    ).toMatchObject({
      verdict: 'red',
      failedJobs: ['Web tests'],
      passedJobs: ['Push failure list'],
    });
  });

  test('a retry still coming, an older attempt, an unread log or no evidence job count nothing yet', () => {
    const retrying = {
      runId: 2,
      sha: sha(2),
      attempt: 1,
      partial: false,
      missingShards: [],
      infraJobs: [],
      retrying: true,
      tests: [{ ...share, outcome: 'failed' }],
    };
    expect(
      github(failedRun(2, { logged: [], reported: retrying })).signal!(
        runOf(2, { updated: iso(now - HOUR / 2) }),
      ),
    ).toMatchObject({ verdict: 'skip', unread: true });
    // Once the retry is overdue, the attempt counts.
    expect(
      github(failedRun(2, { logged: [], reported: retrying })).signal!(
        runOf(2, { updated: iso(now - 2 * HOUR) }),
      ),
    ).toMatchObject({ verdict: 'red', tests: [share] });
    // A report of an earlier attempt says nothing of this one.
    expect(
      github(
        failedRun(2, {
          logged: [unit],
          reported: { ...retrying, retrying: false, attempt: 1 },
          jobAttempt: 2,
        }),
      ).signal!(runOf(2, { attempt: 2 })),
    ).toMatchObject({ verdict: 'red', tests: [{ ...unit, title: '' }] });
    expect(
      github(failedRun(2, { logged: [unit], jobAttempt: 1 })).signal!(
        runOf(2, { attempt: 2 }),
      ),
    ).toMatchObject({ verdict: 'skip', tests: [] });
    expect(
      github(failedRun(2, { logged: [unit], logCode: 1 })).signal!(runOf(2)),
    ).toMatchObject({ verdict: 'skip', unread: true });
    expect(
      github(failedRun(2, { logged: [unit], logCode: 1 })).signal!(
        runOf(2, { updated: iso(now - 25 * HOUR) }),
      ),
    ).toEqual(expect.not.objectContaining({ unread: true }));
    expect(
      github(
        failedRun(2, { logged: [unit], job: 'Full-run criterion coverage' }),
      ).signal!(runOf(2)),
    ).toMatchObject({ verdict: 'skip', tests: [] });
  });

  test('a failed draft warns about missing evidence until a valid empty list is logged', () => {
    const root = testTempDir('source-warnings-');
    const check = (
      answer: (args: string[]) => RunResult | undefined,
      conclusion = 'failure',
    ) => {
      const run = runOf(6, { source: 'queue', conclusion });
      const record = github(answer).signal!(run);
      writeFileSync(
        join(root, 'main-health.json'),
        JSON.stringify({ records: [], reasons: [], signals: [record] }),
      );
      return signalWarnings(root, new Date(now), config.sources);
    };
    const list = failedRun(6, { logged: [], job: 'Queue failure list' });
    expect(check(failedRun(6, { logged: [] })).join()).toContain('missing');
    expect(
      check((args) =>
        args[1]?.includes('/jobs/91/logs') ? ok('done') : list(args),
      ).join(),
    ).toContain('MAIN_SAFETY_SPECS');
    expect(
      check((args) =>
        args[1]?.includes('/runs/6/jobs')
          ? ok({
              total_count: 1,
              jobs: [
                {
                  id: 91,
                  name: 'Queue failure list',
                  conclusion: 'skipped',
                  run_attempt: 1,
                },
              ],
            })
          : list(args),
      ).join(),
    ).toContain('skipped');
    expect(
      check(
        failedRun(6, {
          logged: [{ ...unit, project: 'invalid' }],
          job: 'Queue failure list',
        }),
      ).join(),
    ).toContain('no recognized tests');
    expect(check(failedRun(6, { logged: [] }), 'cancelled').join()).toContain(
      'missing',
    );
    for (const jobs of [
      [],
      [
        {
          id: 91,
          name: 'Queue failure list',
          conclusion: 'skipped',
          run_attempt: 1,
        },
        { id: 90, name: 'Web tests', conclusion: 'cancelled', run_attempt: 1 },
        { id: 92, name: 'CI result', conclusion: 'failure', run_attempt: 1 },
        { id: 93, name: 'train-watch', conclusion: 'failure', run_attempt: 1 },
      ],
    ]) {
      expect(
        check(
          (args) =>
            args[1]?.includes('/runs/6/jobs')
              ? ok({ total_count: jobs.length, jobs })
              : list(args),
          'cancelled',
        ),
      ).toEqual([]);
    }
    expect(check(list)).toEqual([]);
  });

  test('a unit failure logged on two unrelated drafts turns main red', () => {
    const h = harness();
    h.setAreas(
      readTestAreas(OPS_HOOKS.testAreas!, {
        product: PRODUCT_DIR,
        productCommit: PRODUCT_CONFIG_COMMIT,
      }),
    );
    h.run(1, 0);
    for (const id of [6, 7]) {
      const list = failedRun(id, {
        logged: [{ ...unit, test: 'adds' }],
        job: 'Queue failure list',
      });
      const api = github((args) => {
        if (args[1] === `repos/o/r/pulls/${1000 + id}`)
          return ok({
            number: 1000 + id,
            title: `merge queue: checking #${id} on main`,
            user: { login: 'queue-bot[bot]' },
            head: { ref: `queue/draft/main/${id}`, sha: sha(id) },
            base: { ref: 'main' },
            changed_files: 1,
          });
        if (args[1]?.includes('/files?'))
          return ok([{ filename: `services/api/${id}.ts` }]);
        return list(args);
      });
      const record = api.signal!(
        runOf(id, {
          source: 'queue',
          draft: 1000 + id,
          created: iso(start + (id - 4) * HOUR),
        }),
      )!;
      expect(record.tests).toEqual([{ ...unit, title: 'adds' }]);
      h.signals.set(id, record);
      expect(h.tick(id - 3).status).toBe(id === 6 ? 'green' : 'red');
    }
    expect(readHealth(h.root)?.failing).toMatchObject([
      { ...unit, runs: [6, 7] },
    ]);
  });

  test('a queue draft names its pull requests and its changed paths', () => {
    const title =
      'merge queue: checking #12 + #13 together on main, stacked on #11';
    const pulls = (more: Record<string, unknown> = {}) => ({
      number: 1006,
      title,
      user: { login: 'queue-bot[bot]' },
      head: { ref: 'queue/draft/main/6', sha: sha(6) },
      base: { ref: 'main' },
      changed_files: 3,
      ...more,
    });
    const answers =
      (pull: object, files: object[][]) =>
      (args: string[]): RunResult | undefined => {
        if (args[1] === 'repos/o/r/pulls/1006') return ok(pull);
        if (args[1]?.startsWith('repos/o/r/pulls/1006/files')) return ok(files);
        if (
          args[1] ===
          `repos/o/r/pulls?state=all&head=o%3Aqueue%2Fdraft%2Fmain%2F6`
        )
          return ok([
            { number: 1005, head: { sha: sha(5) } },
            { number: 1006, head: { sha: sha(6) } },
          ]);
        return failedRun(6, {
          logged: [{ ...boards, test: boards.title }],
          job: 'Queue failure list',
        })(args);
      };
    const files = [
      [{ filename: 'services/a.ts' }, { filename: 'src/sharing/b.ts' }],
      [{ filename: 'docs/c.md', previous_filename: 'docs/old.md' }],
    ];
    const draft = runOf(6, {
      source: 'queue',
      branch: 'queue/draft/main/6',
      draft: 1006,
    });
    expect(github(answers(pulls(), files)).signal!(draft)).toMatchObject({
      source: 'queue',
      verdict: 'red',
      draft: 1006,
      tests: [boards],
      pulls: [{ number: 11 }, { number: 12 }, { number: 13 }],
      files: ['docs/c.md', 'docs/old.md', 'services/a.ts', 'src/sharing/b.ts'],
    });
    // A cancelled draft carries its failure list too; a cancelled push run does not.
    expect(
      github(answers(pulls(), files)).signal!({
        ...draft,
        conclusion: 'cancelled',
      }),
    ).toMatchObject({ verdict: 'red', tests: [boards] });
    expect(
      github(answers(pulls(), files)).signal!(
        runOf(6, { conclusion: 'cancelled' }),
      ),
    ).toMatchObject({ verdict: 'skip', tests: [] });
    // A closed draft's run names no pull request: its branch finds it.
    expect(
      github(answers(pulls(), files)).signal!({ ...draft, draft: undefined }),
    ).toMatchObject({ draft: 1006, verdict: 'red' });
    expect(
      github(answers(pulls(), files)).signal!({
        ...draft,
        draft: undefined,
        branch: 'feature/x',
      }),
    ).toMatchObject({ verdict: 'skip', tests: [] });
    // A draft that moved on, or a list cut short, has no paths to compare.
    expect(
      github(
        answers(
          pulls({ head: { ref: 'queue/draft/main/6', sha: sha(7) } }),
          files,
        ),
      ).signal!(draft)!.files,
    ).toBeNull();
    expect(
      github(answers(pulls({ changed_files: 4 }), files)).signal!(draft)!.files,
    ).toBeNull();
    // A draft against another base is not one of this queue's.
    expect(
      github(answers(pulls({ base: { ref: 'other' } }), files)).signal!(draft),
    ).toMatchObject({ verdict: 'skip', tests: [] });
    // The body's build order and the pull requests queued ahead count too.
    expect(
      github(
        answers(
          pulls({
            body: '2. [#14](https://github.com/o/r/pull/14) + [#12](https://github.com/o/r/pull/12), the pull requests of this batch\n\n### Queued ahead of this batch\n\n- [#10](https://github.com/o/r/pull/10)\n',
          }),
          files,
        ),
      ).signal!(draft)!.pulls,
    ).toEqual([10, 11, 12, 13, 14].map((number) => ({ number })));
    // A pull request someone else opened on such a branch is not a draft.
    expect(
      github(answers(pulls({ user: { login: 'someone' } }), files)).signal!(
        draft,
      ),
    ).toMatchObject({ verdict: 'skip', tests: [] });
  });
});

describe('the factory command line', () => {
  const cli = resolve(import.meta.dirname, '../factory.ts');
  // A GitHub with two red safety nets on two commits that fail six tests.
  const fakeGh = `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').appendFileSync(process.env.GH_LOG, JSON.stringify(args) + '\\n');
const path = args[1] ?? '';
const run = (id, hours) => ({
  id,
  event: 'workflow_dispatch',
  display_title: 'Main CI safety net',
  path: '.github/workflows/ci.yml',
  head_branch: 'main',
  head_sha: String(id).repeat(40).slice(0, 40),
  status: 'completed',
  conclusion: 'failure',
  created_at: new Date(Date.now() - hours * 3600000).toISOString(),
  updated_at: new Date(Date.now() - (hours - 1) * 3600000).toISOString(),
});
const out = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
if (path.includes('event=workflow_dispatch')) out({ workflow_runs: [run(8, 3), run(7, 6)] });
else if (path.includes('event=schedule')) out({ workflow_runs: [] });
else if (path.includes('/jobs?')) out({ total_count: 1, jobs: [{ id: 70, name: 'Full-run criterion coverage', conclusion: 'success', steps: [] }] });
else if (path.endsWith('/logs')) out('2026-12-16T01:00:00Z MAIN_SAFETY_SPECS []');
else if (path.includes('/artifacts?')) out({ artifacts: [{ name: 'full-run-test-report', expired: false, size_in_bytes: 300 }] });
else if (args[0] === 'run') require('node:fs').writeFileSync(args[args.indexOf('-D') + 1] + '/full-run-tests.json', JSON.stringify({ tests: ${JSON.stringify(six.map((test) => ({ ...test, outcome: 'failed' })))} }));
else if (args[0] === 'issue') out([]);
else if (args.includes('POST') || args.includes('PATCH') || args.includes('-X')) out({ number: 31 });
else process.exit(1);
`;

  function factory(gh = fakeGh, more: Record<string, unknown> = {}) {
    const home = testTempDir('main-health-cli-');
    const product = join(home, 'product');
    mkdirSync(product);
    exampleProjectCheckout(product, (settings) => {
      settings.mainHealth = {
        evidenceJob: 'Full-run criterion coverage',
        checkSteps: ['Check production bundle budgets'],
        exemptWaves: ['factory'],
        standingLabels: ['role:lead'],
        ...more,
      };
    });
    const bin = join(home, 'bin');
    mkdirSync(bin);
    for (const [name, body] of [
      ['gh', gh],
      ['paseo', '#!/bin/sh\necho "[]"\n'],
      ['launchctl', '#!/bin/sh\nexit 1\n'],
    ] as const) {
      standIn(join(bin, name), body);
    }
    const env = {
      PATH: bin + delimiter + process.env.PATH,
      HOME: home,
      TMPDIR: process.env.TMPDIR,
      VITEST: '1',
      FACTORY_HOME: home,
      FACTORY_DATA: home,
      FACTORY_PRODUCT_DIR: product,
      GH_LOG: join(home, 'gh.log'),
    };
    return {
      home,
      run: (...args: string[]) =>
        spawnSync(
          process.execPath,
          ['--experimental-strip-types', cli, ...args],
          { encoding: 'utf8', env, timeout: 25_000 },
        ),
    };
  }

  test('status reports the failed evidence job and source from the watch snapshot', () => {
    const f = factory(fakeGh, {
      sources: { queue: { evidenceJob: 'Draft evidence' } },
    });
    const signal = {
      source: 'queue',
      id: 123,
      created: new Date().toISOString(),
      conclusion: 'failure',
      evidence: { job: 'Draft evidence', result: 'no marker' },
    };
    writeFileSync(
      join(f.home, 'main-health.json'),
      JSON.stringify({ records: [], reasons: [], signals: [signal] }),
    );
    const status = f.run('status');
    expect(status.status).toBe(0);
    expect(status.stdout).toContain(
      'mainHealth.sources.queue.evidenceJob "Draft evidence" logged no valid MAIN_SAFETY_SPECS line in run 123',
    );
    expect(status.stdout).toContain('mainHealth.sources.push.evidenceJob');
  });

  test('the watch tick records the red, and status and the watch report it', () => {
    const f = factory();
    const tick = f.run('watch', '--push', '--notify', '--only', 'routed');
    expect(tick.stdout + tick.stderr).toContain('Main health is red');
    expect(readHealth(f.home)).toMatchObject({
      status: 'red',
      standing: { number: 31, open: true },
    });
    expect(
      current(healthPaths(f.home)).subjects[HEALTH_SUBJECT]?.fields,
    ).toEqual(
      expect.objectContaining({
        paused: true,
        pause_scope: {
          affected: ['area:web', 'epic:web'],
          known: ['area:web', 'epic:service', 'epic:sharing', 'epic:web'],
        },
      }),
    );

    const status = f.run('status');
    expect(status.stdout).toContain(
      'Main health: red; no green full run in the last 6 h; new product task starts are paused in affected areas (6 tests failed in full runs on 2 or more commits; 6 distinct tests failed outside quarantine); issue #31',
    );
  });

  test('a project that declares its push failure list gets a main-red test from a push run, with the full run held', () => {
    // The last full run passed 30 hours ago and none has run since; the
    // latest push to main failed one test on both tries.
    const pushGh = `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').appendFileSync(process.env.GH_LOG, JSON.stringify(args) + '\\n');
const path = args[1] ?? '';
const at = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
const run = (id, event, title, conclusion, hours) => ({
  id,
  run_attempt: 1,
  event,
  display_title: title,
  path: '.github/workflows/ci.yml',
  head_branch: 'main',
  head_sha: String(id).repeat(40).slice(0, 40),
  status: 'completed',
  conclusion,
  created_at: at(hours),
  updated_at: at(hours - 1),
});
const out = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
if (path.includes('event=workflow_dispatch')) out({ workflow_runs: [run(7, 'workflow_dispatch', 'Main CI safety net', 'success', 31)] });
else if (path.includes('event=schedule')) out({ workflow_runs: [] });
else if (path.includes('event=push')) out({ workflow_runs: [run(9, 'push', 'A landing', 'failure', 3)] });
else if (path.includes('runs/7/jobs?')) out({ total_count: 1, jobs: [{ id: 70, name: 'Full-run criterion coverage', conclusion: 'success', run_attempt: 1, steps: [] }] });
else if (path.includes('runs/9/jobs?')) out({ total_count: 1, jobs: [{ id: 90, name: 'Push failure list', conclusion: 'success', run_attempt: 1, steps: [] }] });
else if (path.endsWith('jobs/90/logs')) out('2026-12-16T01:00:00Z MAIN_SAFETY_SPECS ' + JSON.stringify([${JSON.stringify(reportedOf(boards))}]));
else if (path.endsWith('/logs')) out('2026-12-16T01:00:00Z MAIN_SAFETY_SPECS []');
else if (path.includes('/artifacts?')) out({ artifacts: [] });
else if (args[0] === 'issue') out([]);
else if (args.includes('POST') || args.includes('PATCH') || args.includes('-X')) out({ number: 31 });
else process.exit(1);
`;
    const f = factory(pushGh, {
      sources: { push: { evidenceJob: 'Push failure list' } },
    });
    const tick = f.run('watch', '--push', '--notify', '--only', 'routed');
    expect(tick.stdout + tick.stderr).toContain(
      'Main health is red: no green full run for 24 h or more; 1 test failed every try on a main push run.',
    );
    expect(readHealth(f.home)).toMatchObject({
      status: 'red',
      failing: [
        {
          ...boards,
          runs: [9],
          evidence: [
            { source: 'push', run: 9, attempt: 1, sha: '9'.repeat(40) },
          ],
        },
      ],
      standing: { number: 31, open: true },
    });
    expect(readHealth(f.home)!.standing!.body).toContain(
      '`apps/web/e2e/local/boards.spec.ts › boards › opens a board` | push [9]',
    );
  });

  test('status names infrastructure jobs ignored in the latest run', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [boards], {
      whole: true,
      unreadJobs: [],
      infraJobs: ['shard 2', 'shard 5'],
    });
    h.setQuarantine([
      { file: boards.file, project: boards.project, expires: '2026-12-20' },
    ]);
    const state = h.tick(4);
    const f = factory();
    writeFileSync(join(f.home, 'main-health.json'), JSON.stringify(state));
    const status = f.run('status');
    expect(status.stdout).toContain(
      'run 2: ignored as infra: `shard 2`, `shard 5`',
    );
  });
});

const healthPaths = (root: string) => ({
  root,
  log: join(root, 'events.jsonl'),
  lock: join(root, 'events.lock'),
  state: join(root, 'state.json'),
});

describe('a full-run report the project keeps (issue 40)', () => {
  const project = {
    repo: 'o/r',
    base: 'main',
    workflow: 'ci.yml',
    checkout: '/nowhere',
    flakyLabels: ['flaky'],
    bugLabel: 'bug',
    mainRedLabel: 'main-red',
    standingLabels: ['role:lead'],
  };
  const config: HealthConfig = {
    evidenceJob: 'Full-run criterion coverage',
    checkSteps: ['Check production bundle budgets'],
    testSteps: ['Run Web tests'],
  };
  const full: FullRun = {
    id: 7,
    kind: 'release',
    sha: sha(7),
    created: iso(start + 10 * HOUR),
    updated: iso(start + 12 * HOUR),
    conclusion: 'failure',
  };
  const ok = (stdout: unknown): RunResult => ({
    code: 0,
    stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
    stderr: '',
  });
  const evidence = {
    id: 70,
    name: 'Full-run criterion coverage',
    conclusion: 'success',
    run_attempt: 1,
  };
  const suiteJob = {
    id: 71,
    name: 'checks-web',
    conclusion: 'failure',
    run_attempt: 1,
    steps: [{ name: 'Run Web tests (shard 1 of 3)', conclusion: 'failure' }],
  };
  // The job whose report upload failed: the report the project keeps marks
  // it infrastructure.
  const lost = {
    id: 72,
    name: 'shard 2',
    conclusion: 'failure',
    run_attempt: 1,
    steps: [{ name: 'Upload reports', conclusion: 'failure' }],
  };
  const failedJobs = [evidence, suiteJob, lost];
  const passedJobs = [
    evidence,
    { ...suiteJob, conclusion: 'success', steps: [] },
  ];
  const marker = `${TESTS_MARKER} ${JSON.stringify([reportedOf(boards)])}`;
  const report = JSON.stringify({
    runId: full.id,
    sha: full.sha,
    attempt: 1,
    tests: [{ ...boards, outcome: 'failed' }],
    partial: true,
    missingShards: [lost.name],
    infraJobs: [{ job: lost.name, step: 'Upload reports', attempt: 1 }],
    retrying: false,
  });
  const exampleCheckout = {
    product: PRODUCT_DIR,
    productCommit: PRODUCT_CONFIG_COMMIT,
  };

  /**
   * One full run read as the watch tick reads it, with the example project's
   * reader over a store holding `stored` (none when undefined) and an artifact
   * holding `artifact` (absent when undefined). `reader: false` declares none.
   */
  function recorded({
    stored,
    artifact,
    reader = true,
    jobs = failedJobs,
    run = full,
    artifactFails,
  }: {
    stored?: string;
    artifact?: string;
    reader?: boolean;
    jobs?: object[];
    run?: FullRun;
    artifactFails?: 'list' | 'download';
  }) {
    const store = testTempDir('full-run-reports-');
    if (stored !== undefined)
      writeFileSync(join(store, `${run.id}.json`), stored);
    const calls: string[][] = [];
    const source = healthGitHub(
      (command, args) => {
        calls.push([command, ...args]);
        if (args[1]!.includes(`/runs/${run.id}/artifacts`))
          return artifactFails === 'list'
            ? { code: 1, stdout: '', stderr: 'HTTP 502' }
            : ok({
                artifacts:
                  artifact === undefined
                    ? []
                    : [
                        {
                          name: 'full-run-test-report',
                          expired: false,
                          size_in_bytes: artifact.length,
                        },
                      ],
              });
        if (args[0] === 'run' && args[1] === 'download') {
          if (artifactFails === 'download')
            return { code: 1, stdout: '', stderr: 'HTTP 502' };
          writeFileSync(
            join(args[args.indexOf('-D') + 1]!, 'full-run-tests.json'),
            artifact!,
          );
          return ok('');
        }
        if (args[1]!.includes(`/runs/${run.id}/jobs`))
          return ok({ jobs, total_count: jobs.length });
        if (args[1]!.endsWith('/jobs/70/logs')) return ok(marker);
        return { code: 1, stdout: '', stderr: 'unexpected' };
      },
      project,
      config,
      new Date(start + 13 * HOUR),
      undefined,
      reader
        ? fullRunReader(OPS_HOOKS.fullRunReport!, exampleCheckout, {
            env: { SHOP_REPORT_STORE: store },
          })
        : undefined,
    );
    const record = source.record(run)!;
    const artifactReads = calls.filter(
      (call) =>
        call.some((arg) => arg.includes('/artifacts')) ||
        (call[1] === 'run' && call[2] === 'download'),
    );
    return { record, artifactReads };
  }

  /** Health after a green run and then the recorded one. */
  function healthAfter(record: RunRecord) {
    const h = harness();
    h.run(1, 0);
    h.runs.set(record.id, record);
    const state = h.tick(13);
    return { h, state };
  }

  test('the example project declares the reader', () => {
    expect(OPS_HOOKS.fullRunReport).toEqual({
      id: 'full-run-report',
      source: 'product',
      entrypoint: 'scripts/ops/full-run-report.mjs',
    });
  });

  test('the reader gives the report: its infra job is explained and no artifact is read', () => {
    const { record, artifactReads } = recorded({ stored: report });
    expect(record).toMatchObject({
      verdict: 'red',
      tests: [boards],
      whole: true,
      unreadJobs: [],
      infraJobs: [lost.name],
    });
    expect(record).not.toHaveProperty('reportUnreadable');
    expect(artifactReads).toEqual([]);
    const { h, state } = healthAfter(record);
    expect(state.reasons.filter((r) => r.startsWith('coverage gap'))).toEqual(
      [],
    );
    expect(h.events().map((event) => event.fields.paused)).not.toContain(true);
  });

  test('without a reader the same run whose artifact upload failed is a coverage gap that pauses starts', () => {
    const { record } = recorded({ stored: report, reader: false });
    expect(record).toMatchObject({
      verdict: 'red',
      whole: false,
      unreadJobs: [lost.name],
    });
    const { h, state } = healthAfter(record);
    expect(state.reasons).toContain('coverage gap: 1 unread job');
    expect(h.events().map((event) => event.fields.paused)).toContain(true);
  });

  test('a reader that fails falls back to the artifact', () => {
    for (const stored of [undefined, 'not json']) {
      const { record, artifactReads } = recorded({ stored, artifact: report });
      expect(record).toMatchObject({
        verdict: 'red',
        tests: [boards],
        whole: true,
        unreadJobs: [],
        infraJobs: [lost.name],
      });
      expect(record).not.toHaveProperty('reportUnreadable');
      expect(artifactReads.length).toBe(2);
    }
  });

  test('when neither source gives it, the run is report unreadable, with no coverage gap and no start pause', () => {
    const { record } = recorded({});
    expect(record).toMatchObject({
      verdict: 'red',
      tests: [boards],
      whole: false,
      unread: true,
      reportUnreadable: 'reader exited 1; artifact absent',
    });
    const { h, state } = healthAfter(record);
    expect(state.status).toBe('red');
    expect(state.reasons).toEqual(['report unreadable: 1 full run']);
    expect(state.pause).toBeUndefined();
    expect(h.events().map((event) => event.fields.paused)).not.toContain(true);
    expect(h.standing()?.body).toContain(
      '### Unreadable reports\n\n- [7](https://github.com/o/r/actions/runs/7): `reader exited 1; artifact absent`',
    );
    expect(h.standing()?.body).not.toContain('### Unexplained coverage');
    const line = mainHealthLine(h.root, new Date(start + 13 * HOUR));
    expect(line).toContain(
      'run 7: report unreadable (`reader exited 1; artifact absent`)',
    );
    expect(line).toContain('new product task starts are not paused');
  });

  test('a malformed reader output is unreadable, with the reason', () => {
    for (const [stored, reason] of [
      ['not json', 'reader output malformed; artifact absent'],
      ['{"tests": "none"}', 'reader output malformed; artifact absent'],
      ['x'.repeat(2_000_001), 'reader output too large; artifact absent'],
    ] as const)
      expect(recorded({ stored }).record).toMatchObject({
        verdict: 'red',
        whole: false,
        reportUnreadable: reason,
      });
    // A malformed artifact as well says so for both.
    expect(
      recorded({ stored: 'not json', artifact: 'not json' }).record
        .reportUnreadable,
    ).toBe('reader output malformed; artifact malformed');
  });

  test("a reader's report of another attempt or run gives way to the artifact", () => {
    // A failed-jobs rerun: the store still holds attempt 1's report, and the
    // artifact is attempt 2's.
    const rerun: FullRun = { ...full, attempt: 2 };
    const jobs = failedJobs.map((job) => ({ ...job, run_attempt: 2 }));
    const current = JSON.stringify({
      ...JSON.parse(report),
      attempt: 2,
      infraJobs: [{ job: lost.name, step: 'Upload reports', attempt: 2 }],
    });
    const { record, artifactReads } = recorded({
      run: rerun,
      jobs,
      stored: report,
      artifact: current,
    });
    expect(record).toMatchObject({
      verdict: 'red',
      tests: [boards],
      whole: true,
      unreadJobs: [],
      infraJobs: [lost.name],
    });
    expect(record).not.toHaveProperty('reportUnreadable');
    expect(artifactReads.length).toBe(2);
    expect(
      recorded({ run: rerun, jobs, stored: report }).record.reportUnreadable,
    ).toBe('reader report for another run or attempt; artifact absent');
    // Another run's report, or another commit's, is not this run's either.
    for (const other of [{ runId: 8 }, { sha: sha(8) }])
      expect(
        recorded({
          stored: JSON.stringify({ ...JSON.parse(report), ...other }),
        }).record.reportUnreadable,
      ).toBe('reader report for another run or attempt; artifact absent');
    // A legacy report of an earlier attempt, or with malformed new fields.
    expect(
      recorded({
        run: rerun,
        jobs,
        stored: JSON.stringify({ attempt: 1, tests: [] }),
      }).record.reportUnreadable,
    ).toBe('reader report for another run or attempt; artifact absent');
    expect(
      recorded({
        stored: JSON.stringify({ ...JSON.parse(report), partial: 'yes' }),
      }).record.reportUnreadable,
    ).toBe('reader report for another run or attempt; artifact absent');
  });

  test('an artifact GitHub cannot list or download beside a failing reader is unreadable, read again', () => {
    for (const [artifactFails, reason] of [
      ['list', 'reader exited 1; artifact list unreadable'],
      ['download', 'reader exited 1; artifact download failed'],
    ] as const)
      expect(
        recorded({ artifact: report, artifactFails }).record,
      ).toMatchObject({
        verdict: 'red',
        unread: true,
        reportUnreadable: reason,
      });
  });

  test('main push runs and queue drafts never run the reader', () => {
    let reads = 0;
    const source = healthGitHub(
      (_command, args) => {
        if (args[1]!.includes('/runs/7/artifacts'))
          return ok({ artifacts: [] });
        if (args[1]!.includes('/runs/7/jobs'))
          return ok({ jobs: failedJobs, total_count: failedJobs.length });
        if (args[1]!.endsWith('/jobs/70/logs')) return ok(marker);
        return { code: 1, stdout: '', stderr: 'unexpected' };
      },
      project,
      { ...config, sources: { push: { evidenceJob: evidence.name } } },
      new Date(start + 13 * HOUR),
      undefined,
      () => {
        reads++;
        return { text: report };
      },
    );
    expect(
      source.signal!({
        source: 'push',
        id: 7,
        attempt: 1,
        sha: sha(7),
        created: full.created,
        updated: full.updated,
        conclusion: 'failure',
      }),
    ).toMatchObject({ verdict: 'red', tests: [boards] });
    expect(reads).toBe(0);
  });

  test('only the unreadable run of a streak leaves the coverage gaps', () => {
    const h = harness();
    h.run(1, 0);
    h.red(2, 3, [], {
      whole: false,
      unreadJobs: ['shard 4'],
    });
    h.red(3, 5, [], {
      whole: false,
      unreadJobs: ['shard 5'],
      reportUnreadable: 'reader exited 1; artifact absent',
    });
    const state = h.tick(6);
    expect(state.reasons).toEqual([
      'coverage gap: 1 unread job',
      'report unreadable: 1 full run',
    ]);
    expect(state.pause?.unreadJobs).toBe(1);
    expect(h.events().map((event) => event.fields.paused)).toContain(true);
    expect(h.standing()?.body).toContain('`shard 4`');
    expect(h.standing()?.body).not.toContain('`shard 5`');
  });

  test('a successful run that neither source gives neither clears nor holds a red', () => {
    const success = { ...full, conclusion: 'success' };
    const { record } = recorded({ jobs: passedJobs, run: success });
    expect(record).toMatchObject({
      verdict: 'skip',
      unread: true,
      reportUnreadable: 'reader exited 1; artifact absent',
    });
    // One that gives a report of no failure is green.
    expect(
      recorded({
        jobs: passedJobs,
        run: success,
        stored: JSON.stringify({ tests: [] }),
      }).record.verdict,
    ).toBe('green');
    // A day on it is no longer read again.
    const old = {
      ...success,
      created: iso(start - 30 * HOUR),
      updated: iso(start - 28 * HOUR),
    };
    expect(recorded({ jobs: passedJobs, run: old }).record).not.toHaveProperty(
      'unread',
    );
  });

  describe('the reader of one tick', () => {
    const hook = OPS_HOOKS.fullRunReport!;
    const answer = (
      result: Partial<ReturnType<typeof runOpsHook>>,
    ): ReturnType<typeof runOpsHook> => ({ code: 0, stdout: '', ...result });

    test('runs the hook with the run ID alone and the given environment', () => {
      const calls: unknown[][] = [];
      const read = fullRunReader(hook, exampleCheckout, {
        env: { STORE: '/s' },
        factoryHome: '/home',
        run: (...args) => {
          calls.push(args);
          return answer({ stdout: '{}' });
        },
      });
      expect(read(42)).toEqual({ text: '{}' });
      expect(calls).toEqual([
        [
          hook,
          exampleCheckout,
          ['42'],
          {
            env: { STORE: '/s' },
            timeoutMs: READER_TIMEOUT_MS,
            captureStderr: true,
            factoryHome: '/home',
          },
        ],
      ]);
      for (const id of [0, -1, 1.5, Number.NaN])
        expect(read(id)).toEqual({ reason: 'not run for an invalid run ID' });
      expect(calls.length).toBe(1);
    });

    test('says why in fixed words, never with the hook output', () => {
      const cases: [ReturnType<typeof runOpsHook> | Error, string][] = [
        [answer({ code: 4, stdout: 'secret' }), 'exited 4'],
        [answer({ code: 1, signal: 'SIGKILL' }), 'stopped by a signal'],
        [answer({ code: 1, spawnError: 'ENOBUFS' }), 'output too large'],
        [answer({ code: 1, spawnError: 'ENOENT' }), 'could not start'],
        [answer({ stdout: 'x'.repeat(2_000_001) }), 'output too large'],
        [new OpsHookRefusal('dirty'), 'refused (dirty)'],
        [new Error('boom'), 'could not start'],
      ];
      for (const [result, reason] of cases) {
        const read = fullRunReader(hook, exampleCheckout, {
          run: () => {
            if (result instanceof Error) throw result;
            return result;
          },
        });
        expect(read(7)).toEqual({ reason });
      }
    });

    test('stops for the tick after a timeout', () => {
      let runs = 0;
      const read = fullRunReader(hook, exampleCheckout, {
        run: () => {
          runs++;
          return answer({
            code: 1,
            signal: 'SIGTERM',
            spawnError: 'ETIMEDOUT',
          });
        },
      });
      expect(read(7)).toEqual({ reason: 'timed out' });
      expect(read(8)).toEqual({
        reason: 'not run: it timed out earlier this tick',
      });
      expect(runs).toBe(1);
    });

    test('shares the tick time between its runs', () => {
      let at = 0;
      const limits: number[] = [];
      const read = fullRunReader(hook, exampleCheckout, {
        clock: () => at,
        run: (_hook, _checkout, _args, options) => {
          limits.push(options!.timeoutMs!);
          at += 15_000;
          return answer({ stdout: '{}' });
        },
      });
      expect([read(1), read(2), read(3)]).toEqual([
        { text: '{}' },
        { text: '{}' },
        { text: '{}' },
      ]);
      expect(read(4)).toEqual({
        reason: 'not run: the tick reader time is spent',
      });
      expect(limits).toEqual([
        READER_TIMEOUT_MS,
        READER_TIMEOUT_MS,
        READER_TICK_MS - 30_000,
      ]);
    });

    test('a run the tick time cut short says so, not that the hook timed out', () => {
      let at = 0;
      const read = fullRunReader(hook, exampleCheckout, {
        clock: () => at,
        run: (_hook, _checkout, _args, options) => {
          const cut = options!.timeoutMs! < READER_TIMEOUT_MS;
          at += cut ? options!.timeoutMs! : 15_000;
          return cut
            ? answer({ code: 1, signal: 'SIGTERM', spawnError: 'ETIMEDOUT' })
            : answer({ stdout: '{}' });
        },
      });
      expect([read(1), read(2)]).toEqual([{ text: '{}' }, { text: '{}' }]);
      expect(read(3)).toEqual({
        reason: 'stopped: the tick reader time is spent',
      });
      expect(read(4)).toEqual({
        reason: 'not run: the tick reader time is spent',
      });
    });
  });
});
