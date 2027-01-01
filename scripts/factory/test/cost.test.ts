import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  renameSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  costSnapshots,
  dayReport,
  dayTokens,
  isCalendarDay,
  landingRole,
  oneDayReport,
  reviewCostReport,
  recoverTokens,
  sessionRoles,
  readSnapshots,
  render,
  reportDir,
  takeSnapshot,
  tick,
  weekReport,
  type Snapshot,
  type TokenReading,
} from '../cost.ts';
import type { ContextDirs } from '../context.ts';
import type { Usage } from '../tokens.ts';
import { emptyState, foldLines } from '../fold.ts';
import { factoryPaths } from '../log.ts';
import {
  parseReviewRow,
  readAllReviews,
  readReviewArchive,
} from '../review-request.ts';
import { sweepReviews } from '../sweep-reviews.ts';
import { FACTORY, PRODUCT_REPO, PROJECT, REVIEW_ROLES } from '../project.ts';
import type { RunResult } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const snap = (
  ts: string,
  agents: Record<string, [string, number] | [string, number, string]>,
): Snapshot => ({
  ts,
  agents: Object.fromEntries(
    Object.entries(agents).map(([id, [role, cost, created]]) => [
      id,
      {
        role,
        model: 'claude-sonnet-5-5',
        cost,
        created: created ?? '2026-11-29T00:00:00Z',
      },
    ]),
  ),
});

const landed = (number: number, role: string, ts: string) =>
  JSON.stringify({
    v: 1,
    ts,
    by: 'collector:github',
    op: 'set',
    subject: `pr:${number}`,
    state: 'landed',
    role,
  });

const stateWith = (...lines: string[]) => {
  const state = emptyState();
  foldLines(state, lines);
  return state;
};

describe('a day’s cost by role', () => {
  const snapshots = [
    snap('2026-11-30T23:00:00Z', { a: ['platform', 10], b: ['backend-a', 4] }),
    snap('2026-12-01T08:00:00Z', { a: ['platform', 12], b: ['backend-a', 4] }),
    snap('2026-12-01T22:00:00Z', {
      a: ['platform', 15],
      b: ['backend-a', 9],
      c: ['backend-a', 3],
    }),
    snap('2026-12-02T01:00:00Z', { a: ['platform', 99] }),
  ];

  test('the change from the last snapshot before the day to its last, per role', () => {
    const report = dayReport(snapshots, stateWith(), '2026-12-01');
    expect(report.snapshots).toBe(2);
    const by = Object.fromEntries(
      report.rows.map((row) => [row.role, row.dollars]),
    );
    // platform 15 - 10; backend-a (9 - 4) + c, born that day, measured from its first reading (0).
    expect(by).toEqual({ platform: 5, 'backend-a': 5 });
    expect(report.total).toBe(10);
  });

  test('a session created that day owes all its cost to that day, however late its first idle reading', () => {
    // Recycled at 09:10, first idle at 12:20 with $40 on the clock (G5).
    const report = dayReport(
      [
        snap('2026-12-01T12:20:00Z', {
          n: ['backend-a', 40, '2026-12-01T09:10:00Z'],
        }),
        snap('2026-12-01T22:00:00Z', {
          n: ['backend-a', 45, '2026-12-01T09:10:00Z'],
        }),
      ],
      stateWith(),
      '2026-12-01',
    );
    expect(report.total).toBe(45);
  });

  test('a later day never leaks into an earlier one', () => {
    const report = dayReport(snapshots, stateWith(), '2026-11-30');
    expect(report.total).toBe(0);
  });

  test('a session with no reading that day spent nothing known, and cost never goes negative', () => {
    const report = dayReport(
      [
        snap('2026-11-30T23:00:00Z', {
          a: ['platform', 10],
          z: ['design', 50],
        }),
        snap('2026-12-01T22:00:00Z', { a: ['platform', 8] }),
      ],
      stateWith(),
      '2026-12-01',
    );
    expect(report.total).toBe(0);
  });

  test('merged pull requests count by their owner role and the day they landed', () => {
    const report = dayReport(
      snapshots,
      stateWith(
        landed(1, 'platform', '2026-12-01T10:00:00Z'),
        landed(2, 'platform', '2026-12-01T11:00:00Z'),
        landed(3, 'backend-a', '2026-12-01T12:00:00Z'),
        landed(4, 'platform', '2026-11-30T12:00:00Z'),
      ),
      '2026-12-01',
    );
    expect(report.landed).toBe(3);
    expect(report.rows.find((row) => row.role === 'platform')?.landed).toBe(2);
  });

  test('a seat’s second session counts in its seat’s row (issue 4838)', () => {
    const report = dayReport(
      [
        snap('2026-11-30T23:00:00Z', { a: ['platform', 10] }),
        snap('2026-12-01T22:00:00Z', {
          a: ['platform', 15],
          b: ['platform-2', 3, '2026-12-01T09:00:00Z'],
        }),
      ],
      stateWith(
        landed(1, 'platform', '2026-12-01T10:00:00Z'),
        landed(2, 'platform-2', '2026-12-01T11:00:00Z'),
      ),
      '2026-12-01',
    );
    expect(report.rows).toMatchObject([
      { role: 'platform', dollars: 8, landed: 2 },
    ]);
    // Each session still has its own line, under its own role.
    expect(
      report.sessions.map(({ role, dollars }) => [role, dollars]).sort(),
    ).toEqual([
      ['platform', 5],
      ['platform-2', 3],
    ]);
  });

  test('sums positive deltas across mid-day and overnight counter drops without inventing spend (issue 2632)', () => {
    const series = [
      snap('2026-12-04T23:18:00Z', {
        lead: ['lead', 139],
        a: ['platform', 100],
      }),
      snap('2026-12-05T07:19:00Z', {
        lead: ['lead', 161.6],
        a: ['platform', 10],
      }),
      snap('2026-12-05T12:43:00Z', {
        lead: ['lead', 53.78],
        a: ['platform', 25],
      }),
      snap('2026-12-05T23:44:00Z', {
        lead: ['lead', 97.01],
        a: ['platform', 25],
      }),
    ];
    const report = dayReport(series, stateWith(), '2026-12-05');
    const by = Object.fromEntries(
      report.rows.map((row) => [row.role, Number(row.dollars.toFixed(2))]),
    );
    // lead: (161.60 - 139) + 0 + (97.01 - 53.78) = 65.83
    // platform: 0 (overnight drop 100 -> 10) + (25 - 10) = 15
    expect(by).toEqual({ lead: 65.83, platform: 15 });
    expect(Number(report.total.toFixed(2))).toBe(80.83);

    // Out-of-order snapshots sort chronologically to the exact same totals.
    const shuffled = [series[3]!, series[1]!, series[0]!, series[2]!];
    const fromShuffled = dayReport(shuffled, stateWith(), '2026-12-05');
    expect(Number(fromShuffled.total.toFixed(2))).toBe(80.83);
  });

  test('counts Mergify landings by landed_at and owner_role while ignoring backfilled older PRs (issue 2632)', () => {
    const state = stateWith(
      // Historical PR backfilled on 12-06 whose real landed_at was 11-24.
      JSON.stringify({
        v: 1,
        ts: '2026-12-06T04:20:31Z',
        by: 'collector:history',
        op: 'set',
        subject: 'pr:1',
        state: 'landed',
        fields: { merged: true, landed_at: '2026-11-24T21:25:41Z' },
      }),
      // Mergify landing with no UUID role, credited via fields.owner_role and landed_at (even if collector saw it after midnight).
      JSON.stringify({
        v: 1,
        ts: '2026-12-06T23:50:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:3133',
        state: 'in-train',
        fields: { owner_role: 'platform' },
      }),
      JSON.stringify({
        v: 1,
        ts: '2026-12-07T00:02:00Z',
        by: 'collector:history',
        op: 'set',
        subject: 'pr:3133',
        state: 'landed',
        fields: { merged: true, landed_at: '2026-12-06T23:58:10Z' },
      }),
      // Untrusted owner_role value falls back to unknown instead of passing through.
      JSON.stringify({
        v: 1,
        ts: '2026-12-06T12:00:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:3134',
        state: 'landed',
        fields: {
          owner_role: 'constructor',
          landed_at: '2026-12-06T12:00:00Z',
        },
      }),
    );
    const dec06 = dayReport([], state, '2026-12-06');
    expect(dec06.landed).toBe(2);
    expect(dec06.rows).toEqual([
      { role: 'platform', dollars: 0, estimated: 0, landed: 1 },
      { role: 'unknown', dollars: 0, estimated: 0, landed: 1 },
    ]);
    const nov24 = dayReport([], state, '2026-11-24');
    expect(nov24.landed).toBe(1);
    const dec07 = dayReport([], state, '2026-12-07');
    expect(dec07.landed).toBe(0);
  });
});

