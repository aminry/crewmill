import { MARKER, MARKER_TEXT } from '../scratch.ts';
import { readsOnly } from '../setup/changes.ts';
import { liveModels } from '../setup/lead-models.ts';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
const configured = vi.hoisted(() => ({
  identity: undefined as { name: string; email: string } | undefined,
}));
vi.mock('../project.ts', async (load) => ({
  ...(await load<typeof import('../project.ts')>()),
  get COMMIT_IDENTITY() {
    return configured.identity;
  },
}));
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import {
  firstLeadPrompt,
  launchLead,
  leadRoutes,
  readLeadLaunch,
} from '../lead-launch.ts';
import { readRoster } from '../product.ts';
import { PRODUCT, PROJECT, TASK_PROJECT } from '../project.ts';
import { workspaceSpec } from '../recycle.ts';
import { paseoWorkspaceCreateArgs } from '../runtime/paseo.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import type { RunResult, Runner } from '../runner.ts';
import type {
  AgentRuntime,
  RuntimeSession,
  SessionSpec,
  WorkspaceSpec,
} from '../runtime/runtime.ts';
import { seatCommand } from '../seat-command.ts';
import { readSeatState, rosterPath, saveSeatState } from '../seat-state.ts';
import {
  runSetup,
  type EngineDeps,
  type SetupOptions,
} from '../setup/engine.ts';
import type { Change, SetupStep } from '../setup/step.ts';
import {
  createFirstWorkStep,
  issueTemplate,
  type FirstWorkLabels,
} from '../setup/steps/first-work.ts';
import { loadSetupState } from '../setup/state-file.ts';
import { issueBodyDependencies } from '../task-store/index.ts';
import { createLeadStep } from '../setup/steps/lead.ts';
import { scripts, stub } from './product-pin-fixture.ts';

const LEAD = 'aaaaaaaa-1100-4400-8800-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-1100-4400-8800-bbbbbbbbbbbb';
const STARTED = 'cccccccc-1100-4400-8800-cccccccccccc';
const CLI = join(scripts, 'factory', 'factory.ts');
const NODE_ARGS = [
  '--disable-warning=ExperimentalWarning',
  '--experimental-strip-types',
  CLI,
];

const ok = (stdout: unknown = ''): RunResult => ({
  code: 0,
  stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
  stderr: '',
});

const session = (
  id: string,
  labels: Record<string, string> = { team: PROJECT.team, role: 'lead' },
  status = 'idle',
): RuntimeSession => ({
  id,
  name: 'lead',
  provider: 'claude/claude-opus-5-6',
  status,
  labels,
});

const STATUS = {
  pid: 4242,
  daemonVersion: '0.19.2',
  localDaemon: 'running',
  providers: [{ provider: 'claude', available: true, error: null }],
};

/** A runner for the step's reads: Paseo's status and listing, and nothing else. */
function paseoReads(
  sessions: RuntimeSession[] | 'down',
  providers = STATUS.providers,
): Runner {
  return (command, args) => {
    const line = args.join(' ');
    // No provider CLI is installed: the standalone probes find none.
    if (command !== 'paseo')
      return { code: 127, stdout: '', stderr: `${command}: not found` };
    if (line === '--version') return ok('0.19.2');
    if (line === 'provider models claude --json')
      return ok([{ id: 'claude-opus-5-6' }]);
    if (line === 'provider models codex --json')
      return ok([{ id: 'gpt-6.2-astra' }]);
    if (line === 'status --json') return ok({ ...STATUS, providers });
    if (line === 'ls --json --background --global')
      return sessions === 'down'
        ? { code: 1, stdout: '', stderr: 'Cannot connect to daemon' }
        : ok(sessions);
    throw new Error(`unexpected paseo ${line}`);
  };
}

/** Paseo's reads with its project list, which `paseo project create` adds to. */
function paseoWithProjects(projects: { projectId: string; path: string }[]) {
  const reads = paseoReads([]);
  const run: Runner = (command, args, options) =>
    command === 'paseo' && args.join(' ') === 'project ls --json'
      ? ok(projects)
      : reads(command, args, options);
  return { run, projects };
}

function harness(steps: SetupStep[], run: Runner, home = testTempDir('lead-')) {
  const out: string[] = [];
  const err: string[] = [];
  const made: Change[] = [];
  const deps: EngineDeps = {
    caller: { kind: 'owner' },
    steps,
    home,
    userHome: home,
    uid: 501,
    env: { PATH: process.env.PATH, HOME: home, FACTORY_HOME: home },
    run,
    io: {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      interactive: false,
      ask: async () => {
        throw new Error('nothing is asked');
      },
      confirm: async () => false,
      waitForPerson: async () => {},
      now: () => new Date('2026-12-25T00:00:00Z'),
    },
    make: async (change) => {
      made.push(change);
    },
  };
  const options = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
    dryRun: false,
    yes: false,
    planJson: false,
    answers: {},
    ...overrides,
  });
  return { deps, home, out, err, made, options };
}

const seatArgs = (...args: string[]) => [...NODE_ARGS, 'seat', ...args];

function writeRoster(home: string, lead: string) {
  writeFileSync(
    rosterPath(home),
    [
      '# Factory roster',
      '',
      '## Roster',
      '<!-- roster:begin -->',
      '| Role or slot | Current agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${lead} | Claude Opus 5.6 |`,
      '<!-- roster:end -->',
      '',
    ].join('\n'),
  );
}

