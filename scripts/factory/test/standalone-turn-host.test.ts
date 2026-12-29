// The turn-host seam (docs/plans/remote-runtime.md, "The turn-host seam"):
// the supervisor starts, watches, signals and finds turns, and runs git, only
// through its TurnHost. A recording host that stands for a remote one shows
// what a turn launch carries there: only the allow-listed session variables,
// and only the host's own paths in every adapter's arguments.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { relayTokenHash } from '../relay/protocol.ts';
import type { RunResult } from '../runner.ts';
import type { AgentRuntime } from '../runtime/runtime.ts';
import { STANDALONE_ADAPTERS } from '../runtime/standalone/adapters.ts';
import { ROLES_FILE } from '../runtime/standalone/roles.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import {
  Supervisor,
  type SupervisorOptions,
} from '../runtime/standalone/supervisor.ts';
import {
  createLocalTurnHost,
  launchVariables,
  turnEnvironment,
  LOCAL_HOST,
  REMOTE_SESSION_VARIABLES,
  type TurnHost,
  type TurnLaunch,
  type TurnRef,
} from '../runtime/standalone/turn-host.ts';

test('the turn host discards wire Git overrides and refuses incomplete or invalid authors', () => {
  const read = (env: Record<string, string>) =>
    turnEnvironment(STANDALONE_ADAPTERS.claude, {}, { id: 'seat', env });
  const wire = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/foreign',
    GIT_CONFIG_PARAMETERS: "'core.hooksPath'='/foreign'",
    GIT_COMMITTER_NAME: 'Other',
    GIT_COMMITTER_EMAIL: 'other@example.invalid',
    GIT_AUTHOR_DATE: '0',
  };
  const off = read(wire);
  for (const name of Object.keys(wire)) expect(off).not.toHaveProperty(name);
  const name = { GIT_AUTHOR_NAME: 'Seat' };
  const email = { GIT_AUTHOR_EMAIL: 'seat@users.noreply.github.com' };
  for (const bad of [
    name,
    email,
    { ...name, GIT_AUTHOR_EMAIL: 'other@example.invalid' },
    { ...email, GIT_AUTHOR_NAME: '<bad>' },
  ])
    expect(() => read({ ...wire, ...bad })).toThrow(/commitIdentity/);
  const on = read({ ...wire, ...name, ...email });
  expect(on.GIT_CONFIG_PARAMETERS).toBeUndefined();
  expect(on.GIT_CONFIG_VALUE_0).toMatch(/\/ci\/git-hooks$/);
  expect(on.GIT_COMMITTER_EMAIL).toBe(email.GIT_AUTHOR_EMAIL);
});

const RUNNER = '/srv/runner/install-1';
const HOST = 'build-1';

/** A host that runs nothing: it records what the supervisor asks of it. */
function recordingHost() {
  const launches: TurnLaunch[] = [];
  const refusals: { provider: string; variables: Record<string, string> }[] =
    [];
  const signals: { turn: TurnRef; signal: string }[] = [];
  const finished: TurnRef[] = [];
  const polls: TurnRef[][] = [];
  const gits: { cwd: string; args: readonly string[] }[] = [];
  const state = { alive: true, pid: 4242, leaders: [] as number[] };
  const asked: string[] = [];
  const host: TurnHost = {
    name: HOST,
    scratch: `${RUNNER}/scratch`,
    sessionFolder: (session) => `${RUNNER}/sessions/${session}`,
    mcpConfigPath: (session) => `${RUNNER}/sessions/${session}/mcp.json`,
    turnFolder: (session, n) => `${RUNNER}/sessions/${session}/turns/${n}`,
    refusal(provider, variables) {
      refusals.push({ provider, variables });
      return null;
    },
    start(launch) {
      launches.push(launch);
      return { pid: state.pid++ };
    },
    poll(turns) {
      polls.push([...turns]);
      return turns.map(() => state.alive);
    },
    signal(turn, signal) {
      signals.push({ turn, signal });
    },
    finish(turn) {
      finished.push(turn);
    },
    leaders(session) {
      asked.push(session);
      return state.leaders;
    },
    git(cwd, args): RunResult {
      gits.push({ cwd, args });
      const result = spawnSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
      });
      return {
        code: result.status ?? 1,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
  };
  return {
    host,
    launches,
    refusals,
    signals,
    finished,
    polls,
    gits,
    state,
    asked,
  };
}

