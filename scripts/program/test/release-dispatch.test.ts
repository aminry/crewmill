import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { ProjectFile } from '../../factory/project-types.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
} from '../../factory/test/project-fixture.ts';

const wrapper = resolve(import.meta.dirname, '../release.sh');
const entrypoint = 'scripts/ops/operator.ts';
const dependency = 'scripts/ops/exit.ts';

function setup(declaration: string | null = entrypoint, legacy = false) {
  const home = realpathSync(testTempDir('release-dispatch-'));
  const config = parse(defaultProjectYaml()) as ProjectFile;
  if (declaration === null) delete config.ops.operatorCommands;
  else config.ops.operatorCommands = { release: declaration };
  if (legacy) config.factoryPaths.home = '.local/share/crewmill';
  const product = projectFixture(
    join(
      home,
      legacy ? '.local/share/old-factory/product' : 'product checkout',
    ),
    stringify(config),
  );
  mkdirSync(join(product, 'scripts/ops'), { recursive: true });
  writeFileSync(
    join(product, entrypoint),
    `
    import { readFileSync } from 'node:fs';
    import process from 'node:process';
    import { status } from './exit.ts';
    if (process.argv[2] === 'signal') process.kill(process.pid, 'SIGTERM');
    else if (process.argv[2] === 'factory-home') console.log(process.env.FACTORY_HOME);
    else {
      console.log(JSON.stringify({
        cwd: process.cwd(), args: process.argv.slice(2), input: readFileSync(0, 'utf8'),
      }));
      console.error('release stderr');
      process.exitCode = status;
    }
  `,
  );
  writeFileSync(join(product, dependency), 'export const status = 23;');
  fixtureGit(product, 'add', 'scripts');
  fixtureGit(product, 'commit', '-qm', 'Add reviewed operator command');
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const cwd = join(home, 'operator checkout');
  mkdirSync(cwd);
  const run = (args: string[] = [], factoryHome?: string) =>
    spawnSync('/bin/bash', [wrapper, ...args], {
      cwd,
      env: {
        PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
        HOME: home,
        TMPDIR: home,
        FACTORY_PRODUCT_DIR: product,
        ...(factoryHome ? { FACTORY_HOME: factoryHome } : {}),
      },
      encoding: 'utf8',
      input: 'operator input\n',
      timeout: 10_000,
    });
  const runProjectCli = (args: string[]) =>
    spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        resolve(import.meta.dirname, '../../factory/project-cli.ts'),
        ...args,
      ],
      {
        cwd,
        env: { ...process.env, FACTORY_PRODUCT_DIR: product, HOME: home },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
  return {
    run,
    product,
    cwd,
    home,
    defaultHome: config.factoryPaths.home,
    runProjectCli,
  };
}

test('preserves the operator directory, literal arguments, stdin, output and exit status', () => {
  const { cwd, run } = setup();
  const args = ['deploy', 'with spaces', '; ls', '$(pwd)', ''];
  const { status, stdout, stderr } = run(args);
  expect(status).toBe(23);
  expect(JSON.parse(stdout)).toEqual({ cwd, args, input: 'operator input\n' });
  expect(stderr).toBe('release stderr\n');
});

test('uses the reviewed factory home unless the operator overrides it', () => {
  const { run, home, defaultHome } = setup();
  const override = join(home, 'override home');
  expect(run(['factory-home']).stdout).toBe(join(home, defaultHome) + '\n');
  expect(run(['factory-home'], override).stdout).toBe(override + '\n');
});

test('keeps the legacy factory home while the reviewed project config is ahead of the host cutover', () => {
  const { run, home } = setup(entrypoint, true);
  expect(run(['factory-home']).stdout).toBe(
    join(home, '.local/share/old-factory') + '\n',
  );
});

test('refuses a multiline factory home and an unexpected operator command flag', () => {
  const { run, runProjectCli } = setup();
  const multiline = run(['factory-home'], 'home\nsecond line');
  expect(multiline.status).toBe(1);
  expect(multiline.stdout).toBe('');
  expect(multiline.stderr).toContain('paths contain a control character');
  const unknown = runProjectCli(['operator-command', 'release', '--bad']);
  expect(unknown.status).toBe(1);
  expect(unknown.stdout).toBe('');
  expect(unknown.stderr).toContain('usage: project-cli.ts operator-command');
});

test('preserves termination by signal', () => {
  const { run } = setup();
  const { status, signal } = run(['signal']);
  expect({ status, signal }).toEqual({ status: null, signal: 'SIGTERM' });
});

test('an absent declaration stops the wrapper before it executes a release', () => {
  const { run } = setup(null);
  const { status, stdout, stderr } = run();
  expect(status).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toBe(
    'operator command: release is not declared in the product factory configuration\n',
  );
});

test('an invalid declaration stops the wrapper before it executes a release', () => {
  const { run } = setup('../outside.ts');
  const { status, stdout, stderr } = run();
  expect(status).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain('project.ops.operatorCommands.release');
});

test('refuses an off-branch checkout even when the entrypoint is identical', () => {
  const { product, run } = setup();
  fixtureGit(product, 'commit', '--allow-empty', '-qm', 'Local-only commit');
  const { status, stdout, stderr } = run();
  expect(status).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain('outside the reviewed branch');
});

test('refuses modified release dependencies before executing an unchanged entrypoint', () => {
  const { product, run } = setup();
  writeFileSync(join(product, dependency), 'export const status = 0;');
  const { status, stdout, stderr } = run();
  expect(status).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toBe('operator command: Operations hook checkout is dirty\n');
});

test('refuses a symlinked entrypoint before running any release', () => {
  const { product, run } = setup();
  const entry = join(product, entrypoint);
  renameSync(entry, join(dirname(entry), 'relocated.ts'));
  symlinkSync('relocated.ts', entry);
  const { status, stdout, stderr } = run();
  expect(status).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain('regular file in its checkout');
});