describe('the lead step', () => {
  test('keeps a seated lead, and only initializes a missing seat state', async () => {
    const t = harness(
      [createLeadStep({ factoryCli: CLI })],
      paseoReads([session(LEAD)]),
    );
    writeRoster(t.home, LEAD);
    const plan = harness(
      [createLeadStep({ factoryCli: CLI })],
      paseoReads([session(LEAD)]),
      t.home,
    );
    expect(await runSetup(plan.deps, plan.options({ planJson: true }))).toBe(0);
    const [step] = JSON.parse(plan.out.join('\n')).steps;
    expect(step.questions).toEqual([]);
    // The seated lead is kept: the only change is the seat state.
    expect(step.changes).toEqual([
      {
        kind: 'command',
        summary: 'initialize the private seat state',
        command: process.execPath,
        args: seatArgs('init'),
        detail: [`creates ${t.home}/seat-state.json and ${t.home}/handover/`],
      },
    ]);
    expect(step.detected.lines).toContain(
      `lead: ${LEAD} is seated (claude/claude-opus-5-6, idle)`,
    );

    saveSeatState(t.home, []);
    expect(await runSetup(t.deps, t.options())).toBe(0);
    expect(t.made).toEqual([]);
    expect(t.out).toContain('  changes: none');
    expect(t.out).toContain(`  lead: ${LEAD} is seated`);
    expect(t.out).toContain('  lead: done');
  });

  test('--dry-run previews the launch and starts nothing', async () => {
    const t = harness([createLeadStep({ factoryCli: CLI })], paseoReads([]));
    expect(
      await runSetup(
        t.deps,
        t.options({ dryRun: true, answers: { 'lead.model': 'opus' } }),
      ),
    ).toBe(0);
    expect(t.made).toEqual([]);
    expect(t.out).toContain(
      `    2. run ${process.execPath} ${seatArgs('launch', 'lead', '--model', 'opus').join(' ')}: start the lead session on claude/claude-opus-5-6 and seat it`,
    );
    expect(existsSync(join(t.home, 'seat-state.json'))).toBe(false);
    expect(existsSync(join(t.home, 'setup-state.json'))).toBe(false);
  });

  test('from a session, starts no paid lead session without the owner’s yes to the plan', async () => {
    const answers = { 'lead.model': 'opus' };
    const t = harness([createLeadStep({ factoryCli: CLI })], paseoReads([]));
    t.deps.caller = { kind: 'lead', session: LEAD };
    expect(await runSetup(t.deps, t.options({ planJson: true, answers }))).toBe(
      0,
    );
    const { approval } = JSON.parse(t.out.join('\n')).steps[0];
    expect(approval).toEqual({
      reason: 'starts a paid lead session and seats it',
      digest: expect.stringMatching(/^[0-9a-f]{16}$/),
      required: true,
      passkey: null,
    });
    expect(await runSetup(t.deps, t.options({ yes: true, answers }))).toBe(2);
    expect(t.err.at(-1)).toContain(
      `--approve lead=${approval.digest} --owner-words`,
    );
    expect(t.made).toEqual([]);
    expect(
      await runSetup(
        t.deps,
        t.options({
          yes: true,
          answers,
          approvals: [{ step: 'lead', digest: approval.digest }],
          ownerWords: 'Yes, start the lead on Opus.',
        }),
      ),
    ).toBe(1);
    // The planned seat init and launch were made (the stand-in makes neither
    // happen, so the step's re-detect stops the run), and the yes is kept.
    expect(t.made.map((change) => change.summary)).toEqual([
      'initialize the private seat state',
      'start the lead session on claude/claude-opus-5-6 and seat it',
    ]);
    expect(loadSetupState(t.home).approvals).toEqual([
      expect.objectContaining({
        step: 'lead',
        digest: approval.digest,
        words: 'Yes, start the lead on Opus.',
        by: LEAD,
      }),
    ]);
  });

  test('registers a checkout that no Paseo project has as its folder before it starts the lead there', async () => {
    const checkout = testTempDir('lead-checkout-');
    const paseo = paseoWithProjects([
      { projectId: 'prj_other1', path: testTempDir('lead-other-') },
    ]);
    const step = createLeadStep({
      factoryCli: CLI,
      checkout,
      paseoProjectId: '',
    });
    const t = harness([step], paseo.run);
    const answers = { 'lead.model': 'opus' };
    expect(await runSetup(t.deps, t.options({ planJson: true, answers }))).toBe(
      0,
    );
    const [planned] = JSON.parse(t.out.join('\n')).steps;
    expect(planned.detected.lines).toContain(
      `Paseo project: none has ${checkout} as its folder`,
    );
    expect(planned.changes.map((change: Change) => change.summary)).toEqual([
      'initialize the private seat state',
      `register ${checkout} as a Paseo project, which the lead and the task runner start their sessions in`,
      'start the lead session on claude/claude-opus-5-6 and seat it',
    ]);
    expect(planned.changes[1]).toMatchObject({
      command: 'paseo',
      args: ['project', 'create', checkout],
    });

    // Registered: nothing more to create, and the check passes.
    paseo.projects.push({ projectId: 'prj_made1', path: checkout });
    const again = harness([step], paseo.run, t.home);
    expect(
      await runSetup(again.deps, again.options({ planJson: true, answers })),
    ).toBe(0);
    const [next] = JSON.parse(again.out.join('\n')).steps;
    expect(next.detected.lines).toContain(
      `Paseo project: prj_made1 has ${checkout} as its folder`,
    );
    expect(
      next.changes.some((change: Change) =>
        change.summary.startsWith('register'),
      ),
    ).toBe(false);
  });

  test('two Paseo projects on the checkout: it starts no lead and names the fix', async () => {
    const checkout = testTempDir('lead-checkout-');
    const paseo = paseoWithProjects([
      { projectId: 'prj_one1', path: checkout },
      { projectId: 'prj_two2', path: checkout },
    ]);
    const t = harness(
      [createLeadStep({ factoryCli: CLI, checkout, paseoProjectId: '' })],
      paseo.run,
    );
    saveSeatState(t.home, []);
    expect(
      await runSetup(
        t.deps,
        t.options({ yes: true, answers: { 'lead.model': 'opus' } }),
      ),
    ).toBe(1);
    expect(t.made).toEqual([]);
    expect(t.out).toContain(
      `  FAILED Paseo project: set product.paseoProjectId in .factory/project.yml to the one to use (paseo project delete <project-id> removes another, with all of its workspaces)`,
    );
  });

  test('a placeholder product.paseoProjectId, which the launch refuses, starts no lead and fails the check', async () => {
    const checkout = testTempDir('lead-checkout-');
    const paseo = paseoWithProjects([
      { projectId: 'prj_one1', path: checkout },
    ]);
    const t = harness(
      [
        createLeadStep({
          factoryCli: CLI,
          checkout,
          paseoProjectId: 'prj_0000000000000000',
        }),
      ],
      paseo.run,
    );
    saveSeatState(t.home, []);
    expect(
      await runSetup(
        t.deps,
        t.options({ yes: true, answers: { 'lead.model': 'opus' } }),
      ),
    ).toBe(1);
    expect(t.made).toEqual([]);
    expect(t.out).toContain(
      '    Paseo project: product.paseoProjectId is the placeholder prj_0000000000000000, which the lead launch and the task runner refuse',
    );
    expect(t.out).toContainEqual(
      expect.stringMatching(
        /^ {2}FAILED Paseo project: set product\.paseoProjectId/,
      ),
    );
  });

  test('a configured product.paseoProjectId needs no Paseo project lookup', async () => {
    const t = harness(
      [createLeadStep({ factoryCli: CLI, checkout: testTempDir('lead-') })],
      paseoReads([]),
    );
    expect(
      await runSetup(
        t.deps,
        t.options({ planJson: true, answers: { 'lead.model': 'opus' } }),
      ),
    ).toBe(0);
    const [step] = JSON.parse(t.out.join('\n')).steps;
    expect(step.detected.lines).toContain(
      `Paseo project: ${PRODUCT.paseoProjectId} (product.paseoProjectId)`,
    );
  });

  test('suggests the accounts step’s lead account and refuses a route the runtime has no account for', async () => {
    const providers = [
      { provider: 'claude', available: true, error: null },
      { provider: 'codex', available: true, error: null },
    ];
    const t = harness(
      [createLeadStep({ factoryCli: CLI })],
      paseoReads([], providers),
    );
    expect(
      await runSetup(
        t.deps,
        t.options({ planJson: true, answers: { 'providers.lead': 'codex' } }),
      ),
    ).toBe(0);
    const [step] = JSON.parse(t.out.join('\n')).steps;
    expect(step.questions).toEqual([
      expect.objectContaining({
        id: 'lead.model',
        options: [
          {
            value: 'opus',
            label: 'claude/claude-opus-5-6 (account claude) - preset: opus',
          },
          {
            value: 'astra',
            label: 'codex/gpt-6.2-astra (account codex) - preset: astra',
          },
        ],
        suggestion: 'astra',
        reason: 'the account the accounts step chose for the lead',
        open: true,
      }),
    ]);

    const refused = harness(
      [createLeadStep({ factoryCli: CLI })],
      paseoReads([]),
    );
    expect(
      await runSetup(
        refused.deps,
        refused.options({
          yes: true,
          answers: { 'lead.model': 'antigravity-opus' },
        }),
      ),
    ).toBe(2);
    expect(refused.err.join('\n')).toContain(
      'question lead.model (lead): the answer is one of opus',
    );
    expect(refused.made).toEqual([]);
  });

  test('accepts a live model outside the preset and lists it on an unknown answer', async () => {
    const reads = paseoReads(
      [],
      [
        ...STATUS.providers,
        { provider: 'codex', available: true, error: null },
      ],
    );
    const run: Runner = (cmd, args, options) =>
      args.join(' ') === 'provider models codex --json'
        ? ok([{ id: 'gpt-new' }])
        : reads(cmd, args, options);
    const t = harness([createLeadStep({ factoryCli: CLI })], run);
    expect(
      await runSetup(
        t.deps,
        t.options({ dryRun: true, answers: { 'lead.model': 'codex/gpt-new' } }),
      ),
    ).toBe(0);
    expect(t.out.join(' ')).toContain(
      'seat launch lead --setup-model codex/gpt-new',
    );
    const refused = harness([createLeadStep()], run);
    expect(
      await runSetup(
        refused.deps,
        refused.options({ yes: true, answers: { 'lead.model': 'unknown' } }),
      ),
    ).toBe(2);
    expect(refused.err.join(' ')).toContain('opus, codex/gpt-new');
  });

  test('offers no route whose account the usage policy keeps from the lead', async () => {
    const providers = [
      { provider: 'claude', available: true, error: null },
      { provider: 'codex', available: true, error: null },
    ];
    const exclusion = (account: string, role: string) =>
      account === 'claude' && role === 'lead'
        ? 'subscription ended at 2026-12-01T00:00:00Z'
        : null;
    const t = harness(
      [createLeadStep({ factoryCli: CLI, exclusion })],
      paseoReads([], providers),
    );
    expect(await runSetup(t.deps, t.options({ planJson: true }))).toBe(0);
    const [step] = JSON.parse(t.out.join('\n')).steps;
    expect(step.detected.lines).toContain(
      'lead routes: antigravity-opus (antigravity/claude-opus-5-5, no account), opus (claude/claude-opus-5-6, subscription ended at 2026-12-01T00:00:00Z), astra (codex/gpt-6.2-astra), neon (antigravity/gemini-4-neon, no account)',
    );
    expect(step.questions).toEqual([
      expect.objectContaining({
        id: 'lead.model',
        options: [
          {
            value: 'astra',
            label: 'codex/gpt-6.2-astra (account codex) - preset: astra',
          },
        ],
        suggestion: 'astra',
      }),
    ]);

    // An answer naming the excluded route is refused, and nothing is planned.
    const refused = harness(
      [createLeadStep({ factoryCli: CLI, exclusion })],
      paseoReads([], providers),
    );
    expect(
      await runSetup(
        refused.deps,
        refused.options({ yes: true, answers: { 'lead.model': 'opus' } }),
      ),
    ).toBe(2);
    expect(refused.err.join('\n')).toContain(
      'question lead.model (lead): the answer is one of astra',
    );
    expect(refused.made).toEqual([]);
  });

  test('seats a lead session that already runs instead of starting another', async () => {
    const t = harness(
      [createLeadStep({ factoryCli: CLI })],
      paseoReads([
        session(OTHER, { team: 'another-team', role: 'lead' }),
        session(LEAD, { team: PROJECT.team }),
      ]),
    );
    saveSeatState(t.home, []);
    expect(await runSetup(t.deps, t.options({ planJson: true }))).toBe(0);
    const [step] = JSON.parse(t.out.join('\n')).steps;
    expect(step.questions).toEqual([]);
    expect(step.changes).toEqual([
      expect.objectContaining({
        summary: 'seat the running lead session aaaaaaaa',
        args: seatArgs('assign', 'lead', LEAD),
      }),
    ]);

    // Two: the person chooses, and nothing starts beside them.
    const two = harness(
      [createLeadStep({ factoryCli: CLI })],
      paseoReads([session(LEAD), session(OTHER, undefined, 'running')]),
      t.home,
    );
    expect(await runSetup(two.deps, two.options({ planJson: true }))).toBe(0);
    const [both] = JSON.parse(two.out.join('\n')).steps;
    expect(both.questions).toEqual([
      expect.objectContaining({
        id: 'lead.session',
        options: [
          { value: LEAD, label: `${LEAD} (claude/claude-opus-5-6, idle)` },
          { value: OTHER, label: `${OTHER} (claude/claude-opus-5-6, running)` },
        ],
        open: true,
      }),
    ]);
    expect(both.changes).toBeNull();
    const chosen = harness(
      [createLeadStep({ factoryCli: CLI })],
      paseoReads([session(LEAD), session(OTHER, undefined, 'running')]),
      t.home,
    );
    expect(
      await runSetup(
        chosen.deps,
        chosen.options({ planJson: true, answers: { 'lead.session': OTHER } }),
      ),
    ).toBe(0);
    expect(JSON.parse(chosen.out.join('\n')).steps[0].changes).toEqual([
      expect.objectContaining({ args: seatArgs('assign', 'lead', OTHER) }),
    ]);
  });

  test('plans no seat change when the sessions cannot be read, and verify names the fix', async () => {
    const t = harness(
      [createLeadStep({ factoryCli: CLI })],
      paseoReads('down'),
    );
    saveSeatState(t.home, []);
    expect(await runSetup(t.deps, t.options({ yes: true }))).toBe(1);
    expect(t.made).toEqual([]);
    expect(t.out).toContain(
      '  FAILED lead: start the agent runtime (paseo start) and run crewmill setup --only lead',
    );
  });
});

