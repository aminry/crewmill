import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { buildModel } from '../dashboard/src/model.ts';
import { emptyState, foldLines } from '../fold.ts';
import {
  operationsPath,
  readOperations,
  stageOperations,
} from '../project-operations.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';

const cli = resolve(import.meta.dirname, '../factory.ts');

function fixture(callerEnv = process.env) {
  const home = testTempDir('factory-config-');
  const product = join(home, 'product');
  mkdirSync(product);
  const checkout = projectFixture(product, defaultProjectYaml());
  const env: NodeJS.ProcessEnv = {
    PATH: callerEnv.PATH,
    HOME: callerEnv.HOME,
    TMPDIR: callerEnv.TMPDIR,
    VITEST: '1',
    FACTORY_HOME: home,
    FACTORY_DATA: home,
    FACTORY_PRODUCT_DIR: checkout,
  };
  const file = join(home, 'patch.json');
  const run = (args: string[], overrides: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
      encoding: 'utf8',
      env: { ...env, ...overrides },
      timeout: 10_000,
    });
  return {
    home,
    run,
    log: join(home, 'events.jsonl'),
    apply(patch: unknown, overrides?: NodeJS.ProcessEnv) {
      writeFileSync(file, JSON.stringify(patch));
      return run(
        [
          'config',
          'apply',
          '--file',
          file,
          '--reason',
          'Rehearse builder capacity',
        ],
        overrides,
      );
    },
  };
}

const extraSeats = [
  { role: 'builder-c', key: 'builderC', row: 'Builder C', label: 'web' },
  { role: 'builder-d', key: 'builderD', row: 'Builder D', label: 'platform' },
];

test('one CLI call applies two seats and a builder cap to the next process and audits the update', () => {
  const f = fixture();
  const before = JSON.parse(f.run(['config', 'show']).stdout);
  const patch = {
    addBuilderSeats: extraSeats,
    maxBuilderSessions: before.maxBuilderSessions + 2,
    startsPerTick: 2,
    waveOrder: ['maintenance', 'launch'],
    startWaves: ['maintenance'],
    modelRoutes: { 'builder-c': ['sonnet', 'sol'] },
  };
  const updated = f.apply(patch);
  expect([updated.status, updated.stdout, updated.stderr]).toEqual([
    0,
    'Recorded operating settings for the next tick\n',
    '',
  ]);
  const after = JSON.parse(f.run(['config', 'show']).stdout);
  expect(after.builderSeats).toEqual([...before.builderSeats, ...extraSeats]);
  expect(after).toMatchObject({
    maxBuilderSessions: patch.maxBuilderSessions,
    startsPerTick: patch.startsPerTick,
    waveOrder: patch.waveOrder,
    startWaves: patch.startWaves,
    modelRoutes: patch.modelRoutes,
  });

  const status = f.run(['status']);
  expect(status.status).toBe(0);
  expect(status.stdout).toContain(
    `Builder sessions: at most ${patch.maxBuilderSessions}`,
  );
  expect(status.stdout).toContain('builder-c, builder-d');
  expect(status.stdout).toContain('Rehearse builder capacity');

  const raw = readFileSync(f.log, 'utf8');
  const audit = JSON.parse(raw.trim());
  expect(audit.fields).toMatchObject({
    old: before,
    new: after,
    reason: 'Rehearse builder capacity',
  });
  expect(audit.fields.operator).toMatch(/^shell:.+/);
  const state = emptyState();
  foldLines(state, [raw.trim()]);
  expect(
    buildModel(JSON.parse(JSON.stringify(state)), Date.now()).operatingSettings,
  ).toMatchObject({
    operator: audit.fields.operator,
    reason: 'Rehearse builder capacity',
    changes: JSON.stringify(after, null, 2),
  });

  expect(f.apply(patch).stdout).toContain('already match');
  expect(readFileSync(f.log, 'utf8')).toBe(raw);
});

test('the owner turns second sessions down or off by command (issue 4838)', () => {
  const f = fixture();
  expect(f.apply({ maxSecondSessions: 0 }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).maxSecondSessions).toBe(
    0,
  );
  expect(f.run(['status']).stdout).toContain('at most 0 seats');
});

test('the CLI fixture stays isolated when its caller is a lead session', () => {
  const f = fixture({
    ...process.env,
    PASEO_AGENT_ID: 'c94c1fdd-aa71-4ee9-8287-28db14fcf2a2',
    PASEO_WORKSPACE_ID: 'lead-workspace',
    FACTORY_AGENT_ROLE: 'lead',
  });
  const result = f.apply({ startsPerTick: 2 });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const event = JSON.parse(readFileSync(f.log, 'utf8'));
  expect(event.fields.operator).toMatch(/^shell:/);
  expect(event.fields.new.startsPerTick).toBe(2);
});

test('rejects policy keys, unreviewed model routes, invalid limits and a builder caller without changing settings', () => {
  const f = fixture();
  const before = f.run(['config', 'show']).stdout;
  expect(f.apply({ maxBuilderSessions: 20, review: {} }).stdout).toContain(
    'Only installation operating settings',
  );
  expect(f.apply({ modelRoutes: { security: ['astra'] } }).stdout).toContain(
    'outside the role',
  );
  expect(f.apply({ maxBuilderSessions: 0 }).stdout).toContain(
    'maxBuilderSessions',
  );
  expect(f.apply({ maxSecondSessions: -1 }).stdout).toContain(
    'maxSecondSessions',
  );
  expect(
    f.apply(
      { addBuilderSeats: extraSeats },
      {
        PASEO_AGENT_ID: 'a9311f5f-example',
        FACTORY_AGENT_ROLE: 'builder-c',
      },
    ).stdout,
  ).toContain('Use the owner shell or current lead session');
  expect(f.run(['config', 'show']).stdout).toBe(before);
  expect(existsSync(f.log)).toBe(false);
});

test('only an entire matching audit record activates the pending settings', () => {
  const f = fixture();
  const file = operationsPath(f.home, 'acme/shop');
  const id = '83548bf8-3e6e-40aa-888e-2f3035bbd716';
  const event = JSON.stringify({
    subject: 'ref:operating-settings',
    by: 'collector:config',
    fields: { operationId: id },
  });
  stageOperations(
    file,
    { maxBuilderSessions: 2 },
    {
      id,
      offset: 5,
      bytes: 300,
      next: { maxBuilderSessions: 4 },
    },
  );
  expect(readOperations(file, f.log)).toEqual({ maxBuilderSessions: 2 });
  writeFileSync(f.log, 'old\n\n' + event);
  expect(readOperations(file, f.log)).toEqual({ maxBuilderSessions: 2 });
  writeFileSync(f.log, 'old\n\n' + event + '\n');
  expect(readOperations(file, f.log)).toEqual({ maxBuilderSessions: 4 });
  expect(readOperations(operationsPath(f.home, 'other/shop'), f.log)).toEqual(
    {},
  );
});
