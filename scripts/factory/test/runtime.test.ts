import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factorySessions } from '../capacity.ts';
import { pendingHeartbeats } from '../collectors/local.ts';
import { takeSnapshot } from '../cost.ts';
import { decisionsSinceTurn } from '../decision-context.ts';
import { emptyState, foldLines } from '../fold.ts';
import { InstallationError } from '../installation.ts';
import { defaultHome } from '../installation-registry.ts';
import { resumeLimited } from '../limit-resume.ts';
import { factoryPaths } from '../log.ts';
import { tellLiveSession } from '../mergify-landed.ts';
import { ownerSessions } from '../pr-owner-markers.ts';
import { PRODUCT, PROJECT } from '../project.ts';
import { recycle, sessionSpec } from '../recycle.ts';
import { reviewProjectId } from '../review-runner.ts';
import { realRunner, type Runner, type RunResult } from '../runner.ts';
import { projectFixture } from './project-fixture.ts';
import {
  configuredRuntimeKind,
  createPaseoRuntime,
  createRuntime,
  createStandaloneRuntime,
  daemonDownLine,
  DEFAULT_RUNTIME,
  INSTALLATION_SETTINGS_FILE,
  InstallationSettingsError,
  dashboardInboxAlerts,
  installationSettingsPath,
  parseInstallationSettings,
  paseoInspectArgs,
  paseoListArgs,
  paseoLogsArgs,
  paseoProjectListArgs,
  paseoRunArgs,
  paseoScheduleListArgs,
  paseoStartedAt,
  paseoStatusArgs,
  paseoUsageArgs,
  paseoWorkspaceCreateArgs,
  paseoWorkspaceListArgs,
  readInstallationSettings,
  RuntimeError,
  runtimeDaemonDown,
  runtimeFor,
  sessionNotFound,
  writeInstallationSettings,
  type AccountUsage,
  type AgentRuntime,
  type ListScope,
  type LogsOptions,
  type RuntimeProject,
  type RuntimeSchedule,
  type RuntimeSession,
  type RuntimeWorkspace,
  type SessionDetail,
  type SessionLogs,
} from '../runtime/index.ts';
import { reloadProblem, sendToRole } from '../send.ts';
import { initSeatState, rosterPath } from '../seat-state.ts';
import { projectWorktrees } from '../session-listing.ts';
import { sweep } from '../sweep.ts';
import { listedSessions } from '../task-adopt.ts';
import { recentMessages } from '../task-idle.ts';
import { collectUsage, readUsage } from '../usage.ts';
import { notifyRoutes } from '../watch-notify.ts';
import { paseoWorktreesRel, workspaceSweep } from '../workspace-sweep.ts';

const ok = (body: unknown): RunResult => ({
  code: 0,
  stdout: JSON.stringify(body),
  stderr: '',
});

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';

function makeStubRuntime(
  overrides: {
    sessions?: RuntimeSession[];
    details?: Record<string, SessionDetail>;
    logs?: Record<string, SessionLogs>;
    workspaces?: RuntimeWorkspace[];
    usage?: AccountUsage[];
    projects?: RuntimeProject[];
    schedules?: RuntimeSchedule[];
  } = {},
) {
  const calls: { method: string; args: unknown[] }[] = [];
  const runtime: AgentRuntime = {
    kind: 'paseo',
    pendingRequests: () => [],
    denyRequest() {
      throw new RuntimeError('No pending request');
    },
    list(scope?: ListScope) {
      calls.push({ method: 'list', args: [scope ?? {}] });
      return overrides.sessions ?? [];
    },
    inspect(id: string) {
      calls.push({ method: 'inspect', args: [id] });
      const detail = overrides.details?.[id];
      if (!detail) throw new RuntimeError(`unknown session ${id}`);
      return detail;
    },
    logs(id: string, tail: number, options?: LogsOptions) {
      calls.push({ method: 'logs', args: [id, tail, options ?? {}] });
      const entry = overrides.logs?.[id];
      if (!entry) throw new RuntimeError(`no logs for ${id}`);
      return entry;
    },
    usage() {
      calls.push({ method: 'usage', args: [] });
      return overrides.usage ?? [];
    },
    projects() {
      calls.push({ method: 'projects', args: [] });
      return overrides.projects ?? [];
    },
    schedules() {
      calls.push({ method: 'schedules', args: [] });
      return overrides.schedules ?? [];
    },
    workspace: {
      list(options?: { timeoutMs?: number }) {
        calls.push({ method: 'workspace.list', args: [options ?? {}] });
        return overrides.workspaces ?? [];
      },
      create(spec) {
        calls.push({ method: 'workspace.create', args: [spec] });
        return { id: 'wks_51ab' };
      },
      archive(id) {
        calls.push({ method: 'workspace.archive', args: [id] });
      },
    },
    providers() {
      calls.push({ method: 'providers', args: [] });
      return [];
    },
    start(spec) {
      calls.push({ method: 'start', args: [spec] });
      return {};
    },
    send(id, message, behavior, options) {
      calls.push({
        method: 'send',
        args: [id, message, behavior, options ?? {}],
      });
      return { delivered: true };
    },
    archive(id, options) {
      calls.push({ method: 'archive', args: [id, options ?? {}] });
    },
    delete(id) {
      calls.push({ method: 'delete', args: [id] });
    },
    resume(id, prompt) {
      calls.push({ method: 'resume', args: [id, prompt] });
      return { delivered: true };
    },
    wait(id, timeoutSeconds) {
      calls.push({ method: 'wait', args: [id, timeoutSeconds] });
    },
    describe(operation) {
      return operation.kind;
    },
  };
  return { runtime, calls };
}

