import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { describe, expect, test, vi } from 'vitest';
import { FACTORY_JOB_PREFIX } from '../project.ts';
import { productDirectory } from '../project-bootstrap.ts';
import { projectFixture } from './project-fixture.ts';
import { folder, install, scripts, stub } from './product-pin-fixture.ts';
import { appProductLines } from '../watch-probes.ts';

// Issue 2616 (G6): the factory's jobs load the product only from the checkout
// beside the app, which update.sh keeps at origin/main, never from a `product`
// folder or link that somebody made inside the app.
vi.setConfig({ testTimeout: 60_000 });

describe('which product checkout is loaded', () => {
  const layout = (app: string, ...made: string[]) => {
    const home = folder();
    for (const path of made) mkdirSync(join(home, path), { recursive: true });
    return { home, checkout: join(home, app) };
  };

  test('the installed app reads the product beside it, whatever is inside it', () => {
    const { home, checkout } = layout('app', 'app/product', 'product');
    expect(productDirectory(checkout, {})).toBe(join(home, 'product'));
  });

  test('a development or CI checkout reads the product inside it', () => {
    const { checkout } = layout('factory', 'factory/product', 'product');
    expect(productDirectory(checkout, {})).toBe(join(checkout, 'product'));
  });

  test('a checkout with no product inside it reads the one beside it', () => {
    const { home, checkout } = layout('factory', 'factory', 'product');
    expect(productDirectory(checkout, {})).toBe(join(home, 'product'));
  });

  test('FACTORY_PRODUCT_DIR wins', () => {
    const { checkout } = layout('app', 'app/product', 'product');
    expect(productDirectory(checkout, { FACTORY_PRODUCT_DIR: '/named' })).toBe(
      '/named',
    );
  });
});

describe('a product inside the app', () => {
  const KINDS: [string, (path: string, home: string) => void][] = [
    ['a link', (path, home) => symlinkSync(join(home, 'product'), path)],
    ['a link to nothing', (path, home) => symlinkSync(join(home, 'no'), path)],
    ['a folder', (path) => mkdirSync(path)],
  ];

  /** A factory home with the real tick.sh; update.sh and node say when they run. */
  function home() {
    const root = folder();
    const app = join(root, 'app/scripts/factory');
    mkdirSync(app, { recursive: true });
    projectFixture(join(root, 'product'));
    symlinkSync(
      join(scripts, '../node_modules'),
      join(root, 'app/node_modules'),
    );
    for (const file of [
      'tick.sh',
      'project-env.sh',
      'project-cli.ts',
      'project-bootstrap.ts',
      'legacy-installation.ts',
      'installation.ts',
      'project-file.ts',
      'project-operations.ts',
      'model-routes.ts',
      'project-roles.ts',
      'project.schema.json',
      'project.ts',
    ])
      cpSync(join(scripts, 'factory', file), join(app, file));
    const ran = join(root, 'ran');
    writeFileSync(join(app, 'update.sh'), `echo update >> "${ran}"\n`);
    const bin = join(root, 'bin');
    stub(
      bin,
      'node',
      `if [ "\${3##*/}" = project-cli.ts ]; then exec "$FACTORY_TEST_NODE" "$@"; fi\necho node >> "${ran}"`,
    );
    const tick = () =>
      spawnSync('bash', [join(app, 'tick.sh')], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: process.env.HOME!,
          FACTORY_HOME: root,
          FACTORY_TEST_NODE: process.execPath,
        },
        encoding: 'utf8',
      });
    return { root, ran, tick };
  }

  test.each(KINDS)(
    'stops the collect tick before it runs anything: %s',
    (...row) => {
      const [, make] = row;
      const { root, ran, tick } = home();
      const inside = join(root, 'app/product');
      make(inside, root);
      const result = tick();
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`${inside} exists`);
      expect(existsSync(ran)).toBe(false);
      // Left for a person: it may be somebody's checkout.
      expect(readdirSync(join(root, 'app'))).toContain('product');
    },
  );

  test('the stopped tick still keeps the log short: it writes to it every 2 minutes', () => {
    const { root, tick } = home();
    mkdirSync(join(root, 'app/product'));
    const log = join(root, 'collect.log');
    writeFileSync(log, `${'x'.repeat(999)}\n`.repeat(2_100));
    expect(tick().status).toBe(1);
    expect(readFileSync(log, 'utf8').split('\n')).toHaveLength(2_001);
  });

  test('without one the tick runs', () => {
    const { ran, tick } = home();
    expect(tick().status).toBe(0);
    expect(readFileSync(ran, 'utf8')).toContain('node');
  });

  test.each(KINDS)('is an INCIDENT line of the watch: %s', (...row) => {
    const [, make] = row;
    const { root } = home();
    expect(appProductLines(root)).toEqual([]);
    make(join(root, 'app/product'), root);
    expect(appProductLines(root)).toEqual([
      'INCIDENT app-product-checkout app:product present 0',
    ]);
  });

  test('crewmill watch prints the line', () => {
    const { root } = home();
    mkdirSync(join(root, 'app/product'));
    const output = execFileSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        join(scripts, 'factory/factory.ts'),
        'watch',
      ],
      {
        env: {
          PATH: process.env.PATH!,
          HOME: root,
          FACTORY_HOME: root,
          FACTORY_PRODUCT_DIR: join(root, 'product'),
        },
        encoding: 'utf8',
      },
    );
    expect(output).toContain(
      'INCIDENT app-product-checkout app:product present 0\n',
    );
  });
});

