import { reminderBlock } from '../role-reminders.ts';
import { paseoRunArgs } from '../runtime/index.ts';
import { storeGeminiKey } from '../runtime/standalone/gemini-key.ts';
// Exercise the private-file store even on a Mac with a real login keychain.
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  platform: () => 'linux',
}));
import { remoteCandidates } from '../remote-workspace-sweep.ts';
import { createWorkspaceStore } from '../runtime/standalone/workspaces.ts';
import { handler } from '../runner-daemon.ts';
import {
  RunnerOffline,
  RunnerCallFailed,
  RunnerRefusal,
  runnerReply,
} from '../runtime/standalone/ssh.ts';
import type { Call as RemoteCall } from '../runtime/standalone/ssh.ts';
// The standalone runtime core (docs/plans/easy-setup-and-runtimes.md, "The
// standalone runtime"): session records, the inbox, the supervisor's turns in
// their own process groups, resume by provider session ID, each role's own MCP
// servers, and worktrees that archiving removes only when clean. Turns run a
// stand-in `claude` that answers in Claude Code's stream-json shape and writes
// down every call it gets.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, test, vi } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { realRunner, type Runner } from '../runner.ts';
import {
  RuntimeError,
  type AgentRuntime,
  type WorkspaceSpec,
} from '../runtime/runtime.ts';
import {
  claudeAdapter,
  claudeTurnArgs,
  readClaudeOutput,
} from '../runtime/standalone/claude.ts';
import {
  parseRolesFile,
  roleConfig,
  ROLES_FILE,
} from '../runtime/standalone/roles.ts';
import { sessionHosts } from '../review-hosts.ts';
import { relayBusy, trackRequest } from '../relay/in-flight.ts';
import { writeInstallationSettings } from '../runtime/settings.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import {
  createSessionStore,
  deliveryOrder,
} from '../runtime/standalone/store.ts';
import {
  REDELIVERY_NOTE,
  Supervisor,
  turnPrompt,
} from '../runtime/standalone/supervisor.ts';

