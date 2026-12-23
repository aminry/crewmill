// Per-test attribution of red safety-net runs (the project issue 4875).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { RUN_LEVEL_REASON } from '../main-safety-attribution.ts';
import {
  RUN_LEVEL,
  type Commit,
  type Outcome,
  type RedIssue,
  type Run,
  type SafetyGitHub,
  type Spec,
} from '../main-safety-github.ts';
import { flakyIssues, redIssues } from '../main-safety-report.ts';
import { mainSafetyTick } from '../main-safety.ts';
import { PRODUCT } from '../project.ts';

const session = 'a1234567-a123-a123-a123-a12345678912';

interface World {
  runs: Run[];
  commits: Commit[];
  /** What each red run reported. */
  failures: Record<number, Spec[]>;
  /** How one test does at one commit, by position in `commits`. */
  result: (spec: Spec, index: number) => Outcome;
  diagnosed: number;
  issues?: RedIssue[];
  /** Optional `git log --format=%H base..head -- file` results. */
  touching?: (base: string, head: string, file: string) => string[] | null;
}

/** Drives the real tick until it is done with the newest run. */
function world(given: World) {
  const root = testTempDir('main-safety-');
  const paths = {
    root,
    log: join(root, 'events.jsonl'),
    lock: join(root, 'events.lock'),
    state: join(root, 'state.json'),
  };
  const state = () =>
    JSON.parse(readFileSync(join(root, 'main-safety.json'), 'utf8')) as {
      diagnosed: number;
      investigation?: unknown;
    };
  writeFileSync(
    join(root, 'main-safety.json'),
    JSON.stringify({ checked: 0, skipped: {}, diagnosed: given.diagnosed }),
  );
  const position = (sha: string) =>
    given.commits.findIndex((commit) => commit.sha === sha);
  const replays: {
    id: number;
    forRun: number;
    sha: string;
    specs: Spec[];
    at: number;
  }[] = [];
  let now = Date.parse('2026-12-16T00:00:00Z');
  const github: SafetyGitHub = {
    fullRuns: vi.fn(() => [...given.runs]),
    releaseRuns: vi.fn(() => []),
    covers: vi.fn(() => false),
    startFull: vi.fn(() => true),
    canStartFull: vi.fn(() => true),
    cancelFull: vi.fn(() => true),
    history: vi.fn(() => given.commits),
    skipped: vi.fn(() => []),
    pull: vi.fn((commit) => ({
      number: commit.pull!,
      title: 'landing',
      merged_at: '2026-12-15T00:00:00Z',
      merged_by: { login: 'mergify[bot]' },
      merge_commit_sha: commit.sha,
      body: `<!-- factory-owner: ${session} -->\n<!-- factory-owner-role: frontend-a -->`,
      user: { login: 'builder', type: 'User' },
      base: { ref: 'main', repo: { full_name: PRODUCT.repo } },
      head: { ref: 'b', sha: commit.sha, repo: { full_name: PRODUCT.repo } },
    })),
    failures: vi.fn((id) => given.failures[id] ?? null),
    startReplay: vi.fn((forRun, sha, specs) => {
      replays.push({ id: replays.length + 1, forRun, sha, specs, at: now });
      return true;
    }),
    replay: vi.fn((forRun, sha, after, exclude, passingAfter = after) => {
      const match = [...replays]
        .reverse()
        .find(
          (entry) =>
            entry.forRun === forRun &&
            entry.sha === sha &&
            !exclude?.includes(entry.id) &&
            entry.at >= Math.min(after, passingAfter),
        );
      if (!match) return undefined;
      return {
        ...given.runs[0]!,
        id: match.id,
        display_title: `Main CI safety replay at ${sha} for ${forRun}`,
        head_sha: sha,
        created_at: new Date(match.at).toISOString(),
        status: 'completed',
        conclusion: 'success',
      };
    }),
    touchingLandings: vi.fn(
      (base: string, head: string, file: string) =>
        given.touching?.(base, head, file) ?? [],
    ),
    outcomes: vi.fn((id: number, specs: Spec[]) => {
      const { sha } = replays[id - 1]!;
      return specs.map((spec) => given.result(spec, position(sha)));
    }),
    openIssues: vi.fn((file) =>
      (given.issues ?? []).filter((issue) => issue.body.includes(file)),
    ),
    comment: vi.fn(() => true),
    hasComment: vi.fn(() => false),
  };
  const notify = vi.fn<Parameters<typeof mainSafetyTick>[0]['notify']>(
    () => true,
  );
  const revert = vi.fn<
    NonNullable<Parameters<typeof mainSafetyTick>[0]['revert']>
  >(() => ({ done: true, lines: [] }));
  const tick = () => {
    now += 4 * 60_000;
    mainSafetyTick({
      paths,
      now: new Date(now),
      github,
      releaseHold: () => null,
      revert,
      notify,
      owner: () => 'frontend-a',
      out: () => {},
    });
  };
  const settle = (ticks = 60) => {
    const newest = Math.max(...given.runs.map(({ id }) => id));
    for (let n = 0; n < ticks; n++) {
      tick();
      const now = state();
      if (now.diagnosed >= newest && !now.investigation) return;
    }
    throw new Error('the investigation did not finish');
  };
  const told = () =>
    notify.mock.calls.map(([role, message]) => [role, message]);
  const events = () =>
    existsSync(paths.log)
      ? readFileSync(paths.log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  return {
    github,
    notify,
    revert,
    told,
    events,
    replays,
    tick,
    settle,
    state,
    paths,
  };
}

// Runs, first-parent landings and failing tests as they were on main from
// 12-14 to 12-15. The failure lists are what the product's collector prints for
// each run's own report artifacts.
const history = JSON.parse(
  readFileSync(
    new URL('./fixtures/main-safety-history.json', import.meta.url),
    'utf8',
  ),
) as {
  runs: {
    id: number;
    head_sha: string;
    created_at: string;
    conclusion: string;
  }[];
  commits: { sha: string; pull: number }[];
  failures: Record<string, Spec[]>;
};
const commits: Commit[] = history.commits.map((commit, index) => ({
  ...commit,
  tree: commit.sha,
  time: index,
}));
const run = (id: number): Run => {
  const found = history.runs.find((item) => item.id === id)!;
  return {
    ...found,
    status: 'completed',
    display_title: 'Main CI safety net',
    event: 'workflow_dispatch',
    head_branch: 'main',
  };
};
const landed = (pull: number) =>
  commits.findIndex((commit) => commit.pull === pull);
const sha = (pull: number) => commits[landed(pull)]!.sha;
const file = (spec: Spec) => spec.file.slice(spec.file.lastIndexOf('/') + 1);
// The landing that broke each file's new tests, confirmed by replaying the
// product's specs on these commits.
const broke: Record<string, number> = {
  'editor-clipboard-paste.spec.ts': 4432,
  'editor-page-lock.spec.ts': 4407,
  'soft-site-pages.spec.ts': 4548,
};

describe('the safety net history from 12-11 to 12-16', () => {
  // Where each test that a landing broke was added or broke, as replaying the
  // product's specs on the commits showed (macOS and Linux, issue 4875). Every
  // other failure in the window is one the replay does not reproduce.
  const phoneLockPlus = 'on a phone the lock is in "+"';
  const regressions: {
    match: (spec: Spec) => boolean;
    pull: number;
    before: Outcome;
  }[] = [
    {
      match: (spec) => spec.test!.startsWith(phoneLockPlus),
      pull: 4407,
      before: 'absent',
    },
    {
      match: (spec) => file(spec) === 'editor-clipboard-paste.spec.ts',
      pull: 4432,
      before: 'absent',
    },
    {
      match: (spec) => spec.test!.startsWith('keyboard locking from the phone'),
      pull: 4549,
      before: 'passed',
    },
    {
      match: (spec) => file(spec) === 'soft-site-pages.spec.ts',
      pull: 4548,
      before: 'passed',
    },
  ];
  const result = (spec: Spec, index: number): Outcome => {
    const found = regressions.find(({ match }) => match(spec));
    if (!found) return 'passed';
    return index >= landed(found.pull) ? 'failed' : found.before;
  };

  test('every red run is judged, and each real regression is traced to its landing once', () => {
    const h = world({
      runs: history.runs
        .map(({ id }) => run(id))
        .map((item) => ({
          ...item,
          conclusion: history.runs.find(({ id }) => id === item.id)!.conclusion,
        })),
      commits,
      failures: history.failures,
      diagnosed: 0,
      result,
      issues: [],
    });
    h.settle(2000);

    // Nothing waits for a fully green run: there never was one.
    expect(h.told().map(([, message]) => message)).not.toContainEqual(
      expect.stringContaining('green first-parent baseline'),
    );
    expect(
      h
        .events()
        .map(
          (event) => (event.fields as { pull_request: number }).pull_request,
        ),
    ).toEqual([4407, 4432, 4549, 4548]);
    // The first red run has no earlier run to compare with.
    expect(h.told()[0]![1]).toContain('No earlier full run');
    // A cancelled run is never read for evidence.
    for (const { id, conclusion } of history.runs)
      if (conclusion === 'cancelled')
        expect(h.github.failures).not.toHaveBeenCalledWith(id);
    // The lock tests fail in four runs in a row; one notice names #4407.
    expect(
      h
        .told()
        .filter(([, message]) =>
          message.includes(
            `traced it to Mergify landing #4407 at ${sha(4407)}`,
          ),
        ),
    ).toHaveLength(1);
  });
});

describe('per-test attribution on the safety net history', () => {
  test('a run mixing old and new failures traces the new ones and lists the old ones', () => {
    const h = world({
      runs: [run(49422459983), run(49351763562)],
      commits,
      failures: history.failures,
      diagnosed: 49351763562,
      result: (spec, index) =>
        index >= landed(broke[file(spec)]!) ? 'failed' : 'passed',
      issues: [
        {
          number: 4505,
          title: 'Pasting Markdown text in Firefox never opens the panel',
          body: 'editor-clipboard-paste.spec.ts:27',
          labels: ['flaky'],
        },
      ],
    });
    h.settle();

    const builders = h.told().filter(([role]) => role === 'frontend-a');
    expect(builders).toHaveLength(2);
    expect(builders[0]![1]).toContain(`#4407 at ${sha(4407)}`);
    expect(builders[0]![1]).toContain('editor-page-lock.spec.ts [webkit]');
    expect(builders[0]![1]).toContain('editor-page-lock.spec.ts [firefox]');
    expect(builders[1]![1]).toContain(`#4432 at ${sha(4432)}`);
    expect(builders[1]![1]).toContain('pasted Markdown text');
    expect(builders[1]![1]).toContain('Open issues naming them: #4505.');
    expect(h.github.comment).toHaveBeenCalledExactlyOnceWith(
      4505,
      expect.stringContaining(`#4432 (\`${sha(4432).slice(0, 12)}\`)`),
    );
    const lead = h.told().filter(([role]) => role === 'lead');
    expect(lead).toHaveLength(1);
    expect(lead[0]![1]).toContain('Already failing in full run 49351763562');
    expect(lead[0]![1]).toContain('visual-settle.spec.ts [webkit]');
    expect(lead[0]![1]).toContain('soft-ai-panels.spec.ts [webkit]');
    expect(lead[0]![1]).not.toContain('Not attributed');
    expect(
      h
        .events()
        .map(
          (event) => (event.fields as { pull_request: number }).pull_request,
        ),
    ).toEqual([4407, 4432]);
  });

  test('tells a new test from an older one in the same file and engine', () => {
    // The lock spec failed on WebKit in the run before as well, in another test.
    const phoneInsert =
      'keyboard locking from the phone Insert menu hands off focus through unlock and a later resize';
    const h = world({
      runs: [run(49608498103), run(49534164115), run(49473231432)],
      commits,
      failures: history.failures,
      diagnosed: 49534164115,
      result: (spec, index) =>
        index >= landed(spec.test === phoneInsert ? 4549 : broke[file(spec)]!)
          ? 'failed'
          : 'passed',
    });
    h.settle();

    const notices = h.told().filter(([role]) => role === 'frontend-a');
    expect(notices.map(([, message]) => message)).toEqual([
      expect.stringContaining(`#4549 at ${sha(4549)}`),
      expect.stringContaining(`#4548 at ${sha(4548)}`),
    ]);
    expect(notices[1]![1]).toContain('soft-site-pages.spec.ts [firefox]');
    expect(notices[1]![1]).toContain('soft-site-pages.spec.ts [webkit]');
    expect(h.told().filter(([role]) => role === 'lead')).toEqual([]);
    // The baseline is the run just before, not a green one: there is none.
    expect(h.replays[0]!.sha).toBe(run(49534164115).head_sha);
  });
});

const commit = (n: number): Commit => ({
  sha: n.toString(16).padStart(40, '0'),
  tree: n.toString(16).padStart(40, 'f'),
  pull: 1000 + n,
  time: n,
});
const main = [1, 2, 3, 4, 5, 6, 7, 8].map(commit);
const at = (n: number) => main[n - 1]!.sha;
const red = (id: number, n: number, conclusion = 'failure'): Run => ({
  id,
  head_sha: at(n),
  conclusion,
  status: 'completed',
  created_at: new Date(Date.parse('2026-12-15T00:00:00Z') + id).toISOString(),
  display_title: 'Main CI safety net',
  head_branch: 'main',
  event: 'workflow_dispatch',
});
const named = (name: string): Spec => ({
  suite: 'e2e',
  file: 'apps/web/e2e/local/boards.spec.ts',
  project: 'local-webkit',
  test: name,
});
/** Each test fails from the landing at the commit given for it. */
const from =
  (broken: Record<string, number>) =>
  (spec: Spec, index: number): Outcome =>
    index + 1 >= (broken[spec.test!] ?? Infinity) ? 'failed' : 'passed';

describe('per-test attribution', () => {
  test('tests that broke at different landings part ways and both are traced', () => {
    const h = world({
      runs: [red(202, 8), red(201, 1, 'success')],
      commits: main,
      failures: { 202: [named('early'), named('late')] },
      diagnosed: 201,
      result: from({ early: 3, late: 7 }),
    });
    h.settle();

    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1003 at ${at(3)}`)],
      ['frontend-a', expect.stringContaining(`#1007 at ${at(7)}`)],
    ]);
    expect(h.events().map((event) => event.subject)).toEqual([
      'incident:main-safety-attribution-202',
      'incident:main-safety-attribution-202-1007',
    ]);
  });

  test('a baseline that fails on replay gives way to the run before it', () => {
    const h = world({
      runs: [red(203, 6), red(202, 4), red(201, 2, 'success')],
      commits: main,
      // Run 202 did not report it, though it was already broken there.
      failures: { 203: [named('a')], 202: [named('other')] },
      diagnosed: 202,
      result: from({ a: 3 }),
    });
    h.settle();

    expect(h.replays.map(({ sha }) => sha).slice(0, 2)).toEqual([at(4), at(2)]);
    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1003 at ${at(3)}`)],
    ]);
  });

  test('a test failing at every earlier run it was missing from is not blamed on a landing', () => {
    const h = world({
      runs: [red(202, 6), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 1 }),
    });
    h.settle();

    expect(h.told()).toEqual([
      ['lead', expect.stringContaining('had not reported it')],
    ]);
    expect(h.events()).toEqual([]);
    expect(h.revert).not.toHaveBeenCalled();
  });

  test('a baseline failure stays already known: one comment on its flaky issue and no revert', () => {
    const h = world({
      runs: [red(202, 6), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a'), named('b')] },
      diagnosed: 201,
      result: from({ a: 1, b: 1 }),
      issues: [
        {
          number: 88,
          title: 'Flaky boards spec',
          body: 'boards.spec.ts fails intermittently',
          labels: ['flaky'],
        },
        {
          number: 89,
          title: 'Non-flaky boards issue',
          body: 'boards.spec.ts "a"',
          labels: ['bug'],
        },
      ],
    });
    h.settle();

    expect(h.revert).not.toHaveBeenCalled();
    expect(h.events()).toEqual([]);
    expect(h.github.comment).toHaveBeenCalledExactlyOnceWith(
      88,
      expect.stringContaining('<!-- factory-main-safety: run 202 known -->'),
    );
    const posted = vi.mocked(h.github.comment).mock.calls[0]![1];
    expect(posted).toContain('already known');
    expect(posted).toContain('No revert is opened.');
    expect(posted).toContain('`a`');
    expect(posted).toContain('`b`');
  });

  test('an already-failing test from the previous full run posts one comment on its flaky issue and no revert', () => {
    const h = world({
      runs: [red(203, 4), red(202, 2), red(201, 1, 'success')],
      commits: main,
      failures: { 202: [named('old')], 203: [named('old')] },
      diagnosed: 202,
      result: from({}),
      issues: [
        {
          number: 88,
          title: 'Flaky boards spec',
          body: 'boards.spec.ts',
          labels: ['flaky'],
        },
      ],
    });
    h.settle();

    expect(h.revert).not.toHaveBeenCalled();
    expect(h.github.comment).toHaveBeenCalledExactlyOnceWith(
      88,
      expect.stringContaining('<!-- factory-main-safety: run 203 known -->'),
    );
  });

  test('a test that does not reproduce is listed, while its neighbour is traced', () => {
    const h = world({
      runs: [red(202, 6), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a'), named('flake')] },
      diagnosed: 201,
      result: from({ a: 5 }),
    });
    h.settle();

    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1005 at ${at(5)}`)],
      [
        'lead',
        expect.stringMatching(
          /Not attributed: boards\.spec\.ts \[webkit\] "flake"\. It did not reproduce at the red SHA\./,
        ),
      ],
    ]);
  });

  test('a pass and a failure on the same commit is a flake, without a replay', () => {
    const h = world({
      runs: [red(202, 4), red(201, 4, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({}),
    });
    h.settle();

    expect(h.replays).toEqual([]);
    expect(h.told()).toEqual([
      ['lead', expect.stringContaining('same commit')],
    ]);
  });

  test('a red run without a spec report is no baseline', () => {
    const h = world({
      runs: [red(203, 6), red(202, 4), red(201, 2, 'success')],
      commits: main,
      failures: { 203: [named('a')], 202: [] },
      diagnosed: 202,
      result: from({ a: 3 }),
    });
    h.settle();

    expect(h.replays[0]!.sha).toBe(at(2));
    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1003 at ${at(3)}`)],
    ]);
  });

  // A report that failed with no failed test (product issue 4912) names no
  // test: the lead hears of it, and it is never replayed.
  const runLevel = (suite: string): Spec => ({ suite, file: RUN_LEVEL });

  test('a run-level failure is listed for the lead and never replayed, while a test beside it is traced', () => {
    const h = world({
      runs: [red(202, 6), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a'), runLevel('web')] },
      diagnosed: 201,
      result: from({ a: 5 }),
    });
    h.settle();

    expect(h.replays.length).toBeGreaterThan(0);
    for (const { specs } of h.replays) expect(specs).toEqual([named('a')]);
    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1005 at ${at(5)}`)],
      [
        'lead',
        expect.stringContaining(
          `Not attributed: the web run. ${RUN_LEVEL_REASON}`,
        ),
      ],
    ]);
  });

  test('a run red only by a run-level failure is told to the lead without a replay', () => {
    const h = world({
      runs: [red(202, 6), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [runLevel('e2e')] },
      diagnosed: 201,
      result: from({}),
    });
    h.settle();

    expect(h.replays).toEqual([]);
    expect(h.told()).toEqual([
      [
        'lead',
        expect.stringContaining(
          `Not attributed: the e2e run. ${RUN_LEVEL_REASON}`,
        ),
      ],
    ]);
  });

  test('a red run with only a run-level failure is no baseline', () => {
    const h = world({
      runs: [red(203, 6), red(202, 4), red(201, 2, 'success')],
      commits: main,
      // A web server that never started at 202 ran none of the tests.
      failures: { 203: [named('a')], 202: [runLevel('e2e')] },
      diagnosed: 202,
      result: from({ a: 3 }),
    });
    h.settle();

    expect(h.replays[0]!.sha).toBe(at(2));
    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1003 at ${at(3)}`)],
    ]);
  });

  test('a flaky test that passes a commit once is blamed on nobody', () => {
    // It fails from commit 3 on, except that the first look at commit 4 passes,
    // which sends the bisection on to blame commit 5.
    let looks = 0;
    const h = world({
      runs: [red(202, 8), red(201, 1, 'success')],
      commits: main,
      failures: { 202: [named('flake')] },
      diagnosed: 201,
      result: (_, index) =>
        index + 1 < 3 || (index + 1 === 4 && looks++ === 0)
          ? 'passed'
          : 'failed',
    });
    h.settle();

    expect(h.replays.map(({ sha }) => sha)).toContain(at(5));
    expect(h.events()).toEqual([]);
    expect(h.told()).toEqual([
      ['lead', expect.stringContaining(`It passed and failed at ${at(4)}`)],
    ]);
  });

  test('a landing is not named when its second replay disagrees', () => {
    const seen = new Map<number, number>();
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: (_, index) => {
        const count = (seen.get(index) ?? 0) + 1;
        seen.set(index, count);
        return index === 2 && count === 1 ? 'failed' : 'passed';
      },
    });
    h.settle();

    expect(h.replays.map(({ sha }) => sha)).toEqual([
      at(2),
      at(3),
      at(2),
      at(3),
    ]);
    expect(h.told()).toEqual([
      ['lead', expect.stringContaining(`It failed and passed at ${at(3)}`)],
    ]);
  });

  test('a test stopped from running is never read as a pass', () => {
    const h = world({
      runs: [red(202, 8), red(201, 1, 'success')],
      commits: main,
      failures: { 202: [named('a'), named('serial')] },
      diagnosed: 201,
      result: (spec, index) =>
        spec.test === 'serial' && index + 1 === 4
          ? 'unrun'
          : from({ a: 6, serial: 2 })(spec, index),
    });
    h.settle();

    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1006 at ${at(6)}`)],
      ['lead', expect.stringContaining(`It did not run at ${at(4)}`)],
    ]);
  });

  test('a name the replay cannot find at the red commit is reported as such', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: () => 'absent',
    });
    h.settle();

    expect(h.told()).toEqual([
      ['lead', expect.stringContaining('did not find it by name')],
    ]);
  });

  test('says when the landing is where a test first ran', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('new')] },
      diagnosed: 201,
      result: (_, index) => (index + 1 < 3 ? 'absent' : 'failed'),
    });
    h.settle();

    expect(h.told()[0]![1]).toContain(
      '"new" (did not run before this landing)',
    );
  });

  test('a cancelled run is never a baseline', () => {
    const h = world({
      runs: [red(203, 6), red(202, 4, 'cancelled'), red(201, 2, 'success')],
      commits: main,
      failures: { 203: [named('a')] },
      diagnosed: 201,
      result: from({ a: 5 }),
    });
    h.settle();

    expect(h.replays[0]!.sha).toBe(at(2));
    expect(h.github.failures).not.toHaveBeenCalledWith(202);
  });

  test('says when a later green run covered the landing', () => {
    const h = world({
      runs: [red(203, 8, 'success'), red(202, 4), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 3 }),
    });
    for (let n = 0; n < 9 && h.state().diagnosed < 202; n++) h.tick();

    expect(h.told()[0]![1]).toContain('A later full run passed.');
    expect(h.told()[0]![1]).not.toContain('within 60 minutes');
  });

  test('a later red run that is silent about a test is not a pass', () => {
    const h = world({
      runs: [red(203, 8), red(202, 4), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')], 203: [named('other')] },
      diagnosed: 201,
      result: from({ a: 3 }),
    });
    for (let n = 0; n < 9 && h.state().diagnosed < 202; n++) h.tick();

    expect(h.told()[0]![1]).toContain('within 60 minutes');
    expect(h.told()[0]![1]).not.toContain('A later full run passed.');
  });

  test('a later green run of an earlier commit is not a pass', () => {
    const h = world({
      runs: [red(203, 2, 'success'), red(202, 4), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 3 }),
    });
    for (let n = 0; n < 9 && h.state().diagnosed < 202; n++) h.tick();

    expect(h.told()[0]![1]).toContain('within 60 minutes');
  });

  test('a refused notice is retried without repeating what was delivered', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a'), named('flake')] },
      diagnosed: 201,
      result: from({ a: 3 }),
      issues: [
        {
          number: 77,
          title: 'boards',
          body: 'boards.spec.ts',
          labels: [],
        },
      ],
    });
    let refused = 2;
    h.notify.mockImplementation((role) => role !== 'lead' || refused-- <= 0);
    h.settle();

    expect(h.told().map(([role]) => role)).toEqual([
      'frontend-a',
      'lead',
      'lead',
      'lead',
    ]);
    expect(h.github.comment).toHaveBeenCalledOnce();
    expect(h.events()).toHaveLength(1);
  });

  test('gives up a comment after three refusals rather than holding later reds', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 3 }),
      issues: [
        { number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] },
      ],
    });
    vi.mocked(h.github.comment).mockReturnValue(false);
    h.settle();

    expect(h.github.comment).toHaveBeenCalledTimes(3);
    // The builder, and the lead for the issue nobody could be told on.
    expect(h.told().map(([role]) => role)).toEqual(['frontend-a', 'lead']);
    expect(h.told()[1]![1]).toContain('Could not comment on #77.');
  });

  test('does not post a comment again that GitHub already took', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 3 }),
      issues: [
        { number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] },
      ],
    });
    // The post timed out after GitHub had accepted it.
    vi.mocked(h.github.comment).mockReturnValue(false);
    vi.mocked(h.github.hasComment).mockImplementation(
      (_, marker) => marker.includes('factory-main-safety') && true,
    );
    h.settle();

    expect(h.github.comment).toHaveBeenCalledOnce();
    expect(h.github.hasComment).toHaveBeenCalledWith(
      77,
      expect.stringContaining('factory-main-safety: run 202'),
    );
    expect(h.notify).toHaveBeenCalledOnce();
  });

  test('the comment says a test did not exist at the parent', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a'), named('b')] },
      diagnosed: 201,
      // `a` was added by the landing; `b` passed before it.
      result: (spec, index) =>
        spec.test === 'a' && index + 1 < 3
          ? 'absent'
          : index + 1 >= 3
            ? 'failed'
            : 'passed',
      issues: [
        { number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] },
      ],
    });
    h.settle();

    const posted = vi.mocked(h.github.comment).mock.calls[0]![1];
    expect(posted).toContain('`a` (did not exist at its parent)');
    expect(posted).toMatch(/: `b`$/m);
    expect(posted).toContain('they pass or do not exist yet');
    expect(posted).not.toContain('they pass at its parent');
  });

  test('keeps the issues it read, so a retried comment does not need the search', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 3 }),
      issues: [
        { number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] },
      ],
    });
    // The first post is refused, and the search is down from then on.
    vi.mocked(h.github.comment)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const search = vi.mocked(h.github.openIssues).getMockImplementation()!;
    let reads = 0;
    vi.mocked(h.github.openIssues).mockImplementation((file) =>
      reads++ ? null : search(file),
    );
    h.settle();

    expect(h.github.comment).toHaveBeenCalledTimes(2);
    expect(h.told()).toHaveLength(1);
  });

  test('does not post again when it cannot look for the comment', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 3 }),
      issues: [
        { number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] },
      ],
    });
    vi.mocked(h.github.comment).mockReturnValue(false);
    vi.mocked(h.github.hasComment).mockReturnValue(null);
    h.settle();

    // One post, then two failed looks: nothing is posted blind.
    expect(h.github.comment).toHaveBeenCalledOnce();
    expect(h.told().map(([role]) => role)).toEqual(['frontend-a', 'lead']);
    expect(h.told()[1]![1]).toContain('Could not comment on #77.');
  });

  test('names a given-up comment in the one summary of a run that also has a known failure', () => {
    const h = world({
      runs: [red(203, 3), red(202, 2), red(201, 1, 'success')],
      commits: main,
      failures: { 202: [named('old')], 203: [named('old'), named('a')] },
      diagnosed: 202,
      result: from({ a: 3 }),
      issues: [
        { number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] },
      ],
    });
    vi.mocked(h.github.comment).mockReturnValue(false);
    h.settle();

    const lead = h.told().filter(([role]) => role === 'lead');
    expect(lead).toHaveLength(1);
    expect(lead[0]![1]).toContain('Already failing in full run');
    expect(lead[0]![1]).toContain('Could not comment on #77.');
  });

  test('a test title the event log refuses is left out of the record, not fatal', () => {
    const title = 'token: refreshes expired session';
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named(title), named('b')] },
      diagnosed: 201,
      result: from({ [title]: 3, b: 3 }),
    });
    h.settle();

    // The notice still names the test; the record keeps the file and engine.
    expect(h.told()[0]![1]).toContain(title);
    const [event] = h.events();
    const specs = (event!.fields as { failing_specs: Spec[] }).failing_specs;
    expect(specs.map((spec) => spec.test)).toEqual([undefined, 'b']);
    expect(specs[0]).toEqual({
      suite: 'e2e',
      file: 'apps/web/e2e/local/boards.spec.ts',
      project: 'local-webkit',
    });
    expect(h.state().investigation).toBeUndefined();
  });

  test('names an issue once when it could not be commented for two landings', () => {
    const h = world({
      runs: [red(202, 8), red(201, 1, 'success')],
      commits: main,
      failures: { 202: [named('a'), named('b')] },
      diagnosed: 201,
      result: from({ a: 3, b: 6 }),
      issues: [
        { number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] },
      ],
    });
    vi.mocked(h.github.comment).mockReturnValue(false);
    h.settle();

    const lead = h.told().filter(([role]) => role === 'lead');
    expect(lead).toHaveLength(1);
    expect(lead[0]![1]).toContain('Could not comment on #77.');
  });

  test('says some issues could not be read when only one file was', () => {
    const other: Spec = {
      suite: 'e2e',
      file: 'apps/web/e2e/local/other.spec.ts',
      project: 'local-webkit',
      test: 'b',
    };
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a'), other] },
      diagnosed: 201,
      result: from({ a: 3, b: 3 }),
      issues: [
        { number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] },
      ],
    });
    vi.mocked(h.github.openIssues).mockImplementation((file) =>
      file === 'other.spec.ts'
        ? null
        : [{ number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] }],
    );
    h.settle();

    expect(h.told()[0]![1]).toContain('Open issues naming them: #77.');
    expect(h.told()[0]![1]).toContain('Some open issues could not be read.');
  });

  test('reads the issues of known failures again before the lead summary', () => {
    const h = world({
      runs: [red(203, 3), red(202, 2), red(201, 1, 'success')],
      commits: main,
      failures: { 202: [named('old')], 203: [named('old')] },
      diagnosed: 202,
      result: from({}),
      issues: [
        { number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] },
      ],
    });
    const search = vi.mocked(h.github.openIssues).getMockImplementation()!;
    vi.mocked(h.github.openIssues)
      .mockReturnValueOnce(null)
      .mockImplementation(search);
    h.settle();

    const lead = h.told().filter(([role]) => role === 'lead');
    expect(lead).toHaveLength(1);
    expect(lead[0]![1]).toContain('(#77)');
    expect(lead[0]![1]).not.toContain('open issues unread');
  });

  test('reads the open issues again before telling the builder', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 3 }),
      issues: [
        { number: 77, title: 'boards', body: 'boards.spec.ts', labels: [] },
      ],
    });
    const issues = vi.mocked(h.github.openIssues).getMockImplementation()!;
    // A rate limit answers twice, then the search works.
    vi.mocked(h.github.openIssues)
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(null)
      .mockImplementation(issues);
    h.settle();

    expect(h.told()).toHaveLength(1);
    expect(h.told()[0]![1]).toContain('Open issues naming them: #77.');
    expect(h.told()[0]![1]).not.toContain('could not be read');
    expect(h.github.comment).toHaveBeenCalledOnce();
  });

  test('says the issues could not be read once the search keeps failing', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 3 }),
    });
    vi.mocked(h.github.openIssues).mockReturnValue(null);
    h.settle();

    expect(h.told()).toHaveLength(1);
    expect(h.told()[0]![1]).toContain('Open issues could not be read.');
    expect(h.github.comment).not.toHaveBeenCalled();
  });

  test('starts again from an investigation an older release saved', () => {
    const h = world({
      runs: [red(202, 3), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 3 }),
    });
    writeFileSync(
      join(h.paths.root, 'main-safety.json'),
      JSON.stringify({
        checked: 0,
        skipped: {},
        diagnosed: 201,
        investigation: {
          run: red(202, 3),
          baseline: at(2),
          specs: [named('a')],
          low: 0,
          high: 1,
        },
      }),
    );
    h.settle();

    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1003 at ${at(3)}`)],
    ]);
  });

  test('passing base replay plus one touching landing per spec gives three attributions and queues reverts', () => {
    // Replays the live case: 4 failing WebKit/Firefox specs across 3 spec files,
    // base passes, and exactly one landing in base..head touched each spec file.
    const specA1: Spec = {
      suite: 'e2e',
      file: 'apps/web/e2e/local/alpha.spec.ts',
      project: 'local-webkit',
      test: 'alpha webkit',
    };
    const specA2: Spec = {
      suite: 'e2e',
      file: 'apps/web/e2e/local/alpha.spec.ts',
      project: 'local-firefox',
      test: 'alpha firefox',
    };
    const specB: Spec = {
      suite: 'e2e',
      file: 'apps/web/e2e/local/beta.spec.ts',
      project: 'local-webkit',
      test: 'beta webkit',
    };
    const specC: Spec = {
      suite: 'e2e',
      file: 'apps/web/e2e/local/gamma.spec.ts',
      project: 'local-firefox',
      test: 'gamma firefox',
    };
    const rangeCommits: Commit[] = [
      {
        sha: 'e9f8909aa'.padEnd(40, '0'),
        tree: '1'.repeat(40),
        pull: 6290,
        time: 1,
      },
      {
        sha: 'a62970000'.padEnd(40, '0'),
        tree: '2'.repeat(40),
        pull: 9297,
        time: 2,
      },
      {
        sha: 'b62980000'.padEnd(40, '0'),
        tree: '3'.repeat(40),
        pull: 6298,
        time: 3,
      },
      {
        sha: 'c62990000'.padEnd(40, '0'),
        tree: '4'.repeat(40),
        pull: 9299,
        time: 4,
      },
      {
        sha: 'd63110000'.padEnd(40, '0'),
        tree: '5'.repeat(40),
        pull: 9311,
        time: 5,
      },
      {
        sha: '81b358ce4'.padEnd(40, '0'),
        tree: '6'.repeat(40),
        pull: 6312,
        time: 6,
      },
    ];
    const baseSha = rangeCommits[0]!.sha;
    const headSha = rangeCommits[5]!.sha;
    const sha9297 = rangeCommits[1]!.sha;
    const sha9299 = rangeCommits[3]!.sha;
    const sha9311 = rangeCommits[4]!.sha;
    const h = world({
      runs: [
        {
          id: 10513045853,
          head_sha: headSha,
          conclusion: 'failure',
          status: 'completed',
          created_at: '2026-12-19T16:46:47Z',
          display_title: 'Main CI safety net',
          head_branch: 'main',
          event: 'workflow_dispatch',
        },
        {
          id: 10492562404,
          head_sha: baseSha,
          conclusion: 'success',
          status: 'completed',
          created_at: '2026-12-19T13:22:28Z',
          display_title: 'Main CI safety net',
          head_branch: 'main',
          event: 'workflow_dispatch',
        },
      ],
      commits: rangeCommits,
      failures: { 10513045853: [specA1, specA2, specB, specC] },
      diagnosed: 10492562404,
      result: (_spec, index) => (index === 0 ? 'passed' : 'failed'),
      touching: (base, head, file) => {
        expect(base).toBe(baseSha);
        expect(head).toBe(headSha);
        if (file === specA1.file) return [sha9297];
        if (file === specB.file) return [sha9311];
        if (file === specC.file) return [sha9299];
        return [];
      },
      issues: [
        {
          number: 901,
          title: 'alpha flake',
          body: 'alpha.spec.ts',
          labels: ['flaky'],
        },
      ],
    });
    h.settle();

    // Only the single base replay ran; no bisection replays needed.
    expect(h.replays).toHaveLength(1);
    expect(h.replays[0]!.sha).toBe(baseSha);
    // Three distinct landings attributed (#9297 gets both alpha specs).
    expect(
      h
        .events()
        .map(
          (event) => (event.fields as { pull_request: number }).pull_request,
        ),
    ).toEqual([9297, 9311, 9299]);
    expect(h.told().map(([, message]) => message)).toEqual([
      expect.stringContaining(`#9297 at ${sha9297}`),
      expect.stringContaining(`#9311 at ${sha9311}`),
      expect.stringContaining(`#9299 at ${sha9299}`),
    ]);
    expect(h.told()[0]![1]).toContain('alpha.spec.ts [webkit]');
    expect(h.told()[0]![1]).toContain('alpha.spec.ts [firefox]');
    expect(h.revert).toHaveBeenCalledTimes(3);
    expect(h.revert.mock.calls.map(([landing]) => landing.pull)).toEqual([
      9297, 9311, 9299,
    ]);
    expect(h.github.comment).toHaveBeenCalledExactlyOnceWith(
      901,
      expect.stringContaining(
        'only landing in that range that changed the failing spec file',
      ),
    );
  });

  test('a stale pending incident SHA is not reused when starting the requested replay', () => {
    const staleSha = 'f'.repeat(40);
    const h = world({
      runs: [red(202, 5), red(201, 2, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 4 }),
      touching: () => [at(4)],
    });
    // Persist an investigation with a stale pending SHA from an earlier incident.
    writeFileSync(
      join(h.paths.root, 'main-safety.json'),
      JSON.stringify({
        checked: 0,
        skipped: {},
        diagnosed: 201,
        investigation: {
          run: red(202, 5),
          known: [],
          unconfirmed: [{ spec: named('a'), candidates: [at(2)] }],
          confirmed: [],
          segments: [],
          checks: [],
          culprits: [],
          unexplained: [],
          pending: { sha: staleSha, at: 1, runId: 199 },
          told: [],
        },
      }),
    );
    h.settle();

    expect(h.replays.map(({ sha }) => sha)).toEqual([at(2)]);
    expect(h.replays.map(({ sha }) => sha)).not.toContain(staleSha);
    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1004 at ${at(4)}`)],
    ]);
  });

  test('two touching landings for a failing spec still bisect and replay parent and landing twice', () => {
    const h = world({
      runs: [red(202, 8), red(201, 1, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 6 }),
      touching: () => [at(6), at(3)],
    });
    h.settle();

    // Must not skip straight to attribution: replays base, head, bisects, and checks twice.
    expect(h.replays.length).toBeGreaterThan(1);
    expect(h.replays.map(({ sha }) => sha).slice(0, 2)).toEqual([at(1), at(8)]);
    expect(h.replays.map(({ sha }) => sha).slice(-2)).toEqual([at(5), at(6)]);
    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1006 at ${at(6)}`)],
    ]);
  });

  test('a fallback baseline bounds spec-change attribution to commits before the failing candidate', () => {
    const h = world({
      runs: [red(203, 6), red(202, 4), red(201, 2, 'success')],
      commits: main,
      // Run 202 did not report it, though it already failed at commit 4.
      failures: { 203: [named('a')], 202: [named('other')] },
      diagnosed: 202,
      result: from({ a: 3 }),
      // Commit 5 touched the spec file AFTER commit 4; commit 3 broke app code.
      touching: (base, head) =>
        base === at(2) && head === at(6) ? [at(5)] : [],
    });
    h.settle();

    // Must NOT blame #1005 (after failing candidate at(4)); bisects to #1003.
    expect(h.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1003 at ${at(3)}`)],
    ]);
  });

  test('falls back to bisection when touchingLandings fails or returns a non-landing commit', () => {
    // Git failure (null) falls back to bisection and traces the true culprit.
    const gitFailed = world({
      runs: [red(202, 6), red(201, 1, 'success')],
      commits: main,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 4 }),
      touching: () => null,
    });
    gitFailed.settle();
    expect(gitFailed.replays.length).toBeGreaterThan(1);
    expect(gitFailed.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1004 at ${at(4)}`)],
    ]);

    // A single touching commit without a pull request number (pull === undefined)
    // does not shortcut; attribution bisects to the actual breaking landing.
    const commitsWithDirect = main.map((item, idx) =>
      idx === 2 ? { sha: item.sha, tree: item.tree, time: item.time } : item,
    );
    const nonLanding = world({
      runs: [red(202, 6), red(201, 1, 'success')],
      commits: commitsWithDirect,
      failures: { 202: [named('a')] },
      diagnosed: 201,
      result: from({ a: 5 }),
      touching: () => [at(3)],
    });
    nonLanding.settle();
    expect(nonLanding.replays.length).toBeGreaterThan(1);
    expect(nonLanding.told()).toEqual([
      ['frontend-a', expect.stringContaining(`#1005 at ${at(5)}`)],
    ]);
  });
});

test('picks the red issue that quotes the test, else one naming its file, flaky first', () => {
  const issue = (
    number: number,
    body: string,
    labels: string[] = [],
  ): RedIssue => ({ number, title: '', body, labels });
  const spec = named('keeps the link');
  const issues = [
    issue(1, 'boards.spec.ts', ['flaky']),
    issue(2, 'boards.spec.ts "keeps the link"'),
    issue(3, 'boards.spec.ts'),
    issue(4, 'unrelated'),
  ];
  expect(redIssues(spec, issues)).toEqual([2]);
  expect(
    redIssues(spec, [
      issue(9, '<!-- factory-main-health -->\nboards.spec.ts "keeps the link"'),
      issue(3, 'boards.spec.ts'),
    ]),
  ).toEqual([3]);
  expect(redIssues(named('another'), issues)).toEqual([1]);
  expect(redIssues(named('another'), [issues[2]!, issues[3]!])).toEqual([3]);
  expect(flakyIssues(spec, issues)).toEqual([1]);
  expect(flakyIssues(spec, [issues[2]!, issues[3]!])).toEqual([]);
});
