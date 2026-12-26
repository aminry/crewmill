// The setup plan for a Linux host, on any host: every step of `crewmill setup
// --plan --json` for an installation whose app and product checkout exist,
// with the system read as Linux and the jobs as systemd user units. The plan
// names the units each job's installer writes and how systemd loads them, and
// neither runs nor names anything of launchd's. Factory CI's `Setup plan on
// Linux` job runs the same plan on a real Ubuntu with a real systemd
// (scripts/ci/linux-setup-plan.ts).
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { macosMentions } from '../../ci/linux-setup-plan.ts';
import { realRunner, type Runner } from '../runner.ts';
import { runSetup } from '../setup/engine.ts';
import { SETUP_STEPS } from '../setup/steps.ts';
import { createPrerequisitesStep } from '../setup/steps/prerequisites.ts';
import type { SetupStep } from '../setup/step.ts';

const APP = resolve(import.meta.dirname, '../../..');
const REPOSITORY = JSON.stringify({
  full_name: 'acme/shop',
  default_branch: 'main',
  owner: { login: 'acme', type: 'Organization' },
  visibility: 'private',
  private: true,
  permissions: { admin: true, push: true },
  allow_squash_merge: true,
  allow_merge_commit: false,
  allow_rebase_merge: false,
});

/** GitHub's answers about acme/shop, whose project file is the example project's. */
const GITHUB: Record<string, string> = {
  'repos/acme/shop': REPOSITORY,
  'repos/acme/shop/branches/main': JSON.stringify({
    name: 'main',
    commit: { sha: 'a'.repeat(40) },
  }),
  'repos/acme/shop/contents/.factory': JSON.stringify([
    { name: 'project.yml', type: 'file' },
  ]),
  'repos/acme/shop/contents/.factory/project.yml': JSON.stringify({
    type: 'file',
    sha: 'b'.repeat(40),
    encoding: 'base64',
    content: readFileSync(
      join(APP, 'scripts/factory/example-project/.factory/project.yml'),
    ).toString('base64'),
  }),
};

/** A Linux host: systemd's user manager, the tools at their versions, GitHub's acme/shop. */
function linuxRunner(
  ran: { command: string; args: string[]; env?: NodeJS.ProcessEnv }[],
): Runner {
  return (command, args, options) => {
    ran.push({ command, args, ...(options?.env ? { env: options.env } : {}) });
    const answer = (stdout: string) => ({ code: 0, stdout, stderr: '' });
    if (command === 'git') return realRunner(command, args, options);
    if (command === 'systemctl' && args[0] === '--user' && args[1] === 'show')
      return answer(
        args[2] === '--property=Version'
          ? 'Version=255.4-1ubuntu8.15\n'
          : 'LoadState=not-found\nActiveState=inactive\nSubState=dead\n',
      );
    if (args.length === 1 && args[0] === '--version') {
      const versions: Record<string, string> = {
        node: 'v24.22.3',
        pnpm: '10.22.0',
        python3: 'Python 3.12.3',
        gh: 'gh version 2.88.1 (2026-03-12)',
      };
      if (versions[command]) return answer(`${versions[command]}\n`);
    }
    if (command === 'gh' && args.join(' ') === 'auth status')
      return answer(
        "github.com\n  ✓ Logged in to github.com account tester (keyring)\n  - Token scopes: 'read:org', 'repo', 'workflow'\n",
      );
    if (command === 'gh' && args[0] === 'api') {
      const path = args.at(-1) ?? '';
      const found = Object.entries(GITHUB).find(
        ([prefix]) => path === prefix || path.startsWith(`${prefix}?`),
      );
      if (found) return answer(found[1]);
    }
    return { code: 1, stdout: '', stderr: `${command}: not on this host` };
  };
}