function setup() {
  const root = realpathSync(testTempDir('standalone-turn-host-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  for (const folder of [home, work]) mkdirSync(folder);
  // Room for one turn of every adapter in one tick.
  writeFileSync(
    join(home, ROLES_FILE),
    JSON.stringify({ version: 1, maxTurns: 8 }),
  );
  // The supervisor's own environment: a provider key and a GitHub token its
  // job has, which must never reach a remote host.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
    ANTHROPIC_API_KEY: 'supervisor-provider-key',
    GH_TOKEN: 'supervisor-github-token',
    FACTORY_HOME: home,
  };
  const store = createSessionStore({ home, env });
  const runtime = onHost(
    store,
    createStandaloneRuntime({
      home,
      env,
      run: () => ({ code: 0, stdout: '', stderr: '' }),
    }),
  );
  return { root, home, work, env, runtime, store };
}

/**
 * A runtime whose sessions are placed on the recording host: the runtime
 * refuses a host it has no turn host for at `start` yet, so the test writes
 * the placement into the record, as a later step's `start` will.
 */
function onHost(
  store: ReturnType<typeof createSessionStore>,
  runtime: AgentRuntime,
): AgentRuntime {
  const start = runtime.start.bind(runtime);
  runtime.start = (spec) => {
    const started = start(spec);
    store.update(started.id!, (record) => ({ ...record, host: HOST }));
    return started;
  };
  return runtime;
}

test('a runner review keeps its UUID workspace without extending temporary socket paths', () => {
  const folder = '/runner/scratch/review-10000000-0000-4000-8000-000000000000';
  const host = { name: 'other', scratch: '/runner/scratch' };
  const variables = launchVariables(host, { FACTORY_SCRATCH: folder });
  expect(variables.FACTORY_SCRATCH).toBe(folder);
  expect(variables.TMPDIR).toBeUndefined();
  expect(
    launchVariables(host, {
      FACTORY_SCRATCH: '/other/' + folder.split('/').at(-1),
    }).FACTORY_SCRATCH,
  ).toBe(host.scratch);
});

test('a remote replacement keeps its own scratch name under the runner root', () => {
  const variables = launchVariables(
    { name: 'other', scratch: '/runner/scratch' },
    { FACTORY_SCRATCH: '/local/session-123', TMPDIR: '/local/session-123' },
  );
  expect(variables.FACTORY_SCRATCH).toBe('/runner/scratch/session-123');
  expect(variables.TMPDIR).toBe(variables.FACTORY_SCRATCH);
});
/** A session spec's variables: the allow-listed ones and others that stay on the installation. */
const specEnv = (t: ReturnType<typeof setup>) => ({
  FACTORY_AGENT_ROLE: 'builder',
  FACTORY_SCRATCH: join(t.root, 'scratch'),
  CREWMILL_RELAY_TOKEN: 'relay-token-1',
  FACTORY_HOME: t.home,
  HOME: t.root,
  PATH: '/installation/bin:/usr/bin',
  GITHUB_TOKEN: 'spec-github-token',
  PASEO_AGENT_ID: 'another-runtime-agent',
});

describe('the turn-host seam', () => {
  test('a turn launch for a remote host carries only the allow-listed session variables, and no supervisor or other spec variable reaches it', () => {
    const t = setup();
    const id = t.runtime.start({
      role: 'builder',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'hello',
      env: {
        ...specEnv(t),
        GIT_AUTHOR_NAME: 'Seat',
        GIT_AUTHOR_EMAIL: 'seat@users.noreply.github.com',
        GIT_CONFIG_VALUE_0: '/installation/bin/hooks',
      },
    }).id!;
    const remote = recordingHost();
    new Supervisor({
      home: t.home,
      env: t.env,
      host: remote.host,
      say: () => {},
    }).tick();
    expect(remote.launches).toHaveLength(1);
    const [launch] = remote.launches;
    expect(launch!.variables).toEqual({
      CREWMILL_SESSION_ID: id,
      CREWMILL_RUNTIME: 'standalone',
      // The turn's own relay token, never one a spec names; the record
      // holds only its hash.
      CREWMILL_RELAY_TOKEN: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      FACTORY_AGENT_ROLE: 'builder',
      GIT_AUTHOR_NAME: 'Seat',
      GIT_AUTHOR_EMAIL: 'seat@users.noreply.github.com',
      // The host's scratch root, not the installation's.
      FACTORY_SCRATCH: `${RUNNER}/scratch`,
    });
    expect(Object.keys(launch!.variables).sort()).toEqual(
      [...REMOTE_SESSION_VARIABLES].sort(),
    );
    const env = turnEnvironment(
      STANDALONE_ADAPTERS.claude,
      {},
      {
        id,
        env: launch!.variables,
      },
    );
    expect(env.GIT_COMMITTER_NAME).toBe('Seat');
    expect(env.GIT_COMMITTER_EMAIL).toBe(launch!.variables.GIT_AUTHOR_EMAIL);
    expect(env.GIT_CONFIG_VALUE_0).toMatch(/\/ci\/git-hooks$/);
    expect(launch!.variables.CREWMILL_RELAY_TOKEN).not.toBe('relay-token-1');
    expect(t.store.read(id).turn?.relayTokenHash).toBe(
      relayTokenHash(launch!.variables.CREWMILL_RELAY_TOKEN!),
    );
    // The host's refusal check sees the same variables, and nothing else.
    expect(remote.refusals).toEqual([
      { provider: 'claude', variables: launch!.variables },
    ]);
    // Nothing of the supervisor's environment, the spec's other variables or
    // the installation's home is anywhere in what the host is handed (the
    // folder it runs in is the session's workspace, wherever that is).
    const handed = JSON.stringify([remote.launches, remote.refusals]);
    for (const value of [
      'supervisor-provider-key',
      'supervisor-github-token',
      'spec-github-token',
      'another-runtime-agent',
      '/installation/bin',
      t.home,
    ])
      expect(handed).not.toContain(value);
    for (const name of [
      'ANTHROPIC_API_KEY',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'FACTORY_HOME',
      'HOME',
      'PATH',
      'PASEO_AGENT_ID',
    ]) {
      expect(launch!.variables).not.toHaveProperty(name);
      expect(launch!.turnVariables).not.toHaveProperty(name);
    }
  });

  test('a supervisor runs only the sessions placed on its own host, and holds another host’s', () => {
    const t = setup();
    const id = createStandaloneRuntime({
      home: t.home,
      env: t.env,
      run: () => ({ code: 0, stdout: '', stderr: '' }),
    }).start({
      role: 'builder',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    const remote = recordingHost();
    new Supervisor({
      home: t.home,
      env: t.env,
      host: remote.host,
      say: () => {},
    }).tick();
    expect(remote.launches).toEqual([]);
    expect(t.store.read(id).held).toBe(
      `its turns run on host local, and this supervisor runs turns only on ${HOST}`,
    );
    expect(t.store.inbox(id)).toHaveLength(1);
  });

  test('a remote host gives its own scratch root whether or not the spec named one, none without one, and the local host gets every session variable', () => {
    const variables = {
      CREWMILL_SESSION_ID: 'sa-1',
      FACTORY_SCRATCH: '/installation/scratch',
      FACTORY_HOME: '/installation/home',
    };
    expect(launchVariables({ name: 'build-1' }, variables)).toEqual({
      CREWMILL_SESSION_ID: 'sa-1',
    });
    expect(
      launchVariables(
        { name: 'build-1', scratch: '/runner/scratch' },
        { CREWMILL_SESSION_ID: 'sa-1' },
      ),
    ).toEqual({
      CREWMILL_SESSION_ID: 'sa-1',
      FACTORY_SCRATCH: '/runner/scratch',
    });
    expect(launchVariables({ name: LOCAL_HOST }, variables)).toEqual(variables);
  });

  test('every adapter builds its turn from the paths the host gives, naming no installation path', () => {
    const t = setup();
    const ids = Object.keys(STANDALONE_ADAPTERS).map(
      (provider) =>
        [
          provider,
          t.runtime.start({
            role: 'builder',
            entry: { provider },
            workspace: t.work,
            prompt: 'hello',
          }).id!,
        ] as const,
    );
    const remote = recordingHost();
    const lines: string[] = [];
    new Supervisor({
      home: t.home,
      env: t.env,
      host: remote.host,
      say: (line) => lines.push(line),
    }).tick();
    expect(lines).toEqual([]);
    expect(remote.launches.map((launch) => launch.provider).sort()).toEqual(
      Object.keys(STANDALONE_ADAPTERS).sort(),
    );
    for (const [provider, id] of ids) {
      const launch = remote.launches.find((one) => one.session === id)!;
      expect(t.store.read(id).held, provider).toBeUndefined();
      const named = JSON.stringify([
        launch.args,
        launch.turnVariables,
        launch.files.map((file) => file.path),
        launch.stdin,
        launch.folder,
      ]);
      expect(named, provider).not.toContain(t.home);
      // The CLI is told from other processes by the host's session folder.
      expect(
        launch.args.some((arg) => arg.includes(`${RUNNER}/sessions/${id}/`)),
        provider,
      ).toBe(true);
      expect(launch.folder).toBe(`${RUNNER}/sessions/${id}/turns/1`);
      expect(launch.files.map((file) => file.path)).toEqual([
        `${RUNNER}/sessions/${id}/mcp.json`,
        launch.stdin,
      ]);
      expect(launch.stdin.startsWith(`${RUNNER}/sessions/${id}/turns/1/`)).toBe(
        true,
      );
      // The record of the turn stays on the installation.
      expect(
        readFileSync(join(t.store.turnPath(id, 1), 'prompt.txt'), 'utf8'),
      ).toBe('hello');
    }
  });

  /** A repository, a runtime that runs real git, and a session in a worktree of it. */
  function inWorktree(t: ReturnType<typeof setup>, placeWorkspace: boolean) {
    const repo = join(t.root, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) =>
      spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git(
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'first',
    );
    const runtime = onHost(
      t.store,
      createStandaloneRuntime({
        home: t.home,
        env: t.env,
        run: (command, args, options) => {
          const result = spawnSync(command, args, {
            encoding: 'utf8',
            ...(options?.cwd ? { cwd: options.cwd } : {}),
          });
          return {
            code: result.status ?? 1,
            stdout: result.stdout,
            stderr: result.stderr,
          };
        },
      }),
    );
    const workspace = runtime.workspace.create({
      isolation: 'worktree',
      path: repo,
      branch: 'task/seam',
      base: 'main',
      slug: 'task-seam',
    });
    const id = runtime.start({
      role: 'builder',
      entry: { provider: 'claude' },
      workspace: workspace.id!,
      prompt: 'hello',
    }).id!;
    // Match onHost's simulated placement after start has checked the
    // local spec. The second case deliberately leaves the hosts mismatched.
    if (placeWorkspace) {
      const record = join(t.home, 'workspaces', `${workspace.id}.json`);
      writeFileSync(
        record,
        JSON.stringify({
          ...JSON.parse(readFileSync(record, 'utf8')),
          host: HOST,
        }),
      );
    }
    return { git, runtime, workspace, id };
  }

  test('the supervisor watches, stops and ends a turn, and removes a worktree, only through its host', () => {
    const t = setup();
    const { git, runtime, id, workspace } = inWorktree(t, true);
    const remote = recordingHost();
    let now = new Date('2026-12-26T12:00:00Z');
    const supervisor = new Supervisor({
      home: t.home,
      env: t.env,
      host: remote.host,
      now: () => now,
      stopGraceMs: 1000,
      say: () => {},
    });
    // The first tick polls no turn, then starts one on the host.
    supervisor.tick();
    expect(remote.polls).toEqual([[]]);
    const turn = { session: id, n: 1, pid: 4242 };
    expect(t.store.read(id).turn).toMatchObject({ n: 1, pid: 4242 });
    // A running turn is polled; an archive stops it with SIGTERM, then SIGKILL.
    supervisor.tick();
    expect(remote.polls.at(-1)).toEqual([turn]);
    runtime.archive(id, { force: true });
    supervisor.tick();
    expect(remote.signals).toEqual([{ turn, signal: 'SIGTERM' }]);
    now = new Date(now.getTime() + 1000);
    supervisor.tick();
    supervisor.tick();
    expect(remote.signals).toEqual([
      { turn, signal: 'SIGTERM' },
      { turn, signal: 'SIGKILL' },
    ]);
    // Its CLI ends: the host is told, and the worktree goes through its git.
    remote.state.alive = false;
    supervisor.tick();
    expect(remote.finished).toEqual([turn]);
    expect(t.store.read(id)).toMatchObject({
      status: 'archived',
      lastTurn: { n: 1, outcome: 'interrupted' },
    });
    expect(remote.gits.map((one) => one.args)).toEqual([
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        'status',
        '--porcelain=v1',
        '--untracked-files=all',
      ],
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        'worktree',
        'remove',
        '--',
        workspace.cwd,
      ],
    ]);
    expect(git('worktree', 'list').stdout).not.toContain('task-seam');
  });

  test('a worktree on another host than the supervisor’s is kept with the reason, and gets no git call', () => {
    const t = setup();
    // The session is on the recording host, its worktree on the local one.
    const { git, runtime, workspace, id } = inWorktree(t, false);
    const remote = recordingHost();
    const supervisor = new Supervisor({
      home: t.home,
      env: t.env,
      host: remote.host,
      say: () => {},
    });
    supervisor.tick();
    expect(t.store.read(id).turn).toMatchObject({ n: 1 });
    runtime.archive(id, { force: true });
    remote.state.alive = false;
    supervisor.tick();
    expect(t.store.read(id)).toMatchObject({
      status: 'archived',
      workspaceKept: {
        reason: `the workspace's folder is on host local, where this runtime cannot archive it`,
      },
    });
    expect(remote.gits).toEqual([]);
    expect(git('worktree', 'list').stdout).toContain('task-seam');
    expect(workspace.cwd).toBe(join(t.home, 'worktrees', 'task-seam'));
  });

  test('a turn no record names is adopted from the host’s own process listing, and polled there from then on', () => {
    const t = setup();
    const id = t.runtime.start({
      role: 'builder',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    // A supervisor that stopped as the CLI started: the messages are taken,
    // and no record names the turn.
    t.store.claim(id, 1);
    const remote = recordingHost();
    remote.state.leaders = [777];
    const supervisor = new Supervisor({
      home: t.home,
      env: t.env,
      host: remote.host,
      say: () => {},
    });
    supervisor.tick();
    expect(remote.asked).toEqual([id]);
    expect(t.store.read(id).turn).toMatchObject({ n: 1, pid: 777 });
    // Adopted, not started again, and polled in the same tick and the next.
    expect(remote.launches).toEqual([]);
    supervisor.tick();
    expect(remote.polls).toEqual([
      [{ session: id, n: 1, pid: 777 }],
      [{ session: id, n: 1, pid: 777 }],
    ]);
  });

  test('the local host takes only a lone leader for a turn’s CLI, so a follower’s group never gets the end-of-turn SIGKILL', async () => {
    const t = setup();
    const store = createSessionStore({ home: t.home, env: t.env });
    const id = '0d6b1a8e-7c1f-4c3e-9a51-2f7f0c1b2a3d';
    const sleeper = () => {
      const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
      // A killed child stays a zombie, which `kill(pid, 0)` still finds,
      // until its exit is reaped: read how it exited, not whether it exists.
      const exited = new Promise<NodeJS.Signals | null>((resolve) =>
        child.once('exit', (_code, signal) => resolve(signal)),
      );
      return { child, exited };
    };
    /** How the process exited within `ms`, or 'running'. */
    const outcome = (one: ReturnType<typeof sleeper>, ms: number) =>
      Promise.race([
        one.exited,
        new Promise<'running'>((resolve) =>
          setTimeout(() => resolve('running'), ms),
        ),
      ]);
    const followers = [sleeper(), sleeper()];
    const lone = sleeper();
    try {
      let listed = followers.map((one) => one.child.pid!);
      const host = createLocalTurnHost({
        store,
        env: t.env,
        adapters: STANDALONE_ADAPTERS,
        groupLeaders: () => listed,
      });
      // Two leaders name the session's folder: neither is the turn's CLI.
      expect(host.leaders(id)).toEqual(listed);
      for (const pid of listed) host.finish({ session: id, n: 1, pid });
      for (const one of followers)
        expect(await outcome(one, 300)).toBe('running');
      // A lone leader is the CLI adopted: its group goes when its turn ends.
      listed = [lone.child.pid!];
      expect(host.leaders(id)).toEqual(listed);
      host.finish({ session: id, n: 1, pid: lone.child.pid! });
      expect(await outcome(lone, 5000)).toBe('SIGKILL');
    } finally {
      for (const one of [...followers, lone]) one.child.kill('SIGKILL');
    }
  });

  test('the supervisor takes a host or the local host’s own options, not both', () => {
    const t = setup();
    const remote = recordingHost();
    const both = { home: t.home, host: remote.host, processCommand: () => '' };
    // @ts-expect-error A given host makes the local host's options meaningless.
    const refused: SupervisorOptions = both;
    const local: SupervisorOptions = { home: t.home, processCommand: () => '' };
    expect([refused.host, local.host]).toEqual([remote.host, undefined]);
  });

  test('a poll that fails or leaves a turn out ends no turn, and the turn still counts against the cap', () => {
    const t = setup();
    writeFileSync(
      join(t.home, ROLES_FILE),
      JSON.stringify({ version: 1, maxTurns: 1 }),
    );
    const first = t.runtime.start({
      role: 'builder',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'one',
    }).id!;
    const remote = recordingHost();
    const lines: string[] = [];
    const supervisor = new Supervisor({
      home: t.home,
      env: t.env,
      host: remote.host,
      say: (line) => lines.push(line),
    });
    supervisor.tick();
    expect(t.store.read(first).turn).toMatchObject({ n: 1 });
    t.runtime.start({
      role: 'builder',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'two',
    });
    remote.state.alive = false;
    remote.host.poll = () => {
      throw new Error('ssh: connection refused');
    };
    supervisor.tick();
    remote.host.poll = () => [];
    supervisor.tick();
    expect(lines).toEqual([
      'host build-1: ssh: connection refused',
      'host build-1: answered for 0 of 1 running turns',
    ]);
    expect(remote.finished).toEqual([]);
    expect(t.store.read(first).turn).toMatchObject({ n: 1, pid: 4242 });
    expect(remote.launches).toHaveLength(1);
  });

  test('a start that throws before any CLI runs puts the messages back, and the next tick starts the turn with them once', () => {
    const t = setup();
    const id = t.runtime.start({
      role: 'builder',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    const remote = recordingHost();
    const start = remote.host.start;
    remote.host.start = () => {
      throw new Error('ENOSPC: no space left on device');
    };
    const lines: string[] = [];
    const supervisor = new Supervisor({
      home: t.home,
      env: t.env,
      host: remote.host,
      say: (line) => lines.push(line),
    });
    supervisor.tick();
    expect(lines).toEqual([`session ${id}: ENOSPC: no space left on device`]);
    expect(t.store.read(id)).toMatchObject({ turns: 0 });
    expect(t.store.read(id).held).toBeUndefined();
    expect(t.store.inbox(id).map((one) => one.message.text)).toEqual(['hello']);
    remote.host.start = start;
    supervisor.tick();
    expect(t.store.read(id).turn).toMatchObject({ n: 1 });
    expect(remote.launches.map((one) => one.files[1]!.text)).toEqual(['hello']);
  });

  test('the local host names the installation’s own session folders and passes every session variable to the CLI', () => {
    const t = setup();
    const store = createSessionStore({ home: t.home, env: t.env });
    const host = createLocalTurnHost({
      store,
      env: t.env,
      adapters: STANDALONE_ADAPTERS,
    });
    expect(host.name).toBe(LOCAL_HOST);
    const id = '0d6b1a8e-7c1f-4c3e-9a51-2f7f0c1b2a3d';
    expect(host.sessionFolder(id)).toBe(store.folder(id));
    expect(host.mcpConfigPath(id)).toBe(store.mcpConfigPath(id));
    expect(host.turnFolder(id, 2)).toBe(store.turnPath(id, 2));
    const variables = { FACTORY_HOME: t.home, CREWMILL_SESSION_ID: id };
    expect(launchVariables(host, variables)).toEqual(variables);
  });
});
