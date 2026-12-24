import { exposeGit, fixtureGit, projectFixture } from './project-fixture.ts';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { OPS_HOOKS, PRODUCT_REPO, RUNNER_CONFIG } from '../project.ts';

const entry = OPS_HOOKS.scheduled.find(
  ({ id }) => id === 'nightly-dispatch',
)!.entrypoint;
const cli = fileURLToPath(new URL('../factory.ts', import.meta.url));

test('the watch job dispatches once before alert routing, even when dispatch fails', () => {
  const home = testTempDir('shop-nightly-tick-');
  const product = projectFixture(join(home, 'product'));
  mkdirSync(dirname(join(product, entry)), { recursive: true });
  writeFileSync(
    join(product, entry),
    `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.FACTORY_HOME + '/calls', 'nightly hook\\n');
process.exitCode = 1;\n`,
  );
  fixtureGit(product, 'add', entry);
  fixtureGit(product, 'commit', '-qm', 'Add nightly operation');
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

  const bin = join(home, 'bin');
  mkdirSync(bin);
  exposeGit(bin);
  // Run the real nightly CLI and stub the watch commands.
  standIn(
    join(bin, 'node'),
    `#!/bin/bash
case "$3:$4" in
  */factory.ts:watch)
    printf '%s\\n' "\${*:4}" >> "$FACTORY_HOME/calls"
    exit 0 ;;
  */factory.ts:pr-check-notices|*/factory.ts:dependency-notices)
    printf '%s\\n' "$4" >> "$FACTORY_HOME/calls"
    exit 1 ;;
esac
exec "$TEST_NODE" "$@"
`,
  );
  const tick = fileURLToPath(new URL('../watch/tick.sh', import.meta.url));
  const result = spawnSync('/bin/bash', [tick], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      FACTORY_HOME: home,
      FACTORY_PRODUCT_DIR: product,
      TEST_NODE: process.execPath,
    },
    timeout: 15_000,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(home, 'calls'), 'utf8')).toBe(
    'nightly hook\nwatch --push --only routed --notify\npr-check-notices\ndependency-notices\n',
  );
  expect(result.stdout).toContain('the nightly dispatch failed');
  expect(result.stdout).toContain('the pull request check notice pass failed');
  expect(result.stdout).toContain('the dependency notice pass failed');
});

test.each([
  { code: 0, landing: false },
  { code: 1, landing: false },
  { code: 0, landing: true },
])(
  'nightly delegates to the product hook (exit $code, pending landing $landing)',
  ({ code, landing }) => {
    const home = testTempDir('shop-nightly-hook-');
    const product = projectFixture(join(home, 'product'));
    mkdirSync(dirname(join(product, entry)), { recursive: true });
    const calls = join(home, 'gh-asked');
    // If the fallback runs, it must reach the local double instead of GitHub.
    standIn(join(home, 'gh'), `#!/bin/sh\necho called >> '${calls}'\nexit 1\n`);
    writeFileSync(
      join(product, entry),
      `console.log(JSON.stringify(process.argv.slice(2)));
console.error('private diagnostic');
process.exitCode = ${code};`,
    );
    fixtureGit(product, 'add', entry);
    fixtureGit(product, 'commit', '--quiet', '-m', 'Add nightly operation');
    const deployed = fixtureGit(product, 'rev-parse', 'HEAD');
    if (landing) {
      writeFileSync(
        join(product, entry),
        "\nconsole.log('updated nightly');\n",
        { flag: 'a' },
      );
      fixtureGit(product, 'commit', '-qam', 'Land nightly hook change');
    }
    const reviewed = fixtureGit(product, 'rev-parse', 'HEAD');
    fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', reviewed);
    if (landing)
      fixtureGit(product, 'checkout', '--quiet', '--detach', deployed);

    const result = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        cli,
        'nightly',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          FACTORY_HOME: home,
          FACTORY_PRODUCT_DIR: product,
          PATH: `${home}:${process.env.PATH}`,
        },
      },
    );
    expect(result.status).toBe(code);
    const [args, ...messages] = result.stdout.trimEnd().split('\n');
    expect(JSON.parse(args!)).toEqual([
      home,
      PRODUCT_REPO,
      'main',
      'ci.yml',
      RUNNER_CONFIG?.nightlyPool,
    ]);
    expect(result.stderr).toBe(code ? 'Nightly dispatch hook failed\n' : '');
    expect(messages).toEqual(landing ? ['updated nightly'] : []);
    expect(fixtureGit(product, 'rev-parse', 'HEAD')).toBe(reviewed);
    expect(existsSync(calls)).toBe(false);
  },
);

test('nightly does nothing for a project that declares no nightly-dispatch hook', () => {
  const home = testTempDir('shop-nightly-none-');
  const product = projectFixture(join(home, 'product'));
  const settings = join(product, '.factory', 'project.yml');
  const config = parse(readFileSync(settings, 'utf8')) as {
    ops: { scheduled: { id: string }[] };
  };
  config.ops.scheduled = config.ops.scheduled.filter(
    ({ id }) => id !== 'nightly-dispatch',
  );
  writeFileSync(settings, stringify(config));
  fixtureGit(product, 'commit', '-qam', 'Declare no nightly run');
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const calls = join(home, 'gh-asked');
  standIn(join(home, 'gh'), `#!/bin/sh\necho called >> '${calls}'\nexit 1\n`);

  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      cli,
      'nightly',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: product,
        PATH: `${home}:${process.env.PATH}`,
      },
    },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(existsSync(calls)).toBe(false);
});
