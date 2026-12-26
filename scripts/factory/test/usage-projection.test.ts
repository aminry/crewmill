import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factorySessions, type Routes } from '../capacity.ts';
import { capacityLines } from '../router.ts';
import type { Runner } from '../runner.ts';
import {
  HISTORY_KEEP_MS,
  collectUsage,
  readUsage,
  readUsageHistory,
  type FactorySessions,
  type HistoryEntry,
  type Reading,
} from '../usage.ts';
import {
  projectUsage,
  projectionLines,
  resetErrors,
} from '../usage-projection.ts';
import { PROJECT, REPORT_ONLY_ROLES, REVIEW_ROLES } from '../project.ts';

// The projection is checked against the policy it was written for, not the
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

type Row = [account: string, window: string, usedPct: number, resetsAt: string];

const WINDOW_IDS: Record<string, [source: string, id: string]> = {
  'claude/weekly': ['claude', 'weekly'],
  'claude/5-hour': ['claude', 'five_hour'],
  'codex/weekly': ['codex', 'weekly'],
  'antigravity-gemini/weekly': ['antigravity', 'gemini-weekly'],
  'antigravity-gemini/5-hour': ['antigravity', 'gemini-5h'],
  'antigravity-claude/weekly': ['antigravity', '3p-weekly'],
};

/** `paseo usage ls --json` as the factory Mac prints it, for readings taken at `at`. */
function paseoReports(at: string, rows: readonly Row[]): string {
  const sources = new Map<string, object[]>();
  for (const [account, window, usedPct, resetsAt] of rows) {
    const [source, id] = WINDOW_IDS[`${account}/${window}`]!;
    sources.set(source, [
      ...(sources.get(source) ?? []),
      {
        id,
        usedPct,
        resetsAt,
        durationSeconds: window === 'weekly' ? 604800 : 18000,
        label: 'private label',
      },
    ]);
  }
  return JSON.stringify(
    [...sources].map(([sourceId, windows]) => ({
      sourceId,
      successfulAt: at,
      account: { label: 'private label' },
      report: { status: 'available', windows },
    })),
  );
}

const CODEX_RESET = '2026-12-21T23:19:50.000Z';
const GEMINI_RESET = '2026-12-23T18:05:16.000Z';

// The readings the factory Mac's `crewmill capacity` printed from 2026-12-14 to
// 12-16 (recovered from the lead's and builders' session transcripts), then
// the lead's readings at 23:09Z recorded on product issue 4863. Claude's week
// was reset early on 12-15, so its 34% belongs to the window before.
const REPLAY: [at: string, rows: Row[]][] = [
  [
    '2026-12-15T05:07:14Z',
    [
      ['codex', 'weekly', 5, CODEX_RESET],
      ['claude', 'weekly', 34, '2026-12-19T12:59:59.763Z'],
      ['antigravity-claude', 'weekly', 100, '2026-12-16T16:12:54.000Z'],
      ['antigravity-gemini', '5-hour', 2.44, '2026-12-15T09:05:16.000Z'],
      ['antigravity-gemini', 'weekly', 83.2, '2026-12-16T18:05:16.000Z'],
    ],
  ],
  [
    '2026-12-16T19:20:58Z',
    [
      ['claude', '5-hour', 0, '2026-12-17T00:09:59.835Z'],
      ['claude', 'weekly', 3, '2026-12-22T06:59:59.835Z'],
      ['codex', 'weekly', 43, CODEX_RESET],
      ['antigravity-gemini', '5-hour', 3.73, '2026-12-16T23:27:46.000Z'],
      ['antigravity-gemini', 'weekly', 0.93, GEMINI_RESET],
    ],
  ],
  [
    '2026-12-16T19:31:56Z',
    [
      ['claude', '5-hour', 2, '2026-12-17T00:10:00.059Z'],
      ['claude', 'weekly', 3, '2026-12-22T07:00:00.059Z'],
      ['codex', 'weekly', 43, CODEX_RESET],
      ['antigravity-gemini', '5-hour', 3.89, '2026-12-16T23:27:46.000Z'],
      ['antigravity-gemini', 'weekly', 1.15, GEMINI_RESET],
    ],
  ],
  [
    '2026-12-16T22:31:50Z',
    [
      ['claude', '5-hour', 33, '2026-12-17T00:09:59.670Z'],
      ['claude', 'weekly', 8, '2026-12-22T06:59:59.670Z'],
    ],
  ],
  [
    '2026-12-16T23:01:38Z',
    [
      ['codex', 'weekly', 47, CODEX_RESET],
      ['antigravity-gemini', '5-hour', 9.76, '2026-12-16T23:27:46.000Z'],
      ['antigravity-gemini', 'weekly', 2.44, GEMINI_RESET],
    ],
  ],
  [
    '2026-12-16T23:09:00Z',
    [
      ['codex', 'weekly', 47, CODEX_RESET],
      ['claude', 'weekly', 10, '2026-12-22T07:00:00.000Z'],
      ['claude', '5-hour', 44, '2026-12-17T00:10:00.000Z'],
      ['antigravity-gemini', 'weekly', 2.4, GEMINI_RESET],
    ],
  ],
];

