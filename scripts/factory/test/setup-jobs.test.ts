import { readsOnly, readOnlyRunner } from '../setup/changes.ts';
import { dashboardResponds } from '../dashboard-probe.ts';
import {
  registerInstallation,
  registryFile,
} from '../installation-registry.ts';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { terminalAnswer } from '../setup/cli.ts';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  resolveJobPrefix,
  selectLegacyInstallation,
  type LegacyInstallation,
} from '../legacy-installation.ts';
import { realRunner, type RunResult, type Runner } from '../runner.ts';
import { renderUnit } from '../platform/systemd.ts';
import { launchdPlistPath } from '../setup/changes.ts';
import {
  runDoctorSteps,
  runSetup,
  type EngineDeps,
  type SetupIo,
  type SetupOptions,
} from '../setup/engine.ts';
import { loadSetupState, setupStatePath } from '../setup/state-file.ts';
import {
  createJobsStep,
  presetOptionalJobs,
  readPlistEnv,
  validateOptionalJobs,
  type JobsStepOptions,
} from '../setup/steps/jobs.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';
import { stub } from './product-pin-fixture.ts';
import { expectPlanSchema } from './setup-plan-schema.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SCRIPTS_DIR = join(REPO_ROOT, 'scripts', 'factory');

const ok: RunResult = { code: 0, stdout: '', stderr: '' };
const fail: RunResult = { code: 1, stdout: '', stderr: 'not loaded' };

