import { spawn } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { fixtureGit, projectFixture } from './project-fixture.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  installationsCommand,
  realInstallationDeps,
} from '../installations-command.ts';
import {
  checkInstallationName,
  commandNames,
  installationName,
  InstallationError,
  jobPrefixWithName,
  pathsWithName,
  withName,
} from '../installation.ts';
import {
  DEFAULT_PORTS,
  nextPorts,
  parseInstallations,
  readInstallations,
  refuseRealSettings,
  registerInstallation,
  registryFile,
  unregisterInstallation,
} from '../installation-registry.ts';

describe('the name of an installation', () => {
  test.each(['demo', 'example', 'a', 'team-2', 'x1-y2-z3'])(
    'accepts %s',
    (name) => {
      expect(checkInstallationName(name)).toBe(name);
    },
  );

  test.each([
    '',
    'Demo',
    '2demo',
    '-demo',
    'demo-',
    'de--mo',
    'de_mo',
    'de.mo',
    'de/mo',
    '../x',
    'a'.repeat(25),
    'default',
    'app',
    'task',
    'slots',
    'installations',
    'task-demo',
    'task-',
  ])('refuses %j', (name) => {
    expect(() => checkInstallationName(name)).toThrow(InstallationError);
  });

  test('comes from FACTORY_INSTALLATION, and is none when that is unset or empty', () => {
    expect(installationName({})).toBeUndefined();
    expect(installationName({ FACTORY_INSTALLATION: '' })).toBeUndefined();
    expect(installationName({ FACTORY_INSTALLATION: 'demo' })).toBe('demo');
    expect(() => installationName({ FACTORY_INSTALLATION: 'a b' })).toThrow(
      InstallationError,
    );
  });
});

describe('the names a named installation uses', () => {
  const base = {
    home: '.local/share/crewmill',
    configDir: '.config/crewmill',
    dashboardConfig: '.config/crewmill/dashboard.json',
    heavySlots: '.cache/crewmill/heavy',
    scratch: '.cache/crewmill',
  };

  test('carry the name on the home, the settings and the dashboard settings, and share the machine-wide folders', () => {
    expect(pathsWithName(base, 'demo')).toEqual({
      home: '.local/share/crewmill-demo',
      configDir: '.config/crewmill-demo',
      dashboardConfig: '.config/crewmill-demo/dashboard.json',
      heavySlots: base.heavySlots,
      scratch: base.scratch,
    });
  });

  test('leave a dashboard settings file outside the settings folder where it is', () => {
    expect(
      pathsWithName(
        { ...base, dashboardConfig: '.elsewhere/dashboard.json' },
        'demo',
      ).dashboardConfig,
    ).toBe('.elsewhere/dashboard.json');
  });

  test('carry the name on the launchd label prefix, which ends in a dot', () => {
    expect(jobPrefixWithName('io.github.crewmill.', 'demo')).toBe(
      'io.github.crewmill-demo.',
    );
    expect(jobPrefixWithName('com.acme.old-factory-', 'demo')).toBe(
      'com.acme.old-factory-demo-',
    );
  });

  test('never equal the default installation’s, so nothing is shared', () => {
    const named = pathsWithName(base, 'demo');
    expect(named.home).not.toBe(base.home);
    expect(named.configDir).not.toBe(base.configDir);
    expect(withName('a/b', 'x')).toBe('a/b-x');
    expect(commandNames()).toEqual({
      cli: 'crewmill',
      task: 'crewmill-task',
    });
    expect(commandNames('demo')).toEqual({
      cli: 'crewmill-demo',
      task: 'crewmill-task-demo',
    });
  });
});

const entry = (
  name: string,
  port: number,
  tailnetPort: number,
  tailnetHttpsPort: number,
) => ({
  name,
  home: `/x/${name}`,
  port,
  tailnetPort,
  tailnetHttpsPort,
});

