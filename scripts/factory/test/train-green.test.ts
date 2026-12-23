import { expect, test } from 'vitest';
import { emptyState, type SubjectState } from '../fold.ts';
import { GREEN_UNMERGED_MIN, watchLines } from '../resets/watch.ts';

const now = new Date('2026-12-23T04:40:00.000Z');
const ago = (minutes: number) =>
  new Date(now.getTime() - minutes * 60_000).toISOString();

/** The watch lines about one train that went green `minutes` ago. */
const lines = (state: string, minutes: number) => {
  const facts = emptyState();
  facts.subjects['train:q545'] = {
    kind: 'train',
    id: 'q545',
    state,
    since: ago(minutes),
    fields: {},
  } as unknown as SubjectState;
  return watchLines(facts, now, new Set(), new Set(), false, null).filter(
    (line) => line.includes('train-green-unmerged'),
  );
};

test('a green train is given the time Mergify takes to land it', () => {
  // Trains q545 and q546 were said at 6 and 5 minutes and landed a minute
  // or two later (2026-12-23); green trains closed up to 9.4 minutes after
  // their last check.
  expect(GREEN_UNMERGED_MIN).toBeGreaterThanOrEqual(10);
  for (const minutes of [5, 6, 9, GREEN_UNMERGED_MIN - 1])
    expect(lines('green', minutes)).toEqual([]);
});

test('a train still green and unmerged at the grace is said', () => {
  expect(lines('green', GREEN_UNMERGED_MIN)).toEqual([
    `ACTION train-green-unmerged train:q545 green ${GREEN_UNMERGED_MIN}`,
  ]);
});

test.each(['landed', 'closed', 'red'])(
  'a train that %s before the grace is never said',
  (state) => {
    expect(lines(state, GREEN_UNMERGED_MIN + 5)).toEqual([]);
  },
);
