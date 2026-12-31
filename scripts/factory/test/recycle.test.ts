import { queueLeadNote, readBook } from '../lead-notes.ts';
import {
  leadExitStatus,
  recoverExit,
  reviewExitOpen,
  reportExits,
} from '../provider-exit.ts';
import { defaultContextDirs } from '../context.ts';
import {
  SEATS,
  FACTORY,
  PRODUCT,
  USAGE_POLICY,
  PRODUCT_REPO,
  ROLE_LABEL,
  PROJECT as PROJECT_CONFIG,
  PROJECT_CONFIG as FULL_PROJECT_CONFIG,
  projectMarkerValue,
  TASK_PROJECT,
} from '../project.ts';
import { modelRoutes } from '../model-routes.ts';
import { notifyRoutes, readJob } from '../watch-notify.ts';
import { ok } from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  rmSync,
  statSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { waitingLines } from '../pending-requests.ts';
import { describe, expect, test, vi } from 'vitest';
import { emptyState, foldLines } from '../fold.ts';
import { factoryPaths, sharedRoot, type Paths } from '../log.ts';
import {
  accountOf,
  type Accounts,
  type Entry,
  type Routes,
} from '../capacity.ts';
import { capacityLines, routePolicy, Router } from '../router.ts';
import { readProviders } from '../runtime-providers.ts';
import {
  ALLOWED_MODES,
  BUILDERS,
  STANDING,
  closedWork,
  errorTail,
  failureSummary,
  promptFor,
  ROUTES,
  readLateStarts,
  recycle,
  PLACEHOLDER_PASEO_PROJECT_ID,
  PROJECT,
  sessionSpec,
  spawnRefusal,
  fullPath,
  type Deps,
  type Inspected,
  type PaseoAgent,
} from '../recycle.ts';
import { sendBehavior } from '../send.ts';
import { createPaseoRuntime, paseoRunArgs } from '../runtime/paseo.ts';
import { runtimeFor } from '../runtime/index.ts';
import { RuntimeError } from '../runtime/runtime.ts';
import { isBuilderRole } from '../builders.ts';
import { BEGIN, END, ROW } from '../roster.ts';
import { saveSeatState } from '../seat-state.ts';
import { MARKER, MARKER_TEXT } from '../scratch.ts';
import type { RunResult } from '../runner.ts';
import { watchLines } from '../resets/watch.ts';
import { COLLECTOR_FIELDS } from '../schema.ts';
import { current, record } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

// The replacement tests exercise the route table without a project's timed
// account policies. Their reservation and cutoff cases have separate tests.
vi.mock('../project.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../project.ts')>();
  return {
    ...actual,
    USAGE_POLICY: {
      ...actual.USAGE_POLICY,
      accounts: undefined,
      reserved: undefined,
    },
    TASK_PROJECT: {
      ...actual.TASK_PROJECT,
      maxBuilderSessionsWithoutAccount: undefined,
    },
  };
});

/** A session's `paseo run` arguments (a dry run's workspace allowed). */
const runArgs = (...args: Parameters<typeof sessionSpec>) =>
  paseoRunArgs(sessionSpec(...args), { preview: true });

const NOW = '2026-12-01T20:30:00Z';
const OLD = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
function sessionFolder(args: string[], root: string) {
  const folder = args
    .find((arg) => arg.startsWith('FACTORY_SCRATCH='))!
    .slice('FACTORY_SCRATCH='.length);
  expect(folder.startsWith(join(root, 's-'))).toBe(true);
  return folder;
}
const instruction =
  '\nKeep every scratch file in your own $FACTORY_SCRATCH folder.';
const NEW = 'aaaaaaaa-1111-4222-8333-444444444444';
const LEAD = '9cf01db2-b5de-49f5-8044-3d6fb5e0b665';
const OLD_WORKSPACE = 'wks_00000000000000aa';
const NEW_WORKSPACE = 'wks_00000000000000bb';

/** Claude Sonnet 5.6 at high thinking in auto mode: a session as most of these tests list it. */
const SONNET: Entry = {
  provider: 'claude',
  model: 'claude-sonnet-5-6',
  thinking: 'high',
  mode: 'auto',
};
const OPUS: Entry = { ...SONNET, model: 'claude-opus-5-6' };
/**
 * The plumbing's table: one Claude entry for every role, as the router started
 * (issue 3403). The tests of how the job judges, starts and archives use it, so
 * they do not change with the owner's order; that order is pinned in 'the
 * capacity router's real table' below, and a test that needs another table
 * sets `deps.routes`.
 */
const ONE_ENTRY: Routes = {
  reviewer: [OPUS],
  security: [OPUS],
  ...Object.fromEntries(BUILDERS.map((role) => [role, [SONNET]])),
};

interface Options {
  role?: string;
  status?: string;
  task?: string;
  mode?: string;
  /** `vendor/model` Paseo lists for the old session (default Claude Sonnet 5.6); null leaves it out. */
  provider?: string | null;
  cwd?: string;
  tokens?: number | null;
  updated?: string;
  created?: string;
  handover?: string | null;
  events?: object[];
  mode_?: 'off' | 'dry' | 'on';
  second?: boolean;
  runFails?: boolean;
  archiveFails?: boolean;
  last?: Record<string, string>;
  /** The transcript's context size, by agent ID (context.ts): a function, a number for every agent, or null. */
  context?: number | null | ((id: string) => number | null);
  /** More listed sessions: the reviewers, the RM, the lead. */
  others?: {
    id: string;
    role: string;
    status?: string;
    cwd?: string;
    workspaceId?: string;
    /** The team label (default shop); null leaves it off. */
    team?: string | null;
    /** The session that started this one (`paseo.parent-agent-id`): a child, not a seat. */
    parent?: string;
    task?: string;
    /** `vendor/model` Paseo lists for it (default: its role's entry in ONE_ENTRY, else Claude Sonnet 5.6). */
    provider?: string;
  }[];
  /** Sessions the second `paseo ls` shows and the first did not (started by hand meanwhile). */
  appearLater?: { id: string; role: string; status?: string; cwd?: string }[];
  lsFails?: boolean;
  /** The second `paseo ls` exits 0 with nothing on stdout. */
  emptyList?: boolean;
  /** The session the roster names for the role; null leaves the row out. */
  rosterId?: string | null;
  /** `paseo inspect` shows the session archived. */
  archived?: boolean;
  /** What the second `paseo ls` shows as the old session's status. */
  laterStatus?: string;
  /** The first listing on which laterStatus takes effect (defaults to the second). */
  statusChangesOnList?: number;
  unlabelledDesk?: boolean;
  /** What `paseo inspect` answers instead of the session. */
  inspect?: RunResult;
  /** `paseo inspect` fails for this session. */
  inspectFailsFor?: string;
  /** Fields of `paseo inspect`'s answer that differ for one session. */
  inspectedBy?: Record<string, Partial<Inspected>>;
  /** Processes on this machine beside the job's own: argv, and the environment `ps -E` shows (absent: hidden, as Apple's shells hide it). */
  processes?: { pid: number; ppid: number; argv: string; env?: string }[];
  /** `ps` fails, or shows no environment even for the job itself. */
  ps?: 'fails' | 'noenv';
  /** `paseo workspace create` fails. */
  workspaceFails?: boolean;
  /** `paseo workspace archive` fails. */
  workspaceArchiveFails?: boolean;
  /** The workspace the old session runs in (`paseo ls`); null: the listing names none. */
  oldWorkspace?: string | null;
  /** What `paseo workspace create` answers as the workspace ID (default: a fresh one). */
  createAnswers?: unknown;
  /** `paseo workspace ls` fails. */
  workspaceListFails?: boolean;
  /** The folder `paseo workspace ls` shows for the old workspace (default: the session's own). */
  oldWorkspaceFolder?: string;
  /** The main checkout is not the old session's worktree (the default: it is). */
  checkoutElsewhere?: boolean;
  /** `paseo project ls --json` fails. */
  projectListFails?: boolean;
  /** Projects `paseo project ls --json` returns (default: this project). */
  paseoProjects?: { projectId: string; name?: string }[];
  /** Override `deps.paseoProjectId`. */
  paseoProjectId?: string;
  /** True when `mode` came from the default (`FACTORY_RECYCLE` unset). */
  modeFromDefault?: boolean;
  /** What `paseo status --json` answers (default: the daemon does not answer). */
  daemonStatus?: RunResult;
  /** What `ps -o lstart=` prints for the daemon's worker (default: ps fails). */
  workerStart?: string;
}

function setup(options: Options = {}) {
  const home = testTempDir('shop-recycle-');
  const taskUsageDirs = {
    ...defaultContextDirs(home),
    agentsDir: join(home, '.paseo', 'agents'),
  };
  mkdirSync(taskUsageDirs.agentsDir, { recursive: true });
  const paths = factoryPaths({ FACTORY_HOME: home });
  const program = testTempDir('shop-program-');
  mkdirSync(join(program, 'handover'));
  mkdirSync(join(home, 'handover'));
  saveSeatState(home, []);
  mkdirSync(join(program, 'shop-backend'));
  // Use G5 for shared standing-seat behavior.
  const role = options.role ?? 'reviewer';
  if (options.handover !== null)
    writeFileSync(
      join(
        Object.hasOwn(STANDING, role) || role === 'lead' ? home : program,
        'handover',
        `${STANDING[role as keyof typeof STANDING]?.role ?? role}.md`,
      ),
      options.handover ??
        'RECYCLE-OK issue:790 2026-12-01T20:10:00Z\n\nbody that must never reach the prompt\n',
    );
  if (options.last)
    writeFileSync(
      join(home, 'recycle-last.json'),
      JSON.stringify(options.last),
    );
  const rosterId = options.rosterId === undefined ? OLD : options.rosterId;
  writeFileSync(
    join(home, 'roster.md'),
    [
      '## Roster',
      BEGIN,
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${role === 'lead' ? OLD : LEAD} | Claude |`,
      ...(['reviewer', 'security', 'backend-a', 'platform'].includes(role) &&
      rosterId
        ? [`| ${ROW[role]} | ${rosterId} | Claude |`]
        : []),
      END,
      '',
    ].join('\n'),
  );
  const agent: PaseoAgent = {
    id: OLD,
    name: 'SHOP backend expert A (Claude)',
    status: options.status ?? 'idle',
    labels: {
      team: PROJECT_CONFIG.team,
      ...(options.unlabelledDesk ? {} : { role }),
      ...(options.task ? { task: options.task } : {}),
    },
    ...(options.provider === null
      ? {}
      : { provider: options.provider ?? 'claude/claude-sonnet-5-6' }),
    ...(options.oldWorkspace === null
      ? {}
      : { workspaceId: options.oldWorkspace ?? OLD_WORKSPACE }),
  };
  // The lead's own session is always listed beside the replaced one.
  const listed: PaseoAgent[] = [
    agent,
    role === 'lead'
      ? {
          id: LEAD,
          name: 'reviewer',
          status: 'idle',
          labels: { team: PROJECT_CONFIG.team, role: 'reviewer' },
          provider: 'claude/claude-opus-5-6',
        }
      : {
          id: LEAD,
          name: 'lead',
          status: 'idle',
          labels: { team: PROJECT_CONFIG.team, role: 'lead' },
        },
  ];
  if (options.second)
    listed.push({ ...agent, id: 'bbbbbbbb-1111-4222-8333-444444444444' });
  for (const other of options.others ?? [])
    listed.push({
      id: other.id,
      name: other.role,
      status: other.status ?? 'idle',
      cwd: other.cwd?.replace(/^PROGRAM\//, `${program}/`),
      labels: {
        ...(other.team === null
          ? {}
          : { team: other.team ?? PROJECT_CONFIG.team }),
        ...(other.role ? { role: other.role } : {}),
        ...(other.parent ? { 'paseo.parent-agent-id': other.parent } : {}),
        ...(other.task ? { task: other.task } : {}),
      },
      ...(other.workspaceId ? { workspaceId: other.workspaceId } : {}),
      provider:
        other.provider ??
        `claude/${(Object.hasOwn(ONE_ENTRY, other.role) ? ONE_ENTRY[other.role]![0]! : SONNET).model}`,
    });
  const inspected: Inspected = {
    Id: OLD,
    Name: agent.name,
    Mode: options.mode ?? 'auto',
    Model: 'claude-sonnet-5-6',
    Cwd: options.cwd ?? `${program}/shop-backend`,
    Archived: options.archived ?? false,
    CreatedAt:
      options.created ??
      (isBuilderRole(role) ? '2026-12-01T18:00:00Z' : '2026-12-01T08:00:00Z'),
    UpdatedAt: options.updated ?? '2026-12-01T20:12:00Z',
    LastUsage:
      options.tokens === null
        ? {}
        : { ContextWindowUsedTokens: options.tokens ?? 1000 },
  };
  agent.cwd = inspected.Cwd;
  const calls: string[][] = [];
  let lists = 0;
  let deskProvider: string | undefined;
  const archivedIds = new Set<string>();
  const run = (command: string, args: string[]): RunResult => {
    calls.push([command, ...args]);
    const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
    if (command === 'gh' && args[0] === 'api' && args[1]?.includes('/pulls?'))
      return ok('[]');
    if (command === process.execPath) return ok('roster rewritten');
    if (command === 'ps' && args.includes('lstart=')) {
      // The start of the Paseo daemon's worker (runtime/paseo.ts startedAt).
      return options.workerStart === undefined
        ? { code: 1, stdout: '', stderr: '' }
        : ok(`${options.workerStart}\n`);
    }
    if (command === 'ps') {
      // The worker's own row is real, so every made-up pid here is above any
      // real one (Linux stops at 2^22): a clash would replace this row.
      if (options.ps === 'fails') return { code: 1, stdout: '', stderr: 'no' };
      const rows = [
        {
          pid: process.pid,
          ppid: 1,
          argv: 'node factory recycle',
          env: options.ps === 'noenv' ? undefined : 'PATH=/bin HOME=/h',
        },
        ...(options.processes ?? []),
      ];
      const withEnv = args[0].includes('E');
      return ok(
        rows
          .map((row) =>
            withEnv
              ? `${row.pid} ${row.argv}${row.env ? ` ${row.env}` : ''}`
              : `  ${row.pid}  ${row.ppid} ${row.argv}`,
          )
          .join('\n'),
      );
    }
    if (args[0] === 'status' && args[1] === '--json')
      return (
        options.daemonStatus ?? {
          code: 1,
          stdout: '',
          stderr: JSON.stringify({
            error: { code: 'DAEMON_NOT_RUNNING', message: 'no daemon' },
          }),
        }
      );
    if (args[0] === 'project' && args[1] === 'ls')
      return options.projectListFails
        ? { code: 1, stdout: '', stderr: 'no' }
        : ok(
            JSON.stringify(
              options.paseoProjects ?? [
                { projectId: PROJECT, name: PRODUCT.paseoProject },
              ],
            ),
          );
    if (args[0] === 'permit') return ok('[]');
    if (args[0] === 'ls') {
      // The global listing rides along with each plain one and answers the
      // same (session-listing.ts), so only the plain one is counted.
      if (!args.includes('--global')) lists += 1;
      if (lists > 1 && options.emptyList) return ok('');
      if (lists > 1 && options.lsFails)
        return { code: 1, stdout: '', stderr: 'no' };
      return ok(
        JSON.stringify([
          ...listed
            .filter((one) => !archivedIds.has(one.id))
            .map((one) =>
              lists >= (options.statusChangesOnList ?? 2) &&
              one.id === OLD &&
              options.laterStatus
                ? { ...one, status: options.laterStatus }
                : one,
            ),
          ...(deskProvider && !archivedIds.has(NEW)
            ? [
                {
                  ...agent,
                  id: NEW,
                  provider: deskProvider,
                  status: 'idle',
                  labels: { ...agent.labels, role },
                  workspaceId: NEW_WORKSPACE,
                },
              ]
            : []),
          ...(lists > 1
            ? (options.appearLater ?? []).map((other) => ({
                id: other.id,
                name: other.role,
                status: other.status ?? 'idle',
                cwd: other.cwd === 'SAME' ? inspected.Cwd : other.cwd,
                labels: { team: PROJECT_CONFIG.team, role: other.role },
              }))
            : []),
        ]),
      );
    }
    if (args[0] === 'inspect') {
      if (args[1] === options.inspectFailsFor)
        return { code: 1, stdout: '', stderr: 'AGENT_NOT_FOUND' };
      return (
        options.inspect ??
        ok(JSON.stringify({ ...inspected, ...options.inspectedBy?.[args[1]!] }))
      );
    }
    if (args[0] === 'workspace' && args[1] === 'ls')
      return options.workspaceListFails
        ? { code: 1, stdout: '', stderr: 'no' }
        : ok(
            JSON.stringify([
              {
                workspaceId: OLD_WORKSPACE,
                cwd: options.oldWorkspaceFolder ?? inspected.Cwd,
              },
              { workspaceId: NEW_WORKSPACE, cwd: inspected.Cwd },
            ]),
          );
    if (args[0] === 'workspace' && args[1] === 'create')
      return options.workspaceFails
        ? { code: 1, stdout: '', stderr: 'no' }
        : ok(
            JSON.stringify({
              workspaceId:
                'createAnswers' in options
                  ? options.createAnswers
                  : NEW_WORKSPACE,
              project: PRODUCT.paseoProject,
            }),
          );
    if (args[0] === 'workspace' && args[1] === 'archive')
      return options.workspaceArchiveFails
        ? { code: 1, stdout: '', stderr: 'no' }
        : ok('');
    if (args[0] === 'run') {
      if (options.runFails) return { code: 1, stdout: '', stderr: 'no' };
      if (role === 'lead') deskProvider = args[args.indexOf('--provider') + 1];
      return ok(JSON.stringify({ id: NEW }));
    }
    if (args[0] === 'logs')
      return ok(JSON.stringify({ agentId: args[1], items: [] }));
    if (args[0] === 'send') return ok('');
    if (args[0] === 'archive') {
      if (options.archiveFails) return { code: 1, stdout: '', stderr: 'no' };
      // Paseo's list no longer shows an archived session.
      archivedIds.add(args[1]!);
      return ok('');
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const state = emptyState();
  const lines = (
    options.events ?? [
      {
        subject: 'issue:790',
        state: 'closed',
        by: 'collector:backlog',
      },
    ]
  ).map((event) =>
    JSON.stringify({ v: 1, ts: '2026-12-01T10:00:00Z', op: 'set', ...event }),
  );
  foldLines(state, lines);
  // A test that names its events can have the job write to them: the log has them too.
  if (options.events)
    writeFileSync(paths.log, lines.map((line) => `${line}\n`).join(''));
  const out: string[] = [];
  const deps: Deps = {
    paths,
    taskUsageDirs,
    run,
    now: () => new Date(NOW),
    mode: options.mode_ ?? 'on',
    ...(options.modeFromDefault ? { modeFromDefault: true } : {}),
    ...(options.paseoProjectId !== undefined
      ? { paseoProjectId: options.paseoProjectId }
      : {}),
    program,
    roots: [program],
    scratch: join(program, 'scratch-root'),
    checkout: join(
      program,
      options.checkoutElsewhere ? 'main' : 'shop-backend',
    ),
    routes: ONE_ENTRY,
    context:
      options.context === undefined
        ? undefined
        : typeof options.context === 'function'
          ? options.context
          : () => options.context as number | null,
    roster: { command: process.execPath, args: ['roster', '--write'] },
    out: (line) => out.push(line),
  };
  return { deps, state, calls, out, program, paths };
}

const mutating = (calls: string[][]) =>
  calls.filter((call) => call[1] === 'run' || call[1] === 'archive');

/** A time as `ps -o lstart=` prints it: local time, to the second. */
function lstart(at: Date): string {
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][at.getDay()];
  const month = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[
    at.getMonth()
  ];
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
  return `${day} ${month} ${String(at.getDate()).padStart(2, ' ')} ${time} ${at.getFullYear()}`;
}

test.each(['ci-tests', 'dispatcher'])(
  'refuses to recycle retired seat %s',
  (role) => {
    const t = setup({ role, handover: null });
    writeFileSync(
      join(t.paths.root, 'handover', `${role}.md`),
      'RECYCLE-OK issue:790 2026-12-01T20:10:00Z\n',
    );
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(t.out).toContain(
      `REFUSED: ${role}: retired roles cannot be recycled`,
    );
    expect(mutating(t.calls)).toEqual([]);
  },
);

/** A failed archive's pending step (archiveOnce in recycle.ts), for what it is. */
const archivePending = (what: string) =>
  `${what} is not archived yet: its archive call failed (no); the next pass checks it again and retries once`;

/** What the pass after a pending archive says when its retry fails too. */
const RETRY_FAILED =
  'could NOT be archived: its archive call failed (no), and its retry on the next pass failed too: archive it by hand';

/** The pass after one that left an archive pending; with `archiveFails` its retry fails too. */
function nextPass(t: { deps: Deps; paths: Paths; out: string[] }) {
  t.out.length = 0;
  return recycle(t.deps, current(t.paths));
}

describe('pending dialogs', () => {
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
  // Neutralized permit ls summaries and pendingPermissions from the public
  // client on two scratch sessions, Paseo 0.22.4. Omit unrelated SDK metadata.
  const options = [{ label: 'North' }, { label: 'South' }];
  test.each([
    {
      name: 'request_user_input_async',
      description: 'Question',
      kind: 'question',
      input: {
        questions: [
          {
            id: '0',
            header: 'Question 1',
            question: 'Which folder?',
            options,
            isOther: true,
          },
        ],
      },
    },
    {
      name: 'AskUserQuestion',
      description: 'North / South',
      kind: 'question',
      input: {
        questions: [
          {
            question: 'Which folder?',
            header: 'Folder',
            options: [
              { label: 'North', description: 'Use the North folder' },
              { label: 'South', description: 'Use the South folder' },
            ],
            multiSelect: false,
            allowOther: true,
          },
        ],
      },
    },
    {
      name: 'Bash',
      description: '-',
      kind: 'tool',
      input: {
        command: 'touch neutral-empty.txt',
        description: 'Create empty file neutral-empty.txt in current folder',
      },
    },
  ])(
    'forwards $name once and only denies after delivery',
    ({ name, description, kind, input }) => {
      const t = setup({
        others: [
          { id: NEW, role: 'backend-a', team: 'elsewhere', status: 'running' },
        ],
      });
      const run = t.deps.run;
      const request = {
        agentId: OLD,
        agentShortId: OLD.slice(0, 7),
        id: 'req-1',
        name,
        description,
      };
      let fail = true;
      let gone = false;
      let reads = 0;
      const sent: string[] = [];
      const denied: string[][] = [];
      t.deps.run = (cmd, args, opts) => {
        if (cmd === 'paseo' && args[0] === 'permit') {
          if (args[1] === 'ls') {
            reads++;
            return ok(
              JSON.stringify(
                gone
                  ? []
                  : [
                      request,
                      { ...request, agentId: LEAD },
                      { ...request, agentId: NEW },
                    ],
              ),
            );
          }
          denied.push(args);
          return {
            code: 1,
            stdout: '',
            stderr: JSON.stringify({ error: { code: 'PERMISSION_NOT_FOUND' } }),
          };
        }
        if (
          cmd === process.execPath &&
          args[2]?.endsWith('permission-details.ts')
        ) {
          expect(args.slice(3)).toEqual([OLD]);
          return ok(
            JSON.stringify({
              agentId: OLD,
              requests: [
                {
                  id: request.id,
                  kind,
                  input,
                },
              ],
            }),
          );
        }
        if (
          cmd === 'paseo' &&
          args[0] === 'send' &&
          args[2]?.includes('DECISION:')
        ) {
          expect(args[1]).toBe(LEAD);
          if (fail) return { code: 1, stdout: '', stderr: 'unavailable' };
          sent.push(args[2]!);
          return ok('');
        }
        return run(cmd, args, opts);
      };
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(denied).toEqual([]);
      expect(reads).toBe(1);
      expect(
        waitingLines(t.paths.root, new Date(Date.parse(NOW) + 120000)).join(
          ' ',
        ),
      ).toContain('2m');
      fail = false;
      expect(nextPass(t)).toBe('idle');
      expect(nextPass(t)).toBe('idle');
      expect(sent).toHaveLength(1);
      if (kind === 'question') {
        expect(sent[0]).toContain('Which folder?');
        expect(sent[0]).toContain('North');
        expect(sent[0]).toContain('South');
      } else {
        expect(sent[0]).toContain('touch neutral-empty.txt');
      }
      expect(sent[0]).toContain(OLD);
      expect(sent[0]).toContain('crewmill send reviewer@' + OLD);
      expect(sent[0]).toContain(
        kind === 'question' ? 'Question from' : 'Permission request from',
      );
      expect(reads).toBe(3);
      expect(denied).toHaveLength(2);
      expect(
        readFileSync(join(t.paths.root, 'pending-requests.json'), 'utf8'),
      ).not.toContain(name);
      expect(denied[0]![5]).toContain('lead');
      expect(denied[0]![5]).toContain('message');
      expect(t.out.join(' ')).not.toContain('Could not close');
      for (const args of denied)
        expect(args.slice(0, 5)).toEqual([
          'permit',
          'deny',
          OLD,
          'req-1',
          '--message',
        ]);
      expect(mutating(t.calls)).toEqual([]);
      gone = true;
      expect(nextPass(t)).toBe('done');
      expect(waitingLines(t.paths.root, new Date(NOW))).toEqual([]);
      expect(sent).toHaveLength(1);
    },
  );

  test('missing details still send a bounded, quoted summary with the session and redact secrets', () => {
    const t = setup({ role: 'backend-a', task: '781' });
    const run = t.deps.run;
    const notices: string[] = [];
    const row = {
      id: 'req-1',
      agentId: OLD,
      name: 'Example',
      description: 'First line\nSecond line' + 'z'.repeat(5000),
    };
    t.deps.run = (cmd, args, opts) => {
      if (
        cmd === process.execPath &&
        args[2]?.endsWith('permission-details.ts')
      )
        return { code: 1, stdout: '', stderr: 'offline' };
      if (cmd === 'paseo' && args[0] === 'permit')
        return ok(
          JSON.stringify([
            row,
            { ...row, id: 'req-2', description: 'token=exampleexample' },
          ]),
        );
      if (cmd === 'paseo' && args[0] === 'send') {
        notices.push(args[2]!);
        return ok('');
      }
      return run(cmd, args, opts);
    };
    recycle(t.deps, t.state);
    expect(notices[0]).toContain('issue #781');
    expect(notices[0]).toContain('Options missing');
    expect(notices[0]).toContain('> First line\n> Second line');
    expect(notices[0]!.length).toBeLessThan(4500);
    expect(notices[1]).toContain('[redacted]');
    expect(t.out.join(' ')).toContain('summaries');
    expect(notices.join('')).not.toContain('exampleexample');
  });

  test('a failed denial carries its receipt into a fresh pass and only retries the denial', () => {
    const t = setup();
    const run = t.deps.run;
    let deliveries = 0;
    const receipts: unknown[] = [];
    const closes: string[][] = [];
    const row = {
      agentId: OLD,
      id: 'permission-a',
      name: 'Bash',
      description: '-',
    };
    t.deps.run = (cmd, args, opts) => {
      if (cmd === process.execPath)
        return ok(
          JSON.stringify({
            agentId: OLD,
            requests: [
              {
                id: row.id,
                kind: 'tool',
                input: { token: 'exampleexample', command: 'touch neutral' },
              },
            ],
          }),
        );
      if (cmd === 'paseo' && args[0] === 'permit') {
        if (args[1] === 'ls') return ok(JSON.stringify([row]));
        closes.push(args);
        // A worker restart here must see the success even if the first denial never returns.
        receipts.push(
          Object.values(
            JSON.parse(
              readFileSync(join(t.paths.root, 'pending-requests.json'), 'utf8'),
            ),
          ),
        );
        if (closes.length === 1)
          return { code: 1, stdout: '', stderr: 'network down' };
        return ok('[]');
      }
      if (cmd === 'paseo' && args[0] === 'send' && args[2]?.includes(OLD)) {
        expect(args[2]).toContain('[redacted]');
        expect(args[2]).not.toContain('exampleexample');
        deliveries++;
        return ok('');
      }
      return run(cmd, args, opts);
    };
    recycle(t.deps, t.state);
    expect(t.out.join(' ')).toContain('Will retry if still pending');
    const restarted = { ...t.deps, runtime: createPaseoRuntime(t.deps.run) };
    recycle(restarted, current(t.paths));
    expect(receipts).toMatchObject([
      [{ delivered: true, session: OLD }],
      [{ delivered: true, session: OLD }],
    ]);
    expect(closes).toHaveLength(2);
    expect(closes[1]).toEqual(closes[0]);
    expect(closes[0]!.slice(0, 4)).toEqual(['permit', 'deny', OLD, row.id]);
    expect(deliveries).toBe(1);
  });

  test.each([
    '{',
    JSON.stringify({ bad: { delivered: 'yes' } }),
    JSON.stringify({
      [JSON.stringify([OLD, 'req-1'])]: {
        session: NEW,
        role: 'reviewer',
        work: 'standing seat',
        since: 0,
        delivered: true,
      },
    }),
  ])(
    'a broken ledger never redirects a denial or replays a delivery (%#)',
    (bad) => {
      const t = setup();
      writeFileSync(join(t.paths.root, 'pending-requests.json'), bad);
      const runtime = createPaseoRuntime(t.deps.run);
      const send = vi.fn<typeof runtime.send>();
      const denyRequest = vi.fn<typeof runtime.denyRequest>();
      t.deps.runtime = {
        ...runtime,
        send,
        denyRequest,
        pendingRequests: () => [
          { agentId: OLD, id: 'req-1', name: 'Bash', description: '-' },
        ],
      };
      expect(recycle(t.deps, t.state)).toBe('refused');
      expect(t.out.join(' ')).toContain('pending request state');
      expect(send).not.toHaveBeenCalled();
      expect(denyRequest).not.toHaveBeenCalled();
      expect(mutating(t.calls)).toEqual([]);
    },
  );

  test('an unlisted request and a child with the seat label cannot route to the lead', () => {
    const t = setup({
      handover: null,
      others: [{ id: NEW, role: 'reviewer', parent: OLD }],
    });
    const runtime = createPaseoRuntime(t.deps.run);
    const send = vi.fn<typeof runtime.send>();
    const denyRequest = vi.fn<typeof runtime.denyRequest>();
    const unknown = 'befafabc-1111-4222-8333-444444444444';
    t.deps.runtime = {
      ...runtime,
      send,
      denyRequest,
      pendingRequests: () =>
        [NEW, unknown].map((agentId) => ({
          agentId,
          id: 'prompt',
          name: 'Bash',
          description: '-',
        })),
    };
    recycle(t.deps, t.state);
    expect(send).not.toHaveBeenCalled();
    expect(denyRequest).not.toHaveBeenCalled();
    expect(waitingLines(t.paths.root, new Date(NOW))).toEqual([]);
  });

  test('unreadable requests keep the seat occupied', () => {
    const t = setup();
    const run = t.deps.run;
    t.deps.run = (cmd, args, opts) =>
      cmd === 'paseo' && args[0] === 'permit'
        ? ok('unreadable')
        : run(cmd, args, opts);
    expect(recycle(t.deps, t.state)).toBe('refused');
    expect(mutating(t.calls)).toEqual([]);
  });
});

describe('who is due', () => {
  test('an idle standing session with a fresh line: replaced, new first', () => {
    const t = setup();
    expect(recycle(t.deps, t.state)).toBe('done');
    const order = mutating(t.calls).map((call) => call[1]);
    expect(order).toEqual(['run', 'archive']);
    expect(t.out.join('\n')).toContain('aaaaaaaa');
    expect(current(t.paths).subjects['agent:g5'].notes).toBe(1);
  });

  test('a fresh session does not inherit its predecessor’s line: it is not due until it writes its own', () => {
    // The successor was created after the line was written.
    const t = setup({ created: '2026-12-01T20:11:00Z' });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain("its predecessor's");
  });

  test('after the archive the roster is regenerated, and a failure of that is said, not fatal', () => {
    const t = setup();
    recycle(t.deps, t.state);
    const order = t.calls.map((call) =>
      call[0] === process.execPath ? 'roster' : call[1],
    );
    const archive = order.indexOf('archive');
    expect(archive).toBeGreaterThan(-1);
    expect(order[archive + 1]).toBe('roster');
    expect(t.out.join('\n')).toContain('roster regenerated');
  });

  test('a worktree that walks out of the roots by .. or a symlink is refused', () => {
    const t = setup();
    const outside = testTempDir('shop-outside-');
    const root = testTempDir('shop-root-');
    symlinkSync(outside, join(root, 'link'));
    t.deps.roots = [root];
    const viaLink = setup({ cwd: join(root, 'link') });
    viaLink.deps.roots = [root];
    expect(recycle(viaLink.deps, viaLink.state)).toBe('refused');
    const dotdot = setup({ cwd: `${root}/../${outside.split('/').pop()}` });
    dotdot.deps.roots = [root];
    expect(recycle(dotdot.deps, dotdot.state)).toBe('refused');
    expect(mutating(viaLink.calls)).toEqual([]);
  });

  test('the command is the reviewed defaults and nothing else: no copied mode, no extra flags', () => {
    const t = setup();
    recycle(t.deps, t.state);
    const run = t.calls.find((call) => call[1] === 'run')!;
    const flags = run.filter((arg) => arg.startsWith('--'));
    expect(flags).toEqual([
      '--no-wait',
      '--title',
      '--provider',
      '--thinking',
      '--mode',
      '--workspace',
      '--label',
      '--label',
      '--label',
      '--label',
      '--env',
      '--env',
      '--env',
      '--env',
      '--json',
    ]);
    // The scratch root the session is told to use, made with its marker.
    const own = sessionFolder(run, t.deps.scratch);
    expect(run).toContain(`scratch=seat:${basename(own)}`);
    expect(run).toContain(`FACTORY_SCRATCH=${own}`);
    expect(run).toContain(`TMPDIR=${own}`);
    expect(existsSync(join(own, MARKER))).toBe(false);
    expect(existsSync(join(own, '.factory-session'))).toBe(true);
    expect(existsSync(join(t.deps.scratch, MARKER))).toBe(true);
    // The role's entry in the table, never the old session's mode or model.
    expect(run[run.indexOf('--mode') + 1]).toBe(SONNET.mode);
    expect(run[run.indexOf('--provider') + 1]).toBe(
      `${OPUS.provider}/${OPUS.model}`,
    );
    // The session runs in the workspace opened for it, not in a folder of its own.
    expect(run[run.indexOf('--workspace') + 1]).toBe(NEW_WORKSPACE);
    expect(run).not.toContain('--cwd');
  });

  test('a scratch root that cannot be trusted is said so and the session starts without FACTORY_SCRATCH', () => {
    const t = setup();
    mkdirSync(t.deps.scratch, { recursive: true });
    writeFileSync(join(t.deps.scratch, 'mine.txt'), 'x');
    expect(recycle(t.deps, t.state)).toBe('done');
    const run = t.calls.find((call) => call[1] === 'run')!;
    expect(run.some((arg) => arg.startsWith('FACTORY_SCRATCH='))).toBe(false);
    expect(t.out.join('\n')).toContain('no scratch root for the new session');
    // The folder is left as it was: no marker is put into a folder with things in it.
    expect(existsSync(join(t.deps.scratch, MARKER))).toBe(false);
  });

  test('a dry pass makes no scratch root', () => {
    const t = setup({ mode_: 'dry' });
    recycle(t.deps, t.state);
    expect(existsSync(t.deps.scratch)).toBe(false);
  });

  test('the workspace opens first, on the worktree and in the team project', () => {
    const t = setup();
    recycle(t.deps, t.state);
    const opened = t.calls.findIndex((call) => call[1] === 'workspace');
    const created = t.calls.findIndex((call) => call[1] === 'run');
    expect(t.calls[opened]).toEqual([
      'paseo',
      'workspace',
      'create',
      '--isolation',
      'local',
      '--path',
      `${t.program}/shop-backend`,
      '--project',
      PROJECT,
      '--title',
      'SHOP reviewer',
      '--json',
    ]);
    expect(PROJECT).toBe(PRODUCT.paseoProjectId);
    expect(opened).toBeLessThan(created);
  });

  test('the prompt is fixed text and paths: handover contents never reach it', () => {
    const t = setup();
    recycle(t.deps, t.state);
    const prompt = t.calls.find((call) => call[1] === 'run')!.at(-1)!;
    expect(prompt).toBe(
      promptFor('reviewer', t.paths.root, 'g5.md') + instruction,
    );
    expect(prompt).not.toContain('must never reach');
    expect(prompt).toContain(
      `Read AGENTS.md at the root of your checkout, then docs/agents/README.md and ${t.paths.root}/handover/g5.md. Run crewmill roster for current seats.`,
    );
    expect(prompt).toContain(
      'Remove the RECYCLE-OK first line of that handover, then take up the work it names.',
    );
    // Replaced by checkout AGENTS.md: a successor must not follow the old rules.
    expect(prompt).not.toMatch(/operating-model|train-failure|\bRM\b/);
    expect(runArgs('reviewer', '/p', 'N').at(-1)).toBe(
      promptFor('reviewer', '/p'),
    );
  });

  test("the desk's prompt points to the lead-led setup note", () => {
    const prompt = promptFor('lead', '/p');
    const note = new URL('../../../docs/notes/setup.md', import.meta.url)
      .pathname;
    expect(TASK_PROJECT.setupNote).toBe(note);
    expect(prompt).toContain(
      `To set a repository up under the factory for the owner, follow ${note}.`,
    );
    expect(readFileSync(note, 'utf8')).toContain('crewmill setup');
    // A builder's prompt does not carry it.
    expect(promptFor('backend-a', '/p')).not.toContain('setup.md');
  });

  test.each([
    ['lead', 'a gate or lead role'],
    ['rm', 'a gate or lead role'],
    ['g5', 'a gate or lead role'],
    ['g6', 'a gate or lead role'],
    ['auditor', 'an unknown role'],
  ])('%s is never recycled (%s)', (role) => {
    const t = setup({ role });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    expect([...BUILDERS]).not.toContain(role);
  });

  test.each([
    ['a running agent', { status: 'running' }],
    ['a handover with no line', { handover: 'plain\n' }],
    ['no handover file', { handover: null }],
    [
      'a stale line from the previous task (the agent worked on after it)',
      {
        updated: '2026-12-01T20:29:00Z',
        handover: 'RECYCLE-OK issue:790 2026-12-01T09:00:00Z\n',
      },
    ],
  ])('%s is not due', (_, options) => {
    const t = setup(options as Options);
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
  });
});

// The lead (2026-12-04): a session that hands over in the middle of a task is
// replaced too, once it is idle and nothing of its own would die with it.
describe('a mid-task handover', () => {
  const open = [
    { subject: 'issue:790', state: 'open', by: 'collector:backlog' },
  ];
  const host = {
    pid: 4200500,
    ppid: 1,
    argv: '/fixture/alex/.local/bin/claude --output-format stream-json --mcp playwright test vitest',
    env: `PATH=/bin PASEO_AGENT_ID=${OLD}`,
  };
  const own = (argv: string, env = true) => [
    host,
    // The tool shell hides its environment: the session is found through its parent.
    { pid: 4200501, ppid: 4200500, argv: '/bin/zsh -c source snapshot' },
    {
      pid: 4200502,
      ppid: 4200501,
      argv,
      env: env
        ? `PATH=/bin PASEO_AGENT_ID=${OLD} TOKEN=never-shown`
        : undefined,
    },
  ];

  test('an idle session with a fresh line for open work is replaced, new first', () => {
    const t = setup({ events: open, processes: [host] });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(mutating(t.calls).map((call) => call[1])).toEqual([
      'run',
      'archive',
    ]);
  });

  test('its live claim goes to the new session', () => {
    const t = setup({
      events: [
        ...open,
        {
          subject: 'issue:790',
          by: 'g5:3c7d9fd3',
          fields: {
            claimed_by: 'g5:3c7d9fd3',
            claim_until: '2026-12-01T21:00:00Z',
          },
        },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(current(t.paths).subjects['issue:790'].fields).toMatchObject({
      claimed_by: 'g5:aaaaaaaa',
      claim_until: '2026-12-02T00:30:00Z',
    });
  });

  test('a claim stays where it is when the old session could not be archived', () => {
    const t = setup({
      archiveFails: true,
      events: [
        ...open,
        {
          subject: 'issue:790',
          by: 'g5:3c7d9fd3',
          fields: {
            claimed_by: 'g5:3c7d9fd3',
            claim_until: '2026-12-01T21:00:00Z',
          },
        },
      ],
    });
    // The archive is left pending, and the pass after it fails on its retry.
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(t.out.at(-1)).toContain(
      archivePending(`reviewer: the old session ${OLD.slice(0, 8)}`),
    );
    expect(current(t.paths).subjects['issue:790'].fields.claimed_by).toBe(
      'g5:3c7d9fd3',
    );
    expect(nextPass(t)).toBe('failed');
    expect(t.out.join('\n')).toContain(RETRY_FAILED);
    expect(current(t.paths).subjects['issue:790'].fields.claimed_by).toBe(
      'g5:3c7d9fd3',
    );
  });

  test.each([
    [
      'a heavy run waiting for its place',
      own('bash scripts/program/heavy.sh pnpm pr:check', false),
    ],
    ['a remote test', own('bash scripts/program/remote-test.sh b web', false)],
    ['Vitest', own('node ./node_modules/.bin/../vitest/vitest.mjs run')],
    ['a Vitest worker', own('node (vitest 3)')],
    ['Playwright', own('node /w/node_modules/@playwright/test/cli.js test')],
    ['pr:check', own('node /opt/homebrew/bin/pnpm pr:check')],
  ])('not while %s of its own is alive', (_, processes) => {
    for (const events of [open, undefined]) {
      const t = setup({ events, processes });
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(mutating(t.calls)).toEqual([]);
      const said = t.out.join('\n');
      expect(said).toMatch(/not due: reviewer .*\(pid 4200502\)/);
      // `ps -E` shows environments: none of one is ever printed.
      expect(said).not.toContain('never-shown');
    }
  });

  test.each([
    [
      'another session’s Vitest run',
      [
        {
          pid: 4200600,
          ppid: 1,
          argv: 'node /w/vitest.mjs run',
          env: 'PATH=/bin PASEO_AGENT_ID=bbbbbbbb-1111-4222-8333-444444444444',
        },
      ],
    ],
    [
      'its own tool servers and waiting shells',
      [
        ...own('npm exec @playwright/mcp@latest'),
        {
          pid: 4200503,
          ppid: 4200500,
          argv: '/bin/zsh -c for i in 1 2; do pgrep vitest; done',
        },
      ],
    ],
  ])('%s does not hold it', (_, processes) => {
    const t = setup({ events: open, processes });
    expect(recycle(t.deps, t.state)).toBe('done');
  });

  test('an agent ID in a command line is not the session’s: only the environment says whose a process is', () => {
    const t = setup({
      events: open,
      processes: [
        {
          pid: 4200700,
          ppid: 1,
          argv: `node /w/vitest.mjs run -t PASEO_AGENT_ID=${OLD} here`,
          env: 'PATH=/bin',
        },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('done');
  });

  test('another value that quotes an ID cannot hide the session’s own run', () => {
    const t = setup({
      events: open,
      processes: [
        {
          pid: 4200700,
          ppid: 1,
          argv: 'node /w/vitest.mjs run',
          env: `NOTE=see PASEO_AGENT_ID=bbbbbbbb-1111-4222-8333-444444444444 PATH=/bin PASEO_AGENT_ID=${OLD}`,
        },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
  });

  test.each([
    ['the process list fails', 'fails'],
    ['the process list shows no environments', 'noenv'],
  ] as const)('nothing is replaced when %s', (_, ps) => {
    const t = setup({ events: open, ps });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain('the process list could not be read');
  });
});

describe('what it refuses', () => {
  test('a mode outside the reviewed list, a worktree outside the roots', () => {
    const mode = setup({ mode: 'bypassPermissions' });
    expect(recycle(mode.deps, mode.state)).toBe('refused');
    expect(mutating(mode.calls)).toEqual([]);
    const cwd = setup({ cwd: '/fixture/alex/else' });
    expect(recycle(cwd.deps, cwd.state)).toBe('refused');
    expect(mutating(cwd.calls)).toEqual([]);
  });

  test('two live sessions for one role, and a role recycled under 30 minutes ago', () => {
    const two = setup({ second: true });
    expect(recycle(two.deps, two.state)).toBe('idle');
    expect(mutating(two.calls)).toEqual([]);
    const recent = setup({ last: { reviewer: '2026-12-01T20:10:00.000Z' } });
    expect(recycle(recent.deps, recent.state)).toBe('idle');
    expect(mutating(recent.calls)).toEqual([]);
    const old = setup({ last: { reviewer: '2026-12-01T19:00:00.000Z' } });
    expect(recycle(old.deps, old.state)).toBe('done');
  });

  test('a new session that does not start archives nothing, and waits for a late start', () => {
    const t = setup({ runFails: true });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls).map((call) => call[1])).toEqual(['run']);
    expect(t.out.at(-1)).toMatch(
      /^recycle unfinished: 1 step: pending: reviewer: the launch on .* was refused \(paseo run exited 1: no\); it may still start late/,
    );
  });

  test('an archive that fails is reported, not hidden', () => {
    const t = setup({ archiveFails: true });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(t.out.at(-1)).toMatch(/^recycle unfinished: 1 step: /);
    expect(t.out.at(-1)).toContain(
      archivePending(`reviewer: the old session ${OLD.slice(0, 8)}`),
    );
    expect(nextPass(t)).toBe('failed');
    expect(t.out.at(-1)).toMatch(/^recycle failed: /);
    expect(t.out.at(-1)).toContain(
      `reviewer: the old session ${OLD.slice(0, 8)} ${RETRY_FAILED}`,
    );
  });

  describe('an archive whose call fails is checked again before it is reported', () => {
    /**
     * The old session's archive call times out; `paseo inspect` shows it
     * archived from the `landsAt`th check on (never when absent).
     */
    const slow = (landsAt?: number) => {
      const t = setup();
      const run = t.deps.run;
      const pauses: number[] = [];
      let checks = 0;
      t.deps.pause = (ms) => pauses.push(ms);
      t.deps.run = (command, args, options) => {
        if (command === 'paseo' && args[0] === 'archive' && args[1] === OLD) {
          t.calls.push([command, ...args]);
          return { code: 1, stdout: '', stderr: 'The operation timed out' };
        }
        const answer = run(command, args, options);
        if (command === 'paseo' && args[0] === 'inspect' && args[1] === OLD) {
          if (pauses.length === 0) return answer;
          checks += 1;
          if (landsAt !== undefined && checks >= landsAt)
            return {
              ...answer,
              stdout: JSON.stringify({
                ...JSON.parse(answer.stdout),
                Archived: true,
              }),
            };
        }
        return answer;
      };
      return { t, pauses, checks: () => checks };
    };

    test('an archive that lands after its call timed out is logged as archived late, and the pass does not fail', () => {
      const { t, pauses, checks } = slow(3);
      expect(recycle(t.deps, t.state), t.out.join('\n')).toBe('done');
      expect(checks()).toBe(3);
      expect(pauses).toEqual([5_000, 5_000, 5_000]);
      expect(t.out).toContain(
        `reviewer: the old session ${OLD.slice(0, 8)} was archived late: its archive call failed (The operation timed out)`,
      );
      expect(t.out.join('\n')).not.toContain('could not be archived');
      expect(t.out.some((line) => line.startsWith('recycle '))).toBe(false);
    });

    const pendingFile = (t: { paths: Paths }) =>
      join(t.paths.root, 'recycle-pending-archives.json');

    test('an archive still not done after about 30 seconds is left pending, not failed', () => {
      const { t, pauses, checks } = slow();
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(checks()).toBe(6);
      expect(pauses.reduce((sum, ms) => sum + ms, 0)).toBe(30_000);
      expect(t.out.join('\n')).not.toContain('archived late');
      expect(t.out.at(-1)).toBe(
        `recycle unfinished: 1 step: pending: reviewer: the old session ${OLD.slice(0, 8)} is not archived yet: its archive call failed (The operation timed out); the next pass checks it again and retries once (then owed: the replacement record, the roster, the gate row)`,
      );
      expect(JSON.parse(readFileSync(pendingFile(t), 'utf8'))).toEqual([
        {
          kind: 'session',
          id: OLD,
          what: `reviewer: the old session ${OLD.slice(0, 8)}`,
          at: NOW.replace('Z', '.000Z'),
          said: 'its archive call failed (The operation timed out)',
          // The reviewer seat's replacement, finished once it is archived.
          owed: {
            role: 'reviewer',
            next: NEW,
            provider: expect.any(String),
          },
        },
      ]);
      expect(statSync(pendingFile(t)).mode & 0o777).toBe(0o600);
    });

    test.each(['closed', 'missing lead'])(
      'defers archive retries when the listing is %s',
      (kind) => {
        const { t } = slow();
        recycle(t.deps, t.state);
        const pending = readFileSync(pendingFile(t), 'utf8');
        const runtime = runtimeFor(t.deps.run, { root: t.paths.root });
        const before = t.calls.length;
        t.deps.runtime = {
          ...runtime,
          list: (scope) => {
            const rows = runtime.list(scope);
            return kind === 'closed'
              ? rows.map((row) => ({ ...row, status: 'closed' }))
              : rows.filter((row) => row.id !== LEAD);
          },
        };
        nextPass(t);
        expect(
          t.calls.slice(before).filter((call) => call.includes('archive')),
        ).toEqual([]);
        expect(readFileSync(pendingFile(t), 'utf8')).toBe(pending);
      },
    );

    test('a prompt on an old session cannot block its owed archive retry', () => {
      const { t } = slow();
      recycle(t.deps, t.state);
      const run = t.deps.run;
      t.deps.run = (cmd, args, opts) => {
        if (cmd === 'paseo' && args[0] === 'permit') {
          expect(args[1]).toBe('ls');
          return {
            code: 0,
            stdout: JSON.stringify([
              { id: 'req-1', agentId: OLD, name: 'Bash', description: '-' },
            ]),
            stderr: '',
          };
        }
        if (cmd === 'paseo' && args[0] === 'archive' && args[1] === OLD)
          return { code: 0, stdout: '', stderr: '' };
        return run(cmd, args, opts);
      };
      nextPass(t);
      expect(JSON.parse(readFileSync(pendingFile(t), 'utf8'))).toEqual([]);
      expect(t.out.join(' ')).toContain('archived on its retry');
      expect(waitingLines(t.paths.root, new Date(NOW))).toEqual([]);
    });

    test('an archive that lands by the next pass is logged as archived late there, with no retry', () => {
      const { t } = slow();
      recycle(t.deps, t.state);
      const before = t.calls.length;
      // Paseo finished it after the pass: it reads archived from now on.
      const run = t.deps.run;
      t.deps.run = (command, args, options) => {
        const answer = run(command, args, options);
        return command === 'paseo' && args[0] === 'inspect' && args[1] === OLD
          ? {
              ...answer,
              stdout: JSON.stringify({
                ...JSON.parse(answer.stdout),
                Archived: true,
              }),
            }
          : answer;
      };
      nextPass(t);
      expect(t.out).toContain(
        `reviewer: the old session ${OLD.slice(0, 8)} was archived late: its archive call failed (The operation timed out)`,
      );
      expect(
        t.calls.slice(before).filter((call) => call[1] === 'archive'),
      ).toEqual([]);
      expect(JSON.parse(readFileSync(pendingFile(t), 'utf8'))).toEqual([]);
      expect(t.out.join('\n')).not.toContain('could NOT be archived');
    });

    test.each([
      ['archives it', true],
      ['fails too', false],
    ])(
      'the next pass retries an archive still not done once: a retry that %s',
      (_, works) => {
        const { t } = slow();
        recycle(t.deps, t.state);
        const before = t.calls.length;
        const run = t.deps.run;
        t.deps.run = (command, args, options) =>
          works &&
          command === 'paseo' &&
          args[0] === 'archive' &&
          args[1] === OLD
            ? (t.calls.push([command, ...args]),
              { code: 0, stdout: '', stderr: '' })
            : run(command, args, options);
        const result = nextPass(t);
        expect(
          t.calls
            .slice(before)
            .filter((call) => call[1] === 'archive' && call[2] === OLD),
        ).toHaveLength(1);
        expect(JSON.parse(readFileSync(pendingFile(t), 'utf8'))).toEqual([]);
        if (works) {
          expect(t.out).toContain(
            `reviewer: the old session ${OLD.slice(0, 8)} is archived on its retry`,
          );
          expect(t.out.join('\n')).not.toContain('could NOT be archived');
        } else {
          expect(result).toBe('failed');
          expect(t.out.at(-1)).toMatch(/^recycle failed: /);
          expect(t.out.at(-1)).toContain(
            `reviewer: the old session ${OLD.slice(0, 8)} could NOT be archived: its archive call failed (The operation timed out), and its retry on the next pass failed too: archive it by hand, then finish by hand: the replacement record, the roster, the gate row`,
          );
        }
      },
    );

    test('a pending archive whose state cannot be read for 30 minutes fails the pass, naming what it owed', () => {
      const { t } = slow();
      recycle(t.deps, t.state);
      const run = t.deps.run;
      t.deps.run = (command, args, options) =>
        command === 'paseo' && args[0] === 'inspect' && args[1] === OLD
          ? { code: 1, stdout: '', stderr: 'no such session' }
          : run(command, args, options);
      t.deps.now = () => new Date(Date.parse(NOW) + 31 * 60_000);
      expect(nextPass(t)).toBe('failed');
      expect(t.out.at(-1)).toContain(
        `reviewer: the old session ${OLD.slice(0, 8)} could NOT be archived: its archive call failed (The operation timed out), and for 30 minutes its state could not be read: archive it by hand, then finish by hand: the replacement record, the roster, the gate row`,
      );
      expect(JSON.parse(readFileSync(pendingFile(t), 'utf8'))).toEqual([]);
    });

    test('an archive that lands when its replacement cannot be finished fails the pass, naming what is owed', () => {
      const { t } = slow(7);
      recycle(t.deps, t.state);
      // Archived by the next pass, but the roster cannot be read then.
      const run = t.deps.run;
      t.deps.run = (command, args, options) => {
        const answer = run(command, args, options);
        return command === 'paseo' && args[0] === 'inspect' && args[1] === OLD
          ? {
              ...answer,
              stdout: JSON.stringify({
                ...JSON.parse(answer.stdout),
                Archived: true,
              }),
            }
          : answer;
      };
      rmSync(join(t.paths.root, 'roster.md'));
      expect(nextPass(t)).toBe('failed');
      expect(t.out.join('\n')).toContain(
        `reviewer: the old session ${OLD.slice(0, 8)} is archived, but the roster could not be read to finish its replacement: finish by hand: the replacement record, the roster, the gate row`,
      );
    });

    test('a pending archive of a stopped seat is left untouched while it is stopped', () => {
      const { t } = slow();
      recycle(t.deps, t.state);
      saveSeatState(t.paths.root, [
        {
          role: 'qualityReviewer',
          action: 'stop',
          at: new Date(NOW).toISOString(),
          reason: 'paused by the operator',
        },
      ]);
      const before = t.calls.length;
      nextPass(t);
      expect(t.out).toContain(
        `waiting: reviewer: the old session ${OLD.slice(0, 8)} is not archived yet: its seat is stopped; the next pass checks it again (then owed: the replacement record, the roster, the gate row)`,
      );
      expect(
        t.calls
          .slice(before)
          .filter((call) => call[1] === 'archive' && call[2] === OLD),
      ).toEqual([]);
      expect(JSON.parse(readFileSync(pendingFile(t), 'utf8'))).toHaveLength(1);
      // Still stopped 31 minutes on: kept, not failed, and the 30 minutes start again.
      const later = new Date(Date.parse(NOW) + 31 * 60_000);
      t.deps.now = () => later;
      expect(nextPass(t)).not.toBe('failed');
      expect(t.out.join('\n')).not.toContain('could NOT be archived');
      const kept = JSON.parse(readFileSync(pendingFile(t), 'utf8'));
      expect(kept).toHaveLength(1);
      expect(kept[0].at).toBe(later.toISOString());
    });

    test('a pending entry whose ID is not one Paseo names is dropped, never passed to paseo', () => {
      const t = setup();
      writeFileSync(
        pendingFile(t),
        JSON.stringify([
          {
            kind: 'session',
            id: '--force',
            what: 'a bad entry',
            at: NOW,
            said: 'x',
          },
          {
            kind: 'workspace',
            id: '../elsewhere',
            what: 'another bad entry',
            at: NOW,
            said: 'x',
          },
        ]),
      );
      recycle(t.deps, t.state);
      expect(
        t.calls.filter(
          (call) => call.includes('--force') || call.includes('../elsewhere'),
        ),
      ).toEqual([]);
      expect(t.out.join('\n')).not.toContain('bad entry');
    });

    test('a pending archive whose state cannot be read stays pending, and is not retried', () => {
      const { t } = slow();
      recycle(t.deps, t.state);
      const before = t.calls.length;
      const run = t.deps.run;
      t.deps.run = (command, args, options) =>
        command === 'paseo' && args[0] === 'inspect' && args[1] === OLD
          ? { code: 1, stdout: '', stderr: 'daemon busy' }
          : run(command, args, options);
      nextPass(t);
      expect(t.out).toContain(
        `waiting: reviewer: the old session ${OLD.slice(0, 8)} is not archived yet: its state could not be read; the next pass checks it again (then owed: the replacement record, the roster, the gate row)`,
      );
      expect(
        t.calls.slice(before).filter((call) => call[1] === 'archive'),
      ).toEqual([]);
      expect(JSON.parse(readFileSync(pendingFile(t), 'utf8'))).toHaveLength(1);
    });

    test.each([
      ['lands', true, false],
      ['does not land', false, false],
      ['the active list cannot be read', false, true],
    ])(
      'a workspace whose archive call fails and %s is checked against the active workspaces',
      (_, lands, unread) => {
        const t = setup({ checkoutElsewhere: true });
        const run = t.deps.run;
        const pauses: number[] = [];
        t.deps.pause = (ms) => pauses.push(ms);
        t.deps.run = (command, args, options) => {
          if (
            command === 'paseo' &&
            args[0] === 'workspace' &&
            args[1] === 'archive'
          ) {
            t.calls.push([command, ...args]);
            return { code: 1, stdout: '', stderr: 'The operation timed out' };
          }
          // An unreadable active list never counts as the workspace gone.
          if (
            unread &&
            pauses.length > 0 &&
            command === 'paseo' &&
            args[0] === 'workspace' &&
            args[1] === 'ls'
          )
            return { code: 1, stdout: '', stderr: 'daemon busy' };
          const answer = run(command, args, options);
          // Once checked again, the workspace is gone from the active list.
          if (
            lands &&
            pauses.length > 0 &&
            command === 'paseo' &&
            args[0] === 'workspace' &&
            args[1] === 'ls'
          )
            return {
              ...answer,
              stdout: JSON.stringify(
                (JSON.parse(answer.stdout) as { workspaceId: string }[]).filter(
                  (one) => one.workspaceId !== OLD_WORKSPACE,
                ),
              ),
            };
          return answer;
        };
        const result = recycle(t.deps, t.state);
        expect(
          t.calls.filter(
            (call) => call[1] === 'workspace' && call[2] === 'archive',
          ),
        ).toEqual([['paseo', 'workspace', 'archive', OLD_WORKSPACE]]);
        if (lands) {
          expect(result, t.out.join('\n')).toBe('done');
          expect(pauses).toEqual([5_000]);
          expect(t.out).toContain(
            `the old workspace ${OLD_WORKSPACE} was archived late: its archive call failed (The operation timed out)`,
          );
        } else {
          expect(pauses).toHaveLength(6);
          expect(t.out.join('\n')).not.toContain('archived late');
          expect(t.out.join('\n')).toContain(OLD_WORKSPACE);
        }
      },
    );
  });
});

describe('no second session of a role or in a worktree', () => {
  const LATER = 'cccccccc-1111-4222-8333-444444444444';

  test('a live session of the role started since the first read stops the run, and nothing is changed', () => {
    const t = setup({ appearLater: [{ id: LATER, role: 'reviewer' }] });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      'REFUSED: reviewer: another live reviewer session cccccccc exists',
    );
  });

  test('a live session of any role in the same worktree stops it', () => {
    // The newcomer is a designer in the old agent's own worktree ('SAME').
    // A standing role in the shared main checkout checks only its role: here
    // its worktree is its own.
    const same = setup({
      checkoutElsewhere: true,
      appearLater: [{ id: LATER, role: 'design', cwd: 'SAME' }],
    });
    expect(recycle(same.deps, same.state)).toBe('idle');
    expect(mutating(same.calls)).toEqual([]);
    expect(same.out.join('\n')).toContain(
      'REFUSED: reviewer: another live session cccccccc (design) works in',
    );
  });

  test('"~" is expanded before the worktrees are compared', () => {
    const old = {
      id: OLD,
      name: 'old',
      status: 'idle',
      labels: { team: PROJECT_CONFIG.team, role: 'reviewer' },
    };
    const listed = (cwd: string) => [
      old,
      {
        id: LATER,
        name: 'x',
        status: 'idle',
        cwd,
        labels: { team: PROJECT_CONFIG.team, role: 'design' },
      },
    ];
    const expand = (path: string) => fullPath(path, '/fixture/alex');
    expect(
      spawnRefusal(
        listed('~/wt/one'),
        'reviewer',
        '/fixture/alex/wt/one',
        OLD,
        expand,
      ),
    ).toContain('another live session cccccccc (design)');
    expect(
      spawnRefusal(
        listed('~/wt/two'),
        'reviewer',
        '/fixture/alex/wt/one',
        OLD,
        expand,
      ),
    ).toBeNull();
    expect(fullPath('~/a b', '/fixture/alex')).toBe('/fixture/alex/a b');
    expect(fullPath('/abs/~/x', '/fixture/alex')).toBe('/abs/~/x');
    expect(fullPath('~other/x', '/fixture/alex')).toBe('~other/x');
  });

  test('a symlinked spelling of the worktree is the same worktree', () => {
    const real = testTempDir('shop-real-');
    const link = join(testTempDir('shop-link-'), 'wt');
    symlinkSync(real, link);
    const list = [
      {
        id: OLD,
        name: 'old',
        status: 'idle',
        labels: { team: PROJECT_CONFIG.team, role: 'reviewer' },
      },
      {
        id: LATER,
        name: 'x',
        status: 'idle',
        cwd: link,
        labels: { team: PROJECT_CONFIG.team, role: 'design' },
      },
    ];
    expect(spawnRefusal(list, 'reviewer', real, OLD)).toContain(
      'another live session cccccccc (design)',
    );
  });

  test('a list that does not show the session being replaced, or an empty answer, never starts anything', () => {
    expect(spawnRefusal([], 'reviewer', '/w', OLD)).toContain('does not show');
    const empty = setup({ emptyList: true });
    expect(recycle(empty.deps, empty.state)).toBe('idle');
    expect(mutating(empty.calls)).toEqual([]);
    expect(empty.out.join('\n')).toContain(
      'the session list could not be read',
    );
  });

  test('a closed session of the role, or a live one elsewhere, does not stop it; an unreadable list does', () => {
    const fine = setup({
      appearLater: [
        { id: LATER, role: 'reviewer', status: 'closed' },
        {
          id: 'dddddddd-1111-4222-8333-444444444444',
          role: 'design',
          cwd: '/elsewhere',
        },
      ],
    });
    expect(recycle(fine.deps, fine.state)).toBe('done');
    const unreadable = setup({ lsFails: true });
    expect(recycle(unreadable.deps, unreadable.state)).toBe('idle');
    expect(mutating(unreadable.calls)).toEqual([]);
    expect(unreadable.out.join('\n')).toContain(
      'the session list could not be read',
    );
  });

  test('dry mode refuses the same way', () => {
    const t = setup({
      mode_: 'dry',
      appearLater: [{ id: LATER, role: 'reviewer' }],
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(t.out.join('\n')).not.toContain('DRY: would archive');
  });
});

describe('modes and the token notice', () => {
  test('off calls nothing, dry prints the command and changes nothing', () => {
    const off = setup({ mode_: 'off' });
    expect(recycle(off.deps, off.state)).toBe('off');
    expect(off.calls).toEqual([]);
    expect(off.out).toEqual(['recycling is off (FACTORY_RECYCLE=off)']);
    const defaulted = setup({ mode_: 'off', modeFromDefault: true });
    expect(recycle(defaulted.deps, defaulted.state)).toBe('off');
    expect(defaulted.calls).toEqual([]);
    expect(defaulted.out.join('\n')).toContain('defaulting to off');
    expect(defaulted.out.join('\n')).toContain('not from the installation');
    const dry = setup({ mode_: 'dry' });
    expect(recycle(dry.deps, dry.state)).toBe('dry');
    expect(mutating(dry.calls)).toEqual([]);
    expect(dry.out.join('\n')).toContain('DRY: would archive 3c7d9fd3');
  });

  test('refuses a placeholder or unknown Paseo project with DOUBT and starts nothing', () => {
    const placeholder = setup({
      paseoProjectId: PLACEHOLDER_PASEO_PROJECT_ID,
    });
    expect(recycle(placeholder.deps, placeholder.state)).toBe('refused');
    expect(placeholder.calls).toEqual([]);
    expect(placeholder.out.join('\n')).toContain(
      `DOUBT: product.paseoProjectId (${PLACEHOLDER_PASEO_PROJECT_ID}) is a placeholder`,
    );

    const unknown = setup({
      paseoProjects: [{ projectId: 'prj_other11111111111' }],
    });
    expect(recycle(unknown.deps, unknown.state)).toBe('refused');
    expect(mutating(unknown.calls)).toEqual([]);
    expect(unknown.out.join('\n')).toContain(
      `DOUBT: product.paseoProjectId (${PROJECT}) is unknown to Paseo`,
    );

    const unreadable = setup({ projectListFails: true });
    expect(recycle(unreadable.deps, unreadable.state)).toBe('refused');
    expect(mutating(unreadable.calls)).toEqual([]);
    expect(unreadable.out.join('\n')).toContain(
      'DOUBT: the Paseo project list could not be read',
    );

    // A project file and installation that leave the ID out take the one
    // Paseo project whose folder is the checkout (local-settings.ts). The fake
    // Paseo reads the list on each call, so it can name the setup's own paths.
    const derivedId = 'prj_d0d0d0d0d0d0d0d0';
    const listing = (
      projects: (deps: { checkout: string; program: string }) => unknown[],
    ) => {
      const listed: { projectId: string }[] = [];
      const t = setup({ paseoProjectId: '', paseoProjects: listed });
      listed.push(...(projects(t.deps) as { projectId: string }[]));
      return t;
    };
    const atCheckout = listing(({ checkout, program }) => [
      { projectId: 'prj_other11111111111', path: program },
      { projectId: derivedId, path: checkout },
    ]);
    expect(recycle(atCheckout.deps, atCheckout.state)).toBe('done');
    expect(
      atCheckout.calls.find(
        (call) => call[1] === 'workspace' && call[2] === 'create',
      ),
    ).toContain(derivedId);
    expect(
      atCheckout.calls.filter(
        (call) => call[1] === 'project' && call[2] === 'ls',
      ),
    ).toHaveLength(1);
    for (const projects of [
      ({ program }: { program: string }) => [
        { projectId: derivedId, path: program },
      ],
      ({ checkout }: { checkout: string }) => [
        { projectId: derivedId, path: checkout },
        { projectId: 'prj_e1e1e1e1e1e1e1e1', path: checkout },
      ],
    ]) {
      const refused = listing(projects as never);
      expect(recycle(refused.deps, refused.state)).toBe('refused');
      expect(mutating(refused.calls)).toEqual([]);
      expect(refused.out.join('\n')).toContain(
        'DOUBT: no one Paseo project has the checkout',
      );
    }
    const unlisted = setup({ paseoProjectId: '', projectListFails: true });
    expect(recycle(unlisted.deps, unlisted.state)).toBe('refused');
    expect(unlisted.out.join('\n')).toContain(
      'DOUBT: the Paseo project list could not be read',
    );

    const custom = 'prj_c0ffee1234567890';
    const verified = setup({
      paseoProjectId: custom,
      paseoProjects: [{ projectId: custom }],
    });
    expect(recycle(verified.deps, verified.state)).toBe('done');
    const create = verified.calls.find(
      (call) => call[1] === 'workspace' && call[2] === 'create',
    );
    expect(create).toContain(custom);
  });

  test('over 300k a standing session only gets a notice', () => {
    const t = setup({ context: 310_000, handover: 'no line here\n' });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      'agent:g5 (session 3c7d9fd3) has 310k tokens',
    );
    const fields = current(t.paths).subjects['agent:g5'].fields;
    expect(fields.recycle_due).toBe('tokens');
    expect(fields.context_k).toBe(310);
  });

  test('a builder is never measured: no notice however large, and an old one is cleared (issue 3501)', () => {
    const t = setup({
      role: 'backend-a',
      status: 'running',
      context: 900_000,
      events: [
        {
          subject: 'agent:backend-a',
          by: 'collector:recycle',
          fields: {
            recycle_due: 'tokens',
            context_k: 310,
            context_agent: OLD.slice(0, 8),
          },
        },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    expect(t.out.join('\n')).not.toContain('over the notice');
    const fields = current(t.paths).subjects['agent:backend-a'].fields;
    expect(fields.recycle_due ?? null).toBeNull();
    expect(fields.context_k ?? null).toBeNull();
    expect(fields.context_agent ?? null).toBeNull();
  });

  test('under the threshold there is no notice, and an unmeasured agent says so', () => {
    const under = setup({ tokens: 299_000, handover: 'no line here\n' });
    recycle(under.deps, under.state);
    expect(under.out.join('\n')).not.toContain('over the notice');
    expect(current(under.paths).subjects['agent:g5']).toBeUndefined();
    const none = setup({ tokens: null, handover: 'no line here\n' });
    recycle(none.deps, none.state);
    expect(none.out.join('\n')).toContain('context size is not available');
  });

  test('the transcript measure wins over the CLI, and a read that fails leaves a recorded notice alone', () => {
    const t = setup({
      tokens: 1000,
      context: 320_000,
      handover: 'no line here\n',
    });
    recycle(t.deps, t.state);
    expect(current(t.paths).subjects['agent:g5'].fields.recycle_due).toBe(
      'tokens',
    );
    // The next run cannot read the transcript and the CLI has nothing: unmeasured, not cleared.
    const again = setup({
      tokens: null,
      context: null,
      handover: 'no line here\n',
    });
    again.deps.paths = t.paths;
    recycle(again.deps, current(t.paths));
    expect(current(t.paths).subjects['agent:g5'].fields.recycle_due).toBe(
      'tokens',
    );
  });

  test('two live sessions of a role give one record: the larger, named, and stable run to run', () => {
    const REVIEWER_A = 'a2222222-1111-4222-8333-444444444444';
    const REVIEWER_B = 'a3333333-1111-4222-8333-444444444444';
    const sizes: Record<string, number> = {
      [REVIEWER_A]: 120_000,
      [REVIEWER_B]: 340_000,
    };
    const first = setup({
      role: 'security',
      context: (id) => sizes[id] ?? null,
      handover: 'no line here\n',
      others: [
        { id: REVIEWER_A, role: 'reviewer' },
        { id: REVIEWER_B, role: 'reviewer' },
      ],
    });
    recycle(first.deps, first.state);
    const events = () =>
      readFileSync(first.paths.log, 'utf8').trim().split('\n').length;
    const fields = () => current(first.paths).subjects['agent:g5'].fields;
    expect(fields()).toMatchObject({
      recycle_due: 'tokens',
      context_k: 340,
      context_agent: 'a3333333',
    });
    expect(first.out.join('\n')).toContain('(session a3333333) has 340k');
    const before = events();
    // Listed in the other order, and run again: nothing flips, nothing is written.
    first.deps.run = ((run) => (command: string, args: string[]) => {
      const result = run(command, args);
      return args[0] === 'ls'
        ? {
            ...result,
            stdout: JSON.stringify(
              (JSON.parse(result.stdout) as unknown[]).reverse(),
            ),
          }
        : result;
    })(first.deps.run);
    recycle(first.deps, current(first.paths));
    expect(events()).toBe(before);
    // The big one is archived: the small one is the role's reading, and the notice clears.
    sizes[REVIEWER_B] = 0;
    delete sizes[REVIEWER_B];
    recycle(first.deps, current(first.paths));
    expect(fields().recycle_due ?? null).toBeNull();
    expect(fields().context_agent ?? null).toBeNull();
  });

  test('a role with no live session keeps no notice: the record is cleared, not left naming an archived session', () => {
    const REVIEWER = 'a2222222-1111-4222-8333-444444444444';
    const first = setup({
      role: 'security',
      context: () => 350_000,
      handover: 'no line here\n',
      others: [{ id: REVIEWER, role: 'reviewer' }],
    });
    recycle(first.deps, first.state);
    expect(current(first.paths).subjects['agent:g5'].fields).toMatchObject({
      recycle_due: 'tokens',
      context_agent: 'a2222222',
    });
    // The reviewer is archived: only G6 is left, and it is small.
    const later = setup({
      role: 'security',
      context: 40_000,
      handover: 'no line here\n',
    });
    later.deps.paths = first.paths;
    recycle(later.deps, current(first.paths));
    const fields = current(first.paths).subjects['agent:g5'].fields;
    expect(fields.recycle_due ?? null).toBeNull();
    expect(fields.context_k ?? null).toBeNull();
    expect(fields.context_agent ?? null).toBeNull();
  });

  test.each([
    ['exits non-zero with no output', { code: 1, stdout: '', stderr: 'down' }],
    ['exits 0 with no output', { code: 0, stdout: '', stderr: '' }],
    [
      'exits non-zero with an empty list',
      { code: 1, stdout: '[]', stderr: '' },
    ],
  ])(
    'a `paseo ls` that %s is not an empty roster: every recorded notice stays',
    (_name, listing) => {
      const REVIEWER = 'a2222222-1111-4222-8333-444444444444';
      const first = setup({
        role: 'security',
        context: () => 350_000,
        handover: 'no line here\n',
        others: [{ id: REVIEWER, role: 'reviewer' }],
      });
      recycle(first.deps, first.state);
      const recorded = () =>
        current(first.paths).subjects['agent:g5'].fields.recycle_due;
      expect(recorded()).toBe('tokens');
      const later = setup({
        role: 'security',
        context: () => 40_000,
        handover: 'no line here\n',
      });
      later.deps.paths = first.paths;
      later.deps.run = ((run) => (command: string, args: string[]) =>
        args[0] === 'ls' ? listing : run(command, args))(later.deps.run);
      recycle(later.deps, current(first.paths));
      expect(recorded()).toBe('tokens');
    },
  );

  test('a role whose session cannot be read this run keeps its notice (a flaky read is not an archive)', () => {
    const REVIEWER = 'a2222222-1111-4222-8333-444444444444';
    const first = setup({
      role: 'security',
      context: () => 350_000,
      handover: 'no line here\n',
      others: [{ id: REVIEWER, role: 'reviewer' }],
    });
    recycle(first.deps, first.state);
    const again = setup({
      role: 'security',
      context: (id) => (id === REVIEWER ? null : 40_000),
      handover: 'no line here\n',
      others: [{ id: REVIEWER, role: 'reviewer' }],
    });
    again.deps.paths = first.paths;
    recycle(again.deps, current(first.paths));
    expect(current(first.paths).subjects['agent:g5'].fields.recycle_due).toBe(
      'tokens',
    );
  });

  test.each([null, 452_000])(
    'a replacement RM with context %s drops the archived RM notice',
    (nextContext) => {
      const earlier = 'a1111111-1111-4222-8333-444444444444';
      const replacement = 'a2222222-1111-4222-8333-444444444444';
      const first = setup({
        context: (id) => (id === earlier ? 310_000 : null),
        handover: 'no line here\n',
        others: [{ id: earlier, role: 'release-manager' }],
      });
      recycle(first.deps, first.state);
      const fields = () => current(first.paths).subjects['agent:rm'].fields;
      expect(fields()).toMatchObject({
        recycle_due: 'tokens',
        context_agent: 'a1111111',
        context_k: 310,
      });

      const next = setup({
        context: (id) => (id === replacement ? nextContext : null),
        handover: 'no line here\n',
        others: [{ id: replacement, role: 'release-manager' }],
      });
      next.deps.paths = first.paths;
      recycle(next.deps, current(first.paths));
      if (nextContext === null) {
        for (const field of ['recycle_due', 'context_agent', 'context_k'])
          expect(fields()[field] ?? null).toBeNull();
      } else {
        expect(fields()).toMatchObject({
          recycle_due: 'tokens',
          context_agent: 'a2222222',
          context_k: 450,
        });
      }
      expect(mutating(next.calls)).toEqual([]);
    },
  );

  test('a notice clears once the context is small again, and a steady size writes nothing', () => {
    const t = setup({ context: 330_000, handover: 'no line here\n' });
    recycle(t.deps, t.state);
    const steady = () => readFileSync(t.paths.log, 'utf8').split('\n').length;
    const before = steady();
    recycle(t.deps, current(t.paths));
    expect(steady()).toBe(before);
    const small = setup({ context: 40_000, handover: 'no line here\n' });
    small.deps.paths = t.paths;
    recycle(small.deps, current(t.paths));
    const fields = current(t.paths).subjects['agent:g5'].fields;
    // The fold drops a field set to null.
    expect(fields.recycle_due ?? null).toBeNull();
    expect(fields.context_k ?? null).toBeNull();
  });

  test('every role but the lead gets the notice, under its factory role, and none is replaced', () => {
    const t = setup({
      context: () => 350_000,
      handover: 'no line here\n',
      others: [
        { id: 'a1111111-1111-4222-8333-444444444444', role: 'release-manager' },
        { id: 'a3333333-1111-4222-8333-444444444444', role: 'security' },
        { id: 'a4444444-1111-4222-8333-444444444444', role: 'lead' },
        { id: 'a5555555-1111-4222-8333-444444444444', role: 'test-author' },
        // A label is Paseo data: an inherited object key is not a role.
        { id: 'a6666666-1111-4222-8333-444444444444', role: 'constructor' },
        { id: 'a7777777-1111-4222-8333-444444444444', role: '__proto__' },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    const subjects = current(t.paths).subjects;
    for (const role of ['rm', 'g5', 'g6'])
      expect(subjects[`agent:${role}`]?.fields.recycle_due).toBe('tokens');
    expect(subjects['agent:lead']).toBeUndefined();
    expect(subjects['agent:test-author']).toBeUndefined();
    expect(Object.keys(subjects).sort()).toEqual([
      'agent:g5',
      'agent:g6',
      'agent:rm',
    ]);
    // A session with no line to judge is never inspected. The two sessions
    // labelled lead are read for their ages only (the same age: none archived).
    expect(
      t.calls.filter((call) => call[1] === 'inspect').map((call) => call[2]),
    ).toEqual([LEAD, 'a4444444-1111-4222-8333-444444444444']);
  });

  test('a standing session over the threshold is still recycled only through its checked line', () => {
    const t = setup({ tokens: 900_000 });
    expect(recycle(t.deps, t.state)).toBe('done');
    const stale = setup({ tokens: 900_000, handover: 'RECYCLE-OK\n' });
    expect(recycle(stale.deps, stale.state)).toBe('idle');
    expect(mutating(stale.calls)).toEqual([]);
  });
});

// Paseo unloads a session idle for about an hour and lists it as closed until a
// message resumes it. A session that wrote its line and waits for work is
// exactly that.
describe('a session Paseo unloaded', () => {
  test('the roster session with a checked line is replaced and archived like an idle one', () => {
    const t = setup({ status: 'closed' });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(mutating(t.calls).map((call) => call[1])).toEqual([
      'run',
      'archive',
    ]);
  });

  test('without a line it is left alone', () => {
    const t = setup({ status: 'closed', handover: 'plain\n' });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      'not due: reviewer (3c7d9fd3): the handover has no RECYCLE-OK',
    );
  });

  test('a closed session the roster does not name is old, not unloaded', () => {
    const t = setup({ status: 'closed', rosterId: null });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
  });

  test('one inspect shows archived is not replaced', () => {
    const t = setup({ status: 'closed', archived: true });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
  });

  test('beside an awake session of the role it is not touched', () => {
    const t = setup({
      status: 'closed',
      others: [{ id: NEW, role: 'reviewer', status: 'running' }],
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    // Only the sweep reads it, for its age beside the awake one: the same age
    // archives neither, and nothing is decided about replacing it.
    expect(t.out.join('\n')).toContain(
      'made at the same moment as another: none is archived',
    );
  });
});

describe('doubt about the session to replace', () => {
  test('a roster session that is unlisted and cannot be inspected: another session of the role with a checked line is not replaced', () => {
    const GONE = 'eeeeeeee-1111-4222-8333-444444444444';
    const t = setup({ rosterId: GONE, inspectFailsFor: GONE });
    expect(recycle(t.deps, t.state)).toBe('refused');
    expect(mutating(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      "DOUBT: reviewer: the roster's session eeeeeeee could not be inspected: nothing is decided for the role",
    );
  });

  test('one that is running again at the fresh read is not archived', () => {
    const t = setup({ laterStatus: 'running' });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      'REFUSED: reviewer: the session being replaced is running again',
    );
  });

  test.each([
    ['fails', { code: 1, stdout: '', stderr: 'down' }],
    ['answers nothing', { code: 0, stdout: '', stderr: '' }],
    ['answers something else', { code: 0, stdout: 'starting', stderr: '' }],
    [
      'answers without saying whether it is archived',
      {
        code: 0,
        stdout: JSON.stringify({
          Cwd: '/x',
          Mode: 'auto',
          CreatedAt: '2026-12-01T08:00:00Z',
          UpdatedAt: '2026-12-01T20:12:00Z',
        }),
        stderr: '',
      },
    ],
    [
      'answers without its times',
      { code: 0, stdout: '{"Archived":false}', stderr: '' },
    ],
  ])(
    'an inspect that %s: the role is left alone and the run goes on',
    (_, inspect) => {
      const t = setup({ inspect });
      expect(recycle(t.deps, t.state)).toBe('refused');
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out.join('\n')).toContain(
        'DOUBT: reviewer: session 3c7d9fd3 could not be inspected',
      );
    },
  );
});

describe('a replacement between two sightings', () => {
  test('resets them: only two ticks in a row agree on a start', () => {
    const t = setup();
    const seen = join(t.paths.root, 'recycle-seen.json');
    writeFileSync(
      seen,
      JSON.stringify({
        design: { since: '2026-12-01T20:20:00Z', seen: '2026-12-01T20:20:00Z' },
      }),
    );
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toEqual({});
  });
});

// The lead (2026-12-04, 22:40Z): the job restarts G5, G6 and every other standing
// role on a RECYCLE-OK first line, and sends the lead the roster row to apply.
describe('a standing role that has handed over', () => {
  const G = 'cbaa96e7-afb8-44a7-ae95-1ebfc86c9d92';
  const line = 'RECYCLE-OK g5-review-boundary 2026-12-01T20:10Z\n';
  type Label = 'reviewer' | 'security';
  function standing(
    label: Label,
    file: string,
    options: Options & { text?: string } = {},
  ) {
    // The session the setup lists is no role the job replaces: G is the one.
    const t = setup({
      handover: null,
      role: 'auditor',
      ...options,
      others: [
        { id: G, role: label, status: options.status ?? 'idle' },
        ...(options.others ?? []),
      ],
    });
    writeFileSync(join(t.paths.root, 'handover', file), options.text ?? line);
    return t;
  }
  const row = (t: ReturnType<typeof setup>, name: string, id: string) =>
    writeFileSync(
      join(t.paths.root, 'roster.md'),
      [
        '## Roster',
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        `| Lead | ${LEAD} | Claude |`,
        `| ${name} | ${id} | Claude Opus 5.6 |`,
        '',
      ].join('\n'),
    );
  const ready = (t: ReturnType<typeof setup>, role: string) =>
    current(t.paths).subjects[`agent:${role}`]?.fields.gate_ready ?? null;
  const sends = (t: ReturnType<typeof setup>) =>
    t.calls.filter((call) => call[1] === 'send');

  test('every roster row has a session the job replaces, but the Lead and the retired release manager', () => {
    // The Lead row is not in ROW at all: the job never starts a lead.
    const missing = (rows: Record<string, string>) =>
      Object.keys(rows).filter(
        (label) =>
          label !== 'release-manager' &&
          !(BUILDERS as readonly string[]).includes(label) &&
          !Object.hasOwn(STANDING, label),
      );
    expect(missing(ROW)).toEqual([]);
    expect(missing({ ...ROW, auditor: 'Auditor' })).toEqual(['auditor']);
    expect(Object.keys(STANDING)).not.toContain('lead');
  });

  test.each([
    [
      'reviewer',
      'g5.md',
      'claude/claude-opus-5-6',
      'g5',
      'G5 quality reviewer',
    ],
    [
      'reviewer',
      'g5-reviewer-2.md',
      'claude/claude-opus-5-6',
      'g5',
      'G5 quality reviewer',
    ],
    [
      'security',
      'g6.md',
      'claude/claude-opus-5-6',
      'g6',
      'G6 security reviewer',
    ],
  ] as const)(
    'an idle %s with a checked line in %s is replaced with reviewed defaults and fixed words',
    (label, file, model, role, title) => {
      const t = standing(label, file);
      expect(recycle(t.deps, t.state)).toBe('done');
      const [run, archive] = mutating(t.calls);
      expect(run).toEqual([
        'paseo',
        'run',
        '--no-wait',
        '--title',
        'SHOP backend expert A (Claude)',
        '--provider',
        model,
        '--thinking',
        'high',
        '--mode',
        'auto',
        '--workspace',
        NEW_WORKSPACE,
        '--label',
        `team=${PROJECT_CONFIG.team}`,
        '--label',
        `role=${label}`,
        '--label',
        'phase=2',
        '--label',
        `scratch=seat:${basename(sessionFolder(run!, t.deps.scratch))}`,
        '--env',
        `FACTORY_AGENT_ROLE=${role}`,
        '--env',
        `FACTORY_SCRATCH=${sessionFolder(run!, t.deps.scratch)}`,
        '--env',
        `TMPDIR=${sessionFolder(run!, t.deps.scratch)}`,
        '--env',
        'CREWMILL_UNATTENDED=1',
        '--json',
        [
          `You are the ${PRODUCT.name} ${title}, a fresh session replacing your predecessor.`,
          `Read AGENTS.md at the root of your checkout, then docs/agents/README.md and ${t.paths.root}/handover/${file}. Run crewmill roster for current seats. For factory operations, see ${new URL('../../../docs/notes/README.md', import.meta.url).pathname}.`,
          'Remove the RECYCLE-OK first line of that handover, then take up the work it names.',
          'When you hand over, write that line as your last act, with nothing of yours still in flight; if work arrives after it, remove the line before you start.',
        ].join('\n') + instruction,
      ]);
      expect(archive).toEqual(['paseo', 'archive', G]);
      // The lead is not asked to replace what the job replaced.
      expect(ready(t, role)).toBeNull();
    },
  );

  // The first lines the gates really write.
  test.each([
    [
      'security',
      'g6.md',
      `RECYCLE-OK role:g6 2026-12-01T20:10:00Z: G6 recycled at a review boundary. ${'Main and trains. '.repeat(200)}`,
    ],
    ['reviewer', 'g5.md', 'RECYCLE-OK role:g5 2026-12-01 20:10 UTC'],
    [
      'security',
      'g6.md',
      'RECYCLE-OK G6 065d844f-a4e4-49be-a6dd-f6ce242734a5 2026-12-01T20:10Z: recycled on request.',
    ],
    // The rules file in a project checkout: `RECYCLE-OK <item> <utc>`.
    ['security', 'g6.md', 'RECYCLE-OK pr:1922 2026-12-01T20:10Z'],
    [
      'reviewer',
      'g5.md',
      'RECYCLE-OK issue:790 2026-12-01T20:10Z: handed over.',
    ],
    ['reviewer', 'g5.md', 'RECYCLE-OK #1922 2026-12-01T20:10:00Z'],
    ['security', 'g6.md', 'RECYCLE-OK 2026-12-01T20:10Z'],
  ] as const)('%s: the line it writes in %s counts', (label, file, text) => {
    const t = standing(label, file, { text: `${text}\n` });
    expect(recycle(t.deps, t.state)).toBe('done');
  });

  test.each([
    ['it is running', { status: 'running' }],
    ['the line is its predecessor’s', { created: '2026-12-01T20:11:00Z' }],
    ['it worked on after the line', { updated: '2026-12-01T20:29:00Z' }],
    [
      'the line is dated ahead of the clock',
      { text: 'RECYCLE-OK x 2026-12-01T21:10Z\n' },
    ],
    ['the handover has no line', { text: 'IN-PROGRESS g5\n' }],
    ['the line cannot be read', { text: 'RECYCLE-OK SECRETWORD\n' }],
    [
      'the time is only quoted inside the prose',
      { text: 'RECYCLE-OK not yet, last was 2026-12-01T20:10Z or so\n' },
    ],
    ['it cannot be inspected', { inspectFailsFor: G }],
    [
      'the words before the time say it is not ready',
      { text: 'RECYCLE-OK NOT READY: busy until 2026-12-01T20:10Z\n' },
    ],
    [
      'the one word before the time ends in a colon',
      { text: 'RECYCLE-OK NOT-READY: 2026-12-01T20:10Z\n' },
    ],
    [
      'more than one item stands before the time',
      { text: 'RECYCLE-OK NOT READY 2026-12-01T20:10Z\n' },
    ],
    [
      'the item is too long to be one',
      { text: `RECYCLE-OK ${'x'.repeat(61)} 2026-12-01T20:10Z\n` },
    ],
    // A gate's line must be the last thing it did: 5 minutes, not 15.
    [
      'a gate worked 6 minutes past its line',
      { updated: '2026-12-01T20:16:00Z' },
    ],
  ])('nothing happens when %s', (_, options) => {
    const t = standing('reviewer', 'g5.md', options);
    recycle(t.deps, t.state);
    expect(ready(t, 'g5')).toBeNull();
    expect(mutating(t.calls)).toEqual([]);
    expect(t.out.join('\n')).not.toContain('SECRETWORD');
  });

  // Ready, but the job may not: the record stands, so the watch tells the lead.
  test.each([
    [
      'a process of its own is alive',
      {
        processes: [
          {
            pid: 4200700,
            ppid: 1,
            argv: 'node /w/node_modules/vitest/vitest.mjs run',
            env: `PATH=/bin PASEO_AGENT_ID=${G}`,
          },
        ],
      },
      'a Vitest run of its own is alive',
    ],
    [
      'another live session holds the role',
      {
        others: [
          {
            id: 'dddddddd-1111-4222-8333-444444444444',
            role: 'reviewer',
            status: 'running',
          },
        ],
      },
      'reviewer has more than one live session',
    ],
    [
      'one was started by hand meanwhile',
      {
        appearLater: [
          { id: 'dddddddd-1111-4222-8333-444444444444', role: 'reviewer' },
        ],
      },
      'another live reviewer session dddddddd exists',
    ],
    [
      'its mode is not in the reviewed list',
      { mode: 'bypassPermissions' },
      'its mode bypassPermissions is not in the reviewed list',
    ],
    [
      'it was recycled under 30 minutes ago',
      { last: { reviewer: '2026-12-01T20:10:00Z' } },
      'recycled under 30 minutes ago',
    ],
  ])('a ready gate is left to the lead when %s', (_, options, said) => {
    const t = standing('reviewer', 'g5.md', options);
    recycle(t.deps, t.state);
    expect(mutating(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(said);
    expect(ready(t, 'g5')).toBe('cbaa96e7');
  });

  test('a dry run says what it would do, records the gate and sends nothing', () => {
    const t = standing('reviewer', 'g5.md', { mode_: 'dry' });
    expect(recycle(t.deps, t.state)).toBe('dry');
    expect(t.out.join('\n')).toContain('due: reviewer (cbaa96e7)');
    expect(t.out.join('\n')).toContain('DRY: would archive cbaa96e7');
    expect(mutating(t.calls)).toEqual([]);
    expect(sends(t)).toEqual([]);
    expect(ready(t, 'g5')).toBe('cbaa96e7');
  });

  test('a session in the shared main checkout does not block a gate that works there', () => {
    const shared = {
      others: [
        {
          id: 'eeeeeeee-1111-4222-8333-444444444444',
          role: 'security',
          cwd: 'PROGRAM/shop-backend',
        },
      ],
    };
    const t = standing('reviewer', 'g5.md', shared);
    expect(
      spawnRefusal(
        [
          { id: G, status: 'idle', labels: { team: PROJECT_CONFIG.team } },
          {
            id: 'eeeeeeee-1111-4222-8333-444444444444',
            status: 'idle',
            cwd: '/main',
            labels: { team: PROJECT_CONFIG.team, role: 'security' },
          },
        ] as never,
        'reviewer',
        '/main',
        G,
        (path) => path,
        true,
      ),
    ).toBeNull();
    expect(recycle(t.deps, t.state)).toBe('done');
  });

  // `g5-reviewer-2.md` comes first: it is the file G5 writes today.
  test.each([
    ['both hold a line', line, line, 'g5-reviewer-2.md'],
    ['only the second does', 'IN-PROGRESS g5\n', line, 'g5.md'],
    [
      'the first holds a stale line: the second is not read in its place',
      'RECYCLE-OK old 2026-12-01T09:00Z\n',
      line,
      null,
    ],
  ])('with both G5 files, when %s', (_, today, other, from) => {
    const t = standing('reviewer', 'g5-reviewer-2.md', { text: today });
    writeFileSync(join(t.paths.root, 'handover', 'g5.md'), other);
    recycle(t.deps, t.state);
    const said = t.out.join('\n');
    if (from) {
      expect(said).toContain(`ready: g5 (cbaa96e7) has handed over in ${from}`);
      expect(mutating(t.calls)[0]!.at(-1)).toContain(`/handover/${from}.`);
    } else {
      expect(said).not.toContain('has handed over');
      expect(mutating(t.calls)).toEqual([]);
    }
  });

  // Unloaded: listed as closed, named by the roster's row, no awake session of the role.
  test.each([
    ['the roster names it', true, {}, 'done'],
    ['the roster names no one', false, {}, 'idle'],
    ['inspect shows it archived', true, { archived: true }, 'idle'],
    ['it cannot be inspected', true, { inspectFailsFor: G }, 'refused'],
  ])('an unloaded gate session, when %s', (_, named, options, want) => {
    const t = standing('reviewer', 'g5.md', { ...options, status: 'closed' });
    if (named) row(t, 'G5 reviewer', G);
    expect(recycle(t.deps, t.state)).toBe(want);
    expect(mutating(t.calls)).toHaveLength(want === 'done' ? 2 : 0);
    expect(ready(t, 'g5')).toBeNull();
  });

  test.each([
    'RECYCLE-OK `$(MARKER)` 2026-12-01T20:10Z\nMARKER `$(x)`\n',
    'RECYCLE-OK MARKER\n2026-12-01T20:10Z\n',
    'RECYCLE-OK issue:790 `$(MARKER)` 2026-12-01T20:10Z\n',
    'RECYCLE-OK issue:790 2026-12-01T20:10Z: `$(MARKER)`\n',
    'RECYCLE-OK MARKER 2026-12-01T20:10Z\nMARKER `$(x)`\n',
  ])(
    'nothing of the handover reaches the record, the watch, the log, the prompt or the message',
    (text) => {
      const t = standing('reviewer', 'g5.md', { text });
      row(t, 'G5 reviewer', G);
      recycle(t.deps, t.state);
      const seen = [
        t.out.join('\n'),
        existsSync(t.paths.log) ? readFileSync(t.paths.log, 'utf8') : '',
        watchLines(current(t.paths), new Date(NOW)).join('\n'),
        ...t.calls.map((call) => call.join(' ')),
      ].join('\n');
      expect(seen).not.toContain('MARKER');
      expect(seen).not.toContain('$(');
      expect(seen).not.toContain('`');
    },
  );

  test('a line that does not count is said, in the job’s fixed words', () => {
    const t = standing('reviewer', 'g5.md', {
      updated: '2026-12-01T20:29:00Z',
    });
    recycle(t.deps, t.state);
    expect(t.out.join('\n')).toContain(
      'not ready: g5 (cbaa96e7): the RECYCLE-OK line is older than the last turn (stale)',
    );
  });

  test.each([
    [
      'a gate 5 minutes past its line',
      'reviewer',
      'g5.md',
      '2026-12-01T20:15:00Z',
    ],
  ] as const)('%s is still replaced', (_, label, file, updated) => {
    const t = standing(label, file, { updated });
    expect(recycle(t.deps, t.state)).toBe('done');
  });

  test.each([
    ['its mode is not in the reviewed list', { Mode: 'bypassPermissions' }],
    ['its worktree is outside the reviewed roots', { Cwd: '/' }],
  ])('a refused G5 does not hold a due G6, when %s', (_, seat) => {
    const t = setup({
      role: 'security',
      others: [{ id: G, role: 'reviewer' }],
      inspectedBy: { [G]: seat },
    });
    writeFileSync(join(t.paths.root, 'handover', 'g5.md'), line);
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(t.out.join('\n')).toContain('REFUSED: reviewer');
    expect(mutating(t.calls).map((call) => call[1])).toEqual([
      'run',
      'archive',
    ]);
    expect(mutating(t.calls)[1]).toEqual(['paseo', 'archive', OLD]);
  });

  test('a refused gate with nothing else to do still ends the tick refused', () => {
    const t = standing('reviewer', 'g5.md', { mode: 'bypassPermissions' });
    expect(recycle(t.deps, t.state)).toBe('refused');
    expect(mutating(t.calls)).toEqual([]);
  });

  test.each([
    ['alone there, it is replaced in its own worktree', false],
    ['another session there refuses it', true],
  ])('a gate outside the main checkout: %s', (_, shared) => {
    const other = {
      id: 'eeeeeeee-1111-4222-8333-444444444444',
      role: 'security',
      cwd: 'PROGRAM/g5-worktree',
    };
    const seat: Partial<Inspected> = {};
    const t = standing('reviewer', 'g5.md', {
      others: shared ? [other] : [],
      inspectedBy: { [G]: seat },
    });
    const own = join(t.program, 'g5-worktree');
    mkdirSync(own);
    seat.Cwd = own;
    recycle(t.deps, t.state);
    if (shared) {
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out.join('\n')).toContain('REFUSED: reviewer');
    } else {
      const run = mutating(t.calls)[0]!;
      expect(run[run.indexOf('--workspace') + 1]).toBe(NEW_WORKSPACE);
      const opened = t.calls.find((call) => call[1] === 'workspace')!;
      expect(opened[opened.indexOf('--path') + 1]).toBe(own);
    }
  });

  // The old row is quoted to the lead only when it has the table's fixed shape.
  test.each([
    ['holds a quote', `| G5 reviewer | ${G} | Claude "Opus" |`],
    ['has another column', `| G5 reviewer | ${G} | Claude Opus 5.6 | note |`],
    ['is prose naming the title', `The G5 reviewer is ${G}.`],
  ])('a row that %s sends the lead nothing', (_, odd) => {
    const t = standing('reviewer', 'g5.md');
    writeFileSync(
      join(t.paths.root, 'roster.md'),
      [
        '## Roster',
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        `| Lead | ${LEAD} | Claude |`,
        odd,
        '',
      ].join('\n'),
    );
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(sends(t)).toEqual([]);
  });

  const wanted = (old: string, next: string) =>
    `ROSTER: Review the g5 successor (Claude Opus 5.6), then run crewmill seat assign g5 ${next}. The roster still names ${old}.`;

  test('after a gate is replaced the lead gets the one roster row to change', () => {
    const t = standing('reviewer', 'g5.md');
    row(t, 'G5 reviewer', G);
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(sends(t).map((call) => call.slice(1, 4))).toEqual([
      ['send', LEAD, wanted(G, NEW)],
    ]);
  });

  // The roster still names an archived session: the message is repeated until applied.
  test.each([
    ['the first time it is seen', {}, true],
    [
      'under an hour after the last',
      { 'row:g5': '2026-12-01T20:00:00Z' },
      false,
    ],
    ['an hour after the last', { 'row:g5': '2026-12-01T19:30:00Z' }, true],
  ])('a stale gate row, %s', (_, last, sent) => {
    const gone = '0ea28131-1111-4222-8333-444444444444';
    const t = standing('reviewer', 'g5.md', {
      text: 'IN-PROGRESS g5\n',
      archived: true,
      last,
    });
    row(t, 'G5 reviewer', gone);
    recycle(t.deps, t.state);
    expect(sends(t).map((call) => call.slice(1, 4))).toEqual(
      sent ? [['send', LEAD, wanted(gone, G)]] : [],
    );
  });

  test('a roster that names the live gate sends nothing', () => {
    const t = standing('reviewer', 'g5.md', { text: 'IN-PROGRESS g5\n' });
    row(t, 'G5 reviewer', G);
    recycle(t.deps, t.state);
    expect(sends(t)).toEqual([]);
  });

  const recorded = [
    {
      subject: 'agent:g5',
      by: 'collector:recycle',
      fields: { gate_ready: 'cbaa96e7' },
    },
  ];
  test.each([
    ['it is running again', { status: 'running' }, null],
    ['its line is gone', { text: 'IN-PROGRESS g5\n' }, null],
    ['it cannot be inspected', { inspectFailsFor: G }, 'cbaa96e7'],
    ['nothing changed', { mode_: 'dry' as const }, 'cbaa96e7'],
  ])('a record when %s', (_, options, want) => {
    const t = standing('reviewer', 'g5.md', { ...options, events: recorded });
    const before = readFileSync(t.paths.log, 'utf8');
    recycle(t.deps, t.state);
    expect(ready(t, 'g5')).toBe(want);
    if (want) expect(readFileSync(t.paths.log, 'utf8')).toBe(before);
  });

  test('a record is cleared once the gate has no session', () => {
    const t = setup({ handover: null, events: recorded });
    recycle(t.deps, t.state);
    expect(ready(t, 'g5')).toBeNull();
  });
});

describe('a RECYCLE-OK line that cannot be taken', () => {
  const sends = (t: ReturnType<typeof setup>) =>
    t.calls.filter((call) => call[1] === 'send');
  const malformed = 'RECYCLE-OK issue:790 20:08Z\n';
  const stale = 'RECYCLE-OK issue:790 2026-12-01T19:00:00Z\n';

  test.each([
    [
      'has no date',
      malformed,
      'is not RECYCLE-OK <item> <utc> (YYYY-MM-DDTHH:MMZ), alone or followed by a colon',
    ],
    [
      'is not the first',
      '# Handover\n\nRECYCLE-OK issue:790 2026-12-01T20:10:00Z\n',
      'is not the first line',
    ],
    ['is stale', stale, 'is older than the last turn (stale)'],
    [
      'is dated ahead',
      'RECYCLE-OK issue:790 2026-12-02T20:10:00Z\n',
      'is dated ahead of the clock',
    ],
  ])(
    'is sent back to its session once when it %s',
    (_what, handover, fault) => {
      const t = setup({ handover });
      recycle(t.deps, t.state);
      recycle(t.deps, t.state);
      expect(mutating(t.calls)).toEqual([]);
      expect(sends(t)).toEqual([
        [
          'paseo',
          'send',
          OLD,
          `RECYCLE: you were not replaced: the RECYCLE-OK line ${fault} (${t.paths.root}/handover/g5.md). If you are handing over, make this the first line as your last act, with the time that date -u +%Y-%m-%dT%H:%MZ prints: RECYCLE-OK <item> <utc>. If you are not, remove the line.`,
          '--behavior',
          sendBehavior(process.env),
          '--no-wait',
        ],
      ]);
    },
  );

  // The G5 reviewer's session last turned at 20:12:00: its slack is 5 minutes.
  test.each([
    ['20:07:00', 'counts', 0, 1],
    ['20:06:59', 'is stale', 1, 0],
  ])('a line written at %s %s', (time, _what, told, recycled) => {
    const t = setup({
      handover: `RECYCLE-OK issue:790 2026-12-01T${time}Z\n`,
    });
    recycle(t.deps, t.state);
    expect(
      sends(t).filter((call) => call[3]?.startsWith('RECYCLE:')),
    ).toHaveLength(told);
    expect(
      mutating(t.calls).filter((call) => call[1] === 'archive'),
    ).toHaveLength(recycled);
  });

  // A gate's slack is 5 minutes.
  test.each([
    ['20:07:00', 'counts', 0],
    ['20:06:59', 'is stale', 1],
  ])('a gate line written at %s %s', (time, _what, told) => {
    const gate = 'cbaa96e7-1111-4222-8333-444444444444';
    const t = setup({
      role: 'auditor',
      handover: null,
      others: [{ id: gate, role: 'reviewer' }],
    });
    writeFileSync(
      join(t.paths.root, 'handover', 'g5.md'),
      `RECYCLE-OK pr:12 2026-12-01T${time}Z\n`,
    );
    recycle(t.deps, t.state);
    expect(
      sends(t).filter(
        (call) => call[2] === gate && call[3]!.startsWith('RECYCLE:'),
      ),
    ).toHaveLength(told);
  });

  test.each([
    [
      'a predecessor’s, kept further down',
      '# Handover\nRECYCLE-OK issue:790 2026-12-01T07:00:00Z\n',
    ],
    [
      'only named in prose',
      '# Handover\nRECYCLE-OK only after the third compaction.\n',
    ],
  ])('says nothing of a lower line that is %s', (_what, handover) => {
    const t = setup({ handover });
    recycle(t.deps, t.state);
    expect(sends(t)).toEqual([]);
  });

  test('finds a gate line that is not first', () => {
    const gate = 'cbaa96e7-1111-4222-8333-444444444444';
    const t = setup({
      role: 'auditor',
      handover: null,
      others: [{ id: gate, role: 'reviewer' }],
    });
    writeFileSync(
      join(t.paths.root, 'handover', 'g5.md'),
      '# G5\nRECYCLE-OK pr:12 2026-12-01T20:10:00Z\n',
    );
    recycle(t.deps, t.state);
    expect(sends(t).map((call) => [call[2], call[3]!.split(' (')[0]])).toEqual([
      [
        gate,
        'RECYCLE: you were not replaced: the RECYCLE-OK line is not the first line',
      ],
    ]);
  });

  test('is sent again only once the line has changed', () => {
    const t = setup({ handover: malformed });
    recycle(t.deps, t.state);
    writeFileSync(
      join(t.paths.root, 'handover', 'g5.md'),
      'RECYCLE-OK issue:790 20:15Z\n',
    );
    recycle(t.deps, t.state);
    expect(sends(t)).toHaveLength(2);
  });

  test('is never quoted back: the message is fixed words and a path', () => {
    const t = setup({ handover: 'RECYCLE-OK $(rm -rf ~) now\n' });
    recycle(t.deps, t.state);
    expect(sends(t)).toHaveLength(1);
    expect(sends(t)[0]![3]).not.toContain('rm -rf');
  });

  test.each([
    ['the session is working', { handover: malformed, status: 'running' }],
    [
      'the line is its predecessor’s',
      { handover: stale, created: '2026-12-01T19:30:00Z' },
    ],
    ['there is no line', { handover: 'Current state: working\n' }],
    ['the line counts', {}],
    ['the session is archived', { handover: malformed, archived: true }],
  ])('is not sent when %s', (_what, options) => {
    const t = setup(options);
    recycle(t.deps, t.state);
    expect(sends(t).filter((call) => call[3]?.startsWith('RECYCLE:'))).toEqual(
      [],
    );
  });

  test('is told again after a send that failed', () => {
    const t = setup({ handover: malformed });
    const { run } = t.deps;
    const down = {
      ...t.deps,
      run: (command: string, args: string[]) =>
        args[0] === 'send'
          ? { code: 1, stdout: '', stderr: 'daemon is down' }
          : run(command, args),
    };
    recycle(down, t.state);
    expect(t.out.join('\n')).toContain('paseo send to reviewer failed');
    recycle(t.deps, t.state);
    expect(sends(t)).toHaveLength(1);
  });

  test('is only said in dry mode, and sent by the first live tick after', () => {
    const t = setup({ handover: malformed, mode_: 'dry' });
    recycle(t.deps, t.state);
    expect(sends(t)).toEqual([]);
    expect(t.out.join('\n')).toContain('would tell g5 (3c7d9fd3)');
    recycle({ ...t.deps, mode: 'on' }, t.state);
    expect(sends(t)).toHaveLength(1);
  });

  test('of a gate goes to the gate, with the form a gate writes', () => {
    const gate = 'cbaa96e7-1111-4222-8333-444444444444';
    const t = setup({
      role: 'auditor',
      handover: null,
      others: [{ id: gate, role: 'reviewer' }],
    });
    writeFileSync(
      join(t.paths.root, 'handover', 'g5.md'),
      'RECYCLE-OK pr:12 17:08Z\n',
    );
    recycle(t.deps, t.state);
    expect(sends(t).map((call) => call[2])).toEqual([gate]);
    // The roster has no row for it: the session that wrote the line is told.
    expect(sends(t)[0]![3]).toContain(`${t.paths.root}/handover/g5.md`);
    expect(sends(t)[0]![3]).toContain('RECYCLE-OK <item> <utc>');
  });
});

describe('the workspace of a session (owner, 2026-12-06)', () => {
  const workspaceCalls = (calls: string[][]) =>
    calls.filter((call) => call[1] === 'workspace').map((call) => call[2]);

  test('the old workspace is archived after the old session, never before the new one runs', () => {
    const t = setup({ checkoutElsewhere: true });
    expect(recycle(t.deps, t.state)).toBe('done');
    const order = t.calls
      .filter((call) => ['workspace', 'run', 'archive'].includes(call[1]!))
      .map((call) => call.slice(1, 3).join(' '));
    expect(order).toEqual([
      'workspace create',
      'run --no-wait',
      `archive ${OLD}`,
      'workspace ls',
      'workspace archive',
    ]);
    const closed = t.calls.filter(
      (call) => call[1] === 'workspace' && call[2] === 'archive',
    );
    expect(closed).toEqual([['paseo', 'workspace', 'archive', OLD_WORKSPACE]]);
  });

  test.each([
    ['the main checkout', {}, 'it is the main checkout'],
    [
      'a session of another role still in it',
      {
        checkoutElsewhere: true,
        others: [
          {
            id: 'cccccccc-1111-4222-8333-444444444444',
            role: 'design',
            cwd: 'PROGRAM/shop-other',
            workspaceId: OLD_WORKSPACE,
          },
        ],
      },
      'also runs in it',
    ],
    [
      'a listing that names no workspace',
      { checkoutElsewhere: true, oldWorkspace: null },
      'names no workspace',
    ],
  ] as const)('the old workspace stays when it is %s', (_, options, why) => {
    const t = setup(options as never);
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(workspaceCalls(t.calls)).toEqual(['create']);
    expect(t.out.join('\n')).toContain(`stays: `);
    expect(t.out.join('\n')).toContain(why);
  });

  test('a workspace that does not open starts nothing and archives nothing', () => {
    const t = setup({ workspaceFails: true, checkoutElsewhere: true });
    expect(recycle(t.deps, t.state)).toBe('failed');
    expect(mutating(t.calls)).toEqual([]);
    expect(workspaceCalls(t.calls)).toEqual(['create']);
    expect(t.out.join('\n')).toContain('its workspace did not open');
  });

  test('refuses to start if private seat state disappears while the workspace opens', () => {
    const t = setup({ checkoutElsewhere: true });
    const original = t.deps.run;
    t.deps.run = (command, args) => {
      const result = original(command, args);
      if (
        command === 'paseo' &&
        args[0] === 'workspace' &&
        args[1] === 'create'
      )
        unlinkSync(join(t.paths.root, 'seat-state.json'));
      return result;
    };
    expect(recycle(t.deps, t.state)).toBe('failed');
    expect(mutating(t.calls)).toEqual([]);
    expect(workspaceCalls(t.calls)).toEqual(['create', 'archive']);
    expect(t.out.join('\n')).toContain('private factory seat state is missing');
  });

  test('a session that does not start leaves no new workspace behind', () => {
    const t = setup({ runFails: true, checkoutElsewhere: true });
    expect(recycle(t.deps, t.state)).toBe('idle');
    // The new workspace's folder is read for the late start, and the
    // workspace is kept while the late start may come (its worktree stays);
    // it is given back when the wait ends (the late-start tests).
    expect(workspaceCalls(t.calls)).toEqual(['create', 'ls']);
    expect(mutating(t.calls).map((call) => call[1])).toEqual(['run']);
  });
  test('an old session that stays archived-failed keeps its workspace; a workspace archive that fails is said, not fatal', () => {
    const kept = setup({ archiveFails: true, checkoutElsewhere: true });
    expect(recycle(kept.deps, kept.state)).toBe('done');
    // Its workspace is read for what is owed, but not archived.
    expect(kept.out.at(-1)).toContain(
      archivePending(`reviewer: the old session ${OLD.slice(0, 8)}`),
    );
    expect(workspaceCalls(kept.calls)).toEqual(['create', 'ls']);
    const failed = setup({
      workspaceArchiveFails: true,
      checkoutElsewhere: true,
    });
    expect(recycle(failed.deps, failed.state)).toBe('done');
    expect(failed.out.join('\n')).toContain(
      archivePending(`the old workspace ${OLD_WORKSPACE}`),
    );
    // The next pass retries it once, and fails only when that fails too.
    expect(nextPass(failed)).toBe('failed');
    expect(failed.out.join('\n')).toContain(
      `the old workspace ${OLD_WORKSPACE} ${RETRY_FAILED}`,
    );
  });

  test('a late finish whose old workspace fails to archive leaves that archive pending for the next pass', () => {
    const t = setup({ archiveFails: true, checkoutElsewhere: true });
    expect(recycle(t.deps, t.state)).toBe('done');
    const pending = join(t.paths.root, 'recycle-pending-archives.json');
    expect(JSON.parse(readFileSync(pending, 'utf8'))[0].owed.workspace).toBe(
      OLD_WORKSPACE,
    );
    // The next pass archives the old session on its retry, but not its workspace.
    const run = t.deps.run;
    t.deps.run = (command, args, options) =>
      command === 'paseo' && args[0] === 'archive'
        ? { code: 0, stdout: '', stderr: '' }
        : command === 'paseo' &&
            args[0] === 'workspace' &&
            args[1] === 'archive'
          ? { code: 1, stdout: '', stderr: 'no' }
          : run(command, args, options);
    nextPass(t);
    expect(t.out.join('\n')).toContain(
      `the old workspace ${OLD_WORKSPACE} is not archived yet`,
    );
    const left = JSON.parse(readFileSync(pending, 'utf8'));
    expect(left.map((one: { id: string }) => one.id)).toEqual([OLD_WORKSPACE]);
    // The pass after checks it again (here a listed session runs in it, so it is kept).
    nextPass(t);
    expect(t.out).toContain(
      `the old workspace ${OLD_WORKSPACE} is kept: session ${OLD.slice(0, 8)} runs in it now`,
    );
    expect(JSON.parse(readFileSync(pending, 'utf8'))).toEqual([]);
  });

  // G6 on #2135 (S3): if Paseo answers a create with the workspace the old session
  // already has (a local workspace on a path is reused), archiving "the old one" would
  // archive the new session's own.
  test('a create that answers the old session’s workspace starts the session and keeps that workspace', () => {
    const t = setup({
      checkoutElsewhere: true,
      createAnswers: OLD_WORKSPACE,
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    const run = t.calls.find((call) => call[1] === 'run')!;
    expect(run[run.indexOf('--workspace') + 1]).toBe(OLD_WORKSPACE);
    expect(
      t.calls.filter((call) => call[1] === 'archive').map((call) => call[2]),
    ).toEqual([OLD]);
    expect(
      t.calls.filter(
        (call) => call[1] === 'workspace' && call[2] === 'archive',
      ),
    ).toEqual([]);
    expect(t.out.join('\n')).toContain('stays: it is the new one');
  });

  // G6 on #2135 (S6): the ID reaches `paseo run --workspace` and `paseo workspace
  // archive` as an argument.
  test.each(['--force', 'wks_x y', 'wks_', 'WKS_00ab', '', 7, null])(
    'a create that answers %j opens no workspace: nothing starts, nothing is archived',
    (answer) => {
      const t = setup({ checkoutElsewhere: true, createAnswers: answer });
      expect(recycle(t.deps, t.state)).toBe('failed');
      expect(t.calls.filter((call) => call[1] === 'run')).toEqual([]);
      expect(t.calls.filter((call) => call[1] === 'archive')).toEqual([]);
      expect(
        t.calls
          .filter((call) => call[1] === 'workspace')
          .map((call) => call[2]),
      ).toEqual(['create']);
      expect(t.out.join('\n')).toContain('its workspace did not open');
    },
  );

  test.each([
    [
      'not a workspace ID',
      { oldWorkspace: '--force' },
      'is not one the runtime names',
    ],
    [
      'on another folder than the new workspace',
      { oldWorkspaceFolder: '/elsewhere/worktree' },
      'its folder is not the new workspace’s',
    ],
    [
      'unreadable because the workspace list fails',
      { workspaceListFails: true },
      'does not show both workspaces',
    ],
  ] as const)('the old workspace stays when it is %s', (_, options, why) => {
    const t = setup({ checkoutElsewhere: true, ...options });
    expect(recycle(t.deps, t.state)).toBe('done');
    // The old session itself is archived; its workspace is not touched.
    expect(t.calls.filter((call) => call[1] === 'archive')).toHaveLength(1);
    expect(
      t.calls.filter((call) => call[1] === 'workspace').map((call) => call[2]),
    ).toEqual(
      'workspaceListFails' in options || 'oldWorkspaceFolder' in options
        ? ['create', 'ls']
        : ['create'],
    );
    expect(t.out.join('\n')).toContain(why);
  });

  test('dry mode names the workspace command and runs none', () => {
    const t = setup({ mode_: 'dry', checkoutElsewhere: true });
    expect(recycle(t.deps, t.state)).toBe('dry');
    expect(workspaceCalls(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      `open a workspace (paseo workspace create --isolation local --path ${t.program}/shop-backend --project ${PROJECT} --title SHOP reviewer --json)`,
    );
  });
});

describe('a launch Paseo refused that may still start late', () => {
  const LATE = 'dddddddd-1111-4222-8333-444444444444';
  const LATE_WORKSPACE = 'wks_00000000000000dd';
  const minutes = (n: number) =>
    new Date(Date.parse(NOW) + n * 60_000).toISOString();

  /**
   * The reviewer's launch is refused; later passes list `extra` only in the
   * global listing (a session Paseo made after `paseo run` gave up) and run
   * at `at`, with launches that succeed.
   */
  const refused = () => {
    const t = setup({
      runFails: true,
      checkoutElsewhere: true,
      // The late session is the newest of its role.
      inspectedBy: { [LATE]: { Id: LATE, CreatedAt: minutes(3) } },
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    const later = (at: string, extra: PaseoAgent[] = []) => {
      const before = t.calls.length;
      const run = t.deps.run;
      t.deps.now = () => new Date(at);
      t.deps.run = (command, args, options) => {
        if (command === 'paseo' && args[0] === 'run') {
          t.calls.push([command, ...args]);
          return { code: 0, stdout: JSON.stringify({ id: NEW }), stderr: '' };
        }
        const answer = run(command, args, options);
        return command === 'paseo' &&
          args[0] === 'ls' &&
          args.includes('--global')
          ? {
              ...answer,
              stdout: JSON.stringify([...JSON.parse(answer.stdout), ...extra]),
            }
          : answer;
      };
      t.out.length = 0;
      const result = recycle(t.deps, t.state);
      t.deps.run = run;
      return { result, calls: t.calls.slice(before) };
    };
    return { t, later };
  };

  const late = (
    t: ReturnType<typeof setup>,
    change: Partial<PaseoAgent> = {},
  ): PaseoAgent => ({
    id: LATE,
    name: 'late',
    status: 'running',
    createdAt: minutes(3),
    cwd: join(t.program, 'shop-backend'),
    workspaceId: LATE_WORKSPACE,
    labels: { team: PROJECT_CONFIG.team, role: 'reviewer' },
    provider: 'claude/claude-sonnet-5-6',
    ...change,
  });

  test('records what the late session would carry', () => {
    const { t } = refused();
    expect(
      JSON.parse(
        readFileSync(join(t.paths.root, 'recycle-late-starts.json'), 'utf8'),
      ),
    ).toEqual([
      {
        role: 'reviewer',
        at: NOW.replace('Z', '.000Z'),
        team: PROJECT_CONFIG.team,
        cwd: join(t.program, 'shop-backend'),
        workspace: NEW_WORKSPACE,
        // The session it replaces never counts as its late session's evidence.
        replaces: OLD,
      },
    ]);
  });

  test('a record whose workspace or replaced session is not an ID Paseo names is dropped, never passed to paseo', () => {
    const { t, later } = refused();
    const file = join(t.paths.root, 'recycle-late-starts.json');
    const [good] = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(
      file,
      JSON.stringify([
        { ...good, role: 'security', workspace: '--force' },
        { ...good, role: 'g5', workspace: '' },
        { ...good, role: 'lead', replaces: '-x' },
        good,
      ]),
    );
    expect(readLateStarts(t.deps)).toEqual([good]);
    // Past every record's lifetime, the ended records' workspaces are archived.
    const { calls } = later(minutes(45));
    expect(
      calls.filter(
        (call) =>
          call[0] === 'paseo' &&
          (call.includes('--force') ||
            call.includes('') ||
            call.includes('-x')),
      ),
    ).toEqual([]);
  });

  test('takes the late session as the replacement, as a normal recycle does', () => {
    const { t, later } = refused();
    const { result, calls } = later(minutes(5), [late(t)]);
    expect(result, t.out.join('\n')).toBe('done');
    // No second launch: the late session is the replacement.
    expect(calls.filter((call) => call[1] === 'run')).toEqual([]);
    expect(t.out).toContain(
      `recycled reviewer: late start ${LATE.slice(0, 8)} of its launch at ${NOW.replace('Z', '.000Z')}`,
    );
    expect(t.out.join('\n')).toContain(
      `recycled reviewer: ${OLD.slice(0, 8)} to ${LATE.slice(0, 8)}`,
    );
    expect(calls).toContainEqual(['paseo', 'archive', OLD]);
    expect(
      JSON.parse(
        readFileSync(join(t.paths.root, 'recycle-replaced.json'), 'utf8'),
      ).at(-1),
    ).toMatchObject({ old: OLD, next: LATE });
    expect(
      JSON.parse(
        readFileSync(join(t.paths.root, 'recycle-late-starts.json'), 'utf8'),
      ),
    ).toEqual([]);
    expect(t.out.some((line) => line.startsWith('recycle '))).toBe(false);
    // The workspace the refused launch kept is given back once taken.
    expect(calls).toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
    // The late session makes the old one no duplicate to report.
    expect(t.out.join('\n')).not.toContain('is a duplicate of');
  });

  test.each([
    ['another team', { labels: { team: 'other', role: 'reviewer' } }],
    [
      'another role',
      { labels: { team: PROJECT_CONFIG.team, role: 'security' } },
    ],
    [
      'a task the launch did not give',
      { labels: { team: PROJECT_CONFIG.team, role: 'reviewer', task: '9' } },
    ],
    ['another folder', { cwd: '/elsewhere' }],
    ['made before the launch', { createdAt: minutes(-1) }],
    [
      'a child session',
      {
        labels: {
          team: PROJECT_CONFIG.team,
          role: 'reviewer',
          'paseo.parent-agent-id': LEAD,
        },
      },
    ],
  ] as const)(
    'a session with %s is not taken: nothing is launched beside it or archived',
    (_, change) => {
      const { t, later } = refused();
      const { result, calls } = later(minutes(5), [late(t, change)]);
      expect(result).toBe('idle');
      expect(calls.filter((call) => call[1] === 'run')).toEqual([]);
      expect(calls).not.toContainEqual(['paseo', 'archive', OLD]);
      // The launch still waits for its own late session.
      expect(
        JSON.parse(
          readFileSync(join(t.paths.root, 'recycle-late-starts.json'), 'utf8'),
        ),
      ).toHaveLength(1);
    },
  );

  test('within the grace with no late session, the seat waits without a launch', () => {
    const { t, later } = refused();
    const { result, calls } = later(minutes(5));
    expect(result).toBe('idle');
    expect(calls.filter((call) => call[1] === 'run')).toEqual([]);
    expect(calls).not.toContainEqual(['paseo', 'archive', OLD]);
    expect(t.out).toContain(
      `waiting: reviewer: its launch at ${NOW.replace('Z', '.000Z')} may still start late; no new launch before ${minutes(10)}`,
    );
    // A pending late start is a step the pass did not finish.
    expect(t.out.at(-1)).toBe(
      `recycle unfinished: 1 step: pending: reviewer: its launch at ${NOW.replace('Z', '.000Z')} may still start late; no new launch before ${minutes(10)}`,
    );
  });

  test('after the grace with no late session, the seat launches again', () => {
    const { t, later } = refused();
    const { result, calls } = later(minutes(11));
    expect(result, t.out.join('\n')).toBe('done');
    expect(t.out).toContain(
      `reviewer: its launch at ${NOW.replace('Z', '.000Z')} did not start late in 10 minutes: launching again`,
    );
    expect(calls.filter((call) => call[1] === 'run')).toHaveLength(1);
    expect(calls).toContainEqual(['paseo', 'archive', OLD]);
  });

  test('within the grace, a session list that cannot be read keeps the seat waiting', () => {
    const { t } = refused();
    const run = t.deps.run;
    const calls: string[][] = [];
    let plainReads = 0;
    t.deps.now = () => new Date(minutes(5));
    t.deps.run = (command, args, options) => {
      calls.push([command, ...args]);
      // The pass's own two listing reads answer; the one that looks for the late
      // start does not.
      if (
        command === 'paseo' &&
        args.join(' ') === 'ls --json --background' &&
        ++plainReads > 2
      )
        return { code: 1, stdout: '', stderr: 'daemon busy' };
      if (command === 'paseo' && args[0] === 'run')
        return { code: 0, stdout: JSON.stringify({ id: NEW }), stderr: '' };
      return run(command, args, options);
    };
    t.out.length = 0;
    recycle(t.deps, t.state);
    t.deps.run = run;
    expect(calls.filter((call) => call[1] === 'run')).toEqual([]);
    expect(calls).not.toContainEqual(['paseo', 'archive', OLD]);
    expect(t.out).toContain(
      'waiting: reviewer: the session list could not be read to look for its late start',
    );
  });

  test('a launch stopped by a signal is waited on as a late start, not launched again', () => {
    const t = setup({ checkoutElsewhere: true });
    const run = t.deps.run;
    let runs = 0;
    t.deps.run = (command, args, options) => {
      if (command === 'paseo' && args[0] === 'run') {
        runs++;
        // Killed at its timeout: the create may still be in flight.
        return { code: 0, stdout: '', stderr: '', signal: 'SIGTERM' };
      }
      return run(command, args, options);
    };
    recycle(t.deps, t.state);
    expect(runs).toBe(1);
    expect(t.out.join('\n')).toContain('paseo run was stopped by SIGTERM');
    expect(
      JSON.parse(
        readFileSync(join(t.paths.root, 'recycle-late-starts.json'), 'utf8'),
      ),
    ).toMatchObject([{ role: 'reviewer' }]);
    expect(t.out.at(-1)).toMatch(
      /^recycle unfinished: 1 step: pending: reviewer: /,
    );
  });

  test('a start the runtime refuses before running is not waited on as a late start', () => {
    const t = setup({ checkoutElsewhere: true });
    const base = runtimeFor(t.deps.run, { root: sharedRoot(t.paths) });
    let starts = 0;
    t.deps.runtime = {
      ...base,
      start: () => {
        starts++;
        throw new RuntimeError('the title would read as a flag', {
          reason: 'invalid-shape',
        });
      },
    };
    recycle(t.deps, t.state);
    expect(starts).toBe(1);
    const out = t.out.join('\n');
    expect(out).toContain(
      'reviewer: the runtime refused the start: the title would read as a flag',
    );
    expect(out).not.toContain('paseo run exited');
    expect(out).not.toContain('may still start late');
    // No late start is remembered and its new workspace is given back.
    const lateFile = join(t.paths.root, 'recycle-late-starts.json');
    expect(
      existsSync(lateFile) ? JSON.parse(readFileSync(lateFile, 'utf8')) : [],
    ).toEqual([]);
    expect(t.calls).toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
  });

  test('a seat found not due within the grace keeps its record: its state can turn back', () => {
    const { t, later } = refused();
    const handover = join(t.paths.root, 'handover', 'g5.md');
    const due = readFileSync(handover, 'utf8');
    writeFileSync(handover, 'Working.\n');
    const { calls } = later(minutes(5));
    expect(t.out.join('\n')).not.toContain('late-start wait from');
    expect(
      JSON.parse(
        readFileSync(join(t.paths.root, 'recycle-late-starts.json'), 'utf8'),
      ),
    ).toMatchObject([{ role: 'reviewer' }]);
    expect(calls).not.toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
    // Due again within the grace: it waits, and launches nothing.
    writeFileSync(handover, due);
    const again = later(minutes(7));
    expect(again.calls.filter((call) => call[1] === 'run')).toEqual([]);
    expect(t.out).toContain(
      `waiting: reviewer: its launch at ${NOW.replace('Z', '.000Z')} may still start late; no new launch before ${minutes(10)}`,
    );
  });

  test('a record ends when its seat is no longer due past the grace, and its late session is listed as any other again', () => {
    const { t, later } = refused();
    // The seat's handover no longer asks for a recycle: it is not due.
    writeFileSync(join(t.paths.root, 'handover', 'g5.md'), 'Working.\n');
    const { calls } = later(minutes(11), [late(t)]);
    expect(t.out).toContain(
      `reviewer: its late-start wait from ${NOW.replace('Z', '.000Z')} ends: the seat is no longer due`,
    );
    expect(
      JSON.parse(
        readFileSync(join(t.paths.root, 'recycle-late-starts.json'), 'utf8'),
      ),
    ).toEqual([]);
    // The workspace kept for the late start is given back.
    expect(calls).toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
    // On the next pass the late session counts: two sessions hold the seat.
    later(minutes(12), [late(t)]);
    expect(t.out.join('\n')).toMatch(
      new RegExp(
        `duplicate of ${LATE.slice(0, 8)}|${LATE.slice(0, 8)}.*duplicate|more than one live session`,
      ),
    );
  });

  test('a record that ends keeps its workspace when the late session runs in it', () => {
    const { t, later } = refused();
    writeFileSync(join(t.paths.root, 'handover', 'g5.md'), 'Working.\n');
    // Paseo finished the create late in the workspace the launch kept.
    const { calls } = later(minutes(11), [
      late(t, { workspaceId: NEW_WORKSPACE }),
    ]);
    expect(t.out).toContain(
      `reviewer: its late-start wait from ${NOW.replace('Z', '.000Z')} ends: the seat is no longer due`,
    );
    expect(t.out).toContain(
      `reviewer: the workspace ${NEW_WORKSPACE} of its refused launch is kept: session ${LATE.slice(0, 8)} runs in it`,
    );
    expect(calls).not.toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
  });

  test('a kept workspace that cannot be archived is named in the pass’s last line', () => {
    const { t, later } = refused();
    const run = t.deps.run;
    t.deps.run = (command, args, options) =>
      command === 'paseo' && args[0] === 'workspace' && args[1] === 'archive'
        ? { code: 1, stdout: '', stderr: 'no' }
        : run(command, args, options);
    later(minutes(31));
    const what = `reviewer: the workspace ${NEW_WORKSPACE} of its refused launch`;
    expect(t.out.at(-1)).toMatch(/^recycle unfinished: /);
    expect(t.out.at(-1)).toContain(archivePending(what));
    // The next pass retries it once, and fails only when that fails too.
    expect(nextPass(t)).toBe('failed');
    expect(t.out.at(-1)).toMatch(/^recycle failed: /);
    expect(t.out.at(-1)).toContain(`${what} ${RETRY_FAILED}`);
  });

  test('a pending workspace a session now runs in is kept by the next pass, not archived', () => {
    const { t, later } = refused();
    const run = t.deps.run;
    let failArchive = true;
    t.deps.run = (command, args, options) =>
      failArchive &&
      command === 'paseo' &&
      args[0] === 'workspace' &&
      args[1] === 'archive' &&
      args[2] === NEW_WORKSPACE
        ? { code: 1, stdout: '', stderr: 'no' }
        : run(command, args, options);
    later(minutes(31));
    failArchive = false;
    // Paseo finished the create late in that workspace after all.
    const { calls } = later(minutes(32), [
      late(t, { workspaceId: NEW_WORKSPACE }),
    ]);
    expect(t.out).toContain(
      `reviewer: the workspace ${NEW_WORKSPACE} of its refused launch is kept: session ${LATE.slice(0, 8)} runs in it now`,
    );
    expect(calls).not.toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
  });

  test('a kept workspace that cannot be archived when the grace ends is left pending, and fails the next pass when its retry fails', () => {
    const { t, later } = refused();
    const run = t.deps.run;
    t.deps.run = (command, args, options) =>
      command === 'paseo' &&
      args[0] === 'workspace' &&
      args[1] === 'archive' &&
      args[2] === NEW_WORKSPACE
        ? { code: 1, stdout: '', stderr: 'no' }
        : run(command, args, options);
    const { result } = later(minutes(11));
    expect(t.out).toContain(
      `reviewer: its launch at ${NOW.replace('Z', '.000Z')} did not start late in 10 minutes: launching again`,
    );
    const what = `reviewer: the workspace ${NEW_WORKSPACE} of its refused launch`;
    expect(result).toBe('done');
    expect(t.out.at(-1)).toContain(archivePending(what));
    expect(nextPass(t)).toBe('failed');
    expect(t.out.at(-1)).toMatch(/^recycle failed: /);
    expect(t.out.at(-1)).toContain(`${what} ${RETRY_FAILED}`);
  });

  test('a record that ends while the session list cannot be read leaves its workspace pending, and the next pass archives it', () => {
    const { t, later } = refused();
    const run = t.deps.run;
    let plainReads = 0;
    // The pass's own two listing reads answer; the later ones do not.
    t.deps.run = (command, args, options) =>
      command === 'paseo' &&
      args.join(' ') === 'ls --json --background' &&
      ++plainReads > 2
        ? { code: 1, stdout: '', stderr: 'daemon busy' }
        : run(command, args, options);
    const { calls } = later(minutes(31));
    const reason = `reviewer: the workspace ${NEW_WORKSPACE} of its refused launch is not archived yet: its archive was put off: the session list could not be read to see that no session runs in it; the next pass checks it again and retries once`;
    expect(t.out).toContain(`waiting: ${reason}`);
    expect(t.out.at(-1)).toBe(`recycle unfinished: 1 step: pending: ${reason}`);
    expect(calls).not.toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
    // The next pass reads the list, finds no session in it, and archives it.
    t.deps.run = run;
    const next = later(minutes(32));
    expect(next.calls).toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
    expect(t.out).toContain(
      `reviewer: the workspace ${NEW_WORKSPACE} of its refused launch is archived on its retry`,
    );
  });

  test.each(['closed', 'missing lead', 'closed on recheck'])(
    'an expired late launch keeps its workspace and record when the listing is %s',
    (kind) => {
      const { t, later } = refused();
      writeFileSync(join(t.paths.root, 'handover', 'g5.md'), 'Working.\n');
      const runtime = runtimeFor(t.deps.run, { root: t.paths.root });
      let reads = 0;
      t.deps.runtime = {
        ...runtime,
        list: (scope) => {
          const listed = runtime.list(scope);
          if (++reads === 1 && kind !== 'closed') return listed;
          return kind === 'missing lead'
            ? listed.filter((agent) => agent.id !== LEAD)
            : listed.map((agent) => ({ ...agent, status: 'closed' }));
        },
      };
      const pending = readLateStarts(t.deps);
      const { calls } = later(minutes(31));
      if (kind !== 'closed') expect(reads).toBeGreaterThan(1);
      expect(calls.filter((call) => call.includes('archive'))).toEqual([]);
      expect(readLateStarts(t.deps)).toEqual(pending);
      t.deps.runtime = runtime;
      expect(later(minutes(32)).calls).toContainEqual([
        'paseo',
        'workspace',
        'archive',
        NEW_WORKSPACE,
      ]);
      expect(readLateStarts(t.deps)).toEqual([]);
    },
  );

  test('a record ends past its lifetime, and a late session is no longer taken then', () => {
    const { t, later } = refused();
    const { calls } = later(minutes(31), [late(t)]);
    expect(t.out).toContain(
      `reviewer: its late-start wait from ${NOW.replace('Z', '.000Z')} ends: past 30 minutes`,
    );
    expect(t.out.join('\n')).not.toContain('late start dddddddd');
    expect(
      JSON.parse(
        readFileSync(join(t.paths.root, 'recycle-late-starts.json'), 'utf8'),
      ),
    ).toEqual([]);
    expect(calls).toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
  });

  test('the record is replaced whole through a rename, never written in place', () => {
    const { t, later } = refused();
    const file = join(t.paths.root, 'recycle-late-starts.json');
    const before = statSync(file).ino;
    later(minutes(5), [late(t)]);
    // Taken: the record was rewritten (empty) as a new file, not truncated
    // and rewritten in place, so a stop mid-write leaves the old one whole.
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([]);
    expect(statSync(file).ino).not.toBe(before);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test('a late session found after the grace is still taken, never launched beside', () => {
    const { t, later } = refused();
    const { result, calls } = later(minutes(20), [late(t)]);
    expect(result).toBe('done');
    expect(calls.filter((call) => call[1] === 'run')).toEqual([]);
    expect(t.out).toContain(
      `recycled reviewer: late start ${LATE.slice(0, 8)} of its launch at ${NOW.replace('Z', '.000Z')}`,
    );
  });
});

describe('every due session in a pass (#2120)', () => {
  const ROLES = [['security', 'cccccccc-1111-4222-8333-444444444444']] as const;

  /** The job's runner, answering `paseo inspect` of the others with their own worktree. */
  const two = (
    archiveFailsFor?: string,
    /** Make this command fail for the first session only (its worktree is the checkout's `shop-backend`). */
    failFirst?: 'workspace' | 'run',
  ) => {
    const t = setup({
      checkoutElsewhere: true,
      others: ROLES.map(([role, id]) => ({
        id,
        role,
        cwd: `PROGRAM/shop-${role}`,
      })),
    });
    for (const [role] of ROLES) {
      mkdirSync(join(t.program, `shop-${role}`));
      writeFileSync(
        join(
          t.paths.root,
          'handover',
          role === 'security' ? 'g6.md' : `${role}.md`,
        ),
        'RECYCLE-OK issue:790 2026-12-01T20:10:00Z\n\nbody\n',
      );
    }
    const inner = t.deps.run;
    t.deps.run = (command, args) => {
      if (args[0] === 'inspect') {
        const role = ROLES.find(([, id]) => id === args[1])?.[0];
        const base = JSON.parse(inner(command, args).stdout) as Inspected;
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify(
            role
              ? { ...base, Id: args[1], Cwd: `${t.program}/shop-${role}` }
              : base,
          ),
        };
      }
      if (args[0] === 'archive' && args[1] === archiveFailsFor)
        return { code: 1, stdout: '', stderr: 'no' };
      if (
        failFirst === 'workspace' &&
        args[0] === 'workspace' &&
        args[1] === 'create' &&
        args[args.indexOf('--path') + 1]?.endsWith('/shop-backend')
      )
        return { code: 1, stdout: '', stderr: 'no' };
      if (
        failFirst === 'run' &&
        args[0] === 'run' &&
        args.includes('role=reviewer')
      )
        return { code: 1, stdout: '', stderr: 'no' };
      return inner(command, args);
    };
    return t;
  };

  test('both handed-over standing sessions are all replaced by one run of the job', () => {
    const t = two();
    expect(recycle(t.deps, t.state)).toBe('done');
    // A pass that does not fail prints no failure summary.
    expect(t.out.filter((line) => line.startsWith('recycle failed'))).toEqual(
      [],
    );
    const runs = t.calls.filter((call) => call[1] === 'run');
    expect(
      runs.map((call) => call.find((arg) => arg.startsWith('role='))),
    ).toEqual(['role=reviewer', 'role=security']);
    expect(
      t.calls.filter((call) => call[1] === 'archive').map((call) => call[2]),
    ).toEqual([OLD, ...ROLES.map(([, id]) => id)]);
    // One workspace per session, each on the role's own worktree.
    const opened = t.calls.filter(
      (call) => call[1] === 'workspace' && call[2] === 'create',
    );
    expect(opened.map((call) => call[call.indexOf('--path') + 1])).toEqual([
      `${t.program}/shop-backend`,
      `${t.program}/shop-security`,
    ]);
    // Each role is stamped once, so none is replaced again within 30 minutes.
    const stamped = JSON.parse(
      readFileSync(join(t.paths.root, 'recycle-last.json'), 'utf8'),
    ) as Record<string, string>;
    expect(Object.keys(stamped).sort()).toEqual([
      'reviewer',
      'row:g5',
      'security',
    ]);
  });

  test('one that fails does not hold back the others, and the pass reports the failure', () => {
    const t = two(ROLES[0][1]);

    // The archive is left pending for the next pass, which retries it once.
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(t.calls.filter((call) => call[1] === 'run')).toHaveLength(2);
    expect(t.out.at(-1)).toContain(
      archivePending(`security: the old session ${ROLES[0][1].slice(0, 8)}`),
    );
    // The job's exit 1 ends its output with the step that failed and why.
    expect(nextPass(t)).toBe('failed');
    expect(t.out.at(-1)).toMatch(/^recycle failed: /);
    expect(t.out.at(-1)).toContain(
      `security: the old session ${ROLES[0][1].slice(0, 8)} ${RETRY_FAILED}`,
    );
  });

  test.each(['workspace', 'run'] as const)(
    'a first session whose %s does not start is reported, and the other is still replaced and stamped',
    (failFirst) => {
      const t = two(undefined, failFirst);
      // A workspace that never opened fails the pass. A launch `paseo run`
      // refused may still start late, so it waits instead of failing.
      expect(recycle(t.deps, t.state)).toBe(
        failFirst === 'run' ? 'done' : 'failed',
      );
      expect(
        t.out.includes('FAILED: reviewer: the new session did not start'),
      ).toBe(failFirst === 'workspace');
      // The last line names the seat, the provider and model it tried, and
      // what the failing command said.
      const last = t.out.at(-1)!;
      expect(last).toMatch(
        failFirst === 'run'
          ? /^recycle unfinished: 1 step: pending: reviewer: the launch on [^ ]+\/[^ ]+ was refused \(paseo run exited 1: no\); it may still start late, so no new launch before 2026-12-01T20:40:00\.000Z$/
          : /^recycle failed: 1 step: reviewer: the new session on [^ ]+\/[^ ]+ did not start: its workspace did not open$/,
      );
      // The failed one keeps its old session; the others are archived, in order.
      expect(
        t.calls.filter((call) => call[1] === 'archive').map((call) => call[2]),
      ).toEqual(ROLES.map(([, id]) => id));
      const started = t.calls
        .filter((call) => call[1] === 'run')
        .map((call) => call.find((arg) => arg.startsWith('role=')));
      expect(started).toEqual(['role=security']);
      // A run that failed keeps its new workspace while it may still start
      // late; a workspace that never opened has none to give back.
      expect(
        t.calls.filter(
          (call) => call[1] === 'workspace' && call[2] === 'archive',
        ),
      ).toHaveLength(0);
      // Only the replaced roles are stamped: the failed one is tried again next pass.
      const stamped = JSON.parse(
        readFileSync(join(t.paths.root, 'recycle-last.json'), 'utf8'),
      ) as Record<string, string>;
      expect(Object.keys(stamped).sort()).toEqual(['security']);
    },
  );
});

describe('an older session of a role that has a newer one', () => {
  const C1 = 'c1111111-1111-4222-8333-444444444444';
  const C2 = 'c2222222-1111-4222-8333-444444444444';
  const C3 = 'c3333333-1111-4222-8333-444444444444';
  const EARLY = '2026-12-01T08:00:00Z';
  const MIDDLE = '2026-12-02T08:00:00Z';
  const LATE = '2026-12-03T08:00:00Z';
  const archives = (calls: string[][]) =>
    calls.filter((call) => call[1] === 'archive').map((call) => call[2]);
  const workspaceArchives = (calls: string[][]) =>
    calls.filter((call) => call[1] === 'workspace' && call[2] === 'archive');
  /** Two Alpha designer seats the roster does not name: C1 older, C2 newer. */
  const alpha = (options: Options = {}) =>
    setup({
      handover: null,
      others: [
        { id: C1, role: 'alpha-designer' },
        { id: C2, role: 'alpha-designer' },
      ],
      inspectedBy: {
        [C1]: { CreatedAt: EARLY },
        [C2]: { CreatedAt: LATE },
      },
      ...options,
    });

  test('an idle seat no roster row names is archived, the newest stays', () => {
    const t = alpha();
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([C1]);
    expect(t.out.join('\n')).toContain(
      `the older alpha-designer session ${C1.slice(0, 8)} is archived: the role has a newer session ${C2.slice(0, 8)}`,
    );
  });

  test('a same-team session that only the global listing shows, in a folder outside the installation’s own worktrees, is never swept', () => {
    const t = alpha({ others: [{ id: C2, role: 'alpha-designer' }] });
    // Another installation's worktree, under the shared Paseo worktree root
    // (in `roots`) but outside this installation's own folder.
    const sibling = join(t.program, 'other-project', 'seat');
    mkdirSync(sibling, { recursive: true });
    const own = join(t.program, 'own-project');
    mkdirSync(own, { recursive: true });
    t.deps.listingRoots = [own, t.deps.checkout];
    const run = t.deps.run;
    t.deps.run = (command, args, options) => {
      const answer = run(command, args, options);
      return command === 'paseo' &&
        args[0] === 'ls' &&
        args.includes('--global')
        ? {
            ...answer,
            stdout: JSON.stringify([
              ...JSON.parse(answer.stdout),
              {
                id: C1,
                name: 'other',
                status: 'idle',
                cwd: sibling,
                labels: { team: PROJECT_CONFIG.team, role: 'alpha-designer' },
              },
            ]),
          }
        : answer;
    };
    recycle(t.deps, t.state);
    expect(archives(t.calls)).not.toContain(C1);
    expect(t.out.join('\n')).not.toContain(C1.slice(0, 8));
  });

  test('a duplicate with a dialog is still swept and neither it nor a child or unlisted session gets a denial', () => {
    const t = alpha({
      others: [
        { id: C1, role: 'alpha-designer' },
        { id: C2, role: 'alpha-designer' },
        { id: C3, role: 'alpha-designer', parent: LEAD },
      ],
    });
    const runtime = createPaseoRuntime(t.deps.run);
    const denyRequest = vi.fn<typeof runtime.denyRequest>();
    const requests = [C1, C2, C3, NEW].map((agentId) => ({
      agentId,
      id: 'req-1',
      name: 'Example',
      description: '-',
    }));
    t.deps.runtime = {
      ...runtime,
      denyRequest,
      pendingRequests: () => requests,
    };
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([C1]);
    expect(denyRequest).not.toHaveBeenCalled();
    expect(
      t.calls.some(
        ([, op, , body]) =>
          op === 'send' && body?.includes('DECISION: Request from'),
      ),
    ).toBe(false);
    expect(waitingLines(t.paths.root, new Date(NOW))).toEqual([]);
  });

  test('the order of the listing does not decide which is older', () => {
    const t = alpha({
      others: [
        { id: C2, role: 'alpha-designer' },
        { id: C1, role: 'alpha-designer' },
      ],
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([C1]);
  });

  test('of three, only the newest stays', () => {
    const t = alpha({
      others: [
        { id: C1, role: 'alpha-designer' },
        { id: C3, role: 'alpha-designer' },
        { id: C2, role: 'alpha-designer' },
      ],
      inspectedBy: {
        [C1]: { CreatedAt: EARLY },
        [C2]: { CreatedAt: MIDDLE },
        [C3]: { CreatedAt: LATE },
      },
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls).sort()).toEqual([C1, C2]);
  });

  test('a session Paseo unloaded is archived too', () => {
    const t = alpha({
      others: [
        { id: C1, role: 'alpha-designer', status: 'closed' },
        { id: C2, role: 'alpha-designer' },
      ],
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([C1]);
  });

  test('a newer closed session does not make an idle seat the older one', () => {
    const t = alpha({
      others: [
        { id: C1, role: 'alpha-designer' },
        { id: C2, role: 'alpha-designer', status: 'closed' },
      ],
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    // The newest that is not closed stays; an older one is still archived.
    const older = alpha({
      others: [
        { id: C1, role: 'alpha-designer' },
        { id: C2, role: 'alpha-designer', status: 'closed' },
        { id: C3, role: 'alpha-designer' },
      ],
      inspectedBy: {
        [C1]: { CreatedAt: EARLY },
        [C2]: { CreatedAt: LATE },
        [C3]: { CreatedAt: MIDDLE },
      },
    });
    recycle(older.deps, older.state);
    expect(archives(older.calls)).toEqual([C1]);
    // A role with nothing but closed sessions is left to the swap logic.
    const none = alpha({
      others: [
        { id: C1, role: 'alpha-designer', status: 'closed' },
        { id: C2, role: 'alpha-designer', status: 'closed' },
      ],
    });
    recycle(none.deps, none.state);
    expect(archives(none.calls)).toEqual([]);
  });

  test('a child session is not a seat: a newer child leaves the idle seat alone', () => {
    const t = alpha({
      others: [
        { id: C1, role: 'alpha-designer' },
        { id: C2, role: 'alpha-designer', parent: LEAD, task: 'main-red' },
      ],
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
  });

  test('two children of one role on two tasks are not duplicates', () => {
    const t = alpha({
      others: [
        { id: C1, role: 'alpha-designer', parent: LEAD, task: 'one' },
        { id: C2, role: 'alpha-designer', parent: LEAD, task: 'two' },
      ],
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
  });

  test('a child older than a seat is not archived, and the seat stays', () => {
    const t = alpha({
      others: [
        { id: C1, role: 'alpha-designer', parent: LEAD },
        { id: C2, role: 'alpha-designer' },
        { id: C3, role: 'alpha-designer' },
      ],
      inspectedBy: {
        [C1]: { CreatedAt: EARLY },
        [C2]: { CreatedAt: MIDDLE },
        [C3]: { CreatedAt: LATE },
      },
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([C2]);
  });

  test('an older session in the middle of a turn is left alone until it is idle', () => {
    const t = alpha({
      others: [
        { id: C1, role: 'alpha-designer', status: 'running' },
        { id: C2, role: 'alpha-designer' },
      ],
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      `the older alpha-designer session ${C1.slice(0, 8)} is running a turn`,
    );
  });

  test('an older session a roster row names is left alone', () => {
    // The roster names the Platform seat; a newer one carries the same label.
    const t = setup({
      role: 'platform',
      handover: null,
      rosterId: OLD,
      events: [
        { subject: 'issue:790', state: 'open', by: 'collector:backlog' },
        {
          subject: 'issue:790',
          by: 'platform:3c7d9fd3',
          fields: {
            claimed_by: 'platform:3c7d9fd3',
            claim_until: '2026-12-01T21:00:00Z',
          },
        },
      ],
      others: [{ id: NEW, role: 'platform' }],
      inspectedBy: { [OLD]: { CreatedAt: EARLY }, [NEW]: { CreatedAt: LATE } },
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      `the older platform session ${OLD.slice(0, 8)} is named by the roster`,
    );
  });

  test.each([
    'lead',
    'alpha-lead',
    'reviewer',
    'security',
    'g5-alpha',
    'g5-alpha-2',
  ])(
    'an idle older %s beside a newer one is reported and never archived',
    (role) => {
      const t = setup({
        handover: null,
        others: [
          { id: C1, role },
          { id: C2, role },
        ],
        inspectedBy: { [C1]: { CreatedAt: EARLY }, [C2]: { CreatedAt: LATE } },
      });
      recycle(t.deps, t.state);
      expect(archives(t.calls)).toEqual([]);
      expect(t.out.join('\n')).toContain(
        `REPORT: the older ${role} session ${C1.slice(0, 8)} is a duplicate of ${C2.slice(0, 8)} and is NOT archived`,
      );
    },
  );

  describe('the record the watch tells the lead from', () => {
    const duplicates = (role: string, subject: string) => {
      const seat = (options: Options = {}) =>
        setup({
          role: 'auditor',
          handover: null,
          others: [
            { id: C1, role },
            { id: C2, role },
          ],
          inspectedBy: {
            [C1]: { CreatedAt: EARLY },
            [C2]: { CreatedAt: LATE },
          },
          ...options,
        });
      const field = (t: ReturnType<typeof setup>) =>
        current(t.paths).subjects[subject]?.fields.duplicate_seats ?? null;
      return { seat, field };
    };

    test.each([
      ['lead', 'agent:lead'],
      ['alpha-lead', 'agent:alpha-lead'],
      ['reviewer', 'agent:g5'],
      ['security', 'agent:g6'],
      ['g5-alpha', 'agent:g5-alpha'],
      ['g5-alpha-2', 'agent:g5-alpha-2'],
    ])('a duplicate %s is written on %s, once', (role, subject) => {
      const { seat, field } = duplicates(role, subject);
      const t = seat();
      recycle(t.deps, t.state);
      // The harness's own lead session is older than the newest lead too.
      expect(field(t)).toBe(
        role === 'lead'
          ? [LEAD, C1].map((id) => id.slice(0, 8)).join(',')
          : C1.slice(0, 8),
      );
      const writes = () =>
        readFileSync(t.paths.log, 'utf8')
          .split('\n')
          .filter((line) => line.includes('duplicate_seats')).length;
      expect(writes()).toBe(1);
      // The next tick finds it written: nothing more is added.
      recycle(t.deps, current(t.paths));
      expect(writes()).toBe(1);
    });

    test('it names every older session, and is cleared when none is left', () => {
      const { seat, field } = duplicates('alpha-lead', 'agent:alpha-lead');
      const t = seat({
        others: [
          { id: C1, role: 'alpha-lead' },
          { id: C2, role: 'alpha-lead' },
          { id: C3, role: 'alpha-lead' },
        ],
        inspectedBy: {
          [C1]: { CreatedAt: EARLY },
          [C2]: { CreatedAt: MIDDLE },
          [C3]: { CreatedAt: LATE },
        },
      });
      recycle(t.deps, t.state);
      expect(field(t)).toBe(
        [C1, C2]
          .map((id) => id.slice(0, 8))
          .sort()
          .join(','),
      );
      // Someone archived the extra ones by hand.
      const gone = seat({ others: [{ id: C3, role: 'alpha-lead' }] });
      writeFileSync(gone.paths.log, readFileSync(t.paths.log, 'utf8'));
      recycle(gone.deps, current(gone.paths));
      expect(field(gone)).toBeNull();
    });

    test('a role the sweep could not judge keeps what the record has', () => {
      const { seat, field } = duplicates('alpha-lead', 'agent:alpha-lead');
      const t = seat();
      recycle(t.deps, t.state);
      expect(field(t)).toBe(C1.slice(0, 8));
      const unread = seat({ inspectFailsFor: C1 });
      writeFileSync(unread.paths.log, readFileSync(t.paths.log, 'utf8'));
      recycle(unread.deps, current(unread.paths));
      expect(field(unread)).toBe(C1.slice(0, 8));
    });

    test('only a collector says it: an agent cannot write the field', () => {
      expect(COLLECTOR_FIELDS.has('duplicate_seats')).toBe(true);
    });

    test('a tie in the ages keeps what the record has', () => {
      const { seat, field } = duplicates('alpha-lead', 'agent:alpha-lead');
      const t = seat();
      recycle(t.deps, t.state);
      const tied = seat({
        inspectedBy: { [C1]: { CreatedAt: LATE }, [C2]: { CreatedAt: LATE } },
      });
      writeFileSync(tied.paths.log, readFileSync(t.paths.log, 'utf8'));
      recycle(tied.deps, current(tied.paths));
      expect(field(tied)).toBe(C1.slice(0, 8));
    });

    test('a builder duplicate that is archived leaves no record', () => {
      const { field } = duplicates('alpha-designer', 'agent:alpha-designer');
      const t = alpha();
      recycle(t.deps, t.state);
      expect(field(t)).toBeNull();
    });
  });

  test('the lead the roster names is reported too, in a dry pass as well', () => {
    const t = setup({
      handover: null,
      mode_: 'dry',
      others: [{ id: C2, role: 'lead' }],
      inspectedBy: { [LEAD]: { CreatedAt: EARLY }, [C2]: { CreatedAt: LATE } },
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      `REPORT: the older lead session ${LEAD.slice(0, 8)}`,
    );
  });

  test('a session whose age cannot be read leaves the whole role alone', () => {
    const failing = alpha({ inspectFailsFor: C1 });
    recycle(failing.deps, failing.state);
    expect(archives(failing.calls)).toEqual([]);
    expect(failing.out.join('\n')).toContain(
      'DOUBT: alpha-designer has 2 sessions and one could not be read',
    );
    const garbled = alpha({
      inspectedBy: {
        [C1]: { CreatedAt: 'not a time' },
        [C2]: { CreatedAt: LATE },
      },
    });
    recycle(garbled.deps, garbled.state);
    expect(archives(garbled.calls)).toEqual([]);
    const missing = alpha({
      inspectedBy: {
        [C1]: { CreatedAt: undefined },
        [C2]: { CreatedAt: LATE },
      },
    });
    recycle(missing.deps, missing.state);
    expect(archives(missing.calls)).toEqual([]);
  });

  test('two sessions made at one moment are told apart by nothing: none is archived', () => {
    const t = alpha({
      inspectedBy: { [C1]: { CreatedAt: LATE }, [C2]: { CreatedAt: LATE } },
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      'alpha-designer has 2 sessions and the newest live one was made at the same moment as another',
    );
  });

  test('a tie below the newest does not stop the older ones going', () => {
    const t = alpha({
      others: [
        { id: C1, role: 'alpha-designer' },
        { id: C2, role: 'alpha-designer' },
        { id: C3, role: 'alpha-designer' },
      ],
      inspectedBy: {
        [C1]: { CreatedAt: EARLY },
        [C2]: { CreatedAt: EARLY },
        [C3]: { CreatedAt: LATE },
      },
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls).sort()).toEqual([C1, C2]);
  });

  test('a role with one session, no role label, or another team is not touched', () => {
    const foreign = 'd1111111-1111-4222-8333-444444444444';
    const other = 'd2222222-1111-4222-8333-444444444444';
    const t = setup({
      handover: null,
      others: [
        { id: C1, role: 'alpha-account' },
        { id: C2, role: '' },
        { id: C3, role: '' },
        { id: foreign, role: 'alpha-account', team: null },
        { id: other, role: 'alpha-account', team: 'other' },
      ],
      inspectedBy: {
        [C1]: { CreatedAt: LATE },
        [C2]: { CreatedAt: EARLY },
        [C3]: { CreatedAt: LATE },
        [foreign]: { CreatedAt: EARLY },
        [other]: { CreatedAt: EARLY },
      },
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
  });

  test('the pass goes on: an archived duplicate is no longer counted as live', () => {
    // OLD is a builder at its provider limit. Its archived twin must not block replacement.
    const twin = 'bbbbbbbb-1111-4222-8333-444444444444';
    const t = setup({
      role: 'backend-a',
      status: 'error',
      others: [{ id: twin, role: 'backend-a', status: 'idle' }],
      inspectedBy: { [twin]: { CreatedAt: '2026-11-30T08:00:00Z' } },
    });
    t.deps.limit = (id) =>
      id === OLD ? new Date('2026-12-02T01:00:00Z') : null;
    t.deps.routes = {
      ...ONE_ENTRY,
      'backend-a': [
        SONNET,
        {
          provider: 'codex',
          model: 'gpt-6.2-sol',
          thinking: 'high',
          mode: 'auto-review',
        },
      ],
    };
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(archives(t.calls)).toEqual([twin, OLD]);
  });

  test('a dry pass says what it would archive and archives nothing', () => {
    const t = alpha({ mode_: 'dry' });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      `DRY: would archive the older alpha-designer session ${C1.slice(0, 8)}`,
    );
  });

  test('an archive that fails is said, and the workspace is not touched', () => {
    const t = alpha({ archiveFails: true, checkoutElsewhere: true });
    recycle(t.deps, t.state);
    expect(t.out.join('\n')).toContain(
      `the older alpha-designer session ${C1.slice(0, 8)} could NOT be archived`,
    );
    expect(workspaceArchives(t.calls)).toEqual([]);
    // The next pass sweeps it again while it stays listed: nothing is pending.
    expect(t.out.join('\n')).not.toContain('is not archived yet');
  });

  test('its own workspace goes with it, and the main checkout stays', () => {
    const own = alpha({
      checkoutElsewhere: true,
      oldWorkspace: null,
      others: [
        { id: C1, role: 'alpha-designer', workspaceId: OLD_WORKSPACE },
        { id: C2, role: 'alpha-designer', workspaceId: NEW_WORKSPACE },
      ],
    });
    recycle(own.deps, own.state);
    expect(workspaceArchives(own.calls)).toEqual([
      ['paseo', 'workspace', 'archive', OLD_WORKSPACE],
    ]);
    const shared = alpha({
      checkoutElsewhere: true,
      oldWorkspace: null,
      others: [
        {
          id: C1,
          role: 'alpha-designer',
          workspaceId: OLD_WORKSPACE,
          cwd: 'PROGRAM/main',
        },
        { id: C2, role: 'alpha-designer', workspaceId: NEW_WORKSPACE },
      ],
    });
    recycle(shared.deps, shared.state);
    expect(archives(shared.calls)).toEqual([C1]);
    expect(workspaceArchives(shared.calls)).toEqual([]);
    expect(shared.out.join('\n')).toContain(
      `the workspace of ${C1.slice(0, 8)} stays: it is the main checkout`,
    );
  });

  test('a session the swap list already archived is not archived twice', () => {
    const t = setup({
      handover: null,
      rosterId: NEW,
      others: [{ id: NEW, role: 'reviewer', workspaceId: NEW_WORKSPACE }],
      inspectedBy: { [OLD]: { CreatedAt: EARLY }, [NEW]: { CreatedAt: LATE } },
    });
    writeFileSync(
      join(t.paths.root, 'recycle-replaced.json'),
      JSON.stringify([{ old: OLD, next: NEW, at: '2026-12-01T05:00:00Z' }]),
    );
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([OLD]);
  });

  test('a role with a newer session but a roster row on the older one keeps both', () => {
    const t = setup({
      handover: null,
      rosterId: OLD,
      others: [{ id: NEW, role: 'reviewer' }],
      inspectedBy: { [OLD]: { CreatedAt: EARLY }, [NEW]: { CreatedAt: LATE } },
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
  });
});

describe('a replaced session that wakes again', () => {
  const swapped = (
    t: ReturnType<typeof setup>,
    entry: object = { old: OLD, next: NEW, at: '2026-12-01T05:00:00Z' },
  ) =>
    writeFileSync(
      join(t.paths.root, 'recycle-replaced.json'),
      JSON.stringify([entry]),
    );
  /** The old session listed again beside its live successor, nothing due. */
  const woken = (options: Options = {}) =>
    setup({
      handover: null,
      rosterId: NEW,
      others: [{ id: NEW, role: 'reviewer', workspaceId: NEW_WORKSPACE }],
      ...options,
    });
  const archives = (calls: string[][]) =>
    calls.filter((call) => call[1] === 'archive').map((call) => call[2]);
  const workspaceArchives = (calls: string[][]) =>
    calls.filter((call) => call[1] === 'workspace' && call[2] === 'archive');

  test('is archived again, and the main checkout stays', () => {
    const t = woken();
    swapped(t);
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([OLD]);
    expect(t.out.join('\n')).toContain(
      `the replaced session ${OLD.slice(0, 8)} woke again: archived again`,
    );
    expect(t.out.join('\n')).toContain('it is the main checkout');
    expect(workspaceArchives(t.calls)).toEqual([]);
  });

  test('its own workspace goes with it when nothing else needs it', () => {
    const t = woken({ checkoutElsewhere: true });
    swapped(t);
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([OLD]);
    expect(workspaceArchives(t.calls)).toEqual([
      ['paseo', 'workspace', 'archive', OLD_WORKSPACE],
    ]);
  });

  test('is left alone while the roster names it', () => {
    const t = woken({ rosterId: OLD });
    swapped(t);
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain('the roster names it');
  });

  test('is left alone while its successor is not listed', () => {
    // The roster names no one else here: only the missing successor holds it.
    const t = setup({ handover: null, rosterId: null });
    swapped(t);
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain('its successor');
    expect(t.out.join('\n')).not.toContain('the roster names it');
  });

  test('is not touched when it is not listed, or was never replaced by this job', () => {
    const quiet = woken({ status: 'idle' });
    swapped(quiet, { old: LEAD.replace('9', '8'), next: NEW, at: NOW });
    recycle(quiet.deps, quiet.state);
    expect(archives(quiet.calls)).toEqual([]);
    const none = woken();
    recycle(none.deps, none.state);
    expect(archives(none.calls)).toEqual([]);
  });

  test('a chain A to B to C: A woken beside C is archived, whether B is listed or not', () => {
    const middle = 'dddddddd-1111-4222-8333-444444444444';
    const chain = [
      { old: OLD, next: middle, at: '2026-12-01T05:00:00Z' },
      { old: middle, next: NEW, at: '2026-12-01T06:00:00Z' },
    ];
    const t = woken();
    writeFileSync(
      join(t.paths.root, 'recycle-replaced.json'),
      JSON.stringify(chain),
    );
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([OLD]);
    expect(t.out.join('\n')).toContain(`(successor ${NEW.slice(0, 8)})`);
    // Both A and B woken: each is archived, the newest stays.
    const both = woken({
      others: [
        { id: NEW, role: 'reviewer', workspaceId: NEW_WORKSPACE },
        { id: middle, role: 'reviewer' },
      ],
    });
    writeFileSync(
      join(both.paths.root, 'recycle-replaced.json'),
      JSON.stringify(chain),
    );
    recycle(both.deps, both.state);
    expect(archives(both.calls)).toEqual([OLD, middle]);
    // The oldest names the newest session, not the one after it.
    expect(both.out.join('\n')).toContain(
      `${OLD.slice(0, 8)} woke again: archived again (successor ${NEW.slice(0, 8)})`,
    );
    // A session replaced twice answers to its latest swap.
    const twice = woken();
    writeFileSync(
      join(twice.paths.root, 'recycle-replaced.json'),
      JSON.stringify([
        { old: OLD, next: middle, at: '2026-12-01T05:00:00Z' },
        { old: OLD, next: NEW, at: '2026-12-01T06:00:00Z' },
      ]),
    );
    recycle(twice.deps, twice.state);
    expect(archives(twice.calls)).toEqual([OLD]);
  });

  test('a chain that loops back never spins, and never archives the newest', () => {
    const t = woken();
    writeFileSync(
      join(t.paths.root, 'recycle-replaced.json'),
      JSON.stringify([
        { old: OLD, next: NEW, at: '2026-12-01T05:00:00Z' },
        { old: NEW, next: OLD, at: '2026-12-01T06:00:00Z' },
      ]),
    );
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([OLD]);
  });

  test('a session archived in the middle of a turn is said, and noted for its successor', () => {
    const t = woken({ status: 'running' });
    swapped(t);
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([OLD]);
    expect(t.out.join('\n')).toContain(
      `${NEW.slice(0, 8)} must check the worktree for unfinished work`,
    );
    const logged = readFileSync(t.paths.log, 'utf8')
      .split('\n')
      .filter((line) => line.includes('in the middle of a turn after it woke'))
      .map((line) => JSON.parse(line) as { subject: string; note: string });
    expect(logged.map((one) => one.subject)).toEqual(['agent:reviewer']);
    expect(logged[0]!.note).toContain(NEW.slice(0, 8));
    const idle = woken();
    swapped(idle);
    recycle(idle.deps, idle.state);
    expect(idle.out.join('\n')).not.toContain('must check the worktree');
  });

  test('a dry pass says so and archives nothing', () => {
    const t = woken({ mode_: 'dry' });
    swapped(t);
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      `DRY: would archive the replaced session ${OLD.slice(0, 8)} again`,
    );
  });

  test('an archive that fails is said, with no workspace touched', () => {
    const t = woken({ archiveFails: true, checkoutElsewhere: true });
    swapped(t);
    recycle(t.deps, t.state);
    expect(t.out.join('\n')).toContain(
      archivePending(
        `the replaced session ${OLD.slice(0, 8)}, which woke again,`,
      ),
    );
    expect(workspaceArchives(t.calls)).toEqual([]);
    nextPass(t);
    expect(t.out.join('\n')).toContain(RETRY_FAILED);
    expect(workspaceArchives(t.calls)).toEqual([]);
  });

  test('a pass that archives it goes on: the session is no longer counted as live', () => {
    const twin = 'bbbbbbbb-1111-4222-8333-444444444444';
    const t = setup({ second: true });
    swapped(t, { old: twin, next: LEAD, at: '2026-12-01T05:00:00Z' });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(archives(t.calls)).toEqual([twin, OLD]);
  });

  test('only the newest fifty swaps are kept', () => {
    const t = setup();
    writeFileSync(
      join(t.paths.root, 'recycle-replaced.json'),
      JSON.stringify(
        Array.from({ length: 50 }, (_, at) => ({
          old: `old-${at}`,
          next: 'newer',
          at: '2026-12-01T05:00:00Z',
        })),
      ),
    );
    recycle(t.deps, t.state);
    const kept = JSON.parse(
      readFileSync(join(t.paths.root, 'recycle-replaced.json'), 'utf8'),
    ) as { old: string }[];
    expect(kept).toHaveLength(50);
    expect(kept[0]!.old).toBe('old-1');
    expect(kept.at(-1)!.old).toBe(OLD);
  });

  test('the file stays private even when it already existed open', () => {
    const t = setup();
    const file = join(t.paths.root, 'recycle-replaced.json');
    writeFileSync(file, '[]', { mode: 0o644 });
    chmodSync(file, 0o644);
    recycle(t.deps, t.state);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test('a swap is remembered, a failed archive is not, and old entries go', () => {
    const t = setup();
    writeFileSync(
      join(t.paths.root, 'recycle-replaced.json'),
      JSON.stringify([
        { old: 'ancient', next: 'newer', at: '2026-11-01T00:00:00Z' },
        { old: 'recent', next: 'newer', at: '2026-11-30T00:00:00Z' },
      ]),
    );
    expect(recycle(t.deps, t.state)).toBe('done');
    const kept = JSON.parse(
      readFileSync(join(t.paths.root, 'recycle-replaced.json'), 'utf8'),
    ) as { old: string; next: string }[];
    expect(kept.map((one) => [one.old, one.next])).toEqual([
      ['recent', 'newer'],
      [OLD, NEW],
    ]);
    const failed = setup({ archiveFails: true });
    recycle(failed.deps, failed.state);
    expect(existsSync(join(failed.paths.root, 'recycle-replaced.json'))).toBe(
      false,
    );
  });
});

describe('the capacity router (issue 3403)', () => {
  const ROLES = [...Object.keys(STANDING), ...BUILDERS];
  const CODEX: Entry = {
    provider: 'codex',
    model: 'gpt-6.2-sol',
    thinking: 'high',
    mode: 'auto-review',
  };
  const ASTRA: Entry = { ...CODEX, model: 'gpt-6.2-astra' };
  const GEMINI: Entry = {
    provider: 'antigravity',
    model: 'gemini-4-neon',
    thinking: 'high',
    mode: 'full-access',
  };
  const G = 'cbaa96e7-afb8-44a7-ae95-1ebfc86c9d92';
  const hours = (count: number) =>
    new Date(Date.parse(NOW) + count * 60 * 60_000);
  /** Claude's account at its limit for three hours, as a session reported it. */
  const claudeOut = () => [
    {
      account: 'claude',
      until: hours(3),
      seen: new Date('2026-12-01T20:20:00Z'),
      session: OLD,
    },
  ];
  /** One account at its limit for three hours, as `capacity.json` keeps it. */
  const limitedAccount = (provider: string) => ({
    [provider]: {
      until: hours(3).toISOString(),
      seen: NOW,
      session: '3c7d9fd3',
    },
  });

  /**
   * `runArgs` for an entry, word for word: the arguments the job ran before
   * the router with Claude's entry, and only the provider, thinking and mode
   * differing for another.
   */
  function argsFor(
    entry: Entry,
    role: string,
    program: string,
    name: string,
    file?: string,
    workspace = '<new workspace>',
    scratch?: string,
  ) {
    const seat = Object.hasOwn(STANDING, role)
      ? STANDING[role as keyof typeof STANDING]
      : undefined;
    return [
      'run',
      '--no-wait',
      '--title',
      name,
      '--provider',
      `${entry.provider}/${entry.model}`,
      '--thinking',
      entry.thinking,
      '--mode',
      entry.mode,
      '--workspace',
      workspace,
      '--label',
      `team=${PROJECT_CONFIG.team}`,
      '--label',
      `role=${role}`,
      '--label',
      'phase=2',
      ...(scratch && scratch !== '/scratch'
        ? ['--label', `scratch=seat:${basename(scratch)}`]
        : []),
      '--env',
      `FACTORY_AGENT_ROLE=${seat?.role ?? role}`,
      ...(scratch ? ['--env', `FACTORY_SCRATCH=${scratch}`] : []),
      ...(scratch && scratch !== '/scratch'
        ? ['--env', `TMPDIR=${scratch}`]
        : []),
      '--env',
      'CREWMILL_UNATTENDED=1',
      // The run's `--json`, which the job once added after the prompt.
      '--json',
      promptFor(role, program, file) +
        (scratch && scratch !== '/scratch' ? instruction : ''),
    ];
  }

  test.each(ROLES)(
    '%s: with a one-entry list the paseo run arguments are byte-identical to before the router, its account limited or not',
    (role) => {
      for (const accounts of [{}, limitedAccount('claude')]) {
        const { entry } = new Router({
          routes: ONE_ENTRY,
          accounts,
          usage: [],
          history: [],
          now: new Date(NOW),
        }).route(role)!;
        expect(entry).toEqual(ONE_ENTRY[role]![0]);
        ok(entry);
        expect(
          runArgs(
            role,
            '/p',
            'SHOP seat',
            'g5.md',
            NEW_WORKSPACE,
            '/scratch',
            entry,
          ),
        ).toEqual(
          argsFor(
            entry,
            role,
            '/p',
            'SHOP seat',
            'g5.md',
            NEW_WORKSPACE,
            '/scratch',
          ),
        );
      }
    },
  );

  test.each([CODEX, ASTRA, GEMINI, OPUS])(
    'an entry on $provider/$model changes only the provider, thinking and mode of the arguments',
    (entry) => {
      for (const role of ['backend-a', 'reviewer', 'security'])
        expect(
          runArgs(
            role,
            '/p',
            'SHOP seat',
            undefined,
            NEW_WORKSPACE,
            '/scratch',
            entry,
          ),
        ).toEqual(
          argsFor(
            entry,
            role,
            '/p',
            'SHOP seat',
            undefined,
            NEW_WORKSPACE,
            '/scratch',
          ),
        );
    },
  );

  test("a recycle pass with a one-entry table runs the Claude command, Claude's account limited or not", () => {
    for (const seenLimits of [undefined, claudeOut]) {
      const t = setup();
      t.deps.seenLimits = seenLimits;
      expect(recycle(t.deps, t.state)).toBe('done');
      const run = t.calls.find((call) => call[1] === 'run')!;
      expect(run).toEqual([
        'paseo',
        ...argsFor(
          OPUS,
          'reviewer',
          t.paths.root,
          'SHOP backend expert A (Claude)',
          'g5.md',
          NEW_WORKSPACE,
          sessionFolder(run, t.deps.scratch),
        ),
      ]);
    }
  });

  test('a standing seat replaced with a one-entry table runs that entry, its account limited', () => {
    const t = setup({
      handover: null,
      others: [{ id: G, role: 'security' }],
    });
    writeFileSync(
      join(t.paths.root, 'handover', 'g6.md'),
      'RECYCLE-OK g6-boundary 2026-12-01T20:10Z\n',
    );
    t.deps.seenLimits = claudeOut;
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(t.calls.find((call) => call[1] === 'run')).toEqual([
      'paseo',
      ...argsFor(
        OPUS,
        'security',
        t.paths.root,
        'SHOP backend expert A (Claude)',
        'g6.md',
        NEW_WORKSPACE,
        sessionFolder(
          t.calls.find((call) => call[1] === 'run')!,
          t.deps.scratch,
        ),
      ),
    ]);
  });

  test('an entry the runtime cannot start is skipped with its reason, and the reading is kept for the status report (issue 102)', () => {
    const t = setup({
      handover: null,
      others: [{ id: G, role: 'security' }],
    });
    writeFileSync(
      join(t.paths.root, 'handover', 'g6.md'),
      'RECYCLE-OK g6-boundary 2026-12-01T20:10Z\n',
    );
    t.deps.routes = { ...ONE_ENTRY, security: [OPUS, GEMINI] };
    const run = t.deps.run;
    t.deps.run = (command, args, options) => {
      if (command === 'paseo' && args.join(' ') === 'provider ls --json') {
        t.calls.push([command, ...args]);
        return {
          code: 0,
          stdout: JSON.stringify([
            { provider: 'claude', status: 'unavailable', enabled: 'Enabled' },
            {
              provider: 'antigravity',
              status: 'available',
              enabled: 'Enabled',
            },
          ]),
          stderr: '',
        };
      }
      return run(command, args, options);
    };
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(
      t.calls.filter((call) => call.join(' ') === 'paseo provider ls --json'),
    ).toHaveLength(1);
    const started = t.calls.find((call) => call[1] === 'run')!;
    expect(started[started.indexOf('--provider') + 1]).toBe(
      'antigravity/gemini-4-neon',
    );
    expect(t.out.join('\n')).toMatch(
      /route: security: antigravity\/gemini-4-neon: .*\(the paseo runtime cannot start claude: Paseo reports it unavailable\)/,
    );
    const kept = readProviders(sharedRoot(t.paths), new Date(NOW));
    expect(kept?.providers).toEqual([
      {
        provider: 'claude',
        available: false,
        reason: 'Paseo reports it unavailable',
      },
      { provider: 'antigravity', available: true },
    ]);
    expect(
      capacityLines(
        { security: [OPUS, GEMINI] },
        {},
        new Date(NOW),
        [],
        undefined,
        [],
        null,
        kept,
      ).find((line) => line.startsWith('  security ')),
    ).toContain(
      '(the paseo runtime cannot start claude: Paseo reports it unavailable)',
    );
  });

  test('a session that handed over starts on the first entry whose account has room, and the limit is kept', () => {
    const t = setup();
    t.deps.routes = { ...ONE_ENTRY, reviewer: [SONNET, CODEX] };
    t.deps.seenLimits = claudeOut;
    expect(recycle(t.deps, t.state)).toBe('done');
    const run = t.calls.find((call) => call[1] === 'run')!;
    expect(run.slice(5, 11)).toEqual([
      '--provider',
      'codex/gpt-6.2-sol',
      '--thinking',
      'high',
      '--mode',
      'auto-review',
    ]);
    expect(t.out).toContain(
      `route: reviewer: codex/gpt-6.2-sol: codex has no weekly reading vs claude unknown (limited until ${hours(3).toISOString()}) (no reading: the role's own order)`,
    );
    // The start writes its route event: the router's memory of the choice.
    const routed = readFileSync(t.paths.log, 'utf8')
      .split('\n')
      .filter((line) => line.includes('"subject":"route:reviewer"'))
      .map((line) => JSON.parse(line));
    expect(routed).toMatchObject([
      {
        by: 'collector:recycle',
        op: 'note',
        note: `reviewer starts on codex/gpt-6.2-sol: codex has no weekly reading vs claude unknown (limited until ${hours(3).toISOString()}) (no reading: the role's own order)`,
        fields: {
          account: 'codex',
          entry: 'codex/gpt-6.2-sol',
          switched_from: null,
          started_role: 'reviewer',
        },
      },
    ]);
    expect(
      JSON.parse(readFileSync(join(t.paths.root, 'capacity.json'), 'utf8')),
    ).toEqual({
      claude: {
        until: hours(3).toISOString(),
        seen: '2026-12-01T20:20:00.000Z',
        session: '3c7d9fd3',
      },
    });
    // The note names the provider that is not Claude.
    expect(
      readFileSync(t.paths.log, 'utf8').includes(
        'model claude-sonnet-5-6 to codex/gpt-6.2-sol',
      ),
    ).toBe(true);
  });

  describe("an old session's provider and mode", () => {
    const routes: Routes = {
      ...ONE_ENTRY,
      reviewer: [SONNET, CODEX, GEMINI],
    };

    test.each([
      ['codex/gpt-6.2-sol', 'auto-review'],
      ['antigravity/gemini-4-neon', 'full-access'],
      ['claude/claude-sonnet-5-6', 'auto'],
      // The model is not checked: a session moved by hand to another model of a
      // reviewed provider and mode is replaced with the table's entry.
      ['antigravity/gemini-4-hydrogen', 'full-access'],
    ])(
      '%s in %s, an entry of the table: it may be replaced',
      (provider, mode) => {
        const t = setup({ provider, mode });
        t.deps.routes = routes;
        expect(recycle(t.deps, t.state)).toBe('done');
      },
    );

    test.each([
      // Codex's own full-access (no sandbox, network, no prompts) and auto are
      // not the table's Codex mode, though other providers' entries use them.
      [
        'codex/gpt-6.2-sol',
        'full-access',
        'its mode full-access is not in the reviewed list for codex',
      ],
      [
        'codex/gpt-6.2-sol',
        'auto',
        'its mode auto is not in the reviewed list for codex',
      ],
      [
        'antigravity/gemini-4-neon',
        'auto',
        'its mode auto is not in the reviewed list for antigravity',
      ],
      [
        'claude/claude-sonnet-5-6',
        'auto-review',
        'its mode auto-review is not in the reviewed list for claude',
      ],
      [
        'claude/claude-sonnet-5-6',
        'bypassPermissions',
        'its mode bypassPermissions is not in the reviewed list for claude',
      ],
      ['devin/swe-2', 'auto', 'its provider is not in the reviewed list'],
      [
        null,
        'auto',
        'Paseo lists no provider for it, so its mode cannot be checked',
      ],
    ] as const)('%s in %s is refused', (provider, mode, why) => {
      const t = setup({ provider, mode });
      t.deps.routes = routes;
      expect(recycle(t.deps, t.state)).toBe('refused');
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out).toContain(`REFUSED: reviewer: ${why}`);
    });

    test('a mode no entry of the table runs in is refused, though another table has it', () => {
      const t = setup({ provider: 'codex/gpt-6.2-sol', mode: 'auto-review' });
      expect(recycle(t.deps, t.state)).toBe('refused');
      expect(t.out).toContain(
        'REFUSED: reviewer: its provider is not in the reviewed list',
      );
    });
  });

  describe('a session stuck at its usage limit', () => {
    const plain = 'Working on issue:790: the tests are half done.\n';
    function stuck(
      options: Options = {},
      reset = hours(3),
      routes: Routes = {
        ...ONE_ENTRY,
        'backend-a': [SONNET, CODEX],
      },
    ) {
      const t = setup({
        role: 'backend-a',
        status: 'error',
        handover: plain,
        ...options,
      });
      t.deps.routes = routes;
      t.deps.limit = (id) => (id === OLD ? reset : null);
      t.deps.seenLimits = claudeOut;
      return t;
    }

    // The stuck session stays listed while its replacement may still start
    // late; it must never count as that late session's evidence, even with a
    // clock that puts its creation after the launch.
    test.each([
      ['the stuck session has no creation time', undefined, false],
      [
        'the stuck session reads as made after the launch',
        '2026-12-01T20:31:00Z',
        false,
      ],
      [
        'the stuck session is made before the launch, on a record that names no replaced session',
        '2026-12-01T18:00:00Z',
        true,
      ],
    ])(
      "a stuck builder's refused replacement keeps its wait through a pass that skips the seat (%s)",
      (_, skewed, unnamed) => {
        const t = stuck({ task: '790' });
        const runner = t.deps.run;
        let runs = 0;
        let skip = false;
        t.deps.run = (command, args, options) => {
          if (command === 'paseo' && args[0] === 'run') {
            runs++;
            return { code: 1, stdout: '', stderr: 'create timed out' };
          }
          // This pass cannot read the stuck session, so it skips the seat.
          if (skip && command === 'paseo' && args[0] === 'inspect')
            return { code: 1, stdout: '', stderr: 'inspect failed' };
          const answer = runner(command, args, options);
          if (command !== 'paseo' || args[0] !== 'ls' || !skip || !skewed)
            return answer;
          const listed = JSON.parse(answer.stdout) as PaseoAgent[];
          return {
            ...answer,
            stdout: JSON.stringify(
              listed.map((one) =>
                one.id === OLD ? { ...one, createdAt: skewed } : one,
              ),
            ),
          };
        };
        const records = () =>
          JSON.parse(
            readFileSync(
              join(t.paths.root, 'recycle-late-starts.json'),
              'utf8',
            ),
          ) as { role: string; replaces?: string }[];
        recycle(t.deps, t.state);
        expect(runs).toBe(1);
        expect(records()).toMatchObject([{ role: 'backend-a', replaces: OLD }]);
        // A record written before records named the session they replace.
        if (unnamed)
          writeFileSync(
            join(t.paths.root, 'recycle-late-starts.json'),
            JSON.stringify(
              records().map((one) => {
                delete one.replaces;
                return one;
              }),
            ),
          );
        t.deps.now = () => new Date('2026-12-01T20:32:00Z');
        t.out.length = 0;
        skip = true;
        recycle(t.deps, current(t.paths));
        skip = false;
        expect(t.out.join('\n')).not.toContain('late-start wait from');
        expect(records()).toMatchObject([{ role: 'backend-a' }]);
        // The session reads again within the grace: the seat waits, no launch.
        t.deps.now = () => new Date('2026-12-01T20:34:00Z');
        t.out.length = 0;
        recycle(t.deps, current(t.paths));
        expect(t.out.join('\n')).toContain(
          'waiting: backend-a: its launch at 2026-12-01T20:30:00.000Z may still start late',
        );
        expect(runs).toBe(1);
        expect(records()).toMatchObject([{ role: 'backend-a' }]);
      },
    );

    test('with its reset over an hour away, it is replaced from its handover on the next entry with room', () => {
      const t = stuck({
        events: [
          { subject: 'issue:790', state: 'open', by: 'collector:backlog' },
          {
            subject: 'issue:790',
            by: 'backend-a:3c7d9fd3',
            fields: {
              claimed_by: 'backend-a:3c7d9fd3',
              claim_until: '2026-12-01T21:00:00Z',
            },
          },
        ],
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      const [run, archive] = mutating(t.calls);
      expect(run).toEqual([
        'paseo',
        'run',
        '--no-wait',
        '--title',
        'SHOP backend expert A (Claude)',
        '--provider',
        'codex/gpt-6.2-sol',
        '--thinking',
        'high',
        '--mode',
        'auto-review',
        '--workspace',
        NEW_WORKSPACE,
        '--label',
        `team=${PROJECT_CONFIG.team}`,
        '--label',
        'role=backend-a',
        '--label',
        'phase=2',
        '--label',
        'task=790',
        '--label',
        `scratch=${basename(sessionFolder(run!, t.deps.scratch))}`,
        '--env',
        'FACTORY_AGENT_ROLE=backend-a',
        '--env',
        `FACTORY_SCRATCH=${sessionFolder(run!, t.deps.scratch)}`,
        '--env',
        `TMPDIR=${sessionFolder(run!, t.deps.scratch)}`,
        '--env',
        'CREWMILL_UNATTENDED=1',
        '--json',
        promptFor('backend-a', t.program, undefined, true, false, {
          issue: '790',
        }) + instruction,
      ]);
      expect(archive).toEqual(['paseo', 'archive', OLD]);
      const prompt = run.at(-1)!;
      expect(prompt).toContain('stopped at its usage limit');
      // The new session continues the same task (issue 3501).
      expect(prompt).toContain(
        'Your task is issue #790, and its claim is yours now: continue it. Do not run `crewmill-task next`.',
      );
      expect(prompt).toContain('Read AGENTS.md at the root of your checkout');

      expect(prompt).toContain(`${t.program}/handover/backend-a.md`);
      expect(prompt).not.toContain('half done');
      expect(t.out.join('\n')).toContain(
        `due: backend-a (3c7d9fd3): stuck at its usage limit until ${hours(3).toISOString()}: replaced from its handover on codex/gpt-6.2-sol`,
      );
      // Its task goes on in the new session, under its claim.
      expect(current(t.paths).subjects['issue:790'].fields).toMatchObject({
        claimed_by: 'backend-a:aaaaaaaa',
      });
    });

    test("its successor is told to adopt another role's open pull request for the issue, not open a second (issue 505)", () => {
      const claim = [
        { subject: 'issue:790', state: 'open', by: 'collector:backlog' },
        {
          subject: 'issue:790',
          by: 'backend-a:3c7d9fd3',
          fields: {
            claimed_by: 'backend-a:3c7d9fd3',
            claim_until: '2026-12-01T21:00:00Z',
          },
        },
      ];
      const pull = (owner_role: string) => ({
        subject: 'pr:872',
        state: 'draft',
        by: 'collector:github',
        fields: {
          owner: 'c67ae972-1111-2222-3333-444444444444',
          owner_role,
          refs: ['issue:790'],
          branch: `${owner_role}/issue-790-20261201-1200`,
        },
      });
      const prompt = (events: Options['events']) => {
        const t = stuck({ events });
        expect(recycle(t.deps, t.state)).toBe('done');
        return mutating(t.calls)[0]!.at(-1)!;
      };
      expect(prompt([...claim, pull('realtime')])).toContain(
        'Issue #790 already has an open pull request, #872, owned by a session of another builder role. Do not open a second pull request for it. Run `crewmill-task adopt pr:872` first',
      );
      // Its own slot's pull request is its own work, not a second one.
      expect(prompt([...claim, pull('backend-a')])).not.toContain(
        'Do not open a second pull request',
      );
    });

    test.each([
      ['an hour away', 60],
      ['50 minutes away', 50],
      ['already past', -10],
    ])(
      'with its reset %s, it is left for the watch to resume',
      (_, minutes) => {
        const t = stuck({}, new Date(Date.parse(NOW) + minutes * 60_000));
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(mutating(t.calls)).toEqual([]);
        expect(t.out.join('\n')).toContain('the watch job resumes it');
      },
    );

    test.each(['running', 'idle'])(
      'a %s session is never moved to another provider, whatever its record says',
      (status) => {
        const t = stuck({ status });
        recycle(t.deps, t.state);
        // Judged as any slot session is (task-runner.ts): the limit is not looked at.
        expect(t.calls.filter((call) => call[1] === 'run')).toEqual([]);
        expect(t.out.join('\n')).toContain('backend-a (3c7d9fd3)');
        expect(t.out.join('\n')).not.toMatch(/usage limit|in error/);
      },
    );

    describe('on an Antigravity account at a known limit, whose own error text cannot be read', () => {
      const claimed = [
        { subject: 'issue:790', state: 'open', by: 'collector:backlog' },
        {
          subject: 'issue:790',
          by: 'backend-a:3c7d9fd3',
          fields: {
            claimed_by: 'backend-a:3c7d9fd3',
            claim_until: '2026-12-01T21:00:00Z',
          },
        },
      ];
      const gemini = (status: string) => {
        const t = setup({
          role: 'backend-a',
          status,
          provider: 'antigravity/gemini-4-neon',
          mode: 'full-access',
          handover: plain,
          events: claimed,
        });
        t.deps.routes = { ...ONE_ENTRY, 'backend-a': [GEMINI, CODEX] };
        t.deps.limit = () => null;
        t.deps.seenLimits = () => [
          { ...claudeOut()[0]!, account: 'antigravity-gemini' },
        ];
        return t;
      };
      const replaced = (t: ReturnType<typeof gemini>) => {
        const [run, archive] = mutating(t.calls);
        expect(run).toContain('codex/gpt-6.2-sol');
        expect(archive).toEqual(['paseo', 'archive', OLD]);
        expect(t.out.join('\n')).toContain(
          `due: backend-a (3c7d9fd3): stuck at its usage limit until ${hours(3).toISOString()}: replaced from its handover on codex/gpt-6.2-sol`,
        );
        expect(current(t.paths).subjects['issue:790'].fields).toMatchObject({
          claimed_by: 'backend-a:aaaaaaaa',
        });
      };

      test('an idle session is replaced from its handover', () => {
        const t = gemini('idle');
        expect(recycle(t.deps, t.state)).toBe('done');
        replaced(t);
      });

      test('a closed builder holding its claim is replaced, not left asleep there', () => {
        const t = gemini('closed');
        expect(recycle(t.deps, t.state)).toBe('done');
        replaced(t);
        expect(t.out.join('\n')).not.toContain('asleep');
      });

      const reading = (window: string, usedPct: number) =>
        JSON.stringify({
          readings: [
            {
              account: 'antigravity-gemini',
              window,
              usedPct,
              observedAt: new Date(NOW).toISOString(),
              resetsAt: hours(3).toISOString(),
            },
          ],
        });

      test("a reading at 100% current use, the router's rule, is a known limit with no error seen", () => {
        const t = gemini('idle');
        t.deps.seenLimits = () => [];
        writeFileSync(
          join(t.paths.root, 'subscription-usage.json'),
          reading('weekly', 100),
        );
        expect(recycle(t.deps, t.state)).toBe('done');
        replaced(t);
      });

      test.each([
        ['5-hour', 86],
        ['weekly', 99],
      ])(
        'a %s reading of %i%%, which the router still starts on, leaves the session alone',
        (window, pct) => {
          const t = gemini('idle');
          t.deps.seenLimits = () => [];
          writeFileSync(
            join(t.paths.root, 'subscription-usage.json'),
            reading(window, pct),
          );
          recycle(t.deps, t.state);
          expect(t.calls.filter((call) => call[1] === 'run')).toEqual([]);
        },
      );

      test('with its account below the limit, an idle session stays', () => {
        const t = gemini('idle');
        t.deps.seenLimits = () => [];
        recycle(t.deps, t.state);
        expect(t.calls.filter((call) => call[1] === 'run')).toEqual([]);
      });

      test.each(['running', 'closed'])(
        'one whose state changes to %s before the start is left alone',
        (later) => {
          const t = setup({
            role: 'backend-a',
            status: 'idle',
            laterStatus: later,
            provider: 'antigravity/gemini-4-neon',
            mode: 'full-access',
            handover: plain,
            events: claimed,
          });
          t.deps.routes = { ...ONE_ENTRY, 'backend-a': [GEMINI, CODEX] };
          t.deps.limit = () => null;
          t.deps.seenLimits = () => [
            { ...claudeOut()[0]!, account: 'antigravity-gemini' },
          ];
          recycle(t.deps, t.state);
          expect(t.calls.filter((call) => call[1] === 'run')).toEqual([]);
          expect(mutating(t.calls)).toEqual([]);
          if (later === 'closed')
            expect(t.out.join('\n')).toContain('it is no longer idle');
        },
      );
    });

    test('one that is woken before the start is left alone', () => {
      const t = stuck({ laterStatus: 'idle' });
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out.join('\n')).toContain('it is no longer in error');
    });

    test('an error that is no usage limit, on an account with room, is no reason', () => {
      const t = stuck();
      t.deps.limit = () => null;
      // A limited account makes any error a reason (the test after the cap one).
      t.deps.seenLimits = () => [];
      recycle(t.deps, t.state);
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out.join('\n')).toContain('status is error');
    });

    test('with a one-entry list it stays where it is: there is no other entry', () => {
      const t = stuck({}, hours(5), ONE_ENTRY);
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out.join('\n')).toContain(
        'its role has no other entry to move to',
      );
    });

    test('with no other entry with room it stays where it is', () => {
      const t = stuck();
      t.deps.seenLimits = () => [
        ...claudeOut(),
        { ...claudeOut()[0]!, account: 'codex' },
      ];
      recycle(t.deps, t.state);
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out.join('\n')).toContain('no other entry of its role has room');
    });

    test('a dry pass only says what it would run', () => {
      const t = stuck({ mode_: 'dry' });
      expect(recycle(t.deps, t.state)).toBe('dry');
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out.join('\n')).toContain('--provider codex/gpt-6.2-sol');
    });

    test('the security seat is never routed to Codex: the next entry with room after it', () => {
      const t = setup({
        handover: null,
        others: [{ id: G, role: 'security', status: 'error' }],
      });
      writeFileSync(
        join(t.paths.root, 'roster.md'),
        [
          '## Roster',
          '| Role | Agent ID | Model |',
          '| --- | --- | --- |',
          `| Lead | ${LEAD} | Claude |`,
          `| G6 security reviewer | ${G} | Claude Opus 5.6 |`,
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(t.paths.root, 'handover', 'g6.md'),
        'Reviewing pr:3400 at head abc.\n',
      );
      t.deps.routes = { ...ONE_ENTRY, security: [OPUS, CODEX, GEMINI] };
      t.deps.limit = (id) => (id === G ? hours(4) : null);
      t.deps.seenLimits = claudeOut;
      expect(recycle(t.deps, t.state)).toBe('done');
      const [run, archive] = mutating(t.calls);
      expect(run!.slice(5, 11)).toEqual([
        '--provider',
        'antigravity/gemini-4-neon',
        '--thinking',
        'high',
        '--mode',
        'full-access',
      ]);
      expect(run).toContain('FACTORY_AGENT_ROLE=g6');
      expect(run!.at(-1)).toBe(
        promptFor('security', t.paths.root, 'g6.md', true) + instruction,
      );
      expect(run!.at(-1)).not.toContain('RECYCLE-OK');
      expect(archive).toEqual(['paseo', 'archive', G]);
      // The lead is sent the row with what the new seat runs on.
      const send = t.calls.find((call) => call[1] === 'send')!;
      expect(send[3]).toContain(
        `g6 successor (Antigravity gemini-4-neon), then run crewmill seat assign g6 ${NEW}. The roster still names ${G}.`,
      );
    });

    test('a security list of Codex alone leaves the seat where it is', () => {
      const t = setup({
        handover: null,
        others: [{ id: G, role: 'security', status: 'error' }],
      });
      writeFileSync(join(t.paths.root, 'handover', 'g6.md'), 'Reviewing.\n');
      t.deps.routes = { ...ONE_ENTRY, security: [OPUS, CODEX] };
      t.deps.limit = (id) => (id === G ? hours(4) : null);
      t.deps.seenLimits = claudeOut;
      recycle(t.deps, t.state);
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out.join('\n')).toContain(
        'its role has no other entry to move to',
      );
    });
  });

  describe("the real table: the owner's Claude-first order (2026-12-16)", () => {
    const SOL = CODEX;
    const NEON = GEMINI;
    const ANTIGRAVITY_OPUS: Entry = { ...NEON, model: 'claude-opus-5-5' };
    const BUILDER_ORDER = [OPUS, SONNET, SOL, NEON];

    test("each role's entries, in the owner's order", () => {
      expect(ROUTES).toEqual({
        lead: [ANTIGRAVITY_OPUS, OPUS, ASTRA, NEON],
        reviewer: [OPUS, ANTIGRAVITY_OPUS, NEON, ASTRA],
        security: [OPUS, ANTIGRAVITY_OPUS, NEON],
        ...Object.fromEntries(SEATS.map(({ role }) => [role, BUILDER_ORDER])),
      });
      // A second session has no row: it runs on its seat's (entriesOf).
      const routed = [
        'lead',
        ...Object.keys(STANDING),
        ...SEATS.map(({ role }) => role),
      ];
      expect(Object.keys(ROUTES).sort()).toEqual(routed.sort());
      for (const role of routed)
        expect(ROUTES[role]!.length).toBeGreaterThan(0);
    });

    test('G6 has no Codex entry: Claude Opus, then Antigravity Opus, then Gemini Neon', () => {
      expect(
        ROUTES.security!.map((entry) => `${entry.provider}/${entry.model}`),
      ).toEqual([
        'claude/claude-opus-5-6',
        'antigravity/claude-opus-5-5',
        'antigravity/gemini-4-neon',
      ]);
    });

    test("the modes an old session may be in are each provider's mode in the table", () => {
      expect(ALLOWED_MODES).toEqual({
        antigravity: ['full-access'],
        claude: ['auto'],
        codex: ['auto-review'],
      });
    });

    // Each role: the entry with nothing limited, and with that entry's account
    // limited. A builder's Opus and Sonnet share the Claude account, so with it
    // limited a builder moves past both to Codex Sol.
    test.each([
      ...BUILDERS.map((role) => [role, OPUS, SOL] as const),
      ['reviewer', OPUS, ANTIGRAVITY_OPUS] as const,
      ['security', OPUS, ANTIGRAVITY_OPUS] as const,
    ])(
      '%s: the paseo run arguments with nothing limited and with the first account limited',
      (role, free, next) => {
        const args = (accounts: Accounts) => {
          const entry = new Router({
            routes: ROUTES,
            accounts,
            usage: [],
            history: [],
            now: new Date(NOW),
          }).route(role)?.entry;
          ok(entry);
          return runArgs(
            role,
            '/p',
            'SHOP seat',
            undefined,
            NEW_WORKSPACE,
            '/scratch',
            entry,
          );
        };
        const want = (entry: Entry) =>
          argsFor(
            entry,
            role,
            '/p',
            'SHOP seat',
            undefined,
            NEW_WORKSPACE,
            '/scratch',
          );
        expect(args({})).toEqual(want(free));
        expect(
          args(limitedAccount(accountOf(free.provider, free.model))),
        ).toEqual(want(next));
      },
    );

    /** What a session of the job's own table is started on, with these accounts limited. */
    const limits =
      (...accounts: string[]) =>
      () =>
        accounts.map((account) => ({ ...claudeOut()[0]!, account }));
    const started = (t: ReturnType<typeof setup>) =>
      t.calls.find((call) => call[1] === 'run')!.slice(5, 11);

    const G5 = { label: 'reviewer', title: 'G5 reviewer', file: 'g5.md' };
    const G6 = {
      label: 'security',
      title: 'G6 security reviewer',
      file: 'g6.md',
    };
    const onOpus = { entry: OPUS, model: 'Claude Opus 5.6' };
    const onAntigravityOpus = {
      entry: ANTIGRAVITY_OPUS,
      model: 'Antigravity Opus 5.5',
    };
    const onNeon = { entry: NEON, model: 'Antigravity gemini-4-neon' };
    test.each([
      { gate: 'G5', ...G5, limited: 'nothing', out: [], ...onOpus },
      {
        gate: 'G5',
        ...G5,
        limited: 'Antigravity Claude',
        out: ['antigravity-claude'],
        ...onOpus,
      },
      {
        gate: 'G5',
        ...G5,
        limited: 'Claude',
        out: ['claude'],
        ...onAntigravityOpus,
      },
      // The Antigravity Gemini account has room while Antigravity Claude has none.
      {
        gate: 'G5',
        ...G5,
        limited: 'Claude and Antigravity Claude',
        out: ['antigravity-claude', 'claude'],
        ...onNeon,
      },
      { gate: 'G6', ...G6, limited: 'nothing', out: [], ...onOpus },
      {
        gate: 'G6',
        ...G6,
        limited: 'Claude',
        out: ['claude'],
        ...onAntigravityOpus,
      },
      // Every account limited: the first entry, never Codex for G6.
      {
        gate: 'G6',
        ...G6,
        limited: 'every account',
        out: ['antigravity-claude', 'antigravity-gemini', 'claude', 'codex'],
        ...onOpus,
      },
    ])(
      '$gate that handed over, with $limited limited, starts on $model and the lead is sent its row naming it',
      ({ label, title, file, out, entry, model }) => {
        const t = setup({
          role: 'auditor',
          handover: null,
          others: [{ id: G, role: label }],
        });
        delete t.deps.routes;
        t.deps.seenLimits = limits(...out);
        writeFileSync(
          join(t.paths.root, 'roster.md'),
          [
            '## Roster',
            '| Role | Agent ID | Model |',
            '| --- | --- | --- |',
            `| Lead | ${LEAD} | Claude |`,
            `| ${title} | ${G} | Claude Opus 5.6 |`,
            '',
          ].join('\n'),
        );
        writeFileSync(
          join(t.paths.root, 'handover', file),
          'RECYCLE-OK review-queue 2026-12-01T20:10Z\n',
        );
        expect(recycle(t.deps, t.state)).toBe('done');
        expect(started(t)).toEqual([
          '--provider',
          `${entry.provider}/${entry.model}`,
          '--thinking',
          'high',
          '--mode',
          entry.mode,
        ]);
        const send = t.calls.find((call) => call[1] === 'send')!;
        expect(send[2]).toBe(LEAD);
        const role = label === 'reviewer' ? 'g5' : 'g6';
        expect(send[3]).toContain(
          `${role} successor (${model}), then run crewmill seat assign ${role} ${NEW}. The roster still names ${G}.`,
        );
      },
    );

    test('at the cap, a builder stuck at its usage limit is replaced on Codex Sol', () => {
      const t = setup({
        role: 'backend-a',
        status: 'error',
        task: '790',
        provider: 'claude/claude-opus-5-6',
        mode: 'auto',
        handover: 'Working on issue:790: the tests are half done.\n',
        others: [
          {
            id: 'bbbbbbbb-1111-4222-8333-444444444444',
            role: 'frontend-a',
            status: 'running',
            task: '791',
          },
          {
            id: 'cccccccc-1111-4222-8333-444444444444',
            role: 'platform',
            status: 'running',
            task: '792',
          },
        ],
      });
      delete t.deps.routes;
      t.deps.limit = (id) => (id === OLD ? hours(3) : null);
      t.deps.seenLimits = limits('claude');
      expect(recycle(t.deps, t.state)).toBe('done');
      // Sonnet shares the stuck session's Claude account, so it is passed over.
      expect(started(t)).toEqual([
        '--provider',
        'codex/gpt-6.2-sol',
        '--thinking',
        'high',
        '--mode',
        'auto-review',
      ]);
      expect(mutating(t.calls)[0]).toContain('task=790');
      expect(mutating(t.calls)[1]).toEqual(['paseo', 'archive', OLD]);
    });

    // 2026-12-12: the Codex subscription ended and six builders stopped with
    // "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT
    // account", which reads as no usage limit, so they held every slot. The
    // builders now start on Claude, so the same holds for its account.
    test('a builder in error on an account marked limited is replaced even when its error is no usage limit', () => {
      const t = setup({
        role: 'backend-a',
        status: 'error',
        task: '790',
        provider: 'claude/claude-opus-5-6',
        mode: 'auto',
        handover: 'Working on issue:790: the tests are half done.\n',
      });
      delete t.deps.routes;
      t.deps.limit = () => null;
      t.deps.seenLimits = limits('claude');
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(started(t)).toEqual([
        '--provider',
        'codex/gpt-6.2-sol',
        '--thinking',
        'high',
        '--mode',
        'auto-review',
      ]);
      expect(mutating(t.calls)[0]).toContain('task=790');
      expect(mutating(t.calls)[1]).toEqual(['paseo', 'archive', OLD]);
    });

    test('a builder in error on an ended subscription is replaced before capacity.json marks it', () => {
      const t = setup({
        role: 'backend-a',
        status: 'error',
        task: '790',
        provider: 'claude/claude-opus-5-6',
        mode: 'auto',
        handover: 'Working on issue:790: the tests are half done.\n',
      });
      delete t.deps.routes;
      t.deps.limit = () => null;
      const policy = USAGE_POLICY as {
        accounts?: Record<string, { endsAt?: string }>;
      };
      policy.accounts = { claude: { endsAt: '2026-12-01T20:00:00Z' } };
      try {
        expect(recycle(t.deps, t.state)).toBe('done');
      } finally {
        policy.accounts = undefined;
      }
      expect(started(t)).toEqual([
        '--provider',
        'codex/gpt-6.2-sol',
        '--thinking',
        'high',
        '--mode',
        'auto-review',
      ]);
    });

    test('a limited Antigravity Claude session can be replaced on the Gemini account', () => {
      const thirdParty = { ...NEON, model: 'claude-opus-5-5' };
      const t = setup({
        role: 'backend-a',
        status: 'error',
        provider: 'antigravity/claude-opus-5-5',
        mode: 'full-access',
        handover: 'Working on issue:790: the tests are half done.\n',
      });
      t.deps.routes = { 'backend-a': [thirdParty, NEON] };
      // The stopped account can be known before capacity.json has a limit for it.
      t.deps.limit = (id) => (id === OLD ? hours(3) : null);
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(started(t)).toEqual([
        '--provider',
        'antigravity/gemini-4-neon',
        '--thinking',
        'high',
        '--mode',
        'full-access',
      ]);
    });

    test('a working session is never moved by the order, its account limited or not', () => {
      for (const seenLimits of [undefined, limits('claude')]) {
        const t = setup({
          role: 'backend-a',
          status: 'running',
          provider: 'claude/claude-opus-5-5',
        });
        delete t.deps.routes;
        t.deps.seenLimits = seenLimits;
        t.deps.limit = (id) => (id === OLD ? hours(3) : null);
        recycle(t.deps, t.state);
        expect(mutating(t.calls)).toEqual([]);
        expect(t.out).toContain(
          'working: backend-a (3c7d9fd3): status is running',
        );
      }
    });
  });

  describe('reviving a closed team session holding work (issue 2697)', () => {
    const midTask = 'Working on issue 2656, PR #2660 waiting to queue.\n';
    const openIssueClaim = [
      { subject: 'issue:2656', state: 'open', by: 'collector:backlog' },
      {
        subject: 'issue:2656',
        by: 'backend-a:3c7d9fd3',
        fields: {
          claimed_by: 'backend-a:3c7d9fd3',
          claim_until: '2026-12-01T23:00:00Z',
        },
      },
    ];

    /** The Paseo collector's record of a roster session it saw closed. */
    const seenClosed = (role: string, since: string) => ({
      subject: `agent:${role}`,
      state: 'gone',
      by: 'collector:paseo',
      fields: { agent: OLD, status: 'closed', closed_since: since },
    });
    const pendingHeartbeat = {
      subject: 'agent:backend-a',
      state: 'gone',
      by: 'collector:paseo',
      fields: { agent: OLD, status: 'closed', heartbeats: 1 },
    };
    const newVerdict = {
      subject: 'pr:2660',
      state: 'approved',
      role: 'backend-a',
      by: 'collector:github',
      ts: '2026-12-01T20:20:00Z',
      fields: { g5Verdict: 'approve' },
    };

    describe("reviving a claimant the runtime daemon's restart closed (issue 267)", () => {
      /** The daemon's start: after the claimant's last activity at 19:00. */
      const STARTED = '2026-12-01T19:30:00.000Z';
      const status = (body: object): RunResult => ({
        code: 0,
        stdout: JSON.stringify(body),
        stderr: '',
      });
      const daemonStatus = status({ startedAt: STARTED, workerPid: 4242 });
      const claimant = (options: Options = {}) =>
        setup({
          role: 'backend-a',
          status: 'closed',
          handover: 'Working on issue 2656, no pull request yet.\n',
          updated: '2026-12-01T19:00:00Z',
          events: openIssueClaim,
          daemonStatus,
          ...options,
        });
      test.each([true, false])(
        'remote builder alert checks the closed desk before sending (archived %s)',
        (archived) => {
          const t = claimant({ status: 'idle' });
          const base = runtimeFor(t.deps.run, { root: t.paths.root });
          const delivered: boolean[] = [];
          const sent: string[] = [];
          t.deps.runtime = {
            ...base,
            list: (options) =>
              base.list(options).map((one) => {
                if (one.id === OLD) return { ...one, host: 'remote' };
                if (one.id === LEAD)
                  return { ...one, status: 'closed' as const };
                return one;
              }),
            inspect: (id) => ({ ...base.inspect(OLD), id, archived }),
            checkBuilder: (_, issue, notify) => {
              delivered.push(notify('Check builder on issue ' + issue));
            },
            send: (id) => {
              sent.push(id);
              return { delivered: true };
            },
          };
          recycle(t.deps, t.state);
          expect(delivered).toEqual([!archived]);
          expect(sent).toEqual(archived ? [] : [LEAD]);
        },
      );
      test.each(['unavailable', 'failed send'])(
        'a stale provider action leaves the book while a due incident waits (%s)',
        (failure) => {
          const t = claimant();
          const base = runtimeFor(t.deps.run, { root: t.paths.root });
          const at = Date.parse(NOW) - 60000;
          const incident = {
            kind: 'provider-exit' as const,
            at,
            agents: [OLD, NEW],
          };
          const sent: string[] = [];
          let ready = false;
          const runtime = {
            ...base,
            logs: (id: string) => ({ sessionId: id, raw: '', messages: [] }),
            resume: () => ({ delivered: true }),
            send: (_: string, line: string) => {
              if (ready) sent.push(line);
              return { delivered: ready };
            },
          };
          recoverExit(
            t.paths,
            runtime,
            OLD,
            'backend-a',
            { code: 143, at },
            'continue',
            t.deps.out,
            OLD,
          );
          queueLeadNote(t.paths, { kind: 'provider-exit', at, agents: [NEW] });
          queueLeadNote(t.paths, incident);
          const pass = () =>
            reportExits(
              t.paths,
              runtime,
              LEAD,
              new Date(NOW),
              t.deps.out,
              () => ready || failure === 'failed send',
              () => false,
            );
          pass();
          expect(Object.values(readBook(t.paths).pending)).toEqual([incident]);
          pass();
          expect(
            t.out.filter((line) => line.includes('Dropped provider action')),
          ).toHaveLength(1);
          ready = true;
          pass();
          pass();
          expect(sent).toHaveLength(1);
          expect(sent[0]).toContain('INCIDENT:');
          expect(readBook(t.paths).pending).toEqual({});
        },
      );
      test('late review and builder receipts join the same closed minute across separate passes', () => {
        const t = claimant();
        const base = runtimeFor(t.deps.run, { root: t.paths.root });
        const sent: string[] = [];
        const runtime: typeof base = {
          ...base,
          logs: (id) => ({ sessionId: id, raw: '', messages: [] }),
          resume: () => ({ delivered: true }),
          send: (_, line) => {
            sent.push(line);
            return { delivered: true };
          },
        };
        // An outage can predate the first recycle pass by more than a day.
        const at = Date.parse(NOW) - 2 * 86400000;
        const observe = (id: string, role: string) =>
          recoverExit(
            t.paths,
            runtime,
            id,
            role,
            { code: 143, at },
            'continue',
            t.deps.out,
            id,
          );
        const pass = (ready: boolean) =>
          reportExits(
            t.paths,
            runtime,
            LEAD,
            new Date(NOW),
            t.deps.out,
            () => ready,
            () => false,
          );
        observe(OLD, 'backend-a');
        pass(true);
        expect(sent).toEqual([]);
        observe(NEW, 'g5');
        pass(false);
        expect(Object.values(readBook(t.paths).pending)).toEqual([
          { kind: 'provider-exit', at, agents: [OLD, NEW] },
        ]);
        const third = 'bbbbbbbb-1111-4222-8333-444444444444';
        const fourth = 'cccccccc-1111-4222-8333-444444444444';
        observe(third, 'g6');
        observe(fourth, 'backend-b');
        pass(false);
        expect(Object.values(readBook(t.paths).pending)).toEqual([
          { kind: 'provider-exit', at, agents: [OLD, NEW, third, fourth] },
        ]);
        pass(true);
        pass(true);
        // A new capped pass cannot turn an acknowledged minute into a
        // second delivery, even if it sees a different pair.
        observe('dddddddd-1111-4222-8333-444444444444', 'g5');
        observe('eeeeeeee-1111-4222-8333-444444444444', 'g6');
        pass(true);
        expect(sent).toHaveLength(1);
        for (const id of [OLD, NEW, third, fourth])
          expect(sent[0]).toContain(id.slice(0, 8));
      });
      test('a stale review expires and a failed verdict counts only once the gate accepts it', () => {
        const failed = {
          id: OLD,
          agent: OLD,
          repo: PRODUCT_REPO,
          number: 12,
          head: 'a'.repeat(40),
          reviewer: 'g6',
          proofPlan: false,
          requestedAt: NOW,
          status: 'failed',
          attempts: 1,
        } as const;
        expect(reviewExitOpen([{ ...failed, status: 'stale' }], OLD, OLD)).toBe(
          false,
        );
        const replacement = { ...failed, id: NEW, agent: NEW };
        const pending = (
          row: typeof replacement & {
            verdict: { word: 'APPROVE' | 'CHANGES'; id?: number };
          },
        ) => reviewExitOpen([failed, row], OLD, OLD);
        expect(pending({ ...replacement, verdict: { word: 'CHANGES' } })).toBe(
          true,
        );
        expect(
          pending({ ...replacement, verdict: { word: 'APPROVE', id: 21 } }),
        ).toBe(true);
        expect(
          pending({ ...replacement, verdict: { word: 'CHANGES', id: 22 } }),
        ).toBe(false);
      });
      test('retired reviews wait through a stopped desk and a refused send until delivery or a replacement verdict', () => {
        const t = claimant({ status: 'idle' });
        const home = join(t.paths.root, 'paseo');
        const dir = join(home, 'agents', 'project');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, LEAD + '.json'), '{}');
        vi.stubEnv('PASEO_HOME', home);
        try {
          const base = runtimeFor(t.deps.run, { root: t.paths.root });
          const desk = {
            id: LEAD,
            status: 'idle' as const,
            labels: { team: PROJECT_CONFIG.team, role: 'lead' },
          };
          const sends: string[] = [];
          vi.stubEnv('PASEO_AGENT_ID', '');
          vi.stubEnv('CREWMILL_SESSION_ID', '');
          vi.stubEnv('FACTORY_PROJECT_ID', 'shop');
          const modes: Parameters<typeof base.send>[2][] = [];
          let ready = false;
          let listings = 0;
          let stopAfterListing = false;
          const runtime: typeof base = {
            ...base,
            list: () => {
              listings++;
              if (stopAfterListing) {
                saveSeatState(t.paths.root, [
                  {
                    role: 'lead',
                    action: 'stop',
                    at: new Date(NOW).toISOString(),
                    reason: 'operator pause',
                  },
                ]);
                stopAfterListing = false;
              }
              return [
                desk,
                {
                  ...desk,
                  id: OLD,
                  labels: { team: PROJECT_CONFIG.team, role: 'backend-a' },
                },
              ];
            },
            logs: (id: string) => ({ sessionId: id, raw: '', messages: [] }),
            resume: () => ({ delivered: true }),
            send: (_id, text, behavior) => {
              modes.push(behavior);
              sends.push(text);
              return { delivered: ready };
            },
          };
          t.deps.runtime = runtime;
          const rows = [NEW, OLD].map((agent, index) => ({
            id: agent,
            agent,
            repo: FACTORY.repo,
            number: 12 + index,
            head: 'a'.repeat(40),
            reviewer: 'g5',
            proofPlan: false,
            requestedAt: NOW,
            status: 'failed',
            attempts: 1,
            archivedAt: NOW,
          }));
          writeFileSync(
            join(t.paths.root, 'review-sessions-archive.jsonl'),
            rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
          );
          for (const [index, row] of rows.entries()) {
            for (const attempt of [1, 2, 3]) {
              recoverExit(
                t.paths,
                runtime,
                row.agent,
                'g5',
                {
                  code: 143,
                  at: Date.parse(NOW) - 120000 * (index + 1) + attempt,
                },
                'continue',
                t.deps.out,
                row.id,
              );
            }
          }

          const tick = () => recycle(t.deps, current(t.paths));
          writeFileSync(
            join(dir, LEAD + '.json'),
            JSON.stringify({ stopReason: 'operator' }),
          );
          tick();
          expect(sends).toEqual([]);
          expect(listings).toBe(2);
          expect(
            Object.keys(readBook(t.paths).pending),
            t.out.join(' '),
          ).toHaveLength(2);
          writeFileSync(join(dir, LEAD + '.json'), '{}');
          // The example reserves the lead. Model a desk with a stoppable
          // role label while exercising the real seat-state reader.
          const label = Object.getOwnPropertyDescriptor(ROLE_LABEL, 'lead')!;
          try {
            Object.defineProperty(ROLE_LABEL, 'lead', {
              ...label,
              value: 'lead',
            });
            stopAfterListing = true;
            tick();
            expect(stopAfterListing).toBe(false);
            expect(sends).toEqual([]);
            expect(Object.keys(readBook(t.paths).pending)).toHaveLength(2);
          } finally {
            Object.defineProperty(ROLE_LABEL, 'lead', label);
            saveSeatState(t.paths.root, []);
          }
          const beforeRefusal = listings;
          tick();
          expect(sends).toHaveLength(1);
          expect(listings - beforeRefusal).toBe(2);
          expect(
            Object.keys(readBook(t.paths).pending),
            t.out.join(' '),
          ).toHaveLength(2);
          writeFileSync(
            join(t.paths.root, 'review-sessions.json'),
            JSON.stringify([
              {
                ...rows[1],
                id: LEAD,
                agent: LEAD,
                status: 'finished',
                verdict: { word: 'APPROVE' },
              },
            ]),
          );
          expect(sends[0]).toMatch(/^\[shop\] ACTION:/);
          expect(modes).toEqual(['steer']);
          vi.stubEnv('PASEO_AGENT_ID', OLD);
          ready = true;
          tick();
          tick();
          expect(modes).toEqual(['steer', 'queue']);
          expect(sends).toHaveLength(2);
          expect(sends[1]).toContain(NEW.slice(0, 8));
          expect(readBook(t.paths).pending).toEqual({});
        } finally {
          vi.unstubAllEnvs();
        }
      });
      test('a lost builder and desk resume with live peers and keep ordinary agent-error handling at the cap', async () => {
        const t = claimant({
          status: 'error',
          events: [
            ...openIssueClaim,
            ...[
              { role: 'backend-a', id: OLD },
              { role: 'lead', id: LEAD },
            ].map(({ role, id }) => ({
              subject: 'agent:' + role,
              state: 'idle',
              by: 'collector:paseo',
              fields: { agent: id, status: 'error' },
            })),
          ],
        });
        const home = join(t.paths.root, 'paseo');
        const dir = join(home, 'agents', 'project');
        mkdirSync(dir, { recursive: true });
        vi.stubEnv('PASEO_HOME', home);
        try {
          const base = runtimeFor(t.deps.run, { root: t.paths.root });
          const updatedAt = '2026-12-01T20:29:10Z';
          const clock = t.deps.now;
          t.deps.now = () => new Date(updatedAt);
          const agents = [
            { id: OLD, role: 'backend-a' },
            { id: LEAD, role: 'lead' },
          ].map(({ id, role }) => ({
            id,
            status: 'error',
            updatedAt,
            provider: `${SONNET.provider}/${SONNET.model}`,
            labels: { team: TASK_PROJECT.team, role },
          }));
          for (const agent of agents)
            writeFileSync(
              join(dir, agent.id + '.json'),
              JSON.stringify({
                lastError: 'process exited with code 143',
                attentionTimestamp: updatedAt,
              }),
            );
          const sent: string[] = [];
          const incidents: string[] = [];
          vi.stubEnv('FACTORY_PROJECT_ID', 'shop');
          vi.stubEnv('PASEO_AGENT_ID', '');
          vi.stubEnv('CREWMILL_SESSION_ID', '');
          const desk = agents.find((one) => one.id === LEAD)!;
          let archived = false;
          let unreadable = false;
          const notices: string[] = [];
          let task = 'task';
          let pending = false;
          let moved = true;
          t.deps.runtime = {
            ...base,
            list: () => agents,
            logs: (id) => ({
              sessionId: id,
              raw: '',
              messages: [
                {
                  id: id === LEAD ? 'desk-task' : task,
                  text: 'continue work',
                  type:
                    id === LEAD && !pending
                      ? 'assistant_message'
                      : 'user_message',
                },
                ...notices.map((text, index) => ({
                  id: 'notice-' + index,
                  text,
                  type: 'user_message' as const,
                })),
              ],
            }),
            inspect: (id) => {
              if (id === LEAD && unreadable)
                throw new Error('inspect unavailable');
              return {
                ...base.inspect(OLD),
                id,
                status: 'error',
                updatedAt,
                archived: id === LEAD && archived,
                mode: SONNET.mode,
                cwd:
                  id === LEAD
                    ? t.deps.checkout
                    : moved
                      ? home
                      : join(t.program, 'shop-backend'),
              };
            },
            resume: (id, prompt) => {
              expect(prompt).toContain('provider process exit');
              expect(
                existsSync(join(t.paths.root, 'provider-exits.json.lock')),
              ).toBe(false);
              sent.push(id);
              return { delivered: true };
            },
            send: (id, text, behavior) => {
              expect(id).toBe(LEAD);
              expect(behavior).toBe('steer');
              expect(text).toMatch(/^\[shop\] (INCIDENT|ACTION):/);
              incidents.push(text);
              return { delivered: true };
            },
          };
          recycle(t.deps, t.state);
          expect(sent).toEqual([]);
          moved = false;
          pending = true;
          recycle(t.deps, current(t.paths));
          expect(sent, t.out.join('\n')).toEqual([OLD, LEAD]);
          expect(incidents).toEqual([]);
          t.deps.now = clock;
          const tick = () => recycle(t.deps, current(t.paths));
          const waiting = () =>
            Object.keys(readBook(t.paths).pending).filter(
              (key) => key.startsWith('incident:') || key.startsWith('exit:'),
            );
          // The same minute closes while the lead still has a provider error.
          tick();
          tick();
          expect(incidents).toEqual([]);
          expect(waiting()).toHaveLength(1);
          desk.status = 'closed';
          const leadFile = join(dir, LEAD + '.json');
          writeFileSync(leadFile, '{}');
          archived = true;
          tick();
          expect(incidents).toEqual([]);
          expect(waiting()).toHaveLength(1);
          archived = false;
          unreadable = true;
          tick();
          expect(incidents).toEqual([]);
          expect(waiting()).toHaveLength(1);
          unreadable = false;
          agents.push({ ...desk, id: NEW, status: 'idle' });
          tick();
          expect(incidents).toEqual([]);
          expect(waiting()).toHaveLength(1);
          agents.pop();
          // Even an idle desk can have a recorded operator stop.
          desk.status = 'idle';
          writeFileSync(leadFile, JSON.stringify({ stopReason: 'operator' }));
          tick();
          expect(incidents).toHaveLength(0);
          expect(waiting()).toHaveLength(1);
          writeFileSync(leadFile, JSON.stringify({ stoppedByUser: true }));
          tick();
          expect(incidents).toHaveLength(0);
          expect(waiting()).toHaveLength(1);
          unlinkSync(leadFile);
          tick();
          expect(incidents).toHaveLength(0);
          expect(waiting()).toHaveLength(1);
          writeFileSync(leadFile, '{');
          tick();
          expect(incidents).toHaveLength(0);
          expect(waiting()).toHaveLength(1);
          writeFileSync(leadFile, '{}');
          desk.status = 'closed';
          agents[0]!.status = 'running';
          tick();
          tick();
          expect(waiting()).toEqual([]);
          expect(sent).toHaveLength(2);
          expect(incidents).toHaveLength(1);
          expect(incidents[0]).toContain(OLD.slice(0, 8));
          expect(incidents[0]).toContain(LEAD.slice(0, 8));
          expect(incidents[0]).toContain('backend-a');
          expect(incidents[0]).toContain('lead');
          const loseBuilder = (seconds: number) => {
            const at = new Date(
              Date.parse(updatedAt) + seconds * 1000,
            ).toISOString();
            writeFileSync(
              join(dir, OLD + '.json'),
              JSON.stringify({
                lastError: 'process exited with code 137',
                attentionTimestamp: at,
              }),
            );
            recycle(t.deps, current(t.paths));
          };
          agents[0]!.status = 'error';
          desk.status = 'error';
          loseBuilder(1);
          loseBuilder(2);
          loseBuilder(2);
          expect(sent).toEqual([OLD, LEAD, OLD]);
          expect(waiting()).toHaveLength(1);
          desk.status = 'idle';
          tick();
          tick();
          expect(waiting()).toEqual([]);
          expect(
            incidents.filter((line) => line.startsWith('[shop] ACTION:')),
          ).toHaveLength(1);
          desk.status = 'error';
          loseBuilder(3);
          expect(
            t.out.filter(
              (line) =>
                line.includes(OLD.slice(0, 8)) &&
                line.includes('Gave up after two resumes'),
            ),
          ).toHaveLength(1);
          notices.push(
            ...incidents,
            ...incidents.map((line) => line.replace('[shop] ', '[peer] ')),
          );
          for (const second of [5, 6, 7, 8]) {
            writeFileSync(
              join(dir, LEAD + '.json'),
              JSON.stringify({
                lastError: 'process exited with code 143',
                attentionTimestamp: new Date(
                  Date.parse(updatedAt) + second * 1000,
                ).toISOString(),
              }),
            );
            tick();
          }
          expect(leadExitStatus(t.paths, clock()).join(' ')).toContain(
            LEAD.slice(0, 8),
          );
          expect(sent.filter((id) => id === LEAD)).toHaveLength(2);
          for (const [id, role] of [
            [OLD, 'backend-a'],
            [LEAD, 'lead'],
          ] as const) {
            const lines = t.out.filter(
              (line) =>
                line.includes(id.slice(0, 8)) &&
                line.includes('provider process exited with code'),
            );
            expect(
              lines.filter((line) => line.startsWith('resumed')),
            ).toHaveLength(2);
            expect(
              lines.filter((line) =>
                line.includes('Gave up after two resumes'),
              ),
            ).toHaveLength(1);
            expect(
              watchLines(current(t.paths), clock()).some((line) =>
                line.startsWith('ACTION agent-error agent:' + role + ' error '),
              ),
            ).toBe(true);
          }
          const failures = watchLines(current(t.paths), clock()).filter(
            (line) => line.startsWith('ACTION agent-error '),
          );
          const start = t.calls.length;
          notifyRoutes(failures, {
            run: t.deps.run,
            now: clock(),
            stateFile: join(t.paths.root, 'watch-notified.json'),
            jobFile: join(t.paths.root, 'watch-job.json'),
            roster: { lead: LEAD, backendA: OLD } as Parameters<
              typeof notifyRoutes
            >[1]['roster'],
            out: t.deps.out,
          });
          const delivered = t.calls
            .slice(start)
            .filter((one) => one[1] === 'send' && one[2] === LEAD);
          expect(delivered).toHaveLength(1);
          expect(delivered[0]?.join(' ')).toContain('INCIDENT');
          task = 'new assignment';
          loseBuilder(9);
          expect(sent).toEqual([OLD, LEAD, OLD, LEAD, OLD]);
          loseBuilder(10);
          loseBuilder(11);
          expect(waiting()).toHaveLength(1);
          const closed = current(t.paths);
          closed.subjects[openIssueClaim[0]!.subject]!.state = 'closed';
          desk.status = 'idle';
          recycle(t.deps, closed);
          expect(waiting()).toEqual([]);
          expect(incidents).toHaveLength(2);
          // An unload after exhausting both resumes must not restart the
          // failing provider through a new incident every minute.
          desk.status = 'closed';
          for (const minute of [1, 2]) {
            const at = Date.parse(updatedAt) + minute * 60000;
            for (const id of [NEW, 'cccccccc-1111-4222-8333-444444444444'])
              recoverExit(
                t.paths,
                t.deps.runtime,
                id,
                'backend-a',
                { code: 143, at },
                'continue',
                t.deps.out,
                id,
              );
            t.deps.now = () => new Date(at + 60000);
            tick();
            tick();
          }
          expect(incidents).toHaveLength(2);
          expect(waiting()).toHaveLength(2);
          writeFileSync(leadFile, '{}');
          tick();
          tick();
          expect(waiting()).toEqual([]);
          expect(incidents).toHaveLength(3);
          expect(incidents[2]?.match(/INCIDENT:/g)).toHaveLength(2);
        } finally {
          vi.unstubAllEnvs();
        }
      });
      test('a quiet restart resumes two interrupted builders and a review once across capped ticks', async () => {
        const { REVIEW_LABEL, REVIEW_ROLLOUT } =
          await import('../review-request.ts');
        const { REVIEW_ROLES, TASK_PROJECT } = await import('../project.ts');
        const second = 'bbbbbbbb-1111-4222-8333-444444444444';
        const waiting = 'cccccccc-1111-4222-8333-444444444444';
        const t = claimant({
          events: [
            ...openIssueClaim,
            {
              subject: 'issue:2657',
              state: 'open',
              by: 'collector:backlog',
            },
            {
              subject: 'issue:2657',
              by: 'backend-b:bbbbbbbb',
              fields: {
                claimed_by: 'backend-b:bbbbbbbb',
                claim_until: '2026-12-01T23:00:00Z',
              },
            },
            { subject: 'issue:2658', state: 'open', by: 'collector:backlog' },
            {
              subject: 'issue:2658',
              by: 'platform:cccccccc',
              fields: {
                claimed_by: 'platform:cccccccc',
                claim_until: '2026-12-01T23:00:00Z',
              },
            },
          ],
        });
        writeFileSync(
          join(t.program, 'handover', 'platform.md'),
          'Depends on: #14\n',
        );
        const file = join(t.paths.root, 'roster.md');
        writeFileSync(
          file,
          readFileSync(file, 'utf8').replace(
            END,
            `| ${ROW['backend-b']} | ${second} | Claude |\n| ${ROW.platform} | ${waiting} | Claude |\n${END}`,
          ),
        );
        const id = '5e0e0e0e-1111-4222-8333-000000000056';
        const updatedAt = '2026-12-01T19:00:00Z';
        const head = 'a'.repeat(40);
        writeFileSync(
          join(t.paths.root, 'review-sessions.json'),
          JSON.stringify([
            {
              id,
              repo: FACTORY.repo,
              number: 12,
              reviewer: 'g5',
              proofPlan: false,
              head,
              requestedAt: updatedAt,
              startedAt: updatedAt,
              status: 'active',
              attempts: 1,
              agent: NEW,
              workspace: OLD_WORKSPACE,
              round: 1,
            },
          ]),
        );
        // Cutover retires the two standing seats while per-pull reviews run.
        const retired: Parameters<typeof saveSeatState>[1] = [
          {
            role: 'qualityReviewer',
            action: 'stop',
            at: new Date(NOW).toISOString(),
            reason: 'standing gate retired',
          },
          {
            role: 'securityReviewer',
            action: 'stop',
            at: new Date(NOW).toISOString(),
            reason: 'standing gate retired',
          },
        ];
        saveSeatState(t.paths.root, retired);
        const rollout = join(t.paths.root, REVIEW_ROLLOUT);
        writeFileSync(rollout, 'on\n');
        const reviewCwd = join(t.deps.scratch, 'review-' + id);
        mkdirSync(reviewCwd, { recursive: true });
        const session = (id: string, role: string) => ({
          id,
          status: 'closed',
          updatedAt,
          provider: `${SONNET.provider}/${SONNET.model}`,
          labels: { team: TASK_PROJECT.team, role },
        });
        const agents = [
          session(LEAD, 'lead'),
          session(OLD, 'backend-a'),
          session(second, 'backend-b'),
          session(waiting, 'platform'),
          {
            ...session(NEW, REVIEW_ROLES.g5.label),
            workspaceId: OLD_WORKSPACE,
            labels: {
              ...session(NEW, REVIEW_ROLES.g5.label).labels,
              [REVIEW_LABEL]: id,
            },
          },
        ];
        const runtime = runtimeFor(t.deps.run, { root: t.paths.root });
        const { withAsyncLock, takeLock } = await import('../lock.ts');
        const queue = join(t.paths.root, 'review-sessions.lock');
        const dispatch = join(t.paths.root, 'review-dispatch.lock');
        const sent: string[] = [];
        t.deps.startsPerTick = 2;
        let pending = false;
        t.deps.runtime = {
          ...runtime,
          list: () => agents,
          logs: (agent) => ({
            sessionId: agent,
            raw: '',
            messages:
              agent === LEAD
                ? [
                    {
                      id: 'last',
                      text: 'last turn',
                      type: pending ? 'user_message' : 'assistant_message',
                    },
                  ]
                : [],
          }),
          startedAt: () => new Date(STARTED),
          inspect: (agent) => ({
            ...runtime.inspect(OLD),
            id: agent,
            updatedAt,
            status: 'closed',
            archived: false,
            mode: SONNET.mode,
            cwd:
              agent === NEW
                ? reviewCwd
                : agent === LEAD
                  ? t.deps.checkout
                  : join(t.program, 'shop-backend'),
          }),
          resume: (agent, message) => {
            expect(message).toContain('runtime restart');
            if (agent === NEW) {
              // A verdict writer can still take the queue during delivery.
              const unlock = takeLock(queue, { timeoutMs: 0 });
              unlock();
              expect(existsSync(dispatch)).toBe(true);
            }
            sent.push(agent);
            return { delivered: true };
          },
        };
        const run = t.deps.run;
        t.deps.run = (cmd, args, opts) =>
          cmd === 'gh'
            ? status({ state: 'open', head: { sha: head } })
            : run(cmd, args, opts);
        await withAsyncLock(queue, async () => {
          recycle(t.deps, t.state);
        });
        expect(sent, t.out.join('\n')).toEqual([OLD, second]);
        await withAsyncLock(dispatch, async () => {
          recycle(t.deps, current(t.paths));
          expect(sent).toEqual([OLD, second]);
        });
        await withAsyncLock(queue, async () => {
          recycle(t.deps, current(t.paths));
          expect(sent).toEqual([OLD, second]);
        });
        // A rollback reactivates the standing seats, not the closed review.
        unlinkSync(rollout);
        saveSeatState(t.paths.root, []);
        recycle(t.deps, current(t.paths));
        expect(sent, 'review runner disabled').toEqual([OLD, second]);
        saveSeatState(t.paths.root, retired);
        writeFileSync(rollout, 'on\n');
        agents[1]!.status = 'running';
        recycle(t.deps, current(t.paths));
        agents[1]!.status = 'closed';
        recycle(t.deps, current(t.paths));
        expect(sent, t.out.join('\n')).toEqual([OLD, second, NEW]);
        pending = true;
        const inspect = t.deps.runtime.inspect;
        for (const mismatch of [
          { status: 'running' },
          { updatedAt: STARTED },
          { cwd: reviewCwd },
        ]) {
          t.deps.runtime.inspect = (agent) =>
            agent === LEAD
              ? { ...inspect(agent), ...mismatch }
              : inspect(agent);
          recycle(t.deps, current(t.paths));
          expect(sent, JSON.stringify(mismatch)).toEqual([OLD, second, NEW]);
        }
        t.deps.runtime.inspect = inspect;
        recycle(t.deps, current(t.paths));
        expect(sent, t.out.join('\n')).toEqual([OLD, second, NEW, LEAD]);
        expect(t.calls.filter((call) => call.includes('archive'))).toEqual([]);
      });

      test('doctor resumes each open builder and reviewer once on a scratch installation after a restart', async () => {
        const settings: { Mode?: string; Cwd?: string; Archived?: boolean } =
          {};
        const f = claimant({ inspectedBy: { [OLD]: settings } });
        const { REVIEW_LABEL } = await import('../review-request.ts');
        const { REVIEW_ROLES, TASK_PROJECT } = await import('../project.ts');
        const { sessionChecks } = await import('../doctor-sessions.ts');
        const id = '5e0e0e0e-1111-4222-8333-000000000056';
        const updatedAt = '2026-12-01T19:00:00Z';
        const review = {
          id,
          repo: FACTORY.repo,
          number: 12,
          reviewer: 'g5',
          proofPlan: false,
          head: 'a'.repeat(40),
          requestedAt: updatedAt,
          startedAt: updatedAt,
          status: 'active',
          attempts: 1,
          agent: NEW,
          workspace: OLD_WORKSPACE,
          round: 1,
        };
        writeFileSync(
          join(f.paths.root, 'review-sessions.json'),
          JSON.stringify([review]),
        );
        const builder = {
          id: OLD,
          status: 'closed',
          provider: `${SONNET.provider}/${SONNET.model}`,
          updatedAt,
          labels: { team: PROJECT_CONFIG.team, role: 'backend-a' },
        };
        // Keep peer installations outside the two-level checkout used by the example.
        const program = join(f.program, '.factory', 'program');
        mkdirSync(program, { recursive: true });
        const userHome = testTempDir('doctor-user-');
        const scratch = join(userHome, 'scratch');
        const worktrees = testTempDir('doctor-worktrees-');
        const reviewCwd = join(scratch, `review-${id}`);
        const reviewer = {
          id: NEW,
          provider: builder.provider,
          cwd: reviewCwd,
          status: 'closed',
          updatedAt,
          workspaceId: OLD_WORKSPACE,
          labels: {
            team: TASK_PROJECT.team,
            role: REVIEW_ROLES.g5.label,
            [REVIEW_LABEL]: id,
          },
        };
        let open = true;
        let moved = false;
        let ready = false;
        mkdirSync(scratch, { mode: 0o700 });
        mkdirSync(reviewCwd, { recursive: true });
        writeFileSync(join(scratch, MARKER), MARKER_TEXT);

        const overrides: { Mode?: string; Cwd?: string; Archived?: boolean } =
          {};
        const run: typeof f.deps.run = (command, args, options) => {
          if (command === 'gh')
            return {
              code: 0,
              stdout: JSON.stringify({
                state: open ? 'open' : 'closed',
                head: { sha: moved ? 'b'.repeat(40) : review.head },
              }),
              stderr: '',
            };
          if (command === 'paseo' && args[0] === 'ls') {
            if (!ready) throw new Error('daemon unavailable');
            return {
              code: 0,
              stdout: JSON.stringify([
                builder,
                reviewer,
                {
                  id: LEAD,
                  status: 'idle',
                  labels: { team: PROJECT_CONFIG.team, role: 'lead' },
                },
              ]),
              stderr: '',
            };
          }
          if (
            command === 'git' &&
            args.includes('worktree') &&
            args.includes('list')
          )
            return {
              code: 0,
              stdout: `worktree ${f.program}\nHEAD ${review.head}\nbranch refs/heads/main\n\n`,
              stderr: '',
            };
          if (command === 'lsof')
            return {
              code: 0,
              stdout: `p${process.pid}\nfcwd\nn${process.cwd()}\n`,
              stderr: '',
            };
          if (command === 'paseo' && args[0] === 'inspect' && args[1] === NEW)
            return {
              code: 0,
              stdout: JSON.stringify({
                Id: NEW,
                Mode: SONNET.mode,
                Cwd: reviewCwd,
                Archived: false,
                ...overrides,
              }),
              stderr: '',
            };
          if (
            command === 'paseo' &&
            args[0] === 'workspace' &&
            args[1] === 'ls'
          )
            return {
              code: 0,
              stdout: JSON.stringify([
                {
                  workspaceId: OLD_WORKSPACE,
                  cwd: reviewCwd,
                  project: 'scratch',
                },
              ]),
              stderr: '',
            };
          if (command === 'paseo' && args[0] === 'project')
            return { code: 0, stdout: '[]', stderr: '' };
          return f.deps.run(command, args, options);
        };
        const env = {
          ...process.env,
          FACTORY_HOME: f.paths.root,
          FACTORY_INSTALLATION_HOME: f.paths.root,
          FACTORY_PROGRAM_DIR: program,
          FACTORY_SCRATCH: scratch,
          FACTORY_PASEO_WORKTREES: worktrees,
        };
        const deps = {
          env,
          userHome,
          approvedRuntime: () => runtimeFor(run, { root: f.paths.root }),
          run,
          paths: f.paths,
          program,
          now: f.deps.now,
          runtime: runtimeFor(run, { root: f.paths.root }),
        };
        expect(() => sessionChecks(deps)).toThrow(/unavailable/);
        ready = true;
        open = false;
        expect(sessionChecks(deps)).toHaveLength(1);
        open = true;
        expect(sessionChecks(deps)).toHaveLength(2);
        const count = () =>
          sessionChecks(deps).filter((check) => check.repair).length;
        for (const [agent, bad] of [
          [builder, settings],
          [reviewer, overrides],
        ] as const) {
          const provider = agent.provider;
          agent.provider = 'unreviewed/model';
          expect(count()).toBe(1);
          agent.provider = provider;
          bad.Mode = 'bypassPermissions';
          expect(count()).toBe(1);
          delete bad.Mode;
          bad.Archived = true;
          expect(count()).toBe(1);
          delete bad.Archived;
          bad.Cwd = '/';
          expect(count(), agent.id).toBe(1);
          delete bad.Cwd;
        }
        const matching = () =>
          sessionChecks({
            ...deps,
            runtime: { ...deps.runtime, list: () => [builder, reviewer] },
          });
        const has = (
          changed: import('../runtime/runtime.ts').RuntimeSession,
          others: import('../runtime/runtime.ts').RuntimeSession[] = [],
        ) =>
          sessionChecks({
            ...deps,
            runtime: { ...deps.runtime, list: () => [changed, ...others] },
          }).some((one) => !!one.repair);
        const homePeer = {
          id: LEAD,
          status: 'running',
          workspaceId: NEW_WORKSPACE,
        };
        const short = join('~', 'scratch', `review-${id}`);
        expect(has(reviewer, [{ ...homePeer, cwd: short }])).toBe(false);
        const alias = join(f.paths.root, 'checkout-alias');
        symlinkSync(reviewCwd, alias);
        expect(has(reviewer, [{ ...homePeer, cwd: alias }])).toBe(false);
        const configured = join(worktrees, 'specific-installation');
        mkdirSync(configured);
        settings.Cwd = configured;
        expect(has(builder)).toBe(true);
        const other = testTempDir('other-installation-');
        expect(
          sessionChecks({
            ...deps,
            env: { ...deps.env, FACTORY_PASEO_WORKTREES: other },
          })
            .filter((one) => one.repair)
            .map((one) => one.name),
        ).toEqual([expect.stringContaining(NEW)]);
        expect(has(builder)).toBe(true);
        delete settings.Cwd;
        expect(has({ ...builder, host: 'elsewhere' })).toBe(false);
        expect(has({ ...builder, backgroundWork: { count: 1 } })).toBe(false);
        expect(
          has({
            ...builder,
            labels: { ...builder.labels, 'paseo.parent-agent-id': LEAD },
          }),
        ).toBe(false);
        expect(has({ ...reviewer, workspaceId: NEW_WORKSPACE })).toBe(false);
        expect(
          has({
            ...reviewer,
            labels: { ...reviewer.labels, [REVIEW_LABEL]: OLD },
          }),
        ).toBe(false);
        expect(
          has(builder, [{ ...builder, id: LEAD, status: 'running' }]),
        ).toBe(false);
        expect(
          has(reviewer, [{ id: LEAD, status: 'running', cwd: reviewCwd }]),
        ).toBe(false);
        const note = join(program, 'handover', `${builder.labels.role}.md`);
        mkdirSync(join(program, 'handover'), { recursive: true });
        const original = readFileSync(
          join(f.program, 'handover', `${builder.labels.role}.md`),
          'utf8',
        );
        writeFileSync(note, original);
        writeFileSync(note, 'Depends on: #14\n');
        expect(has(builder)).toBe(false);
        writeFileSync(note, original);
        const replaceFile = join(f.paths.root, 'recycle-replaced.json');
        writeFileSync(
          replaceFile,
          JSON.stringify([{ old: OLD, next: NEW, at: updatedAt }]),
        );
        expect(has(builder)).toBe(false);
        unlinkSync(replaceFile);
        const revived = join(f.paths.root, 'recycle-restart-revivals.json');
        writeFileSync(
          revived,
          JSON.stringify({ startedAt: STARTED, sessions: [NEW] }),
        );
        expect(has(reviewer)).toBe(false);
        unlinkSync(revived);
        const marker = join(
          f.paths.root,
          `doctor-turn-${(await import('node:crypto')).createHash('sha256').update(OLD).digest('hex')}.json`,
        );
        writeFileSync(marker, '{}');
        expect(matching().map((check) => check.repair !== undefined)).toEqual([
          false,
          true,
        ]);
        unlinkSync(marker);
        const lock = join(f.paths.root, 'recycle.lock');
        const { withAsyncLock } = await import('../lock.ts');
        const oldReviewTurn = reviewer.workspaceId;
        reviewer.workspaceId = NEW_WORKSPACE;
        expect(has(reviewer)).toBe(false);
        reviewer.workspaceId = oldReviewTurn;
        await withAsyncLock(lock, async () => {
          await expect(
            sessionChecks(deps)[0]!.repair!.apply(),
          ).rejects.toThrow();
        });
        await withAsyncLock(
          join(f.paths.root, 'review-sessions.lock'),
          async () => {
            await expect(
              sessionChecks(deps)[1]!.repair!.apply(),
            ).rejects.toThrow();
          },
        );
        expect(f.calls.filter((call) => call.includes('send'))).toHaveLength(0);
        expect(count()).toBe(2);
        moved = true;
        expect(has(reviewer)).toBe(false);
        moved = false;
        const stale = sessionChecks(deps).at(-1)!.repair!;
        open = false;
        await expect(stale.apply()).rejects.toThrow(/changed/);
        open = true;
        expect(f.calls.filter((call) => call.includes('send'))).toHaveLength(0);
        // Rehearse the installed doctor's preview, approvals, audit and second pass.
        const { runDoctorSteps } = await import('../setup/engine.ts');
        const { recoveryStep } = await import('../setup/steps/recovery.ts');
        const step = recoveryStep(run, f.deps.now);
        const lines: string[] = [];
        const doctor: import('../setup/engine.ts').EngineDeps = {
          home: f.paths.root,
          userHome,
          uid: process.getuid!(),
          env: {
            ...process.env,
            FACTORY_HOME: f.paths.root,
            FACTORY_INSTALLATION_HOME: f.paths.root,
            FACTORY_PROGRAM_DIR: program,
            FACTORY_SCRATCH: scratch,
            FACTORY_PASEO_WORKTREES: worktrees,
          },
          steps: [step],
          run,
          caller: { kind: 'owner' },
          io: {
            now: f.deps.now,
            interactive: true,
            out: (line) => lines.push(line),
            err: (line) => lines.push('stderr: ' + line),
            confirm: async () => true,
            ask: async () => {
              throw new Error('unexpected question');
            },
            waitForPerson: async () => {
              throw new Error('unexpected wait');
            },
          },
        };
        // The watch job's pass: the sessions only, and dry sends nothing.
        const { runAutoRepairs } = await import('../setup/engine.ts');
        const sessionsOnly = recoveryStep(run, f.deps.now, {
          worktrees: false,
        });
        const context = {
          home: f.paths.root,
          userHome,
          env: doctor.env,
          run,
          checking: true,
          perform: async () => {
            throw new Error('doctor changes nothing');
          },
        };
        const auto = await runAutoRepairs(
          { ...doctor, steps: [sessionsOnly] },
          'dry',
        );
        expect(auto).toEqual({
          repairs: [
            expect.objectContaining({ step: 'recovery', outcome: 'would' }),
            expect.objectContaining({ step: 'recovery', outcome: 'would' }),
          ],
          unchecked: [],
          ownerOnly: [],
        });
        // A session repair writes only through doctor's writer, which is
        // closed outside an approved repair.
        const [closed] = await sessionsOnly.verify({
          ...context,
          repairRunner: () => {
            throw new Error('doctor writes require a confirmed repair');
          },
        });
        await expect(closed!.repair!.apply()).rejects.toThrow(
          'confirmed repair',
        );
        expect(f.calls.filter((call) => call.includes('send'))).toHaveLength(0);
        expect(
          await runDoctorSteps(doctor, { fix: true, dryRun: true }),
          lines.join('\n'),
        ).toBe(1);
        expect(
          lines.filter((line) => line.startsWith('stderr:')),
          lines.join('\n'),
        ).toEqual([]);
        expect(
          lines.filter((line) => line.includes('repair [lead-safe]')),
          lines.join('\n'),
        ).toHaveLength(2);
        expect(f.calls.filter((call) => call.includes('send'))).toHaveLength(0);
        expect(
          await runDoctorSteps(doctor, { fix: true }),
          lines.join('\n'),
        ).toBe(0);
        expect(lines.filter((line) => line.startsWith('stderr:'))).toEqual([]);
        expect(
          lines.filter((line) => line.endsWith(': repaired')),
        ).toHaveLength(2);
        expect(
          f.calls
            .filter((call) => call.includes('send'))
            .map((call) => call[2]),
        ).toEqual([OLD, NEW]);
        expect(sessionChecks(deps)).toHaveLength(0);
      });

      test('doctor nudges before interrupting and refuses to interrupt after progress', async () => {
        const f = claimant();
        const { sessionChecks } = await import('../doctor-sessions.ts');
        const runtime = runtimeFor(f.deps.run, { root: f.paths.root });
        const session = {
          id: OLD,
          provider: `${SONNET.provider}/${SONNET.model}`,
          status: 'running',
          updatedAt: '2026-12-01T19:00:00Z',
          labels: { team: PROJECT_CONFIG.team, role: 'backend-a' },
        };
        let time = Date.parse(NOW);
        const checks = () =>
          sessionChecks({
            run: f.deps.run,
            env: { FACTORY_PROGRAM_DIR: f.program },
            userHome: f.paths.root,
            approvedRuntime: () => runtime,
            paths: f.paths,
            program: f.program,
            now: () => new Date(time),
            runtime: { ...runtime, list: () => [session] },
          });
        let last: 'user_message' | 'assistant_message' = 'user_message';
        let sent = '';
        const steer = runtime.send;
        runtime.send = (id, prompt, behavior) => {
          sent = prompt;
          session.updatedAt = new Date(time).toISOString();
          return steer(id, prompt, behavior);
        };
        runtime.logs = () => ({
          sessionId: OLD,
          raw: '',
          messages: [{ id: '1', type: last, text: sent }],
        });
        const first = checks()[0]!.repair!;
        expect(first.preview).toContain('nudge');
        await first.apply();
        expect(checks()).toHaveLength(0);
        time += 11 * 60_000;
        last = 'assistant_message';
        expect(checks()).toHaveLength(0);
        last = 'user_message';
        const second = checks()[0]!.repair!;
        expect(second.preview).toContain('recycle');
        session.updatedAt = new Date(time).toISOString();
        await expect(second.apply()).rejects.toThrow(/changed/);
        time += 31 * 60_000;
        await checks()[0]!.repair!.apply();
        time += 11 * 60_000;
        await checks()[0]!.repair!.apply();
        expect(
          f.calls.filter((call) => call.includes('send')).at(-1),
        ).toContain('interrupt');
        expect(checks()).toHaveLength(0);
      });

      test('doctor judges the output clock of the exact live standalone turn', async () => {
        const f = claimant();
        const { sessionChecks } = await import('../doctor-sessions.ts');
        const { createSessionStore } =
          await import('../runtime/standalone/store.ts');
        const { utimesSync } = await import('node:fs');
        const root = testTempDir('doctor-slots-');
        const store = createSessionStore({ home: root, now: f.deps.now });
        const at = '2026-12-01T18:30:00Z';
        const session = {
          id: OLD,
          provider: `${SONNET.provider}/${SONNET.model}`,
          status: 'running',
          updatedAt: at,
          labels: { team: PROJECT_CONFIG.team, role: 'backend-a' },
        };
        const turn = {
          n: 2,
          pid: process.pid,
          startedAt: at,
          deadline: new Date(Date.parse(NOW) + 60 * 60_000).toISOString(),
        };
        store.create({
          version: 1,
          id: OLD,
          role: 'builder',
          labels: session.labels,
          entry: { provider: SONNET.provider, mode: SONNET.mode },
          cwd: join(f.program, PRODUCT.checkoutFromProgram),
          env: {},
          provider: { sessionId: NEW, started: true },
          status: 'running',
          costUsd: 0,
          turns: 2,
          turn,
          createdAt: at,
          updatedAt: at,
          lastActivityAt: at,
        });
        const folder = store.turnPath(OLD, turn.n);
        mkdirSync(folder, { recursive: true });
        const log = join(folder, 'output.jsonl');
        writeFileSync(log, '{}\n');
        const { worktreeRoot } =
          await import('../runtime/standalone/workspaces.ts');
        const checkout = join(worktreeRoot(root), 'assigned');
        mkdirSync(checkout, { recursive: true });
        const probes: string[] = [];
        const inner = runtimeFor(f.deps.run, { root: f.paths.root });
        let location = checkout;
        const runtime = {
          ...inner,
          inspect: (id: string) => ({ ...inner.inspect(id), cwd: location }),
          kind: 'standalone' as const,
          list: () => [session],
        };
        const checks = () =>
          sessionChecks({
            run: (cmd, args, options) => {
              if (cmd === 'paseo') probes.push(args.join(' '));
              return f.deps.run(cmd, args, options);
            },
            env: { FACTORY_INSTALLATION_HOME: root },
            userHome: f.paths.root,
            approvedRuntime: () => runtime,
            runtime,
            program: join(f.program, '.factory', 'program'),
            paths: f.paths,
            now: f.deps.now,
          });
        utimesSync(log, new Date(NOW), new Date(NOW));
        expect(checks()).toHaveLength(0);
        utimesSync(log, new Date(at), new Date(at));
        expect(checks()[0]?.repair?.preview).toContain('nudge');
        expect(probes.some((call) => call.startsWith('workspace ls'))).toBe(
          false,
        );
        location = testTempDir('foreign-worktrees-');
        expect(checks(), JSON.stringify(checks())).toHaveLength(0);
        location = checkout;
        store.update(OLD, (record) => ({
          ...record,
          turn: { ...turn, stopping: { at: NOW, why: 'interrupted' } },
        }));
        expect(checks()).toHaveLength(0);
        expect(f.calls.filter((call) => call.includes('send'))).toHaveLength(0);
      });

      const REVIVED = `due: backend-a (3c7d9fd3): closed while holding claim since before the runtime daemon started at ${STARTED}: revived after a daemon restart`;
      const ASLEEP = 'asleep: holding claim, nothing new (backend-a 3c7d9fd3)';
      const revivals = (paths: Paths) =>
        JSON.parse(
          readFileSync(
            join(paths.root, 'recycle-restart-revivals.json'),
            'utf8',
          ),
        ) as unknown;

      test.each([
        ['offline', 119, false, undefined, false],
        ['busy', 121, false, undefined, false],
        ['offline', 121, true, 'adopted/topic', false],
        ['offline', 121, true, 'foreign/topic', true],
        ['offline', 121, true, undefined, false],
        ['offline', 122, true, undefined, false],
      ] as const)(
        'an unreachable builder with work reply %s after %i minutes moves only with its pushed branch',
        (work, age, move, adopted, foreign) => {
          const t = claimant(
            adopted
              ? {
                  events: [
                    ...openIssueClaim,
                    {
                      subject: 'pr:2660',
                      state: 'draft',
                      by: 'collector:slots',
                      fields: {
                        refs: ['issue:2656'],
                        owner: OLD,
                        owner_role: 'backend-a',
                        foreign_head: foreign,
                        branch: adopted,
                      },
                    },
                  ],
                }
              : {},
          );

          if (age === 122) {
            t.deps.routes = { ...ONE_ENTRY, 'backend-a': [SONNET, CODEX] };
            t.deps.limit = (id) => (id === OLD ? hours(3) : null);
          }
          const inner = runtimeFor(t.deps.run, { root: t.paths.root });
          mkdirSync(join(t.program, 'wt-new'), { recursive: true });
          const create = vi.fn<typeof inner.workspace.create>(() => ({
            id: NEW_WORKSPACE,
            cwd: join(t.program, 'wt-new'),
          }));
          const start = vi.fn<typeof inner.start>(() => ({
            id: 'aaaaaaaa-1111-4222-8333-444444444444',
          }));
          const branch = 'backend-a/issue-2656-20261201-1900';
          t.deps.runtime = {
            ...inner,
            kind: 'standalone',
            list: (filter) =>
              inner.list(filter).map((one) =>
                one.id !== OLD
                  ? one
                  : {
                      ...one,
                      status: 'error',
                      host: 'missing',
                      workspaceId: OLD_WORKSPACE,
                      cwd: inner.inspect(OLD).cwd,
                      held: 'host-unreachable',
                      heldAt: new Date(
                        t.deps.now().getTime() - age * 60000,
                      ).toISOString(),
                    },
              ),
            remoteWork: () => work,
            workspace: {
              ...inner.workspace,
              create,
              list: () => [
                {
                  id: OLD_WORKSPACE,
                  cwd: inner.inspect(OLD).cwd,
                  host: 'missing',
                  branch,
                },
              ],
            },
            start,
          };
          recycle(t.deps, t.state);
          expect(create, t.out.join('\n')).toHaveBeenCalledTimes(move ? 1 : 0);
          if (move) {
            const expected = adopted && !foreign ? adopted : branch;
            expect(create.mock.calls[0]![0]).toMatchObject({
              isolation: 'worktree',
              branch: expected,
              base: 'origin/' + expected,
            });
            expect(start.mock.calls[0]?.[0].prompt, t.out.join('\n')).toContain(
              'Unpushed commits',
            );
          }
        },
      );

      test('a claimant with no pull request closed before the daemon started is revived from its handover in the next pass', () => {
        const t = claimant();
        expect(recycle(t.deps, t.state)).toBe('done');
        expect(t.out).toContain(REVIVED);
        const [run, archive] = mutating(t.calls);
        expect(run?.[1]).toBe('run');
        expect(run?.at(-1)).toContain(
          'a fresh session replacing one that closed mid-task',
        );
        expect(run?.at(-1)).toContain(
          'Your task is issue #2656, and its claim is yours now',
        );
        expect(archive).toEqual(['paseo', 'archive', OLD]);
        // The claim moves to the new session, which continues the task.
        expect(current(t.paths).subjects['issue:2656'].fields.claimed_by).toBe(
          'backend-a:aaaaaaaa',
        );
        expect(revivals(t.paths)).toEqual({
          startedAt: STARTED,
          sessions: [OLD],
        });
      });

      test('a claimant holding a pull request with nothing new is revived too', () => {
        const t = claimant({
          events: [
            ...openIssueClaim,
            {
              subject: 'pr:2660',
              state: 'review',
              role: 'backend-a',
              by: 'collector:github',
              ts: '2026-12-01T18:50:00Z',
            },
          ],
        });
        expect(recycle(t.deps, t.state)).toBe('done');
        expect(t.out).toContain(
          `due: backend-a (3c7d9fd3): closed while holding claim,pr since before the runtime daemon started at ${STARTED}: revived after a daemon restart`,
        );
        expect(t.calls.filter((call) => call[1] === 'send')).toEqual([]);
      });

      test('a claimant last active after the daemon started is left asleep', () => {
        const t = claimant({ updated: '2026-12-01T19:45:00Z' });
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(mutating(t.calls)).toEqual([]);
        expect(t.out).toContain(ASLEEP);
        expect(t.out.join('\n')).not.toContain('daemon restart');
      });

      test("a worker restarted after the daemon's own start counts as the start", () => {
        // `paseo daemon restart` restarts the worker the sessions run under,
        // and keeps the daemon's startedAt.
        const at = new Date('2026-12-01T19:30:00Z');
        const t = claimant({
          updated: '2026-12-01T19:15:00Z',
          daemonStatus: status({
            startedAt: '2026-12-01T08:00:00.000Z',
            workerPid: 4242,
          }),
          workerStart: lstart(at),
        });
        expect(recycle(t.deps, t.state)).toBe('done');
        expect(t.out).toContain(
          `due: backend-a (3c7d9fd3): closed while holding claim since before the runtime daemon started at ${at.toISOString()}: revived after a daemon restart`,
        );
        expect(t.calls).toContainEqual(['ps', '-o', 'lstart=', '-p', '4242']);
      });

      test('a second pass does not revive it again for the same start', () => {
        // The old session stays listed: its archive failed, so it still
        // holds the claim, and only the record keeps it from a second revival.
        const t = claimant({ archiveFails: true });
        recycle(t.deps, t.state);
        expect(t.out).toContain(REVIVED);
        expect(
          mutating(t.calls).filter((call) => call[1] === 'run'),
        ).toHaveLength(1);
        // Past the 30 minutes between two recycles of a role.
        t.deps.now = () => new Date('2026-12-01T21:05:00Z');
        nextPass(t);
        expect(t.out).not.toContain(REVIVED);
        expect(t.out.join('\n')).not.toContain(
          'revived after a daemon restart',
        );
        expect(
          mutating(t.calls).filter((call) => call[1] === 'run'),
        ).toHaveLength(1);
      });

      test('a session already revived for this start is left to the other rules; one revived for an earlier start is revived again', () => {
        const once = claimant();
        writeFileSync(
          join(once.paths.root, 'recycle-restart-revivals.json'),
          JSON.stringify({ startedAt: STARTED, sessions: [OLD] }),
        );
        expect(recycle(once.deps, once.state)).toBe('idle');
        expect(mutating(once.calls)).toEqual([]);
        expect(once.out).toContain(ASLEEP);

        const again = claimant();
        writeFileSync(
          join(again.paths.root, 'recycle-restart-revivals.json'),
          JSON.stringify({
            startedAt: '2026-11-30T10:00:00.000Z',
            sessions: [OLD, 'not a session'],
          }),
        );
        expect(recycle(again.deps, again.state)).toBe('done');
        expect(again.out).toContain(REVIVED);
        expect(revivals(again.paths)).toEqual({
          startedAt: STARTED,
          sessions: [OLD],
        });
      });

      test.each<[string, Options]>([
        ['the daemon does not answer', { daemonStatus: undefined }],
        ['the status names no start', { daemonStatus: status({ pid: 1 }) }],
        [
          'the status names a start that is no time',
          { daemonStatus: status({ startedAt: 'soon' }) },
        ],
        [
          'the status names a start after now',
          { daemonStatus: status({ startedAt: '2026-12-01T21:00:00.000Z' }) },
        ],
      ])(
        "an unreadable daemon start keeps today's behaviour: %s",
        (_, options) => {
          const t = claimant(options);
          expect(recycle(t.deps, t.state)).toBe('idle');
          expect(mutating(t.calls)).toEqual([]);
          expect(t.out).toContain(ASLEEP);
        },
      );

      test.each([
        'not json',
        JSON.stringify([OLD]),
        JSON.stringify({ sessions: [] }),
        JSON.stringify({ startedAt: STARTED, sessions: ['not a session'] }),
      ])(
        'a record of revivals that cannot be read revives none, and says so: %s',
        (record) => {
          const t = claimant();
          writeFileSync(
            join(t.paths.root, 'recycle-restart-revivals.json'),
            record,
          );
          expect(recycle(t.deps, t.state)).toBe('idle');
          expect(mutating(t.calls)).toEqual([]);
          expect(t.out).toContain(
            'recycle-restart-revivals.json cannot be read: no session is revived after a daemon restart',
          );
        },
      );

      test('a claimant waiting on a declared dependency is left for the dependency wake', () => {
        const t = claimant({
          events: [
            ...openIssueClaim,
            {
              subject: 'issue:2656',
              by: 'backend-a:3c7d9fd3',
              fields: { waiting_on: 'issue:2700', waiting_role: 'backend-a' },
            },
          ],
        });
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(mutating(t.calls)).toEqual([]);
        expect(t.out.join('\n')).not.toContain('daemon restart');
      });

      test('a launch Paseo took without naming its session counts as the one revival', () => {
        const t = claimant();
        const run = t.deps.run;
        // The launch may have started, but Paseo's answer names no session.
        t.deps.run = (command, args, options) =>
          command === 'paseo' && args[0] === 'run'
            ? (run(command, args, options),
              { code: 0, stdout: '{}', stderr: '' })
            : run(command, args, options);
        recycle(t.deps, t.state);
        expect(t.out).toContain(REVIVED);
        expect(t.out.join('\n')).toContain('launch unconfirmed');
        expect(mutating(t.calls).map((call) => call[1])).toEqual(['run']);
        expect(revivals(t.paths)).toEqual({
          startedAt: STARTED,
          sessions: [OLD],
        });
        // Its first successor may run: the next pass does not launch another
        // for the restart.
        t.deps.now = () => new Date('2026-12-01T21:05:00Z');
        nextPass(t);
        expect(t.out.join('\n')).not.toContain(
          'revived after a daemon restart',
        );
        expect(mutating(t.calls).map((call) => call[1])).toEqual(['run']);
      });

      test('a record that cannot be written is said, and the pass still archives the old session', () => {
        const t = claimant();
        const record = join(t.paths.root, 'recycle-restart-revivals.json');
        const run = t.deps.run;
        // After the record was read, a folder that is not empty takes its
        // name, so the write's rename onto it fails.
        t.deps.run = (command, args, options) => {
          if (command === 'paseo' && args[0] === 'run') {
            mkdirSync(record);
            writeFileSync(join(record, 'keep'), '');
          }
          return run(command, args, options);
        };
        expect(recycle(t.deps, t.state)).toBe('done');
        expect(t.out).toContain(REVIVED);
        expect(
          t.out.some((line) =>
            line.startsWith(
              'recycle-restart-revivals.json could not be written: ',
            ),
          ),
        ).toBe(true);
        expect(mutating(t.calls).map((call) => call.slice(1, 3))).toEqual([
          ['run', expect.any(String)],
          ['archive', OLD],
        ]);
      });

      test('a claimant whose handover names a dependency on a Depends on line is left for its wake', () => {
        const t = claimant({
          handover: 'Working on issue 2656.\nDepends on: #2700\n',
        });
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(mutating(t.calls)).toEqual([]);
        expect(t.out.join('\n')).not.toContain('daemon restart');
      });

      test('a claimant that changed since the pass first read it is not revived', () => {
        const t = claimant();
        const run = t.deps.run;
        let read = false;
        let relisted = false;
        // Woken after the pass first read it, it ran a turn and closed again
        // before the listing the launch checks.
        t.deps.run = (command, args, options) => {
          const result = run(command, args, options);
          if (command !== 'paseo') return result;
          if (args[0] === 'ls' && !args.includes('--global') && read)
            relisted = true;
          if (args[0] !== 'inspect' || args[1] !== OLD) return result;
          read = true;
          return relisted
            ? {
                ...result,
                stdout: JSON.stringify({
                  ...(JSON.parse(result.stdout) as object),
                  UpdatedAt: '2026-12-01T20:29:00Z',
                }),
              }
            : result;
        };
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.out).toContain(
          'not due: backend-a (3c7d9fd3): the closed session changed',
        );
        expect(mutating(t.calls)).toEqual([]);
      });

      test('a dry pass says it would revive it and records nothing', () => {
        const t = claimant({ mode_: 'dry' });
        expect(recycle(t.deps, t.state)).toBe('dry');
        expect(t.out).toContain(REVIVED);
        expect(mutating(t.calls)).toEqual([]);
        expect(
          existsSync(join(t.paths.root, 'recycle-restart-revivals.json')),
        ).toBe(false);
      });
    });

    test('leaves an unloaded builder holding an unchanged draft asleep across recycle ticks', () => {
      // Platform #3482 was still a draft for six passes before its idle
      // runtime was collected and the 10:40Z pass replaced the seat (#3514).
      const t = setup({
        role: 'platform',
        status: 'closed',
        handover: 'Waiting on the all-clear for my draft.\n',
        updated: '2026-12-01T19:20:00Z',
        events: [
          {
            subject: 'pr:3482',
            state: 'draft',
            role: 'platform',
            by: 'collector:github',
          },
        ],
      });
      expect(recycle(t.deps, t.state)).toBe('idle');
      t.deps.now = () => new Date('2026-12-01T20:40:00Z');
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(mutating(t.calls)).toEqual([]);
      expect(
        t.out.filter((line) =>
          line.includes('asleep: holding pr, nothing new'),
        ),
      ).toHaveLength(2);
    });

    test('past the grace and seen closed, that builder with no claim is archived without a wake when the live list shows no draft of it (issue 4967)', () => {
      // The fold still holds #3482 as the slot's draft, but the live list,
      // which decides the wake, shows none: nothing is owed a wake.
      const t = setup({
        role: 'platform',
        status: 'closed',
        handover: 'Waiting on the all-clear for my draft.\n',
        updated: '2026-12-01T19:20:00Z',
        events: [
          seenClosed('platform', '2026-12-01T19:20:00Z'),
          {
            subject: 'pr:3482',
            state: 'draft',
            role: 'platform',
            by: 'collector:github',
          },
        ],
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(mutating(t.calls)).toEqual([['paseo', 'archive', OLD]]);
      expect(t.calls.filter((call) => call[1] === 'send')).toEqual([]);
      expect(t.out).toContain(
        'archived platform (3c7d9fd3): its task is finished: it closed holding no claim on its task and left its pull request #3482 (draft) open',
      );
      expect(t.out.join('\n')).not.toContain(
        'its owner marker still naming it',
      );
    });

    test.each([
      ['new pull request activity whose revival is refused', true],
      ['no new pull request activity', false],
    ])(
      'a builder left behind with %s is archived only without it (issue 4967)',
      (_why, active) => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          // Recycled under 30 minutes ago: the fallback revival does not start.
          last: { 'backend-a': '2026-12-01T20:10:00Z' },
          events: [
            seenClosed('backend-a', '2026-12-01T20:00:00Z'),
            active ? newVerdict : { ...newVerdict, ts: '2026-12-01T19:50:00Z' },
          ],
        });
        if (active) {
          const run = t.deps.run;
          t.deps.run = (command, args) =>
            command === 'paseo' && args[0] === 'send'
              ? { code: 1, stdout: '', stderr: 'session runtime unavailable' }
              : run(command, args);
        }
        recycle(t.deps, t.state);
        if (active) {
          expect(t.out).toContain(
            'not due: backend-a: recycled under 30 minutes ago',
          );
          expect(mutating(t.calls)).toEqual([]);
        } else expect(mutating(t.calls)).toEqual([['paseo', 'archive', OLD]]);
      },
    );

    function claimlessDraft(
      status: 'closed' | 'idle',
      comments: unknown[] = [],
      repo = PRODUCT.repo,
      body?: string,
    ) {
      const t = setup({
        role: 'platform',
        status,
        updated: '2026-12-01T20:00:00Z',
        handover: 'Waiting for a decision on the draft.\n',
        events: [
          ...(status === 'closed'
            ? [seenClosed('platform', '2026-12-01T20:00:00Z')]
            : []),
          ...(repo === FACTORY.repo
            ? []
            : [
                {
                  subject: 'pr:3482',
                  role: 'platform',
                  state: 'draft',
                  by: 'collector:github',
                },
              ]),
        ],
      });
      const run = t.deps.run;
      t.deps.run = (command, args) => {
        const endpoint = command === 'gh' && args[0] === 'api' && args[1];
        if (endpoint === `repos/${repo}/pulls?state=open&per_page=100`)
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                number: 3482,
                draft: true,
                updated_at: '2026-12-01T19:59:00Z',
                body:
                  body ??
                  (repo === PRODUCT.repo
                    ? 'Refs: issue 2656'
                    : `<!-- factory-owner-project: ${PROJECT_CONFIG.team} -->\n\nFixes: ${PRODUCT.repo}#2656`),
                head: {
                  ref: 'platform/issue-2656',
                  repo: { full_name: repo },
                },
              },
            ]),
            stderr: '',
          };
        if (
          endpoint &&
          endpoint.startsWith(`repos/${PRODUCT.repo}/issues/2656/comments?`)
        )
          return { code: 0, stdout: JSON.stringify(comments), stderr: '' };
        return run(command, args);
      };
      return t;
    }

    test.each(['closed', 'idle'] as const)(
      'wakes a claimless %s draft owner once after 30 minutes of quiet',
      (status) => {
        const t = claimlessDraft(status);
        t.deps.now = () => new Date('2026-12-01T20:29:59Z');
        recycle(t.deps, t.state);
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(0);
        t.deps.now = () => new Date(NOW);
        recycle(t.deps, current(t.paths));
        const sends = () => t.calls.filter((call) => call[1] === 'send');
        expect(sends()).toHaveLength(1);
        expect(sends()[0]?.[2]).toBe(OLD);
        expect(sends()[0]?.[3]).toContain('/pull/3482');
        expect(sends()[0]?.[3]).toContain('/issues/2656');
        t.deps.now = () => new Date('2026-12-01T20:40:00Z');
        recycle(t.deps, current(t.paths));
        expect(sends()).toHaveLength(1);
        expect(mutating(t.calls)).toEqual([]);
        // Quiet for the grace after its one wake, a closed owner with no
        // claim has left the draft behind and is archived (issue 4967).
        t.deps.now = () => new Date('2026-12-01T21:10:00Z');
        recycle(t.deps, current(t.paths));
        expect(sends()).toHaveLength(1);
        expect(mutating(t.calls)).toEqual(
          status === 'closed' ? [['paseo', 'archive', OLD]] : [],
        );
      },
    );

    test.each(['closed', 'idle'] as const)(
      'wakes a claimless %s draft owner for a new comment on its linked issue',
      (status) => {
        const t = claimlessDraft(status, [
          {
            id: 1,
            author_association: 'NONE',
            created_at: '2026-12-01T20:09:00Z',
            body: 'Untrusted comment body must not reach the prompt.',
          },
        ]);
        t.deps.now = () => new Date('2026-12-01T20:10:00Z');
        recycle(t.deps, t.state);
        const sends = () => t.calls.filter((call) => call[1] === 'send');
        expect(sends()).toHaveLength(1);
        expect(sends()[0]?.[2]).toBe(OLD);
        expect(sends()[0]?.[3]).toContain('/issues/2656');
        expect(sends()[0]?.[3]).not.toContain('Untrusted comment body');
        t.deps.now = () => new Date('2026-12-01T20:20:00Z');
        recycle(t.deps, current(t.paths));
        expect(sends()).toHaveLength(1);
      },
    );

    test('keeps and wakes a claimless factory draft outside the product PR fold', () => {
      const t = claimlessDraft('closed', [], FACTORY.repo);
      recycle(t.deps, t.state);
      expect(t.calls.filter((call) => call[1] === 'send')).toEqual([
        [
          'paseo',
          'send',
          OLD,
          expect.stringContaining(
            `https://github.com/${FACTORY.repo}/pull/3482`,
          ),
          '--no-wait',
        ],
      ]);
      recycle(t.deps, current(t.paths));
      expect(mutating(t.calls)).toEqual([]);
      expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
    });

    test.each([
      ['names another project', '<!-- factory-owner-project: blog -->\n\n'],
      ['is from before the project line', ''],
    ])(
      'wakes no seat here for a factory draft on its role branch whose body %s (issue 342)',
      (_name, line) => {
        const t = claimlessDraft(
          'closed',
          [],
          FACTORY.repo,
          `${line}Fixes: blog#2656`,
        );
        recycle(t.deps, t.state);
        expect(t.calls.filter((call) => call[1] === 'send')).toEqual([]);
      },
    );

    test('does not count an old comment edit or a future timestamp as new activity', () => {
      const t = claimlessDraft('closed', [
        {
          created_at: '2026-12-01T19:59:00Z',
          updated_at: '2026-12-01T20:05:00Z',
        },
        { created_at: '2026-12-01T20:11:00Z' },
      ]);
      t.deps.now = () => new Date('2026-12-01T20:10:00Z');
      recycle(t.deps, t.state);
      expect(t.calls.filter((call) => call[1] === 'send')).toEqual([]);
    });

    test('wakes the closed factory PR owner once on an actionable refusal', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        handover: midTask,
        events: openIssueClaim,
      });
      const runPr = t.deps.run;
      t.deps.run = (command, args) => {
        if (
          command === 'gh' &&
          args[1] === `repos/${FACTORY.repo}/pulls?state=open&per_page=100`
        )
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify([
              {
                number: 94,
                draft: false,
                updated_at: '2026-12-01T20:10:00Z',
                body: `<!-- factory-owner: ${OLD} -->`,
                head: {
                  sha: 'a'.repeat(40),
                  ref: 'backend-a/issue-2656',
                  repo: { full_name: FACTORY.repo },
                },
              },
            ]),
          };
        if (command === 'gh' && args[1]?.includes('/commits/'))
          return { code: 0, stderr: '', stdout: '{"check_runs":[]}' };
        return runPr(command, args);
      };
      expect(recycle(t.deps, t.state)).toBe('idle');
      writeFileSync(
        join(t.paths.root, 'factory-merge.json'),
        JSON.stringify({
          refusals: {
            [FACTORY.repo]: {
              94: {
                owner: OLD,
                head: 'a'.repeat(40),
                // The pass began before the session closed, then deferred the notice.
                at: '2026-12-01T20:11:00Z',
                reason: 'conflict',
                delivery: 'deferred',
              },
              95: {
                owner: OLD,
                head: 'a'.repeat(40),
                at: '2026-12-01T20:25:00Z',
                reason: 'toString',
              },
            },
          },
        }),
      );
      // A deferred refusal for a previous head must leave the owner asleep.
      const readCurrent = t.deps.run;
      t.deps.run = (command, args) => {
        const result = readCurrent(command, args);
        return args[1] === `repos/${FACTORY.repo}/pulls?state=open&per_page=100`
          ? {
              ...result,
              stdout: result.stdout.replace('a'.repeat(40), 'b'.repeat(40)),
            }
          : result;
      };
      expect(recycle(t.deps, t.state)).toBe('idle');
      t.deps.run = readCurrent;
      expect(recycle(t.deps, t.state)).toBe('idle');
      const sends = t.calls.filter((call) => call[1] === 'send');
      expect(sends).toHaveLength(1);
      expect(sends[0]?.[2]).toBe(OLD);
      expect(sends[0]?.[3]).toContain('/pull/94');
      expect(sends[0]?.[3]).not.toContain('/pull/95');
      expect(sends[0]?.[3]).toContain('conflict');
      expect(mutating(t.calls)).toEqual([]);
      // If the session stays closed on the next tick, replace it once.
      t.deps.now = () => new Date('2026-12-01T21:10:00Z');
      expect(recycle(t.deps, current(t.paths))).toBe('done');
      const [run, archive] = mutating(t.calls);
      expect(run?.at(-1)).toContain('/pull/94');
      expect(run?.at(-1)).not.toContain('/pull/95');
      expect(run?.at(-1)).toContain('conflict');
      expect(run).toContain('task=2656');
      expect(archive).toEqual(['paseo', 'archive', OLD]);
      expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
      t.deps.now = () => new Date('2026-12-01T21:50:00Z');
      recycle(t.deps, current(t.paths));
      expect(t.calls.filter((call) => call[1] === 'run')).toHaveLength(1);
    });

    test('delivers a saved watch notice through the next replacement prompt only once', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        handover: midTask,
        events: openIssueClaim,
      });
      expect(recycle(t.deps, t.state)).toBe('idle');
      const jobFile = join(t.paths.root, 'watch-job.json');
      const watch = (lines: string[], now: Date) =>
        notifyRoutes(lines, {
          ownerRoles: () => ['backendA'],
          run: t.deps.run,
          now,
          stateFile: join(t.paths.root, 'watch-notified.json'),
          jobFile,
          roster: { lead: LEAD, backendA: OLD } as Parameters<
            typeof notifyRoutes
          >[1]['roster'],
          out: t.deps.out,
        });
      watch(
        ['ACTION pr-blocked pr:2660 blocked 2'],
        new Date('2026-12-01T20:25:00Z'),
      );
      watch([], new Date('2026-12-01T20:27:00Z'));
      expect(readJob(jobFile)?.deferred).toHaveLength(1);
      expect(recycle(t.deps, t.state)).toBe('done');
      const [run, archive] = mutating(t.calls);
      expect(run?.at(-1)).toContain(
        'Watch notice for this seat: pr-blocked pr:2660.',
      );
      expect(run).toContain('task=2656');
      expect(archive).toEqual(['paseo', 'archive', OLD]);
      expect(t.calls.filter((call) => call[1] === 'send')).toEqual([]);
      watch([], new Date('2026-12-01T20:31:00Z'));
      expect(readJob(jobFile)?.deferred).toBeUndefined();
      t.deps.now = () => new Date('2026-12-01T21:10:00Z');
      recycle(t.deps, current(t.paths));
      expect(t.calls.filter((call) => call[1] === 'run')).toHaveLength(1);
    });

    test.each([
      ['checks', { ci: 'success' }, 'draft'],
      ['queue', { labels: ['dequeued'] }, 'review'],
      ['landing', {}, 'landed'],
    ])(
      'wakes once with newer %s activity for a PR that names the task',
      (kind, fields, state) => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          events: [
            ...openIssueClaim,
            {
              subject: 'pr:2660',
              state: 'draft',
              by: 'collector:github',
              fields: { refs: ['issue:2656'] },
            },
            { ...newVerdict, role: undefined, state, fields },
          ],
        });
        if (state === 'landed') {
          expect(recycle(t.deps, t.state)).toBe('done');
          expect(mutating(t.calls)[0]?.at(-1)).toContain(
            `Pull request #2660 has new activity (${kind}).`,
          );
          t.deps.now = () => new Date('2026-12-01T21:10:00Z');
          recycle(t.deps, current(t.paths));
          expect(t.calls.filter((call) => call[1] === 'run')).toHaveLength(1);
        } else {
          expect(recycle(t.deps, t.state)).toBe('idle');
          expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
          expect(
            t.calls.filter((call) => call[1] === 'send')[0]?.[3],
          ).toContain(`Pull request #2660 has new activity (${kind}).`);
          expect(mutating(t.calls)).toEqual([]);
          // Still closed on the next tick: replace once without sending again.
          t.deps.now = () => new Date('2026-12-01T21:10:00Z');
          expect(recycle(t.deps, current(t.paths))).toBe('done');
          expect(mutating(t.calls)[0]?.at(-1)).toContain(
            `Pull request #2660 has new activity (${kind}).`,
          );
          expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
          expect(t.calls.filter((call) => call[1] === 'run')).toHaveLength(1);
        }
      },
    );

    test.each([
      ['10 minutes after the landing', '2026-12-01T20:30:00Z'],
      ['20 minutes after the landing', '2026-12-01T20:40:00Z'],
    ])(
      'a landed PR and closed issue archive the builder, never restart it (%s)',
      (_, now) => {
        const calls = [['paseo', 'archive', OLD]];
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          events: [
            ...openIssueClaim,
            {
              ...newVerdict,
              state: 'landed',
              fields: {
                refs: ['issue:2656'],
                landed_at: '2026-12-01T20:20:00Z',
              },
            },
            { subject: 'issue:2656', state: 'closed', by: 'collector:backlog' },
          ],
        });
        const noticeAt = '2026-12-01T20:19:00Z';
        writeFileSync(
          join(t.paths.root, 'watch-job.json'),
          JSON.stringify({
            at: noticeAt,
            refused: [],
            deferred: [
              {
                agent: OLD,
                role: 'backendA',
                kind: 'pr-blocked',
                subject: 'pr:2660',
                at: noticeAt,
              },
            ],
          }),
        );
        t.deps.now = () => new Date(now);
        recycle(t.deps, t.state);
        expect(mutating(t.calls)).toEqual(calls);
      },
    );

    test('an old verdict, unrelated PR edit and pending checks do not wake the builder', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        handover: midTask,
        events: [
          { ...newVerdict, ts: '2026-12-01T20:00:00Z' },
          {
            ts: '2026-12-01T20:20:00Z',
            by: 'collector:github',
            subject: 'pr:2660',
            title: 'Edited while the builder slept',
            fields: { labels: ['documentation'], ci: 'pending' },
          },
        ],
      });
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(mutating(t.calls)).toEqual([]);
    });

    test('at the cap, revives a closed builder and hands over its task and live claim', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        task: '2656',
        others: [
          {
            id: 'bbbbbbbb-1111-4222-8333-444444444444',
            role: 'frontend-a',
            status: 'running',
            task: '2657',
          },
          {
            id: 'cccccccc-1111-4222-8333-444444444444',
            role: 'platform',
            status: 'running',
            task: '2658',
          },
        ],
        handover: midTask,
        events: [...openIssueClaim, pendingHeartbeat],
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      const [run, archive] = mutating(t.calls);
      expect(run?.[1]).toBe('run');
      expect(run?.at(-1)).toBe(
        promptFor('backend-a', t.program, undefined, false, true, {
          issue: '2656',
        }) + instruction,
      );
      expect(run?.at(-1)).toContain(
        'closed mid-task before it could hand over',
      );
      expect(run).toContain('task=2656');
      expect(archive).toEqual(['paseo', 'archive', OLD]);
      expect(t.out.join('\n')).toContain(
        'closed while holding claim,heartbeat: revived from its handover',
      );
      expect(current(t.paths).subjects['issue:2656'].fields.claimed_by).toBe(
        'backend-a:aaaaaaaa',
      );
    });

    test('a closed builder with a stale usage limit is still revived, not left for the watch', () => {
      // The watch job resumes only a session in error, so a closed one whose
      // recorded reset is past gets the ordinary closed handling.
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        task: '2656',
        handover: midTask,
        events: [...openIssueClaim, pendingHeartbeat],
      });
      t.deps.limit = () => new Date('2026-12-01T10:00:00Z');
      expect(recycle(t.deps, t.state)).toBe('done');
      const [run, archive] = mutating(t.calls);
      expect(run?.[1]).toBe('run');
      expect(archive).toEqual(['paseo', 'archive', OLD]);
      expect(t.out.join('\n')).toContain(
        'closed while holding claim,heartbeat: revived from its handover',
      );
      expect(t.out.join('\n')).not.toContain('the watch job resumes it');
    });

    describe('on an account at its limit, the closed gates still hold', () => {
      const limited = (t: ReturnType<typeof setup>) => {
        t.deps.routes = { ...ONE_ENTRY, 'backend-a': [SONNET, CODEX] };
        t.deps.limit = () => null;
        t.deps.seenLimits = claudeOut;
      };
      const runs = (t: ReturnType<typeof setup>) =>
        t.calls.filter((call) => call[1] === 'run');

      test('a builder that blocked, handed back its issue and left a draft is not revived', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          task: '2656',
          handover: midTask,
          events: [
            {
              subject: 'issue:2656',
              state: 'open',
              by: 'collector:backlog',
              fields: { blocked_label: true },
            },
            {
              subject: 'pr:2660',
              state: 'draft',
              role: 'backend-a',
              by: 'collector:github',
              fields: { refs: ['issue:2656'] },
            },
          ],
        });
        limited(t);
        recycle(t.deps, t.state);
        expect(runs(t)).toEqual([]);
      });

      test('a builder whose PR landed and waits for the handoff is not revived', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          task: '2656',
          handover: midTask,
          events: [
            ...openIssueClaim,
            {
              ...newVerdict,
              state: 'landed',
              fields: {
                refs: ['issue:2656'],
                fixedIssues: [2656],
                owner: OLD,
                landed_at: '2026-12-01T20:20:00Z',
              },
            },
          ],
        });
        limited(t);
        recycle(t.deps, t.state);
        expect(runs(t)).toEqual([]);
      });

      test('a wake still in its grace is not followed by a replacement', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events: [newVerdict],
        });
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        limited(t);
        t.deps.now = () => new Date('2026-12-01T20:32:00Z');
        recycle(t.deps, t.state);
        expect(runs(t)).toEqual([]);
        expect(t.out.join('\n')).toContain('wake message still pending');
      });
    });

    test('a revived bundle keeps its claim on the parent when a member precedes it', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        task: '2656',
        handover: midTask,
        events: [
          {
            subject: 'issue:2000',
            state: 'open',
            by: 'collector:backlog',
            fields: { issue_parent: '2656' },
          },
          ...openIssueClaim,
          {
            subject: 'issue:2656',
            by: 'collector:backlog',
            fields: { bundle: true },
          },
          pendingHeartbeat,
        ],
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(mutating(t.calls)[0]).toContain('task=2656');
      const live = current(t.paths);
      expect(live.subjects['issue:2656'].fields.claimed_by).toBe(
        'backend-a:aaaaaaaa',
      );
      expect(live.subjects['issue:2000'].fields.claimed_by).toBeUndefined();
    });

    // A slow archive must not lose the handover: what the replacement owes
    // (the record, the claim, the owner marker, the roster) is finished by the
    // pass that finds the old session archived.
    test.each([
      ['lands by itself before the next pass', 'late'],
      ["is archived by the next pass's retry", 'retry'],
      ['lands after another slot took its claim', 'taken'],
      ['lands after its new session went away', 'gone'],
    ] as const)(
      'a builder whose old-session archive %s gets its claim, PR owner and roster then',
      (_, lands) => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          task: '2656',
          handover: midTask,
          events: [
            ...openIssueClaim,
            pendingHeartbeat,
            {
              subject: 'pr:2660',
              state: 'draft',
              role: 'backend-a',
              by: 'collector:github',
              fields: { owner: OLD, branch: 'backend-a/issue-2656-task' },
            },
          ],
        });
        const description = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n<!-- factory-owner-project: ${PROJECT_CONFIG.team} -->\n\nRefs: issue 2656\n\nExisting verification.`;
        const pull = {
          number: 2660,
          state: 'open',
          draft: true,
          body: description,
          head: {
            sha: 'a'.repeat(40),
            ref: 'backend-a/issue-2656-task',
            repo: { full_name: PRODUCT.repo },
          },
          base: { ref: PRODUCT.base },
          labels: [],
          updated_at: '2026-12-01T20:20:00Z',
        };
        const reply = (value: unknown) => ({
          code: 0,
          stderr: '',
          stdout: JSON.stringify(value),
        });
        const runner = t.deps.run;
        let pass = 1;
        let rosterRuns = 0;
        let edits = 0;
        t.deps.run = (command, args, options) => {
          if (command === 'paseo' && args[0] === 'archive' && args[1] === OLD) {
            t.calls.push([command, ...args]);
            return pass === 2 && lands === 'retry'
              ? reply('')
              : { code: 1, stdout: '', stderr: 'The operation timed out' };
          }
          if (
            lands === 'gone' &&
            pass === 2 &&
            command === 'paseo' &&
            args[0] === 'inspect' &&
            args[1] === NEW
          ) {
            const answer = runner(command, args, options);
            return {
              ...answer,
              code: 0,
              stdout: JSON.stringify({
                ...(answer.code === 0 ? JSON.parse(answer.stdout) : {}),
                Id: NEW,
                Archived: true,
              }),
            };
          }
          if (command === 'paseo' && args[0] === 'inspect' && args[1] === OLD) {
            const answer = runner(command, args, options);
            return pass === 2 && lands !== 'retry'
              ? {
                  ...answer,
                  stdout: JSON.stringify({
                    ...JSON.parse(answer.stdout),
                    Archived: true,
                  }),
                }
              : answer;
          }
          if (command === process.execPath && args[0] === 'roster') {
            rosterRuns++;
            const file = join(t.paths.root, 'roster.md');
            writeFileSync(file, readFileSync(file, 'utf8').replace(OLD, NEW));
          }
          if (pass === 2 && command === 'paseo' && args[0] === 'ls')
            return reply([
              {
                id: NEW,
                status: 'running',
                labels: {
                  team: PROJECT_CONFIG.team,
                  role: 'backend-a',
                  task: '2656',
                },
              },
              {
                id: LEAD,
                status: 'running',
                labels: { team: PROJECT_CONFIG.team, role: 'lead' },
              },
            ]);
          if (command === 'gh') {
            const path = `repos/${PRODUCT.repo}/pulls/${pull.number}`;
            if (
              args[1] === `repos/${PRODUCT.repo}/pulls?state=open&per_page=100`
            )
              return reply([pull]);
            if (args[1] === path) return reply(pull);
            if (
              args[1] === '--method' &&
              args[2] === 'PATCH' &&
              args[3] === path
            ) {
              pull.body = JSON.parse(options?.input ?? '').body;
              edits++;
              return reply(pull);
            }
            if (args[1]?.includes('/comments?')) return reply([]);
          }
          return runner(command, args, options);
        };
        // The first pass starts the new session; the old one's archive is
        // left pending, so nothing that needs it has run yet.
        expect(recycle(t.deps, t.state)).toBe('done');
        expect(t.out.at(-1)).toMatch(
          /^recycle unfinished: 1 step: pending: backend-a: the old session 3c7d9fd3 is not archived yet: .* \(then owed: the replacement record, the claim on issue:2656, the owner transfer, the roster\)$/,
        );
        expect(current(t.paths).subjects['issue:2656'].fields.claimed_by).toBe(
          'backend-a:3c7d9fd3',
        );
        expect(edits).toBe(0);
        expect(rosterRuns).toBe(0);
        expect(existsSync(join(t.paths.root, 'recycle-replaced.json'))).toBe(
          false,
        );
        // The next pass finds it archived and finishes the replacement.
        pass = 2;
        t.deps.now = () => new Date('2026-12-01T20:35:00Z');
        if (lands === 'taken')
          // The old session released the claim, and another slot claimed the issue.
          record(t.paths, () => ({
            by: 'backend-b:bbbbbbbb',
            op: 'set',
            subject: 'issue:2656',
            fields: {
              claimed_by: 'backend-b:bbbbbbbb',
              claim_until: '2026-12-01T23:00:00Z',
            },
          }));
        t.out.length = 0;
        expect(recycle(t.deps, current(t.paths)), t.out.join('\n')).not.toBe(
          'failed',
        );
        if (lands === 'gone') {
          expect(t.out).toContain(
            'issue:2656: the claim was NOT handed over (the new session is archived)',
          );
          expect(
            current(t.paths).subjects['issue:2656'].fields.claimed_by,
          ).toBe('backend-a:3c7d9fd3');
          expect(edits).toBe(0);
          return;
        }
        if (lands === 'taken') {
          expect(t.out).toContain(
            'issue:2656: the claim was NOT handed over (the claim is now held by backend-b:bbbbbbbb)',
          );
          expect(
            current(t.paths).subjects['issue:2656'].fields.claimed_by,
          ).toBe('backend-b:bbbbbbbb');
          expect(edits).toBe(0);
          return;
        }
        expect(t.out).toContain(
          lands === 'late'
            ? 'backend-a: the old session 3c7d9fd3 was archived late: its archive call failed (The operation timed out)'
            : 'backend-a: the old session 3c7d9fd3 is archived on its retry',
        );
        expect(t.out).toContain(
          'backend-a: the old session 3c7d9fd3 is archived: finishing its replacement by aaaaaaaa',
        );
        expect(t.out).toContain('issue:2656: its claim goes to aaaaaaaa');
        expect(current(t.paths).subjects['issue:2656'].fields.claimed_by).toBe(
          'backend-a:aaaaaaaa',
        );
        expect(edits).toBe(1);
        expect(pull.body).toBe(
          description
            .replace(OLD, NEW)
            .replace(
              `project: ${PROJECT_CONFIG.team} -->`,
              `project: ${projectMarkerValue(PROJECT_CONFIG.team)} -->`,
            ),
        );
        expect(rosterRuns).toBe(1);
        const replaced = JSON.parse(
          readFileSync(join(t.paths.root, 'recycle-replaced.json'), 'utf8'),
        );
        expect(replaced.at(-1)).toMatchObject({ old: OLD, next: NEW });
        expect(replaced.at(-1).transfer).toBeUndefined();
        expect(
          JSON.parse(
            readFileSync(
              join(t.paths.root, 'recycle-pending-archives.json'),
              'utf8',
            ),
          ),
        ).toEqual([]);
      },
    );

    test.each([
      'success',
      'patch failure',
      'list failure',
      'bounded list',
      'roster failure',
      'adoption exception',
      'claim released',
      'authorization replay',
      'authorization without event',
    ] as const)(
      'revival transfers the old builder’s PR marker with its claim (%s)',
      (scenario) => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          task: '2656',
          handover: midTask,
          events: [
            ...openIssueClaim,
            pendingHeartbeat,
            {
              subject: 'pr:2660',
              state: 'draft',
              role: 'backend-a',
              by: 'collector:github',
              fields: { owner: OLD, branch: 'backend-a/issue-2656-task' },
            },
          ],
        });
        // The retry cases deliberately lack the branch-issue plus body-reference
        // shape of the merge recovery path. Recycle must remember the transfer.
        const description = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n<!-- factory-owner-project: ${PROJECT_CONFIG.team} -->\n\n${scenario === 'success' ? 'Refs: issue 2656\n\n' : ''}Existing verification.`;
        const pull = {
          number: 2660,
          state: 'open',
          draft: true,
          body: description,
          head: {
            sha: 'a'.repeat(40),
            ref:
              scenario === 'success'
                ? 'backend-a/issue-2656-task'
                : 'backend-a/work',
            repo: { full_name: PRODUCT.repo },
          },
          base: { ref: PRODUCT.base },
          labels: [],
          updated_at: '2026-12-01T20:20:00Z',
        };
        const runner = t.deps.run;
        let replaced = false;
        let failTransfer = scenario !== 'success';
        let listedRecipient = NEW;
        let rosterAttempts = 0;
        let edits = 0;
        const reply = (value: unknown) => ({
          code: 0,
          stderr: '',
          stdout: JSON.stringify(value),
        });
        t.deps.run = (command, args, options) => {
          if (command === process.execPath && args[0] === 'roster') {
            rosterAttempts++;
            replaced = true;
            if (scenario === 'roster failure' && failTransfer)
              return { code: 1, stdout: '', stderr: 'roster unavailable' };
            const file = join(t.paths.root, 'roster.md');
            writeFileSync(file, readFileSync(file, 'utf8').replace(OLD, NEW));
          }
          if (replaced && command === 'paseo' && args[0] === 'ls')
            return reply([
              {
                id: listedRecipient,
                status: 'running',
                labels: {
                  team: PROJECT_CONFIG.team,
                  role: 'backend-a',
                  task: '2656',
                },
              },
              {
                id: LEAD,
                status: 'running',
                labels: { team: PROJECT_CONFIG.team, role: 'lead' },
              },
            ]);
          if (command === 'gh') {
            const path = `repos/${PRODUCT.repo}/pulls/${pull.number}`;
            const page =
              /^repos\/[^?]+\/pulls\?state=open&per_page=100(?:&page=(\d+))?$/.exec(
                args[1] ?? '',
              );
            if (page && args[1]!.startsWith(`repos/${PRODUCT.repo}/pulls?`)) {
              if (scenario === 'list failure' && replaced && failTransfer)
                return { code: 1, stdout: '', stderr: 'list unreadable' };
              // A list that does not fit the pages it is read in: every page
              // comes back full.
              if (scenario === 'bounded list' && replaced && failTransfer) {
                const offset = (Number(page[1] ?? 1) - 1) * 100;
                return reply(
                  Array.from({ length: 100 }, (_, i) => ({
                    ...pull,
                    number: pull.number + offset + i,
                  })),
                );
              }
              if (page[1]) return reply([]);
              return reply([pull]);
            }
            if (args[1] === path) return reply(pull);
            if (
              args[1] === '--method' &&
              args[2] === 'PATCH' &&
              args[3] === path
            ) {
              expect(replaced).toBe(true);
              if (
                [
                  'patch failure',
                  'claim released',
                  'authorization replay',
                  'authorization without event',
                ].includes(scenario) &&
                failTransfer
              )
                return { code: 1, stdout: '', stderr: 'PATCH refused' };
              if (scenario === 'adoption exception' && failTransfer)
                throw new Error('adoption interrupted');
              pull.body = JSON.parse(options?.input ?? '').body;
              edits++;
              return reply(pull);
            }
            if (args[1]?.includes('/comments?')) return reply([]);
          }
          return runner(command, args, options);
        };
        expect(recycle(t.deps, t.state)).toBe(
          scenario === 'success' ? 'done' : 'failed',
        );
        if (scenario !== 'success') {
          expect(edits).toBe(0);
          expect(pull.body).toBe(description);
          expect(
            JSON.parse(
              readFileSync(join(t.paths.root, 'recycle-replaced.json'), 'utf8'),
            )[0]?.transfer,
          ).toMatchObject({
            role: 'backend-a',
            claim: 'issue:2656',
            authorized: true,
          });
          expect(t.out.join('\n')).toContain('owner transfer incomplete');
          expect(t.out.at(-1)).toMatch(
            /^recycle failed: 1 step: backend-a \([0-9a-f]{8}\) owner transfer incomplete: ./,
          );
          failTransfer = false;
          if (scenario === 'roster failure') {
            const file = join(t.paths.root, 'roster.md');
            writeFileSync(file, readFileSync(file, 'utf8').replace(OLD, NEW));
          }
          if (scenario === 'claim released') {
            const rosterFile = join(t.paths.root, 'roster.md');
            listedRecipient = 'bbbbbbbb-1111-4222-8333-444444444444';
            writeFileSync(
              rosterFile,
              readFileSync(rosterFile, 'utf8').replace(NEW, listedRecipient),
            );
            expect(
              record(
                t.paths,
                () => ({
                  by: 'backend-a:aaaaaaaa',
                  op: 'set',
                  subject: 'issue:2656',
                  fields: {
                    claimed_by: null,
                    claimed_at: null,
                    claim_until: null,
                  },
                }),
                { now: t.deps.now },
              ).written,
            ).toBe(true);
          }
          if (
            scenario === 'authorization replay' ||
            scenario === 'authorization without event'
          ) {
            const file = join(t.paths.root, 'recycle-replaced.json');
            const entries = JSON.parse(readFileSync(file, 'utf8'));
            entries[0].transfer.authorized = false;
            if (scenario === 'authorization without event')
              entries[0].at = '2026-12-01T20:29:00Z';
            writeFileSync(file, JSON.stringify(entries));
          }
          t.deps.now = () => new Date('2026-12-01T20:35:00Z');
          const beforeRoster = rosterAttempts;
          recycle(t.deps, current(t.paths));
          if (
            scenario === 'claim released' ||
            scenario === 'authorization without event'
          ) {
            expect(rosterAttempts).toBe(beforeRoster);
            expect(edits).toBe(0);
            expect(pull.body).toBe(description);
            expect(
              JSON.parse(
                readFileSync(
                  join(t.paths.root, 'recycle-replaced.json'),
                  'utf8',
                ),
              )[0]?.transfer,
            ).toBeUndefined();
            return;
          }
        }
        expect(edits, t.out.join('\n')).toBe(1);
        expect(pull.body).toBe(
          description
            .replace(OLD, NEW)
            .replace(
              `project: ${PROJECT_CONFIG.team} -->`,
              `project: ${projectMarkerValue(PROJECT_CONFIG.team)} -->`,
            ),
        );
        expect(current(t.paths).subjects['issue:2656'].fields.claimed_by).toBe(
          'backend-a:aaaaaaaa',
        );
        expect(
          JSON.parse(
            readFileSync(join(t.paths.root, 'recycle-replaced.json'), 'utf8'),
          )[0]?.transfer,
        ).toBeUndefined();
      },
    );

    test('a builder whose launch Paseo refused takes its late session, with the claim and the PR owner moved to it', () => {
      const LATE_ID = 'dddddddd-1111-4222-8333-444444444444';
      const LATE_WS = 'wks_00000000000000dd';
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        task: '2656',
        handover: midTask,
        inspectedBy: {
          [LATE_ID]: { Id: LATE_ID, CreatedAt: '2026-12-01T20:33:00Z' },
        },
        events: [
          ...openIssueClaim,
          pendingHeartbeat,
          {
            subject: 'pr:2660',
            state: 'draft',
            role: 'backend-a',
            by: 'collector:github',
            fields: { owner: OLD, branch: 'backend-a/issue-2656-task' },
          },
        ],
      });
      const description = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n<!-- factory-owner-project: ${PROJECT_CONFIG.team} -->\n\nRefs: issue 2656\n\nExisting verification.`;
      const pull = {
        number: 2660,
        state: 'open',
        draft: true,
        body: description,
        head: {
          sha: 'a'.repeat(40),
          ref: 'backend-a/issue-2656-task',
          repo: { full_name: PRODUCT.repo },
        },
        base: { ref: PRODUCT.base },
        labels: [],
        updated_at: '2026-12-01T20:20:00Z',
      };
      const reply = (value: unknown) => ({
        code: 0,
        stderr: '',
        stdout: JSON.stringify(value),
      });
      const runner = t.deps.run;
      let runs = 0;
      let refuse = true;
      let appeared: PaseoAgent | undefined = undefined;
      let replaced = false;
      let edits = 0;
      t.deps.run = (command, args, options) => {
        if (command === 'paseo' && args[0] === 'run') {
          runs++;
          // The provider stalls: Paseo gives up on the create.
          if (refuse)
            return { code: 1, stdout: '', stderr: 'create timed out' };
        }
        if (command === process.execPath && args[0] === 'roster') {
          replaced = true;
          const file = join(t.paths.root, 'roster.md');
          writeFileSync(file, readFileSync(file, 'utf8').replace(OLD, LATE_ID));
        }
        if (command === 'paseo' && args[0] === 'ls' && appeared) {
          const plain = runner(command, args, options);
          const listed = JSON.parse(plain.stdout) as PaseoAgent[];
          // The late session is in a workspace only the global listing shows;
          // once it is the seat, the old one is gone from the list.
          const others = listed.filter((one) => !replaced || one.id !== OLD);
          return reply(
            args.includes('--global') || replaced
              ? [...others, appeared]
              : others,
          );
        }
        if (command === 'gh') {
          const path = `repos/${PRODUCT.repo}/pulls/${pull.number}`;
          if (args[1] === `repos/${PRODUCT.repo}/pulls?state=open&per_page=100`)
            return reply([pull]);
          if (args[1] === path) return reply(pull);
          if (
            args[1] === '--method' &&
            args[2] === 'PATCH' &&
            args[3] === path
          ) {
            pull.body = JSON.parse(options?.input ?? '').body;
            edits++;
            return reply(pull);
          }
          if (args[1]?.includes('/comments?')) return reply([]);
        }
        return runner(command, args, options);
      };

      // The first pass: the launch is refused and remembered.
      recycle(t.deps, t.state);
      expect(runs).toBe(1);
      const [late] = JSON.parse(
        readFileSync(join(t.paths.root, 'recycle-late-starts.json'), 'utf8'),
      ) as { cwd: string; task?: string; at: string }[];
      expect(late).toMatchObject({ role: 'backend-a', task: '2656' });
      expect(edits).toBe(0);

      // Minutes later the session appears, only in the global listing.
      refuse = false;
      appeared = {
        id: LATE_ID,
        name: 'late',
        status: 'running',
        createdAt: '2026-12-01T20:33:00Z',
        cwd: late!.cwd,
        workspaceId: LATE_WS,
        labels: { team: PROJECT_CONFIG.team, role: 'backend-a', task: '2656' },
        provider: 'claude/claude-sonnet-5-6',
      };
      t.deps.now = () => new Date('2026-12-01T20:35:00Z');
      t.out.length = 0;
      const result = recycle(t.deps, current(t.paths));
      expect(result, t.out.join('\n')).toBe('done');
      // No second launch: the late session is the replacement.
      expect(runs).toBe(1);
      expect(t.out.join('\n')).toContain(
        `recycled backend-a: late start ${LATE_ID.slice(0, 8)}`,
      );
      expect(
        JSON.parse(
          readFileSync(join(t.paths.root, 'recycle-replaced.json'), 'utf8'),
        ).at(-1),
      ).toMatchObject({ old: OLD, next: LATE_ID });
      // The claim and the PR owner marker are the late session's.
      expect(current(t.paths).subjects['issue:2656'].fields.claimed_by).toBe(
        `backend-a:${LATE_ID.slice(0, 8)}`,
      );
      expect(edits).toBe(1);
      expect(pull.body).toBe(
        description
          .replace(OLD, LATE_ID)
          .replace(
            `project: ${PROJECT_CONFIG.team} -->`,
            `project: ${projectMarkerValue(PROJECT_CONFIG.team)} -->`,
          ),
      );
    });

    test('a builder refuses a late session whose task label is not its launch’s, once, and moves nothing to it', () => {
      const LATE_ID = 'dddddddd-1111-4222-8333-444444444444';
      const LATE_WS = 'wks_00000000000000dd';
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        task: '2656',
        handover: midTask,
        inspectedBy: {
          [LATE_ID]: { Id: LATE_ID, CreatedAt: '2026-12-01T20:33:00Z' },
        },
        events: [
          ...openIssueClaim,
          pendingHeartbeat,
          {
            subject: 'pr:2660',
            state: 'draft',
            role: 'backend-a',
            by: 'collector:github',
            fields: { owner: OLD, branch: 'backend-a/issue-2656-task' },
          },
        ],
      });
      const description = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n<!-- factory-owner-project: ${PROJECT_CONFIG.team} -->\n\nRefs: issue 2656\n\nExisting verification.`;
      const pull = {
        number: 2660,
        state: 'open',
        draft: true,
        body: description,
        head: {
          sha: 'a'.repeat(40),
          ref: 'backend-a/issue-2656-task',
          repo: { full_name: PRODUCT.repo },
        },
        base: { ref: PRODUCT.base },
        labels: [],
        updated_at: '2026-12-01T20:20:00Z',
      };
      const reply = (value: unknown) => ({
        code: 0,
        stderr: '',
        stdout: JSON.stringify(value),
      });
      const runner = t.deps.run;
      let runs = 0;
      let refuse = true;
      let appeared: PaseoAgent | undefined = undefined;
      let replaced = false;
      let edits = 0;
      t.deps.run = (command, args, options) => {
        if (command === 'paseo' && args[0] === 'run') {
          runs++;
          // The provider stalls: Paseo gives up on the create.
          if (refuse)
            return { code: 1, stdout: '', stderr: 'create timed out' };
        }
        if (command === process.execPath && args[0] === 'roster') {
          replaced = true;
          const file = join(t.paths.root, 'roster.md');
          writeFileSync(file, readFileSync(file, 'utf8').replace(OLD, LATE_ID));
        }
        if (command === 'paseo' && args[0] === 'ls' && appeared) {
          const plain = runner(command, args, options);
          const listed = JSON.parse(plain.stdout) as PaseoAgent[];
          // The late session is in a workspace only the global listing shows;
          // once it is the seat, the old one is gone from the list.
          const others = listed.filter((one) => !replaced || one.id !== OLD);
          return reply(
            args.includes('--global') || replaced
              ? [...others, appeared]
              : others,
          );
        }
        if (command === 'gh') {
          const path = `repos/${PRODUCT.repo}/pulls/${pull.number}`;
          if (args[1] === `repos/${PRODUCT.repo}/pulls?state=open&per_page=100`)
            return reply([pull]);
          if (args[1] === path) return reply(pull);
          if (
            args[1] === '--method' &&
            args[2] === 'PATCH' &&
            args[3] === path
          ) {
            pull.body = JSON.parse(options?.input ?? '').body;
            edits++;
            return reply(pull);
          }
          if (args[1]?.includes('/comments?')) return reply([]);
        }
        return runner(command, args, options);
      };

      // The first pass: the launch is refused and remembered.
      recycle(t.deps, t.state);
      expect(runs).toBe(1);
      const [late] = JSON.parse(
        readFileSync(join(t.paths.root, 'recycle-late-starts.json'), 'utf8'),
      ) as { cwd: string; task?: string; at: string }[];
      expect(late).toMatchObject({ role: 'backend-a', task: '2656' });
      expect(edits).toBe(0);

      // The record names another issue than the one the seat launches for.
      writeFileSync(
        join(t.paths.root, 'recycle-late-starts.json'),
        JSON.stringify([{ ...late, task: '2655' }]),
      );
      refuse = false;
      appeared = {
        id: LATE_ID,
        name: 'late',
        status: 'running',
        createdAt: '2026-12-01T20:33:00Z',
        cwd: late!.cwd,
        workspaceId: LATE_WS,
        labels: { team: PROJECT_CONFIG.team, role: 'backend-a', task: '2655' },
        provider: 'claude/claude-sonnet-5-6',
      };
      t.deps.now = () => new Date('2026-12-01T20:35:00Z');
      t.out.length = 0;
      recycle(t.deps, current(t.paths));
      expect(runs).toBe(1);
      expect(t.out.join('\n')).toContain(
        `REFUSED: backend-a: a late start ${LATE_ID.slice(0, 8)} runs for issue 2655, not issue 2656: archive it or assign it by hand`,
      );
      expect(t.out.join('\n')).not.toContain('recycled backend-a: late start');
      // Refused once: the record ends; nothing moved to the session.
      expect(
        JSON.parse(
          readFileSync(join(t.paths.root, 'recycle-late-starts.json'), 'utf8'),
        ),
      ).toEqual([]);
      expect(edits).toBe(0);
      expect(pull.body).toBe(description);
      expect(current(t.paths).subjects['issue:2656'].fields.claimed_by).toBe(
        'backend-a:3c7d9fd3',
      );
    });

    test('revives a closed builder when an open PR has a new verdict or a heartbeat is pending', () => {
      const withPr = setup({
        role: 'backend-a',
        status: 'closed',
        handover: midTask,
        events: [newVerdict],
      });
      const head = 'a'.repeat(40);
      const number = 2660;
      const pull = {
        number,
        state: 'open',
        draft: false,
        head: {
          sha: head,
          ref: 'backend-a/issue-2656',
          repo: { full_name: PRODUCT.repo },
        },
        updated_at: '2026-12-01T20:20:00Z',
      };
      const runPr = withPr.deps.run;
      withPr.deps.run = (command, args) => {
        const replies: Record<string, unknown> = {
          [`repos/${PRODUCT.repo}/pulls?state=open&per_page=100`]: [pull],
          [`repos/${FACTORY.repo}/pulls?state=open&per_page=100`]: [],
          [`repos/${PRODUCT.repo}/pulls/${number}`]: pull,
          [`repos/${PRODUCT.repo}/issues/${number}/comments?per_page=100&page=1`]:
            [
              {
                id: 7650630293,
                user: { login: PRODUCT.owner },
                created_at: pull.updated_at,
                body: `### G5 review of #${number} at ${head}\n\n**CHANGES**`,
              },
              {
                id: 7650630294,
                user: { login: PRODUCT.owner },
                created_at: pull.updated_at,
                body: `g6-approved ${head}`,
              },
            ],
        };
        const value = command === 'gh' ? replies[args[1] ?? ''] : undefined;
        return value === undefined
          ? runPr(command, args)
          : { code: 0, stderr: '', stdout: JSON.stringify(value) };
      };
      expect(recycle(withPr.deps, withPr.state)).toBe('idle');
      expect(mutating(withPr.calls)).toEqual([]);
      const prSends = withPr.calls.filter((call) => call[1] === 'send');
      expect(prSends).toHaveLength(1);
      expect(prSends[0]?.[2]).toBe(OLD);
      expect(prSends[0]?.[3]).toContain(
        'Pull request #2660 has new activity (review).',
      );
      expect(prSends[0]?.[3]).toContain(
        `G5 CHANGES 2026-12-01T20:20:00.000Z (https://github.com/${PRODUCT.repo}/pull/2660#issuecomment-7650630293)`,
      );
      expect(prSends[0]?.[3]).toContain(
        `G6 APPROVE 2026-12-01T20:20:00.000Z (https://github.com/${PRODUCT.repo}/pull/2660#issuecomment-7650630294)`,
      );
      // If it stays closed for the next tick, replace from its handover once.
      withPr.deps.now = () => new Date('2026-12-01T20:40:00Z');
      expect(recycle(withPr.deps, withPr.state)).toBe('done');
      expect(withPr.out.join('\n')).toContain(
        'closed while holding pr: wake did not reload it, revived from its handover',
      );
      expect(withPr.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
      expect(mutating(withPr.calls)[0]?.at(-1)).toContain(
        'Pull request #2660 has new activity (review).',
      );
      expect(mutating(withPr.calls)[0]?.at(-1)).toContain(
        `G5 CHANGES 2026-12-01T20:20:00.000Z (https://github.com/${PRODUCT.repo}/pull/2660#issuecomment-7650630293)`,
      );
      expect(mutating(withPr.calls)[0]?.at(-1)).toContain(
        `G6 APPROVE 2026-12-01T20:20:00.000Z (https://github.com/${PRODUCT.repo}/pull/2660#issuecomment-7650630294)`,
      );

      const withBeat = setup({
        role: 'backend-a',
        status: 'closed',
        handover: midTask,
        events: [
          {
            subject: 'agent:backend-a',
            state: 'gone',
            by: 'collector:paseo',
            fields: { agent: OLD, status: 'closed', heartbeats: 1 },
          },
        ],
      });
      expect(recycle(withBeat.deps, withBeat.state)).toBe('done');
      expect(withBeat.out.join('\n')).toContain(
        'closed while holding heartbeat: revived from its handover',
      );
    });

    test('ignores a heartbeat recorded for a different session ID', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        handover: midTask,
        events: [
          {
            subject: 'agent:backend-a',
            state: 'gone',
            by: 'collector:paseo',
            fields: { agent: NEW, status: 'closed', heartbeats: 2 },
          },
        ],
      });
      expect(closedWork(t.state, 'backend-a', OLD, t.deps.now())).toEqual([]);
      recycle(t.deps, t.state);
      // Not revived: with no task left it is the task runner's to archive.
      expect(t.calls.filter((call) => call[1] === 'run')).toEqual([]);
    });

    test('revives a closed builder with a stale RECYCLE-OK line without messaging the closed session first', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        handover: 'RECYCLE-OK issue:2656 2026-12-01T18:00:00Z\n',
        events: [...openIssueClaim, pendingHeartbeat],
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(t.calls.filter((call) => call[1] === 'send')).toEqual([]);
      expect(mutating(t.calls).map((call) => call[1])).toEqual([
        'run',
        'archive',
      ]);
    });

    test('does not revive a closed builder with no work: the task runner archives it as finished', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        handover: midTask,
        events: [
          {
            subject: 'pr:2660',
            state: 'landed',
            role: 'backend-a',
            by: 'collector:github',
          },
          {
            subject: 'pr:2661',
            state: 'closed',
            role: 'backend-a',
            by: 'collector:github',
          },
          {
            subject: 'agent:backend-a',
            state: 'gone',
            by: 'collector:paseo',
            fields: { agent: OLD, status: 'closed', heartbeats: 0 },
          },
        ],
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(mutating(t.calls)).toEqual([['paseo', 'archive', OLD]]);
      expect(t.out.join('\n')).toContain(
        'archived backend-a (3c7d9fd3): its task is finished',
      );
    });

    test('a legacy builder stop does not suppress revival when the builder holds work', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        handover: midTask,
        events: [
          ...openIssueClaim,
          {
            subject: 'agent:backend-a',
            state: 'gone',
            by: 'collector:paseo',
            fields: { agent: OLD, status: 'closed', heartbeats: 1 },
          },
        ],
      });
      writeFileSync(
        join(t.paths.root, 'roster.md'),
        [
          '## Roster',
          '| Role | Agent ID | Model |',
          '| --- | --- | --- |',
          `| Lead | ${LEAD} | Claude |`,
          `| Backend A | ${OLD} | Claude |`,
          '',
          '',
        ].join('\n'),
      );
      saveSeatState(t.paths.root, [
        {
          role: 'backendA',
          action: 'stop',
          at: new Date(NOW).toISOString(),
          reason: 'paused by the operator',
        },
      ]);
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(mutating(t.calls)[0]).toContain('task=2656');
      expect(mutating(t.calls)[1]).toEqual(['paseo', 'archive', OLD]);
    });

    test('aborts revival if the closed session wakes before the fresh session list', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        laterStatus: 'idle',
        handover: midTask,
        events: [
          {
            subject: 'agent:backend-a',
            state: 'gone',
            by: 'collector:paseo',
            fields: { agent: OLD, status: 'closed', heartbeats: 1 },
          },
        ],
      });
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out.join('\n')).toContain('it is no longer closed');
    });

    test.each([
      ['reviewer', 'g5'],
      ['security', 'g6'],
    ])(
      'keeps the normal RECYCLE-OK replacement path when a closed %s has a valid line',
      (label, role) => {
        const t = setup({
          role: label,
          status: 'closed',
          events: [
            { subject: 'issue:790', state: 'closed', by: 'collector:backlog' },
            {
              subject: 'pr:2660',
              state: 'approved',
              role,
              by: 'collector:github',
            },
          ],
        });
        expect(recycle(t.deps, t.state)).toBe('done');
        const [run] = mutating(t.calls);
        expect(run?.at(-1)).not.toContain('closed mid-task');
        expect(t.out.join('\n')).not.toContain('revived from its handover');
      },
    );

    test('does not transfer a claim on a closed issue when reviving for an open PR', () => {
      const t = setup({
        role: 'backend-a',
        status: 'closed',
        handover: midTask,
        events: [
          { subject: 'issue:2655', state: 'closed', by: 'collector:backlog' },
          {
            subject: 'issue:2655',
            by: 'backend-a:3c7d9fd3',
            fields: {
              claimed_by: 'backend-a:3c7d9fd3',
              claim_until: '2026-12-01T23:00:00Z',
            },
          },
          newVerdict,
        ],
      });
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
      expect(mutating(t.calls)).toEqual([]);
      // When the wake fails on the next tick and triggers replacement, the
      // closed issue's claim is still not transferred.
      t.deps.now = () => new Date('2026-12-01T20:40:00Z');
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(current(t.paths).subjects['issue:2655'].fields.claimed_by).toBe(
        'backend-a:3c7d9fd3',
      );
    });

    test('revives a closed standing role holding a pending heartbeat from its plain handover', () => {
      const G = '66666666-1111-4222-8333-444444444444';
      const t = setup({
        handover: null,
        others: [{ id: G, role: 'security', status: 'closed' }],
        events: [
          {
            subject: 'agent:g6',
            state: 'gone',
            by: 'collector:paseo',
            fields: { agent: G, status: 'closed', heartbeats: 1 },
          },
        ],
      });
      writeFileSync(
        join(t.paths.root, 'roster.md'),
        [
          '## Roster',
          '| Role | Agent ID | Model |',
          '| --- | --- | --- |',
          `| Lead | ${LEAD} | Claude |`,
          `| G6 security reviewer | ${G} | Claude Opus 5.6 |`,
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(t.paths.root, 'handover', 'g6.md'),
        'Reviewing pr:3400 at head abc.\n',
      );
      expect(recycle(t.deps, t.state)).toBe('done');
      const [run, archive] = mutating(t.calls);
      expect(run?.at(-1)).toBe(
        promptFor('security', t.paths.root, 'g6.md', false, true) + instruction,
      );
      expect(run?.at(-1)).toContain(
        'Your predecessor closed mid-task without handing over',
      );
      expect(run?.at(-1)).not.toContain('Remove the RECYCLE-OK first line');
      expect(archive).toEqual(['paseo', 'archive', G]);
    });

    describe('waking a Paseo-collected builder holding an open PR (issue 395)', () => {
      test('leaves a collected session holding an open ready PR untouched when there is no new activity', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events: [
            ...openIssueClaim,
            { ...newVerdict, state: 'review', ts: '2026-12-01T19:50:00Z' },
          ],
        });
        const run = t.deps.run;
        t.deps.run = (command, args) =>
          command === 'gh' &&
          args[1] === `repos/${PRODUCT.repo}/pulls?state=open&per_page=100`
            ? {
                code: 0,
                stderr: '',
                stdout: JSON.stringify([
                  {
                    number: 2660,
                    draft: false,
                    updated_at: '2026-12-01T19:50:00Z',
                    body: `<!-- factory-owner: ${OLD} -->\nRefs: issue 2656`,
                    head: {
                      sha: 'a'.repeat(40),
                      ref: 'backend-a/issue-2656',
                      repo: { full_name: PRODUCT.repo },
                    },
                  },
                ]),
              }
            : run(command, args);
        expect(recycle(t.deps, t.state)).toBe('idle');
        t.deps.now = () => new Date('2026-12-01T20:40:00Z');
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toEqual([]);
        expect(mutating(t.calls)).toEqual([]);
        expect(
          t.out.filter((line) =>
            line.includes('asleep: holding claim,pr, nothing new'),
          ),
        ).toHaveLength(2);
      });

      test.each([
        'approval',
        'changes',
        'partial wake',
        'archived owner',
        'child owner',
      ])('quiet PR wake: %s', (kind) => {
        const sha = 'a'.repeat(40);
        const owner = {
          owner: OLD,
          owner_role: 'backend-a',
          branch: 'backend-a/issue-2656-task',
          refs: ['issue:2656'],
        };
        const changes = {
          ...newVerdict,
          state: 'review',
          sha,
          fields: {
            ...owner,
            g5Verdict: 'changes',
            headReviews: [
              {
                head: sha,
                reviewer: 'G5',
                word: 'CHANGES',
                id: 1234,
                at: newVerdict.ts,
              },
            ],
          },
        };
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events:
            kind === 'changes'
              ? [
                  ...openIssueClaim,
                  {
                    ...changes,
                    state: 'review',
                    ts: '2026-12-01T19:20:00Z',
                    fields: owner,
                  },
                  changes,
                ]
              : [newVerdict],
        });
        const runtime = runtimeFor(t.deps.run, { root: t.paths.root });
        let reads = 0;
        t.deps.runtime = {
          ...runtime,
          list: (scope) => {
            reads++;
            return runtime
              .list(scope)
              .filter(
                (one) =>
                  !(kind === 'partial wake' && reads > 1 && one.id === LEAD),
              )
              .map((one) => ({
                ...one,
                status: 'closed',
                ...(reads > 1 && one.id === OLD && kind === 'archived owner'
                  ? { archivedAt: NOW }
                  : {}),
                ...(reads > 1 && one.id === OLD && kind === 'child owner'
                  ? { labels: { ...one.labels, 'paseo.parent-agent-id': LEAD } }
                  : {}),
              }));
          },
        };
        // Supply a real owner marker, matching head and open linked issue.
        // Losing ownership on the first read used to release this claim.
        const run = t.deps.run;
        t.deps.run = (command, args, options) => {
          if (command === 'gh' && args[1]?.endsWith('/issues/2656'))
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                number: 2656,
                state: 'open',
                labels: [{ name: 'role:backend' }],
                title: 'Task',
              }),
            };
          if (command === 'gh' && args[1]?.endsWith('/pulls/2660')) {
            t.calls.push([command, ...args]);
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                number: 2660,
                draft: false,
                state: 'open',
                body: `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n<!-- factory-owner-project: ${PROJECT_CONFIG.team} -->\n\nRefs: issue 2656\n\nExisting verification.`,
                head: {
                  sha,
                  ref: changes.fields.branch,
                  repo: { full_name: PRODUCT.repo },
                },
                base: { ref: PRODUCT.base },
                labels: [],
                updated_at: newVerdict.ts,
              }),
            };
          }
          return run(command, args, options);
        };
        recycle(t.deps, t.state);
        if (kind === 'changes') {
          expect(t.state.subjects['pr:2660']!.state).toBe('review');
          const after = current(t.paths);
          expect(after.subjects['issue:2656']!.fields.claimed_by).toBe(
            'backend-a:3c7d9fd3',
          );
          expect(after.subjects['pr:2660']!.fields.pr_recovery).toBeUndefined();
          expect(t.calls.some((call) => call[2]?.endsWith('/pulls/2660'))).toBe(
            false,
          );
        }
        expect(
          t.calls.filter((call) => call[1] === 'send').map((call) => call[2]),
          t.out.join('\n'),
        ).toEqual(kind === 'approval' || kind === 'changes' ? [OLD] : []);
        if (kind !== 'approval' && kind !== 'changes')
          expect(reads).toBeGreaterThan(1);
        expect(mutating(t.calls)).toEqual([]);
      });

      test('wakes a collected session holding an open PR with one message on new activity and does not replace it once awake', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events: [newVerdict],
        });
        let awake = false;
        const run = t.deps.run;
        t.deps.run = (command, args) => {
          const result = run(command, args);
          if (command === 'paseo' && args[0] === 'send' && result.code === 0)
            awake = true;
          if (command === 'paseo' && args[0] === 'ls' && awake) {
            const rows = (JSON.parse(result.stdout) as PaseoAgent[]).map(
              (row) => (row.id === OLD ? { ...row, status: 'idle' } : row),
            );
            return { ...result, stdout: JSON.stringify(rows) };
          }
          if (command === 'paseo' && args[0] === 'inspect' && awake) {
            const inspected = JSON.parse(result.stdout) as Inspected;
            if (inspected.Id === OLD)
              inspected.UpdatedAt = '2026-12-01T20:30:05Z';
            return { ...result, stdout: JSON.stringify(inspected) };
          }
          return result;
        };
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        expect(mutating(t.calls)).toEqual([]);
        expect(t.out.join('\n')).toContain(
          'woke backend-a (3c7d9fd3): sent message for pull request activity',
        );
        expect(existsSync(join(t.paths.root, 'recycle-wakes.json'))).toBe(true);
        // Next tick sees the session awake: clears pending wake, no replacement.
        t.deps.now = () => new Date('2026-12-01T20:40:00Z');
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        expect(mutating(t.calls)).toEqual([]);
        expect(
          JSON.parse(
            readFileSync(join(t.paths.root, 'recycle-wakes.json'), 'utf8'),
          ),
        ).toEqual({});
      });

      test('clears a pending wake without replacing when the session ran a turn and was later collected again', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events: [newVerdict],
        });
        let currentUpdatedAt = '2026-12-01T20:00:00Z';
        let items = [
          {
            messageId: 'msg-1',
            type: 'assistant_message',
            text: 'Waiting for review.',
          },
        ];
        const run = t.deps.run;
        t.deps.run = (command, args) => {
          const result = run(command, args);
          if (command === 'paseo' && args[0] === 'inspect') {
            const inspected = JSON.parse(result.stdout) as Inspected;
            if (inspected.Id === OLD) inspected.UpdatedAt = currentUpdatedAt;
            return { ...result, stdout: JSON.stringify(inspected) };
          }
          if (command === 'paseo' && args[0] === 'logs' && args[1] === OLD)
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({ agentId: OLD, items }),
            };
          return result;
        };
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        // Session woke, completed a new assistant turn at 20:32Z, then was
        // collected again before the next recycle pass saw it.
        currentUpdatedAt = '2026-12-01T20:32:00Z';
        items = [
          ...items,
          {
            messageId: 'msg-2',
            type: 'assistant_message',
            text: 'Checked review and updated PR.',
          },
        ];
        t.deps.now = () => new Date('2026-12-01T21:40:00Z');
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        expect(mutating(t.calls)).toEqual([]);
        expect(
          JSON.parse(
            readFileSync(join(t.paths.root, 'recycle-wakes.json'), 'utf8'),
          ),
        ).toEqual({});
      });

      test('replaces from handover when UpdatedAt changes after a wake message with no assistant turn', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events: [newVerdict],
        });
        let currentUpdatedAt = '2026-12-01T20:00:00Z';
        const items = [
          {
            messageId: 'msg-1',
            type: 'assistant_message',
            text: 'Waiting for review.',
          },
        ];
        const run = t.deps.run;
        t.deps.run = (command, args) => {
          const result = run(command, args);
          if (command === 'paseo' && args[0] === 'inspect') {
            const inspected = JSON.parse(result.stdout) as Inspected;
            if (inspected.Id === OLD) inspected.UpdatedAt = currentUpdatedAt;
            return { ...result, stdout: JSON.stringify(inspected) };
          }
          if (command === 'paseo' && args[0] === 'logs' && args[1] === OLD)
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({ agentId: OLD, items }),
            };
          return result;
        };
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        // Paseo bumped UpdatedAt on the send/reload attempt, but no assistant
        // turn ever ran and the session stayed closed.
        currentUpdatedAt = '2026-12-01T20:30:02Z';
        t.deps.now = () => new Date('2026-12-01T20:40:00Z');
        expect(recycle(t.deps, t.state)).toBe('done');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        expect(mutating(t.calls).map((call) => call[1])).toEqual([
          'run',
          'archive',
        ]);
        expect(mutating(t.calls)[0]?.at(-1)).toContain(
          'Pull request #2660 has new activity (review).',
        );
        expect(t.out.join('\n')).toContain(
          'closed while holding pr: wake did not reload it, revived from its handover',
        );
      });

      test('waits for the five-minute wake grace before replacing a session that is still closed', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events: [newVerdict],
        });
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        // Two minutes later (inside the 5-minute wake grace): do not send again
        // or replace while Paseo may still be reloading the runtime.
        t.deps.now = () => new Date('2026-12-01T20:32:00Z');
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        expect(mutating(t.calls)).toEqual([]);
        expect(t.out.join('\n')).toContain('wake message still pending');
        // Past the 5-minute grace: replace once from handover.
        t.deps.now = () => new Date('2026-12-01T20:40:00Z');
        expect(recycle(t.deps, t.state)).toBe('done');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        expect(mutating(t.calls).map((call) => call[1])).toEqual([
          'run',
          'archive',
        ]);
      });

      test.each([
        ['unreviewed mode', { mode: 'bypass' }],
        ['missing provider', { provider: null }],
        ['worktree outside reviewed roots', { cwd: '/' }],
      ] as const)(
        'refuses to wake a closed builder with %s on new PR activity',
        (_why, overrides) => {
          const t = setup({
            role: 'backend-a',
            status: 'closed',
            handover: midTask,
            updated: '2026-12-01T20:00:00Z',
            events: [newVerdict],
            ...overrides,
          });
          expect(recycle(t.deps, t.state)).toBe('refused');
          expect(t.calls.filter((call) => call[1] === 'send')).toEqual([]);
          expect(mutating(t.calls)).toEqual([]);
          expect(t.out.join('\n')).toContain('REFUSED: backend-a:');
        },
      );

      test('replaces from handover immediately when Paseo reports an error on the wake message', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events: [newVerdict],
        });
        const run = t.deps.run;
        t.deps.run = (command, args) => {
          const result = run(command, args);
          return command === 'paseo' && args[0] === 'send'
            ? { code: 1, stdout: '', stderr: 'failed to reload session' }
            : result;
        };
        expect(recycle(t.deps, t.state)).toBe('done');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        expect(mutating(t.calls).map((call) => call[1])).toEqual([
          'run',
          'archive',
        ]);
        expect(t.out.join('\n')).toContain(
          'wake failed: backend-a (3c7d9fd3): paseo send failed: failed to reload session; replacing from handover',
        );
        expect(t.out.join('\n')).toContain(
          'closed while holding pr: wake message failed, revived from its handover',
        );
      });

      test('replaces from handover on the next tick when the session stays closed after the wake message', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events: [newVerdict],
        });
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        expect(mutating(t.calls)).toEqual([]);
        // Still closed with the same UpdatedAt on the next tick: replace once.
        t.deps.now = () => new Date('2026-12-01T20:40:00Z');
        expect(recycle(t.deps, t.state)).toBe('done');
        expect(t.calls.filter((call) => call[1] === 'send')).toHaveLength(1);
        expect(mutating(t.calls).map((call) => call[1])).toEqual([
          'run',
          'archive',
        ]);
        expect(t.out.join('\n')).toContain(
          'closed while holding pr: wake did not reload it, revived from its handover',
        );
        expect(
          JSON.parse(
            readFileSync(join(t.paths.root, 'recycle-wakes.json'), 'utf8'),
          ),
        ).toEqual({});
      });

      test('dry mode reports a planned wake without sending, replacing or writing wake state', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          mode_: 'dry',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events: [newVerdict],
        });
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toEqual([]);
        expect(mutating(t.calls)).toEqual([]);
        expect(t.out.join('\n')).toContain(
          'DRY: would wake backend-a (3c7d9fd3) with a message',
        );
        expect(existsSync(join(t.paths.root, 'recycle-wakes.json'))).toBe(
          false,
        );
      });

      test('refuses to wake a closed session if fresh inspect shows it archived', () => {
        const t = setup({
          role: 'backend-a',
          status: 'closed',
          handover: midTask,
          updated: '2026-12-01T20:00:00Z',
          events: [newVerdict],
        });
        let inspects = 0;
        const run = t.deps.run;
        t.deps.run = (command, args) => {
          const result = run(command, args);
          if (command === 'paseo' && args[0] === 'inspect' && args[1] === OLD) {
            inspects++;
            if (inspects >= 2) {
              const inspected = JSON.parse(result.stdout) as Inspected;
              inspected.Archived = true;
              return { ...result, stdout: JSON.stringify(inspected) };
            }
          }
          return result;
        };
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(t.calls.filter((call) => call[1] === 'send')).toEqual([]);
        expect(mutating(t.calls)).toEqual([]);
        expect(t.out.join('\n')).toContain(
          'could not be confirmed as unarchived',
        );
      });
    });
  });
});

describe('daily desk replacement', () => {
  const decision = {
    op: 'ask',
    subject: 'ask:desk-decision',
    by: 'platform:abcd1234',
    fields: {
      for: 'owner',
      question: 'Which rollout?',
      answer_kind: 'choice',
      options: [
        { id: '1', label: 'Pilot' },
        { id: '2', label: 'Wait' },
      ],
    },
  };
  function desk(options: Options = {}) {
    const t = setup({
      role: 'lead',
      created: '2026-11-30T20:00:00Z',
      updated: '2026-12-01T19:50:00Z',
      handover: '# Desk\n\nTake up pending decisions.\n\n## History\n',
      ...options,
    });
    t.deps.deskStatus = () => 'Factory status at the tick\n2 claimed';
    return t;
  }

  test('replaces once on the new UTC day through the standing workspace, launch and archive path', () => {
    const t = desk({
      last: { lead: '2026-11-30T23:55:00Z' },
      events: [
        { ...decision, ts: '2026-11-30T10:00:00Z' },
        { ...decision, ts: '2026-11-30T10:10:00Z', subject: 'ask:obsolete' },
        {
          by: 'lead:db9944b3',
          op: 'withdraw',
          subject: 'ask:obsolete',
          fields: { reason: 'Superseded' },
        },
        {
          ...decision,
          subject: 'ask:more',
          fields: {
            for: 'owner',
            question: 'What name?',
            answer_kind: 'text',
          },
        },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(mutating(t.calls).map((call) => call[1])).toEqual([
      'run',
      'archive',
    ]);
    expect(mutating(t.calls)[1]).toEqual(['paseo', 'archive', OLD]);
    const prompt = mutating(t.calls)[0]!.at(-1);
    expect(prompt).toContain('handover/lead.md up to ## History');
    expect(prompt).toContain('Factory status at the tick');
    expect(prompt).toContain('"ask":"ask:more"');
    const summary = prompt
      ?.split('Overdue owner decisions for the daily summary (JSON data):')[1]
      ?.split('Open owner decisions')[0];
    expect(summary).toContain('"ask":"ask:desk-decision"');
    expect(summary).toContain('"overdue":true');
    expect(summary).not.toContain('ask:more');
    expect(summary).not.toContain('ask:obsolete');
    expect(prompt).toContain(
      '"options":[{"id":"1","label":"Pilot"},{"id":"2","label":"Wait"}]',
    );
    expect(readFileSync(join(t.paths.root, 'roster.md'), 'utf8')).toContain(
      `| Lead | ${NEW} |`,
    );
    expect(current(t.paths).subjects['agent:lead']?.notes).toBe(1);
    expect(recycle(t.deps, current(t.paths))).toBe('idle');
    expect(mutating(t.calls)).toHaveLength(2);
  });

  test('pins the successor to its project and leaves the sibling desk alone', () => {
    vi.stubEnv('FACTORY_PROJECT_ID', 'shop');
    try {
      const t = desk({ others: [{ id: LEAD, role: 'lead', team: 'sibling' }] });
      expect(recycle(t.deps, t.state)).toBe('done');
      const calls = mutating(t.calls);
      expect(calls.map((call) => call[1])).toEqual(['run', 'archive']);
      const launched = calls[0]!;
      expect(launched).toContain('FACTORY_PROJECT_ID=shop');
      expect(launched[launched.indexOf('FACTORY_PROJECT_ID=shop') - 1]).toBe(
        '--env',
      );
      expect(calls[1]).toEqual(['paseo', 'archive', OLD]);
      expect(readFileSync(join(t.paths.root, 'roster.md'), 'utf8')).toContain(
        `| Lead | ${NEW} |`,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  function stoppedDesk(minutes: number, options: Options = {}) {
    const t = desk({
      status: 'error',
      provider: 'antigravity/claude-opus-5-5',
      mode: 'full-access',
      // Failover may be needed immediately after the daily restart.
      last: { lead: NOW },
      created: NOW,
      updated: NOW,
      ...options,
    });
    delete t.deps.routes;
    const reset = new Date(Date.parse(NOW) + minutes * 60_000);
    t.deps.limit = (id) => (id === OLD ? reset : null);
    return { ...t, reset };
  }

  test.each([
    ['daily restart', () => desk(), 'AskUserQuestion'],
    ['usage limit swap', () => stoppedDesk(300), 'Bash'],
  ] as const)(
    'holds the %s until the lead dialog closes',
    (_, setupDesk, name) => {
      const t = setupDesk();
      const runtime = createPaseoRuntime(t.deps.run);
      const send = vi.fn<typeof runtime.send>();
      const denyRequest = vi.fn<typeof runtime.denyRequest>();
      const requests = [{ agentId: OLD, id: 'prompt', name, description: '-' }];
      t.deps.runtime = {
        ...runtime,
        send,
        denyRequest,
        pendingRequests: () => requests,
      };
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(mutating(t.calls)).toEqual([]);
      expect(send).not.toHaveBeenCalled();
      expect(denyRequest).not.toHaveBeenCalled();
      expect(waitingLines(t.paths.root, new Date(NOW))).toEqual([]);
      t.deps.now = () => new Date(Date.parse(NOW) + 60000);
      expect(recycle(t.deps, t.state)).toBe('idle');
      const later = new Date(Date.parse(NOW) + 1441 * 60000);
      expect(waitingLines(t.paths.root, later)).toEqual([
        `lead (${OLD}) open dialog for 1441m`,
      ]);

      requests.pop();
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(mutating(t.calls)).toContainEqual(['paseo', 'archive', OLD]);
      expect(waitingLines(t.paths.root, later)).toEqual([]);
    },
  );

  test('defers a desk restart when the dialog list is unreadable', () => {
    const t = desk();
    t.deps.runtime = {
      ...createPaseoRuntime(t.deps.run),
      pendingRequests: () => {
        throw new Error('unavailable');
      },
    };
    expect(recycle(t.deps, t.state)).toBe('refused');
    expect(mutating(t.calls)).toEqual([]);
  });

  test.each([
    ['error', 300],
    ['idle', 45],
  ] as const)(
    'switches a quota-stopped desk listed as %s with %s minutes remaining',
    (status, minutes) => {
      const t = stoppedDesk(minutes, {
        status,
        events: [{ ...decision, by: `lead:${OLD.slice(0, 8)}` }],
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      const [run, archive] = mutating(t.calls);
      expect(run).toContain('claude/claude-opus-5-6');
      expect(run?.at(-1)).toContain('after it stopped at its usage limit');
      expect(run?.at(-1)).toContain('handover/lead.md up to ## History');
      expect(run?.at(-1)).toContain('"ask":"ask:desk-decision"');
      expect(archive).toEqual(['paseo', 'archive', OLD]);
      expect(readFileSync(join(t.paths.root, 'roster.md'), 'utf8')).toContain(
        `| Lead | ${NEW} | Claude Opus 5.6 |`,
      );
      expect(
        current(t.paths).subjects['agent:lead']?.fields.desk_limit,
      ).toEqual({
        session: OLD.slice(0, 8),
        account: 'antigravity-claude',
        until: t.reset.toISOString(),
        observedAt: new Date(NOW).toISOString(),
        movedTo: 'claude',
        movedAt: new Date(NOW).toISOString(),
      });
    },
  );

  test('passes over an exhausted fallback account', () => {
    const t = stoppedDesk(300);
    t.deps.seenLimits = () => [
      { account: 'claude', until: t.reset, seen: new Date(NOW), session: LEAD },
    ];
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(mutating(t.calls)[0]).toContain('codex/gpt-6.2-astra');
    expect(mutating(t.calls)[0]).toContain('high');
  });

  test.each([
    [['claude'], 'codex/gpt-6.2-astra'],
    [['claude', 'codex'], 'antigravity/gemini-4-neon'],
    [['claude', 'codex', 'antigravity-gemini'], null],
  ] as const)(
    'honors the subscription reading for fallback accounts %j',
    (exhausted, expected) => {
      const t = stoppedDesk(300);
      const readings = exhausted.map((account) => ({
        account,
        window: '5-hour',
        usedPct: 100,
        observedAt: new Date(NOW).toISOString(),
        resetsAt: t.reset.toISOString(),
      }));
      writeFileSync(
        join(t.paths.root, 'subscription-usage.json'),
        JSON.stringify({ readings }),
      );
      expect(recycle(t.deps, t.state)).toBe(expected ? 'done' : 'idle');
      if (!expected) {
        expect(mutating(t.calls)).toEqual([]);
        expect(t.out.join(' ')).toContain(
          'no other entry of its role has room',
        );
        expect(
          current(t.paths).subjects['agent:lead']?.fields.desk_limit,
        ).toMatchObject({
          session: OLD.slice(0, 8),
          until: t.reset.toISOString(),
        });
      } else {
        expect(mutating(t.calls)[0]).toContain(expected);
      }
    },
  );

  test('keeps Claude Opus in auto mode and usageLimit gating on default daily desk restarts', () => {
    const t = desk({
      provider: 'claude/claude-opus-5-6',
      mode: 'auto',
    });
    delete t.deps.routes;
    expect(recycle(t.deps, t.state)).toBe('done');
    const [run, archive] = mutating(t.calls);
    expect(run).toContain('claude/claude-opus-5-6');
    expect(run).toContain('auto');
    expect(run).not.toContain('full-access');
    expect(archive).toEqual(['paseo', 'archive', OLD]);
    expect(readFileSync(join(t.paths.root, 'roster.md'), 'utf8')).toContain(
      `| Lead | ${NEW} | Claude Opus 5.6 |`,
    );

    const gated = desk({
      provider: 'claude/claude-opus-5-6',
      mode: 'auto',
    });
    delete gated.deps.routes;
    writeFileSync(
      join(gated.paths.root, 'subscription-usage.json'),
      JSON.stringify({
        readings: [
          {
            account: 'claude',
            window: '5-hour',
            usedPct: 85,
            observedAt: new Date(NOW).toISOString(),
            resetsAt: new Date(Date.parse(NOW) + 300 * 60_000).toISOString(),
          },
        ],
      }),
    );
    expect(recycle(gated.deps, gated.state)).toBe('idle');
    expect(mutating(gated.calls)).toEqual([]);
    expect(gated.out.join(' ')).toContain('the restart account has no room');
  });

  test('chooses neon on automatic lead recycling when modelRoutes puts neon first for the desk', () => {
    expect(
      ROUTES.lead!.map((entry) => `${entry.provider}/${entry.model}`),
    ).toEqual([
      'antigravity/claude-opus-5-5',
      'claude/claude-opus-5-6',
      'codex/gpt-6.2-astra',
      'antigravity/gemini-4-neon',
    ]);
    const neonFirst = modelRoutes({
      ...FULL_PROJECT_CONFIG,
      task: {
        ...FULL_PROJECT_CONFIG.task,
        modelRoutes: { lead: ['neon', 'antigravity-opus', 'opus', 'astra'] },
      },
    });

    const daily = desk({
      provider: 'antigravity/gemini-4-neon',
      mode: 'full-access',
    });
    daily.deps.routes = neonFirst;
    daily.deps.deskRouteOverride = true;
    expect(recycle(daily.deps, daily.state)).toBe('done');
    const [dailyRun, dailyArchive] = mutating(daily.calls);
    expect(dailyRun).toContain('antigravity/gemini-4-neon');
    expect(dailyRun).toContain('full-access');
    expect(dailyArchive).toEqual(['paseo', 'archive', OLD]);
    expect(readFileSync(join(daily.paths.root, 'roster.md'), 'utf8')).toContain(
      `| Lead | ${NEW} | Antigravity gemini-4-neon |`,
    );
    expect(current(daily.paths).subjects['route:lead']?.fields).toMatchObject({
      account: 'antigravity-gemini',
      entry: 'antigravity/gemini-4-neon',
      started_role: 'lead',
    });

    // Production detection path: PROJECT_CONFIG.task.modelRoutes enables desk
    // routing without injecting deskRouteOverride or deps.routes.
    const savedModelRoutes = FULL_PROJECT_CONFIG.task.modelRoutes;
    const mutableRoutes = ROUTES as Record<string, readonly Entry[]>;
    const savedLeadRoutes = ROUTES.lead!;
    try {
      FULL_PROJECT_CONFIG.task.modelRoutes = {
        lead: ['neon', 'antigravity-opus', 'opus', 'astra'],
      };
      mutableRoutes.lead = modelRoutes(FULL_PROJECT_CONFIG).lead!;
      const fromConfig = desk({
        provider: 'antigravity/gemini-4-neon',
        mode: 'full-access',
      });
      delete fromConfig.deps.routes;
      expect(recycle(fromConfig.deps, fromConfig.state)).toBe('done');
      const [configRun, configArchive] = mutating(fromConfig.calls);
      expect(configRun).toContain('antigravity/gemini-4-neon');
      expect(configRun).toContain('full-access');
      expect(configArchive).toEqual(['paseo', 'archive', OLD]);
    } finally {
      FULL_PROJECT_CONFIG.task.modelRoutes = savedModelRoutes;
      mutableRoutes.lead = savedLeadRoutes;
    }

    const failover = stoppedDesk(300, {
      provider: 'claude/claude-opus-5-6',
      mode: 'auto',
    });
    failover.deps.routes = neonFirst;
    expect(recycle(failover.deps, failover.state)).toBe('done');
    const [failoverRun, failoverArchive] = mutating(failover.calls);
    expect(failoverRun).toContain('antigravity/gemini-4-neon');
    expect(failoverRun).toContain('full-access');
    expect(failoverArchive).toEqual(['paseo', 'archive', OLD]);
    expect(
      current(failover.paths).subjects['agent:lead']?.fields.desk_limit,
    ).toMatchObject({
      movedTo: 'antigravity-gemini',
    });

    // With equal weekly usage readings, setting routingPolicy.preferred to
    // include antigravity-gemini lets both daily restart and quota failover pick neon.
    const weeklyReadings = [
      'claude',
      'antigravity-claude',
      'codex',
      'antigravity-gemini',
    ].map((account) => ({
      account,
      window: 'weekly',
      usedPct: 20,
      observedAt: new Date(NOW).toISOString(),
      resetsAt: new Date(Date.parse(NOW) + 4 * 24 * 60 * 60_000).toISOString(),
    }));
    const preferGemini = {
      ...routePolicy(),
      preferred: ['antigravity-gemini'],
    };

    const dailyWithReadings = desk({
      provider: 'antigravity/gemini-4-neon',
      mode: 'full-access',
    });
    dailyWithReadings.deps.routes = neonFirst;
    dailyWithReadings.deps.deskRouteOverride = true;
    dailyWithReadings.deps.routePolicy = preferGemini;
    writeFileSync(
      join(dailyWithReadings.paths.root, 'subscription-usage.json'),
      JSON.stringify({ readings: weeklyReadings }),
    );
    expect(recycle(dailyWithReadings.deps, dailyWithReadings.state)).toBe(
      'done',
    );
    expect(mutating(dailyWithReadings.calls)[0]).toContain(
      'antigravity/gemini-4-neon',
    );

    const failoverWithReadings = stoppedDesk(300, {
      provider: 'claude/claude-opus-5-6',
      mode: 'auto',
    });
    failoverWithReadings.deps.routes = neonFirst;
    failoverWithReadings.deps.routePolicy = preferGemini;
    writeFileSync(
      join(failoverWithReadings.paths.root, 'subscription-usage.json'),
      JSON.stringify({ readings: weeklyReadings }),
    );
    expect(recycle(failoverWithReadings.deps, failoverWithReadings.state)).toBe(
      'done',
    );
    expect(mutating(failoverWithReadings.calls)[0]).toContain(
      'antigravity/gemini-4-neon',
    );
  });

  test('waits without restarting an overridden desk when every route is unavailable, limited, or missing', () => {
    const neonFirst = modelRoutes({
      ...FULL_PROJECT_CONFIG,
      task: {
        ...FULL_PROJECT_CONFIG.task,
        modelRoutes: { lead: ['neon', 'antigravity-opus', 'opus', 'astra'] },
      },
    });
    const reset = new Date(Date.parse(NOW) + 300 * 60_000);
    const allAccounts = [
      'antigravity-gemini',
      'antigravity-claude',
      'claude',
      'codex',
    ];

    // (a) Every account exhausted at 100% by usage readings -> picked.entry is null.
    const exhausted = desk({
      provider: 'antigravity/gemini-4-neon',
      mode: 'full-access',
    });
    exhausted.deps.routes = neonFirst;
    exhausted.deps.deskRouteOverride = true;
    writeFileSync(
      join(exhausted.paths.root, 'subscription-usage.json'),
      JSON.stringify({
        readings: allAccounts.map((account) => ({
          account,
          window: '5-hour',
          usedPct: 100,
          observedAt: new Date(NOW).toISOString(),
          resetsAt: reset.toISOString(),
        })),
      }),
    );
    expect(recycle(exhausted.deps, exhausted.state)).toBe('idle');
    expect(mutating(exhausted.calls)).toEqual([]);
    expect(exhausted.out.join(' ')).toContain(
      'the restart account is unavailable',
    );

    // (b) Every account limited by seen errors only -> picked.room is false.
    const limited = desk({
      provider: 'antigravity/gemini-4-neon',
      mode: 'full-access',
    });
    limited.deps.routes = neonFirst;
    limited.deps.deskRouteOverride = true;
    limited.deps.seenLimits = () =>
      allAccounts.map((account) => ({
        account,
        until: reset,
        seen: new Date(NOW),
        session: OLD,
      }));
    expect(recycle(limited.deps, limited.state)).toBe('idle');
    expect(mutating(limited.calls)).toEqual([]);
    expect(limited.out.join(' ')).toContain('the restart account has no room');

    // (c) Missing desk route fails closed rather than falling back.
    const missing = desk();
    missing.deps.deskRouteOverride = true;
    expect(recycle(missing.deps, missing.state)).toBe('idle');
    expect(mutating(missing.calls)).toEqual([]);
    expect(missing.out.join(' ')).toContain(
      'the desk has no configured restart route',
    );
  });

  test.each([10, 30])(
    'leaves a %s-minute reset to watch and records it once',
    (minutes) => {
      const t = stoppedDesk(minutes);
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(recycle(t.deps, current(t.paths))).toBe('idle');
      expect(mutating(t.calls)).toEqual([]);
      expect(t.out.join(' ')).toContain('the watch job resumes it');
      expect(
        current(t.paths).subjects['agent:lead']?.fields.desk_limit,
      ).toEqual({
        session: OLD.slice(0, 8),
        account: 'antigravity-claude',
        until: t.reset.toISOString(),
        observedAt: new Date(NOW).toISOString(),
      });
      expect(
        readFileSync(t.paths.log, 'utf8').match(/"desk_limit"/g),
      ).toHaveLength(1);
    },
  );

  test('leaves an active desk and a desk that wakes during launch alone', () => {
    const active = stoppedDesk(300, { status: 'running' });
    expect(recycle(active.deps, active.state)).toBe('idle');
    expect(mutating(active.calls)).toEqual([]);
    const wakes = stoppedDesk(300, {
      laterStatus: 'running',
      statusChangesOnList: 4,
    });
    expect(recycle(wakes.deps, wakes.state)).toBe('idle');
    expect(mutating(wakes.calls).map((call) => call.slice(1, 3))).toEqual([
      ['run', '--no-wait'],
      ['archive', NEW],
    ]);
    expect(readFileSync(join(wakes.paths.root, 'roster.md'), 'utf8')).toContain(
      `| Lead | ${OLD} |`,
    );
  });

  test.each([
    ['recent activity', { updated: '2026-12-01T20:00:01Z' }],
    [
      'an open desk ask',
      {
        events: [{ ...decision, fields: { ...decision.fields, for: 'lead' } }],
      },
    ],
    [
      'an owner ask opened by this desk',
      { events: [{ ...decision, by: `lead:${OLD.slice(0, 8)}` }] },
    ],
    [
      'a running deploy',
      {
        events: [
          {
            by: 'collector:deploys',
            subject: 'deploy:staging-123',
            state: 'running',
          },
        ],
      },
    ],
    [
      'a local release process',
      {
        processes: [
          {
            pid: 5000001,
            ppid: 1,
            argv: '/bin/bash scripts/program/release.sh',
            env: `PASEO_AGENT_ID=${OLD}`,
          },
        ],
      },
    ],
    [
      'a detached deploy process',
      {
        processes: [
          {
            pid: 5000001,
            ppid: 1,
            argv: '/bin/bash scripts/deploy.sh',
            env: `PASEO_AGENT_ID=${OLD}`,
          },
        ],
      },
    ],
    ['an active turn', { status: 'running' }],
    ['a turn started after the listing', { laterStatus: 'running' }],
    [
      'a restart earlier that UTC day',
      { last: { lead: '2026-12-01T00:10:00Z' } },
    ],
  ] as const)('leaves the desk alone during %s', (_reason, options) => {
    const t = desk(structuredClone(options) as Options);
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    expect(t.calls.filter((call) => call[1] === 'workspace')).toEqual([]);
  });

  test('discards only the speculative workspace if the desk wakes while it opens', () => {
    const t = desk({ laterStatus: 'running', statusChangesOnList: 3 });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
    expect(
      t.calls.filter((call) => call[1] === 'workspace').map((call) => call[2]),
    ).toEqual(['create', 'archive']);
    expect(readFileSync(join(t.paths.root, 'roster.md'), 'utf8')).toContain(
      `| Lead | ${OLD} |`,
    );
  });

  test('discards the unassigned successor if the desk wakes during launch', () => {
    const t = desk({ laterStatus: 'running', statusChangesOnList: 4 });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls).map((call) => call.slice(1, 3))).toEqual([
      ['run', '--no-wait'],
      ['archive', NEW],
    ]);
    expect(readFileSync(join(t.paths.root, 'roster.md'), 'utf8')).toContain(
      `| Lead | ${OLD} |`,
    );
  });

  test('an unassigned successor that cannot be archived fails the pass at once and leaves nothing pending', () => {
    const t = desk({
      laterStatus: 'running',
      statusChangesOnList: 4,
      archiveFails: true,
    });
    expect(recycle(t.deps, t.state)).toBe('failed');
    expect(t.out.join('\n')).toContain(
      'its unassigned successor could not be archived',
    );
    expect(t.out.join('\n')).not.toContain('is not archived yet');
  });

  test('skips a desk whose handover is a symlink', () => {
    const t = desk();
    const handover = join(t.paths.root, 'handover', 'lead.md');
    const target = join(t.program, 'handover', 'lead.md');
    writeFileSync(target, 'Current handover');
    unlinkSync(handover);
    symlinkSync(target, handover);
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(mutating(t.calls)).toEqual([]);
  });

  test('accepts the roster desk without a role label', () => {
    const t = desk({ unlabelledDesk: true });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(readFileSync(join(t.paths.root, 'roster.md'), 'utf8')).toContain(
      `| Lead | ${NEW} |`,
    );
  });

  test('ends the pass after the desk swap, leaving reviewer work for a fresh roster', () => {
    const t = desk({
      inspectedBy: {
        [LEAD]: { Id: LEAD, UpdatedAt: '2026-12-01T20:12:00Z' },
      },
    });
    const rosterFile = join(t.paths.root, 'roster.md');
    writeFileSync(
      rosterFile,
      readFileSync(rosterFile, 'utf8').replace(
        END,
        `| ${ROW.reviewer} | ${LEAD} | Claude |\n${END}`,
      ),
    );
    writeFileSync(
      join(t.paths.root, 'handover', 'g5.md'),
      'RECYCLE-OK issue:790 2026-12-01T20:10:00Z\n',
    );
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(mutating(t.calls).map((call) => call.slice(1, 3))).toEqual([
      ['run', '--no-wait'],
      ['archive', OLD],
    ]);
    expect(readFileSync(rosterFile, 'utf8')).toContain(`| Lead | ${NEW} |`);
  });

  test('dry mode stops after the desk swap without logging free-seat starts', () => {
    const t = desk({
      mode_: 'dry',
      events: [
        {
          subject: 'issue:4100',
          state: 'open',
          by: 'collector:backlog',
          fields: {
            task_role: 'backend',
            backlog: true,
            train_priority: true,
          },
        },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('dry');
    expect(t.out.join('\n')).toContain('due: lead (3c7d9fd3): daily desk');
    expect(t.out.join('\n')).not.toContain('would start a fresh');
  });
});

describe('the summary a failed pass ends with', () => {
  test('lists each recorded reason once', () => {
    expect(
      failureSummary(
        ['a: one', 'b: two', 'a: one'],
        'recycled a: 11111111 to 22222222',
      ),
    ).toBe('recycle failed: 2 steps: a: one; b: two');
  });

  test('names the last logged step when a failure recorded no reason', () => {
    expect(failureSummary([], 'no ready issue for a,b')).toBe(
      'recycle failed: after "no ready issue for a,b" (no reason recorded)',
    );
    expect(failureSummary([], undefined)).toBe(
      'recycle failed: before any step was logged (no reason recorded)',
    );
  });
});

describe('errorTail', () => {
  test('keeps the last non-empty line of the error output, on one line', () => {
    expect(errorTail({ stderr: 'first\n\nlast line\n\n', stdout: 'out' })).toBe(
      'last line',
    );
  });
  test('reads standard output when the error output is empty', () => {
    expect(errorTail({ stderr: '  \n', stdout: 'from stdout\n' })).toBe(
      'from stdout',
    );
  });
  test('replaces control and format characters, and keeps 240 characters', () => {
    expect(
      errorTail({ stderr: 'a\u001b[31mred\u200bzero\u0007', stdout: '' }),
    ).toBe('a [31mred zero ');
    expect(errorTail({ stderr: 'x'.repeat(500), stdout: '' })).toBe(
      'x'.repeat(240),
    );
  });
  test('is empty when the command said nothing', () => {
    expect(errorTail({ stderr: '', stdout: '' })).toBe('');
  });
});