// The next morning's reading on the factory Mac, after routing moved the
// builders to Claude at about 00:50Z.
const NEXT_MORNING: [string, Row[]] = [
  '2026-12-17T10:27:44Z',
  [
    ['codex', 'weekly', 49, CODEX_RESET],
    ['claude', 'weekly', 37, '2026-12-22T07:00:00.000Z'],
    ['claude', '5-hour', 1, '2026-12-17T15:10:00.000Z'],
    ['antigravity-gemini', 'weekly', 3.48, GEMINI_RESET],
    ['antigravity-gemini', '5-hour', 0, '2026-12-17T15:27:44.000Z'],
    ['antigravity-claude', 'weekly', 11.04, '2026-12-24T04:25:33.000Z'],
  ],
];

const ACCOUNTS = [
  'claude',
  'codex',
  'antigravity-claude',
  'antigravity-gemini',
];
const asked = (roles: Record<string, string[]> = {}) =>
  ACCOUNTS.map((account) => ({
    account,
    roles: roles[account] ?? [],
    paced: true,
  }));

/** Run the collect tick's poll once per recorded reading, as the factory Mac would have. */
function replay(
  root: string,
  polls: readonly [string, Row[]][],
  sessions: () => FactorySessions | null = () => null,
) {
  for (const [at, rows] of polls) {
    const run: Runner = vi.fn(() => ({
      code: 0,
      stdout: paseoReports(at, rows),
      stderr: '',
    }));
    collectUsage(
      root,
      run,
      () => new Date(at),
      () => true,
      vi.fn(),
      sessions,
    );
    expect(run).toHaveBeenCalledOnce();
  }
}

const byAccount = (projections: ReturnType<typeof projectUsage>) =>
  Object.fromEntries(projections.map((one) => [one.account, one]));

