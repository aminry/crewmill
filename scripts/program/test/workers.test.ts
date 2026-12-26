// scripts/testing/workers.ts: how many test files a run takes at once.
import process from 'node:process';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { contractBuildEnv } from '../../factory/contract-runs.ts';
import { testWorkers } from '../../testing/workers.ts';

test.each([
  ['an idle 18-core Mac', 18, 0, 8],
  ['one at a load of 2', 18, 2, 8],
  ['one with 12 cores free', 18, 5.5, 6],
  ['one with 10 cores free', 18, 8, 5],
  ['one with 6 cores free', 18, 11.2, 3],
  ['one with 5 cores free', 18, 12.5, 3],
  ['one with 4 cores free', 18, 13.6, 2],
  ['one with 3 cores free', 18, 14.5, 2],
  ['one with 2 cores free', 18, 15.5, 1],
  ['one with 1 core free', 18, 17, 1],
  ['a saturated one', 18, 18, 1],
  ['an overloaded one', 18, 30, 1],
  ['an idle 10-core laptop', 10, 0, 8],
  ['a 10-core laptop at a load of 1', 10, 1, 8],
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
  ['an 18-core CI runner after a busy step', 18, 12.5, 5],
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
    logged = [];
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        logged.push(String(chunk));
        return true;
      });
    try {
      const config = (await import('../../../vitest.config.ts')) as {
        default: { test: { maxWorkers: number } };
      };
      return config.default.test.maxWorkers;
    } finally {
      stderr.mockRestore();
    }
  };
  /** What the last loadConfig's config wrote to standard error. */
  let logged: string[] = [];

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

  test('a contract run on a busy shared host keeps cores back for its other work and logs what it took', async () => {
    const buildEnv = contractBuildEnv('/tmp/work', '/tmp/scratch', {
      PATH: '/usr/bin:/bin',
    });
    // The load of the 2026-12-25 run whose watch test ran past 30 s: the
    // earlier rule gave it all 5 free cores.
    expect(
      await loadConfig(18, 12.5, {
        contract: true,
        ci: buildEnv.CI,
        githubActions: buildEnv.GITHUB_ACTIONS,
      }),
    ).toBe(3);
    expect(logged).toEqual([
      'contract tests: 3 workers at a load of 12.5 on 18 cores\n',
    ]);
    expect(await loadConfig(18, 30, { contract: true, ci: '1' })).toBe(1);
    expect(logged).toEqual([
      'contract tests: 1 worker at a load of 30.0 on 18 cores\n',
    ]);
  });

  test('the factory suite logs nothing about its workers', async () => {
    expect(await loadConfig(18, 12.5, { contract: false })).toBe(3);
    expect(logged).toEqual([]);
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