const SESSION = '1f3dcc2a-d9c0-45af-adb4-289d68a50553';
const AGENT = '0743f4d6-7d0c-46de-a338-0e042362178d';
const DEVIN = '0743f4d6-7d0c-46de-a338-0e042362178e';

/** Paseo's agent records and one Claude transcript, as on the factory Mac. */
function homeDirs(lines: string[] = []): ContextDirs {
  const root = testTempDir('shop-cost-home-');
  const dirs = {
    agentsDir: join(root, 'agents'),
    projectsDir: join(root, 'projects'),
    codexSessionsDir: join(root, 'sessions'),
  };
  const folder = join(dirs.agentsDir, 'wt');
  mkdirSync(folder, { recursive: true });
  const record = (id: string, provider: string, role: string) =>
    writeFileSync(
      join(folder, `${id}.json`),
      JSON.stringify({
        id,
        provider,
        cwd: '/wt/platform',
        labels: { team: PROJECT.team, role },
        createdAt: '2026-11-20T00:00:00Z',
        lastActivityAt: '2026-12-01T21:00:00Z',
        persistence: { sessionId: SESSION },
      }),
    );
  record(AGENT, 'claude', 'platform');
  record(DEVIN, 'devin', 'devin');
  const project = join(dirs.projectsDir, '-wt-platform');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${SESSION}.jsonl`), `${lines.join('\n')}\n`);
  return dirs;
}

/** A Claude Opus 5.5 request: $4 per million uncached input, $0.20 cache read, $8 a 1-hour write, $20 output. */
const request = (id: string, ts: string, tokens: number[]) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: ts,
    message: {
      id,
      role: 'assistant',
      model: 'claude-opus-5-5',
      usage: {
        input_tokens: tokens[0],
        cache_creation_input_tokens: tokens[1],
        cache_read_input_tokens: tokens[2],
        output_tokens: tokens[3],
        cache_creation: {
          ephemeral_5m_input_tokens: 0,
          ephemeral_1h_input_tokens: tokens[1],
        },
      },
    },
  });

function setup(lines: string[] = []) {
  const paths = factoryPaths({
    FACTORY_HOME: testTempDir('shop-cost-'),
  });
  const dirs = homeDirs(lines);
  let clock = Date.parse('2026-12-01T22:00:00Z');
  const costs: Record<string, number> = { aaaa: 15, bbbb: 0 };
  const run = (_command: string, args: string[]): RunResult => {
    const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'ls')
      return ok(
        JSON.stringify([
          {
            id: 'aaaa',
            status: 'idle',
            labels: { team: PROJECT.team, role: 'platform' },
          },
          {
            id: 'bbbb',
            status: 'running',
            labels: { team: PROJECT.team, role: 'design' },
          },
          {
            id: 'cccc',
            status: 'idle',
            labels: { team: 'other', role: 'platform' },
          },
          { id: 'dddd', status: 'idle' },
        ]),
      );
    return ok(
      JSON.stringify({
        Model: 'claude-sonnet-5-5',
        LastUsage: { CostUsd: costs[args[1]] ?? 99 },
      }),
    );
  };
  return {
    deps: { paths, run, now: () => new Date(clock), dirs },
    dirs,
    paths,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('snapshots and the written report', () => {
  test('a 0.23 snapshot recovers transcript session-days once and ignores the migrated copy', () => {
    const t = setup([request('m1', '2026-12-01T21:00:00Z', [10, 20, 30, 40])]);
    const db = new DatabaseSync(join(dirname(t.dirs.agentsDir), 'paseo.db'));
    db.exec('CREATE TABLE agents(id TEXT PRIMARY KEY,record_json TEXT)');
    const record = JSON.parse(
      readFileSync(join(t.dirs.agentsDir, 'wt', AGENT + '.json'), 'utf8'),
    );
    db.prepare('INSERT INTO agents VALUES(?,?)').run(
      AGENT,
      JSON.stringify({
        ...record,
        labels: { ...record.labels, role: 'builder' },
      }),
    );
    db.close();
    expect(recoverTokens(t.deps, '2026-12-01', '2026-12-01')).toEqual({
      sessions: 1,
      sessionDays: 1,
    });
    expect(readSnapshots(t.paths)).toHaveLength(0);
    recoverTokens(t.deps, '2026-12-01', '2026-12-01', true);
    expect(
      recoverTokens(t.deps, '2026-12-01', '2026-12-01', true).sessions,
    ).toBe(0);
    expect(readSnapshots(t.paths)[0]?.recovered?.from).toBe('2026-12-01');
    const snap = takeSnapshot(t.deps);
    expect(
      dayReport(readSnapshots(t.paths), stateWith(), '2026-12-01').snapshots,
    ).toBe(1);
    expect(snap.tokens?.[AGENT]?.role).toBe('builder');
    expect(snap.tokens?.[AGENT]?.days?.['2026-12-01']?.output).toBe(40);
  });

  test('a moved database must not drop roles or turn recovery into a zero', () => {
    const t = setup();
    renameSync(t.dirs.agentsDir, t.dirs.agentsDir + '.migrated');
    expect(() => sessionRoles([], [], t.dirs.agentsDir)).toThrow(
      /Paseo session store/,
    );
    expect(() => recoverTokens(t.deps, '2026-12-01', '2026-12-01')).toThrow(
      /Paseo session store/,
    );
  });

  test('a fresh home needs no files or lock for a preview and supports the first append', () => {
    const t = setup([request('first', '2026-12-01T21:00:00Z', [1, 2, 3, 4])]);
    const root = join(t.paths.root, 'new');
    const deps = { ...t.deps, paths: { ...t.paths, root } };
    expect(recoverTokens(deps, '2026-12-01', '2026-12-01').sessions).toBe(1);
    expect(existsSync(root)).toBe(false);
    expect(recoverTokens(deps, '2026-12-01', '2026-12-01', true).sessions).toBe(
      1,
    );
    expect(readSnapshots(deps.paths)).toHaveLength(1);
  });

  test('one missing concurrent session alerts even when another moves, and idle alone does not rearm', () => {
    const t = setup();
    let sent = 0;
    let second = 'running';
    const run: typeof t.deps.run = (cmd, args) => {
      const result = t.deps.run(cmd, args);
      if (args[0] !== 'ls') return result;
      const list = JSON.parse(result.stdout) as {
        id: string;
        status: string;
      }[];
      list.push({ ...list[1]!, id: 'eeee' });
      list[1]!.status = second;
      list.at(-1)!.status = second;
      return { ...result, stdout: JSON.stringify(list) };
    };
    const deps = {
      ...t.deps,
      run,
      incident: () => {
        sent++;
        return true;
      },
    };
    const record = (id: string) =>
      writeFileSync(
        join(t.dirs.agentsDir, 'wt', id + '.json'),
        JSON.stringify({ id, updatedAt: t.deps.now().toISOString() }),
      );
    record('bbbb');
    takeSnapshot(deps);
    expect(sent).toBe(1);
    second = 'idle';
    takeSnapshot(deps);
    t.advance(3600000);
    second = 'running';
    record('bbbb');
    takeSnapshot(deps);
    expect(sent).toBe(1);
    t.advance(3600000);
    record('eeee');
    takeSnapshot(deps);
    expect(sent).toBe(1);
    takeSnapshot(deps);
    expect(sent).toBe(2);
  });

  test('a failed Paseo store read reports one incident and appends no empty snapshot', () => {
    const t = setup();
    const file = join(dirname(t.dirs.agentsDir), 'paseo.db');
    writeFileSync(file, 'broken');
    let sent = 0;
    const deps = {
      ...t.deps,
      incident: () => {
        sent++;
        return true;
      },
    };
    expect(() => takeSnapshot(deps)).toThrow(/Paseo session store/);
    expect(() => takeSnapshot(deps)).toThrow(/Paseo session store/);
    expect(sent).toBe(1);
    expect(readSnapshots(t.paths)).toEqual([]);
  });

  test('one incident while running sessions are missing, rearmed by recovery', () => {
    const t = setup();
    let sent = 0;
    const deps = {
      ...t.deps,
      incident: () => {
        sent++;
        return true;
      },
    };
    takeSnapshot(deps);
    takeSnapshot(deps);
    expect(sent).toBe(1);
    const file = join(t.dirs.agentsDir, 'wt', 'bbbb.json');
    writeFileSync(
      file,
      JSON.stringify({ id: 'bbbb', updatedAt: t.deps.now().toISOString() }),
    );
    takeSnapshot(deps);
    expect(sent).toBe(1);
    t.advance(3600000);
    takeSnapshot(deps);
    expect(sent).toBe(2);
  });

  test('a snapshot keeps shop sessions that report a cost, and skips a running one', () => {
    const t = setup();
    const snapshot = takeSnapshot(t.deps);
    expect(Object.keys(snapshot.agents)).toEqual(['aaaa']);
    expect(readSnapshots(t.paths)).toHaveLength(1);
  });

  test('a closed session is read once more after it closes, and then no more', () => {
    const t = setup();
    const real = t.deps.run;
    let closed = false;
    t.deps.run = (command, args) => {
      if (args[0] === 'ls')
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify([
            {
              id: 'aaaa',
              status: closed ? 'closed' : 'idle',
              labels: { team: PROJECT.team, role: 'platform' },
            },
          ]),
        };
      return real(command, args);
    };
    takeSnapshot(t.deps);
    closed = true;
    const closing = takeSnapshot(t.deps);
    expect(closing.agents.aaaa.closed).toBe(true);
    // Read once as closed; the next snapshot no longer reads it.
    expect(Object.keys(takeSnapshot(t.deps).agents)).toEqual([]);
  });

  test('tick logs the UTC day estimate when no session reports Paseo dollars', () => {
    const t = setup();
    t.deps.run = () => ({ code: 0, stdout: '[]', stderr: '' });
    const today = '2026-12-01';
    const earlier: Snapshot = {
      ts: today + 'T21:00:00Z',
      agents: {},
      tokenDays: ['2026-11-30', today],
      tokens: {
        codex: {
          role: 'platform',
          provider: 'codex',
          days: {
            '2026-11-30': usage({ dollars: 99 }),
            [today]: usage({ input: 1_000_000, dollars: 6.5 }),
          },
        },
        antigravity: {
          role: 'reviewer',
          provider: 'antigravity',
          days: { [today]: usage({ output: 100_000, dollars: 1.25 }) },
        },
      },
    };
    mkdirSync(t.paths.root, { recursive: true });
    writeFileSync(
      join(t.paths.root, 'cost-snapshots.jsonl'),
      JSON.stringify(earlier) + '\n',
    );

    const out: string[] = [];
    tick(t.deps, stateWith(), (line) => out.push(line));
    expect(out[0]).toBe(
      'snapshot: 0 Paseo-priced sessions ($0.00 cumulative), 2 token readings ($7.75 list-price estimate)',
    );
  });

  test('tick writes yesterday’s report once, and not before there is data', () => {
    const t = setup();
    const out: string[] = [];
    tick(t.deps, stateWith(), (line) => out.push(line));
    expect(existsSync(join(reportDir(t.paths), '2026-11-30.md'))).toBe(false);
    t.advance(2 * 3_600_000);
    tick(t.deps, stateWith(), (line) => out.push(line));
    const written = join(reportDir(t.paths), '2026-12-01.md');
    expect(readFileSync(written, 'utf8')).toContain('# Cost, 2026-12-01 (UTC)');
    const before = out.length;
    tick(t.deps, stateWith(), (line) => out.push(line));
    expect(out.slice(before).some((line) => line.startsWith('wrote'))).toBe(
      false,
    );
  });

  test('the daily fleet section refreshes when yesterday is published after midnight, preserving the session report', () => {
    const t = setup();
    const fleet = join(t.paths.root, 'fleet');
    mkdirSync(fleet, { recursive: true });
    const path = join(fleet, 'spend.json');
    const row = {
      day: '2026-12-01',
      asOf: '2026-12-02T00:05:00Z',
      spent: 0.37,
      reserved: 0,
      otherSpend: 4,
      cap: 45,
      launches: 1,
    };
    const publish = (entry: typeof row) =>
      writeFileSync(path, JSON.stringify({ version: 1, days: [entry] }));
    tick(t.deps, stateWith(), () => {});
    t.advance(125 * 60_000);
    tick(t.deps, stateWith(), () => {});
    const report = join(reportDir(t.paths), '2026-12-01.md');
    const first = readFileSync(report, 'utf8');
    expect(first).toContain('## AWS spot fleet\n\nnot published');

    publish(row);
    tick(t.deps, stateWith(), () => {});
    const written = readFileSync(report, 'utf8');
    expect(written.split('## AWS spot fleet')[0]).toBe(
      first.split('## AWS spot fleet')[0],
    );
    const expected =
      'AWS spot fleet on 2026-12-01 (UTC): $4.37 ($0.37 spent, $0.00 reserved, $4.00 other spend; 1 launch) / $45.00 cap, as of 2026-12-02T00:05:00Z';
    expect(written).toContain(expected);
    expect(oneDayReport(t.paths, stateWith(), '2026-12-01', t.dirs)).toContain(
      expected,
    );
    const week = weekReport(t.paths, stateWith(), '2026-12-02', t.dirs);
    expect(week).toContain(
      'Total $4.37 counted against daily caps across 1 of 7 days published.',
    );
    expect(week).toContain(
      '| 2026-12-01 | $4.37 | $0.37 | $0.00 | $4.00 | $45.00 | 1 | 2026-12-02T00:05:00Z |',
    );
    expect(week).toContain(
      '| 2026-11-25 | not published | - | - | - | - | - | - |',
    );

    // A stale publication or a temporary publisher failure leaves the latest persisted row intact.
    publish({ ...row, asOf: '2026-12-01T23:59:00Z', spent: 0.1 });
    tick(t.deps, stateWith(), () => {});
    expect(readFileSync(report, 'utf8')).toBe(written);
    writeFileSync(path, 'corrupt');
    tick(t.deps, stateWith(), () => {});
    expect(readFileSync(report, 'utf8')).toBe(written);
  });

  test('a published fleet row is enough to write yesterday’s cost report before the first session snapshot', () => {
    const t = setup();
    mkdirSync(join(t.paths.root, 'fleet'), { recursive: true });
    writeFileSync(
      join(t.paths.root, 'fleet', 'spend.json'),
      JSON.stringify({
        version: 1,
        days: [
          {
            day: '2026-11-30',
            asOf: '2026-12-01T00:05:00Z',
            spent: 2,
            reserved: 0,
            otherSpend: 0,
            cap: 10,
            launches: 1,
          },
        ],
      }),
    );
    tick(t.deps, stateWith(), () => {});
    expect(
      readFileSync(join(reportDir(t.paths), '2026-11-30.md'), 'utf8'),
    ).toContain('AWS spot fleet on 2026-11-30 (UTC): $2.00');
  });

  test('the week report lists seven days, dollars per role and per merged PR, and how it is measured', () => {
    const t = setup();
    takeSnapshot(t.deps);
    const text = weekReport(
      t.paths,
      stateWith(landed(1, 'platform', '2026-12-01T10:00:00Z')),
      '2026-12-02',
      t.dirs,
    );
    expect(text).toContain('# Cost, 2026-11-25 to 2026-12-01 (UTC)');
    expect(text.match(/^\| 2026-/gm)).toHaveLength(7);
    expect(text).toContain('per merged pull request');
    expect(text).toContain('each request once, on the UTC day');
    expect(text).toContain('only partly measured');
    expect(text).toContain('## Builder model outcomes');
  });

  test('the week report includes builder model outcomes by model, role and kind, while the daily report omits it', () => {
    const t = setup();
    writeFileSync(
      t.paths.log,
      [
        JSON.stringify({
          v: 1,
          ts: '2026-12-01T00:00:00Z',
          by: 'collector:backlog',
          op: 'set',
          subject: 'issue:42',
          state: 'open',
          fields: { task_role: 'backend', bug: true },
        }),
        JSON.stringify({
          v: 1,
          ts: '2026-12-01T01:00:00Z',
          by: 'collector:recycle',
          op: 'note',
          subject: 'agent:backend-a',
          note: 'started abcd1234 for issue 42 (model codex/gpt-6.2-sol, mode auto)',
        }),
        JSON.stringify({
          v: 1,
          ts: '2026-12-01T03:00:00Z',
          by: 'collector:recycle',
          op: 'note',
          subject: 'agent:backend-a',
          note: 'archived abcd1234: its task is finished',
        }),
        JSON.stringify({
          v: 1,
          ts: '2026-12-01T03:00:00Z',
          by: 'collector:backlog',
          op: 'set',
          subject: 'issue:42',
          state: 'closed',
          fields: {
            issue_closed_as: 'completed',
            issue_closed_at: '2026-12-01T03:00:00Z',
          },
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(t.paths.root, 'task-costs.json'),
      JSON.stringify({
        finished: {
          'abcd1234-0000-0000-0000-000000000000': {
            slot: 'backend-a',
            issue: '42',
            model: 'gpt-6.2-sol',
            cost: 8,
            elapsedMs: 2 * 3_600_000,
            at: '2026-12-01T03:00:00Z',
          },
        },
        hardStops: {},
      }),
    );
    const week = weekReport(t.paths, stateWith(), '2026-12-02', t.dirs);
    expect(week).toContain('## Builder model outcomes');
    expect(week).toContain('### By model');
    expect(week).toContain(
      '| gpt-6.2-sol | 1 | 1 (1) | 1 / 0 / 0 | 100% | $8 | $8.00 |',
    );
    expect(week).toContain('| gpt-6.2-sol | backend |');
    expect(week).toContain('| gpt-6.2-sol | bug |');

    const day = oneDayReport(t.paths, stateWith(), '2026-12-01', t.dirs);
    expect(day).not.toContain('## Builder model outcomes');
  });
});

const usage = (tokens: Partial<Usage>): Usage => ({
  input: 0,
  cacheWrite: 0,
  cacheRead: 0,
  output: 0,
  dollars: 0,
  unpriced: 0,
  ...tokens,
});

describe('tokens by billing class', () => {
  test('a session’s day is from the newest reading that read it, and an unreadable one is listed, not zero', () => {
    const readings: TokenReading[] = [
      {
        tokenDays: ['2026-12-01'],
        tokens: {
          a: {
            role: 'platform',
            days: { '2026-12-01': usage({ output: 1 }) },
          },
          b: {
            role: 'backend-a',
            days: { '2026-12-01': usage({ output: 10 }) },
          },
        },
      },
      {
        tokenDays: ['2026-12-01', '2026-12-02'],
        tokens: {
          a: {
            role: 'platform',
            days: { '2026-12-01': usage({ output: 5 }) },
          },
          // Its transcript went after the first reading: that reading stands.
          b: {
            role: 'backend-a',
            unreadable: { reason: 'transcript missing', days: ['2026-12-01'] },
          },
          c: {
            role: 'alpha-ai',
            unreadable: { reason: 'antigravity', days: ['2026-12-01'] },
          },
          d: {
            role: 'alpha-ai',
            unreadable: { reason: 'antigravity', days: ['2026-12-02'] },
          },
        },
      },
      // A reading of another day says nothing of this one.
      {
        tokenDays: ['2026-12-02'],
        tokens: {
          a: { role: 'platform', days: {} },
        },
      },
    ];
    const day = dayTokens(readings, '2026-12-01');
    expect(day.recorded).toBe(true);
    expect(day.byRole.platform?.output).toBe(5);
    expect(day.byRole['backend-a']?.output).toBe(10);
    expect(day.unreadable).toEqual({ 'alpha-ai': { antigravity: ['c'] } });
    expect(dayTokens(readings, '2026-11-30').recorded).toBe(false);
  });

  test('the report shows the four classes, the cache-read share, list-price and Paseo dollars, per merged PR, and what could not be read', () => {
    const report = dayReport(
      [
        snap('2026-11-30T23:00:00Z', { a: ['platform', 10] }),
        {
          ...snap('2026-12-01T22:00:00Z', { a: ['platform', 14] }),
          tokenDays: ['2026-12-01'],
          tokens: {
            a: {
              role: 'platform',
              days: {
                '2026-12-01': usage({
                  input: 1000,
                  cacheWrite: 2_000_000,
                  cacheRead: 18_000_000,
                  output: 300_000,
                  dollars: 4,
                }),
              },
            },
            z: {
              role: 'devin',
              unreadable: { reason: 'devin', days: ['2026-12-01'] },
            },
          },
        },
      ],
      stateWith(
        landed(1, 'platform', '2026-12-01T10:00:00Z'),
        landed(2, 'platform', '2026-12-01T11:00:00Z'),
      ),
      '2026-12-01',
    );
    const text = render([report], 'Cost, 2026-12-01 (UTC)');
    expect(text).toContain(
      '| Role | Uncached input | Cache write | Cache read | Output | Cache-read share of input | List-price dollars | Paseo dollars |',
    );
    // 18M of 20.001M input read from the cache.
    expect(text).toContain(
      '| platform | 1.0k | 2.0M | 18.0M | 300.0k | 90.0% | $4.00 | $4.00 |',
    );
    expect(text).toContain(
      '| All roles | 1.0k | 2.0M | 18.0M | 300.0k | 90.0% | $4.00 | $4.00 |',
    );
    expect(text).toContain('| All roles | 2 | 500 | 1.0M | 9.0M | 150.0k |');
    expect(text).toContain('| platform | 2 | 500 | 1.0M | 9.0M | 150.0k |');
    expect(text).toContain(
      'Not readable, so not in the tokens (unknown, not zero): devin 1 session (devin).',
    );
  });

  test('a day no reading covers says its tokens were not recorded, never zero', () => {
    const text = render(
      [
        dayReport(
          [snap('2026-12-01T22:00:00Z', { a: ['platform', 3] })],
          stateWith(),
          '2026-12-01',
        ),
      ],
      'Cost, 2026-12-01 (UTC)',
    );
    expect(text).toContain('Tokens: not recorded on 2026-12-01');
    expect(text).not.toContain('## Tokens by billing class');
  });

  test('the day’s first snapshot reads yesterday and today from the transcripts, later ones today', () => {
    const t = setup([
      request('m1', '2026-11-30T23:30:00Z', [1, 2, 3, 4]),
      request('m2', '2026-12-01T21:00:00Z', [10, 20, 30, 40]),
    ]);
    const first = takeSnapshot(t.deps);
    expect(first.tokenDays).toEqual(['2026-11-30', '2026-12-01']);
    expect(first.tokens?.[AGENT]?.days?.['2026-11-30']?.output).toBe(4);
    expect(first.tokens?.[AGENT]?.days?.['2026-12-01']?.output).toBe(40);
    expect(first.tokens?.[DEVIN]?.unreadable?.reason).toBe('devin');
    t.advance(3_600_000);
    expect(takeSnapshot(t.deps).tokenDays).toEqual(['2026-12-01']);
    // Kept in the file, so a report reads them after the transcript is gone.
    expect(readSnapshots(t.paths)[0]?.tokens?.[AGENT]?.role).toBe('platform');
  });

  test('a report reads the transcripts still on disk for days the snapshots never read', () => {
    const t = setup([
      request('m1', '2026-11-28T12:00:00Z', [1_000_000, 0, 0, 0]),
    ]);
    const text = oneDayReport(t.paths, stateWith(), '2026-11-28', t.dirs);
    expect(text).toContain(
      '| platform | 1.0M | 0 | 0 | 0 | 0.0% | $4.00 | $0.00 |',
    );
    const week = weekReport(t.paths, stateWith(), '2026-12-02', t.dirs);
    expect(week).toMatch(/\| 2026-11-28 \| \$0\.00 \| \$4\.00 \| 0 \| 0 \|/);
    expect(week).toMatch(/\| 2026-11-27 \| \$0\.00 \| \$0\.00 \| 0 \| 0 \|/);
  });

  test('a report writes nothing: the snapshots stay as they were, and no report file appears', () => {
    const t = setup([request('m1', '2026-12-01T12:00:00Z', [1, 1, 1, 1])]);
    takeSnapshot(t.deps);
    const before = readFileSync(
      join(t.paths.root, 'cost-snapshots.jsonl'),
      'utf8',
    );
    oneDayReport(t.paths, stateWith(), '2026-12-01', t.dirs);
    weekReport(t.paths, stateWith(), '2026-12-02', t.dirs);
    expect(
      readFileSync(join(t.paths.root, 'cost-snapshots.jsonl'), 'utf8'),
    ).toBe(before);
    expect(existsSync(reportDir(t.paths))).toBe(false);
  });

  test('[issue 3360] isCalendarDay and oneDayReport refuse impossible calendar dates', () => {
    for (const valid of ['2026-12-09', '2024-02-29', '2026-01-01'])
      expect(isCalendarDay(valid), valid).toBe(true);
    const t = setup();
    for (const bad of [
      '2026-02-30',
      '2026-02-29',
      '2026-04-31',
      '2026-13-01',
      '2026-00-10',
      'not-a-date',
    ]) {
      expect(isCalendarDay(bad), bad).toBe(false);
      expect(() => oneDayReport(t.paths, stateWith(), bad, t.dirs)).toThrow(
        /invalid calendar date/,
      );
    }
  });

  test('[issue 3360] crewmill cost day refuses an invalid calendar date, names it, and writes nothing', () => {
    const factoryHome = testTempDir('shop-cost-cli-');
    const fakeHome = testTempDir('shop-cost-fakehome-');
    const entry = fileURLToPath(new URL('../factory.ts', import.meta.url));
    const result = spawnSync(
      process.execPath,
      ['--experimental-strip-types', entry, 'cost', 'day', '2026-02-30'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: fakeHome,
          FACTORY_HOME: factoryHome,
        },
      },
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('2026-02-30');
    expect(readdirSync(factoryHome)).toEqual([]);
  });
});

describe('[Shop#3501] whose a landed pull request was', () => {
  // 2026-12-09's landings as the live log had them after it lost two days: the
  // history collector's landing with no owner, then the GitHub collector's
  // read of the landed body. The owner lines and branches are the real ones.
  const landing = (
    number: number,
    fields: Record<string, unknown>,
    role?: string,
  ) => [
    JSON.stringify({
      v: 1,
      ts: '2026-12-10T05:25:50Z',
      by: 'collector:history',
      op: 'set',
      subject: `pr:${number}`,
      state: 'landed',
      fields: { merged: true, landed_at: '2026-12-09T12:00:00Z' },
    }),
    JSON.stringify({
      v: 1,
      ts: '2026-12-10T05:30:22Z',
      by: 'collector:github',
      op: 'set',
      subject: `pr:${number}`,
      ...(role ? { role } : {}),
      fields: { linkCriteria: [], ...fields },
    }),
  ];
  const state = stateWith(
    ...landing(3171, {
      branch: 'alpha-pages/retry-note-firefox',
      owner: 'd0a8f010-dcc8-43d1-abd1-663b71cbc1ba',
    }),
    ...landing(3207, {
      branch: 'devin/3056-webkit-select-all',
      owner: '8c6b92a7-e0ac-4c22-a0e7-db088d0950b8',
    }),
    ...landing(3259, {
      branch: 'ci-tests/nightly-release-slots',
      owner: '3f4324c0-e021-4604-9251-92c053e267ce',
      owner_role: 'ci-tests',
    }),
    ...landing(2945, {
      branch: 'search/2b',
      owner: 'bbbc9939-8378-48d0-aa68-3bf8af7d3ceb',
    }),
    ...landing(3384, {
      branch: 'backend-b/room-join-order-3064',
      owner_role: 'backend-b',
    }),
    ...landing(3374, { branch: 'owner/3349-eval-count-fix' }),
    ...landing(3352, { branch: 'owner/3348-g5-carry' }, 'g5'),
    ...landing(3066, { branch: 'offline/2b' }),
  );
  // The sessions' Paseo labels, as their agent records carry them.
  const roles = new Map([
    ['d0a8f010-dcc8-43d1-abd1-663b71cbc1ba', 'alpha-pages'],
    ['8c6b92a7-e0ac-4c22-a0e7-db088d0950b8', 'devin-trial'],
    ['3f4324c0-e021-4604-9251-92c053e267ce', 'ci-tests'],
    ['bbbc9939-8378-48d0-aa68-3bf8af7d3ceb', 'backend-b'],
  ]);

  test('by the session its owner line names, the roster role, the role line, then the branch', () => {
    const report = dayReport([], state, '2026-12-09', undefined, { roles });
    const by = Object.fromEntries(
      report.rows.map((row) => [row.role, row.landed]),
    );
    expect(report.landed).toBe(8);
    expect(by).toEqual({
      'alpha-pages': 1,
      'devin-trial': 1,
      'ci-tests': 1,
      // #2945's branch names no role: its owner line does.
      'backend-b': 2,
      owner: 1,
      // The collector's roster role g5 is the `reviewer` its sessions carry.
      reviewer: 1,
      // Nothing names #3066's: unknown, not guessed.
      unknown: 1,
    });
  });

  test('the owner line’s session is found by its short ID, and from the agent records', () => {
    const short = stateWith(...landing(1, { owner: 'd0a8f010' }));
    expect(
      dayReport([], short, '2026-12-09', undefined, { roles }).rows[0]?.role,
    ).toBe('alpha-pages');
  });

  test('the rules come from the project’s config, not from the factory', () => {
    const project = {
      team: 'acme',
      ownerBranches: ['me'],
      roleLabels: { qa: 'tester', tester: 'tester' },
      costNoteMultiple: 2,
    };
    const subject = (fields: Record<string, unknown>, role?: string) => ({
      role: role ?? null,
      fields,
    });
    const none = new Map<string, string>();
    expect(landingRole(subject({ branch: 'me/fix' }), none, project)).toBe(
      'me',
    );
    expect(landingRole(subject({ branch: 'owner/fix' }), none, project)).toBe(
      'unknown',
    );
    expect(landingRole(subject({ branch: 'qa/fix' }), none, project)).toBe(
      'tester',
    );
    expect(landingRole(subject({}, 'qa'), none, project)).toBe('tester');
    expect(landingRole(subject({ branch: 'platform/x' }), none, project)).toBe(
      'unknown',
    );
  });
});

describe('[Shop#3501] harnesses Paseo reports $0 for', () => {
  const day = '2026-12-09';
  const readings: TokenReading[] = [
    {
      tokenDays: [day],
      tokens: {
        a: {
          role: 'platform',
          provider: 'claude',
          days: { [day]: usage({ cacheRead: 1_000_000, dollars: 2 }) },
        },
        g: {
          role: 'platform',
          provider: 'antigravity',
          days: {
            [day]: usage({
              input: 1_000_000,
              cacheRead: 9_000_000,
              dollars: 6,
            }),
          },
        },
        h: {
          role: 'backend-b',
          provider: 'antigravity',
          days: { [day]: usage({ input: 100_000, dollars: 1 }) },
        },
        x: {
          role: 'backend-a',
          provider: 'codex',
          unreadable: { reason: 'rollout missing', days: [day] },
        },
        d: {
          role: 'devin',
          provider: 'devin',
          unreadable: { reason: 'devin', days: [day] },
        },
      },
    },
  ];
  const snapshots = [
    snap('2026-12-08T23:00:00Z', { a: ['platform', 10] }),
    {
      ...snap('2026-12-09T22:00:00Z', { a: ['platform', 12] }),
      ...readings[0],
    },
  ];

  test('their list-price dollars join the totals, by role and by session, marked as estimates', () => {
    const report = dayReport(snapshots, stateWith(), day);
    expect(report.total).toBe(2);
    expect(report.estimated).toBe(7);
    expect(report.rows.find((row) => row.role === 'platform')).toMatchObject({
      dollars: 2,
      estimated: 6,
    });
    expect(report.sessions.map((row) => [row.id, row.provider])).toEqual([
      ['g', 'antigravity'],
      ['a', 'claude'],
      ['h', 'antigravity'],
    ]);
    const text = render([report], 'Cost');
    expect(text).toContain(
      'Total $9.00 across 1 day: $2.00 of Paseo dollars and $7.00 list-price estimate for the sessions Paseo reports as $0 (Antigravity); 0 pull requests landed.',
    );
    expect(text).toContain('| platform | $8.00 | $2.00 | $6.00 | 0 | - |');
    expect(text).toContain(
      '| platform | antigravity | 1.0M | 0 | 9.0M | 0 | 90.0% | $6.00 | - |',
    );
    expect(text).toContain(
      '| antigravity | 2 | 1.1M | 0 | 9.0M | 0 | $7.00 | $7.00 (list-price estimate, subscription) |',
    );
    // Codex records usage, but this session's rollout is gone: unknown.
    expect(text).toContain(
      '| codex | 0 of 1 | - | - | - | - | - | unknown, not $0 |',
    );
    expect(text).toContain(
      '| devin | 0 of 1 | - | - | - | - | - | unknown, not $0 |',
    );
    expect(text).toContain(
      'devin: 1 session with no token usage this report can read.',
    );
  });

  test('a session Paseo has dollars for is not estimated again', () => {
    const paid = [
      snapshots[0]!,
      {
        ...snapshots[1]!,
        agents: {
          ...snapshots[1]!.agents,
          g: { ...snapshots[1]!.agents.a!, role: 'platform', cost: 5 },
        },
      },
    ];
    expect(dayReport(paid, stateWith(), day).estimated).toBe(1);
  });

  test('each session’s cost, the median session, and those over the project’s multiple of it', () => {
    const report = dayReport(snapshots, stateWith(), day);
    expect(render([report], 'Cost')).toContain(
      '3 sessions spent; the median session $2.00, and 0 over 3x the median ($6.00).',
    );
    const text = render([report], 'Cost', {
      team: PROJECT.team,
      ownerBranches: [],
      roleLabels: {},
      costNoteMultiple: 2,
    });
    expect(text).toContain(
      '3 sessions spent; the median session $2.00, and 1 over 2x the median ($4.00).',
    );
    expect(text).toContain(
      '| g | platform | antigravity | $6.00 | $0.00 | $6.00 | $6.00 | yes |',
    );
    expect(text).toContain(
      '| a | platform | claude | $2.00 | $2.00 | $0.00 | $2.00 |  |',
    );
  });
});

describe('the review cost report by tier', () => {
  test('lands PRs and product review sessions under their tier in the real report', () => {
    const t = setup();
    const head = 'a'.repeat(40);
    const landed = (number: number, tier: 1 | 3 | undefined) =>
      JSON.stringify({
        v: 1,
        ts: '2026-12-12T10:00:00Z',
        by: 'collector:github',
        op: 'set',
        subject: `pr:${number}`,
        state: 'landed',
        fields: {
          landed_at: '2026-12-12T10:00:00Z',
          ...(tier ? { reviewTier: { tier, reasons: ['x'], head } } : {}),
        },
      });
    const row = (repo: string, tier: 3, dollars: number) => ({
      repo,
      number: 7,
      reviewer: 'g5',
      proofPlan: false,
      head,
      id: crypto.randomUUID(),
      requestedAt: '2026-12-12T09:00:00Z',
      status: 'finished',
      attempts: 1,
      startedAt: '2026-12-12T09:05:00Z',
      agent: crypto.randomUUID(),
      tier: { tier, reasons: ['x'], head },
      cost: {
        amount: dollars,
        model: 'm',
        at: '2026-12-12T09:30:00Z',
        created: '2026-12-12T09:05:00Z',
      },
    });
    writeFileSync(
      join(t.paths.root, 'review-sessions.json'),
      JSON.stringify([
        row(PRODUCT_REPO, 3, 2),
        // The factory repository's own review is not product spend.
        row(FACTORY.repo, 3, 5),
      ]),
    );
    const state = stateWith(
      landed(1, 3),
      landed(2, 3),
      landed(3, 1),
      landed(4, undefined),
    );
    const text = reviewCostReport(
      t.paths,
      state,
      '2026-12-12',
      '2026-12-12',
      t.dirs,
    );
    expect(text).toContain('## Review sessions by tier (shadow mode)');
    expect(text).toContain('| 3 deep | 1 | 0 | 1 | $2.00 | 2 | $1.00 |');
    expect(text).toContain(
      '| 1 light | 0 | 0 | 0 | unavailable | 1 | unavailable |',
    );
    expect(text).toContain(
      '| not classified | 0 | 0 | 0 | unavailable | 1 | unavailable |',
    );
  });

  test('cost report and review cost summary retain history from review-sessions-archive.jsonl', () => {
    const t = setup();
    const archivedRow = {
      id: '11111111-1111-4111-8111-111111111111',
      repo: PRODUCT_REPO,
      number: 50,
      reviewer: 'g5' as const,
      proofPlan: false,
      head: 'a'.repeat(40),
      requestedAt: '2026-12-12T09:00:00Z',
      startedAt: '2026-12-12T09:05:00Z',
      finishedAt: '2026-12-12T09:15:00Z',
      archivedAt: '2026-12-12T09:20:00Z',
      status: 'finished' as const,
      attempts: 1,
      agent: '22222222-2222-4222-8222-222222222222',
      tier: { tier: 2, reasons: ['changed files'], head: 'a'.repeat(40) },
      cost: {
        amount: 3.5,
        model: 'm',
        at: '2026-12-12T09:20:00Z',
        created: '2026-12-12T09:05:00Z',
      },
    };
    writeFileSync(join(t.paths.root, 'review-sessions.json'), '[]\n');
    writeFileSync(
      join(t.paths.root, 'review-sessions-archive.jsonl'),
      `${JSON.stringify(archivedRow)}\n`,
    );
    const state = stateWith(
      JSON.stringify({
        v: 1,
        ts: '2026-12-12T10:00:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:1',
        state: 'landed',
        fields: {
          landed_at: '2026-12-12T10:00:00Z',
          reviewTier: {
            tier: 2,
            reasons: ['changed files'],
            head: 'a'.repeat(40),
          },
        },
      }),
    );
    const report = dayReport(costSnapshots(t.paths), state, '2026-12-12');
    expect(report.total).toBeCloseTo(3.5, 6);
    const text = reviewCostReport(
      t.paths,
      state,
      '2026-12-12',
      '2026-12-12',
      t.dirs,
    );
    expect(text).toContain('| 2 standard | 1 | 0 | 1 | $3.50 | 1 | $3.50 |');
    expect(text).toContain(
      'G5 median request-to-launch after cutover: 5.0 min (n=1).',
    );
  });

  test('recovery retains a partial Codex estimate in the review report', () => {
    const t = setup();
    const agent = crypto.randomUUID();
    const session = crypto.randomUUID();
    const child = crypto.randomUUID();
    const day = '2026-12-12';
    const created = `${day}T06:10:00Z`;
    writeFileSync(
      join(t.dirs.agentsDir, 'wt', `${agent}.json`),
      JSON.stringify({
        id: agent,
        provider: 'codex',
        config: { model: 'gpt-6.2-sol' },
        labels: { team: PROJECT.team, role: REVIEW_ROLES.g5.label },
        createdAt: created,
        lastActivityAt: `${day}T06:15:00Z`,
        persistence: { sessionId: session },
      }),
    );
    const dir = join(t.dirs.codexSessionsDir, '2026', '12', '12');
    mkdirSync(dir, { recursive: true });
    for (const [id, model] of [
      [session, 'gpt-6.2-sol'],
      [child, 'codex-auto-review'],
    ] as const) {
      const lines = [
        { type: 'session_meta', payload: { id, session_id: session } },
        { type: 'turn_context', payload: { model } },
        {
          type: 'token_usage_record',
          payload: {
            response_id: id,
            usage: {
              input_tokens: 100_000,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 10_000,
            },
          },
        },
      ];
      writeFileSync(
        join(dir, `rollout-${day}T06-10-00-${id}.jsonl`),
        lines
          .map((line) => JSON.stringify({ timestamp: created, ...line }))
          .join('\n') + '\n',
      );
    }
    const row = {
      id: crypto.randomUUID(),
      repo: PRODUCT_REPO,
      number: 66,
      reviewer: 'g5',
      proofPlan: false,
      head: 'f'.repeat(40),
      requestedAt: created,
      startedAt: created,
      finishedAt: `${day}T06:14:00Z`,
      archivedAt: `${day}T06:15:00Z`,
      status: 'finished',
      attempts: 1,
      agent,
      verdict: { word: 'APPROVE', id: 106 },
    };
    writeFileSync(
      join(t.paths.root, 'review-sessions.json'),
      JSON.stringify([row]),
    );
    expect(recoverTokens(t.deps, day, day, true).reviews).toBe(1);
    const recovered = readAllReviews(t.paths)[0]!;
    expect(recovered.cost).toMatchObject({
      amount: 0.3,
      estimated: true,
      unpricedRequests: 1,
    });
    for (const unpricedRequests of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        parseReviewRow({
          ...recovered,
          cost: { ...recovered.cost, unpricedRequests },
        }),
      ).toBeUndefined();
    }
    const report = reviewCostReport(t.paths, stateWith(), day, day, t.dirs);
    expect(report).toContain('| not classified | 1 | 0 | 1 | $0.30 |');
    expect(report).toContain('Partial estimates exclude 1 unpriced');
  });

  test('recoverTokens previews and backfills missing costs on live and archived finished reviews', () => {
    const t = setup();
    const liveAgent = '33333333-3333-4333-8333-333333333333';
    const liveSession = '44444444-4444-4444-8444-444444444444';
    const archivedAgent = '55555555-5555-4555-8555-555555555555';
    const archivedCascade = '66666666-6666-4666-8666-666666666666';
    const conversations = join(dirname(t.dirs.agentsDir), 'conversations');
    mkdirSync(conversations, { recursive: true });
    const dirs = { ...t.dirs, antigravityDirs: [conversations] };
    const deps = { ...t.deps, dirs };

    // Live finished review (Claude) with no cost recorded.
    writeFileSync(
      join(t.dirs.agentsDir, 'wt', `${liveAgent}.json`),
      JSON.stringify({
        id: liveAgent,
        provider: 'claude',
        cwd: '/wt/platform',
        config: { model: 'claude-opus-5-6' },
        labels: { team: PROJECT.team, role: REVIEW_ROLES.g5.label },
        createdAt: '2026-12-12T04:46:00Z',
        lastActivityAt: '2026-12-12T04:50:00Z',
        persistence: { sessionId: liveSession },
      }),
    );
    writeFileSync(
      join(t.dirs.projectsDir, '-wt-platform', `${liveSession}.jsonl`),
      `${request('live-req-1', '2026-12-12T04:48:00Z', [250_000, 0, 0, 50_000])}\n`,
    );

    // Archived finished review (Antigravity) with no cost recorded.
    writeFileSync(
      join(t.dirs.agentsDir, 'wt', `${archivedAgent}.json`),
      JSON.stringify({
        id: archivedAgent,
        provider: 'antigravity',
        config: { model: 'gemini-4-neon' },
        labels: { team: PROJECT.team, role: REVIEW_ROLES.g6.label },
        createdAt: '2026-12-12T05:00:00Z',
        lastActivityAt: '2026-12-12T05:05:00Z',
        persistence: {
          sessionId: 'opaque',
          metadata: {
            pluginProviderPersistence: {
              data: { sessionId: archivedCascade },
            },
          },
        },
      }),
    );
    const varint = (value: number) => {
      const bytes: number[] = [];
      let rest = value;
      while (rest >= 0x80) {
        bytes.push((rest % 0x80) | 0x80);
        rest = Math.floor(rest / 0x80);
      }
      bytes.push(rest);
      return Buffer.from(bytes);
    };
    const pb = (...fields: [number, number | string | Buffer][]) =>
      Buffer.concat(
        fields.map(([no, value]) => {
          if (typeof value === 'number')
            return Buffer.concat([varint(no * 8), varint(value)]);
          const bytes = typeof value === 'string' ? Buffer.from(value) : value;
          return Buffer.concat([
            varint(no * 8 + 2),
            varint(bytes.length),
            bytes,
          ]);
        }),
      );
    const mapEntry = (key: string, value: string): [number, Buffer] => [
      20,
      pb([1, key], [2, value]),
    ];
    const db = new DatabaseSync(join(conversations, `${archivedCascade}.db`));
    db.exec(
      'CREATE TABLE steps (idx integer PRIMARY KEY, metadata blob); CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob);',
    );
    db.prepare('INSERT INTO steps VALUES (?, ?)').run(
      0,
      pb([1, pb([1, Date.parse('2026-12-12T05:02:00Z') / 1000], [2, 0])]),
    );
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      pb([
        1,
        pb(
          [3, 1532],
          [4, pb([1, 1532], [2, 1_000_000], [3, 100_000], [5, 0])],
          [19, 'gemini-4-neon'],
          mapEntry('request_id', 'ag-recover-1'),
          mapEntry('last_step_index', '0'),
          mapEntry('root_cascade_id', archivedCascade),
        ),
      ]),
    );
    db.close();

    const liveRow = {
      id: '77777777-7777-4777-8777-777777777777',
      repo: PRODUCT_REPO,
      number: 61,
      reviewer: 'g5' as const,
      proofPlan: false,
      head: 'a'.repeat(40),
      requestedAt: '2026-12-12T04:45:00Z',
      startedAt: '2026-12-12T04:46:00Z',
      finishedAt: '2026-12-12T04:49:00Z',
      archivedAt: '2026-12-12T04:50:00Z',
      status: 'finished' as const,
      attempts: 1,
      agent: liveAgent,
      verdict: { word: 'APPROVE' as const, id: 101 },
      costMissing: 'transcript-missing',
    };
    const archivedRow = {
      id: '88888888-8888-4888-8888-888888888888',
      repo: PRODUCT_REPO,
      number: 62,
      reviewer: 'g6' as const,
      proofPlan: false,
      head: 'b'.repeat(40),
      requestedAt: '2026-12-12T04:59:00Z',
      startedAt: '2026-12-12T05:00:00Z',
      finishedAt: '2026-12-12T05:04:00Z',
      archivedAt: '2026-12-12T05:05:00Z',
      status: 'finished' as const,
      attempts: 1,
      agent: archivedAgent,
      verdict: { word: 'APPROVE' as const, id: 102 },
    };
    const unarchivedRow = {
      id: '99999999-9999-4999-8999-999999999991',
      repo: PRODUCT_REPO,
      number: 63,
      reviewer: 'g5' as const,
      proofPlan: false,
      head: 'c'.repeat(40),
      requestedAt: '2026-12-12T05:10:00Z',
      startedAt: '2026-12-12T05:11:00Z',
      finishedAt: '2026-12-12T05:12:00Z',
      status: 'finished' as const,
      attempts: 1,
      agent: liveAgent,
      verdict: { word: 'APPROVE' as const, id: 103 },
    };
    const outOfWindowRow = {
      id: '99999999-9999-4999-8999-999999999992',
      repo: PRODUCT_REPO,
      number: 64,
      reviewer: 'g5' as const,
      proofPlan: false,
      head: 'd'.repeat(40),
      requestedAt: '2026-12-11T05:10:00Z',
      startedAt: '2026-12-11T05:11:00Z',
      finishedAt: '2026-12-11T05:12:00Z',
      archivedAt: '2026-12-11T05:13:00Z',
      status: 'finished' as const,
      attempts: 1,
      agent: liveAgent,
      verdict: { word: 'APPROVE' as const, id: 104 },
    };
    const snapOnlyAgent = '99999999-9999-4999-8999-999999999993';
    const snapOnlyRow = {
      id: '99999999-9999-4999-8999-999999999994',
      repo: PRODUCT_REPO,
      number: 65,
      reviewer: 'g5' as const,
      proofPlan: false,
      head: 'e'.repeat(40),
      requestedAt: '2026-12-12T06:00:00Z',
      startedAt: '2026-12-12T06:01:00Z',
      finishedAt: '2026-12-12T06:04:00Z',
      archivedAt: '2026-12-12T06:05:00Z',
      status: 'finished' as const,
      attempts: 1,
      agent: snapOnlyAgent,
      verdict: { word: 'APPROVE' as const, id: 105 },
    };
    const unpricedAgent = '99999999-9999-4999-8999-999999999995';
    const unpricedThread = '99999999-9999-4999-8999-999999999996';
    writeFileSync(
      join(t.dirs.agentsDir, 'wt', `${unpricedAgent}.json`),
      JSON.stringify({
        id: unpricedAgent,
        provider: 'codex',
        config: { model: 'codex-auto-review' },
        labels: { team: PROJECT.team, role: REVIEW_ROLES.g5.label },
        createdAt: '2026-12-12T06:10:00Z',
        lastActivityAt: '2026-12-12T06:15:00Z',
        persistence: { sessionId: unpricedThread },
      }),
    );
    const rolloutDir = join(t.dirs.codexSessionsDir, '2026', '12', '12');
    mkdirSync(rolloutDir, { recursive: true });
    writeFileSync(
      join(rolloutDir, `rollout-2026-12-12T06-10-00-${unpricedThread}.jsonl`),
      [
        JSON.stringify({
          timestamp: '2026-12-12T06:10:00Z',
          type: 'turn_context',
          payload: { model: 'codex-auto-review' },
        }),
        JSON.stringify({
          timestamp: '2026-12-12T06:11:00Z',
          type: 'token_usage_record',
          payload: {
            response_id: 'unpriced-rec-1',
            usage: {
              input_tokens: 10_000,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 1000,
            },
          },
        }),
      ].join('\n') + '\n',
    );
    const unpricedRow = {
      id: '99999999-9999-4999-8999-999999999997',
      repo: PRODUCT_REPO,
      number: 66,
      reviewer: 'g5' as const,
      proofPlan: false,
      head: 'f'.repeat(40),
      requestedAt: '2026-12-12T06:10:00Z',
      startedAt: '2026-12-12T06:11:00Z',
      finishedAt: '2026-12-12T06:14:00Z',
      archivedAt: '2026-12-12T06:15:00Z',
      status: 'finished' as const,
      attempts: 1,
      agent: unpricedAgent,
      verdict: { word: 'APPROVE' as const, id: 106 },
    };
    const untouchedArchivedRow = {
      id: '99999999-9999-4999-8999-999999999998',
      repo: PRODUCT_REPO,
      number: 67,
      reviewer: 'g5' as const,
      proofPlan: false,
      head: '1'.repeat(40),
      requestedAt: '2026-12-12T07:00:00Z',
      startedAt: '2026-12-12T07:01:00Z',
      finishedAt: '2026-12-12T07:04:00Z',
      archivedAt: '2026-12-12T07:05:00Z',
      status: 'finished' as const,
      attempts: 1,
      agent: '99999999-9999-4999-8999-999999999999',
      verdict: { word: 'APPROVE' as const, id: 107 },
      cost: {
        amount: 1.1,
        model: 'claude-opus-5-6',
        at: '2026-12-12T07:04:00Z',
        created: '2026-12-12T07:01:00Z',
      },
    };
    const damagedLine = '{"broken-json';
    // Seed a snapshot with costs for snapOnlyAgent and unpricedAgent.
    writeFileSync(
      join(t.paths.root, 'cost-snapshots.jsonl'),
      `${JSON.stringify(
        snap('2026-12-12T06:30:00Z', {
          [snapOnlyAgent]: [
            REVIEW_ROLES.g5.label,
            1.75,
            '2026-12-12T06:01:00Z',
          ],
          [unpricedAgent]: [
            REVIEW_ROLES.g5.label,
            0.25,
            '2026-12-12T06:11:00Z',
          ],
        }),
      )}\n`,
    );
    writeFileSync(
      join(t.paths.root, 'review-sessions.json'),
      `${JSON.stringify([liveRow, unarchivedRow, outOfWindowRow, snapOnlyRow, unpricedRow])}\n`,
    );
    const archivePath = join(
      t.paths.root,
      'review-sessions-archive-2026-12.jsonl',
    );
    writeFileSync(
      archivePath,
      [
        JSON.stringify(archivedRow),
        JSON.stringify(untouchedArchivedRow),
        damagedLine,
      ].join('\n') + '\n',
    );

    // Preview reports liveRow + archivedRow + snapOnlyRow without modifying files;
    // unarchivedRow, outOfWindowRow, unpricedRow, and untouchedArchivedRow are skipped.
    const preview = recoverTokens(deps, '2026-12-12', '2026-12-12', false);
    expect(preview.reviews).toBe(3);
    expect(
      readAllReviews(t.paths).find((row) => row.id === liveRow.id)?.cost,
    ).toBeUndefined();

    // Write backfills live, archived, and snapshot-fallback rows and clears costMissing.
    const written = recoverTokens(deps, '2026-12-12', '2026-12-12', true);
    expect(written.reviews).toBe(3);
    // Re-running is idempotent.
    const again = recoverTokens(deps, '2026-12-12', '2026-12-12', true);
    expect(again.reviews).toBeUndefined();

    const rows = readAllReviews(t.paths);
    const liveAfter = rows.find((row) => row.id === liveRow.id)!;
    const archivedAfter = readReviewArchive(t.paths).find(
      (row) => row.id === archivedRow.id,
    )!;
    const snapAfter = rows.find((row) => row.id === snapOnlyRow.id)!;
    expect(
      rows.find((row) => row.id === unarchivedRow.id)?.cost,
    ).toBeUndefined();
    expect(
      rows.find((row) => row.id === outOfWindowRow.id)?.cost,
    ).toBeUndefined();
    expect(rows.find((row) => row.id === unpricedRow.id)?.cost).toBeUndefined();
    // Claude Opus 5.5 (request helper default): 250k input ($1.00) + 50k output ($1.00) = $2.00.
    expect(liveAfter.cost).toEqual({
      amount: 2,
      model: 'claude-opus-5-6',
      at: '2026-12-12T04:49:00Z',
      created: '2026-12-12T04:46:00Z',
    });
    expect(liveAfter.costMissing).toBeUndefined();
    // Gemini 4 Neon: 1M input ($3.00) + 100k output ($1.50) = $4.50, marked estimated.
    expect(archivedAfter.cost).toEqual({
      amount: 4.5,
      model: 'gemini-4-neon',
      at: '2026-12-12T05:04:00Z',
      created: '2026-12-12T05:00:00Z',
      estimated: true,
    });
    expect(snapAfter.cost).toEqual({
      amount: 1.75,
      model: 'claude-sonnet-5-5',
      at: '2026-12-12T06:04:00Z',
      created: '2026-12-12T06:01:00Z',
    });

    // Untouched archived row and damaged line stay intact verbatim.
    const archiveLines = readFileSync(archivePath, 'utf8')
      .trimEnd()
      .split('\n');
    expect(archiveLines[1]).toBe(JSON.stringify(untouchedArchivedRow));
    expect(archiveLines[2]).toBe(damagedLine);

    // Day report keeps runtime/Claude dollars in `total` (2.00 + 1.75 + 0.25 + 1.10 = 5.10)
    // and Antigravity's transcript estimate ($4.50) in `estimated`, with no double counting.
    const report = dayReport(costSnapshots(t.paths), stateWith(), '2026-12-12');
    expect(report.total).toBeCloseTo(5.1, 6);
    expect(report.estimated).toBeCloseTo(4.5, 6);

    // Sweep still accepts updated rows cleanly (only the seeded damaged line warns).
    const warnings: string[] = [];
    const verdict = sweepReviews(
      new Set([t.paths.root]),
      new Set([PRODUCT_REPO.toLowerCase()]),
      (line) => warnings.push(line),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('line 3');
    expect(verdict(`review-${liveRow.id}`)).toBe('verified');
    expect(verdict(`review-${archivedRow.id}`)).toBe('verified');
    expect(verdict(`review-${untouchedArchivedRow.id}`)).toBe('verified');
  });

  test('recoverTokens and reviewCostReport price gpt-6.2-astra review transcripts without unpriced-model', () => {
    const t = setup();
    const astraAgent = 'aaaaaaaa-1111-4111-8111-111111111111';
    const astraThread = 'aaaaaaaa-2222-4222-8222-222222222222';
    const head = 'a'.repeat(40);
    writeFileSync(
      join(t.dirs.agentsDir, 'wt', `${astraAgent}.json`),
      JSON.stringify({
        id: astraAgent,
        provider: 'codex',
        config: { model: 'gpt-6.2-astra' },
        labels: { team: PROJECT.team, role: REVIEW_ROLES.g5.label },
        createdAt: '2026-12-12T06:10:00Z',
        lastActivityAt: '2026-12-12T06:15:00Z',
        persistence: { sessionId: astraThread },
      }),
    );
    const rolloutDir = join(t.dirs.codexSessionsDir, '2026', '12', '12');
    mkdirSync(rolloutDir, { recursive: true });
    writeFileSync(
      join(rolloutDir, `rollout-2026-12-12T06-10-00-${astraThread}.jsonl`),
      [
        JSON.stringify({
          timestamp: '2026-12-12T06:10:00Z',
          type: 'turn_context',
          payload: { model: 'gpt-6.2-astra' },
        }),
        JSON.stringify({
          timestamp: '2026-12-12T06:11:00Z',
          type: 'token_usage_record',
          payload: {
            response_id: 'astra-rec-1',
            usage: {
              input_tokens: 100_000,
              cached_input_tokens: 20_000,
              cache_write_input_tokens: 10_000,
              output_tokens: 10_000,
            },
          },
        }),
      ].join('\n') + '\n',
    );
    const astraRow = {
      id: 'aaaaaaaa-3333-4333-8333-333333333333',
      repo: PRODUCT_REPO,
      number: 70,
      reviewer: 'g5' as const,
      proofPlan: false,
      head,
      requestedAt: '2026-12-12T06:09:00Z',
      startedAt: '2026-12-12T06:10:00Z',
      finishedAt: '2026-12-12T06:14:00Z',
      archivedAt: '2026-12-12T06:15:00Z',
      status: 'finished' as const,
      attempts: 1,
      agent: astraAgent,
      tier: { tier: 2 as const, reasons: ['changed files'], head },
      verdict: { word: 'APPROVE' as const, id: 108 },
      costMissing: 'unpriced-model',
    };
    writeFileSync(
      join(t.paths.root, 'review-sessions.json'),
      `${JSON.stringify([astraRow])}\n`,
    );

    const preview = recoverTokens(t.deps, '2026-12-12', '2026-12-12', false);
    expect(preview).toEqual({ sessions: 1, sessionDays: 1, reviews: 1 });

    const written = recoverTokens(t.deps, '2026-12-12', '2026-12-12', true);
    expect(written).toEqual({ sessions: 1, sessionDays: 1, reviews: 1 });

    const after = readAllReviews(t.paths).find(
      (row) => row.id === astraRow.id,
    )!;
    expect(after.costMissing).toBeUndefined();
    expect(after.cost).toEqual({
      amount: 1.068,
      model: 'gpt-6.2-astra',
      at: '2026-12-12T06:14:00Z',
      created: '2026-12-12T06:10:00Z',
      estimated: true,
    });

    const state = stateWith(
      JSON.stringify({
        v: 1,
        ts: '2026-12-12T07:00:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:70',
        state: 'landed',
        fields: {
          landed_at: '2026-12-12T07:00:00Z',
          reviewTier: { tier: 2, reasons: ['changed files'], head },
        },
      }),
    );
    const report = reviewCostReport(
      t.paths,
      state,
      '2026-12-12',
      '2026-12-12',
      t.dirs,
    );
    expect(report).toContain('| 2026-12-12 | $1.07 | 1 | $1.07 |');
    expect(report).toContain('| 2 standard | 1 | 0 | 1 | $1.07 | 1 | $1.07 |');
  });
});
