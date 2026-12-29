import { storeGeminiKey } from '../runtime/standalone/gemini-key.ts';
// Exercise the private-file store even on a Mac with a real login keychain.
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  platform: () => 'linux',
}));
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { accountExclusion, accountOf, entriesOf } from '../capacity.ts';
import { modelRoutes } from '../model-routes.ts';
import {
  installationSettingsPath,
  parseInstallationSettings,
  readInstallationSettings,
  writeInstallationSettings,
} from '../runtime/settings.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { loadProjectSnapshot } from '../project-file.ts';
import {
  effectiveProjectConfig,
  operationsPath,
  readOperations,
  routingSettings,
} from '../project-operations.ts';
import { realRunner, type RunResult, type Runner } from '../runner.ts';
import { readOnlyRunner, readsOnly } from '../setup/changes.ts';
import {
  runDoctorSteps,
  runSetup,
  type EngineDeps,
  type SetupIo,
  type SetupOptions,
} from '../setup/engine.ts';
import { loadSetupState } from '../setup/state-file.ts';
import {
  paseoAccountsFor,
  probeRuntimes,
  standaloneAccountsFor,
} from '../setup/probes.ts';
import type { SetupStep } from '../setup/step.ts';
import {
  createAccountsStep,
  ROUTING_PATCH_FILE,
} from '../setup/steps/accounts.ts';
import {
  createPrerequisitesStep,
  parseGhAuthStatus,
} from '../setup/steps/prerequisites.ts';
import { createRuntimeStep } from '../setup/steps/runtime.ts';
import { SETUP_STEPS } from '../setup/steps.ts';
import { projectFixture } from './project-fixture.ts';

const ok = (stdout = '', stderr = ''): RunResult => ({
  code: 0,
  stdout,
  stderr,
});
const fail = (stderr = 'not found', code = 1): RunResult => ({
  code,
  stdout: '',
  stderr,
});

function options(overrides: Partial<SetupOptions> = {}): SetupOptions {
  return {
    dryRun: false,
    yes: false,
    planJson: false,
    answers: {},
    ...overrides,
  };
}

function makeHarness(
  steps: readonly SetupStep[],
  run: Runner,
  config: {
    home?: string;
    userHome?: string;
    env?: NodeJS.ProcessEnv;
    interactive?: boolean;
    confirm?: boolean;
    typed?: string[];
  } = {},
) {
  const home = config.home ?? testTempDir('setup-steps-home-');
  const userHome = config.userHome ?? home;
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const typed = [...(config.typed ?? [])];
  const io: SetupIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    interactive: config.interactive ?? false,
    ask: async (question) => {
      asked.push(question.id);
      const next = typed.shift();
      if (next === undefined)
        throw new Error(`nothing typed for ${question.id}`);
      return next;
    },
    confirm: async () => config.confirm ?? false,
    waitForPerson: async () => {},
    now: () => new Date('2026-12-25T00:00:00Z'),
  };
  const deps: EngineDeps = {
    caller: { kind: 'owner' },
    steps,
    home,
    userHome,
    uid: 501,
    env: {
      PATH: process.env.PATH,
      HOME: userHome,
      FACTORY_HOME: home,
      // These tests model a Mac's launchd, on any host.
      FACTORY_SCHEDULER: 'launchd',
      ...config.env,
    },
    run,
    io,
  };
  return { deps, home, userHome, out, err, asked };
}

describe('read-only allowlist and installation settings', () => {
  test.each([
    ['paseo', ['--version'], true],
    ['paseo', ['status', '--json'], true],
    ['paseo', ['provider', 'ls', '--json'], true],
    ['paseo', ['usage', 'ls', '--json'], true],
    ['paseo', ['usage', 'ls', '--refresh', '--json'], true],
    ['paseo', ['usage', 'ls', '--host', 'evil.example', '--json'], false],
    ['paseo', ['status', '--host', 'evil.example', '--json'], false],
    ['paseo', ['ls', '--json', '--background'], true],
    ['paseo', ['ls', '--json', '--background', '--global'], true],
    [
      'paseo',
      ['ls', '--json', '--background', '--host', 'evil.example'],
      false,
    ],
    ['paseo', ['ls', '--json', '--background', '--global', '--all'], false],
    ['paseo', ['run', 'hello'], false],
    ['paseo', ['workspace', 'create', '--isolation', 'local'], false],
    ['paseo', ['send', 'abc', 'hi'], false],
    ['claude', ['--version'], true],
    ['claude', ['auth', 'status', '--json'], true],
    ['claude', ['auth', 'login'], false],
    ['claude', ['-p', 'hello'], false],
    ['codex', ['--version'], true],
    ['codex', ['login', 'status'], true],
    ['codex', ['login', '--with-api-key'], false],
    ['codex', ['exec', 'hi'], false],
    ['agy', ['--version'], true],
    ['agy', ['usage'], true],
    ['agy', ['-p=hi'], false],
    ['agy', ['login'], false],
    ['gemini', ['--version'], true],
    ['gemini', ['-p', 'hi'], false],
    ['brew', ['--version'], true],
    ['brew', ['--prefix'], true],
    ['brew', ['install', 'gh'], false],
    ['brew', ['upgrade', 'node'], false],
  ] as const)('%s %j readsOnly=%s', (command, args, allowed) => {
    expect(readsOnly(command, args)).toBe(allowed);
    const runner = readOnlyRunner(() => ok(), 'runtime detect');
    if (allowed) expect(runner(command, [...args]).code).toBe(0);
    else
      expect(() => runner(command, [...args])).toThrow(
        /runtime detect is read-only: refused/,
      );
  });

  test('installation settings parse valid values and refuse damaged or unknown keys', () => {
    const home = testTempDir('setup-settings-');
    expect(readInstallationSettings(home)).toEqual({
      version: 1,
      runtime: 'paseo',
      hosts: [],
    });
    writeFileSync(
      installationSettingsPath(home),
      `${JSON.stringify({ version: 1, runtime: 'standalone' }, null, 2)}\n`,
      { mode: 0o600 },
    );
    expect(readInstallationSettings(home)).toEqual({
      version: 1,
      runtime: 'standalone',
      hosts: [],
    });
    expect(() => parseInstallationSettings('not json')).toThrow(
      /not valid JSON/,
    );
    expect(() =>
      parseInstallationSettings(
        JSON.stringify({ version: 2, runtime: 'paseo' }),
      ),
    ).toThrow(/version must be 1/);
    expect(() =>
      parseInstallationSettings(
        JSON.stringify({ version: 1, runtime: 'other' }),
      ),
    ).toThrow(/runtime must be one of/);
    expect(() =>
      parseInstallationSettings(
        JSON.stringify({ version: 1, runtime: 'paseo', extra: true }),
      ),
    ).toThrow(/unknown key: extra/);
  });

  // `installation` runs install.sh, which reads the project file from the
  // default branch, so it follows `project-file`; `accounts` loads the project
  // from the checkout the installation makes, so it follows `installation`;
  // the task runner's first pass runs as `jobs` loads it and needs the seated
  // lead, so `jobs` follows `lead` and `first-work`.
  test('SETUP_STEPS registers prerequisites, runtime, hosts, project, project-file, installation, accounts, github-settings, merge-queue, lead, first-work, jobs, state and verify in order', () => {
    expect(SETUP_STEPS.map((step) => step.id)).toEqual([
      'prerequisites',
      'runtime',
      'hosts',
      'project',
      'project-file',
      'installation',
      'accounts',
      'github-settings',
      'merge-queue',
      'lead',
      'first-work',
      'jobs',
      'state',
      'verify',
    ]);
  });

  test('paseoAccountsFor maps only KNOWN_ACCOUNTS and omits unknown providers like opencode', () => {
    expect(
      paseoAccountsFor([
        'claude',
        'gemini',
        'antigravity',
        'opencode',
        'devin',
      ]),
    ).toEqual([
      'claude',
      'gemini',
      'antigravity-claude',
      'antigravity-gemini',
      'devin',
    ]);
  });

  test('a logged-in standalone CLI gives its accounts: agy both Antigravity pools, gemini its own', () => {
    const userHome = testTempDir('setup-standalone-accounts-');
    mkdirSync(join(userHome, '.gemini', 'antigravity-cli'), {
      recursive: true,
    });
    writeFileSync(
      join(userHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'token',
    );
    const loggedIn =
      (cli: string): Runner =>
      (command, args) =>
        command !== cli
          ? { code: 127, stdout: '', stderr: 'not found' }
          : args[0] === '--version'
            ? { code: 0, stdout: '1.6.4\n', stderr: '' }
            : {
                code: 0,
                stdout: 'Gemini Models\tWeekly Limit Remaining\t79%\n',
                stderr: '',
              };
    const agy = probeRuntimes(
      loggedIn('agy'),
      { GEMINI_API_KEY: '' },
      userHome,
    );
    expect(agy.standaloneUsable).toBe(true);
    expect(standaloneAccountsFor(agy.clis)).toEqual([
      'antigravity-claude',
      'antigravity-gemini',
    ]);
    // Google's Gemini CLI, logged in, gives its own account, not Antigravity's.
    const noSystem = join(userHome, 'no-system-settings.json');
    writeFileSync(join(userHome, '.crewmill-gemini-key'), 'fixture-key', {
      mode: 0o600,
    });
    const gemini = probeRuntimes(
      loggedIn('gemini'),
      { GEMINI_API_KEY: 'set', GEMINI_CLI_SYSTEM_SETTINGS_PATH: noSystem },
      userHome,
    );
    expect(gemini.clis.find((one) => one.cli === 'gemini')).toMatchObject({
      installed: true,
      loggedIn: true,
      detail: 'API key present, store with ' + storeGeminiKey,
      provider: 'gemini',
      knownVersion: false,
      knownVersions: ['0.74'],
      standaloneRefusal: null,
    });
    expect(gemini.standaloneUsable).toBe(true);
    expect(standaloneAccountsFor(gemini.clis)).toEqual(['gemini']);
    // With system settings of the operator's, a turn would leave them out,
    // so it gives no account.
    writeFileSync(noSystem, '{}');
    const system = probeRuntimes(
      loggedIn('gemini'),
      { GEMINI_API_KEY: 'set', GEMINI_CLI_SYSTEM_SETTINGS_PATH: noSystem },
      userHome,
    );
    expect(
      system.clis.find((one) => one.cli === 'gemini')?.standaloneRefusal,
    ).toContain(noSystem);
    expect(standaloneAccountsFor(system.clis)).toEqual([]);

    // An Antigravity whose own MCP configuration names a server runs no
    // standalone turn, so it gives no accounts either.
    mkdirSync(join(userHome, '.gemini', 'config'), { recursive: true });
    writeFileSync(
      join(userHome, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { operator: { command: 'operator-mcp' } } }),
    );
    const served = probeRuntimes(
      loggedIn('agy'),
      { GEMINI_API_KEY: '' },
      userHome,
    );
    expect(served.clis.find((one) => one.cli === 'agy')).toMatchObject({
      loggedIn: true,
      provider: 'antigravity',
      standaloneRefusal: expect.stringContaining('mcp_config.json: operator'),
    });
    expect(served.standaloneUsable).toBe(false);
    expect(standaloneAccountsFor(served.clis)).toEqual([]);
  });
});