describe('Paseo argument lists match today’s CLI calls', () => {
  test('permission reads and denials reject prefixes, flags and malformed rows before acting', () => {
    const calls: string[][] = [];
    const request = {
      id: 'req-1',
      agentId: SESSION_ID,
      name: 'Bash',
      description: '-',
    };
    for (const bad of [
      null,
      {},
      { ...request, agentId: '-agent' },
      { ...request, id: '-req' },
      { ...request, agentId: '11111111' },
      { ...request, description: null },
    ]) {
      const runtime = createPaseoRuntime(() => ({
        code: 0,
        stdout: JSON.stringify([request, bad]),
        stderr: '',
      }));
      expect(() => runtime.pendingRequests()).toThrow(RuntimeError);
    }
    const runtime = createPaseoRuntime((_, args) => {
      calls.push(args);
      return { code: 1, stdout: '', stderr: '' };
    });
    for (const id of ['-agent', SESSION_ID.slice(0, 8), '']) {
      expect(() => runtime.denyRequest(id, 'req-1', 'sent')).toThrow(
        RuntimeError,
      );
      expect(() =>
        runtime.requestDetails?.([{ ...request, agentId: id }]),
      ).toThrow(RuntimeError);
    }
    expect(() => runtime.denyRequest(SESSION_ID, '-req', 'sent')).toThrow(
      RuntimeError,
    );
    expect(calls).toEqual([]);
    expect(() => runtime.requestDetails?.([request])).toThrow(RuntimeError);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.at(-1)).toBe(SESSION_ID);
    expect(calls[0]).toContain('--disable-warning=ExperimentalWarning');
  });

  test('an unreadable list is unknown and its raw content stays private', () => {
    const runtime = createPaseoRuntime(() => ({
      code: 1,
      stdout: 'private body',
      stderr: 'private details',
    }));
    expect(() => runtime.pendingRequests()).toThrow(RuntimeError);
    try {
      runtime.pendingRequests();
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain('private');
    }
  });
  test('a reply vanishing from one request must not deny a different request', () => {
    const runtime = createPaseoRuntime((_, args) => {
      expect(args[2]).toBe(SESSION_ID);
      expect(args[3]).toBe('ask-1');
      return {
        code: 1,
        stdout: '',
        stderr: JSON.stringify({ error: { code: 'PERMISSION_NOT_FOUND' } }),
      };
    });
    expect(() =>
      runtime.denyRequest(SESSION_ID, 'ask-1', 'Lead notified'),
    ).not.toThrow();
  });

  test('a manual response before the read leaves nothing to do, and a race with denial is harmless', () => {
    const calls: string[][] = [];
    const runtime = createPaseoRuntime((_, args) => {
      calls.push(args);
      return args[1] === 'ls'
        ? { code: 0, stdout: '[]', stderr: '' }
        : {
            code: 1,
            stdout: '',
            stderr: JSON.stringify({
              error: { code: 'NO_PENDING_PERMISSIONS' },
            }),
          };
    });
    expect(runtime.pendingRequests()).toEqual([]);
    expect(calls).toEqual([['permit', 'ls', '--json']]);
    expect(() =>
      runtime.denyRequest(SESSION_ID, 'request-id', 'sent to lead'),
    ).not.toThrow();
    expect(calls[1]).toEqual([
      'permit',
      'deny',
      SESSION_ID,
      'request-id',
      '--message',
      'sent to lead',
      '--json',
    ]);
  });
  test('arg builders produce the exact Paseo flags used before extraction', () => {
    expect(paseoListArgs()).toEqual(['ls', '--json', '--background']);
    expect(paseoListArgs({ global: true })).toEqual([
      'ls',
      '--json',
      '--background',
      '--global',
    ]);
    expect(paseoListArgs({ global: true, includeArchived: true })).toEqual([
      'ls',
      '--global',
      '--all',
      '--json',
    ]);
    expect(
      paseoListArgs({ global: true, label: 'factory-init=acme/shop' }),
    ).toEqual([
      'ls',
      '--global',
      '--background',
      '--label',
      'factory-init=acme/shop',
      '--json',
    ]);
    expect(paseoInspectArgs(SESSION_ID)).toEqual([
      'inspect',
      SESSION_ID,
      '--json',
    ]);
    expect(paseoLogsArgs(SESSION_ID, 20, { filter: 'text' })).toEqual([
      'logs',
      SESSION_ID,
      '--tail',
      '20',
      '--filter',
      'text',
      '--json',
    ]);
    expect(paseoLogsArgs(SESSION_ID, 50)).toEqual([
      'logs',
      SESSION_ID,
      '--tail',
      '50',
      '--json',
    ]);
    expect(paseoWorkspaceListArgs()).toEqual([
      'workspace',
      'ls',
      '--json',
      '--background',
    ]);
    expect(paseoUsageArgs()).toEqual(['usage', 'ls', '--refresh', '--json']);
    expect(paseoProjectListArgs()).toEqual(['project', 'ls', '--json']);
    expect(paseoScheduleListArgs()).toEqual([
      'schedule',
      'ls',
      '--all',
      '--json',
    ]);
  });

  test('createPaseoRuntime invokes Paseo with the exact argument lists and options', () => {
    const root = testTempDir('paseo-args-root-');
    const inside = join(root, 'seat-a');
    mkdirSync(inside);
    const recorded: {
      command: string;
      args: string[];
      options?: Parameters<Runner>[2];
    }[] = [];
    const run: Runner = (command, args, options) => {
      recorded.push({ command, args: [...args], options });
      if (args[0] === 'ls') {
        return ok([
          {
            id: SESSION_ID,
            status: 'idle',
            cwd: inside,
            labels: { team: PROJECT.team, role: 'platform-a' },
          },
        ]);
      }
      if (args[0] === 'inspect') {
        return ok({
          Id: SESSION_ID,
          Name: 'Platform',
          Mode: 'auto',
          Model: 'claude-sonnet-5-5',
          Thinking: 'high',
          Cwd: inside,
          Archived: false,
          CreatedAt: '2026-12-24T00:00:00.000Z',
          UpdatedAt: '2026-12-24T01:00:00.000Z',
          LastUsage: {
            CostUsd: 3.5,
            CachedTokens: 1200,
            ContextWindowUsedTokens: 45000,
          },
        });
      }
      if (args[0] === 'logs') {
        return ok({
          agentId: SESSION_ID,
          items: [
            { messageId: 'm1', type: 'user_message', text: 'hello' },
            { messageId: 'm2', type: 'assistant_message', text: 'world' },
            { messageId: 'm3', type: 'tool_call', text: 'ignored' },
          ],
        });
      }
      if (args[0] === 'workspace' && args[1] === 'ls') {
        return ok([
          {
            workspaceId: 'wks_1',
            cwd: inside,
            project: PRODUCT.paseoProject,
            isolation: 'worktree',
            background: true,
          },
        ]);
      }
      if (args[0] === 'usage') {
        return ok([
          {
            sourceId: 'claude',
            successfulAt: '2026-12-24T10:00:00.000Z',
            report: {
              status: 'available',
              windows: [
                {
                  id: 'weekly',
                  usedPct: 42,
                  resetsAt: '2026-12-28T10:00:00.000Z',
                  durationSeconds: 7 * 24 * 60 * 60,
                },
              ],
            },
          },
        ]);
      }
      if (args[0] === 'project') {
        return ok([{ projectId: 'prj_abc123', path: inside }]);
      }
      if (args[0] === 'schedule') {
        return ok([
          {
            id: 'hourly',
            name: 'checks',
            lastRunAt: '2026-12-01T00:00:00Z',
            status: 'active',
            target: `agent:${SESSION_ID}`,
          },
        ]);
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const rt = createPaseoRuntime(run);
    expect(rt.kind).toBe('paseo');

    expect(rt.list()).toHaveLength(1);
    expect(rt.list({ global: true })).toHaveLength(1);
    expect(
      rt.list({ global: true, includeArchived: true, timeoutMs: 5_000 }),
    ).toHaveLength(1);
    const customEnv = { PATH: '/usr/bin' };
    expect(
      rt.list({
        global: true,
        label: 'factory-init=acme/shop',
        env: customEnv,
      }),
    ).toHaveLength(1);
    expect(
      rt.list({
        lateStarts: { team: PROJECT.team, roots: [root] },
        timeoutMs: 5_000,
      }),
    ).toHaveLength(1);

    const detail = rt.inspect(SESSION_ID);
    expect(detail).toEqual({
      id: SESSION_ID,
      name: 'Platform',
      mode: 'auto',
      model: 'claude-sonnet-5-5',
      thinking: 'high',
      cost: 3.5,
      cachedTokens: 1200,
      contextWindowUsedTokens: 45000,
      cwd: inside,
      archived: false,
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T01:00:00.000Z',
    });

    const logs = rt.logs(SESSION_ID, 20, { filter: 'text' });
    expect(logs.sessionId).toBe(SESSION_ID);
    expect(logs.messages).toEqual([
      { id: 'm1', type: 'user_message', text: 'hello' },
      { id: 'm2', type: 'assistant_message', text: 'world' },
    ]);

    expect(rt.workspace.list()).toEqual([
      {
        id: 'wks_1',
        cwd: inside,
        project: PRODUCT.paseoProject,
        isolation: 'worktree',
        background: true,
      },
    ]);

    expect(rt.usage()).toEqual([
      {
        account: 'claude',
        window: 'weekly',
        usedPct: 42,
        resetsAt: '2026-12-28T10:00:00.000Z',
        observedAt: '2026-12-24T10:00:00.000Z',
      },
    ]);

    expect(rt.projects()).toEqual([{ projectId: 'prj_abc123', path: inside }]);
    expect(rt.schedules()).toEqual([
      {
        id: 'hourly',
        name: 'checks',
        lastRunAt: '2026-12-01T00:00:00Z',
        status: 'active',
        target: `agent:${SESSION_ID}`,
      },
    ]);

    expect(recorded).toEqual([
      { command: 'paseo', args: ['ls', '--json', '--background'] },
      {
        command: 'paseo',
        args: ['ls', '--json', '--background', '--global'],
      },
      {
        command: 'paseo',
        args: ['ls', '--global', '--all', '--json'],
        options: { timeoutMs: 5_000 },
      },
      {
        command: 'paseo',
        args: [
          'ls',
          '--global',
          '--background',
          '--label',
          'factory-init=acme/shop',
          '--json',
        ],
        options: { env: customEnv },
      },
      {
        command: 'paseo',
        args: ['ls', '--json', '--background'],
        options: { timeoutMs: 5_000 },
      },
      {
        command: 'paseo',
        args: ['ls', '--json', '--background', '--global'],
        options: { timeoutMs: 5_000 },
      },
      { command: 'paseo', args: ['inspect', SESSION_ID, '--json'] },
      {
        command: 'paseo',
        args: [
          'logs',
          SESSION_ID,
          '--tail',
          '20',
          '--filter',
          'text',
          '--json',
        ],
      },
      {
        command: 'paseo',
        args: ['workspace', 'ls', '--json', '--background'],
      },
      {
        command: 'paseo',
        args: ['usage', 'ls', '--refresh', '--json'],
        options: { timeoutMs: 15_000 },
      },
      { command: 'paseo', args: ['project', 'ls', '--json'] },
      { command: 'paseo', args: ['schedule', 'ls', '--all', '--json'] },
    ]);
  });

  // What `paseo inspect <id> --json` answered (paseo 0.22.4): its error on
  // standard error with exit 1, for a session it has not and for no daemon.
  const paseoError = (code: string, message: string): RunResult => ({
    code: 1,
    stdout: '',
    stderr: JSON.stringify(
      { error: { code, message, details: 'Use "paseo ls"' } },
      null,
      2,
    ),
  });

  test('createPaseoRuntime reads a session Paseo has not as not found, and no other failure', () => {
    const reasonOf = (result: RunResult) => {
      try {
        createPaseoRuntime(() => result).inspect(SESSION_ID);
      } catch (error) {
        expect(error).toBeInstanceOf(RuntimeError);
        expect(sessionNotFound(error)).toBe(
          (error as RuntimeError).reason === 'not-found',
        );
        return (error as RuntimeError).reason;
      }
      return expect.unreachable();
    };
    const missing = paseoError(
      'AGENT_NOT_FOUND',
      `Agent not found: ${SESSION_ID}`,
    );
    expect(reasonOf(missing)).toBe('not-found');
    // No daemon, an unreachable one, a plain-text error, a stopped command
    // and an answer that does not parse are failed reads, not a gone session.
    for (const result of [
      paseoError('DAEMON_NOT_RUNNING', 'Cannot connect to daemon at home'),
      paseoError('DAEMON_UNREACHABLE', 'connect ECONNREFUSED 127.0.0.1:1'),
      {
        code: 1,
        stdout: '',
        stderr: `Error: Agent not found: ${SESSION_ID}`,
      },
      { ...missing, signal: 'SIGTERM' },
      { code: 1, stdout: '', stderr: '{"error":' },
    ])
      expect(reasonOf(result)).toBe('command-failed');
    expect(sessionNotFound(new Error('not-found'))).toBe(false);
    // The log line says what Paseo said, not the JSON's first line.
    expect(() =>
      createPaseoRuntime(() =>
        paseoError('DAEMON_NOT_RUNNING', 'Cannot connect to daemon at home'),
      ).list(),
    ).toThrow('paseo ls --json failed: Cannot connect to daemon at home');
  });

  test('createPaseoRuntime marks a command no daemon answered, and no other failure', () => {
    const thrown = (result: RunResult) => {
      try {
        createPaseoRuntime(() => result).list();
      } catch (error) {
        return error;
      }
      return expect.unreachable();
    };
    for (const code of ['DAEMON_NOT_RUNNING', 'DAEMON_UNREACHABLE']) {
      const error = thrown(
        paseoError(code, 'Cannot connect to daemon at home'),
      );
      // Still a failed read to every caller that only knows those.
      expect(error).toMatchObject({
        reason: 'command-failed',
        daemonDown: { runtime: 'paseo', code },
      });
      expect(runtimeDaemonDown(error)).toBe(true);
      expect(daemonDownLine({ runtime: 'paseo', code })).toBe(
        `DOUBT: the paseo daemon is not running (${code}): nothing is done this tick`,
      );
    }
    for (const result of [
      paseoError('AGENT_NOT_FOUND', `Agent not found: ${SESSION_ID}`),
      paseoError('INTERNAL', 'the listing failed'),
      { code: 1, stdout: '', stderr: 'Cannot connect to daemon' },
      {
        ...paseoError('DAEMON_NOT_RUNNING', 'Cannot connect to daemon'),
        signal: 'SIGTERM',
      },
    ]) {
      const error = thrown(result);
      expect(error).toBeInstanceOf(RuntimeError);
      expect((error as RuntimeError).daemonDown).toBeUndefined();
      expect(runtimeDaemonDown(error)).toBe(false);
    }
    expect(runtimeDaemonDown(new Error('DAEMON_NOT_RUNNING'))).toBe(false);
  });

  test('createPaseoRuntime reports structured errors and stubs the D2 write methods it does not run yet', () => {
    const failing = createPaseoRuntime(() => ({
      code: 1,
      stdout: '',
      stderr: 'Cannot connect to daemon',
    }));
    try {
      failing.list();
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(RuntimeError);
      expect((error as RuntimeError).reason).toBe('command-failed');
      expect((error as RuntimeError).stderr).toContain(
        'Cannot connect to daemon',
      );
    }

    const badJson = createPaseoRuntime(() => ({
      code: 0,
      stdout: '{not-json',
      stderr: '',
    }));
    expect(() => badJson.list()).toThrow(RuntimeError);
    expect(() => badJson.inspect(SESSION_ID)).toThrow(RuntimeError);

    const mismatchedLog = createPaseoRuntime(() =>
      ok({ agentId: OTHER_ID, items: [] }),
    );
    expect(() => mismatchedLog.logs(SESSION_ID, 20)).toThrow(RuntimeError);

    const badWorkspace = createPaseoRuntime(() => ok(['not-an-object']));
    try {
      badWorkspace.workspace.list();
      expect.unreachable();
    } catch (error) {
      expect((error as RuntimeError).reason).toBe('unreadable-entry');
    }

    const rt = createPaseoRuntime(() => ok([]));
    // A start whose answer names no session is unconfirmed: it may be listed
    // later (a late start), as the recycle job and the review runner read it.
    expect(
      rt.start({
        role: 'platform-a',
        entry: { provider: 'claude' },
        workspace: 'wks_1',
        prompt: 'hi',
      }),
    ).toEqual({ workspaceId: 'wks_1' });
    // A workspace whose answer carries no ID is an error, not a workspace.
    expect(() =>
      rt.workspace.create({
        isolation: 'local',
        path: '/tmp/x',
        project: 'prj_1',
        title: 'T',
      }),
    ).toThrow('paseo workspace create did not return a workspace ID');
  });

  test('start and a local workspace.create run the flags the recycle job runs, and read back their IDs', () => {
    const calls: { args: string[]; options: unknown }[] = [];
    const rt = createPaseoRuntime((_command, args, options) => {
      calls.push({ args, options });
      return args[0] === 'workspace'
        ? ok({ workspaceId: 'wks_0a1b', cwd: '/work/shop' })
        : ok({ agentId: SESSION_ID });
    });
    expect(
      rt.workspace.create({
        isolation: 'local',
        path: '/work/shop',
        project: 'prj_a1b2',
        title: 'SHOP lead',
      }),
    ).toEqual({ id: 'wks_0a1b', cwd: '/work/shop' });
    expect(calls[0]).toEqual({
      args: [
        'workspace',
        'create',
        '--isolation',
        'local',
        '--path',
        '/work/shop',
        '--project',
        'prj_a1b2',
        '--title',
        'SHOP lead',
        '--json',
      ],
      options: undefined,
    });
    expect(
      rt.start({
        role: 'lead',
        entry: {
          provider: 'claude',
          model: 'claude-opus-5-5',
          thinking: 'high',
          mode: 'auto',
        },
        workspace: 'wks_0a1b',
        title: 'Shop lead',
        labels: { team: 'shop', role: 'lead', phase: '2' },
        env: { FACTORY_AGENT_ROLE: 'lead', FACTORY_SCRATCH: undefined },
        prompt: 'You are the lead.\nRead the rules.',
      }),
    ).toEqual({ id: SESSION_ID, workspaceId: 'wks_0a1b' });
    expect(calls[1]!.args).toEqual([
      'run',
      '--no-wait',
      '--title',
      'Shop lead',
      '--provider',
      'claude/claude-opus-5-5',
      '--thinking',
      'high',
      '--mode',
      'auto',
      '--workspace',
      'wks_0a1b',
      '--label',
      'team=shop',
      '--label',
      'role=lead',
      '--label',
      'phase=2',
      '--env',
      'FACTORY_AGENT_ROLE=lead',
      '--json',
      'You are the lead.\nRead the rules.',
    ]);
    // The flags up to the workspace are recycle's own for the same entry.
    expect(calls[1]!.args.slice(0, 12)).toEqual(
      paseoRunArgs(
        sessionSpec(
          'lead',
          '/program',
          'Shop lead',
          'lead.md',
          'wks_0a1b',
          undefined,
          {
            provider: 'claude',
            model: 'claude-opus-5-5',
            thinking: 'high',
            mode: 'auto',
          },
        ),
      ).slice(0, 12),
    );
    // A provider with no model, thinking or mode runs with Paseo's defaults.
    expect(
      paseoRunArgs({
        role: 'platform-a',
        entry: { provider: 'codex' },
        workspace: 'wks_1',
        prompt: 'hi',
      }),
    ).toEqual([
      'run',
      '--no-wait',
      '--title',
      'platform-a',
      '--provider',
      'codex',
      '--workspace',
      'wks_1',
      '--json',
      'hi',
    ]);
  });

  test('start and workspace.create refuse a value Paseo would read as another flag or line', () => {
    const spec = {
      role: 'lead',
      entry: { provider: 'claude', model: 'claude-opus-5-5' },
      workspace: 'wks_1',
      prompt: 'hi',
    };
    const refused = (call: () => unknown) => {
      try {
        call();
        expect.unreachable();
      } catch (error) {
        expect((error as RuntimeError).reason).toBe('invalid-shape');
      }
    };
    refused(() => paseoRunArgs({ ...spec, prompt: '--mode=bypass' }));
    refused(() => paseoRunArgs({ ...spec, workspace: '--workspace' }));
    refused(() => paseoRunArgs({ ...spec, title: 'two\nlines' }));
    refused(() =>
      paseoRunArgs({ ...spec, entry: { provider: 'claude', mode: '-x' } }),
    );
    refused(() => paseoRunArgs({ ...spec, labels: { 'a=b': 'c' } }));
    refused(() => paseoRunArgs({ ...spec, labels: { role: 'a\nb' } }));
    refused(() => paseoRunArgs({ ...spec, env: { 'BAD NAME': 'x' } }));
    refused(() =>
      paseoWorkspaceCreateArgs({
        isolation: 'local',
        path: 'relative/path',
        project: 'prj_1',
        title: 'T',
      }),
    );
    refused(() =>
      paseoWorkspaceCreateArgs({
        isolation: 'local',
        path: '/work',
        project: '--project',
        title: 'T',
      }),
    );
  });
});

describe('installation settings name the runtime and default to paseo', () => {
  test('keeps the dashboard available while the doctor reader and writer reject a bad schedule', () => {
    const root = testTempDir('invalid-schedule-');
    const warnings: string[] = [];
    for (const inboxAlerts of [{ digestTime: '30:00' }, { typo: true }]) {
      writeFileSync(
        installationSettingsPath(root),
        JSON.stringify({ version: 1, inboxAlerts }),
      );
      expect(
        dashboardInboxAlerts(root, (line) => warnings.push(line)),
      ).toBeUndefined();
      expect(() => readInstallationSettings(root)).toThrow(/inboxAlerts/);
      expect(() =>
        writeInstallationSettings(root, { runtime: 'paseo' }),
      ).toThrow(/inboxAlerts/);
    }
    expect(warnings).toEqual([
      expect.stringContaining('doctor'),
      expect.stringContaining('doctor'),
    ]);
  });

  test('checks inbox alert times and preserves the schedule on runtime changes', () => {
    const installRoot = testTempDir('runtime-install-');
    const inboxAlerts = {
      reminderMinutes: 45,
      digestTime: '08:30',
      quietHours: { start: '21:00', end: '07:00' },
    };
    writeInstallationSettings(installRoot, {
      runtime: 'standalone',
      inboxAlerts,
    });
    expect(
      writeInstallationSettings(installRoot, { runtime: 'paseo' }).inboxAlerts,
    ).toEqual(inboxAlerts);
    for (const bad of [
      { digestTime: '24:00' },
      { reminderMinutes: 0 },
      { quietHours: { start: '01:00' } },
      { quietHours: { start: '23:00', end: '10:60' } },
      { unknown: true },
    ]) {
      expect(() =>
        parseInstallationSettings(
          JSON.stringify({ version: 1, inboxAlerts: bad }),
        ),
      ).toThrow(/inboxAlerts/);
    }
  });

  test('defaults to paseo when installation-settings.json is absent or omits runtime', () => {
    const root = testTempDir('runtime-settings-');
    expect(DEFAULT_RUNTIME).toBe('paseo');
    expect(readInstallationSettings(root)).toEqual({
      version: 1,
      runtime: 'paseo',
      hosts: [],
    });
    expect(configuredRuntimeKind({ root })).toBe('paseo');
    expect(parseInstallationSettings('{"version": 1}')).toEqual({
      version: 1,
      runtime: 'paseo',
      hosts: [],
    });
  });

  test('writes privately, reads back, and respects FACTORY_INSTALLATION_HOME', () => {
    const installRoot = testTempDir('runtime-install-');
    const projectRoot = testTempDir('runtime-project-');
    const saved = writeInstallationSettings(installRoot, {
      runtime: 'standalone',
    });
    expect(saved).toEqual({ version: 1, runtime: 'standalone', hosts: [] });
    const file = installationSettingsPath(installRoot);
    expect(file).toBe(join(installRoot, INSTALLATION_SETTINGS_FILE));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readInstallationSettings(installRoot)).toEqual({
      version: 1,
      runtime: 'standalone',
      hosts: [],
    });
    expect(
      configuredRuntimeKind({
        env: {
          FACTORY_INSTALLATION_HOME: installRoot,
          FACTORY_HOME: projectRoot,
        },
      }),
    ).toBe('standalone');
    expect(configuredRuntimeKind({ env: { FACTORY_HOME: projectRoot } })).toBe(
      'paseo',
    );

    const dummyRun: Runner = () => ok([]);
    // Every job runs on it (steps D4 to D6 of the runtimes plan).
    expect(createRuntime({ run: dummyRun, root: installRoot }).kind).toBe(
      'standalone',
    );
    expect(createRuntime({ run: dummyRun, root: projectRoot }).kind).toBe(
      'paseo',
    );
    expect(runtimeFor(dummyRun, { root: installRoot }).list()).toEqual([]);

    // Callers read the installation setting before running Paseo, and on a
    // standalone installation no job runs it.
    const neverCalled: Runner = (command, args) => {
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    };
    const installPaths = factoryPaths({ FACTORY_HOME: installRoot });
    // The cost snapshot, the quota poll and the limit resume read the
    // standalone runtime's records there (step D8), and never ask Paseo.
    expect(
      takeSnapshot({
        paths: installPaths,
        run: neverCalled,
        now: () => new Date('2026-12-24T12:00:00.000Z'),
        dirs: {
          agentsDir: join(installRoot, 'agents'),
          projectsDir: join(installRoot, 'claude'),
          codexSessionsDir: join(installRoot, 'codex'),
          standaloneHome: installRoot,
        },
      }).agents,
    ).toEqual({});
    collectUsage(
      installRoot,
      neverCalled,
      () => new Date('2026-12-24T12:00:00.000Z'),
      () => true,
      () => undefined,
    );
    expect(
      readUsage(installRoot, new Date('2026-12-24T12:00:00.000Z')),
    ).toEqual([]);
    resumeLimited({
      run: neverCalled,
      now: new Date('2026-12-24T12:00:00.000Z'),
      root: installRoot,
      env: { FACTORY_HOME: installRoot },
      out: () => undefined,
    });
    // The recycle pass runs the builders there, and never asks Paseo.
    initSeatState(installRoot);
    expect(() =>
      recycle(
        {
          paths: installPaths,
          run: neverCalled,
          now: () => new Date('2026-12-24T12:00:00.000Z'),
          mode: 'dry',
          program: installRoot,
          roots: [installRoot],
          checkout: installRoot,
          scratch: installRoot,
          out: () => undefined,
        },
        emptyState(),
      ),
    ).not.toThrow();
  });

  test('refuses option-like IDs, invalid filters, and conflicting ListScope combinations at the Paseo boundary', () => {
    expect(() => paseoInspectArgs('--help')).toThrow(RuntimeError);
    expect(() => paseoInspectArgs('')).toThrow(RuntimeError);
    expect(() => paseoLogsArgs('--all', 20)).toThrow(RuntimeError);
    expect(() => paseoLogsArgs(SESSION_ID, -1)).toThrow(RuntimeError);
    expect(() =>
      paseoLogsArgs(SESSION_ID, 20, { filter: 'other' as 'text' }),
    ).toThrow(RuntimeError);
    expect(() =>
      paseoLogsArgs(SESSION_ID, 20, { filter: '--json' as 'text' }),
    ).toThrow(RuntimeError);
    expect(() => paseoListArgs({ label: '--global' })).toThrow(RuntimeError);

    // Local includeArchived and label scopes must not silently widen to --global.
    expect(paseoListArgs({ includeArchived: true })).toEqual([
      'ls',
      '--all',
      '--json',
    ]);
    expect(paseoListArgs({ global: false, includeArchived: true })).toEqual([
      'ls',
      '--all',
      '--json',
    ]);
    expect(paseoListArgs({ label: 'factory-init=acme/shop' })).toEqual([
      'ls',
      '--background',
      '--label',
      'factory-init=acme/shop',
      '--json',
    ]);
    expect(
      paseoListArgs({ global: false, label: 'factory-init=acme/shop' }),
    ).toEqual([
      'ls',
      '--background',
      '--label',
      'factory-init=acme/shop',
      '--json',
    ]);

    // Conflicting scope combinations are rejected instead of dropping flags.
    expect(() =>
      paseoListArgs({ label: 'k=v', includeArchived: true }),
    ).toThrow(RuntimeError);
    const lateStarts = { team: PROJECT.team, roots: [] };
    for (const badScope of [
      { lateStarts, global: true },
      { lateStarts, global: false },
      { lateStarts, includeArchived: true },
      { lateStarts, label: 'k=v' },
    ] satisfies ListScope[]) {
      expect(() => paseoListArgs(badScope)).toThrow(RuntimeError);
      const rt = createPaseoRuntime(() => ok([]));
      expect(() => rt.list(badScope)).toThrow(RuntimeError);
    }
  });

  test('refuses corrupt JSON, unknown keys, invalid runtime names, symlinks, directories, oversized files, and real home writes', () => {
    const root = testTempDir('runtime-settings-bad-');
    expect(() => parseInstallationSettings('{')).toThrow(
      InstallationSettingsError,
    );
    expect(() => parseInstallationSettings('[]')).toThrow(
      InstallationSettingsError,
    );
    expect(() => parseInstallationSettings('{"version":2}')).toThrow(
      InstallationSettingsError,
    );
    expect(() =>
      parseInstallationSettings('{"version":1,"extra":true}'),
    ).toThrow(InstallationSettingsError);
    expect(() =>
      parseInstallationSettings('{"version":1,"runtime":"other"}'),
    ).toThrow(InstallationSettingsError);

    // Refuses a symlinked installation-settings.json.
    const realFile = join(root, 'target.json');
    writeFileSync(realFile, '{"version":1,"runtime":"paseo"}\n');
    symlinkSync(realFile, installationSettingsPath(root));
    expect(() => readInstallationSettings(root)).toThrow(
      InstallationSettingsError,
    );

    // Refuses a directory (non-regular file) without leaking the full path.
    const dirRoot = testTempDir('runtime-settings-dir-');
    mkdirSync(installationSettingsPath(dirRoot));
    expect(() => readInstallationSettings(dirRoot)).toThrow(
      new RegExp(`^${INSTALLATION_SETTINGS_FILE} is not a regular`),
    );

    // Refuses an oversized (> 64 KiB) installation-settings.json.
    const bigRoot = testTempDir('runtime-settings-big-');
    writeFileSync(
      installationSettingsPath(bigRoot),
      `{"version":1,"runtime":"paseo"}${' '.repeat(65 * 1024)}`,
    );
    expect(() => readInstallationSettings(bigRoot)).toThrow(/too large/i);

    // Refuses writing an invalid runtime kind without creating the file.
    const invalidWriteRoot = testTempDir('runtime-settings-invalid-write-');
    expect(() =>
      writeInstallationSettings(invalidWriteRoot, {
        runtime: 'other' as 'paseo',
      }),
    ).toThrow(InstallationSettingsError);
    expect(existsSync(installationSettingsPath(invalidWriteRoot))).toBe(false);

    // Refuses writing to the real factory home (and a symlink to it) under VITEST.
    const realFactoryHome = defaultHome();
    expect(() =>
      writeInstallationSettings(realFactoryHome, { runtime: 'paseo' }),
    ).toThrow(InstallationError);
    const linkParent = testTempDir('runtime-settings-real-link-');
    const linkToReal = join(linkParent, 'home-link');
    symlinkSync(realFactoryHome, linkToReal);
    expect(() =>
      writeInstallationSettings(linkToReal, { runtime: 'paseo' }),
    ).toThrow(InstallationError);
  });

  test('a factory command runs on an installation set to standalone without calling paseo', () => {
    // pr-check-notices failed closed here until the builders' task job moved
    // to the standalone runtime (step D5), the cost tick until the cost job did
    // (step D8), and seat assignment until the lead did (step D6): it now seats
    // a session of the runtime's own records.
    const root = testTempDir('runtime-seat-assign-');
    const checkout = projectFixture(join(root, 'product'));
    writeInstallationSettings(root, { runtime: 'standalone' });
    const lead = createStandaloneRuntime({ home: root, run: realRunner }).start(
      {
        role: 'lead',
        entry: { provider: 'claude', model: 'claude-sonnet-4-6' },
        workspace: { folder: checkout },
        labels: { team: PROJECT.team, role: 'lead', phase: '2' },
        prompt: 'You are the lead.',
        interactive: true,
      },
    ).id!;
    // A `paseo` first on the PATH that only records that it ran.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'paseo'),
      `#!/bin/sh\necho "$@" >> '${join(root, 'paseo-called')}'\nexit 1\n`,
      { mode: 0o755 },
    );
    const cli = resolve(import.meta.dirname, '../factory.ts');
    const result = spawnSync(
      process.execPath,
      ['--experimental-strip-types', cli, 'seat', 'assign', 'lead', lead],
      {
        encoding: 'utf8',
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: root,
          TMPDIR: process.env.TMPDIR,
          VITEST: '1',
          FACTORY_HOME: root,
          FACTORY_PRODUCT_DIR: checkout,
        },
        timeout: 15_000,
      },
    );
    expect(result.stderr + result.stdout).not.toMatch(/not implemented/i);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(root, 'paseo-called'))).toBe(false);
    expect(readFileSync(rosterPath(root), 'utf8')).toContain(
      `| Lead | ${lead} |`,
    );
  });
});

