import { legacyInstallationIfValid } from '../legacy-installation.ts';
import { FACTORY_CONFIG } from '../project-bootstrap.ts';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { registerInstallation } from '../installation-registry.ts';
import {
  installationsCommand,
  viaInstallation,
  type InstallationDeps,
} from '../installations-command.ts';

function fake(home: string, env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const ran: { command: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const deps: InstallationDeps = {
    home,
    env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    run: (command, args, childEnv) => {
      ran.push({ command, args, env: childEnv });
      return 7;
    },
    exists: (path) => path.startsWith(home) && existsAt.has(path),
  };
  const existsAt = new Set<string>();
  return { deps, out, err, ran, existsAt };
}

test('the installer and project router can load without a product checkout', () => {
  const home = testTempDir('install-start-');
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      join(import.meta.dirname, '../factory.ts'),
      '--version',
    ],
    {
      cwd: home,
      encoding: 'utf8',
      env: {
        HOME: home,
        PATH: process.env.PATH,
        FACTORY_PRODUCT_DIR: join(home, 'missing-checkout'),
        FACTORY_HOME: home,
      },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).not.toBe('');
});

describe('crewmill installations', () => {
  test('selects each installation origin once even inside a named project session', () => {
    const home = testTempDir('install-links-');
    const fx = fake(home, {
      FACTORY_INSTALLATION: 'alpha',
      FACTORY_PROJECT_ID: 'planning',
    });
    for (const name of ['alpha', 'beta']) {
      const root = join(home, name);
      const path = join(home, '.config/crewmill-' + name, 'dashboard.json');
      mkdirSync(root);
      registerInstallation(name, root, home);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify({
          tailnet_origin: 'https://' + name + '.example.ts.net',
        }),
      );
      writeFileSync(
        join(root, 'projects.json'),
        JSON.stringify({
          version: 1,
          projects: [
            {
              id: name === 'alpha' ? 'planning' : 'operations',
              repo: 'sample/' + name,
              home: '.',
              enabled: true,
            },
          ],
        }),
      );
    }
    expect(installationsCommand(['list'], fx.deps)).toBe(0);
    expect(fx.out[1]).toContain(
      'https://alpha.example.ts.net/?project=planning',
    );
    expect(fx.out[2]).toContain('https://beta.example.ts.net/');
  });
  test('lists the default installation alone on a fresh Mac', () => {
    const f = fake(testTempDir('inst-cmd-'));
    expect(installationsCommand([], f.deps)).toBe(0);
    expect(f.out).toEqual([
      expect.stringMatching(
        /^default\s+\S+\/\.local\/share\/crewmill\s+dashboard http:\/\/127\.0\.0\.1:8796\/\s+crewmill, crewmill-task\s+\(no home yet\)$/,
      ),
    ]);
  });

  test('lists a named installation with its ports and commands, as JSON too', () => {
    const home = testTempDir('inst-cmd-list-');
    registerInstallation('demo', join(home, 'demo-home'), home);
    const f = fake(home);
    f.existsAt.add(join(home, 'demo-home'));
    expect(installationsCommand(['list'], f.deps)).toBe(0);
    expect(f.out[1]).toContain('demo');
    expect(f.out[1]).toContain('http://127.0.0.1:8797/');
    expect(f.out[1]).toContain('crewmill-demo, crewmill-task-demo');
    expect(f.out[1]).not.toContain('no home yet');
    f.out.length = 0;
    expect(installationsCommand(['--json'], f.deps)).toBe(0);
    const rows = JSON.parse(f.out.join('\n'));
    expect(rows.map((row: { name: string }) => row.name)).toEqual([
      'default',
      'demo',
    ]);
    expect(rows[1]).toMatchObject({ port: 8797, present: true });
  });

  test('the dashboard settings follow the selected home even if the project declares an older one', () => {
    const home = testTempDir('dashboard-home-');
    const fx = fake(home);
    const legacy = legacyInstallationIfValid()!;
    expect(legacy).toBeDefined();
    for (const [folder, host] of [
      [FACTORY_CONFIG, 'current'],
      [legacy.configDir, 'former'],
    ] as const) {
      const config = join(home, folder);
      mkdirSync(config, { recursive: true });
      writeFileSync(
        join(config, 'dashboard.json'),
        JSON.stringify({
          tailnet_origin: 'https://' + host + '.example.ts.net',
        }),
      );
    }
    expect(installationsCommand(['list'], fx.deps)).toBe(0);
    expect(fx.out[0]).toContain('https://current.example.ts.net/');
    expect(fx.out[0]).not.toContain('former.example.ts.net');
    fx.existsAt.add(join(home, legacy.home));
    expect(installationsCommand(['list'], fx.deps)).toBe(0);
    expect(fx.out[1]).toContain('https://former.example.ts.net/');
    expect(fx.out[1]).not.toContain('current.example.ts.net');
  });

  test('prefers the older default home when that is the one that exists', () => {
    const home = testTempDir('inst-cmd-legacy-');
    const f = fake(home);
    f.existsAt.add(join(home, '.local/share/old-factory'));
    installationsCommand(['list'], f.deps);
    expect(f.out[0]).toContain('/.local/share/old-factory');
  });

  test('registers an installation, prints its ports and writes its dashboard settings once, privately', () => {
    const home = testTempDir('inst-cmd-register-');
    const config = join(home, '.config/crewmill-demo/dashboard.json');
    const f = fake(home);
    expect(
      installationsCommand(
        ['register', 'demo', join(home, 'h'), '--dashboard-config', config],
        f.deps,
      ),
    ).toBe(0);
    expect(f.out).toEqual(['8797\t8892\t8446']);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({
      port: 8797,
      tailnet_port: 8892,
      tailnet_https_port: 8446,
    });
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(statSync(join(config, '..')).mode & 0o777).toBe(0o700);
    // The owner's edits survive another install, and a file that is right is not rewritten.
    const edited =
      '{"owner_login":"someone","port":8797,"tailnet_port":8892,"tailnet_https_port":8446}\n';
    writeFileSync(config, edited);
    const again = () =>
      installationsCommand(
        ['register', 'demo', join(home, 'h'), '--dashboard-config', config],
        f.deps,
      );
    expect(again()).toBe(0);
    expect(readFileSync(config, 'utf8')).toBe(edited);
    // Ports that are not the installation's (given to another one since an offboard) are
    // put right, and nothing else in the file changes.
    writeFileSync(
      config,
      '{"owner_login":"someone","port":9000,"tailnet_port":8892}\n',
    );
    expect(again()).toBe(0);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({
      owner_login: 'someone',
      port: 8797,
      tailnet_port: 8892,
      tailnet_https_port: 8446,
    });
    expect(statSync(config).mode & 0o777).toBe(0o600);
    // A file that is not settings is refused and left as it is.
    writeFileSync(config, 'not json');
    expect(again()).toBe(1);
    expect(f.err.join('\n')).toContain('not valid dashboard settings');
    expect(readFileSync(config, 'utf8')).toBe('not json');
  });

  test('an offboarded installation that comes back does not take the ports another one was given', () => {
    const home = testTempDir('inst-cmd-ports-');
    const f = fake(home);
    const alpha = join(home, '.config/crewmill-alpha/dashboard.json');
    const register = (name: string, config: string) =>
      installationsCommand(
        ['register', name, join(home, name), '--dashboard-config', config],
        f.deps,
      );
    expect(register('alpha', alpha)).toBe(0);
    expect(installationsCommand(['unregister', 'alpha'], f.deps)).toBe(0);
    // beta is given alpha's freed ports; alpha's settings still name them.
    expect(
      register('beta', join(home, '.config/crewmill-beta/dashboard.json')),
    ).toBe(0);
    expect(JSON.parse(readFileSync(alpha, 'utf8')).port).toBe(8797);
    expect(register('alpha', alpha)).toBe(0);
    const ports = JSON.parse(readFileSync(alpha, 'utf8'));
    const beta = JSON.parse(
      readFileSync(join(home, '.config/crewmill-beta/dashboard.json'), 'utf8'),
    );
    expect(ports).toEqual({
      port: 8798,
      tailnet_port: 8893,
      tailnet_https_port: 8447,
    });
    expect(beta.port).toBe(8797);
    expect(ports.port).not.toBe(beta.port);
  });

  test('unregisters, and says so when there is nothing to remove', () => {
    const home = testTempDir('inst-cmd-unregister-');
    registerInstallation('demo', join(home, 'h'), home);
    const f = fake(home);
    expect(installationsCommand(['unregister', 'demo'], f.deps)).toBe(0);
    expect(installationsCommand(['unregister', 'demo'], f.deps)).toBe(1);
    expect(f.err).toEqual(['no installation named demo']);
  });

  test.each([
    [['register']],
    [['register', 'demo']],
    [['register', 'demo', 'relative']],
    [['register', 'demo', '/x', '--dashboard-config']],
    [['register', 'demo', '/x', '--dashboard-config', 'relative']],
    [['register', 'demo', '/x', '--other']],
    [['unregister']],
    [['unregister', 'a', 'b']],
    [['list', 'extra']],
    [['--json', 'garbage']],
    [['list', '--json', 'garbage']],
    [['nope']],
  ])('refuses the usage %j', (args) => {
    const f = fake(testTempDir('inst-cmd-usage-'));
    expect(installationsCommand(args, f.deps)).toBe(2);
    expect(f.err.length).toBeGreaterThan(0);
  });

  test('refuses a bad name with its reason', () => {
    const f = fake(testTempDir('inst-cmd-name-'));
    expect(installationsCommand(['register', 'Bad Name', '/x'], f.deps)).toBe(
      1,
    );
    expect(f.err[0]).toContain('an installation name is');
  });
});

