import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { candidates } from '../claims.ts';
import { collect } from '../collect.ts';
import { backlog, collectBacklog } from '../collectors/backlog.ts';
import { appendLines, factoryPaths } from '../log.ts';
import { PRODUCT, PRODUCT_REPO } from '../project.ts';
import type { Runner } from '../runner.ts';
import { current } from '../state.ts';
import { statusLines } from '../status.ts';
import { emptyState } from '../fold.ts';
import { taskStore } from '../task-store/index.ts';
import { input } from './status-fixture.ts';

const now = new Date('2026-12-14T07:00:00Z');
const repoUrl = `https://api.github.com/repos/${PRODUCT_REPO}`;
const endpoint = `repos/${PRODUCT_REPO}/issues`;
const ok = (data: unknown) => ({
  code: 0,
  stdout: JSON.stringify(data),
  stderr: '',
});
const sha = (index: number) => index.toString(16).padStart(40, '0');
/** Main's first commit in the fixture: 2026-12-10, after the issues were first seen open. */
const MAIN_START = Date.parse('2026-12-10T00:00:00Z') / 1000;

interface Fake {
  number: number;
  state: 'open' | 'closed';
  state_reason: string | null;
  body: string;
  title?: string;
  labels?: string[];
  blockedBy?: number[];
  /** Carries no factory label, so the fold never tracks it. */
  untracked?: boolean;
}

const issue = (number: number, extra: Partial<Fake> = {}): Fake => ({
  number,
  state: 'open',
  state_reason: null,
  body: '',
  ...extra,
});

interface FakePull {
  state: 'open' | 'closed';
  merged: boolean;
  base?: string;
  baseRepo?: string;
  /** Simulate HTTP 404 / error on the pull request read. */
  httpError?: string;
}

/**
 * GitHub's issues, main's first-parent log (subjects oldest first) and the
 * factory state's own pull requests and plan tasks, as event lines.
 */
function world(
  issues: Fake[],
  main: string[] = [],
  seed: string[] = [],
  pulls: Record<number, FakePull> = {},
) {
  const paths = factoryPaths({
    FACTORY_HOME: testTempDir('shop-landed-dependency-'),
  });
  // The collector saw each open issue open well before main's landings.
  appendLines(paths, [
    ...issues
      .filter((one) => one.state === 'open' && !one.untracked)
      .map((one) =>
        JSON.stringify({
          v: 1,
          ts: '2026-12-01T00:00:00Z',
          by: 'collector:backlog',
          op: 'set',
          subject: `issue:${one.number}`,
          state: 'open',
        }),
      ),
    ...seed,
  ]);
  const byNumber = new Map(issues.map((one) => [one.number, one]));
  const shape = (one: Fake) => ({
    number: one.number,
    id: 10_000 + one.number,
    title: one.title ?? `Work ${one.number}`,
    labels: (
      one.labels ?? (one.untracked ? [] : ['role:platform', 'wave:factory'])
    ).map((name) => ({
      name,
    })),
    state: one.state,
    state_reason: one.state_reason,
    closed_at: null,
    body: one.body,
    repository_url: repoUrl,
    issue_dependencies_summary: {
      blocked_by: 0,
      total_blocked_by: one.blockedBy?.length ?? 0,
      blocking: 0,
      total_blocking: 0,
    },
  });
  const calls: string[] = [];
  const log = {
    main,
    plansOnly: false,
    failure: undefined as ReturnType<Runner> | undefined,
  };
  const run: Runner = (command, args) => {
    if (command === 'git') {
      if (args[0] === 'diff') {
        calls.push(args.join(' '));
        return (
          log.failure ?? {
            code: 0,
            stdout:
              'docs/plans/a.md\0docs/plans/sub/b.md\0' +
              (log.plansOnly ? '' : 'src/work.ts\0'),
            stderr: '',
          }
        );
      }
      calls.push('git log');
      return {
        code: 0,
        stderr: '',
        stdout: log.main
          .map(
            (subject, index) =>
              `${sha(index + 1)}\t${MAIN_START + index * 60}\t${subject}`,
          )
          .reverse()
          .join('\n'),
      };
    }
    const path = args[1] ?? '';
    calls.push(path);
    if (path === 'rate_limit')
      return ok({ resources: { core: { limit: 5000, remaining: 5000 } } });
    if (path.startsWith(`${endpoint}?state=open&`))
      return ok(issues.filter((one) => one.state === 'open').map(shape));
    if (path.startsWith(`${endpoint}?state=closed&`))
      return ok(issues.filter((one) => one.state === 'closed').map(shape));
    const blocked =
      /\/issues\/(\d+)\/dependencies\/blocked_by\?per_page=100$/.exec(path);
    if (blocked)
      return ok(
        (byNumber.get(Number(blocked[1]))!.blockedBy ?? []).map((n) =>
          shape(byNumber.get(n)!),
        ),
      );
    const single = /\/issues\/(\d+)$/.exec(path);
    if (single) {
      const number = Number(single[1]);
      if (byNumber.has(number)) return ok(shape(byNumber.get(number)!));
      if (number in pulls) {
        const pull = pulls[number]!;
        if (pull.httpError)
          return { code: 1, stdout: '', stderr: pull.httpError };
        return ok({
          number,
          id: 20_000 + number,
          title: `PR ${number}`,
          labels: [],
          state: pull.state,
          body: '',
          repository_url: repoUrl,
          pull_request: {
            url: `${repoUrl}/pulls/${number}`,
          },
        });
      }
    }
    const pullPath = /\/pulls\/(\d+)$/.exec(path);
    if (pullPath) {
      const number = Number(pullPath[1]);
      if (number in pulls) {
        const pull = pulls[number]!;
        if (pull.httpError)
          return { code: 1, stdout: '', stderr: pull.httpError };
        return ok({
          number,
          state: pull.state,
          merged: pull.merged,
          base: {
            ref: pull.base ?? PRODUCT.base,
            ...(pull.baseRepo ? { repo: { full_name: pull.baseRepo } } : {}),
          },
        });
      }
    }
    throw new Error(`unexpected: ${command} ${args.join(' ')}`);
  };
  const sync = () => {
    const result = collect([backlog], { paths, run, now: () => now })[0];
    expect(result?.ok).toBe(true);
    return current(paths);
  };
  return { sync, calls, log, paths, issues };
}

