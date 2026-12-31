import { outcomeRoute } from '../outcome-routing.ts';
import type { TaskCost } from '../task-runner.ts';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Accounts, Entry, Routes } from '../capacity.ts';
import { emptyState, foldLines, type FactoryState } from '../fold.ts';
import { pairedRole, seatOf, USAGE_POLICY } from '../project.ts';
import { SEATS } from '../builders.ts';
import { ROUTES } from '../recycle.ts';
import {
  capacityLines,
  heldChoice,
  Router,
  routePolicy,
  type Route,
  type RouterInput,
} from '../router.ts';
import type { ProvidersReading } from '../runtime-providers.ts';
import { eventProblem, stamp } from '../schema.ts';
import type { Draft } from '../state.ts';
import { usageLimit, type HistoryEntry, type Reading } from '../usage.ts';

// The router is checked against the policy it was written for, not the
// product's live setting, which the owner may change.
vi.mock('../project.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../project.ts')>();
  return {
    ...actual,
    USAGE_POLICY: {
      ...actual.USAGE_POLICY,
      pollMs: 300_000,
      sessionPct: 85,
      weeklyPct: 90,
      weeklyPaceMarginPct: 15,
      get accounts() {
        return undefined;
      },
      get reserved() {
        return undefined;
      },
    },
  };
});

afterEach(() => vi.restoreAllMocks());

const HOUR = 60 * 60_000;
const OPUS: Entry = {
  provider: 'claude',
  model: 'claude-opus-5-6',
  thinking: 'high',
  mode: 'auto',
};
const SONNET: Entry = { ...OPUS, model: 'claude-sonnet-5-6' };
const SOL: Entry = {
  provider: 'codex',
  model: 'gpt-6.2-sol',
  thinking: 'high',
  mode: 'auto-review',
};
const NEON: Entry = {
  provider: 'antigravity',
  model: 'gemini-4-neon',
  thinking: 'high',
  mode: 'full-access',
};

// Every account's week resets at the same instant, and NOW is half way
// through it. With no history the projection is the burn since the reset, so
// an account projects twice its use: its headroom is 90 - 2 x used.
const RESET = '2026-12-21T23:19:50.000Z';
const NOW = new Date(Date.parse(RESET) - 84 * HOUR);
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

const weekly = (
  account: Reading['account'],
  usedPct: number,
  observedAt = NOW,
): Reading => ({
  account,
  window: 'weekly',
  usedPct,
  resetsAt: RESET,
  observedAt: observedAt.toISOString(),
});
const fiveHour = (account: Reading['account'], usedPct: number): Reading => ({
  account,
  window: '5-hour',
  usedPct,
  resetsAt: at(120).toISOString(),
  observedAt: NOW.toISOString(),
});
const limited = (until: Date): Accounts[string] => ({
  until: until.toISOString(),
  seen: NOW.toISOString(),
  session: '8fd15195',
});

const router = (input: Partial<RouterInput> & { routes: Routes }) =>
  new Router({
    accounts: {},
    usage: [],
    history: [],
    now: NOW,
    ...input,
  });

/** The fold after these events, as the recycle job reads it. */
function folded(drafts: readonly (Draft & { at: Date })[]): FactoryState {
  const state = emptyState();
  foldLines(
    state,
    drafts.map(({ at, ...draft }) =>
      JSON.stringify({ v: 1, ...draft, ts: stamp(at) }),
    ),
  );
  return state;
}

/** A role's earlier choice, as its last `route:` event recorded it. */
const held = (role: string, account: string, since: Date) =>
  folded([
    {
      at: since,
      by: 'collector:recycle',
      op: 'note',
      subject: `route:${role}`,
      note: `${role} starts on ${account}`,
      fields: { account, since: since.toISOString() },
    },
  ]);

const started = (route: Route | null): Route & { entry: Entry } => {
  if (!route?.entry) throw new Error('no route');
  return route;
};

test('a review honors the last full weekly poll until reset even with a missing snapshot', () => {
  const routes = { security: [OPUS], 'backend-a': [OPUS] };
  // The server polled before both dispatches. Its weekly reading still
  // covers the next 57 minutes even if the last refresh missed the window.
  const reset = at(57).toISOString();
  const full = { ...weekly('claude', 100, at(-45)), resetsAt: reset };
  const history = [
    { at: at(-46).toISOString(), readings: [full], sessions: null },
  ];
  const r = router({ routes, history });
  expect(r.route('security')?.entry).toBeNull();
  expect(r.builderRoute('backend-a')?.entry).toBeNull();
  const old = weekly('claude', 36, at(-70));
  expect(
    router({ routes, history, usage: [old] }).route('security')?.entry,
  ).toBeNull();
  expect(
    router({ routes, history, now: at(57) }).route('security')?.entry,
  ).toEqual(OPUS);
  expect(
    router({ routes, history, usage: [weekly('claude', 43)] }).route('security')
      ?.entry,
  ).toEqual(OPUS);
});

test('a session stop rules out both work starts until the named reset', () => {
  const routes = { 'backend-a': [OPUS], security: [OPUS] };
  const accounts = { claude: limited(at(35)) };
  const usage = [weekly('claude', 29)];
  const r = router({ routes, usage, accounts });
  expect(r.route('security')).toMatchObject({ room: false });
  expect(r.builderRoute('backend-a')?.entry).toBeNull();
  expect(r.lines()).toEqual([
    expect.stringContaining('next reset ' + at(35).toISOString()),
    expect.stringContaining('next reset ' + at(35).toISOString()),
  ]);
  expect(
    router({ routes, accounts, usage, now: at(35) }).builderRoute('backend-a')
      ?.entry,
  ).toEqual(OPUS);
});

