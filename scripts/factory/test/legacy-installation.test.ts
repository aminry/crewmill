import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  legacyInstallation,
  loadLegacyInstallation,
  loadLegacyScratch,
  repositoryAfterRename,
} from '../legacy-installation.ts';
import { registerInstallation } from '../installation-registry.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';

const factoryRepo = 'acme/crewmill';
const filename = '.factory/legacy-installation.json';

function setReviewed(checkout: string) {
  fixtureGit(checkout, 'add', '.factory');
  fixtureGit(checkout, 'commit', '-qm', 'Review compatibility change');
  fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
}

test('the reviewed declaration controls the exact repository alias and installation paths', () => {
  const checkout = projectFixture(testTempDir('legacy-project-'));
  const settings = loadLegacyInstallation(checkout)!;
  expect(settings).toEqual({
    home: '.local/share/old-factory',
    configDir: '.config/old-factory',
    jobPrefix: 'com.acme.old-factory-',
    repo: 'acme/old-factory',
  });
  const home = testTempDir('legacy-home-');
  const env = {
    ...process.env,
    HOME: home,
    FACTORY_PRODUCT_DIR: checkout,
    FACTORY_HOME: join(home, settings.home),
  };
  const read = (verb: string, envOverride = env) =>
    execFileSync(
      'node',
      ['--experimental-strip-types', 'scripts/factory/project-cli.ts', verb],
      { env: envOverride, encoding: 'utf8' },
    )
      .trimEnd()
      .split('\t');

  expect(read('bootstrap')).toEqual([
    '.local/share/crewmill',
    'ci.yml',
    settings.home,
  ]);
  expect(read('shell').slice(0, 3)).toEqual([
    settings.home,
    settings.configDir + '/dashboard.json',
    settings.jobPrefix,
  ]);
  expect(
    read('shell', {
      ...env,
      FACTORY_HOME: join(home, '.local/share/crewmill'),
    }).slice(0, 3),
  ).toEqual([
    '.local/share/crewmill',
    '.config/crewmill/dashboard.json',
    'io.github.crewmill.',
  ]);
  expect(repositoryAfterRename(factoryRepo, settings.repo, factoryRepo)).toBe(
    factoryRepo,
  );
  expect(
    repositoryAfterRename('Acme/Crewmill', 'ACME/OLD-FACTORY', 'ACME/CREWMILL'),
  ).toBe('Acme/Crewmill');
  expect(
    repositoryAfterRename('acme/new-factory', settings.repo, factoryRepo),
  ).toBe(settings.repo);
  expect(
    repositoryAfterRename(factoryRepo, 'acme/another-factory', factoryRepo),
  ).toBe('acme/another-factory');
});

test('the reader ignores the working tree and defaults a fresh checkout without a declaration', () => {
  const checkout = projectFixture(testTempDir('fresh-project-'));
  fixtureGit(checkout, 'rm', '-q', filename);
  setReviewed(checkout);
  writeFileSync(join(checkout, filename), JSON.stringify(legacyInstallation()));
  expect(loadLegacyInstallation(checkout)).toBeUndefined();
  const home = testTempDir('fresh-home-');
  const env = {
    ...process.env,
    HOME: home,
    FACTORY_HOME: join(home, '.local/share/old-factory'),
    FACTORY_PRODUCT_DIR: checkout,
  };
  const read = (...args: string[]) =>
    execFileSync('node', ['--experimental-strip-types', ...args], {
      env,
      encoding: 'utf8',
    }).replace(/\n$/, '');
  expect(
    read('scripts/factory/project-cli.ts', 'bootstrap').split('\t'),
  ).toEqual(['.local/share/crewmill', 'ci.yml', '']);
  expect(
    read('scripts/factory/project-cli.ts', 'shell').split('\t').slice(0, 3),
  ).toEqual([
    '.local/share/crewmill',
    '.config/crewmill/dashboard.json',
    'io.github.crewmill.',
  ]);
  expect(
    read(
      '--input-type=module',
      '-e',
      "import { repositoryAfterRename } from './scripts/factory/legacy-installation.ts';" +
        "console.log(repositoryAfterRename('acme/crewmill', 'acme/old-factory', 'acme/crewmill'));",
    ),
  ).toBe('acme/old-factory');
});

