// The pull request mover's stalled report (pr-mover-stalled.ts): whether the
// mover has an action of its own left on a state, and the line for the lead.
import { expect, test } from 'vitest';
import {
  ASK_ATTEMPTS,
  type ActionResult,
  type MoverAction,
} from '../pr-mover.ts';
import { stalledLine, stalledTried } from '../pr-mover-stalled.ts';

const HEAD = 'a'.repeat(40);
const MINUTE = 60_000;

test('what was tried, once no action is left', () => {
  const at = '2026-12-24T10:00:00.000Z';
  const ask = (result?: ActionResult): MoverAction => ({
    kind: 'ask',
    at,
    ...(result ? { result } : {}),
  });
  const tell: MoverAction = { kind: 'tell', at, result: 'done' };
  const owed = (actions: MoverAction[], extra = {}) =>
    stalledTried(
      { state: 'review-owed', actions, ...extra },
      true,
      ASK_ATTEMPTS,
    );
  expect(owed([])).toBeUndefined();
  expect(owed([ask()])).toBeUndefined();
  expect(owed([ask('error')])).toBeUndefined();
  expect(owed([ask('lost'), ask('error')])).toBeUndefined();
  expect(owed([ask('error'), ask('lost'), ask('error')])).toBe(
    'ask:error(2),ask:lost',
  );
  expect(owed([ask('none-owed')])).toBe('ask:none-owed');
  expect(owed([ask('done')])).toBe('ask:done');
  expect(owed([ask('refused')], { skip: 'base' })).toBeUndefined();
  expect(
    stalledTried(
      { state: 'review-owed', actions: [ask('refused')] },
      false,
      ASK_ATTEMPTS,
    ),
  ).toBeUndefined();
  const blocked = (actions: MoverAction[]) =>
    stalledTried({ state: 'review-blocked', actions }, true, ASK_ATTEMPTS);
  expect(blocked([])).toBeUndefined();
  expect(blocked([tell])).toBe('tell:done');
  expect(blocked([tell, ask('error')])).toBeUndefined();
  expect(blocked([{ kind: 'head-line', at, result: 'error' }, tell])).toBe(
    'head-line:error,tell:done',
  );
  for (const state of [
    'draft-red',
    'in-review',
    'changes',
    'approved-dirty',
    'approved-waiting',
  ] as const)
    expect(
      stalledTried(
        { state, actions: [ask('refused'), tell] },
        true,
        ASK_ATTEMPTS,
      ),
    ).toBeUndefined();
  // Build step 4's: a ready pull request's too.
  const dirty = (actions: MoverAction[], mergedClean?: number) =>
    stalledTried(
      {
        state: 'approved-dirty',
        actions,
        ...(mergedClean ? { mergedClean } : {}),
      },
      false,
      ASK_ATTEMPTS,
    );
  const told: MoverAction = { kind: 'merge-base', at, result: 'done' };
  expect(dirty([ask('done'), told])).toBe('ask:done,merge-base:done');
  expect(dirty([], ASK_ATTEMPTS - 1)).toBeUndefined();
  expect(dirty([], ASK_ATTEMPTS)).toBe('merge-check:clean(3)');
  expect(dirty([told], 1)).toBe('merge-base:done,merge-check:clean');
  const marked = (...results: (ActionResult | undefined)[]) =>
    stalledTried(
      {
        state: 'approved-waiting',
        actions: results.map((result) => ({
          kind: 'ready',
          at,
          ...(result ? { result } : {}),
        })),
      },
      false,
      ASK_ATTEMPTS,
    );
  expect(marked()).toBeUndefined();
  expect(marked(undefined)).toBeUndefined();
  expect(marked('error', 'error')).toBeUndefined();
  expect(marked('error', 'error', 'error')).toBe('ready:error(3)');
  expect(marked('done')).toBe('ready:done');
  // A lost mark is made again, as a failed one is.
  expect(marked('lost')).toBeUndefined();
  expect(marked('error', 'lost', 'error')).toBe('ready:error(2),ready:lost');
});

test("build step 3's routing is an action left, and its lead line is the lead told", () => {
  const at = '2026-12-24T10:00:00.000Z';
  const owner = '00000000-0000-4000-8000-000000000001';
  const blocked = (actions: MoverAction[]) =>
    stalledTried({ state: 'review-blocked', actions }, true, ASK_ATTEMPTS);
  // A stale `Head:` line (a tell that stated another head, or none) is
  // build step 3's to route, before and after its deadline.
  for (const stated of ['b'.repeat(40), null])
    expect(
      blocked([{ kind: 'tell', at, result: 'done', stated }]),
    ).toBeUndefined();
  const tell: MoverAction = { kind: 'tell', at, result: 'done' };
  const routing: MoverAction[] = [
    { kind: 'deadline', at, cause: 'self-check', owner, due: at },
    { kind: 'handoff', at, cause: 'self-check', result: 'done' },
    {
      kind: 'lead',
      at,
      cause: 'self-check',
      reason: 'no-seat',
      result: 'done',
    },
  ];
  for (const one of routing) {
    expect(blocked([tell, one])).toBeUndefined();
    expect(
      stalledTried(
        {
          state: 'approved-dirty',
          actions: [one],
          mergedClean: ASK_ATTEMPTS,
        },
        false,
        ASK_ATTEMPTS,
      ),
    ).toBeUndefined();
  }
  // Without them the same tell, and the same clean merges, are reported.
  expect(blocked([tell])).toBe('tell:done');
  expect(
    stalledTried(
      { state: 'approved-dirty', actions: [], mergedClean: ASK_ATTEMPTS },
      false,
      ASK_ATTEMPTS,
    ),
  ).toBe('merge-check:clean(3)');
});

test('the line waits for twice the limit, and a limit after the last action and the last scratch merge', () => {
  const since = Date.parse('2026-12-24T10:00:00Z');
  const record = {
    state: 'review-owed' as const,
    since: new Date(since).toISOString(),
    head: HEAD,
    actions: [
      {
        kind: 'ask' as const,
        at: new Date(since + 15 * MINUTE).toISOString(),
        result: 'refused' as const,
      },
    ],
  };
  const at = (minutes: number, extra = {}) =>
    stalledLine(
      { ...record, ...extra },
      {
        number: 5,
        limit: 10 * MINUTE,
        now: since + minutes * MINUTE,
        draft: true,
        attempts: ASK_ATTEMPTS,
      },
    );
  expect(at(19)).toBeUndefined();
  // Twice the limit, but the ask is only five minutes old.
  expect(at(20)).toBeUndefined();
  expect(at(25)).toEqual({
    line: `ACTION pr-stalled pr:5 review-owed:${HEAD} 25 ask:refused`,
    minutes: 25,
    tried: 'ask:refused',
  });
  expect(
    at(25, { mergedAt: new Date(since + 20 * MINUTE).toISOString() }),
  ).toBeUndefined();
  // An action still left, or no limit, gives no line.
  expect(
    at(60, { actions: [{ ...record.actions[0], result: 'error' }] }),
  ).toBeUndefined();
  expect(
    stalledLine(record, {
      number: 5,
      limit: 0,
      now: since + 600 * MINUTE,
      draft: true,
      attempts: ASK_ATTEMPTS,
    }),
  ).toBeUndefined();
  // A token the pattern refuses gives no line.
  expect(at(25, { head: 'not-a-head' })).toBeUndefined();
});
