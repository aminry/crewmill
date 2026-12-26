import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { projectFixture, fixtureGit } from './project-fixture.ts';
import { folder, install, PNPM_STAND_IN, stub } from './product-pin-fixture.ts';
import {
  readInstallations,
  unregisterInstallation,
} from '../installation-registry.ts';
import { otherDefaultInstallation } from '../project-bootstrap.ts';
import { standIn } from '../../testing/stand-in.ts';

vi.setConfig({ testTimeout: 120_000 });

test('a missing source leaves no default home and a retry uses the explicit project to detect an old installation', () => {
  const { env, factory } = install();
  const home = env.HOME;
  const defaultHome = join(home, '.local/share/crewmill');
  mkdirSync(join(home, '.local/share/old-factory'), { recursive: true });
  const source = projectFixture(join(home, 'product-source'));
  fixtureGit(source, 'remote', 'add', 'origin', source);
  const unrelated = projectFixture(join(factory, 'product'));
  fixtureGit(unrelated, 'rm', '.factory/legacy-installation.json');
  fixtureGit(unrelated, 'commit', '-qm', 'No compatibility declaration');
  fixtureGit(unrelated, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const run = (repository?: string) =>
    spawnSync('bash', [join(factory, 'scripts/factory/install.sh')], {
      env: {
        ...env,
        FACTORY_HOME: undefined,
        FACTORY_PRODUCT_REPO: repository,
      },
      encoding: 'utf8',
      timeout: 10_000,
    });

  const missing = run();
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain('set FACTORY_PRODUCT_REPO');
  expect(existsSync(defaultHome)).toBe(false);
  // A leftover directory from an older attempt does not authorize a second install.
  mkdirSync(defaultHome);
  const retry = run(source);
  expect(retry.status).toBe(1);
  expect(retry.stderr).toContain('move the existing factory installation');
  expect(readdirSync(defaultHome)).toEqual([]);
});

test.each(['an explicit source clone', 'the product checkout of the home'])(
  'fetches %s before deciding whether an old installation is in the way',
  (selected) => {
    const { env, factory } = install();
    const home = env.HOME;
    const defaultHome = join(home, '.local/share/crewmill');
    mkdirSync(join(home, '.local/share/old-factory'), { recursive: true });
    const remote = projectFixture(join(home, 'remote'));
    const declaration = join(remote, '.factory/legacy-installation.json');
    const declared = readFileSync(declaration);
    fixtureGit(remote, 'rm', '-q', '.factory/legacy-installation.json');
    fixtureGit(remote, 'commit', '-qm', 'Before the declaration');
    // Cloned now, so it is behind the remote once the declaration lands.
    const existing = selected === 'the product checkout of the home';
    const behind = existing
      ? join(defaultHome, 'product')
      : join(home, 'behind');
    fixtureGit(home, 'clone', '-q', remote, behind);
    writeFileSync(declaration, declared);
    fixtureGit(remote, 'add', '.factory');
    fixtureGit(remote, 'commit', '-qm', 'Declare the old installation');

    const result = spawnSync(
      'bash',
      [join(factory, 'scripts/factory/install.sh')],
      {
        env: {
          ...env,
          FACTORY_HOME: undefined,
          FACTORY_PRODUCT_REPO: existing ? undefined : behind,
        },
        encoding: 'utf8',
        timeout: 100_000,
      },
    );

    expect([result.status, result.stderr]).toEqual([
      1,
      expect.stringContaining('move the existing factory installation'),
    ]);
    expect(existsSync(join(defaultHome, 'app'))).toBe(false);
    expect(existsSync(defaultHome)).toBe(existing);
  },
);

test('a copy of the old installation does not retire it, and the refusal says so', () => {
  const { env, factory } = install();
  const home = env.HOME;
  const defaultHome = join(home, '.local/share/crewmill');
  const old = join(home, '.local/share/old-factory');
  for (const root of [old, defaultHome]) {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'events.jsonl'), '{}\n');
  }
  const source = projectFixture(join(home, 'product-source'));
  fixtureGit(source, 'remote', 'add', 'origin', source);

  const result = spawnSync(
    'bash',
    [join(factory, 'scripts/factory/install.sh')],
    {
      env: { ...env, FACTORY_HOME: undefined, FACTORY_PRODUCT_REPO: source },
      encoding: 'utf8',
      timeout: 100_000,
    },
  );

  expect([result.status, result.stderr]).toEqual([
    1,
    expect.stringContaining(
      `move the existing factory installation, do not copy it: both ${old} and ${defaultHome} exist`,
    ),
  ]);
  expect(readdirSync(defaultHome)).toEqual(['events.jsonl']);
});

