import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { Accounts, Routes } from '../capacity.ts';
import { capacityLines, Router } from '../router.ts';
import type { Runner } from '../runner.ts';
import { USAGE_POLICY } from '../project.ts';
import { ROUTES } from '../recycle.ts';

import {
  collectUsage,
  parseUsageReports,
  readUsage,
  usageLimit,
  type UsageReadings,
} from '../usage.ts';

// These tests check the thresholds as rules, so they pin the policy they test
// instead of reading the product's live setting, which the owner may change
// (for example weekly pacing off while an expiring subscription lasts).
vi.mock('../project.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../project.ts')>();
  return {
    ...actual,
    USAGE_POLICY: {
      ...actual.USAGE_POLICY,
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

/** Where a new session of the role starts, with no history and no choice held. */
const routeOf = (
  role: string,
  routes: Routes,
  accounts: Accounts,
  now: Date,
  usage: UsageReadings = [],
  inactiveRoles?: ReadonlySet<string>,
) =>
  new Router({
    routes,
    accounts,
    usage,
    history: [],
    now,
    inactiveRoles,
  }).route(role);
/** Where a stuck session of the role is replaced. */
const replacementOf = (
  role: string,
  routes: Routes,
  accounts: Accounts,
  reset: Date,
  now: Date,
  account?: string,
  usage: UsageReadings = [],
) =>
  new Router({ routes, accounts, usage, history: [], now }).replacement(
    role,
    reset,
    account,
  );

const NOW = '2026-12-10T23:49:12.000Z';
const GEMINI_RESET = '2026-12-16T18:05:16.000Z';
const CLAUDE_RESET = '2026-12-12T13:00:00.044Z';

function report(sourceId: string, windows: object[], successfulAt = NOW) {
  return {
    sourceId,
    successfulAt,
    account: { label: 'private label' },
    report: { status: 'available', windows },
  };
}

const quota = (
  id: string,
  usedPct: number | null,
  resetsAt: string | null,
  durationSeconds = 604800,
) => ({ id, usedPct, resetsAt, durationSeconds, label: 'private label' });

// Fields from the factory Mac's Paseo usage output. The route tests vary the percentages.
const recordedReports = [
  report('claude', [
    quota('weekly', 88, CLAUDE_RESET),
    quota('weekly_model_fable', 100, CLAUDE_RESET),
    quota('five_hour', 0, '2026-12-11T03:00:00Z', 18000),
  ]),
  report('codex', [quota('weekly', 11, '2026-12-17T09:10:23Z')]),
  report('antigravity', [
    quota('gemini-weekly', 40.984052419662476, GEMINI_RESET),
    quota('gemini-5h', 10.461533069610596, '2026-12-11T00:05:16Z', 18000),
    quota('3p-weekly', 100, '2026-12-16T16:12:54Z'),
    quota('3p-5h', null, null, 18000),
  ]),
];

const codex = {
  provider: 'codex',
  model: 'gpt-6.2-sol',
  thinking: 'high',
  mode: 'auto-review',
};
const claude = {
  provider: 'claude',
  model: 'claude-sonnet-5-5',
  thinking: 'high',
  mode: 'auto',
};
const routes: Routes = { 'backend-a': [codex, claude] };

test('a margin holds back work that can wait before the account reaches its limit (issue 4838)', () => {
  const now = new Date('2026-12-12T00:39:00.000Z');
  const resetsAt = '2026-12-12T04:00:00.000Z';
  const session = (usedPct: number) =>
    parseUsageReports([
      report(
        'codex',
        [quota('session', usedPct, resetsAt, 18000)],
        now.toISOString(),
      ),
    ]);
  expect(usageLimit(session(75), 'codex', now)).toBeNull();
  expect(usageLimit(session(75), 'codex', now, 10)).toBe(resetsAt);
  expect(usageLimit(session(74), 'codex', now, 10)).toBeNull();
});

test('an expiring subscription spends ahead of weekly pace while keeping both hard limits', () => {
  const at = '2026-12-12T00:39:00.000Z';
  const now = new Date(at);
  const endsAt = '2026-12-12T08:00:00.000Z';
  const weeklyReset = '2026-12-17T09:10:23.000Z';
  const sessionReset = '2026-12-12T04:00:00.000Z';
  const quotaAt = (weekly: number, session: number) =>
    parseUsageReports([
      report(
        'codex',
        [
          quota('weekly', weekly, weeklyReset),
          quota('session', session, sessionReset, 18000),
        ],
        at,
      ),
    ]);

  expect(usageLimit(quotaAt(39, 84), 'codex', now)).toBe(weeklyReset);
  vi.spyOn(USAGE_POLICY, 'accounts', 'get').mockReturnValue({
    codex: { endsAt },
  });
  expect(usageLimit(quotaAt(39, 84), 'codex', now)).toBeNull();
  expect(usageLimit(quotaAt(89, 85), 'codex', now)).toBe(sessionReset);
  expect(usageLimit(quotaAt(90, 84), 'codex', now)).toBe(weeklyReset);

  const usage = quotaAt(39, 84);
  const onlyCodex: Routes = { 'backend-a': [codex] };
  expect(
    routeOf('backend-a', onlyCodex, {}, new Date(Date.parse(endsAt) - 1), usage)
      ?.entry,
  ).toBe(codex);
  expect(
    routeOf('backend-a', onlyCodex, {}, new Date(endsAt), usage),
  ).toMatchObject({ entry: null });
  const after = new Date('2026-12-18T00:00:00Z');
  expect(routeOf('backend-a', onlyCodex, {}, after, [])?.entry).toBeNull();
  expect(
    replacementOf(
      'backend-a',
      routes,
      {},
      new Date('2026-12-19'),
      after,
      'claude',
    ),
  ).toHaveProperty('why');
  expect(capacityLines(onlyCodex, {}, after)).toContain(
    '  codex: subscription ended at ' + endsAt,
  );
});

test('a reserved reviewer account is skipped by builders and retained for both gates', () => {
  const now = new Date(NOW);
  vi.spyOn(USAGE_POLICY, 'reserved', 'get').mockReturnValue({
    'antigravity-gemini': ['reviewer', 'security'],
  });
  const limit = { until: CLAUDE_RESET, seen: NOW, session: 'deadbeef' };
  // Antigravity Claude is limited too, so the gates reach their Gemini entry;
  // no builder entry is on it.
  const accounts = {
    claude: limit,
    codex: limit,
    'antigravity-claude': limit,
  };
  const builder = 'backend-a';
  expect(
    routeOf(builder, ROUTES, { claude: limit }, now)?.entry?.provider,
  ).toBe('codex');
  expect(routeOf(builder, ROUTES, accounts, now)).toMatchObject({
    entry: null,
  });
  expect(
    replacementOf(
      builder,
      ROUTES,
      accounts,
      new Date(CLAUDE_RESET),
      now,
      'claude',
    ),
  ).toHaveProperty('why');
  for (const role of ['reviewer', 'security'])
    expect(routeOf(role, ROUTES, accounts, now)?.entry?.model).toBe(
      'gemini-4-neon',
    );
  expect(
    routeOf(builder, ROUTES, accounts, now, [], new Set(['reviewer']))?.entry,
  ).toBeNull();
  expect(
    routeOf(
      builder,
      ROUTES,
      accounts,
      now,
      [],
      new Set(['reviewer', 'security']),
    )?.entry?.model,
  ).toBe('gemini-4-neon');
  expect(capacityLines(ROUTES, accounts, now)).toContain(
    `  backend-a would wait: no account has room: claude has no weekly reading (limited until ${CLAUDE_RESET}), codex has no weekly reading (limited until ${CLAUDE_RESET}), antigravity-gemini has no weekly reading (reserved for reviewer, security), next reset ${CLAUDE_RESET}`,
  );
});

test('records the four accounts from the local Paseo report shape and prints each window', () => {
  const usage = parseUsageReports(recordedReports);
  expect(
    usage.map(({ account, window, usedPct }) => [account, window, usedPct]),
  ).toEqual([
    ['claude', 'weekly', 88],
    ['claude', '5-hour', 0],
    ['codex', 'weekly', 11],
    ['antigravity-gemini', 'weekly', 40.984052419662476],
    ['antigravity-gemini', '5-hour', 10.461533069610596],
    ['antigravity-claude', 'weekly', 100],
  ]);
  const lines = capacityLines(routes, {}, new Date(NOW), usage);
  expect(
    lines.find((line) => line.startsWith('  antigravity-gemini:')),
  ).toContain(
    `5-hour 10.46% used, resets 2026-12-11T00:05:16.000Z (read ${NOW}) | weekly 40.98% used, resets ${GEMINI_RESET}`,
  );
  expect(lines.find((line) => line.startsWith('  claude:'))).toContain(
    `weekly 88% used, resets ${CLAUDE_RESET}`,
  );
  expect(JSON.stringify(usage)).not.toContain('private label');
});

test('applies 100% exhaustion thresholds in the router, keeps usageLimit and real limit errors, and waits when every route is blocked', () => {
  const reset = '2026-12-11T00:05:16.000Z';
  const soft = parseUsageReports([
    report('codex', [quota('weekly', 90, CLAUDE_RESET)]),
    report('claude', [quota('five_hour', 85, reset, 18000)]),
    recordedReports[2],
  ]);
  const now = new Date(NOW);
  expect(usageLimit(soft, 'antigravity-gemini', now)).toBe(GEMINI_RESET);
  expect(usageLimit(soft, 'antigravity-claude', now)).toBe(
    '2026-12-16T16:12:54.000Z',
  );
  // Below 100% current usage, the router still starts rather than waiting.
  expect(routeOf('backend-a', routes, {}, now, soft)?.entry).toBe(claude);

  const usage = parseUsageReports([
    report('codex', [quota('weekly', 100, CLAUDE_RESET)]),
    report('claude', [quota('five_hour', 100, reset, 18000)]),
    recordedReports[2],
  ]);
  expect(routeOf('backend-a', routes, {}, now, usage)).toMatchObject({
    entry: null,
    reason:
      'no account has room: codex projects 128% at reset (limited until 2026-12-12T13:00:00.044Z, over target), claude has no weekly reading (limited until 2026-12-11T00:05:16.000Z)',
  });
  expect(routeOf('backend-a', routes, {}, new Date(reset), usage)?.entry).toBe(
    claude,
  );
  expect(
    routeOf('backend-a', routes, {}, new Date(CLAUDE_RESET), usage)?.entry,
  ).toBe(codex);
  const realLimit = {
    until: '2026-12-13T13:00:00.000Z',
    seen: NOW,
    session: 'deadbeef',
  };
  expect(
    routeOf(
      'backend-a',
      routes,
      { codex: realLimit },
      new Date(CLAUDE_RESET),
      usage,
    )?.entry,
  ).toBe(claude);
  expect(
    replacementOf(
      'backend-a',
      routes,
      {},
      new Date(CLAUDE_RESET),
      now,
      'claude',
      usage,
    ),
  ).toHaveProperty('why', expect.stringContaining('no other entry'));
});

test('paces reads, deduplicates notices on disk, keeps good readings on failure, and drops them at reset', () => {
  const root = testTempDir('shop-usage-');
  const path = join(root, 'subscription-usage.json');
  let at = new Date(NOW);
  let stdout = JSON.stringify(recordedReports);
  let code = 0;
  const run: Runner = vi.fn(() => ({
    code,
    stdout,
    stderr: 'private diagnostics',
  }));
  const tellDesk = vi.fn<(line: string) => boolean>(() => true);
  const out = vi.fn();
  const tick = () => collectUsage(root, run, () => at, tellDesk, out);

  tick();
  expect(run).toHaveBeenCalledWith(
    'paseo',
    ['usage', 'ls', '--refresh', '--json'],
    { timeoutMs: 15000 },
  );
  expect(tellDesk).toHaveBeenCalledExactlyOnceWith(
    'USAGE: antigravity-claude weekly window is 100% used and resets at 2026-12-16T16:12:54.000Z.',
  );
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(path, 'utf8')).not.toContain('private');
  at = new Date('2026-12-10T23:51:00Z');
  tick();
  expect(run).toHaveBeenCalledTimes(1);

  at = new Date('2026-12-10T23:55:00Z');
  code = 1;
  stdout = 'private output';
  tick();
  expect(run).toHaveBeenCalledTimes(2);
  expect(tellDesk).toHaveBeenCalledTimes(1);
  expect(readUsage(root, at)).toEqual(parseUsageReports(recordedReports));
  expect(out).toHaveBeenCalledExactlyOnceWith(
    'subscription usage: keeping readings until their resets because Paseo reports are unavailable',
  );

  at = new Date('2026-12-17T10:00:00Z');
  expect(readUsage(root, at)).toEqual([]);
  code = 0;
  stdout = JSON.stringify([
    report(
      'claude',
      [quota('weekly', 90, '2026-12-18T00:00:00Z')],
      at.toISOString(),
    ),
  ]);
  tick();
  expect(tellDesk).toHaveBeenCalledTimes(5);
  const messages = tellDesk.mock.calls.map((call) => String(call[0]));
  expect(messages.filter((line) => line.startsWith('USAGE:'))).toHaveLength(2);
  expect(
    messages
      .filter((line) => line.startsWith('INCIDENT:'))
      .map((line) => line.split(' ')[1])
      .sort(),
  ).toEqual(['antigravity-claude', 'antigravity-gemini', 'codex']);
  expect(tellDesk).toHaveBeenLastCalledWith(
    'USAGE: claude weekly window is 90% used and resets at 2026-12-18T00:00:00.000Z.',
  );
});

test('ignores malformed fields, old reports, and lookalike windows', () => {
  expect(
    parseUsageReports([
      report('claude', [quota('five_hour', 90, '2026-12-11T00:05:16Z')]),
      report('codex', [
        quota('weekly', 100.5, CLAUDE_RESET),
        quota('constructor', 100, CLAUDE_RESET),
      ]),
      report('claude', [quota('weekly', 92, '2027-01-01T13:00:00Z')]),
      report('claude', [quota('weekly', 90, 'arbitrary report text')]),
      report('claude', [quota('weekly', 90, '2026-12-10T23:30:00Z')]),
      report('claude\nother message', [quota('weekly', 100, CLAUDE_RESET)]),
      {
        sourceId: 'claude',
        successfulAt: NOW,
        report: {
          status: 'unavailable',
          windows: [quota('weekly', 100, CLAUDE_RESET)],
        },
      },
    ]),
  ).toEqual([]);
});

test('sends one line per account in a batch and retries when the desk cannot receive it', () => {
  const root = testTempDir('shop-usage-');
  let at = new Date(NOW);
  const reports = [
    report('claude', [quota('weekly', 90, CLAUDE_RESET)]),
    recordedReports[2],
  ];
  const run: Runner = () => ({
    code: 0,
    stdout: JSON.stringify(reports),
    stderr: '',
  });
  const tellDesk = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const tick = () => collectUsage(root, run, () => at, tellDesk, vi.fn());

  tick();
  const message = [
    `USAGE: claude weekly window is 90% used and resets at ${CLAUDE_RESET}.`,
    'USAGE: antigravity-claude weekly window is 100% used and resets at 2026-12-16T16:12:54.000Z.',
  ].join('\n');
  expect(tellDesk).toHaveBeenCalledExactlyOnceWith(message);
  at = new Date('2026-12-11T00:00:00Z');
  tick();
  expect(tellDesk).toHaveBeenLastCalledWith(message);
  at = new Date('2026-12-11T00:10:00Z');
  tick();
  expect(tellDesk).toHaveBeenCalledTimes(2);
});

const lastSuccessful = {
  fetchedAt: NOW,
  report: report('codex', [quota('weekly', 20, '2026-12-15T00:00:00Z')]).report,
};

const failedFetch = {
  sourceId: 'codex',
  report: { status: 'error' },
  lastSuccessful,
};

test('a failed refresh keeps the original observation until it goes stale', () => {
  const root = testTempDir('usage-refresh-');
  const desk = vi.fn(() => true);
  const tick = (seconds: number, row: object) =>
    collectUsage(
      root,
      () => ({ code: 0, stdout: JSON.stringify([row]), stderr: '' }),
      () => new Date(Date.parse(NOW) + seconds * 1000),
      desk,
      vi.fn(),
    );
  // Seed the stale alarm with an older poll, as on an existing installation.
  tick(
    -31 * 60,
    report(
      'codex',
      [quota('weekly', 10, CLAUDE_RESET)],
      '2026-12-10T23:18:12Z',
    ),
  );
  tick(70, failedFetch);
  expect(readUsage(root, new Date(Date.parse(NOW) + 70000))).toMatchObject([
    { account: 'codex', usedPct: 20, observedAt: NOW },
  ]);
  expect(desk).not.toHaveBeenCalled();
  tick(31 * 60, failedFetch);
  expect(desk).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('codex subscription reading is stale'),
  );
});

