import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { checkProductCheckout } from '../checkout-doctor.ts';
import { FACTORY_HOME } from '../project-bootstrap.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';
import { folder, scripts, stub } from './product-pin-fixture.ts';

afterEach(() => vi.unstubAllEnvs());

function setup() {
  const root = folder();
  const checkout = projectFixture(join(root, 'product'));
  fixtureGit(
    checkout,
    'remote',
    'add',
    'origin',
    'https://github.com/acme/widgets.git',
  );
  const bin = join(root, 'bin');
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  return { root, checkout, bin };
}

test.each(['ahead', 'identical'])(
  'accepts GitHub main comparison %s',
  (status) => {
    const { checkout, bin } = setup();
    stub(
      bin,
      'gh',
      `if [ "$6" = .default_branch ]; then echo main; else echo '${status}'; fi`,
    );
    const report = checkProductCheckout(checkout);
    expect(report.ok).toBe(true);
    expect(report.lines).toEqual([
      expect.stringContaining('owns its Git directory'),
      expect.stringContaining("is on GitHub's acme/widgets:main"),
    ]);
  },
);

test('refuses to verify a local default-branch pointer against the wrong GitHub branch', () => {
  const { checkout, bin } = setup();
  fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/candidate', 'HEAD');
  fixtureGit(
    checkout,
    'symbolic-ref',
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/candidate',
  );
  stub(bin, 'gh', '[ "$6" = .default_branch ] && echo main');
  const report = checkProductCheckout(checkout);
  expect(report.ok).toBe(false);
  expect(report.lines).toContain(
    `product ref: ERROR origin/HEAD in ${checkout} points to refs/remotes/origin/candidate, but GitHub's default branch for acme/widgets is main. Run git fetch origin and git remote set-head origin --auto in that checkout.`,
  );
});

test('rejects an origin with an invalid GitHub slug before making authenticated requests', () => {
  const { root, checkout, bin } = setup();
  fixtureGit(
    checkout,
    'remote',
    'set-url',
    'origin',
    'https://github.com/../widgets.git',
  );
  const sentinel = join(root, 'gh-called');
  stub(bin, 'gh', `touch '${sentinel}'`);
  const report = checkProductCheckout(checkout);
  expect(report.ok).toBe(false);
  expect(report.lines.join('\n')).toContain(
    'origin is not a valid GitHub repository',
  );
  expect(existsSync(sentinel)).toBe(false);
});

test('rejects a product checkout that has linked worktrees of its own', () => {
  const { root, checkout, bin } = setup();
  fixtureGit(
    checkout,
    'worktree',
    'add',
    '--quiet',
    '--detach',
    join(root, 'linked'),
  );
  stub(
    bin,
    'gh',
    'if [ "$6" = .default_branch ]; then echo main; else echo identical; fi',
  );
  const report = checkProductCheckout(checkout);
  expect(report.ok).toBe(false);
  expect(report.lines.join('\n')).toContain(
    'other worktrees share the Git directory',
  );
});

test('diagnoses a local scratch commit missing from GitHub when compare returns 404', () => {
  const { checkout, bin } = setup();
  fixtureGit(
    checkout,
    'commit',
    '--allow-empty',
    '-qm',
    'Local scratch commit',
  );
  const commit = fixtureGit(checkout, 'rev-parse', 'HEAD');
  fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', commit);
  stub(
    bin,
    'gh',
    `if [ "$6" = .default_branch ]; then echo main; exit 0; fi
echo 'gh: Not Found (HTTP 404)' >&2
exit 1`,
  );
  const report = checkProductCheckout(checkout);
  expect(report.ok).toBe(false);
  expect(report.lines.join('\n')).toContain(
    `refs/remotes/origin/main at ${commit} in ${checkout} is not on GitHub's acme/widgets:main`,
  );
});

test('reports an off-branch ref in a linked checkout even when its configuration aborts startup', () => {
  const { root, checkout, bin } = setup();
  const worktree = join(root, 'linked');
  fixtureGit(checkout, 'worktree', 'add', '--quiet', '--detach', worktree);
  const path = '.factory/legacy-installation.json';
  writeFileSync(
    join(worktree, path),
    JSON.stringify({
      home: FACTORY_HOME,
      configDir: '.config/old-factory',
      jobPrefix: 'com.acme.old-factory-',
      repo: 'acme/old-factory',
    }),
  );
  fixtureGit(worktree, 'add', path);
  fixtureGit(worktree, 'commit', '-qm', 'Contract scratch merge');
  const commit = fixtureGit(worktree, 'rev-parse', 'HEAD');
  fixtureGit(worktree, 'update-ref', 'refs/remotes/origin/main', commit);
  stub(
    bin,
    'gh',
    `if [ "$1 $2 $3 $4 $5 $6" = 'api --hostname github.com repos/acme/widgets --jq .default_branch' ]; then
  echo main
  exit 0
fi
[ "$1 $2 $3 $4 $5 $6" = 'api --hostname github.com repos/acme/widgets/compare/${commit}...main?per_page=1 --jq .status' ] || exit 99
printf 'diverged\\n'`,
  );
  const home = join(root, 'factory-home');
  mkdirSync(home);
  const run = (entry: string, ...args: string[]) =>
    spawnSync(
      process.execPath,
      ['--experimental-strip-types', join(scripts, 'factory', entry), ...args],
      {
        env: {
          ...process.env,
          HOME: home,
          FACTORY_HOME: home,
          FACTORY_PRODUCT_DIR: worktree,
        },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
  const before = fixtureGit(
    checkout,
    'for-each-ref',
    '--format=%(refname) %(objectname) %(symref)',
  );
  const diagnostic = run('factory.ts', 'doctor');
  expect(diagnostic.status).toBe(1);
  expect(diagnostic.stdout).toContain(
    `uses Git directory ${join(checkout, '.git')}`,
  );
  expect(diagnostic.stdout).toContain(
    `refs/remotes/origin/main at ${commit} in ${worktree} is not on GitHub's acme/widgets:main`,
  );
  expect(diagnostic.stderr).toContain('overlaps an active factory name');
  const startup = run('factory.ts', 'status');
  expect(startup.status).toBe(1);
  expect(startup.stderr).toContain(
    `at refs/remotes/origin/main (${commit}) in ${worktree}`,
  );
  expect(startup.stderr).toContain('git fetch origin');
  expect(
    fixtureGit(
      checkout,
      'for-each-ref',
      '--format=%(refname) %(objectname) %(symref)',
    ),
  ).toBe(before);
});