describe('crewmill seat launch', () => {
  function fakeRuntime(
    listings: (RuntimeSession[] | Error)[],
    starts: (string | Error | undefined)[] = [STARTED],
    archive: (id: string) => void = () => {},
  ) {
    const calls: {
      workspaces: WorkspaceSpec[];
      starts: SessionSpec[];
      archived: string[];
    } = {
      workspaces: [],
      starts: [],
      archived: [],
    };
    let listed = 0;
    const runtime = {
      kind: 'paseo',
      list: () => {
        const next = listings[Math.min(listed++, listings.length - 1)]!;
        if (next instanceof Error) throw next;
        return next;
      },
      projects: () => [],
      workspace: {
        create: (spec: WorkspaceSpec) => {
          calls.workspaces.push(spec);
          return { id: 'wks_0a1b' };
        },
        archive: (id: string) => {
          calls.archived.push(id);
          archive(id);
        },
      },
      start: (spec: SessionSpec) => {
        calls.starts.push(spec);
        const next = starts[Math.min(calls.starts.length, starts.length) - 1];
        if (next instanceof Error) throw next;
        return {
          ...(next ? { id: next } : {}),
          workspaceId: spec.workspace,
        };
      },
    } as unknown as AgentRuntime;
    return { runtime, calls };
  }

  /** `launchLead` on a home with its seat state, at `now`. */
  function direct(
    runtime: AgentRuntime,
    overrides: Partial<Parameters<typeof launchLead>[0]> & {
      home?: string;
      now?: () => Date;
    } = {},
  ) {
    const home = overrides.home ?? testTempDir('seat-launch-direct-');
    if (!overrides.home) saveSeatState(home, []);
    const out: string[] = [];
    const code = launchLead(
      {
        paths: factoryPaths({ FACTORY_HOME: home }),
        env: { FACTORY_SCRATCH: join(home, 'scratch') },
        run: () => ok(),
        out: (line) => out.push(line),
        runtime,
        checkout: home,
        pause: () => {},
        ...overrides,
      },
      'opus',
    );
    return { code, out, home };
  }

  function launch(
    runtime: AgentRuntime,
    args = ['launch', 'lead', '--model', 'opus'],
    env: NodeJS.ProcessEnv = {},
  ) {
    const home = testTempDir('seat-launch-');
    const child = join(home, 'scratch', 'session-parent');
    mkdirSync(child, { mode: 0o700, recursive: true });
    writeFileSync(join(home, 'scratch', MARKER), MARKER_TEXT);
    writeFileSync(join(child, '.factory-session'), 'session-parent');
    saveSeatState(home, []);

    const paths = factoryPaths({ FACTORY_HOME: home });
    const out: string[] = [];
    const code = seatCommand(
      paths,
      args,
      { FACTORY_SCRATCH: child, ...env },
      () => {
        throw new Error('the injected runtime is used');
      },
      new Date('2026-12-25T00:00:00Z'),
      (line) => out.push(line),
      runtime,
    );
    return { code, out, home };
  }

  test('the first lead inherits the configured Git identity', () => {
    const { runtime, calls } = fakeRuntime([
      [],
      [],
      [session(STARTED, { team: PROJECT.team, role: 'lead', phase: '2' })],
    ]);
    const identity = { name: 'Seat', email: 'seat@users.noreply.github.com' };
    configured.identity = identity;
    try {
      expect(launch(runtime).code).toBe(0);
      expect(calls.starts[0]!.env).toMatchObject({
        GIT_AUTHOR_NAME: identity.name,
        GIT_COMMITTER_EMAIL: identity.email,
        GIT_CONFIG_KEY_0: 'core.hooksPath',
      });
    } finally {
      configured.identity = undefined;
    }
  });

  test('starts the lead in a local workspace on the checkout and seats it', () => {
    const { runtime, calls } = fakeRuntime([
      [],
      [],
      [session(STARTED, { team: PROJECT.team, role: 'lead', phase: '2' })],
    ]);
    const t = launch(runtime);
    const own = calls.starts[0]!.env!.FACTORY_SCRATCH!;
    expect(own.startsWith(join(t.home, 'scratch', 's-'))).toBe(true);
    expect(t.out).toEqual([
      `started lead ${STARTED} on claude/claude-opus-5-6 in wks_0a1b`,
      'assigned lead in the private factory roster',
    ]);
    expect(t.code).toBe(0);
    expect(readRoster(rosterPath(t.home))?.lead).toBe(STARTED);
    expect(calls.workspaces).toEqual([
      {
        isolation: 'local',
        path: expect.any(String),
        project: PRODUCT.paseoProjectId,
        title: 'SHOP lead',
      },
    ]);
    expect(calls.starts).toEqual([
      {
        role: 'lead',
        entry: {
          provider: 'claude',
          model: 'claude-opus-5-6',
          thinking: 'high',
          mode: 'auto',
        },
        workspace: 'wks_0a1b',
        title: `${TASK_PROJECT.name} lead`,
        labels: {
          team: PROJECT.team,
          role: 'lead',
          launchPath: 'reviewed',
          phase: '2',
          scratch: `seat:${basename(own)}`,
        },
        env: {
          FACTORY_AGENT_ROLE: 'lead',
          FACTORY_SCRATCH: own,
          TMPDIR: own,
        },
        prompt:
          firstLeadPrompt(t.home) +
          '\nKeep every scratch file in your own $FACTORY_SCRATCH folder.',
        interactive: true,
      },
    ]);
    expect(firstLeadPrompt(t.home)).toContain(`${t.home}/handover/lead.md`);
    // The first lead learns where lead-led setup is described.
    expect(firstLeadPrompt(t.home)).toContain(
      `To set a repository up under the factory for the owner, follow ${TASK_PROJECT.setupNote}.`,
    );
    expect(TASK_PROJECT.setupNote).toMatch(/\/docs\/notes\/setup\.md$/);
  });

  test('on the standalone runtime, starts the lead on the checkout with no Paseo project and seats it', () => {
    const home = realpathSync(testTempDir('seat-launch-standalone-'));
    const checkout = join(home, 'product');
    mkdirSync(checkout);
    saveSeatState(home, []);
    const noPaseo: Runner = (command, args) => {
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    };
    const runtime = createStandaloneRuntime({
      home,
      run: noPaseo,
      env: { VITEST: '1' },
    });
    const t = direct(runtime, {
      home,
      checkout,
      run: noPaseo,
      paseoProjectId: '',
    });
    expect(t.code, t.out.join('\n')).toBe(0);
    const [lead] = runtime.list();
    expect(t.out).toEqual([
      `started lead ${lead!.id} on claude/claude-opus-5-6 in ${lead!.workspaceId}`,
      'assigned lead in the private factory roster',
    ]);
    expect(readRoster(rosterPath(home))?.lead).toBe(lead!.id);
    expect(lead).toMatchObject({
      cwd: checkout,
      labels: {
        team: PROJECT.team,
        role: 'lead',
        launchPath: 'reviewed',
        phase: '2',
      },
      workspaceId: expect.stringMatching(/^ws-[0-9a-f]{12}$/),
    });
    const store = createSessionStore({ home, env: { VITEST: '1' } });
    // The owner talks to it: its turns never wait behind the builders'.
    expect(store.read(lead!.id).interactive).toBe(true);
    expect(store.inbox(lead!.id)[0]!.message.text).toBe(
      firstLeadPrompt(home) +
        '\nKeep every scratch file in your own $FACTORY_SCRATCH folder.',
    );
    // A seated launch leaves no record; one that may still start late keeps
    // the standalone workspace's ID.
    expect(readLeadLaunch(home)).toBeNull();
    const at = '2026-12-25T00:00:00.000Z';
    writeFileSync(
      join(home, 'lead-launch.json'),
      JSON.stringify({ at, workspace: lead!.workspaceId }),
    );
    expect(readLeadLaunch(home)).toEqual({ at, workspace: lead!.workspaceId });
  });

  test('keeps a listed lead, refuses beside a running one, and takes only reviewed routes from the owner shell', () => {
    const kept = fakeRuntime([[session(LEAD)]]);
    const home = testTempDir('seat-launch-kept-');
    writeRoster(home, LEAD);
    const out: string[] = [];
    expect(
      seatCommand(
        factoryPaths({ FACTORY_HOME: home }),
        ['launch', 'lead', '--model', 'opus'],
        {},
        () => ok(),
        new Date(),
        (line) => out.push(line),
        kept.runtime,
      ),
    ).toBe(0);
    expect(out).toEqual([`kept: the roster's lead ${LEAD} is listed`]);
    expect(kept.calls.starts).toEqual([]);

    const running = fakeRuntime([[session(OTHER, undefined, 'running')]]);
    const refused = launch(running.runtime);
    expect(refused.code).toBe(1);
    expect(refused.out).toEqual([
      `REFUSED: ${OTHER} already runs as the lead: seat it with crewmill seat assign lead <session>, or archive it`,
    ]);
    expect(running.calls.workspaces).toEqual([]);

    const unused = fakeRuntime([[]]);
    expect(
      launch(unused.runtime, ['launch', 'lead', '--model', 'sonnet']).out,
    ).toEqual([
      'crewmill seat launch: the lead starts on one of its reviewed routes: antigravity-opus, opus, astra, neon',
    ]);
    expect(
      launch(unused.runtime, ['launch', 'g5', '--model', 'opus']).out,
    ).toEqual(['usage: crewmill seat launch lead --model <route>']);
    const fromLead = launch(unused.runtime, undefined, {
      PASEO_AGENT_ID: LEAD,
      FACTORY_AGENT_ROLE: 'lead',
    });
    expect(fromLead.code).toBe(2);
    expect(unused.calls.starts).toEqual([]);
  });

  test('accepts neon for crewmill seat launch lead and crewmill setup --only lead while preserving the default order', async () => {
    expect(leadRoutes()).toEqual(['antigravity-opus', 'opus', 'astra', 'neon']);

    const providers = [
      { provider: 'antigravity', available: true, error: null },
    ];
    const reads = paseoReads([], providers);
    const run: Runner = (cmd, args, options) =>
      args.join(' ') === 'provider models antigravity --json'
        ? ok([{ id: 'claude-opus-5-5' }, { id: 'gemini-4-neon' }])
        : reads(cmd, args, options);
    const step = harness(
      [createLeadStep({ factoryCli: CLI, exclusion: () => null })],
      run,
    );
    expect(
      await runSetup(
        step.deps,
        step.options({ planJson: true, answers: { 'lead.model': 'neon' } }),
      ),
    ).toBe(0);
    const [leadStep] = JSON.parse(step.out.join('\n')).steps;
    expect(leadStep.detected.lines).toContain(
      'lead routes: antigravity-opus (antigravity/claude-opus-5-5), opus (claude/claude-opus-5-6, no account), astra (codex/gpt-6.2-astra, no account), neon (antigravity/gemini-4-neon)',
    );
    expect(leadStep.questions).toEqual([
      expect.objectContaining({
        id: 'lead.model',
        options: [
          {
            value: 'antigravity-opus',
            label:
              'antigravity/claude-opus-5-5 (account antigravity-claude) - preset: antigravity-opus',
          },
          {
            value: 'neon',
            label:
              'antigravity/gemini-4-neon (account antigravity-gemini) - preset: neon',
          },
        ],
        suggestion: 'antigravity-opus',
        open: false,
      }),
    ]);
    expect(leadStep.changes).toContainEqual(
      expect.objectContaining({
        summary:
          'start the lead session on antigravity/gemini-4-neon and seat it',
        args: seatArgs('launch', 'lead', '--model', 'neon'),
      }),
    );

    const { runtime, calls } = fakeRuntime([
      [],
      [],
      [
        {
          ...session(STARTED, { team: PROJECT.team, role: 'lead', phase: '2' }),
          provider: 'antigravity/gemini-4-neon',
        },
      ],
    ]);
    const home = testTempDir('seat-launch-neon-');
    saveSeatState(home, []);
    const out: string[] = [];
    const code = launchLead(
      {
        paths: factoryPaths({ FACTORY_HOME: home }),
        env: { FACTORY_SCRATCH: join(home, 'scratch') },
        run: () => ok(),
        out: (line) => out.push(line),
        runtime,
        checkout: home,
        pause: () => {},
        exclusion: () => null,
      },
      'neon',
    );
    expect(code, out.join('\n')).toBe(0);
    expect(out).toEqual([
      `started lead ${STARTED} on antigravity/gemini-4-neon in wks_0a1b`,
      'assigned lead in the private factory roster',
    ]);
    expect(calls.starts[0]?.entry).toEqual({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      thinking: 'high',
      mode: 'full-access',
    });
    expect(readRoster(rosterPath(home))?.lead).toBe(STARTED);
  });

  test('standalone catalogs omit hidden and malformed rows and report a missing CLI catalog', () => {
    const run: Runner = (cmd, args) => {
      if (cmd === 'paseo') throw new Error('inactive runtime');
      if (cmd === 'claude' && args[0] === 'auth') return ok({ loggedIn: true });
      if (cmd === 'codex' && args[0] === 'login') return ok('Logged in');
      if (cmd === 'codex' && args[0] === 'debug')
        return ok({
          models: [
            { slug: 'good' },
            { slug: 'hidden', visibility: 'hide' },
            { slug: 'a/b' },
            { slug: 'x'.repeat(101) },
          ],
        });
      if (cmd === 'codex' || cmd === 'claude') return ok(cmd + ' 1.0.0');
      return { code: 127, stdout: '', stderr: '' };
    };
    const fallback: string[] = [];
    expect([
      ...liveModels(
        'standalone',
        run,
        { CLAUDE_CONFIG_DIR: testTempDir('config-') },
        testTempDir('models-'),
        fallback,
      ),
    ]).toEqual(['codex/good']);
    expect(fallback).toEqual(['claude']);
  });

  test('catalog reads have exact arguments and reject invalid or unaccounted models', () => {
    for (const [command, ...args] of [
      ['paseo', 'provider', 'models', 'claude', '--json'],
      ['codex', 'debug', 'models'],
      ['agy', 'models'],
    ]) {
      expect(readsOnly(command!, args)).toBe(true);
      expect(readsOnly(command!, [...args, '--extra'])).toBe(false);
    }
    const probe = paseoReads(
      [],
      [{ provider: 'antigravity', available: true, error: null }],
    );
    const run: Runner = (cmd, args, opts) =>
      args[1] === 'models'
        ? ok([
            'unknown',
            'claude-x',
            'gemini-y',
            'claude-:',
            'claude-+',
            'claude-' + 'x'.repeat(58),
            { id: 'claude-secret', visibility: 'hide' },
          ])
        : probe(cmd, args, opts);
    expect([...liveModels('paseo', run, {})]).toEqual([
      'antigravity/claude-x',
      'antigravity/gemini-y',
    ]);
  });

  test('the seated lead cannot use the setup flag through either session identity', () => {
    const fake = fakeRuntime([[]]);
    const home = testTempDir('seated-agent-');
    writeRoster(home, LEAD);
    for (const env of [
      { PASEO_AGENT_ID: LEAD },
      { CREWMILL_SESSION_ID: LEAD },
    ]) {
      const output: string[] = [];
      expect(
        seatCommand(
          factoryPaths({ FACTORY_HOME: home }),
          ['launch', 'lead', '--setup-model', 'claude/new'],
          { ...env, FACTORY_AGENT_ROLE: 'lead' },
          paseoReads([]),
          new Date(),
          (line) => output.push(line),
          fake.runtime,
        ),
      ).toBe(2);
      expect(output).toEqual(['crewmill seat launch: use the owner shell']);
    }
    expect(fake.calls.workspaces).toEqual([]);
    expect(fake.calls.starts).toEqual([]);
  });

  test('launches a listed setup model with provenance only when its account permits it', () => {
    const fake = fakeRuntime([
      [],
      [],
      [session(STARTED, { team: PROJECT.team, role: 'lead', phase: '2' })],
    ]);
    const home = testTempDir('setup-listed-');
    saveSeatState(home, []);
    const deps = {
      paths: factoryPaths({ FACTORY_HOME: home }),
      env: { FACTORY_SCRATCH: join(home, 'scratch') },
      run: paseoReads([]),
      runtime: fake.runtime,
      checkout: home,
      out: () => {},
      pause: () => {},
    };
    expect(
      launchLead(
        { ...deps, exclusion: () => 'reserved' },
        'claude/claude-opus-5-6',
        true,
      ),
    ).toBe(1);
    expect(fake.calls.workspaces).toEqual([]);
    expect(fake.calls.starts).toEqual([]);
    expect(
      launchLead(
        { ...deps, exclusion: () => null },
        'claude/claude-opus-5-6',
        true,
      ),
    ).toBe(0);
    expect(fake.calls.starts[0]?.labels?.launchPath).toBe('setup');
  });

  test('only the owner can launch a setup model and it must still be listed', () => {
    const fake = fakeRuntime([[]]);
    const args = ['launch', 'lead', '--setup-model', 'claude/missing'];
    for (const env of [
      { FACTORY_AGENT_ROLE: 'lead' },
      { PASEO_AGENT_ID: LEAD },
    ]) {
      expect(launch(fake.runtime, args, env).out.join(' ')).toContain(
        'use the owner shell',
      );
    }
    const home = testTempDir('launch-model-');
    const out: string[] = [];
    expect(
      seatCommand(
        factoryPaths({ FACTORY_HOME: home }),
        args,
        {},
        paseoReads([]),
        new Date(),
        (line) => out.push(line),
        fake.runtime,
      ),
    ).toBe(2);
    expect(out).toEqual([
      'REFUSED: the runtime no longer lists this lead model',
    ]);
    expect(fake.calls.workspaces).toEqual([]);
  });

  test('a session not listed in time is named for a later seat assign', () => {
    const { runtime } = fakeRuntime([[]]);
    const pauses: number[] = [];
    const t = direct(runtime, { pause: (ms) => pauses.push(ms) });
    expect(t.code).toBe(1);
    expect(pauses).toEqual([2_000, 2_000, 2_000, 2_000]);
    expect(t.out.at(-1)).toBe(
      `REFUSED: ${STARTED} is not listed yet: once it is listed, run crewmill seat assign lead ${STARTED}`,
    );
    expect(existsSync(rosterPath(t.home))).toBe(false);
    expect(readLeadLaunch(t.home)).toEqual({
      at: expect.any(String),
      workspace: 'wks_0a1b',
      session: STARTED,
    });
  });

  test('a start that is not confirmed holds off a second launch for the late-start grace', () => {
    const at = new Date('2026-12-25T10:00:00.000Z');
    const minutes = (n: number) => () => new Date(at.getTime() + n * 60_000);
    const failed = fakeRuntime([[]], [new Error('paseo run timed out')]);
    const first = direct(failed.runtime, { now: minutes(0) });
    expect(first.code).toBe(1);
    expect(first.out).toEqual([
      "FAILED: the lead's start in workspace wks_0a1b was not confirmed (paseo run timed out): it may still start late, so no new launch before 2026-12-25T10:10:00.000Z; once it is listed, crewmill setup --only lead seats it",
    ]);
    expect(readLeadLaunch(first.home)).toEqual({
      at: '2026-12-25T10:00:00.000Z',
      workspace: 'wks_0a1b',
    });

    // A relaunch within the grace starts nothing.
    const again = fakeRuntime([[]]);
    const second = direct(again.runtime, { home: first.home, now: minutes(1) });
    expect(second.code).toBe(1);
    expect(second.out).toEqual([
      'REFUSED: the lead launch at 2026-12-25T10:00:00.000Z (workspace wks_0a1b) may still start late: no new launch before 2026-12-25T10:10:00.000Z; once it is listed, crewmill setup --only lead seats it',
    ]);
    expect(again.calls.workspaces).toEqual([]);
    expect(again.calls.starts).toEqual([]);

    // The step plans no launch meanwhile, and verify says how long to wait.
    const step = harness(
      [createLeadStep({ factoryCli: CLI })],
      paseoReads([]),
      first.home,
    );
    const pending = readLeadLaunch(first.home)!;
    writeFileSync(
      join(first.home, 'lead-launch.json'),
      JSON.stringify({ ...pending, at: new Date().toISOString() }),
    );
    return runSetup(
      step.deps,
      step.options({ yes: true, answers: { 'lead.model': 'opus' } }),
    ).then((code) => {
      expect(code).toBe(1);
      expect(step.made).toEqual([]);
      expect(step.out).toContainEqual(
        expect.stringMatching(
          /^ {4}lead launch: started at \S+ in wks_0a1b, not listed yet; it may still start late until \S+$/,
        ),
      );
      expect(step.out).toContainEqual(
        expect.stringMatching(
          /^ {2}FAILED lead: wait for the lead launch in wks_0a1b to be listed, or until \S+, then run crewmill setup --only lead$/,
        ),
      );

      // Past the grace, with nothing started late, it launches again and
      // clears the record once seated.
      const late = fakeRuntime([
        [],
        [session(STARTED, { team: PROJECT.team, role: 'lead', phase: '2' })],
      ]);
      writeFileSync(
        join(first.home, 'lead-launch.json'),
        JSON.stringify({ ...pending, workspace: 'wks_0dead' }),
      );
      const third = direct(late.runtime, {
        home: first.home,
        now: minutes(11),
      });
      expect(third.code).toBe(0);
      // The first launch's workspace, in which no session started, is archived.
      expect(late.calls.archived).toEqual(['wks_0dead']);
      expect(third.out[0]).toBe(
        'archived the workspace wks_0dead of the lead launch at 2026-12-25T10:00:00.000Z: no session started in it',
      );
      expect(late.calls.starts).toHaveLength(1);
      expect(readRoster(rosterPath(first.home))?.lead).toBe(STARTED);
      expect(existsSync(join(first.home, 'lead-launch.json'))).toBe(false);
    });
  });

  test('past the grace, an earlier launch’s workspace a session runs in is kept, and one that will not archive is named', () => {
    const at = new Date('2026-12-25T10:00:00.000Z');
    const after = () => new Date(at.getTime() + 11 * 60_000);
    const stale = (home: string) =>
      writeFileSync(
        join(home, 'lead-launch.json'),
        JSON.stringify({ at: at.toISOString(), workspace: 'wks_0dead' }),
      );
    const other = {
      ...session('44444444-4444-4444-8444-444444444444', {
        team: PROJECT.team,
        role: 'backend-a',
      }),
      workspaceId: 'wks_0dead',
    };
    const lead = session(STARTED, {
      team: PROJECT.team,
      role: 'lead',
      phase: '2',
    });
    const used = fakeRuntime([[other], [other, lead]]);
    const home = testTempDir('seat-launch-stale-');
    saveSeatState(home, []);
    stale(home);
    const kept = direct(used.runtime, { home, now: after });
    expect(kept.code).toBe(0);
    expect(used.calls.archived).toEqual([]);
    expect(kept.out[0]).toBe(
      `started lead ${STARTED} on claude/claude-opus-5-6 in wks_0a1b`,
    );

    const refused = fakeRuntime([[], [lead]], [STARTED], () => {
      throw new Error('paseo workspace archive failed: busy');
    });
    const second = testTempDir('seat-launch-stale-');
    saveSeatState(second, []);
    stale(second);
    const named = direct(refused.runtime, { home: second, now: after });
    expect(named.code).toBe(0);
    expect(named.out[0]).toBe(
      'the workspace wks_0dead of the lead launch at 2026-12-25T10:00:00.000Z was not archived (paseo workspace archive failed: busy): archive it by hand',
    );
    expect(refused.calls.starts).toHaveLength(1);
  });

  test('a start the runtime took without naming its session is unconfirmed and holds off a second launch', () => {
    const at = new Date('2026-12-25T10:00:00.000Z');
    const { runtime } = fakeRuntime([[]], [undefined]);
    const t = direct(runtime, { now: () => at });
    expect(t.code).toBe(1);
    expect(t.out).toEqual([
      "FAILED: the lead's start in workspace wks_0a1b was not confirmed (the runtime named no session): it may still start late, so no new launch before 2026-12-25T10:10:00.000Z; once it is listed, crewmill setup --only lead seats it",
    ]);
    expect(readLeadLaunch(t.home)).toEqual({
      at: '2026-12-25T10:00:00.000Z',
      workspace: 'wks_0a1b',
    });
  });

  test('a listing that fails after the start names the session for a later seat assign', () => {
    const { runtime } = fakeRuntime([
      [],
      new Error('Cannot connect to daemon'),
    ]);
    const t = direct(runtime);
    expect(t.code).toBe(1);
    expect(t.out).toEqual([
      `started lead ${STARTED} on claude/claude-opus-5-6 in wks_0a1b`,
      `REFUSED: the sessions could not be read (Cannot connect to daemon): once it is listed, run crewmill seat assign lead ${STARTED}`,
    ]);
    expect(existsSync(rosterPath(t.home))).toBe(false);
    expect(readLeadLaunch(t.home)?.session).toBe(STARTED);
  });

  test('refuses before opening anything without a seat state, a Paseo project, a checkout or an account the lead may use', () => {
    const cases: [Parameters<typeof direct>[1], string][] = [
      [
        { paseoProjectId: 'prj_0000000000000000' },
        'add the checkout as a Paseo project first',
      ],
      [{ paseoProjectId: '' }, 'add the checkout as a Paseo project first'],
      [{ checkout: null }, 'REFUSED: the product checkout could not be found'],
      [
        { home: testTempDir('seat-launch-no-state-') },
        'REFUSED: the private seat state is missing: run crewmill seat init first',
      ],
      [
        {
          exclusion: (account, role) =>
            account === 'claude' && role === 'lead'
              ? 'reserved for reviewer, security'
              : null,
        },
        "REFUSED: the opus route's account is not for the lead: reserved for reviewer, security",
      ],
    ];
    for (const [overrides, message] of cases) {
      const { runtime, calls } = fakeRuntime([[]]);
      const t = direct(runtime, overrides);
      expect(t.code).toBe(1);
      expect(t.out).toEqual([expect.stringContaining(message)]);
      expect(calls.workspaces).toEqual([]);
      expect(calls.starts).toEqual([]);
      expect(existsSync(join(t.home, 'lead-launch.json'))).toBe(false);
    }
  });
});