test('only another default installation counts, and only before there is one', () => {
  const userHome = folder();
  const shared = join(userHome, '.local/share');
  const installed = (name: string) => {
    mkdirSync(join(shared, name, 'app/scripts/factory'), { recursive: true });
    writeFileSync(join(shared, name, 'app/scripts/factory/factory.ts'), '');
  };
  expect(otherDefaultInstallation(userHome)).toBeUndefined();
  installed('crewmill-blog');
  mkdirSync(join(shared, 'unrelated'));
  expect(otherDefaultInstallation(userHome)).toBeUndefined();
  installed('earlier-factory');
  expect(otherDefaultInstallation(userHome)).toBe(
    join(shared, 'earlier-factory'),
  );
  installed('crewmill');
  expect(otherDefaultInstallation(userHome)).toBeUndefined();
});

test('refuses a second default installation when the project declares nothing about the first', () => {
  const { env, factory } = install();
  const home = env.HOME;
  const defaultHome = join(home, '.local/share/crewmill');
  const first = join(home, '.local/share/earlier-factory');
  mkdirSync(join(first, 'app/scripts/factory'), { recursive: true });
  writeFileSync(join(first, 'app/scripts/factory/factory.ts'), '');
  const source = projectFixture(join(home, 'undeclared'));
  fixtureGit(source, 'rm', '-q', '.factory/legacy-installation.json');
  fixtureGit(source, 'commit', '-qm', 'No compatibility declaration');
  fixtureGit(source, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  fixtureGit(source, 'remote', 'add', 'origin', source);

  const result = spawnSync(
    'bash',
    [join(factory, 'scripts/factory/install.sh')],
    {
      env: {
        ...env,
        FACTORY_HOME: undefined,
        FACTORY_PRODUCT_REPO: source,
      },
      encoding: 'utf8',
      timeout: 100_000,
    },
  );

  expect([result.status, result.stderr]).toEqual([
    1,
    expect.stringContaining(
      `move the existing factory installation at ${first}`,
    ),
  ]);
  expect(existsSync(defaultHome)).toBe(false);
});

/** The real installers, run twice on one Mac: once for a named installation, once for the default. */
test('a named installation and the default one install side by side and share nothing', () => {
  const { env, factory } = install();
  const home = env.HOME;
  const clean: Record<string, string | undefined> = { ...env };
  delete clean.FACTORY_HOME;
  const productRepo = join(factory, '..', 'product-source');
  const installer = (name: string | undefined, ...args: string[]) =>
    runScript('scripts/factory/install.sh', name, ...args);
  const runScript = (
    script: string,
    name: string | undefined,
    ...args: string[]
  ) =>
    spawnSync('bash', [join(factory, script), ...args], {
      env: {
        ...clean,
        FACTORY_PRODUCT_REPO: productRepo,
        ...(name ? { FACTORY_INSTALLATION: name } : {}),
      },
      encoding: 'utf8',
      timeout: 100_000,
    });
  const agents = join(home, 'Library/LaunchAgents');
  const bin = join(home, '.local/bin');

  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'custom-merge'), '#!/bin/sh\n');
  const named = installer('demo');
  expect(named.status, named.stderr).toBe(0);
  expect(named.stdout).toContain('crewmill-demo, crewmill-task-demo');
  expect(named.stdout).not.toContain('crewmill-slots');
  const namedHome = join(home, '.local/share/crewmill-demo');
  expect(existsSync(join(namedHome, 'app'))).toBe(true);
  expect(statSync(namedHome).mode & 0o777).toBe(0o700);
  expect(readdirSync(agents)).toEqual([
    'io.github.crewmill-demo.collect.plist',
  ]);
  const plist = readFileSync(
    join(agents, 'io.github.crewmill-demo.collect.plist'),
    'utf8',
  );
  expect(plist).toContain(
    `<key>FACTORY_HOME</key><string>${namedHome}</string>`,
  );
  expect(plist).toContain(
    '<key>FACTORY_INSTALLATION</key><string>demo</string>',
  );
  // A named install leaves existing user commands alone.
  expect(readdirSync(bin).sort()).toEqual([
    'crewmill-demo',
    'crewmill-task-demo',
    'custom-merge',
  ]);
  const wrapper = readFileSync(join(bin, 'crewmill-demo'), 'utf8');
  expect(wrapper).toContain('export FACTORY_INSTALLATION=demo');
  expect(wrapper).toContain(`${namedHome}/app/scripts/factory/factory.ts`);
  expect(readFileSync(join(bin, 'crewmill-task-demo'), 'utf8')).toContain(
    `${namedHome}/app/scripts/factory/task.ts`,
  );
  expect(readInstallations(home).installations).toMatchObject([
    { name: 'demo', home: namedHome, port: 8797 },
  ]);
  const settings = join(home, '.config');
  expect(existsSync(settings) ? readdirSync(settings) : []).toEqual([
    'crewmill',
  ]);

  // Its dashboard has settings and ports of its own, in a settings folder that only its owner reads.
  const dashboard = runScript('scripts/factory/dashboard/install.sh', 'demo');
  expect(dashboard.status, dashboard.stderr).toBe(0);
  expect(dashboard.stdout).toContain('http://127.0.0.1:8797/');
  const dashboardConfig = join(home, '.config/crewmill-demo/dashboard.json');
  expect(JSON.parse(readFileSync(dashboardConfig, 'utf8'))).toEqual({
    port: 8797,
    tailnet_port: 8892,
    tailnet_https_port: 8446,
  });
  expect(statSync(dashboardConfig).mode & 0o777).toBe(0o600);
  expect(statSync(join(dashboardConfig, '..')).mode & 0o777).toBe(0o700);
  const dashboardPlist = readFileSync(
    join(agents, 'io.github.crewmill-demo.dashboard.plist'),
    'utf8',
  );
  expect(dashboardPlist).toContain(
    `<key>FACTORY_DASHBOARD_CONFIG</key><string>${dashboardConfig}</string>`,
  );
  expect(dashboardPlist).toContain(
    `<key>FACTORY_DATA</key><string>${namedHome}</string>`,
  );
  expect(dashboardPlist).toContain(
    '<key>FACTORY_INSTALLATION</key><string>demo</string>',
  );

  const defaults = installer(undefined);
  expect(defaults.status, defaults.stderr).toBe(0);
  const defaultHome = join(home, '.local/share/crewmill');
  expect(existsSync(join(defaultHome, 'app'))).toBe(true);
  expect(readdirSync(agents).sort()).toEqual([
    'io.github.crewmill-demo.collect.plist',
    'io.github.crewmill-demo.dashboard.plist',
    'io.github.crewmill-demo.truth.plist',
    'io.github.crewmill.collect.plist',
  ]);
  const defaultPlist = readFileSync(
    join(agents, 'io.github.crewmill.collect.plist'),
    'utf8',
  );
  expect(defaultPlist).toContain(
    `<key>FACTORY_HOME</key><string>${defaultHome}</string>`,
  );
  expect(defaultPlist).not.toContain('FACTORY_INSTALLATION');
  expect(readdirSync(bin).sort()).toEqual([
    'crewmill',
    'crewmill-demo',
    'crewmill-slots',
    'crewmill-task',
    'crewmill-task-demo',
    'custom-merge',
  ]);
  // The default wrapper never lets a caller's installation name through; it sets none.
  const defaultWrapper = readFileSync(join(bin, 'crewmill'), 'utf8');
  expect(defaultWrapper).not.toContain('export FACTORY_INSTALLATION=');
  expect(defaultWrapper).toContain('unset FACTORY_INSTALLATION\n');
  // The named installation's files were not touched by the default one's install.
  expect(
    readFileSync(join(agents, 'io.github.crewmill-demo.collect.plist'), 'utf8'),
  ).toBe(plist);
  expect(readFileSync(join(bin, 'crewmill-demo'), 'utf8')).toBe(wrapper);

  // Removing the named one leaves the default whole and keeps its ports reserved.
  const removed = installer('demo', '--uninstall');
  expect(removed.status, removed.stderr).toBe(0);
  // The dashboard's agents are removed by the dashboard's own installer.
  const dashboardGone = runScript(
    'scripts/factory/dashboard/install.sh',
    'demo',
    '--uninstall',
  );
  expect(dashboardGone.status, dashboardGone.stderr).toBe(0);
  expect(readdirSync(agents)).toEqual(['io.github.crewmill.collect.plist']);
  expect(readdirSync(bin).sort()).toEqual([
    'crewmill',
    'crewmill-slots',
    'crewmill-task',
    'custom-merge',
  ]);
  expect(existsSync(namedHome)).toBe(true);
  // An uninstall keeps the ports reserved: the settings still name them,
  // and installing again must find the same ones.
  expect(removed.stdout).toContain('stay reserved');
  // `crewmill offboard --new` frees them in its next step, so it asks the uninstaller to leave the line out.
  const offboarded = spawnSync(
    'bash',
    [join(factory, 'scripts/factory/install.sh'), '--uninstall'],
    {
      env: {
        ...clean,
        FACTORY_PRODUCT_REPO: productRepo,
        FACTORY_INSTALLATION: 'demo',
        FACTORY_OFFBOARD: '1',
      },
      encoding: 'utf8',
      timeout: 100_000,
    },
  );
  expect(offboarded.status, offboarded.stderr).toBe(0);
  expect(offboarded.stdout).toContain('removed the jobs and the wrappers');
  expect(offboarded.stdout).not.toContain('stay reserved');
  expect(readInstallations(home).installations.map((e) => e.name)).toEqual([
    'demo',
  ]);
  expect(unregisterInstallation('demo', home)).toBe(true);
  expect(readInstallations(home).installations).toEqual([]);
});

