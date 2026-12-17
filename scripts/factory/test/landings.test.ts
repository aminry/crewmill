import { describe, expect, test } from 'vitest';
import { landingOf, landingsOf, trainName, trainOrder } from '../landings.ts';

const sha = (digit: string) => digit.repeat(40);

describe('landingOf: what one squash subject landed', () => {
  test.each([
    ['Train 238: #1415, #1416', '238', [1415, 1416]],
    ['Hand Train 241: #1412, #1413', '241', [1412, 1413]],
    ['Train 106: #986, #997, #991 (#1002)', '106', [986, 997, 991]],
    ['Train 165 with PRs #1048 and #1124', '165', [1048, 1124]],
    ['Train 12: 2a-E2-09, 2a-E2-04', '12', []],
  ])('a train: %s', (subject, train, members) => {
    expect(landingOf(subject)).toEqual({ train, members });
  });

  test.each([
    ['Keep the room open on reconnect (#2001)', 2001],
    // Only the trailing number is the landing's (G5's near miss on #2108).
    ['Fix the (#12) parser (#2001)', 2001],
    ['Revert "Fix the parser (#2001)" (#2002)', 2002],
    ['Revert "Train 294: #1557, #1653 (#1660)" (#1901)', 1901],
  ])('one pull request: %s', (subject, number) => {
    expect(landingOf(subject)).toEqual({
      train: `pr-${number}`,
      members: [number],
    });
  });

  test.each([
    'Fix the docs typo',
    'Fix the parser (#2001) extra',
    'Fix the parser #2001',
    'Fix the parser (#0)',
    // A train subject this reader does not know is not a pull request's.
    'Train 9 notes (#2001)',
    'Hand Train 9 notes (#2001)',
    'Revert "Train 294: #1557, #1653"',
  ])('nothing: %s', (subject) => {
    expect(landingOf(subject)).toBeUndefined();
  });
});

test('landingsOf reads git log lines oldest first and skips malformed ones', () => {
  const log = [
    `${sha('a')}\t1796147801\tKeep the room open (#2001)`,
    `${sha('b')}\t1796138531\tFix the docs typo`,
    `not-a-sha\t1796138531\tTrain 237: #1`,
    `${sha('c')}\t1796138531\tTrain 238: #1415, #1416`,
  ].join('\n');
  expect(landingsOf(log)).toEqual([
    {
      train: '238',
      sha: sha('c'),
      at: '2026-12-01T15:22:11Z',
      title: 'Train 238: #1415, #1416',
      members: [1415, 1416],
    },
    {
      train: 'pr-2001',
      sha: sha('a'),
      at: '2026-12-01T17:56:41Z',
      title: 'Keep the room open (#2001)',
      members: [2001],
    },
  ]);
});

test.each([
  ['238', 'Train 238'],
  ['pr-2001', '#2001'],
  ['q2110', 'Queue #2110'],
])('trainName(%s) is %s: a pull request never reads as a train', (id, name) => {
  expect(trainName(id)).toBe(name);
});

test('a queue draft is newer than every numbered train, and newer drafts than older', () => {
  expect(
    ['q2110', '440', 'q2101', '9'].sort(
      (a, b) => trainOrder(a) - trainOrder(b),
    ),
  ).toEqual(['9', '440', 'q2101', 'q2110']);
  // A draft is newer than a train even when its number is the smaller.
  expect(['q9', '440'].sort((a, b) => trainOrder(a) - trainOrder(b))).toEqual([
    '440',
    'q9',
  ]);
});
