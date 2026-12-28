import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { batchPairs, contractPairs } from '../contract-projects.ts';
import { queueDraftMembers } from '../queue-draft.ts';

const projects = [
  { repo: 'example-owner/first-project' },
  { repo: 'example-owner/second.project' },
];

const ref = (body: string, repo = 'example-owner/first-project') => {
  const number = contractPairs(body, projects).get(repo);
  return number ? `refs/pull/${number}/merge` : '';
};
test('pairs a project with the pull request a line of the body names', () => {
  const body = [
    '## Proof plan',
    'The renamed result needs the matching project change.',
    '',
    'Contract pair: example-owner/second.project#4846',
    'Refs: issue 12',
  ].join('\r\n');
  expect(contractPairs(body, projects)).toEqual(
    new Map([['example-owner/second.project', 4846]]),
  );
  // GitHub's names ignore case.
  expect(
    ref(
      'Contract pair: Example-Owner/Second.Project#7',
      'example-owner/second.project',
    ),
  ).toBe('refs/pull/7/merge');
  expect(ref('')).toBe('');
});

test('refuses a pairing it cannot follow instead of testing the default branch', () => {
  const refuse = (body: string, reason: RegExp) =>
    expect(() => ref(body)).toThrow(reason);
  refuse(
    'Contract pair: example-owner/unlisted#12',
    /names example-owner\/unlisted, which the installation does not list/,
  );
  refuse(
    'Contract pair: example-owner/first-project#1\nContract pair: example-owner/first-project#2',
    /pairs example-owner\/first-project more than once/,
  );
  for (const almost of [
    'Contract pair: example-owner/first-project #12',
    'Contract pair: example-owner/first-project#0',
    'Contract pair: example-owner/first-project',
    'contract pair: example-owner/first-project#12',
    '- Contract pair: example-owner/first-project#12',
    'Contract pair: example-owner/first-project#12 and more',
  ])
    refuse(almost, /1 contract pair line\(s\) but 0 in the form/);
  // Prose about pairs is not a pairing line.
  expect(
    ref('Contract pairs land in order.\nA contract pair is optional.'),
  ).toBe('');
});

test('reads no pairing from a fenced code block, which quotes the form', () => {
  const quoted = [
    'Name the project pull request like this:',
    '```',
    'Contract pair: <owner>/<name>#<number>',
    '```',
    '~~~~ text',
    'Contract pair: example-owner/first-project#3',
    '~~~',
    'still inside the four-tilde fence',
    'Contract pair: example-owner/first-project#4',
    '~~~~ not a close: it has text after it',
    'Contract pair: example-owner/first-project#6',
    '~~~~',
    '```',
    '```js',
    'Contract pair: example-owner/first-project#7',
    '```',
  ].join('\n');
  expect(ref(quoted)).toBe('');
  expect(ref(`${quoted}\nContract pair: example-owner/first-project#5`)).toBe(
    'refs/pull/5/merge',
  );
});

// Real Mergify drafts of the factory repository (2026-12-23), verbatim but
// for the repository's path: a draft stacked on two pull requests queued ahead
// of its batch, and a batch of two tested as one tip.
const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');
const STACKED_TITLE =
  'merge queue: batch stylish-rillettes-0555e2 checking #566 on main (c486541), stacked on #567 and #564';
const STACKED_BODY = fixture('queue-draft-stacked.txt');
const BATCH_BODY = fixture('queue-draft-batch.txt');

test('a queue draft holds the pull requests its title checks and its build order lists', () => {
  // Stacked: the ahead ones come from the title and from their own heading,
  // and the "still in the queue" bullet of another heading adds nothing.
  expect(queueDraftMembers(STACKED_TITLE, STACKED_BODY)).toEqual([
    566, 567, 564,
  ]);
  expect(queueDraftMembers(STACKED_TITLE, '')).toEqual([566, 567, 564]);
  expect(queueDraftMembers('', STACKED_BODY)).toEqual([566, 567, 564]);
  // Without the fix, a stacked draft held only its own batch.
  expect(queueDraftMembers(STACKED_TITLE, STACKED_BODY)).not.toEqual([566]);
  // A batch of two on one build-order line, and two ahead.
  expect(queueDraftMembers('', BATCH_BODY)).toEqual([577, 580, 563, 564]);
  expect(
    queueDraftMembers(
      'merge queue: batch scrappy-pistache-d623f3 checking #529 on main (e2b94cf), stacked on #542, #523 and #527',
      '',
    ),
  ).toEqual([529, 542, 523, 527]);
  expect(
    queueDraftMembers(
      'merge queue: checking #1 + #2 together on main (abc)',
      '',
    ),
  ).toEqual([1, 2]);
  expect(queueDraftMembers('Some pull request', 'no list')).toEqual([]);
});

test("a queue draft's pairs are its members' pairs, and two different pairs of one project throw", () => {
  const pairs = batchPairs(
    [
      { number: 566, body: 'Contract pair: example-owner/first-project#12' },
      { number: 560, body: 'No pair here.' },
    ],
    projects,
  );
  expect([...pairs]).toEqual([['example-owner/first-project', 12]]);
  // The same pair twice is one pair.
  expect(
    batchPairs(
      [
        { number: 1, body: 'Contract pair: example-owner/first-project#12' },
        { number: 2, body: 'Contract pair: example-owner/first-project#12' },
      ],
      projects,
    ).get('example-owner/first-project'),
  ).toBe(12);
  expect(() =>
    batchPairs(
      [
        { number: 1, body: 'Contract pair: example-owner/first-project#12' },
        { number: 2, body: 'Contract pair: example-owner/first-project#13' },
      ],
      projects,
    ),
  ).toThrow(/pairs example-owner\/first-project with #12 and, in #2, with #13/);
});
