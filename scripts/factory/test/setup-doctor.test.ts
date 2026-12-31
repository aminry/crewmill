import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { checkProductCheckout } from '../checkout-doctor.ts';
import { runDoctor } from '../doctor.ts';
import { factoryPaths } from '../log.ts';
import type { LoadedOwnerKeys } from '../passkey.ts';
import { FACTORY, PRODUCT } from '../project.ts';
import type { Runner } from '../runner.ts';
import { checkRunnerExposure } from '../runner-exposure.ts';
import { LockBusyError, withAsyncLock } from '../lock.ts';
import { eventProblem } from '../schema.ts';
import { rosterPath } from '../seat-state.ts';
import { doctorCommand, realEngineDeps } from '../setup/cli.ts';
import {
  SETUP_LOCK,
  runAutoRepairs,
  runDoctorSteps,
  type EngineDeps,
} from '../setup/engine.ts';
import { loadSetupState } from '../setup/state-file.ts';
import type { SetupStep } from '../setup/step.ts';
import { createGithubSettingsStep } from '../setup/steps/github-settings.ts';
import { createFirstWorkStep } from '../setup/steps/first-work.ts';
import { createInstallationStep } from '../setup/steps/installation.ts';
import { createJobsStep } from '../setup/steps/jobs.ts';
import { createLeadStep } from '../setup/steps/lead.ts';
import { createMergeQueueStep } from '../setup/steps/merge-queue.ts';
import { createProjectFileStep } from '../setup/steps/project-file.ts';
import { createProjectStep } from '../setup/steps/project.ts';
import { createStateStep } from '../setup/steps/state.ts';
import { createVerifyStep } from '../setup/steps/verify.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';
import { folder, scripts, stub } from './product-pin-fixture.ts';
import { expectPlanSchema } from './setup-plan-schema.ts';

afterEach(() => vi.unstubAllEnvs());

const KEY_FINGERPRINT = 'ab'.repeat(32);
const keys = (): LoadedOwnerKeys => ({
  fetched: false,
  keys: [
    {
      device: 'phone',
      fingerprint: KEY_FINGERPRINT,
      credential_id: 'credential-0123456789',
      public_key: '',
    },
  ],
});

/** GitHub's answers for the runner exposure of a public repository. */
function exposureRunner(
  calls: string[][],
  policy = 'all_external_contributors',
): Runner {
  return (command, args) => {
    calls.push([command, ...args]);
    const path = args[1] ?? '';
    const stdout = path.endsWith('/actions/runners?per_page=1')
      ? '{"total_count":0}'
      : path.endsWith('/fork-pr-contributor-approval')
        ? JSON.stringify({ approval_policy: policy })
        : '{"private":false}';
    return { code: 0, stdout, stderr: '' };
  };
}

/** Every file under a folder with its mode and content. */
function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const mode = statSync(path).mode.toString(8);
      if (entry.isDirectory()) {
        files[`${path}/`] = mode;
        walk(path);
      } else files[path] = `${mode} ${readFileSync(path, 'base64')}`;
    }
  };
  walk(root);
  return files;
}

function world(compare = 'identical') {
  const root = folder();
  const checkout = projectFixture(join(root, 'product'));
  fixtureGit(
    checkout,
    'remote',
    'add',
    'origin',
    'https://github.com/acme/widgets.git',
  );
  const bin = join(root, 'bin');
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  stub(
    bin,
    'gh',
    `if [ "$6" = .default_branch ]; then echo main; else echo '${compare}'; fi`,
  );
  const home = testTempDir('setup-doctor-home-');
  writeFileSync(join(home, 'events.jsonl'), '', { mode: 0o600 });
  return { root, checkout, home };
}

function doctorDeps(
  steps: readonly SetupStep[],
  home: string,
  run: Runner,
): { deps: EngineDeps; out: string[] } {
  const out: string[] = [];
  return {
    out,
    deps: {
      caller: { kind: 'owner' },
      steps,
      home,
      userHome: home,
      uid: 501,
      // These tests model a Mac's launchd, on any host.
      env: { ...process.env, FACTORY_HOME: home, FACTORY_SCHEDULER: 'launchd' },
      run,
      io: {
        out: (line) => out.push(line),
        err: (line) => out.push(`stderr: ${line}`),
        interactive: false,
        ask: async () => {
          throw new Error('doctor asks nothing');
        },
        confirm: async () => {
          throw new Error('doctor confirms nothing');
        },
        waitForPerson: async () => {
          throw new Error('doctor waits for nobody');
        },
        now: () => new Date('2026-12-24T23:00:00Z'),
      },
    },
  };
}

test('doctor identifies the missing private handover directory and explicit repair', async () => {
  const { checkout, home } = world();
  writeFileSync(
    join(home, 'seat-state.json'),
    JSON.stringify({ version: 1, decisions: [] }),
  );
  const { deps, out } = doctorDeps(
    [createStateStep({ loadKeys: keys, checkout })],
    home,
    exposureRunner([]),
  );
  expect(await runDoctorSteps(deps)).toBe(1);
  expect(out.join(' ')).toContain(
    join(home, 'handover') +
      ': private handover folder missing: check the backup first, then if no private handovers existed run crewmill seat init --repair-handover',
  );
});

test('doctor still reports the project home when the holds directory is unreadable', async () => {
  const { checkout, home } = world();
  writeFileSync(join(home, 'recycle-held-workspaces'), 'invalid');
  const { deps, out } = doctorDeps(
    [createStateStep({ loadKeys: keys, checkout })],
    home,
    exposureRunner([]),
  );
  expect(await runDoctorSteps(deps)).toBe(0);
  expect(out.join('\n')).toContain('unreadable workspace holds directory');
  expect(out.join('\n')).toContain('project home ' + home);
});

