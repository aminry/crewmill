// A pull request into a release branch is no "other base" (issue 505, release flow).
import { expect, test } from 'vitest';
import { PRODUCT } from '../project.ts';
import { queueBlockers } from '../queue-blockers.ts';

const pull = (baseRefName: string) => ({
  baseRefName,
  foreignHead: false,
  labels: [],
});

test('a release branch is a landing base, any other branch is a blocker', () => {
  expect(queueBlockers(pull(PRODUCT.base), [])).toEqual([]);
  expect(queueBlockers(pull('release/25'), [])).toEqual([]);
  expect(queueBlockers(pull('release/a/b'), [])).toEqual(['base']);
  expect(queueBlockers(pull('feature/x'), null)).toEqual(['base']);
});
