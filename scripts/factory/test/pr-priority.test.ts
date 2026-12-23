import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { escalationLines } from '../escalate.ts';
import { appendLines, factoryPaths } from '../log.ts';
import {
  CAP_KEY,
  derivedPriority,
  PRIORITY_CAP,
  prPriority,
} from '../pr-priority.ts';
import { PRODUCT } from '../project.ts';
import type { Runner } from '../runner.ts';
import { current } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';

const LABEL = PRODUCT.labels.queuePriority!;
const T0 = Date.parse('2026-12-23T09:00:00Z');
const url = (pr: number) => `https://github.com/${PRODUCT.repo}/pull/${pr}`;
const add = (pr: number) => [
  'gh',
  'api',
  '--method',
  'POST',
  `repos/${PRODUCT.repo}/issues/${pr}/labels`,
  '-f',
  `labels[]=${LABEL}`,
];
const remove = (pr: number) => [
  'gh',
  'api',
  '--method',
  'DELETE',
  `repos/${PRODUCT.repo}/issues/${pr}/labels/${encodeURIComponent(LABEL)}`,
];

interface Pull {
  number: number;
  state?: string;
  refs?: string[];
  closes?: number[];
  fixedIssues?: number[];
  labels?: string[];
  branch?: string;
  foreign?: boolean;
}

interface Issue {
  number: number;
  state?: 'open' | 'closed';
  release_critical?: boolean;
  main_red?: boolean;
  train_priority?: boolean;
  issue_dependencies?: string[];
  depends_on?: string[];
  plan_id?: string;
}

function setup() {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('pr-priority-') });
  let tick = 0;
  const event = (subject: string, by: string, rest: object) =>
    JSON.stringify({
      v: 1,
      ts: new Date(T0 - 3_600_000 + 1000 * tick++)
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z'),
      op: 'set',
      subject,
      by,
      ...rest,
    });
  const pull = (pr: Pull) =>
    event(`pr:${pr.number}`, 'collector:github', {
      state: pr.state ?? 'draft',
      sha: String(pr.number % 10).repeat(40),
      fields: {
        branch: pr.branch ?? `platform-a/issue-${pr.number}-1`,
        refs: pr.refs ?? [],
        closes: pr.closes ?? [],
        fixedIssues: pr.fixedIssues ?? null,
        labels: pr.labels ?? [],
        foreign_head: pr.foreign ?? false,
      },
    });
  const issue = ({ number, state, ...fields }: Issue) =>
    event(`issue:${number}`, 'collector:backlog', {
      state: state ?? 'open',
      fields: {
        release_critical: null,
        main_red: null,
        train_priority: null,
        issue_dependencies: [],
        depends_on: [],
        plan_id: null,
        ...fields,
      },
    });
  const calls: string[][] = [];
  const lines: string[] = [];
  /** What the fresh label read answers, by pull request. */
  const fresh = new Map<number, string[] | null>();
  let failWrites = 0;
  /** What a failed write says on stderr. */
  let failure = 'HTTP 502';
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    if (args.includes('POST') || args.includes('DELETE')) {
      if (failWrites-- > 0) return { code: 1, stdout: '', stderr: failure };
      return { code: 0, stdout: '[]', stderr: '' };
    }
    const read = /\/issues\/(\d+)\/labels$/.exec(args[1] ?? '');
    if (read && fresh.has(Number(read[1]))) {
      const names = fresh.get(Number(read[1]));
      if (names === null) return { code: 1, stdout: '', stderr: 'HTTP 502' };
      return {
        code: 0,
        stdout: JSON.stringify(names!.map((name) => ({ name }))),
        stderr: '',
      };
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const pass = (minutes = 0, dry = false, label?: string | null) =>
    prPriority({
      paths,
      state: current(paths),
      run,
      now: new Date(T0 + minutes * 60_000),
      out: (line) => lines.push(line),
      dry,
      ...(label === undefined ? {} : { label }),
    });
  const writes = () =>
    calls.filter((call) => call.includes('POST') || call.includes('DELETE'));
  const raised = (minutes = 0) =>
    escalationLines(paths, new Date(T0 + minutes * 60_000)).texts;
  return {
    paths,
    pulls: (...pulls: Pull[]) => appendLines(paths, pulls.map(pull)),
    issues: (...issues: Issue[]) => appendLines(paths, issues.map(issue)),
    pass,
    calls,
    lines,
    writes,
    raised,
    fresh,
    failWrites: (count: number, stderr = 'HTTP 502') => {
      failWrites = count;
      failure = stderr;
    },
    derived: () => Object.fromEntries(derivedPriority(current(paths))),
  };
}