test('doctor names a finished workspace held by recycle without failing setup', async () => {
  const { checkout, home } = world();
  const dir = join(home, 'recycle-held-workspaces');
  mkdirSync(dir);
  mkdirSync(join(dir, 'bad-entry'));
  writeFileSync(
    join(dir, 'ws-123456789abc'),
    checkout + '\nRecycle held workspace ws-123456789abc: git push failed',
  );
  const { deps, out } = doctorDeps(
    [createStateStep({ loadKeys: keys, checkout })],
    home,
    exposureRunner([]),
  );
  expect(await runDoctorSteps(deps)).toBe(0);
  expect(out.join('\n')).toContain('ws-123456789abc: git push failed');
  expect(out.join('\n')).toContain('unreadable workspace hold bad-entry');
  expect(out.join('\n')).toContain('project home ' + home);
});

test('doctor skips the identity warning when a public project sets it', async () => {
  const { checkout, home } = world();
  vi.doMock('../project.ts', async (load) => ({
    ...(await load<typeof import('../project.ts')>()),
    COMMIT_IDENTITY: { name: 'Seat', email: 'seat@users.noreply.github.com' },
  }));
  try {
    const { deps, out } = doctorDeps(
      [createStateStep({ loadKeys: keys, checkout })],
      home,
      exposureRunner([]),
    );
    expect(await runDoctorSteps(deps)).toBe(0);
    const report = out.join('\n');
    expect(report).toContain('runner exposure ' + PRODUCT.repo + ': public');
    expect(report).not.toContain('commitIdentity');
  } finally {
    vi.doUnmock('../project.ts');
  }
});

test("reports everything the doctor reported before steps, plus the state step's verify result, and changes nothing", async () => {
  const { checkout, home } = world();
  const step = createStateStep({ loadKeys: keys, checkout });
  const calls: string[][] = [];
  const { deps, out } = doctorDeps([step], home, exposureRunner(calls));
  const before = snapshot(home);
  const status = git(checkout);

  expect(await runDoctorSteps(deps)).toBe(0);

  // What `crewmill doctor` printed before setup had steps, in its order.
  const paths = factoryPaths({ FACTORY_HOME: home });
  const today = [
    ...checkProductCheckout(checkout).lines,
    ...runDoctor({ paths, loadKeys: keys }).lines,
    ...checkRunnerExposure(exposureRunner([]), [FACTORY.repo, PRODUCT.repo])
      .lines,
  ];
  expect(today).toEqual([
    expect.stringContaining('product checkout: owns its Git directory'),
    expect.stringContaining("is on GitHub's acme/widgets:main"),
    'owner-keys (origin/main, cached): 1 registered',
    `  - phone  ABAB-ABAB-ABAB-ABAB  (${KEY_FINGERPRINT})  cred:credential-0`,
    'events.jsonl: 0 lines folded, 0 malformed, 0 ignored',
    'unverified owner resolves: 0',
    ...[
      ...new Set(
        [FACTORY.repo, PRODUCT.repo].map((repo) => repo.toLowerCase()),
      ),
    ].map((repo) =>
      expect.stringMatching(
        new RegExp(
          `^runner exposure ${repo}: public, no self-hosted runner`,
          'i',
        ),
      ),
    ),
  ]);
  expect(out).toEqual([
    `state: ${step.title}`,
    '  detected:',
    `    project home ${home}: present`,
    `    event log ${join(home, 'events.jsonl')}: present`,
    `    product checkout ${checkout}: present`,
    '  verify:',
    ...today.flatMap((line) =>
      line
        .toLowerCase()
        .startsWith('runner exposure ' + PRODUCT.repo.toLowerCase() + ':')
        ? [
            `    commit identity ${PRODUCT.repo}: WARNING public repository without commitIdentity set`,
            `    ${line}`,
          ]
        : [`    ${line}`],
    ),
    '  state: ok',
    'doctor: ok (1 step)',
  ]);
  expect(snapshot(home)).toEqual(before);
  expect(git(checkout)).toEqual(status);
  expect(
    calls.every(
      ([command, ...args]) =>
        command === 'gh' && args[0] === 'api' && args.length === 2,
    ),
  ).toBe(true);
});

test('fails on each check that fails, names its step, and still runs the rest', async () => {
  const { checkout, home } = world('diverged');
  const broken: SetupStep = {
    ...createStateStep({ loadKeys: keys, checkout }),
    id: 'broken',
    title: 'a step whose detect throws',
    detect: async () => {
      throw new Error('cannot read the thing');
    },
  };
  const calls: string[][] = [];
  const { deps, out } = doctorDeps(
    [broken, createStateStep({ loadKeys: keys, checkout })],
    home,
    exposureRunner(calls, 'first_time_contributors'),
  );
  expect(await runDoctorSteps(deps)).toBe(1);
  expect(out.slice(0, 4)).toEqual([
    'broken: a step whose detect throws',
    '  verify:',
    'stderr: broken detect: cannot read the thing',
    '    FAILED broken detect',
  ]);
  // Its verify still ran: a broken detect hides no other finding.
  expect(out).toContain(
    '  broken: FAILED (broken detect, product checkout, runner exposure)',
  );
  expect(out).toContainEqual(
    expect.stringMatching(
      /^ {4}product ref: ERROR .* is not on GitHub's acme\/widgets:main/,
    ),
  );
  expect(out).toContain('    FAILED product checkout');
  expect(out).toContain('    FAILED runner exposure');
  expect(out).toContain('  state: FAILED (product checkout, runner exposure)');
  expect(out.at(-1)).toBe('doctor: FAILED in broken, state');
});

test('a doctor step may not change anything, nor write to GitHub', async () => {
  const home = testTempDir('setup-doctor-writes-');
  const sneaky: SetupStep = {
    id: 'sneaky',
    title: 'a step that writes in verify',
    detect: async (context) => {
      context.run('gh', [
        'api',
        '--method',
        'POST',
        'repos/acme/widgets/labels',
      ]);
      return { facts: null, lines: [] };
    },
    questions: () => [],
    plan: () => [],
    apply: async (changes) => ({ changes }),
    verify: async (context) => {
      await context.perform({
        kind: 'command',
        summary: 'touch',
        command: 'touch',
        args: ['x'],
      });
      return [];
    },
  };
  const calls: string[][] = [];
  const { deps, out } = doctorDeps(
    [
      sneaky,
      {
        ...sneaky,
        id: 'sneakier',
        detect: async () => ({ facts: null, lines: [] }),
      },
    ],
    home,
    exposureRunner(calls),
  );
  expect(await runDoctorSteps(deps)).toBe(1);
  expect(out).toContainEqual(
    expect.stringContaining(
      'sneaky detect is read-only: refused gh api --method POST',
    ),
  );
  expect(out).toContainEqual(
    expect.stringContaining(
      'sneakier verify changes nothing: refused the command change "touch"',
    ),
  );
  expect(calls).toEqual([]);
});

