import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { realRunner, type RunResult, type Runner } from '../runner.ts';
import { launchdPlistPath } from '../setup/changes.ts';
import {
  runDoctorSteps,
  runSetup,
  type EngineDeps,
  type SetupIo,
  type SetupOptions,
} from '../setup/engine.ts';
import { loadSetupState } from '../setup/state-file.ts';
import {
  createJobsStep,
  presetOptionalJobs,
  readPlistEnv,
  validateOptionalJobs,
  type JobsStepOptions,
} from '../setup/steps/jobs.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';
import { stub } from './product-pin-fixture.ts';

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
  const entries = Object.entries(env)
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
  } = {},
): MockWorld {
  const root = testTempDir('setup-jobs-');
  const home = join(root, 'factory-home');
  const userHome = join(root, 'user-home');
  mkdirSync(home, { recursive: true });
  mkdirSync(userHome, { recursive: true });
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
      else if (script.endsWith('/install.sh')) installAgent('collect');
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
      steps: [step],
      home,
      userHome,
      uid,
      env: {
        HOME: userHome,
        FACTORY_HOME: home,
        ...options.env,
      },
      run,
      io,
    },
  };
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
  test('--dry-run lists every launchd label and plist for solo (core only) and team (core + optional)', async () => {
    const solo = mockWorld();
    expect(
      await runSetup(
        solo.deps,
        setupOptions({ dryRun: true, answers: { preset: 'solo', jobs: [] } }),
      ),
    ).toBe(0);
    const soloOut = solo.out.join('\n');
    for (const name of [
      'collect',
      'watch',
      'recycle',
      'sweep',
      'workspace-sweep',
    ]) {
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

    // Team preset with all optional jobs lists all 9 launchd labels and plists (including dashboard + truth).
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
      'collect',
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

  test('--plan --json suggests optional jobs from preset (detected or answered) and previews labels and plists', async () => {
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
        suggestion: ['dashboard', 'cost', 'backup'],
        open: true,
      }),
    ]);

    // With jobs answered, --plan --json returns every planned command and preview detail.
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
      'collect',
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
    expect(details).not.toContain('label: io.example.shop-demo.cost');
    expect(details).not.toContain('label: io.example.shop-demo.backup');
  });
});

describe('jobs already installed are left alone and task runner stays dry', () => {
  test('skips already installed core and optional jobs, installs missing ones with recycle dry, and is idempotent', async () => {
    const w = mockWorld();
    // Pre-install collect, watch, and dashboard+truth; also sweep already in dry mode.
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

  test('does not downgrade an unloaded recycle plist configured on, and fails verify with an owner-confirmation fix', async () => {
    const w = mockWorld();
    for (const [name, env] of [
      ['collect', {}],
      ['watch', {}],
      ['sweep', { FACTORY_SWEEP: 'on' }],
      ['workspace-sweep', { FACTORY_WORKSPACE_SWEEP: 'on' }],
    ] as const) {
      const label = `io.github.crewmill.${name}`;
      writePlist(w.userHome, label, env);
      w.loaded.add(label);
    }
    // Recycle plist exists with FACTORY_RECYCLE=on, but is NOT loaded.
    writePlist(w.userHome, 'io.github.crewmill.recycle', {
      FACTORY_RECYCLE: 'on',
    });

    expect(
      await runSetup(
        w.deps,
        setupOptions({ yes: true, answers: { jobs: [] } }),
      ),
    ).toBe(1);
    expect(w.ran.filter((call) => call.command === 'bash')).toEqual([]);
    expect(w.out.join('\n')).toContain(
      'FAILED recycle: load io.github.crewmill.recycle',
    );
    expect(
      readPlistEnv(
        readFileSync(
          launchdPlistPath(w.userHome, 'io.github.crewmill.recycle'),
          'utf8',
        ),
        'FACTORY_RECYCLE',
      ),
    ).toBe('on');
  });

  test('asks nothing when every installable job is already installed', async () => {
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

  test('interactive TTY accepts suggestion on Enter and accepts "none" to opt out on team preset', async () => {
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
    expect(await runSetup(w.deps, setupOptions())).toBe(0);
    const installersRun = w.ran
      .filter((call) => call.command === 'bash')
      .map((call) => call.args[0]!.replace(`${SCRIPTS_DIR}/`, ''));
    expect(installersRun).toEqual([
      'install.sh',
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

    // Pre-mark collect as already installed (so install.sh does not run git fetch / pnpm install offline).
    const collectLabel = 'io.github.crewmill.collect';
    writePlist(userHome, collectLabel);
    writeFileSync(loadedFile, `${collectLabel}\n`);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: userHome,
      FACTORY_HOME: home,
      FACTORY_PRODUCT_DIR: product,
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

    // Now apply for real!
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
    expect(presetOptionalJobs('solo')).toEqual([]);
    expect(presetOptionalJobs('team')).toEqual(['dashboard', 'cost', 'backup']);
    expect(presetOptionalJobs('custom')).toEqual([]);
    expect(validateOptionalJobs([])).toBeUndefined();
    expect(validateOptionalJobs(['none'])).toBeUndefined();
    expect(validateOptionalJobs(['dashboard', 'cost'])).toBeUndefined();
    expect(validateOptionalJobs(['none', 'dashboard'])).toContain(
      'cannot combine "none"',
    );
    expect(validateOptionalJobs(['fleet'])).toContain('unknown optional job');
  });

  test('doctor reports switches, pause files, missing reviews when recycle is on, and unloaded optional plists', async () => {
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
    // Pause backup and scratch sweep via off-files; leave dashboard plist unloaded; omit reviews while recycle is on.
    writeFileSync(join(w.home, 'backup.off'), '');
    writeFileSync(join(w.home, 'scratch-sweep.off'), '');
    writePlist(w.userHome, 'io.github.crewmill.dashboard');

    expect(await runDoctorSteps(w.deps)).toBe(1);
    const output = w.out.join('\n');
    expect(output).toContain('paused by scratch-sweep.off');
    expect(output).toContain('paused by backup.off');
    expect(output).toContain('FAILED reviews:');
    expect(output).toContain('FAILED dashboard:');
    expect(output).toContain('jobs: FAILED (reviews, dashboard)');
    // Doctor never runs any installer or write.
    expect(w.ran.every((call) => call.command === 'launchctl')).toBe(true);

    // Once reviews and dashboard+truth are loaded, doctor passes.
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
  });
});