test('a named installer refuses an inherited FACTORY_HOME of another installation', () => {
  const { env, factory } = install();
  const home = env.HOME;
  const clean: Record<string, string | undefined> = { ...env };
  delete clean.FACTORY_HOME;
  const productRepo = join(factory, '..', 'product-source');
  const run = (script: string, extra: Record<string, string>) =>
    spawnSync('bash', [join(factory, 'scripts/factory', script)], {
      env: {
        ...clean,
        FACTORY_INSTALLATION: 'demo',
        FACTORY_PRODUCT_REPO: productRepo,
        ...extra,
      },
      encoding: 'utf8',
      timeout: 100_000,
    });
  const other = join(home, '.local/share/crewmill');
  mkdirSync(other, { recursive: true });
  const refused = run('install.sh', { FACTORY_HOME: other });
  expect(refused.status).not.toBe(0);
  expect(refused.stderr).toContain('unset FACTORY_HOME');
  expect(readInstallations(home).installations).toEqual([]);
  expect(existsSync(join(other, 'app'))).toBe(false);
  // Once it is installed, its other installers refuse the same foreign home, and a foreign
  // installation home or checkout, before they read or write anything.
  expect(run('install.sh', {}).status).toBe(0);
  const foreign = {
    FACTORY_HOME: other,
    FACTORY_INSTALLATION_HOME: other,
    FACTORY_PRODUCT_DIR: join(other, 'product'),
  };
  for (const script of [
    'install.sh',
    'dashboard/install.sh',
    'fleet/install.sh',
    'cost/install.sh',
  ])
    for (const [name, value] of Object.entries(foreign)) {
      const result = run(script, { [name]: value });
      expect(result.status, `${script} ${name}`).not.toBe(0);
      expect(result.stderr, `${script} ${name}`).toContain(`unset ${name}`);
    }
  // The reinstall that was refused changed nothing of the default installation's.
  expect(existsSync(join(other, 'app'))).toBe(false);
  // Its own home and checkout are not foreign.
  const own = join(home, '.local/share/crewmill-demo');
  expect(
    run('install.sh', {
      FACTORY_HOME: own,
      FACTORY_INSTALLATION_HOME: own,
      FACTORY_PRODUCT_DIR: join(own, 'product'),
    }).status,
  ).toBe(0);
});

