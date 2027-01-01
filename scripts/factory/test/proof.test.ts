import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { FactoryState } from '../fold.ts';
import {
  landedPulls,
  readMain,
  REVERTS_FILE,
  UnmatchedRevert,
} from '../proof.ts';
import { PRODUCT } from '../project.ts';
import type { Runner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const root = () => testTempDir('shop-proof-');
const sha = (index: number) => index.toString(16).padStart(40, '0');

/** Main's first-parent log, from subjects given oldest first, `apart` seconds. */
const mainEvery = (apart: number, subjects: string[]): Runner => {
  const log = subjects
    .map(
      (subject, index) =>
        `${sha(index + 1)}\t${1_796_000_000 + index * apart}\t${subject}`,
    )
    .reverse()
    .join('\n');
  return () => ({ code: 0, stdout: log, stderr: '' });
};
const main = (...subjects: string[]) => mainEvery(60, subjects);

/** Landed pull requests: each names one criterion unless it is a revert. */
const state = (
  ...pulls: [number: number, title: string, reverts?: number[]][]
) =>
  ({
    subjects: Object.fromEntries(
      pulls.map(([number, title, reverts]) => [
        `pr:${number}`,
        {
          id: String(number),
          kind: 'pr',
          state: 'landed',
          title,
          since: '2026-12-01T00:00:00Z',
          fields: {
            linkCriteria: [`2b-E1-01.AC${number % 10}`],
            ...(reverts ? { reverts } : {}),
          },
        },
      ]),
    ),
  }) as unknown as FactoryState;

/** The pull requests that still prove something. */
const standing = (
  facts: FactoryState,
  run: Runner,
  directory = root(),
): number[] =>
  landedPulls(facts, run, directory)
    .pulls.filter((pull) => !pull.reverted)
    .map((pull) => pull.pr)
    .sort((a, b) => a - b);

describe('reverts of queue and hand landings', () => {
  test('a quoted title takes the landing back', () => {
    expect(
      standing(
        state([11, 'Fix x'], [12, 'Add y'], [13, 'Revert "Fix x"']),
        main('Fix x (#11)', 'Add y (#12)', 'Revert "Fix x" (#13)'),
      ),
    ).toEqual([12]);
  });

  test("git's own revert subject names the number in the quoted title", () => {
    expect(
      standing(
        state([11, 'Fix x'], [13, 'Revert "Fix x (#11)"']),
        main('Fix x (#11)', 'Revert "Fix x (#11)" (#13)'),
      ),
    ).toEqual([]);
  });

  test("a revert of the revert brings the landing back, and neither revert's own landing proves anything", () => {
    expect(
      standing(
        state(
          [11, 'Fix x'],
          [13, 'Revert "Fix x"', [11]],
          [14, 'Revert "Revert "Fix x""', [13]],
        ),
        main(
          'Fix x (#11)',
          'Revert "Fix x" (#13)',
          'Revert "Revert "Fix x"" (#14)',
        ),
      ),
    ).toEqual([11]);
  });

  // git names a revert of a revert `Reapply "..."` (seen on a scratch clone of
  // main), and a revert of that `Revert "Reapply "..."`.
  test.each([
    [
      'git revert twice, no pull requests',
      ['Fix x (#11)', 'Revert "Fix x (#11)"', 'Reapply "Fix x (#11)"'],
      state([11, 'Fix x']),
      [11],
    ],
    [
      'a Reapply pull request',
      ['Fix x (#11)', 'Revert "Fix x" (#13)', 'Reapply "Fix x" (#14)'],
      state([11, 'Fix x'], [13, 'Revert "Fix x"'], [14, 'Reapply "Fix x"']),
      [11],
    ],
    [
      'reverted again after a Reapply',
      [
        'Fix x (#11)',
        'Revert "Fix x (#11)"',
        'Reapply "Fix x (#11)"',
        'Revert "Reapply "Fix x (#11)""',
      ],
      state([11, 'Fix x']),
      [],
    ],
    [
      'a Reapply of a reverted train',
      [
        'Train 300: #11',
        'Revert "Train 300: #11 (#1660)"',
        'Reapply "Train 300: #11 (#1660)"',
      ],
      state([11, 'Fix x']),
      [11],
    ],
  ])('%s', (_, subjects, facts, expected) => {
    expect(standing(facts, main(...subjects))).toEqual(expected);
  });

  test.each([
    ['Reapply "Fix x (#11)"', 'Revert "Fix x (#11)"', [11]],
    ['Revert "Train 300: #11 (#9)"', 'Train 300: #11', []],
    [
      'Revert "Revert "Train 300: #11 (#9)""',
      'Revert "Train 300: #11 (#9)"',
      [11],
    ],
  ])(
    'commits of one second keep their order on main: %s',
    (last, before, expected) => {
      const subjects = before.startsWith('Revert "Train')
        ? ['Train 300: #11', before, last]
        : ['Fix x (#11)', before, last];
      expect(standing(state([11, 'Fix x']), mainEvery(0, subjects))).toEqual(
        expected,
      );
    },
  );

  test('the Reverts line resolves a title that was edited', () => {
    expect(
      standing(
        state([11, 'Fix x'], [13, 'Revert "Fix x, which broke y"', [11]]),
        main('Fix x (#11)', 'Revert "Fix x, which broke y" (#13)'),
      ),
    ).toEqual([]);
  });

  test("a train member's revert is read against the other members' titles", () => {
    expect(
      standing(
        state([11, 'Fix x'], [13, 'Revert "Fix x"']),
        main('Train 300: #11', 'Train 301: #13'),
      ),
    ).toEqual([]);
  });

  test('a pull request merged into another branch is neither a candidate nor a revert', () => {
    expect(
      standing(
        state(
          [11, 'Fix x'],
          [12, 'Fix x'],
          [13, 'Revert "Fix x"'],
          [14, 'Revert "Nothing on main"'],
        ),
        main('Fix x (#11)', 'Revert "Fix x" (#13)'),
      ),
    ).toEqual([12, 14]);
  });

  test('a landing under the same title after the revert stays', () => {
    expect(
      standing(
        state([11, 'Fix x'], [14, 'Fix x']),
        main('Fix x (#11)', 'Revert "Fix x" (#13)', 'Fix x (#14)'),
      ),
    ).toEqual([14]);
  });

  test('a Reverts line makes a revert of a title that was edited, and its own landing proves nothing', () => {
    const facts = state(
      [11, 'Fix x'],
      [12, 'Add y'],
      [13, 'Back out the room fix', [11]],
    );
    const run = main(
      'Fix x (#11)',
      'Add y (#12)',
      'Back out the room fix (#13)',
    );
    expect(standing(facts, run)).toEqual([12]);
  });

  test('a landing whose Reverts list is empty is no revert', () => {
    expect(
      standing(
        state([11, 'Fix x'], [13, 'Back out nothing', []]),
        main('Fix x (#11)', 'Back out nothing (#13)'),
      ),
    ).toEqual([11, 13]);
  });

  test.each([
    [
      'a title that matches no landing',
      state([11, 'Fix x'], [13, 'Revert "Something else"']),
      main('Fix x (#11)', 'Revert "Something else" (#13)'),
      'matches no landing',
    ],
    [
      'two landings with the same title (R1)',
      state([11, 'Fix x'], [12, 'Fix x'], [13, 'Revert "Fix x"']),
      main('Fix x (#11)', 'Fix x (#12)', 'Revert "Fix x" (#13)'),
      'matches #11 and #12',
    ],
    [
      'two Reverts lines (R1)',
      state([11, 'Fix x'], [12, 'Add y'], [13, 'Revert "Fix x"', [11, 12]]),
      main('Fix x (#11)', 'Add y (#12)', 'Revert "Fix x" (#13)'),
      'has Reverts lines #11 and #12',
    ],
    [
      'two Reverts lines under an edited title (R1)',
      state([11, 'Fix x'], [12, 'Add y'], [13, 'Back out both', [11, 12]]),
      main('Fix x (#11)', 'Add y (#12)', 'Back out both (#13)'),
      'has Reverts lines #11 and #12',
    ],
    [
      'a Reverts line under an edited title that names no landing',
      state([11, 'Fix x'], [13, 'Back out the other thing', [99]]),
      main('Fix x (#11)', 'Back out the other thing (#13)'),
      'matches no landing',
    ],
    [
      'a Reverts line and a quoted title that disagree (R1)',
      state([11, 'Fix x'], [12, 'Add y'], [13, 'Revert "Fix x"', [12]]),
      main('Fix x (#11)', 'Add y (#12)', 'Revert "Fix x" (#13)'),
      'its title names #11 and its Reverts line #12',
    ],
  ])('%s holds everything and names the commit', (_, facts, run, reason) => {
    let thrown: unknown;
    try {
      landedPulls(facts, run, root());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UnmatchedRevert);
    const { message } = thrown as Error;
    expect(message).toContain(reason);
    expect(message).toMatch(/^revert #13 \([0-9a-f]{8}\) /);
    expect(message).toContain(`"#13 #<pr>" or "#13 none" to ${REVERTS_FILE}`);
  });

  test('a revert pushed with no pull request is named and cleared by its commit', () => {
    const run = main('Fix x (#11)', 'Revert "Something else"');
    expect(() => landedPulls(state([11, 'Fix x']), run, root())).toThrow(
      `"${sha(2)} #<pr>" or "${sha(2)} none"`,
    );
    const directory = root();
    writeFileSync(join(directory, REVERTS_FILE), `${sha(2)} none\n`);
    expect(standing(state([11, 'Fix x']), run, directory)).toEqual([11]);
  });

  test.each([
    ['none', [11, 12]],
    ['#12', [11]],
    ['#11 #12', []],
  ])('an operator clears it with "%s" (R2)', (answer, expected) => {
    const directory = root();
    writeFileSync(
      join(directory, REVERTS_FILE),
      `# why: the title was hand-written\n#13 ${answer}\n`,
    );
    expect(
      standing(
        state([11, 'Fix x'], [12, 'Add y'], [13, 'Revert "Something else"']),
        main('Fix x (#11)', 'Add y (#12)', 'Revert "Something else" (#13)'),
        directory,
      ),
    ).toEqual(expected);
  });

  test('a train revert reads as before', () => {
    expect(
      standing(
        state([11, 'Fix x'], [12, 'Add y']),
        main(
          'Train 300: #11',
          'Train 301: #12',
          'Revert "Train 300: #11 (#1660)" (#1901)',
        ),
      ),
    ).toEqual([12]);
  });

  test('a landed no-task pull request proves no criteria even if it carries blockCriteria', () => {
    const facts = {
      subjects: {
        'pr:11': {
          id: '11',
          kind: 'pr',
          state: 'landed',
          title: 'Context change',
          since: '2026-12-01T00:00:00Z',
          fields: {
            labels: [PRODUCT.labels.noTask],
            blockCriteria: ['2b-E1-01.AC1'],
            linkCriteria: [],
          },
        },
        'pr:12': {
          id: '12',
          kind: 'pr',
          state: 'landed',
          title: 'Real work',
          since: '2026-12-01T00:01:00Z',
          fields: {
            labels: [],
            linkCriteria: ['2b-E1-01.AC2'],
          },
        },
      },
    } as unknown as FactoryState;
    expect(
      standing(facts, main('Context change (#11)', 'Real work (#12)')),
    ).toEqual([12]);
  });

  test('readMain distinguishes a standing revert pull request from one that was itself reverted', () => {
    const reverted = readMain(
      state([11, 'Fix x'], [12, 'Revert "Fix x"']),
      main('Fix x (#11)', 'Revert "Fix x" (#12)'),
      root(),
    );
    expect(reverted.reverted.has(11)).toBe(true);
    expect(reverted.reverted.has(12)).toBe(true);
    expect(reverted.undone.has(11)).toBe(true);
    expect(reverted.undone.has(12)).toBe(false);

    const reapplied = readMain(
      state([11, 'Fix x'], [12, 'Revert "Fix x"'], [13, 'Reapply "Fix x"']),
      main('Fix x (#11)', 'Revert "Fix x" (#12)', 'Reapply "Fix x" (#13)'),
      root(),
    );
    expect(reapplied.undone.has(11)).toBe(false);
    expect(reapplied.undone.has(12)).toBe(true);
    expect(reapplied.undone.has(13)).toBe(false);
  });
});
