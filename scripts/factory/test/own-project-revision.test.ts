import { execFileSync, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { ownProjectRevision } from '../project-bootstrap.ts';
import { loadProjectSnapshot } from '../project-file.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
  writeProjectYaml,
} from './project-fixture.ts';

const FACTORY_URL = 'https://github.com/acme/factory.git';

/**
 * A product checkout whose default branch has moved one commit past the app:
 * the newer project file lacks a field the running app requires, as a landing
 * that drops a field leaves it until its release is installed.
 */
function moved(productUrl = FACTORY_URL) {
  const root = testTempDir('own-project-');
  const product = projectFixture(join(root, 'product'));
  const app = join(root, 'app');
  execFileSync('git', ['clone', '--quiet', product, app]);
  const installed = fixtureGit(app, 'rev-parse', 'HEAD');
  fixtureGit(app, 'remote', 'set-url', 'origin', FACTORY_URL);
  fixtureGit(product, 'remote', 'add', 'origin', productUrl);
  const next = parse(defaultProjectYaml()) as { product: { repo?: string } };
  delete next.product.repo;
  writeProjectYaml(product, stringify(next));
  fixtureGit(product, 'commit', '--quiet', '-am', 'The next release');
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return { product, app, installed };
}

test("the factory's own project is read at the installed app's commit", () => {
  const { product, app, installed } = moved();
  expect(() => loadProjectSnapshot(product)).toThrow(/product\.repo/);
  const revision = ownProjectRevision(product, app);
  expect(revision).toEqual({ branch: 'main', commit: installed });
  expect(loadProjectSnapshot(product, revision).commit).toBe(installed);
});

test('another project is read at its default branch', () => {
  const { product, app } = moved('https://github.com/acme/shop.git');
  expect(ownProjectRevision(product, app)).toBeUndefined();
});

test('an app commit the default branch does not hold leaves the default branch', () => {
  const { product, app } = moved();
  // A development checkout: its commit is on no branch of the product.
  fixtureGit(app, 'commit', '--quiet', '--allow-empty', '-m', 'Local work');
  expect(ownProjectRevision(product, app)).toBeUndefined();
});

test('an app at the default branch reads it as before', () => {
  const { product, app } = moved();
  fixtureGit(app, 'fetch', '--quiet', product, 'HEAD');
  fixtureGit(app, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
  expect(ownProjectRevision(product, app)).toBeUndefined();
});

test("the project loader reads the factory's own project at the running app's commit", () => {
  // A checkout of this repository one commit past the running app, as update.sh
  // leaves it while that commit's CI runs: its project file lacks a field the
  // app requires.
  const app = resolve(import.meta.dirname, '../../..');
  const product = join(testTempDir('own-project-loader-'), 'product');
  execFileSync('git', [
    'clone',
    '--quiet',
    '--shared',
    '--no-checkout',
    app,
    product,
  ]);
  fixtureGit(
    product,
    'remote',
    'set-url',
    'origin',
    fixtureGit(app, 'remote', 'get-url', 'origin'),
  );
  const installed = fixtureGit(app, 'rev-parse', 'HEAD');
  const next = parse(
    fixtureGit(app, 'show', `${installed}:.factory/project.yml`),
  ) as { product: { repo?: string } };
  delete next.product.repo;
  const blob = execFileSync(
    'git',
    ['-C', product, 'hash-object', '-w', '--stdin'],
    {
      input: stringify(next),
      encoding: 'utf8',
    },
  ).trim();
  fixtureGit(product, 'read-tree', installed);
  fixtureGit(
    product,
    'update-index',
    '--cacheinfo',
    `100644,${blob},.factory/project.yml`,
  );
  const tree = fixtureGit(product, 'write-tree');
  const moved = fixtureGit(
    product,
    'commit-tree',
    tree,
    '-p',
    installed,
    '-m',
    'The next release',
  );
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', moved);
  fixtureGit(
    product,
    'symbolic-ref',
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/main',
  );
  expect(() => loadProjectSnapshot(product)).toThrow(/product\.repo/);

  const loaded = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      join(app, 'scripts/factory/project-cli.ts'),
      'shell',
    ],
    {
      env: { ...process.env, FACTORY_PRODUCT_DIR: product },
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
  expect(loaded.stderr).toBe('');
  expect(loaded.status).toBe(0);
});