describe('the hard rules stay as they were before the router', () => {
  test('G6 never runs on Codex, even when Codex has the most headroom', () => {
    const routes: Routes = { security: [SOL, OPUS] };
    const usage = [weekly('codex', 1), weekly('claude', 44)];
    const route = router({
      routes,
      usage,
      policy: { ...routePolicy(), preferred: ['codex'] },
    }).route('security');
    expect(route).toMatchObject({ entry: OPUS, room: true });
    expect(route!.candidates.map((one) => one.account)).toEqual(['claude']);
    // Claude limited too: its first allowed entry, as before, never Codex.
    expect(
      router({ routes, usage, accounts: { claude: limited(at(300)) } }).route(
        'security',
      ),
    ).toMatchObject({ entry: OPUS, room: false });
  });

  test("a reserved account takes no builder, whatever its headroom, and stays the gates'", () => {
    vi.spyOn(USAGE_POLICY, 'reserved', 'get').mockReturnValue({
      'antigravity-gemini': ['reviewer', 'security'],
    });
    const routes: Routes = {
      'backend-a': [OPUS, NEON],
      reviewer: [OPUS, NEON],
    };
    const usage = [
      weekly('claude', 40),
      fiveHour('claude', 100),
      weekly('antigravity-gemini', 1),
    ];
    expect(router({ routes, usage }).route('backend-a')).toEqual({
      entry: null,
      reason: `no account has room: claude projects 80% at reset (limited until ${at(120).toISOString()}), antigravity-gemini projects 2% at reset (reserved for reviewer, security)`,
      candidates: expect.any(Array),
    });
    expect(router({ routes, usage }).route('reviewer')?.entry).toEqual(NEON);
  });

  test('an ended subscription takes nothing, even as the last option', () => {
    vi.spyOn(USAGE_POLICY, 'accounts', 'get').mockReturnValue({
      codex: { endsAt: at(-60).toISOString().replace('.000Z', 'Z') },
    });
    const routes: Routes = { 'backend-a': [SOL, OPUS] };
    const route = router({
      routes,
      usage: [weekly('codex', 1), weekly('claude', 80)],
    }).route('backend-a');
    expect(route).toMatchObject({
      entry: OPUS,
      reason: expect.stringMatching(
        /^claude projects 160% at reset \(over target\) vs codex 2% \(subscription ended at .*\) \(every account with room projects over target\)$/,
      ),
    });
  });

  test('a limit seen in an error rules its account out, preferred or not', () => {
    const routes: Routes = { 'backend-a': [OPUS, SOL] };
    const usage = [weekly('claude', 1), weekly('codex', 40)];
    expect(router({ routes, usage }).route('backend-a')?.entry).toEqual(OPUS);
    expect(
      router({
        routes,
        usage,
        accounts: { claude: limited(at(30)) },
      }).route('backend-a')?.entry,
    ).toEqual(SOL);
  });

  test('current usage at 100% rules its account out, and 99.9% (including 85% 5-hour and 90% weekly) does not', () => {
    const routes: Routes = { 'backend-a': [OPUS, SOL] };
    const usage = (five: number) => [
      weekly('claude', 1),
      fiveHour('claude', five),
      weekly('codex', 40),
    ];
    expect(
      router({ routes, usage: usage(85) }).route('backend-a')?.entry,
    ).toEqual(OPUS);
    expect(
      router({ routes, usage: usage(99.9) }).route('backend-a')?.entry,
    ).toEqual(OPUS);
    expect(
      router({ routes, usage: usage(100) }).route('backend-a')?.entry,
    ).toEqual(SOL);
    // Current weekly usage below 100% (even 90% or 99.9%) is not refused; 100% is.
    expect(
      router({
        routes: { 'backend-a': [OPUS] },
        usage: [weekly('claude', 90)],
      }).route('backend-a')?.entry,
    ).toEqual(OPUS);
    expect(
      router({
        routes,
        usage: [weekly('claude', 100), weekly('codex', 40)],
      }).route('backend-a')?.entry,
    ).toEqual(SOL);
  });

  test('the weekly pace line no longer rules an account out by itself', () => {
    // 50% used half way through the week is over the old pace test (even
    // pace 50% + 15 is 65%: 66% is over it), yet the account is within
    // target only by projection; at 66% it projects 132%, over target, but
    // it is the role's last option.
    const routes: Routes = { 'backend-a': [SOL] };
    const usage = [weekly('codex', 66)];
    expect(usageLimit(usage, 'codex', NOW)).toBe(RESET);
    expect(usageLimit(usage, 'codex', NOW, 0, false)).toBeNull();
    expect(router({ routes, usage }).route('backend-a')).toMatchObject({
      entry: SOL,
      room: true,
    });
  });
});

describe('the target, the preferred accounts and headroom', () => {
  test('an account projected over target is ruled out unless it is the last option', () => {
    const routes: Routes = { 'backend-a': [SOL, NEON] };
    expect(
      router({
        routes,
        usage: [weekly('codex', 50), weekly('antigravity-gemini', 30)],
      }).route('backend-a'),
    ).toMatchObject({
      entry: NEON,
      reason:
        'antigravity-gemini projects 60% at reset vs codex 100% (over target) (most headroom)',
    });
    // Both over: the one least over target.
    expect(
      router({
        routes,
        usage: [weekly('codex', 55), weekly('antigravity-gemini', 46)],
      }).route('backend-a'),
    ).toMatchObject({
      entry: NEON,
      reason:
        'antigravity-gemini projects 92% at reset (over target) vs codex 110% (over target) (every account with room projects over target)',
    });
    // Second sessions also never wait for projected quota alone: when both
    // project over target - margin, pick the one with most room and log it.
    expect(
      router({
        routes,
        usage: [weekly('codex', 55), weekly('antigravity-gemini', 46)],
      }).route('backend-a', 10),
    ).toMatchObject({
      entry: NEON,
      room: true,
      reason:
        'antigravity-gemini projects 92% at reset (over target) vs codex 110% (over target) (every account with room projects over target)',
    });
    // Current usage at 100 - margin (90%) does refuse the account for a second session.
    expect(
      router({
        routes: { 'backend-a': [NEON] },
        usage: [weekly('antigravity-gemini', 90)],
      }).route('backend-a', 10),
    ).toMatchObject({ entry: null });
  });

  test('the preferred Claude accounts come first while they stay within target', () => {
    const routes: Routes = { 'backend-a': [SOL, OPUS] };
    expect(
      router({
        routes,
        usage: [weekly('codex', 5), weekly('claude', 40)],
      }).route('backend-a'),
    ).toMatchObject({
      entry: OPUS,
      reason:
        'claude projects 80% at reset vs codex 10% (preferred and within target)',
    });
    expect(
      router({
        routes,
        usage: [weekly('codex', 5), weekly('claude', 46)],
      }).route('backend-a')?.entry,
    ).toEqual(SOL);
  });

  test("the others rank by headroom, with the role's own order inside the 10-point band", () => {
    const routes: Routes = { 'backend-a': [SOL, NEON] };
    const route = (codex: number, gemini: number) =>
      router({
        routes,
        usage: [weekly('codex', codex), weekly('antigravity-gemini', gemini)],
      }).route('backend-a');
    // Headroom 30 against 50: Gemini.
    expect(route(30, 20)?.entry).toEqual(NEON);
    // Headroom 30 against 38: inside the band, so the role's first.
    expect(route(30, 26)).toMatchObject({
      entry: SOL,
      reason:
        "codex projects 60% at reset vs antigravity-gemini 52% (within 10 points of the most headroom, first in the role's order)",
    });
  });

  test('no reading is never taken as zero: it ranks after any account known to be within target', () => {
    const routes: Routes = { 'backend-a': [SOL, NEON] };
    expect(
      router({ routes, usage: [weekly('antigravity-gemini', 40)] }).route(
        'backend-a',
      ),
    ).toMatchObject({
      entry: NEON,
      reason:
        'antigravity-gemini projects 80% at reset vs codex unknown (most headroom)',
    });
    // Before an account known to be over target.
    expect(
      router({ routes, usage: [weekly('antigravity-gemini', 50)] }).route(
        'backend-a',
      )?.entry,
    ).toEqual(SOL);
  });

  test('a stale reading stands in for the projection against its pace line', () => {
    const routes: Routes = { 'backend-a': [SOL] };
    const stale = [weekly('codex', 50, at(-120))];
    expect(router({ routes, usage: stale }).route('backend-a')).toMatchObject({
      entry: SOL,
      reason:
        'codex is 50% used against its pace line 65% (no projection yet) (most headroom)',
    });
  });
});

