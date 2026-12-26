// How many Git runs a start of the CLI makes before the command does anything,
// counted through a stand-in `git` on PATH that logs each run and hands it to
// the real one (issue 292).
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { defaultBranch } from '../project-bootstrap.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';

const APP = resolve(import.meta.dirname, '../../..');
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], {
  encoding: 'utf8',
}).trim();

/** A folder whose `git` logs its arguments to `runs.log` and runs the real Git. */
function countingGit() {
  const bin = testTempDir('git-runs-');
  standIn(
    join(bin, 'git'),
    `#!/bin/sh\necho "$*" >> "$(dirname -- "$0")/runs.log"\nexec ${REAL_GIT} "$@"\n`,
  );
  const log = join(bin, 'runs.log');
  return {
    bin,
    runs: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8').split('\n').filter(Boolean)
        : [],
  };
}

function run(
  file: string,
  args: string[],
  env: { bin: string; product: string },
) {
  return spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      join(APP, 'scripts/factory', file),
      ...args,
    ],
    {
      env: {
        ...process.env,
        PATH: `${env.bin}:${process.env.PATH ?? ''}`,
        FACTORY_PRODUCT_DIR: env.product,
        FACTORY_HOME: testTempDir('git-runs-home-'),
      },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
}

/** The runs made in `folder` (`git -C <folder> ...`), without the shared options. */
const runsIn = (runs: string[], folder: string) =>
  runs
    .filter((run) => run.includes(`-C ${folder} `))
    .map((run) =>
      run.slice(run.indexOf(`-C ${folder} `) + `-C ${folder} `.length).trim(),
    );

test('crewmill --version runs Git once, for the commit it names', () => {
  const git = countingGit();
  const result = run('factory.ts', ['--version'], {
    bin: git.bin,
    product: join(testTempDir('git-runs-none-'), 'missing'),
  });
  expect([result.status, result.stderr]).toEqual([0, '']);
  expect(git.runs()).toEqual([
    `--no-replace-objects -C ${APP} rev-parse --short=12 HEAD`,
  ]);
});

// `project-cli.ts shell` is the settings load alone, which every command,
// wrapper and job start makes before it does anything (project-env.sh).
test("a project's settings load reads the default branch once, and both files at its tip", () => {
  const product = exampleProjectCheckout(
    join(testTempDir('git-runs-product-'), 'product'),
  );
  const tip = fixtureGit(product, 'rev-parse', 'refs/remotes/origin/main');
  const git = countingGit();
  const result = run('project-cli.ts', ['shell'], { bin: git.bin, product });
  expect([result.status, result.stderr]).toEqual([0, '']);
  const runs = git.runs();
  // Every Git run of the load. Before issue 292 it was 12: the default branch
  // was resolved twice with three runs each, and the app's origin read twice.
  expect(runsIn(runs, product)).toEqual([
    'rev-parse --show-toplevel refs/remotes/origin/HEAD^{commit} --symbolic-full-name refs/remotes/origin/HEAD --',
    'remote get-url origin',
    `ls-tree ${tip} -- .factory/project.yml`,
    expect.stringMatching(/^cat-file blob [0-9a-f]{40}$/),
    `ls-tree ${tip} -- .factory/legacy-installation.json`,
    `show ${tip}:.factory/legacy-installation.json`,
  ]);
  expect(runsIn(runs, APP)).toEqual(['remote get-url origin']);
  expect(runs).toHaveLength(7);
});

test("the factory's own project reads its file at the app's commit and its legacy file at the branch tip, from one branch read", () => {
  // A checkout of this repository one commit past the running app, as
  // update.sh leaves it while that commit's CI runs.
  const product = join(testTempDir('git-runs-own-'), 'product');
  execFileSync(REAL_GIT, [
    'clone',
    '--quiet',
    '--shared',
    '--no-checkout',
    APP,
    product,
  ]);
  fixtureGit(
    product,
    'remote',
    'set-url',
    'origin',
    fixtureGit(APP, 'remote', 'get-url', 'origin'),
  );
  const installed = fixtureGit(APP, 'rev-parse', 'HEAD');
  const moved = fixtureGit(
    product,
    'commit-tree',
    `${installed}^{tree}`,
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

  const git = countingGit();
  const result = run('project-cli.ts', ['shell'], { bin: git.bin, product });
  expect([result.status, result.stderr]).toEqual([0, '']);
  const runs = git.runs();
  expect(runsIn(runs, product)).toEqual([
    'rev-parse --show-toplevel refs/remotes/origin/HEAD^{commit} --symbolic-full-name refs/remotes/origin/HEAD --',
    'remote get-url origin',
    `merge-base --is-ancestor ${installed} ${moved}`,
    `ls-tree ${installed} -- .factory/project.yml`,
    expect.stringMatching(/^cat-file blob [0-9a-f]{40}$/),
    `ls-tree ${moved} -- .factory/legacy-installation.json`,
  ]);
  expect(runsIn(runs, APP)).toEqual([
    'remote get-url origin',
    'rev-parse --verify HEAD^{commit}',
  ]);
  expect(runs).toHaveLength(8);
});

test('the default branch is one Git run, and each way it cannot resolve is named as before', () => {
  const checkout = projectFixture(testTempDir('git-runs-branch-'));
  const tip = fixtureGit(checkout, 'rev-parse', 'HEAD');
  expect(defaultBranch(checkout)).toEqual({
    ref: 'refs/remotes/origin/main',
    branch: 'main',
    commit: tip,
  });

  const invalid = 'Missing or invalid Git checkout at ';
  const unresolved =
    'Cannot resolve the default-branch ref origin/HEAD in ' + checkout;
  expect(() => defaultBranch(join(checkout, 'missing'))).toThrow(invalid);
  expect(() => defaultBranch(join(checkout, '.factory'))).toThrow(invalid);
  // A file in the work tree named like the ref is no reason to refuse it.
  mkdirSync(join(checkout, 'refs/remotes/origin'), { recursive: true });
  writeFileSync(join(checkout, 'refs/remotes/origin/HEAD'), '');
  expect(defaultBranch(checkout).commit).toBe(tip);
  rmSync(join(checkout, 'refs'), { recursive: true });

  // origin/HEAD naming a branch outside origin, a plain ref, a branch that is
  // gone, and none at all.
  fixtureGit(
    checkout,
    'symbolic-ref',
    'refs/remotes/origin/HEAD',
    'refs/heads/main',
  );
  expect(() => defaultBranch(checkout)).toThrow(unresolved);
  fixtureGit(checkout, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
  fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/HEAD', tip);
  expect(() => defaultBranch(checkout)).toThrow(unresolved);
  fixtureGit(checkout, 'update-ref', '-d', 'refs/remotes/origin/HEAD');
  fixtureGit(
    checkout,
    'symbolic-ref',
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/gone',
  );
  expect(() => defaultBranch(checkout)).toThrow(unresolved);
  fixtureGit(checkout, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
  expect(() => defaultBranch(checkout)).toThrow(unresolved);
});
