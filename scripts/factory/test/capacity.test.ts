import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  capacityPath,
  clearAccount,
  clearedPath,
  entriesOf,
  mergeAccounts,
  readAccounts,
  readCleared,
  refreshAccounts,
  type Accounts,
  type Entry,
  type Routes,
} from '../capacity.ts';
import { capacityLines, Router } from '../router.ts';
import { SEATS } from '../builders.ts';
import { BUILDERS, ROUTES, STANDING } from '../recycle.ts';

vi.mock('../project.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../project.ts')>();
  return {
    ...actual,
    USAGE_POLICY: {
      ...actual.USAGE_POLICY,
      accounts: undefined,
      reserved: undefined,
    },
  };
});

const NOW = new Date('2026-12-10T00:00:00Z');
const CLAUDE: Entry = {
  provider: 'claude',
  model: 'claude-sonnet-5-6',
  thinking: 'high',
  mode: 'auto',
};
const OPUS: Entry = { ...CLAUDE, model: 'claude-opus-5-6' };
const CODEX: Entry = {
  provider: 'codex',
  model: 'gpt-6.2-sol',
  thinking: 'high',
  mode: 'auto-review',
};
const GEMINI: Entry = {
  provider: 'antigravity',
  model: 'gemini-4-neon',
  thinking: 'high',
  mode: 'full-access',
};
const limited = (until: string, session = '8fd15195') => ({
  until,
  seen: '2026-12-09T23:45:14.235Z',
  session,
});
/** Where a new session of the role starts, with no readings and no choice held. */
const routeOf = (role: string, routes: Routes, accounts: Accounts, now: Date) =>
  new Router({ routes, accounts, usage: [], history: [], now }).route(role);
/** Where a stuck session of the role is replaced. */
const replacementOf = (
  role: string,
  routes: Routes,
  accounts: Accounts,
  reset: Date,
  now: Date,
  account?: string,
) => {
  const move = new Router({
    routes,
    accounts,
    usage: [],
    history: [],
    now,
  }).replacement(role, reset, account);
  return 'why' in move ? move : { entry: move.entry };
};
const CODEX_OUT: Accounts = { codex: limited('2026-12-10T07:27:00.000Z') };
const CLAUDE_OUT: Accounts = { claude: limited('2026-12-10T05:00:00.000Z') };

describe('the entry a new session starts on', () => {
  const routes: Routes = { 'backend-a': [CODEX, CLAUDE, GEMINI] };

  test('the first entry whose account is free', () => {
    expect(routeOf('backend-a', routes, {}, NOW)).toMatchObject({
      entry: CODEX,
      room: true,
      switchedFrom: null,
      reason:
        "no account has a weekly reading (no reading: the role's own order)",
    });
  });

  test('a limited account is passed over, and said', () => {
    expect(routeOf('backend-a', routes, CODEX_OUT, NOW)).toMatchObject({
      entry: CLAUDE,
      room: true,
      reason:
        "claude has no weekly reading vs codex unknown (limited until 2026-12-10T07:27:00.000Z), antigravity-gemini unknown (no reading: the role's own order)",
    });
    expect(
      routeOf('backend-a', routes, { ...CODEX_OUT, ...CLAUDE_OUT }, NOW)?.entry,
    ).toEqual(GEMINI);
  });

  test('a limit whose reset has passed binds nothing', () => {
    expect(
      routeOf('backend-a', routes, CODEX_OUT, new Date('2026-12-10T07:27Z'))
        ?.entry,
    ).toEqual(CODEX);
  });

  test('when every account is limited, the first entry, as before the router', () => {
    const all: Accounts = {
      ...CODEX_OUT,
      ...CLAUDE_OUT,
      'antigravity-gemini': limited('2026-12-10T02:00:00.000Z'),
    };
    const picked = routeOf('backend-a', routes, all, NOW);
    expect(picked).toMatchObject({ entry: CODEX, room: false });
    // A one-entry list with its account limited: that entry, as before the router.
    expect(
      routeOf('backend-a', { 'backend-a': [CLAUDE] }, CLAUDE_OUT, NOW),
    ).toMatchObject({
      entry: CLAUDE,
      room: false,
      reason:
        'every entry is limited, so the first one: claude has no weekly reading (limited until 2026-12-10T05:00:00.000Z)',
    });
  });

  test('a Gemini cooldown still allows Claude on Antigravity, including replacement', () => {
    const thirdParty = { ...GEMINI, model: 'claude-opus-5-5' };
    const routes = { reviewer: [GEMINI, thirdParty] };
    const until = '2026-12-10T02:00:00.000Z';
    const accounts = mergeAccounts({ antigravity: limited(until) }, [], NOW);
    expect(accounts).toEqual({ 'antigravity-gemini': limited(until) });
    expect(routeOf('reviewer', routes, accounts, NOW)).toMatchObject({
      entry: thirdParty,
      room: true,
      reason: expect.stringContaining(
        `antigravity-gemini unknown (limited until ${until})`,
      ),
    });
    expect(
      replacementOf(
        'reviewer',
        routes,
        accounts,
        new Date(until),
        NOW,
        'antigravity-gemini',
      ),
    ).toEqual({ entry: thirdParty });
  });

  test('a role with no entry has none', () => {
    expect(routeOf('auditor', routes, {}, NOW)).toBeNull();
    // Own keys only: a label is Paseo data.
    expect(routeOf('constructor', routes, {}, NOW)).toBeNull();
  });
});