describe('prerequisites step', () => {
  const nvmrcDir = () => {
    const dir = testTempDir('setup-nvmrc-');
    const file = join(dir, '.nvmrc');
    writeFileSync(file, '24.22.3\n');
    return file;
  };

  const ghAuthOk = [
    'github.com',
    '  ✓ Logged in to github.com account builder (keyring)',
    '  - Active account: true',
    '  - Token: gho_************************************',
    "  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'",
  ].join('\n');

  function toolRunner(state: {
    systemd?: string | null;
    git?: string | null;
    node?: string | null;
    pnpm?: string | null;
    python3?: string | null;
    gh?: string | null;
    brew?: string | null;
    ghAuth?: RunResult;
    onInstall?: (pkg: string) => void;
    ran?: string[][];
  }): Runner {
    return (command, args) => {
      state.ran?.push([command, ...args]);
      if (command === 'sw_vers') return ok('15.4.1\n');
      if (command === 'systemctl')
        return state.systemd ? ok(`Version=${state.systemd}\n`) : fail();
      if (command === 'brew' && args[0] === '--version')
        return state.brew === null
          ? fail()
          : ok(`Homebrew ${state.brew ?? '4.5.0'}\n`);
      if (command === 'brew' && args[0] === '--prefix')
        return state.brew === null ? fail() : ok('/opt/homebrew\n');
      if (
        command === 'brew' &&
        (args[0] === 'install' || args[0] === 'upgrade')
      ) {
        state.onInstall?.(args[1]!);
        return ok(`installed ${args[1]}\n`);
      }
      if (command === 'git')
        return state.git === null
          ? fail()
          : ok(`git version ${state.git ?? '2.54.0'}\n`);
      if (command === 'node')
        return state.node === null
          ? fail()
          : ok(`v${state.node ?? '24.22.3'}\n`);
      if (command === 'pnpm')
        return state.pnpm === null
          ? fail()
          : ok(`${state.pnpm ?? '10.22.0'}\n`);
      if (command === 'python3')
        return state.python3 === null
          ? fail()
          : ok(`Python ${state.python3 ?? '3.12.4'}\n`);
      if (command === 'gh' && args[0] === '--version')
        return state.gh === null
          ? fail()
          : ok(`gh version ${state.gh ?? '2.88.1'}\n`);
      if (command === 'gh' && args[0] === 'auth')
        return state.ghAuth ?? ok(ghAuthOk);
      return fail(`unexpected ${command}`);
    };
  }

  test('passes with zero changes when all prerequisites and gh scopes are present', async () => {
    const step = createPrerequisitesStep({
      platform: 'darwin',
      nvmrcPath: nvmrcDir(),
    });
    const ran: string[][] = [];
    const h = makeHarness([step], toolRunner({ node: '25.9.0', ran }));
    expect(await runSetup(h.deps, options())).toBe(0);
    expect(h.out).toContain('  changes: none');
    expect(h.out).toContain('  prerequisites: done');
    expect(loadSetupState(h.home).completed).toEqual(['prerequisites']);
    expect(ran.every(([cmd, ...args]) => readsOnly(cmd!, args))).toBe(true);
  });

  test('reports a missing tool with its install command and refuses to run it without --yes (even interactively)', async () => {
    const step = createPrerequisitesStep({
      platform: 'darwin',
      nvmrcPath: nvmrcDir(),
      nodeBinaryPath: '/opt/homebrew/bin/node',
    });
    const installed: string[] = [];
    const state = {
      pnpm: null as string | null,
      node: '22.13.0' as string | null,
      onInstall: (pkg: string) => {
        installed.push(pkg);
        if (pkg === 'pnpm') state.pnpm = '10.22.0';
        if (pkg === 'node') state.node = '24.22.3';
      },
    };
    // Dry-run prints the missing tool and install commands without running them.
    const dry = makeHarness([step], toolRunner(state));
    expect(await runSetup(dry.deps, options({ dryRun: true }))).toBe(0);
    expect(dry.out.join('\n')).toContain(
      'pnpm: missing (install: brew install pnpm)',
    );
    expect(dry.out.join('\n')).toContain(
      'run brew install pnpm (runs only with --yes): install pnpm',
    );
    expect(dry.out.join('\n')).toContain(
      'run brew upgrade node (runs only with --yes): upgrade node',
    );
    expect(installed).toEqual([]);

    // Interactive WITHOUT --yes (even if confirm would say yes): still refuses to run install commands!
    const interactiveNoYes = makeHarness([step], toolRunner(state), {
      interactive: true,
      confirm: true,
    });
    expect(await runSetup(interactiveNoYes.deps, options({ yes: false }))).toBe(
      2,
    );
    expect(interactiveNoYes.err[0]).toContain(
      'install commands that run only with --yes',
    );
    expect(installed).toEqual([]);

    // Non-interactive WITHOUT --yes: also refuses.
    const nonInteractive = makeHarness([step], toolRunner(state));
    expect(await runSetup(nonInteractive.deps, options({ yes: false }))).toBe(
      2,
    );
    expect(installed).toEqual([]);

    // WITH --yes: runs the install commands, re-detects and verifies!
    const withYes = makeHarness([step], toolRunner(state));
    expect(await runSetup(withYes.deps, options({ yes: true }))).toBe(0);
    expect(installed).toEqual(['node', 'pnpm']);
    expect(withYes.out).toContain('  prerequisites: done');
  });

  test('plans a manual version-manager upgrade instead of brew upgrade when outdated Node is not owned by Homebrew', async () => {
    const nvmRoot = testTempDir('setup-nvm-home-');
    const step = createPrerequisitesStep({
      platform: 'darwin',
      nvmrcPath: nvmrcDir(),
      nodeBinaryPath: join(
        nvmRoot,
        '.nvm',
        'versions',
        'node',
        'v22.13.0',
        'bin',
        'node',
      ),
    });
    const ran: string[][] = [];
    const h = makeHarness([step], toolRunner({ node: '22.13.0', ran }));
    expect(await runSetup(h.deps, options({ planJson: true }))).toBe(0);
    const plan = JSON.parse(h.out.join('\n'));
    expect(plan.steps[0].changes).toEqual([
      {
        kind: 'manual',
        summary: 'upgrade node',
        instructions: [
          'Run: nvm install 24.22.3 && nvm use 24.22.3',
          'Then open a new shell with the updated PATH and re-run crewmill setup.',
        ],
      },
    ]);
    expect(ran.some(([cmd, sub]) => cmd === 'brew' && sub === 'upgrade')).toBe(
      false,
    );
  });

  test('detects missing gh login, missing scopes, active multi-account blocks and fine-grained tokens without leaking tokens', () => {
    const multiAccount = [
      'github.com',
      '  ✓ Logged in to github.com account olduser (keyring)',
      '  - Active account: false',
      '  - Token: gho_secretold12345',
      "  - Token scopes: 'repo'",
      '',
      '  ✓ Logged in to github.com account activeuser (keyring)',
      '  - Active account: true',
      '  - Token: gho_secretactive67890',
      "  - Token scopes: 'repo', 'read:org'",
    ].join('\n');
    const parsed = parseGhAuthStatus(multiAccount, '', 0, [
      'repo',
      'workflow',
      'read:org',
    ]);
    expect(parsed.loggedIn).toBe(true);
    expect(parsed.missingScopes).toEqual(['workflow']);
    expect(parsed.detail).toContain(
      'gh auth refresh -h github.com -s workflow',
    );
    expect(parsed.detail).not.toContain('gho_');

    const fineGrained = [
      'github.com',
      '  ✓ Logged in to github.com account patuser (keyring)',
      '  - Active account: true',
    ].join('\n');
    const fg = parseGhAuthStatus(fineGrained, '', 0, ['repo', 'workflow']);
    expect(fg.loggedIn).toBe(true);
    expect(fg.scopes).toBeNull();
    expect(fg.missingScopes).toEqual([]);

    const loggedOut = parseGhAuthStatus(
      '',
      'You are not logged into any GitHub hosts.',
      1,
      ['repo', 'workflow', 'read:org'],
    );
    expect(loggedOut.loggedIn).toBe(false);
    expect(loggedOut.detail).toContain('gh auth login');

    // Never fall back to an inactive account when the active account failed login.
    const activeFailed = [
      'github.com',
      '  ✓ Logged in to github.com account inactiveuser (keyring)',
      '  - Active account: false',
      "  - Token scopes: 'repo', 'workflow', 'read:org'",
      '',
      '  X Failed to log in to github.com account brokenactive (keyring)',
      '  - Active account: true',
    ].join('\n');
    const failedResult = parseGhAuthStatus(activeFailed, '', 1, [
      'repo',
      'workflow',
      'read:org',
    ]);
    expect(failedResult.loggedIn).toBe(false);
    expect(failedResult.detail).toContain('gh auth login');

    // Preserves scopes line on older gh (< 2.40) where detail lines start with ✓.
    const legacyGh = [
      'github.com',
      '  ✓ Logged in to github.com as legacyuser',
      '  ✓ Token: gho_legacysecret123',
      "  ✓ Token scopes: 'repo', 'read:org'",
    ].join('\n');
    const legacy = parseGhAuthStatus(legacyGh, '', 0, [
      'repo',
      'workflow',
      'read:org',
    ]);
    expect(legacy.loggedIn).toBe(true);
    expect(legacy.missingScopes).toEqual(['workflow']);
  });

  test('falls back to manual instructions when Homebrew is absent or platform is not macOS', async () => {
    const step = createPrerequisitesStep({
      platform: 'freebsd',
      nvmrcPath: nvmrcDir(),
    });
    const h = makeHarness([step], toolRunner({ pnpm: null, brew: null }));
    expect(await runSetup(h.deps, options({ planJson: true }))).toBe(0);
    const plan = JSON.parse(h.out.join('\n'));
    expect(plan.steps[0].changes).toEqual([
      expect.objectContaining({
        kind: 'manual',
        summary: 'macOS, or Linux with systemd, is required (found freebsd)',
      }),
      expect.objectContaining({ kind: 'manual', summary: 'install pnpm' }),
    ]);
    const doc = makeHarness([step], toolRunner({ pnpm: null, brew: null }));
    expect(await runDoctorSteps(doc.deps)).toBe(1);
    expect(doc.out.join('\n')).toContain('FAILED system');
    expect(doc.out.join('\n')).toContain('FAILED pnpm');
  });

  test("on Linux it needs systemd's user manager, which runs the jobs, and names no Homebrew", async () => {
    const step = createPrerequisitesStep({
      platform: 'linux',
      nvmrcPath: nvmrcDir(),
    });
    const ran: string[][] = [];
    const h = makeHarness(
      [step],
      toolRunner({ systemd: '255.4-1ubuntu8', gh: null, ran }),
    );
    expect(await runSetup(h.deps, options({ planJson: true }))).toBe(0);
    const plan = JSON.parse(h.out.join('\n'));
    expect(plan.steps[0].detected.lines).toContain(
      'Linux: systemd 255.4-1ubuntu8 (the jobs run as its user units)',
    );
    expect(plan.steps[0].changes).toEqual([
      expect.objectContaining({
        kind: 'manual',
        summary: 'install gh',
        instructions: expect.arrayContaining([
          "Run: sudo apt install gh (or your system's package manager)",
        ]),
      }),
    ]);
    expect(
      ran.some(([command]) => command === 'brew' || command === 'sw_vers'),
    ).toBe(false);
    const missing = makeHarness([step], toolRunner({ systemd: null }));
    expect(await runDoctorSteps(missing.deps)).toBe(1);
    const text = missing.out.join('\n');
    expect(text).toContain(
      'FAILED Linux: run setup where systemctl --user answers, and keep the jobs running with loginctl enable-linger',
    );
  });

  test("asks Corepack for the factory checkout's pnpm, from its cache on Linux", async () => {
    // Corepack runs the pnpm that the package.json of the folder it runs in
    // pins, and elsewhere wants its latest, which it may not download here: a
    // setup run from the home folder found no pnpm (issue 270).
    const factoryRoot = testTempDir('setup-factory-root-');
    const userHome = testTempDir('setup-corepack-home-');
    const cache = join(userHome, 'xdg-cache');
    mkdirSync(join(cache, 'node', 'corepack'), { recursive: true });
    mkdirSync(join(userHome, 'Library', 'Caches', 'node', 'corepack'), {
      recursive: true,
    });
    const probes: { cwd?: string; env?: NodeJS.ProcessEnv }[] = [];
    const tools = toolRunner({ systemd: '255.4-1ubuntu8' });
    const run: Runner = (command, args, runOptions) => {
      if (command === 'pnpm')
        probes.push({ cwd: runOptions?.cwd, env: runOptions?.env });
      return tools(command, args, runOptions);
    };
    const step = createPrerequisitesStep({
      platform: 'linux',
      nvmrcPath: nvmrcDir(),
      factoryRoot,
    });
    const probe = async (env: NodeJS.ProcessEnv) => {
      probes.length = 0;
      const h = makeHarness([step], run, { userHome, env });
      expect(await runSetup(h.deps, options({ planJson: true }))).toBe(0);
      expect(probes).toHaveLength(1);
      expect(probes[0]!.cwd).toBe(factoryRoot);
      return probes[0]!.env!;
    };
    // Its cache under XDG_CACHE_HOME counts, so the probe reads it.
    expect(
      (await probe({ HOME: userHome, XDG_CACHE_HOME: cache })).COREPACK_HOME,
    ).toBeUndefined();
    // macOS's ~/Library holds no cache of a Linux host's Corepack: with no
    // other cache the probe gets none, and downloads nothing.
    expect(
      (await probe({ HOME: userHome, XDG_CACHE_HOME: join(userHome, 'none') }))
        .COREPACK_HOME,
    ).toBe('/dev/null');
  });

  test("finds systemd's user manager without XDG_RUNTIME_DIR, as the jobs do", async () => {
    const step = createPrerequisitesStep({
      platform: 'linux',
      nvmrcPath: nvmrcDir(),
    });
    const seen: (NodeJS.ProcessEnv | undefined)[] = [];
    const tools = toolRunner({ systemd: '255.4-1ubuntu8' });
    const run: Runner = (command, args, runOptions) => {
      if (command === 'systemctl') seen.push(runOptions?.env);
      return tools(command, args, runOptions);
    };
    const h = makeHarness([step], run, { env: { PATH: '/usr/bin' } });
    h.deps.uid = 1000;
    expect(await runSetup(h.deps, options({ planJson: true }))).toBe(0);
    expect(seen.map((env) => env?.XDG_RUNTIME_DIR)).toEqual(['/run/user/1000']);
    const given = makeHarness([step], run, {
      env: { XDG_RUNTIME_DIR: '/run/user/2000' },
    });
    seen.length = 0;
    expect(await runSetup(given.deps, options({ planJson: true }))).toBe(0);
    expect(seen.map((env) => env?.XDG_RUNTIME_DIR)).toEqual(['/run/user/2000']);
  });
});

