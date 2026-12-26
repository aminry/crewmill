// A test run started from a factory seat inherits that seat's settings, and the
// factory reads them from process.env, so a test saw the seat's project and role
// and failed where Factory CI passed (issue 294). These tests prove every test
// file starts without them.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { describe, expect, test } from 'vitest';
import { clearSessionEnv } from '../../testing/session-env.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const repo = join(import.meta.dirname, '../../..');

// What a builder session carries (recycle.ts and Paseo).
const SEAT = {
  FACTORY_PROJECT_ID: 'seat-project',
  FACTORY_AGENT_ROLE: 'backend-a',
  FACTORY_SCRATCH: '/seat/scratch',
  PASEO_AGENT_ID: '0123456789abcdef',
  PASEO_AGENT_CWD: '/seat/checkout',
  PASEO_WORKSPACE_ID: 'seat-workspace',
  PASEO_HOME: '/seat/paseo',
  // What the standalone runtime's supervisor gives a session it starts.
  CREWMILL_SESSION_ID: 'ses-0123456789ab',
  CREWMILL_RUNTIME: 'standalone',
};

const PROBE = 'the test starts without any setting of the session that ran it';

describe('a test run started from a factory seat', () => {
  test("drops every factory, Paseo and standalone runtime setting but the run's own", () => {
    const env: NodeJS.ProcessEnv = {
      ...SEAT,
      // One the factory does not know yet goes too.
      FACTORY_SOMETHING_NEW: '1',
      FACTORY_PRODUCT_DIR: '/run/example-project',
      FACTORY_CONTRACT: '1',
      CREWMILL_CLI_CONTRACT: 'claude',
      PATH: '/usr/bin',
      HOME: '/run/home',
      TMPDIR: '/run/tmp',
      TEST_STAND_IN_SHIM: '/run/stand-in',
    };
    expect(clearSessionEnv(env).sort()).toEqual(
      [...Object.keys(SEAT), 'FACTORY_SOMETHING_NEW'].sort(),
    );
    expect(env).toEqual({
      FACTORY_PRODUCT_DIR: '/run/example-project',
      FACTORY_CONTRACT: '1',
      CREWMILL_CLI_CONTRACT: 'claude',
      PATH: '/usr/bin',
      HOME: '/run/home',
      TMPDIR: '/run/tmp',
      TEST_STAND_IN_SHIM: '/run/stand-in',
    });
  });

  // The probe the run below starts. In Factory CI there is nothing to drop, so
  // it only shows anything when a run carries a seat's settings.
  // FACTORY_CONTRACT is the run's own too: whatever its value, it only picks
  // the set of tests.
  test(PROBE, () => {
    const left = Object.keys(process.env).filter(
      (key) =>
        ['FACTORY_', 'PASEO_', 'CREWMILL_'].some((prefix) =>
          key.startsWith(prefix),
        ) &&
        key !== 'FACTORY_CONTRACT' &&
        key !== 'CREWMILL_CLI_CONTRACT',
    );
    expect(left.sort()).toEqual(['FACTORY_PRODUCT_DIR']);
  });

  test("the repository's Vitest setup drops them before a test file runs", () => {
    const vitest = dirname(
      createRequire(import.meta.url).resolve('vitest/package.json'),
    );
    const temporary = testTempDir('session-env-tmp-');
    const report = join(testTempDir('session-env-report-'), 'report.json');
    const env: NodeJS.ProcessEnv = { ...process.env, ...SEAT };
    env.TMPDIR = temporary;
    delete env.FACTORY_CONTRACT;
    const run = spawnSync(
      process.execPath,
      [
        join(vitest, 'vitest.mjs'),
        'run',
        // Counts from the JSON report: the console's summary is coloured in
        // Factory CI.
        '--reporter=json',
        `--outputFile=${report}`,
        'scripts/factory/test/session-env.test.ts',
        `--testNamePattern=${PROBE}`,
      ],
      // Under the test's own timeout, which cannot stop a blocked worker.
      { cwd: repo, env, encoding: 'utf8', timeout: 25_000 },
    );
    const output = run.stdout + run.stderr;
    expect(run.status, output).toBe(0);
    // The probe ran and passed: a pattern that matched nothing passes too.
    const counts = JSON.parse(readFileSync(report, 'utf8')) as {
      numPassedTests: number;
      numFailedTests: number;
    };
    expect(counts, output).toMatchObject({
      numPassedTests: 1,
      numFailedTests: 0,
    });
    expect(
      readdirSync(temporary).filter((name) => name !== 'node-compile-cache'),
    ).toEqual([]);
  });
});