test('failed initial dependency provisioning leaves no published app or candidate', () => {
  const { bin, env, execute } = install();
  stub(bin, 'pnpm', 'exit 17');

  const result = execute('scripts/factory/install.sh');
  expect(result.status, result.error?.message ?? result.stderr).toBe(17);
  expect(readdirSync(env.FACTORY_HOME).sort()).toEqual(['product']);
  expect(readdirSync(join(env.HOME, 'Library/LaunchAgents'))).toEqual([]);
});

test('reinstall loads settings from the helper shipped with the newly published app', () => {
  const { root, factory, git, env, run } = install();
  const installer = 'scripts/factory/install.sh';
  run(installer);

  const app = join(env.FACTORY_HOME, 'app');
  expect(lstatSync(app).isSymbolicLink()).toBe(true);
  expect(existsSync(join(env.FACTORY_HOME, 'app-previous'))).toBe(false);
  const previous = git(app, 'rev-parse', 'HEAD').trim();
  const helper = join(factory, 'scripts/factory/project-env.sh');
  const projectCli = join(factory, 'scripts/factory/project-cli.ts');
  const initialHelper = readFileSync(helper, 'utf8');
  const tracedHelper = (release: string) =>
    initialHelper.replace(
      'load_factory_project() {',
      `load_factory_project() {\n  printf '%s\\n' '${release} helper' >> "$FACTORY_TEST_INSTALL_TRACE"`,
    );
  writeFileSync(helper, tracedHelper('candidate'));
  writeFileSync(
    projectCli,
    `import { appendFileSync } from 'node:fs';

if (process.argv[2] === 'shell') {
  appendFileSync(process.env.FACTORY_TEST_INSTALL_TRACE!, 'candidate settings\\n');
}
` + readFileSync(projectCli, 'utf8'),
  );
  git(factory, 'commit', '-qam', 'New factory settings and shell helper');
  const candidate = git(factory, 'rev-parse', 'HEAD').trim();
  // Advance the bare repository made by this fixture, using only local paths.
  const fixtureOrigin = join(root, 'factory-source.git');
  git(fixtureOrigin, 'fetch', '-q', factory, 'HEAD');
  git(fixtureOrigin, 'update-ref', 'refs/heads/main', candidate);
  git(factory, 'checkout', '-q', '--detach', previous);
  writeFileSync(helper, tracedHelper('previous'));

  run(installer);
  expect(git(app, 'rev-parse', 'HEAD').trim()).toBe(candidate);
  expect(
    git(join(env.FACTORY_HOME, 'app-previous'), 'rev-parse', 'HEAD').trim(),
  ).toBe(previous);
  expect(readFileSync(env.FACTORY_TEST_INSTALL_TRACE, 'utf8')).toBe(
    'candidate helper\ncandidate settings\n',
  );
  const collect = join(
    env.HOME,
    `Library/LaunchAgents/${FACTORY_JOB_PREFIX}collect.plist`,
  );
  expect(readFileSync(collect, 'utf8')).toContain(
    `<string>${app}/scripts/factory/tick.sh</string>`,
  );
  const wrapper = join(env.HOME, '.local/bin/crewmill');
  expect(readFileSync(wrapper, 'utf8')).toContain(
    `exec node --disable-warning=ExperimentalWarning --experimental-strip-types ${app}/scripts/factory/factory.ts "$@"`,
  );
});