test('the example project declares the queue priority label its Mergify rules match', () => {
  expect(LABEL).toBe('priority');
  expect(LABEL).not.toBe(PRODUCT.labels.trainPriority);
});

test.each([
  ['release-critical', { release_critical: true }],
  ['main-red', { main_red: true }],
] as const)(
  'a pull request linking a %s issue gets the label once',
  (why, fields) => {
    const t = setup();
    t.issues({ number: 10, ...fields });
    t.pulls({ number: 20, refs: ['issue:10'] });
    expect(t.pass()).toBe(true);
    expect(t.writes()).toEqual([add(20)]);
    expect(t.lines).toEqual([
      `pr-priority: labelled ${url(20)} ${LABEL} (${why})`,
    ]);
    // The collector sees the label on the next tick: nothing more is written.
    t.pulls({ number: 20, refs: ['issue:10'], labels: [LABEL] });
    expect(t.pass(5)).toBe(true);
    expect(t.writes()).toEqual([add(20)]);
  },
);

test("the pull request's own release-critical, main-red or train-priority label, a closing keyword and a bundle's fixed issues all count", () => {
  const t = setup();
  t.issues({ number: 11, main_red: true }, { number: 12, main_red: true });
  t.pulls(
    { number: 20, labels: [PRODUCT.labels.releaseCritical] },
    { number: 21, closes: [11] },
    { number: 22, fixedIssues: [12] },
    { number: 23, labels: ['main-red'] },
    // A main-revert.ts revert, or the lead's blocker fix.
    { number: 24, labels: [PRODUCT.labels.trainPriority] },
  );
  expect(t.derived()).toEqual({
    '20': 'release-critical',
    '21': 'main-red',
    '22': 'main-red',
    '23': 'main-red',
    '24': 'train-priority',
  });
});

test("an issue's train-priority label alone makes no pull request priority", () => {
  // Main health, drift and flake routing add it to many issues, so it would
  // mark about half of a busy project's open pull requests.
  const t = setup();
  t.issues({ number: 10, train_priority: true });
  t.pulls({ number: 20, refs: ['issue:10'] });
  expect(t.derived()).toEqual({});
  expect(t.pass()).toBe(true);
  expect(t.calls).toEqual([]);
});

test('a project that declares no queue priority label gets no derived label', () => {
  const t = setup();
  t.issues({ number: 10, release_critical: true });
  t.pulls({ number: 20, refs: ['issue:10'] });
  expect(t.pass(0, false, null)).toBe(true);
  expect(t.calls).toEqual([]);
  expect(t.lines).toEqual([]);
});

test('release-critical outranks main-red, which outranks train-priority', () => {
  const t = setup();
  t.issues(
    { number: 11, main_red: true },
    { number: 12, release_critical: true },
  );
  const own = [PRODUCT.labels.trainPriority];
  t.pulls(
    { number: 20, refs: ['issue:11', 'issue:12'], labels: own },
    { number: 21, refs: ['issue:11'], labels: own },
  );
  expect(t.derived()).toEqual({ '20': 'release-critical', '21': 'main-red' });
});

