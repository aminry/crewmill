// The task runner's builder sessions on the standalone runtime (step D5 of
// docs/plans/easy-setup-and-runtimes.md): the recycle job starts, caps,
// refuses duplicates of and recycles builder sessions through a real
// standalone runtime in a temporary installation home, with worktrees added
// by real git from a real checkout, as it does through Paseo
// (task-runner.test.ts). GitHub answers from a fixture; no turn runs.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { scriptedCloud } from './scripted-cloud.ts';
import { BUILDERS } from '../builders.ts';
import type { Entry, Routes } from '../capacity.ts';
import { heldWorkspaces } from '../workspace-holds.ts';
import { appendLines, factoryPaths } from '../log.ts';
import { PRODUCT_REPO, PROJECT } from '../project.ts';
import { recycle, sessionSpec, type Deps } from '../recycle.ts';
import { BEGIN, END, ROW } from '../roster.ts';
import { realRunner, type RunResult, type Runner } from '../runner.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { worktreeRoot } from '../runtime/standalone/workspaces.ts';
import {
  RuntimeError,
  type AgentRuntime,
  type RuntimeSession,
} from '../runtime/runtime.ts';
import { saveSeatState } from '../seat-state.ts';
import { current } from '../state.ts';
import { slotPrompt } from '../task-runner.ts';
import { run as taskCommand } from '../task-main.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { fixtureGit } from './project-fixture.ts';

const NOW = '2026-12-10T10:00:00.000Z';
/** The roster's lead, unless a test seats one of the runtime's sessions. */
const LEAD = '9cf01db2-b5de-49f5-8044-3d6fb5e0b665';
const SONNET: Entry = {
  provider: 'claude',
  model: 'claude-sonnet-5-5',
  thinking: 'high',
  mode: 'auto',
};
const ONE_ENTRY: Routes = Object.fromEntries(
  BUILDERS.map((role) => [role, [SONNET]]),
);

interface Issue {
  id: number;
  state?: 'open' | 'closed';
  role?: string;
}

interface Options {
  issues?: Issue[];
  /** The builder session cap; 3 by default. */
  maxBuilderSessions?: number;
  /** Starts under 30 minutes ago, so a test sees only the slots it is about. */
  cooldowns?: readonly string[];
  /** Roster rows: slot to session ID. */
  rows?: Record<string, string>;
}

function git(cwd: string, ...args: string[]) {
  return fixtureGit(cwd, ...args);
}

/** A checkout with an `origin/main` to branch builders' worktrees from. */
function checkoutWithOrigin(): string {
  const origin = testTempDir('sa-origin-');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const checkout = testTempDir('sa-checkout-');
  execFileSync('git', ['clone', '-q', origin, checkout], { stdio: 'ignore' });
  writeFileSync(join(checkout, 'README.md'), 'scratch\n');
  git(checkout, 'add', 'README.md');
  git(checkout, 'commit', '-q', '-m', 'first');
  git(checkout, 'push', '-q', 'origin', 'HEAD:main');
  git(checkout, 'fetch', '-q', 'origin');
  return realpathSync(checkout);
}

