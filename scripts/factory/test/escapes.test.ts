import { spawnSync } from 'node:child_process';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewTierTable } from '../review-cost.ts';
import { landedBetween } from '../seat-hours.ts';
import { describe, expect, test } from 'vitest';
import {
  ESCAPE_PAGES_PER_PASS,
  escapes,
  issueCauses,
} from '../collectors/escapes.ts';
import {
  causedByOf,
  escapeReport,
  escapesOf,
  landedPulls,
  tierOf,
  weekOf,
} from '../escapes.ts';
import { emptyState, foldLines, type FactoryState } from '../fold.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT_REPO } from '../project.ts';
import type { Runner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const line = (event: Record<string, unknown>) =>
  JSON.stringify({ v: 1, ts: '2026-12-10T00:00:00Z', ...event });

/** A landed product pull request, as the history collector folds it. */
const landed = (
  number: number,
  day: string,
  fields: Record<string, unknown> = {},
  tier?: 1 | 2 | 3,
) =>
  line({
    by: 'collector:history',
    op: 'set',
    subject: `pr:${number}`,
    state: 'landed',
    fields: {
      landed_at: `${day}T12:00:00Z`,
      ...(tier
        ? { reviewTier: { tier, reasons: [], head: 'a'.repeat(40) } }
        : {}),
      ...fields,
    },
  });

const incident = (id: string, fields: Record<string, unknown>) =>
  line({
    by: 'collector:main-safety',
    op: 'note',
    subject: `incident:${id}`,
    note: 'Main CI traced a regression to this landing.',
    fields,
  });

const folded = (...lines: string[]): FactoryState => {
  const state = emptyState();
  foldLines(state, lines);
  return state;
};

describe('causedByOf: the pull requests an issue body names', () => {
  test.each([
    ['Caused by: #4610', [4610]],
    ['Intro\n\nCaused by: #4610, #4611\n\nMore', [4610, 4611]],
    ['caused by: PR #4610', [4610]],
    ['Caused by: #4610 , PR #4611', [4610, 4611]],
    ['Caused by: #4610\r\nCaused by: #4612\r\n', [4610, 4612]],
    ['Caused by: #4610\nCaused by: #4610', [4610]],
  ])('reads %j', (body, numbers) => {
    expect(causedByOf(body)).toEqual(numbers);
  });

  test.each([
    '',
    'No cause known.',
    // Only a line that is all pull request numbers names a cause.
    'The failure is Caused by: #4610 and a race',
    '- Caused by: #4610',
    '`Caused by: #4610`',
    'Caused by: #4610 and #4611',
    'Caused by: #4610, a race in the lock',
    'Caused by: #<PR>',
    'Caused by: #0',
    'Caused by: acme/crewmill#12',
  ])('reads nothing from %j', (body) => {
    expect(causedByOf(body)).toEqual([]);
  });

  test('a missing body names nothing', () => {
    expect(causedByOf(null)).toEqual([]);
    expect(causedByOf(undefined)).toEqual([]);
  });
});

describe('tierOf and weekOf', () => {
  test('a tier is the one the tier collector stored, and nothing else', () => {
    const at = (reviewTier: unknown) => tierOf({ fields: { reviewTier } });
    expect(at({ tier: 1 })).toBe(1);
    expect(at({ tier: 3, reasons: ['migration'] })).toBe(3);
    expect(at(2)).toBe(2);
    expect(at({ tier: 4 })).toBeNull();
    expect(at('deep')).toBeNull();
    expect(at(undefined)).toBeNull();
  });

  test('a week starts on Monday, UTC', () => {
    expect(weekOf('2026-12-07')).toBe('2026-12-07');
    expect(weekOf('2026-12-13')).toBe('2026-12-07');
    expect(weekOf('2026-12-14')).toBe('2026-12-14');
    expect(weekOf('2026-12-31')).toBe('2026-12-28');
    expect(weekOf('2027-01-01')).toBe('2026-12-28');
  });
});

describe('escapesOf: one record per source', () => {
  test('reused pulls keep the original safety miss and review tier in their landing window', () => {
    const time = '2026-12-10T00:00:00Z';
    const cut = line({
      by: 'collector:repository',
      op: 'repository',
      subject: 'collector:repository',
      fields: { id: 209, slug: 'example/new', cut: time },
    });
    const state = folded(
      landed(10, '2026-12-08', {}, 2),
      incident('main-safety-attribution-77', { pull_request: 10 }),
      cut,
      landed(10, '2026-12-11', {}, 1),
    );
    expect(escapesOf(state).size).toBe(0);
    expect(
      landedBetween(state, Date.parse('2026-12-07'), Date.parse('2026-12-12')),
    ).toBe(2);
    const prior = folded(
      landed(10, '2026-12-08', {}, 2),
      incident('main-safety-attribution-77', { pull_request: 10 }),
    );
    expect(escapeReport(state, '2026-12-07', '2026-12-09')).toEqual(
      escapeReport(prior, '2026-12-07', '2026-12-09'),
    );
    expect(reviewTierTable([], state, '2026-12-07', '2026-12-09')).toEqual(
      reviewTierTable([], prior, '2026-12-07', '2026-12-09'),
    );
  });

  test('an issue names a landed pull request through escape_issues', () => {
    const state = folded(
      landed(10, '2026-12-08', { escape_issues: [200, 201] }),
      landed(11, '2026-12-08'),
    );
    expect([...escapesOf(state)]).toEqual([
      [10, { issue: ['#200', '#201'], revert: [], safety: [] }],
    ]);
  });

  test('a landed revert records an escape against the pull request it reverts', () => {
    const state = folded(
      landed(10, '2026-12-08'),
      landed(12, '2026-12-09', { reverts: [10] }),
    );
    expect([...escapesOf(state)]).toEqual([
      [10, { issue: [], revert: ['#12'], safety: [] }],
    ]);
  });

  test('a revert that has not landed records nothing', () => {
    const state = folded(
      landed(10, '2026-12-08'),
      line({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:12',
        state: 'ready',
        fields: { reverts: [10] },
      }),
    );
    expect(escapesOf(state).size).toBe(0);
  });

  test('a revert of a revert puts the first back and is no escape of it', () => {
    const state = folded(
      landed(10, '2026-12-08'),
      landed(12, '2026-12-09', { reverts: [10] }),
      landed(13, '2026-12-10', { reverts: [12] }),
    );
    // #10 escaped by #12. #13 restores #10: it is no escape of #12, and
    // it takes nothing off #10's record.
    expect(
      [...escapesOf(state)].map(([pull, records]) => [pull, records.revert]),
    ).toEqual([[10, ['#12']]]);
  });

  test('a main safety attribution records an escape, whichever incident wrote it', () => {
    const state = folded(
      landed(10, '2026-12-08'),
      landed(11, '2026-12-08'),
      landed(12, '2026-12-08'),
      incident('main-safety-attribution-777', { pull_request: 10 }),
      incident('ci-selection-miss-778', { pull_request: 11 }),
      // Not a safety net record: another incident that happens to name a pull request.
      incident('something-else-9', { pull_request: 12 }),
    );
    expect(
      [...escapesOf(state)].map(([pull, records]) => [pull, records.safety]),
    ).toEqual([
      [10, ['incident:main-safety-attribution-777']],
      [11, ['incident:ci-selection-miss-778']],
    ]);
  });

  test('a number that did not land is no escape', () => {
    const state = folded(
      line({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:20',
        state: 'closed',
        fields: { escape_issues: [200] },
      }),
      incident('main-safety-attribution-777', { pull_request: 999 }),
    );
    expect(escapesOf(state).size).toBe(0);
  });

  test('one pull request named by several records is one escape with each source', () => {
    const state = folded(
      landed(10, '2026-12-08', { escape_issues: [200] }),
      landed(12, '2026-12-09', { reverts: [10] }),
      incident('main-safety-attribution-777', { pull_request: 10 }),
    );
    expect(escapesOf(state).get(10)).toEqual({
      issue: ['#200'],
      revert: ['#12'],
      safety: ['incident:main-safety-attribution-777'],
    });
    expect(escapesOf(state).size).toBe(1);
  });
});

describe('landedPulls', () => {
  test('lands by landed_at, else the state change, and only landed pull requests count', () => {
    const state = folded(
      landed(10, '2026-12-08'),
      line({
        ts: '2026-12-09T08:00:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:11',
        state: 'landed',
      }),
      line({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:12',
        state: 'ready',
      }),
    );
    expect(landedPulls(state)).toEqual([
      { number: 10, day: '2026-12-08', tier: null },
      { number: 11, day: '2026-12-09', tier: null },
    ]);
  });
});

describe('escapeReport: escapes per 100 landed pull requests', () => {
  // Week of 12-07: three deep (one escaped by issue and revert), two light
  // (none), one untiered (escaped by the safety net). Week of 12-14: two
  // standard (one escaped by an issue).
  const state = folded(
    landed(1, '2026-12-07', { escape_issues: [900] }, 3),
    landed(2, '2026-12-08', {}, 3),
    landed(3, '2026-12-13', {}, 3),
    landed(4, '2026-12-08', {}, 1),
    landed(5, '2026-12-09', {}, 1),
    landed(6, '2026-12-10'),
    landed(7, '2026-12-14', { escape_issues: [901] }, 2),
    landed(8, '2026-12-15', {}, 2),
    landed(50, '2026-12-14', { reverts: [1] }),
    incident('main-safety-attribution-1', { pull_request: 6 }),
    // Outside every window below.
    landed(60, '2026-11-30', { escape_issues: [902] }, 3),
  );

  test('counts per tier, per week and per week and tier', () => {
    const report = escapeReport(state, '2026-12-07', '2026-12-20');
    expect(report).toContain(
      'Product pull requests that landed from 2026-12-07 to 2026-12-20 (UTC): 9, of which 3 escaped (33.3 per 100).',
    );
    const rows = report.split('\n').filter((row) => row.startsWith('| '));
    const row = (name: string) =>
      rows.filter((one) => one.startsWith(`| ${name} |`));
    // Landed | Escaped | Per 100 | Issue | Revert | Safety net
    expect(row('Tier 3 deep')).toEqual([
      '| Tier 3 deep | 3 | 1 | 33.3 | 1 | 1 | 0 |',
    ]);
    expect(row('Tier 2 standard')).toEqual([
      '| Tier 2 standard | 2 | 1 | 50.0 | 1 | 0 | 0 |',
    ]);
    expect(row('Tier 1 light')).toEqual([
      '| Tier 1 light | 2 | 0 | 0.0 | 0 | 0 | 0 |',
    ]);
    // The revert #50 landed untiered, and #6 has no tier either.
    expect(row('No tier recorded')).toEqual([
      '| No tier recorded | 2 | 1 | 50.0 | 0 | 0 | 1 |',
    ]);
    expect(row('2026-12-07')).toEqual([
      '| 2026-12-07 | 6 | 2 | 33.3 | 1 | 1 | 1 |',
    ]);
    expect(row('2026-12-14')).toEqual([
      '| 2026-12-14 | 3 | 1 | 33.3 | 1 | 0 | 0 |',
    ]);
    expect(row('2026-12-07 Tier 3 deep')).toEqual([
      '| 2026-12-07 Tier 3 deep | 3 | 1 | 33.3 | 1 | 1 | 0 |',
    ]);
    expect(row('2026-12-14 Tier 2 standard')).toEqual([
      '| 2026-12-14 Tier 2 standard | 2 | 1 | 50.0 | 1 | 0 | 0 |',
    ]);
    expect(report).toContain('- #1 (Tier 3 deep): issue #900; revert #50');
    expect(report).toContain(
      '- #6 (No tier recorded): safety incident:main-safety-attribution-1',
    );
    expect(report).toContain('- #7 (Tier 2 standard): issue #901');
    expect(report).not.toContain('#60');
  });

  test('only the pull requests that landed in the window count', () => {
    const report = escapeReport(state, '2026-12-14', '2026-12-14');
    expect(report).toContain('(UTC): 2, of which 1 escaped (50.0 per 100).');
    expect(report).not.toContain('2026-12-07 Tier');
    // The revert's target landed before the window, so it is not listed here.
    expect(report).not.toContain('- #1 ');
  });

  test('a window with nothing landed says so without dividing by zero', () => {
    const report = escapeReport(state, '2027-01-01', '2027-01-07');
    expect(report).toContain('(UTC): 0, of which 0 escaped (- per 100).');
    expect(report).toContain('None in this window.');
  });
});

describe('the escapes collector', () => {
  const makeRunner = (
    pages: Record<string, unknown[][]>,
    calls: string[] = [],
  ) => {
    const run: Runner = (command, args) => {
      if (command === 'gh' && args[1] === 'rate_limit')
        return {
          code: 0,
          stdout: JSON.stringify({
            resources: {
              core: { limit: 5000, remaining: 5000 },
              graphql: { limit: 5000, remaining: 5000 },
            },
          }),
          stderr: '',
        };
      calls.push(args[1]!);
      const url = new URL(`https://example.test/${args[1]}`);
      const since = decodeURIComponent(url.searchParams.get('since') ?? '');
      const page = Number(url.searchParams.get('page'));
      const listed = pages[since]?.[page - 1] ?? [];
      return { code: 0, stdout: JSON.stringify(listed), stderr: '' };
    };
    return run;
  };
  const issue = (
    number: number,
    body: string,
    extra: Record<string, unknown> = {},
  ) => ({
    number,
    body,
    state: 'closed',
    state_reason: 'completed',
    updated_at: '2026-12-10T09:00:00Z',
    ...extra,
  });
  const context = (
    run: Runner,
    state: FactoryState,
    root: string,
    now = '2026-12-10T10:00:00Z',
  ) => ({
    state,
    run,
    paths: factoryPaths({ FACTORY_HOME: root } as NodeJS.ProcessEnv),
    env: {},
    now: new Date(now),
  });
  const FIRST = '2026-12-07T00:00:00Z';

  test('only a newer dated move resets the issue cursor, including before the first open pass', () => {
    const root = testTempDir('boundary-escapes-');
    const file = join(root, 'escapes-cache.json');
    const state = folded(landed(10, '2026-12-08'));
    const source = {
      v: 1,
      since: '2026-12-08T01:00:00Z',
      issues: { '23': [10] },
    };
    const install = () => {
      writeFileSync(file, JSON.stringify(source));
      utimesSync(file, new Date(source.since), new Date(source.since));
    };
    const run = makeRunner({ [FIRST]: [], [source.since]: [] });
    install();
    state.boundary = { id: 1, slug: 'example/one' };
    expect(
      escapes.collect(context(run, state, root)).observations,
    ).toContainEqual({ subject: 'pr:10', fields: { escape_issues: [23] } });
    install();
    state.boundary = {
      id: 2,
      slug: 'example/two',
      cut: '2026-12-07T00:00:00Z',
      recorded: '2026-12-09T00:00:00Z',
    };
    expect(escapes.collect(context(run, state, root)).observations).toEqual([]);
    expect(JSON.parse(readFileSync(file, 'utf8')).issues).toEqual({});
    install();
    const rebuilt = makeRunner({ [FIRST]: [[issue(24, 'Caused by: #10')]] });
    expect(escapes.collect(context(rebuilt, state, root)).observations).toEqual(
      [{ subject: 'pr:10', fields: { escape_issues: [24] } }],
    );
  });

  test('an issue closed as not planned or as a duplicate is no cause', () => {
    expect(issueCauses(issue(1, 'Caused by: #10'))).toEqual([10]);
    expect(
      issueCauses(issue(1, 'Caused by: #10', { state_reason: 'not_planned' })),
    ).toEqual([]);
    expect(
      issueCauses(issue(1, 'Caused by: #10', { state_reason: 'duplicate' })),
    ).toEqual([]);
    expect(
      issueCauses(
        issue(1, 'Caused by: #10', { state: 'open', state_reason: null }),
      ),
    ).toEqual([10]);
  });

  test('puts each cause on the pull request it names, open or closed issue alike, and skips pull requests and unknown numbers', () => {
    const root = testTempDir('factory-');
    const state = folded(landed(10, '2026-12-08'), landed(11, '2026-12-08'));
    const run = makeRunner({
      [FIRST]: [
        [
          issue(200, 'Flaky.\n\nCaused by: #10'),
          issue(201, 'Red run.\nCaused by: #10, #11', {
            state: 'open',
            state_reason: null,
          }),
          // A pull request in the issue list is no issue.
          { ...issue(202, 'Caused by: #11'), pull_request: {} },
          // No such pull request in the state: nothing is created for it.
          issue(203, 'Caused by: #999'),
          issue(204, 'Nothing known yet.'),
        ],
      ],
    });
    const result = escapes.collect(context(run, state, root));
    expect(result.observations).toEqual([
      { subject: 'pr:10', fields: { escape_issues: [200, 201] } },
      { subject: 'pr:11', fields: { escape_issues: [201] } },
    ]);
    const cache = JSON.parse(
      readFileSync(join(root, 'escapes-cache.json'), 'utf8'),
    ) as { since: string; issues: Record<string, number[]> };
    expect(cache.issues).toEqual({
      '200': [10],
      '201': [10, 11],
      '203': [999],
    });
    // The next pass starts a minute before this one began.
    expect(cache.since).toBe('2026-12-10T09:59:00.000Z');
  });

  test('a pass writes only what the fold has not got, and an edit that drops the line takes the cause off again', () => {
    const root = testTempDir('factory-');
    const first = folded(landed(10, '2026-12-08'));
    escapes.collect(
      context(
        makeRunner({ [FIRST]: [[issue(200, 'Caused by: #10')]] }),
        first,
        root,
      ),
    );
    // The same state with the field folded in: nothing new to write.
    const known = folded(landed(10, '2026-12-08', { escape_issues: [200] }));
    const quiet = escapes.collect(
      context(makeRunner({ '2026-12-10T09:59:00.000Z': [[]] }), known, root),
    );
    expect(quiet.observations).toEqual([]);
    // The issue is edited and no longer names a cause.
    const edited = escapes.collect(
      context(
        makeRunner({
          '2026-12-10T09:59:00.000Z': [
            [issue(200, 'Cause unknown after all.')],
          ],
        }),
        known,
        root,
        '2026-12-10T11:00:00Z',
      ),
    );
    expect(edited.observations).toEqual([
      { subject: 'pr:10', fields: { escape_issues: [] } },
    ]);
  });

  test('a long backlog is read over several pages by time, without skipping at a page start', () => {
    const root = testTempDir('factory-');
    const state = folded(landed(10, '2026-12-08'));
    const full = Array.from({ length: 100 }, (_, index) =>
      issue(300 + index, 'No cause.', {
        updated_at: `2026-12-08T00:00:${String(index % 60).padStart(2, '0')}Z`,
      }),
    );
    full[99] = issue(399, 'No cause.', { updated_at: '2026-12-08T05:00:00Z' });
    const calls: string[] = [];
    const run = makeRunner(
      {
        [FIRST]: [full],
        '2026-12-08T05:00:00Z': [[issue(400, 'Caused by: #10')]],
      },
      calls,
    );
    const result = escapes.collect(context(run, state, root));
    expect(result.observations).toEqual([
      { subject: 'pr:10', fields: { escape_issues: [400] } },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('since=2026-12-08T05%3A00%3A00Z');
    expect(calls[1]).toContain('page=1');
  });

  test('a pass stops at its page limit and the next one carries on from where it got to', () => {
    const root = testTempDir('factory-');
    const state = folded(landed(10, '2026-12-08'));
    const full = (day: string) =>
      Array.from({ length: 100 }, (_, index) =>
        issue(500 + index, 'No cause.', {
          updated_at: `${day}T00:${String(index % 60).padStart(2, '0')}:00Z`,
        }),
      );
    const pages: Record<string, unknown[][]> = {};
    let since = FIRST;
    for (let n = 0; n < ESCAPE_PAGES_PER_PASS; n += 1) {
      const day = `2026-12-${String(8 + n).padStart(2, '0')}`;
      const batch = full(day);
      batch[99] = issue(599, 'No cause.', { updated_at: `${day}T23:00:00Z` });
      pages[since] = [batch];
      since = `${day}T23:00:00Z`;
    }
    const calls: string[] = [];
    escapes.collect(context(makeRunner(pages, calls), state, root));
    expect(calls).toHaveLength(ESCAPE_PAGES_PER_PASS);
    const cache = JSON.parse(
      readFileSync(join(root, 'escapes-cache.json'), 'utf8'),
    ) as { since: string };
    expect(cache.since).toBe(since);
  });

  test('a hundred changes in one second are paged through, not looped on', () => {
    const root = testTempDir('factory-');
    const state = folded(landed(10, '2026-12-08'));
    const same = Array.from({ length: 100 }, (_, index) =>
      issue(600 + index, 'No cause.', { updated_at: FIRST }),
    );
    const calls: string[] = [];
    const run = makeRunner(
      { [FIRST]: [same, [issue(700, 'Caused by: #10')]] },
      calls,
    );
    const result = escapes.collect(context(run, state, root));
    expect(result.observations).toEqual([
      { subject: 'pr:10', fields: { escape_issues: [700] } },
    ]);
    expect(calls[1]).toContain('page=2');
  });

  test('a rate limit skips the pass without reading', () => {
    const root = testTempDir('factory-');
    const run: Runner = () => ({
      code: 0,
      stdout: JSON.stringify({
        resources: { core: { limit: 5000, remaining: 10 } },
      }),
      stderr: '',
    });
    const result = escapes.collect(context(run, emptyState(), root));
    expect(result.skipped).toMatch(/left/);
    expect(result.observations).toEqual([]);
  });

  test('reads the product repository', () => {
    const root = testTempDir('factory-');
    const calls: string[] = [];
    escapes.collect(context(makeRunner({}, calls), emptyState(), root));
    expect(calls[0]).toContain(`repos/${PRODUCT_REPO}/issues?state=all`);
  });
});

describe('crewmill cost escapes', () => {
  const entry = fileURLToPath(new URL('../factory.ts', import.meta.url));
  const cli = (home: string, ...args: string[]) =>
    spawnSync(
      process.execPath,
      ['--experimental-strip-types', entry, 'cost', 'escapes', ...args],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: testTempDir('factory-home-'),
          FACTORY_HOME: home,
          FACTORY_DATA: home,
        },
      },
    );

  test('reports the escapes in the event log for a window', () => {
    const home = testTempDir('factory-escapes-cli-');
    writeFileSync(
      join(home, 'events.jsonl'),
      [
        landed(1, '2026-12-08', { escape_issues: [900] }, 3),
        landed(2, '2026-12-08', {}, 3),
        landed(3, '2026-12-09', { reverts: [2] }, 1),
        incident('main-safety-attribution-5', { pull_request: 3 }),
      ].join('\n') + '\n',
    );
    const result = cli(home, '2026-12-07', '2026-12-13');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'landed from 2026-12-07 to 2026-12-13 (UTC): 3, of which 3 escaped (100.0 per 100).',
    );
    expect(result.stdout).toContain(
      '| Tier 3 deep | 2 | 2 | 100.0 | 1 | 1 | 0 |',
    );
    expect(result.stdout).toContain(
      '| Tier 1 light | 1 | 1 | 100.0 | 0 | 0 | 1 |',
    );
  });

  test.each([
    ['a day that is no date', ['2026-02-30']],
    ['a window that ends before it starts', ['2026-12-10', '2026-12-09']],
    ['too many arguments', ['2026-12-07', '2026-12-08', '2026-12-09']],
  ])('refuses %s', (_name, args) => {
    const result = cli(testTempDir('factory-escapes-cli-'), ...args);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Usage: crewmill cost escapes');
  });
});