/**
 * A `paseo` stand-in that keeps the sessions it starts: each call's arguments
 * go to `calls` (NUL between arguments, RS after each call), and `ls` lists
 * what `run` started.
 */
const PASEO_STUB = `state="$PASEO_STUB_STATE"
printf '%s\\0' "$@" >> "$state/calls"; printf '\\036' >> "$state/calls"
case "$1 $2" in
  "--version ") echo '0.19.2' ;;
  "provider models") echo '[{"id":"claude-opus-5-6"}]' ;;
  "status --json") echo '${JSON.stringify(STATUS)}' ;;
  "ls --json") if [ -f "$state/listing" ]; then cat "$state/listing"; else echo '[]'; fi ;;
  "workspace create") echo '{"workspaceId":"wks_0a1b","cwd":"'"$6"'"}' ;;
  "run --no-wait") echo '[{"id":"${STARTED}","name":"Acme Shop lead","provider":"claude/claude-opus-5-6","status":"running","labels":{"team":"${PROJECT.team}","role":"lead","phase":"2"},"workspaceId":"wks_0a1b"}]' > "$state/listing"
    echo '{"agentId":"${STARTED}"}' ;;
  *) echo "unexpected paseo call: $*" >&2; exit 1 ;;
esac`;

describe('crewmill setup --only lead, end to end', () => {
  test('starts, seats and initializes the lead once, keeps it on a second run, and starts nothing in --dry-run', () => {
    const home = testTempDir('setup-lead-home-');
    const bin = testTempDir('setup-lead-bin-');
    const state = testTempDir('setup-lead-paseo-');
    stub(bin, 'paseo', PASEO_STUB);
    const answers = join(home, 'setup.yml');
    writeFileSync(answers, 'lead.model: opus\n');
    const setup = (...args: string[]) =>
      spawnSync(process.execPath, [...NODE_ARGS, 'setup', ...args], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          FACTORY_HOME: home,
          FACTORY_SCRATCH: join(home, 'scratch'),
          PASEO_STUB_STATE: state,
        },
        encoding: 'utf8',
        timeout: 60_000,
      });
    const calls = () =>
      existsSync(join(state, 'calls'))
        ? readFileSync(join(state, 'calls'), 'utf8')
            .split('\x1e')
            .filter(Boolean)
            .map((call) => call.split('\0').slice(0, -1))
        : [];
    const writes = () =>
      calls().filter(
        ([verb, second]) =>
          verb === 'run' || (verb === 'workspace' && second === 'create'),
      );

    const dry = setup('--only', 'lead', '--answers', answers, '--dry-run');
    expect(dry.stderr).toBe('');
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('seat launch lead --model opus');
    expect(writes()).toEqual([]);
    expect(existsSync(join(home, 'seat-state.json'))).toBe(false);
    expect(existsSync(rosterPath(home))).toBe(false);

    const first = setup('--only', 'lead', '--answers', answers, '--yes');
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(`  lead: ${STARTED} is seated`);
    expect(first.stdout).toContain('  lead: done');
    expect(readSeatState(home)).toEqual({ version: 1, decisions: [] });
    expect(readRoster(rosterPath(home))?.lead).toBe(STARTED);
    const [workspace, run] = writes();
    const own = run!
      .find((arg) => arg.startsWith('FACTORY_SCRATCH='))!
      .slice('FACTORY_SCRATCH='.length);
    expect(own.startsWith(join(home, 'scratch', 's-'))).toBe(true);
    expect(workspace).toEqual(
      paseoWorkspaceCreateArgs(
        workspaceSpec('lead', workspace![5]!, PRODUCT.paseoProjectId),
      ),
    );
    expect(run).toEqual([
      'run',
      '--no-wait',
      '--title',
      `${TASK_PROJECT.name} lead`,
      '--provider',
      'claude/claude-opus-5-6',
      '--thinking',
      'high',
      '--mode',
      'auto',
      '--workspace',
      'wks_0a1b',
      '--label',
      `team=${PROJECT.team}`,
      '--label',
      'role=lead',
      '--label',
      'launchPath=reviewed',
      '--label',
      'phase=2',
      '--label',
      `scratch=seat:${basename(own)}`,
      '--env',
      'FACTORY_AGENT_ROLE=lead',
      '--env',
      `FACTORY_SCRATCH=${own}`,
      '--env',
      `TMPDIR=${own}`,
      '--json',
      firstLeadPrompt(home) +
        '\nKeep every scratch file in your own $FACTORY_SCRATCH folder.',
    ]);

    const again = setup('--only', 'lead', '--answers', answers, '--yes');
    expect(again.stderr).toBe('');
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('  changes: none');
    expect(writes()).toHaveLength(2);
    expect(readRoster(rosterPath(home))?.lead).toBe(STARTED);
  });
});

