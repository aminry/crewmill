import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { PRODUCT } from '../project.ts';
import { realRunner, type RunResult, type Runner } from '../runner.ts';
import { launchdPlistPath } from '../setup/changes.ts';
import {
  runDoctorSteps,
  runSetup,
  type EngineDeps,
  type SetupOptions,
} from '../setup/engine.ts';
import { loadSetupState, setupStatePath } from '../setup/state-file.ts';
import { checkoutPath } from '../checkout-place.ts';
import {
  registerInstallation,
  registryFile,
} from '../installation-registry.ts';
import {
  CHECKOUT_QUESTION,
  createInstallationStep,
} from '../setup/steps/installation.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
} from './project-fixture.ts';

const REPO = PRODUCT.repo;
const HEAD = 'a'.repeat(40);
const SCRIPTS_DIR = join(
  resolve(import.meta.dirname, '../../..'),
  'scripts',
  'factory',
);
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const notFound: RunResult = {
  code: 1,
  stdout: '',
  stderr: 'gh: Not Found (HTTP 404)',
};

interface World {
  root: string;
  home: string;
  userHome: string;
  scratch: string;
  product: string;
  beside: string;
  ran: string[][];
  loaded: Set<string>;
  out: string[];
  deps: EngineDeps;
}

/**
 * One Mac and one GitHub repository: GitHub answers the project step's reads
 * (the project file on the default branch, or an open onboarding pull request
 * while it is not there), `gh repo clone` makes a checkout with the
 * repository as its origin, and `install.sh` makes what it makes: the app,
 * the product checkout, the commands and the collect job.
 */