describe('runtime step', () => {
  function runtimeRunner(spec: {
    paseoInstalled?: boolean;
    paseoRunning?: boolean;
    paseoProviders?: string[];
    /** The daemon's home `paseo status --json` names. */
    paseoHome?: string;
    claude?: 'missing' | 'logged-out' | 'logged-in';
    codex?: 'missing' | 'logged-out' | 'logged-in';
    codexVersion?: string;
    agy?: 'missing' | 'logged-out' | 'logged-in';
    gemini?: 'missing' | 'installed';
  }): Runner {
    return (command, args) => {
      if (command === 'paseo') {
        if (!spec.paseoInstalled) return fail();
        if (args[0] === '--version') return ok('0.19.2\n');
        if (args[0] === 'status') {
          if (!spec.paseoRunning)
            return ok(
              JSON.stringify({
                pid: null,
                localDaemon: 'stopped',
                connectedDaemon: 'not_probed',
              }),
            );
          return ok(
            JSON.stringify({
              pid: 4242,
              daemonVersion: '0.19.2',
              localDaemon: 'running',
              connectedDaemon: 'reachable',
              ...(spec.paseoHome ? { home: spec.paseoHome } : {}),
              providers: (spec.paseoProviders ?? ['claude', 'codex']).map(
                (provider) => ({ provider, available: true, error: null }),
              ),
            }),
          );
        }
      }
      if (command === 'claude') {
        if (!spec.claude || spec.claude === 'missing') return fail();
        if (args[0] === '--version') return ok('2.1.0 (Claude Code)\n');
        if (args[0] === 'auth')
          return ok(
            JSON.stringify({
              loggedIn: spec.claude === 'logged-in',
              authMethod: 'claude.ai',
              email: 'private@example.invalid',
            }),
          );
      }
      if (command === 'codex') {
        if (!spec.codex || spec.codex === 'missing') return fail();
        if (args[0] === '--version')
          return spec.codexVersion === ''
            ? ok('')
            : ok(`codex-cli ${spec.codexVersion ?? '0.171.0'}\n`);
        if (args[0] === 'login')
          return spec.codex === 'logged-in'
            ? ok('Logged in using ChatGPT\n')
            : fail('Not logged in\n');
      }
      if (command === 'agy') {
        if (!spec.agy || spec.agy === 'missing') return fail();
        if (args[0] === '--version') return ok('1.6.4\n');
        if (args[0] === 'usage')
          return spec.agy === 'logged-in'
            ? ok(
                'Gemini Models\tWeekly Limit Remaining\t79%\t2026-12-30T18:05:16Z\n',
              )
            : ok(
                '',
                'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n',
              );
      }
      if (command === 'gemini') {
        if (!spec.gemini || spec.gemini === 'missing') return fail();
        if (args[0] === '--version') return ok('0.8.0\n');
      }
      return fail();
    };
  }

  test('the doctor reports a CLI version an adapter does not know, and fails on it only on the standalone runtime', async () => {
    const userHome = testTempDir('setup-versions-home-');
    writeFileSync(join(userHome, '.claude.json'), '{}\n', { mode: 0o600 });
    // Antigravity's sign-in token, without which `agy usage` is not run.
    mkdirSync(join(userHome, '.gemini', 'antigravity-cli'), {
      recursive: true,
    });
    writeFileSync(
      join(userHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'token',
      { mode: 0o600 },
    );
    const step = createRuntimeStep({
      userHome,
      implementedRuntimes: ['paseo', 'standalone'],
    });
    const spec = {
      paseoInstalled: true,
      paseoRunning: true,
      claude: 'logged-in',
      codex: 'logged-in',
      codexVersion: '0.172.0',
      agy: 'logged-in',
      gemini: 'installed',
    } as const;
    const doctor = async (runtime: string) => {
      const harness = makeHarness([step], runtimeRunner(spec), { userHome });
      writeFileSync(
        installationSettingsPath(harness.home),
        `${JSON.stringify({ version: 1, runtime })}\n`,
        { mode: 0o600 },
      );
      return { code: await runDoctorSteps(harness.deps), out: harness.out };
    };

    const standalone = await doctor('standalone');
    expect(standalone.code).toBe(1);
    const text = standalone.out.join('\n');
    expect(text).toContain(
      'recheck tools.experimental_request_user_input.enabled',
    );
    // What each CLI is, as detect sees it.
    expect(text).toContain(
      'codex: codex-cli 0.172.0, logged in; the standalone codex adapter does not know this version (it knows 0.171)',
    );
    expect(text).toContain('agy: 1.6.4, logged in');
    expect(text).toContain(
      `gemini: 0.8.0, API key missing, store with ${storeGeminiKey}; the standalone gemini adapter does not know this version (it knows 0.74)`,
    );
    // What verify makes of it.
    expect(text).toContain(
      'codex: codex-cli 0.172.0, not a version the standalone codex adapter knows (it knows 0.171)',
    );
    expect(text).toContain(
      'claude: 2.1.0 (Claude Code), known to the standalone claude adapter',
    );
    expect(text).toContain(
      'agy: 1.6.4, known to the standalone antigravity adapter',
    );
    expect(text).toContain(
      'gemini: 0.8.0, not a version the standalone gemini adapter knows (it knows 0.74)',
    );
    expect(text).toContain(
      'CREWMILL_CLI_CONTRACT=codex pnpm exec vitest run scripts/factory/test/standalone-cli-contract.test.ts',
    );
    expect(text).toContain('runtime: FAILED (provider CLIs)');

    // On Paseo the adapters do not run, so the same Mac passes.
    const paseo = await doctor('paseo');
    expect(paseo.out.join('\n')).toContain('runtime: ok');
    expect(paseo.out.join('\n')).toContain(
      'not a version the standalone codex adapter knows',
    );
  });

  test('the doctor fails on the standalone runtime for an agy that would load the operator’s MCP servers, or a CLI whose version it cannot read', async () => {
    const userHome = testTempDir('setup-agy-servers-home-');
    mkdirSync(join(userHome, '.gemini', 'antigravity-cli'), {
      recursive: true,
    });
    writeFileSync(
      join(userHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'token',
      { mode: 0o600 },
    );
    mkdirSync(join(userHome, '.gemini', 'config'), { recursive: true });
    const config = join(userHome, '.gemini', 'config', 'mcp_config.json');
    const step = createRuntimeStep({
      userHome,
      implementedRuntimes: ['paseo', 'standalone'],
    });
    const doctor = async (
      runtime: string,
      spec: Parameters<typeof runtimeRunner>[0],
    ) => {
      const harness = makeHarness([step], runtimeRunner(spec), { userHome });
      writeFileSync(
        installationSettingsPath(harness.home),
        `${JSON.stringify({ version: 1, runtime })}\n`,
        { mode: 0o600 },
      );
      return {
        code: await runDoctorSteps(harness.deps),
        text: harness.out.join('\n'),
      };
    };
    const agyOnly = {
      paseoInstalled: true,
      paseoRunning: true,
      agy: 'logged-in',
    } as const;

    // An empty server list passes.
    writeFileSync(config, '{"mcpServers":{}}\n');
    const empty = await doctor('standalone', agyOnly);
    expect(empty.text).toContain('runtime: ok');
    expect(empty.code).toBe(0);

    writeFileSync(
      config,
      JSON.stringify({ mcpServers: { operator: { command: 'operator-mcp' } } }),
    );
    const served = await doctor('standalone', agyOnly);
    expect(served.code).toBe(1);
    expect(served.text).toContain(
      `agy: 1.6.4, Antigravity would load the operator's own MCP servers into every turn (${config}: operator); the standalone runtime runs no Antigravity turn until they are removed (agy mcp remove <name>)`,
    );
    // The recorded runtime is no longer usable, and the CLI check says why.
    expect(served.text).toContain('runtime: FAILED (runtime, provider CLIs)');
    expect(served.text).toContain(
      'clear what agy names above, or route its entries to another CLI',
    );
    // On Paseo the standalone adapter does not run, so it only reports it.
    const paseo = await doctor('paseo', agyOnly);
    expect(paseo.text).toContain('runtime: ok');
    expect(paseo.text).toContain('runs no Antigravity turn');

    // A version the probe cannot read is one the adapter was not checked against.
    writeFileSync(config, '{}\n');
    const unread = await doctor('standalone', {
      ...agyOnly,
      codex: 'logged-in',
      codexVersion: '',
    });
    expect(unread.code).toBe(1);
    expect(unread.text).toContain(
      'codex: version not read, so not known to the standalone codex adapter',
    );
    expect(unread.text).toContain('CREWMILL_CLI_CONTRACT=codex pnpm exec');
  });

  test('the doctor warns, without failing, which of the operator’s MCP servers Paseo sessions would load', async () => {
    const userHome = testTempDir('setup-paseo-servers-home-');
    writeFileSync(
      join(userHome, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'operator-tool': { command: 'x', env: { KEY: 'do-not-print-this' } },
        },
      }),
      { mode: 0o600 },
    );
    const step = createRuntimeStep({
      userHome,
      implementedRuntimes: ['paseo', 'standalone'],
    });
    const doctor = async (runtime: string | null, paseoHome?: string) => {
      const harness = makeHarness(
        [step],
        runtimeRunner({
          paseoInstalled: true,
          paseoRunning: true,
          paseoProviders: ['claude', 'codex'],
          ...(paseoHome ? { paseoHome } : {}),
          claude: 'logged-in',
        }),
        { userHome },
      );
      if (runtime)
        writeFileSync(
          installationSettingsPath(harness.home),
          `${JSON.stringify({ version: 1, runtime })}\n`,
          { mode: 0o600 },
        );
      return {
        code: await runDoctorSteps(harness.deps),
        text: harness.out.join('\n'),
      };
    };
    const warning =
      "    warning: claude: Claude Code sessions Paseo starts would load the operator's own MCP servers into every turn, with the operator's credentials (~/.claude.json: operator-tool); run on the standalone runtime";

    for (const runtime of ['paseo', null]) {
      const paseo = await doctor(runtime);
      expect(paseo.code).toBe(0);
      expect(paseo.text).toContain(warning);
      expect(paseo.text).toContain('runtime: ok');
      expect(paseo.text).not.toContain('do-not-print-this');
      expect(paseo.text).toContain('Paseo codex question wrapper missing');
      // Codex has no configuration in this home, so it gets no MCP line.
      expect(paseo.text).not.toContain('warning: codex');
    }

    // The standalone runtime keeps a turn to its role's servers: no warning.
    const standalone = await doctor('standalone');
    expect(standalone.text).not.toContain('warning: claude');
    expect(standalone.text).not.toContain('question wrapper');

    // Paseo's own settings, in the home its status names, can point Claude
    // Code at a configuration with no servers.
    const paseoHome = testTempDir('setup-paseo-servers-paseo-');
    const clean = testTempDir('setup-paseo-servers-clean-');
    writeFileSync(
      join(paseoHome, 'config.json'),
      JSON.stringify({
        agents: {
          providers: { claude: { env: { CLAUDE_CONFIG_DIR: clean } } },
        },
      }),
    );
    const moved = await doctor('paseo', paseoHome);
    expect(moved.code).toBe(0);
    expect(moved.text).not.toContain('warning: claude');
  });

  test('does not offer or record a runtime left out of implementedRuntimes even when provider CLIs are logged in', async () => {
    const userHome = testTempDir('setup-unimpl-home-');
    writeFileSync(join(userHome, '.claude.json'), '{}\n', { mode: 0o600 });
    mkdirSync(join(userHome, '.gemini'), { recursive: true });
    writeFileSync(
      join(userHome, '.gemini', 'oauth_creds.json'),
      '{"token":"do-not-print-this-secret"}\n',
      { mode: 0o600 },
    );
    const step = createRuntimeStep({
      userHome,
      implementedRuntimes: ['paseo'],
    });

    // Paseo running + Claude/Codex/Gemini logged in -> only implemented Paseo is offered, never leaks email/token.
    const withPaseo = makeHarness(
      [step],
      runtimeRunner({
        paseoInstalled: true,
        paseoRunning: true,
        paseoProviders: ['claude', 'codex'],
        claude: 'logged-in',
        codex: 'logged-in',
        gemini: 'installed',
      }),
      { userHome },
    );
    expect(await runSetup(withPaseo.deps, options({ planJson: true }))).toBe(0);
    const jsonText = withPaseo.out.join('\n');
    expect(jsonText).not.toContain('private@example.invalid');
    expect(jsonText).not.toContain('do-not-print-this-secret');
    const plan = JSON.parse(jsonText);
    expect(plan.steps[0].questions).toEqual([
      expect.objectContaining({
        id: 'runtime',
        kind: 'choice',
        options: [expect.objectContaining({ value: 'paseo' })],
        suggestion: 'paseo',
        reason: 'Paseo daemon is already running',
      }),
    ]);

    // Refuses runtime=standalone while unimplemented.
    const refusedStandalone = makeHarness(
      [step],
      runtimeRunner({
        paseoInstalled: true,
        paseoRunning: true,
        paseoProviders: ['claude'],
        claude: 'logged-in',
      }),
      { userHome },
    );
    expect(
      await runSetup(
        refusedStandalone.deps,
        options({ yes: true, answers: { runtime: 'standalone' } }),
      ),
    ).toBe(2);
    expect(refusedStandalone.err[0]).toContain(
      'the answer is one of paseo, not "standalone"',
    );
    expect(existsSync(installationSettingsPath(refusedStandalone.home))).toBe(
      false,
    );

    // Paseo stopped + CLIs logged in -> standalone is not offered, verify fails cleanly.
    const paseoStopped = makeHarness(
      [step],
      runtimeRunner({
        paseoInstalled: true,
        paseoRunning: false,
        claude: 'logged-in',
        gemini: 'installed',
      }),
      { userHome },
    );
    expect(await runSetup(paseoStopped.deps, options({ yes: true }))).toBe(1);
    expect(paseoStopped.err[0]).toContain('stopped at runtime: runtime failed');
    expect(existsSync(installationSettingsPath(paseoStopped.home))).toBe(false);

    // Records Paseo in installation-settings.json (mode 0600) and a second run is idempotent.
    const apply = makeHarness(
      [step],
      runtimeRunner({
        paseoInstalled: true,
        paseoRunning: true,
        paseoProviders: ['claude', 'codex'],
        claude: 'logged-in',
      }),
      { userHome },
    );
    expect(
      await runSetup(
        apply.deps,
        options({ yes: true, answers: { runtime: 'paseo' } }),
      ),
    ).toBe(0);
    const settingsFile = installationSettingsPath(apply.home);
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual({
      version: 1,
      runtime: 'paseo',
    });
    expect(statSync(settingsFile).mode & 0o777).toBe(0o600);
    expect(apply.out).toContain('  runtime: done');

    const rerun = makeHarness(
      [step],
      runtimeRunner({
        paseoInstalled: true,
        paseoRunning: true,
        paseoProviders: ['claude', 'codex'],
      }),
      { home: apply.home, userHome },
    );
    expect(await runSetup(rerun.deps, options())).toBe(0);
    expect(rerun.out).toContain('  changes: none');
    expect(rerun.asked).toEqual([]);
  });

  test('when standalone is enabled in implementedRuntimes, offers both and suggests Paseo when running', async () => {
    const userHome = testTempDir('setup-both-rt-home-');
    writeFileSync(join(userHome, '.claude.json'), '{}\n', { mode: 0o600 });
    const step = createRuntimeStep({
      userHome,
      implementedRuntimes: ['paseo', 'standalone'],
    });
    const both = makeHarness(
      [step],
      runtimeRunner({
        paseoInstalled: true,
        paseoRunning: true,
        paseoProviders: ['claude', 'codex'],
        claude: 'logged-in',
      }),
      { userHome },
    );
    expect(await runSetup(both.deps, options({ planJson: true }))).toBe(0);
    const bothPlan = JSON.parse(both.out.join('\n'));
    expect(bothPlan.steps[0].questions).toEqual([
      expect.objectContaining({
        id: 'runtime',
        options: [
          expect.objectContaining({ value: 'paseo' }),
          expect.objectContaining({ value: 'standalone' }),
        ],
        suggestion: 'paseo',
        reason: 'Paseo daemon is already running',
      }),
    ]);

    const onlyStandalone = makeHarness(
      [step],
      runtimeRunner({
        paseoInstalled: true,
        paseoRunning: false,
        claude: 'logged-in',
      }),
      { userHome },
    );
    expect(
      await runSetup(onlyStandalone.deps, options({ planJson: true })),
    ).toBe(0);
    const standalonePlan = JSON.parse(onlyStandalone.out.join('\n'));
    expect(standalonePlan.steps[0].questions).toEqual([
      expect.objectContaining({
        id: 'runtime',
        options: [expect.objectContaining({ value: 'standalone' })],
        suggestion: 'standalone',
      }),
    ]);
  });

  test('with remote hosts listed, offers only the standalone runtime and keeps the hosts', async () => {
    const userHome = testTempDir('setup-hosts-rt-home-');
    writeFileSync(join(userHome, '.claude.json'), '{}\n', { mode: 0o600 });
    const step = createRuntimeStep({
      userHome,
      implementedRuntimes: ['paseo', 'standalone'],
    });
    const harness = makeHarness(
      [step],
      runtimeRunner({
        paseoInstalled: true,
        paseoRunning: true,
        paseoProviders: ['claude', 'codex'],
        claude: 'logged-in',
      }),
      { userHome },
    );
    const text = `${JSON.stringify({
      version: 1,
      runtime: 'standalone',
      hosts: [
        {
          name: 'build-1',
          ssh: 'build-1',
          maxTurns: 2,
          roles: ['review'],
          providers: ['claude'],
        },
      ],
    })}\n`;
    writeFileSync(installationSettingsPath(harness.home), text, {
      mode: 0o600,
    });
    // The recorded runtime stands, so nothing is asked or changed.
    expect(await runSetup(harness.deps, options({ planJson: true }))).toBe(0);
    const plan = JSON.parse(harness.out.join('\n'));
    expect(plan.steps[0].questions).toEqual([]);
    expect(JSON.stringify(plan.steps[0])).toContain(
      'paseo: not offered, since a remote host is listed and only the standalone runtime runs sessions there',
    );
    expect(plan.steps[0].changes).toEqual([]);
    // Paseo is refused as an answer, and the file stays as it was.
    const refused = makeHarness(
      [step],
      runtimeRunner({
        paseoInstalled: true,
        paseoRunning: true,
        paseoProviders: ['claude'],
        claude: 'logged-in',
      }),
      { home: harness.home, userHome },
    );
    expect(
      await runSetup(
        refused.deps,
        options({ yes: true, answers: { runtime: 'paseo' } }),
      ),
    ).toBe(2);
    expect(refused.err[0]).toContain(
      'the answer is one of standalone, not "paseo"',
    );
    expect(readFileSync(installationSettingsPath(harness.home), 'utf8')).toBe(
      text,
    );
  });

  test('the doctor names a session on a host no longer listed and a turn held as lost', async () => {
    const userHome = testTempDir('setup-remote-sessions-home-');
    writeFileSync(join(userHome, '.claude.json'), '{}\n', { mode: 0o600 });
    const step = createRuntimeStep({
      userHome,
      implementedRuntimes: ['paseo', 'standalone'],
    });
    const harness = makeHarness(
      [step],
      runtimeRunner({ paseoInstalled: false, claude: 'logged-in' }),
      { userHome },
    );
    const host = {
      name: 'build-1',
      ssh: 'build-1',
      maxTurns: 2,
      roles: ['review' as const],
      providers: ['claude'],
    };
    writeInstallationSettings(harness.home, {
      runtime: 'standalone',
      hosts: [host],
    });
    expect(await runDoctorSteps(harness.deps)).toBe(0);
    expect(harness.out.join('\n')).toContain(
      'remote sessions: none placed on an unlisted host, no turn held as lost, and every session record read',
    );
    const runtime = createStandaloneRuntime({
      home: harness.home,
      run: realRunner,
    });
    const spec = {
      role: 'reviewer',
      entry: { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
      workspace: userHome,
      prompt: 'review',
      host: 'build-1',
    };
    const placed = runtime.start(spec).id!;
    const lost = runtime.start(spec).id!;
    const store = createSessionStore({ home: harness.home });
    store.update(lost, (record) => ({
      ...record,
      status: 'failed',
      held: 'host-unreachable',
      reason: 'host-unreachable',
      turns: 1,
      lastTurn: {
        n: 1,
        outcome: 'lost',
        endedAt: '2026-12-26T04:10:00.000Z',
        costUsd: 0,
        error: 'host-unreachable',
      },
    }));
    // The host leaves the list with both sessions still placed there.
    writeInstallationSettings(harness.home, {
      runtime: 'standalone',
      hosts: [],
    });
    const after = makeHarness(
      [step],
      runtimeRunner({ paseoInstalled: false, claude: 'logged-in' }),
      { home: harness.home, userHome },
    );
    expect(await runDoctorSteps(after.deps)).toBe(1);
    const text = after.out.join('\n');
    for (const id of [placed, lost])
      expect(text).toContain(
        `session ${id} (reviewer) is placed on build-1, which installation-settings.json no longer lists: no turn of it runs there`,
      );
    expect(text).toContain(
      `session ${lost} (reviewer) on build-1 holds turn 1 as lost since 2026-12-26T04:10:00.000Z: host-unreachable`,
    );
    expect(text).toContain('runtime: FAILED (remote sessions)');
  });

  test('fails verify when no runtime is usable', async () => {
    const step = createRuntimeStep();
    const none = makeHarness(
      [step],
      runtimeRunner({ paseoInstalled: false, claude: 'logged-out' }),
    );
    expect(await runSetup(none.deps, options({ yes: true }))).toBe(1);
    expect(none.err[0]).toContain('stopped at runtime: runtime failed');
  });
});

describe('accounts step', () => {
  const usageReport = [
    {
      sourceId: 'claude',
      successfulAt: '2026-12-24T23:55:00.000Z',
      report: {
        status: 'available',
        windows: [
          {
            id: 'five_hour',
            usedPct: 18,
            resetsAt: '2026-12-25T04:00:00.000Z',
            durationSeconds: 5 * 60 * 60,
          },
          {
            id: 'weekly',
            usedPct: 42,
            resetsAt: '2026-12-30T00:00:00.000Z',
            durationSeconds: 7 * 24 * 60 * 60,
          },
        ],
      },
    },
    {
      sourceId: 'codex',
      successfulAt: '2026-12-24T23:55:00.000Z',
      report: {
        status: 'available',
        windows: [
          {
            id: 'weekly',
            usedPct: 25,
            resetsAt: '2026-12-30T00:00:00.000Z',
            durationSeconds: 7 * 24 * 60 * 60,
          },
        ],
      },
    },
  ];

  /** Runs real `node ... factory.ts config apply` while stubbing read-only provider probes. */
  function accountsRunner(spec: {
    paseoProviders?: string[];
    claudeLoggedIn?: boolean;
    codexLoggedIn?: boolean;
  }): Runner {
    return (command, args, runOptions) => {
      if (command === process.execPath && args.includes('config'))
        return realRunner(command, args, runOptions);
      if (command === 'paseo') {
        if (!spec.paseoProviders) return fail();
        if (args[0] === '--version') return ok('0.19.2\n');
        if (args[0] === 'status')
          return ok(
            JSON.stringify({
              pid: 1001,
              daemonVersion: '0.19.2',
              localDaemon: 'running',
              providers: spec.paseoProviders.map((provider) => ({
                provider,
                available: true,
                error: null,
              })),
            }),
          );
        if (args[0] === 'usage') return ok(JSON.stringify(usageReport));
      }
      if (command === 'claude') {
        if (args[0] === '--version')
          return spec.claudeLoggedIn ? ok('2.1.0\n') : fail();
        if (args[0] === 'auth')
          return ok(JSON.stringify({ loggedIn: Boolean(spec.claudeLoggedIn) }));
      }
      if (command === 'codex') {
        if (args[0] === '--version')
          return spec.codexLoggedIn ? ok('0.171.0\n') : fail();
        if (args[0] === 'login')
          return spec.codexLoggedIn ? ok('Logged in\n') : fail();
      }
      return fail();
    };
  }

  test('previews the routing patch first and writes routing through real crewmill config apply', async () => {
    const productDir = projectFixture(testTempDir('setup-accounts-product-'));
    const home = testTempDir('setup-accounts-home-');
    writeFileSync(
      installationSettingsPath(home),
      `${JSON.stringify({ version: 1, runtime: 'paseo' }, null, 2)}\n`,
      { mode: 0o600 },
    );
    const step = createAccountsStep({
      productDir,
      now: () => new Date('2026-12-25T00:00:00Z'),
    });
    const runner = accountsRunner({ paseoProviders: ['claude', 'codex'] });
    const env = {
      FACTORY_HOME: home,
      FACTORY_PRODUCT_DIR: productDir,
      PATH: process.env.PATH,
      HOME: home,
    };

    // 1. Dry-run shows detected quota readings AND exact preview of patch + config apply, writing nothing.
    const dry = makeHarness([step], runner, { home, env });
    expect(
      await runSetup(
        dry.deps,
        options({
          dryRun: true,
          answers: { routingPreset: 'protect-reviews' },
        }),
      ),
    ).toBe(0);
    const dryText = dry.out.join('\n');
    expect(dryText).toContain('account claude: 5-hour 18% used');
    expect(dryText).toContain('weekly 42% used');
    expect(dryText).toContain(`write ${join(home, ROUTING_PATCH_FILE)}`);
    expect(dryText).toContain('"builderLastResort": [');
    expect(dryText).toContain('"claude"');
    expect(dryText).toContain('config apply --file');
    expect(existsSync(join(home, ROUTING_PATCH_FILE))).toBe(false);
    expect(existsSync(join(home, 'events.jsonl'))).toBe(false);

    // 2. Apply writes the patch and runs real `crewmill config apply`, recording audit + operations file.
    const apply = makeHarness([step], runner, { home, env });
    expect(
      await runSetup(
        apply.deps,
        options({
          yes: true,
          answers: { routingPreset: 'protect-reviews' },
        }),
      ),
    ).toBe(0);
    const applyText = apply.out.join('\n');
    const previewIdx = applyText.indexOf('"builderLastResort"');
    const doneIdx = applyText.indexOf('  accounts: done');
    expect(previewIdx).toBeGreaterThan(-1);
    expect(doneIdx).toBeGreaterThan(previewIdx);

    const { config: defaults } = loadProjectSnapshot(productDir);
    const opsFile = operationsPath(home, defaults.product.repo);
    const overrides = readOperations(opsFile, join(home, 'events.jsonl'));
    const effective = effectiveProjectConfig(defaults, overrides);
    expect(routingSettings(effective.usage)).toMatchObject({
      preferred: ['claude'],
      reserved: {},
      builderLastResort: ['claude'],
    });
    // Audit event recorded by real `crewmill config apply`.
    const events = readFileSync(join(home, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events).toEqual([
      expect.objectContaining({
        by: 'collector:config',
        subject: 'ref:operating-settings',
        note: 'Configure routing from crewmill setup',
      }),
    ]);

    // 3. Re-running is idempotent: plans nothing and appends no second event.
    const rerun = makeHarness([step], runner, { home, env });
    expect(await runSetup(rerun.deps, options({ yes: true }))).toBe(0);
    expect(rerun.out).toContain('  changes: none');
    expect(
      readFileSync(join(home, 'events.jsonl'), 'utf8').trim().split('\n'),
    ).toHaveLength(1);
  });

  test('refuses unrouteable or codex-only selections (including devin) and leaves every role eligible on detected accounts', async () => {
    const productDir = projectFixture(testTempDir('setup-custom-product-'));
    const { config: defaults } = loadProjectSnapshot(productDir);
    // Include devin (no model route) and gemini (must be dropped by paseoAccountsFor); omit antigravity so eligibility checks only detected accounts.
    const runner = accountsRunner({
      paseoProviders: ['claude', 'codex', 'devin', 'gemini'],
    });
    const detectedAccounts = ['claude', 'codex', 'devin'];
    const now = new Date('2026-12-25T00:00:00Z');
    const step = createAccountsStep({ productDir, now: () => now });

    // Refuses codex-only reviewers and unrouteable devin selections in an answers-file `providers` object.
    const badSelections: {
      name: string;
      providers: Record<string, unknown>;
      message: RegExp;
    }[] = [
      {
        name: 'codex-only-reviewers',
        providers: {
          lead: 'claude',
          builders: ['claude', 'codex'],
          reviewers: ['codex'],
        },
        message: /non-codex account for G6 security reviews/,
      },
      {
        name: 'devin-only-reviewers',
        providers: {
          lead: 'claude',
          builders: ['claude', 'codex'],
          reviewers: ['devin'],
        },
        message: /reviewers must include a routeable account/,
      },
      {
        name: 'devin-lead',
        providers: {
          lead: 'devin',
          builders: ['claude', 'codex'],
          reviewers: ['claude'],
        },
        message: /lead must be a routeable account/,
      },
      {
        name: 'devin-only-builders',
        providers: {
          lead: 'claude',
          builders: ['devin'],
          reviewers: ['claude'],
        },
        message: /builders must include a routeable account/,
      },
    ];
    for (const bad of badSelections) {
      const badHome = testTempDir(`setup-bad-${bad.name}-`);
      const badEnv = {
        FACTORY_HOME: badHome,
        FACTORY_PRODUCT_DIR: productDir,
        PATH: process.env.PATH,
        HOME: badHome,
      };
      const badFile = makeHarness([step], runner, {
        home: badHome,
        env: badEnv,
      });
      expect(
        await runSetup(
          badFile.deps,
          options({
            yes: true,
            answers: { providers: bad.providers } as SetupOptions['answers'],
          }),
        ),
        bad.name,
      ).toBe(2);
      expect(badFile.err[0], bad.name).toMatch(bad.message);
      expect(existsSync(join(badHome, ROUTING_PATCH_FILE))).toBe(false);
    }

    // Refuses devin/codex interactively, accepts valid selections, and discloses unlisted accounts in preview.
    const interactiveHome = testTempDir('setup-int-codex-');
    const interactiveEnv = {
      FACTORY_HOME: interactiveHome,
      FACTORY_PRODUCT_DIR: productDir,
      PATH: process.env.PATH,
      HOME: interactiveHome,
    };
    const interactive = makeHarness([step], runner, {
      home: interactiveHome,
      env: interactiveEnv,
      interactive: true,
      confirm: true,
      typed: [
        'custom',
        'devin',
        'claude',
        'devin',
        'codex',
        'devin',
        'codex',
        'claude,codex',
      ],
    });
    expect(await runSetup(interactive.deps, options())).toBe(0);
    expect(interactive.err.join('\n')).toMatch(
      /lead must be a routeable account/,
    );
    expect(interactive.err.join('\n')).toMatch(
      /builders must include a routeable account/,
    );
    expect(interactive.err.join('\n')).toMatch(
      /reviewers must include a routeable account/,
    );
    expect(interactive.err).toContain(
      '  reviewers must include at least one non-codex account for G6 security reviews',
    );
    // Preview explicitly names unlisted account (devin) staying available to all roles, and never includes gemini.
    const interactiveOut = interactive.out.join('\n');
    expect(interactiveOut).toContain(
      'unlisted accounts remain available to all roles: devin',
    );
    expect(interactiveOut).not.toContain('"gemini"');

    // Verify every preset and custom answer leaves at least one DETECTED routeable account eligible for desk, G5, G6 and each builder seat.
    const cases: { name: string; answers: Record<string, unknown> }[] = [
      { name: 'balanced', answers: { routingPreset: 'balanced' } },
      {
        name: 'protect-reviews',
        answers: { routingPreset: 'protect-reviews' },
      },
      {
        name: 'dedicated-reviews',
        answers: { routingPreset: 'dedicated-reviews' },
      },
      {
        name: 'custom-yaml',
        answers: {
          providers: {
            lead: 'claude',
            builders: ['claude', 'codex'],
            reviewers: ['claude', 'codex'],
          },
        },
      },
    ];
    const allRoles = [
      defaults.task.desk,
      defaults.review.roles.g5.label,
      defaults.review.roles.g6.label,
      ...defaults.builderSeats.map((seat) => seat.role),
    ];
    for (const one of cases) {
      const home = testTempDir(`setup-elig-${one.name}-`);
      const env = {
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: productDir,
        PATH: process.env.PATH,
        HOME: home,
      };
      const h = makeHarness([step], runner, { home, env });
      expect(
        await runSetup(
          h.deps,
          options({
            yes: true,
            answers: one.answers as SetupOptions['answers'],
          }),
        ),
      ).toBe(0);
      const opsFile = operationsPath(home, defaults.product.repo);
      const overrides = readOperations(opsFile, join(home, 'events.jsonl'));
      const effective = effectiveProjectConfig(defaults, overrides);
      const routing = routingSettings(effective.usage);
      const routes = modelRoutes(effective);
      for (const role of allRoles) {
        const eligible = entriesOf(role, routes).filter((entry) => {
          const account = accountOf(entry.provider, entry.model);
          return (
            detectedAccounts.includes(account) &&
            accountExclusion(
              account,
              role,
              now,
              undefined,
              routing.reserved,
            ) === null
          );
        });
        expect(
          eligible.length,
          `${one.name}: role ${role} has no eligible detected account`,
        ).toBeGreaterThan(0);
      }
    }
  });

  test('does not route standalone accounts while standalone is left out of implementedRuntimes', async () => {
    const productDir = projectFixture(testTempDir('setup-no-standalone-'));
    const home = testTempDir('setup-no-standalone-home-');
    writeFileSync(join(home, '.claude.json'), '{}\n', { mode: 0o600 });
    const step = createAccountsStep({
      productDir,
      now: () => new Date('2026-12-25T00:00:00Z'),
      implementedRuntimes: ['paseo'],
    });
    const h = makeHarness(
      [step],
      accountsRunner({ claudeLoggedIn: true, codexLoggedIn: true }),
      {
        home,
        env: {
          FACTORY_HOME: home,
          FACTORY_PRODUCT_DIR: productDir,
          PATH: process.env.PATH,
          HOME: home,
        },
      },
    );
    expect(
      await runSetup(
        h.deps,
        options({
          dryRun: true,
          answers: { runtime: 'standalone', routingPreset: 'balanced' },
        }),
      ),
    ).toBe(0);
    expect(h.out.join('\n')).toContain('active runtime: none');
    expect(h.out.join('\n')).toContain('available accounts: none');
    expect(h.out.join('\n')).toContain('changes: none');
  });

  test('supports interactive custom preset follow-up questions and surfaces config apply authorization errors', async () => {
    const productDir = projectFixture(testTempDir('setup-auth-product-'));
    const home = testTempDir('setup-auth-home-');
    writeFileSync(
      installationSettingsPath(home),
      `${JSON.stringify({ version: 1, runtime: 'paseo' }, null, 2)}\n`,
      { mode: 0o600 },
    );
    const step = createAccountsStep({
      productDir,
      now: () => new Date('2026-12-25T00:00:00Z'),
    });
    const runner = accountsRunner({
      paseoProviders: ['claude', 'codex'],
    });

    const h = makeHarness([step], runner, {
      home,
      interactive: true,
      confirm: true,
      typed: ['custom', 'claude', 'codex', 'claude'],
      env: {
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: productDir,
        PASEO_AGENT_ID: 'deadbeef-0000-0000-0000-000000000000',
        FACTORY_AGENT_ROLE: 'platform-a',
      },
    });
    expect(await runSetup(h.deps, options())).toBe(1);
    expect(h.asked).toEqual([
      'routingPreset',
      'providers.lead',
      'providers.builders',
      'providers.reviewers',
    ]);
    // Surfaces the stdout error message from `crewmill config apply`.
    expect(h.err.join('\n')).toContain(
      'Use the owner shell or current lead session',
    );
  });
});