test('doctor resolves the seated lead from the project roster', async () => {
  const home = testTempDir('doctor-caller-');
  const { deps } = doctorDeps([], home, exposureRunner([]));
  vi.stubEnv('FACTORY_HOME', home);
  vi.stubEnv('PASEO_AGENT_ID', undefined);
  vi.stubEnv('CREWMILL_SESSION_ID', undefined);
  vi.stubEnv('FACTORY_AGENT_ROLE', undefined);
  const caller = async () => (await realEngineDeps(deps.io, true)).caller;
  expect((await caller()).kind).toBe('owner');
  const session = '12345678-1234-4234-8234-123456789012';
  vi.stubEnv('PASEO_AGENT_ID', session);
  vi.stubEnv('FACTORY_AGENT_ROLE', 'lead');
  expect((await caller()).kind).toBe('session');
  writeFileSync(
    rosterPath(home),
    [
      '# Factory roster',
      '',
      '## Roster',
      '<!-- roster:begin -->',
      '| Role or slot | Current agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${session} | test |`,
      '<!-- roster:end -->',
      '',
    ].join('\n'),
  );
  expect(await caller()).toEqual({ kind: 'lead', session });
  vi.stubEnv('FACTORY_AGENT_ROLE', 'builder');
  expect((await caller()).kind).toBe('session');
});

function repairWorld() {
  const home = testTempDir('doctor-repair-');
  const { deps, out } = doctorDeps([], home, exposureRunner([]));
  deps.env.FACTORY_INSTALLATION_HOME = home;
  deps.env.FACTORY_HOME = join(home, 'project');
  mkdirSync(deps.env.FACTORY_HOME);
  const access = ['lead-safe', 'owner-only'] as const;
  const done = new Set<string>();
  deps.steps = [
    {
      ...createStateStep(),
      detect: async () => ({ facts: {}, lines: [] }),
      verify: async () =>
        access.map((name) => ({
          name,
          ok: done.has(name),
          lines: [],
          repair: {
            access: name,
            preview: 'restore ' + name,
            apply: async () => {
              done.add(name);
              writeFileSync(join(home, name), 'done');
            },
          },
        })),
    },
  ];
  deps.io.interactive = true;
  return { deps, out, home, done, access };
}

test('doctor refuses unsafe contexts before confirmation', async () => {
  const { deps, out, home, done } = repairWorld();
  const confirm = vi.fn(async () => true);
  deps.io.confirm = confirm;
  const before = snapshot(home);
  expect(await doctorCommand(['--dry-run'], async () => deps)).toBe(1);
  expect(out.join(' ')).toContain('restore lead-safe');
  deps.io.interactive = false;
  expect(await runDoctorSteps(deps, { fix: true })).toBe(1);
  expect(out.join(' ')).toContain('terminal');
  deps.io.interactive = true;
  deps.home = '';
  expect(await runDoctorSteps(deps, { fix: true })).toBe(1);
  expect(snapshot(home)).toEqual(before);
  deps.home = home;
  deps.caller = { kind: 'session' };
  expect(await runDoctorSteps(deps, { fix: true })).toBe(1);
  expect(out.join(' ')).toContain('lead-safe repair refused');
  expect(out.join(' ')).toContain('owner-only repair refused');
  expect(confirm).not.toHaveBeenCalled();
  expect(done.size).toBe(0);
  expect(snapshot(home)).toEqual(before);
});

test('doctor respects setup lock and records no unsuccessful repair', async () => {
  const { deps, home, out } = repairWorld();
  deps.io.confirm = async () => true;
  await withAsyncLock(join(home, SETUP_LOCK), async () => {
    expect(await runDoctorSteps(deps, { fix: true })).toBe(1);
    expect(out.join(' ')).toContain('another setup');
  });
  const before = snapshot(home);
  const repair = vi.fn(async () => {
    throw new Error('target moved');
  });
  const step = deps.steps[0]!;
  deps.steps = [
    {
      ...step,
      verify: async (ctx) =>
        (await step.verify(ctx)).map((check) => ({
          ...check,
          repair: { ...check.repair!, apply: repair },
        })),
    },
  ];
  expect(await runDoctorSteps(deps, { fix: true })).toBe(1);
  expect(repair).toHaveBeenCalledTimes(2);
  expect(snapshot(home)).toEqual(before);
});

test('closed confirmation still verifies earlier repairs', async () => {
  const { deps, done, out } = repairWorld();
  deps.io.confirm = async () => {
    if (done.size) throw new Error('EOF');
    return true;
  };
  expect(await runDoctorSteps(deps, { fix: true })).toBe(1);
  expect([...done]).toEqual(['lead-safe']);
  expect(out.join(' ')).toContain('confirmation failed');
  expect(out.filter((line) => line.includes('detected:'))).toHaveLength(2);
});