// The stand-in CLI. It records each call (arguments, prompt, folder, MCP
// config) as one JSON line in $FAKE_CALLS, keeps the sessions it has started
// in $FAKE_STATE, and acts on words in the prompt:
//   SLEEP  starts a grandchild `sleep` in its group (pid in $FAKE_STATE/grandchild) and waits
//   SLOW   answers after 1.5 s
//   FAIL   answers with an error result
//   STUBBORN  ignores SIGTERM and starts a `sleep` in a group of its own, as
//          Claude Code runs its Bash tool (pid in $FAKE_STATE/grandchild)
//   TOOL   exits on SIGTERM, as Claude Code does, and starts a tool in a group
//          of its own that ignores SIGTERM (pid in $FAKE_STATE/grandchild)
//   CRASH  exits 3 without a result
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const prompt = fs.readFileSync(0, 'utf8');
const mcpFile = flag('--mcp-config');
const mcp = mcpFile ? JSON.parse(fs.readFileSync(mcpFile, 'utf8')) : null;
fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ args, prompt, cwd: process.cwd(), mcp,
  env: { CREWMILL_SESSION_ID: process.env.CREWMILL_SESSION_ID, ROLE_VAR: process.env.ROLE_VAR, CLAUDECODE: process.env.CLAUDECODE } }) + '\\n');
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
const resume = flag('--resume');
const id = resume || flag('--session-id');
const known = fs.existsSync(process.env.FAKE_STATE + '/' + id);
if (resume && !known) {
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: id, total_cost_usd: 0, errors: ['No conversation found with session ID: ' + id] });
  process.exit(1);
}
// The session's cost so far, as the CLI reports it: every turn adds its own,
// a turn later stopped by a signal included.
const costs = { FAIL: 0.002 };
const spent = (known ? Number(fs.readFileSync(process.env.FAKE_STATE + '/' + id, 'utf8')) || 0 : 0) + (prompt.includes('FAIL') ? costs.FAIL : 0.01);
fs.writeFileSync(process.env.FAKE_STATE + '/' + id, String(spent));
const servers = Object.keys((mcp && mcp.mcpServers) || {});
if (!args.includes('--strict-mcp-config')) servers.push('operator-user-server');
out({ type: 'system', subtype: 'init', session_id: id, mcp_servers: servers.map((name) => ({ name, status: 'connected' })) });
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'echo: ' + prompt }] } });
const finish = () => { out({ type: 'result', subtype: 'success', is_error: false, session_id: id, total_cost_usd: spent, result: 'done' }); process.exit(0); };
if (prompt.includes('CRASH')) process.exit(3);
if (prompt.includes('FAIL')) {
  out({ type: 'result', subtype: 'success', is_error: true, session_id: id, total_cost_usd: spent, result: 'API Error: overloaded' });
  process.exit(1);
}
if (prompt.includes('TOOL')) {
  const child = spawn('sh', ['-c', 'trap "" TERM; while :; do sleep 1; done'], { stdio: 'ignore', detached: true });
  fs.writeFileSync(process.env.FAKE_STATE + '/grandchild', String(child.pid));
  setInterval(() => {}, 1000);
} else if (prompt.includes('STUBBORN')) {
  process.on('SIGTERM', () => {});
  const child = spawn('sleep', ['300'], { stdio: 'ignore', detached: true });
  fs.writeFileSync(process.env.FAKE_STATE + '/grandchild', String(child.pid));
  setInterval(() => {}, 1000);
} else if (prompt.includes('SLEEP')) {
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.FAKE_STATE + '/grandchild', String(child.pid));
  setInterval(() => {}, 1000);
} else if (prompt.includes('SLOW')) setTimeout(finish, 1500);
else finish();
`;

interface Call {
  args: string[];
  prompt: string;
  cwd: string;
  mcp: { mcpServers: Record<string, unknown> } | null;
  env: Record<string, string | undefined>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function setup(options: { roles?: unknown; now?: () => Date } = {}) {
  const root = realpathSync(testTempDir('standalone-runtime-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  const work = join(root, 'work');
  for (const folder of [home, bin, state, work]) mkdirSync(folder);
  const calls = join(root, 'calls.jsonl');
  writeFileSync(calls, '');
  const claude = join(bin, 'claude');
  standIn(claude, FAKE_CLAUDE);
  if (options.roles !== undefined)
    writeFileSync(join(home, ROLES_FILE), JSON.stringify(options.roles));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
    FAKE_CALLS: calls,
    FAKE_STATE: state,
    // A supervisor started from inside a Claude Code shell does not pass this on.
    CLAUDECODE: '1',
    // No Gemini CLI system settings of the operator's, whatever this Mac has.
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, 'no-system-settings.json'),
  };
  const lines: string[] = [];
  const supervisor = (now = options.now, stopGraceMs = 300) =>
    new Supervisor({
      home,
      env,
      command: () => claude,
      stopGraceMs,
      say: (line) => lines.push(line),
      ...(now ? { now } : {}),
    });
  const runtime = (run: Runner = realRunner): AgentRuntime =>
    createStandaloneRuntime({
      home,
      run,
      env,
      ...(options.now ? { now: options.now } : {}),
    });
  const readCalls = (): Call[] =>
    readFileSync(calls, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Call);
  const store = createSessionStore({ home, env });
  return {
    root,
    home,
    work,
    state,
    env,
    supervisor,
    runtime,
    readCalls,
    store,
    lines,
  };
}

/** Tick until `done` holds, or fail after `ms`. */
async function until(
  supervisor: Supervisor,
  done: () => boolean,
  ms = 20_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    supervisor.tick();
    if (done()) return;
    if (Date.now() > deadline)
      throw new Error('timed out waiting for the supervisor');
    await sleep(50);
  }
}

const entry = {
  provider: 'claude',
  model: 'claude-opus-5-5',
  thinking: 'high',
  mode: 'auto',
};

describe('the standalone runtime', () => {
  test('the listing names a session as the factory reads it: running with work in hand, error when failed or held, idle otherwise', () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'reviewer',
      entry,
      workspace: t.work,
      prompt: 'review',
    }).id!;
    const status = () => runtime.list()[0]!.status;
    // The first prompt waits in the inbox.
    expect(status()).toBe('running');
    // Claimed for turn 1 by the supervisor, which has not recorded the turn yet.
    t.store.claim(id, 1);
    expect(t.store.read(id).turn).toBeUndefined();
    expect(status()).toBe('running');
    expect(runtime.inspect(id).status).toBe('running');
    // The turn ended: nothing waits.
    t.store.update(id, (record) => ({ ...record, turns: 1, status: 'idle' }));
    expect(status()).toBe('idle');
    // It failed: the factory reads `error`.
    t.store.update(id, (record) => ({ ...record, status: 'failed' }));
    expect(status()).toBe('error');
    // Held until resume with its messages back in the inbox: still `error`,
    // not `running`, since no turn starts for it.
    t.store.enqueue(id, 'review again', 'queue');
    t.store.update(id, (record) => ({ ...record, held: 'no claude CLI' }));
    expect(status()).toBe('error');
    expect(runtime.inspect(id).status).toBe('error');
    // A failed session that is sent a message has work in hand again.
    t.store.update(id, (record) => {
      const next = { ...record };
      delete next.held;
      return next;
    });
    expect(status()).toBe('running');
    runtime.archive(id);
    expect(runtime.list({ includeArchived: true })[0]!.status).toBe('closed');
  });

  test('a scratch history listing rejects a corrupt session record', () => {
    const t = setup();
    const runtime = t.runtime();
    const dir = join(t.home, 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '12345678-1234-4234-8234-123456789012.json'), '{');
    expect(runtime.list({ includeArchived: true })).toEqual([]);
    expect(() =>
      runtime.list({ includeArchived: true, requireReadable: true }),
    ).toThrow();
  });

  test('the fresh standalone Claude turn receives the same advisory lines as Paseo', async () => {
    const t = setup();
    const block = reminderBlock(
      '## Reviewed role reminders\n- backend 2099-01-01 Check both sides of a rename.',
      'backend',
      new Date('2027-01-01Z'),
    );
    const spec = {
      role: 'backend-a',
      entry,
      workspace: t.work,
      prompt: 'Read the area notes.\n\n' + block,
    };
    const expected = paseoRunArgs({ ...spec, workspace: 'wks_aabb' }).at(-1);
    expect(expected).toContain('Check both sides');
    const id = t.runtime().start(spec).id!;
    await until(t.supervisor(), () => t.store.read(id).status === 'idle');
    expect(t.readCalls()[0]!.prompt).toBe(expected);
  });

  test('a session survives a supervisor restart and resumes its provider session on the next message', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry,
      workspace: t.work,
      labels: { team: 'crew', role: 'builder' },
      env: { ROLE_VAR: 'yes' },
      prompt: 'first task',
      title: 'Builder one',
    }).id!;
    // The record says `starting`; the listing says what the factory reads:
    // its first prompt waits for a turn, so it is running.
    expect(t.store.read(id).status).toBe('starting');
    expect(t.runtime().list()).toMatchObject([
      { id, status: 'running', labels: { team: 'crew', role: 'builder' } },
    ]);

    const first = t.supervisor();
    await until(first, () => t.store.read(id).status === 'idle');
    const [call] = t.readCalls();
    const record = t.store.read(id);
    expect(t.runtime().list()).toMatchObject([
      { id, cost: record.costUsd, createdAt: record.createdAt },
    ]);
    expect(call!.args).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--session-id',
      record.provider.sessionId,
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
      '--permission-mode',
      'auto',
      '--name',
      'Builder one',
      '--strict-mcp-config',
      '--mcp-config',
      t.store.mcpConfigPath(id),
      '--disallowed-tools',
      'AskUserQuestion',
    ]);
    expect(call!.prompt).toBe('first task');
    expect(call!.cwd).toBe(t.work);
    expect(call!.env).toEqual({ CREWMILL_SESSION_ID: id, ROLE_VAR: 'yes' });
    expect(record).toMatchObject({
      provider: { started: true },
      turns: 1,
      costUsd: 0.01,
      lastTurn: { n: 1, outcome: 'completed' },
    });

    // A new supervisor and a new runtime: only the records carry the session.
    const second = t.supervisor();
    // A message with no behavior waits for the running turn, as `queue`.
    expect(t.runtime().send(id!, 'second task')).toEqual({
      delivered: true,
    });
    expect(t.store.inbox(id!)).toMatchObject([
      { message: { behavior: 'queue', text: 'second task' } },
    ]);
    expect(t.runtime().list()).toMatchObject([{ id, status: 'running' }]);
    await until(
      second,
      () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
    );
    const resumed = t.readCalls()[1]!;
    expect(resumed.args.slice(4, 6)).toEqual([
      '--resume',
      record.provider.sessionId,
    ]);
    expect(resumed.args).not.toContain('--name');
    expect(resumed.args.slice(-2)).toEqual([
      '--disallowed-tools',
      'AskUserQuestion',
    ]);
    expect(resumed.prompt).toBe('second task');
    expect(t.runtime().inspect(id)).toMatchObject({
      status: 'idle',
      cost: 0.02,
    });
    expect(t.runtime().logs(id, 10).messages).toEqual([
      expect.objectContaining({ type: 'user_message', text: 'first task' }),
      expect.objectContaining({
        type: 'assistant_message',
        text: 'echo: first task',
      }),
      expect.objectContaining({ type: 'user_message', text: 'second task' }),
      expect.objectContaining({
        type: 'assistant_message',
        text: 'echo: second task',
      }),
    ]);
    expect(readFileSync(t.store.logPath(id), 'utf8')).toMatch(
      /turn 2 completed, \$0\.0100/,
    );
    expect(t.lines).toEqual([]);
  });

  test('the interface’s start on a new local workspace, default send, resume, wait and describe', async ({
    signal,
  }) => {
    const t = setup();
    const runtime = t.runtime();
    // `wait` blocks its process, as a factory command's does: the supervisor
    // runs beside it as the launchd agent would, from its own entry point.
    const supervisor = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        new URL('../runtime/standalone/supervisor-main.ts', import.meta.url)
          .pathname,
      ],
      {
        env: {
          ...t.env,
          PATH: `${join(t.root, 'bin')}:${process.env.PATH}`,
          FACTORY_HOME: t.home,
        },
        stdio: 'ignore',
      },
    );
    const stopped = new Promise((resolve) => supervisor.once('exit', resolve));
    try {
      const started = runtime.start({
        role: 'builder',
        entry,
        workspace: { folder: t.work },
        prompt: 'hello',
        waitSeconds: 20,
      });
      // waitSeconds: the first turn has ended by the time start returns.
      expect(t.store.read(started.id!)).toMatchObject({
        status: 'idle',
        cwd: t.work,
        workspaceId: started.workspaceId,
      });
      expect(runtime.workspace.list()).toEqual([
        { id: started.workspaceId, cwd: t.work, isolation: 'local' },
      ]);
      // No behavior is a queued message.
      expect(runtime.send(started.id!, 'SLOW next')).toEqual({
        delivered: true,
      });
      runtime.wait(started.id!, 20);
      expect(t.store.read(started.id!)).toMatchObject({
        status: 'idle',
        turns: 2,
      });
      runtime.send(started.id!, 'SLEEP', 'queue');
      expect(() => runtime.wait(started.id!, 1)).toThrow(/still has a turn/);
      // The wait can time out with SLEEP still queued. Archive a running
      // turn here and force the mid-spawn ordering in its own test below.

      // Directory notifications can lag behind workspace removal by seconds.
      // Check the records directly until the test's own deadline.
      const waitForState = async (phase: string, done: () => boolean) => {
        while (!done()) {
          try {
            await delay(50, undefined, { signal });
          } catch (error) {
            const { status, turns, turn } = t.store.read(started.id!);
            console.error('Standalone lifecycle interrupted', {
              phase,
              status,
              turns,
              turnPid: turn?.pid,
              turnAlive: turn && alive(turn.pid),
              workspaces: runtime.workspace.list().length,
              supervisorExit: supervisor.exitCode,
              supervisorSignal: supervisor.signalCode,
            });
            throw error;
          }
        }
      };
      await waitForState('turn start', () => !!t.store.read(started.id!).turn);
      runtime.archive(started.id!, { force: true });
      expect(runtime.resume(started.id!, 'again')).toMatchObject({
        delivered: false,
        error: expect.stringMatching(/archived/),
      });
      expect(() => runtime.wait(started.id!, 0)).toThrow(/invalid timeout/);
      // The supervisor stops the archived session's turn before it goes, and
      // settles its workspace just after the turn's end is recorded (issue 201).
      await waitForState(
        'workspace removal',
        () => runtime.workspace.list().length === 0,
      );
      expect(t.store.read(started.id!).turn).toBeUndefined();
      // The local workspace opened with the session goes with it; its folder stays.
      expect(runtime.workspace.list()).toEqual([]);
      expect(existsSync(t.work)).toBe(true);
    } finally {
      supervisor.kill('SIGTERM');
      await stopped;
    }
    expect(
      runtime.describe({
        kind: 'start',
        spec: {
          role: 'lead',
          entry,
          workspace: { folder: t.work },
          prompt: 'long',
        },
      }),
    ).toBe(
      `standalone start: role lead, claude/claude-opus-5-5, in a new local workspace on ${t.work}, <fixed prompt>`,
    );
    // A dry run refuses what the start itself would.
    for (const spec of [
      { entry: { provider: 'opencode' } },
      { entry: { provider: 'gemini', mode: 'full-access' } },
      { entry: { provider: 'codex', mode: 'plan' } },
      { entry: { provider: 'antigravity', thinking: 'huge' } },
      { workspace: 'relative' },
      { workspace: { folder: join(t.root, 'missing') } },
      { waitSeconds: 0 },
    ])
      expect(() =>
        runtime.describe({
          kind: 'start',
          spec: {
            role: 'lead',
            entry,
            workspace: t.work,
            prompt: 'p',
            ...spec,
          },
        }),
      ).toThrow(RuntimeError);
    expect(() =>
      runtime.start({
        role: 'lead',
        entry,
        workspace: t.work,
        prompt: 'p',
        waitSeconds: 1.5,
      }),
    ).toThrow(/invalid waitSeconds/);
    expect(
      runtime.describe({
        kind: 'workspace.create',
        spec: {
          isolation: 'worktree',
          path: '/repo',
          branch: 'b',
          base: 'origin/main',
          slug: 's',
        },
      }),
    ).toBe(
      'git worktree add -b b -- <home>/worktrees/s origin/main (in the repository of /repo)',
    );
    expect(runtime.describe({ kind: 'workspace.archive', id: 'ws-1' })).toMatch(
      /archive ws-1/,
    );
  });

  test('wait does not take a turn the supervisor has claimed but not yet recorded for one that ended', () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    expect(() => runtime.wait(id, 1)).toThrow(/still has a turn/);
    // As startTurn does, between taking the messages and naming the turn.
    t.store.claim(id, 1);
    expect(t.store.inbox(id)).toEqual([]);
    expect(t.store.read(id).turn).toBeUndefined();
    expect(() => runtime.wait(id, 1)).toThrow(/still has a turn/);
    // A held session counts as settled though its messages wait: no turn runs until resume.
    t.store.unclaim(id, 1);
    t.store.update(id, (record) => ({ ...record, turns: 1, held: 'no CLI' }));
    runtime.wait(id, 1);
  });

  test('a supervisor runs on a home with no session yet, and picks up the first one', async () => {
    const t = setup();
    const controller = new AbortController();
    const running = t
      .supervisor()
      .run({ intervalMs: 50, signal: controller.signal });
    const id = t.runtime().start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    const deadline = Date.now() + 20_000;
    while (t.store.read(id).status !== 'idle' && Date.now() < deadline)
      await sleep(50);
    controller.abort();
    await running;
    expect(t.store.read(id).status).toBe('idle');
    expect(t.lines).toEqual([]);
  });

  test("the runtime's start is the running supervisor's, from its lock, and a RuntimeError when none runs (issue 267)", async () => {
    const t = setup();
    const runtime = t.runtime();
    expect(() => runtime.startedAt!()).toThrow('no supervisor runs');
    const controller = new AbortController();
    const running = t
      .supervisor()
      .run({ intervalMs: 50, signal: controller.signal });
    // This process runs the supervisor: its start, to the second.
    const own = Date.parse(
      spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
        encoding: 'utf8',
      }).stdout.trim(),
    );
    expect(Number.isFinite(own)).toBe(true);
    expect(runtime.startedAt!().getTime()).toBe(own);
    controller.abort();
    await running;
    expect(() => runtime.startedAt!()).toThrow(RuntimeError);

    // A lock whose owner runs but names a start that is no time.
    const lock = join(t.home, 'sessions', '.supervisor.lock');
    mkdirSync(lock);
    writeFileSync(
      join(lock, 'owner'),
      JSON.stringify({ pid: process.pid, start: '' }),
    );
    expect(() => runtime.startedAt!()).toThrow(
      'the supervisor lock names no start time that can be read',
    );
  });

  test('the runtime reads from its lock whether a supervisor runs: held while one runs, not once it stops, its holder is gone or reused, or the lock names none', async () => {
    const t = setup();
    const runtime = t.runtime();
    const lock = join(t.home, 'sessions', '.supervisor.lock');
    const none = {
      alive: false,
      detail: 'no process holds sessions/.supervisor.lock',
    };
    expect(runtime.supervisor!()).toEqual(none);
    const controller = new AbortController();
    const running = t
      .supervisor()
      .run({ intervalMs: 50, signal: controller.signal });
    expect(runtime.supervisor!()).toEqual({
      alive: true,
      detail: `pid ${process.pid} holds sessions/.supervisor.lock`,
    });
    controller.abort();
    await running;
    expect(runtime.supervisor!()).toEqual(none);

    // A supervisor killed while it held the lock leaves it behind: its pid is
    // gone, or alive with another start time (another process took the pid).
    const owner = (value: string) => {
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      writeFileSync(join(lock, 'owner'), value);
    };
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    owner(JSON.stringify({ pid: gone, start: 'Thu Dec 24 09:00:00 2026' }));
    expect(runtime.supervisor!()).toEqual({
      alive: false,
      detail: `pid ${gone}, which took sessions/.supervisor.lock, no longer runs`,
    });
    owner(
      JSON.stringify({ pid: process.pid, start: 'Thu Jan  1 00:00:00 1970' }),
    );
    expect(runtime.supervisor!().alive).toBe(false);
    owner('not an owner');
    expect(runtime.supervisor!()).toEqual({
      alive: false,
      detail:
        'sessions/.supervisor.lock names no holder, so no supervisor can take it',
    });
  });

  test('a supervisor that starts hands back the messages a stopped one claimed for a turn it never recorded', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    const runFor = async (done: () => boolean) => {
      const controller = new AbortController();
      const running = t
        .supervisor()
        .run({ intervalMs: 50, signal: controller.signal });
      const deadline = Date.now() + 20_000;
      while (!done() && Date.now() < deadline) await sleep(50);
      controller.abort();
      await running;
      expect(done()).toBe(true);
    };
    // A supervisor stopped between taking the messages and naming the turn
    // (startTurn's spawn): with nothing to give them back, the session lists
    // as `running` and no turn would ever come.
    t.store.claim(id, 1);
    expect(t.store.inbox(id)).toEqual([]);
    expect(runtime.list()).toMatchObject([{ id, status: 'running' }]);
    await runFor(() => t.store.read(id).status === 'idle');
    // The CLI never ran with them, so they go as they were, with no note.
    expect(t.readCalls().map((call) => call.prompt)).toEqual(['hello']);
    expect(t.store.read(id)).toMatchObject({
      turns: 1,
      lastTurn: { n: 1, outcome: 'completed' },
    });
    const turns = join(t.store.folder(id), 'turns');
    expect(readdirSync(turns)).toEqual([
      '1',
      expect.stringMatching(/^1\.orphaned-\d+$/),
    ]);
    expect(readFileSync(t.store.logPath(id), 'utf8')).toContain(
      'turn 1 took 1 message(s) and was never recorded, and no CLI runs for it: back in the inbox\n',
    );

    // One whose CLI wrote output may have seen them: they come back marked
    // as redelivered, so the next turn says they may repeat.
    t.store.enqueue(id, 'again', 'queue');
    t.store.claim(id, 2);
    writeFileSync(
      join(t.store.turnPath(id, 2), 'output.jsonl'),
      '{"type":"system","subtype":"init"}\n',
    );
    await runFor(() => t.store.read(id).turns === 2 && !t.store.read(id).turn);
    expect(t.readCalls().map((call) => call.prompt)).toEqual([
      'hello',
      `${REDELIVERY_NOTE}\n\nagain`,
    ]);
    expect(t.store.read(id).lastTurn).toMatchObject({
      n: 2,
      outcome: 'completed',
    });
    expect(t.lines).toEqual([]);
  });

  test('a CLI still running for a turn no record names is adopted as that turn, so no second CLI starts beside it', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    // A supervisor spawned the turn's CLI (its own group, a file in the
    // session folder on its command line) and stopped before recording it.
    t.store.claim(id, 1);
    const cli = spawn(
      process.execPath,
      [
        '-e',
        'setTimeout(() => {}, 60000)',
        join(t.store.turnPath(id, 1), 'output.jsonl'),
      ],
      { detached: true, stdio: 'ignore' },
    );
    try {
      const supervisor = t.supervisor();
      await until(supervisor, () => !!t.store.read(id).turn);
      expect(t.store.read(id)).toMatchObject({
        turns: 1,
        status: 'running',
        turn: { n: 1, pid: cli.pid },
      });
      supervisor.tick();
      expect(t.readCalls()).toEqual([]);
      expect(t.store.inbox(id)).toEqual([]);
      expect(readFileSync(t.store.logPath(id), 'utf8')).toContain(
        `turn 1 was never recorded, but its CLI still runs (pid ${cli.pid}): adopted as turn 1\n`,
      );
      // Once it ends with no result, it is a lost turn like any other: its
      // messages come back once, and the next turn says they may repeat.
      process.kill(cli.pid!, 'SIGKILL');
      await until(
        supervisor,
        () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
      );
      expect(t.store.read(id).lastTurn).toMatchObject({
        n: 2,
        outcome: 'completed',
      });
      expect(t.readCalls().map((call) => call.prompt)).toEqual([
        `${REDELIVERY_NOTE}\n\nhello`,
      ]);
    } finally {
      if (alive(cli.pid!)) process.kill(cli.pid!, 'SIGKILL');
    }
  });

  test('a turn no record names stays unsettled, with no CLI started, while the process listing fails or names more than one process', () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    t.store.claim(id, 1);
    let leaders: () => number[] = () => {
      throw new Error('ps: fork failed');
    };
    const supervisor = new Supervisor({
      home: t.home,
      env: t.env,
      command: () => join(t.root, 'bin', 'claude'),
      say: (line) => t.lines.push(line),
      groupLeaders: () => leaders(),
    });
    const unsettled = () => {
      expect(t.store.read(id).turn).toBeUndefined();
      expect(t.store.inbox(id)).toEqual([]);
      expect(t.store.turnMessages(id, 1)).toHaveLength(1);
      expect(t.readCalls()).toEqual([]);
    };
    supervisor.tick();
    unsettled();
    expect(t.lines).toEqual([`session ${id}: ps: fork failed`]);
    leaders = () => [111, 222];
    supervisor.tick();
    unsettled();
    expect(t.lines[1]).toBe(
      `session ${id}: turn 1 was never recorded, and processes 111, 222 all name the session's folder, so none is adopted as its CLI`,
    );
    // Once the listing answers that none runs, the messages go back and run.
    leaders = () => [];
    supervisor.tick();
    expect(t.store.read(id).turn).toBeDefined();
  });

  test('a turn whose record cannot be written after its CLI started is adopted at the next tick, and no second CLI starts', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'SLOW work',
    }).id!;
    const supervisor = t.supervisor();
    // The write that names the turn fails once (its record lock was busy).
    vi.spyOn(supervisor.store, 'update').mockImplementationOnce(() => {
      throw new Error('the record lock is busy');
    });
    supervisor.tick();
    expect(t.lines).toEqual([`session ${id}: the record lock is busy`]);
    expect(t.store.read(id).turn).toBeUndefined();
    expect(t.store.inbox(id)).toEqual([]);
    await until(supervisor, () => t.store.read(id).status === 'idle');
    expect(t.readCalls().map((call) => call.prompt)).toEqual(['SLOW work']);
    expect(t.store.read(id)).toMatchObject({
      turns: 1,
      lastTurn: { n: 1, outcome: 'completed' },
    });
    expect(readFileSync(t.store.logPath(id), 'utf8')).toMatch(
      /turn 1 was never recorded, but its CLI still runs \(pid \d+\): adopted as turn 1\n/,
    );
  });

  test('a turn running while the supervisor restarts is picked up and ended by the next one', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'SLOW work',
    }).id!;
    const first = t.supervisor();
    await until(first, () => !!t.store.read(id).turn);
    const pid = t.store.read(id).turn!.pid;
    // The first supervisor is gone; its turn is not.
    const second = t.supervisor();
    expect(alive(pid)).toBe(true);
    await until(second, () => t.store.read(id).status === 'idle');
    expect(t.store.read(id)).toMatchObject({
      lastTurn: { outcome: 'completed' },
      costUsd: 0.01,
    });
  });

  test('interrupt stops the running turn’s whole process group and delivers the message in a new turn', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'SLEEP on it',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => existsSync(join(t.state, 'grandchild')));
    const turn = t.store.read(id).turn!;
    const grandchild = Number(
      readFileSync(join(t.state, 'grandchild'), 'utf8'),
    );
    expect(alive(turn.pid) && alive(grandchild)).toBe(true);

    runtime.send(id, 'queued note', 'queue');
    runtime.send(id, 'stop and look at this', 'interrupt');
    await until(
      supervisor,
      () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
    );
    expect(alive(turn.pid)).toBe(false);
    expect(alive(grandchild)).toBe(false);
    const calls = t.readCalls();
    expect(calls).toHaveLength(2);
    // The interrupt goes first, then what was queued, in one new turn.
    expect(calls[1]!.prompt).toBe(
      'stop and look at this\n\n---\n\nqueued note',
    );
    expect(calls[1]!.args).toContain('--resume');
    expect(t.store.read(id)).toMatchObject({
      status: 'idle',
      lastTurn: { n: 2, outcome: 'completed' },
    });
    expect(readFileSync(t.store.logPath(id), 'utf8')).toMatch(
      /turn 1 interrupted, \$0\.0000/,
    );
    // The CLI reports its session's total: the stopped turn's cost shows up in
    // the next result, and nothing is counted twice.
    const record = t.store.read(id);
    expect(record.costUsd).toBeCloseTo(0.02, 10);
    expect(record.providerCostUsd).toBeCloseTo(0.02, 10);
    expect(record.lastTurn!.costUsd).toBeCloseTo(0.02, 10);
    expect(t.lines).toEqual([]);
  });

  test('a CLI that ignores SIGTERM gets SIGKILL after the grace period, and so do its tools in their own groups', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'STUBBORN',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => existsSync(join(t.state, 'grandchild')));
    const { pid } = t.store.read(id).turn!;
    const tool = Number(readFileSync(join(t.state, 'grandchild'), 'utf8'));
    const group = (of: number) =>
      spawnSync('ps', ['-o', 'pgid=', '-p', String(of)], {
        encoding: 'utf8',
      }).stdout.trim();
    expect(group(tool)).not.toBe(group(pid));
    runtime.send(id, 'stop', 'interrupt');
    supervisor.tick();
    await sleep(100);
    // SIGTERM is ignored: the turn still runs inside its grace period.
    expect(alive(pid)).toBe(true);
    await until(supervisor, () => t.store.read(id).turns === 2);
    expect(alive(pid)).toBe(false);
    expect(alive(tool)).toBe(false);
    expect(readFileSync(t.store.logPath(id), 'utf8')).toMatch(
      /turn 1: SIGKILL to its process group and the processes below it/,
    );
  });

  test('a tool that ignores SIGTERM in a group of its own gets SIGKILL after the grace period, though its CLI exited', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'TOOL',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => existsSync(join(t.state, 'grandchild')));
    const { pid } = t.store.read(id).turn!;
    const tool = Number(readFileSync(join(t.state, 'grandchild'), 'utf8'));
    runtime.send(id, 'stop', 'interrupt');
    // The CLI exits on SIGTERM; its tool, reparented and ignoring SIGTERM, does not.
    await until(supervisor, () => !alive(pid) && t.store.read(id).turns === 2);
    // Turn 2 may start and end before or after the tool's SIGKILL: wait for both.
    await until(
      supervisor,
      () => !alive(tool) && t.store.read(id).lastTurn?.n === 2,
    );
  });

  test('a recorded pid that is no longer the turn’s CLI is never signalled', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    // Another process now holds the recorded pid, as after a restart.
    const other = spawn('sleep', ['30'], { stdio: 'ignore', detached: true });
    try {
      t.store.claim(id, 1);
      t.store.update(id, (record) => ({
        ...record,
        status: 'running',
        turns: 1,
        turn: {
          n: 1,
          pid: other.pid!,
          startedAt: '2026-12-25T12:00:00.000Z',
          deadline: '2026-12-25T12:00:01.000Z',
        },
      }));
      runtime.archive(id, { force: true });
      t.supervisor().tick();
      expect(alive(other.pid!)).toBe(true);
      expect(t.store.read(id)).toMatchObject({
        status: 'archived',
        lastTurn: { n: 1, outcome: 'lost' },
      });
      expect(t.store.read(id).turn).toBeUndefined();
      // An archived session gets nothing handed back.
      expect(t.store.inbox(id)).toEqual([]);
    } finally {
      other.kill('SIGKILL');
    }
  });

  test('queue and steer wait for the turn to end; steer is delivered first', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'SLOW start',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => !!t.store.read(id).turn);
    runtime.send(id, 'later one', 'queue');
    runtime.send(id, 'steer this way', 'steer');
    supervisor.tick();
    // Neither stops the turn.
    expect(t.store.read(id).turn?.n).toBe(1);
    await until(
      supervisor,
      () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
    );
    expect(t.store.read(id).lastTurn).toMatchObject({
      n: 2,
      outcome: 'completed',
    });
    expect(t.readCalls()[1]!.prompt).toBe('steer this way\n\n---\n\nlater one');
    expect(t.store.read(id).turns).toBe(2);
  });

  test('a turn past its role’s time limit is stopped and the session marked failed', async () => {
    let clock = Date.parse('2026-12-25T12:00:00Z');
    const t = setup({
      roles: { version: 1, roles: { builder: { turnMinutes: 1 } } },
      now: () => new Date(clock),
    });
    const id = t.runtime().start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'SLEEP long',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => existsSync(join(t.state, 'grandchild')));
    expect(t.store.read(id).turn!.deadline).toBe('2026-12-25T12:01:00.000Z');
    clock += 61_000;
    await until(supervisor, () => !t.store.read(id).turn);
    expect(t.store.read(id)).toMatchObject({
      status: 'failed',
      lastTurn: { outcome: 'timed-out' },
      reason: expect.stringMatching(/passed its time limit/),
    });
  });

  test('a session gets only its role’s MCP servers, tools and limit, never the operator’s own', async () => {
    const roles = {
      version: 1,
      maxTurns: 2,
      roles: {
        default: {
          mcpServers: { shared: { command: 'shared-mcp' } },
          turnMinutes: 30,
        },
        reviewer: {
          mcpServers: {
            docs: { type: 'http', url: 'https://docs.example/mcp' },
          },
          allowedTools: ['Read', 'Bash(git diff *)'],
          disallowedTools: ['WebFetch'],
        },
        quiet: { mcpServers: {} },
      },
    };
    const t = setup({ roles });
    const runtime = t.runtime();
    const reviewer = runtime.start({
      role: 'reviewer',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'review',
    }).id!;
    const builder = runtime.start({
      role: 'builder',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'build',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () =>
      [reviewer, builder].every((id) => t.store.read(id).status === 'idle'),
    );
    const third = runtime.start({
      role: 'quiet',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'quiet',
    }).id!;
    await until(supervisor, () => t.store.read(third).status === 'idle');
    const byPrompt = Object.fromEntries(
      t.readCalls().map((call) => [call.prompt, call]),
    );
    const servers = (call: Call) => Object.keys(call.mcp!.mcpServers);
    expect(servers(byPrompt.review!)).toEqual(['docs']);
    expect(servers(byPrompt.build!)).toEqual(['shared']);
    expect(servers(byPrompt.quiet!)).toEqual([]);
    for (const call of Object.values(byPrompt))
      expect(call.args).toContain('--strict-mcp-config');
    expect(byPrompt.build!.args).toContain('AskUserQuestion');
    expect(byPrompt.review!.args.slice(-6)).toEqual([
      '--allowed-tools',
      'Read',
      'Bash(git diff *)',
      '--disallowed-tools',
      'WebFetch',
      'AskUserQuestion',
    ]);
    // The CLI's own init event names what it loaded: the role's servers and nothing else.
    const output = readFileSync(
      join(t.store.turnPath(reviewer, 1), 'output.jsonl'),
      'utf8',
    );
    expect(readClaudeOutput(output).mcpServers).toEqual(['docs']);
    expect(t.store.read(builder).turn).toBeUndefined();
    expect(
      roleConfig(parseRolesFile(JSON.stringify(roles)), 'builder').turnMinutes,
    ).toBe(30);
    expect(() =>
      parseRolesFile(
        JSON.stringify({
          version: 1,
          roles: { r: { allowedTools: ['--model'] } },
        }),
      ),
    ).toThrow(/list of tool names/);
  });

  test('no role file means no MCP server at all, and a broken one starts no turn', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'lead',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => t.store.read(id).status === 'idle');
    expect(t.readCalls()[0]!.mcp).toEqual({ mcpServers: {} });
    expect(t.readCalls()[0]!.args).not.toContain('AskUserQuestion');

    writeFileSync(
      join(t.home, ROLES_FILE),
      '{"version": 1, "roles": {"lead": {"mcpServers": {"x": {}}}}}',
    );
    t.runtime().send(id, 'again', 'queue');
    supervisor.tick();
    expect(t.store.read(id).turn).toBeUndefined();
    supervisor.tick();
    expect(t.lines.join('\n')).toMatch(/MCP server x needs a command or a url/);
    expect(t.lines).toHaveLength(1);
    expect(t.readCalls()).toHaveLength(1);
  });

  test('a turn the adapter refuses leaves its messages in the inbox', () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'keep me',
    }).id!;
    t.store.update(id, (record) => ({
      ...record,
      entry: { ...record.entry, thinking: 'huge' },
    }));
    t.supervisor().tick();
    expect(t.store.read(id)).toMatchObject({
      status: 'failed',
      held: expect.stringMatching(/no effort "huge"/),
    });
    expect(t.store.inbox(id).map(({ message }) => message.text)).toEqual([
      'keep me',
    ]);
    expect(t.store.turnNumbers(id)).toEqual([]);
    expect(t.readCalls()).toEqual([]);
  });

  test('a turn whose CLI cannot start hands its messages back and holds turns until resume', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'first',
    }).id!;
    const broken = new Supervisor({
      home: t.home,
      env: t.env,
      command: () => join(t.root, 'no-such-cli'),
      say: (line) => t.lines.push(line),
    });
    broken.tick();
    broken.tick();
    expect(t.store.read(id)).toMatchObject({
      status: 'failed',
      turns: 1,
      held: expect.stringMatching(/turn 1 could not start .*no-such-cli/),
    });
    // One attempt, not one a tick, and the message is still waiting.
    expect(t.store.turnNumbers(id)).toEqual([1]);
    expect(t.store.inbox(id).map(({ message }) => message.text)).toEqual([
      'first',
    ]);
    runtime.send(id, 'second', 'queue');
    broken.tick();
    expect(t.store.turnNumbers(id)).toEqual([1]);

    runtime.resume(id, 'go on');
    expect(t.store.read(id).held).toBeUndefined();
    const fixed = t.supervisor();
    await until(fixed, () => t.store.read(id).status === 'idle');
    expect(t.readCalls().map((call) => call.prompt)).toEqual([
      'first\n\n---\n\nsecond\n\n---\n\ngo on',
    ]);
    expect(t.store.read(id).turns).toBe(2);
    expect(t.lines).toEqual([]);
  });

  test('a failing turn marks the session failed with the CLI’s error, and resume clears it', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'FAIL now',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => t.store.read(id).status === 'failed');
    expect(t.store.read(id)).toMatchObject({
      reason: 'API Error: overloaded',
      costUsd: 0.002,
      lastTurn: { outcome: 'failed' },
    });
    runtime.resume(id, 'try again');
    expect(t.store.read(id).status).toBe('idle');
    await until(
      supervisor,
      () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
    );
    expect(t.store.read(id).status).toBe('idle');
    expect(t.readCalls()[1]!.prompt).toBe('try again');
  });

  test('a turn that ends without a result hands its messages back once, then the session fails', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'CRASH here',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => t.store.read(id).status === 'failed');
    const calls = t.readCalls();
    expect(calls.map((call) => call.prompt)).toEqual([
      'CRASH here',
      `${REDELIVERY_NOTE}\n\nCRASH here`,
    ]);
    // The CLI crashed after its init both times, so the second turn resumes.
    expect(calls[1]!.args).toContain('--resume');
    expect(t.store.read(id)).toMatchObject({
      lastTurn: { n: 2, outcome: 'lost' },
      reason: expect.stringMatching(/ended without a result/),
    });
    expect(t.store.inbox(id)).toEqual([]);
  });

  test('a session the CLI never recorded starts again with --session-id', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'hello',
    }).id!;
    // No turn has run: the provider session is not started, so even a restart uses --session-id.
    const supervisor = t.supervisor();
    await until(supervisor, () => t.store.read(id).status === 'idle');
    expect(t.readCalls()[0]!.args).toContain('--session-id');
  });

  test('a free slot goes to the session whose message has waited longest', () => {
    const t = setup({ roles: { version: 1, maxTurns: 1 } });
    const runtime = t.runtime();
    const ids = ['x', 'y']
      .map(
        (role) =>
          runtime.start({ role, entry, workspace: t.work, prompt: 'SLOW' }).id!,
      )
      .sort();
    // The session that sorts last by ID holds the older message.
    let clock = Date.parse('2026-12-25T09:00:00Z');
    const timed = createSessionStore({
      home: t.home,
      env: t.env,
      now: () => new Date((clock += 1000)),
    });
    for (const id of ids)
      for (const { file } of t.store.inbox(id))
        rmSync(join(t.store.folder(id), 'inbox', file));
    timed.enqueue(ids[1]!, 'SLOW older', 'queue');
    timed.enqueue(ids[0]!, 'SLOW newer', 'queue');
    t.supervisor().tick();
    expect(ids.map((id) => !!t.store.read(id).turn)).toEqual([false, true]);
  });

  test('turns at once stay under maxTurns', async () => {
    const t = setup({ roles: { version: 1, maxTurns: 1 } });
    const runtime = t.runtime();
    const a = runtime.start({
      role: 'a',
      entry,
      workspace: t.work,
      prompt: 'SLOW a',
    }).id!;
    const b = runtime.start({
      role: 'b',
      entry,
      workspace: t.work,
      prompt: 'SLOW b',
    }).id!;
    const supervisor = t.supervisor();
    supervisor.tick();
    const running = [a, b].filter((id) => t.store.read(id).turn);
    expect(running).toHaveLength(1);
    await until(supervisor, () =>
      [a, b].every((id) => t.store.read(id).status === 'idle'),
    );
  });

  test("an interactive session's turn starts even when the turn cap is full", async () => {
    const t = setup({ roles: { version: 1, maxTurns: 1 } });
    const runtime = t.runtime();
    const builder = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'SLOW builder',
    }).id!;
    const other = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'SLOW other',
    }).id!;
    const supervisor = t.supervisor();
    supervisor.tick();
    expect([builder, other].filter((id) => t.store.read(id).turn)).toHaveLength(
      1,
    );
    // The owner writes to the lead while the one slot is taken.
    const lead = runtime.start({
      role: 'lead',
      entry,
      workspace: t.work,
      prompt: 'SLOW owner line',
      interactive: true,
    }).id!;
    expect(t.store.read(lead).interactive).toBe(true);
    supervisor.tick();
    expect(t.store.read(lead).turn).toBeDefined();
    // The cap still holds for the rest: the other builder waits.
    expect([builder, other].filter((id) => t.store.read(id).turn)).toHaveLength(
      1,
    );
    await until(supervisor, () =>
      [builder, other, lead].every((id) => t.store.read(id).status === 'idle'),
    );
  });

  test('an archived claim with no CLI settles on recovery and cannot start again', () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: { folder: t.work },
      prompt: 'hello',
    }).id!;
    t.store.claim(id, 1);
    runtime.archive(id, { force: true });
    expect(runtime.workspace.list()).toHaveLength(1);
    let unknown = true;
    const supervisor = new Supervisor({
      home: t.home,
      env: t.env,
      say: (line) => t.lines.push(line),
      groupLeaders: () => {
        if (unknown) throw new Error('listing unavailable');
        return [];
      },
    });
    supervisor.tick();
    expect(runtime.workspace.list()).toHaveLength(1);
    expect(t.store.turnMessages(id, 1)).toHaveLength(1);
    unknown = false;
    supervisor.tick();
    expect(t.store.turnMessages(id, 1)).toEqual([]);
    expect(runtime.workspace.list()).toEqual([]);
    expect(t.store.claim(id, 1)).toEqual([]);
    expect(t.store.inbox(id)).toHaveLength(1);
    expect(existsSync(t.work)).toBe(true);
  });

  test('a failed spawn releases an archived claim even when turns are held', () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: { folder: t.work },
      prompt: 'hello',
    }).id!;
    const supervisor = new Supervisor({
      home: t.home,
      env: t.env,
      command: () => join(t.root, 'no-such-cli'),
      say: (line) => t.lines.push(line),
    });
    const claim = supervisor.store.claim;
    vi.spyOn(supervisor.store, 'claim').mockImplementationOnce((session, n) => {
      const messages = claim(session, n);
      runtime.archive(id, { force: true });
      expect(runtime.workspace.list()).toHaveLength(1);
      return messages;
    });
    supervisor.tick();
    expect(t.store.read(id)).toMatchObject({
      status: 'archived',
      held: expect.stringMatching(/could not start/),
    });
    expect(t.store.inbox(id)).toHaveLength(1);
    expect(runtime.workspace.list()).toEqual([]);
    expect(existsSync(t.work)).toBe(true);
  });

  test('an archive between spawn and recording the pid stops the CLI on the next tick', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: { folder: t.work },
      prompt: 'SLEEP',
    }).id!;
    const supervisor = t.supervisor();
    const update = supervisor.store.update;
    vi.spyOn(supervisor.store, 'update').mockImplementationOnce(
      (session, change) => {
        runtime.archive(id, { force: true });
        // Both reads let the old wait finish before this write published
        // the PID between the wait and the assertion (issue 523).
        expect(t.store.read(id).turn).toBeUndefined();
        expect(runtime.workspace.list()).toHaveLength(1);
        expect(existsSync(t.work)).toBe(true);
        return update(session, change);
      },
    );
    supervisor.tick();
    const turn = t.store.read(id).turn!;
    expect(alive(turn.pid)).toBe(true);
    expect(turn.stopping).toBeUndefined();
    expect(t.store.read(id).status).toBe('archived');
    supervisor.tick();
    expect(t.store.read(id).turn?.stopping?.why).toBe('archived');
    // The command line disappears on exit, but kill(pid, 0) can still see
    // the child until Node reaps it on a later event loop turn.
    await until(supervisor, () => {
      if (alive(turn.pid)) expect(runtime.workspace.list()).toHaveLength(1);
      return !t.store.read(id).turn && !alive(turn.pid);
    });
    expect(alive(turn.pid)).toBe(false);
    expect(runtime.workspace.list()).toEqual([]);
    expect(existsSync(t.work)).toBe(true);
    expect(readFileSync(t.store.logPath(id), 'utf8')).toMatch(
      /turn 1 started \(pid \d+\)\n.*turn 1: archived, SIGTERM/,
    );
  });

  test('archive needs force while a turn runs, stops it, and the supervisor settles it', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      prompt: 'SLEEP',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => existsSync(join(t.state, 'grandchild')));
    expect(() => runtime.archive(id)).toThrow(/archive it with force/);
    runtime.archive(id, { force: true });
    await until(supervisor, () => !t.store.read(id).turn);
    expect(t.store.read(id)).toMatchObject({
      status: 'archived',
      lastTurn: { outcome: 'interrupted' },
    });
    expect(runtime.list()).toEqual([]);
    expect(runtime.list({ includeArchived: true })).toHaveLength(1);
    expect(runtime.send(id, 'hello?', 'queue')).toMatchObject({
      delivered: false,
    });
    runtime.archive(id);
  });
});