test('the reader refuses a declaration pointing outside managed locations or kept as a symlink', () => {
  const checkout = projectFixture(testTempDir('bad-legacy-'));
  writeFileSync(
    join(checkout, filename),
    JSON.stringify({
      ...legacyInstallation(),
      home: '.local/share/../outside',
    }),
  );
  setReviewed(checkout);
  expect(() => loadLegacyInstallation(checkout)).toThrow(
    'invalid compatibility settings',
  );
  writeFileSync(
    join(checkout, filename),
    JSON.stringify({
      ...legacyInstallation(),
      unexpected: 'value',
    }),
  );
  setReviewed(checkout);
  expect(() => loadLegacyInstallation(checkout)).toThrow(
    'invalid compatibility settings',
  );
  fixtureGit(checkout, 'rm', '-q', filename);
  symlinkSync('project.yml', join(checkout, filename));
  setReviewed(checkout);
  expect(() => loadLegacyInstallation(checkout)).toThrow(
    'must be a regular data file',
  );
});

test('a malformed project declaration does not stop installation and project routing', () => {
  const checkout = projectFixture(testTempDir('broken-project-routing-'));
  writeFileSync(join(checkout, filename), 'broken JSON');
  setReviewed(checkout);
  const home = testTempDir('broken-project-home-');
  registerInstallation('review', join(home, 'review'), home);
  const bin = join(home, '.local/bin');
  mkdirSync(bin, { recursive: true });
  standIn(
    join(bin, 'crewmill-review'),
    '#!/bin/sh\nprintf "routed %s\\n" "$1"\n',
  );
  const run = (...args: string[]) =>
    spawnSync(
      'node',
      ['--experimental-strip-types', 'scripts/factory/factory.ts', ...args],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          FACTORY_HOME: join(home, 'instance'),
          FACTORY_PRODUCT_DIR: checkout,
        },
      },
    );
  const routed = run('--installation', 'review', 'probe');
  expect(routed.status, routed.stderr).toBe(0);
  expect(routed.stdout.trim()).toBe('routed probe');
  const projects = run('project', 'list');
  expect(projects.status, projects.stderr).toBe(0);
  expect(projects.stdout).toContain('one project');
  const installations = run('installations', 'list', '--json');
  expect(installations.status, installations.stderr).toBe(0);
  expect(
    JSON.parse(installations.stdout).map(({ name }: { name: string }) => name),
  ).toEqual(['default', 'review']);
});