test('no priority from a closed issue, an ordinary issue, a closed or landed pull request, a fork or a queue draft', () => {
  const t = setup();
  t.issues(
    { number: 10, release_critical: true, state: 'closed' },
    { number: 11 },
    { number: 12, release_critical: true },
  );
  t.pulls(
    { number: 20, refs: ['issue:10'] },
    { number: 21, refs: ['issue:11'] },
    { number: 22, refs: ['issue:12'], state: 'closed' },
    { number: 23, refs: ['issue:12'], state: 'landed' },
    { number: 24, refs: ['issue:12'], foreign: true },
    {
      number: 25,
      refs: ['issue:12'],
      branch: `${PRODUCT.mergeQueue.branchPrefix}main/pr-25`,
    },
  );
  expect(t.derived()).toEqual({});
  expect(t.pass()).toBe(true);
  expect(t.calls).toEqual([]);
});

test("a dependency of a release-critical or main-red pull request's issue is priority, one hop only", () => {
  const t = setup();
  t.issues(
    // The release-critical work waits on #11 and on pull request #31.
    { number: 10, release_critical: true, issue_dependencies: ['11', '31'] },
    // #11 itself waits on #12: a second hop, not priority.
    { number: 11, issue_dependencies: ['12'] },
    { number: 12 },
    // A main-red fix whose issue waits on plan task 2a-E1-01 (#13).
    { number: 14, main_red: true, depends_on: ['2a-E1-01'] },
    { number: 13, plan_id: '2a-E1-01' },
    // Train-priority is no source.
    { number: 15, issue_dependencies: ['16'] },
    { number: 16 },
  );
  t.pulls(
    { number: 30, refs: ['issue:10'] },
    { number: 31 },
    { number: 32, refs: ['issue:11'] },
    { number: 33, refs: ['issue:12'] },
    { number: 34, refs: ['issue:14'] },
    { number: 35, refs: ['issue:13'] },
    { number: 36, refs: ['issue:15'], labels: [PRODUCT.labels.trainPriority] },
    { number: 37, refs: ['issue:16'] },
  );
  expect(t.derived()).toEqual({
    '30': 'release-critical',
    '31': 'unblocks #30',
    '32': 'unblocks #30',
    '34': 'main-red',
    '35': 'unblocks #34',
    '36': 'train-priority',
  });
});

test('a dependency with no release-critical or main-red pull request open is not priority', () => {
  const t = setup();
  t.issues(
    { number: 10, release_critical: true, issue_dependencies: ['11'] },
    { number: 11 },
  );
  t.pulls({ number: 32, refs: ['issue:11'] });
  expect(t.derived()).toEqual({});
});

test('the pass takes off only the label it set, once the priority ends', () => {
  const t = setup();
  t.issues({ number: 10, main_red: true }, { number: 11 });
  t.pulls({ number: 20, refs: ['issue:10'] });
  expect(t.pass()).toBe(true);
  expect(t.writes()).toEqual([add(20)]);
  t.pulls(
    { number: 20, refs: ['issue:10'], labels: [LABEL] },
    // Set by a person: never the pass's to take off.
    { number: 21, refs: ['issue:11'], labels: [LABEL] },
  );
  // Main is green again: main health took main-red off #10.
  t.issues({ number: 10 });
  expect(t.pass(5)).toBe(true);
  expect(t.writes()).toEqual([add(20), remove(20)]);
  expect(t.lines).toContain(
    `pr-priority: took ${LABEL} off ${url(20)}: no longer priority`,
  );
  t.pulls({ number: 20, refs: ['issue:10'] });
  expect(t.pass(10)).toBe(true);
  expect(t.writes()).toHaveLength(2);
});