describe('standalone workspaces', () => {
  function repository(root: string) {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', repo, ...args], {
        encoding: 'utf8',
      });
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout;
    };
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
    return { repo, git };
  }

  test('a local move retries from the pushed head and preserves a held branch and unpushed commits', () => {
    const t = setup();
    const { repo, git } = repository(t.root);
    const upstream = join(t.root, 'upstream.git');
    git('clone', '--bare', '-q', repo, upstream);
    git('remote', 'add', 'origin', upstream);
    git('push', '-q', 'origin', 'HEAD:refs/heads/saved');
    const runtime = t.runtime();
    const open = () =>
      runtime.workspace.create({
        isolation: 'worktree',
        path: repo,
        base: 'origin/saved',
        branch: 'saved',
        slug: 'retry',
      });
    const first = open();
    expect(() => open()).toThrow();
    runtime.workspace.archive(first.id!);
    git(
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.net',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'later',
    );
    git('push', '-q', 'origin', 'HEAD:refs/heads/saved');
    const next = open();
    expect(git('-C', next.cwd!, 'rev-parse', 'HEAD')).toBe(
      git('rev-parse', 'HEAD'),
    );
    git(
      '-C',
      next.cwd!,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.net',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'private',
    );
    const unpublished = git('rev-parse', 'saved');
    runtime.workspace.archive(next.id!);
    expect(() => open()).toThrow();
    expect(git('rev-parse', 'saved')).toBe(unpublished);
  });

  test('a clean worktree survives a claimed start until the archived CLI exits', async () => {
    const t = setup();
    const { repo, git } = repository(t.root);
    const runtime = t.runtime();
    const tree = runtime.workspace.create({
      isolation: 'worktree',
      path: repo,
      branch: 'task/start',
      base: 'main',
      slug: 'task-start',
      title: 'Start',
    });
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: tree.id!,
      prompt: 'SLEEP',
    }).id!;
    const supervisor = t.supervisor();
    const update = supervisor.store.update;
    vi.spyOn(supervisor.store, 'update').mockImplementationOnce(
      (session, change) => {
        expect(() => runtime.archive(id)).toThrow(/archive it with force/);
        expect(t.store.read(id).status).not.toBe('archived');
        runtime.archive(id, { force: true });
        runtime.archive(id);
        expect(() => runtime.delete(id)).toThrow(/running turn 1/);
        expect(() => runtime.workspace.archive(tree.id!)).toThrow(
          /used by session/,
        );
        expect(git('worktree', 'list')).toContain(tree.cwd);
        return update(session, change);
      },
    );
    supervisor.tick();
    const pid = t.store.read(id).turn!.pid;
    expect(alive(pid)).toBe(true);
    expect(existsSync(tree.cwd!)).toBe(true);
    await until(supervisor, () => {
      if (alive(pid)) expect(existsSync(tree.cwd!)).toBe(true);
      return !t.store.read(id).turn && !alive(pid);
    });
    expect(git('worktree', 'list')).not.toContain(tree.cwd);
    expect(existsSync(tree.cwd!)).toBe(false);
  });

  test('archive removes a clean worktree with git worktree remove and keeps a dirty one with a reason', async () => {
    const t = setup();
    const { repo, git } = repository(t.root);
    const runtime = t.runtime();
    const clean = runtime.workspace.create({
      isolation: 'worktree',
      path: repo,
      branch: 'task/clean',
      base: 'main',
      slug: 'task-clean',
      title: 'Clean',
    });
    const dirty = runtime.workspace.create({
      isolation: 'worktree',
      path: repo,
      branch: 'task/dirty',
      base: 'main',
      slug: 'task-dirty',
    });
    expect(clean.cwd).toBe(join(t.home, 'worktrees', 'task-clean'));
    expect(() =>
      runtime.workspace.create({
        isolation: 'worktree',
        path: repo,
        branch: 'task/other',
        base: 'main',
        slug: '../escape',
      }),
    ).toThrow(/invalid worktree folder name/);
    expect(() =>
      runtime.workspace.create({
        isolation: 'worktree',
        path: repo,
        branch: 'task/nobase',
        slug: 'nobase',
      } as unknown as WorkspaceSpec),
    ).toThrow(/invalid base/);
    expect(git('worktree', 'list')).toContain(clean.cwd);
    expect(git('branch', '--list', 'task/*')).toMatch(
      /task\/clean[\s\S]*task\/dirty/,
    );

    const a = runtime.start({
      role: 'builder',
      entry,
      workspace: clean.id!,
      prompt: 'hi',
    });
    const b = runtime.start({
      role: 'builder',
      entry,
      workspace: dirty.id!,
      prompt: 'hi',
    });
    expect(a.workspaceId).toBe(clean.id);
    const supervisor = t.supervisor();
    await until(supervisor, () =>
      [a.id, b.id].every((id) => t.store.read(id!).status === 'idle'),
    );
    expect(
      t
        .readCalls()
        .map((call) => call.cwd)
        .sort(),
    ).toEqual([clean.cwd, dirty.cwd].sort());

    writeFileSync(join(dirty.cwd!, 'work.txt'), 'not committed\n');
    runtime.archive(a.id!);
    runtime.archive(b.id!);
    expect(existsSync(clean.cwd!)).toBe(false);
    expect(git('worktree', 'list')).not.toContain(clean.cwd);
    // The branch and its commits stay; only the folder goes.
    expect(git('branch', '--list', 'task/clean')).toContain('task/clean');
    expect(existsSync(join(dirty.cwd!, 'work.txt'))).toBe(true);
    expect(t.store.read(b.id!)).toMatchObject({
      status: 'archived',
      workspaceKept: {
        path: dirty.cwd,
        reason: expect.stringMatching(
          /1 uncommitted change; commit or discard/,
        ),
      },
    });
    expect(runtime.workspace.list().map((workspace) => workspace.id)).toEqual([
      dirty.id,
    ]);
    expect(() => runtime.workspace.archive(dirty.id!)).toThrow(RuntimeError);

    // Once committed, archiving again removes it.
    spawnSync('git', ['-C', dirty.cwd!, 'add', '-A']);
    spawnSync('git', [
      '-C',
      dirty.cwd!,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '-m',
      'work',
    ]);
    runtime.archive(b.id!);
    expect(existsSync(dirty.cwd!)).toBe(false);
    expect(t.store.read(b.id!).workspaceKept).toBeUndefined();
    expect(runtime.workspace.list()).toEqual([]);
  });

  test('a worktree another live session uses stays until that one is archived too', async () => {
    const t = setup();
    const { repo } = repository(t.root);
    const runtime = t.runtime();
    const shared = runtime.workspace.create({
      isolation: 'worktree',
      path: repo,
      branch: 'task/shared',
      base: 'main',
      slug: 'task-shared',
    });
    const a = runtime.start({
      role: 'x',
      entry,
      workspace: shared.id!,
      prompt: 'a',
    }).id!;
    const b = runtime.start({
      role: 'y',
      entry,
      workspace: shared.id!,
      prompt: 'b',
    }).id!;
    // A session started on the worktree's folder itself, not its workspace ID.
    mkdirSync(join(shared.cwd!, 'sub'));
    const c = runtime.start({
      role: 'z',
      entry,
      workspace: join(shared.cwd!, 'sub'),
      prompt: 'c',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () =>
      [a, b, c].every((id) => t.store.read(id).status === 'idle'),
    );
    expect(() => runtime.workspace.archive(shared.id!)).toThrow(
      /used by session/,
    );
    runtime.archive(a);
    expect(existsSync(shared.cwd!)).toBe(true);
    expect(t.store.read(a).workspaceKept?.reason).toMatch(
      /still used by session/,
    );
    runtime.archive(b);
    expect(existsSync(shared.cwd!)).toBe(true);
    expect(t.store.read(b).workspaceKept?.reason).toContain(c);
    runtime.archive(c);
    rmSync(join(shared.cwd!, 'sub'), { recursive: true });
    runtime.archive(b);
    expect(existsSync(shared.cwd!)).toBe(false);
  });

  test('a worktree git refuses to remove stays, with git’s reason, until archived again', async () => {
    const t = setup();
    const { repo, git } = repository(t.root);
    const runtime = t.runtime();
    const locked = runtime.workspace.create({
      isolation: 'worktree',
      path: repo,
      branch: 'task/locked',
      base: 'main',
      slug: 'task-locked',
    });
    const id = runtime.start({
      role: 'x',
      entry,
      workspace: locked.id!,
      prompt: 'SLOW',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => !!t.store.read(id).turn);
    git('worktree', 'lock', locked.cwd!);
    // Archived mid-turn: the supervisor settles the workspace when the turn ends.
    runtime.archive(id, { force: true });
    await until(supervisor, () => !t.store.read(id).turn);
    expect(existsSync(locked.cwd!)).toBe(true);
    expect(t.store.read(id).workspaceKept).toEqual({
      path: locked.cwd,
      reason: expect.stringMatching(/stays: git worktree failed: .*locked/),
    });
    expect(t.lines).toEqual([]);
    git('worktree', 'unlock', locked.cwd!);
    runtime.archive(id);
    expect(existsSync(locked.cwd!)).toBe(false);
    expect(t.store.read(id).workspaceKept).toBeUndefined();
  });

  test('a local workspace is never removed', () => {
    const t = setup();
    const runtime = t.runtime();
    const local = runtime.workspace.create({
      isolation: 'local',
      path: t.work,
    });
    runtime.workspace.archive(local.id!);
    expect(existsSync(t.work)).toBe(true);
    expect(runtime.workspace.list()).toEqual([]);
  });
});