test('ignores missing or malformed saved reports alongside a current account', () => {
  const current = report('codex', [quota('weekly', 30, CLAUDE_RESET)]);
  const expired = { sourceId: 'codex', report: { status: 'error' } };
  expect(
    parseUsageReports([
      expired,
      { ...expired, lastSuccessful: { report: lastSuccessful.report } },
      {
        ...failedFetch,
        successfulAt: NOW,
        lastSuccessful: { ...lastSuccessful, fetchedAt: 'bad' },
      },
      {
        ...expired,
        lastSuccessful: { fetchedAt: NOW, report: expired.report },
      },
      { ...current, lastSuccessful },
    ]),
  ).toEqual(parseUsageReports([current]));
});

test('a stale subscription names the missing account once, then rearms after a fresh reading', () => {
  const root = testTempDir('usage-stale-');
  let at = new Date(NOW);
  let stdout = JSON.stringify([
    report('codex', [quota('weekly', 20, '2026-12-15T00:00:00Z')]),
  ]);
  const desk = vi.fn(() => true);
  const tick = () =>
    collectUsage(
      root,
      () => ({ code: 0, stdout, stderr: '' }),
      () => at,
      desk,
      vi.fn(),
    );
  tick();
  const advance = () => {
    at = new Date(at.getTime() + 31 * 60000);
    tick();
  };
  stdout = '[]';
  advance();
  advance();
  expect(desk).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('codex subscription reading is stale'),
  );
  at = new Date(at.getTime() + 600000);
  stdout = JSON.stringify([
    report(
      'codex',
      [quota('weekly', 20, '2026-12-15T00:00:00Z')],
      at.toISOString(),
    ),
  ]);
  tick();
  stdout = '[]';
  advance();
  expect(desk).toHaveBeenCalledTimes(2);
});