function writePlist(
  userHome: string,
  label: string,
  env: Record<string, string> = {},
) {
  const path = launchdPlistPath(userHome, label);
  mkdirSync(join(userHome, 'Library', 'LaunchAgents'), { recursive: true });
  const entries = Object.entries(
    label.endsWith('.sweep') ? { FACTORY_SWEEP_WAKE: '300', ...env } : env,
  )
    .map(([key, value]) => `    <key>${key}</key><string>${value}</string>`)
    .join('\n');
  writeFileSync(
    path,
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n  <key>Label</key><string>${label}</string>\n  <key>EnvironmentVariables</key><dict>\n${entries}\n  </dict>\n</dict></plist>\n`,
  );
  return path;
}

interface MockWorld {
  home: string;
  userHome: string;
  uid: number;
  loaded: Set<string>;
  ran: { command: string; args: string[] }[];
  out: string[];
  err: string[];
  deps: EngineDeps;
}

const jobsPrompt = vi.hoisted(() => vi.fn());
vi.mock('@clack/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@clack/core')>()),
  MultiSelectPrompt: jobsPrompt,
}));

/**
 * A stateful mock launchd + installer runner: `launchctl print` reads `loaded`,
 * and running an installer writes the exact plists and marks them loaded (with
 * `recycle/install.sh dry` writing FACTORY_RECYCLE=dry and never reviews).
 */
function mockWorld(
  options: {
    prefix?: string;
    stepOptions?: JobsStepOptions;
    env?: NodeJS.ProcessEnv;
    interactive?: boolean;
    typed?: string[];
    confirm?: boolean;
    appPresent?: boolean;
  } = {},
): MockWorld {
  const root = testTempDir('setup-jobs-');
  const home = join(root, 'factory-home');
  const userHome = join(root, 'user-home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(userHome, '.local/bin'), { recursive: true });
  writeFileSync(join(userHome, '.local/bin/crewmill'), '');
  if (options.env?.FACTORY_INSTALLATION) {
    const name = options.env.FACTORY_INSTALLATION;
    writeFileSync(join(userHome, `.local/bin/crewmill-${name}`), '');
  }
  if (options.appPresent !== false)
    mkdirSync(join(home, 'app', '.git'), { recursive: true });
  const uid = 501;
  const prefix = options.prefix ?? 'io.github.crewmill.';
  const loaded = new Set<string>();
  const ran: MockWorld['ran'] = [];
  const out: string[] = [];
  const err: string[] = [];
  const typed = [...(options.typed ?? [])];

  const installAgent = (name: string, env: Record<string, string> = {}) => {
    const label = `${prefix}${name}`;
    writePlist(userHome, label, env);
    loaded.add(label);
  };

  const run: Runner = (command, args) => {
    ran.push({ command, args });
    if (command === 'launchctl' && args[0] === 'print') {
      const target = args[1] ?? '';
      const label = target.replace(`gui/${uid}/`, '');
      return loaded.has(label) ? ok : fail;
    }
    if (command === 'bash' && args[0]) {
      const script = args[0];
      const mode = args[1];
      if (script.endsWith('/watch/install.sh')) installAgent('watch');
      else if (script.endsWith('/agents/install.sh')) installAgent('agents');
      else if (script.endsWith('/recycle/install.sh')) {
        installAgent('recycle', { FACTORY_RECYCLE: mode ?? 'off' });
        if (mode === 'on') installAgent('reviews', { FACTORY_RECYCLE: 'on' });
      } else if (script.endsWith('/workspace-sweep/install.sh'))
        installAgent('workspace-sweep', {
          FACTORY_WORKSPACE_SWEEP: mode ?? 'off',
        });
      else if (script.endsWith('/sweep/install.sh'))
        installAgent('sweep', { FACTORY_SWEEP: mode ?? 'off' });
      else if (script.endsWith('/dashboard/install.sh')) {
        installAgent('dashboard');
        installAgent('truth');
      } else if (script.endsWith('/cost/install.sh')) installAgent('cost');
      else if (script.endsWith('/backup/install.sh')) installAgent('backup');
      return ok;
    }
    return ok;
  };

  const io: SetupIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    interactive: options.interactive ?? false,
    ask: async (question) => {
      const next = typed.shift();
      if (next === undefined)
        throw new Error(`nothing typed for ${question.id}`);
      return next;
    },
    confirm: async () => options.confirm ?? true,
    waitForPerson: async () => {},
    now: () => new Date('2026-12-25T06:00:00Z'),
  };

  const step = createJobsStep({
    scriptsDir: SCRIPTS_DIR,
    ...options.stepOptions,
  });

  return {
    home,
    userHome,
    uid,
    loaded,
    ran,
    out,
    err,
    deps: {
      caller: { kind: 'owner' },
      steps: [step],
      home,
      userHome,
      uid,
      env: {
        HOME: userHome,
        FACTORY_HOME: home,
        // These tests model a Mac's launchd, on any host.
        FACTORY_SCHEDULER: 'launchd',
        ...options.env,
      },
      run,
      io,
    },
  };
}

function preinstallCollect(w: MockWorld, prefix = 'io.github.crewmill.') {
  const label = `${prefix}collect`;
  writePlist(w.userHome, label);
  w.loaded.add(label);
}

const setupOptions = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
  dryRun: false,
  yes: false,
  planJson: false,
  answers: {},
  ...overrides,
});

function makeCheckoutWithProject(yaml: string): string {
  const dir = testTempDir('setup-jobs-checkout-');
  const checkout = projectFixture(join(dir, 'product'));
  writeFileSync(join(checkout, '.factory', 'project.yml'), yaml);
  fixtureGit(checkout, 'add', '.factory/project.yml');
  fixtureGit(checkout, 'commit', '-m', 'Configure project preset');
  fixtureGit(
    checkout,
    'update-ref',
    'refs/remotes/origin/main',
    fixtureGit(checkout, 'rev-parse', 'HEAD'),
  );
  return checkout;
}

describe('jobs setup step previews', () => {
  test('--dry-run lists every launchd label and plist for solo and team without running top-level install.sh', async () => {
    const solo = mockWorld();
    expect(
      await runSetup(
        solo.deps,
        setupOptions({ dryRun: true, answers: { preset: 'solo', jobs: [] } }),
      ),
    ).toBe(0);
    const soloOut = solo.out.join('\n');
    expect(soloOut).toContain(
      'collect (io.github.crewmill.collect): not installed (installed by scripts/factory/install.sh)',
    );
    expect(soloOut).not.toContain('scripts/factory/install.sh:');
    for (const name of ['watch', 'recycle', 'sweep', 'workspace-sweep']) {
      const label = `io.github.crewmill.${name}`;
      expect(soloOut).toContain(`label: ${label}`);
      expect(soloOut).toContain(
        `plist: ${launchdPlistPath(solo.userHome, label)}`,
      );
    }
    // Task runner is always dry, noting reviews starts when verify switches it on.
    expect(soloOut).toContain('recycle/install.sh dry');
    expect(soloOut).not.toContain('recycle/install.sh on');
    expect(soloOut).toContain(
      `which also loads io.github.crewmill.reviews from ${launchdPlistPath(solo.userHome, 'io.github.crewmill.reviews')}`,
    );
    // Optional jobs are not planned for solo with jobs: [].
    expect(soloOut).not.toContain('dashboard/install.sh');
    expect(soloOut).not.toContain('cost/install.sh');
    expect(soloOut).not.toContain('backup/install.sh');
    expect(solo.ran).toEqual([]);

    // Team preset with all optional jobs lists all 8 launchd labels and plists (including dashboard + truth).
    const team = mockWorld();
    expect(
      await runSetup(
        team.deps,
        setupOptions({
          dryRun: true,
          answers: { preset: 'team', jobs: ['dashboard', 'cost', 'backup'] },
        }),
      ),
    ).toBe(0);
    const teamOut = team.out.join('\n');
    for (const name of [
      'watch',
      'recycle',
      'sweep',
      'workspace-sweep',
      'dashboard',
      'truth',
      'cost',
      'backup',
    ]) {
      const label = `io.github.crewmill.${name}`;
      expect(teamOut).toContain(`label: ${label}`);
      expect(teamOut).toContain(
        `plist: ${launchdPlistPath(team.userHome, label)}`,
      );
    }
    expect(teamOut).toContain('recycle/install.sh dry');
    expect(teamOut).not.toContain('recycle/install.sh on');
    expect(team.ran).toEqual([]);
  });

  test('--plan --json suggests optional jobs from preset (team and custom) and previews named installations', async () => {
    const teamCheckout = makeCheckoutWithProject(
      [
        'version: 1',
        'preset: team',
        'factoryJobPrefix: io.example.shop.',
        'product:',
        '  repo: acme/shop',
        '  base: main',
        '  queueChecks: [CI result]',
        'builderSeats:',
        '  - role: platform',
        '    slots: 2',
      ].join('\n') + '\n',
    );
    const w = mockWorld({
      prefix: 'io.example.shop.',
      stepOptions: { checkout: teamCheckout },
    });
    expect(await runSetup(w.deps, setupOptions({ planJson: true }))).toBe(0);
    const plan = JSON.parse(w.out.join('\n'));
    expect(plan.steps[0].id).toBe('jobs');
    expect(plan.steps[0].detected.facts).toMatchObject({
      prefix: 'io.example.shop.',
      detectedPreset: 'team',
    });
    expect(plan.steps[0].questions).toEqual([
      expect.objectContaining({
        id: 'jobs',
        kind: 'list',
        options: expect.arrayContaining([
          expect.objectContaining({ value: 'backup' }),
        ]),
        suggestion: ['dashboard', 'cost', 'backup'],
        open: true,
      }),
    ]);

    // Custom preset asks with all jobs suggested, then applies the chosen optional jobs.
    const customCheckout = makeCheckoutWithProject(
      [
        'version: 1',
        'preset: custom',
        'product:',
        '  repo: acme/shop',
        '  base: main',
        '  queueChecks: [CI result]',
        'builderSeats:',
        '  - role: platform',
      ].join('\n') + '\n',
    );
    const custom = mockWorld({
      stepOptions: { checkout: customCheckout },
      interactive: true,
      typed: ['cost'],
      confirm: true,
    });
    preinstallCollect(custom);
    expect(await runSetup(custom.deps, setupOptions({ planJson: true }))).toBe(
      0,
    );
    const customPlan = JSON.parse(custom.out.join('\n'));
    expect(customPlan.steps[0].detected.facts.detectedPreset).toBe('custom');
    expect(customPlan.steps[0].questions).toEqual([
      expect.objectContaining({
        id: 'jobs',
        suggestion: ['dashboard', 'cost', 'backup'],
        reason: 'custom preset includes all optional jobs by default',
        open: true,
      }),
    ]);
    custom.out.length = 0;
    expect(await runSetup(custom.deps, setupOptions())).toBe(0);
    expect(
      custom.ran
        .filter((call) => call.command === 'bash')
        .map((call) => call.args[0]!.replace(`${SCRIPTS_DIR}/`, '')),
    ).toEqual([
      'watch/install.sh',
      'recycle/install.sh',
      'sweep/install.sh',
      'workspace-sweep/install.sh',
      'cost/install.sh',
    ]);

    // Named installation puts the name on every previewed label and plist.
    const answered = mockWorld({
      prefix: 'io.example.shop-demo.',
      stepOptions: { checkout: teamCheckout },
      env: { FACTORY_INSTALLATION: 'demo' },
    });
    expect(
      await runSetup(
        answered.deps,
        setupOptions({ planJson: true, answers: { jobs: ['dashboard'] } }),
      ),
    ).toBe(0);
    const answeredPlan = JSON.parse(answered.out.join('\n'));
    expect(answeredPlan.steps[0].detected.facts).toMatchObject({
      installation: 'demo',
      prefix: 'io.example.shop-demo.',
    });
    const details = answeredPlan.steps[0].previews.flatMap(
      (preview: { detail: string[] }) => preview.detail,
    );
    for (const name of [
      'watch',
      'recycle',
      'sweep',
      'workspace-sweep',
      'dashboard',
      'truth',
    ]) {
      const label = `io.example.shop-demo.${name}`;
      expect(details).toContain(`label: ${label}`);
      expect(details).toContain(
        `plist: ${launchdPlistPath(answered.userHome, label)}`,
      );
    }
    expect(details).not.toContain('label: io.example.shop-demo.collect');
    expect(details).not.toContain('label: io.example.shop-demo.cost');
    expect(details).not.toContain('label: io.example.shop-demo.backup');
  });
});

describe('jobs already installed are left alone and task runner stays dry', () => {
  test('plans nothing when <home>/app is missing and fails verify pointing to install.sh', async () => {
    const w = mockWorld({ appPresent: false });
    expect(
      await runSetup(
        w.deps,
        setupOptions({ dryRun: true, answers: { preset: 'team' } }),
      ),
    ).toBe(0);
    const dryOut = w.out.join('\n');
    expect(dryOut).toContain(`app checkout ${join(w.home, 'app')}: missing`);
    expect(dryOut).toContain('  changes: none');
    expect(dryOut).not.toContain('watch/install.sh');
    expect(dryOut).not.toContain('recycle/install.sh dry');
    expect(w.ran).toEqual([]);

    // Applying runs zero installers and verify fails naming install.sh.
    w.out.length = 0;
    expect(
      await runSetup(
        w.deps,
        setupOptions({ yes: true, answers: { preset: 'solo', jobs: [] } }),
      ),
    ).toBe(1);
    expect(w.ran).toEqual([]);
    const applyOut = w.out.join('\n');
    expect(applyOut).toContain(
      `FAILED app: run ${join(SCRIPTS_DIR, 'install.sh')} to install the installation and io.github.crewmill.collect`,
    );
    expect(applyOut).toContain(
      `FAILED collect: run ${join(SCRIPTS_DIR, 'install.sh')} to install the installation and io.github.crewmill.collect`,
    );
    expect(applyOut).toContain(
      `FAILED recycle: run ${join(SCRIPTS_DIR, 'install.sh')} first, then crewmill setup --only jobs`,
    );
  });

  test('leaves missing collect to install.sh and fails verify pointing to it', async () => {
    const w = mockWorld();
    expect(
      await runSetup(
        w.deps,
        setupOptions({ yes: true, answers: { preset: 'solo', jobs: [] } }),
      ),
    ).toBe(1);
    const installersRun = w.ran
      .filter((call) => call.command === 'bash')
      .map((call) => [
        call.args[0]!.replace(`${SCRIPTS_DIR}/`, ''),
        ...call.args.slice(1),
      ]);
    expect(installersRun).toEqual([
      ['watch/install.sh'],
      ['recycle/install.sh', 'dry'],
      ['sweep/install.sh', 'on'],
      ['workspace-sweep/install.sh', 'on'],
    ]);
    expect(w.out.join('\n')).toContain(
      `FAILED collect: run ${join(SCRIPTS_DIR, 'install.sh')} to install the installation and io.github.crewmill.collect`,
    );
  });

  test('skips already installed core and optional jobs, installs missing ones with recycle dry, and is idempotent', async () => {
    const w = mockWorld();
    // Pre-install collect, watch, dashboard+truth, and sweep already in dry mode.
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['sweep', { FACTORY_SWEEP: 'dry' }],
      ['dashboard', {}],
      ['truth', {}],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(w.userHome, label, env);
      w.loaded.add(label);
    }

    expect(
      await runSetup(
        w.deps,
        setupOptions({
          yes: true,
          answers: { preset: 'team', jobs: ['dashboard', 'cost', 'backup'] },
        }),
      ),
    ).toBe(0);

    const installersRun = w.ran
      .filter((call) => call.command === 'bash')
      .map((call) => [
        call.args[0]!.replace(`${SCRIPTS_DIR}/`, ''),
        ...call.args.slice(1),
      ]);
    expect(installersRun).toEqual([
      ['recycle/install.sh', 'dry'],
      ['workspace-sweep/install.sh', 'on'],
      ['cost/install.sh'],
      ['backup/install.sh', 'on'],
    ]);
    // Sweep's existing dry switch was preserved, and recycle was installed dry without reviews.
    expect(
      readPlistEnv(
        readFileSync(
          launchdPlistPath(w.userHome, 'io.github.crewmill.sweep'),
          'utf8',
        ),
        'FACTORY_SWEEP',
      ),
    ).toBe('dry');
    expect(
      readPlistEnv(
        readFileSync(
          launchdPlistPath(w.userHome, 'io.github.crewmill.recycle'),
          'utf8',
        ),
        'FACTORY_RECYCLE',
      ),
    ).toBe('dry');
    expect(
      existsSync(launchdPlistPath(w.userHome, 'io.github.crewmill.reviews')),
    ).toBe(false);
    expect(loadSetupState(w.home).completed).toEqual(['jobs']);

    // Second run plans nothing and runs zero installers.
    w.ran.length = 0;
    expect(
      await runSetup(
        w.deps,
        setupOptions({
          yes: true,
          answers: { preset: 'team', jobs: ['dashboard', 'cost', 'backup'] },
        }),
      ),
    ).toBe(0);
    expect(w.ran.filter((call) => call.command === 'bash')).toEqual([]);
  });

  test('installs the standalone supervisor first on a standalone installation, and never on Paseo', async () => {
    const w = mockWorld();
    preinstallCollect(w);
    writeFileSync(
      join(w.home, 'installation-settings.json'),
      '{"version": 1, "runtime": "standalone"}\n',
    );
    expect(
      await runSetup(
        w.deps,
        setupOptions({
          yes: true,
          answers: { preset: 'solo', jobs: ['none'] },
        }),
      ),
      w.err.join('\n'),
    ).toBe(0);
    const installers = () =>
      w.ran
        .filter((call) => call.command === 'bash')
        .map((call) => call.args[0]!.replace(`${SCRIPTS_DIR}/`, ''));
    expect(installers()).toEqual([
      'agents/install.sh',
      'watch/install.sh',
      'recycle/install.sh',
      'sweep/install.sh',
      'workspace-sweep/install.sh',
    ]);
    expect(w.out.join('\n')).toContain(
      'agents (io.github.crewmill.agents): loaded',
    );

    const paseo = mockWorld();
    preinstallCollect(paseo);
    expect(
      await runSetup(
        paseo.deps,
        setupOptions({
          yes: true,
          answers: { preset: 'solo', jobs: ['none'] },
        }),
      ),
    ).toBe(0);
    expect(
      paseo.ran.some(
        (call) =>
          call.command === 'bash' &&
          call.args[0]!.endsWith('/agents/install.sh'),
      ),
    ).toBe(false);
    expect(paseo.out.join('\n')).not.toContain('io.github.crewmill.agents');
  });

  test('from the lead session, installs no job until the owner says yes to the plan', async () => {
    const w = mockWorld();
    preinstallCollect(w);
    w.deps.caller = { kind: 'lead', session: 'lead-session-1' };
    const answers = { preset: 'solo', jobs: [] };
    expect(
      await runSetup(w.deps, setupOptions({ planJson: true, answers })),
    ).toBe(0);
    const plan = JSON.parse(w.out.join('\n'));
    expectPlanSchema(plan);
    const { approval } = plan.steps[0];
    expect(approval).toMatchObject({
      reason: "installs or switches the installation's jobs",
      required: true,
    });
    expect(await runSetup(w.deps, setupOptions({ yes: true, answers }))).toBe(
      2,
    );
    expect(w.err.at(-1)).toContain(
      `--approve jobs=${approval.digest} --owner-words`,
    );
    expect(w.ran.filter((call) => call.command === 'bash')).toEqual([]);

    expect(
      await runSetup(
        w.deps,
        setupOptions({
          yes: true,
          answers,
          approvals: [{ step: 'jobs', digest: approval.digest }],
          ownerWords: 'Install the core jobs.',
        }),
      ),
    ).toBe(0);
    expect(
      w.ran.filter((call) => call.command === 'bash').length,
    ).toBeGreaterThan(0);
    expect(loadSetupState(w.home)).toMatchObject({
      completed: ['jobs'],
      approvals: [
        {
          step: 'jobs',
          digest: approval.digest,
          words: 'Install the core jobs.',
          by: 'lead-session-1',
        },
      ],
    });
  });

  test('leaves an unloaded sweep plist set to dry untouched and fails verify without a setup loop', async () => {
    const w = mockWorld();
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['recycle', { FACTORY_RECYCLE: 'dry' }],
      ['workspace-sweep', { FACTORY_WORKSPACE_SWEEP: 'on' }],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(w.userHome, label, env);
      w.loaded.add(label);
    }
    // Sweep plist is on disk in dry mode, booted out by the owner.
    const sweepPlist = writePlist(w.userHome, 'io.github.crewmill.sweep', {
      FACTORY_SWEEP: 'dry',
    });

    expect(
      await runSetup(
        w.deps,
        setupOptions({ yes: true, answers: { jobs: [] } }),
      ),
    ).toBe(1);
    expect(w.ran.filter((call) => call.command === 'bash')).toEqual([]);
    expect(
      readPlistEnv(readFileSync(sweepPlist, 'utf8'), 'FACTORY_SWEEP'),
    ).toBe('dry');
    const output = w.out.join('\n');
    expect(output).toContain(
      `FAILED sweep: load io.github.crewmill.sweep with launchctl bootstrap gui/${w.uid} ${sweepPlist} (or run ${join(SCRIPTS_DIR, 'sweep/install.sh')} dry)`,
    );
    expect(output).not.toContain(
      'FAILED sweep: run crewmill setup --only jobs',
    );

    // Also leave an orphan loaded sweep agent without a plist on disk untouched.
    const orphan = mockWorld();
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['recycle', { FACTORY_RECYCLE: 'dry' }],
      ['workspace-sweep', { FACTORY_WORKSPACE_SWEEP: 'on' }],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(orphan.userHome, label, env);
      orphan.loaded.add(label);
    }
    orphan.loaded.add('io.github.crewmill.sweep');
    expect(
      await runSetup(
        orphan.deps,
        setupOptions({ yes: true, answers: { jobs: [] } }),
      ),
    ).toBe(1);
    expect(orphan.ran.filter((call) => call.command === 'bash')).toEqual([]);
    expect(orphan.out.join('\n')).toContain(
      'sweep (io.github.crewmill.sweep): loaded without plist',
    );

    // Also leave an orphan loaded recycle agent without a plist untouched, with a non-looping fix.
    const orphanRecycle = mockWorld();
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['sweep', { FACTORY_SWEEP: 'on' }],
      ['workspace-sweep', { FACTORY_WORKSPACE_SWEEP: 'on' }],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(orphanRecycle.userHome, label, env);
      orphanRecycle.loaded.add(label);
    }
    orphanRecycle.loaded.add('io.github.crewmill.recycle');
    expect(
      await runSetup(
        orphanRecycle.deps,
        setupOptions({ yes: true, answers: { jobs: [] } }),
      ),
    ).toBe(1);
    expect(orphanRecycle.ran.filter((call) => call.command === 'bash')).toEqual(
      [],
    );
    const orphanRecycleOut = orphanRecycle.out.join('\n');
    expect(orphanRecycleOut).toContain(
      `FAILED recycle: inspect io.github.crewmill.recycle and run ${join(SCRIPTS_DIR, 'recycle/install.sh')} dry (or on after owner confirmation, or off to unload)`,
    );
    expect(orphanRecycleOut).not.toContain(
      'FAILED recycle: run crewmill setup --only jobs',
    );
  });

  test('leaves an already-on task runner and reviews job untouched', async () => {
    const w = mockWorld();
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['recycle', { FACTORY_RECYCLE: 'on' }],
      ['reviews', { FACTORY_RECYCLE: 'on' }],
      ['sweep', { FACTORY_SWEEP: 'on' }],
      ['workspace-sweep', { FACTORY_WORKSPACE_SWEEP: 'on' }],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(w.userHome, label, env);
      w.loaded.add(label);
    }

    expect(
      await runSetup(
        w.deps,
        setupOptions({ yes: true, answers: { preset: 'solo', jobs: [] } }),
      ),
    ).toBe(0);
    expect(w.ran.filter((call) => call.command === 'bash')).toEqual([]);
    expect(
      readPlistEnv(
        readFileSync(
          launchdPlistPath(w.userHome, 'io.github.crewmill.recycle'),
          'utf8',
        ),
        'FACTORY_RECYCLE',
      ),
    ).toBe('on');
    expect(
      existsSync(launchdPlistPath(w.userHome, 'io.github.crewmill.reviews')),
    ).toBe(true);
  });

  test('skips recycle install when recycle plist is unloaded (on or unreadable) or when reviews is still loaded', async () => {
    // Case 1: unloaded recycle plist with unreadable/missing mode while reviews exists.
    const unreadable = mockWorld();
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['sweep', { FACTORY_SWEEP: 'on' }],
      ['workspace-sweep', { FACTORY_WORKSPACE_SWEEP: 'on' }],
      ['reviews', { FACTORY_RECYCLE: 'on' }],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(unreadable.userHome, label, env);
      unreadable.loaded.add(label);
    }
    writePlist(unreadable.userHome, 'io.github.crewmill.recycle', {});

    expect(
      await runSetup(
        unreadable.deps,
        setupOptions({ yes: true, answers: { jobs: [] } }),
      ),
    ).toBe(1);
    expect(unreadable.ran.filter((call) => call.command === 'bash')).toEqual(
      [],
    );
    expect(
      existsSync(
        launchdPlistPath(unreadable.userHome, 'io.github.crewmill.reviews'),
      ),
    ).toBe(true);
    expect(unreadable.out.join('\n')).toContain('after owner confirmation');

    // Case 2: missing recycle plist while reviews is still loaded in launchd without a plist.
    const orphanReviews = mockWorld();
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['sweep', { FACTORY_SWEEP: 'on' }],
      ['workspace-sweep', { FACTORY_WORKSPACE_SWEEP: 'on' }],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(orphanReviews.userHome, label, env);
      orphanReviews.loaded.add(label);
    }
    orphanReviews.loaded.add('io.github.crewmill.reviews');

    expect(
      await runSetup(
        orphanReviews.deps,
        setupOptions({ yes: true, answers: { jobs: [] } }),
      ),
    ).toBe(1);
    expect(orphanReviews.ran.filter((call) => call.command === 'bash')).toEqual(
      [],
    );
    const orphanOut = orphanReviews.out.join('\n');
    expect(orphanOut).toContain(
      'FAILED recycle: io.github.crewmill.reviews is present or loaded without io.github.crewmill.recycle',
    );
    expect(orphanOut).toContain('FAILED reviews:');
  });

  test('asks nothing when every installable job already has a plist', async () => {
    const w = mockWorld();
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['recycle', { FACTORY_RECYCLE: 'dry' }],
      ['sweep', { FACTORY_SWEEP: 'on' }],
      ['workspace-sweep', { FACTORY_WORKSPACE_SWEEP: 'on' }],
      ['dashboard', {}],
      ['truth', {}],
      ['cost', {}],
      ['backup', {}],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(w.userHome, label, env);
      w.loaded.add(label);
    }
    expect(await runSetup(w.deps, setupOptions({ dryRun: true }))).toBe(0);
    expect(w.out).toContain('  changes: none');
    expect(w.out.join('\n')).not.toContain('question jobs:');
  });

  test.each([
    { clear: [] },
    { clear: ['cost'] },
    { clear: ['dashboard', 'cost', 'backup'] },
  ])(
    'terminal installs the checked jobs after clearing $clear',
    async ({ clear }) => {
      const w = mockWorld({ interactive: true });
      preinstallCollect(w);
      w.deps.io.ask = terminalAnswer;
      jobsPrompt.mockImplementationOnce(function ({
        initialValues,
      }: {
        initialValues: string[];
      }) {
        return {
          prompt: async () =>
            initialValues.filter((value) => !clear.includes(value)),
        };
      });
      const code = await runSetup(w.deps, setupOptions());
      expect(code, w.err.join('\n')).toBe(0);
      expect(jobsPrompt).toHaveBeenLastCalledWith(
        expect.objectContaining({
          required: false,
          initialValues: ['dashboard', 'cost', 'backup'],
          options: [
            {
              value: 'dashboard',
              label: expect.stringContaining('15 minutes'),
            },
            { value: 'cost', label: expect.stringContaining('hourly') },
            { value: 'backup', label: expect.stringContaining('disk') },
          ],
        }),
      );
      for (const job of ['dashboard', 'cost', 'backup']) {
        expect(
          w.ran.some(
            (call) => call.args[0] === `${SCRIPTS_DIR}/${job}/install.sh`,
          ),
        ).toBe(!clear.includes(job));
      }
    },
  );

  test('interactive TTY accepts "none" to opt out of optional jobs on team preset', async () => {
    const teamCheckout = makeCheckoutWithProject(
      [
        'version: 1',
        'preset: team',
        'product:',
        '  repo: acme/shop',
        '  base: main',
        '  queueChecks: [CI result]',
        'builderSeats:',
        '  - role: platform',
      ].join('\n') + '\n',
    );
    const w = mockWorld({
      stepOptions: { checkout: teamCheckout },
      interactive: true,
      typed: ['none'],
      confirm: true,
    });
    preinstallCollect(w);
    expect(await runSetup(w.deps, setupOptions())).toBe(0);
    const installersRun = w.ran
      .filter((call) => call.command === 'bash')
      .map((call) => call.args[0]!.replace(`${SCRIPTS_DIR}/`, ''));
    expect(installersRun).toEqual([
      'watch/install.sh',
      'recycle/install.sh',
      'sweep/install.sh',
      'workspace-sweep/install.sh',
    ]);
  });
});

describe('real job installers run end to end in an isolated home', () => {
  test('previewed labels and plists match every plist and launchctl bootstrap from the real installers', async () => {
    const root = testTempDir('setup-jobs-real-');
    const userHome = join(root, 'home');
    const home = join(userHome, '.local', 'share', 'crewmill');
    const bin = join(root, 'bin');
    const loadedFile = join(root, 'loaded.txt');
    const bootstrappedFile = join(root, 'bootstrapped.txt');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(loadedFile, '');
    writeFileSync(bootstrappedFile, '');

    // Prepare `$home/app` (pointing to this checkout) and `$home/product` (real git repo with project.yml).
    symlinkSync(REPO_ROOT, join(home, 'app'));
    const product = projectFixture(join(home, 'product'));
    writeFileSync(
      join(product, '.factory', 'project.yml'),
      [
        'version: 1',
        'preset: team',
        'product:',
        '  repo: acme/shop',
        '  base: main',
        '  queueChecks: [CI result]',
        'builderSeats:',
        '  - role: platform',
      ].join('\n') + '\n',
    );
    fixtureGit(product, 'add', '.factory/project.yml');
    fixtureGit(product, 'commit', '-m', 'Add team preset project file');
    fixtureGit(
      product,
      'update-ref',
      'refs/remotes/origin/main',
      fixtureGit(product, 'rev-parse', 'HEAD'),
    );

    // Stateful launchctl stub: tracks bootout/bootstrap and answers print.
    stub(
      bin,
      'launchctl',
      `cmd="$1"
case "$cmd" in
  bootout)
    label="\${2##*/}"
    grep -vxF "$label" "${loadedFile}" > "${loadedFile}.tmp" || true
    mv "${loadedFile}.tmp" "${loadedFile}"
    exit 0
    ;;
  bootstrap)
    plist="$3"
    label="$(basename "$plist" .plist)"
    grep -vxF "$label" "${loadedFile}" > "${loadedFile}.tmp" || true
    printf '%s\\n' "$label" >> "${loadedFile}.tmp"
    mv "${loadedFile}.tmp" "${loadedFile}"
    printf '%s\\t%s\\n' "$label" "$plist" >> "${bootstrappedFile}"
    exit 0
    ;;
  print)
    label="\${2##*/}"
    grep -qxF "$label" "${loadedFile}"
    ;;
  *)
    exit 1
    ;;
