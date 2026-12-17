// The example project is the project the factory's own tests and CI run
// against, so these tests prove the factory runs each piece the project
// declares: its settings, app, input command and operator command.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { gitEnvironment, PRODUCT_DIR } from '../project-bootstrap.ts';
import setup from '../../testing/example-project.ts';
import { PRODUCT } from '../project.ts';
import { guardedPaths, readPlans, stagingBudget } from '../project-input.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';

describe('the example project', () => {
  test('names a project that is not a real one', () => {
    expect(PRODUCT.repo).toBe('acme/shop');
    expect(PRODUCT.name).toBe('Acme Shop');
  });

  test('runs the shop app from the staged project checkout', () => {
    const run = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        "import { cartTotal } from './src/shop.mjs'; console.log(cartTotal([125, 275]));",
      ],
      { cwd: PRODUCT_DIR, encoding: 'utf8' },
    );
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('400');
  });

  test('starts the factory CLI for a project without self-hosted runners', () => {
    const root = testTempDir('example-project-hosted-ci-');
    const settings = parse(defaultProjectYaml());
    settings.runner.hosts = [];
    settings.ops.watchProbes = [];
    const checkout = projectFixture(join(root, 'product'), stringify(settings));
    const run = spawnSync(
      process.execPath,
      [join(import.meta.dirname, '../factory.ts'), 'status'],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH!,
          HOME: root,
          FACTORY_HOME: join(root, 'state'),
          FACTORY_PRODUCT_DIR: checkout,
          VITEST: '1',
        },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('Factory status at');
  });

  test('its plans command lists the milestones, epics, tasks and criteria of its plan file', () => {
    const [plan] = readPlans(join(PRODUCT_DIR, PRODUCT.plansDir));
    const tasks = plan!.milestones.flatMap((milestone) =>
      milestone.epics.flatMap((epic) => epic.tasks),
    );
    expect(plan!.milestones.map(({ code }) => code)).toEqual(['0', '2a', '2b']);
    expect(tasks.map(({ id }) => id)).toEqual([
      '0-INF-03',
      '2a-E1-01',
      '2b-E3-04',
      '2b-E4-15',
    ]);
    expect(
      tasks.flatMap(({ acceptance }) => acceptance.map(({ id }) => id)),
    ).toEqual([
      '0-INF-03.AC1',
      '0-INF-03.AC2',
      '0-INF-03.AC3',
      '2a-E1-01.AC1',
      '2a-E1-01.AC2',
      '2b-E3-04.AC1',
      '2b-E3-04.AC2',
      '2b-E4-15.AC1',
      '2b-E4-15.AC2',
      '2b-E4-15.AC3',
    ]);
  });

  test('its guarded-paths command guards the CI, ops and project settings paths only', () => {
    expect(guardedPaths(['.github/workflows/ci.yml'])).toBe(true);
    expect(guardedPaths(['.factory/project.yml'])).toBe(true);
    expect(guardedPaths(['scripts/ops/release.sh'])).toBe(true);
    expect(guardedPaths(['src/shop.ts', 'docs/plans/example.json'])).toBe(
      false,
    );
    expect(guardedPaths(['src/shop.ts', 'scripts/ci/check.ts'])).toBe(true);
  });

  test('its staging-budget command says there is no budget', () => {
    expect(stagingBudget()).toBeNull();
  });

  test('its operator command is the one the release wrapper runs', () => {
    const home = testTempDir('example-project-home-');
    const run = (...args: string[]) =>
      spawnSync(
        'bash',
        [join(import.meta.dirname, '../../program/release.sh'), ...args],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH!,
            HOME: home,
            FACTORY_HOME: join(home, 'factory'),
            FACTORY_PRODUCT_DIR: PRODUCT_DIR,
          },
        },
      );
    const plan = run('plan', 'abc', '--name', 'x');
    expect(plan.status).toBe(0);
    expect(plan.stderr).toContain('nothing to release');
    const usage = run();
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('usage: release.sh');
  });
});

describe('the setup that stages the example project', () => {
  const git = (directory: string, ...args: string[]) =>
    execFileSync('git', ['-C', directory, ...args], {
      encoding: 'utf8',
      env: gitEnvironment(),
    }).trim();

  const staged = (env: Record<string, string | undefined>) => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, env);
      for (const [name, value] of Object.entries(env))
        if (value === undefined) delete process.env[name];
      setup();
      return process.env.FACTORY_PRODUCT_DIR!;
    } finally {
      for (const name of Object.keys(process.env))
        if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  };

  test('ignores a project the environment names, so a test never runs a real project', () => {
    const real = testTempDir('example-project-real-');
    writeFileSync(join(real, 'marker'), 'a real project');
    const checkout = staged({
      FACTORY_PRODUCT_DIR: real,
    });
    expect(checkout).not.toBe(real);
    expect(existsSync(join(checkout, 'marker'))).toBe(false);
    expect(existsSync(join(checkout, '.factory/project.yml'))).toBe(true);
    expect(dirname(checkout)).toBe(tmpdir());
  });

  test('stages a new checkout every time', () => {
    expect(staged({})).not.toBe(staged({}));
  });

  test('touches no repository that Git variables of the caller name', () => {
    // As when a Git hook or a rebase --exec runs the tests.
    const other = testTempDir('example-project-other-');
    git(other, 'init', '--quiet', '--initial-branch=main');
    const before = git(other, 'for-each-ref');
    const checkout = staged({
      GIT_DIR: join(other, '.git'),
      GIT_WORK_TREE: other,
      GIT_INDEX_FILE: join(other, '.git', 'index'),
    });
    expect(git(other, 'for-each-ref')).toBe(before);
    expect(git(other, 'status', '--porcelain')).toBe('');
    expect(git(checkout, 'rev-parse', '--abbrev-ref', 'origin/HEAD')).toBe(
      'origin/main',
    );
    expect(git(checkout, 'rev-parse', '--show-toplevel')).toBe(
      realpathSync(checkout),
    );
  });
});