test('a label a person took off is not set again while the pull request stays open', () => {
  const t = setup();
  t.issues({ number: 10, release_critical: true });
  t.pulls({ number: 20, refs: ['issue:10'] });
  t.pass();
  t.pulls({ number: 20, refs: ['issue:10'], labels: [LABEL] });
  t.pass(5);
  // The collector no longer sees it, and the fresh read agrees.
  t.pulls({ number: 20, refs: ['issue:10'] });
  t.fresh.set(20, []);
  expect(t.pass(10)).toBe(true);
  expect(t.lines).toContain(
    `pr-priority: ${url(20)} is release-critical but ${LABEL} was taken off; not setting it again`,
  );
  t.pass(15);
  expect(t.writes()).toEqual([add(20)]);
  // A pull request that stops being priority and becomes it again is a new cause.
  t.issues({ number: 10 });
  t.pass(20);
  t.issues({ number: 10, release_critical: true });
  t.pass(25);
  expect(t.writes()).toEqual([add(20), add(20)]);
});

test('a collected label list older than the write is no removal, and an unreadable one is retried', () => {
  const t = setup();
  t.issues({ number: 10, release_critical: true });
  t.pulls({ number: 20, refs: ['issue:10'] });
  t.pass();
  t.fresh.set(20, null);
  expect(t.pass(1)).toBe(false);
  t.fresh.set(20, [LABEL]);
  expect(t.pass(2)).toBe(true);
  expect(t.writes()).toEqual([add(20)]);
  expect(t.lines).toHaveLength(1);
});

test('a failed write is retried on the next pass', () => {
  const t = setup();
  t.issues({ number: 10, release_critical: true });
  t.pulls({ number: 20, refs: ['issue:10'] });
  t.failWrites(1);
  expect(t.pass()).toBe(false);
  expect(t.lines).toEqual([
    `pr-priority: could not label ${url(20)} ${LABEL}; will retry`,
  ]);
  expect(t.pass(5)).toBe(true);
  expect(t.writes()).toEqual([add(20), add(20)]);
});

test('a damaged record never takes off a label', () => {
  const t = setup();
  t.issues({ number: 10, release_critical: true });
  t.pulls({ number: 20, refs: ['issue:10'] });
  t.pass();
  writeFileSync(join(t.paths.root, 'pr-priority.json'), '{not json');
  t.pulls({ number: 20, refs: [], labels: [LABEL] });
  expect(t.pass(5)).toBe(true);
  expect(t.writes()).toEqual([add(20)]);
});

test('dry mode prints the writes and makes none', () => {
  const t = setup();
  t.issues({ number: 10, release_critical: true });
  t.pulls({ number: 20, refs: ['issue:10'] });
  expect(t.pass(0, true)).toBe(true);
  expect(t.calls).toEqual([]);
  expect(t.lines).toEqual([
    `DRY: would label ${url(20)} ${LABEL} (release-critical)`,
  ]);
});

test(`more than ${PRIORITY_CAP} priority pull requests at once go to the lead`, () => {
  const t = setup();
  t.issues({ number: 10, release_critical: true });
  const many = Array.from({ length: PRIORITY_CAP }, (_, i) => ({
    number: 20 + i,
    refs: ['issue:10'],
  }));
  t.pulls(...many);
  t.pass();
  expect([...t.raised().keys()]).toEqual([]);
  // One more, labelled by a person.
  t.pulls({ number: 40, labels: [LABEL] });
  t.pass(5);
  const text = t.raised(5).get(`esc:${CAP_KEY}`);
  expect(text).toContain(
    `${PRIORITY_CAP + 1} pull requests are priority at once`,
  );
  expect(text).toContain(
    '#20 release-critical, #21 release-critical, #22 release-critical, #23 release-critical, #24 release-critical, #40 labelled',
  );
  // Back to five: the cause is no longer raised, and drops out.
  t.pulls({ number: 40, labels: [] });
  t.pass(10);
  expect(t.raised(45).has(`esc:${CAP_KEY}`)).toBe(false);
});

/**
 * What every priority reader decides for a pull request with only `label`,
 * and what the pass does for a release-critical one, in a fresh process that
 * loads the project from `checkout`.
 */
