import { expect, test } from 'vitest';
import { FACTORY, PRODUCT, REVIEW_ROLES } from '../project.ts';
import { findingsMarker } from '../review-findings.ts';
import { mergedPulls, reviewRounds } from '../review-rounds.ts';
import type { RunResult, Runner } from '../runner.ts';

const HEAD = 'a'.repeat(40);
const okay = (value: unknown): RunResult => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});

const login = (repo: string) =>
  repo === FACTORY.repo ? FACTORY.reviewerLogin : PRODUCT.owner;
const g5 = (number: number, word: string) =>
  `${REVIEW_ROLES.g5.header(number, HEAD)}\n\n**${word}**`;
const g6 = (word: string) => REVIEW_ROLES.g6.header(0, HEAD, word);
const proof = (number: number) =>
  `### G5 proof-plan review of #${number} at ${HEAD}\n\n**PROOF PLAN CHANGES**`;

/** One page per pull request, so the cursor is followed. */
function github(
  pulls: (repo: string, from: string) => [number, [string, string?][]][],
  more: number[] = [],
) {
  const calls: string[][] = [];
  const run: Runner = (_, args) => {
    calls.push(args);
    const path = args.find((arg) => arg.startsWith('repos/'));
    if (path)
      return okay([
        { id: 1, body: g5(9, 'CHANGES'), user: { login: PRODUCT.owner } },
      ]);
    const q = args.find((arg) => arg.startsWith('q='))!;
    const [, repo, from] = /^q=repo:(\S+) .* merged:(\S+?)\.\./.exec(q)!;
    const all = pulls(repo!, from!);
    const cursor = args.find((arg) => arg.startsWith('cursor='));
    const page = cursor ? Number(cursor.slice(7)) : 0;
    const [number, comments] = all[page]!;
    return okay({
      data: {
        search: {
          issueCount: all.length,
          pageInfo: {
            hasNextPage: page + 1 < all.length,
            endCursor: String(page + 1),
          },
          nodes: [
            {
              number,
              comments: {
                pageInfo: { hasNextPage: more.includes(number) },
                nodes: comments.map(([body, author], i) => ({
                  databaseId: i + 1,
                  body,
                  createdAt: new Date(
                    Date.UTC(2026, 11, 20, 0, i * 10),
                  ).toISOString(),
                  author: { login: author ?? login(repo!) },
                })),
              },
            },
          ],
        },
      },
    });
  };
  return { run, calls };
}

test('the report counts verdicts, CHANGES, rounds, fix times and tagged findings beside the baseline', () => {
  const marker = findingsMarker({ round: 2, new: 1, repeat: 2, miss: 3 });
  const { run } = github((repo, from) => {
    if (from.startsWith('2026-12-13'))
      return [[1, [[g5(1, 'APPROVE')], [g5(1, 'CHANGES'), 'a-stranger']]]];
    if (repo === FACTORY.repo) return [[5, [[g6('APPROVE')]]]];
    return [
      [
        2,
        [
          [proof(2)],
          [g5(2, 'CHANGES')],
          [g6('CHANGES')],
          [`${g5(2, 'APPROVE')}\n\n${marker}`],
        ],
      ],
      [3, [[g5(3, 'APPROVE')], [g6('WITHDRAWN')], [g5(4, 'CHANGES')]]],
    ];
  });
  const report = reviewRounds(run, '2026-12-18', '2026-12-24');
  const product = report.split(`## ${PRODUCT.repo}\n`)[1]!.split('\n## ')[0]!;
  expect(product).toContain(
    '| Measure | 2026-12-13T00:00:00Z to 2026-12-16T21:08:42Z | 2026-12-18 to 2026-12-24 |',
  );
  for (const row of [
    '| Merged pull requests | 1 | 2 |',
    '| With at least one CHANGES | 0 (0%) | 1 (50%) |',
    '| G5 final verdicts (CHANGES) | 1 (0%) | 3 (33%) |',
    '| G6 verdicts (CHANGES) | 0 | 1 (100%) |',
    '| G5 proof plan verdicts (CHANGES) | 0 | 1 (100%) |',
    '| G5 final rounds per reviewed pull request | 1.00 | 1.50 |',
    '| G6 rounds per reviewed pull request | none | 1.00 |',
    '| Pull requests with 2 / 3 / 4+ G5 final rounds | 0 / 0 / 0 | 1 / 0 / 0 |',
    // Only the G5 CHANGES has a later verdict from its gate: 20 minutes.
    '| Minutes from CHANGES to the next verdict, median (p90) | none | 20 (20) |',
    '| Tagged findings new / repeat / miss | none tagged | 1 / 2 / 3 in 1 verdicts |',
  ])
    expect(product).toContain(row);
  expect(report).toContain('## All\n');
  expect(report.split('## All\n')[1]).toContain(
    '| Merged pull requests | 2 | 3 |',
  );
});

test('a pull request with more comments than one search page is read in full', () => {
  const { run, calls } = github(() => [[9, []]], [9]);
  const [pull] = mergedPulls(run, PRODUCT.repo, '2026-12-18', '2026-12-18');
  expect(pull?.comments).toHaveLength(1);
  expect(calls.at(-1)?.join(' ')).toContain('/issues/9/comments');
});

test.each([
  ['2026-12-18', '2026-12-17'],
  ['2026-12-01', '2026-12-15'],
  ['2026-02-30', '2026-03-01'],
  ['yesterday', '2026-12-18'],
])('days %s to %s are refused before any read', (first, last) => {
  const { run, calls } = github(() => []);
  expect(() => reviewRounds(run, first, last)).toThrow('UTC days');
  expect(calls).toEqual([]);
});