describe('no flapping', () => {
  const routes: Routes = { 'backend-a': [SOL, OPUS] };
  const usage = [weekly('codex', 30), weekly('claude', 10)];

  test('a role keeps its choice for 60 minutes unless a hard rule fires', () => {
    const state = held('backend-a', 'codex', at(-30));
    expect(router({ routes, usage, state }).route('backend-a')).toMatchObject({
      entry: SOL,
      switchedFrom: null,
      since: at(-30).toISOString(),
      reason: expect.stringContaining(
        `(held since ${at(-30).toISOString().slice(11, 16)}Z until at least ${at(30).toISOString().slice(11, 16)}Z)`,
      ),
    });
    // At the end of the dwell it moves to the preferred account.
    expect(
      router({ routes, usage, state, now: at(30) }).route('backend-a'),
    ).toMatchObject({
      entry: OPUS,
      switchedFrom: 'codex',
      since: at(30).toISOString(),
    });
    // A hard rule moves it at once.
    expect(
      router({
        routes,
        usage: [...usage, fiveHour('codex', 100)],
        state,
      }).route('backend-a'),
    ).toMatchObject({ entry: OPUS, switchedFrom: 'codex' });
  });

  test('after the dwell a role switches only to an account better by more than the band', () => {
    const others: Routes = { 'backend-a': [SOL, NEON] };
    const state = held('backend-a', 'antigravity-gemini', at(-120));
    const route = (codex: number) =>
      router({
        routes: others,
        usage: [weekly('codex', codex), weekly('antigravity-gemini', 30)],
        state,
      }).route('backend-a');
    // Codex 38 against Gemini 30: 8 points, inside the band.
    expect(route(26)).toMatchObject({
      entry: NEON,
      reason: expect.stringContaining(
        'no account is better by more than 10 points',
      ),
    });
    // Codex 45 against 30: it switches.
    expect(route(22.5)).toMatchObject({
      entry: SOL,
      switchedFrom: 'antigravity-gemini',
    });
  });

  test('the band is measured from the most headroom, not from the account the order picked inside it', () => {
    // No preferred account: Claude 42, Codex 50, Gemini 35 points of headroom,
    // Gemini held for two hours. Claude is first in the order inside the band
    // of Codex's 50, and Codex is 15 points better than Gemini: it switches.
    const routes: Routes = { 'backend-a': [OPUS, SOL, NEON] };
    expect(
      router({
        routes,
        usage: [
          weekly('claude', 24),
          weekly('codex', 20),
          weekly('antigravity-gemini', 27.5),
        ],
        state: held('backend-a', 'antigravity-gemini', at(-120)),
        policy: { ...routePolicy(), preferred: [] },
      }).route('backend-a'),
    ).toMatchObject({
      entry: OPUS,
      switchedFrom: 'antigravity-gemini',
      reason: expect.stringContaining(
        "(within 10 points of the most headroom, first in the role's order; switched from antigravity-gemini",
      ),
    });
  });

  test("a seat's second session holds its own choice, not its seat's", () => {
    // The real second session of backend-a, which runs on its seat's routes.
    const second = pairedRole('backend-a')!;
    expect(seatOf(second)).toBe('backend-a');
    const r = router({ routes, usage });
    const draft = r.started(
      second,
      started(r.route(second, 10)),
      'collector:recycle',
    );
    expect(draft.subject).toBe(`route:${second}`);
    expect(eventProblem({ v: 1, ...draft, ts: stamp(NOW) })).toBeUndefined();
    expect(r.choice(second)).toMatchObject({ account: 'claude' });
    expect(r.choice('backend-a')).toBeNull();
    const state = folded([{ ...draft, at: NOW }]);
    expect(heldChoice(state, second)).toMatchObject({ account: 'claude' });
    expect(heldChoice(state, 'backend-a')).toBeNull();
  });

  test('the choice is the latest route event, so it survives a restart', () => {
    const r = router({ routes, usage });
    const route = started(r.route('backend-a'));
    const draft = r.started('backend-a', route, 'collector:recycle');
    expect(draft).toEqual({
      by: 'collector:recycle',
      op: 'note',
      subject: 'route:backend-a',
      note: 'backend-a starts on claude/claude-opus-5-6: claude projects 20% at reset vs codex 60% (preferred and within target)',
      fields: {
        account: 'claude',
        since: NOW.toISOString(),
        entry: 'claude/claude-opus-5-6',
        switched_from: null,
        started_role: 'backend-a',
      },
    });
    expect(eventProblem({ v: 1, ...draft, ts: stamp(NOW) })).toBeUndefined();
    // Within the tick the router holds it; after a restart, the fold does.
    expect(r.choice('backend-a')).toEqual({
      account: 'claude',
      since: NOW.toISOString(),
    });
    const state = folded([{ ...draft, at: NOW }]);
    expect(heldChoice(state, 'backend-a')).toEqual({
      account: 'claude',
      since: NOW.toISOString(),
    });
    expect(
      router({ routes, usage, state, now: at(5) }).choice('backend-a'),
    ).toEqual({ account: 'claude', since: NOW.toISOString() });
  });

  test('only a collector writes a route event, and only as a note', () => {
    const event = {
      v: 1,
      ts: stamp(NOW),
      op: 'note',
      subject: 'route:backend-a',
      note: 'n',
      fields: { account: 'codex', since: NOW.toISOString() },
    };
    expect(eventProblem({ ...event, by: 'collector:reviews' })).toBeUndefined();
    expect(eventProblem({ ...event, by: 'backend-a:8fd15195' })).toBe(
      'only the router writes a route event, as a collector note',
    );
    expect(eventProblem({ ...event, by: 'collector:recycle', op: 'set' })).toBe(
      'only the router writes a route event, as a collector note',
    );
  });
});

describe('the starts of one tick', () => {
  test('spread across accounts in proportion to headroom', () => {
    // Codex has 60 points of headroom, Gemini 30: two starts to one. The
    // 18:18Z tick of 2026-12-16 started eight builders at once.
    const roles = Array.from({ length: 9 }, (_, i) => `builder-${i}`);
    const routes: Routes = Object.fromEntries(
      roles.map((role) => [role, [SOL, NEON]]),
    );
    const r = router({
      routes,
      usage: [weekly('codex', 15), weekly('antigravity-gemini', 30)],
    });
    const placed: string[] = [];
    for (const role of roles) {
      const route = started(r.route(role));
      r.started(role, route, 'collector:recycle');
      placed.push(route.account);
    }
    expect(placed).toEqual([
      'codex',
      'codex',
      'antigravity-gemini',
      'codex',
      'codex',
      'antigravity-gemini',
      'codex',
      'codex',
      'antigravity-gemini',
    ]);
  });

  test('a working session is never moved: only a start asks the router', () => {
    // The router has no call that touches a running session; a role holding
    // Codex that switches to Claude does so only for its next start.
    const routes: Routes = { 'backend-a': [SOL, OPUS] };
    const state = held('backend-a', 'codex', at(-120));
    const r = router({
      routes,
      usage: [weekly('codex', 30), weekly('claude', 10)],
      state,
    });
    expect(Object.getOwnPropertyNames(Router.prototype).sort()).toEqual([
      'band',
      'best',
      'builderRoute',
      'candidates',
      'cannotStart',
      'choice',
      'constructor',
      'lines',
      'measuredCost',
      'paced',
      'pick',
      'replacement',
      'route',
      'started',
      'weekly',
    ]);
    expect(r.route('backend-a')?.entry).toEqual(OPUS);
  });
});

describe('a session stuck at its usage limit', () => {
  test('is replaced on another account by the same rules, never on its own', () => {
    const routes: Routes = { 'backend-a': [OPUS, SOL, NEON] };
    const usage = [
      weekly('claude', 10),
      weekly('codex', 40),
      weekly('antigravity-gemini', 10),
    ];
    const accounts = { claude: limited(at(300)) };
    // A replacement must run where the builder keeps its worktree.
    expect(
      router({ routes, usage, accounts }).replacement(
        'backend-a',
        at(300),
        'claude',
        undefined,
        (entry) => entry.provider === SOL.provider,
      ),
    ).toMatchObject({ entry: SOL });
    // The most headroom: Gemini, not the Codex next in the list.
    expect(
      router({ routes, usage, accounts }).replacement(
        'backend-a',
        at(300),
        'claude',
      ),
    ).toMatchObject({ entry: NEON });
    expect(
      router({ routes, usage, accounts }).replacement(
        'backend-a',
        at(60),
        'claude',
      ),
    ).toEqual({
      why: `its usage limit resets in 60 minutes (at ${at(60).toISOString()}): the watch job resumes it`,
    });
  });
});