function readersIn(checkout: string, home: string, label: string) {
  const at = (file: string) =>
    JSON.stringify(join(import.meta.dirname, '..', file));
  const script = `
    import { appendFileSync, mkdirSync } from 'node:fs';
    import { join } from 'node:path';
    const { urgentFirst } = await import(${at('auto-queue.ts')});
    const { labelUrgency, laneLabelled } = await import(${at('revert-lane.ts')});
    const { pullUrgency } = await import(${at('review-dispatch.ts')});
    const { handoffWait } = await import(${at('seat-handoff.ts')});
    const { prPriority } = await import(${at('pr-priority.ts')});
    const { factoryPaths } = await import(${at('log.ts')});
    const { current } = await import(${at('state.ts')});
    const { PRODUCT } = await import(${at('project.ts')});
    const label = ${JSON.stringify(label)};
    const named = [{ name: label }];
    const pr = { fields: { labels: [label] } };
    const paths = factoryPaths(process.env);
    mkdirSync(paths.root, { recursive: true });
    const event = (subject, by, rest) => JSON.stringify({ v: 1, ts: '2026-12-23T08:00:00Z', op: 'set', subject, by, ...rest });
    appendFileSync(join(paths.root, 'events.jsonl'), [
      event('issue:10', 'collector:backlog', { state: 'open', fields: { release_critical: true } }),
      event('pr:20', 'collector:github', { state: 'draft', sha: 'a'.repeat(40), fields: { refs: ['issue:10'], labels: [] } }),
    ].join('\\n') + '\\n');
    const calls = [];
    const passed = prPriority({
      paths,
      state: current(paths),
      run: (command, args) => { calls.push([command, ...args]); return { code: 0, stdout: '[]', stderr: '' }; },
      now: new Date('2026-12-23T09:00:00Z'),
      out: () => {},
    });
    console.log(JSON.stringify({
      declared: PRODUCT.labels.queuePriority ?? null,
      autoQueue: urgentFirst([{ number: 1, labels: [] }, { number: 2, labels: named }]).map(({ number }) => number),
      labelUrgency: labelUrgency(named),
      lane: laneLabelled(named),
      review: pullUrgency({ subjects: { 'pr:8': pr } }, { repo: PRODUCT.repo, number: 8 }),
      handoff: handoffWait(pr, 'conflict', null, undefined) / 60000,
      passed,
      calls,
    }));
  `;
  const run = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', script],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        FACTORY_HOME: join(home, 'state'),
        FACTORY_PRODUCT_DIR: checkout,
        VITEST: '1',
      },
    },
  );
  expect(run.status, run.stderr).toBe(0);
  return {
    ...(JSON.parse(run.stdout.trim().split('\n').at(-1)!) as Record<
      string,
      unknown
    >),
    recorded: existsSync(join(home, 'state', 'pr-priority.json')),
  };
}

test('until a project declares the queue priority label, no reader and no pass changes', () => {
  const root = testTempDir('pr-priority-undeclared-');
  const settings = parse(defaultProjectYaml());
  const declared = projectFixture(join(root, 'declared'), stringify(settings));
  delete settings.product.labels.queuePriority;
  const undeclared = projectFixture(
    join(root, 'undeclared'),
    stringify(settings),
  );
  const home = (name: string) => join(root, `home-${name}`);

  // Undeclared: the label a project might later declare means nothing, and the
  // pass reads and writes nothing.
  expect(readersIn(undeclared, home('a'), 'priority')).toEqual({
    declared: null,
    autoQueue: [1, 2],
    labelUrgency: 0,
    lane: false,
    review: 0,
    handoff: 15,
    passed: true,
    calls: [],
    recorded: false,
  });
  // Train-priority keeps the meaning it had before the setting existed.
  expect(
    readersIn(undeclared, home('b'), PRODUCT.labels.trainPriority),
  ).toMatchObject({
    autoQueue: [2, 1],
    labelUrgency: 1,
    lane: true,
    review: 1,
    handoff: 10,
  });
  // Declared: the label is priority everywhere a choice is made, but it does
  // not put a revert in the fast lane, and the pass labels the pull request.
  expect(readersIn(declared, home('c'), 'priority')).toEqual({
    declared: 'priority',
    autoQueue: [2, 1],
    labelUrgency: 1,
    lane: false,
    review: 1,
    handoff: 10,
    passed: true,
    calls: [add(20)],
    recorded: true,
  });
});