describe('G6 never runs on Codex', () => {
  test('the real table gives security no Codex entry, so the guard drops nothing of it', () => {
    expect(ROUTES.security!.map((entry) => entry.provider)).not.toContain(
      'codex',
    );
    expect(entriesOf('security', ROUTES)).toEqual(ROUTES.security);
  });

  test('a Codex entry in the security list is dropped, wherever it stands', () => {
    const routes: Routes = { security: [CODEX, OPUS, GEMINI, CODEX] };
    expect(entriesOf('security', routes)).toEqual([OPUS, GEMINI]);
    expect(routeOf('security', routes, {}, NOW)?.entry).toEqual(OPUS);
    expect(routeOf('security', routes, CLAUDE_OUT, NOW)?.entry).toEqual(GEMINI);
    // Every other account limited: the first allowed entry, never Codex.
    expect(
      routeOf(
        'security',
        routes,
        {
          ...CLAUDE_OUT,
          'antigravity-gemini': limited('2026-12-10T02:00:00.000Z'),
        },
        NOW,
      )?.entry,
    ).toEqual(OPUS);
    expect(
      replacementOf(
        'security',
        routes,
        {
          ...CLAUDE_OUT,
          'antigravity-gemini': limited('2026-12-10T02:00:00.000Z'),
        },
        new Date('2026-12-10T05:00:00Z'),
        NOW,
        'claude',
      ),
    ).toEqual({
      why: 'its usage limit resets at 2026-12-10T05:00:00.000Z, and no other entry of its role has room: the watch job resumes it',
    });
    // A list of Codex alone leaves security nothing.
    expect(routeOf('security', { security: [CODEX] }, {}, NOW)).toBeNull();
  });

  test('another role may run on Codex', () => {
    expect(entriesOf('reviewer', { reviewer: [CODEX, OPUS] })).toEqual([
      CODEX,
      OPUS,
    ]);
  });
});

describe('a session stuck at its usage limit', () => {
  const routes: Routes = { 'backend-a': [CLAUDE, CODEX] };
  const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

  test('is replaced on the next entry with room only past the one-hour gap', () => {
    expect(
      replacementOf('backend-a', routes, CLAUDE_OUT, at(61), NOW, 'claude'),
    ).toEqual({ entry: CODEX });
    expect(
      replacementOf('backend-a', routes, CLAUDE_OUT, at(60), NOW, 'claude'),
    ).toEqual({
      why: 'its usage limit resets in 60 minutes (at 2026-12-10T01:00:00.000Z): the watch job resumes it',
    });
    expect(
      replacementOf('backend-a', routes, CLAUDE_OUT, at(-5), NOW, 'claude'),
    ).toEqual({
      why: 'its usage limit resets in 0 minutes (at 2026-12-09T23:55:00.000Z): the watch job resumes it',
    });
  });

  test("never onto its own account, even before that account's limit is kept", () => {
    expect(
      replacementOf('backend-a', routes, {}, at(120), NOW, 'claude'),
    ).toEqual({ entry: CODEX });
    expect(
      replacementOf(
        'backend-a',
        routes,
        { ...CLAUDE_OUT, ...CODEX_OUT },
        at(120),
        NOW,
        'claude',
      ),
    ).toEqual({
      why: 'its usage limit resets at 2026-12-10T02:00:00.000Z, and no other entry of its role has room: the watch job resumes it',
    });
  });

  test('a role with one entry has nowhere to go', () => {
    expect(
      replacementOf(
        'backend-a',
        { 'backend-a': [CLAUDE] },
        CLAUDE_OUT,
        at(300),
        NOW,
        'codex',
      ),
    ).toEqual({
      why: 'its usage limit resets at 2026-12-10T05:00:00.000Z, and its role has no other entry to move to: the watch job resumes it',
    });
  });
});