describe('a Claude 5-hour limit does not stall builders while another account has headroom', () => {
  test('every builder of a full tick starts on Codex', () => {
    vi.spyOn(USAGE_POLICY, 'reserved', 'get').mockReturnValue({
      'antigravity-gemini': ['reviewer', 'security'],
    });
    const builders = SEATS.map(({ role }) => role);
    const usage = [
      weekly('claude', 10),
      fiveHour('claude', 100),
      weekly('codex', 20),
      weekly('antigravity-gemini', 1),
    ];
    const r = router({ routes: ROUTES, usage });
    for (const role of builders) {
      const route = started(r.route(role));
      expect(route.entry, role).toEqual(SOL);
      r.started(role, route, 'collector:recycle');
    }
    // Codex over target is still the last option: builders do not wait.
    const over = router({
      routes: ROUTES,
      usage: [...usage.slice(0, 2), weekly('codex', 50)],
    });
    expect(over.route('backend-a')).toMatchObject({ entry: SOL, room: true });
  });
});

describe('operating routing policy', () => {
  const routes = { 'backend-a': [SONNET, SOL] };
  const nearReset = (usedPct: number) => ({
    ...weekly('codex', usedPct),
    resetsAt: at(20 * 60).toISOString(),
  });

  test.each([
    { boostHours: 48, usedPct: 70, stopped: false, account: 'codex' },
    { boostHours: 24, usedPct: 70, stopped: false, account: 'codex' },
    { boostHours: 12, usedPct: 70, stopped: false, account: 'claude' },
    { boostHours: 0, usedPct: 70, stopped: false, account: 'claude' },
    { boostHours: 48, usedPct: 83, stopped: false, account: 'claude' },
    { boostHours: 48, usedPct: 70, stopped: true, account: 'claude' },
  ])(
    'boost $boostHours hours, $usedPct% used with limit $stopped picks $account',
    ({ boostHours, usedPct, stopped, account }) => {
      const usage = [weekly('claude', 10), nearReset(usedPct)];
      if (stopped) usage.push(fiveHour('codex', 100));
      const route = started(
        router({
          routes,
          usage,
          policy: { ...routePolicy(), boostHours },
        }).builderRoute('backend-a'),
      );
      expect(route.account).toBe(account);
      expect(route.reason.includes('unused quota before reset')).toBe(
        account === 'codex',
      );
    },
  );

  test('an account whose subscription ended cannot take its expiring quota boost', () => {
    vi.spyOn(USAGE_POLICY, 'accounts', 'get').mockReturnValue({
      codex: { endsAt: NOW.toISOString() },
    });
    expect(
      router({
        routes,
        usage: [weekly('claude', 10), nearReset(15)],
      }).builderRoute('backend-a'),
    ).toMatchObject({ account: 'claude' });
  });

  test('overrides to target, band and dwell change admission, ties and switches', () => {
    const usage = [weekly('claude', 38), weekly('codex', 35)];
    const policy = { ...routePolicy(), preferred: [] };
    const state = held('backend-a', 'claude', at(-10));
    const account = (overrides: Partial<typeof policy>) =>
      started(
        router({
          routes,
          usage,
          state,
          policy: { ...policy, ...overrides },
        }).builderRoute('backend-a'),
      ).account;
    expect(account({ dwellMinutes: 0 })).toBe('claude');
    expect(account({ bandPct: 0 })).toBe('claude');
    expect(account({ bandPct: 0, dwellMinutes: 0 })).toBe('codex');
    expect(account({ targetPct: 75 })).toBe('codex');
  });

  test('builder starts never wait for projected quota, pick the account with most room, and log over-target starts (issue 316)', () => {
    // At half way through the week, 47% used projects 94% + 1% start cost = 95%;
    // Codex at 60% projects 120% + 1% = 121%.
    const usage = [weekly('claude', 47), weekly('codex', 60)];
    // Even at default targetPct 90, builders start on the account with most room and log it.
    const overDefault = router({ routes, usage }).builderRoute('backend-a');
    expect(overDefault).toMatchObject({
      account: 'claude',
      entry: SONNET,
      room: true,
    });
    expect(overDefault?.reason).toContain(
      'claude projects 95% at reset (over target)',
    );
    expect(overDefault?.reason).toContain(
      'every account with room projects over target',
    );

    // With operating targetPct 100 (overriding project weeklyPct 90), 95% is within target.
    const raised = router({
      routes,
      usage,
      policy: { ...routePolicy(), targetPct: 100 },
    }).builderRoute('backend-a');
    expect(raised).toMatchObject({
      account: 'claude',
      entry: SONNET,
      room: true,
    });
    expect(raised?.reason).toContain('claude projects 95% at reset');
    expect(raised?.reason).not.toContain(
      'claude projects 95% at reset (over target)',
    );
    expect(raised?.reason).toContain('preferred and within target');
  });

  test('second sessions use operating targetPct and margin, prefer accounts with room, and never wait on projection alone', () => {
    const threeAccounts = { 'backend-a': [SONNET, SOL, NEON] };
    // Gemini at 33% weekly half way through the week projects 66% raw; 15 live
    // working sessions reserve 15% plus 1% for the start -> 82% projected.
    // Claude at 46% projects 92% + 1% = 93%; Codex at 57% projects 114% + 1% = 115%.
    const usage = [
      weekly('claude', 46),
      weekly('codex', 57),
      weekly('antigravity-gemini', 33),
    ];
    const sessions = {
      'antigravity-gemini': {
        'worker-a': Array.from(
          { length: 15 },
          (_, index) => `aaaa${String(index).padStart(4, '0')}`,
        ),
      },
    };
    const margin = 10;
    // At default target 90 - 10 = 80, all three project over target, yet a second
    // session still starts on Gemini (most room: 82% vs Claude 93%) and logs it.
    const overSecond = router({
      routes: threeAccounts,
      usage,
      sessions,
    }).builderRoute('backend-a-2', margin);
    expect(overSecond).toMatchObject({
      account: 'antigravity-gemini',
      entry: NEON,
      room: true,
    });
    expect(overSecond?.reason).toContain(
      'antigravity-gemini projects 82% at reset (over target)',
    );
    expect(overSecond?.reason).toContain(
      'every account with room projects over target',
    );

    const raised = router({
      routes: threeAccounts,
      usage,
      sessions,
      policy: { ...routePolicy(), targetPct: 100 },
    });
    // First session (margin 0, target 100) prefers Claude at 93% (within target).
    expect(raised.builderRoute('backend-a', 0)).toMatchObject({
      account: 'claude',
      room: true,
    });
    // Second session (margin 10, target 90) sees Gemini within target (82% <= 90)
    // and Claude over target (93% > 90).
    const second = raised.builderRoute('backend-a-2', margin);
    expect(second).toMatchObject({
      account: 'antigravity-gemini',
      entry: NEON,
      room: true,
    });
    expect(second?.reason).toContain(
      'antigravity-gemini projects 82% at reset',
    );
    expect(second?.reason).toContain('claude 93% (over target)');
  });

  test('refuses an account only on real limit errors, exclusions, or current usage at 100% (less margin)', () => {
    const policy = { ...routePolicy(), targetPct: 100 };
    // 90% weekly and 85% 5-hour current usage do NOT refuse a builder start.
    expect(
      router({
        routes: { 'backend-a': [SONNET] },
        usage: [weekly('claude', 90), fiveHour('claude', 85)],
        policy,
      }).builderRoute('backend-a'),
    ).toMatchObject({ account: 'claude', entry: SONNET, room: true });
    // 100% current weekly usage DOES refuse.
    expect(
      router({
        routes: { 'backend-a': [SONNET] },
        usage: [weekly('claude', 100)],
        policy,
      }).builderRoute('backend-a'),
    ).toMatchObject({
      entry: null,
      reason: expect.stringContaining(`limited until ${RESET}`),
    });
    // 100% current 5-hour usage DOES refuse.
    expect(
      router({
        routes: { 'backend-a': [SONNET] },
        usage: [weekly('claude', 40), fiveHour('claude', 100)],
        policy,
      }).builderRoute('backend-a'),
    ).toMatchObject({
      entry: null,
      reason: expect.stringContaining('limited until'),
    });
    // A real limit error DOES refuse.
    expect(
      router({
        routes: { 'backend-a': [SONNET] },
        usage: [weekly('claude', 10)],
        accounts: { claude: limited(at(60)) },
        policy,
      }).builderRoute('backend-a'),
    ).toMatchObject({
      entry: null,
      reason: expect.stringContaining(`limited until ${at(60).toISOString()}`),
    });
    // Second-session margin applies to the 100% current-usage ceiling:
    // 90% current usage is refused when margin=10, admitted when margin=0.
    expect(
      router({
        routes: { 'backend-a': [SONNET] },
        usage: [fiveHour('claude', 90)],
        policy,
      }).builderRoute('backend-a-2', 10),
    ).toMatchObject({ entry: null });
    expect(
      router({
        routes: { 'backend-a': [SONNET] },
        usage: [fiveHour('claude', 90)],
        policy,
      }).builderRoute('backend-a-2', 0),
    ).toMatchObject({ account: 'claude', entry: SONNET, room: true });
  });
});

