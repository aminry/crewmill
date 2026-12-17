// scripts/testing/workers.ts: how many test files a run takes at once.
import { expect, test } from 'vitest';
import { testWorkers } from '../../testing/workers.ts';

test.each([
  ['an idle 18-core Mac', 18, 2, 8],
  ['one with 12 cores free', 18, 5.5, 8],
  ['one with 6 cores free', 18, 11.2, 6],
  ['a loaded one', 18, 30, 4],
  ['an idle 4-core runner', 4, 0, 3],
  ['a loaded 4-core runner', 4, 9, 3],
  ['two cores', 2, 0, 1],
  ['one core', 1, 0, 1],
])('%s', (_, cores, load, workers) => {
  expect(testWorkers(cores, load)).toBe(workers);
});