test('the plan for a Linux host names systemd user units and no launchd property list', async () => {
  const root = testTempDir('setup-linux-plan-');
  const userHome = join(root, 'user');
  const home = join(userHome, '.local/share/crewmill');
  mkdirSync(home, { recursive: true });
  symlinkSync(APP, join(home, 'app'));
  const product = exampleProjectCheckout(join(home, 'product'));
  realRunner('git', [
    '-C',
    product,
    'remote',
    'add',
    'origin',
    'https://github.com/acme/shop.git',
  ]);
  const steps: SetupStep[] = SETUP_STEPS.map((step) =>
    step.id === 'prerequisites'
      ? (createPrerequisitesStep({
          platform: 'linux',
          nodeBinaryPath: null,
        }) as SetupStep)
      : step,
  );
  const ran: { command: string; args: string[]; env?: NodeJS.ProcessEnv }[] =
    [];
  const out: string[] = [];
  const err: string[] = [];
  const status = await runSetup(
    {
      steps,
      home,
      userHome,
      uid: 1000,
      // As a CI step or a job has it: no XDG_RUNTIME_DIR.
      env: {
        PATH: process.env.PATH,
        HOME: userHome,
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: product,
        FACTORY_SCHEDULER: 'systemd',
      },
      run: linuxRunner(ran),
      caller: { kind: 'owner' },
      io: {
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        interactive: false,
        ask: async () => {
          throw new Error('a plan asks nothing');
        },
        confirm: async () => false,
        waitForPerson: async () => {},
        now: () => new Date('2026-12-26T09:00:00Z'),
      },
    },
    {
      dryRun: false,
      yes: false,
      planJson: true,
      answers: { repo: 'acme/shop', jobs: ['dashboard', 'cost', 'backup'] },
    },
  );
  expect(err).toEqual([]);
  expect(status).toBe(0);
  const text = out.join('\n');
  const plan = JSON.parse(text) as {
    steps: {
      id: string;
      detected: { lines: string[] };
      changes: { summary: string; detail?: string[] }[] | null;
    }[];
  };
  const step = (id: string) => plan.steps.find((found) => found.id === id)!;

  // The system is Linux, its user manager found at /run/user/<uid>.
  expect(step('prerequisites').detected.lines).toContain(
    'Linux: systemd 255.4-1ubuntu8.15 (the jobs run as its user units)',
  );
  const version = ran.find(
    ({ command, args }) =>
      command === 'systemctl' && args[2] === '--property=Version',
  );
  expect(version?.env?.XDG_RUNTIME_DIR).toBe('/run/user/1000');

  // The installation's collect job, and every job the jobs step installs, as a
  // systemd user unit in the user's own unit folder.
  expect(
    step('installation').changes?.flatMap((change) => change.detail ?? []),
  ).toContain('job: collect, every 2 minutes (systemd)');
  const units = join(userHome, '.config/systemd/user');
  expect(step('jobs').detected.lines).toContain(
    `scheduler: systemd (${units})`,
  );
  const details = step('jobs').changes!.flatMap(
    (change) => change.detail ?? [],
  );
  for (const job of [
    'watch',
    'recycle',
    'reviews',
    'sweep',
    'workspace-sweep',
    'dashboard',
    'truth',
    'cost',
    'backup',
  ])
    expect(details.join('\n')).toContain(
      join(units, `io.github.crewmill.${job}.service`),
    );

  // Nothing of launchd's, run or named.
  expect(
    ran.filter(({ command }) =>
      ['launchctl', 'sw_vers', 'brew', 'security', 'getconf'].includes(command),
    ),
  ).toEqual([]);
  expect(macosMentions(text)).toEqual([]);
});

test('the Linux checks find each macOS-only name', () => {
  expect(
    macosMentions(
      [
        "[11/13] jobs: the installation's jobs (launchd or systemd)",
        'plist: ~/Library/LaunchAgents/io.github.crewmill.watch.plist',
        'load it with launchctl bootstrap gui/501',
        'macOS: sw_vers 15.2',
        'install: brew install gh',
        'unit file: ~/.config/systemd/user/io.github.crewmill.watch.service',
      ].join('\n'),
    ),
  ).toEqual([
    'a ~/Library path: plist: ~/Library/LaunchAgents/io.github.crewmill.watch.plist',
    'a property list: plist: ~/Library/LaunchAgents/io.github.crewmill.watch.plist',
    'launchd: plist: ~/Library/LaunchAgents/io.github.crewmill.watch.plist',
    'launchd: load it with launchctl bootstrap gui/501',
    'sw_vers: macOS: sw_vers 15.2',
    'Homebrew: install: brew install gh',
  ]);
});
