import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { describe, expect, test, vi } from 'vitest';
import { FACTORY_JOB_PREFIX, PRODUCT } from '../project.ts';
import { productWorktreeRepository, programDirectory } from '../product.ts';
import { productDirectory } from '../project-bootstrap.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';
import {
  folder,
  HOST_TOOLS,
  PNPM_STAND_IN,
  install,
  installerTools,
  scripts,
  stub,
} from './product-pin-fixture.ts';
import { appProductLines } from '../watch-probes.ts';
import { MARKER, MARKER_TEXT } from '../scratch.ts';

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
      'compile-cache.ts',
      'legacy-installation.ts',
      'installation.ts',
      'project-file.ts',
      'project-defaults.ts',
      'project-operations.ts',
      'commit-identity.ts',
      'entry-point.ts',
      'local-settings.ts',
      'model-routes.ts',
      'project-roles.ts',
      'review-policy.ts',
      'role-reminders.ts',
      'watch-routes.ts',
      'project.schema.json',
      'project.ts',
    ])
      cpSync(join(scripts, 'factory', file), join(app, file));
    cpSync(
      join(scripts, 'ci/check-commit-identities.ts'),
      join(app, '../ci/check-commit-identities.ts'),
    );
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

// A project's contract suite runs these installers, the factory's and the
// project's fleet hook, through install() on CI slots whose image has neither
// lsof nor aws (runs 10216373079 and 10218344011). So a tool an installer only
// looks up must be a stand-in, and only the tools it runs come from the host.
const resolvesToStandIn = (
  { bin, env }: ReturnType<typeof install>,
  tools: Iterable<string>,
) => {
  for (const tool of [...tools].filter((tool) => !HOST_TOOLS.has(tool)))
    expect([
      tool,
      spawnSync('sh', ['-c', `command -v ${tool}`], { env, encoding: 'utf8' })
        .stdout,
    ]).toEqual([tool, `${join(bin, tool)}\n`]);
};

test("every tool a factory installer requires is a stand-in or one it runs, so the host's image does not matter", () => {
  const installers = execFileSync(
    'git',
    ['ls-files', 'scripts/factory/install.sh', 'scripts/factory/*/install.sh'],
    { cwd: join(scripts, '..'), encoding: 'utf8' },
  )
    .split('\n')
    .filter(Boolean);
  const required = new Set(
    installers.flatMap((installer) =>
      installerTools(readFileSync(join(scripts, '..', installer), 'utf8')),
    ),
  );
  expect(required).toContain('lsof');
  // Each runtime's commands, which the installers look up through
  // `runtime_tools`, are stand-ins too.
  expect(required).toContain('paseo');
  expect(required).toContain('claude');
  resolvesToStandIn(install(), required);
});

test("a tool the project's fleet hook requires is a stand-in too", () => {
  const source = folder();
  mkdirSync(join(source, 'scripts/ops/fleet'), { recursive: true });
  mkdirSync(join(source, 'scripts/ci'), { recursive: true });
  writeFileSync(
    join(source, 'scripts/ops/fleet/install.sh'),
    '#!/usr/bin/env bash\nif true; then\n  for tool in node example-cloud-cli gh; do\n    command -v "$tool"\n  done\nfi\n',
  );
  writeFileSync(join(source, 'scripts/ci/entry-point.mjs'), '');
  writeFileSync(join(source, 'scripts/ci/queue-cancellation.ts'), '');
  resolvesToStandIn(install(source), ['example-cloud-cli', 'gh']);
});

