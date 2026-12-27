import type { PoolOptions } from 'vitest/node';
import { availableParallelism, loadavg } from 'node:os';
import { defineConfig } from 'vitest/config';
import { ContractFork } from './scripts/testing/contract-forks.ts';
import { testWorkers } from './scripts/testing/workers.ts';

// Two sets of tests (scripts/factory/contract/README.md):
// - `factory` (`pnpm test`) needs nothing but this repository: it runs against
//   the example project in scripts/factory/example-project/, checked out into
//   the run's temp folder by scripts/testing/example-project.ts. It is two
//   Vitest projects, so the clock-bounded files below can run on their own.
// - `contract` (`pnpm test:contract`) runs the project's own hook code through
//   the factory, against a checkout of that project in ./product.
//
// One invocation runs one of them. Both would share the process's environment
// (FACTORY_PRODUCT_DIR, TMPDIR) and the run's temp folder, and the contract
// set would point the hermetic one at a real project's checkout.
// FACTORY_CONTRACT=1 (`pnpm test:contract`) picks the contract set.
const shared = {
  // Match `pnpm test` (`vitest run --testTimeout=30000`) so direct
  // `pnpm exec vitest run` invocations under full-suite load do not fall
  // back to Vitest's 5 s default on subprocess-heavy tests.
  testTimeout: 30_000,
  // Every test file starts without the factory and Paseo settings of the
  // session that started the run, as in Factory CI (issue 294). Each run has
  // one temp folder that goes with it, and testTempDir's folders go with their
  // test file.
  setupFiles: [
    './scripts/testing/session-env-setup.ts',
    './scripts/testing/temp-dir-setup.ts',
  ],
};

// These files bound a chain of real subprocesses (update.sh, then Git, Node and
// a stand-in pnpm) by the clock. Beside the rest of the suite, whose workers each
// run subprocess trees of their own, the same chain took long enough to exceed
// those bounds. They run as a second group, once every
// other file has finished, so their bounds do not depend on what else the suite
// is doing.
const clockBounded = [
  'scripts/factory/test/app-release.test.ts',
  'scripts/factory/test/update.test.ts',
];

const hermetic = (
  name: string,
  groupOrder: number,
  include: string[],
  exclude: string[] = [],
) => ({
  test: {
    ...shared,
    name,
    sequence: { groupOrder },
    include,
    exclude: ['scripts/factory/contract/**', '**/node_modules/**', ...exclude],
  },
});

const factory = [
  hermetic(
    'factory',
    0,
    ['scripts/**/*.test.{ts,tsx}', '.factory/*.test.ts'],
    clockBounded,
  ),
  hermetic('factory-clock-bounded', 1, clockBounded),
];

const runContract = process.env.FACTORY_CONTRACT === '1';
// An installation's contract run (`crewmill contract-runs`, contractBuildEnv)
// also logs each test's duration and time limit (contract-times.ts).
const testTimes = runContract && process.env.FACTORY_TEST_TIMES === '1';

const contract = {
  test: {
    ...shared,
    setupFiles: [
      ...shared.setupFiles,
      ...(testTimes ? ['./scripts/testing/child-times-setup.ts'] : []),
    ],
    name: 'contract',
    pool: {
      name: 'contract-forks',
      createPoolWorker: (options: PoolOptions) => new ContractFork(options),
    },
    include: ['scripts/factory/contract/**/*.test.ts'],
  },
};

const dedicatedCi = process.env.GITHUB_ACTIONS === 'true';
const cores = availableParallelism();
const load = loadavg()[0]!;
// On the root, for both projects; `--maxWorkers` overrides it.
// Dedicated CI runners keep a floor of 4 (cores - 1 on a 4-core runner);
// shared hosts (including `crewmill contract-runs`, which sets `CI=1` without
// `GITHUB_ACTIONS`) keep back cores for the host's other work as it loads, down
// to 1 worker (scripts/testing/workers.ts).
const maxWorkers = testWorkers(cores, load, { dedicatedCi });
// A contract run's log names the workers this config gives the run, beside its
// `host pace:` line (a `--maxWorkers` on the command line is not reflected).
if (runContract)
  process.stderr.write(
    `contract tests: ${maxWorkers} worker${maxWorkers === 1 ? '' : 's'} at a load of ${load.toFixed(1)} on ${cores} cores\n`,
  );

export default defineConfig({
  test: {
    // On the root, so it runs once for the whole run. Declared by each project
    // it would run once per project, and temp-run.ts would nest one run folder
    // in another and lose its guard over the second project's own folder.
    globalSetup: [
      './scripts/testing/temp-run.ts',
      runContract
        ? './scripts/testing/contract-project.ts'
        : './scripts/testing/example-project.ts',
    ],
    projects: runContract ? [contract] : factory,
    maxWorkers,
    ...(testTimes
      ? { reporters: ['default', './scripts/testing/test-times-reporter.ts'] }
      : {}),
  },
});