function world(
  options: {
    projectFile?: 'valid' | 'missing';
    /** The installation's product checkout: its origin, or absent. */
    productOrigin?: string;
    /** What a run of install.sh leaves out, as a run that stopped half way. */
    installerStops?: boolean;
    /** The factory setup runs from, when not this checkout: the npm package's copy. */
    factoryRoot?: string;
    answers?: Record<string, unknown>;
  } = {},
): World {
  const root = testTempDir('setup-installation-');
  const home = join(root, 'user', '.local', 'share', 'crewmill');
  const userHome = join(root, 'user');
  const scratch = join(userHome, '.cache', 'crewmill');
  const product = join(home, 'product');
  const beside = join(userHome, 'code');
  mkdirSync(home, { recursive: true });
  mkdirSync(beside, { recursive: true });
  const loaded = new Set<string>();
  const ran: string[][] = [];
  const out: string[] = [];
  const yaml = defaultProjectYaml();

  const makeCheckout = (path: string, origin: string) => {
    projectFixture(path);
    fixtureGit(
      path,
      'remote',
      'add',
      'origin',
      `https://github.com/${origin}.git`,
    );
  };
  if (options.productOrigin) makeCheckout(product, options.productOrigin);

  const gh = (args: string[]): RunResult => {
    const path = args[1] ?? '';
    if (args[0] === 'repo' && args[1] === 'clone') {
      makeCheckout(args[3]!, REPO);
      return ok();
    }
    if (path === `repos/${REPO}`)
      return ok(
        JSON.stringify({
          full_name: REPO,
          default_branch: 'main',
          private: true,
          permissions: { push: true, admin: true },
          owner: { type: 'Organization' },
        }),
      );
    if (path === `repos/${REPO}/branches/main`)
      return ok(JSON.stringify({ commit: { sha: HEAD } }));
    if (path === `repos/${REPO}/contents/.factory/project.yml?ref=${HEAD}`)
      return options.projectFile === 'missing'
        ? notFound
        : ok(
            JSON.stringify({
              type: 'file',
              sha: 'b'.repeat(40),
              encoding: 'base64',
              content: Buffer.from(yaml).toString('base64'),
            }),
          );
    if (path === `repos/${REPO}/contents/.factory?ref=${HEAD}`)
      return ok(JSON.stringify([{ name: 'project.yml', type: 'file' }]));
    if (path.startsWith(`repos/${REPO}/pulls?`))
      return ok(
        JSON.stringify([
          {
            number: 1,
            draft: false,
            head: { sha: 'c'.repeat(40), repo: { full_name: REPO } },
          },
        ]),
      );
    return notFound;
  };

  const install = (productRepo: string | undefined) => {
    if (productRepo && !existsSync(product)) makeCheckout(product, REPO);
    if (options.installerStops) return ok();
    mkdirSync(join(home, 'app', '.git'), { recursive: true });
    mkdirSync(join(userHome, '.local', 'bin'), { recursive: true });
    for (const name of ['crewmill', 'crewmill-task'])
      writeFileSync(join(userHome, '.local', 'bin', name), '#!/bin/sh\n');
    const label = 'io.github.crewmill.collect';
    mkdirSync(join(userHome, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(
      launchdPlistPath(userHome, label),
      `<plist><dict><key>Label</key><string>${label}</string></dict></plist>\n`,
    );
    loaded.add(label);
    return ok();
  };

  const run: Runner = (command, args, runOptions) => {
    ran.push([command, ...args]);
    if (command === 'git') return realRunner(command, args, runOptions);
    if (command === 'gh') return gh(args);
    if (command === 'launchctl' && args[0] === 'print')
      return loaded.has((args[1] ?? '').replace('gui/501/', ''))
        ? ok()
        : { code: 113, stdout: '', stderr: 'not loaded' };
    if (command === 'bash' && args[0]?.endsWith('/install.sh'))
      return install(undefined);
    // `/usr/bin/env -u <setting>... gh ...` clones as `gh` does.
    const unset = (rest: string[]): string[] =>
      rest[0] === '-u' ? unset(rest.slice(2)) : rest;
    if (command === '/usr/bin/env' && unset(args)[0] === 'gh')
      return gh(unset(args).slice(1));
    if (command === '/usr/bin/env' && args.includes('bash')) {
      const productRepo = args
        .find((arg) => arg.startsWith('FACTORY_PRODUCT_REPO='))
        ?.split('=')[1];
      return install(productRepo);
    }
    return { code: 1, stdout: '', stderr: `unexpected ${command}` };
  };

  const step = createInstallationStep({
    scriptsDir: SCRIPTS_DIR,
    beside,
    ...(options.factoryRoot ? { factoryRoot: options.factoryRoot } : {}),
    jobs: { checkout: product, scriptsDir: SCRIPTS_DIR },
  });
  return {
    root,
    home,
    userHome,
    scratch,
    product,
    beside,
    ran,
    loaded,
    out,
    deps: {
      steps: [step],
      home,
      userHome,
      uid: 501,
      caller: { kind: 'owner' },
      env: {
        HOME: userHome,
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: product,
        FACTORY_SCRATCH: scratch,
        // These tests model a Mac's launchd, on any host.
        FACTORY_SCHEDULER: 'launchd',
      },
      run,
      io: {
        out: (line) => out.push(line),
        err: (line) => out.push(`stderr: ${line}`),
        interactive: false,
        ask: async (question) => {
          throw new Error(`nothing typed for ${question.id}`);
        },
        confirm: async () => true,
        waitForPerson: async () => {},
        now: () => new Date('2026-12-25T06:00:00Z'),
      },
    },
  };
}

const setupOptions = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
  dryRun: false,
  yes: true,
  planJson: false,
  answers: { repo: REPO },
  ...overrides,
});

const commands = (w: World) =>
  w.ran.filter(([command, ...args]) =>
    command === 'gh'
      ? args[0] === 'repo'
      : !['git', 'launchctl'].includes(command!),
  );