test('project operations refuse a malformed declaration without creating state', () => {
  const checkout = projectFixture(testTempDir('broken-project-operation-'));
  writeFileSync(join(checkout, filename), '{}');
  setReviewed(checkout);
  const home = join(testTempDir('broken-operation-home-'), 'factory');
  const result = spawnSync(
    'node',
    ['--experimental-strip-types', 'scripts/factory/project-cli.ts', 'shell'],
    {
      env: {
        ...process.env,
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: checkout,
      },
      encoding: 'utf8',
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('invalid compatibility settings');
  expect(result.stdout).toBe('');
  expect(existsSync(home)).toBe(false);
});

test.each([
  { home: '.local/share/crewmill' },
  { home: '.local/share/crewmill-shop' },
  { repo: factoryRepo },
  { configDir: '.config/crewmill' },
  { configDir: '.config/crewmill-shop' },
  { jobPrefix: 'io.github.crewmill.' },
  { jobPrefix: 'io.github.crewmill-' },
  { jobPrefix: 'io.github.crewmill-shop.' },
  { jobPrefix: 'io.github.acme.crewmill.' },
  { jobPrefix: 'io.github.acme.crewmill-shop.' },
])(
  'rejects a legacy declaration overlapping an active name %j',
  (collision) => {
    const checkout = projectFixture(testTempDir('legacy-name-collision-'));
    writeFileSync(
      join(checkout, filename),
      JSON.stringify({ ...legacyInstallation(), ...collision }),
    );
    setReviewed(checkout);
    expect(() =>
      loadLegacyInstallation(checkout, factoryRepo.toUpperCase()),
    ).toThrow('overlaps an active factory name');
  },
);

test('a name that only starts like the factory’s is another installation’s own', () => {
  const checkout = projectFixture(testTempDir('legacy-near-name-'));
  const near = {
    home: '.local/share/crewmill2',
    configDir: '.config/crewmill2',
    jobPrefix: 'io.github.crewmill2.',
  };
  writeFileSync(
    join(checkout, filename),
    JSON.stringify({ ...legacyInstallation(), ...near }),
  );
  setReviewed(checkout);
  expect(loadLegacyInstallation(checkout)).toMatchObject(near);
});

test('the legacy factory repository cannot alias the product repository', () => {
  const checkout = projectFixture(testTempDir('legacy-repository-collision-'));
  writeFileSync(
    join(checkout, filename),
    JSON.stringify({ ...legacyInstallation(), repo: 'acme/shop' }),
  );
  setReviewed(checkout);
  const result = spawnSync(
    'node',
    ['--experimental-strip-types', 'scripts/factory/project-cli.ts', 'shell'],
    {
      env: { ...process.env, FACTORY_PRODUCT_DIR: checkout },
      encoding: 'utf8',
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    'legacy factory repository must differ from the product repository',
  );
});

const scratchFilename = '.factory/legacy-scratch.json';
const shopScratch = {
  root: '.cache/shop-scratch',
  marker: '.shop-factory-scratch-root',
};

test('the legacy scratch reader requires a declaration on the reviewed branch', () => {
  const checkout = projectFixture(testTempDir('reviewed-scratch-'));
  const target = join(checkout, scratchFilename);
  writeFileSync(target, JSON.stringify(shopScratch));
  expect(loadLegacyScratch(checkout)).toEqual([]);
  setReviewed(checkout);
  writeFileSync(
    target,
    JSON.stringify({ root: '/elsewhere', marker: '.unreviewed' }),
  );
  expect(loadLegacyScratch(checkout)).toEqual([shopScratch]);
});

test('the legacy scratch reader keeps the root of each earlier rename in a list', () => {
  const checkout = projectFixture(testTempDir('listed-scratch-'));
  const earlier = { root: '.cache/shop-older', marker: '.shop-older-root' };
  writeFileSync(
    join(checkout, scratchFilename),
    JSON.stringify([shopScratch, earlier]),
  );
  setReviewed(checkout);
  expect(loadLegacyScratch(checkout)).toEqual([shopScratch, earlier]);
});

test.each([
  { root: '.cache/../outside' },
  { marker: '../outside' },
  { marker: 'no-leading-dot' },
  { extra: true },
])('refuses an invalid reviewed scratch declaration %j', (invalid) => {
  const checkout = projectFixture(testTempDir('invalid-scratch-'));
  const declared = { ...shopScratch, ...invalid };
  for (const contents of [declared, [shopScratch, declared]]) {
    writeFileSync(join(checkout, scratchFilename), JSON.stringify(contents));
    setReviewed(checkout);
    expect(() => loadLegacyScratch(checkout)).toThrow(
      'contains invalid scratch settings',
    );
  }
});

test('refuses a symlinked legacy scratch declaration on the reviewed branch', () => {
  const checkout = projectFixture(testTempDir('linked-scratch-'));
  symlinkSync('legacy-installation.json', join(checkout, scratchFilename));
  setReviewed(checkout);
  expect(() => loadLegacyScratch(checkout)).toThrow(
    'must be a regular data file',
  );
});