describe('crewmill capacity', () => {
  test('prints where each role would start and why, in plain words', () => {
    const routes: Routes = { 'backend-a': [SONNET, SOL] };
    const usage = [weekly('claude', 20.5), weekly('codex', 82.5)];
    const lines = capacityLines(routes, {}, NOW, usage);
    expect(lines.slice(lines.indexOf('roles:'))).toEqual([
      'roles:',
      '  backend-a would start on claude/claude-sonnet-5-6: claude projects 42% at reset vs codex 166% (over target) (preferred and within target)',
    ]);
    const state = held('backend-a', 'codex', at(-10));
    expect(
      capacityLines(routes, {}, NOW, usage, undefined, [], state),
    ).toContain(
      '  backend-a would start on claude/claude-sonnet-5-6: claude projects 42% at reset vs codex 166% (over target) (preferred and within target; switched from codex)',
    );
  });
});

// The replay: 2026-12-16 from 14:00 to 19:00Z, with the 35 builder starts the
// Paseo collector recorded in the event log (a new session id on a builder's
// agent subject) and the builder routes of that day (Sol, then Neon, reserved
// for the gates, then Sonnet). Each account burns by the sessions live on it,
// at rates taken from the readings of product issue 4863 and the B1 fixture:
// Codex about 0.08% of its week per session-hour (206 session-hours on 12-15),
// Claude 0.2% of its week and 1.25% of its 5-hour window (8% and 33% at 22:31Z
// with about eight sessions). Codex reads in whole percents, as Paseo gives it.
const STARTS: [time: string, role: string][] = [
  ['14:03:09', 'realtime'],
  ['14:27:02', 'frontend-c'],
  ['14:47:21', 'frontend-b'],
  ['15:21:50', 'platform-c'],
  ['15:21:50', 'platform-d'],
  ['15:45:36', 'frontend-a'],
  ['15:55:00', 'frontend-b'],
  ['15:55:00', 'frontend-c'],
  ['15:55:00', 'platform-b'],
  ['16:08:10', 'design'],
  ['16:19:28', 'backend-b'],
  ['16:30:42', 'realtime'],
  ['16:40:08', 'platform'],
  ['16:51:44', 'frontend-a'],
  ['17:03:08', 'frontend-b'],
  ['17:03:08', 'frontend-c'],
  ['17:03:08', 'platform-b'],
  ['17:14:28', 'frontend-e'],
  ['17:25:30', 'backend-b'],
  ['17:45:16', 'realtime'],
  ['17:45:16', 'platform'],
  ['17:56:32', 'frontend-d'],
  ['18:13:05', 'frontend-c'],
  ['18:16:01', 'platform-b'],
  ['18:16:01', 'design'],
  ['18:18:41', 'backend-a'],
  ['18:18:41', 'backend-b'],
  ['18:18:41', 'frontend-b'],
  ['18:18:41', 'frontend-d'],
  ['18:18:41', 'frontend-e'],
  ['18:18:41', 'backend-c'],
  ['18:18:41', 'realtime'],
  ['18:18:41', 'platform'],
  ['18:29:32', 'frontend-c'],
  ['18:29:32', 'platform-b'],
];
const DAY = '2026-12-16T';
const HELD_SINCE = new Date(`${DAY}13:51:20Z`);
const CODEX_RESET = '2026-12-21T23:19:50.000Z';
const CLAUDE_RESET = '2026-12-22T07:00:00.000Z';
const ROLES = [...new Set(STARTS.map(([, role]) => role))];
const REPLAY_ROUTES: Routes = Object.fromEntries(
  ROLES.map((role) => [role, [SOL, NEON, SONNET]]),
);
const RATE = {
  codex: { weekly: 0.08, fiveHour: 0 },
  claude: { weekly: 0.2, fiveHour: 1.25 },
  'antigravity-gemini': { weekly: 0.05, fiveHour: 0.5 },
} as const;
type Sim = keyof typeof RATE;

interface Pick {
  at: Date;
  role: string;
  account: string;
}

/**
 * Run the five-minute ticks of the window with a picker, and return its
 * starts. Before 14:00 every builder that is live then runs on Codex, as it
 * did; the readings of the day before come from the recorded figures.
 */