describe('the kept account limits', () => {
  const seen = (account: string, until: string, session: string) => ({
    account,
    until: new Date(until),
    seen: new Date('2026-12-09T23:45:14.235Z'),
    session,
  });

  test('the latest reset of each account, and none that has passed', () => {
    expect(
      mergeAccounts(
        { claude: limited('2026-12-09T23:00:00.000Z', '11111111') },
        [
          seen(
            'codex',
            '2026-12-10T07:27:00Z',
            '8fd15195-9488-4d94-b796-e0ab1df207bb',
          ),
          seen(
            'codex',
            '2026-12-10T03:00:00Z',
            '22222222-2222-4222-8222-222222222222',
          ),
        ],
        NOW,
      ),
    ).toEqual(CODEX_OUT);
  });

  test('are written to capacity.json, private, and read back; a limit outlives its session', () => {
    const root = testTempDir('shop-capacity-');
    const sessionId = '8fd15195-9488-4d94-b796-e0ab1df207bb';
    expect(
      refreshAccounts(
        root,
        [seen('codex', '2026-12-10T07:27:00Z', sessionId)],
        NOW,
      ),
    ).toEqual(CODEX_OUT);
    expect(statSync(capacityPath(root)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(capacityPath(root), 'utf8'))).toEqual(
      CODEX_OUT,
    );
    // The session was woken: its record no longer names the limit.
    expect(refreshAccounts(root, [], NOW)).toEqual(CODEX_OUT);
    // After the reset the account is free again.
    expect(refreshAccounts(root, [], new Date('2026-12-10T08:00Z'))).toEqual(
      {},
    );
    expect(readAccounts(root)).toEqual({});
  });

  test('a clear ignores limits seen before it, kept or newly read, but not one seen after (an account switch)', () => {
    const root = testTempDir('shop-capacity-');
    const sessionId = '8fd15195-9488-4d94-b796-e0ab1df207bb';
    // The old account's weekly limit, seen at 23:45Z and kept.
    expect(
      refreshAccounts(
        root,
        [seen('codex', '2026-12-10T07:27:00Z', sessionId)],
        NOW,
      ),
    ).toEqual(CODEX_OUT);
    const at = clearAccount(root, 'codex', new Date('2026-12-09T23:50:00Z'));
    expect(at).toBe('2026-12-09T23:50:00.000Z');
    expect(statSync(clearedPath(root)).mode & 0o777).toBe(0o600);
    expect(readCleared(root)).toEqual({ codex: at });
    expect(readAccounts(root)).toEqual({});
    // Paseo still records the old session's limit error: it no longer counts.
    expect(
      refreshAccounts(
        root,
        [seen('codex', '2026-12-10T07:27:00Z', sessionId)],
        NOW,
      ),
    ).toEqual({});
    // A limit the new account reports after the clear counts again.
    const later = {
      ...seen(
        'codex',
        '2026-12-10T07:27:00Z',
        '22222222-2222-4222-8222-222222222222',
      ),
      seen: new Date('2026-12-09T23:55:00Z'),
    };
    expect(refreshAccounts(root, [later], NOW)).toEqual({
      codex: {
        until: '2026-12-10T07:27:00.000Z',
        seen: '2026-12-09T23:55:00.000Z',
        session: '22222222',
      },
    });
    expect(() => clearAccount(root, '../x', NOW)).toThrow('not an account');
  });

  test('anything in capacity-cleared.json that is not a clear time is left out', () => {
    const root = testTempDir('shop-capacity-');
    writeFileSync(
      clearedPath(root),
      JSON.stringify({
        claude: '2026-12-09T23:50:00.000Z',
        'Bad Name': '2026-12-09T23:50:00.000Z',
        codex: 'soon',
        devin: 7,
      }),
    );
    expect(readCleared(root)).toEqual({ claude: '2026-12-09T23:50:00.000Z' });
    writeFileSync(clearedPath(root), '[1]');
    expect(readCleared(root)).toEqual({});
    writeFileSync(clearedPath(root), '{not json');
    expect(readCleared(root)).toEqual({});
  });

  test('a clear refuses the real factory home', () => {
    const real = join(userInfo().homedir, '.local', 'share', 'crewmill-demo');
    expect(() => clearAccount(real, 'claude', NOW)).toThrow(
      /real factory home/,
    );
  });

  test('anything in the file that is not a limit is left out', () => {
    const root = testTempDir('shop-capacity-');
    writeFileSync(
      capacityPath(root),
      JSON.stringify({
        codex: limited('2026-12-10T07:27:00.000Z'),
        'Bad Name': limited('2026-12-10T07:27:00.000Z'),
        claude: { until: 'soon', seen: 'x', session: '8fd15195' },
        devin: { ...limited('2026-12-10T07:27:00.000Z'), session: '../..' },
      }),
    );
    expect(readAccounts(root)).toEqual(CODEX_OUT);
    writeFileSync(capacityPath(root), '[1]');
    expect(readAccounts(root)).toEqual({});
  });
});