describe('the Claude Code adapter and the store', () => {
  test('the runtime and the supervisor load with no project checkout', () => {
    // The supervisor serves the whole installation: it runs with only FACTORY_HOME.
    const t = setup();
    const modules = ['runtime.ts', 'supervisor.ts', 'workspaces.ts'].map(
      (name) =>
        new URL(`../runtime/standalone/${name}`, import.meta.url).pathname,
    );
    const result = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        modules
          .map((path) => `await import(${JSON.stringify(path)});`)
          .join(''),
      ],
      {
        cwd: t.work,
        env: { PATH: process.env.PATH, HOME: t.root, FACTORY_HOME: t.home },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect([result.status, result.stderr]).toEqual([0, '']);
  });

  test('maps entries to flags and refuses what Claude Code cannot run', () => {
    const base = {
      unattended: false,
      providerSessionId: '11111111-2222-4333-8444-555555555555',
      resume: true,
      mcpConfigPath: '/h/mcp.json',
      turnFolder: '/h/turns/1',
      role: {
        mcpServers: {},
        allowedTools: [],
        disallowedTools: [],
        turnMinutes: 1,
      },
    };
    expect(
      claudeTurnArgs({
        ...base,
        entry: { provider: 'claude', mode: 'default' },
      }),
    ).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--resume',
      base.providerSessionId,
      '--permission-mode',
      'manual',
      '--strict-mcp-config',
      '--mcp-config',
      '/h/mcp.json',
    ]);
    expect(() =>
      claudeTurnArgs({ ...base, entry: { provider: 'codex' } }),
    ).toThrow(RuntimeError);
    expect(() =>
      claudeTurnArgs({
        ...base,
        entry: { provider: 'claude', thinking: 'huge' },
      }),
    ).toThrow(/no effort/);
    expect(() =>
      claudeTurnArgs({
        ...base,
        entry: { provider: 'claude', model: '--bad' },
      }),
    ).toThrow(/invalid model/);
    expect(() =>
      claudeTurnArgs({
        ...base,
        providerSessionId: '--x',
        entry: { provider: 'claude' },
      }),
    ).toThrow(/UUID/);
  });

  test('reads the session, the loaded servers, the cost and an error from stream-json', () => {
    const reading = readClaudeOutput(
      [
        '{"type":"system","subtype":"hook_started"}',
        'not json',
        '{"type":"system","subtype":"init","session_id":"s1","mcp_servers":[{"name":"docs","status":"connected"}]}',
        '{"type":"assistant","message":{"content":[{"type":"text","text":"hi"},{"type":"tool_use"}]}}',
        '{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"s1","total_cost_usd":0.5,"errors":["boom"]}',
      ].join('\n'),
    );
    expect(reading).toEqual({
      sawInit: true,
      providerSessionId: 's1',
      mcpServers: ['docs'],
      texts: ['hi'],
      result: {
        isError: true,
        sessionCostUsd: 0.5,
        subtype: 'error_during_execution',
        errors: ['boom'],
      },
    });
  });

  test('providers says whether each CLI is logged in, and start refuses a provider with no adapter', () => {
    const t = setup();
    // Antigravity's sign-in token, without which agy is not asked.
    mkdirSync(join(t.root, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(
      join(t.root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'token',
    );
    const answer =
      (claude: string, code = 0): Runner =>
      (command) =>
        command === 'claude'
          ? { code, stdout: claude, stderr: '' }
          : command === 'codex'
            ? { code: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' }
            : {
                code: 0,
                stdout:
                  'Gemini Models\tWeekly Limit Remaining\t79%\t2026-12-30T18:05:16Z\n',
                stderr: '',
              };
    expect(t.runtime(answer('{"loggedIn": true}')).providers()).toEqual([
      { provider: 'claude', available: true },
      { provider: 'codex', available: true },
      { provider: 'antigravity', available: true },
      {
        provider: 'gemini',
        available: false,
        reason: `Gemini API key missing. Run ${storeGeminiKey}`,
      },
    ]);
    expect(
      t.runtime(answer('{"loggedIn": false}')).providers()[0],
    ).toMatchObject({
      available: false,
      reason: 'the claude CLI is not logged in',
    });
    expect(
      claudeAdapter.available(
        () => ({
          code: 127,
          stdout: '',
          stderr: 'not found',
        }),
        {},
      ),
    ).toEqual({
      available: false,
      reason: 'the claude CLI is not installed',
    });
    expect(() =>
      t.runtime().start({
        role: 'r',
        entry: { provider: 'opencode' },
        workspace: t.work,
        prompt: 'x',
      }),
    ).toThrow('the standalone runtime has no opencode adapter');
    // No turn has read the account's quota yet.
    expect(t.runtime().usage()).toEqual([]);
  });

  test('start refuses a relative folder, bad labels and an empty prompt', () => {
    const t = setup();
    const runtime = t.runtime();
    const start = (over: object) =>
      runtime.start({
        role: 'r',
        entry: { provider: 'claude' },
        workspace: t.work,
        prompt: 'x',
        ...over,
      });
    expect(() => start({ workspace: 'relative' })).toThrow(/absolute folder/);
    expect(() => start({ labels: { 'bad key': 'v' } })).toThrow(
      /invalid label/,
    );
    expect(() => start({ labels: { k: 'two\nlines' } })).toThrow(/one line/);
    expect(() => start({ prompt: '  ' })).toThrow(/first prompt/);
    expect(() => runtime.inspect('../etc')).toThrow(/no standalone session/);
    expect(runtime.list()).toEqual([]);
  });

  test('a session the store does not hold is not found, and one it cannot read is not', () => {
    const t = setup();
    const runtime = t.runtime();
    const reasonOf = (id: string) => {
      try {
        runtime.inspect(id);
      } catch (error) {
        expect(error).toBeInstanceOf(RuntimeError);
        return (error as RuntimeError).reason;
      }
      return expect.unreachable();
    };
    // Before any session, there is no sessions folder to answer.
    expect(reasonOf('00000000-0000-4000-8000-000000000000')).toBe(
      'invalid-shape',
    );
    const id = runtime.start({
      role: 'r',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'x',
    }).id!;
    expect(runtime.inspect(id).id).toBe(id);
    // An ID of the right shape the store never held, or whose record went.
    expect(reasonOf('00000000-0000-4000-8000-000000000000')).toBe('not-found');
    // A folder that cannot be read says nothing of whether it holds one.
    const sessions = join(t.home, 'sessions');
    chmodSync(sessions, 0o000);
    try {
      expect(reasonOf(id)).toBe('invalid-shape');
    } finally {
      chmodSync(sessions, 0o700);
    }
    rmSync(join(sessions, `${id}.json`));
    expect(reasonOf(id)).toBe('not-found');
    // Nor does a sessions folder that is not there (a moved or unmounted
    // home): every session would read as gone.
    renameSync(sessions, `${sessions}-moved`);
    expect(reasonOf(id)).toBe('invalid-shape');
    expect(reasonOf('00000000-0000-4000-8000-000000000000')).toBe(
      'invalid-shape',
    );
    // Not an ID at all: refused, not gone.
    expect(reasonOf('../etc')).toBe('invalid-shape');
  });

  test('messages sent in the same millisecond keep their order', () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'r',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'm0',
    }).id!;
    const frozen = createSessionStore({
      home: t.home,
      env: t.env,
      // After the first message, and one millisecond for all the rest.
      now: () => new Date('2099-01-01T00:00:00Z'),
    });
    const texts = Array.from({ length: 50 }, (_, n) => `m${n + 1}`);
    for (const text of texts) frozen.enqueue(id, text, 'queue');
    expect(t.store.inbox(id).map(({ message }) => message.text)).toEqual([
      'm0',
      ...texts,
    ]);
  });

  test('records and messages are private files, and delivery puts steer and interrupt first', () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'r',
      entry: { provider: 'claude' },
      workspace: t.work,
      prompt: 'one',
    }).id!;
    const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
    expect(mode(join(t.home, 'sessions', `${id}.json`))).toBe('600');
    expect(mode(join(t.home, 'sessions'))).toBe('700');
    const inbox = readdirSync(join(t.home, 'sessions', id, 'inbox'));
    expect(inbox).toHaveLength(1);
    expect(mode(join(t.home, 'sessions', id, 'inbox', inbox[0]!))).toBe('600');
    const message = (
      behavior: 'queue' | 'steer' | 'interrupt',
      text: string,
    ) => ({ id: text, behavior, text, at: '' });
    expect(
      deliveryOrder([
        message('queue', 'q1'),
        message('steer', 's1'),
        message('queue', 'q2'),
        message('interrupt', 'i1'),
      ]).map((m) => m.text),
    ).toEqual(['s1', 'i1', 'q1', 'q2']);
    expect(turnPrompt([message('queue', 'only')])).toBe('only');
  });
});

