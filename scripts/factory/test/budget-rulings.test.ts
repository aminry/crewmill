// Budget rulings a project's Pre-queue job settles (issue 505, item 4) are
// copied once to the issue, so no builder waits on a DECISION for them.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import {
  budgetRulings,
  RULING,
  RULING_READS,
  RULING_RECHECK_MS,
} from '../budget-rulings.ts';
import { PRODUCT } from '../project.ts';
import type { Runner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const sha = (digit: string) => digit.repeat(40);
const repo = PRODUCT.repo;
const BASE = sha('f');
const NOW = Date.parse('2026-12-22T18:00:00Z');
const LINE = 'churn-only bundle:web-main +87B no-source-change';
const CAP = 'visual-cap-base-plus-own visual:pinned 31 base:28+own:3';
const WORKFLOW = '.github/workflows/draft-checks.yml';

interface FakeRun {
  id: number;
  path?: string;
  event?: string;
  status?: string;
  /** The Pre-queue job's conclusion, or null when it has none. */
  job: string | null;
  jobName?: string;
  notes?: unknown[];
}
let root: string;
let calls: string[][];
let posts: { path: string; body: string }[];
let runs: Record<string, FakeRun[]>;
let pulls: Record<
  number,
  { body: string; head: string; draft?: boolean; workflow?: string }
>;
let issues: Record<number, { state: string; pull_request?: unknown }>;
let postFails: boolean;
let runIds = 0;
beforeEach(() => {
  root = testTempDir('budget-rulings-');
  calls = [];
  posts = [];
  runs = {};
  pulls = {};
  issues = { 42: { state: 'open' } };
  postFails = false;
});

const ok = (value: unknown) => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});
const run: Runner = (_command, args) => {
  calls.push(args);
  if (args[1] === '--method') {
    if (postFails) return { code: 1, stdout: '', stderr: 'no' };
    posts.push({ path: args[3]!, body: args[5]!.slice('body='.length) });
    return ok({ id: 1 });
  }
  const path = args[1]!;
  const listed = /\/actions\/workflows\/draft-checks\.yml\/runs\?(.*)$/.exec(
    path,
  );
  if (listed) {
    const head = new URLSearchParams(listed[1]).get('head_sha')!;
    return ok({
      workflow_runs: (runs[head] ?? []).map((one) => ({
        id: one.id,
        run_attempt: 1,
        event: one.event ?? 'pull_request',
        status: one.status ?? 'completed',
        head_sha: head,
        path: one.path ?? WORKFLOW,
      })),
    });
  }
  const jobs = /\/actions\/runs\/(\d+)\/attempts\/1\/jobs/.exec(path);
  if (jobs) {
    const one = Object.values(runs)
      .flat()
      .find(({ id }) => id === Number(jobs[1]));
    return ok({
      jobs: one?.job
        ? [
            {
              id: 900 + one.id,
              name: one.jobName ?? 'Pre-queue checks',
              status: 'completed',
              conclusion: one.job,
            },
          ]
        : [],
    });
  }
  const notes = /\/check-runs\/(\d+)\/annotations\?per_page=100&page=(\d)/.exec(
    path,
  );
  if (notes) {
    const one = Object.values(runs)
      .flat()
      .find(({ id }) => 900 + id === Number(notes[1]));
    return ok(notes[2] === '1' ? (one?.notes ?? []) : []);
  }
  const blob =
    /\/contents\/\.github\/workflows\/draft-checks\.yml\?ref=(\w+)$/.exec(path);
  if (blob) {
    const pull = Object.values(pulls).find(({ head }) => head === blob[1]);
    return ok({
      type: 'file',
      sha: blob[1] === BASE ? sha('9') : (pull?.workflow ?? sha('9')),
    });
  }
  const pull = /\/pulls\/(\d+)$/.exec(path);
  if (pull && pulls[Number(pull[1])]) {
    const { body, head, draft } = pulls[Number(pull[1])]!;
    return ok({
      body,
      draft: draft ?? false,
      head: { sha: head },
      base: { sha: BASE },
    });
  }
  const issue = /\/issues\/(\d+)$/.exec(path);
  if (issue && issues[Number(issue[1])]) return ok(issues[Number(issue[1])]);
  return { code: 1, stdout: '', stderr: 'unexpected' };
};