/** An account without a weekly reading: its projection is unknown, never zero (item B1). */
const NO_READING =
  '    weekly unknown (no weekly reading) | open working sessions unknown | cost per session-hour unknown';

describe('crewmill capacity', () => {
  test('each account, limited until when or free, and where each role would start now and why', () => {
    const routes: Routes = {
      security: [OPUS, GEMINI],
      'backend-a': [CODEX, CLAUDE],
      design: [CLAUDE],
    };
    expect(capacityLines(routes, { ...CODEX_OUT, ...CLAUDE_OUT }, NOW)).toEqual(
      [
        'accounts:',
        '  claude: limited until 2026-12-10T05:00:00.000Z (seen 2026-12-09T23:45:14.235Z, session 8fd15195)',
        NO_READING,
        '  codex: limited until 2026-12-10T07:27:00.000Z (seen 2026-12-09T23:45:14.235Z, session 8fd15195)',
        NO_READING,
        '  antigravity-claude: free',
        NO_READING,
        '  antigravity-gemini: free',
        NO_READING,
        '  gemini: free',
        NO_READING,
        '  devin: free',
        NO_READING,
        'roles:',
        "  security would start on antigravity/gemini-4-neon: antigravity-gemini has no weekly reading vs claude unknown (limited until 2026-12-10T05:00:00.000Z) (no reading: the role's own order)",
        '  backend-a would wait: no account has room: codex has no weekly reading (limited until 2026-12-10T07:27:00.000Z), claude has no weekly reading (limited until 2026-12-10T05:00:00.000Z), next reset 2026-12-10T05:00:00.000Z',
        '  design would wait: no account has room: claude has no weekly reading (limited until 2026-12-10T05:00:00.000Z), next reset 2026-12-10T05:00:00.000Z',
      ],
    );
  });

  test('with the real table: Claude Opus for builders and the gates, and the next account when one is limited', () => {
    const unread =
      "no account has a weekly reading (no reading: the role's own order)";
    expect(capacityLines(ROUTES, {}, NOW)).toEqual([
      'accounts:',
      '  claude: free',
      NO_READING,
      '  codex: free',
      NO_READING,
      '  antigravity-claude: free',
      NO_READING,
      '  antigravity-gemini: free',
      NO_READING,
      '  gemini: free',
      NO_READING,
      '  devin: free',
      NO_READING,
      'roles:',
      `  lead would start on antigravity/claude-opus-5-5: ${unread}`,
      `  reviewer would start on claude/claude-opus-5-6: ${unread}`,
      `  security would start on claude/claude-opus-5-6: ${unread}`,
      // Second sessions have no line of their own: they use their seat's.
      ...SEATS.map(({ role }) => role).map(
        (role) => `  ${role} would start on claude/claude-opus-5-6: ${unread}`,
      ),
    ]);
    const out: Accounts = {
      ...CLAUDE_OUT,
      'antigravity-claude': limited('2026-12-10T02:00:00.000Z'),
    };
    const lines = capacityLines(ROUTES, out, NOW);
    const claude = 'claude unknown (limited until 2026-12-10T05:00:00.000Z)';
    const antigravityClaude =
      'antigravity-claude unknown (limited until 2026-12-10T02:00:00.000Z)';
    const why = "(no reading: the role's own order)";
    expect(lines).toContain(
      `  reviewer would start on antigravity/gemini-4-neon: antigravity-gemini has no weekly reading vs ${claude}, ${antigravityClaude}, codex unknown ${why}`,
    );
    expect(lines).toContain(
      `  security would start on antigravity/gemini-4-neon: antigravity-gemini has no weekly reading vs ${claude}, ${antigravityClaude} ${why}`,
    );
    // Opus and Sonnet share the Claude account, so a builder passes both.
    expect(lines).toContain(
      `  backend-a would start on codex/gpt-6.2-sol: codex has no weekly reading vs ${claude}, antigravity-gemini unknown ${why}`,
    );
  });
});

// A builder or standing role missing from the table would silently start on the
// fallback entry, so a new role must get its own row (G5 on #56).
test('the desk, reviewers and builders each have a route', () => {
  for (const role of ['lead', ...Object.keys(STANDING), ...BUILDERS])
    expect(entriesOf(role, ROUTES).length, role).toBeGreaterThan(0);
});