test('doctor previews before approval, refuses owner repairs in sessions and logs applied changes', async () => {
  const { deps, out, done, home, access } = repairWorld();
  deps.io.confirm = async () => {
    expect(out.join(' ')).toContain('restore lead-safe');
    expect(out.join(' ')).toContain('restore owner-only');
    return true;
  };
  const before = snapshot(home);
  expect(await doctorCommand(['--fix', '--dry-run'], async () => deps)).toBe(1);
  expect(snapshot(home)).toEqual(before);
  expect(out.join(' ')).toContain('restore owner-only');
  out.length = 0;
  deps.caller = { kind: 'lead', session: 'test' };
  expect(await runDoctorSteps(deps, { fix: true })).toBe(1);
  expect([...done], out.join(' ')).toEqual(['lead-safe']);
  expect(out.join(' ')).toContain('refused');
  deps.caller = { kind: 'owner' };
  deps.io.confirm = async () => false;
  expect(await runDoctorSteps(deps, { fix: true })).toBe(1);
  expect(done.size).toBe(1);
  deps.io.confirm = async () => true;
  expect(await runDoctorSteps(deps, { fix: true })).toBe(0);
  expect(readdirSync(home)).not.toContain('events.jsonl');
  const events = readFileSync(factoryPaths(deps.env).log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(events).toHaveLength(2);
  events.forEach((event, index) => {
    expect(eventProblem(event)).toBeUndefined();
    expect(event).toMatchObject({
      by: 'collector:doctor',
      op: 'note',
      subject: 'ref:doctor',
      fields: {
        step: 'state',
        check: access[index],
        access: access[index],
        caller: index === 0 ? 'lead' : 'owner',
      },
    });
  });
});

test('crewmill doctor rejects unknown arguments', async () => {
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    expect(await doctorCommand(['--unknown'])).toBe(2);
    expect(err).toHaveBeenCalledWith(
      'usage: crewmill doctor [--fix] [--dry-run]\n',
    );
  } finally {
    err.mockRestore();
  }
});

function git(checkout: string) {
  return [
    fixtureGit(checkout, 'status', '--porcelain'),
    fixtureGit(checkout, 'for-each-ref'),
  ];
}

const STARTER = `version: 1
preset: solo
product:
  repo: acme/shop
  base: main
  queueChecks: [CI result]
landing:
  queue:
    engine: none
builderSeats:
  - role: platform
    slots: 2
`;