test("a label POST that reported a failure but was applied is the pass's own, and comes off when the priority ends", () => {
  // A timeout or a dropped connection: GitHub applied the label anyway (G6).
  const t = setup();
  t.issues({ number: 10, main_red: true });
  t.pulls({ number: 20, refs: ['issue:10'] });
  t.failWrites(1);
  expect(t.pass()).toBe(false);
  t.pulls({ number: 20, refs: ['issue:10'], labels: [LABEL] });
  expect(t.pass(5)).toBe(true);
  t.issues({ number: 10 });
  expect(t.pass(10)).toBe(true);
  expect(t.writes()).toEqual([add(20), remove(20)]);
});

test('a label POST that failed and was not applied is posted again, then owned', () => {
  const t = setup();
  t.issues({ number: 10, main_red: true });
  t.pulls({ number: 20, refs: ['issue:10'] });
  t.failWrites(1);
  t.pass();
  // The collector still shows no label: post it again.
  expect(t.pass(5)).toBe(true);
  t.pulls({ number: 20, refs: ['issue:10'], labels: [LABEL] });
  t.issues({ number: 10 });
  t.pass(10);
  expect(t.writes()).toEqual([add(20), add(20), remove(20)]);
});

test('a DELETE answered 404 is done, and a failed one keeps the row and is retried', () => {
  const gone = setup();
  gone.issues({ number: 10, main_red: true });
  gone.pulls({ number: 20, refs: ['issue:10'] });
  gone.pass();
  gone.pulls({ number: 20, refs: ['issue:10'], labels: [LABEL] });
  gone.issues({ number: 10 });
  gone.failWrites(1, 'gh: Label does not exist (HTTP 404)');
  expect(gone.pass(5)).toBe(true);
  expect(gone.pass(10)).toBe(true);
  expect(gone.writes()).toEqual([add(20), remove(20)]);

  const failed = setup();
  failed.issues({ number: 10, main_red: true });
  failed.pulls({ number: 20, refs: ['issue:10'] });
  failed.pass();
  failed.pulls({ number: 20, refs: ['issue:10'], labels: [LABEL] });
  failed.issues({ number: 10 });
  failed.failWrites(1);
  expect(failed.pass(5)).toBe(false);
  expect(failed.lines).toContain(
    `pr-priority: could not take ${LABEL} off ${url(20)}; will retry`,
  );
  expect(failed.pass(10)).toBe(true);
  expect(failed.writes()).toEqual([add(20), remove(20), remove(20)]);
});

test.each([
  ['train-priority', PRODUCT.labels.trainPriority],
  ['release-critical', PRODUCT.labels.releaseCritical],
  ['main-red', 'main-red'],
])(
  'a queue label equal to the %s source sets nothing, so it cannot feed itself',
  (_, label) => {
    const t = setup();
    t.issues({ number: 10, main_red: true });
    t.pulls({ number: 20, refs: ['issue:10'] });
    expect(t.pass(0, false, label)).toBe(true);
    expect(t.calls).toEqual([]);
    expect(t.lines).toEqual([
      `pr-priority: ${label} is also a priority source; setting nothing`,
    ]);
  },
);

test('dry mode runs no fresh read for a label it set that is not collected', () => {
  const t = setup();
  t.issues({ number: 10, main_red: true });
  t.pulls({ number: 20, refs: ['issue:10'] });
  t.pass();
  t.fresh.set(20, []);
  expect(t.pass(5, true)).toBe(true);
  expect(t.calls).toEqual([add(20)]);
  expect(t.lines.at(-1)).toBe(
    `DRY: would read the labels of ${url(20)}: ${LABEL} it set is not collected`,
  );
});
