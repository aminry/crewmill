// scripts/testing/workers.ts: how many test files a run takes at once.
import process from 'node:process';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { contractBuildEnv } from '../../factory/contract-runs.ts';
import { testWorkers } from '../../testing/workers.ts';

test.each([
  ['an idle 18-core Mac', 18, 2, 8],
  ['one with 12 cores free', 18, 5.5, 8],
  ['one with 6 cores free', 18, 11.2, 6],
  ['one with 3 cores free', 18, 14.5, 3],
  ['one with 2 cores free', 18, 15.5, 2],
  ['one with 1 core free', 18, 17, 1],
  ['a saturated one', 18, 18, 1],
  ['an overloaded one', 18, 30, 1],
  ['an idle 4-core host', 4, 0, 3],
  ['a loaded 4-core shared host', 4, 9, 1],
  ['two cores', 2, 0, 1],
  ['one core', 1, 0, 1],
  ['invalid core count', 0, 0, 1],
  ['NaN load', 18, Number.NaN, 8],
  ['negative load', 18, -3, 8],
  ['infinite load', 18, Number.POSITIVE_INFINITY, 1],
])('shared host: %s', (_, cores, load, workers) => {
  expect(testWorkers(cores, load)).toBe(workers);
});

test.each([
  ['an idle 4-core CI runner', 4, 0, 3],
  ['a loaded 4-core CI runner', 4, 9, 3],
  ['an idle 18-core CI runner', 18, 2, 8],
  ['a loaded 18-core CI runner', 18, 30, 4],
  ['a two-core CI runner', 2, 5, 1],
])('dedicated CI: %s', (_, cores, load, workers) => {
  expect(testWorkers(cores, load, { dedicatedCi: true })).toBe(workers);
});

describe('vitest.config.ts maxWorkers wiring', () => {
  const savedContract = process.env.FACTORY_CONTRACT;
  const savedCi = process.env.CI;
  const savedGithubActions = process.env.GITHUB_ACTIONS;

  afterEach(() => {
    vi.doUnmock('node:os');
    vi.resetModules();
    if (savedContract === undefined) delete process.env.FACTORY_CONTRACT;
    else process.env.FACTORY_CONTRACT = savedContract;
    if (savedCi === undefined) delete process.env.CI;
    else process.env.CI = savedCi;
    if (savedGithubActions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = savedGithubActions;
  });

  const loadConfig = async (
    cores: number,
    load: number,
    env: { contract?: boolean; ci?: string; githubActions?: string },
  ) => {
    vi.resetModules();
    vi.doMock('node:os', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:os')>()),
      availableParallelism: () => cores,
      loadavg: () => [load, load, load] as [number, number, number],
    }));
    if (env.contract) process.env.FACTORY_CONTRACT = '1';
    else delete process.env.FACTORY_CONTRACT;
    if (env.ci === undefined) delete process.env.CI;
    else process.env.CI = env.ci;
    if (env.githubActions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = env.githubActions;
    const config = (await import('../../../vitest.config.ts')) as {
      default: { test: { maxWorkers: number } };
    };
    return config.default.test.maxWorkers;
  };

  test('contract-runs env drops to 1 worker under host load and keeps 8 on an idle host', async () => {
    const buildEnv = contractBuildEnv('/tmp/work', '/tmp/scratch', {
      PATH: '/usr/bin:/bin',
      GITHUB_ACTIONS: 'true',
    });
    expect(buildEnv.CI).toBe('1');
    expect(buildEnv.GITHUB_ACTIONS).toBeUndefined();

    expect(
      await loadConfig(18, 30, {
        contract: true,
        ci: buildEnv.CI,
        githubActions: buildEnv.GITHUB_ACTIONS,
      }),
    ).toBe(1);
    expect(
      await loadConfig(18, 2, {
        contract: true,
        ci: buildEnv.CI,
        githubActions: buildEnv.GITHUB_ACTIONS,
      }),
    ).toBe(8);
  });

  test('dedicated GitHub Actions runners keep the 4-worker floor under container or prior-step load', async () => {
    expect(
      await loadConfig(4, 9, {
        contract: false,
        ci: 'true',
        githubActions: 'true',
      }),
    ).toBe(3);
  });
});
