import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  readInstallations,
  registerInstallation,
} from '../installation-registry.ts';
import {
  idOf,
  offboardCommand,
  onboardCommand,
  type OnboardDeps,
} from '../onboard.ts';
import { install } from './product-pin-fixture.ts';

vi.setConfig({ testTimeout: 180_000 });

const DESK = '11111111-1111-4111-8111-111111111111';
const SHOP_DESK = '22222222-2222-4222-8222-222222222222';
const lead = (id: string) =>
  `<!-- roster -->\n| Role | Session | Model |\n| --- | --- | --- |\n| Lead | ${id} | x |\n`;

interface Call {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** Deps whose `gh` knows one repository, and whose commands are recorded and act on files like the real ones. */
function fake(home: string, env: NodeJS.ProcessEnv = {}, answer = true) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Call[] = [];
  const state: { settings: string; readable: boolean; origin: string | null } =
    {
      settings: 'file',
      readable: true,
      origin: 'acme/old',
    };
  const deps: OnboardDeps = {
    home,
    env,
    scripts: '/factory/scripts/factory',
    scratch: join(home, 'scratch'),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    run: (command, args) => {
      const wantsSettings = args.some((arg) => arg.includes('contents/'));
      return {
        code: state.readable ? 0 : 1,
        stdout: state.readable ? (wantsSettings ? state.settings : 'main') : '',
        stderr: '',
      };
    },
    inherit: (command, args, childEnv) => {
      calls.push({ command, args, env: childEnv });
      if (command === 'gh' && args[0] === 'repo')
        mkdirSync(join(args[3]!, '.git'), { recursive: true });
      return 0;
    },
    exists: existsSync,
    originOf: () => state.origin,
    confirm: async () => answer,
  };
  return { deps, out, err, calls, state };
}

/** An installation `demo` that serves `old`, whose desk is DESK. */
function installationWithDesk(home: string) {
  const root = join(home, 'demo-home');
  mkdirSync(join(root, 'projects/old'), { recursive: true });
  writeFileSync(
    join(root, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'old', repo: 'acme/old', home: 'projects/old', enabled: true },
      ],
    }),
  );
  writeFileSync(join(root, 'projects/old/roster.md'), lead(DESK));
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  registerInstallation('demo', root, home);
  return root;
}

describe('the project id of a repository', () => {
  test.each([
    ['acme/Shop', 'shop'],
    ['acme/my_app.v2', 'my-app-v2'],
    ['acme/9lives', 'lives'],
    ['acme/trailing-', 'trailing'],
  ])('%s is %s', (repo, id) => expect(idOf(repo)).toBe(id));
});

