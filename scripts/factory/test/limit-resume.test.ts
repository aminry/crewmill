import {
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { mergeAccounts, type Entry, type Routes } from '../capacity.ts';
import { Router } from '../router.ts';
import {
  limitOf,
  limitReset,
  recordedLimits,
  sessionQuota,
  resumeLimited,
} from '../limit-resume.ts';
import { runtimeFor } from '../runtime/index.ts';
import type { Runner } from '../runner.ts';
import { PROJECT } from '../project.ts';

/** As Paseo recorded it on 2026-12-08, when the whole team stopped. */
const REAL =
  "You've hit your 5-hour limit · resets 5:30am (America/Los_Angeles)";
const HIT = '2026-12-08T10:48:00Z';

const resets = (error: string, at = HIT) =>
  limitReset(error, new Date(at))?.toISOString() ?? null;

describe('the reset a limit error names', () => {
  test.each([
    [REAL, HIT, '2026-12-08T13:30:00.000Z'],
    // Another zone, where that time has passed today: tomorrow's.
    [
      "You've hit your session limit · resets 5:30am (Asia/Tokyo)",
      HIT,
      '2026-12-08T20:30:00.000Z',
    ],
    [
      "You've hit your session limit · resets 12pm (Europe/Berlin)",
      HIT,
      '2026-12-08T11:00:00.000Z',
    ],
    [
      "You've hit your weekly limit · resets 12am (Etc/UTC)",
      HIT,
      '2026-12-09T00:00:00.000Z',
    ],
    // A real record, written 12 minutes after the reset it names.
    [
      "You've hit your 5-hour limit · resets 1:40am (America/Los_Angeles)",
      '2026-11-26T09:52:18Z',
      '2026-11-26T09:40:00.000Z',
    ],
    // The same across midnight.
    [
      "You've hit your session limit · resets 11:50pm (Etc/UTC)",
      '2026-12-08T00:10:00Z',
      '2026-12-07T23:50:00.000Z',
    ],
    // A weekly limit may be most of a day away.
    [
      "You've hit your weekly limit · resets 10:30am (Etc/UTC)",
      HIT,
      '2026-12-09T10:30:00.000Z',
    ],
    // A weekly limit names the day.
    [
      "You've hit your weekly limit · resets Dec 15 at 11pm (America/Los_Angeles)",
      HIT,
      '2026-12-16T07:00:00.000Z',
    ],
    // The day is in the next year.
    [
      "You've hit your weekly limit · resets Jan 2 at 1am (Etc/UTC)",
      '2026-12-30T10:00:00Z',
      '2027-01-02T01:00:00.000Z',
    ],
    [
      "You've hit your weekly limit · resets 5am (America/Los_Angeles) · out of usage credits",
      HIT,
      '2026-12-08T13:00:00.000Z',
    ],
    [
      'You’ve hit your usage limit, resets 7:50am (America/Los_Angeles)',
      HIT,
      '2026-12-08T15:50:00.000Z',
    ],
    // Summer time starts between the error and the reset.
    [
      "You've hit your weekly limit · resets Mar 14 at 9am (America/Los_Angeles)",
      '2027-03-12T10:00:00Z',
      '2027-03-14T16:00:00.000Z',
    ],
  ])('%s', (error, at, reset) => {
    expect(resets(error, at)).toBe(reset);
  });

  test.each([
    'Claude stopped unexpectedly (exit code 143). Any background shells were terminated.',
    "You've hit your 5-hour limit · resets 5:30am (Nowhere/Atall)",
    "You've hit your 5-hour limit",
    `The log said: ${REAL}`,
  ])('none in %s', (error) => {
    expect(resets(error)).toBeNull();
  });
});

/** Codex's wording, as Paseo recorded it on 2026-12-09 at 23:45:14Z (15:45 on the Mac). */
const CODEX =
  'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 11:27 PM.';
/** The same for a reset on a later day, recorded 2026-11-29. */
const CODEX_DAY =
  'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 1st, 2026 9:39 PM.';
const MAC = 'America/Los_Angeles';

describe("Codex's limit wording, in the Mac's own zone", () => {
  test.each([
    // Paseo's own alert for this record says 2026-12-10T07:27:00Z too.
    [CODEX, '2026-12-09T23:45:14.235Z', '2026-12-10T07:27:00.000Z'],
    [CODEX_DAY, '2026-11-29T12:46:02Z', '2026-12-02T05:39:00.000Z'],
    // A record written just after the reset names the reset just gone.
    [CODEX, '2026-12-10T07:30:00Z', '2026-12-10T07:27:00.000Z'],
    // The straight apostrophe, and a reset the next morning.
    [
      "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 4:05 AM.",
      '2026-12-09T23:45:00Z',
      '2026-12-10T12:05:00.000Z',
    ],
  ])('%s at %s resets at %s', (error, at, reset) => {
    expect(limitReset(error, new Date(at), MAC)?.toISOString()).toBe(reset);
  });

  test('the zone is the clock the Mac shows', () => {
    expect(
      limitReset(CODEX, new Date('2026-12-09T20:00:00Z'), 'Etc/UTC'),
    ).toEqual(new Date('2026-12-09T23:27:00Z'));
  });

  test.each([
    'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits.',
    'This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.',
    `The log said: ${CODEX}`,
  ])('none in %s', (error) => {
    expect(limitReset(error, new Date(HIT), MAC)).toBeNull();
  });
});

describe('the Antigravity quota stop recorded on 2026-12-10', () => {
  // A lead session displayed this provider error as an assistant message,
  // leaving lastError empty. Native step 397 has these time and message fields.
  const message =
    '5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h2m31s.';
  const happened = '2026-12-10T12:01:33.949Z';
  const reset = '2026-12-10T13:04:04.949Z';
  const agent = 'a1b2c3d4-0000-4000-8000-000000000001';
  const cascade = '44827fc7-cb14-4721-93f1-69cdbc2718d3';
  const claude: Entry = {
    provider: 'antigravity',
    model: 'claude-opus-5-5',
    thinking: 'high',
    mode: 'full-access',
  };
  const gemini = { ...claude, model: 'gemini-4-neon' };
  const routes: Routes = { reviewer: [claude, gemini] };

  test('the third-party quota warning uses the event time and only matches the header', () => {
    const warning =
      '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 55m42s.';
    expect(resets(warning, happened)).toBe('2026-12-10T12:57:15.949Z');
    expect(resets('> ' + warning, happened)).toBeNull();
  });

  test.each([
    ['5h1m', 5 * 3600 + 60],
    ['20h3m', 20 * 3600 + 180],
    ['2d3h', 51 * 3600],
    ['100h20m10s', 100 * 3600 + 1210],
    ['7d', 7 * 86400],
  ] as const)(
    'a notice without a named window retains a %s reset',
    (countdown, seconds) => {
      const warning = 'Third-party quota reached. Resets in ' + countdown + '.';
      expect(resets(warning, happened)).toBe(
        new Date(Date.parse(happened) + seconds * 1000).toISOString(),
      );
    },
  );

  test('the captured minutes-and-seconds form also uses the event time', () => {
    expect(
      resets(
        `⚠ ${message.replace('1h2m31s', '53m32s')}`,
        '2026-12-10T12:10:33.116Z',
      ),
    ).toBe('2026-12-10T13:04:05.116Z');
  });

  test.each(['direct', 'symlinked'])(
    'the real warning cools down Antigravity Claude while Gemini stays eligible (%s directory)',
    (location) => {
      const home = testTempDir('shop-antigravity-limits-');
      const agents = join(home, 'agents', 'worktree');
      const conversations = join(
        home,
        '.gemini',
        'antigravity-cli',
        'conversations',
      );
      mkdirSync(agents, { recursive: true });
      mkdirSync(conversations, { recursive: true });
      writeFileSync(
        join(agents, `${agent}.json`),
        JSON.stringify({
          provider: 'antigravity',
          lastUserMessageAt: '2026-12-10T12:00:00Z',
          lastActivityAt: '2026-12-10T12:26:00Z',
          persistence: {
            metadata: {
              pluginProviderPersistence: { data: { sessionId: cascade } },
            },
          },
        }),
      );
      const db = new DatabaseSync(join(conversations, `${cascade}.db`));
      db.exec(
        'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB)',
      );
      const proto = (tag: number[], bytes: Uint8Array) =>
        Buffer.concat([Buffer.from([...tag, bytes.length]), bytes]);
      const metadata = Buffer.from('0a0c089da9ead80610a8b8ebc403', 'hex');
      const payload = proto(
        [0xc2, 0x01],
        proto([0x1a], proto([0x0a], Buffer.from(message))),
      );
      const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
      insert.run(397, 17, metadata, payload);
      insert.run(398, 15, metadata, payload); // A message quoting the warning is not a provider error.
      db.close();

      const base =
        location === 'symlinked'
          ? join(home, 'linked-conversations')
          : conversations;
      if (location === 'symlinked') symlinkSync(conversations, base, 'dir');

      const env = { PASEO_HOME: home };
      const now = new Date('2026-12-10T12:30:00Z');
      const seen = recordedLimits(env, now, MAC, [base]);
      expect(limitOf(agent, env, [base])?.toISOString()).toBe(reset);
      expect(resets(`⚠ ${message}`, happened)).toBe(reset);
      const runtime = runtimeFor(() => {
        throw new Error('the native error already answered');
      });
      const stop = sessionQuota(
        runtime,
        { id: agent, provider: 'antigravity', model: claude.model },
        now,
        env,
        [base],
      );
      expect(stop?.until.toISOString()).toBe(reset);
      expect(stop?.seen.toISOString()).toBe(happened);
      expect(seen).toEqual([
        {
          account: 'antigravity-claude',
          until: new Date(reset),
          seen: new Date(happened),
          session: agent,
        },
      ]);
      const accounts = mergeAccounts({}, seen, now);
      const routeAt = (at: Date) =>
        new Router({ routes, accounts, usage: [], history: [], now: at }).route(
          'reviewer',
        );
      expect(routeAt(now)).toMatchObject({
        entry: gemini,
        room: true,
        reason: expect.stringContaining(
          `claude unknown (limited until ${reset})`,
        ),
      });
      expect(routeAt(new Date(reset))?.entry).toEqual(claude);
      expect(recordedLimits(env, new Date(reset), MAC, [base])).toEqual([]);
      const record = join(agents, `${agent}.json`);
      if (location === 'direct') {
        const sends: string[][] = [];
        const clock = (now: Date) =>
          resumeLimited({
            now,
            root: home,
            env,
            // The real native fixture in this test is the session's conversation.
            conversations: [base],
            out: () => {},
            run: (_command, args) => {
              if (args[0] === 'send') sends.push(args);
              return {
                code: 0,
                stderr: '',
                stdout: JSON.stringify([
                  {
                    id: agent,
                    status: 'idle',
                    provider: 'antigravity/claude-opus-5-5',
                    labels: { team: PROJECT.team, role: 'lead' },
                  },
                ]),
              };
            },
          });
        clock(new Date(Date.parse(reset) - 10 * 60_000));
        expect(sends).toEqual([]);
        clock(new Date(Date.parse(reset) + 3 * 60_000));
        clock(new Date(Date.parse(reset) + 4 * 60_000));
        expect(sends).toHaveLength(1);
        expect(sends[0]).toEqual([
          'send',
          agent,
          expect.stringContaining('limit reset'),
          '--behavior',
          'queue',
          '--no-wait',
        ]);
        const updated = JSON.parse(readFileSync(record, 'utf8'));
        updated.lastUserMessageAt = '2026-12-10T13:05:00Z';
        writeFileSync(record, JSON.stringify(updated));
        expect(limitOf(agent, env, [base])).toBeNull();
      }
    },
  );
});

describe("the limits in Paseo's records, by provider account", () => {
  const NOW = new Date('2026-12-10T00:00:00Z');
  let home: string;
  const write = (
    id: string,
    body: Record<string, unknown>,
    folder = 'some-worktree',
  ) => {
    mkdirSync(join(home, 'agents', folder), { recursive: true });
    const file = join(home, 'agents', folder, `${id}.json`);
    writeFileSync(file, JSON.stringify({ id, ...body }));
    return file;
  };
  beforeEach(() => {
    home = testTempDir('shop-limits-paseo-');
  });
  const seen = () =>
    recordedLimits({ PASEO_HOME: home }, NOW, MAC).map((one) => ({
      ...one,
      until: one.until.toISOString(),
      seen: one.seen.toISOString(),
    }));

  test('a session at its limit names its account and the reset, from any project', () => {
    write('8fd15195-9488-4d94-b796-e0ab1df207bb', {
      provider: 'codex',
      lastError: CODEX,
      lastActivityAt: '2026-12-09T23:45:14.235Z',
    });
    write(
      '11111111-1111-4111-8111-111111111111',
      {
        provider: 'claude',
        lastError:
          "You've hit your weekly limit · resets Dec 15 at 11pm (America/Los_Angeles)",
        attentionTimestamp: '2026-12-09T20:00:00Z',
      },
      'another-project',
    );
    expect(seen().sort((a, b) => a.account.localeCompare(b.account))).toEqual([
      {
        account: 'claude',
        until: '2026-12-16T07:00:00.000Z',
        seen: '2026-12-09T20:00:00.000Z',
        session: '11111111-1111-4111-8111-111111111111',
      },
      {
        account: 'codex',
        until: '2026-12-10T07:27:00.000Z',
        seen: '2026-12-09T23:45:14.235Z',
        session: '8fd15195-9488-4d94-b796-e0ab1df207bb',
      },
    ]);
  });

  test('none from a limit that has reset, another error, an old record, a strange provider or a file that is no record', () => {
    write('11111111-1111-4111-8111-111111111111', {
      provider: 'claude',
      lastError: REAL,
      attentionTimestamp: HIT,
    });
    write('22222222-2222-4222-8222-222222222222', {
      provider: 'codex',
      lastError:
        'This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.',
      lastActivityAt: '2026-12-09T23:00:00Z',
    });
    // Its reset is still ahead, but the record is older than any limit lasts.
    const old = write('33333333-3333-4333-8333-333333333333', {
      provider: 'claude',
      lastError:
        "You've hit your weekly limit · resets Dec 15 at 11pm (America/Los_Angeles)",
      attentionTimestamp: '2026-11-19T00:00:00Z',
    });
    const longAgo = new Date('2026-11-20T00:00:00Z');
    utimesSync(old, longAgo, longAgo);
    write('44444444-4444-4444-8444-444444444444', {
      provider: 'Codex | x',
      lastError: CODEX,
      lastActivityAt: '2026-12-09T23:45:00Z',
    });
    mkdirSync(join(home, 'agents', 'junk'), { recursive: true });
    writeFileSync(join(home, 'agents', 'junk', 'notes.json'), '{');
    writeFileSync(
      join(home, 'agents', 'junk', '55555555-5555-4555-8555-555555555555.json'),
      '{',
    );
    expect(seen()).toEqual([]);
  });

  test.each([
    [
      'antigravity',
      'Third-party quota reached. Resets in unknown.',
      'antigravity-claude',
    ],
    ['claude', "You've hit your weekly limit · resets later", 'claude'],
    ['codex', 'You’ve hit your usage limit. Try again later.', 'codex'],
    [
      'antigravity',
      'Weekly third-party usage limit reached. Switch to Gemini models or wait for your limit to reset.',
      'antigravity-claude',
    ],
    [
      'antigravity',
      '5-hour Gemini usage limit reached. Resets in unknown.',
      'antigravity-gemini',
    ],
  ])(
    'an unreadable %s reset lasts an hour from the error',
    (provider, lastError, account) => {
      const id = '11111111-1111-4111-8111-111111111111';
      const at = '2026-12-09T23:30:00.000Z';
      const until = '2026-12-10T00:30:00.000Z';
      const env = { PASEO_HOME: home };
      write(id, { provider, lastError, attentionTimestamp: at });
      expect(limitOf(id, env)?.toISOString()).toBe(until);
      expect(seen()).toEqual([{ account, until, seen: at, session: id }]);
      expect(recordedLimits(env, new Date(until), MAC)).toEqual([]);
    },
  );

  test('weekly third-party and five-hour Gemini limits cool down separate accounts', () => {
    const at = '2026-12-09T23:30:00.000Z';
    write('11111111-1111-4111-8111-111111111111', {
      provider: 'antigravity',
      lastError:
        'Weekly third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 6d 2h3m4s.',
      attentionTimestamp: at,
    });
    write('22222222-2222-4222-8222-222222222222', {
      provider: 'antigravity',
      config: { model: 'gemini-4-neon' },
      lastError: '5-hour usage limit reached. Resets in 4h30m.',
      attentionTimestamp: at,
    });
    expect(seen()).toEqual([
      {
        account: 'antigravity-claude',
        until: '2026-12-16T01:33:04.000Z',
        seen: at,
        session: '11111111-1111-4111-8111-111111111111',
      },
      {
        account: 'antigravity-gemini',
        until: '2026-12-10T04:00:00.000Z',
        seen: at,
        session: '22222222-2222-4222-8222-222222222222',
      },
    ]);
  });

  test('a missing store is an error', () => {
    expect(seen).toThrow(/Paseo session store/);
    expect(() =>
      limitOf('11111111-1111-4111-8111-111111111111', { PASEO_HOME: home }),
    ).toThrow(/Paseo session store/);
  });

  test('a moved store is an error', () => {
    mkdirSync(join(home, 'agents.migrated'));
    expect(seen).toThrow(/Paseo session store/);
    mkdirSync(join(home, 'agents'));
    expect(seen).toThrow(/Paseo session store/);
  });

  test('an unreadable database takes precedence over a legacy folder', () => {
    mkdirSync(join(home, 'agents'));
    writeFileSync(join(home, 'paseo.db'), 'broken');
    expect(seen).toThrow(/Paseo session store/);
  });

  test('a 0.23 reset is visible by ID and by account', () => {
    const id = '8fd15195-9488-4d94-b796-e0ab1df207bb';
    const db = new DatabaseSync(join(home, 'paseo.db'));
    db.exec(
      'CREATE TABLE agents(id TEXT PRIMARY KEY, updated_at TEXT, record_json TEXT)',
    );
    db.prepare('INSERT INTO agents VALUES(?,?,?)').run(
      id,
      NOW.toISOString(),
      JSON.stringify({
        id,
        provider: 'codex',
        lastError: CODEX,
        lastActivityAt: '2026-12-09T23:45:14.235Z',
      }),
    );
    db.close();
    expect(seen()[0]?.account).toBe('codex');
    expect(limitOf(id, { PASEO_HOME: home }, [], MAC)?.toISOString()).toBe(
      '2026-12-10T07:27:00.000Z',
    );
  });

  test('none when Paseo has no records', () => {
    mkdirSync(join(home, 'agents'));
    expect(recordedLimits({ PASEO_HOME: home }, NOW, MAC)).toEqual([]);
  });
});

const ID = {
  platform: '11111111-1111-4111-8111-111111111111',
  alpha: '22222222-2222-4222-8222-222222222222',
  next: '33333333-3333-4333-8333-333333333333',
};
interface Session {
  id: string;
  status: string;
  createdAt: string;
  labels: Record<string, string>;
}
const session = (
  id: string,
  role: string,
  status = 'error',
  createdAt = '2026-12-08T01:00:00Z',
): Session => ({
  id,
  status,
  createdAt,
  labels: { team: PROJECT.team, role },
});

describe('the watch resumes a session that hit its usage limit', () => {
  let root: string;
  let home: string;
  let sessions: Session[];
  let sends: string[][];
  let said: string[];
  let sendCode: number;
  const record = (id: string, lastError: string, at = HIT) => {
    const folder = join(home, 'agents', 'some-worktree');
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, `${id}.json`),
      JSON.stringify({ id, lastError, attentionTimestamp: at }),
    );
  };
  const run: Runner = (command, args) => {
    if (args[0] === 'send') {
      sends.push([command, ...args]);
      return { code: sendCode, stdout: '', stderr: 'daemon is away' };
    }
    return { code: 0, stdout: JSON.stringify(sessions), stderr: '' };
  };
  const tick = (now: string) =>
    resumeLimited({
      run,
      now: new Date(now),
      root,
      env: { PASEO_HOME: home },
      out: (line) => said.push(line),
    });

  beforeEach(() => {
    root = testTempDir('shop-limit-root-');
    home = testTempDir('shop-limit-paseo-');
    sessions = [session(ID.platform, 'platform')];
    sends = [];
    said = [];
    sendCode = 0;
    record(ID.platform, REAL);
  });

  test('resume logs a failed store read and sends no prompt for that session', () => {
    writeFileSync(join(home, 'paseo.db'), 'corrupt');
    tick('2026-12-08T13:33:00Z');
    expect(said).toEqual(['limit reset: cannot read Paseo session store']);
    expect(sends).toEqual([]);
  });

  test('once, a few minutes after the reset, queued, and it is logged', () => {
    tick('2026-12-08T13:32:59Z');
    expect(sends).toEqual([]);
    tick('2026-12-08T13:33:00Z');
    tick('2026-12-08T13:35:00Z');
    expect(sends).toEqual([
      [
        'paseo',
        'send',
        ID.platform,
        'WATCH: limit reset, resume from your handover. Re-check live state before you act.',
        '--behavior',
        'queue',
        '--no-wait',
      ],
    ]);
    expect(said).toEqual([
      'limit reset: resumed platform 11111111 (its limit reset at 2026-12-08T13:30:00.000Z)',
    ]);
  });

  test('the watch resumes a standing seat whose final assistant answer was the quota stop', () => {
    const seat = sessions[0]!;
    Object.assign(seat, {
      status: 'idle',
      provider: 'antigravity/claude-opus',
    });
    const folder = join(home, 'agents', 'some-worktree');
    writeFileSync(
      join(folder, seat.id + '.json'),
      JSON.stringify({
        id: seat.id,
        provider: 'antigravity',
        config: { model: 'claude-opus' },
        lastUserMessageAt: '2026-12-08T12:29:00Z',
        lastActivityAt: '2026-12-08T12:30:00Z',
      }),
    );
    const logs: Runner = (cmd, args, options) =>
      args[0] === 'logs'
        ? {
            code: 0,
            stdout: JSON.stringify({
              agentId: seat.id,
              items: [
                {
                  messageId: 'stop',
                  type: 'assistant_message',
                  text: '⚠ Third-party quota reached. Resets in 55m42s.',
                },
              ],
            }),
            stderr: '',
          }
        : run(cmd, args, options);
    const pass = (now: string) =>
      resumeLimited({
        run: logs,
        now: new Date(now),
        root,
        env: { PASEO_HOME: home },
        out: () => {},
      });
    pass('2026-12-08T13:24:00Z');
    expect(sends).toHaveLength(0);
    pass('2026-12-08T13:40:00Z');
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[2]).toBe(seat.id);
  });

  test('again for a second error after the resume', () => {
    tick('2026-12-08T13:33:00Z');
    record(
      ID.platform,
      "You've hit your 5-hour limit · resets 10:50am (America/Los_Angeles)",
      '2026-12-08T15:00:00Z',
    );
    tick('2026-12-08T15:02:00Z');
    expect(sends).toHaveLength(1);
    tick('2026-12-08T18:53:00Z');
    expect(sends).toHaveLength(2);
  });

  test('every team session in error, on the roster or not', () => {
    sessions.push(session(ID.alpha, 'alpha-deck'));
    record(ID.alpha, REAL);
    tick('2026-12-08T13:40:00Z');
    expect(sends.map((send) => send[2])).toEqual([ID.platform, ID.alpha]);
  });

  test.each(['ci-tests', 'dispatcher'])(
    'does not resume a retired %s session',
    (role) => {
      sessions.push(session(ID.alpha, role));
      record(ID.alpha, REAL);
      tick('2026-12-08T13:40:00Z');
      expect(sends.map((send) => send[2])).toEqual([ID.platform]);
    },
  );

  test.each<[string, () => void]>([
    ['another error', () => record(ID.platform, 'Claude stopped.')],
    ['an idle session', () => (sessions[0]!.status = 'idle')],
    ['a closed session', () => (sessions[0]!.status = 'closed')],
    ['a session of no team', () => (sessions[0]!.labels = {})],
    [
      'a session its role has a newer one for',
      () =>
        sessions.push(
          session(ID.next, 'platform', 'running', '2026-12-08T12:00:00Z'),
        ),
    ],
    [
      'a switched off job',
      () => writeFileSync(join(root, 'limit-resume.off'), ''),
    ],
    ['an error with no time', () => record(ID.platform, REAL, '')],
  ])('never %s', (_, arrange) => {
    arrange();
    tick('2026-12-08T14:00:00Z');
    expect(sends).toEqual([]);
  });

  // Opening the session in Paseo clears the attention it asked for.
  test("an error someone has looked at is timed by the session's last activity", () => {
    writeFileSync(
      join(home, 'agents', 'some-worktree', `${ID.platform}.json`),
      JSON.stringify({
        lastError: REAL,
        attentionTimestamp: null,
        lastActivityAt: HIT,
      }),
    );
    tick('2026-12-08T13:40:00Z');
    expect(sends).toHaveLength(1);
  });

  test('an older closed session of the role does not stop it', () => {
    sessions.push(
      session(ID.next, 'platform', 'closed', '2026-12-08T12:00:00Z'),
    );
    tick('2026-12-08T13:40:00Z');
    expect(sends).toHaveLength(1);
  });

  test('a send that failed is tried again, and said', () => {
    sendCode = 1;
    tick('2026-12-08T13:33:00Z');
    sendCode = 0;
    tick('2026-12-08T13:35:00Z');
    tick('2026-12-08T13:37:00Z');
    expect(sends).toHaveLength(2);
    expect(said[0]).toBe(
      'limit reset: platform 11111111 was not resumed: daemon is away',
    );
  });
});