const line = (event: Record<string, unknown>) =>
  JSON.stringify({ v: 1, ts: '2026-12-13T12:00:00Z', ...event });

/** A pull request the github collector saw land, with what its body names. */
const landed = (
  number: number,
  title: string,
  fields: Record<string, unknown>,
) =>
  line({
    by: 'collector:github',
    op: 'set',
    subject: `pr:${number}`,
    state: 'landed',
    title,
    fields: { landed_at: '2026-12-13T12:00:00Z', ...fields },
  });

/** A pull request the github collector sees open, naming what `fields` say. */
const open = (
  number: number,
  fields: Record<string, unknown>,
  state = 'review',
) =>
  line({
    by: 'collector:github',
    op: 'set',
    subject: `pr:${number}`,
    state,
    fields,
  });

const waiting = (state: ReturnType<typeof current>, number: number) =>
  state.subjects[`issue:${number}`]?.fields.waiting_for_issues;
const ends = (state: ReturnType<typeof current>, number: number) =>
  state.subjects[`issue:${number}`]?.fields.dependency_ends;
const claimable = (state: ReturnType<typeof current>) =>
  candidates(state, 'platform', now).map(({ id }) => id);

describe('a dependency wait ends when the prerequisite lands', () => {
  test('a plan listing several issues releases none of their dependents', () => {
    const w = world(
      [
        issue(12),
        issue(13),
        issue(20, { body: 'Depends on: #12' }),
        issue(21, { body: 'Depends on: #13' }),
      ],
      ['Plan the work (#41)'],
      [landed(41, 'Plan the work', { refs: ['issue:12', 'issue:13'] })],
    );
    w.log.plansOnly = true;
    const state = w.sync();
    expect(waiting(state, 20)).toEqual(['12']);
    expect(waiting(state, 21)).toEqual(['13']);
    expect(claimable(state)).not.toContain('20');
    expect(claimable(state)).not.toContain('21');
    expect(w.calls.filter((call) => call.startsWith('diff '))).toEqual([
      `diff --name-only -z --no-relative --no-renames --no-ext-diff --no-textconv ${sha(1)}^1 ${sha(1)} --`,
    ]);
  });

  test.each([
    [{ branch: 'backend/issue-12-work' }, true],
    [{ fixedIssues: [12] }, true],
    [{ closes: [12] }, true],
    [{ branch: 'backend/issue-12-work', foreign_head: true }, false],
    [{ closes: [12], fixedIssues: [] }, false],
    [{ closes: [12], foreign_head: true }, false],
  ] as const)(
    'plan metadata %j releases only with trusted evidence',
    (fields, releases) => {
      const w = world(
        [issue(12), issue(20, { body: 'Depends on: #12' })],
        ['Plan (#41)'],
        [landed(41, 'Plan', { refs: ['issue:12'], ...fields })],
      );
      w.log.plansOnly = true;
      expect(waiting(w.sync(), 20)).toEqual(releases ? [] : ['12']);
      expect(w.calls.some((call) => call.startsWith('diff '))).toBe(!releases);
    },
  );

  test.each([
    { code: 128 },
    { code: 1, signal: 'SIGTERM' },
    { code: 1, stderr: 'spawn failed' },
    { code: 0, signal: 'SIGTERM' },
  ])('unreadable diff %j holds and remembers a release', (failure) => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Work (#41)'],
      [landed(41, 'Work', { refs: ['issue:12'] })],
    );
    expect(waiting(w.sync(), 20)).toEqual([]);
    w.log.failure = { stdout: 'src/work.ts\0', stderr: '', ...failure };
    const state = w.sync();
    expect(waiting(state, 20)).toEqual(['12']);
    expect(state.subjects['issue:20']?.fields.dependencies_seen_ended).toEqual([
      '12',
    ]);
  });

  test('a dependent of an open issue whose pull request landed on main is dispatched', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Earlier work (#40)', 'Add the store (#41)'],
      [landed(41, 'Add the store', { refs: ['issue:12'] })],
    );
    const state = w.sync();
    expect(state.subjects['issue:12']?.state).toBe('open');
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '12', by: 'landed', pr: '41' }]);
    expect(claimable(state)).toContain('20');
  });

  test('a dependent of an open issue with no landed pull request still waits', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Other work (#41)'],
      [
        // Another issue's landing, and an open pull request naming 12.
        landed(41, 'Other work', { refs: ['issue:13'] }),
        line({
          by: 'collector:github',
          op: 'set',
          subject: 'pr:42',
          state: 'ready',
          fields: { refs: ['issue:12'] },
        }),
      ],
    );
    const state = w.sync();
    expect(waiting(state, 20)).toEqual(['12']);
    expect(ends(state, 20)).toBeUndefined();
    expect(claimable(state)).not.toContain('20');
    // No landing names 12, so main is not read.
    expect(w.calls).not.toContain('git log');
  });

  test('a landing with a pull request still open on the prerequisite is a step, not its end', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Add the store (#41)'],
      [
        landed(41, 'Add the store', { refs: ['issue:12'] }),
        open(42, { refs: ['issue:12'] }, 'draft'),
      ],
    );
    expect(waiting(w.sync(), 20)).toEqual(['12']);
    // No landing judged, so main is not read.
    expect(w.calls).not.toContain('git log');
    appendLines(w.paths, [
      line({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:42',
        state: 'closed',
      }),
    ]);
    const state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '12', by: 'landed', pr: '41' }]);
  });

  test("a fork's open pull request naming the prerequisite holds no dependent", () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Add the store (#41)'],
      [
        landed(41, 'Add the store', { refs: ['issue:12'] }),
        open(46, { refs: ['issue:12'], foreign_head: true }),
      ],
    );
    expect(waiting(w.sync(), 20)).toEqual([]);
  });

  test('a landing while a session still holds a live claim on the prerequisite ends no wait', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Add the store (#41)'],
      [
        landed(41, 'Add the store', { refs: ['issue:12'] }),
        line({
          by: 'platform:1a2b3c4d',
          op: 'set',
          subject: 'issue:12',
          fields: {
            claimed_by: 'platform:1a2b3c4d',
            claim_until: '2026-12-14T09:00:00Z',
          },
        }),
      ],
    );
    expect(waiting(w.sync(), 20)).toEqual(['12']);
  });

  test('work started on the prerequisite after its landing ended the wait does not hold the dependent again', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Add the store (#41)'],
      [landed(41, 'Add the store', { refs: ['issue:12'] })],
    );
    expect(waiting(w.sync(), 20)).toEqual([]);
    // The later check failed: a fix opens on the prerequisite.
    appendLines(w.paths, [open(45, { refs: ['issue:12'] }, 'draft')]);
    const state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '12', by: 'landed', pr: '41' }]);
  });

  test('a prerequisite reopened for a fix does not hold the dependent its close released', () => {
    const prerequisite = issue(12, {
      state: 'closed',
      state_reason: 'completed',
    });
    const w = world(
      [prerequisite, issue(20, { body: 'Depends on: #12' })],
      ['Add the store (#41)'],
      [landed(41, 'Add the store', { refs: ['issue:12'] })],
    );
    expect(ends(w.sync(), 20)).toEqual([{ issue: '12', by: 'closed' }]);
    Object.assign(prerequisite, { state: 'open', state_reason: 'reopened' });
    appendLines(w.paths, [open(45, { refs: ['issue:12'] }, 'draft')]);
    const state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '12', by: 'landed', pr: '41' }]);
  });

  test('a pull request merged into another branch ends no wait', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Other work (#40)'],
      [landed(41, 'Add the store', { refs: ['issue:12'] })],
    );
    const state = w.sync();
    expect(waiting(state, 20)).toEqual(['12']);
  });

  test('a prerequisite whose only landed pull request is reverted holds its dependents again', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Add the store (#41)'],
      [landed(41, 'Add the store', { refs: ['issue:12'] })],
    );
    expect(claimable(w.sync())).toContain('20');
    w.log.main = ['Add the store (#41)', 'Revert "Add the store" (#43)'];
    appendLines(w.paths, [
      landed(43, 'Revert "Add the store"', { refs: ['issue:12'] }),
    ]);
    const state = w.sync();
    expect(waiting(state, 20)).toEqual(['12']);
    expect(ends(state, 20)).toBeUndefined();
    expect(claimable(state)).not.toContain('20');
  });

  test('one standing landing still ends the wait when another was reverted', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      [
        'Add the store (#41)',
        'Revert "Add the store" (#43)',
        'Store again (#44)',
      ],
      [
        landed(41, 'Add the store', { refs: ['issue:12'] }),
        landed(43, 'Revert "Add the store"', {}),
        landed(44, 'Store again', { refs: ['issue:12'] }),
      ],
    );
    expect(ends(w.sync(), 20)).toEqual([
      { issue: '12', by: 'landed', pr: '44' },
    ]);
  });

  test('the end names the latest standing landing, the one that left no work under way', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Add the store (#41)', 'Finish the store (#44)'],
      [
        landed(44, 'Finish the store', { refs: ['issue:12'] }),
        landed(41, 'Add the store', { refs: ['issue:12'] }),
      ],
    );
    expect(ends(w.sync(), 20)).toEqual([
      { issue: '12', by: 'landed', pr: '44' },
    ]);
  });

  test('a revert main cannot match judges no landing, so the dependent waits', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Add the store (#41)', 'Revert "Something unknown" (#43)'],
      [landed(41, 'Add the store', { refs: ['issue:12'] })],
    );
    expect(waiting(w.sync(), 20)).toEqual(['12']);
  });

  test('a closed prerequisite releases as today, without reading main', () => {
    const w = world([
      issue(11, { state: 'closed', state_reason: 'completed' }),
      issue(20, { body: 'Depends on: #11' }),
    ]);
    const state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '11', by: 'closed' }]);
    expect(claimable(state)).toContain('20');
    expect(w.calls).not.toContain('git log');
  });

  test('a prerequisite closed as not planned keeps its dependents waiting, landed or not', () => {
    const w = world(
      [
        issue(13, { state: 'closed', state_reason: 'not_planned' }),
        issue(20, { body: 'Depends on: #13' }),
      ],
      ['Add the store (#41)'],
      [landed(41, 'Add the store', { refs: ['issue:13'] })],
    );
    expect(waiting(w.sync(), 20)).toEqual(['13']);
  });

  test('a GitHub "blocked by" prerequisite ends by its landing too', () => {
    const w = world(
      [issue(12), issue(20, { blockedBy: [12] })],
      ['Add the store (#41)'],
      [landed(41, 'Add the store', { fixedIssues: [12] })],
    );
    const state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '12', by: 'landed', pr: '41' }]);
  });

  test('main is read once a pass, however many dependents share prerequisites', () => {
    const w = world(
      [
        issue(12),
        issue(14),
        issue(20, { body: 'Depends on: #12, #14' }),
        issue(21, { body: 'Depends on: #12' }),
      ],
      ['Add the store (#41)'],
      [landed(41, 'Add the store', { refs: ['issue:12'] })],
    );
    const state = w.sync();
    expect(waiting(state, 20)).toEqual(['14']);
    expect(waiting(state, 21)).toEqual([]);
    expect(w.calls.filter((call) => call === 'git log')).toHaveLength(1);
  });

  test('a plan-task prerequisite ends when its plan task is done', () => {
    const planIssue = issue(15, {
      title: '2b-E1-01 Build the store',
      labels: ['type:task', 'role:platform', 'wave:2b'],
    });
    const w = world(
      [planIssue, issue(20, { body: 'Depends on: #15' })],
      ['Part of the store (#41)'],
      [
        // One criterion landed; a draft for the rest names the plan task.
        landed(41, 'Part of the store', {
          refs: ['issue:15', 'task:2b-E1-01'],
          linkCriteria: ['2b-E1-01.AC1'],
        }),
        open(42, { refs: ['task:2b-E1-01'] }, 'draft'),
      ],
    );
    expect(waiting(w.sync(), 20)).toEqual(['15']);
    appendLines(w.paths, [
      line({
        by: 'collector:plan',
        op: 'set',
        subject: 'task:2b-E1-01',
        state: 'done',
      }),
    ]);
    const state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([
      { issue: '15', by: 'plan-task', task: '2b-E1-01' },
    ]);
  });

  test('a plan-task prerequisite with only some of its criteria landed still waits, with nothing under way', () => {
    const planIssue = issue(15, {
      title: '2b-E1-01 Build the store',
      labels: ['type:task', 'role:platform', 'wave:2b'],
    });
    const w = world(
      [planIssue, issue(20, { body: 'Depends on: #15' })],
      ['Part of the store (#41)'],
      [
        line({
          by: 'collector:plan',
          op: 'set',
          subject: 'task:2b-E1-01',
          state: 'next',
          fields: { criteria: ['2b-E1-01.AC1', '2b-E1-01.AC2'] },
        }),
        landed(41, 'Part of the store', {
          refs: ['issue:15', 'task:2b-E1-01'],
          linkCriteria: ['2b-E1-01.AC1'],
        }),
      ],
    );
    const state = w.sync();
    expect(waiting(state, 20)).toEqual(['15']);
    expect(ends(state, 20)).toBeUndefined();
  });

  test('a landing from before the prerequisite was reopened does not release a new dependent', () => {
    const prerequisite = issue(12, {
      state: 'closed',
      state_reason: 'completed',
    });
    const w = world(
      [prerequisite, issue(20, { body: 'Depends on: #12' })],
      ['Add the store (#41)'],
      [landed(41, 'Add the store', { refs: ['issue:12'] })],
    );
    w.sync();
    // Broken again: reopened, and a new task names it before anyone claims it.
    Object.assign(prerequisite, { state: 'open', state_reason: 'reopened' });
    w.issues.push(issue(21, { body: 'Depends on: #12' }));
    const state = w.sync();
    expect(waiting(state, 21)).toEqual(['12']);
    expect(claimable(state)).not.toContain('21');
    // The dependent its close released keeps its release.
    expect(waiting(state, 20)).toEqual([]);
    // Next pass, with the reopening folded, the new dependent still waits.
    expect(waiting(w.sync(), 21)).toEqual(['12']);
  });

  test('an untracked prerequisite GitHub says was reopened ends by no landing from before', () => {
    const w = world(
      [
        issue(12, { untracked: true, state_reason: 'reopened' }),
        issue(13, { untracked: true }),
        issue(20, { body: 'Depends on: #12' }),
        issue(21, { body: 'Depends on: #13' }),
      ],
      ['Fix the store (#41)', 'Fix the cache (#42)'],
      [
        landed(41, 'Fix the store', { refs: ['issue:12'] }),
        landed(42, 'Fix the cache', { refs: ['issue:13'] }),
      ],
    );
    const state = w.sync();
    expect(state.subjects['issue:12']).toBeUndefined();
    expect(waiting(state, 20)).toEqual(['12']);
    // One never reopened has no known opening, so its landing counts.
    expect(ends(state, 21)).toEqual([{ issue: '13', by: 'landed', pr: '42' }]);
  });

  test('a pass that cannot read main holds the dependent but keeps that its prerequisite ended', () => {
    const w = world(
      [issue(12), issue(20, { body: 'Depends on: #12' })],
      ['Add the store (#41)'],
      [landed(41, 'Add the store', { refs: ['issue:12'] })],
    );
    expect(waiting(w.sync(), 20)).toEqual([]);
    // A revert main cannot match: nothing is judged until it is answered.
    w.log.main = ['Add the store (#41)', 'Revert "Something unknown" (#43)'];
    let state = w.sync();
    expect(waiting(state, 20)).toEqual(['12']);
    expect(ends(state, 20)).toBeUndefined();
    // Answered, while a fix for the prerequisite's later check is open.
    w.log.main = ['Add the store (#41)'];
    appendLines(w.paths, [open(45, { refs: ['issue:12'] }, 'draft')]);
    state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '12', by: 'landed', pr: '41' }]);
  });

  test('crewmill status says how each dependency ended', () => {
    const planIssue = issue(15, {
      title: '2b-E1-01 Build the store',
      labels: ['type:task', 'role:platform', 'wave:2b'],
    });
    const w = world(
      [
        issue(11, { state: 'closed', state_reason: 'completed' }),
        issue(12),
        issue(14),
        planIssue,
        issue(20, { body: 'Depends on: #11, #12, #15' }),
        issue(21, { body: 'Depends on: #11, #14' }),
        issue(22),
      ],
      ['Add the store (#41)'],
      [
        landed(41, 'Add the store', { refs: ['issue:12'] }),
        line({
          by: 'collector:plan',
          op: 'set',
          subject: 'task:2b-E1-01',
          state: 'done',
        }),
      ],
    );
    const text = statusLines(input({ state: w.sync(), now })).join('\n');
    expect(text).toContain('Dependencies ended: 2');
    expect(text).toContain(
      '#20: #11 closed, #12 landed in PR #41, #15 plan task 2b-E1-01 done (Work 20)',
    );
    expect(text).toContain('#21: #11 closed; still waits for #14 (Work 21)');
    // The issue with a landing or plan end comes first.
    expect(text.indexOf('#20: #11 closed')).toBeLessThan(
      text.indexOf('#21: #11 closed'),
    );
  });
});