describe('crewmill onboard, the arguments', () => {
  test.each([
    [['acme/shop'], /name where the project goes/],
    [['acme/shop', '--join', 'demo', '--new', '--name', 'x'], /name where/],
    [['acme/shop', '--new'], /--new needs --name/],
    [['acme/shop', '--join', 'demo', '--name', 'x'], /--name is for --new/],
    [['acme/shop', '--join', 'demo', '--skip', 'nonsense'], /no part/],
    [['acme/shop', '--join'], /--join needs a value/],
    [['acme/shop', '--join', 'demo', '--lead', 'invalid'], /session UUID/],
    [
      ['acme/shop', '--new', '--name', 'shop', '--lead', SHOP_DESK],
      /--lead is for --join/,
    ],
    [['acme/shop', '--join', 'demo', '--bogus'], /unknown option/],
    [['--join', 'demo'], /name the repository/],
    [['not a repo', '--join', 'demo'], /name the repository/],
  ])('%j is refused', async (args, message) => {
    const f = fake(testTempDir('onboard-args-'));
    expect(await onboardCommand(args as string[], f.deps)).toBe(2);
    expect(f.err.join('\n')).toMatch(message);
    expect(f.calls).toEqual([]);
  });

  test.each([
    'owner/..',
    '../foo',
    '-x/y',
    'a/b/c',
    '.a/b',
    'owner/name\nx',
    `a/${'b'.repeat(140)}`,
  ])('the repository %j is not a GitHub repository', async (repo) => {
    const f = fake(testTempDir('onboard-slug-'));
    expect(await onboardCommand([repo, '--join', 'default'], f.deps)).toBe(2);
    expect(f.calls).toEqual([]);
  });

  test('a repository that cannot be read stops before anything runs', async () => {
    const f = fake(testTempDir('onboard-unread-'));
    f.state.readable = false;
    expect(
      await onboardCommand(['acme/shop', '--join', 'default'], f.deps),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('cannot read acme/shop');
    expect(f.calls).toEqual([]);
  });

  test('an installation that is not on this Mac is named in the refusal', async () => {
    const f = fake(testTempDir('onboard-unknown-'));
    expect(await onboardCommand(['acme/shop', '--join', 'nope'], f.deps)).toBe(
      1,
    );
    expect(f.err.join('\n')).toContain('no installation named nope');
  });
});

describe('crewmill onboard --join', () => {
  const setup = (env: NodeJS.ProcessEnv = {}, answer = true) => {
    const home = testTempDir('onboard-join-');
    const root = installationWithDesk(home);
    return { home, root, ...fake(home, env, answer) };
  };
  const factory = (home: string) => join(home, '.local/bin/crewmill-demo');

  test('a dry run prints every step and its command, and changes nothing', async () => {
    const f = setup();
    expect(
      await onboardCommand(
        ['acme/shop', '--join', 'demo', '--dry-run'],
        f.deps,
      ),
    ).toBe(0);
    const text = f.out.join('\n');
    for (const part of ['settings', 'checkout', 'register', 'seat'])
      expect(text).toContain(`${part}:`);
    expect(text).toContain('project add shop acme/shop');
    expect(text).toContain('dry run: nothing was changed');
    expect(f.calls).toEqual([]);
  });

  test('--check says which parts are missing, and exits 1', async () => {
    const f = setup();
    expect(
      await onboardCommand(['acme/shop', '--join', 'demo', '--check'], f.deps),
    ).toBe(1);
    expect(f.out.join('\n')).toMatch(/ok +settings/);
    expect(f.out.join('\n')).toMatch(/missing checkout/);
    expect(f.out.join('\n')).toContain('3 part(s) missing');
    expect(f.calls).toEqual([]);
  });

  test('clones, registers and sends the named lead to the new project’s seat command', async () => {
    const f = setup({
      FACTORY_HOME: '/other',
      FACTORY_PROJECT_ID: 'zzz',
      PATH: '/bin',
    });
    expect(
      await onboardCommand(
        ['acme/shop', '--join', 'demo', '--yes', '--lead', SHOP_DESK],
        f.deps,
      ),
    ).toBe(0);
    expect(f.calls.map(({ command, args }) => [command, ...args])).toEqual([
      [
        'gh',
        'repo',
        'clone',
        'https://github.com/acme/shop.git',
        join(f.root, 'projects/shop/product'),
      ],
      [factory(f.home), 'project', 'add', 'shop', 'acme/shop'],
      [
        factory(f.home),
        '--project',
        'shop',
        'seat',
        'assign',
        'lead',
        SHOP_DESK,
      ],
    ]);
    for (const call of f.calls) {
      expect(call.env.FACTORY_HOME).toBeUndefined();
      expect(call.env.FACTORY_PROJECT_ID).toBeUndefined();
      expect(call.env.PATH).toBe('/bin');
    }
  });

  test('a step that is done is left alone, so a second run does less', async () => {
    const f = setup();
    mkdirSync(join(f.root, 'projects/shop/product/.git'), { recursive: true });
    f.state.origin = 'acme/shop';
    writeFileSync(join(f.root, 'projects/shop/roster.md'), lead(SHOP_DESK));
    writeFileSync(
      join(f.root, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          { id: 'old', repo: 'acme/old', home: 'projects/old', enabled: true },
          {
            id: 'shop',
            repo: 'acme/shop',
            home: 'projects/shop',
            enabled: true,
          },
        ],
      }),
    );
    expect(
      await onboardCommand(['acme/shop', '--join', 'demo', '--yes'], f.deps),
    ).toBe(0);
    expect(f.out.join('\n')).toContain('nothing to do');
    expect(f.calls).toEqual([]);
    expect(
      await onboardCommand(['acme/shop', '--join', 'demo', '--check'], f.deps),
    ).toBe(0);
  });

  test('the plan shows the command of a step that is to do, and none for a step that is done', async () => {
    const f = setup();
    mkdirSync(join(f.root, 'projects/shop/product/.git'), { recursive: true });
    f.state.origin = 'acme/shop';
    expect(
      await onboardCommand(
        ['acme/shop', '--join', 'demo', '--dry-run'],
        f.deps,
      ),
    ).toBe(0);
    const text = f.out.join('\n');
    expect(text).toMatch(/done +checkout:/);
    expect(text).not.toContain('gh repo clone');
    expect(text).toMatch(/to do +register:/);
    expect(text).toContain('project add shop acme/shop');
  });

  test('--skip leaves a part out', async () => {
    const f = setup({ PASEO_AGENT_ID: 'someone-else' });
    expect(
      await onboardCommand(
        ['acme/shop', '--join', 'demo', '--yes', '--skip', 'seat'],
        f.deps,
      ),
    ).toBe(0);
    expect(f.calls.map(({ args }) => args[0])).toEqual(['repo', 'project']);
  });

  test.each([
    { PASEO_AGENT_ID: DESK, FACTORY_AGENT_ROLE: 'lead' },
    { FACTORY_AGENT_ROLE: 'frontend-b' },
  ])(
    'passes the caller identity to the scoped seat authorization: %j',
    async (caller) => {
      const f = setup(caller);
      const inherit = f.deps.inherit;
      f.deps.inherit = (command, args, env) => {
        const result = inherit(command, args, env);
        return args.includes('seat') ? 2 : result;
      };
      expect(
        await onboardCommand(
          ['acme/shop', '--join', 'demo', '--yes', '--lead', SHOP_DESK],
          f.deps,
        ),
      ).toBe(1);
      expect(f.err.join('\n')).toContain('seat failed (status 2)');
      const seat = f.calls.find(({ args }) => args.includes('seat'));
      expect(seat?.env.PASEO_AGENT_ID).toBe(caller.PASEO_AGENT_ID);
      expect(seat?.env.FACTORY_AGENT_ROLE).toBe(caller.FACTORY_AGENT_ROLE);
    },
  );

  test('a repository named in another case is the project already listed', async () => {
    const f = setup();
    expect(
      await onboardCommand(['ACME/Old', '--join', 'demo', '--check'], f.deps),
    ).toBe(1);
    expect(f.out.join('\n')).toContain('ok      register');
  });

  test('without an explicit lead, leaves the new roster unseated even when the first project has a desk', async () => {
    const f = setup();
    expect(
      await onboardCommand(['acme/shop', '--join', 'demo', '--yes'], f.deps),
    ).toBe(1);
    expect(f.err.join('\n')).toContain("choose shop's Lead with --lead");
    expect(f.calls.some(({ args }) => args.includes('seat'))).toBe(false);
    expect(readFileSync(join(f.root, 'projects/old/roster.md'), 'utf8')).toBe(
      lead(DESK),
    );
  });

  test('refuses to seat a sibling’s existing Lead', async () => {
    const f = setup();
    expect(
      await onboardCommand(
        ['acme/shop', '--join', 'demo', '--yes', '--lead', DESK],
        f.deps,
      ),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('that session already leads old');
    expect(f.calls.some(({ args }) => args.includes('seat'))).toBe(false);
  });

  test('another project under the same id is refused, and --id gets around it', async () => {
    const f = setup();
    expect(
      await onboardCommand(
        ['other/old', '--join', 'demo', '--dry-run'],
        f.deps,
      ),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('pass --id');
    expect(
      await onboardCommand(
        ['other/old', '--join', 'demo', '--id', 'old2', '--dry-run'],
        f.deps,
      ),
    ).toBe(0);
  });

  test('a settings file that is not on the default branch stops the run with what to do', async () => {
    const f = setup();
    f.state.settings = '';
    expect(
      await onboardCommand(['acme/shop', '--join', 'demo', '--yes'], f.deps),
    ).toBe(1);
    expect(f.calls.map(({ args }) => args[0])).toEqual(['init']);
    expect(f.err.join('\n')).toContain('merge the onboarding pull request');
  });

  test('declining the question changes nothing', async () => {
    const f = setup({}, false);
    expect(await onboardCommand(['acme/shop', '--join', 'demo'], f.deps)).toBe(
      1,
    );
    expect(f.calls).toEqual([]);
  });

  test('an installation with one project and no registry lists that project first, in place', async () => {
    const home = testTempDir('onboard-first-');
    const root = join(home, 'demo-home');
    mkdirSync(join(root, 'product'), { recursive: true });
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    registerInstallation('demo', root, home);
    const f = fake(home, { PASEO_AGENT_ID: undefined });
    expect(
      await onboardCommand(
        ['acme/shop', '--join', 'demo', '--yes', '--skip', 'seat'],
        f.deps,
      ),
    ).toBe(0);
    const added = f.calls
      .filter(({ args }) => args[0] === 'project')
      .map(({ args }) => args.slice(2));
    expect(added).toEqual([
      ['old', 'acme/old', '--home', '.'],
      ['shop', 'acme/shop'],
    ]);
  });
});

describe('crewmill onboard, a checkout that is there already', () => {
  test('--join does not adopt another repository’s checkout left by an offboard', async () => {
    const home = testTempDir('onboard-leftover-');
    const root = installationWithDesk(home);
    const f = fake(home);
    mkdirSync(join(root, 'projects/shop/product/.git'), { recursive: true });
    f.state.origin = 'other/shop';
    expect(
      await onboardCommand(['acme/shop', '--join', 'demo', '--yes'], f.deps),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('already a checkout of other/shop');
    expect(f.calls).toEqual([]);
    expect(
      await onboardCommand(['acme/shop', '--join', 'demo', '--check'], f.deps),
    ).toBe(1);
    // An origin that cannot be read is not adopted either.
    f.state.origin = null;
    expect(
      await onboardCommand(['acme/shop', '--join', 'demo', '--yes'], f.deps),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('cannot be read');
    // --id gets a project of its own.
    f.state.origin = 'other/shop';
    expect(
      await onboardCommand(
        ['acme/shop', '--join', 'demo', '--id', 'shop2', '--dry-run'],
        f.deps,
      ),
    ).toBe(0);
  });

  test('--new does not install another owner’s clone of the same name from the scratch folder', async () => {
    const home = testTempDir('onboard-scratch-clash-');
    const f = fake(home);
    // The clone path has the owner in it, so acme/shop and other/shop never meet.
    mkdirSync(join(home, 'scratch/onboard/demo/other/shop/.git'), {
      recursive: true,
    });
    f.state.origin = null;
    expect(
      await onboardCommand(
        ['acme/shop', '--new', '--name', 'demo', '--dry-run'],
        f.deps,
      ),
    ).toBe(0);
    expect(f.out.join('\n')).toContain(
      join(home, 'scratch/onboard/demo/acme/shop'),
    );
    // A clone at the path that is of another repository is refused.
    mkdirSync(join(home, 'scratch/onboard/demo/acme/shop/.git'), {
      recursive: true,
    });
    f.state.origin = 'other/shop';
    expect(
      await onboardCommand(
        ['acme/shop', '--new', '--name', 'demo', '--yes'],
        f.deps,
      ),
    ).toBe(1);
    expect(f.calls).toEqual([]);
  });

  test.each([
    ['launchd', 'Library/LaunchAgents', '.plist'],
    ['systemd', '.config/systemd/user', '.service'],
  ])(
    'an installation is not installed until its collect job and dashboard agents are (%s)',
    async (scheduler, folder, suffix) => {
      const home = testTempDir('onboard-agents-');
      const f = fake(home, { FACTORY_SCHEDULER: scheduler });
      f.state.origin = 'acme/shop';
      const agents = join(home, folder);
      mkdirSync(agents, { recursive: true });
      mkdirSync(join(home, '.local/share/crewmill-demo/app'), {
        recursive: true,
      });
      mkdirSync(join(home, '.local/bin'), { recursive: true });
      writeFileSync(join(home, '.local/bin/crewmill-demo'), '');
      mkdirSync(join(home, '.config/crewmill-demo'), { recursive: true });
      writeFileSync(join(home, '.config/crewmill-demo/dashboard.json'), '{}');
      mkdirSync(join(home, 'scratch/onboard/demo/acme/shop/.git'), {
        recursive: true,
      });
      const check = async () => {
        f.out.length = 0;
        await onboardCommand(
          ['acme/shop', '--new', '--name', 'demo', '--check'],
          f.deps,
        );
        return f.out.join('\n');
      };
      expect(await check()).toMatch(/missing install/);
      const prefix = 'io.github.crewmill-demo.';
      writeFileSync(join(agents, `${prefix}collect${suffix}`), '');
      expect(await check()).toMatch(/ok +install/);
      expect(await check()).toMatch(/missing dashboard/);
      writeFileSync(join(agents, `${prefix}dashboard${suffix}`), '');
      expect(await check()).toMatch(/missing dashboard/);
      writeFileSync(join(agents, `${prefix}truth${suffix}`), '');
      expect(await check()).toMatch(/ok +dashboard/);
    },
  );

  test('--id that is not the id the repository is listed under is refused', async () => {
    const home = testTempDir('onboard-id-mismatch-');
    installationWithDesk(home);
    const f = fake(home);
    expect(
      await onboardCommand(
        ['acme/old', '--join', 'demo', '--id', 'other', '--dry-run'],
        f.deps,
      ),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('already listed as "old"');
  });
});

describe('crewmill onboard --new, what it refuses', () => {
  test('a name that another repository already uses is not onboarded over', async () => {
    const f = fake(testTempDir('onboard-taken-'));
    f.state.origin = 'acme/first';
    expect(
      await onboardCommand(
        ['acme/second', '--new', '--name', 'demo', '--yes'],
        f.deps,
      ),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('already serves acme/first');
    expect(f.calls).toEqual([]);
    // The same repository again is fine: it is the retry.
    f.state.origin = 'ACME/Second';
    expect(
      await onboardCommand(
        ['acme/second', '--new', '--name', 'demo', '--dry-run'],
        f.deps,
      ),
    ).toBe(0);
  });

  test('under a test, the real scratch folder, the real settings and the real homes are refused', async () => {
    const real = userInfo().homedir;
    const withScratch = fake(testTempDir('onboard-scratch-'));
    withScratch.deps.scratch = join(real, '.cache/crewmill');
    expect(
      await onboardCommand(
        ['acme/shop', '--new', '--name', 'demo', '--yes', '--skip', 'settings'],
        {
          ...withScratch.deps,
          originOf: () => null,
        },
      ),
    ).toBe(1);
    expect(withScratch.err.join('\n')).toContain('real scratch');
    expect(withScratch.calls).toEqual([]);
    const atReal = fake(real);
    expect(
      await offboardCommand(
        ['--new', '--name', 'never-installed', '--yes'],
        atReal.deps,
      ),
    ).toBe(1);
    expect(atReal.err.join('\n')).toContain('real settings');
    expect(atReal.calls).toEqual([]);
    expect(
      await onboardCommand(
        [
          'acme/shop',
          '--new',
          '--name',
          'never-installed',
          '--yes',
          '--skip',
          'settings',
          'checkout',
          'install',
        ],
        {
          ...atReal.deps,
          originOf: () => null,
        },
      ),
    ).toBe(1);
    expect(atReal.err.join('\n')).toContain('real settings');
    expect(atReal.calls).toEqual([]);
  });
});

describe('crewmill offboard', () => {
  test('stops serving a project of an installation, and says what stays', async () => {
    const home = testTempDir('offboard-join-');
    installationWithDesk(home);
    const f = fake(home);
    expect(
      await offboardCommand(['old', '--join', 'demo', '--yes'], f.deps),
    ).toBe(0);
    expect(
      f.calls.map(({ command, args }) => [command.split('/').pop(), ...args]),
    ).toEqual([['crewmill-demo', 'project', 'remove', 'old']]);
    expect(f.out.join('\n')).toContain('Nothing is deleted');
  });

  test('--id is for onboarding', async () => {
    const f = fake(testTempDir('offboard-id-'));
    expect(
      await offboardCommand(['old', '--join', 'demo', '--id', 'x'], f.deps),
    ).toBe(2);
  });

  test('a project the installation does not list is refused', async () => {
    const home = testTempDir('offboard-unlisted-');
    installationWithDesk(home);
    const f = fake(home);
    expect(
      await offboardCommand(['nope', '--join', 'demo', '--yes'], f.deps),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('lists no project "nope"');
  });

  test('a separate installation is unloaded and its ports are freed, with a dry run first', async () => {
    const home = testTempDir('offboard-new-');
    const f = fake(home);
    expect(
      await offboardCommand(['--new', '--name', 'demo', '--dry-run'], f.deps),
    ).toBe(0);
    expect(f.calls).toEqual([]);
    expect(
      await offboardCommand(['--new', '--name', 'demo', '--yes'], f.deps),
    ).toBe(0);
    expect(f.calls.map(({ args }) => args.join(' '))).toEqual([
      '/factory/scripts/factory/dashboard/install.sh --uninstall',
      '/factory/scripts/factory/install.sh --uninstall',
      'installations unregister demo',
    ]);
    expect(f.calls[0]!.env.FACTORY_INSTALLATION).toBe('demo');
    // The uninstallers of this offboard are told, so install.sh does not say the ports stay reserved.
    expect(f.calls[0]!.env.FACTORY_OFFBOARD).toBe('1');
    expect(f.calls[1]!.env.FACTORY_OFFBOARD).toBe('1');
  });
});

/** The real installers: a project onboarded into a separate installation, checked, and taken out again. */
test('onboards a repository into a separate installation with the real installers, and offboards it', async () => {
  const { env, factory } = install();
  const home = env.HOME;
  const clean: Record<string, string | undefined> = { ...env };
  delete clean.FACTORY_HOME;
  const productRepo = join(factory, '..', 'product-source');
  const scripts = join(factory, 'scripts/factory');
  const out: string[] = [];
  const err: string[] = [];
  const deps: OnboardDeps = {
    home,
    env: clean,
    scripts,
    scratch: join(home, 'scratch'),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    run: (command, args) =>
      command === 'gh'
        ? {
            code: 0,
            stdout: args.some((a) => a.includes('contents/')) ? 'file' : 'main',
            stderr: '',
          }
        : { code: 1, stdout: '', stderr: '' },
    // `gh repo clone` stands for a clone of the fixture's product repository.
    inherit: (command, args, childEnv) => {
      const real =
        command === 'gh'
          ? ['git', ['clone', '-q', productRepo, args[3]!]]
          : [command, args];
      return (
        spawnSync(real[0] as string, real[1] as string[], {
          env: { ...clean, ...childEnv, HOME: home, PATH: env.PATH },
          encoding: 'utf8',
          timeout: 150_000,
        }).status ?? 1
      );
    },
    exists: existsSync,
    originOf: () => 'acme/shop',
    confirm: async () => true,
  };
  // The default installation runs `crewmill installations` for the offboarding.
  const defaults = spawnSync('bash', [join(scripts, 'install.sh')], {
    env: { ...clean, FACTORY_PRODUCT_REPO: productRepo },
    encoding: 'utf8',
    timeout: 150_000,
  });
  expect(defaults.status, defaults.stderr).toBe(0);

  const args = ['acme/shop', '--new', '--name', 'demo'];
  expect(await onboardCommand([...args, '--check'], deps)).toBe(1);
  expect(await onboardCommand([...args, '--yes'], deps), err.join('\n')).toBe(
    0,
  );
  const named = join(home, '.local/share/crewmill-demo');
  expect(existsSync(join(named, 'app'))).toBe(true);
  expect(existsSync(join(home, '.config/crewmill-demo/dashboard.json'))).toBe(
    true,
  );
  expect(readInstallations(home).installations.map((one) => one.name)).toEqual([
    'demo',
  ]);
  const dashboardAgent = join(
    home,
    'Library/LaunchAgents/io.github.crewmill-demo.dashboard.plist',
  );
  expect(existsSync(dashboardAgent)).toBe(true);
  out.length = 0;
  expect(await onboardCommand([...args, '--check'], deps)).toBe(0);
  expect(out.join('\n')).toContain(
    'is onboarded into a new installation "demo"',
  );
  // Running it again finds everything done.
  out.length = 0;
  expect(await onboardCommand([...args, '--yes'], deps)).toBe(0);
  expect(out.join('\n')).toContain('nothing to do');

  expect(
    await offboardCommand(['--new', '--name', 'demo', '--yes'], deps),
    err.join('\n'),
  ).toBe(0);
  expect(readInstallations(home).installations).toEqual([]);
  expect(existsSync(join(home, '.local/bin/crewmill-demo'))).toBe(false);
  // The dashboard's settings stay, but its agent is gone, so it is not reported as installed.
  expect(existsSync(dashboardAgent)).toBe(false);
  expect(existsSync(join(home, '.config/crewmill-demo/dashboard.json'))).toBe(
    true,
  );
  out.length = 0;
  expect(await onboardCommand([...args, '--check'], deps)).toBe(1);
  expect(out.join('\n')).toMatch(/missing dashboard/);
  // The home and its log stay.
  expect(existsSync(named)).toBe(true);
  expect(readFileSync(join(home, '.local/bin/crewmill'), 'utf8')).toContain(
    'factory.ts',
  );
});