describe('factory reads go through the AgentRuntime seam without invoking Paseo directly', () => {
  const noPaseo: Runner = (command, args) => {
    if (command === 'paseo')
      throw new Error(`unexpected direct paseo call: ${args.join(' ')}`);
    return { code: 0, stdout: '', stderr: '' };
  };

  test('listings, cost, usage, sweeps, capacity, notices and ownership checks use an injected runtime', () => {
    const root = testTempDir('runtime-wiring-');
    const paths = factoryPaths({ FACTORY_HOME: root });
    const checkout = join(root, 'checkout');
    const worktrees = join(root, PRODUCT.paseoWorktreeRoot, 'abcd', 'seat-a');
    mkdirSync(checkout, { recursive: true });
    mkdirSync(worktrees, { recursive: true });

    const { runtime, calls } = makeStubRuntime({
      sessions: [
        {
          id: SESSION_ID,
          status: 'idle',
          provider: 'claude/claude-sonnet-5-5',
          cwd: worktrees,
          archivedAt: null,
          labels: { team: PROJECT.team, role: 'platform' },
        },
      ],
      details: {
        [SESSION_ID]: {
          id: SESSION_ID,
          model: 'claude-sonnet-5-5',
          cost: 12.5,
          archived: false,
          createdAt: '2026-12-24T00:00:00.000Z',
          updatedAt: '2026-12-24T01:00:00.000Z',
        },
      },
      logs: {
        [SESSION_ID]: {
          sessionId: SESSION_ID,
          messages: [
            { id: 'm1', type: 'assistant_message', text: 'Depends on: #42' },
          ],
          raw: '{}',
        },
      },
      workspaces: [
        {
          id: 'wks_1',
          project: PRODUCT.paseoProject,
          isolation: 'worktree',
          cwd: worktrees,
        },
      ],
      usage: [
        {
          account: 'claude',
          window: 'weekly',
          usedPct: 50,
          resetsAt: '2026-12-28T00:00:00.000Z',
          observedAt: '2026-12-24T12:00:00.000Z',
        },
      ],
      projects: [{ projectId: 'prj_999', path: checkout }],
      schedules: [{ status: 'active', target: `agent:${SESSION_ID}` }],
    });

    // Listings & ownership checks
    expect(
      listedSessions(noPaseo, { team: PROJECT.team, roots: [root] }, runtime),
    ).toHaveLength(1);
    expect(ownerSessions(noPaseo, runtime).live()).toHaveLength(1);
    expect(ownerSessions(noPaseo, runtime).all()).toHaveLength(1);
    expect(projectWorktrees(noPaseo, root, '', runtime)).toBe(
      join(root, PRODUCT.paseoWorktreeRoot, 'abcd'),
    );
    expect(paseoWorktreesRel(noPaseo, root, '', runtime)).toBe(
      join(PRODUCT.paseoWorktreeRoot, 'abcd'),
    );
    expect(reviewProjectId(noPaseo, '', checkout, runtime)).toBe('prj_999');
    expect(
      pendingHeartbeats(noPaseo, [SESSION_ID], runtime).get(SESSION_ID),
    ).toBe(1);

    // Capacity
    const capSessions = factorySessions(runtime.list(), [
      { team: PROJECT.team, standing: [] },
    ]);
    expect(capSessions?.claude).toEqual({ platform: [SESSION_ID.slice(0, 8)] });

    // The injected listing has a readable, empty legacy record store.
    mkdirSync(join(root, 'agents'), { recursive: true });
    // Cost snapshot
    const snap = takeSnapshot({
      paths,
      run: noPaseo,
      runtime,
      now: () => new Date('2026-12-24T12:00:00.000Z'),
      dirs: {
        agentsDir: join(root, 'agents'),
        projectsDir: join(root, 'claude'),
        codexSessionsDir: join(root, 'codex'),
      },
    });
    expect(snap.agents[SESSION_ID]?.cost).toBe(12.5);

    // Usage collection
    const now = new Date('2026-12-24T12:00:00.000Z');
    collectUsage(
      root,
      noPaseo,
      () => now,
      () => true,
      () => undefined,
      () => null,
      runtime,
    );
    expect(readUsage(root, now)).toHaveLength(1);

    // Notices, inspect, logs
    const state = emptyState();
    foldLines(state, [
      JSON.stringify({
        v: 1,
        ts: '2026-12-24T02:00:00Z',
        by: 'platform:11111111',
        op: 'ask',
        subject: 'ask:choice',
        fields: {
          for: 'owner',
          question: 'Which?',
          answer_kind: 'choice',
          options: [
            { id: '1', label: 'A' },
            { id: '2', label: 'B' },
          ],
        },
      }),
    ]);
    expect(
      decisionsSinceTurn(noPaseo, SESSION_ID, () => state, runtime),
    ).toContain('Which?');
    expect(reloadProblem(noPaseo, SESSION_ID, runtime)).toBeNull();
    expect(recentMessages(noPaseo, SESSION_ID, runtime)).toEqual([
      { id: 'm1', type: 'assistant_message', text: 'Depends on: #42' },
    ]);
    expect(
      tellLiveSession(noPaseo, { lead: SESSION_ID }, 'lead', 'hello', 'queue', {
        runtime,
      }),
    ).toBe('absent');

    // sendToRole and notifyRoutes read sessions through runtime before any send
    const sendOut: string[] = [];
    expect(
      sendToRole(
        {
          run: noPaseo,
          runtime,
          roster: { lead: OTHER_ID },
          env: {},
          out: (line) => sendOut.push(line),
        },
        'lead',
        'hello',
      ).code,
    ).toBe(1);
    expect(sendOut[0]).toContain('is not listed');

    const notifyOut: string[] = [];
    notifyRoutes([], {
      run: noPaseo,
      runtime,
      now,
      stateFile: join(root, 'watch-notified.json'),
      jobFile: join(root, 'watch-job.json'),
      roster: { lead: SESSION_ID },
      out: (line) => notifyOut.push(line),
    });

    // Sweeps read sessions and workspaces through the runtime without calling paseo
    const scratch = join(root, 'scratch');
    mkdirSync(scratch, { mode: 0o700 });
    writeFileSync(join(scratch, '.crewmill-scratch'), 'crewmill-scratch\n');
    const sweepRun: Runner = (command, args) => {
      if (command === 'paseo')
        throw new Error(`unexpected direct paseo call: ${args.join(' ')}`);
      if (command === 'lsof')
        return { code: 0, stdout: `n${root}\n`, stderr: '' };
      if (command === 'ps') return { code: 0, stdout: 'node\n', stderr: '' };
      if (command === 'git')
        return { code: 0, stdout: `worktree ${checkout}\n\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const sweepOut: string[] = [];
    expect(
      sweep({
        paths,
        run: sweepRun,
        runtime,
        now: () => now,
        mode: 'dry',
        root: scratch,
        home: root,
        repo: checkout,
        program: root,
        roster: () => ({ lead: SESSION_ID }),
        agentsDir: join(root, 'agents'),
        cwd: root,
        uid: process.getuid!(),
        lstat: lstatSync,
        out: (line) => sweepOut.push(line),
      }),
    ).toBe('refused');
    expect(sweepOut.join('\n')).not.toContain('session list could not be read');

    const wsRoot = join(root, PRODUCT.paseoWorktreeRoot, 'abcd');
    const wsOut: string[] = [];
    workspaceSweep({
      paths,
      run: sweepRun,
      runtime,
      now: () => now,
      mode: 'dry',
      scratchRoot: scratch,
      paseoWorktrees: wsRoot,
      productCheckout: checkout,
      home: root,
      repo: checkout,
      repoSlug: PRODUCT.repo,
      roster: () => ({ lead: SESSION_ID }),
      cwd: root,
      uid: process.getuid!(),
      lstat: lstatSync,
      out: (line) => wsOut.push(line),
      tell: () => true,
    });
    expect(wsOut.join('\n')).not.toContain('workspace list could not be read');
    expect(wsOut.join('\n')).not.toContain('session list could not be read');

    const methods = new Set(calls.map((c) => c.method));
    expect(methods).toContain('list');
    expect(methods).toContain('inspect');
    expect(methods).toContain('logs');
    expect(methods).toContain('workspace.list');
    expect(methods).toContain('usage');
    expect(methods).toContain('projects');
    expect(methods).toContain('schedules');
    expect(runtimeFor(noPaseo, { runtime })).toBe(runtime);
  });

  test('no factory module outside runtime/paseo.ts directly runs read-only paseo commands', () => {
    const factoryDir = join(import.meta.dirname, '..');
    const sourceFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'test' || entry.name === 'example-project')
            continue;
          walk(full);
        } else if (
          entry.name.endsWith('.ts') &&
          !entry.name.endsWith('.test.ts')
        ) {
          sourceFiles.push(full);
        }
      }
    };
    walk(factoryDir);

    const readCall =
      /['"]paseo['"]\s*,\s*\[\s*['"](?:ls|inspect|logs|usage|project|schedule)['"]|['"]paseo['"]\s*,\s*\[\s*['"]workspace['"]\s*,\s*['"]ls['"]/g;
    const offenders: string[] = [];
    for (const file of sourceFiles) {
      const rel = relative(factoryDir, file);
      if (rel === 'runtime/paseo.ts') continue;
      const content = readFileSync(file, 'utf8');
      if (readCall.test(content)) offenders.push(rel);
      readCall.lastIndex = 0;
    }
    expect(offenders).toEqual([]);
  });
});

describe("the Paseo runtime reads its daemon's start (issue 267)", () => {
  /** A time as `ps -o lstart=` prints it: local time, to the second. */
  const lstart = (at: Date) =>
    at
      .toDateString()
      .replace(
        / 0?(\d+) (\d{4})$/,
        (_, day: string, year: string) =>
          ` ${day.padStart(2, ' ')} ${at.toTimeString().slice(0, 8)} ${year}`,
      );
  const STATUS = {
    pid: 31599,
    startedAt: '2026-12-25T20:57:00.187Z',
    workerPid: 31602,
    localDaemon: 'running',
  };

  test('reads paseo status, and the later start of its worker when ps can say', () => {
    const calls: { command: string; args: string[]; timeoutMs?: number }[] = [];
    const worker = new Date('2026-12-25T21:30:05Z');
    const rt = createPaseoRuntime((command, args, options) => {
      calls.push({ command, args, timeoutMs: options?.timeoutMs });
      return command === 'ps'
        ? { code: 0, stdout: `${lstart(worker)}\n`, stderr: '' }
        : ok(STATUS);
    });
    expect(rt.startedAt!().toISOString()).toBe('2026-12-25T21:30:05.000Z');
    expect(paseoStatusArgs()).toEqual(['status', '--json']);
    expect(calls).toEqual([
      { command: 'paseo', args: ['status', '--json'], timeoutMs: 10_000 },
      {
        command: 'ps',
        args: ['-o', 'lstart=', '-p', '31602'],
        timeoutMs: 10_000,
      },
    ]);
  });

  test("keeps the daemon's start when the worker's cannot be read or is no time it could have started at", () => {
    const now = Date.parse('2026-12-26T00:00:00Z');
    const daemon = '2026-12-25T20:57:00.187Z';
    for (const printed of [
      '',
      'Fr 25 Dez 21:30:05 2026',
      // The second the daemon started, as ps truncates it: not later.
      lstart(new Date('2026-12-25T20:57:00Z')),
      lstart(new Date('2026-12-25T20:00:00Z')),
      lstart(new Date('2026-12-26T01:00:00Z')),
    ])
      expect(paseoStartedAt(STATUS, () => printed, now)?.toISOString()).toBe(
        daemon,
      );
    expect(
      paseoStartedAt(
        { startedAt: daemon },
        () => {
          throw new Error('ps must not run without a worker');
        },
        now,
      )?.toISOString(),
    ).toBe(daemon);
    expect(
      paseoStartedAt(
        { startedAt: daemon, workerPid: '31602' },
        () => 'x',
        now,
      )?.toISOString(),
    ).toBe(daemon);
  });

  test('an answer with no daemon start, or a daemon that does not answer, is a RuntimeError', () => {
    for (const result of [
      ok({ localDaemon: 'stopped' }),
      ok({ startedAt: 'yesterday' }),
      ok({ startedAt: '2999-01-01T00:00:00.000Z' }),
      ok([STATUS]),
      { code: 0, stdout: 'not json', stderr: '' },
      {
        code: 1,
        stdout: '',
        stderr: JSON.stringify({
          error: { code: 'DAEMON_NOT_RUNNING', message: 'no daemon' },
        }),
      },
    ]) {
      const rt = createPaseoRuntime((command) =>
        command === 'ps' ? { code: 1, stdout: '', stderr: '' } : result,
      );
      expect(() => rt.startedAt!()).toThrow(RuntimeError);
    }
  });
});

describe('the Paseo runtime writes (issue 102)', () => {
  const failed = (stderr: string, signal?: string): RunResult => ({
    code: 1,
    stdout: '',
    stderr,
    ...(signal ? { signal } : {}),
  });

  test('a refused send or resume is a delivery with what Paseo said, not an error', () => {
    const rt = createPaseoRuntime(() =>
      failed('failed to reload session\nmore detail'),
    );
    expect(rt.send(SESSION_ID, 'hi', 'queue')).toEqual({
      delivered: false,
      error: 'failed to reload session\nmore detail',
    });
    expect(rt.resume(SESSION_ID, 'continue')).toEqual({
      delivered: false,
      error: 'failed to reload session\nmore detail',
    });
    // A send killed by a signal was not delivered either.
    const stopped = createPaseoRuntime(() => ({
      code: 0,
      stdout: '',
      stderr: '',
      signal: 'SIGTERM',
    }));
    expect(stopped.send(SESSION_ID, 'hi').delivered).toBe(false);
    expect(
      createPaseoRuntime(() => ok('')).send(SESSION_ID, 'hi', 'steer'),
    ).toEqual({ delivered: true });
  });

  test('a send or resume refused before running is an undelivered answer, and runs nothing', () => {
    let runs = 0;
    const rt = createPaseoRuntime(() => (runs++, ok('')));
    const send = rt.send(SESSION_ID, '--behavior=interrupt');
    expect(send.delivered).toBe(false);
    expect(send.error).toBe('invalid message for paseo command');
    expect(rt.send('--all', 'hi').delivered).toBe(false);
    expect(
      rt.send(SESSION_ID, 'hi', 'shout' as unknown as 'queue').delivered,
    ).toBe(false);
    expect(rt.resume('--all', 'continue').delivered).toBe(false);
    expect(rt.resume(SESSION_ID, '-x').delivered).toBe(false);
    expect(runs).toBe(0);
  });

  test('a send passes its timeout to the call, and nothing else', () => {
    const options: unknown[] = [];
    const rt = createPaseoRuntime((_command, _args, given) => {
      options.push(given);
      return ok('');
    });
    rt.send(SESSION_ID, 'hi', 'queue', { timeoutMs: 2500 });
    rt.send(SESSION_ID, 'hi');
    expect(options).toEqual([{ timeoutMs: 2500 }, undefined]);
  });

  test('a failed or stopped start, archive, workspace archive or wait is a RuntimeError with the code, output and signal', () => {
    const stopped = createPaseoRuntime(() => failed('timed out', 'SIGKILL'));
    const spec = {
      role: 'backend-a',
      entry: { provider: 'claude', model: 'claude-opus-5-5' },
      workspace: 'wks_1',
      prompt: 'hi',
    };
    for (const call of [
      () => stopped.start(spec),
      () => stopped.archive(SESSION_ID, { force: true }),
      () => stopped.workspace.archive('wks_1'),
      () => stopped.wait(SESSION_ID, 60),
      () =>
        stopped.workspace.create({
          isolation: 'local',
          path: '/work/shop',
          project: 'prj_1',
          title: 'T',
        }),
    ]) {
      try {
        call();
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(RuntimeError);
        expect(error).toMatchObject({
          reason: 'command-failed',
          code: 1,
          stderr: 'timed out',
          signal: 'SIGKILL',
        });
        expect((error as Error).message).toContain('was stopped by SIGKILL');
      }
    }
    // A code 0 with no signal is done.
    const done = createPaseoRuntime(() => ok(''));
    expect(() => done.archive(SESSION_ID)).not.toThrow();
    expect(() => done.workspace.archive('wks_1')).not.toThrow();
    expect(() => done.wait(SESSION_ID, 60)).not.toThrow();
  });

  test('a start runs as a top-level session: the caller’s own session ID never reaches paseo run', () => {
    const previous = process.env.PASEO_AGENT_ID;
    process.env.PASEO_AGENT_ID = OTHER_ID;
    try {
      const envs: (NodeJS.ProcessEnv | undefined)[] = [];
      createPaseoRuntime((_command, _args, options) => {
        envs.push(options?.env);
        return ok({ agentId: SESSION_ID });
      }).start({
        role: 'backend-a',
        entry: { provider: 'claude' },
        workspace: 'wks_1',
        prompt: 'hi',
      });
      expect(envs).toHaveLength(1);
      expect(envs[0]).toBeDefined();
      expect(envs[0]!.PASEO_AGENT_ID).toBeUndefined();
      expect(envs[0]!.PATH).toBe(process.env.PATH);
    } finally {
      if (previous === undefined) delete process.env.PASEO_AGENT_ID;
      else process.env.PASEO_AGENT_ID = previous;
    }
  });

  test('a worktree workspace opens on a new branch off its base, and reads back its folder', () => {
    const calls: string[][] = [];
    const rt = createPaseoRuntime((_command, args) => {
      calls.push(args);
      return ok({ workspaceId: 'wks_9f', cwd: '~/worktrees/shop-1' });
    });
    expect(
      rt.workspace.create({
        isolation: 'worktree',
        path: '/work/shop',
        project: 'prj_1',
        title: 'SHOP backend-a #7',
        branch: 'backend-a/issue-7-20261225-0947',
        base: 'origin/main',
        slug: 'shop-backend-a-7-20261225-0947',
      }),
    ).toEqual({ id: 'wks_9f', cwd: '~/worktrees/shop-1' });
    expect(calls[0]).toEqual([
      'workspace',
      'create',
      '--isolation',
      'worktree',
      '--path',
      '/work/shop',
      '--project',
      'prj_1',
      '--title',
      'SHOP backend-a #7',
      '--mode',
      'branch-off',
      '--new-branch',
      'backend-a/issue-7-20261225-0947',
      '--base',
      'origin/main',
      '--worktree-slug',
      'shop-backend-a-7-20261225-0947',
      '--json',
    ]);
  });

  test('the writes refuse a value Paseo would read as another flag', () => {
    const refused = (call: () => unknown) => {
      try {
        call();
        expect.unreachable();
      } catch (error) {
        expect((error as RuntimeError).reason).toBe('invalid-shape');
      }
    };
    const rt = createPaseoRuntime(() => {
      throw new Error('nothing runs for a refused value');
    });
    refused(() => rt.archive('--force'));
    refused(() => rt.workspace.archive('--all'));
    refused(() => rt.wait(SESSION_ID, 0));
    refused(() => rt.wait('-1', 60));
    const worktree = {
      isolation: 'worktree' as const,
      path: '/work/shop',
      project: 'prj_1',
      title: 'T',
      branch: 'a/b',
      base: 'origin/main',
      slug: 'shop-1',
    };
    refused(() => paseoWorkspaceCreateArgs({ ...worktree, branch: '-b' }));
    refused(() => paseoWorkspaceCreateArgs({ ...worktree, base: 'a..b' }));
    refused(() => paseoWorkspaceCreateArgs({ ...worktree, slug: '../up' }));
    const spec = {
      role: 'onboarding',
      entry: { provider: 'codex' },
      workspace: { folder: 'relative/checkout' },
      prompt: 'hi',
    };
    refused(() => paseoRunArgs(spec));
    refused(() =>
      paseoRunArgs({ ...spec, workspace: { folder: '/c' }, waitSeconds: 1.5 }),
    );
    // A dry run's stand-in workspace is only for a description.
    refused(() => paseoRunArgs({ ...spec, workspace: '<new workspace>' }));
  });

  test('describe names the command a dry run would run', () => {
    const rt = createPaseoRuntime(() => {
      throw new Error('a dry run runs nothing');
    });
    expect(rt.describe({ kind: 'workspace.archive', id: 'wks_1' })).toBe(
      'paseo workspace archive wks_1',
    );
    expect(
      rt.describe({
        kind: 'start',
        spec: {
          role: 'backend-a',
          entry: { provider: 'codex', model: 'gpt-6.2-sol' },
          workspace: '<new workspace>',
          prompt: 'a long fixed prompt',
        },
      }),
    ).toBe(
      'paseo run --no-wait --title backend-a --provider codex/gpt-6.2-sol --workspace <new workspace> <fixed prompt>',
    );
  });

  test('providers reads which providers Paseo can start, and why not', () => {
    const calls: { args: string[]; options: unknown }[] = [];
    const rt = createPaseoRuntime((_command, args, options) => {
      calls.push({ args, options });
      return ok([
        { provider: 'claude', status: 'available', enabled: 'Enabled' },
        { provider: 'copilot', status: 'unavailable', enabled: 'Disabled' },
        { provider: 'antigravity', status: 'loading', enabled: 'Enabled' },
        { provider: 'codex', status: 'unavailable', enabled: 'Enabled' },
        { provider: 'codex', status: 'available', enabled: 'Enabled' },
        { provider: 'Bad Name', status: 'available' },
        'not a row',
      ]);
    });
    expect(rt.providers()).toEqual([
      { provider: 'claude', available: true },
      { provider: 'copilot', available: false, reason: 'disabled in Paseo' },
      {
        provider: 'antigravity',
        available: false,
        reason: 'Paseo reports it loading',
      },
      { provider: 'codex', available: true },
    ]);
    expect(calls).toEqual([
      { args: ['provider', 'ls', '--json'], options: { timeoutMs: 10_000 } },
    ]);
    expect(() => createPaseoRuntime(() => ok({})).providers()).toThrow(
      'paseo provider ls did not return a list',
    );
  });
});
