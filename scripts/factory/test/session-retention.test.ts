// The session retention pass (session-retention.ts) over the standalone
// runtime's real session store, over the Paseo runtime's real argument lists
// with a stand-in for the `paseo` command, and as the workspace-sweep job runs
// it (workspace-sweep/session-retention.sh).
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { openPullsRest } from '../github-reads.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';
import { realRunner, type RunResult, type Runner } from '../runner.ts';
import { createPaseoRuntime, paseoDeleteArgs } from '../runtime/paseo.ts';
import { RuntimeError } from '../runtime/runtime.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import {
  addSessionNames,
  sessionRetention,
  type SessionRetentionDeps,
} from '../session-retention.ts';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const OLD = new Date('2026-10-01T12:00:00.000Z');
const TEAM = 'crew';
/** The example project's factory repository (`factory.repo`). */
const FACTORY_REPO = 'acme/crewmill';

/** An open pull request as GitHub lists it, from `repo` (a fork when not the factory's). */
const listedPull = (number: number, body: string, repo = FACTORY_REPO) => ({
  number,
  title: `Pull request ${number}`,
  head: {
    sha: 'a'.repeat(40),
    ref: `backend-a/issue-${number}-x`,
    repo: { full_name: repo },
  },
  base: { ref: 'main', repo: { full_name: FACTORY_REPO, private: false } },
  draft: false,
  updated_at: '2026-10-01T12:00:00Z',
  labels: [],
  body,
});

/** A `gh` runner that lists these open pull requests of the factory repository. */
const ghListing = (pulls: unknown[], calls: string[][] = []): Runner => {
  return (command, args) => {
    calls.push([command, ...args]);
    return command === 'gh' && args[0] === 'api'
      ? { code: 0, stdout: JSON.stringify(pulls), stderr: '' }
      : { code: 1, stdout: '', stderr: 'unexpected command' };
  };
};

const entry = {
  provider: 'claude',
  model: 'claude-opus-5-5',
  thinking: 'high',
  mode: 'auto',
};

