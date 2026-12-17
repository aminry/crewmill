import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  readReleaseFreezeAlerts,
  releaseFreezeCommand,
} from '../release-freeze-hook.ts';

import { parse, stringify } from 'yaml';
import type { ProjectFile } from '../project-types.ts';
import { OpsHookRefusal } from '../ops-hook.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  defaultProjectYaml,
  exposeGit,
  fixtureGit,
  projectFixture,
} from './project-fixture.ts';

const now = new Date('2026-12-12T20:00:00.000Z');
const folder = '/fake/factory';
const checkout = { product: '/fake/product', productCommit: 'a'.repeat(40) };
const entry = 'scripts/ops/release/cli.ts';
const finding =
  'ACTION release-freeze-stale freeze:30000000-0000-4000-8000-000000000001 stale 12';

test('the watch routes only validated release freeze alerts', () => {
  const invoke = vi.fn(() => ({ code: 0, stdout: JSON.stringify([finding]) }));
  expect(readReleaseFreezeAlerts(folder, now, invoke)).toEqual([finding]);
  expect(invoke).toHaveBeenCalledWith('release-freeze', [
    folder,
    now.toISOString(),
  ]);
  expect(
    readReleaseFreezeAlerts(folder, now, () => ({ code: 0, stdout: '[]' })),
  ).toEqual([]);
  for (const malformed of [
    'invalid JSON',
    '{}',
    'null',
    '[123]',
    JSON.stringify([finding + '\n']),
    JSON.stringify([finding + ' private']),
    JSON.stringify([finding, 'INJECTED']),
  ]) {
    expect(
      readReleaseFreezeAlerts(folder, now, () => ({
        code: 0,
        stdout: malformed,
      })),
    ).toBeNull();
  }
  expect(
    readReleaseFreezeAlerts(folder, now, () => ({
      code: 1,
      stdout: JSON.stringify([finding]),
    })),
  ).toBeNull();
});

test('release-freeze off invokes only the fixed recovery arguments in the reviewed checkout', () => {
  const invoke = vi.fn(() => ({ code: 0, stdout: '' }));
  const err = vi.fn();
  expect(releaseFreezeCommand([], entry, checkout, folder, invoke, err)).toBe(
    2,
  );
  expect(
    releaseFreezeCommand(['off'], undefined, checkout, folder, invoke, err),
  ).toBe(1);
  expect(
    releaseFreezeCommand(['on'], entry, checkout, folder, invoke, err),
  ).toBe(2);
  expect(
    releaseFreezeCommand(
      ['off', 'other'],
      entry,
      checkout,
      folder,
      invoke,
      err,
    ),
  ).toBe(2);
  expect(invoke).not.toHaveBeenCalled();

  expect(
    releaseFreezeCommand(['off'], entry, checkout, folder, invoke, err),
  ).toBe(0);
  expect(invoke).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledWith(
    { id: 'release', source: 'product', entrypoint: entry },
    checkout,
    ['freeze', 'off'],
    expect.objectContaining({
      env: expect.objectContaining({ FACTORY_HOME: folder }),
      factoryHome: folder,
      inheritOutput: true,
      timeoutMs: 90_000,
    }),
  );
});

test('recovery preserves hook exit status and redacts a refused checkout', () => {
  const err = vi.fn();
  expect(
    releaseFreezeCommand(
      ['off'],
      entry,
      checkout,
      folder,
      () => ({ code: 19, stdout: '' }),
      err,
    ),
  ).toBe(19);
  expect(
    releaseFreezeCommand(
      ['off'],
      entry,
      checkout,
      folder,
      () => {
        throw new OpsHookRefusal('dirty', 'private checkout details');
      },
      err,
    ),
  ).toBe(1);
  expect(err).toHaveBeenCalledExactlyOnceWith(
    'Release freeze recovery failed (dirty)',
  );
});

test('the recovery command and probe run through the reviewed product checkout', () => {
  const home = realpathSync(testTempDir('factory-release-freeze-verified-'));
  const bin = exposeGit(testTempDir('factory-release-freeze-tools-'));
  const config = parse(defaultProjectYaml()) as ProjectFile;
  const watchEntry = 'scripts/ops/release/watch.ts';
  config.ops.operatorCommands = { release: entry };
  config.ops.watchProbes = [
    { id: 'release-freeze', source: 'product', entrypoint: watchEntry },
  ];
  const product = projectFixture(
    join(home, 'product-fixture'),
    stringify(config),
  );
  mkdirSync(join(product, 'scripts/ops/release'), { recursive: true });
  writeFileSync(
    join(product, entry),
    `
    console.log(JSON.stringify({ args: process.argv.slice(2), home: process.env.FACTORY_HOME }));
    process.exitCode = 19;
  `,
  );
  writeFileSync(
    join(product, watchEntry),
    `
    import { isAbsolute } from 'node:path';
    const args = process.argv.slice(2);
    if (args[0] !== ${JSON.stringify(join(home, 'relative home'))} || !isAbsolute(args[0]) || args[1] !== ${JSON.stringify(now.toISOString())})
      process.exitCode = 18;
    else console.log(${JSON.stringify(JSON.stringify([finding]))});
  `,
  );
  fixtureGit(product, 'add', 'scripts');
  fixtureGit(product, 'commit', '-qm', 'Add release fixtures');
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const spawn = (args: string[]) =>
    spawnSync(process.execPath, ['--experimental-strip-types', ...args], {
      cwd: home,
      env: {
        PATH: bin,
        HOME: home,
        FACTORY_HOME: 'relative home',
        FACTORY_SCRATCH: join(home, 'scratch'),
        FACTORY_PRODUCT_DIR: product,
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
  const thaw = spawn([
    resolve(import.meta.dirname, '../factory.ts'),
    'release-freeze',
    'off',
  ]);
  expect(thaw.status, thaw.stderr).toBe(19);
  expect(JSON.parse(thaw.stdout)).toEqual({
    args: ['freeze', 'off'],
    home: join(home, 'relative home'),
  });
  const hookModule = resolve(import.meta.dirname, '../release-freeze-hook.ts');
  const alert = spawn([
    '--input-type=module',
    '-e',
    `
    import { readReleaseFreezeAlerts } from ${JSON.stringify(hookModule)};
    console.log(JSON.stringify(readReleaseFreezeAlerts(process.env.FACTORY_HOME, new Date(${JSON.stringify(now.toISOString())}))));
  `,
  ]);
  expect(alert.status, alert.stderr).toBe(0);
  expect(JSON.parse(alert.stdout)).toEqual([finding]);
});