describe('installation setup step', () => {
  test('a first install asks where the checkout goes, clones it there, runs install.sh with it, and a second run changes nothing', async () => {
    const w = world();
    const checkout = join(w.beside, 'chosen');
    expect(
      await runSetup(
        w.deps,
        setupOptions({
          answers: { repo: REPO, [CHECKOUT_QUESTION]: checkout },
        }),
      ),
    ).toBe(0);
    expect(commands(w)).toEqual([
      ['gh', 'repo', 'clone', `https://github.com/${REPO}.git`, checkout],
      [
        '/usr/bin/env',
        `FACTORY_PRODUCT_REPO=${checkout}`,
        'bash',
        join(SCRIPTS_DIR, 'install.sh'),
      ],
    ]);
    expect(existsSync(join(checkout, '.git'))).toBe(true);
    expect(w.out).toContainEqual(
      expect.stringMatching(
        new RegExp(`installation default: ${w.home} serves ${REPO}`),
      ),
    );

    // Made: a second run plans nothing and runs nothing.
    w.ran.length = 0;
    expect(await runSetup(w.deps, setupOptions())).toBe(0);
    expect(commands(w)).toEqual([]);
  });

  test('the suggestion is beside the factory checkout, and an answer given at the prompt plans the clone in the same run', async () => {
    const w = world();
    const asked: { id: string; suggestion?: unknown; reason?: string }[] = [];
    w.deps.io.interactive = true;
    w.deps.io.ask = async (question) => {
      asked.push(question);
      return '';
    };
    expect(await runSetup(w.deps, setupOptions({ yes: false }))).toBe(0);
    const suggested = join(w.beside, REPO.split('/')[1]!);
    expect(commands(w)[0]).toEqual([
      'gh',
      'repo',
      'clone',
      `https://github.com/${REPO}.git`,
      suggested,
    ]);
    expect(asked).toMatchObject([
      {
        id: CHECKOUT_QUESTION,
        suggestion: suggested,
        reason: 'beside this checkout of the factory; it is cloned there',
      },
    ]);
    // The answer is kept, so a later run from another shell finds the checkout.
    expect(loadSetupState(w.home).answers[CHECKOUT_QUESTION]).toBe(suggested);
  });

  test('an existing checkout of the repository is used as it is, without a clone', async () => {
    const w = world();
    const checkout = join(w.beside, 'mine');
    projectFixture(checkout);
    fixtureGit(
      checkout,
      'remote',
      'add',
      'origin',
      `git@github.com:${REPO}.git`,
    );
    expect(
      await runSetup(
        w.deps,
        setupOptions({
          answers: { repo: REPO, [CHECKOUT_QUESTION]: checkout },
        }),
      ),
    ).toBe(0);
    expect(commands(w)).toEqual([
      [
        '/usr/bin/env',
        `FACTORY_PRODUCT_REPO=${checkout}`,
        'bash',
        join(SCRIPTS_DIR, 'install.sh'),
      ],
    ]);
  });

  test.each([
    [
      'inside the scratch root',
      (w: World) => join(w.scratch, 'onboard', 'x'),
      'factory scratch root',
    ],
    [
      'above the scratch root',
      (w: World) => join(w.userHome, '.cache'),
      'factory scratch root',
    ],
    [
      'inside the installation home',
      (w: World) => join(w.home, 'checkout'),
      'installation home',
    ],
    ['the home folder', (w: World) => w.userHome, 'factory scratch root'],
    ['a relative path', () => 'code/widgets', 'absolute path'],
  ])('a checkout %s is refused', async (_name, path, reason) => {
    const w = world();
    expect(
      await runSetup(
        w.deps,
        setupOptions({ answers: { repo: REPO, [CHECKOUT_QUESTION]: path(w) } }),
      ),
    ).not.toBe(0);
    expect(w.out.join('\n')).toContain(reason);
    expect(commands(w)).toEqual([]);
  });

  test('a link into the scratch root, or a path with a control character, is refused too', async () => {
    const w = world();
    mkdirSync(w.scratch, { recursive: true });
    const link = join(w.beside, 'scratch-link');
    symlinkSync(w.scratch, link);
    for (const path of [join(link, 'widgets'), join(w.beside, 'a\nb')]) {
      w.out.length = 0;
      expect(
        await runSetup(
          w.deps,
          setupOptions({ answers: { repo: REPO, [CHECKOUT_QUESTION]: path } }),
        ),
      ).toBe(2);
      expect(w.out.join('\n')).toMatch(
        /factory scratch root|control character/,
      );
    }
    expect(commands(w)).toEqual([]);
  });

  test('a checkout of another repository at the answer stops the step', async () => {
    const w = world();
    const checkout = join(w.beside, 'other');
    projectFixture(checkout);
    fixtureGit(
      checkout,
      'remote',
      'add',
      'origin',
      'https://github.com/acme/other.git',
    );
    expect(
      await runSetup(
        w.deps,
        setupOptions({
          answers: { repo: REPO, [CHECKOUT_QUESTION]: checkout },
        }),
      ),
    ).toBe(1);
    expect(w.out).toContainEqual(
      expect.stringContaining(
        `${checkout} is already a checkout of acme/other, not ${REPO}`,
      ),
    );
    expect(commands(w)).toEqual([]);
  });

  test('a worktree whose main checkout is in the scratch root stops the step, since install.sh would keep that one', async () => {
    const w = world();
    const main = join(w.scratch, 'onboard', 'widgets');
    projectFixture(main);
    fixtureGit(
      main,
      'remote',
      'add',
      'origin',
      `https://github.com/${REPO}.git`,
    );
    const worktree = join(w.beside, 'widgets-wt');
    fixtureGit(main, 'worktree', 'add', '-q', '--detach', worktree);
    expect(
      await runSetup(
        w.deps,
        setupOptions({
          answers: { repo: REPO, [CHECKOUT_QUESTION]: worktree },
        }),
      ),
    ).toBe(1);
    const output = w.out.join('\n');
    expect(output).toContain(`${worktree} is a worktree of`);
    expect(output).toContain('factory scratch root');
    expect(commands(w)).toEqual([]);
  });

  test('a checkout in another installation’s home, or a worktree of one there, stops the step', async () => {
    const w = world();
    const other = join(w.root, 'other-home');
    mkdirSync(other, { recursive: true });
    registerInstallation('other', other, w.userHome);
    const main = join(other, 'widgets');
    projectFixture(main);
    fixtureGit(
      main,
      'remote',
      'add',
      'origin',
      `https://github.com/${REPO}.git`,
    );
    const worktree = join(w.beside, 'widgets-wt');
    fixtureGit(main, 'worktree', 'add', '-q', '--detach', worktree);
    for (const answer of [join(other, 'fresh'), worktree]) {
      w.out.length = 0;
      expect(
        await runSetup(
          w.deps,
          setupOptions({
            answers: { repo: REPO, [CHECKOUT_QUESTION]: answer },
          }),
        ),
      ).not.toBe(0);
      expect(w.out.join('\n')).toContain(`installation home ${other}`);
    }
    expect(commands(w)).toEqual([]);
  });

  test('an installations registry that cannot be read stops the step before anything is made', async () => {
    const w = world();
    mkdirSync(dirname(registryFile(w.userHome)), { recursive: true });
    writeFileSync(registryFile(w.userHome), '{ not json');
    expect(
      await runSetup(
        w.deps,
        setupOptions({
          answers: {
            repo: REPO,
            [CHECKOUT_QUESTION]: join(w.beside, 'widgets'),
          },
        }),
      ),
    ).toBe(1);
    expect(w.out.join('\n')).toContain(
      'the installations of this Mac cannot be read',
    );
    expect(commands(w)).toEqual([]);
  });

  test('the clone and the installer run without the settings that point git at another repository', async () => {
    const w = world();
    Object.assign(w.deps.env, {
      GIT_DIR: join(w.scratch, 'other/.git'),
      GIT_CONFIG_COUNT: '1',
      GIT_SSH_COMMAND: 'ssh -i key',
    });
    const checkout = join(w.beside, 'widgets');
    expect(
      await runSetup(
        w.deps,
        setupOptions({
          answers: { repo: REPO, [CHECKOUT_QUESTION]: checkout },
        }),
      ),
    ).toBe(0);
    const unset = ['-u', 'GIT_CONFIG_COUNT', '-u', 'GIT_DIR'];
    expect(commands(w)).toEqual([
      [
        '/usr/bin/env',
        ...unset,
        'gh',
        'repo',
        'clone',
        `https://github.com/${REPO}.git`,
        checkout,
      ],
      [
        '/usr/bin/env',
        ...unset,
        `FACTORY_PRODUCT_REPO=${checkout}`,
        'bash',
        join(SCRIPTS_DIR, 'install.sh'),
      ],
    ]);
  });

  test('until the project file is on the default branch it asks nothing, runs nothing and names the pull request to merge', async () => {
    const w = world({ projectFile: 'missing' });
    expect(await runSetup(w.deps, setupOptions())).toBe(1);
    expect(w.out).toContainEqual(
      expect.stringContaining(
        `installation: not made, since .factory/project.yml is not on main yet: merge https://github.com/${REPO}/pull/1`,
      ),
    );
    expect(commands(w)).toEqual([]);
  });

  test('an installation that serves another repository names the two ways on', async () => {
    const w = world({ productOrigin: 'acme/other' });
    expect(await runDoctorSteps(w.deps)).toBe(1);
    const text = w.out.join('\n');
    expect(text).toContain(
      `installation default serves acme/other, not ${REPO}`,
    );
    expect(text).toContain(`crewmill onboard ${REPO} --join default`);
    expect(text).toContain(
      `FACTORY_INSTALLATION=<name> scripts/setup.sh ${REPO}`,
    );
  });

  test('from the npm package, the way to an installation of its own names the package command and no registry name', async () => {
    const packaged = testTempDir('setup-installation-package-');
    const w = world({ productOrigin: 'acme/other', factoryRoot: packaged });
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join('\n')).toContain(
      `run the package's crewmill setup ${REPO} again, the way this run was started, with FACTORY_INSTALLATION=<name>`,
    );
    expect(w.out.join('\n')).not.toContain('npx');
  });

  test('an installation that stopped half way is finished with install.sh from its product checkout', async () => {
    const w = world({ productOrigin: REPO });
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out).toContainEqual(
      expect.stringContaining(
        'collect job io.github.crewmill.collect: not loaded',
      ),
    );
    expect(await runSetup(w.deps, setupOptions({ answers: {} }))).toBe(0);
    expect(commands(w)).toEqual([['bash', join(SCRIPTS_DIR, 'install.sh')]]);
    expect(w.loaded.has('io.github.crewmill.collect')).toBe(true);
  });

  test('an install.sh that leaves the collect job out fails verify', async () => {
    const w = world({ productOrigin: REPO, installerStops: true });
    expect(await runSetup(w.deps, setupOptions({ answers: {} }))).toBe(1);
    expect(w.out).toContainEqual(
      expect.stringContaining('collect job io.github.crewmill.collect'),
    );
  });
});

describe('checkoutPath', () => {
  test('expands ~/ and takes only absolute paths', () => {
    expect(checkoutPath('~/code/widgets', '/srv/me')).toBe(
      '/srv/me/code/widgets',
    );
    expect(checkoutPath(' /srv/widgets/ ', '/srv/me')).toBe('/srv/widgets');
    expect(checkoutPath('widgets', '/srv/me')).toBeNull();
    expect(checkoutPath('', '/srv/me')).toBeNull();
    expect(checkoutPath(true, '/srv/me')).toBeNull();
  });
});

test('the state file keeps no checkout for a refused answer', async () => {
  const w = world();
  await runSetup(
    w.deps,
    setupOptions({
      answers: { repo: REPO, [CHECKOUT_QUESTION]: join(w.scratch, 'x') },
    }),
  );
  expect(
    existsSync(setupStatePath(w.home))
      ? loadSetupState(w.home).answers[CHECKOUT_QUESTION]
      : undefined,
  ).toBeUndefined();
});
