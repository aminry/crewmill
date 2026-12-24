import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  classifyFiles,
  classifyReviewTier,
  DEEP_FILES,
  DEEP_LINES,
  LABEL_REASON,
  parseGitDiff,
  raiseTier,
  readStoredTier,
  STANDARD_FILES,
  STANDARD_LINES,
  type StoredTier,
  type TierFile,
  weakeningFacts,
} from '../review-tier.ts';
import { emptyState, foldLines } from '../fold.ts';
import { FACTORY, G6_APPROVAL, PRODUCT_REPO } from '../project.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import { reviewTierTable } from '../review-cost.ts';
import type { ReviewRequest } from '../review-request.ts';
import {
  replayRows,
  replayReport,
  shares,
  type ReplayRow,
} from '../review-tier-replay.ts';

const file = (
  filename: string,
  patch: string,
  extra: Partial<TierFile> = {},
): TierFile => ({
  filename,
  additions: patch.split('\n').filter((line) => line.startsWith('+')).length,
  deletions: patch.split('\n').filter((line) => line.startsWith('-')).length,
  patch,
  ...extra,
});
const lines = (prefix: '+' | '-', ...text: string[]) =>
  text.map((line) => `${prefix}${line}`).join('\n');
const classify = (files: TierFile[], rest = {}) =>
  classifyReviewTier({
    files,
    guardedPath: false,
    labelNeedsG6: false,
    ...rest,
  });
/** A change of this many lines in this many files, nothing guarded. */
const sized = (lineCount: number, fileCount: number) =>
  Array.from({ length: fileCount }, (_, index) => ({
    filename: `src/file-${index}.ts`,
    additions: index === 0 ? lineCount - (fileCount - 1) : 1,
    deletions: 0,
  }));
const head = 'a'.repeat(40);

