import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { projectFixture } from './project-fixture.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const cli = fileURLToPath(new URL('../factory.ts', import.meta.url));
const lockModule = fileURLToPath(new URL('../lock.ts', import.meta.url));

/** Hold the collect lock from another process for `ms`, as the truth job's fresh collect does. */
async function holdLock(home: string, ms: number) {
  const held = join(home, 'held');
  const holder = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `import { withLock } from ${JSON.stringify(lockModule)};
import { writeFileSync } from 'node:fs';
withLock(${JSON.stringify(join(home, 'collect.lock'))}, () => {
  writeFileSync(${JSON.stringify(held)}, '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});
});`,
    ],
    { stdio: 'ignore' },
  );
  const deadline = Date.now() + 10_000;
  while (!existsSync(held) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  expect(existsSync(held)).toBe(true);
  const done = new Promise<void>((resolve) =>
    holder.on('exit', () => resolve()),
  );
  return { done };
}

function collect(home: string, env: NodeJS.ProcessEnv) {
  return spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      cli,
      'collect',
      '--only',
      'plan',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: join(home, 'product'),
        PATH: `${home}:${process.env.PATH}`,
        ...env,
      },
      timeout: 60_000,
    },
  );
}

function setup(prefix: string) {
  const home = testTempDir(prefix);
  projectFixture(join(home, 'product'));
  standIn(join(home, 'gh'), '#!/bin/sh\nexit 1\n');
  return home;
}

test.each(['1', '0'])(
  'the scheduled tick collect waits for a short holder of the collect lock instead of skipping (FACTORY_TICK_PARALLEL=%s)',
  async (parallel) => {
    const home = setup(`collect-lock-wait-tick-${parallel}-`);
    const { done } = await holdLock(home, 4_000);
    const result = collect(home, { FACTORY_TICK_PARALLEL: parallel });
    await done;

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('another collect run is in progress');
    expect(result.stdout).toMatch(/^.* plan: /m);
  },
);

test('an interactive collect still skips at once while another run holds the lock', async () => {
  const home = setup('collect-lock-wait-interactive-');
  const { done } = await holdLock(home, 3_000);
  const result = collect(home, {});
  await done;

  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(
    'another collect run is in progress; skipped',
  );
});