esac`,
    );
    for (const tool of ['paseo', 'gh', 'lsof', 'plutil']) {
      stub(bin, tool, 'exit 0');
    }

    // Collect is owned by install.sh (the installation step); pre-mark it installed.
    const collectLabel = 'io.github.crewmill.collect';
    mkdirSync(join(userHome, '.local/bin'), { recursive: true });
    writeFileSync(join(userHome, '.local/bin/crewmill'), '');
    writePlist(userHome, collectLabel);
    writeFileSync(loadedFile, `${collectLabel}\n`);

    // Strip any inherited FACTORY_* variables (such as FACTORY_INSTALLATION) so the test stays isolated.
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith('FACTORY_'),
      ),
    );
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      HOME: userHome,
      FACTORY_HOME: home,
      FACTORY_PRODUCT_DIR: product,
      FACTORY_SCHEDULER: 'launchd',
      PATH: `${bin}:${process.env.PATH ?? ''}`,
    };
    const out: string[] = [];
    const err: string[] = [];
    const io: SetupIo = {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      interactive: false,
      ask: async () => {
        throw new Error('non-interactive');
      },
      confirm: async () => true,
      waitForPerson: async () => {},
      now: () => new Date('2026-12-25T06:00:00Z'),
    };
    const deps: EngineDeps = {
      caller: { kind: 'owner' },
      steps: [createJobsStep()],
      home,
      userHome,
      uid: process.getuid?.() ?? 501,
      env,
      run: realRunner,
      io,
    };

    // First preview with --plan --json to capture every predicted label and plist.
    expect(
      await runSetup(
        deps,
        setupOptions({
          planJson: true,
          answers: { jobs: ['dashboard', 'cost', 'backup'] },
        }),
      ),
    ).toBe(0);
    const planned = JSON.parse(out.join('\n')).steps[0];
    const predictedPairs: [string, string][] = [];
    for (const preview of planned.previews as { detail: string[] }[]) {
      for (let i = 0; i < preview.detail.length; i++) {
        if (preview.detail[i]!.startsWith('label: ')) {
          predictedPairs.push([
            preview.detail[i]!.slice('label: '.length),
            preview.detail[i + 1]!.slice('plist: '.length),
          ]);
        }
      }
    }
    expect(predictedPairs.map(([label]) => label)).toEqual([
      'io.github.crewmill.watch',
      'io.github.crewmill.recycle',
      'io.github.crewmill.sweep',
      'io.github.crewmill.workspace-sweep',
      'io.github.crewmill.dashboard',
      'io.github.crewmill.truth',
      'io.github.crewmill.cost',
      'io.github.crewmill.backup',
    ]);

    // Apply for real: runs every installer `jobs` can ever plan.
    out.length = 0;
    err.length = 0;
    expect(
      await runSetup(
        deps,
        setupOptions({
          yes: true,
          answers: { jobs: ['dashboard', 'cost', 'backup'] },
        }),
      ),
    ).toBe(0);
    expect(err).toEqual([]);

    // Every bootstrapped (label, plist) matches the preview 1:1.
    const actualPairs = readFileSync(bootstrappedFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split('\t') as [string, string]);
    expect(actualPairs).toEqual(predictedPairs);

    // Every previewed plist file was written on disk; recycle is dry and reviews was NOT created.
    for (const [, plist] of predictedPairs)
      expect(existsSync(plist)).toBe(true);
    const recyclePlist = readFileSync(
      launchdPlistPath(userHome, 'io.github.crewmill.recycle'),
      'utf8',
    );
    expect(readPlistEnv(recyclePlist, 'FACTORY_RECYCLE')).toBe('dry');
    expect(
      existsSync(launchdPlistPath(userHome, 'io.github.crewmill.reviews')),
    ).toBe(false);

    // Second run changes nothing and bootstraps nothing more.
    writeFileSync(bootstrappedFile, '');
    out.length = 0;
    expect(
      await runSetup(
        deps,
        setupOptions({
          yes: true,
          answers: { jobs: ['dashboard', 'cost', 'backup'] },
        }),
      ),
    ).toBe(0);
    expect(readFileSync(bootstrappedFile, 'utf8')).toBe('');
    expect(out).toContain('  changes: none');
  });
});

describe('jobs validation and crewmill doctor', () => {
  test('validates optional job lists and preset defaults', () => {
    expect(presetOptionalJobs('solo')).toEqual(['dashboard', 'cost', 'backup']);
    expect(presetOptionalJobs('team')).toEqual(['dashboard', 'cost', 'backup']);
    expect(presetOptionalJobs('custom')).toEqual([
      'dashboard',
      'cost',
      'backup',
    ]);
    expect(validateOptionalJobs([])).toBeUndefined();
    expect(validateOptionalJobs(['none'])).toBeUndefined();
    expect(validateOptionalJobs(['dashboard', 'cost'])).toBeUndefined();
    expect(validateOptionalJobs(['none', 'dashboard'])).toContain(
      'cannot combine "none"',
    );
    expect(validateOptionalJobs(['fleet'])).toContain('unknown optional job');
  });

  test('doctor refuses a loaded job whose status read fails after detection', async () => {
    const w = mockWorld();
    preinstallCollect(w);
    const run = w.deps.run;
    let reads = 0;
    w.deps.run = (command, args, options) => {
      if (
        command === 'launchctl' &&
        args[1]?.endsWith('.collect') &&
        ++reads === 3
      )
        return { ...fail, stderr: 'input/output error' };
      return run(command, args, options);
    };
    expect(await runDoctorSteps(w.deps)).toBe(1);
    const text = w.out.join('\n');
    expect(text).toContain(
      'io.github.crewmill.collect: could not read job status: input/output error',
    );
    expect(text).toContain(
      `launchctl print gui/${w.uid}/io.github.crewmill.collect`,
    );
  });

  test('a signal fails the job and doctor shows only safe local log tails', async () => {
    const w = mockWorld();
    preinstallCollect(w);
    const run = w.deps.run;
    const file = join(w.home, 'collect.log');
    let log = file;
    w.deps.run = (command, args, options) => {
      if (command === 'launchctl' && args[1]?.endsWith('.collect'))
        return {
          ...ok,
          stdout: `\tlast terminating signal = TERM\n\tstdout path = ${log}\n`,
        };
      return run(command, args, options);
    };
    const diagnose = async (path: string) => {
      log = path;
      w.out.length = 0;
      expect(await runDoctorSteps(w.deps)).toBe(1);
      const text = w.out.join('\n');
      expect(text).toContain(
        'io.github.crewmill.collect: terminated by signal',
      );
      return text;
    };
    writeFileSync(file, 'password=' + 'x'.repeat(12));
    expect(await diagnose(file)).toContain('[redacted]');
    writeFileSync(file, 'password=' + 'x'.repeat(9000) + '\n');
    const truncated = await diagnose(file);
    expect(truncated).toContain('[line too long]');
    expect(truncated).not.toContain('xxxxxxxx');
    const visible = 'x'.repeat(500);
    writeFileSync(file, visible + 'hidden suffix\n');
    const capped = await diagnose(file);
    expect(capped).toContain(visible);
    expect(capped).not.toContain('hidden suffix');
    writeFileSync(file, 'private test line');
    const alias = join(w.userHome, 'alias');
    symlinkSync(w.home, alias);
    expect(await diagnose(join(alias, 'collect.log'))).toContain(
      'private test line',
    );
    const link = join(w.home, 'link.log');
    symlinkSync(file, link);
    const outside = join(w.userHome, 'outside.log');
    const other = join(w.home, 'other.txt');
    const directory = join(w.home, 'folder.log');
    mkdirSync(directory);
    for (const path of [outside, other])
      writeFileSync(path, 'private test line');
    for (const path of [outside, other, link, directory])
      expect(await diagnose(path)).not.toContain('private test line');
  });

  test('doctor flags the old hourly scratch scheduler without changing its mode', async () => {
    const w = mockWorld();
    preinstallCollect(w);
    const label = 'io.github.crewmill.sweep';
    writePlist(w.userHome, label, {
      FACTORY_SWEEP: 'dry',
      FACTORY_SWEEP_WAKE: '',
    });
    w.loaded.add(label);
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join(' ')).toContain('scratch sweep job is out of date');
    expect(w.out.join(' ')).toContain('sweep/install.sh dry');
  });

  test('doctor reports switches, pause files, missing reviews, unloaded optional plists, and non-looping fixes', async () => {
    const w = mockWorld();
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['recycle', { FACTORY_RECYCLE: 'on' }],
      ['sweep', { FACTORY_SWEEP: 'on' }],
      ['workspace-sweep', { FACTORY_WORKSPACE_SWEEP: 'on' }],
      ['backup', {}],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(w.userHome, label, env);
      w.loaded.add(label);
    }
    // Pause backup and scratch sweep via off-files; leave unselected dashboard plist unloaded; omit reviews while recycle is on.
    writeFileSync(join(w.home, 'backup.off'), '');
    writeFileSync(join(w.home, 'scratch-sweep.off'), '');
    writePlist(w.userHome, 'io.github.crewmill.dashboard');

    expect(await runDoctorSteps(w.deps)).toBe(1);
    const output = w.out.join('\n');
    expect(output).toContain('paused by scratch-sweep.off');
    expect(output).toContain('paused by backup.off');
    expect(output).toContain('FAILED reviews:');
    expect(output).toContain(
      `FAILED dashboard: run ${join(SCRIPTS_DIR, 'dashboard/install.sh')} to restore`,
    );
    expect(output).not.toContain(
      'FAILED dashboard: run crewmill setup --only jobs',
    );
    expect(output).toContain('jobs: FAILED (reviews, dashboard)');
    // Doctor never runs any installer or write.
    expect(w.ran.every((call) => call.command === 'launchctl')).toBe(true);

    // Loaded recycle with missing/invalid mode fails with an installer fix, not a setup loop.
    writePlist(w.userHome, 'io.github.crewmill.recycle', {});
    w.out.length = 0;
    expect(await runDoctorSteps(w.deps)).toBe(1);
    const invalidRecycleOut = w.out.join('\n');
    expect(invalidRecycleOut).toContain(
      `FAILED recycle: inspect ${launchdPlistPath(w.userHome, 'io.github.crewmill.recycle')} and run ${join(SCRIPTS_DIR, 'recycle/install.sh')} dry`,
    );
    expect(invalidRecycleOut).not.toContain(
      'FAILED recycle: run crewmill setup --only jobs',
    );

    // Once recycle mode, reviews, and dashboard+truth are loaded, doctor passes.
    writePlist(w.userHome, 'io.github.crewmill.recycle', {
      FACTORY_RECYCLE: 'on',
    });
    writePlist(w.userHome, 'io.github.crewmill.reviews', {
      FACTORY_RECYCLE: 'on',
    });
    w.loaded.add('io.github.crewmill.reviews');
    writePlist(w.userHome, 'io.github.crewmill.truth');
    w.loaded.add('io.github.crewmill.dashboard');
    w.loaded.add('io.github.crewmill.truth');
    w.out.length = 0;
    expect(await runDoctorSteps(w.deps)).toBe(0);
    expect(w.out).toContain('  jobs: ok');
    const healthy = w.deps.run;
    w.deps.run = (command, args, options) =>
      command === process.execPath && args.join(' ').includes('/healthz')
        ? { code: 1, stdout: '', stderr: '' }
        : healthy(command, args, options);
    w.out.length = 0;
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join(' ')).toContain('dashboard did not answer');
    w.deps.run = healthy;
    const log = join(w.home, 'backup.log');
    writeFileSync(log, 'earlier pass\nrefused: missing handovers\n');
    const run = w.deps.run;
    w.deps.run = (command, args, options) => {
      if (command === 'launchctl' && args[1]?.endsWith('.backup'))
        return {
          ...ok,
          stdout: `\tlast exit code = 1\n\tstdout path = ${log}\n`,
        };
      return run(command, args, options);
    };
    w.out.length = 0;
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join('\n')).toContain(
      'io.github.crewmill.backup: last exit 1',
    );
    expect(w.out.join('\n')).toContain('refused: missing handovers');
    expect(w.out.join('\n')).not.toContain('earlier pass');
    w.deps.run = run;
    registerInstallation(
      'demo',
      join(w.userHome, '.local/share/crewmill-demo'),
      w.userHome,
    );
    writePlist(w.userHome, 'io.github.crewmill-demo.watch');
    w.out.length = 0;
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join('\n')).toContain('FACTORY_INSTALLATION=demo ');
    expect(w.out.join('\n')).toContain('io.github.crewmill-demo.watch');
    writeFileSync(registryFile(w.userHome), '{');
    writePlist(w.userHome, 'io.github.crewmill-gone.sweep');
    rmSync(join(w.userHome, '.local/bin/crewmill'));
    w.out.length = 0;
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join('\n')).toContain('Cannot read installation registry');
    expect(w.out.join('\n')).toContain('FACTORY_INSTALLATION=gone ');
    expect(w.out.join('\n')).toContain(
      'jobs left behind: io.github.crewmill.collect',
    );
  });

  test('failed jobs verification keeps the installation choice from before the override', async () => {
    const w = mockWorld();
    writeFileSync(
      setupStatePath(w.home),
      JSON.stringify({
        version: 1,
        answers: {},
        installationJobs: ['cost'],
        completed: [],
      }),
    );
    expect(
      await runSetup(
        w.deps,
        setupOptions({ yes: true, answers: { jobs: [] } }),
      ),
    ).toBe(1);
    expect(w.out.join('\n')).toContain('FAILED collect:');
    const saved = loadSetupState(w.home);
    expect(saved.installationJobs).toEqual(['cost']);
    expect(saved.answers.jobs).toBeUndefined();
  });

  test('doctor still requires cost after saving another checkout and returning', async () => {
    const w = mockWorld({ interactive: true, typed: ['cost'] });
    preinstallCollect(w);
    const first = projectFixture(join(w.home, 'first'));
    w.deps.env.FACTORY_PRODUCT_DIR = first;
    expect(await runSetup(w.deps, setupOptions({ yes: true }))).toBe(0);
    expect(loadSetupState(w.home).answers.jobs).toEqual(['cost']);

    w.deps.env.FACTORY_PRODUCT_DIR = join(w.home, 'second');
    expect(
      await runSetup(
        w.deps,
        setupOptions({
          yes: true,
          answers: { repo: 'acme/second' },
        }),
      ),
    ).toBe(0);
    expect(loadSetupState(w.home).answers.repo).toBe('acme/second');

    w.deps.env.FACTORY_PRODUCT_DIR = first;
    w.loaded.delete('io.github.crewmill.cost');
    rmSync(launchdPlistPath(w.userHome, 'io.github.crewmill.cost'));
    w.out.length = 0;
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join('\n')).toContain('FAILED cost:');

    expect(
      await runSetup(
        w.deps,
        setupOptions({ yes: true, answers: { jobs: [] } }),
      ),
    ).toBe(0);
    w.out.length = 0;
    expect(await runDoctorSteps(w.deps)).toBe(0);
    expect(w.out.join('\n')).not.toContain('FAILED cost:');
  });

  test('doctor reads stored jobs answers from setup-state.json and ignores malformed state', async () => {
    const w = mockWorld();
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['recycle', { FACTORY_RECYCLE: 'dry' }],
      ['sweep', { FACTORY_SWEEP: 'on' }],
      ['workspace-sweep', { FACTORY_WORKSPACE_SWEEP: 'on' }],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(w.userHome, label, env);
      w.loaded.add(label);
    }

    // Stored setup-state.json requires cost even when no cost plist exists on disk.
    writeFileSync(
      setupStatePath(w.home),
      JSON.stringify({
        version: 1,
        answers: { jobs: ['cost'] },
        completed: ['jobs'],
      }),
    );
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join('\n')).toContain('FAILED cost:');

    // Optional jobs belong to the installation even when another project is selected.
    w.out.length = 0;
    w.deps.env.FACTORY_HOME = testTempDir('jobs-selected-');
    w.deps.env.FACTORY_PRODUCT_DIR = projectFixture(
      join(w.deps.env.FACTORY_HOME, 'product'),
    );
    writeFileSync(
      setupStatePath(w.home),
      JSON.stringify({
        version: 1,
        answers: { repo: 'acme/first', jobs: ['cost'] },
        completed: ['jobs'],
      }),
    );
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join('\n')).toContain('FAILED cost:');

    w.deps.env.FACTORY_INSTALLATION_HOME = w.home;
    w.deps.env.FACTORY_PRODUCT_DIR = join(w.deps.env.FACTORY_HOME, 'missing');
    w.out.length = 0;
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join('\n')).toContain('FAILED cost:');

    w.out.length = 0;
    writeFileSync(
      setupStatePath(w.home),
      JSON.stringify({
        version: 1,
        answers: { jobs: ['cost'] },
        completed: ['jobs'],
      }),
    );
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join('\n')).toContain('FAILED cost:');

    // Malformed setup states (bad JSON, wrong version, invalid question ID key) are ignored.
    for (const bad of [
      '{not json',
      JSON.stringify({
        version: 2,
        answers: { jobs: ['cost'] },
        completed: [],
      }),
      JSON.stringify({
        version: 1,
        answers: { '--yes': true, jobs: ['cost'] },
        completed: [],
      }),
    ]) {
      writeFileSync(setupStatePath(w.home), bad);
      w.out.length = 0;
      expect(await runDoctorSteps(w.deps)).toBe(0);
      expect(w.out).toContain('  jobs: ok');
    }
  });

  test('selectLegacyInstallation and resolveJobPrefix cover legacy, named, custom-home and same-repo cases', () => {
    const userHome = '/tmp/legacy-test-user';
    const legacy: LegacyInstallation = {
      home: '.local/share/old-factory',
      configDir: '.config/old-factory',
      jobPrefix: 'io.example.old.',
      repo: 'acme/old-repo',
    };
    const legacyHome = resolve(userHome, legacy.home);

    // 1. FACTORY_HOME set and matching the legacy home (vs another home).
    expect(
      selectLegacyInstallation({
        legacy,
        productRepo: 'acme/shop',
        configuredHome: '.local/share/crewmill',
        installation: undefined,
        userHome,
        factoryHome: legacyHome,
        checkout: '/tmp/elsewhere',
      }),
    ).toEqual(legacy);
    expect(
      selectLegacyInstallation({
        legacy,
        productRepo: 'acme/shop',
        configuredHome: '.local/share/crewmill',
        installation: undefined,
        userHome,
        factoryHome: resolve(userHome, '.local/share/crewmill'),
        checkout: resolve(legacyHome, 'product'),
      }),
    ).toBeUndefined();

    // 2. FACTORY_HOME unset with checkout under the legacy home (vs elsewhere).
    expect(
      selectLegacyInstallation({
        legacy,
        productRepo: 'acme/shop',
        configuredHome: '.local/share/crewmill',
        installation: undefined,
        userHome,
        factoryHome: undefined,
        checkout: resolve(legacyHome, 'product'),
      }),
    ).toEqual(legacy);
    expect(
      selectLegacyInstallation({
        legacy,
        productRepo: 'acme/shop',
        configuredHome: '.local/share/crewmill',
        installation: undefined,
        userHome,
        factoryHome: undefined,
        checkout: '/tmp/other/product',
      }),
    ).toBeUndefined();

    // 3. Named installation never takes the legacy prefix, and adds its name.
    expect(
      selectLegacyInstallation({
        legacy,
        productRepo: 'acme/shop',
        configuredHome: '.local/share/crewmill',
        installation: 'demo',
        userHome,
        factoryHome: legacyHome,
        checkout: resolve(legacyHome, 'product'),
      }),
    ).toBeUndefined();
    expect(
      resolveJobPrefix('io.github.crewmill.', {
        legacyPrefix: legacy.jobPrefix,
      }),
    ).toBe('io.example.old.');
    expect(
      resolveJobPrefix('io.github.crewmill.', { installation: 'demo' }),
    ).toBe('io.github.crewmill-demo.');
    expect(
      resolveJobPrefix('io.custom.app.', { legacyPrefix: legacy.jobPrefix }),
    ).toBe('io.custom.app.');

    // 4. Non-default configured home keeps its own prefix.
    expect(
      selectLegacyInstallation({
        legacy,
        productRepo: 'acme/shop',
        configuredHome: '.local/share/custom-home',
        installation: undefined,
        userHome,
        factoryHome: legacyHome,
        checkout: resolve(legacyHome, 'product'),
      }),
    ).toBeUndefined();

    // 5. Legacy repo equal to product repo is rejected.
    expect(
      selectLegacyInstallation({
        legacy,
        productRepo: 'ACME/Old-Repo',
        configuredHome: '.local/share/crewmill',
        installation: undefined,
        userHome,
        factoryHome: legacyHome,
        checkout: resolve(legacyHome, 'product'),
      }),
    ).toBeUndefined();
  });

  test('jobs preview uses the legacy job prefix when the installation lives at the legacy home', async () => {
    const root = testTempDir('setup-jobs-legacy-');
    const userHome = join(root, 'user');
    const legacyHome = join(userHome, '.local', 'share', 'old-factory');
    mkdirSync(join(legacyHome, 'app', '.git'), { recursive: true });
    const checkout = projectFixture(join(legacyHome, 'product'));
    writeFileSync(
      join(checkout, '.factory', 'project.yml'),
      [
        'version: 1',
        'preset: solo',
        'product:',
        '  repo: acme/shop',
        '  base: main',
        '  queueChecks: [CI result]',
        'builderSeats:',
        '  - role: platform',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(checkout, '.factory', 'legacy-installation.json'),
      JSON.stringify({
        home: '.local/share/old-factory',
        configDir: '.config/old-factory',
        jobPrefix: 'io.example.old-',
        repo: 'acme/old-repo',
      }),
    );
    fixtureGit(
      checkout,
      'add',
      '.factory/project.yml',
      '.factory/legacy-installation.json',
    );
    fixtureGit(checkout, 'commit', '-m', 'Add legacy installation declaration');
    fixtureGit(
      checkout,
      'update-ref',
      'refs/remotes/origin/main',
      fixtureGit(checkout, 'rev-parse', 'HEAD'),
    );

    const out: string[] = [];
    const err: string[] = [];
    const deps: EngineDeps = {
      caller: { kind: 'owner' },
      steps: [createJobsStep({ scriptsDir: SCRIPTS_DIR })],
      home: legacyHome,
      userHome,
      uid: 501,
      env: {
        HOME: userHome,
        FACTORY_HOME: legacyHome,
        FACTORY_SCHEDULER: 'launchd',
      },
      run: () => fail,
      io: {
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        interactive: false,
        ask: async () => {
          throw new Error('non-interactive');
        },
        confirm: async () => true,
        waitForPerson: async () => {},
        now: () => new Date('2026-12-25T06:00:00Z'),
      },
    };
    expect(
      await runSetup(
        deps,
        setupOptions({ dryRun: true, answers: { jobs: [] } }),
      ),
    ).toBe(0);
    const preview = out.join('\n');
    expect(preview).toContain(
      'installation: default (job prefix io.example.old-)',
    );
    expect(preview).toContain('label: io.example.old-watch');
    expect(preview).toContain(
      `plist: ${launchdPlistPath(userHome, 'io.example.old-watch')}`,
    );
    expect(preview).toContain('label: io.example.old-recycle');
    registerInstallation(
      'demo',
      join(userHome, '.local/share/crewmill-demo'),
      userHome,
    );
    writePlist(userHome, 'io.github.crewmill-demo.watch');
    out.length = 0;
    expect(await runDoctorSteps(deps)).toBe(1);
    expect(out.join('\n')).toContain('io.github.crewmill-demo.watch');
    expect(out.join('\n')).toContain('FACTORY_INSTALLATION=demo ');
    writePlist(userHome, 'io.example.old-workspace-sweep');
    out.length = 0;
    await runDoctorSteps(deps);
    expect(out.join('\n')).not.toContain('FACTORY_INSTALLATION=workspace ');
    writePlist(userHome, 'io.example.old-demo-workspace-sweep');
    writePlist(userHome, 'io.example.old-demo-contract-runs');
    out.length = 0;
    expect(await runDoctorSteps(deps)).toBe(1);
    expect(out.join('\n')).toContain('io.example.old-demo-workspace-sweep');
    expect(out.join('\n')).toContain('io.example.old-demo-contract-runs');
    expect(out.join('\n')).not.toContain(
      'FACTORY_INSTALLATION=demo-workspace ',
    );
    expect(out.join('\n')).toContain('FACTORY_INSTALLATION=demo ');
  });
});

describe('jobs on Linux', () => {
  test('reads the jobs from systemd user units, previews unit files, and says how to load one', async () => {
    const root = testTempDir('setup-jobs-systemd-');
    const home = join(root, 'factory-home');
    const userHome = join(root, 'user-home');
    mkdirSync(join(home, 'app', '.git'), { recursive: true });
    const units = join(userHome, '.config', 'systemd', 'user');
    mkdirSync(units, { recursive: true });
    const label = (name: string) => `io.github.crewmill.${name}`;
    for (const [name, env] of [
      ['collect', []],
      ['recycle', [['FACTORY_RECYCLE', 'dry']]],
      ['watch', []],
    ] as const)
      writeFileSync(
        join(units, `${label(name)}.service`),
        renderUnit(
          {
            label: label(name),
            command: ['/bin/bash', `${home}/app/scripts/factory/tick.sh`],
            schedule: { every: 120 },
            env,
            log: `${home}/${name}.log`,
          },
          join(root, `${name}.exit`),
        ),
      );
    const loaded = new Set([label('collect'), label('recycle')]);
    const ran: string[] = [];
    const run: Runner = (command, args) => {
      ran.push(command);
      if (command !== 'systemctl' || args[1] !== 'show') return fail;
      const unit = (args[2] ?? '').replace(/\.service$/, '');
      return {
        ...ok,
        stdout: loaded.has(unit)
          ? 'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=7\nNRestarts=0\nExecMainCode=0\nExecMainStatus=0\nExecMainStartTimestampMonotonic=3\n'
          : `LoadState=${existsSync(join(units, `${unit}.service`)) ? 'loaded' : 'not-found'}\nActiveState=inactive\nSubState=dead\n`,
      };
    };
    const context = {
      home,
      userHome,
      uid: 1000,
      env: { HOME: userHome, FACTORY_HOME: home, FACTORY_SCHEDULER: 'systemd' },
      run,
      perform: async () => {
        throw new Error('read-only');
      },
    };
    const step = createJobsStep({ scriptsDir: SCRIPTS_DIR });
    const detected = await step.detect(context);
    expect(detected.lines).toEqual(
      expect.arrayContaining([
        `scheduler: systemd (${units})`,
        `collect (${label('collect')}): loaded`,
        `recycle (${label('recycle')}): loaded (FACTORY_RECYCLE=dry)`,
        `watch (${label('watch')}): unit file present, not loaded`,
        `sweep (${label('sweep')}): not installed`,
      ]),
    );
    expect(new Set(ran)).toEqual(new Set(['systemctl']));
    const plan = step.plan(detected, { jobs: [] });
    expect(plan.map((change) => change.summary)).toContain(
      `install scratch sweep job (${label('sweep')})`,
    );
    expect(
      plan.flatMap((change) =>
        'detail' in change ? (change.detail ?? []) : [],
      ),
    ).toContain(`unit file: ${join(units, `${label('sweep')}.service`)}`);
    const watch = (await step.verify(context)).find(
      (check) => check.name === 'watch',
    );
    expect(watch).toMatchObject({
      ok: false,
      fix: `load ${label('watch')} with systemctl --user enable --now ${label('watch')}.service (or run ${join(SCRIPTS_DIR, 'watch/install.sh')})`,
    });
  });
});

test('jobs verification permits only the exact local dashboard probe', () => {
  expect(
    dashboardResponds(
      (command, args, options) => {
        expect(options?.env).toEqual({ NODE_V8_COVERAGE: '' });
        expect(readsOnly('node', args)).toBe(false);
        expect(readsOnly(command, ['-p', ...args.slice(1)])).toBe(false);
        for (const port of ['0', '08796', '65536', '-1', 'bad'])
          expect(readsOnly(command, ['-e', args[1]!, port])).toBe(false);
        const check = readOnlyRunner((_, __, safe) => {
          expect(safe?.env).toEqual({ NODE_V8_COVERAGE: '' });
          expect(safe?.timeoutMs).toBe(2000);
          return ok;
        }, 'jobs');
        check(command, args, {
          env: {
            NODE_OPTIONS: '--cpu-prof',
            NODE_V8_COVERAGE: 'coverage',
            NODE_USE_ENV_PROXY: '1',
            HTTP_PROXY: 'http://proxy.invalid',
          },
        });

        expect(readsOnly(command, args)).toBe(true);
        expect(readsOnly(command, [...args, 'extra'])).toBe(false);
        expect(readsOnly(command, ['-e', args[1] + ' ', args[2]!])).toBe(false);
        expect(args[2]).toBe('12345');
        return ok;
      },
      'unused',
      { FACTORY_DASHBOARD_PORT: '12345' },
    ),
  ).toBe(true);
});

test('a malformed dashboard config or invalid port fails before starting a process', () => {
  const path = join(testTempDir('probe-'), 'dashboard.json');
  const run = vi.fn(() => ok);
  for (const file of [
    '{',
    'null',
    '{"port":true}',
    '{"port":"08796"}',
    '{"port":65536}',
  ]) {
    writeFileSync(path, file);
    expect(dashboardResponds(run, path, {})).toBe(false);
  }
  expect(run).not.toHaveBeenCalled();
});