function setup(options: Options = {}) {
  const home = testTempDir('sa-builders-');
  const paths = factoryPaths({ FACTORY_HOME: home });
  const program = testTempDir('sa-program-');
  mkdirSync(join(program, 'handover'));
  const checkout = checkoutWithOrigin();
  const writeRoster = (rows: Record<string, string>, lead = LEAD) =>
    writeFileSync(
      join(home, 'roster.md'),
      [
        '## Roster',
        BEGIN,
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        `| Lead | ${lead} | Claude |`,
        ...Object.entries(rows).map(
          ([slot, id]) => `| ${ROW[slot]} | ${id} | Claude |`,
        ),
        END,
        '',
      ].join('\n'),
    );
  writeRoster(options.rows ?? {});
  saveSeatState(home, []);
  // An earlier tick saw every slot startable ten minutes ago.
  writeFileSync(
    join(home, 'recycle-seen.json'),
    JSON.stringify(
      Object.fromEntries(
        BUILDERS.map((slot) => [
          slot,
          { since: '2026-12-10T09:50:00Z', seen: '2026-12-10T09:50:00Z' },
        ]),
      ),
    ),
  );
  if (options.cooldowns)
    writeFileSync(
      join(home, 'recycle-last.json'),
      JSON.stringify(
        Object.fromEntries(options.cooldowns.map((slot) => [slot, NOW])),
      ),
    );
  const issues = options.issues ?? [];
  const calls: string[][] = [];
  const run: Runner = (command, args, runOptions) => {
    calls.push([command, ...args]);
    const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
    // Git is real: the runtime adds and removes worktrees with it.
    if (command === 'git') return realRunner(command, args, runOptions);
    if (command === process.execPath) return ok('roster rewritten');
    if (command === 'ps')
      return ok(
        args[0]!.includes('E')
          ? `${process.pid} node factory recycle PATH=/bin`
          : `  ${process.pid}  1 node factory recycle`,
      );
    if (command === 'gh' && args[0] === 'api') {
      const path = args[1] === '--method' ? (args[3] ?? '') : (args[1] ?? '');
      if (args[1] === '--method') return ok('{}');
      if (path.includes('/pulls?')) return ok('[]');
      if (/\/comments\?/.test(path)) return ok('[]');
      if (/\/dependencies\/blocked_by\?/.test(path)) return ok('[]');
      const id = new RegExp(`^repos/${PRODUCT_REPO}/issues/([1-9]\\d*)$`).exec(
        path,
      )?.[1];
      const issue = issues.find((one) => String(one.id) === id);
      if (issue)
        return ok(
          JSON.stringify({
            number: issue.id,
            title: `Item ${issue.id}`,
            state: issue.state ?? 'open',
            body: '',
            labels: [{ name: `role:${issue.role ?? 'backend'}` }],
          }),
        );
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const runtime = createStandaloneRuntime({
    home,
    run,
    now: () => new Date(NOW),
  });
  // What a collector saw of the issues, in the log `crewmill-task` reads too.
  appendLines(paths, issues.map(issueLine('2026-12-10T08:00:00Z')));
  const state = current(paths);
  const out: string[] = [];
  const deps: Deps = {
    paths,
    run,
    runtime,
    now: () => new Date(NOW),
    mode: 'on',
    program,
    roots: [worktreeRoot(home), checkout],
    scratch: join(program, 'scratch-root'),
    checkout,
    routes: ONE_ENTRY,
    roster: { command: process.execPath, args: ['roster', '--write'] },
    maxBuilderSessions: options.maxBuilderSessions ?? 3,
    out: (line) => out.push(line),
  };
  const sessions = createSessionStore({ home, now: () => new Date(NOW) });
  return {
    deps,
    state,
    calls,
    out,
    home,
    paths,
    checkout,
    program,
    runtime,
    sessions,
    writeRoster,
  };
}

type Setup = ReturnType<typeof setup>;

const text = (out: string[]) => out.join('\n');

/** The runtime's live sessions of a slot. */
const slotSessions = (runtime: AgentRuntime, slot: string) =>
  runtime.list().filter((one) => one.labels?.role === slot);

/** Start a builder session for an issue as the task runner does, on a worktree of its own. */
function builder(
  t: Setup,
  slot: string,
  issue: string,
  /** When the session starts; NOW by default. */
  at = NOW,
): string {
  const runtime = createStandaloneRuntime({
    home: t.home,
    run: t.deps.run,
    now: () => new Date(at),
  });
  const workspace = runtime.workspace.create({
    isolation: 'worktree',
    path: t.checkout,
    branch: `${slot}/issue-${issue}-${at.slice(11, 13)}`,
    base: 'origin/main',
    slug: `${slot}-${issue}`,
  });
  const spec = sessionSpec(
    slot,
    t.program,
    `${slot} #${issue}`,
    undefined,
    workspace.id!,
    undefined,
    SONNET,
    false,
    false,
    { issue },
  );
  const id = runtime.start(spec).id!;
  // Its first turn ran and ended: the session waits between turns.
  t.sessions.claim(id, 1);
  t.sessions.update(id, (record) => ({
    ...record,
    status: 'idle',
    turns: 1,
    provider: { ...record.provider, started: true },
  }));
  return id;
}

/** The session's first turn ran and ended at `at`: it waits between turns. */
function endFirstTurn(t: Setup, id: string, at: string) {
  const store = createSessionStore({ home: t.home, now: () => new Date(at) });
  store.claim(id, 1);
  store.update(id, (record) => ({
    ...record,
    status: 'idle',
    turns: 1,
    lastTurn: { n: 1, outcome: 'completed', endedAt: at, costUsd: 0 },
    provider: { ...record.provider, started: true },
    lastActivityAt: at,
  }));
}

/** Claim an issue as the session's own `crewmill-task claim` would. */
function claimAs(t: Setup, slot: string, id: string, issue: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = taskCommand(['claim', issue], {
    env: {
      FACTORY_HOME: t.home,
      FACTORY_AGENT_ROLE: slot,
      CREWMILL_SESSION_ID: id,
      VITEST: 'true',
    },
    paths: t.paths,
    now: () => new Date(NOW),
    runner: t.deps.run,
    runtime: t.runtime,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('the task runner on the standalone runtime', () => {
  test.each(['free', 'full', 'local only', 'invalid roles', 'siblings'])(
    'charges overflow only when fixed builder slots are full (%s)',
    (scenario) => {
      const full = scenario !== 'free';
      const localOnly = scenario === 'local only';
      const invalid = scenario === 'invalid roles';
      const t = setup({
        issues: [{ id: 4100 }],
        cooldowns: BUILDERS.filter(
          (slot) =>
            slot !== 'backend-a' &&
            !(scenario === 'siblings' && slot === 'backend-b'),
        ),
      });
      const cloud = scriptedCloud(Date.parse(NOW));
      cloud.pool.limits.machines = 2;
      t.deps.cloud = cloud.pool;
      writeFileSync(
        join(t.home, 'installation-settings.json'),
        JSON.stringify({
          version: 1,
          runtime: 'standalone',
          hosts: localOnly
            ? []
            : [
                {
                  name: 'fixed',
                  ssh: 'fixed',
                  maxTurns: 1,
                  roles: ['builder'],
                  providers: ['claude'],
                },
              ],
        }),
      );
      writeFileSync(
        join(t.home, 'runtime-roles.json'),
        invalid ? '{}' : JSON.stringify({ version: 1, maxTurns: 1 }),
      );
      if (full) {
        const list = t.runtime.list.bind(t.runtime);
        t.runtime.list = (options) => {
          const sessions = list(options);
          if (options) return sessions;
          return [
            ...sessions,
            ...['local', 'fixed'].map(
              (host) =>
                ({
                  id: 'other-' + host,
                  status: 'running' as const,
                  host,
                  labels: { team: 'elsewhere' },
                }) as RuntimeSession,
            ),
          ];
        };
      }
      recycle(t.deps, t.state);
      expect(cloud.resources.filter((x) => x.kind === 'machine')).toHaveLength(
        full && !invalid ? 1 : 0,
      );
      expect(slotSessions(t.runtime, 'backend-a')).toHaveLength(full ? 0 : 1);
    },
  );

  test('starts a builder for a ready issue in an installation with no session and no Paseo project', () => {
    const t = setup({
      issues: [{ id: 4100 }],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    const [started] = slotSessions(t.runtime, 'backend-a');
    expect(started).toMatchObject({
      status: 'running',
      labels: { team: PROJECT.team, role: 'backend-a', task: '4100' },
    });
    // A worktree of its own in the runtime's folder, on a new branch off origin/main.
    expect(started!.workspaceId).toMatch(/^ws-[0-9a-f]{12}$/);
    expect(
      started!.cwd!.startsWith(`${realpathSync(worktreeRoot(t.home))}/`),
    ).toBe(true);
    expect(git(started!.cwd!, 'rev-parse', '--abbrev-ref', 'HEAD')).toMatch(
      /^backend-a\/issue-4100-\d{8}-\d{4}$/,
    );
    // Paseo is never asked anything.
    expect(t.calls.filter(([command]) => command === 'paseo')).toEqual([]);
    expect(text(t.out)).toContain('started backend-a:');
    // Its first prompt is the slot's, in the standalone runtime's words.
    const prompt = t.sessions.inbox(started!.id)[0]!.message.text;
    expect(prompt).toContain('Your task is issue #4100.');
    expect(prompt).toContain(
      'Run `crewmill-task` and `crewmill` commands outside the sandbox',
    );
    expect(prompt).not.toContain('`paseo`');
    expect(prompt).not.toContain('Paseo');
  });

  test('the session it started claims its issue under its standalone session ID', () => {
    const t = setup({
      issues: [{ id: 4100 }],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    const [started] = slotSessions(t.runtime, 'backend-a');
    t.writeRoster({ 'backend-a': started!.id });
    const claimed = claimAs(t, 'backend-a', started!.id, '4100');
    expect(claimed).toMatchObject({ code: 0, err: '' });
    expect(claimed.out).toContain('issue:4100: claimed until');
    expect(current(t.paths).subjects['issue:4100']?.fields.claimed_by).toBe(
      `backend-a:${started!.id.replace(/-/g, '').slice(0, 8)}`,
    );
    // A session the runtime does not list cannot claim, whatever it says it is.
    const stranger = claimAs(
      t,
      'backend-a',
      'dddddddd-1111-4222-8333-444444444444',
      '4100',
    );
    expect(stranger.code).toBe(2);
    expect(stranger.err).toContain(
      'this session is not listed by the standalone runtime',
    );
  });

  test('counts standalone builder sessions against the builder session cap', () => {
    const t = setup({
      issues: [{ id: 4100 }, { id: 4101, role: 'frontend' }],
      maxBuilderSessions: 1,
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    const other = builder(t, 'frontend-a', '4099');
    t.sessions.update(other, (record) => ({ ...record, status: 'running' }));
    expect(recycle(t.deps, t.state)).not.toBe('failed');
    expect(slotSessions(t.runtime, 'backend-a')).toEqual([]);
    expect(text(t.out)).toContain(
      'not started: backend-a: 1 builder sessions run, the builder limit is 1 (maxBuilderSessions)',
    );
  });

  test('starts no second session for a slot whose standalone session is unarchived', () => {
    const t = setup({
      issues: [{ id: 4100 }, { id: 4101 }],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    const first = builder(t, 'backend-a', '4100');
    t.writeRoster({ 'backend-a': first });
    expect(claimAs(t, 'backend-a', first, '4100').code).toBe(0);
    expect(recycle(t.deps, current(t.paths))).not.toBe('failed');
    expect(slotSessions(t.runtime, 'backend-a').map(({ id }) => id)).toEqual([
      first,
    ]);
    expect(text(t.out)).not.toContain('started backend-a:');
  });

  test('archives the older of two standalone sessions of a slot, as with Paseo, and removes its clean worktree', () => {
    const t = setup({
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    const older = builder(t, 'backend-a', '4099', '2026-12-10T09:00:00.000Z');
    const newer = builder(t, 'backend-a', '4100');
    t.writeRoster({ 'backend-a': newer });
    const worktree = t.runtime.inspect(older).cwd!;
    recycle(t.deps, t.state);
    expect(text(t.out)).toContain(
      `the older backend-a session ${older.slice(0, 8)} is archived: the role has a newer session ${newer.slice(0, 8)}`,
    );
    expect(slotSessions(t.runtime, 'backend-a').map(({ id }) => id)).toEqual([
      newer,
    ]);
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(t.runtime.inspect(newer).cwd!)).toBe(true);
  });

  test('replaces a handed-over standing seat on the standalone runtime', () => {
    const t = setup();
    // A G5 reviewer seat, started at 09:00, that handed over at 10:00: the
    // recycle job replaces such a seat with a fresh session.
    const earlier = createStandaloneRuntime({
      home: t.home,
      run: t.deps.run,
      now: () => new Date('2026-12-10T09:00:00.000Z'),
    });
    const reviewer = earlier.start({
      role: 'reviewer',
      entry: SONNET,
      workspace: earlier.workspace.create({
        isolation: 'local',
        path: t.checkout,
      }).id!,
      labels: { team: PROJECT.team, role: 'reviewer' },
      prompt: 'review',
    }).id!;
    endFirstTurn(t, reviewer, '2026-12-10T09:00:00.000Z');
    t.writeRoster({ reviewer });
    mkdirSync(join(t.home, 'handover'), { recursive: true });
    writeFileSync(
      join(t.home, 'handover', 'g5.md'),
      'RECYCLE-OK issue:790 2026-12-10T10:00:00Z\n',
    );
    recycle(t.deps, t.state);
    expect(text(t.out)).toMatch(
      new RegExp(`recycled reviewer: ${reviewer.slice(0, 8)} to [0-9a-f]{8}`),
    );
    const [next] = t.runtime
      .list()
      .filter((one) => one.labels?.role === 'reviewer');
    expect(next!.id).not.toBe(reviewer);
    expect(t.runtime.inspect(reviewer).archived).toBe(true);
    expect(t.sessions.inbox(next!.id)[0]!.message.text).toContain(
      'a fresh session replacing your predecessor',
    );
    // A standing gate does not talk to the owner: its turns wait their turn.
    expect(t.sessions.read(next!.id).interactive).toBeUndefined();
    expect(t.calls.filter(([command]) => command === 'paseo')).toEqual([]);
  });

  test("restarts the lead at its daily restart on the standalone runtime, and the owner's line goes to the new one", () => {
    const t = setup();
    // Yesterday's lead, idle since 08:00, on the product checkout.
    const yesterday = createStandaloneRuntime({
      home: t.home,
      run: t.deps.run,
      now: () => new Date('2026-12-09T08:00:00.000Z'),
    });
    const lead = yesterday.start({
      role: 'lead',
      entry: SONNET,
      workspace: { folder: t.checkout },
      title: 'lead',
      labels: { team: PROJECT.team, role: 'lead', phase: '2' },
      prompt: 'first',
      interactive: true,
    }).id!;
    endFirstTurn(t, lead, '2026-12-10T08:00:00.000Z');
    t.writeRoster({}, lead);
    mkdirSync(join(t.home, 'handover'), { recursive: true });
    writeFileSync(join(t.home, 'handover', 'lead.md'), '# Lead\n');
    recycle({ ...t.deps, deskStatus: () => 'status: fine' }, t.state);
    const match = new RegExp(
      `recycled lead: ${lead.slice(0, 8)} to ([0-9a-f]{8}) \\(daily desk restart`,
    ).exec(text(t.out));
    expect(match, text(t.out)).not.toBeNull();
    const [next] = t.runtime
      .list()
      .filter((one) => one.labels?.role === 'lead');
    expect(next!.id.startsWith(match![1]!)).toBe(true);
    expect(t.runtime.inspect(lead).archived).toBe(true);
    // The old lead's workspace record goes with it; the checkout stays.
    expect(t.runtime.workspace.list().map((one) => one.id)).toEqual([
      next!.workspaceId,
    ]);
    expect(existsSync(t.checkout)).toBe(true);
    // The successor is the owner's line: seated on the roster, its turns
    // never wait behind the builders', and its prompt carries the status.
    expect(readFileSync(join(t.home, 'roster.md'), 'utf8')).toContain(
      `| Lead | ${next!.id} |`,
    );
    const record = t.sessions.read(next!.id);
    expect(record).toMatchObject({ interactive: true, cwd: t.checkout });
    expect(t.sessions.inbox(next!.id)[0]!.message.text).toContain(
      'status: fine',
    );
    expect(t.calls.filter(([command]) => command === 'paseo')).toEqual([]);
  });

  test('replaces a live builder in its own worktree: no archive is left pending, and the worktree goes with the replacement', () => {
    const t = setup({
      issues: [{ id: 4099 }],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    const { old, worktree } = recyclable(t);
    expect(recycle(t.deps, current(t.paths))).toBe('done');
    const [next] = slotSessions(t.runtime, 'backend-a');
    expect(next!.id).not.toBe(old);
    expect(realpathSync(next!.cwd!)).toBe(realpathSync(worktree));
    expect(t.runtime.inspect(old)).toMatchObject({ archived: true });
    expect(t.sessions.read(old).workspaceKept).toBeUndefined();
    expect(text(t.out)).not.toMatch(/pending|could NOT|FAILED/);
    // The next pass owes nothing for it.
    t.out.length = 0;
    expect(recycle(t.deps, current(t.paths))).not.toBe('failed');
    expect(text(t.out)).not.toMatch(/pending|could NOT|FAILED/);
    expect(existsSync(worktree)).toBe(true);
    t.runtime.archive(next!.id);
    expect(existsSync(worktree)).toBe(false);
    expect(
      t.runtime.workspace.list().filter((one) => one.cwd === worktree),
    ).toEqual([]);
  });

  test('a replacement whose start does not happen leaves the live builder and its worktree, and owes no archive', () => {
    const t = setup({
      issues: [{ id: 4099 }],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    const { old, worktree } = recyclable(t);
    const runtime = t.runtime;
    const moved = t.deps.runtime!;
    let refusals = 1;
    t.deps.runtime = {
      ...moved,
      start(spec) {
        if (refusals-- > 0)
          throw new RuntimeError('no session was started', {
            reason: 'invalid-shape',
          });
        return moved.start(spec);
      },
    };
    recycle(t.deps, current(t.paths));
    expect(text(t.out)).toContain('the runtime refused the start');
    expect(slotSessions(runtime, 'backend-a').map((one) => one.id)).toEqual([
      old,
    ]);
    expect(text(t.out)).not.toMatch(/pending|could NOT/);
    expect(existsSync(worktree)).toBe(true);
    // Only the live builder's own workspace is left on the folder.
    expect(
      runtime.workspace.list().filter((one) => one.cwd === worktree),
    ).toHaveLength(1);
    t.out.length = 0;
    recycle(t.deps, current(t.paths));
    expect(text(t.out)).not.toMatch(/pending|could NOT/);
    const [next] = slotSessions(runtime, 'backend-a');
    expect(next!.id).not.toBe(old);
    expect(realpathSync(next!.cwd!)).toBe(realpathSync(worktree));
  });

  test('a hard stop keeps the worktree, and the pass resumes the task in it with its open pull request', () => {
    const t = setup({
      issues: [{ id: 4099 }],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    const { id, worktree, at } = hardStop(t);
    expect(t.runtime.inspect(id)).toMatchObject({ archived: true });
    expect(existsSync(worktree)).toBe(true);
    at('2026-12-10T10:20:00.000Z');
    const [resumed] = slotSessions(t.runtime, 'backend-a');
    expect(resumed).toMatchObject({
      labels: { role: 'backend-a', task: '4099' },
    });
    expect(resumed!.id).not.toBe(id);
    expect(realpathSync(resumed!.cwd!)).toBe(realpathSync(worktree));
    expect(t.sessions.inbox(resumed!.id)[0]!.message.text).toContain(
      'crewmill-task adopt pr:4010',
    );
    // The worktree goes with the last session that worked in it.
    t.runtime.archive(resumed!.id);
    expect(existsSync(worktree)).toBe(false);
  });

  test('a resume whose start does not happen keeps the worktree for the next tick', () => {
    const t = setup({
      issues: [{ id: 4099 }],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    const { worktree, at } = hardStop(t);
    // The runtime refuses the next start before running anything.
    const runtime = t.runtime;
    let refusals = 1;
    t.deps.runtime = {
      ...runtime,
      start(spec) {
        if (refusals-- > 0)
          throw new RuntimeError('no session was started', {
            reason: 'invalid-shape',
          });
        return runtime.start(spec);
      },
    };
    at('2026-12-10T10:20:00.000Z');
    expect(text(t.out)).toContain('the runtime refused the start');
    expect(slotSessions(runtime, 'backend-a')).toEqual([]);
    expect(existsSync(worktree)).toBe(true);
    at('2026-12-10T10:30:00.000Z');
    const [resumed] = slotSessions(runtime, 'backend-a');
    expect(resumed).toMatchObject({ labels: { task: '4099' } });
    expect(realpathSync(resumed!.cwd!)).toBe(realpathSync(worktree));
  });

  test('a session that left its pull request open is archived with its worktree kept', () => {
    const t = setup({
      issues: [{ id: 4099 }],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    const id = builder(t, 'backend-a', '4099', '2026-12-10T08:00:00.000Z');
    // Its last turn ended at 09:30.
    createSessionStore({
      home: t.home,
      now: () => new Date('2026-12-10T09:30:00.000Z'),
    }).update(id, (record) => ({
      ...record,
      lastActivityAt: '2026-12-10T09:30:00.000Z',
    }));
    t.writeRoster({ 'backend-a': id });
    const worktree = t.runtime.inspect(id).cwd!;
    // It handed its issue back and closed, leaving its pull request open, as
    // the collector saw 30 minutes ago. On this runtime a session reaches
    // this through a recovery of its pull request; the listing fakes the
    // closed status only.
    appendLines(t.paths, [
      line('issue:4099', 'open', { task_role: 'backend', claimed_by: null }),
      line('pr:4200', 'review', {
        owner_role: 'backend-a',
        owner: id,
        refs: ['issue:4099'],
      }),
      line(
        'agent:backend-a',
        'gone',
        { status: 'closed', agent: id, closed_since: '2026-12-10T09:30:00Z' },
        'collector:paseo',
      ),
    ]);
    const runtime = t.runtime;
    const closed = <T extends { id?: string; status?: string }>(one: T): T =>
      one.id === id ? { ...one, status: 'closed' } : one;
    t.deps.runtime = {
      ...runtime,
      list: (scope) => runtime.list(scope).map(closed),
    };
    recycle(t.deps, current(t.paths));
    expect(text(t.out)).toContain(
      `archived backend-a (${id.slice(0, 8)}): its task is finished: it closed holding no claim on issue 4099 and left its pull request #4200 (review) open`,
    );
    expect(runtime.inspect(id)).toMatchObject({ archived: true });
    expect(existsSync(worktree)).toBe(true);
  });

  test.each([
    'draft',
    'pushed',
    'tracked',
    'committed',
    'rejected',
    'reassigned',
    'claimed during relist',
    'claimed during final inspection',
    'updated during relist',
  ] as const)(
    'finished worktree with %s work on a scratch installation',
    (kind) => {
      const t = setup({ issues: [{ id: 4100 }], cooldowns: BUILDERS });
      const id = builder(t, 'backend-a', '4100', '2026-12-10T08:00:00.000Z');
      const lead = t.runtime.start({
        role: 'lead',
        entry: SONNET,
        workspace: { folder: t.checkout },
        title: 'lead',
        labels: { team: PROJECT.team, role: 'lead', phase: '2' },
        prompt: 'start',
      }).id!;
      t.writeRoster({ 'backend-a': id }, lead);
      const folder = t.runtime.inspect(id).cwd!;
      git(folder, 'config', 'user.name', 'Factory Test');
      git(folder, 'config', 'user.email', 'test@example.com');
      const branch = git(folder, 'branch', '--show-current').trim();
      const ref = 'refs/heads/' + branch;
      const run = t.deps.run;
      const comments: string[] = [];
      let inspected = false;
      let relisted = false;
      const claim = () =>
        appendLines(t.paths, [
          line(
            'issue:4100',
            'open',
            { claimed_by: 'backend-b:1234abcd' },
            'backend-b:1234abcd',
          ),
        ]);
      t.deps.run = (cmd, args, options) => {
        if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') {
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify(
              kind !== 'draft'
                ? []
                : [
                    {
                      headRefOid: git(folder, 'rev-parse', 'HEAD').trim(),
                      isCrossRepository: false,
                    },
                  ],
            ),
          };
        }
        if (
          cmd === 'gh' &&
          args.includes('POST') &&
          args.some((a) => a.endsWith('/issues/4100/comments'))
        )
          comments.push(args.join(' '));
        return run(cmd, args, options);
      };
      const draft = kind === 'draft' || kind === 'pushed';
      if (draft) {
        git(folder, 'commit', '--allow-empty', '-m', 'finished');
        if (kind === 'pushed')
          git(folder, 'push', '-q', 'origin', 'HEAD:' + ref);
        writeFileSync(join(folder, '.proof4100'), 'draft');
      } else {
        writeFileSync(join(folder, 'README.md'), 'unfinished');
        if (kind === 'committed')
          git(
            folder,
            '-c',
            'user.email=factory@users.noreply.github.com',
            'commit',
            '-am',
            'local only',
          );
        if (kind === 'rejected') {
          git(t.checkout, 'commit', '--allow-empty', '-m', 'another builder');
          git(t.checkout, 'push', '-q', 'origin', 'HEAD:' + ref);
        }
      }
      const state = draft
        ? setupIssues(t, [{ id: 4100, state: 'closed' }])
        : t.state;
      t.deps.runtime = {
        ...t.runtime,
        inspect: (session) => {
          const detail = t.runtime.inspect(session);
          if (
            session === id &&
            relisted &&
            kind === 'claimed during final inspection'
          )
            claim();
          if (session === id) inspected = true;
          return session === id && relisted && kind === 'updated during relist'
            ? { ...detail, updatedAt: '2026-12-10T09:59:59.000Z' }
            : detail;
        },
        list: (scope) => {
          if (inspected && !relisted && kind === 'claimed during relist')
            claim();
          if (inspected) relisted = true;
          return t.runtime
            .list(scope)
            .map((one) => (one.id === id ? { ...one, status: 'closed' } : one));
        },
      };
      if (kind === 'reassigned')
        state.subjects['issue:4100']!.fields.claimed_by = 'backend-b:1234abcd';
      if (
        kind === 'reassigned' ||
        kind === 'claimed during relist' ||
        kind === 'claimed during final inspection' ||
        kind === 'updated during relist'
      ) {
        expect(recycle(t.deps, state), text(t.out)).toBe('idle');
        if (kind === 'updated during relist')
          expect(text(t.out)).toContain('the session changed before archiving');
        else if (kind === 'claimed during final inspection')
          expect(text(t.out)).toContain(
            'the issue was claimed before archiving',
          );
        else
          expect(
            t.sessions
              .inbox(lead)
              .some((one) => one.message.text.includes('no live claim')),
          ).toBe(true);
        expect(t.runtime.inspect(id).archived).toBe(false);
        expect(readFileSync(join(folder, 'README.md'), 'utf8')).toBe(
          'unfinished',
        );
        expect(git(t.checkout, 'ls-remote', 'origin', ref).trim()).toBe('');
        expect(comments).toEqual([]);
        return;
      }
      expect(recycle(t.deps, state), text(t.out)).toBe('done');
      expect(t.runtime.inspect(id).archived).toBe(true);
      if (kind === 'rejected') {
        expect(existsSync(folder)).toBe(true);
        expect(git(folder, 'show', 'HEAD:README.md')).toContain('unfinished');
        expect(heldWorkspaces(t.home).join(' ')).toContain('push failed');
        expect(comments).toEqual([]);
        expect(recycle(t.deps, current(t.paths))).not.toBe('failed');
        expect(heldWorkspaces(t.home)).toHaveLength(1);
        expect(
          t.sessions
            .inbox(lead)
            .filter((one) => one.message.text.includes('git push failed')),
        ).toHaveLength(1);
        return;
      }
      expect(existsSync(folder), text(t.out)).toBe(false);
      if (draft) {
        expect(text(t.out)).toContain('.proof4100');
        const saved = readdirSync(t.home).find((file) =>
          file.startsWith('recycle-files-'),
        )!;
        expect(readFileSync(join(t.home, saved, '.proof4100'), 'utf8')).toBe(
          'draft',
        );
        expect(comments).toEqual([]);
      } else {
        const sha = git(t.checkout, 'ls-remote', 'origin', ref).split('\t')[0]!;
        expect(git(t.checkout, 'show', sha + ':README.md')).toContain(
          'unfinished',
        );
        expect(comments).toHaveLength(1);
        expect(comments[0]).toContain(branch);
        expect(comments[0]).toContain(sha);
      }
    },
  );

  test('recycles a finished task: archives the session, releases its claim, removes its clean worktree and starts the next issue', () => {
    const t = setup({
      issues: [{ id: 4100 }, { id: 4101 }],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    const first = builder(t, 'backend-a', '4100');
    t.writeRoster({ 'backend-a': first });
    expect(claimAs(t, 'backend-a', first, '4100').code).toBe(0);
    const worktree = t.runtime.inspect(first).cwd!;
    expect(existsSync(worktree)).toBe(true);
    // The issue closed; the next one is ready.
    const issues: Issue[] = [{ id: 4100, state: 'closed' }, { id: 4101 }];
    const closed = setupIssues(t, issues);
    expect(recycle(t.deps, closed)).toBe('done');
    expect(text(t.out)).toContain(
      `archived backend-a (${first.slice(0, 8)}): its task is finished: issue 4100 is closed`,
    );
    expect(t.runtime.inspect(first)).toMatchObject({ archived: true });
    expect(existsSync(worktree)).toBe(false);
    expect(
      current(t.paths).subjects['issue:4100']?.fields.claimed_by ?? null,
    ).toBeNull();
    // The slot it emptied starts at once, for the next issue.
    const next = slotSessions(t.runtime, 'backend-a');
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ labels: { task: '4101' } });
    expect(next[0]!.id).not.toBe(first);
  });
});

/** One collector line for a subject. */
const line = (
  subject: string,
  state: string,
  fields: Record<string, unknown>,
  by = 'collector:test',
) =>
  JSON.stringify({
    v: 1,
    ts: '2026-12-10T09:30:00Z',
    op: 'set',
    by,
    subject,
    state,
    fields,
  });

/** A second provider's entry, for a builder that moves off a limited account. */
const CODEX: Entry = {
  provider: 'codex',
  model: 'gpt-5.5-codex',
  thinking: 'high',
  mode: 'auto',
};

/**
 * A builder on issue 4099 whose turn failed at its account's usage limit, three
 * hours from reset: the pass replaces it in its own worktree on the slot's
 * other route. This runtime has no second provider yet, so the runtime here
 * says Codex is available and starts its sessions on Claude: plumbing only.
 */
function recyclable(t: Setup) {
  const old = builder(t, 'backend-a', '4099', '2026-12-10T08:00:00.000Z');
  t.writeRoster({ 'backend-a': old });
  expect(claimAs(t, 'backend-a', old, '4099').code).toBe(0);
  t.sessions.update(old, (record) => ({
    ...record,
    status: 'failed',
    reason: 'usage limit reached',
  }));
  writeFileSync(
    join(t.program, 'handover', 'backend-a.md'),
    '# Current\nHalf way.\n## History\n',
  );
  t.deps.routes = { ...ONE_ENTRY, 'backend-a': [SONNET, CODEX] };
  t.deps.limit = (id) =>
    id === old ? new Date('2026-12-10T13:00:00.000Z') : null;
  const runtime = t.runtime;
  t.deps.runtime = {
    ...runtime,
    providers: () =>
      runtime
        .providers()
        .map((one) =>
          one.provider === 'codex'
            ? { provider: 'codex', available: true }
            : one,
        ),
    start: (spec) =>
      runtime.start(
        spec.entry?.provider === 'codex' ? { ...spec, entry: SONNET } : spec,
      ),
  };
  return { old, worktree: t.runtime.inspect(old).cwd! };
}

/**
 * A builder on issue 4099 with its draft pull request #4010 open, past its
 * eight hours of active turns: the pass asks for its final handover at NOW and
 * archives it at 10:10. `at` runs a pass at a time.
 */
function hardStop(t: Setup) {
  const id = builder(t, 'backend-a', '4099', '2026-12-10T02:00:00.000Z');
  t.writeRoster({ 'backend-a': id });
  expect(claimAs(t, 'backend-a', id, '4099').code).toBe(0);
  const worktree = t.runtime.inspect(id).cwd!;
  appendLines(t.paths, [
    line(
      'pr:4010',
      'draft',
      {
        refs: ['issue:4099'],
        branch: git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'),
        owner: id,
      },
      'collector:slots',
    ),
  ]);
  // Eight hours of active turns: the task hard stop's figure.
  writeFileSync(
    join(t.home, 'task-costs.json'),
    JSON.stringify({
      finished: {},
      told: {},
      active: { [id]: { ms: 8 * 60 * 60_000, seenAt: NOW } },
    }),
  );
  const at = (iso: string) => {
    t.deps.now = () => new Date(iso);
    recycle(t.deps, current(t.paths));
  };
  at(NOW);
  // The session is asked for its final handover first.
  expect(t.sessions.inbox(id).map(({ message }) => message.text)).toEqual([
    expect.stringMatching(/^TASK HARD STOP:/),
  ]);
  at('2026-12-10T10:10:00.000Z');
  expect(text(t.out)).toContain(
    `archived backend-a (${id.slice(0, 8)}) at its task hard stop on issue 4099`,
  );
  return { id, worktree, at };
}

/** One collector line for an issue, at a time. */
const issueLine = (ts: string) => (issue: Issue) =>
  JSON.stringify({
    v: 1,
    ts,
    op: 'set',
    by: 'collector:test',
    subject: `issue:${issue.id}`,
    state: issue.state ?? 'open',
    fields: { task_role: issue.role ?? 'backend' },
  });

/** The state after a collector saw these issues, which GitHub now answers. */
function setupIssues(t: Setup, issues: Issue[]) {
  appendLines(t.paths, issues.map(issueLine('2026-12-10T09:59:00Z')));
  const run = t.deps.run;
  t.deps.run = (command, args, options) => {
    const path = args[1] ?? '';
    const id = new RegExp(`^repos/${PRODUCT_REPO}/issues/([1-9]\\d*)$`).exec(
      path,
    )?.[1];
    const issue = issues.find((one) => String(one.id) === id);
    if (command === 'gh' && issue)
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          number: issue.id,
          title: `Item ${issue.id}`,
          state: issue.state ?? 'open',
          body: '',
          labels: [{ name: `role:${issue.role ?? 'backend'}` }],
        }),
      };
    return run(command, args, options);
  };
  return current(t.paths);
}

describe('standalone workspaces as the task runner uses them', () => {
  test('an archive that keeps the workspace leaves a clean worktree; archiving again removes it', () => {
    const t = setup();
    const id = builder(t, 'backend-a', '4099');
    const worktree = t.runtime.inspect(id).cwd!;
    t.runtime.archive(id, { keepWorkspace: true });
    expect(t.runtime.inspect(id)).toMatchObject({ archived: true });
    expect(existsSync(worktree)).toBe(true);
    t.runtime.archive(id);
    expect(existsSync(worktree)).toBe(false);
  });

  test('a workspace opened on a kept worktree is its own: archiving it leaves the worktree, which goes with its last session', () => {
    const t = setup();
    const stopped = builder(t, 'backend-a', '4099');
    const worktree = t.runtime.inspect(stopped).cwd!;
    const kept = t.runtime
      .list()
      .find((one) => one.id === stopped)!.workspaceId;
    t.runtime.archive(stopped, { keepWorkspace: true });
    const open = () =>
      t.runtime.workspace.create({ isolation: 'local', path: worktree });
    // A start that did not happen archives the workspace it opened: the
    // worktree stays for the next one.
    const unused = open();
    expect(unused).toMatchObject({ isolation: 'local' });
    expect(unused.id).not.toBe(kept);
    t.runtime.workspace.archive(unused.id!);
    expect(existsSync(worktree)).toBe(true);
    const opened = open();
    const next = t.runtime.start({
      role: 'backend-a',
      entry: SONNET,
      workspace: opened.id!,
      labels: { team: PROJECT.team, role: 'backend-a', task: '4099' },
      prompt: 'continue',
    }).id!;
    // The session it took the worktree over from is archived again: the
    // worktree stays while the new session works in it.
    t.runtime.archive(stopped);
    expect(existsSync(worktree)).toBe(true);
    t.runtime.archive(next);
    expect(existsSync(worktree)).toBe(false);
    expect(
      t.runtime.workspace.list().filter((one) => one.cwd === worktree),
    ).toEqual([]);
  });

  test('a local workspace a kept session left on a worktree goes with the worktree', () => {
    const t = setup();
    const first = builder(t, 'backend-a', '4099');
    const worktree = t.runtime.inspect(first).cwd!;
    t.runtime.archive(first, { keepWorkspace: true });
    const startIn = () =>
      t.runtime.start({
        role: 'backend-a',
        entry: SONNET,
        workspace: t.runtime.workspace.create({
          isolation: 'local',
          path: worktree,
        }).id!,
        labels: { team: PROJECT.team, role: 'backend-a', task: '4099' },
        prompt: 'continue',
      }).id!;
    // A second hard stop keeps the worktree, and its local workspace, again.
    const second = startIn();
    t.runtime.archive(second, { keepWorkspace: true });
    const third = startIn();
    t.runtime.archive(third);
    expect(existsSync(worktree)).toBe(false);
    expect(
      t.runtime.workspace.list().filter((one) => one.cwd === worktree),
    ).toEqual([]);
  });

  test('a folder where an archived worktree was opens a workspace of its own', () => {
    const t = setup();
    const id = builder(t, 'backend-a', '4099');
    const worktree = t.runtime.inspect(id).cwd!;
    const workspace = t.runtime
      .list()
      .find((one) => one.id === id)!.workspaceId;
    t.runtime.archive(id);
    expect(existsSync(worktree)).toBe(false);
    mkdirSync(worktree);
    const opened = t.runtime.workspace.create({
      isolation: 'local',
      path: worktree,
    });
    expect(opened.id).not.toBe(workspace);
    expect(opened).toMatchObject({ isolation: 'local', cwd: worktree });
  });

  test('a local folder that is no worktree of the runtime still opens a workspace of its own', () => {
    const t = setup();
    const opened = t.runtime.workspace.create({
      isolation: 'local',
      path: t.checkout,
    });
    expect(opened).toMatchObject({ isolation: 'local', cwd: t.checkout });
  });
});

describe('the slot prompt names the runtime it runs on', () => {
  test("Paseo's prompt is unchanged; the standalone one names no Paseo command or session", () => {
    const paseo = slotPrompt({
      slot: 'backend-a',
      program: '/program',
      issue: '4100',
    });
    expect(paseo).toContain(
      'Run `crewmill-task` and `paseo` commands outside the sandbox',
    );
    expect(paseo).toContain('stamp the owner markers from your Paseo session');
    const standalone = slotPrompt({
      slot: 'backend-a',
      program: '/program',
      issue: '4100',
      runtime: 'standalone',
    });
    expect(standalone).not.toContain('`paseo`');
    expect(standalone).not.toContain('Paseo');
    expect(standalone).toContain('stamp the owner markers from your session');
  });
});