describe('the first-work step', () => {
  const labels: FirstWorkLabels = {
    task: 'type:task',
    roles: ['role:platform'],
    waves: ['wave:one'],
    wavesLimited: true,
    rolePrefix: 'role:',
    wavePrefix: 'wave:',
    epicPrefix: 'epic:',
    sizePrefix: 'size:',
  };

  test('the template follows the waves that may start', () => {
    expect(issueTemplate('o/r', labels)[4]).toBe(
      '    wave:one       the wave it belongs to; fresh tasks start only in wave:one',
    );
    expect(issueTemplate('o/r', { ...labels, waves: [] })).toContain(
      '    wave:<name>    task.startWaves is empty, so no fresh task starts until it names a wave',
    );
    expect(issueTemplate('o/r', { ...labels, waves: [] }).at(-1)).toBe(
      "  gh issue create -R o/r --title '<title>' --label role:platform --label type:task --body-file <file>",
    );
  });

  test('a body filled in from the template holds the task on the issues it names', () => {
    const template = issueTemplate('o/r', labels);
    // The body lines as written to the body file: below "body:", without the
    // listing's indent, with the placeholder filled in.
    const body = template
      .slice(template.indexOf('  body:') + 1)
      .filter((line) => line.startsWith('    '))
      .map((line) => line.slice(4))
      .join('\n')
      .replaceAll('<N>', '12');
    expect(body).toBe(
      '## Acceptance criteria\n- what is true once it is done, one line each\nDepends on: #12',
    );
    expect(issueBodyDependencies(body)).toEqual(['12']);
    // The note's form for several issues, written on the same line.
    const several = /name several as (#\d+(?:, #\d+)+)/.exec(
      template.join('\n'),
    )?.[1];
    expect(several).toBe('#12, #34');
    expect(issueBodyDependencies(body.replace('#12', several!))).toEqual([
      '12',
      '34',
    ]);
  });

  /** Each builder role label's open issues; a role not named has none. */
  function issues(
    byRole: Record<string, RunResult> | RunResult = {},
    asked: string[] = [],
  ): Runner {
    return (command, args) => {
      const role = args[5]!;
      expect([command, ...args]).toEqual([
        'gh',
        'issue',
        'list',
        '--repo',
        PRODUCT.repo,
        '--label',
        role,
        '--state',
        'open',
        '--limit',
        '100',
        '--json',
        'number,title,body,labels,state',
      ]);
      asked.push(role);
      if ('code' in byRole) return byRole as RunResult;
      return (byRole as Record<string, RunResult>)[role] ?? ok([]);
    };
  }

  test('lists the open task issues of every builder role and prints no template once there is one', async () => {
    const asked: string[] = [];
    const long =
      'Show the cart total with taxes and shipping on every page of the checkout';
    const t = harness(
      [createFirstWorkStep()],
      issues(
        {
          'role:frontend': ok([{ number: 9, title: 'Add the first page' }]),
          'role:backend': ok([
            { number: 10, title: long },
            { number: 9, title: 'Add the first page' },
          ]),
        },
        asked,
      ),
    );
    expect(await runSetup(t.deps, t.options())).toBe(0);
    // Detect, then verify detecting afresh: each builder role label once each.
    const roles = [
      'role:backend',
      'role:frontend',
      'role:platform',
      'role:realtime',
      'role:design',
    ];
    expect(asked).toEqual([...roles, ...roles]);
    // An issue with two role labels counts once; the newest comes first.
    expect(t.out).toContain(
      '    open task issues: 2 (#10 Show the cart total with taxes and shipping on every...; #9 Add the first page)',
    );
    expect(t.out.join('\n')).not.toContain('file each task as one issue');
    expect(t.out).toContain('  open task issues: 2');
    expect(t.out).toContain('  first-work: done');

    // A full page says there may be more.
    const full = harness(
      [createFirstWorkStep()],
      issues({
        'role:platform': ok(
          Array.from({ length: 100 }, (_, index) => ({
            number: index + 1,
            title: `Task ${index + 1}`,
          })),
        ),
      }),
    );
    expect(await runSetup(full.deps, full.options())).toBe(0);
    expect(full.out).toContainEqual(
      expect.stringMatching(
        /^ {4}open task issues: 100 or more \(#100 Task 100;/,
      ),
    );
  });

  test('refuses goal mode until it exists, and fails verify when the issues cannot be read', async () => {
    const goal = harness([createFirstWorkStep()], issues());
    expect(
      await runSetup(
        goal.deps,
        goal.options({ answers: { firstWork: 'goal' } }),
      ),
    ).toBe(2);
    expect(goal.err.join('\n')).toContain(
      'question firstWork (first-work): the answer is one of template, not "goal"',
    );
    const template = harness([createFirstWorkStep()], issues());
    expect(
      await runSetup(
        template.deps,
        template.options({ answers: { firstWork: 'template' } }),
      ),
    ).toBe(0);

    const offered = harness(
      [createFirstWorkStep({ goalMode: true })],
      issues(),
    );
    expect(
      await runSetup(offered.deps, offered.options({ planJson: true })),
    ).toBe(0);
    expect(
      JSON.parse(offered.out.join('\n')).steps[0].questions[0].options,
    ).toEqual([
      { value: 'template', label: 'By hand: file issues from the template' },
      {
        value: 'goal',
        label: 'Start a goal: the lead plans and files the issues',
      },
    ]);

    const down = harness(
      [createFirstWorkStep()],
      issues({
        'role:frontend': {
          code: 1,
          stdout: '',
          stderr: 'HTTP 401: Bad credentials',
        },
      }),
    );
    expect(await runSetup(down.deps, down.options())).toBe(1);
    expect(down.out).toContain(
      `  FAILED first work: check that gh can read the issues of ${PRODUCT.repo} (gh auth status)`,
    );
  });
});