describe('the tier rules, one case each', () => {
  test('a guarded, protected, CI or migration path is deep', () => {
    const result = classify(sized(3, 1), { guardedPath: true });
    expect(result.tier).toBe(3);
    expect(result.reasons).toEqual([
      'guarded, protected, CI or migration path',
    ]);
  });

  test('a needs-g6 or risk label is deep, with the label as the first reason', () => {
    const result = classify(sized(3, 1), { labelNeedsG6: true });
    expect(result).toEqual({ tier: 3, reasons: [LABEL_REASON] });
    // A change that is deep anyway keeps its own reasons after the label.
    expect(
      classify(sized(3, 1), { labelNeedsG6: true, guardedPath: true }).reasons,
    ).toEqual([LABEL_REASON, 'guarded, protected, CI or migration path']);
  });

  test('more assertion lines removed than added in test files is deep', () => {
    const result = classify([
      file(
        'src/a.test.ts',
        [
          lines('-', '  expect(a).toBe(1);', '  expect(b).toBe(2);'),
          lines('+', '  expect(a).toBe(1);'),
        ].join('\n'),
      ),
    ]);
    expect(result.tier).toBe(3);
    expect(result.reasons).toEqual([
      'assertions weakened: 2 assertion lines removed, 1 added in test files',
    ]);
  });

  test('five assertion lines removed is deep even when as many are added', () => {
    const five = Array.from(
      { length: 5 },
      (_, i) => `  expect(x${i}).toBe(${i});`,
    );
    const patch = [
      lines('-', ...five),
      lines('+', ...five.map((l) => `${l} // moved`)),
    ].join('\n');
    const result = classify([file('src/a.test.ts', patch)]);
    expect(result.tier).toBe(3);
    expect(result.reasons).toEqual([
      'assertions weakened: 5 assertion lines removed (5 or more)',
    ]);
    // Four removed and four added is a rewrite, not a weakening.
    const four = five.slice(0, 4);
    expect(
      classify([
        file(
          'src/a.test.ts',
          [
            lines('-', ...four),
            lines('+', ...four.map((l) => `${l} // moved`)),
          ].join('\n'),
        ),
      ]).tier,
    ).toBe(1);
  });

  test.each([
    ["  test.skip('a', () => {});", 'skip'],
    ["  it.only('a', () => {});", 'only'],
    ["  test.fixme('a', () => {});", 'fixme'],
    ["  xit('a', () => {});", 'xit'],
  ])('a %s added to a test file is deep (%s)', (added) => {
    const result = classify([file('e2e/a.spec.ts', lines('+', added))]);
    expect(result.tier).toBe(3);
    expect(result.reasons).toEqual([
      'assertions weakened: skip, only or fixme added in 1 file',
    ]);
  });

  test('a skip that is removed, or added outside a test file, is not a weakening', () => {
    expect(
      classify([
        file('src/a.test.ts', lines('-', "  test.skip('a', () => {});")),
      ]).tier,
    ).toBe(1);
    expect(
      classify([file('src/array.ts', lines('+', 'list.skip(2);'))]).tier,
    ).toBe(1);
  });

  test.each([
    ['tolerance', '    maxDiffPixels: 200,'],
    ['threshold', '  threshold: 0.3,'],
    ['retries', '  retries: 2,'],
    ['budget', 'const budget = 1200;'],
    ['cap', 'export const BUNDLE_CAP = 1; // cap'],
  ])('a %s line changed in any file is deep', (_word, line) => {
    for (const sign of ['+', '-'] as const) {
      const result = classify([file('config/settings.ts', lines(sign, line))]);
      expect(result.tier).toBe(3);
      expect(result.reasons).toEqual([
        'assertions weakened: a tolerance, threshold, retries, budget or cap line changed in 1 file',
      ]);
    }
  });

  test('any line of a file that holds only limits counts as a limit changed', () => {
    const result = classify([
      file('budgets/bundle.json', lines('+', '  "aggregate": 98433,')),
    ]);
    expect(result.tier).toBe(3);
  });

  test('limit words in prose or in a longer word are not limit lines', () => {
    expect(
      classify([
        file('docs/notes.md', lines('+', 'The budget and the cap moved.')),
      ]).tier,
    ).toBe(1);
    expect(
      classify([file('src/a.ts', lines('+', 'const escape = capture();'))])
        .tier,
    ).toBe(1);
  });

  test('over 1000 changed lines, or over 15 files, is deep, and the limit is exclusive', () => {
    expect(classify(sized(DEEP_LINES, 3)).tier).toBe(2);
    const lineResult = classify(sized(DEEP_LINES + 1, 3));
    expect(lineResult).toEqual({
      tier: 3,
      reasons: [`${DEEP_LINES + 1} changed lines (over ${DEEP_LINES})`],
    });
    expect(classify(sized(20, DEEP_FILES)).tier).toBe(2);
    expect(classify(sized(20, DEEP_FILES + 1))).toEqual({
      tier: 3,
      reasons: [`${DEEP_FILES + 1} files (over ${DEEP_FILES})`],
    });
  });

  test('over 100 changed lines, or over 5 files, is standard, and the limit is exclusive', () => {
    expect(classify(sized(STANDARD_LINES, 2)).tier).toBe(1);
    expect(classify(sized(STANDARD_LINES + 1, 2))).toEqual({
      tier: 2,
      reasons: [`${STANDARD_LINES + 1} changed lines (over ${STANDARD_LINES})`],
    });
    expect(classify(sized(10, STANDARD_FILES)).tier).toBe(1);
    expect(classify(sized(10, STANDARD_FILES + 1))).toEqual({
      tier: 2,
      reasons: [`${STANDARD_FILES + 1} files (over ${STANDARD_FILES})`],
    });
  });

  test('everything else is light', () => {
    expect(classify(sized(40, 3))).toEqual({
      tier: 1,
      reasons: ['40 changed lines in 3 files, nothing guarded'],
    });
  });

  test('a deep change names every reason, and no reason holds a file name', () => {
    const result = classify(
      [
        file('src/a.test.ts', lines('-', '  expect(a).toBe(1);')),
        ...sized(2000, 20),
      ],
      { guardedPath: true, labelNeedsG6: true },
    );
    expect(result.tier).toBe(3);
    expect(result.reasons).toHaveLength(5);
    expect(result.reasons.join('\n')).not.toMatch(/src\//);
  });

  test('a file whose patch GitHub left out is judged by its size alone', () => {
    const files: TierFile[] = [
      { filename: 'big.test.ts', additions: 4000, deletions: 3000 },
    ];
    expect(weakeningFacts(files)).toEqual({
      addedAssertions: 0,
      removedAssertions: 0,
      skipFiles: 0,
      limitFiles: 0,
    });
    expect(classifyFiles(files, false).tier).toBe(3);
  });
});

describe('per-change declaration paths and the limit rule', () => {
  const review = (declarationPaths?: string[]) => ({
    g6Approval: G6_APPROVAL,
    roles: {
      g5: { label: 'reviewer', header: '### G5 review of #{number} at {head}' },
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
    exempt: [],
    scriptReadMarkdown: ['AGENTS.md'],
    policy: {
      maxRounds: null,
      default: ['g5'],
      classes: [],
      ...(declarationPaths ? { declarationPaths } : {}),
    },
  });
  const declared = compiledReviewPolicy(
    review(['budgets/changes/*.json', 'config/budget-*.ts']),
  ).isDeclarationPath;
  const tierOf = (files: TierFile[], isDeclaration = declared) =>
    classify(files, { isDeclaration });
  const LIMIT_REASON =
    'assertions weakened: a tolerance, threshold, retries, budget or cap line changed in 1 file';
  const newDeclaration = file(
    'budgets/changes/pr-1234.json',
    lines('+', '{', '  "budget": 1200,', '  "cap": 3', '}'),
  );

  test('a new declaration file under a declared path is not a weakened limit', () => {
    expect(tierOf([newDeclaration])).toEqual({
      tier: 1,
      reasons: ['4 changed lines in 1 files, nothing guarded'],
    });
    // A declaration added to an existing file moves no existing limit either,
    // in a file named for limits or one judged by its limit words.
    expect(
      tierOf([
        file(
          'config/budget-checkout.ts',
          lines('+', 'export const budget = 9;'),
        ),
      ]).tier,
    ).toBe(1);
  });

  test('an edit to an existing limit line under a declared path is a weakened limit', () => {
    const edited = file(
      'budgets/changes/pr-1234.json',
      [lines('-', '  "budget": 1200,'), lines('+', '  "budget": 2400,')].join(
        '\n',
      ),
    );
    expect(tierOf([edited])).toEqual({ tier: 3, reasons: [LIMIT_REASON] });
    // So is removing a limit line, or the whole declaration file.
    expect(
      tierOf([
        file(
          'config/budget-checkout.ts',
          lines('-', 'export const budget = 9;'),
        ),
      ]).reasons,
    ).toEqual([LIMIT_REASON]);
    expect(
      tierOf([
        file(
          'budgets/changes/pr-1234.json',
          lines('-', '{', '  "cap": 3', '}'),
        ),
      ]).reasons,
    ).toEqual([LIMIT_REASON]);
  });

  test('a file outside the declared paths, or renamed in from outside them, is judged as before', () => {
    expect(
      tierOf([file('budgets/bundle.json', lines('+', '  "aggregate": 98433,'))])
        .reasons,
    ).toEqual([LIMIT_REASON]);
    expect(
      tierOf([
        {
          ...newDeclaration,
          previousFilename: 'budgets/bundle.json',
        },
      ]).reasons,
    ).toEqual([LIMIT_REASON]);
    // A declared path's glob does not reach into a deeper folder.
    expect(
      tierOf([file('budgets/changes/old/pr-1.json', lines('+', '  "cap": 3'))])
        .tier,
    ).toBe(3);
  });

  test('a project without the setting is unchanged: a new file of limits is a weakened limit', () => {
    const none = compiledReviewPolicy(review()).isDeclarationPath;
    expect(tierOf([newDeclaration], none)).toEqual({
      tier: 3,
      reasons: [LIMIT_REASON],
    });
    expect(classify([newDeclaration])).toEqual(tierOf([newDeclaration], none));
    // Nor does a legacy policy, with no review.policy at all, declare any path.
    const legacy = { ...review(), policy: undefined };
    expect(
      compiledReviewPolicy(legacy).isDeclarationPath(
        'budgets/changes/pr-1234.json',
      ),
    ).toBe(false);
  });

  test.each([
    ['**', 'matches every path'],
    ['*/*', 'matches every path'],
    ['../budgets/*.json', 'has a .. part'],
    ['budgets/./*.json', 'has a . part'],
    ['/budgets/*.json', 'is not relative'],
    ['budgets/{a,b}.json', 'has a character outside plain path parts'],
  ])('a declaration path %s is refused: it %s', (pattern) => {
    expect(() => compiledReviewPolicy(review([pattern]))).toThrow(
      'project.review.policy.declarationPaths[0] must be a relative glob that does not match every path',
    );
  });
});

describe('a tier only goes up while a pull request lives', () => {
  const tier = (value: 1 | 2 | 3, at: string): StoredTier => ({
    tier: value,
    reasons: [`tier ${value}`],
    head: at.repeat(40),
  });

  test('a smaller later head keeps the earlier head, its tier and its reasons', () => {
    expect(raiseTier(tier(3, 'a'), tier(1, 'b'))).toEqual(tier(3, 'a'));
    expect(raiseTier(tier(2, 'a'), tier(2, 'b'))).toEqual(tier(2, 'b'));
    expect(raiseTier(tier(1, 'a'), tier(3, 'b'))).toEqual(tier(3, 'b'));
    expect(raiseTier(undefined, tier(1, 'b'))).toEqual(tier(1, 'b'));
  });

  test('a head that shrinks across pushes never lowers the tier', () => {
    let kept: StoredTier | undefined;
    const seen: number[] = [];
    for (const [index, size] of [3000, 400, 20].entries()) {
      kept = raiseTier(kept, {
        ...classify(sized(size, 2)),
        head: String(index).repeat(40),
      });
      seen.push(kept.tier);
    }
    expect(seen).toEqual([3, 3, 3]);
  });

  test('a stored tier is read back only when it is whole', () => {
    expect(readStoredTier(tier(2, 'c'))).toEqual(tier(2, 'c'));
    const delta = { ...tier(1, 'c'), from: 'd'.repeat(40) };
    expect(readStoredTier(delta)).toEqual(delta);
    expect(readStoredTier({ ...delta, from: 'abc' })).toBeUndefined();
    expect(readStoredTier({ ...tier(2, 'c'), tier: 4 })).toBeUndefined();
    expect(readStoredTier({ ...tier(2, 'c'), head: 'abc' })).toBeUndefined();
    expect(readStoredTier({ ...tier(2, 'c'), reasons: [1] })).toBeUndefined();
    expect(readStoredTier(null)).toBeUndefined();
    expect(readStoredTier(head)).toBeUndefined();
  });
});

describe('the replay', () => {
  test('refuses a list that may have been cut at the limit', () => {
    const pulls = Array.from({ length: 1000 }, (_, i) => ({
      number: i + 1,
      baseRefName: 'main',
      labels: [],
      mergeCommit: null,
    }));
    expect(() =>
      replayRows(
        () => ({ code: 0, stdout: JSON.stringify(pulls), stderr: '' }),
        '/nowhere',
        '2026-12-07',
        '2026-12-16',
      ),
    ).toThrow(/most it is asked for/);
    expect(
      replayRows(
        () => ({
          code: 0,
          stdout: JSON.stringify(pulls.slice(1)),
          stderr: '',
        }),
        '/nowhere',
        '2026-12-07',
        '2026-12-16',
      ),
    ).toEqual([]);
  });
});

describe('reading a diff', () => {
  test('a git diff becomes the files the pull request files API lists', () => {
    const diff = [
      'diff --git a/src/old.ts b/src/new.ts',
      'similarity index 80%',
      'rename from src/old.ts',
      'rename to src/new.ts',
      '--- a/src/old.ts',
      '+++ b/src/new.ts',
      '@@ -1,2 +1,2 @@',
      '-const a = 1;',
      '+const a = 2;',
      ' const b = 1;',
      'diff --git a/logo.png b/logo.png',
      'Binary files a/logo.png and b/logo.png differ',
    ].join('\n');
    expect(parseGitDiff(diff)).toEqual([
      {
        filename: 'src/new.ts',
        previousFilename: 'src/old.ts',
        additions: 1,
        deletions: 1,
        patch: '@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n const b = 1;',
      },
      { filename: 'logo.png', additions: 0, deletions: 0 },
    ]);
  });
});

describe('the replay over the pull requests merged 2026-12-07 to 2026-12-16', () => {
  // The facts of every pull request merged into main, as `crewmill review-tier
  // replay 2026-12-07 2026-12-16 --write` records them: no code, only what
  // decides a tier. The shares are those the owner was shown in #4878.
  const fixture = JSON.parse(
    readFileSync(
      new URL('./fixtures/review-tier-replay.json', import.meta.url),
      'utf8',
    ),
  ) as { first: string; last: string; rows: ReplayRow[] };

  test('the shares match the tracker within a few points', () => {
    const counts = shares(fixture.rows);
    const total = fixture.rows.length;
    expect(total).toBeGreaterThan(550);
    const percent = (tier: 1 | 2 | 3) => (100 * counts[tier]) / total;
    // 58% deep, 14% standard, 27% light of main PRs in #4878.
    expect(Math.abs(percent(3) - 58)).toBeLessThanOrEqual(3);
    expect(Math.abs(percent(2) - 14)).toBeLessThanOrEqual(3);
    expect(Math.abs(percent(1) - 27)).toBeLessThanOrEqual(3);
  });

  test('about a third of the pull requests weaken an assertion', () => {
    const report = replayReport(fixture.rows);
    const weakened = Number(/Assertions weakened: (\d+)/.exec(report)![1]);
    // 32% in #4878.
    expect(
      Math.abs((100 * weakened) / fixture.rows.length - 32),
    ).toBeLessThanOrEqual(3);
  });

  test('every rule is in play: each reason moves some pull request', () => {
    const by = (test: (row: ReplayRow) => boolean) =>
      fixture.rows.filter(test).length;
    expect(by((row) => row[1] === 1)).toBeGreaterThan(0);
    expect(by((row) => row[2] === 1)).toBeGreaterThan(0);
    expect(by((row) => row[3] > DEEP_LINES)).toBeGreaterThan(0);
    expect(by((row) => row[4] > DEEP_FILES)).toBeGreaterThan(0);
    expect(by((row) => row[6] > row[5])).toBeGreaterThan(0);
    expect(by((row) => row[7] > 0)).toBeGreaterThan(0);
    expect(by((row) => row[8] > 0)).toBeGreaterThan(0);
  });
});

describe('the cost report by tier', () => {
  const session = (
    reviewer: 'g5' | 'g6',
    tier: 1 | 2 | 3 | undefined,
    startedAt: string,
    dollars?: number,
    repo = PRODUCT_REPO,
  ): ReviewRequest => ({
    repo,
    number: 1,
    reviewer,
    proofPlan: false,
    head,
    id: crypto.randomUUID(),
    requestedAt: startedAt,
    status: 'finished',
    attempts: 1,
    startedAt,
    agent: crypto.randomUUID(),
    ...(tier ? { tier: { tier, reasons: ['x'], head } } : {}),
    ...(dollars === undefined
      ? {}
      : {
          cost: {
            amount: dollars,
            model: 'm',
            at: startedAt,
            created: startedAt,
          },
        }),
  });
  const landed = (number: number, at: string, tier?: 1 | 2 | 3) =>
    JSON.stringify({
      v: 1,
      ts: at,
      by: 'collector:github',
      op: 'set',
      subject: `pr:${number}`,
      state: 'landed',
      fields: {
        landed_at: at,
        ...(tier ? { reviewTier: { tier, reasons: ['x'], head } } : {}),
      },
    });

  test('sessions and landed pull requests are grouped by tier inside the days', () => {
    const state = emptyState();
    foldLines(state, [
      landed(1, '2026-12-18T10:00:00Z', 3),
      landed(2, '2026-12-18T11:00:00Z', 3),
      landed(3, '2026-12-19T11:00:00Z', 1),
      landed(4, '2026-12-19T12:00:00Z'),
      landed(5, '2026-12-25T12:00:00Z', 1),
    ]);
    const table = reviewTierTable(
      [
        session('g5', 3, '2026-12-18T10:00:00Z', 1),
        session('g6', 3, '2026-12-18T10:30:00Z', 1.5),
        session('g5', 1, '2026-12-19T10:00:00Z', 0.5),
        session('g5', undefined, '2026-12-19T10:00:00Z'),
        session('g5', 3, '2026-12-30T10:00:00Z', 9),
        // The factory repository's own review is not product spend.
        session('g5', 3, '2026-12-18T12:00:00Z', 40, FACTORY.repo),
      ],
      state,
      '2026-12-18',
      '2026-12-19',
    ).join('\n');
    expect(table).toContain('| 3 deep | 1 | 1 | 2 | $2.50 | 2 | $1.25 |');
    expect(table).toContain('| 1 light | 1 | 0 | 1 | $0.50 | 1 | $0.50 |');
    expect(table).toContain(
      '| not classified | 1 | 0 | 0 | unavailable | 1 | unavailable |',
    );
    expect(table).toContain(
      '| 2 standard | 0 | 0 | 0 | unavailable | 0 | unavailable |',
    );
  });
});