test('crewmill setup previews through the command line and changes nothing', () => {
  const home = testTempDir('setup-cli-home-');
  const bin = testTempDir('setup-cli-bin-');
  mkdirSync(join(home, 'app', '.git'), { recursive: true });
  const answers = join(home, 'setup.yml');
  writeFileSync(answers, 'mergeQueue: none\njobs: []\nlead.model: opus\n');
  const ghLog = join(bin, 'gh.log');
  stub(
    bin,
    'gh',
    `echo "$*" >> '${ghLog}'
case "$*" in
  "--version") echo 'gh version 2.88.1 (2026-03-12)' ;;
  "auth status") printf "github.com\\n  ✓ Logged in to github.com account tester (keyring)\\n  - Active account: true\\n  - Token scopes: 'read:org', 'repo', 'workflow'\\n" ;;
  *"repos/acme/shop/labels"*) echo '[]' ;;
  *"repos/acme/shop/rulesets"*) echo '[]' ;;
  *"repos/acme/shop/actions/variables"*) echo '{"total_count":0,"variables":[]}' ;;
  *"repos/acme/shop/branches/main/protection"*) echo 'HTTP 404: Not Found' >&2; exit 1 ;;
  *"repos/acme/shop/branches/main"*) echo '{"name":"main","commit":{"sha":"${'a'.repeat(40)}"}}' ;;
  *"repos/acme/shop/contents/.factory?"*) echo '[{"name":"project.yml","type":"file"}]' ;;
  *"repos/acme/shop/contents/.factory/project.yml"*) echo '{"type":"file","sha":"${'b'.repeat(40)}","encoding":"base64","content":"${Buffer.from(STARTER).toString('base64')}"}' ;;
  "issue list --repo acme/shop --label "*" --state open --limit 100 --json number,title,body,labels,state") echo '[]' ;;
  *"repos/acme/shop"*) echo '{"full_name":"acme/shop","default_branch":"main","owner":{"type":"Organization"},"visibility":"private","private":true,"permissions":{"admin":true,"push":true},"allow_squash_merge":true,"allow_merge_commit":false,"allow_rebase_merge":false}' ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac`,
  );
  stub(
    bin,
    'paseo',
    `case "$*" in
  "--version") echo '0.19.2' ;;
  "provider models claude --json") echo '[{"id":"claude-opus-5-6"}]' ;;
  "status --json") echo '{"pid":4242,"daemonVersion":"0.19.2","localDaemon":"running","providers":[{"provider":"claude","available":true,"error":null}]}' ;;
  "usage ls --refresh --json"|"usage ls --json") echo '[]' ;;
  "ls --json --background --global") echo '[]' ;;
  *) echo "unexpected paseo call: $*" >&2; exit 1 ;;
esac`,
  );
  stub(bin, 'claude', 'exit 1');
  stub(bin, 'codex', 'exit 1');
  stub(bin, 'gemini', 'exit 1');
  stub(bin, 'brew', 'echo "Homebrew 4.5.0"');
  stub(bin, 'pnpm', 'echo "10.22.0"');
  const runAs = (session: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        join(scripts, 'factory', 'factory.ts'),
        'setup',
        ...args,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          FACTORY_HOME: home,
          FACTORY_SCHEDULER: 'launchd',
          // The owner's shell, unless the run names a session.
          PASEO_AGENT_ID: '',
          CREWMILL_SESSION_ID: '',
          FACTORY_AGENT_ROLE: '',
          ...session,
        },
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
  const run = (...args: string[]) => runAs({}, ...args);
  const before = snapshot(home);
  const dryState = run(
    'acme/shop',
    '--dry-run',
    '--answers',
    answers,
    '--only',
    'state',
  );
  expect(dryState.stderr).toBe('');
  expect(dryState.status).toBe(0);
  expect(dryState.stdout.split('\n')).toEqual([
    'setup --dry-run: previews only, nothing is changed',
    `[1/1] state: ${createStateStep().title}`,
    '  detected:',
    `    project home ${home}: present`,
    `    event log ${join(home, 'events.jsonl')}: missing`,
    expect.stringMatching(/^ {4}product checkout \S+: present$/),
    '  changes: none',
    '',
  ]);
  const dry = run('acme/shop', '--dry-run', '--answers', answers);
  expect(dry.stderr).toBe('');
  expect(dry.status).toBe(0);
  const lines = dry.stdout.split('\n');
  expect(lines[0]).toBe('setup --dry-run: previews only, nothing is changed');
  expect(lines).toContainEqual(
    expect.stringMatching(/^\[1\/14\] prerequisites:/),
  );
  expect(lines).toContainEqual(expect.stringMatching(/^\[2\/14\] runtime:/));
  expect(lines).toContain('    no remote hosts configured');
  expect(lines).toContain(`[4/14] project: ${createProjectStep().title}`);
  expect(lines).toContain(
    '    repository acme/shop (as given): organization-owned, private',
  );
  expect(lines).toContain(
    `[5/14] project-file: ${createProjectFileStep().title}`,
  );
  // A repository that has its project file is left alone.
  expect(lines).toContain(
    '    project file: .factory/project.yml on main is valid (preset solo); left alone',
  );
  // The installation step reads the product checkout this run names; the
  // example project's origin is no GitHub repository, so it plans nothing.
  const installation = lines.indexOf(
    `[6/14] installation: ${createInstallationStep().title}`,
  );
  expect(installation).toBeGreaterThan(0);
  expect(lines.slice(installation + 1, installation + 8)).toEqual([
    '  detected:',
    `    installation: default (home ${home})`,
    `    app ${join(home, 'app')}: present`,
    expect.stringMatching(
      /^ {4}product checkout \S+: a checkout of a repository whose GitHub origin cannot be read$/,
    ),
    `    command ${join(home, '.local', 'bin', 'crewmill')}: missing`,
    '    collect job io.github.crewmill.collect: not loaded',
    '  changes: none',
  ]);
  expect(lines).toContainEqual(expect.stringMatching(/^\[7\/14\] accounts:/));
  expect(lines).toContain(
    `[8/14] github-settings: ${createGithubSettingsStep().title}`,
  );
  expect(lines).toContain(
    '    repository: acme/shop (default branch: main, admin: yes)',
  );
  expect(lines).toContainEqual(
    expect.stringContaining('GitHub POST repos/acme/shop/labels:'),
  );
  expect(lines).toContainEqual(
    expect.stringContaining('GitHub POST repos/acme/shop/rulesets:'),
  );
  expect(lines).toContain(
    `[9/14] merge-queue: ${createMergeQueueStep().title}`,
  );
  expect(lines).toContain('    engine in use: none, queue off');
  // The lead step previews its seat commands; the dry run starts nothing
  // (the stubbed paseo refuses `run` and `workspace create`).
  const lead = lines.indexOf(`[10/14] lead: ${createLeadStep().title}`);
  const firstWork = lines.indexOf(
    `[11/14] first-work: ${createFirstWorkStep().title}`,
  );
  expect(lead).toBeGreaterThan(0);
  expect(firstWork).toBeGreaterThan(lead);
  const cli = join(scripts, 'factory', 'factory.ts');
  const seat = `${process.execPath} --disable-warning=ExperimentalWarning --experimental-strip-types ${cli} seat`;
  expect(lines.slice(lead + 1, firstWork)).toEqual([
    '  detected:',
    `    project home: ${home}`,
    '    seat state: not initialized',
    `    Paseo project: ${PRODUCT.paseoProjectId} (product.paseoProjectId)`,
    '    lead: none seated',
    '    lead routes: antigravity-opus (antigravity/claude-opus-5-5, no account), opus (claude/claude-opus-5-6), astra (codex/gpt-6.2-astra, no account), neon (antigravity/gemini-4-neon, reserved for reviewer, security)',
    '  changes: 2',
    `    1. run ${seat} init: initialize the private seat state`,
    `       creates ${home}/seat-state.json and ${home}/handover/`,
    `    2. run ${seat} launch lead --model opus: start the lead session on claude/claude-opus-5-6 and seat it`,
    '       starts a paid session through the runtime, in a local workspace on the product checkout',
    `       labels: team and role=lead; writes the Lead row of ${home}/roster.md`,
    // From the owner's shell the digest is shown, with no --approve needed.
    expect.stringMatching(
      /^ {2}approval: this step starts a paid lead session and seats it; plan digest [0-9a-f]{16}$/,
    ),
  ]);
  // The first-work template names the example project's own labels: its
  // builder seats' role labels, its waves and its task label.
  const roles =
    'role:backend, role:frontend, role:platform, role:realtime, role:design';
  // The jobs step follows the lead: the task runner's first pass runs as it
  // is loaded.
  const jobs = lines.indexOf(`[12/14] jobs: ${createJobsStep().title}`);
  const state = lines.indexOf(`[13/14] state: ${createStateStep().title}`);
  expect(jobs).toBeGreaterThan(firstWork);
  expect(state).toBeGreaterThan(jobs);
  expect(lines.slice(jobs, state)).toContainEqual(
    expect.stringContaining('recycle/install.sh dry'),
  );
  expect(lines.slice(jobs, state)).toContainEqual(
    expect.stringContaining(join(home, 'Library', 'LaunchAgents')),
  );
  expect(lines.slice(firstWork + 1, jobs)).toEqual([
    '  detected:',
    '    repository: acme/shop',
    `    open task issues: none with a builder role label (${roles})`,
    '    file each task as one issue:',
    '      title: one outcome a builder can finish in one pull request',
    '      labels:',
    `        role:backend  the builder role that takes it (${roles})`,
    '        wave:factory  the wave it belongs to (wave:factory, wave:ci-v2, wave:alpha, wave:2b, wave:2a, or another)',
    '        type:task     marks it as a task',
    '        epic:<key>    the epic it belongs to (optional; create the label first)',
    '        size:S|M|L    its size; smaller tasks start first (optional; create the label first)',
    '      body:',
    '        ## Acceptance criteria',
    '        - what is true once it is done, one line each',
    '        Depends on: #<N>',
    '      the Depends on line is optional: the task starts once every issue it names closes as completed (name several as #12, #34)',
    "      gh issue create -R acme/shop --title '<title>' --label role:backend --label wave:factory --label type:task --body-file <file>",
    '  changes: none',
  ]);
  expect(lines.slice(state)).toEqual([
    `[13/14] state: ${createStateStep().title}`,
    '  detected:',
    `    project home ${home}: present`,
    `    event log ${join(home, 'events.jsonl')}: missing`,
    expect.stringMatching(/^ {4}product checkout \S+: present$/),
    '  changes: none',
    `[14/14] verify: ${createVerifyStep().title}`,
    '  detected:',
    '    task runner (io.github.crewmill.recycle): not installed',
    '  changes: none',
    '',
  ]);
  const plan = run('--plan', '--json');
  expect(plan.status).toBe(0);
  const parsedPlan = JSON.parse(plan.stdout) as {
    caller: string;
    steps: { id: string; questions: unknown[]; changes: unknown }[];
    answers: Record<string, unknown>;
  };
  expectPlanSchema(parsedPlan);
  expect(parsedPlan.caller).toBe('owner');
  expect(parsedPlan.steps.map((step) => step.id)).toEqual([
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
  const planned = (id: string) =>
    parsedPlan.steps.find((step) => step.id === id);
  expect(planned('project')).toMatchObject({ questions: [], changes: [] });
  expect(planned('project-file')).toMatchObject({
    questions: [],
    changes: [],
  });
  expect(planned('installation')).toMatchObject({
    questions: [],
    changes: [],
  });
  expect(planned('github-settings')).toMatchObject({ questions: [] });
  expect(planned('merge-queue')).toMatchObject({
    questions: [
      expect.objectContaining({ id: 'mergeQueue', suggestion: 'none' }),
    ],
  });
  expect(planned('jobs')).toMatchObject({
    questions: [expect.objectContaining({ id: 'jobs' })],
  });
  // With no answers file, the lead's route is an open question with the
  // runtime's one account as its suggestion, and no seat change is planned.
  expect(planned('lead')).toMatchObject({
    questions: [
      expect.objectContaining({
        id: 'lead.model',
        options: [
          {
            value: 'opus',
            label: 'claude/claude-opus-5-6 (account claude) - preset: opus',
          },
        ],
        suggestion: 'opus',
        open: true,
      }),
    ],
    changes: null,
  });
  expect(planned('first-work')).toMatchObject({ questions: [], changes: [] });
  expect(planned('state')).toMatchObject({ questions: [], changes: [] });
  // No task runner is installed in this world, so verify asks nothing.
  expect(planned('hosts')).toMatchObject({
    questions: [],
    changes: [],
    approval: null,
  });
  expect(planned('verify')).toMatchObject({ questions: [], changes: [] });
  expect(parsedPlan.answers).toEqual({});
  expect(run('--plan').status).toBe(2);
  const missing = run('--answers', join(home, 'nope.yml'));
  expect(missing.status).toBe(2);
  expect(missing.stderr).toContain('cannot read the answers file');
  expect(snapshot(home)).toEqual(before);

  // The seated lead's session: the plan names the approval steps, and an
  // apply of one without the owner's yes stops before any GitHub write.
  const leadId = '33333333-3333-4333-8333-333333333333';
  writeFileSync(
    join(home, 'roster.md'),
    [
      '## Roster',
      '<!-- roster:begin -->',
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${leadId} | Claude |`,
      '<!-- roster:end -->',
      '',
    ].join('\n'),
  );
  const leadSession = { PASEO_AGENT_ID: leadId, FACTORY_AGENT_ROLE: 'lead' };
  const leadPlan = runAs(
    leadSession,
    'acme/shop',
    '--plan',
    '--json',
    '--answers',
    answers,
  );
  expect(leadPlan.stderr).toBe('');
  expect(leadPlan.status).toBe(0);
  const parsedLeadPlan = JSON.parse(leadPlan.stdout) as {
    caller: string;
    steps: {
      id: string;
      approval: {
        reason: string;
        digest: string | null;
        required: boolean;
      } | null;
    }[];
  };
  expectPlanSchema(parsedLeadPlan);
  expect(parsedLeadPlan.caller).toBe('lead');
  const approvals = Object.fromEntries(
    parsedLeadPlan.steps.map((step) => [step.id, step.approval]),
  );
  expect(approvals).toMatchObject({
    prerequisites: null,
    project: null,
    'project-file': null,
    'github-settings': {
      reason: 'changes GitHub repository settings',
      required: true,
    },
    jobs: {
      reason: "installs or switches the installation's jobs",
      required: true,
    },
    lead: { reason: 'starts a paid lead session and seats it' },
    'first-work': null,
    state: null,
  });
  const digest = approvals['github-settings']!.digest!;
  expect(digest).toMatch(/^[0-9a-f]{16}$/);
  const writes = () =>
    readFileSync(ghLog, 'utf8')
      .split('\n')
      .filter((line) => line.includes('--method'));
  const refused = runAs(
    leadSession,
    'acme/shop',
    '--only',
    'github-settings',
    '--yes',
    '--answers',
    answers,
  );
  expect(refused.status).toBe(2);
  expect(refused.stdout).toContain(
    `  approval: this step changes GitHub repository settings; plan digest ${digest}`,
  );
  // Its plan creates the default branch ruleset, so only the owner's passkey
  // on the dashboard's setup page applies it from a session.
  expect(approvals['github-settings']).toMatchObject({
    passkey: 'writes a repository ruleset',
  });
  expect(refused.stderr).toContain(
    "step github-settings writes a repository ruleset, so from a session the owner's words do not make its changes",
  );
  expect(refused.stderr).not.toContain('--approve github-settings=');
  expect(writes()).toEqual([]);
  // With the owner's words too: refused, and nothing is recorded.
  const dashboardConfig = join(home, 'dashboard.json');
  writeFileSync(
    dashboardConfig,
    JSON.stringify({ tailnet_host: 'mac.example.ts.net' }),
  );
  const dashboard = { FACTORY_DASHBOARD_CONFIG: dashboardConfig };
  const leadYes = runAs(
    { ...leadSession, ...dashboard },
    'acme/shop',
    '--only',
    'github-settings',
    '--yes',
    '--answers',
    answers,
    '--approve',
    `github-settings=${digest}`,
    '--owner-words',
    'Yes, apply the GitHub settings.',
  );
  expect(leadYes.status).toBe(2);
  expect(leadYes.stdout).toContain(
    "    it writes a repository ruleset, so from a session only the owner makes these changes, with their passkey on the dashboard's setup page, https://mac.example.ts.net:8445/setup",
  );
  expect(leadYes.stderr.trim()).toBe(
    "setup: step github-settings writes a repository ruleset, so from a session the owner's words do not make its changes: the owner applies them with their passkey on the dashboard's setup page, https://mac.example.ts.net:8445/setup, or runs crewmill setup in their own shell; the --approve of github-settings was not recorded",
  );
  expect(writes()).toEqual([]);
  expect(loadSetupState(home).approvals).toEqual([]);
  // Another session's plan says so, and it may not record a yes.
  const builder = {
    PASEO_AGENT_ID: 'builder-1',
    FACTORY_AGENT_ROLE: 'platform-a',
  };
  const builderPlan = runAs(builder, '--plan', '--json', '--only', 'state');
  expect(JSON.parse(builderPlan.stdout).caller).toBe('session');
  const builderYes = runAs(
    builder,
    'acme/shop',
    '--only',
    'github-settings',
    '--yes',
    '--answers',
    answers,
    '--approve',
    `github-settings=${digest}`,
    '--owner-words',
    'yes',
  );
  expect(builderYes.status).toBe(2);
  expect(builderYes.stderr).toContain(
    "only the project's lead session records the owner's approval",
  );
  expect(writes()).toEqual([]);
});

test('doctor uses its scratch home and injected runner only after confirmation', async () => {
  const { checkout, home } = world();
  const paths = factoryPaths({ FACTORY_HOME: home });
  const { record } = await import('../state.ts');
  record(paths, () => ({
    by: 'collector:backlog',
    op: 'set',
    subject: 'issue:9',
    state: 'open',
    fields: { backlog: true, depends_on_unread: ['Depends on: 8'] },
  }));
  const reads = exposureRunner([]);
  const writes: string[][] = [];
  const run: Runner = (command, args, options) => {
    if (command === 'gh' && args[1]?.includes('/issues?state='))
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([
          { number: 9, state: 'open', created_at: '2020-01-01T00:00:00Z' },
        ]),
      };
    if (command === 'gh' && args[1]?.endsWith('/issues/9')) {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          number: 9,
          title: 'Work',
          body: 'Depends on: 8',
          state: 'open',
          labels: [{ name: PRODUCT.labels.task }],
        }),
      };
    }
    if (command === 'gh' && args.includes('PATCH')) {
      expect(options?.env?.FACTORY_HOME).toBe(home);
      writes.push(args);
      return { code: 0, stdout: '', stderr: '' };
    }
    return reads(command, args, options);
  };
  const { deps, out } = doctorDeps(
    [createStateStep({ checkout, loadKeys: keys })],
    home,
    run,
  );
  delete deps.env.FACTORY_HOME;
  deps.io.interactive = true;
  deps.io.confirm = async () => true;
  const before = snapshot(home);
  await runDoctorSteps(deps, { dryRun: true });
  expect(out.join(' ')).toContain('issue:9 dependency syntax');
  expect(writes).toEqual([]);
  expect(snapshot(home)).toEqual(before);
  await runDoctorSteps(deps, { fix: true });
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain('body=Depends on: #8');
  writeFileSync(paths.log, 'broken log\n');
  out.length = 0;
  await runDoctorSteps(deps, { fix: true });
  expect(out.join(' ')).not.toContain('issue:9 dependency syntax');
  expect(writes).toHaveLength(1);
});

test('doctor refuses writes during discovery and after a failed confirmed repair', async () => {
  const { deps } = repairWorld();
  const step = deps.steps[0]!;
  const run = vi.fn(exposureRunner([]));
  deps.run = run;
  let attempt: () => void = () => {
    throw new Error('missing runner');
  };
  const refused = vi.fn();
  deps.steps = [
    {
      ...step,
      verify: async (context) => {
        attempt = () => context.repairRunner!('gh', ['issue', 'edit', '9']);
        try {
          attempt();
        } catch (error) {
          refused(String(error));
        }
        return [
          {
            name: 'scope',
            ok: false,
            lines: [],
            repair: {
              access: 'lead-safe',
              preview: 'edit',
              apply: async () => {
                attempt();
                throw new Error('failed');
              },
            },
          },
        ];
      },
    },
  ];
  for (const mode of [{}, { dryRun: true }, { fix: true }]) {
    deps.io.confirm = async () => true;
    await runDoctorSteps(deps, mode);
    expect(attempt).toThrow('confirmed repair');
  }
  expect(refused).toHaveBeenCalledTimes(3);
  expect(run).toHaveBeenCalledOnce();
});

test('the watch pass reports lead-safe repairs dry and changes nothing', async () => {
  const { deps, home, done } = repairWorld();
  const before = snapshot(home);
  const report = await runAutoRepairs(deps, 'dry');
  expect(report).toEqual({
    repairs: [
      {
        step: 'state',
        check: 'lead-safe',
        preview: 'restore lead-safe',
        outcome: 'would',
      },
    ],
    unchecked: [],
    ownerOnly: [
      {
        step: 'state',
        check: 'owner-only',
        preview: 'restore owner-only',
        outcome: 'would',
      },
    ],
  });
  expect(done.size).toBe(0);
  expect(snapshot(home)).toEqual(before);
});

test('the watch pass applies only lead-safe repairs and logs each as the watch', async () => {
  const { deps, done } = repairWorld();
  const report = await runAutoRepairs(deps, 'on');
  expect([...done]).toEqual(['lead-safe']);
  expect(report.repairs).toEqual([
    expect.objectContaining({ check: 'lead-safe', outcome: 'applied' }),
  ]);
  expect(report.ownerOnly).toHaveLength(1);
  const events = readFileSync(factoryPaths(deps.env).log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(events).toHaveLength(1);
  expect(eventProblem(events[0])).toBeUndefined();
  expect(events[0]).toMatchObject({
    by: 'collector:doctor',
    subject: 'ref:doctor',
    fields: {
      step: 'state',
      check: 'lead-safe',
      access: 'lead-safe',
      caller: 'watch',
    },
  });
});

test('the seated lead running the pass is recorded as the lead', async () => {
  const { deps, done } = repairWorld();
  deps.caller = { kind: 'lead', session: 'lead-session' };
  expect((await runAutoRepairs(deps, 'on')).repairs).toEqual([
    expect.objectContaining({ check: 'lead-safe', outcome: 'applied' }),
  ]);
  expect([...done]).toEqual(['lead-safe']);
  const [event] = readFileSync(factoryPaths(deps.env).log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(event.fields.caller).toBe('lead');
});

test('a repair whose event record fails after it applied is a failure, not a deferral', async () => {
  const { deps, done } = repairWorld();
  // The event log cannot be appended to once the repair has made its change.
  mkdirSync(factoryPaths(deps.env).log);
  const report = await runAutoRepairs(deps, 'on');
  expect([...done]).toEqual(['lead-safe']);
  expect(report.repairs).toEqual([
    expect.objectContaining({
      check: 'lead-safe',
      outcome: 'failed',
      error: expect.stringContaining(
        'the repair was applied, but its event log record failed',
      ),
    }),
  ]);
});

test('the watch pass records no failed repair, refuses sessions and waits for a held lock', async () => {
  const { deps, home, done } = repairWorld();
  const step = deps.steps[0]!;
  deps.steps = [
    {
      ...step,
      verify: async (context) =>
        (await step.verify(context)).map((check) => ({
          ...check,
          repair: {
            ...check.repair!,
            apply: async () => {
              throw new Error('target moved');
            },
          },
        })),
    },
  ];
  const before = snapshot(home);
  const report = await runAutoRepairs(deps, 'on');
  expect(report.repairs).toEqual([
    expect.objectContaining({
      check: 'lead-safe',
      outcome: 'failed',
      error: 'Error: target moved',
    }),
  ]);
  expect(snapshot(home)).toEqual(before);
  deps.steps = [
    {
      ...step,
      verify: async (context) =>
        (await step.verify(context)).map((check) => ({
          ...check,
          repair: {
            ...check.repair!,
            apply: async () => {
              throw new LockBusyError('recycle.lock is busy');
            },
          },
        })),
    },
  ];
  expect((await runAutoRepairs(deps, 'on')).repairs).toEqual([
    expect.objectContaining({ check: 'lead-safe', outcome: 'deferred' }),
  ]);
  expect(snapshot(home)).toEqual(before);
  deps.steps = [step];
  await withAsyncLock(join(home, SETUP_LOCK), async () => {
    const held = await runAutoRepairs(deps, 'on');
    expect(held.busy).toBe(true);
    expect(held.repairs).toEqual([]);
  });
  expect(done.size).toBe(0);
  deps.caller = { kind: 'session', role: 'builder-a' };
  await expect(runAutoRepairs(deps, 'dry')).rejects.toThrow('watch job');
  expect(done.size).toBe(0);
  expect(snapshot(home)).toEqual(before);
});

test('the watch pass says when the event log replay kept the work items from being checked', async () => {
  const { checkout, home } = world();
  const { deps } = doctorDeps(
    [
      createStateStep({
        checkout,
        repairsOnly: true,
        loadKeys: () => ({
          keys: [],
          fetched: false,
          error: 'could not read origin/main:scripts/factory/owner-keys.json',
        }),
      }),
    ],
    home,
    () => {
      throw new Error('no reads expected');
    },
  );
  expect(await runAutoRepairs(deps, 'dry')).toEqual({
    repairs: [],
    unchecked: [
      'state/event log: the event log replay failed, so no work item was checked: owner-keys: ERROR (could not read origin/main:scripts/factory/owner-keys.json)',
    ],
    ownerOnly: [],
  });
});

test('the watch pass repairs a dependency line from the state step without its other checks', async () => {
  const { checkout, home } = world();
  const paths = factoryPaths({ FACTORY_HOME: home });
  const { record } = await import('../state.ts');
  record(paths, () => ({
    by: 'collector:backlog',
    op: 'set',
    subject: 'issue:9',
    state: 'open',
    fields: { backlog: true, depends_on_unread: ['Depends on: 8'] },
  }));
  const calls: string[][] = [];
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    if (command === 'gh' && args[1]?.endsWith('/issues/9'))
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          number: 9,
          title: 'Work',
          body: 'Depends on: 8',
          state: 'open',
          labels: [{ name: PRODUCT.labels.task }],
        }),
      };
    if (command === 'gh' && args.includes('PATCH'))
      return { code: 0, stdout: '', stderr: '' };
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const { deps } = doctorDeps(
    [createStateStep({ checkout, loadKeys: keys, repairsOnly: true })],
    home,
    run,
  );
  const before = snapshot(home);
  const dry = await runAutoRepairs(deps, 'dry');
  expect(dry.repairs).toEqual([
    expect.objectContaining({
      step: 'state',
      check: 'issue:9 dependency syntax',
      outcome: 'would',
    }),
  ]);
  expect(calls.filter((call) => call.includes('PATCH'))).toEqual([]);
  expect(snapshot(home)).toEqual(before);
  const on = await runAutoRepairs(deps, 'on');
  expect(on.repairs).toEqual([expect.objectContaining({ outcome: 'applied' })]);
  const writes = calls.filter((call) => call.includes('PATCH'));
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain('body=Depends on: #8');
  // No runner exposure or checkout reads: only the issue and its edit.
  expect(
    calls.every(
      (call) => call[0] === 'gh' && call.join(' ').includes('/issues/9'),
    ),
  ).toBe(true);
});

test('doctor names a large service and gives the owner a remedy during diagnosis', async () => {
  const { processReading } = await import('../host-readings.ts');
  const { hostMemory } = await import('../host-memory.ts');
  const { deps, out } = repairWorld();
  vi.mocked(processReading).mockReturnValueOnce(
    hostMemory(
      'darwin',
      (path) =>
        path.endsWith('top') ? '42 root 20G fseventsd' : 'used = 0.00M',
      64 * 1024 ** 3,
    ),
  );
  await doctorCommand(['--dry-run'], async () => deps);
  expect(out.join(' ')).toContain('fseventsd (42)');
  expect(out.join(' ')).toContain('restart');
});