describe('usage history and projection (product issue 4864)', () => {
  test('replaying the 2026-12-14..12-16 readings projects Codex over 90% at its reset and leaves Claude room', () => {
    const root = testTempDir('shop-usage-history-');
    replay(root, REPLAY);
    const now = new Date('2026-12-16T23:10:00Z');
    const history = readUsageHistory(root, now);
    expect(history).toHaveLength(REPLAY.length);
    const { codex, claude, ...others } = byAccount(
      projectUsage(history, readUsage(root, now), now, asked()),
    );

    // Codex: 47% two days into its week, at that pace 165% by 12-21 23:19Z.
    expect(codex).toMatchObject({
      weekly: { usedPct: 47, resetsAt: CODEX_RESET },
      unknown: null,
      // The transcripts hold no reading between 12-15 05:07Z and 12-16
      // 19:20Z, so neither burn has readings around its start: unknown.
      burn6h: null,
      burn24h: null,
    });
    expect(codex!.projectedPct).toBeGreaterThan(90);
    expect(codex!.projectedPct).toBeCloseTo(165.1, 1);
    expect(codex!.paceLinePct).toBeCloseTo(43.5, 1);
    // Claude: 10% of a week that began 12-15 07:00Z; the 34% of the window
    // before its early reset does not count.
    expect(claude).toMatchObject({ weekly: { usedPct: 10 }, unknown: null });
    expect(claude!.projectedPct).toBeLessThan(90);
    expect(claude!.projectedPct).toBeCloseTo(41.8, 1);
    // Antigravity Claude's last week ended 12-16 16:12Z: unknown, not 0%.
    expect(others['antigravity-claude']).toMatchObject({
      unknown: 'no weekly reading',
      projectedPct: null,
    });
    // Without session listings the per-session cost stays unknown.
    expect(codex!.perSessionHourPct).toBeNull();
    expect(codex!.sessions).toBeNull();

    // By the next morning Claude carried the builders: it projects over too.
    replay(root, [NEXT_MORNING]);
    const later = new Date('2026-12-17T10:30:00Z');
    const next = byAccount(
      projectUsage(
        readUsageHistory(root, later),
        readUsage(root, later),
        later,
        asked(),
      ),
    );
    expect(next.claude!.projectedPct).toBeGreaterThan(90);
    expect(next.codex!.projectedPct).toBeGreaterThan(90);
  });

  test('the history survives a restart: a fresh process reads every poll back from the factory home', async () => {
    const root = testTempDir('shop-usage-history-');
    replay(root, REPLAY.slice(0, 3));
    const path = join(root, 'usage-history.jsonl');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).not.toContain('private');
    const now = new Date('2026-12-16T19:35:00Z');
    const before = readUsageHistory(root, now);

    vi.resetModules();
    const fresh = await import('../usage.ts');
    expect(fresh.readUsageHistory(root, now)).toEqual(before);
    // A torn last line (the Mac stopped mid-write) costs that line only.
    appendFileSync(path, '{"at":"2026-12-16T19:3');
    expect(fresh.readUsageHistory(root, now)).toEqual(before);
    replay(root, REPLAY.slice(3));
    expect(
      fresh.readUsageHistory(root, new Date('2026-12-16T23:10:00Z')),
    ).toHaveLength(REPLAY.length);
  });

  test('polls older than the kept window are dropped from the file an hour at a time', () => {
    const root = testTempDir('shop-usage-history-');
    replay(root, REPLAY.slice(0, 1));
    const path = join(root, 'usage-history.jsonl');
    const onDisk = () =>
      readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as HistoryEntry).at);
    expect(onDisk()).toEqual(['2026-12-15T05:07:14.000Z']);
    // A poll dated ahead of the clock (the clock later steps back) is kept
    // on disk through a trim, and left out only when read.
    appendFileSync(
      path,
      `${JSON.stringify({ at: '2026-12-24T00:00:00.000Z', readings: [], sessions: null })}\n`,
    );
    const poll = (at: string) =>
      replay(root, [[at, [['codex', 'weekly', 1, '2026-12-29T23:00:00Z']]]]);
    // Eight days on, the 12-15 poll is out of the kept window: no longer
    // read, but the file is only appended to until it is an hour past.
    poll('2026-12-23T06:00:00Z');
    expect(onDisk()).toEqual([
      '2026-12-15T05:07:14.000Z',
      '2026-12-24T00:00:00.000Z',
      '2026-12-23T06:00:00.000Z',
    ]);
    expect(
      readUsageHistory(root, new Date('2026-12-23T06:00:30Z')).map(
        (entry) => entry.at,
      ),
    ).toEqual(['2026-12-23T06:00:00.000Z']);
    poll('2026-12-23T06:10:00Z');
    expect(onDisk()).toEqual([
      '2026-12-24T00:00:00.000Z',
      '2026-12-23T06:00:00.000Z',
      '2026-12-23T06:10:00.000Z',
    ]);
  });

  test('missing and stale readings are unknown, never zero', () => {
    const root = testTempDir('shop-usage-history-');
    expect(
      projectUsage([], [], new Date('2026-12-16T23:10:00Z'), asked()),
    ).toEqual(
      ACCOUNTS.map((account) =>
        expect.objectContaining({
          account,
          unknown: 'no weekly reading',
          weekly: null,
          burn6h: null,
          burn24h: null,
          projectedPct: null,
          perSessionHourPct: null,
          sessions: null,
        }),
      ),
    );

    // Paseo then fails for an hour: the last readings are still kept for
    // routing, but too old to project from.
    replay(root, REPLAY, () => ({}));
    const run: Runner = () => ({ code: 1, stdout: '', stderr: 'down' });
    const failed = new Date('2026-12-17T00:00:00Z');
    collectUsage(
      root,
      run,
      () => failed,
      () => true,
      vi.fn(),
      () => {
        throw new Error('paseo ls failed');
      },
    );
    const history = readUsageHistory(root, failed);
    expect(history.at(-1)).toEqual({
      at: failed.toISOString(),
      readings: [],
      sessions: null,
    });
    const { codex } = byAccount(
      projectUsage(history, readUsage(root, failed), failed, asked()),
    );
    expect(codex).toMatchObject({
      unknown: 'stale: last read 2026-12-16T23:09:00.000Z',
      projectedPct: null,
      // The last poll could not list the sessions: unknown, not none.
      sessions: null,
    });
    expect(projectionLines(codex!)).toEqual([
      '    weekly unknown (stale: last read 2026-12-16T23:09:00.000Z) | open working sessions unknown | cost per session-hour unknown',
    ]);
  });

  test('burn, cost per session-hour, usual session length and one more session, from a steady history', () => {
    const reset = '2026-12-22T07:00:00.000Z';
    const start = Date.parse(reset) - 7 * 24 * 3_600_000;
    const history: HistoryEntry[] = [];
    // Two days of five-minute polls: Claude burns 1% an hour with four
    // builder sessions live. Each backend-a session lives 3 hours, then the
    // next starts. Codex burns 0.5% an hour with no factory session: the
    // owner's own use, which is not charged to the factory.
    for (let minute = 0; minute <= 48 * 60; minute += 5) {
      const at = new Date(start + minute * 60_000).toISOString();
      const reading = (account: string, usedPct: number): Reading =>
        ({
          account,
          window: 'weekly',
          usedPct,
          resetsAt: reset,
          observedAt: at,
        }) as Reading;
      const session = Math.floor(minute / 180);
      history.push({
        at,
        readings: [
          reading('claude', minute / 60),
          reading('codex', minute / 120),
        ],
        sessions: {
          claude: {
            'backend-a': [`aaaa${String(session).padStart(4, '0')}`],
            'frontend-a': ['bbbb0001', 'bbbb0002'],
            'frontend-a-2': ['cccc0001'],
          },
        },
      });
    }
    const now = new Date(start + 48 * 3_600_000 + 60_000);
    const { claude, codex } = byAccount(
      projectUsage(
        history,
        [],
        now,
        asked({ claude: ['backend-a', 'reviewer'] }),
      ),
    );
    expect(claude!.burn6h).toBeCloseTo(1, 6);
    expect(claude!.burn24h).toBeCloseTo(1, 6);
    // 48% two days in, 120 hours to go at 1% an hour.
    expect(claude!.projectedPct).toBeCloseTo(168, 6);
    expect(claude!.evenPacePct).toBeCloseTo((100 * 48) / 168, 1);
    expect(claude!.perSessionHourPct).toBeCloseTo(0.25, 6);
    expect(claude!.sessions).toEqual({
      'backend-a': 1,
      'frontend-a': 2,
      'frontend-a-2': 1,
    });
    // backend-a's ended sessions lived 3 hours less one poll; nobody has
    // seen a reviewer session end, so its cost is unknown.
    expect(claude!.roles).toEqual([
      {
        role: 'backend-a',
        hours: expect.closeTo(2.9167, 3),
        pct: expect.closeTo(0.25 * 2.9167, 3),
        projectedPct: expect.closeTo(168 + 0.25 * 2.9167, 3),
      },
      { role: 'reviewer', hours: null, pct: null, projectedPct: null },
    ]);
    expect(codex!.burn24h).toBeCloseTo(0.5, 6);
    expect(codex!.perSessionHourPct).toBeNull();
    expect(codex!.sessions).toEqual({});
    expect(projectionLines(claude!)).toEqual([
      '    weekly 48% used, pace line 44% (even pace 29%), burn 1%/h over 6 h and 1%/h over 24 h, projected 168% at reset (over 90%) | 4 open working sessions (running or idle, standing seats not counted) | cost per session-hour 0.25%',
      '    one more session at reset: backend-a +0.7% over 2.9 h, 169%; unknown for reviewer',
    ]);
    expect(projectionLines(claude!, 100)[0]).toContain(
      'projected 168% at reset (over 100%)',
    );
    expect(
      projectionLines({ ...claude!, projectedPct: 95 }, 100)[0],
    ).not.toContain('(over ');

    // A gap in the polls around the start of the 6 hours leaves that burn
    // unknown rather than guessing across it.
    const gap = history.filter((entry) => {
      const hours = (Date.parse(entry.at) - start) / 3_600_000;
      return hours < 40 || hours > 44;
    });
    const [thin] = projectUsage(gap, [], now, asked()).filter(
      (one) => one.account === 'claude',
    );
    expect(thin!.burn6h).toBeNull();
    expect(thin!.burn24h).toBeCloseTo(1, 6);
  });

  test("a long-lived idle desk, standing gates and another team's session do not dilute the cost of one more session (product issue 4986)", () => {
    const reset = '2026-12-22T07:00:00.000Z';
    const start = Date.parse(reset) - 7 * 24 * 3_600_000;
    const at = (minute: number) =>
      new Date(start + minute * 60_000).toISOString();
    const claude = 'claude/claude-opus-5-5';
    const live = (id: string, labels: Record<string, string>) => ({
      id: `${id}-0000-0000-0000-000000000000`,
      provider: claude,
      status: 'running',
      labels,
    });
    const shop = (role: string, more: Record<string, string> = {}) => ({
      team: PROJECT.team,
      role,
      ...more,
    });
    // A day of five-minute polls on Claude, burning 1% an hour. Four working
    // sessions are always open: backend-a, one task after another, 3 hours
    // each; two frontend-a sessions; and a G5 session per review, 2 hours
    // each.
    const working = (minute: number) => [
      live(`aaaa${String(Math.floor(minute / 180)).padStart(4, '0')}`, {
        ...shop('backend-a'),
        task: String(100 + Math.floor(minute / 180)),
      }),
      live('bbbb0001', shop('frontend-a', { task: '1' })),
      live('bbbb0002', shop('frontend-a', { task: '2' })),
      live(`dddd${String(Math.floor(minute / 120)).padStart(4, '0')}`, {
        ...shop(REVIEW_ROLES.g5.label),
        review: `r-${Math.floor(minute / 120)}`,
      }),
    ];
    // Open the whole day as well: the desk and the standing G5 and G6 seats,
    // idle, and a builder of a team outside the installation, at work.
    const others = [
      { ...live('eeee0001', shop('lead')), status: 'idle' },
      { ...live('eeee0002', shop(REVIEW_ROLES.g5.label)), status: 'idle' },
      { ...live('eeee0003', shop(REVIEW_ROLES.g6.label)), status: 'idle' },
      live('ffff0001', { team: 'elsewhere', role: 'backend-a', task: '9' }),
    ];
    // What the collect tick lists: this installation's one project.
    const teams = [{ team: PROJECT.team, standing: [...REPORT_ONLY_ROLES] }];
    const project = (withOthers: boolean) => {
      const root = testTempDir('shop-usage-history-');
      const polls: [string, Row[]][] = [];
      for (let minute = 0; minute <= 24 * 60; minute += 5)
        polls.push([at(minute), [['claude', 'weekly', minute / 60, reset]]]);
      let minute = -5;
      replay(root, polls, () => {
        minute += 5;
        return factorySessions(
          [...working(minute), ...(withOthers ? others : [])],
          teams,
        );
      });
      const now = new Date(start + 24 * 3_600_000 + 60_000);
      return byAccount(
        projectUsage(
          readUsageHistory(root, now),
          readUsage(root, now),
          now,
          asked({ claude: ['backend-a', REVIEW_ROLES.g5.label] }),
        ),
      ).claude!;
    };

    const seen = project(true);
    // 1% an hour over the four working sessions, not over the eight open:
    // counting them all would read 0.125% and halve every role's cost.
    expect(seen.perSessionHourPct).toBeCloseTo(0.25, 6);
    expect(seen.sessions).toEqual({
      'backend-a': 1,
      'frontend-a': 2,
      [REVIEW_ROLES.g5.label]: 1,
    });
    expect(seen.roles).toEqual([
      {
        role: 'backend-a',
        hours: expect.closeTo(2.9167, 3),
        pct: expect.closeTo(0.25 * 2.9167, 3),
        projectedPct: expect.closeTo(168 + 0.25 * 2.9167, 3),
      },
      {
        role: REVIEW_ROLES.g5.label,
        hours: expect.closeTo(1.9167, 3),
        pct: expect.closeTo(0.25 * 1.9167, 3),
        projectedPct: expect.closeTo(168 + 0.25 * 1.9167, 3),
      },
    ]);
    // The same as if those sessions had never been open.
    expect(seen).toEqual(project(false));
  });

  test("factory sessions by account and role, from the Paseo listing: the installation's teams, without their standing seats", () => {
    const agent = (
      id: string,
      provider: string,
      status: string,
      labels?: Record<string, string>,
      archivedAt?: string,
    ) => ({ id, provider, status, labels, archivedAt, name: 'private name' });
    const team = (role: string, more: Record<string, string> = {}) => ({
      team: 'shop',
      role,
      ...more,
    });
    // The installation's two projects, each with its standing seats.
    const teams = [
      { team: 'shop', standing: ['lead', 'reviewer', 'security'] },
      { team: 'blog', standing: ['blog-lead'] },
    ];
    expect(
      factorySessions(
        [
          agent(
            '0123abcd-1',
            'claude/claude-opus-5-5',
            'running',
            team('backend-a', { task: '12' }),
          ),
          agent(
            '1123abcd-1',
            'claude/claude-opus-5-5',
            'idle',
            team('backend-a'),
          ),
          // A G5 or G6 session the review runner started for one review is
          // counted under its gate's role.
          agent(
            '2123abcd-1',
            'codex/gpt-6.2-sol',
            'idle',
            team('reviewer', { review: 'r-1' }),
          ),
          agent('3123abcd-1', 'antigravity/claude-opus-5-5', 'running', {
            team: 'blog',
            role: 'platform-a',
          }),
          agent(
            '4123abcd-1',
            'antigravity/gemini-4-neon',
            'idle',
            team('security', { review: 'r-2' }),
          ),
          // Closed, failed, archived and the owner's own sessions are not live factory work.
          agent(
            '5123abcd-1',
            'claude/claude-opus-5-5',
            'closed',
            team('backend-b'),
          ),
          agent(
            '6123abcd-1',
            'claude/claude-opus-5-5',
            'error',
            team('backend-b'),
          ),
          agent(
            '7123abcd-1',
            'claude/claude-opus-5-5',
            'idle',
            team('backend-b'),
            '2026-12-16T00:00:00Z',
          ),
          agent('8123abcd-1', 'claude/claude-opus-5-5', 'running'),
          agent(
            'not an id',
            'claude/claude-opus-5-5',
            'running',
            team('backend-c'),
          ),
          // Standing seats: the desk and the standing gates of either team,
          // running or idle, are open for days whether or not they work.
          agent(
            '9123abcd-1',
            'claude/claude-opus-5-5',
            'running',
            team('lead'),
          ),
          agent('a123abcd-1', 'codex/gpt-6.2-sol', 'idle', team('reviewer')),
          agent(
            'b123abcd-1',
            'antigravity/gemini-4-neon',
            'idle',
            team('security'),
          ),
          agent('c123abcd-1', 'claude/claude-opus-5-5', 'idle', {
            team: 'blog',
            role: 'blog-lead',
          }),
          // A labelled session of a team outside the installation, even
          // with a role the installation's builders also have.
          agent('d123abcd-1', 'claude/claude-opus-5-5', 'running', {
            team: 'elsewhere',
            role: 'backend-a',
            task: '7',
          }),
        ],
        teams,
      ),
    ).toEqual({
      claude: { 'backend-a': ['0123abcd', '1123abcd'] },
      codex: { reviewer: ['2123abcd'] },
      'antigravity-claude': { 'platform-a': ['3123abcd'] },
      'antigravity-gemini': { security: ['4123abcd'] },
    });
    expect(factorySessions('not a listing', teams)).toBeNull();
    // With no team, nothing is a factory session.
    expect(
      factorySessions(
        [agent('0123abcd-1', 'claude/claude-opus-5-5', 'running', team('x'))],
        [],
      ),
    ).toEqual({});
  });

  test('crewmill capacity prints each account with its pace, burns, projection and sessions', () => {
    const root = testTempDir('shop-usage-history-');
    replay(root, REPLAY, () => ({
      claude: { 'backend-a': ['0123abcd'] },
      codex: { 'frontend-a': ['1123abcd'], reviewer: ['2123abcd'] },
    }));
    const now = new Date('2026-12-16T23:10:00Z');
    const routes: Routes = {
      'backend-a': [
        {
          provider: 'claude',
          model: 'claude-opus-5-5',
          thinking: 'high',
          mode: 'auto',
        },
        {
          provider: 'codex',
          model: 'gpt-6.2-sol',
          thinking: 'high',
          mode: 'auto',
        },
      ],
    };
    const lines = capacityLines(
      routes,
      {},
      now,
      readUsage(root, now),
      undefined,
      readUsageHistory(root, now),
    );
    expect(lines.slice(0, 5)).toEqual([
      'accounts:',
      '  claude: free | 5-hour 44% used, resets 2026-12-17T00:10:00.000Z (read 2026-12-16T23:09:00.000Z) | weekly 10% used, resets 2026-12-22T07:00:00.000Z (read 2026-12-16T23:09:00.000Z)',
      '    weekly 10% used, pace line 39% (even pace 24%), burn unknown over 6 h and unknown over 24 h, projected 42% at reset | 1 open working session (running or idle, standing seats not counted) | cost per session-hour unknown',
      '    one more session at reset: unknown for every role',
      '  codex: free | weekly 47% used, resets 2026-12-21T23:19:50.000Z (read 2026-12-16T23:09:00.000Z)',
    ]);
    expect(lines[5]).toBe(
      '    weekly 47% used, pace line 43% (even pace 28%), burn unknown over 6 h and unknown over 24 h, projected 165% at reset (over 90%) | 2 open working sessions (running or idle, standing seats not counted) | cost per session-hour unknown',
    );
  });
});