function replay(
  pick: (
    role: string,
    now: Date,
    usage: Reading[],
    history: HistoryEntry[],
    tick: { router?: Router },
  ) => { account: string; route?: Route & { entry: Entry } } | null,
  newRouter = false,
): Pick[] {
  vi.spyOn(USAGE_POLICY, 'reserved', 'get').mockReturnValue({
    'antigravity-gemini': ['reviewer', 'security'],
  });
  const start = Date.parse(`${DAY}14:00:00Z`);
  // Codex: 5% at 12-15T05:07Z and 43% at 12-16T19:20Z (recorded): about 1%
  // an hour, 37.7% at 14:00Z. Claude's week began 12-15T07:00Z; 3% at 19:20Z.
  const used: Record<Sim, { weekly: number; fiveHour: number }> = {
    codex: { weekly: 37.7, fiveHour: 0 },
    claude: { weekly: 1.5, fiveHour: 0 },
    'antigravity-gemini': { weekly: 0.5, fiveHour: 0 },
  };
  const readings = (at: number): Reading[] => {
    const observedAt = new Date(at).toISOString();
    const fiveReset = new Date(
      Date.parse(`${DAY}14:10:00Z`) +
        Math.ceil((at - Date.parse(`${DAY}14:10:00Z`) + 1) / (5 * HOUR)) *
          5 *
          HOUR,
    ).toISOString();
    return [
      {
        account: 'codex',
        window: 'weekly',
        usedPct: Math.round(used.codex.weekly),
        resetsAt: CODEX_RESET,
        observedAt,
      },
      {
        account: 'claude',
        window: 'weekly',
        usedPct: Math.round(used.claude.weekly),
        resetsAt: CLAUDE_RESET,
        observedAt,
      },
      {
        account: 'claude',
        window: '5-hour',
        usedPct: Math.round(used.claude.fiveHour),
        resetsAt: fiveReset,
        observedAt,
      },
      {
        account: 'antigravity-gemini',
        window: 'weekly',
        usedPct: used['antigravity-gemini'].weekly,
        resetsAt: '2026-12-23T18:05:16.000Z',
        observedAt,
      },
    ];
  };
  // The day before, read every 30 minutes: Codex at about 1% an hour, Claude
  // from its early reset.
  const history: HistoryEntry[] = [];
  for (let t = start - 24 * HOUR; t < start; t += 30 * 60_000) {
    const back = (start - t) / HOUR;
    const claudeWeek = Math.max(0, 1.5 - back * 0.048);
    history.push({
      at: new Date(t).toISOString(),
      sessions: null,
      readings: readings(t).map((one) =>
        one.account === 'codex' && one.window === 'weekly'
          ? { ...one, usedPct: Math.round(37.7 - back) }
          : one.account === 'claude' && one.window === 'weekly'
            ? { ...one, usedPct: Math.round(claudeWeek) }
            : one,
      ),
    });
  }
  const live = new Map<string, Sim>(
    ROLES.filter((role) => !['platform-c', 'platform-d'].includes(role)).map(
      (role) => [role, 'codex'],
    ),
  );
  const picks: Pick[] = [];
  // The router's memory at 14:00Z: each builder live then chose Codex when
  // its session started, the last of them at 13:51Z.
  let state = emptyState();
  if (newRouter)
    foldLines(
      state,
      [...live.keys()].map((role) =>
        JSON.stringify({
          v: 1,
          ts: stamp(HELD_SINCE),
          by: 'collector:recycle',
          op: 'note',
          subject: `route:${role}`,
          note: `${role} starts on codex/gpt-6.2-sol`,
          fields: { account: 'codex', since: HELD_SINCE.toISOString() },
        }),
      ),
    );
  for (let t = start; t < start + 5 * HOUR; t += 5 * 60_000) {
    const now = new Date(t);
    // The 5-hour window rolls at 14:10Z (it reset again at 19:10Z).
    if (t === Date.parse(`${DAY}14:10:00Z`)) used.claude.fiveHour = 0;
    for (const account of live.values()) {
      used[account].weekly += (RATE[account].weekly * 5) / 60;
      used[account].fiveHour += (RATE[account].fiveHour * 5) / 60;
    }
    const usage = readings(t);
    history.push({ at: now.toISOString(), readings: usage, sessions: null });
    const due = STARTS.filter(([time]) => {
      const when = Date.parse(`${DAY}${time}Z`);
      return when >= t - 5 * 60_000 && when < t;
    });
    const tick: { router?: Router } = {};
    if (newRouter)
      tick.router = new Router({
        routes: REPLAY_ROUTES,
        accounts: {},
        usage,
        history,
        now,
        state,
      });
    const events: string[] = [];
    for (const [, role] of due) {
      const picked = pick(role, now, usage, history, tick);
      if (!picked) continue;
      picks.push({ at: now, role, account: picked.account });
      live.set(role, picked.account as Sim);
      if (picked.route && tick.router)
        events.push(
          JSON.stringify({
            v: 1,
            ...tick.router.started(role, picked.route, 'collector:recycle'),
            ts: stamp(now),
          }),
        );
    }
    if (events.length) {
      state = structuredClone(state);
      foldLines(state, events);
    }
  }
  return picks;
}

/** The most times any role changed account within any 60 minutes. */
function switchesPerHour(picks: readonly Pick[]): number {
  let most = 0;
  for (const role of ROLES) {
    const mine = picks.filter((one) => one.role === role);
    const switches = mine
      .slice(1)
      .filter((one, index) => one.account !== mine[index]!.account)
      .map((one) => one.at.getTime());
    for (const time of switches)
      most = Math.max(
        most,
        switches.filter((other) => other >= time && other < time + HOUR).length,
      );
  }
  return most;
}

describe('replaying 2026-12-16 14:00-19:00Z', () => {
  test('the old first-with-room rule flaps between Codex and Claude around the pace line', () => {
    const picks = replay((role, now, usage) => {
      for (const entry of REPLAY_ROUTES[role]!) {
        const account =
          entry.provider === 'antigravity'
            ? 'antigravity-gemini'
            : entry.provider;
        if (account === 'antigravity-gemini') continue; // reserved for the gates
        if (!usageLimit(usage, account, now)) return { account };
      }
      return null;
    });
    expect(picks).toHaveLength(35);
    // The starts went to Codex, then Claude once Codex crossed its pace
    // line, then back to Codex as it dipped under, and so on.
    const flips = picks
      .slice(1)
      .filter((one, index) => one.account !== picks[index]!.account).length;
    expect(flips).toBeGreaterThanOrEqual(4);
    // Some role flipped more than once within an hour.
    expect(switchesPerHour(picks)).toBeGreaterThan(1);
  });

  test('the router moves the builders off Codex, heading over target, once each, after their choices have held an hour', () => {
    const waits: string[] = [];
    const picks = replay((role, _now, _usage, _history, tick) => {
      const route = tick.router!.route(role);
      if (!route?.entry) {
        waits.push(role);
        return null;
      }
      return { account: route.account, route };
    }, true);
    expect(waits).toEqual([]);
    expect(picks).toHaveLength(35);
    // Codex projected well over its target all afternoon; Claude, preferred,
    // stayed within it. Only the three starts inside the hour after the Codex
    // choices of 13:51Z kept Codex; every later one went to Claude.
    expect(
      picks
        .filter((one) => one.account === 'codex')
        .map((one) => `${one.at.toISOString().slice(11, 16)} ${one.role}`),
    ).toEqual(['14:05 realtime', '14:30 frontend-c', '14:50 frontend-b']);
    const before = [...ROLES]
      .filter((role) => !['platform-c', 'platform-d'].includes(role))
      .map((role) => ({ at: HELD_SINCE, role, account: 'codex' }));
    expect(switchesPerHour([...before, ...picks])).toBe(1);
  });
  test('fresh builders keep starting on Claude while Codex runs over pace without any cap edit', () => {
    const picks = replay((role, _now, _usage, _history, tick) => {
      const route = started(tick.router!.builderRoute(role));
      return { account: route.account, route };
    }, true);
    expect(picks).toHaveLength(35);
    expect(picks.every((one) => one.account === 'claude')).toBe(true);
  });
});