const note = (message: string, extra: Record<string, unknown> = {}) => ({
  annotation_level: 'notice',
  title: 'budget-ruling',
  message,
  ...extra,
});
function result(heads: [number, string, string][]) {
  writeFileSync(
    join(root, 'pr-check-notices.json'),
    JSON.stringify(
      Object.fromEntries(
        heads.map(([number, head, outcome]) => [
          `${repo}#${number}`,
          { head, owner: 'x', result: outcome },
        ]),
      ),
    ),
  );
}
const green = (...heads: [number, string][]) =>
  result(heads.map(([number, head]) => [number, head, 'green']));
/** A ready pull request whose Draft run's Pre-queue job passed with these notes. */
function ready(
  number: number,
  head: string,
  notes: unknown[],
  body = 'Refs: issue 42',
) {
  pulls[number] = { body, head };
  runs[head] = [{ id: ++runIds, job: 'success', notes }];
}
const pass = (minutes = 0) =>
  budgetRulings({
    run,
    deliveries: join(root, 'pr-check-notices.json'),
    stateFile: join(root, 'budget-rulings.json'),
    now: new Date(NOW + minutes * 60_000),
    out: () => {},
  });

test('the ruling line shape is fixed', () => {
  expect(RULING.test(LINE)).toBe(true);
  expect(RULING.test(CAP)).toBe(true);
  for (const bad of [
    'churn-only a b',
    'other-rule a b c',
    'churn-only a b c d',
    'churn-only a b @owner',
    `churn-only a b ${'c'.repeat(81)}`,
  ])
    expect(RULING.test(bad)).toBe(false);
});

test("a ready head's valid ruling lines go once to the open issue it fixes", () => {
  green([5, sha('a')]);
  ready(
    5,
    sha('a'),
    [
      note(LINE),
      note(CAP),
      note(LINE),
      note('churn-only a b @owner'),
      note(LINE.replace('+87B', '+88B'), { title: 'other' }),
      note(LINE.replace('+87B', '+89B'), { annotation_level: 'warning' }),
    ],
    'Change\n\nFixes: issue 42\n',
  );
  expect(pass()).toBe(true);
  expect(posts).toEqual([
    {
      path: `repos/${repo}/issues/42/comments`,
      body: [
        `Budget ruling from Pre-queue checks on #5 at aaaaaaa, by the project's standing rules (no decision needed):`,
        '',
        `- \`${LINE}\``,
        `- \`${CAP}\``,
      ].join('\n'),
    },
  ]);
  calls = [];
  expect(pass(1)).toBe(true);
  expect(calls).toEqual([]);
});

test('only the Draft workflow run of this head, kept as on the base, counts', () => {
  // #512 G6: a draft PR could add its own workflow with a passing job of the
  // same name and have its line posted under the owner's login.
  const cases: [string, () => void][] = [
    [
      'another workflow file',
      () => (runs[sha('a')]![0]!.path = '.github/workflows/x.yml'),
    ],
    ['another event', () => (runs[sha('a')]![0]!.event = 'workflow_dispatch')],
    [
      'another job name',
      () => (runs[sha('a')]![0]!.jobName = 'Pre-queue check'),
    ],
    ['a changed workflow file', () => (pulls[5]!.workflow = sha('8'))],
    ['a draft', () => (pulls[5]!.draft = true)],
    ['a moved head', () => (pulls[5]!.head = sha('b'))],
  ];
  for (const [, change] of cases) {
    root = testTempDir('budget-rulings-');
    green([5, sha('a')]);
    ready(5, sha('a'), [note(LINE)]);
    change();
    pass();
  }
  expect(posts).toEqual([]);
});

test('with no single open linked issue the ruling goes on the pull request', () => {
  issues[43] = { state: 'closed' };
  issues[44] = { state: 'open', pull_request: {} };
  for (const [number, body] of [
    [5, 'Fixes #7 and fixes #8'],
    [6, 'Refs: issue 43'],
    [7, 'Fixes #44'],
  ] as const)
    ready(number, sha(String(number)), [note(LINE)], body);
  green([5, sha('5')], [6, sha('6')], [7, sha('7')]);
  pass();
  expect(posts.map(({ path }) => path)).toEqual([
    `repos/${repo}/issues/5/comments`,
    `repos/${repo}/issues/6/comments`,
    `repos/${repo}/issues/7/comments`,
  ]);
});

