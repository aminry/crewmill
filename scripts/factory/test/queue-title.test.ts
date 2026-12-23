import { expect, test } from 'vitest';
import { namedByTitle } from '../queue-members.ts';
import { queueDraftMembers, stackedByTitle } from '../../ci/queue-draft.ts';

// Real queue draft titles, one per form Mergify has used (read from the
// factory's and a project's merge-queue drafts, 2026-12-23).
const TITLES: [string, number[]][] = [
  ['merge queue: checking #454 on main (a9e697a)', [454]],
  ['merge queue: checking #406 on main (5429dea), stacked on #389', [406]],
  [
    'merge queue: checking #403 + #404 together on main (b4929f6), stacked on #371',
    [403, 404],
  ],
  [
    'merge queue: batch chipper-chocolat-7ca9bc checking #566 on main (d7f0496)',
    [566],
  ],
  [
    'merge queue: batch funky-pomme-dd1c05 checking #564 on main (c486541), stacked on #567',
    [564],
  ],
  [
    'merge queue: batch stylish-rillettes-0555e2 checking #566 on main (c486541), stacked on #567 and #564',
    [566],
  ],
  [
    'merge queue: batch scrappy-pistache-d623f3 checking #529 on main (e2b94cf), stacked on #542, #523 and #527',
    [529],
  ],
  [
    'merge queue: batch shiny-girolle-2fd53a checking #502 + #504 together on main (7279227)',
    [502, 504],
  ],
];

test.each(TITLES)('%s checks %j', (title, members) => {
  expect(namedByTitle(title)).toEqual(members);
});

// The pull requests queued ahead of each title's batch, in TITLES' order.
const AHEAD = [[], [389], [371], [], [567], [567, 564], [542, 523, 527], []];

test.each(TITLES.map(([title], index) => [title, AHEAD[index]!] as const))(
  '%s is stacked on %j',
  (title, ahead) => {
    expect(stackedByTitle(title)).toEqual(ahead);
    // The installation and Factory CI read a draft's members from the same
    // parser, so a draft holds both its batch and those ahead of it.
    expect(queueDraftMembers(title, '')).toEqual([
      ...namedByTitle(title),
      ...ahead,
    ]);
  },
);

test('a batch title names its members: the form an earlier parser read as none', () => {
  expect(
    namedByTitle(
      'merge queue: batch chipper-chocolat-7ca9bc checking #566 on main (d7f0496)',
    ),
  ).toEqual([566]);
});

test('a landed draft, a pull request and a look-alike name none', () => {
  for (const title of [
    'merge queue: merged #566: Run the contract suites on the installation',
    'merge queue: merged #502, #504: Send a verdict (+1 more)',
    'Run the contract suites on the installation (#566)',
    'merge queue: batch Not-A-Name checking #1 on main (abc)',
    'merge queue: batch name with spaces checking #1 on main (abc)',
  ])
    expect(namedByTitle(title)).toEqual([]);
});

test('a title it does not read names no pull request ahead either', () => {
  for (const title of [
    'merge queue: merged #566, stacked on #567',
    'Fix it, stacked on #3',
    'merge queue: batch Not-A-Name checking #1 on main (abc), stacked on #2',
  ]) {
    expect(stackedByTitle(title)).toEqual([]);
    expect(queueDraftMembers(title, '')).toEqual([]);
  }
});