describe('fresh builder credit policy', () => {
  const routes = { 'backend-a': [OPUS, SOL, NEON], reviewer: [OPUS, SOL] };
  const policy = {
    ...routePolicy(),
    preferred: ['claude'],
    builderRanking: 'weeklyRemaining' as const,
    bandPct: 3,
    builderLastResort: [],
    reserved: {},
  };
  const usage = [
    weekly('claude', 85),
    weekly('codex', 60),
    weekly('antigravity-gemini', 75),
  ];

  test('compares live shares even when every projection exceeds 100% and dwell is active', () => {
    const r = router({
      routes,
      usage,
      policy,
      state: held('backend-a', 'claude', at(-1)),
    });
    const choice = started(r.builderRoute('backend-a'));
    expect(choice.account).toBe('codex');
    expect(choice.reason).toContain('weeklyRemaining');
    expect(choice.reason).toContain('claude 15%');
    expect(choice.reason).toContain('codex 40%');
    expect(choice.reason).toContain('antigravity-gemini 25%');
    expect(r.route('reviewer')).toEqual(
      router({ routes, usage }).route('reviewer'),
    );
  });

  test('an unreadable ordinary account still precedes an ordered reserve', () => {
    const r = router({
      routes,
      policy: { ...policy, builderFallbackOrder: ['antigravity', 'codex'] },
      usage: [weekly('codex', 0), weekly('antigravity-gemini', 5)],
    });
    expect(r.builderRoute('backend-a')?.entry).toEqual(OPUS);
  });

  test('an old reading with a future reset is unknown for weekly ranking', () => {
    const r = router({
      routes,
      policy,
      usage: [
        weekly('claude', 5, at(-3 * 24 * 60)),
        weekly('codex', 70),
        weekly('antigravity-gemini', 80),
      ],
    });
    const choice = started(r.builderRoute('backend-a'));
    expect(choice.account).toBe('codex');
    expect(choice.reason).toContain('claude unknown');
  });

  test('a replacement keeps the fallback closed while an ordinary account is available', () => {
    const r = router({
      routes,
      policy: { ...policy, builderFallbackOrder: ['claude'] },
      usage: [weekly('claude', 10), weekly('antigravity-gemini', 10)],
    });
    expect(r.replacement('backend-a', at(300), 'codex')).toMatchObject({
      entry: NEON,
    });
    expect(r.replacement('reviewer', at(300), 'codex')).toMatchObject({
      entry: OPUS,
    });
  });

  test('debits earlier starts this tick while reporting the observed shares', () => {
    const roles = ['backend-a', 'backend-b', 'backend-c'];
    const r = router({
      routes: Object.fromEntries(
        roles.map((role) => [role, routes['backend-a']]),
      ),
      policy,
      usage: [
        weekly('claude', 50),
        weekly('codex', 50),
        weekly('antigravity-gemini', 50),
      ],
    });
    const choices = roles.map((role) => {
      const choice = started(r.builderRoute(role));
      r.started(role, choice, 'collector:recycle');
      expect(choice.reason).toContain('claude 50%');
      return choice.account;
    });
    expect(choices).toEqual(['claude', 'codex', 'antigravity-gemini']);
  });

  test('keeps the held account inside the band, even after dwell', () => {
    const r = router({
      routes,
      policy,
      usage: [...usage, weekly('claude', 63)],
      state: held('backend-a', 'claude', at(-120)),
    });
    expect(r.builderRoute('backend-a')?.entry).toEqual(OPUS);
  });

  test('puts missing readings and per-use Gemini behind a readable subscription', () => {
    const api = { ...NEON, provider: 'gemini' };
    const input = { routes: { 'backend-a': [api, OPUS, SOL] }, policy };
    const choice = started(
      router({ ...input, usage: [weekly('codex', 99)] }).builderRoute(
        'backend-a',
      ),
    );
    expect(choice.entry).toEqual(SOL);
    expect(choice.reason).toContain('claude unknown');
    expect(choice.reason).toContain('gemini per use');
    expect(router(input).builderRoute('backend-a')?.entry).toEqual(api);
  });

  test.each(['projected', 'weeklyRemaining'] as const)(
    'opens ordered fallbacks only after hard limits with %s',
    (builderRanking) => {
      const input = {
        routes,
        policy: {
          ...policy,
          builderRanking,
          builderFallbackOrder: ['antigravity', 'codex'],
        },
      };
      const start = (limits: Reading[]) =>
        started(
          router({ ...input, usage: [...usage, ...limits] }).builderRoute(
            'backend-a',
          ),
        );
      expect(start([]).account).toBe('claude');
      const blocked = fiveHour('claude', 100);
      const first = start([blocked]);
      expect(first.account).toBe('antigravity-gemini');
      expect(first.reason).toContain('ordered fallback');
      expect(
        start([blocked, fiveHour('antigravity-gemini', 100)]).account,
      ).toBe('codex');
      expect(
        outcomeRoute(
          first,
          [],
          '1',
          { role: 'backend', size: 'M', paths: [] },
          NOW,
          { mode: 'on', providers: { antigravity: { ceilingPct: 0 } } },
        ),
      ).toEqual(first);
    },
  );
});

describe('a builder last resort (owner, 2026-12-22: Claude last for builders)', () => {
  const routes: Routes = {
    'backend-a': [SOL, NEON, OPUS],
    security: [NEON, OPUS],
  };
  const policy = { ...routePolicy(), builderLastResort: ['claude'] };
  // Claude is fresh (0%, within target and preferred); Codex and Gemini both
  // project over target, as on 2026-12-22.
  const busy = [
    weekly('claude', 0),
    weekly('codex', 60),
    weekly('antigravity-gemini', 70),
  ];

  test('is not chosen while any earlier account has room, even over target', () => {
    const r = router({ routes, usage: busy, policy });
    expect(r.builderRoute('backend-a')).toMatchObject({
      account: 'codex',
      room: true,
    });
    // A stuck builder's replacement keeps to the same rule.
    expect(r.route('backend-a')).toMatchObject({ account: 'codex' });
    expect(r.builderRoute('backend-a')?.reason).toContain(
      'claude 1% (last resort)',
    );
    // Without the setting the fresh account goes first.
    expect(
      router({ routes, usage: busy }).builderRoute('backend-a'),
    ).toMatchObject({ account: 'claude' });
  });

  test('is chosen once a hard rule rules out every earlier account', () => {
    // Codex at its 5-hour limit, Gemini at 100% of its week.
    const hard = [
      weekly('claude', 95),
      fiveHour('codex', 100),
      weekly('codex', 60),
      weekly('antigravity-gemini', 100),
    ];
    expect(
      router({ routes, usage: hard, policy }).builderRoute('backend-a'),
    ).toMatchObject({ account: 'claude', entry: OPUS, room: true });
    // A real limit error and a 100% week rule them out the same way.
    expect(
      router({
        routes,
        usage: [weekly('claude', 0), weekly('antigravity-gemini', 100)],
        accounts: { codex: limited(at(300)) },
        policy,
      }).builderRoute('backend-a'),
    ).toMatchObject({ account: 'claude' });
  });

  test('a builder held on its last resort leaves it as soon as an earlier account has room', () => {
    const state = held('backend-a', 'claude', at(-5));
    expect(
      router({ routes, usage: busy, policy, state }).builderRoute('backend-a'),
    ).toMatchObject({ account: 'codex', switchedFrom: 'claude' });
  });

  test('does not change a gate or the desk: G6 still starts on the fresh account', () => {
    expect(
      router({ routes, usage: busy, policy }).route('security'),
    ).toMatchObject({ account: 'claude' });
  });
});

describe('an entry the agent runtime cannot start (issue 102)', () => {
  const reading = (
    providers: { provider: string; available: boolean; reason?: string }[],
  ): ProvidersReading => ({
    kind: 'paseo',
    observedAt: NOW.toISOString(),
    providers,
  });
  const noAntigravity = reading([
    { provider: 'claude', available: true },
    { provider: 'codex', available: true },
    {
      provider: 'antigravity',
      available: false,
      reason: 'Paseo reports it unavailable',
    },
  ]);

  test('is skipped with the reason, and the next entry with room starts', () => {
    const routes: Routes = { reviewer: [OPUS, NEON] };
    const usage = [weekly('claude', 5), weekly('antigravity-gemini', 5)];
    // With nothing known of the runtime, the preferred Claude account wins.
    expect(router({ routes, usage }).route('reviewer')?.entry).toEqual(OPUS);
    const route = router({
      routes,
      usage,
      providers: () =>
        reading([
          {
            provider: 'claude',
            available: false,
            reason: 'Paseo reports it unavailable',
          },
          { provider: 'antigravity', available: true },
        ]),
    }).route('reviewer');
    expect(route?.entry).toEqual(NEON);
    expect(route?.reason).toContain(
      '(the paseo runtime cannot start claude: Paseo reports it unavailable)',
    );
  });

  test('a provider the runtime does not list is one it cannot start', () => {
    const route = router({
      routes: { reviewer: [SOL, OPUS] },
      providers: () =>
        reading([
          { provider: 'claude', available: true },
          { provider: 'antigravity', available: true },
        ]),
    }).route('reviewer');
    expect(route?.entry).toEqual(OPUS);
    expect(route?.reason).toContain(
      '(the paseo runtime has no codex provider)',
    );
  });

  test('a role whose every entry the runtime cannot start waits, naming why', () => {
    const route = router({
      routes: { reviewer: [NEON] },
      providers: () => noAntigravity,
    }).route('reviewer');
    expect(route?.entry).toBeNull();
    expect(route?.reason).toBe(
      'no account has room: antigravity-gemini has no weekly reading (the paseo runtime cannot start antigravity: Paseo reports it unavailable)',
    );
  });

  test('no reading, an empty one, or one that lists every provider skips nothing', () => {
    const routes: Routes = { reviewer: [OPUS, NEON] };
    const usage = [weekly('claude', 5), weekly('antigravity-gemini', 5)];
    for (const providers of [
      () => null,
      () => reading([]),
      () =>
        reading([
          { provider: 'claude', available: true },
          { provider: 'antigravity', available: true },
        ]),
    ])
      expect(
        router({ routes, usage, providers }).route('reviewer')?.entry,
      ).toEqual(OPUS);
  });

  test('the runtime is read once a tick, only when a role is routed', () => {
    let reads = 0;
    const r = router({
      routes: { reviewer: [NEON, OPUS], security: [OPUS] },
      providers: () => {
        reads += 1;
        return noAntigravity;
      },
    });
    expect(reads).toBe(0);
    r.route('reviewer');
    r.route('security');
    r.route('reviewer');
    expect(reads).toBe(1);
  });

  test('crewmill capacity and the status report name the entry it cannot start', () => {
    const lines = capacityLines(
      { reviewer: [NEON] },
      {},
      NOW,
      [],
      undefined,
      [],
      null,
      noAntigravity,
    );
    expect(lines).toContain(
      '  reviewer would wait: no account has room: antigravity-gemini has no weekly reading (the paseo runtime cannot start antigravity: Paseo reports it unavailable)',
    );
  });
});

