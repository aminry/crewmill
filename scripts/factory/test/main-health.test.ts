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
import { testTempDir } from '../../testing/temp-dir.ts';
import { BUILDER_SEATS } from '../builders.ts';
import { issueFacts } from '../collectors/backlog.ts';
import { emptyState, type FactoryState, type SubjectState } from '../fold.ts';
import {
  failedTests,
  healthGitHub,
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
} from '../main-health.ts';
import type { Runner, RunResult } from '../runner.ts';
import { current } from '../state.ts';
import { slotIssues, startsPaused, startsWhileRed } from '../task-runner.ts';
import { notifyRoutes } from '../watch-notify.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';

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
  let quarantine: Quarantined[] = [];
  const issues: OpenIssue[] = [];
  let standing: {
    number: number;
    open: boolean;
    body: string;
  } | null = null;
  const writes: string[] = [];
  const github: HealthGitHub = {
    runs: () =>
      [...runs.values()].map(
        ({ id, kind, sha, created, updated, conclusion }) => ({
          id,
          kind,
          sha,
          created,
          updated,
          conclusion,
        }),
      ),
    record: (run: FullRun) => runs.get(run.id)!,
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
    comment: (number) => {
      writes.push(`comment #${number}`);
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
  const tickWith = (hours: number, out: (line: string) => void) => {
    now = start + hours * HOUR;
    mainHealthTick({ paths, now: new Date(now), github, labels, out });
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
    github,
    run,
    red,
    tick,
    tickWith,
    events,
    standing: () => standing,
    setQuarantine: (list: Quarantined[]) => (quarantine = list),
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
    expect(second.status).toBe('green');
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
    h.red(2, 3, [boards]);
    h.red(3, 7, [boards]);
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
      'Main health: red; 30 h since the last green full run; new product task starts are paused (1 test failed in full runs on 2 or more commits; no green full run for 24 h or more); issue #900',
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
                    labels: { team: 'acme', role: 'lead' },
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
    h.tick(25);
    expect(current(h.paths).subjects[HEALTH_SUBJECT]?.fields.paused).toBe(true);
    writeFileSync(join(h.root, 'main-health.off'), '');
    h.tick(26);
    expect(current(h.paths).subjects[HEALTH_SUBJECT]?.fields.paused).toBe(
      false,
    );
    expect(mainHealthAlerts(h.root, new Date(start + 26 * HOUR))).toEqual([]);
    rmSync(join(h.root, 'main-health.off'));
    h.tick(27);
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

  test('every ready task starts while main is healthy', () => {
    expect(ids(backlog(false))).toEqual([1, 2, 3, 4, 5]);
  });

  test('while red, only fixes, flakes and red issues start', () => {
    expect(startsPaused(backlog(true))).toBe(true);
    expect(ids(backlog(true))).toEqual([2, 3, 4]);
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
    };
    function recorded(
      list: object[],
      text = wholeLog,
      settings: typeof config = config,
      artifact?: { size?: number; file?: string | null },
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
      return source.record(full)!;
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
  });

  test('a success is green only when the suites ran', () => {
    const verdict = (conclusion: string) =>
      github(() =>
        jobs([{ id: 70, name: 'Full-run criterion coverage', conclusion }]),
      ).record({ ...full, conclusion: 'success' })!.verdict;
    expect(verdict('success')).toBe('green');
    expect(verdict('skipped')).toBe('skip');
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
  });

  test('issue writes go to the project repository', () => {
    const calls: string[][] = [];
    const source = github(() => ok({ number: 12 }), calls);
    expect(source.createStanding('body')).toBe(12);
    source.addLabels(5, ['main-red', 'train-priority']);
    source.editStanding(12, 'new', false);
    expect(calls.map((call) => call.slice(1, 5).join(' '))).toEqual([
      'api -X POST repos/o/r/labels',
      'api -X POST repos/o/r/issues',
      'api -X POST repos/o/r/issues/5/labels',
      'api -X PATCH repos/o/r/issues/12',
    ]);
    expect(calls[1]).toContain('labels[]=role:lead');
    expect(calls[3]).toContain('state=closed');
  });
});

describe('the factory command line', () => {
  const cli = resolve(import.meta.dirname, '../factory.ts');
  const settings = `
mainHealth:
  evidenceJob: Full-run criterion coverage
  checkSteps:
    - Check production bundle budgets
  exemptWaves: [factory]
  standingLabels: ['role:lead']
`;
  // A GitHub with two red safety nets on two commits that fail the same test.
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
else if (args[0] === 'run') require('node:fs').writeFileSync(args[args.indexOf('-D') + 1] + '/full-run-tests.json', JSON.stringify({ tests: [${JSON.stringify({ file: boards.file, project: boards.project, title: boards.title, outcome: 'failed' })}] }));
else if (args[0] === 'issue') out([]);
else if (args.includes('POST') && path === 'POST') out({ number: 31 });
else if (args.includes('-X')) out({ number: 31 });
else process.exit(1);
`;

  function factory() {
    const home = testTempDir('main-health-cli-');
    const product = join(home, 'product');
    mkdirSync(product);
    projectFixture(product, defaultProjectYaml() + settings);
    const bin = join(home, 'bin');
    mkdirSync(bin);
    for (const [name, body] of [
      ['gh', fakeGh],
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
    ).toEqual(expect.objectContaining({ paused: true }));

    const status = f.run('status');
    expect(status.stdout).toContain(
      'Main health: red; no green full run in the last 6 h; new product task starts are paused (1 test failed in full runs on 2 or more commits); issue #31',
    );
  });
});

const healthPaths = (root: string) => ({
  root,
  log: join(root, 'events.jsonl'),
  lock: join(root, 'events.lock'),
  state: join(root, 'state.json'),
});