function setup() {
  const root = realpathSync(testTempDir('session-retention-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  const factory = join(root, 'factory');
  const sibling = join(root, 'sibling');
  for (const folder of [home, work, factory, sibling]) mkdirSync(folder);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
    CLAUDECODE: '1',
  };
  let clock = OLD;
  const runtime = createStandaloneRuntime({
    home,
    run: realRunner,
    env,
    now: () => clock,
  });
  const store = createSessionStore({ home, env });

  /** A session of `team` started (and, unless `live`, archived) at `at`. */
  const session = (
    options: {
      at?: Date;
      team?: string | null;
      role?: string;
      live?: boolean;
      folder?: string;
      keepWorkspace?: boolean;
    } = {},
  ) => {
    clock = options.at ?? OLD;
    const labels: Record<string, string> = {
      role: options.role ?? 'backend-a',
    };
    if (options.team !== null) labels.team = options.team ?? TEAM;
    const id = runtime.start({
      role: options.role ?? 'backend-a',
      entry,
      workspace: options.folder ? { folder: options.folder } : work,
      labels,
      prompt: 'work',
    }).id!;
    if (!options.live)
      runtime.archive(id, options.keepWorkspace ? { keepWorkspace: true } : {});
    clock = NOW;
    return id;
  };

  // The lead, live in a workspace of its own.
  const lead = session({ at: NOW, role: 'lead', live: true, folder: work });
  const writeState = (folder: string, subjects: Record<string, unknown>) =>
    writeFileSync(
      join(folder, 'state.json'),
      JSON.stringify({ v: 1, subjects }),
    );
  writeState(factory, {});

  const lines: string[] = [];
  const deps = (
    overrides: Partial<SessionRetentionDeps> = {},
  ): SessionRetentionDeps => ({
    mode: 'on',
    runtime,
    team: TEAM,
    days: 30,
    homes: [factory, sibling],
    factoryPulls: () => [],
    roster: () => ({ lead }),
    now: () => NOW,
    out: (line) => lines.push(line),
    ...overrides,
  });
  const kept = (id: string) => store.exists(id);
  return {
    root,
    home,
    factory,
    sibling,
    runtime,
    store,
    lead,
    session,
    writeState,
    deps,
    lines,
    kept,
  };
}

describe('the session retention pass', () => {
  test('an old archived session that nothing names is deleted with its history when on, and only listed when dry', () => {
    const t = setup();
    const old = t.session();
    expect(t.kept(old)).toBe(true);

    const dry = sessionRetention(t.deps({ mode: 'dry' }));
    expect(dry).toEqual({ due: [old], deleted: [] });
    expect(t.kept(old)).toBe(true);
    expect(t.lines).toContain(
      `session-retention dry: would delete ${old} (backend-a, archived 2026-10-01)`,
    );

    const on = sessionRetention(t.deps());
    expect(on).toEqual({ due: [old], deleted: [old] });
    expect(t.kept(old)).toBe(false);
    expect(existsSync(t.store.folder(old))).toBe(false);
    expect(existsSync(t.store.logPath(old))).toBe(false);
    expect(() => t.runtime.inspect(old)).toThrow(
      expect.objectContaining({ reason: 'not-found' }),
    );
    expect(t.lines).toContain(
      `session-retention on: deleted ${old} (backend-a, archived 2026-10-01)`,
    );
    // The lead and its workspace are untouched.
    expect(t.kept(t.lead)).toBe(true);
    expect(sessionRetention(t.deps())).toEqual({ due: [], deleted: [] });
  });

  test('a released runner checkout without a workspace never blocks later deletions', () => {
    const t = setup();
    const released = t.session();
    t.store.update(released, (one) => ({
      ...one,
      released: { at: one.archivedAt!, reason: 'lost', acceptedLoss: true },
    }));
    const next = t.session();
    expect(sessionRetention(t.deps())).toEqual({
      due: [next],
      deleted: [next],
    });
    expect(t.kept(released)).toBe(true);
  });

  test('a session that a review row, a claim, a hand-off, an open pull request or a roster seat names is kept', () => {
    const t = setup();
    const reviewed = t.session({ role: 'reviewer' });
    const claimed = t.session();
    const handed = t.session();
    const owner = t.session();
    const otherProject = t.session();
    const seat = t.session({ role: 'backend-b' });
    const landedOwner = t.session();
    writeFileSync(
      join(t.factory, 'review-sessions.json'),
      JSON.stringify([{ id: crypto.randomUUID(), agent: reviewed }]),
    );
    writeFileSync(
      join(t.factory, 'seat-handoff.json'),
      JSON.stringify({
        seen: {},
        escalated: {},
        handed: { '12': { from: handed, kind: 'conflict' } },
      }),
    );
    t.writeState(t.factory, {
      'issue:7': {
        kind: 'issue',
        state: 'open',
        // A claim names its session by the first 8 characters of its ID.
        fields: { claimed_by: `backend-a:${claimed.slice(0, 8)}` },
      },
      'pr:8': { kind: 'pr', state: 'review', fields: { owner } },
      // A landed pull request's owner marker holds nothing.
      'pr:9': { kind: 'pr', state: 'landed', fields: { owner: landedOwner } },
    });
    // Another project's open pull request, which this project's seat opened.
    t.writeState(t.sibling, {
      'pr:3': {
        kind: 'pr',
        state: 'draft',
        fields: { owner: otherProject },
      },
    });

    const result = sessionRetention(
      t.deps({ roster: () => ({ lead: t.lead, 'backend-b': seat }) }),
    );
    expect(result).toEqual({ due: [landedOwner], deleted: [landedOwner] });
    for (const id of [reviewed, claimed, handed, owner, otherProject, seat])
      expect(t.kept(id)).toBe(true);
    expect(t.lines[0]).toMatch(/kept 6 still named/);
  });

  test("on an installation without the factory repository's project, an archived owner of an open factory pull request is kept", () => {
    const t = setup();
    // No project home holds the factory repository's pull requests: only
    // their read from GitHub names their owners (issue 291).
    const owner = t.session();
    const adopted = t.session({ role: 'backend-b' });
    const mentioned = t.session();
    const forkNamed = t.session();
    const calls: string[][] = [];
    const run = ghListing(
      [
        listedPull(
          5,
          `<!-- factory-owner: ${owner} -->\n<!-- factory-owner-role: backend-a -->\n<!-- factory-owner-project: p-0123456789ab -->\n\n## Proof plan\n\nSee ${mentioned}, which no marker names.`,
        ),
        // A draft stacked on another branch counts as well.
        {
          ...listedPull(6, `<!-- factory-owner: ${adopted} -->\r\n\r\nWork.`),
          base: { ref: 'backend-a/issue-5-x' },
          draft: true,
        },
        // Anyone can write a fork's body: its marker names nobody.
        listedPull(
          7,
          `<!-- factory-owner: ${forkNamed} -->`,
          'someone/crewmill',
        ),
      ],
      calls,
    );
    const result = sessionRetention(
      t.deps({ factoryPulls: () => openPullsRest(run, FACTORY_REPO) }),
    );
    expect([...result.deleted].sort()).toEqual([mentioned, forkNamed].sort());
    expect(t.kept(owner)).toBe(true);
    expect(t.kept(adopted)).toBe(true);
    expect(t.lines[0]).toMatch(/kept 2 still named/);
    // One read of every open pull request, whatever its base.
    expect(calls).toEqual([
      [
        'gh',
        'api',
        `repos/${FACTORY_REPO}/pulls?state=open&sort=created&direction=asc&per_page=100&page=1`,
      ],
    ]);
  });

  test('a live, recent or unarchived session is never touched, nor one in an open workspace', () => {
    const t = setup();
    const live = t.session({ live: true });
    const recent = t.session({ at: new Date('2026-12-01T00:00:00.000Z') });
    const inWorkspace = t.session({
      folder: join(t.root, 'work'),
      keepWorkspace: true,
    });
    expect(sessionRetention(t.deps())).toEqual({ due: [], deleted: [] });
    for (const id of [live, recent, inWorkspace]) expect(t.kept(id)).toBe(true);
    expect(t.lines[0]).toMatch(
      /kept 0 still named, 1 in an open workspace, 1 recent, 2 not archived/,
    );
  });

  test('a session without the team label, or of another team, is never touched', () => {
    const t = setup();
    const unlabelled = t.session({ team: null });
    const other = t.session({ team: 'other-team' });
    expect(sessionRetention(t.deps())).toEqual({ due: [], deleted: [] });
    expect(t.kept(unlabelled)).toBe(true);
    expect(t.kept(other)).toBe(true);
  });

  test('a pass deletes at most its batch, oldest first', () => {
    const t = setup();
    const oldest = t.session({ at: new Date('2026-09-01T00:00:00.000Z') });
    const middle = t.session({ at: new Date('2026-09-02T00:00:00.000Z') });
    const newest = t.session({ at: new Date('2026-09-03T00:00:00.000Z') });
    expect(sessionRetention(t.deps({ batch: 2 }))).toEqual({
      due: [oldest, middle, newest],
      deleted: [oldest, middle],
    });
    expect(t.kept(newest)).toBe(true);
  });

  type Setup = ReturnType<typeof setup>;
  /** With only these workspaces listed, the runtime's sessions as they are. */
  const listing = (t: Setup, workspaces: { id?: string }[]) => ({
    ...t.runtime,
    workspace: { ...t.runtime.workspace, list: () => workspaces },
  });
  test.each<[string, (t: Setup) => Partial<SessionRetentionDeps>, RegExp]>([
    [
      'a state file that is not JSON',
      (t) => (writeFileSync(join(t.sibling, 'state.json'), '{'), {}),
      /could not be read/,
    ],
    [
      'a missing state file of its own project',
      (t) => ({ homes: [join(t.root, 'nowhere')] }),
      /state\.json is missing/,
    ],
    [
      'a review table that is not a list',
      (t) => (writeFileSync(join(t.factory, 'review-sessions.json'), '{}'), {}),
      /holds no review rows/,
    ],
    [
      'a hand-off file that is not a record',
      (t) => (writeFileSync(join(t.factory, 'seat-handoff.json'), '[]'), {}),
      /holds no hand-off record/,
    ],
    [
      'no roster',
      () => ({ roster: () => null }),
      /the roster could not be read/,
    ],
    [
      'a session list without the lead',
      () => ({
        roster: () => ({ lead: '99999999-9999-4999-8999-999999999999' }),
      }),
      /does not hold the lead/,
    ],
    [
      'an empty workspace list',
      (t) => ({ runtime: listing(t, []) }),
      /the workspace list is empty/,
    ],
    [
      'a workspace without an ID',
      (t) => ({ runtime: listing(t, [{}]) }),
      /the workspace list has an unreadable entry/,
    ],
    [
      "a list of the factory repository's open pull requests that cannot be read",
      () => ({
        factoryPulls: () =>
          openPullsRest(
            () => ({ code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' }),
            FACTORY_REPO,
          ),
      }),
      /the factory repository's open pull requests could not be read \(.*HTTP 502/,
    ],
    [
      "a list of the factory repository's open pull requests that is not a list",
      () => ({
        factoryPulls: () =>
          openPullsRest(
            ghListing({ message: 'Not Found' } as never),
            FACTORY_REPO,
          ),
      }),
      /the factory repository's open pull requests could not be read/,
    ],
    [
      "an entry of the factory repository's open pull requests without a body",
      () => ({ factoryPulls: () => [{}] as never }),
      /the factory repository's open pull requests have an unreadable entry/,
    ],
    [
      'a retention under the 14-day floor',
      () => ({ days: 13 }),
      /not a whole number of days from 14/,
    ],
  ])(
    'unreadable evidence (%s) stops the pass before it deletes anything',
    (_, prepare, reason) => {
      const t = setup();
      const old = t.session();
      const result = sessionRetention(t.deps(prepare(t)));
      expect(result).toEqual({
        refused: expect.stringMatching(reason),
        due: [],
        deleted: [],
      });
      expect(t.kept(old)).toBe(true);
    },
  );

  test('the standalone runtime refuses to delete a session that is not archived', () => {
    const t = setup();
    const live = t.session({ live: true });
    expect(() => t.runtime.delete(live)).toThrow(/only an archived session/);
    expect(t.kept(live)).toBe(true);
  });
});

describe('the session retention pass on Paseo', () => {
  const lead = '11111111-1111-4111-8111-111111111111';
  const old = '22222222-2222-4222-8222-222222222222';
  const resumed = '33333333-3333-4333-8333-333333333333';
  const archived = { status: 'closed', archivedAt: '2026-10-01T00:00:00.000Z' };
  const listing = [
    { id: lead, status: 'idle', labels: { team: TEAM, role: 'lead' } },
    { id: old, ...archived, labels: { team: TEAM, role: 'backend-a' } },
    { id: resumed, ...archived, labels: { team: TEAM, role: 'backend-b' } },
  ];
  const ok = (body: unknown): RunResult => ({
    code: 0,
    stdout: JSON.stringify(body),
    stderr: '',
  });

  function paseo(answers: {
    inspect: Record<string, unknown>;
    deleteFails?: boolean;
  }) {
    const calls: string[][] = [];
    const run: Runner = (command, args) => {
      expect(command).toBe('paseo');
      calls.push(args);
      if (args[0] === 'ls') return ok(listing);
      if (args[0] === 'workspace')
        return ok([{ workspaceId: 'wks_1', cwd: '/x' }]);
      if (args[0] === 'inspect') return ok(answers.inspect[args[1]!]);
      if (args[0] === 'delete' && answers.deleteFails)
        return { code: 1, stdout: '', stderr: 'the daemon went away\n' };
      if (args[0] === 'delete' && args[1] === old) return ok({});
      return {
        code: 1,
        stdout: '',
        stderr: JSON.stringify({
          error: { code: 'AGENT_NOT_FOUND', message: 'No agent found' },
        }),
      };
    };
    return { runtime: createPaseoRuntime(run), calls };
  }

  test('it lists every session with the archived ones, inspects each due one again and deletes it by its whole ID', () => {
    const factory = testTempDir('session-retention-paseo-');
    writeFileSync(
      join(factory, 'state.json'),
      JSON.stringify({ subjects: {} }),
    );
    const { runtime, calls } = paseo({
      inspect: {
        [old]: { Id: old, Status: 'closed', Archived: true },
        // Taken up again since the listing: kept.
        [resumed]: { Id: resumed, Status: 'running', Archived: false },
      },
    });
    const lines: string[] = [];
    const result = sessionRetention({
      mode: 'on',
      runtime,
      team: TEAM,
      days: 30,
      homes: [factory],
      factoryPulls: () => [],
      roster: () => ({ lead }),
      now: () => NOW,
      out: (line) => lines.push(line),
    });
    expect(result).toEqual({ due: [old, resumed], deleted: [old] });
    expect(calls).toContainEqual(['ls', '--global', '--all', '--json']);
    expect(calls).toContainEqual(['delete', old, '--json']);
    expect(
      calls.some((args) => args[0] === 'delete' && args[1] === resumed),
    ).toBe(false);
    expect(lines).toContain(
      `session-retention on: kept ${resumed} (backend-b, archived 2026-10-01): it is no longer archived, or it runs`,
    );
  });

  test('a delete that fails stops the pass, which says why', () => {
    const factory = testTempDir('session-retention-paseo-');
    writeFileSync(
      join(factory, 'state.json'),
      JSON.stringify({ subjects: {} }),
    );
    const { runtime, calls } = paseo({
      inspect: {
        [old]: { Id: old, Status: 'closed', Archived: true },
        [resumed]: { Id: resumed, Status: 'closed', Archived: true },
      },
      deleteFails: true,
    });
    const lines: string[] = [];
    const result = sessionRetention({
      mode: 'on',
      runtime,
      team: TEAM,
      days: 30,
      homes: [factory],
      factoryPulls: () => [],
      roster: () => ({ lead }),
      now: () => NOW,
      out: (line) => lines.push(line),
    });
    expect(result).toMatchObject({
      due: [old, resumed],
      deleted: [],
      failed: expect.stringContaining('daemon went away'),
    });
    // The first failure ends the pass: the second session is not tried.
    expect(calls.filter((args) => args[0] === 'delete')).toEqual([
      ['delete', old, '--json'],
    ]);
    expect(lines.at(-1)).toMatch(/^session-retention on: stopped at /);
  });

  test('a delete Paseo answers with no such session is not-found, and a prefix is never passed', () => {
    const { runtime } = paseo({ inspect: {} });
    expect(() => runtime.delete(resumed)).toThrow(
      expect.objectContaining({ reason: 'not-found' }),
    );
    expect(() => paseoDeleteArgs('2222')).toThrow(RuntimeError);
    expect(paseoDeleteArgs(old)).toEqual(['delete', old, '--json']);
  });
});

test('session names are read at any depth, as whole IDs or 8-character prefixes, never inside a longer hex run', () => {
  const names = new Set<string>();
  addSessionNames(
    {
      owner: '0a1b2c3d-0000-4000-8000-000000000000',
      by: ['backend-a:deadbeef'],
      sha: 'cafebabe'.repeat(5),
      deep: { [`key ${'feedface'}`]: 1 },
    },
    names,
  );
  expect([...names].sort()).toEqual(['0a1b2c3d', 'deadbeef', 'feedface']);
});

describe("the workspace-sweep job's retention step", () => {
  const script = join(
    import.meta.dirname,
    '../workspace-sweep/session-retention.sh',
  );
  const lead = '44444444-4444-4444-8444-444444444444';
  const due = '55555555-5555-4555-8555-555555555555';

  /** A project home with its state and roster, and a checkout with its team. */
  const project = (root: string, home: string, team: string) => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'state.json'), JSON.stringify({ subjects: {} }));
    writeFileSync(
      join(home, 'roster.md'),
      [
        '## Roster',
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        `| Lead | ${lead} | Claude |`,
      ].join('\n'),
    );
    const yaml = defaultProjectYaml().replace(
      '\n  team: shop\n',
      `\n  team: ${team}\n`,
    );
    return projectFixture(join(root, `checkout-${team}`), yaml);
  };

  /**
   * A stand-in `paseo` that lists one old archived session of each team and
   * logs its calls, and a stand-in `gh` that lists the factory repository's
   * open pull requests from `gh-pulls.json` (none at first), or fails while
   * `gh.fail` is there.
   */
  const paseo = (root: string, teams: string[]) => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const log = join(root, 'paseo.log');
    const ghLog = join(root, 'gh.log');
    const pulls = join(root, 'gh-pulls.json');
    writeFileSync(pulls, '[]');
    standIn(
      join(bin, 'gh'),
      [
        '#!/bin/sh',
        `echo "$*" >> '${ghLog}'`,
        `if [ -f '${join(root, 'gh.fail')}' ]; then echo 'HTTP 502: Bad Gateway' >&2; exit 1; fi`,
        'case "$*" in',
        `  'api repos/${FACTORY_REPO}/pulls?'*) cat '${pulls}' ;;`,
        '  *) exit 1 ;;',
        'esac',
      ].join('\n'),
    );
    const listing = JSON.stringify([
      { id: lead, status: 'idle', labels: { team: teams[0] } },
      ...teams.map((team, index) => ({
        id: due.replace(/^5/, String(index + 5)),
        status: 'closed',
        archivedAt: '2026-01-01T00:00:00.000Z',
        labels: { team, role: 'backend-a' },
      })),
    ]);
    standIn(
      join(bin, 'paseo'),
      [
        '#!/bin/sh',
        `echo "$*" >> '${log}'`,
        'case "$1" in',
        `  ls) printf '%s' '${listing}' ;;`,
        `  workspace) printf '%s' '[{"workspaceId":"wks_1","cwd":"/x"}]' ;;`,
        `  inspect) printf '{"Id":"%s","Status":"closed","Archived":true}' "$2" ;;`,
        '  delete) ;;',
        '  *) exit 1 ;;',
        'esac',
      ].join('\n'),
    );
    return { bin, log, ghLog, pulls };
  };

  const run = (env: NodeJS.ProcessEnv) =>
    spawnSync('bash', [script], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        VITEST: '1',
        ...env,
      },
    });
  const calls = (log: string) =>
    existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];

  /** One project's installation, and a run of the step in it with a mode. */
  const single = () => {
    const root = realpathSync(testTempDir('session-retention-job-'));
    const home = join(root, 'home');
    const checkout = project(root, home, 'shop');
    const { bin, log, ghLog, pulls } = paseo(root, ['shop']);
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      FACTORY_HOME: home,
      FACTORY_PRODUCT_DIR: checkout,
    };
    const deletes = () =>
      calls(log).filter((line) => line.startsWith('delete'));
    return {
      root,
      home,
      deletes,
      log,
      ghLog,
      pulls,
      step: (mode?: string, caller: NodeJS.ProcessEnv = {}) =>
        run({
          ...env,
          ...caller,
          ...(mode ? { FACTORY_SESSION_RETENTION: mode } : {}),
        }),
    };
  };

  test('off, as by default, it starts nothing', () => {
    const t = single();
    expect(t.step()).toMatchObject({ status: 0, stdout: '' });
    expect(t.step('off')).toMatchObject({ status: 0, stdout: '' });
    expect(calls(t.log)).toEqual([]);
  });

  test('an unknown mode is refused', () => {
    const t = single();
    expect(t.step('yes')).toMatchObject({
      status: 2,
      stderr: expect.stringContaining(
        'FACTORY_SESSION_RETENTION is off, dry or on',
      ),
    });
    expect(calls(t.log)).toEqual([]);
  });

  test('dry lists the old archived session and deletes nothing', () => {
    const t = single();
    const dry = t.step('dry');
    expect([dry.status, dry.stderr]).toEqual([0, '']);
    expect(dry.stdout).toContain(
      `session-retention dry: would delete ${due} (backend-a, archived 2026-01-01)`,
    );
    expect(t.deletes()).toEqual([]);
  });

  test('on from a builder session is refused, deleting nothing', () => {
    const t = single();
    const builder = t.step('on', {
      PASEO_AGENT_ID: '77777777-7777-4777-8777-777777777777',
      FACTORY_AGENT_ROLE: 'backend-a',
    });
    expect(builder).toMatchObject({
      status: 2,
      stderr: expect.stringContaining(
        'session-retention on runs from its job, the owner shell or the current lead session',
      ),
    });
    expect(calls(t.log)).toEqual([]);
  });

  test('on from a role with no session ID is refused, deleting nothing', () => {
    const t = single();
    expect(t.step('on', { FACTORY_AGENT_ROLE: 'backend-a' })).toMatchObject({
      status: 2,
      stderr: expect.stringContaining(
        'session-retention on runs from its job, the owner shell or the current lead session',
      ),
    });
    expect(calls(t.log)).toEqual([]);
  });

  test("on from the current lead's session deletes", () => {
    const t = single();
    const on = t.step('on', {
      PASEO_AGENT_ID: lead,
      FACTORY_AGENT_ROLE: 'lead',
    });
    expect([on.status, on.stderr]).toEqual([0, '']);
    expect(t.deletes()).toEqual([`delete ${due} --json`]);
  });

  test("on an installation without the factory repository's project, an open factory pull request keeps its archived owner, and an unreadable list stops the pass", () => {
    const t = single();
    writeFileSync(
      t.pulls,
      JSON.stringify([
        listedPull(12, `<!-- factory-owner: ${due} -->\n\nWork.`),
      ]),
    );
    const kept = t.step('on');
    expect([kept.status, kept.stderr]).toEqual([0, '']);
    expect(kept.stdout).toMatch(/0 archived sessions .* kept 1 still named/);
    expect(t.deletes()).toEqual([]);
    // One read a pass, of the factory repository's open pull requests.
    expect(calls(t.ghLog)).toEqual([
      `api repos/${FACTORY_REPO}/pulls?state=open&sort=created&direction=asc&per_page=100&page=1`,
    ]);

    writeFileSync(join(t.root, 'gh.fail'), '');
    const stopped = t.step('on');
    expect(stopped.status).toBe(1);
    expect(stopped.stdout).toMatch(
      /session-retention on: stopped, the factory repository's open pull requests could not be read \(.*HTTP 502: Bad Gateway\); nothing deleted/,
    );
    expect(t.deletes()).toEqual([]);

    // Once the pull request is gone and the list reads, its owner goes.
    rmSync(join(t.root, 'gh.fail'));
    writeFileSync(t.pulls, '[]');
    expect(t.step('on').status).toBe(0);
    expect(t.deletes()).toEqual([`delete ${due} --json`]);
  });

  test('a project registry that cannot be read stops the pass', () => {
    const t = single();
    writeFileSync(join(t.home, 'projects.json'), '{');
    // A project's own run, as the fan-out starts it: the factory refuses the
    // registry before the pass, and nothing is listed or deleted.
    const dry = t.step('dry', { FACTORY_PROJECT_ID: 'shop' });
    expect(dry.status).not.toBe(0);
    expect(dry.stdout + dry.stderr).toMatch(
      /projects\.json is not valid JSON|the project registry could not be read/,
    );
    expect(calls(t.log)).toEqual([]);
  });

  test('on deletes it by its whole ID, unless session-retention.off is in the factory home', () => {
    const t = single();
    writeFileSync(join(t.home, 'session-retention.off'), '');
    expect(t.step('on').stdout).toContain(
      'session-retention.off is in the factory home; skipped',
    );
    expect(t.deletes()).toEqual([]);
    rmSync(join(t.home, 'session-retention.off'));
    const on = t.step('on');
    expect([on.status, on.stderr]).toEqual([0, '']);
    expect(on.stdout).toContain(`session-retention on: deleted ${due}`);
    expect(t.deletes()).toEqual([`delete ${due} --json`]);
  });

  test("in an installation with several projects it runs once for each, on each one's own team", () => {
    const root = realpathSync(testTempDir('session-retention-projects-'));
    const shop = project(root, root, 'shop');
    const mart = project(root, join(root, 'projects/mart'), 'mart');
    writeFileSync(
      join(root, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          { id: 'shop', repo: 'acme/shop', home: '.', enabled: true },
          {
            id: 'mart',
            repo: 'acme/mart',
            home: 'projects/mart',
            enabled: true,
          },
        ],
      }),
    );
    // projectEnv sets each project's checkout to <home>/product.
    symlinkSync(shop, join(root, 'product'));
    symlinkSync(mart, join(root, 'projects/mart/product'));
    const { bin, log } = paseo(root, ['shop', 'mart']);
    const result = run({
      PATH: `${bin}:${process.env.PATH}`,
      FACTORY_HOME: root,
      FACTORY_SESSION_RETENTION: 'dry',
    });
    expect([result.status, result.stderr]).toEqual([0, '']);
    expect(result.stdout).toContain(
      `would delete ${due} (backend-a, archived 2026-01-01)`,
    );
    expect(result.stdout).toMatch(/\[shop\] .*team shop past 30 days/);
    expect(result.stdout).toMatch(/\[mart\] .*team mart past 30 days/);
    expect(result.stdout).toContain(
      `would delete ${due.replace(/^5/, '6')} (backend-a, archived 2026-01-01)`,
    );
    expect(calls(log).filter((line) => line.startsWith('ls'))).toHaveLength(2);
  });
});