describe('builder outcomes', () => {
  const kind = { role: 'backend', size: 'M', paths: ['api'] };
  const task = (entry: Entry, cost: number, landed = true): TaskCost => ({
    slot: 'backend-a',
    issue: '1',
    provider: entry.provider,
    model: entry.model,
    cost,
    at: NOW.toISOString(),
    routing: {
      ...kind,
      account: entry.provider,
      effort: null,
      startedAt: NOW.toISOString(),
      landedAt: landed ? NOW.toISOString() : null,
      rounds: { g5: 0, g6: 0 },
      ciFailures: 0,
    },
  });
  const route = started(
    router({
      routes: { 'backend-a': [SOL, OPUS] },
      policy: { ...routePolicy(), builderLastResort: [], preferred: [] },
    }).builderRoute('backend-a'),
  );
  const first = route.entry;
  const other = first.provider === SOL.provider ? OPUS : SOL;
  const history = [task(first, 1), task(first, 8, false), task(other, 4)];
  const on = { mode: 'on', explorationPct: 1 } as const;

  test('dry records the alternative without changing the account or hold', () => {
    const result = outcomeRoute(route, history, '410', kind, NOW);
    expect(result).toEqual({
      ...route,
      reason: expect.stringContaining(
        'outcomes dry issue 410: ' + other.provider + '/' + other.model,
      ),
    });
    expect(result.reason).toContain('0.250 landed/$');
  });
  test('abandoned spend counts, and different kinds and incomplete prices do not', () => {
    const tasks = [
      ...history,
      ...[{ role: 'platform' }, { size: 'S' }, { paths: ['docs'] }].map(
        (change) => ({
          ...task(other, 100),
          routing: { ...task(other, 100).routing!, ...change },
        }),
      ),
      { ...task(other, 100), unpricedRequests: 1 },
      task(other, 0),
    ];
    const result = outcomeRoute(route, tasks, '410', kind, NOW, on);
    expect(result.entry).toEqual(other);
    expect(result.reason).toContain('0.250 landed/$ from 1');
    expect(
      outcomeRoute(route, tasks, '410', { ...kind, paths: [] }, NOW, on).entry,
    ).toEqual(first);
  });
  test('a ceiling can prevent every choice only in active mode', () => {
    const providers = {
      [first.provider]: { ceilingPct: 0 },
      [other.provider]: { ceilingPct: 0 },
    };
    expect(
      outcomeRoute(route, history, '410', kind, NOW, { providers }).entry,
    ).toEqual(first);
    expect(
      outcomeRoute(route, history, '410', kind, NOW, { ...on, providers })
        .entry,
    ).toBeNull();
  });

  test('a positive ceiling admits whole starts, including the default entry', () => {
    const fallback = { ...route, candidates: [] };
    const providers = {
      [first.provider]: { ceilingPct: 70 },
      [other.provider]: { ceilingPct: 70 },
    };
    expect(outcomeRoute(fallback, [], '410', kind, NOW, on).entry).toEqual(
      first,
    );
    expect(outcomeRoute(fallback, [], '410', kind, NOW).reason).toContain(
      'paths',
    );
    expect(
      outcomeRoute(route, [], '410', kind, NOW, { ...on, providers }).entry,
    ).toEqual(first);
    expect(
      outcomeRoute(route, [task(first, 1)], '410', kind, NOW, {
        ...on,
        providers,
      }).entry,
    ).toEqual(other);
    expect(
      outcomeRoute(fallback, [], '410', kind, NOW, {
        ...on,
        providers: { [first.provider]: { ceilingPct: 0 } },
      }).entry,
    ).toBeNull();
  });

  test('the only provider within its ceiling can project over target', () => {
    const projected = {
      ...route,
      candidates: route.candidates.map((c) => ({
        ...c,
        over: c.entry.provider === other.provider,
      })),
    };
    const held = {
      account: route.account,
      since: new Date(NOW.getTime() - 10000).toISOString(),
    };
    const result = outcomeRoute(
      projected,
      history,
      '410',
      kind,
      NOW,
      { ...on, providers: { [first.provider]: { ceilingPct: 0 } } },
      held,
    );
    expect(result).toMatchObject({
      entry: other,
      switchedFrom: route.account,
      since: NOW.toISOString(),
    });
    expect(
      outcomeRoute(route, history, '410', kind, NOW, on, {
        ...held,
        account: other.provider,
      }),
    ).toMatchObject({ entry: other, switchedFrom: null, since: held.since });
  });

  test('a limited route is reported in dry mode and deferred when active', () => {
    const limited = { ...route, room: false };
    expect(outcomeRoute(limited, history, '410', kind, NOW).entry).toEqual(
      first,
    );
    expect(
      outcomeRoute(limited, history, '410', kind, NOW, on).entry,
    ).toBeNull();
  });
  test('a live start fills the floor without supplying a model sample', () => {
    const policy = { ...on, providers: { [first.provider]: { floorPct: 60 } } };
    const result = outcomeRoute(
      route,
      history,
      '410',
      kind,
      NOW,
      policy,
      null,
      [first.provider],
    );
    // Three of five meets the floor, so the better measured rate wins.
    expect(result.entry).toEqual(other);
    expect(result.reason).toContain('0.250 landed/$ from 1');
  });

  test('floor and ceiling precede both scoring and exploration', () => {
    for (const explorationPct of [1, 100]) {
      for (const providers of [
        { [first.provider]: { floorPct: 60 } },
        { [other.provider]: { ceilingPct: 40 } },
      ]) {
        expect(
          outcomeRoute(route, history, '410', kind, NOW, {
            ...on,
            explorationPct,
            providers,
          }).entry,
        ).toEqual(first);
      }
    }
  });
  test('exploration samples the less tried model while respecting exclusions', () => {
    const tasks = [task(first, 1), task(first, 1), task(other, 9)];
    expect(outcomeRoute(route, tasks, '410', kind, NOW, on).entry).toEqual(
      first,
    );
    expect(
      outcomeRoute(route, tasks, '410', kind, NOW, {
        ...on,
        explorationPct: 100,
      }).entry,
    ).toEqual(other);
    for (const exclusion of [
      { hard: 'limit' },
      { lastResort: true },
      { over: true },
    ]) {
      const limited = {
        ...route,
        candidates: route.candidates.map((c) =>
          c.entry === other ? { ...c, ...exclusion } : c,
        ),
      };
      expect(
        outcomeRoute(limited, history, '410', kind, NOW, on).entry,
      ).toEqual(first);
    }
  });
});