describe('a session or workspace placed on a host (docs/plans/remote-runtime.md)', () => {
  const buildHost = {
    name: 'build-1',
    ssh: 'runner@build-1.example',
    maxTurns: 2,
    roles: ['review' as const],
    providers: ['claude'],
  };

  test('builders share turn slots with reviews and stay on their previous runner when another has more room', () => {
    const t = setup();
    const builder = {
      ...buildHost,
      providers: ['claude', 'codex'],
      roles: ['builder' as const],
    };
    writeInstallationSettings(
      t.home,
      {
        runtime: 'standalone',
        hosts: [
          buildHost,
          { ...builder, name: 'a', maxTurns: 4 },
          { ...builder, name: 'b' },
        ],
      },
      t.env,
    );
    writeFileSync(
      join(t.home, 'runtime-roles.json'),
      JSON.stringify({ version: 1, maxTurns: 1, roles: {} }),
    );
    const runtime = createStandaloneRuntime({
      home: t.home,
      run: realRunner,
      env: t.env,
      remoteCall: () => () => ({
        containers: true,
        version: 1,
        home: '/srv/build',
        release: '/srv/build/release',
      }),
    });
    const running = (host: string) => ({ status: 'running', host });
    const choose = (
      preferred?: string,
      others: ReturnType<typeof running>[] = [],
    ) =>
      sessionHosts(
        runtime,
        [running('local'), running('b'), ...others],
        t.home,
        new Date(),
        'builder',
        preferred,
      )?.place('claude')?.slot.name;
    const pass = sessionHosts(
      runtime,
      [running('local')],
      t.home,
      new Date(),
      'builder',
    )!;
    expect(pass.place('codex')).toBeUndefined();
    expect(pass.accepts({ provider: 'codex' })).toBe(false);
    expect(pass.place('claude')?.slot.name).toBe('a');
    expect(choose()).toBe('a');
    expect(choose('b')).toBe('b');
    expect(choose('b', [running('b')])).toBeUndefined();
    expect(choose(buildHost.name)).toBeUndefined();
    expect(
      choose(undefined, [running('b'), ...Array(4).fill(running('a'))]),
    ).toBeUndefined();
  });

  test('an idle runner outage needs the lead to release one session and keeps its checkout', () => {
    let at = Date.now();
    const t = setup();
    const settings = (listed: boolean) =>
      writeInstallationSettings(
        t.home,
        { runtime: 'standalone', hosts: listed ? [buildHost] : [] },
        t.env,
      );
    settings(true);
    let offline = false;
    const head = 'a'.repeat(40);
    let dirty = false;
    let busy = false;
    let failure: RunnerCallFailed | RunnerOffline | undefined;
    let checkedOut = 'topic';
    const probeArgs: string[][] = [];
    let overlap: (() => void) | undefined;
    const runtime = createStandaloneRuntime({
      home: t.home,
      run: realRunner,
      env: t.env,
      now: () => new Date(at),
      remoteCall: () => (request) => {
        const nested = overlap;
        overlap = undefined;
        nested?.();
        if (failure) throw failure;
        if (offline) throw new RunnerOffline('offline');
        if (request.op === 'work') return { work: busy ? 'busy' : null };
        if (request.op === 'git') {
          probeArgs.push(request.args);
          return {
            code: 0,
            stdout:
              '# branch.oid ' +
              head +
              '\n# branch.head ' +
              checkedOut +
              '\n' +
              (dirty ? '? changed\n' : ''),
            stderr: '',
          };
        }
        throw Error(request.op);
      },
    });
    const workspace = 'ws-aaaaaaaaaaaa';
    mkdirSync(join(t.home, 'workspaces'));
    const assigned = (branch: string) =>
      writeFileSync(
        join(t.home, 'workspaces', workspace + '.json'),
        JSON.stringify({
          version: 1,
          id: workspace,
          isolation: 'worktree',
          branch,
          host: buildHost.name,
          cwd: '/runner/work',
          createdAt: new Date(at).toISOString(),
        }),
      );
    assigned('topic');
    const spec = {
      role: 'backend-a',
      labels: { task: '1', team: 'example' },
      entry,
      host: buildHost.name,
      workspace,
      prompt: 'work',
    };
    const id = runtime.start(spec).id!;
    t.store.claim(id, 1);
    t.store.update(id, (record) => ({ ...record, status: 'idle', turns: 1 }));
    const messages: string[] = [];
    const check = () =>
      runtime.checkBuilder!(id, '1', (message) => !!messages.push(message));
    const reports: string[] = [];
    const release = (accept = false) =>
      runtime.releaseBuilder!(
        id,
        'runner gone',
        accept,
        'main',
        () => head,
        (line) => reports.push(line),
      );
    const live = trackRequest(t.home, id, process.pid);
    settings(false);
    check();
    expect(messages).toEqual([]);
    live();
    settings(true);
    busy = true;
    check();
    expect(t.store.read(id).contact?.missingSince).toBeUndefined();
    busy = false;
    check();
    expect(probeArgs[0]?.slice(0, 4)).toEqual([
      '--no-optional-locks',
      '-c',
      'core.fsmonitor=false',
      'status',
    ]);
    offline = true;
    check();
    at += 7199999;
    check();
    expect(messages).toEqual([]);
    at++;
    overlap = check;
    check();
    check();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(id);
    expect(messages[0]).toContain('255');
    expect(() =>
      runtime.releaseBuilder!(
        id,
        'not pushed',
        false,
        'main',
        () => 'b'.repeat(40),
        (line) => reports.push(line),
      ),
    ).toThrow('accept-loss');
    expect(reports).toContain('Final check: SSH connection failed (exit 255)');
    const done = trackRequest(t.home, id, process.pid);
    expect(() => release(true)).toThrow('no unreachable');
    done();
    const file = join(t.home, 'relay', 'in-flight.json');
    const saved = readFileSync(file);
    writeFileSync(file, '{');
    try {
      expect(() => release(true)).toThrow();
    } finally {
      writeFileSync(file, saved);
    }
    offline = false;
    busy = true;
    expect(() => release(true)).toThrow('runner answered');
    busy = false;
    expect(runtime.list()[0]?.unreachable).toBeUndefined();
    offline = true;
    check();
    at += 7200000;
    check();
    expect(runtime.list()[0]?.unreachable).toBe(true);
    offline = false;
    expect(() => release()).toThrow('runner answered');
    expect(runtime.list()[0]?.unreachable).toBeUndefined();
    check();
    expect(runtime.list()[0]?.unreachable).toBeUndefined();
    settings(false);
    check();
    expect(messages).toHaveLength(3);
    expect(messages[2]).toContain('removed from settings');
    expect(() =>
      runtime.releaseBuilder!(
        id,
        'lost',
        false,
        'main',
        () => undefined,
        () => {},
      ),
    ).toThrow('accept-loss');
    settings(true);
    dirty = true;
    check();
    settings(false);
    check();
    expect(() => release()).toThrow('accept-loss');
    release(true);
    expect(reports).toContain('Final check: runner removed from settings');
    settings(true);
    expect(runtime.send(id, 'another turn').delivered).toBe(false);
    expect(runtime.list()).toEqual([]);
    expect(t.store.read(id).released?.reason).toBe('runner gone');
    expect(readFileSync(t.store.logPath(id), 'utf8')).toContain(
      'released by lead: runner gone',
    );
    const next = runtime.start(spec).id!;
    expect(runtime.send(next, 'continue').delivered).toBe(true);
    t.store.claim(next, 1);
    t.store.update(next, (record) => ({ ...record, status: 'idle', turns: 1 }));
    expect(() =>
      runtime.releaseBuilder!(
        next,
        'lost',
        false,
        'main',
        () => head,
        () => {},
      ),
    ).toThrow();
    dirty = false;
    const sample = () => runtime.checkBuilder!(next, '1', () => true);
    sample();
    offline = true;
    sample();
    at += 7200000;
    sample();
    runtime.releaseBuilder!(
      next,
      'lost',
      false,
      'main',
      () => head,
      () => {},
    );
    expect(t.store.read(next).released).toMatchObject({
      branch: 'topic',
      head,
      acceptedLoss: false,
    });
    offline = false;
    const fresh = () => {
      const subject = runtime.start(spec).id!;
      t.store.claim(subject, 1);
      t.store.update(subject, (record) => ({
        ...record,
        turns: 1,
        status: 'idle',
      }));
      return subject;
    };
    for (const condition of ['timeout', 'daemon'] as const) {
      const subject = fresh();
      const alert = vi.fn<(message: string) => boolean>(() => true);
      const inspect = () => runtime.checkBuilder!(subject, '1', alert);
      failure = new RunnerCallFailed(condition);
      inspect();
      at += 7200000;
      inspect();
      const detail =
        condition === 'daemon' ? 'daemon is unavailable' : 'timed out';
      expect(alert.mock.calls[0]).toEqual([expect.stringContaining(detail)]);
      expect(alert.mock.calls[0]![0]).toContain('Release is blocked');
      expect(alert.mock.calls[0]![0]).not.toContain('release-builder');
      expect(t.store.read(subject).contact?.missingSince).toBeUndefined();
      expect(
        runtime.list().find((one) => one.id === subject)?.unreachable,
      ).toBeUndefined();
      const output = vi.fn();
      expect(() =>
        runtime.releaseBuilder!(
          subject,
          'offline',
          true,
          'main',
          () => head,
          output,
        ),
      ).toThrow(detail);
      expect(output).toHaveBeenCalledWith(expect.stringContaining(detail));
      expect(t.store.read(subject).status).toBe('idle');
      const lost = condition === 'daemon' ? 'master' : 'connection';
      failure = new RunnerOffline('SSH offline', lost);
      // An immediate disconnect during a manual retry cannot spend the daemon wait.
      const decide = () =>
        runtime.releaseBuilder!(
          subject,
          'offline',
          true,
          'main',
          () => head,
          output,
        );
      expect(decide).toThrow(detail);
      inspect();
      at += 7199999;
      inspect();
      expect(alert).toHaveBeenCalledTimes(1);
      expect(decide).toThrow('no unreachable');
      expect(t.store.read(subject).status).toBe('idle');
      at++;
      inspect();
      inspect();
      expect(alert).toHaveBeenCalledTimes(2);
      expect(alert.mock.calls[1]).toEqual([
        expect.stringContaining('crewmill release-builder ' + subject),
      ]);
      expect(t.store.read(subject).contact?.unreachable).toBe(true);
      // The final check can also see the daemon answer SSH before recycle does.
      failure = new RunnerCallFailed(condition);
      expect(decide).toThrow(detail);
      expect(t.store.read(subject).contact?.unreachable).toBeUndefined();
      expect(t.store.read(subject).contact?.missingSince).toBeUndefined();
      settings(false);
      inspect();
      expect(alert).toHaveBeenCalledTimes(3);
      expect(alert.mock.calls[2]).toEqual([
        expect.stringContaining('removed from settings'),
      ]);
      settings(true);
      failure = undefined;
      inspect();
      expect(t.store.read(subject).contact?.notified).toBeUndefined();
    }
    for (const [expected, checkout, pushed] of [
      ['topic', 'topic', 'b'.repeat(40)],
      ['topic', 'main', head],
      ['topic', 'elsewhere', head],
      ['main', 'main', head],
    ] as const) {
      assigned(expected);
      checkedOut = checkout;
      const subject = fresh();
      const inspect = () => runtime.checkBuilder!(subject, '1', () => true);
      inspect();
      expect(t.store.read(subject).contact?.dirty).toBe(false);
      offline = true;
      inspect();
      at += 7200000;
      inspect();
      const upstream = vi.fn(() => pushed);
      const decide = (accept: boolean) =>
        runtime.releaseBuilder!(
          subject,
          'runner lost',
          accept,
          'main',
          upstream,
          () => {},
        );
      expect(() => decide(false)).toThrow('accept-loss');
      decide(true);
      const released = t.store.read(subject).released!;
      expect(released.acceptedLoss).toBe(true);
      if (expected === 'main') {
        expect(upstream).not.toHaveBeenCalled();
        expect(released.branch).toBeUndefined();
      } else {
        expect(upstream).toHaveBeenCalledWith('topic');
        expect(released.branch).toBe('topic');
      }
      offline = false;
    }
    const unknown = fresh();
    t.store.update(unknown, (record) => ({
      ...record,
      workspaceId: undefined,
    }));
    settings(false);
    runtime.checkBuilder!(unknown, '1', () => true);
    const allow = (yes: boolean) =>
      runtime.releaseBuilder!(
        unknown,
        'missing checkout',
        yes,
        'main',
        () => head,
        () => {},
      );
    expect(() => allow(false)).toThrow('accept-loss');
    allow(true);
    expect(t.store.read(unknown).released?.acceptedLoss).toBe(true);
    settings(true);
    assigned('topic');
    checkedOut = 'topic';
    const missing = fresh();
    const master = vi.fn(() => true);
    runtime.checkBuilder!(missing, '1', master);
    failure = new RunnerOffline('no relay', 'master');
    runtime.checkBuilder!(missing, '1', master);
    at += 7200000;
    runtime.checkBuilder!(missing, '1', master);
    expect(master.mock.calls).toHaveLength(1);
    expect(master.mock.calls[0]).toEqual([
      expect.stringContaining('no SSH master'),
    ]);
    const lines: string[] = [];
    runtime.releaseBuilder!(
      missing,
      'master gone',
      false,
      'main',
      () => head,
      (line) => lines.push(line),
    );
    expect(lines).toContain('Final check: no SSH master connection');
    failure = undefined;
    expect(t.store.claim(id, 2)).toEqual([]);
    expect(runtime.resume(id, 'work').delivered).toBe(false);
  });

  test('places a worktree on its runner and settles it after the last user, keeping dirty changes', async () => {
    const t = setup();
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [buildHost] },
      t.env,
    );
    const home = join(t.root, 'runner');
    const invoke = handler(home);
    let offline = false;
    let drop = false;
    const repo = join(home, 'checkouts', 'factory');
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', repo, ...args], {
        encoding: 'utf8',
      });
      if (result.status !== 0) throw Error(result.stderr);
    };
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
    git('remote', 'add', 'origin', 'crewmill::factory');
    let work: unknown = null;
    const runtime = createStandaloneRuntime({
      home: t.home,
      run: realRunner,
      env: t.env,
      remoteCall: () => (request) => {
        if (offline) throw new RunnerOffline('offline');
        if (request.op === 'work') {
          if (work instanceof Error) throw work;
          if (work === 'bad-json') return runnerReply('{');
          return { work };
        }
        if (request.op === 'remove' && drop) {
          invoke(request);
          throw Error('lost response');
        }
        if (request.op === 'git' && request.args[0] === 'fetch') {
          expect(request.token).toBeTruthy();
          expect(request.cwd).toBe(repo);
          expect(request.args[2]).toBe('origin');
          // The relay test exercises the real remote helper. Supply its upstream locally here.
          const moving = request.args[3]?.endsWith(':refs/heads/saved');
          return invoke({
            ...request,
            args: [
              'fetch',
              repo,
              moving ? 'refs/heads/main:refs/heads/saved' : request.args[3]!,
            ],
          });
        }
        return invoke(request);
      },
    });
    const spec = {
      host: buildHost.name,
      isolation: 'worktree' as const,
      path: '/installation-only',
      base: 'origin/main',
      branch: 'topic',
      slug: 'work',
    };
    const ws = runtime.workspace.create(spec);
    const retry = () =>
      runtime.workspace.create({
        ...spec,
        slug: 'retry',
        branch: 'saved',
        base: 'origin/saved',
      });
    const opened = retry();
    expect(() => retry()).toThrow();
    runtime.workspace.archive(opened.id!);
    const retryAgain = retry();
    expect(retryAgain.cwd).toBe(opened.cwd);
    git(
      '-C',
      retryAgain.cwd!,
      '-c',
      'user.email=t@example.org',
      '-c',
      'user.name=t',
      'commit',
      '--allow-empty',
      '-m',
      'only on this runner',
    );
    const localHead = spawnSync('git', ['-C', repo, 'rev-parse', 'saved'], {
      encoding: 'utf8',
    });
    expect(localHead.status).toBe(0);
    runtime.workspace.archive(retryAgain.id!);
    expect(() => retry()).toThrow();
    const after = spawnSync('git', ['-C', repo, 'rev-parse', 'saved'], {
      encoding: 'utf8',
    });
    expect(after.stdout).toBe(localHead.stdout);
    const cwd = join(home, 'worktrees', 'work');
    expect(runtime.workspace.list()).toEqual([
      expect.objectContaining({ cwd, host: buildHost.name }),
    ]);
    const session = () =>
      runtime.start({
        host: buildHost.name,
        role: 'reviewer',
        entry,
        workspace: ws.id!,
        prompt: 'review',
      }).id!;
    const first = session();
    const second = session();
    expect(t.store.read(first)).toMatchObject({
      cwd,
      workspaceId: ws.id,
      host: buildHost.name,
    });
    expect(() =>
      runtime.start({
        role: 'reviewer',
        entry,
        workspace: ws.id!,
        prompt: 'review',
      }),
    ).toThrow('another host');
    const successor = runtime.workspace.create({
      isolation: 'local',
      path: cwd,
      host: buildHost.name,
    });
    expect(successor).toMatchObject({
      cwd,
      host: buildHost.name,
      branch: 'topic',
    });
    const local = runtime.start({
      role: 'reviewer',
      entry,
      workspace: cwd,
      prompt: 'local review',
    }).id!;
    expect(t.store.read(local)).not.toHaveProperty('host');
    const builder = runtime.start({
      role: 'backend-a',
      labels: { task: '1' },
      entry,
      host: buildHost.name,
      workspace: successor.id!,
      prompt: 'work',
    }).id!;
    work = { pid: 42, what: 'a test' };
    expect(() => runtime.archive(builder)).toThrow('runner or relay');
    for (const refusal of [
      new RunnerRefusal('refused'),
      'bad-json',
      new Error('invalid reply'),
    ]) {
      work = refusal;
      expect(runtime.remoteWork?.(builder)).toBe('unread');
    }
    work = 'unread';
    expect(() => runtime.archive(builder)).toThrow('runner or relay');
    work = null;
    offline = true;
    expect(() => runtime.archive(builder)).toThrow('runner or relay');
    offline = false;
    const forced = runtime.start({
      role: 'backend-a',
      labels: { task: '1' },
      host: buildHost.name,
      entry,
      workspace: successor.id!,
      prompt: 'stop this builder',
    }).id!;
    t.store.update(forced, (one) => ({
      ...one,
      turns: 1,
      status: 'running',
      turn: {
        n: 1,
        pid: 42,
        startedAt: one.createdAt,
        deadline: one.createdAt,
      },
    }));
    expect(() => runtime.archive(forced)).toThrow('runner or relay');
    const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    const exited = once(child, 'exit');
    try {
      const finish = trackRequest(t.home, forced, child.pid!);
      const ledger = join(t.home, 'relay', 'in-flight.json');
      const saved = readFileSync(ledger);
      writeFileSync(ledger, '{');
      const stop = () =>
        runtime.archive(forced, { force: true, keepWorkspace: true });
      expect(stop).toThrow(RuntimeError);
      expect(t.store.read(forced).status).toBe('archived');
      writeFileSync(ledger, saved);
      stop();
      await vi.waitFor(() => expect(child.signalCode).toBe('SIGKILL'));
      finish();
    } finally {
      child.kill();
      await exited;
    }
    expect(t.store.read(forced)).toMatchObject({
      status: 'archived',
      turn: { n: 1 },
      keepWorkspace: true,
    });
    t.store.update(forced, (one) => ({ ...one, turn: undefined }));
    runtime.archive(forced);
    const finished = trackRequest(t.home, builder, process.pid);
    expect(relayBusy(t.home, builder)).toBe(true);
    expect(() => runtime.archive(builder)).toThrow('runner or relay');
    finished();
    expect(runtime.remoteWork?.(builder)).toBe('free');
    const lostAt = new Date(Date.now() - 3 * 3600000).toISOString();
    t.store.update(builder, (current) => ({
      ...current,
      held: 'host-unreachable',
      status: 'failed',
      lastTurn: { n: 1, outcome: 'lost', endedAt: lostAt, costUsd: 0 },
    }));
    offline = true;
    expect(runtime.list().find((one) => one.id === builder)).toMatchObject({
      held: 'host-unreachable',
      heldAt: lostAt,
      host: buildHost.name,
    });
    const end = trackRequest(t.home, builder, process.pid);
    expect(() => runtime.archive(builder)).toThrow('runner or relay');
    end();
    runtime.archive(builder);
    offline = false;
    runtime.archive(first);
    expect(existsSync(cwd)).toBe(true);
    writeFileSync(join(cwd, 'dirty'), 'changed');
    runtime.archive(second);
    expect(t.store.read(second).workspaceKept?.reason).toContain('dirty');
    expect(existsSync(join(cwd, 'dirty'))).toBe(true);
    rmSync(join(cwd, 'dirty'));
    offline = true;
    runtime.archive(second);
    expect(existsSync(cwd)).toBe(true);
    expect(runtime.workspace.list()).toHaveLength(1);
    offline = false;
    drop = true;
    runtime.archive(second);
    expect(existsSync(cwd)).toBe(false);
    expect(runtime.workspace.list()).toHaveLength(1);
    drop = false;
    runtime.archive(second);
    expect(existsSync(cwd)).toBe(false);
    expect(runtime.workspace.list()).toEqual([]);
    // A lost reply after add can leave a clean worktree with no record.
    const orphan = join(home, 'worktrees', 'orphan');
    const dirty = join(home, 'worktrees', 'dirty');
    for (const folder of [orphan, dirty])
      git('worktree', 'add', '--detach', folder, 'main');
    writeFileSync(join(dirty, 'change'), 'keep');
    const scratch = join(home, 'scratch');
    const old = join(scratch, 'old');
    const recent = join(scratch, 'recent');
    const checkout = join(scratch, 'checkout');
    const lines: string[] = [];
    let dirtyAtRemoval = false;
    const candidates = remoteCandidates(
      t.home,
      t.store,
      createWorkspaceStore({ home: t.home, run: realRunner, env: t.env }),
      new Date(),
      (line) => lines.push(line),
      () => (req) =>
        req.op === 'scratch'
          ? {
              worktrees: [orphan, dirty],
              scratch: [
                { path: old, newest: 1 },
                { path: recent, newest: Date.now() },
                { path: checkout, newest: 0, keep: 'holds a git checkout' },
              ],
            }
          : req.op === 'remove' && dirtyAtRemoval
            ? { removed: false, dirty: true }
            : invoke(req),
      () => '',
    );
    expect(candidates.map((one) => JSON.parse(one.key)[1])).toEqual([
      old,
      orphan,
    ]);
    expect(lines.join(' ')).toMatch(
      /changed in the last 24 h.*holds a git checkout.*uncommitted changes/,
    );
    const remove = candidates[1]!.remove;
    const owner = runtime.start({
      host: buildHost.name,
      role: 'reviewer',
      entry,
      workspace: orphan,
      prompt: 'review',
    }).id!;
    expect(remove).toThrow('now owned');
    runtime.archive(owner);
    const oldHead = spawnSync('git', ['-C', orphan, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).stdout.trim();
    const commit = spawnSync('git', [
      '-C',
      orphan,
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--allow-empty',
      '-qm',
      'moved',
    ]);
    expect(commit.status).toBe(0);
    expect(remove).toThrow('changed');
    expect(existsSync(orphan)).toBe(true);
    expect(
      spawnSync('git', ['-C', orphan, 'switch', '--detach', oldHead]).status,
    ).toBe(0);
    dirtyAtRemoval = true;
    expect(remove).toThrow('worktree became dirty');
    expect(existsSync(orphan)).toBe(true);
    dirtyAtRemoval = false;
    remove();
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(dirty)).toBe(true);
  });

  test('remote placement: unlisted as invalid, listed sessions retry SSH and local isolation is refused', () => {
    const t = setup();
    const runtime = t.runtime();
    const spec = {
      role: 'reviewer',
      entry,
      workspace: t.work,
      prompt: 'review',
    };
    const reason = (act: () => unknown) => {
      try {
        act();
      } catch (error) {
        expect(error).toBeInstanceOf(RuntimeError);
        return [(error as RuntimeError).reason, (error as Error).message];
      }
      throw new Error('not refused');
    };
    // No settings file lists it.
    expect(reason(() => runtime.start({ ...spec, host: 'build-1' }))).toEqual([
      'invalid-shape',
      'no host "build-1" is listed in installation-settings.json',
    ]);
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [buildHost] },
      t.env,
    );
    expect(reason(() => runtime.start({ ...spec, host: 'build-2' }))).toEqual([
      'invalid-shape',
      'no host "build-2" is listed in installation-settings.json',
    ]);
    const workspace: WorkspaceSpec = {
      isolation: 'local',
      path: t.work,
      host: 'build-1',
    };
    const workspaceNotYet = [
      'not-implemented',
      "the standalone runtime cannot run workspaces on host build-1 yet: it runs them only on this installation's host (local)",
    ];
    expect(reason(() => runtime.workspace.create(workspace))).toEqual(
      workspaceNotYet,
    );
    expect(
      reason(() =>
        runtime.describe({ kind: 'workspace.create', spec: workspace }),
      ),
    ).toEqual(workspaceNotYet);
    expect(runtime.list({ includeArchived: true })).toEqual([]);
    expect(runtime.workspace.list()).toEqual([]);
    expect(existsSync(join(t.home, 'sessions'))).toBe(false);

    const runner = join(t.home, 'runner');
    const placed = createStandaloneRuntime({
      home: t.home,
      run: realRunner,
      env: t.env,
      remoteCall: () => () => ({
        version: 1,
        home: runner,
        release: join(runner, 'release'),
      }),
    });
    const folder = 'review-22222222-2222-4222-8222-222222222222';
    for (const path of [
      join(runner, folder),
      join(runner, 'scratch', 'nested', folder),
      join(runner, 'scratch', '..', folder),
    ]) {
      expect(() => placed.workspace.create({ ...workspace, path })).toThrow(
        'a runner needs a review folder under scratch',
      );
    }
    expect(placed.workspace.list()).toEqual([]);

    // `local`, named or not, is this host, as before: the listing names no host.
    const id = runtime.start({ ...spec, host: 'local' }).id!;
    const opened = runtime.workspace.create({
      isolation: 'local',
      path: t.work,
      host: 'local',
    });
    expect(runtime.list()[0]).not.toHaveProperty('host');
    expect(opened).not.toHaveProperty('host');
    expect(t.store.read(id)).not.toHaveProperty('host');
  });

  test('listed sessions start and retry unreachable SSH destinations', () => {
    const t = setup();
    const runtime = t.runtime();
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [buildHost] },
      t.env,
    );
    const spec = {
      role: 'reviewer',
      entry,
      workspace: t.work,
      prompt: 'review',
    };
    const remote = { ...spec, host: 'build-1' };
    expect(runtime.describe({ kind: 'start', spec: remote })).toBeTruthy();
    const started = runtime.start(remote);
    expect(runtime.list().find((r) => r.id === started.id)?.host).toBe(
      'build-1',
    );
    const lines: string[] = [];
    const supervisor = new Supervisor({
      home: t.home,
      say: (line) => lines.push(line),
      remoteCall: () => () => {
        throw Error('SSH unreachable');
      },
    });
    supervisor.tick();
    supervisor.tick();
    expect(
      lines.filter((line) => String(line).includes('SSH unreachable')),
    ).toHaveLength(2);
    expect(supervisor.store.inbox(started.id!)).toHaveLength(1);
  });
  test.each(['reviewer', 'builder'])(
    'remote %s recovers a lost start, restart and dropped poll, then retries a missing result',
    async (role) => {
      const t = setup();
      const runtime = t.runtime();
      writeInstallationSettings(
        t.home,
        { runtime: 'standalone', hosts: [buildHost] },
        t.env,
      );
      const handle = handler(t.work, 100);
      const cli = join(t.work, 'cli');
      standIn(
        cli,
        `#!/bin/sh
if mkdir once; then exit 1; fi
head -c 70000 /dev/zero | tr '\\000' ' ' 
head -c 70000 /dev/zero >&2
echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.01,"result":"done"}'
`,
      );
      const id = runtime.start({
        role,
        entry,
        workspace: t.work,
        prompt: 'review',
        host: buildHost.name,
      }).id!;
      let lost = true,
        drop = true;
      const call: RemoteCall = (request) => {
        const result = handle(request);
        if (request.op === 'start' && lost) {
          lost = false;
          throw Error('lost start');
        }
        if (request.op === 'batch' && drop) {
          drop = false;
          throw Error('lost poll');
        }
        return result;
      };
      const create = () =>
        new Supervisor({
          home: t.home,
          command: () => cli,
          remoteCall: () => call,
          say: () => {},
        });
      create().tick();
      expect(t.store.read(id).turn?.starting).toBeDefined();
      const next = create();
      next.tick();
      expect(t.store.read(id).turn?.n).toBe(1);
      await until(next, () => t.store.read(id).status === 'idle');
      expect(t.store.read(id)).toMatchObject({
        turns: 2,
        costUsd: 0.01,
        lastTurn: { outcome: 'completed' },
      });
      expect(
        readFileSync(join(t.store.turnPath(id, 2), 'output.jsonl'), 'utf8')
          .trim()
          .split('\n'),
      ).toHaveLength(1);
      for (const file of ['output.jsonl', 'stderr.log']) {
        const local = join(t.store.turnPath(id, 2), file);
        expect(
          readFileSync(local).equals(
            readFileSync(join(t.work, 'sessions', id, 'turns', '2', file)),
          ),
        ).toBe(true);
        expect(statSync(local).size).toBeGreaterThan(65536);
        expect(statSync(local).mode & 0o777).toBe(0o600);
      }
      const log = readFileSync(t.store.logPath(id), 'utf8');
      expect(log).toContain('turn 2 started');
      expect(log).toContain('turn 2 completed');
      expect(log).toContain('review');
    },
  );
  test('a remote session opens its shared files where its prompt names them, and its handover comes back to the installation', async () => {
    const t = setup();
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [buildHost] },
      t.env,
    );
    const handle = handler(t.work, 100);
    const call: RemoteCall = (request) => handle(request);
    const runtime = createStandaloneRuntime({
      home: t.home,
      run: realRunner,
      env: t.env,
      remoteCall: () => call,
    });
    const program = join(t.root, 'program');
    mkdirSync(join(program, 'handover'), { recursive: true });
    const handover = join(program, 'handover', 'backend-a.md');
    const saved = join(t.home, 'task-handovers', 'issue-7-old.md');
    mkdirSync(join(t.home, 'task-handovers'));
    writeFileSync(handover, 'current\n');
    writeFileSync(saved, 'saved\n');
    // The CLI on the host opens only the paths its prompt names.
    const cli = join(t.root, 'remote-cli');
    standIn(
      cli,
      `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
const read = /READ (\\S+)/.exec(prompt)[1];
const write = /WRITE (\\S+)/.exec(prompt)[1];
fs.appendFileSync(write, 'session read: ' + fs.readFileSync(read, 'utf8'));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01, result: 'done' }));
`,
    );
    const paths = runtime.paths!(buildHost.name);
    expect(runtime.paths!('local').file(handover)).toBe(handover);
    const there = { saved: paths.file(saved), handover: paths.file(handover) };
    expect(there).toEqual({
      saved: join(t.work, 'shared', saved),
      handover: join(t.work, 'shared', handover),
    });
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: t.work,
      host: buildHost.name,
      files: [
        { path: handover, direction: 'both' },
        { path: saved, direction: 'in' },
      ],
      prompt: `READ ${there.saved}\nWRITE ${there.handover}`,
    }).id!;
    expect(t.store.read(id).files).toEqual([
      { path: handover, direction: 'both' },
      { path: saved, direction: 'in' },
    ]);
    const supervisor = new Supervisor({
      home: t.home,
      command: () => cli,
      remoteCall: () => call,
      say: () => {},
    });
    await until(supervisor, () => t.store.read(id).status === 'idle');
    expect(t.store.read(id).lastTurn?.outcome).toBe('completed');
    expect(readFileSync(handover, 'utf8')).toBe(
      'current\nsession read: saved\n',
    );
    // An in file never comes back.
    writeFileSync(there.saved, 'changed on the host\n');

    // Between turns the installation's copy wins and goes out with the next start.
    writeFileSync(handover, 'rewritten between turns\n');
    writeFileSync(saved, 'saved again\n');
    runtime.send(id, `READ ${there.saved}\nWRITE ${there.handover}`);
    await until(
      supervisor,
      () => t.store.read(id).status === 'idle' && t.store.read(id).turns === 2,
    );
    expect(readFileSync(handover, 'utf8')).toBe(
      'rewritten between turns\nsession read: saved again\n',
    );
    expect(readFileSync(saved, 'utf8')).toBe('saved again\n');
    expect(readFileSync(t.store.logPath(id), 'utf8')).not.toContain(
      'shared file',
    );
  });

  test('an outage holds a turn only after its deadline and grace, then the runner recovers', () => {
    const t = setup();
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [buildHost] },
      t.env,
    );
    const id = t.runtime().start({
      role: 'reviewer',
      entry,
      workspace: t.work,
      prompt: 'review',
      host: buildHost.name,
    }).id!;
    const handle = handler(t.work, 100);
    let now = new Date();
    let down = false;
    const supervisor = new Supervisor({
      home: t.home,
      now: () => now,
      say: () => {},
      command: () => '/usr/bin/true',
      remoteCall: () => (request) => {
        if (down) throw Error('offline');
        return handle(request);
      },
    });
    supervisor.tick();
    down = true;
    const deadline = Date.parse(t.store.read(id).turn!.deadline);
    now = new Date(deadline + 599999);
    supervisor.tick();
    expect(t.store.read(id).held).toBeUndefined();
    now = new Date(deadline + 600001);
    supervisor.tick();
    expect(t.store.read(id).held).toBe('host-unreachable');
    expect(t.store.read(id).turn).toBeUndefined();
    expect(t.store.read(id).lastTurn?.outcome).toBe('lost');
    expect(t.store.read(id).status).toBe('failed');
    expect(readFileSync(t.store.logPath(id), 'utf8')).toContain(
      'host-unreachable',
    );
    expect(t.store.inbox(id).map((m) => m.message.text)).toEqual(['review']);
    expect(t.runtime().list()[0]?.status).toBe('error');
    down = false;
    supervisor.tick();
    expect(t.store.read(id).held).toBe('host-unreachable');
    expect(t.store.read(id).pendingStop).toBeUndefined();
    t.runtime().resume(id, 'resume');
    supervisor.tick();
    expect(t.store.read(id).turn?.n).toBe(2);
  });

  // The bounds on a remote turn (docs/plans/remote-runtime.md, "Bounds on a
  // remote turn"): a host that answers that a turn still runs, or that hands
  // over output, for ever, holds neither a slot nor the installation's disk.
  const onlyHost = { ...buildHost, maxTurns: 1 };
  const placeTwo = (t: ReturnType<typeof setup>) => {
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [onlyHost] },
      t.env,
    );
    const start = (prompt: string) =>
      t.runtime().start({
        role: 'reviewer',
        entry,
        workspace: t.work,
        prompt,
        host: onlyHost.name,
      }).id!;
    return [start('first'), start('second')] as const;
  };

  test('a turn that outlives SIGKILL holds its session after the kill grace, frees its slot, and keeps its stop key until the host answers', () => {
    const t = setup();
    const [stuck, other] = placeTwo(t);
    let now = new Date();
    let down = false;
    // The sessions whose turn the runner answers still runs after a SIGKILL.
    const ignores = new Set([stuck]);
    const signals: string[] = [];
    const call: RemoteCall = (request) => {
      if (down) throw Error('offline');
      switch (request.op) {
        case 'hello':
          return { version: 1, home: t.work };
        case 'start':
          return { pid: 100 };
        case 'batch':
          return request.turns.map((cursor) => ({
            ...cursor,
            data: {
              running: true,
              output: '',
              stderr: '',
              outputSize: cursor.output,
              stderrSize: cursor.stderr,
            },
          }));
        case 'signal':
          signals.push(`${request.turn.session} ${request.signal}`);
          return { pid: 100, running: ignores.has(request.turn.session) };
      }
      throw Error('unexpected request');
    };
    const create = () =>
      new Supervisor({
        home: t.home,
        now: () => now,
        say: () => {},
        stopGraceMs: 10_000,
        remoteCall: () => call,
      });
    const supervisor = create();
    supervisor.tick();
    expect(t.store.read(stuck).turn?.n).toBe(1);
    expect(t.store.read(other).turn).toBeUndefined();
    const deadline = Date.parse(t.store.read(stuck).turn!.deadline);
    now = new Date(deadline);
    supervisor.tick();
    now = new Date(deadline + 10_000);
    supervisor.tick();
    expect(signals).toEqual([`${stuck} SIGTERM`, `${stuck} SIGKILL`]);
    expect(t.store.read(stuck).turn?.stopping?.killedAt).toBe(
      now.toISOString(),
    );
    // A restart neither renews the kill grace nor ends it early.
    const restarted = create();
    now = new Date(deadline + 10_000 + 59_999);
    restarted.tick();
    expect(t.store.read(stuck).turn?.n).toBe(1);
    expect(t.store.read(other).turn).toBeUndefined();

    now = new Date(deadline + 10_000 + 60_000);
    restarted.tick();
    const held = t.store.read(stuck);
    expect(held.turn).toBeUndefined();
    expect(held).toMatchObject({
      status: 'failed',
      pendingStop: 1,
      held: 'turn 1 still ran on host build-1 60 seconds after SIGKILL: stopped waiting for it',
      lastTurn: { n: 1, outcome: 'lost' },
    });
    expect(
      t
        .runtime()
        .list()
        .find((r) => r.id === stuck)?.status,
    ).toBe('error');
    expect(readFileSync(t.store.logPath(stuck), 'utf8')).toContain(
      'turn 1 lost: turn 1 still ran on host build-1 60 seconds after SIGKILL',
    );
    expect(t.store.inbox(stuck).map((m) => m.message.text)).toEqual(['first']);
    // The freed slot goes to the other session in the same tick.
    expect(t.store.read(other).turn?.n).toBe(1);

    // The stop key: SIGKILL to it at the next tick, and again once a kill
    // grace while the host answers that the turn still runs.
    signals.length = 0;
    restarted.tick();
    restarted.tick();
    expect(signals).toEqual([`${stuck} SIGKILL`]);
    expect(t.store.read(stuck).pendingStop).toBe(1);
    now = new Date(now.getTime() + 60_000);
    restarted.tick();
    expect(signals).toEqual([`${stuck} SIGKILL`, `${stuck} SIGKILL`]);
    // An unreachable host keeps the key for the reconnect.
    now = new Date(now.getTime() + 60_000);
    down = true;
    restarted.tick();
    expect(t.store.read(stuck).pendingStop).toBe(1);
    down = false;
    ignores.delete(stuck);
    restarted.tick();
    expect(signals).toHaveLength(3);
    expect(t.store.read(stuck).pendingStop).toBeUndefined();
    expect(readFileSync(t.store.logPath(stuck), 'utf8')).toContain(
      'turn 1: host build-1 answers that it no longer runs',
    );
  });

  test('a host whose every signal fails still meets the kill grace, and its stop key waits for an answer', () => {
    const t = setup();
    const [stuck, other] = placeTwo(t);
    let now = new Date();
    const lines: string[] = [];
    let answer: unknown = 'not an answer';
    const supervisor = new Supervisor({
      home: t.home,
      now: () => now,
      say: (line) => lines.push(line),
      stopGraceMs: 10_000,
      remoteCall: () => (request) => {
        switch (request.op) {
          case 'hello':
            return { version: 1, home: t.work };
          case 'start':
            return { pid: 100 };
          case 'batch':
            return request.turns.map((cursor) => ({
              ...cursor,
              data: {
                running: true,
                output: '',
                stderr: '',
                outputSize: cursor.output,
                stderrSize: cursor.stderr,
              },
            }));
          case 'signal':
            return answer;
        }
        throw Error('unexpected request');
      },
    });
    supervisor.tick();
    const deadline = Date.parse(t.store.read(stuck).turn!.deadline);
    now = new Date(deadline);
    supervisor.tick();
    expect(t.store.read(stuck).turn?.stopping?.at).toBe(now.toISOString());
    now = new Date(deadline + 10_000);
    supervisor.tick();
    expect(t.store.read(stuck).turn?.stopping?.killedAt).toBe(
      now.toISOString(),
    );
    expect(
      lines.filter((line) => line.includes('invalid signal answer')),
    ).toEqual([
      `session ${stuck} on host build-1: SIGTERM to turn 1 failed: invalid signal answer`,
      `session ${stuck} on host build-1: SIGKILL to turn 1 failed: invalid signal answer`,
    ]);
    now = new Date(deadline + 70_000);
    supervisor.tick();
    expect(t.store.read(stuck)).toMatchObject({
      pendingStop: 1,
      held: 'turn 1 still ran on host build-1 60 seconds after SIGKILL: stopped waiting for it',
    });
    expect(t.store.read(other).turn?.n).toBe(1);
    // A malformed answer to the stop key keeps it.
    supervisor.tick();
    expect(t.store.read(stuck).pendingStop).toBe(1);
    answer = { pid: 100, running: false };
    supervisor.tick();
    expect(t.store.read(stuck).pendingStop).toBeUndefined();
  });

  test('an endless full stream stops at its cap with what arrived kept, and the runner kills it through the stop key', async () => {
    const t = setup();
    const [endless, other] = placeTwo(t);
    const handle = handler(t.work, 100);
    const cli = join(t.work, 'cli');
    const gate = join(t.work, 'flood');
    const shGate = `'${gate.replaceAll("'", `'\\''`)}'`;
    standIn(
      cli,
      `#!/bin/sh
case "$(cat)" in
  *first*)
    head -c 32768 /dev/zero | tr '\\000' ' '; echo
    while [ ! -f ${shGate} ]; do sleep 0.01; done
    while :; do head -c 32768 /dev/zero | tr '\\000' ' '; echo; sleep 0.02; done
    ;;
esac
echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.01,"result":"done"}'
`,
    );
    const cap = 256 * 1024;
    let stops = 0;
    const supervisor = new Supervisor({
      home: t.home,
      command: () => cli,
      say: () => {},
      remoteLimits: { outputBytes: cap, killGraceMs: 100 },
      remoteCall: () => (request) => {
        if (request.op === 'signal') stops++;
        return handle(request);
      },
    });
    try {
      // Wait for at least one chunk to land locally before unleashing the
      // endless loop so a slow first poll cannot cross the cap on an empty file.
      const keptPath = join(t.store.turnPath(endless, 1), 'output.jsonl');
      await until(
        supervisor,
        () => existsSync(keptPath) && statSync(keptPath).size > 0,
      );
      writeFileSync(gate, '');
      await until(supervisor, () => !!t.store.read(endless).held);
      const record = t.store.read(endless);
      expect(record.turn).toBeUndefined();
      expect(record.held).toBe(
        'turn 1 on host build-1 wrote more than the 256 KiB cap on its output.jsonl: stopped it and kept what arrived',
      );
      // Bounded: no byte past the cap, and every byte kept is the runner's own.
      const kept = readFileSync(keptPath);
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.length).toBeLessThanOrEqual(cap);
      const spool = join(t.work, 'sessions', endless, 'turns', '1');
      expect(
        readFileSync(join(spool, 'output.jsonl'))
          .subarray(0, kept.length)
          .equals(kept),
      ).toBe(true);
      // The other session gets the slot and completes; the stop key reaches the
      // runner, which kills the endless CLI and says so.
      await until(
        supervisor,
        () =>
          t.store.read(other).lastTurn?.outcome === 'completed' &&
          t.store.read(endless).pendingStop === undefined,
      );
      expect(stops).toBeGreaterThan(0);
      const pid = Number(readFileSync(join(spool, 'pid'), 'utf8'));
      expect(pid).toBe(-1);
      const size = statSync(join(spool, 'output.jsonl')).size;
      await sleep(200);
      expect(statSync(join(spool, 'output.jsonl')).size).toBe(size);
      expect(statSync(keptPath).size).toBe(kept.length);
    } finally {
      // Never leave the endless CLI running, whatever failed.
      try {
        handle({
          version: 1,
          op: 'signal',
          turn: { session: endless, n: 1 },
          signal: 'SIGKILL',
        });
      } catch {
        // Never started.
      }
    }
  });

  test('a large turn that completes at its deadline drains past it and frees its slot meanwhile', async () => {
    const t = setup();
    const [large, other] = placeTwo(t);
    const handle = handler(t.work, 100);
    const cli = join(t.work, 'cli');
    // Over 3 MiB of output lines, more than three polls' worth, then a result.
    standIn(
      cli,
      `#!/bin/sh