describe('crewmill --installation', () => {
  const setup = () => {
    const home = testTempDir('inst-via-');
    registerInstallation('demo', join(home, 'h'), home);
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    const f = fake(home, {
      PATH: '/bin',
      FACTORY_HOME: '/the/other/home',
      FACTORY_PROJECT_ID: 'shop',
      FACTORY_INSTALLATION: 'zzz',
      FACTORY_AGENT_ROLE: 'lead',
      FACTORY_DASHBOARD_CONFIG: '/the/other/dashboard.json',
      FACTORY_DASHBOARD_PORT: '8800',
      FACTORY_FLEET_CONFIG: '/the/other/fleet',
      FACTORY_PROGRAM_DIR: '/the/other/program',
      FACTORY_LEDGER: '/the/other/ledger',
      FACTORY_REPO_SLUG: 'other/repo',
      FACTORY_PASEO_WORKTREES: '/the/other/worktrees',
      FACTORY_WRITE_FORK_SECURITY: '1',
      FACTORY_SOMETHING_ADDED_LATER: 'x',
      FACTORY_SCRATCH: '/the/scratch',
      FACTORY_HEAVY_SLOTS: '2',
    });
    return { home, f };
  };

  test('is not for a command line that does not start with it', () => {
    expect(viaInstallation(['status'], setup().f.deps)).toBeNull();
    expect(
      viaInstallation(['status', '--installation', 'demo'], setup().f.deps),
    ).toBeNull();
  });

  test('runs the command through the installation’s own factory, without the caller’s home or project', () => {
    const { home, f } = setup();
    f.existsAt.add(join(home, '.local/bin/crewmill-demo'));
    expect(
      viaInstallation(['--installation', 'demo', 'status', '--json'], f.deps),
    ).toBe(7);
    expect(f.ran).toEqual([
      {
        command: join(home, '.local/bin/crewmill-demo'),
        args: ['status', '--json'],
        env: {
          PATH: '/bin',
          FACTORY_AGENT_ROLE: 'lead',
          FACTORY_SCRATCH: '/the/scratch',
          FACTORY_HEAVY_SLOTS: '2',
        },
      },
    ]);
  });

  test('takes --installation=<name> and reaches the default installation by name', () => {
    const { home, f } = setup();
    f.existsAt.add(join(home, '.local/bin/crewmill-demo'));
    f.existsAt.add(join(home, '.local/bin/crewmill'));
    viaInstallation(['--installation=demo', 'send', 'lead', 'hi'], f.deps);
    viaInstallation(['--installation', 'default', 'status'], f.deps);
    expect(
      f.ran.map(({ command, args }) => [command.split('/').pop(), args]),
    ).toEqual([
      ['crewmill-demo', ['send', 'lead', 'hi']],
      ['crewmill', ['status']],
    ]);
  });

  test('refuses a name this Mac does not have, a missing name and a missing command', () => {
    const { f } = setup();
    expect(viaInstallation(['--installation', 'nope', 'status'], f.deps)).toBe(
      2,
    );
    expect(f.err[0]).toBe(
      'no installation named nope; this Mac has: default, demo',
    );
    expect(viaInstallation(['--installation'], f.deps)).toBe(2);
    expect(viaInstallation(['--installation='], f.deps)).toBe(2);
    expect(viaInstallation(['--installation', 'demo', 'status'], f.deps)).toBe(
      1,
    );
    expect(f.err.at(-1)).toMatch(/crewmill-demo is not installed$/);
    expect(f.ran).toEqual([]);
  });
});