/** The wrappers `crewmill` and `crewmill-demo` run a stub `node` that says what it was given. */
test('a command of one installation is not taken back to the installation of the session that runs it', () => {
  const { env, factory } = install();
  const home = env.HOME;
  const clean: Record<string, string | undefined> = { ...env };
  delete clean.FACTORY_HOME;
  const productRepo = join(factory, '..', 'product-source');
  for (const name of [undefined, 'demo']) {
    const result = spawnSync(
      'bash',
      [join(factory, 'scripts/factory/install.sh')],
      {
        env: {
          ...clean,
          FACTORY_PRODUCT_REPO: productRepo,
          ...(name ? { FACTORY_INSTALLATION: name } : {}),
        },
        encoding: 'utf8',
        timeout: 100_000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
  }
  const stubs = join(home, 'stubs');
  mkdirSync(stubs);
  standIn(
    join(stubs, 'node'),
    '#!/bin/sh\necho "home=$FACTORY_HOME inst=${FACTORY_INSTALLATION-none} ih=${FACTORY_INSTALLATION_HOME-none} project=${FACTORY_PROJECT_ID-none}"\n',
  );
  const callWith = (command: string, more: Record<string, string>) =>
    spawnSync(join(home, '.local/bin', command), ['x'], {
      env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: home, ...more },
      encoding: 'utf8',
    }).stdout.trim();
  const defaultHome = join(home, '.local/share/crewmill');
  const demoHome = join(home, '.local/share/crewmill-demo');
  // From a project session of the default installation, `crewmill-demo` stays in demo.
  expect(
    callWith('crewmill-demo', {
      FACTORY_INSTALLATION_HOME: defaultHome,
      FACTORY_PROJECT_ID: 'shop',
      FACTORY_INSTALLATION: 'other',
    }),
  ).toBe(`home=${demoHome} inst=demo ih=none project=none`);
  // From a project session of demo, `crewmill` stays in the default installation.
  expect(
    callWith('crewmill', {
      FACTORY_INSTALLATION_HOME: demoHome,
      FACTORY_PROJECT_ID: 'blog',
      FACTORY_INSTALLATION: 'demo',
    }),
  ).toBe(`home=${defaultHome} inst=none ih=none project=none`);
  // A session of the same installation keeps its project.
  expect(
    callWith('crewmill-demo', {
      FACTORY_INSTALLATION_HOME: demoHome,
      FACTORY_PROJECT_ID: 'blog',
    }),
  ).toBe(`home=${demoHome} inst=demo ih=${demoHome} project=blog`);
});

test('an installation name that is not one stops the installer before anything is made', () => {
  const { env, factory } = install();
  const clean: Record<string, string | undefined> = { ...env };
  delete clean.FACTORY_HOME;
  const result = spawnSync(
    'bash',
    [join(factory, 'scripts/factory/install.sh')],
    {
      env: {
        ...clean,
        FACTORY_INSTALLATION: '../evil',
        FACTORY_PRODUCT_REPO: join(factory, '..', 'product-source'),
      },
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('an installation name is');
  expect(existsSync(join(env.HOME, '.local'))).toBe(false);
  expect(existsSync(join(env.HOME, 'Library'))).toBe(false);
});

test('an install that fails leaves no registry entry and no settings behind', () => {
  const { env, factory } = install();
  const clean: Record<string, string | undefined> = { ...env };
  delete clean.FACTORY_HOME;
  const run = (script: string, name: string) =>
    spawnSync('bash', [join(factory, script)], {
      env: { ...clean, FACTORY_INSTALLATION: name },
      encoding: 'utf8',
      timeout: 60_000,
    });
  // No product repository to install from.
  const main = run('scripts/factory/install.sh', 'demo');
  expect(main.status).not.toBe(0);
  expect(existsSync(join(env.HOME, '.config/crewmill'))).toBe(false);
  // No app to serve a dashboard from.
  const dashboard = run('scripts/factory/dashboard/install.sh', 'demo');
  expect(dashboard.status).not.toBe(0);
  expect(existsSync(join(env.HOME, '.config'))).toBe(false);
});

test('a name that would make another installation’s command is refused by the command installer', () => {
  const { env, factory } = install();
  const home = join(env.HOME, 'home');
  mkdirSync(home, { recursive: true });
  const result = spawnSync(
    'bash',
    [join(factory, 'scripts/factory/install-commands.sh'), home],
    {
      env: { ...env, FACTORY_INSTALLATION: 'task-demo' },
      encoding: 'utf8',
    },
  );
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('not an installation name');
  expect(existsSync(join(env.HOME, '.local/bin'))).toBe(false);
});

test('install.sh installs the product packages only for a product with a pnpm lockfile', () => {
  const { root, bin, env, execute, git } = install();
  const calls = join(root, 'pnpm.calls');
  // The fixture's pnpm stand-in, which also writes down each call and its folder.
  stub(
    bin,
    'pnpm',
    `echo "$PWD | $*" >>${JSON.stringify(calls)}\n${PNPM_STAND_IN}`,
  );
  const product = join(root, 'product-source');
  const productCalls = () =>
    (existsSync(calls) ? readFileSync(calls, 'utf8') : '')
      .split('\n')
      .filter((line) => line.includes(join(env.FACTORY_HOME, 'product')));

  const bare = execute('scripts/factory/install.sh');
  expect(bare.status, bare.stderr).toBe(0);
  expect(bare.stdout).toContain(
    `install.sh: ${join(env.FACTORY_HOME, 'product')} has no pnpm-lock.yaml, so no product packages are installed`,
  );
  expect(productCalls()).toEqual([]);

  writeFileSync(join(product, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  git(product, 'add', 'pnpm-lock.yaml');
  git(product, 'commit', '-qm', 'lockfile');
  git(product, 'push', '-q', 'origin', 'HEAD');
  const locked = execute('scripts/factory/install.sh');
  expect(locked.status, locked.stderr).toBe(0);
  // From inside the product checkout, as Corepack needs, whatever the caller's folder.
  expect(productCalls()).toEqual([
    `${join(env.FACTORY_HOME, 'product')} | install --frozen-lockfile --prefer-offline`,
  ]);
});
