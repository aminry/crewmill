import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  readInstallations,
  registerInstallation,
} from '../installation-registry.ts';
import {
  idOf,
  lineAsker,
  offboardCommand,
  onboardCommand,
  type OnboardDeps,
} from '../onboard.ts';
import { refuseCheckout } from '../checkout-place.ts';
import { realRunner } from '../runner.ts';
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
  const asked: string[] = [];
  const state: {
    settings: string;
    readable: boolean;
    origin: string | null;
    /** The `crewmill.programRoot` of an installed product checkout. */
    programRoot: string | null;
    /** What the person at the terminal answers when asked. */
    answer: string;
    /** The common Git folder of a linked worktree, by its path; any other checkout's is its own `.git`. */
    commonDirs: Record<string, string>;
    /** The environment of each `git` read. */
    gitEnvs: NodeJS.ProcessEnv[];
  } = {
    settings: 'file',
    readable: true,
    origin: 'acme/old',
    programRoot: null,
    answer: '',
    commonDirs: {},
    gitEnvs: [],
  };
  const deps: OnboardDeps = {
    home,
    env,
    scripts: '/factory/scripts/factory',
    scratch: join(home, 'scratch'),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    run: (command, args, options) => {
      if (command === 'git') {
        state.gitEnvs.push(options?.env ?? process.env);
        if (args[2] === 'rev-parse') {
          const path = args[1]!;
          return {
            code: 0,
            stdout: `${state.commonDirs[path] ?? join(path, '.git')}\n`,
            stderr: '',
          };
        }
        return state.programRoot
          ? { code: 0, stdout: `${state.programRoot}\n`, stderr: '' }
          : { code: 1, stdout: '', stderr: '' };
      }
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
    ask: async (question) => {
      asked.push(question);
      return state.answer;
    },
  };
  return { deps, out, err, calls, state, asked };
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

describe('the place rules', () => {
  test('with the scratch root and the installation homes outside the home folder, the home folder itself is refused', () => {
    const home = testTempDir('place-home-');
    const rules = {
      userHome: home,
      scratch: testTempDir('place-scratch-'),
      homes: [testTempDir('place-installation-')],
    };
    expect(refuseCheckout(home, rules)).toContain('cannot be your home folder');
    expect(refuseCheckout('~', rules)).toContain('cannot be your home folder');
    expect(refuseCheckout(join(home, 'code/shop'), rules)).toBeUndefined();
  });
});

describe('the questions at the terminal', () => {
  test('each question gets its own line of piped input, and the end of input answers empty', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const ask = lineAsker(input, output);
    // Both lines come in one piece before the first question is read.
    input.write('y\n~/code/shop\n');
    expect(await ask('Run? ')).toBe('y');
    expect(await ask('Where? ')).toBe('~/code/shop');
    const third = ask('More? ');
    input.end();
    expect(await third).toBe('');
    expect(await ask('Again? ')).toBe('');
    expect(output.read()?.toString()).toBe('Run? Where? More? Again? ');
  });

  test('a line typed after its question answers it', async () => {
    const input = new PassThrough();
    const ask = lineAsker(input, new PassThrough());
    const answer = ask('Where? ');
    input.write('/srv/shop\n');
    expect(await answer).toBe('/srv/shop');
    input.end();
  });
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
    [
      ['acme/shop', '--join', 'demo', '--checkout', '/srv/shop'],
      /--checkout is for --new/,
    ],
    [['acme/shop', '--new', '--name', 'x', '--checkout'], /needs a value/],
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

  test('--new does not install another repository’s checkout at --checkout', async () => {
    const home = testTempDir('onboard-checkout-clash-');
    const f = fake(home);
    const checkout = join(home, 'code/shop');
    mkdirSync(join(checkout, '.git'), { recursive: true });
    f.deps.originOf = (dir) => (dir === checkout ? 'other/shop' : null);
    expect(
      await onboardCommand(
        [
          'acme/shop',
          '--new',
          '--name',
          'demo',
          '--checkout',
          checkout,
          '--yes',
        ],
        f.deps,
      ),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('already a checkout of other/shop');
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
      const checkout = join(home, 'code/shop');
      mkdirSync(join(checkout, '.git'), { recursive: true });
      const check = async () => {
        f.out.length = 0;
        await onboardCommand(
          [
            'acme/shop',
            '--new',
            '--name',
            'demo',
            '--checkout',
            checkout,
            '--check',
          ],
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

  test('under a test, the real settings and the real homes are refused', async () => {
    const real = userInfo().homedir;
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

describe('crewmill onboard --new, where the project’s own checkout goes', () => {
  const NEW = ['acme/shop', '--new', '--name', 'shop'];

  test('the checkout goes at --checkout and the installer takes it from there, never from the scratch root', async () => {
    const home = testTempDir('onboard-checkout-');
    const f = fake(home);
    f.state.origin = 'acme/shop';
    const checkout = join(home, 'code/shop');
    expect(
      await onboardCommand(
        [...NEW, '--checkout', '~/code/shop', '--yes', '--skip', 'settings'],
        f.deps,
      ),
    ).toBe(0);
    const [clone, install] = f.calls;
    expect([clone!.command, ...clone!.args]).toEqual([
      'gh',
      'repo',
      'clone',
      'https://github.com/acme/shop.git',
      checkout,
    ]);
    expect(install!.env.FACTORY_PRODUCT_REPO).toBe(checkout);
    expect(existsSync(join(checkout, '.git'))).toBe(true);
    // The location before: a clone under the scratch root, which then held the program's checkout.
    expect(existsSync(join(home, 'scratch/onboard'))).toBe(false);
    for (const call of f.calls)
      expect(
        [...call.args, call.env.FACTORY_PRODUCT_REPO ?? ''].join(' '),
      ).not.toContain(f.deps.scratch);
  });

  test('without --checkout, a plan and a check name no place and a script is refused', async () => {
    const home = testTempDir('onboard-unnamed-');
    const f = fake(home);
    f.state.origin = null;
    expect(await onboardCommand([...NEW, '--dry-run'], f.deps)).toBe(0);
    const plan = f.out.join('\n');
    expect(plan).toContain('name its place with --checkout <path>');
    expect(plan).toContain('FACTORY_PRODUCT_REPO=<path>');
    expect(plan).not.toContain(f.deps.scratch);
    f.out.length = 0;
    expect(await onboardCommand([...NEW, '--check'], f.deps)).toBe(1);
    expect(f.out.join('\n')).toMatch(/missing checkout/);
    expect(await onboardCommand([...NEW, '--yes'], f.deps)).toBe(1);
    expect(f.err.join('\n')).toContain(
      "name where the project's own checkout of acme/shop goes with --checkout <path>",
    );
    expect(f.asked).toEqual([]);
    expect(f.calls.filter(({ command }) => command === 'gh')).toEqual([]);
    expect(
      f.calls.some(({ args }) => args.join(' ').includes('install.sh')),
    ).toBe(false);
  });

  test('without --checkout, a run at the terminal asks where the checkout goes once the plan is agreed to', async () => {
    const home = testTempDir('onboard-ask-');
    const f = fake(home);
    f.state.origin = 'acme/shop';
    f.state.answer = ` ${join(home, 'code/shop')} `;
    let confirmed = false;
    f.deps.confirm = async () => (confirmed = true);
    f.deps.ask = async (question) => {
      expect(confirmed).toBe(true);
      f.asked.push(question);
      return f.state.answer;
    };
    expect(await onboardCommand([...NEW, '--skip', 'settings'], f.deps)).toBe(
      0,
    );
    expect(f.asked).toHaveLength(1);
    expect(f.asked[0]).toContain(f.deps.scratch);
    expect(f.calls[0]!.args[3]).toBe(join(home, 'code/shop'));
    expect(f.calls[1]!.env.FACTORY_PRODUCT_REPO).toBe(join(home, 'code/shop'));
  });

  test('an answer at the terminal that names a checkout of the repository is installed from, not cloned again', async () => {
    const home = testTempDir('onboard-ask-existing-');
    const f = fake(home);
    f.state.origin = 'acme/shop';
    const checkout = join(home, 'code/shop');
    mkdirSync(join(checkout, '.git'), { recursive: true });
    f.state.answer = '~/code/shop';
    expect(await onboardCommand([...NEW, '--skip', 'settings'], f.deps)).toBe(
      0,
    );
    expect(f.calls.map(({ command }) => command)).toEqual(['bash', 'bash']);
    expect(f.calls[0]!.env.FACTORY_PRODUCT_REPO).toBe(checkout);
  });

  test('an answer at the terminal is refused by the same rules, and no answer stops the run', async () => {
    const refused = fake(testTempDir('onboard-ask-refused-'));
    refused.state.origin = null;
    refused.state.answer = join(refused.deps.scratch, 'shop');
    expect(await onboardCommand(NEW, refused.deps)).toBe(1);
    expect(refused.err.join('\n')).toContain('factory scratch root');
    expect(refused.calls).toEqual([]);
    const none = fake(testTempDir('onboard-ask-none-'));
    none.state.origin = null;
    expect(await onboardCommand(NEW, none.deps)).toBe(1);
    expect(none.err.join('\n')).toContain('run again with --checkout <path>');
    expect(none.calls).toEqual([]);
  });

  test.each([
    [
      'inside the scratch root',
      (h: string) => join(h, 'scratch/onboard/shop/acme/shop'),
      'factory scratch root',
    ],
    ['above the scratch root', (h: string) => h + '/', 'factory scratch root'],
    [
      'the scratch root through a link',
      (h: string) => join(h, 'link-to-scratch/shop'),
      'factory scratch root',
    ],
    [
      'inside the new installation’s home',
      (h: string) => join(h, '.local/share/crewmill-shop/shop'),
      'installation home',
    ],
    [
      'inside the default installation’s home',
      (h: string) => join(h, '.local/share/crewmill/shop'),
      'installation home',
    ],
    [
      'inside another installation’s home',
      (h: string) => join(h, 'demo-home/shop'),
      'installation home',
    ],
    ['a relative path', () => 'code/shop', 'absolute path'],
    [
      'a path with a control character',
      (h: string) => join(h, 'a\nb'),
      'control character',
    ],
  ])('a checkout %s is refused', async (_name, path, reason) => {
    const home = testTempDir('onboard-place-');
    installationWithDesk(home);
    mkdirSync(join(home, 'scratch'), { recursive: true });
    symlinkSync(join(home, 'scratch'), join(home, 'link-to-scratch'));
    const f = fake(home);
    f.state.origin = null;
    expect(
      await onboardCommand(
        [...NEW, '--checkout', path(home), '--dry-run'],
        f.deps,
      ),
    ).toBe(1);
    expect(f.err.join('\n')).toContain(reason);
    expect(f.calls).toEqual([]);
  });

  test('a folder with something else in it is refused, an empty one is cloned into', async () => {
    const home = testTempDir('onboard-occupied-');
    const f = fake(home);
    f.state.origin = null;
    const checkout = join(home, 'code/shop');
    mkdirSync(checkout, { recursive: true });
    expect(
      await onboardCommand(
        [...NEW, '--checkout', checkout, '--dry-run'],
        f.deps,
      ),
    ).toBe(0);
    writeFileSync(join(checkout, 'notes.txt'), 'mine');
    expect(
      await onboardCommand([...NEW, '--checkout', checkout, '--yes'], f.deps),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('not a Git checkout');
    // A file at the place is not a folder to clone into either.
    const file = join(home, 'code/shop-file');
    writeFileSync(file, 'mine');
    f.err.length = 0;
    expect(
      await onboardCommand([...NEW, '--checkout', file, '--dry-run'], f.deps),
    ).toBe(1);
    expect(f.err.join('\n')).toContain('not a Git checkout');
    expect(f.calls).toEqual([]);
  });

  test('a worktree is held to the rules by the main checkout install.sh would keep', async () => {
    const home = testTempDir('onboard-worktree-');
    const f = fake(home);
    f.deps.originOf = (dir) =>
      dir.startsWith(join(home, 'code')) ? 'acme/shop' : null;
    const worktree = join(home, 'code/shop-wt');
    mkdirSync(join(worktree, '.git'), { recursive: true });
    // Its main checkout is under the scratch root, where the old onboard cloned it.
    f.state.commonDirs[worktree] = join(
      f.deps.scratch,
      'onboard/shop/acme/shop/.git',
    );
    for (const args of [
      ['--checkout', worktree, '--yes', '--skip', 'settings'],
      ['--checkout', worktree, '--dry-run'],
    ]) {
      f.err.length = 0;
      expect(await onboardCommand([...NEW, ...args], f.deps)).toBe(1);
      expect(f.err.join('\n')).toContain(
        `${worktree} is a worktree of ${join(f.deps.scratch, 'onboard/shop/acme/shop')}`,
      );
      expect(f.err.join('\n')).toContain('factory scratch root');
    }
    // The same answer at the terminal is refused as well.
    f.state.answer = worktree;
    f.err.length = 0;
    expect(await onboardCommand([...NEW, '--skip', 'settings'], f.deps)).toBe(
      1,
    );
    expect(f.err.join('\n')).toContain('is a worktree of');
    expect(f.calls).toEqual([]);
    // A worktree whose main checkout is in a good place is installed from.
    f.state.commonDirs[worktree] = join(home, 'code/shop/.git');
    expect(
      await onboardCommand(
        [...NEW, '--checkout', worktree, '--yes', '--skip', 'settings'],
        f.deps,
      ),
    ).toBe(0);
    expect(f.calls[0]!.env.FACTORY_PRODUCT_REPO).toBe(worktree);
  });

  test('with --skip checkout, the place is asked for at the install, which needs a checkout there', async () => {
    const home = testTempDir('onboard-skip-checkout-');
    const f = fake(home);
    f.state.origin = 'acme/shop';
    const checkout = join(home, 'code/shop');
    f.state.answer = checkout;
    expect(
      await onboardCommand([...NEW, '--skip', 'settings', 'checkout'], f.deps),
    ).toBe(1);
    expect(f.asked).toHaveLength(1);
    expect(f.err.join('\n')).toContain(
      `${checkout} is not a checkout of acme/shop`,
    );
    expect(f.calls).toEqual([]);
    mkdirSync(join(checkout, '.git'), { recursive: true });
    expect(
      await onboardCommand([...NEW, '--skip', 'settings', 'checkout'], f.deps),
    ).toBe(0);
    expect(f.calls[0]!.env.FACTORY_PRODUCT_REPO).toBe(checkout);
  });

  test('the clone and the installers run without the settings that point git at another repository', async () => {
    const home = testTempDir('onboard-installer-env-');
    const f = fake(home, {
      GIT_DIR: '/elsewhere/.git',
      GIT_COMMON_DIR: '/elsewhere/.git',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.worktree',
      GIT_SSH_COMMAND: 'ssh -i key',
    });
    f.state.origin = 'acme/shop';
    expect(
      await onboardCommand(
        [
          ...NEW,
          '--checkout',
          join(home, 'code/shop'),
          '--yes',
          '--skip',
          'settings',
        ],
        f.deps,
      ),
    ).toBe(0);
    expect(f.calls.map(({ command }) => command)).toEqual([
      'gh',
      'bash',
      'bash',
    ]);
    for (const { env } of f.calls) {
      for (const key of [
        'GIT_DIR',
        'GIT_COMMON_DIR',
        'GIT_CONFIG_COUNT',
        'GIT_CONFIG_KEY_0',
      ])
        expect(env[key]).toBeUndefined();
      // What reaches a remote stays, for an SSH origin.
      expect(env.GIT_SSH_COMMAND).toBe('ssh -i key');
    }
  });

  test('what was cloned is checked again by the folder install.sh would keep, just before it runs', async () => {
    const home = testTempDir('onboard-root-at-install-');
    const f = fake(home);
    f.state.origin = 'acme/shop';
    const checkout = join(home, 'code/shop');
    // The place is empty at the plan; what is there when the installer would run keeps its Git folder in the scratch root.
    f.state.commonDirs[checkout] = join(f.deps.scratch, 'shop/.git');
    expect(
      await onboardCommand(
        [...NEW, '--checkout', checkout, '--yes', '--skip', 'settings'],
        f.deps,
      ),
    ).toBe(1);
    expect(f.err.join('\n')).toContain(`${checkout} is a worktree of`);
    expect(f.calls.map(({ command }) => command)).toEqual(['gh']);
  });

  test('the checkout is read with none of the caller’s GIT_ settings', async () => {
    const home = testTempDir('onboard-git-env-');
    const f = fake(home, {
      GIT_DIR: '/elsewhere/.git',
      GIT_CONFIG_GLOBAL: '/x',
      KEEP: '1',
    });
    f.state.origin = 'acme/shop';
    mkdirSync(join(home, '.local/share/crewmill-shop/product/.git'), {
      recursive: true,
    });
    const checkout = join(home, 'code/shop');
    mkdirSync(join(checkout, '.git'), { recursive: true });
    f.state.programRoot = checkout;
    await onboardCommand([...NEW, '--check'], f.deps);
    expect(f.state.gitEnvs.length).toBeGreaterThan(0);
    for (const env of f.state.gitEnvs) {
      expect(Object.keys(env).filter((key) => key.startsWith('GIT_'))).toEqual(
        [],
      );
      expect(env.KEEP).toBe('1');
    }
  });

  test('an installed one keeps the checkout it was installed from', async () => {
    const home = testTempDir('onboard-recorded-');
    const f = fake(home);
    f.state.origin = 'acme/shop';
    mkdirSync(join(home, '.local/share/crewmill-shop/product/.git'), {
      recursive: true,
    });
    const checkout = join(home, 'code/shop');
    mkdirSync(join(checkout, '.git'), { recursive: true });
    f.state.programRoot = checkout;
    expect(await onboardCommand([...NEW, '--check'], f.deps)).toBe(1);
    expect(f.out.join('\n')).toMatch(/ok +checkout: .*code\/shop/);
    expect(f.asked).toEqual([]);
    // Another place is refused: the installation's program folder and worktrees are there.
    expect(
      await onboardCommand(
        [...NEW, '--checkout', join(home, 'elsewhere'), '--dry-run'],
        f.deps,
      ),
    ).toBe(1);
    expect(f.err.join('\n')).toContain(
      `keeps the project's checkout at ${checkout}`,
    );
    // One installed from the old location under the scratch root is named, with how to move it.
    f.err.length = 0;
    f.state.programRoot = join(f.deps.scratch, 'onboard/shop/acme/shop');
    expect(await onboardCommand([...NEW, '--check'], f.deps)).toBe(1);
    expect(f.err.join('\n')).toMatch(
      /factory scratch root.*crewmill\.programRoot/,
    );
    expect(f.calls).toEqual([]);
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
        : command === 'git'
          ? realRunner(command, args, { env: { ...clean, HOME: home } })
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
    ask: async () => {
      throw new Error('a run with --yes never asks');
    },
  };
  // The default installation runs `crewmill installations` for the offboarding.
  const defaults = spawnSync('bash', [join(scripts, 'install.sh')], {
    env: { ...clean, FACTORY_PRODUCT_REPO: productRepo },
    encoding: 'utf8',
    timeout: 150_000,
  });
  expect(defaults.status, defaults.stderr).toBe(0);

  const args = ['acme/shop', '--new', '--name', 'demo'];
  const checkout = join(home, 'code/shop');
  expect(
    await onboardCommand([...args, '--checkout', checkout, '--check'], deps),
  ).toBe(1);
  expect(
    await onboardCommand([...args, '--checkout', checkout, '--yes'], deps),
    err.join('\n'),
  ).toBe(0);
  const named = join(home, '.local/share/crewmill-demo');
  // The installation keeps the project's own checkout as its program root, outside the scratch root.
  const programRoot = spawnSync(
    'git',
    ['-C', join(named, 'product'), 'config', '--local', 'crewmill.programRoot'],
    { encoding: 'utf8' },
  ).stdout.trim();
  expect(programRoot).toBe(realpathSync(checkout));
  expect(existsSync(join(home, 'scratch/onboard'))).toBe(false);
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
  // Later runs find that checkout without --checkout.
  out.length = 0;
  expect(await onboardCommand([...args, '--check'], deps), err.join('\n')).toBe(
    0,
  );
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