cat >/dev/null
i=0
while [ $i -lt 50 ]; do head -c 65536 /dev/zero | tr '\\000' ' '; echo; i=$((i+1)); done
echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.01,"result":"done"}'
`,
    );
    let now = new Date();
    const supervisor = new Supervisor({
      home: t.home,
      command: () => cli,
      now: () => now,
      say: () => {},
      remoteCall: () => handle,
    });
    supervisor.tick();
    const turn = t.store.read(large).turn!;
    expect(turn.n).toBe(1);
    const spool = join(t.work, 'sessions', large, 'turns', '1');
    for (let i = 0; i < 400; i++) {
      const output = join(spool, 'output.jsonl');
      if (
        existsSync(output) &&
        readFileSync(output, 'utf8').includes('"result"')
      )
        break;
      await sleep(25);
    }
    await sleep(100);
    // The CLI ended at its deadline, with most of its output still on the
    // runner: no stop, and the turn drains.
    now = new Date(Date.parse(turn.deadline));
    supervisor.tick();
    expect(t.store.read(large).turn).toMatchObject({
      n: 1,
      exitedAt: now.toISOString(),
    });
    expect(t.store.read(large).turn?.stopping).toBeUndefined();
    // Its slot is free at once: the other session starts beside it.
    expect(t.store.read(other).turn?.n).toBe(1);
    for (let i = 0; i < 20 && t.store.read(large).turn; i++) {
      now = new Date(now.getTime() + 1000);
      supervisor.tick();
    }
    expect(t.store.read(large)).toMatchObject({
      status: 'idle',
      costUsd: 0.01,
      lastTurn: { n: 1, outcome: 'completed' },
    });
    expect(t.store.read(large).held).toBeUndefined();
    for (const file of ['output.jsonl', 'stderr.log'])
      expect(
        readFileSync(join(t.store.turnPath(large, 1), file)).equals(
          readFileSync(join(spool, file)),
        ),
      ).toBe(true);
    expect(statSync(join(spool, 'output.jsonl')).size).toBeGreaterThan(
      3 * 1024 * 1024,
    );
    expect(readFileSync(t.store.logPath(large), 'utf8')).not.toContain(
      'SIGTERM',
    );
    // The other session's turn ends too, so no CLI outlives the test.
    for (let i = 0; i < 400 && !t.store.read(other).lastTurn; i++) {
      now = new Date(now.getTime() + 1000);
      supervisor.tick();
      await sleep(25);
    }
    expect(t.store.read(other).lastTurn?.outcome).toBe('completed');
  });

  test('six turns share a host after an outage and a large backlog survives the base grace across a restart', () => {
    const t = setup();
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [{ ...buildHost, maxTurns: 6 }] },
      t.env,
    );
    const ids = Array.from(
      { length: 6 },
      (_, i) =>
        t.runtime().start({
          role: 'reviewer',
          entry,
          workspace: t.work,
          prompt: `turn ${i}`,
          host: buildHost.name,
        }).id!,
    );
    const large = ids[0]!;
    const slow = ids[1]!;
    let now = new Date();
    let offline = true;
    // Scale all byte counts by 1024 to exercise a 200 MiB backlog cheaply.
    const size = 200 * 1024;
    const output = Buffer.alloc(size, 32);
    output.write(
      '{"type":"result","subtype":"success","is_error":false,"result":"done"}',
      size - 90,
    );
    output[size - 91] = 10;
    const call: RemoteCall = (request) => {
      switch (request.op) {
        case 'hello':
          return { version: 1, home: t.work };
        case 'start':
          return { pid: 100 };
        case 'batch':
          if (offline) throw Error('offline');
          return request.turns.map((cursor) => {
            if (cursor.turn.session === slow) {
              return {
                ...cursor,
                data: {
                  running: false,
                  output: 'IA==',
                  outputSize: cursor.output === 0 ? size : 2 * size,
                  stderr: '',
                  stderrSize: 0,
                },
              };
            }
            const busy = cursor.turn.session === large;
            return {
              ...cursor,
              data: {
                running: !busy,
                output: busy
                  ? output
                      .subarray(cursor.output, cursor.output + cursor.limit!)
                      .toString('base64')
                  : '',
                outputSize: busy ? size : 0,
                stderr: '',
                stderrSize: 0,
              },
            };
          });
      }
      throw Error('unexpected request');
    };
    const tick = () =>
      new Supervisor({
        remoteLimits: {
          pollBytes: 2048,
          chunkMinBytes: 64,
          chunkMaxBytes: 1024,
        },
        home: t.home,
        now: () => now,
        say: () => {},
        remoteCall: () => call,
      }).tick();
    tick();
    now = new Date(now.getTime() + 60_000);
    offline = false;
    tick();
    const exited = now.getTime();
    expect(t.store.read(large).turn?.exitedAt).toBe(now.toISOString());
    // A second outage after the base grace still gets the saved allowance.
    offline = true;
    now = new Date(exited + 16 * 60_000);
    tick();
    expect(t.store.read(large).turn?.n).toBe(1);
    expect(t.store.read(large).held).toBeUndefined();
    offline = false;
    // Skip ahead to the last two polls at the six-turn rate.
    const path = join(t.store.turnPath(large, 1), 'output.jsonl');
    const share = Math.floor(2048 / 12);
    expect(statSync(path).size).toBe(share);
    truncateSync(path, size - 2 * share);
    now = new Date(exited + Math.floor(size / share) * 1000);
    tick();
    expect(t.store.read(large).turn?.n).toBe(1);
    now = new Date(now.getTime() + 1000);
    tick();
    expect(statSync(path).size).toBe(size);
    expect(t.store.read(large).held).toBeUndefined();
    expect(t.store.read(large).lastTurn?.outcome).toBe('completed');

    // The slow runner doubles its claim after exit and sends a byte a poll.
    const end = exited + Math.ceil((size - 1) / 64) * 2000;
    now = new Date(end - 1);
    tick();
    expect(t.store.read(slow).turn?.n).toBe(1);
    now = new Date(end);
    tick();
    expect(t.store.read(slow).lastTurn?.outcome).toBe('lost');
    expect(t.store.read(slow).held).toContain('stopped waiting');
  });

  test('a host that never finishes handing over an ended turn holds it after the drain grace, which a restart does not renew', () => {
    const t = setup();
    const [draining, other] = placeTwo(t);
    let now = new Date();
    let flip = false;
    const call: RemoteCall = (request) => {
      switch (request.op) {
        case 'hello':
          return { version: 1, home: t.work };
        case 'start':
          return { pid: 100 };
        case 'batch':
          // Ended, with always one chunk more to come; or, contradicting
          // itself, running again.
          return request.turns.map((cursor) => ({
            ...cursor,
            data:
              cursor.turn.session === draining
                ? {
                    running: flip,
                    output: Buffer.alloc(10).toString('base64'),
                    stderr: '',
                    outputSize: cursor.output + 20,
                    stderrSize: cursor.stderr,
                  }
                : {
                    running: true,
                    output: '',
                    stderr: '',
                    outputSize: cursor.output,
                    stderrSize: cursor.stderr,
                  },
          }));
        case 'signal':
          return { pid: 100, running: false };
      }
      throw Error('unexpected request');
    };
    const supervisor = () =>
      new Supervisor({
        home: t.home,
        now: () => now,
        say: () => {},
        remoteCall: () => call,
      });
    supervisor().tick();
    expect(t.store.read(other).turn).toBeUndefined();
    const started = now.getTime();
    now = new Date(started + 1000);
    supervisor().tick();
    expect(t.store.read(draining).turn?.exitedAt).toBe(now.toISOString());
    expect(t.store.read(other).turn?.n).toBe(1);
    flip = true;
    now = new Date(started + 1000 + 15 * 60_000 - 1);
    supervisor().tick();
    expect(t.store.read(draining).turn?.n).toBe(1);
    flip = false;
    now = new Date(started + 1000 + 15 * 60_000);
    supervisor().tick();
    const held = t.store.read(draining);
    expect(held.turn).toBeUndefined();
    expect(held).toMatchObject({
      status: 'failed',
      held: 'turn 1 ended on host build-1, but the rest of its output did not arrive within 15 minutes: stopped waiting for it',
      pendingStop: 1,
    });
    // What arrived stays.
    expect(
      statSync(join(t.store.turnPath(draining, 1), 'output.jsonl')).size,
    ).toBeGreaterThan(0);
    supervisor().tick();
    expect(t.store.read(draining).pendingStop).toBeUndefined();
    expect(t.store.read(other).turn?.n).toBe(1);
  });

  test('an offline host gets the full drain grace when the CLI ends at its deadline', () => {
    const t = setup();
    const [id] = placeTwo(t);
    let now = new Date();
    let offline = false;
    const call: RemoteCall = (request) => {
      if (offline) throw Error('offline');
      switch (request.op) {
        case 'hello':
          return { version: 1, home: t.work };
        case 'start':
          return { pid: 100 };
        case 'batch':
          return request.turns.map((cursor) => ({
            ...cursor,
            data: {
              running: false,
              output: '',
              stderr: '',
              outputSize: cursor.output + 1,
              stderrSize: cursor.stderr,
            },
          }));
      }
      throw Error('unexpected request');
    };
    const supervisor = new Supervisor({
      home: t.home,
      now: () => now,
      say: () => {},
      remoteCall: () => call,
    });
    supervisor.tick();
    const deadline = Date.parse(t.store.read(id).turn!.deadline);
    now = new Date(deadline);
    supervisor.tick();
    expect(t.store.read(id).turn?.exitedAt).toBe(now.toISOString());
    offline = true;
    for (const elapsed of [10 * 60_000, 15 * 60_000 - 1]) {
      now = new Date(deadline + elapsed);
      supervisor.tick();
      expect(t.store.read(id).turn?.n).toBe(1);
      expect(t.store.read(id).held).toBeUndefined();
    }
    now = new Date(deadline + 15 * 60_000);
    supervisor.tick();
    expect(t.store.read(id).turn).toBeUndefined();
    expect(t.store.read(id)).toMatchObject({
      held: 'host-unreachable',
      pendingStop: 1,
      status: 'failed',
    });
  });

  test('settings parse errors pause remote placement until the settings file is restored', () => {
    const t = setup();
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [buildHost] },
      t.env,
    );
    const id = t.runtime().start({
      role: 'reviewer',
      entry,
      workspace: t.work,
      prompt: 'review',
      host: buildHost.name,
    }).id!;
    const file = join(t.home, 'installation-settings.json');
    const original = readFileSync(file);
    writeFileSync(file, '{');
    const supervisor = new Supervisor({
      home: t.home,
      say: () => {},
      remoteCall: () => (request) =>
        request.op === 'hello' ? { version: 1, home: t.work } : { pid: 123 },
    });
    supervisor.tick();
    expect(t.store.read(id).held).toBeUndefined();
    expect(t.store.inbox(id)).toHaveLength(1);
    writeFileSync(file, original);
    supervisor.tick();
    expect(t.store.read(id).turn?.pid).toBe(123);
  });

  test('one host batch respects the cap while a missing key and another offline host leave healthy turns alone', () => {
    const t = setup();
    const other = {
      ...buildHost,
      name: 'build-2',
      ssh: 'runner@build-2.example',
    };
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [buildHost, other] },
      t.env,
    );
    const runtime = t.runtime();
    const start = (host: string) =>
      runtime.start({
        role: 'reviewer',
        entry,
        workspace: t.work,
        prompt: 'review',
        host,
      }).id!;
    const remote = [
      start(buildHost.name),
      start(buildHost.name),
      start(buildHost.name),
    ];
    const offline = [start(other.name), start(other.name)];
    let batches = 0,
      attempts = 0;
    const supervisor = new Supervisor({
      home: t.home,
      say: () => {},
      remoteCall: (config) => (request) => {
        if (config.name === other.name) {
          attempts++;
          throw Error('down');
        }
        if (request.op === 'hello') return { version: 1, home: t.work };
        if (request.op === 'start') return { pid: 123 };
        if (request.op === 'batch') {
          batches++;
          expect(request.turns).toHaveLength(2);
          return request.turns.map((cursor, i) => ({
            ...cursor,
            data: i
              ? {
                  running: true,
                  output: '',
                  stderr: '',
                  outputSize: 0,
                  stderrSize: 0,
                }
              : { missing: true },
          }));
        }
        throw Error('unexpected request');
      },
    });
    supervisor.tick();
    expect(remote.filter((id) => t.store.read(id).turn)).toHaveLength(2);
    expect(offline.every((id) => t.store.inbox(id).length === 1)).toBe(true);
    expect(attempts).toBe(1);
    supervisor.tick();
    expect(batches).toBe(1);
    expect(remote.filter((id) => t.store.read(id).turn)).toHaveLength(2);
    expect(
      remote.some((id) => t.store.read(id).lastTurn?.outcome === 'lost'),
    ).toBe(true);
  });

  test.each(['archived', 'held'])(
    'a pending launch that becomes %s is never sent again',
    (state) => {
      const t = setup();
      writeInstallationSettings(
        t.home,
        { runtime: 'standalone', hosts: [buildHost] },
        t.env,
      );
      const id = t.runtime().start({
        role: 'reviewer',
        entry,
        workspace: t.work,
        prompt: 'review',
        host: buildHost.name,
      }).id!;
      let starts = 0,
        stops = 0;
      const supervisor = new Supervisor({
        home: t.home,
        say: () => {},
        remoteCall: () => (request) => {
          if (request.op === 'hello') return { version: 1, home: t.work };
          if (request.op === 'signal') {
            stops++;
            return { running: false };
          }
          if (request.op === 'start') starts++;
          throw Error('offline');
        },
      });
      supervisor.tick();
      t.store.update(id, (r) =>
        state === 'archived'
          ? { ...r, status: 'archived' }
          : { ...r, held: 'paused' },
      );
      supervisor.tick();
      supervisor.tick();
      expect(starts).toBe(1);
      expect(stops).toBe(1);
      expect(t.store.read(id).turn).toBeUndefined();
    },
  );

  test('capacity returns the prompt for retry and a permanent refusal holds immediately', () => {
    const t = setup();
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [buildHost] },
      t.env,
    );
    const id = t.runtime().start({
      role: 'reviewer',
      entry,
      workspace: t.work,
      prompt: 'review',
      host: buildHost.name,
    }).id!;
    let calls = 0;
    const supervisor = new Supervisor({
      home: t.home,
      say: () => {},
      remoteCall: () => (request) => {
        if (request.op === 'hello') return { version: 1, home: t.work };
        if (request.op === 'start')
          return {
            retryLater: ++calls <= 2,
            error: calls <= 2 ? 'diskStopPct' : 'refusal',
          };
        throw Error('unexpected call');
      },
    });
    supervisor.tick();
    expect(t.store.read(id).held).toBeUndefined();
    expect(t.store.inbox(id)).toHaveLength(1);
    supervisor.tick();
    expect(calls).toBe(2);
    expect(t.store.read(id).turns).toBe(0);
    expect(readFileSync(t.store.logPath(id), 'utf8')).not.toContain(': review');
    supervisor.tick();
    expect(calls).toBe(3);
    expect(t.store.read(id).held).toContain('refusal');
  });
  test('a record that names a host lists it, and the supervisor holds its turns rather than run them here', () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'reviewer',
      entry,
      workspace: t.work,
      prompt: 'review',
    }).id!;
    t.store.update(id, (record) => ({ ...record, host: 'build-1' }));
    expect(runtime.list()[0]!.host).toBe('build-1');
    t.supervisor().tick();
    expect(t.readCalls()).toEqual([]);
    expect(t.store.read(id).held).toBe(
      'its turns run on host build-1, and this supervisor runs turns only on local',
    );
    expect(runtime.list()[0]!.status).toBe('error');

    // A host that is not a host name makes the record unreadable.
    t.store.update(id, (record) => ({ ...record, host: '../x' }));
    expect(() => t.store.read(id)).toThrow('is not a readable record');

    // A workspace record on another host lists it, and archiving keeps it,
    // since no git here reaches its folder.
    const workspace = runtime.workspace.create({
      isolation: 'local',
      path: t.work,
    });
    const file = join(t.home, 'workspaces', `${workspace.id}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(readFileSync(file, 'utf8')),
        host: 'build-1',
      }),
    );
    expect(runtime.workspace.list()).toEqual([
      expect.objectContaining({ id: workspace.id, host: 'build-1' }),
    ]);
    expect(() => runtime.workspace.archive(workspace.id!)).toThrow(
      `workspace ${workspace.id} kept: the workspace's folder is on host build-1, where this runtime cannot archive it`,
    );
    expect(runtime.workspace.list()).toHaveLength(1);
  });
});