test('a history that cannot be written leaves the snapshot and the desk notice to go on', () => {
  const root = testTempDir('shop-usage-history-');
  // A folder where the file should be: every write to it fails.
  mkdirSync(join(root, 'usage-history.jsonl'));
  const at = '2026-12-16T23:09:00Z';
  const tellDesk = vi.fn(() => true);
  const out = vi.fn();
  collectUsage(
    root,
    () => ({
      code: 0,
      stdout: paseoReports(at, [['codex', 'weekly', 91, CODEX_RESET]]),
      stderr: '',
    }),
    () => new Date(at),
    tellDesk,
    out,
  );
  expect(out).toHaveBeenCalledExactlyOnceWith(
    'subscription usage: could not add this poll to the usage history',
  );
  expect(readUsage(root, new Date(at))).toMatchObject([{ usedPct: 91 }]);
  expect(tellDesk).toHaveBeenCalledExactlyOnceWith(
    `USAGE: codex weekly window is 91% used and resets at ${CODEX_RESET}.`,
  );
});

test('an unreadable history file reads as no history', () => {
  const root = testTempDir('shop-usage-history-');
  writeFileSync(join(root, 'usage-history.jsonl'), 'not json\n[1]\n');
  expect(readUsageHistory(root, new Date('2026-12-16T23:10:00Z'))).toEqual([]);
});