describe('the registry of installations', () => {
  const text = (installations: unknown[]) =>
    JSON.stringify({ version: 1, installations });

  test('is read when valid', () => {
    expect(
      parseInstallations(text([entry('demo', 8797, 8892, 8446)])).installations,
    ).toHaveLength(1);
  });

  test.each([
    ['not json', '{'],
    ['a wrong version', JSON.stringify({ version: 2, installations: [] })],
    ['an unknown key', JSON.stringify({ version: 1, installations: [], x: 1 })],
    ['no list', JSON.stringify({ version: 1 })],
    ['a bad name', text([entry('Demo', 8797, 8892, 8446)])],
    [
      'a relative home',
      text([{ ...entry('demo', 8797, 8892, 8446), home: 'x' }]),
    ],
    ['a bad port', text([entry('demo', 0, 8892, 8446)])],
    [
      'an unknown entry key',
      text([{ ...entry('demo', 8797, 8892, 8446), a: 1 }]),
    ],
    [
      'a duplicate name',
      text([entry('demo', 8797, 8892, 8446), entry('demo', 8798, 8893, 8447)]),
    ],
    [
      'a shared port',
      text([entry('a', 8797, 8892, 8446), entry('b', 8797, 8893, 8447)]),
    ],
    [
      'a port the default installation uses',
      text([entry('a', DEFAULT_PORTS.port, 8892, 8446)]),
    ],
  ])('is refused with %s', (_, input) => {
    expect(() => parseInstallations(input)).toThrow(InstallationError);
  });

  test('hands out the lowest free ports, never the default installation’s or one in use', () => {
    expect(nextPorts({ version: 1, installations: [] })).toEqual({
      port: 8797,
      tailnetPort: 8892,
      tailnetHttpsPort: 8446,
    });
    expect(
      nextPorts({
        version: 1,
        installations: [
          entry('a', 8797, 8892, 8446),
          entry('b', 8798, 8893, 8447),
        ],
      }),
    ).toEqual({ port: 8799, tailnetPort: 8894, tailnetHttpsPort: 8448 });
    // A port freed in the middle is used again.
    expect(
      nextPorts({
        version: 1,
        installations: [entry('b', 8798, 8893, 8447)],
      }),
    ).toEqual({ port: 8797, tailnetPort: 8892, tailnetHttpsPort: 8446 });
  });

  test('refuses a second installation that takes an https port twice, or the default’s', () => {
    expect(() =>
      parseInstallations(
        text([entry('a', 8797, 8892, 8446), entry('b', 8798, 8893, 8446)]),
      ),
    ).toThrow(/tailnetHttpsPort 8446 is already used/);
    expect(() =>
      parseInstallations(
        text([entry('a', 8797, 8892, DEFAULT_PORTS.tailnetHttpsPort)]),
      ),
    ).toThrow(/tailnetHttpsPort 8445 is already used/);
  });

  test('refuses a dashboard port that another installation uses as its tailnet port', () => {
    expect(() =>
      parseInstallations(
        text([entry('a', 8797, 8892, 8446), entry('b', 8892, 8893, 8447)]),
      ),
    ).toThrow(/port 8892 is already used/);
    expect(() =>
      parseInstallations(text([entry('a', 8797, DEFAULT_PORTS.port, 8446)])),
    ).toThrow(/already used/);
  });

  test('hands out ports that the registry can be read back with, whatever is taken', () => {
    // Another installation sits on the ports the next one would take first.
    const registry = {
      version: 1 as const,
      installations: [entry('a', 8892, 8797, 8446)],
    };
    const next = nextPorts(registry);
    expect(next).toEqual({
      port: 8798,
      tailnetPort: 8893,
      tailnetHttpsPort: 8447,
    });
    expect(() =>
      parseInstallations(
        text([...registry.installations, { name: 'b', home: '/x/b', ...next }]),
      ),
    ).not.toThrow();
  });

  test('records an installation once, keeps its ports when it is installed again, and refuses it at another home', () => {
    const home = testTempDir('installations-');
    const first = registerInstallation('demo', '/x/demo', home);
    expect(first).toEqual(entry('demo', 8797, 8892, 8446));
    expect(registerInstallation('demo', '/x/demo', home)).toEqual(first);
    expect(() => registerInstallation('demo', '/y/demo', home)).toThrow(
      /already lives at \/x\/demo/,
    );
    const second = registerInstallation('other', '/x/other', home);
    expect([second.port, second.tailnetPort, second.tailnetHttpsPort]).toEqual([
      8798, 8893, 8447,
    ]);
    expect(
      readInstallations(home).installations.map(({ name }) => name),
    ).toEqual(['demo', 'other']);
  });

  test('is private to its owner', () => {
    const home = testTempDir('installations-mode-');
    registerInstallation('demo', '/x/demo', home);
    expect(statSync(registryFile(home)).mode & 0o777).toBe(0o600);
    expect(statSync(resolve(registryFile(home), '..')).mode & 0o777).toBe(
      0o700,
    );
    expect(
      readdirSync(resolve(registryFile(home), '..')).filter((n) =>
        n.endsWith('.tmp'),
      ),
    ).toEqual([]);
  });

  test('frees the ports of an installation that is removed', () => {
    const home = testTempDir('installations-free-');
    registerInstallation('a', '/x/a', home);
    registerInstallation('b', '/x/b', home);
    expect(unregisterInstallation('a', home)).toBe(true);
    expect(unregisterInstallation('a', home)).toBe(false);
    expect(registerInstallation('c', '/x/c', home).port).toBe(8797);
  });

  test('has none before the first, and nothing to remove', () => {
    const home = testTempDir('installations-none-');
    expect(readInstallations(home).installations).toEqual([]);
    expect(unregisterInstallation('a', home)).toBe(false);
    expect(existsSync(registryFile(home))).toBe(false);
  });

  test('gives each of several installations made at once its own ports', async () => {
    const home = testTempDir('installations-race-');
    const module = resolve(import.meta.dirname, '../installations-command.ts');
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    const codes = await Promise.all(
      names.map(
        (name) =>
          new Promise<number | null>((done) => {
            const child = spawn(
              process.execPath,
              [
                '--disable-warning=ExperimentalWarning',
                '--experimental-strip-types',
                '--input-type=module',
                '-e',
                `import { installationsCommand, realInstallationDeps } from ${JSON.stringify(module)};
process.exitCode = installationsCommand(['register', ${JSON.stringify(name)}, '/x/${name}'], { ...realInstallationDeps(), home: ${JSON.stringify(home)} });`,
              ],
              { stdio: 'ignore' },
            );
            child.on('close', done);
          }),
      ),
    );
    expect(codes).toEqual(names.map(() => 0));
    const { installations } = readInstallations(home);
    expect(installations.map(({ name }) => name).sort()).toEqual(names);
    expect(new Set(installations.map(({ port }) => port)).size).toBe(
      names.length,
    );
    expect(
      new Set(installations.map(({ tailnetPort }) => tailnetPort)).size,
    ).toBe(names.length);
  });

  test('writes the dashboard settings once when the same installation is installed at once', async () => {
    const home = testTempDir('installations-config-race-');
    const config = resolve(home, '.config/crewmill-demo/dashboard.json');
    const module = resolve(import.meta.dirname, '../installations-command.ts');
    const codes = await Promise.all(
      Array.from(
        { length: 6 },
        () =>
          new Promise<number | null>((done) => {
            const child = spawn(
              process.execPath,
              [
                '--disable-warning=ExperimentalWarning',
                '--experimental-strip-types',
                '--input-type=module',
                '-e',
                `import { installationsCommand, realInstallationDeps } from ${JSON.stringify(module)};
process.exitCode = installationsCommand(['register', 'demo', '/x/demo', '--dashboard-config', ${JSON.stringify(config)}], { ...realInstallationDeps(), home: ${JSON.stringify(home)}, out: () => undefined });`,
              ],
              { stdio: 'ignore' },
            );
            child.on('close', done);
          }),
      ),
    );
    expect(codes).toEqual([0, 0, 0, 0, 0, 0]);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toMatchObject({
      port: 8797,
    });
    expect(readInstallations(home).installations).toHaveLength(1);
  });

  test('never shows a half-written dashboard settings file to a concurrent install (issue 4913)', async () => {
    // The first install used to create the file and then write it: an install that
    // looked in between read an empty file, called it invalid settings and exited 1.
    // The window is microseconds on a fast disk, so every child here writes slowly:
    // a write opens its file, waits, then writes, as a loaded CI disk can.
    const home = testTempDir('installations-config-window-');
    const config = resolve(home, '.config/crewmill-demo/dashboard.json');
    const module = resolve(import.meta.dirname, '../installations-command.ts');
    const slowWrites = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
fs.writeFileSync = (path, data, options) => {
  const fd = fs.openSync(path, options?.flag ?? 'w', options?.mode);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  try { fs.writeSync(fd, data); } finally { fs.closeSync(fd); }
};
syncBuiltinESMExports();`;
    const codes = await Promise.all(
      Array.from(
        { length: 4 },
        () =>
          new Promise<number | null>((done) => {
            const child = spawn(
              process.execPath,
              [
                '--disable-warning=ExperimentalWarning',
                '--experimental-strip-types',
                '--input-type=module',
                '-e',
                `${slowWrites}
const { installationsCommand, realInstallationDeps } = await import(${JSON.stringify(module)});
process.exitCode = installationsCommand(['register', 'demo', '/x/demo', '--dashboard-config', ${JSON.stringify(config)}], { ...realInstallationDeps(), home: ${JSON.stringify(home)}, out: () => undefined });`,
              ],
              { stdio: 'ignore' },
            );
            child.on('close', done);
          }),
      ),
    );
    expect(codes).toEqual([0, 0, 0, 0]);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toMatchObject({
      port: 8797,
    });
  });

  test('two installations never share one home, nor does a named one take the default home', () => {
    const home = testTempDir('inst-homes-');
    registerInstallation('one', join(home, 'shared'), home);
    expect(() =>
      registerInstallation('two', join(home, 'shared'), home),
    ).toThrow(/another installation/);
    expect(() =>
      registerInstallation('two', join(home, 'shared', '.'), home),
    ).toThrow(/another installation/);
    for (const own of ['.local/share/crewmill', '.local/share/old-factory'])
      expect(() => registerInstallation('two', join(home, own), home)).toThrow(
        /default installation's home/,
      );
    expect(
      readInstallations(home).installations.map((one) => one.name),
    ).toEqual(['one']);
    const entry = (name: string) => ({
      name,
      home: '/x/shared',
      port: name === 'a' ? 8797 : 8798,
      tailnetPort: name === 'a' ? 8892 : 8893,
      tailnetHttpsPort: name === 'a' ? 8446 : 8447,
    });
    expect(() =>
      parseInstallations(
        JSON.stringify({ version: 1, installations: [entry('a'), entry('b')] }),
      ),
    ).toThrow(/home of another installation/);
  });

  test('a refused dashboard settings path leaves nothing in the registry', () => {
    const home = testTempDir('inst-refused-config-');
    const err: string[] = [];
    const code = installationsCommand(
      [
        'register',
        'demo',
        '/x/demo',
        '--dashboard-config',
        join(userInfo().homedir, '.config/crewmill-demo/dashboard.json'),
      ],
      {
        ...realInstallationDeps(),
        home,
        err: (line) => err.push(line),
        out: () => undefined,
      },
    );
    expect(code).toBe(1);
    expect(readInstallations(home).installations).toEqual([]);
    expect(existsSync(registryFile(home))).toBe(false);
  });

  test('never writes the settings of the real home under a test', () => {
    const real = userInfo().homedir;
    expect(() => registerInstallation('demo', '/x/demo', real)).toThrow(
      /real settings/,
    );
    expect(() => unregisterInstallation('demo', real)).toThrow(/real settings/);
  });

  test('refuses the real settings through a link, a missing folder, or a thin environment', () => {
    const real = userInfo().homedir;
    const link = join(testTempDir('inst-link-'), 'home');
    symlinkSync(real, link);
    expect(() => registerInstallation('demo', '/x/demo', link, {})).toThrow(
      /real settings/,
    );
    expect(() => unregisterInstallation('demo', link, {})).toThrow(
      /real settings/,
    );
    // A named installation's settings folder and a file not there yet are the real settings too.
    expect(() =>
      refuseRealSettings(
        join(real, '.config/crewmill-demo/new/dashboard.json'),
      ),
    ).toThrow(/real settings/);
    expect(() =>
      refuseRealSettings(join(link, '.local/share/crewmill-demo')),
    ).toThrow(/real settings/);
    // Another folder of the real home is not guarded.
    expect(() => refuseRealSettings(join(real, '.config/other'))).not.toThrow();
  });

  test('guards another installation and its distinct config after the app is removed', () => {
    const home = testTempDir('inst-retired-settings-');
    const root = join(home, '.local/share/other-factory');
    const checkout = projectFixture(join(root, 'product'));
    const config = join(home, '.config/other-controls');
    writeFileSync(join(root, 'events.jsonl'), '');
    writeFileSync(
      join(checkout, '.factory/legacy-installation.json'),
      JSON.stringify({
        home: '.local/share/other-factory',
        configDir: '.config/other-controls',
        jobPrefix: 'com.acme.other-factory-',
        repo: 'acme/other-factory',
      }),
    );
    fixtureGit(checkout, 'add', '.factory');
    fixtureGit(checkout, 'commit', '-qm', 'Reviewed installation aliases');
    fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    vi.stubEnv('HOME', home);
    try {
      expect(() => refuseRealSettings(join(root, 'projects.json'), {})).toThrow(
        /real settings/,
      );
      expect(() =>
        refuseRealSettings(join(config, 'dashboard.json'), {}),
      ).toThrow(/real settings/);
      expect(existsSync(config)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('a dashboard settings path in the real settings is refused, and nothing is written', () => {
    const home = testTempDir('inst-dash-real-');
    const config = join(
      userInfo().homedir,
      '.config/crewmill-never-made/dashboard.json',
    );
    const err: string[] = [];
    const code = installationsCommand(
      ['register', 'demo', '/x/demo', '--dashboard-config', config],
      {
        ...realInstallationDeps(),
        home,
        err: (line) => err.push(line),
        out: () => undefined,
      },
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toMatch(/real settings/);
    expect(existsSync(config)).toBe(false);
  });

  test.each([true, ['demo'], 7, null])(
    'refuses an installation whose name is %j, not a string',
    (name) => {
      const text = JSON.stringify({
        version: 1,
        installations: [
          {
            name,
            home: '/x',
            port: 8797,
            tailnetPort: 8892,
            tailnetHttpsPort: 8446,
          },
        ],
      });
      expect(() => parseInstallations(text)).toThrow(/name must be a string/);
    },
  );
});