test('a later head posts only lines not copied before, also after a red head between', () => {
  green([5, sha('a')]);
  ready(5, sha('a'), [note(LINE)]);
  pass();
  result([[5, sha('b'), 'red']]);
  pass(1);
  green([5, sha('c')]);
  ready(5, sha('c'), [note(LINE), note(CAP)]);
  pass(2);
  expect(posts).toHaveLength(2);
  expect(posts[1]!.body).toContain(CAP);
  expect(posts[1]!.body).not.toContain(LINE);
  // A closed pull request leaves the record.
  writeFileSync(join(root, 'pr-check-notices.json'), '{}');
  pass(3);
  expect(
    JSON.parse(readFileSync(join(root, 'budget-rulings.json'), 'utf8')),
  ).toEqual({});
});

test('a head with no passed Pre-queue job yet, or a failed one, is read again only after the recheck time', () => {
  green([5, sha('a')]);
  pulls[5] = { body: 'Refs: issue 42', head: sha('a') };
  runs[sha('a')] = [{ id: 50, job: 'failure' }];
  pass();
  calls = [];
  pass(RULING_RECHECK_MS / 60_000 - 1);
  expect(calls).toEqual([]);
  // Rerun on the same head, and it passed with its ruling.
  runs[sha('a')] = [{ id: 51, job: 'success', notes: [note(LINE)] }];
  pass(RULING_RECHECK_MS / 60_000);
  expect(posts).toHaveLength(1);
});

test.each([404, 500])(
  'HTTP %i reading an expected Draft workflow fails and retries',
  (status) => {
    green([5, sha('a')]);
    ready(5, sha('a'), [note(LINE)]);
    const output: string[] = [];
    expect(
      budgetRulings({
        run: () => ({ code: 1, stdout: '', stderr: `gh: HTTP ${status}` }),
        deliveries: join(root, 'pr-check-notices.json'),
        stateFile: join(root, 'budget-rulings.json'),
        now: new Date(NOW),
        out: (line) => output.push(line),
      }),
    ).toBe(false);
    expect(output).toEqual([
      `budget-rulings: ${repo}#5: could not read the draft-checks.yml runs`,
    ]);
    expect(pass(RULING_RECHECK_MS / 60_000 + 1)).toBe(true);
    expect(posts).toHaveLength(1);
  },
);

test('a failed read or post waits the recheck time too, and the post is tried again', () => {
  green([5, sha('a')]);
  ready(5, sha('a'), [note(LINE)]);
  postFails = true;
  expect(pass()).toBe(false);
  calls = [];
  expect(pass(1)).toBe(true);
  expect(calls).toEqual([]);
  postFails = false;
  expect(pass(RULING_RECHECK_MS / 60_000 + 1)).toBe(true);
  expect(posts).toHaveLength(1);
  expect(
    JSON.parse(readFileSync(join(root, 'budget-rulings.json'), 'utf8'))['5'],
  ).toMatchObject({ head: sha('a'), done: true, posted: [LINE] });
});

test('the lines are recorded before the post, so a pass killed after it never posts them twice', () => {
  green([5, sha('a')]);
  ready(5, sha('a'), [note(LINE)]);
  const killed: Runner = (command, args, options) => {
    if (args[1] === '--method') {
      run(command, args, options);
      expect(
        JSON.parse(readFileSync(join(root, 'budget-rulings.json'), 'utf8'))[
          '5'
        ],
      ).toMatchObject({ posted: [LINE], done: true });
      throw new Error('killed');
    }
    return run(command, args, options);
  };
  expect(() =>
    budgetRulings({
      run: killed,
      deliveries: join(root, 'pr-check-notices.json'),
      stateFile: join(root, 'budget-rulings.json'),
      now: new Date(NOW),
      out: () => {},
    }),
  ).toThrow('killed');
  pass(RULING_RECHECK_MS / 60_000 + 1);
  expect(posts).toHaveLength(1);
});

test('a pass reads at most RULING_READS heads, and the next pass reads the rest', () => {
  const numbers = Array.from({ length: RULING_READS + 1 }, (_, i) => i + 10);
  green(...numbers.map((number): [number, string] => [number, sha('a')]));
  const listed = () =>
    calls.filter((args) => args[1]?.includes('/runs?')).length;
  pass();
  expect(listed()).toBe(RULING_READS);
  calls = [];
  pass(1);
  expect(listed()).toBe(1);
});