describe('weekly reset replay', () => {
  const reset = Date.parse(CODEX_RESET);
  const hour = 3600000;
  const poll = (
    hours: number,
    usedPct: number,
    overrides: Partial<Reading> = {},
  ): HistoryEntry => {
    const at = new Date(reset - hours * hour).toISOString();
    return {
      at,
      sessions: null,
      readings: [
        {
          account: 'codex',
          window: 'weekly',
          usedPct,
          resetsAt: CODEX_RESET,
          observedAt: at,
          ...overrides,
        },
      ],
    };
  };
  const sample = poll(24, 60);
  const final = poll(1, 75);
  const score = (history: HistoryEntry[], at = reset) =>
    resetErrors(history, [], 'codex', new Date(at));
  test('isolates the cutoff and final observation', () => {
    expect(score([sample, final], reset - 1)).toEqual([]);
    expect(score([sample, final])).toEqual([expect.stringContaining('-5 pp')]);
    expect(score([sample, poll(12, 72), final])).toEqual(
      score([sample, final]),
    );
    expect(score([sample, final, poll(-1, 95)])).toEqual(
      score([sample, final]),
    );
  });
  test('reports missing evidence separately', () => {
    expect(score([final])[0]).toContain(': unknown');
    expect(score([poll(48, 30), sample])[0]).toContain(': unknown');
    expect(score([poll(167.9, 1), final])[0]).toContain(': unknown');
  });
  test('isolates accounts and windows and groups jitter across interleaved resets', () => {
    expect(
      score([
        sample,
        final,
        poll(0.5, 90, { account: 'claude' }),
        poll(0.2, 95, { window: '5-hour' }),
      ]),
    ).toEqual(score([sample, final]));
    const early = poll(3, 65, {
      resetsAt: new Date(reset - 2 * hour).toISOString(),
    });
    const jitter = poll(4, 62, {
      resetsAt: new Date(reset - 1000).toISOString(),
    });
    expect(score([sample, jitter, early, final])).toEqual([
      expect.stringContaining(': unknown'),
      expect.stringContaining('-5 pp'),
    ]);
    expect(score([poll(1, 20, { resetsAt: 'invalid' })])).toEqual([]);
  });
  test('a trimmed sample cannot bring back an expired score as unknown', () => {
    const late = reset + HISTORY_KEEP_MS - 60 * hour;
    expect(score([poll(72, 30), final], late - 20 * hour)).toEqual([]);
    expect(score([final], late)).toEqual([]);
  });
  test('capacity drops the reset before trimming can change its burn basis', () => {
    const history = [poll(48, 36), poll(47, 37), sample, final];
    const boundary = reset + HISTORY_KEEP_MS - 54 * hour;
    const lines = (at: number) =>
      capacityLines({}, {}, new Date(at), [], undefined, history).filter(
        (line) => line.includes('forecast error'),
      );
    expect(lines(boundary - 1)).toEqual([expect.stringContaining('9 pp')]);
    expect(lines(boundary)).toEqual([]);
    expect(lines(reset + 7 * 24 * hour)).toEqual([]);
  });
});