describe('the Vitest configuration', () => {
  type Project = {
    test: {
      name: string;
      include: string[];
      exclude?: string[];
      sequence?: { groupOrder: number };
      globalSetup?: string[];
    };
  };
  const configured = async (contract: boolean) => {
    const saved = process.env.FACTORY_CONTRACT;
    if (contract) process.env.FACTORY_CONTRACT = '1';
    else delete process.env.FACTORY_CONTRACT;
    try {
      vi.resetModules();
      const config = (await import('../../../vitest.config.ts')) as {
        default: { test: { globalSetup: string[]; projects: Project[] } };
      };
      return config.default.test;
    } finally {
      if (saved === undefined) delete process.env.FACTORY_CONTRACT;
      else process.env.FACTORY_CONTRACT = saved;
    }
  };

  const projects = async (contract: boolean) =>
    (await configured(contract)).projects.map(({ test }) => test);

  const names = async (contract: boolean) =>
    (await projects(contract)).map(({ name }) => name);

  test('runs the hermetic set alone, so it never shares a process with a real project', async () => {
    expect(await names(false)).toEqual(['factory', 'factory-clock-bounded']);
  });

  test('runs the contract set alone when asked', async () => {
    expect(await names(true)).toEqual(['contract']);
  });

  test('runs the clock-bounded files by themselves, after every other file', async () => {
    const [rest, bounded] = await projects(false);
    expect(bounded!.include).toEqual([
      'scripts/factory/test/app-release.test.ts',
      'scripts/factory/test/update.test.ts',
    ]);
    for (const file of bounded!.include) {
      expect(existsSync(join(import.meta.dirname, '../../..', file))).toBe(
        true,
      );
      expect(rest!.exclude).toContain(file);
    }
    expect(bounded!.sequence!.groupOrder).toBeGreaterThan(
      rest!.sequence!.groupOrder,
    );
  });

  test.each([
    ['hermetic', false, 'example-project'],
    ['contract', true, 'contract-project'],
  ])('sets up the %s run once, not once per project', async (...row) => {
    const [, contract, project] = row;
    expect((await configured(contract)).globalSetup).toEqual([
      './scripts/testing/temp-run.ts',
      `./scripts/testing/${project}.ts`,
    ]);
    for (const { globalSetup } of await projects(contract))
      expect(globalSetup).toBeUndefined();
  });

  test('leaves nothing in TMPDIR when a run of both projects exits early', () => {
    const work = testTempDir('example-project-run-');
    const temporary = testTempDir('example-project-tmp-');
    const seen = join(work, 'run-folder');
    const reporter = join(work, 'reporter.mjs');
    // Exits before Vitest closes, so only the run guard's exit handlers clean.
    writeFileSync(
      reporter,
      `import { writeFileSync } from 'node:fs';
export default class {
  onTestRunEnd() {
    writeFileSync(${JSON.stringify(seen)}, process.env.TMPDIR);
    process.exit(7);
  }
}
`,
    );
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: temporary };
    delete env.FACTORY_CONTRACT;
    const vitest = dirname(
      createRequire(import.meta.url).resolve('vitest/package.json'),
    );
    const run = spawnSync(
      process.execPath,
      [
        join(vitest, 'vitest.mjs'),
        'run',
        `--reporter=${reporter}`,
        // One file of each project, with every test skipped.
        'scripts/factory/test/log.test.ts',
        'scripts/factory/test/update.test.ts',
        '--testNamePattern=no such test',
      ],
      { cwd: join(import.meta.dirname, '../../..'), env, encoding: 'utf8' },
    );
    expect(run.status, run.stdout + run.stderr).toBe(7);
    // One run folder, directly in TMPDIR: not one nested in another.
    const folder = readFileSync(seen, 'utf8');
    expect(basename(folder)).toMatch(/^factory-run-/);
    expect(basename(dirname(folder))).toBe(basename(temporary));
    expect(
      readdirSync(temporary).filter((name) => name !== 'node-compile-cache'),
    ).toEqual([]);
  });
});
