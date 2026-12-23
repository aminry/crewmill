import { describe, expect, test } from 'vitest';
import { statusLines } from '../status.ts';
import { capacityLines } from '../router.ts';
import { NOW, input } from './status-fixture.ts';

test('status summarizes a rolling week of tasks and ranks the three highest costs', () => {
  const base = {
    slot: 'backend-a',
    provider: 'codex',
    model: 'gpt-6.2-sol',
    at: NOW.toISOString(),
  };
  const lines = statusLines(
    input({
      taskCosts: [
        {
          ...base,
          issue: '100',
          cost: 16,
          elapsedMs: 3_600_000,
          unpricedRequests: 1,
        },
        { ...base, issue: '101', cost: 9, elapsedMs: 7_200_000 },
        { ...base, issue: '102', cost: 11, elapsedMs: 10_800_000 },
        { ...base, issue: '103', cost: 4, at: '2026-12-03T08:30:00Z' },
        { ...base, issue: '104', cost: null, elapsedMs: 14_400_000 },
        { ...base, issue: '105', cost: 99, at: '2026-12-03T08:29:59Z' },
        { ...base, issue: '106', cost: 99, at: '2026-12-10T08:30:01Z' },
      ],
    }),
  );
  expect(lines).toContain(
    'Tasks (last 7 days): 5 finished, median cost $10.00 (4 priced), median elapsed 2h 30m (4 timed)',
  );
  expect(lines).toContain(
    '  Highest cost: #100 backend-a $16.00 partial est. (1h 0m), #102 backend-a $11.00 est. (3h 0m), #101 backend-a $9.00 est. (2h 0m)',
  );
});

describe('crewmill status', () => {
  test('adds the list-price estimate for Codex and Antigravity to the cost', () => {
    const text = statusLines(
      input({
        cost: {
          day: '2026-12-10',
          rows: [
            { role: 'lead', dollars: 29.01, estimated: 0, landed: 0 },
            { role: 'platform', dollars: 3.5, estimated: 40, landed: 4 },
          ],
          sessions: [],
          total: 32.51,
          estimated: 40,
          landed: 4,
          snapshots: 8,
          tokens: {
            recorded: true,
            byRole: {},
            byProvider: {},
            sessions: {},
            estimated: {},
            estimatedByProvider: {},
            bySession: {},
            unreadable: {},
          },
        },
      }),
    ).join('\n');
    expect(text).toContain(
      'Cost today (UTC) so far: $72.51 ($32.51 Paseo, $40.00 list-price estimate for Codex and Antigravity) by 07:55Z (8 snapshots); top: platform $43.50, lead $29.01; landed 4',
    );
  });
});

// The status reads the lines `crewmill capacity` prints, so it is checked on
// the router's own output, not a copy of its format.
test("the capacity line groups the router's own output by entry", () => {
  const sol = {
    provider: 'codex',
    model: 'gpt-6.2-sol',
    thinking: 'high',
    mode: 'auto-review',
  };
  const opus = {
    provider: 'claude',
    model: 'claude-opus-5-5',
    thinking: 'high',
    mode: 'auto',
  };
  const limit = {
    until: '2026-12-10T10:00:00.000Z',
    seen: NOW.toISOString(),
    session: 'deadbeef',
  };
  const capacity = capacityLines(
    {
      'backend-a': [opus, sol],
      'backend-b': [opus, sol],
      design: [{ ...opus, provider: 'antigravity', mode: 'full-access' }],
    },
    { claude: limit },
    NOW,
    [
      {
        account: 'codex',
        window: '5-hour',
        usedPct: 100,
        resetsAt: '2026-12-10T12:00:00.000Z',
        observedAt: NOW.toISOString(),
      },
    ],
  );
  const text = statusLines(input({ capacity })).join('\n');
  expect(text).toContain(
    'waiting for an account with room: backend-a, backend-b',
  );
  expect(text).toContain('antigravity/claude-opus-5-5: design');
});