test('failed initial dependency provisioning leaves no published app or candidate', () => {
  const { bin, env, execute, factory, run } = install();
  // A fresh installer checkout has no packages until the app is provisioned.
  rmSync(join(factory, 'node_modules'));
  stub(bin, 'pnpm', 'exit 17');

  const result = execute('scripts/factory/install.sh');
  expect(result.status, result.error?.message ?? result.stderr).toBe(17);
  expect(readdirSync(env.FACTORY_HOME).sort()).toEqual(['product']);
  const agents = join(env.HOME, 'Library/LaunchAgents');
  expect(existsSync(agents) ? readdirSync(agents) : []).toEqual([]);
  stub(bin, 'pnpm', PNPM_STAND_IN);
  run('scripts/factory/install.sh');
  const program = programDirectory({}, join(env.FACTORY_HOME, 'product'))!;
  expect(readdirSync(join(program, 'handover'))).toEqual([]);
});

test('a fresh install separates product refs and retains its source program root', () => {
  const { root, git, env, run } = install();
  run('scripts/factory/install.sh');
  const source = join(root, 'product-source');
  const checkout = join(env.FACTORY_HOME, 'product');
  expect(git(checkout, 'rev-parse', '--git-common-dir').trim()).toBe('.git');
  expect(
    git(checkout, 'config', '--local', '--get', 'crewmill.programRoot').trim(),
  ).toBe(source);
  const before = git(checkout, 'rev-parse', 'origin/main');
  git(source, 'commit', '--allow-empty', '-qm', 'Scratch candidate');
  git(source, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  expect(git(checkout, 'rev-parse', 'origin/main')).toBe(before);
  expect(git(checkout, 'rev-parse', 'HEAD')).toBe(before);
});

test('first install refuses linked program and exclude paths, then retries with an existing ignore rule', () => {
  const { root, env, execute, run } = install();
  const source = join(root, 'product-source');
  const program = join(source, PRODUCT.programDir);
  const exclude = join(source, '.git/info/exclude');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  mkdirSync(join(program, '..'), { recursive: true });
  symlinkSync(outside, program);
  const installer = 'scripts/factory/install.sh';
  expect(execute(installer).stderr).toContain(
    'refused a link in the program directory',
  );
  expect(readdirSync(outside)).toEqual([]);
  rmSync(program);
  const target = join(outside, 'exclude');
  writeFileSync(target, '# untouched\n');
  rmSync(exclude, { force: true });
  symlinkSync(target, exclude);
  expect(execute(installer).stderr).toContain(
    'refused a link in the Git exclude path',
  );
  expect(readFileSync(target, 'utf8')).toBe('# untouched\n');
  rmSync(exclude);
  writeFileSync(exclude, '# local\n');
  writeFileSync(join(source, '.gitignore'), `/${PRODUCT.programDir}/\n`);
  run(installer);
  expect(readFileSync(exclude, 'utf8')).toBe('# local\n');
  expect(existsSync(join(program, 'handover'))).toBe(true);
  expect(existsSync(join(env.FACTORY_HOME, 'app'))).toBe(true);
});

test('a project cannot initialize its program inside Git metadata', () => {
  const { root, execute } = install();
  const source = join(root, 'product-source');
  const config = join(source, '.factory/project.yml');
  const yaml = readFileSync(config, 'utf8').replace(
    /^ {2}programDir: .*$/m,
    '',
  );
  writeFileSync(
    config,
    yaml.replace('\nproduct:\n', '\nproduct:\n  programDir: .git/private\n'),
  );
  fixtureGit(source, 'commit', '-qam', 'Invalid private path');
  fixtureGit(source, 'push', '-q', 'origin', 'HEAD:main');
  expect(execute('scripts/factory/install.sh').stderr).toContain(
    'expected a relative program directory',
  );
  expect(existsSync(join(source, '.git/private'))).toBe(false);
});

test('only a fresh install initializes the private handovers', () => {
  const { root, git, env, run, bin } = install();
  const source = join(root, 'product-source');
  const installer = 'scripts/factory/install.sh';
  run(installer);
  const program = programDirectory({}, join(env.FACTORY_HOME, 'product'))!;
  const handover = join(program, 'handover');
  expect(readdirSync(handover)).toEqual([]);
  for (const path of [program, handover])
    expect(statSync(path).mode & 0o777).toBe(0o700);
  const scratch = join(root, 'scratch');
  mkdirSync(scratch, { mode: 0o700 });
  writeFileSync(join(scratch, MARKER), MARKER_TEXT);
  const lead = 'aaaaaaaa-1111-2222-3333-444444444444';
  writeFileSync(
    join(env.FACTORY_HOME, 'roster.md'),
    `## Roster\n\n| Role | Agent ID | Model |\n| --- | --- | --- |\n| Lead | ${lead} | Test |\n`,
  );
  stub(bin, 'paseo', `echo '[{"id":"${lead}","status":"idle"}]'`);
  stub(bin, 'lsof', 'printf "n%s\\n" "$PWD"');
  stub(bin, 'ps', 'exit 0');
  const paseoHome = join(root, 'paseo');
  mkdirSync(join(paseoHome, 'agents'), { recursive: true });
  const tick = (job: string) =>
    spawnSync(
      'bash',
      [join(env.FACTORY_HOME, 'app/scripts/factory', job, 'tick.sh')],
      {
        encoding: 'utf8',
        env: {
          ...env,
          FACTORY_SCRATCH: scratch,
          PASEO_HOME: paseoHome,
          FACTORY_SWEEP: 'dry',
          VITEST: 'true',
        },
      },
    );
  for (const job of ['backup', 'sweep']) {
    const result = tick(job);
    expect(result.status, result.stderr || result.stdout).toBe(0);
  }
  writeFileSync(join(handover, 'seat.md'), 'private');
  expect(git(source, 'status', '--porcelain')).toBe('');
  rmSync(program, { recursive: true });
  run(installer);
  expect(existsSync(program)).toBe(false);
  rmSync(join(env.FACTORY_HOME, 'scratch-sweep.json'), { force: true });
  expect(tick('backup').status).toBe(1);
  // Simulate the next due wake following reinstallation. A recent start
  // skips before the CLI can check the missing program handovers.
  const stamp = join(env.FACTORY_HOME, 'scratch-sweep.start');
  expect(readFileSync(stamp, 'utf8')).toMatch(/^[1-9]\d+ 0\n$/);
  writeFileSync(stamp, String(Math.floor(Date.now() / 1000) - 3600) + ' 0\n');
  expect(tick('sweep').status).toBe(1);
  const failed = readFileSync(stamp, 'utf8');
  expect(failed).toMatch(/^[1-9]\d+ 1\n$/);
  const early = tick('sweep');
  expect(early.status).toBe(1);
  expect(early.stdout + early.stderr).toBe('');
  expect(readFileSync(stamp, 'utf8')).toBe(failed);
});

test('an interrupted product setup does not publish an incomplete clone', () => {
  const { bin, env, execute, run } = install();
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  stub(
    bin,
    'git',
    `if [ "$3 $4" = 'remote set-head' ]; then exit 87; fi
exec '${git}' "$@"`,
  );
  const installer = 'scripts/factory/install.sh';
  expect(execute(installer).status).toBe(87);
  expect(readdirSync(env.FACTORY_HOME)).toEqual([]);
  stub(bin, 'git', `exec '${git}' "$@"`);
  run(installer);
  expect(existsSync(join(env.FACTORY_HOME, 'product/.git'))).toBe(true);
});

test('a separate clone retains the private program and builder repository and protects both checkouts from sweeps', () => {
  const root = folder();
  const home = join(root, 'home');
  const factoryHome = join(root, 'installation');
  const source = projectFixture(join(root, 'source'));
  const checkout = join(root, 'factory-product');
  const linked = join(root, 'linked');
  fixtureGit(root, 'clone', '--quiet', '--no-local', source, checkout);
  fixtureGit(source, 'worktree', 'add', '--quiet', '--detach', linked);

  expect(productWorktreeRepository(checkout)).toBe(checkout);
  expect(programDirectory({}, checkout)).toBe(
    join(checkout, PRODUCT.programDir),
  );
  expect(productWorktreeRepository(linked)).toBe(linked);
  expect(programDirectory({}, linked)).toBe(join(source, PRODUCT.programDir));
  fixtureGit(checkout, 'config', '--local', 'crewmill.programRoot', source);
  expect(programDirectory({}, checkout)).toBe(join(source, PRODUCT.programDir));
  expect(
    fixtureGit(
      productWorktreeRepository(checkout),
      'worktree',
      'list',
      '--porcelain',
    ),
  ).toContain(`worktree ${linked}`);

  mkdirSync(home);
  mkdirSync(factoryHome);
  const otherPaseo = join(root, 'paseo');
  mkdirSync(join(otherPaseo, 'agents'), { recursive: true });
  const runSweep = (verb: string, scratch: string, path = process.env.PATH) =>
    spawnSync(
      process.execPath,
      ['--experimental-strip-types', join(scripts, 'factory/factory.ts'), verb],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          PATH: path,
          HOME: home,
          PASEO_HOME: otherPaseo,
          FACTORY_HOME: factoryHome,
          FACTORY_PRODUCT_DIR: checkout,
          FACTORY_PRODUCT_CHECKOUT: join(root, 'operator-checkout'),
          FACTORY_PASEO_WORKTREES: join(root, 'paseo-worktrees'),
          FACTORY_SCRATCH: scratch,
          FACTORY_SWEEP: 'dry',
          FACTORY_WORKSPACE_SWEEP: 'dry',
          VITEST: 'true',
        },
      },
    );
  for (const protectedCheckout of [source, checkout]) {
    for (const verb of ['sweep', 'workspace-sweep']) {
      const result = runSweep(
        verb,
        join(protectedCheckout, 'would-be-scratch'),
      );
      expect(result.status, result.stderr || result.stdout).toBe(1);
      expect(result.stdout).toMatch(
        /REFUSED: .*checkout|REFUSED: .*protected folder/,
      );
    }
  }

  const scratch = join(root, 'scratch');
  const bin = join(root, 'bin');
  const trace = join(root, 'worktree-queries');
  const lead = 'aaaaaaaa-1111-2222-3333-444444444444';
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  mkdirSync(scratch, { mode: 0o700 });
  writeFileSync(join(scratch, MARKER), MARKER_TEXT);
  writeFileSync(
    join(factoryHome, 'roster.md'),
    `## Roster\n\n| Role | Agent ID | Model |\n| --- | --- | --- |\n| Lead | ${lead} | Test |\n`,
  );
  stub(
    bin,
    'paseo',
    `if [ "$1" = workspace ]; then
  echo '[{"workspaceId":"wks_test","cwd":"${linked}"}]'
else
  echo '[{"id":"${lead}","status":"idle"}]'
fi`,
  );
  stub(bin, 'lsof', 'printf "n%s\\n" "$PWD"');
  stub(bin, 'ps', 'exit 0');
  stub(
    bin,
    'git',
    `if [ "$3 $4 $5" = 'worktree list --porcelain' ]; then
  printf '%s\\n' "$2" >> '${trace}'
  exit 71
fi
exec '${git}' "$@"`,
  );
  for (const verb of ['sweep', 'workspace-sweep']) {
    const result = runSweep(verb, scratch, `${bin}:${process.env.PATH}`);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout).toContain('the git worktrees could not be read');
  }
  expect(readFileSync(trace, 'utf8').trim().split('\n')).toEqual([
    source,
    source,
  ]);

  fixtureGit(checkout, 'config', '--local', 'crewmill.programRoot', 'relative');
  expect(() => productWorktreeRepository(checkout)).toThrow(
    'Expected an absolute',
  );
  expect(programDirectory({}, checkout)).toBeNull();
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