describe('the workspace-sweep tick', () => {
  const tick = join(import.meta.dirname, '../workspace-sweep/tick.sh');

  test.each([
    ['the sweep passes and the retention step fails', 0, 1, 1],
    ['the sweep fails and the retention step passes', 3, 0, 3],
    ['both fail: the sweep’s status', 3, 1, 3],
    ['both pass', 0, 0, 0],
  ])('%s', (_, sweep, retention, status) => {
    const root = realpathSync(testTempDir('session-retention-tick-'));
    const home = join(root, 'home');
    mkdirSync(home);
    const checkout = projectFixture(join(home, 'product'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    // The two factory commands answer with the case's statuses; every other
    // node run (loading the project) is the real one.
    standIn(
      join(bin, 'node'),
      [
        '#!/bin/sh',
        'case "$*" in',
        `  *"factory.ts workspace-sweep"*) echo sweep; exit ${sweep} ;;`,
        `  *"factory.ts session-retention"*) echo retention; exit ${retention} ;;`,
        'esac',
        `exec '${process.execPath}' "$@"`,
      ].join('\n'),
    );
    const result = spawnSync('bash', [tick], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        VITEST: '1',
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: checkout,
        FACTORY_SESSION_RETENTION: 'dry',
      },
    });
    expect([result.status, result.stdout]).toEqual([
      status,
      'sweep\nretention\n',
    ]);
  });
});