describe('a dependency wait on a pull request number #N', () => {
  test('a merged pull request in state targeting the base branch clears waiting_for_issues and allows dispatch', () => {
    const w = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Add the store (#41)'],
      [landed(41, 'Add the store', {})],
    );
    const state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '41', by: 'landed', pr: '41' }]);
    expect(state.subjects['issue:20']?.fields.dependencies_seen_ended).toEqual([
      '41',
    ]);
    expect(claimable(state)).toContain('20');
    // Already tracked in state, so no per-issue or per-PR GitHub call is needed.
    expect(
      w.calls.some(
        (call) => call.endsWith('/issues/41') || call.endsWith('/pulls/41'),
      ),
    ).toBe(false);
    const text = statusLines(input({ state, now })).join('\n');
    expect(text).toContain('#20: PR #41 landed (Work 20)');
  });

  test('a merged pull request not in state targeting the base branch clears waiting_for_issues via GitHub', () => {
    const w = world(
      [
        issue(20, { body: 'Depends on: #41' }),
        issue(21, { body: 'Depends on: #41' }),
      ],
      ['Add the store (#41)'],
      [],
      {
        41: {
          state: 'closed',
          merged: true,
          base: PRODUCT.base,
          baseRepo: PRODUCT_REPO,
        },
      },
    );
    const state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(waiting(state, 21)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '41', by: 'landed', pr: '41' }]);
    expect(claimable(state)).toContain('20');
    expect(claimable(state)).toContain('21');
    // Shared across dependents: at most one pull read per pass.
    expect(w.calls.filter((call) => call.endsWith('/pulls/41'))).toHaveLength(
      1,
    );
  });

  test('an open pull request keeps the dependent issue waiting (in state and on GitHub)', () => {
    const inState = world(
      [issue(20, { body: 'Depends on: #41' })],
      [],
      [open(41, { github_open: true }, 'review')],
    );
    const stateFromState = inState.sync();
    expect(waiting(stateFromState, 20)).toEqual(['41']);
    expect(ends(stateFromState, 20)).toBeUndefined();
    expect(claimable(stateFromState)).not.toContain('20');
    expect(inState.calls).not.toContain('git log');

    const onGitHub = world([issue(20, { body: 'Depends on: #41' })], [], [], {
      41: { state: 'open', merged: false, base: PRODUCT.base },
    });
    const stateFromGitHub = onGitHub.sync();
    expect(waiting(stateFromGitHub, 20)).toEqual(['41']);
    expect(ends(stateFromGitHub, 20)).toBeUndefined();
    expect(claimable(stateFromGitHub)).not.toContain('20');
    expect(onGitHub.calls).not.toContain('git log');
  });

  test('a closed-unmerged pull request keeps the dependent issue waiting (in state and on GitHub)', () => {
    const inState = world(
      [issue(20, { body: 'Depends on: #41' })],
      [],
      [
        line({
          by: 'collector:github',
          op: 'set',
          subject: 'pr:41',
          state: 'closed',
          fields: { merged: false },
        }),
      ],
    );
    const stateFromState = inState.sync();
    expect(waiting(stateFromState, 20)).toEqual(['41']);
    expect(ends(stateFromState, 20)).toBeUndefined();
    expect(claimable(stateFromState)).not.toContain('20');

    const onGitHub = world([issue(20, { body: 'Depends on: #41' })], [], [], {
      41: { state: 'closed', merged: false, base: PRODUCT.base },
    });
    const stateFromGitHub = onGitHub.sync();
    expect(waiting(stateFromGitHub, 20)).toEqual(['41']);
    expect(ends(stateFromGitHub, 20)).toBeUndefined();
    expect(claimable(stateFromGitHub)).not.toContain('20');
  });

  test('a pull request merged into a non-base branch keeps the dependent issue waiting (in state and on GitHub)', () => {
    const inState = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Other work (#40)'],
      [landed(41, 'Release fix', {})],
    );
    const stateFromState = inState.sync();
    expect(waiting(stateFromState, 20)).toEqual(['41']);
    expect(ends(stateFromState, 20)).toBeUndefined();
    expect(claimable(stateFromState)).not.toContain('20');

    const onGitHub = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Other work (#40)'],
      [],
      { 41: { state: 'closed', merged: true, base: 'release/1' } },
    );
    const stateFromGitHub = onGitHub.sync();
    expect(waiting(stateFromGitHub, 20)).toEqual(['41']);
    expect(ends(stateFromGitHub, 20)).toBeUndefined();
    expect(claimable(stateFromGitHub)).not.toContain('20');
    expect(onGitHub.calls).not.toContain('git log');
  });

  test('a merged base pull request that was reverted on main keeps the dependent issue waiting', () => {
    const inState = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Add the store (#41)', 'Revert "Add the store" (#43)'],
      [
        landed(41, 'Add the store', {}),
        landed(43, 'Revert "Add the store"', {}),
      ],
    );
    expect(waiting(inState.sync(), 20)).toEqual(['41']);

    const onGitHub = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Add the store (#41)', 'Revert "Add the store" (#43)'],
      [],
      { 41: { state: 'closed', merged: true, base: PRODUCT.base } },
    );
    expect(waiting(onGitHub.sync(), 20)).toEqual(['41']);
  });

  test('unreadable main holds a PR dependency wait and remembers a prior end (in state and on GitHub)', () => {
    const inState = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Add the store (#41)'],
      [landed(41, 'Add the store', {})],
    );
    expect(waiting(inState.sync(), 20)).toEqual([]);
    inState.log.main = [
      'Add the store (#41)',
      'Revert "Something unknown" (#43)',
    ];
    const heldInState = inState.sync();
    expect(waiting(heldInState, 20)).toEqual(['41']);
    expect(
      heldInState.subjects['issue:20']?.fields.dependencies_seen_ended,
    ).toEqual(['41']);

    const onGitHub = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Add the store (#41)'],
      [],
      { 41: { state: 'closed', merged: true, base: PRODUCT.base } },
    );
    expect(waiting(onGitHub.sync(), 20)).toEqual([]);
    onGitHub.log.main = [
      'Add the store (#41)',
      'Revert "Something unknown" (#43)',
    ];
    const heldOnGitHub = onGitHub.sync();
    expect(waiting(heldOnGitHub, 20)).toEqual(['41']);
    expect(
      heldOnGitHub.subjects['issue:20']?.fields.dependencies_seen_ended,
    ).toEqual(['41']);
  });

  test('an untracked merged base PR absent from local main waits until main holds the landing', () => {
    const w = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Other work (#40)'],
      [],
      { 41: { state: 'closed', merged: true, base: PRODUCT.base } },
    );
    expect(waiting(w.sync(), 20)).toEqual(['41']);
    w.log.main = ['Other work (#40)', 'Add the store (#41)'];
    const state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '41', by: 'landed', pr: '41' }]);
  });

  test('collectBacklog without mainLog fails closed for a merged pull request', () => {
    const run: Runner = (_command, args) => {
      const path = args[1] ?? '';
      if (path.startsWith(`${endpoint}?state=open&`))
        return ok([
          {
            number: 20,
            id: 10_020,
            title: 'Work 20',
            labels: [{ name: 'role:platform' }, { name: 'wave:factory' }],
            state: 'open',
            state_reason: null,
            closed_at: null,
            body: 'Depends on: #41',
            repository_url: repoUrl,
            issue_dependencies_summary: {
              blocked_by: 0,
              total_blocked_by: 0,
              blocking: 0,
              total_blocking: 0,
            },
          },
        ]);
      if (path.startsWith(`${endpoint}?state=closed&`)) return ok([]);
      if (path.endsWith('/issues/41'))
        return ok({
          number: 41,
          id: 20_041,
          title: 'PR 41',
          labels: [],
          state: 'closed',
          body: '',
          repository_url: repoUrl,
          pull_request: { url: `${repoUrl}/pulls/41` },
        });
      if (path.endsWith('/pulls/41'))
        return ok({
          number: 41,
          state: 'closed',
          merged: true,
          base: { ref: PRODUCT.base },
        });
      throw new Error(`unexpected: ${path}`);
    };
    const observations = collectBacklog(
      taskStore(run),
      emptyState(),
      undefined,
      now,
      undefined,
      run,
    );
    const dep = observations.find((obs) => obs.subject === 'issue:20');
    expect(dep?.fields?.waiting_for_issues).toEqual(['41']);
  });

  test('a standing revert pull request clears a direct Depends on wait until it is itself reverted', () => {
    const inState = world(
      [issue(20, { body: 'Depends on: #43' })],
      ['Add the store (#41)', 'Revert "Add the store" (#43)'],
      [
        landed(41, 'Add the store', {}),
        landed(43, 'Revert "Add the store"', {}),
      ],
    );
    const cleared = inState.sync();
    expect(waiting(cleared, 20)).toEqual([]);
    expect(ends(cleared, 20)).toEqual([
      { issue: '43', by: 'landed', pr: '43' },
    ]);
    // Once the revert PR itself is reverted (reapplied), the wait resumes.
    inState.log.main = [
      'Add the store (#41)',
      'Revert "Add the store" (#43)',
      'Reapply "Add the store" (#44)',
    ];
    appendLines(inState.paths, [landed(44, 'Reapply "Add the store"', {})]);
    expect(waiting(inState.sync(), 20)).toEqual(['43']);

    const onGitHub = world(
      [issue(20, { body: 'Depends on: #43' })],
      ['Add the store (#41)', 'Revert "Add the store" (#43)'],
      [],
      { 43: { state: 'closed', merged: true, base: PRODUCT.base } },
    );
    const clearedGitHub = onGitHub.sync();
    expect(waiting(clearedGitHub, 20)).toEqual([]);
    expect(ends(clearedGitHub, 20)).toEqual([
      { issue: '43', by: 'landed', pr: '43' },
    ]);
  });

  test('existing issue rules (open, not_planned, duplicate) and mistaken pr subjects are preserved', () => {
    const w = world(
      [
        issue(11, { state: 'closed', state_reason: 'completed' }),
        issue(12),
        issue(13, { state: 'closed', state_reason: 'not_planned' }),
        issue(14, { state: 'closed', state_reason: 'duplicate' }),
        issue(20, { body: 'Depends on: #11, #12, #13, #14, #41' }),
      ],
      ['Add the store (#41)'],
      [
        landed(41, 'Add the store', {}),
        // Agent mistakenly wrote a pr: subject for completed issue #11.
        line({
          by: 'platform:1a2b3c4d',
          op: 'set',
          subject: 'pr:11',
          state: 'blocked',
        }),
      ],
    );
    const state = w.sync();
    expect(waiting(state, 20)).toEqual(['12', '13', '14']);
    expect(ends(state, 20)).toEqual([
      { issue: '11', by: 'closed' },
      { issue: '41', by: 'landed', pr: '41' },
    ]);
    // Issues 13 and 14 are known closed issues, so no pull lookups happen for them.
    expect(
      w.calls.some(
        (call) => call.endsWith('/pulls/13') || call.endsWith('/pulls/14'),
      ),
    ).toBe(false);
  });

  test('a not_a_pr subject does not hide a completed issue', () => {
    const w = world(
      [
        issue(11, {
          state: 'closed',
          state_reason: 'completed',
          labels: ['wave:other'],
        }),
        issue(20, { body: 'Depends on: #11' }),
      ],
      [],
      [
        line({
          by: 'collector:github',
          op: 'set',
          subject: 'pr:11',
          state: 'closed',
          fields: { merged: false, not_a_pr: true },
        }),
      ],
    );
    const state = w.sync();
    expect(waiting(state, 20)).toEqual([]);
    expect(ends(state, 20)).toEqual([{ issue: '11', by: 'closed' }]);
  });

  test('a pull request error, open state, or foreign base repository keeps the dependent issue waiting', () => {
    const failed = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Add the store (#41)'],
      [],
      { 41: { state: 'closed', merged: true, httpError: 'HTTP 502' } },
    );
    expect(waiting(failed.sync(), 20)).toEqual(['41']);

    const inconsistent = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Add the store (#41)'],
      [],
      { 41: { state: 'open', merged: true, base: PRODUCT.base } },
    );
    expect(waiting(inconsistent.sync(), 20)).toEqual(['41']);

    const foreign = world(
      [issue(20, { body: 'Depends on: #41' })],
      ['Add the store (#41)'],
      [],
      {
        41: {
          state: 'closed',
          merged: true,
          base: PRODUCT.base,
          baseRepo: 'acme/other',
        },
      },
    );
    expect(waiting(foreign.sync(), 20)).toEqual(['41']);
  });
});
